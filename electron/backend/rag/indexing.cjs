const crypto = require('node:crypto');
const { normalizeTextForSearch } = require('../../../src/shared/typographyNormalize.cjs');
const { stripChunkMetadataHeader } = require('../../../src/shared/ragQueryUtils.cjs');
const {
  extractSectionFromMetadataHeader,
  extractXrefDefinitions,
  extractXrefMentions,
  normalizeBodyForFts,
  normalizeSectionPathForFts,
  tokenizeCjkBigramEdge,
} = require('../../../src/shared/cjkFtsTokenizer.cjs');
const {
  buildDocumentOutlineTree,
  evaluateLongDocumentFlags,
  normalizeDocType,
} = require('../../../src/shared/longDocOutline.cjs');
const { canonicalPaperId, paperIdCandidates } = require('../../../src/shared/paperIdentity.cjs');
const { withTransaction } = require('../nodeSqlite.cjs');
const { cleanString, toError } = require('../textUtils.cjs');
const {
  computeNodeChunkFingerprint,
  computeStructureFingerprint,
  mapOutlineNodeRow,
  readStructureBuildInputs,
  resolveOverviewSource,
} = require('./structureRecovery.cjs');
const {
  RAG_NODE_SUMMARY_CACHE_TABLE_NAME,
  deleteNodeSummaryCacheForDocument,
  hasSummaryCacheTable,
  upsertNodeSummaryCacheItemsInTx,
} = require('./summaryCache.cjs');
const {
  DEFAULT_COMPACT_FREE_SPACE_MULTIPLIER,
  DEFAULT_COMPACT_SPARSE_THRESHOLD,
  DEFAULT_QUANTIZATION_META_KEY,
  FTS_REBUILD_PENDING_META_KEY,
  RAG_DOCUMENTS_TABLE_NAME,
  RAG_NODES_FTS_TABLE_NAME,
  RAG_NODES_TABLE_NAME,
  STRUCTURE_BACKFILL_CURSOR_KEY,
  VECTOR_BACKFILL_CURSOR_KEY,
  VECTOR_BACKFILL_META_KEY,
  VECTOR_BACKFILL_SYNC_LIMIT,
  VECTOR_TABLE_CHUNK_SIZE,
  XREF_TABLE_NAME,
  assertSufficientDiskSpaceForCompaction,
  compactDatabase,
  compactVectorTable,
  dequantizeInt8ToFloat32,
  drainBackgroundFtsRebuild,
  ensureLongDocStructureSchema,
  ensureVectorTable,
  existingFtsSchema,
  getFileSizeSafe,
  getFtsRebuildStatus,
  getTableColumns,
  getVectorTableSchemaInfo,
  hasChunkXrefsTable,
  hasRagDocumentsTable,
  hasRagNodesFtsTable,
  hasRagNodesTable,
  hasVectorTable,
  inspectVectorTableSparsity,
  knownVectorDimensions,
  normalizeVectorDimension,
  normalizeVectorQuantization,
  quantizeFloat32ToInt8,
  readStoreMeta,
  scheduleBackgroundFtsRebuild,
  stepBackgroundFtsRebuild,
  vectorTableName,
  writeStoreMeta,
} = require('./schema.cjs');

const RAG_SOURCE_TYPES = new Set(['mineru-markdown', 'pdf-text', 'note']);
const RAG_SOURCE_MODES = new Set(['mineru-preferred', 'hybrid', 'mineru-markdown', 'pdf-text']);
const DEFAULT_RAG_SOURCE_MODE = 'mineru-preferred';
const LEXICAL_ONLY_MODEL_KEY = 'lexical-only';
const MAX_AGENT_LOG_STRING_LENGTH = 4096;
const DEFAULT_ORPHAN_STAGING_MAX_AGE_MS = 24 * 3600_000;
const DEFAULT_FAILED_REBUILD_STAGING_MAX_AGE_MS = 7 * 24 * 3600_000;
const STAGED_COMMIT_BATCH_SIZE = 200;
const LEXICAL_INDEX_BATCH_SIZE = 500;

/**
 * 解析可选的跨进程租约 fencing 核验回调（支持放在 request.fencingCheck 或 options.fencingCheck）。
 * @param {any} request
 * @param {{ fencingCheck?: (() => void) | null } | null} [options]
 * @returns {(() => void) | null}
 */
function resolveFencingCheck(request, options = null) {
  if (typeof options?.fencingCheck === 'function') {
    return options.fencingCheck;
  }
  if (typeof request?.fencingCheck === 'function') {
    return request.fencingCheck;
  }
  return null;
}

function computeChunkContentHash(embeddingText, embeddingModelKey) {
  const text = typeof embeddingText === 'string' ? embeddingText : String(embeddingText ?? '');
  const modelKey = cleanString(embeddingModelKey);
  return crypto.createHash('sha256').update(`${text}\0${modelKey}`, 'utf8').digest('hex');
}

function resolveChunkContentHash(chunk, embeddingModelKey) {
  const explicit = cleanString(chunk?.contentHash);
  if (explicit) return explicit;
  const embeddingText = typeof chunk?.embeddingText === 'string'
    ? chunk.embeddingText
    : (typeof chunk?.text === 'string' ? chunk.text : String(chunk?.text ?? ''));
  return computeChunkContentHash(embeddingText, embeddingModelKey);
}

function normalizeRagSourceMode(value) {
  const mode = cleanString(value);
  if (!mode) return DEFAULT_RAG_SOURCE_MODE;
  return RAG_SOURCE_MODES.has(mode) ? mode : DEFAULT_RAG_SOURCE_MODE;
}

function isHybridRagSourceMode(request) {
  return normalizeRagSourceMode(request?.ragSourceMode) === 'hybrid';
}

function isNonLibraryDocumentKey(rawDocumentKey) {
  const cleaned = cleanString(rawDocumentKey);
  if (!cleaned) return true;
  if (cleaned === 'global-notes') return true;
  return /^(?:note|standalone|zotero-local):/i.test(cleaned);
}

function normalizeDocumentKey(value) {
  const documentKey = cleanString(value);
  if (!documentKey) throw new Error('RAG documentKey is required');
  return documentKey;
}

function normalizeSourceType(value) {
  const sourceType = cleanString(value);
  if (!RAG_SOURCE_TYPES.has(sourceType)) {
    throw new Error(`Unsupported RAG sourceType: ${sourceType || '(empty)'}`);
  }
  return sourceType;
}

function normalizeRequiredString(value, label) {
  const text = cleanString(value);
  if (!text) throw new Error(`RAG ${label} is required`);
  return text;
}

function normalizeNonNegativeInteger(value, fallback = 0) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(0, Math.trunc(number));
}

function normalizeNullableInteger(value) {
  if (value === null || value === undefined) return null;
  const number = Number(value);
  return Number.isFinite(number) ? Math.trunc(number) : null;
}

function normalizeBoundedString(value, label, { required = false, maxLength = MAX_AGENT_LOG_STRING_LENGTH } = {}) {
  const text = typeof value === 'string' ? value.trim() : '';

  if (required && !text) {
    throw new Error(`${label} is required`);
  }

  return text.slice(0, maxLength);
}

function validateEmbedding(embedding, expectedDimension = null) {
  if (!Array.isArray(embedding) || embedding.length === 0) {
    throw new Error('RAG chunk embedding must be a non-empty number array');
  }

  const dimension = normalizeVectorDimension(embedding.length);
  if (expectedDimension !== null && dimension !== expectedDimension) {
    throw new Error(`RAG chunk embedding dimension mismatch: expected ${expectedDimension}, got ${dimension}`);
  }

  for (const value of embedding) {
    if (!Number.isFinite(Number(value))) {
      throw new Error('RAG chunk embedding contains a non-finite value');
    }
  }

  return dimension;
}

function toFloat32Array(vector) {
  const output = new Float32Array(vector.length);
  for (let index = 0; index < vector.length; index += 1) {
    output[index] = Number(vector[index]);
  }
  return output;
}

// sqlite-vec 的 embedding 列在 node:sqlite 下返回 float32 或 int8 原始字节（Uint8Array/Buffer），
// 必须按字节视图解码；Array.from 会得到字节值数组，长度不等于维度，直接导致相似边静默为空。
function decodeEmbeddingValue(value, dimension) {
  if (!Number.isSafeInteger(dimension) || dimension <= 0) {
    return null;
  }

  if (value instanceof Float32Array) {
    return value.length === dimension ? value : null;
  }

  if (value instanceof Int8Array) {
    return dequantizeInt8ToFloat32(value, dimension);
  }

  if (value instanceof Uint8Array) {
    if (value.byteLength === dimension * 4) {
      if (value.byteOffset % 4 === 0) {
        return new Float32Array(value.buffer, value.byteOffset, dimension);
      }
      return new Float32Array(value.slice().buffer, 0, dimension);
    }
    if (value.byteLength === dimension) {
      return dequantizeInt8ToFloat32(value, dimension);
    }
    return null;
  }

  if (Array.isArray(value)) {
    return value.length === dimension ? toFloat32Array(value) : null;
  }

  return null;
}

function parseStoredSectionPath(value) {
  if (typeof value !== 'string' || !value.trim()) {
    return null;
  }

  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) {
      return null;
    }

    return parsed.filter((part) => typeof part === 'string' && part.trim()).map((part) => part.trim());
  } catch {
    return null;
  }
}

function normalizeOptionalOffset(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }

  const offset = Number(value);
  if (!Number.isSafeInteger(offset) || offset < 0) {
    return null;
  }

  return offset;
}

function normalizeLexicalChunk(chunk, embeddingModelKey, defaults = {}) {
  const chunkId = cleanString(chunk?.chunkId) || `chunk-${normalizeNonNegativeInteger(chunk?.chunkIndex)}`;
  const chunkIndex = normalizeNonNegativeInteger(chunk?.chunkIndex);
  const pageIndex = chunk?.pageIndex === null || chunk?.pageIndex === undefined
    ? null
    : normalizeNonNegativeInteger(chunk.pageIndex);
  const blockId = cleanString(chunk?.blockId) || null;
  const text = typeof chunk?.text === 'string' ? chunk.text : String(chunk?.text ?? '');
  const sectionPath = Array.isArray(chunk?.sectionPath)
    ? chunk.sectionPath.filter((part) => typeof part === 'string' && part.trim()).map((part) => part.trim())
    : parseStoredSectionPath(chunk?.sectionPath);

  return {
    chunkId,
    chunkIndex,
    pageIndex,
    blockId,
    text,
    contentHash: resolveChunkContentHash(chunk, embeddingModelKey),
    generationId: cleanString(chunk?.generationId) || cleanString(defaults.generationId) || '',
    sectionId: cleanString(chunk?.sectionId) || null,
    sectionPath: sectionPath && sectionPath.length > 0 ? JSON.stringify(sectionPath) : null,
    startOffset: normalizeOptionalOffset(chunk?.startOffset),
    endOffset: normalizeOptionalOffset(chunk?.endOffset),
    textVersion: cleanString(chunk?.textVersion) || null,
  };
}

function normalizeChunk(chunk, dimension, defaults = {}) {
  validateEmbedding(chunk?.embedding, dimension);
  const lexical = normalizeLexicalChunk(chunk, cleanString(defaults.embeddingModelKey), defaults);
  return {
    ...lexical,
    embedding: chunk.embedding,
  };
}

function rowToStatus(row) {
  if (!row) return null;

  return {
    documentKey: row.document_key,
    sourceType: row.source_type,
    sourceSignature: row.source_signature,
    embeddingModelKey: row.embedding_model_key,
    embeddingDimension: Number(row.embedding_dimension) || 0,
    totalChunkCount: Number(row.total_chunk_count) || 0,
    chunkCount: Number(row.chunk_count) || 0,
    indexedChunkCount: Number(row.indexed_chunk_count) || 0,
    indexedAt: Number(row.indexed_at) || 0,
    lexicalReadyAt: row.lexical_ready_at === null || row.lexical_ready_at === undefined
      ? null
      : Number(row.lexical_ready_at),
    status: row.status,
    lastError: row.last_error ?? null,
    failedAt: row.failed_at ?? null,
    retryAfterMs: row.retry_after_ms ?? null,
    cooldownUntil: row.cooldown_until ?? null,
    extractorVersion: row.extractor_version ?? null,
    rebuildError: row.rebuild_error ?? null,
    rebuildAttemptedAt: row.rebuild_attempted_at ?? null,
  };
}

const SECTION_REFERENCE_LINE_RE = /^\s*(?:\[\d+\]|\d+\.)\s+.*(?:\b19\d{2}\b|\b20\d{2}\b|doi:|10\.\d{4})/im;

/**
 * 同一文档存在多种解析来源时只取主优先级来源（有 mineru-markdown 不混入 pdf-text）。
 */
function selectPrimaryDocumentSourceType(sourceTypes) {
  const normalized = [];
  const seen = new Set();
  for (const raw of sourceTypes ?? []) {
    const value = cleanString(raw);
    if (!value || seen.has(value)) continue;
    seen.add(value);
    normalized.push(value);
  }
  if (normalized.includes('mineru-markdown')) return 'mineru-markdown';
  if (normalized.includes('pdf-text')) return 'pdf-text';
  normalized.sort();
  return normalized[0] || '';
}

function extractHeadingTextForWeight(sectionPath, text) {
  const parts = Array.isArray(sectionPath)
    ? sectionPath.filter((part) => typeof part === 'string' && part.trim()).map((part) => part.trim())
    : parseStoredSectionPath(sectionPath);
  if (parts && parts.length > 0) {
    return parts.join(' > ');
  }
  const rawText = typeof text === 'string' ? text : '';
  const headerMatch = rawText.match(/^\[[^\]]*?\bSection:\s*([^\]\n]+)\]/i);
  return headerMatch ? headerMatch[1].trim() : '';
}

/**
 * 文档级向量按章节加权：Title/Abstract/Intro/Methods/Conclusion 高权重，
 * References 排除，Acknowledgments/Appendix 降权。
 */
function computeChunkSectionWeight(sectionPath, text, chunkIndex = 0) {
  const heading = extractHeadingTextForWeight(sectionPath, text);
  if (heading) {
    if (/\b(references|bibliography|works cited|literature cited)\b/i.test(heading) || /参考文献/.test(heading)) {
      return 0;
    }
    if (/\b(acknowledg(?:e)?ments?|funding|declarations?|competing interests?|conflict of interest|ethics|author contributions?|data availability)\b/i.test(heading) || /致谢|资助|基金声明|利益冲突/.test(heading)) {
      return 0.1;
    }
    if (/\b(appendix|appendices|supplementary|supporting information)\b/i.test(heading) || /附录|补充材料/.test(heading)) {
      return 0.35;
    }
    if (/\b(title|abstract|summary)\b/i.test(heading) || /摘要/.test(heading)) {
      return 2.5;
    }
    if (/\b(conclusions?|concluding remarks?|discussion)\b/i.test(heading) || /结论|总结|讨论/.test(heading)) {
      return 1.8;
    }
    if (/\b(introduction|background|motivation|methods?|methodology|approach|architecture|model|formulation|algorithm)\b/i.test(heading) || /引言|绪论|方法|模型|算法|实验设计/.test(heading)) {
      return 1.5;
    }
    if (/\b(results?|experiments?|evaluation|findings)\b/i.test(heading) || /结果|实验/.test(heading)) {
      return 1.25;
    }
  }

  const rawText = typeof text === 'string' ? text.trim() : '';
  if (/^(?:\[[^\]]*\]\s*)?(?:references|bibliography|参考文献)\b/i.test(rawText)) {
    return 0;
  }
  const lines = rawText.split(/\r?\n/);
  let refLineCount = 0;
  for (const line of lines) {
    if (SECTION_REFERENCE_LINE_RE.test(line)) {
      refLineCount += 1;
      if (refLineCount >= 3) return 0;
    }
  }

  return Number(chunkIndex) === 0 ? 1.6 : 1.0;
}

// 重算单个文档在所有维度/模型下的加权平均向量缓存；没有可用向量时删除缓存行。
// 同一文档仅取主优先级来源（有 mineru-markdown 不混入 pdf-text）；不同 embedding 模型分组池化。
function rebuildDocumentVectors(db, documentKey) {
  const normalizedDocumentKey = cleanString(documentKey);
  if (!normalizedDocumentKey) {
    return;
  }

  for (const dimension of knownVectorDimensions(db)) {
    const table = vectorTableName(dimension);
    const rows = db.prepare(`
      SELECT
        c.source_type AS sourceType,
        c.section_path AS sectionPath,
        c.text AS text,
        c.chunk_index AS chunkIndex,
        i.embedding_model_key AS embeddingModelKey,
        v.embedding AS embedding
      FROM ${table} v
      JOIN rag_chunks c ON c.id = v.rowid
      JOIN rag_indexes i
        ON i.document_key = c.document_key
       AND i.source_type = c.source_type
       AND i.status = 'ready'
       AND i.embedding_dimension = ?
      WHERE c.document_key = ?
      ORDER BY c.source_type, c.chunk_index
    `).all(dimension, normalizedDocumentKey);

    const rowsByModel = new Map();
    for (const row of rows) {
      const modelKey = cleanString(row.embeddingModelKey) || 'unknown';
      if (!rowsByModel.has(modelKey)) rowsByModel.set(modelKey, []);
      rowsByModel.get(modelKey).push(row);
    }

    const groups = new Map();
    for (const [modelKey, modelRows] of rowsByModel) {
      const primarySource = selectPrimaryDocumentSourceType(modelRows.map((row) => row.sourceType));
      if (!primarySource) continue;

      const entry = {
        sum: new Float64Array(dimension),
        fallbackSum: new Float64Array(dimension),
        weightSum: 0,
        count: 0,
        primarySource,
      };

      for (const row of modelRows) {
        if (cleanString(row.sourceType) !== primarySource) continue;
        const vector = decodeEmbeddingValue(row.embedding, dimension);
        if (!vector) continue;

        const weight = computeChunkSectionWeight(row.sectionPath, row.text, row.chunkIndex);
        for (let index = 0; index < dimension; index += 1) {
          entry.fallbackSum[index] += vector[index];
          if (weight > 0) {
            entry.sum[index] += vector[index] * weight;
          }
        }
        entry.weightSum += weight;
        entry.count += 1;
      }

      if (entry.count > 0) {
        groups.set(modelKey, entry);
      }
    }

    // 先清掉该文档在该维度下的旧模型行，避免模型切换后残留旧向量。
    db.prepare('DELETE FROM rag_document_vectors WHERE document_key = ? AND dimension = ?')
      .run(normalizedDocumentKey, dimension);

    for (const [modelKey, entry] of groups) {
      const average = new Float32Array(dimension);
      const useWeighted = entry.weightSum > 0;
      const sourceSum = useWeighted ? entry.sum : entry.fallbackSum;
      const divisor = useWeighted ? entry.weightSum : entry.count;
      for (let index = 0; index < dimension; index += 1) {
        average[index] = sourceSum[index] / divisor;
      }

      db.prepare(`
        INSERT INTO rag_document_vectors (
          document_key,
          dimension,
          embedding_model_key,
          embedding,
          chunk_count,
          source_types_json,
          updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (document_key, dimension, embedding_model_key) DO UPDATE SET
          embedding = excluded.embedding,
          chunk_count = excluded.chunk_count,
          source_types_json = excluded.source_types_json,
          updated_at = excluded.updated_at
      `).run(
        normalizedDocumentKey,
        dimension,
        modelKey,
        Buffer.from(average.buffer, average.byteOffset, average.byteLength),
        entry.count,
        JSON.stringify([entry.primarySource]),
        Date.now(),
      );
    }
  }
}

// 全量重建所有文档的章节加权平均向量缓存：顺序扫描 vec 表并与 rag_chunks 关联章节元数据，
// 按 (document_key, modelKey) 选定唯一主来源后执行加权池化。
function rebuildAllDocumentVectors(db, barrier = null) {
  const blocked = barrier ? barrier.snapshot().blocked : null;
  db.prepare('DELETE FROM rag_document_vectors').run();

  const upsert = db.prepare(`
    INSERT INTO rag_document_vectors (
      document_key,
      dimension,
      embedding_model_key,
      embedding,
      chunk_count,
      source_types_json,
      updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (document_key, dimension, embedding_model_key) DO UPDATE SET
      embedding = excluded.embedding,
      chunk_count = excluded.chunk_count,
      source_types_json = excluded.source_types_json,
      updated_at = excluded.updated_at
  `);

  for (const dimension of knownVectorDimensions(db)) {
    const readySources = new Map(
      db.prepare(`
        SELECT document_key, source_type, embedding_model_key
        FROM rag_indexes
        WHERE status = 'ready' AND embedding_dimension = ?
      `).all(dimension).map((row) => [
        `${row.document_key}::${row.source_type}`,
        cleanString(row.embedding_model_key) || 'unknown',
      ]),
    );
    const table = vectorTableName(dimension);
    const rows = db.prepare(`
      SELECT
        v.document_key AS documentKey,
        v.source_type AS sourceType,
        v.embedding AS embedding,
        c.section_path AS sectionPath,
        c.text AS text,
        c.chunk_index AS chunkIndex
      FROM ${table} v
      LEFT JOIN rag_chunks c ON c.id = v.rowid
    `).all();
    const groupedByDocModel = new Map();

    for (const row of rows) {
      const documentKey = cleanString(row.documentKey);
      const sourceType = cleanString(row.sourceType);
      const modelKey = readySources.get(`${documentKey}::${sourceType}`);

      if (!documentKey || !modelKey) {
        continue;
      }
      if (blocked && sourceType !== 'note' && blocked.has(canonicalPaperId(documentKey))) {
        continue;
      }

      const vector = decodeEmbeddingValue(row.embedding, dimension);
      if (!vector) {
        continue;
      }

      const groupKey = `${documentKey}\u0000${modelKey}`;
      let container = groupedByDocModel.get(groupKey);
      if (!container) {
        container = { documentKey, modelKey, bySource: new Map() };
        groupedByDocModel.set(groupKey, container);
      }
      if (!container.bySource.has(sourceType)) {
        container.bySource.set(sourceType, []);
      }
      container.bySource.get(sourceType).push({
        vector,
        sectionPath: row.sectionPath,
        text: row.text,
        chunkIndex: row.chunkIndex,
      });
    }

    for (const container of groupedByDocModel.values()) {
      const primarySource = selectPrimaryDocumentSourceType(container.bySource.keys());
      const sourceRows = primarySource ? container.bySource.get(primarySource) : null;
      if (!primarySource || !sourceRows || sourceRows.length === 0) continue;

      const sum = new Float64Array(dimension);
      const fallbackSum = new Float64Array(dimension);
      let weightSum = 0;
      let count = 0;

      for (const item of sourceRows) {
        const weight = computeChunkSectionWeight(item.sectionPath, item.text, item.chunkIndex);
        for (let index = 0; index < dimension; index += 1) {
          fallbackSum[index] += item.vector[index];
          if (weight > 0) {
            sum[index] += item.vector[index] * weight;
          }
        }
        weightSum += weight;
        count += 1;
      }

      if (count === 0) continue;
      const average = new Float32Array(dimension);
      const useWeighted = weightSum > 0;
      const sourceSum = useWeighted ? sum : fallbackSum;
      const divisor = useWeighted ? weightSum : count;
      for (let index = 0; index < dimension; index += 1) {
        average[index] = sourceSum[index] / divisor;
      }

      upsert.run(
        container.documentKey,
        dimension,
        container.modelKey,
        Buffer.from(average.buffer, average.byteOffset, average.byteLength),
        count,
        JSON.stringify([primarySource]),
        Date.now(),
      );
    }
  }
}

// 启动时只做有界的一批。其余由 createRagStore 在空闲时继续，避免一次扫完全库向量。
function backfillDocumentVectors(db, barrier) {
  return runBoundedVectorBackfill(db, VECTOR_BACKFILL_SYNC_LIMIT, barrier);
}

// 按 document_key 分批重建平均向量。不先清空缓存，中断后从游标继续。
function stepDocumentVectorBackfill(db, limit = 8, barrier = null) {
  if (readStoreMeta(db, VECTOR_BACKFILL_META_KEY)) {
    return { done: true, processed: 0 };
  }

  const batchSize = Math.max(1, Math.min(100, normalizeNonNegativeInteger(limit, 8) || 8));
  const cursor = readStoreMeta(db, VECTOR_BACKFILL_CURSOR_KEY);
  const keys = db.prepare(`
    SELECT DISTINCT document_key AS documentKey
    FROM rag_chunks
    WHERE document_key > ?
    ORDER BY document_key
    LIMIT ?
  `).all(cursor, batchSize);

  for (const row of keys) {
    const rebuild = () => rebuildDocumentVectors(db, row.documentKey);
    if (barrier) barrier.backfill(db, row.documentKey, rebuild);
    else rebuild();
  }

  if (keys.length < batchSize) {
    writeStoreMeta(db, VECTOR_BACKFILL_META_KEY, String(Date.now()));
    db.prepare('DELETE FROM rag_store_meta WHERE key = ?').run(VECTOR_BACKFILL_CURSOR_KEY);
    return { done: true, processed: keys.length };
  }

  writeStoreMeta(db, VECTOR_BACKFILL_CURSOR_KEY, keys[keys.length - 1].documentKey);
  return { done: false, processed: keys.length };
}

function runBoundedVectorBackfill(db, maxDocuments = VECTOR_BACKFILL_SYNC_LIMIT, barrier = null) {
  let processed = 0;

  while (processed < maxDocuments) {
    const step = stepDocumentVectorBackfill(db, 8, barrier);
    processed += step.processed;
    if (step.done) {
      return { done: true, processed };
    }
  }

  return { done: false, processed };
}

function getStatus(db, documentKey, sourceType) {
  return rowToStatus(
    db
      .prepare('SELECT * FROM rag_indexes WHERE document_key = ? AND source_type = ?')
      .get(documentKey, sourceType),
  );
}

function getStoredIndexTitle(db, documentKey, sourceType) {
  const row = db
    .prepare('SELECT title FROM rag_indexes WHERE document_key = ? AND source_type = ?')
    .get(documentKey, sourceType);
  return cleanString(row?.title);
}

function countChunks(db, documentKey, sourceType) {
  const row = db
    .prepare('SELECT COUNT(*) AS count FROM rag_chunks WHERE document_key = ? AND source_type = ?')
    .get(documentKey, sourceType);
  return Number(row?.count) || 0;
}

function countVectorizedChunks(db, documentKey, sourceType, dimension) {
  const dim = Number(dimension);
  if (!Number.isSafeInteger(dim) || dim <= 0 || !hasVectorTable(db, dim)) {
    return 0;
  }
  const table = vectorTableName(dim);
  const row = db.prepare(`
    SELECT COUNT(*) AS count
    FROM rag_chunks c
    JOIN ${table} v ON v.rowid = c.id
    WHERE c.document_key = ? AND c.source_type = ?
  `).get(documentKey, sourceType);
  return Number(row?.count) || 0;
}

function upsertStatus(db, status) {
  db.prepare(`
    INSERT INTO rag_indexes (
      document_key,
      source_type,
      title,
      source_signature,
      embedding_model_key,
      embedding_dimension,
      total_chunk_count,
      chunk_count,
      indexed_chunk_count,
      indexed_at,
      lexical_ready_at,
      status,
      last_error,
      failed_at,
      retry_after_ms,
      cooldown_until,
      extractor_version,
      rebuild_error,
      rebuild_attempted_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (document_key, source_type) DO UPDATE SET
      title = excluded.title,
      source_signature = excluded.source_signature,
      embedding_model_key = excluded.embedding_model_key,
      embedding_dimension = excluded.embedding_dimension,
      total_chunk_count = excluded.total_chunk_count,
      chunk_count = excluded.chunk_count,
      indexed_chunk_count = excluded.indexed_chunk_count,
      indexed_at = excluded.indexed_at,
      lexical_ready_at = excluded.lexical_ready_at,
      status = excluded.status,
      last_error = excluded.last_error,
      failed_at = excluded.failed_at,
      retry_after_ms = excluded.retry_after_ms,
      cooldown_until = excluded.cooldown_until,
      extractor_version = excluded.extractor_version,
      rebuild_error = excluded.rebuild_error,
      rebuild_attempted_at = excluded.rebuild_attempted_at
  `).run(
    status.documentKey,
    status.sourceType,
    status.title,
    status.sourceSignature,
    status.embeddingModelKey,
    status.embeddingDimension,
    status.totalChunkCount,
    status.chunkCount,
    status.indexedChunkCount,
    status.indexedAt,
    status.lexicalReadyAt === null || status.lexicalReadyAt === undefined
      ? null
      : Number(status.lexicalReadyAt),
    status.status,
    status.lastError,
    status.failedAt,
    status.retryAfterMs,
    status.cooldownUntil,
    status.extractorVersion ?? null,
    status.rebuildError ?? null,
    status.rebuildAttemptedAt ?? null,
  );
}

function indexedSourceRows(db, documentKey, sourceType, dimension, modelKey, sourceSignature) {
  const sql = `
    SELECT source_type
    FROM rag_indexes
    WHERE document_key = ?
      AND status = 'ready'
      AND embedding_dimension = ?
      ${sourceType ? 'AND source_type = ?' : ''}
      ${modelKey ? 'AND embedding_model_key = ?' : ''}
      ${sourceSignature ? 'AND source_signature = ?' : ''}
    ORDER BY source_type
  `;
  const args = [documentKey, dimension, ...(sourceType ? [sourceType] : []),
    ...(modelKey ? [modelKey] : []), ...(sourceSignature ? [sourceSignature] : [])];
  return db.prepare(sql).all(...args);
}

function deleteVectorRowsByIds(db, ids) {
  if (ids.length === 0) return;

  for (const dimension of knownVectorDimensions(db)) {
    const table = vectorTableName(dimension);
    const statement = db.prepare(`DELETE FROM ${table} WHERE rowid = ?`);

    for (const id of ids) {
      statement.run(BigInt(id));
    }
  }
}

function chunkIdsForSource(db, documentKey, sourceType) {
  return db
    .prepare('SELECT id FROM rag_chunks WHERE document_key = ? AND source_type = ?')
    .all(documentKey, sourceType)
    .map((row) => Number(row.id))
    .filter((id) => Number.isSafeInteger(id) && id > 0);
}

// 暂存复用会按批读取旧分块的文本索引；按 DatabaseSync 挂在 WeakMap 下，
// 避免关闭库后的内存泄漏与跨库串读，并在单库内做有界 LRU。
const MAX_STALE_TEXT_INDEX_CACHE_ENTRIES = 16;
const staleTextIndexCache = new WeakMap();

function getDbStaleTextIndexCache(db, create = false) {
  if (!db || typeof db !== 'object') return null;
  let perDb = staleTextIndexCache.get(db);
  if (!perDb && create) {
    perDb = new Map();
    staleTextIndexCache.set(db, perDb);
  }
  return perDb ?? null;
}

function clearStaleTextIndexCache(db, documentKey, sourceType) {
  const perDb = getDbStaleTextIndexCache(db, false);
  if (!perDb) return;
  perDb.delete(documentKey + '::' + sourceType);
}

function oldChunkIdByText(db, documentKey, sourceType) {
  const cacheKey = documentKey + '::' + sourceType;
  const perDb = getDbStaleTextIndexCache(db, true);
  const cached = perDb?.get(cacheKey);

  if (cached) {
    perDb.delete(cacheKey);
    perDb.set(cacheKey, cached);
    return cached;
  }

  const map = new Map();
  const rows = db
    .prepare('SELECT id, text FROM rag_chunks WHERE document_key = ? AND source_type = ?')
    .all(documentKey, sourceType);

  for (const row of rows) {
    if (!map.has(row.text)) {
      map.set(row.text, Number(row.id));
    }
  }

  if (perDb) {
    perDb.delete(cacheKey);
    perDb.set(cacheKey, map);
    while (perDb.size > MAX_STALE_TEXT_INDEX_CACHE_ENTRIES) {
      const oldestKey = perDb.keys().next().value;
      if (oldestKey === undefined) break;
      perDb.delete(oldestKey);
    }
  }
  return map;
}

// Any overwrite invalidates the old outline mapping, even when the chunk count is unchanged.
function prepareChunkUpsert(db) {
  return db.prepare(`
    INSERT INTO rag_chunks (
      document_key,
      source_type,
      chunk_id,
      chunk_index,
      page_index,
      block_id,
      text,
      generation_id,
      section_id,
      section_path,
      start_offset,
      end_offset,
      text_version,
      content_hash
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (document_key, source_type, chunk_id) DO UPDATE SET
      ${getTableColumns(db, 'rag_chunks').has('node_id') ? 'node_id = NULL,' : ''}
      chunk_index = excluded.chunk_index,
      page_index = excluded.page_index,
      block_id = excluded.block_id,
      text = excluded.text,
      generation_id = excluded.generation_id,
      section_id = excluded.section_id,
      section_path = excluded.section_path,
      start_offset = excluded.start_offset,
      end_offset = excluded.end_offset,
      text_version = excluded.text_version,
      content_hash = excluded.content_hash
  `);
}

/**
 * Prepare dual-column `rag_chunks_fts(rowid, body, section_path)` writers with
 * graceful fallback if an older unmigrated single-column FTS table is encountered.
 *
 * @param {any} db
 */
function prepareFtsWriters(db) {
  const ftsSchema = existingFtsSchema(db);
  if (!ftsSchema.exists) {
    return null;
  }
  const deleteFts = db.prepare('DELETE FROM rag_chunks_fts WHERE rowid = ?');
  if (ftsSchema.isDualColumn) {
    const insertFts = db.prepare('INSERT INTO rag_chunks_fts(rowid, body, section_path) VALUES (?, ?, ?)');
    return {
      isDualColumn: true,
      upsert(rowId, text, sectionPath) {
        const body = normalizeBodyForFts(text, { normalizeText: normalizeTextForSearch });
        const rawSection = sectionPath || extractSectionFromMetadataHeader(text);
        const normalizedSection = normalizeSectionPathForFts(rawSection, { normalizeText: normalizeTextForSearch });
        deleteFts.run(rowId);
        insertFts.run(rowId, body, normalizedSection);
      },
    };
  }
  const insertLegacyFts = db.prepare('INSERT INTO rag_chunks_fts(rowid, text) VALUES (?, ?)');
  return {
    isDualColumn: false,
    upsert(rowId, text) {
      deleteFts.run(rowId);
      insertLegacyFts.run(rowId, normalizeTextForSearch(stripChunkMetadataHeader(text)));
    },
  };
}

/**
 * Phase 1 deterministic regex cross-reference extraction & persistence into
 * `rag_chunk_xrefs` for a single `(document_key, source_type)` scope.
 *
 * Zero LLM calls; excludes self-loops (`src_chunk_id === target_chunk_id`);
 * atomically replaces stale xrefs for that document+source with `INSERT OR IGNORE`.
 *
 * @param {any} db
 * @param {string} documentKey
 * @param {string} sourceType
 */
function rebuildDocumentChunkXrefs(db, documentKey, sourceType) {
  const docKey = cleanString(documentKey);
  const srcType = cleanString(sourceType);
  if (!docKey || !srcType || srcType === 'note') {
    return { inserted: 0 };
  }
  if (!hasChunkXrefsTable(db)) {
    return { inserted: 0 };
  }

  const chunkColumns = getTableColumns(db, 'rag_chunks');
  const selectSectionExpr = chunkColumns.has('section_path') ? 'section_path AS sectionPath' : 'NULL AS sectionPath';
  const rows = db.prepare(`
    SELECT id, chunk_index AS chunkIndex, text, ${selectSectionExpr}
    FROM rag_chunks
    WHERE document_key = ? AND source_type = ?
    ORDER BY chunk_index ASC, id ASC
  `).all(docKey, srcType);

  /** @type {Map<string, { chunkId: number; explicit: boolean }>} */
  const exactTargets = new Map();
  /** @type {Map<string, { chunkId: number; explicit: boolean }>} */
  const normalizedTargets = new Map();

  for (const row of rows) {
    const chunkRowId = Number(row.id);
    if (!Number.isSafeInteger(chunkRowId) || chunkRowId <= 0) continue;
    const defs = extractXrefDefinitions(row.text, { sectionPath: row.sectionPath });
    for (const def of defs) {
      const explicit = def.explicit === true;
      const exactKey = `${def.kind}\0${def.label}`;
      const prevExact = exactTargets.get(exactKey);
      if (!prevExact || (!prevExact.explicit && explicit)) {
        exactTargets.set(exactKey, { chunkId: chunkRowId, explicit });
      }
      const normLabel = def.label.replace(/-/g, '.');
      const normKey = `${def.kind}\0${normLabel}`;
      const prevNorm = normalizedTargets.get(normKey);
      if (!prevNorm || (!prevNorm.explicit && explicit)) {
        normalizedTargets.set(normKey, { chunkId: chunkRowId, explicit });
      }
    }
  }

  /** @type {Array<{ srcChunkId: number; targetKind: string; targetLabel: string; targetChunkId: number }>} */
  const edges = [];
  if (exactTargets.size > 0) {
    for (const row of rows) {
      const srcChunkId = Number(row.id);
      if (!Number.isSafeInteger(srcChunkId) || srcChunkId <= 0) continue;
      const mentions = extractXrefMentions(row.text);
      for (const mention of mentions) {
        const exactMatch = exactTargets.get(`${mention.kind}\0${mention.label}`);
        const target = exactMatch ?? normalizedTargets.get(`${mention.kind}\0${mention.label.replace(/-/g, '.')}`);
        if (!target || target.chunkId === srcChunkId) {
          continue;
        }
        edges.push({
          srcChunkId,
          targetKind: mention.kind,
          targetLabel: mention.label,
          targetChunkId: target.chunkId,
        });
      }
    }
  }

  db.exec('SAVEPOINT rag_chunk_xrefs_rebuild');
  try {
    db.prepare(`DELETE FROM ${XREF_TABLE_NAME} WHERE document_key = ? AND source_type = ?`).run(docKey, srcType);
    let inserted = 0;
    if (edges.length > 0) {
      const insertXref = db.prepare(`
        INSERT OR IGNORE INTO ${XREF_TABLE_NAME} (
          document_key,
          source_type,
          src_chunk_id,
          target_kind,
          target_label,
          target_chunk_id
        )
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      for (const edge of edges) {
        const res = insertXref.run(
          docKey,
          srcType,
          edge.srcChunkId,
          edge.targetKind,
          edge.targetLabel,
          edge.targetChunkId,
        );
        inserted += Number(res?.changes) || 0;
      }
    }
    db.exec('RELEASE rag_chunk_xrefs_rebuild');
    return { inserted };
  } catch (error) {
    db.exec('ROLLBACK TO rag_chunk_xrefs_rebuild');
    db.exec('RELEASE rag_chunk_xrefs_rebuild');
    throw error;
  }
}

/**
 * Kick off non-blocking background FTS rebuild when `fts_rebuild_pending === '1'`
 * without blocking startup.
 *
 * @param {any} db
 * @param {{ batchSize?: number; yieldMs?: number; onBatch?: ((step: any) => void) | null }} [options]
 */
function maybeKickoffBackgroundFtsRebuild(db, options = {}) {
  if (!db || db.isOpen === false) {
    return { scheduled: false, cancel: () => {}, promise: Promise.resolve({ done: true, batches: 0, totalProcessed: 0, cancelled: false }) };
  }
  if (readStoreMeta(db, FTS_REBUILD_PENDING_META_KEY) !== '1') {
    return { scheduled: false, cancel: () => {}, promise: Promise.resolve({ done: true, batches: 0, totalProcessed: 0, cancelled: false }) };
  }
  return scheduleBackgroundFtsRebuild(db, options);
}

function deleteDocumentSourceData(db, documentKey, sourceType, options = {}) {
  clearStaleTextIndexCache(db, documentKey, sourceType);
  deleteVectorRowsByIds(db, chunkIdsForSource(db, documentKey, sourceType));
  if (hasChunkXrefsTable(db)) {
    db.prepare(`DELETE FROM ${XREF_TABLE_NAME} WHERE document_key = ? AND source_type = ?`).run(documentKey, sourceType);
  }
  if (options?.preserveStructureMeta !== true) {
    if (hasRagNodesTable(db)) {
      if (hasRagNodesFtsTable(db)) {
        db.prepare(
          `DELETE FROM ${RAG_NODES_FTS_TABLE_NAME}
           WHERE rowid IN (
             SELECT rowid FROM ${RAG_NODES_TABLE_NAME}
             WHERE document_key = ? AND source_type = ?
           )`,
        ).run(documentKey, sourceType);
      }
      db.prepare(`DELETE FROM ${RAG_NODES_TABLE_NAME} WHERE document_key = ? AND source_type = ?`).run(documentKey, sourceType);
    }
    if (hasRagDocumentsTable(db)) {
      db.prepare(`DELETE FROM ${RAG_DOCUMENTS_TABLE_NAME} WHERE document_key = ? AND source_type = ?`).run(documentKey, sourceType);
    }
    deleteNodeSummaryCacheForDocument(db, documentKey, sourceType);
  }
  db.prepare('DELETE FROM rag_chunks WHERE document_key = ? AND source_type = ?').run(documentKey, sourceType);
  db.prepare('DELETE FROM rag_indexes WHERE document_key = ? AND source_type = ?').run(documentKey, sourceType);
}

function rowToDocumentStructureMeta(row) {
  if (!row) return null;
  return {
    documentKey: row.document_key,
    sourceType: row.source_type,
    pageCount: Number(row.page_count) || 0,
    headingCount: Number(row.heading_count) || 0,
    totalChunkCount: Number(row.total_chunk_count) || 0,
    docType: row.doc_type || 'paper',
    isLongDocument: Boolean(row.is_long_document),
    longDocOverride: row.long_doc_override === null || row.long_doc_override === undefined
      ? null
      : Boolean(row.long_doc_override),
    outlinePreferred: Boolean(row.outline_preferred),
    structureSource: row.structure_source || 'synthetic',
    structureConfidence: Number(row.structure_confidence) || 0,
    overviewStatus: row.overview_status || 'none',
    overviewJson: row.overview_json ?? null,
    overviewModelKey: row.overview_model_key ?? null,
    updatedAt: Number(row.updated_at) || 0,
  };
}

function sourceSignatureMismatch(request, sourceSignature) {
  const expected = request?.expectedSourceSignature;
  return expected != null && expected !== '' && sourceSignature !== expected;
}

function ensureDocumentStructure(db, request = {}) {
  return withTransaction(db, () => {
    ensureStructureWriteSchema(db);
    const resolved = resolveOverviewSource(db, request, { exactPhysicalKey: request?.exactPhysicalKey === true });
    if (!resolved) {
      return {
        status: 'no_chunks', documentKey: cleanString(request?.documentKey),
        sourceType: cleanString(request?.sourceType) || 'auto',
      };
    }

    const { documentKey, sourceType, sourceSignature } = resolved;
    const target = { documentKey, sourceType, sourceSignature };
    if (sourceSignatureMismatch(request, sourceSignature)) {
      return { status: 'stale', reason: 'source_signature_mismatch', ...target };
    }
    const existingNode = db.prepare(
      'SELECT 1 FROM rag_nodes WHERE document_key = ? AND source_type = ? LIMIT 1',
    ).get(documentKey, sourceType);
    if (existingNode) return { status: 'already_present', ...target };

    const inputs = readStructureBuildInputs(db, resolved);
    if (!inputs.chunks.length || !inputs.hasNonEmptyText) return { status: 'no_chunks', ...target };
    const saved = upsertDocumentStructure(db, {
      documentKey,
      sourceType,
      chunks: inputs.chunks,
      title: cleanString(request?.title) || inputs.title,
      itemType: request?.itemType,
      isbn: request?.isbn,
      publisher: request?.publisher,
      institution: request?.institution,
      reportNumber: request?.reportNumber,
      printedToc: request?.printedToc,
      tocPageRanges: request?.tocPageRanges,
      tableBboxes: request?.tableBboxes,
      docType: request?.docType,
      _fromMissingNodesRecovery: true,
    });
    return {
      status: 'written', ...target, nodeCount: saved.nodeCount, structureSource: saved.structureSource,
      structureFingerprint: computeStructureFingerprint(saved.nodes, saved.structureSource),
    };
  });
}

function parseStructureBackfillCursor(raw) {
  try {
    const { documentKey, sourceType } = JSON.parse(raw);
    if (typeof documentKey === 'string' && documentKey.trim()
      && (sourceType === 'mineru-markdown' || sourceType === 'pdf-text')) {
      return { documentKey, sourceType };
    }
  } catch {
    // Malformed or missing cursor: restart the scan. Already mapped documents are skipped.
  }
  return { documentKey: '', sourceType: '' };
}

const defaultStructureQueues = new WeakMap();

function stepDocumentStructureBackfill(db, options = {}, barrier = null) {
  const startMs = Date.now();
  const prefetchLimit = Math.max(1, normalizeNonNegativeInteger(options.prefetchLimit, 8));
  const { maxDocs = 2, maxChunks = 1500, maxDurationMs = 35, largeDocChunkThreshold = 3500 } = options;
  const deferredQueue = options.deferredQueue ?? defaultStructureQueues.get(db) ?? [];
  if (!options.deferredQueue) defaultStructureQueues.set(db, deferredQueue);
  ensureStructureWriteSchema(db);
  const cursor = parseStructureBackfillCursor(readStoreMeta(db, STRUCTURE_BACKFILL_CURSOR_KEY));
  const candidates = db.prepare(`
    SELECT i.document_key AS documentKey, i.source_type AS sourceType, i.title,
           i.source_signature AS sourceSignature, i.chunk_count AS chunkCount
    FROM rag_indexes i
    WHERE i.source_type IN ('mineru-markdown', 'pdf-text')
      AND (i.document_key > ? OR (i.document_key = ? AND i.source_type > ?))
      AND (i.status = 'ready' OR i.lexical_ready_at IS NOT NULL)
      AND EXISTS (
        SELECT 1 FROM rag_chunks c
        WHERE c.document_key = i.document_key AND c.source_type = i.source_type
      )
      AND NOT EXISTS (
        SELECT 1 FROM rag_nodes n
        WHERE n.document_key = i.document_key AND n.source_type = i.source_type
      )
    ORDER BY i.document_key ASC, i.source_type ASC
    LIMIT ?
  `).all(cursor.documentKey, cursor.documentKey, cursor.sourceType, prefetchLimit);

  const readPaperMeta = typeof options.readPaperMeta === 'function'
    ? options.readPaperMeta
    : (docKey) => require('./structureBackfill.cjs').readPaperMetadataForBackfill(
      db,
      docKey,
      options.libraryDatabasePath,
    );

  const stats = { scanned: 0, written: 0, skipped: 0, blocked: 0, deferred: 0, processedDocs: 0, processedChunks: 0 };
  function processDocument({ documentKey, sourceType, chunkCount }) {
    const target = { documentKey, sourceType };
    // Zero-PDF.js read-only SQLite lookup of item_type/isbn/publisher before entering barrier.writeDerived.
    const paperMeta = readPaperMeta(documentKey) || {};
    const write = () => ensureDocumentStructure(db, {
      ...target,
      exactPhysicalKey: true,
      ...(paperMeta.itemType ? { itemType: paperMeta.itemType } : {}),
      ...(paperMeta.isbn ? { isbn: paperMeta.isbn } : {}),
      ...(paperMeta.publisher ? { publisher: paperMeta.publisher } : {}),
      ...(paperMeta.institution ? { institution: paperMeta.institution } : {}),
      ...(paperMeta.reportNumber ? { reportNumber: paperMeta.reportNumber } : {}),
      ...(paperMeta.title ? { title: paperMeta.title } : {}),
    });
    const result = barrier ? barrier.writeDerived(db, target, write) : write();
    if (result.status === 'written') stats.written++;
    else if (result.status === 'blocked' || result.status === 'stale') stats.blocked++;
    else stats.skipped++;
    stats.processedDocs++;
    stats.processedChunks += chunkCount;
  }

  let lastProcessedCursor = cursor;
  for (const { documentKey, sourceType, chunkCount } of candidates) {
    stats.scanned++;
    lastProcessedCursor = { documentKey, sourceType };
    if (chunkCount > largeDocChunkThreshold) {
      if (!deferredQueue.some((item) => item.documentKey === documentKey && item.sourceType === sourceType)) {
        deferredQueue.push({ documentKey, sourceType, chunkCount });
      }
      stats.deferred++;
      continue;
    }
    processDocument({ documentKey, sourceType, chunkCount });
    if (stats.processedDocs >= maxDocs || stats.processedChunks >= maxChunks
      || Date.now() - startMs >= maxDurationMs) break;
  }

  const atEnd = candidates.length < prefetchLimit && stats.scanned === candidates.length;
  if (atEnd && deferredQueue.length && stats.processedDocs === 0) {
    // Leave the entry queued if the write throws, so the worker can retry it.
    processDocument(deferredQueue[0]);
    deferredQueue.shift();
  }
  if (atEnd && !deferredQueue.length) {
    db.prepare('DELETE FROM rag_store_meta WHERE key = ?').run(STRUCTURE_BACKFILL_CURSOR_KEY);
    return { ...stats, scanComplete: true, cursor: null };
  }
  writeStoreMeta(db, STRUCTURE_BACKFILL_CURSOR_KEY, JSON.stringify(lastProcessedCursor));
  return { ...stats, scanComplete: false, cursor: lastProcessedCursor };
}

function normalizeTitleForNodeMatch(title) {
  return cleanString(title).toLowerCase().replace(/\s+/g, ' ');
}

function pageSpansOverlap(aStart, aEnd, bStart, bEnd) {
  if (aStart === null || aEnd === null || bStart === null || bEnd === null) {
    return true;
  }
  return aStart <= bEnd && bStart <= aEnd;
}

function snapshotExistingStructureForReindex(db, documentKey, sourceType) {
  if (!documentKey || !sourceType || sourceType === 'note') {
    return { docMeta: null, nodeSummaries: [] };
  }
  const docMeta = hasRagDocumentsTable(db)
    ? db.prepare(
        `SELECT * FROM ${RAG_DOCUMENTS_TABLE_NAME} WHERE document_key = ? AND source_type = ?`,
      ).get(documentKey, sourceType) ?? null
    : null;
  const nodeSummaries = hasRagNodesTable(db)
    ? db.prepare(`
        SELECT
          node_id AS nodeId,
          title,
          section_path_json AS sectionPathJson,
          page_start AS pageStart,
          page_end AS pageEnd,
          summary_text AS summaryText,
          summary_status AS summaryStatus,
          summary_model_key AS summaryModelKey,
          ${getTableColumns(db, RAG_NODES_TABLE_NAME).has('summary_input_fingerprint')
            ? 'summary_input_fingerprint' : 'NULL'} AS summaryInputFingerprint
        FROM ${RAG_NODES_TABLE_NAME}
        WHERE document_key = ? AND source_type = ?
          AND (summary_text IS NOT NULL OR summary_status != 'none')
      `).all(documentKey, sourceType)
    : [];
  return { docMeta, nodeSummaries };
}

// Direct assignments need not be contiguous. Only legacy chunks without a mapping
// use the stored inclusive range. Fold children into parents in outline order.
function subtreeSummaryKeys(nodes, chunks, assignments, allowRangeFallback) {
  const entries = new Map();
  for (const node of nodes) {
    entries.set(node.nodeId, { node, children: [], chunks: new Set() });
  }
  for (const entry of entries.values()) {
    entries.get(entry.node.parentNodeId)?.children.push(entry);
  }
  const unmapped = [];
  for (const chunk of chunks) {
    const owner = assignments.get(chunk.chunkId);
    if (owner) entries.get(owner)?.chunks.add(chunk);
    else if (allowRangeFallback) unmapped.push(chunk);
  }

  const keys = new Map();
  for (const node of [...nodes].sort((a, b) => b.depth - a.depth)) {
    const entry = entries.get(node.nodeId);
    const childInputs = entry.children.map((child) => {
      for (const chunk of child.chunks) entry.chunks.add(chunk);
      return [child.node.title, child.node.role, keys.get(child.node.nodeId)];
    });
    if (unmapped.length && node.chunkStart != null && node.chunkEnd != null) {
      let low = 0;
      let high = unmapped.length;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (unmapped[mid].chunkIndex < node.chunkStart) low = mid + 1;
        else high = mid;
      }
      for (let i = low; i < unmapped.length && unmapped[i].chunkIndex <= node.chunkEnd; i++) {
        entry.chunks.add(unmapped[i]);
      }
    }
    const content = computeNodeChunkFingerprint([...entry.chunks]);
    // Recursive child keys invalidate every affected ancestor, even when its
    // overall chunk set is identical after repartitioning.
    keys.set(node.nodeId, crypto.createHash('sha256')
      .update(JSON.stringify([node.chunkCount, content, childInputs])).digest('hex'));
  }
  return keys;
}

function refreshDocumentStructure(db, request = {}) {
  return withTransaction(db, () => {
    ensureStructureWriteSchema(db);
    const resolved = resolveOverviewSource(db, request, { exactPhysicalKey: request?.exactPhysicalKey === true });
    if (!resolved?.hasNonEmptyText) {
      return {
        status: 'no_chunks', documentKey: resolved?.documentKey || cleanString(request?.documentKey),
        sourceType: resolved?.sourceType || cleanString(request?.sourceType) || 'auto',
      };
    }
    const { documentKey, sourceType } = resolved;
    const target = { documentKey, sourceType };
    if (sourceSignatureMismatch(request, resolved.sourceSignature)) {
      return { status: 'stale', reason: 'source_signature_mismatch', ...target };
    }
    const existingDoc = db.prepare(
      'SELECT * FROM rag_documents WHERE document_key = ? AND source_type = ?',
    ).get(documentKey, sourceType);
    const existingNodes = db.prepare(`
      SELECT * FROM rag_nodes WHERE document_key = ? AND source_type = ?
      ORDER BY ordinal ASC, node_id ASC
    `).all(documentKey, sourceType).map(mapOutlineNodeRow);
    const previousStructureSource = existingDoc?.structure_source || 'none';
    const previousChapterCount = existingNodes.filter((n) => n.depth === 1).length;
    const previousStructureFingerprint = existingNodes.length
      ? computeStructureFingerprint(existingNodes, existingDoc?.structure_source || 'synthetic') : '';
    if (request?.expectedStructureFingerprint && existingNodes.length
      && previousStructureFingerprint !== request.expectedStructureFingerprint) {
      return { status: 'stale', reason: 'structure_changed', ...target, structureFingerprint: previousStructureFingerprint };
    }
    if (existingDoc?.structure_source === 'pdf_outline'
      && !(Array.isArray(request?.pdfOutline) && request.pdfOutline.length > 0)) {
      return {
        status: 'preserved_native_outline', reason: 'pdf_outline_protected', ...target,
        structureSource: 'pdf_outline', structureFingerprint: previousStructureFingerprint,
        previousStructureSource, nextStructureSource: 'pdf_outline',
        previousChapterCount, nextChapterCount: previousChapterCount,
        nodeCount: existingNodes.length,
      };
    }

    const inputs = readStructureBuildInputs(db, resolved);
    const explicitNonDefaultDocType = Boolean(
      request?.docType && normalizeDocType(null, request.docType) !== 'paper',
    );
    const hasStrongItemTypeEvidence = Boolean(
      (request?.itemType && normalizeDocType(request.itemType) !== 'paper')
      || cleanString(request?.isbn)
      || cleanString(request?.reportNumber),
    );
    const effectiveRefreshDocType = request?.docType
      ? request.docType
      : (inputs.docType && inputs.docType !== 'paper' ? inputs.docType : undefined);
    const tree = buildDocumentOutlineTree({
      pdfOutline: request?.pdfOutline,
      printedToc: request?.printedToc,
      tocPageRanges: request?.tocPageRanges,
      mineruHeadings: request?.mineruHeadings,
      tableBboxes: request?.tableBboxes,
      chunks: inputs.chunks,
      pageCount: request?.pageCount,
      itemType: request?.itemType,
      isbn: request?.isbn,
      publisher: request?.publisher,
      institution: request?.institution,
      reportNumber: request?.reportNumber,
      docType: effectiveRefreshDocType,
      longDocOverride: inputs.longDocOverride,
      title: request?.title || inputs.title,
    });
    const structureFingerprint = computeStructureFingerprint(tree.nodes, tree.structureSource);
    const ready = existingNodes.filter((node) => node.summaryStatus === 'ready');
    const docTypeNeedsSelfHeal = Boolean(
      existingDoc && (
        (explicitNonDefaultDocType && existingDoc.doc_type !== tree.docType) ||
        (
          existingDoc.doc_type === 'paper' &&
          tree.docType !== 'paper' &&
          (existingDoc.overview_status === 'none' || existingDoc.overview_status === 'error' || hasStrongItemTypeEvidence)
        )
      ),
    );
    const nextChapterCount = tree.nodes.filter((n) => n.depth === 1).length;
    if (existingNodes.length && structureFingerprint === previousStructureFingerprint && !docTypeNeedsSelfHeal) {
      return {
        status: 'unchanged', ...target, structureSource: tree.structureSource, structureFingerprint,
        previousStructureSource, nextStructureSource: tree.structureSource,
        previousChapterCount, nextChapterCount: previousChapterCount,
        nodeCount: existingNodes.length, preservedSummaryCount: ready.length, invalidatedSummaryCount: 0,
      };
    }

    const hasNodeIdCol = getTableColumns(db, 'rag_chunks').has('node_id');
    const preserved = new Map();
    if (ready.length) {
      const assignments = new Map();
      if (hasNodeIdCol) {
        const rows = db.prepare(
          'SELECT chunk_id, node_id FROM rag_chunks WHERE document_key = ? AND source_type = ?',
        ).all(documentKey, sourceType);
        for (const row of rows) assignments.set(row.chunk_id, cleanString(row.node_id));
      }
      const oldKeys = subtreeSummaryKeys(existingNodes, inputs.chunks, assignments, true);
      const newKeys = subtreeSummaryKeys(tree.nodes, inputs.chunks, new Map(Object.entries(tree.chunkNodeMap)), false);
      const byInput = new Map();
      for (const node of ready) {
        if (String(node.summaryInputFingerprint || '').startsWith('merged:')) continue;
        if (node.chunkCount > 0) byInput.set(oldKeys.get(node.nodeId), node);
      }
      for (const node of tree.nodes) {
        const key = newKeys.get(node.nodeId);
        if (node.chunkCount > 0 && byInput.has(key)) {
          preserved.set(node.nodeId, byInput.get(key));
          byInput.delete(key);
        }
      }
    }
    persistStructureTree(db, {
      ...target,
      tree,
      existingDoc,
      hasNodeIdCol,
      refresh: true,
      explicitNonDefaultDocType,
      hasStrongItemTypeEvidence,
      summaryForNode: (node) => preservedNodeSummary(preserved.get(node.nodeId), { clearInputFingerprint: true }),
    });
    // Structure changed -> old unitFingerprints (bound to previous structureFingerprint) are stale.
    deleteNodeSummaryCacheForDocument(db, documentKey, sourceType);
    return {
      status: 'refreshed', ...target, previousStructureFingerprint, structureFingerprint,
      structureSource: tree.structureSource, docType: tree.docType,
      previousStructureSource, nextStructureSource: tree.structureSource,
      previousChapterCount, nextChapterCount,
      previousNodeCount: existingNodes.length, nodeCount: tree.nodes.length,
      preservedSummaryCount: preserved.size, invalidatedSummaryCount: ready.length - preserved.size,
    };
  });
}

function preservedNodeSummary(prev, options = {}) {
  return {
    summaryText: prev?.summaryText ?? null,
    summaryStatus: prev?.summaryStatus || (prev?.summaryText ? 'ready' : 'none'),
    summaryModelKey: prev?.summaryModelKey ?? null,
    summaryInputFingerprint: options.clearInputFingerprint ? null : (prev?.summaryInputFingerprint ?? null),
  };
}

function matchPreservedNodeSummary(node, preservedNodes) {
  if (!Array.isArray(preservedNodes) || preservedNodes.length === 0) {
    return preservedNodeSummary(null);
  }
  const targetTitle = normalizeTitleForNodeMatch(node.title);
  const targetPathJson = JSON.stringify(node.sectionPath ?? []);

  // Priority 1: same nodeId + matching title or overlapping page span.
  for (const prev of preservedNodes) {
    if (prev.nodeId !== node.nodeId) continue;
    const prevTitle = normalizeTitleForNodeMatch(prev.title);
    if (
      prevTitle === targetTitle ||
      pageSpansOverlap(node.pageStart, node.pageEnd, prev.pageStart ?? null, prev.pageEnd ?? null)
    ) {
      return preservedNodeSummary(prev);
    }
  }

  // Priority 2: exact section_path_json match.
  for (const prev of preservedNodes) {
    if (prev.sectionPathJson === targetPathJson) {
      return preservedNodeSummary(prev);
    }
  }

  // Priority 3: matching normalized title with overlapping page span.
  for (const prev of preservedNodes) {
    if (
      normalizeTitleForNodeMatch(prev.title) === targetTitle &&
      pageSpansOverlap(node.pageStart, node.pageEnd, prev.pageStart ?? null, prev.pageEnd ?? null)
    ) {
      return preservedNodeSummary(prev);
    }
  }

  return preservedNodeSummary(null);
}

function refreshNodeFtsRow(db, rowId, title, sectionPath, summaryText) {
  if (!hasRagNodesFtsTable(db)) return;
  const numericRowId = Number(rowId);
  if (!Number.isSafeInteger(numericRowId) || numericRowId <= 0) return;

  const normalizedTitle = tokenizeCjkBigramEdge(normalizeTextForSearch(String(title ?? '')));
  const normalizedPath = normalizeSectionPathForFts(sectionPath, { normalizeText: normalizeTextForSearch });
  const normalizedSummary = typeof summaryText === 'string' && summaryText.trim()
    ? tokenizeCjkBigramEdge(normalizeTextForSearch(summaryText))
    : '';

  db.prepare(`DELETE FROM ${RAG_NODES_FTS_TABLE_NAME} WHERE rowid = ?`).run(numericRowId);
  db.prepare(
    `INSERT INTO ${RAG_NODES_FTS_TABLE_NAME}(rowid, title, section_path, summary_text) VALUES (?, ?, ?, ?)`,
  ).run(numericRowId, normalizedTitle, normalizedPath, normalizedSummary);
}

function ensureStructureWriteSchema(db) {
  if (!hasRagDocumentsTable(db) || !hasRagNodesTable(db)
    || !getTableColumns(db, RAG_NODES_TABLE_NAME).has('summary_input_fingerprint')
    || !getTableColumns(db, 'rag_chunks').has('node_id')) {
    ensureLongDocStructureSchema(db);
  }
}

function resolvePrimarySourceTypeForStructure(db, documentKey, requestedSourceType = null) {
  const explicit = cleanString(requestedSourceType);
  if (explicit && explicit !== 'auto') {
    return normalizeSourceType(explicit);
  }
  if (hasRagDocumentsTable(db)) {
    const docRows = db.prepare(
      `SELECT source_type AS sourceType FROM ${RAG_DOCUMENTS_TABLE_NAME} WHERE document_key = ? AND source_type != 'note'`,
    ).all(documentKey);
    const chosen = selectPrimaryDocumentSourceType(docRows.map((row) => row.sourceType));
    if (chosen) return chosen;
  }
  if (hasRagNodesTable(db)) {
    const nodeRows = db.prepare(
      `SELECT DISTINCT source_type AS sourceType FROM ${RAG_NODES_TABLE_NAME} WHERE document_key = ? AND source_type != 'note'`,
    ).all(documentKey);
    const chosen = selectPrimaryDocumentSourceType(nodeRows.map((row) => row.sourceType));
    if (chosen) return chosen;
  }
  const indexRows = db.prepare(
    "SELECT source_type AS sourceType FROM rag_indexes WHERE document_key = ? AND source_type != 'note'",
  ).all(documentKey);
  const chosenIndex = selectPrimaryDocumentSourceType(indexRows.map((row) => row.sourceType));
  return chosenIndex || 'mineru-markdown';
}

/**
 * Build and persist the deterministic long-document outline tree into `rag_documents`,
 * `rag_nodes`, `rag_nodes_fts`, and `rag_chunks.node_id` using UPSERT (never INSERT OR REPLACE).
 * Preserves existing `long_doc_override`, document overview metadata, and surviving node summaries.
 */
function upsertDocumentStructure(db, request) {
  const documentKey = normalizeDocumentKey(request?.documentKey);
  const sourceType = normalizeSourceType(request?.sourceType);
  if (sourceType === 'note') {
    return null;
  }

  ensureStructureWriteSchema(db);

  const snapshot = request?._preservedStructure
    ?? snapshotExistingStructureForReindex(db, documentKey, sourceType);
  const existingDoc = snapshot.docMeta;
  const preservedSummaries = snapshot.nodeSummaries;

  const chunkColumns = getTableColumns(db, 'rag_chunks');
  const effectiveChunks = Array.isArray(request?.chunks)
    ? request.chunks
    : db.prepare(`
        SELECT
          chunk_id AS chunkId,
          chunk_index AS chunkIndex,
          page_index AS pageIndex,
          text,
          ${chunkColumns.has('section_path') ? 'section_path' : 'NULL'} AS sectionPath
        FROM rag_chunks
        WHERE document_key = ? AND source_type = ?
        ORDER BY chunk_index ASC, id ASC
      `).all(documentKey, sourceType);

  const existingOverride =
    existingDoc && existingDoc.long_doc_override !== null && existingDoc.long_doc_override !== undefined
      ? Number(existingDoc.long_doc_override)
      : null;
  const explicitNonDefaultDocType = Boolean(
    request?.docType && normalizeDocType(null, request.docType) !== 'paper',
  );
  const hasStrongItemTypeEvidence = Boolean(
    (request?.itemType && normalizeDocType(request.itemType) !== 'paper')
    || cleanString(request?.isbn)
    || cleanString(request?.reportNumber),
  );
  const effectiveDocType = request?.docType
    ? request.docType
    : (!request?.itemType && existingDoc?.doc_type && existingDoc.doc_type !== 'paper'
      ? existingDoc.doc_type
      : undefined);

  const tree = buildDocumentOutlineTree({
    pdfOutline: request?.pdfOutline,
    printedToc: request?.printedToc,
    tocPageRanges: request?.tocPageRanges,
    mineruHeadings: request?.mineruHeadings,
    tableBboxes: request?.tableBboxes,
    chunks: effectiveChunks,
    pageCount: request?.pageCount,
    itemType: request?.itemType,
    isbn: request?.isbn,
    publisher: request?.publisher,
    institution: request?.institution,
    reportNumber: request?.reportNumber,
    docType: effectiveDocType,
    longDocOverride: existingOverride,
    title: request?.title,
    maxLeafPages: request?.maxLeafPages,
    maxLeafTokens: request?.maxLeafTokens,
  });

  return persistStructureTree(db, {
    documentKey, sourceType, tree, existingDoc,
    hasNodeIdCol: chunkColumns.has('node_id'),
    fromMissingNodesRecovery: request?._fromMissingNodesRecovery === true,
    explicitNonDefaultDocType,
    hasStrongItemTypeEvidence,
    summaryForNode: (node) => matchPreservedNodeSummary(node, preservedSummaries),
  });
}

function persistStructureTree(db, {
  documentKey, sourceType, tree, existingDoc, hasNodeIdCol, summaryForNode,
  fromMissingNodesRecovery = false, refresh = false,
  explicitNonDefaultDocType = false, hasStrongItemTypeEvidence = false,
}) {
  const now = Date.now();
  const clearPlaceholder = fromMissingNodesRecovery
    ? `rag_documents.heading_count = 0 AND excluded.heading_count > 0
       AND rag_documents.overview_status = 'error' AND rag_documents.overview_json IS NULL`
    : '0';

  let nextOverviewJson = existingDoc?.overview_json ?? null;
  if (refresh && typeof nextOverviewJson === 'string' && nextOverviewJson.trim()) {
    try {
      const parsed = JSON.parse(nextOverviewJson);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const { _pendingDocumentGroups: _ignoredGroups, ...rest } = parsed;
        const hasCompleted = Boolean(
          cleanString(rest.executiveSummary)
          || (Array.isArray(rest.chapters) && rest.chapters.length > 0),
        );
        const legacyDocType = cleanString(rest._legacyNodeDocType);
        nextOverviewJson = hasCompleted
          ? JSON.stringify({ ...rest, _staleOverview: true })
          : (legacyDocType ? JSON.stringify({ _legacyNodeDocType: legacyDocType }) : null);
      }
    } catch {
      // Keep original text if unparseable.
    }
  }

  db.exec('SAVEPOINT rag_doc_structure_upsert');
  try {
    db.prepare(`
      INSERT INTO ${RAG_DOCUMENTS_TABLE_NAME} (
        document_key,
        source_type,
        page_count,
        heading_count,
        total_chunk_count,
        doc_type,
        is_long_document,
        long_doc_override,
        outline_preferred,
        structure_source,
        structure_confidence,
        overview_status,
        overview_json,
        overview_model_key,
        updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (document_key, source_type) DO UPDATE SET
        page_count = excluded.page_count,
        heading_count = excluded.heading_count,
        total_chunk_count = excluded.total_chunk_count,
        doc_type = CASE
          WHEN ? THEN excluded.doc_type
          WHEN rag_documents.doc_type = 'paper'
            AND excluded.doc_type != 'paper'
            AND (rag_documents.overview_status IN ('none', 'error') OR (? AND ?))
            THEN excluded.doc_type
          ELSE rag_documents.doc_type
        END,
        is_long_document = excluded.is_long_document,
        outline_preferred = excluded.outline_preferred,
        structure_source = excluded.structure_source,
        structure_confidence = excluded.structure_confidence,
        overview_status = CASE
          WHEN ${clearPlaceholder} THEN 'none'
          WHEN ? AND (rag_documents.overview_status IN ('ready', 'running') OR rag_documents.overview_json IS NOT NULL) THEN 'stale'
          WHEN rag_documents.overview_status != 'none' THEN rag_documents.overview_status
          ELSE excluded.overview_status
        END,
        overview_json = CASE
          WHEN ? THEN excluded.overview_json
          ELSE COALESCE(rag_documents.overview_json, excluded.overview_json)
        END,
        overview_model_key = CASE WHEN ${clearPlaceholder} THEN NULL
          ELSE COALESCE(rag_documents.overview_model_key, excluded.overview_model_key) END,
        updated_at = excluded.updated_at
    `).run(
      documentKey,
      sourceType,
      tree.pageCount,
      tree.headingCount,
      tree.totalChunkCount,
      tree.docType,
      tree.isLongDocument ? 1 : 0,
      existingDoc?.long_doc_override ?? null,
      tree.outlinePreferred ? 1 : 0,
      tree.structureSource,
      tree.structureConfidence,
      existingDoc?.overview_status || 'none',
      nextOverviewJson,
      existingDoc?.overview_model_key ?? null,
      now,
      explicitNonDefaultDocType ? 1 : 0,
      refresh ? 1 : 0,
      hasStrongItemTypeEvidence ? 1 : 0,
      refresh ? 1 : 0,
      refresh ? 1 : 0,
    );

    const newNodeIds = tree.nodes.map((node) => node.nodeId);
    if (newNodeIds.length === 0) {
      db.prepare(`DELETE FROM ${RAG_NODES_TABLE_NAME} WHERE document_key = ? AND source_type = ?`)
        .run(documentKey, sourceType);
    } else {
      db.prepare(`
        DELETE FROM ${RAG_NODES_TABLE_NAME}
        WHERE document_key = ?
          AND source_type = ?
          AND node_id NOT IN (SELECT value FROM json_each(?))
      `).run(documentKey, sourceType, JSON.stringify(newNodeIds));
    }

    const upsertNode = db.prepare(`
      INSERT INTO ${RAG_NODES_TABLE_NAME} (
        node_id,
        document_key,
        source_type,
        parent_node_id,
        depth,
        ordinal,
        title,
        section_path_json,
        role,
        page_start,
        page_end,
        chunk_start,
        chunk_end,
        chunk_count,
        token_estimate,
        summary_text,
        summary_status,
        summary_model_key,
        summary_input_fingerprint,
        updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (document_key, source_type, node_id) DO UPDATE SET
        parent_node_id = excluded.parent_node_id,
        depth = excluded.depth,
        ordinal = excluded.ordinal,
        title = excluded.title,
        section_path_json = excluded.section_path_json,
        role = excluded.role,
        page_start = excluded.page_start,
        page_end = excluded.page_end,
        chunk_start = excluded.chunk_start,
        chunk_end = excluded.chunk_end,
        chunk_count = excluded.chunk_count,
        token_estimate = excluded.token_estimate,
        summary_text = excluded.summary_text,
        summary_status = excluded.summary_status,
        summary_model_key = excluded.summary_model_key,
        summary_input_fingerprint = excluded.summary_input_fingerprint,
        updated_at = excluded.updated_at
    `);
    const selectNodeRowId = db.prepare(
      `SELECT rowid FROM ${RAG_NODES_TABLE_NAME} WHERE document_key = ? AND source_type = ? AND node_id = ?`,
    );

    for (const node of tree.nodes) {
      const preserved = summaryForNode(node);
      const sectionPathJson = JSON.stringify(node.sectionPath ?? []);
      upsertNode.run(
        node.nodeId,
        documentKey,
        sourceType,
        node.parentNodeId ?? null,
        node.depth,
        node.ordinal,
        node.title,
        sectionPathJson,
        node.role,
        node.pageStart ?? null,
        node.pageEnd ?? null,
        node.chunkStart ?? null,
        node.chunkEnd ?? null,
        node.chunkCount,
        node.tokenEstimate,
        preserved.summaryText,
        preserved.summaryStatus,
        preserved.summaryModelKey,
        preserved.summaryInputFingerprint ?? null,
        now,
      );
      const rowIdEntry = selectNodeRowId.get(documentKey, sourceType, node.nodeId);
      if (rowIdEntry) {
        refreshNodeFtsRow(db, rowIdEntry.rowid, node.title, sectionPathJson, preserved.summaryText);
      }
    }

    if (hasNodeIdCol) {
      db.prepare('UPDATE rag_chunks SET node_id = NULL WHERE document_key = ? AND source_type = ?')
        .run(documentKey, sourceType);
      const updateChunkNode = db.prepare(
        'UPDATE rag_chunks SET node_id = ? WHERE document_key = ? AND source_type = ? AND chunk_id = ?',
      );
      for (const [chunkId, nodeId] of Object.entries(tree.chunkNodeMap)) {
        updateChunkNode.run(nodeId, documentKey, sourceType, chunkId);
      }
    }

    db.exec('RELEASE rag_doc_structure_upsert');
  } catch (error) {
    db.exec('ROLLBACK TO rag_doc_structure_upsert');
    db.exec('RELEASE rag_doc_structure_upsert');
    throw error;
  }

  const savedDoc = rowToDocumentStructureMeta(
    db.prepare(`SELECT * FROM ${RAG_DOCUMENTS_TABLE_NAME} WHERE document_key = ? AND source_type = ?`)
      .get(documentKey, sourceType),
  );
  return {
    ...savedDoc,
    nodeCount: tree.nodes.length,
    nodes: tree.nodes,
    chunkNodeMap: tree.chunkNodeMap,
  };
}

/**
 * Set or clear the per-document manual long-document override (`true` -> 1, `false` -> 0,
 * `null` -> auto recompute from thresholds).
 */
function setDocumentLongDocOverride(db, request) {
  const documentKey = normalizeDocumentKey(request?.documentKey);
  const rawOverride = request?.override;
  let dbOverride;
  if (rawOverride === true || rawOverride === 1) {
    dbOverride = 1;
  } else if (rawOverride === false || rawOverride === 0) {
    dbOverride = 0;
  } else if (rawOverride === null || rawOverride === undefined) {
    dbOverride = null;
  } else {
    throw new Error(`Invalid longDocOverride value: ${String(rawOverride)}`);
  }

  if (!hasRagDocumentsTable(db)) {
    ensureLongDocStructureSchema(db);
  }

  const requestedSource = cleanString(request?.sourceType);
  /** @type {string[]} */
  let targetSources = [];
  if (requestedSource && requestedSource !== 'auto') {
    targetSources = [normalizeSourceType(requestedSource)];
  } else {
    const existingSources = db.prepare(
      `SELECT source_type AS sourceType FROM ${RAG_DOCUMENTS_TABLE_NAME} WHERE document_key = ? AND source_type != 'note'`,
    ).all(documentKey).map((row) => row.sourceType);
    if (existingSources.length > 0) {
      const primary = selectPrimaryDocumentSourceType(existingSources);
      targetSources = primary
        ? [primary, ...existingSources.filter((s) => s !== primary)]
        : existingSources;
    } else {
      targetSources = [resolvePrimarySourceTypeForStructure(db, documentKey, null)];
    }
  }

  const now = Date.now();
  db.exec('SAVEPOINT rag_set_long_doc_override');
  try {
    for (const srcType of targetSources) {
      const existing = db.prepare(
        `SELECT * FROM ${RAG_DOCUMENTS_TABLE_NAME} WHERE document_key = ? AND source_type = ?`,
      ).get(documentKey, srcType);

      let pageCount = existing ? (Number(existing.page_count) || 0) : 0;
      let totalChunkCount = existing ? (Number(existing.total_chunk_count) || 0) : 0;
      const docType = existing?.doc_type || 'paper';

      if (!existing) {
        const idxRow = getStatus(db, documentKey, srcType);
        if (idxRow) {
          totalChunkCount = idxRow.totalChunkCount || idxRow.chunkCount || 0;
        }
        const maxPageRow = db.prepare(
          'SELECT MAX(page_index) AS maxPage FROM rag_chunks WHERE document_key = ? AND source_type = ?',
        ).get(documentKey, srcType);
        if (maxPageRow && maxPageRow.maxPage !== null && maxPageRow.maxPage !== undefined) {
          pageCount = Number(maxPageRow.maxPage) + 1;
        }
      }

      const flags = evaluateLongDocumentFlags({
        pageCount,
        totalChunkCount,
        docType,
        longDocOverride: dbOverride,
      });

      db.prepare(`
        INSERT INTO ${RAG_DOCUMENTS_TABLE_NAME} (
          document_key,
          source_type,
          page_count,
          heading_count,
          total_chunk_count,
          doc_type,
          is_long_document,
          long_doc_override,
          outline_preferred,
          structure_source,
          structure_confidence,
          overview_status,
          overview_json,
          overview_model_key,
          updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (document_key, source_type) DO UPDATE SET
          is_long_document = excluded.is_long_document,
          long_doc_override = excluded.long_doc_override,
          outline_preferred = excluded.outline_preferred,
          updated_at = excluded.updated_at
      `).run(
        documentKey,
        srcType,
        pageCount,
        existing ? (Number(existing.heading_count) || 0) : 0,
        totalChunkCount,
        flags.docType,
        flags.isLongDocument ? 1 : 0,
        dbOverride,
        flags.outlinePreferred ? 1 : 0,
        existing?.structure_source || 'synthetic',
        existing ? (Number(existing.structure_confidence) || 0.5) : 0.5,
        existing?.overview_status || 'none',
        existing?.overview_json ?? null,
        existing?.overview_model_key ?? null,
        now,
      );
    }
    db.exec('RELEASE rag_set_long_doc_override');
  } catch (error) {
    db.exec('ROLLBACK TO rag_set_long_doc_override');
    db.exec('RELEASE rag_set_long_doc_override');
    throw error;
  }

  return rowToDocumentStructureMeta(
    db.prepare(`SELECT * FROM ${RAG_DOCUMENTS_TABLE_NAME} WHERE document_key = ? AND source_type = ?`)
      .get(documentKey, targetSources[0]),
  );
}

/**
 * Verify both versions in the transaction that persists the generated content.
 */
function assertOverviewVersion(db, request, documentKey, sourceType) {
  if (request?.expectedSourceSignature != null && request.expectedSourceSignature !== '') {
    const row = db.prepare(
      'SELECT source_signature FROM rag_indexes WHERE document_key = ? AND source_type = ?',
    ).get(documentKey, sourceType);
    if (sourceSignatureMismatch(request, row?.source_signature)) {
      throw Object.assign(new Error('Overview source changed'), { code: 'OVERVIEW_SOURCE_CHANGED' });
    }
  }
  if (request?.expectedStructureFingerprint) {
    const doc = db.prepare(
      'SELECT structure_source FROM rag_documents WHERE document_key = ? AND source_type = ?',
    ).get(documentKey, sourceType);
    const nodes = db.prepare(`
      SELECT node_id, parent_node_id, depth, ordinal, title, role, page_start, page_end,
             chunk_start, chunk_end, chunk_count
      FROM rag_nodes WHERE document_key = ? AND source_type = ?
    `).all(documentKey, sourceType).map(mapOutlineNodeRow);
    if (!nodes.length || computeStructureFingerprint(nodes, doc?.structure_source || 'synthetic')
      !== request.expectedStructureFingerprint) {
      throw Object.assign(new Error('Overview structure changed'), { code: 'OVERVIEW_STRUCTURE_CHANGED' });
    }
  }
}

function writeNodeSummariesInTx(db, request, items) {
  const documentKey = normalizeDocumentKey(request?.documentKey);
  ensureStructureWriteSchema(db);
  const nodeIds = items.map((item) => normalizeRequiredString(item?.nodeId, 'nodeId'));
  if (new Set(nodeIds).size !== nodeIds.length) throw new Error('Duplicate RAG nodeId in summary batch');
  let sourceType = cleanString(request?.sourceType);
  if (sourceType && sourceType !== 'auto') {
    sourceType = normalizeSourceType(sourceType);
  } else {
    const candidates = db.prepare(
      `SELECT source_type AS sourceType FROM ${RAG_NODES_TABLE_NAME} WHERE document_key = ? AND node_id = ?`,
    ).all(documentKey, nodeIds[0]).map((row) => row.sourceType);
    sourceType = selectPrimaryDocumentSourceType(candidates) || resolvePrimarySourceTypeForStructure(db, documentKey);
  }
  for (const item of items) {
    if ((item.documentKey != null && cleanString(item.documentKey) !== documentKey)
      || (item.sourceType != null && cleanString(item.sourceType) !== sourceType)) {
      throw new Error('All node summaries must share the same documentKey and sourceType');
    }
  }

  assertOverviewVersion(db, request, documentKey, sourceType);
  const select = db.prepare(`
    SELECT rowid, title, section_path_json FROM ${RAG_NODES_TABLE_NAME}
    WHERE document_key = ? AND source_type = ? AND node_id = ?
  `);
  const update = db.prepare(`
    UPDATE ${RAG_NODES_TABLE_NAME}
    SET summary_text = ?, summary_status = ?, summary_model_key = ?, summary_input_fingerprint = ?, updated_at = ?
    WHERE document_key = ? AND source_type = ? AND node_id = ?
  `);
  const now = Date.now();
  /** @type {Array<Record<string, any>>} */
  const cacheItems = [];
  for (const [index, item] of items.entries()) {
    const nodeId = nodeIds[index];
    const node = select.get(documentKey, sourceType, nodeId);
    if (!node) throw new Error(`RAG node not found for ${documentKey} (${sourceType}): ${nodeId}`);
    const summaryText = item.summaryText == null ? null : String(item.summaryText);
    const summaryStatus = cleanString(item.summaryStatus) || (summaryText?.trim() ? 'ready' : 'none');
    const summaryModelKey = cleanString(item.summaryModelKey) || null;
    const summaryInputFingerprint = cleanString(item.summaryInputFingerprint) || null;
    const result = update.run(
      summaryText, summaryStatus, summaryModelKey,
      summaryInputFingerprint, now, documentKey, sourceType, nodeId,
    );
    if (Number(result.changes) !== 1) throw new Error(`Failed to update RAG node: ${nodeId}`);
    refreshNodeFtsRow(db, node.rowid, node.title, node.section_path_json, summaryText);
    if (summaryStatus === 'ready' && summaryText?.trim() && summaryInputFingerprint && summaryModelKey) {
      cacheItems.push({
        unitFingerprint: summaryInputFingerprint,
        modelKey: summaryModelKey,
        summaryText,
        summaryJson: item.summaryJson ?? null,
        docType: cleanString(item.docType) || cleanString(request?.docType) || 'paper',
        granularity: cleanString(item.granularity) || cleanString(request?.granularity) || 'standard',
        sourceSignature: cleanString(item.sourceSignature) || cleanString(request?.expectedSourceSignature),
        nodeId,
        updatedAt: now,
      });
    }
  }
  if (cacheItems.length > 0) {
    upsertNodeSummaryCacheItemsInTx(db, { documentKey, sourceType, items: cacheItems });
  }
  return { updatedCount: items.length, nodeIds, documentKey, sourceType };
}

function saveNodeSummariesBatch(db, request) {
  if (!Array.isArray(request?.items) || !request.items.length) {
    throw new Error('RAG summary batch requires non-empty items');
  }
  return withTransaction(db, () => {
    const result = writeNodeSummariesInTx(db, request, request.items);
    if (Array.isArray(request.runEvents) && request.runEvents.length) {
      // runs.cjs imports normalization helpers from this module.
      const { appendAgentRunEventInTx } = require('./runs.cjs');
      for (const event of request.runEvents) appendAgentRunEventInTx(db, event);
    }
    return result;
  });
}

function saveNodeSummary(db, request) {
  let updated;
  db.exec('SAVEPOINT rag_save_node_summary');
  try {
    const { documentKey, sourceType, nodeIds } = writeNodeSummariesInTx(db, request, [{
      nodeId: request?.nodeId,
      summaryText: request?.summaryText,
      summaryStatus: request?.summaryStatus,
      summaryModelKey: request?.summaryModelKey,
      summaryInputFingerprint: request?.summaryInputFingerprint,
    }]);
    updated = db.prepare(
      `SELECT * FROM ${RAG_NODES_TABLE_NAME} WHERE document_key = ? AND source_type = ? AND node_id = ?`,
    ).get(documentKey, sourceType, nodeIds[0]);
    db.exec('RELEASE rag_save_node_summary');
  } catch (error) {
    db.exec('ROLLBACK TO rag_save_node_summary');
    db.exec('RELEASE rag_save_node_summary');
    throw error;
  }

  const pageStart = updated.page_start === null || updated.page_start === undefined ? null : Number(updated.page_start);
  const pageEnd = updated.page_end === null || updated.page_end === undefined ? null : Number(updated.page_end);
  return {
    nodeId: updated.node_id,
    documentKey: updated.document_key,
    sourceType: updated.source_type,
    parentNodeId: updated.parent_node_id ?? null,
    depth: Number(updated.depth) || 1,
    ordinal: Number(updated.ordinal) || 0,
    title: updated.title,
    sectionPath: parseStoredSectionPath(updated.section_path_json) ?? [],
    role: updated.role || 'body',
    pageStart,
    pageEnd,
    pageNumber: pageStart !== null ? pageStart + 1 : null,
    chunkStart: updated.chunk_start === null || updated.chunk_start === undefined ? null : Number(updated.chunk_start),
    chunkEnd: updated.chunk_end === null || updated.chunk_end === undefined ? null : Number(updated.chunk_end),
    chunkCount: Number(updated.chunk_count) || 0,
    tokenEstimate: Number(updated.token_estimate) || 0,
    hasSummary: Boolean(typeof updated.summary_text === 'string' && updated.summary_text.trim().length > 0),
    summaryStatus: updated.summary_status || 'none',
    summaryText: updated.summary_text ?? null,
    summaryModelKey: updated.summary_model_key ?? null,
    summaryInputFingerprint: updated.summary_input_fingerprint ?? null,
    updatedAt: Number(updated.updated_at) || 0,
  };
}

/**
 * Persist top-level document overview metadata into `rag_documents` via UPSERT (never INSERT OR REPLACE).
 */
function saveDocumentOverview(db, request) {
  const documentKey = normalizeDocumentKey(request?.documentKey);
  let sourceType;
  const rawOverviewJson = request?.overviewJson;
  const overviewJson = rawOverviewJson === null || rawOverviewJson === undefined
    ? null
    : (typeof rawOverviewJson === 'string' ? rawOverviewJson : JSON.stringify(rawOverviewJson));
  const overviewStatus = cleanString(request?.overviewStatus) || (overviewJson ? 'ready' : 'none');
  const overviewModelKey = cleanString(request?.overviewModelKey) || null;
  const explicitDocType = cleanString(request?.docType) ? normalizeDocType(undefined, request.docType) : null;
  const now = Date.now();

  db.exec('SAVEPOINT rag_save_doc_overview');
  try {
    ensureStructureWriteSchema(db);
    sourceType = resolvePrimarySourceTypeForStructure(db, documentKey, request?.sourceType);
    assertOverviewVersion(db, request, documentKey, sourceType);
    const existing = db.prepare(
      `SELECT * FROM ${RAG_DOCUMENTS_TABLE_NAME} WHERE document_key = ? AND source_type = ?`,
    ).get(documentKey, sourceType);

    const pageCount = existing ? (Number(existing.page_count) || 0) : 0;
    const totalChunkCount = existing ? (Number(existing.total_chunk_count) || 0) : 0;
    const resolvedDocType = explicitDocType || existing?.doc_type || 'paper';
    const override =
      existing && existing.long_doc_override !== null && existing.long_doc_override !== undefined
        ? Number(existing.long_doc_override)
        : null;
    const flags = evaluateLongDocumentFlags({
      pageCount,
      totalChunkCount,
      docType: resolvedDocType,
      longDocOverride: override,
    });

    db.prepare(`
      INSERT INTO ${RAG_DOCUMENTS_TABLE_NAME} (
        document_key,
        source_type,
        page_count,
        heading_count,
        total_chunk_count,
        doc_type,
        is_long_document,
        long_doc_override,
        outline_preferred,
        structure_source,
        structure_confidence,
        overview_status,
        overview_json,
        overview_model_key,
        updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (document_key, source_type) DO UPDATE SET
        doc_type = CASE WHEN ? IS NOT NULL THEN excluded.doc_type ELSE rag_documents.doc_type END,
        is_long_document = CASE WHEN ? IS NOT NULL THEN excluded.is_long_document ELSE rag_documents.is_long_document END,
        outline_preferred = CASE WHEN ? IS NOT NULL THEN excluded.outline_preferred ELSE rag_documents.outline_preferred END,
        overview_status = excluded.overview_status,
        overview_json = excluded.overview_json,
        overview_model_key = excluded.overview_model_key,
        updated_at = excluded.updated_at
    `).run(
      documentKey,
      sourceType,
      pageCount,
      existing ? (Number(existing.heading_count) || 0) : 0,
      totalChunkCount,
      resolvedDocType,
      flags.isLongDocument ? 1 : 0,
      override,
      flags.outlinePreferred ? 1 : 0,
      existing?.structure_source || 'synthetic',
      existing ? (Number(existing.structure_confidence) || 0.5) : 0.5,
      overviewStatus,
      overviewJson,
      overviewModelKey,
      now,
      explicitDocType,
      explicitDocType,
      explicitDocType,
    );
    db.exec('RELEASE rag_save_doc_overview');
  } catch (error) {
    db.exec('ROLLBACK TO rag_save_doc_overview');
    db.exec('RELEASE rag_save_doc_overview');
    throw error;
  }

  return rowToDocumentStructureMeta(
    db.prepare(`SELECT * FROM ${RAG_DOCUMENTS_TABLE_NAME} WHERE document_key = ? AND source_type = ?`)
      .get(documentKey, sourceType),
  );
}

/**
 * RAG-01: When `mineru-markdown` commits `ready` under non-hybrid mode (default
 * `mineru-preferred`), transactionally evict all superseded `pdf-text` rows
 * (chunks, FTS5 via delete trigger, vec0 vectors, rag_indexes, and pdf-text staging)
 * across both bare and `native-library:` aliases.
 */
function evictSupersededPdfTextOnMineruReady(db, documentKey, request) {
  if (isHybridRagSourceMode(request)) {
    db.prepare(`
      DELETE FROM rag_indexes
      WHERE document_key = ?
        AND source_type != 'mineru-markdown'
        AND status = 'failed'
        AND chunk_count = 0
    `).run(documentKey);
    return 0;
  }

  const candidates = paperIdCandidates(documentKey);
  const keys = candidates.length > 0 ? candidates : [documentKey];
  let evictedChunks = 0;
  for (const key of keys) {
    evictedChunks += countChunks(db, key, 'pdf-text');
    deleteDocumentSourceData(db, key, 'pdf-text');
    db.prepare("DELETE FROM rag_index_staging WHERE document_key = ? AND source_type = 'pdf-text'").run(key);
    db.prepare("DELETE FROM rag_index_staging_meta WHERE document_key = ? AND source_type = 'pdf-text'").run(key);
  }
  return evictedChunks;
}

function indexDocument(db, request) {
  const documentKey = normalizeDocumentKey(request?.documentKey);
  const sourceType = normalizeSourceType(request?.sourceType);
  const title = cleanString(request?.title);
  const sourceSignature = normalizeRequiredString(request?.sourceSignature, 'sourceSignature');
  const embeddingModelKey = normalizeRequiredString(request?.embeddingModelKey, 'embeddingModelKey');
  const chunks = Array.isArray(request?.chunks) ? request.chunks : [];
  const totalChunkCount = normalizeNonNegativeInteger(request?.totalChunkCount, chunks.length);
  const extractorVersion = normalizeBoundedString(request?.extractorVersion, 'extractorVersion') || null;
  const dimension = chunks.length > 0 ? validateEmbedding(chunks[0]?.embedding) : 0;

  if (dimension > 0) {
    for (const chunk of chunks) {
      validateEmbedding(chunk?.embedding, dimension);
    }
  }

  return withTransaction(db, () => {
    const now = Date.now();
    const existing = getStatus(db, documentKey, sourceType);
    // Preserve partially indexed chunks/FTS/vectors across retries after `failed`
    // or Phase 1 lexical chunks when sourceSignature, embeddingModelKey, and dimension still match.
    const shouldReset =
      !existing ||
      existing.sourceSignature !== sourceSignature ||
      existing.embeddingModelKey !== embeddingModelKey ||
      (dimension === 0
        ? existing.embeddingDimension !== 0
        : (existing.embeddingDimension > 0 && existing.embeddingDimension !== dimension));

    if (shouldReset) {
      deleteDocumentSourceData(db, documentKey, sourceType, { preserveStructureMeta: sourceType !== 'note' });
    }

    if (dimension === 0) {
      const nextStatus = totalChunkCount === 0 ? 'ready' : 'pending';
      upsertStatus(db, {
        documentKey,
        sourceType,
        title,
        sourceSignature,
        embeddingModelKey,
        embeddingDimension: 0,
        totalChunkCount,
        chunkCount: 0,
        indexedChunkCount: 0,
        indexedAt: now,
        lexicalReadyAt: nextStatus === 'ready' ? now : null,
        status: nextStatus,
        lastError: null,
        failedAt: null,
        retryAfterMs: null,
        cooldownUntil: null,
        extractorVersion,
        rebuildError: null,
        rebuildAttemptedAt: null,
      });
      rebuildDocumentVectors(db, documentKey);
      return;
    }

    const vectorTable = ensureVectorTable(db, dimension, { quantization: request?.quantization });
    const vectorQuantization = getVectorTableSchemaInfo(db, dimension).quantization;
    const selectChunk = db.prepare(
      'SELECT id FROM rag_chunks WHERE document_key = ? AND source_type = ? AND chunk_id = ?',
    );
    const upsertChunk = prepareChunkUpsert(db);
    const ftsWriter = prepareFtsWriters(db);
    const insertVector = vectorQuantization === 'int8'
      ? db.prepare(`
          INSERT INTO ${vectorTable} (rowid, document_key, source_type, embedding)
          VALUES (?, ?, ?, vec_int8(?))
        `)
      : db.prepare(`
          INSERT INTO ${vectorTable} (rowid, document_key, source_type, embedding)
          VALUES (?, ?, ?, ?)
        `);

    for (const rawChunk of chunks) {
      const chunk = normalizeChunk(rawChunk, dimension, {
        generationId: request?.generationId,
        embeddingModelKey,
      });
      const existingChunk = selectChunk.get(documentKey, sourceType, chunk.chunkId);
      if (existingChunk) {
        deleteVectorRowsByIds(db, [Number(existingChunk.id)]);
      }

      upsertChunk.run(
        documentKey,
        sourceType,
        chunk.chunkId,
        chunk.chunkIndex,
        chunk.pageIndex,
        chunk.blockId,
        chunk.text,
        chunk.generationId,
        chunk.sectionId,
        chunk.sectionPath,
        chunk.startOffset,
        chunk.endOffset,
        chunk.textVersion,
        chunk.contentHash,
      );
      const chunkRowId = Number(selectChunk.get(documentKey, sourceType, chunk.chunkId).id);

      if (ftsWriter) {
        ftsWriter.upsert(chunkRowId, chunk.text, chunk.sectionPath);
      }

      const f32 = toFloat32Array(chunk.embedding);
      insertVector.run(
        BigInt(chunkRowId),
        documentKey,
        sourceType,
        vectorQuantization === 'int8' ? quantizeFloat32ToInt8(f32) : f32,
      );
    }

    const chunkCount = countChunks(db, documentKey, sourceType);
    const indexedChunkCount = countVectorizedChunks(db, documentKey, sourceType, dimension);
    const nextStatus = indexedChunkCount >= totalChunkCount && chunkCount >= totalChunkCount
      ? 'ready'
      : 'pending';
    const lexicalReadyAt = shouldReset
      ? (nextStatus === 'ready' ? now : null)
      : (existing?.lexicalReadyAt ?? (nextStatus === 'ready' ? now : null));

    upsertStatus(db, {
      documentKey,
      sourceType,
      title,
      sourceSignature,
      embeddingModelKey,
      embeddingDimension: dimension,
      totalChunkCount,
      chunkCount,
      indexedChunkCount,
      indexedAt: now,
      lexicalReadyAt,
      status: nextStatus,
      lastError: null,
      failedAt: null,
      retryAfterMs: null,
      cooldownUntil: null,
      extractorVersion,
      rebuildError: null,
      rebuildAttemptedAt: null,
    });

    if (nextStatus === 'ready' && sourceType === 'mineru-markdown') {
      evictSupersededPdfTextOnMineruReady(db, documentKey, request);
    }

    if (nextStatus === 'ready' || request?.deferDocumentVectorRebuild !== true) {
      rebuildDocumentChunkXrefs(db, documentKey, sourceType);
      if (sourceType !== 'note') {
        upsertDocumentStructure(db, {
          documentKey,
          sourceType,
          pdfOutline: request?.pdfOutline,
          printedToc: request?.printedToc,
          tocPageRanges: request?.tocPageRanges,
          mineruHeadings: request?.mineruHeadings,
          tableBboxes: request?.tableBboxes,
          pageCount: request?.pageCount,
          itemType: request?.itemType,
          isbn: request?.isbn,
          publisher: request?.publisher,
          institution: request?.institution,
          reportNumber: request?.reportNumber,
          docType: request?.docType,
          title,
        });
      }
    }

    // 分批写入期间（pending）或调用方明确交由 finalizeDocumentIndex 收敛时跳过重复重建，
    // 避免每批次都全量删建 rag_document_vectors。
    if (nextStatus === 'ready' && request?.deferDocumentVectorRebuild !== true) {
      rebuildDocumentVectors(db, documentKey);
    }
  });
}

/**
 * Phase 1 two-phase progressive indexing:
 * - Persists lexical chunks (with deterministic `content_hash`) and FTS5 rows immediately without
 *   requiring remote embedding vectors.
 * - Reuses existing vectors in `rag_vec_<dim>` whenever `content_hash` matches an already-embedded
 *   chunk for the same `(documentKey, sourceType, embeddingModelKey, embeddingDimension)`.
 * - Marks `rag_indexes.lexical_ready_at = now` so FTS / exact retrieval and `getChunkContext` work
 *   immediately while keeping `status = 'pending'` until all vectors exist (or `'ready'` if 100% reused).
 */
function indexDocumentLexical(db, request, options = null) {
  const documentKey = normalizeDocumentKey(request?.documentKey);
  const sourceType = normalizeSourceType(request?.sourceType);
  const title = cleanString(request?.title);
  const sourceSignature = normalizeRequiredString(request?.sourceSignature, 'sourceSignature');
  const rawModelKey = cleanString(request?.embeddingModelKey);
  const requestedDimension = request?.embeddingDimension !== undefined && request?.embeddingDimension !== null && Number(request.embeddingDimension) > 0
    ? normalizeVectorDimension(request.embeddingDimension)
    : 0;
  const isLexicalOnlyRequest = rawModelKey === LEXICAL_ONLY_MODEL_KEY;
  if (isLexicalOnlyRequest && requestedDimension !== 0) {
    throw new Error('RAG lexical-only index requires embeddingDimension === 0');
  }
  const embeddingModelKey = isLexicalOnlyRequest
    ? LEXICAL_ONLY_MODEL_KEY
    : normalizeRequiredString(request?.embeddingModelKey, 'embeddingModelKey');
  const isLexicalOnly = embeddingModelKey === LEXICAL_ONLY_MODEL_KEY && requestedDimension === 0;
  const fencingCheck = resolveFencingCheck(request, options);
  const rawChunks = Array.isArray(request?.chunks) ? request.chunks : [];
  const totalChunkCount = normalizeNonNegativeInteger(request?.totalChunkCount, rawChunks.length);
  const extractorVersion = normalizeBoundedString(request?.extractorVersion, 'extractorVersion') || null;
  const batchSize = Math.max(
    1,
    normalizeNonNegativeInteger(options?.lexicalBatchSize ?? request?.lexicalBatchSize, LEXICAL_INDEX_BATCH_SIZE)
      || LEXICAL_INDEX_BATCH_SIZE,
  );
  const normalizedChunks = rawChunks.map((rawChunk) =>
    normalizeLexicalChunk(rawChunk, embeddingModelKey, { generationId: request?.generationId }),
  );

  const prepareLexicalState = () => {
    const now = Date.now();
    const existing = getStatus(db, documentKey, sourceType);
    const existingDim = Number(existing?.embeddingDimension) || 0;
    const canReuseFromExisting = Boolean(
      !isLexicalOnly &&
      existing &&
      existing.embeddingModelKey === embeddingModelKey &&
      existingDim > 0 &&
      (requestedDimension === 0 || existingDim === requestedDimension) &&
      hasVectorTable(db, existingDim),
    );
    const reuseDimension = canReuseFromExisting ? existingDim : 0;

    /** @type {Map<string, Float32Array>} */
    const reusableVectorByHash = new Map();
    /** @type {Map<string, { rowId: number; hash: string }>} */
    const existingVectorizedByChunkId = new Map();

    if (canReuseFromExisting && reuseDimension > 0) {
      const reuseTable = vectorTableName(reuseDimension);
      const chunkColumns = getTableColumns(db, 'rag_chunks');
      const selectHashExpr = chunkColumns.has('content_hash') ? 'c.content_hash' : 'NULL';
      const existingVecRows = db.prepare(`
        SELECT
          c.id AS rowId,
          c.chunk_id AS chunkId,
          ${selectHashExpr} AS contentHash,
          c.text AS text,
          v.embedding AS embedding
        FROM rag_chunks c
        JOIN ${reuseTable} v ON v.rowid = c.id
        WHERE c.document_key = ? AND c.source_type = ?
      `).all(documentKey, sourceType);

      for (const row of existingVecRows) {
        const hash = cleanString(row.contentHash) || computeChunkContentHash(row.text, embeddingModelKey);
        const decoded = decodeEmbeddingValue(row.embedding, reuseDimension);
        if (!decoded) continue;
        if (!reusableVectorByHash.has(hash)) {
          reusableVectorByHash.set(hash, decoded);
        }
        existingVectorizedByChunkId.set(row.chunkId, {
          rowId: Number(row.rowId),
          hash,
        });
      }
    }

    const sameSnapshot = Boolean(
      existing &&
      existing.sourceSignature === sourceSignature &&
      existing.embeddingModelKey === embeddingModelKey &&
      (requestedDimension === 0 || existingDim === 0 || existingDim === requestedDimension),
    );
    const resolvedTitle = title || (sameSnapshot ? getStoredIndexTitle(db, documentKey, sourceType) : '');
    const resolvedExtractorVersion = extractorVersion ?? (sameSnapshot ? existing?.extractorVersion ?? null : null);

    if (!sameSnapshot) {
      deleteDocumentSourceData(db, documentKey, sourceType, { preserveStructureMeta: sourceType !== 'note' });
      existingVectorizedByChunkId.clear();
    } else if (normalizedChunks.length >= totalChunkCount) {
      const incomingIds = new Set(normalizedChunks.map((chunk) => chunk.chunkId));
      const staleRowIds = db
        .prepare('SELECT id, chunk_id FROM rag_chunks WHERE document_key = ? AND source_type = ?')
        .all(documentKey, sourceType)
        .filter((row) => !incomingIds.has(row.chunk_id))
        .map((row) => Number(row.id))
        .filter((id) => Number.isSafeInteger(id) && id > 0);
      if (staleRowIds.length > 0) {
        deleteVectorRowsByIds(db, staleRowIds);
        const deleteChunk = db.prepare('DELETE FROM rag_chunks WHERE id = ?');
        for (const rowId of staleRowIds) {
          deleteChunk.run(BigInt(rowId));
        }
      }
    }

    let reuseVectorTable = null;
    let reuseVectorQuantization = 'float32';
    if (reuseDimension > 0 && reusableVectorByHash.size > 0) {
      reuseVectorTable = ensureVectorTable(db, reuseDimension, { quantization: request?.quantization });
      reuseVectorQuantization = getVectorTableSchemaInfo(db, reuseDimension).quantization;
    }

    return {
      now,
      reuseDimension,
      reusableVectorByHash,
      existingVectorizedByChunkId,
      resolvedTitle,
      resolvedExtractorVersion,
      reuseVectorTable,
      reuseVectorQuantization,
      /** @type {string[]} */
      reusedChunkIds: [],
      /** @type {string[]} */
      pendingChunkIds: [],
    };
  };

  const upsertLexicalChunkBatch = (batch, state) => {
    const selectChunk = db.prepare(
      'SELECT id FROM rag_chunks WHERE document_key = ? AND source_type = ? AND chunk_id = ?',
    );
    const upsertChunk = prepareChunkUpsert(db);
    const ftsWriter = prepareFtsWriters(db);

    let insertReusedVector = null;
    if (state.reuseVectorTable && state.reusableVectorByHash.size > 0) {
      insertReusedVector = state.reuseVectorQuantization === 'int8'
        ? db.prepare(`
            INSERT INTO ${state.reuseVectorTable} (rowid, document_key, source_type, embedding)
            VALUES (?, ?, ?, vec_int8(?))
          `)
        : db.prepare(`
            INSERT INTO ${state.reuseVectorTable} (rowid, document_key, source_type, embedding)
            VALUES (?, ?, ?, ?)
          `);
    }

    for (const chunk of batch) {
      upsertChunk.run(
        documentKey,
        sourceType,
        chunk.chunkId,
        chunk.chunkIndex,
        chunk.pageIndex,
        chunk.blockId,
        chunk.text,
        chunk.generationId,
        chunk.sectionId,
        chunk.sectionPath,
        chunk.startOffset,
        chunk.endOffset,
        chunk.textVersion,
        chunk.contentHash,
      );
      const chunkRowId = Number(selectChunk.get(documentKey, sourceType, chunk.chunkId).id);

      if (ftsWriter) {
        ftsWriter.upsert(chunkRowId, chunk.text, chunk.sectionPath);
      }

      const existingVecEntry = state.existingVectorizedByChunkId.get(chunk.chunkId);
      if (existingVecEntry && existingVecEntry.rowId === chunkRowId && existingVecEntry.hash === chunk.contentHash) {
        state.reusedChunkIds.push(chunk.chunkId);
        continue;
      }

      const reusableVector = state.reuseDimension > 0 ? state.reusableVectorByHash.get(chunk.contentHash) : null;
      if (reusableVector && insertReusedVector) {
        deleteVectorRowsByIds(db, [chunkRowId]);
        insertReusedVector.run(
          BigInt(chunkRowId),
          documentKey,
          sourceType,
          state.reuseVectorQuantization === 'int8' ? quantizeFloat32ToInt8(reusableVector) : reusableVector,
        );
        state.reusedChunkIds.push(chunk.chunkId);
      } else {
        if (existingVecEntry) {
          deleteVectorRowsByIds(db, [chunkRowId]);
        }
        state.pendingChunkIds.push(chunk.chunkId);
      }
    }
  };

  const finalizeLexicalState = (state) => {
    const finalizedAt = Date.now();
    const chunkCount = countChunks(db, documentKey, sourceType);
    const vectorizedCount = !isLexicalOnly && state.reuseDimension > 0
      ? countVectorizedChunks(db, documentKey, sourceType, state.reuseDimension)
      : 0;
    const activeDimension = vectorizedCount > 0 ? state.reuseDimension : 0;
    const nextStatus = isLexicalOnly
      ? 'pending'
      : (totalChunkCount === 0 || (vectorizedCount >= totalChunkCount && chunkCount >= totalChunkCount)
        ? 'ready'
        : 'pending');
    const reportedStatus = isLexicalOnly && chunkCount >= totalChunkCount
      ? 'lexical-only'
      : nextStatus;

    upsertStatus(db, {
      documentKey,
      sourceType,
      title: state.resolvedTitle,
      sourceSignature,
      embeddingModelKey,
      embeddingDimension: activeDimension,
      totalChunkCount,
      chunkCount,
      indexedChunkCount: vectorizedCount,
      indexedAt: finalizedAt,
      lexicalReadyAt: finalizedAt,
      status: nextStatus,
      lastError: null,
      failedAt: null,
      retryAfterMs: null,
      cooldownUntil: null,
      extractorVersion: state.resolvedExtractorVersion,
      rebuildError: null,
      rebuildAttemptedAt: null,
    });

    if (nextStatus === 'ready' && sourceType === 'mineru-markdown') {
      evictSupersededPdfTextOnMineruReady(db, documentKey, request);
    }

    rebuildDocumentChunkXrefs(db, documentKey, sourceType);
    if (sourceType !== 'note') {
      upsertDocumentStructure(db, {
        documentKey,
        sourceType,
        pdfOutline: request?.pdfOutline,
        printedToc: request?.printedToc,
        tocPageRanges: request?.tocPageRanges,
        mineruHeadings: request?.mineruHeadings,
        tableBboxes: request?.tableBboxes,
        pageCount: request?.pageCount,
        itemType: request?.itemType,
        isbn: request?.isbn,
        publisher: request?.publisher,
        institution: request?.institution,
        reportNumber: request?.reportNumber,
        docType: request?.docType,
        title: state.resolvedTitle,
      });
    }

    if (nextStatus === 'ready' && request?.deferDocumentVectorRebuild !== true) {
      rebuildDocumentVectors(db, documentKey);
    }

    return {
      status: reportedStatus,
      lexicalReadyAt: finalizedAt,
      totalChunkCount,
      indexedChunkCount: vectorizedCount,
      reusedChunkIds: state.reusedChunkIds,
      pendingChunkIds: state.pendingChunkIds,
    };
  };

  if (normalizedChunks.length <= batchSize) {
    return withTransaction(db, () => {
      if (fencingCheck) {
        fencingCheck();
      }
      const state = prepareLexicalState();
      upsertLexicalChunkBatch(normalizedChunks, state);
      return finalizeLexicalState(state);
    });
  }

  // 大文档（>500 chunks）：拆分为准备事务 + 每批 500 chunks 独立事务 + 原子收口事务，
  // 避免 4,000 chunks 单事务长锁写通道 4s；写入完成前保持 lexicalReadyAt = null / status = 'pending'，
  // 中途异常绝不遗留错误的 lexical_ready / ready 状态。
  const state = withTransaction(db, () => {
    if (fencingCheck) {
      fencingCheck();
    }
    const prepared = prepareLexicalState();
    upsertStatus(db, {
      documentKey,
      sourceType,
      title: prepared.resolvedTitle,
      sourceSignature,
      embeddingModelKey,
      embeddingDimension: prepared.reuseDimension,
      totalChunkCount,
      chunkCount: 0,
      indexedChunkCount: 0,
      indexedAt: prepared.now,
      lexicalReadyAt: null,
      status: 'pending',
      lastError: null,
      failedAt: null,
      retryAfterMs: null,
      cooldownUntil: null,
      extractorVersion: prepared.resolvedExtractorVersion,
      rebuildError: null,
      rebuildAttemptedAt: null,
    });
    return prepared;
  });

  for (let offset = 0, batchIndex = 0; offset < normalizedChunks.length; offset += batchSize, batchIndex += 1) {
    const batch = normalizedChunks.slice(offset, offset + batchSize);
    withTransaction(db, () => {
      if (fencingCheck) {
        fencingCheck();
      }
      upsertLexicalChunkBatch(batch, state);
    });
    if (typeof options?.onLexicalBatchCommitted === 'function') {
      options.onLexicalBatchCommitted({
        batchIndex,
        batchSize: batch.length,
        writtenCount: Math.min(offset + batch.length, normalizedChunks.length),
        totalCount: normalizedChunks.length,
      });
    }
  }

  return withTransaction(db, () => {
    if (fencingCheck) {
      fencingCheck();
    }
    return finalizeLexicalState(state);
  });
}

/**
 * Phase 2 two-phase progressive indexing:
 * - Attaches a batch of `float32` vectors to existing lexical chunks in `rag_chunks` + `rag_vec_<dim>`.
 * - Preserves `lexical_ready_at`, `content_hash`, chunk text, and FTS5 rows untouched.
 * - Updates `indexed_chunk_count` and `embedding_dimension`, flipping `status = 'ready'` once all
 *   chunks have vectors (with optional `deferDocumentVectorRebuild` for batch loops).
 */
function attachChunkVectors(db, request, options = null) {
  const documentKey = normalizeDocumentKey(request?.documentKey);
  const sourceType = normalizeSourceType(request?.sourceType);
  const requestedSignature = cleanString(request?.sourceSignature) || null;
  const requestedModelKey = cleanString(request?.embeddingModelKey) || null;
  const fencingCheck = resolveFencingCheck(request, options);
  const rawChunks = Array.isArray(request?.chunks)
    ? request.chunks
    : (Array.isArray(request?.vectors) ? request.vectors : []);

  return withTransaction(db, () => {
    if (fencingCheck) {
      fencingCheck();
    }
    const existing = getStatus(db, documentKey, sourceType);
    if (!existing) {
      throw new Error(`RAG lexical index not found for ${documentKey} (${sourceType})`);
    }
    if (requestedSignature && existing.sourceSignature !== requestedSignature) {
      throw new Error('RAG attachChunkVectors sourceSignature mismatch');
    }
    if (requestedModelKey && existing.embeddingModelKey !== requestedModelKey) {
      throw new Error('RAG attachChunkVectors embeddingModelKey mismatch');
    }

    if (rawChunks.length === 0) {
      return {
        ...existing,
        attachedChunkIds: [],
        missingChunkIds: [],
      };
    }

    const dimension = validateEmbedding(rawChunks[0]?.embedding);
    if (existing.embeddingDimension > 0 && existing.embeddingDimension !== dimension) {
      throw new Error(
        `RAG chunk embedding dimension mismatch: expected ${existing.embeddingDimension}, got ${dimension}`,
      );
    }
    for (const chunk of rawChunks) {
      validateEmbedding(chunk?.embedding, dimension);
    }

    const vectorTable = ensureVectorTable(db, dimension, { quantization: request?.quantization });
    const vectorQuantization = getVectorTableSchemaInfo(db, dimension).quantization;
    const chunkColumns = getTableColumns(db, 'rag_chunks');
    const selectChunk = chunkColumns.has('content_hash')
      ? db.prepare(
          'SELECT id, content_hash AS contentHash FROM rag_chunks WHERE document_key = ? AND source_type = ? AND chunk_id = ?',
        )
      : db.prepare(
          'SELECT id, NULL AS contentHash FROM rag_chunks WHERE document_key = ? AND source_type = ? AND chunk_id = ?',
        );
    const insertVector = vectorQuantization === 'int8'
      ? db.prepare(`
          INSERT INTO ${vectorTable} (rowid, document_key, source_type, embedding)
          VALUES (?, ?, ?, vec_int8(?))
        `)
      : db.prepare(`
          INSERT INTO ${vectorTable} (rowid, document_key, source_type, embedding)
          VALUES (?, ?, ?, ?)
        `);

    /** @type {string[]} */
    const attachedChunkIds = [];
    /** @type {string[]} */
    const missingChunkIds = [];

    for (const item of rawChunks) {
      const chunkId = normalizeRequiredString(item?.chunkId, 'chunkId');
      const existingChunk = selectChunk.get(documentKey, sourceType, chunkId);
      if (!existingChunk) {
        missingChunkIds.push(chunkId);
        continue;
      }

      const expectedHash = cleanString(item?.contentHash);
      if (expectedHash && cleanString(existingChunk.contentHash) && expectedHash !== cleanString(existingChunk.contentHash)) {
        missingChunkIds.push(chunkId);
        continue;
      }

      const chunkRowId = Number(existingChunk.id);
      deleteVectorRowsByIds(db, [chunkRowId]);
      const f32 = toFloat32Array(item.embedding);
      insertVector.run(
        BigInt(chunkRowId),
        documentKey,
        sourceType,
        vectorQuantization === 'int8' ? quantizeFloat32ToInt8(f32) : f32,
      );
      attachedChunkIds.push(chunkId);
    }

    const now = Date.now();
    const chunkCount = countChunks(db, documentKey, sourceType);
    const totalChunkCount = normalizeNonNegativeInteger(
      request?.totalChunkCount,
      existing.totalChunkCount || chunkCount,
    );
    const indexedChunkCount = countVectorizedChunks(db, documentKey, sourceType, dimension);
    const nextStatus = totalChunkCount === 0 || (indexedChunkCount >= totalChunkCount && chunkCount >= totalChunkCount)
      ? 'ready'
      : 'pending';
    const lexicalReadyAt = existing.lexicalReadyAt ?? (nextStatus === 'ready' ? now : null);
    const storedTitle = cleanString(request?.title) || getStoredIndexTitle(db, documentKey, sourceType);
    const extractorVersion = normalizeBoundedString(request?.extractorVersion, 'extractorVersion')
      || existing.extractorVersion
      || null;

    upsertStatus(db, {
      documentKey,
      sourceType,
      title: storedTitle,
      sourceSignature: existing.sourceSignature,
      embeddingModelKey: existing.embeddingModelKey,
      embeddingDimension: dimension,
      totalChunkCount,
      chunkCount,
      indexedChunkCount,
      indexedAt: now,
      lexicalReadyAt,
      status: nextStatus,
      lastError: null,
      failedAt: null,
      retryAfterMs: null,
      cooldownUntil: null,
      extractorVersion,
      rebuildError: null,
      rebuildAttemptedAt: null,
    });

    if (nextStatus === 'ready' && sourceType === 'mineru-markdown') {
      evictSupersededPdfTextOnMineruReady(db, documentKey, request);
    }

    if (nextStatus === 'ready' && request?.deferDocumentVectorRebuild !== true) {
      rebuildDocumentVectors(db, documentKey);
    }

    return {
      ...getStatus(db, documentKey, sourceType),
      attachedChunkIds,
      missingChunkIds,
    };
  });
}

function reportFailure(db, request) {
  const documentKey = normalizeDocumentKey(request?.documentKey);
  const sourceType = normalizeSourceType(request?.sourceType);
  const title = cleanString(request?.title);
  const sourceSignature = normalizeRequiredString(request?.sourceSignature, 'sourceSignature');
  const embeddingModelKey = normalizeRequiredString(request?.embeddingModelKey, 'embeddingModelKey');
  const retryAfterMs = normalizeNullableInteger(request?.retryAfterMs);
  const failedAt = Date.now();

  return withTransaction(db, () => {
    const existing = getStatus(db, documentKey, sourceType);
    const sameSourceConfig = Boolean(
      existing &&
      existing.sourceSignature === sourceSignature &&
      existing.embeddingModelKey === embeddingModelKey,
    );
    const canPreserveVectorProgress = Boolean(
      sameSourceConfig &&
      Number(existing.embeddingDimension) > 0 &&
      Number(existing.indexedChunkCount) > 0,
    );
    const canPreserveLexical = Boolean(
      sameSourceConfig &&
      existing.lexicalReadyAt !== null,
    );
    const preservedChunkCount = (canPreserveVectorProgress || canPreserveLexical)
      ? countChunks(db, documentKey, sourceType)
      : 0;
    const preservedDimension = canPreserveVectorProgress && preservedChunkCount > 0
      ? Number(existing.embeddingDimension) || 0
      : 0;
    const preservedIndexedChunkCount = preservedDimension > 0
      ? countVectorizedChunks(db, documentKey, sourceType, preservedDimension)
      : 0;
    const preservedIndexedAt = (canPreserveVectorProgress || canPreserveLexical) && preservedChunkCount > 0
      ? Number(existing.indexedAt) || 0
      : 0;
    const preservedLexicalReadyAt = canPreserveLexical && preservedChunkCount > 0
      ? existing.lexicalReadyAt
      : null;
    const totalChunkCount = normalizeNonNegativeInteger(
      request?.totalChunkCount,
      sameSourceConfig ? existing.totalChunkCount : preservedChunkCount,
    );
    const extractorVersion = normalizeBoundedString(request?.extractorVersion, 'extractorVersion')
      || (sameSourceConfig ? existing.extractorVersion : null)
      || null;

    upsertStatus(db, {
      documentKey,
      sourceType,
      title: title || (sameSourceConfig ? getStoredIndexTitle(db, documentKey, sourceType) : ''),
      sourceSignature,
      embeddingModelKey,
      embeddingDimension: preservedDimension,
      totalChunkCount,
      chunkCount: preservedChunkCount,
      indexedChunkCount: preservedIndexedChunkCount,
      indexedAt: preservedIndexedAt,
      lexicalReadyAt: preservedLexicalReadyAt,
      status: 'failed',
      lastError: cleanString(request?.errorMessage) || 'RAG index failed',
      failedAt,
      retryAfterMs,
      cooldownUntil: retryAfterMs && retryAfterMs > 0 ? failedAt + retryAfterMs : null,
      extractorVersion,
      rebuildError: sameSourceConfig ? (existing.rebuildError ?? null) : null,
      rebuildAttemptedAt: sameSourceConfig ? (existing.rebuildAttemptedAt ?? null) : null,
    });
    rebuildDocumentVectors(db, documentKey);
  });
}

function getDocumentIndexStatus(db, request) {
  const documentKey = normalizeDocumentKey(request?.documentKey);
  const sourceType = normalizeSourceType(request?.sourceType);
  return getStatus(db, documentKey, sourceType);
}

// 续跑索引时用于按 chunkId 差集计算真实缺口：位置计数（indexed_chunk_count）
// 在历史上的中断/缺陷状态下可能与实际入库的 chunk 行错位，只按位置切片
// 会反复重发已存在的 chunk，缺失的低位 chunk 永远补不上，状态停在 pending。
// 两阶段模式下只返回已真正附着向量的 chunkId，避免 Phase 1 词法块被误判为已嵌入。
function listIndexedChunkIds(db, request) {
  const documentKey = normalizeDocumentKey(request?.documentKey);
  const sourceType = normalizeSourceType(request?.sourceType);
  const status = getStatus(db, documentKey, sourceType);

  if (status) {
    if (status.embeddingDimension > 0 && hasVectorTable(db, status.embeddingDimension)) {
      const table = vectorTableName(status.embeddingDimension);
      return db
        .prepare(`
          SELECT c.chunk_id
          FROM rag_chunks c
          JOIN ${table} v ON v.rowid = c.id
          WHERE c.document_key = ? AND c.source_type = ?
        `)
        .all(documentKey, sourceType)
        .map((row) => row.chunk_id)
        .filter((chunkId) => typeof chunkId === 'string' && chunkId.length > 0);
    }
    if (status.embeddingDimension === 0 && status.lexicalReadyAt !== null) {
      return [];
    }
  }

  return db
    .prepare('SELECT chunk_id FROM rag_chunks WHERE document_key = ? AND source_type = ?')
    .all(documentKey, sourceType)
    .map((row) => row.chunk_id)
    .filter((chunkId) => typeof chunkId === 'string' && chunkId.length > 0);
}

// 索引循环结束后按期望 chunkId 集收敛状态：清理同一 signature/模型下遗留的
// 陈旧 chunk 行，重算计数，并把状态写为 ready/pending，使断续/缺陷状态自愈。
function finalizeDocumentIndex(db, request, options = null) {
  const documentKey = normalizeDocumentKey(request?.documentKey);
  const sourceType = normalizeSourceType(request?.sourceType);
  const title = cleanString(request?.title);
  const sourceSignature = normalizeRequiredString(request?.sourceSignature, 'sourceSignature');
  const embeddingModelKey = normalizeRequiredString(request?.embeddingModelKey, 'embeddingModelKey');
  const totalChunkCount = normalizeNonNegativeInteger(request?.totalChunkCount);
  const extractorVersion = normalizeBoundedString(request?.extractorVersion, 'extractorVersion') || null;
  const fencingCheck = resolveFencingCheck(request, options);
  const expectedChunkIds = Array.isArray(request?.expectedChunkIds)
    ? new Set(request.expectedChunkIds.map((id) => cleanString(id)).filter(Boolean))
    : null;

  return withTransaction(db, () => {
    if (fencingCheck) {
      fencingCheck();
    }
    const existing = getStatus(db, documentKey, sourceType);

    // signature 或模型不匹配说明内容已变化，后续索引流程会走重建路径，
    // finalize 不干预，避免误删新内容。
    if (
      existing &&
      (existing.sourceSignature !== sourceSignature ||
        existing.embeddingModelKey !== embeddingModelKey)
    ) {
      return existing;
    }

    let chunksRemoved = 0;
    if (expectedChunkIds) {
      const staleRowIds = db
        .prepare('SELECT id, chunk_id FROM rag_chunks WHERE document_key = ? AND source_type = ?')
        .all(documentKey, sourceType)
        .filter((row) => !expectedChunkIds.has(row.chunk_id))
        .map((row) => Number(row.id))
        .filter((id) => Number.isSafeInteger(id) && id > 0);

      chunksRemoved = staleRowIds.length;
      if (chunksRemoved > 0) {
        deleteVectorRowsByIds(db, staleRowIds);
        const deleteChunk = db.prepare('DELETE FROM rag_chunks WHERE id = ?');

        for (const rowId of staleRowIds) {
          deleteChunk.run(BigInt(rowId));
        }
      }
    }

    const now = Date.now();
    const chunkCount = countChunks(db, documentKey, sourceType);
    const existingDim = Number(existing?.embeddingDimension) || 0;
    const indexedChunkCount = existingDim > 0
      ? countVectorizedChunks(db, documentKey, sourceType, existingDim)
      : (totalChunkCount === 0 ? 0 : 0);
    const nextStatus = totalChunkCount === 0 || (indexedChunkCount >= totalChunkCount && chunkCount >= totalChunkCount)
      ? 'ready'
      : 'pending';
    const lexicalReadyAt = existing?.lexicalReadyAt ?? (nextStatus === 'ready' ? now : null);

    upsertStatus(db, {
      documentKey,
      sourceType,
      title: title || getStoredIndexTitle(db, documentKey, sourceType),
      sourceSignature,
      embeddingModelKey,
      embeddingDimension: existingDim,
      totalChunkCount,
      chunkCount,
      indexedChunkCount,
      indexedAt: now,
      lexicalReadyAt,
      status: nextStatus,
      lastError: null,
      failedAt: null,
      retryAfterMs: null,
      cooldownUntil: null,
      extractorVersion: extractorVersion ?? existing?.extractorVersion ?? null,
      rebuildError: null,
      rebuildAttemptedAt: null,
    });

    if (nextStatus === 'ready' && sourceType === 'mineru-markdown') {
      evictSupersededPdfTextOnMineruReady(db, documentKey, request);
    }

    rebuildDocumentChunkXrefs(db, documentKey, sourceType);
    if (sourceType !== 'note') {
      ensureStructureWriteSchema(db);
      const hasNodes = Boolean(db.prepare(
        'SELECT 1 FROM rag_nodes WHERE document_key = ? AND source_type = ? LIMIT 1',
      ).get(documentKey, sourceType));
      const docMeta = db.prepare(
        'SELECT total_chunk_count FROM rag_documents WHERE document_key = ? AND source_type = ?',
      ).get(documentKey, sourceType);
      const hasDocumentMeta = Boolean(docMeta);
      const structureChunkCountMismatch = docMeta?.total_chunk_count !== chunkCount;
      const chunkColumns = getTableColumns(db, 'rag_chunks');
      const hasUnmappedChunks = chunkColumns.has('node_id') && Boolean(db.prepare(`
        SELECT 1 FROM rag_chunks WHERE document_key = ? AND source_type = ?
          AND (node_id IS NULL OR trim(node_id) = '') LIMIT 1
      `).get(documentKey, sourceType));
      const hasExplicitNonEmptyStructure =
        (Array.isArray(request?.pdfOutline) && request.pdfOutline.length > 0)
        || (Array.isArray(request?.mineruHeadings) && request.mineruHeadings.length > 0);
      const reuseIfCurrent = request?.structurePolicy === 'reuse-if-current';
      const shouldRebuildStructure =
        !hasNodes
        || !hasDocumentMeta
        || chunksRemoved > 0
        || structureChunkCountMismatch
        || hasUnmappedChunks
        || request?.structureInputsChanged === true
        || request?.structurePolicy === 'force-rebuild'
        || (hasExplicitNonEmptyStructure && !reuseIfCurrent);
      if (shouldRebuildStructure) {
        upsertDocumentStructure(db, {
          documentKey,
          sourceType,
          pdfOutline: request?.pdfOutline,
          printedToc: request?.printedToc,
          tocPageRanges: request?.tocPageRanges,
          mineruHeadings: request?.mineruHeadings,
          tableBboxes: request?.tableBboxes,
          pageCount: request?.pageCount,
          itemType: request?.itemType,
          isbn: request?.isbn,
          publisher: request?.publisher,
          institution: request?.institution,
          reportNumber: request?.reportNumber,
          docType: request?.docType,
          title: title || getStoredIndexTitle(db, documentKey, sourceType),
        });
      }
    }
    rebuildDocumentVectors(db, documentKey);
    return getStatus(db, documentKey, sourceType);
  });
}

function migrateFromLibraryRagIndexes(db, ragIndexes, barrier) {
  const entries = Object.entries(ragIndexes && typeof ragIndexes === 'object' ? ragIndexes : {});
  const summary = {
    migratedCount: 0,
    skippedCount: 0,
    failedCount: 0,
    errors: [],
  };

  for (const [key, value] of entries) {
    try {
      const status = value?.status ?? {};
      const keyParts = key.split('::');
      const fallbackSourceType = keyParts.pop();
      const fallbackDocumentKey = keyParts.join('::');
      const documentKey = status.documentKey || fallbackDocumentKey;
      const sourceType = status.sourceType || fallbackSourceType;

      const write = (operation) => barrier
        ? barrier.write('migration', { documentKey, sourceType, sourceRevision: 0 }, operation)
        : operation();

      if (status.status === 'failed') {
        write(() => reportFailure(db, {
          documentKey,
          title: value?.title || '',
          sourceType,
          sourceSignature: status.sourceSignature,
          embeddingModelKey: status.embeddingModelKey,
          totalChunkCount: status.totalChunkCount,
          errorMessage: status.lastError || 'Legacy RAG index failed',
          retryAfterMs: status.retryAfterMs,
        }));
        summary.migratedCount += 1;
        continue;
      }

      const chunks = (Array.isArray(value?.chunks) ? value.chunks : []).filter((chunk) =>
        Array.isArray(chunk?.embedding) && chunk.embedding.length > 0,
      );

      write(() => indexDocument(db, {
        documentKey,
        title: value?.title || '',
        sourceType,
        sourceSignature: status.sourceSignature,
        embeddingModelKey: status.embeddingModelKey,
        totalChunkCount: status.totalChunkCount ?? chunks.length,
        chunks,
      }));
      summary.migratedCount += 1;
    } catch (error) {
      if (error instanceof Error && /^(?:rag_(?:source_|index_excluded)|MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW)/.test(error.message)) continue;
      summary.failedCount += 1;
      summary.errors.push({ key, message: toError(error) });
    }
  }

  summary.skippedCount = entries.length - summary.migratedCount - summary.failedCount;
  return summary;
}


function getStagingMeta(db, documentKey, sourceType) {
  return db
    .prepare('SELECT * FROM rag_index_staging_meta WHERE document_key = ? AND source_type = ?')
    .get(documentKey, sourceType) ?? null;
}

/**
 * 开始（或继续）一次暂存重建：配置一致时保留已有暂存行以支持断点续传，
 * 签名、模型或抽取器版本变化时清空重来。返回已经带向量的 chunkId。
 */
function prepareStagedRebuild(db, request, options = null) {
  const documentKey = normalizeDocumentKey(request?.documentKey);
  const sourceType = normalizeSourceType(request?.sourceType);
  const sourceSignature = normalizeRequiredString(request?.sourceSignature, 'sourceSignature');
  const embeddingModelKey = normalizeRequiredString(request?.embeddingModelKey, 'embeddingModelKey');
  const extractorVersion = normalizeBoundedString(request?.extractorVersion, 'extractorVersion') || null;
  const totalChunkCount = normalizeNonNegativeInteger(request?.totalChunkCount);
  const fencingCheck = resolveFencingCheck(request, options);

  if (sourceType === 'note') {
    throw new Error('Staged rebuild does not support note indexes');
  }

  return withTransaction(db, () => {
    if (fencingCheck) {
      fencingCheck();
    }
    const meta = getStagingMeta(db, documentKey, sourceType);
    const reusable =
      meta &&
      meta.source_signature === sourceSignature &&
      meta.embedding_model_key === embeddingModelKey &&
      (meta.extractor_version ?? null) === extractorVersion;

    if (!reusable) {
      clearStaleTextIndexCache(db, documentKey, sourceType);
      db.prepare('DELETE FROM rag_index_staging WHERE document_key = ? AND source_type = ?')
        .run(documentKey, sourceType);
      db.prepare('DELETE FROM rag_index_staging_meta WHERE document_key = ? AND source_type = ?')
        .run(documentKey, sourceType);
      db.prepare(
        'INSERT INTO rag_index_staging_meta (' +
        'document_key, source_type, source_signature, embedding_model_key, ' +
        'extractor_version, total_chunk_count, started_at' +
        ') VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(documentKey, sourceType, sourceSignature, embeddingModelKey,
        extractorVersion, totalChunkCount, Date.now());
    } else if (Number(meta.total_chunk_count) !== totalChunkCount) {
      db.prepare(
        'UPDATE rag_index_staging_meta SET total_chunk_count = ? ' +
        'WHERE document_key = ? AND source_type = ?',
      ).run(totalChunkCount, documentKey, sourceType);
    }

    const stagedChunkIds = db
      .prepare('SELECT chunk_id FROM rag_index_staging WHERE document_key = ? AND source_type = ?')
      .all(documentKey, sourceType)
      .map((row) => row.chunk_id);

    return { stagedChunkIds };
  });
}

/**
 * 复用旧索引中文本完全相同的分块向量，把结果写入暂存表；返回仍需调用 embedding 的 chunkId。
 * 只有旧索引是 ready 且模型一致时才复用，避免跨模型/跨维度混用。
 */
function stageReusedChunks(db, request) {
  const documentKey = normalizeDocumentKey(request?.documentKey);
  const sourceType = normalizeSourceType(request?.sourceType);
  const embeddingModelKey = normalizeRequiredString(request?.embeddingModelKey, 'embeddingModelKey');
  const descriptors = Array.isArray(request?.chunks) ? request.chunks : [];
  const status = getStatus(db, documentKey, sourceType);

  const missingChunkIds = descriptors
    .map((descriptor) => cleanString(descriptor?.chunkId))
    .filter(Boolean);

  if (
    !status ||
    status.status !== 'ready' ||
    status.embeddingModelKey !== embeddingModelKey ||
    !Number.isSafeInteger(status.embeddingDimension) ||
    status.embeddingDimension <= 0
  ) {
    return { stagedChunkIds: [], missingChunkIds };
  }

  const dimension = status.embeddingDimension;
  const vectorTable = vectorTableName(dimension);
  const oldIdByText = oldChunkIdByText(db, documentKey, sourceType);
  const chunkColumns = getTableColumns(db, 'rag_chunks');
  const selectOldIdByHash = chunkColumns.has('content_hash')
    ? db.prepare(
        'SELECT id FROM rag_chunks WHERE document_key = ? AND source_type = ? AND content_hash = ? LIMIT 1',
      )
    : null;

  const stagingGenerationId = getStagingMeta(db, documentKey, sourceType)?.source_signature ?? '';
  const stagedSet = new Set(
    db.prepare('SELECT chunk_id FROM rag_index_staging WHERE document_key = ? AND source_type = ?')
      .all(documentKey, sourceType)
      .map((row) => row.chunk_id),
  );
  const selectVector = db.prepare('SELECT embedding FROM ' + vectorTable + ' WHERE rowid = ?');
  const insertStaging = db.prepare(
    'INSERT INTO rag_index_staging (' +
    'document_key, source_type, chunk_id, chunk_index, page_index, block_id, text, ' +
    'generation_id, section_id, section_path, start_offset, end_offset, text_version, ' +
    'content_hash, embedding, updated_at' +
    ') VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
    'ON CONFLICT (document_key, source_type, chunk_id) DO UPDATE SET ' +
    'chunk_index = excluded.chunk_index, page_index = excluded.page_index, ' +
    'block_id = excluded.block_id, text = excluded.text, ' +
    'generation_id = excluded.generation_id, section_id = excluded.section_id, ' +
    'section_path = excluded.section_path, start_offset = excluded.start_offset, ' +
    'end_offset = excluded.end_offset, text_version = excluded.text_version, ' +
    'content_hash = excluded.content_hash, embedding = excluded.embedding, updated_at = excluded.updated_at',
  );

  const stagedChunkIds = [];
  const stillMissing = [];
  const now = Date.now();

  withTransaction(db, () => {
    for (const descriptor of descriptors) {
      const chunkId = cleanString(descriptor?.chunkId);
      if (!chunkId) continue;

      if (stagedSet.has(chunkId)) {
        stagedChunkIds.push(chunkId);
        continue;
      }

      const text = typeof descriptor?.text === 'string' ? descriptor.text : '';
      const contentHash = resolveChunkContentHash(descriptor, embeddingModelKey);
      const hashMatchRow = selectOldIdByHash
        ? selectOldIdByHash.get(documentKey, sourceType, contentHash)
        : null;
      const oldId = hashMatchRow ? Number(hashMatchRow.id) : oldIdByText.get(text);
      const vectorRow = oldId ? selectVector.get(BigInt(oldId)) : null;
      const decoded = vectorRow ? decodeEmbeddingValue(vectorRow.embedding, dimension) : null;

      if (!decoded) {
        stillMissing.push(chunkId);
        continue;
      }

      insertStaging.run(
        documentKey,
        sourceType,
        chunkId,
        normalizeNonNegativeInteger(descriptor?.chunkIndex),
        descriptor?.pageIndex === null || descriptor?.pageIndex === undefined
          ? null
          : normalizeNonNegativeInteger(descriptor.pageIndex),
        cleanString(descriptor?.blockId) || null,
        text,
        cleanString(descriptor?.generationId) || stagingGenerationId,
        cleanString(descriptor?.sectionId) || null,
        Array.isArray(descriptor?.sectionPath) && descriptor.sectionPath.length > 0
          ? JSON.stringify(descriptor.sectionPath.filter((part) => typeof part === 'string' && part.trim()))
          : null,
        normalizeOptionalOffset(descriptor?.startOffset),
        normalizeOptionalOffset(descriptor?.endOffset),
        cleanString(descriptor?.textVersion) || null,
        contentHash,
        Buffer.from(decoded.buffer, decoded.byteOffset, decoded.byteLength),
        now,
      );
      stagedChunkIds.push(chunkId);
    }
  });

  return { stagedChunkIds, missingChunkIds: stillMissing };
}

/** 写入新计算的向量。dimension 由第一批向量推断，之后每批都必须一致。 */
function stageEmbeddedChunks(db, request) {
  const documentKey = normalizeDocumentKey(request?.documentKey);
  const sourceType = normalizeSourceType(request?.sourceType);
  const chunks = Array.isArray(request?.chunks) ? request.chunks : [];

  if (chunks.length === 0) {
    return { stagedChunkIds: [] };
  }

  const dimension = validateEmbedding(chunks[0]?.embedding);
  const existingEmbedding = db.prepare(
    'SELECT embedding FROM rag_index_staging ' +
    'WHERE document_key = ? AND source_type = ? AND embedding IS NOT NULL LIMIT 1',
  ).get(documentKey, sourceType);
  const existingDimension = existingEmbedding?.embedding
    ? Math.floor(existingEmbedding.embedding.byteLength / 4)
    : null;

  if (existingDimension !== null && existingDimension !== dimension) {
    throw new Error(
      'RAG staging embedding dimension mismatch: expected ' + existingDimension + ', got ' + dimension,
    );
  }

  const insertStaging = db.prepare(
    'INSERT INTO rag_index_staging (' +
    'document_key, source_type, chunk_id, chunk_index, page_index, block_id, text, ' +
    'generation_id, section_id, section_path, start_offset, end_offset, text_version, ' +
    'content_hash, embedding, updated_at' +
    ') VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
    'ON CONFLICT (document_key, source_type, chunk_id) DO UPDATE SET ' +
    'chunk_index = excluded.chunk_index, page_index = excluded.page_index, ' +
    'block_id = excluded.block_id, text = excluded.text, ' +
    'generation_id = excluded.generation_id, section_id = excluded.section_id, ' +
    'section_path = excluded.section_path, start_offset = excluded.start_offset, ' +
    'end_offset = excluded.end_offset, text_version = excluded.text_version, ' +
    'content_hash = excluded.content_hash, embedding = excluded.embedding, updated_at = excluded.updated_at',
  );

  const stagingMeta = getStagingMeta(db, documentKey, sourceType);
  const stagingGenerationId = stagingMeta?.source_signature ?? '';
  const stagingModelKey = cleanString(request?.embeddingModelKey) || cleanString(stagingMeta?.embedding_model_key);
  const now = Date.now();
  const stagedChunkIds = [];

  withTransaction(db, () => {
    for (const chunk of chunks) {
      const chunkId = cleanString(chunk?.chunkId);
      if (!chunkId) continue;
      validateEmbedding(chunk?.embedding, dimension);
      const sectionPath = Array.isArray(chunk?.sectionPath)
        ? chunk.sectionPath.filter((part) => typeof part === 'string' && part.trim())
        : null;
      const contentHash = stagingModelKey
        ? resolveChunkContentHash(chunk, stagingModelKey)
        : (cleanString(chunk?.contentHash) || null);

      insertStaging.run(
        documentKey,
        sourceType,
        chunkId,
        normalizeNonNegativeInteger(chunk?.chunkIndex),
        chunk?.pageIndex === null || chunk?.pageIndex === undefined
          ? null
          : normalizeNonNegativeInteger(chunk.pageIndex),
        cleanString(chunk?.blockId) || null,
        typeof chunk?.text === 'string' ? chunk.text : String(chunk?.text ?? ''),
        cleanString(chunk?.generationId) || stagingGenerationId,
        cleanString(chunk?.sectionId) || null,
        sectionPath && sectionPath.length > 0 ? JSON.stringify(sectionPath) : null,
        normalizeOptionalOffset(chunk?.startOffset),
        normalizeOptionalOffset(chunk?.endOffset),
        cleanString(chunk?.textVersion) || null,
        contentHash,
        Buffer.from(toFloat32Array(chunk.embedding).buffer),
        now,
      );
      stagedChunkIds.push(chunkId);
    }
  });

  return { stagedChunkIds };
}

/**
 * 分批提交暂存重建：
 * 1) 预检阶段仅读轻量元数据与 `LENGTH(embedding)`，零 BLOB 载入，任何校验失败均不触碰旧索引；
 * 2) 切换阶段先将 `rag_indexes` 置为 `pending`（保持 `rag_index_staging` 完整可重试），
 *    再按 `STAGED_COMMIT_BATCH_SIZE`（默认 200 块/批）短事务分批删旧插新，大幅降低长书 WAL 锁竞争；
 * 3) 最终单事务原子校验计数、翻转 `status = 'ready'` + `lexical_ready_at`、清理暂存并重建文档平均向量。
 */
function commitStagedRebuild(db, request, options = null) {
  const documentKey = normalizeDocumentKey(request?.documentKey);
  const sourceType = normalizeSourceType(request?.sourceType);
  const title = cleanString(request?.title);
  const sourceSignature = normalizeRequiredString(request?.sourceSignature, 'sourceSignature');
  const embeddingModelKey = normalizeRequiredString(request?.embeddingModelKey, 'embeddingModelKey');
  const extractorVersion = normalizeBoundedString(request?.extractorVersion, 'extractorVersion') || null;
  const totalChunkCount = normalizeNonNegativeInteger(request?.totalChunkCount);
  const fencingCheck = resolveFencingCheck(request, options);
  const batchSize = Math.max(
    1,
    Math.min(1000, normalizeNonNegativeInteger(request?.batchSize, STAGED_COMMIT_BATCH_SIZE) || STAGED_COMMIT_BATCH_SIZE),
  );

  if (fencingCheck) {
    fencingCheck();
  }

  // Stage 1: pre-flight validation without loading embedding BLOBs.
  const meta = getStagingMeta(db, documentKey, sourceType);
  if (
    !meta ||
    meta.source_signature !== sourceSignature ||
    meta.embedding_model_key !== embeddingModelKey ||
    (meta.extractor_version ?? null) !== extractorVersion ||
    Number(meta.total_chunk_count) !== totalChunkCount
  ) {
    throw new Error('RAG staged rebuild config does not match the prepared staging rows');
  }

  const metaRows = db
    .prepare(
      'SELECT chunk_id AS chunkId, LENGTH(embedding) AS embeddingBytes ' +
      'FROM rag_index_staging ' +
      'WHERE document_key = ? AND source_type = ? ' +
      'ORDER BY chunk_index ASC, chunk_id ASC',
    )
    .all(documentKey, sourceType);

  if (metaRows.length !== totalChunkCount) {
    throw new Error(
      'RAG staged rebuild count mismatch: staged ' + metaRows.length + ' of ' + totalChunkCount + ' chunks',
    );
  }

  const expectedRaw = Array.isArray(request?.expectedChunkIds)
    ? request.expectedChunkIds
    : Array.isArray(request?.chunkIds)
      ? request.chunkIds
      : null;
  if (expectedRaw !== null) {
    const expectedSet = new Set(expectedRaw.map((id) => cleanString(id)).filter(Boolean));
    const stagedSet = new Set(metaRows.map((row) => cleanString(row.chunkId)).filter(Boolean));
    const missing = [...expectedSet].filter((id) => !stagedSet.has(id));
    const unexpected = [...stagedSet].filter((id) => !expectedSet.has(id));
    if (expectedSet.size !== totalChunkCount || missing.length > 0 || unexpected.length > 0) {
      throw new Error(
        'RAG staged rebuild chunk mismatch: missing=' + missing.length + ', unexpected=' + unexpected.length,
      );
    }
  }

  const firstEmbeddingBytes = Number(
    metaRows.find((row) => Number(row.embeddingBytes) > 0)?.embeddingBytes,
  ) || 0;
  let dimension = 0;
  if (firstEmbeddingBytes > 0) {
    if (firstEmbeddingBytes % 4 !== 0) {
      throw new Error('RAG staged embedding byte length is not aligned to float32');
    }
    dimension = normalizeVectorDimension(firstEmbeddingBytes / 4);
    for (const row of metaRows) {
      if (Number(row.embeddingBytes) !== dimension * 4) {
        throw new Error('RAG staged chunk ' + row.chunkId + ' is missing a valid embedding');
      }
    }
  }

  // Stage 2: mark status pending in a tiny transaction so readers never observe partial state if interrupted.
  const startNow = Date.now();
  const preservedTitle = title || getStoredIndexTitle(db, documentKey, sourceType);
  withTransaction(db, () => {
    if (fencingCheck) {
      fencingCheck();
    }
    clearStaleTextIndexCache(db, documentKey, sourceType);
    upsertStatus(db, {
      documentKey,
      sourceType,
      title: preservedTitle,
      sourceSignature,
      embeddingModelKey,
      embeddingDimension: dimension,
      totalChunkCount,
      chunkCount: 0,
      indexedChunkCount: 0,
      indexedAt: startNow,
      lexicalReadyAt: null,
      status: 'pending',
      lastError: null,
      failedAt: null,
      retryAfterMs: null,
      cooldownUntil: null,
      extractorVersion,
      rebuildError: null,
      rebuildAttemptedAt: null,
    });
  });

  // Stage 3: delete old chunks/vectors in bounded batches.
  const selectOldBatch = db.prepare(
    'SELECT id FROM rag_chunks WHERE document_key = ? AND source_type = ? LIMIT ?',
  );
  const deleteChunkById = db.prepare('DELETE FROM rag_chunks WHERE id = ?');
  for (;;) {
    const oldIds = selectOldBatch
      .all(documentKey, sourceType, batchSize)
      .map((row) => Number(row.id))
      .filter((id) => Number.isSafeInteger(id) && id > 0);
    if (oldIds.length === 0) break;
    withTransaction(db, () => {
      if (fencingCheck) {
        fencingCheck();
      }
      deleteVectorRowsByIds(db, oldIds);
      for (const id of oldIds) {
        deleteChunkById.run(BigInt(id));
      }
    });
  }

  // Stage 4: insert staged chunks, FTS, and vectors in bounded batches using keyset pagination.
  if (dimension > 0 && totalChunkCount > 0) {
    const vectorTable = ensureVectorTable(db, dimension, { quantization: request?.quantization });
    const vectorQuantization = getVectorTableSchemaInfo(db, dimension).quantization;
    const stagingColumns = getTableColumns(db, 'rag_index_staging');
    const selectHashCol = stagingColumns.has('content_hash') ? 'content_hash' : 'NULL AS content_hash';
    const selectFirstBatch = db.prepare(
      'SELECT chunk_id, chunk_index, page_index, block_id, text, generation_id, ' +
      'section_id, section_path, start_offset, end_offset, text_version, ' + selectHashCol + ', embedding ' +
      'FROM rag_index_staging ' +
      'WHERE document_key = ? AND source_type = ? ' +
      'ORDER BY chunk_index ASC, chunk_id ASC ' +
      'LIMIT ?',
    );
    const selectNextBatch = db.prepare(
      'SELECT chunk_id, chunk_index, page_index, block_id, text, generation_id, ' +
      'section_id, section_path, start_offset, end_offset, text_version, ' + selectHashCol + ', embedding ' +
      'FROM rag_index_staging ' +
      'WHERE document_key = ? AND source_type = ? ' +
      '  AND (chunk_index > ? OR (chunk_index = ? AND chunk_id > ?)) ' +
      'ORDER BY chunk_index ASC, chunk_id ASC ' +
      'LIMIT ?',
    );
    const selectChunkId = db.prepare(
      'SELECT id FROM rag_chunks WHERE document_key = ? AND source_type = ? AND chunk_id = ?',
    );
    const upsertChunk = prepareChunkUpsert(db);
    const ftsWriter = prepareFtsWriters(db);
    const insertVector = vectorQuantization === 'int8'
      ? db.prepare(
          'INSERT INTO ' + vectorTable + ' (rowid, document_key, source_type, embedding) VALUES (?, ?, ?, vec_int8(?))',
        )
      : db.prepare(
          'INSERT INTO ' + vectorTable + ' (rowid, document_key, source_type, embedding) VALUES (?, ?, ?, ?)',
        );

    let lastChunkIndex = null;
    let lastChunkId = null;

    for (;;) {
      const batchRows = lastChunkIndex === null
        ? selectFirstBatch.all(documentKey, sourceType, batchSize)
        : selectNextBatch.all(documentKey, sourceType, lastChunkIndex, lastChunkIndex, lastChunkId, batchSize);
      if (batchRows.length === 0) break;

      withTransaction(db, () => {
        if (fencingCheck) {
          fencingCheck();
        }
        for (const row of batchRows) {
          const text = row.text ?? '';
          const contentHash = cleanString(row.content_hash) || computeChunkContentHash(text, embeddingModelKey);
          upsertChunk.run(
            documentKey,
            sourceType,
            row.chunk_id,
            Number(row.chunk_index) || 0,
            row.page_index === null ? null : Number(row.page_index),
            row.block_id ?? null,
            text,
            row.generation_id ?? '',
            row.section_id ?? null,
            row.section_path ?? null,
            row.start_offset === null ? null : Number(row.start_offset),
            row.end_offset === null ? null : Number(row.end_offset),
            row.text_version ?? null,
            contentHash,
          );
          const chunkRowId = Number(selectChunkId.get(documentKey, sourceType, row.chunk_id).id);
          if (ftsWriter) {
            ftsWriter.upsert(chunkRowId, text, row.section_path ?? null);
          }
          deleteVectorRowsByIds(db, [chunkRowId]);
          if (vectorQuantization === 'int8') {
            const decoded = decodeEmbeddingValue(row.embedding, dimension);
            insertVector.run(BigInt(chunkRowId), documentKey, sourceType, quantizeFloat32ToInt8(decoded));
          } else {
            insertVector.run(BigInt(chunkRowId), documentKey, sourceType, row.embedding);
          }
        }
      });

      const lastRow = batchRows[batchRows.length - 1];
      lastChunkIndex = Number(lastRow.chunk_index) || 0;
      lastChunkId = lastRow.chunk_id;
      if (batchRows.length < batchSize) break;
    }
  }

  // Stage 5: final atomic flip to ready + xref rebuild + staging cleanup + document vector rebuild.
  return withTransaction(db, () => {
    if (fencingCheck) {
      fencingCheck();
    }
    const finishNow = Date.now();
    const chunkCount = countChunks(db, documentKey, sourceType);
    const indexedChunkCount = dimension > 0
      ? countVectorizedChunks(db, documentKey, sourceType, dimension)
      : 0;
    if (chunkCount !== totalChunkCount || (dimension > 0 && indexedChunkCount !== totalChunkCount)) {
      throw new Error(
        `RAG staged rebuild commit verification failed: chunks=${chunkCount}, vectors=${indexedChunkCount}, expected=${totalChunkCount}`,
      );
    }

    const nextStatus = indexedChunkCount >= totalChunkCount && chunkCount >= totalChunkCount
      ? 'ready'
      : 'pending';
    upsertStatus(db, {
      documentKey,
      sourceType,
      title: preservedTitle,
      sourceSignature,
      embeddingModelKey,
      embeddingDimension: dimension,
      totalChunkCount,
      chunkCount,
      indexedChunkCount,
      indexedAt: finishNow,
      lexicalReadyAt: finishNow,
      status: nextStatus,
      lastError: null,
      failedAt: null,
      retryAfterMs: null,
      cooldownUntil: null,
      extractorVersion,
      rebuildError: null,
      rebuildAttemptedAt: null,
    });

    if (nextStatus === 'ready' && sourceType === 'mineru-markdown') {
      evictSupersededPdfTextOnMineruReady(db, documentKey, request);
    }

    rebuildDocumentChunkXrefs(db, documentKey, sourceType);
    if (sourceType !== 'note') {
      upsertDocumentStructure(db, {
        documentKey,
        sourceType,
        pdfOutline: request?.pdfOutline,
        printedToc: request?.printedToc,
        tocPageRanges: request?.tocPageRanges,
        mineruHeadings: request?.mineruHeadings,
        tableBboxes: request?.tableBboxes,
        pageCount: request?.pageCount,
        itemType: request?.itemType,
        isbn: request?.isbn,
        publisher: request?.publisher,
        institution: request?.institution,
        reportNumber: request?.reportNumber,
        docType: request?.docType,
        title: preservedTitle,
      });
    }

    db.prepare('DELETE FROM rag_index_staging WHERE document_key = ? AND source_type = ?')
      .run(documentKey, sourceType);
    db.prepare('DELETE FROM rag_index_staging_meta WHERE document_key = ? AND source_type = ?')
      .run(documentKey, sourceType);
    rebuildDocumentVectors(db, documentKey);
    return getStatus(db, documentKey, sourceType);
  });
}

/** 重建失败：旧索引继续可用，只记录错误供「待更新」提示展示。 */
function failStagedRebuild(db, request) {
  const documentKey = normalizeDocumentKey(request?.documentKey);
  const sourceType = normalizeSourceType(request?.sourceType);
  const message = cleanString(request?.errorMessage) || 'RAG rebuild failed';
  clearStaleTextIndexCache(db, documentKey, sourceType);

  db.prepare(
    'UPDATE rag_indexes SET rebuild_error = ?, rebuild_attempted_at = ? ' +
    'WHERE document_key = ? AND source_type = ?',
  ).run(message, Date.now(), documentKey, sourceType);
  return { ok: true };
}

function discardStagedRebuild(db, request) {
  const documentKey = normalizeDocumentKey(request?.documentKey);
  const rawSourceType = cleanString(request?.sourceType);
  if (!rawSourceType) {
    const keys = paperIdCandidates(documentKey);
    if (keys.length === 0) return { ok: true };
    return withTransaction(db, () => {
      for (const key of keys) {
        clearStaleTextIndexCache(db, key, 'mineru-markdown');
        clearStaleTextIndexCache(db, key, 'pdf-text');
        db.prepare("DELETE FROM rag_index_staging WHERE document_key = ? AND source_type != 'note'")
          .run(key);
        db.prepare("DELETE FROM rag_index_staging_meta WHERE document_key = ? AND source_type != 'note'")
          .run(key);
      }
      return { ok: true };
    });
  }

  const sourceType = normalizeSourceType(rawSourceType);
  clearStaleTextIndexCache(db, documentKey, sourceType);
  return withTransaction(db, () => {
    db.prepare('DELETE FROM rag_index_staging WHERE document_key = ? AND source_type = ?')
      .run(documentKey, sourceType);
    db.prepare('DELETE FROM rag_index_staging_meta WHERE document_key = ? AND source_type = ?')
      .run(documentKey, sourceType);
    return { ok: true };
  });
}

/**
 * 启动清理：按 (document_key, source_type) 联合匹配，清理两类超过心跳时间窗（默认 24 小时）的陈旧暂存：
 * 1) 对应文献索引已不存在（孤儿暂存）；
 * 2) 对应 `rag_indexes` 已处于 `ready` 状态但遗留的未提交暂存 BLOB（例如重建中途被排除/异常中断）。
 * 近期活跃暂存受 24 小时时间窗保护；记录了 `rebuild_error` 的失败暂存任务受更长保护窗（默认 7 天）保护，
 * 避免长文档重建失败后断点暂存被过早清空。
 */
function cleanupOrphanStaging(db, options = {}) {
  const force = options?.force === true;
  const rawMaxAge = options?.maxAgeMs;
  const maxAgeMs = rawMaxAge !== undefined && rawMaxAge !== null && Number.isFinite(Number(rawMaxAge)) && Number(rawMaxAge) >= 0
    ? Number(rawMaxAge)
    : DEFAULT_ORPHAN_STAGING_MAX_AGE_MS;
  const rawFailedRebuildMaxAge = options?.failedRebuildMaxAgeMs;
  const failedRebuildMaxAgeMs =
    rawFailedRebuildMaxAge !== undefined &&
    rawFailedRebuildMaxAge !== null &&
    Number.isFinite(Number(rawFailedRebuildMaxAge)) &&
    Number(rawFailedRebuildMaxAge) >= 0
      ? Number(rawFailedRebuildMaxAge)
      : Math.max(maxAgeMs, DEFAULT_FAILED_REBUILD_STAGING_MAX_AGE_MS);
  const nowMs = options?.nowMs !== undefined && options?.nowMs !== null && Number.isFinite(Number(options.nowMs))
    ? Number(options.nowMs)
    : Date.now();
  const cutoff = nowMs - maxAgeMs;
  const failedRebuildCutoff = nowMs - failedRebuildMaxAgeMs;

  try {
    withTransaction(db, () => {
      if (force) {
        db.prepare(
          'DELETE FROM rag_index_staging ' +
          'WHERE NOT EXISTS (' +
          '  SELECT 1 FROM rag_indexes ' +
          '  WHERE rag_indexes.document_key = rag_index_staging.document_key ' +
          '    AND rag_indexes.source_type = rag_index_staging.source_type' +
          ')',
        ).run();
        db.prepare(
          'DELETE FROM rag_index_staging_meta ' +
          'WHERE NOT EXISTS (' +
          '  SELECT 1 FROM rag_indexes ' +
          '  WHERE rag_indexes.document_key = rag_index_staging_meta.document_key ' +
          '    AND rag_indexes.source_type = rag_index_staging_meta.source_type' +
          ')',
        ).run();
        return;
      }

      db.prepare(
        'DELETE FROM rag_index_staging_meta ' +
        'WHERE started_at <= ? ' +
        'AND (' +
        '  NOT EXISTS (' +
        '    SELECT 1 FROM rag_indexes ' +
        '    WHERE rag_indexes.document_key = rag_index_staging_meta.document_key ' +
        '      AND rag_indexes.source_type = rag_index_staging_meta.source_type' +
        '  ) ' +
        '  OR (' +
        '    EXISTS (' +
        '      SELECT 1 FROM rag_indexes ' +
        '      WHERE rag_indexes.document_key = rag_index_staging_meta.document_key ' +
        '        AND rag_indexes.source_type = rag_index_staging_meta.source_type ' +
        "        AND rag_indexes.status = 'ready'" +
        '    ) ' +
        '    AND EXISTS (' +
        '      SELECT 1 FROM rag_index_staging s ' +
        '      WHERE s.document_key = rag_index_staging_meta.document_key ' +
        '        AND s.source_type = rag_index_staging_meta.source_type' +
        '    )' +
        '  )' +
        ') ' +
        'AND NOT EXISTS (' +
        '  SELECT 1 FROM rag_index_staging s ' +
        '  WHERE s.document_key = rag_index_staging_meta.document_key ' +
        '    AND s.source_type = rag_index_staging_meta.source_type ' +
        '    AND s.updated_at > ?' +
        ') ' +
        'AND NOT EXISTS (' +
        '  SELECT 1 FROM rag_indexes r ' +
        '  WHERE r.document_key = rag_index_staging_meta.document_key ' +
        '    AND r.source_type = rag_index_staging_meta.source_type ' +
        "    AND r.rebuild_error IS NOT NULL AND TRIM(r.rebuild_error) != '' " +
        '    AND (' +
        '      COALESCE(r.rebuild_attempted_at, 0) > ? ' +
        '      OR rag_index_staging_meta.started_at > ? ' +
        '      OR EXISTS (' +
        '        SELECT 1 FROM rag_index_staging s ' +
        '        WHERE s.document_key = rag_index_staging_meta.document_key ' +
        '          AND s.source_type = rag_index_staging_meta.source_type ' +
        '          AND s.updated_at > ?' +
        '      )' +
        '    )' +
        ')',
      ).run(cutoff, cutoff, failedRebuildCutoff, failedRebuildCutoff, failedRebuildCutoff);

      db.prepare(
        'DELETE FROM rag_index_staging ' +
        'WHERE (' +
        '  NOT EXISTS (' +
        '    SELECT 1 FROM rag_indexes ' +
        '    WHERE rag_indexes.document_key = rag_index_staging.document_key ' +
        '      AND rag_indexes.source_type = rag_index_staging.source_type' +
        '  ) ' +
        '  OR EXISTS (' +
        '    SELECT 1 FROM rag_indexes ' +
        '    WHERE rag_indexes.document_key = rag_index_staging.document_key ' +
        '      AND rag_indexes.source_type = rag_index_staging.source_type ' +
        "      AND rag_indexes.status = 'ready'" +
        '  )' +
        ') ' +
        'AND NOT EXISTS (' +
        '  SELECT 1 FROM rag_index_staging s2 ' +
        '  WHERE s2.document_key = rag_index_staging.document_key ' +
        '    AND s2.source_type = rag_index_staging.source_type ' +
        '    AND s2.updated_at > ?' +
        ') ' +
        'AND NOT EXISTS (' +
        '  SELECT 1 FROM rag_index_staging_meta m ' +
        '  WHERE m.document_key = rag_index_staging.document_key ' +
        '    AND m.source_type = rag_index_staging.source_type ' +
        '    AND m.started_at > ?' +
        ') ' +
        'AND NOT EXISTS (' +
        '  SELECT 1 FROM rag_indexes r ' +
        '  WHERE r.document_key = rag_index_staging.document_key ' +
        '    AND r.source_type = rag_index_staging.source_type ' +
        "    AND r.rebuild_error IS NOT NULL AND TRIM(r.rebuild_error) != '' " +
        '    AND (' +
        '      COALESCE(r.rebuild_attempted_at, 0) > ? ' +
        '      OR EXISTS (' +
        '        SELECT 1 FROM rag_index_staging s2 ' +
        '        WHERE s2.document_key = rag_index_staging.document_key ' +
        '          AND s2.source_type = rag_index_staging.source_type ' +
        '          AND s2.updated_at > ?' +
        '      ) ' +
        '      OR EXISTS (' +
        '        SELECT 1 FROM rag_index_staging_meta m ' +
        '        WHERE m.document_key = rag_index_staging.document_key ' +
        '          AND m.source_type = rag_index_staging.source_type ' +
        '          AND m.started_at > ?' +
        '      )' +
        '    )' +
        ')',
      ).run(cutoff, cutoff, failedRebuildCutoff, failedRebuildCutoff, failedRebuildCutoff);
    });
  } catch (error) {
    console.warn('[paperquay] Failed to clean orphan RAG staging rows.', toError(error));
  }

  if (options?.skipBackgroundFtsKickoff !== true) {
    try {
      maybeKickoffBackgroundFtsRebuild(db);
    } catch (error) {
      console.warn('[paperquay] Failed to schedule background FTS5 rebuild.', toError(error));
    }
  }
}

/** 补写抽取器版本：签名已一致但旧行为 NULL 的索引，不需要重新嵌入。 */
function stampIndexExtractorVersion(db, request) {
  const documentKey = normalizeDocumentKey(request?.documentKey);
  const sourceType = normalizeSourceType(request?.sourceType);
  const extractorVersion = normalizeBoundedString(request?.extractorVersion, 'extractorVersion') || null;
  db.prepare(
    'UPDATE rag_indexes SET extractor_version = ? ' +
    "WHERE document_key = ? AND source_type = ? AND status = 'ready'",
  ).run(extractorVersion, documentKey, sourceType);
  return getStatus(db, documentKey, sourceType);
}

function listIndexStatuses(db) {
  return db
    .prepare('SELECT * FROM rag_indexes ORDER BY indexed_at DESC')
    .all()
    .map(rowToStatus);
}

function documentVectorBackfillStatus(db) {
  return {
    done: Boolean(readStoreMeta(db, VECTOR_BACKFILL_META_KEY)),
    cursor: readStoreMeta(db, VECTOR_BACKFILL_CURSOR_KEY),
  };
}

function removeNoteIndex(db, { id }) {
  return withTransaction(db, () => {
    deleteDocumentSourceData(db, `note:${id}`, 'note');
    rebuildDocumentVectors(db, `note:${id}`);
  });
}

/**
 * @param {any} db
 * @param {{ documentKey?: string; sourceType?: string | null }} [request]
 */
function removeDocumentIndex(db, { documentKey = '', sourceType = null } = {}) {
  const keys = paperIdCandidates(documentKey);
  if (keys.length === 0) return { removed: false };

  const rawSourceType = cleanString(sourceType).toLowerCase();
  const scopedSourceType = !rawSourceType || rawSourceType === 'all'
    ? null
    : normalizeSourceType(rawSourceType);
  if (scopedSourceType === 'note') {
    throw new Error('removeDocumentIndex does not support sourceType "note"; use removeNoteIndex');
  }

  return withTransaction(db, () => {
    const placeholders = keys.map(() => '?').join(', ');
    const sourceFilterSql = scopedSourceType ? 'AND source_type = ?' : "AND source_type != 'note'";
    const sourceFilterParams = scopedSourceType ? [...keys, scopedSourceType] : keys;
    const indexCount = Number(
      db.prepare(
        `SELECT COUNT(*) AS count FROM rag_indexes
         WHERE document_key IN (${placeholders}) ${sourceFilterSql}`,
      ).get(...sourceFilterParams)?.count,
    ) || 0;
    const chunkCount = Number(
      db.prepare(
        `SELECT COUNT(*) AS count FROM rag_chunks
         WHERE document_key IN (${placeholders}) ${sourceFilterSql}`,
      ).get(...sourceFilterParams)?.count,
    ) || 0;
    const xrefCount = hasChunkXrefsTable(db)
      ? (Number(
        db.prepare(
          `SELECT COUNT(*) AS count FROM ${XREF_TABLE_NAME}
           WHERE document_key IN (${placeholders}) ${sourceFilterSql}`,
        ).get(...sourceFilterParams)?.count,
      ) || 0)
      : 0;
    const docMetaCount = hasRagDocumentsTable(db)
      ? (Number(
        db.prepare(
          `SELECT COUNT(*) AS count FROM ${RAG_DOCUMENTS_TABLE_NAME}
           WHERE document_key IN (${placeholders}) ${sourceFilterSql}`,
        ).get(...sourceFilterParams)?.count,
      ) || 0)
      : 0;
    const nodeCount = hasRagNodesTable(db)
      ? (Number(
        db.prepare(
          `SELECT COUNT(*) AS count FROM ${RAG_NODES_TABLE_NAME}
           WHERE document_key IN (${placeholders}) ${sourceFilterSql}`,
        ).get(...sourceFilterParams)?.count,
      ) || 0)
      : 0;
    const summaryCacheCount = hasSummaryCacheTable(db)
      ? (Number(
        db.prepare(
          `SELECT COUNT(*) AS count FROM ${RAG_NODE_SUMMARY_CACHE_TABLE_NAME}
           WHERE document_key IN (${placeholders}) ${sourceFilterSql}`,
        ).get(...sourceFilterParams)?.count,
      ) || 0)
      : 0;

    for (const key of keys) {
      if (scopedSourceType) {
        deleteDocumentSourceData(db, key, scopedSourceType);
        db.prepare('DELETE FROM rag_index_staging WHERE document_key = ? AND source_type = ?')
          .run(key, scopedSourceType);
        db.prepare('DELETE FROM rag_index_staging_meta WHERE document_key = ? AND source_type = ?')
          .run(key, scopedSourceType);
      } else {
        deleteDocumentSourceData(db, key, 'mineru-markdown');
        deleteDocumentSourceData(db, key, 'pdf-text');
        if (hasChunkXrefsTable(db)) {
          db.prepare(`DELETE FROM ${XREF_TABLE_NAME} WHERE document_key = ? AND source_type != 'note'`).run(key);
        }
        if (hasRagNodesTable(db)) {
          if (hasRagNodesFtsTable(db)) {
            db.prepare(
              `DELETE FROM ${RAG_NODES_FTS_TABLE_NAME}
               WHERE rowid IN (
                 SELECT rowid FROM ${RAG_NODES_TABLE_NAME}
                 WHERE document_key = ? AND source_type != 'note'
               )`,
            ).run(key);
          }
          db.prepare(`DELETE FROM ${RAG_NODES_TABLE_NAME} WHERE document_key = ? AND source_type != 'note'`).run(key);
        }
        if (hasRagDocumentsTable(db)) {
          db.prepare(`DELETE FROM ${RAG_DOCUMENTS_TABLE_NAME} WHERE document_key = ? AND source_type != 'note'`).run(key);
        }
        deleteNodeSummaryCacheForDocument(db, key, null);
        db.prepare("DELETE FROM rag_index_staging WHERE document_key = ? AND source_type != 'note'").run(key);
        db.prepare("DELETE FROM rag_index_staging_meta WHERE document_key = ? AND source_type != 'note'").run(key);
      }
      rebuildDocumentVectors(db, key);
    }
    return { removed: indexCount > 0 || chunkCount > 0 || xrefCount > 0 || docMetaCount > 0 || nodeCount > 0 || summaryCacheCount > 0 };
  });
}

function vectorBytesPerRow(db, dimension, quantizationByDimCache = null) {
  const dim = Number(dimension) || 0;
  if (dim <= 0) return 0;
  let quantization = quantizationByDimCache?.get(dim);
  if (!quantization) {
    quantization = getVectorTableSchemaInfo(db, dim).quantization;
    quantizationByDimCache?.set(dim, quantization);
  }
  return quantization === 'int8' ? dim : dim * 4;
}

function estimateSourcePayloadBytes(textBytes, chunkCount, bytesPerVector) {
  return Math.round((Number(textBytes) || 0) * 1.5) + (Number(chunkCount) || 0) * (Number(bytesPerVector) || 0);
}

/**
 * RAG-01: Reclaim legacy dual-source `pdf-text` index rows for papers that already
 * have a `ready` `mineru-markdown` index.
 * Strictly skips any paper listed in `pausedPaperIds` (rag_enabled=0) per ADR-0003.
 */
function reclaimSupersededPdfText(db, options = {}) {
  const dryRun = options?.dryRun === true;
  const pausedSet = new Set(
    (Array.isArray(options?.pausedPaperIds) ? options.pausedPaperIds : [])
      .map(canonicalPaperId)
      .filter(Boolean),
  );
  const scopeSet = Array.isArray(options?.documentKeys)
    ? new Set(options.documentKeys.map(canonicalPaperId).filter(Boolean))
    : null;

  const readyMineruPapers = new Set(
    db.prepare(`
      SELECT DISTINCT document_key AS documentKey
      FROM rag_indexes
      WHERE source_type = 'mineru-markdown' AND status = 'ready'
    `).all()
      .map((row) => canonicalPaperId(row.documentKey))
      .filter(Boolean),
  );

  const pdfRows = db.prepare(`
    SELECT
      i.document_key AS documentKey,
      i.embedding_dimension AS dimension,
      COALESCE(c.chunkCount, 0) AS chunkCount,
      COALESCE(c.textBytes, 0) AS textBytes
    FROM rag_indexes i
    LEFT JOIN (
      SELECT
        document_key,
        COUNT(*) AS chunkCount,
        COALESCE(SUM(LENGTH(CAST(text AS BLOB))), 0) AS textBytes
      FROM rag_chunks
      WHERE source_type = 'pdf-text'
      GROUP BY document_key
    ) c ON c.document_key = i.document_key
    WHERE i.source_type = 'pdf-text'
    ORDER BY i.document_key
  `).all();

  // Also detect any orphan pdf-text chunk groups lacking a rag_indexes row for ready MinerU papers.
  const seenPdfDocKeys = new Set(pdfRows.map((row) => row.documentKey));
  const extraChunkRows = db.prepare(`
    SELECT
      document_key AS documentKey,
      COUNT(*) AS chunkCount,
      COALESCE(SUM(LENGTH(CAST(text AS BLOB))), 0) AS textBytes
    FROM rag_chunks
    WHERE source_type = 'pdf-text'
    GROUP BY document_key
  `).all();
  for (const row of extraChunkRows) {
    if (!seenPdfDocKeys.has(row.documentKey)) {
      pdfRows.push({ ...row, dimension: 0 });
    }
  }

  const quantCache = new Map();
  const reclaimedPaperSet = new Set();
  const skippedPausedSet = new Set();
  const targetDocKeys = [];
  let reclaimedChunks = 0;
  let estimatedReclaimableBytes = 0;

  for (const row of pdfRows) {
    const docKey = cleanString(row.documentKey);
    const paperId = canonicalPaperId(docKey);
    if (!docKey || !paperId) continue;
    if (!readyMineruPapers.has(paperId)) continue;
    if (scopeSet && !scopeSet.has(paperId)) continue;

    if (pausedSet.has(paperId)) {
      skippedPausedSet.add(paperId);
      continue;
    }

    reclaimedPaperSet.add(paperId);
    targetDocKeys.push(docKey);
    const chunkCount = Number(row.chunkCount) || 0;
    const bytesPerVec = vectorBytesPerRow(db, row.dimension, quantCache);
    reclaimedChunks += chunkCount;
    estimatedReclaimableBytes += estimateSourcePayloadBytes(row.textBytes, chunkCount, bytesPerVec);
  }

  if (!dryRun && targetDocKeys.length > 0) {
    withTransaction(db, () => {
      for (const docKey of targetDocKeys) {
        deleteDocumentSourceData(db, docKey, 'pdf-text');
        db.prepare("DELETE FROM rag_index_staging WHERE document_key = ? AND source_type = 'pdf-text'").run(docKey);
        db.prepare("DELETE FROM rag_index_staging_meta WHERE document_key = ? AND source_type = 'pdf-text'").run(docKey);
        rebuildDocumentVectors(db, docKey);
      }
    });
  }

  const reclaimedPapers = [...reclaimedPaperSet].sort();
  const skippedPausedPapers = [...skippedPausedSet].sort();
  return {
    dryRun,
    reclaimedPapers,
    reclaimedCount: reclaimedPapers.length,
    reclaimedChunks,
    estimatedReclaimableBytes,
    freedBytes: dryRun ? 0 : estimatedReclaimableBytes,
    skippedPausedPapers,
    skippedPausedCount: skippedPausedPapers.length,
  };
}

/**
 * RAG-04: Prune orphan RAG index/chunk/vector/staging rows whose library paper ID
 * no longer exists in `activePaperIds`. Preserves notes, standalone, and zotero-local entries.
 */
function pruneOrphanRagIndexes(db, options = {}) {
  if (!Array.isArray(options?.activePaperIds)) {
    throw new Error('pruneOrphanRagIndexes requires an activePaperIds array');
  }
  const dryRun = options?.dryRun === true;
  const activeSet = new Set(options.activePaperIds.map(canonicalPaperId).filter(Boolean));

  const indexRows = db.prepare(`
    SELECT
      i.document_key AS documentKey,
      i.source_type AS sourceType,
      i.embedding_dimension AS dimension,
      COALESCE(c.chunkCount, 0) AS chunkCount,
      COALESCE(c.textBytes, 0) AS textBytes
    FROM rag_indexes i
    LEFT JOIN (
      SELECT
        document_key,
        source_type,
        COUNT(*) AS chunkCount,
        COALESCE(SUM(LENGTH(CAST(text AS BLOB))), 0) AS textBytes
      FROM rag_chunks
      GROUP BY document_key, source_type
    ) c ON c.document_key = i.document_key AND c.source_type = i.source_type
    WHERE i.source_type != 'note'
  `).all();

  const quantCache = new Map();
  const orphanPaperIdSet = new Set();
  const orphanDocKeySet = new Set();
  let prunedIndexCount = 0;
  let prunedChunkCount = 0;
  let estimatedReclaimableBytes = 0;

  for (const row of indexRows) {
    const docKey = cleanString(row.documentKey);
    if (!docKey || isNonLibraryDocumentKey(docKey)) continue;
    const paperId = canonicalPaperId(docKey);
    if (!paperId || activeSet.has(paperId)) continue;

    orphanPaperIdSet.add(paperId);
    orphanDocKeySet.add(docKey);
    prunedIndexCount += 1;
    const chunkCount = Number(row.chunkCount) || 0;
    const bytesPerVec = vectorBytesPerRow(db, row.dimension, quantCache);
    prunedChunkCount += chunkCount;
    estimatedReclaimableBytes += estimateSourcePayloadBytes(row.textBytes, chunkCount, bytesPerVec);
  }

  // Also check rag_chunks / rag_chunk_xrefs / rag_documents / rag_nodes / rag_document_vectors / staging for dangling keys without rag_indexes rows.
  const xrefsTablePresent = hasChunkXrefsTable(db);
  const documentsTablePresent = hasRagDocumentsTable(db);
  const nodesTablePresent = hasRagNodesTable(db);
  const nodesFtsTablePresent = hasRagNodesFtsTable(db);
  const summaryCacheTablePresent = hasSummaryCacheTable(db);
  const danglingTables = [
    "SELECT DISTINCT document_key AS documentKey FROM rag_chunks WHERE source_type != 'note'",
    ...(xrefsTablePresent ? [`SELECT DISTINCT document_key AS documentKey FROM ${XREF_TABLE_NAME} WHERE source_type != 'note'`] : []),
    ...(documentsTablePresent ? [`SELECT DISTINCT document_key AS documentKey FROM ${RAG_DOCUMENTS_TABLE_NAME} WHERE source_type != 'note'`] : []),
    ...(nodesTablePresent ? [`SELECT DISTINCT document_key AS documentKey FROM ${RAG_NODES_TABLE_NAME} WHERE source_type != 'note'`] : []),
    ...(summaryCacheTablePresent ? [`SELECT DISTINCT document_key AS documentKey FROM ${RAG_NODE_SUMMARY_CACHE_TABLE_NAME} WHERE source_type != 'note'`] : []),
    'SELECT DISTINCT document_key AS documentKey FROM rag_document_vectors',
    "SELECT DISTINCT document_key AS documentKey FROM rag_index_staging WHERE source_type != 'note'",
    "SELECT DISTINCT document_key AS documentKey FROM rag_index_staging_meta WHERE source_type != 'note'",
  ];
  for (const sql of danglingTables) {
    for (const row of db.prepare(sql).all()) {
      const docKey = cleanString(row.documentKey);
      if (!docKey || isNonLibraryDocumentKey(docKey) || orphanDocKeySet.has(docKey)) continue;
      const paperId = canonicalPaperId(docKey);
      if (!paperId || activeSet.has(paperId)) continue;
      orphanPaperIdSet.add(paperId);
      orphanDocKeySet.add(docKey);
      const chunkStats = db.prepare(`
        SELECT COUNT(*) AS chunkCount, COALESCE(SUM(LENGTH(CAST(text AS BLOB))), 0) AS textBytes
        FROM rag_chunks WHERE document_key = ? AND source_type != 'note'
      `).get(docKey);
      const extraChunks = Number(chunkStats?.chunkCount) || 0;
      prunedChunkCount += extraChunks;
      estimatedReclaimableBytes += estimateSourcePayloadBytes(chunkStats?.textBytes, extraChunks, 0);
    }
  }

  const orphanDocumentKeys = [...orphanDocKeySet].sort();
  const orphanPaperIds = [...orphanPaperIdSet].sort();
  let prunedXrefCount = 0;
  let prunedDocumentMetaCount = 0;
  let prunedNodeCount = 0;

  if (xrefsTablePresent && orphanDocumentKeys.length > 0) {
    const countXrefStmt = db.prepare(
      `SELECT COUNT(*) AS count FROM ${XREF_TABLE_NAME} WHERE document_key = ? AND source_type != 'note'`,
    );
    for (const docKey of orphanDocumentKeys) {
      prunedXrefCount += Number(countXrefStmt.get(docKey)?.count) || 0;
    }
  }
  if (documentsTablePresent && orphanDocumentKeys.length > 0) {
    const countDocStmt = db.prepare(
      `SELECT COUNT(*) AS count FROM ${RAG_DOCUMENTS_TABLE_NAME} WHERE document_key = ? AND source_type != 'note'`,
    );
    for (const docKey of orphanDocumentKeys) {
      prunedDocumentMetaCount += Number(countDocStmt.get(docKey)?.count) || 0;
    }
  }
  if (nodesTablePresent && orphanDocumentKeys.length > 0) {
    const countNodeStmt = db.prepare(
      `SELECT COUNT(*) AS count FROM ${RAG_NODES_TABLE_NAME} WHERE document_key = ? AND source_type != 'note'`,
    );
    for (const docKey of orphanDocumentKeys) {
      prunedNodeCount += Number(countNodeStmt.get(docKey)?.count) || 0;
    }
  }

  if (!dryRun && orphanDocumentKeys.length > 0) {
    withTransaction(db, () => {
      for (const docKey of orphanDocumentKeys) {
        deleteDocumentSourceData(db, docKey, 'mineru-markdown');
        deleteDocumentSourceData(db, docKey, 'pdf-text');
        if (xrefsTablePresent) {
          db.prepare(`DELETE FROM ${XREF_TABLE_NAME} WHERE document_key = ? AND source_type != 'note'`).run(docKey);
        }
        if (nodesTablePresent) {
          if (nodesFtsTablePresent) {
            db.prepare(
              `DELETE FROM ${RAG_NODES_FTS_TABLE_NAME}
               WHERE rowid IN (
                 SELECT rowid FROM ${RAG_NODES_TABLE_NAME}
                 WHERE document_key = ? AND source_type != 'note'
               )`,
            ).run(docKey);
          }
          db.prepare(`DELETE FROM ${RAG_NODES_TABLE_NAME} WHERE document_key = ? AND source_type != 'note'`).run(docKey);
        }
        if (documentsTablePresent) {
          db.prepare(`DELETE FROM ${RAG_DOCUMENTS_TABLE_NAME} WHERE document_key = ? AND source_type != 'note'`).run(docKey);
        }
        if (summaryCacheTablePresent) {
          deleteNodeSummaryCacheForDocument(db, docKey, null);
        }
        db.prepare("DELETE FROM rag_index_staging WHERE document_key = ? AND source_type != 'note'").run(docKey);
        db.prepare("DELETE FROM rag_index_staging_meta WHERE document_key = ? AND source_type != 'note'").run(docKey);
        db.prepare('DELETE FROM rag_document_vectors WHERE document_key = ?').run(docKey);
      }
    });
  }

  return {
    dryRun,
    orphanPaperIds,
    orphanDocumentKeys,
    prunedIndexCount,
    prunedChunkCount,
    prunedXrefCount,
    prunedDocumentMetaCount,
    prunedNodeCount,
    estimatedReclaimableBytes,
    freedBytes: dryRun ? 0 : estimatedReclaimableBytes,
  };
}

/**
 * RAG-05 + FEAT-01: Detailed storage audit breakdown across active, paused (ADR-0003),
 * dual-source, orphan, sparse vec0 holes, WAL, freelist, vector quantization metadata,
 * and per-paper top sizes.
 */
function computeDetailedStorageStats(db, databasePath, options = {}) {
  const fileBytes = getFileSizeSafe(databasePath);
  const walBytes = getFileSizeSafe(`${databasePath}-wal`) + getFileSizeSafe(`${databasePath}-shm`);
  const totalBytes = fileBytes + walBytes;
  const pageSize = Number(db.prepare('PRAGMA page_size').get()?.page_size) || 0;
  const freelistCount = Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count) || 0;
  const freelistBytes = pageSize * freelistCount;

  const dimensions = knownVectorDimensions(db);
  const tableInfos = [];
  const quantByDim = new Map();
  let sparseHoleBytes = 0;
  let totalAllocatedSlots = 0;
  let totalEmptySlots = 0;
  let estimatedInt8SavingsBytes = 0;
  let hasFloat32 = false;
  let hasInt8 = false;
  let primaryDimension = null;
  let primarySlots = -1;
  let tableNeedsCompaction = false;

  for (const dimension of dimensions) {
    const info = inspectVectorTableSparsity(db, dimension);
    quantByDim.set(dimension, info.quantization);
    tableInfos.push({
      dimension: info.dimension,
      tableName: info.tableName,
      quantization: info.quantization,
      chunkSize: info.chunkSize,
      legacyPartitionSchema: info.legacyPartitionSchema,
      liveSlots: info.liveSlots,
      allocatedSlots: info.allocatedSlots,
      sparseHoleRatio: info.sparseHoleRatio,
      sparseHoleBytes: info.sparseHoleBytes,
    });
    sparseHoleBytes += info.sparseHoleBytes;
    totalAllocatedSlots += info.allocatedSlots;
    totalEmptySlots += info.emptySlots;
    if (info.quantization === 'int8') {
      hasInt8 = true;
    } else {
      hasFloat32 = true;
      estimatedInt8SavingsBytes += info.liveSlots * info.dimension * 3;
    }
    if (info.liveSlots > primarySlots || (info.liveSlots === primarySlots && dimension > (primaryDimension ?? 0))) {
      primarySlots = info.liveSlots;
      primaryDimension = dimension;
    }
    if (
      info.legacyPartitionSchema ||
      info.chunkSize !== VECTOR_TABLE_CHUNK_SIZE ||
      (info.liveSlots === 0 && info.allocatedSlots > 0) ||
      (info.sparseHoleRatio > DEFAULT_COMPACT_SPARSE_THRESHOLD && info.canShrinkChunks)
    ) {
      tableNeedsCompaction = true;
    }
  }

  const sparseHoleRatio = totalAllocatedSlots > 0 ? totalEmptySlots / totalAllocatedSlots : 0;
  const quantization = !hasFloat32 && !hasInt8
    ? 'none'
    : hasFloat32 && hasInt8
      ? 'mixed'
      : hasInt8
        ? 'int8'
        : 'float32';

  const hasActiveList = Array.isArray(options?.activePaperIds);
  const activeSet = hasActiveList
    ? new Set(options.activePaperIds.map(canonicalPaperId).filter(Boolean))
    : null;
  const pausedSet = Array.isArray(options?.pausedPaperIds)
    ? new Set(options.pausedPaperIds.map(canonicalPaperId).filter(Boolean))
    : new Set();
  const topN = Math.max(1, Math.min(100, Math.trunc(Number(options?.topN) || 10)));

  const rows = db.prepare(`
    SELECT
      i.document_key AS documentKey,
      i.source_type AS sourceType,
      i.title AS title,
      i.status AS status,
      i.embedding_dimension AS dimension,
      COALESCE(c.chunkCount, 0) AS chunkCount,
      COALESCE(c.textBytes, 0) AS textBytes
    FROM rag_indexes i
    LEFT JOIN (
      SELECT
        document_key,
        source_type,
        COUNT(*) AS chunkCount,
        COALESCE(SUM(LENGTH(CAST(text AS BLOB))), 0) AS textBytes
      FROM rag_chunks
      GROUP BY document_key, source_type
    ) c ON c.document_key = i.document_key AND c.source_type = i.source_type
  `).all();

  let activeBytes = 0;
  let pausedBytes = 0;
  let pausedPaperCount = 0;
  let dualSourceBytes = 0;
  let dualSourceCount = 0;
  let orphanBytes = 0;
  let orphanCount = 0;
  let orphanPaperCount = 0;

  /** @type {Map<string, any>} */
  const papers = new Map();

  for (const row of rows) {
    const docKey = cleanString(row.documentKey);
    const sourceType = cleanString(row.sourceType);
    const chunkCount = Number(row.chunkCount) || 0;
    const bytesPerVec = vectorBytesPerRow(db, row.dimension, quantByDim);
    const bytes = estimateSourcePayloadBytes(row.textBytes, chunkCount, bytesPerVec);

    if (sourceType === 'note') {
      activeBytes += bytes;
      continue;
    }

    const paperId = canonicalPaperId(docKey) || docKey;
    let entry = papers.get(paperId);
    if (!entry) {
      entry = {
        paperId,
        documentKey: docKey,
        title: cleanString(row.title) || paperId,
        bytes: 0,
        mineruReady: false,
        pdfTextBytes: 0,
        hasPdfText: false,
        chunkCount: 0,
        indexRowCount: 0,
        sourceTypes: new Set(),
        isNonLibrary: isNonLibraryDocumentKey(docKey),
      };
      papers.set(paperId, entry);
    }

    if (cleanString(row.title) && (!entry.title || entry.title === entry.paperId)) {
      entry.title = cleanString(row.title);
    }
    entry.bytes += bytes;
    entry.chunkCount += chunkCount;
    entry.indexRowCount += 1;
    entry.sourceTypes.add(sourceType);
    if (sourceType === 'mineru-markdown' && row.status === 'ready') {
      entry.mineruReady = true;
    }
    if (sourceType === 'pdf-text') {
      entry.hasPdfText = true;
      entry.pdfTextBytes += bytes;
    }
  }

  const topPaperCandidates = [];
  for (const entry of papers.values()) {
    const isOrphan = Boolean(activeSet && !entry.isNonLibrary && !activeSet.has(entry.paperId));
    const isPaused = !isOrphan && pausedSet.has(entry.paperId);
    const hasDualSource = entry.mineruReady && entry.hasPdfText;

    if (isOrphan) {
      orphanBytes += entry.bytes;
      orphanCount += entry.indexRowCount;
      orphanPaperCount += 1;
    } else if (isPaused) {
      pausedBytes += entry.bytes;
      pausedPaperCount += 1;
    } else if (hasDualSource) {
      dualSourceCount += 1;
      dualSourceBytes += entry.pdfTextBytes;
      activeBytes += Math.max(0, entry.bytes - entry.pdfTextBytes);
    } else {
      activeBytes += entry.bytes;
    }

    topPaperCandidates.push({
      paperId: entry.paperId,
      documentKey: entry.documentKey,
      title: entry.title,
      bytes: entry.bytes,
      ragBytes: entry.bytes,
      chunkCount: entry.chunkCount,
      sourceTypes: [...entry.sourceTypes].sort(),
      hasDualSource,
      paused: isPaused,
      orphan: isOrphan,
    });
  }

  topPaperCandidates.sort((left, right) =>
    right.bytes - left.bytes || left.paperId.localeCompare(right.paperId),
  );
  const topPapers = topPaperCandidates.slice(0, topN);

  const rawReclaimable = freelistBytes + orphanBytes + dualSourceBytes + sparseHoleBytes;
  const reclaimableBytes = totalBytes > 0 ? Math.min(totalBytes, rawReclaimable) : rawReclaimable;
  const needsCompaction = tableNeedsCompaction || freelistBytes >= Math.max(1024 * 1024, Math.floor(fileBytes * 0.15));

  let xrefCount = 0;
  let xrefBytes = 0;
  if (hasChunkXrefsTable(db)) {
    try {
      const xrefAgg = db.prepare(`
        SELECT
          COUNT(*) AS count,
          COALESCE(SUM(
            LENGTH(CAST(document_key AS BLOB)) +
            LENGTH(CAST(source_type AS BLOB)) +
            LENGTH(CAST(target_kind AS BLOB)) +
            LENGTH(CAST(target_label AS BLOB)) +
            32
          ), 0) AS estBytes
        FROM ${XREF_TABLE_NAME}
      `).get();
      xrefCount = Number(xrefAgg?.count) || 0;
      xrefBytes = Number(xrefAgg?.estBytes) || 0;
    } catch {
      xrefCount = 0;
      xrefBytes = 0;
    }
  }

  let documentMetaCount = 0;
  let nodeCount = 0;
  let nodeSummaryCount = 0;
  if (hasRagDocumentsTable(db)) {
    try {
      documentMetaCount = Number(
        db.prepare(`SELECT COUNT(*) AS count FROM ${RAG_DOCUMENTS_TABLE_NAME}`).get()?.count,
      ) || 0;
    } catch {
      documentMetaCount = 0;
    }
  }
  if (hasRagNodesTable(db)) {
    try {
      const nodeAgg = db.prepare(`
        SELECT
          COUNT(*) AS nodeCount,
          COALESCE(SUM(CASE WHEN summary_text IS NOT NULL AND TRIM(summary_text) != '' THEN 1 ELSE 0 END), 0) AS nodeSummaryCount
        FROM ${RAG_NODES_TABLE_NAME}
      `).get();
      nodeCount = Number(nodeAgg?.nodeCount) || 0;
      nodeSummaryCount = Number(nodeAgg?.nodeSummaryCount) || 0;
    } catch {
      nodeCount = 0;
      nodeSummaryCount = 0;
    }
  }

  const ftsRebuild = getFtsRebuildStatus(db);

  return {
    fileBytes,
    walBytes,
    totalBytes,
    freelistBytes,
    reclaimableBytes,
    activeBytes,
    pausedBytes,
    pausedPaperCount,
    dualSourceBytes,
    dualSourceCount,
    orphanBytes,
    orphanCount,
    orphanPaperCount,
    sparseHoleBytes,
    sparseHoleRatio,
    xrefCount,
    xrefBytes,
    documentMetaCount,
    nodeCount,
    nodeSummaryCount,
    ftsRebuild,
    needsCompaction,
    vectorInfo: {
      dimensions,
      primaryDimension,
      quantization,
      int8Supported: true,
      estimatedInt8SavingsBytes,
      tables: tableInfos,
    },
    topPapers,
  };
}

function compactStorage(db, databasePath, compactOptions = {}) {
  const dryRun = compactOptions?.dryRun === true;
  const force = compactOptions?.force === true;
  const skipVacuum = compactOptions?.skipVacuum === true;
  const beforeMain = getFileSizeSafe(databasePath);
  const beforeWal = getFileSizeSafe(`${databasePath}-wal`) +
    getFileSizeSafe(`${databasePath}-shm`);
  const before = beforeMain + beforeWal;
  const pageSize = Number(db.prepare('PRAGMA page_size').get()?.page_size) || 0;
  const freelistBytes = pageSize * (Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count) || 0);
  const dimensions = knownVectorDimensions(db);

  if (!dryRun && compactOptions?.skipDiskSpaceCheck !== true) {
    const multiplier = Number.isFinite(Number(compactOptions?.minFreeBytesMultiplier))
      ? Math.max(0.5, Number(compactOptions.minFreeBytesMultiplier))
      : DEFAULT_COMPACT_FREE_SPACE_MULTIPLIER;
    const requiredBytes = Math.ceil(beforeMain * multiplier);
    assertSufficientDiskSpaceForCompaction(databasePath, requiredBytes, compactOptions);
  }

  const tables = [];
  let anyRepacked = false;
  for (const dimension of dimensions) {
    const tableResult = compactVectorTable(db, dimension, {
      ...compactOptions,
      // Disk headroom already checked once for the full compaction + VACUUM above.
      skipDiskSpaceCheck: true,
    });
    tables.push(tableResult);
    if (!tableResult.skipped) anyRepacked = true;
  }

  const shouldVacuum = !dryRun && !skipVacuum && (force || anyRepacked || freelistBytes > 0 || beforeWal > 0);
  if (shouldVacuum) {
    compactDatabase(db);
  }

  const afterMain = getFileSizeSafe(databasePath);
  const afterWal = getFileSizeSafe(`${databasePath}-wal`) +
    getFileSizeSafe(`${databasePath}-shm`);
  const after = dryRun ? before : (afterMain + afterWal);
  const skipped = !anyRepacked && !shouldVacuum;

  return {
    dryRun,
    beforeBytes: before,
    afterBytes: after,
    freedBytes: Math.max(0, before - after),
    skipped,
    tables,
  };
}

function migrateVectorQuantization(db, databasePath, migrateOptions = {}) {
  const targetQuantization = normalizeVectorQuantization(
    migrateOptions?.targetQuantization,
    'int8',
  );
  const dryRun = migrateOptions?.dryRun === true;
  const vacuum = migrateOptions?.vacuum !== false;
  const beforeMain = getFileSizeSafe(databasePath);
  const beforeWal = getFileSizeSafe(`${databasePath}-wal`) +
    getFileSizeSafe(`${databasePath}-shm`);
  const before = beforeMain + beforeWal;
  const knownDims = knownVectorDimensions(db);
  const requestedDims = Array.isArray(migrateOptions?.dimensions) && migrateOptions.dimensions.length > 0
    ? migrateOptions.dimensions.map(normalizeVectorDimension).filter((dim) => knownDims.includes(dim))
    : knownDims;

  let estimatedSavingsBytes = 0;
  let needsWork = false;
  const planTables = [];
  for (const dim of requestedDims) {
    const sparsity = inspectVectorTableSparsity(db, dim);
    const alreadyTarget = sparsity.quantization === targetQuantization;
    if (!alreadyTarget) {
      needsWork = true;
      if (sparsity.quantization === 'float32' && targetQuantization === 'int8') {
        estimatedSavingsBytes += sparsity.liveSlots * dim * 3;
      }
    }
    planTables.push({ dim, sparsity, alreadyTarget });
  }

  if (dryRun) {
    return {
      dryRun: true,
      targetQuantization,
      migratedDimensions: planTables.filter((item) => !item.alreadyTarget).map((item) => item.dim),
      skippedDimensions: planTables.filter((item) => item.alreadyTarget).map((item) => item.dim),
      migratedRows: planTables.reduce((sum, item) => sum + (item.alreadyTarget ? 0 : item.sparsity.liveSlots), 0),
      beforeBytes: before,
      afterBytes: before,
      estimatedSavingsBytes,
      freedBytes: 0,
      tables: planTables.map((item) => ({
        dimension: item.dim,
        fromQuantization: item.sparsity.quantization,
        toQuantization: targetQuantization,
        skipped: item.alreadyTarget,
        rows: item.alreadyTarget ? 0 : item.sparsity.liveSlots,
      })),
    };
  }

  if (needsWork && migrateOptions?.skipDiskSpaceCheck !== true) {
    const multiplier = Number.isFinite(Number(migrateOptions?.minFreeBytesMultiplier))
      ? Math.max(0.5, Number(migrateOptions.minFreeBytesMultiplier))
      : DEFAULT_COMPACT_FREE_SPACE_MULTIPLIER;
    assertSufficientDiskSpaceForCompaction(
      databasePath,
      Math.ceil(beforeMain * multiplier),
      migrateOptions,
    );
  }

  const migratedDimensions = [];
  const skippedDimensions = [];
  const tables = [];
  let migratedRows = 0;

  for (const item of planTables) {
    if (item.alreadyTarget) {
      skippedDimensions.push(item.dim);
      tables.push({
        dimension: item.dim,
        fromQuantization: item.sparsity.quantization,
        toQuantization: targetQuantization,
        skipped: true,
        rows: 0,
      });
      continue;
    }
    const result = compactVectorTable(db, item.dim, {
      ...migrateOptions,
      targetQuantization,
      force: true,
      skipDiskSpaceCheck: true,
    });
    migratedDimensions.push(item.dim);
    migratedRows += result.rows;
    tables.push({
      dimension: item.dim,
      fromQuantization: item.sparsity.quantization,
      toQuantization: targetQuantization,
      skipped: false,
      rows: result.rows,
    });
  }

  if (!Array.isArray(migrateOptions?.dimensions) || migrateOptions.dimensions.length === 0) {
    writeStoreMeta(db, DEFAULT_QUANTIZATION_META_KEY, targetQuantization);
  }

  if (vacuum && migratedDimensions.length > 0) {
    compactDatabase(db);
  }

  const after = getFileSizeSafe(databasePath) +
    getFileSizeSafe(`${databasePath}-wal`) +
    getFileSizeSafe(`${databasePath}-shm`);

  return {
    dryRun: false,
    targetQuantization,
    migratedDimensions,
    skippedDimensions,
    migratedRows,
    beforeBytes: before,
    afterBytes: after,
    estimatedSavingsBytes,
    freedBytes: Math.max(0, before - after),
    tables,
  };
}

module.exports = {
  DEFAULT_FAILED_REBUILD_STAGING_MAX_AGE_MS,
  DEFAULT_ORPHAN_STAGING_MAX_AGE_MS,
  DEFAULT_RAG_SOURCE_MODE,
  LEXICAL_INDEX_BATCH_SIZE,
  LEXICAL_ONLY_MODEL_KEY,
  MAX_AGENT_LOG_STRING_LENGTH,
  MAX_STALE_TEXT_INDEX_CACHE_ENTRIES,
  RAG_SOURCE_MODES,
  STAGED_COMMIT_BATCH_SIZE,
  attachChunkVectors,
  backfillDocumentVectors,
  compactStorage,
  computeChunkContentHash,
  computeDetailedStorageStats,
  countChunks,
  countVectorizedChunks,
  decodeEmbeddingValue,
  deleteDocumentSourceData,
  deleteVectorRowsByIds,
  documentVectorBackfillStatus,
  ensureDocumentStructure,
  evictSupersededPdfTextOnMineruReady,
  finalizeDocumentIndex,
  getDocumentIndexStatus,
  getStatus,
  indexDocument,
  indexDocumentLexical,
  indexedSourceRows,
  isHybridRagSourceMode,
  isNonLibraryDocumentKey,
  listIndexStatuses,
  listIndexedChunkIds,
  migrateFromLibraryRagIndexes,
  migrateVectorQuantization,
  normalizeBoundedString,
  normalizeChunk,
  normalizeLexicalChunk,
  normalizeDocumentKey,
  normalizeNonNegativeInteger,
  normalizeNullableInteger,
  normalizeRagSourceMode,
  normalizeRequiredString,
  normalizeSourceType,
  cleanupOrphanStaging,
  commitStagedRebuild,
  computeChunkSectionWeight,
  discardStagedRebuild,
  drainBackgroundFtsRebuild,
  failStagedRebuild,
  getFtsRebuildStatus,
  getStagingMeta,
  maybeKickoffBackgroundFtsRebuild,
  parseStoredSectionPath,
  parseStructureBackfillCursor,
  prepareFtsWriters,
  prepareStagedRebuild,
  pruneOrphanRagIndexes,
  rebuildAllDocumentVectors,
  rebuildDocumentChunkXrefs,
  rebuildDocumentVectors,
  reclaimSupersededPdfText,
  refreshDocumentStructure,
  removeDocumentIndex,
  removeNoteIndex,
  reportFailure,
  resolveChunkContentHash,
  rowToDocumentStructureMeta,
  rowToStatus,
  saveDocumentOverview,
  saveNodeSummariesBatch,
  saveNodeSummary,
  scheduleBackgroundFtsRebuild,
  setDocumentLongDocOverride,
  stageEmbeddedChunks,
  stageReusedChunks,
  staleTextIndexCache,
  stampIndexExtractorVersion,
  stepBackgroundFtsRebuild,
  runBoundedVectorBackfill,
  selectPrimaryDocumentSourceType,
  stepDocumentVectorBackfill,
  stepDocumentStructureBackfill,
  toFloat32Array,
  upsertDocumentStructure,
  upsertStatus,
  validateEmbedding,
};
