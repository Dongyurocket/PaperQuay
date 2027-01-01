'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { hashFile, isPdf, id } = require('./utils.cjs');
const { comparablePath } = require('../shared/pathUtils.cjs');
const { buildImportedAttachmentFileName } = require('../shared/libraryDomain.cjs');
const { isRealManagedFilePath } = require('./pdfAssetGovernance.cjs');
const { normalizeOwnership } = require('./pdfAttachmentStore.cjs');
const { resolveTranslatedPdfStorageDir, translationMetadata } = require('./translatedPdfAttachments.cjs');
const { changeRoles, imports, requireChange, resolvePrimaryPdfState: resolveRawPrimaryPdfState } = require('./originalPdfAttachments.cjs');
const { invalidateAttachmentAvailability } = require('./libraryAttachmentAvailability.cjs');
const { withPdfAssetRenameLock } = require('./pdfAssetRenameExecutor.cjs');
const { withTransaction } = require('./nodeSqlite.cjs');
const { hasPendingBackupRestore } = require('./backupRestoreMarker.cjs');
const { sanitizeOperationResultJson } = require('./backupSources.cjs');

const NON_HARDLINK_CODES = new Set(['EXDEV', 'EPERM', 'ENOSYS', 'ENOTSUP', 'EACCES']);
const RETRYABLE_FS_LOCK_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const DEFAULT_FS_RETRY_DELAYS_MS = [40, 100, 250, 500];
const DEFAULT_DEFERRED_CLEANUP_DELAY_MS = 5000;
const LEASE_TTL_MS = 60_000;
const COPY_CHUNK_BYTES = 256 * 1024;
/** @type {Map<string, ReturnType<typeof setTimeout>>} */
const deferredCleanupTimers = new Map();

/**
 * Retry a filesystem unlink/rename operation on transient Windows/AV lock errors
 * (`EBUSY`/`EPERM`/`EACCES`) with bounded backoff, optionally re-verifying file identity
 * and attachment references before each retry.
 * @template T
 * @param {() => Promise<T>} fn
 * @param {{ delaysMs?: number[]; onBeforeRetry?: () => Promise<void> | void }} [options]
 * @returns {Promise<T>}
 */
async function withFsLockRetry(fn, options = {}) {
  const delays = Array.isArray(options.delaysMs) ? options.delaysMs : DEFAULT_FS_RETRY_DELAYS_MS;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      if (!RETRYABLE_FS_LOCK_CODES.has(error?.code) || attempt >= delays.length) {
        throw error;
      }
      const delayMs = delays[attempt];
      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      if (typeof options.onBeforeRetry === 'function') {
        await options.onBeforeRetry();
      }
    }
  }
}

/**
 * Schedule a single deferred retry for a `CLEANUP_PENDING` committed operation.
 * Never unlinks a path directly: instead acquires a fresh lease and re-enters `finish()`,
 * which re-verifies file identity (`fileKey`), managed-root containment, write policy,
 * and zero DB attachment references before touching disk.
 * @param {any} context
 * @param {string} requestId
 */
function scheduleDeferredCleanupRetry(context, requestId) {
  if (!requestId || context?._disableDeferredCleanupRetry === true) return;
  if (deferredCleanupTimers.has(requestId)) return;
  const rawDelay = Number(context?._deferredCleanupDelayMs);
  const delayMs = Number.isFinite(rawDelay) && rawDelay >= 0
    ? Math.floor(rawDelay)
    : DEFAULT_DEFERRED_CLEANUP_DELAY_MS;
  const timer = setTimeout(async () => {
    deferredCleanupTimers.delete(requestId);
    try {
      if (hasPendingBackupRestore(context?.appPaths)) return;
      const db = context?.store?.getDatabase?.();
      if (!db || db.isOpen === false) return;
      const row = rowFor(db, requestId);
      if (!row || row.status !== 'committed') return;
      const state = JSON.parse(row.recovery_json || '{}');
      if (!belongsToCurrentLibrary(state, context.appPaths)) return;
      if (isLeaseActive(row, state, Date.now())) return;
      const deferredLease = `${process.pid}:deferred-cleanup-${row.operation_id}`;
      if (hasLeaseColumns(db)) {
        db.prepare("UPDATE pdf_change_operations SET lease_owner=?, lease_expires_at=? WHERE request_id=? AND status='committed'")
          .run(deferredLease, Date.now() + LEASE_TTL_MS, row.request_id);
      }
      await finish(
        { ...context, _disableDeferredCleanupRetry: true },
        rowFor(db, row.request_id),
        deferredLease,
      );
    } catch {
      /* Keep the committed journal row for next startup recovery. */
    }
  }, delayMs);
  timer.unref?.();
  deferredCleanupTimers.set(requestId, timer);
}

/** @param {unknown} value */
function fingerprint(value) {
  const serialized = JSON.stringify(value, (_, item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]));
  });
  return crypto.createHash('sha256').update(serialized).digest('hex');
}

/** @param {import('node:fs').BigIntStats} stat */
function fileKey(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs].join('/');
}

/** @param {any} appPaths */
function libraryIdFor(appPaths) {
  const dbPath = appPaths?.libraryDatabasePath;
  if (typeof dbPath !== 'string' || !dbPath.trim()) return '';
  return crypto.createHash('sha256').update(comparablePath(path.resolve(dbPath))).digest('hex');
}

/** @param {number} pid */
function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/** @param {any} paper */
function resolvePrimaryPdfState(paper) {
  const resolved = resolveRawPrimaryPdfState(paper);
  const originals = (paper?.attachments || []).filter((/** @type {any} */ item) => item.kind === 'pdf');
  const persistedAmbiguous = paper?.sourceStatus === 'ambiguous' || paper?.state === 'ambiguous';
  const isAmbiguous = persistedAmbiguous
    || resolved.sourceStatus === 'ambiguous'
    || resolved.state === 'ambiguous'
    || originals.length > 1;
  const sourceStatus = isAmbiguous
    ? 'ambiguous'
    : (resolved.sourceStatus || resolved.state || (originals.length === 1 ? 'single' : 'missing'));
  const warnings = Array.isArray(resolved.warnings) ? [...resolved.warnings] : [];
  if (sourceStatus === 'ambiguous' && !warnings.includes('MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW')) {
    warnings.push('MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW');
  }
  const primaryAttachmentId = sourceStatus === 'single'
    ? (resolved.primaryAttachmentId ?? originals[0]?.id ?? null)
    : null;
  const primary = primaryAttachmentId
    ? originals.find((/** @type {any} */ item) => item.id === primaryAttachmentId) ?? null
    : null;
  return {
    ...resolved,
    paperId: paper?.id ?? resolved.paperId,
    sourceStatus,
    state: sourceStatus,
    primaryAttachmentId,
    candidateAttachmentIds: Array.isArray(resolved.candidateAttachmentIds)
      ? resolved.candidateAttachmentIds
      : originals.map((/** @type {any} */ item) => item.id),
    sourceRevision: resolved.sourceRevision ?? paper?.sourceRevision ?? 0,
    sourcePaused: Boolean(paper?.sourcePaused || sourceStatus === 'ambiguous'),
    contentHash: sourceStatus === 'single'
      ? (validHash(primary) ?? validHash({ contentHash: resolved.contentHash }))
      : null,
    warnings,
  };
}

/** @param {any} item */
function validHash(item) {
  return /^[a-f0-9]{64}$/i.test(item?.contentHash || '') ? String(item.contentHash).toLowerCase() : null;
}

/** @param {string | null | undefined} kind */
function roleForKind(kind) {
  switch (kind) {
    case 'pdf': return 'original';
    case 'translated-pdf': return 'translated';
    case 'version-pdf': return 'version';
    case 'supplementary-pdf': return 'supplementary';
    default: return null;
  }
}

/** @param {any} handle */
async function syncHandle(handle) {
  try {
    await handle.sync();
  } catch (error) {
    if (!(process.platform === 'win32' && error?.code === 'EPERM')) throw error;
  }
}

/**
 * @param {string} sourcePath
 * @param {import('node:fs/promises').FileHandle} destHandle
 * @param {{ onChunk?: (writtenBytes: number) => Promise<void> | void }} [options]
 */
async function streamCopyToHandle(sourcePath, destHandle, options = {}) {
  const srcHandle = await fsp.open(sourcePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
    let position = 0;
    while (true) {
      const { bytesRead } = await srcHandle.read(buffer, 0, buffer.length, position);
      if (bytesRead === 0) break;
      let written = 0;
      while (written < bytesRead) {
        const res = await destHandle.write(buffer, written, bytesRead - written, position + written);
        written += res.bytesWritten;
      }
      position += bytesRead;
      if (options.onChunk) await options.onChunk(position);
    }
  } finally {
    await srcHandle.close();
  }
}

/** @param {any} context @param {string} point @param {Record<string, any>} [details] */
async function triggerFault(context, point, details = {}) {
  if (typeof context?._faultHook === 'function') {
    await context._faultHook(point, details);
  }
}

/** @param {any} context */
function fsOps(context) {
  return {
    open: context?._fs?.open ?? fsp.open,
    link: context?._fs?.link ?? fsp.link,
    unlink: context?._fs?.unlink ?? fsp.unlink,
    rename: context?._fs?.rename ?? fsp.rename,
  };
}

/**
 * @param {string} file
 * @param {any} policy
 * @param {boolean} [parse]
 */
async function inspectFile(file, policy, parse = true) {
  requireChange(typeof file === 'string' && path.isAbsolute(file) && isPdf(file), 'TARGET_MUST_BE_PDF');
  requireChange(!policy || policy.isReadAllowed(file), 'PATH_NOT_AUTHORIZED');
  const lstat = await fsp.lstat(file, { bigint: true });
  const real = await fsp.realpath(file);
  requireChange(!policy || policy.isReadAllowed(real), 'PATH_NOT_AUTHORIZED');
  const stat = await fsp.stat(real, { bigint: true });
  requireChange(stat.isFile() && stat.size > 5n && stat.size <= 512n * 1024n * 1024n, 'INVALID_PDF_SIZE');
  const handle = await fsp.open(real, 'r');
  try {
    const header = Buffer.alloc(5);
    await handle.read(header, 0, 5, 0);
    requireChange(header.toString() === '%PDF-', 'INVALID_PDF_SIGNATURE');
  } finally {
    await handle.close();
  }
  const contentHash = String(await hashFile(real)).toLowerCase();
  let pageCount = null;
  let title = null;
  let doi = null;
  if (parse) {
    const reader = require('./pdfMetadataCommands.cjs').createPdfReader({
      pathPolicy: {
        assertReadAllowed(candidate) {
          requireChange(
            comparablePath(candidate) === comparablePath(real)
              && (!policy || policy.isReadAllowed(candidate)),
            'PATH_NOT_AUTHORIZED',
          );
        },
      },
    });
    ({ pageCount, title, doi } = await reader.inspectAttachment(real));
    requireChange(pageCount > 0, 'EMPTY_PDF');
  }
  const afterStat = await fsp.stat(file, { bigint: true });
  requireChange(fileKey(stat) === fileKey(afterStat), 'FILE_CHANGED');
  return {
    storedPath: path.resolve(file),
    fileName: path.basename(file),
    fileSize: Number(stat.size),
    contentHash,
    pageCount,
    title,
    doi,
    fileKey: fileKey(stat),
    dev: String(stat.dev),
    ino: String(stat.ino),
    real,
    links: Number(stat.nlink),
    isSymbolicLink: lstat.isSymbolicLink(),
  };
}

/** @param {any} context @param {any} settings @param {string} rootKind */
function resolveRootDir(context, settings, rootKind) {
  if (rootKind === 'translated') {
    return path.resolve(resolveTranslatedPdfStorageDir(settings, context.appPaths));
  }
  return path.resolve(settings.storageDir || path.join(context.appPaths.dataDir, 'paperquay-data'));
}

/** @param {string} action */
function rootKindForAction(action) {
  return action.endsWith('-translation') ? 'translated' : 'storage';
}

/** @param {any} context @param {any} settings @param {string} action */
function storageRoot(context, settings, action) {
  return resolveRootDir(context, settings, rootKindForAction(action));
}

/**
 * Convert an absolute managed path into a machine-independent `{ rootKind, relativePath }` pair.
 * @param {string} filePath
 * @param {any} settings
 * @param {any} appPaths
 */
function encodeManagedLocation(filePath, settings, appPaths) {
  const resolved = path.resolve(filePath);
  const translatedRoot = path.resolve(resolveTranslatedPdfStorageDir(settings, appPaths));
  const storageRootDir = path.resolve(settings.storageDir || path.join(appPaths.dataDir, 'paperquay-data'));
  /** @type {Array<['translated' | 'storage', string]>} */
  const candidates = [
    ['translated', translatedRoot],
    ['storage', storageRootDir],
  ];
  for (const [rootKind, rootDir] of candidates) {
    const rel = path.relative(rootDir, resolved);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return { rootKind, relativePath: rel.split(path.sep).join('/'), rootDir };
    }
  }
  return null;
}

/**
 * Resolve a safe relative posix path under `rootDir`, rejecting traversal or absolute paths.
 * @param {string} rootDir
 * @param {string} relativePosix
 */
function resolveSafeRelativePath(rootDir, relativePosix) {
  if (typeof relativePosix !== 'string' || !relativePosix || path.isAbsolute(relativePosix)) return null;
  const segments = relativePosix.split('/');
  if (segments.some(seg => !seg || seg === '.' || seg === '..' || seg.includes('\\') || seg.includes(':'))) return null;
  const target = path.resolve(rootDir, ...segments);
  const rel = path.relative(path.resolve(rootDir), target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return target;
}

/**
 * Walk every path segment below `rootDir` using `lstat` to detect symlinks or NTFS junctions.
 * @param {string} filePath
 * @param {string} rootDir
 */
async function hasSymlinkSegment(filePath, rootDir) {
  const resolvedFile = path.resolve(filePath);
  const resolvedRoot = path.resolve(rootDir);
  const rel = path.relative(resolvedRoot, resolvedFile);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return true;
  let current = resolvedRoot;
  for (const segment of rel.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    const st = await fsp.lstat(current);
    if (st.isSymbolicLink()) return true;
  }
  return false;
}

/**
 * Check whether any other attachment (or hardlink / symlink / case-alias) references the same physical file.
 * @param {any} context
 * @param {any} item
 * @param {any} info
 */
async function sharedFile(context, item, info) {
  if (info.links !== 1) return true;
  const samePath = context.store.findAttachmentsByStoredPath?.(item.storedPath) ?? [];
  if (samePath.some((/** @type {any} */ row) => row.id !== item.id)) return true;
  const db = context.store.getDatabase?.();
  if (!db) return false;
  const rows = item.id
    ? db.prepare('SELECT id, stored_path AS file FROM attachments WHERE id <> ?').all(item.id)
    : db.prepare('SELECT id, stored_path AS file FROM attachments').all();
  for (const row of rows) {
    if (!row.file) continue;
    if (comparablePath(row.file) === comparablePath(info.storedPath)) return true;
    if (info.real && comparablePath(row.file) === comparablePath(info.real)) return true;
    try {
      const otherReal = await fsp.realpath(row.file);
      if (info.real && comparablePath(otherReal) === comparablePath(info.real)) return true;
      const stat = await fsp.stat(otherReal, { bigint: true });
      if (fileKey(stat) === info.fileKey) return true;
      if (info.dev && info.ino && String(stat.dev) === String(info.dev) && String(stat.ino) === String(info.ino)) {
        return true;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') return true;
    }
  }
  return false;
}

/**
 * Strict physical deletion gate: blocks external files, unverified hashes, symlinks,
 * NTFS junctions, hardlinks, case-aliases pointing to another object, and shared files.
 * @param {any} context
 * @param {any} item
 * @param {any} info
 */
async function verifyRemoval(context, item, info) {
  requireChange(info && validHash(item) === info.contentHash, 'UNVERIFIED_FILE');
  requireChange(!info.isSymbolicLink, 'NOT_MANAGED');
  const settings = context.store.loadSettings();
  const ownership = normalizeOwnership(item.ownership);
  requireChange(ownership === 'managed', 'NOT_MANAGED');
  const loc = encodeManagedLocation(item.storedPath, settings, context.appPaths);
  requireChange(Boolean(loc), 'NOT_MANAGED');
  requireChange(!(await hasSymlinkSegment(item.storedPath, loc.rootDir)), 'NOT_MANAGED');
  const realRoot = await fsp.realpath(loc.rootDir);
  const relFromRealRoot = path.relative(realRoot, info.real);
  const relFromRoot = path.relative(loc.rootDir, path.resolve(item.storedPath));
  requireChange(
    comparablePath(relFromRealRoot) === comparablePath(relFromRoot)
      && await isRealManagedFilePath(item.storedPath, settings, context.appPaths),
    'NOT_MANAGED',
  );
  requireChange(!context.pathPolicy || context.pathPolicy.isWriteAllowed(item.storedPath), 'PATH_NOT_AUTHORIZED');
  requireChange(!await sharedFile(context, item, info), 'SHARED_FILE_CANNOT_BE_DELETED');
}

/** @param {any} context @param {any} paper */
function impacts(context, paper) {
  const db = context.store.getDatabase?.();
  /** @param {string} table */
  function count(table) {
    if (!db) return null;
    try {
      return Number(db.prepare('SELECT count(*) AS n FROM ' + table + ' WHERE paper_id=?').get(paper.id).n);
    } catch {
      return null;
    }
  }
  let notes = null;
  let anchors = null;
  const notesPath = context.appPaths?.notesDatabasePath;
  if (notesPath && fs.existsSync(notesPath)) {
    const reader = require('./nodeSqlite.cjs').openSqliteWithTimeout(notesPath, { readOnly: true });
    try {
      const rows = reader.prepare('SELECT anchors FROM notes WHERE deleted_at IS NULL AND paper_id IN (?,?)')
        .all(paper.id, 'native-library:' + paper.id);
      notes = rows.length;
      anchors = rows.reduce((/** @type {number} */ n, /** @type {any} */ row) => {
        const parsed = JSON.parse(String(row.anchors || '[]'));
        return n + (Array.isArray(parsed) ? parsed.length : 0);
      }, 0);
    } catch {
      anchors = null;
    } finally {
      reader.close();
    }
  }
  let sessions = null;
  if (db) {
    try {
      sessions = Number(db.prepare('SELECT count(*) AS n FROM qa_sessions WHERE workspace_id IN (?,?)')
        .get(paper.id, 'native-library:' + paper.id).n);
    } catch {
      sessions = null;
    }
  }
  const readingProgress = typeof paper.readingProgress === 'number'
    ? (paper.readingProgress > 0 ? 1 : 0)
    : null;
  return [
    { type: 'qaSessions', count: sessions },
    { type: 'bookmarks', count: count('pdf_bookmarks') },
    { type: 'references', count: count('paper_references') },
    { type: 'notes', count: notes },
    { type: 'anchors', count: anchors },
    { type: 'readingProgress', count: readingProgress },
  ];
}

/**
 * Check whether `cross_process_job_leases` has an active lease matching `paperId` and `jobFamily`.
 * Returns `null` when the database or lease table is unavailable so unknown states are never coerced to 0.
 * @param {any} db
 * @param {string} paperId
 * @param {'rag' | 'mineru'} jobFamily
 * @returns {number | null}
 */
function queryActiveLeaseCount(db, paperId, jobFamily) {
  if (!db) return null;
  try {
    const tableRow = db
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='cross_process_job_leases'")
      .get();
    if (!tableRow) return null;
    const rows = db
      .prepare('SELECT lease_key, job_kind, metadata_json FROM cross_process_job_leases WHERE released_at IS NULL AND expires_at > ?')
      .all(Date.now());
    const nativeId = 'native-library:' + paperId;
    for (const row of rows) {
      const kind = String(row.job_kind || '').toLowerCase();
      if (!kind.includes(jobFamily)) continue;
      const leaseKey = String(row.lease_key || '');
      const segments = leaseKey.split(':');
      if (leaseKey === paperId || leaseKey === nativeId || segments.includes(paperId)) {
        return 1;
      }
      if (typeof row.metadata_json === 'string' && row.metadata_json) {
        try {
          const meta = JSON.parse(row.metadata_json);
          if (
            meta?.paperId === paperId
            || meta?.documentKey === paperId
            || meta?.documentKey === nativeId
            || (Array.isArray(meta?.paperIds) && meta.paperIds.includes(paperId))
          ) {
            return 1;
          }
        } catch {
          // Ignore malformed metadata JSON.
        }
      }
    }
    return 0;
  } catch {
    return null;
  }
}

/**
 * Resolve an injected sync or async active-paper-id getter, falling back to `fallbackFn` when not injected.
 * @param {(() => unknown) | null | undefined} getter
 * @param {string} paperId
 * @param {(() => number | null) | null} [fallbackFn]
 * @returns {Promise<number | null>}
 */
async function resolveActiveJobCount(getter, paperId, fallbackFn = null) {
  if (typeof getter === 'function') {
    try {
      const active = await Promise.resolve(getter());
      if (active != null) {
        const items = Array.from(/** @type {Iterable<unknown>} */ (active));
        return Number(items.includes(paperId) || items.includes('native-library:' + paperId));
      }
      return null;
    } catch {
      return null;
    }
  }
  return typeof fallbackFn === 'function' ? fallbackFn() : null;
}

/**
 * Inspect affected caches, indexes, and running jobs without coercing unknown states to 0.
 * @param {any} context
 * @param {any} paper
 */
async function jobAndCacheImpacts(context, paper) {
  const paperId = paper.id;
  const db = context.store.getDatabase?.();
  let parseCacheCount = null;
  if (db) {
    try {
      const row = db.prepare('SELECT mineru_status FROM paper_processing_status WHERE paper_id=?').get(paperId);
      if (row && (row.mineru_status === 'parsed' || row.mineru_status === 'available')) parseCacheCount = 1;
      else if (row && row.mineru_status === 'missing') parseCacheCount = 0;
    } catch {
      parseCacheCount = null;
    }
  }
  let indexCount = null;
  if (paper.ragEnabled === false) {
    indexCount = 0;
  } else if (context.ragStore?.available && typeof context.ragStore.getDocumentIndexStatus === 'function') {
    try {
      const sourceStatuses = await Promise.all([
        Promise.resolve(context.ragStore.getDocumentIndexStatus({ documentKey: paperId, sourceType: 'mineru-markdown' })),
        Promise.resolve(context.ragStore.getDocumentIndexStatus({ documentKey: paperId, sourceType: 'pdf-text' })),
      ]);
      let known = false;
      let indexedSources = 0;
      for (const status of sourceStatuses) {
        if (status && typeof status === 'object') {
          known = true;
          if (
            status.status === 'ready'
            || status.status === 'lexical-only'
            || Number(status.chunkCount) > 0
          ) {
            indexedSources += 1;
          }
        } else if (status === null) {
          known = true;
        }
      }
      if (known) indexCount = indexedSources;
    } catch {
      indexCount = null;
    }
  }
  const [retainCount, ragCount, mineruCount] = await Promise.all([
    resolveActiveJobCount(context.getActiveRetainPdfPaperIds, paperId),
    resolveActiveJobCount(
      context.getActiveRagPaperIds,
      paperId,
      () => queryActiveLeaseCount(db, paperId, 'rag'),
    ),
    resolveActiveJobCount(
      context.getActiveMineruPaperIds,
      paperId,
      () => queryActiveLeaseCount(db, paperId, 'mineru'),
    ),
  ]);
  return [
    { type: 'parseCache', count: parseCacheCount },
    { type: 'index', count: indexCount },
    { type: 'RetainPDF', count: retainCount },
    { type: 'RAG', count: ragCount },
    { type: 'MinerU', count: mineruCount },
  ];
}

/** @param {any} error */
function errorCode(error) {
  if (error?.code === 'ENOENT') return 'TARGET_FILE_UNREADABLE';
  if (/encrypt|password/i.test(String(error?.message || ''))) return 'ENCRYPTED_PDF';
  return error?.code || 'INVALID_PDF';
}

/**
 * Resolve Contract 2 `set-primary` / `resolve-primary` when `before.sourceStatus === 'ambiguous'`.
 * Delegates to `changeRoles` if Track A's implementation handles it; otherwise executes the
 * Contract 2 demotion directly so Wave 1 Track B works seamlessly both pre- and post-merge.
 * @param {any} paper
 * @param {any} request
 * @param {any} before
 */
function planAmbiguousResolution(paper, request, before) {
  const normalizedRequest = request.action === 'resolve-primary'
    ? { ...request, action: 'set-primary' }
    : request;
  const target = (paper.attachments || []).find((/** @type {any} */ item) => item.id === request.attachmentId);
  requireChange(target && (!target.paperId || target.paperId === paper.id), 'ATTACHMENT_NOT_FOUND');
  requireChange(target.kind === 'pdf', 'INVALID_TARGET_ROLE');
  requireChange(request.originalAttachmentId === null, 'PRIMARY_CONFLICT');
  requireChange(!request.deleteFile, 'INVALID_DELETE_OPTION');
  requireChange(!request.importMode, 'INVALID_IMPORT_MODE');
  requireChange(!request.oldDisposition, 'INVALID_DISPOSITION');
  requireChange(!request.sourcePath, 'UNEXPECTED_SOURCE');
  requireChange(!request.newPath, 'UNEXPECTED_TARGET');
  requireChange(!request.rebuild || paper.ragEnabled !== false, 'RAG_EXCLUDED');
  try {
    const delegated = changeRoles(paper, normalizedRequest, undefined);
    const nextAfter = resolvePrimaryPdfState({
      ...paper,
      sourceStatus: 'single',
      primaryAttachmentId: target.id,
      sourceRevision: delegated.after?.sourceRevision ?? (before.sourceRevision + 1),
      sourcePaused: true,
      attachments: delegated.attachments,
    });
    return { attachments: delegated.attachments, after: nextAfter };
  } catch (error) {
    if (error?.code !== 'MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW') throw error;
    const nextAttachments = (paper.attachments || []).map((/** @type {any} */ item) => (
      item.kind === 'pdf' && item.id !== target.id
        ? { ...item, kind: 'version-pdf' }
        : item
    ));
    const nextAfter = resolvePrimaryPdfState({
      ...paper,
      sourceStatus: 'single',
      primaryAttachmentId: target.id,
      sourceRevision: before.sourceRevision + 1,
      sourcePaused: true,
      attachments: nextAttachments,
    });
    return { attachments: nextAttachments, after: nextAfter };
  }
}

/**
 * Build Contract 3 machine-independent `affectedAttachments` summary (zero paths).
 * @param {{
 *   beforeAttachments: any[];
 *   afterAttachments: any[];
 *   action: string;
 *   attachmentId?: string;
 *   removalAttachmentId?: string | null;
 *   deletedFile: boolean;
 * }} input
 */
function buildAffectedAttachments({
  beforeAttachments,
  afterAttachments,
  action,
  attachmentId,
  removalAttachmentId,
  deletedFile,
}) {
  const beforeMap = new Map(beforeAttachments.map(item => [item.id, item]));
  const afterMap = new Map(afterAttachments.map(item => [item.id, item]));
  /** @type {any[]} */
  const summary = [];
  /** @param {any} item @param {string} disposition */
  const formatEntry = (item, disposition) => ({
    attachmentId: item.id,
    role: roleForKind(item.kind),
    kind: item.kind || 'pdf',
    fileName: path.basename(String(item.fileName || item.storedPath || '')),
    contentHash: validHash(item),
    pageCount: Number.isFinite(item.pageCount) ? Number(item.pageCount) : null,
    ownership: normalizeOwnership(item.ownership),
    disposition,
    beforeTranslation: translationMetadata(beforeMap.get(item.id)),
    afterTranslation: translationMetadata(afterMap.get(item.id)),
  });

  for (const afterItem of afterAttachments) {
    const beforeItem = beforeMap.get(afterItem.id);
    if (!beforeItem) {
      summary.push(formatEntry(afterItem, 'added'));
    } else if (action === 'relocate' && afterItem.id === attachmentId) {
      summary.push(formatEntry(afterItem, 'relocated'));
    } else if (beforeItem.kind === 'pdf' && afterItem.kind !== 'pdf') {
      summary.push(formatEntry(afterItem, 'demoted'));
    } else if (
      beforeItem.kind !== afterItem.kind
      || beforeItem.language !== afterItem.language
      || beforeItem.variant !== afterItem.variant
      || beforeItem.label !== afterItem.label
      || beforeItem.versionDate !== afterItem.versionDate
      || beforeItem.source !== afterItem.source
    ) {
      summary.push(formatEntry(afterItem, 'updated'));
    } else {
      summary.push(formatEntry(afterItem, 'kept'));
    }
  }
  for (const beforeItem of beforeAttachments) {
    if (afterMap.has(beforeItem.id)) continue;
    const isDeleted = Boolean(deletedFile && removalAttachmentId && beforeItem.id === removalAttachmentId);
    summary.push(formatEntry(beforeItem, isDeleted ? 'deleted' : 'detached'));
  }
  return summary;
}

/**
 * Build Contract 3 & Contract 5 sanitized receipt (persisted to `result_json`, zero paths).
 * @param {Record<string, any>} input
 */
function buildSanitizedReceipt({
  operationId,
  paper,
  action,
  before,
  after,
  attachments,
  attachmentId,
  removalAttachmentId,
  deletedFile,
  warnings,
  affectedLocators,
  rebuildRequested,
}) {
  const changed = before.sourceRevision !== after.sourceRevision;
  const wantsRebuild = Boolean(rebuildRequested && changed && after.primaryAttachmentId && paper.ragEnabled !== false);
  const indexStatus = !changed
    ? 'unchanged'
    : !after.primaryAttachmentId
      ? 'waiting-attachment'
      : paper.ragEnabled === false
        ? 'excluded'
        : wantsRebuild
          ? 'rebuild-not-started'
          : 'paused';
  const rebuild = wantsRebuild
    ? { requested: true, status: 'not-started', taskId: null, reason: 'REBUILD_RUNNER_UNAVAILABLE' }
    : { requested: false, status: 'not-requested', taskId: null, reason: null };
  return {
    operationId,
    paperId: paper.id,
    action,
    updatedAt: null,
    primaryAttachmentId: after.primaryAttachmentId ?? null,
    sourceRevision: after.sourceRevision,
    sourceStatus: after.sourceStatus,
    affectedAttachments: buildAffectedAttachments({
      beforeAttachments: paper.attachments || [],
      afterAttachments: attachments || [],
      action,
      attachmentId,
      removalAttachmentId,
      deletedFile: Boolean(deletedFile),
    }),
    deletedFile: Boolean(deletedFile),
    warnings: Array.isArray(warnings) ? [...warnings] : [],
    reviewCount: changed ? affectedLocators.find((/** @type {any} */ item) => item.type === 'anchors')?.count ?? null : 0,
    indexStatus,
    rebuild,
  };
}

/**
 * Re-hydrate live `attachments` from the current database without writing paths into `result_json`.
 * @param {any} context
 * @param {any} persistedReceipt
 */
function hydrateReceipt(context, persistedReceipt) {
  const cleaned = JSON.parse(sanitizeOperationResultJson(JSON.stringify(persistedReceipt)) || '{}');
  const paper = context.store.getPaper?.(cleaned.paperId) ?? null;
  return {
    ...cleaned,
    attachments: Array.isArray(paper?.attachments) ? paper.attachments : [],
  };
}

/**
 * @param {any} context
 * @param {any} request
 * @param {number} timestamp
 */
async function planChange(context, request, timestamp) {
  const { store, pathPolicy } = context;
  const { paperId, action, attachmentId } = request;
  const paper = store.getPaper(paperId);
  requireChange(paper && paper.id === paperId, 'PAPER_NOT_FOUND');
  const settings = store.loadSettings();
  const before = resolvePrimaryPdfState(paper);
  const target = paper.attachments.find((/** @type {any} */ item) => item.id === attachmentId);
  const deleting = request.deleteFile === true || request.oldDisposition === 'delete';
  const warnings = [...before.warnings];
  const blockedReasons = [];
  const affectedFiles = [];
  const affectedLocators = impacts(context, paper);
  const affectedJobs = await jobAndCacheImpacts(context, paper);
  const isAmbiguousResolution = before.sourceStatus === 'ambiguous'
    && (action === 'set-primary' || action === 'resolve-primary');
  let after = before;
  let attachments = paper.attachments;
  let candidate;
  let duplicateAttachmentId;
  let old;
  let root;
  try {
    requireChange(!hasPendingBackupRestore(context.appPaths), 'BACKUP_RESTORE_PENDING');
    if (attachmentId) requireChange(target && target.paperId === paperId, 'ATTACHMENT_NOT_FOUND');
    if (before.sourceStatus === 'ambiguous' && !isAmbiguousResolution) {
      requireChange(false, 'MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW');
    }
    const source = target || (action === 'attach-original'
      ? null
      : paper.attachments.find((/** @type {any} */ item) => item.id === before.primaryAttachmentId));
    if (source) {
      if (deleting) {
        requireChange(normalizeOwnership(source.ownership) === 'managed', 'NOT_MANAGED');
        requireChange(Boolean(encodeManagedLocation(source.storedPath, settings, context.appPaths)), 'NOT_MANAGED');
      }
      try {
        old = await inspectFile(source.storedPath, pathPolicy, action !== 'relocate');
      } catch (error) {
        if (deleting || ['swap', 'set-primary', 'resolve-primary'].includes(action)) throw error;
        warnings.push('OLD_FILE_UNAVAILABLE');
      }
      if (old && validHash(source) && validHash(source) !== old.contentHash) {
        requireChange(['remove', 'replace', 'relocate', 'replace-translation'].includes(action) && !deleting, 'FILE_CHANGED');
        warnings.push('OLD_FILE_CHANGED');
        old = null;
      }
      const shared = old && store.getDatabase && (deleting || request.action === 'remove' || request.action.startsWith('replace'))
        ? await sharedFile(context, source, old)
        : undefined;
      affectedFiles.push({ ...source, ...old, attachmentId: source.id, role: roleForKind(source.kind), shared });
      if (['swap', 'set-primary', 'resolve-primary'].includes(action) && before.primaryAttachmentId) {
        const prior = attachments.find((/** @type {any} */ item) => item.id === before.primaryAttachmentId);
        const priorFile = prior ? await inspectFile(prior.storedPath, pathPolicy).catch(() => null) : null;
        if (prior && !priorFile) warnings.push('OLD_FILE_UNAVAILABLE');
        if (prior && priorFile && validHash(prior)) requireChange(validHash(prior) === priorFile.contentHash, 'FILE_CHANGED');
        if (prior) affectedFiles.push({ ...prior, ...priorFile, attachmentId: prior.id, role: roleForKind(prior.kind) });
        if (prior && priorFile) {
          attachments = attachments.map((/** @type {any} */ item) => (item.id === prior.id
            ? { ...item, pageCount: priorFile.pageCount, contentHash: priorFile.contentHash, fileSize: priorFile.fileSize }
            : item));
        }
      }
      if (old) {
        attachments = attachments.map((/** @type {any} */ item) => (item.id === source.id
          ? { ...item, contentHash: item.contentHash || old.contentHash, fileSize: old.fileSize, pageCount: old.pageCount ?? item.pageCount }
          : item));
      }
    }
    if (imports.has(action) || action === 'relocate') {
      const relocating = action === 'relocate';
      candidate = await inspectFile(relocating ? request.newPath : request.sourcePath, pathPolicy, !relocating);
      candidate.ownership = relocating || request.importMode === 'keep' ? 'external' : 'managed';
      affectedFiles.push(candidate);
      if (relocating) {
        const expected = validHash(target) || old?.contentHash;
        requireChange(expected, 'UNVERIFIED_CONTENT_REQUIRES_REPLACE');
        requireChange(candidate.contentHash === expected, 'CONTENT_CHANGED_REQUIRES_REPLACE');
        candidate.pageCount = target.pageCount;
        candidate.sameContent = true;
      } else {
        const pages = String(paper.pages || '').match(/^(\d+)\s*[-–—]\s*(\d+)$/);
        if (pages && candidate.pageCount > Number(pages[2]) - Number(pages[1]) + 1) warnings.push('POSSIBLE_EXTRA_PAGES');
        if (candidate.ownership === 'managed') {
          root = storageRoot(context, settings, action);
          requireChange(!pathPolicy || pathPolicy.isWriteAllowed(path.join(root, 'probe.pdf')), 'PATH_NOT_AUTHORIZED');
        }
        const matchedTranslations = [];
        let probedDuplicate = false;
        for (const item of attachments) {
          let hash = String(item.contentHash || '').trim().toLowerCase();
          if (!hash && !item.missing && item.storedPath) {
            const other = await inspectFile(item.storedPath, pathPolicy, false).catch(() => null);
            hash = other?.contentHash;
            if (hash === candidate.contentHash) {
              probedDuplicate = true;
              if (action !== 'attach-translation') break;
            }
          }
          if (action === 'attach-translation' && item.kind === 'translated-pdf' && hash === candidate.contentHash) {
            matchedTranslations.push(item.id);
          }
        }
        if (matchedTranslations.length === 1) duplicateAttachmentId = matchedTranslations[0];
        requireChange(!probedDuplicate, 'DUPLICATE_CONTENT');
      }
    }
    const incoming = candidate && {
      storedPath: candidate.storedPath,
      fileName: candidate.fileName,
      fileSize: candidate.fileSize,
      contentHash: candidate.contentHash,
      pageCount: candidate.pageCount,
      ownership: candidate.ownership,
      ...(imports.has(action) ? {
        id: 'att_' + fingerprint([timestamp, request, paper.updatedAt, candidate.contentHash]).slice(0, 32),
        originalPath: candidate.storedPath,
        relativePath: null,
        createdAt: timestamp,
      } : {}),
    };
    const roleRequest = action === 'resolve-primary' ? { ...request, action: 'set-primary' } : request;
    // Normalize stored contentHash casing before changeRoles so P0-10 duplicate detection is case-insensitive
    // while preserving changeRoles' exact error precedence (e.g. PRIMARY_ALREADY_EXISTS before DUPLICATE_CONTENT).
    const normalizedForRoles = attachments.map((/** @type {any} */ item) => (
      item.contentHash ? { ...item, contentHash: validHash(item) ?? item.contentHash } : item
    ));
    /** @type {any} */
    const plan = isAmbiguousResolution
      ? planAmbiguousResolution({ ...paper, attachments: normalizedForRoles }, request, before)
      : changeRoles({ ...paper, attachments: normalizedForRoles }, roleRequest, incoming);
    after = resolvePrimaryPdfState({
      ...paper,
      sourceStatus: plan.after?.sourceStatus ?? plan.after?.state,
      primaryAttachmentId: plan.after?.primaryAttachmentId ?? null,
      sourceRevision: plan.after?.sourceRevision ?? before.sourceRevision,
      sourcePaused: plan.after?.sourceRevision !== before.sourceRevision ? true : Boolean(paper.sourcePaused),
      attachments: plan.attachments,
    });
    attachments = plan.attachments;
    if (deleting) await verifyRemoval(context, target, old);
    if (before.primaryAttachmentId && before.sourceRevision !== after.sourceRevision) {
      warnings.push('REVIEW_PREVIOUS_LOCATORS');
    }
  } catch (error) {
    blockedReasons.push(errorCode(error));
  }
  const expectedUpdatedAt = paper.updatedAt;
  const identity = paper.attachments.map((/** @type {any} */ item) => [
    item.id, item.kind, item.storedPath, validHash(item) ?? item.contentHash,
    item.language, item.variant, item.ownership,
  ]).sort((/** @type {any[]} */ a, /** @type {any[]} */ b) => String(a[0]).localeCompare(String(b[0])));
  const digest = fingerprint({
    timestamp,
    request,
    expectedUpdatedAt,
    identity,
    before,
    after,
    root,
    files: affectedFiles.map(file => [file.storedPath, file.fileKey, file.contentHash]),
    ragEnabled: paper.ragEnabled,
    sourcePaused: Boolean(paper.sourcePaused),
    sourceStatus: before.sourceStatus,
    persistedSourceStatus: paper.sourceStatus ?? null,
  });
  const previewVersion = timestamp + '.' + digest;
  return {
    paper,
    attachments,
    root,
    rootKind: root ? rootKindForAction(action) : null,
    candidate,
    removal: deleting ? { item: target, info: old } : null,
    preview: {
      paperId,
      action,
      before,
      after,
      affectedFiles,
      affectedAttachments: buildAffectedAttachments({
        beforeAttachments: paper.attachments, afterAttachments: attachments, action, attachmentId,
        removalAttachmentId: target?.id, deletedFile: deleting,
      }),
      affectedLocators,
      affectedJobs,
      warnings,
      blockedReasons,
      ...(duplicateAttachmentId && blockedReasons.includes('DUPLICATE_CONTENT') ? { duplicateAttachmentId } : {}),
      expectedUpdatedAt,
      previewVersion,
    },
  };
}

/** @param {any} context @param {any} request */
async function previewAttachmentChange(context, request) {
  return (await planChange(context, request, Date.now())).preview;
}

/** @param {any} db @param {string} key */
function rowFor(db, key) {
  return db.prepare('SELECT * FROM pdf_change_operations WHERE request_id=?').get(key);
}

/** @param {any} db */
function hasLeaseColumns(db) {
  const cols = db.prepare('PRAGMA table_info(pdf_change_operations)').all();
  return cols.some((/** @type {any} */ c) => c.name === 'lease_owner')
    && cols.some((/** @type {any} */ c) => c.name === 'lease_expires_at');
}

/**
 * Persist recovery_json checkpoint and refresh lease expiry when lease columns exist.
 * @param {any} db
 * @param {string} key
 * @param {any} state
 * @param {string | null} [leaseOwner]
 */
function checkpoint(db, key, state, leaseOwner = null) {
  if (leaseOwner && hasLeaseColumns(db)) {
    db.prepare('UPDATE pdf_change_operations SET recovery_json=?, lease_owner=?, lease_expires_at=? WHERE request_id=?')
      .run(JSON.stringify(state), leaseOwner, Date.now() + LEASE_TTL_MS, key);
  } else {
    db.prepare('UPDATE pdf_change_operations SET recovery_json=? WHERE request_id=?')
      .run(JSON.stringify(state), key);
  }
}

/** @param {any} db @param {string} key */
function releaseLease(db, key) {
  if (!hasLeaseColumns(db)) return;
  db.prepare('UPDATE pdf_change_operations SET lease_owner=NULL, lease_expires_at=NULL WHERE request_id=?').run(key);
}

/**
 * Determine whether an operation row currently has an active cross-process lease.
 * @param {any} row
 * @param {any} state
 * @param {number} now
 */
function isLeaseActive(row, state, now) {
  const leaseOwner = typeof row.lease_owner === 'string' && row.lease_owner ? row.lease_owner : null;
  const leasePid = leaseOwner ? Number(leaseOwner.split(':')[0]) : Number(state?.pid || 0);
  const expiresAt = row.lease_expires_at != null ? Number(row.lease_expires_at) : null;
  if (row.status === 'preparing') {
    if (!isPidAlive(leasePid)) return false;
    if (expiresAt !== null && Number.isFinite(expiresAt) && expiresAt <= now) return false;
    return true;
  }
  if (row.status === 'committed') {
    if (!leaseOwner) return false;
    if (!isPidAlive(leasePid)) return false;
    return expiresAt !== null && Number.isFinite(expiresAt) && expiresAt > now;
  }
  return false;
}

/**
 * Atomically claim an operation row inside SQLite `BEGIN IMMEDIATE` (P0-7).
 * Eliminates check-then-insert TOCTOU and enforces per-paper cross-process serialization.
 * @param {any} db
 * @param {{
 *   requestId: string;
 *   operationId: string;
 *   requestHash: string;
 *   paperId: string;
 *   state: any;
 *   leaseOwner: string;
 * }} input
 */
function claimOperation(db, { requestId, operationId, requestHash, paperId, state, leaseOwner }) {
  const useLease = hasLeaseColumns(db);
  return withTransaction(db, () => {
    const now = Date.now();
    const prior = rowFor(db, requestId);
    if (prior) {
      requireChange(prior.request_hash === requestHash, 'REQUEST_ID_CONFLICT');
      if (prior.status === 'completed') return { kind: 'completed', row: prior };
      if (prior.status === 'committed') {
        let priorState = null;
        try { priorState = JSON.parse(String(prior.recovery_json || '{}')); } catch {}
        if (isLeaseActive(prior, priorState, now)) {
          requireChange(false, 'OPERATION_IN_PROGRESS');
        }
        if (useLease) {
          db.prepare('UPDATE pdf_change_operations SET lease_owner=?, lease_expires_at=? WHERE request_id=?')
            .run(leaseOwner, now + LEASE_TTL_MS, requestId);
        }
        return { kind: 'committed', row: rowFor(db, requestId) };
      }
      requireChange(false, 'OPERATION_IN_PROGRESS');
    }

    const activeRows = db.prepare("SELECT * FROM pdf_change_operations WHERE status IN ('preparing','committed')").all();
    for (const active of activeRows) {
      let activeState = null;
      try { activeState = JSON.parse(String(active.recovery_json || '{}')); } catch {}
      let activePaperId = activeState?.paperId || null;
      if (!activePaperId && active.result_json) {
        try { activePaperId = JSON.parse(String(active.result_json)).paperId || null; } catch {}
      }
      if (activePaperId && activePaperId !== paperId) continue;
      if (isLeaseActive(active, activeState, now)) {
        requireChange(false, 'OPERATION_IN_PROGRESS');
      }
    }

    if (useLease) {
      db.prepare(`INSERT INTO pdf_change_operations
        (request_id, operation_id, request_hash, status, recovery_json, created_at, lease_owner, lease_expires_at)
        VALUES (?, ?, ?, 'preparing', ?, ?, ?, ?)`)
        .run(requestId, operationId, requestHash, JSON.stringify(state), now, leaseOwner, now + LEASE_TTL_MS);
    } else {
      db.prepare(`INSERT INTO pdf_change_operations
        (request_id, operation_id, request_hash, status, recovery_json, created_at)
        VALUES (?, ?, ?, 'preparing', ?, ?)`)
        .run(requestId, operationId, requestHash, JSON.stringify(state), now);
    }
    return { kind: 'claimed', row: rowFor(db, requestId) };
  });
}

/**
 * Atomic `.part` pre-allocation, `recovery_json` v2 checkpoints, and non-hardlink fallback publish.
 * @param {any} context
 * @param {any} plan
 * @param {any} state
 * @param {string} key
 * @param {string} leaseOwner
 */
async function stage(context, plan, state, key, leaseOwner) {
  const { root, rootKind, candidate, paper, attachments } = plan;
  const added = attachments.find((/** @type {any} */ item) => !paper.attachments.some((/** @type {any} */ old) => item.id === old.id));
  const settings = context.store.loadSettings();
  const db = context.store.getDatabase();
  const ops = fsOps(context);
  await fsp.mkdir(root, { recursive: true });
  const proposed = buildImportedAttachmentFileName({
    settings,
    paperId: paper.id,
    attachmentId: added.id,
    fileName: added.fileName,
    metadata: paper,
    storageDir: root,
  });
  const safeName = path.basename(proposed);
  const fileName = fs.existsSync(path.join(root, safeName)) ? added.id + '-' + path.basename(added.fileName) : safeName;
  const destName = path.basename(fileName);
  const tempName = '.pq-' + state.operationId + '.part';
  const destination = path.join(root, destName);
  const temp = path.join(root, tempName);
  for (const file of [temp, destination]) {
    requireChange(!context.pathPolicy || context.pathPolicy.isWriteAllowed(file), 'PATH_NOT_AUTHORIZED');
  }

  state.copy = {
    rootKind: rootKind || 'storage',
    tempName,
    destName,
    stagingIno: null,
    stagingDev: null,
    destIno: null,
    destDev: null,
    expectedSize: candidate.fileSize,
    contentHash: String(candidate.contentHash).toLowerCase(),
    fileKey: null,
    phase: 'allocating',
  };
  checkpoint(db, key, state, leaseOwner);
  await triggerFault(context, 'before-stage-create', { temp, destination, operationId: state.operationId });

  // Pre-allocate `.part` via exclusive `wx` before streaming bytes, capture `dev/ino` immediately.
  const tempHandle = await ops.open(temp, 'wx');
  let tempStat;
  try {
    tempStat = await tempHandle.stat({ bigint: true });
    state.copy.stagingIno = String(tempStat.ino);
    state.copy.stagingDev = String(tempStat.dev);
    state.copy.phase = 'copying';
    checkpoint(db, key, state, leaseOwner);

    let firedMidCopy = false;
    await streamCopyToHandle(candidate.real, tempHandle, {
      onChunk: async (writtenBytes) => {
        if (!firedMidCopy) {
          firedMidCopy = true;
          await triggerFault(context, 'mid-stage-copy', { temp, destination, writtenBytes, operationId: state.operationId });
        }
      },
    });
    await syncHandle(tempHandle);
    tempStat = await tempHandle.stat({ bigint: true });
  } finally {
    await tempHandle.close();
  }

  const copiedHash = String(await hashFile(temp)).toLowerCase();
  requireChange(Number(tempStat.size) === candidate.fileSize && copiedHash === state.copy.contentHash, 'COPY_MISMATCH');
  state.copy.fileKey = fileKey(tempStat);
  state.copy.stagingIno = String(tempStat.ino);
  state.copy.stagingDev = String(tempStat.dev);
  state.copy.phase = 'copied';
  checkpoint(db, key, state, leaseOwner);
  await triggerFault(context, 'after-stage-copy-before-publish', { temp, destination, operationId: state.operationId });

  // Publish exclusively: prefer atomic hardlink, fall back to exclusive-create copy on filesystems without hardlinks.
  try {
    await ops.link(temp, destination);
    state.copy.destIno = state.copy.stagingIno;
    state.copy.destDev = state.copy.stagingDev;
    state.copy.phase = 'published';
    checkpoint(db, key, state, leaseOwner);
    await ops.unlink(temp);
  } catch (linkError) {
    if (!NON_HARDLINK_CODES.has(linkError?.code)) throw linkError;
    const destHandle = await ops.open(destination, 'wx');
    let destStat;
    let createdDestDev = '';
    let createdDestIno = '';
    try {
      destStat = await destHandle.stat({ bigint: true });
      createdDestDev = String(destStat.dev);
      createdDestIno = String(destStat.ino);
      state.copy.destDev = createdDestDev;
      state.copy.destIno = createdDestIno;
      checkpoint(db, key, state, leaseOwner);
      await streamCopyToHandle(temp, destHandle);
      await syncHandle(destHandle);
      destStat = await destHandle.stat({ bigint: true });
    } catch (copyError) {
      await destHandle.close().catch(() => {});
      await unlinkIfMatchesIdentity(destination, createdDestDev, createdDestIno, ops.unlink);
      throw copyError;
    }
    await destHandle.close();
    const publishedHash = String(await hashFile(destination)).toLowerCase();
    if (Number(destStat.size) !== candidate.fileSize || publishedHash !== state.copy.contentHash) {
      await unlinkIfMatchesIdentity(destination, createdDestDev, createdDestIno, ops.unlink);
      requireChange(false, 'COPY_MISMATCH');
    }
    state.copy.fileKey = fileKey(destStat);
    state.copy.destDev = String(destStat.dev);
    state.copy.destIno = String(destStat.ino);
    state.copy.phase = 'published';
    checkpoint(db, key, state, leaseOwner);
    await ops.unlink(temp);
  }

  await triggerFault(context, 'after-publish-before-db-commit', { temp, destination, operationId: state.operationId });
  added.storedPath = destination;
  added.fileName = path.basename(destination);
  const relative = path.relative(settings.storageDir || root, destination);
  added.relativePath = relative.startsWith('..') || path.isAbsolute(relative) ? null : relative.split(path.sep).join('/');
}

/**
 * Unlink `filePath` ONLY if its current lstat `(dev, ino)` matches the newly created handle.
 * @param {string} filePath
 * @param {string} expectedDev
 * @param {string} expectedIno
 * @param {(p: string) => Promise<void>} unlinkFn
 */
async function unlinkIfMatchesIdentity(filePath, expectedDev, expectedIno, unlinkFn) {
  if (!expectedDev || !expectedIno) return;
  try {
    const st = await fsp.lstat(filePath, { bigint: true });
    if (st.isFile() && String(st.dev) === expectedDev && String(st.ino) === expectedIno) {
      await unlinkFn(filePath);
    }
  } catch {
    // Best-effort cleanup; recovery will reconcile if the file remains.
  }
}

/**
 * Resolve staging `temp` and `destination` paths from recovery_json v2 (or legacy v1).
 * @param {any} context
 * @param {any} copy
 */
function resolveCopyPaths(context, copy) {
  if (!copy) return { temp: null, destination: null };
  if (copy.tempName || copy.destName) {
    const settings = context.store.loadSettings();
    const root = resolveRootDir(context, settings, copy.rootKind || 'storage');
    return {
      temp: copy.tempName ? resolveSafeRelativePath(root, path.basename(copy.tempName)) : null,
      destination: copy.destName ? resolveSafeRelativePath(root, path.basename(copy.destName)) : null,
    };
  }
  return {
    temp: typeof copy.temp === 'string' ? copy.temp : null,
    destination: typeof copy.destination === 'string' ? copy.destination : null,
  };
}

/**
 * Resolve removal target and quarantine paths from recovery_json v2 (or legacy v1).
 * @param {any} context
 * @param {any} removal
 * @param {string} operationId
 */
function resolveRemovalTarget(context, removal, operationId) {
  if (!removal) return null;
  if (removal.relativePath && removal.rootKind) {
    const settings = context.store.loadSettings();
    const root = resolveRootDir(context, settings, removal.rootKind);
    const storedPath = resolveSafeRelativePath(root, removal.relativePath);
    if (!storedPath) return null;
    const quarantineName = path.basename(removal.quarantineName || ('.pq-' + operationId + '.removed'));
    const quarantine = path.join(path.dirname(storedPath), quarantineName);
    return {
      item: {
        id: removal.attachmentId,
        storedPath,
        ownership: removal.ownership ?? 'managed',
        contentHash: removal.contentHash,
      },
      info: { fileKey: removal.fileKey },
      quarantine,
    };
  }
  // Legacy v1 fallback
  if (removal.item?.storedPath) {
    return {
      item: removal.item,
      info: removal.info,
      quarantine: path.join(path.dirname(removal.item.storedPath), '.pq-' + operationId + '.removed'),
    };
  }
  return null;
}

/** @param {any} context @param {any} state */
async function undoCopy(context, state) {
  if (!state?.copy) return;
  const copy = state.copy;
  const ops = fsOps(context);
  const settings = context.store.loadSettings();
  const { temp, destination } = resolveCopyPaths(context, copy);

  if (temp && fs.existsSync(temp)) {
    requireChange(!context.pathPolicy || context.pathPolicy.isWriteAllowed(temp), 'PATH_NOT_AUTHORIZED');
    requireChange(await isRealManagedFilePath(temp, settings, context.appPaths), 'NOT_MANAGED');
    const stat = await fsp.lstat(temp, { bigint: true });
    if (stat.isFile() && !context.store.findAttachmentsByStoredPath(temp).length) {
      const matchesIdentity = Boolean(
        copy.stagingIno && copy.stagingDev
          && String(stat.ino) === String(copy.stagingIno)
          && String(stat.dev) === String(copy.stagingDev),
      );
      const matchesEmptyAlloc = copy.phase === 'allocating'
        && path.basename(temp) === '.pq-' + state.operationId + '.part'
        && stat.size === 0n
        && stat.nlink === 1n;
      const matchesLegacy = Boolean(
        !copy.stagingIno && copy.fileKey && fileKey(stat) === copy.fileKey
          && String(await hashFile(temp)).toLowerCase() === String(copy.contentHash || '').toLowerCase(),
      );
      if (matchesIdentity || matchesEmptyAlloc || matchesLegacy) {
        await ops.unlink(temp);
      }
    }
  }

  if (destination && fs.existsSync(destination)) {
    requireChange(!context.pathPolicy || context.pathPolicy.isWriteAllowed(destination), 'PATH_NOT_AUTHORIZED');
    requireChange(await isRealManagedFilePath(destination, settings, context.appPaths), 'NOT_MANAGED');
    const stat = await fsp.lstat(destination, { bigint: true });
    if (stat.isFile() && !context.store.findAttachmentsByStoredPath(destination).length) {
      const matchesDestIdentity = Boolean(
        copy.destIno && copy.destDev
          && String(stat.ino) === String(copy.destIno)
          && String(stat.dev) === String(copy.destDev),
      );
      const matchesKey = Boolean(copy.fileKey && fileKey(stat) === copy.fileKey);
      if (matchesDestIdentity || matchesKey) {
        const destInfo = {
          storedPath: destination,
          real: await fsp.realpath(destination),
          fileKey: fileKey(stat),
          dev: String(stat.dev),
          ino: String(stat.ino),
          links: Number(stat.nlink),
        };
        const isShared = await sharedFile(context, { id: '', storedPath: destination }, destInfo);
        if (!isShared) {
          const hashMatches = String(await hashFile(destination)).toLowerCase() === String(copy.contentHash || '').toLowerCase();
          const incompleteFallback = matchesDestIdentity && copy.phase !== 'published' && stat.nlink === 1n;
          if (hashMatches || incompleteFallback) {
            await ops.unlink(destination);
          }
        }
      }
    }
  }
}

/**
 * Invoke optional `context.dispatchRebuild` after SQLite commit succeeds (Contract 5).
 * Never returns `'rebuild-requested'` when absent/declined/failed; unpauses `source_paused`
 * only when the runner confirms `queued | running | succeeded`.
 * @param {any} context
 * @param {any} db
 * @param {any} receipt
 * @param {any} state
 * @param {string} requestId
 * @param {string | null} leaseOwner
 */
async function maybeDispatchRebuild(context, db, receipt, state, requestId, leaseOwner) {
  if (!receipt?.rebuild?.requested || state.rebuildDispatched) return;
  state.rebuildDispatched = true;
  if (typeof context.dispatchRebuild !== 'function') {
    receipt.rebuild = { requested: true, status: 'not-started', taskId: null, reason: 'REBUILD_RUNNER_UNAVAILABLE' };
    receipt.indexStatus = 'rebuild-not-started';
    checkpoint(db, requestId, state, leaseOwner);
    db.prepare('UPDATE pdf_change_operations SET result_json=? WHERE request_id=?')
      .run(JSON.stringify(receipt), requestId);
    return;
  }
  try {
    const dispatched = await context.dispatchRebuild({
      paperId: receipt.paperId,
      primaryAttachmentId: receipt.primaryAttachmentId,
      sourceRevision: receipt.sourceRevision,
      operationId: receipt.operationId,
    });
    const outcome = dispatched?.rebuild && typeof dispatched.rebuild === 'object'
      ? dispatched.rebuild
      : dispatched;
    const status = outcome?.status;
    if (status === 'queued' || status === 'running' || status === 'succeeded') {
      receipt.rebuild = {
        requested: true,
        status,
        taskId: outcome.taskId ?? null,
        reason: outcome.reason ?? null,
      };
      receipt.indexStatus = 'rebuild-' + status;
      db.prepare(`UPDATE paper_pdf_sources SET source_paused = 0
        WHERE paper_id = ? AND source_revision = ? AND primary_attachment_id = ?`)
        .run(receipt.paperId, receipt.sourceRevision, receipt.primaryAttachmentId);
    } else if (status === 'failed') {
      receipt.rebuild = {
        requested: true,
        status: 'failed',
        taskId: outcome?.taskId ?? null,
        reason: outcome?.reason ?? 'REBUILD_FAILED',
      };
      receipt.indexStatus = 'rebuild-failed';
    } else {
      receipt.rebuild = {
        requested: true,
        status: 'not-started',
        taskId: null,
        reason: outcome?.reason ?? 'REBUILD_RUNNER_UNAVAILABLE',
      };
      receipt.indexStatus = 'rebuild-not-started';
    }
  } catch (error) {
    receipt.rebuild = {
      requested: true,
      status: 'failed',
      taskId: null,
      reason: error?.code || (error instanceof Error ? error.message : 'REBUILD_FAILED'),
    };
    receipt.indexStatus = 'rebuild-failed';
  }
  checkpoint(db, requestId, state, leaseOwner);
  db.prepare('UPDATE pdf_change_operations SET result_json=? WHERE request_id=?')
    .run(JSON.stringify(receipt), requestId);
}

/** @param {any} receipt @param {string} attachmentId */
function markAttachmentDeleted(receipt, attachmentId) {
  receipt.deletedFile = true;
  if (Array.isArray(receipt.affectedAttachments)) {
    for (const entry of receipt.affectedAttachments) {
      if (entry && entry.attachmentId === attachmentId) {
        entry.disposition = 'deleted';
      }
    }
  }
}

/**
 * Complete post-commit file quarantine/deletion and optional rebuild dispatch.
 * @param {any} context
 * @param {any} row
 * @param {string | null} [leaseOwner]
 */
async function finish(context, row, leaseOwner = null) {
  const db = context.store.getDatabase();
  const ops = fsOps(context);
  const receipt = JSON.parse(sanitizeOperationResultJson(row.result_json) || '{}');
  if (!Array.isArray(receipt.warnings)) receipt.warnings = [];
  const state = JSON.parse(row.recovery_json || '{}');
  const resolvedRemoval = resolveRemovalTarget(context, state.removal, row.operation_id);

  await maybeDispatchRebuild(context, db, receipt, state, row.request_id, leaseOwner);

  if (resolvedRemoval) {
    const { item, info, quarantine } = resolvedRemoval;
    const isQuarantined = () => Boolean(state.removal?.quarantined || state.quarantined);
    const setQuarantined = (mode) => {
      if (state.removal) {
        state.removal.quarantined = true;
        if (mode) state.removal.quarantineMode = mode;
      }
      state.quarantined = true;
    };
    try {
      requireChange(!context.store.findAttachmentsByStoredPath(item.storedPath).length, 'SHARED_FILE_CANNOT_BE_DELETED');
      if (isQuarantined() && !fs.existsSync(quarantine) && !fs.existsSync(item.storedPath)) {
        markAttachmentDeleted(receipt, item.id);
        state.removal = null;
        checkpoint(db, row.request_id, state, leaseOwner);
        db.prepare('UPDATE pdf_change_operations SET result_json=? WHERE request_id=?')
          .run(JSON.stringify(receipt), row.request_id);
        return finish(context, rowFor(db, row.request_id), leaseOwner);
      }
      if (!isQuarantined() && fs.existsSync(quarantine)) {
        const pending = await fsp.lstat(quarantine, { bigint: true });
        requireChange(fileKey(pending) === info.fileKey && pending.isFile(), 'FILE_CHANGED');
        setQuarantined(fs.existsSync(item.storedPath) ? 'link' : 'rename');
        checkpoint(db, row.request_id, state, leaseOwner);
      }
      if (!isQuarantined()) {
        const current = await inspectFile(item.storedPath, context.pathPolicy, false);
        requireChange(current.fileKey === info.fileKey, 'FILE_CHANGED');
        await verifyRemoval(context, { ...item, id: '' }, current);
        requireChange(!context.pathPolicy || context.pathPolicy.isWriteAllowed(quarantine), 'PATH_NOT_AUTHORIZED');
        try {
          await ops.link(item.storedPath, quarantine);
          setQuarantined('link');
        } catch (linkError) {
          if (!NON_HARDLINK_CODES.has(linkError?.code)) throw linkError;
          // Non-hardlink quarantine fallback: verify lstat, fileKey, nlink===1, unshared, and committed DB state.
          const latestRow = rowFor(db, row.request_id);
          requireChange(latestRow?.status === 'committed', 'PDF_OPERATION_CONFLICT');
          const lstatBeforeRename = await fsp.lstat(item.storedPath, { bigint: true });
          requireChange(
            !lstatBeforeRename.isSymbolicLink()
              && lstatBeforeRename.isFile()
              && lstatBeforeRename.nlink === 1n
              && fileKey(lstatBeforeRename) === info.fileKey,
            'FILE_CHANGED',
          );
          requireChange(!await sharedFile(context, { id: '', storedPath: item.storedPath }, current), 'SHARED_FILE_CANNOT_BE_DELETED');
          await ops.rename(item.storedPath, quarantine);
          setQuarantined('rename');
        }
        checkpoint(db, row.request_id, state, leaseOwner);
      }

      await triggerFault(context, 'after-quarantine-before-unlink', {
        storedPath: item.storedPath,
        quarantine,
        operationId: row.operation_id,
      });

      const retryDelaysMs = Array.isArray(context?._fsRetryDelaysMs)
        ? context._fsRetryDelaysMs
        : DEFAULT_FS_RETRY_DELAYS_MS;

      const verifyQuarantineTarget = async () => {
        const isolated = await fsp.lstat(quarantine, { bigint: true });
        requireChange(
          isolated.isFile()
            && fileKey(isolated) === info.fileKey
            && await isRealManagedFilePath(quarantine, context.store.loadSettings(), context.appPaths)
            && (!context.pathPolicy || context.pathPolicy.isWriteAllowed(quarantine)),
          'FILE_CHANGED',
        );
        requireChange(!context.store.findAttachmentsByStoredPath(quarantine).length, 'SHARED_FILE_CANNOT_BE_DELETED');
      };

      const verifyStoredPathBeforeUnlink = async () => {
        const current = await inspectFile(item.storedPath, context.pathPolicy, false);
        requireChange(current.fileKey === info.fileKey && current.links === 2, 'FILE_CHANGED');
        await verifyRemoval(context, { ...item, id: '' }, { ...current, links: 1 });
        requireChange(!context.store.findAttachmentsByStoredPath(item.storedPath).length, 'SHARED_FILE_CANNOT_BE_DELETED');
      };

      await verifyQuarantineTarget();
      if (fs.existsSync(item.storedPath)) {
        await verifyStoredPathBeforeUnlink();
        await withFsLockRetry(
          async () => {
            if (!fs.existsSync(item.storedPath)) return;
            await ops.unlink(item.storedPath);
          },
          {
            delaysMs: retryDelaysMs,
            onBeforeRetry: async () => {
              if (!fs.existsSync(item.storedPath)) return;
              await verifyStoredPathBeforeUnlink();
            },
          },
        );
      }
      await verifyQuarantineTarget();
      await withFsLockRetry(
        async () => {
          if (!fs.existsSync(quarantine)) return;
          await ops.unlink(quarantine);
        },
        {
          delaysMs: retryDelaysMs,
          onBeforeRetry: async () => {
            if (!fs.existsSync(quarantine)) return;
            await verifyQuarantineTarget();
          },
        },
      );
      markAttachmentDeleted(receipt, item.id);
      state.removal = null;
    } catch (error) {
      releaseLease(db, row.request_id);
      const code = errorCode(error);
      if (RETRYABLE_FS_LOCK_CODES.has(error?.code)) {
        scheduleDeferredCleanupRetry(context, row.request_id);
      }
      const nextWarnings = Array.from(new Set([...receipt.warnings, 'CLEANUP_PENDING', code]));
      return hydrateReceipt(context, { ...receipt, warnings: nextWarnings });
    }
  }

  if (hasLeaseColumns(db)) {
    db.prepare(`UPDATE pdf_change_operations
      SET status='completed', result_json=?, recovery_json='{}', lease_owner=NULL, lease_expires_at=NULL
      WHERE request_id=?`)
      .run(JSON.stringify(receipt), row.request_id);
  } else {
    db.prepare("UPDATE pdf_change_operations SET status='completed', result_json=?, recovery_json='{}' WHERE request_id=?")
      .run(JSON.stringify(receipt), row.request_id);
  }
  return hydrateReceipt(context, receipt);
}

/** @param {any} state @param {any} appPaths */
function belongsToCurrentLibrary(state, appPaths) {
  if (!state || typeof state !== 'object') return false;
  const currentId = libraryIdFor(appPaths);
  if (state.schemaVersion === 2 || typeof state.libraryId === 'string') {
    return Boolean(currentId && state.libraryId === currentId);
  }
  if (typeof state.library === 'string' && appPaths?.libraryDatabasePath) {
    return state.library === comparablePath(appPaths.libraryDatabasePath);
  }
  return false;
}

/**
 * Reconcile interrupted operations on startup.
 * Enforces pending backup restore priority: skips reconciliation while a backup restore is pending.
 * @param {any} context
 */
async function recoverAttachmentChanges(context) {
  if (hasPendingBackupRestore(context.appPaths)) {
    if (typeof context.applyPendingBackupRestore === 'function') {
      await context.applyPendingBackupRestore(context.appPaths);
    }
    if (hasPendingBackupRestore(context.appPaths)) {
      return { skipped: true, reason: 'BACKUP_RESTORE_PENDING' };
    }
  }
  const db = context.store.getDatabase();
  const rows = db.prepare("SELECT * FROM pdf_change_operations WHERE status IN ('preparing','committed')").all();
  const now = Date.now();
  for (const row of rows) {
    try {
      const state = JSON.parse(row.recovery_json || '{}');
      if (!belongsToCurrentLibrary(state, context.appPaths)) continue;
      if (row.status === 'committed') {
        if (isLeaseActive(row, state, now)) continue;
        const recoveryLease = `${process.pid}:recover-${row.operation_id}`;
        if (hasLeaseColumns(db)) {
          db.prepare("UPDATE pdf_change_operations SET lease_owner=?, lease_expires_at=? WHERE request_id=? AND status='committed'")
            .run(recoveryLease, Date.now() + LEASE_TTL_MS, row.request_id);
        }
        await finish(context, rowFor(db, row.request_id), recoveryLease);
        continue;
      }
      if (isLeaseActive(row, state, now)) continue;
      await undoCopy(context, state);
      db.prepare("DELETE FROM pdf_change_operations WHERE request_id=? AND status='preparing'").run(row.request_id);
    } catch {
      /* Keep the journal for the next startup when storage becomes available. */
    }
  }
  invalidateAttachmentAvailability();
  return { skipped: false };
}

/** @param {any} context @param {any} input */
async function commitLocked(context, input) {
  requireChange(!hasPendingBackupRestore(context.appPaths), 'BACKUP_RESTORE_PENDING');
  const { requestId, previewVersion, expectedUpdatedAt, ...request } = input;
  requireChange(typeof requestId === 'string' && requestId.trim() && requestId.length <= 200, 'INVALID_REQUEST_ID');
  const db = context.store.getDatabase();
  const requestHash = fingerprint(input);

  // Fast-path replay/conflict check before async validation (preserves replay after preview expiry).
  const existing = rowFor(db, requestId);
  if (existing) {
    requireChange(existing.request_hash === requestHash, 'REQUEST_ID_CONFLICT');
    if (existing.status === 'completed') {
      return hydrateReceipt(context, JSON.parse(existing.result_json));
    }
    if (existing.status === 'committed') {
      let existingState = null;
      try { existingState = JSON.parse(String(existing.recovery_json || '{}')); } catch {}
      requireChange(!isLeaseActive(existing, existingState, Date.now()), 'OPERATION_IN_PROGRESS');
      const leaseOwner = `${process.pid}:replay-${existing.operation_id}`;
      if (hasLeaseColumns(db)) {
        db.prepare("UPDATE pdf_change_operations SET lease_owner=?, lease_expires_at=? WHERE request_id=? AND status='committed'")
          .run(leaseOwner, Date.now() + LEASE_TTL_MS, requestId);
      }
      return finish(context, rowFor(db, requestId), leaseOwner);
    }
    requireChange(false, 'OPERATION_IN_PROGRESS');
  }

  const timestamp = Number(String(previewVersion).split('.')[0]);
  async function validate() {
    requireChange(Number.isSafeInteger(timestamp) && timestamp <= Date.now() && Date.now() - timestamp < 600000, 'PREVIEW_EXPIRED');
    const plan = await planChange(context, request, timestamp);
    requireChange(expectedUpdatedAt === plan.paper.updatedAt, 'PAPER_CONFLICT');
    requireChange(plan.preview.previewVersion === previewVersion, 'PREVIEW_CONFLICT');
    requireChange(!plan.preview.blockedReasons.length, plan.preview.blockedReasons[0]);
    return plan;
  }

  const plan = await validate();
  const operationId = crypto.randomUUID();
  const leaseOwner = `${process.pid}:${operationId}`;
  const settings = context.store.loadSettings();

  let removalState = null;
  if (plan.removal) {
    const loc = encodeManagedLocation(plan.removal.item.storedPath, settings, context.appPaths);
    requireChange(Boolean(loc), 'NOT_MANAGED');
    removalState = {
      attachmentId: plan.removal.item.id,
      ownership: normalizeOwnership(plan.removal.item.ownership) ?? 'managed',
      rootKind: loc.rootKind,
      relativePath: loc.relativePath,
      quarantineName: '.pq-' + operationId + '.removed',
      fileKey: plan.removal.info.fileKey,
      contentHash: validHash(plan.removal.item) || plan.removal.info.contentHash,
      quarantined: false,
    };
  }

  const state = {
    schemaVersion: 2,
    operationId,
    paperId: plan.paper.id,
    libraryId: libraryIdFor(context.appPaths),
    pid: process.pid,
    startedAt: Date.now(),
    copy: null,
    removal: removalState,
    rebuildDispatched: false,
  };

  // Atomic SQLite `BEGIN IMMEDIATE` claim eliminates check-then-insert TOCTOU (P0-7).
  const claim = claimOperation(db, {
    requestId,
    operationId,
    requestHash,
    paperId: plan.paper.id,
    state,
    leaseOwner,
  });
  if (claim.kind === 'completed') {
    return hydrateReceipt(context, JSON.parse(claim.row.result_json));
  }
  if (claim.kind === 'committed') {
    return finish(context, claim.row, leaseOwner);
  }

  try {
    if (plan.root) await stage(context, plan, state, requestId, leaseOwner);
    await validate();
    if (state.copy) {
      const { destination } = resolveCopyPaths(context, state.copy);
      const landed = await inspectFile(destination, context.pathPolicy, false);
      requireChange(landed.fileKey === state.copy.fileKey && landed.contentHash === state.copy.contentHash, 'FILE_CHANGED');
    }
    const { after, before, warnings, affectedLocators } = plan.preview;
    const receipt = buildSanitizedReceipt({
      operationId,
      paper: plan.paper,
      action: request.action,
      before,
      after,
      attachments: plan.attachments,
      attachmentId: request.attachmentId,
      removalAttachmentId: plan.removal?.item?.id ?? null,
      deletedFile: false,
      warnings,
      affectedLocators,
      rebuildRequested: request.rebuild === true,
    });
    context.store.commitPdfAttachments({
      paperId: plan.paper.id,
      expectedUpdatedAt,
      attachments: plan.attachments,
      operationId,
      requestId,
      requestHash,
      inspectedFiles: plan.preview.affectedFiles,
      rebuild: request.rebuild,
      resultJson: JSON.stringify(receipt),
    });
    await triggerFault(context, 'after-db-commit-before-finish', { operationId, requestId });
  } catch (error) {
    const latest = rowFor(db, requestId);
    if (latest?.status === 'preparing') {
      state.pid = 0;
      checkpoint(db, requestId, state, null);
      await undoCopy(context, state);
      db.prepare("DELETE FROM pdf_change_operations WHERE request_id=? AND status='preparing'").run(requestId);
    } else if (latest?.status === 'committed') {
      releaseLease(db, requestId);
    }
    throw error;
  }

  invalidateAttachmentAvailability();
  return finish(context, rowFor(db, requestId), leaseOwner);
}

/** @param {any} context @param {any} input */
async function commitAttachmentChange(context, input) {
  requireChange(!hasPendingBackupRestore(context.appPaths), 'BACKUP_RESTORE_PENDING');
  if (context.pdfRecovery) await context.pdfRecovery;
  else await recoverAttachmentChanges(context);
  requireChange(!hasPendingBackupRestore(context.appPaths), 'BACKUP_RESTORE_PENDING');
  const locked = () => withPdfAssetRenameLock(context.store, context.appPaths, () => commitLocked(context, input));
  return context.withPaperRagLock ? context.withPaperRagLock(input.paperId, locked) : locked();
}

/** @param {any} context @param {any} request */
async function relocateLegacy(context, request) {
  const { store } = context;
  requireChange(isPdf(request.newPath), 'Only PDF attachments can be relocated');
  requireChange(!context.pathPolicy || context.pathPolicy.isReadAllowed(request.newPath), 'Relocating to this path is not allowed');
  const paperId = store.getPaperIdByAttachment(request.attachmentId);
  requireChange(paperId && (!request.paperId || paperId === request.paperId), 'ATTACHMENT_NOT_FOUND');
  const change = { paperId, action: 'relocate', attachmentId: request.attachmentId, newPath: request.newPath };
  const preview = await previewAttachmentChange(context, change);
  requireChange(!preview.blockedReasons.length, preview.blockedReasons[0]);
  const result = await commitAttachmentChange(context, {
    ...change,
    previewVersion: preview.previewVersion,
    requestId: id('relocate'),
    expectedUpdatedAt: preview.expectedUpdatedAt,
  });
  return result.attachments.find((/** @type {any} */ item) => item.id === request.attachmentId);
}

module.exports = {
  previewAttachmentChange,
  commitAttachmentChange,
  resolvePrimaryPdfState,
  recoverAttachmentChanges,
  relocateLegacy,
  hasPendingBackupRestore,
  libraryIdFor,
};
