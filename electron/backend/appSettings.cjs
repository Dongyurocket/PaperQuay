'use strict';

const fs = require('node:fs');
const { writeJsonSync } = require('./utils.cjs');
const {
  assertSettingsRevision,
  buildPublicAppSettings,
  contractError,
  mergeLegacyAppSettings,
  migrateAppSettingsDocument,
  normalizeSecretsPatch,
  normalizeSettingsPatch,
} = require('../../src/shared/appSettingsContract.cjs');
const { decryptSecretValue, encryptSecretValue } = require('./secretStorage.cjs');

/**
 * 主进程唯一的应用设置存储。
 *
 * 文件仍是 `appPaths.configPath`（MCP 与 noteEmbedding 直接读取同一份），
 * 但写入方从渲染层改为这里：
 *   - 文档带 `version` 与单调递增的 `revision`；
 *   - 写入只接受按键 patch，并与调用方读到的 revision 校验；
 *   - secrets 在落盘前用 secretStorage 加密，读取时解密。
 */
function createAppSettingsStore({
  appPaths,
  legacyZoteroDir = () => '',
  now = () => Date.now(),
}) {
  const configPath = appPaths.configPath;

  function readRawDocument() {
    let text;
    try {
      text = fs.readFileSync(configPath, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw contractError('SETTINGS_FILE_CORRUPT', `Failed to read ${configPath}: ${error?.message ?? error}`);
    }

    if (!text.trim()) {
      throw contractError('SETTINGS_FILE_CORRUPT', `Settings file is empty: ${configPath}`);
    }

    try {
      return JSON.parse(text);
    } catch (error) {
      throw contractError('SETTINGS_FILE_CORRUPT', `Settings file is not valid JSON: ${error?.message ?? error}`);
    }
  }

  function serialize(document) {
    const serialized = {
      version: document.version,
      revision: document.revision,
      settings: document.settings,
      zoteroLocalDataDir: document.zoteroLocalDataDir,
      leftSidebarCollapsed: document.leftSidebarCollapsed,
      updatedAt: document.updatedAt,
    };

    if (document.secrets && Object.keys(document.secrets).length > 0) {
      serialized.secretsEncrypted = encryptSecretValue(
        JSON.stringify(document.secrets),
        appPaths,
      );
    } else if (document.secretsEncrypted) {
      serialized.secretsEncrypted = document.secretsEncrypted;
    }

    return serialized;
  }

  let publicCache;

  function persist(document) {
    publicCache = undefined;
    writeJsonSync(configPath, serialize(document));
    return document;
  }

  function decryptSecrets(document) {
    if (document.secrets) return document.secrets;
    if (!document.secretsEncrypted) {
      document.secrets = {};
      return document.secrets;
    }

    const decrypted = decryptSecretValue(document.secretsEncrypted, appPaths);
    const parsed = JSON.parse(decrypted);
    document.secrets =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    return document.secrets;
  }

  function loadDocument() {
    const raw = readRawDocument();
    const document = migrateAppSettingsDocument(raw);

    // 旧版本文件在第一次读取时原地升级；升级失败向上抛错，调用方据此
    // 暂停写入，而不是继续用旧格式覆盖。
    if (raw !== null && document.changed) {
      document.updatedAt = document.updatedAt || now();
      persist(document);
      document.changed = false;
    }

    return document;
  }

  function publicResult(extra = {}) {
    const document = loadDocument();
    return { ok: true, ...buildPublicAppSettings(document), ...extra };
  }

  /** @param {any} patchValue @param {{ expectedRevision?: number; requireRevision?: boolean; zoteroLocalDataDir?: string }} [options] */
  function patch(patchValue, { expectedRevision, zoteroLocalDataDir, requireRevision = false } = {}) {
    const document = loadDocument();

    try {
      assertSettingsRevision(document, expectedRevision, { required: requireRevision });
    } catch (error) {
      if (error?.code === 'SETTINGS_CONFLICT') {
        return {
          ok: false,
          code: error.code,
          message: error.message,
          current: buildPublicAppSettings(document),
        };
      }
      throw error;
    }

    const normalized = normalizeSettingsPatch(patchValue);
    const nextDir = zoteroLocalDataDir === undefined ? document.zoteroLocalDataDir : String(zoteroLocalDataDir ?? '').trim();
    if (nextDir === document.zoteroLocalDataDir && Object.keys(normalized).length === 0) {
      return { ok: true, ...buildPublicAppSettings(document) };
    }

    const next = {
      ...document,
      settings: { ...document.settings, ...normalized },
      zoteroLocalDataDir: nextDir,
      revision: document.revision + 1,
      updatedAt: now(),
    };
    persist(next);
    return { ok: true, ...buildPublicAppSettings(next) };
  }

  /** @param {any} patchValue @param {{ expectedRevision?: number; requireRevision?: boolean }} [options] */
  function patchSecrets(patchValue, { expectedRevision, requireRevision = false } = {}) {
    const document = loadDocument();
    decryptSecrets(document);

    try {
      assertSettingsRevision(document, expectedRevision, { required: requireRevision });
    } catch (error) {
      if (error?.code === 'SETTINGS_CONFLICT') {
        return {
          ok: false,
          code: error.code,
          message: error.message,
          current: buildPublicAppSettings(document),
        };
      }
      throw error;
    }

    const normalized = normalizeSecretsPatch(patchValue);
    if (Object.keys(normalized).length === 0) {
      return { ok: true, ...buildPublicAppSettings(document) };
    }

    const next = {
      ...document,
      secrets: { ...document.secrets, ...normalized },
      revision: document.revision + 1,
      updatedAt: now(),
    };
    persist(next);
    return { ok: true, ...buildPublicAppSettings(next) };
  }

  /** @param {any} value @param {{ expectedRevision?: number; requireRevision?: boolean }} [options] */
  function patchZoteroDir(value, options = {}) {
    return patch({}, { ...options, zoteroLocalDataDir: typeof value === 'string' ? value.trim() : '' });
  }

  function migrateLegacy(legacy = {}) {
    const document = loadDocument();
    let legacyZotero = '';
    try {
      legacyZotero = legacyZoteroDir() || '';
    } catch {
      legacyZotero = '';
    }

    const merged = mergeLegacyAppSettings(document, legacy, { legacyZoteroDir: legacyZotero });
    const needsUpgrade = document.migratedFromVersion !== null;

    if (!merged.changed && !needsUpgrade) {
      return { ok: true, ...buildPublicAppSettings(merged) };
    }

    const next = {
      ...merged,
      revision: merged.revision + 1,
      updatedAt: now(),
    };
    persist(next);
    return { ok: true, ...buildPublicAppSettings(next) };
  }

  return {
    configPath,
    getPublic() {
      const stat = fs.statSync(configPath, { throwIfNoEntry: false });
      const key = stat && [stat.mtimeMs, stat.size, stat.ino, stat.ctimeMs].join('/');
      if (!key || publicCache?.key !== key) {
        publicCache = { key, value: buildPublicAppSettings(loadDocument()) };
      }
      return structuredClone(publicCache.value);
    },
    getSecrets() {
      const document = loadDocument();
      return { ...decryptSecrets(document) };
    },
    migrateLegacy,
    patch,
    patchSecrets,
    patchZoteroDir,
    publicResult,
  };
}

/**
 * 幂等迁移旧版 SQLite `library_settings.openAlexApiKey` 明文密钥到 `appSettings`
 * `enc:v2:` 密文区，并在密文落盘成功后清除 SQLite 明文键。
 *
 * @param {{ appSettings?: any; store?: any }} [options]
 */
function migrateLegacyOpenAlexApiKey(options = {}) {
  const { appSettings, store } = options;
  if (!appSettings || !store) return { migrated: false, cleared: false };
  let librarySettings;
  try {
    librarySettings = typeof store.loadSettings === 'function'
      ? store.loadSettings()
      : store.load?.()?.settings;
  } catch {
    return { migrated: false, cleared: false };
  }
  if (!librarySettings || typeof librarySettings !== 'object') {
    return { migrated: false, cleared: false };
  }

  const hasKey = Object.prototype.hasOwnProperty.call(librarySettings, 'openAlexApiKey');
  const legacyKey = typeof librarySettings.openAlexApiKey === 'string'
    ? librarySettings.openAlexApiKey.trim()
    : '';
  if (!hasKey) {
    return { migrated: false, cleared: false };
  }

  let migrated = false;
  if (legacyKey) {
    let existingSecret = '';
    try {
      const currentSecrets = appSettings.getSecrets();
      existingSecret = typeof currentSecrets?.openAlexApiKey === 'string'
        ? currentSecrets.openAlexApiKey.trim()
        : '';
    } catch (error) {
      // 密钥解密失败时绝不清除 SQLite 原值，避免丢失用户密钥。
      console.warn('[paperquay] Failed to read appSettings secrets during OpenAlex key migration.', error);
      return { migrated: false, cleared: false };
    }

    if (!existingSecret) {
      const patchResult = appSettings.patchSecrets({ openAlexApiKey: legacyKey });
      if (!patchResult?.ok) {
        return { migrated: false, cleared: false };
      }
      migrated = true;
    }
  }

  let cleared = false;
  try {
    if (typeof store.clearPlaintextOpenAlexApiKey === 'function') {
      cleared = Boolean(store.clearPlaintextOpenAlexApiKey());
    } else if (typeof store.saveSettings === 'function') {
      const sanitized = { ...librarySettings };
      delete sanitized.openAlexApiKey;
      store.saveSettings(sanitized);
      cleared = true;
    }
  } catch (error) {
    console.warn('[paperquay] Failed to clear legacy plaintext openAlexApiKey from library_settings.', error);
  }

  return { migrated, cleared };
}

/**
 * 包装 `store`，为 `libraryMetadata.cjs` 透明注入解密后的 `openAlexApiKey`，
 * 保持 `libraryMetadata.cjs` 与 SQLite 明文隔离。
 *
 * @param {{ appSettings?: any; store?: any }} [options]
 */
function createMetadataStoreWithOpenAlexSecret(options = {}) {
  const { appSettings, store } = options;
  if (!store || typeof store !== 'object') return store;

  try {
    migrateLegacyOpenAlexApiKey({ appSettings, store });
  } catch (error) {
    console.warn('[paperquay] Failed to migrate legacy OpenAlex API key.', error);
  }

  const readSecret = () => {
    if (!appSettings || typeof appSettings.getSecrets !== 'function') return '';
    try {
      const value = appSettings.getSecrets()?.openAlexApiKey;
      return typeof value === 'string' ? value.trim() : '';
    } catch {
      return '';
    }
  };

  const wrapped = Object.create(store);
  if (typeof store.loadSettings === 'function') {
    wrapped.loadSettings = () => {
      const base = store.loadSettings();
      const secretKey = readSecret();
      return secretKey ? { ...base, openAlexApiKey: secretKey } : base;
    };
  }
  if (typeof store.load === 'function') {
    wrapped.load = () => {
      const library = store.load();
      const secretKey = readSecret();
      if (!secretKey) return library;
      return {
        ...library,
        settings: { ...(library?.settings ?? {}), openAlexApiKey: secretKey },
      };
    };
  }
  return wrapped;
}

module.exports = {
  createAppSettingsStore,
  createMetadataStoreWithOpenAlexSecret,
  migrateLegacyOpenAlexApiKey,
};
