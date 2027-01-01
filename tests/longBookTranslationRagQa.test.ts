import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

import {
  translateBlocksBestEffort,
  type IncrementalTranslationProgress,
} from '../src/features/reader/readerTranslation.ts';
import {
  createThrottledTranslationCacheWriter,
  createTranslationCacheIdentity,
  readTranslationCache,
  resetTranslationCacheSessionState,
  writeTranslationCache,
} from '../src/features/reader/readerTranslationCache.ts';
import { buildMineruTranslationCachePath } from '../src/utils/mineruCache.ts';
import type {
  OpenAICompatibleQaOptions,
  PositionedMineruBlock,
  RagDocumentIndexStatus,
  TranslationMap,
  WorkspaceItem,
} from '../src/types/reader.ts';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const nodeRequire = createRequire(import.meta.url);

after(async () => {
  await stopEsbuild();
});

function makeWorkspaceItem(id = 'long-book-1'): WorkspaceItem {
  return {
    itemKey: id,
    title: 'Fundamentals of Aerodynamics',
    creators: 'John D. Anderson Jr.',
    year: '2024',
    itemType: 'book',
    source: 'native-library',
    workspaceId: `native-library:${id}`,
    groupKey: `native-library:${id}`,
    localPdfPath: `/tmp/${id}.pdf`,
    ragEnabled: true,
  };
}

function makeSyntheticBlocks(count: number): PositionedMineruBlock[] {
  const blocks: PositionedMineruBlock[] = [];
  for (let index = 0; index < count; index += 1) {
    const pageIndex = Math.floor(index / 20);
    if (index % 300 === 0) {
      const chapter = Math.floor(index / 300) + 1;
      blocks.push({
        blockId: `page-${pageIndex + 1}-block-${index}`,
        pageIndex,
        blockIndex: index % 20,
        type: 'title',
        content: {
          title_content: [{ type: 'text', content: `Chapter ${chapter} Aerodynamic Theory` }],
          level: 1,
        },
      });
    } else if (index % 120 === 0) {
      const section = Math.floor(index / 120);
      blocks.push({
        blockId: `page-${pageIndex + 1}-block-${index}`,
        pageIndex,
        blockIndex: index % 20,
        type: 'title',
        content: {
          title_content: [{ type: 'text', content: `Section ${section} Boundary Layer Analysis` }],
          level: 2,
        },
      });
    } else {
      blocks.push({
        blockId: `page-${pageIndex + 1}-block-${index}`,
        pageIndex,
        blockIndex: index % 20,
        type: 'paragraph',
        content: {
          paragraph_content: [
            {
              type: 'text',
              content: `Paragraph ${index}: Compressible inviscid flow across an airfoil section with Mach number variation and shock expansion relations.`,
            },
          ],
        },
      });
    }
  }
  return blocks;
}

async function bundleCjs(entryPoint: string, plugins: Array<Record<string, unknown>> = []) {
  const result = await build({
    entryPoints: [entryPoint],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    logLevel: 'error',
    absWorkingDir: rootDir,
    external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/*'],
    plugins: plugins as any,
  });
  const code = result.outputFiles[0].text;
  const mod = { exports: {} as Record<string, any> };
  new Function('exports', 'require', 'module', code)(mod.exports, nodeRequire, mod);
  return mod.exports;
}

test('B3-3: translateBlocksBestEffort emits incremental deltaTranslations and lazy full translations getter', async () => {
  const deltas: TranslationMap[] = [];
  const counts: number[] = [];
  let legacySnapshotChecked = false;

  const blocks = Array.from({ length: 6 }, (_, index) => ({
    blockId: `b-${index + 1}`,
    text: `Sentence ${index + 1}`,
  }));

  const result = await translateBlocksBestEffort({
    apiKey: 'key',
    baseUrl: 'https://example.test/v1',
    batchSize: 2,
    blocks,
    concurrency: 1,
    model: 'demo',
    sourceLanguage: 'English',
    targetLanguage: 'Chinese',
    onProgress: (progress: IncrementalTranslationProgress) => {
      deltas.push({ ...progress.deltaTranslations });
      counts.push(progress.translatedCount);
      // Confirm `translations` is defined as an accessor (lazy getter) rather than an eagerly cloned value
      const desc = Object.getOwnPropertyDescriptor(progress, 'translations');
      assert.equal(typeof desc?.get, 'function', 'progress.translations should be a lazy getter');
      if (progress.translatedCount === 4) {
        // Legacy callers reading progress.translations still receive the full snapshot
        assert.equal(Object.keys(progress.translations).length, 4);
        legacySnapshotChecked = true;
      }
    },
    translateBatch: async (options) =>
      options.blocks.map((block) => ({
        blockId: block.blockId,
        translatedText: `译文:${block.blockId}`,
      })),
  });

  assert.equal(result.translatedCount, 6);
  assert.equal(legacySnapshotChecked, true);
  assert.deepEqual(counts, [2, 4, 6]);
  assert.deepEqual(deltas, [
    { 'b-1': '译文:b-1', 'b-2': '译文:b-2' },
    { 'b-3': '译文:b-3', 'b-4': '译文:b-4' },
    { 'b-5': '译文:b-5', 'b-6': '译文:b-6' },
  ]);
});

test('B3-3: readerTranslationCache writes compact JSON, reuses in-memory baseline snapshot, and throttles flushes', async () => {
  resetTranslationCacheSessionState();
  const item = makeWorkspaceItem('book-cache-perf');
  const identity = createTranslationCacheIdentity('https://api.example.test/v1', 'model-fast', 'English');
  const files = new Map<string, string>();
  let readCalls = 0;
  let writeCalls = 0;

  const readText = async (targetPath: string) => {
    readCalls += 1;
    return files.get(targetPath) ?? null;
  };
  const writeText = async (targetPath: string, content: string) => {
    writeCalls += 1;
    files.set(targetPath, content);
  };

  // 1. Sequential direct writes reuse baseline snapshot: disk read happens only on the first write.
  for (let batch = 0; batch < 5; batch += 1) {
    await writeTranslationCache({
      item,
      mineruCacheDir: 'C:/perf-cache',
      sourceLanguage: 'English',
      targetLanguage: 'Chinese',
      identity,
      translations: { [`b-${batch}`]: `译文 ${batch}` },
      sourceHashes: { [`b-${batch}`]: `hash-${batch}` },
      readText,
      writeText,
      resolveFallbackRoot: async () => '',
    });
  }

  const cachePath = buildMineruTranslationCachePath('C:/perf-cache', item, 'Chinese', identity);
  const rawSaved = files.get(cachePath) ?? '';
  assert.ok(rawSaved.length > 0);
  assert.equal(rawSaved.includes('\n  '), false, 'translation cache must be serialized as compact JSON');
  const parsed = JSON.parse(rawSaved);
  assert.equal(parsed.version, 2);
  assert.equal(Object.keys(parsed.translations).length, 5);
  // First write probes layout candidates; subsequent 4 writes hit in-memory baseline -> zero additional disk reads!
  const readsAfterFiveWrites = readCalls;
  await writeTranslationCache({
    item,
    mineruCacheDir: 'C:/perf-cache',
    sourceLanguage: 'English',
    targetLanguage: 'Chinese',
    identity,
    translations: { 'b-5': '译文 5' },
    sourceHashes: { 'b-5': 'hash-5' },
    readText,
    writeText,
    resolveFallbackRoot: async () => '',
  });
  assert.equal(readCalls, readsAfterFiveWrites, 'subsequent writes to same path must not re-read disk');

  // 2. Throttled writer batches 25 x 10 = 250 blocks into <= 4 flushes (80-block threshold + final flush).
  resetTranslationCacheSessionState();
  files.clear();
  readCalls = 0;
  writeCalls = 0;
  let fakeNow = 10_000;
  const writer = createThrottledTranslationCacheWriter({
    item,
    mineruCacheDir: 'C:/perf-cache-throttled',
    sourceLanguage: 'English',
    targetLanguage: 'Chinese',
    identity,
    flushIntervalMs: 5_000,
    flushBlockThreshold: 80,
    now: () => fakeNow,
    readText,
    writeText,
    resolveFallbackRoot: async () => '',
  });

  try {
    for (let batch = 0; batch < 25; batch += 1) {
      fakeNow += 100; // 100ms per batch (< 5s interval)
      const delta: TranslationMap = {};
      const hashes: Record<string, string> = {};
      for (let offset = 0; offset < 10; offset += 1) {
        const id = `blk-${batch * 10 + offset}`;
        delta[id] = `译文 ${id}`;
        hashes[id] = `h-${id}`;
      }
      await writer.enqueue(delta, hashes);
    }
    // 250 blocks / 80 threshold => 3 automatic flushes (at 80, 160, 240) + 10 pending
    assert.equal(writer.getFlushCount(), 3);
    assert.equal(writer.getPendingCount(), 10);
    await writer.flush();
    assert.equal(writer.getFlushCount(), 4);
    assert.equal(writer.getPendingCount(), 0);
    assert.equal(writeCalls, 4, '25 batches should collapse to 4 disk writes instead of 25');
  } finally {
    writer.dispose();
  }

  const verified = await readTranslationCache({
    item,
    mineruCacheDir: 'C:/perf-cache-throttled',
    targetLanguage: 'Chinese',
    identity,
    readText,
    resolveFallbackRoot: async () => '',
  });
  assert.ok(verified);
  assert.equal(Object.keys(verified.translations).length, 250);
  assert.equal(verified.translations['blk-0'], '译文 blk-0');
  assert.equal(verified.translations['blk-249'], '译文 blk-249');
});

test('B3-4: indexDocumentLexical batches >500 chunks into 500-chunk transactions and keeps atomic status on mid-batch failure', () => {
  const { openDatabase, initializeFtsSchema } = nodeRequire('../electron/backend/rag/schema.cjs');
  const {
    LEXICAL_INDEX_BATCH_SIZE,
    getStatus,
    indexDocumentLexical,
  } = nodeRequire('../electron/backend/rag/indexing.cjs');

  assert.equal(LEXICAL_INDEX_BATCH_SIZE, 500);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pq-rag-lexical-batch-'));
  const dbPath = path.join(tmpDir, 'rag.sqlite');
  const db = openDatabase(dbPath, { deferVectorBackfill: true });
  try {
    initializeFtsSchema(db, { autoSchedule: false });

    const makeChunks = (total: number) =>
      Array.from({ length: total }, (_, idx) => ({
        chunkId: `c-${idx}`,
        chunkIndex: idx,
        pageIndex: Math.floor(idx / 10),
        blockId: `page-${Math.floor(idx / 10) + 1}-block-${idx}`,
        text: `Aerodynamics chunk ${idx} describing shockwave Mach angle formula ${idx}`,
      }));

    // 1. 1,250 chunks -> 3 committed chunk transactions (500 + 500 + 250), then atomic lexical_ready flip.
    const batchEvents: Array<{ batchIndex: number; batchSize: number; writtenCount: number }> = [];
    const result = indexDocumentLexical(
      db,
      {
        documentKey: 'book-large-1',
        title: 'Fundamentals of Aerodynamics',
        sourceType: 'mineru-markdown',
        sourceSignature: 'sig-1250',
        embeddingModelKey: 'openai:text-embedding-3-small',
        totalChunkCount: 1250,
        chunks: makeChunks(1250),
      },
      {
        onLexicalBatchCommitted: (info: { batchIndex: number; batchSize: number; writtenCount: number }) => {
          batchEvents.push(info);
          // Before the final batch finishes, the status row must NOT yet have lexicalReadyAt set!
          const midStatus = getStatus(db, 'book-large-1', 'mineru-markdown');
          assert.equal(midStatus?.status, 'pending');
          assert.equal(midStatus?.lexicalReadyAt, null, 'lexicalReadyAt must stay null until all batches finish');
        },
      },
    );

    assert.deepEqual(
      batchEvents.map((e) => e.batchSize),
      [500, 500, 250],
    );
    assert.equal(result.status, 'pending');
    assert.equal(result.totalChunkCount, 1250);
    assert.equal(result.pendingChunkIds.length, 1250);
    assert.ok(typeof result.lexicalReadyAt === 'number' && result.lexicalReadyAt > 0);

    const finalStatus = getStatus(db, 'book-large-1', 'mineru-markdown');
    assert.equal(finalStatus?.chunkCount, 1250);
    assert.ok(finalStatus?.lexicalReadyAt && finalStatus.lexicalReadyAt > 0);

    const ftsHit = db
      .prepare("SELECT COUNT(*) AS count FROM rag_chunks_fts WHERE rag_chunks_fts MATCH 'shockwave'")
      .get();
    assert.equal(Number(ftsHit.count), 1250);

    // 2. Mid-batch failure (fencing check fails on batch 2) must NOT leave lexicalReadyAt or ready status!
    let fencingCalls = 0;
    assert.throws(
      () =>
        indexDocumentLexical(
          db,
          {
            documentKey: 'book-fail-mid',
            title: 'Interrupted Book',
            sourceType: 'mineru-markdown',
            sourceSignature: 'sig-fail',
            embeddingModelKey: 'openai:text-embedding-3-small',
            totalChunkCount: 1200,
            chunks: makeChunks(1200),
          },
          {
            fencingCheck: () => {
              fencingCalls += 1;
              // Call 1 = prep txn, Call 2 = batch 0 (500 chunks), Call 3 = batch 1 -> abort!
              if (fencingCalls === 3) {
                throw new Error('LEASE_LOST_MID_BATCH');
              }
            },
          },
        ),
      /LEASE_LOST_MID_BATCH/,
    );

    const failedMidStatus = getStatus(db, 'book-fail-mid', 'mineru-markdown');
    assert.ok(failedMidStatus);
    assert.equal(failedMidStatus.status, 'pending');
    assert.equal(
      failedMidStatus.lexicalReadyAt,
      null,
      'interrupted batched lexical write must never leave a dirty lexical_ready timestamp',
    );
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('B3-4: evictPreparedRagDocumentCache evicts single document entries and clears all when omitted', async () => {
  const localRag = await bundleCjs(path.join(rootDir, 'src/services/localRag.ts'), [
    {
      name: 'mock-electron-core',
      setup(builder: any) {
        builder.onResolve({ filter: /platform\/electron\/core(?:\.ts)?$/ }, () => ({
          path: 'electron-core-stub',
          namespace: 'stub',
        }));
        builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          loader: 'js',
          contents: 'export async function invoke() { return null; }',
        }));
      },
    },
  ]);

  localRag.clearPreparedRagDocumentCache();
  const docA = makeWorkspaceItem('paper-a');
  const docB = makeWorkspaceItem('paper-b');
  const blocks = makeSyntheticBlocks(4);

  localRag.getCachedPreparedRagDocument({
    item: docA,
    settings: { ragSourceMode: 'mineru-markdown' },
    mineruBlocks: blocks,
    mineruDocumentText: 'Doc A text content',
    pdfDocumentText: '',
  });
  localRag.getCachedPreparedRagDocument({
    item: docB,
    settings: { ragSourceMode: 'mineru-markdown' },
    mineruBlocks: blocks,
    mineruDocumentText: 'Doc B text content',
    pdfDocumentText: '',
  });
  assert.equal(localRag.getPreparedRagDocumentCacheSize(), 2);

  // Evict docA using native-library: prefix
  const evictedA = localRag.evictPreparedRagDocumentCache('native-library:paper-a');
  assert.equal(evictedA, 1);
  assert.equal(localRag.getPreparedRagDocumentCacheSize(), 1);

  // Evicting non-existent key is a safe no-op
  assert.equal(localRag.evictPreparedRagDocumentCache('paper-missing'), 0);
  assert.equal(localRag.getPreparedRagDocumentCacheSize(), 1);

  // Omitting key clears everything
  assert.equal(localRag.evictPreparedRagDocumentCache(), 1);
  assert.equal(localRag.getPreparedRagDocumentCacheSize(), 0);
});

test('B3-4: patchRagStatusEntriesFromEvent locally patches existing entries without full-library IPC refresh storm', async () => {
  const { patchRagStatusEntriesFromEvent } = await bundleCjs(
    path.join(rootDir, 'src/features/reader/useReaderRagIndexActions.ts'),
    [
      {
        name: 'mock-electron-core',
        setup(builder: any) {
          builder.onResolve({ filter: /platform\/electron\/core(?:\.ts)?$/ }, () => ({
            path: 'electron-core-stub',
            namespace: 'stub',
          }));
          builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
            loader: 'js',
            contents: 'export async function invoke() { return null; }',
          }));
        },
      },
    ],
  );
  const initialEntries: RagDocumentIndexStatus[] = [
    {
      documentKey: 'book-1',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-1',
      embeddingModelKey: 'openai:embed-3',
      embeddingDimension: 1536,
      totalChunkCount: 4000,
      chunkCount: 4000,
      indexedChunkCount: 0,
      indexedAt: 1000,
      lexicalReadyAt: 1000,
      status: 'pending',
    },
    {
      documentKey: 'paper-2',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-2',
      embeddingModelKey: 'openai:embed-3',
      embeddingDimension: 1536,
      totalChunkCount: 40,
      chunkCount: 40,
      indexedChunkCount: 40,
      indexedAt: 1000,
      lexicalReadyAt: 1000,
      status: 'ready',
    },
  ];

  // 150 Phase-2 incremental embedding events -> all patched locally, ZERO full-library refreshes!
  let entries = initialEntries;
  let fullRefreshes = 0;
  for (let step = 1; step <= 150; step += 1) {
    const res = patchRagStatusEntriesFromEvent(entries, {
      documentKey: 'book-1',
      paperId: 'book-1',
      sourceType: 'mineru-markdown',
      status: 'pending',
      phase: 'embedding',
      indexedChunks: step * 24,
      indexedChunkCount: step * 24,
      totalChunks: 4000,
      totalChunkCount: 4000,
    });
    assert.equal(res.matched, true);
    assert.equal(res.shouldRefreshAll, false);
    if (res.shouldRefreshAll) fullRefreshes += 1;
    entries = res.nextEntries;
  }

  assert.equal(fullRefreshes, 0, '150 Phase-2 embedding updates must trigger 0 full-library refreshes');
  assert.equal(entries[0].indexedChunkCount, 3600);
  assert.equal(entries[0].status, 'pending');
  assert.equal(entries[1].indexedChunkCount, 40);

  // Terminal `ready` event patches locally AND asks for a single debounced authoritative refresh
  const readyRes = patchRagStatusEntriesFromEvent(entries, {
    documentKey: 'book-1',
    paperId: 'book-1',
    sourceType: 'mineru-markdown',
    status: 'ready',
    phase: 'ready',
    indexedChunks: 4000,
    totalChunks: 4000,
  });
  assert.equal(readyRes.matched, true);
  assert.equal(readyRes.shouldRefreshAll, true);
  assert.equal(readyRes.nextEntries[0].status, 'ready');
  assert.equal(readyRes.nextEntries[0].indexedChunkCount, 4000);

  // Missing entry or bulk empty event falls back to debounced full refresh
  const missingRes = patchRagStatusEntriesFromEvent(entries, {
    documentKey: 'new-paper-99',
    paperId: 'new-paper-99',
    sourceType: 'mineru-markdown',
    status: 'pending',
    phase: 'lexical-ready',
  });
  assert.equal(missingRes.matched, false);
  assert.equal(missingRes.shouldRefreshAll, true);

  const bulkRes = patchRagStatusEntriesFromEvent(entries, {});
  assert.equal(bulkRes.matched, false);
  assert.equal(bulkRes.shouldRefreshAll, true);
});

test('B3-4: buildMineruRagChunksYielding slices every 500 blocks, yields to main thread, and preserves sectionPath', async () => {
  const libRag = await bundleCjs(path.join(rootDir, 'src/features/reader/libraryRagIndexing.ts'), [
    {
      name: 'mock-electron-core',
      setup(builder: any) {
        builder.onResolve({ filter: /platform\/electron\/core(?:\.ts)?$/ }, () => ({
          path: 'electron-core-stub',
          namespace: 'stub',
        }));
        builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          loader: 'js',
          contents: 'export async function invoke() { return null; }',
        }));
      },
    },
  ]);

  const blocks = makeSyntheticBlocks(1_250);
  let yieldCount = 0;
  const chunks = await libRag.buildMineruRagChunksYielding(blocks, {
    paperTitle: 'Fundamentals of Aerodynamics',
    batchSize: 500,
    yieldToMain: async () => {
      yieldCount += 1;
    },
  });

  assert.ok(yieldCount >= 2, `expected at least 2 yields for 1,250 blocks at batchSize=500, got ${yieldCount}`);
  assert.ok(chunks.length > 0);
  // Chunk indices must be strictly contiguous 0..N-1
  chunks.forEach((chunk: { chunkIndex: number }, idx: number) => {
    assert.equal(chunk.chunkIndex, idx);
  });
  // Later chunks (after slice boundaries) must preserve full hierarchical Chapter > Section path!
  const lateChunk = chunks.find((chunk: { text: string; sectionPath?: string[] | null }) =>
    chunk.text.includes('Paragraph 1150:'),
  );
  assert.ok(lateChunk, 'expected chunk containing Paragraph 1150');
  assert.ok(
    Array.isArray(lateChunk.sectionPath) && lateChunk.sectionPath.length === 2,
    `expected 2-level sectionPath across slice boundary, got ${JSON.stringify(lateChunk.sectionPath)}`,
  );
  assert.match(lateChunk.sectionPath[0], /^Chapter \d+/);
  assert.match(lateChunk.sectionPath[1], /^Section \d+/);
  assert.match(lateChunk.text, /^\[Paper: Fundamentals of Aerodynamics \| Section: Chapter \d+.* > Section \d+.*\]/);
});

test('B3-4: prepareQaStreamPayloadOptions strips 20,000 blocks when documentText or adaptiveRetrieval is active', async () => {
  const { prepareQaStreamPayloadOptions } = await bundleCjs(
    path.join(rootDir, 'src/services/qa.ts'),
    [
      {
        name: 'mock-electron-bridge',
        setup(builder: any) {
          builder.onResolve({ filter: /platform\/electron\/(?:core|event)(?:\.ts)?$/ }, () => ({
            path: 'electron-stub',
            namespace: 'stub',
          }));
          builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
            loader: 'js',
            contents: 'export async function invoke() { return null; } export async function listen() { return () => {}; }',
          }));
        },
      },
    ],
  );
  const twentyThousandBlocks = Array.from({ length: 20_000 }, (_, i) => ({
    blockId: `b-${i}`,
    pageIndex: Math.floor(i / 20),
    blockType: 'paragraph',
    text: `Block ${i}`,
  }));

  const baseOptions: OpenAICompatibleQaOptions = {
    baseUrl: 'https://api.example.test/v1',
    apiKey: 'secret',
    model: 'gpt-4o',
    title: 'Fundamentals of Aerodynamics',
    documentText: '[Source 1] Retrieved RAG chunk about Prandtl-Meyer expansion.',
    blocks: twentyThousandBlocks,
    messages: [{ id: 'm1', role: 'user', content: 'Explain Prandtl-Meyer flow', createdAt: 1 }],
  };

  // RAG / non-empty documentText -> blocks stripped to []
  const slimRag = prepareQaStreamPayloadOptions(baseOptions);
  assert.equal(slimRag.blocks.length, 0);
  assert.equal(slimRag.documentText, baseOptions.documentText);

  // Adaptive retrieval enabled even with empty documentText -> blocks stripped to []
  const slimAdaptive = prepareQaStreamPayloadOptions({
    ...baseOptions,
    documentText: '',
    adaptiveRetrieval: { enabled: true },
  });
  assert.equal(slimAdaptive.blocks.length, 0);

  // Explicit non-RAG fallback with empty documentText -> blocks preserved
  const nonRagFallback = prepareQaStreamPayloadOptions({
    ...baseOptions,
    documentText: '',
  });
  assert.equal(nonRagFallback.blocks.length, 20_000);
});

test('B3-4: resolveLocalRag with skipFullTextWhenReady retrieves directly from SQLite without full.md and emits enriched progress detail', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
  const prevWindow = (globalThis as any).window;
  const prevCustomEvent = (globalThis as any).CustomEvent;
  (globalThis as any).window = dom.window;
  (globalThis as any).CustomEvent = dom.window.CustomEvent;

  try {
    const dispatchedDetails: Array<Record<string, unknown>> = [];
    dom.window.addEventListener('paperquay:rag-index-status-updated', (event: Event) => {
      dispatchedDetails.push((event as CustomEvent).detail);
    });

    const localRag = await bundleCjs(path.join(rootDir, 'src/services/localRag.ts'), [
      {
        name: 'mock-rag-ipc',
        setup(builder: any) {
          builder.onResolve({ filter: /platform\/electron\/core(?:\.ts)?$/ }, () => ({
            path: 'electron-core-mock',
            namespace: 'ragmock',
          }));
          builder.onLoad({ filter: /.*/, namespace: 'ragmock' }, () => ({
            loader: 'js',
            contents: `
              export async function invoke(cmd, payload) {
                if (cmd === 'rag_get_document_index_status') {
                  if (payload?.request?.documentKey === 'ready-book') {
                    return {
                      documentKey: 'ready-book',
                      sourceType: payload.request.sourceType,
                      sourceSignature: 'sig-ready',
                      embeddingModelKey: 'https://embed.test/v1::text-embedding-3-small::default',
                      embeddingDimension: 3,
                      totalChunkCount: 4000,
                      chunkCount: 4000,
                      indexedChunkCount: 4000,
                      indexedAt: 1000,
                      lexicalReadyAt: 1000,
                      status: 'ready',
                    };
                  }
                  return null;
                }
                if (cmd === 'rag_embed_text') return [0.1, 0.2, 0.3];
                if (cmd === 'rag_retrieve_document_chunks') {
                  return {
                    results: [{
                      documentKey: 'ready-book',
                      sourceType: 'mineru-markdown',
                      chunkId: 'c-10',
                      chunkIndex: 10,
                      pageIndex: 42,
                      blockId: 'page-43-block-1',
                      text: 'Bernoulli equation relates pressure and velocity along a streamline.',
                      score: 0.12,
                    }],
                    ftsStatus: 'searched',
                    ftsHitCount: 1,
                  };
                }
                if (cmd === 'rag_index_document_lexical') {
                  return {
                    status: 'pending',
                    lexicalReadyAt: 2000,
                    totalChunkCount: 2,
                    indexedChunkCount: 0,
                    reusedChunkIds: [],
                    pendingChunkIds: ['ch-1', 'ch-2'],
                  };
                }
                if (cmd === 'rag_embed_chunks') {
                  return payload.request.chunks.map((c) => ({ ...c, embedding: [0.1, 0.2, 0.3] }));
                }
                if (cmd === 'rag_attach_chunk_vectors') {
                  return { status: 'pending', indexedChunkCount: payload.request.chunks.length, attachedChunkIds: payload.request.chunks.map((c) => c.chunkId), missingChunkIds: [] };
                }
                if (cmd === 'rag_finalize_document_index') {
                  return { status: 'ready', indexedChunkCount: 2, totalChunkCount: 2 };
                }
                return null;
              }
            `,
          }));
        },
      },
    ]);

    // 1. Fast-path ready retrieval with empty mineruDocumentText and pdfDocumentText
    localRag.clearPreparedRagDocumentCache();
    const readyItem = makeWorkspaceItem('ready-book');
    const resolved = await localRag.resolveLocalRag({
      item: readyItem,
      settings: {
        localRagEnabled: true,
        localRagTopK: 6,
        ragSourceMode: 'mineru-preferred',
        embeddingBatchSize: 24,
      },
      embedding: {
        baseUrl: 'https://embed.test/v1',
        apiKey: 'secret',
        model: 'text-embedding-3-small',
      },
      question: 'What is Bernoulli equation?',
      mineruBlocks: [],
      mineruDocumentText: '',
      pdfDocumentText: '',
      skipFullTextWhenReady: true,
    });

    assert.equal(resolved.kind, 'retrieved');
    assert.match(resolved.documentText, /Bernoulli equation/);
    assert.equal(localRag.getPreparedRagDocumentCacheSize(), 0, 'fast-path ready retrieval must not populate preparedRagDocumentCache');

    // 2. ensurePreparedSourceIndexed emits incremental event details with paperId, indexedChunks, totalChunks, phase
    const ensureRes = await localRag.ensurePreparedSourceIndexed({
      documentKey: 'index-book-9',
      title: 'Aero Book',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-9',
      chunks: [
        { chunkId: 'ch-1', chunkIndex: 0, pageIndex: 0, text: 'First chunk' },
        { chunkId: 'ch-2', chunkIndex: 1, pageIndex: 1, text: 'Second chunk' },
      ],
      embedding: {
        baseUrl: 'https://embed.test/v1',
        apiKey: 'secret',
        model: 'text-embedding-3-small',
      },
      batchSize: 2,
    });

    assert.equal(ensureRes.outcome, 'ready');
    assert.ok(dispatchedDetails.length >= 2);
    const embeddingEvent = dispatchedDetails.find((d) => d.phase === 'embedding');
    assert.ok(embeddingEvent, 'expected an embedding phase progress event');
    assert.equal(embeddingEvent.paperId, 'index-book-9');
    assert.equal(embeddingEvent.status, 'pending');
    assert.equal(embeddingEvent.indexedChunks, 2);
    assert.equal(embeddingEvent.totalChunks, 2);
  } finally {
    dom.window.close();
    (globalThis as any).window = prevWindow;
    (globalThis as any).CustomEvent = prevCustomEvent;
  }
});

test('B3-4: useQaStreaming resolveQaRequest skips loadQaDocumentTexts when SQLite RAG is ready and returns blocks=[]', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
  const browserGlobals = ['window', 'document', 'navigator', 'Node', 'Element', 'HTMLElement', 'Event', 'CustomEvent'];
  const savedGlobals = new Map(browserGlobals.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of browserGlobals) {
    Object.defineProperty(globalThis, name, {
      value: (dom.window as unknown as Record<string, unknown>)[name],
      configurable: true,
      writable: true,
    });
  }
  const prevAct = (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

  let loadMineruCalls = 0;
  let loadPdfCalls = 0;
  const resolveLocalRagCalls: Array<Record<string, unknown>> = [];
  (globalThis as any).__qaSlimControl = {
    onResolveLocalRag(input: Record<string, unknown>) {
      resolveLocalRagCalls.push(input);
      if (input.skipFullTextWhenReady) {
        return {
          kind: 'retrieved',
          documentText: '[Source 1] Supersonic flow across oblique shock.',
          retrievedChunkCount: 1,
          citations: [{ index: 1, sourceType: 'mineru-markdown', pageIndex: 10, snippet: 'Supersonic flow' }],
          retrievals: [],
          indexedChunkCount: 4000,
          totalChunkCount: 4000,
          ftsStatuses: ['searched'],
          ftsHitCount: 1,
          partialSources: false,
        };
      }
      return { kind: 'no-sources' };
    },
  };

  try {
    const React = nodeRequire('react');
    const { act } = React;
    const { createRoot } = nodeRequire('react-dom/client');

    const bundle = await build({
      stdin: {
        contents: `
          import React from 'react';
          import { useQaStreaming } from './src/features/reader/hooks/useQaStreaming.ts';

          export function QaHarness({ state, documentApi, summaryApi, sessionsApi, onApi }) {
            const api = useQaStreaming(state, documentApi, summaryApi, sessionsApi);
            onApi(api);
            return null;
          }
        `,
        resolveDir: rootDir,
        loader: 'tsx',
      },
      bundle: true,
      platform: 'node',
      format: 'cjs',
      jsx: 'automatic',
      external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/*'],
      loader: { '.css': 'empty' },
      write: false,
      logLevel: 'error',
      plugins: [
        {
          name: 'qa-slim-stubs',
          setup(builder: any) {
            builder.onResolve({ filter: /services\/localRag(?:\.ts)?$/ }, () => ({ path: 'localrag-stub', namespace: 'qaslim' }));
            builder.onResolve({ filter: /services\/rag(?:\.ts)?$/ }, () => ({ path: 'rag-stub', namespace: 'qaslim' }));
            builder.onResolve({ filter: /services\/desktop(?:\.ts)?$/ }, () => ({ path: 'desktop-stub', namespace: 'qaslim' }));
            builder.onResolve({ filter: /services\/qa(?:\.ts)?$/ }, () => ({ path: 'qa-stub', namespace: 'qaslim' }));
            builder.onResolve({ filter: /services\/qaQueryRewrite(?:\.ts)?$/ }, () => ({ path: 'rewrite-stub', namespace: 'qaslim' }));
            builder.onResolve({ filter: /services\/qaSessions(?:\.ts)?$/ }, () => ({ path: 'sessions-stub', namespace: 'qaslim' }));
            builder.onResolve({ filter: /app\/settings\/appSettingsCache(?:\.ts)?$/ }, () => ({ path: 'settings-stub', namespace: 'qaslim' }));
            builder.onLoad({ filter: /.*/, namespace: 'qaslim' }, (args: any) => {
              if (args.path === 'localrag-stub') {
                return {
                  loader: 'js',
                  contents: `
                    export async function probeLocalRagReadySources() { return { ready: true, sources: [] }; }
                    export async function resolveLocalRag(input) { return globalThis.__qaSlimControl.onResolveLocalRag(input); }
                    export async function resolveScopedLocalRag() { return { resolution: { kind: 'no-sources' }, skippedDocuments: [], consideredPaperIds: [] }; }
                  `,
                };
              }
              if (args.path === 'rag-stub') {
                return { loader: 'js', contents: 'export async function ragRetrieveKeywordChunksWithDiagnostics() { return { results: [], ftsStatus: "not-queried", ftsHitCount: 0 }; }' };
              }
              if (args.path === 'desktop-stub') {
                return { loader: 'js', contents: 'export function isDesktopBridgeAvailable() { return true; } export async function readLocalBinaryFile() { return new Uint8Array(); }' };
              }
              if (args.path === 'qa-stub') {
                return { loader: 'js', contents: 'export async function askDocumentOpenAICompatibleStream() { return ""; }' };
              }
              if (args.path === 'rewrite-stub') {
                return { loader: 'js', contents: 'export async function rewriteQaQueryIfNeeded({ question }) { return { rewritten: false, query: question }; }' };
              }
              if (args.path === 'sessions-stub') {
                return { loader: 'js', contents: 'export async function ensureQaSessionsMigratedToSqlite() {} export function isQaSessionSqliteAvailable() { return false; } export async function getQaSession() { return null; } export async function listQaSessions() { return []; }' };
              }
              return { loader: 'js', contents: 'export function getAppSettingsSecretsSnapshot() { return {}; }' };
            });
          },
        },
      ],
    });

    const mod = { exports: {} as Record<string, any> };
    new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(mod, mod.exports, nodeRequire);

    const item = makeWorkspaceItem('ready-qa-book');
    const summaryBlockInputs = Array.from({ length: 20_000 }, (_, i) => ({
      blockId: `b-${i}`,
      pageIndex: Math.floor(i / 20),
      type: 'paragraph',
      text: `Block ${i}`,
    }));

    const state = {
      activeQaPreset: { id: 'p1', label: 'QA', baseUrl: 'https://llm.test/v1', apiKey: 'k', model: 'm' },
      activeQaSession: null,
      activeResearchSkillId: null,
      setActiveResearchSkillId() {},
      annotations: [],
      currentDocument: item,
      embeddingApiKey: 'embed-key',
      forceSaveCurrentPaperHistoryRef: { current: () => {} },
      lRef: { current: (zh: string) => zh },
      libraryStorageDir: '/tmp/lib',
      loadLibraryPreviewBlocks: async () => [],
      localeRef: { current: 'zh-CN' },
      notePaperCandidates: [],
      notes: [],
      onOpenPreferences() {},
      pdfSource: { kind: 'path', path: '/tmp/ready-qa-book.pdf' },
      readerApiConfig: {},
      qaAbortControllersRef: { current: new Map() },
      qaAnswerRenderMode: 'markdown',
      qaAttachments: [],
      qaConfigured: true,
      qaHistoryGenerationRef: { current: 1 },
      qaHistoryReadyWorkspaceRef: { current: item.workspaceId },
      qaInput: '',
      qaRagEnabled: true,
      qaReasoningEffort: 'off',
      qaRetrievalMode: 'single',
      qaRunningSessionIds: [],
      qaScopeDocumentsRef: { current: new Map() },
      qaScopeMode: 'current',
      qaScopePaperIds: [],
      selectedExcerpt: null,
      selectedQaSessionId: '',
      setQaAttachments() {},
      setQaDraftsBySessionId() {},
      setQaError() {},
      setQaInput() {},
      setQaRunningSessionIds() {},
      setRetrievalCitations() {},
      setRetrievalMaxRounds() {},
      setRetrievalRound() {},
      setRetrievalSteps() {},
      setRetrievalTrace() {},
      setSelectedQaSessionId() {},
      setStatusMessage() {},
      settings: {
        localRagEnabled: true,
        localRagTopK: 6,
        ragSourceMode: 'mineru-preferred',
        qaSourceMode: 'mineru-markdown',
        embeddingBaseUrl: 'https://embed.test/v1',
        embeddingModel: 'text-embedding-3-small',
        embeddingDimensions: null,
        embeddingRequestTimeoutSeconds: 30,
        embeddingBatchSize: 24,
        qaQueryRewriteEnabled: false,
        uiLanguage: 'zh-CN',
        qaMaxRounds: 3,
      },
      tabId: 'tab-1',
    };

    const documentApi = {
      blockReparse: { editCount: 0, effectiveBlocks: [] },
      loadCachedPdfDocumentText: async () => {
        loadPdfCalls += 1;
        return 'PDF text';
      },
      summaryBlockInputs,
    };
    const summaryApi = {
      loadMineruMarkdownForSummary: async () => {
        loadMineruCalls += 1;
        return 'Full 40 MB markdown text';
      },
    };
    const sessionsApi = {
      persistSessionToSqlite() {},
      removePlaceholderInLocalState() {},
      upsertSessionInLocalState() {},
    };

    let qaApi: any = null;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          React.createElement(mod.exports.QaHarness, {
            state,
            documentApi,
            summaryApi,
            sessionsApi,
            onApi: (next: any) => {
              qaApi = next;
            },
          }),
        );
      });

      const resolved = await qaApi.resolveQaRequest('Explain oblique shock relations');
      assert.equal(loadMineruCalls, 0, 'SQLite RAG ready path must skip loadMineruMarkdownForSummary');
      assert.equal(loadPdfCalls, 0, 'SQLite RAG ready path must skip loadCachedPdfDocumentText');
      assert.equal(resolveLocalRagCalls.length, 1);
      assert.equal(resolveLocalRagCalls[0].skipFullTextWhenReady, true);
      assert.equal(resolveLocalRagCalls[0].mineruDocumentText, '');
      assert.deepEqual(resolved.blocks, [], 'SQLite RAG path must not send 20,000 summaryBlockInputs over IPC');
      assert.match(resolved.documentText, /Supersonic flow/);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  } finally {
    dom.window.close();
    for (const [name, desc] of savedGlobals) {
      if (desc) Object.defineProperty(globalThis, name, desc);
      else Reflect.deleteProperty(globalThis, name);
    }
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = prevAct;
    Reflect.deleteProperty(globalThis, '__qaSlimControl');
  }
});
