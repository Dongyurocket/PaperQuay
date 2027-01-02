'use strict';

/**
 * Pure-Node two-phase RAG indexing orchestration engine shared by MCP, `pq` CLI,
 * and attachment `pdfRebuildRunner`.
 *
 * Guarantees:
 * - Zero renderer/DOM/Electron IPC dependencies (runs in plain Node & ELECTRON_RUN_AS_NODE=1).
 * - Supports `indexMode: 'auto' | 'lexical' | 'hybrid'` (default `'auto'`).
 * - Enforces cross-process SQLite leases, `rag_index_intents` state machine
 *   (`reserved -> prepared -> rag_committed -> completed`), and in-transaction
 *   fencing checks on every `rag.sqlite` write.
 * - Executes PDF text extraction and HTTP embedding strictly outside SQLite transactions.
 * - Constructs writable `ragStore` with `{ skipOrphanStagingCleanup: true, deferVectorBackfill: true }`.
 * - Immediately stops the batch on HTTP 401/402/403 auth/billing errors while
 *   isolating single-paper non-fatal failures.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { canonicalPaperId } = require('../../../src/shared/paperIdentity.cjs');
const {
  MINERU_RAG_EXTRACTOR_VERSION,
  buildMineruDocumentText,
  buildMineruHeadings,
  buildMineruTableBboxes,
  flattenRawMineruJsonToBlocks,
  formatPdfPagesAsDocumentText,
  prepareRagDocument,
} = require('../../../src/shared/ragChunker.cjs');
const {
  buildMineruCachePathCandidates,
  getMineruJsonPathCandidates,
} = require('../../../src/shared/mineruCachePaths.cjs');
const {
  PDFJS_REPAIR_PATCH_FILENAME,
  PDFJS_REPAIR_PATCH_SCHEMA_VERSION,
  applyPdfjsRepairPatchToBlocks,
} = require('../../../src/shared/pdfjsBlockRepairCore.cjs');
const {
  buildEmbeddingModelKey,
  createEmbeddingAimdController,
  packEmbeddingBatches,
  resolveEmbeddingConfigFromDocument,
  resolveEmbeddingProviderProfile,
  runConcurrentEmbeddingBatches,
} = require('../../../src/shared/embeddingConfig.cjs');
const {
  LEXICAL_ONLY_MODEL_KEY,
  isLexicalOnlyEntry,
} = require('../../../src/shared/ragIndexStatus.cjs');
const { normalizeDocType } = require('../../../src/shared/longDocOutline.cjs');
const { resolvePdfJsRuntime } = require('../../pdfJsAssets.cjs');
const { createOperationError, createProgressEvent } = require('../../core/operationCatalog.cjs');
const {
  readPublicSettingsProjection,
  sanitizeErrorForExternal,
} = require('../../shared/mcpSecretGuard.cjs');
const {
  acquireJobLease,
  assertFencingToken,
  createIndexIntent,
  createProcessOwnerId,
  ensureCrossProcessLeaseSchema,
  reconcileStaleIntents,
  releaseJobLease,
  renewJobLease,
  transitionIndexIntent,
} = require('../../shared/crossProcessLease.cjs');
const { createPathPolicy } = require('../pathPolicy.cjs');
const { createPdfReader } = require('../pdfMetadataCommands.cjs');
const { extractStructureInputsForDocument } = require('../pdfStructureExtractor.cjs');
const { createRagStore } = require('../ragStore.cjs');
const { recordExternalWrite } = require('../externalWriteMarker.cjs');
const { embedTexts } = require('../openAiTransport.cjs');
const {
  AES_SECRET_PREFIX,
  SAFE_STORAGE_SECRET_PREFIX,
  resolveReaderConfigSecrets,
} = require('../secretStorage.cjs');
const { cleanString } = require('../utils.cjs');

const VALID_INDEX_MODES = Object.freeze(['auto', 'lexical', 'hybrid']);
const VALID_SOURCE_PREFERENCES = Object.freeze([
  'mineru-preferred',
  'mineru-markdown',
  'pdf-text',
  'hybrid',
]);
const DEFAULT_TIME_BUDGET_MS = 45_000;
const MIN_TIME_BUDGET_MS = 5_000;
const MAX_TIME_BUDGET_MS = 120_000;
const DEFAULT_LEASE_TTL_MS = 90_000;
const DEFAULT_INTENT_TTL_MS = 180_000;
const PDF_STREAM_PAGE_BATCH = 50;

/** @returns {any} */
function loadLibraryStoreModule() {
  return require('../libraryStore.cjs');
}

/** @returns {any} */
function loadParseEditCommands() {
  return require('../parseEditCommands.cjs');
}

/**
 * @param {string} baseUrl
 * @returns {boolean}
 */
function isLoopbackBaseUrl(baseUrl) {
  const trimmed = cleanString(baseUrl);
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

/**
 * @param {unknown} error
 * @returns {{ isAuthOrBilling: boolean; status: number | null; code: string }}
 */
function classifyAuthOrBillingError(error) {
  if (!error) return { isAuthOrBilling: false, status: null, code: '' };
  const errObj = /** @type {Record<string, any>} */ (typeof error === 'object' ? error : {});
  const rawStatus = Number(errObj.status ?? errObj.statusCode);
  if (rawStatus === 401 || rawStatus === 402 || rawStatus === 403) {
    const code = rawStatus === 402 ? 'EMBEDDING_BILLING_ERROR' : 'EMBEDDING_AUTH_ERROR';
    return { isAuthOrBilling: true, status: rawStatus, code };
  }
  const errCode = cleanString(errObj.code).toUpperCase();
  if (errCode === 'EMBEDDING_AUTH_ERROR' || errCode === 'EMBEDDING_BILLING_ERROR' || errCode === 'UNAUTHORIZED' || errCode === 'FORBIDDEN') {
    return { isAuthOrBilling: true, status: Number.isFinite(rawStatus) ? rawStatus : null, code: errCode };
  }
  const message = error instanceof Error ? error.message : String(error);
  const statusMatch = message.match(/\b(?:HTTP|status)\s*(401|402|403)\b/i);
  if (statusMatch) {
    const parsed = Number(statusMatch[1]);
    return {
      isAuthOrBilling: true,
      status: parsed,
      code: parsed === 402 ? 'EMBEDDING_BILLING_ERROR' : 'EMBEDDING_AUTH_ERROR',
    };
  }
  return { isAuthOrBilling: false, status: null, code: '' };
}

/**
 * @param {unknown} error
 * @param {AbortSignal | undefined} signal
 * @returns {boolean}
 */
function isAbortError(error, signal) {
  if (signal?.aborted) return true;
  if (!error || typeof error !== 'object') return false;
  const err = /** @type {Record<string, any>} */ (error);
  const code = cleanString(err.code).toUpperCase();
  return err.name === 'AbortError' || code === 'ABORTED' || code === 'ABORT_ERR' || code === 'EMBEDDING_CANCELLED';
}

/**
 * Inspect embedding & PDF.js runtime readiness without exposing any secrets.
 *
 * Returns:
 * - `runtime`: sanitized public DTO with 3 booleans (`configured`, `supported`, `migrationRequired`)
 *   plus non-sensitive metadata (`embeddingModelKey`, `ragSourceMode`, `pdfjsAvailable`, `extractorVersion`).
 * - `internal`: decrypted embedding config and batching parameters for internal pipeline execution only.
 *
 * @param {{ dataDir: string; configPath: string }} appPaths
 * @param {{ embedBatchFn?: Function | null }} [options]
 */
function inspectIndexingRuntime(appPaths, options = {}) {
  const configPath = cleanString(appPaths?.configPath)
    || (appPaths?.dataDir ? path.join(appPaths.dataDir, '.settings', 'paperquay.config.json') : '');
  const dataDir = cleanString(appPaths?.dataDir);
  const pdfjsRuntime = resolvePdfJsRuntime({ dataDir });
  const pdfjsAvailable = Boolean(pdfjsRuntime.pdfModulePath);

  let projection;
  try {
    projection = readPublicSettingsProjection(configPath, { dataDir });
  } catch {
    projection = {
      allowlistVersion: 1,
      version: 0,
      revision: 0,
      updatedAt: 0,
      settings: {},
      secretStatus: {
        configured: false,
        supported: true,
        migrationRequired: false,
      },
    };
  }

  /** @type {Record<string, any> | null} */
  let rawConfig = null;
  if (configPath && fs.existsSync(configPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        rawConfig = parsed;
      }
    } catch {
      rawConfig = null;
    }
  }

  const rawSettings = rawConfig?.settings && typeof rawConfig.settings === 'object'
    ? rawConfig.settings
    : {};
  const rawEncrypted = typeof rawConfig?.secretsEncrypted === 'string'
    ? rawConfig.secretsEncrypted.trim()
    : '';
  const hasEncryptedV1 = rawEncrypted.startsWith(SAFE_STORAGE_SECRET_PREFIX);
  const hasEncryptedV2 = rawEncrypted.startsWith(AES_SECRET_PREFIX);

  const ragSourceMode = VALID_SOURCE_PREFERENCES.includes(rawSettings.ragSourceMode)
    ? rawSettings.ragSourceMode
    : 'mineru-preferred';
  const mineruCacheDir = cleanString(rawSettings.mineruCacheDir)
    || (dataDir ? path.join(dataDir, '.mineru-cache') : '');
  const embeddingBaseUrl = cleanString(rawSettings.embeddingBaseUrl);
  const embeddingModel = cleanString(rawSettings.embeddingModel);
  const hasEndpointAndModel = Boolean(embeddingBaseUrl && embeddingModel);
  const isLoopback = isLoopbackBaseUrl(embeddingBaseUrl);
  const hasCustomEmbedBatch = typeof options.embedBatchFn === 'function';

  /** @type {Record<string, any> | null} */
  let decryptedSecrets = null;
  let v1MigrationBlocked = false;
  let v2KeyUnavailable = false;

  if (rawConfig) {
    decryptedSecrets = resolveReaderConfigSecrets(rawConfig, appPaths);
    if (!decryptedSecrets && hasEncryptedV1) {
      v1MigrationBlocked = true;
    } else if (!decryptedSecrets && hasEncryptedV2) {
      v2KeyUnavailable = true;
    }
  }

  const embeddingConfig = hasEndpointAndModel
    ? resolveEmbeddingConfigFromDocument(
      { settings: rawSettings, secrets: decryptedSecrets || {} },
      {
        requireApiKey: !isLoopback && !hasCustomEmbedBatch,
        defaultTimeoutSeconds: 60,
      },
    )
    : null;

  const hasDecryptedKey = Boolean(cleanString(decryptedSecrets?.embeddingApiKey));
  const migrationRequired = Boolean(v1MigrationBlocked);
  const configured = Boolean(
    hasEndpointAndModel && (hasDecryptedKey || isLoopback || hasCustomEmbedBatch || v1MigrationBlocked || v2KeyUnavailable),
  );
  const supported = Boolean(
    embeddingConfig && !migrationRequired && !v2KeyUnavailable && (hasDecryptedKey || isLoopback || hasCustomEmbedBatch),
  );

  /** @type {string | null} */
  let reasonCode = null;
  if (migrationRequired) {
    reasonCode = 'SECRET_MIGRATION_REQUIRED';
  } else if (v2KeyUnavailable && hasEndpointAndModel) {
    reasonCode = 'SECRET_KEY_UNAVAILABLE';
  } else if (!configured || !supported) {
    reasonCode = 'EMBEDDING_NOT_CONFIGURED';
  }

  const embeddingModelKey = embeddingConfig
    ? buildEmbeddingModelKey(embeddingConfig)
    : (hasEndpointAndModel
      ? buildEmbeddingModelKey({
        baseUrl: embeddingBaseUrl,
        model: embeddingModel,
        dimensions: rawSettings.embeddingDimensions,
      })
      : null);

  return {
    runtime: {
      configured,
      supported,
      migrationRequired,
      embeddingModelKey,
      ragSourceMode,
      pdfjsAvailable,
      extractorVersion: MINERU_RAG_EXTRACTOR_VERSION,
      reasonCode,
      secretStatus: {
        configured: projection.secretStatus.configured,
        supported: projection.secretStatus.supported,
        migrationRequired: projection.secretStatus.migrationRequired,
      },
    },
    internal: {
      embeddingConfig,
      embeddingBatchSize: rawSettings.embeddingBatchSize,
      embeddingConcurrency: rawSettings.ragEmbeddingConcurrency,
      vectorQuantization: cleanString(rawSettings.ragVectorQuantization) || undefined,
      mineruCacheDir,
      ragSourceMode,
    },
  };
}

/**
 * Resolve execution mode (`'lexical' | 'hybrid'`) for a requested `indexMode`.
 * Throws structured `OperationError` when `'auto'` or `'hybrid'` cannot execute.
 *
 * @param {string} requestedMode
 * @param {ReturnType<typeof inspectIndexingRuntime>} inspected
 * @returns {'lexical' | 'hybrid'}
 */
function resolveExecutionIndexMode(requestedMode, inspected) {
  const mode = cleanString(requestedMode).toLowerCase() || 'auto';
  if (!VALID_INDEX_MODES.includes(mode)) {
    throw createOperationError(
      'INVALID_INDEX_MODE',
      `indexMode must be one of: ${VALID_INDEX_MODES.join(', ')} (got: ${requestedMode})`,
      { indexMode: requestedMode },
    );
  }

  if (mode === 'lexical') {
    return 'lexical';
  }

  if (inspected.runtime.migrationRequired) {
    throw createOperationError(
      'SECRET_MIGRATION_REQUIRED',
      'Stored API keys use legacy Electron safeStorage encryption (enc:v1:) that cannot be decrypted in headless Node/MCP mode. Open PaperQuay desktop once to migrate secrets to enc:v2:, or pass indexMode: "lexical" to build a zero-cost FTS5 lexical index.',
      {
        indexMode: mode,
        runtime: {
          configured: inspected.runtime.configured,
          supported: inspected.runtime.supported,
          migrationRequired: true,
        },
        suggestedFallback: 'lexical',
      },
    );
  }

  if (!inspected.runtime.configured || !inspected.runtime.supported || !inspected.internal.embeddingConfig) {
    const code = inspected.runtime.reasonCode === 'SECRET_KEY_UNAVAILABLE'
      ? 'SECRET_KEY_UNAVAILABLE'
      : 'EMBEDDING_NOT_CONFIGURED';
    throw createOperationError(
      code,
      code === 'SECRET_KEY_UNAVAILABLE'
        ? 'Embedding is configured, but the local encryption key file (PaperQuay-secrets.key) is missing or unreadable. Re-save API keys in PaperQuay Settings, or pass indexMode: "lexical" to build a zero-cost FTS5 lexical index.'
        : 'Embedding API is not configured for vector indexing. Configure Embedding Base URL, Model, and API Key in PaperQuay Settings, or pass indexMode: "lexical" to build a zero-cost FTS5 full-text + document outline index.',
      {
        indexMode: mode,
        runtime: {
          configured: inspected.runtime.configured,
          supported: inspected.runtime.supported,
          migrationRequired: inspected.runtime.migrationRequired,
        },
        suggestedFallback: 'lexical',
      },
    );
  }

  return 'hybrid';
}

/**
 * Deadlock-free read-only fencing verification suitable for calling INSIDE
 * `rag.sqlite` write transactions while `sourceBarrier` holds `BEGIN IMMEDIATE`
 * on `library.sqlite` via another connection.
 *
 * Mirrors `crossProcessLease.assertFencingToken` error codes identically without
 * issuing DDL (`CREATE TABLE IF NOT EXISTS`).
 *
 * @param {any} libDb
 * @param {{ leaseKey: string; ownerId: string; fencingToken: number; nowMs?: number }} opts
 */
function assertFencingTokenReadOnly(libDb, opts) {
  const nowMs = opts.nowMs ?? Date.now();
  const row = libDb.prepare(`
    SELECT lease_key, job_kind, owner_id, fencing_token, acquired_at, heartbeat_at, expires_at, released_at
    FROM cross_process_job_leases
    WHERE lease_key = ?
  `).get(opts.leaseKey);

  if (!row) {
    throw createOperationError(
      'LEASE_NOT_FOUND',
      `No active lease found for ${opts.leaseKey}`,
      { leaseKey: opts.leaseKey, expectedFencingToken: opts.fencingToken },
    );
  }
  const currentToken = Number(row.fencing_token);
  if (currentToken !== opts.fencingToken) {
    throw createOperationError(
      'FENCING_TOKEN_STALE',
      `Fencing token mismatch for ${opts.leaseKey} (expected ${opts.fencingToken}, current ${currentToken})`,
      {
        leaseKey: opts.leaseKey,
        expectedFencingToken: opts.fencingToken,
        currentFencingToken: currentToken,
        currentOwnerId: row.owner_id,
      },
    );
  }
  if (row.owner_id !== opts.ownerId) {
    throw createOperationError(
      'LEASE_OWNER_MISMATCH',
      `Lease ${opts.leaseKey} is owned by ${row.owner_id}, not ${opts.ownerId}`,
      {
        leaseKey: opts.leaseKey,
        expectedOwnerId: opts.ownerId,
        currentOwnerId: row.owner_id,
        fencingToken: currentToken,
      },
    );
  }
  if (row.released_at !== null) {
    throw createOperationError(
      'LEASE_RELEASED',
      `Lease ${opts.leaseKey} (token ${opts.fencingToken}) has already been released`,
      { leaseKey: opts.leaseKey, fencingToken: currentToken, releasedAt: Number(row.released_at) },
    );
  }
  if (Number(row.expires_at) <= nowMs) {
    throw createOperationError(
      'LEASE_EXPIRED',
      `Lease ${opts.leaseKey} (token ${opts.fencingToken}) expired at ${row.expires_at}`,
      { leaseKey: opts.leaseKey, fencingToken: currentToken, expiresAt: Number(row.expires_at), nowMs },
    );
  }
}

/**
 * @param {string} jsonPath
 * @returns {Record<string, any> | null}
 */
function readMatchingRepairPatch(jsonPath) {
  try {
    const stat = fs.statSync(jsonPath);
    if (!stat.isFile()) return null;
    const sourceSignature = `${path.basename(jsonPath)}:${stat.mtimeMs}:${stat.size}`;
    const patchPath = path.join(path.dirname(jsonPath), PDFJS_REPAIR_PATCH_FILENAME);
    const patchStat = fs.statSync(patchPath);
    if (!patchStat.isFile() || patchStat.size > 10 * 1024 * 1024) return null;
    const patch = JSON.parse(fs.readFileSync(patchPath, 'utf8'));
    return patch?.schemaVersion === PDFJS_REPAIR_PATCH_SCHEMA_VERSION
      && patch.sourceSignature === sourceSignature
      ? patch
      : null;
  } catch {
    return null;
  }
}

/**
 * @param {string} dataDir
 * @param {string} jsonPath
 * @returns {Record<string, any>}
 */
function readMineruParseEdits(dataDir, jsonPath) {
  if (!dataDir || !jsonPath) return {};
  try {
    const { parseEditFilePath, sanitizeParseEdits } = loadParseEditCommands();
    const cacheDir = path.dirname(jsonPath);
    const parseKeys = cacheDir && cacheDir !== jsonPath ? [cacheDir, jsonPath] : [jsonPath];
    for (const parseKey of parseKeys) {
      let editPath;
      try {
        editPath = parseEditFilePath({ dataDir }, parseKey);
      } catch {
        continue;
      }
      if (!fs.existsSync(editPath)) continue;
      const editFile = JSON.parse(fs.readFileSync(editPath, 'utf8'));
      return sanitizeParseEdits(editFile?.blocks).blocks || {};
    }
  } catch {
    return {};
  }
  return {};
}

/**
 * Load cached MinerU blocks, optional repair patch, user edits, and `full.md` for a paper.
 *
 * @param {{
 *   cacheRoot: string;
 *   dataDir: string;
 *   paperId: string;
 *   title: string;
 *   sourceRevision: number;
 * }} input
 */
function loadMineruCacheForPaper({ cacheRoot, dataDir, paperId, title, sourceRevision }) {
  if (!cacheRoot) return null;
  const itemKey = canonicalPaperId(paperId);
  const seenDirs = new Set();
  /** @type {any[]} */
  const candidateCaches = [];

  for (const workspaceId of [`native-library:${itemKey}`, itemKey]) {
    const item = { workspaceId, itemKey, title, sourceRevision };
    for (const candidate of buildMineruCachePathCandidates(cacheRoot, item)) {
      if (seenDirs.has(candidate.directory)) continue;
      seenDirs.add(candidate.directory);
      candidateCaches.push(candidate);
    }
  }

  for (const cachePaths of candidateCaches) {
    for (const jsonPath of getMineruJsonPathCandidates(cachePaths)) {
      if (!fs.existsSync(jsonPath)) continue;
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
      } catch {
        continue;
      }

      const rawBlocks = flattenRawMineruJsonToBlocks(parsed);
      const patch = readMatchingRepairPatch(jsonPath);
      const edits = readMineruParseEdits(dataDir, jsonPath);

      /** @type {any[]} */
      const blocks = [];
      let maxPageIndex = -1;
      for (const block of rawBlocks) {
        /** @type {any} */
        let effective = block;
        if (patch) {
          const patched = applyPdfjsRepairPatchToBlocks([effective], patch, { pageIndex: effective.pageIndex })[0];
          if (patched) {
            effective = { ...effective, content: patched.content };
          }
        }
        const edit = edits[effective.blockId];
        if (edit?.deleted) continue;
        if (typeof edit?.text === 'string' && edit.text.trim()) {
          effective = { ...effective, textOverride: edit.text.trim() };
        }
        if (Number.isInteger(effective.pageIndex) && effective.pageIndex > maxPageIndex) {
          maxPageIndex = effective.pageIndex;
        }
        blocks.push(effective);
      }

      if (blocks.length === 0) continue;

      let markdownText = '';
      if (cachePaths.markdownPath && fs.existsSync(cachePaths.markdownPath)) {
        try {
          markdownText = fs.readFileSync(cachePaths.markdownPath, 'utf8');
        } catch {
          markdownText = '';
        }
      }
      if (!markdownText.trim()) {
        markdownText = buildMineruDocumentText(blocks);
      }

      return {
        blocks,
        markdownText,
        mineruHeadings: buildMineruHeadings(blocks),
        tableBboxes: buildMineruTableBboxes(blocks),
        pageCount: maxPageIndex >= 0 ? maxPageIndex + 1 : null,
        cacheDir: cachePaths.directory,
        sourceFile: path.basename(jsonPath),
      };
    }
  }

  return null;
}

/**
 * Resolve a paper's primary original PDF attachment and verify live file presence.
 * @param {any} paper
 * @param {string} storageDir
 */
function resolvePrimaryPdfAttachment(paper, storageDir) {
  const attachments = Array.isArray(paper?.attachments) ? paper.attachments : [];
  const originalPdfs = attachments.filter(
    (att) => att && (!att.kind || att.kind === 'pdf' || String(att.kind).trim() === ''),
  );
  const ambiguous = paper?.sourceStatus === 'ambiguous' || originalPdfs.length > 1;
  if (ambiguous) {
    return {
      ambiguous: true,
      attachment: null,
      filePath: null,
      exists: false,
      originalCount: originalPdfs.length,
    };
  }

  const primaryId = cleanString(paper?.primaryAttachmentId);
  const primary = (primaryId ? originalPdfs.find((att) => att.id === primaryId) : null)
    || (originalPdfs.length === 1 ? originalPdfs[0] : null);

  if (!primary) {
    return {
      ambiguous: false,
      attachment: null,
      filePath: null,
      exists: false,
      originalCount: originalPdfs.length,
    };
  }

  const candidates = [];
  if (cleanString(primary.storedPath)) {
    candidates.push(cleanString(primary.storedPath));
  }
  if (storageDir && cleanString(primary.relativePath)) {
    candidates.push(path.join(storageDir, cleanString(primary.relativePath)));
  }

  for (const candidate of candidates) {
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile() && stat.size > 0) {
        return {
          ambiguous: false,
          attachment: primary,
          filePath: candidate,
          exists: true,
          originalCount: originalPdfs.length,
        };
      }
    } catch {
      // try next candidate
    }
  }

  return {
    ambiguous: false,
    attachment: primary,
    filePath: candidates[0] || null,
    exists: false,
    originalCount: originalPdfs.length,
  };
}

/**
 * Extract full PDF text & outline using streaming `pdfMetadataCommands.createPdfReader`.
 * Runs strictly outside any SQLite transaction and checks `AbortSignal` between page batches.
 *
 * @param {{
 *   pdfPath: string;
 *   appPaths: { dataDir: string };
 *   librarySettings: Record<string, any>;
 *   signal?: AbortSignal;
 * }} input
 */
async function extractPdfDocumentTextAndOutline({ pdfPath, appPaths, librarySettings, signal }) {
  if (signal?.aborted) {
    throw createOperationError('ABORTED', 'Indexing aborted before PDF text extraction');
  }

  const resolvedPdfPath = path.resolve(pdfPath);
  const pathPolicy = createPathPolicy({
    appPaths,
    store: {
      loadSettings: () => librarySettings || {},
      isKnownAttachmentLocation: (/** @type {string} */ candidate) =>
        path.resolve(candidate).toLowerCase() === resolvedPdfPath.toLowerCase(),
    },
  });
  const reader = createPdfReader({ appPaths, pathPolicy });

  /** @type {Array<{ pageNumber: number; text: string }>} */
  const allPages = [];
  let startPage = 1;
  let totalPageCount = 0;

  while (true) {
    if (signal?.aborted) {
      throw createOperationError('ABORTED', 'Indexing aborted during PDF text extraction');
    }
    const batch = await reader.extractTextPages({
      path: resolvedPdfPath,
      startPage,
      maxPages: PDF_STREAM_PAGE_BATCH,
    });
    totalPageCount = Number(batch.pageCount) || totalPageCount;
    for (const page of batch.pages || []) {
      allPages.push({ pageNumber: page.pageNumber, text: page.text });
    }
    if (!batch.hasMore || !batch.pages || batch.pages.length === 0 || batch.endPage >= totalPageCount) {
      break;
    }
    startPage = batch.endPage + 1;
  }

  /** @type {any[]} */
  let pdfOutline = [];
  if (!signal?.aborted) {
    try {
      const outlineResult = await reader.extractOutline({ path: resolvedPdfPath });
      if (Array.isArray(outlineResult?.outline)) {
        pdfOutline = outlineResult.outline;
      }
      if (!totalPageCount && Number.isInteger(outlineResult?.pageCount)) {
        totalPageCount = outlineResult.pageCount;
      }
    } catch {
      pdfOutline = [];
    }
  }

  return {
    pageCount: totalPageCount,
    pdfDocumentText: formatPdfPagesAsDocumentText(allPages),
    pdfOutline,
  };
}

/**
 * Determine whether an already-stored index entry satisfies the requested mode without rebuild.
 *
 * @param {any} currentStatus
 * @param {{
 *   sourceType: 'mineru-markdown' | 'pdf-text';
 *   sourceSignature: string;
 *   extractorVersion: string | null;
 *   chunkCount: number;
 *   executionMode: 'lexical' | 'hybrid';
 *   embeddingModelKey: string;
 *   force: boolean;
 * }} target
 */
function isSourceAlreadySatisfied(currentStatus, target) {
  if (target.force || !currentStatus) return false;
  if (currentStatus.sourceSignature !== target.sourceSignature) return false;

  if (target.executionMode === 'lexical') {
    if (currentStatus.status === 'ready') {
      if (target.sourceType === 'mineru-markdown' && target.extractorVersion && currentStatus.extractorVersion !== target.extractorVersion) {
        return false;
      }
      return true;
    }
    if (isLexicalOnlyEntry(currentStatus)) {
      if (target.sourceType === 'mineru-markdown' && target.extractorVersion && currentStatus.extractorVersion !== target.extractorVersion) {
        return false;
      }
      return Number(currentStatus.chunkCount) >= target.chunkCount;
    }
    return false;
  }

  // Hybrid mode requires full ready vectors matching the active embedding model.
  if (currentStatus.status !== 'ready') return false;
  if (currentStatus.embeddingModelKey !== target.embeddingModelKey) return false;
  if (Number(currentStatus.indexedChunkCount) < target.chunkCount) return false;
  if (target.sourceType === 'mineru-markdown' && target.extractorVersion && currentStatus.extractorVersion !== target.extractorVersion) {
    return false;
  }
  return true;
}

/**
 * Execute two-phase batch indexing for a list of papers in pure Node.
 *
 * @param {{
 *   appPaths: { dataDir: string; configPath: string; libraryDatabasePath: string; ragDatabasePath: string };
 *   paperIds: string[];
 *   indexMode?: 'auto' | 'lexical' | 'hybrid';
 *   sourcePreference?: 'mineru-preferred' | 'mineru-markdown' | 'pdf-text' | 'hybrid';
 *   force?: boolean;
 *   enableBeforeIndex?: boolean;
 *   resumePaused?: boolean;
 *   expectedSourceRevision?: number;
 *   expectedPrimaryAttachmentId?: string | null;
 *   cursor?: number;
 *   timeBudgetMs?: number | null;
 *   enforceTimeBudget?: boolean;
 *   leaseTtlMs?: number;
 *   intentTtlMs?: number;
 *   ownerId?: string;
 *   externalWriteSource?: string;
 *   signal?: AbortSignal;
 *   onProgress?: (event: ReturnType<typeof createProgressEvent>) => void;
 *   libraryStore?: any;
 *   embedBatchFn?: (texts: string[], config: Record<string, any>, extra?: { signal?: AbortSignal }) => Promise<number[][]>;
 *   extractPdfFn?: typeof extractPdfDocumentTextAndOutline;
 *   onBeforeRagCommit?: (info: { paperId: string; leaseKey: string; fencingToken: number; ownerId: string; phase: string }) => void;
 * }} options
 */
async function indexPapersBatch(options) {
  const startedAt = Date.now();
  const appPaths = options.appPaths;
  if (!appPaths?.dataDir || !appPaths?.libraryDatabasePath || !appPaths?.ragDatabasePath) {
    throw createOperationError('INVALID_ARGUMENT', 'appPaths with dataDir, libraryDatabasePath, and ragDatabasePath is required');
  }

  const requestedMode = cleanString(options.indexMode).toLowerCase() || 'auto';
  const inspected = inspectIndexingRuntime(appPaths, { embedBatchFn: options.embedBatchFn });
  const executionMode = resolveExecutionIndexMode(requestedMode, inspected);

  const sourcePreference = cleanString(options.sourcePreference)
    || inspected.internal.ragSourceMode
    || 'mineru-preferred';
  if (!VALID_SOURCE_PREFERENCES.includes(sourcePreference)) {
    throw createOperationError(
      'INVALID_SOURCE_PREFERENCE',
      `sourcePreference must be one of: ${VALID_SOURCE_PREFERENCES.join(', ')} (got: ${options.sourcePreference})`,
      { sourcePreference: options.sourcePreference },
    );
  }

  const force = options.force === true;
  const enableBeforeIndex = options.enableBeforeIndex === true;
  const resumePaused = options.resumePaused === true;
  const signal = options.signal;
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
  const externalWriteSource = cleanString(options.externalWriteSource) || 'mcp';
  const leaseTtlMs = Number.isFinite(Number(options.leaseTtlMs)) && Number(options.leaseTtlMs) > 0
    ? Math.floor(Number(options.leaseTtlMs))
    : DEFAULT_LEASE_TTL_MS;
  const intentTtlMs = Number.isFinite(Number(options.intentTtlMs)) && Number(options.intentTtlMs) > 0
    ? Math.floor(Number(options.intentTtlMs))
    : DEFAULT_INTENT_TTL_MS;
  const ownerId = cleanString(options.ownerId) || createProcessOwnerId();
  const embedBatchFn = typeof options.embedBatchFn === 'function' ? options.embedBatchFn : embedTexts;
  const extractPdfFn = typeof options.extractPdfFn === 'function' ? options.extractPdfFn : extractPdfDocumentTextAndOutline;

  const enforceTimeBudget = options.enforceTimeBudget !== false && options.timeBudgetMs !== null;
  const rawBudget = Number(options.timeBudgetMs);
  const timeBudgetMs = enforceTimeBudget
    ? Math.max(
      MIN_TIME_BUDGET_MS,
      Math.min(MAX_TIME_BUDGET_MS, Number.isFinite(rawBudget) && rawBudget > 0 ? Math.floor(rawBudget) : DEFAULT_TIME_BUDGET_MS),
    )
    : Infinity;

  const allPaperIds = [...new Set((Array.isArray(options.paperIds) ? options.paperIds : []).map(canonicalPaperId).filter(Boolean))];
  const cursor = Number.isSafeInteger(options.cursor) && Number(options.cursor) >= 0 ? Number(options.cursor) : 0;
  const sliceIds = allPaperIds.slice(cursor);

  const ownsLibraryStore = !options.libraryStore;
  const libraryStore = options.libraryStore || loadLibraryStoreModule().createLibraryStore(appPaths);
  /** @type {any} */
  let ragStore = null;

  /** @param {'started' | 'progress' | 'result' | 'error'} type @param {Record<string, unknown>} payload */
  const emit = (type, payload) => {
    if (!onProgress) return;
    try {
      onProgress(createProgressEvent(type, payload));
    } catch {
      // Observer failures must not abort indexing.
    }
  };

  /** @type {Array<Record<string, any>>} */
  const results = [];
  let succeeded = 0;
  let unchanged = 0;
  let skipped = 0;
  let failed = 0;
  let cancelled = 0;
  let enabledRagCount = 0;
  let resumedPausedCount = 0;
  let totalChunksIndexed = 0;
  let mutatedRag = false;
  let mutatedLibrary = false;
  /** @type {null | 'TIME_BUDGET_REACHED' | 'AUTH_OR_BILLING_ERROR' | 'ABORTED'} */
  let stoppedReason = null;
  /** @type {{ code: string; status: number | null; message: string } | null} */
  let fatalAuthStop = null;
  let processedFromSlice = 0;

  try {
    const libDb = typeof libraryStore.getDatabase === 'function' ? libraryStore.getDatabase() : null;
    if (!libDb) {
      throw createOperationError('LIBRARY_UNAVAILABLE', 'Library SQLite database handle is unavailable');
    }

    ensureCrossProcessLeaseSchema(libDb);
    reconcileStaleIntents(libDb);

    // MCP/CLI writable ragStore MUST disable orphan staging cleanup and background vector backfill.
    ragStore = createRagStore(appPaths, {
      skipOrphanStagingCleanup: true,
      deferVectorBackfill: true,
    });

    const librarySettings = typeof libraryStore.loadSettings === 'function'
      ? libraryStore.loadSettings()
      : (libraryStore.load()?.settings || {});
    const storageDir = cleanString(librarySettings.storageDir) || path.join(appPaths.dataDir, 'paperquay-data');
    const mineruCacheDir = inspected.internal.mineruCacheDir;
    const embeddingConfig = inspected.internal.embeddingConfig;
    const embeddingModelKey = executionMode === 'lexical'
      ? LEXICAL_ONLY_MODEL_KEY
      : buildEmbeddingModelKey(embeddingConfig);

    emit('started', {
      indexMode: requestedMode,
      resolvedIndexMode: executionMode,
      sourcePreference,
      totalMatched: allPaperIds.length,
      cursor,
      remainingCount: sliceIds.length,
    });

    for (let idx = 0; idx < sliceIds.length; idx += 1) {
      const paperId = sliceIds[idx];

      if (signal?.aborted) {
        stoppedReason = 'ABORTED';
        cancelled += sliceIds.length - idx;
        break;
      }

      if (fatalAuthStop) {
        stoppedReason = 'AUTH_OR_BILLING_ERROR';
        break;
      }

      if (idx > 0 && enforceTimeBudget && Date.now() - startedAt >= timeBudgetMs) {
        stoppedReason = 'TIME_BUDGET_REACHED';
        break;
      }

      processedFromSlice += 1;
      const paper = libraryStore.getPaper(paperId);
      if (!paper) {
        failed += 1;
        results.push({
          paperId,
          title: null,
          status: 'failed',
          ragIndexStatus: 'none',
          sourceType: null,
          chunkCount: 0,
          indexedChunkCount: 0,
          ragEnabledChanged: false,
          resumedPaused: false,
          reason: 'PAPER_NOT_FOUND',
          errorCode: 'PAPER_NOT_FOUND',
          errorMessage: `Paper does not exist: ${paperId}`,
        });
        continue;
      }

      const paperTitle = cleanString(paper.title) || paperId;
      const primaryInfo = resolvePrimaryPdfAttachment(paper, storageDir);
      if (primaryInfo.ambiguous) {
        skipped += 1;
        results.push({
          paperId,
          title: paperTitle,
          status: 'skipped',
          ragIndexStatus: 'ambiguous',
          sourceType: null,
          chunkCount: 0,
          indexedChunkCount: 0,
          ragEnabledChanged: false,
          resumedPaused: false,
          reason: 'MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW',
          errorCode: null,
          errorMessage: 'Paper has multiple original PDF attachments (source_status = ambiguous); resolve primary PDF before indexing.',
        });
        continue;
      }

      const needsEnableRag = paper.ragEnabled === false;
      let ragEnabledChanged = false;
      if (needsEnableRag && !enableBeforeIndex) {
        skipped += 1;
        results.push({
          paperId,
          title: paperTitle,
          status: 'skipped',
          ragIndexStatus: 'excluded',
          sourceType: null,
          chunkCount: 0,
          indexedChunkCount: 0,
          ragEnabledChanged: false,
          resumedPaused: false,
          reason: 'RAG_DISABLED',
          errorCode: null,
          errorMessage: 'Paper is excluded from RAG (ragEnabled=false). Pass enableBeforeIndex: true to enable and index.',
        });
        continue;
      }

      const sourceRevision = Number.isInteger(paper.sourceRevision) ? Number(paper.sourceRevision) : 0;
      const primaryAttachmentId = paper.primaryAttachmentId ?? primaryInfo.attachment?.id ?? null;

      if (
        options.expectedSourceRevision !== undefined &&
        options.expectedSourceRevision !== null &&
        sourceRevision !== options.expectedSourceRevision
      ) {
        skipped += 1;
        results.push({
          paperId,
          title: paperTitle,
          status: 'skipped',
          ragIndexStatus: 'stale',
          sourceType: null,
          chunkCount: 0,
          indexedChunkCount: 0,
          ragEnabledChanged,
          resumedPaused: false,
          reason: 'SOURCE_REVISION_MISMATCH',
          errorCode: 'STALE_SOURCE',
          errorMessage: `Source revision changed (expected ${options.expectedSourceRevision}, actual ${sourceRevision}).`,
        });
        continue;
      }

      if (
        options.expectedPrimaryAttachmentId !== undefined &&
        options.expectedPrimaryAttachmentId !== null &&
        primaryAttachmentId !== options.expectedPrimaryAttachmentId
      ) {
        skipped += 1;
        results.push({
          paperId,
          title: paperTitle,
          status: 'skipped',
          ragIndexStatus: 'stale',
          sourceType: null,
          chunkCount: 0,
          indexedChunkCount: 0,
          ragEnabledChanged,
          resumedPaused: false,
          reason: 'PRIMARY_ATTACHMENT_MISMATCH',
          errorCode: 'STALE_SOURCE',
          errorMessage: 'Primary attachment changed before indexing started.',
        });
        continue;
      }

      const isPaused = Boolean(paper.sourcePaused);
      let allowResumeRebuild = false;
      if (isPaused) {
        if (!resumePaused) {
          // Ordinary force: true MUST NEVER pass rebuild: true to unpause a paused source.
          skipped += 1;
          results.push({
            paperId,
            title: paperTitle,
            status: 'skipped',
            ragIndexStatus: 'paused',
            sourceType: null,
            chunkCount: 0,
            indexedChunkCount: 0,
            ragEnabledChanged,
            resumedPaused: false,
            reason: 'SOURCE_PAUSED',
            errorCode: null,
            errorMessage: 'PDF source is paused. Pass resumePaused: true to verify and resume indexing.',
          });
          continue;
        }
        if (!primaryAttachmentId || !primaryInfo.exists) {
          skipped += 1;
          results.push({
            paperId,
            title: paperTitle,
            status: 'skipped',
            ragIndexStatus: 'paused',
            sourceType: null,
            chunkCount: 0,
            indexedChunkCount: 0,
            ragEnabledChanged,
            resumedPaused: false,
            reason: 'PAUSED_SOURCE_UNVERIFIABLE',
            errorCode: 'NO_PRIMARY_PDF',
            errorMessage: 'Cannot resume paused paper because its primary PDF attachment is missing or unreadable.',
          });
          continue;
        }
        allowResumeRebuild = true;
      }

      const leaseKey = `rag:index:${paperId}`;
      const lease = acquireJobLease(libDb, {
        leaseKey,
        jobKind: 'rag-index',
        ownerId,
        ttlMs: leaseTtlMs,
        metadata: { paperId, indexMode: executionMode, sourceRevision },
      });

      if (!lease.acquired) {
        skipped += 1;
        results.push({
          paperId,
          title: paperTitle,
          status: 'skipped',
          ragIndexStatus: 'pending',
          sourceType: null,
          chunkCount: 0,
          indexedChunkCount: 0,
          ragEnabledChanged,
          resumedPaused: false,
          reason: 'LEASE_HELD',
          errorCode: 'LEASE_HELD',
          errorMessage: `Another indexing process currently holds the lease for ${paperId}.`,
        });
        continue;
      }

      /** @type {any} */
      let intent = null;
      let intentClosed = false;

      const closeIntent = (/** @type {'completed' | 'failed' | 'cancelled'} */ terminalStatus, /** @type {string | null} */ errorCode = null, /** @type {string | null} */ errorMessage = null) => {
        if (!intent || intentClosed) return;
        try {
          transitionIndexIntent(libDb, {
            intentId: intent.intentId,
            nextStatus: terminalStatus,
            ownerId,
            fencingToken: lease.fencingToken,
            errorCode,
            errorMessage,
            verifyLease: terminalStatus === 'completed',
          });
          intentClosed = true;
        } catch {
          // Intent may already have been superseded or reconciled.
        }
      };

      const makeFencingCheck = (/** @type {string} */ phase) => () => {
        if (typeof options.onBeforeRagCommit === 'function') {
          options.onBeforeRagCommit({
            paperId,
            leaseKey,
            fencingToken: lease.fencingToken,
            ownerId,
            phase,
          });
        }
        assertFencingTokenReadOnly(libDb, {
          leaseKey,
          ownerId,
          fencingToken: lease.fencingToken,
        });
      };

      try {
        intent = createIndexIntent(libDb, {
          leaseKey,
          paperId,
          ownerId,
          fencingToken: lease.fencingToken,
          sourceRevision,
          primaryAttachmentId,
          indexMode: executionMode,
          dedupeKey: `${paperId}:${sourceRevision}:${executionMode}`,
          ttlMs: intentTtlMs,
        });

        emit('progress', {
          paperId,
          title: paperTitle,
          phase: 'preparing',
          completed: idx,
          total: sliceIds.length,
        });

        // Step 1 (OUTSIDE transactions): Load MinerU cache and/or stream PDF text.
        const wantMineru = sourcePreference === 'mineru-preferred'
          || sourcePreference === 'mineru-markdown'
          || sourcePreference === 'hybrid';
        const wantPdf = sourcePreference === 'mineru-preferred'
          || sourcePreference === 'pdf-text'
          || sourcePreference === 'hybrid';

        const mineruData = wantMineru
          ? loadMineruCacheForPaper({
            cacheRoot: mineruCacheDir,
            dataDir: appPaths.dataDir,
            paperId,
            title: paperTitle,
            sourceRevision,
          })
          : null;

        let pdfData = null;
        const needPdfExtraction = wantPdf && (sourcePreference !== 'mineru-preferred' || !mineruData);
        if (needPdfExtraction && primaryInfo.exists && primaryInfo.filePath) {
          pdfData = await extractPdfFn({
            pdfPath: primaryInfo.filePath,
            appPaths,
            librarySettings,
            signal,
          });
        }

        // Decouple lightweight PDF outline & conditional Tier 2 printed TOC extraction from full-text
        // PDF extraction: even in `mineru-preferred` mode, extract bookmarks/TOC strictly OUTSIDE transactions.
        let extractedStructure = null;
        if (!signal?.aborted && (primaryInfo.exists || mineruData)) {
          try {
            extractedStructure = await extractStructureInputsForDocument({
              pdfPath: primaryInfo.exists && primaryInfo.filePath ? primaryInfo.filePath : null,
              mineruBlocks: mineruData?.blocks ?? null,
              mineruHeadings: mineruData?.mineruHeadings ?? null,
              tableBboxes: mineruData?.tableBboxes ?? null,
              pageCount: mineruData?.pageCount ?? pdfData?.pageCount ?? null,
              appPaths,
              signal,
            });
          } catch {
            extractedStructure = null;
          }
        }

        if (signal?.aborted) {
          closeIntent('cancelled', 'ABORTED', 'Cancelled during content extraction');
          cancelled += 1;
          stoppedReason = 'ABORTED';
          results.push({
            paperId,
            title: paperTitle,
            status: 'cancelled',
            ragIndexStatus: 'none',
            sourceType: null,
            chunkCount: 0,
            indexedChunkCount: 0,
            ragEnabledChanged,
            resumedPaused: false,
            reason: 'ABORTED',
            errorCode: 'ABORTED',
            errorMessage: 'Indexing was cancelled.',
          });
          break;
        }

        const prepared = prepareRagDocument({
          documentKey: paperId,
          title: paperTitle,
          ragSourceMode: sourcePreference,
          mineruBlocks: mineruData?.blocks ?? [],
          mineruDocumentText: mineruData?.markdownText ?? '',
          pdfDocumentText: pdfData?.pdfDocumentText ?? '',
        });

        if (prepared.sources.length === 0) {
          closeIntent('failed', 'NO_INDEXABLE_CONTENT', 'No extractable MinerU or PDF text found.');
          skipped += 1;
          results.push({
            paperId,
            title: paperTitle,
            status: 'skipped',
            ragIndexStatus: 'none',
            sourceType: null,
            chunkCount: 0,
            indexedChunkCount: 0,
            ragEnabledChanged,
            resumedPaused: false,
            reason: primaryInfo.exists ? 'NO_EXTRACTABLE_TEXT' : 'NO_PRIMARY_PDF',
            errorCode: null,
            errorMessage: primaryInfo.exists
              ? 'PDF contains no extractable text layer and no MinerU cache exists; run MinerU OCR parse first.'
              : 'Paper has no available PDF attachment or MinerU cache.',
          });
          continue;
        }

        // Renew lease before entering prepared phase.
        renewJobLease(libDb, { leaseKey, ownerId, fencingToken: lease.fencingToken, ttlMs: leaseTtlMs });
        assertFencingToken(libDb, { leaseKey, ownerId, fencingToken: lease.fencingToken });
        transitionIndexIntent(libDb, {
          intentId: intent.intentId,
          nextStatus: 'prepared',
          ownerId,
          fencingToken: lease.fencingToken,
          ttlMs: intentTtlMs,
          payload: {
            sources: prepared.sources.map((src) => ({
              sourceType: src.sourceType,
              chunkCount: src.chunks.length,
              sourceSignature: src.sourceSignature,
            })),
          },
        });

        // Re-check paper revision/attachment before writing RAG DB.
        const freshPaper = libraryStore.getPaper(paperId);
        if (!freshPaper) {
          throw createOperationError('PAPER_NOT_FOUND', `Paper was deleted during indexing: ${paperId}`);
        }
        const freshRevision = Number.isInteger(freshPaper.sourceRevision) ? Number(freshPaper.sourceRevision) : 0;
        const freshPrimaryId = freshPaper.primaryAttachmentId ?? null;
        if (freshRevision !== sourceRevision || (primaryAttachmentId && freshPrimaryId && freshPrimaryId !== primaryAttachmentId)) {
          throw createOperationError(
            'STALE_SOURCE',
            `Paper source changed during indexing (revision ${sourceRevision} -> ${freshRevision})`,
          );
        }

        // Only flip rag_enabled=1 after all preflight checks, lease acquisition, content extraction,
        // and source revision checks succeed so skipped/rejected papers are never mutated.
        if (needsEnableRag && freshPaper.ragEnabled === false) {
          libraryStore.setPapersRagEnabled([paperId], true);
          ragEnabledChanged = true;
          enabledRagCount += 1;
          mutatedLibrary = true;
        }

        let paperIndexedAnySource = false;
        let paperChunkCount = 0;
        let paperVectorizedCount = 0;
        /** @type {string[]} */
        const indexedSourceTypes = [];
        const docPageCount = extractedStructure?.pageCount ?? mineruData?.pageCount ?? pdfData?.pageCount ?? null;
        const effectivePdfOutline =
          Array.isArray(pdfData?.pdfOutline) && pdfData.pdfOutline.length > 0
            ? pdfData.pdfOutline
            : (Array.isArray(extractedStructure?.pdfOutline) && extractedStructure.pdfOutline.length > 0
              ? extractedStructure.pdfOutline
              : undefined);
        const docType = normalizeDocType(paper.itemType, undefined, {
          title: paperTitle,
          isbn: paper.isbn,
          publisher: paper.publisher,
          institution: paper.institution,
          reportNumber: paper.reportNumber,
          pageCount: docPageCount,
        });
        const structureInputs = {
          pdfOutline: effectivePdfOutline,
          printedToc: extractedStructure?.printedToc ?? undefined,
          tocPageRanges: extractedStructure?.tocPageRanges?.length ? extractedStructure.tocPageRanges : undefined,
          mineruHeadings: extractedStructure?.mineruHeadings ?? mineruData?.mineruHeadings,
          tableBboxes: extractedStructure?.tableBboxes ?? mineruData?.tableBboxes,
          pageCount: docPageCount,
          itemType: paper.itemType,
          isbn: paper.isbn,
          publisher: paper.publisher,
          institution: paper.institution,
          reportNumber: paper.reportNumber,
          docType,
        };

        for (const source of prepared.sources) {
          const currentStatus = allowResumeRebuild
            ? null
            : ragStore.getDocumentIndexStatus({
              documentKey: paperId,
              sourceType: source.sourceType,
            });

          if (
            !allowResumeRebuild &&
            isSourceAlreadySatisfied(currentStatus, {
              sourceType: source.sourceType,
              sourceSignature: source.sourceSignature,
              extractorVersion: source.extractorVersion,
              chunkCount: source.chunks.length,
              executionMode,
              embeddingModelKey,
              force,
            })
          ) {
            paperChunkCount += source.chunks.length;
            paperVectorizedCount += Number(currentStatus?.indexedChunkCount) || 0;
            indexedSourceTypes.push(source.sourceType);
            continue;
          }

          const sourceWriteHeader = {
            documentKey: paperId,
            title: paperTitle,
            sourceType: source.sourceType,
            sourceSignature: source.sourceSignature,
            embeddingModelKey,
            totalChunkCount: source.chunks.length,
            extractorVersion: source.extractorVersion,
            generationId: source.sourceSignature,
            ragSourceMode: sourcePreference,
            sourceRevision,
            ...(primaryAttachmentId ? { primaryAttachmentId } : {}),
            ...(allowResumeRebuild ? { rebuild: true } : {}),
            ...(inspected.internal.vectorQuantization ? { quantization: inspected.internal.vectorQuantization } : {}),
          };

          // Phase 1: Lexical FTS5 + document outline tree write (with in-transaction fencing check).
          const lexicalResult = ragStore.indexDocumentLexical({
            ...sourceWriteHeader,
            embeddingDimension: 0,
            chunks: source.chunks.map((chunk) => ({
              ...chunk,
              textVersion: source.sourceSignature,
            })),
            ...structureInputs,
            fencingCheck: makeFencingCheck('lexical'),
          });

          paperIndexedAnySource = true;
          mutatedRag = true;
          paperChunkCount += source.chunks.length;
          indexedSourceTypes.push(source.sourceType);

          emit('progress', {
            paperId,
            title: paperTitle,
            sourceType: source.sourceType,
            phase: executionMode === 'lexical' ? 'lexical-only' : 'lexical-ready',
            chunkCount: source.chunks.length,
            reusedChunkCount: Array.isArray(lexicalResult?.reusedChunkIds) ? lexicalResult.reusedChunkIds.length : 0,
            completed: idx,
            total: sliceIds.length,
          });

          if (executionMode === 'lexical') {
            continue;
          }

          // Phase 2: AIMD vector embedding OUTSIDE SQLite transactions, then attach in short fenced transactions.
          const pendingIdSet = new Set(Array.isArray(lexicalResult?.pendingChunkIds) ? lexicalResult.pendingChunkIds : []);
          const pendingChunks = source.chunks.filter((chunk) => pendingIdSet.has(chunk.chunkId));
          let attachedCount = Number(lexicalResult?.indexedChunkCount) || 0;

          try {
            if (pendingChunks.length > 0 && embeddingConfig) {
              const providerProfile = resolveEmbeddingProviderProfile({
                baseUrl: embeddingConfig.baseUrl,
                model: embeddingConfig.model,
                batchSizeOverride: inspected.internal.embeddingBatchSize,
                concurrencyOverride: inspected.internal.embeddingConcurrency,
              });
              const batches = packEmbeddingBatches(pendingChunks, {
                maxItems: providerProfile.batchSize,
                maxTokensPerBatch: providerProfile.maxTokensPerBatch,
                getText: (chunk) => chunk.text,
              });
              const aimdController = createEmbeddingAimdController({
                initialConcurrency: providerProfile.concurrency,
                maxConcurrency: providerProfile.maxConcurrency,
              });

              await runConcurrentEmbeddingBatches({
                batches,
                aimdController,
                signal,
                runBatch: async (batch, _batchIndex, ctx) => {
                  if (ctx.signal?.aborted) {
                    throw createOperationError('ABORTED', 'Embedding cancelled');
                  }
                  const texts = batch.map((chunk) => chunk.text);
                  const vectors = await embedBatchFn(texts, embeddingConfig, { signal: ctx.signal });
                  if (!Array.isArray(vectors) || vectors.length !== batch.length) {
                    throw createOperationError(
                      'EMBEDDING_INCOMPLETE',
                      `Embedding service returned ${Array.isArray(vectors) ? vectors.length : 0} vectors for ${batch.length} chunks`,
                    );
                  }
                  return batch.map((chunk, i) => ({
                    chunkId: chunk.chunkId,
                    embedding: vectors[i],
                  }));
                },
                onBatchComplete: async (vectorItems) => {
                  if (signal?.aborted) {
                    throw createOperationError('ABORTED', 'Embedding cancelled before attach');
                  }
                  renewJobLease(libDb, { leaseKey, ownerId, fencingToken: lease.fencingToken, ttlMs: leaseTtlMs });
                  const attachRes = ragStore.attachChunkVectors({
                    documentKey: paperId,
                    title: paperTitle,
                    sourceType: source.sourceType,
                    sourceSignature: source.sourceSignature,
                    embeddingModelKey,
                    totalChunkCount: source.chunks.length,
                    extractorVersion: source.extractorVersion,
                    deferDocumentVectorRebuild: true,
                    sourceRevision,
                    ...(primaryAttachmentId ? { primaryAttachmentId } : {}),
                    ...(inspected.internal.vectorQuantization ? { quantization: inspected.internal.vectorQuantization } : {}),
                    fencingCheck: makeFencingCheck('attach-vectors'),
                    chunks: vectorItems,
                  });
                  attachedCount = Number(attachRes?.indexedChunkCount) || (attachedCount + vectorItems.length);
                  emit('progress', {
                    paperId,
                    title: paperTitle,
                    sourceType: source.sourceType,
                    phase: 'embedding',
                    indexedChunkCount: attachedCount,
                    totalChunkCount: source.chunks.length,
                    completed: idx,
                    total: sliceIds.length,
                  });
                },
              });
            }

            // Finalize vectors & rebuild document-level pooled vector.
            renewJobLease(libDb, { leaseKey, ownerId, fencingToken: lease.fencingToken, ttlMs: leaseTtlMs });
            ragStore.finalizeDocumentIndex({
              documentKey: paperId,
              title: paperTitle,
              sourceType: source.sourceType,
              sourceSignature: source.sourceSignature,
              embeddingModelKey,
              totalChunkCount: source.chunks.length,
              extractorVersion: source.extractorVersion,
              expectedChunkIds: source.chunks.map((chunk) => chunk.chunkId),
              ...structureInputs,
              structurePolicy: 'reuse-if-current',
              ragSourceMode: sourcePreference,
              sourceRevision,
              ...(primaryAttachmentId ? { primaryAttachmentId } : {}),
              fencingCheck: makeFencingCheck('finalize'),
            });
          } catch (phase2Error) {
            // B-P2-1: Record terminal 'failed' status + last_error in rag_indexes on non-abort
            // Phase 2 embedding/finalization failures so the source never stays stuck in 'pending'.
            if (!isAbortError(phase2Error, signal) && typeof ragStore.reportFailure === 'function') {
              const sanitizedPhase2 = sanitizeErrorForExternal(phase2Error);
              const phase2Code = sanitizedPhase2?.code;
              const isLeaseOrSourceConflict = phase2Code === 'LEASE_LOST'
                || phase2Code === 'FENCING_TOKEN_MISMATCH'
                || phase2Code === 'FENCING_LOST'
                || phase2Code === 'STALE_SOURCE'
                || phase2Code === 'PAPER_NOT_FOUND';
              if (!isLeaseOrSourceConflict) {
                try {
                  await Promise.resolve(ragStore.reportFailure({
                    documentKey: paperId,
                    title: paperTitle,
                    sourceType: source.sourceType,
                    sourceSignature: source.sourceSignature,
                    embeddingModelKey,
                    totalChunkCount: source.chunks.length,
                    extractorVersion: source.extractorVersion,
                    errorMessage: sanitizedPhase2.message,
                    sourceRevision,
                    ...(primaryAttachmentId ? { primaryAttachmentId } : {}),
                  }));
                } catch {
                  // Best-effort status recording; never mask the underlying Phase 2 error.
                }
              }
            }
            throw phase2Error;
          }
          paperVectorizedCount += source.chunks.length;
        }

        // Transition intent: prepared -> rag_committed -> completed
        transitionIndexIntent(libDb, {
          intentId: intent.intentId,
          nextStatus: 'rag_committed',
          ownerId,
          fencingToken: lease.fencingToken,
          ttlMs: intentTtlMs,
          payload: {
            indexedSources: indexedSourceTypes,
            chunkCount: paperChunkCount,
            vectorizedCount: paperVectorizedCount,
          },
        });
        transitionIndexIntent(libDb, {
          intentId: intent.intentId,
          nextStatus: 'completed',
          ownerId,
          fencingToken: lease.fencingToken,
        });
        intentClosed = true;

        if (allowResumeRebuild && paperIndexedAnySource) {
          resumedPausedCount += 1;
        }

        if (paperIndexedAnySource) {
          succeeded += 1;
          totalChunksIndexed += paperChunkCount;
        } else {
          unchanged += 1;
        }

        const finalStatus = executionMode === 'lexical' ? 'lexical-only' : 'ready';
        results.push({
          paperId,
          title: paperTitle,
          status: paperIndexedAnySource ? 'indexed' : 'unchanged',
          ragIndexStatus: finalStatus,
          sourceType: indexedSourceTypes[0] || null,
          sourceTypes: indexedSourceTypes,
          chunkCount: paperChunkCount,
          indexedChunkCount: paperVectorizedCount,
          ragEnabledChanged,
          resumedPaused: allowResumeRebuild && paperIndexedAnySource,
          reason: paperIndexedAnySource ? null : 'ALREADY_INDEXED',
          errorCode: null,
          errorMessage: null,
        });
      } catch (error) {
        if (isAbortError(error, signal)) {
          closeIntent('cancelled', 'ABORTED', 'Indexing aborted by caller');
          cancelled += 1;
          stoppedReason = 'ABORTED';
          results.push({
            paperId,
            title: paperTitle,
            status: 'cancelled',
            ragIndexStatus: 'pending',
            sourceType: null,
            chunkCount: 0,
            indexedChunkCount: 0,
            ragEnabledChanged,
            resumedPaused: false,
            reason: 'ABORTED',
            errorCode: 'ABORTED',
            errorMessage: 'Indexing was cancelled.',
          });
          break;
        }

        const sanitized = sanitizeErrorForExternal(error);
        const authCheck = classifyAuthOrBillingError(error);
        const errorCode = authCheck.isAuthOrBilling ? authCheck.code : sanitized.code;

        closeIntent('failed', errorCode, sanitized.message);
        failed += 1;
        results.push({
          paperId,
          title: paperTitle,
          status: 'failed',
          ragIndexStatus: 'failed',
          sourceType: null,
          chunkCount: 0,
          indexedChunkCount: 0,
          ragEnabledChanged,
          resumedPaused: false,
          reason: errorCode,
          errorCode,
          errorMessage: sanitized.message,
        });

        emit('error', {
          paperId,
          title: paperTitle,
          code: errorCode,
          message: sanitized.message,
        });

        if (authCheck.isAuthOrBilling) {
          fatalAuthStop = {
            code: authCheck.code,
            status: authCheck.status,
            message: sanitized.message,
          };
          stoppedReason = 'AUTH_OR_BILLING_ERROR';
          break;
        }
      } finally {
        if (!intentClosed && intent) {
          closeIntent('failed', 'INDEX_INTERRUPTED', 'Intent closed in finally block');
        }
        try {
          releaseJobLease(libDb, { leaseKey, ownerId, fencingToken: lease.fencingToken });
        } catch {
          // Lease may already have expired or been superseded.
        }
      }
    }

    if (mutatedRag) {
      try {
        recordExternalWrite(appPaths.dataDir, 'rag', { source: externalWriteSource });
      } catch (error) {
        console.warn('[PaperQuay] Failed to record external rag write:', error);
      }
    }
    if (mutatedLibrary) {
      try {
        recordExternalWrite(appPaths.dataDir, 'library', { source: externalWriteSource });
      } catch (error) {
        console.warn('[PaperQuay] Failed to record external library write:', error);
      }
    }

    const nextIndex = cursor + processedFromSlice;
    const hasMore = nextIndex < allPaperIds.length && stoppedReason !== 'AUTH_OR_BILLING_ERROR' && stoppedReason !== 'ABORTED';
    const nextCursor = hasMore ? nextIndex : null;
    const elapsedMs = Date.now() - startedAt;

    const output = {
      indexMode: requestedMode,
      resolvedIndexMode: executionMode,
      sourcePreference,
      runtime: {
        configured: inspected.runtime.configured,
        supported: inspected.runtime.supported,
        migrationRequired: inspected.runtime.migrationRequired,
        pdfjsAvailable: inspected.runtime.pdfjsAvailable,
        embeddingModelKey: inspected.runtime.embeddingModelKey,
      },
      summary: {
        totalMatched: allPaperIds.length,
        processed: processedFromSlice,
        succeeded,
        unchanged,
        skipped,
        failed,
        cancelled,
        enabledRagCount,
        resumedPausedCount,
        totalChunksIndexed,
        elapsedMs,
      },
      stoppedReason,
      ...(fatalAuthStop ? { authStopDetail: fatalAuthStop } : {}),
      results,
      cursor,
      nextCursor,
      hasMore,
      remainingCount: Math.max(0, allPaperIds.length - nextIndex),
    };

    emit('result', {
      summary: output.summary,
      stoppedReason: output.stoppedReason,
      nextCursor: output.nextCursor,
    });

    return output;
  } finally {
    try {
      ragStore?.close();
    } catch {}
    if (ownsLibraryStore) {
      try {
        libraryStore?.close();
      } catch {}
    }
  }
}

/**
 * Create a headless `pdfRebuildRunner` suitable for injecting into
 * `PaperQuayKnowledgeService` so attachment lifecycle `rebuild: true` commits
 * execute real two-phase indexing (auto hybrid when embedding is configured,
 * otherwise lexical-only FTS5 + document outline) and unpause `source_paused`.
 *
 * @param {{
 *   appPaths: { dataDir: string; configPath: string; libraryDatabasePath: string; ragDatabasePath: string };
 *   getLibraryStore?: () => any;
 *   embedBatchFn?: (texts: string[], config: Record<string, any>, extra?: { signal?: AbortSignal }) => Promise<number[][]>;
 *   embedFn?: (text: string, config: Record<string, any>) => Promise<number[]>;
 *   externalWriteSource?: string;
 * }} deps
 */
function createPdfRebuildRunner(deps) {
  return async function runPdfRebuild(request) {
    const paperId = canonicalPaperId(request?.paperId);
    if (!paperId) {
      return { accepted: false, status: 'not-started', taskId: null, reason: 'INVALID_PAPER_ID' };
    }
    const taskId = cleanString(request?.operationId) || `rebuild_${crypto.randomBytes(6).toString('hex')}`;
    const inspected = inspectIndexingRuntime(deps.appPaths, { embedBatchFn: deps.embedBatchFn });
    // Rebuild runs full hybrid when embedding is configured & supported; otherwise falls back to lexical-only so attachment rebuilds always index FTS5 & unpause.
    const indexMode = inspected.runtime.supported ? 'auto' : 'lexical';
    const embedBatchFn = typeof deps.embedBatchFn === 'function'
      ? deps.embedBatchFn
      : (typeof deps.embedFn === 'function'
        ? async (/** @type {string[]} */ texts, /** @type {Record<string, any>} */ cfg) => {
          /** @type {number[][]} */
          const out = [];
          for (const text of texts) {
            out.push(await deps.embedFn(text, cfg));
          }
          return out;
        }
        : undefined);

    const libraryStore = typeof deps.getLibraryStore === 'function' ? deps.getLibraryStore() : undefined;
    try {
      const batchResult = await indexPapersBatch({
        appPaths: deps.appPaths,
        libraryStore,
        paperIds: [paperId],
        indexMode,
        force: true,
        resumePaused: true,
        expectedSourceRevision: Number.isInteger(request?.sourceRevision) ? Number(request.sourceRevision) : undefined,
        expectedPrimaryAttachmentId: request?.primaryAttachmentId !== undefined ? request.primaryAttachmentId : undefined,
        enforceTimeBudget: false,
        externalWriteSource: deps.externalWriteSource || 'mcp',
        embedBatchFn,
      });

      const entry = batchResult.results[0];
      if (!entry) {
        return { accepted: true, status: 'failed', taskId, reason: 'REBUILD_EMPTY_RESULT' };
      }
      if (entry.status === 'indexed' || entry.status === 'unchanged') {
        return {
          accepted: true,
          status: 'succeeded',
          taskId,
          reason: null,
        };
      }
      return {
        accepted: true,
        status: 'failed',
        taskId,
        reason: entry.errorCode || entry.reason || 'REBUILD_FAILED',
      };
    } catch (error) {
      const sanitized = sanitizeErrorForExternal(error);
      return {
        accepted: true,
        status: 'failed',
        taskId,
        reason: sanitized.code || 'REBUILD_RUNNER_FAILED',
      };
    }
  };
}

module.exports = {
  DEFAULT_INTENT_TTL_MS,
  DEFAULT_LEASE_TTL_MS,
  DEFAULT_TIME_BUDGET_MS,
  LEXICAL_ONLY_MODEL_KEY,
  MAX_TIME_BUDGET_MS,
  MIN_TIME_BUDGET_MS,
  VALID_INDEX_MODES,
  VALID_SOURCE_PREFERENCES,
  assertFencingTokenReadOnly,
  classifyAuthOrBillingError,
  createPdfRebuildRunner,
  extractPdfDocumentTextAndOutline,
  indexPapersBatch,
  inspectIndexingRuntime,
  loadMineruCacheForPaper,
  resolveExecutionIndexMode,
  resolvePrimaryPdfAttachment,
};
