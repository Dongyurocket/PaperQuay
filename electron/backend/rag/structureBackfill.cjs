'use strict';

const { existsSync } = require('node:fs');
const path = require('node:path');
const { canonicalPaperId } = require('../../../src/shared/paperIdentity.cjs');
const { openSqliteWithTimeout } = require('../nodeSqlite.cjs');
const { cleanString, toError } = require('../textUtils.cjs');

const STRUCTURE_BACKFILL_MAX_RETRIES = 5;

/**
 * Resolve sibling `library.sqlite` path from an open `rag.sqlite` connection
 * (or explicit `libraryDatabasePath` option) for ZERO-PDF.js metadata reads.
 * @param {any} db
 * @param {string | null | undefined} explicitPath
 * @returns {string | null}
 */
function resolveLibraryDbPathForBackfill(db, explicitPath) {
  if (typeof explicitPath === 'string' && explicitPath.trim() && explicitPath.trim() !== ':memory:') {
    return existsSync(explicitPath.trim()) ? explicitPath.trim() : null;
  }
  try {
    const dbList = db?.prepare?.('PRAGMA database_list').all() ?? [];
    const mainEntry = dbList.find((row) => row?.name === 'main' && typeof row?.file === 'string' && row.file);
    if (!mainEntry || !mainEntry.file || mainEntry.file === ':memory:') return null;
    const dir = path.dirname(mainEntry.file);
    const base = path.basename(mainEntry.file).toLowerCase();
    const candidates = base === 'rag.db'
      ? [path.join(dir, 'library.db'), path.join(dir, 'paperquay-library.sqlite')]
      : [path.join(dir, 'paperquay-library.sqlite'), path.join(dir, 'library.db')];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Read bibliographic metadata (`item_type`, `isbn`, `publisher`, `institution`,
 * `report_number`, `title`) from `library.sqlite` read-only with ZERO PDF.js I/O.
 * Tolerates minimal test schemas missing optional columns.
 *
 * @param {any} db
 * @param {string} documentKey
 * @param {string | null | undefined} [libraryDatabasePath]
 * @returns {{
 *   itemType?: string;
 *   isbn?: string;
 *   publisher?: string;
 *   institution?: string;
 *   reportNumber?: string;
 *   title?: string;
 * } | null}
 */
function readPaperMetadataForBackfill(db, documentKey, libraryDatabasePath = null) {
  const paperId = canonicalPaperId(documentKey);
  if (!paperId) return null;
  const libPath = resolveLibraryDbPathForBackfill(db, libraryDatabasePath);
  if (!libPath) return null;

  let library = null;
  try {
    library = openSqliteWithTimeout(libPath, { readOnly: true });
    const hasPapers = Boolean(
      library.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='papers'").get(),
    );
    if (!hasPapers) return null;
    const cols = new Set(
      library.prepare('PRAGMA table_info(papers)').all().map((row) => String(row.name)),
    );
    const selectCols = [];
    if (cols.has('item_type')) selectCols.push('item_type AS itemType');
    if (cols.has('isbn')) selectCols.push('isbn');
    if (cols.has('publisher')) selectCols.push('publisher');
    if (cols.has('institution')) selectCols.push('institution');
    if (cols.has('report_number')) selectCols.push('report_number AS reportNumber');
    if (cols.has('title')) selectCols.push('title');
    if (selectCols.length === 0) return null;

    const row = library.prepare(`SELECT ${selectCols.join(', ')} FROM papers WHERE id = ?`).get(paperId);
    if (!row) return null;
    /** @type {Record<string, string>} */
    const meta = {};
    for (const key of ['itemType', 'isbn', 'publisher', 'institution', 'reportNumber', 'title']) {
      const val = cleanString(row[key]);
      if (val) meta[key] = val;
    }
    return Object.keys(meta).length > 0 ? meta : null;
  } catch {
    return null;
  } finally {
    try {
      library?.close?.();
    } catch {
      // Ignore close errors.
    }
  }
}

/**
 * Throw a coded PaperQuay source barrier error for blocked/stale `writeDerived` outcomes.
 * @param {string | undefined} reason
 */
function throwDerivedBarrierError(reason) {
  if (reason === 'excluded' || reason === 'paper_missing') {
    throw new Error('rag_index_excluded');
  }
  if (reason === 'paused') {
    throw new Error('rag_source_paused');
  }
  if (reason === 'ambiguous') {
    throw new Error('MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW');
  }
  if (reason === 'source_missing') {
    throw new Error('rag_source_missing');
  }
  if (reason === 'library_unavailable') {
    throw new Error('rag_source_library_unavailable');
  }
  throw new Error('rag_source_revision_mismatch');
}

/**
 * Single-flight, generation-guarded background structure backfill controller for `ragStore.cjs`.
 *
 * @param {{
 *   getDb: () => any;
 *   isClosed: () => boolean;
 *   readOnly: boolean;
 *   deferStructureBackfill: boolean;
 *   schema: any;
 *   indexing: any;
 *   barrier: any;
 * }} deps
 */
function createStructureBackfillController({
  getDb,
  isClosed,
  readOnly,
  deferStructureBackfill,
  schema,
  indexing,
  barrier,
}) {
  let generation = 0;
  /** @type {{ type: 'immediate'; handle: ReturnType<typeof setImmediate> } | { type: 'timeout'; handle: ReturnType<typeof setTimeout> } | null} */
  let timer = null;
  let retryCount = 0;
  /** @type {{ scanComplete: boolean; running: boolean; scanned: number; written: number; skipped: number; blocked: number; deferred: number; cursor: { documentKey: string; sourceType: string } | null; lastError: string | null; deferredQueue: Array<any> }} */
  const state = {
    scanComplete: false,
    running: false,
    scanned: 0,
    written: 0,
    skipped: 0,
    blocked: 0,
    deferred: 0,
    cursor: null,
    lastError: null,
    deferredQueue: [],
  };

  function readPersistedCursor() {
    const db = getDb();
    if (!db || !db.isOpen) return null;
    const metaKey = schema.STRUCTURE_BACKFILL_CURSOR_KEY || 'structure_backfill_cursor_v1';
    try {
      const raw = schema.readStoreMeta(db, metaKey);
      if (!raw || typeof raw !== 'string') return null;
      const trimmed = raw.trim();
      if (!trimmed) return null;
      const parsed = JSON.parse(trimmed);
      if (
        parsed
        && typeof parsed === 'object'
        && typeof parsed.documentKey === 'string'
        && typeof parsed.sourceType === 'string'
      ) {
        return { documentKey: parsed.documentKey, sourceType: parsed.sourceType };
      }
      return null;
    } catch {
      return null;
    }
  }

  function reset() {
    retryCount = 0;
    state.scanComplete = false;
    state.running = false;
    state.scanned = 0;
    state.written = 0;
    state.skipped = 0;
    state.blocked = 0;
    state.deferred = 0;
    state.cursor = null;
    state.lastError = null;
    state.deferredQueue = [];
  }

  function cancel() {
    generation += 1;
    if (timer !== null) {
      if (timer.type === 'immediate') {
        clearImmediate(timer.handle);
      } else {
        clearTimeout(timer.handle);
      }
      timer = null;
    }
    state.running = false;
  }

  function step(stepOptions = {}) {
    const db = getDb();
    if (readOnly || isClosed() || !db || !db.isOpen) {
      return {
        scanComplete: true,
        scanned: 0,
        written: 0,
        skipped: 0,
        blocked: 0,
        deferred: 0,
        cursor: null,
      };
    }
    /** @type {Record<string, any>} */
    const normalizedOptions = stepOptions && typeof stepOptions === 'object' ? stepOptions : {};
    try {
      const outcome = indexing.stepDocumentStructureBackfill(
        db,
        {
          ...normalizedOptions,
          deferredQueue: state.deferredQueue,
          readPaperMeta: normalizedOptions.readPaperMeta
            ?? ((docKey) => readPaperMetadataForBackfill(db, docKey, normalizedOptions.libraryDatabasePath)),
        },
        barrier,
      );
      state.scanComplete = Boolean(outcome?.scanComplete);
      state.scanned += Number(outcome?.scanned) || 0;
      state.written += Number(outcome?.written) || 0;
      state.skipped += Number(outcome?.skipped) || 0;
      state.blocked += Number(outcome?.blocked) || 0;
      state.deferred += Number(outcome?.deferred) || 0;
      state.cursor = outcome?.cursor ?? null;
      state.lastError = null;
      if (state.scanComplete && timer !== null) {
        cancel();
      }
      return outcome;
    } catch (error) {
      state.lastError = toError(error);
      throw error;
    }
  }

  function schedule(delayMs = 0) {
    if (readOnly || deferStructureBackfill || isClosed() || timer !== null) {
      return;
    }
    const activeGen = generation;
    state.running = true;
    const onTick = () => {
      timer = null;
      const db = getDb();
      if (activeGen !== generation || isClosed() || !db || !db.isOpen) {
        state.running = false;
        return;
      }
      try {
        const outcome = step();
        retryCount = 0;
        if (!outcome?.scanComplete && activeGen === generation && !isClosed() && db.isOpen) {
          schedule(0);
        } else {
          state.running = false;
        }
      } catch (error) {
        retryCount += 1;
        state.lastError = toError(error);
        if (
          retryCount <= STRUCTURE_BACKFILL_MAX_RETRIES
          && activeGen === generation
          && !isClosed()
          && db.isOpen
        ) {
          const backoffMs = Math.min(5000, 100 * (2 ** (retryCount - 1)));
          schedule(backoffMs);
        } else {
          state.running = false;
          console.warn('[paperquay] RAG document structure backfill paused.', state.lastError);
        }
      }
    };

    if (delayMs <= 0) {
      const handle = setImmediate(onTick);
      if (typeof handle.unref === 'function') handle.unref();
      timer = { type: 'immediate', handle };
    } else {
      const handle = setTimeout(onTick, delayMs);
      if (typeof handle.unref === 'function') handle.unref();
      timer = { type: 'timeout', handle };
    }
  }

  function status() {
    return {
      scanComplete: state.scanComplete,
      running: state.running,
      cursor: readPersistedCursor(),
      deferredCount: state.deferredQueue.length,
      scanned: state.scanned,
      written: state.written,
      skipped: state.skipped,
      blocked: state.blocked,
      lastError: state.lastError,
    };
  }

  return { cancel, reset, schedule, status, step };
}

function saveNodeSummariesBatchWithBarrier(db, barrier, indexing, request) {
  const result = barrier.writeDerived(db, request, () => indexing.saveNodeSummariesBatch(db, request));
  if (
    result
    && (result.status === 'blocked' || result.status === 'stale')
    && result.updatedCount === undefined
  ) {
    throwDerivedBarrierError(result.reason);
  }
  return result;
}

module.exports = {
  createStructureBackfillController,
  readPaperMetadataForBackfill,
  resolveLibraryDbPathForBackfill,
  saveNodeSummariesBatchWithBarrier,
  throwDerivedBarrierError,
};
