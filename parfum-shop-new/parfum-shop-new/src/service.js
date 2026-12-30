'use strict';
/**
 * Вся бизнес-логика без привязки к Express (чтобы её можно было тестировать отдельно).
 * Цены всегда берутся из базы сервера — цифрам из браузера не доверяем.
 */
const crypto = require('node:crypto');
const { HttpError, clean, digits, nowIso } = require('./util');
const { quoteDelivery } = require('./delivery');

const { upsertProducts } = require('./seed');
const { makeBankTransfer } = require('./bank-transfer');
const { cleanOrderSize } = require('./sizes');
const { cleanVariantId } = require('./variants');
const { parseRefundDetails } = require('./refund-details');
const { makeOrderCleanup } = require('./order-cleanup');
const { makeMemoryVault } = require('./vault');

const LANGS = ['ru', 'ka', 'en'];
const OFFLINE_METHODS = ['courier', 'cash'];
// Банковский перевод: без онлайн-шлюза, доступен только если включён в админке и указаны реквизиты
const TRANSFER = 'transfer';
const isOfflineMethod = m => OFFLINE_METHODS.includes(m) || m === TRANSFER;
const ONLINE_METHODS = ['bog', 'tbc', 'stripe'];
// Этапы выполнения заказа (их отмечает владелец). Оплата хранится отдельно, в поле status.
const STAGES = ['new', 'confirmed', 'packing', 'shipped', 'delivered', 'cancelled'];
// Покупатель может сам отменить заказ только до передачи в доставку
const CUSTOMER_CANCEL_STAGES = ['new', 'confirmed', 'packing'];
const CUSTOMER_CANCEL_STATUSES = ['new', 'paid', 'pending_payment'];

// Телефон: только цифры, пробелы, скобки, дефисы, точки и «+» в начале; 9–15 цифр
function isValidPhone(raw) {
  const v = String(raw == null ? '' : raw).trim();
  if (!/^\+?[\d\s().-]+$/.test(v)) return false;
  const n = v.replace(/\D/g, '').length;
  if (n < 9 || n > 15) return false;
  // Известные коды стран из выпадающего списка корзины: точная длина номера
  if (/^\+\s*9\s*9\s*5/.test(v)) return n === 12; // Грузия: +995 и 9 цифр
  if (/^\+\s*7/.test(v)) return n === 11;           // +7 (Россия, Казахстан): +7 и 10 цифр
  return true;
}
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const CLIENT_KEY_RE = /^[a-f0-9]{32,64}$/;
// Банк так и не ответил о возврате: через это время администратор может отметить возврат вручную
const REFUND_STUCK_MS = 24 * 3600 * 1000;
// Потерянный запрос на возврат повторяется не раньше: банк должен успеть показать операцию, если она уже создана
const REFUND_RETRY_MS = 2 * 60 * 1000;
const MAX_QTY = 50;
const MAX_LINES = 30;
const MAX_TOTAL_TETRI = 10000000; // 100 000 ₾ — защита от ошибочных или подставных заказов

// vault шифрует реквизиты для возврата. Сервер передаёт свой, с постоянным ключом; ключ по умолчанию живёт только в памяти (для тестов)
function makeService({ db, cfg, payments, telegram, live = null, onOrderEvent = null, vault = makeMemoryVault() }) {
  const bank = makeBankTransfer(db);
  // Архив заказов, которые оплачены и доставлены (срок — ORDER_ARCHIVE_AFTER_HOURS)
  const cleanup = makeOrderCleanup({ db, hours: cfg.orderArchiveAfterHours, onArchived: id => { if (typeof onOrderEvent === 'function') onOrderEvent(id, 'archived'); } });
  // Уведомление в Telegram, если такой метод есть (в тестах и старых версиях его может не быть)
  const tg = (name, ...args) => {
    try {
      if (!telegram) return;
      if (typeof telegram[name] === 'function') return telegram[name](...args);
      // Запасной вариант для старого объекта уведомлений: только напоминание о возврате денег
      if (name === 'refundNeeded' && typeof telegram.send === 'function') {
        const o = args[0];
        telegram.send(`↩️ <b>Требуется возврат средств: заказ ${o.id}</b>\nСумма ${(o.total_tetri / 100).toFixed(2)} ₾ (${o.provider || o.method}). Верните деньги покупателю в кабинете банка и подтвердите возврат в админке.`);
      }
    } catch (e) { /* уведомление необязательно */ }
  };
  const q = {
    product: db.prepare('SELECT * FROM products WHERE id = ? AND active = 1'),
    products: db.prepare('SELECT * FROM products WHERE active = 1 ORDER BY id'),
    orderById: db.prepare('SELECT * FROM orders WHERE id = ?'),
    orderByProvider: db.prepare('SELECT * FROM orders WHERE provider = ? AND provider_payment_id = ?'),
    insertOrder: db.prepare(`INSERT INTO orders (id, created_at, updated_at, customer_name, phone, address, lang, items_json, total_tetri, currency, method, status, access_hash, client_key, client_fp, delivery_json)
                             VALUES (@id, @now, @now, @name, @phone, @address, @lang, @items, @total, 'GEL', @method, @status, @access, @ckey, @cfp, @delivery)`),
    orderByClientKey: db.prepare('SELECT * FROM orders WHERE client_key = ?'),
    releaseClientKey: db.prepare('UPDATE orders SET client_key = NULL WHERE id = ?'),
    setProvider: db.prepare('UPDATE orders SET provider = ?, provider_payment_id = ?, pay_url = ?, updated_at = ? WHERE id = ?'),
    transition: db.prepare('UPDATE orders SET status = ?, updated_at = ?, paid_at = COALESCE(?, paid_at), note = COALESCE(?, note) WHERE id = ? AND status = ?'),
    setStatusAny: db.prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?'),
    setStage: db.prepare('UPDATE orders SET stage = ?, updated_at = ?, shipped_at = COALESCE(?, shipped_at), delivered_at = COALESCE(?, delivered_at) WHERE id = ?'),
    setTracking: db.prepare('UPDATE orders SET courier = ?, tracking_code = ?, tracking_url = ?, delivery_note = ?, updated_at = ? WHERE id = ?'),
    cancelInfo: db.prepare('UPDATE orders SET cancelled_at = ?, cancelled_by = ?, updated_at = ? WHERE id = ?'),
    uncancel: db.prepare(`UPDATE orders SET cancelled_at = NULL, cancelled_by = NULL, refund_state = CASE WHEN refund_state = 'pending' THEN NULL ELSE refund_state END,
                          refund_method = NULL, refund_target = NULL, refund_tail = NULL, refund_details_at = NULL, refund_error = NULL, updated_at = ? WHERE id = ?`),
    refundReset: db.prepare(`UPDATE orders SET refund_method = NULL, refund_target = NULL, refund_tail = NULL, refund_details_at = NULL, updated_at = ? WHERE id = ? AND refund_state = 'pending' AND refund_target IS NOT NULL`),
    lastPaidEvent: db.prepare(`SELECT detail FROM order_events WHERE order_id = ? AND kind = 'paid' ORDER BY id DESC LIMIT 1`),
    refundSent: db.prepare(`UPDATE orders SET refund_known = ? WHERE id = ? AND refund_state = 'processing'`),
    bankRefund: db.prepare('UPDATE orders SET bank_refund_at = ? WHERE id = ?'),
    refundPending: db.prepare(`UPDATE orders SET refund_state = 'pending', updated_at = ? WHERE id = ? AND refund_state IS NULL`),
    // Каждый шаг возврата срабатывает только из нужного состояния: повторный клик или callback банка ничего не меняет
    // Деньги возвращены — полный номер больше не нужен, в базе остаются только способ и последние 4 знака
    refundDone: db.prepare(`UPDATE orders SET refund_state = 'done', refund_confirmed_at = @now, refund_via = @via, refund_error = NULL, refund_target = NULL, status = CASE WHEN status = 'paid' THEN 'refunded' ELSE status END, updated_at = @now
                            WHERE id = @id AND stage = 'cancelled' AND (refund_state IN ('pending', 'processing') OR (refund_state IS NULL AND status = 'paid'))`),
    refundDetails: db.prepare('UPDATE orders SET refund_method = ?, refund_target = ?, refund_tail = ?, refund_details_at = ?, updated_at = ? WHERE id = ? AND refund_target IS NULL'),
    refundStart: db.prepare(`UPDATE orders SET refund_state = 'processing', refund_key = ?, refund_action_id = NULL, refund_known = NULL, refund_error = NULL, refund_requested_at = ?, updated_at = ?
                             WHERE id = ? AND stage = 'cancelled' AND status = 'paid' AND (refund_state = 'pending' OR refund_state IS NULL)`),
    refundAction: db.prepare(`UPDATE orders SET refund_action_id = ?, refund_error = NULL WHERE id = ? AND refund_state = 'processing'`),
    refundNote: db.prepare(`UPDATE orders SET refund_error = ? WHERE id = ? AND refund_state = 'processing'`),
    refundBack: db.prepare(`UPDATE orders SET refund_state = 'pending', refund_key = NULL, refund_action_id = NULL, refund_error = ?, updated_at = ? WHERE id = ? AND refund_state = 'processing'`),
    refundsInBank: db.prepare(`SELECT * FROM orders WHERE refund_state = 'processing' AND provider_payment_id IS NOT NULL`),
    setNotified: db.prepare('UPDATE orders SET notified_at = ?, notified_by = ?, updated_at = ? WHERE id = ?'),
    staffOrders: db.prepare(`SELECT * FROM orders WHERE status NOT IN ('failed') AND archived_at IS NULL ORDER BY created_at DESC LIMIT 150`),
    markPaidOffline: db.prepare(`UPDATE orders SET status = 'paid', paid_at = ?, updated_at = ? WHERE id = ? AND status = 'new' AND provider IS NULL`),
    markUnpaidOffline: db.prepare(`UPDATE orders SET status = 'new', paid_at = NULL, refund_state = NULL, updated_at = ? WHERE id = ? AND status = 'paid' AND provider IS NULL AND (refund_state IS NULL OR refund_state = 'pending')`),
    insertOrderEvent: db.prepare('INSERT INTO order_events (order_id, created_at, kind, detail) VALUES (?, ?, ?, ?)'),
    eventsByOrder: db.prepare('SELECT created_at, kind, detail FROM order_events WHERE order_id = ? ORDER BY id'),
    pending: db.prepare(`SELECT * FROM orders WHERE status = 'pending_payment' AND provider_payment_id IS NOT NULL AND created_at < ? AND created_at > ?`),
    orderByPhone: db.prepare('SELECT id, phone FROM orders'),
    insertReview: db.prepare('INSERT INTO reviews (created_at, author, rating, text, order_id, approved) VALUES (?, ?, ?, ?, ?, 0)'),
    approvedReviews: db.prepare('SELECT id, created_at, author, rating, text FROM reviews WHERE approved = 1 ORDER BY id DESC LIMIT 100'),
    allReviews: db.prepare('SELECT * FROM reviews ORDER BY id DESC LIMIT 500'),
    setReview: db.prepare('UPDATE reviews SET approved = ? WHERE id = ?'),

    allOrders: db.prepare('SELECT * FROM orders WHERE archived_at IS NULL ORDER BY created_at DESC LIMIT 2000'),
    archivedOrders: db.prepare('SELECT id, phone, customer_name FROM orders WHERE archived_at IS NOT NULL ORDER BY created_at DESC'),
    insertEvent: db.prepare('INSERT INTO payment_events (created_at, provider, payload) VALUES (?, ?, ?)'),
    pruneEvents: db.prepare('DELETE FROM payment_events WHERE id NOT IN (SELECT id FROM payment_events ORDER BY id DESC LIMIT 5000)')
  };

  const deliveryOf = o => (o.delivery_json ? JSON.parse(o.delivery_json) : null);
  const parseItems = o => ({ ...o, items: JSON.parse(o.items_json), delivery: deliveryOf(o) });

  // ---------- Реквизиты для возврата: в базе только в зашифрованном виде ----------
  const refundAad = id => 'refund:' + id;
  const tailOf = target => String(target).slice(-4);
  const storeRefundDetails = (id, d) => {
    const now = nowIso();
    return q.refundDetails.run(d.method, vault.seal(d.target, refundAad(id)), tailOf(d.target), now, now, id).changes > 0;
  };
  // Версия 2.1.0 хранила номера открытым текстом: шифруем их, а у завершённых возвратов стираем
  (function sealOldDetails() {
    const plain = db.prepare('SELECT id, refund_target, refund_state FROM orders WHERE refund_target IS NOT NULL').all().filter(o => !vault.isSealed(o.refund_target));
    const wiped = db.prepare(`SELECT value FROM shop_settings WHERE key = 'old_numbers_wiped'`).get();
    if (!plain.length && wiped) return;
    if (plain.length) {
      const set = db.prepare('UPDATE orders SET refund_target = ?, refund_tail = ? WHERE id = ?');
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec(`DELETE FROM shop_settings WHERE key = 'old_numbers_wiped'`);
        for (const o of plain) set.run(o.refund_state === 'done' ? null : vault.seal(o.refund_target, refundAad(o.id)), tailOf(o.refund_target), o.id);
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      console.log('[refund] зашифрованы реквизиты для возврата, сохранённые прежней версией: ' + plain.length);
    }
    // Прежняя версия не затирала удалённое: старые копии номеров могли остаться в свободном месте файла базы и в журнале -wal.
    // Один раз переписываем файл целиком. Не вышло (например, мало места на диске) — попробуем при следующем запуске
    try {
      db.exec('VACUUM');
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      db.prepare(`INSERT OR REPLACE INTO shop_settings (key, value, updated_at) VALUES ('old_numbers_wiped', '1', ?)`).run(nowIso());
    } catch (e) { console.warn('⚠️ Не удалось переписать файл базы, в нём могут остаться старые копии номеров для возврата: ' + e.message); }
  })();

  function newOrderId() {
    for (let i = 0; i < 20; i++) {
      const id = 'ORD-' + crypto.randomInt(100000, 1000000);
      if (!q.orderById.get(id) && !cleanup.isUsedId(id)) return id;
    }
    throw new HttpError(500, 'id_generation_failed');
  }

  function publicMethods() {
    return { online: payments.enabledNames(), offline: bank.available() ? [...OFFLINE_METHODS, TRANSFER] : OFFLINE_METHODS };
  }

  // Каждое изменение заказа записывается в историю и сразу сообщается открытым вкладкам (покупателю и админам)
  const addEvent = (orderId, kind, detail) => {
    q.insertOrderEvent.run(orderId, nowIso(), kind, detail == null ? null : JSON.stringify(detail));
    cleanup.touch(orderId);
    if (typeof onOrderEvent === 'function') { try { onOrderEvent(orderId, kind); } catch (e) { /* рассылка необязательна */ } }
  };

  /**
   * Одно понятное покупателю состояние: сначала проблемы с оплатой, потом отмена, потом этап выполнения.
   * Ключи совпадают с переводами на сайте (st_...).
   */
  function displayStatus(o) {
    if (o.refund_state === 'done') return 'cancelled_refunded';
    if (o.refund_state === 'pending' || o.refund_state === 'processing') return 'cancelled_refund_pending';
    if (o.stage === 'cancelled' && o.status === 'pending_payment') return 'cancelled';
    if (['pending_payment', 'failed', 'review', 'refunded'].includes(o.status)) return o.status;
    if (o.stage === 'cancelled' || o.status === 'cancelled') return 'cancelled';
    if (o.stage === 'new' && o.status === 'paid') return 'paid';
    return o.stage || 'new';
  }

  function historyOf(orderId) {
    const out = [];
    for (const e of q.eventsByOrder.all(orderId)) {
      let d = null;
      try { d = e.detail ? JSON.parse(e.detail) : null; } catch (err) { /* ignore */ }
      if (e.kind === 'created') out.push({ key: 'new', at: e.created_at });
      else if (e.kind === 'stage' && d && d.to) out.push({ key: d.to, at: e.created_at, note: d.note || undefined, by: d.by || undefined });
      else if (['paid', 'failed', 'refunded', 'review'].includes(e.kind)) out.push({ key: e.kind, at: e.created_at });
      else if (e.kind === 'refund_requested') out.push({ key: 'refund_processing', at: e.created_at });
      else if (e.kind === 'refund_failed') out.push({ key: 'refund_failed', at: e.created_at, note: (d && d.reason) || undefined, internal: true });
      else if (e.kind === 'bank_refund') out.push({ key: 'bank_refund', at: e.created_at, internal: true });
      else if (e.kind === 'unpaid') {
        // отметку об оплате сняли как ошибочную — покупателю её больше не показываем
        for (const h of out) if (h.key === 'paid') h.internal = true;
        out.push({ key: 'unpaid', at: e.created_at, internal: true });
      }
      else if (e.kind === 'refund_pending') out.push({ key: 'cancelled_refund_pending', at: e.created_at });
      else if (e.kind === 'refund_confirmed') out.push({ key: 'cancelled_refunded', at: e.created_at });
      else if (e.kind === 'refund_target_viewed') out.push({ key: 'target_viewed', at: e.created_at, internal: true });
      else if (e.kind === 'notified') out.push({ key: 'notified', at: e.created_at, by: (d && d.by) || undefined, internal: true });
    }
    return out;
  }

  /**
   * Нужны ли реквизиты для возврата при отмене заказа:
   *   required — заказ оплачен, без реквизитов заявка не принимается;
   *   claim    — банковский перевод ещё не подтверждён магазином: покупатель указывает реквизиты или отвечает, что не платил;
   *   none     — платить было нечем, возвращать нечего.
   */
  const refundFormFor = o => (o.status === 'paid' ? 'required' : o.method === TRANSFER && o.status === 'new' ? 'claim' : 'none');
  const canCustomerCancel = o => CUSTOMER_CANCEL_STAGES.includes(o.stage) && CUSTOMER_CANCEL_STATUSES.includes(o.status) && !o.refund_state;

  // Заказ отменён: если деньги уже получены — помечаем «ожидает возврата средств» (возврат делает человек вручную)
  function afterCancel(orderId, by) {
    const o = q.orderById.get(orderId);
    const now = nowIso();
    q.cancelInfo.run(now, by, now, o.id);
    if (o.status === 'paid' && !o.refund_state) {
      if (q.refundPending.run(now, o.id).changes) { addEvent(o.id, 'refund_pending', { by }); tg('refundNeeded', o, by); }
    } else if (by === 'customer') tg(o.refund_target ? 'refundClaim' : 'cancelled', o, by);
  }

  // ---------- Каталог ----------
  function listProducts() {
    return q.products.all().map(p => ({ id: p.id, priceTetri: p.price_tetri, inStock: p.in_stock !== 0, name: { ru: p.name_ru, ka: p.name_ka, en: p.name_en } }));
  }

  // ---------- Заказ ----------
  function validateOrderInput(body) {
    const b = body && typeof body === 'object' ? body : {};
    const c = b.customer && typeof b.customer === 'object' ? b.customer : {};
    const name = clean(c.name, 100);
    const phone = clean(c.phone, 30);
    const address = clean(c.address, 300);
    if (!name || !address) throw new HttpError(400, 'missing_fields', 'Name and address are required');
    if (!isValidPhone(phone)) throw new HttpError(400, 'bad_phone', 'Invalid phone number');
    if (!Array.isArray(b.items) || !b.items.length || b.items.length > MAX_LINES) throw new HttpError(400, 'bad_items', 'Cart is empty or too large');
    // Позиции объединяются по паре «товар + размер»: один товар разных размеров — отдельные строки заказа
    const merged = new Map();
    for (const it of b.items) {
      const id = Number(it && it.id);
      const qty = Number(it && it.qty);
      const size = cleanOrderSize(it && it.size);
      const variantId = cleanVariantId(it && it.variantId);
      if (!Number.isInteger(id) || !Number.isInteger(qty) || qty < 1 || qty > MAX_QTY || size === null || variantId === null) throw new HttpError(400, 'bad_items', 'Invalid item');
      // позиция корзины = товар + вариант (+ размер): 30 მლ и 100 მლ одного аромата — разные строки со своими ценами
      const key = id + '|' + size + '|' + variantId;
      const prev = merged.get(key);
      merged.set(key, { id, size, variantId, qty: Math.min((prev ? prev.qty : 0) + qty, MAX_QTY) });
    }
    const method = String(b.method || '').toLowerCase();
    if (![...OFFLINE_METHODS, TRANSFER, ...ONLINE_METHODS].includes(method)) throw new HttpError(400, 'bad_method', 'Unknown payment method');
    if (method === TRANSFER && !bank.available()) throw new HttpError(400, 'method_unavailable', 'This payment method is not available');
    const lang = LANGS.includes(b.lang) ? b.lang : 'ka';
    // Сумма, которую покупатель видел в корзине (в тетри). Необязательна; если прислана — должна совпасть с расчётом сервера
    let expectedTotal = null;
    if (b.expectedTotalTetri !== undefined && b.expectedTotalTetri !== null) {
      expectedTotal = Number(b.expectedTotalTetri);
      if (!Number.isInteger(expectedTotal) || expectedTotal < 0) throw new HttpError(400, 'bad_total', 'Invalid expected total');
    }
    // Город доставки: только его номер в списке тарифов. Стоимость из корзины не принимается
    const city = typeof b.city === 'string' ? clean(b.city, 40) : '';
    return { name, phone, address, city, items: merged, method, lang, expectedTotal };
  }

  function methodDisabledByAdmin(method, s) {
    if (ONLINE_METHODS.includes(method)) return s.showPayCard === false || !!(s.payGateways && typeof s.payGateways === 'object' && s.payGateways[method] === false);
    if (method === 'courier') return s.showPayCourier === false;
    if (method === 'cash') return s.showPayCash === false;
    return false;
  }

  // ---------- Повтор одной и той же попытки оформления ----------
  // Браузер присылает случайный номер попытки (clientKey) и повторяет его, пока не получит ответ. Если заказ уже создан,
  // а ответ потерялся, покупатель получает тот же заказ. Ключ заказа выводится из номера попытки, поэтому он тоже тот же.
  const clientKeyOf = body => (body && typeof body === 'object' && typeof body.clientKey === 'string' && CLIENT_KEY_RE.test(body.clientKey) ? body.clientKey : '');
  const accessFrom = clientKey => sha256('order-access:' + clientKey).slice(0, 32);
  const fingerprint = v => sha256(JSON.stringify([v.name, v.phone, v.address, v.method, [...v.items.values()].map(i => [i.id, i.size, i.variantId, i.qty]).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)), ...(v.city ? [v.city] : [])]));
  const placing = new Map(); // попытки, которые обрабатываются прямо сейчас

  function placedOrder(clientKey, body) {
    const o = q.orderByClientKey.get(sha256(clientKey));
    if (!o) return null;
    // Оплата не прошла, заказ отменён или сервер остановился до создания платежа: такая попытка закончена, можно оформлять заново
    // (отправленный или доставленный заказ — другое дело, см. moved ниже)
    const dead = o.status === 'failed' || o.stage === 'cancelled' || (o.status === 'pending_payment' && !o.pay_url);
    if (dead) { q.releaseClientKey.run(o.id); return null; }
    // Заказ уже отправлен, доставлен или в архиве: похоже, покупатель хочет ещё один такой же. Говорим о прежнем, корзина
    // остаётся, следующее нажатие оформит новый. Сразу создавать второй нельзя: это может быть и запоздалый повтор
    const moved = ['shipped', 'delivered'].includes(o.stage) || !!o.archived_at;
    let same = false;
    try { same = !moved && fingerprint(validateOrderInput(body)) === o.client_fp; } catch (e) { /* корзина уже другая */ }
    return { orderId: o.id, accessKey: accessFrom(clientKey), status: o.status, totalTetri: o.total_tetri, repeated: true, ...(same ? {} : { changed: true }),
      // Что именно принято: корзина в браузере с тех пор могла измениться
      order: { name: o.customer_name, phone: o.phone, address: o.address, method: o.method, items: JSON.parse(o.items_json) }, delivery: deliveryOf(o),
      ...(o.status === 'pending_payment' ? { redirectUrl: o.pay_url } : {}),
      ...(o.method === TRANSFER && o.status === 'new' ? { transfer: bank.publicDetails() } : {}) };
  }

  /** Эта попытка уже принята или принимается: ограничение частоты заказов к ней не относится */
  function isRepeatOrder(body) {
    const k = clientKeyOf(body);
    return !!k && (placing.has(k) || !!placedOrder(k, body));
  }

  function createOrder(body) {
    const k = clientKeyOf(body);
    if (!k) return placeOrder(body, '');
    // Первая попытка ещё ждёт банк. Дожидаемся её и отвечаем уже на этот запрос: корзина или способ оплаты могли смениться
    if (placing.has(k)) { const again = () => createOrder(body); return placing.get(k).then(again, again); }
    const p = (async () => placedOrder(k, body) || placeOrder(body, k))();
    placing.set(k, p);
    const done = () => placing.delete(k);
    p.then(done, done);
    return p;
  }

  async function placeOrder(body, clientKey) {
    const v = validateOrderInput(body);

    // Наличие по живым данным админки (то же, что видит витрина); если облако недоступно — по каталогу сервера
    let liveProducts = null;
    let liveSettings = null;
    if (live && typeof live.getState === 'function') {
      try {
        const st = await live.getState();
        if (st && Array.isArray(st.products)) liveProducts = new Map(st.products.map(p => [Number(p && p.id), p]));
        if (st && st.settings && typeof st.settings === 'object') liveSettings = st.settings;
      } catch (e) { /* без облака */ }
    }
    // Способ оплаты, выключенный админом, нельзя использовать и прямым запросом к API (в обход корзины)
    if (liveSettings && methodDisabledByAdmin(v.method, liveSettings)) throw new HttpError(400, 'method_unavailable', 'This payment method is not available');

    // Цены и названия — только из базы
    const items = [];
    let total = 0;
    const lines = new Map();
    for (const { id, qty, size: askedSize, variantId } of v.items.values()) {
      const p = q.product.get(id);
      if (!p) throw new HttpError(400, 'unknown_product', `Product ${id} is not available`);
      const lp = liveProducts && liveProducts.get(id);
      if (p.in_stock === 0 || (lp && lp.inStock === false)) throw new HttpError(409, 'out_of_stock', `Product ${id} is out of stock`);
      // Размер: у товара с размерной сеткой обязателен и должен быть среди отмеченных админом; у товара без сетки — не нужен
      let size = askedSize;
      if (lp) {
        const hasGrid = lp.sizeType === 'clothing' || lp.sizeType === 'shoes';
        if (hasGrid && !size) throw new HttpError(400, 'size_required', `Choose a size for product ${id}`);
        if (hasGrid && !(Array.isArray(lp.sizes) && lp.sizes.includes(size))) throw new HttpError(409, 'size_unavailable', `Size ${size} of product ${id} is not available`);
        if (!hasGrid) size = '';
      }
      // Вариант (объём): у товара с вариантами обязателен, должен быть в наличии; цена — строго цена этого варианта из базы
      const vars = lp && Array.isArray(lp.variants) ? lp.variants : [];
      let variant = null;
      if (vars.length) {
        if (!variantId) throw new HttpError(400, 'variant_required', `Choose a variant for product ${id}`);
        variant = vars.find(x => x && x.id === variantId) || null;
        if (!variant || variant.inStock === false) throw new HttpError(409, 'variant_unavailable', `Variant ${variantId} of product ${id} is not available`);
      } else if (variantId && !lp) {
        throw new HttpError(409, 'variant_unavailable', `Variant ${variantId} of product ${id} is not available`);
      }
      const priceTetri = variant ? Math.round(Number(variant.price) * 100) : p.price_tetri;
      if (!Number.isInteger(priceTetri) || priceTetri <= 0) throw new HttpError(409, 'variant_unavailable', `Product ${id} has no valid price`);
      const key = id + '|' + size + '|' + (variant ? variant.id : '');
      const line = lines.get(key);
      if (line) line.qty = Math.min(line.qty + qty, MAX_QTY);
      else lines.set(key, { id: p.id, qty, priceTetri, name: { ru: p.name_ru, ka: p.name_ka, en: p.name_en }, ...(size ? { size } : {}), ...(variant ? { variantId: variant.id, variant: variant.label } : {}) });
    }
    for (const it of lines.values()) { items.push(it); total += it.priceTetri * it.qty; }
    if (!Number.isInteger(total) || total <= 0) throw new HttpError(400, 'bad_total', 'Order total must be positive');
    // Доставка — по тарифам из базы для выбранного города; порог бесплатной доставки сравнивается с суммой товаров
    // «На месте» — самовывоз: город не нужен, доставка не начисляется
    const delivery = v.method === 'cash' ? null : quoteDelivery(liveSettings && liveSettings.delivery, v.city, total);
    if (delivery) total += delivery.priceTetri;
    if (total > MAX_TOTAL_TETRI) throw new HttpError(400, 'bad_total', 'Order total is too large');
    // Сумма считается только на сервере по ценам из базы. Если в корзине покупатель видел другую — заказ не создаём,
    // чтобы он не заплатил сумму, которую не видел (цены поменялись, пока была открыта корзина)
    if (v.expectedTotal !== null && v.expectedTotal !== total) throw new HttpError(409, 'total_mismatch', `Total changed: server ${total}, cart ${v.expectedTotal}`);

    const online = !isOfflineMethod(v.method);
    let provider = null;
    if (online) {
      provider = payments.get(v.method);
      if (!provider || !provider.enabled) throw new HttpError(400, 'method_unavailable', 'This payment method is not available');
    }

    const id = newOrderId();
    // Ключ заказа получает только браузер покупателя. Без него нельзя подтвердить получение и указать, куда вернуть деньги:
    // номер заказа и телефон знают и другие
    const accessKey = clientKey ? accessFrom(clientKey) : crypto.randomBytes(16).toString('hex');
    q.insertOrder.run({ id, now: nowIso(), name: v.name, phone: v.phone, address: v.address, lang: v.lang, items: JSON.stringify(items), total, method: v.method, status: online ? 'pending_payment' : 'new',
      access: sha256(accessKey), ckey: clientKey ? sha256(clientKey) : null, cfp: clientKey ? fingerprint(v) : null, delivery: delivery ? JSON.stringify(delivery) : null });
    const order = parseItems(q.orderById.get(id));
    addEvent(id, 'created', { method: v.method });

    if (!online) {
      telegram.newOrder(order);
      if (v.method === TRANSFER) return { orderId: id, accessKey, status: 'new', totalTetri: total, delivery, transfer: bank.publicDetails() };
      return { orderId: id, accessKey, status: 'new', totalTetri: total, delivery };
    }

    try {
      const pay = await provider.createPayment(order);
      q.setProvider.run(provider.name, pay.paymentId, pay.redirectUrl, nowIso(), id);
      return { orderId: id, accessKey, status: 'pending_payment', totalTetri: total, delivery, redirectUrl: pay.redirectUrl };
    } catch (e) {
      console.error(`[${provider.name}] createPayment failed for ${id}:`, e.message);
      q.setStatusAny.run('failed', nowIso(), id);
      q.releaseClientKey.run(id); // покупатель сразу может попробовать ещё раз
      throw new HttpError(502, 'payment_create_failed', 'Could not create the payment');
    }
  }

  // Публичный статус: нужен и номер заказа, и телефон (последние цифры), чтобы нельзя было перебирать чужие заказы
  function publicOrderStatus(id, phone) {
    const o = q.orderById.get(clean(id, 20));
    const pd = digits(phone);
    const od = o ? digits(o.phone) : '';
    if ((!o || pd.length < 7 || !(od.endsWith(pd) || pd.endsWith(od))) && cleanup.wasClosed(id, phone)) throw new HttpError(410, 'order_closed', 'The order is paid, delivered and closed');
    if (!o || pd.length < 7 || !(od.endsWith(pd) || pd.endsWith(od))) throw new HttpError(404, 'not_found');
    const tracking = (o.courier || o.tracking_code || o.tracking_url || o.delivery_note)
      ? { courier: o.courier || '', code: o.tracking_code || '', url: o.tracking_url || '', note: o.delivery_note || '' } : null;
    // status — состояние оплаты (как раньше); display — то, что показываем покупателю; stage — этап выполнения
    return { orderId: o.id, status: o.status, display: displayStatus(o), stage: o.stage, paid: o.status === 'paid', method: o.method, totalTetri: o.total_tetri, tracking,
      canCancel: canCustomerCancel(o), refundForm: refundFormFor(o),
      // Сам номер для возврата не отдаётся даже покупателю: только способ и нужно ли его ещё указать
      refundMethod: o.refund_method || null, needsRefundDetails: o.refund_state === 'pending' && !o.refund_target, cancelledAt: o.cancelled_at || null, refundConfirmedAt: o.refund_confirmed_at || null,
      // Реквизиты для перевода — только владельцу заказа (проверен телефон) и только пока заказ ждёт оплаты
      transfer: o.method === TRANSFER && o.status === 'new' && o.stage !== 'cancelled' ? bank.publicDetails() : null,
      history: historyOf(o.id).filter(h => !h.internal).map(h => ({ key: h.key, at: h.at })) };
  }

  // Страница банка возвращает покупателя на сайт раньше, чем придёт webhook, — поэтому при запросе статуса
  // неоплаченного заказа сразу спрашиваем банк (не чаще раза в 5 секунд на заказ)
  const lastRefresh = new Map();
  async function refreshOrderStatus(id, phone) {
    const pub = publicOrderStatus(id, phone);
    if (pub.status === 'pending_payment') {
      const o = q.orderById.get(pub.orderId);
      const last = lastRefresh.get(o.id) || 0;
      if (o.provider_payment_id && Date.now() - last > 5000) {
        lastRefresh.set(o.id, Date.now());
        if (lastRefresh.size > 2000) lastRefresh.clear();
        try { await reconcileOrder(o); } catch (e) { console.error('[refresh]', o.id, e.message); }
        return publicOrderStatus(id, phone);
      }
    }
    return pub;
  }

  // Покупатель подтверждает получение (только когда заказ уже передан в доставку и только из браузера, где он оформлен).
  // Это отметка о доставке, а не об оплате: получены ли деньги, решает магазин
  function customerReceived(id, phone, accessKey) {
    const pub = publicOrderStatus(id, phone);
    const o = q.orderById.get(pub.orderId);
    if (o.stage !== 'shipped') throw new HttpError(409, 'not_shipped', 'The order has not been shipped yet');
    requireOwner(o, accessKey);
    changeStage(o, 'delivered', 'customer', 'customer');
    const fresh = q.orderById.get(o.id);
    if (fresh.status === 'new') tg('received', fresh);
    return publicOrderStatus(id, phone);
  }

  // Покупатель отменяет заказ сам — только до передачи в доставку
  // Заказы, оформленные до появления ключа, принимаются без него: администратор увидит предупреждение
  function requireOwner(o, accessKey) {
    if (o.access_hash && sha256(typeof accessKey === 'string' ? accessKey : '') !== o.access_hash) throw new HttpError(403, 'bad_order_key', 'This can only be done from the browser where the order was placed');
  }

  // refund = { method, target } — куда вернуть деньги, либо { notPaid: true } для перевода, который ещё не отправлен
  function customerCancel(id, phone, refund, accessKey) {
    const pub = publicOrderStatus(id, phone);
    const o = q.orderById.get(pub.orderId);
    if (!canCustomerCancel(o)) throw new HttpError(409, 'not_cancellable', 'The order can no longer be cancelled online');
    const form = refundFormFor(o);
    if (form === 'required' || (form === 'claim' && !(refund && refund.notPaid === true))) {
      const d = parseRefundDetails(refund);
      requireOwner(o, accessKey);
      storeRefundDetails(o.id, d);
    }
    changeStage(o, 'cancelled', 'customer', 'customer', { allowUnpaid: true });
    return publicOrderStatus(id, phone);
  }

  // Заказ отменил магазин или оплата пришла после отмены: покупатель указывает реквизиты отдельно.
  // Один раз: поменять их по номеру заказа и телефону нельзя, чтобы возврат не увели на чужой счёт
  function customerRefundDetails(id, phone, refund, accessKey) {
    const pub = publicOrderStatus(id, phone);
    if (!pub.needsRefundDetails) throw new HttpError(409, 'refund_details_locked', 'Refund details cannot be changed');
    const d = parseRefundDetails(refund);
    requireOwner(q.orderById.get(pub.orderId), accessKey);
    if (storeRefundDetails(pub.orderId, d)) {
      addEvent(pub.orderId, 'refund_details', { method: d.method });
      tg('refundDetails', q.orderById.get(pub.orderId));
    }
    return publicOrderStatus(id, phone);
  }

  // Оплату отметил не человек, а переход в «доставлен» (наличные курьеру или на месте)
  function paidAutomatically(id) {
    const e = q.lastPaidEvent.get(id);
    try { return !!e && JSON.parse(e.detail).auto === true; } catch (x) { return false; }
  }

  // ---------- Этапы выполнения заказа ----------
  function changeStage(o, stage, note, by, opts = {}) {
    if (!STAGES.includes(stage)) throw new HttpError(400, 'bad_stage');
    // Покупатель может отменить и неоплаченный онлайн-заказ (ушёл со страницы банка или передумал)
    // (админ по-прежнему ждёт ответа банка: для него этот заказ «заморожен», как и раньше)
    const cancelUnpaid = stage === 'cancelled' && o.status === 'pending_payment' && opts.allowUnpaid === true;
    // Пока оплата не подтверждена банком, заказ не продвигаем — иначе можно отправить товар без денег
    if (!cancelUnpaid && (o.status === 'pending_payment' || o.status === 'review')) throw new HttpError(409, 'payment_not_final');
    if ((o.status === 'failed' || o.status === 'refunded') && stage !== 'cancelled') throw new HttpError(409, 'payment_invalid');
    if (o.stage === stage) return false;
    if (o.refund_state === 'processing') throw new HttpError(409, 'refund_in_progress', 'The bank is processing the refund');
    const now = nowIso();
    q.setStage.run(stage, now, stage === 'shipped' ? now : null, stage === 'delivered' ? now : null, o.id);
    // Оплата курьеру/на месте считается полученной, когда МАГАЗИН отметил вручение. Отметка покупателя «получил» деньги не подтверждает
    // (кроме банковского перевода: его владелец подтверждает вручную, когда деньги пришли на счёт)
    if (stage === 'delivered' && by !== 'customer' && o.status === 'new' && !o.provider && OFFLINE_METHODS.includes(o.method) && q.markPaidOffline.run(now, now, o.id).changes) addEvent(o.id, 'paid', { provider: 'offline', auto: true });
    // «Доставлен» поставили по ошибке и вернули заказ назад: вместе с этапом снимается и автоматическая отметка об оплате
    if (stage !== 'delivered' && stage !== 'cancelled' && o.status === 'paid' && !o.provider && paidAutomatically(o.id) && q.markUnpaidOffline.run(now, o.id).changes) addEvent(o.id, 'unpaid', { by: by || 'admin', auto: true });
    addEvent(o.id, 'stage', { from: o.stage, to: stage, note: clean(note, 200) || undefined, by: by || 'admin' });
    // Отмена оплаченного заказа → «ожидает возврата средств» + уведомление в Telegram. Деньги возвращаются вручную.
    if (stage === 'cancelled') afterCancel(o.id, by === 'customer' ? 'customer' : 'admin');
    else if (o.stage === 'cancelled') q.uncancel.run(now, o.id); // заказ вернули в работу: ожидание возврата снимается
    cleanup.touch(o.id);
    return true;
  }

  // ---------- Оплата: единая точка обработки результата ----------
  async function reconcileOrder(order) {
    const provider = payments.get(order.provider);
    if (!provider || !provider.enabled || !order.provider_payment_id) return null;
    const info = await provider.getStatus(order.provider_payment_id);
    return applyBankStatus(order, info);
  }

  function applyBankStatus(order, info) {
    const now = nowIso();
    // Заказ отменён и ждёт возврата: ответ банка относится к возврату, а не к оплате
    const cur = q.orderById.get(order.id);
    if (cur && (cur.refund_state === 'processing' || (cur.refund_state === 'pending' && info.status === 'refunded'))) return settleRefund(cur, info);
    if (cur && info.status === 'paid' && ['paid', 'review', 'pending_payment', 'failed'].includes(cur.status) && !!info.partialRefund !== !!cur.bank_refund_at) {
      q.bankRefund.run(info.partialRefund ? now : null, cur.id);
      if (info.partialRefund) { addEvent(cur.id, 'bank_refund'); tg('bankRefund', cur); }
      cleanup.touch(cur.id);
    }
    if (info.status === 'paid') {
      // Платёж в банке должен относиться именно к этому заказу (банк возвращает наш номер заказа)
      const extId = info.externalOrderId == null ? '' : String(info.externalOrderId);
      if (extId && extId !== order.id) {
        const from = order.status === 'failed' ? 'failed' : 'pending_payment';
        const changed = q.transition.run('review', now, null, 'Order id mismatch: bank=' + clean(extId, 40), order.id, from).changes;
        if (changed) { addEvent(order.id, 'review', { bankOrder: clean(extId, 40) }); telegram.mismatch(order, 'order ' + clean(extId, 40)); }
        return 'review';
      }
      // Оплата пришла уже после того, как заказ был помечен «не оплачен» (сессия истекла, а банк всё же списал деньги):
      // такой платёж нельзя потерять — заказ переводится в «оплачен» (или «проверить», если сумма не совпала)
      const from = order.status === 'failed' ? 'failed' : 'pending_payment';
      const amountOk = info.amountTetri === order.total_tetri && (!info.currency || info.currency === 'GEL');
      if (!amountOk) {
        const changed = q.transition.run('review', now, null, 'Amount mismatch: bank=' + info.amountTetri + ' ' + info.currency, order.id, from).changes;
        if (changed) { addEvent(order.id, 'review', { bank: info.amountTetri }); telegram.mismatch(order, `${(info.amountTetri / 100).toFixed(2)} ${info.currency || ''}`); }
        return 'review';
      }
      // переход выполняется ровно один раз — повторный webhook не даст второго уведомления
      const changed = q.transition.run('paid', now, now, null, order.id, from).changes;
      if (changed) {
        addEvent(order.id, 'paid', { provider: order.provider, ...(from === 'failed' ? { late: true } : {}) });
        const fresh = q.orderById.get(order.id);
        telegram.paid(parseItems(fresh));
        // Оплата пришла уже после отмены заказа покупателем — деньги нужно вернуть
        if (fresh.stage === 'cancelled' && !fresh.refund_state && q.refundPending.run(now, fresh.id).changes) {
          addEvent(fresh.id, 'refund_pending', { by: fresh.cancelled_by || 'customer' });
          tg('refundNeeded', fresh, fresh.cancelled_by || 'customer');
        }
      }
      return 'paid';
    }
    if (info.status === 'failed') {
      const changed = q.transition.run('failed', now, null, null, order.id, 'pending_payment').changes;
      if (changed) { addEvent(order.id, 'failed'); telegram.failed(order); }
      return 'failed';
    }
    if (info.status === 'refunded') {
      const changed = q.transition.run('refunded', now, null, null, order.id, 'paid').changes || q.transition.run('refunded', now, null, null, order.id, 'pending_payment').changes;
      if (changed) { addEvent(order.id, 'refunded'); telegram.refunded(order); }
      return 'refunded';
    }
    return 'pending';
  }

  // ---------- Возврат через банк ----------
  // Банк, через который прошла оплата, умеет возвращать деньги и его ключи заданы в переменных окружения
  function bankRefundProvider(o) {
    const p = o.provider && o.provider_payment_id ? payments.get(o.provider) : null;
    return p && p.enabled && typeof p.refund === 'function' && o.status === 'paid' ? p : null;
  }

  function finishRefund(id, via, by) {
    if (!q.refundDone.run({ id, via, now: nowIso() }).changes) return false;
    addEvent(id, 'refund_confirmed', { by, via });
    tg('refundConfirmed', q.orderById.get(id));
    return true;
  }

  // Банк отказал: заказ снова «ожидает возврата», причина видна администратору, деньги можно вернуть вручную или повторить
  function refundRejected(id, reason) {
    const text = clean(reason, 300) || 'unknown';
    if (q.refundBack.run(text, nowIso(), id).changes) { addEvent(id, 'refund_failed', { reason: text }); tg('refundFailed', q.orderById.get(id), text); }
    return 'refund_failed';
  }

  /** Сопоставляет заказ с ответом банка. «Возвращено» ставится только когда это подтвердил сам банк */
  function settleRefund(o, info) {
    if (info.externalOrderId && String(info.externalOrderId) !== o.id) return 'review';
    if (info.status === 'refunded') { finishRefund(o.id, 'bank', 'bank'); return 'refunded'; }
    if (o.refund_state !== 'processing') return 'pending';
    const list = (info.refundActions || []).filter(a => a.id);
    let act = list.find(a => a.id === o.refund_action_id);
    // Ответ на наш запрос потерялся, но в банке появилась новая операция — это она
    if (!act && !o.refund_action_id && o.refund_known) {
      const known = JSON.parse(o.refund_known);
      act = list.filter(a => !known.includes(a.id)).pop();
      if (act) q.refundAction.run(act.id, o.id);
    }
    if (act && /reject|fail|declin/i.test(act.status)) return refundRejected(o.id, act.reason || act.status);
    return 'refund_processing';
  }

  const refundBusy = new Set(); // заказы, по которым запрос к банку выполняется прямо сейчас
  async function sendRefund(id, provider, first = false) {
    if (refundBusy.has(id)) return;
    refundBusy.add(id);
    const { refund_key: key, provider_payment_id: paymentId } = q.orderById.get(id);
    // Пока ждали банк, заказ мог измениться (callback, ручное подтверждение): действуем, только если этот возврат ещё идёт
    const live = () => { const c = q.orderById.get(id); return c && c.refund_state === 'processing' && c.refund_key === key ? c : null; };
    try {
      let info;
      try { info = await provider.getStatus(paymentId); } catch (e) {
        if (!first) throw e;
        if (live()) refundRejected(id, e.message); // деньги ещё не запрошены — просто возвращаемся к ожиданию
        return;
      }
      let o = live();
      if (!o) return;
      const unsent = o.refund_known == null;
      const state = settleRefund(o, info);
      if (unsent && (state === 'review' || (state === 'refund_processing' && info.status !== 'paid'))) { refundRejected(id, 'bank status: ' + (info.rawStatus || info.status)); return; }
      o = live();
      if (!o || state !== 'refund_processing' || info.status !== 'paid' || o.refund_action_id) return;
      if (info.rawStatus === 'refund_requested') return; // возврат уже запрошен (например, в кабинете банка) — ждём итога
      if (!unsent && Date.now() - Date.parse(o.refund_requested_at) < REFUND_RETRY_MS) return;
      const left = info.refundedTetri > 0 ? (info.transferTetri || o.total_tetri) - info.refundedTetri : null;
      if (unsent) q.refundSent.run(JSON.stringify((info.refundActions || []).map(a => a.id)), id);
      try {
        const r = await provider.refund(paymentId, { idempotencyKey: key, amountTetri: left });
        if (r.actionId && live()) q.refundAction.run(r.actionId, id);
      } catch (e) {
        console.error('[refund]', id, e.message);
        if (!live()) return;
        // Отказ на первый запрос — вернуть к ожиданию. Нет ответа или отказ на повтор — первый запрос мог пройти: исход знает только банк
        if (e.definite && unsent) refundRejected(id, e.message); else q.refundNote.run(clean(e.message, 300), id);
        return;
      }
      try {
        const after = await provider.getStatus(paymentId);
        if (live()) settleRefund(live(), after);
      } catch (e) { /* итог придёт callback или сверкой */ }
    } finally { refundBusy.delete(id); }
  }

  /** Возвраты, по которым банк ещё не ответил: узнаём итог, а потерянный запрос отправляем повторно с тем же ключом */
  async function reconcileRefund(o) {
    const provider = bankRefundProvider(o);
    if (!provider || refundBusy.has(o.id)) return;
    if (o.refund_action_id) {
      const info = await provider.getStatus(o.provider_payment_id);
      const cur = q.orderById.get(o.id); // строку читаем после ответа банка: за это время мог начаться другой возврат
      if (cur && cur.refund_key === o.refund_key) settleRefund(cur, info);
      return;
    }
    await sendRefund(o.id, provider);
  }

  async function handleWebhook(providerName, rawBody, headers, ip) {
    const provider = payments.get(providerName);
    if (!provider || !provider.enabled) throw new HttpError(404, 'not_found');
    const evt = provider.parseWebhook(rawBody, headers, ip);
    if (!evt.signatureOk) {
      console.warn(`[${providerName}] webhook rejected: bad signature/ip`);
      throw new HttpError(401, 'bad_signature');
    }
    // В журнал попадают только проверенные (подписанные банком) уведомления: чужие запросы не засоряют базу
    q.insertEvent.run(nowIso(), providerName, rawBody.toString('utf8').slice(0, 4000));
    try { q.pruneEvents.run(); } catch (e) { /* журнал необязателен */ }
    if (evt.ignored) return { ok: true, ignored: true };
    if (!evt.paymentId) throw new HttpError(400, 'no_payment_id');
    const order = q.orderByProvider.get(providerName, evt.paymentId);
    if (!order) {
      console.warn(`[${providerName}] webhook for unknown payment ${evt.paymentId}`);
      return { ok: true, ignored: true }; // отвечаем 200, чтобы банк не слал повторы бесконечно
    }
    // Не верим содержимому callback — спрашиваем статус у банка напрямую
    const result = await reconcileOrder(order);
    return { ok: true, result };
  }

  async function reconcilePending() {
    const olderThan = new Date(Date.now() - 2 * 60 * 1000).toISOString();
    const newerThan = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    for (const o of q.pending.all(olderThan, newerThan)) {
      try { await reconcileOrder(o); } catch (e) { console.error('[reconcile]', o.id, e.message); }
    }
    for (const o of q.refundsInBank.all()) {
      try { await reconcileRefund(o); } catch (e) { console.error('[refund]', o.id, e.message); }
    }
  }

  // ---------- Отзывы ----------
  // Заказ уже удалён автоматически (оплачен и доставлен) — покупатель всё равно может оставить отзыв
  const deletedBuyer = ref => { const id = cleanup.findBuyer(ref); return id ? { id } : null; };

  function createReview(body) {
    const b = body && typeof body === 'object' ? body : {};
    const author = clean(b.author, 80);
    const text = clean(b.text, 1000);
    const rating = Number(b.rating);
    const ref = clean(b.orderRef, 40);
    if (!author || !text || !Number.isInteger(rating) || rating < 1 || rating > 5) throw new HttpError(400, 'bad_review');
    const rd = digits(ref);
    // Отзыв может оставить только тот, у кого есть заказ (по номеру заказа или телефону)
    const match = q.orderByPhone.all().find(o => o.id.toLowerCase() === ref.replace(/[\s#]+/g, '').toLowerCase() || (rd.length >= 7 && digits(o.phone).length >= 7 && (digits(o.phone).endsWith(rd) || rd.endsWith(digits(o.phone))))) || deletedBuyer(ref);
    if (!match) throw new HttpError(403, 'not_a_buyer');
    const r = q.insertReview.run(nowIso(), author, rating, text, match.id);
    telegram.review({ author, rating, text, order_id: match.id });
    return { id: Number(r.lastInsertRowid), status: 'pending_moderation' };
  }

  // Отзыв в общую базу сайта: есть ли заказ с таким номером или телефоном (как в createReview)
  function buyerMatch(ref) {
    const r = clean(ref, 40);
    const rd = digits(r);
    const m = q.orderByPhone.all().find(o => o.id.toLowerCase() === r.replace(/[\s#]+/g, '').toLowerCase() || (rd.length >= 7 && digits(o.phone).length >= 7 && (digits(o.phone).endsWith(rd) || rd.endsWith(digits(o.phone))))) || deletedBuyer(r);
    return m ? m.id : null;
  }
  const notifyReview = r => tg('review', r);

  // ---------- Чат ----------
  // Сама переписка хранится в chat-store.js, здесь только уведомление магазину
  const notifyChat = m => tg('chat', m);

  // ---------- Админ ----------
  const findOrder = id => { const o = q.orderById.get(clean(id, 20)); if (!o) throw new HttpError(404, 'not_found'); return o; };

  function adminShape(o) {
    const provider = o.provider ? payments.get(o.provider) : null;
    const askBank = !!(provider && provider.enabled && o.provider_payment_id);
    const cancelled = o.stage === 'cancelled';
    const refundNeeded = o.refund_state === 'pending' || (cancelled && o.status === 'paid' && !o.refund_state);
    return {
      id: o.id, createdAt: o.created_at, updatedAt: o.updated_at, name: o.customer_name, phone: o.phone, address: o.address, lang: o.lang,
      items: JSON.parse(o.items_json), delivery: deliveryOf(o), totalTetri: o.total_tetri, method: o.method, provider: o.provider || null,
      status: o.status, stage: o.stage, display: displayStatus(o), paid: o.status === 'paid', paidAt: o.paid_at || null,
      tracking: { courier: o.courier || '', code: o.tracking_code || '', url: o.tracking_url || '', note: o.delivery_note || '' },
      shippedAt: o.shipped_at || null, deliveredAt: o.delivered_at || null, note: o.note || '', history: historyOf(o.id),
      cancelledAt: o.cancelled_at || null, cancelledBy: o.cancelled_by || null, refundState: o.refund_state || null, refundConfirmedAt: o.refund_confirmed_at || null,
      // Возврат нужен: заказ отменён после оплаты (новые заказы — refund_state, старые отменённые оплаченные — по статусу)
      refundNeeded,
      // Куда вернуть деньги: в списке только последние 4 знака. Полный номер — отдельным запросом (refundTarget) и только пока он нужен
      refundMethod: o.refund_method || null, refundTail: o.refund_tail || null, hasRefundTarget: !!o.refund_target, refundDetailsAt: o.refund_details_at || null,
      refundVia: o.refund_via || null, refundError: o.refund_error || null, refundRequestedAt: o.refund_requested_at || null,
      refundByBank: refundNeeded && !!bankRefundProvider(o),
      canRefundManually: refundNeeded || (o.refund_state === 'processing' && refundStuck(o)),
      canResetRefund: o.refund_state === 'pending' && !!o.refund_target,
      // Заказ оформлен до появления ключа: подтвердить, что реквизиты указал сам покупатель, нельзя
      refundUnverified: !!o.refund_target && !o.access_hash,
      canCheckBank: askBank && (['pending_payment', 'failed'].includes(o.status) || o.refund_state === 'processing'),
      // Оплата: у отменённого заказа кнопка тоже нужна — деньги могли прийти уже после отмены
      canMarkPaid: (o.status === 'new' && !o.provider && isOfflineMethod(o.method)) || o.status === 'review',
      canUnmarkPaid: o.status === 'paid' && !o.provider && (!o.refund_state || o.refund_state === 'pending'),
      // Доставлен, а оплата не отмечена: заказ остаётся в работе, пока магазин не проверит деньги
      deliveredUnpaid: o.stage === 'delivered' && o.status === 'new',
      deliveredByCustomer: o.stage === 'delivered' && lastDeliveredBy(o.id) === 'customer',
      archiveAt: cleanup.archiveAt(o), archivedAt: o.archived_at || null,
      notifiedAt: o.notified_at || null, notifiedBy: o.notified_by || null
    };
  }

  function lastDeliveredBy(id) {
    const h = historyOf(id).filter(e => e.key === 'delivered').pop();
    return h ? h.by : null;
  }

  // Короткая карточка для сотрудника (младший администратор): только то, что нужно, чтобы уведомить клиента
  function staffShape(o) {
    return { id: o.id, createdAt: o.created_at, name: o.customer_name, phone: o.phone, lang: o.lang, totalTetri: o.total_tetri, method: o.method,
      display: displayStatus(o), items: JSON.parse(o.items_json).map(i => ({ name: i.name, qty: i.qty, ...(i.size ? { size: i.size } : {}), ...(i.variant ? { variant: i.variant } : {}) })), notifiedAt: o.notified_at || null, notifiedBy: o.notified_by || null };
  }

  const refundStuck = o => Date.now() - Date.parse(o.refund_requested_at || 0) > REFUND_STUCK_MS;

  function markNotified(id, by) {
    const o = findOrder(id);
    const now = nowIso();
    const who = clean(by, 60) || 'admin';
    q.setNotified.run(now, who, now, o.id);
    addEvent(o.id, 'notified', { by: who });
    return q.orderById.get(o.id);
  }

  const safeHttpUrl = u => {
    const v = clean(u, 500);
    if (!v) return '';
    try { const x = new URL(v); return x.protocol === 'https:' || x.protocol === 'http:' ? x.href : null; } catch (e) { return null; }
  };

  function gatewayInfo() {
    // Общие предупреждения по переменным Railway для шлюза: опечатки в именах и небезопасный адрес сервера
    const common = prefix => [
      ...((cfg.unknownPaymentVars || []).filter(k => k.toUpperCase().startsWith(prefix + '_')).length
        ? ['Сервер не читает переменные: ' + cfg.unknownPaymentVars.filter(k => k.toUpperCase().startsWith(prefix + '_')).join(', ') + ' — проверьте имя (верхний регистр, без опечаток; список в .env.example)'] : []),
      ...(cfg.publicBaseUrlInsecure ? ['PUBLIC_BASE_URL начинается не с https:// — банки не отправят уведомления об оплате на такой адрес'] : [])
    ];
    const url = cfg.publicBaseUrl;
    const urlMissing = cfg.publicBaseUrl && cfg.siteUrl ? [] : ['PUBLIC_BASE_URL'];
    const need = pairs => pairs.filter(([v]) => !v).map(([, n]) => n);
    const st = cfg.stripe;
    return [
      { name: 'tbc', label: 'TBC Bank', ready: payments.get('tbc').enabled, mode: null,
        missing: [...need([[cfg.tbc.apiKey, 'TBC_API_KEY'], [cfg.tbc.clientId, 'TBC_CLIENT_ID'], [cfg.tbc.clientSecret, 'TBC_CLIENT_SECRET']]), ...urlMissing],
        webhookUrl: url ? `${url}/api/v1/webhooks/tbc` : null, webhookWhere: 'Кабинет мерчанта TBC → Website Management → Callback', warnings: [...common('TBC')] },
      { name: 'bog', label: 'Bank of Georgia', ready: payments.get('bog').enabled, mode: null,
        missing: [...need([[cfg.bog.clientId, 'BOG_CLIENT_ID'], [cfg.bog.clientSecret, 'BOG_CLIENT_SECRET']]), ...urlMissing],
        webhookUrl: url ? `${url}/api/v1/webhooks/bog` : null, webhookWhere: 'Указывать в кабинете не нужно: сервер передаёт адрес в каждом платеже',
        warnings: [...common('BOG'), ...(cfg.bog.publicKeyError ? [cfg.bog.publicKeyError] : payments.get('bog').enabled && !cfg.bog.publicKey ? ['BOG_CALLBACK_PUBLIC_KEY не задан: подпись callback не проверяется (статус всё равно перепроверяется через API банка)'] : [])] },
      { name: 'stripe', label: 'Stripe', ready: payments.get('stripe').enabled, mode: st.keyLooksValid ? (/_live_/.test(st.secretKey) ? 'live' : 'test') : null,
        missing: [...(st.keyLooksValid ? [] : [st.secretKey ? 'STRIPE_SECRET_KEY (нужен секретный ключ sk_live_… или sk_test_…, а не публичный pk_…)' : 'STRIPE_SECRET_KEY']), ...urlMissing],
        webhookUrl: url ? `${url}/api/v1/webhooks/stripe` : null, webhookWhere: 'Stripe Dashboard → Developers → Webhooks → Add endpoint; события: checkout.session.completed, checkout.session.async_payment_succeeded, checkout.session.async_payment_failed, checkout.session.expired',
        warnings: [...common('STRIPE'), ...(st.keyLooksValid && !st.webhookSecret ? ['STRIPE_WEBHOOK_SECRET не задан: оплата подтвердится при возврате покупателя на сайт или в течение 5 минут'] : []),
          ...(st.webhookSecret && st.webhookSecretLooksValid === false ? ['STRIPE_WEBHOOK_SECRET должен начинаться с whsec_ (это секрет подписи из Developers → Webhooks, а не ключ API): сейчас все webhook Stripe будут отклонены, оплата подтвердится только сверкой'] : [])] }
    ];
  }

  const admin = {
    orders: () => q.allOrders.all().map(adminShape),
    /** Архив: оплаченные и доставленные заказы. Поиск по номеру заказа, телефону или имени; показываются последние 200 */
    archive(query) {
      const s = clean(query, 60).toLowerCase(), d = digits(s);
      const all = q.archivedOrders.all().filter(o => !s || o.id.toLowerCase().includes(s) || o.customer_name.toLowerCase().includes(s) || (d.length >= 4 && digits(o.phone).includes(d)));
      return { total: all.length, orders: all.slice(0, 200).map(o => adminShape(q.orderById.get(o.id))) };
    },
    /** Полный номер карты, счёта или телефона для возврата. Каждый просмотр записывается в историю заказа */
    refundTarget(id) {
      const o = findOrder(id);
      if (!o.refund_target) throw new HttpError(409, 'refund_target_erased', 'There is no stored number for this order');
      const target = vault.open(o.refund_target, refundAad(o.id));
      if (target === null) throw new HttpError(409, 'refund_target_locked', 'The encryption key has changed, the number cannot be read');
      q.insertOrderEvent.run(o.id, nowIso(), 'refund_target_viewed', JSON.stringify({ by: 'admin' }));
      return { method: o.refund_method, target };
    },
    reviews: () => q.allReviews.all(),
    setReview(id, approved) { return q.setReview.run(approved ? 1 : 0, Number(id)).changes > 0; },
    setStage(id, stage, note) {
      const o = findOrder(id);
      changeStage(o, String(stage), note, 'admin');
      return adminShape(q.orderById.get(o.id));
    },
    // Старый маршрут /status: new | delivered | cancelled
    setOrderStatus(id, status) {
      if (!['new', 'delivered', 'cancelled'].includes(status)) throw new HttpError(400, 'bad_status');
      this.setStage(id, status);
      return true;
    },
    setTracking(id, body) {
      const o = findOrder(id);
      const b = body && typeof body === 'object' ? body : {};
      const url = safeHttpUrl(b.url);
      if (url === null) throw new HttpError(400, 'bad_url', 'Tracking link must start with http:// or https://');
      const t = { courier: clean(b.courier, 100), code: clean(b.code, 100), url, note: clean(b.note, 300) };
      q.setTracking.run(t.courier, t.code, t.url, t.note, nowIso(), o.id);
      addEvent(o.id, 'tracking', t);
      return adminShape(q.orderById.get(o.id));
    },
    // Оплата наличными/курьеру получена (для онлайн-оплаты статус ставит только банк)
    // Подтверждение возврата. Оплачено через банк, который умеет возвращать, и его ключи заданы — деньги возвращает банк
    // (ответ — Promise). Иначе, или с manual: true, администратор уже перевёл деньги сам и только отмечает это.
    confirmRefund(id, opts = {}) {
      const o = findOrder(id);
      const shape = () => adminShape(q.orderById.get(o.id));
      const inBank = o.refund_state === 'processing';
      const needed = o.stage === 'cancelled' && (inBank || o.refund_state === 'pending' || (o.status === 'paid' && !o.refund_state));
      if (!needed) throw new HttpError(409, 'refund_not_needed', 'This order does not need a refund');
      const manual = opts.manual === true;
      if (refundBusy.has(o.id) || (inBank && !(manual && refundStuck(o)))) throw new HttpError(409, 'refund_in_progress', 'The bank is processing the refund');
      const provider = manual ? null : bankRefundProvider(o);
      if (!provider) { finishRefund(o.id, 'manual', 'admin'); return shape(); }
      const now = nowIso();
      if (!q.refundStart.run(crypto.randomUUID(), now, now, o.id).changes) throw new HttpError(409, 'refund_in_progress', 'The bank is processing the refund');
      addEvent(o.id, 'refund_requested', { by: 'admin' });
      return sendRefund(o.id, provider, true).then(shape);
    },
    // В реквизитах ошибка: покупатель укажет их заново в «Моих заказах»
    resetRefundDetails(id) {
      const o = findOrder(id);
      if (!q.refundReset.run(nowIso(), o.id).changes) throw new HttpError(409, 'nothing_to_reset', 'There are no refund details to reset');
      addEvent(o.id, 'refund_details_reset', { by: 'admin' });
      return adminShape(q.orderById.get(o.id));
    },
    // Спросить банк сейчас, не дожидаясь callback: зависший платёж или возврат
    async checkBank(id) {
      const o = findOrder(id);
      if (!adminShape(o).canCheckBank) throw new HttpError(409, 'nothing_to_check', 'Nothing to check for this order');
      try { await (o.refund_state === 'processing' ? reconcileRefund(o) : reconcileOrder(o)); }
      catch (e) { console.error('[bank-check]', o.id, e.message); throw new HttpError(502, 'bank_unavailable', 'The bank did not answer'); }
      return adminShape(q.orderById.get(o.id));
    },
    notified(id, by) { return adminShape(markNotified(id, by || 'admin')); },
    markPaid(id) {
      const o = findOrder(id);
      const review = o.status === 'review'; // банк получил деньги, но сумма не совпала: решение принимает администратор
      if (!review && (o.provider || !isOfflineMethod(o.method))) throw new HttpError(409, 'not_offline', 'Online payments are confirmed by the bank only');
      const now = nowIso();
      const done = review ? q.transition.run('paid', now, now, null, o.id, 'review').changes : q.markPaidOffline.run(now, now, o.id).changes;
      if (!done) throw new HttpError(409, 'already_paid');
      addEvent(o.id, 'paid', review ? { provider: o.provider, manual: true } : { provider: 'offline' });
      // Деньги пришли за уже отменённый заказ — их нужно вернуть
      if (o.stage === 'cancelled' && q.refundPending.run(now, o.id).changes) addEvent(o.id, 'refund_pending', { by: 'admin' });
      return adminShape(q.orderById.get(o.id));
    },
    // Отметку «оплачен» поставили по ошибке. Оплату, подтверждённую банком, снять нельзя
    markUnpaid(id) {
      const o = findOrder(id);
      if (!q.markUnpaidOffline.run(nowIso(), o.id).changes) throw new HttpError(409, 'cannot_unmark', 'Only a manual payment mark can be removed');
      addEvent(o.id, 'unpaid', { by: 'admin' });
      return adminShape(q.orderById.get(o.id));
    },
    bankTransfer: () => bank.get(),
    saveBankTransfer: body => bank.save(body),
    paymentsStatus: () => ({ baseUrl: cfg.publicBaseUrl || null, siteUrl: cfg.siteUrl || null, gateways: gatewayInfo() }),
    async checkPayment(name) {
      const p = payments.get(String(name));
      if (!p) throw new HttpError(404, 'not_found');
      if (!p.enabled) throw new HttpError(409, 'not_configured', 'Gateway keys are not set');
      try { return { ok: true, ...(await p.checkCredentials()) }; } catch (e) { return { ok: false, error: String(e.message).slice(0, 300) }; }
    },
    // Сайт присылает свой каталог: цены считает сервер, поэтому они должны совпадать с витриной
    syncProducts(list) {
      if (!Array.isArray(list) || !list.length || list.length > 500) throw new HttpError(400, 'bad_products');
      const norm = list.map(p => {
        const n = p && p.name && typeof p.name === 'object' ? p.name : {};
        return { id: Number(p && p.id), price: Number(p && p.price), inStock: !(p && p.inStock === false), name: { ru: clean(n.ru, 200), ka: clean(n.ka, 200), en: clean(n.en, 200) } };
      });
      if (norm.some(p => !Number.isInteger(p.id) || p.id <= 0 || !Number.isFinite(p.price) || p.price <= 0 || p.price > 100000)) throw new HttpError(400, 'bad_products', 'Each product needs a positive id and price');
      return { count: upsertProducts(db, norm), products: listProducts() };
    }
  };

  // Доступ сотрудника (STAFF_TOKEN): список заказов и отметка «клиент уведомлён», без смены этапов и денег
  const staff = {
    orders: () => q.staffOrders.all().map(staffShape),
    notified: (id, by) => staffShape(markNotified(id, by || 'staff'))
  };

  return { buyerMatch, notifyReview, listProducts, publicMethods, createOrder, publicOrderStatus, refreshOrderStatus, customerReceived, customerCancel, customerRefundDetails, isRepeatOrder, archiveClosedOrders: cleanup.run, staff, handleWebhook, reconcilePending, createReview, notifyChat, approvedReviews: () => q.approvedReviews.all(), admin };
}

module.exports = { makeService, isValidPhone };
