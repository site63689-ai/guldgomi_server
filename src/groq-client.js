'use strict';
/**
 * Клиент Groq (OpenAI-совместимый API) для ИИ-ассистента. Единственный поставщик ИИ в проекте.
 * Интерфейс, который использует assistant.js:
 *   client.messages.create({ model, max_tokens, system: [{type:'text', text}], messages: [{role, content}] })
 *     -> { content: [{ type: 'text', text }] }
 * Документация: https://console.groq.com/docs/api-reference#chat-create
 *
 * Гарантии: каждая попытка ограничена по времени (timeoutMs), весь вызов — общим бюджетом (totalTimeoutMs),
 * поэтому покупатель получает ответ или ошибку с понятным кодом, но никогда не «вечную загрузку».
 * При лимите (429), сбое (5xx), таймауте, пустом ответе или снятой с поддержки модели пробуется запасная модель Groq.
 */
const BASE = 'https://api.groq.com/openai/v1';

// Модель снята с поддержки или не найдена — это повод попробовать запасную модель, а не ошибка запроса
const MODEL_GONE = new Set(['model_decommissioned', 'model_not_found', 'model_not_active']);
const RETRYABLE = e => e.status === undefined || e.status === 404 || e.status === 408 || e.status === 413 || e.status === 429 || e.status >= 500 || MODEL_GONE.has(e.code);

function makeGroqClient({ apiKey, baseUrl = BASE, fetchImpl = globalThis.fetch, timeoutMs = 10000, totalTimeoutMs = 20000, fallbackModels = [], maxAttempts = 3, backoffMs = 250, cooldownMs = 60000, now = () => Date.now() }) {
  // Модель, которая только что не ответила, на время cooldown пробуется в последнюю очередь — следующие клиенты не ждут впустую
  const badUntil = new Map();

  async function create({ model, max_tokens, system, messages }) {
    const chain = [model, ...fallbackModels.filter(m => m && m !== model)];
    if (chain.length === 1) chain.push(model); // одна модель: один повтор
    const ordered = [...chain.filter(m => !(badUntil.get(m) > now())), ...chain.filter(m => badUntil.get(m) > now())].slice(0, maxAttempts);
    const started = Date.now();
    const minLeft = Math.min(1500, totalTimeoutMs / 4);
    let lastErr;
    for (let i = 0; i < ordered.length; i++) {
      const left = totalTimeoutMs - (Date.now() - started);
      if (i > 0 && left < minLeft) break; // общий бюджет времени исчерпан
      try {
        const r = await callOnce({ model: ordered[i], max_tokens, system, messages }, Math.min(timeoutMs, Math.max(left, minLeft)));
        badUntil.delete(ordered[i]);
        return r;
      } catch (e) {
        lastErr = e;
        if (!RETRYABLE(e)) throw e; // 400/401/403: ключ или запрос — повторять бесполезно
        badUntil.set(ordered[i], now() + cooldownMs);
        console.warn(`[groq] ${ordered[i]}: ${e.message}${i < ordered.length - 1 ? ' — пробуем запасную модель' : ''}`);
        if (i < ordered.length - 1 && backoffMs) await new Promise(r => setTimeout(r, backoffMs));
      }
    }
    throw lastErr;
  }

  async function callOnce(args, attemptTimeoutMs) {
    // Таймер охватывает и ожидание ответа, и чтение тела
    const ctrl = new AbortController();
    const timer = setTimeout(() => { const e = new Error('timeout'); e.name = 'TimeoutError'; ctrl.abort(e); }, attemptTimeoutMs);
    try { return await doCall(args, ctrl.signal, attemptTimeoutMs); } finally { clearTimeout(timer); }
  }

  async function doCall({ model, max_tokens, system, messages }, signal, attemptTimeoutMs) {
    const body = {
      model,
      max_tokens: max_tokens || 700,
      temperature: 0.3,
      messages: [{ role: 'system', content: (system || []).map(s => s.text).join('\n\n') }]
        .concat(messages.map(m => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content })))
    };
    let res;
    try {
      res = await fetchImpl(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal
      });
    } catch (e) {
      const timedOut = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
      const err = new Error(timedOut ? `Groq timeout (${attemptTimeoutMs} мс)` : `Groq network error: ${e && e.message}`);
      err.status = 504;
      throw err;
    }
    if (!res.ok) {
      let detail = '', code = '';
      try { const j = (await res.json()).error || {}; detail = j.message || ''; code = j.code || ''; } catch (e) { /* не JSON */ }
      const err = new Error(`Groq HTTP ${res.status}${detail ? ': ' + String(detail).slice(0, 200) : ''}`);
      err.status = res.status; err.code = code;
      throw err;
    }
    let j;
    try { j = await res.json(); } catch (e) { const err = new Error('Groq: ответ не JSON'); err.status = 502; throw err; }
    const choice = (j.choices || [])[0] || {};
    const text = String((choice.message && choice.message.content) || '').trim();
    if (!text) { const err = new Error(`Groq: пустой ответ (finish_reason=${choice.finish_reason || '—'})`); err.status = 502; throw err; }
    return { content: [{ type: 'text', text }] };
  }

  return { messages: { create } };
}

module.exports = { makeGroqClient };
