'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA synchronous = FULL;
    PRAGMA secure_delete = ON;

    CREATE TABLE IF NOT EXISTS products (
      id          INTEGER PRIMARY KEY,
      price_tetri INTEGER NOT NULL,
      name_ru     TEXT NOT NULL DEFAULT '',
      name_ka     TEXT NOT NULL DEFAULT '',
      name_en     TEXT NOT NULL DEFAULT '',
      active      INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS orders (
      id                  TEXT PRIMARY KEY,
      created_at          TEXT NOT NULL,
      updated_at          TEXT NOT NULL,
      customer_name       TEXT NOT NULL,
      phone               TEXT NOT NULL,
      address             TEXT NOT NULL,
      lang                TEXT NOT NULL DEFAULT 'ru',
      items_json          TEXT NOT NULL,
      total_tetri         INTEGER NOT NULL,
      currency            TEXT NOT NULL DEFAULT 'GEL',
      method              TEXT NOT NULL,
      status              TEXT NOT NULL,
      provider            TEXT,
      provider_payment_id TEXT,
      paid_at             TEXT,
      note                TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
    CREATE INDEX IF NOT EXISTS idx_orders_provider ON orders(provider, provider_payment_id);

    CREATE TABLE IF NOT EXISTS reviews (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at TEXT NOT NULL,
      author     TEXT NOT NULL,
      rating     INTEGER NOT NULL,
      text       TEXT NOT NULL,
      order_id   TEXT,
      approved   INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS messages (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at TEXT NOT NULL,
      text       TEXT NOT NULL,
      lang       TEXT,
      category   TEXT,
      priority   TEXT
    );

    CREATE TABLE IF NOT EXISTS payment_events (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at TEXT NOT NULL,
      provider   TEXT NOT NULL,
      payload    TEXT
    );

    CREATE TABLE IF NOT EXISTS order_events (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id   TEXT NOT NULL,
      created_at TEXT NOT NULL,
      kind       TEXT NOT NULL,
      detail     TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_events_order ON order_events(order_id);
  `);

  // Миграция: статус наличия товара (1 — в наличии, 0 — нет в наличии)
  const pcols = db.prepare('PRAGMA table_info(products)').all().map(c => c.name);
  if (!pcols.includes('in_stock')) db.exec('ALTER TABLE products ADD COLUMN in_stock INTEGER NOT NULL DEFAULT 1');

  // Миграция существующей базы: этап выполнения заказа и данные доставки
  const cols = db.prepare('PRAGMA table_info(orders)').all().map(c => c.name);
  const add = (name, ddl) => { if (!cols.includes(name)) db.exec(`ALTER TABLE orders ADD COLUMN ${name} ${ddl}`); };
  add('stage', "TEXT NOT NULL DEFAULT 'new'");   // new | confirmed | packing | shipped | delivered | cancelled
  add('courier', 'TEXT');
  add('tracking_code', 'TEXT');
  add('tracking_url', 'TEXT');
  add('delivery_note', 'TEXT');                  // заметка, которую видит покупатель
  add('shipped_at', 'TEXT');
  add('delivered_at', 'TEXT');
  // Отмена и ручной возврат средств, отметка «клиент уведомлён о принятии заказа»
  add('cancelled_at', 'TEXT');
  add('cancelled_by', 'TEXT');                   // customer | admin
  add('refund_state', 'TEXT');                   // NULL | pending (ожидает возврата) | processing (банк выполняет) | done (возвращено)
  add('refund_confirmed_at', 'TEXT');
  add('notified_at', 'TEXT');
  add('notified_by', 'TEXT');
  // Куда вернуть деньги (указывает покупатель) и ход возврата через банк
  add('refund_method', 'TEXT');                  // card | iban | phone
  add('refund_target', 'TEXT');                  // номер карты / IBAN / телефон — только в зашифрованном виде (vault.js), стирается после возврата
  add('refund_tail', 'TEXT');                    // последние 4 знака: остаются после возврата
  add('refund_details_at', 'TEXT');
  add('refund_key', 'TEXT');                     // ключ идемпотентности запроса к банку: повтор не вернёт деньги дважды
  add('refund_action_id', 'TEXT');               // номер операции возврата в банке
  add('refund_requested_at', 'TEXT');
  add('refund_error', 'TEXT');                   // почему банк не выполнил возврат
  add('refund_via', 'TEXT');                     // bank | manual
  // Когда заказ стал полностью закрыт (оплачен и доставлен) и когда ушёл в архив
  add('closed_at', 'TEXT');
  add('archived_at', 'TEXT');
  add('refund_known', 'TEXT');                   // операции возврата, которые были в банке до нашего запроса; NULL — запрос ещё не отправлялся
  add('bank_refund_at', 'TEXT');                 // банк сообщил о частичном или начатом возврате: такой заказ не уходит в архив
  add('access_hash', 'TEXT');                    // отпечаток ключа заказа: ключ есть только в браузере, где заказ оформлен
  // Повтор отправки заказа (обрыв связи, двойное нажатие) возвращает уже созданный заказ, а не создаёт второй
  add('client_key', 'TEXT');                     // отпечаток номера попытки, который браузер присылает вместе с заказом
  add('client_fp', 'TEXT');                      // отпечаток состава заказа: видно, что при повторе корзина уже другая
  add('pay_url', 'TEXT');                        // страница оплаты банка: её же получает покупатель при повторе
  add('delivery_json', 'TEXT');                  // доставка в этом заказе: { cityId, city, priceTetri, free }; NULL — не считалась
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_client_key ON orders(client_key) WHERE client_key IS NOT NULL');
  db.exec(`CREATE TABLE IF NOT EXISTS closed_orders (
    id         TEXT PRIMARY KEY,
    phone_hash TEXT NOT NULL,
    closed_at  TEXT NOT NULL,
    deleted_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_closed_phone ON closed_orders(phone_hash);`);
  // Версия 2.1.0 удаляла оплаченные и доставленные заказы. Если сервер когда-нибудь вернут на неё, база не даст стереть архив
  db.exec(`CREATE TRIGGER IF NOT EXISTS keep_closed_orders BEFORE DELETE ON orders
    WHEN OLD.archived_at IS NOT NULL OR (OLD.status = 'paid' AND OLD.stage = 'delivered')
    BEGIN SELECT RAISE(ABORT, 'closed orders are kept in the archive'); END`);
  // Старая версия хранила «доставлен/отменён» прямо в status — переносим в stage
  db.exec(`UPDATE orders SET stage = 'delivered', status = CASE WHEN provider IS NULL THEN 'new' ELSE 'paid' END WHERE status = 'delivered'`);
  db.exec(`UPDATE orders SET stage = 'cancelled', status = CASE WHEN provider IS NULL THEN 'new' ELSE 'paid' END WHERE status = 'cancelled'`);
  return db;
}

module.exports = { openDb };
