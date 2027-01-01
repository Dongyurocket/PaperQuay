'use strict';

/**
 * Batch D3 Storage Governance MCP + Operation Catalog domain:
 * - `audit_storage` (RO)
 * - `reclaim_storage` (W · Class C · destructive)
 *
 * Guarantees:
 * 1. `audit_storage` is strictly read-only, reuses `storageGovernanceCommands.cjs`
 *    and separately reports `lexicalOnlyCount` so lexical-only indexes are never
 *    misclassified as reclaimable vectors.
 * 2. `reclaim_storage` supports `dryRun` preview or one-step direct execution
 *    with optional `planHash`. On live execution it acquires a cross-process
 *    lease, rejects when other active jobs hold leases, recomputes the live
 *    plan inside the lock, verifies every target path with `lstat` + `realpath`
 *    + hardlink (`nlink > 1`) + managed-root ownership checks, skips `rag_enabled = 0`
 *    papers by default (`includeDisabled: true` to include), reports per-file
 *    completion & skip reasons, and records `markExternalWrite('rag')`.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { canonicalPaperId } = require('../../../src/shared/paperIdentity.cjs');
const { isLexicalOnlyEntry } = require('../../../src/shared/ragIndexStatus.cjs');
const { createOperationError, createProgressEvent, defineOperation } = require('../../core/operationCatalog.cjs');
const {
  acquireJobLease,
  createProcessOwnerId,
  ensureCrossProcessLeaseSchema,
  releaseJobLease,
} = require('../../shared/crossProcessLease.cjs');
const { sanitizeErrorForExternal } = require('../../shared/mcpSecretGuard.cjs');
const { comparablePath, isWithinRoot, safeRealpathSync } = require('../../shared/pathUtils.cjs');
const { createStorageGovernanceCommands } = require('../../backend/storageGovernanceCommands.cjs');
const {
  auditMineruCache,
  createCacheDirectoryGuard,
  resolveEffectiveMineruCacheRoot,
} = require('../../backend/mineruCacheCommands.cjs');
const {
  getPdfAssetsAuditSummaryFromDb,
  listPaperProcessingStatusSnapshotFromDb,
  loadLibrarySettingsFromDb,
} = require('../../backend/libraryDatabaseStore.cjs');
const { hasUnsafePathSyntax, isUncPath } = require('../../backend/pathPolicy.cjs');
const { createRagStore } = require('../../backend/ragStore.cjs');
const ragIndexing = require('../../backend/rag/indexing.cjs');
const ragSchema = require('../../backend/rag/schema.cjs');
const { boundedInt, cleanString, getTableColumns } = require('./shared.cjs');

const ALLOW_WHILE_APP_RUNNING_SCHEMA = {
  type: 'boolean',
  default: false,
  description:
    'Allow a checked parallel write while the PaperQuay desktop app is running (default false). Optional when autonomous parallel write mode is enabled.',
};

const DEBUG_OR_ORIGIN_PDF_PATTERN = /_(?:origin|layout|spans)\.pdf$/i;
const MODEL_JSON_PATTERN = /_model\.json$/i;
const LAYOUT_JSON_PATTERN = /(?:^|_)layout\.json$/i;
const PRESERVED_MINERU_SUBDIRS = new Set(['translations', 'summaries', 'parse-edits']);

const RECLAIM_ACTION_KEYS = Object.freeze([
  'orphanRag',
  'supersededPdfText',
  'mineruDebugPdfs',
  'mineruRedundantJson',
  'mineruUnreferencedImages',
  'mineruDeletedPaperCaches',
  'compactRag',
  'forceCompact',
  'quantizeInt8',
]);

/**
 * Safely read non-secret `mineruCacheDir` from `paperquay.config.json` without
 * invoking `appSettings.cjs` secret decryption or migration.
 * @param {any} service
 * @returns {string}
 */
function resolveMineruCacheDirSafe(service) {
  if (typeof service?.resolveMineruCacheDir === 'function') {
    const resolved = cleanString(service.resolveMineruCacheDir());
    if (resolved) return path.resolve(resolved);
  }
  try {
    const configPath = cleanString(service?.appPaths?.configPath);
    if (configPath && fs.existsSync(configPath)) {
      const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      const configured = cleanString(raw?.settings?.mineruCacheDir);
      if (configured && path.isAbsolute(configured) && !isUncPath(configured) && !hasUnsafePathSyntax(configured)) {
        return path.resolve(configured);
      }
    }
  } catch {
    // Fall back to default cache dir under dataDir.
  }
  const explicitDefault = cleanString(service?.appPaths?.mineruCacheDir);
  if (explicitDefault) return path.resolve(explicitDefault);
  const dataDir = cleanString(service?.appPaths?.dataDir);
  return dataDir ? path.join(path.resolve(dataDir), '.mineru-cache') : '';
}

/**
 * Build an `appPaths` object augmented with `mineruCacheDir`.
 * @param {any} service
 */
function resolveGovernanceAppPaths(service) {
  const base = service?.appPaths && typeof service.appPaths === 'object' ? service.appPaths : {};
  const dataDir = cleanString(base.dataDir);
  const defaultMineruDir = cleanString(base.mineruCacheDir) || (dataDir ? path.join(dataDir, '.mineru-cache') : '');
  return {
    ...base,
    mineruCacheDir: defaultMineruDir,
  };
}

/**
 * Build a zero-secret `appSettings` shim for storage governance commands.
 * @param {any} service
 */
function createReadOnlyAppSettingsShim(service) {
  const cacheDir = resolveMineruCacheDirSafe(service);
  return {
    getPublic() {
      return {
        settings: {
          mineruCacheDir: cacheDir,
        },
      };
    },
  };
}

/**
 * Build a strictly read-only store adapter wrapping a read-only `library.sqlite` connection.
 * @param {any} libDb
 */
function createReadOnlyLibraryStoreAdapter(libDb) {
  return {
    listPaperProcessingStatusSnapshot(opts = {}) {
      if (!libDb) return [];
      try {
        return listPaperProcessingStatusSnapshotFromDb(libDb, opts);
      } catch {
        // Fallback for minimal test fixtures lacking optional columns/tables.
        if (getTableColumns(libDb, 'papers').size === 0) return [];
        const cols = getTableColumns(libDb, 'papers');
        const hasRag = cols.has('rag_enabled');
        const rows = libDb.prepare(
          `SELECT id, title, ${hasRag ? 'rag_enabled AS ragEnabled' : '1 AS ragEnabled'} FROM papers`,
        ).all();
        return rows.map((/** @type {any} */ row) => ({
          id: row.id,
          title: row.title || row.id,
          ragEnabled: row.ragEnabled !== 0 && row.ragEnabled !== false,
          mineruStatus: 'unknown',
          mineruCacheDir: null,
          sourceRevision: 0,
          sourcePaused: false,
          sourceStatus: 'single',
          primaryAttachmentId: null,
          attachments: [],
        }));
      }
    },
    getPdfAssetsAuditSummary() {
      if (!libDb) {
        return {
          attachmentsCount: 0,
          boundAssetsCount: 0,
          unboundAttachmentsCount: 0,
          assetsCount: 0,
          missingAttachmentsCount: 0,
        };
      }
      try {
        return getPdfAssetsAuditSummaryFromDb(libDb);
      } catch {
        return {
          attachmentsCount: 0,
          boundAssetsCount: 0,
          unboundAttachmentsCount: 0,
          assetsCount: 0,
          missingAttachmentsCount: 0,
        };
      }
    },
    loadSettings() {
      if (!libDb) return {};
      try {
        return loadLibrarySettingsFromDb(libDb);
      } catch {
        return {};
      }
    },
  };
}

/**
 * Inspect `rag_indexes` (read-only) to count `lexical-only` entries and papers.
 * Lexical-only indexes carry `embeddingModelKey === 'lexical-only'` and zero vectors,
 * and must NEVER be misclassified as reclaimable vector storage.
 *
 * @param {any} ragDb
 * @returns {{ lexicalOnlyCount: number; lexicalOnlyPaperCount: number; lexicalOnlyPaperIds: string[]; lexicalOnlyBytes: number }}
 */
function inspectLexicalOnlyIndexes(ragDb) {
  if (!ragDb) {
    return { lexicalOnlyCount: 0, lexicalOnlyPaperCount: 0, lexicalOnlyPaperIds: [], lexicalOnlyBytes: 0 };
  }
  const indexCols = getTableColumns(ragDb, 'rag_indexes');
  if (indexCols.size === 0) {
    return { lexicalOnlyCount: 0, lexicalOnlyPaperCount: 0, lexicalOnlyPaperIds: [], lexicalOnlyBytes: 0 };
  }

  const chunkCols = getTableColumns(ragDb, 'rag_chunks');
  const hasChunks = chunkCols.size > 0;
  const rows = ragDb.prepare(`
    SELECT
      i.document_key AS documentKey,
      i.source_type AS sourceType,
      i.embedding_model_key AS embeddingModelKey,
      ${indexCols.has('embedding_dimension') ? 'i.embedding_dimension AS embeddingDimension,' : '0 AS embeddingDimension,'}
      ${indexCols.has('indexed_chunk_count') ? 'i.indexed_chunk_count AS indexedChunkCount,' : '0 AS indexedChunkCount,'}
      ${indexCols.has('lexical_ready_at') ? 'i.lexical_ready_at AS lexicalReadyAt,' : 'NULL AS lexicalReadyAt,'}
      ${indexCols.has('status') ? 'i.status AS status,' : "'ready' AS status,"}
      ${hasChunks ? 'COALESCE(c.textBytes, 0) AS textBytes' : '0 AS textBytes'}
    FROM rag_indexes i
    ${hasChunks ? `LEFT JOIN (
      SELECT document_key, source_type, COALESCE(SUM(LENGTH(CAST(text AS BLOB))), 0) AS textBytes
      FROM rag_chunks
      GROUP BY document_key, source_type
    ) c ON c.document_key = i.document_key AND c.source_type = i.source_type` : ''}
    WHERE i.source_type != 'note'
  `).all();

  let lexicalOnlyCount = 0;
  let lexicalOnlyBytes = 0;
  /** @type {Set<string>} */
  const paperIds = new Set();

  for (const row of rows) {
    if (!isLexicalOnlyEntry(row)) continue;
    lexicalOnlyCount += 1;
    lexicalOnlyBytes += Math.max(0, Math.trunc(Number(row.textBytes) || 0));
    const pid = canonicalPaperId(row.documentKey);
    if (pid) paperIds.add(pid);
  }

  return {
    lexicalOnlyCount,
    lexicalOnlyPaperCount: paperIds.size,
    lexicalOnlyPaperIds: [...paperIds].sort(),
    lexicalOnlyBytes,
  };
}

/**
 * Compute deterministic SHA-256 `planHash` over current reclaimable storage state.
 * @param {{
 *   rag: Record<string, any>;
 *   mineru: Record<string, any>;
 *   lexicalOnlyCount: number;
 *   pausedPaperCount: number;
 *   includeDisabled?: boolean;
 * }} snapshot
 * @returns {string}
 */
function computeStoragePlanHash(snapshot) {
  const payload = {
    v: 1,
    includeDisabled: Boolean(snapshot.includeDisabled),
    pausedPaperCount: Number(snapshot.pausedPaperCount) || 0,
    lexicalOnlyCount: Number(snapshot.lexicalOnlyCount) || 0,
    rag: {
      available: Boolean(snapshot.rag?.available),
      orphanCount: Number(snapshot.rag?.orphanCount) || 0,
      orphanBytes: Number(snapshot.rag?.orphanBytes) || 0,
      dualSourceCount: Number(snapshot.rag?.dualSourceCount) || 0,
      dualSourceBytes: Number(snapshot.rag?.dualSourceBytes) || 0,
      sparseHoleBytes: Number(snapshot.rag?.sparseHoleBytes) || 0,
      freelistBytes: Number(snapshot.rag?.freelistBytes) || 0,
      estimatedInt8SavingsBytes: Number(snapshot.rag?.vectorInfo?.estimatedInt8SavingsBytes) || 0,
    },
    mineru: {
      exists: Boolean(snapshot.mineru?.exists),
      debugPdfs: {
        count: Number(snapshot.mineru?.debugPdfs?.count) || 0,
        bytes: Number(snapshot.mineru?.debugPdfs?.bytes) || 0,
      },
      redundantJson: {
        count: Number(snapshot.mineru?.redundantJson?.count) || 0,
        bytes: Number(snapshot.mineru?.redundantJson?.bytes) || 0,
      },
      unreferencedImages: {
        count: Number(snapshot.mineru?.unreferencedImages?.count) || 0,
        bytes: Number(snapshot.mineru?.unreferencedImages?.bytes) || 0,
      },
      deletedPaperCaches: {
        count: Number(snapshot.mineru?.deletedPaperCaches?.count) || 0,
        bytes: Number(snapshot.mineru?.deletedPaperCaches?.bytes) || 0,
      },
    },
  };
  return crypto.createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
}

/**
 * Build structured `reclaimableItems` array from audit summary & detailed MinerU audit.
 * @param {Record<string, any>} summary
 * @param {Record<string, any>} mineruDetail
 */
function buildReclaimableItems(summary, mineruDetail) {
  const rag = summary.rag || {};
  const mineru = summary.mineru || {};
  /** @type {Array<Record<string, any>>} */
  const items = [];

  if ((rag.orphanCount || 0) > 0 || (rag.orphanBytes || 0) > 0) {
    items.push({
      action: 'orphanRag',
      category: 'rag',
      count: rag.orphanCount || 0,
      bytes: rag.orphanBytes || 0,
      description: 'Orphan RAG indexes belonging to deleted papers.',
    });
  }
  if ((rag.dualSourceCount || 0) > 0 || (rag.dualSourceBytes || 0) > 0) {
    items.push({
      action: 'supersededPdfText',
      category: 'rag',
      count: rag.dualSourceCount || 0,
      bytes: rag.dualSourceBytes || 0,
      description: 'Legacy pdf-text indexes superseded by ready MinerU markdown indexes (excluding lexical-only and rag_enabled=0 papers).',
    });
  }
  if ((rag.sparseHoleBytes || 0) > 0 || (rag.freelistBytes || 0) > 0) {
    items.push({
      action: 'compactRag',
      category: 'rag',
      count: Array.isArray(rag.vectorInfo?.dimensions) ? rag.vectorInfo.dimensions.length : 0,
      bytes: (rag.sparseHoleBytes || 0) + (rag.freelistBytes || 0),
      sparseHoleRatio: rag.sparseHoleRatio || 0,
      description: 'SQLite freelist pages and sqlite-vec sparse vector table holes.',
    });
  }
  if ((rag.vectorInfo?.estimatedInt8SavingsBytes || 0) > 0 && rag.vectorInfo?.int8Supported) {
    items.push({
      action: 'quantizeInt8',
      category: 'rag',
      count: Array.isArray(rag.vectorInfo?.dimensions) ? rag.vectorInfo.dimensions.length : 0,
      bytes: rag.vectorInfo.estimatedInt8SavingsBytes || 0,
      description: 'Optional offline float32-to-int8 vector quantization savings (zero API cost).',
    });
  }
  if ((mineru.debugPdfs?.count || 0) > 0) {
    items.push({
      action: 'mineruDebugPdfs',
      category: 'mineru',
      count: mineru.debugPdfs.count,
      bytes: mineru.debugPdfs.bytes,
      samplePaths: mineruDetail?.debugPdfs?.paths ?? [],
      description: 'MinerU debug/origin/layout/spans PDF artifacts.',
    });
  }
  if ((mineru.redundantJson?.count || 0) > 0) {
    items.push({
      action: 'mineruRedundantJson',
      category: 'mineru',
      count: mineru.redundantJson.count,
      bytes: mineru.redundantJson.bytes,
      samplePaths: mineruDetail?.redundantJson?.paths ?? [],
      description: 'Redundant MinerU model/layout/v1 JSON artifacts.',
    });
  }
  if ((mineru.unreferencedImages?.count || 0) > 0) {
    items.push({
      action: 'mineruUnreferencedImages',
      category: 'mineru',
      count: mineru.unreferencedImages.count,
      bytes: mineru.unreferencedImages.bytes,
      samplePaths: mineruDetail?.unreferencedImages?.paths ?? [],
      description: 'Images in MinerU cache not referenced by full.md or content_list*.json.',
    });
  }
  if ((mineru.deletedPaperCaches?.count || 0) > 0) {
    items.push({
      action: 'mineruDeletedPaperCaches',
      category: 'mineru',
      count: mineru.deletedPaperCaches.count,
      bytes: mineru.deletedPaperCaches.bytes,
      samplePaths: mineruDetail?.deletedPaperCaches?.paths ?? [],
      description: 'MinerU cache directories belonging to papers no longer in the library.',
    });
  }

  return items;
}

/**
 * Inspect `cross_process_job_leases` for currently active (non-expired, non-released) jobs.
 * @param {any} db
 * @param {number} [nowMs]
 * @returns {Array<{ leaseKey: string; jobKind: string; ownerId: string; expiresAt: number }>}
 */
function findActiveJobLeases(db, nowMs = Date.now()) {
  if (!db) return [];
  if (getTableColumns(db, 'cross_process_job_leases').size === 0) return [];
  const rows = db.prepare(`
    SELECT lease_key AS leaseKey, job_kind AS jobKind, owner_id AS ownerId, expires_at AS expiresAt
    FROM cross_process_job_leases
    WHERE released_at IS NULL AND expires_at > ?
    ORDER BY lease_key ASC
  `).all(nowMs);
  return rows.map((/** @type {any} */ row) => ({
    leaseKey: String(row.leaseKey),
    jobKind: String(row.jobKind),
    ownerId: String(row.ownerId),
    expiresAt: Number(row.expiresAt),
  }));
}

/**
 * Verify a single candidate file or directory strictly via `lstat`, hardlink (`nlink > 1`),
 * and `realpath` managed-root containment.
 *
 * @param {string} targetPath
 * @param {string} canonicalRoot
 * @param {boolean} expectDirectory
 * @returns {Promise<{ ok: true; size: number; realPath: string } | { ok: false; reason: string; message: string }>}
 */
async function verifyReclaimTargetPath(targetPath, canonicalRoot, expectDirectory) {
  const raw = cleanString(targetPath);
  if (!raw || !path.isAbsolute(raw) || isUncPath(raw) || hasUnsafePathSyntax(raw)) {
    return { ok: false, reason: 'OUTSIDE_MANAGED_ROOT', message: `Unsafe or non-absolute path rejected: ${raw}` };
  }

  /** @type {import('node:fs').Stats} */
  let lstat;
  try {
    lstat = await fsp.lstat(raw);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      return { ok: false, reason: 'NOT_FOUND', message: 'Target no longer exists' };
    }
    return { ok: false, reason: 'STAT_ERROR', message: error instanceof Error ? error.message : String(error) };
  }

  if (lstat.isSymbolicLink()) {
    return { ok: false, reason: 'SYMLINK_REJECTED', message: `Refusing to delete symbolic link: ${raw}` };
  }

  if (expectDirectory) {
    if (!lstat.isDirectory()) {
      return { ok: false, reason: 'NOT_A_DIRECTORY', message: `Expected directory: ${raw}` };
    }
  } else {
    if (!lstat.isFile()) {
      return { ok: false, reason: 'NOT_A_FILE', message: `Expected regular file: ${raw}` };
    }
    if (lstat.nlink > 1) {
      return { ok: false, reason: 'HARDLINK_REJECTED', message: `Refusing to delete hardlinked file (nlink=${lstat.nlink}): ${raw}` };
    }
  }

  let realTarget;
  try {
    realTarget = safeRealpathSync(raw);
  } catch {
    return { ok: false, reason: 'OUTSIDE_MANAGED_ROOT', message: `Unable to resolve realpath: ${raw}` };
  }

  if (
    !realTarget
    || isUncPath(realTarget)
    || !isWithinRoot(realTarget, canonicalRoot)
    || comparablePath(realTarget) === comparablePath(canonicalRoot)
  ) {
    return { ok: false, reason: 'OUTSIDE_MANAGED_ROOT', message: `Target resolves outside managed MinerU cache root: ${raw}` };
  }

  // For directories, recursively inspect every descendant so nested symlinks/hardlinks are never removed blindly.
  if (expectDirectory) {
    const stack = [raw];
    while (stack.length > 0) {
      const current = stack.pop();
      if (!current) continue;
      let entries;
      try {
        entries = await fsp.readdir(current, { withFileTypes: true });
      } catch (error) {
        return { ok: false, reason: 'READDIR_ERROR', message: error instanceof Error ? error.message : String(error) };
      }
      for (const entry of entries) {
        const childPath = path.join(current, entry.name);
        let childStat;
        try {
          childStat = await fsp.lstat(childPath);
        } catch (error) {
          return { ok: false, reason: 'STAT_ERROR', message: error instanceof Error ? error.message : String(error) };
        }
        if (childStat.isSymbolicLink()) {
          return { ok: false, reason: 'SYMLINK_REJECTED', message: `Directory contains symbolic link: ${childPath}` };
        }
        if (childStat.isFile() && childStat.nlink > 1) {
          return { ok: false, reason: 'HARDLINK_REJECTED', message: `Directory contains hardlinked file: ${childPath}` };
        }
        let childReal;
        try {
          childReal = safeRealpathSync(childPath);
        } catch {
          return { ok: false, reason: 'OUTSIDE_MANAGED_ROOT', message: `Unable to resolve descendant realpath: ${childPath}` };
        }
        if (!childReal || !isWithinRoot(childReal, canonicalRoot)) {
          return { ok: false, reason: 'OUTSIDE_MANAGED_ROOT', message: `Descendant escapes managed root: ${childPath}` };
        }
        if (childStat.isDirectory()) {
          stack.push(childPath);
        }
      }
    }
  }

  return { ok: true, size: lstat.size, realPath: realTarget };
}

/**
 * Scan the MinerU cache root for symlinked / hardlinked entries that `auditMineruCache`
 * intentionally skips, so `reclaim_storage` can report explicit skip reasons per file.
 *
 * @param {string} cacheRoot
 * @param {{
 *   mineruDebugPdfs: boolean;
 *   mineruRedundantJson: boolean;
 *   mineruUnreferencedImages: boolean;
 *   mineruDeletedPaperCaches: boolean;
 * }} requested
 * @returns {Promise<Array<{ path: string; category: string; status: 'skipped'; reason: string; bytes: number; message: string }>>}
 */
async function collectUnsafeMineruEntries(cacheRoot, requested) {
  /** @type {Array<{ path: string; category: string; status: 'skipped'; reason: string; bytes: number; message: string }>} */
  const unsafe = [];
  if (!cacheRoot) return unsafe;

  let rootStat;
  try {
    rootStat = await fsp.lstat(cacheRoot);
  } catch {
    return unsafe;
  }
  if (rootStat.isSymbolicLink()) {
    unsafe.push({
      path: cacheRoot,
      category: 'mineruRoot',
      status: 'skipped',
      reason: 'SYMLINK_REJECTED',
      bytes: 0,
      message: 'MinerU cache root itself is a symbolic link; refusing to modify.',
    });
    return unsafe;
  }
  if (!rootStat.isDirectory()) return unsafe;

  let children;
  try {
    children = await fsp.readdir(cacheRoot, { withFileTypes: true });
  } catch {
    return unsafe;
  }

  for (const child of children) {
    if (child.name.startsWith('.') || PRESERVED_MINERU_SUBDIRS.has(child.name.toLowerCase())) continue;
    const childPath = path.join(cacheRoot, child.name);
    let childStat;
    try {
      childStat = await fsp.lstat(childPath);
    } catch {
      continue;
    }

    if (childStat.isSymbolicLink()) {
      if (requested.mineruDeletedPaperCaches) {
        unsafe.push({
          path: childPath,
          category: 'mineruDeletedPaperCaches',
          status: 'skipped',
          reason: 'SYMLINK_REJECTED',
          bytes: 0,
          message: `Skipped symbolic link cache entry: ${child.name}`,
        });
      }
      continue;
    }
    if (!childStat.isDirectory()) continue;

    let files;
    try {
      files = await fsp.readdir(childPath, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const file of files) {
      const filePath = path.join(childPath, file.name);
      let fileStat;
      try {
        fileStat = await fsp.lstat(filePath);
      } catch {
        continue;
      }

      if (fileStat.isSymbolicLink()) {
        if (requested.mineruDebugPdfs && DEBUG_OR_ORIGIN_PDF_PATTERN.test(file.name)) {
          unsafe.push({
            path: filePath,
            category: 'mineruDebugPdfs',
            status: 'skipped',
            reason: 'SYMLINK_REJECTED',
            bytes: 0,
            message: `Skipped symbolic link debug PDF: ${file.name}`,
          });
        } else if (requested.mineruRedundantJson && (MODEL_JSON_PATTERN.test(file.name) || LAYOUT_JSON_PATTERN.test(file.name))) {
          unsafe.push({
            path: filePath,
            category: 'mineruRedundantJson',
            status: 'skipped',
            reason: 'SYMLINK_REJECTED',
            bytes: 0,
            message: `Skipped symbolic link JSON artifact: ${file.name}`,
          });
        } else if (requested.mineruUnreferencedImages && file.name.toLowerCase() === 'images') {
          unsafe.push({
            path: filePath,
            category: 'mineruUnreferencedImages',
            status: 'skipped',
            reason: 'SYMLINK_REJECTED',
            bytes: 0,
            message: 'Skipped symbolic link images directory.',
          });
        }
        continue;
      }

      if (requested.mineruUnreferencedImages && file.name.toLowerCase() === 'images' && fileStat.isDirectory()) {
        let imgEntries;
        try {
          imgEntries = await fsp.readdir(filePath, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const img of imgEntries) {
          const imgPath = path.join(filePath, img.name);
          const imgStat = await fsp.lstat(imgPath).catch(() => null);
          if (!imgStat) continue;
          if (imgStat.isSymbolicLink()) {
            unsafe.push({
              path: imgPath,
              category: 'mineruUnreferencedImages',
              status: 'skipped',
              reason: 'SYMLINK_REJECTED',
              bytes: 0,
              message: `Skipped symbolic link image: ${img.name}`,
            });
          }
        }
      }
    }
  }

  return unsafe;
}

/**
 * Normalize reclaim actions object with optional `allSafe` shortcut.
 * @param {Record<string, any>} options
 */
function normalizeReclaimActions(options) {
  const raw = options?.actions && typeof options.actions === 'object' && !Array.isArray(options.actions)
    ? options.actions
    : {};
  const allSafe = options?.allSafe === true;
  const actions = {
    orphanRag: raw.orphanRag === true || (allSafe && raw.orphanRag !== false),
    supersededPdfText: raw.supersededPdfText === true || (allSafe && raw.supersededPdfText !== false),
    mineruDebugPdfs: raw.mineruDebugPdfs === true || (allSafe && raw.mineruDebugPdfs !== false),
    mineruRedundantJson: raw.mineruRedundantJson === true || (allSafe && raw.mineruRedundantJson !== false),
    mineruUnreferencedImages: raw.mineruUnreferencedImages === true || (allSafe && raw.mineruUnreferencedImages !== false),
    mineruDeletedPaperCaches: raw.mineruDeletedPaperCaches === true || (allSafe && raw.mineruDeletedPaperCaches !== false),
    compactRag: raw.compactRag === true || raw.forceCompact === true,
    forceCompact: raw.forceCompact === true,
    quantizeInt8: raw.quantizeInt8 === true,
  };

  for (const key of Object.keys(raw)) {
    if (!RECLAIM_ACTION_KEYS.includes(key)) {
      throw createOperationError('INVALID_ARGUMENT', `Unknown storage reclaim action: "${key}"`, { key });
    }
  }

  const anySelected = Object.values(actions).some(Boolean);
  if (!anySelected) {
    throw createOperationError(
      'INVALID_ARGUMENT',
      'Specify at least one reclaim action in `actions` (or set `allSafe: true`).',
    );
  }
  return actions;
}

/**
 * Tool 1 (RO): `audit_storage`
 * Strictly read-only diagnostic of library/RAG/MinerU storage usage, orphan RAG,
 * separate `lexicalOnlyCount`, legacy `pdf-text`, MinerU redundancies, vector
 * fragmentation, reclaimable items, and optional `planHash`.
 *
 * @param {any} service
 * @param {{ topN?: number; includeTopPapers?: boolean }} [options]
 */
async function auditStorage(service, options = {}) {
  const topN = boundedInt(options.topN, 10, 1, 50);
  const includeTopPapers = options.includeTopPapers !== false;

  const libDb = service.getLibraryDb();
  const ragDb = service.getRagDb({ withVec: true });

  try {
    const appPaths = resolveGovernanceAppPaths(service);
    const appSettings = createReadOnlyAppSettingsShim(service);
    const roStore = createReadOnlyLibraryStoreAdapter(libDb);
    const roRagStore = ragDb
      ? {
          available: true,
          storageStats(/** @type {any} */ statsOpts) {
            return ragIndexing.computeDetailedStorageStats(ragDb, appPaths.ragDatabasePath, statsOpts);
          },
        }
      : {
          available: false,
          initializationError: `RAG database not found at: ${appPaths.ragDatabasePath}`,
        };

    const commands = createStorageGovernanceCommands({
      appPaths,
      appSettings,
      pathPolicy: null,
      ragStore: roRagStore,
      store: roStore,
    });

    const summary = await commands.storage_audit_summary({ topN, includeTopPapers });
    const lexicalOnly = inspectLexicalOnlyIndexes(ragDb);

    const activePapers = roStore.listPaperProcessingStatusSnapshot({ onlyUnknown: false, limit: 50000 });
    const effectiveCacheRoot = resolveEffectiveMineruCacheRoot({ appPaths, appSettings });
    const mineruDetail = await auditMineruCache({
      rootDir: effectiveCacheRoot,
      activePapers,
    });

    const ragSection = {
      ...summary.rag,
      lexicalOnlyCount: lexicalOnly.lexicalOnlyCount,
      lexicalOnlyPaperCount: lexicalOnly.lexicalOnlyPaperCount,
      lexicalOnlyBytes: lexicalOnly.lexicalOnlyBytes,
    };

    const fullSummary = {
      ...summary,
      rag: ragSection,
    };

    const reclaimableItems = buildReclaimableItems(fullSummary, mineruDetail);
    const planHash = computeStoragePlanHash({
      rag: ragSection,
      mineru: summary.mineru,
      lexicalOnlyCount: lexicalOnly.lexicalOnlyCount,
      pausedPaperCount: summary.pausedProtection?.pausedPaperCount ?? 0,
      includeDisabled: false,
    });

    return {
      ...fullSummary,
      lexicalOnlyCount: lexicalOnly.lexicalOnlyCount,
      lexicalOnlyPaperCount: lexicalOnly.lexicalOnlyPaperCount,
      lexicalOnlyBytes: lexicalOnly.lexicalOnlyBytes,
      reclaimableItems,
      planHash,
    };
  } finally {
    try {
      ragDb?.close();
    } catch {}
    try {
      libDb?.close();
    } catch {}
  }
}

/**
 * Tool 2 (W · Class C · destructive): `reclaim_storage`
 * Preview (`dryRun: true`) or execute (`dryRun: false`) safe storage reclamation.
 * On live execution: acquires cross-process lease, rejects active jobs, recomputes
 * live plan inside the lock, validates optional `planHash`, performs per-file
 * `lstat`/`realpath`/hardlink/managed-root verification, skips `rag_enabled=0`
 * unless `includeDisabled: true`, preserves `lexical-only` indexes, and calls
 * `markExternalWrite('rag')`.
 *
 * @param {any} service
 * @param {Record<string, any>} [options]
 * @param {{ transport?: string; signal?: AbortSignal; onProgress?: Function }} [ctx]
 */
async function reclaimStorage(service, options = {}, ctx = {}) {
  const signal = ctx?.signal;
  /** @param {Record<string, unknown>} payload */
  const emitProgress = (payload) => {
    if (typeof ctx?.onProgress !== 'function') return;
    try {
      ctx.onProgress(createProgressEvent('progress', payload));
    } catch {}
  };
  if (signal?.aborted) {
    throw createOperationError('ABORTED', 'Storage reclamation was aborted', { exitCode: 130 });
  }

  const dryRun = options.dryRun === true;
  const includeDisabled = options.includeDisabled === true;
  const requestedPlanHash = cleanString(options.planHash);
  const actions = normalizeReclaimActions(options);

  if (!dryRun && !service.writeGuard && typeof service.assertWritable === 'function') {
    service.assertWritable(options.allowWhileAppRunning === true, { writeClass: 'C' });
  }

  const appPaths = resolveGovernanceAppPaths(service);
  const appSettings = createReadOnlyAppSettingsShim(service);
  const effectiveCacheRoot = resolveEffectiveMineruCacheRoot({ appPaths, appSettings });

  const wantsMineru =
    actions.mineruDebugPdfs
    || actions.mineruRedundantJson
    || actions.mineruUnreferencedImages
    || actions.mineruDeletedPaperCaches;

  // Dry-run path: strictly read-only, zero DB/disk mutations.
  if (dryRun) {
    const libDb = service.getLibraryDb();
    const ragDb = service.getRagDb({ withVec: true });
    try {
      const activeJobs = findActiveJobLeases(libDb);
      const roStore = createReadOnlyLibraryStoreAdapter(libDb);
      const activePapers = roStore.listPaperProcessingStatusSnapshot({ onlyUnknown: false, limit: 50000 });
      const activePaperIds = activePapers.map((/** @type {any} */ p) => canonicalPaperId(p.id)).filter(Boolean);
      const pausedPaperIds = activePapers
        .filter((/** @type {any} */ p) => p.ragEnabled === false)
        .map((/** @type {any} */ p) => canonicalPaperId(p.id))
        .filter(Boolean);
      const effectivePausedPaperIds = includeDisabled ? [] : pausedPaperIds;

      const lexicalOnly = inspectLexicalOnlyIndexes(ragDb);
      const roRagStore = ragDb
        ? {
            available: true,
            storageStats: (/** @type {any} */ opts) => ragIndexing.computeDetailedStorageStats(ragDb, appPaths.ragDatabasePath, opts),
            pruneOrphanRagIndexes: (/** @type {any} */ opts) => ragIndexing.pruneOrphanRagIndexes(ragDb, { ...opts, dryRun: true }),
            reclaimSupersededPdfText: (/** @type {any} */ opts) => ragIndexing.reclaimSupersededPdfText(ragDb, { ...opts, dryRun: true }),
            migrateVectorQuantization: (/** @type {any} */ opts) => ragIndexing.migrateVectorQuantization(ragDb, { ...opts, dryRun: true }),
            compactStorage: (/** @type {any} */ opts) => ragIndexing.compactStorage(ragDb, { ...opts, dryRun: true }),
          }
        : { available: false };

      const liveAudit = await auditStorage(service, { topN: 10, includeTopPapers: false });
      const livePlanHash = computeStoragePlanHash({
        rag: liveAudit.rag,
        mineru: liveAudit.mineru,
        lexicalOnlyCount: lexicalOnly.lexicalOnlyCount,
        pausedPaperCount: pausedPaperIds.length,
        includeDisabled,
      });

      if (requestedPlanHash && requestedPlanHash !== livePlanHash && requestedPlanHash !== liveAudit.planHash) {
        throw createOperationError(
          'STORAGE_PLAN_STALE',
          'Provided planHash no longer matches the current storage state.',
          { expectedPlanHash: requestedPlanHash, currentPlanHash: livePlanHash },
        );
      }

      /** @type {Array<Record<string, any>>} */
      const fileResults = [];
      const mineruAudit = wantsMineru
        ? await auditMineruCache({ rootDir: effectiveCacheRoot, activePapers })
        : null;

      if (wantsMineru && effectiveCacheRoot) {
        const unsafeEntries = await collectUnsafeMineruEntries(effectiveCacheRoot, actions);
        fileResults.push(...unsafeEntries);
      }

      if (mineruAudit?.exists) {
        const canonicalRoot = safeRealpathSync(mineruAudit.rootDir);
        const buckets = [
          { key: 'mineruDebugPdfs', enabled: actions.mineruDebugPdfs, bucket: mineruAudit.debugPdfs, isDir: false },
          { key: 'mineruRedundantJson', enabled: actions.mineruRedundantJson, bucket: mineruAudit.redundantJson, isDir: false },
          { key: 'mineruUnreferencedImages', enabled: actions.mineruUnreferencedImages, bucket: mineruAudit.unreferencedImages, isDir: false },
          { key: 'mineruDeletedPaperCaches', enabled: actions.mineruDeletedPaperCaches, bucket: mineruAudit.deletedPaperCaches, isDir: true },
        ];
        for (const entry of buckets) {
          if (!entry.enabled) continue;
          const totalItems = entry.bucket.items.length;
          for (let i = 0; i < totalItems; i += 1) {
            if (signal?.aborted) {
              throw createOperationError('ABORTED', 'Storage reclamation dry-run was aborted', { exitCode: 130 });
            }
            const item = entry.bucket.items[i];
            const check = await verifyReclaimTargetPath(item.path, canonicalRoot, entry.isDir);
            if (check.ok === false) {
              fileResults.push({
                path: item.path,
                category: entry.key,
                status: 'skipped',
                reason: check.reason,
                bytes: item.size,
                message: check.message,
              });
              emitProgress({
                completed: i + 1,
                total: totalItems,
                currentId: path.basename(item.path),
                stage: `dry-run:${entry.key}`,
                status: 'skipped',
                reason: check.reason,
              });
            } else {
              fileResults.push({
                path: item.path,
                category: entry.key,
                status: 'would-delete',
                reason: null,
                bytes: item.size,
              });
              emitProgress({
                completed: i + 1,
                total: totalItems,
                currentId: path.basename(item.path),
                stage: `dry-run:${entry.key}`,
                status: 'would-delete',
              });
            }
          }
        }
      }

      const orphanPreview = actions.orphanRag && roRagStore.available
        ? roRagStore.pruneOrphanRagIndexes({ activePaperIds, dryRun: true })
        : null;
      const supersededPreview = actions.supersededPdfText && roRagStore.available
        ? roRagStore.reclaimSupersededPdfText({ pausedPaperIds: effectivePausedPaperIds, dryRun: true })
        : null;

      const mineruReclaimableBytes = fileResults
        .filter((f) => f.status === 'would-delete')
        .reduce((sum, f) => sum + (Number(f.bytes) || 0), 0);
      const totalReclaimableBytes =
        (orphanPreview?.estimatedReclaimableBytes || 0)
        + (supersededPreview?.estimatedReclaimableBytes || 0)
        + mineruReclaimableBytes;

      return {
        dryRun: true,
        planHash: livePlanHash,
        includeDisabled,
        lexicalOnlyCount: lexicalOnly.lexicalOnlyCount,
        preservedLexicalOnlyCount: lexicalOnly.lexicalOnlyCount,
        activeJobsDetected: activeJobs.length,
        pausedProtection: {
          enforced: !includeDisabled,
          pausedPaperCount: pausedPaperIds.length,
          skippedPausedPapers: supersededPreview?.skippedPausedCount || 0,
        },
        totalReclaimableBytes,
        totalFreedBytes: 0,
        ragSummary: {
          orphanRag: orphanPreview ? { itemCount: orphanPreview.prunedIndexCount, reclaimableBytes: orphanPreview.estimatedReclaimableBytes } : null,
          supersededPdfText: supersededPreview ? { itemCount: supersededPreview.reclaimedCount, reclaimableBytes: supersededPreview.estimatedReclaimableBytes, skippedPausedCount: supersededPreview.skippedPausedCount } : null,
        },
        fileResults,
        errors: [],
      };
    } finally {
      try {
        ragDb?.close();
      } catch {}
      try {
        libDb?.close();
      } catch {}
    }
  }

  // Live destructive execution path: acquire cross-process lease, check active jobs,
  // recompute plan inside lock, verify every path with lstat/realpath/hardlink/root.
  const libraryStore = service.getLibraryStore();
  const libDb = libraryStore.getDatabase();
  ensureCrossProcessLeaseSchema(libDb);

  const activeJobsBefore = findActiveJobLeases(libDb);
  if (activeJobsBefore.length > 0) {
    throw createOperationError(
      'ACTIVE_JOB_LEASE_HELD',
      `Cannot reclaim storage while ${activeJobsBefore.length} background job(s) are active (${activeJobsBefore.map((j) => j.leaseKey).join(', ')}).`,
      { activeJobs: activeJobsBefore },
    );
  }

  const ownerId = createProcessOwnerId();
  const leaseKey = 'storage:reclaim';
  const lease = acquireJobLease(libDb, {
    leaseKey,
    jobKind: 'storage-reclaim',
    ownerId,
    ttlMs: 120_000,
    metadata: { actions, includeDisabled },
  });

  if (!lease.acquired) {
    throw createOperationError(
      'LEASE_HELD',
      'Another storage reclamation operation is currently in progress.',
      { leaseKey, holder: lease.holder },
    );
  }

  /** @type {any} */
  let ragStore = null;
  try {
    // Re-check for any concurrent job lease acquired between check and lease acquisition.
    const otherActiveJobs = findActiveJobLeases(libDb).filter((job) => job.leaseKey !== leaseKey);
    if (otherActiveJobs.length > 0) {
      throw createOperationError(
        'ACTIVE_JOB_LEASE_HELD',
        `Cannot reclaim storage while active job leases are held (${otherActiveJobs.map((j) => j.leaseKey).join(', ')}).`,
        { activeJobs: otherActiveJobs },
      );
    }

    const activePapers = typeof libraryStore.listPaperProcessingStatusSnapshot === 'function'
      ? libraryStore.listPaperProcessingStatusSnapshot({ onlyUnknown: false, limit: 50000 })
      : (libraryStore.load?.()?.papers ?? []);
    const activePaperIds = activePapers.map((/** @type {any} */ p) => canonicalPaperId(p.id)).filter(Boolean);
    const pausedPaperIds = activePapers
      .filter((/** @type {any} */ p) => p.ragEnabled === false)
      .map((/** @type {any} */ p) => canonicalPaperId(p.id))
      .filter(Boolean);
    const effectivePausedPaperIds = includeDisabled ? [] : pausedPaperIds;

    const ragExists = Boolean(appPaths.ragDatabasePath && fs.existsSync(appPaths.ragDatabasePath));
    if (ragExists) {
      ragStore = createRagStore(appPaths, {
        skipOrphanStagingCleanup: true,
        deferVectorBackfill: true,
      });
    }

    // Recompute live plan inside the lock and validate optional planHash.
    const liveAuditInsideLock = await auditStorage(service, { topN: 10, includeTopPapers: false });
    const livePlanHash = computeStoragePlanHash({
      rag: liveAuditInsideLock.rag,
      mineru: liveAuditInsideLock.mineru,
      lexicalOnlyCount: liveAuditInsideLock.lexicalOnlyCount,
      pausedPaperCount: pausedPaperIds.length,
      includeDisabled,
    });

    if (requestedPlanHash && requestedPlanHash !== livePlanHash && requestedPlanHash !== liveAuditInsideLock.planHash) {
      throw createOperationError(
        'STORAGE_PLAN_STALE',
        'Provided planHash no longer matches the live storage state inside lock; re-run audit_storage.',
        { expectedPlanHash: requestedPlanHash, currentPlanHash: livePlanHash },
      );
    }

    const ragAvailable = Boolean(ragStore && ragStore.available !== false);
    /** @type {Record<string, any>} */
    const actionResults = {
      orphanRag: { requested: actions.orphanRag, executed: false, skipped: false, reason: null, itemCount: 0, freedBytes: 0, errors: [] },
      supersededPdfText: { requested: actions.supersededPdfText, executed: false, skipped: false, reason: null, itemCount: 0, freedBytes: 0, errors: [] },
      mineruDebugPdfs: { requested: actions.mineruDebugPdfs, executed: false, skipped: false, reason: null, itemCount: 0, freedBytes: 0, errors: [] },
      mineruRedundantJson: { requested: actions.mineruRedundantJson, executed: false, skipped: false, reason: null, itemCount: 0, freedBytes: 0, errors: [] },
      mineruUnreferencedImages: { requested: actions.mineruUnreferencedImages, executed: false, skipped: false, reason: null, itemCount: 0, freedBytes: 0, errors: [] },
      mineruDeletedPaperCaches: { requested: actions.mineruDeletedPaperCaches, executed: false, skipped: false, reason: null, itemCount: 0, freedBytes: 0, errors: [] },
      quantizeInt8: { requested: actions.quantizeInt8, executed: false, skipped: false, reason: null, itemCount: 0, freedBytes: 0, errors: [] },
      compactRag: { requested: actions.compactRag, executed: false, skipped: false, reason: null, itemCount: 0, freedBytes: 0, errors: [] },
    };

    let skippedPausedPapers = 0;
    let mutatedRag = false;
    let mutatedMineru = false;
    /** @type {Array<Record<string, any>>} */
    const fileResults = [];

    // 1. Orphan RAG cleanup
    if (actions.orphanRag) {
      if (signal?.aborted) {
        throw createOperationError('ABORTED', 'Storage reclamation was aborted', { exitCode: 130 });
      }
      if (!ragAvailable) {
        actionResults.orphanRag.skipped = true;
        actionResults.orphanRag.reason = 'rag_unavailable';
      } else {
        try {
          const out = ragStore.pruneOrphanRagIndexes({ activePaperIds, dryRun: false });
          actionResults.orphanRag.executed = true;
          actionResults.orphanRag.itemCount = Number(out?.prunedIndexCount) || 0;
          actionResults.orphanRag.freedBytes = Number(out?.freedBytes) || 0;
          if (actionResults.orphanRag.itemCount > 0 || actionResults.orphanRag.freedBytes > 0) {
            mutatedRag = true;
          }
        } catch (error) {
          actionResults.orphanRag.errors.push(sanitizeErrorForExternal(error).message);
        }
      }
      emitProgress({
        completed: 1,
        total: 1,
        stage: 'orphanRag',
        status: actionResults.orphanRag.skipped ? 'skipped' : (actionResults.orphanRag.errors.length > 0 ? 'failed' : 'completed'),
        itemCount: actionResults.orphanRag.itemCount,
        freedBytes: actionResults.orphanRag.freedBytes,
      });
    }

    // 2. Superseded pdf-text cleanup (respecting rag_enabled=0 unless includeDisabled=true;
    //    lexical-only entries are never treated as ready mineru-markdown or reclaimable vectors)
    if (actions.supersededPdfText) {
      if (signal?.aborted) {
        if (mutatedRag || mutatedMineru) {
          service.markExternalWrite?.('rag');
          service.recordMutation?.();
        }
        throw createOperationError('ABORTED', 'Storage reclamation was aborted', { exitCode: 130 });
      }
      if (!ragAvailable) {
        actionResults.supersededPdfText.skipped = true;
        actionResults.supersededPdfText.reason = 'rag_unavailable';
      } else {
        try {
          let out;
          if (includeDisabled) {
            // Preserve genuinely sourcePaused / ambiguous papers while allowing rag_enabled=0 reclamation.
            const sourceProtectedIds = activePapers
              .filter((/** @type {any} */ p) => p.sourcePaused === true || p.sourceStatus === 'ambiguous')
              .map((/** @type {any} */ p) => canonicalPaperId(p.id))
              .filter(Boolean);
            const directRagDb = ragSchema.openDatabase(appPaths.ragDatabasePath, { deferVectorBackfill: true });
            try {
              out = ragIndexing.reclaimSupersededPdfText(directRagDb, {
                dryRun: false,
                pausedPaperIds: sourceProtectedIds,
              });
            } finally {
              try {
                directRagDb.close();
              } catch {}
            }
          } else {
            out = ragStore.reclaimSupersededPdfText({
              dryRun: false,
              pausedPaperIds: effectivePausedPaperIds,
            });
          }
          actionResults.supersededPdfText.executed = true;
          actionResults.supersededPdfText.itemCount = Number(out?.reclaimedCount) || 0;
          actionResults.supersededPdfText.freedBytes = Number(out?.freedBytes) || 0;
          skippedPausedPapers += Number(out?.skippedPausedCount) || 0;
          if (actionResults.supersededPdfText.itemCount > 0 || actionResults.supersededPdfText.freedBytes > 0) {
            mutatedRag = true;
          }
        } catch (error) {
          actionResults.supersededPdfText.errors.push(sanitizeErrorForExternal(error).message);
        }
      }
      emitProgress({
        completed: 1,
        total: 1,
        stage: 'supersededPdfText',
        status: actionResults.supersededPdfText.skipped ? 'skipped' : (actionResults.supersededPdfText.errors.length > 0 ? 'failed' : 'completed'),
        itemCount: actionResults.supersededPdfText.itemCount,
        freedBytes: actionResults.supersededPdfText.freedBytes,
      });
    }

    // 3. MinerU cache reclamation with strict per-file lstat/realpath/hardlink/managed-root checks
    if (wantsMineru) {
      const assertAllowedCacheDir = createCacheDirectoryGuard({
        appPaths,
        appSettings,
        pathPolicy: service.pathPolicy ?? null,
      });

      const unsafeEntries = await collectUnsafeMineruEntries(effectiveCacheRoot, actions);
      fileResults.push(...unsafeEntries);

      const rootLstat = effectiveCacheRoot ? await fsp.lstat(effectiveCacheRoot).catch(() => null) : null;
      if (!rootLstat || !rootLstat.isDirectory() || rootLstat.isSymbolicLink()) {
        const reason = rootLstat?.isSymbolicLink() ? 'SYMLINK_REJECTED' : 'cache_dir_missing';
        for (const key of ['mineruDebugPdfs', 'mineruRedundantJson', 'mineruUnreferencedImages', 'mineruDeletedPaperCaches']) {
          if (actionResults[key].requested) {
            actionResults[key].skipped = true;
            actionResults[key].reason = reason;
          }
        }
      } else {
        let verifiedRoot = '';
        try {
          verifiedRoot = assertAllowedCacheDir(effectiveCacheRoot);
        } catch (error) {
          const msg = sanitizeErrorForExternal(error).message;
          for (const key of ['mineruDebugPdfs', 'mineruRedundantJson', 'mineruUnreferencedImages', 'mineruDeletedPaperCaches']) {
            if (actionResults[key].requested) {
              actionResults[key].skipped = true;
              actionResults[key].reason = 'OUTSIDE_MANAGED_ROOT';
              actionResults[key].errors.push(msg);
            }
          }
        }

        if (verifiedRoot) {
          const canonicalRoot = safeRealpathSync(verifiedRoot);
          const mineruAudit = await auditMineruCache({ rootDir: verifiedRoot, activePapers });
          const buckets = [
            { key: 'mineruDebugPdfs', enabled: actions.mineruDebugPdfs, bucket: mineruAudit.debugPdfs, isDir: false },
            { key: 'mineruRedundantJson', enabled: actions.mineruRedundantJson, bucket: mineruAudit.redundantJson, isDir: false },
            { key: 'mineruUnreferencedImages', enabled: actions.mineruUnreferencedImages, bucket: mineruAudit.unreferencedImages, isDir: false },
            { key: 'mineruDeletedPaperCaches', enabled: actions.mineruDeletedPaperCaches, bucket: mineruAudit.deletedPaperCaches, isDir: true },
          ];

          for (const entry of buckets) {
            if (!entry.enabled) continue;
            const out = actionResults[entry.key];
            out.executed = true;
            const totalItems = entry.bucket.items.length;
            for (let i = 0; i < totalItems; i += 1) {
              if (signal?.aborted) {
                if (mutatedRag || mutatedMineru) {
                  service.markExternalWrite?.('rag');
                  service.recordMutation?.();
                }
                throw createOperationError('ABORTED', 'Storage reclamation was aborted', { exitCode: 130 });
              }
              const item = entry.bucket.items[i];
              const check = await verifyReclaimTargetPath(item.path, canonicalRoot, entry.isDir);
              if (check.ok === false) {
                fileResults.push({
                  path: item.path,
                  category: entry.key,
                  status: 'skipped',
                  reason: check.reason,
                  bytes: item.size,
                  message: check.message,
                });
                emitProgress({
                  completed: i + 1,
                  total: totalItems,
                  currentId: path.basename(item.path),
                  stage: entry.key,
                  status: 'skipped',
                  reason: check.reason,
                });
                continue;
              }
              try {
                if (entry.isDir) {
                  await fsp.rm(item.path, { recursive: true, force: true });
                } else {
                  await fsp.unlink(item.path);
                }
                out.itemCount += 1;
                out.freedBytes += item.size;
                mutatedMineru = true;
                fileResults.push({
                  path: item.path,
                  category: entry.key,
                  status: 'deleted',
                  reason: null,
                  bytes: item.size,
                });
                emitProgress({
                  completed: i + 1,
                  total: totalItems,
                  currentId: path.basename(item.path),
                  stage: entry.key,
                  status: 'deleted',
                });
              } catch (error) {
                const msg = sanitizeErrorForExternal(error).message;
                out.errors.push(msg);
                fileResults.push({
                  path: item.path,
                  category: entry.key,
                  status: 'failed',
                  reason: 'DELETE_FAILED',
                  bytes: item.size,
                  message: msg,
                });
                emitProgress({
                  completed: i + 1,
                  total: totalItems,
                  currentId: path.basename(item.path),
                  stage: entry.key,
                  status: 'failed',
                });
              }
            }
          }
        }
      }
    }

    // 4. Optional offline int8 quantization
    if (actions.quantizeInt8) {
      if (signal?.aborted) {
        if (mutatedRag || mutatedMineru) {
          service.markExternalWrite?.('rag');
          service.recordMutation?.();
        }
        throw createOperationError('ABORTED', 'Storage reclamation was aborted', { exitCode: 130 });
      }
      if (!ragAvailable || typeof ragStore.migrateVectorQuantization !== 'function') {
        actionResults.quantizeInt8.skipped = true;
        actionResults.quantizeInt8.reason = 'rag_unavailable';
      } else {
        try {
          const out = ragStore.migrateVectorQuantization({
            targetQuantization: 'int8',
            dryRun: false,
            vacuum: !actions.compactRag,
          });
          actionResults.quantizeInt8.executed = true;
          actionResults.quantizeInt8.itemCount = Number(out?.migratedRows) || 0;
          actionResults.quantizeInt8.freedBytes = Number(out?.freedBytes) || 0;
          if (actionResults.quantizeInt8.itemCount > 0 || actionResults.quantizeInt8.freedBytes > 0) {
            mutatedRag = true;
          }
        } catch (error) {
          actionResults.quantizeInt8.errors.push(sanitizeErrorForExternal(error).message);
        }
      }
      emitProgress({
        completed: 1,
        total: 1,
        stage: 'quantizeInt8',
        status: actionResults.quantizeInt8.skipped ? 'skipped' : (actionResults.quantizeInt8.errors.length > 0 ? 'failed' : 'completed'),
      });
    }

    // 5. Optional RAG compaction & VACUUM
    if (actions.compactRag) {
      if (signal?.aborted) {
        if (mutatedRag || mutatedMineru) {
          service.markExternalWrite?.('rag');
          service.recordMutation?.();
        }
        throw createOperationError('ABORTED', 'Storage reclamation was aborted', { exitCode: 130 });
      }
      if (!ragAvailable || typeof ragStore.compactStorage !== 'function') {
        actionResults.compactRag.skipped = true;
        actionResults.compactRag.reason = 'rag_unavailable';
      } else {
        try {
          const out = ragStore.compactStorage({
            dryRun: false,
            force: actions.forceCompact,
          });
          const tables = Array.isArray(out?.tables) ? out.tables : [];
          actionResults.compactRag.executed = true;
          actionResults.compactRag.skipped = Boolean(out?.skipped);
          actionResults.compactRag.reason = out?.skipped ? 'below_threshold' : null;
          actionResults.compactRag.itemCount = tables.filter((/** @type {any} */ t) => t && t.skipped !== true).length;
          const delta = Math.max(0, (Number(out?.beforeBytes) || 0) - (Number(out?.afterBytes) || 0));
          actionResults.compactRag.freedBytes = Math.max(Number(out?.freedBytes) || 0, delta);
          if (!out?.skipped) mutatedRag = true;
        } catch (error) {
          actionResults.compactRag.errors.push(sanitizeErrorForExternal(error).message);
        }
      }
      emitProgress({
        completed: 1,
        total: 1,
        stage: 'compactRag',
        status: actionResults.compactRag.skipped ? 'skipped' : (actionResults.compactRag.errors.length > 0 ? 'failed' : 'completed'),
      });
    }

    try {
      ragStore?.close();
      ragStore = null;
    } catch {}

    const totalFreedBytes = Object.values(actionResults).reduce((sum, entry) => sum + (Number(entry.freedBytes) || 0), 0);
    const errors = Object.values(actionResults).flatMap((entry) => entry.errors || []);

    if (mutatedRag || mutatedMineru || totalFreedBytes > 0) {
      if (typeof service.markExternalWrite === 'function') {
        service.markExternalWrite('rag');
      }
      service.recordMutation?.();
    }

    const auditAfter = await auditStorage(service, { topN: 10, includeTopPapers: false }).catch(() => null);

    return {
      dryRun: false,
      completedAt: Date.now(),
      planHash: livePlanHash,
      includeDisabled,
      lexicalOnlyCount: auditAfter?.lexicalOnlyCount ?? liveAuditInsideLock.lexicalOnlyCount,
      preservedLexicalOnlyCount: auditAfter?.lexicalOnlyCount ?? liveAuditInsideLock.lexicalOnlyCount,
      pausedProtection: {
        enforced: !includeDisabled,
        pausedPaperCount: pausedPaperIds.length,
        skippedPausedPapers,
      },
      totalFreedBytes,
      actions: actionResults,
      fileResults,
      errors,
      ...(auditAfter ? { auditAfter } : {}),
      ...(ctx?.transport ? { transport: ctx.transport } : {}),
    };
  } finally {
    try {
      ragStore?.close();
    } catch {}
    try {
      releaseJobLease(libDb, { leaseKey, ownerId, fencingToken: lease.fencingToken });
    } catch {}
  }
}

const AUDIT_STORAGE_SCHEMA = {
  type: 'object',
  properties: {
    topN: {
      type: 'integer',
      minimum: 1,
      maximum: 50,
      default: 10,
      description: 'Maximum number of top storage-consuming papers to include (1-50, default 10).',
    },
    includeTopPapers: {
      type: 'boolean',
      default: true,
      description: 'Whether to include the per-paper top storage breakdown (default true).',
    },
  },
};

const RECLAIM_STORAGE_SCHEMA = {
  type: 'object',
  properties: {
    dryRun: {
      type: 'boolean',
      default: false,
      description: 'Set true to preview reclaimable bytes and per-file checks without deleting anything (default false).',
    },
    allSafe: {
      type: 'boolean',
      default: false,
      description: 'Convenience shortcut enabling orphanRag, supersededPdfText, and all four MinerU cache cleanup actions.',
    },
    actions: {
      type: 'object',
      description: 'Explicit reclaim action flags.',
      properties: {
        orphanRag: { type: 'boolean', default: false, description: 'Prune RAG indexes for deleted papers.' },
        supersededPdfText: { type: 'boolean', default: false, description: 'Reclaim legacy pdf-text indexes superseded by ready MinerU markdown indexes.' },
        mineruDebugPdfs: { type: 'boolean', default: false, description: 'Remove MinerU *_origin.pdf, *_layout.pdf, and *_spans.pdf debug artifacts.' },
        mineruRedundantJson: { type: 'boolean', default: false, description: 'Remove redundant MinerU *_model.json, layout.json, and superseded v1 content_list.json files.' },
        mineruUnreferencedImages: { type: 'boolean', default: false, description: 'Remove images inside MinerU caches not referenced by full.md or content_list*.json.' },
        mineruDeletedPaperCaches: { type: 'boolean', default: false, description: 'Remove MinerU cache directories belonging to deleted papers.' },
        compactRag: { type: 'boolean', default: false, description: 'Compact sparse vector tables and VACUUM paperquay-rag.sqlite.' },
        forceCompact: { type: 'boolean', default: false, description: 'Force RAG compaction even when below sparsity threshold.' },
        quantizeInt8: { type: 'boolean', default: false, description: 'Offline float32-to-int8 vector quantization (zero API cost).' },
      },
    },
    planHash: {
      type: 'string',
      description: 'Optional planHash returned by audit_storage or a prior dryRun; verified against live state inside lock.',
    },
    includeDisabled: {
      type: 'boolean',
      default: false,
      description: 'Include rag_enabled=0 papers when reclaiming superseded pdf-text indexes (default false, preserving paused papers).',
    },
    allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA,
  },
};

const STORAGE_GOVERNANCE_OPERATION_DEFINITIONS = Object.freeze([
  defineOperation({
    operationId: 'storage.audit',
    domain: 'storageGovernance',
    readOnly: true,
    writeClass: 'read',
    inputSchema: AUDIT_STORAGE_SCHEMA,
    mcpMeta: {
      name: 'audit_storage',
      description:
        'Read-only storage diagnostic summarizing RAG SQLite size, orphan RAG indexes, separate lexicalOnlyCount (never misclassified as reclaimable vectors), superseded pdf-text indexes, MinerU cache redundancies, vector fragmentation, reclaimable items, and a planHash.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      profiles: ['full'],
    },
    cliMeta: {
      path: ['storage', 'audit'],
      summary: 'Audit library, RAG, and MinerU cache storage usage and reclaimable space',
      supportsJsonl: false,
    },
    handler: (ctx, input) => auditStorage(ctx.service, /** @type {Record<string, any>} */ (input || {})),
  }),
  defineOperation({
    operationId: 'storage.reclaim',
    domain: 'storageGovernance',
    readOnly: false,
    writeClass: 'C',
    inputSchema: RECLAIM_STORAGE_SCHEMA,
    mcpMeta: {
      name: 'reclaim_storage',
      description:
        'Preview (dryRun: true) or execute storage reclamation across orphan RAG indexes, superseded pdf-text, MinerU cache redundancies, and RAG vector compaction. Recomputes the live plan under a cross-process lease, rejects active jobs, symlinks, hardlinks, and out-of-root paths, skips rag_enabled=0 papers by default (unless includeDisabled: true), preserves lexical-only indexes, reports per-file outcomes, and marks an external rag write.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      profiles: ['full'],
    },
    cliMeta: {
      path: ['storage', 'reclaim'],
      summary: 'Preview or execute safe RAG and MinerU cache storage reclamation',
      supportsJsonl: true,
    },
    handler: (ctx, input) => reclaimStorage(ctx.service, /** @type {Record<string, any>} */ (input || {}), ctx),
  }),
]);

const STORAGE_GOVERNANCE_TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'audit_storage',
    domain: 'storageGovernance',
    method: 'auditStorage',
    writeClass: 'read',
    annotations: STORAGE_GOVERNANCE_OPERATION_DEFINITIONS[0].mcpMeta.annotations,
    description: STORAGE_GOVERNANCE_OPERATION_DEFINITIONS[0].mcpMeta.description,
    inputSchema: AUDIT_STORAGE_SCHEMA,
  },
  {
    name: 'reclaim_storage',
    domain: 'storageGovernance',
    method: 'reclaimStorage',
    writeClass: 'C',
    conditional: true,
    annotations: STORAGE_GOVERNANCE_OPERATION_DEFINITIONS[1].mcpMeta.annotations,
    description: STORAGE_GOVERNANCE_OPERATION_DEFINITIONS[1].mcpMeta.description,
    inputSchema: RECLAIM_STORAGE_SCHEMA,
  },
]);

module.exports = {
  AUDIT_STORAGE_SCHEMA,
  RECLAIM_STORAGE_SCHEMA,
  STORAGE_GOVERNANCE_OPERATION_DEFINITIONS,
  STORAGE_GOVERNANCE_TOOL_DEFINITIONS,
  auditStorage,
  computeStoragePlanHash,
  reclaimStorage,
};
