'use strict';
/**
 * Каталог из старого облака (Supabase, таблица site_state, строка id = 'main').
 *
 * Нужен один раз: при первом запуске сервера с пустой базой каталог переносится отсюда (если заданы SUPABASE_URL и ключ).
 * Дальше источник правды — база сервера, а облако не читается и не пишется. Страница сайта с облаком не связана вообще:
 * чаты поддержки хранятся в базе сервера (chat-store.js).
 */
const { buildKnowledge } = require('./knowledge');


function makeLiveKnowledge({ url, key, staticMd = '', stateId = 'main', ttlMs = 15000, timeoutMs = 4000, fetchImpl = globalThis.fetch, now = () => Date.now() }) {
  const base = String(url || '').trim().replace(/\/+$/, '');
  const apiKey = String(key || '').trim();
  const enabled = !!(base && /^https:\/\//i.test(base) && apiKey && typeof fetchImpl === 'function');
  const snap = { at: 0, state: null, kb: null };
  const stats = { enabled, source: enabled ? 'ожидает первого запроса' : 'выключено', lastOkAt: null, lastErrorAt: null, lastError: null, updatedAt: null };
  let inflight = null;

  async function load() {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`${base}/rest/v1/site_state?id=eq.${encodeURIComponent(stateId)}&select=payload,updated_at`, {
        headers: { apikey: apiKey, Accept: 'application/json' }, signal: ctrl.signal
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const rows = await res.json();
      const row = Array.isArray(rows) ? rows[0] : null;
      const payload = row && row.payload;
      if (!payload || typeof payload !== 'object' || !Array.isArray(payload.products)) throw new Error('нет данных каталога');
      snap.state = payload;
      snap.kb = buildKnowledge(payload, staticMd);
      stats.source = 'живые данные магазина';
      stats.lastOkAt = new Date(now()).toISOString();
      stats.updatedAt = (row && row.updated_at) || null;
    } catch (e) {
      stats.lastErrorAt = new Date(now()).toISOString();
      stats.lastError = String((e && e.name === 'AbortError') ? 'таймаут' : (e && e.message) || e).slice(0, 200);
      if (!snap.kb) stats.source = 'статичная база знаний (облако недоступно)';
    } finally {
      clearTimeout(timer);
      snap.at = now(); // и после ошибки: не долбим облако чаще, чем раз в ttlMs
    }
  }

  async function refresh() {
    if (!enabled) return;
    if (now() - snap.at < ttlMs && snap.at) return;
    if (!inflight) inflight = load().finally(() => { inflight = null; });
    await inflight;
  }

  return {
    enabled,
    stats,
    /** Текст базы знаний из живых данных или null (тогда используется статичный файл) */
    async getKnowledge() { await refresh(); return snap.kb; },
    /** Публичное состояние сайта (каталог с наличием) или null */
    async getState() { await refresh(); return snap.state; }
  };
}

module.exports = { makeLiveKnowledge };
