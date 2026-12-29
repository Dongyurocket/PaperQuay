'use strict';

const { canonicalPaperId, paperIdCandidates } = require('../../../src/shared/paperIdentity.cjs');
const { normalizeDocType } = require('../../../src/shared/longDocOutline.cjs');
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
 * @param {Iterable<string>} sourceTypes
 * @returns {string | null}
 */
function selectPrimarySourceType(sourceTypes) {
  const list = [...new Set([...sourceTypes].map(cleanString).filter((s) => s && s !== 'note'))];
  if (list.length === 0) return null;
  if (list.includes('mineru-markdown')) return 'mineru-markdown';
  if (list.includes('pdf-text')) return 'pdf-text';
  return list.sort()[0];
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

    const allowedKeys = docCandidates.filter((key) => !excludedIds.has(key));
    /** @type {{ documentKey: string; sourceType: string; docRow: Record<string, any> | null } | null} */
    let resolved = null;

    if (hasDocsTable) {
      for (const key of allowedKeys) {
        const rows = ragDb.prepare(
          "SELECT * FROM rag_documents WHERE document_key = ? AND source_type != 'note'",
        ).all(key);
        if (rows.length > 0) {
          const chosenSource = selectPrimarySourceType(rows.map((/** @type {any} */ r) => r.source_type));
          const chosenRow = rows.find((/** @type {any} */ r) => r.source_type === chosenSource) ?? rows[0];
          resolved = {
            documentKey: chosenRow.document_key,
            sourceType: chosenRow.source_type,
            docRow: chosenRow,
          };
          break;
        }
      }
    }

    if (!resolved && hasNodesTable) {
      for (const key of allowedKeys) {
        const rows = ragDb.prepare(
          "SELECT DISTINCT source_type AS sourceType FROM rag_nodes WHERE document_key = ? AND source_type != 'note'",
        ).all(key);
        if (rows.length > 0) {
          const chosenSource = selectPrimarySourceType(rows.map((/** @type {any} */ r) => r.sourceType));
          if (chosenSource) {
            resolved = {
              documentKey: key,
              sourceType: chosenSource,
              docRow: null,
            };
            break;
          }
        }
      }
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
    const parsedOverview = parseJsonObjectSafely(docRow?.overview_json);
    const rawStatus = cleanString(docRow?.overview_status).toLowerCase();
    const overviewModelKey = cleanString(docRow?.overview_model_key ?? parsedOverview?.modelKey) || null;
    const pageCount = Number(docRow?.page_count) > 0
      ? Math.trunc(Number(docRow.page_count))
      : fallbackPageCount;
    const docType = cleanString(docRow?.doc_type ?? parsedOverview?.docType) || fallbackDocType;
    const isLongDocument = Boolean(docRow?.is_long_document);
    const outlinePreferred = Boolean(docRow?.outline_preferred);
    const structureSource = cleanString(docRow?.structure_source) || 'synthetic';
    const rawConfidence = Number(docRow?.structure_confidence);
    const structureConfidence = Number.isFinite(rawConfidence) ? rawConfidence : 0;

    /** @type {Array<Record<string, any>>} */
    let allDepthRows = [];
    let completedNodeCount = 0;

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

      allDepthRows = ragDb.prepare(`
        SELECT *
        FROM rag_nodes
        WHERE document_key = ?
          AND source_type = ?
          AND depth <= ?
        ORDER BY ordinal ASC, node_id ASC
      `).all(resolved.documentKey, resolved.sourceType, safeMaxDepth);
    }

    const overviewChaptersById = new Map();
    if (Array.isArray(parsedOverview?.chapters)) {
      for (const ch of parsedOverview.chapters) {
        const nid = cleanString(ch?.nodeId);
        if (nid) overviewChaptersById.set(nid, ch);
      }
    }

    const mapNodeRow = (/** @type {any} */ row) => {
      const rawStart = row.page_start === null || row.page_start === undefined ? null : Number(row.page_start);
      const rawEnd = row.page_end === null || row.page_end === undefined ? null : Number(row.page_end);
      const pageIndex = rawStart !== null && Number.isFinite(rawStart) && rawStart >= 0 ? Math.trunc(rawStart) : null;
      const pageStart = pageIndex !== null ? pageIndex + 1 : null;
      const pageEnd = rawEnd !== null && Number.isFinite(rawEnd) && rawEnd >= 0 ? Math.trunc(rawEnd) + 1 : pageStart;
      const pageNumber = pageStart;
      const pathParts = parseSectionPathParts(row.section_path_json);
      const sectionPath = pathParts.length > 0 ? pathParts.join(' > ') : cleanString(row.title);
      const rawSummaryText = typeof row.summary_text === 'string' ? row.summary_text.trim() : '';
      const hasSummary = rawSummaryText.length > 0;
      const depth = Number(row.depth) || 1;
      const savedCard = overviewChaptersById.get(row.node_id);
      return {
        nodeId: row.node_id,
        parentNodeId: row.parent_node_id ?? null,
        depth,
        level: depth,
        ordinal: Number(row.ordinal) || 0,
        title: row.title,
        role: row.role || 'body',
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
        summaryStatus: cleanString(row.summary_status) || (hasSummary ? 'ready' : 'none'),
        summaryModelKey: cleanString(row.summary_model_key) || null,
        summaryPreview: includeSummaries && hasSummary ? buildSummaryPreview(rawSummaryText, 240) : null,
        summaryText: includeSummaries && hasSummary ? rawSummaryText : null,
        ...(includeSummaries && Array.isArray(savedCard?.keyPoints) ? { keyPoints: savedCard.keyPoints } : {}),
        ...(includeSummaries && Array.isArray(savedCard?.keyEquationsOrTables)
          ? { keyEquationsOrTables: savedCard.keyEquationsOrTables }
          : {}),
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

    const chapters = allMappedNodes
      .filter((node) => node.depth === 1 || !node.parentNodeId)
      .map((node) => ({
        nodeId: node.nodeId,
        title: node.title,
        role: node.role,
        pageStart: node.pageStart,
        pageEnd: node.pageEnd,
        pageNumber: node.pageNumber,
        pageRange: node.pageRange,
        hasSummary: node.hasSummary,
        summaryStatus: node.summaryStatus,
        summaryPreview: node.summaryPreview,
        summaryText: node.summaryText,
        locatorState: node.locatorState,
      }));

    const overviewStatus = rawStatus || (parsedOverview ? 'ready' : (completedNodeCount > 0 ? 'paused' : 'none'));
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
      overviewModelKey,
      overview: parsedOverview,
      docType,
      pageCount,
      isLongDocument,
      outlinePreferred,
      structureSource,
      structureConfidence,
      chapters,
      nodes: pagedNodes,
      totalNodes,
      completedNodeCount,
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
