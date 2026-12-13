'use strict';

const fs = require('node:fs');
const { canonicalPaperId, paperIdCandidates } = require('../../../src/shared/paperIdentity.cjs');
const {
  applyPerPaperDiversityQuota,
  buildFtsMatchQuery,
  dedupeCrossSourceByPage,
} = require('../../../src/shared/ragQueryUtils.cjs');
const {
  buildEmbeddingModelKey,
  resolveEmbeddingConfigFromDocument,
} = require('../../../src/shared/embeddingConfig.cjs');
const { aggregateLocatorState, computeLocatorState } = require('../../../src/shared/locatorState.cjs');
const { boundedInt, cleanString, getTableColumns, normalizeRetrievalMode } = require('./shared.cjs');

/** @returns {any} */
function loadRagSearch() {
  return require('../../shared/ragSearch.cjs');
}

/** @returns {any} */
function loadSecretStorage() {
  return require('../../backend/secretStorage.cjs');
}

/**
 * 将排除的文献 ID 规范展开为裸 ID 与 native-library: 前缀集合，供 SQL NOT IN 过滤使用。
 * @param {Set<string> | string[] | null | undefined} excludedPaperIds
 * @returns {string[]}
 */
function expandExcludedDocumentKeys(excludedPaperIds) {
  /** @type {Set<string>} */
  const out = new Set();
  const source = excludedPaperIds instanceof Set
    ? [...excludedPaperIds]
    : (Array.isArray(excludedPaperIds) ? excludedPaperIds : []);
  for (const item of source) {
    const cleaned = cleanString(item);
    if (!cleaned) continue;
    out.add(cleaned);
    for (const candidate of paperIdCandidates(cleaned)) {
      out.add(candidate);
    }
  }
  return [...out];
}

/** @param {any} service */
function getKnowledgeBaseStats(service) {
  const ragDb = service.getRagDb();
  if (!ragDb) return { knowledgeBase: { available: false } };
  try {
    const indexCols = getTableColumns(ragDb, 'rag_indexes');
    if (indexCols.size === 0) return { knowledgeBase: { available: false } };
    const excludedList = expandExcludedDocumentKeys(
      typeof service.getExcludedPaperIds === 'function' ? service.getExcludedPaperIds() : null,
    );
    const excludeClause = excludedList.length > 0
      ? ' AND document_key NOT IN (SELECT value FROM json_each(?))'
      : '';
    const excludeParams = excludedList.length > 0 ? [JSON.stringify(excludedList)] : [];
    const statusSelect = indexCols.has('status') ? 'status' : "'ready'";
    const canonicalDocKeyExpr = "CASE WHEN document_key LIKE 'native-library:%' THEN substr(document_key, 16) ELSE document_key END";
    const ready = Number(ragDb.prepare(`
      SELECT COUNT(DISTINCT ${canonicalDocKeyExpr}) AS n FROM rag_indexes WHERE ${statusSelect} = 'ready' AND source_type != 'note'${excludeClause}
    `).get(...excludeParams)?.n) || 0;
    const failed = indexCols.has('status')
      ? Number(ragDb.prepare(`SELECT COUNT(DISTINCT ${canonicalDocKeyExpr}) AS n FROM rag_indexes WHERE status = 'failed' AND source_type != 'note'${excludeClause}`).get(...excludeParams)?.n) || 0
      : 0;
    const pending = indexCols.has('status')
      ? Number(ragDb.prepare(`SELECT COUNT(DISTINCT ${canonicalDocKeyExpr}) AS n FROM rag_indexes WHERE status = 'pending' AND source_type != 'note'${excludeClause}`).get(...excludeParams)?.n) || 0
      : 0;
    const chunks = getTableColumns(ragDb, 'rag_chunks').size > 0
      ? Number(ragDb.prepare(`SELECT COUNT(*) AS n FROM rag_chunks WHERE source_type != 'note'${excludeClause}`).get(...excludeParams)?.n) || 0
      : 0;
    return { knowledgeBase: { available: true, readyIndexes: ready, failedIndexes: failed, pendingIndexes: pending, chunks } };
  } finally {
    ragDb.close();
  }
}

/** @param {any} service */
function resolveEmbeddingConfig(service) {
  try {
    if (!fs.existsSync(service.appPaths.configPath)) {
      return null;
    }

    const raw = JSON.parse(fs.readFileSync(service.appPaths.configPath, 'utf8'));
    const settings = raw?.settings ?? {};
    const { resolveReaderConfigSecrets } = loadSecretStorage();
    const secrets = resolveReaderConfigSecrets(raw, service.appPaths) ?? {};

    return resolveEmbeddingConfigFromDocument({ settings, secrets }, {
      requireApiKey: false,
      defaultTimeoutSeconds: 60,
    });
  } catch {
    return null;
  }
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
 * @param {{ queryVector: number[]; dimension: number; modelKey: string; paperId?: string; paperIds?: string[]; candidateLimit: number; excludedPaperIds: Set<string> }} options
 */
function retrieveVectorChunks(ragDb, {
  queryVector,
  dimension,
  modelKey,
  paperId,
  paperIds,
  candidateLimit,
  excludedPaperIds,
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
 * @param {{ query?: string; paperId?: string; paperIds?: string[]; limit?: number; mode?: string; maxChunksPerPaper?: number }} [options]
 */
async function searchKnowledgeBase(service, {
  query,
  paperId = '',
  paperIds = null,
  limit = 8,
  mode = 'auto',
  maxChunksPerPaper,
} = {}) {
  const cleanQuery = cleanString(query);
  if (!cleanQuery) throw new Error('query is required');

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
  if (libraryDb) {
    try {
      const rows = libraryDb.prepare('SELECT id, title FROM papers').all();
      for (const r of rows) {
        paperTitles.set(r.id, r.title);
        paperTitles.set(`native-library:${r.id}`, r.title);
      }
    } finally {
      libraryDb.close();
    }
  }

  try {
    const safeLimit = Math.max(1, Math.min(30, Number(limit) || 8));
    const candidateLimit = Math.min(100, Math.max(safeLimit * 3, 24));
    const hasIndexStatus = getTableColumns(ragDb, 'rag_indexes').has('status');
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
      };
    }
    const targetPaperCandidates = targetPaperId
      ? paperIdCandidates(targetPaperId)
      : targetPaperIds.flatMap((id) => paperIdCandidates(id));
    const scopedPaperIds = targetPaperId ? [targetPaperId] : targetPaperIds;
    let excludedPaperIds = service.getExcludedPaperIds();
    const matchQuery = buildFtsMatchQuery(cleanQuery);
    const channelLimit = candidateLimit;
    /** @type {string | undefined} */
    let warning;
    /** @type {string | undefined} */
    let embeddingModel;
    let vectorExecuted = false;

    /** @type {Array<Record<string, any>>} */
    let ftsOnlyRows = [];
    if (matchQuery) {
      const fts = searchFtsChunks(ragDb, {
        matchQuery,
        documentKey: null,
        documentKeys: targetPaperCandidates.length > 0 ? targetPaperCandidates : null,
        limit: channelLimit,
        excludedDocumentKeys: excludedPaperIds,
        readyMode,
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

            excludedPaperIds = service.getExcludedPaperIds();
            ftsRows = ftsRows.filter((row) => !excludedPaperIds.has(row.documentKey));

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
              });
              vectorRows = (vectorResult?.rows ?? [])
                .map((/** @type {any} */ row) => ({ ...row, documentKey: row.documentKey || row.paperId }))
                .filter((/** @type {any} */ row) => !excludedPaperIds.has(row.documentKey))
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

    excludedPaperIds = service.getExcludedPaperIds();
    ftsRows = ftsRows.filter((row) => !excludedPaperIds.has(row.documentKey));
    vectorRows = vectorRows.filter((row) => !excludedPaperIds.has(row.documentKey));

    if (ftsRows.length > 0) {
      /** @type {string[]} */
      const chunkConditions = [];
      /** @type {any[]} */
      const chunkParams = [];
      for (const row of ftsRows) {
        chunkConditions.push('(document_key = ? AND source_type = ? AND chunk_id = ?)');
        chunkParams.push(row.documentKey, row.sourceType, row.chunkId);
      }
      const currentRows = ragDb.prepare(`
        -- mcp:validate-chunks
        SELECT document_key AS documentKey, source_type AS sourceType, chunk_id AS chunkId,
               text, page_index AS pageIndex, block_id AS blockId
        FROM rag_chunks
        WHERE ${chunkConditions.join(' OR ')}
      `).all(...chunkParams);
      const currentByKey = new Map(currentRows.map((/** @type {any} */ row) => [ragResultKey(row), row]));
      ftsRows = ftsRows.filter((row) => {
        const current = currentByKey.get(ragResultKey(row));
        return current && current.text === row.text
          && current.pageIndex === row.pageIndex && current.blockId === row.blockId;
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
      const readyRows = ragDb.prepare(`
        -- mcp:ready-check
        SELECT DISTINCT document_key AS documentKey, source_type AS sourceType
        FROM rag_indexes
        WHERE status = 'ready' AND (${readyConditions.join(' OR ')})
      `).all(...readyParams);
      const readyKeys = new Set(readyRows.map((/** @type {any} */ row) => JSON.stringify([row.documentKey, row.sourceType])));
      /** @param {any} row */
      const isReady = (row) => readyKeys.has(JSON.stringify([row.documentKey, row.sourceType]));
      ftsRows = ftsRows.filter(isReady);
      vectorRows = vectorRows.filter(isReady);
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
      });
      results = likeRows.map((/** @type {any} */ row) => ({ ...row, channels: ['like'] }));
    }

    const snippets = assembleNeighborSnippets(ragDb, results);
    const mappedResults = results.map((row) => {
      const paperIdValue = canonicalPaperId(row.documentKey) || row.documentKey;
      const pageIndexValue = row.pageIndex ?? null;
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
      channels: row.channels,
      locatorState: computeLocatorState({
        paperId: paperIdValue,
        pageIndex: pageIndexValue,
        blockId: row.blockId,
        chunkId: row.chunkId,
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
function readPaperContent(service, {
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
  around = 2,
  maxChars = 24000,
} = {}) {
  const id = canonicalPaperId(paperId);
  if (!id) throw new Error('paperId is required');
  const docCandidates = paperIdCandidates(id);
  const docPlaceholders = docCandidates.map(() => '?').join(', ');

  if (!['auto', 'mineru-markdown', 'pdf-text', 'all'].includes(sourceType)) throw new Error(`Invalid sourceType: ${sourceType}`);

  const hasPageIndex = pageIndex !== null && pageIndex !== undefined;
  const hasPageNumber = pageNumber !== null && pageNumber !== undefined;
  const hasRange = pageStart != null || pageEnd != null;
  const cleanBlockId = cleanString(blockId);
  const cleanChunkId = cleanString(chunkId);
  const hasBlockAnchor = Boolean(cleanBlockId);
  const hasChunkAnchor = Boolean(cleanChunkId);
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
  if (hasRange && (hasPageIndex || hasPageNumber)) throw new Error('pageStart/pageEnd are mutually exclusive with pageIndex/pageNumber');
  for (const [name, value] of Object.entries({ pageIndex, pageNumber, pageStart, pageEnd, offset })) {
    if (value != null && (!Number.isSafeInteger(value) || value < (name === 'pageIndex' || name === 'offset' ? 0 : 1))) {
      throw new Error(`${name} must be an integer >= ${name === 'pageIndex' || name === 'offset' ? 0 : 1}`);
    }
  }
  const rangeStart = pageStart ?? pageEnd;
  const rangeEnd = pageEnd ?? pageStart;
  if (hasRange && rangeStart > rangeEnd) throw new Error('pageStart must be <= pageEnd');
  if (hasRange && rangeEnd - rangeStart + 1 > 20) throw new Error('Page range must span at most 20 pages');
  const wantedPage = hasPageNumber ? pageNumber - 1 : pageIndex;
  const emptyPaging = { matchedTotal: 0, offset, hasMore: false, nextOffset: null };

  const excludedIds = service.getExcludedPaperIds();
  if (docCandidates.some((key) => excludedIds.has(key))) {
    return { paperId: id, chunks: [], total: 0, ...emptyPaging };
  }

  const ragDb = service.getRagDb();
  if (!ragDb) {
    return {
      chunks: [],
      total: 0,
      ...emptyPaging,
      message: `RAG database not found at: ${service.appPaths.ragDatabasePath}`,
    };
  }

  try {
    const safeLimit = boundedInt(limit, 20, 1, 100);
    const indexColumns = getTableColumns(ragDb, 'rag_indexes');
    const ready = indexColumns.has('status');
    const readyClause = ready ? "AND EXISTS (SELECT 1 FROM rag_indexes i WHERE i.document_key = c.document_key AND i.source_type = c.source_type AND i.status = 'ready')" : '';
    const hasIndexedAt = indexColumns.has('indexed_at');
    const sourceRows = ready
      ? ragDb.prepare(`
          SELECT document_key AS documentKey, source_type AS sourceType
          FROM rag_indexes
          WHERE document_key IN (${docPlaceholders}) AND source_type != 'note' AND status = 'ready'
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
          ${ready ? "AND EXISTS (SELECT 1 FROM rag_indexes i WHERE i.document_key = c.document_key AND i.source_type = c.source_type AND i.status = 'ready')" : ''}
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
      params.push(anchor.documentKey, anchor.sourceType, Math.max(0, Number(anchor.chunkIndex) - around), Number(anchor.chunkIndex) + around);
    } else {
      if (hasPage) { conditions.push('c.page_index = ?'); params.push(wantedPage); }
      if (hasRange) { conditions.push('c.page_index BETWEEN ? AND ?'); params.push(rangeStart - 1, rangeEnd - 1); }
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
    chunks = chunks.reduce((selected, chunk) => {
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
    chunks = chunks.map((chunk) => ({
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
