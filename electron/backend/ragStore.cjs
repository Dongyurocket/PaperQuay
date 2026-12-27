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
    : schema.initializeFtsSchema(db, {
      disabled: options.disableFts === true,
      autoSchedule: options.deferFtsRebuild !== true,
    });
  let vectorBackfillClosed = readOnly;
  const resolveRerankConfig = retrieval.createRerankConfigResolver(appPaths, options);
  const rerankCallOptions = {
    ...(resolveRerankConfig ? { resolveRerankConfig } : {}),
    ...(typeof options.rerankFetchImpl === 'function' ? { fetchImpl: options.rerankFetchImpl } : {}),
    ...(typeof options.rerankChatRequestImpl === 'function' ? { chatRequestImpl: options.rerankChatRequestImpl } : {}),
  };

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
      schema.cancelBackgroundFtsRebuild(db);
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
    upsertDocumentStructure(request) { return indexing.upsertDocumentStructure(db, request); },
    setDocumentLongDocOverride(request) { return indexing.setDocumentLongDocOverride(db, request); },
    saveNodeSummary(request) { return indexing.saveNodeSummary(db, request); },
    saveDocumentOverview(request) { return indexing.saveDocumentOverview(db, request); },
    getDocumentStructureMeta(request) { return retrieval.getDocumentStructureMeta(db, request); },
    getDocumentOutlineTree(request) { return retrieval.getDocumentOutlineTree(db, request); },
    readDocumentSection(request) { return retrieval.readDocumentSection(db, request); },
    searchNodeSummaries(request) { return retrieval.searchNodeSummaries(db, request); },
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
      return indexing.compactStorage(db, appPaths.ragDatabasePath, compactOptions);
    },
    migrateVectorQuantization(migrateOptions = {}) {
      return indexing.migrateVectorQuantization(db, appPaths.ragDatabasePath, migrateOptions);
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
      if (request?.rerank && (request.rerank.enabled === true || request.rerank.llmFallbackEnabled === true)) {
        return retrieval.retrieveDocumentChunksWithRerank(db, request, ftsAvailable, rerankCallOptions);
      }
      return retrieval.retrieveDocumentChunks(db, request, ftsAvailable);
    },
    retrieveDocumentChunksWithRerank(request, callOptions = {}) {
      return retrieval.retrieveDocumentChunksWithRerank(db, request, ftsAvailable, {
        ...rerankCallOptions,
        ...(callOptions && typeof callOptions === 'object' ? callOptions : {}),
      });
    },
    expandPostRerankContext(request) {
      return retrieval.expandPostRerankContext(db, request);
    },
    retrieveKeywordChunks(request) {
      return retrieval.retrieveKeywordChunks(db, request, ftsAvailable);
    },
    drainBackgroundFtsRebuild(rebuildOptions = {}) {
      if (readOnly) {
        const status = schema.getFtsRebuildStatus(db);
        return { done: !status.pending, batches: 0, totalProcessed: 0, status };
      }
      return schema.drainBackgroundFtsRebuild(db, rebuildOptions);
    },
    stepBackgroundFtsRebuild(rebuildOptions = {}) {
      if (readOnly) {
        const status = schema.getFtsRebuildStatus(db);
        return {
          done: !status.pending,
          processed: 0,
          totalProcessed: status.processed,
          total: status.total,
          cursor: status.cursor,
          pending: status.pending,
        };
      }
      return schema.stepBackgroundFtsRebuild(db, rebuildOptions);
    },
    getFtsRebuildStatus() {
      return schema.getFtsRebuildStatus(db);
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

      schema.cancelBackgroundFtsRebuild(db);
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
        ftsAvailable = schema.initializeFtsSchema(db, {
          disabled: options.disableFts === true,
          autoSchedule: options.deferFtsRebuild !== true,
        });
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
