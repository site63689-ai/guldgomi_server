'use strict';
/**
 * Стоимость доставки по городам.
 *
 * Тарифы хранятся в базе сервера вместе с остальными настройками сайта (settings.delivery) и меняются в панели:
 * «Доставка» → «Тарифы по городам». Из них же берут цифры корзина, страница «Доставка» и ИИ-помощник.
 *   enabled  — считать доставку в заказе. Выключено — всё как раньше: город не спрашивается, сумма = товары;
 *   cities   — [{ id, name: { ru, ka, en }, price }], цена в ₾ (0 — бесплатно);
 *   other    — цена для городов, которых нет в списке (или «туда не доставляем»);
 *   freeFrom — сумма товаров в ₾, начиная с которой доставка бесплатная (0 — такого правила нет).
 * Стоимость в заказе считает только сервер: из корзины приходит лишь выбранный город.
 */
const { HttpError } = require('./util');

const LANGS = ['ru', 'ka', 'en'];
const ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const OTHER = 'other';
const MAX_CITIES = 200, MAX_PRICE = 1000, MAX_FREE_FROM = 100000;
const OTHER_NAME = { ru: 'Другой город', ka: 'სხვა ქალაქი', en: 'Other city' };

// С чего начинает новый магазин и тот, где тарифов ещё не было. Пока владелец не включит расчёт, в заказах они не действуют
const DEFAULT_DELIVERY = {
  enabled: false, freeFrom: 100, other: { enabled: true, price: 10 },
  cities: [
    { id: 'tbilisi', name: { ru: 'Тбилиси', ka: 'თბილისი', en: 'Tbilisi' }, price: 5 },
    { id: 'kutaisi', name: { ru: 'Кутаиси', ka: 'ქუთაისი', en: 'Kutaisi' }, price: 10 },
    { id: 'batumi', name: { ru: 'Батуми', ka: 'ბათუმი', en: 'Batumi' }, price: 10 },
    { id: 'rustavi', name: { ru: 'Рустави', ka: 'რუსთავი', en: 'Rustavi' }, price: 10 }
  ]
};

const label = v => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f<>"`\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);
/** Сумма в ₾ с точностью до тетри или null. Пустое поле — это ошибка, а не ноль */
function money(v, max) {
  if (typeof v !== 'number' && !(typeof v === 'string' && v.trim())) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= max ? Math.round(n * 100) / 100 : null;
}

function cleanCity(c) {
  if (!c || typeof c !== 'object') return null;
  const id = String(c.id == null ? '' : c.id).trim();
  const price = money(c.price, MAX_PRICE);
  const src = c.name && typeof c.name === 'object' ? c.name : { ka: c.name };
  const name = Object.fromEntries(LANGS.map(l => [l, label(src[l])]));
  const any = name.ka || name.ru || name.en;
  if (!ID_RE.test(id) || id === OTHER || price === null || !any) return null;
  for (const l of LANGS) if (!name[l]) name[l] = any; // перевода нет — показываем имеющееся название
  return { id, name, price };
}

/** Приводит тарифы к правильному виду; непонятные строки пропускает. Нет данных — начальные тарифы, расчёт выключен */
function cleanDelivery(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return JSON.parse(JSON.stringify(DEFAULT_DELIVERY));
  const seen = new Set();
  const cities = (Array.isArray(v.cities) ? v.cities : []).map(cleanCity).filter(c => c && !seen.has(c.id) && seen.add(c.id)).slice(0, MAX_CITIES);
  const o = v.other && typeof v.other === 'object' ? v.other : {};
  const otherPrice = money(o.price, MAX_PRICE);
  const other = { enabled: o.enabled === true && otherPrice !== null, price: otherPrice || 0 };
  return { enabled: v.enabled === true && (cities.length > 0 || other.enabled), freeFrom: money(v.freeFrom, MAX_FREE_FROM) || 0, other, cities };
}

/** Сохранять можно только тарифы без ошибок: иначе город молча пропал бы из списка, а цена превратилась в ноль */
function assertDelivery(v) {
  const bad = why => { throw new HttpError(400, 'bad_delivery', 'Некорректные тарифы доставки: ' + why); };
  if (!v || typeof v !== 'object' || !Array.isArray(v.cities) || !v.other || typeof v.other !== 'object') bad('нет списка городов');
  if (v.cities.length > MAX_CITIES) bad('слишком много городов');
  if (money(v.freeFrom, MAX_FREE_FROM) === null) bad('сумма бесплатной доставки');
  if (v.other.enabled === true && money(v.other.price, MAX_PRICE) === null) bad('цена для других городов');
  const ids = new Set();
  v.cities.forEach((c, i) => { const x = cleanCity(c); if (!x || ids.has(x.id)) bad('строка ' + (i + 1)); ids.add(x.id); });
  if (v.enabled === true && !v.cities.length && v.other.enabled !== true) bad('нет ни одного города');
}

/**
 * Доставка для заказа: null — расчёт выключен, иначе { cityId, city, priceTetri, free }.
 * goodsTetri — сумма товаров без доставки
 */
function quoteDelivery(d, cityId, goodsTetri) {
  if (!d || d.enabled !== true) return null;
  if (!cityId) throw new HttpError(400, 'city_required', 'Choose a delivery city');
  const c = cityId === OTHER ? (d.other && d.other.enabled ? { name: OTHER_NAME, price: d.other.price } : null) : d.cities.find(x => x.id === cityId);
  if (!c) throw new HttpError(409, 'city_unavailable', 'Delivery to this city is not available');
  const free = d.freeFrom > 0 && goodsTetri >= Math.round(d.freeFrom * 100);
  return { cityId, city: { ...c.name }, priceTetri: free ? 0 : Math.round(c.price * 100), free };
}

const T = {
  ru: { free: 'бесплатно', other: 'другие города', no: 'В другие города не доставляем.', from: s => `При сумме товаров от ${s} ₾ доставка бесплатная.` },
  ka: { free: 'უფასოა', other: 'სხვა ქალაქები', no: 'სხვა ქალაქებში არ ვაწვდით.', from: s => `პროდუქციის ${s} ₾-დან მიწოდება უფასოა.` },
  en: { free: 'free', other: 'other cities', no: 'We do not deliver to other cities.', from: s => `Delivery is free for goods worth ${s} ₾ or more.` }
};
/** Тарифы одной строкой на каждом языке. Тот же текст строит страница «Доставка» (deliveryText в index.html) */
function deliveryText(d) {
  const out = {};
  for (const l of LANGS) {
    const t = T[l], sum = p => (p > 0 ? p + ' ₾' : t.free);
    const list = d.cities.map(c => `${c.name[l]} — ${sum(c.price)}`);
    if (d.other.enabled) list.push(`${t.other} — ${sum(d.other.price)}`);
    out[l] = [list.join('; ') + '.', d.other.enabled ? '' : t.no, d.freeFrom > 0 ? t.from(d.freeFrom) : ''].filter(Boolean).join(' ');
  }
  return out;
}

module.exports = { cleanDelivery, assertDelivery, quoteDelivery, deliveryText, DEFAULT_DELIVERY, OTHER };
