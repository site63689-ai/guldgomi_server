'use strict';
/**
 * Шифрование реквизитов для возврата (номер карты, счёта или телефона покупателя) перед записью в базу.
 * AES-256-GCM; номер заказа входит в подпись, поэтому значение одного заказа нельзя подставить другому.
 *
 * Ключ: переменная SECRETS_KEY (32+ символа) или файл secrets.key рядом с базой — он создаётся сам.
 * Расшифровка пробует все найденные ключи: если SECRETS_KEY задали позже, старые записи по-прежнему читаются.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const { loadEncryptionKey, encrypt, decrypt } = require('./secrets/crypto');

const isSealed = v => typeof v === 'string' && /^v1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]*$/.test(v);

function vaultFrom(keys, source) {
  return {
    source,
    isSealed,
    seal: (text, aad) => encrypt(keys[0], text, aad),
    /** Исходный текст или null, если ни один ключ не подошёл */
    open(blob, aad) {
      for (const k of keys) { try { return decrypt(k, blob, aad); } catch (e) { /* пробуем следующий ключ */ } }
      return null;
    }
  };
}

/** Ключ только в памяти процесса: после перезапуска записи не прочитать. Для тестов и базы в памяти */
const makeMemoryVault = () => vaultFrom([crypto.randomBytes(32)], 'memory');

function makeVault({ secretsKey = '', keyFile, warn = console.warn }) {
  const keys = [], sources = [];
  const use = (source, opts) => {
    try { keys.push(loadEncryptionKey(opts).key); sources.push(source); return true; }
    catch (e) { warn(`⚠️ Шифрование реквизитов, ключ «${source}» не подходит: ${e.message}`); return false; }
  };
  if (String(secretsKey || '').trim()) use('SECRETS_KEY', { secretsKey });
  // Файл читаем, если он уже есть, а создаём только когда другого ключа нет
  if (fs.existsSync(keyFile) || !keys.length) use('файл', { keyFile });
  // Запасной ключ (см. ниже) остался от времени, когда основной был испорчен: им записаны тогдашние номера. Он всегда последний
  if (keys.length && fs.existsSync(keyFile + '.2')) use('запасной файл', { keyFile: keyFile + '.2' });
  // Файл ключа испорчен: его не трогаем (вдруг удастся восстановить), новые записи шифруем другим ключом
  if (!keys.length && !use('запасной файл', { keyFile: keyFile + '.2' })) throw new Error('Не удалось подготовить ключ шифрования');
  return vaultFrom(keys, sources[0]);
}

module.exports = { makeVault, makeMemoryVault, isSealed };
