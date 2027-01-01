'use strict';

/**
 * Batch D4 Non-Secret App Settings & Encrypted Backup domain (4 tools):
 * - `get_app_settings` (RO)
 * - `update_app_settings` (W · Class B)
 * - `estimate_backup` (RO)
 * - `export_backup` (W · Class C)
 *
 * Hard security boundaries:
 * 1. `get_app_settings` & `update_app_settings` NEVER invoke `appSettings.cjs`
 *    (`getSecrets()` / legacy plaintext migration) and strictly enforce
 *    `mcpSecretGuard.readPublicSettingsProjection` & `assertAllowedSettingsPatch`
 *    (blocking all `SECRET_KEYS`, credential-bearing endpoint URLs, `qaModelPresets`,
 *    and sensitive local paths with `SECRET_FIELD_FORBIDDEN`).
 * 2. `export_backup` hardcodes `excludeSecretsForAgent: true` (forked BEFORE
 *    `resolveReaderConfigSecrets()`, stripping all secrets, `SECRET_KEYS`, and
 *    `renderer-local-storage.json`), keeps the encrypted `.pqbackup` container,
 *    NEVER accepts a plaintext `password` parameter (requires `credentialRef` such
 *    as `env:PAPERQUAY_BACKUP_PASSWORD` or CLI-injected `passwordProvider`, else
 *    throws `SECURE_CREDENTIAL_REQUIRED`), restricts output to managed
 *    `<dataDir>/exports/` or preconfigured export directories, enforces atomic
 *    `wx` creation with no overwrite/symlink/hardlink, cleans up owned `.part` on
 *    cancel/failure, and never emits password material in logs, errors, or results.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const {
  APP_SETTINGS_VERSION,
  SECRET_KEYS,
  assertSettingsRevision,
  normalizeSettingsPatch,
} = require('../../../src/shared/appSettingsContract.cjs');
const { createOperationError, createProgressEvent, defineOperation } = require('../../core/operationCatalog.cjs');
const {
  MCP_PUBLIC_SETTINGS_ALLOWLIST,
  assertAllowedSettingsPatch,
  readPublicSettingsProjection,
  sanitizeErrorForExternal,
} = require('../../shared/mcpSecretGuard.cjs');
const { recordExternalWrite } = require('../../backend/externalWriteMarker.cjs');
const { writeJsonSync } = require('../../backend/utils.cjs');
const {
  collectBackupSources,
  estimateBackupSources,
  normalizeOptions: normalizeBackupOptions,
  pathInside,
} = require('../../backend/backupSources.cjs');
const { createManifest } = require('../../backend/backupExport.cjs');
const backupContainer = require('../../backend/backupContainer.cjs');
const { cleanString, getTableColumns, isVersionRequiredWrite } = require('./shared.cjs');

const ALLOW_WHILE_APP_RUNNING_SCHEMA = {
  type: 'boolean',
  description:
    'Allow a checked parallel write while the PaperQuay desktop app is running (default false). Optional when autonomous parallel write mode is enabled.',
  default: false,
};

/** @type {ReadonlySet<string>} */
const PUBLIC_ALLOWLIST_SET = new Set(MCP_PUBLIC_SETTINGS_ALLOWLIST);

const ENV_CREDENTIAL_REF_PATTERN = /^env:([A-Z][A-Z0-9_]{1,127})$/;

/**
 * Validate safe filename inside the managed exports directory.
 * @param {string} rawFileName
 * @returns {string}
 */
function sanitizeBackupFileName(rawFileName) {
  const cleaned = cleanString(rawFileName);
  if (!cleaned) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    return `paperquay-backup-${stamp}-${crypto.randomBytes(3).toString('hex')}.pqbackup`;
  }
  if (
    cleaned.includes('/')
    || cleaned.includes('\\')
    || cleaned.includes('..')
    || cleaned.includes(':')
    // eslint-disable-next-line no-control-regex -- reject invisible control characters in filename
    || /[\u0000-\u001f]/.test(cleaned)
  ) {
    throw createOperationError(
      'INVALID_DESTINATION',
      'Backup fileName must be a plain filename without path separators or traversal segments.',
    );
  }
  const withExt = cleaned.toLowerCase().endsWith('.pqbackup') ? cleaned : `${cleaned}.pqbackup`;
  if (withExt.length > 180) {
    throw createOperationError('INVALID_DESTINATION', 'Backup fileName is too long.');
  }
  return withExt;
}

/**
 * Tool 1 (RO): `get_app_settings`
 * Read public non-sensitive settings, `revision`, and sanitized 3-boolean `secretStatus`
 * directly via `mcpSecretGuard.readPublicSettingsProjection` (never invokes `getSecrets()`).
 *
 * @param {any} service
 * @param {Record<string, any>} [options]
 */
function getAppSettings(service, options = {}) {
  const projection = readPublicSettingsProjection(service.appPaths.configPath, {
    dataDir: service.appPaths.dataDir,
  });

  if (Array.isArray(options.keys) && options.keys.length > 0) {
    /** @type {Record<string, unknown>} */
    const filtered = {};
    for (const rawKey of options.keys) {
      const key = cleanString(rawKey);
      if (!key) continue;
      // Validate requested key against allowlist — blocks secret/endpoint probing!
      assertAllowedSettingsPatch({ [key]: null });
      if (Object.prototype.hasOwnProperty.call(projection.settings, key)) {
        filtered[key] = projection.settings[key];
      }
    }
    return {
      allowlistVersion: projection.allowlistVersion,
      version: projection.version,
      revision: projection.revision,
      updatedAt: projection.updatedAt,
      settings: filtered,
      secretStatus: { ...projection.secretStatus },
    };
  }

  return {
    allowlistVersion: projection.allowlistVersion,
    version: projection.version,
    revision: projection.revision,
    updatedAt: projection.updatedAt,
    settings: { ...projection.settings },
    secretStatus: { ...projection.secretStatus },
  };
}

/**
 * Read raw settings document from disk without invoking `appSettings.cjs` decryption/migration.
 * @param {string} configPath
 * @returns {Record<string, any>}
 */
function readRawConfigForPublicPatch(configPath) {
  let rawText = null;
  try {
    rawText = fs.readFileSync(configPath, 'utf8');
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error)?.code === 'ENOENT') {
      return {
        version: APP_SETTINGS_VERSION,
        revision: 0,
        settings: {},
        zoteroLocalDataDir: '',
        leftSidebarCollapsed: false,
        updatedAt: 0,
      };
    }
    throw createOperationError('SETTINGS_FILE_CORRUPT', 'Failed to read settings document.');
  }

  if (!rawText.trim()) {
    throw createOperationError('SETTINGS_FILE_CORRUPT', 'Settings document is empty.');
  }

  /** @type {any} */
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw createOperationError('SETTINGS_FILE_CORRUPT', 'Settings document is not valid JSON.');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw createOperationError('SETTINGS_FILE_CORRUPT', 'Settings document must be a JSON object.');
  }

  const version = Number.isFinite(Number(parsed.version)) && Number(parsed.version) >= 0
    ? Number(parsed.version)
    : 0;
  if (version > APP_SETTINGS_VERSION) {
    throw createOperationError(
      'SETTINGS_VERSION_UNSUPPORTED',
      `Settings version ${version} is newer than supported version ${APP_SETTINGS_VERSION}.`,
      { version, supportedVersion: APP_SETTINGS_VERSION },
    );
  }

  return parsed;
}

/**
 * Tool 2 (W · Class B): `update_app_settings`
 * Patch allowlisted non-sensitive settings with strict `assertAllowedSettingsPatch`
 * (rejecting all `SECRET_KEYS`, endpoint URLs, and `qaModelPresets` with `SECRET_FIELD_FORBIDDEN`),
 * `expectedRevision` optimistic concurrency check, atomic disk write (preserving
 * `secretsEncrypted` untouched), and `recordExternalWrite(dataDir, 'settings')`.
 *
 * @param {any} service
 * @param {Record<string, any>} [options]
 * @param {{ transport?: string }} [ctx]
 */
function updateAppSettings(service, options = {}, ctx = {}) {
  // Always validate patch first so forbidden secret/endpoint writes fail fast with SECRET_FIELD_FORBIDDEN.
  const validatedPatch = assertAllowedSettingsPatch(options.patch);
  const normalizedPatch = normalizeSettingsPatch(validatedPatch);

  const guard = service?.writeGuard
    ?? (typeof service?.assertWritable === 'function'
      ? service.assertWritable(options.allowWhileAppRunning === true, { writeClass: 'B' })
      : { requireVersion: false, warning: null });

  const configPath = service.appPaths.configPath;
  const rawDoc = readRawConfigForPublicPatch(configPath);
  const currentRevision = Number.isSafeInteger(rawDoc.revision) && Number(rawDoc.revision) >= 0
    ? Number(rawDoc.revision)
    : 0;

  assertSettingsRevision(
    /** @type {any} */ ({
      version: Number(rawDoc.version) || APP_SETTINGS_VERSION,
      revision: currentRevision,
      settings: {},
      secrets: null,
      secretsEncrypted: null,
      zoteroLocalDataDir: '',
      leftSidebarCollapsed: false,
      updatedAt: Number(rawDoc.updatedAt) || 0,
      migratedFromVersion: null,
      changed: false,
    }),
    options.expectedRevision,
    { required: isVersionRequiredWrite(guard) },
  );

  const changedKeys = Object.keys(normalizedPatch);
  if (changedKeys.length === 0) {
    const projection = readPublicSettingsProjection(configPath, {
      dataDir: service.appPaths.dataDir,
    });
    return {
      ok: true,
      changedKeys: [],
      ...projection,
      ...(guard?.warning ? { warning: guard.warning } : {}),
    };
  }

  const existingSettings = rawDoc.settings && typeof rawDoc.settings === 'object' && !Array.isArray(rawDoc.settings)
    ? { ...rawDoc.settings }
    : {};
  const nextSettings = {
    ...existingSettings,
    ...normalizedPatch,
  };
  for (const secretKey of SECRET_KEYS) {
    delete nextSettings[secretKey];
  }

  const nextRevision = currentRevision + 1;
  const nowMs = Date.now();
  /** @type {Record<string, any>} */
  const nextDoc = {
    ...rawDoc,
    version: Math.max(Number(rawDoc.version) || 0, APP_SETTINGS_VERSION),
    revision: nextRevision,
    settings: nextSettings,
    updatedAt: nowMs,
  };

  writeJsonSync(configPath, nextDoc);

  try {
    recordExternalWrite(service.appPaths.dataDir, 'settings', {
      source: ctx?.transport === 'cli' ? 'cli' : 'mcp',
    });
  } catch (error) {
    console.warn('[PaperQuay MCP] Failed to record external settings write:', error);
  }
  service.recordMutation?.();

  const updatedProjection = readPublicSettingsProjection(configPath, {
    dataDir: service.appPaths.dataDir,
  });

  return {
    ok: true,
    changedKeys,
    allowlistVersion: updatedProjection.allowlistVersion,
    version: updatedProjection.version,
    revision: updatedProjection.revision,
    updatedAt: updatedProjection.updatedAt,
    settings: updatedProjection.settings,
    secretStatus: updatedProjection.secretStatus,
    ...(guard?.warning ? { warning: guard.warning } : {}),
  };
}

/**
 * Build a strictly read-only library snapshot for `estimate_backup` without opening writable SQLite.
 * @param {any} service
 */
function buildReadOnlyBackupContext(service) {
  const dataDir = service.appPaths.dataDir;
  const appPaths = {
    ...service.appPaths,
    mineruCacheDir: path.join(dataDir, '.mineru-cache'),
    remotePdfDownloadDir: path.join(dataDir, '.remote-pdfs'),
  };

  /** @returns {Record<string, any>} */
  function loadLibraryReadOnly() {
    const db = service.getLibraryDb();
    if (!db) {
      return { settings: { storageDir: path.join(dataDir, 'paperquay-data') }, papers: [] };
    }
    try {
      /** @type {Record<string, any>} */
      const settings = { storageDir: path.join(dataDir, 'paperquay-data') };
      const settingsCols = getTableColumns(db, 'library_settings');
      if (settingsCols.size > 0) {
        const valCol = settingsCols.has('value_json') ? 'value_json' : 'value';
        const rows = db.prepare(`SELECT key, ${valCol} AS rawVal FROM library_settings`).all();
        for (const row of rows) {
          try {
            settings[row.key] = JSON.parse(row.rawVal);
          } catch {
            settings[row.key] = row.rawVal;
          }
        }
      }
      const papers = [];
      if (getTableColumns(db, 'papers').size > 0) {
        const paperRows = db.prepare('SELECT id FROM papers').all();
        /** @type {Map<string, any[]>} */
        const attMap = new Map();
        if (getTableColumns(db, 'attachments').size > 0) {
          const attRows = db.prepare(
            'SELECT id, paper_id AS paperId, kind, stored_path AS storedPath, original_path AS originalPath, file_name AS fileName, content_hash AS contentHash, missing FROM attachments',
          ).all();
          for (const att of attRows) {
            const list = attMap.get(att.paperId) ?? [];
            list.push(att);
            attMap.set(att.paperId, list);
          }
        }
        for (const p of paperRows) {
          papers.push({ id: p.id, attachments: attMap.get(p.id) ?? [] });
        }
      }
      return { settings, papers };
    } finally {
      db.close();
    }
  }

  return {
    appPaths,
    store: {
      load: loadLibraryReadOnly,
      loadSettings: () => loadLibraryReadOnly().settings,
    },
    ragStore: {
      available: Boolean(appPaths.ragDatabasePath && fs.existsSync(appPaths.ragDatabasePath)),
      snapshotTo: () => {},
    },
  };
}

/**
 * Tool 3 (RO): `estimate_backup`
 * Estimate library, notes, RAG, derived cache, and attachment backup sizes (strictly read-only).
 *
 * @param {any} service
 * @param {Record<string, any>} [options]
 * @param {{ signal?: AbortSignal }} [ctx]
 */
async function estimateBackup(service, options = {}, ctx = {}) {
  const backupContext = buildReadOnlyBackupContext(service);
  const estimate = await estimateBackupSources(backupContext, {
    rendererState: {},
    signal: ctx?.signal ?? options.signal,
    options: {
      preset: options.preset,
      includeRag: options.includeRag,
      includeMineruText: options.includeMineruText,
      includeMineruImages: options.includeMineruImages,
      includeDerived: options.includeDerived,
      includeVault: options.includeVault,
      includePdfs: options.includePdfs,
      includeRendererState: false,
      excludeSecretsForAgent: true,
    },
  });

  return {
    entries: estimate.entries,
    totalBytes: estimate.totalBytes,
    breakdown: estimate.breakdown,
    counts: estimate.counts,
    warnings: estimate.warnings,
    warningsTruncated: estimate.warningsTruncated,
    options: {
      ...estimate.options,
      excludeSecretsForAgent: true,
      includeRendererState: false,
    },
  };
}

/**
 * Resolve backup encryption password strictly through a controlled credential channel:
 * - Explicitly forbids plaintext `password` parameter in input (`SECURE_CREDENTIAL_REQUIRED`);
 * - Supports CLI/host-injected `passwordProvider` (e.g. `--password-stdin` or OS credential vault);
 * - Supports opaque `credentialRef` (`env:<VAR_NAME>` or custom resolver via `service.resolveCredentialRef`).
 * Never returns or logs the resolved password outside the local scope.
 *
 * @param {any} service
 * @param {Record<string, any>} options
 * @param {Record<string, any>} ctx
 * @returns {Promise<{ password: string; credentialSource: string }>}
 */
async function resolveControlledBackupPassword(service, options, ctx) {
  if (Object.prototype.hasOwnProperty.call(options || {}, 'password') && options.password !== undefined) {
    throw createOperationError(
      'SECURE_CREDENTIAL_REQUIRED',
      'Plaintext password arguments are forbidden for export_backup. Use credentialRef (e.g. "env:PAPERQUAY_BACKUP_PASSWORD") or run "pq backup export --password-stdin".',
    );
  }

  const passwordProvider = typeof ctx?.passwordProvider === 'function'
    ? ctx.passwordProvider
    : (typeof service?.passwordProvider === 'function' ? service.passwordProvider : null);
  const credentialRef = cleanString(options?.credentialRef);

  if (credentialRef) {
    const envMatch = ENV_CREDENTIAL_REF_PATTERN.exec(credentialRef);
    if (envMatch) {
      const envName = envMatch[1];
      const envVal = process.env[envName];
      if (typeof envVal !== 'string' || !envVal.trim()) {
        throw createOperationError(
          'SECURE_CREDENTIAL_REQUIRED',
          `Referenced environment credential "${envName}" is not set or empty. Set ${envName} or use "pq backup export --password-stdin".`,
        );
      }
      return { password: envVal, credentialSource: 'env-ref' };
    }

    if (typeof service?.resolveCredentialRef === 'function') {
      const resolved = await Promise.resolve(service.resolveCredentialRef(credentialRef));
      if (typeof resolved === 'string' && resolved.trim().length > 0) {
        return { password: resolved, credentialSource: 'credential-ref' };
      }
    }

    if (passwordProvider) {
      const resolved = await Promise.resolve(passwordProvider({ credentialRef }));
      if (typeof resolved === 'string' && resolved.trim().length > 0) {
        return { password: resolved, credentialSource: 'password-provider' };
      }
    }

    throw createOperationError(
      'SECURE_CREDENTIAL_REQUIRED',
      'Unsupported or unresolved credentialRef. Provide a configured credential reference (e.g. "env:PAPERQUAY_BACKUP_PASSWORD") or run "pq backup export --password-stdin".',
    );
  }

  if (passwordProvider) {
    const resolved = await Promise.resolve(passwordProvider({ credentialRef: null }));
    if (typeof resolved === 'string' && resolved.trim().length > 0) {
      return { password: resolved, credentialSource: 'password-provider' };
    }
  }

  throw createOperationError(
    'SECURE_CREDENTIAL_REQUIRED',
    'export_backup requires an encrypted .pqbackup credential via credentialRef (e.g. "env:PAPERQUAY_BACKUP_PASSWORD") or CLI --password-stdin; unencrypted archives are never allowed.',
  );
}

/**
 * Resolve & verify the allowed backup export directory and destination `.pqbackup` path.
 * - Defaults to managed `<dataDir>/exports/` or preconfigured `service.backupExportDir` / `PAPERQUAY_BACKUP_EXPORT_DIR`.
 * - Rejects paths outside allowed export roots, symlinks, junctions, hardlinks, and existing destinations.
 *
 * @param {any} service
 * @param {Record<string, any>} options
 * @returns {Promise<{ exportRoot: string; destinationPath: string }>}
 */
async function resolveAndVerifyExportDestination(service, options) {
  const dataDir = path.resolve(service.appPaths.dataDir);
  const managedExportsDir = path.join(dataDir, 'exports');
  const configuredRoot = cleanString(service?.backupExportDir)
    || cleanString(process.env.PAPERQUAY_BACKUP_EXPORT_DIR);
  const allowedRoots = [managedExportsDir];
  if (configuredRoot) {
    allowedRoots.push(path.resolve(configuredRoot));
  }

  const defaultRoot = configuredRoot ? path.resolve(configuredRoot) : managedExportsDir;
  let targetPath;
  if (cleanString(options?.destinationPath)) {
    const rawDest = cleanString(options.destinationPath);
    if (!path.isAbsolute(rawDest)) {
      throw createOperationError('INVALID_DESTINATION', 'destinationPath must be an absolute path inside the allowed export directory.');
    }
    targetPath = path.resolve(rawDest);
  } else {
    const safeName = sanitizeBackupFileName(options?.fileName || '');
    targetPath = path.join(defaultRoot, safeName);
  }

  if (path.extname(targetPath).toLowerCase() !== '.pqbackup') {
    throw createOperationError('INVALID_DESTINATION', 'Backup output file must end with .pqbackup.');
  }

  // Find which allowed root contains targetPath (lexical check first).
  const matchedRoot = allowedRoots.find((root) => pathInside(root, targetPath));
  if (!matchedRoot) {
    throw createOperationError(
      'INVALID_DESTINATION',
      'Backup output must reside inside the managed <dataDir>/exports/ directory or preconfigured export directory.',
    );
  }

  // Ensure the matched root exists and is NOT a symbolic link.
  await fsp.mkdir(matchedRoot, { recursive: true, mode: 0o700 });
  const rootLstat = await fsp.lstat(matchedRoot);
  if (!rootLstat.isDirectory() || rootLstat.isSymbolicLink()) {
    throw createOperationError('UNSAFE_DESTINATION', 'Export root directory must be a real directory (not a symlink).');
  }
  const realRoot = await fsp.realpath(matchedRoot);

  // Walk every subdirectory segment between matchedRoot and targetPath: forbid symlinks and path escape.
  const relFromRoot = path.relative(matchedRoot, targetPath);
  if (!relFromRoot || relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
    throw createOperationError('UNSAFE_DESTINATION', 'Backup destination escapes the allowed export directory.');
  }
  const segments = relFromRoot.split(path.sep);
  let currentDir = realRoot;
  for (const segment of segments.slice(0, -1)) {
    if (!segment || segment === '.' || segment === '..') {
      throw createOperationError('UNSAFE_DESTINATION', 'Invalid subdirectory segment in backup destination.');
    }
    const nextDir = path.join(currentDir, segment);
    try {
      await fsp.mkdir(nextDir, { mode: 0o700 });
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error)?.code !== 'EEXIST') throw error;
    }
    const dirLstat = await fsp.lstat(nextDir);
    if (!dirLstat.isDirectory() || dirLstat.isSymbolicLink()) {
      throw createOperationError('UNSAFE_DESTINATION', 'Export subdirectory must not be a symbolic link.');
    }
    const realNext = await fsp.realpath(nextDir);
    if (!pathInside(realRoot, realNext)) {
      throw createOperationError('UNSAFE_DESTINATION', 'Export subdirectory escapes the allowed export root.');
    }
    currentDir = realNext;
  }

  const finalDestination = path.join(currentDir, segments[segments.length - 1]);
  if (!pathInside(realRoot, finalDestination)) {
    throw createOperationError('UNSAFE_DESTINATION', 'Resolved backup destination escapes the allowed export root.');
  }

  // Target must NOT exist (forbid overwrite, symlink, or hardlink pre-placement).
  try {
    await fsp.lstat(finalDestination);
    throw createOperationError('BACKUP_DESTINATION_EXISTS', 'A file already exists at the backup destination; overwrite is forbidden.');
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error)?.code !== 'ENOENT') {
      throw error;
    }
  }

  return { exportRoot: realRoot, destinationPath: finalDestination };
}

/**
 * Defense-in-depth scrub of the collected `config/paperquay.config.json` entry
 * to guarantee zero `SECRET_KEYS`, empty `secrets`, no `secretsEncrypted`, and no
 * `renderer/local-storage.json` inside the exported archive.
 *
 * @param {Array<Record<string, any>>} entries
 */
function enforceAgentSecretFreeBackupEntries(entries) {
  const filtered = [];
  for (const entry of entries) {
    if (entry.kind === 'renderer-local-storage' || entry.packagePath === 'renderer/local-storage.json') {
      continue;
    }
    if (entry.kind === 'config' && entry.packagePath === 'config/paperquay.config.json' && Buffer.isBuffer(entry.data)) {
      const parsed = JSON.parse(entry.data.toString('utf8'));
      const cleanSettings = parsed.settings && typeof parsed.settings === 'object' ? { ...parsed.settings } : {};
      for (const secretKey of SECRET_KEYS) {
        delete cleanSettings[secretKey];
        delete parsed[secretKey];
      }
      parsed.settings = cleanSettings;
      parsed.secrets = {};
      delete parsed.secretsEncrypted;
      const sanitizedBytes = Buffer.from(JSON.stringify(parsed, null, 2), 'utf8');
      filtered.push({
        ...entry,
        data: sanitizedBytes,
        size: sanitizedBytes.length,
      });
      continue;
    }
    filtered.push(entry);
  }
  return filtered;
}

/**
 * Tool 4 (W · Class C): `export_backup`
 * Create an encrypted `.pqbackup` archive with `excludeSecretsForAgent: true` hardcoded,
 * controlled credential resolution (no plaintext `password` arg), restricted managed export
 * directory, atomic `wx` creation without overwrite/symlinks/hardlinks, cancellation, and
 * owned `.part` cleanup.
 *
 * @param {any} service
 * @param {Record<string, any>} [options]
 * @param {{ signal?: AbortSignal; onProgress?: Function; passwordProvider?: Function; transport?: string }} [ctx]
 */
async function exportBackup(service, options = {}, ctx = {}) {
  // Check credential contract first so missing/plaintext credentials always report SECURE_CREDENTIAL_REQUIRED.
  const { password, credentialSource } = await resolveControlledBackupPassword(service, options, ctx);

  if (!service?.writeGuard && typeof service?.assertWritable === 'function') {
    service.assertWritable(options.allowWhileAppRunning === true, { writeClass: 'C' });
  }

  const signal = ctx?.signal ?? options.signal;
  /** @param {Record<string, unknown>} payload */
  const emitProgress = (payload) => {
    if (typeof ctx?.onProgress !== 'function') return;
    try {
      ctx.onProgress(createProgressEvent('progress', payload));
    } catch {}
  };
  if (signal?.aborted) {
    throw createOperationError('CANCELLED', 'Backup export was cancelled before starting.');
  }

  const { destinationPath } = await resolveAndVerifyExportDestination(service, options);
  const taskId = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  const stagingDir = path.join(service.appPaths.dataDir, '.backup-staging', taskId);
  const partialPath = `${destinationPath}.partial`;
  const ownerPartPath = `${destinationPath}.part.owner.json`;

  // Atomically reserve ownership markers using `wx` to prevent concurrent collision or symlink swap.
  let ownerReserved = false;
  let packageCreated = false;
  const startedAt = Date.now();

  try {
    // Reject pre-existing partial / symlink / hardlink at partialPath.
    try {
      await fsp.lstat(partialPath);
      throw createOperationError('BACKUP_BUSY', 'An interrupted or concurrent backup partial file already exists for this destination.');
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error)?.code !== 'ENOENT') throw error;
    }

    const ownerHandle = await fsp.open(ownerPartPath, 'wx', 0o600);
    ownerReserved = true;
    try {
      const ownerStat = await ownerHandle.stat();
      if (ownerStat.nlink > 1) {
        throw createOperationError('UNSAFE_DESTINATION', 'Backup temporary marker must not be hardlinked.');
      }
      await ownerHandle.writeFile(JSON.stringify({ pid: process.pid, taskId, startedAt, partialPath }), 'utf8');
      await ownerHandle.sync();
    } finally {
      await ownerHandle.close();
    }

    const normalizedOpts = normalizeBackupOptions({
      preset: options.preset,
      includeRag: options.includeRag,
      includeMineruText: options.includeMineruText,
      includeMineruImages: options.includeMineruImages,
      includeDerived: options.includeDerived,
      includeVault: options.includeVault,
      includePdfs: options.includePdfs,
      compressionLevel: options.compressionLevel,
      verifyAfterExport: options.verifyAfterExport !== false,
      // Hardcoded agent red line — cannot be overridden.
      excludeSecretsForAgent: true,
      includeRendererState: false,
    });

    const appPaths = {
      ...service.appPaths,
      mineruCacheDir: path.join(service.appPaths.dataDir, '.mineru-cache'),
      remotePdfDownloadDir: path.join(service.appPaths.dataDir, '.remote-pdfs'),
    };
    const libraryStore = service.getLibraryStore();
    const backupContext = {
      appPaths,
      store: libraryStore,
      ragStore: {
        available: Boolean(appPaths.ragDatabasePath && fs.existsSync(appPaths.ragDatabasePath)),
        snapshotTo: () => {},
      },
      // Defense-in-depth: fail closed if resolveReaderConfigSecrets were ever unexpectedly invoked.
      resolveReaderConfigSecrets: () => {
        throw createOperationError('SECRET_FIELD_FORBIDDEN', 'Agent backup must never resolve reader config secrets.');
      },
    };

    emitProgress({
      stage: 'collect',
      phase: 'collect',
      status: 'running',
      completed: 0,
      total: 1,
    });

    const collected = await collectBackupSources(backupContext, {
      stagingDir,
      rendererState: {},
      options: normalizedOpts,
      signal,
      startedAt,
      snapshots: true,
    });

    const safeEntries = enforceAgentSecretFreeBackupEntries(collected.entries);
    const safeSources = { ...collected, entries: safeEntries };
    const manifest = createManifest(backupContext, safeSources);

    emitProgress({
      stage: 'collect',
      phase: 'collect',
      status: 'completed',
      completed: safeEntries.length,
      total: safeEntries.length,
      totalEntries: safeEntries.length,
    });

    if (signal?.aborted) {
      throw createOperationError('CANCELLED', 'Backup export was cancelled.');
    }

    const flags = (safeSources.flags.includesRag ? 1 : 0)
      | (safeSources.flags.includesDerived ? 2 : 0)
      | (safeSources.flags.includesVault ? 4 : 0);

    const writer = service?.backupContainer || backupContainer;
    const written = await writer.writeBackupPackage({
      outputPath: destinationPath,
      password,
      manifest,
      entries: safeEntries,
      flags,
      compressionLevel: normalizedOpts.compressionLevel,
      overwrite: false,
      signal,
      onProgress: typeof ctx?.onProgress === 'function'
        ? (/** @type {Record<string, unknown>} */ ev) => emitProgress({
            ...(ev && typeof ev === 'object' ? ev : {}),
            stage: 'write',
          })
        : undefined,
    });
    packageCreated = true;

    // Verify published file is a regular file with nlink === 1 (not symlink/hardlink).
    const finalStat = await fsp.lstat(destinationPath);
    if (!finalStat.isFile() || finalStat.isSymbolicLink() || finalStat.nlink > 1) {
      throw createOperationError('UNSAFE_DESTINATION', 'Exported backup file failed symlink/hardlink integrity verification.');
    }

    if (normalizedOpts.verifyAfterExport) {
      if (signal?.aborted) {
        throw createOperationError('CANCELLED', 'Backup export was cancelled.');
      }
      emitProgress({
        stage: 'verify',
        phase: 'verify',
        status: 'running',
        completed: 0,
        total: safeEntries.length,
      });
      const verified = await writer.verifyBackupPackage({
        packagePath: destinationPath,
        password,
        signal,
        onProgress: typeof ctx?.onProgress === 'function'
          ? (/** @type {Record<string, unknown>} */ ev) => emitProgress({
              ...(ev && typeof ev === 'object' ? ev : {}),
              stage: 'verify',
            })
          : undefined,
      });
      if (verified?.ok === false) {
        throw createOperationError('SELF_VERIFY_FAILED', 'Encrypted backup self-verification failed.');
      }
      emitProgress({
        stage: 'verify',
        phase: 'verify',
        status: 'completed',
        completed: safeEntries.length,
        total: safeEntries.length,
        verified: true,
      });
    }

    const durationMs = Date.now() - startedAt;
    return {
      ok: true,
      encrypted: true,
      secretsExcluded: true,
      credentialSource,
      packagePath: destinationPath,
      fileName: path.basename(destinationPath),
      bytes: Number(written?.bytes) || finalStat.size,
      entries: safeEntries.length,
      durationMs,
      verified: normalizedOpts.verifyAfterExport,
      counts: safeSources.counts,
      warnings: safeSources.warnings,
    };
  } catch (error) {
    if (packageCreated) {
      await fsp.rm(destinationPath, { force: true }).catch(() => {});
    }
    if (ownerReserved) {
      await fsp.rm(partialPath, { force: true }).catch(() => {});
    }
    if (signal?.aborted) {
      throw createOperationError('CANCELLED', 'Backup export was cancelled.');
    }
    const sanitized = sanitizeErrorForExternal(error);
    // Double-ensure resolved password can never leak in error message.
    const safeMessage = password && sanitized.message.includes(password)
      ? sanitized.message.split(password).join('[REDACTED]')
      : sanitized.message;
    throw createOperationError(sanitized.code || 'BACKUP_EXPORT_FAILED', safeMessage);
  } finally {
    await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    if (ownerReserved) {
      await fsp.rm(ownerPartPath, { force: true }).catch(() => {});
    }
  }
}

const GET_APP_SETTINGS_SCHEMA = {
  type: 'object',
  properties: {
    keys: {
      type: 'array',
      items: { type: 'string' },
      description: 'Optional allowlisted setting keys to retrieve. Requesting secret or endpoint keys is rejected with SECRET_FIELD_FORBIDDEN.',
    },
  },
};

const UPDATE_APP_SETTINGS_SCHEMA = {
  type: 'object',
  required: ['patch'],
  properties: {
    patch: {
      type: 'object',
      description:
        'Non-sensitive allowlisted settings key/value pairs to update. All SECRET_KEYS, credential-bearing endpoint URLs (*BaseUrl/*ApiUrl/*Endpoint), qaModelPresets, and sensitive local paths are rejected with SECRET_FIELD_FORBIDDEN.',
    },
    expectedRevision: {
      type: 'integer',
      minimum: 0,
      description: 'Optimistic lock revision read from get_app_settings (rejects stale updates with SETTINGS_CONFLICT).',
    },
    allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA,
  },
};

const ESTIMATE_BACKUP_SCHEMA = {
  type: 'object',
  properties: {
    preset: {
      type: 'string',
      enum: ['migration', 'daily', 'custom'],
      default: 'migration',
      description: 'Backup scope preset (default "migration").',
    },
    includeRag: { type: 'boolean', description: 'Include rag.sqlite vector/FTS database.' },
    includeMineruText: { type: 'boolean', description: 'Include MinerU JSON/Markdown text caches.' },
    includeMineruImages: { type: 'boolean', description: 'Include MinerU extracted page/figure images.' },
    includeDerived: { type: 'boolean', description: 'Include derived caches.' },
    includeVault: { type: 'boolean', default: true, description: 'Include configured notes vault files.' },
    includePdfs: { type: 'boolean', default: true, description: 'Include stored PDF attachments.' },
  },
};

const EXPORT_BACKUP_SCHEMA = {
  type: 'object',
  properties: {
    credentialRef: {
      type: 'string',
      description:
        'Opaque encryption credential reference (e.g. "env:PAPERQUAY_BACKUP_PASSWORD"). Plaintext password arguments are forbidden; missing credentials return SECURE_CREDENTIAL_REQUIRED.',
    },
    fileName: {
      type: 'string',
      description: 'Optional .pqbackup filename created inside the managed <dataDir>/exports/ directory (never overwrites existing files).',
    },
    destinationPath: {
      type: 'string',
      description: 'Optional absolute destination path strictly within <dataDir>/exports/ or a preconfigured export directory.',
    },
    preset: {
      type: 'string',
      enum: ['migration', 'daily', 'custom'],
      default: 'migration',
      description: 'Backup scope preset (default "migration").',
    },
    includeRag: { type: 'boolean', description: 'Include rag.sqlite snapshot.' },
    includeMineruText: { type: 'boolean', description: 'Include MinerU text caches.' },
    includeMineruImages: { type: 'boolean', description: 'Include MinerU image assets.' },
    includeDerived: { type: 'boolean', description: 'Include derived caches.' },
    includeVault: { type: 'boolean', default: true, description: 'Include configured notes vault.' },
    includePdfs: { type: 'boolean', default: true, description: 'Include stored PDF attachments.' },
    compressionLevel: {
      type: 'string',
      enum: ['fast', 'standard', 'none'],
      default: 'standard',
      description: 'Archive compression level.',
    },
    verifyAfterExport: {
      type: 'boolean',
      default: true,
      description: 'Run encrypted container integrity self-verification after writing (default true).',
    },
    allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA,
  },
};

const SETTINGS_AND_BACKUP_OPERATION_DEFINITIONS = Object.freeze([
  defineOperation({
    operationId: 'settings.get',
    domain: 'settingsAndBackup',
    readOnly: true,
    writeClass: 'read',
    inputSchema: GET_APP_SETTINGS_SCHEMA,
    mcpMeta: {
      name: 'get_app_settings',
      description:
        'Read allowlisted non-sensitive PaperQuay settings, revision, and sanitized 3-boolean secretStatus (configured, supported, migrationRequired) via standalone public projection. Never reads or decrypts secrets.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      profiles: ['full'],
    },
    cliMeta: {
      path: ['settings', 'get'],
      summary: 'Read non-sensitive PaperQuay application settings and revision',
      supportsJsonl: false,
    },
    handler: (ctx, input) => getAppSettings(ctx.service, /** @type {Record<string, any>} */ (input || {})),
  }),
  defineOperation({
    operationId: 'settings.set',
    domain: 'settingsAndBackup',
    readOnly: false,
    writeClass: 'B',
    inputSchema: UPDATE_APP_SETTINGS_SCHEMA,
    mcpMeta: {
      name: 'update_app_settings',
      description:
        'Patch allowlisted non-sensitive PaperQuay settings with expectedRevision optimistic locking and external settings notification. Strictly rejects all SECRET_KEYS, credential-bearing endpoint URLs, qaModelPresets, and sensitive paths with SECRET_FIELD_FORBIDDEN.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      profiles: ['full'],
    },
    cliMeta: {
      path: ['settings', 'set'],
      summary: 'Update allowlisted non-sensitive PaperQuay settings',
      supportsJsonl: false,
    },
    handler: (ctx, input) => updateAppSettings(ctx.service, /** @type {Record<string, any>} */ (input || {}), ctx),
  }),
  defineOperation({
    operationId: 'backup.estimate',
    domain: 'settingsAndBackup',
    readOnly: true,
    writeClass: 'read',
    inputSchema: ESTIMATE_BACKUP_SCHEMA,
    mcpMeta: {
      name: 'estimate_backup',
      description:
        'Read-only size and entry count estimate for creating a secret-free encrypted PaperQuay backup archive.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      profiles: ['full'],
    },
    cliMeta: {
      path: ['backup', 'estimate'],
      summary: 'Estimate backup entry counts and archive size',
      supportsJsonl: false,
    },
    handler: (ctx, input) => estimateBackup(ctx.service, /** @type {Record<string, any>} */ (input || {}), ctx),
  }),
  defineOperation({
    operationId: 'backup.export',
    domain: 'settingsAndBackup',
    readOnly: false,
    writeClass: 'C',
    inputSchema: EXPORT_BACKUP_SCHEMA,
    mcpMeta: {
      name: 'export_backup',
      description:
        'Create a secret-free (excludeSecretsForAgent: true, stripping all secrets and renderer-local-storage.json) encrypted .pqbackup archive in the managed <dataDir>/exports/ directory. Requires a controlled credentialRef (e.g. env:PAPERQUAY_BACKUP_PASSWORD) or CLI --password-stdin; rejects plaintext password args and never downgrades to an unencrypted archive.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      profiles: ['full'],
    },
    cliMeta: {
      path: ['backup', 'export'],
      summary: 'Export a secret-free encrypted .pqbackup archive',
      supportsJsonl: true,
    },
    handler: (ctx, input) => exportBackup(ctx.service, /** @type {Record<string, any>} */ (input || {}), ctx),
  }),
]);

const SETTINGS_AND_BACKUP_TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'get_app_settings',
    domain: 'settingsAndBackup',
    method: 'getAppSettings',
    writeClass: 'read',
    annotations: SETTINGS_AND_BACKUP_OPERATION_DEFINITIONS[0].mcpMeta.annotations,
    description: SETTINGS_AND_BACKUP_OPERATION_DEFINITIONS[0].mcpMeta.description,
    inputSchema: GET_APP_SETTINGS_SCHEMA,
  },
  {
    name: 'update_app_settings',
    domain: 'settingsAndBackup',
    method: 'updateAppSettings',
    writeClass: 'B',
    conditional: true,
    annotations: SETTINGS_AND_BACKUP_OPERATION_DEFINITIONS[1].mcpMeta.annotations,
    description: SETTINGS_AND_BACKUP_OPERATION_DEFINITIONS[1].mcpMeta.description,
    inputSchema: UPDATE_APP_SETTINGS_SCHEMA,
  },
  {
    name: 'estimate_backup',
    domain: 'settingsAndBackup',
    method: 'estimateBackup',
    writeClass: 'read',
    annotations: SETTINGS_AND_BACKUP_OPERATION_DEFINITIONS[2].mcpMeta.annotations,
    description: SETTINGS_AND_BACKUP_OPERATION_DEFINITIONS[2].mcpMeta.description,
    inputSchema: ESTIMATE_BACKUP_SCHEMA,
  },
  {
    name: 'export_backup',
    domain: 'settingsAndBackup',
    method: 'exportBackup',
    writeClass: 'C',
    conditional: true,
    annotations: SETTINGS_AND_BACKUP_OPERATION_DEFINITIONS[3].mcpMeta.annotations,
    description: SETTINGS_AND_BACKUP_OPERATION_DEFINITIONS[3].mcpMeta.description,
    inputSchema: EXPORT_BACKUP_SCHEMA,
  },
]);

module.exports = {
  ESTIMATE_BACKUP_SCHEMA,
  EXPORT_BACKUP_SCHEMA,
  GET_APP_SETTINGS_SCHEMA,
  PUBLIC_ALLOWLIST_SET,
  SETTINGS_AND_BACKUP_OPERATION_DEFINITIONS,
  SETTINGS_AND_BACKUP_TOOL_DEFINITIONS,
  UPDATE_APP_SETTINGS_SCHEMA,
  estimateBackup,
  exportBackup,
  getAppSettings,
  updateAppSettings,
};
