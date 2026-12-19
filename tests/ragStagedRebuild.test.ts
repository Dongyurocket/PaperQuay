import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { build, stop as stopEsbuild } from 'esbuild';

test.after(stopEsbuild);

const require = createRequire(import.meta.url);
const { createRagStore } = require('../electron/backend/ragStore.cjs');
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');

const rendererBundle = await build({
  stdin: {
    contents: `
      export {
        rebuildSourceStaged,
        resetStagedRebuildStateForTests,
      } from './src/features/reader/ragStagedRebuild';
      export { ensurePreparedSourceIndexed } from './src/services/localRag';
      export { buildRagEmbeddingModelKey } from './src/services/rag';
    `,
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
  logLevel: 'silent',
});
const rendererCompiled = { exports: {} as Record<string, any> };
new Function('require', 'module', 'exports', rendererBundle.outputFiles[0].text)(
  require,
  rendererCompiled,
  rendererCompiled.exports,
);
const {
  rebuildSourceStaged,
  resetStagedRebuildStateForTests,
  ensurePreparedSourceIndexed,
  buildRagEmbeddingModelKey,
} = rendererCompiled.exports;

const RENDERER_EMBEDDING = {
  baseUrl: 'https://example.test/v1',
  apiKey: 'test-key',
  model: 'embed-model',
  dimensions: 4,
  timeoutSeconds: 30,
};

function installRendererBridge(handlers: Record<string, (args: any) => unknown>) {
  const calls: Array<{ command: string; args: any }> = [];
  const dispatchedEvents: Array<{ type: string; detail: any }> = [];
  const previousWindow = (globalThis as any).window;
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
        if (!handler) throw new Error(`Unexpected IPC command: ${command}`);
        return handler(args);
      },
    },
  };
  return {
    calls,
    dispatchedEvents,
    restore() {
      (globalThis as any).window = previousWindow;
    },
  };
}

function createStore() {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'paperquay-rag-staged-'));
  const store = createRagStore({ ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite') });
  return { dataDir, store };
}

function chunk(chunkId: string, index: number, text: string, embedding: number[]) {
  return { chunkId, chunkIndex: index, pageIndex: 0, text, embedding };
}

const BASE = {
  documentKey: 'doc-1',
  title: 'Doc',
  sourceType: 'mineru-markdown',
  embeddingModelKey: 'model-a',
};

function seedReady(store: ReturnType<typeof createStore>['store']) {
  store.indexDocument({
    ...BASE,
    sourceSignature: 'sig-old',
    extractorVersion: 'mineru-chunks-v2',
    totalChunkCount: 2,
    chunks: [
      chunk('c-1', 0, 'same text', [1, 0, 0, 0]),
      chunk('c-2', 1, 'changed text', [0, 1, 0, 0]),
    ],
  });
  const status = store.getDocumentIndexStatus({ documentKey: 'doc-1', sourceType: 'mineru-markdown' });
  assert.equal(status.status, 'ready');
  assert.equal(status.extractorVersion, 'mineru-chunks-v2');
}

test('staged rebuild reuses unchanged vectors and swaps atomically', () => {
  const { dataDir, store } = createStore();

  try {
    seedReady(store);

    const prepared = store.prepareStagedRebuild({
      ...BASE,
      sourceSignature: 'sig-new',
      extractorVersion: 'mineru-chunks-v3',
      totalChunkCount: 2,
    });
    assert.deepEqual(prepared.stagedChunkIds, []);

    const reused = store.stageReusedChunks({
      documentKey: 'doc-1',
      sourceType: 'mineru-markdown',
      embeddingModelKey: 'model-a',
      chunks: [
        { chunkId: 'c-1', chunkIndex: 0, pageIndex: 0, text: 'same text' },
        { chunkId: 'c-2', chunkIndex: 1, pageIndex: 0, text: 'new text' },
      ],
    });
    assert.deepEqual(reused.stagedChunkIds, ['c-1']);
    assert.deepEqual(reused.missingChunkIds, ['c-2']);

    store.stageEmbeddedChunks({
      documentKey: 'doc-1',
      sourceType: 'mineru-markdown',
      chunks: [chunk('c-2', 1, 'new text', [0, 0, 1, 0])],
    });

    // 提交前旧索引仍可检索。
    const beforeSwap = store.retrieveDocumentChunks({
      documentKey: 'doc-1',
      sourceType: 'mineru-markdown',
      embeddingModelKey: 'model-a',
      sourceSignature: 'sig-old',
      queryEmbedding: [1, 0, 0, 0],
      queryText: 'same text',
      topK: 5,
    });
    assert.equal(beforeSwap[0]?.chunkId, 'c-1');

    const status = store.commitStagedRebuild({
      ...BASE,
      sourceSignature: 'sig-new',
      extractorVersion: 'mineru-chunks-v3',
      totalChunkCount: 2,
    });
    assert.equal(status.status, 'ready');
    assert.equal(status.sourceSignature, 'sig-new');
    assert.equal(status.extractorVersion, 'mineru-chunks-v3');
    assert.equal(status.indexedChunkCount, 2);

    // 旧签名的行已被删除，新签名下复用的向量仍然命中「same text」。
    assert.equal(
      store.retrieveDocumentChunks({
        documentKey: 'doc-1',
        sourceType: 'mineru-markdown',
        embeddingModelKey: 'model-a',
        sourceSignature: 'sig-old',
        queryEmbedding: [1, 0, 0, 0],
        queryText: 'same text',
        topK: 5,
      }).length,
      0,
    );
    const results = store.retrieveDocumentChunks({
      documentKey: 'doc-1',
      sourceType: 'mineru-markdown',
      embeddingModelKey: 'model-a',
      sourceSignature: 'sig-new',
      queryEmbedding: [1, 0, 0, 0],
      queryText: 'same text',
      topK: 5,
    });
    assert.equal(results[0]?.chunkId, 'c-1');

    // 暂存已清空。
    assert.deepEqual(
      store.prepareStagedRebuild({
        ...BASE,
        sourceSignature: 'sig-new',
        extractorVersion: 'mineru-chunks-v3',
        totalChunkCount: 2,
      }).stagedChunkIds,
      [],
    );
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('failed or incomplete staged rebuild keeps the old index intact', () => {
  const { dataDir, store } = createStore();

  try {
    seedReady(store);

    store.prepareStagedRebuild({
      ...BASE,
      sourceSignature: 'sig-new',
      extractorVersion: 'mineru-chunks-v3',
      totalChunkCount: 2,
    });
    store.stageEmbeddedChunks({
      documentKey: 'doc-1',
      sourceType: 'mineru-markdown',
      chunks: [chunk('c-1', 0, 'same text', [1, 0, 0, 0])],
    });

    assert.throws(() =>
      store.commitStagedRebuild({
        ...BASE,
        sourceSignature: 'sig-new',
        extractorVersion: 'mineru-chunks-v3',
        totalChunkCount: 2,
      }),
    );

    const status = store.getDocumentIndexStatus({ documentKey: 'doc-1', sourceType: 'mineru-markdown' });
    assert.equal(status.status, 'ready');
    assert.equal(status.sourceSignature, 'sig-old');
    assert.equal(status.indexedChunkCount, 2);

    store.failStagedRebuild({
      documentKey: 'doc-1',
      sourceType: 'mineru-markdown',
      errorMessage: 'Embedding HTTP 402',
    });
    const failed = store.getDocumentIndexStatus({ documentKey: 'doc-1', sourceType: 'mineru-markdown' });
    assert.equal(failed.status, 'ready');
    assert.equal(failed.rebuildError, 'Embedding HTTP 402');

    // 暂存仍在，可以续跑。
    const resumed = store.prepareStagedRebuild({
      ...BASE,
      sourceSignature: 'sig-new',
      extractorVersion: 'mineru-chunks-v3',
      totalChunkCount: 2,
    });
    assert.deepEqual(resumed.stagedChunkIds, ['c-1']);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('staging is discarded when the signature or model changes', () => {
  const { dataDir, store } = createStore();

  try {
    seedReady(store);

    store.prepareStagedRebuild({
      ...BASE,
      sourceSignature: 'sig-new',
      extractorVersion: 'mineru-chunks-v3',
      totalChunkCount: 2,
    });
    store.stageEmbeddedChunks({
      documentKey: 'doc-1',
      sourceType: 'mineru-markdown',
      chunks: [chunk('c-1', 0, 'same text', [1, 0, 0, 0])],
    });

    const reprepared = store.prepareStagedRebuild({
      ...BASE,
      sourceSignature: 'sig-newer',
      extractorVersion: 'mineru-chunks-v3',
      totalChunkCount: 2,
    });
    assert.deepEqual(reprepared.stagedChunkIds, []);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('compactStorage keeps all vectors reachable', () => {
  const { dataDir, store } = createStore();

  try {
    seedReady(store);
    const before = store.storageStats();
    assert.ok(before.fileBytes > 0);

    const result = store.compactStorage();
    assert.ok(result.afterBytes > 0);

    const readOnly = new DatabaseSync(path.join(dataDir, 'paperquay-rag.sqlite'), { readOnly: true });
    const vectorSql = readOnly
      .prepare("SELECT sql FROM sqlite_master WHERE name = 'rag_vec_4'")
      .get()?.sql ?? '';
    readOnly.close();
    assert.match(vectorSql, /chunk_size=128/);

    const results = store.retrieveDocumentChunks({
      documentKey: 'doc-1',
      sourceType: 'mineru-markdown',
      embeddingModelKey: 'model-a',
      sourceSignature: 'sig-old',
      queryEmbedding: [1, 0, 0, 0],
      queryText: 'same text',
      topK: 5,
    });
    assert.equal(results[0]?.chunkId, 'c-1');
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('rebuildSourceStaged reuses unchanged chunks and embeds remaining chunks in batches', async () => {
  resetStagedRebuildStateForTests();
  const embedBatchSizes: number[] = [];
  const stagedBatchIds: string[][] = [];
  let committedExpectedIds: string[] = [];

  const bridge = installRendererBridge({
    rag_prepare_staged_rebuild: () => ({ stagedChunkIds: ['c-0'] }),
    rag_stage_reused_chunks: ({ request }) => {
      const reused = request.chunks
        .filter((item: any) => item.chunkId === 'c-1')
        .map((item: any) => item.chunkId);
      return {
        stagedChunkIds: reused,
        missingChunkIds: request.chunks
          .filter((item: any) => item.chunkId !== 'c-1')
          .map((item: any) => item.chunkId),
      };
    },
    rag_embed_chunks: ({ request }) => {
      embedBatchSizes.push(request.chunks.length);
      return request.chunks.map((item: any) => ({ ...item, embedding: [1, 0, 0, 0] }));
    },
    rag_stage_embedded_chunks: ({ request }) => {
      const ids = request.chunks.map((item: any) => item.chunkId);
      stagedBatchIds.push(ids);
      return { stagedChunkIds: ids };
    },
    rag_commit_staged_rebuild: ({ request }) => {
      committedExpectedIds = request.expectedChunkIds;
      return { status: 'ready' };
    },
  });

  try {
    const chunks = Array.from({ length: 5 }, (_, idx) => ({
      chunkId: `c-${idx}`,
      chunkIndex: idx,
      pageIndex: 0,
      text: `chunk body ${idx}`,
    }));

    const result = await rebuildSourceStaged({
      documentKey: 'doc-batch',
      title: 'Batch Doc',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-new',
      extractorVersion: 'mineru-chunks-v6',
      chunks,
      embedding: RENDERER_EMBEDDING,
      batchSize: 2,
    });

    assert.deepEqual(result, { outcome: 'ready' });
    // c-0 already staged, c-1 reused -> remaining c-2, c-3, c-4 embedded in batches of [2, 1].
    assert.deepEqual(embedBatchSizes, [2, 1]);
    assert.deepEqual(stagedBatchIds, [['c-2', 'c-3'], ['c-4']]);
    assert.deepEqual(committedExpectedIds, ['c-0', 'c-1', 'c-2', 'c-3', 'c-4']);
    assert.equal(
      bridge.calls.some((entry) => entry.command === 'rag_fail_staged_rebuild' || entry.command === 'rag_discard_staged_rebuild'),
      false,
    );
  } finally {
    bridge.restore();
    resetStagedRebuildStateForTests();
  }
});

test('rebuildSourceStaged aborts cleanly without failing or committing when signal fires mid-embed', async () => {
  resetStagedRebuildStateForTests();
  const controller = new AbortController();
  let releaseEmbed: (() => void) | null = null;

  const bridge = installRendererBridge({
    rag_prepare_staged_rebuild: () => ({ stagedChunkIds: [] }),
    rag_stage_reused_chunks: ({ request }) => ({
      stagedChunkIds: [],
      missingChunkIds: request.chunks.map((item: any) => item.chunkId),
    }),
    rag_embed_chunks: () => new Promise((resolve) => {
      releaseEmbed = () => resolve([]);
      controller.abort();
    }),
  });

  try {
    await assert.rejects(
      () =>
        rebuildSourceStaged({
          documentKey: 'doc-abort',
          title: 'Abort Doc',
          sourceType: 'mineru-markdown',
          sourceSignature: 'sig-abort',
          extractorVersion: null,
          chunks: [{ chunkId: 'c-1', chunkIndex: 0, pageIndex: 0, text: 'hello' }],
          embedding: RENDERER_EMBEDDING,
          batchSize: 2,
          signal: controller.signal,
        }),
      (error: any) => error?.name === 'AbortError',
    );
    releaseEmbed?.();
    assert.equal(bridge.calls.some((entry) => entry.command === 'rag_fail_staged_rebuild'), false);
    assert.equal(bridge.calls.some((entry) => entry.command === 'rag_commit_staged_rebuild'), false);
  } finally {
    bridge.restore();
    resetStagedRebuildStateForTests();
  }
});

test('rebuildSourceStaged catches concurrent rag_index_excluded, discards staging without recording failure, and propagates excluded outcome', async () => {
  resetStagedRebuildStateForTests();
  const modelKey = buildRagEmbeddingModelKey(RENDERER_EMBEDDING);

  const bridge = installRendererBridge({
    rag_get_document_index_status: () => ({
      documentKey: 'doc-excl',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-old',
      embeddingModelKey: modelKey,
      embeddingDimension: 4,
      totalChunkCount: 1,
      chunkCount: 1,
      indexedChunkCount: 1,
      indexedAt: 1,
      status: 'ready',
      lastError: null,
    }),
    rag_prepare_staged_rebuild: () => ({ stagedChunkIds: [] }),
    rag_stage_reused_chunks: () => ({ stagedChunkIds: [], missingChunkIds: ['c-1'] }),
    rag_embed_chunks: ({ request }) => request.chunks.map((item: any) => ({ ...item, embedding: [1, 0, 0, 0] })),
    rag_stage_embedded_chunks: () => {
      throw new Error("Error invoking remote method 'rag_stage_embedded_chunks': Error: rag_index_excluded");
    },
    rag_discard_staged_rebuild: () => ({ ok: true }),
    rag_fail_staged_rebuild: () => {
      throw new Error('rag_fail_staged_rebuild must NOT be called for rag_index_excluded');
    },
  });

  try {
    const result = await rebuildSourceStaged({
      documentKey: 'doc-excl',
      title: 'Excluded Doc',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-new',
      extractorVersion: 'mineru-chunks-v6',
      chunks: [{ chunkId: 'c-1', chunkIndex: 0, pageIndex: 0, text: 'updated' }],
      embedding: RENDERER_EMBEDDING,
      batchSize: 2,
      recordFailure: true,
    });

    assert.deepEqual(result, { outcome: 'excluded' });
    const discardCalls = bridge.calls.filter((entry) => entry.command === 'rag_discard_staged_rebuild');
    assert.equal(discardCalls.length, 1);
    assert.deepEqual(discardCalls[0].args, {
      request: { documentKey: 'doc-excl', sourceType: 'mineru-markdown' },
    });
    assert.equal(bridge.calls.some((entry) => entry.command === 'rag_fail_staged_rebuild'), false);
    assert.ok(
      bridge.dispatchedEvents.some((evt) => evt.detail?.documentKey === 'doc-excl' && evt.detail?.status === 'excluded'),
      'should emit excluded status event',
    );

    // Ensure caller ensurePreparedSourceIndexed propagates { outcome: 'excluded' } instead of 'ready'.
    const ensured = await ensurePreparedSourceIndexed({
      documentKey: 'doc-excl',
      title: 'Excluded Doc',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-new',
      extractorVersion: 'mineru-chunks-v6',
      chunks: [{ chunkId: 'c-1', chunkIndex: 0, pageIndex: 0, text: 'updated' }],
      embedding: RENDERER_EMBEDDING,
      batchSize: 2,
    });
    assert.deepEqual(ensured, { outcome: 'excluded' });
  } finally {
    bridge.restore();
    resetStagedRebuildStateForTests();
  }
});

test('rebuildSourceStaged swallows best-effort discard failure and still returns excluded', async () => {
  resetStagedRebuildStateForTests();
  const bridge = installRendererBridge({
    rag_prepare_staged_rebuild: () => {
      throw new Error('rag_index_excluded');
    },
    rag_discard_staged_rebuild: () => {
      throw new Error('already discarded');
    },
  });

  try {
    const result = await rebuildSourceStaged({
      documentKey: 'doc-excl-2',
      title: 'Excluded Doc 2',
      sourceType: 'pdf-text',
      sourceSignature: 'sig-new',
      extractorVersion: null,
      chunks: [{ chunkId: 'c-1', chunkIndex: 0, pageIndex: 0, text: 'hello' }],
      embedding: RENDERER_EMBEDDING,
      batchSize: 2,
    });
    assert.deepEqual(result, { outcome: 'excluded' });
    assert.equal(bridge.calls.some((entry) => entry.command === 'rag_fail_staged_rebuild'), false);
  } finally {
    bridge.restore();
    resetStagedRebuildStateForTests();
  }
});
