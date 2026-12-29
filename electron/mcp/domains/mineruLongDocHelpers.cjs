'use strict';

const fs = require('node:fs');
const { canonicalPaperId, paperIdCandidates } = require('../../../src/shared/paperIdentity.cjs');
const { sanitizeHeadingTextLite } = require('../../../src/shared/typographyNormalize.cjs');
const {
  getMineruJsonPathCandidates,
} = require('../../../src/shared/mineruCachePaths.cjs');
const {
  buildFtsMatchQuery,
  buildLayeredFtsMatchQueries,
} = require('../../../src/shared/ragQueryUtils.cjs');
const {
  classifySectionRole,
  normalizeDocType,
} = require('../../../src/shared/longDocOutline.cjs');
const { aggregateLocatorState, computeLocatorState } = require('../../../src/shared/locatorState.cjs');
const { paperCacheCandidates } = require('./mineruBlockLookup.cjs');
const { boundedInt, cleanString, getTableColumns, isRagSourceBlocked, isPdfSourceUnavailable } = require('./shared.cjs');
const {
  blockCaptionText,
  blockFootnoteText,
  blockHeadingLevel,
  blockHeadingText,
  extractBlockTableHtml,
  resolveMatchingFigureParseEdit,
  stripHtmlText,
} = require('./mineruTableHelpers.cjs');

/**
 * 解析 `rag_chunks.section_path`：优先按 JSON 数组字符串解析，非 JSON 数组时回退按 `>` 拆分。
 * @param {unknown} rawValue
 * @returns {{ parts: string[]; fromJsonArray: boolean }}
 */
function parseRagSectionPath(rawValue) {
  const trimmed = cleanString(rawValue);
  if (!trimmed) return { parts: [], fromJsonArray: false };
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        const parts = parsed
          .filter((part) => typeof part === 'string')
          .map((part) => part.trim())
          .filter(Boolean);
        return { parts, fromJsonArray: true };
      }
    } catch {}
  }
  return {
    parts: trimmed.split('>').map((part) => part.trim()).filter(Boolean),
    fromJsonArray: false,
  };
}

/**
 * Check whether a table or virtual table exists on an open SQLite handle.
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
 * Safely read persisted `paper_processing_status.page_count` on pre- and post-v0.11 library DBs.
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
 * @param {Iterable<string>} sourceTypes
 * @returns {string | null}
 */
function selectPrimaryOutlineSourceType(sourceTypes) {
  const list = [...new Set([...sourceTypes].map(cleanString).filter((s) => s && s !== 'note'))];
  if (list.length === 0) return null;
  if (list.includes('mineru-markdown')) return 'mineru-markdown';
  if (list.includes('pdf-text')) return 'pdf-text';
  return list.sort()[0];
}

/**
 * @param {number | null} pageStartOneBased
 * @param {number | null} pageEndOneBased
 * @returns {string | null}
 */
function formatOneBasedPageRange(pageStartOneBased, pageEndOneBased) {
  if (typeof pageStartOneBased !== 'number' || !Number.isSafeInteger(pageStartOneBased) || pageStartOneBased < 1) {
    return null;
  }
  if (typeof pageEndOneBased === 'number' && Number.isSafeInteger(pageEndOneBased) && pageEndOneBased > pageStartOneBased) {
    return `pp. ${pageStartOneBased}-${pageEndOneBased}`;
  }
  return `p. ${pageStartOneBased}`;
}

/**
 * Resolve the primary `(documentKey, sourceType)` in `rag_nodes` (and optional `rag_documents`)
 * while strictly honoring ADR-0003 exclusions.
 *
 * @param {any} ragDb
 * @param {string} paperId
 * @param {Set<string>} excludedIds
 */
function resolveRagOutlineTarget(ragDb, paperId, excludedIds) {
  const docCandidates = paperIdCandidates(paperId).filter((key) => !excludedIds.has(key));
  if (docCandidates.length === 0 || !hasTable(ragDb, 'rag_nodes')) return null;
  const hasDocs = hasTable(ragDb, 'rag_documents');

  for (const key of docCandidates) {
    const nodeSourceRows = ragDb.prepare(
      "SELECT DISTINCT source_type AS sourceType FROM rag_nodes WHERE document_key = ? AND source_type != 'note'",
    ).all(key);
    if (nodeSourceRows.length === 0) continue;
    const chosenSource = selectPrimaryOutlineSourceType(nodeSourceRows.map((/** @type {any} */ r) => r.sourceType));
    if (!chosenSource) continue;
    const docRow = hasDocs
      ? (ragDb.prepare('SELECT * FROM rag_documents WHERE document_key = ? AND source_type = ?').get(key, chosenSource) ?? null)
      : null;
    return { documentKey: key, sourceType: chosenSource, docRow };
  }
  return null;
}

/**
 * Synthesize hierarchical `nodeId`/`parentNodeId`/`sectionPath`/`pageEnd` on flat fallback headings
 * so `parentNodeId`, `query`, `offset`, `limit`, and `read_paper_content(nodeId)` work uniformly.
 *
 * @param {Array<Record<string, any>>} rawSections
 * @param {string} paperId
 * @param {string} idPrefix
 * @param {number} fallbackPageCount
 */
function enrichFallbackOutlineSections(rawSections, paperId, idPrefix, fallbackPageCount) {
  /** @type {Array<{ depth: number; nodeId: string; title: string }>} */
  const stack = [];
  const enriched = rawSections.map((section, idx) => {
    const depth = boundedInt(section.level ?? section.depth, 1, 1, 6);
    while (stack.length > 0 && stack[stack.length - 1].depth >= depth) stack.pop();
    const parent = stack.length > 0 ? stack[stack.length - 1] : null;
    const nodeId = cleanString(section.nodeId) || `${idPrefix}-${idx + 1}`;
    const pageIndex = section.pageIndex == null ? null : Number(section.pageIndex);
    const pageNumber = section.pageNumber == null
      ? (pageIndex != null ? pageIndex + 1 : null)
      : Number(section.pageNumber);
    const explicitPath = cleanString(section.sectionPath);
    const inferredPathParts = [...stack.map((item) => item.title), cleanString(section.title)].filter(Boolean);
    const sectionPath = explicitPath || inferredPathParts.join(' > ');
    stack.push({ depth, nodeId, title: cleanString(section.title) });

    return {
      ...section,
      nodeId,
      parentNodeId: parent ? parent.nodeId : null,
      depth,
      level: depth,
      title: cleanString(section.title),
      role: cleanString(section.role) || classifySectionRole(section.title, pageIndex, fallbackPageCount || null),
      sectionPath,
      pageIndex,
      pageStart: pageNumber,
      pageEnd: pageNumber,
      pageNumber,
      chunkStart: section.chunkStart ?? null,
      chunkEnd: section.chunkEnd ?? null,
      chunkCount: Number(section.chunkCount) || 0,
      tokenEstimate: Number(section.tokenEstimate) || 0,
      hasSummary: false,
      summaryPreview: null,
      locatorState: computeLocatorState({
        paperId,
        pageIndex,
        pageNumber,
        blockId: section.blockId,
        sectionTitle: section.title,
      }),
    };
  });

  for (let i = 0; i < enriched.length; i += 1) {
    const curr = enriched[i];
    if (curr.pageStart == null) continue;
    let inferredEnd = null;
    for (let j = i + 1; j < enriched.length; j += 1) {
      if (enriched[j].depth <= curr.depth && enriched[j].pageStart != null) {
        inferredEnd = enriched[j].pageStart > curr.pageStart ? enriched[j].pageStart - 1 : curr.pageStart;
        break;
      }
    }
    if (inferredEnd === null && fallbackPageCount >= curr.pageStart) inferredEnd = fallbackPageCount;
    if (inferredEnd !== null) curr.pageEnd = Math.max(curr.pageStart, inferredEnd);
  }
  return enriched;
}

/**
 * Shared filter + pagination pass for MinerU and `rag_chunks` fallback outlines.
 * @param {Array<Record<string, any>>} enriched
 * @param {{ parentNodeId: string | null; hasExplicitMaxDepth: boolean; maxDepth: number; query: string; offset: number; limit: number }} opts
 */
function filterAndPaginateFallbackNodes(enriched, { parentNodeId, hasExplicitMaxDepth, maxDepth, query, offset, limit }) {
  const queryLower = query.toLowerCase();
  const filtered = enriched.filter((node) => {
    if (parentNodeId) {
      if (node.parentNodeId !== parentNodeId) return false;
      if (hasExplicitMaxDepth && node.depth > maxDepth) return false;
    } else if (node.depth > maxDepth) {
      return false;
    }
    if (queryLower) {
      const haystack = `${node.title} ${node.sectionPath}`.toLowerCase();
      if (!haystack.includes(queryLower)) return false;
    }
    return true;
  });
  const totalCount = filtered.length;
  const pageSections = filtered.slice(offset, offset + limit);
  const hasMore = offset + pageSections.length < totalCount;
  return {
    pageSections,
    totalCount,
    hasMore,
    nextOffset: hasMore ? offset + pageSections.length : null,
  };
}

/**
 * Extract readable text from a normalized MinerU block (headings, paragraphs, tables, figures, equations).
 * @param {any} block
 * @param {any} edit
 * @returns {string}
 */
function extractMineruBlockReadableText(block, edit) {
  const editedText = typeof edit?.text === 'string' ? edit.text.trim() : '';
  if (editedText) return editedText;
  if (!block || typeof block !== 'object') return '';
  const type = cleanString(block.type).toLowerCase();
  if (type === 'title') return sanitizeHeadingTextLite(blockHeadingText(block));
  if (type === 'table') {
    return [blockCaptionText(block), stripHtmlText(extractBlockTableHtml(block))].filter(Boolean).join('\n').trim();
  }
  if (type === 'image' || type === 'chart') {
    return [blockCaptionText(block), blockFootnoteText(block)].filter(Boolean).join(' — ').trim();
  }
  const content = block.content && typeof block.content === 'object' ? block.content : {};
  const fromSpans = (/** @type {any} */ value) => {
    if (typeof value === 'string') return value.trim();
    if (Array.isArray(value)) {
      return value
        .map((item) => (typeof item === 'string'
          ? item
          : item?.type === 'equation_inline'
            ? `$${item.content ?? ''}$`
            : item?.content ?? item?.text ?? ''))
        .filter((item) => typeof item === 'string' && item.length > 0)
        .join('')
        .trim();
    }
    return '';
  };
  for (const field of [
    content.text,
    content.paragraph_content,
    content.list_items,
    content.math_content,
    content.equation_content,
    content.latex,
    content.title_content,
    block.text,
  ]) {
    const extracted = fromSpans(field);
    if (extracted) return extracted;
  }
  return blockCaptionText(block);
}

/**
 * Bind Release 4 long-document outline & MinerU section readers without circular requires.
 * @param {{
 *   collectMineruOutline: Function;
 *   loadNormalizedMineruBlocks: Function;
 *   loadMineruParseEdits: Function;
 * }} deps
 */
function createMineruLongDocHelpers({
  collectMineruOutline,
  loadNormalizedMineruBlocks,
  loadMineruParseEdits,
}) {
  /**
   * 章节大纲：优先 `rag_nodes`（含 `rag_documents` 结构元信息，严格遵守 ADR-0003），
   * 缺省或被排除时回退 MinerU 标题块（叠加 PDF.js 修复补丁与 parse-edits），
   * 最后回退 `rag_chunks.section_path` 聚合（非排除文献）。支持分层深度、父节点钻取、关键词过滤与分页。
   *
   * @param {any} service
   * @param {{
   *   paperId?: string;
   *   maxDepth?: number;
   *   parentNodeId?: string;
   *   offset?: number;
   *   limit?: number;
   *   query?: string;
   * }} [options]
   */
  function getPaperOutline(service, {
    paperId = '',
    maxDepth,
    parentNodeId = '',
    offset = 0,
    limit = 80,
    query = '',
  } = {}) {
    const id = canonicalPaperId(paperId);
    if (!id) throw new Error('paperId is required');
    const details = service.getPaperDetails({ paperId: id });
    if (!details) throw new Error(`Paper does not exist: ${id}`);

    const hasExplicitMaxDepth = maxDepth !== undefined && maxDepth !== null;
    if (hasExplicitMaxDepth && (!Number.isSafeInteger(maxDepth) || maxDepth < 1 || maxDepth > 6)) {
      throw new Error('maxDepth must be an integer from 1 to 6');
    }
    if (offset !== undefined && offset !== null && (!Number.isSafeInteger(offset) || offset < 0)) {
      throw new Error('offset must be a non-negative integer');
    }
    if (limit !== undefined && limit !== null && (!Number.isSafeInteger(limit) || limit < 1 || limit > 200)) {
      throw new Error('limit must be an integer from 1 to 200');
    }

    const safeOffset = boundedInt(offset, 0, 0, Number.MAX_SAFE_INTEGER);
    const safeLimit = boundedInt(limit, 80, 1, 200);
    const cleanParentNodeId = cleanString(parentNodeId) || null;
    const cleanQuery = cleanString(query);
    const fallbackDocType = normalizeDocType(details.itemType);

    const emptyOutline = (pageCount = 0) => ({
      paperId: id,
      paperTitle: details.title,
      source: 'none',
      sections: [],
      nodes: [],
      total: 0,
      totalCount: 0,
      offset: safeOffset,
      limit: safeLimit,
      hasMore: false,
      nextOffset: null,
      structureSource: 'none',
      structureConfidence: 0,
      isLongDocument: false,
      outlinePreferred: false,
      pageCount,
      docType: fallbackDocType,
      locatorState: 'source-limited',
      message: 'No parsed headings were found. Parse the PDF in PaperQuay first, or read content page by page with read_paper_content.',
    });
    if (isPdfSourceUnavailable(details)) {
      return emptyOutline();
    }

    // ADR-0003 Checkpoint 1 & 2: details.ragEnabled AND service.getExcludedPaperIds().
    const excludedIds = typeof service.getExcludedPaperIds === 'function'
      ? service.getExcludedPaperIds()
      : new Set();
    const docCandidates = paperIdCandidates(id);
    const isRagExcluded = details.ragEnabled === false
      || docCandidates.some((key) => excludedIds.has(key));

    // Primary path: persisted `rag_nodes` + `rag_documents` when paper is NOT RAG-excluded.
    if (!isRagExcluded) {
      const ragDb = service.getRagDb();
      if (ragDb) {
        try {
          if (isRagSourceBlocked(service, ragDb, id, details)) return emptyOutline();
          const target = resolveRagOutlineTarget(ragDb, id, excludedIds);
          if (target) {
            // ADR-0003 Checkpoint 3: re-verify matched document_key before returning rows.
            const freshExcluded = typeof service.getExcludedPaperIds === 'function'
              ? service.getExcludedPaperIds()
              : excludedIds;
            if (!freshExcluded.has(target.documentKey) && !docCandidates.some((key) => freshExcluded.has(key))) {
              const docRow = target.docRow;
              const isLongDocument = Boolean(docRow?.is_long_document);
              const outlinePreferred = Boolean(docRow?.outline_preferred);
              const structureSource = cleanString(docRow?.structure_source) || 'synthetic';
              const rawConfidence = Number(docRow?.structure_confidence);
              const structureConfidence = Number.isFinite(rawConfidence) ? rawConfidence : 0;
              const pageCount = Number(docRow?.page_count) > 0
                ? Math.trunc(Number(docRow.page_count))
                : readPaperPageCountSafe(service, id);
              const docType = cleanString(docRow?.doc_type) || fallbackDocType;

              const effectiveMaxDepth = hasExplicitMaxDepth
                ? boundedInt(maxDepth, 3, 1, 6)
                : (cleanParentNodeId ? null : (isLongDocument ? 2 : 3));

              const conditions = ['n.document_key = ?', 'n.source_type = ?'];
              /** @type {any[]} */
              const params = [target.documentKey, target.sourceType];
              if (effectiveMaxDepth !== null) {
                conditions.push('n.depth <= ?');
                params.push(effectiveMaxDepth);
              }
              if (cleanParentNodeId) {
                conditions.push('n.parent_node_id = ?');
                params.push(cleanParentNodeId);
              }

              let rows = ragDb.prepare(`
                SELECT n.rowid AS _rowid, n.*
                FROM rag_nodes n
                WHERE ${conditions.join(' AND ')}
                ORDER BY n.ordinal ASC, n.node_id ASC
              `).all(...params);

              if (cleanQuery) {
                /** @type {Set<number>} */
                const ftsRowIds = new Set();
                if (hasTable(ragDb, 'rag_nodes_fts')) {
                  const matchQueries = buildLayeredFtsMatchQueries(cleanQuery);
                  const fallbackMatch = buildFtsMatchQuery(cleanQuery);
                  const candidates = matchQueries.length > 0 ? matchQueries : (fallbackMatch ? [fallbackMatch] : []);
                  for (const ftsExpr of candidates) {
                    try {
                      const hits = ragDb.prepare(`
                        SELECT n.rowid AS rowId
                        FROM rag_nodes_fts
                        JOIN rag_nodes n ON n.rowid = rag_nodes_fts.rowid
                        WHERE rag_nodes_fts MATCH ?
                          AND n.document_key = ?
                          AND n.source_type = ?
                      `).all(ftsExpr, target.documentKey, target.sourceType);
                      for (const hit of hits) ftsRowIds.add(Number(hit.rowId));
                      if (ftsRowIds.size > 0) break;
                    } catch {}
                  }
                }
                const queryLower = cleanQuery.toLowerCase();
                const queryParts = queryLower.split(/\s+/).filter(Boolean);
                rows = rows.filter((/** @type {any} */ row) => {
                  if (ftsRowIds.has(Number(row._rowid))) return true;
                  const haystack = `${row.title || ''} ${row.section_path_json || ''} ${row.summary_text || ''}`.toLowerCase();
                  if (haystack.includes(queryLower)) return true;
                  return queryParts.length > 1 && queryParts.every((part) => haystack.includes(part));
                });
              }

              const totalCount = rows.length;
              const pageRows = rows.slice(safeOffset, safeOffset + safeLimit);
              const hasMore = safeOffset + pageRows.length < totalCount;
              const nextOffset = hasMore ? safeOffset + pageRows.length : null;

              const mappedNodes = pageRows.map((/** @type {any} */ row) => {
                const rawPageStart = row.page_start === null || row.page_start === undefined ? null : Number(row.page_start);
                const rawPageEnd = row.page_end === null || row.page_end === undefined ? null : Number(row.page_end);
                const pageIndex = rawPageStart !== null && Number.isFinite(rawPageStart) && rawPageStart >= 0
                  ? Math.trunc(rawPageStart)
                  : null;
                const pageStart = pageIndex !== null ? pageIndex + 1 : null;
                const pageEnd = rawPageEnd !== null && Number.isFinite(rawPageEnd) && rawPageEnd >= 0
                  ? Math.trunc(rawPageEnd) + 1
                  : pageStart;
                const pageNumber = pageStart;
                const pathParts = parseRagSectionPath(row.section_path_json).parts;
                const sectionPath = pathParts.length > 0 ? pathParts.join(' > ') : cleanString(row.title);
                const summaryText = typeof row.summary_text === 'string' ? row.summary_text.trim() : '';
                const hasSummary = summaryText.length > 0;
                const depth = Number(row.depth) || 1;
                return {
                  nodeId: row.node_id,
                  parentNodeId: row.parent_node_id ?? null,
                  depth,
                  level: depth,
                  title: row.title,
                  role: row.role || 'body',
                  sectionPath,
                  pageIndex,
                  pageStart,
                  pageEnd,
                  pageNumber,
                  chunkStart: row.chunk_start === null || row.chunk_start === undefined ? null : Number(row.chunk_start),
                  chunkEnd: row.chunk_end === null || row.chunk_end === undefined ? null : Number(row.chunk_end),
                  chunkCount: Number(row.chunk_count) || 0,
                  tokenEstimate: Number(row.token_estimate) || 0,
                  hasSummary,
                  summaryPreview: hasSummary ? buildSummaryPreview(summaryText, 240) : null,
                  locatorState: computeLocatorState({
                    paperId: id,
                    pageIndex,
                    pageNumber,
                    sectionTitle: row.title,
                  }),
                };
              });

              return {
                paperId: id,
                paperTitle: details.title,
                source: 'rag',
                sections: mappedNodes,
                nodes: mappedNodes,
                total: totalCount,
                totalCount,
                offset: safeOffset,
                limit: safeLimit,
                hasMore,
                nextOffset,
                structureSource,
                structureConfidence,
                isLongDocument,
                outlinePreferred,
                pageCount,
                docType,
                locatorState: aggregateLocatorState(mappedNodes),
              };
            }
          }
        } finally {
          ragDb.close();
        }
      }
    }

    const fallbackPageCount = readPaperPageCountSafe(service, id);
    const fallbackMaxDepth = hasExplicitMaxDepth
      ? boundedInt(maxDepth, 3, 1, 6)
      : (cleanParentNodeId ? 6 : 3);
    const filterOpts = {
      parentNodeId: cleanParentNodeId,
      hasExplicitMaxDepth,
      maxDepth: fallbackMaxDepth,
      query: cleanQuery,
      offset: safeOffset,
      limit: safeLimit,
    };

    // Fallback 1: MinerU heading blocks (always available even when ragEnabled === false).
    const mineru = collectMineruOutline({
      cacheRoot: service.resolveMineruCacheDir(),
      dataDir: service.appPaths.dataDir,
      paperId: id,
      paperTitle: details.title,
      sourceRevision: details.sourceRevision,
      maxDepth: 6,
    });

    if (mineru.sections.length > 0) {
      const inferredMaxPage = mineru.sections.reduce(
        (/** @type {number} */ max, /** @type {any} */ item) => Math.max(max, Number(item.pageNumber) || 0),
        fallbackPageCount,
      );
      const enriched = enrichFallbackOutlineSections(mineru.sections, id, 'mineru-n', inferredMaxPage);
      const paged = filterAndPaginateFallbackNodes(enriched, filterOpts);
      return {
        paperId: id,
        paperTitle: details.title,
        source: 'mineru',
        sourceFile: mineru.sourceFile,
        sections: paged.pageSections,
        nodes: paged.pageSections,
        total: paged.totalCount,
        totalCount: paged.totalCount,
        offset: safeOffset,
        limit: safeLimit,
        hasMore: paged.hasMore,
        nextOffset: paged.nextOffset,
        structureSource: 'mineru_headings',
        structureConfidence: 0.78,
        isLongDocument: false,
        outlinePreferred: false,
        pageCount: inferredMaxPage,
        docType: fallbackDocType,
        locatorState: aggregateLocatorState(paged.pageSections),
      };
    }

    // Fallback 2: Legacy `rag_chunks.section_path` aggregation when NOT RAG-excluded.
    const ragDb = isRagExcluded ? null : service.getRagDb();
    if (ragDb) {
      try {
        if (isRagSourceBlocked(service, ragDb, id, details)) return emptyOutline();
        if (getTableColumns(ragDb, 'rag_chunks').has('section_path')) {
          const docPlaceholders = docCandidates.map(() => '?').join(', ');
          const rows = ragDb.prepare(`
            SELECT section_path AS sectionPath,
              MIN(page_index) AS pageIndex,
              MAX(page_index) AS maxPageIndex,
              MIN(chunk_index) AS firstChunk,
              MAX(chunk_index) AS lastChunk,
              COUNT(*) AS chunkCount
            FROM rag_chunks
            WHERE document_key IN (${docPlaceholders}) AND source_type != 'note'
              AND section_path IS NOT NULL AND length(trim(section_path)) > 0
            GROUP BY section_path
            ORDER BY firstChunk
            LIMIT 300
          `).all(...docCandidates);
          const rawSections = rows.map((/** @type {any} */ row, /** @type {number} */ index) => {
            const pathValue = cleanString(row.sectionPath);
            const { parts, fromJsonArray } = parseRagSectionPath(pathValue);
            if (parts.length === 0) return null;
            const pageIndex = row.pageIndex == null ? null : Number(row.pageIndex);
            const maxPageIndex = row.maxPageIndex == null ? pageIndex : Number(row.maxPageIndex);
            return {
              index,
              level: Math.max(1, parts.length),
              title: parts[parts.length - 1] || pathValue,
              sectionPath: fromJsonArray ? parts.join(' > ') : pathValue,
              pageIndex,
              pageNumber: pageIndex == null ? null : pageIndex + 1,
              pageEnd: maxPageIndex == null ? null : maxPageIndex + 1,
              chunkStart: row.firstChunk == null ? null : Number(row.firstChunk),
              chunkEnd: row.lastChunk == null ? null : Number(row.lastChunk),
              chunkCount: Number(row.chunkCount) || 0,
            };
          }).filter(Boolean);

          if (rawSections.length > 0) {
            const inferredMaxPage = rawSections.reduce(
              (max, item) => Math.max(max, Number(item?.pageEnd ?? item?.pageNumber) || 0),
              fallbackPageCount,
            );
            const enriched = enrichFallbackOutlineSections(
              /** @type {Array<Record<string, any>>} */ (rawSections),
              id,
              'rag-sec',
              inferredMaxPage,
            );
            const paged = filterAndPaginateFallbackNodes(enriched, filterOpts);
            return {
              paperId: id,
              paperTitle: details.title,
              source: 'rag',
              sections: paged.pageSections,
              nodes: paged.pageSections,
              total: paged.totalCount,
              totalCount: paged.totalCount,
              offset: safeOffset,
              limit: safeLimit,
              hasMore: paged.hasMore,
              nextOffset: paged.nextOffset,
              structureSource: 'rag_chunks',
              structureConfidence: 0.55,
              isLongDocument: false,
              outlinePreferred: false,
              pageCount: inferredMaxPage,
              docType: fallbackDocType,
              locatorState: aggregateLocatorState(paged.pageSections),
              note: 'No MinerU heading blocks were found; sections are aggregated from indexed chunk section paths.',
            };
          }
        }
      } finally {
        ragDb.close();
      }
    }

    return emptyOutline(fallbackPageCount);
  }

  /**
   * Read an ordered heading span directly from the MinerU JSON cache (pure read-only, zero RAG DB access).
   * Used by `read_paper_content(nodeId|sectionId)` as a safe ADR-0003 fallback when `ragEnabled === false`
   * or when RAG chunks are unavailable.
   *
   * @param {any} service
   * @param {{
   *   paperId: string;
   *   paperTitle?: string;
   *   nodeId?: string;
   *   sectionId?: string;
   *   offset?: number;
   *   limit?: number;
   *   maxChars?: number;
   * }} options
   */
  function readMineruSectionBlocks(service, {
    paperId,
    paperTitle = '',
    nodeId = '',
    sectionId = '',
    offset = 0,
    limit = 20,
    maxChars = 24000,
  }) {
    const id = canonicalPaperId(paperId);
    const targetKey = cleanString(nodeId) || cleanString(sectionId);
    if (!id || !targetKey) return null;

    const details = service.getPaperDetails({ paperId: id });
    if (!details || isPdfSourceUnavailable(details)) return null;
    const dataDir = service.appPaths.dataDir;
    const candidateCaches = paperCacheCandidates(
      service.resolveMineruCacheDir(), id, details.title || paperTitle, details.sourceRevision,
    );

    for (const cachePaths of candidateCaches) {
      for (const jsonPath of getMineruJsonPathCandidates(cachePaths)) {
        let parsed;
        try {
          parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
        } catch {
          continue;
        }
        const blocks = loadNormalizedMineruBlocks(jsonPath, parsed);
        const edits = loadMineruParseEdits(dataDir, jsonPath);

        /** @type {Array<{ entryIndex: number; blockId: string; nodeId: string; level: number; title: string; pageIndex: number | null; pageNumber: number | null }>} */
        const headings = [];
        let headingOrdinal = 0;
        for (let i = 0; i < blocks.length; i += 1) {
          const { block, pageIndex, blockId } = blocks[i];
          if (!block || typeof block !== 'object') continue;
          const level = blockHeadingLevel(block);
          const isHeading = block.type === 'title' || (block.type === 'text' && level !== null);
          if (!isHeading) continue;
          const edit = resolveMatchingFigureParseEdit(block, edits[blockId]) ?? edits[blockId];
          if (edit?.deleted) continue;
          const rawTitle = typeof edit?.text === 'string' && edit.text.trim()
            ? edit.text.trim().replace(/^#{1,6}\s+/, '').replace(/\s+/g, ' ').trim()
            : sanitizeHeadingTextLite(blockHeadingText(block));
          if (!rawTitle) continue;
          const effectiveLevel = level ?? 1;
          const prev = headings[headings.length - 1];
          if (prev && prev.title === rawTitle && prev.level === effectiveLevel) continue;
          headingOrdinal += 1;
          headings.push({
            entryIndex: i,
            blockId,
            nodeId: `mineru-n-${headingOrdinal}`,
            level: effectiveLevel,
            title: rawTitle.slice(0, 300),
            pageIndex: pageIndex == null ? null : Number(pageIndex),
            pageNumber: pageIndex == null ? null : Number(pageIndex) + 1,
          });
        }
        if (headings.length === 0) continue;

        const targetLower = targetKey.toLowerCase();
        const targetIndex = headings.findIndex((h) => (
          h.nodeId === targetKey || h.blockId === targetKey || h.title.toLowerCase() === targetLower
        ));
        if (targetIndex < 0) continue;

        const targetHeading = headings[targetIndex];
        let endBlockIndex = blocks.length;
        for (let hIdx = targetIndex + 1; hIdx < headings.length; hIdx += 1) {
          if (headings[hIdx].level <= targetHeading.level) {
            endBlockIndex = headings[hIdx].entryIndex;
            break;
          }
        }

        /** @type {Array<Record<string, any>>} */
        const sectionBlocks = [];
        for (let bIdx = targetHeading.entryIndex; bIdx < endBlockIndex; bIdx += 1) {
          const entry = blocks[bIdx];
          const edit = resolveMatchingFigureParseEdit(entry.block, edits[entry.blockId]) ?? edits[entry.blockId];
          if (edit?.deleted) continue;
          const blockText = extractMineruBlockReadableText(entry.block, edit);
          if (!blockText) continue;
          const pIdx = entry.pageIndex == null ? null : Number(entry.pageIndex);
          const pNum = pIdx == null ? null : pIdx + 1;
          sectionBlocks.push({
            chunkId: entry.blockId,
            sourceType: 'mineru-cache',
            chunkIndex: sectionBlocks.length,
            pageIndex: pIdx,
            pageNumber: pNum,
            blockId: entry.blockId,
            nodeId: targetHeading.nodeId,
            sectionId: targetHeading.blockId,
            text: blockText,
            locatorState: computeLocatorState({
              paperId: id,
              pageIndex: pIdx,
              pageNumber: pNum,
              blockId: entry.blockId,
              sectionTitle: targetHeading.title,
            }),
          });
        }

        const safeOffset = boundedInt(offset, 0, 0, Number.MAX_SAFE_INTEGER);
        const safeLimit = boundedInt(limit, 20, 1, 100);
        const matchedTotal = sectionBlocks.length;
        const sliced = sectionBlocks.slice(safeOffset, safeOffset + safeLimit);
        let returnedChars = 0;
        let budgetTruncated = false;
        /** @type {Array<Record<string, any>>} */
        const chunks = [];
        for (const chunk of sliced) {
          const remaining = maxChars - returnedChars;
          if (remaining <= 0) {
            budgetTruncated = true;
            break;
          }
          const chunkText = String(chunk.text ?? '');
          if (chunkText.length <= remaining) {
            returnedChars += chunkText.length;
            chunks.push(chunk);
          } else {
            chunks.push({ ...chunk, text: chunkText.slice(0, remaining) });
            returnedChars += remaining;
            budgetTruncated = true;
            break;
          }
        }

        const pageNumbers = sectionBlocks
          .map((c) => c.pageNumber)
          .filter((n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 1);
        const pageStart = pageNumbers.length > 0 ? Math.min(...pageNumbers) : targetHeading.pageNumber;
        const pageEnd = pageNumbers.length > 0 ? Math.max(...pageNumbers) : pageStart;
        const hasMore = safeOffset + chunks.length < matchedTotal;

        return {
          paperId: id,
          nodeId: targetHeading.nodeId,
          sectionId: targetHeading.blockId,
          sectionTitle: targetHeading.title,
          pageStart,
          pageEnd,
          pageRange: formatOneBasedPageRange(pageStart, pageEnd),
          chunks,
          matchedTotal,
          offset: safeOffset,
          hasMore,
          nextOffset: hasMore ? safeOffset + chunks.length : null,
          total: chunks.length,
          availableSources: ['mineru-cache'],
          effectiveSource: 'mineru-cache',
          fallbackUsed: true,
          fallbackPages: [],
          truncated: budgetTruncated || hasMore,
          returnedChars,
          maxChars,
          locatorState: chunks.length > 0
            ? aggregateLocatorState(chunks)
            : computeLocatorState({ paperId: id, pageNumber: pageStart, blockId: targetHeading.blockId, sectionTitle: targetHeading.title }),
        };
      }
    }

    return null;
  }

  return {
    getPaperOutline,
    readMineruSectionBlocks,
  };
}

module.exports = {
  buildSummaryPreview,
  createMineruLongDocHelpers,
  enrichFallbackOutlineSections,
  extractMineruBlockReadableText,
  formatOneBasedPageRange,
  hasTable,
  parseRagSectionPath,
  readPaperPageCountSafe,
  resolveRagOutlineTarget,
  selectPrimaryOutlineSourceType,
};
