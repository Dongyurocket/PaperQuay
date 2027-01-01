'use strict';

/**
 * Batch D1 MinerU write & status calibration domain:
 * - `trigger_mineru_parse` (W · Class A · openWorldHint: true)
 * - `calibrate_mineru_status` (W · Class A · idempotent)
 *
 * Security & data integrity guardrails:
 * 1. Never accepts custom endpoint URLs or tokens from external agents — uses only
 *    the desktop's trusted `paperquay.config.json` endpoint & encrypted token store.
 * 2. Validates trusted endpoint via `isAllowedMineruEndpoint`, rejecting URLs with
 *    userinfo, credential query parameters, or credential fragments.
 * 3. Verifies every target PDF with `lstat` (rejects symlinks), `realpath`, live
 *    `primaryAttachmentId` / `sourceRevision` matching, and cross-process SQLite leases.
 * 4. Strips `usedToken` and any credential metadata via `stripSensitiveMineruFields`
 *    and routes all errors through `sanitizeErrorForExternal`.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { canonicalPaperId } = require('../../../src/shared/paperIdentity.cjs');
const { buildMineruCachePaths } = require('../../../src/shared/mineruCachePaths.cjs');
const { createOperationError, createProgressEvent, defineOperation } = require('../../core/operationCatalog.cjs');
const { safeRealpathSync } = require('../../shared/pathUtils.cjs');
const {
  sanitizeErrorForExternal,
  stripSensitiveMineruFields,
} = require('../../shared/mcpSecretGuard.cjs');
const {
  acquireJobLease,
  createProcessOwnerId,
  ensureCrossProcessLeaseSchema,
  releaseJobLease,
} = require('../../shared/crossProcessLease.cjs');
const {
  createMineruCommands,
  isAllowedMineruEndpoint,
  isMineruV4BatchApiEndpoint,
} = require('../../backend/mineruCommands.cjs');
const { calibrateMineruProcessingStatuses } = require('../../backend/mineruCacheCommands.cjs');
const { createPathPolicy } = require('../../backend/pathPolicy.cjs');
const { recordExternalWrite } = require('../../backend/externalWriteMarker.cjs');
const {
  AES_SECRET_PREFIX,
  SAFE_STORAGE_SECRET_PREFIX,
  resolveReaderConfigSecrets,
} = require('../../backend/secretStorage.cjs');
const { MINERU_API_BASE, parseMineruTokens } = require('../../backend/utils.cjs');
const {
  indexPapersBatch,
  resolvePrimaryPdfAttachment,
} = require('../../backend/rag/indexPipeline.cjs');
const { boundedInt, cleanString, getTableColumns } = require('./shared.cjs');
const { isBackupRestorePending, startAsyncJob } = require('./indexJobs.cjs');

const VALID_AUTO_INDEX_MODES = Object.freeze(['none', 'auto', 'lexical', 'hybrid']);

const FORBIDDEN_AGENT_OVERRIDE_KEYS = Object.freeze([
  'apiBaseUrl',
  'baseUrl',
  'endpoint',
  'mineruApiBaseUrl',
  'apiToken',
  'apiTokens',
  'token',
  'tokens',
  'mineruApiToken',
  'authorization',
  'headers',
]);

const SENSITIVE_URL_QUERY_KEYS = new Set([
  'token',
  'access_token',
  'refresh_token',
  'api_key',
  'apikey',
  'key',
  'secret',
  'auth',
  'authorization',
  'password',
  'passwd',
  'sig',
  'signature',
]);

const ALLOW_WHILE_APP_RUNNING_SCHEMA = {
  type: 'boolean',
  description:
    'Allow a checked parallel write while the PaperQuay desktop app is running (default false). Optional when autonomous parallel write mode is enabled.',
  default: false,
};

/**
 * Reject any attempt by an external agent to override MinerU endpoint or credentials.
 * @param {Record<string, any>} options
 */
function assertNoUntrustedMineruOverrides(options) {
  if (!options || typeof options !== 'object') return;
  for (const key of FORBIDDEN_AGENT_OVERRIDE_KEYS) {
    if (options[key] !== undefined && options[key] !== null && options[key] !== '') {
      throw createOperationError(
        'SECRET_FIELD_FORBIDDEN',
        `Custom MinerU parameter "${key}" is forbidden for external agents; only the desktop-configured trusted MinerU endpoint and credentials may be used.`,
        { field: key },
      );
    }
  }
}

/**
 * Validate a trusted MinerU endpoint URL:
 * - Passes `isAllowedMineruEndpoint(endpoint)`
 * - Contains no userinfo (`username`/`password`), no credential query params, and no credential hash.
 *
 * @param {string} rawEndpoint
 * @returns {string}
 */
function validateTrustedMineruEndpoint(rawEndpoint) {
  const normalized = cleanString(rawEndpoint).replace(/\/+$/, '') || MINERU_API_BASE;
  if (!isAllowedMineruEndpoint(normalized)) {
    throw createOperationError(
      'MINERU_ENDPOINT_NOT_ALLOWED',
      'Configured MinerU endpoint is outside the allowed official cloud or local/LAN boundary.',
    );
  }

  let parsed;
  try {
    parsed = new URL(normalized);
  } catch {
    throw createOperationError('INVALID_MINERU_ENDPOINT', 'Configured MinerU endpoint is not a valid URL.');
  }

  if (parsed.username || parsed.password) {
    throw createOperationError(
      'INVALID_MINERU_ENDPOINT',
      'Configured MinerU endpoint must not contain embedded userinfo credentials.',
    );
  }

  for (const [paramName] of parsed.searchParams.entries()) {
    const lower = paramName.toLowerCase();
    if (SENSITIVE_URL_QUERY_KEYS.has(lower) || /(token|key|secret|auth|pass)/i.test(lower)) {
      throw createOperationError(
        'INVALID_MINERU_ENDPOINT',
        'Configured MinerU endpoint must not contain credential query parameters.',
      );
    }
  }

  if (parsed.hash && /(token|key|secret|auth|pass)=/i.test(parsed.hash)) {
    throw createOperationError(
      'INVALID_MINERU_ENDPOINT',
      'Configured MinerU endpoint must not contain credentials in URL fragment.',
    );
  }

  return normalized;
}

/**
 * Read trusted MinerU runtime configuration from `paperquay.config.json` without
 * returning or logging any secret material.
 *
 * @param {any} service
 */
function resolveTrustedMineruRuntime(service) {
  const configPath = cleanString(service?.appPaths?.configPath);
  const dataDir = cleanString(service?.appPaths?.dataDir);
  /** @type {Record<string, any>} */
  let rawConfig = {};
  if (configPath && fs.existsSync(configPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        rawConfig = parsed;
      }
    } catch {
      rawConfig = {};
    }
  }

  const rawSettings = rawConfig.settings && typeof rawConfig.settings === 'object'
    ? rawConfig.settings
    : {};
  const apiBaseUrl = validateTrustedMineruEndpoint(rawSettings.mineruApiBaseUrl || MINERU_API_BASE);
  const usesV4BatchApi = isMineruV4BatchApiEndpoint(apiBaseUrl);

  const encryptedBlob = typeof rawConfig.secretsEncrypted === 'string'
    ? rawConfig.secretsEncrypted.trim()
    : '';
  const hasV1 = encryptedBlob.startsWith(SAFE_STORAGE_SECRET_PREFIX);
  const hasV2 = encryptedBlob.startsWith(AES_SECRET_PREFIX);

  const decryptedSecrets = resolveReaderConfigSecrets(rawConfig, service.appPaths);
  const rawTokenStr = cleanString(decryptedSecrets?.mineruApiToken);
  const tokens = parseMineruTokens(rawTokenStr);

  if (usesV4BatchApi && tokens.length === 0) {
    if (!decryptedSecrets && hasV1) {
      throw createOperationError(
        'SECRET_MIGRATION_REQUIRED',
        'Stored MinerU token uses legacy Electron safeStorage encryption (enc:v1:). Open PaperQuay desktop once to migrate to enc:v2:.',
      );
    }
    if (!decryptedSecrets && hasV2) {
      throw createOperationError(
        'SECRET_KEY_UNAVAILABLE',
        'Stored MinerU token cannot be decrypted because PaperQuay-secrets.key is missing or unreadable.',
      );
    }
    throw createOperationError(
      'MINERU_TOKEN_MISSING',
      'MinerU API token is not configured in PaperQuay Settings.',
    );
  }

  const mineruCacheDir = cleanString(rawSettings.mineruCacheDir)
    || (dataDir ? path.join(dataDir, '.mineru-cache') : '');

  return {
    apiBaseUrl,
    usesV4BatchApi,
    tokens,
    mineruCacheDir,
    autoLoadSiblingJson: rawSettings.autoLoadSiblingJson !== false,
    defaultLanguage: cleanString(rawSettings.mineruLanguage) || 'ch',
    defaultModelVersion: cleanString(rawSettings.mineruModelVersion) || 'vlm',
    defaultOcrMode: cleanString(rawSettings.mineruOcrMode) || 'auto',
  };
}

/**
 * Create a lightweight read-only settings facade for `mineruCommands`/`mineruCacheCommands`
 * that exposes only `mineruCacheDir` & `autoLoadSiblingJson` without invoking `appSettings.cjs`.
 *
 * @param {{ mineruCacheDir: string; autoLoadSiblingJson: boolean }} runtime
 */
function createMineruPublicSettingsAdapter(runtime) {
  return {
    getPublic() {
      return {
        settings: {
          mineruCacheDir: runtime.mineruCacheDir,
          autoLoadSiblingJson: runtime.autoLoadSiblingJson,
        },
      };
    },
  };
}

/**
 * Resolve category paper IDs from an open SQLite library DB.
 * @param {any} db
 * @param {string} categoryId
 * @returns {Set<string>}
 */
function resolveCategoryPaperIds(db, categoryId) {
  const cleanCatId = cleanString(categoryId);
  const categoryRow = db.prepare(
    'SELECT id, is_system AS isSystem, system_key AS systemKey FROM categories WHERE id = ?',
  ).get(cleanCatId);
  if (!categoryRow) {
    throw createOperationError('CATEGORY_NOT_FOUND', `Category does not exist: ${cleanCatId}`, { categoryId: cleanCatId });
  }

  /** @type {Array<{ id: string }>} */
  let rows;
  if (categoryRow.systemKey === 'all') {
    rows = db.prepare('SELECT id FROM papers').all();
  } else if (categoryRow.systemKey === 'favorites') {
    rows = db.prepare('SELECT id FROM papers WHERE is_favorite = 1').all();
  } else if (categoryRow.systemKey === 'uncategorized') {
    rows = db.prepare('SELECT id FROM papers WHERE id NOT IN (SELECT paper_id FROM paper_categories)').all();
  } else if (categoryRow.systemKey === 'recent') {
    const paperCols = getTableColumns(db, 'papers');
    const orderCol = paperCols.has('imported_at') ? 'imported_at' : 'updated_at';
    rows = db.prepare(`SELECT id FROM papers ORDER BY ${orderCol} DESC, title LIMIT 30`).all();
  } else {
    const allowed = new Set([cleanCatId]);
    const allCats = db.prepare('SELECT id, parent_id AS parentId FROM categories').all();
    let changed = true;
    while (changed) {
      changed = false;
      for (const row of allCats) {
        if (row.parentId && allowed.has(row.parentId) && !allowed.has(row.id)) {
          allowed.add(row.id);
          changed = true;
        }
      }
    }
    const placeholders = [...allowed].map(() => '?').join(', ');
    rows = db.prepare(
      `SELECT DISTINCT paper_id AS id FROM paper_categories WHERE category_id IN (${placeholders})`,
    ).all(...allowed);
  }

  return new Set(rows.map((r) => canonicalPaperId(r.id)).filter(Boolean));
}

/**
 * Verify PDF attachment file with `lstat` (no symlinks) + `realpath` + `.pdf` check.
 * @param {string} pdfPath
 * @returns {Promise<{ realPath: string; size: number }>}
 */
async function verifyPdfFileIntegrity(pdfPath) {
  let lstatInfo;
  try {
    lstatInfo = await fsp.lstat(pdfPath);
  } catch (error) {
    throw createOperationError('PRIMARY_PDF_MISSING', `Primary PDF file is missing or unreadable: ${path.basename(pdfPath)}`, {
      causeCode: /** @type {NodeJS.ErrnoException} */ (error)?.code,
    });
  }

  if (lstatInfo.isSymbolicLink()) {
    throw createOperationError(
      'SYMLINK_NOT_ALLOWED',
      'Symbolic links are not permitted as MinerU parse input files.',
    );
  }
  if (!lstatInfo.isFile() || lstatInfo.size <= 0) {
    throw createOperationError(
      'PRIMARY_PDF_INVALID',
      'Primary PDF attachment is not a non-empty regular file.',
    );
  }

  let realPath;
  try {
    realPath = safeRealpathSync(pdfPath);
  } catch {
    throw createOperationError('PRIMARY_PDF_MISSING', 'Primary PDF realpath could not be resolved.');
  }

  if (path.extname(realPath).toLowerCase() !== '.pdf') {
    throw createOperationError('PRIMARY_PDF_INVALID', 'Resolved primary attachment is not a .pdf file.');
  }

  return { realPath, size: lstatInfo.size };
}

/**
 * Check whether an error indicates cancellation / abort.
 * @param {unknown} error
 * @param {AbortSignal | undefined} signal
 */
function isAbortLike(error, signal) {
  if (signal?.aborted) return true;
  if (!error || typeof error !== 'object') return false;
  const err = /** @type {Record<string, any>} */ (error);
  const code = cleanString(err.code).toUpperCase();
  return err.name === 'AbortError' || code === 'ABORTED' || code === 'CANCELLED' || code === 'MINERU_PARSE_CANCELLED';
}

/**
 * Execute MinerU parse for a single paper with lease, `lstat`/`realpath` verification,
 * `primaryAttachmentId` re-check, `stripSensitiveMineruFields`, status upsert, and optional `autoIndex`.
 *
 * @param {{
 *   service: any;
 *   libraryStore: any;
 *   runtime: ReturnType<typeof resolveTrustedMineruRuntime>;
 *   paperId: string;
 *   force: boolean;
 *   autoIndex: 'none' | 'auto' | 'lexical' | 'hybrid';
 *   parseOptions: { isOcr?: boolean; enableFormula?: boolean; enableTable?: boolean; language?: string; modelVersion?: string };
 *   ownerId: string;
 *   externalWriteSource: string;
 *   signal?: AbortSignal;
 * }} params
 */
async function executeSinglePaperMineruParse({
  service,
  libraryStore,
  runtime,
  paperId,
  force,
  autoIndex,
  parseOptions,
  ownerId,
  externalWriteSource,
  signal,
}) {
  if (signal?.aborted) {
    return { paperId, status: 'cancelled', reason: 'CANCELLED' };
  }
  if (isBackupRestorePending(service.appPaths.dataDir)) {
    return {
      paperId,
      status: 'cancelled',
      errorCode: 'BACKUP_RESTORE_PENDING',
      errorMessage: 'PaperQuay backup restore is pending; MinerU parse halted.',
      stopBatch: true,
      stopReason: 'BACKUP_RESTORE_PENDING',
    };
  }

  const libDb = libraryStore.getDatabase();
  ensureCrossProcessLeaseSchema(libDb);

  const paper = libraryStore.getPaper(paperId);
  if (!paper) {
    return {
      paperId,
      status: 'failed',
      errorCode: 'PAPER_NOT_FOUND',
      errorMessage: `Paper does not exist: ${paperId}`,
    };
  }

  if (paper.sourceStatus === 'ambiguous') {
    return {
      paperId,
      status: 'skipped',
      reason: 'MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW',
    };
  }
  if (paper.sourcePaused) {
    return {
      paperId,
      status: 'skipped',
      reason: 'SOURCE_PAUSED',
    };
  }

  // Skip already-parsed papers unless force: true
  if (!force) {
    try {
      const ppsRow = libDb.prepare(
        'SELECT mineru_status AS mineruStatus FROM paper_processing_status WHERE paper_id = ?',
      ).get(paperId);
      if (cleanString(ppsRow?.mineruStatus).toLowerCase() === 'parsed') {
        return {
          paperId,
          title: paper.title || '',
          status: 'skipped',
          reason: 'ALREADY_PARSED',
        };
      }
    } catch {}
  }

  const librarySettings = typeof libraryStore.loadSettings === 'function'
    ? libraryStore.loadSettings()
    : (libraryStore.load?.()?.settings || {});
  const storageDir = cleanString(librarySettings.storageDir)
    || path.join(service.appPaths.dataDir, 'paperquay-data');

  const primaryInfo = resolvePrimaryPdfAttachment(paper, storageDir);
  if (primaryInfo.ambiguous) {
    return {
      paperId,
      title: paper.title || '',
      status: 'skipped',
      reason: 'MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW',
    };
  }
  if (!primaryInfo.attachment || !primaryInfo.filePath || !primaryInfo.exists) {
    return {
      paperId,
      title: paper.title || '',
      status: 'failed',
      errorCode: 'NO_PRIMARY_PDF',
      errorMessage: `Paper ${paperId} has no readable primary PDF attachment.`,
    };
  }

  const expectedPrimaryAttachmentId = cleanString(primaryInfo.attachment.id);
  const expectedSourceRevision = Number(paper.sourceRevision) || 0;

  let verifiedFile;
  try {
    verifiedFile = await verifyPdfFileIntegrity(primaryInfo.filePath);
  } catch (error) {
    const sanitized = sanitizeErrorForExternal(error);
    return {
      paperId,
      title: paper.title || '',
      status: 'failed',
      errorCode: sanitized.code,
      errorMessage: sanitized.message,
    };
  }

  const leaseKey = `mineru:parse:${paperId}`;
  const lease = acquireJobLease(libDb, {
    leaseKey,
    jobKind: 'mineru-parse',
    ownerId,
    ttlMs: 120_000,
    metadata: { paperId, primaryAttachmentId: expectedPrimaryAttachmentId, sourceRevision: expectedSourceRevision },
  });

  if (!lease.acquired) {
    return {
      paperId,
      title: paper.title || '',
      status: 'skipped',
      reason: 'LEASE_HELD',
      errorCode: 'LEASE_HELD',
      errorMessage: `Another process currently holds the MinerU parse lease for ${paperId}.`,
    };
  }

  try {
    const cachePaths = buildMineruCachePaths(runtime.mineruCacheDir, {
      workspaceId: `native-library:${paperId}`,
      itemKey: paperId,
      title: paper.title || '',
      sourceRevision: expectedSourceRevision,
    });
    const extractDir = cachePaths.directory;
    await fsp.mkdir(extractDir, { recursive: true });

    const requestId = `mcp_mineru_${paperId}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const appPathsForMineru = {
      ...service.appPaths,
      mineruCacheDir: runtime.mineruCacheDir,
      remotePdfDownloadDir: path.join(service.appPaths.dataDir, '.remote-pdfs'),
      parseEditsDir: path.join(service.appPaths.dataDir, 'parse-edits'),
      screenshotDir: path.join(service.appPaths.dataDir, '.screenshots'),
    };
    const publicSettingsAdapter = createMineruPublicSettingsAdapter(runtime);
    const pathPolicy = createPathPolicy({
      appPaths: appPathsForMineru,
      approvedWritePaths: new Set([runtime.mineruCacheDir, extractDir]),
      store: {
        loadSettings: () => librarySettings || {},
        isKnownAttachmentLocation: (/** @type {string} */ candidate) =>
          path.resolve(candidate).toLowerCase() === path.resolve(verifiedFile.realPath).toLowerCase(),
      },
    });

    const parsePayload = {
      apiBaseUrl: runtime.apiBaseUrl,
      apiTokens: runtime.tokens,
      pdfPath: verifiedFile.realPath,
      extractDir,
      requestId,
      signal,
      isOcr: parseOptions.isOcr ?? (runtime.defaultOcrMode === 'ocr'),
      enableFormula: parseOptions.enableFormula !== false,
      enableTable: parseOptions.enableTable !== false,
      language: cleanString(parseOptions.language) || runtime.defaultLanguage,
      modelVersion: cleanString(parseOptions.modelVersion) || runtime.defaultModelVersion,
    };

    let rawResult;
    if (typeof service.mineruParseRunner === 'function') {
      rawResult = await service.mineruParseRunner({
        paperId,
        paper,
        options: parsePayload,
        signal,
      });
    } else {
      const mineruCommands = createMineruCommands({
        appPaths: appPathsForMineru,
        appSettings: publicSettingsAdapter,
        pathPolicy,
        fetchImpl: service.fetchImpl,
        downloadUrlToFileImpl: service.downloadUrlToFileImpl,
        dnsLookup: service.dnsLookup,
      });
      rawResult = await mineruCommands.run_mineru_cloud_parse({ options: parsePayload });
    }

    if (signal?.aborted) {
      return { paperId, title: paper.title || '', status: 'cancelled', reason: 'CANCELLED' };
    }

    // Re-check live primaryAttachmentId and sourceRevision before committing DB status.
    const livePaper = libraryStore.getPaper(paperId);
    if (!livePaper) {
      return {
        paperId,
        title: paper.title || '',
        status: 'failed',
        errorCode: 'PAPER_NOT_FOUND',
        errorMessage: `Paper ${paperId} was deleted while MinerU parse was running.`,
      };
    }
    const livePrimary = resolvePrimaryPdfAttachment(livePaper, storageDir);
    const livePrimaryId = cleanString(livePrimary.attachment?.id);
    const liveRevision = Number(livePaper.sourceRevision) || 0;
    if (livePrimaryId !== expectedPrimaryAttachmentId || liveRevision !== expectedSourceRevision) {
      return {
        paperId,
        title: livePaper.title || '',
        status: 'failed',
        errorCode: 'STALE_SOURCE',
        errorMessage: `Primary PDF or sourceRevision changed during MinerU parse for ${paperId}; status update aborted.`,
      };
    }

    // Defense-in-depth: strip usedToken & all credential fields from the parse output.
    const sanitizedOutput = stripSensitiveMineruFields(
      rawResult && typeof rawResult === 'object' ? rawResult : {},
    );
    delete sanitizedOutput.usedToken;
    delete sanitizedOutput.used_token;

    const effectiveCacheDir = cleanString(sanitizedOutput.extractDir) || extractDir;
    const stamp = Date.now();
    if (typeof libraryStore.batchUpsertPaperProcessingStatuses === 'function') {
      libraryStore.batchUpsertPaperProcessingStatuses([
        {
          paperId,
          mineruStatus: 'parsed',
          mineruCacheDir: effectiveCacheDir,
          sourceRevision: liveRevision,
          updatedAt: stamp,
        },
      ]);
    } else {
      libDb.prepare(`
        INSERT INTO paper_processing_status (paper_id, mineru_status, mineru_cache_dir, source_revision, updated_at)
        VALUES (?, 'parsed', ?, ?, ?)
        ON CONFLICT(paper_id) DO UPDATE SET
          mineru_status = excluded.mineru_status,
          mineru_cache_dir = excluded.mineru_cache_dir,
          source_revision = excluded.source_revision,
          updated_at = excluded.updated_at
      `).run(paperId, effectiveCacheDir, liveRevision, stamp);
    }

    try {
      recordExternalWrite(service.appPaths.dataDir, 'library', { source: externalWriteSource });
    } catch {}
    service.recordMutation?.();

    /** @type {Record<string, any> | null} */
    let autoIndexResult = null;
    if (autoIndex !== 'none' && !signal?.aborted) {
      try {
        const idxBatch = await indexPapersBatch({
          appPaths: service.appPaths,
          libraryStore,
          paperIds: [paperId],
          indexMode: autoIndex,
          sourcePreference: 'mineru-preferred',
          force: false,
          enforceTimeBudget: false,
          externalWriteSource,
          signal,
          embedBatchFn: typeof service.embedBatchFn === 'function' ? service.embedBatchFn : undefined,
          extractPdfFn: service.extractPdfFn,
        });
        autoIndexResult = idxBatch.results?.[0] || {
          status: idxBatch.summary?.succeeded > 0 ? 'indexed' : 'skipped',
        };
      } catch (idxErr) {
        const sanitizedIdx = sanitizeErrorForExternal(idxErr);
        autoIndexResult = {
          status: 'failed',
          errorCode: sanitizedIdx.code,
          errorMessage: sanitizedIdx.message,
        };
      }
    }

    return {
      paperId,
      title: livePaper.title || '',
      status: 'succeeded',
      mineruStatus: 'parsed',
      batchId: cleanString(sanitizedOutput.batchId) || null,
      state: cleanString(sanitizedOutput.state) || 'done',
      pageCount: Number(sanitizedOutput.pageCount ?? sanitizedOutput.totalPageCount) || null,
      blockCount: Number(sanitizedOutput.blockCount) || null,
      deliveredByPath: Boolean(sanitizedOutput.deliveredByPath),
      isSplitMerged: Boolean(sanitizedOutput.isSplitMerged),
      ...(autoIndexResult ? { autoIndexResult } : {}),
    };
  } catch (error) {
    if (isAbortLike(error, signal)) {
      return {
        paperId,
        title: paper.title || '',
        status: 'cancelled',
        reason: 'CANCELLED',
      };
    }
    const sanitized = sanitizeErrorForExternal(error);
    return {
      paperId,
      title: paper.title || '',
      status: 'failed',
      errorCode: sanitized.code,
      errorMessage: sanitized.message,
    };
  } finally {
    try {
      releaseJobLease(libDb, { leaseKey, ownerId, fencingToken: lease.fencingToken });
    } catch {}
  }
}

/**
 * Tool 1 (W · Class A · openWorldHint: true): `trigger_mineru_parse`
 * Directly trigger single or batch MinerU PDF parsing (no `confirmExternalUpload`,
 * no 3-paper cap, supports `async: true` and `autoIndex`).
 *
 * @param {any} service
 * @param {Record<string, any>} [options]
 * @param {{ signal?: AbortSignal; transport?: string; onProgress?: Function }} [ctx]
 */
async function triggerMineruParse(service, options = {}, ctx = {}) {
  assertNoUntrustedMineruOverrides(options);

  if (!service?.writeGuard && typeof service?.assertWritable === 'function') {
    service.assertWritable(options.allowWhileAppRunning === true, { writeClass: 'A' });
  }

  const autoIndex = cleanString(options.autoIndex).toLowerCase() || 'none';
  if (!VALID_AUTO_INDEX_MODES.includes(autoIndex)) {
    throw createOperationError(
      'INVALID_ARGUMENT',
      `autoIndex must be one of: ${VALID_AUTO_INDEX_MODES.join(', ')} (got: ${options.autoIndex})`,
    );
  }

  const explicitPaperIds = Array.isArray(options.paperIds)
    ? [...new Set(options.paperIds.map(canonicalPaperId).filter(Boolean))]
    : (cleanString(options.paperId) ? [canonicalPaperId(options.paperId)] : []);
  const categoryId = cleanString(options.categoryId);
  const parseAll = options.all === true;

  if (explicitPaperIds.length === 0 && !categoryId && !parseAll) {
    throw createOperationError(
      'INVALID_ARGUMENT',
      'Specify paperIds (or paperId), categoryId, or all: true to select papers for MinerU parsing.',
    );
  }

  const runtime = resolveTrustedMineruRuntime(service);
  const libraryStore = service.getLibraryStore();
  const libDb = libraryStore.getDatabase();

  const force = options.force === true;
  /** @type {string[]} */
  let candidatePaperIds;
  if (explicitPaperIds.length > 0 && !categoryId) {
    candidatePaperIds = explicitPaperIds;
  } else {
    /** @type {Set<string> | null} */
    let allowed = explicitPaperIds.length > 0 ? new Set(explicitPaperIds) : null;
    if (categoryId) {
      const catIds = resolveCategoryPaperIds(libDb, categoryId);
      allowed = allowed ? new Set([...allowed].filter((id) => catIds.has(id))) : catIds;
    }
    const ppsCols = getTableColumns(libDb, 'paper_processing_status');
    const hasPps = ppsCols.has('mineru_status');
    const rows = libDb.prepare(`
      SELECT p.id AS id, ${hasPps ? 'pps.mineru_status AS mineruStatus' : "'unknown' AS mineruStatus"}
      FROM papers p
      ${hasPps ? 'LEFT JOIN paper_processing_status pps ON pps.paper_id = p.id' : ''}
      ORDER BY p.sort_order ASC, p.updated_at DESC, p.id ASC
    `).all();
    candidatePaperIds = rows
      .map((/** @type {any} */ r) => ({
        id: canonicalPaperId(r.id),
        parsed: cleanString(r.mineruStatus).toLowerCase() === 'parsed',
      }))
      .filter((/** @type {any} */ r) => r.id && (allowed === null || allowed.has(r.id)) && (force || !r.parsed))
      .map((/** @type {any} */ r) => r.id);
  }

  const parseOptions = {
    isOcr: typeof options.isOcr === 'boolean' ? options.isOcr : undefined,
    enableFormula: typeof options.enableFormula === 'boolean' ? options.enableFormula : undefined,
    enableTable: typeof options.enableTable === 'boolean' ? options.enableTable : undefined,
    language: cleanString(options.language) || undefined,
    modelVersion: cleanString(options.modelVersion) || undefined,
  };
  const ownerId = createProcessOwnerId();
  const externalWriteSource = ctx?.transport === 'cli' ? 'cli' : 'mcp';
  const typedAutoIndex = /** @type {'none' | 'auto' | 'lexical' | 'hybrid'} */ (autoIndex);

  if (options.async === true) {
    const job = startAsyncJob(service, {
      kind: 'mineru-parse',
      items: candidatePaperIds.map((paperId) => ({ paperId })),
      signal: ctx?.signal ?? options.signal,
      metadata: {
        force,
        autoIndex: typedAutoIndex,
        mode: runtime.usesV4BatchApi ? 'cloud' : 'local',
      },
      runItem: async ({ paperId }, { signal }) =>
        executeSinglePaperMineruParse({
          service,
          libraryStore,
          runtime,
          paperId,
          force,
          autoIndex: typedAutoIndex,
          parseOptions,
          ownerId,
          externalWriteSource,
          signal,
        }),
    });

    return {
      async: true,
      jobId: job.jobId,
      kind: job.kind,
      phase: job.phase,
      status: job.status,
      total: job.total,
      queued: job.queued,
      running: job.running,
      succeeded: job.succeeded,
      skipped: job.skipped,
      failed: job.failed,
      cancelled: job.cancelled,
      autoIndex: typedAutoIndex,
      startedAt: job.startedAt,
    };
  }

  const signal = ctx?.signal ?? options.signal;
  /** @param {Record<string, unknown>} payload */
  const emitProgress = (payload) => {
    if (typeof ctx?.onProgress !== 'function') return;
    try {
      ctx.onProgress(createProgressEvent('progress', stripSensitiveMineruFields(payload)));
    } catch {}
  };
  /** @type {Array<Record<string, any>>} */
  const results = [];
  let succeeded = 0;
  let skipped = 0;
  let failed = 0;
  let cancelled = 0;
  let haltedByRestore = false;

  for (let i = 0; i < candidatePaperIds.length; i += 1) {
    const paperId = candidatePaperIds[i];
    if (haltedByRestore || signal?.aborted) {
      cancelled += 1;
      const reason = haltedByRestore ? 'BACKUP_RESTORE_PENDING' : 'CANCELLED';
      results.push({
        paperId,
        status: 'cancelled',
        reason,
      });
      emitProgress({
        completed: i + 1,
        total: candidatePaperIds.length,
        currentId: paperId,
        stage: 'mineru-parse',
        status: 'cancelled',
        reason,
      });
      continue;
    }

    emitProgress({
      completed: i,
      total: candidatePaperIds.length,
      currentId: paperId,
      stage: 'mineru-parse',
      status: 'running',
    });

    const itemRes = await executeSinglePaperMineruParse({
      service,
      libraryStore,
      runtime,
      paperId,
      force,
      autoIndex: typedAutoIndex,
      parseOptions,
      ownerId,
      externalWriteSource,
      signal,
    });

    if (itemRes.stopReason === 'BACKUP_RESTORE_PENDING') {
      haltedByRestore = true;
    }
    const cleanRes = { ...itemRes };
    delete cleanRes.stopBatch;
    delete cleanRes.stopReason;

    if (cleanRes.status === 'succeeded') succeeded += 1;
    else if (cleanRes.status === 'skipped') skipped += 1;
    else if (cleanRes.status === 'cancelled') cancelled += 1;
    else failed += 1;

    results.push(cleanRes);
    emitProgress({
      completed: i + 1,
      total: candidatePaperIds.length,
      currentId: paperId,
      stage: 'mineru-parse',
      status: cleanRes.status,
      ...(cleanRes.errorCode ? { errorCode: cleanRes.errorCode } : {}),
      ...(cleanRes.reason ? { reason: cleanRes.reason } : {}),
    });
  }

  return stripSensitiveMineruFields({
    async: false,
    mode: runtime.usesV4BatchApi ? 'cloud' : 'local',
    autoIndex: typedAutoIndex,
    summary: {
      total: candidatePaperIds.length,
      succeeded,
      skipped,
      failed,
      cancelled,
    },
    results,
  });
}

/**
 * Tool 2 (W · Class A · idempotent): `calibrate_mineru_status`
 * Pure local disk scan of MinerU cache directories to calibrate `paper_processing_status`.
 *
 * @param {any} service
 * @param {Record<string, any>} [options]
 * @param {{ transport?: string }} [ctx]
 */
async function calibrateMineruStatus(service, options = {}, ctx = {}) {
  if (!service?.writeGuard && typeof service?.assertWritable === 'function') {
    service.assertWritable(options.allowWhileAppRunning === true, { writeClass: 'A' });
  }

  const paperIds = Array.isArray(options.paperIds)
    ? [...new Set(options.paperIds.map(canonicalPaperId).filter(Boolean))]
    : null;
  const force = options.force === true;
  const limit = boundedInt(options.limit, 500, 1, 50_000);

  const configPath = cleanString(service?.appPaths?.configPath);
  const dataDir = cleanString(service?.appPaths?.dataDir);
  /** @type {Record<string, any>} */
  let rawSettings = {};
  if (configPath && fs.existsSync(configPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (parsed?.settings && typeof parsed.settings === 'object') {
        rawSettings = parsed.settings;
      }
    } catch {}
  }

  const mineruCacheDir = cleanString(rawSettings.mineruCacheDir)
    || (dataDir ? path.join(dataDir, '.mineru-cache') : '');
  const appSettingsAdapter = createMineruPublicSettingsAdapter({
    mineruCacheDir,
    autoLoadSiblingJson: rawSettings.autoLoadSiblingJson !== false,
  });

  const libraryStore = service.getLibraryStore();
  const result = await calibrateMineruProcessingStatuses({
    store: libraryStore,
    appPaths: {
      ...service.appPaths,
      mineruCacheDir,
    },
    appSettings: appSettingsAdapter,
    paperIds: paperIds && paperIds.length > 0 ? paperIds : null,
    force,
    limit,
  });

  if (result.updated > 0) {
    try {
      recordExternalWrite(service.appPaths.dataDir, 'library', {
        source: ctx?.transport === 'cli' ? 'cli' : 'mcp',
      });
    } catch {}
    service.recordMutation?.();
  }

  return {
    ok: true,
    checked: Number(result.checked) || 0,
    updated: Number(result.updated) || 0,
    parsed: Number(result.parsed) || 0,
    missing: Number(result.missing) || 0,
    remainingUnknown: Number(result.remainingUnknown) || 0,
  };
}

const TRIGGER_MINERU_PARSE_SCHEMA = {
  type: 'object',
  properties: {
    paperId: {
      type: 'string',
      description: 'Single paper ID to parse with MinerU.',
    },
    paperIds: {
      type: 'array',
      items: { type: 'string' },
      description: 'Multiple paper IDs to parse with MinerU (no 3-paper cap).',
    },
    categoryId: {
      type: 'string',
      description: 'Optional category ID scope (user categories include descendants).',
    },
    all: {
      type: 'boolean',
      default: false,
      description: 'Set true to parse unparsed papers across the entire library.',
    },
    force: {
      type: 'boolean',
      default: false,
      description: 'Re-parse papers even if paper_processing_status is already marked parsed.',
    },
    async: {
      type: 'boolean',
      default: false,
      description: 'Run MinerU parsing in the background and return a jobId immediately.',
    },
    autoIndex: {
      type: 'string',
      enum: ['none', 'auto', 'lexical', 'hybrid'],
      default: 'none',
      description: "Optional automatic RAG indexing after each paper finishes parsing: 'none' (default), 'auto', 'lexical', or 'hybrid'.",
    },
    isOcr: {
      type: 'boolean',
      description: 'Override OCR mode for MinerU parsing.',
    },
    enableFormula: {
      type: 'boolean',
      default: true,
      description: 'Enable formula recognition (default true).',
    },
    enableTable: {
      type: 'boolean',
      default: true,
      description: 'Enable table recognition (default true).',
    },
    language: {
      type: 'string',
      description: 'Document language hint (defaults to configured mineruLanguage, e.g. ch or en).',
    },
    modelVersion: {
      type: 'string',
      description: 'MinerU model version override (defaults to configured mineruModelVersion).',
    },
    allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA,
  },
};

const CALIBRATE_MINERU_STATUS_SCHEMA = {
  type: 'object',
  properties: {
    paperIds: {
      type: 'array',
      items: { type: 'string' },
      description: 'Optional subset of paper IDs to scan on disk.',
    },
    force: {
      type: 'boolean',
      default: false,
      description: 'Re-scan already calibrated papers in addition to unknown ones.',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 50000,
      default: 500,
      description: 'Maximum papers to inspect per calibration pass (default 500).',
    },
    allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA,
  },
};

const MINERU_WRITE_OPERATION_DEFINITIONS = Object.freeze([
  defineOperation({
    operationId: 'mineru.parse',
    domain: 'mineruWrite',
    readOnly: false,
    writeClass: 'A',
    inputSchema: TRIGGER_MINERU_PARSE_SCHEMA,
    mcpMeta: {
      name: 'trigger_mineru_parse',
      description:
        'Trigger single-paper or batch MinerU PDF parsing using only the desktop-trusted endpoint and credentials (custom endpoints/tokens are rejected). Supports async: true background jobs and optional autoIndex (none/auto/lexical/hybrid). Strips usedToken and credential metadata from all responses and errors.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      profiles: ['full', 'core'],
    },
    cliMeta: {
      path: ['mineru', 'parse'],
      summary: 'Trigger MinerU PDF parsing for one, many, or all papers',
      supportsJsonl: true,
    },
    handler: (ctx, input) => triggerMineruParse(ctx.service, /** @type {Record<string, any>} */ (input || {}), ctx),
  }),
  defineOperation({
    operationId: 'mineru.calibrate',
    domain: 'mineruWrite',
    readOnly: false,
    writeClass: 'A',
    inputSchema: CALIBRATE_MINERU_STATUS_SCHEMA,
    mcpMeta: {
      name: 'calibrate_mineru_status',
      description:
        'Pure local disk scan of MinerU cache directories to calibrate paper_processing_status in library.sqlite (idempotent, zero network requests).',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      profiles: ['full'],
    },
    cliMeta: {
      path: ['mineru', 'calibrate'],
      summary: 'Calibrate paper_processing_status from local MinerU cache directories',
      supportsJsonl: false,
    },
    handler: (ctx, input) => calibrateMineruStatus(ctx.service, /** @type {Record<string, any>} */ (input || {}), ctx),
  }),
]);

const MINERU_WRITE_TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'trigger_mineru_parse',
    domain: 'mineruWrite',
    method: 'triggerMineruParse',
    writeClass: 'A',
    conditional: true,
    annotations: MINERU_WRITE_OPERATION_DEFINITIONS[0].mcpMeta.annotations,
    description: MINERU_WRITE_OPERATION_DEFINITIONS[0].mcpMeta.description,
    inputSchema: TRIGGER_MINERU_PARSE_SCHEMA,
  },
  {
    name: 'calibrate_mineru_status',
    domain: 'mineruWrite',
    method: 'calibrateMineruStatus',
    writeClass: 'A',
    conditional: true,
    annotations: MINERU_WRITE_OPERATION_DEFINITIONS[1].mcpMeta.annotations,
    description: MINERU_WRITE_OPERATION_DEFINITIONS[1].mcpMeta.description,
    inputSchema: CALIBRATE_MINERU_STATUS_SCHEMA,
  },
]);

module.exports = {
  CALIBRATE_MINERU_STATUS_SCHEMA,
  MINERU_WRITE_OPERATION_DEFINITIONS,
  MINERU_WRITE_TOOL_DEFINITIONS,
  TRIGGER_MINERU_PARSE_SCHEMA,
  VALID_AUTO_INDEX_MODES,
  calibrateMineruStatus,
  triggerMineruParse,
  validateTrustedMineruEndpoint,
};
