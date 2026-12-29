'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parentPort, workerData } = require('node:worker_threads');
const { openSqliteWithTimeout, sqlStringLiteral } = require('./nodeSqlite.cjs');
const { loadSqliteVec } = require('../shared/sqliteVec.cjs');

function openDatabase(filePath, { rag = false, readOnly = false } = {}) {
  const db = openSqliteWithTimeout(filePath, { readOnly, allowExtension: rag });
  if (rag) loadSqliteVec(db, { toggleExtension: true });
  return db;
}

function tableExists(db, name) {
  const row = db
    .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(name);
  return Boolean(row);
}

const FORBIDDEN_OPERATION_PATH_KEYS = new Set([
  'storedPath', 'originalPath', 'stored_path', 'original_path',
  'real', 'library', 'temp', 'destination', 'quarantine',
  'sourcePath', 'newPath', 'absolutePath', 'filePath', 'directory', 'root',
]);

/** @param {unknown} value */
function looksLikeAbsolutePath(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/^[a-zA-Z]:[\\/]/.test(trimmed)) return true;
  if (/^\\\\[^\\]+\\[^\\]+/.test(trimmed)) return true;
  if (/^\/\/[^/]+\/[^/]+/.test(trimmed)) return true;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//') && /^\/(?:[^/\0]+\/?)+$/.test(trimmed)) return true;
  return false;
}

/**
 * @param {unknown} value
 * @param {boolean} [isResultRoot]
 * @returns {any}
 */
function scrubOperationValue(value, isResultRoot = false) {
  if (typeof value === 'string') return looksLikeAbsolutePath(value) ? null : value;
  if (Array.isArray(value)) return value.map((item) => scrubOperationValue(item, false));
  if (!value || typeof value !== 'object') return value;
  /** @type {Record<string, any>} */
  const output = {};
  for (const [key, entry] of Object.entries(/** @type {Record<string, any>} */ (value))) {
    if (isResultRoot && key === 'attachments') continue;
    if (FORBIDDEN_OPERATION_PATH_KEYS.has(key)) continue;
    if (key === 'fileName' && typeof entry === 'string' && looksLikeAbsolutePath(entry)) {
      output[key] = path.win32.basename(entry);
      continue;
    }
    if (typeof entry === 'string' && looksLikeAbsolutePath(entry)) continue;
    output[key] = scrubOperationValue(entry, false);
  }
  return output;
}

/** @param {any} db */
function scrubLibrarySnapshotOperations(db) {
  for (const table of ['pdf_change_operations', 'pdf_change_operations_archive']) {
    if (!tableExists(db, table)) continue;
    const cols = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((/** @type {any} */ col) => col.name));
    const setClauses = ['result_json = ?', 'recovery_json = ?'];
    if (cols.has('lease_owner')) setClauses.push('lease_owner = NULL');
    if (cols.has('lease_expires_at')) setClauses.push('lease_expires_at = NULL');
    const update = db.prepare(`UPDATE ${table} SET ${setClauses.join(', ')} WHERE rowid = ?`);
    const rows = db.prepare(`SELECT rowid AS _rowid, status, result_json, recovery_json FROM ${table}`).all();
    for (const row of rows) {
      let nextResult = row.result_json ?? null;
      if (nextResult != null && nextResult !== '') {
        try { nextResult = JSON.stringify(scrubOperationValue(JSON.parse(String(nextResult)), true)); }
        catch { nextResult = '{}'; }
      }
      let nextRecovery = '{}';
      if (row.status !== 'completed' && row.recovery_json != null && row.recovery_json !== '') {
        try {
          const scrubbed = scrubOperationValue(JSON.parse(String(row.recovery_json)), false);
          nextRecovery = JSON.stringify(scrubbed && typeof scrubbed === 'object' ? scrubbed : {});
        } catch {
          nextRecovery = '{}';
        }
      }
      update.run(nextResult, nextRecovery, row._rowid);
    }
  }
}

function countRows(db, kind) {
  if (kind === 'library') {
    const counts = {
      papers: Number(db.prepare('SELECT COUNT(*) AS n FROM papers').get().n) || 0,
      attachments: Number(db.prepare('SELECT COUNT(*) AS n FROM attachments').get().n) || 0,
    };
    if (tableExists(db, 'qa_sessions')) {
      counts.qaSessions = Number(db.prepare('SELECT COUNT(*) AS n FROM qa_sessions').get().n) || 0;
    }
    if (tableExists(db, 'qa_messages')) {
      counts.qaMessages = Number(db.prepare('SELECT COUNT(*) AS n FROM qa_messages').get().n) || 0;
    }
    return counts;
  }
  if (kind === 'notes') {
    return {
      notes: Number(db.prepare('SELECT COUNT(*) AS n FROM notes').get().n) || 0,
      noteFolders: Number(db.prepare('SELECT COUNT(*) AS n FROM note_folders').get().n) || 0,
    };
  }
  return {
    ragIndexes: Number(db.prepare('SELECT COUNT(*) AS n FROM rag_indexes').get().n) || 0,
    ragDocuments: Number(db.prepare('SELECT COUNT(DISTINCT document_key) AS n FROM rag_chunks').get().n) || 0,
    ragChunks: Number(db.prepare('SELECT COUNT(*) AS n FROM rag_chunks').get().n) || 0,
  };
}

/**
 * 在 worker 线程里完成 VACUUM snapshot、user_version 与 integrity_check。
 * 只读连接上的 `VACUUM main INTO` 会包含 WAL 中未 checkpoint 的数据，
 * 且不会阻塞主进程 UI；大库的 I/O 与校验都在这里完成。
 */
function runSnapshot() {
  const { sourcePath, targetPath, kind, deep = true } = workerData;

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.rmSync(targetPath, { force: true });

  let sourceUserVersion = 0;
  const source = openDatabase(sourcePath, { rag: kind === 'rag', readOnly: true });
  try {
    const versionRow = source.prepare('PRAGMA user_version').get();
    sourceUserVersion = Number(versionRow?.user_version) || 0;
    source.exec(`VACUUM main INTO ${sqlStringLiteral(targetPath)}`);
  } finally {
    source.close();
  }

  const snapshot = openDatabase(targetPath, { rag: kind === 'rag' });
  try {
    if (kind === 'library') {
      scrubLibrarySnapshotOperations(snapshot);
    }
    const preservedVersion = Number.isSafeInteger(sourceUserVersion) && sourceUserVersion > 0
      ? sourceUserVersion
      : 1;
    snapshot.exec(`PRAGMA user_version = ${preservedVersion}`);
    const row = snapshot.prepare(deep ? 'PRAGMA integrity_check' : 'PRAGMA quick_check').get();
    const value = row ? Object.values(row)[0] : '';
    if (value !== 'ok') {
      /** @type {Error & { code?: string }} */
      const error = new Error(`Database integrity check failed: ${value}`);
      error.code = 'DB_INTEGRITY_FAILED';
      throw error;
    }
    return { counts: countRows(snapshot, kind), userVersion: preservedVersion };
  } finally {
    snapshot.close();
  }
}

if (!parentPort) {
  throw new Error('backupDatabaseWorker.cjs must run inside a worker thread');
}

try {
  parentPort.postMessage({ ok: true, result: runSnapshot() });
} catch (error) {
  parentPort.postMessage({
    ok: false,
    code: error?.code,
    error: error instanceof Error ? error.message : String(error),
  });
} finally {
  parentPort.close();
}
