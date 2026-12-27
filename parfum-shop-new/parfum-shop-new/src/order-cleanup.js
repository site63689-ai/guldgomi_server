'use strict';
/**
 * Автоудаление полностью закрытых заказов.
 *
 * Удаляется ТОЛЬКО заказ, который одновременно оплачен (status = paid) и доставлен (stage = delivered) и по которому нет возврата.
 * Срок отсчитывается от closed_at — момента, когда заказ получил ОБА статуса. Перестал быть закрытым — отсчёт сбрасывается.
 * Заказы, закрытые до появления этой функции, начинают отсчёт с первого запуска новой версии.
 *
 * Вместе с заказом удаляются его история (order_events) и журнал callback банка (payment_events). Отзывы остаются, но отвязываются от заказа.
 * После удаления хранится только номер заказа и необратимый отпечаток телефона: чтобы номер не выдали второй раз,
 * а покупатель по-прежнему мог оставить отзыв.
 */
const crypto = require('node:crypto');
const { digits, nowIso } = require('./util');

const CLOSED = `status = 'paid' AND stage = 'delivered' AND refund_state IS NULL AND bank_refund_at IS NULL`;
const HOUR = 3600 * 1000;

function makeOrderCleanup({ db, hours = 6, onDeleted = null }) {
  const saltRow = () => db.prepare(`SELECT value FROM shop_settings WHERE key = 'closed_orders_salt'`).get();
  db.prepare(`INSERT OR IGNORE INTO shop_settings (key, value, updated_at) VALUES ('closed_orders_salt', ?, ?)`).run(crypto.randomBytes(32).toString('hex'), nowIso());
  const salt = saltRow().value;
  // Последние 9 цифр: номер с кодом страны и без него даёт один отпечаток
  const phoneHash = phone => { const d = digits(phone); return d.length < 9 ? '' : crypto.createHmac('sha256', salt).update(d.slice(-9)).digest('hex'); };

  const q = {
    touch: db.prepare(`UPDATE orders SET closed_at = CASE WHEN ${CLOSED} THEN COALESCE(closed_at, ?) ELSE NULL END WHERE id = ?`),
    sweep: db.prepare(`UPDATE orders SET closed_at = CASE WHEN ${CLOSED} THEN ? ELSE NULL END WHERE (${CLOSED}) <> (closed_at IS NOT NULL)`),
    due: db.prepare(`SELECT id, phone, closed_at, provider_payment_id FROM orders WHERE ${CLOSED} AND closed_at IS NOT NULL AND closed_at <= ? ORDER BY closed_at LIMIT 500`),
    bury: db.prepare('INSERT OR REPLACE INTO closed_orders (id, phone_hash, closed_at, deleted_at) VALUES (?, ?, ?, ?)'),
    unlinkReviews: db.prepare('UPDATE reviews SET order_id = NULL WHERE order_id = ?'),
    delEvents: db.prepare('DELETE FROM order_events WHERE order_id = ?'),
    delCallbacks: db.prepare('DELETE FROM payment_events WHERE instr(payload, ?) > 0'),
    delOrder: db.prepare(`DELETE FROM orders WHERE id = ? AND ${CLOSED} AND closed_at <= ?`),
    byId: db.prepare('SELECT id FROM closed_orders WHERE id = ?'),
    closedRow: db.prepare('SELECT phone_hash FROM closed_orders WHERE id = ?'),
    byPhone: db.prepare('SELECT id FROM closed_orders WHERE phone_hash = ? ORDER BY deleted_at DESC LIMIT 1')
  };

  /** Вызывается после каждого изменения заказа: ставит или снимает отметку «закрыт» */
  const touch = id => { q.touch.run(nowIso(), id); };

  /** Удаляет заказы, закрытые дольше заданного срока. Возвращает номера удалённых */
  function run(now = Date.now()) {
    q.sweep.run(new Date(now).toISOString());
    if (!(hours > 0)) return [];
    const limit = new Date(now - hours * HOUR).toISOString();
    const deleted = [];
    for (const o of q.due.all(limit)) {
      db.exec('BEGIN IMMEDIATE');
      try {
        // условие проверяется ещё раз в самом DELETE: заказ, который снова открыли, не пострадает
        if (q.delOrder.run(o.id, limit).changes) {
          q.delEvents.run(o.id);
          for (const ref of [o.id, o.provider_payment_id]) if (ref) q.delCallbacks.run(ref);
          q.unlinkReviews.run(o.id);
          q.bury.run(o.id, phoneHash(o.phone), o.closed_at, new Date(now).toISOString());
          deleted.push(o.id);
        }
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        if (deleted[deleted.length - 1] === o.id) deleted.pop();
        console.error('[cleanup]', o.id, e.message);
      }
    }
    if (deleted.length) console.log(`[cleanup] удалено закрытых заказов (оплачены и доставлены более ${hours} ч назад): ${deleted.length}`);
    if (typeof onDeleted === 'function') for (const id of deleted) { try { onDeleted(id); } catch (e) { /* рассылка необязательна */ } }
    return deleted;
  }

  return {
    touch, run,
    deleteAt: o => (hours > 0 && o.closed_at ? new Date(Date.parse(o.closed_at) + hours * HOUR).toISOString() : null),
    /** Заказ с этим номером и телефоном был удалён автоматически: оплачен и доставлен */
    wasClosed(id, phone) { const row = q.closedRow.get(String(id || '')), h = phoneHash(phone); return !!(row && h && row.phone_hash === h); },
    isUsedId: id => !!q.byId.get(id),
    /** Удалённый заказ по номеру или телефону — для проверки «отзыв от покупателя» */
    findBuyer(ref) {
      const h = phoneHash(ref);
      const row = q.byId.get(String(ref || '').replace(/\s+/g, '').toUpperCase()) || (h && q.byPhone.get(h));
      return row ? row.id : null;
    }
  };
}

module.exports = { makeOrderCleanup };
