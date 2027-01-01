'use strict';

const { ALL_OPERATION_SPECS, bindDomainOperations } = require('../../core/operations/index.cjs');

/**
 * Batch C (P0) RAG indexing & status governance MCP + Operation Catalog domain:
 * - `list_rag_index_statuses` (RO)
 * - `preview_batch_index_papers` (RO)
 * - `index_papers` (W · Class A)
 * - `clear_paper_rag_indexes` (W · Class A · destructive)
 *
 * Strictly read-only queries use `openReadOnlyDb`; write tools use
 * `indexPipeline.cjs` with cross-process leases, fencing checks, and
 * `{ skipOrphanStagingCleanup: true, deferVectorBackfill: true }`.
 */

const fs = require('node:fs');
const path = require('node:path');
const { canonicalPaperId } = require('../../../src/shared/paperIdentity.cjs');
const {
  aggregateRagIndexStatus,
  groupRagIndexStatuses,
  isLexicalOnlyEntry,
  needsVectorUpgrade,
} = require('../../../src/shared/ragIndexStatus.cjs');
const { MINERU_RAG_EXTRACTOR_VERSION } = require('../../../src/shared/ragIndexVersions.cjs');
const { createOperationError } = require('../../core/operationCatalog.cjs');
const { sanitizeErrorForExternal } = require('../../shared/mcpSecretGuard.cjs');
const {
  acquireJobLease,
  createProcessOwnerId,
  ensureCrossProcessLeaseSchema,
  releaseJobLease,
} = require('../../shared/crossProcessLease.cjs');
const { createRagStore } = require('../../backend/ragStore.cjs');
const { recordExternalWrite } = require('../../backend/externalWriteMarker.cjs');
const {
  DEFAULT_TIME_BUDGET_MS,
  MAX_TIME_BUDGET_MS,
  MIN_TIME_BUDGET_MS,
  VALID_INDEX_MODES,
  VALID_SOURCE_PREFERENCES,
  indexPapersBatch,
  inspectIndexingRuntime,
  loadMineruCacheForPaper,
  resolveExecutionIndexMode,
  resolvePrimaryPdfAttachment,
} = require('../../backend/rag/indexPipeline.cjs');
const {
  boundedInt,
  cleanString,
  getTableColumns,
} = require('./shared.cjs');
const { startAsyncJob } = require('./indexJobs.cjs');

const VALID_RAG_STATUS_FILTERS = new Set([
  'none',
  'lexical-only',
  'pending',
  'ready',
  'stale',
  'failed',
  'excluded',
  'paused',
  'ambiguous',
]);

const VALID_MINERU_STATUS_FILTERS = new Set(['parsed', 'missing', 'unknown']);

const VALID_SELECTION_MODES = new Set([
  'missing',
  'missing-or-stale',
  'lexical-only',
  'failed',
  'all',
]);

/**
 * Normalize string or string[] filter values against an allowed set.
 * @param {unknown} raw
 * @param {Set<string>} allowed
 * @param {string} fieldName
 * @param {(v: string) => string} [normalizer]
 * @returns {Set<string> | null}
 */
function parseFilterSet(raw, allowed, fieldName, normalizer = (v) => v.toLowerCase()) {
  if (raw === undefined || raw === null || raw === '') return null;
  const list = Array.isArray(raw) ? raw : [raw];
  /** @type {Set<string>} */
  const out = new Set();
  for (const item of list) {
    const cleaned = normalizer(cleanString(item));
    if (!cleaned) continue;
    if (!allowed.has(cleaned)) {
      throw createOperationError(
        'INVALID_ARGUMENT',
        `Unsupported ${fieldName} value: "${String(item)}". Allowed: ${[...allowed].join(', ')}`,
        { field: fieldName, value: item, allowed: [...allowed] },
      );
    }
    out.add(cleaned);
  }
  return out.size > 0 ? out : null;
}

/**
 * @param {unknown} raw
 * @returns {'parsed' | 'missing' | 'unknown'}
 */
function normalizeMineruStatusValue(raw) {
  const value = cleanString(raw).toLowerCase();
  if (value === 'parsed' || value === 'available') return 'parsed';
  if (value === 'missing') return 'missing';
  return 'unknown';
}

/**
 * Resolve category paper ID filter (system categories + user category subtree) on a read-only library DB.
 * @param {any} db
 * @param {string} categoryId
 * @returns {Set<string>}
 */
function resolveCategoryPaperIdSet(db, categoryId) {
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
 * Read all non-note rows from `rag_indexes` via a strictly read-only connection.
 * @param {any} service
 * @returns {any[]}
 */
function readAllRagIndexEntriesReadOnly(service) {
  const ragDb = service.getRagDb({ withVec: false });
  if (!ragDb) return [];
  try {
    const cols = getTableColumns(ragDb, 'rag_indexes');
    if (cols.size === 0) return [];
    const rows = ragDb.prepare(`
      SELECT
        document_key AS documentKey,
        source_type AS sourceType,
        source_signature AS sourceSignature,
        embedding_model_key AS embeddingModelKey,
        ${cols.has('embedding_dimension') ? 'embedding_dimension AS embeddingDimension,' : '0 AS embeddingDimension,'}
        ${cols.has('total_chunk_count') ? 'total_chunk_count AS totalChunkCount,' : '0 AS totalChunkCount,'}
        ${cols.has('chunk_count') ? 'chunk_count AS chunkCount,' : '0 AS chunkCount,'}
        ${cols.has('indexed_chunk_count') ? 'indexed_chunk_count AS indexedChunkCount,' : '0 AS indexedChunkCount,'}
        ${cols.has('indexed_at') ? 'indexed_at AS indexedAt,' : '0 AS indexedAt,'}
        ${cols.has('lexical_ready_at') ? 'lexical_ready_at AS lexicalReadyAt,' : 'NULL AS lexicalReadyAt,'}
        ${cols.has('status') ? 'status AS status,' : "'ready' AS status,"}
        ${cols.has('last_error') ? 'last_error AS lastError,' : 'NULL AS lastError,'}
        ${cols.has('extractor_version') ? 'extractor_version AS extractorVersion' : 'NULL AS extractorVersion'}
      FROM rag_indexes
      WHERE source_type != 'note'
    `).all();
    return rows.map((/** @type {any} */ row) => ({
      ...row,
      documentKey: canonicalPaperId(row.documentKey) || row.documentKey,
      embeddingDimension: Number(row.embeddingDimension) || 0,
      totalChunkCount: Number(row.totalChunkCount) || 0,
      chunkCount: Number(row.chunkCount) || 0,
      indexedChunkCount: Number(row.indexedChunkCount) || 0,
      indexedAt: Number(row.indexedAt) || 0,
      lexicalReadyAt: row.lexicalReadyAt === null || row.lexicalReadyAt === undefined ? null : Number(row.lexicalReadyAt),
    }));
  } finally {
    ragDb.close();
  }
}

/**
 * Load lightweight paper status snapshot from `library.sqlite` (read-only) joined with `rag.sqlite` statuses.
 *
 * @param {any} service
 * @param {{ paperIds?: string[]; categoryId?: string; ragEnabled?: boolean | null; embeddingModelKey?: string | null }} options
 */
function loadLibraryRagStatusSnapshot(service, options = {}) {
  const db = service.getLibraryDb();
  if (!db) {
    return { libraryAvailable: false, papers: [], totalPapersInLibrary: 0, storageDir: path.join(service.appPaths.dataDir, 'paperquay-data') };
  }

  try {
    const paperCols = getTableColumns(db, 'papers');
    const sourceCols = getTableColumns(db, 'paper_pdf_sources');
    const ppsCols = getTableColumns(db, 'paper_processing_status');
    const attCols = getTableColumns(db, 'attachments');
    const settingsCols = getTableColumns(db, 'library_settings');

    let storageDir = path.join(service.appPaths.dataDir, 'paperquay-data');
    if (settingsCols.size > 0) {
      try {
        const settingRow = db.prepare("SELECT value FROM library_settings WHERE key = 'storageDir'").get();
        if (settingRow && typeof settingRow.value === 'string') {
          const parsed = JSON.parse(settingRow.value);
          if (typeof parsed === 'string' && parsed.trim()) storageDir = parsed.trim();
        }
      } catch {}
    }

    const totalPapersInLibrary = Number(db.prepare('SELECT COUNT(*) AS n FROM papers').get()?.n) || 0;

    /** @type {Set<string> | null} */
    let allowedIds = null;
    if (Array.isArray(options.paperIds) && options.paperIds.length > 0) {
      allowedIds = new Set(options.paperIds.map(canonicalPaperId).filter(Boolean));
    }
    if (cleanString(options.categoryId)) {
      const catIds = resolveCategoryPaperIdSet(db, cleanString(options.categoryId));
      allowedIds = allowedIds
        ? new Set([...allowedIds].filter((id) => catIds.has(id)))
        : catIds;
    }

    const hasRagEnabled = paperCols.has('rag_enabled');
    const hasSources = sourceCols.size > 0;
    const hasSourceStatus = sourceCols.has('source_status');
    const hasPps = ppsCols.size > 0 && ppsCols.has('mineru_status');

    const rows = db.prepare(`
      SELECT
        p.id AS paperId,
        p.title AS title,
        ${hasRagEnabled ? 'p.rag_enabled AS ragEnabled,' : '1 AS ragEnabled,'}
        ${paperCols.has('item_type') ? 'p.item_type AS itemType,' : "'journalArticle' AS itemType,"}
        ${hasSources ? 'COALESCE(s.source_revision, 0) AS sourceRevision,' : '0 AS sourceRevision,'}
        ${hasSources ? 's.primary_attachment_id AS primaryAttachmentId,' : 'NULL AS primaryAttachmentId,'}
        ${hasSources ? 'COALESCE(s.source_paused, 0) AS sourcePaused,' : '0 AS sourcePaused,'}
        ${hasSourceStatus ? 's.source_status AS sourceStatus,' : 'NULL AS sourceStatus,'}
        ${hasPps ? 'pps.mineru_status AS mineruStatus,' : "'unknown' AS mineruStatus,"}
        ${hasPps && ppsCols.has('page_count') ? 'pps.page_count AS pageCount' : 'NULL AS pageCount'}
      FROM papers p
      ${hasSources ? 'LEFT JOIN paper_pdf_sources s ON s.paper_id = p.id' : ''}
      ${hasPps ? 'LEFT JOIN paper_processing_status pps ON pps.paper_id = p.id' : ''}
      ORDER BY p.sort_order ASC, p.updated_at DESC, p.id ASC
    `).all();

    /** @type {Map<string, Array<Record<string, any>>>} */
    const attachmentsByPaper = new Map();
    if (attCols.size > 0) {
      const attRows = db.prepare(`
        SELECT id, paper_id AS paperId, kind, stored_path AS storedPath, relative_path AS relativePath,
               file_size AS fileSize, missing, ${attCols.has('page_count') ? 'page_count AS pageCount' : 'NULL AS pageCount'}
        FROM attachments
        WHERE kind = 'pdf' OR kind IS NULL OR trim(kind) = ''
      `).all();
      for (const att of attRows) {
        const list = attachmentsByPaper.get(att.paperId) ?? [];
        list.push(att);
        attachmentsByPaper.set(att.paperId, list);
      }
    }

    const ragEntries = readAllRagIndexEntriesReadOnly(service);
    const groupedRag = groupRagIndexStatuses(ragEntries);
    const statusOpts = {
      extractorVersion: MINERU_RAG_EXTRACTOR_VERSION,
      ...(options.embeddingModelKey ? { embeddingModelKey: options.embeddingModelKey } : {}),
    };

    /** @type {Array<Record<string, any>>} */
    const items = [];
    for (const row of rows) {
      const paperId = canonicalPaperId(row.paperId);
      if (!paperId) continue;
      if (allowedIds !== null && !allowedIds.has(paperId)) continue;

      const ragEnabled = row.ragEnabled !== 0 && row.ragEnabled !== false;
      if (options.ragEnabled === true && !ragEnabled) continue;
      if (options.ragEnabled === false && ragEnabled) continue;

      const originalAttachments = attachmentsByPaper.get(paperId) ?? [];
      const originalPdfCount = originalAttachments.length;
      const isAmbiguous = row.sourceStatus === 'ambiguous' || originalPdfCount > 1;
      const primaryAttachmentId = isAmbiguous
        ? null
        : (cleanString(row.primaryAttachmentId) || (originalPdfCount === 1 ? originalAttachments[0].id : null));
      const sourceStatus = isAmbiguous
        ? 'ambiguous'
        : (cleanString(row.sourceStatus) || (primaryAttachmentId ? 'single' : 'missing'));
      const sourcePaused = Boolean(row.sourcePaused);
      const sourceRevision = Number(row.sourceRevision) || 0;
      const mineruStatus = normalizeMineruStatusValue(row.mineruStatus);

      const sources = /** @type {any[]} */ (groupedRag[paperId] ?? []);
      const baseRagStatus = aggregateRagIndexStatus(sources, statusOpts);
      /** @type {string} */
      let effectiveStatus = baseRagStatus;
      if (isAmbiguous) {
        effectiveStatus = 'ambiguous';
      } else if (!ragEnabled) {
        effectiveStatus = 'excluded';
      } else if (sourcePaused) {
        effectiveStatus = 'paused';
      }

      const upgradeNeeded = Boolean(
        options.embeddingModelKey && needsVectorUpgrade(sources, { embeddingModelKey: options.embeddingModelKey }),
      );

      items.push({
        paperId,
        title: row.title || '',
        itemType: row.itemType || 'journalArticle',
        ragEnabled,
        ragIndexStatus: effectiveStatus,
        rawRagIndexStatus: baseRagStatus,
        needsVectorUpgrade: upgradeNeeded,
        mineruStatus,
        sourceStatus,
        sourcePaused,
        sourceRevision,
        primaryAttachmentId,
        pageCount: Number(row.pageCount) || Number(originalAttachments[0]?.pageCount) || null,
        originalAttachments,
        sources: sources.map((entry) => ({
          sourceType: entry.sourceType,
          status: isLexicalOnlyEntry(entry) ? 'lexical-only' : entry.status,
          embeddingModelKey: entry.embeddingModelKey,
          embeddingDimension: entry.embeddingDimension,
          chunkCount: entry.chunkCount,
          totalChunkCount: entry.totalChunkCount,
          indexedChunkCount: entry.indexedChunkCount,
          lexicalReadyAt: entry.lexicalReadyAt,
          indexedAt: entry.indexedAt,
          extractorVersion: entry.extractorVersion,
          lastError: entry.lastError,
        })),
      });
    }

    return { libraryAvailable: true, papers: items, totalPapersInLibrary, storageDir };
  } finally {
    db.close();
  }
}

/**
 * Tool 1 (RO): `list_rag_index_statuses`
 * Inventory RAG indexing and MinerU parsing statuses across the library with
 * sanitized 3-boolean runtime diagnostics (`configured`, `supported`, `migrationRequired`).
 *
 * @param {any} service
 * @param {Record<string, any>} [options]
 */
function listRagIndexStatuses(service, options = {}) {
  const statusFilter = parseFilterSet(options.status, VALID_RAG_STATUS_FILTERS, 'status');
  const mineruFilter = parseFilterSet(
    options.mineruStatus,
    VALID_MINERU_STATUS_FILTERS,
    'mineruStatus',
    (v) => normalizeMineruStatusValue(v),
  );
  const ragEnabledFilter = typeof options.ragEnabled === 'boolean' ? options.ragEnabled : null;
  const cursor = boundedInt(options.cursor ?? options.offset, 0, 0, 1_000_000);
  const limit = boundedInt(options.limit, 100, 1, 500);

  const inspected = inspectIndexingRuntime(service.appPaths, { embedBatchFn: service.embedBatchFn });
  const snapshot = loadLibraryRagStatusSnapshot(service, {
    paperIds: Array.isArray(options.paperIds) ? options.paperIds : undefined,
    categoryId: cleanString(options.categoryId) || undefined,
    ragEnabled: ragEnabledFilter,
    embeddingModelKey: inspected.runtime.embeddingModelKey,
  });

  /** @type {Record<string, number>} */
  const countsByStatus = {
    ready: 0,
    'lexical-only': 0,
    pending: 0,
    stale: 0,
    failed: 0,
    none: 0,
    excluded: 0,
    paused: 0,
    ambiguous: 0,
  };
  /** @type {Record<string, number>} */
  const mineruCounts = { parsed: 0, missing: 0, unknown: 0 };

  const filtered = [];
  for (const item of snapshot.papers) {
    if (statusFilter && !statusFilter.has(item.ragIndexStatus)) continue;
    if (mineruFilter && !mineruFilter.has(item.mineruStatus)) continue;
    countsByStatus[item.ragIndexStatus] = (countsByStatus[item.ragIndexStatus] || 0) + 1;
    mineruCounts[item.mineruStatus] = (mineruCounts[item.mineruStatus] || 0) + 1;
    filtered.push(item);
  }

  const page = filtered.slice(cursor, cursor + limit).map((item) => ({
    paperId: item.paperId,
    title: item.title,
    ragEnabled: item.ragEnabled,
    ragIndexStatus: item.ragIndexStatus,
    needsVectorUpgrade: item.needsVectorUpgrade,
    mineruStatus: item.mineruStatus,
    sourceStatus: item.sourceStatus,
    sourcePaused: item.sourcePaused,
    sourceRevision: item.sourceRevision,
    primaryAttachmentId: item.primaryAttachmentId,
    sources: item.sources,
  }));

  const hasMore = cursor + page.length < filtered.length;
  return {
    available: snapshot.libraryAvailable,
    runtime: {
      configured: inspected.runtime.configured,
      supported: inspected.runtime.supported,
      migrationRequired: inspected.runtime.migrationRequired,
      pdfjsAvailable: inspected.runtime.pdfjsAvailable,
      embeddingModelKey: inspected.runtime.embeddingModelKey,
      ragSourceMode: inspected.runtime.ragSourceMode,
      extractorVersion: inspected.runtime.extractorVersion,
    },
    summary: {
      totalPapersInLibrary: snapshot.totalPapersInLibrary,
      matchedPapers: filtered.length,
      countsByStatus,
      mineruCounts,
    },
    items: page,
    total: page.length,
    matchedTotal: filtered.length,
    cursor,
    limit,
    hasMore,
    nextCursor: hasMore ? cursor + page.length : null,
  };
}

/**
 * Check whether an item matches `selectionMode` for batch indexing.
 * @param {Record<string, any>} item
 * @param {string} selectionMode
 * @param {'lexical' | 'hybrid' | 'unavailable'} resolvedMode
 * @param {boolean} force
 */
function matchesSelectionMode(item, selectionMode, resolvedMode, force) {
  if (force || selectionMode === 'all') return true;
  const raw = item.rawRagIndexStatus;
  if (selectionMode === 'missing') {
    return raw === 'none';
  }
  if (selectionMode === 'lexical-only') {
    return raw === 'lexical-only';
  }
  if (selectionMode === 'failed') {
    return raw === 'failed';
  }
  // 'missing-or-stale'
  if (raw === 'none' || raw === 'stale' || raw === 'failed' || raw === 'pending') {
    return true;
  }
  if (raw === 'lexical-only' && resolvedMode === 'hybrid') {
    return true;
  }
  return false;
}

/**
 * Tool 2 (RO): `preview_batch_index_papers`
 * Optional dry-run assessment of candidate papers, skip reasons, estimated chunks,
 * and resolved index mode. Never a mandatory precondition for `index_papers`.
 *
 * @param {any} service
 * @param {Record<string, any>} [options]
 */
function previewBatchIndexPapers(service, options = {}) {
  const requestedMode = cleanString(options.indexMode).toLowerCase() || 'auto';
  if (!VALID_INDEX_MODES.includes(requestedMode)) {
    throw createOperationError(
      'INVALID_INDEX_MODE',
      `indexMode must be one of: ${VALID_INDEX_MODES.join(', ')} (got: ${options.indexMode})`,
    );
  }

  const explicitPaperIds = Array.isArray(options.paperIds)
    ? [...new Set(options.paperIds.map(canonicalPaperId).filter(Boolean))]
    : [];
  const defaultSelection = explicitPaperIds.length > 0 ? 'all' : 'missing-or-stale';
  const selectionMode = cleanString(options.selectionMode).toLowerCase() || defaultSelection;
  if (!VALID_SELECTION_MODES.has(selectionMode)) {
    throw createOperationError(
      'INVALID_ARGUMENT',
      `selectionMode must be one of: ${[...VALID_SELECTION_MODES].join(', ')}`,
    );
  }

  const inspected = inspectIndexingRuntime(service.appPaths, { embedBatchFn: service.embedBatchFn });
  const sourcePreference = cleanString(options.sourcePreference) || inspected.internal.ragSourceMode || 'mineru-preferred';
  if (!VALID_SOURCE_PREFERENCES.includes(sourcePreference)) {
    throw createOperationError(
      'INVALID_SOURCE_PREFERENCE',
      `sourcePreference must be one of: ${VALID_SOURCE_PREFERENCES.join(', ')}`,
    );
  }

  /** @type {'lexical' | 'hybrid' | 'unavailable'} */
  let resolvedIndexMode = 'unavailable';
  /** @type {{ code: string; message: string; suggestedFallback?: string } | null} */
  let diagnostic = null;
  try {
    resolvedIndexMode = resolveExecutionIndexMode(requestedMode, inspected);
  } catch (error) {
    const sanitized = sanitizeErrorForExternal(error);
    diagnostic = {
      code: sanitized.code,
      message: sanitized.message,
      suggestedFallback: 'lexical',
    };
  }

  const force = options.force === true;
  const enableBeforeIndex = options.enableBeforeIndex === true;
  const resumePaused = options.resumePaused === true;
  const cursor = boundedInt(options.cursor ?? options.offset, 0, 0, 1_000_000);
  const limit = boundedInt(options.limit, 200, 1, 1000);

  const snapshot = loadLibraryRagStatusSnapshot(service, {
    paperIds: explicitPaperIds.length > 0 ? explicitPaperIds : undefined,
    categoryId: cleanString(options.categoryId) || undefined,
    embeddingModelKey: inspected.runtime.embeddingModelKey,
  });

  const mineruCacheDir = inspected.internal.mineruCacheDir;
  /** @type {Array<Record<string, any>>} */
  const allCandidates = [];
  /** @type {Record<string, number>} */
  const skipReasonCounts = {};
  let willIndexCount = 0;
  let willSkipCount = 0;
  let willEnableRagCount = 0;
  let willResumePausedCount = 0;
  let estimatedTotalChunks = 0;

  /** @param {string} reason */
  const addSkip = (reason) => {
    willSkipCount += 1;
    skipReasonCounts[reason] = (skipReasonCounts[reason] || 0) + 1;
  };

  for (const item of snapshot.papers) {
    if (!matchesSelectionMode(item, selectionMode, resolvedIndexMode, force)) {
      continue;
    }

    const primaryInfo = resolvePrimaryPdfAttachment(
      {
        sourceStatus: item.sourceStatus,
        primaryAttachmentId: item.primaryAttachmentId,
        attachments: item.originalAttachments,
      },
      snapshot.storageDir,
    );

    let action = 'index';
    /** @type {string | null} */
    let reason = null;
    let willEnableRag = false;
    let willResumePaused = false;
    /** @type {string | null} */
    let targetSourceType = null;
    let estimatedChunks = 0;

    if (item.sourceStatus === 'ambiguous' || primaryInfo.ambiguous) {
      action = 'skip';
      reason = 'MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW';
      addSkip(reason);
    } else if (!item.ragEnabled && !enableBeforeIndex) {
      action = 'skip';
      reason = 'RAG_DISABLED';
      addSkip(reason);
    } else if (item.sourcePaused && !resumePaused) {
      action = 'skip';
      reason = 'SOURCE_PAUSED';
      addSkip(reason);
    } else if (item.sourcePaused && resumePaused && (!item.primaryAttachmentId || !primaryInfo.exists)) {
      action = 'skip';
      reason = 'PAUSED_SOURCE_UNVERIFIABLE';
      addSkip(reason);
    } else {
      if (!item.ragEnabled && enableBeforeIndex) {
        willEnableRag = true;
      }
      if (item.sourcePaused && resumePaused) {
        willResumePaused = true;
      }

      const wantMineru = sourcePreference !== 'pdf-text';
      const mineruCache = wantMineru
        ? loadMineruCacheForPaper({
          cacheRoot: mineruCacheDir,
          dataDir: service.appPaths.dataDir,
          paperId: item.paperId,
          title: item.title,
          sourceRevision: item.sourceRevision,
        })
        : null;

      if (mineruCache && wantMineru) {
        targetSourceType = 'mineru-markdown';
        estimatedChunks = Math.max(1, Math.ceil(mineruCache.markdownText.length / 700));
      } else if (sourcePreference === 'mineru-markdown') {
        action = 'skip';
        reason = 'MINERU_CACHE_MISSING';
        addSkip(reason);
      } else if (primaryInfo.exists) {
        targetSourceType = 'pdf-text';
        const approxPages = item.pageCount || Math.max(1, Math.round((Number(primaryInfo.attachment?.fileSize) || 50_000) / 35_000));
        estimatedChunks = Math.max(1, approxPages * 4);
      } else {
        action = 'skip';
        reason = 'NO_PRIMARY_PDF';
        addSkip(reason);
      }

      if (action === 'index') {
        if (
          !force &&
          !willResumePaused &&
          resolvedIndexMode !== 'unavailable' &&
          ((resolvedIndexMode === 'lexical' && (item.rawRagIndexStatus === 'ready' || item.rawRagIndexStatus === 'lexical-only')) ||
            (resolvedIndexMode === 'hybrid' && item.rawRagIndexStatus === 'ready'))
        ) {
          action = 'skip';
          reason = 'ALREADY_INDEXED';
          willEnableRag = false;
          addSkip(reason);
        } else {
          willIndexCount += 1;
          if (willEnableRag) willEnableRagCount += 1;
          if (willResumePaused) willResumePausedCount += 1;
          estimatedTotalChunks += estimatedChunks;
        }
      }
    }

    allCandidates.push({
      paperId: item.paperId,
      title: item.title,
      action,
      reason,
      currentStatus: item.ragIndexStatus,
      targetSourceType,
      estimatedChunks,
      willEnableRag,
      willResumePaused,
      mineruStatus: item.mineruStatus,
      sourceStatus: item.sourceStatus,
    });
  }

  const page = allCandidates.slice(cursor, cursor + limit);
  const hasMore = cursor + page.length < allCandidates.length;

  return {
    indexMode: requestedMode,
    resolvedIndexMode,
    sourcePreference,
    selectionMode,
    ...(diagnostic ? { diagnostic } : {}),
    runtime: {
      configured: inspected.runtime.configured,
      supported: inspected.runtime.supported,
      migrationRequired: inspected.runtime.migrationRequired,
      pdfjsAvailable: inspected.runtime.pdfjsAvailable,
      embeddingModelKey: inspected.runtime.embeddingModelKey,
    },
    summary: {
      totalMatched: allCandidates.length,
      willIndexCount,
      willSkipCount,
      willEnableRagCount,
      willResumePausedCount,
      estimatedTotalChunks,
    },
    skipReasonCounts,
    candidates: page,
    cursor,
    limit,
    hasMore,
    nextCursor: hasMore ? cursor + page.length : null,
  };
}

/**
 * Resolve an injected embedding batch function from `service` if tests provided a mock.
 * In production, returns `undefined` so `indexPipeline` uses batched `embedTexts`.
 * @param {any} service
 */
function resolveServiceEmbedBatchFn(service) {
  if (typeof service?.embedBatchFn === 'function') {
    return service.embedBatchFn;
  }
  if (service?.hasCustomEmbedFn === true && typeof service.embedFn === 'function') {
    return async (/** @type {string[]} */ texts, /** @type {Record<string, any>} */ cfg) => {
      /** @type {number[][]} */
      const out = [];
      for (const text of texts) {
        out.push(await service.embedFn(text, cfg));
      }
      return out;
    };
  }
  return undefined;
}

/**
 * Tool 3 (W · Class A): `index_papers`
 * Unified single-paper / batch RAG indexing with adaptive `timeBudgetMs` pagination,
 * cross-process lease + fencing, `enableBeforeIndex`, `resumePaused`, and `indexMode`.
 *
 * @param {any} service
 * @param {Record<string, any>} [options]
 * @param {{ signal?: AbortSignal; onProgress?: Function; transport?: string }} [ctx]
 */
async function indexPapers(service, options = {}, ctx = {}) {
  if (!service.writeGuard && typeof service.assertWritable === 'function') {
    service.assertWritable(options.allowWhileAppRunning === true, { writeClass: 'A' });
  }

  const requestedMode = cleanString(options.indexMode).toLowerCase() || 'auto';
  const explicitPaperIds = Array.isArray(options.paperIds)
    ? [...new Set(options.paperIds.map(canonicalPaperId).filter(Boolean))]
    : [];
  const categoryId = cleanString(options.categoryId);
  const indexAll = options.all === true;

  if (explicitPaperIds.length === 0 && !categoryId && !indexAll) {
    throw createOperationError(
      'INVALID_ARGUMENT',
      'Specify paperIds, categoryId, or all: true to select papers for indexing.',
    );
  }

  const defaultSelection = explicitPaperIds.length > 0 ? 'all' : 'missing-or-stale';
  const selectionMode = cleanString(options.selectionMode).toLowerCase() || defaultSelection;
  if (!VALID_SELECTION_MODES.has(selectionMode)) {
    throw createOperationError(
      'INVALID_ARGUMENT',
      `selectionMode must be one of: ${[...VALID_SELECTION_MODES].join(', ')}`,
    );
  }

  const embedBatchFn = resolveServiceEmbedBatchFn(service);
  const inspected = inspectIndexingRuntime(service.appPaths, { embedBatchFn });
  const resolvedMode = resolveExecutionIndexMode(requestedMode, inspected);

  /** @type {string[]} */
  let candidatePaperIds;
  if (explicitPaperIds.length > 0 && selectionMode === 'all') {
    candidatePaperIds = explicitPaperIds;
  } else {
    const snapshot = loadLibraryRagStatusSnapshot(service, {
      paperIds: explicitPaperIds.length > 0 ? explicitPaperIds : undefined,
      categoryId: categoryId || undefined,
      embeddingModelKey: inspected.runtime.embeddingModelKey,
    });
    candidatePaperIds = snapshot.papers
      .filter((item) => matchesSelectionMode(item, selectionMode, resolvedMode, options.force === true))
      .map((item) => item.paperId);
  }

  const cursor = boundedInt(options.cursor ?? options.offset, 0, 0, 1_000_000);
  const hasExplicitBudget = options.timeBudgetMs !== undefined && options.timeBudgetMs !== null;
  if (hasExplicitBudget) {
    const rawBudget = Number(options.timeBudgetMs);
    if (!Number.isFinite(rawBudget) || rawBudget < MIN_TIME_BUDGET_MS || rawBudget > MAX_TIME_BUDGET_MS) {
      throw createOperationError(
        'INVALID_ARGUMENT',
        `timeBudgetMs must be between ${MIN_TIME_BUDGET_MS} and ${MAX_TIME_BUDGET_MS} (got: ${options.timeBudgetMs})`,
        { min: MIN_TIME_BUDGET_MS, max: MAX_TIME_BUDGET_MS },
      );
    }
  }
  const timeBudgetMs = hasExplicitBudget ? Math.floor(Number(options.timeBudgetMs)) : DEFAULT_TIME_BUDGET_MS;

  if (options.async === true) {
    const targetPaperIds = candidatePaperIds.slice(cursor);
    const externalWriteSource = ctx?.transport === 'cli' ? 'cli' : 'mcp';
    const job = startAsyncJob(service, {
      kind: 'rag-index',
      items: targetPaperIds.map((paperId) => ({ paperId })),
      signal: ctx?.signal ?? options.signal,
      metadata: {
        indexMode: requestedMode,
        resolvedIndexMode: resolvedMode,
        sourcePreference: options.sourcePreference || inspected.internal.ragSourceMode,
      },
      runItem: async ({ paperId }, { signal }) => {
        const batchRes = await indexPapersBatch({
          appPaths: service.appPaths,
          libraryStore: service.getLibraryStore(),
          paperIds: [paperId],
          indexMode: /** @type {'auto' | 'lexical' | 'hybrid'} */ (requestedMode),
          sourcePreference: options.sourcePreference,
          force: options.force === true,
          enableBeforeIndex: options.enableBeforeIndex === true,
          resumePaused: options.resumePaused === true,
          cursor: 0,
          enforceTimeBudget: false,
          externalWriteSource,
          signal,
          onProgress: /** @type {any} */ (ctx?.onProgress ?? options.onProgress),
          embedBatchFn,
          extractPdfFn: service.extractPdfFn,
          onBeforeRagCommit: options.onBeforeRagCommit,
        });

        if (batchRes.summary.succeeded > 0 || batchRes.summary.enabledRagCount > 0) {
          service.recordMutation?.();
        }

        const itemRes = batchRes.results?.[0] || null;
        const stopReason = cleanString(batchRes.stoppedReason);
        const isAuthOrBillingStop = Boolean(
          stopReason && (stopReason.includes('AUTH') || stopReason.includes('BILLING')),
        );
        if (!itemRes) {
          return {
            paperId,
            status: signal.aborted ? 'cancelled' : 'skipped',
            ...(stopReason ? { errorCode: stopReason } : {}),
            ...(isAuthOrBillingStop ? { stopBatch: true, stopReason } : {}),
          };
        }
        return {
          ...itemRes,
          paperId,
          status: itemRes.status === 'indexed' ? 'succeeded' : itemRes.status,
          ...(isAuthOrBillingStop ? { stopBatch: true, stopReason, stopMessage: itemRes.errorMessage || stopReason } : {}),
        };
      },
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
      indexMode: requestedMode,
      resolvedIndexMode: resolvedMode,
      startedAt: job.startedAt,
    };
  }

  const result = await indexPapersBatch({
    appPaths: service.appPaths,
    libraryStore: service.getLibraryStore(),
    paperIds: candidatePaperIds,
    indexMode: /** @type {'auto' | 'lexical' | 'hybrid'} */ (requestedMode),
    sourcePreference: options.sourcePreference,
    force: options.force === true,
    enableBeforeIndex: options.enableBeforeIndex === true,
    resumePaused: options.resumePaused === true,
    cursor,
    timeBudgetMs,
    enforceTimeBudget: ctx?.transport !== 'cli' || hasExplicitBudget,
    externalWriteSource: ctx?.transport === 'cli' ? 'cli' : 'mcp',
    signal: ctx?.signal ?? options.signal,
    onProgress: /** @type {any} */ (ctx?.onProgress ?? options.onProgress),
    embedBatchFn,
    extractPdfFn: service.extractPdfFn,
    onBeforeRagCommit: options.onBeforeRagCommit,
  });

  if (result.summary.succeeded > 0 || result.summary.enabledRagCount > 0) {
    service.recordMutation?.();
  }

  return result;
}

/**
 * Tool 4 (W · Class A · destructive): `clear_paper_rag_indexes`
 * Remove RAG chunks & vectors for specified papers while preserving `papers.rag_enabled`,
 * PDF attachments, MinerU caches, and note indexes.
 *
 * @param {any} service
 * @param {Record<string, any>} [options]
 * @param {{ transport?: string }} [ctx]
 */
function clearPaperRagIndexes(service, options = {}, ctx = {}) {
  if (!service.writeGuard && typeof service.assertWritable === 'function') {
    service.assertWritable(options.allowWhileAppRunning === true, { writeClass: 'A' });
  }

  const ids = [...new Set((Array.isArray(options.paperIds) ? options.paperIds : []).map(canonicalPaperId).filter(Boolean))];
  if (ids.length === 0) {
    throw createOperationError('INVALID_ARGUMENT', 'paperIds must be a non-empty array');
  }

  const sourceType = cleanString(options.sourceType).toLowerCase() || 'all';
  if (!['all', 'mineru-markdown', 'pdf-text'].includes(sourceType)) {
    throw createOperationError(
      'INVALID_ARGUMENT',
      `sourceType must be one of: all, mineru-markdown, pdf-text (got: ${options.sourceType})`,
    );
  }

  const libraryStore = service.getLibraryStore();
  const libDb = libraryStore.getDatabase();
  ensureCrossProcessLeaseSchema(libDb);

  const ownerId = createProcessOwnerId();
  const ragExists = fs.existsSync(service.appPaths.ragDatabasePath);
  /** @type {any} */
  let ragStore = null;

  /** @type {Array<Record<string, any>>} */
  const results = [];
  let cleared = 0;
  let notIndexed = 0;
  let failed = 0;

  try {
    if (ragExists) {
      ragStore = createRagStore(service.appPaths, {
        skipOrphanStagingCleanup: true,
        deferVectorBackfill: true,
      });
    }

    for (const paperId of ids) {
      const paper = libraryStore.getPaper(paperId);
      if (!paper) {
        failed += 1;
        results.push({
          paperId,
          status: 'failed',
          removed: false,
          errorCode: 'PAPER_NOT_FOUND',
          errorMessage: `Paper does not exist: ${paperId}`,
        });
        continue;
      }

      const leaseKey = `rag:index:${paperId}`;
      const lease = acquireJobLease(libDb, {
        leaseKey,
        jobKind: 'rag-clear',
        ownerId,
        ttlMs: 30_000,
        metadata: { paperId, sourceType },
      });

      if (!lease.acquired) {
        failed += 1;
        results.push({
          paperId,
          status: 'failed',
          removed: false,
          errorCode: 'LEASE_HELD',
          errorMessage: `Another RAG job currently holds the lease for ${paperId}.`,
        });
        continue;
      }

      try {
        if (!ragStore) {
          notIndexed += 1;
          results.push({
            paperId,
            status: 'not-indexed',
            removed: false,
            ragEnabled: paper.ragEnabled !== false,
          });
          continue;
        }

        const removal = ragStore.removeDocumentIndex({
          documentKey: paperId,
          ...(sourceType !== 'all' ? { sourceType } : {}),
        });
        const removed = Boolean(removal?.removed);
        if (removed) {
          cleared += 1;
        } else {
          notIndexed += 1;
        }
        results.push({
          paperId,
          status: removed ? 'cleared' : 'not-indexed',
          removed,
          ragEnabled: paper.ragEnabled !== false,
        });
      } catch (error) {
        const sanitized = sanitizeErrorForExternal(error);
        failed += 1;
        results.push({
          paperId,
          status: 'failed',
          removed: false,
          errorCode: sanitized.code,
          errorMessage: sanitized.message,
        });
      } finally {
        try {
          releaseJobLease(libDb, { leaseKey, ownerId, fencingToken: lease.fencingToken });
        } catch {}
      }
    }
  } finally {
    try {
      ragStore?.close();
    } catch {}
  }

  if (cleared > 0) {
    try {
      recordExternalWrite(service.appPaths.dataDir, 'rag', {
        source: ctx?.transport === 'cli' ? 'cli' : 'mcp',
      });
    } catch (error) {
      console.warn('[PaperQuay MCP] Failed to record external rag write after clear:', error);
    }
    service.recordMutation?.();
  }

  return {
    sourceType,
    ragEnabledPreserved: true,
    summary: {
      requested: ids.length,
      cleared,
      notIndexed,
      failed,
    },
    results,
  };
}

const LIST_RAG_INDEX_STATUSES_SCHEMA = ALL_OPERATION_SPECS.find((s) => s.name === 'list_rag_index_statuses').inputSchema;

const PREVIEW_BATCH_INDEX_PAPERS_SCHEMA = ALL_OPERATION_SPECS.find((s) => s.name === 'preview_batch_index_papers').inputSchema;

const INDEX_PAPERS_SCHEMA = ALL_OPERATION_SPECS.find((s) => s.name === 'index_papers').inputSchema;

const CLEAR_PAPER_RAG_INDEXES_SCHEMA = ALL_OPERATION_SPECS.find((s) => s.name === 'clear_paper_rag_indexes').inputSchema;

/**
 * Transport-neutral Operation Catalog definitions for Batch C RAG indexing tools.
 */
const { operationDefinitions: RAG_INDEX_OPERATION_DEFINITIONS, toolDefinitions: RAG_INDEX_TOOL_DEFINITIONS } = bindDomainOperations('ragIndexWrite', {
  "list_rag_index_statuses": (ctx, input) => listRagIndexStatuses(ctx.service, /** @type {Record<string, any>} */ (input || {})),
  "preview_batch_index_papers": (ctx, input) => previewBatchIndexPapers(ctx.service, /** @type {Record<string, any>} */ (input || {})),
  "index_papers": (ctx, input) => indexPapers(ctx.service, /** @type {Record<string, any>} */ (input || {}), ctx),
  "clear_paper_rag_indexes": (ctx, input) => clearPaperRagIndexes(ctx.service, /** @type {Record<string, any>} */ (input || {}), ctx),
});

/**
 * MCP tool descriptor helper matching `mcpTools.cjs` conventions (for Integrator registration).
 */


module.exports = {
  CLEAR_PAPER_RAG_INDEXES_SCHEMA,
  INDEX_PAPERS_SCHEMA,
  LIST_RAG_INDEX_STATUSES_SCHEMA,
  PREVIEW_BATCH_INDEX_PAPERS_SCHEMA,
  RAG_INDEX_OPERATION_DEFINITIONS,
  RAG_INDEX_TOOL_DEFINITIONS,
  clearPaperRagIndexes,
  indexPapers,
  listRagIndexStatuses,
  previewBatchIndexPapers,
};
