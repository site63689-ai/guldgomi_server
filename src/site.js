'use strict';
// Подставляет адрес сервера в страницу сайта. Если PUBLIC_BASE_URL не задан, сайт и сервер на одном адресе —
// берём адрес, с которого открыта страница (window.location.origin), поэтому ассистент работает и без переменной.
const MARK = "const ASSISTANT_API_URL = '';";
function injectApiUrl(html, publicBaseUrl) {
  const value = publicBaseUrl ? JSON.stringify(publicBaseUrl) : 'window.location.origin';
  return html.replace(MARK, 'const ASSISTANT_API_URL = ' + value + ';');
}
// Текущее содержимое сайта из центральной базы вставляется прямо в страницу: витрина сразу показывает
// актуальный каталог и цены, без «вспышки» старых данных и без копии в памяти браузера
const STATE_MARK = '<script id="embeddedStateScript">';
function injectServerState(html, state) {
  if (!state || !state.content || !html.includes(STATE_MARK)) return html;
  const json = JSON.stringify({ v: state.v, content: state.content }).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return html.replace(STATE_MARK, '<script id="serverStateScript">window.__SERVER_STATE__ = ' + json + ';</script>\n    ' + STATE_MARK);
}
module.exports = { injectApiUrl, injectServerState, MARK };
