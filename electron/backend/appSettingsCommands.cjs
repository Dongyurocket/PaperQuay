'use strict';

const path = require('node:path');
const { cleanString } = require('./utils.cjs');
const { comparablePath, isWithinRoot } = require('../shared/pathUtils.cjs');
const {
  canonicalizeExistingAncestor,
  hasUnsafePathSyntax,
  isUncPath,
} = require('./pathPolicy.cjs');
const { assertAuthorizedZoteroDataDir } = require('./zoteroCommands.cjs');
const { migrateLegacyOpenAlexApiKey } = require('./appSettings.cjs');

/**
 * @param {string} fieldName
 * @param {any} requestedDir
 * @param {{ defaultDir?: string; pathPolicy?: any }} [options]
 */
function assertAuthorizedWritableSettingsDir(fieldName, requestedDir, options = {}) {
  const { defaultDir, pathPolicy } = options;
  const raw = cleanString(requestedDir);
  if (!raw) return;
  if (isUncPath(raw) || hasUnsafePathSyntax(raw)) {
    throw new Error(`Unsafe ${fieldName} path: ${raw}`);
  }

  const canonical = canonicalizeExistingAncestor(path.resolve(raw));
  if (pathPolicy?.isProtectedMainFile?.(canonical)) {
    throw new Error(`${fieldName} cannot point to a protected application file: ${raw}`);
  }

  if (defaultDir) {
    const canonicalDefault = canonicalizeExistingAncestor(path.resolve(defaultDir));
    if (isWithinRoot(canonical, canonicalDefault)) {
      return;
    }
  }

  if (pathPolicy) {
    const approvedWrite = typeof pathPolicy.isApprovedPath === 'function'
      ? pathPolicy.isApprovedPath(canonical, 'write')
      : false;
    if (!approvedWrite) {
      throw new Error(`${fieldName} is not allowed without a directory picker: ${raw}`);
    }
  }
}

/**
 * 应用设置 IPC 命令。
 *
 * 所有写入都返回结构化结果：预期内的版本冲突（SETTINGS_CONFLICT）不抛错，
 * 而是带回当前文档，渲染层可以基于最新 revision 重放 patch；只有调用方
 * 传了未知键或未授权路径等越界参数才抛出。
 */
function createAppSettingsCommands(context) {
  const { appPaths, appSettings, pathPolicy, store } = context;

  if (!appSettings) {
    return {};
  }

  function validateSettingsPatchPaths(patch) {
    if (!patch || typeof patch !== 'object') return;
    if (Object.prototype.hasOwnProperty.call(patch, 'mineruCacheDir')) {
      assertAuthorizedWritableSettingsDir('mineruCacheDir', patch.mineruCacheDir, {
        defaultDir: appPaths?.mineruCacheDir,
        pathPolicy,
      });
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'remotePdfDownloadDir')) {
      assertAuthorizedWritableSettingsDir('remotePdfDownloadDir', patch.remotePdfDownloadDir, {
        defaultDir: appPaths?.remotePdfDownloadDir,
        pathPolicy,
      });
    }
  }

  function validateZoteroDataDirUpdate(zoteroLocalDataDir) {
    if (zoteroLocalDataDir === undefined || zoteroLocalDataDir === null) return;
    const nextDir = cleanString(zoteroLocalDataDir);
    if (!nextDir) return;
    let currentDir = '';
    try {
      currentDir = cleanString(appSettings.getPublic()?.zoteroLocalDataDir);
    } catch {
      currentDir = '';
    }
    const isUnchanged = Boolean(
      currentDir &&
      !isUncPath(currentDir) &&
      !hasUnsafePathSyntax(currentDir) &&
      !isUncPath(nextDir) &&
      !hasUnsafePathSyntax(nextDir) &&
      comparablePath(canonicalizeExistingAncestor(path.resolve(currentDir))) ===
        comparablePath(canonicalizeExistingAncestor(path.resolve(nextDir))),
    );
    assertAuthorizedZoteroDataDir(nextDir, {
      appPaths,
      appSettings,
      pathPolicy,
      store,
      allowCurrentConfigured: isUnchanged,
    });
  }

  function mirrorZoteroDir(document) {
    if (!store || !document) return;
    try {
      const currentSettings = store.loadSettings();
      const nextDir = String(document.zoteroLocalDataDir ?? '').trim();
      if (currentSettings.zoteroLocalDataDir === nextDir) return;
      const nextSettings = { ...currentSettings, zoteroLocalDataDir: nextDir };
      delete nextSettings.openAlexApiKey;
      store.saveSettings(nextSettings);
    } catch (error) {
      console.warn('[paperquay] Failed to mirror the Zotero data directory into library settings.', error);
    }
  }

  return {
    app_settings_get() {
      return appSettings.getPublic();
    },

    app_settings_get_secrets() {
      migrateLegacyOpenAlexApiKey({ appSettings, store });
      return appSettings.getSecrets();
    },

    /** @param {{ patch?: Record<string, any>; zoteroLocalDataDir?: string; expectedRevision?: number }} [args] */
    app_settings_patch({ patch, zoteroLocalDataDir, expectedRevision } = {}) {
      // 在写入任何字段前先做路径准入校验，防止部分落盘。
      validateSettingsPatchPaths(patch);
      validateZoteroDataDirUpdate(zoteroLocalDataDir);

      const result = appSettings.patch(patch ?? {}, { expectedRevision, zoteroLocalDataDir });
      if (result.ok && zoteroLocalDataDir !== undefined) mirrorZoteroDir(result);
      return result;
    },

    /** @param {{ patch?: Record<string, any>; expectedRevision?: number }} [args] */
    app_settings_patch_secrets({ patch, expectedRevision } = {}) {
      return appSettings.patchSecrets(patch ?? {}, { expectedRevision });
    },

    /** @param {{ settings?: Record<string, any>; secrets?: Record<string, any>; noteCitationStyle?: string; zoteroLocalDataDir?: string }} [args] */
    app_settings_migrate_legacy({ settings, secrets, noteCitationStyle, zoteroLocalDataDir } = {}) {
      validateSettingsPatchPaths(settings);
      validateZoteroDataDirUpdate(zoteroLocalDataDir);

      const result = appSettings.migrateLegacy({
        settings,
        secrets,
        noteCitationStyle,
        zoteroLocalDataDir,
      });

      if (result.ok) {
        mirrorZoteroDir(result);
        migrateLegacyOpenAlexApiKey({ appSettings, store });
      }

      return result;
    },
  };
}

/**
 * 校验并同步 `library_update_settings` 中的路径与加密密钥字段（CORE-01 / CORE-03）：
 * - `mineruCacheDir`、`remotePdfDownloadDir` 必须位于默认候选目录或已授权写入目录；
 * - `zoteroLocalDataDir` 必须通过 `assertAuthorizedZoteroDataDir` 且禁止落入任何可写根；
 * - 若传入非空 `openAlexApiKey`，写入 `appSettings` 密文区而非 SQLite 明文表。
 *
 * @param {Record<string, any>} settings
 * @param {Record<string, any>} currentSettings
 * @param {{ appPaths?: any; appSettings?: any; pathPolicy?: any; store?: any }} [options]
 */
function sanitizeAndValidateLibrarySettingsInput(settings, currentSettings, options = {}) {
  const { appPaths, appSettings, pathPolicy, store } = options;
  let nextInput = settings;

  if (Object.prototype.hasOwnProperty.call(nextInput, 'mineruCacheDir')) {
    assertAuthorizedWritableSettingsDir('mineruCacheDir', nextInput.mineruCacheDir, {
      defaultDir: appPaths?.mineruCacheDir,
      pathPolicy,
    });
  }
  if (Object.prototype.hasOwnProperty.call(nextInput, 'remotePdfDownloadDir')) {
    assertAuthorizedWritableSettingsDir('remotePdfDownloadDir', nextInput.remotePdfDownloadDir, {
      defaultDir: appPaths?.remotePdfDownloadDir,
      pathPolicy,
    });
  }

  if (Object.prototype.hasOwnProperty.call(nextInput, 'zoteroLocalDataDir')) {
    const nextZoteroDir = cleanString(nextInput.zoteroLocalDataDir);
    let currentZoteroDir = cleanString(currentSettings?.zoteroLocalDataDir);
    if (appSettings) {
      try {
        currentZoteroDir = cleanString(appSettings.getPublic()?.zoteroLocalDataDir) || currentZoteroDir;
      } catch {
        // Fall back to library_settings value if appSettings is corrupt.
      }
    }
    if (nextZoteroDir) {
      const isUnchanged = Boolean(
        currentZoteroDir &&
        !isUncPath(currentZoteroDir) &&
        !hasUnsafePathSyntax(currentZoteroDir) &&
        !isUncPath(nextZoteroDir) &&
        !hasUnsafePathSyntax(nextZoteroDir) &&
        comparablePath(canonicalizeExistingAncestor(path.resolve(currentZoteroDir))) ===
          comparablePath(canonicalizeExistingAncestor(path.resolve(nextZoteroDir))),
      );
      assertAuthorizedZoteroDataDir(nextZoteroDir, {
        appPaths,
        appSettings,
        pathPolicy,
        store,
        allowCurrentConfigured: isUnchanged,
      });
    }
    nextInput = { ...nextInput, zoteroLocalDataDir: nextZoteroDir };
  }

  const incomingOpenAlexApiKey = cleanString(nextInput?.openAlexApiKey);
  if (appSettings && incomingOpenAlexApiKey) {
    appSettings.patchSecrets({ openAlexApiKey: incomingOpenAlexApiKey });
  }

  return nextInput;
}

module.exports = {
  assertAuthorizedWritableSettingsDir,
  createAppSettingsCommands,
  sanitizeAndValidateLibrarySettingsInput,
};
