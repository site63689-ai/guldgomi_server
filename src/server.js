'use strict';
console.log('Guldgomi: запуск...');
const fs = require('node:fs');
const path = require('node:path');
const { makeConfig } = require('./config');
const { openDb } = require('./db');
const { makeTelegram } = require('./telegram');
const { makeBog } = require('./payments/bog');
const { makeTbc } = require('./payments/tbc');
const { makeStripe } = require('./payments/stripe');
const { makePayments } = require('./payments');
const { makeService } = require('./service');
const { seedProductsIfEmpty } = require('./seed');
const { createApp } = require('./app');
const { createAssistantFromConfig, probeAssistantConfig } = require('./assistant');
const { readMode } = require('./mode');
const { makeRuntime } = require('./runtime');
const { injectApiUrl } = require('./site');
const { makeLiveKnowledge, readSupabaseFromHtml } = require('./live-knowledge');
const { setKnowledgeProvider } = require('./assistant');

// Случайная ошибка в одном запросе не должна ронять весь сервер
process.on('unhandledRejection', e => console.error('[unhandledRejection]', e && e.stack || e));
process.on('uncaughtException', e => console.error('[uncaughtException]', e && e.stack || e));

const MODE = readMode();
const bootCfg = makeConfig(process.env);
const db = openDb(bootCfg.dbPath);
seedProductsIfEmpty(db);

// Режим panel: секреты хранятся в базе в зашифрованном виде, мастер-пароль проверяется при каждом обращении к админ-разделам
let panel = null;
if (MODE === 'panel') {
  const path = require('node:path');
  const { loadEncryptionKey } = require('./secrets/crypto');
  const { makeSecretStore } = require('./secrets/store');
  const { makePanelAuth } = require('./secrets/panel-auth');
  const enc = loadEncryptionKey({ secretsKey: process.env.SECRETS_KEY, keyFile: process.env.SECRETS_KEY_FILE || path.join(path.dirname(bootCfg.dbPath), 'secrets.key') });
  const store = makeSecretStore({ db, key: enc.key, keySource: enc.source });
  const auth = makePanelAuth({ store });
  auth.applyResetToken(process.env.RESET_MASTER_PASSWORD);
  panel = { store, auth, env: process.env };
  if (store.locked) console.error('❌ Хранилище секретов заблокировано: ключ шифрования не подходит к сохранённым данным. Верните прежний SECRETS_KEY (или файл secrets.key). Данные не изменены.');
  auth.ensureSetupCode();
}

// Живые данные админки (каталог, цены, описания, наличие, доставка) для ИИ-помощника и проверки наличия при заказе.
// Берутся из той же облачной строки, которую читает витрина. Ключ — публичный ключ витрины из index.html (или SUPABASE_URL/SUPABASE_PUBLISHABLE_KEY).
const SITE_FILE = path.join(__dirname, '..', 'public', 'index.html');
const siteRaw = fs.existsSync(SITE_FILE) ? fs.readFileSync(SITE_FILE, 'utf8') : '';
const liveCfg = bootCfg.live || {};
const fromHtml = readSupabaseFromHtml(siteRaw);
const STATIC_MD_FILE = path.join(__dirname, '..', 'knowledge', 'static_public.md');
const live = liveCfg.disabled ? null : makeLiveKnowledge({
  url: liveCfg.url || fromHtml.url, key: liveCfg.key || fromHtml.key, ttlMs: liveCfg.ttlMs || 15000,
  staticMd: fs.existsSync(STATIC_MD_FILE) ? fs.readFileSync(STATIC_MD_FILE, 'utf8') : ''
});
if (live && live.enabled) setKnowledgeProvider(() => live.getKnowledge());

const runtime = makeRuntime({
  env: process.env, mode: MODE, store: panel && panel.store,
  factories: { makeBog, makeTbc, makeStripe, makePayments, makeTelegram, createAssistantFromConfig, probeAssistantConfig }
});
if (panel) panel.runtime = runtime;
const cfg = runtime.cfg;
const { payments, telegram } = runtime;
const service = makeService({ db, cfg, payments, telegram, live: live && live.enabled ? live : null });
// Сайт лежит в public/index.html. Адрес сервера подставляется в страницу автоматически (PUBLIC_BASE_URL или адрес страницы)
let siteHtml = null;
if (siteRaw) siteHtml = injectApiUrl(siteRaw, cfg.publicBaseUrl);
const app = createApp({ cfg, service, getAssistant: runtime.getAssistant, panel, siteHtml, liveStats: live ? live.stats : null });

const server = app.listen(cfg.port, () => {
  console.log(`Guldgomi server запущен на порту ${cfg.port}`);
  console.log('Сайт на главной странице:', siteHtml ? 'да (public/index.html)' : 'нет — положите index.html в папку public/');
  const assistant = runtime.getAssistant();
  console.log('Режим секретов:', MODE === 'panel' ? 'панель администратора (ключи в зашифрованной базе)' : 'переменные окружения');
  console.log('ИИ-ассистент:', assistant ? `включён (Groq, ${cfg.assistant.model}${cfg.assistant.fallbackModels.length ? ', запасная ' + cfg.assistant.fallbackModels.join(', ') : ''})` : (MODE === 'panel' ? 'выключен — введите ключ Groq в админке (вкладка «Оплата и API»)' : 'выключен (нет GROQ_API_KEY)') + ' — в виджете будут контакты поддержки' + (cfg.assistant.legacyKeyIgnored ? '. Ключи Gemini/Anthropic больше не используются' : ''));
  runtime.start();
  if (MODE === 'panel') {
    const { PANEL_ENV_NAMES } = require('./runtime');
    const left = PANEL_ENV_NAMES.filter(n => process.env[n]);
    if (left.length) console.warn(`⚠️ В Variables найдены ключи, которые в режиме панели игнорируются: ${left.join(', ')}. Перенесите их кнопкой «Импорт из Variables» в админке и удалите из Variables.`);
  }
  // Всё ниже необязательно — это не ошибки
  console.log('Живые данные админки для ИИ-помощника:', live && live.enabled ? 'включены (обновление каждые ' + Math.round((liveCfg.ttlMs || 15000) / 1000) + ' с, без перезапуска)' : 'выключены — помощник использует knowledge_base.md');
  console.log('Доступ сотрудников к уведомлениям (STAFF_TOKEN):', cfg.staffToken ? 'включён' : 'выключен');
  console.log('Онлайн-оплата (видна в корзине, если не выключена в админке):', payments.enabledNames().join(', ') || '— (ключи банков не введены)');
  const off = [];
  if (!payments.enabledNames().length) off.push('онлайн-оплата банками');
  if (!telegram.enabled) off.push('Telegram-уведомления');
  if (MODE === 'panel') { if (!panel.store.hasMaster()) off.push('управление заказами в админке (не задан мастер-пароль: см. код настройки выше)'); }
  else if (cfg.adminTokenTooShort) off.push('управление заказами в админке (ADMIN_TOKEN короче 16 символов)');
  else if (!cfg.adminToken) off.push('управление заказами в админке (не задан ADMIN_TOKEN)');
  console.log('Необязательные функции выключены:', off.join(', ') || '—');
});

// Страховка: если webhook потерялся, раз в несколько минут сверяем неоплаченные заказы с банком
const timer = setInterval(() => service.reconcilePending().catch(e => console.error('[reconcile]', e.message)), cfg.reconcileEveryMs);
timer.unref();

function shutdown() {
  clearInterval(timer);
  server.close(() => { try { db.close(); } catch (e) { /* ignore */ } process.exit(0); });
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
