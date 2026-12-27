'use strict';
/**
 * Куда вернуть деньги покупателю: способ (карта / IBAN / телефон) и сам номер.
 * Полный номер видит только администратор (ADMIN_TOKEN). Покупателю, сотрудникам, в Telegram и в журнал он не отдаётся.
 * Срок действия карты, CVV и PIN не запрашиваются и не сохраняются.
 */
const { HttpError, digits } = require('./util');
const { normalizeCard, normalizeAccount } = require('./bank-transfer');

const REFUND_METHODS = ['card', 'iban', 'phone'];

/** Грузинский IBAN: GE + 2 контрольные цифры + 2 буквы банка + 16 цифр (22 символа), контрольная сумма mod-97 */
function normalizeGeIban(v) {
  const s = String(v == null ? '' : v).toUpperCase().replace(/[\s-]/g, '');
  return /^GE\d{2}[A-Z]{2}\d{16}$/.test(s) ? normalizeAccount(s) : null;
}

/** Телефон для перевода: грузинский мобильный (5XX XX XX XX, с +995 или без) либо номер другой страны со знаком + */
function normalizePhone(v) {
  const s = String(v == null ? '' : v).trim();
  if (!/^\+?[\d\s().-]+$/.test(s)) return null;
  const d = digits(s);
  if (/^5\d{8}$/.test(d) && !s.startsWith('+')) return '+995' + d;
  if (/^995/.test(d)) return /^9955\d{8}$/.test(d) ? '+' + d : null;
  if (!s.startsWith('+') || !/^[1-9]\d{8,14}$/.test(d)) return null;
  return d[0] === '7' && d.length !== 11 ? null : '+' + d;
}

const NORMALIZE = { card: normalizeCard, iban: normalizeGeIban, phone: normalizePhone };
const BAD = {
  card: ['bad_refund_card', 'Card number is invalid: 13-19 digits, check digit does not match'],
  iban: ['bad_refund_iban', 'IBAN is invalid: GE and 20 more characters, check the number'],
  phone: ['bad_refund_phone', 'Phone number is invalid']
};

/** Проверяет присланные покупателем реквизиты. Возвращает { method, target } или бросает 400 */
function parseRefundDetails(raw) {
  const b = raw && typeof raw === 'object' ? raw : {};
  const method = String(b.method || '');
  if (!REFUND_METHODS.includes(method)) throw new HttpError(400, 'refund_details_required', 'Choose where to send the refund');
  if (typeof b.target !== 'string' || !b.target.trim()) throw new HttpError(400, 'refund_details_required', 'Enter the number for the refund');
  const target = NORMALIZE[method](b.target);
  if (!target) throw new HttpError(400, ...BAD[method]);
  return { method, target };
}

module.exports = { parseRefundDetails, REFUND_METHODS };
