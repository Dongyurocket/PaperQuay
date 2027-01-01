'use strict';

/**
 * FEAT-01: 统一存储治理后端命令（storage_audit_summary / storage_reclaim）。
 *
 * 汇总 RAG SQLite、MinerU 缓存目录与 pdf_assets 治理表，并提供干跑预览与一键安全回收。
 * 严格遵守 ADR-0003：任何回收路径均不会触碰 `rag_enabled = 0` 的暂停文献索引。
 */

const fs = require('node:fs');
const { DatabaseSync } = require('./nodeSqlite.cjs');
const { cleanString } = require('./utils.cjs');
const { canonicalPaperId } = require('../../src/shared/paperIdentity.cjs');
const {
  auditMineruCache,
  createCacheDirectoryGuard,
  reclaimMineruCache,
  resolveEffectiveMineruCacheRoot,
} = require('./mineruCacheCommands.cjs');

function toErrorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function safeNumber(value, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function safeNonNegativeInt(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : 0;
}

/**
 * Table-existence-guarded fallback to read `rag_chunk_xrefs` row count directly
 * from a RAG SQLite file when a custom/legacy store omits `xrefCount`.
 *
 * @param {string} databasePath
 * @returns {number}
 */
function readRagChunkXrefCountSafe(databasePath) {
  const dbPath = cleanString(databasePath);
  if (!dbPath || !fs.existsSync(dbPath)) {
    return 0;
  }
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
    const exists = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'rag_chunk_xrefs'")
      .get();
    if (!exists) {
      return 0;
    }
    return safeNonNegativeInt(db.prepare('SELECT COUNT(*) AS count FROM rag_chunk_xrefs').get()?.count);
  } catch {
    return 0;
  } finally {
    if (db && db.isOpen) {
      try {
        db.close();
      } catch {}
    }
  }
}

/**
 * Table-existence-guarded fallback to read `rag_documents` / `rag_nodes` counts
 * directly from a RAG SQLite file when a custom/legacy store omits them.
 *
 * @param {string} databasePath
 * @returns {{ documentMetaCount: number; nodeCount: number; nodeSummaryCount: number }}
 */
function readRagLongDocStructureCountsSafe(databasePath) {
  const empty = { documentMetaCount: 0, nodeCount: 0, nodeSummaryCount: 0 };
  const dbPath = cleanString(databasePath);
  if (!dbPath || !fs.existsSync(dbPath)) {
    return empty;
  }
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
    let documentMetaCount = 0;
    let nodeCount = 0;
    let nodeSummaryCount = 0;

    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'rag_documents'").get()) {
      documentMetaCount = safeNonNegativeInt(
        db.prepare('SELECT COUNT(*) AS count FROM rag_documents').get()?.count,
      );
    }
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'rag_nodes'").get()) {
      const agg = db.prepare(`
        SELECT
          COUNT(*) AS nodeCount,
          COALESCE(SUM(CASE WHEN summary_text IS NOT NULL AND TRIM(summary_text) != '' THEN 1 ELSE 0 END), 0) AS nodeSummaryCount
        FROM rag_nodes
      `).get();
      nodeCount = safeNonNegativeInt(agg?.nodeCount);
      nodeSummaryCount = safeNonNegativeInt(agg?.nodeSummaryCount);
    }
    return { documentMetaCount, nodeCount, nodeSummaryCount };
  } catch {
    return empty;
  } finally {
    if (db && db.isOpen) {
      try {
        db.close();
      } catch {}
    }
  }
}

/**
 * @param {boolean} requested
 * @returns {{
 *   requested: boolean;
 *   executed: boolean;
 *   skipped: boolean;
 *   reason: string | null;
 *   itemCount: number;
 *   reclaimableBytes: number;
 *   freedBytes: number;
 *   errors: string[];
 * }}
 */
function createEmptyActionResult(requested) {
  return {
    requested: Boolean(requested),
    executed: false,
    skipped: false,
    reason: null,
    itemCount: 0,
    reclaimableBytes: 0,
    freedBytes: 0,
    errors: [],
  };
}

const GOVERNANCE_SNAPSHOT_BATCH_SIZE = 10_000;

/**
 * 从 libraryStore 读取轻量活跃文献与暂停文献快照（不水合摘要/作者/标签）。
 * A-P2-6: 移除硬编码 50,000 上限，优先经无上限 `listRagStatusSnapshot()` 枚举全部活跃
 * 文献 ID 并分批查询状态快照，确保超大文库中第 50,001+ 篇文献绝不会被误判为孤儿。
 * @param {any} store
 */
function loadActivePapersForGovernance(store) {
  if (!store) {
    return {
      activePapers: [],
      activePaperIds: [],
      pausedPaperIds: [],
      titleByPaperId: new Map(),
      ragEnabledByPaperId: new Map(),
    };
  }

  let activePapers = [];
  if (typeof store.listRagStatusSnapshot === 'function') {
    const ragStatusRows = store.listRagStatusSnapshot();
    const allRows = Array.isArray(ragStatusRows) ? ragStatusRows : [];
    const allIds = [];
    const ragEnabledByRawId = new Map();
    for (const row of allRows) {
      const id = canonicalPaperId(row?.id);
      if (!id || ragEnabledByRawId.has(id)) continue;
      ragEnabledByRawId.set(id, row?.ragEnabled !== false);
      allIds.push(id);
    }

    if (typeof store.listPaperProcessingStatusSnapshot === 'function') {
      const hydratedById = new Map();
      for (let offset = 0; offset < allIds.length; offset += GOVERNANCE_SNAPSHOT_BATCH_SIZE) {
        const batchIds = allIds.slice(offset, offset + GOVERNANCE_SNAPSHOT_BATCH_SIZE);
        const batchRows = store.listPaperProcessingStatusSnapshot({
          onlyUnknown: false,
          paperIds: batchIds,
          limit: batchIds.length,
        });
        for (const paper of Array.isArray(batchRows) ? batchRows : []) {
          const id = canonicalPaperId(paper?.id);
          if (id) hydratedById.set(id, paper);
        }
      }
      activePapers = allIds.map((id) => hydratedById.get(id) || {
        id,
        title: id,
        ragEnabled: ragEnabledByRawId.get(id) !== false,
      });
    } else {
      activePapers = allIds.map((id) => ({
        id,
        title: id,
        ragEnabled: ragEnabledByRawId.get(id) !== false,
      }));
    }
  } else if (typeof store.listPaperProcessingStatusSnapshot === 'function') {
    const rows = store.listPaperProcessingStatusSnapshot({ onlyUnknown: false });
    activePapers = Array.isArray(rows) ? rows : [];
  } else {
    const library = typeof store.load === 'function' ? store.load() : { papers: [] };
    activePapers = Array.isArray(library?.papers) ? library.papers : [];
  }

  const activePaperIds = [];
  const pausedPaperIds = [];
  const titleByPaperId = new Map();
  const ragEnabledByPaperId = new Map();
  for (const paper of activePapers) {
    const id = canonicalPaperId(paper?.id);
    if (!id) continue;
    activePaperIds.push(id);
    if (paper.ragEnabled === false) pausedPaperIds.push(id);
    titleByPaperId.set(id, paper.title || id);
    ragEnabledByPaperId.set(id, paper.ragEnabled !== false);
  }
  return { activePapers, activePaperIds, pausedPaperIds, titleByPaperId, ragEnabledByPaperId };
}

/**
 * 将 ragStore.storageStats() 的结果规范化为 FEAT-01 契约形状。
 * @param {any} rawStats
 * @param {{ databasePath: string; pausedPaperCount: number; error?: string | null; available: boolean }} meta
 */
function normalizeRagAuditSection(rawStats, { databasePath, pausedPaperCount, error = null, available }) {
  if (!available || !rawStats || typeof rawStats !== 'object') {
    return {
      available: false,
      error: error || null,
      databasePath,
      totalBytes: 0,
      fileBytes: 0,
      walBytes: 0,
      activeBytes: 0,
      pausedBytes: 0,
      pausedPaperCount,
      dualSourceBytes: 0,
      dualSourceCount: 0,
      orphanBytes: 0,
      orphanCount: 0,
      sparseHoleBytes: 0,
      sparseHoleRatio: 0,
      xrefCount: 0,
      xrefBytes: 0,
      documentMetaCount: 0,
      nodeCount: 0,
      nodeSummaryCount: 0,
      freelistBytes: 0,
      reclaimableBytes: 0,
      vectorInfo: {
        dimensions: [],
        primaryDimension: null,
        quantization: 'none',
        int8Supported: false,
        estimatedInt8SavingsBytes: 0,
      },
      rawTopPapers: [],
    };
  }

  const fileBytes = safeNonNegativeInt(rawStats.fileBytes);
  const walBytes = safeNonNegativeInt(rawStats.walBytes);
  const totalBytes = safeNonNegativeInt(rawStats.totalBytes) || (fileBytes + walBytes);
  const freelistBytes = safeNonNegativeInt(rawStats.freelistBytes ?? rawStats.reclaimableBytes);
  const activeBytes = safeNonNegativeInt(rawStats.activeBytes);
  const pausedBytes = safeNonNegativeInt(rawStats.pausedBytes);
  const dualSourceBytes = safeNonNegativeInt(rawStats.dualSourceBytes);
  const dualSourceCount = safeNonNegativeInt(rawStats.dualSourceCount);
  const orphanBytes = safeNonNegativeInt(rawStats.orphanBytes);
  const orphanCount = safeNonNegativeInt(rawStats.orphanCount);
  const sparseHoleBytes = safeNonNegativeInt(rawStats.sparseHoleBytes);
  const sparseHoleRatio = Math.max(0, Math.min(1, safeNumber(rawStats.sparseHoleRatio, 0)));
  const xrefCount = rawStats.xrefCount !== undefined
    ? safeNonNegativeInt(rawStats.xrefCount)
    : readRagChunkXrefCountSafe(databasePath);
  const xrefBytes = safeNonNegativeInt(rawStats.xrefBytes);
  const needsStructureFallback =
    rawStats.documentMetaCount === undefined ||
    rawStats.nodeCount === undefined ||
    rawStats.nodeSummaryCount === undefined;
  const fallbackStructureCounts = needsStructureFallback
    ? readRagLongDocStructureCountsSafe(databasePath)
    : null;
  const documentMetaCount = rawStats.documentMetaCount !== undefined
    ? safeNonNegativeInt(rawStats.documentMetaCount)
    : (fallbackStructureCounts?.documentMetaCount ?? 0);
  const nodeCount = rawStats.nodeCount !== undefined
    ? safeNonNegativeInt(rawStats.nodeCount)
    : (fallbackStructureCounts?.nodeCount ?? 0);
  const nodeSummaryCount = rawStats.nodeSummaryCount !== undefined
    ? safeNonNegativeInt(rawStats.nodeSummaryCount)
    : (fallbackStructureCounts?.nodeSummaryCount ?? 0);
  const reclaimableBytes = Number.isFinite(Number(rawStats.reclaimableBytes))
    ? safeNonNegativeInt(rawStats.reclaimableBytes)
    : (dualSourceBytes + orphanBytes + sparseHoleBytes + freelistBytes);

  const rawVectorInfo = rawStats.vectorInfo && typeof rawStats.vectorInfo === 'object' ? rawStats.vectorInfo : null;
  const dimensions = Array.isArray(rawVectorInfo?.dimensions)
    ? rawVectorInfo.dimensions.map((d) => Number(d)).filter((d) => Number.isInteger(d) && d > 0)
    : [];
  const primaryDimension = Number.isInteger(Number(rawVectorInfo?.primaryDimension))
    ? Number(rawVectorInfo.primaryDimension)
    : (dimensions[0] ?? null);
  const rawQuant = cleanString(rawVectorInfo?.quantization);
  const quantization = ['float32', 'int8', 'mixed', 'none'].includes(rawQuant)
    ? rawQuant
    : (dimensions.length > 0 ? 'float32' : 'none');

  return {
    available: true,
    error: null,
    databasePath,
    totalBytes,
    fileBytes,
    walBytes,
    activeBytes,
    pausedBytes,
    pausedPaperCount: Number.isFinite(Number(rawStats.pausedPaperCount))
      ? safeNonNegativeInt(rawStats.pausedPaperCount)
      : pausedPaperCount,
    dualSourceBytes,
    dualSourceCount,
    orphanBytes,
    orphanCount,
    sparseHoleBytes,
    sparseHoleRatio,
    xrefCount,
    xrefBytes,
    documentMetaCount,
    nodeCount,
    nodeSummaryCount,
    freelistBytes,
    reclaimableBytes,
    vectorInfo: {
      dimensions,
      primaryDimension,
      quantization,
      int8Supported: rawVectorInfo?.int8Supported === true,
      estimatedInt8SavingsBytes: safeNonNegativeInt(rawVectorInfo?.estimatedInt8SavingsBytes),
    },
    rawTopPapers: Array.isArray(rawStats.topPapers) ? rawStats.topPapers : [],
  };
}

/**
 * 合并 RAG 与 MinerU 的单篇体积，产出 Top-N 占用排行。
 * @param {{
 *   ragTopPapers: Array<any>;
 *   mineruBytesByPaperId: Map<string, number>;
 *   titleByPaperId: Map<string, string>;
 *   ragEnabledByPaperId: Map<string, boolean>;
 *   topN: number;
 * }} input
 */
function combineTopPapers({ ragTopPapers, mineruBytesByPaperId, titleByPaperId, ragEnabledByPaperId, topN }) {
  /** @type {Map<string, { paperId: string; title: string; ragBytes: number; mineruBytes: number; totalBytes: number; ragEnabled: boolean; hasDualSource: boolean }>} */
  const combined = new Map();

  for (const entry of ragTopPapers) {
    const paperId = canonicalPaperId(entry?.paperId || entry?.documentKey);
    if (!paperId) continue;
    // 只聚合活跃文献（孤儿已在 rag.orphanCount/orphanBytes 单独统计）。
    if (entry?.orphan === true || !titleByPaperId.has(paperId)) continue;
    const ragBytes = safeNonNegativeInt(entry?.ragBytes ?? entry?.bytes);
    const existing = combined.get(paperId);
    if (existing) {
      existing.ragBytes += ragBytes;
      existing.hasDualSource = existing.hasDualSource || Boolean(entry?.hasDualSource);
      existing.totalBytes = existing.ragBytes + existing.mineruBytes;
    } else {
      combined.set(paperId, {
        paperId,
        title: titleByPaperId.get(paperId) || cleanString(entry?.title) || paperId,
        ragBytes,
        mineruBytes: 0,
        totalBytes: ragBytes,
        ragEnabled: ragEnabledByPaperId.get(paperId) !== false,
        hasDualSource: Boolean(entry?.hasDualSource),
      });
    }
  }

  for (const [rawId, bytes] of mineruBytesByPaperId.entries()) {
    const paperId = canonicalPaperId(rawId);
    if (!paperId || !titleByPaperId.has(paperId)) continue;
    const mineruBytes = safeNonNegativeInt(bytes);
    const existing = combined.get(paperId);
    if (existing) {
      existing.mineruBytes += mineruBytes;
      existing.totalBytes = existing.ragBytes + existing.mineruBytes;
    } else {
      combined.set(paperId, {
        paperId,
        title: titleByPaperId.get(paperId) || paperId,
        ragBytes: 0,
        mineruBytes,
        totalBytes: mineruBytes,
        ragEnabled: ragEnabledByPaperId.get(paperId) !== false,
        hasDualSource: false,
      });
    }
  }

  return [...combined.values()]
    .filter((item) => item.totalBytes > 0)
    .sort((left, right) => (
      right.totalBytes - left.totalBytes
      || left.paperId.localeCompare(right.paperId)
    ))
    .slice(0, topN);
}

function createStorageGovernanceCommands(context) {
  const { appPaths, appSettings, pathPolicy, ragStore, store } = context;
  const assertAllowedCacheDirectory = createCacheDirectoryGuard({ appPaths, appSettings, pathPolicy });

  async function buildStorageAuditSummary({ topN = 10, includeTopPapers = true } = {}) {
    const safeTopN = Math.max(1, Math.min(50, Math.trunc(Number(topN) || 10)));
    const {
      activePapers,
      activePaperIds,
      pausedPaperIds,
      titleByPaperId,
      ragEnabledByPaperId,
    } = loadActivePapersForGovernance(store);

    let ragSection;
    if (ragStore && ragStore.available !== false && typeof ragStore.storageStats === 'function') {
      try {
        const rawStats = await Promise.resolve(ragStore.storageStats({
          activePaperIds,
          pausedPaperIds,
          topN: includeTopPapers ? Math.max(safeTopN * 5, 250) : 1,
        }));
        ragSection = normalizeRagAuditSection(rawStats, {
          databasePath: cleanString(appPaths?.ragDatabasePath),
          pausedPaperCount: pausedPaperIds.length,
          available: true,
        });
      } catch (error) {
        ragSection = normalizeRagAuditSection(null, {
          databasePath: cleanString(appPaths?.ragDatabasePath),
          pausedPaperCount: pausedPaperIds.length,
          available: false,
          error: toErrorMessage(error),
        });
      }
    } else {
      ragSection = normalizeRagAuditSection(null, {
        databasePath: cleanString(appPaths?.ragDatabasePath),
        pausedPaperCount: pausedPaperIds.length,
        available: false,
        error: cleanString(ragStore?.initializationError) || 'RAG store unavailable',
      });
    }

    const effectiveCacheRoot = resolveEffectiveMineruCacheRoot({ appPaths, appSettings });
    const mineruRaw = await auditMineruCache({
      rootDir: effectiveCacheRoot,
      activePapers,
    });

    const mineru = {
      available: mineruRaw.available,
      rootDir: mineruRaw.rootDir,
      exists: mineruRaw.exists,
      scannedDirs: mineruRaw.scannedDirs,
      totalBytes: mineruRaw.totalBytes,
      activeKeptBytes: mineruRaw.activeKeptBytes,
      reclaimableBytes: mineruRaw.reclaimableBytes,
      debugPdfs: { count: mineruRaw.debugPdfs.count, bytes: mineruRaw.debugPdfs.bytes },
      redundantJson: { count: mineruRaw.redundantJson.count, bytes: mineruRaw.redundantJson.bytes },
      unreferencedImages: { count: mineruRaw.unreferencedImages.count, bytes: mineruRaw.unreferencedImages.bytes },
      deletedPaperCaches: { count: mineruRaw.deletedPaperCaches.count, bytes: mineruRaw.deletedPaperCaches.bytes },
    };

    const pdfAssets = typeof store?.getPdfAssetsAuditSummary === 'function'
      ? store.getPdfAssetsAuditSummary()
      : {
          attachmentsCount: 0,
          boundAssetsCount: 0,
          unboundAttachmentsCount: 0,
          assetsCount: 0,
          missingAttachmentsCount: 0,
        };

    const { rawTopPapers, ...rag } = ragSection;
    const topPapers = includeTopPapers
      ? combineTopPapers({
          ragTopPapers: rawTopPapers,
          mineruBytesByPaperId: mineruRaw.bytesByPaperId,
          titleByPaperId,
          ragEnabledByPaperId,
          topN: safeTopN,
        })
      : [];

    return {
      generatedAt: Date.now(),
      totalBytes: rag.totalBytes + mineru.totalBytes,
      reclaimableBytes: rag.reclaimableBytes + mineru.reclaimableBytes,
      pausedProtection: {
        enforced: true,
        pausedPaperCount: pausedPaperIds.length,
        pausedRagBytes: rag.pausedBytes,
      },
      rag,
      mineru,
      pdfAssets,
      topPapers,
    };
  }

  return {
    /** @param {{ topN?: number; includeTopPapers?: boolean }} [args] */
    async storage_audit_summary({ topN = 10, includeTopPapers = true } = {}) {
      return buildStorageAuditSummary({ topN, includeTopPapers });
    },

    /**
     * @param {{
     *   dryRun?: boolean;
     *   actions?: {
     *     orphanRag?: boolean;
     *     supersededPdfText?: boolean;
     *     mineruDebugPdfs?: boolean;
     *     mineruRedundantJson?: boolean;
     *     mineruUnreferencedImages?: boolean;
     *     mineruDeletedPaperCaches?: boolean;
     *     compactRag?: boolean;
     *     forceCompact?: boolean;
     *     quantizeInt8?: boolean;
     *   };
     * }} [args]
     */
    async storage_reclaim({ dryRun = true, actions = {} } = {}) {
      const isDryRun = dryRun !== false;
      const req = actions && typeof actions === 'object' ? actions : {};
      const { activePapers, activePaperIds, pausedPaperIds } = loadActivePapersForGovernance(store);
      const ragAvailable = Boolean(ragStore && ragStore.available !== false);

      const results = {
        orphanRag: createEmptyActionResult(req.orphanRag === true),
        supersededPdfText: createEmptyActionResult(req.supersededPdfText === true),
        mineruDebugPdfs: createEmptyActionResult(req.mineruDebugPdfs === true),
        mineruRedundantJson: createEmptyActionResult(req.mineruRedundantJson === true),
        mineruUnreferencedImages: createEmptyActionResult(req.mineruUnreferencedImages === true),
        mineruDeletedPaperCaches: createEmptyActionResult(req.mineruDeletedPaperCaches === true),
        compactRag: createEmptyActionResult(req.compactRag === true || req.forceCompact === true),
        quantizeInt8: createEmptyActionResult(req.quantizeInt8 === true),
      };

      let skippedPausedPapers = 0;

      // 1. 孤儿 RAG 索引清理（不在 papers 表中的已删论文残留）
      if (results.orphanRag.requested) {
        if (!ragAvailable || typeof ragStore.pruneOrphanRagIndexes !== 'function') {
          results.orphanRag.skipped = true;
          results.orphanRag.reason = 'rag_unavailable';
        } else {
          try {
            const out = await Promise.resolve(ragStore.pruneOrphanRagIndexes({
              activePaperIds,
              dryRun: isDryRun,
            }));
            results.orphanRag.executed = !isDryRun;
            results.orphanRag.itemCount = safeNonNegativeInt(out?.prunedIndexCount ?? out?.orphanPaperIds?.length);
            results.orphanRag.reclaimableBytes = safeNonNegativeInt(out?.estimatedReclaimableBytes);
            results.orphanRag.freedBytes = isDryRun ? 0 : safeNonNegativeInt(out?.freedBytes);
            if (out?.prunedXrefCount !== undefined) {
              /** @type {any} */ (results.orphanRag).prunedXrefCount = safeNonNegativeInt(out.prunedXrefCount);
            }
            if (out?.prunedDocumentMetaCount !== undefined) {
              /** @type {any} */ (results.orphanRag).prunedDocumentMetaCount = safeNonNegativeInt(out.prunedDocumentMetaCount);
            }
            if (out?.prunedNodeCount !== undefined) {
              /** @type {any} */ (results.orphanRag).prunedNodeCount = safeNonNegativeInt(out.prunedNodeCount);
            }
          } catch (error) {
            results.orphanRag.errors.push(toErrorMessage(error));
          }
        }
      }

      // 2. 被 MinerU 取代的双源 pdf-text 回收（严格传递 pausedPaperIds，遵循 ADR-0003）
      if (results.supersededPdfText.requested) {
        if (!ragAvailable || typeof ragStore.reclaimSupersededPdfText !== 'function') {
          results.supersededPdfText.skipped = true;
          results.supersededPdfText.reason = 'rag_unavailable';
        } else {
          try {
            const out = await Promise.resolve(ragStore.reclaimSupersededPdfText({
              dryRun: isDryRun,
              pausedPaperIds,
            }));
            results.supersededPdfText.executed = !isDryRun;
            results.supersededPdfText.itemCount = safeNonNegativeInt(out?.reclaimedCount ?? out?.reclaimedPapers?.length);
            results.supersededPdfText.reclaimableBytes = safeNonNegativeInt(out?.estimatedReclaimableBytes);
            results.supersededPdfText.freedBytes = isDryRun ? 0 : safeNonNegativeInt(out?.freedBytes);
            skippedPausedPapers += safeNonNegativeInt(out?.skippedPausedCount ?? out?.skippedPausedPapers?.length);
          } catch (error) {
            results.supersededPdfText.errors.push(toErrorMessage(error));
          }
        }
      }

      // 3. MinerU 缓存治理（调试/原版 PDF、冗余 JSON、未引用图片、已删论文缓存目录）
      const wantsMineru =
        results.mineruDebugPdfs.requested
        || results.mineruRedundantJson.requested
        || results.mineruUnreferencedImages.requested
        || results.mineruDeletedPaperCaches.requested;
      if (wantsMineru) {
        const effectiveCacheRoot = resolveEffectiveMineruCacheRoot({ appPaths, appSettings });
        try {
          const mineruOut = await reclaimMineruCache({
            rootDir: effectiveCacheRoot,
            activePapers,
            dryRun: isDryRun,
            actions: {
              debugPdfs: results.mineruDebugPdfs.requested,
              redundantJson: results.mineruRedundantJson.requested,
              unreferencedImages: results.mineruUnreferencedImages.requested,
              deletedPaperCaches: results.mineruDeletedPaperCaches.requested,
            },
            assertWritable: assertAllowedCacheDirectory,
          });
          results.mineruDebugPdfs = mineruOut.actions.mineruDebugPdfs;
          results.mineruRedundantJson = mineruOut.actions.mineruRedundantJson;
          results.mineruUnreferencedImages = mineruOut.actions.mineruUnreferencedImages;
          results.mineruDeletedPaperCaches = mineruOut.actions.mineruDeletedPaperCaches;
        } catch (error) {
          const message = toErrorMessage(error);
          for (const key of ['mineruDebugPdfs', 'mineruRedundantJson', 'mineruUnreferencedImages', 'mineruDeletedPaperCaches']) {
            if (results[key].requested) results[key].errors.push(message);
          }
        }
      }

      // 4. 可选离线 int8 向量标量量化（零 API 费用，用户显式勾选才执行）
      if (results.quantizeInt8.requested) {
        if (!ragAvailable || typeof ragStore.migrateVectorQuantization !== 'function') {
          results.quantizeInt8.skipped = true;
          results.quantizeInt8.reason = 'rag_unavailable';
        } else {
          try {
            const out = await Promise.resolve(ragStore.migrateVectorQuantization({
              targetQuantization: 'int8',
              dryRun: isDryRun,
              vacuum: !results.compactRag.requested,
            }));
            results.quantizeInt8.executed = !isDryRun;
            results.quantizeInt8.itemCount = safeNonNegativeInt(out?.migratedRows);
            results.quantizeInt8.reclaimableBytes = safeNonNegativeInt(out?.estimatedSavingsBytes);
            results.quantizeInt8.freedBytes = isDryRun ? 0 : safeNonNegativeInt(out?.freedBytes);
            if (!isDryRun && results.quantizeInt8.itemCount === 0 && Array.isArray(out?.skippedDimensions) && out.skippedDimensions.length > 0) {
              results.quantizeInt8.skipped = true;
              results.quantizeInt8.reason = 'already_int8';
            }
          } catch (error) {
            results.quantizeInt8.errors.push(toErrorMessage(error));
          }
        }
      }

      // 5. RAG 向量表重排与 VACUUM 压实（在删除/量化之后运行，一次回收空闲页与稀疏空洞）
      if (results.compactRag.requested) {
        if (!ragAvailable || typeof ragStore.compactStorage !== 'function') {
          results.compactRag.skipped = true;
          results.compactRag.reason = 'rag_unavailable';
        } else {
          try {
            let estimatedCompactBytes = 0;
            if (isDryRun && typeof ragStore.storageStats === 'function') {
              const stats = await Promise.resolve(ragStore.storageStats({ activePaperIds, pausedPaperIds, topN: 1 }));
              estimatedCompactBytes = safeNonNegativeInt(stats?.sparseHoleBytes) + safeNonNegativeInt(stats?.freelistBytes);
            }
            const out = await Promise.resolve(ragStore.compactStorage({
              dryRun: isDryRun,
              force: req.forceCompact === true,
            }));
            const tables = Array.isArray(out?.tables) ? out.tables : [];
            const activeTableCount = tables.filter((table) => table && table.skipped !== true).length;
            results.compactRag.executed = !isDryRun;
            results.compactRag.skipped = Boolean(out?.skipped);
            results.compactRag.reason = out?.skipped ? 'below_threshold' : null;
            results.compactRag.itemCount = activeTableCount;
            const reportedDelta = Math.max(0, safeNonNegativeInt(out?.beforeBytes) - safeNonNegativeInt(out?.afterBytes));
            results.compactRag.reclaimableBytes = isDryRun
              ? Math.max(estimatedCompactBytes, safeNonNegativeInt(out?.freedBytes), reportedDelta)
              : Math.max(safeNonNegativeInt(out?.freedBytes), reportedDelta);
            results.compactRag.freedBytes = isDryRun
              ? 0
              : Math.max(safeNonNegativeInt(out?.freedBytes), reportedDelta);
          } catch (error) {
            results.compactRag.errors.push(toErrorMessage(error));
          }
        }
      }

      const actionList = Object.values(results);
      const totalReclaimableBytes = actionList.reduce((sum, entry) => sum + entry.reclaimableBytes, 0);
      const totalFreedBytes = actionList.reduce((sum, entry) => sum + entry.freedBytes, 0);
      const errors = actionList.flatMap((entry) => entry.errors);

      const auditAfter = !isDryRun
        ? await buildStorageAuditSummary({ topN: 10, includeTopPapers: true }).catch(() => null)
        : null;

      return {
        dryRun: isDryRun,
        completedAt: Date.now(),
        pausedProtection: {
          enforced: true,
          pausedPaperCount: pausedPaperIds.length,
          skippedPausedPapers,
        },
        totalReclaimableBytes,
        totalFreedBytes,
        actions: results,
        errors,
        ...(auditAfter ? { auditAfter } : {}),
      };
    },
  };
}

module.exports = {
  GOVERNANCE_SNAPSHOT_BATCH_SIZE,
  combineTopPapers,
  createStorageGovernanceCommands,
  loadActivePapersForGovernance,
  normalizeRagAuditSection,
  readRagChunkXrefCountSafe,
  readRagLongDocStructureCountsSafe,
};
