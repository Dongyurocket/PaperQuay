'use strict';

/**
 * Batch D2 Notes Governance MCP + Operation Catalog domain (6 tools: 4 RO + 2 W):
 * - `get_notes_index_status` (RO): FTS5 + vector coverage & lag status
 * - `rebuild_notes_index` (W · Class A): rebuild FTS5 + optional vectors (`mode: 'auto' | 'fts' | 'hybrid'`)
 * - `list_note_trash` (RO): list soft-deleted notes recoverable from trash
 * - `restore_note` (W · Class A): restore note from trash preserving anchors & folder
 * - `list_note_revisions` (RO): list note revision snapshots (or read a snapshot by `revisionId`)
 * - `get_note_backlinks` (RO): list incoming wiki-link backlinks + optional unlinked mentions
 *
 * Strict read/write separation: RO tools exclusively use read-only SQLite handles (`service.getNotesDb()`,
 * `service.getRagDb({ withVec: false })`) and never mutate files or invoke `assertWritable`.
 */

const fs = require('node:fs');
const { paperIdCandidates } = require('../../../src/shared/paperIdentity.cjs');
const { createOperationError, createProgressEvent, defineOperation } = require('../../core/operationCatalog.cjs');
const { sanitizeErrorForExternal } = require('../../shared/mcpSecretGuard.cjs');
const { DatabaseSync, withTransaction } = require('../../backend/nodeSqlite.cjs');
const { recordExternalWrite } = require('../../backend/externalWriteMarker.cjs');
const { checkNotesFtsHealth, noteSignature } = require('../../backend/noteSearch.cjs');
const { indexNote, noteModelKey, resolveNoteEmbedding } = require('../../backend/noteEmbedding.cjs');
const { createNoteStore } = require('../../backend/noteStore.cjs');
const { createRagStore } = require('../../backend/ragStore.cjs');
const { inspectIndexingRuntime } = require('../../backend/rag/indexPipeline.cjs');
const {
  boundedInt,
  cleanString,
  getTableColumns,
  slimNote,
} = require('./shared.cjs');

const VALID_REBUILD_MODES = Object.freeze(['auto', 'fts', 'hybrid']);
const MAX_SIGNATURE_AUDIT_NOTES = 5000;
const MAX_CONTENT_JSON_CHARS = 2_000_000;

const ALLOW_WHILE_APP_RUNNING_SCHEMA = {
  type: 'boolean',
  description:
    'Allow a checked parallel write while the PaperQuay desktop app is running (default false). Optional when autonomous parallel write mode is enabled.',
  default: false,
};

/**
 * Safely parse JSON text.
 * @param {unknown} value
 * @param {any} fallback
 * @returns {any}
 */
function parseJsonSafe(value, fallback = null) {
  if (typeof value !== 'string' || !value.trim()) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

/**
 * @param {any} db
 * @param {string} tableName
 * @returns {boolean}
 */
function tableExists(db, tableName) {
  if (!db) return false;
  try {
    return Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName),
    );
  } catch {
    return false;
  }
}

/**
 * Resolve an injected embedding batch function from `service` if tests provided one.
 * @param {any} service
 * @returns {((texts: string[], config: Record<string, any>) => Promise<number[][]>) | undefined}
 */
function resolveServiceEmbedBatchFn(service) {
  if (typeof service?.embedBatchFn === 'function') {
    return service.embedBatchFn;
  }
  if (service?.hasCustomEmbedFn === true && typeof service.embedFn === 'function') {
    return async (/** @type {string[]} */ texts, /** @type {Record<string, any>} */ cfg) => {
      /** @type {number[][]} */
      const out = [];
      for (const text of texts) {
        out.push(await service.embedFn(text, cfg));
      }
      return out;
    };
  }
  return undefined;
}

/**
 * Record an external write notification on the specified scope, preferring
 * `service.markExternalWrite` so spies and runtime listeners both observe it.
 * @param {any} service
 * @param {'notes' | 'rag'} scope
 * @param {string} [transport]
 */
function emitExternalWrite(service, scope, transport) {
  if (typeof service?.markExternalWrite === 'function') {
    service.markExternalWrite(scope);
    return;
  }
  if (service?.appPaths?.dataDir) {
    try {
      recordExternalWrite(service.appPaths.dataDir, scope, {
        source: transport === 'cli' ? 'cli' : 'mcp',
      });
    } catch {}
  }
}

/**
 * Attach write guard warning if present and not already present on result.
 * @param {Record<string, any>} result
 * @param {{ warning?: string | null } | null | undefined} guard
 * @returns {Record<string, any>}
 */
function withGuardWarning(result, guard) {
  if (guard?.warning && !result.warning) {
    return { ...result, warning: guard.warning };
  }
  return result;
}

/**
 * Build a mention regex matching `noteStore.cjs` unlinked mention semantics.
 * @param {string} title
 * @returns {RegExp}
 */
function mentionPattern(title) {
  const escaped = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const word = '[\\p{L}\\p{M}\\p{N}_]';
  const cjk = '[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}]';
  const boundary = new RegExp(`^(?!${cjk})${word}$`, 'u');
  const chars = Array.from(title);
  const left = boundary.test(chars[0]) ? `(?<!${word})|(?<=${cjk})` : '';
  const right = boundary.test(chars[chars.length - 1]) ? `(?!${word})|(?=${cjk})` : '';
  return new RegExp(`(?:${left})${escaped}(?:${right})`, 'iu');
}

const SKIP_MENTION_BLOCK_TYPES = new Set(['noteAnchorBlock', 'codeBlock']);
const SKIP_MENTION_INLINE_TYPES = new Set(['wikiLink', 'noteAnchorLink', 'paperReference']);

/**
 * Find an unlinked prose mention in a Tiptap JSON node (read-only mirror of `noteStore.cjs`).
 * @param {any} node
 * @param {RegExp} pattern
 * @param {number[]} [indices]
 * @returns {{ indices: number[]; offset: number; matched: string; nodeCount: number; snippet: string } | null}
 */
function findMentionInNode(node, pattern, indices = []) {
  if (!node || typeof node !== 'object') return null;
  if (SKIP_MENTION_BLOCK_TYPES.has(node.type) || SKIP_MENTION_INLINE_TYPES.has(node.type)) {
    return null;
  }
  if (node.type === 'text' && !node.marks?.some((/** @type {any} */ mark) => ['code', 'link'].includes(mark?.type))) {
    const text = String(node.text || '');
    const prose = text.replace(
      /```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`|\[\[[^\]\n]*\]\]|!?\[[^\]\n]*\]\([^)\n]*\)|https?:\/\/\S+|@[\w:-]+/g,
      (token) => '\uFFFC'.repeat(token.length),
    );
    const match = pattern.exec(prose);
    if (match) {
      const offset = match.index;
      return {
        indices,
        offset,
        matched: match[0],
        nodeCount: 1,
        snippet: text.slice(Math.max(0, offset - 36), offset + match[0].length + 48),
      };
    }
  }
  if (Array.isArray(node.content)) {
    /** @param {any} child */
    const isProse = (child) => child?.type === 'text' &&
      !child.marks?.some((/** @type {any} */ mark) => mark?.type === 'code' || mark?.type === 'link');
    for (let index = 0; index < node.content.length;) {
      if (!isProse(node.content[index])) {
        const hit = findMentionInNode(node.content[index], pattern, [...indices, index]);
        if (hit) return hit;
        index += 1;
        continue;
      }
      const start = index;
      let text = '';
      while (index < node.content.length && isProse(node.content[index])) {
        text += String(node.content[index].text || '');
        index += 1;
      }
      const hit = findMentionInNode({ type: 'text', text }, pattern);
      if (!hit) continue;
      let first = start;
      while (first < index - 1 && hit.offset >= String(node.content[first].text || '').length) {
        hit.offset -= String(node.content[first].text || '').length;
        first += 1;
      }
      let length = String(node.content[first].text || '').length;
      while (first + hit.nodeCount < index && length < hit.offset + hit.matched.length) {
        length += String(node.content[first + hit.nodeCount].text || '').length;
        hit.nodeCount += 1;
      }
      return { ...hit, indices: [...indices, first] };
    }
  }
  return null;
}

/**
 * Tool 13 (RO): `get_notes_index_status`
 * Inspect notes FTS5 and vector index coverage & lag (strictly read-only).
 *
 * @param {any} service
 */
function getNotesIndexStatus(service) {
  const embedBatchFn = resolveServiceEmbedBatchFn(service);
  const inspected = inspectIndexingRuntime(service.appPaths, { embedBatchFn });
  const runtimeInfo = {
    configured: inspected.runtime.configured,
    supported: inspected.runtime.supported,
    migrationRequired: inspected.runtime.migrationRequired,
    embeddingModelKey: inspected.runtime.embeddingModelKey || null,
  };

  const notesDb = service.getNotesDb();
  if (!notesDb) {
    return {
      available: false,
      totalLiveNotes: 0,
      fts: {
        exists: false,
        stale: false,
        liveCount: 0,
        ftsCount: 0,
        missingCount: 0,
        lagCount: 0,
        coverageRatio: 1,
      },
      vector: {
        ragDbAvailable: false,
        ...runtimeInfo,
        readyCount: 0,
        pendingCount: 0,
        failedCount: 0,
        staleCount: 0,
        unindexedCount: 0,
        orphanCount: 0,
        lagCount: 0,
        coverageRatio: 1,
      },
    };
  }

  /** @type {any} */
  let ragDb = null;
  try {
    const noteCols = getTableColumns(notesDb, 'notes');
    if (noteCols.size === 0) {
      return {
        available: false,
        totalLiveNotes: 0,
        fts: {
          exists: false,
          stale: false,
          liveCount: 0,
          ftsCount: 0,
          missingCount: 0,
          lagCount: 0,
          coverageRatio: 1,
        },
        vector: {
          ragDbAvailable: false,
          ...runtimeInfo,
          readyCount: 0,
          pendingCount: 0,
          failedCount: 0,
          staleCount: 0,
          unindexedCount: 0,
          orphanCount: 0,
          lagCount: 0,
          coverageRatio: 1,
        },
      };
    }

    const ftsHealth = checkNotesFtsHealth(notesDb);
    const liveCount = ftsHealth.liveCount;
    const ftsLag = !ftsHealth.exists
      ? liveCount
      : (ftsHealth.stale ? Math.max(ftsHealth.missingCount, Math.abs(liveCount - ftsHealth.ftsCount)) : 0);
    const ftsCoverage = liveCount === 0
      ? 1
      : Number((Math.max(0, Math.min(liveCount, liveCount - ftsLag)) / liveCount).toFixed(4));

    const liveRows = notesDb.prepare(`
      SELECT id, title, content, content_text, content_json
      FROM notes
      WHERE deleted_at IS NULL
    `).all();
    /** @type {Map<string, any>} */
    const liveById = new Map();
    for (const row of liveRows) {
      liveById.set(String(row.id), row);
    }

    ragDb = service.getRagDb({ withVec: false });
    const ragDbAvailable = Boolean(ragDb && tableExists(ragDb, 'rag_indexes'));
    let readyCount = 0;
    let pendingCount = 0;
    let failedCount = 0;
    let staleCount = 0;
    let unindexedCount = 0;
    let orphanCount = 0;

    if (ragDbAvailable) {
      const idxCols = getTableColumns(ragDb, 'rag_indexes');
      const statusCol = idxCols.has('status') ? 'status' : "'ready' AS status";
      const rows = ragDb.prepare(`
        SELECT
          document_key AS documentKey,
          source_signature AS sourceSignature,
          embedding_model_key AS embeddingModelKey,
          ${statusCol}
        FROM rag_indexes
        WHERE source_type = 'note'
      `).all();

      /** @type {Map<string, { sourceSignature: string; embeddingModelKey: string; status: string }>} */
      const byNoteId = new Map();
      for (const row of rows) {
        const docKey = String(row.documentKey || '');
        const noteId = docKey.startsWith('note:') ? docKey.slice(5) : docKey;
        if (!noteId) continue;
        byNoteId.set(noteId, {
          sourceSignature: String(row.sourceSignature || ''),
          embeddingModelKey: String(row.embeddingModelKey || ''),
          status: String(row.status || 'ready'),
        });
        if (!liveById.has(noteId)) {
          orphanCount += 1;
        }
      }

      const checkSignatures = liveRows.length <= MAX_SIGNATURE_AUDIT_NOTES;
      const activeModelKey = runtimeInfo.embeddingModelKey;

      for (const row of liveRows) {
        const noteId = String(row.id);
        const entry = byNoteId.get(noteId);
        if (!entry) {
          unindexedCount += 1;
          continue;
        }
        if (entry.status === 'failed') {
          failedCount += 1;
          continue;
        }
        if (entry.status === 'pending') {
          pendingCount += 1;
          continue;
        }

        let isStale = false;
        if (activeModelKey && entry.embeddingModelKey && entry.embeddingModelKey !== activeModelKey) {
          isStale = true;
        } else if (checkSignatures) {
          const sig = noteSignature({
            id: noteId,
            title: row.title,
            content: row.content,
            contentText: row.content_text,
            contentJson: parseJsonSafe(row.content_json, null),
          });
          if (entry.sourceSignature !== sig) {
            isStale = true;
          }
        }

        if (isStale) {
          staleCount += 1;
        } else {
          readyCount += 1;
        }
      }
    } else {
      unindexedCount = liveCount;
    }

    const vectorLag = pendingCount + failedCount + staleCount + unindexedCount;
    const vectorCoverage = liveCount === 0
      ? 1
      : Number((readyCount / liveCount).toFixed(4));

    return {
      available: true,
      totalLiveNotes: liveCount,
      fts: {
        exists: ftsHealth.exists,
        stale: ftsHealth.stale,
        liveCount,
        ftsCount: ftsHealth.ftsCount,
        missingCount: ftsHealth.missingCount,
        lagCount: ftsLag,
        coverageRatio: ftsCoverage,
      },
      vector: {
        ragDbAvailable,
        ...runtimeInfo,
        readyCount,
        pendingCount,
        failedCount,
        staleCount,
        unindexedCount,
        orphanCount,
        lagCount: vectorLag,
        coverageRatio: vectorCoverage,
      },
    };
  } finally {
    try { ragDb?.close(); } catch {}
    try { notesDb.close(); } catch {}
  }
}

/**
 * Rebuild `notes_fts` cleanly inside a single transaction without touching `notes` rows.
 * @param {string} notesDatabasePath
 * @returns {{ rebuilt: boolean; indexedCount: number; ftsAvailable: boolean }}
 */
function forceRebuildNotesFts(notesDatabasePath) {
  const db = new DatabaseSync(notesDatabasePath, { timeout: 5000 });
  try {
    if (!tableExists(db, 'notes_fts')) {
      return { rebuilt: false, indexedCount: 0, ftsAvailable: false };
    }
    const indexedCount = withTransaction(db, () => {
      db.prepare('DELETE FROM notes_fts').run();
      db.prepare(`
        INSERT INTO notes_fts (note_id, title, content_text, excerpt)
        SELECT id, title, COALESCE(content_text, content, ''), COALESCE(excerpt, '')
        FROM notes
        WHERE deleted_at IS NULL
      `).run();
      return Number(db.prepare('SELECT COUNT(*) AS n FROM notes_fts').get()?.n) || 0;
    });
    return { rebuilt: true, indexedCount, ftsAvailable: true };
  } finally {
    db.close();
  }
}

/**
 * Tool 14 (W · Class A): `rebuild_notes_index`
 * Rebuild notes FTS5 full-text index and optionally note vectors (`mode: 'auto' | 'fts' | 'hybrid'`).
 *
 * @param {any} service
 * @param {Record<string, any>} [options]
 * @param {{ transport?: string; signal?: AbortSignal; onProgress?: Function }} [ctx]
 */
async function rebuildNotesIndex(service, options = {}, ctx = {}) {
  const guard = service.writeGuard ?? service.assertWritable(options.allowWhileAppRunning === true, { writeClass: 'A' });
  const signal = ctx?.signal;
  /** @param {Record<string, unknown>} payload */
  const emitProgress = (payload) => {
    if (typeof ctx?.onProgress !== 'function') return;
    try {
      ctx.onProgress(createProgressEvent('progress', payload));
    } catch {}
  };

  if (signal?.aborted) {
    throw createOperationError('ABORTED', 'Note index rebuild was aborted', { exitCode: 130 });
  }

  const requestedMode = cleanString(options.mode).toLowerCase() || 'auto';
  if (!VALID_REBUILD_MODES.includes(requestedMode)) {
    throw createOperationError(
      'INVALID_ARGUMENT',
      `mode must be one of: ${VALID_REBUILD_MODES.join(', ')} (got: ${options.mode})`,
      { field: 'mode', value: options.mode },
    );
  }

  const force = options.force !== false;
  const filterNoteIds = Array.isArray(options.noteIds)
    ? [...new Set(options.noteIds.map(cleanString).filter(Boolean))]
    : null;

  // Resolve embedding readiness before mutating when mode === 'hybrid' (fail fast).
  const embedBatchFn = resolveServiceEmbedBatchFn(service);
  const embeddingDisabled = cleanString(process.env.PAPERQUAY_MCP_EMBEDDING).toLowerCase() === 'off';
  const inspected = inspectIndexingRuntime(service.appPaths, { embedBatchFn });
  /** @type {Record<string, any> | null} */
  let embeddingConfig = embeddingDisabled
    ? null
    : (inspected.internal.embeddingConfig || resolveNoteEmbedding(service.appPaths));
  if (!embeddingConfig && embedBatchFn && !embeddingDisabled) {
    embeddingConfig = {
      baseUrl: 'http://localhost',
      model: 'custom-injected-embedding',
      apiKey: '',
      batchSize: 24,
    };
  }

  if (requestedMode === 'hybrid' && !embeddingConfig) {
    throw createOperationError(
      'EMBEDDING_NOT_CONFIGURED',
      'Embedding API is not configured or disabled; cannot run hybrid note index rebuild. Configure Embedding or pass mode: "fts".',
      {
        mode: requestedMode,
        configured: inspected.runtime.configured,
        supported: inspected.runtime.supported,
        migrationRequired: inspected.runtime.migrationRequired,
      },
    );
  }

  // Ensure notes schema via canonical noteStore, collect live notes, then rebuild FTS5 cleanly.
  const noteStore = createNoteStore(service.appPaths);
  /** @type {any[]} */
  let liveNotes = [];
  try {
    liveNotes = noteStore.listAllNotes({ includeDeleted: false });
  } finally {
    noteStore.close();
  }

  if (signal?.aborted) {
    throw createOperationError('ABORTED', 'Note index rebuild was aborted', { exitCode: 130 });
  }

  const targetNotes = filterNoteIds
    ? liveNotes.filter((note) => filterNoteIds.includes(note.id))
    : liveNotes;

  emitProgress({
    completed: 0,
    total: targetNotes.length,
    stage: 'fts',
    status: 'running',
  });

  const ftsResult = forceRebuildNotesFts(service.appPaths.notesDatabasePath);

  emitProgress({
    completed: requestedMode === 'fts' || !embeddingConfig ? targetNotes.length : 0,
    total: targetNotes.length,
    stage: 'fts',
    status: 'completed',
    ftsIndexedCount: ftsResult.indexedCount,
  });

  /** @type {'fts' | 'hybrid'} */
  let resolvedMode = 'fts';
  /** @type {Record<string, any>} */
  const vectorResult = {
    skipped: true,
    reason: requestedMode === 'fts' ? 'FTS_ONLY_MODE' : 'EMBEDDING_NOT_CONFIGURED',
    embeddingModelKey: embeddingConfig ? noteModelKey(embeddingConfig) : null,
    indexedCount: 0,
    unchangedCount: 0,
    failedCount: 0,
    removedOrphanCount: 0,
    errors: /** @type {Array<{ noteId: string; code: string; message: string }>} */ ([]),
  };

  if (requestedMode !== 'fts' && embeddingConfig) {
    resolvedMode = 'hybrid';
    vectorResult.skipped = false;
    vectorResult.reason = null;

    const ragStore = createRagStore(service.appPaths, {
      skipOrphanStagingCleanup: true,
      deferVectorBackfill: true,
    });
    const embedRunner = embedBatchFn
      ? (/** @type {string[]} */ texts, /** @type {any} */ cfg) => embedBatchFn(texts, cfg)
      : undefined;

    try {
      for (let i = 0; i < targetNotes.length; i += 1) {
        const note = targetNotes[i];
        if (signal?.aborted) {
          throw createOperationError('ABORTED', 'Note index rebuild was aborted', { exitCode: 130 });
        }
        try {
          const outcome = await indexNote(
            ragStore,
            { note, embedding: embeddingConfig, force },
            embedRunner,
          );
          if (outcome.indexed) {
            vectorResult.indexedCount += 1;
            emitProgress({
              completed: i + 1,
              total: targetNotes.length,
              currentId: note.id,
              stage: 'vector',
              status: 'indexed',
            });
          } else if (outcome.unchanged) {
            vectorResult.unchangedCount += 1;
            emitProgress({
              completed: i + 1,
              total: targetNotes.length,
              currentId: note.id,
              stage: 'vector',
              status: 'unchanged',
            });
          } else {
            emitProgress({
              completed: i + 1,
              total: targetNotes.length,
              currentId: note.id,
              stage: 'vector',
              status: 'skipped',
            });
          }
        } catch (error) {
          const sanitized = sanitizeErrorForExternal(error);
          vectorResult.failedCount += 1;
          vectorResult.errors.push({
            noteId: note.id,
            code: sanitized.code,
            message: sanitized.message,
          });
          emitProgress({
            completed: i + 1,
            total: targetNotes.length,
            currentId: note.id,
            stage: 'vector',
            status: 'failed',
            errorCode: sanitized.code,
          });
        }
      }

      // Clean orphan `note:*` entries in full rebuilds.
      if (!filterNoteIds && fs.existsSync(service.appPaths.ragDatabasePath)) {
        const liveIdSet = new Set(liveNotes.map((n) => n.id));
        const ragRo = service.getRagDb({ withVec: false });
        /** @type {string[]} */
        const orphanIds = [];
        if (ragRo) {
          try {
            if (tableExists(ragRo, 'rag_indexes')) {
              const rows = ragRo.prepare("SELECT document_key AS documentKey FROM rag_indexes WHERE source_type = 'note'").all();
              for (const row of rows) {
                const key = String(row.documentKey || '');
                const nid = key.startsWith('note:') ? key.slice(5) : key;
                if (nid && !liveIdSet.has(nid)) orphanIds.push(nid);
              }
            }
          } finally {
            ragRo.close();
          }
        }
        for (let idx = 0; idx < orphanIds.length; idx += 1) {
          if (signal?.aborted) {
            throw createOperationError('ABORTED', 'Note index rebuild was aborted', { exitCode: 130 });
          }
          const orphanId = orphanIds[idx];
          try {
            await ragStore.removeNoteIndex({ id: orphanId });
            vectorResult.removedOrphanCount += 1;
            emitProgress({
              completed: idx + 1,
              total: orphanIds.length,
              currentId: orphanId,
              stage: 'cleanup',
              status: 'removed',
            });
          } catch {}
        }
      }
    } finally {
      try { ragStore.close(); } catch {}
    }
  }

  emitExternalWrite(service, 'notes', ctx?.transport);

  return withGuardWarning({
    mode: requestedMode,
    resolvedMode,
    totalNotesEvaluated: targetNotes.length,
    fts: ftsResult,
    vector: vectorResult,
  }, guard);
}

/**
 * Tool 15 (RO): `list_note_trash`
 * List recoverable soft-deleted notes currently in the trash (strictly read-only).
 *
 * @param {any} service
 * @param {Record<string, any>} [options]
 */
function listNoteTrash(service, options = {}) {
  const limit = boundedInt(options.limit, 50, 1, 500);
  const offset = boundedInt(options.offset, 0, 0, 1_000_000);
  const rawPaperId = cleanString(options.paperId);

  const db = service.getNotesDb();
  if (!db) {
    return { notes: [], total: 0, matchedTotal: 0, offset, limit, hasMore: false, nextOffset: null };
  }

  try {
    const noteCols = getTableColumns(db, 'notes');
    if (noteCols.size === 0 || !noteCols.has('deleted_at')) {
      return { notes: [], total: 0, matchedTotal: 0, offset, limit, hasMore: false, nextOffset: null };
    }

    /** @type {string[]} */
    const where = ['deleted_at IS NOT NULL'];
    /** @type {any[]} */
    const params = [];

    if (rawPaperId) {
      const candidates = paperIdCandidates(rawPaperId);
      if (candidates.length === 0) {
        return { notes: [], total: 0, matchedTotal: 0, offset, limit, hasMore: false, nextOffset: null };
      }
      where.push(`paper_id IN (${candidates.map(() => '?').join(', ')})`);
      params.push(...candidates);
    }

    const whereSql = where.join(' AND ');
    const matchedTotal = Number(
      db.prepare(`SELECT COUNT(*) AS n FROM notes WHERE ${whereSql}`).get(...params)?.n,
    ) || 0;

    const rows = db.prepare(`
      SELECT *
      FROM notes
      WHERE ${whereSql}
      ORDER BY deleted_at DESC, updated_at DESC, id ASC
      LIMIT ? OFFSET ?
    `).all(...params, limit, offset);

    /** @type {Set<string>} */
    const existingFolderIds = new Set();
    if (tableExists(db, 'note_folders')) {
      for (const f of db.prepare('SELECT id FROM note_folders').all()) {
        existingFolderIds.add(String(f.id));
      }
    }

    /** @type {Map<string, string[]>} */
    const tagsByNoteId = new Map();
    if (rows.length > 0 && tableExists(db, 'note_tags')) {
      const noteIds = rows.map((/** @type {any} */ r) => String(r.id));
      const placeholders = noteIds.map(() => '?').join(', ');
      const tagRows = db.prepare(`
        SELECT note_id AS noteId, tag
        FROM note_tags
        WHERE note_id IN (${placeholders})
        ORDER BY tag ASC
      `).all(...noteIds);
      for (const tr of tagRows) {
        const list = tagsByNoteId.get(String(tr.noteId)) ?? [];
        list.push(String(tr.tag));
        tagsByNoteId.set(String(tr.noteId), list);
      }
    }

    const notes = rows.map((/** @type {any} */ row) => {
      const anchors = parseJsonSafe(row.anchors, []);
      const anchorList = Array.isArray(anchors) ? anchors : [];
      const folderId = row.folder_id ? String(row.folder_id) : null;
      return {
        id: String(row.id),
        title: String(row.title ?? ''),
        paperId: String(row.paper_id ?? ''),
        type: String(row.type ?? 'standalone'),
        pageKind: row.page_kind ?? null,
        folderId,
        folderExists: folderId ? existingFolderIds.has(folderId) : null,
        tags: tagsByNoteId.get(String(row.id)) ?? [],
        anchorCount: anchorList.length,
        excerpt: row.excerpt ?? null,
        wordCount: Number(row.word_count) || 0,
        createdAt: Number(row.created_at) || 0,
        updatedAt: Number(row.updated_at) || 0,
        deletedAt: Number(row.deleted_at) || 0,
      };
    });

    const hasMore = offset + notes.length < matchedTotal;
    return {
      notes,
      total: notes.length,
      matchedTotal,
      offset,
      limit,
      hasMore,
      nextOffset: hasMore ? offset + notes.length : null,
    };
  } finally {
    db.close();
  }
}

/**
 * Tool 16 (W · Class A): `restore_note`
 * Restore a soft-deleted note from the trash, preserving all anchors, Tiptap content_json, and folder.
 *
 * @param {any} service
 * @param {Record<string, any>} [options]
 * @param {{ transport?: string }} [ctx]
 */
function restoreNote(service, options = {}, ctx = {}) {
  const noteId = cleanString(options.noteId);
  if (!noteId) {
    throw createOperationError('INVALID_ARGUMENT', 'restore_note requires noteId');
  }

  const guard = service.writeGuard ?? service.assertWritable(options.allowWhileAppRunning === true, { writeClass: 'A' });
  const store = createNoteStore(service.appPaths);
  const { enqueueExternalNote } = require('../../backend/noteEmbedding.cjs');
  store.setMutationListener((/** @type {any} */ note) => {
    enqueueExternalNote(service.appPaths, note);
  });

  try {
    const existing = store.getNote({ id: noteId, includeDeleted: true });
    if (!existing) {
      throw createOperationError('NOTE_NOT_FOUND', `Note does not exist: ${noteId}`, { noteId });
    }
    const alreadyActive = !existing.deletedAt;
    const restored = alreadyActive ? existing : store.restoreNote({ id: noteId });
    if (!alreadyActive) {
      emitExternalWrite(service, 'notes', ctx?.transport);
    }

    return withGuardWarning({
      restored: true,
      alreadyActive,
      noteId: restored.id,
      folderId: restored.folderId ?? null,
      anchorCount: Array.isArray(restored.anchors) ? restored.anchors.length : 0,
      updatedAt: restored.updatedAt,
      note: slimNote(restored),
    }, guard);
  } finally {
    store.close();
  }
}

/**
 * Tool 17 (RO): `list_note_revisions`
 * List revision history snapshots for a note, or read a specific revision's full content via `revisionId`.
 *
 * @param {any} service
 * @param {Record<string, any>} [options]
 */
function listNoteRevisions(service, options = {}) {
  const noteId = cleanString(options.noteId);
  if (!noteId) {
    throw createOperationError('INVALID_ARGUMENT', 'list_note_revisions requires noteId');
  }
  const revisionId = cleanString(options.revisionId);
  const limit = boundedInt(options.limit, 20, 1, 100);
  const includeContent = options.includeContent === true;

  const db = service.getNotesDb();
  if (!db) {
    throw createOperationError('NOTE_NOT_FOUND', `Notes database not found; note ${noteId} does not exist`, { noteId });
  }

  try {
    if (!tableExists(db, 'notes')) {
      throw createOperationError('NOTE_NOT_FOUND', `Note does not exist: ${noteId}`, { noteId });
    }
    const noteRow = db.prepare('SELECT id, title, deleted_at FROM notes WHERE id = ?').get(noteId);
    if (!noteRow) {
      throw createOperationError('NOTE_NOT_FOUND', `Note does not exist: ${noteId}`, { noteId });
    }

    if (!tableExists(db, 'note_revisions')) {
      if (revisionId) {
        throw createOperationError('REVISION_NOT_FOUND', `Revision does not exist: ${revisionId}`, { noteId, revisionId });
      }
      return { noteId, noteTitle: String(noteRow.title ?? ''), revisions: [], total: 0 };
    }

    if (revisionId) {
      const rev = db.prepare(
        'SELECT id, note_id, title, content_json, content_text, reason, created_at FROM note_revisions WHERE id = ? AND note_id = ?',
      ).get(revisionId, noteId);
      if (!rev) {
        throw createOperationError('REVISION_NOT_FOUND', `Revision does not exist: ${revisionId}`, { noteId, revisionId });
      }
      const rawJsonStr = typeof rev.content_json === 'string' ? rev.content_json : '';
      let contentJson = null;
      let contentJsonTruncated = false;
      if (rawJsonStr) {
        if (rawJsonStr.length <= MAX_CONTENT_JSON_CHARS) {
          contentJson = parseJsonSafe(rawJsonStr, null);
        } else {
          contentJsonTruncated = true;
        }
      }
      const contentText = String(rev.content_text ?? '');
      return {
        noteId,
        noteTitle: String(noteRow.title ?? ''),
        revision: {
          id: String(rev.id),
          noteId: String(rev.note_id),
          title: String(rev.title ?? ''),
          reason: String(rev.reason || 'checkpoint'),
          createdAt: Number(rev.created_at) || 0,
          contentFormat: contentJson ? 'tiptap-json' : 'text',
          contentText,
          contentJson,
          contentJsonTruncated,
          charCount: contentText.length,
        },
      };
    }

    const rows = db.prepare(`
      SELECT id, note_id, title, content_json, content_text, reason, created_at
      FROM note_revisions
      WHERE note_id = ?
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `).all(noteId, limit);

    const revisions = rows.map((/** @type {any} */ row) => {
      const contentText = String(row.content_text ?? '');
      /** @type {Record<string, any>} */
      const entry = {
        id: String(row.id),
        noteId: String(row.note_id),
        title: String(row.title ?? ''),
        reason: String(row.reason || 'checkpoint'),
        createdAt: Number(row.created_at) || 0,
        charCount: contentText.length,
        contentPreview: contentText.slice(0, 240),
        hasContentJson: Boolean(row.content_json),
      };
      if (includeContent) {
        const rawJsonStr = typeof row.content_json === 'string' ? row.content_json : '';
        entry.contentText = contentText;
        entry.contentJson = rawJsonStr && rawJsonStr.length <= MAX_CONTENT_JSON_CHARS
          ? parseJsonSafe(rawJsonStr, null)
          : null;
      }
      return entry;
    });

    return {
      noteId,
      noteTitle: String(noteRow.title ?? ''),
      revisions,
      total: revisions.length,
    };
  } finally {
    db.close();
  }
}

/**
 * Tool 18 (RO): `get_note_backlinks`
 * Query incoming wiki-link backlinks to a note, optionally including unlinked title mentions.
 *
 * @param {any} service
 * @param {Record<string, any>} [options]
 */
function getNoteBacklinks(service, options = {}) {
  const noteId = cleanString(options.noteId);
  if (!noteId) {
    throw createOperationError('INVALID_ARGUMENT', 'get_note_backlinks requires noteId');
  }
  const includeUnlinkedMentions = options.includeUnlinkedMentions === true;
  const limit = boundedInt(options.limit, 50, 1, 200);

  const db = service.getNotesDb();
  if (!db) {
    throw createOperationError('NOTE_NOT_FOUND', `Notes database not found; note ${noteId} does not exist`, { noteId });
  }

  try {
    if (!tableExists(db, 'notes')) {
      throw createOperationError('NOTE_NOT_FOUND', `Note does not exist: ${noteId}`, { noteId });
    }
    const target = db.prepare('SELECT id, title FROM notes WHERE id = ? AND deleted_at IS NULL').get(noteId);
    if (!target) {
      throw createOperationError('NOTE_NOT_FOUND', `Note does not exist: ${noteId}`, { noteId });
    }

    /** @type {Array<Record<string, any>>} */
    let backlinks = [];
    if (tableExists(db, 'note_links')) {
      const linkCols = getTableColumns(db, 'note_links');
      const linkTextExpr = linkCols.has('link_text') ? 'COALESCE(link.link_text, source.title)' : 'source.title';
      const linkCreatedExpr = linkCols.has('created_at') ? 'COALESCE(link.created_at, source.created_at)' : 'source.created_at';
      const rows = db.prepare(`
        SELECT
          link.source_note_id AS sourceNoteId,
          link.target_note_id AS targetNoteId,
          ${linkTextExpr} AS linkText,
          ${linkCreatedExpr} AS createdAt,
          source.title AS sourceTitle,
          source.excerpt AS sourceExcerpt,
          source.paper_id AS sourcePaperId,
          source.updated_at AS sourceUpdatedAt
        FROM note_links AS link
        INNER JOIN notes AS source ON source.id = link.source_note_id
        WHERE link.target_note_id = ?
          AND source.deleted_at IS NULL
        ORDER BY source.updated_at DESC, source.id ASC
        LIMIT ?
      `).all(noteId, limit);

      backlinks = rows.map((/** @type {any} */ row) => ({
        sourceNoteId: String(row.sourceNoteId),
        targetNoteId: String(row.targetNoteId),
        linkText: String(row.linkText ?? ''),
        sourceTitle: String(row.sourceTitle ?? ''),
        sourceExcerpt: row.sourceExcerpt ?? null,
        sourcePaperId: row.sourcePaperId ?? null,
        sourceUpdatedAt: Number(row.sourceUpdatedAt) || 0,
        createdAt: Number(row.createdAt) || 0,
      }));
    }

    /** @type {Record<string, any>} */
    const result = {
      noteId,
      title: String(target.title ?? ''),
      backlinks,
      total: backlinks.length,
    };

    if (includeUnlinkedMentions) {
      const title = cleanString(target.title);
      /** @type {Array<Record<string, any>>} */
      const unlinkedMentions = [];
      if (Array.from(title).length >= 2) {
        const pattern = mentionPattern(title);
        const compactTitle = title.replace(/\s/g, '').toLowerCase();
        const hasLinksTable = tableExists(db, 'note_links');
        const readBody = db.prepare('SELECT content_json FROM notes WHERE id = ?');
        const candidateSql = hasLinksTable
          ? `
            SELECT id, title, paper_id AS paperId, updated_at AS updatedAt,
                   COALESCE(NULLIF(content_text, ''), content, '') AS prose
            FROM notes n
            WHERE deleted_at IS NULL
              AND id <> ?
              AND NOT EXISTS (
                SELECT 1 FROM note_links WHERE source_note_id = n.id AND target_note_id = ?
              )
            ORDER BY updated_at DESC, id ASC
          `
          : `
            SELECT id, title, paper_id AS paperId, updated_at AS updatedAt,
                   COALESCE(NULLIF(content_text, ''), content, '') AS prose
            FROM notes n
            WHERE deleted_at IS NULL AND id <> ?
            ORDER BY updated_at DESC, id ASC
          `;
        const candidateRows = hasLinksTable
          ? db.prepare(candidateSql).all(noteId, noteId)
          : db.prepare(candidateSql).all(noteId);

        for (const row of candidateRows) {
          if (unlinkedMentions.length >= limit) break;
          const prose = String(row.prose ?? '');
          if (prose && !pattern.test(prose) && !prose.replace(/\s/g, '').toLowerCase().includes(compactTitle)) {
            continue;
          }
          const rawBody = readBody.get(row.id)?.content_json;
          const root = parseJsonSafe(rawBody, null) || { type: 'text', text: prose };
          const hit = findMentionInNode(root, pattern);
          if (hit) {
            unlinkedMentions.push({
              noteId: String(row.id),
              title: String(row.title ?? ''),
              paperId: row.paperId ?? null,
              updatedAt: Number(row.updatedAt) || 0,
              matched: hit.matched,
              snippet: hit.snippet,
            });
          }
        }
      }
      result.unlinkedMentions = unlinkedMentions;
      result.unlinkedMentionTotal = unlinkedMentions.length;
    }

    return result;
  } finally {
    db.close();
  }
}

const GET_NOTES_INDEX_STATUS_SCHEMA = {
  type: 'object',
  properties: {},
};

const REBUILD_NOTES_INDEX_SCHEMA = {
  type: 'object',
  properties: {
    mode: {
      type: 'string',
      enum: ['auto', 'fts', 'hybrid'],
      default: 'auto',
      description:
        "Rebuild mode: 'auto' (default: rebuild FTS5 and vectors when Embedding is configured, or FTS5-only with diagnostic), 'fts' (FTS5 full-text only, zero network calls), or 'hybrid' (require Embedding and rebuild both FTS5 and vectors).",
    },
    force: {
      type: 'boolean',
      default: true,
      description: 'Force vector re-embedding even when note content signature matches (default true).',
    },
    noteIds: {
      type: 'array',
      items: { type: 'string' },
      description: 'Optional subset of note IDs for vector re-indexing (FTS5 is always synchronized for all live notes).',
    },
    allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA,
  },
};

const LIST_NOTE_TRASH_SCHEMA = {
  type: 'object',
  properties: {
    paperId: {
      type: 'string',
      description: 'Optional paper ID filter for trashed notes.',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 500,
      default: 50,
      description: 'Maximum trashed notes returned per page (1-500, default 50).',
    },
    offset: {
      type: 'integer',
      minimum: 0,
      default: 0,
      description: 'Pagination offset (default 0).',
    },
  },
};

const RESTORE_NOTE_SCHEMA = {
  type: 'object',
  required: ['noteId'],
  properties: {
    noteId: {
      type: 'string',
      description: 'The ID of the trashed note to restore (from list_note_trash).',
    },
    allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA,
  },
};

const LIST_NOTE_REVISIONS_SCHEMA = {
  type: 'object',
  required: ['noteId'],
  properties: {
    noteId: {
      type: 'string',
      description: 'Note ID whose revision snapshots should be queried.',
    },
    revisionId: {
      type: 'string',
      description: 'Optional revision ID to fetch the full snapshot contentText and contentJson.',
    },
    includeContent: {
      type: 'boolean',
      default: false,
      description: 'When listing revisions without revisionId, set true to include full contentText and contentJson on each item.',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 100,
      default: 20,
      description: 'Maximum revision snapshots to return (1-100, default 20).',
    },
  },
};

const GET_NOTE_BACKLINKS_SCHEMA = {
  type: 'object',
  required: ['noteId'],
  properties: {
    noteId: {
      type: 'string',
      description: 'Target note ID whose incoming backlinks should be queried.',
    },
    includeUnlinkedMentions: {
      type: 'boolean',
      default: false,
      description: 'Set true to also detect live notes mentioning this note title without an explicit [[wiki-link]].',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 200,
      default: 50,
      description: 'Maximum backlinks (and unlinked mentions) to return (1-200, default 50).',
    },
  },
};

const NOTES_GOVERNANCE_OPERATION_DEFINITIONS = Object.freeze([
  defineOperation({
    operationId: 'note.index_status',
    domain: 'notesGovernance',
    readOnly: true,
    writeClass: 'read',
    inputSchema: GET_NOTES_INDEX_STATUS_SCHEMA,
    mcpMeta: {
      name: 'get_notes_index_status',
      description:
        'Read-only inspection of PaperQuay notes FTS5 full-text and vector index coverage, stale/unindexed lag counts, orphan vector entries, and sanitized embedding readiness.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      profiles: ['full'],
    },
    cliMeta: {
      path: ['note', 'index-status'],
      summary: 'Inspect notes FTS5 and vector index coverage and lag',
      supportsJsonl: false,
    },
    handler: (ctx) => getNotesIndexStatus(ctx.service),
  }),
  defineOperation({
    operationId: 'note.rebuild_index',
    domain: 'notesGovernance',
    readOnly: false,
    writeClass: 'A',
    inputSchema: REBUILD_NOTES_INDEX_SCHEMA,
    mcpMeta: {
      name: 'rebuild_notes_index',
      description:
        'Rebuild the notes FTS5 full-text index and optionally note vector embeddings (mode: auto | fts | hybrid). Records an external notes write upon completion.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      profiles: ['full'],
    },
    cliMeta: {
      path: ['note', 'rebuild-index'],
      summary: 'Rebuild notes FTS5 index and optional vector embeddings',
      supportsJsonl: true,
    },
    handler: (ctx, input) => rebuildNotesIndex(ctx.service, /** @type {Record<string, any>} */ (input || {}), ctx),
  }),
  defineOperation({
    operationId: 'note.trash',
    domain: 'notesGovernance',
    readOnly: true,
    writeClass: 'read',
    inputSchema: LIST_NOTE_TRASH_SCHEMA,
    mcpMeta: {
      name: 'list_note_trash',
      description:
        'Read-only listing of soft-deleted notes currently in the PaperQuay trash that can be recovered via restore_note.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      profiles: ['full'],
    },
    cliMeta: {
      path: ['note', 'trash'],
      summary: 'List recoverable soft-deleted notes in the trash',
      supportsJsonl: false,
    },
    handler: (ctx, input) => listNoteTrash(ctx.service, /** @type {Record<string, any>} */ (input || {})),
  }),
  defineOperation({
    operationId: 'note.restore',
    domain: 'notesGovernance',
    readOnly: false,
    writeClass: 'A',
    inputSchema: RESTORE_NOTE_SCHEMA,
    mcpMeta: {
      name: 'restore_note',
      description:
        'Restore a soft-deleted note from the trash, preserving all excerpt anchors, Tiptap contentJson, tags, and folder assignment (when the folder still exists), and syncing the notes FTS index.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      profiles: ['full'],
    },
    cliMeta: {
      path: ['note', 'restore'],
      summary: 'Restore a soft-deleted note from the trash',
      supportsJsonl: false,
    },
    handler: (ctx, input) => restoreNote(ctx.service, /** @type {Record<string, any>} */ (input || {}), ctx),
  }),
  defineOperation({
    operationId: 'note.revisions',
    domain: 'notesGovernance',
    readOnly: true,
    writeClass: 'read',
    inputSchema: LIST_NOTE_REVISIONS_SCHEMA,
    mcpMeta: {
      name: 'list_note_revisions',
      description:
        'Read-only query of a note revision history list, or read a specific revision snapshot body (contentText and contentJson) by revisionId.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      profiles: ['full'],
    },
    cliMeta: {
      path: ['note', 'revisions'],
      summary: 'List revision snapshots or inspect a specific revision of a note',
      supportsJsonl: false,
    },
    handler: (ctx, input) => listNoteRevisions(ctx.service, /** @type {Record<string, any>} */ (input || {})),
  }),
  defineOperation({
    operationId: 'note.backlinks',
    domain: 'notesGovernance',
    readOnly: true,
    writeClass: 'read',
    inputSchema: GET_NOTE_BACKLINKS_SCHEMA,
    mcpMeta: {
      name: 'get_note_backlinks',
      description:
        'Read-only query of incoming [[wiki-link]] backlinks pointing to a note, with optional unlinked title mention detection (includeUnlinkedMentions).',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      profiles: ['full'],
    },
    cliMeta: {
      path: ['note', 'backlinks'],
      summary: 'List incoming wiki-link backlinks and optional unlinked mentions for a note',
      supportsJsonl: false,
    },
    handler: (ctx, input) => getNoteBacklinks(ctx.service, /** @type {Record<string, any>} */ (input || {})),
  }),
]);

const NOTES_GOVERNANCE_TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'get_notes_index_status',
    domain: 'notesGovernance',
    method: 'getNotesIndexStatus',
    writeClass: 'read',
    annotations: NOTES_GOVERNANCE_OPERATION_DEFINITIONS[0].mcpMeta.annotations,
    description: NOTES_GOVERNANCE_OPERATION_DEFINITIONS[0].mcpMeta.description,
    inputSchema: GET_NOTES_INDEX_STATUS_SCHEMA,
  },
  {
    name: 'rebuild_notes_index',
    domain: 'notesGovernance',
    method: 'rebuildNotesIndex',
    writeClass: 'A',
    conditional: true,
    annotations: NOTES_GOVERNANCE_OPERATION_DEFINITIONS[1].mcpMeta.annotations,
    description: NOTES_GOVERNANCE_OPERATION_DEFINITIONS[1].mcpMeta.description,
    inputSchema: REBUILD_NOTES_INDEX_SCHEMA,
  },
  {
    name: 'list_note_trash',
    domain: 'notesGovernance',
    method: 'listNoteTrash',
    writeClass: 'read',
    annotations: NOTES_GOVERNANCE_OPERATION_DEFINITIONS[2].mcpMeta.annotations,
    description: NOTES_GOVERNANCE_OPERATION_DEFINITIONS[2].mcpMeta.description,
    inputSchema: LIST_NOTE_TRASH_SCHEMA,
  },
  {
    name: 'restore_note',
    domain: 'notesGovernance',
    method: 'restoreNote',
    writeClass: 'A',
    conditional: true,
    annotations: NOTES_GOVERNANCE_OPERATION_DEFINITIONS[3].mcpMeta.annotations,
    description: NOTES_GOVERNANCE_OPERATION_DEFINITIONS[3].mcpMeta.description,
    inputSchema: RESTORE_NOTE_SCHEMA,
  },
  {
    name: 'list_note_revisions',
    domain: 'notesGovernance',
    method: 'listNoteRevisions',
    writeClass: 'read',
    annotations: NOTES_GOVERNANCE_OPERATION_DEFINITIONS[4].mcpMeta.annotations,
    description: NOTES_GOVERNANCE_OPERATION_DEFINITIONS[4].mcpMeta.description,
    inputSchema: LIST_NOTE_REVISIONS_SCHEMA,
  },
  {
    name: 'get_note_backlinks',
    domain: 'notesGovernance',
    method: 'getNoteBacklinks',
    writeClass: 'read',
    annotations: NOTES_GOVERNANCE_OPERATION_DEFINITIONS[5].mcpMeta.annotations,
    description: NOTES_GOVERNANCE_OPERATION_DEFINITIONS[5].mcpMeta.description,
    inputSchema: GET_NOTE_BACKLINKS_SCHEMA,
  },
]);

module.exports = {
  GET_NOTE_BACKLINKS_SCHEMA,
  GET_NOTES_INDEX_STATUS_SCHEMA,
  LIST_NOTE_REVISIONS_SCHEMA,
  LIST_NOTE_TRASH_SCHEMA,
  NOTES_GOVERNANCE_OPERATION_DEFINITIONS,
  NOTES_GOVERNANCE_TOOL_DEFINITIONS,
  REBUILD_NOTES_INDEX_SCHEMA,
  RESTORE_NOTE_SCHEMA,
  getNoteBacklinks,
  getNotesIndexStatus,
  listNoteRevisions,
  listNoteTrash,
  rebuildNotesIndex,
  restoreNote,
};
