'use strict';
/**
 * Чат поддержки в базе своего сервера.
 *
 * Ключ чата создаёт браузер покупателя (32 случайных байта) и присылает с каждым запросом; в базе лежит только отпечаток.
 * Покупатель видит переписку, к которой подходит его ключ, и больше ничего: списка чужих чатов для него не существует.
 * Магазин (ADMIN_TOKEN или сотрудник после входа по PIN) видит все диалоги.
 * Диалог без новых сообщений удаляется через 48 часов вместе с перепиской.
 */
const crypto = require('node:crypto');
const { HttpError, clean } = require('./util');
const { analyzeMessage } = require('./analysis');
const { makeAutoReply } = require('./chat-replies');

const TTL_MS = 48 * 3600 * 1000;
const MAX_MESSAGES = 400;     // сообщений в одном диалоге
const MAX_SESSIONS = 5000;    // диалогов одновременно: защита диска от засыпания
const MAX_STORED = 20e6;      // знаков во всех диалогах вместе: на том же диске лежат заказы
const KEY_RE = /^[a-f0-9]{64}$/;
const CID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const LANGS = ['ru', 'ka', 'en'];
const len = s => [...s].length; // знаки считаем так же, как LENGTH() в базе: эмодзи — один знак
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
// Переносы строк в сообщении сохраняем, остальные управляющие символы убираем
const cleanText = (s, max) => String(s == null ? '' : s).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, max);

// Диалог для списка: без переписки, только последнее сообщение
const SUMMARY = `SELECT s.*, m.id AS m_id, m.sender AS m_sender, m.at AS m_at, substr(m.text, 1, 200) AS m_text FROM chat_sessions s
  LEFT JOIN chat_messages m ON m.id = (SELECT MAX(id) FROM chat_messages WHERE session_id = s.id)`;

/** autoReply(category, lang) — текст шаблонного помощника */
function makeChatStore(db, { onChange = () => {}, now = () => Date.now(), autoReply = makeAutoReply(), maxStored = MAX_STORED } = {}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_sessions (
      id            TEXT PRIMARY KEY,
      key_hash      TEXT NOT NULL UNIQUE,
      created_at    INTEGER NOT NULL,
      last_at       INTEGER NOT NULL,
      customer_name TEXT NOT NULL DEFAULT '',
      lang          TEXT NOT NULL DEFAULT 'ka',
      priority      TEXT NOT NULL DEFAULT 'normal',
      unread        INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_chat_last ON chat_sessions(last_at);
    CREATE TABLE IF NOT EXISTS chat_messages (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id  TEXT NOT NULL,
      cid         TEXT,
      at          INTEGER NOT NULL,
      sender      TEXT NOT NULL,
      sender_name TEXT NOT NULL DEFAULT '',
      text        TEXT NOT NULL,
      category    TEXT,
      priority    TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_chat_messages ON chat_messages(session_id, id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_cid ON chat_messages(session_id, cid) WHERE cid IS NOT NULL;
  `);
  const q = {
    byKey: db.prepare('SELECT * FROM chat_sessions WHERE key_hash = ? AND last_at > ?'),
    byId: db.prepare('SELECT * FROM chat_sessions WHERE id = ? AND last_at > ?'),
    all: db.prepare(SUMMARY + ' WHERE s.last_at > ? ORDER BY s.last_at DESC LIMIT 1000'),
    one: db.prepare(SUMMARY + ' WHERE s.id = ?'),
    stored: db.prepare('SELECT COALESCE(SUM(LENGTH(text)), 0) AS n FROM chat_messages'),
    storedIn: db.prepare('SELECT COALESCE(SUM(LENGTH(text)), 0) AS n FROM chat_messages WHERE session_id = ?'),
    count: db.prepare('SELECT COUNT(*) AS c FROM chat_sessions'),
    add: db.prepare('INSERT INTO chat_sessions (id, key_hash, created_at, last_at, lang) VALUES (?, ?, ?, ?, ?)'),
    bump: db.prepare('UPDATE chat_sessions SET last_at = ?, lang = ?, unread = 1, priority = CASE WHEN ? THEN \'high\' ELSE priority END WHERE id = ?'),
    replied: db.prepare('UPDATE chat_sessions SET last_at = ?, unread = 0 WHERE id = ?'),
    read: db.prepare('UPDATE chat_sessions SET unread = 0 WHERE id = ? AND unread = 1'),
    name: db.prepare('UPDATE chat_sessions SET customer_name = ? WHERE id = ?'),
    priority: db.prepare('UPDATE chat_sessions SET priority = ? WHERE id = ?'),
    messages: db.prepare('SELECT * FROM chat_messages WHERE session_id = ? ORDER BY id'),
    msgCount: db.prepare('SELECT COUNT(*) AS c FROM chat_messages WHERE session_id = ?'),
    msgByCid: db.prepare('SELECT id FROM chat_messages WHERE session_id = ? AND cid = ?'),
    addMsg: db.prepare('INSERT INTO chat_messages (session_id, cid, at, sender, sender_name, text, category, priority) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
    delMsgs: db.prepare('DELETE FROM chat_messages WHERE session_id = ?'),
    del: db.prepare('DELETE FROM chat_sessions WHERE id = ?'),
    expired: db.prepare('SELECT id FROM chat_sessions WHERE last_at <= ?')
  };
  const tx = fn => { db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { try { db.exec('ROLLBACK'); } catch (x) { /* */ } throw e; } };
  const alive = () => now() - TTL_MS;
  const changed = id => { try { onChange(id); } catch (e) { /* рассылка необязательна */ } };

  const msgShape = m => ({ id: m.id, sender: m.sender, senderName: m.sender_name, text: m.text, ts: m.at, ...(m.category ? { aiAnalysis: { category: m.category, priority: m.priority } } : {}) });
  /** Для списка в панели: переписка каждого диалога загружается отдельно, иначе список весил бы десятки мегабайт */
  const summary = s => ({ id: s.id, customerName: s.customer_name, lang: s.lang, priority: s.priority, createdAt: s.created_at, lastActivityAt: s.last_at, unreadForAdmin: !!s.unread,
    lastId: s.m_id || 0, last: s.m_id ? { sender: s.m_sender, text: s.m_text, ts: s.m_at } : null });
  /** Для магазина: весь диалог */
  const full = id => ({ ...summary(q.one.get(id)), messages: q.messages.all(id).map(msgShape) });
  /** Для покупателя: без служебного разбора сообщений */
  const ownShape = s => ({ id: s.id, customerName: s.customer_name, priority: s.priority, createdAt: s.created_at, lastActivityAt: s.last_at, messages: q.messages.all(s.id).map(m => { const { aiAnalysis, ...x } = msgShape(m); return x; }) });

  const keyOf = v => { if (typeof v !== 'string' || !KEY_RE.test(v)) throw new HttpError(400, 'bad_chat_key', 'Chat key is required'); return sha256(v); };
  const own = key => q.byKey.get(keyOf(key), alive()) || null;
  const find = id => { const s = q.byId.get(clean(id, 40), alive()); if (!s) throw new HttpError(404, 'not_found'); return s; };

  let stored = q.stored.get().n, fullWarnAt = 0;
  function remove(id) { const n = q.storedIn.get(id).n; tx(() => { q.delMsgs.run(id); q.del.run(id); }); stored -= n; }

  /** Удаляет диалоги, в которых 48 часов ничего не писали */
  function sweep() {
    const list = q.expired.all(alive());
    for (const s of list) { remove(s.id); changed(s.id); }
    return list.length;
  }

  // ---------- Покупатель ----------
  /** Своя переписка по ключу; чата ещё нет — null */
  function history(key) { const s = own(key); return s ? ownShape(s) : null; }

  /**
   * Сообщение покупателя. auto: true — добавить шаблонный ответ помощника: текст берёт сервер, и его видят обе стороны.
   * cid — номер сообщения от браузера: повтор после обрыва связи не создаёт второе.
   * canSend и canCreate — ограничения для одного адреса (app.js); повтор уже принятого сообщения их не расходует.
   */
  function send(b, { canCreate = () => true, canSend = () => true } = {}) {
    const body = b && typeof b === 'object' ? b : {};
    const text = cleanText(body.text, 1000);
    if (!text) throw new HttpError(400, 'empty_message');
    const hash = keyOf(body.key);
    const cid = typeof body.cid === 'string' && CID_RE.test(body.cid) ? body.cid : null;
    const lang = LANGS.includes(body.lang) ? body.lang : 'ka';
    const a = analyzeMessage(text);
    const auto = body.auto === true ? cleanText(autoReply(a.category, lang), 1000) : '';
    const high = a.priority === 'high' || body.operator === true;
    const t = now();
    let s = q.byKey.get(hash, alive()) || null;
    if (s && cid && q.msgByCid.get(s.id, cid)) return { chat: ownShape(s), analysis: a, repeated: true };
    if (s && q.msgCount.get(s.id).c >= MAX_MESSAGES) throw new HttpError(429, 'chat_full', 'Too many messages in this chat');
    if (stored + len(text) + len(auto) > maxStored) {
      if (now() - fullWarnAt > 3600000) { fullWarnAt = now(); console.warn('⚠️ [chat] место, отведённое для переписки, заполнено: новые сообщения не принимаются. Удалите лишние диалоги в панели'); }
      throw new HttpError(503, 'chat_unavailable', 'Chat storage is full');
    }
    if (!canSend()) throw new HttpError(429, 'too_many_messages', 'Too many messages from this address');
    if (!s) {
      if (!canCreate()) throw new HttpError(429, 'too_many_chats', 'Too many new chats from this address');
      if (q.count.get().c >= MAX_SESSIONS) throw new HttpError(503, 'chat_unavailable', 'Too many chats');
    }
    const id = s ? s.id : 'chat_' + crypto.randomBytes(8).toString('hex');
    let freed = 0;
    tx(() => {
      if (!s) {
        // остаток просроченного диалога с тем же ключом, до которого ещё не дошла очистка
        const old = q.byKey.get(hash, -1);
        if (old) { freed = q.storedIn.get(old.id).n; q.delMsgs.run(old.id); q.del.run(old.id); }
        q.add.run(id, hash, t, t, lang);
      }
      const name = clean(body.name, 60);
      if (name) q.name.run(name, id);
      q.addMsg.run(id, cid, t, 'customer', '', text, a.category, high ? 'high' : 'normal');
      if (auto) q.addMsg.run(id, null, t, 'ai', '', auto, null, null);
      q.bump.run(t, lang, high ? 1 : 0, id);
    });
    stored += len(text) + len(auto) - freed;
    s = q.byId.get(id, alive());
    changed(id);
    return { chat: ownShape(s), analysis: { category: a.category, priority: high ? 'high' : 'normal' }, repeated: false };
  }

  function setName(key, name) {
    const s = own(key);
    if (!s) return null; // чата ещё нет: имя придёт вместе с первым сообщением
    q.name.run(clean(name, 60), s.id);
    changed(s.id);
    return ownShape(q.byId.get(s.id, alive()));
  }

  // ---------- Магазин ----------
  const list = () => q.all.all(alive()).map(summary);
  const get = id => full(find(id).id);
  /** cid — номер ответа от панели: повтор после обрыва связи не отправляет покупателю второй такой же */
  function reply(id, text, who, cid) {
    const s = find(id);
    const t = cleanText(text, 2000);
    if (!t) throw new HttpError(400, 'empty_message');
    const c = typeof cid === 'string' && CID_RE.test(cid) ? cid : null;
    if (c && q.msgByCid.get(s.id, c)) return full(s.id);
    tx(() => { q.addMsg.run(s.id, c, now(), 'admin', clean(who, 60), t, null, null); q.replied.run(now(), s.id); });
    stored += len(t);
    changed(s.id);
    return full(s.id);
  }
  function markRead(id) { const s = find(id); if (q.read.run(s.id).changes) changed(s.id); return full(s.id); }
  function setPriority(id, p) {
    if (p !== 'high' && p !== 'normal') throw new HttpError(400, 'bad_priority');
    const s = find(id);
    q.priority.run(p, s.id); changed(s.id);
    return full(s.id);
  }
  function del(id) { const s = find(id); remove(s.id); changed(s.id); return { ok: true }; }

  return { history, send, setName, list, get, reply, markRead, setPriority, del, sweep };
}

module.exports = { makeChatStore, TTL_MS };
