const path = require('node:path');
const { Worker } = require('node:worker_threads');

const RAG_WORKER_METHODS = [
  'appendAgentRunEvent',
  'attachChunkVectors',
  'clearAgentHistory',
  'createAgentRun',
  'drainBackgroundFtsRebuild',
  'expandPostRerankContext',
  'finalizeDocumentIndex',
  'finishAgentRun',
  'getAgentRun',
  'getAgentRunEvents',
  'getChunkContext',
  'getDocumentIndexStatus',
  'getDocumentOutlineTree',
  'getDocumentStructureMeta',
  'getFtsRebuildStatus',
  'indexDocument',
  'indexDocumentLexical',
  'indexNote',
  'listAgentRunUsageBySession',
  'listDocumentSimilarities',
  'listIndexedChunkIds',
  'listIndexStatuses',
  'migrateVectorQuantization',
  'prepareStagedRebuild',
  'pruneOrphanRagIndexes',
  'reclaimSupersededPdfText',
  'stageReusedChunks',
  'stageEmbeddedChunks',
  'commitStagedRebuild',
  'failStagedRebuild',
  'discardStagedRebuild',
  'stampIndexExtractorVersion',
  'storageStats',
  'compactStorage',
  'listInterruptedAgentRuns',
  'migrateFromLibraryRagIndexes',
  'replaceWithSnapshot',
  'reportFailure',
  'retrieveDocumentChunks',
  'retrieveDocumentChunksWithRerank',
  'retrieveKeywordChunks',
  'readDocumentPages',
  'readDocumentSection',
  'retrieveNoteVectors',
  'removeNoteIndex',
  'removeDocumentIndex',
  'saveDocumentOverview',
  'saveNodeSummary',
  'searchNodeSummaries',
  'setDocumentLongDocOverride',
  'snapshotTo',
  'stepBackgroundFtsRebuild',
  'stepVectorBackfill',
  'upsertDocumentStructure',
  'vectorBackfillStatus',
];

// Read calls should fail fast; indexing/snapshot/migrate can legitimately run
// for minutes on large libraries.
const DEFAULT_READ_TIMEOUT_MS = 30_000;
const DEFAULT_LONG_TIMEOUT_MS = 10 * 60_000;
const LONG_RUNNING_METHODS = new Set([
  'attachChunkVectors',
  'commitStagedRebuild',
  'compactStorage',
  'drainBackgroundFtsRebuild',
  'finalizeDocumentIndex',
  'indexDocument',
  'indexDocumentLexical',
  'indexNote',
  'migrateFromLibraryRagIndexes',
  'migrateVectorQuantization',
  'pruneOrphanRagIndexes',
  'reclaimSupersededPdfText',
  'replaceWithSnapshot',
  'snapshotTo',
  'stepVectorBackfill',
]);

const READ_ONLY_METHODS = new Set([
  'expandPostRerankContext',
  'getAgentRun',
  'getAgentRunEvents',
  'getChunkContext',
  'getDocumentIndexStatus',
  'getDocumentOutlineTree',
  'getDocumentStructureMeta',
  'getFtsRebuildStatus',
  'listAgentRunUsageBySession',
  'listDocumentSimilarities',
  'listIndexedChunkIds',
  'listIndexStatuses',
  'listInterruptedAgentRuns',
  'readDocumentPages',
  'readDocumentSection',
  'retrieveDocumentChunks',
  'retrieveDocumentChunksWithRerank',
  'retrieveKeywordChunks',
  'retrieveNoteVectors',
  'searchNodeSummaries',
  'storageStats',
  'vectorBackfillStatus',
]);

// Barrier methods close/reopen or drop/recreate DB tables or files and must drain
// any dedicated WAL read-only worker before running so Windows never hits EBUSY.
const BARRIER_METHODS = new Set([
  'compactStorage',
  'migrateVectorQuantization',
  'replaceWithSnapshot',
]);

const DEFAULT_MAX_RESTARTS = 3;
const DEFAULT_RESTART_WINDOW_MS = 60_000;

function makeWorkerError(message, code) {
  /** @type {Error & { code?: string }} */
  const error = new Error(message);
  if (code) error.code = code;
  return error;
}

function createRagWorkerStore(appPaths, options = {}) {
  const customWorkerInjected = typeof options.createWorker === 'function';
  const customReadWorkerInjected = typeof options.createReadWorker === 'function';
  const hasRealDbFile = Boolean(
    typeof appPaths?.ragDatabasePath === 'string' &&
    appPaths.ragDatabasePath.trim() &&
    appPaths.ragDatabasePath.trim() !== ':memory:',
  );
  const enableReadLane = options.readLane !== false && (
    customReadWorkerInjected || (!customWorkerInjected && hasRealDbFile)
  );

  // 测试与嵌入式宿主可注入 Worker；默认仍是独立 worker_threads 线程。
  const spawnWorker = customWorkerInjected
    ? options.createWorker
    : () => new Worker(path.join(__dirname, 'ragWorker.cjs'), {
      workerData: { appPaths, options, role: 'writer' },
    });

  const spawnReadWorker = customReadWorkerInjected
    ? options.createReadWorker
    : () => new Worker(path.join(__dirname, 'ragWorker.cjs'), {
      workerData: { appPaths, options, role: 'reader' },
    });

  const defaultCallTimeoutMs = Number.isFinite(Number(options.callTimeoutMs))
    ? Math.max(0, Number(options.callTimeoutMs))
    : null;
  const methodTimeouts = options.methodTimeouts && typeof options.methodTimeouts === 'object'
    ? options.methodTimeouts
    : {};
  const maxRestarts = Number.isFinite(Number(options.maxRestarts))
    ? Math.max(0, Math.trunc(Number(options.maxRestarts)))
    : DEFAULT_MAX_RESTARTS;
  const restartWindowMs = Number.isFinite(Number(options.restartWindowMs))
    ? Math.max(1, Number(options.restartWindowMs))
    : DEFAULT_RESTART_WINDOW_MS;

  let nextId = 1;
  const pending = new Map();
  let worker = null;
  let writerReady = customWorkerInjected;
  let readWorker = null;
  let readWorkerClosing = false;
  let readRestartTimestamps = [];
  let closed = false;
  let needsRestart = false;
  let restartTimestamps = [];
  let activeBarriers = 0;
  let barrierTail = Promise.resolve();

  function resolveCallTimeout(method) {
    if (defaultCallTimeoutMs !== null) return defaultCallTimeoutMs;
    const perMethod = Number(methodTimeouts[method]);
    if (Number.isFinite(perMethod)) return Math.max(0, perMethod);
    return LONG_RUNNING_METHODS.has(method) ? DEFAULT_LONG_TIMEOUT_MS : DEFAULT_READ_TIMEOUT_MS;
  }

  function clearEntryTimer(entry) {
    if (entry?.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  }

  function rejectPendingForLane(lane, error) {
    for (const [id, entry] of pending.entries()) {
      if (lane !== 'all' && entry.lane !== lane) continue;
      pending.delete(id);
      clearEntryTimer(entry);
      entry.reject(error);
    }
  }

  function handleCrash(source, error) {
    if (closed) return;
    if (worker === source) {
      worker = null;
      writerReady = false;
      needsRestart = true;
      rejectPendingForLane('writer', error);
      return;
    }
    if (readWorker === source) {
      readWorker = null;
      if (!readWorkerClosing) {
        rejectPendingForLane('reader', error);
      }
    }
  }

  function handleMessage(message) {
    if (message?.type === 'ready') {
      if (message.role !== 'reader') {
        writerReady = true;
      }
      return;
    }

    const entry = pending.get(message?.id);
    if (!entry) {
      return;
    }

    pending.delete(message.id);
    clearEntryTimer(entry);
    if (message.ok) {
      entry.resolve(message.result);
      return;
    }

    entry.reject(makeWorkerError(
      message.error || 'RAG worker call failed',
      message.code || 'RAG_WORKER_CALL_FAILED',
    ));
  }

  function attachWorker(nextWorker, lane) {
    nextWorker.on('message', handleMessage);
    nextWorker.on('error', (error) => {
      handleCrash(nextWorker, error instanceof Error ? error : makeWorkerError(String(error), 'RAG_WORKER_CRASHED'));
    });
    nextWorker.on('exit', (code) => {
      if (closed || (lane === 'reader' && readWorkerClosing)) return;
      handleCrash(
        nextWorker,
        makeWorkerError(`RAG worker exited with code ${code}`, 'RAG_WORKER_EXITED'),
      );
    });
  }

  function pruneTimestamps(list, now) {
    return list.filter((timestamp) => now - timestamp < restartWindowMs);
  }

  function ensureWorker() {
    if (closed) {
      throw makeWorkerError('RAG worker store is closed', 'RAG_WORKER_CLOSED');
    }
    if (worker) return worker;

    if (needsRestart) {
      const now = Date.now();
      restartTimestamps = pruneTimestamps(restartTimestamps, now);
      if (restartTimestamps.length >= maxRestarts) {
        throw makeWorkerError(
          `RAG worker restart budget exhausted (${maxRestarts} restarts within ${restartWindowMs}ms)`,
          'RAG_WORKER_RESTART_BUDGET',
        );
      }
      restartTimestamps.push(now);
    }

    const nextWorker = spawnWorker();
    writerReady = customWorkerInjected;
    attachWorker(nextWorker, 'writer');
    worker = nextWorker;
    needsRestart = false;
    return nextWorker;
  }

  function ensureReadWorker() {
    if (closed || !enableReadLane || !writerReady || activeBarriers > 0 || readWorkerClosing) {
      return null;
    }
    if (readWorker) return readWorker;

    const now = Date.now();
    readRestartTimestamps = pruneTimestamps(readRestartTimestamps, now);
    if (readRestartTimestamps.length >= Math.max(1, maxRestarts)) {
      return null;
    }
    readRestartTimestamps.push(now);

    try {
      const nextReader = spawnReadWorker();
      attachWorker(nextReader, 'reader');
      readWorker = nextReader;
      return nextReader;
    } catch {
      return null;
    }
  }

  async function closeSingleWorker(targetWorker, lane, closeOptions = {}) {
    if (!targetWorker) return { timedOut: false };
    const hasBudget = Boolean(closeOptions) && typeof closeOptions === 'object' && 'timeoutMs' in closeOptions;
    const timeoutMs = Math.max(0, Number(closeOptions?.timeoutMs) || 0);
    let timedOut = false;

    if (hasBudget && timeoutMs === 0) {
      timedOut = true;
    } else {
      const closeId = nextId;
      nextId += 1;
      /** @type {(ok: boolean) => void} */
      let settleReply = () => {};
      const closedReply = new Promise((resolve) => {
        settleReply = resolve;
      });
      pending.set(closeId, {
        resolve: () => settleReply(true),
        reject: () => settleReply(false),
        method: 'close',
        lane,
        timer: null,
      });

      try {
        targetWorker.postMessage({ id: closeId, method: 'close', args: [] });
      } catch {
        pending.delete(closeId);
        settleReply(false);
      }

      if (hasBudget) {
        let timer;
        const replied = await Promise.race([
          closedReply,
          new Promise((resolve) => {
            timer = setTimeout(() => resolve(false), timeoutMs);
            timer.unref?.();
          }),
        ]);
        clearTimeout(timer);
        timedOut = !replied;
      } else {
        await closedReply;
      }

      const entry = pending.get(closeId);
      if (entry) clearEntryTimer(entry);
      pending.delete(closeId);
    }

    try {
      await targetWorker.terminate();
    } catch {
      // Worker may have already exited.
    }
    return { timedOut };
  }

  async function suspendReadWorkerForBarrier() {
    const currentReader = readWorker;
    if (!currentReader) return;
    readWorkerClosing = true;
    readWorker = null;
    try {
      await closeSingleWorker(currentReader, 'reader', { timeoutMs: 2000 });
    } finally {
      readWorkerClosing = false;
    }
  }

  function postCallToWorker(targetWorker, lane, method, args) {
    const id = nextId;
    nextId += 1;
    const timeoutMs = resolveCallTimeout(method);

    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, method, lane, timer: null };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (!pending.has(id)) return;
          pending.delete(id);
          reject(makeWorkerError(
            `RAG worker call "${method}" timed out after ${timeoutMs}ms`,
            'RAG_WORKER_TIMEOUT',
          ));
        }, timeoutMs);
        entry.timer.unref?.();
      }
      pending.set(id, entry);

      try {
        targetWorker.postMessage({ id, method, args });
      } catch (error) {
        pending.delete(id);
        clearEntryTimer(entry);
        reject(error);
        handleCrash(targetWorker, error instanceof Error ? error : makeWorkerError(String(error), 'RAG_WORKER_CRASHED'));
      }
    });
  }

  function call(method, args) {
    if (closed) {
      return Promise.reject(makeWorkerError('RAG worker store is closed', 'RAG_WORKER_CLOSED'));
    }

    if (BARRIER_METHODS.has(method)) {
      activeBarriers += 1;
      const runBarrier = async () => {
        try {
          const writer = ensureWorker();
          await suspendReadWorkerForBarrier();
          return await postCallToWorker(writer, 'writer', method, args);
        } finally {
          activeBarriers = Math.max(0, activeBarriers - 1);
        }
      };
      const execution = barrierTail.then(runBarrier, runBarrier);
      barrierTail = execution.then(() => undefined, () => undefined);
      return execution;
    }

    const isRead = READ_ONLY_METHODS.has(method);
    if (activeBarriers > 0) {
      // Wait for in-flight snapshot/compaction/quantization barriers so reads and writes
      // issued after a barrier observe the new database state cleanly.
      return barrierTail.then(() => call(method, args));
    }

    if (isRead && enableReadLane) {
      let writer;
      try {
        writer = ensureWorker();
      } catch (error) {
        return Promise.reject(error);
      }
      const reader = ensureReadWorker();
      if (reader) {
        return postCallToWorker(reader, 'reader', method, args);
      }
      return postCallToWorker(writer, 'writer', method, args);
    }

    let current;
    try {
      current = ensureWorker();
    } catch (error) {
      return Promise.reject(error);
    }
    return postCallToWorker(current, 'writer', method, args);
  }

  const api = {
    available: true,
    execution: 'worker',
  };

  for (const method of RAG_WORKER_METHODS) {
    api[method] = (...args) => call(method, args);
  }

  api.close = async (closeOptions = {}) => {
    if (closed) {
      return { timedOut: false };
    }
    closed = true;

    const currentWriter = worker;
    const currentReader = readWorker;
    worker = null;
    readWorker = null;
    readWorkerClosing = true;

    // Pending calls can no longer complete once the store is closing.
    rejectPendingForLane('all', makeWorkerError('RAG worker store is closed', 'RAG_WORKER_CLOSED'));

    if (!currentWriter && !currentReader) {
      return { timedOut: false };
    }

    const [writerRes, readerRes] = await Promise.all([
      closeSingleWorker(currentWriter, 'writer', closeOptions),
      closeSingleWorker(currentReader, 'reader', closeOptions),
    ]);
    const timedOut = Boolean(writerRes?.timedOut || readerRes?.timedOut);

    if (timedOut) {
      rejectPendingForLane('all', makeWorkerError(
        'RAG worker did not close within the shutdown budget',
        'RAG_WORKER_CLOSE_TIMEOUT',
      ));
    }

    return { timedOut };
  };

  // Spawn writer eagerly so `close()` can flush an idle worker, matching the previous
  // host behavior. Dedicated read-only worker spawns lazily once writer signals ready.
  const initialWorker = spawnWorker();
  attachWorker(initialWorker, 'writer');
  worker = initialWorker;

  return api;
}

module.exports = {
  createRagWorkerStore,
  RAG_WORKER_METHODS,
  READ_ONLY_METHODS,
  BARRIER_METHODS,
  DEFAULT_READ_TIMEOUT_MS,
  DEFAULT_LONG_TIMEOUT_MS,
  LONG_RUNNING_METHODS,
  DEFAULT_MAX_RESTARTS,
  DEFAULT_RESTART_WINDOW_MS,
};
