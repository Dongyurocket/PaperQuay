'use strict';

const { canonicalPaperId, paperIdCandidates } = require('../../../src/shared/paperIdentity.cjs');
const {
  applyPerPaperDiversityQuota,
  buildFtsMatchQuery,
  dedupeCrossSourceByPage,
} = require('../../../src/shared/ragQueryUtils.cjs');
const { buildEmbeddingModelKey } = require('../../../src/shared/embeddingConfig.cjs');
const { aggregateLocatorState, computeLocatorState } = require('../../../src/shared/locatorState.cjs');
const {
  cleanString,
  collectOrphanDocumentKeys,
  expandExcludedDocumentKeys,
  getKnowledgeBaseStats,
  getTableColumns,
  loadActivePaperKeys,
  normalizeRetrievalMode,
  resolveEmbeddingConfig,
} = require('./shared.cjs');

const {
  formatSectionPath,
  normalizeSearchRangeFilters,
  parseReadPaperContentOptions,
  readExcludedSectionFallback,
  readRagSectionContent,
  readStandardPaperChunks,
  tryMineruSectionFallback,
} = require('./ragLongDocHelpers.cjs');

/** @returns {any} */
function loadRagSearch() {
  return require('../../shared/ragSearch.cjs');
}

/**
 * @param {any} ragDb
 * @param {string} modelKey
 * @param {Set<string> | string[] | null} [excludedPaperIds]
 */
function pickVectorDimension(ragDb, modelKey, excludedPaperIds = null) {
  /** @type {Set<number>} */
  let registered;
  try {
    registered = new Set(
      ragDb.prepare('SELECT dimension FROM rag_vec_dimensions').all()
        .map((/** @type {any} */ row) => Number(row.dimension))
        .filter((/** @type {number} */ d) => Number.isSafeInteger(d) && d > 0),
    );
  } catch {
    return null;
  }

  if (registered.size === 0) {
    return null;
  }

  const excludedList = expandExcludedDocumentKeys(excludedPaperIds);
  const excludeClause = excludedList.length > 0
    ? ' AND document_key NOT IN (SELECT value FROM json_each(?))'
    : '';
  const excludeParams = excludedList.length > 0 ? [JSON.stringify(excludedList)] : [];

  const rows = ragDb.prepare(`
    SELECT embedding_dimension AS dimension, embedding_model_key AS modelKey,
           COUNT(DISTINCT document_key) AS documentCount
    FROM rag_indexes
    WHERE status = 'ready' AND source_type != 'note'${excludeClause}
    GROUP BY embedding_dimension, embedding_model_key
  `).all(...excludeParams).filter((/** @type {any} */ row) => registered.has(Number(row.dimension)));

  if (rows.length === 0) {
    return null;
  }

  const exact = rows.find((/** @type {any} */ row) => row.modelKey === modelKey);
  if (exact) {
    return { dimension: Number(exact.dimension), modelKeyMatched: true };
  }

  return { dimension: null, modelKeyMatched: false };
}

/**
 * @param {any} ragDb
 * @param {{
 *   queryVector: number[];
 *   dimension: number;
 *   modelKey: string;
 *   paperId?: string;
 *   paperIds?: string[];
 *   candidateLimit: number;
 *   excludedPaperIds: Set<string>;
 *   pageStart?: number | null;
 *   pageEnd?: number | null;
 *   sectionIds?: string[] | null;
 *   sectionPathPrefix?: string | null;
 *   nodeId?: string | null;
 * }} options
 */
function retrieveVectorChunks(ragDb, {
  queryVector,
  dimension,
  modelKey,
  paperId,
  paperIds,
  candidateLimit,
  excludedPaperIds,
  pageStart = null,
  pageEnd = null,
  sectionIds = null,
  sectionPathPrefix = null,
  nodeId = null,
}) {
  const { searchVectorChunks } = loadRagSearch();
  const targetCandidates = Array.isArray(paperIds) && paperIds.length > 0
    ? [...new Set(paperIds.flatMap((id) => paperIdCandidates(id)))]
    : paperId ? paperIdCandidates(paperId) : [];
  const rows = searchVectorChunks(ragDb, {
    queryVector,
    dimension,
    limit: candidateLimit,
    documentKey: null,
    documentKeys: targetCandidates.length > 0 ? targetCandidates : null,
    sourceType: null,
    modelKey,
    excludedDocumentKeys: excludedPaperIds,
    requireReady: true,
    pageStart,
    pageEnd,
    sectionIds,
    sectionPathPrefix,
    nodeId,
  });
  return { rows, truncated: false };
}

/**
 * @param {any} service
 * @param {string} queryText
 * @param {Record<string, any>} config
 */
async function embedQuery(service, queryText, config) {
  const vector = await service.embedFn(queryText, config);
  if (!Array.isArray(vector) || vector.length === 0) {
    throw new Error('Embedding service returned an empty query vector');
  }
  return vector;
}

/**
 * @param {any} service
 * @param {{
 *   query?: string;
 *   paperId?: string;
 *   paperIds?: string[];
 *   limit?: number;
 *   mode?: string;
 *   maxChunksPerPaper?: number;
 *   pageStart?: number | null;
 *   pageEnd?: number | null;
 *   sectionIds?: string[] | null;
 *   sectionPathPrefix?: string;
 *   nodeId?: string;
 * }} [options]
 */
async function searchKnowledgeBase(service, {
  query,
  paperId = '',
  paperIds = null,
  limit = 8,
  mode = 'auto',
  maxChunksPerPaper,
  pageStart = null,
  pageEnd = null,
  sectionIds = null,
  sectionPathPrefix = '',
  nodeId = '',
} = {}) {
  const cleanQuery = cleanString(query);
  if (!cleanQuery) throw new Error('query is required');
  const rangeFilters = normalizeSearchRangeFilters({
    pageStart,
    pageEnd,
    sectionIds,
    sectionPathPrefix,
    nodeId,
  });

  const {
    rrfFuse,
    ragResultKey,
    searchFtsChunks,
    searchExactSignalChunks,
    mergeRankedRows,
    searchLikeChunks,
    assembleNeighborSnippets,
  } = loadRagSearch();

  const retrievalMode = normalizeRetrievalMode(mode);
  const embeddingDisabled = cleanString(process.env.PAPERQUAY_MCP_EMBEDDING).toLowerCase() === 'off';
  const wantsHybrid = retrievalMode !== 'keyword' && !embeddingDisabled;

  const ragDb = service.getRagDb({ withVec: wantsHybrid });
  if (!ragDb) {
    return {
      query: cleanQuery,
      retrievalMode: 'keyword',
      results: [],
      total: 0,
      message: `RAG database not found at: ${service.appPaths.ragDatabasePath}`,
    };
  }

  const libraryDb = service.getLibraryDb();
  /** @type {Map<string, string>} */
  const paperTitles = new Map();
  /** @type {Set<string> | null} */
  let activeDocumentKeys = null;
  if (libraryDb) {
    try {
      if (getTableColumns(libraryDb, 'papers').size > 0) {
        activeDocumentKeys = new Set();
        const rows = libraryDb.prepare('SELECT id, title FROM papers').all();
        for (const r of rows) {
          paperTitles.set(r.id, r.title);
          paperTitles.set(`native-library:${r.id}`, r.title);
          for (const candidate of paperIdCandidates(r.id)) {
            activeDocumentKeys.add(candidate);
          }
        }
      }
    } finally {
      libraryDb.close();
    }
  }

  try {
    const safeLimit = Math.max(1, Math.min(30, Number(limit) || 8));
    const candidateLimit = Math.min(100, Math.max(safeLimit * 3, 24));
    const indexCols = getTableColumns(ragDb, 'rag_indexes');
    const chunkCols = getTableColumns(ragDb, 'rag_chunks');
    const hasIndexStatus = indexCols.has('status');
    const hasLexicalReadyAt = indexCols.has('lexical_ready_at');
    const readyMode = hasIndexStatus ? 'exists' : 'none';
    const rawTargetPaperId = cleanString(paperId);
    const hasPaperIds = paperIds !== null && paperIds !== undefined;
    if (rawTargetPaperId && hasPaperIds) {
      throw new Error('paperId and paperIds are mutually exclusive');
    }
    let targetPaperIds = [];
    if (hasPaperIds) {
      if (!Array.isArray(paperIds) || paperIds.length === 0) {
        throw new Error('paperIds must contain 1 to 30 paper IDs');
      }
      const seen = new Set();
      for (const value of paperIds) {
        const id = canonicalPaperId(value);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        targetPaperIds.push(id);
      }
      if (targetPaperIds.length === 0 || targetPaperIds.length > 30) {
        throw new Error('paperIds must contain 1 to 30 valid, unique paper IDs');
      }
    }
    const targetPaperId = canonicalPaperId(rawTargetPaperId);
    if (rawTargetPaperId && !targetPaperId) {
      return {
        query: cleanQuery,
        retrievalMode: 'keyword',
        results: [],
        total: 0,
        locatorState: 'source-limited',
      };
    }
    if (activeDocumentKeys !== null) {
      if (targetPaperId && !activeDocumentKeys.has(targetPaperId)) {
        return {
          query: cleanQuery,
          retrievalMode: 'keyword',
          results: [],
          total: 0,
          locatorState: 'source-limited',
        };
      }
      if (targetPaperIds.length > 0) {
        targetPaperIds = targetPaperIds.filter((id) => activeDocumentKeys && activeDocumentKeys.has(id));
        if (targetPaperIds.length === 0) {
          return {
            query: cleanQuery,
            retrievalMode: 'keyword',
            results: [],
            total: 0,
            locatorState: 'source-limited',
          };
        }
      }
    }
    const targetPaperCandidates = targetPaperId
      ? paperIdCandidates(targetPaperId)
      : targetPaperIds.flatMap((id) => paperIdCandidates(id));
    const scopedPaperIds = targetPaperId ? [targetPaperId] : targetPaperIds;

    const refreshEffectiveExclusions = (recheckActive = false) => {
      if (recheckActive && activeDocumentKeys !== null) {
        const refreshed = loadActivePaperKeys(service);
        if (refreshed) activeDocumentKeys = refreshed.allowedDocKeys;
      }
      const next = new Set(service.getExcludedPaperIds());
      for (const orphanKey of collectOrphanDocumentKeys(ragDb, activeDocumentKeys)) {
        next.add(orphanKey);
      }
      return next;
    };

    const isAllowedActiveDocument = (docKey) => (
      !excludedPaperIds.has(docKey)
      && (activeDocumentKeys === null || activeDocumentKeys.has(docKey))
    );

    let excludedPaperIds = refreshEffectiveExclusions(false);
    // ADR-0003 Checkpoint 1: immediately short-circuit if the sole targeted paper is RAG-excluded.
    if (targetPaperId && targetPaperCandidates.some((key) => excludedPaperIds.has(key))) {
      return {
        query: cleanQuery,
        retrievalMode: 'keyword',
        results: [],
        total: 0,
        locatorState: 'source-limited',
      };
    }
    const matchQuery = buildFtsMatchQuery(cleanQuery);
    const channelLimit = candidateLimit;
    /** @type {string | undefined} */
    let warning;
    /** @type {string | undefined} */
    let embeddingModel;
    let vectorExecuted = false;

    /** @type {Array<Record<string, any>>} */
    let ftsOnlyRows = [];
    if (matchQuery || cleanQuery) {
      const fts = searchFtsChunks(ragDb, {
        matchQuery,
        queryText: cleanQuery,
        documentKey: null,
        documentKeys: targetPaperCandidates.length > 0 ? targetPaperCandidates : null,
        limit: channelLimit,
        excludedDocumentKeys: excludedPaperIds,
        readyMode,
        ...rangeFilters,
      });
      if (fts.status === 'searched') ftsOnlyRows = fts.rows;
    }

    /** @type {Array<Record<string, any>>} */
    let exactRows = [];
    if (!targetPaperId || !targetPaperCandidates.some((key) => excludedPaperIds.has(key))) {
      exactRows = searchExactSignalChunks(ragDb, {
        queryText: cleanQuery,
        documentKey: null,
        documentKeys: targetPaperCandidates.length > 0 ? targetPaperCandidates : null,
        limit: channelLimit,
        excludedDocumentKeys: excludedPaperIds,
        readyMode,
        ...rangeFilters,
      });
    }
    const ftsOnlyKeys = new Set(ftsOnlyRows.map(ragResultKey));
    const exactKeys = new Set(exactRows.map(ragResultKey));
    /** @type {Array<Record<string, any>>} */
    let ftsRows = mergeRankedRows(exactRows, ftsOnlyRows, channelLimit);

    /** @type {Array<Record<string, any>>} */
    let vectorRows = [];
    if (wantsHybrid) {
      const config = service.resolveEmbeddingConfig();

      if (!config) {
        if (retrievalMode === 'hybrid') {
          warning = 'Embedding 未在 PaperQuay 中配置，已降级为关键词检索。';
        }
      } else {
        try {
          embeddingModel = config.model;
          const embeddingModelKey = buildEmbeddingModelKey(config);
          const pick = service.pickVectorDimension(ragDb, embeddingModelKey, excludedPaperIds);

          if (!pick) {
            warning = 'RAG 知识库中没有已完成的向量索引，已降级为关键词检索。';
          } else if (!pick.modelKeyMatched) {
            warning = '当前 Embedding 模型没有匹配的向量索引，已降级为关键词检索。';
          } else {
            const queryVector = await service.embedQuery(cleanQuery, config);

            excludedPaperIds = refreshEffectiveExclusions(true);
            ftsRows = ftsRows.filter((row) => isAllowedActiveDocument(row.documentKey));

            if (queryVector.length !== pick.dimension) {
              warning = `查询向量维度 (${queryVector.length}) 与索引维度 (${pick.dimension}) 不一致，已降级为关键词检索。`;
            } else {
              const vectorResult = service.retrieveVectorChunks(ragDb, {
                queryVector,
                dimension: pick.dimension,
                modelKey: embeddingModelKey,
                paperId: targetPaperId,
                paperIds: scopedPaperIds,
                candidateLimit,
                excludedPaperIds,
                ...rangeFilters,
              });
              vectorRows = (vectorResult?.rows ?? [])
                .map((/** @type {any} */ row) => ({ ...row, documentKey: row.documentKey || row.paperId }))
                .filter((/** @type {any} */ row) => isAllowedActiveDocument(row.documentKey))
                .slice(0, candidateLimit);
              vectorExecuted = true;
            }
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          warning = `向量检索失败，已降级为关键词检索：${message}`;
        }
      }
    }

    excludedPaperIds = refreshEffectiveExclusions(vectorExecuted);
    ftsRows = ftsRows.filter((row) => isAllowedActiveDocument(row.documentKey));
    vectorRows = vectorRows.filter((row) => isAllowedActiveDocument(row.documentKey));

    if (ftsRows.length > 0) {
      /** @type {string[]} */
      const chunkConditions = [];
      /** @type {any[]} */
      const chunkParams = [];
      for (const row of ftsRows) {
        chunkConditions.push('(document_key = ? AND source_type = ? AND chunk_id = ?)');
        chunkParams.push(row.documentKey, row.sourceType, row.chunkId);
      }
      const selectSectionId = chunkCols.has('section_id') ? ', section_id AS sectionId' : '';
      const selectSectionPath = chunkCols.has('section_path') ? ', section_path AS sectionPath' : '';
      const selectNodeId = chunkCols.has('node_id') ? ', node_id AS nodeId' : '';
      const currentRows = ragDb.prepare(`
        -- mcp:validate-chunks
        SELECT document_key AS documentKey, source_type AS sourceType, chunk_id AS chunkId,
               text, page_index AS pageIndex, block_id AS blockId${selectSectionId}${selectSectionPath}${selectNodeId}
        FROM rag_chunks
        WHERE ${chunkConditions.join(' OR ')}
      `).all(...chunkParams);
      const currentByKey = new Map(currentRows.map((/** @type {any} */ row) => [ragResultKey(row), row]));
      ftsRows = ftsRows.filter((row) => {
        const current = currentByKey.get(ragResultKey(row));
        if (!current || current.text !== row.text
          || current.pageIndex !== row.pageIndex || current.blockId !== row.blockId) {
          return false;
        }
        if (current.sectionId !== undefined && row.sectionId === undefined) row.sectionId = current.sectionId;
        if (current.sectionPath !== undefined && row.sectionPath === undefined) row.sectionPath = current.sectionPath;
        if (current.nodeId !== undefined && row.nodeId === undefined) row.nodeId = current.nodeId;
        return true;
      });
    }

    if (hasIndexStatus && (ftsRows.length > 0 || vectorRows.length > 0)) {
      /** @type {string[]} */
      const readyConditions = [];
      /** @type {any[]} */
      const readyParams = [];
      for (const row of [...ftsRows, ...vectorRows]) {
        readyConditions.push('(document_key = ? AND source_type = ?)');
        readyParams.push(row.documentKey, row.sourceType);
      }
      const lexicalSelect = hasLexicalReadyAt ? ', lexical_ready_at AS lexicalReadyAt' : '';
      const lexicalWhere = hasLexicalReadyAt
        ? "(status = 'ready' OR lexical_ready_at IS NOT NULL)"
        : "status = 'ready'";
      const readyRows = ragDb.prepare(`
        -- mcp:ready-check
        SELECT DISTINCT document_key AS documentKey, source_type AS sourceType, status${lexicalSelect}
        FROM rag_indexes
        WHERE ${lexicalWhere} AND (${readyConditions.join(' OR ')})
      `).all(...readyParams);
      const lexicalReadyKeys = new Set(readyRows.map((/** @type {any} */ row) => JSON.stringify([row.documentKey, row.sourceType])));
      const vectorReadyKeys = new Set(
        readyRows
          .filter((/** @type {any} */ row) => row.status === 'ready')
          .map((/** @type {any} */ row) => JSON.stringify([row.documentKey, row.sourceType])),
      );
      /** @param {any} row */
      const isLexicalReady = (row) => lexicalReadyKeys.has(JSON.stringify([row.documentKey, row.sourceType]));
      /** @param {any} row */
      const isVectorReady = (row) => vectorReadyKeys.has(JSON.stringify([row.documentKey, row.sourceType]));
      ftsRows = ftsRows.filter(isLexicalReady);
      vectorRows = vectorRows.filter(isVectorReady);
    }

    /**
     * @param {any} row
     * @param {Set<string> | null} vectorKeySet
     */
    const tagChannels = (row, vectorKeySet) => {
      const key = ragResultKey(row);
      /** @type {string[]} */
      const channels = [];
      if (vectorKeySet && vectorKeySet.has(key)) channels.push('vector');
      if (ftsOnlyKeys.has(key)) channels.push('fts');
      if (exactKeys.has(key) || row.exactMatched) channels.push('exact');
      return { ...row, channels: channels.length > 0 ? channels : ['fts'] };
    };

    /** @type {Array<Record<string, any>>} */
    let candidateResults = [];
    if (vectorExecuted) {
      const vectorKeys = new Set(vectorRows.map(ragResultKey));
      if (vectorRows.length > 0 && ftsRows.length > 0) {
        candidateResults = rrfFuse(vectorRows, ftsRows, { queryText: cleanQuery })
          .map((/** @type {any} */ row) => tagChannels(row, vectorKeys));
      } else if (vectorRows.length > 0) {
        candidateResults = vectorRows.map((row) => ({ ...row, channels: ['vector'] }));
      } else {
        candidateResults = ftsRows.map((row) => tagChannels(row, null));
      }
    } else {
      candidateResults = ftsRows.map((row) => tagChannels(row, null));
    }

    const dedupedResults = dedupeCrossSourceByPage(candidateResults);
    /** @type {Array<Record<string, any>>} */
    let results = targetPaperId
      ? dedupedResults.slice(0, safeLimit)
      : applyPerPaperDiversityQuota(dedupedResults, safeLimit, { maxChunksPerPaper });

    let likeFallbackUsed = false;
    if (results.length === 0) {
      likeFallbackUsed = true;
      const likeRows = searchLikeChunks(ragDb, {
        query: cleanQuery,
        documentKey: null,
        documentKeys: targetPaperCandidates.length > 0 ? targetPaperCandidates : null,
        limit: safeLimit,
        excludedDocumentKeys: excludedPaperIds,
        readyMode,
        ...rangeFilters,
      });
      results = likeRows
        .filter((/** @type {any} */ row) => isAllowedActiveDocument(row.documentKey))
        .map((/** @type {any} */ row) => ({ ...row, channels: ['like'] }));
    }

    const snippets = assembleNeighborSnippets(ragDb, results);
    const mappedResults = results.map((row) => {
      const paperIdValue = canonicalPaperId(row.documentKey) || row.documentKey;
      const pageIndexValue = row.pageIndex ?? null;
      const sectionPathValue = formatSectionPath(row.sectionPath);
      return {
        documentKey: row.documentKey,
        paperId: paperIdValue,
        paperTitle: paperTitles.get(row.documentKey) || paperTitles.get(canonicalPaperId(row.documentKey)) || row.documentKey,
        chunkId: row.chunkId,
        text: row.text,
        snippet: snippets.get(ragResultKey(row)) ?? row.text,
        score: row.score,
        pageIndex: pageIndexValue,
        pageNumber: pageIndexValue !== null ? Number(pageIndexValue) + 1 : null,
        sourceType: row.sourceType,
        blockId: row.blockId || null,
        sectionId: row.sectionId || null,
        sectionPath: sectionPathValue,
        nodeId: row.nodeId || null,
        channels: row.channels,
        locatorState: computeLocatorState({
          paperId: paperIdValue,
          pageIndex: pageIndexValue,
          blockId: row.blockId,
          chunkId: row.chunkId,
          sectionTitle: sectionPathValue,
        }),
      };
    });

    return {
      query: cleanQuery,
      retrievalMode: vectorExecuted && !likeFallbackUsed ? 'hybrid' : 'keyword',
      ...(embeddingModel && vectorExecuted && !likeFallbackUsed ? { embeddingModel } : {}),
      ...(warning ? { warning } : {}),
      results: mappedResults,
      total: mappedResults.length,
      locatorState: aggregateLocatorState(mappedResults),
      ...(targetPaperIds.length > 0 ? { scopePaperIds: targetPaperIds } : {}),
    };
  } finally {
    ragDb.close();
  }
}

/**
 * @param {any} service
 * @param {Record<string, any>} [options]
 */
function readPaperContent(service, options = {}) {
  const parsed = parseReadPaperContentOptions(options);
  const {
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
    wantedPage,
    safeLimit,
    emptyPaging,
  } = parsed;

  const activeKeys = loadActivePaperKeys(service);
  if (activeKeys !== null && !docCandidates.some((key) => activeKeys.allowedDocKeys.has(key))) {
    return { paperId: id, chunks: [], total: 0, ...emptyPaging, locatorState: 'source-limited' };
  }

  // ADR-0003 Checkpoint 1: inspect rag_enabled=0 exclusion list before touching RAG DB.
  const excludedIds = service.getExcludedPaperIds();
  const isRagExcluded = docCandidates.some((key) => excludedIds.has(key));
  if (isRagExcluded) {
    if (hasSectionMode) {
      return readExcludedSectionFallback(service, {
        paperId: id,
        nodeId: cleanNodeId,
        sectionId: cleanSectionId,
        offset,
        limit: safeLimit,
        maxChars,
        emptyPaging,
      });
    }
    return { paperId: id, chunks: [], total: 0, ...emptyPaging };
  }

  const ragDb = service.getRagDb();
  if (!ragDb) {
    if (hasSectionMode) {
      const mineruFallback = tryMineruSectionFallback(service, {
        paperId: id,
        nodeId: cleanNodeId,
        sectionId: cleanSectionId,
        offset,
        limit: safeLimit,
        maxChars,
      });
      if (mineruFallback) return mineruFallback;
    }
    return {
      paperId: id,
      ...(hasSectionMode ? {
        nodeId: cleanNodeId || null,
        sectionId: cleanSectionId || null,
        sectionTitle: null,
        pageStart: null,
        pageEnd: null,
        pageRange: null,
      } : {}),
      chunks: [],
      total: 0,
      ...emptyPaging,
      locatorState: 'source-limited',
      message: `RAG database not found at: ${service.appPaths.ragDatabasePath}`,
    };
  }

  try {
    const indexColumns = getTableColumns(ragDb, 'rag_indexes');
    const chunkColumns = getTableColumns(ragDb, 'rag_chunks');
    const ready = indexColumns.has('status');
    const hasLexicalReadyAt = indexColumns.has('lexical_ready_at');
    const indexReadyExpr = hasLexicalReadyAt
      ? "(status = 'ready' OR lexical_ready_at IS NOT NULL)"
      : "status = 'ready'";
    const readyClause = ready
      ? `AND EXISTS (SELECT 1 FROM rag_indexes i WHERE i.document_key = c.document_key AND i.source_type = c.source_type AND ${hasLexicalReadyAt ? "(i.status = 'ready' OR i.lexical_ready_at IS NOT NULL)" : "i.status = 'ready'"})`
      : '';
    const hasIndexedAt = indexColumns.has('indexed_at');
    const sourceRows = ready
      ? ragDb.prepare(`
          SELECT document_key AS documentKey, source_type AS sourceType
          FROM rag_indexes
          WHERE document_key IN (${docPlaceholders}) AND source_type != 'note' AND ${indexReadyExpr}
          ORDER BY source_type ASC, CASE WHEN document_key = ? THEN 0 ELSE 1 END${hasIndexedAt ? ', indexed_at DESC' : ''}
        `).all(...docCandidates, id)
      : ragDb.prepare(`
          SELECT DISTINCT document_key AS documentKey, source_type AS sourceType
          FROM rag_chunks
          WHERE document_key IN (${docPlaceholders}) AND source_type != 'note'
          ORDER BY source_type ASC, CASE WHEN document_key = ? THEN 0 ELSE 1 END
        `).all(...docCandidates, id);

    /** @type {Map<string, string>} */
    const keyBySource = new Map();
    for (const row of sourceRows) {
      if (!keyBySource.has(row.sourceType)) {
        keyBySource.set(row.sourceType, row.documentKey);
      }
    }
    const availableSources = [...keyBySource.keys()].sort();

    // Section / Node reading mode (`nodeId` or `sectionId`).
    if (hasSectionMode) {
      return readRagSectionContent({
        service,
        ragDb,
        paperId: id,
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
      });
    }

    return readStandardPaperChunks({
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
    });
  } finally {
    ragDb.close();
  }
}

module.exports = {
  embedQuery,
  getKnowledgeBaseStats,
  pickVectorDimension,
  readPaperContent,
  resolveEmbeddingConfig,
  retrieveVectorChunks,
  searchKnowledgeBase,
};
