'use strict';

/**
 * Shared hybrid retrieval primitives for the desktop RAG store and the MCP
 * service. Every function accepts an open `DatabaseSync` handle so both callers
 * use the same FTS5, KNN, RRF, LIKE fallback, and neighbor-snippet semantics.
 */

const { canonicalPaperId, paperIdCandidates } = require('../../src/shared/paperIdentity.cjs');
const {
  extractSectionFromMetadataHeader,
  extractXrefDefinitions,
  extractXrefMentions,
  normalizeXrefLabel,
  parseSectionPathSegments,
} = require('../../src/shared/cjkFtsTokenizer.cjs');
const {
  buildLayeredFtsMatchQueries,
  chunkMatchesFormulaNumber,
  chunkMatchesReferenceEntry,
  compactMathSpaces,
  computeQueryTermCoverage,
  extractFormulaNumbers,
  extractReferenceNumbers,
  extractShortCoreTerms,
  extractShortSymbolTokens,
  scoreChunkByExactQuerySignals,
  stripRagQueryTemplateNoise,
} = require('../../src/shared/ragQueryUtils.cjs');

const DEFAULT_RRF_K = 60;
const NEIGHBOR_RADIUS = 3;
const NEIGHBOR_MAX_CHARS = 1600;
const MAX_VECTOR_KNN_LIMIT = 256;
const MIN_VECTOR_KNN_LIMIT = 48;
const MAX_LEGACY_EXACT_LIKE_CANDIDATES = 200;
const MAX_EXACT_RANGE_VECTOR_CANDIDATES = 4000;
const STRONG_LEXICAL_TOP_SCORE_THRESHOLD = 0.85;
const STRONG_LEXICAL_MARGIN_THRESHOLD = 0.15;
const STRONG_LEXICAL_BM25_K = 1.0;
const LAYERED_STRICT_MIN_HITS = 6;

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function toExcludedSet(value) {
  const source = value instanceof Set
    ? [...value]
    : (Array.isArray(value) ? value : []);
  const out = new Set();
  for (const item of source) {
    const cleaned = cleanString(item);
    if (!cleaned) continue;
    out.add(cleaned);
    for (const candidate of paperIdCandidates(cleaned)) {
      out.add(candidate);
    }
  }
  return out;
}

function isKeyExcluded(key, excludedSet) {
  if (!key || !excludedSet || excludedSet.size === 0) return false;
  if (excludedSet.has(key)) return true;
  return paperIdCandidates(key).some((candidate) => excludedSet.has(candidate));
}

function toDocumentKeys(value) {
  return Array.isArray(value) ? value.map(cleanString).filter(Boolean) : [];
}

/** Global identity for a retrieval row; accepts both canonical and MCP aliases. */
function ragResultKey(row) {
  const documentKey = cleanString(row?.documentKey || row?.paperId);
  return JSON.stringify([documentKey, row?.sourceType ?? '', row?.chunkId ?? '']);
}

function rrfFuse(vectorRows, ftsRows, { k = DEFAULT_RRF_K, queryText = '' } = {}) {
  const normalizedK = Math.max(1, Math.round(Number(k)) || DEFAULT_RRF_K);
  const fused = new Map();

  const addRanks = (rows, source) => {
    for (const [index, row] of (Array.isArray(rows) ? rows : []).entries()) {
      const key = ragResultKey(row);
      const existing = fused.get(key) ?? {
        ...row,
        rrfScore: 0,
        sourceRanks: {},
      };
      existing.rrfScore += 1 / (normalizedK + index + 1);
      existing.sourceRanks[source] = index + 1;
      if (source === 'vector') {
        const rawDist = Number.isFinite(Number(row.vectorDistance))
          ? Number(row.vectorDistance)
          : Number(row.score);
        if (Number.isFinite(rawDist)) {
          existing.vectorDistance = rawDist;
        }
        existing.vectorRank = index + 1;
        if (row.distanceMetric) {
          existing.distanceMetric = row.distanceMetric;
        }
      } else if (source === 'fts') {
        const rawRank = Number.isFinite(Number(row.ftsRank))
          ? Number(row.ftsRank)
          : Number(row.score);
        if (Number.isFinite(rawRank)) {
          existing.ftsRank = rawRank;
        }
        if (row.exactMatched) {
          existing.exactMatched = true;
        }
      }
      fused.set(key, existing);
    }
  };

  addRanks(vectorRows, 'vector');
  addRanks(ftsRows, 'fts');

  const trimmedQuery = cleanString(queryText);

  return [...fused.values()]
    .sort((left, right) => right.rrfScore - left.rrfScore)
    .map(({ rrfScore, sourceRanks: _sourceRanks, ...row }) => {
      const termCoverage = trimmedQuery
        ? computeQueryTermCoverage(row.text, trimmedQuery)
        : row.termCoverage;
      return {
        ...row,
        rrfScore,
        ...(termCoverage !== null && termCoverage !== undefined ? { termCoverage } : {}),
        // Existing renderers expect lower scores to be more relevant.
        score: 1 - rrfScore,
      };
    });
}

function getVectorTableDistanceMetric(db, dimension) {
  try {
    const row = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(`rag_vec_${dimension}`);
    const sql = typeof row?.sql === 'string' ? row.sql.toLowerCase() : '';
    return sql.includes('distance_metric=cosine') || sql.includes("distance_metric='cosine'")
      ? 'cosine'
      : 'l2';
  } catch {
    return 'l2';
  }
}

function getVectorTableQuantization(db, dimension) {
  try {
    const row = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(`rag_vec_${dimension}`);
    const sql = typeof row?.sql === 'string' ? row.sql.toLowerCase() : '';
    return /\bint8\s*\[\s*\d+\s*\]/.test(sql) ? 'int8' : 'float32';
  } catch {
    return 'float32';
  }
}

function quantizeFloat32ToInt8(vector) {
  const length = vector.length;
  const output = new Int8Array(length);
  let maxAbs = 0;
  for (let index = 0; index < length; index += 1) {
    const abs = Math.abs(Number(vector[index]) || 0);
    if (abs > maxAbs) maxAbs = abs;
  }
  if (!(maxAbs > 0)) {
    return output;
  }
  const scale = 127 / maxAbs;
  for (let index = 0; index < length; index += 1) {
    const scaled = Math.round((Number(vector[index]) || 0) * scale);
    output[index] = scaled > 127 ? 127 : scaled < -127 ? -127 : scaled;
  }
  return output;
}

function canonicalRow(row) {
  return {
    documentKey: cleanString(row.documentKey || row.paperId),
    chunkId: row.chunkId,
    sourceType: row.sourceType,
    pageIndex: row.pageIndex ?? null,
    blockId: row.blockId ?? null,
    text: row.text,
    score: Number(row.score) || 0,
  };
}

function getTableColumns(db, tableName) {
  try {
    return new Set(db.prepare(`PRAGMA table_info(${tableName})`).all().map((column) => column.name));
  } catch {
    return new Set();
  }
}

function hasVectorTable(db, dimension) {
  try {
    const row = db.prepare('SELECT dimension FROM rag_vec_dimensions WHERE dimension = ?').get(dimension);
    if (row) return true;
  } catch {}
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(`rag_vec_${dimension}`));
  } catch {
    return false;
  }
}

function toFloat32Array(vector) {
  if (vector instanceof Float32Array) return vector;
  const values = Array.isArray(vector)
    ? vector
    : (vector && typeof vector.length === 'number' ? Array.from(vector) : []);
  const output = new Float32Array(values.length);
  for (let index = 0; index < values.length; index += 1) {
    output[index] = Number(values[index]);
  }
  return output;
}

function appendReadyFilter(db, conditions, params, readyMode, { dimension, modelKey, sourceSignature }) {
  let join = '';
  const hasLexicalReadyCol = getTableColumns(db, 'rag_indexes').has('lexical_ready_at');
  const readyExpr = hasLexicalReadyCol
    ? "(i.status = 'ready' OR i.lexical_ready_at IS NOT NULL)"
    : "i.status = 'ready'";

  if (readyMode === 'index') {
    join = 'JOIN rag_indexes i ON i.document_key = c.document_key AND i.source_type = c.source_type';
    conditions.push(readyExpr);
    if (dimension !== null && dimension !== undefined) {
      if (hasLexicalReadyCol) {
        conditions.push('(i.embedding_dimension = ? OR (i.lexical_ready_at IS NOT NULL AND i.embedding_dimension = 0))');
      } else {
        conditions.push('i.embedding_dimension = ?');
      }
      params.push(Number(dimension));
    }
    if (modelKey) {
      conditions.push('i.embedding_model_key = ?');
      params.push(modelKey);
    }
    if (sourceSignature) {
      conditions.push('i.source_signature = ?');
      params.push(sourceSignature);
    }
  } else if (readyMode === 'exists') {
    conditions.push(`EXISTS (SELECT 1 FROM rag_indexes i WHERE i.document_key = c.document_key AND i.source_type = c.source_type AND ${readyExpr})`);
  }
  return join;
}

function appendScopeFilter(conditions, params, {
  documentKey,
  documentKeys,
  sourceType,
  excludedDocumentKeys,
  excludeNotes = true,
}) {
  const scopedKey = cleanString(documentKey);
  const targetKeys = toDocumentKeys(documentKeys);
  const excluded = toExcludedSet(excludedDocumentKeys);

  if (scopedKey) {
    if (sourceType !== 'note' && isKeyExcluded(scopedKey, excluded)) {
      conditions.push('1 = 0');
      return;
    }
    conditions.push('c.document_key = ?');
    params.push(scopedKey);
    if (sourceType) {
      conditions.push('c.source_type = ?');
      params.push(sourceType);
    } else if (excludeNotes) {
      conditions.push("c.source_type != 'note'");
    }
    return;
  }

  if (sourceType) {
    conditions.push('c.source_type = ?');
    params.push(sourceType);
  } else if (excludeNotes) {
    conditions.push("c.source_type != 'note'");
  }
  if (targetKeys.length > 0) {
    conditions.push('c.document_key IN (SELECT value FROM json_each(?))');
    params.push(JSON.stringify(targetKeys));
  }
  if (excluded.size > 0) {
    conditions.push("(c.source_type = 'note' OR c.document_key NOT IN (SELECT value FROM json_each(?)))");
    params.push(JSON.stringify([...excluded]));
  }
}

function normalizeNullableNonNegativeInt(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.trunc(num);
}

/**
 * Normalize optional retrieval range filters (`pageStart`, `pageEnd`,
 * `sectionIds`, `sectionPathPrefix`, `nodeId`, `nodeIds`).
 *
 * @param {Record<string, any>} [options]
 */
function normalizeRangeFilter(options = {}) {
  const pageStart = normalizeNullableNonNegativeInt(options?.pageStart);
  const pageEnd = normalizeNullableNonNegativeInt(options?.pageEnd);
  const rawSectionIds = Array.isArray(options?.sectionIds)
    ? [...new Set(options.sectionIds.map(cleanString).filter(Boolean))]
    : [];
  const sectionIds = rawSectionIds.length > 0 ? rawSectionIds : null;
  const sectionPathPrefix = cleanString(options?.sectionPathPrefix) || null;
  const prefixSegments = sectionPathPrefix ? parseSectionPathSegments(sectionPathPrefix) : [];
  const rawNodeIds = [];
  const singleNodeId = cleanString(options?.nodeId);
  if (singleNodeId) rawNodeIds.push(singleNodeId);
  if (Array.isArray(options?.nodeIds)) {
    for (const id of options.nodeIds) {
      const cleaned = cleanString(id);
      if (cleaned) rawNodeIds.push(cleaned);
    }
  }
  const uniqueNodeIds = [...new Set(rawNodeIds)];
  const nodeIds = uniqueNodeIds.length > 0 ? uniqueNodeIds : null;
  const active =
    pageStart !== null ||
    pageEnd !== null ||
    sectionIds !== null ||
    prefixSegments.length > 0 ||
    nodeIds !== null;
  const isEmptyRange = pageStart !== null && pageEnd !== null && pageStart > pageEnd;

  return {
    pageStart,
    pageEnd,
    sectionIds,
    sectionPathPrefix,
    prefixSegments,
    nodeIds,
    resolvedNodeIds: /** @type {string[] | null} */ (null),
    nodeFallbackPageStart: /** @type {number | null} */ (null),
    nodeFallbackPageEnd: /** @type {number | null} */ (null),
    active,
    isEmptyRange,
  };
}

function hasRagNodesTable(db) {
  try {
    return Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'rag_nodes'").get(),
    );
  } catch {
    return false;
  }
}

/**
 * Expand requested `nodeId` / `nodeIds` to include all descendant `node_id`s from
 * `rag_nodes`, plus their enclosing `[pageStart, pageEnd]` span for safe fallback
 * on older databases lacking `rag_chunks.node_id`.
 *
 * @param {any} db
 * @param {ReturnType<typeof normalizeRangeFilter>} rangeFilter
 * @param {{ documentKey?: string | null; documentKeys?: string[] | null; sourceType?: string | null }} [scope]
 */
function resolveNodeRangeFilter(db, rangeFilter, scope = {}) {
  if (!rangeFilter || !rangeFilter.nodeIds || rangeFilter.nodeIds.length === 0) {
    return rangeFilter;
  }

  if (!hasRagNodesTable(db)) {
    return {
      ...rangeFilter,
      resolvedNodeIds: rangeFilter.nodeIds,
      nodeFallbackPageStart: null,
      nodeFallbackPageEnd: null,
    };
  }

  const conditions = ['node_id IN (SELECT value FROM json_each(?))'];
  /** @type {any[]} */
  const params = [JSON.stringify(rangeFilter.nodeIds)];
  const scopedKey = cleanString(scope?.documentKey);
  const suppliedKeys = toDocumentKeys(scope?.documentKeys);
  const scopedSource = cleanString(scope?.sourceType);

  if (scopedKey) {
    conditions.push('document_key = ?');
    params.push(scopedKey);
  } else if (suppliedKeys.length > 0) {
    conditions.push('document_key IN (SELECT value FROM json_each(?))');
    params.push(JSON.stringify(suppliedKeys));
  }
  if (scopedSource) {
    conditions.push('source_type = ?');
    params.push(scopedSource);
  }

  try {
    const rows = db.prepare(`
      WITH RECURSIVE subtree(document_key, source_type, node_id, page_start, page_end) AS (
        SELECT document_key, source_type, node_id, page_start, page_end
        FROM rag_nodes
        WHERE ${conditions.join(' AND ')}
        UNION
        SELECT n.document_key, n.source_type, n.node_id, n.page_start, n.page_end
        FROM rag_nodes n
        JOIN subtree s
          ON n.document_key = s.document_key
         AND n.source_type = s.source_type
         AND n.parent_node_id = s.node_id
      )
      SELECT DISTINCT node_id AS nodeId, page_start AS pageStart, page_end AS pageEnd
      FROM subtree
    `).all(...params);

    if (rows.length === 0) {
      return {
        ...rangeFilter,
        resolvedNodeIds: rangeFilter.nodeIds,
        nodeFallbackPageStart: null,
        nodeFallbackPageEnd: null,
      };
    }

    /** @type {Set<string>} */
    const expandedSet = new Set();
    let minPage = null;
    let maxPage = null;
    for (const row of rows) {
      const id = cleanString(row.nodeId);
      if (id) expandedSet.add(id);
      const pStart = normalizeNullableNonNegativeInt(row.pageStart);
      const pEnd = normalizeNullableNonNegativeInt(row.pageEnd);
      if (pStart !== null && (minPage === null || pStart < minPage)) minPage = pStart;
      if (pEnd !== null && (maxPage === null || pEnd > maxPage)) maxPage = pEnd;
    }

    return {
      ...rangeFilter,
      resolvedNodeIds: expandedSet.size > 0 ? [...expandedSet] : rangeFilter.nodeIds,
      nodeFallbackPageStart: minPage,
      nodeFallbackPageEnd: maxPage,
    };
  } catch {
    return {
      ...rangeFilter,
      resolvedNodeIds: rangeFilter.nodeIds,
      nodeFallbackPageStart: null,
      nodeFallbackPageEnd: null,
    };
  }
}

function normalizeSectionSegment(segment) {
  return String(segment ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function segmentStartsWithPrefix(segmentNorm, prefixNorm) {
  if (!prefixNorm) return true;
  if (segmentNorm === prefixNorm) return true;
  if (!segmentNorm.startsWith(prefixNorm)) return false;
  const lastPrefixChar = prefixNorm[prefixNorm.length - 1];
  const nextSegChar = segmentNorm[prefixNorm.length];
  // Prevent "Chapter 1" / "3.1" from matching "Chapter 10" / "3.10".
  if (/\d/.test(lastPrefixChar) && /\d/.test(nextSegChar)) {
    return false;
  }
  return true;
}

/**
 * Match a stored `section_path` (JSON array string, string array, or `>` / `/`
 * delimited text) against a prefix of path segments (case-insensitive).
 *
 * @param {unknown} storedSectionPath
 * @param {string | string[] | null | undefined} sectionPathPrefix
 * @param {string} [fallbackText]
 * @returns {boolean}
 */
function matchesSectionPathPrefix(storedSectionPath, sectionPathPrefix, fallbackText = '') {
  const prefixSegments = Array.isArray(sectionPathPrefix)
    ? sectionPathPrefix.map(cleanString).filter(Boolean)
    : parseSectionPathSegments(sectionPathPrefix);
  if (prefixSegments.length === 0) return true;

  let rowSegments = parseSectionPathSegments(storedSectionPath);
  if (rowSegments.length === 0 && fallbackText) {
    const headerSection = extractSectionFromMetadataHeader(fallbackText);
    if (headerSection) {
      rowSegments = parseSectionPathSegments(headerSection);
    }
  }
  if (rowSegments.length < prefixSegments.length) return false;

  for (let i = 0; i < prefixSegments.length; i += 1) {
    const rowNorm = normalizeSectionSegment(rowSegments[i]);
    const prefixNorm = normalizeSectionSegment(prefixSegments[i]);
    if (!segmentStartsWithPrefix(rowNorm, prefixNorm)) {
      return false;
    }
  }
  return true;
}

function hasNonAsciiLatin(value) {
  // SQLite's built-in lower() only folds ASCII A-Z; avoid LIKE pre-filtering on accented Latin.
  return /[\u00C0-\u024F\u1E00-\u1EFF]/.test(value);
}

/**
 * Append SQL range filter clauses on `rag_chunks c`.
 * Returns `false` when the filter is statically unsatisfiable (e.g. empty range
 * or `sectionIds` requested on a legacy DB lacking `section_id`).
 *
 * @param {string[]} conditions
 * @param {any[]} params
 * @param {ReturnType<typeof normalizeRangeFilter>} rangeFilter
 * @param {Set<string>} chunkColumns
 * @returns {boolean}
 */
function appendRangeFilter(conditions, params, rangeFilter, chunkColumns) {
  if (!rangeFilter || !rangeFilter.active) return true;
  if (rangeFilter.isEmptyRange) {
    conditions.push('1 = 0');
    return false;
  }
  if (rangeFilter.pageStart !== null) {
    conditions.push('c.page_index >= ?');
    params.push(rangeFilter.pageStart);
  }
  if (rangeFilter.pageEnd !== null) {
    conditions.push('c.page_index <= ?');
    params.push(rangeFilter.pageEnd);
  }
  if (rangeFilter.sectionIds) {
    if (!chunkColumns.has('section_id')) {
      conditions.push('1 = 0');
      return false;
    }
    conditions.push('c.section_id IN (SELECT value FROM json_each(?))');
    params.push(JSON.stringify(rangeFilter.sectionIds));
  }
  if (rangeFilter.nodeIds) {
    const targetNodeIds = rangeFilter.resolvedNodeIds ?? rangeFilter.nodeIds;
    const hasPageFallback =
      rangeFilter.nodeFallbackPageStart !== null &&
      rangeFilter.nodeFallbackPageEnd !== null;
    if (chunkColumns.has('node_id')) {
      if (hasPageFallback) {
        conditions.push('(c.node_id IN (SELECT value FROM json_each(?)) OR (c.node_id IS NULL AND c.page_index BETWEEN ? AND ?))');
        params.push(
          JSON.stringify(targetNodeIds),
          rangeFilter.nodeFallbackPageStart,
          rangeFilter.nodeFallbackPageEnd,
        );
      } else {
        conditions.push('c.node_id IN (SELECT value FROM json_each(?))');
        params.push(JSON.stringify(targetNodeIds));
      }
    } else if (hasPageFallback) {
      conditions.push('c.page_index BETWEEN ? AND ?');
      params.push(rangeFilter.nodeFallbackPageStart, rangeFilter.nodeFallbackPageEnd);
    } else {
      conditions.push('1 = 0');
      return false;
    }
  }
  if (rangeFilter.prefixSegments.length > 0 && chunkColumns.has('section_path')) {
    const canSqlPrefilter = rangeFilter.prefixSegments.every((seg) => !hasNonAsciiLatin(seg));
    if (canSqlPrefilter) {
      const segClauses = [];
      for (const seg of rangeFilter.prefixSegments) {
        segClauses.push("lower(c.section_path) LIKE ? ESCAPE '\\'");
        params.push(`%${escapeSqlLikePattern(seg.toLowerCase())}%`);
      }
      if (segClauses.length > 0) {
        // Allow header-fallback rows when section_path is NULL so legacy chunks still match.
        conditions.push(`((${segClauses.join(' AND ')}) OR c.section_path IS NULL OR c.section_path = '')`);
      }
    }
  }
  return true;
}

/**
 * Inspect `rag_chunks_fts` schema safely (works on read-only handles too).
 *
 * @param {any} db
 */
function inspectFtsTableSchema(db) {
  try {
    const row = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'rag_chunks_fts'")
      .get();
    const sql = typeof row?.sql === 'string' ? row.sql : '';
    if (!sql) {
      return { exists: false, isDualColumn: false, isBigramEdge: false, tokenizer: null };
    }
    const lower = sql.toLowerCase();
    const tokenizer = lower.includes('trigram') ? 'trigram' : 'unicode61';
    /** @type {string[]} */
    let columns = [];
    try {
      columns = db
        .prepare('PRAGMA table_info(rag_chunks_fts)')
        .all()
        .map((col) => String(col?.name ?? '').toLowerCase())
        .filter(Boolean);
    } catch {
      columns = [];
    }
    const isDualColumn = columns.includes('body') && columns.includes('section_path');
    const hasRemoveDiacritics =
      lower.includes('remove_diacritics 2') || lower.includes('remove_diacritics=2');
    const isBigramEdge = isDualColumn && tokenizer === 'unicode61' && hasRemoveDiacritics;
    return { exists: true, isDualColumn, isBigramEdge, tokenizer };
  } catch {
    return { exists: false, isDualColumn: false, isBigramEdge: false, tokenizer: null };
  }
}

function isFtsRebuildPending(db) {
  try {
    const row = db
      .prepare("SELECT value FROM rag_store_meta WHERE key = 'fts_rebuild_pending'")
      .get();
    return row?.value === '1';
  } catch {
    return false;
  }
}

/** @param {any} db @param {Record<string, any>} [options] */
function searchFtsChunks(db, {
  matchQuery = null,
  queryText = null,
  matchQueries = null,
  documentKey = null,
  documentKeys = null,
  sourceType = null,
  limit = 10,
  excludedDocumentKeys = new Set(),
  excludeNotes = true,
  readyMode = 'none',
  dimension = null,
  modelKey = null,
  sourceSignature = null,
  pageStart = null,
  pageEnd = null,
  sectionIds = null,
  sectionPathPrefix = null,
  nodeId = null,
  nodeIds = null,
} = {}) {
  /** @type {string[]} */
  let queriesToRun = [];
  if (Array.isArray(matchQueries) && matchQueries.length > 0) {
    queriesToRun = matchQueries.map(cleanString).filter(Boolean);
  } else {
    const cleanedQueryText = cleanString(queryText);
    const cleanedMatchQuery = cleanString(matchQuery);
    if (cleanedQueryText) {
      const layered = buildLayeredFtsMatchQueries(cleanedQueryText);
      if (cleanedMatchQuery && !layered.includes(cleanedMatchQuery)) {
        queriesToRun = [cleanedMatchQuery];
      } else if (layered.length > 0) {
        queriesToRun = layered;
      } else if (cleanedMatchQuery) {
        queriesToRun = [cleanedMatchQuery];
      }
    } else if (cleanedMatchQuery) {
      queriesToRun = [cleanedMatchQuery];
    }
  }

  if (queriesToRun.length === 0) {
    return { rows: [], status: 'not-queried' };
  }

  const safeLimit = Math.max(1, Math.round(Number(limit)) || 10);
  const rangeFilter = resolveNodeRangeFilter(
    db,
    normalizeRangeFilter({ pageStart, pageEnd, sectionIds, sectionPathPrefix, nodeId, nodeIds }),
    { documentKey, documentKeys, sourceType },
  );
  if (rangeFilter.isEmptyRange) {
    return { rows: [], status: 'searched' };
  }

  const chunkColumns = getTableColumns(db, 'rag_chunks');
  const ftsSchema = inspectFtsTableSchema(db);
  const bm25Expr = ftsSchema.isDualColumn
    ? 'bm25(rag_chunks_fts, 1.0, 0.35)'
    : 'bm25(rag_chunks_fts)';

  const baseConditions = ['rag_chunks_fts MATCH ?'];
  /** @type {any[]} */
  const baseParams = [];
  const join = appendReadyFilter(db, baseConditions, baseParams, readyMode, { dimension, modelKey, sourceSignature });
  appendScopeFilter(baseConditions, baseParams, {
    documentKey,
    documentKeys,
    sourceType,
    excludedDocumentKeys,
    excludeNotes,
  });
  if (!appendRangeFilter(baseConditions, baseParams, rangeFilter, chunkColumns)) {
    return { rows: [], status: 'searched' };
  }

  const selectChunkIndex = chunkColumns.has('chunk_index') ? 'c.chunk_index AS chunkIndex,' : '';
  const selectSectionId = chunkColumns.has('section_id') ? 'c.section_id AS sectionId,' : '';
  const selectSectionPath = chunkColumns.has('section_path') ? 'c.section_path AS sectionPath,' : '';
  const selectNodeId = chunkColumns.has('node_id') ? 'c.node_id AS nodeId,' : '';
  const sqlLimit = rangeFilter.prefixSegments.length > 0
    ? Math.max(safeLimit * 6, 120)
    : safeLimit;

  const sql = `
    SELECT
      c.document_key AS documentKey,
      c.chunk_id AS chunkId,
      c.source_type AS sourceType,
      ${selectChunkIndex}
      c.page_index AS pageIndex,
      c.block_id AS blockId,
      ${selectSectionId}
      ${selectSectionPath}
      ${selectNodeId}
      c.text,
      ${bm25Expr} AS rank
    FROM rag_chunks_fts
    JOIN rag_chunks c ON c.id = rag_chunks_fts.rowid
    ${join}
    WHERE ${baseConditions.join(' AND ')}
    ORDER BY rank
    LIMIT ?
  `;

  /** @param {string} ftsExpr */
  const executeSingleFts = (ftsExpr) => {
    const rawRows = db.prepare(sql).all(ftsExpr, ...baseParams, sqlLimit);
    const mapped = rawRows.map((row) => ({
      documentKey: row.documentKey,
      chunkId: row.chunkId,
      sourceType: row.sourceType,
      ...(row.chunkIndex !== undefined ? { chunkIndex: row.chunkIndex } : {}),
      pageIndex: row.pageIndex ?? null,
      blockId: row.blockId ?? null,
      ...(row.sectionId !== undefined ? { sectionId: row.sectionId } : {}),
      ...(row.sectionPath !== undefined ? { sectionPath: row.sectionPath } : {}),
      ...(row.nodeId !== undefined ? { nodeId: row.nodeId } : {}),
      text: row.text,
      score: Number(row.rank) || 0,
    }));
    if (rangeFilter.prefixSegments.length > 0) {
      return mapped
        .filter((row) => matchesSectionPathPrefix(row.sectionPath, rangeFilter.prefixSegments, row.text))
        .slice(0, safeLimit);
    }
    return mapped.slice(0, safeLimit);
  };

  if (queriesToRun.length === 1) {
    try {
      return {
        status: 'searched',
        rows: executeSingleFts(queriesToRun[0]),
      };
    } catch (error) {
      return { rows: [], status: 'failed', error };
    }
  }

  // Layered AND -> OR: run strict AND first; if fewer than min(safeLimit, 6) hits,
  // merge broad OR fallback preserving strict hits ranked ahead and deduplicated by chunk key.
  const minStrictHits = Math.min(safeLimit, LAYERED_STRICT_MIN_HITS);
  /** @type {Array<Record<string, any>>} */
  let strictRows = [];
  let strictSucceeded = false;
  let lastError = null;

  try {
    strictRows = executeSingleFts(queriesToRun[0]);
    strictSucceeded = true;
  } catch (error) {
    lastError = error;
  }

  if (strictSucceeded && strictRows.length >= minStrictHits) {
    return {
      status: 'searched',
      rows: strictRows.slice(0, safeLimit),
      layeredFallbackUsed: false,
      strictHitCount: strictRows.length,
    };
  }

  try {
    const broadRows = executeSingleFts(queriesToRun[1]);
    return {
      status: 'searched',
      rows: mergeRankedRows(strictRows, broadRows, safeLimit),
      layeredFallbackUsed: true,
      strictHitCount: strictRows.length,
    };
  } catch (error) {
    if (strictSucceeded) {
      return {
        status: 'searched',
        rows: strictRows.slice(0, safeLimit),
        layeredFallbackUsed: false,
        strictHitCount: strictRows.length,
      };
    }
    return { rows: [], status: 'failed', error: error ?? lastError };
  }
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Extract explicit structural locators (formulas, tables, figures) mentioned in `queryText`.
 *
 * @param {string} queryText
 */
function extractExplicitLocatorSignals(queryText) {
  const { question, combined } = stripRagQueryTemplateNoise(queryText);
  const source = combined || question;
  const formulaSet = new Set();
  /** @type {string[]} */
  const formulaNumbers = [];
  for (const num of extractFormulaNumbers(source)) {
    const norm = normalizeXrefLabel(num) || num;
    if (norm && !formulaSet.has(norm)) {
      formulaSet.add(norm);
      formulaNumbers.push(norm);
    }
  }
  const tableSet = new Set();
  /** @type {string[]} */
  const tableNumbers = [];
  const figureSet = new Set();
  /** @type {string[]} */
  const figureNumbers = [];

  for (const mention of extractXrefMentions(source)) {
    const norm = normalizeXrefLabel(mention.label);
    if (!norm) continue;
    if (mention.kind === 'equation' && !formulaSet.has(norm)) {
      formulaSet.add(norm);
      formulaNumbers.push(norm);
    } else if (mention.kind === 'table' && !tableSet.has(norm)) {
      tableSet.add(norm);
      tableNumbers.push(norm);
    } else if (mention.kind === 'figure' && !figureSet.has(norm)) {
      figureSet.add(norm);
      figureNumbers.push(norm);
    }
  }

  return { formulaNumbers, tableNumbers, figureNumbers };
}

function scoreChunkByStructuralSignals(chunkText, queryText, {
  formulaNumbers,
  referenceNumbers,
  shortSymbols,
  tableNumbers,
  figureNumbers,
}) {
  const text = typeof chunkText === 'string' ? chunkText.trim() : '';
  if (!text) return 0;

  let score = 0;
  const compacted = compactMathSpaces(text);
  const citedFormulaNumbers = formulaNumbers.length > 0
    ? new Set(extractFormulaNumbers(text, { includeStandaloneParens: false }).map((n) => normalizeXrefLabel(n) || n))
    : null;

  for (const num of formulaNumbers) {
    if (chunkMatchesFormulaNumber(text, num)) {
      score += 12;
    } else if (
      citedFormulaNumbers?.has(num) ||
      new RegExp(`\\bEq(?:s|uation)?\\.?\\s*[（(]?${escapeRegExp(num)}[)）]?\\b`, 'i').test(text)
    ) {
      score += 4;
    }
  }

  for (const refNum of referenceNumbers) {
    if (chunkMatchesReferenceEntry(text, refNum)) {
      score += 10;
    } else if (new RegExp(`\\[${escapeRegExp(refNum)}\\]`).test(text)) {
      score += 4;
    }
  }

  for (const symbol of shortSymbols) {
    const underscoreMatch = symbol.match(/^([A-Za-z])_?([A-Za-z0-9]{1,3})$/);
    if (underscoreMatch) {
      const base = escapeRegExp(underscoreMatch[1]);
      const sub = escapeRegExp(underscoreMatch[2]);
      const symbolRegex = new RegExp(`(?:^|[^A-Za-z0-9_])${base}\\s*_?\\s*${sub}(?=$|[^A-Za-z0-9_])`, 'i');
      if (symbolRegex.test(compacted)) {
        score += 5;
        continue;
      }
    }
    const plainRegex = new RegExp(`(?:^|[^A-Za-z0-9_])${escapeRegExp(symbol)}(?=$|[^A-Za-z0-9_])`, 'i');
    if (plainRegex.test(compacted)) {
      score += 3;
    }
  }

  if (tableNumbers.length > 0 || figureNumbers.length > 0) {
    const defs = extractXrefDefinitions(text);
    const mentions = extractXrefMentions(text);
    const defKeys = new Set(defs.map((d) => `${d.kind}:${d.label}`));
    const mentionKeys = new Set(mentions.map((m) => `${m.kind}:${m.label}`));
    for (const num of tableNumbers) {
      if (defKeys.has(`table:${num}`)) {
        score += 12;
      } else if (mentionKeys.has(`table:${num}`)) {
        score += 4;
      }
    }
    for (const num of figureNumbers) {
      if (defKeys.has(`figure:${num}`)) {
        score += 12;
      } else if (mentionKeys.has(`figure:${num}`)) {
        score += 4;
      }
    }
  }

  return score;
}

function hasExactQuerySignals(queryText) {
  const { question, combined } = stripRagQueryTemplateNoise(queryText);
  const { formulaNumbers, tableNumbers, figureNumbers } = extractExplicitLocatorSignals(queryText);
  return (
    formulaNumbers.length > 0 ||
    tableNumbers.length > 0 ||
    figureNumbers.length > 0 ||
    extractReferenceNumbers(combined).length > 0 ||
    extractShortSymbolTokens(question || combined).length > 0 ||
    extractShortCoreTerms(question || combined).length > 0
  );
}

function escapeSqlLikePattern(value) {
  return String(value).replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * Structural exact-signal retrieval channel:
 * - On dual-column `app_bigram_edge` FTS5 databases, focuses strictly on
 *   structural signals (explicit formula/table/figure numbers, citation refs,
 *   short scientific symbols) over bounded scopes with ZERO unordered `LIKE ... LIMIT 120..200`
 *   truncation (2-char CJK terms are recalled in O(log N) across the full book by FTS5).
 * - Only falls back to legacy short-term `LIKE` when reading an unmigrated
 *   single-column/trigram DB (or while FTS rebuild is pending).
 *
 * @param {any} db
 * @param {Record<string, any>} [options]
 */
function searchExactSignalChunks(db, {
  queryText,
  documentKey = null,
  documentKeys = null,
  sourceType = null,
  limit = 10,
  excludedDocumentKeys = new Set(),
  excludeNotes = true,
  readyMode = 'none',
  dimension = null,
  modelKey = null,
  sourceSignature = null,
  pageStart = null,
  pageEnd = null,
  sectionIds = null,
  sectionPathPrefix = null,
  nodeId = null,
  nodeIds = null,
} = {}) {
  if (!hasExactQuerySignals(queryText)) {
    return [];
  }

  const rangeFilter = resolveNodeRangeFilter(
    db,
    normalizeRangeFilter({ pageStart, pageEnd, sectionIds, sectionPathPrefix, nodeId, nodeIds }),
    { documentKey, documentKeys, sourceType },
  );
  if (rangeFilter.isEmptyRange) {
    return [];
  }

  const { question, combined } = stripRagQueryTemplateNoise(queryText);
  const { formulaNumbers, tableNumbers, figureNumbers } = extractExplicitLocatorSignals(queryText);
  const referenceNumbers = extractReferenceNumbers(combined);
  const shortSymbols = extractShortSymbolTokens(question || combined);
  const shortCoreTerms = extractShortCoreTerms(question || combined);
  const hasStructuralSignals =
    formulaNumbers.length > 0 ||
    tableNumbers.length > 0 ||
    figureNumbers.length > 0 ||
    referenceNumbers.length > 0 ||
    shortSymbols.length > 0;

  const scopedKey = cleanString(documentKey);
  const excludedForExact = toExcludedSet(excludedDocumentKeys);
  if (scopedKey && sourceType !== 'note' && isKeyExcluded(scopedKey, excludedForExact)) {
    return [];
  }
  const suppliedKeys = toDocumentKeys(documentKeys);
  const boundedScopeKeys = scopedKey && suppliedKeys.length <= 1
    ? [scopedKey]
    : (suppliedKeys.length > 0 && suppliedKeys.length <= 30 ? suppliedKeys : []);

  const ftsSchema = inspectFtsTableSchema(db);
  const hasBigramEdgeFts = ftsSchema.isBigramEdge && !isFtsRebuildPending(db);

  const useBoundedScan = boundedScopeKeys.length > 0 && hasStructuralSignals;
  // Eliminate unordered LIKE short-term truncation on app_bigram_edge FTS5 DBs;
  // keep legacy fallback strictly for read-only/unmigrated legacy DBs or pending rebuilds.
  const useLegacyShortTermLike = !useBoundedScan && !hasBigramEdgeFts && shortCoreTerms.length > 0;

  if (!useBoundedScan && !useLegacyShortTermLike) {
    return [];
  }

  const safeLimit = Math.max(1, Math.round(Number(limit)) || 10);
  const chunkColumns = getTableColumns(db, 'rag_chunks');
  const conditions = [];
  /** @type {any[]} */
  const params = [];
  const join = appendReadyFilter(db, conditions, params, readyMode, { dimension, modelKey, sourceSignature });

  if (useBoundedScan) {
    conditions.push('c.document_key IN (SELECT value FROM json_each(?))');
    params.push(JSON.stringify(boundedScopeKeys));
    if (sourceType) {
      conditions.push('c.source_type = ?');
      params.push(sourceType);
    } else if (excludeNotes) {
      conditions.push("c.source_type != 'note'");
    }
    if (excludedForExact.size > 0) {
      conditions.push("(c.source_type = 'note' OR c.document_key NOT IN (SELECT value FROM json_each(?)))");
      params.push(JSON.stringify([...excludedForExact]));
    }
  } else {
    appendScopeFilter(conditions, params, {
      documentKey,
      documentKeys,
      sourceType,
      excludedDocumentKeys,
      excludeNotes,
    });
    const likeClauses = [];
    for (const term of shortCoreTerms.slice(0, 6)) {
      likeClauses.push("lower(c.text) LIKE ? ESCAPE '\\'");
      params.push(`%${escapeSqlLikePattern(term.toLowerCase())}%`);
    }
    if (likeClauses.length === 0) {
      return [];
    }
    conditions.push(`(${likeClauses.join(' OR ')})`);
  }

  if (!appendRangeFilter(conditions, params, rangeFilter, chunkColumns)) {
    return [];
  }

  try {
    const selectChunkIndex = chunkColumns.has('chunk_index') ? 'c.chunk_index AS chunkIndex,' : '';
    const selectSectionId = chunkColumns.has('section_id') ? 'c.section_id AS sectionId,' : '';
    const selectSectionPath = chunkColumns.has('section_path') ? 'c.section_path AS sectionPath,' : '';
    const selectNodeId = chunkColumns.has('node_id') ? 'c.node_id AS nodeId,' : '';
    // Never truncate bounded scopes (e.g. a 500-page book) with an unordered LIMIT;
    // only bound unbounded whole-library legacy LIKE queries.
    const candidateCap = useLegacyShortTermLike && boundedScopeKeys.length === 0
      ? Math.min(MAX_LEGACY_EXACT_LIKE_CANDIDATES, Math.max(safeLimit * 10, 40))
      : null;
    if (candidateCap !== null) {
      params.push(candidateCap);
    }
    const rows = db.prepare(`
      SELECT
        c.document_key AS documentKey,
        c.chunk_id AS chunkId,
        c.source_type AS sourceType,
        ${selectChunkIndex}
        c.page_index AS pageIndex,
        c.block_id AS blockId,
        ${selectSectionId}
        ${selectSectionPath}
        ${selectNodeId}
        c.text
      FROM rag_chunks c
      ${join}
      WHERE ${conditions.join(' AND ')}
      ${candidateCap !== null ? 'LIMIT ?' : ''}
    `).all(...params);

    const filteredRows = rangeFilter.prefixSegments.length > 0
      ? rows.filter((row) => matchesSectionPathPrefix(row.sectionPath, rangeFilter.prefixSegments, row.text))
      : rows;

    return filteredRows
      .map((row) => ({
        documentKey: row.documentKey,
        chunkId: row.chunkId,
        sourceType: row.sourceType,
        ...(row.chunkIndex !== undefined ? { chunkIndex: row.chunkIndex } : {}),
        pageIndex: row.pageIndex ?? null,
        blockId: row.blockId ?? null,
        ...(row.sectionId !== undefined ? { sectionId: row.sectionId } : {}),
        ...(row.sectionPath !== undefined ? { sectionPath: row.sectionPath } : {}),
        ...(row.nodeId !== undefined ? { nodeId: row.nodeId } : {}),
        text: row.text,
        exactScore: useBoundedScan && hasBigramEdgeFts
          ? scoreChunkByStructuralSignals(row.text, queryText, {
            formulaNumbers,
            referenceNumbers,
            shortSymbols,
            tableNumbers,
            figureNumbers,
          })
          : Math.max(
            scoreChunkByExactQuerySignals(row.text, queryText),
            scoreChunkByStructuralSignals(row.text, queryText, {
              formulaNumbers,
              referenceNumbers,
              shortSymbols,
              tableNumbers,
              figureNumbers,
            }),
          ),
      }))
      .filter((row) => row.exactScore > 0)
      .sort((left, right) => right.exactScore - left.exactScore)
      .slice(0, safeLimit)
      .map(({ exactScore, ...row }) => ({
        ...row,
        exactMatched: true,
        score: -100 - exactScore,
      }));
  } catch (error) {
    console.warn('[paperquay] Exact/short-term retrieval failed:', error?.message || error);
    return [];
  }
}

/**
 * Determine whether lexical signals are strong enough to short-circuit extra
 * query-rewrite LLM round-trips:
 * - `'exact-signal'`: exact channel hit an explicit formula, table, or figure number
 *   mentioned in `queryText`.
 * - `'bm25-lead'`: monotonic normalized top BM25 score >= 0.85 AND lead margin over
 *   the 2nd distinct chunk >= 0.15 (a single weak hit never false-triggers).
 *
 * @param {{ ftsRows?: Array<Record<string, any>>; exactRows?: Array<Record<string, any>>; queryText?: string }} [params]
 * @returns {{ strong: boolean; reason: 'exact-signal' | 'bm25-lead' | null; topScore: number; margin: number }}
 */
function detectStrongLexicalSignal({ ftsRows = [], exactRows = [], queryText = '' } = {}) {
  const safeExactRows = Array.isArray(exactRows) ? exactRows : [];
  const safeFtsRows = Array.isArray(ftsRows) ? ftsRows : [];
  const { formulaNumbers, tableNumbers, figureNumbers } = extractExplicitLocatorSignals(queryText);

  if (
    safeExactRows.length > 0 &&
    (formulaNumbers.length > 0 || tableNumbers.length > 0 || figureNumbers.length > 0)
  ) {
    const formulaSet = new Set(formulaNumbers);
    const tableSet = new Set(tableNumbers);
    const figureSet = new Set(figureNumbers);

    const hasExplicitHit = safeExactRows.some((row) => {
      const text = typeof row?.text === 'string' ? row.text : '';
      if (!text) return false;
      for (const num of formulaSet) {
        if (chunkMatchesFormulaNumber(text, num)) return true;
      }
      const defs = extractXrefDefinitions(text);
      const mentions = extractXrefMentions(text);
      for (const item of [...defs, ...mentions]) {
        if (item.kind === 'equation' && formulaSet.has(item.label)) return true;
        if (item.kind === 'table' && tableSet.has(item.label)) return true;
        if (item.kind === 'figure' && figureSet.has(item.label)) return true;
      }
      return false;
    });

    if (hasExplicitHit) {
      return {
        strong: true,
        reason: 'exact-signal',
        topScore: 1,
        margin: 1,
      };
    }
  }

  if (safeFtsRows.length === 0) {
    return { strong: false, reason: null, topScore: 0, margin: 0 };
  }

  // Deduplicate by distinct chunk key and take highest BM25 magnitude per chunk.
  /** @type {Map<string, number>} */
  const magByChunk = new Map();
  for (let index = 0; index < safeFtsRows.length; index += 1) {
    const row = safeFtsRows[index];
    if (!row || typeof row !== 'object') continue;
    const rawScore = Number.isFinite(Number(row.ftsRank))
      ? Number(row.ftsRank)
      : Number(row.score);
    const magnitude = Number.isFinite(rawScore) && rawScore < 0 ? -rawScore : 0;
    const key = cleanString(row.documentKey || row.paperId) || cleanString(row.chunkId)
      ? ragResultKey(row)
      : `idx:${index}`;
    const prev = magByChunk.get(key);
    if (prev === undefined || magnitude > prev) {
      magByChunk.set(key, magnitude);
    }
  }

  const magnitudes = [...magByChunk.values()].sort((a, b) => b - a);
  const topMag = magnitudes[0] ?? 0;
  if (!(topMag > 0)) {
    return { strong: false, reason: null, topScore: 0, margin: 0 };
  }

  const secondMag = magnitudes.length >= 2 ? magnitudes[1] : 0;
  // Monotonic saturation into [0, 1) with absolute floor (m / (m + K) >= 0.85 requires |bm25| >= 5.67)
  // combined with top-relative runner-up scaling so clear leads remain scale-invariant at high BM25.
  const topScore = topMag / (topMag + STRONG_LEXICAL_BM25_K);
  const secondScore = (secondMag / topMag) * topScore;
  const margin = Math.max(0, topScore - secondScore);
  const strong =
    topScore >= STRONG_LEXICAL_TOP_SCORE_THRESHOLD &&
    margin >= STRONG_LEXICAL_MARGIN_THRESHOLD;

  return {
    strong,
    reason: strong ? 'bm25-lead' : null,
    topScore: Number(topScore.toFixed(6)),
    margin: Number(margin.toFixed(6)),
  };
}

/** Merge exact-signal rows in front of FTS rows, de-duplicated by result key. */
function mergeRankedRows(primaryRows, secondaryRows, limit) {
  const primary = Array.isArray(primaryRows) ? primaryRows : [];
  const secondary = Array.isArray(secondaryRows) ? secondaryRows : [];
  if (primary.length === 0) return secondary;
  if (secondary.length === 0) return primary;

  const merged = new Map();
  for (const row of primary) merged.set(ragResultKey(row), row);
  for (const row of secondary) {
    const key = ragResultKey(row);
    if (!merged.has(key)) merged.set(key, row);
  }
  return [...merged.values()].slice(0, Math.max(1, Math.round(Number(limit)) || merged.size));
}

function decodeStoredVector(raw, dimension, quantization) {
  if (!raw) return null;
  if (raw instanceof Float32Array) {
    return raw.length === dimension ? raw : null;
  }
  if (raw instanceof Int8Array) {
    return raw.length === dimension ? raw : null;
  }
  if (raw instanceof Uint8Array) {
    if (quantization === 'int8' || raw.byteLength === dimension) {
      if (raw.byteLength !== dimension) return null;
      return new Int8Array(raw.buffer, raw.byteOffset, dimension);
    }
    if (raw.byteLength === dimension * 4) {
      return raw.byteOffset % 4 === 0
        ? new Float32Array(raw.buffer, raw.byteOffset, dimension)
        : new Float32Array(raw.slice().buffer, 0, dimension);
    }
  }
  return null;
}

function computeExactVectorDistance(queryVec, candidateVec, distanceMetric) {
  const len = Math.min(queryVec.length, candidateVec.length);
  if (len === 0) return Number.POSITIVE_INFINITY;
  if (distanceMetric === 'l2') {
    let sumSq = 0;
    for (let i = 0; i < len; i += 1) {
      const diff = Number(queryVec[i]) - Number(candidateVec[i]);
      sumSq += diff * diff;
    }
    return Math.sqrt(sumSq);
  }
  let dot = 0;
  let normQ = 0;
  let normC = 0;
  for (let i = 0; i < len; i += 1) {
    const q = Number(queryVec[i]);
    const c = Number(candidateVec[i]);
    dot += q * c;
    normQ += q * q;
    normC += c * c;
  }
  if (!(normQ > 0) || !(normC > 0)) return 1;
  const cosine = Math.max(-1, Math.min(1, dot / Math.sqrt(normQ * normC)));
  return 1 - cosine;
}

/**
 * Exact range-filtered vector search: loads in-range chunk rowids directly from
 * `rag_chunks` and scores their stored vectors from `rag_vec_<dim>` by exact
 * cosine/L2 distance so global top-K never dilutes a late-chapter window to 0 hits.
 */
function searchRangeFilteredVectorChunks(db, {
  queryFloat32,
  dim,
  safeLimit,
  scopedKey,
  targetKeys,
  sourceType,
  excluded,
  requireReady,
  eligibleDocumentKeys,
  eligibleSourceTypes,
  eligiblePairs,
  distanceMetric,
  quantization,
  rangeFilter,
}) {
  const chunkColumns = getTableColumns(db, 'rag_chunks');
  const conditions = [];
  /** @type {any[]} */
  const params = [];

  if (requireReady) {
    if (eligibleDocumentKeys.length === 0) return [];
    conditions.push('c.document_key IN (SELECT value FROM json_each(?))');
    params.push(JSON.stringify(eligibleDocumentKeys));
    if (eligibleSourceTypes.length > 0) {
      conditions.push('c.source_type IN (SELECT value FROM json_each(?))');
      params.push(JSON.stringify(eligibleSourceTypes));
    }
  } else {
    appendScopeFilter(conditions, params, {
      documentKey: scopedKey,
      documentKeys: targetKeys,
      sourceType,
      excludedDocumentKeys: excluded,
      excludeNotes: !scopedKey && !sourceType,
    });
  }

  if (!appendRangeFilter(conditions, params, rangeFilter, chunkColumns)) {
    return [];
  }

  const selectSectionPath = chunkColumns.has('section_path') ? 'c.section_path AS sectionPath,' : '';
  const selectTextForFallback = rangeFilter.prefixSegments.length > 0 ? ', c.text AS text' : '';
  const candidateMetaRows = db.prepare(`
    SELECT
      c.id AS rowId,
      c.document_key AS documentKey,
      c.source_type AS sourceType
      ${selectSectionPath ? `, ${selectSectionPath.slice(0, -1)}` : ''}
      ${selectTextForFallback}
    FROM rag_chunks c
    WHERE ${conditions.join(' AND ')}
    LIMIT ?
  `).all(...params, MAX_EXACT_RANGE_VECTOR_CANDIDATES + 1);

  /** @type {Array<{ rowId: number; documentKey: string; sourceType: string }>} */
  const inRangeMeta = [];
  for (const row of candidateMetaRows) {
    const docKey = cleanString(row.documentKey);
    const srcType = cleanString(row.sourceType);
    if (srcType !== 'note' && isKeyExcluded(docKey, excluded)) continue;
    if (eligiblePairs && !eligiblePairs.has(`${docKey}\0${srcType}`)) continue;
    if (
      rangeFilter.prefixSegments.length > 0 &&
      !matchesSectionPathPrefix(row.sectionPath, rangeFilter.prefixSegments, row.text || '')
    ) {
      continue;
    }
    inRangeMeta.push({
      rowId: Number(row.rowId),
      documentKey: docKey,
      sourceType: srcType,
    });
    if (inRangeMeta.length >= MAX_EXACT_RANGE_VECTOR_CANDIDATES) break;
  }

  if (inRangeMeta.length === 0) {
    return [];
  }

  const queryForMetric = quantization === 'int8'
    ? quantizeFloat32ToInt8(queryFloat32)
    : queryFloat32;
  const selectEmbedding = db.prepare(`SELECT embedding FROM rag_vec_${dim} WHERE rowid = ?`);

  /** @type {Array<{ rowId: number; documentKey: string; sourceType: string; distance: number }>} */
  const scoredRows = [];
  for (const meta of inRangeMeta) {
    const vecRow = selectEmbedding.get(BigInt(meta.rowId));
    if (!vecRow || !vecRow.embedding) continue;
    const decoded = decodeStoredVector(vecRow.embedding, dim, quantization);
    if (!decoded) continue;
    const distance = computeExactVectorDistance(queryForMetric, decoded, distanceMetric);
    if (!Number.isFinite(distance)) continue;
    scoredRows.push({
      rowId: meta.rowId,
      documentKey: meta.documentKey,
      sourceType: meta.sourceType,
      distance,
    });
  }

  if (scoredRows.length === 0) {
    return [];
  }

  scoredRows.sort((left, right) => left.distance - right.distance || left.rowId - right.rowId);

  const canonicalDocId = (key) => canonicalPaperId(key) || key;
  const distinctDocCount = scopedKey
    ? 1
    : new Set(scoredRows.map((row) => canonicalDocId(row.documentKey)).filter(Boolean)).size;
  const isMultiDocScope = !scopedKey && distinctDocCount > 1;
  const maxPerPaperInVecPool = isMultiDocScope
    ? Math.max(
      1,
      Math.min(
        Math.max(4, Math.ceil(safeLimit / Math.min(distinctDocCount, 6))),
        Math.ceil(safeLimit / 2),
      ),
    )
    : Infinity;

  /** @type {Array<{ rowId: number; documentKey: string; sourceType: string; distance: number }>} */
  const picked = [];
  /** @type {Array<{ rowId: number; documentKey: string; sourceType: string; distance: number }>} */
  const overflow = [];
  const perDocCounts = isMultiDocScope ? new Map() : null;

  for (const entry of scoredRows) {
    if (perDocCounts) {
      const canonicalKey = canonicalDocId(entry.documentKey);
      const count = perDocCounts.get(canonicalKey) ?? 0;
      if (count >= maxPerPaperInVecPool) {
        if (overflow.length < safeLimit) overflow.push(entry);
        continue;
      }
      perDocCounts.set(canonicalKey, count + 1);
    }
    picked.push(entry);
    if (picked.length >= safeLimit) break;
  }

  if (picked.length < safeLimit && overflow.length > 0) {
    for (const entry of overflow) {
      picked.push(entry);
      if (picked.length >= safeLimit) break;
    }
  }

  const rowIds = picked.map((entry) => entry.rowId);
  const selectChunkIndex = chunkColumns.has('chunk_index') ? 'c.chunk_index AS chunkIndex,' : '';
  const selectSectionId = chunkColumns.has('section_id') ? 'c.section_id AS sectionId,' : '';
  const selectNodeId = chunkColumns.has('node_id') ? 'c.node_id AS nodeId,' : '';
  const chunkRows = db.prepare(`
    SELECT
      c.id AS rowId,
      c.document_key AS documentKey,
      c.chunk_id AS chunkId,
      c.source_type AS sourceType,
      ${selectChunkIndex}
      c.page_index AS pageIndex,
      c.block_id AS blockId,
      ${selectSectionId}
      ${selectSectionPath}
      ${selectNodeId}
      c.text
    FROM rag_chunks c
    WHERE c.id IN (SELECT value FROM json_each(?))
  `).all(JSON.stringify(rowIds));

  const chunkByRowId = new Map(chunkRows.map((row) => [Number(row.rowId), row]));
  const hydrated = [];
  for (const vecRow of picked) {
    const chunk = chunkByRowId.get(vecRow.rowId);
    if (!chunk) continue;
    hydrated.push({
      documentKey: chunk.documentKey,
      chunkId: chunk.chunkId,
      sourceType: chunk.sourceType,
      ...(chunk.chunkIndex !== undefined ? { chunkIndex: chunk.chunkIndex } : {}),
      pageIndex: chunk.pageIndex ?? null,
      blockId: chunk.blockId ?? null,
      ...(chunk.sectionId !== undefined ? { sectionId: chunk.sectionId } : {}),
      ...(chunk.sectionPath !== undefined ? { sectionPath: chunk.sectionPath } : {}),
      ...(chunk.nodeId !== undefined ? { nodeId: chunk.nodeId } : {}),
      text: chunk.text,
      score: vecRow.distance,
      vectorDistance: vecRow.distance,
      distanceMetric,
    });
  }

  return hydrated.sort((left, right) => left.score - right.score);
}

/**
 * Single KNN query over the sqlite-vec table (or exact in-range scoring when
 * page/section range filters are active so late-chapter windows never dilute to 0).
 * - 预过滤阶段直接从 `eligibleDocumentKeys` 剔除 `excludedDocumentKeys`，
 *   并记录精确 `(document_key, source_type)` 合法对避免跨源串模；
 * - 使用受控过采样上限（不再 `knnLimit = 4096`），先在向量层按距离裁剪，
 *   再仅对入围 `rowid` 回表读取 `rag_chunks.text`。
 * @param {any} db
 * @param {Record<string, any>} [options]
 */
function searchVectorChunks(db, {
  queryVector,
  dimension,
  limit = 10,
  documentKey = null,
  documentKeys = null,
  sourceType = null,
  modelKey = null,
  sourceSignature = null,
  excludedDocumentKeys = new Set(),
  requireReady = true,
  pageStart = null,
  pageEnd = null,
  sectionIds = null,
  sectionPathPrefix = null,
  nodeId = null,
  nodeIds = null,
} = {}) {
  const dim = Number(dimension);
  if (!Number.isSafeInteger(dim) || dim <= 0) return [];
  if (!hasVectorTable(db, dim)) return [];

  const rangeFilter = resolveNodeRangeFilter(
    db,
    normalizeRangeFilter({ pageStart, pageEnd, sectionIds, sectionPathPrefix, nodeId, nodeIds }),
    { documentKey, documentKeys, sourceType },
  );
  if (rangeFilter.isEmptyRange) return [];

  const safeLimit = Math.max(1, Math.round(Number(limit)) || 10);
  const scopedKey = cleanString(documentKey);
  const targetKeys = scopedKey ? [] : toDocumentKeys(documentKeys);
  const excluded = toExcludedSet(excludedDocumentKeys);
  if (scopedKey && sourceType !== 'note' && isKeyExcluded(scopedKey, excluded)) {
    return [];
  }
  const distanceMetric = getVectorTableDistanceMetric(db, dim);
  const quantization = getVectorTableQuantization(db, dim);

  // 受控过采样：既为跨源/精确分区校验留出余量，又避免大库拉取 4096 行文本。
  const knnLimit = Math.min(MAX_VECTOR_KNN_LIMIT, Math.max(safeLimit * 8, MIN_VECTOR_KNN_LIMIT));
  let eligibleDocumentKeys = [];
  let eligibleSourceTypes = [];
  let eligiblePairs = null;

  if (requireReady) {
    const countConditions = ["i.status = 'ready'", 'i.embedding_dimension = ?'];
    /** @type {any[]} */
    const countParams = [dim];
    if (modelKey) {
      countConditions.push('i.embedding_model_key = ?');
      countParams.push(modelKey);
    }
    if (sourceSignature) {
      countConditions.push('i.source_signature = ?');
      countParams.push(sourceSignature);
    }
    if (sourceType) {
      countConditions.push('i.source_type = ?');
      countParams.push(sourceType);
    } else if (!scopedKey) {
      countConditions.push("i.source_type IN ('mineru-markdown', 'pdf-text')");
    }
    if (scopedKey) {
      countConditions.push('i.document_key = ?');
      countParams.push(scopedKey);
    } else if (targetKeys.length > 0) {
      countConditions.push('i.document_key IN (SELECT value FROM json_each(?))');
      countParams.push(JSON.stringify(targetKeys));
    }
    if (excluded.size > 0) {
      countConditions.push("(i.source_type = 'note' OR i.document_key NOT IN (SELECT value FROM json_each(?)))");
      countParams.push(JSON.stringify([...excluded]));
    }
    try {
      const sources = db.prepare(`
        SELECT DISTINCT i.document_key AS documentKey, i.source_type AS sourceType
        FROM rag_indexes i
        WHERE ${countConditions.join(' AND ')}
      `).all(...countParams);
      if (sources.length === 0) {
        return [];
      }
      // RAG-02: Unless the caller explicitly pinned sourceType='pdf-text',
      // exclude pdf-text for any paper whose mineru-markdown index is already ready.
      const readyMineruCanonicalKeys = new Set();
      if (!sourceType) {
        for (const row of sources) {
          if (row.sourceType === 'mineru-markdown') {
            readyMineruCanonicalKeys.add(canonicalPaperId(row.documentKey) || row.documentKey);
          }
        }
      }
      const filteredSources = !sourceType && readyMineruCanonicalKeys.size > 0
        ? sources.filter((row) =>
          row.sourceType !== 'pdf-text' ||
          !readyMineruCanonicalKeys.has(canonicalPaperId(row.documentKey) || row.documentKey),
        )
        : sources;
      if (filteredSources.length === 0) {
        return [];
      }
      eligiblePairs = new Set(filteredSources.map((row) => `${row.documentKey}\0${row.sourceType}`));
      eligibleDocumentKeys = [...new Set(filteredSources.map((row) => row.documentKey))];
      eligibleSourceTypes = [...new Set(filteredSources.map((row) => row.sourceType))];
    } catch (error) {
      console.warn('[paperquay] Vector eligible partition lookup failed:', error?.message || error);
      return [];
    }
  }

  const queryFloat32 = toFloat32Array(queryVector);
  if (rangeFilter.active) {
    try {
      return searchRangeFilteredVectorChunks(db, {
        queryFloat32,
        dim,
        safeLimit,
        scopedKey,
        targetKeys,
        sourceType,
        excluded,
        requireReady,
        eligibleDocumentKeys,
        eligibleSourceTypes,
        eligiblePairs,
        distanceMetric,
        quantization,
        rangeFilter,
      });
    } catch (error) {
      console.warn('[paperquay] Range-filtered vector retrieval failed:', error?.message || error);
      return [];
    }
  }
  const vecConditions = [
    quantization === 'int8' ? 'v.embedding MATCH vec_int8(?)' : 'v.embedding MATCH ?',
    'k = ?',
  ];
  /** @type {any[]} */
  const vecParams = [
    quantization === 'int8' ? quantizeFloat32ToInt8(queryFloat32) : queryFloat32,
    knnLimit,
  ];

  if (requireReady) {
    if (eligibleDocumentKeys.length === 0) return [];
    vecConditions.push('v.document_key IN (SELECT value FROM json_each(?))');
    vecParams.push(JSON.stringify(eligibleDocumentKeys));
    if (eligibleSourceTypes.length > 0) {
      vecConditions.push('v.source_type IN (SELECT value FROM json_each(?))');
      vecParams.push(JSON.stringify(eligibleSourceTypes));
    }
  } else {
    if (scopedKey) {
      vecConditions.push('v.document_key = ?');
      vecParams.push(scopedKey);
    } else if (targetKeys.length > 0) {
      vecConditions.push('v.document_key IN (SELECT value FROM json_each(?))');
      vecParams.push(JSON.stringify(targetKeys));
    }
    if (sourceType) {
      vecConditions.push('v.source_type = ?');
      vecParams.push(sourceType);
    } else if (!scopedKey) {
      vecConditions.push("v.source_type IN ('mineru-markdown', 'pdf-text')");
    }
  }

  try {
    // 第一阶段：仅扫 vec0 轻量分区与距离列，不提前回表读 c.text。
    const vecRows = db.prepare(`
      SELECT
        v.rowid AS rowId,
        v.document_key AS documentKey,
        v.source_type AS sourceType,
        v.distance
      FROM rag_vec_${dim} v
      WHERE ${vecConditions.join(' AND ')}
      ORDER BY v.distance
    `).all(...vecParams);

    if (vecRows.length === 0) {
      return [];
    }

    const canonicalDocId = (key) => canonicalPaperId(key) || key;
    const distinctDocCount = scopedKey
      ? 1
      : requireReady
        ? new Set(eligibleDocumentKeys.map(canonicalDocId)).size
        : targetKeys.length > 0
          ? new Set(targetKeys.map(canonicalDocId)).size
          : new Set(vecRows.map((row) => canonicalDocId(cleanString(row.documentKey))).filter(Boolean)).size;
    const isMultiDocScope = !scopedKey && distinctDocCount > 1;
    // 多篇/全库检索时限制单本长书在进入 RRF/多样性剪枝前独占全部向量槽位；
    // 若其他文献命中不足，仍允许从溢出池按距离顺序补齐至 targetPoolSize。
    const maxPerPaperInVecPool = isMultiDocScope
      ? Math.max(
        1,
        Math.min(
          Math.max(4, Math.ceil(safeLimit / Math.min(distinctDocCount, 6))),
          Math.ceil(safeLimit / 2),
        ),
      )
      : Infinity;

    const targetPoolSize = safeLimit + 4;
    /** @type {Array<{ rowId: number; documentKey: string; sourceType: string; distance: number }>} */
    const prunedVecRows = [];
    /** @type {Array<{ rowId: number; documentKey: string; sourceType: string; distance: number }>} */
    const overflowVecRows = [];
    /** @type {Map<string, number> | null} */
    const perDocCounts = isMultiDocScope ? new Map() : null;

    for (const row of vecRows) {
      const docKey = cleanString(row.documentKey);
      const srcType = cleanString(row.sourceType);
      if (srcType !== 'note' && isKeyExcluded(docKey, excluded)) {
        continue;
      }
      if (eligiblePairs && !eligiblePairs.has(`${docKey}\0${srcType}`)) {
        continue;
      }
      const entry = {
        rowId: Number(row.rowId),
        documentKey: docKey,
        sourceType: srcType,
        distance: Number(row.distance) || 0,
      };
      if (perDocCounts) {
        const canonicalKey = canonicalDocId(docKey);
        const currentCount = perDocCounts.get(canonicalKey) ?? 0;
        if (currentCount >= maxPerPaperInVecPool) {
          if (overflowVecRows.length < targetPoolSize) {
            overflowVecRows.push(entry);
          }
          continue;
        }
        perDocCounts.set(canonicalKey, currentCount + 1);
      }
      prunedVecRows.push(entry);
      // 保留少量冗余以防极少数悬空 rowid，严格受 safeLimit 上界约束。
      if (prunedVecRows.length >= targetPoolSize) {
        break;
      }
    }

    if (prunedVecRows.length < targetPoolSize && overflowVecRows.length > 0) {
      for (const entry of overflowVecRows) {
        prunedVecRows.push(entry);
        if (prunedVecRows.length >= targetPoolSize) {
          break;
        }
      }
    }

    if (prunedVecRows.length === 0) {
      return [];
    }

    // 第二阶段：仅对裁剪后的少量 rowid 回表读取 chunk 正文与位置元数据。
    const rowIds = prunedVecRows.map((row) => row.rowId);
    const chunkColumns = getTableColumns(db, 'rag_chunks');
    const selectChunkIndex = chunkColumns.has('chunk_index') ? 'c.chunk_index AS chunkIndex,' : '';
    const selectSectionId = chunkColumns.has('section_id') ? 'c.section_id AS sectionId,' : '';
    const selectSectionPath = chunkColumns.has('section_path') ? 'c.section_path AS sectionPath,' : '';
    const selectNodeId = chunkColumns.has('node_id') ? 'c.node_id AS nodeId,' : '';
    const chunkRows = db.prepare(`
      SELECT
        c.id AS rowId,
        c.document_key AS documentKey,
        c.chunk_id AS chunkId,
        c.source_type AS sourceType,
        ${selectChunkIndex}
        c.page_index AS pageIndex,
        c.block_id AS blockId,
        ${selectSectionId}
        ${selectSectionPath}
        ${selectNodeId}
        c.text
      FROM rag_chunks c
      WHERE c.id IN (SELECT value FROM json_each(?))
    `).all(JSON.stringify(rowIds));

    const chunkByRowId = new Map(chunkRows.map((row) => [Number(row.rowId), row]));
    const hydrated = [];

    for (const vecRow of prunedVecRows) {
      const chunk = chunkByRowId.get(vecRow.rowId);
      if (!chunk) continue;
      if (chunk.documentKey !== vecRow.documentKey || chunk.sourceType !== vecRow.sourceType) {
        continue;
      }
      hydrated.push({
        documentKey: chunk.documentKey,
        chunkId: chunk.chunkId,
        sourceType: chunk.sourceType,
        ...(chunk.chunkIndex !== undefined ? { chunkIndex: chunk.chunkIndex } : {}),
        pageIndex: chunk.pageIndex ?? null,
        blockId: chunk.blockId ?? null,
        ...(chunk.sectionId !== undefined ? { sectionId: chunk.sectionId } : {}),
        ...(chunk.sectionPath !== undefined ? { sectionPath: chunk.sectionPath } : {}),
        ...(chunk.nodeId !== undefined ? { nodeId: chunk.nodeId } : {}),
        text: chunk.text,
        score: vecRow.distance,
        vectorDistance: vecRow.distance,
        distanceMetric,
      });
      if (hydrated.length >= safeLimit) {
        break;
      }
    }

    return hydrated.sort((left, right) => left.score - right.score);
  } catch (error) {
    console.warn('[paperquay] Vector retrieval failed:', error?.message || error);
    return [];
  }
}

/**
 * LIKE fallback used when FTS and vector channels both return nothing.
 * @param {any} db
 * @param {Record<string, any>} [options]
 */
function searchLikeChunks(db, {
  query,
  documentKey = null,
  documentKeys = null,
  sourceType = null,
  limit = 10,
  excludedDocumentKeys = new Set(),
  excludeNotes = true,
  readyMode = 'none',
  dimension = null,
  modelKey = null,
  sourceSignature = null,
  pageStart = null,
  pageEnd = null,
  sectionIds = null,
  sectionPathPrefix = null,
  nodeId = null,
  nodeIds = null,
} = {}) {
  const text = cleanString(query);
  if (!text) return [];

  const rangeFilter = resolveNodeRangeFilter(
    db,
    normalizeRangeFilter({ pageStart, pageEnd, sectionIds, sectionPathPrefix, nodeId, nodeIds }),
    { documentKey, documentKeys, sourceType },
  );
  if (rangeFilter.isEmptyRange) return [];

  const safeLimit = Math.max(1, Math.round(Number(limit)) || 10);
  const chunkColumns = getTableColumns(db, 'rag_chunks');
  const conditions = ['lower(c.text) LIKE ?'];
  /** @type {any[]} */
  const params = [`%${text.toLowerCase()}%`];
  const join = appendReadyFilter(db, conditions, params, readyMode, { dimension, modelKey, sourceSignature });
  appendScopeFilter(conditions, params, {
    documentKey,
    documentKeys,
    sourceType,
    excludedDocumentKeys,
    excludeNotes,
  });
  if (!appendRangeFilter(conditions, params, rangeFilter, chunkColumns)) {
    return [];
  }
  const sqlLimit = rangeFilter.prefixSegments.length > 0 ? Math.max(safeLimit * 6, 120) : safeLimit;
  params.push(sqlLimit);

  try {
    const selectSectionId = chunkColumns.has('section_id') ? 'c.section_id AS sectionId,' : '';
    const selectSectionPath = chunkColumns.has('section_path') ? 'c.section_path AS sectionPath,' : '';
    const selectNodeId = chunkColumns.has('node_id') ? 'c.node_id AS nodeId,' : '';
    const rows = db.prepare(`
      SELECT
        c.document_key AS documentKey,
        c.chunk_id AS chunkId,
        c.source_type AS sourceType,
        c.page_index AS pageIndex,
        c.block_id AS blockId,
        ${selectSectionId}
        ${selectSectionPath}
        ${selectNodeId}
        c.text
      FROM rag_chunks c
      ${join}
      WHERE ${conditions.join(' AND ')}
      ORDER BY c.chunk_index
      LIMIT ?
    `).all(...params);

    const filtered = rangeFilter.prefixSegments.length > 0
      ? rows.filter((row) => matchesSectionPathPrefix(row.sectionPath, rangeFilter.prefixSegments, row.text))
      : rows;

    return filtered.slice(0, safeLimit).map((row) => ({
      documentKey: row.documentKey,
      chunkId: row.chunkId,
      sourceType: row.sourceType,
      pageIndex: row.pageIndex ?? null,
      blockId: row.blockId ?? null,
      ...(row.sectionId !== undefined ? { sectionId: row.sectionId } : {}),
      ...(row.sectionPath !== undefined ? { sectionPath: row.sectionPath } : {}),
      ...(row.nodeId !== undefined ? { nodeId: row.nodeId } : {}),
      text: row.text,
      score: 1,
    }));
  } catch {
    return [];
  }
}

function isBridgeableNeighborText(text) {
  const trimmed = cleanString(text);
  if (!trimmed) return false;
  return trimmed.length < 120 || /\\tag\{|\$\$/.test(trimmed);
}

function pickNeighborText(neighbors, hitChunkIndex, fallbackText, maxChars = NEIGHBOR_MAX_CHARS) {
  const hitPos = neighbors.findIndex((item) => Number(item.chunkIndex) === hitChunkIndex);
  if (hitPos < 0) {
    const combined = neighbors.map((item) => item.text).filter((item) => item).join('\n\n');
    return combined || fallbackText;
  }

  const picked = [neighbors[hitPos]];
  let totalChars = (neighbors[hitPos].text || '').length;

  for (let index = hitPos - 1; index >= 0; index -= 1) {
    const candidate = neighbors[index];
    const distance = hitPos - index;
    const previous = picked[0];
    if (distance > 1 && !isBridgeableNeighborText(previous?.text) && !isBridgeableNeighborText(candidate.text)) {
      break;
    }
    const nextLength = (candidate.text || '').length;
    if (distance > 1 && totalChars + nextLength > maxChars) {
      break;
    }
    picked.unshift(candidate);
    totalChars += nextLength;
    if (distance === 1 && !isBridgeableNeighborText(candidate.text) && !isBridgeableNeighborText(neighbors[hitPos].text)) {
      break;
    }
  }

  for (let index = hitPos + 1; index < neighbors.length; index += 1) {
    const candidate = neighbors[index];
    const distance = index - hitPos;
    const previous = picked[picked.length - 1];
    if (distance > 1 && !isBridgeableNeighborText(previous?.text) && !isBridgeableNeighborText(candidate.text)) {
      break;
    }
    const nextLength = (candidate.text || '').length;
    if (distance > 1 && totalChars + nextLength > maxChars) {
      break;
    }
    picked.push(candidate);
    totalChars += nextLength;
    if (distance === 1 && !isBridgeableNeighborText(candidate.text) && !isBridgeableNeighborText(neighbors[hitPos].text)) {
      break;
    }
  }

  const combined = picked.map((item) => item.text).filter((item) => item).join('\n\n');
  return combined || fallbackText;
}

/**
 * Assemble neighbor-expanded snippets for all result rows with one hit lookup
 * and one neighbor query instead of two queries per result.
 *
 * @returns {Map<string, string>} keyed by `ragResultKey(row)`
 */
function assembleNeighborSnippets(db, rows, { radius = NEIGHBOR_RADIUS, maxChars = NEIGHBOR_MAX_CHARS } = {}) {
  const output = new Map();
  const input = Array.isArray(rows) ? rows : [];
  const columns = getTableColumns(db, 'rag_chunks');
  if (!columns.has('chunk_index')) {
    for (const row of input) {
      output.set(ragResultKey(row), typeof row.text === 'string' ? row.text : '');
    }
    return output;
  }

  const hits = [];
  for (const row of input) {
    const documentKey = cleanString(row.documentKey || row.paperId);
    const sourceType = cleanString(row.sourceType);
    const chunkId = row.chunkId;
    if (!documentKey || !sourceType || chunkId === undefined || chunkId === null) {
      output.set(ragResultKey(row), typeof row.text === 'string' ? row.text : '');
      continue;
    }
    hits.push({ row, documentKey, sourceType, chunkId, key: ragResultKey({ documentKey, sourceType, chunkId }) });
  }

  if (hits.length === 0) return output;

  const hasGeneration = columns.has('generation_id');
  const hasSection = columns.has('section_id');

  const hitConditions = [];
  const hitParams = [];
  for (const hit of hits) {
    hitConditions.push('(document_key = ? AND source_type = ? AND chunk_id = ?)');
    hitParams.push(hit.documentKey, hit.sourceType, hit.chunkId);
  }

  const currentRows = db.prepare(`
    SELECT
      document_key AS documentKey,
      source_type AS sourceType,
      chunk_id AS chunkId,
      chunk_index AS chunkIndex,
      page_index AS pageIndex,
      ${hasGeneration ? 'generation_id' : "''"} AS generationId,
      ${hasSection ? 'section_id' : 'NULL'} AS sectionId
    FROM rag_chunks
    WHERE ${hitConditions.join(' OR ')}
  `).all(...hitParams);

  const currentByKey = new Map(currentRows.map((row) => [
    ragResultKey({ documentKey: row.documentKey, sourceType: row.sourceType, chunkId: row.chunkId }),
    row,
  ]));

  const rangeConditions = [];
  const rangeParams = [];
  const ranges = new Map();

  for (const hit of hits) {
    const fallback = typeof hit.row.text === 'string' ? hit.row.text : '';
    const current = currentByKey.get(hit.key);
    const hitChunkIndex = Number(current?.chunkIndex);
    if (!current || !Number.isFinite(hitChunkIndex)) {
      output.set(hit.key, fallback);
      continue;
    }

    const isPdfPageSection =
      hit.sourceType === 'pdf-text' &&
      typeof current.sectionId === 'string' &&
      /^page:\d+$/.test(current.sectionId);
    const hitPageIndex =
      current.pageIndex !== null && current.pageIndex !== undefined && Number.isFinite(Number(current.pageIndex))
        ? Number(current.pageIndex)
        : null;
    const restrictSectionId = hasSection && current.sectionId && !isPdfPageSection
      ? current.sectionId
      : null;

    let condition = '(document_key = ? AND source_type = ? AND chunk_index BETWEEN ? AND ?';
    const params = [hit.documentKey, hit.sourceType, hitChunkIndex - radius, hitChunkIndex + radius];
    if (hasGeneration) {
      condition += ' AND generation_id = ?';
      params.push(current.generationId ?? '');
    }
    if (restrictSectionId) {
      condition += ' AND section_id = ?';
      params.push(restrictSectionId);
    } else if (isPdfPageSection && hitPageIndex !== null) {
      condition += ' AND (page_index IS NULL OR page_index BETWEEN ? AND ?)';
      params.push(hitPageIndex - 1, hitPageIndex + 1);
    }
    condition += ')';
    rangeConditions.push(condition);
    rangeParams.push(...params);
    ranges.set(hit.key, {
      hitChunkIndex,
      hitPageIndex,
      fallback,
      documentKey: hit.documentKey,
      sourceType: hit.sourceType,
      generationId: hasGeneration ? (current.generationId ?? '') : '',
      sectionId: restrictSectionId,
      isPdfPageSection,
    });
  }

  if (rangeConditions.length === 0) return output;

  const neighborRows = db.prepare(`
    SELECT
      document_key AS documentKey,
      source_type AS sourceType,
      chunk_index AS chunkIndex,
      page_index AS pageIndex,
      ${hasGeneration ? 'generation_id' : "''"} AS generationId,
      ${hasSection ? 'section_id' : 'NULL'} AS sectionId,
      text
    FROM rag_chunks
    WHERE ${rangeConditions.join(' OR ')}
    ORDER BY document_key, source_type, chunk_index
  `).all(...rangeParams);

  const neighborsByBucket = new Map();
  for (const row of neighborRows) {
    const baseBucketKey = JSON.stringify([
      row.documentKey,
      row.sourceType,
      hasGeneration ? (row.generationId ?? '') : '',
    ]);
    const bucket = neighborsByBucket.get(baseBucketKey) ?? [];
    bucket.push({
      chunkIndex: row.chunkIndex,
      pageIndex: row.pageIndex === null || row.pageIndex === undefined ? null : Number(row.pageIndex),
      sectionId: row.sectionId ?? null,
      text: row.text,
    });
    neighborsByBucket.set(baseBucketKey, bucket);
  }

  for (const [key, range] of ranges) {
    const baseBucketKey = JSON.stringify([range.documentKey, range.sourceType, range.generationId]);
    const candidates = neighborsByBucket.get(baseBucketKey) ?? [];
    // 按 section_id（以及 pdf-text 的 ±1 页窗口）与半径精确过滤，杜绝跨章节串段。
    const neighbors = candidates.filter((item) => {
      if (Math.abs(Number(item.chunkIndex) - range.hitChunkIndex) > radius) {
        return false;
      }
      if (range.sectionId) {
        return item.sectionId === range.sectionId;
      }
      if (range.isPdfPageSection && range.hitPageIndex !== null && item.pageIndex !== null) {
        return Math.abs(item.pageIndex - range.hitPageIndex) <= 1;
      }
      return true;
    });
    output.set(key, pickNeighborText(neighbors, range.hitChunkIndex, range.fallback, maxChars));
  }

  return output;
}

module.exports = {
  DEFAULT_RRF_K,
  LAYERED_STRICT_MIN_HITS,
  MAX_EXACT_RANGE_VECTOR_CANDIDATES,
  MAX_VECTOR_KNN_LIMIT,
  MIN_VECTOR_KNN_LIMIT,
  STRONG_LEXICAL_BM25_K,
  STRONG_LEXICAL_MARGIN_THRESHOLD,
  STRONG_LEXICAL_TOP_SCORE_THRESHOLD,
  ragResultKey,
  rrfFuse,
  canonicalRow,
  getTableColumns,
  getVectorTableDistanceMetric,
  getVectorTableQuantization,
  hasVectorTable,
  inspectFtsTableSchema,
  isFtsRebuildPending,
  matchesSectionPathPrefix,
  normalizeRangeFilter,
  resolveNodeRangeFilter,
  quantizeFloat32ToInt8,
  toFloat32Array,
  detectStrongLexicalSignal,
  hasExactQuerySignals,
  appendScopeFilter,
  searchFtsChunks,
  searchExactSignalChunks,
  mergeRankedRows,
  searchVectorChunks,
  searchLikeChunks,
  assembleNeighborSnippets,
};
