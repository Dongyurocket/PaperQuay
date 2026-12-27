const fsp = require('node:fs/promises');
const path = require('node:path');
const { toError } = require('./utils.cjs');
const { buildFtsMatchQuery } = require('../../src/shared/ragQueryUtils.cjs');
const { rrfFuse } = require('../shared/ragSearch.cjs');
const schema = require('./rag/schema.cjs');
const indexing = require('./rag/indexing.cjs');
const retrieval = require('./rag/retrieval.cjs');
const runs = require('./rag/runs.cjs');

function createRagStore(appPaths, options = {}) {
  if (!appPaths?.ragDatabasePath) {
    throw new Error('ragDatabasePath is required');
  }

  const readOnly = options.readOnly === true;
  let db = readOnly
    ? schema.openReadOnlyDatabase(appPaths.ragDatabasePath)
    : schema.openDatabase(appPaths.ragDatabasePath, {
      deferVectorBackfill: options.deferVectorBackfill === true,
    }, { backfillDocumentVectors: indexing.backfillDocumentVectors });
  let ftsAvailable = readOnly
    ? Boolean(
      options.disableFts !== true &&
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(schema.FTS_TABLE_NAME),
    )
    : schema.initializeFtsSchema(db, { disabled: options.disableFts === true });
  let vectorBackfillClosed = readOnly;

  if (!readOnly && options.skipOrphanStagingCleanup !== true) {
    indexing.cleanupOrphanStaging(db);
  }

  function scheduleVectorBackfill() {
    if (readOnly) return;
    const timer = setImmediate(() => {
      if (vectorBackfillClosed || !db.isOpen) {
        return;
      }

      try {
        const step = indexing.stepDocumentVectorBackfill(db, 8);
        if (!step.done) {
          scheduleVectorBackfill();
        }
      } catch (error) {
        console.warn('[paperquay] RAG document vector backfill paused.', toError(error));
      }
    });

    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  }

  if (!readOnly && !schema.readStoreMeta(db, schema.VECTOR_BACKFILL_META_KEY) && options.deferVectorBackfill !== true) {
    scheduleVectorBackfill();
  }

  return {
    appendAgentRunEvent(request) {
      return runs.appendAgentRunEvent(db, request);
    },
    clearAgentHistory() {
      return runs.clearAgentHistory(db);
    },
    close() {
      vectorBackfillClosed = true;
      if (db.isOpen) {
        db.close();
      }
    },
    createAgentRun(request) {
      return runs.createAgentRun(db, request);
    },
    finalizeDocumentIndex(request) {
      return indexing.finalizeDocumentIndex(db, request);
    },
    finishAgentRun(request) {
      return runs.finishAgentRun(db, request);
    },
    getAgentRun(request) {
      return runs.getAgentRun(db, request);
    },
    getAgentRunEvents(request) {
      return runs.getAgentRunEvents(db, request);
    },
    getChunkContext(request) {
      return retrieval.getChunkContext(db, request);
    },
    getDocumentIndexStatus(request) {
      return indexing.getDocumentIndexStatus(db, request);
    },
    stepVectorBackfill(limit = 8) {
      return indexing.stepDocumentVectorBackfill(db, limit);
    },
    vectorBackfillStatus() {
      return indexing.documentVectorBackfillStatus(db);
    },
    indexDocument(request) {
      return indexing.indexDocument(db, request);
    },
    indexDocumentLexical(request) {
      return indexing.indexDocumentLexical(db, request);
    },
    attachChunkVectors(request) {
      return indexing.attachChunkVectors(db, request);
    },
    isFtsAvailable() {
      return ftsAvailable;
    },
    listAgentRunUsageBySession(request) {
      return runs.listAgentRunUsageBySession(db, request);
    },
    listDocumentSimilarities(request) {
      return retrieval.listDocumentSimilarities(db, request);
    },
    listIndexedChunkIds(request) {
      return indexing.listIndexedChunkIds(db, request);
    },
    listIndexStatuses() {
      return indexing.listIndexStatuses(db);
    },
    prepareStagedRebuild(request) {
      return indexing.prepareStagedRebuild(db, request);
    },
    stageReusedChunks(request) {
      return indexing.stageReusedChunks(db, request);
    },
    stageEmbeddedChunks(request) {
      return indexing.stageEmbeddedChunks(db, request);
    },
    commitStagedRebuild(request) {
      return indexing.commitStagedRebuild(db, request);
    },
    failStagedRebuild(request) {
      return indexing.failStagedRebuild(db, request);
    },
    discardStagedRebuild(request) {
      return indexing.discardStagedRebuild(db, request);
    },
    stampIndexExtractorVersion(request) {
      return indexing.stampIndexExtractorVersion(db, request);
    },
    storageStats(statsOptions = {}) {
      return indexing.computeDetailedStorageStats(db, appPaths.ragDatabasePath, statsOptions);
    },
    reclaimSupersededPdfText(reclaimOptions = {}) {
      return indexing.reclaimSupersededPdfText(db, reclaimOptions);
    },
    pruneOrphanRagIndexes(pruneOptions = {}) {
      return indexing.pruneOrphanRagIndexes(db, pruneOptions);
    },
    compactStorage(compactOptions = {}) {
      const dryRun = compactOptions?.dryRun === true;
      const force = compactOptions?.force === true;
      const skipVacuum = compactOptions?.skipVacuum === true;
      const beforeMain = schema.getFileSizeSafe(appPaths.ragDatabasePath);
      const beforeWal = schema.getFileSizeSafe(`${appPaths.ragDatabasePath}-wal`) +
        schema.getFileSizeSafe(`${appPaths.ragDatabasePath}-shm`);
      const before = beforeMain + beforeWal;
      const pageSize = Number(db.prepare('PRAGMA page_size').get()?.page_size) || 0;
      const freelistBytes = pageSize * (Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count) || 0);
      const dimensions = schema.knownVectorDimensions(db);

      if (!dryRun && compactOptions?.skipDiskSpaceCheck !== true) {
        const multiplier = Number.isFinite(Number(compactOptions?.minFreeBytesMultiplier))
          ? Math.max(0.5, Number(compactOptions.minFreeBytesMultiplier))
          : schema.DEFAULT_COMPACT_FREE_SPACE_MULTIPLIER;
        const requiredBytes = Math.ceil(beforeMain * multiplier);
        schema.assertSufficientDiskSpaceForCompaction(appPaths.ragDatabasePath, requiredBytes, compactOptions);
      }

      const tables = [];
      let anyRepacked = false;
      for (const dimension of dimensions) {
        const tableResult = schema.compactVectorTable(db, dimension, {
          ...compactOptions,
          // Disk headroom already checked once for the full compaction + VACUUM above.
          skipDiskSpaceCheck: true,
        });
        tables.push(tableResult);
        if (!tableResult.skipped) anyRepacked = true;
      }

      const shouldVacuum = !dryRun && !skipVacuum && (force || anyRepacked || freelistBytes > 0 || beforeWal > 0);
      if (shouldVacuum) {
        schema.compactDatabase(db);
      }

      const afterMain = schema.getFileSizeSafe(appPaths.ragDatabasePath);
      const afterWal = schema.getFileSizeSafe(`${appPaths.ragDatabasePath}-wal`) +
        schema.getFileSizeSafe(`${appPaths.ragDatabasePath}-shm`);
      const after = dryRun ? before : (afterMain + afterWal);
      const skipped = !anyRepacked && !shouldVacuum;

      return {
        dryRun,
        beforeBytes: before,
        afterBytes: after,
        freedBytes: Math.max(0, before - after),
        skipped,
        tables,
      };
    },
    migrateVectorQuantization(migrateOptions = {}) {
      const targetQuantization = schema.normalizeVectorQuantization(
        migrateOptions?.targetQuantization,
        'int8',
      );
      const dryRun = migrateOptions?.dryRun === true;
      const vacuum = migrateOptions?.vacuum !== false;
      const beforeMain = schema.getFileSizeSafe(appPaths.ragDatabasePath);
      const beforeWal = schema.getFileSizeSafe(`${appPaths.ragDatabasePath}-wal`) +
        schema.getFileSizeSafe(`${appPaths.ragDatabasePath}-shm`);
      const before = beforeMain + beforeWal;
      const knownDims = schema.knownVectorDimensions(db);
      const requestedDims = Array.isArray(migrateOptions?.dimensions) && migrateOptions.dimensions.length > 0
        ? migrateOptions.dimensions.map(schema.normalizeVectorDimension).filter((dim) => knownDims.includes(dim))
        : knownDims;

      let estimatedSavingsBytes = 0;
      let needsWork = false;
      const planTables = [];
      for (const dim of requestedDims) {
        const sparsity = schema.inspectVectorTableSparsity(db, dim);
        const alreadyTarget = sparsity.quantization === targetQuantization;
        if (!alreadyTarget) {
          needsWork = true;
          if (sparsity.quantization === 'float32' && targetQuantization === 'int8') {
            estimatedSavingsBytes += sparsity.liveSlots * dim * 3;
          }
        }
        planTables.push({ dim, sparsity, alreadyTarget });
      }

      if (dryRun) {
        return {
          dryRun: true,
          targetQuantization,
          migratedDimensions: planTables.filter((item) => !item.alreadyTarget).map((item) => item.dim),
          skippedDimensions: planTables.filter((item) => item.alreadyTarget).map((item) => item.dim),
          migratedRows: planTables.reduce((sum, item) => sum + (item.alreadyTarget ? 0 : item.sparsity.liveSlots), 0),
          beforeBytes: before,
          afterBytes: before,
          estimatedSavingsBytes,
          freedBytes: 0,
          tables: planTables.map((item) => ({
            dimension: item.dim,
            fromQuantization: item.sparsity.quantization,
            toQuantization: targetQuantization,
            skipped: item.alreadyTarget,
            rows: item.alreadyTarget ? 0 : item.sparsity.liveSlots,
          })),
        };
      }

      if (needsWork && migrateOptions?.skipDiskSpaceCheck !== true) {
        const multiplier = Number.isFinite(Number(migrateOptions?.minFreeBytesMultiplier))
          ? Math.max(0.5, Number(migrateOptions.minFreeBytesMultiplier))
          : schema.DEFAULT_COMPACT_FREE_SPACE_MULTIPLIER;
        schema.assertSufficientDiskSpaceForCompaction(
          appPaths.ragDatabasePath,
          Math.ceil(beforeMain * multiplier),
          migrateOptions,
        );
      }

      const migratedDimensions = [];
      const skippedDimensions = [];
      const tables = [];
      let migratedRows = 0;

      for (const item of planTables) {
        if (item.alreadyTarget) {
          skippedDimensions.push(item.dim);
          tables.push({
            dimension: item.dim,
            fromQuantization: item.sparsity.quantization,
            toQuantization: targetQuantization,
            skipped: true,
            rows: 0,
          });
          continue;
        }
        const result = schema.compactVectorTable(db, item.dim, {
          ...migrateOptions,
          targetQuantization,
          force: true,
          skipDiskSpaceCheck: true,
        });
        migratedDimensions.push(item.dim);
        migratedRows += result.rows;
        tables.push({
          dimension: item.dim,
          fromQuantization: item.sparsity.quantization,
          toQuantization: targetQuantization,
          skipped: false,
          rows: result.rows,
        });
      }

      if (!Array.isArray(migrateOptions?.dimensions) || migrateOptions.dimensions.length === 0) {
        schema.writeStoreMeta(db, schema.DEFAULT_QUANTIZATION_META_KEY, targetQuantization);
      }

      if (vacuum && migratedDimensions.length > 0) {
        schema.compactDatabase(db);
      }

      const after = schema.getFileSizeSafe(appPaths.ragDatabasePath) +
        schema.getFileSizeSafe(`${appPaths.ragDatabasePath}-wal`) +
        schema.getFileSizeSafe(`${appPaths.ragDatabasePath}-shm`);

      return {
        dryRun: false,
        targetQuantization,
        migratedDimensions,
        skippedDimensions,
        migratedRows,
        beforeBytes: before,
        afterBytes: after,
        estimatedSavingsBytes,
        freedBytes: Math.max(0, before - after),
        tables,
      };
    },
    listInterruptedAgentRuns(request) {
      return runs.listInterruptedAgentRuns(db, request);
    },
    migrateFromLibraryRagIndexes(ragIndexes) {
      return indexing.migrateFromLibraryRagIndexes(db, ragIndexes);
    },
    reportFailure(request) {
      return indexing.reportFailure(db, request);
    },
    retrieveDocumentChunks(request) {
      return retrieval.retrieveDocumentChunks(db, request, ftsAvailable);
    },
    retrieveKeywordChunks(request) {
      return retrieval.retrieveKeywordChunks(db, request, ftsAvailable);
    },
    readDocumentPages(request) {
      return retrieval.readDocumentPages(db, request);
    },
    retrieveNoteVectors(request) {
      return retrieval.retrieveNoteVectors(db, request);
    },
    removeNoteIndex(request) {
      return indexing.removeNoteIndex(db, request);
    },
    removeDocumentIndex(request) {
      return indexing.removeDocumentIndex(db, request);
    },
    snapshotTo(targetPath) {
      return schema.snapshotTo(db, targetPath);
    },
    async replaceWithSnapshot(snapshotPath) {
      const replacementPath = `${appPaths.ragDatabasePath}.restore-${Date.now()}.tmp`;
      await fsp.mkdir(path.dirname(appPaths.ragDatabasePath), { recursive: true });
      await fsp.copyFile(snapshotPath, replacementPath);

      if (db.isOpen) db.close();

      try {
        await fsp.rm(appPaths.ragDatabasePath, { force: true });
        await fsp.rm(`${appPaths.ragDatabasePath}-wal`, { force: true });
        await fsp.rm(`${appPaths.ragDatabasePath}-shm`, { force: true });
        await fsp.rename(replacementPath, appPaths.ragDatabasePath);
      } finally {
        await fsp.rm(replacementPath, { force: true }).catch(() => {});
        db = schema.openDatabase(appPaths.ragDatabasePath, {
          deferVectorBackfill: options.deferVectorBackfill === true,
        }, { backfillDocumentVectors: indexing.backfillDocumentVectors });
        ftsAvailable = schema.initializeFtsSchema(db, { disabled: options.disableFts === true });
        if (options.skipOrphanStagingCleanup !== true) {
          indexing.cleanupOrphanStaging(db);
        }
        if (!schema.readStoreMeta(db, schema.VECTOR_BACKFILL_META_KEY) && options.deferVectorBackfill !== true) {
          scheduleVectorBackfill();
        }
      }
    },
  };
}

module.exports = { buildFtsMatchQuery, createRagStore, rrfFuse };
