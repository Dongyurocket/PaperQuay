const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync, sqlStringLiteral } = require('../nodeSqlite.cjs');
const { toError } = require('../textUtils.cjs');
const { normalizeTextForSearch } = require('../../../src/shared/typographyNormalize.cjs');
const {
  CJK_FTS_NORM_VERSION,
  extractSectionFromMetadataHeader,
  normalizeBodyForFts,
  normalizeSectionPathForFts,
} = require('../../../src/shared/cjkFtsTokenizer.cjs');
const { loadSqliteVec } = require('../../shared/sqliteVec.cjs');

const MAX_VECTOR_DIMENSION = 32768;
const DEFAULT_VECTOR_QUANTIZATION = 'float32';
const SUPPORTED_VECTOR_QUANTIZATIONS = new Set(['float32', 'int8']);
const DEFAULT_COMPACT_SPARSE_THRESHOLD = 0.20;
const DEFAULT_COMPACT_FREE_SPACE_MULTIPLIER = 1.5;
const VECTOR_QUANTIZATION_META_PREFIX = 'rag_vec_quantization_';
const DEFAULT_QUANTIZATION_META_KEY = 'rag_default_quantization';
const FTS_NORM_VERSION = CJK_FTS_NORM_VERSION;
const XREF_TABLE_NAME = 'rag_chunk_xrefs';
const RAG_DOCUMENTS_TABLE_NAME = 'rag_documents';
const RAG_NODES_TABLE_NAME = 'rag_nodes';
const RAG_NODES_FTS_TABLE_NAME = 'rag_nodes_fts';
const RAG_NODE_SUMMARY_CACHE_TABLE_NAME = 'rag_node_summary_cache';

function normalizeVectorQuantization(value, fallback = DEFAULT_VECTOR_QUANTIZATION) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  const normalized = String(value).trim().toLowerCase();
  if (!SUPPORTED_VECTOR_QUANTIZATIONS.has(normalized)) {
    throw new Error(`Unsupported RAG vector quantization: ${value}`);
  }
  return /** @type {'float32' | 'int8'} */ (normalized);
}

/**
 * Per-vector symmetric absmax scalar quantization to int8 (`[-127, 127]`).
 * Cosine distance is invariant to positive scalar scaling, so scaling each vector
 * by `127 / max(|v_i|)` preserves full 8-bit precision even at 4096 dimensions
 * without storing per-row scale metadata.
 *
 * @param {ArrayLike<number>} vector
 * @returns {Int8Array}
 */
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

/**
 * Convert stored int8 vector bytes back into a unit-normalized Float32Array
 * (used for document-level pooling, staged chunk reuse, or migrating back to float32).
 *
 * @param {Int8Array | Uint8Array | Buffer} bytes
 * @param {number} dimension
 * @returns {Float32Array | null}
 */
function dequantizeInt8ToFloat32(bytes, dimension) {
  if (!bytes || bytes.byteLength !== dimension) {
    return null;
  }
  const signed = bytes instanceof Int8Array
    ? bytes
    : new Int8Array(bytes.buffer, bytes.byteOffset, dimension);
  const output = new Float32Array(dimension);
  let normSq = 0;
  for (let index = 0; index < dimension; index += 1) {
    const value = signed[index] / 127;
    output[index] = value;
    normSq += value * value;
  }
  if (normSq > 1e-18) {
    const invNorm = 1 / Math.sqrt(normSq);
    for (let index = 0; index < dimension; index += 1) {
      output[index] *= invNorm;
    }
  }
  return output;
}

function normalizeVectorDimension(value) {
  const dimension = Number(value);
  if (!Number.isSafeInteger(dimension) || dimension < 1 || dimension > MAX_VECTOR_DIMENSION) {
    throw new Error(`Unsupported RAG embedding dimension: ${value}`);
  }
  return dimension;
}

function vectorTableName(dimension) {
  return `rag_vec_${normalizeVectorDimension(dimension)}`;
}

function createSchema(db) {
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;
    PRAGMA cache_size = -32768;

    CREATE TABLE IF NOT EXISTS rag_indexes (
      document_key TEXT NOT NULL,
      source_type TEXT NOT NULL,
      title TEXT,
      source_signature TEXT NOT NULL,
      embedding_model_key TEXT NOT NULL,
      embedding_dimension INTEGER NOT NULL,
      total_chunk_count INTEGER NOT NULL,
      chunk_count INTEGER NOT NULL,
      indexed_chunk_count INTEGER NOT NULL,
      indexed_at INTEGER NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'ready', 'failed')),
      last_error TEXT,
      failed_at INTEGER,
      retry_after_ms INTEGER,
      cooldown_until INTEGER,
      lexical_ready_at INTEGER,
      PRIMARY KEY (document_key, source_type)
    );

    CREATE TABLE IF NOT EXISTS rag_index_staging_meta (
      document_key TEXT NOT NULL,
      source_type TEXT NOT NULL,
      source_signature TEXT NOT NULL,
      embedding_model_key TEXT NOT NULL,
      extractor_version TEXT,
      total_chunk_count INTEGER NOT NULL,
      started_at INTEGER NOT NULL,
      PRIMARY KEY (document_key, source_type)
    );

    CREATE TABLE IF NOT EXISTS rag_index_staging (
      document_key TEXT NOT NULL,
      source_type TEXT NOT NULL,
      chunk_id TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      page_index INTEGER,
      block_id TEXT,
      text TEXT NOT NULL,
      generation_id TEXT NOT NULL DEFAULT '',
      section_id TEXT,
      section_path TEXT,
      start_offset INTEGER,
      end_offset INTEGER,
      text_version TEXT,
      content_hash TEXT,
      embedding BLOB,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (document_key, source_type, chunk_id)
    );

    CREATE INDEX IF NOT EXISTS idx_rag_index_staging_order
      ON rag_index_staging (document_key, source_type, chunk_index, chunk_id);

    CREATE TABLE IF NOT EXISTS rag_chunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      document_key TEXT NOT NULL,
      source_type TEXT NOT NULL,
      chunk_id TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      page_index INTEGER,
      block_id TEXT,
      text TEXT NOT NULL,
      generation_id TEXT NOT NULL DEFAULT '',
      section_id TEXT,
      section_path TEXT,
      start_offset INTEGER,
      end_offset INTEGER,
      text_version TEXT,
      content_hash TEXT,
      node_id TEXT,
      UNIQUE (document_key, source_type, chunk_id)
    );

    CREATE INDEX IF NOT EXISTS idx_rag_chunks_document_source
      ON rag_chunks (document_key, source_type, chunk_index);

    CREATE TABLE IF NOT EXISTS rag_chunk_xrefs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      document_key TEXT NOT NULL,
      source_type TEXT NOT NULL,
      src_chunk_id INTEGER NOT NULL,
      target_kind TEXT NOT NULL,
      target_label TEXT NOT NULL,
      target_chunk_id INTEGER NOT NULL,
      UNIQUE(document_key, source_type, src_chunk_id, target_kind, target_label, target_chunk_id)
    );

    CREATE INDEX IF NOT EXISTS idx_rag_chunk_xrefs_src
      ON rag_chunk_xrefs (document_key, source_type, src_chunk_id);

    CREATE INDEX IF NOT EXISTS idx_rag_chunk_xrefs_target
      ON rag_chunk_xrefs (document_key, source_type, target_chunk_id);

    CREATE TABLE IF NOT EXISTS rag_vec_dimensions (
      dimension INTEGER PRIMARY KEY
    );

    CREATE TABLE IF NOT EXISTS rag_store_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    -- 文档级平均向量缓存：listDocumentSimilarities 只读本表，
    -- 避免每次全量解码 rag_chunks 的全部 chunk 向量。
    -- embedding_model_key 参与主键：更换模型后不能把同维度的不同模型向量混在一起。
    CREATE TABLE IF NOT EXISTS rag_document_vectors (
      document_key TEXT NOT NULL,
      dimension INTEGER NOT NULL,
      embedding_model_key TEXT NOT NULL,
      embedding BLOB NOT NULL,
      chunk_count INTEGER NOT NULL,
      source_types_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (document_key, dimension, embedding_model_key)
    );

    CREATE TABLE IF NOT EXISTS agent_runs (
      run_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      status TEXT NOT NULL CHECK (status IN ('running', 'done', 'error', 'aborted', 'paused')),
      model TEXT,
      preset_id TEXT,
      instruction TEXT,
      prompt_tokens INTEGER NOT NULL DEFAULT 0,
      completion_tokens INTEGER NOT NULL DEFAULT 0,
      turns INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS agent_run_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL,
      ts INTEGER NOT NULL,
      kind TEXT NOT NULL,
      payload TEXT NOT NULL,
      FOREIGN KEY (run_id) REFERENCES agent_runs(run_id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_agent_runs_session_started
      ON agent_runs (session_id, started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_agent_run_events_run
      ON agent_run_events (run_id, id);
  `);
  ensureChunkMappingColumns(db);
  ensureChunkXrefsSchema(db);
  ensureLongDocStructureSchema(db);
  ensureStagingColumns(db);
  ensureIndexMetadataColumns(db);
  ensureDocumentVectorModelKey(db);
}

function hasRagDocumentsTable(db) {
  try {
    return Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(RAG_DOCUMENTS_TABLE_NAME),
    );
  } catch {
    return false;
  }
}

function hasRagNodesTable(db) {
  try {
    return Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(RAG_NODES_TABLE_NAME),
    );
  } catch {
    return false;
  }
}

function hasRagNodesFtsTable(db) {
  try {
    return Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(RAG_NODES_FTS_TABLE_NAME),
    );
  } catch {
    return false;
  }
}

function hasSummaryCacheTable(db) {
  try {
    return Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(RAG_NODE_SUMMARY_CACHE_TABLE_NAME),
    );
  } catch {
    return false;
  }
}

function ensureLongDocStructureSchema(db) {
  const chunkColumns = getTableColumns(db, 'rag_chunks');
  if (chunkColumns.size > 0) {
    if (!chunkColumns.has('node_id')) {
      db.exec('ALTER TABLE rag_chunks ADD COLUMN node_id TEXT');
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_rag_chunks_doc_node
        ON rag_chunks (document_key, source_type, node_id, chunk_index);
    `);
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS ${RAG_DOCUMENTS_TABLE_NAME} (
      document_key TEXT NOT NULL,
      source_type TEXT NOT NULL,
      page_count INTEGER NOT NULL DEFAULT 0,
      heading_count INTEGER NOT NULL DEFAULT 0,
      total_chunk_count INTEGER NOT NULL DEFAULT 0,
      doc_type TEXT NOT NULL DEFAULT 'paper',
      is_long_document INTEGER NOT NULL DEFAULT 0,
      long_doc_override INTEGER,
      outline_preferred INTEGER NOT NULL DEFAULT 0,
      structure_source TEXT NOT NULL DEFAULT 'synthetic',
      structure_confidence REAL NOT NULL DEFAULT 0.5,
      overview_status TEXT NOT NULL DEFAULT 'none',
      overview_json TEXT,
      overview_model_key TEXT,
      updated_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (document_key, source_type)
    );

    CREATE TABLE IF NOT EXISTS ${RAG_NODES_TABLE_NAME} (
      node_id TEXT NOT NULL,
      document_key TEXT NOT NULL,
      source_type TEXT NOT NULL,
      parent_node_id TEXT,
      depth INTEGER NOT NULL DEFAULT 1,
      ordinal INTEGER NOT NULL DEFAULT 0,
      title TEXT NOT NULL,
      section_path_json TEXT NOT NULL DEFAULT '[]',
      role TEXT NOT NULL DEFAULT 'body',
      page_start INTEGER,
      page_end INTEGER,
      chunk_start INTEGER,
      chunk_end INTEGER,
      chunk_count INTEGER NOT NULL DEFAULT 0,
      token_estimate INTEGER NOT NULL DEFAULT 0,
      summary_text TEXT,
      summary_status TEXT NOT NULL DEFAULT 'none',
      summary_model_key TEXT,
      summary_input_fingerprint TEXT,
      updated_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (document_key, source_type, node_id)
    );

    CREATE INDEX IF NOT EXISTS idx_rag_nodes_parent
      ON ${RAG_NODES_TABLE_NAME} (document_key, source_type, parent_node_id, ordinal);
    CREATE INDEX IF NOT EXISTS idx_rag_nodes_pages
      ON ${RAG_NODES_TABLE_NAME} (document_key, source_type, page_start, page_end);
    CREATE INDEX IF NOT EXISTS idx_rag_nodes_depth
      ON ${RAG_NODES_TABLE_NAME} (document_key, source_type, depth, ordinal);

    CREATE TABLE IF NOT EXISTS ${RAG_NODE_SUMMARY_CACHE_TABLE_NAME} (
      document_key TEXT NOT NULL,
      source_type TEXT NOT NULL,
      unit_fingerprint TEXT NOT NULL,
      model_key TEXT NOT NULL,
      summary_text TEXT NOT NULL,
      summary_json TEXT,
      doc_type TEXT NOT NULL DEFAULT 'paper',
      granularity TEXT NOT NULL DEFAULT 'standard',
      source_signature TEXT NOT NULL DEFAULT '',
      node_id TEXT,
      updated_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (document_key, source_type, unit_fingerprint, model_key)
    );

    CREATE INDEX IF NOT EXISTS idx_rag_node_summary_cache_doc_model
      ON ${RAG_NODE_SUMMARY_CACHE_TABLE_NAME} (document_key, source_type, model_key);
    CREATE INDEX IF NOT EXISTS idx_rag_node_summary_cache_doc_node
      ON ${RAG_NODE_SUMMARY_CACHE_TABLE_NAME} (document_key, source_type, node_id);
  `);

  const nodeColumns = getTableColumns(db, RAG_NODES_TABLE_NAME);
  if (nodeColumns.size > 0 && !nodeColumns.has('summary_input_fingerprint')) {
    db.exec(`ALTER TABLE ${RAG_NODES_TABLE_NAME} ADD COLUMN summary_input_fingerprint TEXT`);
  }

  try {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS ${RAG_NODES_FTS_TABLE_NAME}
        USING fts5(title, section_path, summary_text, tokenize='unicode61 remove_diacritics 2');
      CREATE TRIGGER IF NOT EXISTS rag_nodes_ad AFTER DELETE ON ${RAG_NODES_TABLE_NAME} BEGIN
        DELETE FROM ${RAG_NODES_FTS_TABLE_NAME} WHERE rowid = old.rowid;
      END;
    `);
  } catch (error) {
    console.warn('[paperquay] SQLite FTS5 for rag_nodes_fts is unavailable; outline search will fall back to LIKE.', toError(error));
  }
}

function hasChunkXrefsTable(db) {
  try {
    return Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(XREF_TABLE_NAME),
    );
  } catch {
    return false;
  }
}

function ensureChunkXrefsSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${XREF_TABLE_NAME} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      document_key TEXT NOT NULL,
      source_type TEXT NOT NULL,
      src_chunk_id INTEGER NOT NULL,
      target_kind TEXT NOT NULL,
      target_label TEXT NOT NULL,
      target_chunk_id INTEGER NOT NULL,
      UNIQUE(document_key, source_type, src_chunk_id, target_kind, target_label, target_chunk_id)
    );
    CREATE INDEX IF NOT EXISTS idx_rag_chunk_xrefs_src
      ON ${XREF_TABLE_NAME} (document_key, source_type, src_chunk_id);
    CREATE INDEX IF NOT EXISTS idx_rag_chunk_xrefs_target
      ON ${XREF_TABLE_NAME} (document_key, source_type, target_chunk_id);
  `);
}

function getTableColumns(db, tableName) {
  try {
    return new Set(db.prepare(`PRAGMA table_info(${tableName})`).all().map((row) => row.name));
  } catch {
    return new Set();
  }
}

function ensureStagingColumns(db) {
  const names = getTableColumns(db, 'rag_index_staging');
  if (names.size === 0) return;
  if (!names.has('content_hash')) {
    db.exec('ALTER TABLE rag_index_staging ADD COLUMN content_hash TEXT');
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_rag_index_staging_order
      ON rag_index_staging (document_key, source_type, chunk_index, chunk_id);
  `);
}

/**
 * 旧库的 rag_document_vectors 主键只有 (document_key, dimension)，无法同时保存
 * 不同 embedding 模型的平均向量。整表重建并从 chunk 重新回填，避免几何计算
 * 把不同模型的向量混在一起。
 */
function ensureDocumentVectorModelKey(db) {
  const columns = db.prepare('PRAGMA table_info(rag_document_vectors)').all();
  if (columns.length === 0 || columns.some((row) => row.name === 'embedding_model_key')) {
    return;
  }

  db.exec(`
    ALTER TABLE rag_document_vectors RENAME TO rag_document_vectors_legacy;
    CREATE TABLE rag_document_vectors (
      document_key TEXT NOT NULL,
      dimension INTEGER NOT NULL,
      embedding_model_key TEXT NOT NULL,
      embedding BLOB NOT NULL,
      chunk_count INTEGER NOT NULL,
      source_types_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (document_key, dimension, embedding_model_key)
    );
    DROP TABLE rag_document_vectors_legacy;
    DELETE FROM rag_store_meta
      WHERE key IN (
        'rag_document_vectors_v1',
        'rag_document_vectors_v1_cursor',
        'rag_document_vectors_v2',
        'rag_document_vectors_v2_cursor'
      );
  `);
}

// 索引元数据：抽取器版本决定「待更新」判定；rebuild_error 记录一次失败的暂存重建，
// 保留旧索引可用，等待下次重试。
function ensureIndexMetadataColumns(db) {
  const names = getTableColumns(db, 'rag_indexes');
  const columns = [
    ['extractor_version', 'extractor_version TEXT'],
    ['rebuild_error', 'rebuild_error TEXT'],
    ['rebuild_attempted_at', 'rebuild_attempted_at INTEGER'],
    ['lexical_ready_at', 'lexical_ready_at INTEGER'],
  ];

  for (const [name, definition] of columns) {
    if (!names.has(name)) {
      db.exec(`ALTER TABLE rag_indexes ADD COLUMN ${definition}`);
    }
  }
}

const VECTOR_BACKFILL_META_KEY = 'rag_document_vectors_v2';
const VECTOR_BACKFILL_CURSOR_KEY = 'rag_document_vectors_v2_cursor';
const STRUCTURE_BACKFILL_CURSOR_KEY = 'structure_backfill_cursor_v1';
const VECTOR_BACKFILL_SYNC_LIMIT = 24;

function readStoreMeta(db, key) {
  return db.prepare('SELECT value FROM rag_store_meta WHERE key = ?').get(key)?.value ?? '';
}

function writeStoreMeta(db, key, value) {
  db.prepare(`
    INSERT INTO rag_store_meta (key, value) VALUES (?, ?)
    ON CONFLICT (key) DO UPDATE SET value = excluded.value
  `).run(key, value);
}

function ensureChunkMappingColumns(db) {
  const names = getTableColumns(db, 'rag_chunks');
  const columns = [
    ['generation_id', "generation_id TEXT NOT NULL DEFAULT ''"],
    ['section_id', 'section_id TEXT'],
    ['section_path', 'section_path TEXT'],
    ['start_offset', 'start_offset INTEGER'],
    ['end_offset', 'end_offset INTEGER'],
    ['text_version', 'text_version TEXT'],
    ['content_hash', 'content_hash TEXT'],
    ['node_id', 'node_id TEXT'],
  ];

  for (const [name, definition] of columns) {
    if (!names.has(name)) {
      db.exec(`ALTER TABLE rag_chunks ADD COLUMN ${definition}`);
    }
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_rag_chunks_generation
      ON rag_chunks (document_key, source_type, generation_id, chunk_index);
    CREATE INDEX IF NOT EXISTS idx_rag_chunks_doc_page
      ON rag_chunks (document_key, source_type, page_index, chunk_index);
    CREATE INDEX IF NOT EXISTS idx_rag_chunks_doc_section
      ON rag_chunks (document_key, source_type, section_id, chunk_index);
    CREATE INDEX IF NOT EXISTS idx_rag_chunks_doc_node
      ON rag_chunks (document_key, source_type, node_id, chunk_index);
    CREATE INDEX IF NOT EXISTS idx_rag_chunks_content_hash
      ON rag_chunks (document_key, source_type, content_hash);
  `);
}

const FTS_TABLE_NAME = 'rag_chunks_fts';
const FTS_TRIGGER_NAMES = ['rag_chunks_ai', 'rag_chunks_ad', 'rag_chunks_au'];
const FTS_DUAL_BIGRAM_META_KEY = 'rag_chunks_fts_v3_dual_bigram_edge';
const FTS_TRIGRAM_META_KEY = 'rag_chunks_fts_v2_trigram';
const FTS_UNICODE61_META_KEY = 'rag_chunks_fts_v1';
const FTS_REBUILD_PENDING_META_KEY = 'fts_rebuild_pending';
const FTS_REBUILD_CURSOR_META_KEY = 'fts_rebuild_cursor';
const FTS_REBUILD_TOTAL_META_KEY = 'fts_rebuild_total';
const FTS_REBUILD_PROCESSED_META_KEY = 'fts_rebuild_processed';
const FTS_REBUILD_DEFAULT_BATCH_SIZE = 500;
const FTS_REBUILD_DEFAULT_YIELD_MS = 5;

/** @type {WeakMap<object, { cancel: () => void; promise: Promise<any>; done: boolean }>} */
const activeFtsRebuildRunners = new WeakMap();

/**
 * Inspect existing `rag_chunks_fts` virtual table schema to distinguish
 * dual-column `unicode61 remove_diacritics 2` (`body, section_path`) from
 * legacy single-column `trigram` / `unicode61` schemas.
 *
 * @param {any} db
 */
function existingFtsSchema(db) {
  try {
    const row = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(FTS_TABLE_NAME);
    const sql = typeof row?.sql === 'string' ? row.sql : '';
    if (!sql) {
      return {
        exists: false,
        tokenizer: null,
        columns: [],
        isDualColumn: false,
        isCurrentDualBigram: false,
        sql: '',
      };
    }

    const lower = sql.toLowerCase();
    const tokenizer = lower.includes('trigram') ? 'trigram' : 'unicode61';
    /** @type {string[]} */
    let columns = [];
    try {
      columns = db
        .prepare(`PRAGMA table_info(${FTS_TABLE_NAME})`)
        .all()
        .map((col) => String(col?.name ?? '').toLowerCase())
        .filter(Boolean);
    } catch {
      columns = [];
    }

    const isDualColumn = columns.includes('body') && columns.includes('section_path');
    const hasRemoveDiacritics =
      lower.includes('remove_diacritics 2') || lower.includes('remove_diacritics=2');
    const isCurrentDualBigram = isDualColumn && tokenizer === 'unicode61' && hasRemoveDiacritics;

    return {
      exists: true,
      tokenizer,
      columns,
      isDualColumn,
      isCurrentDualBigram,
      sql,
    };
  } catch {
    return {
      exists: false,
      tokenizer: null,
      columns: [],
      isDualColumn: false,
      isCurrentDualBigram: false,
      sql: '',
    };
  }
}

function existingFtsTokenizer(db) {
  return existingFtsSchema(db).tokenizer;
}

function dropFtsObjects(db) {
  for (const triggerName of FTS_TRIGGER_NAMES) {
    db.exec(`DROP TRIGGER IF EXISTS ${triggerName}`);
  }

  db.exec(`DROP TABLE IF EXISTS ${FTS_TABLE_NAME}`);
}

function createFtsObjects(db) {
  db.exec(`
    CREATE VIRTUAL TABLE ${FTS_TABLE_NAME} USING fts5(body, section_path, tokenize='unicode61 remove_diacritics 2');
    CREATE TRIGGER rag_chunks_ad AFTER DELETE ON rag_chunks BEGIN
      DELETE FROM rag_chunks_fts WHERE rowid = old.id;
    END;
  `);
}

function getFtsRebuildStatus(db) {
  try {
    const pending = readStoreMeta(db, FTS_REBUILD_PENDING_META_KEY) === '1';
    const cursor = Math.max(0, Math.trunc(Number(readStoreMeta(db, FTS_REBUILD_CURSOR_META_KEY)) || 0));
    const processed = Math.max(0, Math.trunc(Number(readStoreMeta(db, FTS_REBUILD_PROCESSED_META_KEY)) || 0));
    const total = Math.max(0, Math.trunc(Number(readStoreMeta(db, FTS_REBUILD_TOTAL_META_KEY)) || 0));
    const version = readStoreMeta(db, 'fts_norm_version');
    return {
      pending,
      cursor,
      processed,
      total,
      version,
      targetVersion: FTS_NORM_VERSION,
    };
  } catch {
    return {
      pending: false,
      cursor: 0,
      processed: 0,
      total: 0,
      version: '',
      targetVersion: FTS_NORM_VERSION,
    };
  }
}

function cancelBackgroundFtsRebuild(db) {
  if (!db || typeof db !== 'object') return false;
  const runner = activeFtsRebuildRunners.get(db);
  if (!runner) return false;
  runner.cancel();
  activeFtsRebuildRunners.delete(db);
  return true;
}

/**
 * Rebuild up to `batchSize` chunks (default 500) into dual-column `rag_chunks_fts`
 * using `app_bigram_edge` without touching embeddings or vector tables.
 *
 * @param {any} db
 * @param {{ batchSize?: number }} [options]
 */
function stepBackgroundFtsRebuild(db, { batchSize = FTS_REBUILD_DEFAULT_BATCH_SIZE } = {}) {
  if (!db || db.isOpen === false) {
    return { done: true, processed: 0, totalProcessed: 0, total: 0, cursor: 0, pending: false };
  }

  const currentStatus = getFtsRebuildStatus(db);
  if (!currentStatus.pending) {
    return {
      done: true,
      processed: 0,
      totalProcessed: currentStatus.processed,
      total: currentStatus.total,
      cursor: currentStatus.cursor,
      pending: false,
    };
  }

  const schemaInfo = existingFtsSchema(db);
  if (!schemaInfo.isCurrentDualBigram) {
    return {
      done: true,
      processed: 0,
      totalProcessed: currentStatus.processed,
      total: currentStatus.total,
      cursor: currentStatus.cursor,
      pending: currentStatus.pending,
    };
  }

  const safeBatchSize = Math.max(1, Math.min(5000, Math.trunc(Number(batchSize) || FTS_REBUILD_DEFAULT_BATCH_SIZE)));
  const chunkColumns = getTableColumns(db, 'rag_chunks');
  const selectSectionExpr = chunkColumns.has('section_path') ? 'section_path' : 'NULL AS section_path';
  const rows = db.prepare(`
    SELECT id, text, ${selectSectionExpr}
    FROM rag_chunks
    WHERE id > ?
    ORDER BY id ASC
    LIMIT ?
  `).all(currentStatus.cursor, safeBatchSize);

  const deleteFts = db.prepare(`DELETE FROM ${FTS_TABLE_NAME} WHERE rowid = ?`);
  const insertFts = db.prepare(`INSERT INTO ${FTS_TABLE_NAME}(rowid, body, section_path) VALUES (?, ?, ?)`);

  let lastId = currentStatus.cursor;
  const nextProcessed = currentStatus.processed + rows.length;
  let hasMore = false;

  db.exec('SAVEPOINT rag_fts_rebuild_batch');
  try {
    for (const row of rows) {
      const rowId = Number(row.id);
      if (!Number.isSafeInteger(rowId) || rowId <= 0) continue;
      const body = normalizeBodyForFts(row.text, { normalizeText: normalizeTextForSearch });
      const rawSectionPath = row.section_path || extractSectionFromMetadataHeader(row.text);
      const sectionPath = normalizeSectionPathForFts(rawSectionPath, { normalizeText: normalizeTextForSearch });
      deleteFts.run(rowId);
      insertFts.run(rowId, body, sectionPath);
      lastId = rowId;
    }

    hasMore = rows.length === safeBatchSize && Boolean(
      db.prepare('SELECT 1 FROM rag_chunks WHERE id > ? LIMIT 1').get(lastId),
    );

    if (!hasMore) {
      const finalTotal = Math.max(currentStatus.total, nextProcessed);
      writeStoreMeta(db, FTS_DUAL_BIGRAM_META_KEY, String(Date.now()));
      writeStoreMeta(db, 'fts_norm_version', FTS_NORM_VERSION);
      writeStoreMeta(db, FTS_REBUILD_PENDING_META_KEY, '0');
      writeStoreMeta(db, FTS_REBUILD_CURSOR_META_KEY, '0');
      writeStoreMeta(db, FTS_REBUILD_PROCESSED_META_KEY, String(nextProcessed));
      writeStoreMeta(db, FTS_REBUILD_TOTAL_META_KEY, String(finalTotal));
    } else {
      writeStoreMeta(db, FTS_REBUILD_CURSOR_META_KEY, String(lastId));
      writeStoreMeta(db, FTS_REBUILD_PROCESSED_META_KEY, String(nextProcessed));
    }
    db.exec('RELEASE rag_fts_rebuild_batch');
  } catch (error) {
    db.exec('ROLLBACK TO rag_fts_rebuild_batch');
    db.exec('RELEASE rag_fts_rebuild_batch');
    throw error;
  }

  const finalTotal = Math.max(currentStatus.total, nextProcessed);
  return {
    done: !hasMore,
    processed: rows.length,
    totalProcessed: nextProcessed,
    total: finalTotal,
    cursor: hasMore ? lastId : 0,
    pending: hasMore,
  };
}

/**
 * Schedule non-blocking background lossless FTS rebuild yielding to the event loop
 * between batches (default 500 chunks, 5ms yield). Safe to call repeatedly on the
 * same DB handle (deduplicated per `db` via WeakMap) and unref'd so it never blocks shutdown.
 *
 * @param {any} db
 * @param {{ batchSize?: number; yieldMs?: number; onBatch?: ((step: any) => void) | null }} [options]
 */
function scheduleBackgroundFtsRebuild(
  db,
  {
    batchSize = FTS_REBUILD_DEFAULT_BATCH_SIZE,
    yieldMs = FTS_REBUILD_DEFAULT_YIELD_MS,
    onBatch = null,
  } = {},
) {
  if (!db || typeof db !== 'object' || db.isOpen === false) {
    return {
      scheduled: false,
      cancel: () => {},
      promise: Promise.resolve({ done: true, batches: 0, totalProcessed: 0, cancelled: false }),
    };
  }

  const existingRunner = activeFtsRebuildRunners.get(db);
  if (existingRunner && !existingRunner.done) {
    return {
      scheduled: true,
      cancel: existingRunner.cancel,
      promise: existingRunner.promise,
    };
  }

  if (!getFtsRebuildStatus(db).pending) {
    return {
      scheduled: false,
      cancel: () => {},
      promise: Promise.resolve({ done: true, batches: 0, totalProcessed: 0, cancelled: false }),
    };
  }

  const safeYieldMs = Math.max(0, Math.trunc(Number(yieldMs) || 0));
  let cancelled = false;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;
  /** @type {(value: any) => void} */
  let resolvePromise = () => {};

  const runner = {
    done: false,
    cancel() {
      cancelled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (!runner.done) {
        runner.done = true;
        activeFtsRebuildRunners.delete(db);
        resolvePromise({ done: false, batches, totalProcessed, cancelled: true });
      }
    },
    promise: /** @type {Promise<any>} */ (Promise.resolve()),
  };

  let batches = 0;
  let totalProcessed = 0;

  runner.promise = new Promise((resolve) => {
    resolvePromise = resolve;
    const enqueueNext = () => {
      timer = setTimeout(() => {
        timer = null;
        if (cancelled || !db || db.isOpen === false) {
          runner.done = true;
          activeFtsRebuildRunners.delete(db);
          resolve({ done: false, batches, totalProcessed, cancelled: true });
          return;
        }
        try {
          const step = stepBackgroundFtsRebuild(db, { batchSize });
          if (step.processed > 0 || !step.done) {
            batches += 1;
            totalProcessed += step.processed;
          }
          if (typeof onBatch === 'function') {
            onBatch(step);
          }
          if (step.done) {
            runner.done = true;
            activeFtsRebuildRunners.delete(db);
            resolve({ done: true, batches, totalProcessed, cancelled: false });
          } else {
            enqueueNext();
          }
        } catch (error) {
          console.warn('[paperquay] Background FTS5 rebuild paused.', toError(error));
          runner.done = true;
          activeFtsRebuildRunners.delete(db);
          resolve({ done: false, batches, totalProcessed, cancelled: false, error: toError(error) });
        }
      }, safeYieldMs);
      if (typeof timer.unref === 'function') {
        timer.unref();
      }
    };
    enqueueNext();
  });

  activeFtsRebuildRunners.set(db, runner);
  return {
    scheduled: true,
    cancel: runner.cancel,
    promise: runner.promise,
  };
}

/**
 * Synchronously drain any pending background FTS rebuild in bounded batches.
 *
 * @param {any} db
 * @param {{ batchSize?: number }} [options]
 */
function drainBackgroundFtsRebuild(db, { batchSize = FTS_REBUILD_DEFAULT_BATCH_SIZE } = {}) {
  cancelBackgroundFtsRebuild(db);
  let batches = 0;
  let totalProcessed = 0;
  for (;;) {
    const step = stepBackgroundFtsRebuild(db, { batchSize });
    if (step.processed > 0 || !step.done) {
      batches += 1;
      totalProcessed += step.processed;
    }
    if (step.done) {
      break;
    }
  }
  return {
    done: true,
    batches,
    totalProcessed,
    status: getFtsRebuildStatus(db),
  };
}

function rebuildFtsIndex(db, options = {}) {
  const count = Number(db.prepare('SELECT COUNT(*) AS count FROM rag_chunks').get()?.count) || 0;
  db.exec(`DELETE FROM ${FTS_TABLE_NAME}`);
  if (count === 0) {
    writeStoreMeta(db, FTS_DUAL_BIGRAM_META_KEY, String(Date.now()));
    writeStoreMeta(db, 'fts_norm_version', FTS_NORM_VERSION);
    writeStoreMeta(db, FTS_REBUILD_PENDING_META_KEY, '0');
    writeStoreMeta(db, FTS_REBUILD_CURSOR_META_KEY, '0');
    writeStoreMeta(db, FTS_REBUILD_PROCESSED_META_KEY, '0');
    writeStoreMeta(db, FTS_REBUILD_TOTAL_META_KEY, '0');
    return { done: true, batches: 0, totalProcessed: 0, status: getFtsRebuildStatus(db) };
  }
  writeStoreMeta(db, FTS_REBUILD_PENDING_META_KEY, '1');
  writeStoreMeta(db, FTS_REBUILD_CURSOR_META_KEY, '0');
  writeStoreMeta(db, FTS_REBUILD_PROCESSED_META_KEY, '0');
  writeStoreMeta(db, FTS_REBUILD_TOTAL_META_KEY, String(count));
  return drainBackgroundFtsRebuild(db, options);
}

/**
 * Initialize or migrate `rag_chunks_fts` to dual-column `unicode61 remove_diacritics 2`
 * (`body, section_path`) with `app_bigram_edge` normalization.
 *
 * When upgrading a non-empty legacy DB, recreates the empty dual-column virtual table
 * immediately (fast O(1) DDL, zero Embedding API calls) and records a pending rebuild
 * cursor in `rag_store_meta` (`fts_rebuild_pending = '1'`, `fts_rebuild_cursor = '0'`)
 * so background batches rebuild without blocking cold start.
 *
 * @param {any} db
 * @param {{ disabled?: boolean; autoSchedule?: boolean; syncRebuild?: boolean; batchSize?: number; yieldMs?: number }} [options]
 */
function initializeFtsSchema(
  db,
  {
    disabled = false,
    autoSchedule = true,
    syncRebuild = false,
    batchSize = FTS_REBUILD_DEFAULT_BATCH_SIZE,
    yieldMs = FTS_REBUILD_DEFAULT_YIELD_MS,
  } = {},
) {
  if (disabled) return false;

  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS rag_store_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    const schemaInfo = existingFtsSchema(db);
    const version = readStoreMeta(db, 'fts_norm_version');
    const pending = readStoreMeta(db, FTS_REBUILD_PENDING_META_KEY) === '1';

    if (schemaInfo.isCurrentDualBigram && version === FTS_NORM_VERSION && !pending) {
      return true;
    }

    if (schemaInfo.isCurrentDualBigram && pending) {
      if (syncRebuild) {
        drainBackgroundFtsRebuild(db, { batchSize });
      } else if (autoSchedule !== false) {
        scheduleBackgroundFtsRebuild(db, { batchSize, yieldMs });
      }
      return true;
    }

    cancelBackgroundFtsRebuild(db);
    let chunkCount = 0;

    db.exec('SAVEPOINT rag_fts_migration');
    try {
      dropFtsObjects(db);
      createFtsObjects(db);
      chunkCount = Number(db.prepare('SELECT COUNT(*) AS count FROM rag_chunks').get()?.count) || 0;
      if (chunkCount === 0) {
        writeStoreMeta(db, FTS_DUAL_BIGRAM_META_KEY, String(Date.now()));
        writeStoreMeta(db, 'fts_norm_version', FTS_NORM_VERSION);
        writeStoreMeta(db, FTS_REBUILD_PENDING_META_KEY, '0');
        writeStoreMeta(db, FTS_REBUILD_CURSOR_META_KEY, '0');
        writeStoreMeta(db, FTS_REBUILD_PROCESSED_META_KEY, '0');
        writeStoreMeta(db, FTS_REBUILD_TOTAL_META_KEY, '0');
      } else {
        writeStoreMeta(db, FTS_REBUILD_PENDING_META_KEY, '1');
        writeStoreMeta(db, FTS_REBUILD_CURSOR_META_KEY, '0');
        writeStoreMeta(db, FTS_REBUILD_PROCESSED_META_KEY, '0');
        writeStoreMeta(db, FTS_REBUILD_TOTAL_META_KEY, String(chunkCount));
        if (version === FTS_NORM_VERSION) {
          writeStoreMeta(db, 'fts_norm_version', 'pending-rebuild');
        }
      }
      db.exec('RELEASE rag_fts_migration');
    } catch (error) {
      db.exec('ROLLBACK TO rag_fts_migration');
      db.exec('RELEASE rag_fts_migration');
      throw error;
    }

    if (chunkCount > 0) {
      if (syncRebuild) {
        drainBackgroundFtsRebuild(db, { batchSize });
      } else if (autoSchedule !== false) {
        scheduleBackgroundFtsRebuild(db, { batchSize, yieldMs });
      }
    }

    return true;
  } catch (error) {
    console.warn('[paperquay] SQLite FTS5 is unavailable; local RAG will use vector retrieval only.', toError(error));
    return false;
  }
}

// 启动自愈：清理已拥有可用 mineru-markdown ready 索引的文档下、残留的无数据 failed 记录（如历史早期测试遗留的 pdf-text:failed 空壳行），
// 避免已就绪文献因历史次要来源残留被永久误判为索引失败。
function cleanupOrphanFailedStatuses(db) {
  try {
    db.exec(`
      DELETE FROM rag_indexes
      WHERE status = 'failed'
        AND chunk_count = 0
        AND document_key IN (
          SELECT document_key
          FROM rag_indexes
          WHERE source_type = 'mineru-markdown'
            AND status = 'ready'
        );
    `);
  } catch (error) {
    console.warn('[paperquay] Failed to cleanup orphan failed RAG statuses.', toError(error));
  }
}

/** @param {string} databasePath @param {Record<string, any>} [options] @param {{ backfillDocumentVectors?: Function }} [helpers] */
function openDatabase(databasePath, options = {}, { backfillDocumentVectors } = {}) {
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });

  const db = new DatabaseSync(databasePath, {
    allowExtension: true,
    timeout: 5000,
  });

  db.enableLoadExtension(true);
  try {
    loadSqliteVec(db);
  } finally {
    db.enableLoadExtension(false);
  }

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;
    PRAGMA cache_size = -32768;
  `);
  createSchema(db);
  cleanupOrphanFailedStatuses(db);
  if (options.deferVectorBackfill !== true && typeof backfillDocumentVectors === 'function') {
    backfillDocumentVectors(db);
  }
  return db;
}

/**
 * Open a dedicated WAL read-only connection (for the interactive QA read lane).
 * Never mutates schema or writes metadata.
 * @param {string} databasePath
 */
function openReadOnlyDatabase(databasePath) {
  const db = new DatabaseSync(databasePath, {
    readOnly: true,
    allowExtension: true,
    timeout: 5000,
  });

  db.enableLoadExtension(true);
  try {
    loadSqliteVec(db);
  } finally {
    db.enableLoadExtension(false);
  }

  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA temp_store = MEMORY;
    PRAGMA cache_size = -32768;
  `);
  return db;
}

// 向量表按固定槽位分块分配内存：32 槽并按 source_type 分区（document_key 作为元数据列），
// 消除每篇文献/笔记独占 2 MB Slab 的存储膨胀；旧表由「整理索引存储」自动重建迁移。
const VECTOR_TABLE_CHUNK_SIZE = 32;

function vectorColumnDefinition(dimension, quantization = DEFAULT_VECTOR_QUANTIZATION) {
  const normalizedDimension = normalizeVectorDimension(dimension);
  const normalizedQuantization = normalizeVectorQuantization(quantization);
  return normalizedQuantization === 'int8'
    ? `embedding int8[${normalizedDimension}] distance_metric=cosine`
    : `embedding float[${normalizedDimension}] distance_metric=cosine`;
}

function buildCreateVectorTableSql(table, dimension, quantization = DEFAULT_VECTOR_QUANTIZATION, { schemaPrefix = '' } = {}) {
  const qualified = schemaPrefix ? `${schemaPrefix}.${table}` : table;
  const colDef = vectorColumnDefinition(dimension, quantization);
  return `
    CREATE VIRTUAL TABLE IF NOT EXISTS ${qualified}
    USING vec0(
      source_type TEXT partition key,
      document_key TEXT,
      ${colDef},
      chunk_size=${VECTOR_TABLE_CHUNK_SIZE}
    );
  `;
}

function getVectorTableSchemaInfo(db, dimension) {
  const normalizedDimension = normalizeVectorDimension(dimension);
  const tableName = vectorTableName(normalizedDimension);
  let sql = '';
  try {
    const row = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(tableName);
    sql = typeof row?.sql === 'string' ? row.sql : '';
  } catch {
    sql = '';
  }

  if (!sql) {
    return {
      exists: false,
      dimension: normalizedDimension,
      tableName,
      quantization: /** @type {'float32' | 'int8'} */ (DEFAULT_VECTOR_QUANTIZATION),
      chunkSize: VECTOR_TABLE_CHUNK_SIZE,
      distanceMetric: 'cosine',
      legacyPartitionSchema: false,
    };
  }

  const lower = sql.toLowerCase();
  const quantization = /** @type {'float32' | 'int8'} */ (
    /\bint8\s*\[\s*\d+\s*\]/.test(lower) ? 'int8' : 'float32'
  );
  const chunkMatch = lower.match(/\bchunk_size\s*=\s*(\d+)/);
  const chunkSize = chunkMatch ? Number(chunkMatch[1]) || 1024 : 1024;
  const distanceMetric = lower.includes('distance_metric=cosine') || lower.includes("distance_metric='cosine'")
    ? 'cosine'
    : 'l2';
  const legacyPartitionSchema = /\bdocument_key\s+text\s+partition\s+key\b/.test(lower);

  return {
    exists: true,
    dimension: normalizedDimension,
    tableName,
    quantization,
    chunkSize,
    distanceMetric,
    legacyPartitionSchema,
  };
}

function getDefaultVectorQuantization(db) {
  try {
    const stored = readStoreMeta(db, DEFAULT_QUANTIZATION_META_KEY);
    return stored === 'int8' ? 'int8' : 'float32';
  } catch {
    return 'float32';
  }
}

function ensureVectorTable(db, dimension, options = {}) {
  const normalizedDimension = normalizeVectorDimension(dimension);
  const table = vectorTableName(normalizedDimension);
  const existing = getVectorTableSchemaInfo(db, normalizedDimension);

  if (!existing.exists) {
    const quantization = options?.quantization
      ? normalizeVectorQuantization(options.quantization)
      : getDefaultVectorQuantization(db);
    db.exec(buildCreateVectorTableSql(table, normalizedDimension, quantization));
    writeStoreMeta(db, `${VECTOR_QUANTIZATION_META_PREFIX}${normalizedDimension}`, quantization);
  }
  db.prepare('INSERT OR IGNORE INTO rag_vec_dimensions (dimension) VALUES (?)').run(normalizedDimension);
  return table;
}

function hasVectorTable(db, dimension) {
  const row = db
    .prepare('SELECT dimension FROM rag_vec_dimensions WHERE dimension = ?')
    .get(normalizeVectorDimension(dimension));
  return Boolean(row);
}

/**
 * Inspect live `vec0` chunk slab allocation vs occupied rowids to compute exact
 * sparse-hole waste and whether repacking will reclaim chunks.
 */
function inspectVectorTableSparsity(db, dimension) {
  const info = getVectorTableSchemaInfo(db, dimension);
  const bytesPerVector = info.quantization === 'int8' ? info.dimension : info.dimension * 4;
  if (!info.exists) {
    return {
      dimension: info.dimension,
      tableName: info.tableName,
      quantization: info.quantization,
      chunkSize: info.chunkSize,
      legacyPartitionSchema: false,
      liveSlots: 0,
      allocatedSlots: 0,
      allocatedChunks: 0,
      minChunksNeeded: 0,
      canShrinkChunks: false,
      emptySlots: 0,
      sparseHoleRatio: 0,
      bytesPerVector,
      liveVectorBytes: 0,
      allocatedVectorBytes: 0,
      sparseHoleBytes: 0,
    };
  }

  let allocatedSlots = 0;
  let allocatedChunks = 0;
  let liveSlots = 0;
  let minChunksNeeded = 0;

  try {
    const chunkAgg = db.prepare(
      `SELECT COUNT(*) AS chunkCount, COALESCE(SUM(size), 0) AS totalSlots FROM ${info.tableName}_chunks`,
    ).get();
    allocatedChunks = Number(chunkAgg?.chunkCount) || 0;
    allocatedSlots = Number(chunkAgg?.totalSlots) || 0;
  } catch {
    allocatedChunks = 0;
    allocatedSlots = 0;
  }

  try {
    const rowidAgg = db.prepare(`SELECT COUNT(*) AS liveCount FROM ${info.tableName}_rowids`).get();
    liveSlots = Number(rowidAgg?.liveCount) || 0;
  } catch {
    try {
      liveSlots = Number(db.prepare(`SELECT COUNT(*) AS liveCount FROM ${info.tableName}`).get()?.liveCount) || 0;
    } catch {
      liveSlots = 0;
    }
  }

  if (liveSlots > 0) {
    try {
      const partitionCounts = db
        .prepare(`SELECT source_type, COUNT(*) AS n FROM ${info.tableName} GROUP BY source_type`)
        .all();
      for (const row of partitionCounts) {
        const count = Number(row?.n) || 0;
        if (count > 0) {
          minChunksNeeded += Math.ceil(count / VECTOR_TABLE_CHUNK_SIZE);
        }
      }
    } catch {
      minChunksNeeded = Math.ceil(liveSlots / VECTOR_TABLE_CHUNK_SIZE);
    }
  }

  const emptySlots = Math.max(0, allocatedSlots - liveSlots);
  const sparseHoleRatio = allocatedSlots > 0 ? emptySlots / allocatedSlots : 0;
  const canShrinkChunks = allocatedChunks > minChunksNeeded;
  const liveVectorBytes = liveSlots * bytesPerVector;
  const allocatedVectorBytes = allocatedSlots * bytesPerVector;
  const sparseHoleBytes = emptySlots * bytesPerVector;

  return {
    dimension: info.dimension,
    tableName: info.tableName,
    quantization: info.quantization,
    chunkSize: info.chunkSize,
    legacyPartitionSchema: info.legacyPartitionSchema,
    liveSlots,
    allocatedSlots,
    allocatedChunks,
    minChunksNeeded,
    canShrinkChunks,
    emptySlots,
    sparseHoleRatio,
    bytesPerVector,
    liveVectorBytes,
    allocatedVectorBytes,
    sparseHoleBytes,
  };
}

function resolveDatabaseFilePath(db) {
  try {
    if (typeof db?.location === 'function') {
      const loc = db.location();
      if (typeof loc === 'string' && loc && loc !== ':memory:') {
        return loc;
      }
    }
  } catch {}
  return '';
}

function getFileSizeSafe(filePath) {
  if (!filePath) return 0;
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

function getAvailableDiskBytes(targetPath) {
  if (!targetPath || typeof fs.statfsSync !== 'function') return null;
  try {
    const stat = fs.statfsSync(path.dirname(targetPath));
    const bavail = Number(stat?.bavail);
    const bsize = Number(stat?.bsize);
    if (Number.isFinite(bavail) && Number.isFinite(bsize) && bavail >= 0 && bsize > 0) {
      return bavail * bsize;
    }
  } catch {}
  return null;
}

/**
 * Disk space safety guard before vec0 compaction / quantization / VACUUM.
 * Throws an error with `code = 'ENOSPC_COMPACT'` when free disk headroom is below requirement.
 */
function assertSufficientDiskSpaceForCompaction(dbPath, requiredBytes, options = {}) {
  const required = Math.max(0, Math.ceil(Number(requiredBytes) || 0));
  if (required <= 0) return { availableBytes: null, requiredBytes: 0 };

  const injected = options?.availableDiskBytes;
  const availableBytes = Number.isFinite(Number(injected))
    ? Math.max(0, Number(injected))
    : getAvailableDiskBytes(dbPath);
  if (availableBytes === null) {
    return { availableBytes: null, requiredBytes: required };
  }
  if (availableBytes < required) {
    const availMb = (availableBytes / (1024 * 1024)).toFixed(1);
    const reqMb = (required / (1024 * 1024)).toFixed(1);
    /** @type {Error & { code?: string; availableBytes?: number; requiredBytes?: number }} */
    const error = new Error(
      `Insufficient disk space for RAG storage compaction: ${availMb} MB available, ${reqMb} MB required`,
    );
    error.code = 'ENOSPC_COMPACT';
    error.availableBytes = availableBytes;
    error.requiredBytes = required;
    throw error;
  }
  return { availableBytes, requiredBytes: required };
}

function removeSideDbFiles(sidePath) {
  if (!sidePath) return;
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    try {
      fs.rmSync(`${sidePath}${suffix}`, { force: true });
    } catch {}
  }
}

/**
 * Rebuild a `vec0` table into compact `chunk_size=32`, `source_type`-partitioned form,
 * optionally converting vector quantization (`float32` <-> `int8`) offline.
 *
 * Replaces the legacy permanent one-time skip flag with live sparsity inspection:
 * repacks whenever `force: true`, `targetQuantization !== currentQuantization`,
 * schema is legacy (`chunk_size !== 32` or per-document partition), or
 * `sparseHoleRatio > sparseThreshold` (default 20%) with reclaimable slabs.
 *
 * Uses a disposable attached side-DB when file-backed so large tables do not bloat
 * the main DB file by 2–3× before `VACUUM`.
 */
function compactVectorTable(db, dimension, options = {}) {
  const normalizedDimension = normalizeVectorDimension(dimension);
  const table = vectorTableName(normalizedDimension);
  const sparsityBefore = inspectVectorTableSparsity(db, normalizedDimension);
  const force = options?.force === true;
  const dryRun = options?.dryRun === true;
  const sparseThreshold = Number.isFinite(Number(options?.sparseThreshold))
    ? Math.max(0, Math.min(1, Number(options.sparseThreshold)))
    : DEFAULT_COMPACT_SPARSE_THRESHOLD;
  const currentQuantization = sparsityBefore.quantization;
  const targetQuantization = options?.targetQuantization
    ? normalizeVectorQuantization(options.targetQuantization)
    : currentQuantization;
  const quantizationChanged = targetQuantization !== currentQuantization;
  const schemaOutdated =
    sparsityBefore.legacyPartitionSchema ||
    sparsityBefore.chunkSize !== VECTOR_TABLE_CHUNK_SIZE;
  const sparseTriggered =
    (sparsityBefore.liveSlots === 0 && sparsityBefore.allocatedSlots > 0) ||
    (sparsityBefore.sparseHoleRatio > sparseThreshold && sparsityBefore.canShrinkChunks);

  const shouldRepack = force || quantizationChanged || schemaOutdated || sparseTriggered;
  if (!shouldRepack) {
    return {
      dimension: normalizedDimension,
      quantization: currentQuantization,
      fromQuantization: currentQuantization,
      toQuantization: targetQuantization,
      skipped: true,
      reason: 'below-sparse-threshold',
      rows: 0,
      sparseHoleRatioBefore: sparsityBefore.sparseHoleRatio,
      sparseHoleRatioAfter: sparsityBefore.sparseHoleRatio,
    };
  }

  if (dryRun) {
    return {
      dimension: normalizedDimension,
      quantization: targetQuantization,
      fromQuantization: currentQuantization,
      toQuantization: targetQuantization,
      skipped: false,
      reason: quantizationChanged
        ? 'quantization-migration'
        : force
          ? 'forced'
          : schemaOutdated
            ? 'legacy-schema'
            : 'sparse-holes',
      rows: sparsityBefore.liveSlots,
      sparseHoleRatioBefore: sparsityBefore.sparseHoleRatio,
    };
  }

  const dbPath = resolveDatabaseFilePath(db);
  const useSideDb = options?.useSideDb !== undefined
    ? Boolean(options.useSideDb) && Boolean(dbPath)
    : Boolean(dbPath);
  const batchSize = Math.max(50, Math.min(2000, Math.trunc(Number(options?.batchSize) || 500)));

  if (options?.skipDiskSpaceCheck !== true && dbPath) {
    const multiplier = Number.isFinite(Number(options?.minFreeBytesMultiplier))
      ? Math.max(0.5, Number(options.minFreeBytesMultiplier))
      : DEFAULT_COMPACT_FREE_SPACE_MULTIPLIER;
    const estimatedTargetBytes = sparsityBefore.liveSlots *
      (targetQuantization === 'int8' ? normalizedDimension : normalizedDimension * 4);
    const requiredBytes = Math.ceil(
      Math.max(sparsityBefore.liveVectorBytes, estimatedTargetBytes) * multiplier,
    );
    assertSufficientDiskSpaceForCompaction(dbPath, requiredBytes, options);
  }

  const sideAlias = 'compact_stage';
  const sidePath = useSideDb
    ? `${dbPath}.compact-${normalizedDimension}-${process.pid}-${Date.now()}.sqlite`
    : '';
  const stageTable = useSideDb ? `${sideAlias}.vec_stage` : `main.${table}_compact`;
  let copied = 0;

  if (useSideDb) {
    removeSideDbFiles(sidePath);
    db.exec(`ATTACH DATABASE ${sqlStringLiteral(sidePath)} AS ${sideAlias}`);
    db.exec(`PRAGMA ${sideAlias}.journal_mode = OFF; PRAGMA ${sideAlias}.synchronous = OFF;`);
  }

  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`DROP TABLE IF EXISTS ${stageTable}`);
      db.exec(`
        CREATE TABLE ${stageTable} (
          rowid INTEGER PRIMARY KEY,
          document_key TEXT NOT NULL,
          source_type TEXT NOT NULL,
          embedding BLOB NOT NULL
        );
      `);

      const selectSourceBoundary = db.prepare(`
        SELECT rowid FROM main.${table} WHERE rowid > ? ORDER BY rowid LIMIT 1 OFFSET ?
      `);
      const insertCopyRange = db.prepare(`
        INSERT OR IGNORE INTO ${stageTable} (rowid, document_key, source_type, embedding)
        SELECT rowid, document_key, source_type, embedding FROM main.${table}
        WHERE rowid > ? AND rowid <= ?
      `);
      const copyMaxRowid = db.prepare(`SELECT MAX(rowid) AS rowid FROM main.${table} WHERE rowid > ?`);
      let cursor = 0;

      for (;;) {
        const boundary = selectSourceBoundary.get(BigInt(cursor), batchSize - 1);
        if (!boundary) {
          const maxRow = copyMaxRowid.get(BigInt(cursor))?.rowid;
          if (maxRow === null || maxRow === undefined) {
            break;
          }
          copied += Number(insertCopyRange.run(BigInt(cursor), BigInt(maxRow))?.changes) || 0;
          break;
        }
        const upper = Number(boundary.rowid);
        copied += Number(insertCopyRange.run(BigInt(cursor), BigInt(upper))?.changes) || 0;
        cursor = upper;
      }

      db.exec(`DROP TABLE main.${table}`);
      db.exec(buildCreateVectorTableSql(table, normalizedDimension, targetQuantization, { schemaPrefix: 'main' }));

      const selectCopyBoundary = db.prepare(`
        SELECT rowid FROM ${stageTable} WHERE rowid > ? ORDER BY rowid LIMIT 1 OFFSET ?
      `);
      const copyStageMaxRowid = db.prepare(`SELECT MAX(rowid) AS rowid FROM ${stageTable} WHERE rowid > ?`);
      cursor = 0;

      if (!quantizationChanged) {
        const embeddingExpr = targetQuantization === 'int8' ? 'vec_int8(embedding)' : 'embedding';
        const insertVectorRange = db.prepare(`
          INSERT INTO main.${table} (rowid, document_key, source_type, embedding)
          SELECT rowid, document_key, source_type, ${embeddingExpr} FROM ${stageTable}
          WHERE rowid > ? AND rowid <= ?
        `);

        for (;;) {
          const boundary = selectCopyBoundary.get(BigInt(cursor), batchSize - 1);
          if (!boundary) {
            const maxRow = copyStageMaxRowid.get(BigInt(cursor))?.rowid;
            if (maxRow === null || maxRow === undefined) break;
            insertVectorRange.run(BigInt(cursor), BigInt(maxRow));
            break;
          }
          const upper = Number(boundary.rowid);
          insertVectorRange.run(BigInt(cursor), BigInt(upper));
          cursor = upper;
        }
      } else {
        const selectStageRange = db.prepare(`
          SELECT rowid, document_key, source_type, embedding FROM ${stageTable}
          WHERE rowid > ? AND rowid <= ?
          ORDER BY rowid
        `);
        const insertConverted = targetQuantization === 'int8'
          ? db.prepare(`
              INSERT INTO main.${table} (rowid, document_key, source_type, embedding)
              VALUES (?, ?, ?, vec_int8(?))
            `)
          : db.prepare(`
              INSERT INTO main.${table} (rowid, document_key, source_type, embedding)
              VALUES (?, ?, ?, ?)
            `);

        const writeRange = (lower, upper) => {
          const rows = selectStageRange.all(BigInt(lower), BigInt(upper));
          for (const row of rows) {
            const raw = row.embedding;
            if (!(raw instanceof Uint8Array)) continue;
            if (targetQuantization === 'int8') {
              if (raw.byteLength !== normalizedDimension * 4) continue;
              const f32 = raw.byteOffset % 4 === 0
                ? new Float32Array(raw.buffer, raw.byteOffset, normalizedDimension)
                : new Float32Array(raw.slice().buffer, 0, normalizedDimension);
              insertConverted.run(BigInt(row.rowid), row.document_key, row.source_type, quantizeFloat32ToInt8(f32));
            } else {
              const f32 = dequantizeInt8ToFloat32(raw, normalizedDimension);
              if (!f32) continue;
              insertConverted.run(BigInt(row.rowid), row.document_key, row.source_type, f32);
            }
          }
        };

        for (;;) {
          const boundary = selectCopyBoundary.get(BigInt(cursor), batchSize - 1);
          if (!boundary) {
            const maxRow = copyStageMaxRowid.get(BigInt(cursor))?.rowid;
            if (maxRow === null || maxRow === undefined) break;
            writeRange(cursor, Number(maxRow));
            break;
          }
          const upper = Number(boundary.rowid);
          writeRange(cursor, upper);
          cursor = upper;
        }
      }

      db.exec(`DROP TABLE ${stageTable}`);
      writeStoreMeta(db, `${VECTOR_QUANTIZATION_META_PREFIX}${normalizedDimension}`, targetQuantization);
      writeStoreMeta(db, `rag_vec_compacted_at_${normalizedDimension}`, String(Date.now()));
      db.prepare('INSERT OR IGNORE INTO rag_vec_dimensions (dimension) VALUES (?)').run(normalizedDimension);
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {}
      throw error;
    }
  } finally {
    if (useSideDb) {
      try {
        db.exec(`DETACH DATABASE ${sideAlias}`);
      } catch {}
      removeSideDbFiles(sidePath);
    }
  }

  const sparsityAfter = inspectVectorTableSparsity(db, normalizedDimension);
  return {
    dimension: normalizedDimension,
    quantization: targetQuantization,
    fromQuantization: currentQuantization,
    toQuantization: targetQuantization,
    skipped: false,
    reason: quantizationChanged
      ? 'quantization-migration'
      : force
        ? 'forced'
        : schemaOutdated
          ? 'legacy-schema'
          : 'sparse-holes',
    rows: copied,
    sparseHoleRatioBefore: sparsityBefore.sparseHoleRatio,
    sparseHoleRatioAfter: sparsityAfter.sparseHoleRatio,
  };
}

/** 落实删除与重建后的空间回收；需要与其它写入串行执行。 */
function compactDatabase(db) {
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  db.exec('VACUUM');
}

function knownVectorDimensions(db) {
  return db
    .prepare('SELECT dimension FROM rag_vec_dimensions ORDER BY dimension')
    .all()
    .map((row) => Number(row.dimension))
    .filter((dimension) => Number.isSafeInteger(dimension) && dimension > 0);
}

function snapshotTo(db, targetPath) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.rmSync(targetPath, { force: true });
  db.exec(`VACUUM main INTO ${sqlStringLiteral(targetPath)}`);
  return targetPath;
}

module.exports = {
  DEFAULT_COMPACT_FREE_SPACE_MULTIPLIER,
  DEFAULT_COMPACT_SPARSE_THRESHOLD,
  DEFAULT_QUANTIZATION_META_KEY,
  DEFAULT_VECTOR_QUANTIZATION,
  FTS_DUAL_BIGRAM_META_KEY,
  FTS_NORM_VERSION,
  FTS_REBUILD_CURSOR_META_KEY,
  FTS_REBUILD_DEFAULT_BATCH_SIZE,
  FTS_REBUILD_DEFAULT_YIELD_MS,
  FTS_REBUILD_PENDING_META_KEY,
  FTS_REBUILD_PROCESSED_META_KEY,
  FTS_REBUILD_TOTAL_META_KEY,
  FTS_TABLE_NAME,
  FTS_TRIGGER_NAMES,
  FTS_TRIGRAM_META_KEY,
  FTS_UNICODE61_META_KEY,
  MAX_VECTOR_DIMENSION,
  RAG_DOCUMENTS_TABLE_NAME,
  RAG_NODES_FTS_TABLE_NAME,
  RAG_NODES_TABLE_NAME,
  RAG_NODE_SUMMARY_CACHE_TABLE_NAME,
  SUPPORTED_VECTOR_QUANTIZATIONS,
  VECTOR_BACKFILL_CURSOR_KEY,
  STRUCTURE_BACKFILL_CURSOR_KEY,
  VECTOR_BACKFILL_META_KEY,
  VECTOR_BACKFILL_SYNC_LIMIT,
  VECTOR_QUANTIZATION_META_PREFIX,
  VECTOR_TABLE_CHUNK_SIZE,
  XREF_TABLE_NAME,
  assertSufficientDiskSpaceForCompaction,
  cancelBackgroundFtsRebuild,
  cleanupOrphanFailedStatuses,
  compactDatabase,
  compactVectorTable,
  createSchema,
  dequantizeInt8ToFloat32,
  drainBackgroundFtsRebuild,
  ensureChunkMappingColumns,
  ensureChunkXrefsSchema,
  ensureIndexMetadataColumns,
  ensureLongDocStructureSchema,
  ensureStagingColumns,
  ensureVectorTable,
  existingFtsSchema,
  existingFtsTokenizer,
  getDefaultVectorQuantization,
  getFileSizeSafe,
  getFtsRebuildStatus,
  getTableColumns,
  getVectorTableSchemaInfo,
  hasChunkXrefsTable,
  hasRagDocumentsTable,
  hasRagNodesFtsTable,
  hasRagNodesTable,
  hasSummaryCacheTable,
  hasVectorTable,
  initializeFtsSchema,
  inspectVectorTableSparsity,
  knownVectorDimensions,
  normalizeVectorDimension,
  normalizeVectorQuantization,
  openDatabase,
  openReadOnlyDatabase,
  quantizeFloat32ToInt8,
  readStoreMeta,
  rebuildFtsIndex,
  resolveDatabaseFilePath,
  scheduleBackgroundFtsRebuild,
  snapshotTo,
  stepBackgroundFtsRebuild,
  vectorTableName,
  writeStoreMeta,
};
