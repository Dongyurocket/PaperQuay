import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const {
  createRagWorkerStore,
  RAG_WORKER_METHODS,
  READ_ONLY_METHODS,
} = require('../electron/backend/ragWorkerHost.cjs');
const { createRagStore } = require('../electron/backend/ragStore.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { createAppSettingsStore } = require('../electron/backend/appSettings.cjs');
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const rerank = require('../electron/backend/rag/rerank.cjs');
const { indexPapersBatch } = require('../electron/backend/rag/indexPipeline.cjs');
const {
  CANONICAL_TOOL_MAPPINGS,
  buildUnifiedCatalog,
} = require('../electron/core/buildUnifiedCatalog.cjs');
const mcpTools = require('../electron/mcp/mcpTools.cjs');
const {
  MCP_BUNDLE_OPTIONS,
  MCP_WORKER_BUNDLE_OPTIONS,
  MCP_CLI_BUNDLE_OPTIONS,
} = require('../scripts/bundleMcpConfig.cjs');
const {
  createStorageGovernanceCommands,
  loadActivePapersForGovernance,
} = require('../electron/backend/storageGovernanceCommands.cjs');
const {
  WINDOWS_RENAME_RETRY_DELAYS_MS,
  writeShimAtomically,
} = require('../electron/cli/setupShim.cjs');
const { buildMineruCachePaths } = require('../src/shared/mineruCachePaths.cjs');

const TEST_ROOT = path.resolve(process.cwd(), '.tmp-work', 'phase3-hardening');

function safeRemoveDir(dir: string) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  } catch {
    // Windows may briefly hold SQLite/worker handles after worker thread exit.
  }
}

after(() => {
  safeRemoveDir(TEST_ROOT);
});

function createIsolatedPaths(prefix: string) {
  fs.mkdirSync(TEST_ROOT, { recursive: true });
  const root = path.join(TEST_ROOT, `${prefix}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
  const dataDir = path.join(root, 'PaperQuay');
  const storageDir = path.join(dataDir, 'paperquay-data');
  const mineruCacheDir = path.join(dataDir, '.mineru-cache');
  fs.mkdirSync(storageDir, { recursive: true });
  fs.mkdirSync(mineruCacheDir, { recursive: true });

  return {
    root,
    dataDir,
    storageDir,
    mineruCacheDir,
    cleanup() {
      safeRemoveDir(root);
    },
    appPaths: {
      dataDir,
      configPath: path.join(dataDir, '.settings', 'paperquay.config.json'),
      mineruCacheDir,
      parseEditsDir: path.join(dataDir, 'parse-edits'),
      remotePdfDownloadDir: path.join(dataDir, '.downloads', 'pdfs'),
      libraryPath: path.join(dataDir, 'paperquay-library.json'),
      libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
      notesDatabasePath: path.join(dataDir, 'paperquay-notes.sqlite'),
      ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite'),
      screenshotDir: path.join(dataDir, '.screenshots'),
    },
  };
}

class FakeWorker extends EventEmitter {
  terminated = false;
  posted: Array<Record<string, unknown>> = [];
  respond = new Set<string>();
  respondToClose = true;

  postMessage(message: Record<string, unknown>): void {
    this.posted.push(message);
    const method = String(message.method);
    if (method === 'close') {
      if (this.respondToClose) {
        this.emit('message', { id: message.id, ok: true, result: null });
      }
      return;
    }
    if (this.respond.has(method)) {
      this.emit('message', { id: message.id, ok: true, result: { method } });
    }
  }

  async terminate(): Promise<number> {
    this.terminated = true;
    return 0;
  }

  crash(error: Error = new Error('simulated worker crash')): void {
    this.emit('error', error);
  }
}

// ---------------------------------------------------------------------------
// 1. B-P1-6: 3-Step Rerank Decoupling keeps sibling read worker unblocked
// ---------------------------------------------------------------------------

test('B-P1-6: 3-step rerank releases read worker before HTTP rerank so sibling reads do not block and post-rerank xref expansion still runs', async () => {
  assert.ok(RAG_WORKER_METHODS.includes('prepareRerankRetrieval'));
  assert.ok(RAG_WORKER_METHODS.includes('finalizeRerankRetrieval'));
  assert.ok(READ_ONLY_METHODS.has('prepareRerankRetrieval'));
  assert.ok(READ_ONLY_METHODS.has('finalizeRerankRetrieval'));

  const iso = createIsolatedPaths('rerank-decouple');
  const { appPaths } = iso;
  const settingsStore = createAppSettingsStore({ appPaths });
  settingsStore.patch({
    rerankEnabled: true,
    rerankProvider: 'custom',
    rerankModel: 'slow-reranker-v1',
  });
  settingsStore.patchSecrets({ rerankApiKey: 'sk-phase3-rerank-secret' });

  let notifyRerankInFlight: (() => void) | null = null;
  const rerankInFlight = new Promise<void>((resolve) => {
    notifyRerankInFlight = resolve;
  });
  let releaseRerankResponse: (() => void) | null = null;
  const holdRerankResponse = new Promise<void>((resolve) => {
    releaseRerankResponse = resolve;
  });
  const receivedAuthHeaders: string[] = [];

  const server = http.createServer((req, res) => {
    receivedAuthHeaders.push(String(req.headers.authorization || ''));
    let body = '';
    req.on('data', (chunk) => { body += chunk.toString('utf8'); });
    req.on('end', async () => {
      const payload = JSON.parse(body || '{}');
      const docs: string[] = Array.isArray(payload.documents) ? payload.documents : [];
      notifyRerankInFlight?.();
      await holdRerankResponse;
      const results = docs
        .map((doc, index) => ({
          index,
          relevance_score: doc.includes('Eq. (8.5)') ? 0.99 : 0.2,
        }))
        .sort((a, b) => b.relevance_score - a.relevance_score);
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ results }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  const address = server.address() as import('node:net').AddressInfo;
  const rerankBaseUrl = `http://127.0.0.1:${address.port}/v1/rerank`;
  const workerStore = createRagWorkerStore(appPaths, { deferVectorBackfill: true });

  try {
    await workerStore.indexDocument({
      documentKey: 'decouple-book',
      title: 'Decouple Book',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-db1',
      embeddingModelKey: 'embed-v1',
      totalChunkCount: 3,
      chunks: [
        {
          chunkId: 'db-1',
          chunkIndex: 0,
          pageIndex: 10,
          sectionId: 'sec-8',
          sectionPath: ['Chapter 8', '8.2 Flutter'],
          text: 'General aeroelastic flutter onset overview on page 10.',
          embedding: [0.95, 0.3122, 0, 0],
        },
        {
          chunkId: 'db-2',
          chunkIndex: 1,
          pageIndex: 12,
          sectionId: 'sec-8',
          sectionPath: ['Chapter 8', '8.2 Flutter'],
          text: 'Flutter stability proof referencing Eq. (8.5) directly.',
          embedding: [0.6, 0.8, 0, 0],
        },
        {
          chunkId: 'db-eq85',
          chunkIndex: 2,
          pageIndex: 40,
          sectionId: 'sec-app',
          sectionPath: ['Appendix', 'Equations'],
          text: 'Flutter determinant: \\det(K - \\omega^2 M) = 0 \\tag{8.5}',
          embedding: [0, 0, 0, 1],
        },
      ],
    });

    // Start slow rerank via retrieveDocumentChunks (exact path used by aiCommands / qaRetrievalToolbox).
    let rerankSettled = false;
    const rerankPromise = workerStore.retrieveDocumentChunks({
      documentKey: 'decouple-book',
      sourceType: 'mineru-markdown',
      embeddingModelKey: 'embed-v1',
      queryEmbedding: [1, 0, 0, 0],
      queryText: 'aeroelastic flutter',
      topK: 2,
      includeDiagnostics: true,
      enableAutoMerge: false,
      enableXrefExpansion: true,
      rerank: {
        enabled: true,
        provider: 'custom',
        baseUrl: rerankBaseUrl,
        model: 'slow-reranker-v1',
        topN: 2,
      },
    }).then((res: any) => {
      rerankSettled = true;
      return res;
    });

    // Wait until HTTP /rerank is actively blocked in Step 2.
    await rerankInFlight;
    assert.equal(rerankSettled, false, 'HTTP rerank must still be held open');

    // Sibling reads on the read worker MUST complete immediately without waiting for Step 2 HTTP!
    const siblingStart = performance.now();
    const [statuses, indexStatus, pages, kwHits] = await Promise.all([
      workerStore.listIndexStatuses(),
      workerStore.getDocumentIndexStatus({ documentKey: 'decouple-book', sourceType: 'mineru-markdown' }),
      workerStore.readDocumentPages({ documentKey: 'decouple-book', pageStart: 11, pageEnd: 13 }),
      workerStore.retrieveKeywordChunks({ documentKey: 'decouple-book', queryText: 'determinant', topK: 2 }),
    ]);
    const siblingElapsedMs = performance.now() - siblingStart;

    assert.equal(rerankSettled, false, 'sibling reads must finish while HTTP rerank is still blocked');
    assert.ok(siblingElapsedMs < 2000, `sibling reads took too long (${siblingElapsedMs.toFixed(1)}ms)`);
    assert.equal(statuses.length >= 1, true);
    assert.equal(indexStatus?.status, 'ready');
    assert.equal(pages.slices.length >= 1, true);
    assert.equal(kwHits.length >= 1, true);

    // Now release Step 2 HTTP rerank response and verify Step 3 rerank ordering + post-rerank xref expansion.
    releaseRerankResponse?.();
    const diag = await rerankPromise;

    assert.deepEqual(receivedAuthHeaders, ['Bearer sk-phase3-rerank-secret']);
    assert.equal(diag.rerankMode, 'http-api');
    assert.equal(diag.results[0].chunkId, 'db-2', 'Step 2 rerank must promote db-2 to rank 1');
    assert.equal(diag.results[0].rerankRank, 1);
    assert.equal(
      diag.results.some((item: any) => item.chunkId === 'db-eq85' && item.xrefExpanded === true),
      true,
      'Step 3 must still run post-rerank 1-hop xref expansion',
    );
  } finally {
    releaseRerankResponse?.();
    await workerStore.close({ timeoutMs: 2000 });
    server.closeAllConnections?.();
    server.close();
    iso.cleanup();
  }
});

test('B-P1-6: 3-step decoupled rerank over real ragWorkerHost preserves source version barrier across Step 2 HTTP gap', async () => {
  const iso = createIsolatedPaths('rerank-source-barrier');
  const { appPaths } = iso;

  // Seed library DB with paper_b at source_revision = 1.
  const libStore = createLibraryStore(appPaths);
  const nowMs = Date.now();
  libStore.savePaper({
    id: 'paper_b',
    title: 'Barrier Paper',
    titleZh: null,
    year: '2026',
    publication: 'Test',
    doi: null,
    url: null,
    abstractText: null,
    itemType: 'journalArticle',
    tier: null,
    keywords: [],
    importedAt: nowMs,
    updatedAt: nowMs,
    lastReadAt: null,
    readingProgress: 0,
    isFavorite: false,
    userNote: null,
    aiSummary: null,
    citation: null,
    source: 'local',
    sortOrder: 0,
    authors: [],
    tags: [],
    categoryIds: [],
    attachments: [],
    ragEnabled: true,
  });
  libStore.close();
  const libDb = new DatabaseSync(appPaths.libraryDatabasePath);
  const workerStore = createRagWorkerStore(appPaths, { deferVectorBackfill: true });

  try {
    libDb.exec(`
      INSERT INTO paper_pdf_sources (paper_id, source_revision, primary_attachment_id, source_paused)
      VALUES ('paper_b', 1, 'att_v1', 0)
      ON CONFLICT(paper_id) DO UPDATE SET source_revision = 1, primary_attachment_id = 'att_v1', source_paused = 0;
    `);

    await workerStore.indexDocument({
      documentKey: 'paper_b',
      title: 'Barrier Paper',
      sourceType: 'pdf-text',
      sourceSignature: 'sig-v1',
      embeddingModelKey: 'embed-v1',
      sourceRevision: 1,
      primaryAttachmentId: 'att_v1',
      totalChunkCount: 2,
      chunks: [
        { chunkId: 'b1', chunkIndex: 0, pageIndex: 0, text: 'xylophone generation one alpha', embedding: [1, 0] },
        { chunkId: 'b2', chunkIndex: 1, pageIndex: 1, text: 'xylophone generation one beta', embedding: [0.9, 0.1] },
      ],
    });

    let fetchCalled = false;
    const rows = await workerStore.retrieveDocumentChunksWithRerank({
      queryText: 'xylophone',
      queryEmbedding: [1, 0],
      rerank: {
        enabled: true,
        provider: 'cohere',
        model: 'mock',
        baseUrl: 'https://example.invalid/rerank',
        apiKey: 'mock',
      },
    }, {
      fetchImpl: async () => {
        fetchCalled = true;
        // Mid-rerank PDF source revision advances 1 -> 2 and is re-indexed while Step 2 HTTP is in flight.
        libDb.exec("UPDATE paper_pdf_sources SET source_revision = 2, primary_attachment_id = 'att_v2' WHERE paper_id = 'paper_b'");
        await workerStore.indexDocument({
          documentKey: 'paper_b',
          title: 'Barrier Paper',
          sourceType: 'pdf-text',
          sourceSignature: 'sig-v2',
          embeddingModelKey: 'embed-v1',
          sourceRevision: 2,
          primaryAttachmentId: 'att_v2',
          totalChunkCount: 1,
          chunks: [
            { chunkId: 'b1-v2', chunkIndex: 0, pageIndex: 0, text: 'xylophone generation two', embedding: [1, 0] },
          ],
        });
        return Response.json({ results: [{ index: 0, relevance_score: 0.99 }] });
      },
    });

    assert.equal(fetchCalled, true);
    assert.deepEqual(rows, [], 'Step 3 barrier must drop stale generation chunks when source_revision changed during Step 2');
  } finally {
    await workerStore.close({ timeoutMs: 2000 });
    if (libDb.isOpen) libDb.close();
    iso.cleanup();
  }
});

test('B-P1-6: rerankCandidates enforces unified deadline budget (< 15s default) and checks abort + remaining budget before LLM fallback', async () => {
  assert.ok(
    rerank.DEFAULT_RERANK_TIMEOUT_MS > 0 && rerank.DEFAULT_RERANK_TIMEOUT_MS < 15_000,
    `expected DEFAULT_RERANK_TIMEOUT_MS < 15000, got ${rerank.DEFAULT_RERANK_TIMEOUT_MS}`,
  );

  const candidates = [
    { chunkId: 'c1', text: 'First candidate passage' },
    { chunkId: 'c2', text: 'Second candidate passage' },
  ];

  // 1. When HTTP rerank exhausts the unified budget, LLM fallback MUST NOT run.
  let llmCalledOnTimeout = false;
  const startedTimeout = Date.now();
  const timeoutRes = await rerank.rerankCandidates({
    query: 'test unified deadline',
    candidates,
    topN: 2,
    timeoutMs: 90,
    rerankConfig: {
      enabled: true,
      provider: 'siliconflow',
      apiKey: 'sk-test',
      llmFallbackEnabled: true,
    },
    llmFallbackConfig: {
      baseUrl: 'https://chat.example.invalid/v1',
      model: 'fast-model',
      apiKey: 'sk-chat',
    },
    fetchImpl: (_url: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
    }),
    chatRequestImpl: async () => {
      llmCalledOnTimeout = true;
      return JSON.stringify({ ordered_ids: ['c2', 'c1'] });
    },
  });
  const elapsedTimeout = Date.now() - startedTimeout;
  assert.equal(llmCalledOnTimeout, false, 'LLM fallback must be skipped once unified deadline budget is exhausted');
  assert.equal(timeoutRes.mode, 'rrf-fallback');
  assert.match(String(timeoutRes.fallbackReason), /RERANK_TIMEOUT/);
  assert.match(String(timeoutRes.fallbackReason), /budget-exhausted/i);
  assert.ok(elapsedTimeout < 500, `expected bounded timeout well under 500ms, took ${elapsedTimeout}ms`);

  // 2. When caller aborts signal during HTTP rerank, LLM fallback MUST NOT run.
  const controller = new AbortController();
  let llmCalledOnAbort = false;
  const abortRes = await rerank.rerankCandidates({
    query: 'test abort before llm',
    candidates,
    topN: 2,
    timeoutMs: 5_000,
    signal: controller.signal,
    rerankConfig: {
      enabled: true,
      provider: 'siliconflow',
      apiKey: 'sk-test',
      llmFallbackEnabled: true,
    },
    llmFallbackConfig: {
      baseUrl: 'https://chat.example.invalid/v1',
      model: 'fast-model',
      apiKey: 'sk-chat',
    },
    fetchImpl: (_url: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
      setTimeout(() => controller.abort(), 15);
      init?.signal?.addEventListener('abort', () => {
        const err = new Error('user cancelled');
        err.name = 'AbortError';
        reject(err);
      });
    }),
    chatRequestImpl: async () => {
      llmCalledOnAbort = true;
      return JSON.stringify({ ordered_ids: ['c2', 'c1'] });
    },
  });
  assert.equal(llmCalledOnAbort, false, 'LLM fallback must never be invoked when signal is already aborted');
  assert.equal(abortRes.mode, 'rrf-fallback');
  assert.match(String(abortRes.fallbackReason), /ABORT/i);

  // 3. When HTTP fails after consuming part of the budget, LLM fallback receives ONLY the remaining budget.
  let observedLlmTimeoutMs = 0;
  const partialRes = await rerank.rerankCandidates({
    query: 'test remaining budget',
    candidates,
    topN: 2,
    timeoutMs: 400,
    rerankConfig: {
      enabled: true,
      provider: 'siliconflow',
      apiKey: 'sk-test',
      llmFallbackEnabled: true,
    },
    llmFallbackConfig: {
      baseUrl: 'https://chat.example.invalid/v1',
      model: 'fast-model',
      apiKey: 'sk-chat',
    },
    fetchImpl: async () => {
      await new Promise((r) => setTimeout(r, 80));
      return new Response('Service Unavailable', { status: 503 });
    },
    chatRequestImpl: async (_opts: any, _messages: any, extra: any) => {
      observedLlmTimeoutMs = Number(extra?.timeoutMs || 0);
      return JSON.stringify({ ordered_ids: ['c2', 'c1'] });
    },
  });
  assert.equal(partialRes.mode, 'llm-listwise');
  assert.deepEqual(partialRes.orderedIds, ['c2', 'c1']);
  assert.ok(
    observedLlmTimeoutMs > 0 && observedLlmTimeoutMs <= 350,
    `LLM fallback must receive remaining budget (< 400ms), got ${observedLlmTimeoutMs}ms`,
  );
});

// ---------------------------------------------------------------------------
// 2. A-P2-5: ragWorkerHost barrier rejects orphaned reader calls & preserves restart budget
// ---------------------------------------------------------------------------

test('A-P2-5: barrier rejects orphaned reader promises promptly without consuming crash restart budget', async () => {
  const writer = new FakeWorker();
  writer.respond.add('compactStorage');
  writer.respond.add('listIndexStatuses');

  const readers: FakeWorker[] = [];
  const store = createRagWorkerStore(
    { dataDir: 'memory' },
    {
      createWorker: () => writer,
      createReadWorker: () => {
        const reader = new FakeWorker();
        reader.respond.add('listIndexStatuses');
        readers.push(reader);
        return reader;
      },
      barrierReadCloseTimeoutMs: 25,
      callTimeoutMs: 10_000,
      maxRestarts: 2,
      restartWindowMs: 60_000,
    },
  );

  try {
    // 1. Initial lazy spawn of readWorker #0 does NOT consume crash restart budget.
    assert.deepEqual(await store.listIndexStatuses(), { method: 'listIndexStatuses' });
    assert.equal(readers.length, 1);

    // 2. Start a hung reader call (getChunkContext never responds, and close also stalls) then trigger a barrier.
    readers[0].respondToClose = false;
    const orphanedRead = store.getChunkContext({ documentKey: 'doc', chunkId: 'c1' });
    const barrierStarted = performance.now();
    const barrierPromise = store.compactStorage({ dryRun: true });

    await assert.rejects(orphanedRead, (err: any) => {
      assert.equal(err.code, 'RAG_READ_WORKER_BARRIER_CLOSED');
      return true;
    });
    const orphanRejectMs = performance.now() - barrierStarted;
    assert.ok(
      orphanRejectMs < 1000,
      `orphaned reader promise must reject promptly (not hang 10s/30s), took ${orphanRejectMs.toFixed(1)}ms`,
    );
    await barrierPromise;
    assert.equal(readers[0].terminated, true);

    // 3. Four consecutive intentional barriers (> maxRestarts: 2) must NEVER exhaust the crash restart budget.
    for (let i = 0; i < 4; i += 1) {
      assert.deepEqual(await store.listIndexStatuses(), { method: 'listIndexStatuses' });
      const latestReader = readers[readers.length - 1];
      assert.equal(
        latestReader.posted.some((m) => m.method === 'listIndexStatuses'),
        true,
        `expected read #${i + 1} after barrier to route to freshly respawned readWorker`,
      );
      await store.compactStorage({ dryRun: true });
    }
    assert.equal(readers.length, 5, 'initial spawn + 4 intentional barrier respawns must all succeed');

    // 4. Actual unexpected readWorker crashes DO consume crash restart budget (maxRestarts: 2).
    await store.listIndexStatuses(); // spawns reader #6 (index 5)
    assert.equal(readers.length, 6);

    const crash1Pending = store.getChunkContext({ documentKey: 'doc', chunkId: 'crash-1' });
    readers[5].crash(new Error('reader crash 1'));
    await assert.rejects(crash1Pending, /reader crash 1/);

    await store.listIndexStatuses(); // crash restart #1 -> spawns reader #7 (index 6)
    assert.equal(readers.length, 7);

    const crash2Pending = store.getChunkContext({ documentKey: 'doc', chunkId: 'crash-2' });
    readers[6].crash(new Error('reader crash 2'));
    await assert.rejects(crash2Pending, /reader crash 2/);

    await store.listIndexStatuses(); // crash restart #2 -> spawns reader #8 (index 7)
    assert.equal(readers.length, 8);

    const crash3Pending = store.getChunkContext({ documentKey: 'doc', chunkId: 'crash-3' });
    readers[7].crash(new Error('reader crash 3'));
    await assert.rejects(crash3Pending, /reader crash 3/);

    // Budget (2 crash restarts) is now exhausted -> read falls back to writer without spawning reader #9.
    const writerCountBefore = writer.posted.filter((m) => m.method === 'listIndexStatuses').length;
    assert.deepEqual(await store.listIndexStatuses(), { method: 'listIndexStatuses' });
    assert.equal(readers.length, 8, 'exhausted read crash budget must not spawn reader #9');
    assert.equal(
      writer.posted.filter((m) => m.method === 'listIndexStatuses').length,
      writerCountBefore + 1,
      'read must fall back to writer once read crash budget is exhausted',
    );
  } finally {
    await store.close({ timeoutMs: 200 });
  }
});

test('R3-P1-04: close waits for detached reader termination and cancels the suspended barrier', { timeout: 2000 }, async () => {
  const writer = new FakeWorker();
  writer.respond.add('compactStorage');
  const reader = new FakeWorker();
  reader.respond.add('listIndexStatuses');
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  reader.terminate = async () => {
    reader.emit('terminating');
    await gate;
    reader.terminated = true;
    return 0;
  };
  const store = createRagWorkerStore({ dataDir: 'memory' }, {
    createWorker: () => writer, createReadWorker: () => reader,
  });
  try {
    await store.listIndexStatuses();
    const terminating = once(reader, 'terminating');
    const barrier = store.compactStorage({ dryRun: true }).catch((error: Error) => error);
    await terminating;
    let closed = false;
    const closing = store.close().then((result: unknown) => {
      closed = true;
      return result;
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(writer.terminated, true);
    assert.equal(closed, false, 'close finished while the reader was still terminating');
    release();
    assert.deepEqual(await closing, { timedOut: false });
    assert.equal(reader.terminated, true);
    assert.equal((await barrier).code, 'RAG_WORKER_CLOSED');
    assert.equal(writer.posted.filter(({ method }) => method === 'compactStorage').length, 0);
  } finally {
    release();
    await store.close();
  }
});

test('P1-06: barrier timeout force-terminates hung writer before releasing read workers and cleanly rebuilds', async () => {
  let writer1TerminateStarted!: () => void;
  const writer1TerminateStartedPromise = new Promise<void>((resolve) => {
    writer1TerminateStarted = resolve;
  });
  let releaseWriter1Terminate!: () => void;
  const writer1TerminateGate = new Promise<void>((resolve) => {
    releaseWriter1Terminate = resolve;
  });

  class DeferredTerminateWorker extends FakeWorker {
    override async terminate(): Promise<number> {
      writer1TerminateStarted();
      await writer1TerminateGate;
      this.terminated = true;
      return 0;
    }
  }

  const writers: FakeWorker[] = [];
  const readers: FakeWorker[] = [];

  const store = createRagWorkerStore(
    { dataDir: 'memory' },
    {
      createWorker: () => {
        if (writers.length === 0) {
          // Writer #1 hangs on replaceWithSnapshot (not in respond set)
          const w1 = new DeferredTerminateWorker();
          w1.respond.add('listIndexStatuses');
          w1.respond.add('indexDocument');
          writers.push(w1);
          return w1;
        }
        const wNext = new FakeWorker();
        wNext.respond.add('listIndexStatuses');
        wNext.respond.add('getChunkContext');
        wNext.respond.add('indexDocument');
        writers.push(wNext);
        return wNext;
      },
      createReadWorker: () => {
        const reader = new FakeWorker();
        reader.respond.add('listIndexStatuses');
        reader.respond.add('getChunkContext');
        readers.push(reader);
        return reader;
      },
      methodTimeouts: { replaceWithSnapshot: 30 },
      callTimeoutMs: undefined,
      barrierReadCloseTimeoutMs: 25,
    },
  );

  try {
    // Spawn initial reader #0 via a normal read.
    assert.deepEqual(await store.listIndexStatuses(), { method: 'listIndexStatuses' });
    assert.equal(readers.length, 1);

    // Issue barrier replaceWithSnapshot which hangs on writer #1 until RAG_WORKER_TIMEOUT.
    let barrierRejected = false;
    const barrierPromise = store.replaceWithSnapshot('/tmp/fake-snapshot.sqlite').catch((err: any) => {
      barrierRejected = true;
      throw err;
    });

    // Concurrently issue a read while the barrier is active.
    let read1Settled = false;
    const concurrentRead1 = store.getChunkContext({ documentKey: 'doc', chunkId: 'c-1' }).then((res: any) => {
      read1Settled = true;
      return res;
    });

    // Wait until barrier timeout triggers writer #1 termination, while holding terminate() open.
    await writer1TerminateStartedPromise;

    // Even if a second read arrives or detached writer #1 emits a stray ready message during terminate(),
    // NO new read worker may spawn before writer #1 finishes terminating.
    writers[0].emit('message', { type: 'ready', role: 'writer' });
    let read2Settled = false;
    const concurrentRead2 = store.getChunkContext({ documentKey: 'doc', chunkId: 'c-2' }).then((res: any) => {
      read2Settled = true;
      return res;
    });
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(writers[0].terminated, false, 'writer #1 terminate() is still gated');
    assert.equal(barrierRejected, false, 'barrier must not release before writer #1 terminate() settles');
    assert.equal(readers.length, 1, 'no new read worker may start before old writer terminates');
    assert.equal(writers.length, 1, 'no replacement writer may start before old writer terminates');
    assert.equal(read1Settled, false);
    assert.equal(read2Settled, false);

    // Release writer #1 terminate() -> barrier rejects with RAG_WORKER_TIMEOUT, then queued reads proceed cleanly.
    releaseWriter1Terminate();

    await assert.rejects(barrierPromise, (err: any) => {
      assert.equal(err.code, 'RAG_WORKER_TIMEOUT');
      return true;
    });
    assert.equal(writers[0].terminated, true);

    assert.deepEqual(await concurrentRead1, { method: 'getChunkContext' });
    assert.deepEqual(await concurrentRead2, { method: 'getChunkContext' });
    assert.equal(writers.length, 2, 'host must lazily rebuild writer #2 after old writer exited');
    assert.equal(readers.length, 2, 'read worker #2 may start only after old writer terminated');

    // Subsequent writes and reads continue serving normally on the rebuilt workers.
    assert.deepEqual(await store.indexDocument({ documentKey: 'doc-after' }), { method: 'indexDocument' });
    assert.deepEqual(await store.listIndexStatuses(), { method: 'listIndexStatuses' });
  } finally {
    releaseWriter1Terminate();
    await store.close({ timeoutMs: 200 });
  }
});

// ---------------------------------------------------------------------------
// 3. B-P2-1: indexPipeline records status='failed' & last_error on non-abort Phase 2 failure
// ---------------------------------------------------------------------------

test('B-P2-1: indexPipeline Phase 2 non-abort embedding failure records status=failed and last_error via ragStore.reportFailure, while abort does not', async () => {
  const iso = createIsolatedPaths('index-pipeline-phase2');
  const { appPaths, storageDir, mineruCacheDir } = iso;
  const libStore = createLibraryStore(appPaths);
  try {
    const lib = libStore.load();
    lib.settings.storageDir = storageDir;
    libStore.save(lib);

    const paperId = 'paper_phase2_fail';
    const paperTitle = 'Phase 2 Failure Recording Paper';
    const nowMs = Date.now();
    const dummyPdfPath = path.join(storageDir, `${paperId}.pdf`);
    fs.writeFileSync(dummyPdfPath, Buffer.from('%PDF-1.4 dummy'));

    libStore.saveImportedPaper(
      {
        id: paperId,
        title: paperTitle,
        authors: [{ id: 'a1', name: 'Test Author', sortOrder: 0 }],
        year: '2026',
        publication: 'Test Conf',
        itemType: 'journalArticle',
        abstractText: '',
        keywords: [],
        tags: [],
        categoryIds: [],
        attachments: [{
          id: 'att_p2_1',
          paperId,
          kind: 'pdf',
          ownership: 'managed',
          originalPath: dummyPdfPath,
          originalFileName: `${paperId}.pdf`,
          storedPath: dummyPdfPath,
          relativePath: `${paperId}.pdf`,
          fileName: `${paperId}.pdf`,
          fileSize: 14,
          contentHash: crypto.createHash('sha256').update('%PDF-1.4 dummy').digest('hex'),
          missing: false,
          addedAt: nowMs,
        }],
        primaryAttachmentId: 'att_p2_1',
        sourceRevision: 1,
        sourcePaused: false,
        sourceStatus: 'single',
        isFavorite: false,
        sortOrder: 0,
        importedAt: nowMs,
        updatedAt: nowMs,
      },
      { ragEnabled: true },
    );

    // Seed MinerU cache for sourceRevision = 1 so Step 1 prepares extractable chunks cleanly.
    const cachePaths = buildMineruCachePaths(mineruCacheDir, {
      workspaceId: `native-library:${paperId}`,
      itemKey: paperId,
      title: paperTitle,
      sourceRevision: 1,
    });
    fs.mkdirSync(cachePaths.directory, { recursive: true });
    fs.writeFileSync(
      cachePaths.contentJsonPath,
      JSON.stringify([
        [
          {
            type: 'title',
            content: { title_content: [{ type: 'text', content: '1 Introduction' }], level: 1 },
          },
          {
            type: 'paragraph',
            content: {
              text: 'Aeroacoustic rotor wake turbulence analysis for tiltrotor eVTOL hover flight with detailed equations and measurements.',
            },
          },
        ],
      ]),
      'utf8',
    );
    fs.writeFileSync(
      cachePaths.markdownPath,
      '# 1 Introduction\n\nAeroacoustic rotor wake turbulence analysis for tiltrotor eVTOL hover flight.\n',
      'utf8',
    );

    // Configure embedding settings so Phase 2 runs.
    const settingsStore = createAppSettingsStore({ appPaths });
    settingsStore.patch({
      localRagEnabled: true,
      ragSourceMode: 'mineru-markdown',
      embeddingBaseUrl: 'https://embed.example.invalid/v1',
      embeddingModel: 'text-embedding-test',
    });
    settingsStore.patchSecrets({ embeddingApiKey: 'sk-embed-test' });

    // Case A: Abort during Phase 2 -> must NOT write status='failed'.
    const abortController = new AbortController();
    const abortBatch = await indexPapersBatch({
      appPaths,
      libraryStore: libStore,
      paperIds: [paperId],
      indexMode: 'auto',
      force: true,
      signal: abortController.signal,
      embedBatchFn: async () => {
        abortController.abort();
        const err = new Error('Embedding cancelled by user');
        err.name = 'AbortError';
        throw err;
      },
    });
    assert.equal(abortBatch.results[0]?.status, 'cancelled');

    const ragCheckAbort = createRagStore(appPaths, { readOnly: true, deferVectorBackfill: true, deferFtsRebuild: true });
    const statusAfterAbort = ragCheckAbort.getDocumentIndexStatus({
      documentKey: paperId,
      sourceType: 'mineru-markdown',
    });
    ragCheckAbort.close();
    assert.ok(statusAfterAbort, 'Phase 1 lexical row must exist');
    assert.equal(statusAfterAbort.status, 'pending', 'Abort must NOT mark rag_indexes as failed');
    assert.equal(statusAfterAbort.lastError, null, 'Abort must NOT record lastError');

    // Case B: Non-abort Phase 2 embedding failure -> MUST call ragStore.reportFailure and record status='failed' + last_error.
    const failBatch = await indexPapersBatch({
      appPaths,
      libraryStore: libStore,
      paperIds: [paperId],
      indexMode: 'auto',
      force: true,
      embedBatchFn: async () => {
        throw new Error('HTTP 502 Bad Gateway from embedding provider');
      },
    });
    assert.equal(failBatch.results[0]?.status, 'failed');

    const ragCheckFail = createRagStore(appPaths, { readOnly: true, deferVectorBackfill: true, deferFtsRebuild: true });
    const statusAfterFail = ragCheckFail.getDocumentIndexStatus({
      documentKey: paperId,
      sourceType: 'mineru-markdown',
    });
    ragCheckFail.close();

    assert.ok(statusAfterFail, 'rag_indexes row must exist after Phase 2 failure');
    assert.equal(statusAfterFail.status, 'failed', 'Phase 2 non-abort error must record status=failed');
    assert.match(String(statusAfterFail.lastError || ''), /502|Bad Gateway/i);
    assert.ok(statusAfterFail.lexicalReadyAt !== null, 'Phase 1 lexicalReadyAt must be preserved on Phase 2 failure');
  } finally {
    libStore.close();
    iso.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 4. A-P2-4: Zero writeClass drift between CANONICAL_TOOL_MAPPINGS & domain descriptors
// ---------------------------------------------------------------------------

test('A-P2-4: CANONICAL_TOOL_MAPPINGS has zero writeClass drift vs domain operation/tool descriptors and manage_annotations is C', () => {
  assert.equal(CANONICAL_TOOL_MAPPINGS.manage_annotations?.writeClass, 'C');

  const catalog = buildUnifiedCatalog();
  const descriptorByName = new Map<string, any>(
    (Array.isArray(mcpTools.TOOL_DESCRIPTORS) ? mcpTools.TOOL_DESCRIPTORS : []).map((d: any) => [d.name, d]),
  );

  // Collect all *_OPERATION_DEFINITIONS exported from domain modules as well.
  const domainsDir = path.resolve(process.cwd(), 'electron', 'mcp', 'domains');
  const domainOpByMcpName = new Map<string, any>();
  for (const file of fs.readdirSync(domainsDir)) {
    if (!file.endsWith('.cjs')) continue;
    const mod = require(path.join(domainsDir, file));
    for (const [exportName, exportVal] of Object.entries(mod)) {
      if (!exportName.endsWith('_OPERATION_DEFINITIONS') || !Array.isArray(exportVal)) continue;
      for (const opDef of exportVal) {
        if (opDef?.mcpMeta?.name) {
          domainOpByMcpName.set(opDef.mcpMeta.name, opDef);
        }
      }
    }
  }

  const drifts: Array<Record<string, unknown>> = [];
  for (const [toolName, canonical] of Object.entries(CANONICAL_TOOL_MAPPINGS as Record<string, any>)) {
    const desc = descriptorByName.get(toolName);
    const domainOp = domainOpByMcpName.get(toolName);
    const catalogOp = catalog.getByMcpName(toolName);

    if (desc?.writeClass && canonical.writeClass && desc.writeClass !== canonical.writeClass) {
      drifts.push({ toolName, source: 'TOOL_DESCRIPTORS', canonical: canonical.writeClass, actual: desc.writeClass });
    }
    if (domainOp?.writeClass && canonical.writeClass && domainOp.writeClass !== canonical.writeClass) {
      drifts.push({ toolName, source: 'OPERATION_DEFINITIONS', canonical: canonical.writeClass, actual: domainOp.writeClass });
    }
    if (catalogOp?.writeClass && canonical.writeClass && catalogOp.writeClass !== canonical.writeClass) {
      drifts.push({ toolName, source: 'UnifiedCatalog', canonical: canonical.writeClass, actual: catalogOp.writeClass });
    }
  }

  assert.deepEqual(drifts, [], `Detected writeClass drift: ${JSON.stringify(drifts)}`);
});

// ---------------------------------------------------------------------------
// 5. A-P2-1: MCP/CLI bundle options enable syntax + whitespace minification with keepNames
// ---------------------------------------------------------------------------

test('A-P2-1: bundleMcpConfig enables minifySyntax + minifyWhitespace + keepNames without identifier mangling', () => {
  for (const [label, opts] of [
    ['MCP_BUNDLE_OPTIONS', MCP_BUNDLE_OPTIONS],
    ['MCP_WORKER_BUNDLE_OPTIONS', MCP_WORKER_BUNDLE_OPTIONS],
    ['MCP_CLI_BUNDLE_OPTIONS', MCP_CLI_BUNDLE_OPTIONS],
  ] as const) {
    assert.equal(opts.minifySyntax, true, `${label} must enable minifySyntax`);
    assert.equal(opts.minifyWhitespace, true, `${label} must enable minifyWhitespace`);
    assert.equal(opts.keepNames, true, `${label} must enable keepNames`);
    assert.notEqual(opts.minifyIdentifiers, true, `${label} must NOT mangle identifiers`);
    assert.notEqual(opts.minify, true, `${label} must NOT enable full minify (which mangles identifiers)`);
  }
});

// ---------------------------------------------------------------------------
// 6. A-P2-6: storageGovernanceCommands removes 50,000-paper truncation cap
// ---------------------------------------------------------------------------

test('A-P2-6: loadActivePapersForGovernance queries >50,000 active papers without silent truncation', async () => {
  const totalPapers = 50_005;
  const ragStatusRows = Array.from({ length: totalPapers }, (_, idx) => ({
    id: `paper_${idx + 1}`,
    ragEnabled: idx !== totalPapers - 1, // last paper beyond 50k is paused
  }));

  const observedBatchSizes: number[] = [];
  const mockStore = {
    listRagStatusSnapshot() {
      return ragStatusRows;
    },
    listPaperProcessingStatusSnapshot(opts: { paperIds?: string[]; limit?: number }) {
      const requested = Array.isArray(opts?.paperIds) ? opts.paperIds : [];
      observedBatchSizes.push(requested.length);
      assert.ok(requested.length <= 50_000, 'each batch must stay within SQLite snapshot batch bounds');
      return requested.map((id) => ({
        id,
        title: `Title ${id}`,
        ragEnabled: id !== `paper_${totalPapers}`,
      }));
    },
  };

  const loaded = loadActivePapersForGovernance(mockStore);
  assert.equal(loaded.activePaperIds.length, totalPapers);
  assert.equal(loaded.activePapers.length, totalPapers);
  assert.ok(observedBatchSizes.length >= 6, `expected batched snapshot queries, got ${observedBatchSizes.length}`);
  assert.equal(loaded.activePaperIds.includes('paper_50005'), true, 'paper #50,005 must never be truncated');
  assert.deepEqual(loaded.pausedPaperIds, ['paper_50005']);

  // Verify storage_reclaim passes all 50,005 active IDs to pruneOrphanRagIndexes so paper #50,005 is never pruned as orphan.
  const iso = createIsolatedPaths('gov-50k');
  try {
    let prunedActiveIdsLength = 0;
    const govCmds = createStorageGovernanceCommands({
      appPaths: iso.appPaths,
      store: mockStore,
      ragStore: {
        available: true,
        pruneOrphanRagIndexes: ({ activePaperIds }: { activePaperIds: string[] }) => {
          prunedActiveIdsLength = activePaperIds.length;
          return { prunedIndexCount: 0, estimatedReclaimableBytes: 0, freedBytes: 0 };
        },
      },
      pathPolicy: { isReadAllowed: () => true, isWriteAllowed: () => true, isApprovedPath: () => true },
    });
    await govCmds.storage_reclaim({ dryRun: true, actions: { orphanRag: true } });
    assert.equal(prunedActiveIdsLength, totalPapers);
  } finally {
    iso.cleanup();
  }

  // Fallback path (store without listRagStatusSnapshot) must NOT pass hardcoded limit: 50000.
  let seenFallbackOpts: Record<string, unknown> | null = null;
  loadActivePapersForGovernance({
    listPaperProcessingStatusSnapshot(opts: Record<string, unknown>) {
      seenFallbackOpts = opts;
      return [{ id: 'paper_1', title: 'One', ragEnabled: true }];
    },
  });
  assert.equal(seenFallbackOpts?.limit, undefined, 'fallback call must not hardcode limit: 50000');
});

// ---------------------------------------------------------------------------
// 7. A-P2-7: setupShim writeShimAtomically retries Windows EBUSY/EPERM/EACCES
// ---------------------------------------------------------------------------

test('A-P2-7: writeShimAtomically retries transient Windows EBUSY/EPERM/EACCES with [40, 100, 250, 500]ms backoff and cleans up on failure', () => {
  assert.deepEqual([...WINDOWS_RENAME_RETRY_DELAYS_MS], [40, 100, 250, 500]);

  const iso = createIsolatedPaths('setup-shim-retry');
  const { root } = iso;
  try {
    const targetPath = path.join(root, 'pq.cmd');

    // 1. Fails 4 times (EBUSY -> EPERM -> EACCES -> EBUSY), succeeds on 5th attempt with exact delays.
    const retryCodes = ['EBUSY', 'EPERM', 'EACCES', 'EBUSY'];
    const sleeps: number[] = [];
    let renameAttempts = 0;
    writeShimAtomically(targetPath, '@echo off\r\necho ok\r\n', 0o644, {
      platform: 'win32',
      sleepSync: (ms: number) => { sleeps.push(ms); },
      renameSync: (src: fs.PathLike, dest: fs.PathLike) => {
        const idx = renameAttempts;
        renameAttempts += 1;
        if (idx < retryCodes.length) {
          const err = Object.assign(new Error(`transient ${retryCodes[idx]}`), { code: retryCodes[idx] });
          throw err;
        }
        fs.renameSync(src, dest);
      },
    });

    assert.equal(renameAttempts, 5);
    assert.deepEqual(sleeps, [40, 100, 250, 500]);
    assert.equal(fs.readFileSync(targetPath, 'utf8'), '@echo off\r\necho ok\r\n');

    // 2. Exhausted EBUSY throws and removes the temp file cleanly.
    const failTarget = path.join(root, 'pq-fail.cmd');
    const exhaustedSleeps: number[] = [];
    assert.throws(
      () => writeShimAtomically(failTarget, 'content', 0o644, {
        platform: 'win32',
        sleepSync: (ms: number) => { exhaustedSleeps.push(ms); },
        renameSync: () => {
          throw Object.assign(new Error('permanently busy'), { code: 'EBUSY' });
        },
      }),
      (err: any) => err?.code === 'EBUSY',
    );
    assert.deepEqual(exhaustedSleeps, [40, 100, 250, 500]);
    const leftoverTemps = fs.readdirSync(root).filter((name) => name.includes('.tmp-'));
    assert.deepEqual(leftoverTemps, [], 'temp file must be removed when rename retries are exhausted');

    // 3. Non-retryable error (ENOENT) fails immediately without sleeping.
    const noRetrySleeps: number[] = [];
    assert.throws(
      () => writeShimAtomically(path.join(root, 'pq-enoent.cmd'), 'content', 0o644, {
        platform: 'win32',
        sleepSync: (ms: number) => { noRetrySleeps.push(ms); },
        renameSync: () => {
          throw Object.assign(new Error('no such file'), { code: 'ENOENT' });
        },
      }),
      (err: any) => err?.code === 'ENOENT',
    );
    assert.deepEqual(noRetrySleeps, []);
  } finally {
    iso.cleanup();
  }
});
