const { toError } = require('./textUtils.cjs');
const { buildFtsMatchQuery } = require('../../src/shared/ragQueryUtils.cjs');
const { rrfFuse } = require('../shared/ragSearch.cjs');
const schema = require('./rag/schema.cjs');
const indexing = require('./rag/indexing.cjs');
const retrieval = require('./rag/retrieval.cjs');
const { canonicalPaperId, paperIdCandidates } = require('../../src/shared/paperIdentity.cjs');
const { createSourceBarrier, blockedSince } = require('./rag/sourceBarrier.cjs');
const runs = require('./rag/runs.cjs');
const { replaceRagDatabaseWithSnapshot } = require('./rag/snapshotReplace.cjs');

function createRagStore(appPaths, options = {}) {
  if (!appPaths?.ragDatabasePath) {
    throw new Error('ragDatabasePath is required');
  }

  const readOnly = options.readOnly === true;
  let db;
  const barrier = createSourceBarrier(appPaths, () => db);
  const backfillDocumentVectors = (connection) => indexing.backfillDocumentVectors(connection, barrier);
  db = readOnly
    ? schema.openReadOnlyDatabase(appPaths.ragDatabasePath)
    : schema.openDatabase(appPaths.ragDatabasePath, {
      deferVectorBackfill: options.deferVectorBackfill === true,
    }, { backfillDocumentVectors });

  function hidden(request, snapshot = barrier.snapshot(request)) {
    return request?.sourceType !== 'note' && snapshot.blocked.has(canonicalPaperId(request?.documentKey));
  }

  function prepareRerankRetrieval(request) {
    const before = barrier.snapshot(request);
    const prepared = retrieval.prepareRerankRetrievalCandidates(db, barrier.scoped(request, before), ftsAvailable);
    return {
      prepared,
      barrierSnapshot: { blocked: [...before.blocked], revisions: [...before.revisions.entries()] },
    };
  }

  function finalizeRerankRetrieval({ prepared, rerankOutcome, request, barrierSnapshot }) {
    const before = {
      blocked: new Set(Array.isArray(barrierSnapshot?.blocked) ? barrierSnapshot.blocked : []),
      revisions: new Map(Array.isArray(barrierSnapshot?.revisions) ? barrierSnapshot.revisions : []),
    };
    const blocked = blockedSince(before, barrier.snapshot(request));
    const effectiveExcluded = new Set(Array.isArray(prepared?.excludedDocumentKeys) ? prepared.excludedDocumentKeys : []);
    for (const id of blocked) {
      for (const key of paperIdCandidates(id)) effectiveExcluded.add(key);
    }
    const finalPrepared = { ...(prepared && typeof prepared === 'object' ? prepared : {}), excludedDocumentKeys: [...effectiveExcluded] };
    const response = retrieval.finalizeRerankRetrievalResults(db, finalPrepared, rerankOutcome, request);
    const visible = (row) => row.sourceType === 'note' || !blocked.has(canonicalPaperId(row.documentKey));
    return Array.isArray(response) ? response.filter(visible) : { ...response, results: response.results.filter(visible) };
  }

  async function rerank(request, config) {
    const step1 = prepareRerankRetrieval(request);
    if (step1.prepared.empty) return step1.prepared.emptyResponse;
    const rerankOutcome = await retrieval.executeRerankCandidatesAsync(step1.prepared, request, config);
    return finalizeRerankRetrieval({ prepared: step1.prepared, rerankOutcome, request, barrierSnapshot: step1.barrierSnapshot });
  }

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
        const step = indexing.stepDocumentVectorBackfill(db, 8, barrier);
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

  const storeApi = {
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
      return barrier.write('finalizeDocumentIndex', request, () => indexing.finalizeDocumentIndex(db, request));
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
      return barrier.read(request, (scoped) => retrieval.getChunkContext(db, scoped));
    },
    getDocumentIndexStatus(request) {
      if (request?.checkSource === true) barrier.check(request);
      const before = barrier.snapshot(request);
      if (hidden(request, before)) return null;
      const status = indexing.getDocumentIndexStatus(db, request);
      if (!status || request?.sourceType === 'note') return status;
      const blocked = blockedSince(before, barrier.snapshot(request));
      return blocked.has(canonicalPaperId(request?.documentKey)) ? null : status;
    },
    upsertDocumentStructure(request) {
      return barrier.write('upsertDocumentStructure', request, () => indexing.upsertDocumentStructure(db, request));
    },
    setDocumentLongDocOverride(request) {
      return barrier.write('setDocumentLongDocOverride', request, () => indexing.setDocumentLongDocOverride(db, request));
    },
    saveNodeSummary(request) {
      return barrier.write('saveNodeSummary', request, () => indexing.saveNodeSummary(db, request));
    },
    saveDocumentOverview(request) {
      return barrier.write('saveDocumentOverview', request, () => indexing.saveDocumentOverview(db, request));
    },
    getDocumentStructureMeta(request) {
      return barrier.read(request, (scoped) => retrieval.getDocumentStructureMeta(db, scoped));
    },
    getDocumentOutlineTree(request) {
      const { result: tree, snapshot } = barrier.readWithSnapshot(
        request,
        (scoped) => retrieval.getDocumentOutlineTree(db, scoped),
      );
      const revision = snapshot.revisions.get(canonicalPaperId(request.documentKey));
      return revision == null ? tree : { ...tree, sourceRevision: revision };
    },
    readDocumentSection(request) {
      return barrier.read(request, (scoped) => retrieval.readDocumentSection(db, scoped));
    },
    searchNodeSummaries(request) {
      return barrier.read(request, (scoped) => retrieval.searchNodeSummaries(db, scoped));
    },
    stepVectorBackfill(limit = 8) {
      return indexing.stepDocumentVectorBackfill(db, limit, barrier);
    },
    vectorBackfillStatus() {
      return indexing.documentVectorBackfillStatus(db);
    },
    indexDocument(request) {
      return barrier.write('indexDocument', request, () => indexing.indexDocument(db, request));
    },
    indexDocumentLexical(request) {
      return barrier.write('indexDocumentLexical', request, () => indexing.indexDocumentLexical(db, request));
    },
    attachChunkVectors(request) {
      return barrier.write('attachChunkVectors', request, () => indexing.attachChunkVectors(db, request));
    },
    isFtsAvailable() {
      return ftsAvailable;
    },
    listAgentRunUsageBySession(request) {
      return runs.listAgentRunUsageBySession(db, request);
    },
    listDocumentSimilarities(request) {
      return barrier.read(request, (scoped) => retrieval.listDocumentSimilarities(db, scoped));
    },
    listIndexedChunkIds(request) {
      const before = barrier.snapshot(request);
      if (hidden(request, before)) return [];
      const ids = indexing.listIndexedChunkIds(db, request);
      if (!ids.length || request?.sourceType === 'note') return ids;
      const blocked = blockedSince(before, barrier.snapshot(request));
      return blocked.has(canonicalPaperId(request?.documentKey)) ? [] : ids;
    },
    listIndexStatuses() {
      const before = barrier.snapshot();
      const rows = indexing.listIndexStatuses(db);
      const blocked = blockedSince(before, barrier.snapshot());
      return rows.filter((row) => row?.sourceType === 'note' || !blocked.has(canonicalPaperId(row?.documentKey)));
    },
    prepareStagedRebuild(request) {
      return barrier.write('prepareStagedRebuild', request, () => indexing.prepareStagedRebuild(db, request));
    },
    stageReusedChunks(request) {
      return barrier.write('stageReusedChunks', request, () => indexing.stageReusedChunks(db, request));
    },
    stageEmbeddedChunks(request) {
      return barrier.write('stageEmbeddedChunks', request, () => indexing.stageEmbeddedChunks(db, request));
    },
    commitStagedRebuild(request) {
      return barrier.write('commitStagedRebuild', request, () => indexing.commitStagedRebuild(db, request));
    },
    failStagedRebuild(request) {
      return barrier.write('failStagedRebuild', request, () => indexing.failStagedRebuild(db, request));
    },
    discardStagedRebuild(request) {
      if (!request.sourceType) return indexing.discardStagedRebuild(db, request);
      return barrier.write('discardStagedRebuild', request, () => indexing.discardStagedRebuild(db, request));
    },
    stampIndexExtractorVersion(request) {
      return barrier.write('stampIndexExtractorVersion', request, () => indexing.stampIndexExtractorVersion(db, request));
    },
    storageStats(statsOptions = {}) {
      return indexing.computeDetailedStorageStats(db, appPaths.ragDatabasePath, statsOptions);
    },
    reclaimSupersededPdfText(reclaimOptions = {}) {
      const blocked = barrier.snapshot().blocked;
      const pausedPaperIds = [
        ...(Array.isArray(reclaimOptions?.pausedPaperIds) ? reclaimOptions.pausedPaperIds : []),
        ...blocked,
      ];
      return indexing.reclaimSupersededPdfText(db, { ...reclaimOptions, pausedPaperIds });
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
      return indexing.migrateFromLibraryRagIndexes(db, ragIndexes, barrier);
    },
    reportFailure(request) {
      return barrier.write('reportFailure', request, () => indexing.reportFailure(db, request));
    },
    retrieveDocumentChunks(request) {
      if (request?.rerank && (request.rerank.enabled === true || request.rerank.llmFallbackEnabled === true)) {
        return rerank(request, rerankCallOptions);
      }
      return barrier.read(request, (scoped) => retrieval.retrieveDocumentChunks(db, scoped, ftsAvailable));
    },
    retrieveDocumentChunksWithRerank(request, callOptions = {}) {
      return rerank(request, {
        ...rerankCallOptions,
        ...(callOptions && typeof callOptions === 'object' ? callOptions : {}),
      });
    },
    expandPostRerankContext(request) {
      const singleDocScope = Boolean(request?.documentKey) && (
        !Array.isArray(request?.chunks)
        || request.chunks.every((chunk) => {
          const chunkId = canonicalPaperId(chunk?.documentKey || chunk?.paperId);
          return !chunkId || chunkId === canonicalPaperId(request.documentKey);
        })
      );
      const scopeRequest = singleDocScope
        ? request
        : { excludedDocumentKeys: request?.excludedDocumentKeys };
      return barrier.read(scopeRequest, (scoped) => retrieval.expandPostRerankContext(db, {
        ...(request && typeof request === 'object' ? request : {}),
        excludedDocumentKeys: scoped?.excludedDocumentKeys ?? request?.excludedDocumentKeys,
      }));
    },
    retrieveKeywordChunks(request) {
      return barrier.read(request, (scoped) => retrieval.retrieveKeywordChunks(db, scoped, ftsAvailable));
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
      return barrier.read(request, (scoped) => retrieval.readDocumentPages(db, scoped));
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
    async replaceWithSnapshot(snapshotPath, replaceOptions = {}) {
      await replaceRagDatabaseWithSnapshot({
        dbPath: appPaths.ragDatabasePath,
        snapshotPath,
        getDb: () => db,
        setDb: (opened, nextFtsAvailable) => {
          db = opened;
          ftsAvailable = nextFtsAvailable;
        },
        reopenRagDb: () => {
          const opened = schema.openDatabase(appPaths.ragDatabasePath, {
            deferVectorBackfill: options.deferVectorBackfill === true,
          }, { backfillDocumentVectors });
          const nextFtsAvailable = schema.initializeFtsSchema(opened, {
            disabled: options.disableFts === true,
            autoSchedule: options.deferFtsRebuild !== true,
          });
          if (options.skipOrphanStagingCleanup !== true) {
            indexing.cleanupOrphanStaging(opened);
          }
          return { opened, nextFtsAvailable };
        },
        cancelBackgroundFtsRebuild: schema.cancelBackgroundFtsRebuild,
        snapshotTo: schema.snapshotTo,
        onReopened: (opened) => {
          if (!schema.readStoreMeta(opened, schema.VECTOR_BACKFILL_META_KEY) && options.deferVectorBackfill !== true) {
            scheduleVectorBackfill();
          }
        },
        replaceOptions,
      });
    },
  };

  // Internal 3-step decoupled rerank primitives for ragWorker.cjs / ragWorkerHost.cjs.
  // Kept non-enumerable so public ragStore method keys stay 1:1 with createUnavailableRagStore().
  Object.defineProperties(storeApi, {
    prepareRerankRetrieval: {
      value: prepareRerankRetrieval,
      enumerable: false,
    },
    finalizeRerankRetrieval: {
      value: finalizeRerankRetrieval,
      enumerable: false,
    },
  });

  return storeApi;
}

module.exports = { buildFtsMatchQuery, createRagStore, rrfFuse };
