'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { cleanString, hashFile, isPdf } = require('./utils.cjs');
const { comparablePath, safeRealpathSync } = require('../shared/pathUtils.cjs');
const { hasUnsafePathSyntax, isUncPath } = require('./pathPolicy.cjs');

const SHA256_RE = /^[a-f0-9]{64}$/i;

/**
 * @typedef {'available' | 'unlocatable' | 'hash-mismatch'} HistoricalAttachmentStatus
 */

/**
 * @typedef {{
 *   paperId: string;
 *   attachmentId: string;
 *   operationId: string;
 *   sourceRevision: number;
 *   kind: string;
 *   fileName: string | null;
 *   pageCount: number | null;
 *   contentHash: string | null;
 *   assetId: string | null;
 *   createdAt: number;
 *   detached: boolean;
 *   status: HistoricalAttachmentStatus;
 *   reason: string | null;
 *   storedPath: string | null;
 *   ownership: string | null;
 *   pendingReviewCount: number;
 *   excerpts: string[];
 * }} AttachmentHistoryEntry
 */

/**
 * @typedef {{
 *   status: HistoricalAttachmentStatus;
 *   reason: string | null;
 *   paperId: string;
 *   attachmentId: string;
 *   operationId: string | null;
 *   fileName: string | null;
 *   pageCount: number | null;
 *   contentHash: string | null;
 *   actualHash: string | null;
 *   assetId: string | null;
 *   storedPath: string | null;
 *   ownership: string | null;
 *   detached: boolean;
 *   pendingReviewCount: number;
 *   excerpts: string[];
 *   suggestedActions: Array<'relocate' | 'reattach'>;
 * }} ReopenHistoricalAttachmentResult
 */

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function normalizeSha256(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return SHA256_RE.test(trimmed) ? trimmed : null;
}

/**
 * @param {any} db
 * @param {string} tableName
 * @returns {boolean}
 */
function tableExists(db, tableName) {
  if (!db) return false;
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1").get(tableName),
  );
}

/**
 * @param {any} db
 * @param {string} tableName
 * @param {string} columnName
 * @returns {boolean}
 */
function hasColumn(db, tableName, columnName) {
  if (!tableExists(db, tableName)) return false;
  return db
    .prepare(`PRAGMA table_info(${tableName})`)
    .all()
    .some((/** @type {any} */ col) => col.name === columnName);
}

/**
 * Collect candidate file locations strictly from `pdf_asset_locations` (via `asset_id` or `pdf_assets.sha256`).
 * NEVER reads paths from `pdf_change_operations.result_json`.
 *
 * @param {any} db
 * @param {{ assetId: string | null; contentHash: string | null }} row
 * @returns {Array<{ locationId: string; assetId: string; absolutePath: string; ownership: string | null; assetSha256: string | null }>}
 */
function queryCandidateLocations(db, row) {
  if (!tableExists(db, 'pdf_asset_locations')) return [];
  const hasAssetsTable = tableExists(db, 'pdf_assets');
  /** @type {Array<{ locationId: string; assetId: string; absolutePath: string; ownership: string | null; assetSha256: string | null }>} */
  const candidates = [];
  /** @type {Set<string>} */
  const seen = new Set();

  /** @param {any[]} rows */
  const pushRows = (rows) => {
    for (const item of rows) {
      const absPath = cleanString(item?.absolutePath);
      if (!absPath) continue;
      const key = path.isAbsolute(absPath) ? comparablePath(absPath) : absPath.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push({
        locationId: cleanString(item.locationId),
        assetId: cleanString(item.assetId),
        absolutePath: absPath,
        ownership: cleanString(item.ownership) || null,
        assetSha256: normalizeSha256(item.assetSha256),
      });
    }
  };

  if (row.assetId) {
    const byAssetSql = hasAssetsTable
      ? `SELECT
          l.location_id AS locationId,
          l.asset_id AS assetId,
          l.absolute_path AS absolutePath,
          l.ownership,
          a.sha256 AS assetSha256
        FROM pdf_asset_locations l
        LEFT JOIN pdf_assets a ON a.asset_id = l.asset_id
        WHERE l.asset_id = ?
        ORDER BY (l.replica_role = 'primary') DESC, l.verified_at DESC, l.location_id ASC`
      : `SELECT
          l.location_id AS locationId,
          l.asset_id AS assetId,
          l.absolute_path AS absolutePath,
          l.ownership,
          NULL AS assetSha256
        FROM pdf_asset_locations l
        WHERE l.asset_id = ?
        ORDER BY (l.replica_role = 'primary') DESC, l.verified_at DESC, l.location_id ASC`;
    pushRows(db.prepare(byAssetSql).all(row.assetId));
  }

  const normalizedHash = normalizeSha256(row.contentHash);
  if (normalizedHash && hasAssetsTable) {
    const byHashRows = db.prepare(`
      SELECT
        l.location_id AS locationId,
        l.asset_id AS assetId,
        l.absolute_path AS absolutePath,
        l.ownership,
        a.sha256 AS assetSha256
      FROM pdf_assets a
      JOIN pdf_asset_locations l ON l.asset_id = a.asset_id
      WHERE lower(a.sha256) = ?
      ORDER BY (l.replica_role = 'primary') DESC, l.verified_at DESC, l.location_id ASC
    `).all(normalizedHash);
    pushRows(byHashRows);
  }

  return candidates;
}

/**
 * Read optional locator review evidence for a historical attachment without modifying notes/anchors.
 *
 * @param {any} db
 * @param {string} paperId
 * @param {string} attachmentId
 * @returns {{ pendingReviewCount: number; excerpts: string[] }}
 */
function readLocatorEvidence(db, paperId, attachmentId) {
  if (!tableExists(db, 'pdf_locator_mappings')) {
    return { pendingReviewCount: 0, excerpts: [] };
  }
  const hasOriginalAttachment = hasColumn(db, 'pdf_locator_mappings', 'original_attachment_id');
  const hasExcerpt = hasColumn(db, 'pdf_locator_mappings', 'excerpt');
  const selectExcerpt = hasExcerpt ? 'excerpt' : 'NULL AS excerpt';
  const whereClause = hasOriginalAttachment
    ? 'WHERE paper_id = ? AND (original_attachment_id = ? OR attachment_id = ?)'
    : 'WHERE paper_id = ? AND attachment_id = ?';
  const params = hasOriginalAttachment ? [paperId, attachmentId, attachmentId] : [paperId, attachmentId];
  const rows = db.prepare(`
    SELECT action, ${selectExcerpt}
    FROM pdf_locator_mappings
    ${whereClause}
    ORDER BY created_at DESC
    LIMIT 20
  `).all(...params);

  let pendingReviewCount = 0;
  /** @type {string[]} */
  const excerpts = [];
  /** @type {Set<string>} */
  const seenExcerpts = new Set();

  for (const row of rows) {
    const action = cleanString(row?.action).toLowerCase();
    if (!action || action === 'pending' || action === 'review' || action === 'skip' || action === 'skipped') {
      pendingReviewCount += 1;
    }
    const text = cleanString(row?.excerpt);
    if (text && !seenExcerpts.has(text) && excerpts.length < 5) {
      seenExcerpts.add(text);
      excerpts.push(text);
    }
  }

  return { pendingReviewCount, excerpts };
}

/**
 * Verify candidate locations against `pathPolicy`, `safeRealpathSync`, regular file check, and SHA-256 hash.
 *
 * @param {any} pathPolicy
 * @param {Array<{ locationId: string; assetId: string; absolutePath: string; ownership: string | null; assetSha256: string | null }>} candidates
 * @param {string | null} historyHash
 * @returns {Promise<{
 *   status: HistoricalAttachmentStatus;
 *   reason: string | null;
 *   storedPath: string | null;
 *   actualHash: string | null;
 *   ownership: string | null;
 * }>}
 */
async function verifyHistoricalCandidates(pathPolicy, candidates, historyHash) {
  if (!candidates.length) {
    return {
      status: 'unlocatable',
      reason: 'NO_KNOWN_LOCATION',
      storedPath: null,
      actualHash: null,
      ownership: null,
    };
  }

  let sawUnauthorized = false;
  let sawMissingHash = false;
  /** @type {string | null} */
  let mismatchedHash = null;

  for (const candidate of candidates) {
    const candidatePath = candidate.absolutePath;
    if (
      !candidatePath
      || !path.isAbsolute(candidatePath)
      || !isPdf(candidatePath)
      || isUncPath(candidatePath)
      || hasUnsafePathSyntax(candidatePath)
    ) {
      sawUnauthorized = true;
      continue;
    }

    if (pathPolicy && !pathPolicy.isReadAllowed(candidatePath)) {
      sawUnauthorized = true;
      continue;
    }

    /** @type {string} */
    let realPath;
    try {
      realPath = safeRealpathSync(candidatePath);
    } catch {
      continue;
    }

    if (!isPdf(realPath) || isUncPath(realPath) || hasUnsafePathSyntax(realPath)) {
      sawUnauthorized = true;
      continue;
    }

    if (pathPolicy && !pathPolicy.isReadAllowed(realPath)) {
      sawUnauthorized = true;
      continue;
    }

    /** @type {import('node:fs').Stats} */
    let stat;
    try {
      stat = fs.statSync(realPath);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;

    const expectedHash = normalizeSha256(historyHash) || candidate.assetSha256;
    if (!expectedHash) {
      sawMissingHash = true;
      continue;
    }

    let actualHash = '';
    try {
      actualHash = String(await hashFile(realPath)).toLowerCase();
    } catch {
      continue;
    }

    if (actualHash === expectedHash) {
      return {
        status: 'available',
        reason: null,
        storedPath: realPath,
        actualHash,
        ownership: candidate.ownership,
      };
    }

    mismatchedHash = actualHash;
  }

  if (mismatchedHash) {
    return {
      status: 'hash-mismatch',
      reason: 'HASH_MISMATCH',
      storedPath: null,
      actualHash: mismatchedHash,
      ownership: null,
    };
  }
  if (sawUnauthorized) {
    return {
      status: 'unlocatable',
      reason: 'PATH_NOT_AUTHORIZED',
      storedPath: null,
      actualHash: null,
      ownership: null,
    };
  }
  if (sawMissingHash) {
    return {
      status: 'unlocatable',
      reason: 'MISSING_CONTENT_HASH',
      storedPath: null,
      actualHash: null,
      ownership: null,
    };
  }
  return {
    status: 'unlocatable',
    reason: 'FILE_NOT_FOUND',
    storedPath: null,
    actualHash: null,
    ownership: null,
  };
}

/**
 * List historical attachment records for a paper with availability and hash integrity verification.
 *
 * @param {any} context
 * @param {{ paperId?: string; detachedOnly?: boolean } | null | undefined} request
 * @returns {Promise<AttachmentHistoryEntry[]>}
 */
async function listAttachmentHistory(context, request) {
  const paperId = cleanString(request?.paperId);
  if (!paperId) {
    /** @type {Error & { code?: string }} */
    const error = new Error('PAPER_ID_REQUIRED');
    error.code = 'INVALID_ARGUMENT';
    throw error;
  }
  const detachedOnly = Boolean(request?.detachedOnly);
  const db = context?.store?.getDatabase?.();
  if (!db || !tableExists(db, 'pdf_attachment_history')) {
    return [];
  }

  const hasAssetId = hasColumn(db, 'pdf_attachment_history', 'asset_id');
  const assetIdExpr = hasAssetId ? 'asset_id AS assetId' : 'NULL AS assetId';
  const rows = db.prepare(`
    SELECT
      paper_id AS paperId,
      attachment_id AS attachmentId,
      source_revision AS sourceRevision,
      operation_id AS operationId,
      kind,
      file_name AS fileName,
      page_count AS pageCount,
      content_hash AS contentHash,
      created_at AS createdAt,
      ${assetIdExpr}
    FROM pdf_attachment_history
    WHERE paper_id = ?
    ORDER BY created_at DESC, source_revision DESC, operation_id DESC
  `).all(paperId);

  const activeIds = new Set(
    tableExists(db, 'attachments')
      ? db.prepare('SELECT id FROM attachments WHERE paper_id = ?').all(paperId).map((/** @type {any} */ r) => r.id)
      : [],
  );

  /** @type {AttachmentHistoryEntry[]} */
  const entries = [];
  for (const row of rows) {
    const detached = !activeIds.has(row.attachmentId);
    if (detachedOnly && !detached) continue;

    const normalizedHash = normalizeSha256(row.contentHash);
    const assetId = cleanString(row.assetId) || null;
    const candidates = queryCandidateLocations(db, { assetId, contentHash: normalizedHash });
    const verified = await verifyHistoricalCandidates(context?.pathPolicy, candidates, normalizedHash);
    const evidence = readLocatorEvidence(db, paperId, row.attachmentId);

    entries.push({
      paperId: row.paperId,
      attachmentId: row.attachmentId,
      operationId: row.operationId,
      sourceRevision: Number(row.sourceRevision) || 0,
      kind: cleanString(row.kind) || 'pdf',
      fileName: cleanString(row.fileName) || null,
      pageCount: Number.isFinite(Number(row.pageCount)) && row.pageCount !== null ? Number(row.pageCount) : null,
      contentHash: normalizedHash,
      assetId,
      createdAt: Number(row.createdAt) || 0,
      detached,
      status: verified.status,
      reason: verified.reason,
      storedPath: verified.storedPath,
      ownership: verified.ownership,
      pendingReviewCount: evidence.pendingReviewCount,
      excerpts: evidence.excerpts,
    });
  }

  return entries;
}

/**
 * Resolve and verify a specific historical attachment for read-only reopen.
 *
 * @param {any} context
 * @param {{ paperId?: string; attachmentId?: string; operationId?: string } | null | undefined} request
 * @returns {Promise<ReopenHistoricalAttachmentResult>}
 */
async function reopenHistoricalAttachment(context, request) {
  const paperId = cleanString(request?.paperId);
  const attachmentId = cleanString(request?.attachmentId);
  const operationId = cleanString(request?.operationId) || null;
  if (!paperId || !attachmentId) {
    /** @type {Error & { code?: string }} */
    const error = new Error('PAPER_AND_ATTACHMENT_ID_REQUIRED');
    error.code = 'INVALID_ARGUMENT';
    throw error;
  }

  const db = context?.store?.getDatabase?.();
  if (!db || !tableExists(db, 'pdf_attachment_history')) {
    return {
      status: 'unlocatable',
      reason: 'HISTORY_NOT_FOUND',
      paperId,
      attachmentId,
      operationId,
      fileName: null,
      pageCount: null,
      contentHash: null,
      actualHash: null,
      assetId: null,
      storedPath: null,
      ownership: null,
      detached: true,
      pendingReviewCount: 0,
      excerpts: [],
      suggestedActions: ['relocate', 'reattach'],
    };
  }

  const hasAssetId = hasColumn(db, 'pdf_attachment_history', 'asset_id');
  const assetIdExpr = hasAssetId ? 'asset_id AS assetId' : 'NULL AS assetId';
  const row = operationId
    ? db.prepare(`
        SELECT
          paper_id AS paperId,
          attachment_id AS attachmentId,
          source_revision AS sourceRevision,
          operation_id AS operationId,
          kind,
          file_name AS fileName,
          page_count AS pageCount,
          content_hash AS contentHash,
          created_at AS createdAt,
          ${assetIdExpr}
        FROM pdf_attachment_history
        WHERE paper_id = ? AND attachment_id = ? AND operation_id = ?
        LIMIT 1
      `).get(paperId, attachmentId, operationId)
    : db.prepare(`
        SELECT
          paper_id AS paperId,
          attachment_id AS attachmentId,
          source_revision AS sourceRevision,
          operation_id AS operationId,
          kind,
          file_name AS fileName,
          page_count AS pageCount,
          content_hash AS contentHash,
          created_at AS createdAt,
          ${assetIdExpr}
        FROM pdf_attachment_history
        WHERE paper_id = ? AND attachment_id = ?
        ORDER BY created_at DESC, source_revision DESC, operation_id DESC
        LIMIT 1
      `).get(paperId, attachmentId);

  const evidence = readLocatorEvidence(db, paperId, attachmentId);
  if (!row) {
    return {
      status: 'unlocatable',
      reason: 'HISTORY_NOT_FOUND',
      paperId,
      attachmentId,
      operationId,
      fileName: null,
      pageCount: null,
      contentHash: null,
      actualHash: null,
      assetId: null,
      storedPath: null,
      ownership: null,
      detached: true,
      pendingReviewCount: evidence.pendingReviewCount,
      excerpts: evidence.excerpts,
      suggestedActions: ['relocate', 'reattach'],
    };
  }

  const detached = !(
    tableExists(db, 'attachments')
    && Boolean(db.prepare('SELECT 1 FROM attachments WHERE paper_id = ? AND id = ? LIMIT 1').get(paperId, attachmentId))
  );
  const normalizedHash = normalizeSha256(row.contentHash);
  const assetId = cleanString(row.assetId) || null;
  const candidates = queryCandidateLocations(db, { assetId, contentHash: normalizedHash });
  const verified = await verifyHistoricalCandidates(context?.pathPolicy, candidates, normalizedHash);

  return {
    status: verified.status,
    reason: verified.reason,
    paperId: row.paperId,
    attachmentId: row.attachmentId,
    operationId: row.operationId,
    fileName: cleanString(row.fileName) || null,
    pageCount: Number.isFinite(Number(row.pageCount)) && row.pageCount !== null ? Number(row.pageCount) : null,
    contentHash: normalizedHash,
    actualHash: verified.actualHash,
    assetId,
    storedPath: verified.storedPath,
    ownership: verified.ownership,
    detached,
    pendingReviewCount: evidence.pendingReviewCount,
    excerpts: evidence.excerpts,
    suggestedActions: verified.status === 'available' ? [] : ['relocate', 'reattach'],
  };
}

/**
 * Pure command handler factory for detached/historical attachment lookup and reopen.
 * Integrator registers these handlers into `electron/backend.cjs` alongside the IPC allowlist/manifest.
 *
 * @param {any} context
 */
function createPdfAttachmentHistoryCommands(context) {
  return {
    /** @param {{ request?: { paperId?: string; detachedOnly?: boolean } }} [input] */
    library_list_attachment_history: (input = {}) => listAttachmentHistory(context, input?.request),
    /** @param {{ request?: { paperId?: string; attachmentId?: string; operationId?: string } }} [input] */
    library_reopen_historical_attachment: (input = {}) => reopenHistoricalAttachment(context, input?.request),
  };
}

module.exports = {
  createPdfAttachmentHistoryCommands,
  listAttachmentHistory,
  reopenHistoricalAttachment,
};
