'use strict';

/**
 * Shared hybrid retrieval primitives for the desktop RAG store and the MCP
 * service. Every function accepts an open `DatabaseSync` handle so both callers
 * use the same FTS5, KNN, RRF, LIKE fallback, and neighbor-snippet semantics.
 */

const { canonicalPaperId, paperIdCandidates } = require('../../src/shared/paperIdentity.cjs');
const {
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
const MAX_EXACT_LIKE_CANDIDATES = 200;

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

/** @param {any} db @param {Record<string, any>} [options] */
function searchFtsChunks(db, {
  matchQuery,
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
} = {}) {
  const query = cleanString(matchQuery);
  if (!query) {
    return { rows: [], status: 'not-queried' };
  }

  const safeLimit = Math.max(1, Math.round(Number(limit)) || 10);
  const conditions = ['rag_chunks_fts MATCH ?'];
  /** @type {any[]} */
  const params = [query];
  const join = appendReadyFilter(db, conditions, params, readyMode, { dimension, modelKey, sourceSignature });
  appendScopeFilter(conditions, params, {
    documentKey,
    documentKeys,
    sourceType,
    excludedDocumentKeys,
    excludeNotes,
  });
  params.push(safeLimit);

  try {
    const chunkColumns = getTableColumns(db, 'rag_chunks');
    const selectChunkIndex = chunkColumns.has('chunk_index') ? 'c.chunk_index AS chunkIndex,' : '';
    const selectSectionPath = chunkColumns.has('section_path') ? 'c.section_path AS sectionPath,' : '';
    const rows = db.prepare(`
      SELECT
        c.document_key AS documentKey,
        c.chunk_id AS chunkId,
        c.source_type AS sourceType,
        ${selectChunkIndex}
        c.page_index AS pageIndex,
        c.block_id AS blockId,
        ${selectSectionPath}
        c.text,
        bm25(rag_chunks_fts) AS rank
      FROM rag_chunks_fts
      JOIN rag_chunks c ON c.id = rag_chunks_fts.rowid
      ${join}
      WHERE ${conditions.join(' AND ')}
      ORDER BY rank
      LIMIT ?
    `).all(...params);

    return {
      status: 'searched',
      rows: rows.map((row) => ({
        documentKey: row.documentKey,
        chunkId: row.chunkId,
        sourceType: row.sourceType,
        ...(row.chunkIndex !== undefined ? { chunkIndex: row.chunkIndex } : {}),
        pageIndex: row.pageIndex ?? null,
        blockId: row.blockId ?? null,
        ...(row.sectionPath !== undefined ? { sectionPath: row.sectionPath } : {}),
        text: row.text,
        score: Number(row.rank) || 0,
      })),
    };
  } catch (error) {
    return { rows: [], status: 'failed', error };
  }
}

function hasExactQuerySignals(queryText) {
  const { question, combined } = stripRagQueryTemplateNoise(queryText);
  return (
    extractFormulaNumbers(combined).length > 0 ||
    extractReferenceNumbers(combined).length > 0 ||
    extractShortSymbolTokens(question || combined).length > 0 ||
    extractShortCoreTerms(question || combined).length > 0
  );
}

function escapeSqlLikePattern(value) {
  return String(value).replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * 受控精确/短词兜底通道：
 * - 单篇或小范围（<= 20 篇）保留公式/文献编号/符号全扫；
 * - `< 3` 字符核心词（如双字中文“模型/误差/收敛”、双字英文缩写 RL/KL/3D）
 *   通过有界 SQL `LIKE` 预筛 + JS 边界精评覆盖单篇、选定与全库作用域，
 *   弥补 FTS5 `trigram` 无法召回 `< 3` 字符词条的盲区。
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
} = {}) {
  if (!hasExactQuerySignals(queryText)) {
    return [];
  }

  const { question, combined } = stripRagQueryTemplateNoise(queryText);
  const formulaNumbers = extractFormulaNumbers(combined);
  const referenceNumbers = extractReferenceNumbers(combined);
  const shortSymbols = extractShortSymbolTokens(question || combined);
  const shortCoreTerms = extractShortCoreTerms(question || combined);
  const hasStructuralSignals =
    formulaNumbers.length > 0 || referenceNumbers.length > 0 || shortSymbols.length > 0;

  const scopedKey = cleanString(documentKey);
  const excludedForExact = toExcludedSet(excludedDocumentKeys);
  if (scopedKey && sourceType !== 'note' && isKeyExcluded(scopedKey, excludedForExact)) {
    return [];
  }
  const suppliedKeys = toDocumentKeys(documentKeys);
  const boundedScopeKeys = scopedKey && suppliedKeys.length <= 1
    ? [scopedKey]
    : (suppliedKeys.length > 0 && suppliedKeys.length <= 30 ? suppliedKeys : []);

  // 全库或超大选定范围下不做无界全表扫描：仅在存在 <3 字符核心词时走有界 SQL LIKE 预筛。
  const useBoundedScan = boundedScopeKeys.length > 0 && hasStructuralSignals;
  const useShortTermLike = !useBoundedScan && shortCoreTerms.length > 0;

  if (!useBoundedScan && !useShortTermLike) {
    return [];
  }

  const safeLimit = Math.max(1, Math.round(Number(limit)) || 10);
  const conditions = [];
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
    const excluded = toExcludedSet(excludedDocumentKeys);
    if (excluded.size > 0) {
      conditions.push("(c.source_type = 'note' OR c.document_key NOT IN (SELECT value FROM json_each(?)))");
      params.push(JSON.stringify([...excluded]));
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

  try {
    const chunkColumns = getTableColumns(db, 'rag_chunks');
    const selectChunkIndex = chunkColumns.has('chunk_index') ? 'c.chunk_index AS chunkIndex,' : '';
    const selectSectionPath = chunkColumns.has('section_path') ? 'c.section_path AS sectionPath,' : '';
    const candidateCap = useShortTermLike
      ? Math.min(MAX_EXACT_LIKE_CANDIDATES, Math.max(safeLimit * 10, 40))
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
        ${selectSectionPath}
        c.text
      FROM rag_chunks c
      ${join}
      WHERE ${conditions.join(' AND ')}
      ${candidateCap !== null ? 'LIMIT ?' : ''}
    `).all(...params);

    return rows
      .map((row) => ({
        documentKey: row.documentKey,
        chunkId: row.chunkId,
        sourceType: row.sourceType,
        ...(row.chunkIndex !== undefined ? { chunkIndex: row.chunkIndex } : {}),
        pageIndex: row.pageIndex ?? null,
        blockId: row.blockId ?? null,
        ...(row.sectionPath !== undefined ? { sectionPath: row.sectionPath } : {}),
        text: row.text,
        exactScore: scoreChunkByExactQuerySignals(row.text, queryText),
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

/**
 * Single KNN query over the sqlite-vec table.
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
} = {}) {
  const dim = Number(dimension);
  if (!Number.isSafeInteger(dim) || dim <= 0) return [];
  if (!hasVectorTable(db, dim)) return [];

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
} = {}) {
  const text = cleanString(query);
  if (!text) return [];

  const safeLimit = Math.max(1, Math.round(Number(limit)) || 10);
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
  params.push(safeLimit);

  try {
    const rows = db.prepare(`
      SELECT
        c.document_key AS documentKey,
        c.chunk_id AS chunkId,
        c.source_type AS sourceType,
        c.page_index AS pageIndex,
        c.block_id AS blockId,
        c.text
      FROM rag_chunks c
      ${join}
      WHERE ${conditions.join(' AND ')}
      ORDER BY c.chunk_index
      LIMIT ?
    `).all(...params);

    return rows.map((row) => ({
      documentKey: row.documentKey,
      chunkId: row.chunkId,
      sourceType: row.sourceType,
      pageIndex: row.pageIndex ?? null,
      blockId: row.blockId ?? null,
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
  MAX_VECTOR_KNN_LIMIT,
  MIN_VECTOR_KNN_LIMIT,
  ragResultKey,
  rrfFuse,
  canonicalRow,
  getTableColumns,
  getVectorTableDistanceMetric,
  getVectorTableQuantization,
  hasVectorTable,
  quantizeFloat32ToInt8,
  toFloat32Array,
  hasExactQuerySignals,
  appendScopeFilter,
  searchFtsChunks,
  searchExactSignalChunks,
  mergeRankedRows,
  searchVectorChunks,
  searchLikeChunks,
  assembleNeighborSnippets,
};
