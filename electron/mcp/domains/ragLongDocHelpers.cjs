'use strict';

const { canonicalPaperId, paperIdCandidates } = require('../../../src/shared/paperIdentity.cjs');
const { aggregateLocatorState, computeLocatorState } = require('../../../src/shared/locatorState.cjs');
const { boundedInt, cleanString } = require('./shared.cjs');

/** @returns {any} */
function loadMineruDomain() {
  return require('./mineru.cjs');
}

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
 * Normalize a stored `section_path` (JSON array string or `>`-delimited string) into a clean readable string.
 * @param {unknown} rawValue
 * @returns {string | null}
 */
function formatSectionPath(rawValue) {
  const trimmed = cleanString(rawValue);
  if (!trimmed) return null;
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        const parts = parsed
          .filter((part) => typeof part === 'string')
          .map((part) => part.trim())
          .filter(Boolean);
        return parts.length > 0 ? parts.join(' > ') : null;
      }
    } catch {}
  }
  return trimmed;
}

/**
 * @param {number | null} pageStartOneBased
 * @param {number | null} pageEndOneBased
 * @returns {string | null}
 */
function formatPageRangeLabel(pageStartOneBased, pageEndOneBased) {
  if (typeof pageStartOneBased !== 'number' || !Number.isSafeInteger(pageStartOneBased) || pageStartOneBased < 1) {
    return null;
  }
  if (typeof pageEndOneBased === 'number' && Number.isSafeInteger(pageEndOneBased) && pageEndOneBased > pageStartOneBased) {
    return `pp. ${pageStartOneBased}-${pageEndOneBased}`;
  }
  return `p. ${pageStartOneBased}`;
}

/**
 * @param {Iterable<string>} sourceTypes
 * @returns {string | null}
 */
function pickPreferredSourceType(sourceTypes) {
  const list = [...new Set([...sourceTypes].map(cleanString).filter((s) => s && s !== 'note'))];
  if (list.length === 0) return null;
  if (list.includes('mineru-markdown')) return 'mineru-markdown';
  if (list.includes('pdf-text')) return 'pdf-text';
  return list.sort()[0];
}

/**
 * Validate and normalize optional MCP `search_knowledge_base` range filters
 * (translating 1-based `pageStart`/`pageEnd` to 0-based `page_index`).
 *
 * @param {{
 *   pageStart?: number | null;
 *   pageEnd?: number | null;
 *   sectionIds?: string[] | null;
 *   sectionPathPrefix?: string;
 *   nodeId?: string;
 * }} [options]
 */
function normalizeSearchRangeFilters({
  pageStart = null,
  pageEnd = null,
  sectionIds = null,
  sectionPathPrefix = '',
  nodeId = '',
} = {}) {
  if (pageStart !== null && pageStart !== undefined && (!Number.isSafeInteger(pageStart) || pageStart < 1)) {
    throw new Error('pageStart must be an integer >= 1');
  }
  if (pageEnd !== null && pageEnd !== undefined && (!Number.isSafeInteger(pageEnd) || pageEnd < 1)) {
    throw new Error('pageEnd must be an integer >= 1');
  }
  if (pageStart != null && pageEnd != null && pageStart > pageEnd) {
    throw new Error('pageStart must be <= pageEnd');
  }
  if (sectionIds !== null && sectionIds !== undefined && !Array.isArray(sectionIds)) {
    throw new Error('sectionIds must be an array of strings');
  }

  const cleanSectionIds = Array.isArray(sectionIds)
    ? [...new Set(sectionIds.map(cleanString).filter(Boolean))]
    : [];

  return {
    pageStart: pageStart != null ? pageStart - 1 : null,
    pageEnd: pageEnd != null ? pageEnd - 1 : null,
    sectionIds: cleanSectionIds.length > 0 ? cleanSectionIds : null,
    sectionPathPrefix: cleanString(sectionPathPrefix) || null,
    nodeId: cleanString(nodeId) || null,
  };
}

/**
 * Read a MinerU heading span fallback without touching any RAG database.
 * @param {any} service
 * @param {{ paperId: string; nodeId: string; sectionId: string; offset: number; limit: number; maxChars: number }} params
 */
function tryMineruSectionFallback(service, { paperId, nodeId, sectionId, offset, limit, maxChars }) {
  let paperTitle = '';
  try {
    paperTitle = cleanString(service.getPaperDetails({ paperId })?.title);
  } catch {}
  return loadMineruDomain().readMineruSectionBlocks(service, {
    paperId,
    paperTitle,
    nodeId,
    sectionId,
    offset,
    limit,
    maxChars,
  });
}

/**
 * ADR-0003 safe handler for `read_paper_content(nodeId|sectionId)` when `ragEnabled === false`.
 * Never touches `rag_nodes` or `rag_chunks`; falls back cleanly to local MinerU file blocks if available.
 *
 * @param {any} service
 * @param {{
 *   paperId: string;
 *   nodeId: string;
 *   sectionId: string;
 *   offset: number;
 *   limit: number;
 *   maxChars: number;
 *   emptyPaging: Record<string, any>;
 * }} params
 */
function readExcludedSectionFallback(service, {
  paperId,
  nodeId,
  sectionId,
  offset,
  limit,
  maxChars,
  emptyPaging,
}) {
  const mineruFallback = tryMineruSectionFallback(service, {
    paperId,
    nodeId,
    sectionId,
    offset,
    limit,
    maxChars,
  });
  if (mineruFallback) {
    return {
      ...mineruFallback,
      ragExcluded: true,
    };
  }
  return {
    paperId,
    nodeId: nodeId || null,
    sectionId: sectionId || null,
    sectionTitle: null,
    pageStart: null,
    pageEnd: null,
    pageRange: null,
    chunks: [],
    total: 0,
    ...emptyPaging,
    truncated: false,
    returnedChars: 0,
    maxChars,
    ragExcluded: true,
    locatorState: 'source-limited',
    message: 'Paper is excluded from the local RAG index and no matching MinerU section was found.',
  };
}

/**
 * Section / Node reading mode (`nodeId` or `sectionId`) for `read_paper_content`,
 * resolving `rag_nodes` subtrees, `rag_chunks.node_id`/`section_id`, legacy fallbacks,
 * MinerU cache fallback, pagination, character budgets, ADR-0003 guards, and `locatorState`.
 *
 * @param {{
 *   service: any;
 *   ragDb: any;
 *   paperId: string;
 *   docCandidates: string[];
 *   sourceType: string;
 *   keyBySource: Map<string, string>;
 *   availableSources: string[];
 *   chunkColumns: Set<string>;
 *   readyClause: string;
 *   cleanNodeId: string;
 *   cleanSectionId: string;
 *   offset: number;
 *   safeLimit: number;
 *   maxChars: number;
 *   emptyPaging: Record<string, any>;
 * }} params
 */
function readRagSectionContent({
  service,
  ragDb,
  paperId,
  docCandidates,
  sourceType,
  keyBySource,
  availableSources,
  chunkColumns,
  readyClause,
  cleanNodeId,
  cleanSectionId,
  offset,
  safeLimit,
  maxChars,
  emptyPaging,
}) {
  const hasNodesTable = hasTable(ragDb, 'rag_nodes');
  const selectSectionId = chunkColumns.has('section_id') ? ', c.section_id AS sectionId' : '';
  const selectSectionPath = chunkColumns.has('section_path') ? ', c.section_path AS sectionPath' : '';
  const selectNodeId = chunkColumns.has('node_id') ? ', c.node_id AS nodeId' : '';
  const explicitSource = sourceType !== 'auto' && sourceType !== 'all' ? sourceType : null;

  /** @param {string} targetId */
  const lookupRagNode = (targetId) => {
    if (!hasNodesTable || !targetId) return null;
    for (const key of docCandidates) {
      const rows = explicitSource
        ? ragDb.prepare(
            'SELECT * FROM rag_nodes WHERE document_key = ? AND source_type = ? AND node_id = ?',
          ).all(key, explicitSource, targetId)
        : ragDb.prepare(
            "SELECT * FROM rag_nodes WHERE document_key = ? AND source_type != 'note' AND node_id = ?",
          ).all(key, targetId);
      if (rows.length > 0) {
        const chosen = explicitSource || pickPreferredSourceType(rows.map((/** @type {any} */ r) => r.source_type));
        return rows.find((/** @type {any} */ r) => r.source_type === chosen) ?? rows[0];
      }
    }
    return null;
  };

  /** @param {any} targetNode */
  const loadChunksForNode = (targetNode) => {
    const tDocKey = targetNode.document_key;
    const tSource = targetNode.source_type;
    const descendantRows = ragDb.prepare(`
      WITH RECURSIVE subtree(node_id) AS (
        SELECT node_id FROM rag_nodes
        WHERE document_key = ? AND source_type = ? AND node_id = ?
        UNION
        SELECT n.node_id
        FROM rag_nodes n
        JOIN subtree s ON n.parent_node_id = s.node_id
        WHERE n.document_key = ? AND n.source_type = ?
      )
      SELECT node_id AS nodeId FROM subtree
    `).all(tDocKey, tSource, targetNode.node_id, tDocKey, tSource);
    const descendantIds = descendantRows.map((/** @type {any} */ r) => r.nodeId).filter(Boolean);

    /** @type {Array<Record<string, any>>} */
    let rows = [];
    if (chunkColumns.has('node_id') && descendantIds.length > 0) {
      rows = ragDb.prepare(`
        SELECT c.chunk_id AS chunkId, c.source_type AS sourceType, c.chunk_index AS chunkIndex,
               c.page_index AS pageIndex, c.block_id AS blockId${selectSectionId}${selectSectionPath}${selectNodeId},
               c.text
        FROM rag_chunks c
        WHERE c.document_key = ? AND c.source_type = ?
          AND c.node_id IN (SELECT value FROM json_each(?))
          ${readyClause}
        ORDER BY c.chunk_index ASC, c.id ASC
      `).all(tDocKey, tSource, JSON.stringify(descendantIds));
    }
    if (rows.length === 0 && targetNode.chunk_start != null && targetNode.chunk_end != null
      && Number(targetNode.chunk_end) >= Number(targetNode.chunk_start)) {
      rows = ragDb.prepare(`
        SELECT c.chunk_id AS chunkId, c.source_type AS sourceType, c.chunk_index AS chunkIndex,
               c.page_index AS pageIndex, c.block_id AS blockId${selectSectionId}${selectSectionPath}${selectNodeId},
               c.text
        FROM rag_chunks c
        WHERE c.document_key = ? AND c.source_type = ?
          AND c.chunk_index BETWEEN ? AND ?
          ${readyClause}
        ORDER BY c.chunk_index ASC, c.id ASC
      `).all(tDocKey, tSource, Number(targetNode.chunk_start), Number(targetNode.chunk_end));
    }
    if (rows.length === 0 && targetNode.page_start != null && targetNode.page_end != null
      && Number(targetNode.page_end) >= Number(targetNode.page_start)) {
      rows = ragDb.prepare(`
        SELECT c.chunk_id AS chunkId, c.source_type AS sourceType, c.chunk_index AS chunkIndex,
               c.page_index AS pageIndex, c.block_id AS blockId${selectSectionId}${selectSectionPath}${selectNodeId},
               c.text
        FROM rag_chunks c
        WHERE c.document_key = ? AND c.source_type = ?
          AND c.page_index BETWEEN ? AND ?
          ${readyClause}
        ORDER BY COALESCE(c.page_index, 999999), c.chunk_index ASC, c.id ASC
      `).all(tDocKey, tSource, Number(targetNode.page_start), Number(targetNode.page_end));
    }
    return rows;
  };

  /** @param {'node_id' | 'section_id'} colName @param {string} colValue */
  const loadChunksByColumn = (colName, colValue) => {
    if (!chunkColumns.has(colName) || !colValue) return [];
    const targetPairs = explicitSource
      ? (keyBySource.has(explicitSource) ? [[explicitSource, keyBySource.get(explicitSource)]] : [])
      : sourceType === 'auto'
        ? (() => {
            const pref = pickPreferredSourceType(keyBySource.keys());
            return pref ? [[pref, keyBySource.get(pref)]] : [];
          })()
        : [...keyBySource.entries()];
    if (targetPairs.length === 0) return [];
    const pairConditions = targetPairs.map(() => '(c.document_key = ? AND c.source_type = ?)').join(' OR ');
    /** @type {any[]} */
    const pairParams = [];
    for (const [src, docKey] of targetPairs) {
      pairParams.push(docKey, src);
    }
    return ragDb.prepare(`
      SELECT c.chunk_id AS chunkId, c.source_type AS sourceType, c.chunk_index AS chunkIndex,
             c.page_index AS pageIndex, c.block_id AS blockId${selectSectionId}${selectSectionPath}${selectNodeId},
             c.text
      FROM rag_chunks c
      WHERE (${pairConditions})
        AND c.${colName} = ?
        ${readyClause}
      ORDER BY c.source_type ASC, COALESCE(c.page_index, 999999), c.chunk_index ASC, c.id ASC
    `).all(...pairParams, colValue);
  };

  let targetNode = null;
  /** @type {Array<Record<string, any>>} */
  let sectionRows = [];

  if (cleanNodeId) {
    targetNode = lookupRagNode(cleanNodeId);
    if (targetNode) {
      sectionRows = loadChunksForNode(targetNode);
    } else {
      sectionRows = loadChunksByColumn('node_id', cleanNodeId);
      if (sectionRows.length === 0) {
        sectionRows = loadChunksByColumn('section_id', cleanNodeId);
      }
    }
  } else if (cleanSectionId) {
    sectionRows = loadChunksByColumn('section_id', cleanSectionId);
    if (sectionRows.length === 0) {
      targetNode = lookupRagNode(cleanSectionId);
      if (targetNode) {
        sectionRows = loadChunksForNode(targetNode);
      }
    }
  }

  // ADR-0003 Checkpoint 2/3: verify paper wasn't excluded while reading.
  const freshExcluded = service.getExcludedPaperIds();
  if (docCandidates.some((key) => freshExcluded.has(key))) {
    return {
      paperId,
      nodeId: cleanNodeId || null,
      sectionId: cleanSectionId || null,
      sectionTitle: null,
      pageStart: null,
      pageEnd: null,
      pageRange: null,
      chunks: [],
      total: 0,
      ...emptyPaging,
      truncated: false,
      returnedChars: 0,
      maxChars,
      ragExcluded: true,
      locatorState: 'source-limited',
    };
  }

  if (!targetNode && sectionRows.length === 0) {
    const mineruFallback = tryMineruSectionFallback(service, {
      paperId,
      nodeId: cleanNodeId,
      sectionId: cleanSectionId,
      offset,
      limit: safeLimit,
      maxChars,
    });
    if (mineruFallback) return mineruFallback;

    return {
      paperId,
      nodeId: cleanNodeId || null,
      sectionId: cleanSectionId || null,
      sectionTitle: null,
      pageStart: null,
      pageEnd: null,
      pageRange: null,
      chunks: [],
      total: 0,
      ...emptyPaging,
      availableSources,
      effectiveSource: null,
      fallbackUsed: false,
      fallbackPages: [],
      truncated: false,
      returnedChars: 0,
      maxChars,
      locatorState: 'source-limited',
      message: `No matching ${cleanNodeId ? 'nodeId' : 'sectionId'} was found in the indexed paper.`,
    };
  }

  const matchedTotal = sectionRows.length;
  const slicedRows = sectionRows.slice(offset, offset + safeLimit);
  let returnedChars = 0;
  let budgetTruncated = false;
  /** @type {Array<Record<string, any>>} */
  const chunks = [];
  for (const row of slicedRows) {
    const remaining = maxChars - returnedChars;
    if (remaining <= 0) {
      budgetTruncated = true;
      break;
    }
    const pageIdx = row.pageIndex !== null && row.pageIndex !== undefined ? Number(row.pageIndex) : null;
    const pageNum = pageIdx !== null ? pageIdx + 1 : null;
    const sectionPathValue = formatSectionPath(row.sectionPath);
    const text = String(row.text ?? '');
    const clippedText = text.length <= remaining ? text : text.slice(0, remaining);
    if (text.length > remaining) budgetTruncated = true;
    returnedChars += clippedText.length;
    chunks.push({
      chunkId: row.chunkId,
      sourceType: row.sourceType,
      chunkIndex: Number(row.chunkIndex) || 0,
      pageIndex: pageIdx,
      pageNumber: pageNum,
      blockId: row.blockId || null,
      sectionId: row.sectionId || null,
      sectionPath: sectionPathValue,
      nodeId: row.nodeId || targetNode?.node_id || null,
      text: clippedText,
      locatorState: computeLocatorState({
        paperId,
        pageIndex: pageIdx,
        blockId: row.blockId,
        chunkId: row.chunkId,
        sectionTitle: sectionPathValue || targetNode?.title,
        fallbackOnly: pageIdx == null,
      }),
    });
    if (budgetTruncated) break;
  }

  const nodePageStart = targetNode && targetNode.page_start != null ? Number(targetNode.page_start) + 1 : null;
  const nodePageEnd = targetNode && targetNode.page_end != null ? Number(targetNode.page_end) + 1 : nodePageStart;
  const chunkPages = sectionRows
    .map((r) => (r.pageIndex != null ? Number(r.pageIndex) + 1 : null))
    .filter((n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 1);
  const resolvedPageStart = nodePageStart ?? (chunkPages.length > 0 ? Math.min(.../** @type {number[]} */ (chunkPages)) : null);
  const resolvedPageEnd = nodePageEnd ?? (chunkPages.length > 0 ? Math.max(.../** @type {number[]} */ (chunkPages)) : resolvedPageStart);
  const firstPath = sectionRows.length > 0 ? formatSectionPath(sectionRows[0].sectionPath) : null;
  const resolvedSectionTitle = cleanString(targetNode?.title)
    || (firstPath ? firstPath.split(' > ').at(-1) || firstPath : null);
  const returnedSources = [...new Set(chunks.map((c) => c.sourceType))];
  const hasMore = offset + chunks.length < matchedTotal;

  return {
    paperId,
    nodeId: cleanString(targetNode?.node_id) || cleanNodeId || (chunks[0]?.nodeId ?? null),
    sectionId: cleanSectionId || (chunks[0]?.sectionId ?? null),
    sectionTitle: resolvedSectionTitle || null,
    pageStart: resolvedPageStart,
    pageEnd: resolvedPageEnd,
    pageRange: formatPageRangeLabel(resolvedPageStart, resolvedPageEnd),
    chunks,
    matchedTotal,
    offset,
    hasMore,
    nextOffset: hasMore ? offset + chunks.length : null,
    total: chunks.length,
    availableSources,
    effectiveSource: returnedSources.length > 1 ? 'mixed' : returnedSources[0] || targetNode?.source_type || availableSources[0] || null,
    fallbackUsed: false,
    fallbackPages: [],
    truncated: budgetTruncated || hasMore,
    returnedChars,
    maxChars,
    locatorState: chunks.length > 0
      ? aggregateLocatorState(chunks)
      : computeLocatorState({ paperId, pageNumber: resolvedPageStart, sectionTitle: resolvedSectionTitle }),
  };
}

/**
 * Validate and normalize `read_paper_content` arguments.
 *
 * @param {Record<string, any>} [options]
 */
function parseReadPaperContentOptions({
  paperId,
  pageIndex = null,
  pageNumber = null,
  pageStart = null,
  pageEnd = null,
  offset = 0,
  limit = 20,
  sourceType = 'auto',
  blockId = '',
  chunkId = '',
  sectionId = '',
  nodeId = '',
  around = 2,
  maxChars = 24000,
} = {}) {
  const id = canonicalPaperId(paperId);
  if (!id) throw new Error('paperId is required');
  const docCandidates = paperIdCandidates(id);
  const docPlaceholders = docCandidates.map(() => '?').join(', ');

  if (!['auto', 'mineru-markdown', 'pdf-text', 'all'].includes(sourceType)) {
    throw new Error(`Invalid sourceType: ${sourceType}`);
  }

  const hasPageIndex = pageIndex !== null && pageIndex !== undefined;
  const hasPageNumber = pageNumber !== null && pageNumber !== undefined;
  const hasRange = pageStart != null || pageEnd != null;
  const cleanBlockId = cleanString(blockId);
  const cleanChunkId = cleanString(chunkId);
  const cleanSectionId = cleanString(sectionId);
  const cleanNodeId = cleanString(nodeId);
  const hasBlockAnchor = Boolean(cleanBlockId);
  const hasChunkAnchor = Boolean(cleanChunkId);
  const hasSectionMode = Boolean(cleanSectionId || cleanNodeId);

  if (cleanNodeId && cleanSectionId) throw new Error('nodeId and sectionId are mutually exclusive');
  if (hasSectionMode && (hasBlockAnchor || hasChunkAnchor)) {
    throw new Error('nodeId/sectionId are mutually exclusive with blockId/chunkId');
  }
  if (hasSectionMode && (hasPageIndex || hasPageNumber || hasRange)) {
    throw new Error('nodeId/sectionId are mutually exclusive with pageIndex/pageNumber/pageStart/pageEnd');
  }
  if (hasBlockAnchor && hasChunkAnchor) throw new Error('blockId and chunkId are mutually exclusive');
  if ((hasBlockAnchor || hasChunkAnchor) && (hasPageIndex || hasPageNumber || hasRange)) {
    throw new Error('blockId/chunkId are mutually exclusive with pageIndex/pageNumber/pageStart/pageEnd');
  }
  if (!Number.isSafeInteger(around) || around < 0 || around > 10) {
    throw new Error('around must be an integer from 0 to 10');
  }
  if (!Number.isSafeInteger(maxChars) || maxChars < 500 || maxChars > 80000) {
    throw new Error('maxChars must be an integer from 500 to 80000');
  }
  if (hasPageIndex && hasPageNumber) throw new Error('pageIndex and pageNumber are mutually exclusive');
  if (hasRange && (hasPageIndex || hasPageNumber)) {
    throw new Error('pageStart/pageEnd are mutually exclusive with pageIndex/pageNumber');
  }
  for (const [name, value] of Object.entries({ pageIndex, pageNumber, pageStart, pageEnd, offset })) {
    if (value != null && (!Number.isSafeInteger(value) || value < (name === 'pageIndex' || name === 'offset' ? 0 : 1))) {
      throw new Error(`${name} must be an integer >= ${name === 'pageIndex' || name === 'offset' ? 0 : 1}`);
    }
  }
  const rangeStart = pageStart ?? pageEnd;
  const rangeEnd = pageEnd ?? pageStart;
  if (hasRange && rangeStart > rangeEnd) throw new Error('pageStart must be <= pageEnd');
  if (hasRange && rangeEnd - rangeStart + 1 > 20) throw new Error('Page range must span at most 20 pages');

  return {
    id,
    docCandidates,
    docPlaceholders,
    sourceType,
    offset,
    around,
    maxChars,
    hasPageIndex,
    hasPageNumber,
    hasRange,
    cleanBlockId,
    cleanChunkId,
    cleanSectionId,
    cleanNodeId,
    hasBlockAnchor,
    hasChunkAnchor,
    hasSectionMode,
    rangeStart,
    rangeEnd,
    wantedPage: hasPageNumber ? pageNumber - 1 : pageIndex,
    safeLimit: boundedInt(limit, 20, 1, 100),
    emptyPaging: { matchedTotal: 0, offset, hasMore: false, nextOffset: null },
  };
}

/**
 * Execute standard (anchor / page / page-range / paginated) chunk reads for `read_paper_content`.
 *
 * @param {{
 *   ragDb: any;
 *   id: string;
 *   docCandidates: string[];
 *   docPlaceholders: string;
 *   sourceType: string;
 *   keyBySource: Map<string, string>;
 *   availableSources: string[];
 *   readyClause: string;
 *   hasPageIndex: boolean;
 *   hasPageNumber: boolean;
 *   hasRange: boolean;
 *   rangeStart: number | null;
 *   rangeEnd: number | null;
 *   wantedPage: number | null;
 *   hasBlockAnchor: boolean;
 *   hasChunkAnchor: boolean;
 *   cleanBlockId: string;
 *   cleanChunkId: string;
 *   around: number;
 *   offset: number;
 *   safeLimit: number;
 *   maxChars: number;
 *   emptyPaging: Record<string, any>;
 * }} params
 */
function readStandardPaperChunks({
  ragDb,
  id,
  docCandidates,
  docPlaceholders,
  sourceType,
  keyBySource,
  availableSources,
  readyClause,
  hasPageIndex,
  hasPageNumber,
  hasRange,
  rangeStart,
  rangeEnd,
  wantedPage,
  hasBlockAnchor,
  hasChunkAnchor,
  cleanBlockId,
  cleanChunkId,
  around,
  offset,
  safeLimit,
  maxChars,
  emptyPaging,
}) {
  const anchorMode = hasBlockAnchor || hasChunkAnchor;
  let anchor = null;
  if (anchorMode) {
    const anchorWhere = hasBlockAnchor ? 'c.block_id = ?' : 'c.chunk_id = ?';
    const anchorValue = hasBlockAnchor ? cleanBlockId : cleanChunkId;
    const anchorParams = [...docCandidates, anchorValue];
    const anchorSourceCondition = sourceType !== 'auto' && sourceType !== 'all'
      ? 'AND c.source_type = ?'
      : '';
    if (anchorSourceCondition) anchorParams.push(sourceType);
    const anchorRows = ragDb.prepare(`
      SELECT c.document_key AS documentKey, c.source_type AS sourceType,
             c.chunk_id AS chunkId, c.chunk_index AS chunkIndex,
             c.page_index AS pageIndex, c.block_id AS blockId, c.text
      FROM rag_chunks c
      WHERE c.document_key IN (${docPlaceholders})
        AND c.source_type != 'note'
        AND ${anchorWhere}
        ${anchorSourceCondition}
        ${readyClause}
      ORDER BY CASE c.source_type
        WHEN 'mineru-markdown' THEN 0
        WHEN 'pdf-text' THEN 1
        ELSE 2
      END, c.chunk_index
      LIMIT 1
    `).all(...anchorParams);
    anchor = anchorRows[0] || null;
    if (!anchor) {
      return {
        paperId: id,
        chunks: [],
        total: 0,
        ...emptyPaging,
        ...(hasBlockAnchor ? { anchorBlockId: cleanBlockId } : { anchorChunkId: cleanChunkId }),
        around,
        maxChars,
        truncated: false,
        returnedChars: 0,
        locatorState: computeLocatorState({ paperId: id, blockId: cleanBlockId, chunkId: cleanChunkId }),
        message: `No matching ${hasBlockAnchor ? 'blockId' : 'chunkId'} was found in the indexed paper.`,
      };
    }
  }

  const hasPage = hasPageIndex || hasPageNumber;
  const conditions = ["c.source_type != 'note'"];
  /** @type {any[]} */
  const params = [];
  if (anchorMode) {
    conditions.push('c.document_key = ?', 'c.source_type = ?', 'c.chunk_index BETWEEN ? AND ?');
    params.push(
      anchor.documentKey,
      anchor.sourceType,
      Math.max(0, Number(anchor.chunkIndex) - around),
      Number(anchor.chunkIndex) + around,
    );
  } else {
    if (hasPage) { conditions.push('c.page_index = ?'); params.push(wantedPage); }
    if (hasRange) {
      conditions.push('c.page_index BETWEEN ? AND ?');
      params.push(Number(rangeStart) - 1, Number(rangeEnd) - 1);
    }
  }

  const dual = !anchorMode && sourceType === 'auto' && keyBySource.has('mineru-markdown') && keyBySource.has('pdf-text');
  if (!anchorMode) {
    if (sourceType !== 'all' && sourceType !== 'auto') {
      const chosenKey = keyBySource.get(sourceType);
      if (chosenKey) {
        conditions.push('c.document_key = ?', 'c.source_type = ?');
        params.push(chosenKey, sourceType);
      } else {
        conditions.push('0');
      }
    } else if (dual) {
      const mineruKey = keyBySource.get('mineru-markdown');
      const pdfKey = keyBySource.get('pdf-text');
      conditions.push("((c.document_key = ? AND c.source_type = 'mineru-markdown') OR (c.document_key = ? AND c.source_type = 'pdf-text' AND NOT EXISTS (SELECT 1 FROM rag_chunks m WHERE m.document_key = ? AND m.source_type = 'mineru-markdown' AND m.page_index IS c.page_index)))");
      params.push(mineruKey, pdfKey, mineruKey);
    } else if (sourceType === 'auto') {
      const primarySource = availableSources[0];
      if (primarySource) {
        conditions.push('c.document_key = ?', 'c.source_type = ?');
        params.push(keyBySource.get(primarySource), primarySource);
      } else {
        conditions.push('0');
      }
    } else if (keyBySource.size > 0) {
      const pairs = [...keyBySource.entries()];
      conditions.push(`(${pairs.map(() => '(c.document_key = ? AND c.source_type = ?)').join(' OR ')})`);
      for (const [src, docKey] of pairs) {
        params.push(docKey, src);
      }
    } else {
      conditions.push('0');
    }
  }

  const order = anchorMode
    ? 'c.chunk_index ASC'
    : sourceType === 'all' ? 'c.source_type ASC, c.chunk_index ASC' : 'COALESCE(c.page_index, 999999), c.chunk_index';
  const matchedTotal = Number(ragDb.prepare(`SELECT COUNT(*) AS n FROM rag_chunks c WHERE ${conditions.join(' AND ')} ${readyClause}`).get(...params)?.n) || 0;
  const rows = ragDb.prepare(`SELECT c.chunk_id AS chunkId, c.source_type AS sourceType, c.chunk_index AS chunkIndex, c.page_index AS pageIndex, c.block_id AS blockId, c.text FROM rag_chunks c WHERE ${conditions.join(' AND ')} ${readyClause} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...params, safeLimit, offset);
  let chunks = rows.map((/** @type {any} */ row) => ({
    ...row,
    pageIndex: row.pageIndex !== null ? Number(row.pageIndex) : null,
    pageNumber: row.pageIndex !== null ? Number(row.pageIndex) + 1 : null,
    ...(anchorMode ? { isAnchor: (
      hasBlockAnchor ? row.blockId === cleanBlockId : row.chunkId === cleanChunkId
    ) } : {}),
  }));
  let returnedChars = 0;
  let budgetTruncated = false;
  chunks = chunks.reduce((/** @type {any[]} */ selected, /** @type {any} */ chunk) => {
    const text = String(chunk.text ?? '');
    const remaining = maxChars - returnedChars;
    if (remaining <= 0) {
      budgetTruncated = true;
      return selected;
    }
    if (text.length <= remaining) {
      returnedChars += text.length;
      selected.push(chunk);
      return selected;
    }
    selected.push({ ...chunk, text: text.slice(0, remaining) });
    returnedChars += remaining;
    budgetTruncated = true;
    return selected;
  }, []);
  chunks = chunks.map((/** @type {any} */ chunk) => ({
    ...chunk,
    locatorState: computeLocatorState({
      paperId: id,
      pageIndex: chunk.pageIndex,
      blockId: chunk.blockId,
      chunkId: chunk.chunkId,
      fallbackOnly: chunk.pageIndex == null,
    }),
  }));
  const fallbackPages = dual
    ? [...new Set(chunks.filter((/** @type {any} */ row) => row.sourceType === 'pdf-text' && row.pageIndex !== null).map((/** @type {any} */ row) => row.pageIndex + 1))].sort((x, y) => x - y)
    : [];
  const returnedSources = [...new Set(chunks.map((/** @type {any} */ row) => row.sourceType))];
  const effectiveSource = sourceType === 'all' ? 'all' : sourceType !== 'auto' ? sourceType : returnedSources.length > 1 ? 'mixed' : returnedSources[0] || availableSources[0] || null;
  const hasMore = offset + chunks.length < matchedTotal;
  const headingOnly = hasPage && chunks.length > 0 && chunks.every((/** @type {any} */ chunk) =>
    /^(?:#{1,6}[^\S\r\n]+[^\r\n]+(?:\r?\n|$))+$/u.test(String(chunk.text).trim()));
  return {
    paperId: id,
    chunks,
    matchedTotal,
    offset,
    hasMore,
    nextOffset: hasMore ? offset + chunks.length : null,
    ...(headingOnly ? { pageNotice: 'This page only contains heading chunk(s). Body text may continue from the previous page or begin on the next page.' } : {}),
    total: chunks.length,
    availableSources,
    effectiveSource,
    fallbackUsed: dual && chunks.some((/** @type {any} */ row) => row.sourceType === 'pdf-text'),
    fallbackPages,
    ...(anchorMode ? {
      ...(hasBlockAnchor ? { anchorBlockId: cleanBlockId } : { anchorChunkId: cleanChunkId }),
      around,
    } : {}),
    truncated: budgetTruncated || hasMore,
    returnedChars,
    maxChars,
    locatorState: aggregateLocatorState(chunks),
  };
}

module.exports = {
  formatPageRangeLabel,
  formatSectionPath,
  hasTable,
  normalizeSearchRangeFilters,
  parseReadPaperContentOptions,
  pickPreferredSourceType,
  readExcludedSectionFallback,
  readRagSectionContent,
  readStandardPaperChunks,
  tryMineruSectionFallback,
};
