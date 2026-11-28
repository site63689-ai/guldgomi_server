'use strict';
// Размерные сетки товаров: хранение с товаром, выбор размера в заказе, отображение админу (Telegram, банк, база знаний).
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeConfig } = require('../src/config');
const { openDb } = require('../src/db');
const { makeService } = require('../src/service');
const { makeContentStore, cleanContent } = require('../src/content-store');
const { cleanSizes, cleanOrderSize } = require('../src/sizes');
const { makeTelegram } = require('../src/telegram');
const { makeStripe } = require('../src/payments/stripe');
const { buildKnowledge } = require('../src/knowledge');
const { makeOfflineAnswers } = require('../src/offline-answers');

const PHONE = '+995 555 11 22 33';
const catalog = () => ({ products: [
  { id: 1, price: 20, name: { ru: 'Футболка' }, sizeType: 'clothing', sizes: ['m', 'S', 'XXXL', 'L'] },
  { id: 2, price: 90, name: { ru: 'Кеды' }, sizeType: 'shoes', sizes: ['41', '40', '50'] },
  { id: 3, price: 5, name: { ru: 'Носки' } },
  { id: 4, price: 30, name: { ru: 'Куртка' }, sizeType: 'clothing', sizes: [] }
] });

function setup() {
  const db = openDb(':memory:');
  const store = makeContentStore(db);
  store.seed(catalog(), 'seed:embedded');
  const sent = [];
  const service = makeService({ db, cfg: makeConfig({}), payments: { enabledNames: () => [], get: () => null },
    telegram: { newOrder: o => sent.push(o) }, live: { getState: async () => store.get(['products']).content } });
  return { db, store, service, sent };
}
const order = items => ({ customer: { name: 'Ника', phone: PHONE, address: 'Тбилиси, ул. 1' }, items, method: 'courier', lang: 'ru' });

test('сетка и размеры хранятся вместе с товаром: только стандартные значения, порядок сетки', () => {
  assert.deepEqual(cleanSizes('clothing', ['xl', 'S', 'S', '42']), { sizeType: 'clothing', sizes: ['S', 'XL'] });
  assert.deepEqual(cleanSizes('shoes', [45, '36']), { sizeType: 'shoes', sizes: ['36', '45'] });
  assert.deepEqual(cleanSizes('clothing', ['4xl', 'XS', '3XL', 'XXL']), { sizeType: 'clothing', sizes: ['XS', 'XXL', '3XL', '4XL'] }, 'сетка одежды от XS до 4XL');
  assert.equal(cleanOrderSize('3xl'), '3XL');
  assert.deepEqual(cleanSizes('hats', ['M']), { sizeType: 'none', sizes: [] });
  assert.deepEqual(cleanSizes(undefined), { sizeType: 'none', sizes: [] }, 'старые товары — «Без размеров»');
  const c = cleanContent(catalog());
  assert.deepEqual(c.products.map(p => [p.sizeType, p.sizes]), [['clothing', ['S', 'M', 'L']], ['shoes', ['40', '41']], ['none', []], ['clothing', []]]);
  assert.equal(cleanOrderSize(' m '), 'M');
  assert.equal(cleanOrderSize('<b>'), null);
  assert.equal(cleanOrderSize(''), '');
});

test('админ меняет размеры товара — сохраняется в базе и переживает перезапуск', () => {
  const t = setup();
  t.store.applyOps({ products: { upsert: [{ ...t.store.get().content.products[0], sizes: ['XS', 'XXL'] }] } }, 'admin');
  // «перезапуск»: новое хранилище поверх той же базы
  const again = makeContentStore(t.db);
  assert.deepEqual(again.get().content.products[0].sizes, ['XS', 'XXL']);
  assert.equal(again.get().content.products[0].sizeType, 'clothing');
});

test('заказ: размер обязателен для товара с сеткой, должен быть в наличии; разные размеры — разные позиции', async () => {
  const t = setup();
  await assert.rejects(() => t.service.createOrder(order([{ id: 1, qty: 1 }])), e => e.status === 400 && e.code === 'size_required');
  await assert.rejects(() => t.service.createOrder(order([{ id: 1, qty: 1, size: 'XL' }])), e => e.status === 409 && e.code === 'size_unavailable');
  await assert.rejects(() => t.service.createOrder(order([{ id: 1, qty: 1, size: '<script>' }])), e => e.code === 'bad_items');
  await assert.rejects(() => t.service.createOrder(order([{ id: 4, qty: 1, size: 'M' }])), e => e.code === 'size_unavailable', 'не отмечен ни один размер — заказать нельзя');
  const r = await t.service.createOrder(order([{ id: 1, qty: 1, size: 'S' }, { id: 1, qty: 2, size: 'm' }, { id: 1, qty: 1, size: 'S' }, { id: 2, qty: 1, size: '40' }, { id: 3, qty: 2, size: 'M' }]));
  assert.equal(r.totalTetri, (20 * 4 + 90 + 5 * 2) * 100);
  const items = t.service.admin.orders().find(o => o.id === r.orderId).items;
  assert.deepEqual(items.map(i => [i.id, i.size || '', i.qty]), [[1, 'S', 2], [1, 'M', 2], [2, '40', 1], [3, '', 2]], 'размер у товара без сетки не сохраняется');
  assert.deepEqual(t.service.staff.orders()[0].items.map(i => i.size || ''), ['S', 'M', '40', '']);
  // уведомление о новом заказе получает позиции с размерами
  assert.equal(t.sent[0].items[0].size, 'S');
});

test('товар без размеров заказывается как раньше; старая корзина без размера у товара с сеткой — понятная ошибка', async () => {
  const t = setup();
  assert.equal((await t.service.createOrder(order([{ id: 3, qty: 1 }]))).status, 'new');
  await assert.rejects(() => t.service.createOrder(order([{ id: 2, qty: 1 }])), e => e.code === 'size_required');
});

test('Telegram, Stripe и база знаний показывают размер', async () => {
  const msgs = [];
  const orig = global.fetch;
  global.fetch = async (url, opts) => { if (String(url).includes('telegram')) msgs.push(JSON.parse(opts.body).text); else msgs.push(new URLSearchParams(opts.body)); return { ok: true, json: async () => ({ ok: true, id: 'cs_1', url: 'https://checkout.stripe.com/x' }) }; };
  try {
    const tg = makeTelegram({ telegram: { token: '1:abc', chatId: '42' } });
    await tg.newOrder({ id: 'ORD-1', customer_name: 'A', phone: PHONE, address: 'X', method: 'courier', total_tetri: 2000, items: [{ id: 1, qty: 1, priceTetri: 2000, name: { ru: 'Футболка' }, size: 'M' }, { id: 3, qty: 1, priceTetri: 500, name: { ru: 'Носки' } }] });
    assert.match(msgs[0], /Футболка — <b>размер M<\/b> × 1/);
    assert.match(msgs[0], /Носки × 1/);
    const cfg = makeConfig({ PUBLIC_BASE_URL: 'https://api.x', STRIPE_SECRET_KEY: 'sk_test_abcdefghijklmnop1234', STRIPE_API_BASE: 'https://stripe.test' });
    await makeStripe(cfg).createPayment({ id: 'ORD-2', lang: 'ru', total_tetri: 9000, items: [{ id: 2, qty: 1, priceTetri: 9000, name: { ru: 'Кеды' }, size: '41' }] });
    assert.equal(msgs[1].get('line_items[0][price_data][product_data][name]'), 'Кеды (размер 41)');
  } finally { global.fetch = orig; }
  const kb = buildKnowledge(cleanContent(catalog()), '');
  assert.match(kb, /### Футболка — 20 ₾[\s\S]*Размеры \(одежды\) в наличии: S, M, L/);
  assert.match(kb, /### Куртка — 30 ₾[\s\S]*Размеры \(одежды\) в наличии: нет/);
  assert.ok(!/### Носки[^#]*Размеры/.test(kb), 'у товара без сетки строки размеров нет');
  const off = makeOfflineAnswers(kb, '').answer('Какие товары у вас есть?', 'ru');
  assert.match(off, /Футболка — 20 ₾ — размеры: S, M, L/);
});

test('большие размеры одежды 3XL и 4XL: отмечаются админом и заказываются как остальные', async () => {
  const t = setup();
  const p = t.store.get().content.products[0];
  t.store.applyOps({ products: { upsert: [{ ...p, sizes: ['L', '3XL', '4XL'] }] } }, 'admin');
  assert.deepEqual(t.store.get().content.products[0].sizes, ['L', '3XL', '4XL']);
  const r = await t.service.createOrder(order([{ id: 1, qty: 1, size: '4xl' }, { id: 1, qty: 2, size: '3XL' }]));
  assert.deepEqual(t.service.admin.orders().find(o => o.id === r.orderId).items.map(i => [i.size, i.qty]), [['4XL', 1], ['3XL', 2]]);
  await assert.rejects(() => t.service.createOrder(order([{ id: 1, qty: 1, size: '5XL' }])), e => e.code === 'bad_items');
});
