'use strict';

/**
 * Independent node summary cache (`rag_node_summary_cache`) CRUD & 3-way hydration helpers.
 *
 * Keeps `ragStore.cjs` under its 400-line ceiling while giving Desktop (`overview.cjs`),
 * MCP (`paperBriefs.cjs`), and Note Export (`overview.cjs:exportOverviewToNote`) one
 * unified read-only-safe hydration path (100% compatible with pre-v0.11 DBs via
 * `hasSummaryCacheTable`).
 *
 * ADR-0001: Strictly uses `ON CONFLICT (...) DO UPDATE SET`, never `INSERT OR REPLACE`.
 */

const { withTransaction } = require('../nodeSqlite.cjs');
const { cleanString } = require('../textUtils.cjs');
const { paperIdCandidates } = require('../../../src/shared/paperIdentity.cjs');
const { classifySectionSubRole } = require('../../../src/shared/longDocOutline.cjs');
const { isCorruptedSummaryText } = require('../prompts/jsonHelpers.cjs');
const { formatNodePageRange, resolveNodeOneBasedPages } = require('../prompts/summaryPrompt.cjs');
const {
  RAG_NODE_SUMMARY_CACHE_TABLE_NAME,
  ensureLongDocStructureSchema,
  hasSummaryCacheTable,
} = require('./schema.cjs');

/** @param {unknown} raw */
function safeParseSummaryJson(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return /** @type {Record<string, any>} */ (raw);
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? /** @type {Record<string, any>} */ (parsed)
      : null;
  } catch {
    return null;
  }
}

/** @param {any} row */
function mapSummaryCacheRow(row) {
  if (!row) return null;
  const summaryJson = row.summary_json ?? null;
  const parsedSummary = safeParseSummaryJson(summaryJson);
  return {
    documentKey: cleanString(row.document_key),
    sourceType: cleanString(row.source_type),
    unitFingerprint: cleanString(row.unit_fingerprint),
    modelKey: cleanString(row.model_key),
    summaryText: typeof row.summary_text === 'string' ? row.summary_text : '',
    summaryJson,
    parsedSummary,
    docType: cleanString(row.doc_type) || 'paper',
    granularity: cleanString(row.granularity) || 'standard',
    sourceSignature: cleanString(row.source_signature),
    nodeId: cleanString(row.node_id) || null,
    updatedAt: Number(row.updated_at) || 0,
  };
}

/**
 * Strictly read-only query over `rag_node_summary_cache`.
 * Returns `[]` safely on pre-v0.11 read-only databases lacking the table.
 *
 * @param {any} db
 * @param {{
 *   documentKey?: string;
 *   sourceType?: string;
 *   modelKey?: string;
 *   unitFingerprints?: string[];
 *   nodeIds?: string[];
 *   sourceSignature?: string;
 *   exactPhysicalKey?: boolean;
 * }} [request]
 */
function getCachedNodeSummaries(db, request = {}) {
  if (!db || !hasSummaryCacheTable(db)) return [];
  const rawKey = cleanString(request?.documentKey);
  if (!rawKey) return [];
  const keys = request?.exactPhysicalKey === true
    ? [rawKey]
    : [...new Set([rawKey, ...paperIdCandidates(rawKey)])];
  if (keys.length === 0) return [];

  const clauses = [`document_key IN (${keys.map(() => '?').join(', ')})`];
  /** @type {any[]} */
  const params = [...keys];

  const sourceType = cleanString(request?.sourceType);
  if (sourceType && sourceType !== 'auto') {
    clauses.push('source_type = ?');
    params.push(sourceType);
  } else {
    clauses.push("source_type != 'note'");
  }

  const modelKey = cleanString(request?.modelKey);
  if (modelKey) {
    clauses.push('model_key = ?');
    params.push(modelKey);
  }

  const sourceSignature = cleanString(request?.sourceSignature);
  if (sourceSignature) {
    clauses.push("(source_signature = '' OR source_signature = ?)");
    params.push(sourceSignature);
  }

  const unitFingerprints = Array.isArray(request?.unitFingerprints)
    ? [...new Set(request.unitFingerprints.map(cleanString).filter(Boolean))]
    : [];
  if (unitFingerprints.length > 0) {
    clauses.push('unit_fingerprint IN (SELECT value FROM json_each(?))');
    params.push(JSON.stringify(unitFingerprints));
  }

  const nodeIds = Array.isArray(request?.nodeIds)
    ? [...new Set(request.nodeIds.map(cleanString).filter(Boolean))]
    : [];
  if (nodeIds.length > 0) {
    clauses.push('node_id IN (SELECT value FROM json_each(?))');
    params.push(JSON.stringify(nodeIds));
  }

  try {
    const rows = db.prepare(`
      SELECT *
      FROM ${RAG_NODE_SUMMARY_CACHE_TABLE_NAME}
      WHERE ${clauses.join(' AND ')}
      ORDER BY updated_at DESC, unit_fingerprint ASC
    `).all(...params);
    return rows.map(mapSummaryCacheRow).filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Atomically upsert summary cache entries inside an active transaction (no nested tx).
 * Uses `ON CONFLICT (...) DO UPDATE SET` (never `INSERT OR REPLACE`).
 *
 * @param {any} db
 * @param {{
 *   documentKey: string;
 *   sourceType: string;
 *   items: Array<Record<string, any>>;
 * }} request
 */
function upsertNodeSummaryCacheItemsInTx(db, request) {
  const documentKey = cleanString(request?.documentKey);
  const sourceType = cleanString(request?.sourceType);
  const items = Array.isArray(request?.items) ? request.items : [];
  if (!documentKey || !sourceType || sourceType === 'note' || items.length === 0) {
    return { upsertedCount: 0, documentKey, sourceType };
  }
  if (!hasSummaryCacheTable(db)) {
    ensureLongDocStructureSchema(db);
  }

  const stmt = db.prepare(`
    INSERT INTO ${RAG_NODE_SUMMARY_CACHE_TABLE_NAME} (
      document_key,
      source_type,
      unit_fingerprint,
      model_key,
      summary_text,
      summary_json,
      doc_type,
      granularity,
      source_signature,
      node_id,
      updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (document_key, source_type, unit_fingerprint, model_key) DO UPDATE SET
      summary_text = excluded.summary_text,
      summary_json = COALESCE(excluded.summary_json, ${RAG_NODE_SUMMARY_CACHE_TABLE_NAME}.summary_json),
      doc_type = excluded.doc_type,
      granularity = excluded.granularity,
      source_signature = CASE
        WHEN excluded.source_signature != '' THEN excluded.source_signature
        ELSE ${RAG_NODE_SUMMARY_CACHE_TABLE_NAME}.source_signature
      END,
      node_id = COALESCE(excluded.node_id, ${RAG_NODE_SUMMARY_CACHE_TABLE_NAME}.node_id),
      updated_at = excluded.updated_at
  `);

  const now = Date.now();
  let upsertedCount = 0;
  for (const item of items) {
    const unitFingerprint = cleanString(item?.unitFingerprint ?? item?.summaryInputFingerprint);
    const modelKey = cleanString(item?.modelKey ?? item?.summaryModelKey);
    const summaryText = typeof item?.summaryText === 'string' ? item.summaryText : '';
    if (!unitFingerprint || !modelKey || !summaryText.trim()) continue;
    if (isCorruptedSummaryText(summaryText)) continue;

    let summaryJson = null;
    if (typeof item?.summaryJson === 'string' && item.summaryJson.trim()) {
      summaryJson = item.summaryJson.trim();
    } else if (item?.summaryJson && typeof item.summaryJson === 'object') {
      summaryJson = JSON.stringify(item.summaryJson);
    }

    stmt.run(
      documentKey,
      sourceType,
      unitFingerprint,
      modelKey,
      summaryText,
      summaryJson,
      cleanString(item?.docType) || 'paper',
      cleanString(item?.granularity) || 'standard',
      cleanString(item?.sourceSignature),
      cleanString(item?.nodeId) || null,
      Number.isFinite(Number(item?.updatedAt)) && Number(item.updatedAt) > 0
        ? Math.trunc(Number(item.updatedAt))
        : now,
    );
    upsertedCount += 1;
  }

  return { upsertedCount, documentKey, sourceType };
}

/**
 * Transactional batch upsert into `rag_node_summary_cache`.
 *
 * @param {any} db
 * @param {{
 *   documentKey: string;
 *   sourceType: string;
 *   items: Array<Record<string, any>>;
 * }} request
 */
function upsertNodeSummaryCacheBatch(db, request) {
  return withTransaction(db, () => upsertNodeSummaryCacheItemsInTx(db, request));
}

/**
 * Delete cached summaries for a document (all non-note sources or a specific `sourceType`).
 * Safe on pre-v0.11 databases without `rag_node_summary_cache`.
 *
 * @param {any} db
 * @param {string} documentKey
 * @param {string | null} [sourceType]
 * @returns {number}
 */
function deleteNodeSummaryCacheForDocument(db, documentKey, sourceType = null) {
  if (!db || !hasSummaryCacheTable(db)) return 0;
  const key = cleanString(documentKey);
  if (!key) return 0;
  const src = cleanString(sourceType);
  const res = src
    ? db.prepare(`DELETE FROM ${RAG_NODE_SUMMARY_CACHE_TABLE_NAME} WHERE document_key = ? AND source_type = ?`).run(key, src)
    : db.prepare(`DELETE FROM ${RAG_NODE_SUMMARY_CACHE_TABLE_NAME} WHERE document_key = ? AND source_type != 'note'`).run(key);
  return Number(res?.changes) || 0;
}

/**
 * Remove cache rows whose recorded `source_signature` no longer matches the active index signature.
 *
 * @param {any} db
 * @param {string} documentKey
 * @param {string} sourceType
 * @param {string | null | undefined} activeSourceSignature
 * @returns {number}
 */
function deleteStaleSignatureSummaryCache(db, documentKey, sourceType, activeSourceSignature) {
  if (!db || !hasSummaryCacheTable(db)) return 0;
  const key = cleanString(documentKey);
  const src = cleanString(sourceType);
  const sig = cleanString(activeSourceSignature);
  if (!key || !src || !sig) return 0;
  const res = db.prepare(`
    DELETE FROM ${RAG_NODE_SUMMARY_CACHE_TABLE_NAME}
    WHERE document_key = ?
      AND source_type = ?
      AND source_signature != ''
      AND source_signature != ?
  `).run(key, src, sig);
  return Number(res?.changes) || 0;
}

/**
 * Build lookup maps over cache rows for O(1) hydration across Desktop, MCP, and Note Export.
 *
 * @param {Array<Record<string, any>> | null | undefined} cacheRows
 * @param {string} [preferredModelKey]
 */
function buildSummaryCacheLookup(cacheRows, preferredModelKey = '') {
  const prefModel = cleanString(preferredModelKey);
  /** @type {Map<string, Record<string, any>>} */
  const byFingerprintPreferred = new Map();
  /** @type {Map<string, Record<string, any>>} */
  const byFingerprintAny = new Map();
  /** @type {Map<string, Record<string, any>>} */
  const byNodeIdPreferred = new Map();
  /** @type {Map<string, Record<string, any>>} */
  const byNodeIdAny = new Map();

  for (const row of Array.isArray(cacheRows) ? cacheRows : []) {
    if (!row || typeof row !== 'object') continue;
    const fp = cleanString(row.unitFingerprint);
    const nid = cleanString(row.nodeId);
    const mk = cleanString(row.modelKey);
    const isPref = Boolean(prefModel && mk === prefModel);
    if (fp) {
      if (isPref && !byFingerprintPreferred.has(fp)) byFingerprintPreferred.set(fp, row);
      if (!byFingerprintAny.has(fp)) byFingerprintAny.set(fp, row);
    }
    if (nid) {
      if (isPref && !byNodeIdPreferred.has(nid)) byNodeIdPreferred.set(nid, row);
      if (!byNodeIdAny.has(nid)) byNodeIdAny.set(nid, row);
    }
  }

  return {
    /**
     * @param {string} unitFingerprint
     * @param {string} nodeId
     * @param {{ allowNodeIdFallback?: boolean }} [opts]
     */
    find(unitFingerprint, nodeId, opts = {}) {
      const fp = cleanString(unitFingerprint);
      const nid = cleanString(nodeId);
      if (fp) {
        const exact = byFingerprintPreferred.get(fp) ?? byFingerprintAny.get(fp);
        if (exact) return exact;
      }
      if (nid && opts?.allowNodeIdFallback !== false) {
        return byNodeIdPreferred.get(nid) ?? byNodeIdAny.get(nid) ?? null;
      }
      return null;
    },
  };
}

/**
 * Compute 0-based `firstBodyPage` across a document's outline nodes for deterministic `subRole` classification.
 *
 * @param {Array<Record<string, any>> | null | undefined} nodes
 * @param {{ zeroBased?: boolean }} [options]
 * @returns {number | null}
 */
function computeFirstBodyPage(nodes, options = {}) {
  let first = null;
  for (const node of Array.isArray(nodes) ? nodes : []) {
    if (!node || typeof node !== 'object') continue;
    const role = cleanString(node.role).toLowerCase() || 'body';
    if (role !== 'body') continue;
    const pages = resolveNodeOneBasedPages(node, { zeroBased: options.zeroBased === true });
    if (!pages) continue;
    if (first === null || pages.pageIndex < first) {
      first = pages.pageIndex;
    }
  }
  return first;
}

/**
 * Strip heavy prose blobs from overview chapter cards before storing inside `rag_documents.overview_json`,
 * retaining the slim navigable skeleton (`nodeId`, `title`, `pageRange`, `absorbedTitles`,
 * `unitFingerprint`, child skeletons) so 3-way hydration can reconstruct full cards from
 * `rag_node_summary_cache` -> `rag_nodes.summary_text` -> legacy inline fields.
 *
 * @param {Array<Record<string, any>> | null | undefined} chapters
 * @param {{ keepInlineFallback?: boolean }} [options]
 * @returns {Array<Record<string, any>>}
 */
function buildSlimOverviewChapters(chapters, options = {}) {
  const keepInlineFallback = options.keepInlineFallback === true;
  if (!Array.isArray(chapters)) return [];

  /** @param {Record<string, any>} card */
  const slimOne = (card) => {
    if (!card || typeof card !== 'object') return null;
    /** @type {Record<string, any>} */
    const slim = {
      nodeId: cleanString(card.nodeId),
      title: cleanString(card.title),
      ...(Number.isInteger(Number(card.depth)) ? { depth: Number(card.depth) } : {}),
      ...(Number.isInteger(Number(card.ordinal)) ? { ordinal: Number(card.ordinal) } : {}),
      ...(cleanString(card.role) ? { role: cleanString(card.role) } : {}),
      ...(cleanString(card.subRole) ? { subRole: cleanString(card.subRole) } : {}),
      ...(cleanString(card.contentKind) ? { contentKind: cleanString(card.contentKind) } : {}),
      ...(card.sectionPath !== undefined ? { sectionPath: card.sectionPath } : {}),
      ...(card.pageStart !== undefined ? { pageStart: card.pageStart } : {}),
      ...(card.pageEnd !== undefined ? { pageEnd: card.pageEnd } : {}),
      ...(card.pageNumber !== undefined ? { pageNumber: card.pageNumber } : {}),
      ...(card.pageStartIndex !== undefined ? { pageStartIndex: card.pageStartIndex } : {}),
      ...(card.pageEndIndex !== undefined ? { pageEndIndex: card.pageEndIndex } : {}),
      pageRange: cleanString(card.pageRange),
      ...(cleanString(card.unitFingerprint) ? { unitFingerprint: cleanString(card.unitFingerprint) } : {}),
      ...(cleanString(card.summaryStatus) ? { summaryStatus: cleanString(card.summaryStatus) } : {}),
      ...(Array.isArray(card.absorbedTitles) && card.absorbedTitles.length > 0
        ? { absorbedTitles: card.absorbedTitles }
        : {}),
      ...(typeof card.absorbedCount === 'number' && card.absorbedCount > 0
        ? { absorbedCount: card.absorbedCount }
        : {}),
      ...(card.absorbed === true ? { absorbed: true } : {}),
    };

    if (keepInlineFallback) {
      if (cleanString(card.summary)) slim.summary = cleanString(card.summary);
      if (Array.isArray(card.keyPoints) && card.keyPoints.length > 0) slim.keyPoints = card.keyPoints;
      if (Array.isArray(card.keyEquationsOrTables) && card.keyEquationsOrTables.length > 0) {
        slim.keyEquationsOrTables = card.keyEquationsOrTables;
      }
    }

    if (Array.isArray(card.subSections) && card.subSections.length > 0) {
      const slimSubs = card.subSections.map(slimOne).filter(Boolean);
      if (slimSubs.length > 0) slim.subSections = slimSubs;
    }

    return slim;
  };

  return chapters.map(slimOne).filter(Boolean);
}

/**
 * Unified 3-way hydration for a single overview chapter (and its recursive `subSections`).
 * Hydration priority:
 *   1. `rag_node_summary_cache` (via `unitFingerprint`, then `nodeId`)
 *   2. `rag_nodes.summary_text`
 *   3. Legacy inline fields on `card`
 *
 * Also computes deterministic `subRole` via `classifySectionSubRole` and `corrupted` flag via
 * `isCorruptedSummaryText`.
 *
 * @param {Record<string, any>} card
 * @param {{
 *   nodeById: Map<string, Record<string, any>>;
 *   cacheLookup?: ReturnType<typeof buildSummaryCacheLookup> | null;
 *   modelKey?: string;
 *   planned?: boolean;
 *   fromSavedCards?: boolean;
 *   outlineZeroBased?: boolean;
 *   firstBodyPage?: number | null;
 *   pageCount?: number;
 *   includeSummaries?: boolean;
 * }} context
 */
function hydrateOverviewChapterCard(card, context) {
  const nodeById = context?.nodeById ?? new Map();
  const cacheLookup = context?.cacheLookup ?? null;
  const planned = context?.planned === true;
  const fromSavedCards = context?.fromSavedCards === true;
  const outlineZeroBased = context?.outlineZeroBased === true;
  const includeSummaries = context?.includeSummaries !== false;

  const nodeId = cleanString(card?.nodeId);
  const node = nodeId ? nodeById.get(nodeId) : null;
  const unitFingerprint = cleanString(card?.unitFingerprint) || cleanString(node?.summaryInputFingerprint);
  const allowNodeIdFallback = fromSavedCards || cleanString(node?.summaryStatus) === 'ready';
  const cached = cacheLookup ? cacheLookup.find(unitFingerprint, nodeId, { allowNodeIdFallback }) : null;
  const cachedParsed = cached?.parsedSummary && typeof cached.parsedSummary === 'object'
    ? cached.parsedSummary
    : null;

  const rawPages = resolveNodeOneBasedPages(node, { zeroBased: outlineZeroBased });
  const savedPages = fromSavedCards ? resolveNodeOneBasedPages(card) : null;
  const pages = planned ? (savedPages ?? rawPages) : (rawPages ?? savedPages);

  const cachedSummary = cleanString(cachedParsed?.summary) || cleanString(cached?.summaryText);
  const nodeSummaryText = cleanString(node?.summaryText) || cleanString(node?.summaryPreview);
  const inlineSummary = cleanString(card?.summary) || cleanString(card?.summaryText);
  const summary = cachedSummary || nodeSummaryText || inlineSummary;
  const summaryText = nodeSummaryText || cached?.summaryText || inlineSummary;

  const keyPoints = Array.isArray(cachedParsed?.keyPoints) && cachedParsed.keyPoints.length > 0
    ? cachedParsed.keyPoints
    : (Array.isArray(card?.keyPoints) ? card.keyPoints : []);
  const keyEquationsOrTables = Array.isArray(cachedParsed?.keyEquationsOrTables) && cachedParsed.keyEquationsOrTables.length > 0
    ? cachedParsed.keyEquationsOrTables
    : (Array.isArray(card?.keyEquationsOrTables) ? card.keyEquationsOrTables : []);

  const title = cleanString(card?.title) || cleanString(node?.title);
  const role = cleanString(card?.role) || cleanString(node?.role) || 'body';
  const sectionPath = card?.sectionPath ?? node?.sectionPath;
  const subRole = classifySectionSubRole(
    {
      title,
      sectionPath,
      role,
      pageStart: pages?.pageIndex ?? null,
      tokenEstimate: node?.tokenEstimate ?? card?.tokenEstimate ?? null,
    },
    {
      firstBodyPage: context?.firstBodyPage ?? null,
      pageCount: context?.pageCount ?? null,
    },
  );
  const corrupted = Boolean(summary && isCorruptedSummaryText(summary));
  const rawSummaryStatus = cleanString(card?.summaryStatus)
    || cleanString(node?.summaryStatus)
    || (summary ? 'ready' : 'pending');
  const summaryStatus = corrupted ? 'error' : rawSummaryStatus;

  const hydratedSubSections = Array.isArray(card?.subSections) && card.subSections.length > 0
    ? card.subSections
        .filter((sub) => sub && typeof sub === 'object')
        .map((sub) => hydrateOverviewChapterCard(sub, context))
    : undefined;

  return {
    ...(fromSavedCards ? card : {}),
    nodeId,
    title,
    depth: card?.depth ?? node?.depth,
    ordinal: card?.ordinal ?? node?.ordinal,
    role,
    subRole,
    sectionPath,
    pageStart: pages?.pageStart ?? null,
    pageEnd: pages?.pageEnd ?? null,
    pageNumber: pages?.pageNumber ?? null,
    ...(pages ? { pageStartIndex: pages.pageIndex, pageEndIndex: pages.pageEndIndex } : {}),
    pageRange: formatNodePageRange(pages) || cleanString(card?.pageRange) || cleanString(cachedParsed?.pageRange),
    ...(unitFingerprint ? { unitFingerprint } : {}),
    summary: includeSummaries ? summary : '',
    summaryText: includeSummaries ? summaryText : '',
    summaryStatus,
    corrupted,
    summaryModelKey: cleanString(cached?.modelKey || node?.summaryModelKey || context?.modelKey),
    keyPoints: includeSummaries ? keyPoints : [],
    keyEquationsOrTables: includeSummaries ? keyEquationsOrTables : [],
    ...(hydratedSubSections ? { subSections: hydratedSubSections } : {}),
  };
}

module.exports = {
  RAG_NODE_SUMMARY_CACHE_TABLE_NAME,
  buildSlimOverviewChapters,
  buildSummaryCacheLookup,
  computeFirstBodyPage,
  deleteNodeSummaryCacheForDocument,
  deleteStaleSignatureSummaryCache,
  getCachedNodeSummaries,
  hasSummaryCacheTable,
  hydrateOverviewChapterCard,
  upsertNodeSummaryCacheBatch,
  upsertNodeSummaryCacheItemsInTx,
};
