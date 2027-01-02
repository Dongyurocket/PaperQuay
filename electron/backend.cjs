const path = require('node:path');
const { createAiCommands } = require('./backend/aiCommands.cjs');
const { createAppSettingsCommands } = require('./backend/appSettingsCommands.cjs');
const { createAppSettingsStore, migrateLegacyOpenAlexApiKey } = require('./backend/appSettings.cjs');
const { createBackupCommands } = require('./backend/backupCommands.cjs');
const { cleanupLegacyBackupSettings } = require('./backend/legacyBackupCleanup.cjs');
const { createAppPaths, createLibraryStore } = require('./backend/libraryStore.cjs');
const { createFileCommands } = require('./backend/fileCommands.cjs');
const { createIntegrationCommands } = require('./backend/integrationCommands.cjs');
const { createKnowledgeGraphCommands } = require('./backend/knowledgeGraphCommands.cjs');
const { createGraphSnapshotCache, GRAPH_INVALIDATING_COMMANDS } = require('./backend/graphSnapshotCache.cjs');
const { invalidateAttachmentAvailability } = require('./backend/libraryAttachmentAvailability.cjs');
const { createLibraryCommands } = require('./backend/libraryCommands.cjs');
const {
  cancelLibraryBackfillAuthorAffiliations,
  cancelLibraryFetchAllReferences,
} = require('./backend/libraryMetadata.cjs');
const {
  createMcpClientConfigCommands,
  previewMcpClientSync,
  runMcpHealthProbe,
  syncBundledSkills,
  syncMcpClientConfigs,
  updateCliPathRegistration,
} = require('./backend/mcpClientConfig.cjs');
const {
  calibrateMineruProcessingStatuses,
  createMineruCacheCommands,
  syncPaperProcessingStatusForCacheDir,
} = require('./backend/mineruCacheCommands.cjs');
const { createParseEditCommands } = require('./backend/parseEditCommands.cjs');
const { createStorageGovernanceCommands } = require('./backend/storageGovernanceCommands.cjs');
const { createNoteExportCommands } = require('./backend/noteExportCommands.cjs');
const { createNoteCommands } = require('./backend/noteCommands.cjs');
const { createNoteStore } = require('./backend/noteStore.cjs');
const { createNoteVault } = require('./backend/noteVault.cjs');
const { createPdfMetadataCommands } = require('./backend/pdfMetadataCommands.cjs');
const { createPdfAttachmentHistoryCommands } = require('./backend/pdfAttachmentHistory.cjs');
const { createPdfCandidateSourceCommands } = require('./backend/pdfCandidateSources.cjs');
const { createQaSessionCommands } = require('./backend/qaSessionCommands.cjs');
const { createQaSessionStore } = require('./backend/qaSessionStore.cjs');
const { createRetainPdfIntegration } = require('./backend/retainPdfIntegration.cjs');
const { cleanupRetiredAgentData } = require('./backend/agentRetiredCleanup.cjs');
const { createUpdateCommands } = require('./backend/updateCommands.cjs');
const { createPdfBookmarkStore } = require('./backend/pdfBookmarkStore.cjs');
const { createMineruReferenceExtractor } = require('./backend/mineruReferenceExtractor.cjs');
const { createLibraryMergeAndMissingRefs } = require('./backend/libraryMergeAndMissingRefs.cjs');
const { createComparisonMatrixStore } = require('./backend/comparisonMatrixStore.cjs');
const { removeDesktopRunMarker } = require('./backend/desktopRunMarker.cjs');
const { externalWriteRevisions, readExternalWriteMarker } = require('./backend/externalWriteMarker.cjs');
const { perfMark, perfMeasure } = require('./perfTrace.cjs');
const { COMMAND_SCHEMAS, validateIpcArgs, validateIpcResult } = require('./ipcCommandRegistry.cjs');
const {
  clearPaperRagIndex,
  createPaperRagLock,
  assertPaperAllowsRagIndex,
  ragIndexDocumentKey,
  setCategoryRagMembership,
  setLibraryRagMembership,
} = require('./backend/ragMembership.cjs');

function toErrorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

const RAG_STATUS_INVALIDATING_COMMANDS = new Set([
  'app_settings_patch',
  'backup_import_stage',
  'library_batch_delete_papers',
  'library_clear_paper_rag_index',
  'library_commit_attachment_change',
  'library_delete_paper',
  'library_import_pdfs',
  'library_merge_duplicate_papers',
  'library_relocate_attachment',
  'library_set_category_rag_membership',
  'library_set_rag_membership',
  'rag_attach_chunk_vectors',
  'rag_commit_staged_rebuild',
  'rag_compact_storage',
  'rag_discard_staged_rebuild',
  'rag_fail_staged_rebuild',
  'rag_finalize_document_index',
  'rag_index_document',
  'rag_index_document_lexical',
  'rag_prepare_staged_rebuild',
  'rag_report_document_index_failure',
  'rag_stage_embedded_chunks',
  'rag_stage_reused_chunks',
  'rag_stamp_extractor_version',
  'storage_reclaim',
]);

/**
 * 单一 `paperquay:invoke` 通道的调用包装（D1-14）：先查 handler，再按注册表
 * 校验 args，最后才执行。result 校验默认关闭，只在 PAPERQUAY_VALIDATE_IPC_RESULTS=1
 * 时启用，避免历史命令的宽松返回形状把线上调用变成硬失败。
 */
function createCommandInvoker(commands, context = null) {
  const plane = new Map(Object.entries(commands).map(([name, handler]) => {
    const schema = COMMAND_SCHEMAS[name];
    const invalidateGraph = GRAPH_INVALIDATING_COMMANDS.has(name)
      && (!name.startsWith('notes_') || name.startsWith('notes_folder_') || name === 'notes_vault_sync_now');
    const invalidateRagStatus = RAG_STATUS_INVALIDATING_COMMANDS.has(name);
    return [name, { handler, ragLock: schema?.ragLock, invalidateGraph, invalidateRagStatus }];
  }));
  return async function invoke(command, args, event) {
    const entry = plane.get(command);
    if (!entry || typeof entry.handler !== 'function' || !Object.hasOwn(COMMAND_SCHEMAS, command)) {
      throw new Error(`Unsupported Electron command: ${command}`);
    }

    const normalizedArgs = args ?? {};
    validateIpcArgs(command, normalizedArgs);

    const lockRequest = normalizedArgs?.request && typeof normalizedArgs.request === 'object'
      ? normalizedArgs.request
      : normalizedArgs;
    const key = context && entry.ragLock && ragIndexDocumentKey(lockRequest);
    const effectiveArgs = typeof entry.handler.prepareBeforeLock === 'function'
      ? await entry.handler.prepareBeforeLock(normalizedArgs, event)
      : normalizedArgs;
    const effectiveLockRequest = effectiveArgs?.request && typeof effectiveArgs.request === 'object'
      ? effectiveArgs.request
      : effectiveArgs;
    const execute = () => entry.handler(effectiveArgs, event);
    let result;
    try {
      result = key
        ? await context.withPaperRagLock(key, () => {
          if (entry.ragLock === 'index') assertPaperAllowsRagIndex(context.store, effectiveLockRequest);
          return execute();
        })
        : await execute();
    } finally {
      if (context && entry.invalidateRagStatus) {
        context.invalidateRagStatusCache?.();
      }
    }
    // Note mutations notify the cache through the store listener, including external writes.
    if (context && entry.invalidateGraph) {
      context.graphSnapshotCache.invalidate();
    }

    if (process.env.PAPERQUAY_VALIDATE_IPC_RESULTS === '1') {
      validateIpcResult(command, result);
    }

    return result;
  };
}

function createUnavailableRagStore(error) {
  const message = toErrorMessage(error);
  const fail = () => {
    throw new Error(`Local RAG storage is unavailable: ${message}`);
  };

  return {
    available: false,
    initializationError: message,
    appendAgentRunEvent: fail,
    cleanupStaleRunningAgentRuns() {
      return { cleanedRuns: 0, cleanedOverviews: 0, statusUsed: 'paused' };
    },
    clearAgentHistory() {
      return { runs: 0, events: 0 };
    },
    close() {},
    commitStagedRebuild: fail,
    compactStorage: fail,
    createAgentRun: fail,
    discardStagedRebuild: fail,
    drainBackgroundFtsRebuild() {
      return {
        done: true,
        batches: 0,
        totalProcessed: 0,
        status: { pending: false, cursor: 0, processed: 0, total: 0, version: '', targetVersion: '' },
      };
    },
    ensureDocumentStructure: fail,
    expandPostRerankContext: fail,
    failStagedRebuild: fail,
    finalizeDocumentIndex: fail,
    finishAgentRun: fail,
    getAgentRun: fail,
    getAgentRunEvents: fail,
    getCachedNodeSummaries() {
      return [];
    },
    attachChunkVectors: fail,
    getChunkContext: fail,
    getDocumentIndexStatus: fail,
    getDocumentOutlineTree() {
      return {
        document: null,
        nodes: [],
        totalCount: 0,
        hasMore: false,
        nextOffset: null,
        structureSource: 'synthetic',
        structureConfidence: 0,
        isLongDocument: false,
        outlinePreferred: false,
        pageCount: 0,
        docType: 'paper',
      };
    },
    getDocumentOverviewOutlinePreview(request) {
      return {
        origin: 'unavailable',
        unavailableReason: 'not_indexed',
        documentKey: typeof request?.documentKey === 'string' ? request.documentKey : '',
        sourceType: typeof request?.sourceType === 'string' ? request.sourceType : 'auto',
        sourceSignature: null,
        structureFingerprint: '',
        document: null,
        nodes: [],
        totalCount: 0,
        truncated: false,
        structureSource: 'none',
        structureConfidence: 0,
        isLongDocument: false,
        outlinePreferred: false,
        pageCount: 0,
        docType: 'paper',
      };
    },
    getDocumentStructureMeta() {
      return null;
    },
    getFtsRebuildStatus() {
      return { pending: false, cursor: 0, processed: 0, total: 0, version: '', targetVersion: '' };
    },
    indexDocument: fail,
    indexDocumentLexical: fail,
    isFtsAvailable() {
      return false;
    },
    listAgentRunUsageBySession: fail,
    listDocumentSimilarities() {
      return [];
    },
    listIndexStatuses: fail,
    listIndexedChunkIds: fail,
    listInterruptedAgentRuns: fail,
    migrateFromLibraryRagIndexes(legacyRagIndexes = {}) {
      return {
        migratedCount: 0,
        failedCount: Object.keys(legacyRagIndexes).length,
        errors: Object.keys(legacyRagIndexes).map((key) => ({ key, error: message })),
      };
    },
    prepareStagedRebuild: fail,
    pruneOrphanRagIndexes: fail,
    reclaimSupersededPdfText: fail,
    refreshDocumentStructure: fail,
    migrateVectorQuantization: fail,
    readDocumentPages(request) {
      const pageStart = Number.isInteger(request?.pageStart) ? request.pageStart : 1;
      const pageEnd = Number.isInteger(request?.pageEnd) ? request.pageEnd : pageStart;
      return {
        documentKey: typeof request?.documentKey === 'string' ? request.documentKey : '',
        pageStart,
        pageEnd,
        slices: [],
        truncated: false,
        message: `Local RAG storage is unavailable: ${message}`,
      };
    },
    readDocumentSection(request) {
      return {
        node: null,
        chunks: [],
        totalChunks: 0,
        offsetChunks: Number(request?.offsetChunks) || 0,
        nextOffsetChunks: null,
        hasMore: false,
        truncated: false,
        estimatedTokens: 0,
      };
    },
    removeDocumentIndex: fail,
    removeNoteIndex: fail,
    replaceWithSnapshot: fail,
    reportFailure: fail,
    retrieveDocumentChunks: fail,
    retrieveDocumentChunksWithRerank: fail,
    retrieveKeywordChunks(request) {
      return request?.includeDiagnostics === true
        ? { results: [], ftsStatus: 'unavailable', ftsHitCount: 0 }
        : [];
    },
    retrieveNoteVectors() {
      return [];
    },
    saveDocumentOverview: fail,
    saveNodeSummariesBatch: fail,
    saveNodeSummary: fail,
    searchNodeSummaries() {
      return [];
    },
    setDocumentLongDocOverride: fail,
    snapshotTo: fail,
    stageEmbeddedChunks: fail,
    stageReusedChunks: fail,
    stampIndexExtractorVersion: fail,
    stepBackgroundFtsRebuild() {
      return { done: true, processed: 0, totalProcessed: 0, total: 0, cursor: 0, pending: false };
    },
    stepStructureBackfill() {
      return {
        scanComplete: true,
        scanned: 0,
        written: 0,
        skipped: 0,
        blocked: 0,
        deferred: 0,
        cursor: null,
      };
    },
    stepVectorBackfill() {
      return { done: true, processed: 0 };
    },
    storageStats: fail,
    structureBackfillStatus() {
      return {
        scanComplete: false,
        running: false,
        cursor: null,
        deferredCount: 0,
        scanned: 0,
        written: 0,
        skipped: 0,
        blocked: 0,
        lastError: null,
      };
    },
    upsertDocumentStructure: fail,
    upsertNodeSummaryCacheBatch: fail,
    vectorBackfillStatus() {
      return { done: false, cursor: '' };
    },
  };
}

function createInProcessRagStore(appPaths) {
  const { createRagStore } = require('./backend/ragStore.cjs');
  return {
    available: true,
    execution: 'in-process',
    ...createRagStore(appPaths),
  };
}

function createRagStoreSafely(appPaths) {
  if (process.env.PAPERQUAY_RAG_INPROCESS === '1') {
    try {
      return createInProcessRagStore(appPaths);
    } catch (error) {
      console.error('[paperquay] Local RAG storage failed to initialize', error);
      return createUnavailableRagStore(error);
    }
  }

  try {
    const { createRagWorkerStore } = require('./backend/ragWorkerHost.cjs');
    return createRagWorkerStore(appPaths);
  } catch (error) {
    console.error('[paperquay] RAG worker failed to start; falling back to the main process.', error);
    try {
      return createInProcessRagStore(appPaths);
    } catch (fallbackError) {
      console.error('[paperquay] Local RAG storage failed to initialize', fallbackError);
      return createUnavailableRagStore(fallbackError);
    }
  }
}

/**
 * @param {{ app: any; shutdownBackend?: (options?: { timeoutMs?: number }) => Promise<any> }} options
 */
function createBackend({ app, shutdownBackend: externalShutdownBackend }) {
  perfMark('backend:init-start');
  const appPaths = createAppPaths(app);
  cleanupLegacyBackupSettings(appPaths.libraryDatabasePath);
  const store = createLibraryStore(appPaths);
  const qaSessionStore = createQaSessionStore(() => store.getDatabase());
  const appSettings = createAppSettingsStore({
    appPaths,
    legacyZoteroDir: () => store.loadSettings().zoteroLocalDataDir,
  });
  try {
    migrateLegacyOpenAlexApiKey({ appSettings, store });
  } catch (error) {
    console.warn('[paperquay] Legacy OpenAlex API key migration failed on startup.', error);
  }
  perfMeasure('backend:init library-store', 'backend:init-start');
  const { createPathPolicy } = require('./backend/pathPolicy.cjs');
  const approvedReadPaths = new Set();
  const approvedWritePaths = new Set();
  const pathPolicy = createPathPolicy({
    appPaths,
    store,
    approvedReadPaths,
    approvedWritePaths,
  });
  const noteStore = createNoteStore(appPaths);
  perfMeasure('backend:init note-store', 'backend:init-start');
  const ragStore = createRagStoreSafely(appPaths);
  perfMeasure('backend:init rag-store', 'backend:init-start');
  try {
    const agentCleanup = cleanupRetiredAgentData(appPaths, { ragStore });
    if (!agentCleanup.alreadyDone) {
      console.info('[paperquay] Retired agent data cleaned.', {
        memoryFilesRemoved: agentCleanup.memoryFilesRemoved,
        runsRemoved: agentCleanup.runsRemoved,
        eventsRemoved: agentCleanup.eventsRemoved,
      });
    }
  } catch (error) {
    console.warn('[paperquay] Retired agent data cleanup failed; it will retry on next launch.', error);
  }
  if (ragStore.available && typeof ragStore.cleanupStaleRunningAgentRuns === 'function') {
    Promise.resolve(ragStore.cleanupStaleRunningAgentRuns()).catch((error) => {
      console.warn('[paperquay] Stale running agent/overview cleanup skipped.', toErrorMessage(error));
    });
  }
  const legacyRagIndexes = store.loadLegacyRagIndexes();

  if (ragStore.available && Object.keys(legacyRagIndexes).length > 0) {
    // 迁移在 RAG 执行单元的队列里继续，不挡住窗口。失败时保留旧 JSON，下次启动再试。
    Promise.resolve(ragStore.migrateFromLibraryRagIndexes(legacyRagIndexes))
      .then((migration) => {
        perfMeasure('backend:init legacy-rag-migration', 'backend:init-start');
        if (migration?.failedCount === 0) {
          store.clearLegacyRagIndexesSync();
        } else {
          console.warn('PaperQuay legacy RAG index migration had failures; legacy JSON indexes were kept for retry.', migration);
        }
      })
      .catch((error) => {
        console.warn('PaperQuay legacy RAG index migration did not finish; legacy JSON indexes were kept.', error);
      });
  }

  const graphSnapshotCache = createGraphSnapshotCache();
  const ragStatusCache = { at: 0, statuses: null };
  const invalidateRagStatusCache = () => {
    ragStatusCache.at = 0;
    ragStatusCache.statuses = null;
  };
  const context = {
    app,
    appPaths,
    appSettings,
    graphSnapshotCache,
    invalidateRagStatusCache,
    noteStore,
    approvedReadPaths,
    approvedWritePaths,
    pathPolicy,
    qaSessionStore,
    ragStatusCache,
    ragStore,
    store,
  };
  context.pdfRecovery = require('./backend/pdfAttachmentLifecycle.cjs').recoverAttachmentChanges(context)
    .catch(error => console.warn('Attachment recovery deferred', error.code));
  context.noteVault = createNoteVault(context);
  const { createNoteIndexer } = require('./backend/noteEmbedding.cjs');
  if (!ragStore.indexNote) {
    ragStore.indexNote = (request) => require('./backend/noteEmbedding.cjs').indexNote(ragStore, request);
  }
  context.noteIndexer = createNoteIndexer(context);
  const pdfBookmarkStore = createPdfBookmarkStore(context);
  const mineruReferenceExtractor = createMineruReferenceExtractor(context);
  const comparisonMatrixStore = createComparisonMatrixStore(context);
  noteStore.setMutationListener((event) => {
    graphSnapshotCache.invalidate();
    context.noteIndexer.enqueue(event);
  });
  const fileCommands = createFileCommands(context);
  context.fileCommands = fileCommands;

  const paperRagLock = createPaperRagLock();
  context.withPaperRagLock = paperRagLock.withPaperRagLock;
  const libraryResearch = createLibraryMergeAndMissingRefs(context);
  let closePromise = null;
  let databasesClosedSync = false;
  let calibrationClosed = false;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let calibrationTimer = null;

  function scheduleMineruStatusCalibration(delayMs = 1500) {
    if (calibrationClosed || process.env.PAPERQUAY_DISABLE_MINERU_CALIBRATION === '1') return;
    calibrationTimer = setTimeout(async () => {
      calibrationTimer = null;
      if (calibrationClosed) return;
      try {
        const result = await calibrateMineruProcessingStatuses({
          store,
          appPaths,
          appSettings,
          force: false,
          limit: 25,
        });
        if (!calibrationClosed && result.checked > 0 && result.remainingUnknown > 0) {
          scheduleMineruStatusCalibration(30);
        }
      } catch (error) {
        console.warn('[paperquay] Background MinerU status calibration paused.', toErrorMessage(error));
      }
    }, delayMs);
    if (typeof calibrationTimer.unref === 'function') {
      calibrationTimer.unref();
    }
  }

  function closeDatabasesSync() {
    if (databasesClosedSync) return;
    databasesClosedSync = true;
    calibrationClosed = true;
    if (calibrationTimer) {
      try {
        clearTimeout(calibrationTimer);
      } catch (error) {
        console.warn('[paperquay] Failed to clear MinerU calibration timer during sync close.', error);
      }
      calibrationTimer = null;
    }
    try {
      context.noteIndexer?.close?.();
    } catch (error) {
      console.warn('[paperquay] Note indexer close failed during sync close.', error);
    }
    try {
      noteStore.close();
    } catch (error) {
      console.warn('[paperquay] Note store close failed during sync close.', error);
    }
    try {
      store.close();
    } catch (error) {
      console.warn('[paperquay] Library store close failed during sync close.', error);
    }
  }

  function closeBackend({ ragCloseTimeoutMs = null } = {}) {
    if (closePromise) return closePromise;
    calibrationClosed = true;
    if (calibrationTimer) {
      try {
        clearTimeout(calibrationTimer);
      } catch (error) {
        console.warn('[paperquay] Failed to clear MinerU calibration timer during closeBackend.', error);
      }
      calibrationTimer = null;
    }
    try {
      context.noteIndexer?.close?.();
    } catch (error) {
      console.warn('[paperquay] Note indexer close failed during closeBackend.', error);
    }
    const draining = comparisonMatrixStore.close();
    if (!draining) {
      closeDatabasesSync();
    }
    // RAG 执行单元可能是 worker 线程：在剩余退出预算内等待它关闭，
    // 超时由 ragWorkerHost 直接终止线程，避免只靠外层 3 秒强制退出。
    closePromise = (draining ? draining.then(() => closeDatabasesSync(), () => closeDatabasesSync()) : Promise.resolve())
      .then(() => (
        ragCloseTimeoutMs === null
          ? ragStore.close()
          : ragStore.close({ timeoutMs: ragCloseTimeoutMs })
      ))
      .then((result) => ({ timedOut: Boolean(result?.timedOut) }))
      .catch((error) => {
        console.warn('[paperquay] RAG store close failed.', error);
        return { timedOut: false, failed: true };
      });
    return closePromise;
  }

  /**
   * Quit path: stop accepting note work, wait (bounded) for the queue to drain,
   * then tear down the stores. Returns the drain summary for logging.
   */
  async function shutdown({ timeoutMs = 2500 } = {}) {
    const budget = Math.max(0, Number(timeoutMs) || 0);
    const deadline = budget > 0 ? Date.now() + budget : Number.POSITIVE_INFINITY;
    let drained = { drained: true, timedOut: false, pending: 0 };
    try {
      drained = await context.noteIndexer.closeWhenIdle({ timeoutMs: budget });
    } catch (error) {
      console.warn('[paperquay] Note index drain before shutdown failed.', error);
    }
    const remaining = Number.isFinite(deadline) ? Math.max(0, deadline - Date.now()) : null;
    const closeResult = await closeBackend({ ragCloseTimeoutMs: remaining });
    return {
      ...drained,
      ragStoreClosed: !closeResult?.timedOut && !closeResult?.failed,
      ragStoreCloseTimedOut: Boolean(closeResult?.timedOut),
    };
  }

  context.shutdownBackend = async (options = {}) => {
    if (typeof externalShutdownBackend === 'function') {
      return externalShutdownBackend(options);
    }
    const summary = await shutdown(options);
    try {
      removeDesktopRunMarker(appPaths.dataDir);
    } catch {}
    return summary;
  };

  const retainPdfCommands = createRetainPdfIntegration(context);

  /** @type {Record<string, any>} */
  const commands = {
    ...fileCommands,
    ...createAppSettingsCommands(context),
    ...createMineruCacheCommands(context),
    ...createParseEditCommands(context),
    ...createLibraryCommands(context),
    ...createPdfAttachmentHistoryCommands(context),
    ...createPdfCandidateSourceCommands(context),
    ...createNoteCommands(context),
    ...createNoteExportCommands(context),
    ...createPdfMetadataCommands(context),
    ...createQaSessionCommands(context),
    ...createAiCommands(context),
    ...createKnowledgeGraphCommands(context),
    ...createBackupCommands(context),
    ...createIntegrationCommands(context),
    ...createUpdateCommands(context),
    ...createMcpClientConfigCommands(context),
    ...createStorageGovernanceCommands(context),
    ...retainPdfCommands,
    pdf_bookmarks_list: (args) => ({ bookmarks: pdfBookmarkStore.list(args) }),
    pdf_bookmarks_upsert: (args) => ({ bookmark: pdfBookmarkStore.upsert(args) }),
    pdf_bookmarks_delete: (args) => ({ deleted: pdfBookmarkStore.delete(args) }),
    library_extract_mineru_references: (args) => mineruReferenceExtractor.extract(args),
    library_list_missing_cited_papers: (args) => ({ items: libraryResearch.listMissingCitedPapers(args) }),
    library_find_duplicate_papers: (args) => ({ clusters: libraryResearch.findDuplicatePapers(args) }),
    library_merge_duplicate_papers: (args) => libraryResearch.mergeDuplicatePapers(args),
    matrix_list: () => ({ matrices: comparisonMatrixStore.list() }),
    matrix_get: ({ id }) => comparisonMatrixStore.get(id),
    matrix_create: (args) => ({ matrix: comparisonMatrixStore.create(args) }),
    matrix_delete: (args) => ({ deleted: comparisonMatrixStore.delete(args) }),
    matrix_update_cell: (args) => ({ cell: comparisonMatrixStore.updateCell(args) }),
    matrix_extract_cells: (args) => comparisonMatrixStore.extract(args),
    matrix_cancel_extraction: (args) => comparisonMatrixStore.cancel(args),
    matrix_export: (args) => comparisonMatrixStore.export(args),
  };
  if (typeof commands.run_mineru_cloud_parse === 'function') {
    const originalRunMineruCloudParse = commands.run_mineru_cloud_parse;
    commands.run_mineru_cloud_parse = async function runMineruCloudParseWithStatusSync(args, event) {
      const result = await originalRunMineruCloudParse(args, event);
      const targetDir = result?.assetRootDir || args?.options?.extractDir;
      if (targetDir) {
        await syncPaperProcessingStatusForCacheDir({
          store,
          appPaths,
          appSettings,
          directory: targetDir,
          pdfPath: args?.options?.pdfPath ?? null,
          status: 'parsed',
        }).catch(() => {});
      }
      return result;
    };
  }
  scheduleMineruStatusCalibration();
  commands.external_write_state = () => externalWriteRevisions(
    readExternalWriteMarker(appPaths.dataDir).state,
  );
  commands.library_set_rag_membership = (args) => setLibraryRagMembership({
    store,
    ragStore,
    withPaperRagLock: paperRagLock.withPaperRagLock,
  }, args);
  commands.library_set_category_rag_membership = (args) => setCategoryRagMembership({
    store,
    ragStore,
    withPaperRagLock: paperRagLock.withPaperRagLock,
  }, args);
  commands.library_clear_paper_rag_index = (args) => clearPaperRagIndex({
    store,
    ragStore,
    withPaperRagLock: paperRagLock.withPaperRagLock,
  }, args);
  commands.library_cancel_fetch_all_references = () => cancelLibraryFetchAllReferences();
  commands.library_cancel_backfill_author_affiliations = () => cancelLibraryBackfillAuthorAffiliations();
  commands.mcp_preview_client_sync = (args = {}) => {
    const publicSettings = typeof appSettings?.getPublic === 'function'
      ? appSettings.getPublic()
      : null;
    const defaultAllowParallel = Boolean(publicSettings?.settings?.mcpAllowParallelWrite === true);
    const appPath = typeof app?.getAppPath === 'function'
      ? app.getAppPath()
      : path.resolve(__dirname, '..');
    return previewMcpClientSync({
      targets: args?.targets,
      launchMode: args?.launchMode,
      allowParallelWrite: typeof args?.allowParallelWrite === 'boolean'
        ? args.allowParallelWrite
        : defaultAllowParallel,
      createMissing: args?.createMissing === true,
      app,
      isPackaged: Boolean(app?.isPackaged),
      execPath: process.execPath,
      resourcesPath: process.resourcesPath,
      appPath,
      dataDir: appPaths?.dataDir || '',
      env: process.env,
      platform: process.platform,
      enforceAuthorizedTargets: true,
    });
  };
  commands.mcp_run_health_probe = (args = {}) => {
    const appPath = typeof app?.getAppPath === 'function'
      ? app.getAppPath()
      : path.resolve(__dirname, '..');
    return runMcpHealthProbe({
      timeoutMs: typeof args?.timeoutMs === 'number' ? args.timeoutMs : undefined,
      isPackaged: Boolean(app?.isPackaged),
      execPath: process.execPath,
      resourcesPath: process.resourcesPath,
      appPath,
      dataDir: appPaths?.dataDir || '',
      env: process.env,
      platform: process.platform,
    });
  };
  commands.mcp_sync_client_configs = (args = {}) => {
    const publicSettings = typeof appSettings?.getPublic === 'function'
      ? appSettings.getPublic()
      : null;
    const defaultAllowParallel = Boolean(publicSettings?.settings?.mcpAllowParallelWrite === true);
    const appPath = typeof app?.getAppPath === 'function'
      ? app.getAppPath()
      : path.resolve(__dirname, '..');
    const dataDir = appPaths?.dataDir || '';
    return syncMcpClientConfigs({
      targets: args?.targets,
      launchMode: args?.launchMode,
      allowParallelWrite: typeof args?.allowParallelWrite === 'boolean'
        ? args.allowParallelWrite
        : defaultAllowParallel,
      createMissing: args?.createMissing === true,
      expectedFingerprints: args?.expectedFingerprints && typeof args.expectedFingerprints === 'object'
        ? args.expectedFingerprints
        : undefined,
      app,
      isPackaged: Boolean(app?.isPackaged),
      execPath: process.execPath,
      resourcesPath: process.resourcesPath,
      appPath,
      dataDir,
      backupRootDir: dataDir ? path.join(dataDir, 'backups', 'mcp-config-sync') : undefined,
      env: process.env,
      platform: process.platform,
      enforceAuthorizedTargets: true,
    });
  };
  commands.mcp_sync_bundled_skills = (args = {}) => {
    const publicSettings = typeof appSettings?.getPublic === 'function'
      ? appSettings.getPublic()
      : null;
    const appPath = typeof app?.getAppPath === 'function'
      ? app.getAppPath()
      : path.resolve(__dirname, '..');
    const dataDir = appPaths?.dataDir || '';
    const customSkillDirs = Array.isArray(publicSettings?.settings?.mcpCustomSkillDirs)
      ? publicSettings.settings.mcpCustomSkillDirs
      : [];
    return syncBundledSkills({
      targetDirs: args?.targetDirs,
      customSkillDirs,
      createMissingDir: args?.createMissingDir === true,
      app,
      isPackaged: Boolean(app?.isPackaged),
      resourcesPath: process.resourcesPath,
      appPath,
      dataDir,
      backupRootDir: dataDir ? path.join(dataDir, 'backups', 'skills-sync') : undefined,
      env: process.env,
      platform: process.platform,
      enforceAuthorizedTargets: true,
    });
  };
  commands.mcp_update_cli_path = (args = {}) => {
    const appPath = typeof app?.getAppPath === 'function'
      ? app.getAppPath()
      : path.resolve(__dirname, '..');
    return updateCliPathRegistration({
      action: args?.action,
      targetDir: typeof args?.targetDir === 'string' && args.targetDir.trim()
        ? args.targetDir.trim()
        : undefined,
      force: args?.force === true,
      app,
      isPackaged: Boolean(app?.isPackaged),
      execPath: process.execPath,
      resourcesPath: process.resourcesPath,
      appPath,
      dataDir: appPaths?.dataDir || '',
      env: process.env,
      platform: process.platform,
      updateProcessEnv: true,
    });
  };

  return {
    appPaths,
    pathPolicy,
    // 供 preload 在真实文件拖放后登记单文件只读权限（渲染层拿不到这个入口，不放大到父目录）。
    approveReadPath(filePath) {
      pathPolicy.approveReadFilesOnly([filePath]);
    },
    approveReadPaths(filePaths) {
      pathPolicy.approveReadFilesOnly(filePaths);
    },
    handleExternalWrite(payload) {
      const scope = typeof payload?.scope === 'string' ? payload.scope : null;
      if (!scope || scope === 'library' || scope === 'notes' || scope === 'graph' || scope === 'rag') {
        graphSnapshotCache.invalidate();
      }
      if (!scope || scope === 'library' || scope === 'rag' || scope === 'settings') {
        invalidateRagStatusCache();
      }
      if (!scope || scope === 'library') {
        invalidateAttachmentAvailability();
      }
      if (scope === 'settings' && typeof appSettings?.getPublic === 'function') {
        try {
          appSettings.getPublic();
        } catch {}
      }
      return {
        scope: scope ?? 'all',
        handled: true,
        revisions: externalWriteRevisions(readExternalWriteMarker(appPaths.dataDir).state),
      };
    },
    close: closeBackend,
    closeDatabasesSync,
    shutdown,
    listRegisteredCommands: () => Object.keys(commands).sort(),
    invoke: createCommandInvoker(commands, context),
  };
}

module.exports = {
  RAG_STATUS_INVALIDATING_COMMANDS,
  createBackend,
  createCommandInvoker,
  createUnavailableRagStore,
};
