const { parentPort, workerData } = require('node:worker_threads');
const { createRagStore } = require('./ragStore.cjs');

if (!parentPort) {
  throw new Error('ragWorker.cjs must run inside a worker thread');
}

const role = workerData?.role === 'reader' ? 'reader' : 'writer';
const storeOptions = role === 'reader'
  ? {
    ...(workerData?.options ?? {}),
    readOnly: true,
    deferVectorBackfill: true,
    deferStructureBackfill: true,
    deferFtsRebuild: true,
    skipOrphanStagingCleanup: true,
  }
  : (workerData?.options ?? {});
const store = createRagStore(workerData.appPaths, storeOptions);

const READ_PRIORITY_METHODS = new Set([
  'expandPostRerankContext',
  'finalizeRerankRetrieval',
  'getAgentRun',
  'getAgentRunEvents',
  'getCachedNodeSummaries',
  'getChunkContext',
  'getDocumentIndexStatus',
  'getDocumentOutlineTree',
  'getDocumentOverviewOutlinePreview',
  'getDocumentStructureMeta',
  'getFtsRebuildStatus',
  'listAgentRunUsageBySession',
  'listDocumentSimilarities',
  'listIndexedChunkIds',
  'listIndexStatuses',
  'listInterruptedAgentRuns',
  'prepareRerankRetrieval',
  'readDocumentPages',
  'readDocumentSection',
  'retrieveDocumentChunks',
  'retrieveDocumentChunksWithRerank',
  'retrieveKeywordChunks',
  'retrieveNoteVectors',
  'searchNodeSummaries',
  'storageStats',
  'structureBackfillStatus',
  'vectorBackfillStatus',
]);

const BARRIER_METHODS = new Set([
  'close',
  'compactStorage',
  'migrateVectorQuantization',
  'replaceWithSnapshot',
]);

/**
 * Epoch-aware read-priority scheduler:
 * - Barriers (`replaceWithSnapshot`, `compactStorage`, `migrateVectorQuantization`, `close`)
 *   form strict ordering boundaries so calls issued after a barrier never run before it.
 * - Within the same epoch (between barriers), queued interactive reads jump ahead of
 *   queued background writes so QA retrieval is never starved behind indexing batches.
 */
/** @type {Array<{ reads: any[]; writes: any[]; barrier: any | null }>} */
const epochs = [{ reads: [], writes: [], barrier: null }];
let draining = false;

async function dispatchMessage(message) {
  const id = message?.id;
  const method = message?.method;

  try {
    if (method === 'close') {
      store.close();
      parentPort.postMessage({ id, ok: true, result: null });
      return;
    }

    const fn = method === 'indexNote'
      ? (request) => require('./noteEmbedding.cjs').indexNote(store, request)
      : store[method];
    if (typeof fn !== 'function') {
      throw new Error(`Unknown RAG worker method: ${method}`);
    }

    const result = await Promise.resolve(fn.apply(store, Array.isArray(message.args) ? message.args : []));
    parentPort.postMessage({ id, ok: true, result });
  } catch (error) {
    parentPort.postMessage({
      id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      ...(error && typeof error === 'object' && 'code' in error && error.code ? { code: error.code } : {}),
    });
  }
}

function nextQueuedMessage() {
  while (epochs.length > 0) {
    const head = epochs[0];
    if (head.reads.length > 0) {
      return head.reads.shift();
    }
    if (head.writes.length > 0) {
      return head.writes.shift();
    }
    if (head.barrier !== null) {
      const barrier = head.barrier;
      head.barrier = null;
      if (epochs.length > 1) {
        epochs.shift();
      }
      return barrier;
    }
    if (epochs.length > 1) {
      epochs.shift();
    } else {
      return null;
    }
  }
  return null;
}

async function drainQueue() {
  if (draining) return;
  draining = true;
  try {
    for (;;) {
      const message = nextQueuedMessage();
      if (!message) break;
      await dispatchMessage(message);
    }
  } finally {
    draining = false;
    // Re-check in case a message arrived synchronously during teardown.
    if (epochs.some((epoch) => epoch.reads.length > 0 || epoch.writes.length > 0 || epoch.barrier !== null)) {
      void drainQueue();
    }
  }
}

parentPort.on('message', (message) => {
  const method = message?.method;
  const tail = epochs[epochs.length - 1];
  if (BARRIER_METHODS.has(method)) {
    tail.barrier = message;
    epochs.push({ reads: [], writes: [], barrier: null });
  } else if (READ_PRIORITY_METHODS.has(method)) {
    tail.reads.push(message);
  } else {
    tail.writes.push(message);
  }
  void drainQueue();
});

parentPort.postMessage({ type: 'ready', role });
