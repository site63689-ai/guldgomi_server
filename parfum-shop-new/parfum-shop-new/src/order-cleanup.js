'use strict';
/**
 * Архив полностью закрытых заказов.
 *
 * В архив уходит ТОЛЬКО заказ, который одновременно оплачен (status = paid) и доставлен (stage = delivered) и по которому нет возврата.
 * Срок отсчитывается от closed_at — момента, когда заказ получил ОБА статуса. Перестал быть закрытым — возвращается в общий список.
 *
 * Архив ничего не удаляет: сумма, история, номер платежа в банке и связь с отзывом остаются в базе. Меняется одно — заказ
 * не показывается в общем списке панели, его видно в фильтре «Архив».
 *
 * Версия 2.1.0 такие заказы удаляла. Таблица closed_orders осталась от неё: по ней сервер узнаёт уже удалённые заказы,
 * чтобы не выдать их номер второй раз и принять отзыв покупателя.
 */
const crypto = require('node:crypto');
const { digits, nowIso } = require('./util');

const CLOSED = `status = 'paid' AND stage = 'delivered' AND refund_state IS NULL AND bank_refund_at IS NULL`;
const HOUR = 3600 * 1000;
// Номер после завершённого возврата стирается сразу; здесь — страховка: версия 2.1.0, если на неё возвращались, его оставляла.
// Реквизиты по отменённому заказу, оплату которого магазин так и не подтвердил: через этот срок номер стирается
const STALE_DETAILS_MS = 30 * 24 * HOUR;

function makeOrderCleanup({ db, hours = 6, onArchived = null }) {
  db.prepare(`INSERT OR IGNORE INTO shop_settings (key, value, updated_at) VALUES ('closed_orders_salt', ?, ?)`).run(crypto.randomBytes(32).toString('hex'), nowIso());
  const salt = db.prepare(`SELECT value FROM shop_settings WHERE key = 'closed_orders_salt'`).get().value;
  // Последние 9 цифр: номер с кодом страны и без него даёт один отпечаток
  const phoneHash = phone => { const d = digits(phone); return d.length < 9 ? '' : crypto.createHmac('sha256', salt).update(d.slice(-9)).digest('hex'); };

  const q = {
    touch: db.prepare(`UPDATE orders SET closed_at = CASE WHEN ${CLOSED} THEN COALESCE(closed_at, ?) ELSE NULL END,
                       archived_at = CASE WHEN ${CLOSED} THEN archived_at ELSE NULL END WHERE id = ?`),
    sweep: db.prepare(`UPDATE orders SET closed_at = CASE WHEN ${CLOSED} THEN ? ELSE NULL END,
                       archived_at = CASE WHEN ${CLOSED} THEN archived_at ELSE NULL END WHERE (${CLOSED}) <> (closed_at IS NOT NULL) OR (archived_at IS NOT NULL AND NOT (${CLOSED}))`),
    due: db.prepare(`SELECT id FROM orders WHERE ${CLOSED} AND archived_at IS NULL AND closed_at <= ? ORDER BY closed_at LIMIT 500`),
    archive: db.prepare(`UPDATE orders SET archived_at = ? WHERE id = ? AND ${CLOSED} AND archived_at IS NULL AND closed_at <= ?`),
    staleDetails: db.prepare(`UPDATE orders SET refund_target = NULL WHERE refund_target IS NOT NULL
                          AND (refund_state = 'done' OR (stage = 'cancelled' AND refund_state IS NULL AND refund_details_at <= ?))`),
    byId: db.prepare('SELECT id FROM closed_orders WHERE id = ?'),
    closedRow: db.prepare('SELECT phone_hash FROM closed_orders WHERE id = ?'),
    byPhone: db.prepare('SELECT id FROM closed_orders WHERE phone_hash = ? ORDER BY deleted_at DESC LIMIT 1')
  };

  /** Вызывается после каждого изменения заказа: ставит или снимает отметку «закрыт» */
  const touch = id => { q.touch.run(nowIso(), id); };

  /** Переносит в архив заказы, закрытые дольше заданного срока. Возвращает их номера */
  function run(now = Date.now()) {
    q.sweep.run(new Date(now).toISOString());
    q.staleDetails.run(new Date(now - STALE_DETAILS_MS).toISOString());
    if (!(hours > 0)) return [];
    const limit = new Date(now - hours * HOUR).toISOString();
    const done = q.due.all(limit).map(o => o.id).filter(id => q.archive.run(new Date(now).toISOString(), id, limit).changes);
    if (done.length) console.log(`[archive] в архив перенесено заказов (оплачены и доставлены более ${hours} ч назад): ${done.length}`);
    if (typeof onArchived === 'function') for (const id of done) { try { onArchived(id); } catch (e) { /* рассылка необязательна */ } }
    return done;
  }

  return {
    touch, run,
    archiveAt: o => (hours > 0 && o.closed_at && !o.archived_at ? new Date(Date.parse(o.closed_at) + hours * HOUR).toISOString() : null),
    /** Заказ с этим номером и телефоном удалила версия 2.1.0: он был оплачен и доставлен */
    wasClosed(id, phone) { const row = q.closedRow.get(String(id || '')), h = phoneHash(phone); return !!(row && h && row.phone_hash === h); },
    isUsedId: id => !!q.byId.get(id),
    /** Удалённый версией 2.1.0 заказ по номеру или телефону — для проверки «отзыв от покупателя» */
    findBuyer(ref) {
      const h = phoneHash(ref);
      const row = q.byId.get(String(ref || '').replace(/\s+/g, '').toUpperCase()) || (h && q.byPhone.get(h));
      return row ? row.id : null;
    }
  };
}

module.exports = { makeOrderCleanup };
