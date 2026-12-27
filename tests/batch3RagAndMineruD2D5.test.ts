import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import AdmZip from 'adm-zip';
import { build, stop as stopEsbuild } from 'esbuild';
import { PDFDocument } from 'pdf-lib';

test.after(stopEsbuild);

const require = createRequire(import.meta.url);
const { createRagStore } = require('../electron/backend/ragStore.cjs');
const { createRagWorkerStore } = require('../electron/backend/ragWorkerHost.cjs');
const { createUnavailableRagStore } = require('../electron/backend.cjs');
const {
  appendScopeFilter,
  searchExactSignalChunks,
  searchFtsChunks,
  searchLikeChunks,
  searchVectorChunks,
} = require('../electron/shared/ragSearch.cjs');
const { createPathPolicy } = require('../electron/backend/pathPolicy.cjs');
const {
  MAX_REPAIR_SIGNATURE_CACHE_ENTRIES,
  createMineruCacheCommands,
  finishMineruCacheReparse,
  prepareMineruCacheForReparse,
  readContentListSignature,
  repairMineruCacheImages,
  withTransientFsRetry,
} = require('../electron/backend/mineruCacheCommands.cjs');
const {
  buildSplitWorkDir,
  createMineruCommands,
  resolveExtractDir,
} = require('../electron/backend/mineruCommands.cjs');

// Compile localRag.ts once so we can exercise ensurePreparedSourceIndexed directly against a mock bridge.
const localRagBundle = await build({
  stdin: {
    contents: `export { ensurePreparedSourceIndexed } from './src/services/localRag';
      export { buildRagEmbeddingModelKey } from './src/services/rag';`,
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
  logLevel: 'silent',
});
const localRagCompiled = { exports: {} as any };
new Function('require', 'module', 'exports', localRagBundle.outputFiles[0].text)(
  require,
  localRagCompiled,
  localRagCompiled.exports,
);
const { ensurePreparedSourceIndexed, buildRagEmbeddingModelKey } = localRagCompiled.exports;

function installMockElectronBridge(handlers: Record<string, (args: any) => any>) {
  const prevWindow = (globalThis as any).window;
  const calls: Array<{ command: string; args: any }> = [];
  const dispatchedEvents: Array<{ type: string; detail: any }> = [];
  (globalThis as any).window = {
    paperquay: {
      invoke: async (command: string, args: any) => {
        calls.push({ command, args });
        const handler = handlers[command];
        if (!handler) throw new Error(`Unexpected IPC command: ${command}`);
        return await handler(args);
      },
    },
    dispatchEvent(event: any) {
      dispatchedEvents.push({ type: event?.type, detail: event?.detail });
      return true;
    },
  };
  return {
    calls,
    dispatchedEvents,
    restore() {
      if (prevWindow === undefined) {
        delete (globalThis as any).window;
      } else {
        (globalThis as any).window = prevWindow;
      }
    },
  };
}

function createAppPaths(dataDir: string) {
  return {
    dataDir,
    configPath: path.join(dataDir, '.settings', 'paperquay.config.json'),
    mineruCacheDir: path.join(dataDir, '.mineru-cache'),
    parseEditsDir: path.join(dataDir, 'parse-edits'),
    remotePdfDownloadDir: path.join(dataDir, '.downloads', 'pdfs'),
    libraryPath: path.join(dataDir, 'paperquay-library.json'),
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
    notesDatabasePath: path.join(dataDir, 'paperquay-notes.sqlite'),
    ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite'),
    screenshotDir: path.join(dataDir, '.screenshots'),
  };
}

function createZipBuffer(files: Record<string, string | Buffer>): Buffer {
  const zip = new AdmZip();
  for (const [name, content] of Object.entries(files)) {
    zip.addFile(name, Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8'));
  }
  return zip.toBuffer();
}

async function createSamplePdf(filePath: string, pageCount: number) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pageCount; i += 1) {
    doc.addPage([200, 200]);
  }
  await fsp.writeFile(filePath, await doc.save());
}

// ---------------------------------------------------------------------------
// 1. D2: localRag AbortError does not write failed/cooldown & aborts in-flight embed
// ---------------------------------------------------------------------------

test('D2: ensurePreparedSourceIndexed rethrows AbortError without writing failed status or 60s cooldown', async () => {
  const embedding = {
    baseUrl: 'https://example.test/v1',
    apiKey: 'secret',
    model: 'embed-abort-test',
    dimensions: 3,
    timeoutSeconds: 30,
  };
  const controller = new AbortController();
  let embedCalls = 0;
  let resolveSlowEmbed: ((value: any) => void) | null = null;

  const bridge = installMockElectronBridge({
    rag_get_document_index_status: () => null,
    rag_list_indexed_chunk_ids: () => [],
    rag_index_document_lexical: ({ request }) => ({
      status: 'pending',
      lexicalReadyAt: Date.now(),
      totalChunkCount: request.chunks.length,
      indexedChunkCount: 0,
      reusedChunkIds: [],
      pendingChunkIds: request.chunks.map((chunk: any) => chunk.chunkId),
    }),
    rag_embed_chunks: (args) => {
      embedCalls += 1;
      if (embedCalls === 1) {
        // Never resolves on its own until after abort — ensures ensurePreparedSourceIndexed races signal!
        return new Promise((resolve) => {
          resolveSlowEmbed = resolve;
          setTimeout(() => controller.abort(), 15);
        });
      }
      return args.request.chunks.map((chunk: any) => ({ ...chunk, embedding: [0.2, 0.4, 0.6] }));
    },
    ai_cancel_embedding: () => ({ cancelled: true }),
    rag_attach_chunk_vectors: ({ request }) => ({
      status: 'pending',
      lexicalReadyAt: Date.now(),
      totalChunkCount: request.totalChunkCount ?? request.chunks.length,
      indexedChunkCount: request.chunks.length,
      attachedChunkIds: request.chunks.map((chunk: any) => chunk.chunkId),
      missingChunkIds: [],
    }),
    rag_finalize_document_index: () => ({ status: 'ready' }),
    rag_report_document_index_failure: () => {
      throw new Error('rag_report_document_index_failure must NOT be called on AbortError');
    },
  });

  try {
    const chunks = [
      { chunkId: 'c1', chunkIndex: 0, pageIndex: 0, blockId: 'b1', text: 'First chunk' },
      { chunkId: 'c2', chunkIndex: 1, pageIndex: 0, blockId: 'b2', text: 'Second chunk' },
    ];

    await assert.rejects(
      ensurePreparedSourceIndexed({
        documentKey: 'paper-abort-1',
        title: 'Abort Paper',
        sourceType: 'mineru-markdown',
        sourceSignature: 'sig-abort-1',
        chunks,
        embedding,
        batchSize: 1,
        concurrency: 1,
        signal: controller.signal,
      }),
      (err: any) => err?.name === 'AbortError',
    );

    // Resolve the orphaned mock embed promise so Node doesn't keep open handles; it must have zero side effects.
    resolveSlowEmbed?.([{ ...chunks[0], embedding: [0.1, 0.2, 0.3] }]);
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(embedCalls, 1, 'batch 2 must never be dispatched after abort');
    assert.equal(
      bridge.calls.some((call) => call.command === 'rag_report_document_index_failure'),
      false,
      'abort must not persist failed status or cooldown to SQLite',
    );
    assert.equal(
      bridge.calls.some((call) => call.command === 'rag_attach_chunk_vectors'),
      false,
      'abort during embed must not attach vectors',
    );
    assert.equal(
      bridge.calls.some((call) => call.command === 'rag_finalize_document_index'),
      false,
      'abort during embed must not finalize index',
    );
    assert.equal(
      bridge.dispatchedEvents.some((ev) => ev.detail?.status === 'failed'),
      false,
      'abort must not emit failed index status event',
    );

    // Immediate retry WITHOUT force:true must NOT be skipped by the 60s failure cooldown cache!
    const retryResult = await ensurePreparedSourceIndexed({
      documentKey: 'paper-abort-1',
      title: 'Abort Paper',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-abort-1',
      chunks,
      embedding,
      batchSize: 2,
    });
    assert.equal(retryResult.outcome, 'ready', 'immediate retry without force must succeed with no cooldown');
  } finally {
    bridge.restore();
  }
});

// ---------------------------------------------------------------------------
// 2. D2: ragWorker serializes concurrent replaceWithSnapshot + retrievals
// ---------------------------------------------------------------------------

test('D2: real ragWorker serializes concurrent replaceWithSnapshot and retrieval without database-not-open crashes', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-d2-worker-serial-'));
  const liveDbPath = path.join(dir, 'live-rag.sqlite');
  const snapshotSourcePath = path.join(dir, 'snapshot-source.sqlite');
  const snapshotFilePath = path.join(dir, 'snapshot.sqlite');
  const modelKey = buildRagEmbeddingModelKey({
    baseUrl: 'https://example.test/v1',
    apiKey: 'k',
    model: 'embed-serial',
    dimensions: 4,
  });

  // Prepare snapshot DB with restored-paper
  const snapStore = createRagStore({ ragDatabasePath: snapshotSourcePath }, { deferVectorBackfill: true });
  snapStore.indexDocument({
    documentKey: 'restored-paper',
    title: 'Restored Snapshot Paper',
    sourceType: 'mineru-markdown',
    sourceSignature: 'sig-snap',
    embeddingModelKey: modelKey,
    totalChunkCount: 1,
    chunks: [{
      chunkId: 'snap:0',
      chunkIndex: 0,
      pageIndex: 0,
      blockId: 'page-1-block-1',
      text: 'Restored aerodynamic tiltrotor hover stability theorem',
      embedding: [1, 0, 0, 0],
    }],
  });
  snapStore.finalizeDocumentIndex({
    documentKey: 'restored-paper',
    title: 'Restored Snapshot Paper',
    sourceType: 'mineru-markdown',
    sourceSignature: 'sig-snap',
    embeddingModelKey: modelKey,
    totalChunkCount: 1,
    expectedChunkIds: ['snap:0'],
  });
  snapStore.snapshotTo(snapshotFilePath);
  snapStore.close();

  const workerStore = createRagWorkerStore(
    { dataDir: dir, ragDatabasePath: liveDbPath },
    { deferVectorBackfill: true },
  );

  try {
    await workerStore.indexDocument({
      documentKey: 'initial-paper',
      title: 'Initial Paper',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-init',
      embeddingModelKey: modelKey,
      totalChunkCount: 1,
      chunks: [{
        chunkId: 'init:0',
        chunkIndex: 0,
        pageIndex: 0,
        blockId: 'page-1-block-1',
        text: 'Initial acoustics analysis',
        embedding: [0, 1, 0, 0],
      }],
    });
    await workerStore.finalizeDocumentIndex({
      documentKey: 'initial-paper',
      title: 'Initial Paper',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-init',
      embeddingModelKey: modelKey,
      totalChunkCount: 1,
      expectedChunkIds: ['init:0'],
    });

    // Fire replaceWithSnapshot concurrently with multiple retrieval/read/status calls.
    // Without FIFO serialization in ragWorker.cjs, concurrent reads hit the closed DB handle and throw.
    const concurrentCalls = [
      workerStore.replaceWithSnapshot(snapshotFilePath),
      workerStore.listIndexStatuses(),
      workerStore.retrieveDocumentChunks({
        queryEmbedding: [1, 0, 0, 0],
        queryText: 'tiltrotor hover stability',
        embeddingModelKey: modelKey,
        topK: 4,
      }),
      workerStore.retrieveKeywordChunks({
        queryText: 'tiltrotor',
        topK: 4,
      }),
      workerStore.readDocumentPages({
        documentKey: 'restored-paper',
        pageStart: 1,
        pageEnd: 1,
      }),
      workerStore.storageStats(),
      workerStore.listIndexStatuses(),
    ];

    const settled = await Promise.all(concurrentCalls);
    const statusesAfter = settled[1] as Array<{ documentKey: string }>;
    const retrievedAfter = settled[2] as Array<{ documentKey: string }>;
    const pagesAfter = settled[4] as { slices: Array<{ documentKey: string }> };

    assert.equal(statusesAfter.some((row) => row.documentKey === 'restored-paper'), true);
    assert.equal(retrievedAfter.some((row) => row.documentKey === 'restored-paper'), true);
    assert.equal(pagesAfter.slices.length, 1);
    assert.equal(pagesAfter.slices[0].documentKey, 'restored-paper');
  } finally {
    await workerStore.close({ timeoutMs: 2000 });
    await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }).catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// 3. D2: appendScopeFilter exclusion inversion & retrieval.cjs native-library alias coverage
// ---------------------------------------------------------------------------

test('D2: appendScopeFilter short-circuits excluded scopedKey with 1 = 0 and never leaks notes', () => {
  // Excluded with explicit sourceType (previously skipped exclusion entirely!)
  const condWithSource: string[] = [];
  const paramsWithSource: unknown[] = [];
  appendScopeFilter(condWithSource, paramsWithSource, {
    documentKey: 'paper-1',
    sourceType: 'mineru-markdown',
    excludedDocumentKeys: new Set(['paper-1']),
    excludeNotes: true,
  });
  assert.deepEqual(condWithSource, ['1 = 0']);
  assert.deepEqual(paramsWithSource, []);

  // Excluded via bare alias while scopedKey has native-library: prefix, excludeNotes = true
  // (previously appended c.source_type = 'note' instead of excluding!)
  const condExcludedDefault: string[] = [];
  const paramsExcludedDefault: unknown[] = [];
  appendScopeFilter(condExcludedDefault, paramsExcludedDefault, {
    documentKey: 'native-library:paper-1',
    sourceType: null,
    excludedDocumentKeys: ['paper-1'],
    excludeNotes: true,
  });
  assert.deepEqual(condExcludedDefault, ['1 = 0']);
  assert.equal(condExcludedDefault.some((c) => c.includes("= 'note'")), false);

  // Excluded via prefixed alias while scopedKey is bare, excludeNotes = false
  const condExcludedNoNoteFilter: string[] = [];
  const paramsExcludedNoNoteFilter: unknown[] = [];
  appendScopeFilter(condExcludedNoNoteFilter, paramsExcludedNoNoteFilter, {
    documentKey: 'paper-1',
    sourceType: null,
    excludedDocumentKeys: ['native-library:paper-1'],
    excludeNotes: false,
  });
  assert.deepEqual(condExcludedNoNoteFilter, ['1 = 0']);

  // Explicit sourceType='note' remains allowed even if documentKey happens to appear in excluded set
  const condNoteSource: string[] = [];
  const paramsNoteSource: unknown[] = [];
  appendScopeFilter(condNoteSource, paramsNoteSource, {
    documentKey: 'note:n1',
    sourceType: 'note',
    excludedDocumentKeys: ['note:n1'],
    excludeNotes: true,
  });
  assert.equal(condNoteSource.includes('1 = 0'), false);
  assert.ok(condNoteSource.includes('c.source_type = ?'));
});

test('D2: ragSearch queries return 0 rows (and 0 leaked notes) for excluded scopedKey and retrieval.cjs expands native-library aliases in indexCoverage', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-d2-scope-'));
  const dbPath = path.join(dir, 'rag.sqlite');
  const modelKey = buildRagEmbeddingModelKey({
    baseUrl: 'https://example.test/v1',
    apiKey: 'k',
    model: 'embed-scope',
    dimensions: 4,
  });

  const store = createRagStore({ ragDatabasePath: dbPath }, { deferVectorBackfill: true });
  try {
    // Index paper-a under native-library: prefix and paper-b under bare key
    store.indexDocument({
      documentKey: 'native-library:paper-a',
      title: 'Paper A',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-a',
      embeddingModelKey: modelKey,
      totalChunkCount: 1,
      chunks: [{
        chunkId: 'a:0',
        chunkIndex: 0,
        pageIndex: 0,
        text: 'Unique rotorcraft blade vortex formula (12) analysis',
        embedding: [1, 0, 0, 0],
      }],
    });
    store.finalizeDocumentIndex({
      documentKey: 'native-library:paper-a',
      title: 'Paper A',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-a',
      embeddingModelKey: modelKey,
      totalChunkCount: 1,
      expectedChunkIds: ['a:0'],
    });
    // Also insert a note chunk under the same documentKey to verify excludeNotes=true NEVER leaks it!
    store.indexDocument({
      documentKey: 'native-library:paper-a',
      title: 'Note sharing key',
      sourceType: 'note',
      sourceSignature: 'sig-a-note',
      embeddingModelKey: modelKey,
      totalChunkCount: 1,
      chunks: [{
        chunkId: 'a-note:0',
        chunkIndex: 0,
        pageIndex: null,
        text: 'Unique rotorcraft blade vortex formula (12) private note',
        embedding: [1, 0, 0, 0],
      }],
    });
    store.indexDocument({
      documentKey: 'paper-b',
      title: 'Paper B',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-b',
      embeddingModelKey: modelKey,
      totalChunkCount: 1,
      chunks: [{
        chunkId: 'b:0',
        chunkIndex: 0,
        pageIndex: 0,
        text: 'Unique rotorcraft blade vortex acoustic measurement',
        embedding: [0.9, 0.1, 0, 0],
      }],
    });
    store.finalizeDocumentIndex({
      documentKey: 'paper-b',
      title: 'Paper B',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-b',
      embeddingModelKey: modelKey,
      totalChunkCount: 1,
      expectedChunkIds: ['b:0'],
    });

    // Open direct handle to test shared ragSearch primitives against the real SQLite schema
    const { openDatabase } = require('../electron/backend/rag/schema.cjs');
    const rawDb = openDatabase(dbPath, { deferVectorBackfill: true });
    try {
      const ftsExcludedNoSource = searchFtsChunks(rawDb, {
        matchQuery: '"rotorcraft"',
        documentKey: 'native-library:paper-a',
        excludedDocumentKeys: ['paper-a'],
        excludeNotes: true,
        limit: 10,
      });
      assert.deepEqual(ftsExcludedNoSource.rows, [], 'excluded scopedKey must return 0 FTS rows and leak 0 notes');

      const ftsExcludedWithSource = searchFtsChunks(rawDb, {
        matchQuery: '"rotorcraft"',
        documentKey: 'native-library:paper-a',
        sourceType: 'mineru-markdown',
        excludedDocumentKeys: ['paper-a'],
        excludeNotes: true,
        limit: 10,
      });
      assert.deepEqual(ftsExcludedWithSource.rows, [], 'excluded scopedKey + explicit sourceType must return 0 FTS rows');

      const likeExcluded = searchLikeChunks(rawDb, {
        query: 'rotorcraft',
        documentKey: 'native-library:paper-a',
        excludedDocumentKeys: ['paper-a'],
        excludeNotes: true,
        limit: 10,
      });
      assert.deepEqual(likeExcluded, [], 'excluded scopedKey must return 0 LIKE rows');

      const exactExcluded = searchExactSignalChunks(rawDb, {
        queryText: 'formula (12)',
        documentKey: 'native-library:paper-a',
        excludedDocumentKeys: ['paper-a'],
        excludeNotes: true,
        limit: 10,
      });
      assert.deepEqual(exactExcluded, [], 'excluded scopedKey must return 0 exact-signal rows');

      const vecExcluded = searchVectorChunks(rawDb, {
        queryVector: [1, 0, 0, 0],
        dimension: 4,
        documentKey: 'native-library:paper-a',
        excludedDocumentKeys: ['paper-a'],
        limit: 10,
      });
      assert.deepEqual(vecExcluded, [], 'excluded scopedKey must return 0 vector rows');
    } finally {
      rawDb.close();
    }

    // retrieval.cjs indexCoverage must exclude native-library:paper-a when bare 'paper-a' is excluded
    const diagBareExcluded = store.retrieveDocumentChunks({
      documentKeys: ['native-library:paper-a', 'paper-b'],
      excludedDocumentKeys: ['paper-a'],
      queryEmbedding: [1, 0, 0, 0],
      queryText: 'rotorcraft blade vortex',
      embeddingModelKey: modelKey,
      topK: 6,
      includeDiagnostics: true,
      includeIndexCoverage: true,
    });
    assert.deepEqual(diagBareExcluded.indexCoverage, {
      total: 2,
      excluded: 1,
      ready: 1,
      unavailable: 0,
    });
    assert.deepEqual(
      diagBareExcluded.results.map((r: any) => r.documentKey),
      ['paper-b'],
    );

    // And excluding prefixed 'native-library:paper-b' must exclude bare 'paper-b'
    const diagPrefixedExcluded = store.retrieveDocumentChunks({
      documentKeys: ['paper-b'],
      excludedDocumentKeys: ['native-library:paper-b'],
      queryEmbedding: [1, 0, 0, 0],
      queryText: 'rotorcraft',
      embeddingModelKey: modelKey,
      topK: 6,
      includeDiagnostics: true,
      includeIndexCoverage: true,
    });
    assert.deepEqual(diagPrefixedExcluded.indexCoverage, {
      total: 1,
      excluded: 1,
      ready: 0,
      unavailable: 0,
    });
    assert.deepEqual(diagPrefixedExcluded.results, []);
  } finally {
    store.close();
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// 4. D2: createUnavailableRagStore() matches createRagStore() method keys 100%
// ---------------------------------------------------------------------------

test('D2: createUnavailableRagStore method keys match createRagStore 100% and return safe unavailable results', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-d2-unavailable-'));
  const realStore = createRagStore({ ragDatabasePath: path.join(dir, 'rag.sqlite') }, { deferVectorBackfill: true });
  const unavailableStore = createUnavailableRagStore(new Error('sqlite-vec missing'));

  try {
    const realKeys = Object.keys(realStore)
      .filter((key) => typeof realStore[key] === 'function')
      .sort();
    const unavailableKeys = Object.keys(unavailableStore)
      .filter((key) => typeof unavailableStore[key] === 'function')
      .sort();

    assert.deepEqual(
      unavailableKeys,
      realKeys,
      'createUnavailableRagStore() must export the exact same method set as createRagStore()',
    );
    assert.equal(unavailableStore.available, false);
    assert.equal(unavailableStore.initializationError, 'sqlite-vec missing');

    // Safe read/degradation stubs
    assert.deepEqual(unavailableStore.retrieveKeywordChunks({ queryText: 'foo' }), []);
    assert.deepEqual(
      unavailableStore.retrieveKeywordChunks({ queryText: 'foo', includeDiagnostics: true }),
      { results: [], ftsStatus: 'unavailable', ftsHitCount: 0 },
    );
    const pages = unavailableStore.readDocumentPages({ documentKey: 'p1', pageStart: 2, pageEnd: 3 });
    assert.equal(pages.documentKey, 'p1');
    assert.equal(pages.pageStart, 2);
    assert.equal(pages.pageEnd, 3);
    assert.deepEqual(pages.slices, []);
    assert.deepEqual(unavailableStore.retrieveNoteVectors({}), []);
    assert.deepEqual(unavailableStore.listDocumentSimilarities({}), []);
    assert.equal(unavailableStore.isFtsAvailable(), false);
    assert.deepEqual(unavailableStore.clearAgentHistory(), { runs: 0, events: 0 });
    assert.deepEqual(unavailableStore.stepVectorBackfill(), { done: true, processed: 0 });
    assert.deepEqual(unavailableStore.vectorBackfillStatus(), { done: false, cursor: '' });

    // Write / stateful stubs throw clear unavailable error
    assert.throws(() => unavailableStore.indexDocument({}), /Local RAG storage is unavailable/);
    assert.throws(() => unavailableStore.finalizeDocumentIndex({}), /Local RAG storage is unavailable/);
    assert.throws(() => unavailableStore.listIndexedChunkIds({}), /Local RAG storage is unavailable/);
    assert.throws(() => unavailableStore.removeNoteIndex({}), /Local RAG storage is unavailable/);
  } finally {
    realStore.close();
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// 5. A6 & D5: mineruCacheCommands guard hardening, reparse rollback, retry & LRU+images signature
// ---------------------------------------------------------------------------

test('A6: mineruCacheCommands rejects non-MinerU write-approved dirs (e.g. Notes Vault), dataDir root, .settings, and junction escapes', async () => {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-a6-cache-data-'));
  const notesVaultDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-a6-notes-vault-'));
  const customMineruRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-a6-custom-mineru-'));
  const outsideTarget = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-a6-outside-'));
  const appPaths = createAppPaths(dataDir);
  await fsp.mkdir(appPaths.mineruCacheDir, { recursive: true });
  await fsp.mkdir(path.join(dataDir, '.settings'), { recursive: true });
  await fsp.writeFile(path.join(notesVaultDir, 'content_list_v2.json'), '[]');
  await fsp.writeFile(path.join(customMineruRoot, 'doc-1.json'), '[]');

  const policy = createPathPolicy({
    appPaths,
    store: { loadSettings: () => ({}), load: () => ({ settings: {}, papers: [] }) },
    approvedReadPaths: new Set(),
    approvedWritePaths: new Set(),
  });
  // Approve Notes Vault and custom MinerU root for write; ONLY customMineruRoot is configured as mineruCacheDir.
  policy.approveWritePath(notesVaultDir);
  policy.approveWritePath(customMineruRoot);
  policy.approveWritePath(dataDir);

  const commands = createMineruCacheCommands({
    appPaths,
    pathPolicy: policy,
    appSettings: { getPublic: () => ({ settings: { mineruCacheDir: customMineruRoot } }) },
    store: { loadSettings: () => ({}) },
  });

  try {
    // Arbitrary write-approved Notes Vault MUST be rejected
    await assert.rejects(
      commands.prepare_mineru_reparse({ directory: notesVaultDir }),
      /outside the MinerU cache root/,
    );
    await assert.rejects(
      commands.repair_mineru_cache_images({ directory: notesVaultDir }),
      /outside the MinerU cache root/,
    );

    // dataDir root and .settings MUST be rejected even if approved
    await assert.rejects(
      commands.prepare_mineru_reparse({ directory: dataDir }),
      /outside the MinerU cache root/,
    );
    await assert.rejects(
      commands.prepare_mineru_reparse({ directory: path.join(dataDir, '.settings') }),
      /outside the MinerU cache root/,
    );

    // Configured + write-approved custom MinerU cache dir IS allowed
    const customDocDir = path.join(customMineruRoot, 'doc-ok');
    await fsp.mkdir(customDocDir, { recursive: true });
    await fsp.writeFile(path.join(customDocDir, 'content_list_v2.json'), '[]');
    const customReparse = await commands.prepare_mineru_reparse({ directory: customDocDir });
    assert.deepEqual(customReparse.removedFiles, ['content_list_v2.json']);

    // Junction inside default mineruCacheDir pointing outside MUST be rejected via realpath canonicalization
    const junctionDir = path.join(appPaths.mineruCacheDir, 'escape-junction');
    let junctionCreated = false;
    try {
      fs.symlinkSync(outsideTarget, junctionDir, 'junction');
      junctionCreated = true;
    } catch {
      // Skip only the junction assertion on platforms/environments where symlinks are restricted
    }
    if (junctionCreated) {
      await assert.rejects(
        commands.prepare_mineru_reparse({ directory: path.join(junctionDir, 'nested') }),
        /outside the MinerU cache root/,
      );
    }
  } finally {
    await fsp.rm(path.join(appPaths.mineruCacheDir, 'escape-junction'), { recursive: true, force: true }).catch(() => {});
    await fsp.rm(dataDir, { recursive: true, force: true });
    await fsp.rm(notesVaultDir, { recursive: true, force: true });
    await fsp.rm(customMineruRoot, { recursive: true, force: true });
    await fsp.rm(outsideTarget, { recursive: true, force: true });
  }
});

test('D5: prepareMineruCacheForReparse backs up content_list/middle/full.md and rolls back cleanly on failure with EBUSY retry', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-d5-reparse-rollback-'));
  try {
    await fsp.mkdir(path.join(dir, 'images'), { recursive: true });
    await fsp.mkdir(path.join(dir, 'translations'), { recursive: true });
    await fsp.writeFile(path.join(dir, 'content_list_v2.json'), '[{"type":"text","text":"original-v2"}]');
    await fsp.writeFile(path.join(dir, 'content_list.json'), '[{"type":"text","text":"original-v1"}]');
    await fsp.writeFile(path.join(dir, 'middle.json'), '{"pdf_info":[1]}');
    await fsp.writeFile(path.join(dir, 'full.md'), '# Original Markdown');
    await fsp.writeFile(path.join(dir, 'images', 'fig1.png'), 'png-bytes');
    await fsp.writeFile(path.join(dir, 'translations', 'zh.json'), '{"b1":"译文"}');

    // Simulate transient Windows EBUSY on the first 2 renames
    let renameFaults = 0;
    const flakyFsOps = {
      ...fsp,
      async rename(oldPath: string, newPath: string) {
        if (renameFaults < 2) {
          renameFaults += 1;
          const err: any = new Error('EBUSY: resource busy or locked');
          err.code = 'EBUSY';
          throw err;
        }
        return fsp.rename(oldPath, newPath);
      },
    };

    const prepared = await prepareMineruCacheForReparse({ directory: dir, fsOps: flakyFsOps });
    assert.equal(renameFaults, 2, 'EBUSY transient rename errors must be retried');
    assert.ok(prepared.rollbackBackupDir, 'rollback backup directory must be created for parse outputs');
    assert.deepEqual(
      prepared.removedFiles.sort(),
      ['content_list.json', 'content_list_v2.json', 'full.md', 'middle.json'],
    );
    // Active root outputs are cleared, while rollback backup holds intact copies
    assert.equal(await fsp.stat(path.join(dir, 'content_list_v2.json')).catch(() => null), null);
    assert.equal(
      await fsp.readFile(path.join(dir, prepared.rollbackBackupDir, 'content_list_v2.json'), 'utf8'),
      '[{"type":"text","text":"original-v2"}]',
    );

    // Reparse fails -> finishMineruCacheReparse(success: false) must restore all parse outputs & derived dirs!
    const rolledBack = await finishMineruCacheReparse({ directory: dir, success: false });
    assert.deepEqual(rolledBack.removed, []);
    assert.equal(
      await fsp.readFile(path.join(dir, 'content_list_v2.json'), 'utf8'),
      '[{"type":"text","text":"original-v2"}]',
    );
    assert.equal(
      await fsp.readFile(path.join(dir, 'content_list.json'), 'utf8'),
      '[{"type":"text","text":"original-v1"}]',
    );
    assert.equal(await fsp.readFile(path.join(dir, 'middle.json'), 'utf8'), '{"pdf_info":[1]}');
    assert.equal(await fsp.readFile(path.join(dir, 'full.md'), 'utf8'), '# Original Markdown');
    assert.equal(await fsp.readFile(path.join(dir, 'images', 'fig1.png'), 'utf8'), 'png-bytes');
    assert.equal(await fsp.readFile(path.join(dir, 'translations', 'zh.json'), 'utf8'), '{"b1":"译文"}');

    // Subsequent success cleans up all .bak-* entries including .reparse-rollback.bak-*
    const cleaned = await finishMineruCacheReparse({ directory: dir, success: true });
    assert.ok(cleaned.removed.includes(prepared.rollbackBackupDir));
    assert.equal(await fsp.stat(path.join(dir, prepared.rollbackBackupDir)).catch(() => null), null);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('D5: withTransientFsRetry retries EPERM/EBUSY up to bounded limit and fails fast on ENOENT', async () => {
  let epermAttempts = 0;
  const ok = await withTransientFsRetry(
    async () => {
      epermAttempts += 1;
      if (epermAttempts < 3) {
        const err: any = new Error('EPERM: operation not permitted');
        err.code = 'EPERM';
        throw err;
      }
      return 'recovered';
    },
    { maxAttempts: 4, baseDelayMs: 5 },
  );
  assert.equal(ok, 'recovered');
  assert.equal(epermAttempts, 3);

  let enoentAttempts = 0;
  await assert.rejects(
    withTransientFsRetry(
      async () => {
        enoentAttempts += 1;
        const err: any = new Error('ENOENT');
        err.code = 'ENOENT';
        throw err;
      },
      { maxAttempts: 4, baseDelayMs: 5 },
    ),
    /ENOENT/,
  );
  assert.equal(enoentAttempts, 1, 'non-transient errors must not be retried');
});

test('D5: repairMineruCacheImages signature includes images/ state so image restoration triggers repair and cache is LRU-bounded', async () => {
  assert.equal(MAX_REPAIR_SIGNATURE_CACHE_ENTRIES, 500);
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-d5-img-sig-'));
  try {
    // Initially content_list_v2.json exists WITHOUT images/ directory
    await fsp.writeFile(
      path.join(dir, 'content_list_v2.json'),
      JSON.stringify([{ 0: { type: 'image', content: { image_source: { path: 'images/aaa.jpg' } } } }]),
      'utf8',
    );
    const sigBefore = await readContentListSignature(dir);
    assert.match(sigBefore, /images:-$/);

    const first = await repairMineruCacheImages({ directory: dir });
    assert.equal(first.fixed, 0);
    assert.equal(first.unresolved, 1);

    const secondMemo = await repairMineruCacheImages({ directory: dir });
    assert.equal(secondMemo.memoized, true);

    // Restore images/ directory WITHOUT touching content_list_v2.json!
    await fsp.mkdir(path.join(dir, 'images'), { recursive: true });
    await fsp.writeFile(path.join(dir, 'images', 'part_1_aaa.jpg'), 'restored-img');

    const sigAfter = await readContentListSignature(dir);
    assert.notEqual(sigAfter, sigBefore, 'signature must change when images/ is restored');

    const third = await repairMineruCacheImages({ directory: dir });
    assert.equal(third.memoized, false, 'restoring images/ must invalidate memoized repair entry');
    assert.equal(third.fixed, 1, 'image ref must be repaired once images/ is restored');
    assert.equal(third.unresolved, 0);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. A4, A6, D5: mineruCommands extractDir guard, streaming download, UUID split dir, sibling abort
// ---------------------------------------------------------------------------

test('A6: resolveExtractDir forbids dataDir root, .settings, database dirs, and arbitrary write-approved dirs', async () => {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-a6-extract-data-'));
  const notesVaultDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-a6-extract-vault-'));
  const customMineruRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-a6-extract-custom-'));
  const appPaths = createAppPaths(dataDir);
  await fsp.mkdir(appPaths.mineruCacheDir, { recursive: true });
  await fsp.mkdir(path.join(dataDir, '.settings'), { recursive: true });

  const policy = createPathPolicy({
    appPaths,
    store: { loadSettings: () => ({}), load: () => ({ settings: {}, papers: [] }) },
    approvedReadPaths: new Set(),
    approvedWritePaths: new Set(),
  });
  policy.approveWritePath(notesVaultDir);
  policy.approveWritePath(customMineruRoot);
  const appSettings = { getPublic: () => ({ settings: { mineruCacheDir: customMineruRoot } }) };
  const fallback = path.join(appPaths.mineruCacheDir, 'fallback-doc');

  try {
    assert.equal(resolveExtractDir(appPaths, dataDir, 'fallback-doc', policy, appSettings), fallback);
    assert.equal(
      resolveExtractDir(appPaths, path.join(dataDir, '.settings'), 'fallback-doc', policy, appSettings),
      fallback,
    );
    assert.equal(
      resolveExtractDir(appPaths, appPaths.libraryDatabasePath, 'fallback-doc', policy, appSettings),
      fallback,
    );
    assert.equal(
      resolveExtractDir(appPaths, appPaths.parseEditsDir, 'fallback-doc', policy, appSettings),
      fallback,
    );
    assert.equal(
      resolveExtractDir(appPaths, notesVaultDir, 'fallback-doc', policy, appSettings),
      fallback,
      'arbitrary write-approved directory (Notes Vault) must not be accepted as MinerU extractDir',
    );
    assert.equal(
      resolveExtractDir(appPaths, '\\\\server\\share\\evil', 'fallback-doc', policy, appSettings),
      fallback,
    );

    const allowedDefault = path.join(appPaths.mineruCacheDir, 'doc-1');
    assert.equal(
      resolveExtractDir(appPaths, allowedDefault, 'fallback-doc', policy, appSettings),
      path.resolve(allowedDefault),
    );

    const allowedCustom = path.join(customMineruRoot, 'doc-2');
    assert.equal(
      resolveExtractDir(appPaths, allowedCustom, 'fallback-doc', policy, appSettings),
      path.resolve(allowedCustom),
    );

    // Without custom mineruCacheDir configured in appSettings, customMineruRoot is NOT allowed
    assert.equal(
      resolveExtractDir(appPaths, allowedCustom, 'fallback-doc', policy),
      fallback,
    );
  } finally {
    await fsp.rm(dataDir, { recursive: true, force: true });
    await fsp.rm(notesVaultDir, { recursive: true, force: true });
    await fsp.rm(customMineruRoot, { recursive: true, force: true });
  }
});

test('A4: run_mineru_cloud_parse streams remote ZIP via httpIO.downloadUrlToFile, cleans temp file, and enforces maxZipDownloadBytes', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-a4-stream-zip-'));
  const pdfPath = path.join(dir, 'paper.pdf');
  const cacheDir = path.join(dir, 'cache');
  await fsp.mkdir(cacheDir, { recursive: true });
  await createSamplePdf(pdfPath, 1);

  const zipPayload = createZipBuffer({
    'content_list_v2.json': JSON.stringify([[{ type: 'paragraph', content: { text: 'streamed-ok' } }]]),
    'full.md': 'streamed-ok',
  });

  const server = http.createServer((req, res) => {
    const url = req.url || '';
    if (url.endsWith('/file-urls/batch')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      const addr = server.address() as { port: number };
      res.end(JSON.stringify({
        code: 0,
        data: {
          batch_id: 'local-batch-1',
          file_urls: [`http://127.0.0.1:${addr.port}/upload/1`],
        },
      }));
      return;
    }
    if (url.startsWith('/upload/')) {
      req.resume();
      req.on('end', () => {
        res.writeHead(200);
        res.end('ok');
      });
      return;
    }
    if (url.includes('/extract-results/batch/')) {
      const addr = server.address() as { port: number };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        code: 0,
        data: {
          extract_result: [{
            file_name: 'paper.pdf',
            state: 'done',
            full_zip_url: `http://127.0.0.1:${addr.port}/download/result.zip`,
          }],
        },
      }));
      return;
    }
    if (url === '/download/result.zip') {
      res.writeHead(200, {
        'content-type': 'application/zip',
        'content-length': String(zipPayload.length),
      });
      res.end(zipPayload);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as { port: number };
  const apiBaseUrl = `http://127.0.0.1:${port}/api/v4`;

  try {
    // No fetchImpl injected -> exercises the real httpIO.downloadUrlToFile path!
    const commands = createMineruCommands({
      appPaths: { dataDir: dir, mineruCacheDir: cacheDir },
      pathPolicy: { assertReadAllowed() {}, isWriteAllowed: () => true },
    });

    const beforeTmp = new Set(
      (await fsp.readdir(os.tmpdir())).filter((name) => name.startsWith(`paperquay-mineru-${process.pid}-`)),
    );

    const parsed = await commands.run_mineru_cloud_parse({
      options: {
        pdfPath,
        apiToken: 'local-test-token-1234',
        apiBaseUrl,
        pollIntervalMs: 1,
        retryBaseDelayMs: 1,
      },
    });
    assert.equal(parsed.state, 'done');
    assert.match(parsed.markdownText, /streamed-ok/);

    const afterTmp = (await fsp.readdir(os.tmpdir())).filter(
      (name) => name.startsWith(`paperquay-mineru-${process.pid}-`) && !beforeTmp.has(name),
    );
    assert.deepEqual(afterTmp, [], 'temp downloaded ZIP must be cleaned up in finally');

    // Oversized ZIP must be rejected by httpIO.downloadUrlToFile maxBytes guard
    await assert.rejects(
      commands.run_mineru_cloud_parse({
        options: {
          pdfPath,
          apiToken: 'local-test-token-1234',
          apiBaseUrl,
          pollIntervalMs: 1,
          retryBaseDelayMs: 1,
          maxZipDownloadBytes: Math.max(1, zipPayload.length - 10),
        },
      }),
      (err: any) => err?.code === 'HTTP_RESPONSE_TOO_LARGE' || /exceeds the .* byte limit/i.test(String(err?.message)),
    );

    const afterOversizeTmp = (await fsp.readdir(os.tmpdir())).filter(
      (name) => name.startsWith(`paperquay-mineru-${process.pid}-`) && !beforeTmp.has(name),
    );
    assert.deepEqual(afterOversizeTmp, [], 'temp downloaded ZIP must also be cleaned up on oversize rejection');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('D5: buildSplitWorkDir generates unique UUID dirs in same millisecond and sibling split polling aborts immediately on first split failure', async () => {
  // 1. Same-millisecond uniqueness via UUID
  const originalNow = Date.now;
  Date.now = () => 1700000000000;
  try {
    const dirA = buildSplitWorkDir('C:/cache', 'report.pdf');
    const dirB = buildSplitWorkDir('C:/cache', 'report.pdf');
    assert.notEqual(dirA, dirB, 'same-millisecond split work dirs must not collide');
    assert.match(dirA, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  } finally {
    Date.now = originalNow;
  }

  // 2. Shared AbortController aborts sibling split part immediately when another split fails
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-d5-split-abort-'));
  const pdfPath = path.join(dir, 'large.pdf');
  const cacheDir = path.join(dir, 'cache');
  await fsp.mkdir(cacheDir, { recursive: true });
  await createSamplePdf(pdfPath, 4);

  const publicDnsLookup = async () => [{ address: '47.117.160.189', family: 4 }];
  const waitForBarrier = (barrier: Promise<void>, signal?: AbortSignal | null) =>
    new Promise<void>((resolve) => {
      if (signal?.aborted) {
        resolve();
        return;
      }
      const onAbort = () => resolve();
      signal?.addEventListener('abort', onAbort, { once: true });
      barrier.finally(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      });
    });

  let part1Aborted = false;
  let part1PollCalls = 0;
  let notifyPart1EnteredPoll!: () => void;
  const part1EnteredPoll = new Promise<void>((resolve) => {
    notifyPart1EnteredPoll = resolve;
  });

  const fakeFetch = async (url: string, init: RequestInit = {}) => {
    if (url.includes('/file-urls/batch')) {
      const body = JSON.parse(String(init.body || '{}')) as { files?: Array<{ name?: string }> };
      const fileName = body.files?.[0]?.name || '';
      const isPart2 = /part[_-]?0*2/i.test(fileName);
      if (isPart2) {
        // Wait deterministically until part 1 has actually entered its in-flight poll request
        await waitForBarrier(part1EnteredPoll, init.signal);
        return {
          ok: false,
          status: 500,
          headers: new Headers(),
          async text() { return 'part 2 failed fatally'; },
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        async text() {
          return JSON.stringify({
            code: 0,
            data: { batch_id: 'batch-part-1', file_urls: ['https://mineru.net/upload/part-1'] },
          });
        },
      };
    }
    if (url === 'https://mineru.net/upload/part-1') {
      return { ok: true, status: 200 };
    }
    if (url.includes('/extract-results/batch/batch-part-1')) {
      part1PollCalls += 1;
      // Hang until aborted by sibling failure!
      return await new Promise<never>((_resolve, reject) => {
        const onAbort = () => {
          part1Aborted = true;
          const err = new Error('aborted by sibling');
          err.name = 'AbortError';
          reject(err);
        };
        if (init.signal?.aborted) {
          onAbort();
          return;
        }
        init.signal?.addEventListener('abort', onAbort, { once: true });
        notifyPart1EnteredPoll();
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  try {
    const commands = createMineruCommands({
      appPaths: { dataDir: dir, mineruCacheDir: cacheDir },
      pathPolicy: { assertReadAllowed() {}, isWriteAllowed: () => true },
      fetchImpl: fakeFetch,
      dnsLookup: publicDnsLookup,
    });

    const startedAt = Date.now();
    await assert.rejects(
      commands.run_mineru_cloud_parse({
        options: {
          pdfPath,
          // Two tokens so part 1 and part 2 run concurrently (concurrency = 2)
          apiToken: 'token-one-11111111\ntoken-two-22222222',
          maxPagesPerBatch: 2,
          splitChunkPages: 2,
          // Very long poll interval (30s): if abort didn't cancel sleep/fetch, test would hang 30s!
          pollIntervalMs: 10,
          timeoutSecs: 60,
          retryBaseDelayMs: 1,
        },
      }),
      /part 2 failed fatally/,
    );
    const elapsedMs = Date.now() - startedAt;

    assert.equal(part1PollCalls, 1, 'part 1 should enter poll once and never retry after sibling abort');
    assert.equal(part1Aborted, true, 'part 1 in-flight poll signal must be aborted immediately');
    assert.ok(elapsedMs < 3000, `expected immediate sibling abort (<3000ms), took ${elapsedMs}ms`);

    // Verify split tmp directory is completely cleaned up
    const remaining = await fsp.readdir(path.join(cacheDir, '.split-tmp')).catch(() => []);
    assert.deepEqual(remaining, []);

    // 3. Also verify a sibling sitting in a 30s pollIntervalMs sleep wakes and aborts immediately
    let pollInvokedDuringSleep = false;
    let notifyPart1Uploaded!: () => void;
    const part1Uploaded = new Promise<void>((resolve) => {
      notifyPart1Uploaded = resolve;
    });
    const sleepAbortFetch = async (url: string, init: RequestInit = {}) => {
      if (url.includes('/file-urls/batch')) {
        const body = JSON.parse(String(init.body || '{}')) as { files?: Array<{ name?: string }> };
        const fileName = body.files?.[0]?.name || '';
        const isPart2 = /part[_-]?0*2/i.test(fileName);
        if (isPart2) {
          await waitForBarrier(part1Uploaded, init.signal);
          await new Promise((r) => setTimeout(r, 20));
          return {
            ok: false,
            status: 401,
            headers: new Headers(),
            async text() { return 'part 2 unauthorized'; },
          };
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          async text() {
            return JSON.stringify({
              code: 0,
              data: { batch_id: 'batch-sleep-1', file_urls: ['https://mineru.net/upload/sleep-1'] },
            });
          },
        };
      }
      if (url === 'https://mineru.net/upload/sleep-1') {
        notifyPart1Uploaded();
        return { ok: true, status: 200 };
      }
      if (url.includes('/extract-results/batch/batch-sleep-1')) {
        pollInvokedDuringSleep = true;
        return { ok: true, status: 200, headers: new Headers(), async text() { return '{"code":0,"data":{"extract_result":[]}}'; } };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };
    const sleepCommands = createMineruCommands({
      appPaths: { dataDir: dir, mineruCacheDir: cacheDir },
      pathPolicy: { assertReadAllowed() {}, isWriteAllowed: () => true },
      fetchImpl: sleepAbortFetch,
      dnsLookup: publicDnsLookup,
    });
    const sleepStart = Date.now();
    await assert.rejects(
      sleepCommands.run_mineru_cloud_parse({
        options: {
          pdfPath,
          apiToken: 'token-a-11111111\ntoken-b-22222222',
          maxPagesPerBatch: 2,
          splitChunkPages: 2,
          pollIntervalMs: 30_000,
          timeoutSecs: 60,
          retryBaseDelayMs: 1,
        },
      }),
      /part 2 unauthorized/,
    );
    const sleepElapsed = Date.now() - sleepStart;
    assert.equal(pollInvokedDuringSleep, false, 'sibling in poll sleep must abort before polling');
    assert.ok(sleepElapsed < 2000, `expected immediate sleep cancellation (<2000ms), took ${sleepElapsed}ms`);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});
