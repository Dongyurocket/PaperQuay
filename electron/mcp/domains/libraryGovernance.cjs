'use strict';

/**
 * Batch D3 + D4 Library Governance MCP + Operation Catalog domain:
 * - `find_duplicate_papers` (RO)
 * - `merge_duplicate_papers` (W · Class C · destructive)
 * - `extract_paper_references` (W · Class A)
 * - `list_missing_cited_papers` (RO)
 * - `list_saved_views` (RO)
 * - `manage_saved_views` (W · Class B)
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { canonicalPaperId } = require('../../../src/shared/paperIdentity.cjs');
const { createOperationError, createProgressEvent, defineOperation } = require('../../core/operationCatalog.cjs');
const {
  acquireJobLease,
  createProcessOwnerId,
  ensureCrossProcessLeaseSchema,
  releaseJobLease,
} = require('../../shared/crossProcessLease.cjs');
const { sanitizeErrorForExternal } = require('../../shared/mcpSecretGuard.cjs');
const { isWithinRoot, safeRealpathSync } = require('../../shared/pathUtils.cjs');
const { normalizeDoi, normalizeTitleForDuplicate } = require('../../shared/libraryDomain.cjs');
const { createLibraryMergeAndMissingRefs } = require('../../backend/libraryMergeAndMissingRefs.cjs');
const { createMineruReferenceExtractor } = require('../../backend/mineruReferenceExtractor.cjs');
const { fetchCrossrefReferences } = require('../../backend/libraryMetadata.cjs');
const { createNoteStore } = require('../../backend/noteStore.cjs');
const { createPathPolicy } = require('../../backend/pathPolicy.cjs');
const { isManagedPath } = require('../../backend/pdfAssetGovernance.cjs');
const pdfAttachmentStore = require('../../backend/pdfAttachmentStore.cjs');
const { createRagStore } = require('../../backend/ragStore.cjs');
const { id: generateId, now } = require('../../backend/utils.cjs');
const {
  assertRecordVersion,
  boundedInt,
  cleanString,
  getTableColumns,
  isVersionRequiredWrite,
  readExpectedVersions,
} = require('./shared.cjs');

const ALLOW_WHILE_APP_RUNNING_SCHEMA = {
  type: 'boolean',
  default: false,
  description:
    'Allow a checked parallel write while the PaperQuay desktop app is running (default false). Optional when autonomous parallel write mode is enabled.',
};

const VALID_EXTRACT_SOURCES = new Set(['auto', 'mineru', 'crossref']);
const VALID_SAVED_VIEW_ACTIONS = new Set(['create', 'update', 'delete']);

/**
 * Safely read non-secret `mineruCacheDir` & `autoLoadSiblingJson` from config JSON.
 * @param {any} service
 */
function readSafeMineruSettings(service) {
  let mineruCacheDir = typeof service?.resolveMineruCacheDir === 'function'
    ? cleanString(service.resolveMineruCacheDir())
    : '';
  let autoLoadSiblingJson = true;
  try {
    const configPath = cleanString(service?.appPaths?.configPath);
    if (configPath && fs.existsSync(configPath)) {
      const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      const settings = raw?.settings ?? {};
      if (!mineruCacheDir && typeof settings.mineruCacheDir === 'string' && settings.mineruCacheDir.trim()) {
        mineruCacheDir = settings.mineruCacheDir.trim();
      }
      if (typeof settings.autoLoadSiblingJson === 'boolean') {
        autoLoadSiblingJson = settings.autoLoadSiblingJson;
      }
    }
  } catch {}
  if (!mineruCacheDir && cleanString(service?.appPaths?.dataDir)) {
    mineruCacheDir = path.join(path.resolve(service.appPaths.dataDir), '.mineru-cache');
  }
  return { mineruCacheDir, autoLoadSiblingJson };
}

/**
 * Compute deterministic SHA-256 planHash for a duplicate-merge plan over live
 * revisions, sourceRevision, primaryAttachmentId, and attachment fingerprints.
 * @param {Record<string, any>} targetPaper
 * @param {Array<Record<string, any>>} sourcePapers
 */
function computeMergePlanHash(targetPaper, sourcePapers) {
  /** @param {Record<string, any>} paper */
  const summarize = (paper) => ({
    id: paper.id,
    updatedAt: Number(paper.updatedAt) || 0,
    sourceRevision: Number(paper.sourceRevision) || 0,
    primaryAttachmentId: paper.primaryAttachmentId ?? null,
    attachments: (Array.isArray(paper.attachments) ? paper.attachments : [])
      .map((/** @type {any} */ att) => ({
        id: att.id,
        kind: att.kind || 'pdf',
        contentHash: cleanString(att.contentHash).toLowerCase(),
        missing: Boolean(att.missing),
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  });

  const payload = {
    v: 1,
    target: summarize(targetPaper),
    sources: [...sourcePapers].sort((a, b) => a.id.localeCompare(b.id)).map(summarize),
  };
  return crypto.createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
}

/**
 * Verify file ownership, symlink, hardlink, and fingerprint status of original PDF attachments
 * before merge / consolidation.
 *
 * @param {Array<Record<string, any>>} papers
 * @param {Record<string, any>} settings
 * @param {Record<string, any>} appPaths
 */
function verifyMergeAttachmentFiles(papers, settings, appPaths) {
  const storageDir = cleanString(settings?.storageDir) || path.join(appPaths.dataDir, 'paperquay-data');
  let canonicalStorageDir = '';
  try {
    canonicalStorageDir = safeRealpathSync(storageDir);
  } catch {
    canonicalStorageDir = path.resolve(storageDir);
  }

  /** @type {Array<Record<string, any>>} */
  const verified = [];
  /** @type {Array<Record<string, any>>} */
  const skippedUnsafe = [];

  for (const paper of papers) {
    for (const att of Array.isArray(paper.attachments) ? paper.attachments : []) {
      if (att.kind && att.kind !== 'pdf') continue;
      const storedPath = cleanString(att.storedPath);
      if (!storedPath) continue;

      const managed = isManagedPath(storedPath, settings, appPaths);
      let lstat = null;
      try {
        lstat = fs.lstatSync(storedPath);
      } catch {
        verified.push({
          paperId: paper.id,
          attachmentId: att.id,
          managed,
          exists: false,
          safeForConsolidation: false,
          reason: 'FILE_MISSING',
        });
        continue;
      }

      if (lstat.isSymbolicLink()) {
        skippedUnsafe.push({
          paperId: paper.id,
          attachmentId: att.id,
          storedPath,
          reason: 'SYMLINK_REJECTED',
        });
        continue;
      }
      if (!lstat.isFile()) {
        skippedUnsafe.push({
          paperId: paper.id,
          attachmentId: att.id,
          storedPath,
          reason: 'NOT_A_REGULAR_FILE',
        });
        continue;
      }
      if (lstat.nlink > 1) {
        skippedUnsafe.push({
          paperId: paper.id,
          attachmentId: att.id,
          storedPath,
          reason: 'HARDLINK_REJECTED',
        });
        continue;
      }

      let realPath = '';
      try {
        realPath = safeRealpathSync(storedPath);
      } catch {
        skippedUnsafe.push({
          paperId: paper.id,
          attachmentId: att.id,
          storedPath,
          reason: 'REALPATH_FAILED',
        });
        continue;
      }

      const withinManaged = managed && Boolean(canonicalStorageDir) && isWithinRoot(realPath, canonicalStorageDir);
      verified.push({
        paperId: paper.id,
        attachmentId: att.id,
        managed: withinManaged,
        exists: true,
        size: lstat.size,
        contentHash: cleanString(att.contentHash).toLowerCase() || null,
        safeForConsolidation: withinManaged,
        reason: withinManaged ? null : 'EXTERNAL_REFERENCE',
      });
    }
  }

  return { verified, skippedUnsafe };
}

/**
 * Ensure `notes.sqlite` has schema initialized before `ATTACH DATABASE` during merge.
 * @param {any} appPaths
 */
function ensureNotesDatabaseForMerge(appPaths) {
  const notesPath = cleanString(appPaths?.notesDatabasePath);
  if (!notesPath) return;
  if (fs.existsSync(notesPath)) return;
  const noteStore = createNoteStore(appPaths);
  try {
    // Constructor initializes `notes` and `note_paper_links` tables.
  } finally {
    noteStore.close();
  }
}

/**
 * Acquire cross-process leases for a sorted list of paper IDs; rolls back all on contention.
 * @param {any} libDb
 * @param {string[]} paperIds
 * @param {string} jobKind
 * @param {string} ownerId
 * @returns {Array<{ leaseKey: string; fencingToken: number }>}
 */
function acquireSortedPaperLeases(libDb, paperIds, jobKind, ownerId) {
  const sorted = [...new Set(paperIds.map(canonicalPaperId).filter(Boolean))].sort();
  /** @type {Array<{ leaseKey: string; fencingToken: number }>} */
  const acquired = [];
  for (const paperId of sorted) {
    const leaseKey = `rag:index:${paperId}`;
    const result = acquireJobLease(libDb, {
      leaseKey,
      jobKind,
      ownerId,
      ttlMs: 120_000,
      metadata: { paperId },
    });
    if (!result.acquired) {
      for (const held of acquired.reverse()) {
        try {
          releaseJobLease(libDb, { leaseKey: held.leaseKey, ownerId, fencingToken: held.fencingToken });
        } catch {}
      }
      throw createOperationError(
        'LEASE_HELD',
        `Paper ${paperId} currently has an active background job lease.`,
        { paperId, leaseKey, holder: result.holder },
      );
    }
    acquired.push({ leaseKey, fencingToken: result.fencingToken });
  }
  return acquired;
}

/**
 * Release all leases acquired by `acquireSortedPaperLeases`.
 * @param {any} libDb
 * @param {Array<{ leaseKey: string; fencingToken: number }>} leases
 * @param {string} ownerId
 */
function releasePaperLeases(libDb, leases, ownerId) {
  for (const held of [...leases].reverse()) {
    try {
      releaseJobLease(libDb, { leaseKey: held.leaseKey, ownerId, fencingToken: held.fencingToken });
    } catch {}
  }
}

/**
 * Tool 1 (RO): `find_duplicate_papers`
 * Detect duplicate paper clusters by SHA-256, DOI, or title similarity (read-only).
 *
 * @param {any} service
 * @param {{ titleThreshold?: number; limit?: number; offset?: number }} [options]
 */
function findDuplicatePapers(service, options = {}) {
  const rawThreshold = options.titleThreshold === undefined ? 0.9 : Number(options.titleThreshold);
  if (!Number.isFinite(rawThreshold) || rawThreshold < 0.5 || rawThreshold > 1.0) {
    throw createOperationError(
      'INVALID_ARGUMENT',
      `titleThreshold must be a number between 0.5 and 1.0 (got: ${options.titleThreshold})`,
    );
  }
  const limit = boundedInt(options.limit, 50, 1, 500);
  const offset = boundedInt(options.offset, 0, 0, 1_000_000);

  const db = service.getLibraryDb();
  if (!db) {
    return {
      available: false,
      titleThreshold: rawThreshold,
      clusters: [],
      total: 0,
      matchedTotal: 0,
      offset,
      limit,
      hasMore: false,
      nextOffset: null,
    };
  }

  try {
    const roStore = { getDatabase: () => db };
    const helper = createLibraryMergeAndMissingRefs({
      store: roStore,
      appPaths: service.appPaths,
      graphSnapshotCache: { invalidate() {} },
      withPaperRagLock: (/** @type {string} */ _id, /** @type {Function} */ fn) => fn(),
    });

    const rawClusters = helper.findDuplicatePapers({ titleThreshold: rawThreshold });
    const paperRows = db.prepare(`
      SELECT p.id, p.title, p.year, p.doi, p.updated_at AS updatedAt,
             (SELECT COUNT(*) FROM attachments a WHERE a.paper_id = p.id) AS attachmentCount,
             (SELECT COUNT(*) FROM attachments a WHERE a.paper_id = p.id AND (a.kind = 'pdf' OR a.kind IS NULL OR trim(a.kind) = '')) AS originalPdfCount
      FROM papers p
    `).all();
    const paperById = new Map(paperRows.map((/** @type {any} */ row) => [row.id, row]));

    const enriched = rawClusters.map((/** @type {any} */ cluster) => ({
      id: cluster.id,
      reason: cluster.reason,
      confidence: Number(cluster.confidence),
      paperIds: cluster.paperIds,
      suggestedPrimaryId: cluster.suggestedPrimaryId,
      papers: cluster.paperIds.map((/** @type {string} */ pid) => {
        const meta = paperById.get(pid);
        return meta
          ? {
              paperId: meta.id,
              title: meta.title || '',
              year: meta.year || null,
              doi: meta.doi || null,
              updatedAt: Number(meta.updatedAt) || 0,
              attachmentCount: Number(meta.attachmentCount) || 0,
              originalPdfCount: Number(meta.originalPdfCount) || 0,
            }
          : { paperId: pid };
      }),
    }));

    const page = enriched.slice(offset, offset + limit);
    const hasMore = offset + page.length < enriched.length;
    return {
      available: true,
      titleThreshold: rawThreshold,
      clusters: page,
      total: page.length,
      matchedTotal: enriched.length,
      offset,
      limit,
      hasMore,
      nextOffset: hasMore ? offset + page.length : null,
    };
  } finally {
    db.close();
  }
}

/**
 * Tool 2 (W · Class C · destructive): `merge_duplicate_papers`
 * Merge duplicate papers into `targetPaperId` under cross-process paper leases,
 * re-verifying revisions, attachment fingerprints, file ownership, and single-primary-PDF invariant.
 *
 * @param {any} service
 * @param {Record<string, any>} [options]
 * @param {{ signal?: AbortSignal; onProgress?: Function; transport?: string }} [ctx]
 */
async function mergeDuplicatePapers(service, options = {}, ctx = {}) {
  const signal = ctx?.signal;
  /** @param {Record<string, unknown>} payload */
  const emitProgress = (payload) => {
    if (typeof ctx?.onProgress !== 'function') return;
    try {
      ctx.onProgress(createProgressEvent('progress', payload));
    } catch {}
  };
  if (signal?.aborted) {
    throw createOperationError('ABORTED', 'Duplicate paper merge was aborted', { exitCode: 130 });
  }

  const targetPaperId = canonicalPaperId(options.targetPaperId);
  if (!targetPaperId) {
    throw createOperationError('INVALID_ARGUMENT', 'targetPaperId is required');
  }
  const rawSources = Array.isArray(options.sourcePaperIds) ? options.sourcePaperIds : [];
  const sourcePaperIds = [...new Set(rawSources.map(canonicalPaperId).filter(Boolean))];
  if (sourcePaperIds.length === 0) {
    throw createOperationError('INVALID_ARGUMENT', 'sourcePaperIds must be a non-empty array');
  }
  if (sourcePaperIds.includes(targetPaperId)) {
    throw createOperationError('INVALID_ARGUMENT', 'targetPaperId cannot appear in sourcePaperIds');
  }

  const dryRun = options.dryRun === true;
  const deleteMergedFiles = options.deleteMergedFiles === true;
  const requestedPlanHash = cleanString(options.planHash);
  const allPaperIds = [targetPaperId, ...sourcePaperIds];

  if (!dryRun && !service.writeGuard && typeof service.assertWritable === 'function') {
    service.assertWritable(options.allowWhileAppRunning === true, { writeClass: 'C' });
  }

  const guard = service.writeGuard;
  const requireVersion = !dryRun && isVersionRequiredWrite(guard);
  const expectedMap = options.expectedUpdatedAt !== undefined && options.expectedUpdatedAt !== null
    ? readExpectedVersions(options.expectedUpdatedAt, allPaperIds)
    : null;

  const store = service.getLibraryStore();
  const libDb = store.getDatabase();
  ensureCrossProcessLeaseSchema(libDb);

  const ownerId = createProcessOwnerId();
  const leases = dryRun
    ? []
    : acquireSortedPaperLeases(libDb, allPaperIds, 'library-merge', ownerId);

  try {
    // Re-load all papers fresh inside the lock.
    const targetPaper = store.getPaper(targetPaperId);
    if (!targetPaper) {
      throw createOperationError('PAPER_NOT_FOUND', `Target paper does not exist: ${targetPaperId}`, { paperId: targetPaperId });
    }
    /** @type {Array<Record<string, any>>} */
    const sourcePapers = [];
    for (const sid of sourcePaperIds) {
      const sp = store.getPaper(sid);
      if (!sp) {
        throw createOperationError('PAPER_NOT_FOUND', `Source paper does not exist: ${sid}`, { paperId: sid });
      }
      sourcePapers.push(sp);
    }

    // Re-verify optimistic versions inside the lock.
    for (const paper of [targetPaper, ...sourcePapers]) {
      const expected = expectedMap?.get(paper.id);
      if (expected !== undefined || requireVersion) {
        assertRecordVersion('paper', paper.id, expected, paper.updatedAt, requireVersion);
      }
      pdfAttachmentStore.assertNotAmbiguous(libDb, paper.id, paper);
    }

    const livePlanHash = computeMergePlanHash(targetPaper, sourcePapers);
    if (requestedPlanHash && requestedPlanHash !== livePlanHash) {
      throw createOperationError(
        'MERGE_PLAN_STALE',
        'Provided planHash no longer matches the live paper revisions or attachment fingerprints.',
        { expectedPlanHash: requestedPlanHash, currentPlanHash: livePlanHash },
      );
    }

    const settings = typeof store.loadSettings === 'function' ? store.loadSettings() : {};
    const fileVerification = verifyMergeAttachmentFiles([targetPaper, ...sourcePapers], settings, service.appPaths);

    const targetOriginals = (targetPaper.attachments ?? []).filter((/** @type {any} */ a) => !a.kind || a.kind === 'pdf');
    const sourceOriginalCount = sourcePapers.reduce(
      (sum, sp) => sum + (sp.attachments ?? []).filter((/** @type {any} */ a) => !a.kind || a.kind === 'pdf').length,
      0,
    );
    const willDemoteOriginalPdfCount = targetOriginals.length > 0
      ? sourceOriginalCount
      : Math.max(0, sourceOriginalCount - 1);

    if (dryRun) {
      emitProgress({
        completed: 1,
        total: 1,
        currentId: targetPaperId,
        stage: 'dry-run',
        status: 'completed',
      });
      return {
        dryRun: true,
        planHash: livePlanHash,
        targetPaperId,
        sourcePaperIds,
        deleteMergedFiles,
        resultingOriginalPdfCount: targetOriginals.length > 0 || sourceOriginalCount > 0 ? 1 : 0,
        willDemoteOriginalPdfCount,
        fileVerification,
      };
    }

    if (signal?.aborted) {
      throw createOperationError('ABORTED', 'Duplicate paper merge was aborted', { exitCode: 130 });
    }
    emitProgress({
      completed: 1,
      total: 4,
      currentId: targetPaperId,
      stage: 'validate',
      status: 'completed',
    });

    // Ensure unsafe symlink/hardlink files are never passed to physical deletion.
    const effectiveDeleteMergedFiles = deleteMergedFiles && fileVerification.skippedUnsafe.length === 0;
    ensureNotesDatabaseForMerge(service.appPaths);

    const mergeHelper = createLibraryMergeAndMissingRefs({
      store,
      appPaths: service.appPaths,
      graphSnapshotCache: { invalidate() {} },
      withPaperRagLock: (/** @type {string} */ _id, /** @type {Function} */ fn) => fn(),
    });

    const mergeResult = await mergeHelper.mergeDuplicatePapers({
      primaryPaperId: targetPaperId,
      duplicatePaperIds: sourcePaperIds,
      deleteMergedFiles: effectiveDeleteMergedFiles,
    });
    emitProgress({
      completed: 2,
      total: 4,
      currentId: targetPaperId,
      stage: 'merge',
      status: 'completed',
      mergedCount: mergeResult.mergedCount,
    });

    // Enforce single primary original PDF invariant after merge (handles 0-on-target + >=2 across sources).
    const postPaper = store.getPaper(targetPaperId);
    let postOriginals = (postPaper?.attachments ?? []).filter((/** @type {any} */ a) => !a.kind || a.kind === 'pdf');
    let extraDemotedCount = 0;
    if (postOriginals.length > 1) {
      const keepId = postPaper.primaryAttachmentId && postOriginals.some((/** @type {any} */ a) => a.id === postPaper.primaryAttachmentId)
        ? postPaper.primaryAttachmentId
        : postOriginals[0].id;
      const demoteIds = postOriginals.filter((/** @type {any} */ a) => a.id !== keepId).map((/** @type {any} */ a) => a.id);
      libDb.exec('BEGIN IMMEDIATE');
      try {
        for (const demoteId of demoteIds) {
          libDb.prepare("UPDATE attachments SET kind = 'version-pdf' WHERE id = ? AND paper_id = ?").run(demoteId, targetPaperId);
          libDb.prepare("UPDATE pdf_attachment_bindings SET role = 'version' WHERE attachment_id = ? AND paper_id = ?").run(demoteId, targetPaperId);
          extraDemotedCount += 1;
        }
        const refreshedAttachments = libDb.prepare(
          'SELECT id, kind, content_hash AS contentHash, stored_path AS storedPath, missing FROM attachments WHERE paper_id = ? ORDER BY created_at, id',
        ).all(targetPaperId);
        pdfAttachmentStore.createSourceWriter(libDb)({ id: targetPaperId, attachments: refreshedAttachments });
        libDb.exec('COMMIT');
      } catch (error) {
        try {
          libDb.exec('ROLLBACK');
        } catch {}
        throw error;
      }
      postOriginals = (store.getPaper(targetPaperId)?.attachments ?? []).filter((/** @type {any} */ a) => !a.kind || a.kind === 'pdf');
    }

    const finalPaper = store.getPaper(targetPaperId);
    const versionPdfCount = (finalPaper?.attachments ?? []).filter((/** @type {any} */ a) => a.kind === 'version-pdf').length;
    emitProgress({
      completed: 3,
      total: 4,
      currentId: targetPaperId,
      stage: 'consolidate',
      status: 'completed',
    });

    // Best-effort cleanup of merged duplicate papers from rag.sqlite so they don't linger as orphans.
    let ragCleanedCount = 0;
    if (service.appPaths?.ragDatabasePath && fs.existsSync(service.appPaths.ragDatabasePath)) {
      let ragStore = null;
      try {
        ragStore = createRagStore(service.appPaths, {
          skipOrphanStagingCleanup: true,
          deferVectorBackfill: true,
        });
        for (const sid of sourcePaperIds) {
          if (signal?.aborted) break;
          const removed = ragStore.removeDocumentIndex({ documentKey: sid });
          if (removed?.removed) ragCleanedCount += 1;
        }
      } catch {
        // Non-fatal: orphan cleanup can reclaim later if RAG DB is busy.
      } finally {
        try {
          ragStore?.close();
        } catch {}
      }
    }
    emitProgress({
      completed: 4,
      total: 4,
      currentId: targetPaperId,
      stage: 'cleanup',
      status: 'completed',
      ragCleanedCount,
    });

    if (typeof service.markExternalWrite === 'function') {
      service.markExternalWrite('library');
      if (mergeResult.preservedNotes > 0) service.markExternalWrite('notes');
      if (mergeResult.preservedRelations > 0) service.markExternalWrite('graph');
      if (ragCleanedCount > 0) service.markExternalWrite('rag');
    }
    service.recordMutation?.();

    return {
      dryRun: false,
      planHash: livePlanHash,
      mergedPaperId: mergeResult.mergedPaperId,
      mergedCount: mergeResult.mergedCount,
      mergedSourcePaperIds: sourcePaperIds,
      preservedAttachments: mergeResult.preservedAttachments,
      preservedNotes: mergeResult.preservedNotes,
      preservedQaSessions: mergeResult.preservedQaSessions,
      preservedRelations: mergeResult.preservedRelations,
      primaryAttachmentId: finalPaper?.primaryAttachmentId ?? (postOriginals[0]?.id ?? null),
      originalPdfCount: postOriginals.length,
      demotedVersionPdfCount: versionPdfCount,
      extraDemotedCount,
      ragCleanedCount,
      updatedAt: finalPaper?.updatedAt ?? null,
      fileVerification,
      stages: {
        validated: true,
        linksMigrated: true,
        papersMerged: true,
        singlePrimaryPdfGuaranteed: postOriginals.length <= 1,
        filesConsolidated: effectiveDeleteMergedFiles,
        ragCleaned: ragCleanedCount > 0,
      },
    };
  } finally {
    releasePaperLeases(libDb, leases, ownerId);
  }
}

/**
 * Tool 3 (W · Class A): `extract_paper_references`
 * Extract references for one or many papers via MinerU (`mineruReferenceExtractor.cjs`)
 * and/or Crossref (`fetchCrossrefReferences`), supporting `source: 'auto' | 'mineru' | 'crossref'`.
 *
 * @param {any} service
 * @param {Record<string, any>} [options]
 * @param {{ signal?: AbortSignal; onProgress?: Function; transport?: string }} [ctx]
 */
async function extractPaperReferences(service, options = {}, ctx = {}) {
  if (!service.writeGuard && typeof service.assertWritable === 'function') {
    service.assertWritable(options.allowWhileAppRunning === true, { writeClass: 'A' });
  }
  const signal = ctx?.signal;
  /** @param {Record<string, unknown>} payload */
  const emitProgress = (payload) => {
    if (typeof ctx?.onProgress !== 'function') return;
    try {
      ctx.onProgress(createProgressEvent('progress', payload));
    } catch {}
  };
  if (signal?.aborted) {
    throw createOperationError('ABORTED', 'Reference extraction was aborted', { exitCode: 130 });
  }

  const singleId = canonicalPaperId(options.paperId);
  const batchIds = Array.isArray(options.paperIds)
    ? options.paperIds.map(canonicalPaperId).filter(Boolean)
    : [];
  const targetIds = [...new Set([singleId, ...batchIds].filter(Boolean))];
  if (targetIds.length === 0) {
    throw createOperationError('INVALID_ARGUMENT', 'Provide paperId or a non-empty paperIds array.');
  }

  const source = cleanString(options.source).toLowerCase() || 'auto';
  if (!VALID_EXTRACT_SOURCES.has(source)) {
    throw createOperationError(
      'INVALID_ARGUMENT',
      `source must be one of: auto, mineru, crossref (got: ${options.source})`,
    );
  }
  const force = options.force === true;

  const store = service.getLibraryStore();
  const safeMineru = readSafeMineruSettings(service);
  const mineruAppPaths = {
    ...service.appPaths,
    mineruCacheDir: safeMineru.mineruCacheDir,
  };
  const mineruAppSettings = {
    getPublic: () => ({
      settings: {
        mineruCacheDir: safeMineru.mineruCacheDir,
        autoLoadSiblingJson: safeMineru.autoLoadSiblingJson,
      },
    }),
  };
  const pathPolicy = service.pathPolicy ?? createPathPolicy({ appPaths: mineruAppPaths, store });
  const mineruExtractor = createMineruReferenceExtractor({
    store,
    appPaths: mineruAppPaths,
    appSettings: mineruAppSettings,
    pathPolicy,
    graphSnapshotCache: { invalidate() {} },
  });

  const crossrefFn = typeof service.fetchCrossrefReferencesFn === 'function'
    ? service.fetchCrossrefReferencesFn
    : fetchCrossrefReferences;

  /** @type {Array<Record<string, any>>} */
  const results = [];
  let succeeded = 0;
  let skipped = 0;
  let failed = 0;
  let totalSaved = 0;

  for (let i = 0; i < targetIds.length; i += 1) {
    if (signal?.aborted) {
      if (totalSaved > 0 || (force && succeeded > 0)) {
        if (typeof service.markExternalWrite === 'function') {
          service.markExternalWrite('library');
        }
        service.recordMutation?.();
      }
      throw createOperationError('ABORTED', 'Reference extraction was aborted', { exitCode: 130 });
    }
    const paperId = targetIds[i];
    const paper = store.getPaper(paperId);
    if (!paper) {
      failed += 1;
      results.push({
        paperId,
        status: 'failed',
        usedSource: null,
        extractedCount: 0,
        savedCount: 0,
        errorCode: 'PAPER_NOT_FOUND',
        errorMessage: `Paper does not exist: ${paperId}`,
      });
      emitProgress({
        completed: i + 1,
        total: targetIds.length,
        currentId: paperId,
        stage: 'extract-refs',
        status: 'failed',
        errorCode: 'PAPER_NOT_FOUND',
      });
      continue;
    }

    try {
      let extractedCount = 0;
      let savedCount = 0;
      /** @type {string | null} */
      let usedSource = null;

      if (source === 'mineru' || source === 'auto') {
        const mineruOut = await mineruExtractor.extract({ paperId, force });
        extractedCount = Number(mineruOut?.extractedCount) || 0;
        savedCount = Number(mineruOut?.savedCount) || 0;
        if (extractedCount > 0 || source === 'mineru') {
          usedSource = 'mineru';
        }
      }

      if (source === 'crossref' || (source === 'auto' && extractedCount === 0)) {
        const normalizedDoi = normalizeDoi(paper.doi);
        if (!normalizedDoi) {
          if (source === 'crossref') {
            skipped += 1;
            results.push({
              paperId,
              status: 'skipped',
              usedSource: null,
              extractedCount: 0,
              savedCount: 0,
              reason: 'NO_DOI',
              totalReferences: store.loadReferences(paperId).length,
            });
            emitProgress({
              completed: i + 1,
              total: targetIds.length,
              currentId: paperId,
              stage: 'extract-refs',
              status: 'skipped',
              reason: 'NO_DOI',
            });
            continue;
          }
          // source === 'auto' with 0 mineru refs and no DOI
          usedSource = 'mineru';
        } else {
          const cached = store.loadReferences(paperId);
          const hasNonMineruCached = cached.some((/** @type {any} */ r) => !String(r.id || '').startsWith('mineru:'));
          if (!force && hasNonMineruCached && source === 'crossref') {
            skipped += 1;
            results.push({
              paperId,
              status: 'skipped',
              usedSource: 'crossref-cache',
              extractedCount: cached.length,
              savedCount: 0,
              reason: 'ALREADY_CACHED',
              totalReferences: cached.length,
            });
            emitProgress({
              completed: i + 1,
              total: targetIds.length,
              currentId: paperId,
              stage: 'extract-refs',
              status: 'skipped',
              reason: 'ALREADY_CACHED',
            });
            continue;
          }

          const crossrefRefs = await crossrefFn(normalizedDoi, paperId);
          const incoming = Array.isArray(crossrefRefs) ? crossrefRefs : [];
          extractedCount = incoming.length;
          usedSource = 'crossref';

          if (incoming.length > 0) {
            const localMineru = cached.filter((/** @type {any} */ ref) => (
              String(ref.id || '').startsWith('mineru:')
              && !incoming.some((/** @type {any} */ other) => (
                (ref.doi && normalizeDoi(other.doi) === normalizeDoi(ref.doi))
                || (ref.arxivId && ref.arxivId === other.arxivId)
                || (ref.title && normalizeTitleForDuplicate(other.title) === normalizeTitleForDuplicate(ref.title))
              ))
            ));
            const saved = store.saveReferences(paperId, [...incoming, ...localMineru]);
            savedCount = Array.isArray(saved) ? saved.length : incoming.length;
          }
        }
      }

      totalSaved += savedCount;
      succeeded += 1;
      results.push({
        paperId,
        status: 'succeeded',
        usedSource,
        extractedCount,
        savedCount,
        totalReferences: store.loadReferences(paperId).length,
      });
      emitProgress({
        completed: i + 1,
        total: targetIds.length,
        currentId: paperId,
        stage: 'extract-refs',
        status: 'succeeded',
        ...(usedSource ? { usedSource } : {}),
        savedCount,
      });
    } catch (error) {
      const sanitized = sanitizeErrorForExternal(error);
      failed += 1;
      results.push({
        paperId,
        status: 'failed',
        usedSource: null,
        extractedCount: 0,
        savedCount: 0,
        errorCode: sanitized.code,
        errorMessage: sanitized.message,
      });
      emitProgress({
        completed: i + 1,
        total: targetIds.length,
        currentId: paperId,
        stage: 'extract-refs',
        status: 'failed',
        errorCode: sanitized.code,
      });
    }
  }

  if (totalSaved > 0 || (force && succeeded > 0)) {
    if (typeof service.markExternalWrite === 'function') {
      service.markExternalWrite('library');
    }
    service.recordMutation?.();
  }

  return {
    source,
    force,
    summary: {
      requested: targetIds.length,
      succeeded,
      skipped,
      failed,
      totalSaved,
    },
    results,
  };
}

/**
 * Tool 4 (RO): `list_missing_cited_papers`
 * Rank frequently cited references that are not yet in the local library.
 *
 * @param {any} service
 * @param {{ minCitations?: number; limit?: number; offset?: number }} [options]
 */
function listMissingCitedPapers(service, options = {}) {
  const minCitations = boundedInt(options.minCitations, 2, 1, 10_000);
  const limit = boundedInt(options.limit, 50, 1, 500);
  const offset = boundedInt(options.offset, 0, 0, 1_000_000);

  const db = service.getLibraryDb();
  if (!db) {
    return {
      available: false,
      minCitations,
      items: [],
      total: 0,
      matchedTotal: 0,
      offset,
      limit,
      hasMore: false,
      nextOffset: null,
    };
  }

  try {
    if (getTableColumns(db, 'paper_references').size === 0) {
      return {
        available: true,
        minCitations,
        items: [],
        total: 0,
        matchedTotal: 0,
        offset,
        limit,
        hasMore: false,
        nextOffset: null,
      };
    }

    const refCols = getTableColumns(db, 'paper_references');
    const roStore = {
      getDatabase: () => db,
      loadAllReferences() {
        return db.prepare(`
          SELECT
            id,
            paper_id AS paperId,
            seq,
            doi,
            ${refCols.has('arxiv_id') ? 'arxiv_id AS arxivId,' : 'NULL AS arxivId,'}
            title,
            authors,
            year,
            journal,
            unstructured,
            fetched_at AS fetchedAt
          FROM paper_references
          ORDER BY paper_id ASC, seq ASC
        `).all();
      },
    };

    const helper = createLibraryMergeAndMissingRefs({
      store: roStore,
      appPaths: service.appPaths,
      graphSnapshotCache: { invalidate() {} },
      withPaperRagLock: (/** @type {string} */ _id, /** @type {Function} */ fn) => fn(),
    });

    const all = helper.listMissingCitedPapers({ minCitations, limit: Infinity });
    const page = all.slice(offset, offset + limit);
    const hasMore = offset + page.length < all.length;

    return {
      available: true,
      minCitations,
      items: page,
      total: page.length,
      matchedTotal: all.length,
      offset,
      limit,
      hasMore,
      nextOffset: hasMore ? offset + page.length : null,
    };
  } finally {
    db.close();
  }
}

/**
 * Parse a `saved_views` row into a clean DTO with parsed `filters` object.
 * @param {any} row
 */
function formatSavedView(row) {
  let filters = {};
  const filterJson = typeof row.filterJson === 'string' ? row.filterJson : '{}';
  try {
    const parsed = JSON.parse(filterJson);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      filters = parsed;
    }
  } catch {}
  return {
    id: row.id,
    name: row.name,
    filterJson,
    filters,
    sortBy: row.sortBy ?? null,
    sortDirection: row.sortDirection === 'asc' || row.sortDirection === 'desc' ? row.sortDirection : null,
    pinned: Boolean(row.pinned),
    sortOrder: Number(row.sortOrder) || 0,
    createdAt: Number(row.createdAt) || 0,
    updatedAt: Number(row.updatedAt) || 0,
  };
}

/**
 * Tool 5 (RO): `list_saved_views`
 * List saved filter views in the library (read-only).
 *
 * @param {any} service
 */
function listSavedViews(service) {
  const db = service.getLibraryDb();
  if (!db) {
    return { available: false, views: [], total: 0 };
  }
  try {
    if (getTableColumns(db, 'saved_views').size === 0) {
      return { available: true, views: [], total: 0 };
    }
    const rows = db.prepare(`
      SELECT
        id,
        name,
        filter_json AS filterJson,
        sort_by AS sortBy,
        sort_direction AS sortDirection,
        pinned,
        sort_order AS sortOrder,
        created_at AS createdAt,
        updated_at AS updatedAt
      FROM saved_views
      ORDER BY pinned DESC, sort_order ASC, created_at ASC
    `).all();
    const views = rows.map(formatSavedView);
    return { available: true, views, total: views.length };
  } finally {
    db.close();
  }
}

/**
 * Tool 6 (W · Class B): `manage_saved_views`
 * Create, update, or delete saved library filter views and mark external `library` write.
 *
 * @param {any} service
 * @param {Record<string, any>} [options]
 */
function manageSavedViews(service, options = {}) {
  const action = cleanString(options.action).toLowerCase();
  if (!VALID_SAVED_VIEW_ACTIONS.has(action)) {
    throw createOperationError(
      'INVALID_ARGUMENT',
      `action must be one of: create, update, delete (got: ${options.action})`,
    );
  }

  const writeClass = action === 'create' ? 'A' : 'B';
  if (!service.writeGuard && typeof service.assertWritable === 'function') {
    service.assertWritable(options.allowWhileAppRunning === true, { writeClass });
  }

  const guard = service.writeGuard;
  const requireVersion = isVersionRequiredWrite(guard);
  const store = service.getLibraryStore();

  if (action === 'create') {
    const name = cleanString(options.name);
    if (!name) {
      throw createOperationError('INVALID_ARGUMENT', 'Saved view name cannot be empty.');
    }
    const filterJson = options.filterJson !== undefined
      ? String(options.filterJson)
      : JSON.stringify(options.filters && typeof options.filters === 'object' ? options.filters : {});
    try {
      JSON.parse(filterJson);
    } catch {
      throw createOperationError('INVALID_ARGUMENT', 'filterJson must be valid JSON.');
    }
    const timestamp = now();
    const saved = store.saveSavedView({
      id: cleanString(options.viewId || options.id) || generateId('view'),
      name,
      filterJson,
      sortBy: cleanString(options.sortBy) || null,
      sortDirection: options.sortDirection === 'asc' || options.sortDirection === 'desc' ? options.sortDirection : null,
      pinned: Boolean(options.pinned),
      sortOrder: options.sortOrder,
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    if (typeof service.markExternalWrite === 'function') service.markExternalWrite('library');
    service.recordMutation?.();
    return { action: 'create', view: formatSavedView(saved) };
  }

  const viewId = cleanString(options.viewId || options.id);
  if (!viewId) {
    throw createOperationError('INVALID_ARGUMENT', 'viewId is required for update/delete.');
  }
  const existing = store.getSavedView(viewId);
  if (!existing) {
    throw createOperationError('SAVED_VIEW_NOT_FOUND', `Saved view does not exist: ${viewId}`, { viewId });
  }

  if (options.expectedUpdatedAt !== undefined || requireVersion) {
    assertRecordVersion('saved_view', existing.id, options.expectedUpdatedAt, existing.updatedAt, requireVersion);
  }

  if (action === 'update') {
    const nextName = options.name !== undefined ? cleanString(options.name) : existing.name;
    if (!nextName) {
      throw createOperationError('INVALID_ARGUMENT', 'Saved view name cannot be empty.');
    }
    const nextFilterJson = options.filterJson !== undefined
      ? String(options.filterJson)
      : options.filters !== undefined
        ? JSON.stringify(options.filters && typeof options.filters === 'object' ? options.filters : {})
        : existing.filterJson;
    try {
      JSON.parse(nextFilterJson);
    } catch {
      throw createOperationError('INVALID_ARGUMENT', 'filterJson must be valid JSON.');
    }
    const updated = store.saveSavedView({
      ...existing,
      name: nextName,
      filterJson: nextFilterJson,
      sortBy: options.sortBy !== undefined ? (cleanString(options.sortBy) || null) : existing.sortBy,
      sortDirection: options.sortDirection !== undefined
        ? (options.sortDirection === 'asc' || options.sortDirection === 'desc' ? options.sortDirection : null)
        : existing.sortDirection,
      pinned: options.pinned !== undefined ? Boolean(options.pinned) : existing.pinned,
      sortOrder: options.sortOrder !== undefined ? options.sortOrder : existing.sortOrder,
    });
    if (typeof service.markExternalWrite === 'function') service.markExternalWrite('library');
    service.recordMutation?.();
    return { action: 'update', view: formatSavedView(updated) };
  }

  // delete
  const deleted = Boolean(store.deleteSavedView(viewId));
  if (deleted) {
    if (typeof service.markExternalWrite === 'function') service.markExternalWrite('library');
    service.recordMutation?.();
  }
  return { action: 'delete', viewId, deleted };
}

const FIND_DUPLICATE_PAPERS_SCHEMA = {
  type: 'object',
  properties: {
    titleThreshold: {
      type: 'number',
      minimum: 0.5,
      maximum: 1.0,
      default: 0.9,
      description: 'Title similarity threshold for fuzzy duplicate clustering (0.5-1.0, default 0.90).',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 500,
      default: 50,
      description: 'Maximum duplicate clusters to return per page (1-500, default 50).',
    },
    offset: {
      type: 'integer',
      minimum: 0,
      default: 0,
      description: 'Pagination offset into detected clusters (default 0).',
    },
  },
};

const MERGE_DUPLICATE_PAPERS_SCHEMA = {
  type: 'object',
  required: ['targetPaperId', 'sourcePaperIds'],
  properties: {
    targetPaperId: {
      type: 'string',
      description: 'Primary paper ID to retain after merging.',
    },
    sourcePaperIds: {
      type: 'array',
      items: { type: 'string' },
      minItems: 1,
      description: 'Duplicate paper IDs to merge into targetPaperId.',
    },
    dryRun: {
      type: 'boolean',
      default: false,
      description: 'Preview merge plan, planHash, and file verification without mutating the library (default false).',
    },
    deleteMergedFiles: {
      type: 'boolean',
      default: false,
      description: 'Consolidate and delete byte-identical managed PDF copies after merging (default false).',
    },
    planHash: {
      type: 'string',
      description: 'Optional planHash from a prior dryRun; verified inside the lock before merging.',
    },
    expectedUpdatedAt: {
      type: ['number', 'object'],
      description: 'Optional optimistic version snapshot (single number or { [paperId]: updatedAt }) required in strict parallel mode.',
    },
    allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA,
  },
};

const EXTRACT_PAPER_REFERENCES_SCHEMA = {
  type: 'object',
  properties: {
    paperId: {
      type: 'string',
      description: 'Single paper ID to extract references for.',
    },
    paperIds: {
      type: 'array',
      items: { type: 'string' },
      description: 'Batch of paper IDs to extract references for.',
    },
    source: {
      type: 'string',
      enum: ['auto', 'mineru', 'crossref'],
      default: 'auto',
      description: "Extraction source: 'auto' (MinerU first, fallback to Crossref), 'mineru', or 'crossref'.",
    },
    force: {
      type: 'boolean',
      default: false,
      description: 'Re-extract and overwrite previously extracted references for the selected source (default false).',
    },
    allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA,
  },
};

const LIST_MISSING_CITED_PAPERS_SCHEMA = {
  type: 'object',
  properties: {
    minCitations: {
      type: 'integer',
      minimum: 1,
      default: 2,
      description: 'Minimum number of local papers citing a missing work (default 2).',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 500,
      default: 50,
      description: 'Maximum ranked candidates to return (1-500, default 50).',
    },
    offset: {
      type: 'integer',
      minimum: 0,
      default: 0,
      description: 'Pagination offset (default 0).',
    },
  },
};

const LIST_SAVED_VIEWS_SCHEMA = {
  type: 'object',
  properties: {},
};

const MANAGE_SAVED_VIEWS_SCHEMA = {
  type: 'object',
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: ['create', 'update', 'delete'],
      description: "Saved view operation: 'create', 'update', or 'delete'.",
    },
    viewId: {
      type: 'string',
      description: 'Saved view ID (required for update/delete; optional custom ID for create).',
    },
    name: {
      type: 'string',
      description: 'Display name of the saved view (required for create).',
    },
    filters: {
      type: 'object',
      description: 'Filter criteria object (serialized to filterJson when filterJson is omitted).',
    },
    filterJson: {
      type: 'string',
      description: 'Raw JSON string for the view filter definition.',
    },
    sortBy: {
      type: ['string', 'null'],
      description: 'Optional sort field name.',
    },
    sortDirection: {
      type: ['string', 'null'],
      enum: ['asc', 'desc', null],
      description: "Sort direction: 'asc', 'desc', or null.",
    },
    pinned: {
      type: 'boolean',
      description: 'Whether the saved view is pinned.',
    },
    sortOrder: {
      type: 'integer',
      description: 'Optional integer sort order.',
    },
    expectedUpdatedAt: {
      type: 'number',
      description: 'Optional optimistic version check for update/delete.',
    },
    allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA,
  },
};

const LIBRARY_GOVERNANCE_OPERATION_DEFINITIONS = Object.freeze([
  defineOperation({
    operationId: 'paper.duplicates',
    domain: 'libraryGovernance',
    readOnly: true,
    writeClass: 'read',
    inputSchema: FIND_DUPLICATE_PAPERS_SCHEMA,
    mcpMeta: {
      name: 'find_duplicate_papers',
      description:
        'Detect duplicate paper clusters in the library by PDF SHA-256 hash, normalized DOI, or fuzzy title similarity (read-only).',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      profiles: ['full'],
    },
    cliMeta: {
      path: ['paper', 'duplicates'],
      summary: 'Find duplicate paper groups by SHA-256, DOI, or title similarity',
      supportsJsonl: false,
    },
    handler: (ctx, input) => findDuplicatePapers(ctx.service, /** @type {Record<string, any>} */ (input || {})),
  }),
  defineOperation({
    operationId: 'paper.merge',
    domain: 'libraryGovernance',
    readOnly: false,
    writeClass: 'C',
    inputSchema: MERGE_DUPLICATE_PAPERS_SCHEMA,
    mcpMeta: {
      name: 'merge_duplicate_papers',
      description:
        'Preview (dryRun: true) or merge duplicate papers into targetPaperId under cross-process leases. Re-verifies revisions, attachment fingerprints, and managed file ownership inside the lock, migrates attachments/notes/QA/graph relations, guarantees a single primary original PDF, and marks external writes.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      profiles: ['full'],
    },
    cliMeta: {
      path: ['paper', 'merge'],
      summary: 'Merge duplicate papers into a single primary paper record',
      supportsJsonl: true,
    },
    handler: (ctx, input) => mergeDuplicatePapers(ctx.service, /** @type {Record<string, any>} */ (input || {}), ctx),
  }),
  defineOperation({
    operationId: 'paper.extract_refs',
    domain: 'libraryGovernance',
    readOnly: false,
    writeClass: 'A',
    inputSchema: EXTRACT_PAPER_REFERENCES_SCHEMA,
    mcpMeta: {
      name: 'extract_paper_references',
      description:
        'Extract and store bibliographic references for one or multiple papers using local MinerU parse cache and/or Crossref API (source: auto | mineru | crossref), then record an external library write.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      profiles: ['full'],
    },
    cliMeta: {
      path: ['paper', 'extract-refs'],
      summary: 'Extract paper references from MinerU cache and/or Crossref',
      supportsJsonl: true,
    },
    handler: (ctx, input) => extractPaperReferences(ctx.service, /** @type {Record<string, any>} */ (input || {}), ctx),
  }),
  defineOperation({
    operationId: 'paper.missing_cited',
    domain: 'libraryGovernance',
    readOnly: true,
    writeClass: 'read',
    inputSchema: LIST_MISSING_CITED_PAPERS_SCHEMA,
    mcpMeta: {
      name: 'list_missing_cited_papers',
      description:
        'Rank frequently cited candidate papers referenced by papers in the local library that are not yet imported (read-only).',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      profiles: ['full'],
    },
    cliMeta: {
      path: ['paper', 'missing-cited'],
      summary: 'List frequently cited papers missing from the local library',
      supportsJsonl: false,
    },
    handler: (ctx, input) => listMissingCitedPapers(ctx.service, /** @type {Record<string, any>} */ (input || {})),
  }),
  defineOperation({
    operationId: 'view.list',
    domain: 'libraryGovernance',
    readOnly: true,
    writeClass: 'read',
    inputSchema: LIST_SAVED_VIEWS_SCHEMA,
    mcpMeta: {
      name: 'list_saved_views',
      description: 'List saved literature library filter views (read-only).',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      profiles: ['full'],
    },
    cliMeta: {
      path: ['view', 'list'],
      summary: 'List saved filter views in the literature library',
      supportsJsonl: false,
    },
    handler: (ctx) => listSavedViews(ctx.service),
  }),
  defineOperation({
    operationId: 'view.manage',
    domain: 'libraryGovernance',
    readOnly: false,
    writeClass: 'B',
    inputSchema: MANAGE_SAVED_VIEWS_SCHEMA,
    mcpMeta: {
      name: 'manage_saved_views',
      description:
        'Create, update, or delete saved literature library filter views (action: create | update | delete) and record an external library write.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      profiles: ['full'],
    },
    cliMeta: {
      path: ['view', 'manage'],
      summary: 'Create, update, or delete a saved library filter view',
      supportsJsonl: false,
    },
    handler: (ctx, input) => manageSavedViews(ctx.service, /** @type {Record<string, any>} */ (input || {})),
  }),
]);

const LIBRARY_GOVERNANCE_TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'find_duplicate_papers',
    domain: 'libraryGovernance',
    method: 'findDuplicatePapers',
    writeClass: 'read',
    annotations: LIBRARY_GOVERNANCE_OPERATION_DEFINITIONS[0].mcpMeta.annotations,
    description: LIBRARY_GOVERNANCE_OPERATION_DEFINITIONS[0].mcpMeta.description,
    inputSchema: FIND_DUPLICATE_PAPERS_SCHEMA,
  },
  {
    name: 'merge_duplicate_papers',
    domain: 'libraryGovernance',
    method: 'mergeDuplicatePapers',
    writeClass: 'C',
    conditional: true,
    annotations: LIBRARY_GOVERNANCE_OPERATION_DEFINITIONS[1].mcpMeta.annotations,
    description: LIBRARY_GOVERNANCE_OPERATION_DEFINITIONS[1].mcpMeta.description,
    inputSchema: MERGE_DUPLICATE_PAPERS_SCHEMA,
  },
  {
    name: 'extract_paper_references',
    domain: 'libraryGovernance',
    method: 'extractPaperReferences',
    writeClass: 'A',
    conditional: true,
    annotations: LIBRARY_GOVERNANCE_OPERATION_DEFINITIONS[2].mcpMeta.annotations,
    description: LIBRARY_GOVERNANCE_OPERATION_DEFINITIONS[2].mcpMeta.description,
    inputSchema: EXTRACT_PAPER_REFERENCES_SCHEMA,
  },
  {
    name: 'list_missing_cited_papers',
    domain: 'libraryGovernance',
    method: 'listMissingCitedPapers',
    writeClass: 'read',
    annotations: LIBRARY_GOVERNANCE_OPERATION_DEFINITIONS[3].mcpMeta.annotations,
    description: LIBRARY_GOVERNANCE_OPERATION_DEFINITIONS[3].mcpMeta.description,
    inputSchema: LIST_MISSING_CITED_PAPERS_SCHEMA,
  },
  {
    name: 'list_saved_views',
    domain: 'libraryGovernance',
    method: 'listSavedViews',
    writeClass: 'read',
    annotations: LIBRARY_GOVERNANCE_OPERATION_DEFINITIONS[4].mcpMeta.annotations,
    description: LIBRARY_GOVERNANCE_OPERATION_DEFINITIONS[4].mcpMeta.description,
    inputSchema: LIST_SAVED_VIEWS_SCHEMA,
  },
  {
    name: 'manage_saved_views',
    domain: 'libraryGovernance',
    method: 'manageSavedViews',
    writeClass: 'B',
    conditional: true,
    annotations: LIBRARY_GOVERNANCE_OPERATION_DEFINITIONS[5].mcpMeta.annotations,
    description: LIBRARY_GOVERNANCE_OPERATION_DEFINITIONS[5].mcpMeta.description,
    inputSchema: MANAGE_SAVED_VIEWS_SCHEMA,
  },
]);

module.exports = {
  EXTRACT_PAPER_REFERENCES_SCHEMA,
  FIND_DUPLICATE_PAPERS_SCHEMA,
  LIBRARY_GOVERNANCE_OPERATION_DEFINITIONS,
  LIBRARY_GOVERNANCE_TOOL_DEFINITIONS,
  LIST_MISSING_CITED_PAPERS_SCHEMA,
  LIST_SAVED_VIEWS_SCHEMA,
  MANAGE_SAVED_VIEWS_SCHEMA,
  MERGE_DUPLICATE_PAPERS_SCHEMA,
  computeMergePlanHash,
  extractPaperReferences,
  findDuplicatePapers,
  listMissingCitedPapers,
  listSavedViews,
  manageSavedViews,
  mergeDuplicatePapers,
};
