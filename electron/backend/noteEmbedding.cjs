const fs = require('node:fs');
const { embedTexts } = require('./openAiTransport.cjs');
const { chunkNote, noteSignature } = require('./noteSearch.cjs');
const { resolveReaderConfigSecrets } = require('./secretStorage.cjs');
const {
  buildEmbeddingModelKey,
  resolveEmbeddingConfigFromDocument,
  clampEmbeddingBatchSize,
} = require('../../src/shared/embeddingConfig.cjs');

function resolveNoteEmbedding(appPaths) {
  try {
    const raw = JSON.parse(fs.readFileSync(appPaths.configPath, 'utf8'));
    const config = resolveEmbeddingConfigFromDocument({
      settings: raw.settings || {},
      secrets: resolveReaderConfigSecrets(raw, appPaths) || {},
    }, {
      requireApiKey: true,
      defaultTimeoutSeconds: 60,
    });
    if (!config) return null;
    return {
      ...config,
      batchSize: clampEmbeddingBatchSize(raw.settings?.embeddingBatchSize, 24),
    };
  } catch { return null; }
}

function noteModelKey(config) {
  return buildEmbeddingModelKey(config);
}

async function indexNote(store, { note, embedding, force = false }, embed = embedTexts) {
  const documentKey = `note:${note.id}`;
  if (note.deletedAt) {
    await store.removeNoteIndex({ id: note.id });
    return { indexed: false };
  }
  const sourceSignature = noteSignature(note);
  const embeddingModelKey = noteModelKey(embedding);
  const status = await store.getDocumentIndexStatus({ documentKey, sourceType: 'note' });
  if (!force && status?.status === 'ready' && status.sourceSignature === sourceSignature && status.embeddingModelKey === embeddingModelKey) {
    return { indexed: false, unchanged: true };
  }
  const chunks = chunkNote(note);
  const request = { documentKey, sourceType: 'note', title: note.title, sourceSignature, embeddingModelKey, totalChunkCount: chunks.length };
  try {
    const indexed = [];
    const batchSize = embedding.batchSize || 24;
    for (let offset = 0; offset < chunks.length; offset += batchSize) {
      const batch = chunks.slice(offset, offset + batchSize);
      const vectors = await embed(batch.map((chunk) => chunk.text), embedding);
      if (vectors.length !== batch.length) throw new Error('Embedding service returned an incomplete note batch');
      indexed.push(...batch.map((chunk, index) => ({ ...chunk, embedding: vectors[index] })));
    }
    await store.indexDocument({ ...request, chunks: indexed });
    return { indexed: true };
  } catch (error) {
    await store.reportFailure({ ...request, errorMessage: error.message });
    throw error;
  }
}

function createNoteIndexer({ noteStore, ragStore, appPaths, resolveEmbedding = () => resolveNoteEmbedding(appPaths) }) {
  const pending = new Map();
  let scheduled = false;
  let running = false;
  let closed = false;
  let accepting = true;
  const state = { completed: 0, failed: 0, lastError: null };
  let idleResolve;
  let idle = Promise.resolve();
  // 退出超时时取消在途 embedding 请求（fetch 由 utils.embedTexts 透传 signal）。
  // Worker 执行单元的 embedding 在另一个线程内，signal 不可结构化克隆；
  // 该路径由 shutdown 预算到点后终止 worker 来取消。
  const shutdownAbort = new AbortController();
  const canAbortEmbedding = ragStore?.execution !== 'worker';

  function embeddingWithShutdownSignal(embedding) {
    if (!canAbortEmbedding) return embedding;
    if (!embedding.signal) return { ...embedding, signal: shutdownAbort.signal };
    if (typeof AbortSignal.any === 'function') {
      return { ...embedding, signal: AbortSignal.any([embedding.signal, shutdownAbort.signal]) };
    }
    return embedding;
  }

  async function drain() {
    scheduled = false;
    running = true;
    while (pending.size) {
      const [id, force] = pending.entries().next().value;
      pending.delete(id);
      try {
        const note = noteStore.getNote({ id, includeDeleted: true });
        const embedding = resolveEmbedding();
        if (!note) continue;
        if (note.deletedAt) await ragStore.removeNoteIndex({ id });
        else if (embedding) await ragStore.indexNote({ note, embedding: embeddingWithShutdownSignal(embedding), force });
        else continue;
        state.completed += 1;
      } catch (error) {
        state.failed += 1;
        state.lastError = error.message;
      }
    }
    running = false;
    idleResolve?.();
  }

  function scheduleDrain() {
    if (scheduled || running || pending.size === 0) return;
    scheduled = true;
    idle = new Promise((resolve) => { idleResolve = resolve; });
    setImmediate(() => {
      if (pending.size) void drain();
      else { scheduled = false; idleResolve?.(); }
    });
  }

  function enqueue(note, force = false) {
    if (closed || !accepting || (!note.deletedAt && !resolveEmbedding())) return;
    pending.set(note.id, force || pending.get(note.id) === true);
    scheduleDrain();
  }

  return {
    enqueue,
    rebuild() {
      if (!resolveEmbedding()) return { queued: 0, warning: 'Embedding 未在 PaperQuay 中配置，未启动笔记索引。' };
      state.completed = 0;
      state.failed = 0;
      state.lastError = null;
      const notes = noteStore.eligibleSearchNotes({});
      for (const note of notes) enqueue(note, true);
      return { queued: notes.length };
    },
    status: () => ({ ...state, pending: pending.size, running: scheduled || running }),
    whenIdle: () => idle,
    /**
     * Stop accepting new work and wait for the queued note indexing to finish.
     * Returns a summary instead of throwing so the quit path can always proceed.
     */
    async closeWhenIdle({ timeoutMs = 0 } = {}) {
      accepting = false;
      scheduleDrain();
      const isIdle = () => !scheduled && !running && pending.size === 0;
      // Count the job that has already left the queue but is still in flight.
      const outstanding = () => pending.size + (running ? 1 : 0);
      if (isIdle()) {
        return { drained: true, timedOut: false, pending: 0 };
      }
      const waiting = idle;
      if (!(Number(timeoutMs) > 0)) {
        await waiting;
        return { drained: isIdle(), timedOut: false, pending: outstanding() };
      }
      let timer;
      const timedOut = await Promise.race([
        waiting.then(() => false),
        new Promise((resolve) => { timer = setTimeout(() => resolve(true), timeoutMs); timer.unref?.(); }),
      ]);
      clearTimeout(timer);
      if (timedOut) {
        // 停止等待后取消在途请求，避免退出流程一直占着网络/worker 资源。
        shutdownAbort.abort();
      }
      return { drained: isIdle(), timedOut, pending: outstanding() };
    },
    close() {
      closed = true;
      accepting = false;
      pending.clear();
      shutdownAbort.abort();
      if (!scheduled && !running) idleResolve?.();
    },
  };
}

module.exports = { resolveNoteEmbedding, noteModelKey, indexNote, createNoteIndexer };

// MCP writes close their noteStore immediately. Index snapshots without retaining
// that connection; close the single per-directory worker when the queue drains.
const externalQueues = new Map();
const activeExternalDrains = new Set();

function isMcpEmbeddingDisabled() {
  return String(process.env.PAPERQUAY_MCP_EMBEDDING || '').trim().toLowerCase() === 'off';
}

function enqueueExternalNote(appPaths, note, options = {}) {
  if (!note.deletedAt && (isMcpEmbeddingDisabled() || !resolveNoteEmbedding(appPaths))) return;
  const key = appPaths.ragDatabasePath;
  let state = externalQueues.get(key);
  if (!state) {
    const queue = new Map();
    const createWorkerStore = typeof options.createWorkerStore === 'function'
      ? options.createWorkerStore
      : (paths, workerOpts) => require('./ragWorkerHost.cjs').createRagWorkerStore(paths, workerOpts);
    let resolveDone;
    const done = new Promise((resolve) => { resolveDone = resolve; });
    state = { key, queue, done, worker: null, cancelled: false };
    externalQueues.set(key, state);
    activeExternalDrains.add(state);
    setImmediate(async () => {
      try {
        if (state.cancelled) return;
        state.worker = createWorkerStore(appPaths, { skipOrphanStagingCleanup: true });
        while (!state.cancelled && queue.size) {
          const [id, snapshot] = queue.entries().next().value;
          queue.delete(id);
          const { createNoteStore } = require('./noteStore.cjs');
          const notes = createNoteStore(appPaths);
          let latest;
          try { latest = notes.getNote({ id, includeDeleted: true }); }
          finally { notes.close(); }
          const embedding = isMcpEmbeddingDisabled() ? null : resolveNoteEmbedding(appPaths);
          if (!latest) latest = snapshot;
          if (!latest.deletedAt && !embedding) continue;
          const worker = state.worker;
          if (state.cancelled || !worker) return;
          try {
            if (latest.deletedAt) await worker.removeNoteIndex({ id });
            else await worker.indexNote({ note: latest, embedding });
          }
          catch (error) { console.warn('[paperquay] MCP note indexing failed.', error.message); }
        }
      } catch (error) {
        console.warn('[paperquay] MCP note worker unavailable.', error.message);
      } finally {
        if (externalQueues.get(key) === state) {
          externalQueues.delete(key);
        }
        const worker = state.worker;
        state.worker = null;
        if (worker) {
          try { await worker.close(); }
          catch (error) { console.warn('[paperquay] MCP note worker close failed.', error.message); }
        }
        activeExternalDrains.delete(state);
        resolveDone();
      }
    });
  }
  state.queue.set(note.id, note);
}

/**
 * Wait for pending MCP external note embedding queues to finish indexing and close
 * their workers, bounded by `timeoutMs`.
 */
async function drainExternalQueues({ timeoutMs = 5000, ragDatabasePath = '' } = {}) {
  const matchKey = typeof ragDatabasePath === 'string' && ragDatabasePath.trim()
    ? ragDatabasePath.trim()
    : '';
  const collectStates = () => (
    matchKey
      ? [...activeExternalDrains].filter((entry) => entry.key === matchKey)
      : [...activeExternalDrains]
  );

  if (collectStates().length === 0) {
    return { drained: true, timedOut: false, remaining: 0 };
  }

  const budget = Number(timeoutMs);
  const waitAll = async () => {
    let states = collectStates();
    while (states.length > 0) {
      await Promise.allSettled(states.map((entry) => entry.done));
      states = collectStates();
    }
  };

  if (!(budget > 0)) {
    await waitAll();
    const remaining = collectStates().length;
    return { drained: remaining === 0, timedOut: false, remaining };
  }

  let timer;
  const timedOut = await Promise.race([
    waitAll().then(() => false),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(true), budget);
      timer.unref?.();
    }),
  ]);
  clearTimeout(timer);

  const remainingStates = collectStates();
  if (timedOut && remainingStates.length > 0) {
    await Promise.allSettled(
      remainingStates.map((entry) => {
        entry.cancelled = true;
        entry.queue.clear();
        if (externalQueues.get(entry.key) === entry) {
          externalQueues.delete(entry.key);
        }
        const worker = entry.worker;
        entry.worker = null;
        return worker ? worker.close({ timeoutMs: 0 }) : Promise.resolve();
      }),
    );
  }

  const remaining = collectStates().length;
  return { drained: !timedOut && remaining === 0, timedOut, remaining };
}

module.exports.enqueueExternalNote = enqueueExternalNote;
module.exports.drainExternalQueues = drainExternalQueues;
