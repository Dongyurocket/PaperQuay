import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, stop as stopEsbuild } from 'esbuild';
import type { PositionedMineruBlock, WorkspaceItem } from '../src/types/reader.ts';

test.after(stopEsbuild);

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);

const bundleResult = await build({
  stdin: {
    contents: `
      export {
        buildRagEmbeddingModelKey,
        cancelActiveRagIndexing,
        cancelEmbeddingRequest,
        embedRagChunks,
        embedRagText,
        prioritizeChunksForEmbedding,
        ragAttachChunkVectors,
        ragIndexDocumentLexical,
        setActiveReadingPriorityHint,
      } from './src/services/rag';
      export {
        clearPreparedRagDocumentCache,
        ensurePreparedSourceIndexed,
        extractLocalPdfDocumentText,
        resolveLocalRag,
      } from './src/services/localRag';
      export {
        rebuildSourceStaged,
        resetStagedRebuildStateForTests,
      } from './src/features/reader/ragStagedRebuild';
      export {
        indexLibraryPaperMineruSource,
      } from './src/features/reader/libraryRagIndexing';
      export {
        prepareReaderRagDocument,
        MINERU_RAG_EXTRACTOR_VERSION,
      } from './src/features/reader/readerRag';
      export {
        RAG_INDEX_STATUS_UPDATED_EVENT,
      } from './src/services/ragIndexStatus';
      export {
        applyRagIndexProgressEvent,
        formatRagIndexProgressPercent,
      } from './src/features/reader/chat/RagIndexProgressBanner';
    `,
    resolveDir: repoRoot,
    loader: 'ts',
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  external: ['react', 'react/*', 'react-dom', 'react-dom/*', 'lucide-react'],
  write: false,
  logLevel: 'silent',
});

const mod = { exports: {} as Record<string, any> };
new Function('require', 'module', 'exports', bundleResult.outputFiles[0].text)(
  require,
  mod,
  mod.exports,
);

const {
  buildRagEmbeddingModelKey,
  cancelActiveRagIndexing,
  clearPreparedRagDocumentCache,
  ensurePreparedSourceIndexed,
  extractLocalPdfDocumentText,
  prioritizeChunksForEmbedding,
  rebuildSourceStaged,
  resetStagedRebuildStateForTests,
  indexLibraryPaperMineruSource,
  resolveLocalRag,
  prepareReaderRagDocument,
  MINERU_RAG_EXTRACTOR_VERSION,
  RAG_INDEX_STATUS_UPDATED_EVENT,
  applyRagIndexProgressEvent,
  formatRagIndexProgressPercent,
  setActiveReadingPriorityHint,
} = mod.exports;

const EMBEDDING = {
  baseUrl: 'https://example.test/v1',
  apiKey: 'secret-key',
  model: 'text-embedding-3-small',
  dimensions: 4,
  timeoutSeconds: 30,
};

function makeItem(overrides: Partial<WorkspaceItem> = {}): WorkspaceItem {
  return {
    itemKey: overrides.itemKey ?? 'book-500p',
    workspaceId: overrides.workspaceId ?? 'native-library:book-500p',
    source: overrides.source ?? 'native-library',
    groupKey: overrides.groupKey ?? 'group-1',
    title: overrides.title ?? 'Long Aerospace Textbook',
    creators: overrides.creators ?? 'Author A',
    year: overrides.year ?? '2026',
    itemType: overrides.itemType ?? 'book',
    localPdfPath: overrides.localPdfPath ?? 'C:/papers/aerospace-textbook.pdf',
    ragEnabled: overrides.ragEnabled ?? true,
    ...overrides,
  };
}

function makeBlock(overrides: Partial<PositionedMineruBlock> = {}): PositionedMineruBlock {
  return {
    type: overrides.type ?? 'paragraph',
    blockId: overrides.blockId ?? 'p1-b0',
    pageIndex: overrides.pageIndex ?? 0,
    blockIndex: overrides.blockIndex ?? 0,
    content: overrides.content ?? {
      paragraph_content: [{ type: 'text', content: 'Rotorcraft aerodynamics vortex ring state.' }],
    },
    bbox: overrides.bbox ?? [100, 100, 500, 200],
    bboxCoordinateSystem: overrides.bboxCoordinateSystem ?? 'normalized-1000',
    bboxPageSize: overrides.bboxPageSize ?? [1000, 1000],
    ...overrides,
  };
}

function installBridge(handlers: Record<string, (args: any) => unknown>) {
  const calls: Array<{ command: string; args: any }> = [];
  const dispatchedEvents: Array<{ type: string; detail: any }> = [];
  const previousWindow = (globalThis as any).window;
  const previousCustomEvent = (globalThis as any).CustomEvent;

  class MockCustomEvent<T = unknown> {
    type: string;
    detail: T;
    constructor(type: string, init?: { detail?: T }) {
      this.type = type;
      this.detail = init?.detail as T;
    }
  }
  (globalThis as any).CustomEvent = MockCustomEvent;
  (globalThis as any).window = {
    dispatchEvent: (event: any) => {
      dispatchedEvents.push({ type: event?.type, detail: event?.detail });
      return true;
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    paperquay: {
      invoke: async (command: string, args: any) => {
        calls.push({ command, args });
        const handler = handlers[command];
        if (!handler) {
          throw new Error(`Unexpected IPC command: ${command}`);
        }
        return handler(args);
      },
    },
  };

  return {
    calls,
    dispatchedEvents,
    restore() {
      (globalThis as any).window = previousWindow;
      (globalThis as any).CustomEvent = previousCustomEvent;
    },
  };
}

// ===========================================================================
// (a) prioritizeChunksForEmbedding
// ===========================================================================

test('prioritizeChunksForEmbedding places prioritySectionId and nearest priorityPageIndex chunks first while preserving remaining order', () => {
  const chunks = [
    { chunkId: 'c0', chunkIndex: 0, pageIndex: 0, sectionId: 'sec-1', text: 'Intro' },
    { chunkId: 'c1', chunkIndex: 1, pageIndex: 1, sectionId: 'sec-1', text: 'Background' },
    { chunkId: 'c2', chunkIndex: 2, pageIndex: 8, sectionId: 'sec-2', text: 'Ch2 start' },
    { chunkId: 'c3', chunkIndex: 3, pageIndex: 9, sectionId: 'sec-2', text: 'Ch2 middle' },
    { chunkId: 'c4', chunkIndex: 4, pageIndex: 10, sectionId: 'sec-2', text: 'Ch2 end' },
    { chunkId: 'c5', chunkIndex: 5, pageIndex: 11, sectionId: 'sec-3', text: 'Ch3 start' },
    { chunkId: 'c6', chunkIndex: 6, pageIndex: 25, sectionId: 'sec-4', text: 'Ch4' },
  ];

  // 1. No hint -> exact original order.
  assert.deepEqual(
    prioritizeChunksForEmbedding(chunks).map((c: any) => c.chunkId),
    ['c0', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6'],
  );

  // 2. Explicit prioritySectionId -> matching section first in doc order, then remaining in doc order.
  assert.deepEqual(
    prioritizeChunksForEmbedding(chunks, { prioritySectionId: 'sec-2' }).map((c: any) => c.chunkId),
    ['c2', 'c3', 'c4', 'c0', 'c1', 'c5', 'c6'],
  );

  // 3. priorityPageIndex with sectionId -> nearest page in that section first, then remaining in doc order.
  const byPageWithSection = prioritizeChunksForEmbedding(chunks, {
    priorityPageIndex: 9,
  }).map((c: any) => c.chunkId);
  assert.equal(byPageWithSection[0], 'c3');
  assert.deepEqual(byPageWithSection.slice(0, 3), ['c3', 'c2', 'c4']);
  assert.equal(byPageWithSection[3], 'c5');
  assert.deepEqual(byPageWithSection.slice(4), ['c0', 'c1', 'c6']);

  // 4. Pure page-based chunks without sectionId -> exact page first, then ±2 window, then remaining doc order.
  const pageOnly = [0, 1, 2, 3, 4, 5, 6, 7, 8].map((pageIndex) => ({
    chunkId: `p${pageIndex}`,
    chunkIndex: pageIndex,
    pageIndex,
    sectionId: null,
    text: `Page ${pageIndex}`,
  }));
  assert.deepEqual(
    prioritizeChunksForEmbedding(pageOnly, { priorityPageIndex: 5 }).map((c: any) => c.chunkId),
    ['p5', 'p4', 'p6', 'p3', 'p7', 'p0', 'p1', 'p2', 'p8'],
  );
});

// ===========================================================================
// (b) Two-phase progressive indexing + content_hash reuse + AIMD 429 slowdown
// ===========================================================================

test('ensurePreparedSourceIndexed runs Phase 1 lexical -> skips reused chunks -> prioritizes -> AIMD 429 concurrent Phase 2 -> per-batch attach & progress -> ready', async () => {
  const chunks = Array.from({ length: 6 }, (_, index) => ({
    chunkId: `chunk-${index}`,
    chunkIndex: index,
    pageIndex: index * 2,
    sectionId: index >= 4 ? 'sec-active' : 'sec-earlier',
    text: `Detailed chapter text block number ${index}`,
  }));

  const callOrder: string[] = [];
  const attachedBatchChunkIds: string[][] = [];
  const embeddedBatchOrder: string[][] = [];
  let inFlightEmbeds = 0;
  let maxObservedConcurrency = 0;
  let rateLimitedOnce = false;
  let storedIndexedCount = 2; // chunk-0 and chunk-1 reused via content_hash

  const bridge = installBridge({
    rag_get_document_index_status: () => null,
    rag_index_document_lexical: ({ request }) => {
      callOrder.push('lexical');
      assert.equal(request.documentKey, 'book-two-phase');
      assert.equal(request.chunks.length, 6);
      return {
        status: 'pending',
        lexicalReadyAt: 1700000000100,
        totalChunkCount: 6,
        indexedChunkCount: 2,
        reusedChunkIds: ['chunk-0', 'chunk-1'],
        pendingChunkIds: ['chunk-2', 'chunk-3', 'chunk-4', 'chunk-5'],
      };
    },
    rag_embed_chunks: async ({ request }) => {
      const ids = request.chunks.map((c: any) => c.chunkId);
      callOrder.push(`embed:${ids.join(',')}`);
      inFlightEmbeds += 1;
      maxObservedConcurrency = Math.max(maxObservedConcurrency, inFlightEmbeds);
      try {
        await new Promise((resolve) => setTimeout(resolve, 12));
        if (!rateLimitedOnce && ids.includes('chunk-2')) {
          rateLimitedOnce = true;
          const err: any = new Error('HTTP 429 Too Many Requests');
          err.status = 429;
          err.retryAfterMs = 10;
          throw err;
        }
        embeddedBatchOrder.push(ids);
        return request.chunks.map((c: any) => ({ ...c, embedding: [0.1, 0.2, 0.3, 0.4] }));
      } finally {
        inFlightEmbeds -= 1;
      }
    },
    rag_attach_chunk_vectors: ({ request }) => {
      callOrder.push('attach');
      assert.equal(request.deferDocumentVectorRebuild, true);
      const ids = request.chunks.map((c: any) => c.chunkId);
      attachedBatchChunkIds.push(ids);
      storedIndexedCount += ids.length;
      return {
        status: 'pending',
        lexicalReadyAt: 1700000000100,
        totalChunkCount: 6,
        chunkCount: 6,
        indexedChunkCount: storedIndexedCount,
        embeddingDimension: 4,
        attachedChunkIds: ids,
        missingChunkIds: [],
      };
    },
    rag_finalize_document_index: ({ request }) => {
      callOrder.push('finalize');
      assert.equal(request.expectedChunkIds.length, 6);
      return {
        documentKey: 'book-two-phase',
        sourceType: 'mineru-markdown',
        status: 'ready',
        indexedChunkCount: 6,
        totalChunkCount: 6,
      };
    },
  });

  try {
    const result = await ensurePreparedSourceIndexed({
      documentKey: 'book-two-phase',
      title: 'Two Phase Book',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-2p',
      extractorVersion: MINERU_RAG_EXTRACTOR_VERSION,
      chunks,
      embedding: EMBEDDING,
      batchSize: 1,
      concurrency: 3,
      prioritySectionId: 'sec-active',
      priorityPageIndex: 10,
    });

    assert.equal(result.outcome, 'ready');
    assert.equal(callOrder[0], 'lexical', 'Phase 1 lexical must run before any embedding');
    assert.equal(callOrder.at(-1), 'finalize', 'finalize must run after all vector batches attach');

    // Reused chunks (chunk-0, chunk-1) must NEVER be sent to rag_embed_chunks.
    const allEmbeddedIds = embeddedBatchOrder.flat();
    assert.equal(allEmbeddedIds.includes('chunk-0'), false);
    assert.equal(allEmbeddedIds.includes('chunk-1'), false);
    assert.deepEqual([...allEmbeddedIds].sort(), ['chunk-2', 'chunk-3', 'chunk-4', 'chunk-5']);

    // Priority section chunks (chunk-5 at page 10, chunk-4 at page 8) dispatched BEFORE chunk-2/chunk-3.
    const embedCalls = callOrder.filter((entry) => entry.startsWith('embed:'));
    assert.equal(embedCalls[0], 'embed:chunk-5');
    assert.equal(embedCalls[1], 'embed:chunk-4');

    // Concurrent execution observed (>1 in-flight) and 429 triggered retry cleanly.
    assert.ok(maxObservedConcurrency >= 2, `expected concurrent embeds >= 2, got ${maxObservedConcurrency}`);
    assert.equal(rateLimitedOnce, true);

    // Every pending batch attached via rag_attach_chunk_vectors.
    assert.equal(attachedBatchChunkIds.length, 4);

    // Verify RAG_INDEX_STATUS_UPDATED_EVENT sequence: lexical-ready -> per-batch embedding -> ready.
    const ragEvents = bridge.dispatchedEvents
      .filter((event) => event.type === RAG_INDEX_STATUS_UPDATED_EVENT)
      .map((event) => event.detail);

    assert.equal(ragEvents[0]?.phase, 'lexical-ready');
    assert.equal(ragEvents[0]?.status, 'pending');
    assert.equal(ragEvents[0]?.lexicalReadyAt, 1700000000100);
    assert.equal(ragEvents[0]?.indexedChunkCount, 2);
    assert.equal(ragEvents[0]?.totalChunkCount, 6);
    assert.equal(ragEvents[0]?.reusedChunkCount, 2);

    const embeddingEvents = ragEvents.filter((evt) => evt.phase === 'embedding');
    assert.equal(embeddingEvents.length, 4);
    assert.deepEqual(
      embeddingEvents.map((evt) => evt.indexedChunkCount),
      [3, 4, 5, 6],
    );

    const finalEvent = ragEvents.at(-1);
    assert.equal(finalEvent?.status, 'ready');
    assert.equal(finalEvent?.phase, 'ready');
    assert.equal(finalEvent?.indexedChunkCount, 6);
    assert.equal(finalEvent?.totalChunkCount, 6);
  } finally {
    bridge.restore();
  }
});

// ===========================================================================
// (c) Aborting mid-index immediately cancels all active requestIds in main
// ===========================================================================

test('aborting ensurePreparedSourceIndexed mid-index immediately calls ai_cancel_embedding for every active requestId', async () => {
  const controller = new AbortController();
  const startedRequestIds: string[] = [];
  const cancelledRequestIds: string[] = [];
  const pendingResolvers: Array<() => void> = [];

  const bridge = installBridge({
    rag_get_document_index_status: () => null,
    rag_index_document_lexical: ({ request }) => ({
      status: 'pending',
      lexicalReadyAt: 1700000000200,
      totalChunkCount: request.chunks.length,
      indexedChunkCount: 0,
      reusedChunkIds: [],
      pendingChunkIds: request.chunks.map((c: any) => c.chunkId),
    }),
    rag_embed_chunks: (args) => {
      const requestId = args.requestId ?? args.request?.requestId;
      assert.ok(typeof requestId === 'string' && requestId.length > 0, 'embed call must carry requestId');
      startedRequestIds.push(requestId);
      return new Promise((resolve) => {
        pendingResolvers.push(() => resolve([]));
        if (startedRequestIds.length === 2) {
          controller.abort();
        }
      });
    },
    ai_cancel_embedding: ({ requestId }) => {
      cancelledRequestIds.push(requestId);
      return { cancelled: true };
    },
    rag_report_document_index_failure: () => {
      throw new Error('must NOT report failure on abort');
    },
    rag_finalize_document_index: () => {
      throw new Error('must NOT finalize on abort');
    },
  });

  try {
    const chunks = [0, 1, 2, 3].map((idx) => ({
      chunkId: `abort-c-${idx}`,
      chunkIndex: idx,
      pageIndex: idx,
      text: `Chunk text ${idx}`,
    }));

    await assert.rejects(
      () =>
        ensurePreparedSourceIndexed({
          documentKey: 'book-abort-cancel',
          title: 'Abort Book',
          sourceType: 'mineru-markdown',
          sourceSignature: 'sig-abort',
          chunks,
          embedding: EMBEDDING,
          batchSize: 1,
          concurrency: 2,
          signal: controller.signal,
        }),
      (err: any) => err?.name === 'AbortError',
    );

    for (const release of pendingResolvers) release();
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.equal(startedRequestIds.length, 2, 'two concurrent batches should have started before abort');
    assert.deepEqual(
      [...new Set(cancelledRequestIds)].sort(),
      [...startedRequestIds].sort(),
      'every active requestId must receive ai_cancel_embedding immediately on abort',
    );
    assert.equal(
      bridge.calls.some((call) => call.command === 'rag_report_document_index_failure'),
      false,
    );
  } finally {
    bridge.restore();
  }
});

test('cancelActiveRagIndexing cancels in-flight indexing and staged rebuild by documentKey and invokes ai_cancel_embedding', async () => {
  resetStagedRebuildStateForTests();
  const cancelledIds: string[] = [];
  let releaseEmbed: (() => void) | null = null;

  const bridge = installBridge({
    rag_prepare_staged_rebuild: () => ({ stagedChunkIds: [] }),
    rag_stage_reused_chunks: ({ request }) => ({
      stagedChunkIds: [],
      missingChunkIds: request.chunks.map((c: any) => c.chunkId),
    }),
    rag_embed_chunks: (args) => {
      assert.ok(args.requestId, 'staged rebuild must attach requestId');
      return new Promise((resolve) => {
        releaseEmbed = () => resolve([]);
        setTimeout(() => {
          const cancelled = cancelActiveRagIndexing('doc-ui-cancel');
          assert.equal(cancelled, true);
        }, 5);
      });
    },
    ai_cancel_embedding: ({ requestId }) => {
      cancelledIds.push(requestId);
      return { cancelled: true };
    },
  });

  try {
    await assert.rejects(
      () =>
        rebuildSourceStaged({
          documentKey: 'doc-ui-cancel',
          title: 'Cancelable Staged Doc',
          sourceType: 'mineru-markdown',
          sourceSignature: 'sig-ui-cancel',
          extractorVersion: MINERU_RAG_EXTRACTOR_VERSION,
          chunks: [{ chunkId: 's-1', chunkIndex: 0, pageIndex: 0, text: 'Staged chunk body' }],
          embedding: EMBEDDING,
          batchSize: 2,
          concurrency: 2,
        }),
      (err: any) => err?.name === 'AbortError',
    );
    releaseEmbed?.();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(cancelledIds.length, 1);
  } finally {
    bridge.restore();
    resetStagedRebuildStateForTests();
  }
});

// ===========================================================================
// (d) Lexical-ready document immediately searchable via resolveLocalRag
// ===========================================================================

test('resolveLocalRag searches a lexical-ready pending document immediately via FTS without waiting for Phase 2 vectors, while respecting ADR-0003', async () => {
  clearPreparedRagDocumentCache();
  const modelKey = buildRagEmbeddingModelKey(EMBEDDING);
  const paper = makeItem({ itemKey: 'book-lexical-ready', workspaceId: 'book-lexical-ready' });
  const blocks = [
    makeBlock({
      blockId: 'p12-b1',
      pageIndex: 11,
      content: {
        paragraph_content: [
          { type: 'text', content: 'Vortex ring state onset occurs during steep descent.' },
        ],
      },
    }),
  ];
  const prepared = prepareReaderRagDocument({
    item: paper,
    settings: { ragSourceMode: 'mineru-markdown' },
    mineruBlocks: blocks,
    mineruDocumentText: 'Vortex ring state onset occurs during steep descent.',
    pdfDocumentText: '',
  });
  const sourceSignature = prepared.sources[0].sourceSignature;

  let retrieveArgs: any = null;
  const bridge = installBridge({
    rag_get_document_index_status: () => ({
      documentKey: prepared.documentKey,
      sourceType: 'mineru-markdown',
      sourceSignature,
      embeddingModelKey: modelKey,
      embeddingDimension: 0,
      totalChunkCount: prepared.sources[0].chunks.length,
      chunkCount: prepared.sources[0].chunks.length,
      indexedChunkCount: 0,
      indexedAt: 1700000000300,
      lexicalReadyAt: 1700000000300,
      status: 'pending',
      extractorVersion: MINERU_RAG_EXTRACTOR_VERSION,
    }),
    rag_embed_chunks: () => {
      throw new Error('must NOT block on Phase 2 rag_embed_chunks when lexicalReadyAt is set');
    },
    rag_embed_text: () => {
      throw new Error('must NOT call rag_embed_text when only lexical-ready sources exist');
    },
    rag_retrieve_document_chunks: ({ request }) => {
      retrieveArgs = request;
      return {
        results: [
          {
            documentKey: prepared.documentKey,
            chunkId: prepared.sources[0].chunks[0].chunkId,
            sourceType: 'mineru-markdown',
            pageIndex: 11,
            blockId: 'p12-b1',
            text: 'Vortex ring state onset occurs during steep descent.',
            score: 0.05,
            ftsRank: -5.2,
            channels: ['fts'],
          },
        ],
        ftsStatus: 'searched',
        ftsHitCount: 1,
      };
    },
  });

  try {
    const resolved = await resolveLocalRag({
      item: paper,
      settings: {
        localRagEnabled: true,
        localRagTopK: 6,
        ragSourceMode: 'mineru-markdown',
        embeddingBatchSize: 24,
        ragEmbeddingConcurrency: 3,
      },
      embedding: EMBEDDING,
      question: 'vortex ring state descent',
      mineruBlocks: blocks,
      mineruDocumentText: 'Vortex ring state onset occurs during steep descent.',
      pdfDocumentText: '',
    });

    assert.equal(resolved.kind, 'retrieved');
    if (resolved.kind !== 'retrieved') return;
    assert.equal(resolved.ftsHitCount, 1);
    assert.deepEqual(retrieveArgs?.queryEmbedding, []);
    assert.match(resolved.documentText, /Vortex ring state onset/);

    // ADR-0003: ragEnabled === false MUST remain strictly excluded with zero IPC calls.
    const callsBeforeExcluded = bridge.calls.length;
    const excluded = await resolveLocalRag({
      item: { ...paper, ragEnabled: false },
      settings: {
        localRagEnabled: true,
        localRagTopK: 6,
        ragSourceMode: 'mineru-markdown',
        embeddingBatchSize: 24,
      },
      embedding: EMBEDDING,
      question: 'vortex ring state descent',
      mineruBlocks: blocks,
      mineruDocumentText: 'Vortex ring state onset occurs during steep descent.',
      pdfDocumentText: '',
    });
    assert.deepEqual(excluded, { kind: 'excluded' });
    assert.equal(bridge.calls.length, callsBeforeExcluded);
  } finally {
    bridge.restore();
    clearPreparedRagDocumentCache();
  }
});

// ===========================================================================
// (e) Streaming PDF extraction (>64 MiB) + UI progress reducer helpers
// ===========================================================================

test('extractLocalPdfDocumentText streams paged text via pdf_extract_text_pages without calling read_binary_file_base64', async () => {
  const pageRequests: Array<{ startPage?: number; maxPages?: number }> = [];
  const bridge = installBridge({
    pdf_extract_text_pages: (args) => {
      pageRequests.push({ startPage: args.startPage, maxPages: args.maxPages });
      if (args.startPage === 1) {
        return {
          pageCount: 4,
          startPage: 1,
          endPage: 2,
          hasMore: true,
          pages: [
            { pageNumber: 1, text: 'Chapter 1 Momentum Theory', charCount: 25 },
            { pageNumber: 2, text: 'Blade Element Analysis', charCount: 22 },
          ],
        };
      }
      return {
        pageCount: 4,
        startPage: 3,
        endPage: 4,
        hasMore: false,
        pages: [
          { pageNumber: 3, text: '   ', charCount: 0 },
          { pageNumber: 4, text: 'Chapter 2 Hover Performance', charCount: 27 },
        ],
      };
    },
  });

  try {
    const text = await extractLocalPdfDocumentText('C:/papers/huge-120mb-book.pdf', {
      batchPages: 2,
    });
    assert.equal(pageRequests.length, 2);
    assert.deepEqual(pageRequests, [
      { startPage: 1, maxPages: 2 },
      { startPage: 3, maxPages: 2 },
    ]);
    assert.equal(
      text,
      '# Page 1\nChapter 1 Momentum Theory\n\n# Page 2\nBlade Element Analysis\n\n# Page 4\nChapter 2 Hover Performance',
    );
    assert.equal(
      bridge.calls.some((call) => call.command === 'read_binary_file_base64'),
      false,
    );
  } finally {
    bridge.restore();
  }
});

test('RagIndexProgressBanner reducer tracks lexical-ready, per-batch embedding progress, key filtering, and terminal clearing', () => {
  setActiveReadingPriorityHint('paper-1', { priorityPageIndex: 12 });
  setActiveReadingPriorityHint('paper-1', null);

  let state = applyRagIndexProgressEvent(
    null,
    {
      documentKey: 'native-library:paper-1',
      status: 'pending',
      title: 'Aero Textbook',
      sourceType: 'mineru-markdown',
      phase: 'lexical-ready',
      lexicalReadyAt: 1700000000500,
      indexedChunkCount: 10,
      totalChunkCount: 100,
      reusedChunkCount: 10,
    },
    'paper-1',
  );
  assert.ok(state);
  assert.equal(state.phase, 'lexical-ready');
  assert.equal(state.indexedChunkCount, 10);
  assert.equal(state.totalChunkCount, 100);
  assert.equal(formatRagIndexProgressPercent(state.indexedChunkCount, state.totalChunkCount), 10);

  // Unrelated document event must be ignored when filtered to paper-1.
  const ignored = applyRagIndexProgressEvent(
    state,
    {
      documentKey: 'paper-other',
      status: 'ready',
    },
    'paper-1',
  );
  assert.equal(ignored, state);

  // Per-batch embedding update preserves lexicalReadyAt and advances chunk counts.
  state = applyRagIndexProgressEvent(
    state,
    {
      documentKey: 'paper-1',
      status: 'pending',
      phase: 'embedding',
      indexedChunkCount: 55,
      totalChunkCount: 100,
    },
    'paper-1',
  );
  assert.ok(state);
  assert.equal(state.lexicalReadyAt, 1700000000500);
  assert.equal(state.indexedChunkCount, 55);
  assert.equal(formatRagIndexProgressPercent(state.indexedChunkCount, state.totalChunkCount), 55);

  // Ready clears the live progress banner.
  state = applyRagIndexProgressEvent(
    state,
    {
      documentKey: 'paper-1',
      status: 'ready',
      phase: 'ready',
      indexedChunkCount: 100,
      totalChunkCount: 100,
    },
    'paper-1',
  );
  assert.equal(state, null);
});

// ===========================================================================
// (f) libraryRagIndexing: signal + ragEmbeddingConcurrency + streaming pdf-text
// ===========================================================================

test('indexLibraryPaperMineruSource forwards signal & ragEmbeddingConcurrency and streams pdf-text via pdf_extract_text_pages', async () => {
  const l = (zh: string) => zh;
  const paper = makeItem({
    itemKey: 'paper-lib-stream',
    workspaceId: 'native-library:paper-lib-stream',
    localPdfPath: 'C:/papers/huge-180mb-thesis.pdf',
  });

  // 1. Streaming pdf-text path + ragEmbeddingConcurrency forwarding (max in-flight capped at 1)
  let currentInFlight = 0;
  let maxObservedInFlight = 0;
  const pageCalls: number[] = [];

  const bridge1 = installBridge({
    read_mineru_repair_patch: () => ({ patch: null, sourceSignature: '' }),
    read_parse_edits: () => ({ version: 1, updatedAt: '', blocks: {} }),
    read_text_file_if_exists: () => null,
    pdf_extract_text_pages: (args) => {
      pageCalls.push(args.startPage ?? 1);
      return {
        pageCount: 2,
        startPage: 1,
        endPage: 2,
        hasMore: false,
        pages: [
          { pageNumber: 1, text: 'First long chapter paragraph '.repeat(25), charCount: 725 },
          { pageNumber: 2, text: 'Second long chapter paragraph '.repeat(25), charCount: 750 },
        ],
      };
    },
    rag_get_document_index_status: () => null,
    rag_index_document_lexical: ({ request }) => ({
      status: 'pending',
      lexicalReadyAt: Date.now(),
      totalChunkCount: request.chunks.length,
      indexedChunkCount: 0,
      reusedChunkIds: [],
      pendingChunkIds: request.chunks.map((c: any) => c.chunkId),
    }),
    rag_embed_chunks: async ({ request }) => {
      currentInFlight += 1;
      maxObservedInFlight = Math.max(maxObservedInFlight, currentInFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      currentInFlight -= 1;
      return request.chunks.map((c: any) => ({ ...c, embedding: [0.1, 0.2, 0.3, 0.4] }));
    },
    rag_attach_chunk_vectors: ({ request }) => ({
      status: 'pending',
      lexicalReadyAt: Date.now(),
      totalChunkCount: request.totalChunkCount ?? request.chunks.length,
      indexedChunkCount: request.chunks.length,
      attachedChunkIds: request.chunks.map((c: any) => c.chunkId),
      missingChunkIds: [],
    }),
    rag_finalize_document_index: () => ({ status: 'ready' }),
  });

  try {
    const res = await indexLibraryPaperMineruSource({
      item: paper,
      settings: {
        localRagEnabled: true,
        ragSourceMode: 'pdf-text',
        embeddingBaseUrl: EMBEDDING.baseUrl,
        embeddingModel: EMBEDDING.model,
        embeddingDimensions: EMBEDDING.dimensions,
        embeddingRequestTimeoutSeconds: EMBEDDING.timeoutSeconds,
        embeddingBatchSize: 1,
        ragEmbeddingConcurrency: 1,
        mineruCacheDir: '',
      },
      embeddingApiKey: EMBEDDING.apiKey,
      force: true,
      l,
    });

    assert.deepEqual(res, { outcome: 'indexed' });
    assert.deepEqual(pageCalls, [1]);
    assert.equal(maxObservedInFlight, 1, 'must honor settings.ragEmbeddingConcurrency = 1');
    assert.equal(
      bridge1.calls.some((call) => call.command === 'read_binary_file_base64'),
      false,
      'must not touch 64 MiB read_binary_file_base64 when desktop streaming bridge is available',
    );
  } finally {
    bridge1.restore();
  }

  // 2. Forwarding AbortSignal cancels active embedding request in main process
  const controller = new AbortController();
  const cancelledIds: string[] = [];
  let releasePending: (() => void) | null = null;
  const bridge2 = installBridge({
    read_mineru_repair_patch: () => ({ patch: null, sourceSignature: '' }),
    read_parse_edits: () => ({ version: 1, updatedAt: '', blocks: {} }),
    read_text_file_if_exists: () => null,
    rag_get_document_index_status: () => null,
    rag_index_document_lexical: ({ request }) => ({
      status: 'pending',
      lexicalReadyAt: Date.now(),
      totalChunkCount: request.chunks.length,
      indexedChunkCount: 0,
      reusedChunkIds: [],
      pendingChunkIds: request.chunks.map((c: any) => c.chunkId),
    }),
    rag_embed_chunks: () =>
      new Promise((resolve) => {
        releasePending = () => resolve([]);
        setTimeout(() => controller.abort(), 5);
      }),
    ai_cancel_embedding: ({ requestId }) => {
      cancelledIds.push(requestId);
      return { cancelled: true };
    },
  });

  try {
    await assert.rejects(
      () =>
        indexLibraryPaperMineruSource({
          item: paper,
          settings: {
            localRagEnabled: true,
            ragSourceMode: 'mineru-markdown',
            embeddingBaseUrl: EMBEDDING.baseUrl,
            embeddingModel: EMBEDDING.model,
            embeddingDimensions: EMBEDDING.dimensions,
            embeddingRequestTimeoutSeconds: EMBEDDING.timeoutSeconds,
            embeddingBatchSize: 2,
            ragEmbeddingConcurrency: 2,
            mineruCacheDir: '',
          },
          embeddingApiKey: EMBEDDING.apiKey,
          blocks: [makeBlock({ blockId: 'p1-b1', pageIndex: 0 })],
          markdownText: 'Rotorcraft aerodynamics vortex ring state.',
          signal: controller.signal,
          force: true,
          l,
        }),
      (err: any) => err?.name === 'AbortError',
    );
    releasePending?.();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(cancelledIds.length, 1, 'signal abort must trigger ai_cancel_embedding');
  } finally {
    bridge2.restore();
  }
});
