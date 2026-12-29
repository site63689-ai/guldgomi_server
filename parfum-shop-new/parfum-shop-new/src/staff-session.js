'use strict';
/**
 * Пропуск сотрудника после входа по PIN.
 *
 * STAFF_TOKEN один на всех сотрудников, поэтому сам по себе он не говорит, кто пришёл и что ему можно.
 * После проверки PIN сервер выдаёт подписанный пропуск: номер администратора + срок. На каждом запросе права берутся
 * заново из базы, поэтому удалённый сотрудник, снятое право или новый PIN действуют сразу, без ожидания срока.
 */
const crypto = require('node:crypto');

const TTL_MS = 12 * 3600 * 1000;

function makeStaffSession({ secret, find, now = () => Date.now() }) {
  const key = crypto.createHmac('sha256', String(secret)).update('online-store:staff-session:v1').digest();
  const sign = (id, exp, stamp) => crypto.createHmac('sha256', key).update(id + '.' + exp + '.' + stamp).digest('base64url');

  return {
    /** admin — запись из базы: { id, stamp }; stamp меняется вместе с PIN */
    issue(id) {
      const a = find(id);
      if (!a) return null;
      const exp = now() + TTL_MS;
      return a.id + '.' + exp + '.' + sign(a.id, exp, a.stamp);
    },
    /** Администратор, которому выдан пропуск, с его текущими правами; null — пропуска нет, он истёк или отозван */
    check(token) {
      const m = /^(\d{1,15})\.(\d{13,15})\.([A-Za-z0-9_-]{43})$/.exec(String(token || ''));
      if (!m || Number(m[2]) <= now()) return null;
      const a = find(Number(m[1]));
      if (!a) return null;
      const good = Buffer.from(sign(a.id, Number(m[2]), a.stamp)), got = Buffer.from(m[3]);
      return good.length === got.length && crypto.timingSafeEqual(good, got) ? a : null;
    }
  };
}

module.exports = { makeStaffSession };
