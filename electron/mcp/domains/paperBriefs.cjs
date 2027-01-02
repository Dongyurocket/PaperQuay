'use strict';

const { canonicalPaperId, paperIdCandidates } = require('../../../src/shared/paperIdentity.cjs');
const { classifySectionSubRole, normalizeDocType } = require('../../../src/shared/longDocOutline.cjs');
const { computeStructureFingerprint, resolveOverviewSource } = require('../../backend/rag/structureRecovery.cjs');
const {
  buildSummaryCacheLookup,
  computeFirstBodyPage,
  getCachedNodeSummaries,
  hydrateOverviewChapterCard,
} = require('../../backend/rag/summaryCache.cjs');
const { isCorruptedSummaryText } = require('../../backend/prompts/jsonHelpers.cjs');
const { computeLocatorState } = require('../../../src/shared/locatorState.cjs');
const { boundedInt, cleanString, getTableColumns, isRagSourceBlocked, isPdfSourceUnavailable } = require('./shared.cjs');

/**
 * @param {any} db
 * @param {string} tableName
 * @returns {boolean}
 */
function hasTable(db, tableName) {
  try {
    return Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName),
    );
  } catch {
    return false;
  }
}

/**
 * @param {any} service
 * @param {string} paperId
 * @returns {number}
 */
function readPaperPageCountSafe(service, paperId) {
  const db = typeof service?.getLibraryDb === 'function' ? service.getLibraryDb() : null;
  if (!db) return 0;
  try {
    const cols = getTableColumns(db, 'paper_processing_status');
    if (!cols.has('page_count')) return 0;
    const row = db.prepare('SELECT page_count AS pageCount FROM paper_processing_status WHERE paper_id = ?').get(paperId);
    const n = Number(row?.pageCount);
    return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
  } catch {
    return 0;
  } finally {
    db.close();
  }
}

/**
 * @param {unknown} rawValue
 * @returns {string[]}
 */
function parseSectionPathParts(rawValue) {
  const trimmed = cleanString(rawValue);
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed
          .filter((part) => typeof part === 'string')
          .map((part) => part.trim())
          .filter(Boolean);
      }
    } catch {}
  }
  return trimmed.split('>').map((part) => part.trim()).filter(Boolean);
}

/**
 * @param {unknown} summaryText
 * @param {number} [maxChars]
 * @returns {string | null}
 */
function buildSummaryPreview(summaryText, maxChars = 240) {
  if (typeof summaryText !== 'string') return null;
  const compact = summaryText.replace(/\s+/g, ' ').trim();
  if (!compact) return null;
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/**
 * @param {unknown} rawJson
 * @returns {Record<string, any> | null}
 */
function parseJsonObjectSafely(rawJson) {
  if (rawJson && typeof rawJson === 'object' && !Array.isArray(rawJson)) {
    return /** @type {Record<string, any>} */ (rawJson);
  }
  if (typeof rawJson !== 'string') return null;
  const trimmed = rawJson.trim();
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

/**
 * @param {number | null} pageStart
 * @param {number | null} pageEnd
 * @returns {string | null}
 */
function formatPageRangeLabel(pageStart, pageEnd) {
  if (typeof pageStart !== 'number' || !Number.isSafeInteger(pageStart) || pageStart < 1) return null;
  if (typeof pageEnd === 'number' && Number.isSafeInteger(pageEnd) && pageEnd > pageStart) {
    return `pp. ${pageStart}-${pageEnd}`;
  }
  return `p. ${pageStart}`;
}

/**
 * Parse an optional 1-based positive page number.
 * @param {unknown} value
 * @returns {number | null}
 */
function toPositivePage(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 1 ? Math.trunc(n) : null;
}

/**
 * Convert an optional 0-based page index to a 1-based page number.
 * @param {unknown} value
 * @returns {number | null}
 */
function toZeroBasedPagePlusOne(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) + 1 : null;
}

/**
 * Read persisted long-document overview and chapter/node summary cards from
 * `rag_documents` and `rag_nodes` (read-only, ZERO LLM calls, strict ADR-0003).
 *
 * @param {any} service
 * @param {{
 *   paperId?: string;
 *   includeNodeSummaries?: boolean;
 *   maxDepth?: number;
 *   offset?: number;
 *   limit?: number;
 * }} [options]
 */
function getDocumentOverview(service, {
  paperId = '',
  includeNodeSummaries = true,
  maxDepth = 2,
  offset = 0,
  limit = 50,
} = {}) {
  const id = canonicalPaperId(paperId);
  if (!id) throw new Error('paperId is required');
  const details = service.getPaperDetails({ paperId: id });
  if (!details) throw new Error(`Paper does not exist: ${id}`);

  if (maxDepth !== undefined && maxDepth !== null && (!Number.isSafeInteger(maxDepth) || maxDepth < 1 || maxDepth > 4)) {
    throw new Error('maxDepth must be an integer from 1 to 4');
  }
  if (offset !== undefined && offset !== null && (!Number.isSafeInteger(offset) || offset < 0)) {
    throw new Error('offset must be a non-negative integer');
  }
  if (limit !== undefined && limit !== null && (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)) {
    throw new Error('limit must be an integer from 1 to 100');
  }

  const safeMaxDepth = boundedInt(maxDepth, 2, 1, 4);
  const safeOffset = boundedInt(offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const safeLimit = boundedInt(limit, 50, 1, 100);
  const includeSummaries = includeNodeSummaries !== false;
  const fallbackDocType = normalizeDocType(details.itemType);
  const unavailable = isPdfSourceUnavailable(details);
  const source = {
    primaryAttachmentId: details.primaryAttachmentId ?? null,
    sourceRevision: details.sourceRevision ?? 0,
    sourcePaused: Boolean(details.sourcePaused),
  };
  const fallbackPageCount = unavailable ? 0 : readPaperPageCountSafe(service, id);

  // ADR-0003 Checkpoint 1 & 2: details.ragEnabled AND service.getExcludedPaperIds().
  const excludedIds = typeof service.getExcludedPaperIds === 'function'
    ? service.getExcludedPaperIds()
    : new Set();
  const docCandidates = paperIdCandidates(id);
  const isRagExcluded = unavailable || details.ragEnabled === false
    || docCandidates.some((key) => excludedIds.has(key));

  if (isRagExcluded) {
    return {
      paperId: id,
      paperTitle: details.title,
      ...source,
      ragEnabled: unavailable ? details.ragEnabled : false,
      ragPaused: true,
      excluded: true,
      overviewStatus: 'excluded',
      overviewModelKey: null,
      overview: null,
      docType: fallbackDocType,
      pageCount: fallbackPageCount,
      isLongDocument: false,
      outlinePreferred: false,
      structureSource: 'excluded',
      structureConfidence: 0,
      chapters: [],
      nodes: [],
      totalNodes: 0,
      completedNodeCount: 0,
      offset: safeOffset,
      limit: safeLimit,
      hasMore: false,
      nextOffset: null,
      locatorState: 'source-limited',
      warning: unavailable ? 'PDF source processing is paused or the primary PDF was removed.' : 'Paper is excluded from the local RAG index (ragEnabled: false); persisted RAG overview and node summaries are withheld.',
    };
  }

  const ragDb = service.getRagDb();
  try {
    const stale = ragDb && isRagSourceBlocked(service, ragDb, id, details);
    if (!ragDb || stale) {
      return {
        paperId: id,
        paperTitle: details.title,
        ...source,
        ragEnabled: true,
        ragPaused: false,
        excluded: false,
        overviewStatus: 'none',
        overviewModelKey: null,
        overview: null,
        docType: fallbackDocType,
        pageCount: fallbackPageCount,
        isLongDocument: false,
        outlinePreferred: false,
        structureSource: 'none',
        structureConfidence: 0,
        chapters: [],
        nodes: [],
        totalNodes: 0,
        completedNodeCount: 0,
        offset: safeOffset,
        limit: safeLimit,
        hasMore: false,
        nextOffset: null,
        locatorState: 'source-limited',
        warning: stale ? 'The current PDF has no matching index.' : `RAG database not found at: ${service.appPaths.ragDatabasePath}`,
      };
    }

    const hasDocsTable = hasTable(ragDb, 'rag_documents');
    const hasNodesTable = hasTable(ragDb, 'rag_nodes');

    if (!hasDocsTable && !hasNodesTable) {
      return {
        paperId: id,
        paperTitle: details.title,
        ...source,
        ragEnabled: true,
        ragPaused: false,
        excluded: false,
        overviewStatus: 'none',
        overviewModelKey: null,
        overview: null,
        docType: fallbackDocType,
        pageCount: fallbackPageCount,
        isLongDocument: false,
        outlinePreferred: false,
        structureSource: 'none',
        structureConfidence: 0,
        chapters: [],
        nodes: [],
        totalNodes: 0,
        completedNodeCount: 0,
        offset: safeOffset,
        limit: safeLimit,
        hasMore: false,
        nextOffset: null,
        locatorState: 'source-limited',
        warning: 'Legacy RAG database does not contain rag_documents/rag_nodes tables yet; re-index the paper in PaperQuay to enable long-document overview.',
      };
    }

    /** @type {{ documentKey: string; sourceType: string; docRow: Record<string, any> | null } | null} */
    let resolved = null;

    const preferredSource = resolveOverviewSource(ragDb, {
      documentKey: id,
      excludedDocumentKeys: [...excludedIds],
    });
    if (preferredSource && (preferredSource.hasNodes || preferredSource.hasDocumentMeta)) {
      const docRow = hasDocsTable
        ? ragDb.prepare(
            'SELECT * FROM rag_documents WHERE document_key = ? AND source_type = ?',
          ).get(preferredSource.documentKey, preferredSource.sourceType) ?? null
        : null;
      resolved = {
        documentKey: preferredSource.documentKey,
        sourceType: preferredSource.sourceType,
        docRow,
      };
    }

    // ADR-0003 Checkpoint 3: re-verify right before exposing persisted data.
    const freshExcluded = typeof service.getExcludedPaperIds === 'function'
      ? service.getExcludedPaperIds()
      : excludedIds;
    if (
      freshExcluded.has(id)
      || docCandidates.some((key) => freshExcluded.has(key))
      || (resolved && freshExcluded.has(resolved.documentKey))
    ) {
      return {
        paperId: id,
        paperTitle: details.title,
        ...source,
        ragEnabled: false,
        ragPaused: true,
        excluded: true,
        overviewStatus: 'excluded',
        overviewModelKey: null,
        overview: null,
        docType: fallbackDocType,
        pageCount: fallbackPageCount,
        isLongDocument: false,
        outlinePreferred: false,
        structureSource: 'excluded',
        structureConfidence: 0,
        chapters: [],
        nodes: [],
        totalNodes: 0,
        completedNodeCount: 0,
        offset: safeOffset,
        limit: safeLimit,
        hasMore: false,
        nextOffset: null,
        locatorState: 'source-limited',
        warning: 'Paper is excluded from the local RAG index (ragEnabled: false); persisted RAG overview and node summaries are withheld.',
      };
    }

    if (!resolved) {
      return {
        paperId: id,
        paperTitle: details.title,
        ...source,
        ragEnabled: true,
        ragPaused: false,
        excluded: false,
        overviewStatus: 'none',
        overviewModelKey: null,
        overview: null,
        docType: fallbackDocType,
        pageCount: fallbackPageCount,
        isLongDocument: false,
        outlinePreferred: false,
        structureSource: 'none',
        structureConfidence: 0,
        chapters: [],
        nodes: [],
        totalNodes: 0,
        completedNodeCount: 0,
        offset: safeOffset,
        limit: safeLimit,
        hasMore: false,
        nextOffset: null,
        locatorState: 'source-limited',
        warning: 'No persisted long-document structure or overview found for this paper yet.',
      };
    }

    const docRow = resolved.docRow;
    const rawParsedOverview = parseJsonObjectSafely(docRow?.overview_json);
    const hasCompletedOverview = Boolean(
      rawParsedOverview
      && (cleanString(rawParsedOverview.executiveSummary)
        || (Array.isArray(rawParsedOverview.chapters) && rawParsedOverview.chapters.length > 0)),
    );
    const cleanedOverview = hasCompletedOverview
      ? (() => {
          const {
            _pendingDocumentGroups: _ignoredGroups,
            _staleOverview: _ignoredStale,
            _legacyNodeDocType: _ignoredLegacyDocType,
            ...rest
          } = rawParsedOverview;
          return rest;
        })()
      : null;
    const rawStatus = cleanString(docRow?.overview_status).toLowerCase();
    const overviewModelKey = cleanString(docRow?.overview_model_key ?? cleanedOverview?.modelKey) || null;
    const pageCount = Number(docRow?.page_count) > 0
      ? Math.trunc(Number(docRow.page_count))
      : fallbackPageCount;
    const docType = cleanString(docRow?.doc_type ?? cleanedOverview?.docType) || fallbackDocType;
    const isLongDocument = Boolean(docRow?.is_long_document);
    const outlinePreferred = Boolean(docRow?.outline_preferred);
    const structureSource = cleanString(docRow?.structure_source) || 'synthetic';
    const rawConfidence = Number(docRow?.structure_confidence);
    const structureConfidence = Number.isFinite(rawConfidence) ? rawConfidence : 0;

    /** @type {Array<Record<string, any>>} */
    let allDepthRows = [];
    let completedNodeCount = 0;
    let currentStructureFingerprint = '';

    if (hasNodesTable) {
      const nodeCols = getTableColumns(ragDb, 'rag_nodes');
      if (nodeCols.has('summary_status') && nodeCols.has('summary_text')) {
        completedNodeCount = Number(ragDb.prepare(`
          SELECT COUNT(*) AS n
          FROM rag_nodes
          WHERE document_key = ?
            AND source_type = ?
            AND lower(COALESCE(summary_status, '')) = 'ready'
            AND length(trim(COALESCE(summary_text, ''))) > 0
        `).get(resolved.documentKey, resolved.sourceType)?.n) || 0;
      }

      const fullFingerprintRows = ragDb.prepare(`
        SELECT node_id, parent_node_id, depth, ordinal, title, role,
               page_start, page_end, chunk_start, chunk_end, chunk_count
        FROM rag_nodes
        WHERE document_key = ? AND source_type = ?
        ORDER BY ordinal ASC, node_id ASC
      `).all(resolved.documentKey, resolved.sourceType);
      if (fullFingerprintRows.length > 0) {
        currentStructureFingerprint = computeStructureFingerprint(
          fullFingerprintRows.map((row) => ({
            nodeId: row.node_id,
            parentNodeId: row.parent_node_id ?? null,
            depth: Number(row.depth) || 1,
            ordinal: Number(row.ordinal) || 0,
            title: row.title,
            role: row.role || 'body',
            pageStart: row.page_start == null ? null : Number(row.page_start),
            pageEnd: row.page_end == null ? null : Number(row.page_end),
            chunkStart: row.chunk_start == null ? null : Number(row.chunk_start),
            chunkEnd: row.chunk_end == null ? null : Number(row.chunk_end),
            chunkCount: Number(row.chunk_count) || 0,
          })),
          structureSource,
        );
      }

      allDepthRows = ragDb.prepare(`
        SELECT *
        FROM rag_nodes
        WHERE document_key = ?
          AND source_type = ?
          AND depth <= ?
        ORDER BY ordinal ASC, node_id ASC
      `).all(resolved.documentKey, resolved.sourceType, safeMaxDepth);
    }

    const savedStructureFingerprint = cleanString(cleanedOverview?.structureFingerprint);
    const isOverviewStale = Boolean(rawParsedOverview?._staleOverview === true)
      || rawStatus === 'stale'
      || Boolean(savedStructureFingerprint && currentStructureFingerprint && savedStructureFingerprint !== currentStructureFingerprint);
    const parsedOverview = isOverviewStale ? null : cleanedOverview;
    const staleOverview = isOverviewStale ? cleanedOverview : null;

    const overviewChaptersById = new Map();
    if (Array.isArray(parsedOverview?.chapters)) {
      for (const ch of parsedOverview.chapters) {
        const nid = cleanString(ch?.nodeId);
        if (nid) overviewChaptersById.set(nid, ch);
      }
    }

    const cacheRows = getCachedNodeSummaries(ragDb, {
      documentKey: resolved.documentKey,
      sourceType: resolved.sourceType,
      exactPhysicalKey: true,
    });
    const cacheLookup = buildSummaryCacheLookup(cacheRows, overviewModelKey || cleanString(parsedOverview?.modelKey));
    const firstBodyPage = computeFirstBodyPage(
      allDepthRows.map((row) => ({
        role: row.role || 'body',
        pageStart: row.page_start,
      })),
      { zeroBased: true },
    );
    const plannedOverview = Boolean(parsedOverview?.version >= 2 || parsedOverview?.planFingerprint);

    const mapNodeRow = (/** @type {any} */ row) => {
      const rawStart = row.page_start === null || row.page_start === undefined ? null : Number(row.page_start);
      const rawEnd = row.page_end === null || row.page_end === undefined ? null : Number(row.page_end);
      const pageIndex = rawStart !== null && Number.isFinite(rawStart) && rawStart >= 0 ? Math.trunc(rawStart) : null;
      const pageStart = pageIndex !== null ? pageIndex + 1 : null;
      const pageEnd = rawEnd !== null && Number.isFinite(rawEnd) && rawEnd >= 0 ? Math.trunc(rawEnd) + 1 : pageStart;
      const pageNumber = pageStart;
      const pathParts = parseSectionPathParts(row.section_path_json);
      const sectionPath = pathParts.length > 0 ? pathParts.join(' > ') : cleanString(row.title);
      const cached = cacheLookup.find(cleanString(row.summary_input_fingerprint), row.node_id);
      const cachedParsed = cached?.parsedSummary && typeof cached.parsedSummary === 'object' ? cached.parsedSummary : null;
      const rawSummaryText = cleanString(cachedParsed?.summary) || cleanString(cached?.summaryText) || (typeof row.summary_text === 'string' ? row.summary_text.trim() : '');
      const hasSummary = rawSummaryText.length > 0;
      const corrupted = hasSummary && isCorruptedSummaryText(rawSummaryText);
      const depth = Number(row.depth) || 1;
      const savedCard = overviewChaptersById.get(row.node_id);
      const subRole = classifySectionSubRole(
        {
          title: row.title,
          sectionPath: pathParts,
          role: row.role || 'body',
          pageStart: pageIndex,
          tokenEstimate: Number(row.token_estimate) || 0,
        },
        { firstBodyPage, pageCount },
      );
      const resolvedKeyPoints = Array.isArray(cachedParsed?.keyPoints) && cachedParsed.keyPoints.length > 0
        ? cachedParsed.keyPoints
        : (Array.isArray(savedCard?.keyPoints) ? savedCard.keyPoints : null);
      const resolvedEquations = Array.isArray(cachedParsed?.keyEquationsOrTables) && cachedParsed.keyEquationsOrTables.length > 0
        ? cachedParsed.keyEquationsOrTables
        : (Array.isArray(savedCard?.keyEquationsOrTables) ? savedCard.keyEquationsOrTables : null);
      return {
        nodeId: row.node_id,
        parentNodeId: row.parent_node_id ?? null,
        depth,
        level: depth,
        ordinal: Number(row.ordinal) || 0,
        title: row.title,
        role: row.role || 'body',
        subRole,
        sectionPath,
        pageIndex,
        pageStart,
        pageEnd,
        pageNumber,
        pageRange: formatPageRangeLabel(pageStart, pageEnd) ?? (cleanString(savedCard?.pageRange) || null),
        chunkStart: row.chunk_start === null || row.chunk_start === undefined ? null : Number(row.chunk_start),
        chunkEnd: row.chunk_end === null || row.chunk_end === undefined ? null : Number(row.chunk_end),
        chunkCount: Number(row.chunk_count) || 0,
        tokenEstimate: Number(row.token_estimate) || 0,
        hasSummary,
        corrupted,
        summaryStatus: corrupted ? 'error' : (cleanString(row.summary_status) || (hasSummary ? 'ready' : 'none')),
        summaryModelKey: cleanString(cached?.modelKey || row.summary_model_key) || null,
        summaryInputFingerprint: cleanString(row.summary_input_fingerprint) || null,
        summaryPreview: includeSummaries && hasSummary ? buildSummaryPreview(rawSummaryText, 240) : null,
        summaryText: includeSummaries && hasSummary ? rawSummaryText : null,
        ...(includeSummaries && resolvedKeyPoints ? { keyPoints: resolvedKeyPoints } : {}),
        ...(includeSummaries && resolvedEquations ? { keyEquationsOrTables: resolvedEquations } : {}),
        locatorState: computeLocatorState({
          paperId: id,
          pageIndex,
          pageNumber,
        }),
      };
    };

    const allMappedNodes = allDepthRows.map(mapNodeRow);
    const totalNodes = allMappedNodes.length;
    const pagedNodes = allMappedNodes.slice(safeOffset, safeOffset + safeLimit);
    const hasMore = safeOffset + pagedNodes.length < totalNodes;
    const nextOffset = hasMore ? safeOffset + pagedNodes.length : null;

    /** @type {Array<Record<string, any>>} */
    const persistedChapterItems = Array.isArray(parsedOverview?.chapters)
      ? parsedOverview.chapters.filter((/** @type {any} */ ch) => ch && typeof ch === 'object')
      : [];

    /** @type {Map<string, Record<string, any>>} */
    const mappedNodeById = new Map();
    /** @type {Map<string, string>} */
    const rawSummaryByNodeId = new Map();
    for (let i = 0; i < allDepthRows.length; i += 1) {
      const row = allDepthRows[i];
      const mapped = allMappedNodes[i];
      if (mapped?.nodeId) {
        mappedNodeById.set(mapped.nodeId, mapped);
        const rawText = typeof row.summary_text === 'string' ? row.summary_text.trim() : '';
        if (rawText) rawSummaryByNodeId.set(mapped.nodeId, rawText);
      }
    }

    if (hasNodesTable && persistedChapterItems.length > 0) {
      /** @type {Set<string>} */
      const missingNodeIds = new Set();
      /** @param {Record<string, any>} item */
      const collectMissingIds = (item) => {
        const nid = cleanString(item?.nodeId);
        if (nid && !mappedNodeById.has(nid)) missingNodeIds.add(nid);
        if (Array.isArray(item?.subSections)) {
          for (const sub of item.subSections) {
            if (sub && typeof sub === 'object') collectMissingIds(sub);
          }
        }
      };
      for (const ch of persistedChapterItems) {
        collectMissingIds(ch);
      }
      if (missingNodeIds.size > 0) {
        const extraRows = ragDb.prepare(`
          SELECT *
          FROM rag_nodes
          WHERE document_key = ?
            AND source_type = ?
            AND node_id IN (SELECT value FROM json_each(?))
        `).all(resolved.documentKey, resolved.sourceType, JSON.stringify([...missingNodeIds]));
        for (const row of extraRows) {
          const mapped = mapNodeRow(row);
          if (mapped?.nodeId) {
            mappedNodeById.set(mapped.nodeId, mapped);
            const rawText = typeof row.summary_text === 'string' ? row.summary_text.trim() : '';
            if (rawText) rawSummaryByNodeId.set(mapped.nodeId, rawText);
          }
        }
      }
    }

    /**
     * Normalize persisted `absorbedTitles` entries (supports both `string[]` from
     * `overviewPlanner.cjs` and structured `{ nodeId, title, pageStart, pageEnd, pageRange }` objects).
     * @param {unknown} rawList
     */
    const normalizeAbsorbedTitles = (rawList) => {
      if (!Array.isArray(rawList) || rawList.length === 0) return null;
      /** @type {Array<string | Record<string, any>>} */
      const out = [];
      for (const item of rawList) {
        if (typeof item === 'string') {
          const cleaned = cleanString(item);
          if (cleaned) out.push(cleaned);
        } else if (item && typeof item === 'object') {
          const absStart = toPositivePage(item.pageStart ?? item.pageNumber)
            ?? toZeroBasedPagePlusOne(item.pageStartIndex);
          const rawAbsEnd = toPositivePage(item.pageEnd)
            ?? toZeroBasedPagePlusOne(item.pageEndIndex);
          const absEnd = (rawAbsEnd !== null && (absStart === null || rawAbsEnd >= absStart) ? rawAbsEnd : null)
            ?? absStart;
          out.push({
            nodeId: cleanString(item.nodeId),
            title: cleanString(item.title),
            pageStart: absStart,
            pageEnd: absEnd,
            pageRange: cleanString(item.pageRange) || formatPageRangeLabel(absStart, absEnd),
          });
        }
      }
      return out.length > 0 ? out : null;
    };

    /**
     * Recursively map persisted `subSections` while respecting `includeSummaries`.
     * @param {unknown} rawSubSections
     * @returns {Array<Record<string, any>> | null}
     */
    const mapPersistedSubSections = (rawSubSections) => {
      if (!Array.isArray(rawSubSections) || rawSubSections.length === 0) return null;
      const items = rawSubSections
        .filter((/** @type {any} */ sub) => sub && typeof sub === 'object')
        .map((/** @type {any} */ sub) => {
          const subNodeId = cleanString(sub.nodeId);
          const subNode = subNodeId ? mappedNodeById.get(subNodeId) : null;
          const hydratedSub = hydrateOverviewChapterCard(sub, {
            nodeById: mappedNodeById,
            cacheLookup,
            modelKey: overviewModelKey || cleanString(parsedOverview?.modelKey),
            planned: plannedOverview,
            fromSavedCards: true,
            outlineZeroBased: false,
            firstBodyPage,
            pageCount,
            includeSummaries: true,
          });
          const subStart = toPositivePage(sub.pageStart ?? sub.pageNumber)
            ?? toZeroBasedPagePlusOne(sub.pageStartIndex)
            ?? subNode?.pageStart
            ?? hydratedSub.pageStart
            ?? null;
          const rawSubEnd = toPositivePage(sub.pageEnd)
            ?? toZeroBasedPagePlusOne(sub.pageEndIndex);
          const subEnd = (rawSubEnd !== null && (subStart === null || rawSubEnd >= subStart) ? rawSubEnd : null)
            ?? subNode?.pageEnd
            ?? hydratedSub.pageEnd
            ?? subStart;
          const subSummary = cleanString(hydratedSub.summary)
            || (subNodeId ? (rawSummaryByNodeId.get(subNodeId) || '') : '');
          const nestedSubSections = mapPersistedSubSections(sub.subSections);
          const nestedAbsorbed = normalizeAbsorbedTitles(sub.absorbedTitles);
          return {
            nodeId: subNodeId,
            title: cleanString(sub.title) || subNode?.title || '',
            subRole: hydratedSub.subRole,
            corrupted: hydratedSub.corrupted,
            pageStart: subStart,
            pageEnd: subEnd,
            pageNumber: subStart,
            pageRange: cleanString(sub.pageRange) || formatPageRangeLabel(subStart, subEnd) || subNode?.pageRange || null,
            ...(sub.absorbed === true ? { absorbed: true } : {}),
            ...(includeSummaries && subSummary ? { summary: subSummary } : {}),
            ...(includeSummaries && Array.isArray(hydratedSub.keyPoints) && hydratedSub.keyPoints.length > 0
              ? { keyPoints: hydratedSub.keyPoints }
              : {}),
            ...(includeSummaries && Array.isArray(hydratedSub.keyEquationsOrTables) && hydratedSub.keyEquationsOrTables.length > 0
              ? { keyEquationsOrTables: hydratedSub.keyEquationsOrTables }
              : {}),
            ...(nestedSubSections ? { subSections: nestedSubSections } : {}),
            ...(nestedAbsorbed ? { absorbedTitles: nestedAbsorbed } : {}),
          };
        });
      return items.length > 0 ? items : null;
    };

    const chapters = persistedChapterItems.length > 0
      ? persistedChapterItems.map((ch) => {
          const nid = cleanString(ch.nodeId);
          const node = nid ? mappedNodeById.get(nid) : null;
          const hydrated = hydrateOverviewChapterCard(ch, {
            nodeById: mappedNodeById,
            cacheLookup,
            modelKey: overviewModelKey || cleanString(parsedOverview?.modelKey),
            planned: plannedOverview,
            fromSavedCards: true,
            outlineZeroBased: false,
            firstBodyPage,
            pageCount,
            includeSummaries: true,
          });
          const pageStart = toPositivePage(ch.pageStart ?? ch.pageNumber)
            ?? toZeroBasedPagePlusOne(ch.pageStartIndex)
            ?? node?.pageStart
            ?? hydrated.pageStart
            ?? null;
          const rawPageEnd = toPositivePage(ch.pageEnd)
            ?? toZeroBasedPagePlusOne(ch.pageEndIndex);
          const pageEnd = (rawPageEnd !== null && (pageStart === null || rawPageEnd >= pageStart) ? rawPageEnd : null)
            ?? node?.pageEnd
            ?? hydrated.pageEnd
            ?? pageStart;
          const pageNumber = pageStart;
          const pageIndex = pageStart !== null ? pageStart - 1 : (node?.pageIndex ?? null);
          const pageRange = cleanString(ch.pageRange)
            || formatPageRangeLabel(pageStart, pageEnd)
            || node?.pageRange
            || null;

          const effectiveSummary = cleanString(hydrated.summary) || (nid ? (rawSummaryByNodeId.get(nid) || '') : '');
          const hasSummary = effectiveSummary.length > 0 || Boolean(node?.hasSummary);
          const corrupted = Boolean(effectiveSummary && isCorruptedSummaryText(effectiveSummary));
          const summaryStatus = corrupted
            ? 'error'
            : (cleanString(ch.summaryStatus) || node?.summaryStatus || (hasSummary ? 'ready' : 'none'));

          const mappedSubSections = mapPersistedSubSections(ch.subSections);
          const mappedAbsorbedTitles = normalizeAbsorbedTitles(ch.absorbedTitles);

          const rawAbsorbedCount = typeof ch.absorbedCount === 'number' && Number.isFinite(ch.absorbedCount)
            ? Math.trunc(ch.absorbedCount)
            : null;
          const absorbedCount = rawAbsorbedCount !== null && rawAbsorbedCount > 0
            ? rawAbsorbedCount
            : (mappedAbsorbedTitles && mappedAbsorbedTitles.length > 0 ? mappedAbsorbedTitles.length : null);
          const contentKind = cleanString(ch.contentKind);

          return {
            nodeId: nid,
            title: cleanString(ch.title) || node?.title || '',
            role: cleanString(ch.role) || node?.role || 'body',
            subRole: hydrated.subRole,
            pageStart,
            pageEnd,
            pageNumber,
            pageRange,
            hasSummary,
            corrupted,
            summaryStatus,
            summary: includeSummaries && hasSummary ? effectiveSummary : null,
            summaryPreview: includeSummaries && hasSummary ? buildSummaryPreview(effectiveSummary, 240) : null,
            summaryText: includeSummaries && hasSummary ? effectiveSummary : null,
            ...(includeSummaries && Array.isArray(hydrated.keyPoints) && hydrated.keyPoints.length > 0
              ? { keyPoints: hydrated.keyPoints }
              : {}),
            ...(includeSummaries && Array.isArray(hydrated.keyEquationsOrTables) && hydrated.keyEquationsOrTables.length > 0
              ? { keyEquationsOrTables: hydrated.keyEquationsOrTables }
              : {}),
            ...(contentKind ? { contentKind } : {}),
            ...(mappedSubSections ? { subSections: mappedSubSections } : {}),
            ...(mappedAbsorbedTitles ? { absorbedTitles: mappedAbsorbedTitles } : {}),
            ...(absorbedCount !== null ? { absorbedCount } : {}),
            locatorState: computeLocatorState({
              paperId: id,
              pageIndex,
              pageNumber,
            }),
          };
        })
      : allMappedNodes
          .filter((node) => (node.depth === 1 || !node.parentNodeId)
            && (!isOverviewStale || !['references', 'index'].includes(cleanString(node.role).toLowerCase())))
          .map((node) => ({
            nodeId: node.nodeId,
            title: node.title,
            role: node.role,
            subRole: node.subRole,
            pageStart: node.pageStart,
            pageEnd: node.pageEnd,
            pageNumber: node.pageNumber,
            pageRange: node.pageRange,
            hasSummary: node.hasSummary,
            corrupted: node.corrupted,
            summaryStatus: node.summaryStatus,
            summaryPreview: node.summaryPreview,
            summaryText: node.summaryText,
            locatorState: node.locatorState,
          }));

    const overviewGranularity = cleanString(parsedOverview?.granularity ?? parsedOverview?.plan?.granularity) || null;
    const overviewPlanFingerprint = cleanString(parsedOverview?.planFingerprint ?? parsedOverview?.plan?.planFingerprint) || null;

    const overviewStatus = isOverviewStale
      ? (['running', 'paused', 'error'].includes(rawStatus) ? rawStatus : 'stale')
      : (rawStatus || (parsedOverview ? 'ready' : (completedNodeCount > 0 ? 'paused' : 'none')));
    const corruptedNodeIdSet = new Set();
    const scanCorrupted = (list) => {
      for (const c of Array.isArray(list) ? list : []) {
        if (c?.corrupted && c.nodeId) corruptedNodeIdSet.add(c.nodeId);
        if (Array.isArray(c?.subSections)) scanCorrupted(c.subSections);
      }
    };
    scanCorrupted(chapters);
    for (const node of allMappedNodes) {
      if (node.corrupted && node.nodeId) corruptedNodeIdSet.add(node.nodeId);
    }
    const corruptedNodeIds = [...corruptedNodeIdSet];
    const executiveSummaryCorrupted = Boolean(
      parsedOverview?.executiveSummary && isCorruptedSummaryText(parsedOverview.executiveSummary),
    );
    // Align completedNodeCount with current active plan when v2 plan is persisted and ready.
    let alignedCompletedNodeCount = completedNodeCount;
    if (plannedOverview && persistedChapterItems.length > 0 && overviewStatus === 'ready') {
      const plannedIds = new Set();
      const stack = [...persistedChapterItems];
      while (stack.length > 0) {
        const cur = stack.pop();
        const cid = cleanString(cur?.nodeId);
        if (cid) plannedIds.add(cid);
        if (Array.isArray(cur?.subSections)) stack.push(...cur.subSections);
      }
      alignedCompletedNodeCount = [...plannedIds].filter((nid) => {
        const mapped = mappedNodeById.get(nid);
        return mapped && mapped.hasSummary && !mapped.corrupted && mapped.summaryStatus === 'ready';
      }).length;
    }
    const longDocOverride = docRow && docRow.long_doc_override !== null && docRow.long_doc_override !== undefined
      ? Boolean(docRow.long_doc_override)
      : null;
    const completeness = cleanString(parsedOverview?.completeness)
      || (parsedOverview ? (overviewStatus === 'ready' ? 'full' : 'partial') : null);
    const hydratedOverview = parsedOverview
      ? { ...parsedOverview, chapters }
      : null;
    const hasPageRanges = pagedNodes.some((node) => node.pageStart !== null && node.pageStart >= 1)
      || chapters.some((chapter) => chapter.pageStart !== null && chapter.pageStart >= 1);
    const locatorState = hasPageRanges ? 'page-grounded' : 'source-limited';

    return {
      paperId: id,
      paperTitle: details.title,
      ...source,
      sourceType: resolved.sourceType,
      ragEnabled: true,
      ragPaused: false,
      excluded: false,
      overviewStatus,
      completeness,
      overviewModelKey,
      ...(currentStructureFingerprint ? { structureFingerprint: currentStructureFingerprint } : {}),
      ...(overviewGranularity ? { granularity: overviewGranularity } : {}),
      ...(overviewPlanFingerprint ? { planFingerprint: overviewPlanFingerprint } : {}),
      overview: hydratedOverview,
      ...(staleOverview ? { staleOverview } : {}),
      docType,
      pageCount,
      isLongDocument,
      longDocOverride,
      outlinePreferred,
      structureSource,
      structureConfidence,
      chapters,
      nodes: pagedNodes,
      totalNodes,
      completedNodeCount: alignedCompletedNodeCount,
      corruptedSummaryCount: corruptedNodeIds.length,
      corruptedNodeIds,
      executiveSummaryCorrupted,
      offset: safeOffset,
      limit: safeLimit,
      hasMore,
      nextOffset,
      locatorState,
    };
  } finally {
    ragDb?.close();
  }
}

/**
 * Lightweight multi-paper projection. Each item keeps the stable getPaperBrief
 * shape while applying the smaller Batch 2 defaults and preserving input order.
 *
 * @param {any} service
 * @param {Record<string, any>} [options]
 */
function getPapersBrief(service, {
  paperIds = [],
  includeOutline = true,
  outlineLimit = 15,
  outlineMaxDepth = 2,
  includeAiSummary = false,
  includeAnnotations = false,
  annotationLimit = 5,
  referenceLimit = 5,
} = {}) {
  if (!Array.isArray(paperIds)) throw new Error('paperIds must be an array');
  const ids = [];
  const seen = new Set();
  for (const value of paperIds) {
    const id = canonicalPaperId(value);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  if (ids.length < 1 || ids.length > 20) throw new Error('paperIds must contain 1 to 20 valid, unique paper IDs');
  const safeOutlineLimit = boundedInt(outlineLimit, 15, 1, 50);
  const safeDepth = boundedInt(outlineMaxDepth, 2, 1, 6);
  const safeAnnotationLimit = boundedInt(annotationLimit, 5, 0, 20);
  const safeReferenceLimit = boundedInt(referenceLimit, 5, 0, 50);
  const papers = [];
  const missingPaperIds = [];
  for (const id of ids) {
    try {
      const brief = service.getPaperBrief({
        paperId: id,
        includeOutline: includeOutline !== false,
        outlineLimit: safeOutlineLimit,
        outlineMaxDepth: safeDepth,
        includeAiSummary: includeAiSummary === true,
        includeAnnotations: includeAnnotations === true && safeAnnotationLimit > 0,
        annotationLimit: Math.max(1, safeAnnotationLimit),
        referenceLimit: Math.max(1, safeReferenceLimit),
      });
      if (safeAnnotationLimit === 0) delete brief.annotations;
      if (safeReferenceLimit === 0) {
        brief.references = { total: brief.references?.total ?? 0, items: [] };
      } else if (Array.isArray(brief.references?.items)) {
        brief.references.items = brief.references.items.slice(0, safeReferenceLimit);
      }
      papers.push(brief);
    } catch (error) {
      if (/does not exist|not found/i.test(String(error?.message || ''))) {
        missingPaperIds.push(id);
        continue;
      }
      throw error;
    }
  }
  return { papers, count: papers.length, missingPaperIds };
}

module.exports = {
  getDocumentOverview,
  getPapersBrief,
};
