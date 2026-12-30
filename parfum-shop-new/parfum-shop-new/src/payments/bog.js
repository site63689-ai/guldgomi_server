'use strict';
const { withSize } = require('../sizes');
const { withVariant } = require('../variants');
/**
 * Модуль оплаты Bank of Georgia (BOG Payments API).
 * Документация: https://api.bog.ge/docs/en/payments/introduction
 *
 *  1. Токен:   POST https://oauth2.bog.ge/auth/realms/bog/protocol/openid-connect/token  (client_credentials, Basic)
 *  2. Платёж:  POST https://api.bog.ge/payments/v1/ecommerce/orders   -> id + _links.redirect.href
 *  3. Статус:  GET  https://api.bog.ge/payments/v1/receipt/{order_id}
 *  4. Callback от банка: POST на callback_url, заголовок Callback-Signature (RSA-SHA256 по сырому телу)
 *  5. Возврат: POST https://api.bog.ge/payments/v1/payment/refund/{order_id}. Банк лишь принимает заявку;
 *     итог приходит позже — callback или order_status = refunded в п. 3
 */
const crypto = require('node:crypto');
const { isTrustedUrl, clean } = require('../util');

const TRUSTED_DOMAINS = ['bog.ge'];

function mapStatus(key) {
  switch (String(key || '').toLowerCase()) {
    case 'completed':
    // возврат запрошен или выполнен частично — деньги за заказ у магазина ещё есть
    case 'refund_requested':
    case 'refunded_partially': return 'paid';
    case 'rejected': return 'failed';
    case 'refunded': return 'refunded';
    default: return 'pending'; // created, processing, auth_requested, blocked ...
  }
}

const toTetri = v => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Math.round(Number(v) * 100));
const lari = tetri => Number((tetri / 100).toFixed(2));

function makeBog(cfg) {
  const c = cfg.bog;
  const cache = { token: '', exp: 0 };

  async function getToken(force = false) {
    if (!force && cache.token && Date.now() < cache.exp) return cache.token;
    const res = await fetch(c.authUrl, {
      method: 'POST',
      headers: {
        Authorization: 'Basic ' + Buffer.from(`${c.clientId}:${c.clientSecret}`).toString('base64'),
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: 'grant_type=client_credentials',
      signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) throw new Error(`BOG auth failed: HTTP ${res.status}`);
    const j = await res.json();
    if (!j.access_token) throw new Error('BOG auth: no access_token in response');
    // В документации пример expires_in выглядит неверным, поэтому ограничиваем срок кэша сверху.
    // Если токен всё же протух раньше — authed() обновит его при ответе 401.
    let ttl = Number(j.expires_in) || 300;
    if (ttl > 3600) ttl = 3600;
    cache.token = j.access_token;
    cache.exp = Date.now() + Math.max(ttl - 30, 5) * 1000;
    return cache.token;
  }

  async function authed(method, url, { body, headers = {} } = {}) {
    let res;
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await getToken(attempt > 0);
      res = await fetch(url, {
        method,
        headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(15000)
      });
      if (res.status !== 401) return res;
    }
    return res;
  }

  /** order: строка из БД с items (priceTetri, qty, name) */
  async function createPayment(order) {
    const body = {
      callback_url: `${cfg.publicBaseUrl}/api/v1/webhooks/bog`,
      external_order_id: order.id,
      purchase_units: {
        currency: 'GEL',
        total_amount: lari(order.total_tetri),
        basket: order.items.map(i => ({
          product_id: String(i.id) + (i.variantId ? '-' + i.variantId : '') + (i.size ? '-' + i.size : ''),
          description: clean(withSize(withVariant(i.name.en || i.name.ru || i.name.ka || '', i.variant), i.size, 'en'), 100),
          quantity: i.qty,
          unit_price: lari(i.priceTetri)
        })).concat(order.delivery && order.delivery.priceTetri > 0 ? [{ product_id: 'delivery', description: clean('Delivery: ' + order.delivery.city.en, 100), quantity: 1, unit_price: lari(order.delivery.priceTetri) }] : [])
      },
      redirect_urls: {
        success: `${cfg.siteUrl}/?payment=success&order=${encodeURIComponent(order.id)}`,
        fail: `${cfg.siteUrl}/?payment=fail&order=${encodeURIComponent(order.id)}`
      },
      ttl: 30
    };
    const res = await authed('POST', `${c.apiBase}/payments/v1/ecommerce/orders`, {
      body,
      headers: { 'Idempotency-Key': crypto.randomUUID(), 'Accept-Language': order.lang === 'ka' ? 'ka' : 'en' }
    });
    if (!res.ok) throw new Error(`BOG create order: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
    const j = await res.json();
    const redirectUrl = j && j._links && j._links.redirect && j._links.redirect.href;
    if (!j.id || !isTrustedUrl(redirectUrl, TRUSTED_DOMAINS)) throw new Error('BOG create order: unexpected response');
    return { paymentId: String(j.id), redirectUrl };
  }

  /** Всегда спрашиваем статус у банка напрямую — содержимому callback не доверяем */
  async function getStatus(paymentId) {
    const res = await authed('GET', `${c.apiBase}/payments/v1/receipt/${encodeURIComponent(paymentId)}`);
    if (!res.ok) throw new Error(`BOG receipt: HTTP ${res.status}`);
    const j = await res.json();
    const key = j && j.order_status && j.order_status.key;
    const pu = (j && j.purchase_units) || {};
    const actions = Array.isArray(j && j.actions) ? j.actions : [];
    return {
      status: mapStatus(key),
      rawStatus: key || null,
      amountTetri: toTetri(pu.request_amount),
      currency: pu.currency_code || null,
      externalOrderId: (j && j.external_order_id) || null,
      // Для возврата: сколько банк списал и уже вернул, и результаты операций возврата
      transferTetri: toTetri(pu.transfer_amount),
      refundedTetri: toTetri(pu.refund_amount) || 0,
      partialRefund: ['refund_requested', 'refunded_partially'].includes(String(key || '').toLowerCase()),
      refundActions: actions.filter(a => a && /refund/i.test(String(a.action || ''))).map(a => ({ id: String(a.action_id || ''), status: String(a.status || ''), at: a.zoned_action_date || null, reason: clean(a.code_description || a.code, 200) }))
    };
  }

  /**
   * Заявка на возврат. amountTetri не указан — возвращается вся сумма.
   * Ошибка с e.definite = true — банк точно ничего не вернул (можно повторить или вернуть вручную);
   * без неё (таймаут, 5xx) исход неизвестен: повторять только с тем же idempotencyKey.
   */
  async function refund(paymentId, { idempotencyKey, amountTetri = null } = {}) {
    const fail = (message, definite) => Object.assign(new Error(message), { definite });
    try { await getToken(); } catch (e) { throw fail(e.message, true); }
    const res = await authed('POST', `${c.apiBase}/payments/v1/payment/refund/${encodeURIComponent(paymentId)}`, {
      body: amountTetri == null ? {} : { amount: lari(amountTetri) },
      headers: { 'Idempotency-Key': idempotencyKey }
    });
    if (!res.ok) throw fail(`BOG refund: HTTP ${res.status} ${clean(await res.text().catch(() => ''), 200)}`.trim(), res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 409);
    const j = await res.json().catch(() => null);
    if (!j || !(j.action_id || j.key)) throw fail('BOG refund: unexpected response', false);
    return { actionId: j.action_id ? String(j.action_id) : null };
  }

  function verifySignature(rawBody, signatureB64) {
    if (!signatureB64) return false;
    try {
      const v = crypto.createVerify('RSA-SHA256');
      v.update(rawBody);
      v.end();
      return v.verify(c.publicKey, signatureB64, 'base64');
    } catch (e) {
      return false;
    }
  }

  function parseWebhook(rawBody, headers) {
    const signatureChecked = !!c.publicKey;
    const signatureOk = signatureChecked ? verifySignature(rawBody, headers['callback-signature']) : true;
    let j = null;
    try { j = JSON.parse(rawBody.toString('utf8')); } catch (e) { /* не JSON */ }
    const b = j && j.body;
    return {
      signatureChecked,
      signatureOk,
      paymentId: b && b.order_id ? String(b.order_id) : null,
      externalOrderId: b && b.external_order_id ? String(b.external_order_id) : null
    };
  }

  /** Проверка ключей без создания платежа: просто получаем токен */
  async function checkCredentials() {
    await getToken(true);
    return { signatureKey: !!c.publicKey };
  }

  return { name: 'bog', enabled: c.enabled, createPayment, getStatus, refund, parseWebhook, checkCredentials, _mapStatus: mapStatus };
}

module.exports = { makeBog };
