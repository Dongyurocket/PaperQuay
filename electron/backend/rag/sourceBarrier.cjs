const { existsSync } = require('node:fs');
const { canonicalPaperId, paperIdCandidates } = require('../../../src/shared/paperIdentity.cjs');
const { openSqliteWithTimeout, withTransaction } = require('../nodeSqlite.cjs');

function hasTable(db, name) {
  return Boolean(db?.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function hasColumn(db, tableName, columnName) {
  if (!hasTable(db, tableName)) return false;
  return db.prepare(`PRAGMA table_info(${tableName})`).all().some((column) => column.name === columnName);
}

function readAmbiguousAttachmentPaperIds(library, idFilter = '') {
  const ambiguous = new Set();
  if (!library || !hasTable(library, 'attachments')) return ambiguous;
  const params = idFilter ? [idFilter] : [];
  const rows = library.prepare(`
    SELECT paper_id AS paperId
    FROM attachments
    WHERE (kind = 'pdf' OR kind IS NULL OR trim(kind) = '')
      ${idFilter ? 'AND paper_id = ?' : ''}
    GROUP BY paper_id
    HAVING COUNT(*) > 1
  `).all(...params);
  for (const row of rows) {
    if (row?.paperId) ambiguous.add(row.paperId);
  }
  return ambiguous;
}

// A missing stamp belongs to the pre-lifecycle index (revision zero).
function readSourceBarrier(library, rag, request = null) {
  const blocked = new Set();
  const revisions = new Map();
  const idFilter = canonicalPaperId(request?.documentKey);
  const ambiguousByAttachments = readAmbiguousAttachmentPaperIds(library, idFilter);
  for (const id of ambiguousByAttachments) {
    blocked.add(id);
  }
  if (hasTable(library, 'paper_pdf_sources')) {
    const params = idFilter ? [idFilter] : [];
    const indexed = new Map();
    if (hasTable(rag, 'rag_pdf_sources')) {
      for (const row of rag.prepare(`SELECT paper_id, source_revision FROM rag_pdf_sources
        ${idFilter ? 'WHERE paper_id=?' : ''}`).all(...params)) {
        indexed.set(row.paper_id, row.source_revision);
      }
    }
    const hasSourceStatus = hasColumn(library, 'paper_pdf_sources', 'source_status');
    const rows = library.prepare(`
      SELECT p.id AS paper_id, COALESCE(s.source_revision,0) AS source_revision, s.primary_attachment_id,
             s.source_paused, ${hasSourceStatus ? 's.source_status' : 'NULL'} AS source_status, p.rag_enabled
      FROM papers p LEFT JOIN paper_pdf_sources s ON p.id=s.paper_id
      ${idFilter ? 'WHERE p.id=?' : ''}
    `).all(...params);
    for (const row of rows) {
      const id = row.paper_id;
      revisions.set(id, row.source_revision);
      const isAmbiguous = row.source_status === 'ambiguous' || ambiguousByAttachments.has(id);
      // A legacy index can represent imported text that never had a PDF.
      // Once stamped or changed, it always needs a live primary attachment.
      if (isAmbiguous
          || (idFilter && request?.sourceRevision !== undefined && row.source_revision !== request.sourceRevision)
          || (idFilter && request?.primaryAttachmentId !== undefined && request.primaryAttachmentId !== null
              && row.primary_attachment_id !== request.primaryAttachmentId)
          || (!row.primary_attachment_id && (row.source_revision > 0 || indexed.has(id)))
          || row.source_paused || !row.rag_enabled
          || row.source_revision !== (indexed.get(id) ?? 0)) {
        blocked.add(id);
      }
    }
    for (const id of indexed.keys()) {
      if (!revisions.has(id)) blocked.add(id);
    }
  }
  return { blocked, revisions };
}

// Pin a search to its starting generation even if a new index finishes during reranking.
function blockedSince(before, after) {
  const blocked = new Set([...before.blocked, ...after.blocked]);
  for (const [id, revision] of before.revisions) {
    if (after.revisions.get(id) !== revision) blocked.add(id);
  }
  for (const [id, revision] of after.revisions) {
    if ((before.revisions.get(id) ?? 0) !== revision) blocked.add(id);
  }
  return blocked;
}

function assertSource(source, request, allowResume = false) {
  if (source.ragEnabled === false) throw new Error('rag_index_excluded');
  if (source.ambiguous || source.sourceStatus === 'ambiguous' || (source.pdfCount ?? 0) > 1) {
    throw new Error('MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW');
  }
  if (source.sourceRevision == null) return;
  if (source.sourceRevision !== (request.sourceRevision === undefined ? 0 : request.sourceRevision)) {
    throw new Error('rag_source_revision_mismatch');
  }
  if (source.primaryAttachmentId === null) throw new Error('rag_source_missing');
  if (request?.primaryAttachmentId !== undefined && request.primaryAttachmentId !== null
      && source.primaryAttachmentId !== request.primaryAttachmentId) {
    throw new Error('rag_source_attachment_mismatch');
  }
  if (source.sourcePaused && !(allowResume && request.rebuild === true && request.sourceRevision != null)) {
    throw new Error('rag_source_paused');
  }
}

function createSourceBarrier(appPaths, getDb) {
  const filename = appPaths.libraryDatabasePath;
  function withLibrary(write, operation) {
    if (!filename || filename === ':memory:') return operation(null);
    if (!existsSync(filename)) {
      if (hasTable(getDb(), 'rag_pdf_sources')) throw new Error('rag_source_library_unavailable');
      return operation(null);
    }
    const library = openSqliteWithTimeout(filename, { readOnly: !write });
    try {
      return operation(library);
    } finally {
      library.close();
    }
  }

  function snapshot(request = null) {
    return withLibrary(false, (library) => readSourceBarrier(library, getDb(), request));
  }

  function scoped(request, barrier = snapshot(request)) {
    if (!barrier.blocked.size) return request;
    const excluded = new Set(request?.excludedDocumentKeys ?? []);
    for (const id of barrier.blocked) {
      for (const key of paperIdCandidates(id)) excluded.add(key);
    }
    return { ...(request && typeof request === 'object' ? request : {}), excludedDocumentKeys: [...excluded] };
  }

  // Synchronous SQLite searches can overlap a lifecycle commit on another thread.
  function readWithSnapshot(request, operation, before = snapshot(request)) {
    const firstResult = operation(scoped(request, before));
    if (!before.revisions.size && !before.blocked.size) {
      const afterEmpty = snapshot(request);
      if (!afterEmpty.revisions.size && !afterEmpty.blocked.size) {
        return { result: firstResult, snapshot: afterEmpty };
      }
      const blocked = blockedSince(before, afterEmpty);
      const retryResult = operation(scoped(request, { blocked, revisions: afterEmpty.revisions }));
      return { result: retryResult, snapshot: snapshot(request) };
    }
    const after = snapshot(request);
    const blocked = blockedSince(before, after);
    if (blocked.size === before.blocked.size) {
      return { result: firstResult, snapshot: after };
    }
    const retryResult = operation(scoped(request, { blocked, revisions: after.revisions }));
    const finalAfter = snapshot(request);
    const finalBlocked = blockedSince(before, finalAfter);
    if (finalBlocked.size !== blocked.size) {
      return {
        result: operation(scoped(request, { blocked: finalBlocked, revisions: finalAfter.revisions })),
        snapshot: finalAfter,
      };
    }
    return { result: retryResult, snapshot: finalAfter };
  }

  function read(request, operation, before = snapshot(request)) {
    return readWithSnapshot(request, operation, before).result;
  }

  function backfill(db, documentKey, operation) {
    return withLibrary(true, (library) => {
      if (!library || (!hasTable(library, 'paper_pdf_sources') && !hasTable(library, 'attachments'))) {
        return operation();
      }
      return withTransaction(library, () => {
        const current = readSourceBarrier(library, db, { documentKey });
        if (!current.blocked.has(canonicalPaperId(documentKey))) operation();
      });
    });
  }

  function check(request) {
    const id = canonicalPaperId(request.documentKey);
    if (!id || request.sourceType === 'note') return;
    withLibrary(false, (library) => {
      if (!library) return;
      const hasSources = hasTable(library, 'paper_pdf_sources');
      const hasAttachments = hasTable(library, 'attachments');
      if (!hasSources && !hasAttachments) return;
      const row = currentSource(library, id);
      if (row?.ambiguous) throw new Error('MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW');
      if (!hasSources) return;
      if (row?.sourceRevision == null) throw new Error('rag_source_missing');
      assertSource(row, request, true);
    });
  }

  function currentSource(library, id) {
    const hasSources = hasTable(library, 'paper_pdf_sources');
    const hasSourceStatus = hasSources && hasColumn(library, 'paper_pdf_sources', 'source_status');
    const row = hasSources
      ? library.prepare(`
          SELECT p.rag_enabled, s.primary_attachment_id AS primaryAttachmentId,
                 s.source_revision AS sourceRevision, s.source_paused AS sourcePaused,
                 ${hasSourceStatus ? 's.source_status' : 'NULL'} AS sourceStatus
          FROM papers p LEFT JOIN paper_pdf_sources s ON s.paper_id=p.id WHERE p.id=?
        `).get(id)
      : (hasTable(library, 'papers')
        ? library.prepare('SELECT rag_enabled FROM papers WHERE id=?').get(id)
        : null);
    if (!row) return row;
    const pdfCount = hasTable(library, 'attachments')
      ? Number(library.prepare(
          "SELECT COUNT(*) AS count FROM attachments WHERE paper_id=? AND (kind='pdf' OR kind IS NULL OR trim(kind)='')",
        ).get(id)?.count) || 0
      : 0;
    const ambiguous = row.sourceStatus === 'ambiguous' || pdfCount > 1;
    const sourceStatus = ambiguous
      ? 'ambiguous'
      : (row.sourceStatus ?? (row.primaryAttachmentId ? 'single' : 'missing'));
    return {
      ...row,
      primaryAttachmentId: ambiguous ? null : (row.primaryAttachmentId ?? null),
      sourceRevision: row.sourceRevision ?? null,
      sourcePaused: Boolean(row.sourcePaused),
      sourceStatus,
      pdfCount,
      ambiguous,
      ragEnabled: Boolean(row.rag_enabled),
    };
  }

  function write(method, request, operation) {
    const id = canonicalPaperId(request?.documentKey);
    if (!id || request.sourceType === 'note') return operation();
    return withLibrary(true, (library) => {
      if (!library) return operation();
      const hasSources = hasTable(library, 'paper_pdf_sources');
      const hasAttachments = hasTable(library, 'attachments');
      if (!hasSources && !hasAttachments) return operation();
      // Serialize with attachment commits and membership changes across processes.
      return withTransaction(library, () => {
        const row = currentSource(library, id);
        if (row?.ambiguous) {
          throw new Error('MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW');
        }
        if (!hasSources) {
          if (row?.ragEnabled === false) throw new Error('rag_index_excluded');
          return operation();
        }
        const db = getDb();
        const stamp = hasTable(db, 'rag_pdf_sources')
          ? db.prepare('SELECT source_revision FROM rag_pdf_sources WHERE paper_id=?').get(id)
          : null;
        // Legacy direct imports include text-only papers and orphan rows awaiting pruning.
        // IPC separately checks membership. Never adopt old text into a tracked generation.
        const legacyImport = request.sourceRevision === undefined
          && !request.rebuild && !stamp && !row?.sourcePaused;
        if (legacyImport && method === 'indexDocument' && row?.sourceRevision == null) {
          if (row?.ragEnabled === false) return;
          return operation();
        }
        if (!row) {
          if (id.startsWith('paper_') || request.documentKey.startsWith('native-library:') || request.sourceRevision != null || stamp) {
            throw new Error('rag_index_excluded: paper_missing');
          }
          return operation();
        }
        if (row.sourceRevision == null) throw new Error('rag_source_missing');
        if (legacyImport && row.sourceRevision === 0 && !row.primaryAttachmentId && row.ragEnabled) {
          return operation();
        }
        const start = ['indexDocument', 'indexDocumentLexical', 'prepareStagedRebuild'].includes(method);
        assertSource(row, request, start);
        if ((stamp?.source_revision ?? 0) !== row.sourceRevision) {
          // A crash between purge and stamp leaves the old generation blocked.
          require('./indexing.cjs').removeDocumentIndex(db, { documentKey: id });
        }
        if (stamp?.source_revision !== row.sourceRevision) {
          db.exec('CREATE TABLE IF NOT EXISTS rag_pdf_sources(paper_id TEXT PRIMARY KEY, source_revision INTEGER NOT NULL)');
          db.prepare(`INSERT INTO rag_pdf_sources VALUES (?,?)
            ON CONFLICT(paper_id) DO UPDATE SET source_revision=excluded.source_revision`).run(id, row.sourceRevision);
        }
        const result = operation();
        if (row.sourcePaused) {
          const hasSourceStatus = hasColumn(library, 'paper_pdf_sources', 'source_status');
          const statusGuard = hasSourceStatus ? " AND COALESCE(source_status,'single') != 'ambiguous'" : '';
          library.prepare(`UPDATE paper_pdf_sources SET source_paused=0 WHERE paper_id=? AND source_revision=?${statusGuard}`)
            .run(id, row.sourceRevision);
        }
        return result;
      });
    });
  }

  function writeDerived(db, request, operation) {
    if (!filename || filename === ':memory:') return operation();
    const resolveTargetDb = () => db || (typeof getDb === 'function' ? getDb() : null);
    if (!existsSync(filename)) {
      const targetDb = resolveTargetDb();
      if (hasTable(targetDb, 'rag_pdf_sources')) {
        return { status: 'blocked', reason: 'library_unavailable' };
      }
      return operation();
    }
    const library = openSqliteWithTimeout(filename, { readOnly: false });
    try {
      return withTransaction(library, () => {
        const hasSources = hasTable(library, 'paper_pdf_sources');
        const hasAttachments = hasTable(library, 'attachments');
        if (!hasSources && !hasAttachments) return operation();
        const canonicalId = canonicalPaperId(request?.documentKey);
        if (!canonicalId || request?.sourceType === 'note') return operation();
        const row = currentSource(library, canonicalId);
        const targetDb = resolveTargetDb();
        const stamp = hasTable(targetDb, 'rag_pdf_sources')
          ? targetDb.prepare('SELECT source_revision FROM rag_pdf_sources WHERE paper_id=?').get(canonicalId)
          : null;
        if (!row) {
          const isManagedKey = canonicalId.startsWith('paper_')
            || String(request?.documentKey || '').trim().startsWith('native-library:')
            || request?.sourceRevision != null
            || stamp != null;
          if (isManagedKey) return { status: 'blocked', reason: 'paper_missing' };
          return operation();
        }
        if (row.ambiguous) return { status: 'blocked', reason: 'ambiguous' };
        if (row.ragEnabled === false) return { status: 'blocked', reason: 'excluded' };
        if (!hasSources) return operation();
        if (row.sourceRevision == null) return { status: 'blocked', reason: 'source_missing' };
        if (row.sourcePaused === true) return { status: 'blocked', reason: 'paused' };
        if (!row.primaryAttachmentId && (row.sourceRevision > 0 || stamp != null)) {
          return { status: 'blocked', reason: 'source_missing' };
        }
        if (
          (request?.sourceRevision !== undefined && row.sourceRevision !== request.sourceRevision)
          || (request?.primaryAttachmentId != null && row.primaryAttachmentId !== request.primaryAttachmentId)
        ) {
          return { status: 'stale', reason: 'source_changed' };
        }
        if ((stamp?.source_revision ?? 0) !== row.sourceRevision) {
          return { status: 'stale', reason: 'revision_mismatch' };
        }
        return operation({
          sourceRevision: row.sourceRevision,
          primaryAttachmentId: row.primaryAttachmentId,
        });
      });
    } finally {
      library.close();
    }
  }

  return { snapshot, scoped, write, writeDerived, check, backfill, read, readWithSnapshot };
}

module.exports = { assertSource, blockedSince, createSourceBarrier, readSourceBarrier };
