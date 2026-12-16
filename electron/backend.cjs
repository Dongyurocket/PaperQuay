const { createAiCommands } = require('./backend/aiCommands.cjs');
const { createAppSettingsCommands } = require('./backend/appSettingsCommands.cjs');
const { createAppSettingsStore } = require('./backend/appSettings.cjs');
const { createBackupCommands } = require('./backend/backupCommands.cjs');
const { cleanupLegacyBackupSettings } = require('./backend/legacyBackupCleanup.cjs');
const { createAppPaths, createLibraryStore } = require('./backend/libraryStore.cjs');
const { createFileCommands } = require('./backend/fileCommands.cjs');
const { createIntegrationCommands } = require('./backend/integrationCommands.cjs');
const { createKnowledgeGraphCommands } = require('./backend/knowledgeGraphCommands.cjs');
const { createGraphSnapshotCache, wrapGraphInvalidatingCommands } = require('./backend/graphSnapshotCache.cjs');
const { invalidateAttachmentAvailability } = require('./backend/libraryAttachmentAvailability.cjs');
const { createLibraryCommands } = require('./backend/libraryCommands.cjs');
const { createMcpClientConfigCommands } = require('./backend/mcpClientConfig.cjs');
const { createMineruCacheCommands } = require('./backend/mineruCacheCommands.cjs');
const { createParseEditCommands } = require('./backend/parseEditCommands.cjs');
const { createNoteCommands } = require('./backend/noteCommands.cjs');
const { createNoteStore } = require('./backend/noteStore.cjs');
const { createNoteVault } = require('./backend/noteVault.cjs');
const { createPdfMetadataCommands } = require('./backend/pdfMetadataCommands.cjs');
const { createQaSessionCommands } = require('./backend/qaSessionCommands.cjs');
const { createQaSessionStore } = require('./backend/qaSessionStore.cjs');
const { createRetainPdfIntegration } = require('./backend/retainPdfIntegration.cjs');
const { cleanupRetiredAgentData } = require('./backend/agentRetiredCleanup.cjs');
const { createUpdateCommands } = require('./backend/updateCommands.cjs');
const { removeDesktopRunMarker } = require('./backend/desktopRunMarker.cjs');
const { externalWriteRevisions, readExternalWriteMarker } = require('./backend/externalWriteMarker.cjs');
const { perfMark, perfMeasure } = require('./perfTrace.cjs');
const { validateIpcArgs, validateIpcResult } = require('./ipcCommandRegistry.cjs');
const {
  clearPaperRagIndex,
  createPaperRagLock,
  guardRagIndexCommands,
  setCategoryRagMembership,
  setLibraryRagMembership,
} = require('./backend/ragMembership.cjs');

function toErrorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 单一 `paperquay:invoke` 通道的调用包装（D1-14）：先查 handler，再按注册表
 * 校验 args，最后才执行。result 校验默认关闭，只在 PAPERQUAY_VALIDATE_IPC_RESULTS=1
 * 时启用，避免历史命令的宽松返回形状把线上调用变成硬失败。
 */
function createCommandInvoker(commands) {
  return async function invoke(command, args, event) {
    const handler = commands[command];

    if (!handler) {
      throw new Error(`Unsupported Electron command: ${command}`);
    }

    const normalizedArgs = args ?? {};
    validateIpcArgs(command, normalizedArgs);

    const result = await handler(normalizedArgs, event);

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
    clearAgentHistory() {
      return { runs: 0, events: 0 };
    },
    close() {},
    commitStagedRebuild: fail,
    compactStorage: fail,
    createAgentRun: fail,
    discardStagedRebuild: fail,
    failStagedRebuild: fail,
    finalizeDocumentIndex: fail,
    finishAgentRun: fail,
    getAgentRun: fail,
    getAgentRunEvents: fail,
    getChunkContext: fail,
    getDocumentIndexStatus: fail,
    indexDocument: fail,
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
    removeDocumentIndex: fail,
    removeNoteIndex: fail,
    replaceWithSnapshot: fail,
    reportFailure: fail,
    retrieveDocumentChunks: fail,
    retrieveKeywordChunks(request) {
      return request?.includeDiagnostics === true
        ? { results: [], ftsStatus: 'unavailable', ftsHitCount: 0 }
        : [];
    },
    retrieveNoteVectors() {
      return [];
    },
    snapshotTo: fail,
    stageEmbeddedChunks: fail,
    stageReusedChunks: fail,
    stampIndexExtractorVersion: fail,
    stepVectorBackfill() {
      return { done: true, processed: 0 };
    },
    storageStats: fail,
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
  const context = {
    app,
    appPaths,
    appSettings,
    graphSnapshotCache,
    noteStore,
    approvedReadPaths,
    approvedWritePaths,
    pathPolicy,
    qaSessionStore,
    ragStore,
    store,
  };
  context.noteVault = createNoteVault(context);
  const { createNoteIndexer } = require('./backend/noteEmbedding.cjs');
  if (!ragStore.indexNote) {
    ragStore.indexNote = (request) => require('./backend/noteEmbedding.cjs').indexNote(ragStore, request);
  }
  context.noteIndexer = createNoteIndexer(context);
  noteStore.setMutationListener((event) => {
    graphSnapshotCache.invalidate();
    context.noteIndexer.enqueue(event);
  });
  const fileCommands = createFileCommands(context);
  context.fileCommands = fileCommands;

  const paperRagLock = createPaperRagLock();
  let closePromise = null;
  function closeBackend({ ragCloseTimeoutMs = null } = {}) {
    if (closePromise) return closePromise;
    context.noteIndexer.close();
    noteStore.close();
    store.close();
    // RAG 执行单元可能是 worker 线程：在剩余退出预算内等待它关闭，
    // 超时由 ragWorkerHost 直接终止线程，避免只靠外层 3 秒强制退出。
    closePromise = Promise.resolve()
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
    ...createNoteCommands(context),
    ...createPdfMetadataCommands(context),
    ...createQaSessionCommands(context),
    ...createAiCommands(context),
    ...createKnowledgeGraphCommands(context),
    ...createBackupCommands(context),
    ...createIntegrationCommands(context),
    ...createUpdateCommands(context),
    ...createMcpClientConfigCommands(context),
    ...retainPdfCommands,
    ...require('./backend/secretStorage.cjs').createConfigSecretCommands(context),
  };
  guardRagIndexCommands(commands, {
    store,
    withPaperRagLock: paperRagLock.withPaperRagLock,
  });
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
  wrapGraphInvalidatingCommands(commands, graphSnapshotCache);

  return {
    appPaths,
    pathPolicy,
    // 供 preload 在真实文件拖放后登记读权限（渲染层拿不到这个入口）。
    approveReadPath(filePath) {
      pathPolicy.approveReadPath(filePath);
    },
    approveReadPaths(filePaths) {
      pathPolicy.approveReadPaths(filePaths);
    },
    handleExternalWrite(payload) {
      const scope = payload?.scope;
      graphSnapshotCache.invalidate();
      if (!scope || scope === 'library') {
        invalidateAttachmentAvailability();
      }
    },
    close: closeBackend,
    shutdown,
    listRegisteredCommands: () => Object.keys(commands).sort(),
    invoke: createCommandInvoker(commands),
  };
}

module.exports = { createBackend, createCommandInvoker, createUnavailableRagStore };
