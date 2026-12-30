'use strict';
const express = require('express');
const { HttpError, rateLimit } = require('./util');
const { registerPanelRoutes } = require('./panel-routes');
const { makeAdminGate, bearer } = require('./admin-gate');
const { makeStaffSession } = require('./staff-session');
const { buildAdminPage } = require('./admin-page');
const { version: VERSION } = require('../package.json');
const path = require('node:path');
const { injectServerState, injectMeta } = require('./site');

// Политика безопасности содержимого страницы магазина. 'unsafe-inline' нужен: скрипты и обработчики встроены в index.html.
// Запрещает плагины (object), подмену <base>, отправку форм на чужие сайты и встраивание страницы в чужие фреймы.
const SITE_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob: https:",
  "connect-src 'self' https: wss:",
  "media-src 'self' data: blob: https:",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'"
].join('; ');

const PUBLIC_PATHS = new Set(['/api/v1/events', '/api/v1/state', '/api/v1/state/version', '/api/v1/assistant', '/api/v1/assistant/health', '/api/assistant/health', '/api/v1/config', '/health']);

function createApp({ cfg, service, assistant = null, getAssistant = null, panel = null, siteHtml = null, liveStats = null, content = null, hub = null, minimalErrorLog = false, privateStore = null, chat = null, onSaved = null, adminFiles = null }) {
  // В режиме «панель» ассистент может появиться или смениться без перезапуска, поэтому берём его в момент запроса
  const A = () => (getAssistant ? getAssistant() : assistant);
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // Render/Railway стоят за прокси — нужен реальный IP клиента

  // Заголовки безопасности
  app.use((req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store', 'X-Frame-Options': 'SAMEORIGIN',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()', 'Cross-Origin-Opener-Policy': 'same-origin-allow-popups' });
    // HTTPS-only для браузера (только когда сайт уже открыт по HTTPS — локальная разработка по http не ломается)
    if (req.secure) res.set('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
    next();
  });

  // CORS: только ваш сайт. Вебхуки банков идут сервер-в-сервер и CORS не требуют.
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    // Публичные безопасные адреса (чат помощника, список способов оплаты, диагностика) открыты для сайта с любого адреса:
    // иначе чат ломается, если сайт открыт не по адресу сервера (другой домен, GitHub Pages). Куки и пароли здесь не участвуют.
    if (origin && PUBLIC_PATHS.has(req.path)) {
      res.set({ 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Max-Age': '600' });
    } else if (origin && cfg.allowedOrigins.includes(origin)) {
      res.set({ 'Access-Control-Allow-Origin': origin, Vary: 'Origin', 'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Max-Age': '600' });
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
  const json = express.json({ limit: '20kb' });
  const limitStrict = rateLimit({ windowMs: 60 * 1000, max: 20 });
  const limitLoose = rateLimit({ windowMs: 60 * 1000, max: 120 });
  // Вебхуки: банк шлёт немного уведомлений; лимит защищает от засыпания сервера поддельными запросами
  const limitWebhook = rateLimit({ windowMs: 60 * 1000, max: 300 });

  // version — чтобы сразу увидеть, какая версия работает на хостинге: до 2.0.0 панель была встроена в страницу сайта
  app.get('/health', (req, res) => res.json({ ok: true, version: VERSION }));

  // ---------- Вебхуки банков: нужно СЫРОЕ тело (для проверки подписи BOG) ----------
  app.post('/api/v1/webhooks/:provider', limitWebhook, express.raw({ type: '*/*', limit: '200kb' }), wrap(async (req, res) => {
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const out = await service.handleWebhook(String(req.params.provider), body, req.headers, req.ip);
    res.status(200).json(out);
  }));

  // ---------- Публичное API для сайта ----------
  app.get('/api/v1/config', limitLoose, (req, res) => res.json({ ...service.publicMethods(), assistant: !!A() }));
  app.get('/api/v1/products', limitLoose, (req, res) => res.json(service.listProducts()));
  app.get('/api/v1/reviews', limitLoose, (req, res) => res.json(service.approvedReviews()));

  // ---------- Центральное содержимое сайта и мгновенные обновления ----------
  const sectionsOf = req => [(req.query && req.query.sections) || ''].flat(9).filter(s => typeof s === 'string').join(',').split(',').map(s => s.trim()).filter(Boolean);
  if (hub) app.get('/api/v1/events', limitLoose, (req, res) => hub.handler(req, res));
  if (content) {
    app.get('/api/v1/state/version', limitLoose, (req, res) => res.json({ v: content.version() }));
    // Посетителям — только одобренные отзывы. Полный список, с отзывами на проверке, панель берёт по своему адресу /state
    app.get('/api/v1/state', limitLoose, (req, res) => {
      const st = content.getPublic(sectionsOf(req));
      if (!st.content) return res.status(404).json({ error: 'not_found' });
      res.json(st);
    });
    // Отзыв покупателя: сразу в общую базу (виден на сайте после одобрения администратором).
    // Не нашли заказ — посетителю об этом не говорим (иначе можно проверять чужие телефоны), а в панели у отзыва будет пометка
    app.post('/api/v1/state/reviews', limitStrict, json, (req, res) => {
      const b = req.body && typeof req.body === 'object' ? req.body : {};
      const orderId = service.buyerMatch ? service.buyerMatch(b.orderRef) : null;
      const r = content.addReview({ author: b.author, rating: b.rating, text: b.text, verified: !!orderId });
      purgeCaches('content');
      if (service.notifyReview) service.notifyReview({ author: r.author, rating: r.rating, text: r.text, order_id: orderId });
      res.status(201).json({ ok: true, id: r.id, status: 'pending_moderation' });
    });
  }

  // Антиспам заказов: с одного IP не чаще раза в minIntervalSec и не больше maxPer10Min за 10 минут.
  // Попытка засчитывается только при успешно созданном заказе (ошибки ввода не мешают исправить и отправить снова)
  const og = cfg.orderGuard || { minIntervalSec: 30, maxPer10Min: 3 };
  const orderHits = new Map();
  const orderGuardTimer = setInterval(() => { const lim = Date.now() - 600000; for (const [k, v] of orderHits) { const f = v.filter(t => t > lim); if (f.length) orderHits.set(k, f); else orderHits.delete(k); } }, 60000);
  if (orderGuardTimer.unref) orderGuardTimer.unref();
  function orderGuard(req, res, next) {
    // Повтор попытки, которую сервер уже принял (ответ потерялся по дороге): это не новый заказ
    // (если по ней всё же создастся новый заказ, он засчитается, как любой другой)
    const key = req.ip || 'unknown';
    const now = Date.now();
    const list = (orderHits.get(key) || []).filter(t => t > now - 600000);
    req.orderGuardHit = () => { const l = (orderHits.get(key) || []).filter(t => t > Date.now() - 600000); l.push(Date.now()); orderHits.set(key, l); };
    if (typeof service.isRepeatOrder === 'function' && service.isRepeatOrder(req.body)) return next();
    const last = list[list.length - 1] || 0;
    if (last && now - last < og.minIntervalSec * 1000) { res.set('Retry-After', String(Math.ceil((og.minIntervalSec * 1000 - (now - last)) / 1000))); return res.status(429).json({ error: 'order_too_fast' }); }
    if (list.length >= og.maxPer10Min) { res.set('Retry-After', '600'); return res.status(429).json({ error: 'too_many_orders' }); }
    next();
  }
  app.post('/api/v1/orders', limitStrict, json, orderGuard, wrap(async (req, res) => {
    const out = await service.createOrder(req.body);
    if (!out.repeated && typeof req.orderGuardHit === 'function') req.orderGuardHit();
    res.status(out.repeated ? 200 : 201).json(out);
  }));
  // Заказ открывается по номеру и телефону. Подбор чужих номеров: после 30 промахов за 10 минут адрес ждёт
  const misses = new Map();
  const missTimer = setInterval(() => { const now = Date.now(); for (const [k, v] of misses) if (v.reset <= now) misses.delete(k); }, 60000);
  if (missTimer.unref) missTimer.unref();
  const ownOrder = fn => wrap(async (req, res) => {
    const key = req.ip || 'unknown', m = misses.get(key);
    if (m && m.reset > Date.now() && m.n >= 30) { res.set('Retry-After', '600'); return res.status(429).json({ error: 'too_many_requests' }); }
    try { res.json(await fn(req.body || {})); } catch (e) {
      if (e instanceof HttpError && e.status === 404) { if (m && m.reset > Date.now()) m.n++; else misses.set(key, { n: 1, reset: Date.now() + 600000 }); }
      throw e;
    }
  });
  app.post('/api/v1/orders/status', limitLoose, json, ownOrder(b => service.refreshOrderStatus(b.orderId, b.phone)));
  app.post('/api/v1/orders/received', limitStrict, json, ownOrder(b => service.customerReceived(b.orderId, b.phone, b.accessKey)));
  // Покупатель отменяет заказ (только до передачи в доставку). Для оплаченного обязательно, куда вернуть деньги
  app.post('/api/v1/orders/cancel', limitStrict, json, ownOrder(b => service.customerCancel(b.orderId, b.phone, b.refund, b.accessKey)));
  // Реквизиты для возврата, если заказ отменил магазин или оплата пришла после отмены
  app.post('/api/v1/orders/refund-details', limitStrict, json, ownOrder(b => service.customerRefundDetails(b.orderId, b.phone, b.refund, b.accessKey)));
  // ИИ-ассистент: отдельный, более жёсткий лимит (каждый запрос стоит денег)
  const limitAssistant = rateLimit({ windowMs: 60 * 1000, max: 8 });
  // Счётчик обращений виджета к серверу: видно, доходят ли запросы с сайта, и с какого адреса
  const traffic = { requests: 0, lastRequestAt: null, lastOrigin: null, lastHttpStatus: null };
  const track = (req, res, next) => {
    traffic.requests++; traffic.lastRequestAt = new Date().toISOString();
    traffic.lastOrigin = String(req.headers && req.headers.origin || 'тот же адрес (без Origin)').slice(0, 100);
    if (typeof res.on === 'function') res.on('finish', () => { traffic.lastHttpStatus = res.statusCode; });
    next();
  };
  app.post('/api/v1/assistant', track, limitAssistant, express.json({ limit: '8kb' }), wrap(async (req, res) => {
    const assistant = A();
    if (!assistant) throw new HttpError(503, 'assistant_unavailable', 'Assistant is not configured');
    res.json(await assistant.reply(req.body, req.ip));
  }));
  // Страница диагностики ИИ-ассистента: открыть в браузере /api/assistant/health (или /api/v1/assistant/health).
  // Только счётчики, коды и объяснение последней ошибки: без ключей и без текстов вопросов покупателей
  const assistantHealth = (req, res) => {
    const assistant = A();
    if (!assistant) return res.json({ enabled: false, hint: 'Не задан GROQ_API_KEY: ИИ-ассистент выключен', widget: traffic });
    res.json({ enabled: true, ...(assistant.info || {}), ...(assistant.stats || {}), liveKnowledge: liveStats || { enabled: false }, widget: traffic });
  };
  app.get('/api/v1/assistant/health', limitLoose, assistantHealth);
  app.get('/api/assistant/health', limitLoose, assistantHealth);

  // ---------- Чат поддержки: покупатель читает и пишет только в свой диалог (по ключу из своего браузера) ----------
  if (chat) {
    // С одного адреса: новых диалогов — не больше 20 в час и 60 в сутки, сообщений — не больше 300 в сутки.
    // Меньше нельзя: у мобильного оператора один адрес бывает у многих покупателей
    const quota = (windowMs, max) => {
      const m = new Map();
      const timer = setInterval(() => { const now = Date.now(); for (const [k, v] of m) if (v.reset <= now) m.delete(k); }, 60000);
      if (timer.unref) timer.unref();
      return ip => { const now = Date.now(); let h = m.get(ip); if (!h || h.reset <= now) { h = { n: 0, reset: now + windowMs }; m.set(ip, h); } return ++h.n <= max; };
    };
    const startsHour = quota(3600000, 20), startsDay = quota(86400000, 60), messagesDay = quota(86400000, 300);
    app.post('/api/v1/chat', limitStrict, json, (req, res) => {
      const ip = req.ip || 'unknown';
      const out = chat.send(req.body, { canSend: () => messagesDay(ip), canCreate: () => startsHour(ip) && startsDay(ip) });
      const b = req.body || {};
      if (!out.repeated && service.notifyChat) service.notifyChat({ text: String(b.text).slice(0, 1000), lang: ['ru', 'ka', 'en'].includes(b.lang) ? b.lang : 'ka', ...out.analysis });
      res.status(out.repeated ? 200 : 201).json({ chat: out.chat });
    });
    app.post('/api/v1/chat/history', limitLoose, json, (req, res) => res.json({ chat: chat.history(req.body && req.body.key) }));
    app.post('/api/v1/chat/name', limitStrict, json, (req, res) => res.json({ chat: chat.setName(req.body && req.body.key, req.body && req.body.name) }));
  }

  // ---------- Панель управления: только по скрытому адресу и только с верным токеном ----------
  // Все маршруты панели регистрируются ТОЛЬКО через admin.get/post/put: общий вход (лимит и проверка токена)
  // подставляется сам, поэтому забыть защиту у нового маршрута нельзя. Нет ADMIN_TOKEN — маршрутов нет вообще.
  const sessions = privateStore && cfg.adminToken ? makeStaffSession({ secret: cfg.adminToken, find: privateStore.findAdmin }) : null;
  const { roleOf, gate, requireAdmin: requireAdminEnv, requireStaff, requireAny } = makeAdminGate(cfg, sessions);
  const adminBase = cfg.adminToken && cfg.adminPath ? cfg.adminPath : '';
  const adminLimit = rateLimit({ windowMs: 60 * 1000, max: 30 });
  const byOf = req => (req.body && typeof req.body.by === 'string' ? req.body.by : '');
  const admin = {};
  for (const m of ['get', 'post', 'put']) admin[m] = (p, ...handlers) => { if (adminBase) app[m](adminBase + '/api' + p, adminLimit, gate, ...handlers); };
  // То же для того, что панель перечитывает сама при каждом событии: чтение не должно тратить лимит сохранений
  const liveLimit = rateLimit({ windowMs: 60 * 1000, max: 240 });
  const adminLive = {};
  for (const m of ['get', 'post']) adminLive[m] = (p, ...handlers) => { if (adminBase) app[m](adminBase + '/api' + p, liveLimit, gate, ...handlers); };
  // После КАЖДОГО успешного сохранения: сброс кэшей сервера (страница, база знаний и ответы помощника)
  // и мгновенное оповещение всех открытых вкладок — изменения сразу видны всем и не пропадают при перезагрузке
  const page = { v: -1, html: siteHtml };
  function purgeCaches(kind) {
    page.v = -1;
    try { if (typeof onSaved === 'function') onSaved(kind); } catch (e) { /* сброс кэша не должен ломать ответ */ }
  }
  const saved = (kind, fn) => (req, res) => { const out = fn(req); purgeCaches(kind); res.set('X-Saved', kind); res.json(out); };
  // Режим «панель»: сверх токена нужен мастер-пароль, он проверяется при КАЖДОМ запросе (сессий нет), подбор по IP блокируется
  async function requireAdminPanel(req, res, next) {
    try {
      const password = bearer(req);
      // Запрос без пароля — не попытка подбора: сразу отказ, без тяжёлой проверки и без штрафа для IP
      if (!password) return panel.auth.hasMaster() ? res.status(401).json({ error: 'unauthorized' }) : res.status(409).json({ error: 'setup_required' });
      const r = await panel.auth.verify(password, req.ip);
      if (r.ok) return next();
      if (r.reason === 'no_master') return res.status(409).json({ error: 'setup_required' });
      if (r.reason === 'locked' || r.reason === 'busy') { res.set('Retry-After', String(r.retryAfterSec || 60)); return res.status(429).json({ error: r.reason === 'busy' ? 'busy' : 'too_many_attempts', retryAfterSec: r.retryAfterSec || 60 }); }
      return res.status(401).json({ error: 'unauthorized' });
    } catch (e) { next(e); }
  }
  const requireAdmin = panel ? requireAdminPanel : requireAdminEnv;
  // Проверка ADMIN_TOKEN для единой сессии защищённых вкладок админки (Оплата и API, Заказы, Роли, Telegram)
  admin.get('/session', requireAdmin, (req, res) => res.json({ ok: true, mode: panel ? 'panel' : 'env' }));
  adminLive.get('/orders', requireAdmin, (req, res) => res.json(service.admin.orders()));
  // Архив: оплаченные и доставленные заказы, ?q= — номер, телефон или имя
  admin.get('/orders/archive', requireAdmin, (req, res) => res.json(service.admin.archive(req.query && typeof req.query.q === 'string' ? req.query.q : '')));
  admin.get('/reviews', requireAdmin, (req, res) => res.json(service.admin.reviews()));
  admin.post('/reviews/:id/:action', requireAdmin, (req, res) => {
    const a = req.params.action;
    if (a !== 'approve' && a !== 'hide') return res.status(400).json({ error: 'bad_action' });
    res.json({ ok: service.admin.setReview(req.params.id, a === 'approve') });
  });
  admin.post('/orders/:id/status', requireAdmin, json, (req, res) => {
    res.json({ ok: service.admin.setOrderStatus(req.params.id, String(req.body && req.body.status)) });
  });
  // Этапы заказа, трекинг доставки, получение оплаты наличными
  admin.post('/orders/:id/stage', requireAdmin, json, (req, res) => {
    res.json(service.admin.setStage(req.params.id, req.body && req.body.stage, req.body && req.body.note));
  });
  admin.post('/orders/:id/tracking', requireAdmin, json, (req, res) => {
    res.json(service.admin.setTracking(req.params.id, req.body));
  });
  admin.post('/orders/:id/paid', requireAdmin, json, (req, res) => {
    res.json(service.admin.markPaid(req.params.id));
  });
  admin.post('/orders/:id/unpaid', requireAdmin, json, (req, res) => {
    res.json(service.admin.markUnpaid(req.params.id));
  });
  // Возврат: через банк, если оплата прошла через него и заданы его ключи; иначе (или manual: true) деньги уже переведены вручную
  admin.post('/orders/:id/refund-confirm', requireAdmin, json, wrap(async (req, res) => {
    res.json(await service.admin.confirmRefund(req.params.id, { manual: !!(req.body && req.body.manual === true) }));
  }));
  // Полный номер карты, счёта или телефона: только по отдельному нажатию, в списке заказов его нет
  admin.post('/orders/:id/refund-target', requireAdmin, json, (req, res) => {
    res.json(service.admin.refundTarget(req.params.id));
  });
  admin.post('/orders/:id/refund-reset', requireAdmin, json, (req, res) => {
    res.json(service.admin.resetRefundDetails(req.params.id));
  });
  // Спросить банк о зависшем платеже или возврате
  admin.post('/orders/:id/bank-check', requireAdmin, json, wrap(async (req, res) => {
    res.json(await service.admin.checkBank(req.params.id));
  }));
  // Отметка «клиент уведомлён о принятии заказа»
  admin.post('/orders/:id/notified', requireAdmin, json, (req, res) => {
    res.json(service.admin.notified(req.params.id, req.body && req.body.by));
  });

  // ---------- Чаты поддержки: владелец или сотрудник, вошедший по PIN ----------
  if (chat) {
    const whoOf = req => (req.staff ? req.staff.name : byOf(req));
    adminLive.get('/chats', requireAny, (req, res) => res.json(chat.list()));
    adminLive.get('/chats/:id', requireAny, (req, res) => res.json(chat.get(req.params.id)));
    adminLive.post('/chats/:id/reply', requireAny, json, (req, res) => res.json(chat.reply(req.params.id, req.body && req.body.text, whoOf(req), req.body && req.body.cid)));
    adminLive.post('/chats/:id/read', requireAny, json, (req, res) => res.json(chat.markRead(req.params.id)));
    adminLive.post('/chats/:id/priority', requireAny, json, (req, res) => res.json(chat.setPriority(req.params.id, req.body && req.body.priority)));
    adminLive.post('/chats/:id/delete', requireAny, json, (req, res) => res.json(chat.del(req.params.id)));
  }

  // ---------- Сотрудники (младшие администраторы): STAFF_TOKEN + вход по PIN ----------
  // Изменения содержимого сайта: главный админ — всё; сотрудник — только товары и отзывы, и только если это право ему выдано
  const jsonBig = express.json({ limit: '15mb' });

  if (content) {
    // Всё содержимое, включая отзывы на проверке: для владельца и сотрудника (верный токен проверяет gate).
    // Лимит свой: панель перечитывает содержимое после каждого нового отзыва и не должна тратить на это лимит сохранений
    adminLive.get('/state', (req, res) => {
      const st = content.get(sectionsOf(req));
      if (!st.content) return res.status(404).json({ error: 'not_found' });
      res.json(st);
    });
    admin.post('/state/ops', requireAdmin, jsonBig, saved('content', req => content.applyOps(req.body && req.body.ops, 'admin', byOf(req))));
    const staffMayEdit = (req, res, next) => {
      const ops = (req.body && req.body.ops) || {};
      if ((ops.products && !req.staff.canEditProducts) || (ops.reviews && !req.staff.canManageReviews)) return res.status(403).json({ error: 'no_permission' });
      next();
    };
    admin.post('/staff/state/ops', requireStaff, jsonBig, staffMayEdit, saved('content', req => content.applyOps(req.body && req.body.ops, 'staff', req.staff.name)));
  }
  adminLive.get('/staff/orders', requireStaff, (req, res) => res.json(service.staff.orders()));
  admin.post('/staff/orders/:id/notified', requireStaff, json, (req, res) => {
    res.json(service.staff.notified(req.params.id, req.staff.name));
  });
  // Оплата банковским переводом: реквизиты и флажок хранятся в базе сервера
  admin.get('/bank-transfer', requireAdmin, (req, res) => res.json(service.admin.bankTransfer()));
  admin.post('/bank-transfer', requireAdmin, json, (req, res) => {
    const out = service.admin.saveBankTransfer(req.body);
    purgeCaches('config');
    if (hub) hub.configChanged(); // корзины у всех покупателей сразу покажут/скроют перевод
    res.set('X-Saved', 'config');
    res.json(out);
  });
  // Платёжные шлюзы: какие ключи введены, адреса webhook, проверка ключей
  admin.get('/payments', requireAdmin, (req, res) => res.json(service.admin.paymentsStatus()));
  admin.post('/payments/:name/check', requireAdmin, wrap(async (req, res) => res.json(await service.admin.checkPayment(req.params.name))));
  // Каталог: сайт присылает свои товары и цены
  admin.post('/products/sync', requireAdmin, express.json({ limit: '300kb' }), saved('catalog', req => service.admin.syncProducts(req.body && req.body.products)));

  // ---------- Закрытые настройки (администраторы, Telegram, IBAN, ключ API) — в базе сервера ----------
  if (privateStore) {
    // Вход по PIN проверяет сервер (PIN-коды в базе только в виде хэшей) — вход с любого устройства.
    // С паролем сотрудника (STAFF_TOKEN) войти можно только младшим администратором и не со стартовым PIN: он известен всем
    // Подбор: не больше 5 неудачных попыток за 15 минут с одного адреса. Удачный вход счёт не сбрасывает: иначе сотрудник
    // со своим PIN подбирал бы чужие. С паролем сотрудника — ещё и не больше 20 неудач в час на всех, с любых адресов
    let staffFails = [];
    const pinFails = new Map();
    const pinTimer = setInterval(() => { const lim = Date.now() - 15 * 60000; for (const [k, v] of pinFails) { const f = v.filter(t => t > lim); if (f.length) pinFails.set(k, f); else pinFails.delete(k); } }, 60000);
    if (pinTimer.unref) pinTimer.unref();
    admin.post('/pin-login', limitStrict, json, (req, res) => {
      const ip = req.ip || 'unknown';
      const fails = (pinFails.get(ip) || []).filter(t => t > Date.now() - 15 * 60000);
      const staff = roleOf(req) === 'staff';
      staffFails = staffFails.filter(t => t > Date.now() - 3600000);
      if (staff && staffFails.length >= 20) { res.set('Retry-After', '3600'); return res.status(429).json({ error: 'too_many_attempts' }); }
      if (fails.length >= 5) { res.set('Retry-After', '900'); return res.status(429).json({ error: 'too_many_attempts' }); }
      if (privateStore.isEmpty()) return res.status(404).json({ error: 'no_server_admins' });
      const admin = privateStore.verifyLogin(req.body && req.body.login);
      const foreign = !!admin && staff && admin.role !== 'junior';
      if (!admin || foreign) {
        fails.push(Date.now()); pinFails.set(ip, fails);
        if (staff) staffFails.push(Date.now());
        return foreign ? res.status(403).json({ error: 'owner_key_required' }) : res.status(401).json({ error: 'bad_login', left: Math.max(0, 5 - fails.length) });
      }
      if (staff && admin.pinDefault) return res.status(403).json({ error: 'default_pin' });
      res.json({ ok: true, admin, ...(sessions && admin.role === 'junior' && !admin.pinDefault ? { session: sessions.issue(admin.id) } : {}) });
    });
    admin.get('/private', requireAdmin, (req, res) => res.json(privateStore.view()));
    admin.post('/private/migrate', requireAdmin, json, saved('private', req => privateStore.migrate(req.body)));
    admin.post('/private/ops', requireAdmin, json, saved('private', req => privateStore.applyOps(req.body && req.body.ops)));
  }

  if (panel) registerPanelRoutes({ admin, express, wrap, panel, requireAdmin, limitStrict });

  // Картинки сайта: логотип, иконка вкладки, превью ссылки (только папка public/assets, только картинки)
  const ASSETS_DIR = path.join(__dirname, '..', 'public', 'assets');
  app.get('/assets/:file', limitLoose, (req, res) => {
    const f = String(req.params.file || '');
    if (!/^[a-z0-9-]+\.(png|jpe?g|webp|svg|ico)$/i.test(f)) return res.status(404).json({ error: 'not_found' });
    res.set('Cache-Control', 'public, max-age=86400');
    res.sendFile(path.join(ASSETS_DIR, f), err => { if (err && !res.headersSent) res.status(404).json({ error: 'not_found' }); });
  });
  app.get('/favicon.ico', (req, res) => res.redirect(301, '/assets/favicon.png'));

  // Сам сайт
  if (siteHtml) {
    // Страница собирается с актуальным содержимым из центральной базы (пересборка при новой версии или после сохранения)
    const currentPage = () => {
      if (!content) return siteHtml;
      const v = content.version();
      if (v !== page.v) { const st = content.getPublic(); page.html = injectServerState(siteHtml, st); page.meta = st.content; page.v = v; }
      return page.html;
    };
    // Адрес сайта для полных ссылок в превью: PUBLIC_BASE_URL / SITE_URL, иначе адрес, по которому открыли страницу
    const baseFor = req => {
      if (cfg.siteUrl || cfg.publicBaseUrl) return cfg.siteUrl || cfg.publicBaseUrl;
      const host = (req.headers && req.headers.host) || '';
      return /^[a-z0-9.-]+(:\d+)?$/i.test(host) ? (req.protocol || 'https') + '://' + host : '';
    };
    const serveSite = (req, res) => {
      res.set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': SITE_CSP });
      const html = currentPage();
      res.send(injectMeta(html, page.meta || null, baseFor(req)));
    };
    app.get('/', serveSite);
    app.get('/index.html', serveSite);
    // Страница панели. Без верного токена — код 404 и пустая форма для ввода токена: ни разметки, ни кода, ни данных панели
    if (adminBase && adminFiles) app.get(adminBase, adminLimit, (req, res) => {
      const role = roleOf(req);
      res.set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': SITE_CSP, 'X-Robots-Tag': 'noindex, nofollow' });
      if (!role) return res.status(404).send(adminFiles.gate);
      res.set('X-Access-Role', role);
      // не currentPage(): там содержимое для посетителей, а панели нужны и отзывы на проверке
      res.send(buildAdminPage(content ? injectServerState(siteHtml, content.get()) : siteHtml, adminFiles));
    });
  }

  app.use((req, res) => res.status(404).json({ error: 'not_found' }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.code, message: err.message });
    if (err && (err.type === 'entity.too.large' || err.type === 'entity.parse.failed')) return res.status(400).json({ error: 'bad_request' });
    // Демо: в журнал (он хранится на диске Railway) попадает только тип ошибки, без текста и данных запроса
    if (minimalErrorLog) console.error('[error]', (err && (err.code || err.name)) || 'unknown');
    else console.error('[error]', err);
    res.status(500).json({ error: 'server_error' });
  });

  return app;
}

module.exports = { createApp };
