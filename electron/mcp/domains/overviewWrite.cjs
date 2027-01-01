'use strict';

/**
 * Batch D1 Long-Document Overview domain (3 tools):
 * - `estimate_document_overview` (RO, zero LLM calls)
 * - `generate_document_overview` (W · Class A, supports single/batch, `async: true`, cancellation)
 * - `export_overview_to_note` (W · Class A, writes via `noteStore.cjs`, preserves `paperquay://anchor/<id>` & ADR-0002)
 *
 * Reuses pure-Node `electron/backend/rag/overview.cjs` with strict ADR-0003 exclusion,
 * cross-process leases, zero plaintext secret overrides, and external error sanitization.
 */

const fs = require('node:fs');
const { canonicalPaperId, paperIdCandidates } = require('../../../src/shared/paperIdentity.cjs');
const { createOperationError, createProgressEvent, defineOperation } = require('../../core/operationCatalog.cjs');
const { sanitizeErrorForExternal, stripSensitiveMineruFields } = require('../../shared/mcpSecretGuard.cjs');
const {
  acquireJobLease,
  createProcessOwnerId,
  ensureCrossProcessLeaseSchema,
  releaseJobLease,
} = require('../../shared/crossProcessLease.cjs');
const {
  estimateDocumentOverview: estimateOverviewCore,
  exportOverviewToNote: exportOverviewToNoteCore,
  generateDocumentOverview: generateOverviewCore,
} = require('../../backend/rag/overview.cjs');
const { createRagStore } = require('../../backend/ragStore.cjs');
const { createNoteStore } = require('../../backend/noteStore.cjs');
const { recordExternalWrite } = require('../../backend/externalWriteMarker.cjs');
const {
  AES_SECRET_PREFIX,
  SAFE_STORAGE_SECRET_PREFIX,
  resolveReaderConfigSecrets,
} = require('../../backend/secretStorage.cjs');
const { cleanString, getTableColumns, slimNote } = require('./shared.cjs');
const { isBackupRestorePending, startAsyncJob } = require('./indexJobs.cjs');

const ALLOW_WHILE_APP_RUNNING_SCHEMA = {
  type: 'boolean',
  description:
    'Allow a checked parallel write while the PaperQuay desktop app is running (default false). Optional when autonomous parallel write mode is enabled.',
  default: false,
};

const FORBIDDEN_LLM_OVERRIDE_KEYS = Object.freeze([
  'apiKey',
  'baseUrl',
  'llmConfig',
  'authorization',
  'headers',
  'token',
]);

/**
 * Reject untrusted LLM endpoint or API key overrides from external agents.
 * @param {Record<string, any>} options
 */
function assertNoUntrustedLlmOverrides(options) {
  if (!options || typeof options !== 'object') return;
  for (const key of FORBIDDEN_LLM_OVERRIDE_KEYS) {
    if (options[key] !== undefined && options[key] !== null && options[key] !== '') {
      throw createOperationError(
        'SECRET_FIELD_FORBIDDEN',
        `Custom LLM parameter "${key}" is forbidden for external agents; PaperQuay uses desktop-configured summary/QA model settings.`,
        { field: key },
      );
    }
  }
}

/**
 * Build a strictly read-only `ragStore` shim over `service.getRagDb({ withVec: false })`
 * so `estimate_document_overview` NEVER opens a writable SQLite connection.
 *
 * @param {any} ragDb
 */
function createReadOnlyOverviewRagAdapter(ragDb) {
  if (!ragDb) {
    return {
      getDocumentOutlineTree() {
        return {
          document: null,
          nodes: [],
          totalCount: 0,
          hasMore: false,
          nextOffset: null,
          structureSource: 'none',
          structureConfidence: 0,
          isLongDocument: false,
          outlinePreferred: false,
          pageCount: 0,
          docType: 'paper',
        };
      },
      getDocumentStructureMeta() {
        return null;
      },
    };
  }

  const hasDocs = getTableColumns(ragDb, 'rag_documents').size > 0;
  const hasNodes = getTableColumns(ragDb, 'rag_nodes').size > 0;

  /**
   * Resolve stored document key & sourceType across canonical/prefixed candidates.
   * @param {string} documentKey
   * @param {string | undefined} sourceType
   */
  function resolveDocRecord(documentKey, sourceType) {
    const candidates = paperIdCandidates(documentKey);
    if (hasDocs) {
      for (const candidate of candidates) {
        const rows = sourceType
          ? ragDb.prepare('SELECT * FROM rag_documents WHERE document_key = ? AND source_type = ?').all(candidate, sourceType)
          : ragDb.prepare("SELECT * FROM rag_documents WHERE document_key = ? AND source_type != 'note'").all(candidate);
        if (rows.length > 0) {
          const chosen = rows.find((/** @type {any} */ r) => r.source_type === 'mineru-markdown')
            || rows.find((/** @type {any} */ r) => r.source_type === 'pdf-text')
            || rows[0];
          return {
            documentKey: chosen.document_key,
            sourceType: chosen.source_type,
            docRow: chosen,
          };
        }
      }
    }
    if (hasNodes) {
      for (const candidate of candidates) {
        const rows = sourceType
          ? ragDb.prepare('SELECT DISTINCT source_type FROM rag_nodes WHERE document_key = ? AND source_type = ?').all(candidate, sourceType)
          : ragDb.prepare("SELECT DISTINCT source_type FROM rag_nodes WHERE document_key = ? AND source_type != 'note'").all(candidate);
        if (rows.length > 0) {
          const chosenType = rows.find((/** @type {any} */ r) => r.source_type === 'mineru-markdown')?.source_type
            || rows.find((/** @type {any} */ r) => r.source_type === 'pdf-text')?.source_type
            || rows[0].source_type;
          return {
            documentKey: candidate,
            sourceType: chosenType,
            docRow: null,
          };
        }
      }
    }
    return null;
  }

  /** @param {any} row */
  function mapDocRow(row) {
    if (!row) return null;
    return {
      documentKey: row.document_key,
      sourceType: row.source_type,
      title: row.title ?? '',
      docType: row.doc_type ?? 'paper',
      pageCount: Number(row.page_count) || 0,
      structureSource: row.structure_source ?? 'none',
      structureConfidence: Number(row.structure_confidence) || 0,
      isLongDocument: Boolean(row.is_long_document),
      outlinePreferred: Boolean(row.outline_preferred),
      overviewStatus: row.overview_status ?? 'idle',
      overviewJson: row.overview_json ?? null,
      overviewModelKey: row.overview_model_key ?? '',
    };
  }

  return {
    getDocumentStructureMeta({ documentKey, sourceType }) {
      const resolved = resolveDocRecord(documentKey, sourceType);
      return resolved ? mapDocRow(resolved.docRow) : null;
    },
    getDocumentOutlineTree({ documentKey, sourceType, offset = 0, limit = 500 }) {
      const resolved = resolveDocRecord(documentKey, sourceType);
      if (!resolved || !hasNodes) {
        return {
          document: resolved ? mapDocRow(resolved.docRow) : null,
          nodes: [],
          totalCount: 0,
          hasMore: false,
          nextOffset: null,
          structureSource: resolved?.docRow?.structure_source ?? 'none',
          structureConfidence: Number(resolved?.docRow?.structure_confidence) || 0,
          isLongDocument: Boolean(resolved?.docRow?.is_long_document),
          outlinePreferred: Boolean(resolved?.docRow?.outline_preferred),
          pageCount: Number(resolved?.docRow?.page_count) || 0,
          docType: resolved?.docRow?.doc_type ?? 'paper',
        };
      }

      const totalCount = Number(
        ragDb.prepare('SELECT COUNT(*) AS n FROM rag_nodes WHERE document_key = ? AND source_type = ?')
          .get(resolved.documentKey, resolved.sourceType)?.n,
      ) || 0;

      const nodeRows = ragDb.prepare(`
        SELECT * FROM rag_nodes
        WHERE document_key = ? AND source_type = ?
        ORDER BY ordinal ASC, depth ASC, node_id ASC
        LIMIT ? OFFSET ?
      `).all(resolved.documentKey, resolved.sourceType, limit, offset);

      const nodes = nodeRows.map((/** @type {any} */ row) => ({
        nodeId: row.node_id,
        parentNodeId: row.parent_node_id ?? null,
        title: row.title ?? '',
        depth: Number(row.depth) || 1,
        ordinal: Number(row.ordinal) || 0,
        role: row.role ?? 'body',
        sectionPath: row.section_path ?? '',
        pageStart: row.page_start ?? null,
        pageEnd: row.page_end ?? null,
        pageStartIndex: row.page_start ?? null,
        pageEndIndex: row.page_end ?? null,
        chunkCount: Number(row.chunk_count) || 0,
        tokenEstimate: Number(row.token_estimate) || 0,
        summaryText: row.summary_text ?? '',
        summaryPreview: row.summary_text ? String(row.summary_text).slice(0, 240) : '',
        summaryStatus: row.summary_status ?? 'pending',
        summaryModelKey: row.summary_model_key ?? '',
      }));

      const nextOffset = offset + nodes.length < totalCount ? offset + nodes.length : null;
      const docMeta = mapDocRow(resolved.docRow);
      return {
        document: docMeta,
        nodes,
        totalCount,
        hasMore: nextOffset !== null,
        nextOffset,
        structureSource: docMeta?.structureSource ?? 'none',
        structureConfidence: docMeta?.structureConfidence ?? 0,
        isLongDocument: docMeta?.isLongDocument ?? false,
        outlinePreferred: docMeta?.outlinePreferred ?? false,
        pageCount: docMeta?.pageCount ?? 0,
        docType: docMeta?.docType ?? 'paper',
      };
    },
  };
}

/**
 * Resolve desktop-configured LLM settings for overview generation without exposing secrets.
 * Checks `summaryModelPresetId` / `qaActivePresetId` in `qaModelPresets` first, then `summaryBaseUrl`/`summaryModel`/`summaryApiKey`.
 *
 * @param {any} service
 * @returns {{ llmConfig: Record<string, any>; modelKey: string }}
 */
function resolveTrustedOverviewLlmConfig(service) {
  if (typeof service?.overviewChatRequestImpl === 'function' || typeof service?.chatRequestImpl === 'function') {
    const customModel = cleanString(service?.overviewModelKey) || 'test-overview-model';
    return {
      llmConfig: {
        baseUrl: 'http://127.0.0.1:0/v1',
        model: customModel,
        apiKey: '',
      },
      modelKey: customModel,
    };
  }

  const configPath = cleanString(service?.appPaths?.configPath);
  /** @type {Record<string, any>} */
  let rawConfig = {};
  if (configPath && fs.existsSync(configPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        rawConfig = parsed;
      }
    } catch {}
  }

  const rawSettings = rawConfig.settings && typeof rawConfig.settings === 'object'
    ? rawConfig.settings
    : {};
  const encryptedBlob = typeof rawConfig.secretsEncrypted === 'string'
    ? rawConfig.secretsEncrypted.trim()
    : '';
  const hasV1 = encryptedBlob.startsWith(SAFE_STORAGE_SECRET_PREFIX);
  const hasV2 = encryptedBlob.startsWith(AES_SECRET_PREFIX);

  const decryptedSecrets = resolveReaderConfigSecrets(rawConfig, service.appPaths);
  if (!decryptedSecrets && hasV1) {
    throw createOperationError(
      'SECRET_MIGRATION_REQUIRED',
      'Stored LLM credentials use legacy Electron safeStorage (enc:v1:). Open PaperQuay desktop once to migrate to enc:v2:.',
    );
  }
  if (!decryptedSecrets && hasV2) {
    throw createOperationError(
      'SECRET_KEY_UNAVAILABLE',
      'Stored LLM credentials cannot be decrypted because PaperQuay-secrets.key is missing or unreadable.',
    );
  }

  const secrets = decryptedSecrets && typeof decryptedSecrets === 'object' ? decryptedSecrets : {};
  const presets = Array.isArray(secrets.qaModelPresets) ? secrets.qaModelPresets : [];
  const preferredPresetIds = [
    cleanString(rawSettings.summaryModelPresetId),
    cleanString(rawSettings.qaActivePresetId),
  ].filter(Boolean);

  for (const presetId of preferredPresetIds) {
    const preset = presets.find((item) => item && item.id === presetId);
    if (preset && cleanString(preset.baseUrl) && cleanString(preset.model)) {
      return {
        llmConfig: {
          presetId,
          baseUrl: cleanString(preset.baseUrl),
          model: cleanString(preset.model),
          apiKey: cleanString(preset.apiKey),
          ...(cleanString(preset.apiMode) ? { apiMode: cleanString(preset.apiMode) } : {}),
        },
        modelKey: cleanString(preset.model),
      };
    }
  }

  const summaryBaseUrl = cleanString(rawSettings.summaryBaseUrl);
  const summaryModel = cleanString(rawSettings.summaryModel);
  const summaryApiKey = cleanString(secrets.summaryApiKey);
  if (summaryBaseUrl && summaryModel) {
    return {
      llmConfig: {
        baseUrl: summaryBaseUrl,
        model: summaryModel,
        apiKey: summaryApiKey,
      },
      modelKey: summaryModel,
    };
  }

  throw createOperationError(
    'LLM_NOT_CONFIGURED',
    'Summary/QA LLM is not configured in PaperQuay Settings. Configure a Summary or QA model preset in PaperQuay Settings first.',
  );
}

/**
 * Resolve stored `documentKey` for a paper inside `rag.sqlite` (`paperId` vs `native-library:<paperId>`).
 * @param {any} ragDb
 * @param {string} paperId
 * @returns {string}
 */
function resolveStoredDocumentKey(ragDb, paperId) {
  const canonical = canonicalPaperId(paperId) || cleanString(paperId);
  if (!ragDb) return canonical;
  const candidates = paperIdCandidates(canonical);
  for (const table of ['rag_documents', 'rag_nodes', 'rag_indexes']) {
    if (getTableColumns(ragDb, table).size === 0) continue;
    for (const key of candidates) {
      const hit = ragDb.prepare(`SELECT 1 FROM ${table} WHERE document_key = ? LIMIT 1`).get(key);
      if (hit) return key;
    }
  }
  return canonical;
}

/**
 * Read a paper's title read-only from `library.sqlite`.
 * @param {any} service
 * @param {string} paperId
 * @returns {string}
 */
function readPaperTitleReadOnly(service, paperId) {
  const db = typeof service?.getLibraryDb === 'function' ? service.getLibraryDb() : null;
  if (!db) return '';
  try {
    const row = db.prepare('SELECT title FROM papers WHERE id = ?').get(paperId);
    return cleanString(row?.title);
  } catch {
    return '';
  } finally {
    db.close();
  }
}

/**
 * Tool 1 (RO): `estimate_document_overview`
 * Deterministic pre-flight cost estimate for chapter overview generation (zero LLM calls, strictly read-only).
 *
 * @param {any} service
 * @param {Record<string, any>} [options]
 */
async function estimateDocumentOverviewTool(service, options = {}) {
  const rawPaperId = cleanString(options.paperId) || cleanString(options.documentKey);
  const paperId = canonicalPaperId(rawPaperId);
  if (!paperId) {
    throw createOperationError('INVALID_ARGUMENT', 'paperId is required');
  }

  const excludedIds = typeof service.getExcludedPaperIds === 'function'
    ? [...service.getExcludedPaperIds()]
    : [];

  const ragDb = service.getRagDb({ withVec: false });
  try {
    const documentKey = resolveStoredDocumentKey(ragDb, paperId);
    const ragAdapter = createReadOnlyOverviewRagAdapter(ragDb);
    const estimate = await estimateOverviewCore({
      ragStore: ragAdapter,
      documentKey,
      sourceType: cleanString(options.sourceType) || undefined,
      docType: cleanString(options.docType) || undefined,
      modelKey: cleanString(options.modelKey) || undefined,
      excludedDocumentKeys: excludedIds,
      includeCompleted: options.includeCompleted === true,
      excludeRoles: Array.isArray(options.excludeRoles) ? options.excludeRoles : undefined,
    });
    return {
      paperId,
      ...estimate,
    };
  } finally {
    ragDb?.close();
  }
}

/**
 * Execute overview generation for a single paper with cross-process lease & clean resource teardown.
 *
 * @param {{
 *   service: any;
 *   libraryStore: any;
 *   paperId: string;
 *   llmConfig: Record<string, any>;
 *   modelKey: string;
 *   options: Record<string, any>;
 *   ownerId: string;
 *   externalWriteSource: string;
 *   signal?: AbortSignal;
 *   onProgress?: (progress: Record<string, any>) => void;
 * }} params
 */
async function executeSinglePaperOverviewGeneration({
  service,
  libraryStore,
  paperId,
  llmConfig,
  modelKey,
  options,
  ownerId,
  externalWriteSource,
  signal,
  onProgress,
}) {
  if (signal?.aborted) {
    return { paperId, status: 'cancelled', reason: 'CANCELLED' };
  }
  if (isBackupRestorePending(service.appPaths.dataDir)) {
    return {
      paperId,
      status: 'cancelled',
      errorCode: 'BACKUP_RESTORE_PENDING',
      errorMessage: 'PaperQuay backup restore is pending; overview generation halted.',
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

  const excludedIds = typeof service.getExcludedPaperIds === 'function'
    ? [...service.getExcludedPaperIds()]
    : [];
  const excludedSet = new Set(excludedIds);
  if (paper.ragEnabled === false || paperIdCandidates(paperId).some((c) => excludedSet.has(c))) {
    return {
      paperId,
      title: paper.title || '',
      status: 'failed',
      errorCode: 'RAG_DOCUMENT_EXCLUDED',
      errorMessage: `Document "${paperId}" is excluded from RAG (rag_enabled = 0).`,
    };
  }

  const leaseKey = `overview:generate:${paperId}`;
  const lease = acquireJobLease(libDb, {
    leaseKey,
    jobKind: 'overview-generate',
    ownerId,
    ttlMs: 120_000,
    metadata: { paperId },
  });

  if (!lease.acquired) {
    return {
      paperId,
      title: paper.title || '',
      status: 'skipped',
      reason: 'LEASE_HELD',
      errorCode: 'LEASE_HELD',
      errorMessage: `Another job currently holds the overview generation lease for ${paperId}.`,
    };
  }

  /** @type {any} */
  let ragStore = null;
  try {
    ragStore = createRagStore(service.appPaths, {
      skipOrphanStagingCleanup: true,
      deferVectorBackfill: true,
    });
    const ragDbRo = service.getRagDb({ withVec: false });
    let documentKey = paperId;
    try {
      documentKey = resolveStoredDocumentKey(ragDbRo, paperId);
    } finally {
      ragDbRo?.close();
    }

    const res = await generateOverviewCore({
      ragStore,
      documentKey,
      sourceType: cleanString(options.sourceType) || undefined,
      docType: cleanString(options.docType) || undefined,
      paperTitle: paper.title || '',
      llmConfig,
      modelKey: cleanString(options.modelKey) || modelKey,
      responseLanguage: cleanString(options.responseLanguage) || undefined,
      concurrency: options.concurrency,
      forceRegenerate: options.forceRegenerate === true,
      signal,
      ...(typeof onProgress === 'function' ? { onProgress } : {}),
      excludedDocumentKeys: excludedIds,
      excludeRoles: Array.isArray(options.excludeRoles) ? options.excludeRoles : undefined,
      chatRequestImpl: service.overviewChatRequestImpl ?? service.chatRequestImpl,
    });

    if (res.paused || signal?.aborted) {
      return {
        paperId,
        title: paper.title || '',
        status: 'cancelled',
        overviewStatus: res.overviewStatus || 'paused',
        completedNodeCount: res.completedNodeCount,
        totalNodes: res.totalNodes,
        llmCallsUsed: res.llmCallsUsed,
        tokensUsed: res.tokensUsed,
      };
    }

    try {
      recordExternalWrite(service.appPaths.dataDir, 'rag', { source: externalWriteSource });
    } catch {}
    service.recordMutation?.();

    return {
      paperId,
      title: paper.title || '',
      status: 'succeeded',
      overviewStatus: res.overviewStatus || 'ready',
      sourceType: res.sourceType,
      docType: res.docType,
      totalNodes: res.totalNodes,
      completedNodeCount: res.completedNodeCount,
      skippedNodeCount: res.skippedNodeCount,
      llmCallsUsed: res.llmCallsUsed,
      tokensUsed: res.tokensUsed,
      overview: res.overview,
      chapters: res.chapters,
    };
  } catch (error) {
    const sanitized = sanitizeErrorForExternal(error);
    return {
      paperId,
      title: paper.title || '',
      status: signal?.aborted ? 'cancelled' : 'failed',
      errorCode: sanitized.code,
      errorMessage: sanitized.message,
    };
  } finally {
    try {
      ragStore?.close();
    } catch {}
    try {
      releaseJobLease(libDb, { leaseKey, ownerId, fencingToken: lease.fencingToken });
    } catch {}
  }
}

/**
 * Tool 2 (W · Class A · openWorldHint: true): `generate_document_overview`
 * Resumable two-layer long-document chapter overview generation. Supports single
 * `paperId` or batch `paperIds`, `async: true` via `indexJobs.cjs`, and cancellation.
 *
 * @param {any} service
 * @param {Record<string, any>} [options]
 * @param {{ signal?: AbortSignal; transport?: string; onProgress?: Function }} [ctx]
 */
async function generateDocumentOverviewTool(service, options = {}, ctx = {}) {
  assertNoUntrustedLlmOverrides(options);

  if (!service?.writeGuard && typeof service?.assertWritable === 'function') {
    service.assertWritable(options.allowWhileAppRunning === true, { writeClass: 'A' });
  }

  const rawList = Array.isArray(options.paperIds)
    ? options.paperIds
    : (cleanString(options.paperId || options.documentKey) ? [options.paperId || options.documentKey] : []);
  const paperIds = [...new Set(rawList.map(canonicalPaperId).filter(Boolean))];
  if (paperIds.length === 0) {
    throw createOperationError('INVALID_ARGUMENT', 'paperId or non-empty paperIds is required');
  }

  const { llmConfig, modelKey } = resolveTrustedOverviewLlmConfig(service);
  const libraryStore = service.getLibraryStore();
  const ownerId = createProcessOwnerId();
  const externalWriteSource = ctx?.transport === 'cli' ? 'cli' : 'mcp';

  if (options.async === true) {
    const job = startAsyncJob(service, {
      kind: 'overview-generate',
      items: paperIds.map((paperId) => ({ paperId })),
      signal: ctx?.signal ?? options.signal,
      metadata: {
        modelKey: cleanString(options.modelKey) || modelKey,
        forceRegenerate: options.forceRegenerate === true,
      },
      runItem: async ({ paperId }, { signal }) =>
        executeSinglePaperOverviewGeneration({
          service,
          libraryStore,
          paperId,
          llmConfig,
          modelKey,
          options,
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

  if (paperIds.length === 1 && !Array.isArray(options.paperIds)) {
    const singleId = paperIds[0];
    emitProgress({
      completed: 0,
      total: 1,
      currentId: singleId,
      stage: 'overview-generate',
      status: 'running',
    });
    const single = await executeSinglePaperOverviewGeneration({
      service,
      libraryStore,
      paperId: singleId,
      llmConfig,
      modelKey,
      options,
      ownerId,
      externalWriteSource,
      signal,
      onProgress: (ev) => {
        emitProgress({
          completed: Number(ev?.completed) || 0,
          total: Number(ev?.total) || 1,
          currentId: singleId,
          stage: ev?.phase ? `overview-${ev.phase}` : 'overview-generate',
          status: 'running',
          ...(ev?.currentNodeTitle ? { currentNodeTitle: ev.currentNodeTitle } : {}),
        });
      },
    });
    emitProgress({
      completed: 1,
      total: 1,
      currentId: singleId,
      stage: 'overview-generate',
      status: single.status,
      ...(single.errorCode ? { errorCode: single.errorCode } : {}),
    });
    if (single.status === 'failed' && single.errorCode) {
      throw createOperationError(single.errorCode, single.errorMessage || single.errorCode);
    }
    return {
      async: false,
      ...single,
    };
  }

  /** @type {Array<Record<string, any>>} */
  const results = [];
  let succeeded = 0;
  let skipped = 0;
  let failed = 0;
  let cancelled = 0;
  let haltedByRestore = false;

  for (let i = 0; i < paperIds.length; i += 1) {
    const paperId = paperIds[i];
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
        total: paperIds.length,
        currentId: paperId,
        stage: 'overview-generate',
        status: 'cancelled',
        reason,
      });
      continue;
    }

    emitProgress({
      completed: i,
      total: paperIds.length,
      currentId: paperId,
      stage: 'overview-generate',
      status: 'running',
    });

    const itemRes = await executeSinglePaperOverviewGeneration({
      service,
      libraryStore,
      paperId,
      llmConfig,
      modelKey,
      options,
      ownerId,
      externalWriteSource,
      signal,
      onProgress: (ev) => {
        emitProgress({
          completed: i,
          total: paperIds.length,
          currentId: paperId,
          stage: ev?.phase ? `overview-${ev.phase}` : 'overview-generate',
          status: 'running',
          nodeCompleted: Number(ev?.completed) || 0,
          nodeTotal: Number(ev?.total) || 0,
        });
      },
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
      total: paperIds.length,
      currentId: paperId,
      stage: 'overview-generate',
      status: cleanRes.status,
      ...(cleanRes.errorCode ? { errorCode: cleanRes.errorCode } : {}),
    });
  }

  return {
    async: false,
    summary: {
      total: paperIds.length,
      succeeded,
      skipped,
      failed,
      cancelled,
    },
    results,
  };
}

/**
 * Tool 3 (W · Class A): `export_overview_to_note`
 * Export a persisted long-document overview into PaperQuay's SQLite `noteStore.cjs`
 * with valid Tiptap JSON, `paperquay://anchor/<id>` links, and `noteAnchorBlock` cards (ADR-0002).
 *
 * @param {any} service
 * @param {Record<string, any>} [options]
 * @param {{ transport?: string }} [ctx]
 */
async function exportOverviewToNoteTool(service, options = {}, ctx = {}) {
  if (!service?.writeGuard && typeof service?.assertWritable === 'function') {
    service.assertWritable(options.allowWhileAppRunning === true, { writeClass: 'A' });
  }

  const rawPaperId = cleanString(options.paperId) || cleanString(options.documentKey);
  const paperId = canonicalPaperId(rawPaperId);
  if (!paperId) {
    throw createOperationError('INVALID_ARGUMENT', 'paperId is required');
  }

  const excludedIds = typeof service.getExcludedPaperIds === 'function'
    ? [...service.getExcludedPaperIds()]
    : [];

  const ragDb = service.getRagDb({ withVec: false });
  /** @type {any} */
  let noteStore = null;
  try {
    const documentKey = resolveStoredDocumentKey(ragDb, paperId);
    const ragAdapter = createReadOnlyOverviewRagAdapter(ragDb);
    const paperTitle = cleanString(options.paperTitle) || readPaperTitleReadOnly(service, paperId);

    noteStore = createNoteStore(service.appPaths);
    const exported = await exportOverviewToNoteCore({
      ragStore: ragAdapter,
      noteStore,
      paperId,
      paperTitle,
      documentKey,
      sourceType: cleanString(options.sourceType) || undefined,
      locale: cleanString(options.locale) || undefined,
      folderId: cleanString(options.folderId) || undefined,
      tags: Array.isArray(options.tags) ? options.tags : undefined,
      excludedDocumentKeys: excludedIds,
    });

    try {
      recordExternalWrite(service.appPaths.dataDir, 'notes', {
        source: ctx?.transport === 'cli' ? 'cli' : 'mcp',
      });
    } catch {}
    service.recordMutation?.();

    return {
      ok: true,
      paperId,
      noteId: exported.noteId,
      title: exported.title,
      anchorCount: exported.anchorCount,
      chapterCount: exported.chapterCount,
      note: slimNote(exported.note),
    };
  } finally {
    try {
      noteStore?.close();
    } catch {}
    try {
      ragDb?.close();
    } catch {}
  }
}

const ESTIMATE_DOCUMENT_OVERVIEW_SCHEMA = {
  type: 'object',
  required: ['paperId'],
  properties: {
    paperId: {
      type: 'string',
      description: 'Paper ID to estimate long-document overview cost for.',
    },
    sourceType: {
      type: 'string',
      enum: ['mineru-markdown', 'pdf-text'],
      description: 'Optional RAG source type override.',
    },
    docType: {
      type: 'string',
      description: 'Optional document type hint (e.g. paper, book, thesis, textbook, report).',
    },
    includeCompleted: {
      type: 'boolean',
      default: false,
      description: 'Include already-summarized nodes in the token/call estimate (as if forceRegenerate: true).',
    },
    excludeRoles: {
      type: 'array',
      items: { type: 'string' },
      description: 'Optional outline node roles to exclude (defaults to ["references", "index"]).',
    },
  },
};

const GENERATE_DOCUMENT_OVERVIEW_SCHEMA = {
  type: 'object',
  properties: {
    paperId: {
      type: 'string',
      description: 'Single paper ID to generate (or resume) a long-document chapter overview for.',
    },
    paperIds: {
      type: 'array',
      items: { type: 'string' },
      description: 'Optional batch list of paper IDs to generate overviews for.',
    },
    sourceType: {
      type: 'string',
      enum: ['mineru-markdown', 'pdf-text'],
      description: 'Optional RAG source type override.',
    },
    docType: {
      type: 'string',
      description: 'Optional document type hint (e.g. paper, book, thesis, textbook, report).',
    },
    responseLanguage: {
      type: 'string',
      description: 'Target language for generated summaries (default "Simplified Chinese").',
    },
    concurrency: {
      type: 'integer',
      minimum: 1,
      maximum: 4,
      default: 3,
      description: 'Per-paper node summary concurrency (1-4, default 3).',
    },
    forceRegenerate: {
      type: 'boolean',
      default: false,
      description: 'Ignore cached node summaries and regenerate from scratch.',
    },
    excludeRoles: {
      type: 'array',
      items: { type: 'string' },
      description: 'Optional outline node roles to exclude (defaults to ["references", "index"]).',
    },
    async: {
      type: 'boolean',
      default: false,
      description: 'Run overview generation asynchronously in the background and return a jobId immediately.',
    },
    allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA,
  },
};

const EXPORT_OVERVIEW_TO_NOTE_SCHEMA = {
  type: 'object',
  required: ['paperId'],
  properties: {
    paperId: {
      type: 'string',
      description: 'Paper ID whose persisted overview should be exported to a PaperQuay note.',
    },
    sourceType: {
      type: 'string',
      enum: ['mineru-markdown', 'pdf-text'],
      description: 'Optional RAG source type override.',
    },
    locale: {
      type: 'string',
      description: 'Note heading language locale (e.g. "zh-CN" or "en").',
    },
    folderId: {
      type: 'string',
      description: 'Optional target note folder ID.',
    },
    tags: {
      type: 'array',
      items: { type: 'string' },
      description: 'Optional additional tags to attach to the exported overview note.',
    },
    allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA,
  },
};

const OVERVIEW_WRITE_OPERATION_DEFINITIONS = Object.freeze([
  defineOperation({
    operationId: 'overview.estimate',
    domain: 'overviewWrite',
    readOnly: true,
    writeClass: 'read',
    inputSchema: ESTIMATE_DOCUMENT_OVERVIEW_SCHEMA,
    mcpMeta: {
      name: 'estimate_document_overview',
      description:
        'Read-only deterministic pre-flight token and LLM call estimator for generating a two-layer long-document chapter overview (zero network/LLM calls, ADR-0003 compliant).',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      profiles: ['full'],
    },
    cliMeta: {
      path: ['overview', 'estimate'],
      summary: 'Estimate token and call cost for generating a document overview',
      supportsJsonl: false,
    },
    handler: (ctx, input) => estimateDocumentOverviewTool(ctx.service, /** @type {Record<string, any>} */ (input || {})),
  }),
  defineOperation({
    operationId: 'overview.generate',
    domain: 'overviewWrite',
    readOnly: false,
    writeClass: 'A',
    inputSchema: GENERATE_DOCUMENT_OVERVIEW_SCHEMA,
    mcpMeta: {
      name: 'generate_document_overview',
      description:
        'Generate or resume a two-layer chapter and document overview for one or more indexed papers using desktop-configured LLM settings. Supports async: true background execution and cancellation without duplicate billing.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      profiles: ['full'],
    },
    cliMeta: {
      path: ['overview', 'generate'],
      summary: 'Generate or resume a long-document chapter overview',
      supportsJsonl: true,
    },
    handler: (ctx, input) => generateDocumentOverviewTool(ctx.service, /** @type {Record<string, any>} */ (input || {}), ctx),
  }),
  defineOperation({
    operationId: 'overview.export_note',
    domain: 'overviewWrite',
    readOnly: false,
    writeClass: 'A',
    inputSchema: EXPORT_OVERVIEW_TO_NOTE_SCHEMA,
    mcpMeta: {
      name: 'export_overview_to_note',
      description:
        'Export a persisted long-document overview into PaperQuay internal SQLite notes via noteStore.cjs with valid Tiptap JSON, paperquay://anchor/<id> links, and noteAnchorBlock cards (ADR-0002 compliant; never mutates Obsidian Vault).',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      profiles: ['full'],
    },
    cliMeta: {
      path: ['overview', 'export-note'],
      summary: 'Export a persisted document overview to an anchored PaperQuay note',
      supportsJsonl: false,
    },
    handler: (ctx, input) => exportOverviewToNoteTool(ctx.service, /** @type {Record<string, any>} */ (input || {}), ctx),
  }),
]);

const OVERVIEW_WRITE_TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'estimate_document_overview',
    domain: 'overviewWrite',
    method: 'estimateDocumentOverview',
    writeClass: 'read',
    annotations: OVERVIEW_WRITE_OPERATION_DEFINITIONS[0].mcpMeta.annotations,
    description: OVERVIEW_WRITE_OPERATION_DEFINITIONS[0].mcpMeta.description,
    inputSchema: ESTIMATE_DOCUMENT_OVERVIEW_SCHEMA,
  },
  {
    name: 'generate_document_overview',
    domain: 'overviewWrite',
    method: 'generateDocumentOverview',
    writeClass: 'A',
    conditional: true,
    annotations: OVERVIEW_WRITE_OPERATION_DEFINITIONS[1].mcpMeta.annotations,
    description: OVERVIEW_WRITE_OPERATION_DEFINITIONS[1].mcpMeta.description,
    inputSchema: GENERATE_DOCUMENT_OVERVIEW_SCHEMA,
  },
  {
    name: 'export_overview_to_note',
    domain: 'overviewWrite',
    method: 'exportOverviewToNote',
    writeClass: 'A',
    conditional: true,
    annotations: OVERVIEW_WRITE_OPERATION_DEFINITIONS[2].mcpMeta.annotations,
    description: OVERVIEW_WRITE_OPERATION_DEFINITIONS[2].mcpMeta.description,
    inputSchema: EXPORT_OVERVIEW_TO_NOTE_SCHEMA,
  },
]);

module.exports = {
  ESTIMATE_DOCUMENT_OVERVIEW_SCHEMA,
  EXPORT_OVERVIEW_TO_NOTE_SCHEMA,
  GENERATE_DOCUMENT_OVERVIEW_SCHEMA,
  OVERVIEW_WRITE_OPERATION_DEFINITIONS,
  OVERVIEW_WRITE_TOOL_DEFINITIONS,
  estimateDocumentOverview: estimateDocumentOverviewTool,
  estimateDocumentOverviewTool,
  exportOverviewToNote: exportOverviewToNoteTool,
  exportOverviewToNoteTool,
  generateDocumentOverview: generateDocumentOverviewTool,
  generateDocumentOverviewTool,
};
