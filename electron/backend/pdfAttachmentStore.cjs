'use strict';

const fs = require('node:fs');
const { createHash, randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { versionConflictError } = require('../shared/recordVersion.cjs');

const LEGACY_SOURCE_UNCONFIRMED_LABEL = '旧版来源待确认';
const MAX_LAZY_HASH_BYTES = 512 * 1024 * 1024;
const SHA256_RE = /^[a-f0-9]{64}$/i;

function normalizeHashValue(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.toLowerCase() : null;
}

/**
 * Structured error for papers with multiple original PDFs (or persisted ambiguity).
 * @param {string | null} [paperId]
 * @param {string[]} [candidateAttachmentIds]
 */
function ambiguousOriginalsError(paperId = null, candidateAttachmentIds = []) {
  const candidates = Array.isArray(candidateAttachmentIds)
    ? candidateAttachmentIds.filter((item) => typeof item === 'string' && item.trim())
    : [];
  /** @type {Error & { code?: string; retryable?: boolean; paperId?: string | null; candidateAttachmentIds?: string[]; recoveryHint?: string }} */
  const error = new Error('MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW');
  error.code = 'MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW';
  error.retryable = false;
  error.paperId = paperId ?? null;
  if (candidates.length > 0) error.candidateAttachmentIds = candidates;
  error.recoveryHint = 'Call set-primary (or resolve-primary) with originalAttachmentId: null and the chosen attachmentId to confirm the primary original PDF and demote sibling originals to version-pdf.';
  return error;
}

function resolveLegacySourceLabel(paperOrSource, citationSource = null) {
  const sourceStatus = paperOrSource?.sourceStatus ?? paperOrSource?.state ?? null;
  if (sourceStatus === 'ambiguous') return LEGACY_SOURCE_UNCONFIRMED_LABEL;
  if (citationSource && typeof citationSource === 'object') {
    const reliable = Boolean(
      citationSource.attachmentId
      || (typeof citationSource.contentHash === 'string' && SHA256_RE.test(citationSource.contentHash.trim()))
      || (Number.isSafeInteger(citationSource.sourceRevision) && citationSource.sourceRevision > 0),
    );
    return reliable ? null : LEGACY_SOURCE_UNCONFIRMED_LABEL;
  }
  const reliable = Boolean(
    sourceStatus === 'single'
    && paperOrSource?.primaryAttachmentId
    && (
      (typeof paperOrSource?.contentHash === 'string' && SHA256_RE.test(paperOrSource.contentHash.trim()))
      || (Number.isSafeInteger(paperOrSource?.sourceRevision) && paperOrSource.sourceRevision > 0)
    ),
  );
  return reliable ? null : LEGACY_SOURCE_UNCONFIRMED_LABEL;
}

function defaultEnsureColumn(db, tableName, columnName, columnDefinition) {
  const columns = db.prepare(`PRAGMA table_info(${tableName})`).all();
  if (columns.some(column => column.name === columnName)) return;
  db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnDefinition}`);
}

function ensurePdfLifecycleSchema(db, ensureColumn = defaultEnsureColumn) {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='attachments'").get()) {
    for (const name of ['variant', 'label', 'version_date', 'source', 'ownership']) {
      ensureColumn(db, 'attachments', name, 'TEXT');
    }
    ensureColumn(db, 'attachments', 'page_count', 'INTEGER');
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS paper_pdf_sources (
      paper_id TEXT PRIMARY KEY REFERENCES papers(id) ON DELETE CASCADE,
      primary_attachment_id TEXT,
      source_revision INTEGER NOT NULL,
      source_paused INTEGER NOT NULL,
      content_hash TEXT,
      source_status TEXT NOT NULL DEFAULT 'single'
    );
    CREATE TABLE IF NOT EXISTS pdf_change_operations (
      request_id TEXT PRIMARY KEY, operation_id TEXT UNIQUE, request_hash TEXT,
      status TEXT, result_json TEXT, recovery_json TEXT, created_at INTEGER,
      lease_owner TEXT, lease_expires_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS pdf_attachment_history (
      paper_id TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
      attachment_id TEXT NOT NULL, source_revision INTEGER NOT NULL,
      operation_id TEXT NOT NULL, kind TEXT NOT NULL, file_name TEXT,
      page_count INTEGER, content_hash TEXT, created_at INTEGER NOT NULL,
      asset_id TEXT,
      PRIMARY KEY (paper_id, attachment_id, operation_id)
    );
    CREATE TABLE IF NOT EXISTS pdf_locator_mappings (
      id TEXT PRIMARY KEY, paper_id TEXT, attachment_id TEXT, note_id TEXT,
      anchor_id TEXT, content_hash TEXT, page_number INTEGER, exact INTEGER,
      action TEXT, created_at INTEGER,
      excerpt TEXT, candidate_context TEXT, page_label TEXT, match_type TEXT,
      geometry_json TEXT, original_attachment_id TEXT, original_page INTEGER,
      original_content_hash TEXT
    );
  `);
  ensureColumn(db, 'paper_pdf_sources', 'source_status', "TEXT NOT NULL DEFAULT 'single'");
  ensureColumn(db, 'pdf_change_operations', 'lease_owner', 'TEXT');
  ensureColumn(db, 'pdf_change_operations', 'lease_expires_at', 'INTEGER');
  ensureColumn(db, 'pdf_attachment_history', 'asset_id', 'TEXT');
  for (const [name, definition] of [
    ['excerpt', 'TEXT'],
    ['candidate_context', 'TEXT'],
    ['page_label', 'TEXT'],
    ['match_type', 'TEXT'],
    ['geometry_json', 'TEXT'],
    ['original_attachment_id', 'TEXT'],
    ['original_page', 'INTEGER'],
    ['original_content_hash', 'TEXT'],
  ]) {
    ensureColumn(db, 'pdf_locator_mappings', name, definition);
  }
}

function backfillPdfSources(db, ensureColumn = defaultEnsureColumn) {
  if (db.isReadOnly) return;
  ensurePdfLifecycleSchema(db, ensureColumn);
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='papers'").get()) return;

  const papers = db.prepare('SELECT id FROM papers').all();
  if (papers.length === 0) return;

  const originalsByPaper = new Map();
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='attachments'").get()) {
    const rows = db.prepare(`
      SELECT paper_id, id, content_hash
      FROM attachments
      WHERE kind = 'pdf'
      ORDER BY paper_id, created_at, id
    `).all();
    for (const row of rows) {
      let list = originalsByPaper.get(row.paper_id);
      if (!list) {
        list = [];
        originalsByPaper.set(row.paper_id, list);
      }
      list.push(row);
    }
  }

  const existingByPaper = new Map(
    db.prepare(`
      SELECT paper_id, primary_attachment_id, source_revision, source_paused, content_hash, source_status
      FROM paper_pdf_sources
    `).all().map((row) => [row.paper_id, row]),
  );

  const upsert = db.prepare(`
    INSERT INTO paper_pdf_sources
      (paper_id, primary_attachment_id, source_revision, source_paused, content_hash, source_status)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(paper_id) DO UPDATE SET
      primary_attachment_id = excluded.primary_attachment_id,
      source_revision = excluded.source_revision,
      source_paused = excluded.source_paused,
      content_hash = excluded.content_hash,
      source_status = excluded.source_status
  `);

  for (const { id: paperId } of papers) {
    const originals = originalsByPaper.get(paperId) ?? [];
    const existing = existingByPaper.get(paperId) ?? null;

    if (originals.length > 1) {
      if (
        !existing
        || existing.source_status !== 'ambiguous'
        || existing.primary_attachment_id !== null
        || Number(existing.source_revision) !== 0
        || Number(existing.source_paused) !== 1
        || existing.content_hash !== null
      ) {
        upsert.run(paperId, null, 0, 1, null, 'ambiguous');
      }
      continue;
    }

    if (originals.length === 0) {
      if (!existing) {
        upsert.run(paperId, null, 0, 0, null, 'missing');
      } else if (
        existing.source_status !== 'ambiguous'
        && (existing.source_status !== 'missing'
          || existing.primary_attachment_id !== null
          || existing.content_hash !== null)
      ) {
        upsert.run(
          paperId,
          null,
          Number(existing.source_revision) || 0,
          Number(existing.source_paused) ? 1 : 0,
          null,
          'missing',
        );
      }
      continue;
    }

    const single = originals[0];
    const nextHash = normalizeHashValue(single.content_hash) ?? normalizeHashValue(existing?.content_hash);
    if (!existing) {
      upsert.run(paperId, single.id, 0, 0, nextHash, 'single');
    } else if (existing.source_status !== 'ambiguous') {
      if (
        existing.source_status !== 'single'
        || existing.primary_attachment_id !== single.id
        || (existing.content_hash ?? null) !== nextHash
      ) {
        upsert.run(
          paperId,
          single.id,
          Number(existing.source_revision) || 0,
          Number(existing.source_paused) ? 1 : 0,
          nextHash,
          'single',
        );
      }
    }
  }
}

function migratePdfSources(db, ensureColumn = defaultEnsureColumn) {
  backfillPdfSources(db, ensureColumn);
}

function primaryOf(attachments) {
  const originals = (attachments || []).filter(item => !item.kind || item.kind === 'pdf');
  if (originals.length !== 1) return null;
  return originals[0];
}

function hasPdfSources(db) {
  return !db.isReadOnly || Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE name='paper_pdf_sources'").get());
}

function hasSourceStatusColumn(db) {
  return Boolean(db.prepare("SELECT 1 FROM pragma_table_info('paper_pdf_sources') WHERE name='source_status'").get());
}

function attachmentColumns(db) {
  return hasPdfSources(db) ? 'variant, label, version_date AS versionDate, source, page_count AS pageCount, ownership,' : '';
}

function buildSourceRecord(row, originals) {
  const persistedAmbiguous = row?.sourceStatus === 'ambiguous';
  const candidateAttachmentIds = (originals || []).map(item => item.id);
  if (persistedAmbiguous || candidateAttachmentIds.length > 1) {
    return {
      sourceStatus: 'ambiguous',
      state: 'ambiguous',
      primaryAttachmentId: null,
      sourceRevision: Number(row?.sourceRevision) || 0,
      sourcePaused: true,
      candidateAttachmentIds,
    };
  }
  if (candidateAttachmentIds.length === 0) {
    return {
      sourceStatus: 'missing',
      state: 'missing',
      primaryAttachmentId: null,
      sourceRevision: Number(row?.sourceRevision) || 0,
      sourcePaused: Boolean(row?.sourcePaused),
    };
  }
  const primaryId = row?.primaryAttachmentId && candidateAttachmentIds.includes(row.primaryAttachmentId)
    ? row.primaryAttachmentId
    : candidateAttachmentIds[0];
  return {
    sourceStatus: 'single',
    state: 'single',
    primaryAttachmentId: primaryId,
    sourceRevision: Number(row?.sourceRevision) || 0,
    sourcePaused: Boolean(row?.sourcePaused),
  };
}

function readSources(db, ids = null) {
  if (!hasPdfSources(db)) return new Map();
  const where = ids ? 'WHERE paper_id IN (SELECT value FROM json_each(?))' : '';
  const params = ids ? [JSON.stringify(ids)] : [];
  const statusExpr = hasSourceStatusColumn(db) ? 'source_status AS sourceStatus,' : "'single' AS sourceStatus,";
  const rows = db.prepare(`SELECT paper_id, primary_attachment_id AS primaryAttachmentId,
    source_revision AS sourceRevision, source_paused AS sourcePaused, ${statusExpr}
    content_hash AS contentHash FROM paper_pdf_sources ${where}`).all(...params);

  const originalsByPaper = new Map();
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='attachments'").get()) {
    const attWhere = ids ? "WHERE kind='pdf' AND paper_id IN (SELECT value FROM json_each(?))" : "WHERE kind='pdf'";
    for (const att of db.prepare(`SELECT paper_id, id FROM attachments ${attWhere} ORDER BY paper_id, created_at, id`).all(...params)) {
      let list = originalsByPaper.get(att.paper_id);
      if (!list) {
        list = [];
        originalsByPaper.set(att.paper_id, list);
      }
      list.push(att);
    }
  }

  const result = new Map();
  for (const row of rows) {
    result.set(row.paper_id, buildSourceRecord(row, originalsByPaper.get(row.paper_id) ?? []));
  }
  for (const [paperId, originals] of originalsByPaper) {
    if (!result.has(paperId)) {
      result.set(paperId, buildSourceRecord(null, originals));
    }
  }
  return result;
}

function readPaperSourceState(db, paperId) {
  const sources = readSources(db, [paperId]);
  const existing = sources.get(paperId);
  if (existing) return existing;
  const originals = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='attachments'").get()
    ? db.prepare("SELECT id FROM attachments WHERE paper_id = ? AND kind = 'pdf' ORDER BY created_at, id").all(paperId)
    : [];
  return buildSourceRecord(null, originals);
}

function sourceFields(state, attachments = []) {
  const originals = (attachments || []).filter(item => !item.kind || item.kind === 'pdf');
  const persistedAmbiguous = state?.sourceStatus === 'ambiguous' || state?.state === 'ambiguous';
  if (persistedAmbiguous || originals.length > 1) {
    const candidateAttachmentIds = originals.length > 0
      ? originals.map(item => item.id)
      : (Array.isArray(state?.candidateAttachmentIds) ? state.candidateAttachmentIds : []);
    return {
      sourceStatus: 'ambiguous',
      state: 'ambiguous',
      primaryAttachmentId: null,
      sourceRevision: Number(state?.sourceRevision) || 0,
      sourcePaused: true,
      candidateAttachmentIds,
    };
  }
  if (originals.length === 0) {
    return {
      sourceStatus: 'missing',
      state: 'missing',
      primaryAttachmentId: null,
      sourceRevision: Number(state?.sourceRevision) || 0,
      sourcePaused: Boolean(state?.sourcePaused),
    };
  }
  const primary = originals.find(item => item.id === state?.primaryAttachmentId) ?? originals[0];
  return {
    sourceStatus: 'single',
    state: 'single',
    primaryAttachmentId: primary?.id ?? null,
    sourceRevision: Number(state?.sourceRevision) || 0,
    sourcePaused: Boolean(state?.sourcePaused),
  };
}

function assertNotAmbiguous(db, paperId, paper = null) {
  const incomingOriginals = Array.isArray(paper?.attachments)
    ? paper.attachments.filter(item => !item.kind || item.kind === 'pdf')
    : [];
  if (incomingOriginals.length > 1 || paper?.sourceStatus === 'ambiguous' || paper?.state === 'ambiguous') {
    throw ambiguousOriginalsError(paperId, incomingOriginals.map(item => item.id));
  }
  if (db && paperId) {
    const dbState = readPaperSourceState(db, paperId);
    if (dbState.sourceStatus === 'ambiguous') {
      throw ambiguousOriginalsError(paperId, dbState.candidateAttachmentIds ?? []);
    }
  }
}

function isCloudPlaceholderAttachment(db, attachment) {
  if (!attachment) return true;
  if (attachment.availability === 'cloud-only' || attachment.source === 'cloud-placeholder') return true;
  if (!db || !attachment.id) return false;
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pdf_attachment_bindings'").get()) {
      return false;
    }
    const row = db.prepare(`
      SELECT a.availability
      FROM pdf_attachment_bindings b
      JOIN pdf_assets a ON a.asset_id = b.asset_id
      WHERE b.attachment_id = ?
      LIMIT 1
    `).get(attachment.id);
    return row?.availability === 'cloud-only';
  } catch {
    return false;
  }
}

function computeFileSha256Sync(filePath) {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!stat || !stat.isFile() || stat.isSymbolicLink()) return null;
  if (stat.size <= 0 || stat.size > MAX_LAZY_HASH_BYTES) return null;
  // On POSIX, sparse/cloud-stub files report blocks === 0 with size > 0 (NTFS reports 0 for MFT-resident small files).
  if (process.platform !== 'win32' && typeof stat.blocks === 'number' && stat.blocks === 0 && stat.size > 0) return null;
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(Math.min(65536, stat.size));
    let offset = 0;
    while (offset < stat.size) {
      const bytesRead = fs.readSync(fd, chunk, 0, chunk.length, offset);
      if (bytesRead <= 0) break;
      hash.update(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
      offset += bytesRead;
    }
    if (offset !== stat.size) return null;
    return hash.digest('hex').toLowerCase();
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function recomputeEmptyHashesOnRead(db, paper) {
  if (!paper || !Array.isArray(paper.attachments) || paper.attachments.length === 0) return paper;
  let updateAttachmentHash = null;
  let updateSourceHash = null;
  for (const attachment of paper.attachments) {
    if (!attachment || (typeof attachment.contentHash === 'string' && attachment.contentHash.trim())) continue;
    if (attachment.missing || typeof attachment.storedPath !== 'string' || !attachment.storedPath.trim()) continue;
    if (isCloudPlaceholderAttachment(db, attachment)) {
      attachment.availability = 'cloud-only';
      continue;
    }
    const computed = computeFileSha256Sync(attachment.storedPath);
    if (!computed) continue;
    attachment.contentHash = computed;
    if (db && !db.isReadOnly) {
      try {
        if (!updateAttachmentHash) {
          updateAttachmentHash = db.prepare(
            "UPDATE attachments SET content_hash = ? WHERE id = ? AND paper_id = ? AND (content_hash IS NULL OR trim(content_hash) = '')",
          );
        }
        updateAttachmentHash.run(computed, attachment.id, paper.id);
        if (paper.sourceStatus === 'single' && paper.primaryAttachmentId === attachment.id && hasPdfSources(db)) {
          if (!updateSourceHash) {
            updateSourceHash = db.prepare(
              "UPDATE paper_pdf_sources SET content_hash = ? WHERE paper_id = ? AND primary_attachment_id = ? AND source_status = 'single' AND (content_hash IS NULL OR trim(content_hash) = '')",
            );
          }
          updateSourceHash.run(computed, paper.id, attachment.id);
        }
      } catch {
        /* Read-only or locked DB should not break read hydration. */
      }
    }
  }
  return paper;
}

function hashChanged(previous, next) {
  if (!previous || previous.toLowerCase() === next?.toLowerCase()) return false;
  // The lifecycle layer verifies both files before supplying a replacement for a legacy placeholder.
  return SHA256_RE.test(previous) || !SHA256_RE.test(next);
}

function createSourceWriter(db) {
  const select = db.prepare('SELECT * FROM paper_pdf_sources WHERE paper_id=?');
  const write = db.prepare(`INSERT INTO paper_pdf_sources
    (paper_id,primary_attachment_id,source_revision,source_paused,content_hash,source_status) VALUES (?,?,?,?,?,?)
    ON CONFLICT(paper_id) DO UPDATE SET primary_attachment_id=excluded.primary_attachment_id,
      source_revision=excluded.source_revision, source_paused=excluded.source_paused,
      content_hash=excluded.content_hash, source_status=excluded.source_status`);
  const clearProcessing = db.prepare('DELETE FROM paper_processing_status WHERE paper_id=?');
  return function persist(paper, previous = select.get(paper.id), options = {}) {
    const attachments = paper.attachments ?? [];
    const originals = attachments.filter(item => !item.kind || item.kind === 'pdf');
    if (originals.length > 1) {
      throw ambiguousOriginalsError(paper.id, originals.map(item => item.id));
    }
    if (!options?.allowResolveAmbiguous && previous?.source_status === 'ambiguous') {
      throw ambiguousOriginalsError(paper.id, originals.map(item => item.id));
    }
    const primary = originals.length === 1 ? originals[0] : null;
    const id = primary?.id ?? null;
    const nextStatus = primary ? 'single' : 'missing';
    const hash = primary
      ? (normalizeHashValue(primary.contentHash) ?? (id === previous?.primary_attachment_id ? normalizeHashValue(previous.content_hash) : null))
      : null;
    const wasAmbiguous = previous?.source_status === 'ambiguous';
    const changed = Boolean(previous) && (
      wasAmbiguous
      || previous.primary_attachment_id !== id
      || hashChanged(previous.content_hash, hash)
    );
    const revision = previous?.source_revision ?? (Number.isSafeInteger(paper.sourceRevision) ? paper.sourceRevision : 0);
    const paused = previous ? previous.source_paused : Number(paper.sourcePaused === true);
    write.run(paper.id, id, changed ? revision + 1 : revision, changed ? 1 : paused, hash, nextStatus);
    if (changed) clearProcessing.run(paper.id);
  };
}

// Legacy writers set updatedAt before saving. Keep the database version they actually read.
const snapshotVersions = new WeakMap();

function trackSnapshot(paper) {
  snapshotVersions.set(paper, paper.updatedAt);
  if (Array.isArray(paper.attachments)) snapshotVersions.set(paper.attachments, paper.updatedAt);
  return paper;
}

function createSnapshotGuard(db) {
  const select = db.prepare(`SELECT s.*, p.updated_at,
    (SELECT COUNT(*) FROM attachments a WHERE a.paper_id=p.id AND a.kind='pdf') AS pdf_count
    FROM papers p LEFT JOIN paper_pdf_sources s ON s.paper_id=p.id WHERE p.id=?`);
  const selectOriginals = db.prepare("SELECT id FROM attachments WHERE paper_id=? AND kind='pdf' ORDER BY created_at, id");
  return function check(paper) {
    const incomingOriginals = (paper.attachments ?? []).filter(item => !item.kind || item.kind === 'pdf');
    if (incomingOriginals.length > 1 || paper.sourceStatus === 'ambiguous' || paper.state === 'ambiguous') {
      throw ambiguousOriginalsError(paper.id, incomingOriginals.map(item => item.id));
    }
    const state = select.get(paper.id);
    if (!state) return null;
    if (state.source_status === 'ambiguous' || Number(state.pdf_count) > 1) {
      const candidates = selectOriginals.all(paper.id).map(row => row.id);
      throw ambiguousOriginalsError(paper.id, candidates);
    }
    if (!state.paper_id) return null;
    const expected = snapshotVersions.get(paper) ?? snapshotVersions.get(paper.attachments);
    if ((expected !== undefined && expected !== state.updated_at) ||
        (paper.sourceRevision ?? 0) !== state.source_revision ||
        (paper.updatedAt ?? 0) < state.updated_at ||
        (paper.primaryAttachmentId !== undefined && paper.primaryAttachmentId !== state.primary_attachment_id)) {
      throw versionConflictError('paper', paper.id, expected ?? paper.updatedAt, state.updated_at);
    }
    return state;
  };
}

function createAttachmentWriter(db) {
  const columns = ['kind', 'original_path', 'stored_path', 'relative_path', 'language', 'file_name',
    'mime_type', 'file_size', 'content_hash', 'created_at', 'missing', 'variant', 'label', 'version_date',
    'source', 'page_count', 'ownership'];
  const insert = db.prepare(`INSERT INTO attachments (id, paper_id, ${columns.join(', ')})
    VALUES (?, ?, ${columns.map(() => '?').join(', ')})
    ON CONFLICT(id) DO UPDATE SET ${columns.map(name => `${name}=excluded.${name}`).join(', ')}
    WHERE attachments.paper_id=excluded.paper_id`);
  return function save(paperId, item) {
    const result = insert.run(item.id, paperId, item.kind || 'pdf', item.originalPath ?? null,
      item.storedPath, item.relativePath ?? null, item.language ?? null, item.fileName,
      item.mimeType ?? 'application/pdf', Number(item.fileSize) || 0, item.contentHash ?? null,
      Number(item.createdAt) || 0, item.missing ? 1 : 0, item.variant ?? null, item.label ?? null,
      item.versionDate ?? null, item.source ?? null, item.pageCount ?? null,
      typeof item.ownership === 'boolean' ? String(Number(item.ownership)) : item.ownership ?? null);
    if (!result.changes) throw new Error('ATTACHMENT_PAPER_MISMATCH');
  };
}

// SQLite stores legacy booleans as 0/1 in the text column.
function readOwnership(value) {
  if (value === 0 || value === '0' || value === '0.0') return false;
  if (value === 1 || value === '1' || value === '1.0') return true;
  return value;
}

/** @param {unknown} value */
function normalizeOwnership(value) {
  const ownership = readOwnership(value);
  if (ownership === true || ownership === 'managed') return 'managed';
  if (ownership === false || ownership === 'external' || ownership === 'linked' || ownership === 'keep') return 'external';
  return null;
}

// Only records predating ownership metadata may inherit ownership from their path.
function assetOwnership(value) {
  return value == null ? null : normalizeOwnership(value) ?? 'external';
}

function assetRole(kind) {
  switch (kind) {
    case 'pdf': return 'original';
    case 'translated-pdf': return 'translated';
    case 'version-pdf': return 'version';
    case 'supplementary-pdf': return 'supplementary';
    default: return null;
  }
}

function isLegalAmbiguityResolution(currentOriginals, nextAttachments, action) {
  if (action && action !== 'set-primary' && action !== 'resolve-primary') return false;
  const nextOriginals = nextAttachments.filter(item => item.kind === 'pdf');
  if (nextOriginals.length !== 1) return false;
  const chosenPrimary = nextOriginals[0];
  const currentById = new Map(currentOriginals.map(item => [item.id, item]));
  if (!currentById.has(chosenPrimary.id)) return false;
  const nextById = new Map(nextAttachments.map(item => [item.id, item]));
  for (const old of currentOriginals) {
    if (old.id === chosenPrimary.id) continue;
    const demoted = nextById.get(old.id);
    if (!demoted || demoted.kind !== 'version-pdf') return false;
    if (demoted.storedPath !== old.storedPath) return false;
    if (hashChanged(old.contentHash, demoted.contentHash)) return false;
  }
  return true;
}

function updateAttachments(db, current, input, updatedAt) {
  const { attachments, operationId, paperId } = input;
  if (paperId !== current.id) throw new Error('INVALID_PAPER_ID');
  if (!Array.isArray(attachments)) throw new Error('INVALID_ATTACHMENTS');
  const currentOriginals = (current.attachments ?? []).filter(item => item.kind === 'pdf');
  const nextOriginals = attachments.filter(item => item.kind === 'pdf');
  if (nextOriginals.length > 1) {
    throw ambiguousOriginalsError(paperId, nextOriginals.map(item => item.id));
  }
  const currentAmbiguous = current.sourceStatus === 'ambiguous' || current.state === 'ambiguous' || currentOriginals.length > 1;
  if (currentAmbiguous && !isLegalAmbiguityResolution(currentOriginals, attachments, input.action)) {
    throw ambiguousOriginalsError(paperId, currentOriginals.map(item => item.id));
  }
  const previous = new Map(current.attachments.map(item => [item.id, item]));
  const active = new Map();
  const changedIds = new Set();
  const save = createAttachmentWriter(db);
  const moves = [];
  for (const item of attachments) {
    const old = previous.get(item.id);
    if (!item.id?.trim() || active.has(item.id) || (item.paperId != null && item.paperId !== paperId)) {
      throw new Error('INVALID_ATTACHMENT_ID');
    }
    if (!assetRole(item.kind) && (!old || old.kind !== item.kind)) {
      throw new Error('INVALID_ATTACHMENT_KIND');
    }
    if (hashChanged(old?.contentHash, item.contentHash)) {
      throw new Error('ATTACHMENT_CONTENT_CHANGED');
    }
    if (old && old.storedPath !== item.storedPath) moves.push(old);
    active.set(item.id, item);
    if (!isDeepStrictEqual(old, item)) {
      changedIds.add(item.id);
      save(paperId, item);
    }
  }
  const selectAssetId = db.prepare('SELECT asset_id FROM pdf_attachment_bindings WHERE paper_id=? AND attachment_id=? LIMIT 1');
  const archive = db.prepare(`INSERT INTO pdf_attachment_history
    (paper_id,attachment_id,source_revision,operation_id,kind,file_name,page_count,content_hash,created_at,asset_id)
    VALUES (?,?,?,?,?,?,?,?,?,?)`);
  const remove = db.prepare('DELETE FROM attachments WHERE paper_id=? AND id=?');
  for (const old of current.attachments) {
    const next = active.get(old.id);
    if (next?.kind === old.kind) continue;
    const inspected = input.inspectedFiles?.find(item => item.attachmentId === old.id);
    const assetRow = selectAssetId.get(paperId, old.id);
    archive.run(paperId, old.id, current.sourceRevision, operationId, old.kind, old.fileName,
      old.pageCount ?? next?.pageCount ?? inspected?.pageCount ?? (old.kind === 'pdf' ? current.pageCount : null),
      old.contentHash || next?.contentHash || inspected?.contentHash || null, updatedAt, assetRow?.asset_id ?? null);
    if (!next) remove.run(paperId, old.id);
  }
  const primaryId = primaryOf(attachments)?.id ?? null;
  if (primaryId !== current.primaryAttachmentId) {
    db.exec(`CREATE TABLE IF NOT EXISTS pdf_reading_history (
      paper_id TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
      attachment_id TEXT NOT NULL, progress REAL NOT NULL, summary TEXT,
      PRIMARY KEY (paper_id, attachment_id)
    )`);
    if (current.primaryAttachmentId) {
      db.prepare(`INSERT INTO pdf_reading_history (paper_id, attachment_id, progress, summary)
        VALUES (?, ?, ?, ?) ON CONFLICT(paper_id, attachment_id) DO UPDATE SET
        progress=excluded.progress, summary=excluded.summary`)
        .run(paperId, current.primaryAttachmentId, current.readingProgress ?? 0, current.aiSummary ?? null);
    }
    const previousView = db.prepare('SELECT progress FROM pdf_reading_history WHERE paper_id=? AND attachment_id=?')
      .get(paperId, primaryId);
    db.prepare('UPDATE papers SET reading_progress=?, ai_summary=NULL WHERE id=?').run(previousView?.progress ?? 0, paperId);
  }
  createSourceWriter(db)({ id: paperId, attachments }, undefined, { allowResolveAmbiguous: currentAmbiguous });
  db.prepare('UPDATE papers SET updated_at=? WHERE id=?').run(updatedAt, paperId);
  return { moves, changedIds };
}

function finishOperation(db, input, moves, updatedAt) {
  for (const old of moves) {
    const inserted = db.prepare(`INSERT INTO pdf_path_aliases
      (alias_id,library_id,old_locator,asset_id,location_id,operation_id,created_at)
      SELECT ?, 'native-library', ?, b.asset_id, l.location_id, ?, ?
      FROM pdf_attachment_bindings b JOIN pdf_asset_locations l ON b.asset_id=l.asset_id
      WHERE b.attachment_id=? AND b.paper_id=?
      ORDER BY (l.replica_role='primary') DESC, l.verified_at DESC, l.location_id LIMIT 1`)
      .run(randomUUID(), old.storedPath, input.operationId, updatedAt, old.id, input.paperId);
    if (!inserted.changes) throw new Error('MISSING_PDF_LOCATION');
  }
  let result = null;
  if (input.resultJson != null) {
    const receipt = JSON.parse(input.resultJson);
    receipt.updatedAt = updatedAt;
    result = JSON.stringify(receipt);
  }
  const committed = db.prepare(`UPDATE pdf_change_operations SET status='committed',
    result_json=COALESCE(?, result_json)
    WHERE request_id=? AND operation_id=? AND request_hash=? AND status='preparing'`)
    .run(result, input.requestId, input.operationId, input.requestHash);
  if (!committed.changes) throw new Error('PDF_OPERATION_CONFLICT');
}

module.exports = {
  LEGACY_SOURCE_UNCONFIRMED_LABEL,
  ambiguousOriginalsError,
  resolveLegacySourceLabel,
  trackSnapshot,
  ensurePdfLifecycleSchema,
  backfillPdfSources,
  migratePdfSources,
  attachmentColumns,
  readSources,
  readPaperSourceState,
  sourceFields,
  assertNotAmbiguous,
  recomputeEmptyHashesOnRead,
  createSourceWriter,
  createSnapshotGuard,
  createAttachmentWriter,
  readOwnership,
  normalizeOwnership,
  assetOwnership,
  assetRole,
  updateAttachments,
  finishOperation,
};
