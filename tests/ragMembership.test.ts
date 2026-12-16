import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { createLibraryCommands } = require('../electron/backend/libraryCommands.cjs');
const { createRagStore } = require('../electron/backend/ragStore.cjs');
const { createAiCommands } = require('../electron/backend/aiCommands.cjs');
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { cleanupOrphanStaging, DEFAULT_ORPHAN_STAGING_MAX_AGE_MS } = require('../electron/backend/rag/indexing.cjs');
const { GRAPH_INVALIDATING_COMMANDS } = require('../electron/backend/graphSnapshotCache.cjs');
const { isRendererCommandAllowed } = require('../electron/ipcAllowlist.cjs');
const {
  clearPaperRagIndex,
  createPaperRagLock,
  guardRagIndexCommands,
  setCategoryRagMembership,
  setLibraryRagMembership,
} = require('../electron/backend/ragMembership.cjs');

function createAppPaths() {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'paperquay-rag-membership-'));
  return {
    dataDir,
    configPath: path.join(dataDir, '.settings', 'paperquay.config.json'),
    mineruCacheDir: path.join(dataDir, '.mineru-cache'),
    remotePdfDownloadDir: path.join(dataDir, '.downloads', 'pdfs'),
    libraryPath: path.join(dataDir, 'paperquay-library.json'),
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
    ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite'),
    screenshotDir: path.join(dataDir, '.screenshots'),
  };
}

function seedPaper(store: ReturnType<typeof createLibraryStore>, id: string) {
  const library = store.load();
  library.papers.push({
    id,
    title: id,
    titleZh: null,
    year: null,
    publication: null,
    doi: null,
    url: null,
    abstractText: null,
    keywords: [],
    importedAt: 1,
    updatedAt: 1,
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
  });
  store.save(library);
}

test('excluded paper index writes are rejected without a failed row', async () => {
  const appPaths = createAppPaths();
  const store = createLibraryStore(appPaths);
  const rag = createRagStore({ ragDatabasePath: appPaths.ragDatabasePath });
  const lock = createPaperRagLock();
  const commands: Record<string, (args: any) => Promise<unknown>> = {
    async rag_index_document({ request }) {
      rag.indexDocument(request);
    },
    async rag_report_document_index_failure({ request }) {
      rag.reportFailure(request);
    },
    async rag_finalize_document_index({ request }) {
      return rag.finalizeDocumentIndex(request);
    },
  };

  try {
    seedPaper(store, 'paper-1');
    store.setPapersRagEnabled(['paper-1'], false);
    guardRagIndexCommands(commands, { store, withPaperRagLock: lock.withPaperRagLock });

    const request = {
      documentKey: 'paper-1',
      title: 'Paper',
      sourceType: 'pdf-text',
      sourceSignature: 'sig',
      embeddingModelKey: 'embedding-test',
      totalChunkCount: 1,
      errorMessage: 'should not be stored',
      chunks: [{
        chunkId: 'c-1',
        chunkIndex: 0,
        text: 'body',
        embedding: [0.1, 0.2, 0.3, 0.4],
      }],
    };

    await assert.rejects(
      () => commands.rag_report_document_index_failure({ request }),
      /rag_index_excluded/,
    );
    await assert.rejects(
      () => commands.rag_index_document({ request }),
      /rag_index_excluded/,
    );
    await assert.rejects(
      () => commands.rag_index_document({ request: { ...request, documentKey: 'native-library:paper-1' } }),
      /rag_index_excluded/,
    );
    assert.equal(rag.getDocumentIndexStatus({ documentKey: 'paper-1', sourceType: 'pdf-text' }), null);

    await commands.rag_index_document({
      request: { ...request, documentKey: 'note:1', sourceType: 'note' },
    });
    assert.equal(rag.getDocumentIndexStatus({ documentKey: 'note:1', sourceType: 'note' })?.status, 'ready');

    await commands.rag_index_document({
      request: { ...request, documentKey: 'missing-paper' },
    });
    assert.equal(
      rag.getDocumentIndexStatus({ documentKey: 'missing-paper', sourceType: 'pdf-text' })?.status,
      'ready',
    );
  } finally {
    rag.close();
    store.close();
    rmSync(appPaths.dataDir, { recursive: true, force: true });
  }
});

test('membership exclusion waits for an in-flight index write, preserves the index, and re-enabling restores retrieval immediately', async () => {
  const appPaths = createAppPaths();
  const store = createLibraryStore(appPaths);
  const rag = createRagStore({ ragDatabasePath: appPaths.ragDatabasePath });
  const lock = createPaperRagLock();
  let releaseWrite: (() => void) | null = null;
  const commands: Record<string, (args: any) => Promise<unknown>> = {
    async rag_index_document({ request }) {
      await new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });
      rag.indexDocument(request);
    },
    async rag_report_document_index_failure() {},
    async rag_finalize_document_index() {},
  };

  try {
    seedPaper(store, 'paper-1');
    guardRagIndexCommands(commands, { store, withPaperRagLock: lock.withPaperRagLock });
    const writing = commands.rag_index_document({
      request: {
        documentKey: 'paper-1',
        title: 'Paper',
        sourceType: 'pdf-text',
        sourceSignature: 'sig',
        embeddingModelKey: 'embedding-test',
        totalChunkCount: 1,
        chunks: [{
          chunkId: 'c-1',
          chunkIndex: 0,
          text: 'preserved hover rotor acoustic body',
          embedding: [0.1, 0.2, 0.3, 0.4],
        }],
      },
    });
    const excluding = setLibraryRagMembership({
      store,
      ragStore: rag,
      withPaperRagLock: lock.withPaperRagLock,
    }, { request: { paperIds: ['paper-1'], enabled: false } });

    await new Promise<void>((resolve) => {
      const timer = setInterval(() => {
        if (releaseWrite) {
          clearInterval(timer);
          resolve();
        }
      }, 5);
    });
    assert.equal(store.getPaper('paper-1').ragEnabled, true);
    releaseWrite?.();
    await writing;
    const result = await excluding;
    assert.equal(result.failures.length, 0);
    assert.equal(result.papers[0].enabled, false);
    assert.equal(result.papers[0].removed, false);
    assert.equal(store.getPaper('paper-1').ragEnabled, false);
    assert.equal(rag.getDocumentIndexStatus({ documentKey: 'paper-1', sourceType: 'pdf-text' })?.status, 'ready');

    const aiCommands = createAiCommands({ store, ragStore: rag });
    const excludedHits = await aiCommands.rag_retrieve_document_chunks({
      request: {
        queryEmbedding: [0.1, 0.2, 0.3, 0.4],
        queryText: 'preserved hover rotor',
        topK: 4,
        embeddingModelKey: 'embedding-test',
      },
    });
    assert.deepEqual(excludedHits, []);

    const reenabling = await setLibraryRagMembership({
      store,
      withPaperRagLock: lock.withPaperRagLock,
    }, { request: { paperIds: ['paper-1'], enabled: true } });
    assert.equal(reenabling.failures.length, 0);
    assert.equal(reenabling.papers[0].enabled, true);
    assert.equal(reenabling.papers[0].removed, false);
    assert.equal(store.getPaper('paper-1').ragEnabled, true);
    assert.equal(rag.getDocumentIndexStatus({ documentKey: 'paper-1', sourceType: 'pdf-text' })?.status, 'ready');

    const restoredHits = await aiCommands.rag_retrieve_document_chunks({
      request: {
        queryEmbedding: [0.1, 0.2, 0.3, 0.4],
        queryText: 'preserved hover rotor',
        topK: 4,
        embeddingModelKey: 'embedding-test',
      },
    });
    assert.equal(restoredHits.length, 1);
    assert.equal(restoredHits[0].documentKey, 'paper-1');
  } finally {
    rag.close();
    store.close();
    rmSync(appPaths.dataDir, { recursive: true, force: true });
  }
});

test('clearPaperRagIndex removes paper RAG rows under lock while preserving ragEnabled and note indexes', async () => {
  assert.equal(isRendererCommandAllowed('library_clear_paper_rag_index'), true);
  assert.equal(GRAPH_INVALIDATING_COMMANDS.has('library_clear_paper_rag_index'), true);

  const appPaths = createAppPaths();
  const store = createLibraryStore(appPaths);
  const rag = createRagStore({ ragDatabasePath: appPaths.ragDatabasePath });
  const lock = createPaperRagLock();
  let releaseWrite: (() => void) | null = null;
  const commands: Record<string, (args: any) => Promise<unknown>> = {
    async rag_index_document({ request }) {
      await new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });
      rag.indexDocument(request);
    },
    async rag_report_document_index_failure() {},
    async rag_finalize_document_index() {},
  };

  try {
    seedPaper(store, 'paper-1');
    seedPaper(store, 'paper-excluded');
    store.setPapersRagEnabled(['paper-excluded'], false);

    // Seed both mineru-markdown (native-library prefix) and pdf-text plus a note index
    rag.indexDocument({
      documentKey: 'native-library:paper-1',
      title: 'Paper 1',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-m',
      embeddingModelKey: 'embedding-test',
      totalChunkCount: 1,
      chunks: [{ chunkId: 'm-1', chunkIndex: 0, text: 'mineru body', embedding: [1, 0, 0, 0] }],
    });
    rag.indexDocument({
      documentKey: 'paper-1',
      title: 'Note Sharing Key',
      sourceType: 'note',
      sourceSignature: 'sig-note',
      embeddingModelKey: 'embedding-test',
      totalChunkCount: 1,
      chunks: [{ chunkId: 'n-1', chunkIndex: 0, text: 'note body', embedding: [0, 1, 0, 0] }],
    });
    rag.indexDocument({
      documentKey: 'note:note-1',
      title: 'Normal Note',
      sourceType: 'note',
      sourceSignature: 'sig-note-2',
      embeddingModelKey: 'embedding-test',
      totalChunkCount: 1,
      chunks: [{ chunkId: 'n-2', chunkIndex: 0, text: 'normal note body', embedding: [0, 1, 0, 0] }],
    });

    guardRagIndexCommands(commands, { store, withPaperRagLock: lock.withPaperRagLock });
    const writing = commands.rag_index_document({
      request: {
        documentKey: 'paper-1',
        title: 'Paper 1',
        sourceType: 'pdf-text',
        sourceSignature: 'sig-pdf',
        embeddingModelKey: 'embedding-test',
        totalChunkCount: 1,
        chunks: [{ chunkId: 'p-1', chunkIndex: 0, text: 'pdf body', embedding: [1, 0, 0, 0] }],
      },
    });
    const clearing = clearPaperRagIndex({
      store,
      ragStore: rag,
      withPaperRagLock: lock.withPaperRagLock,
    }, { request: { paperId: 'paper-1' } });

    await new Promise<void>((resolve) => {
      const timer = setInterval(() => {
        if (releaseWrite) {
          clearInterval(timer);
          resolve();
        }
      }, 5);
    });
    releaseWrite?.();
    await writing;
    const cleared = await clearing;
    assert.deepEqual(cleared, { paperId: 'paper-1', removed: true });
    assert.equal(store.getPaper('paper-1').ragEnabled, true, 'clearPaperRagIndex must not alter ragEnabled');
    assert.equal(rag.getDocumentIndexStatus({ documentKey: 'paper-1', sourceType: 'pdf-text' }), null);
    assert.equal(rag.getDocumentIndexStatus({ documentKey: 'native-library:paper-1', sourceType: 'mineru-markdown' }), null);
    assert.equal(rag.getDocumentIndexStatus({ documentKey: 'paper-1', sourceType: 'note' })?.status, 'ready');
    assert.equal(rag.getDocumentIndexStatus({ documentKey: 'note:note-1', sourceType: 'note' })?.status, 'ready');

    const clearedAgain = await clearPaperRagIndex({
      store,
      ragStore: rag,
      withPaperRagLock: lock.withPaperRagLock,
    }, { request: { paperId: 'paper-1' } });
    assert.deepEqual(clearedAgain, { paperId: 'paper-1', removed: false });

    // Excluded paper with preserved index can also be cleared while keeping ragEnabled=false
    rag.indexDocument({
      documentKey: 'paper-excluded',
      title: 'Excluded',
      sourceType: 'pdf-text',
      sourceSignature: 'sig-ex',
      embeddingModelKey: 'embedding-test',
      totalChunkCount: 1,
      chunks: [{ chunkId: 'e-1', chunkIndex: 0, text: 'excluded body', embedding: [1, 0, 0, 0] }],
    });
    const clearedExcluded = await clearPaperRagIndex({
      store,
      ragStore: rag,
      withPaperRagLock: lock.withPaperRagLock,
    }, { request: { paperId: 'paper-excluded' } });
    assert.deepEqual(clearedExcluded, { paperId: 'paper-excluded', removed: true });
    assert.equal(store.getPaper('paper-excluded').ragEnabled, false);
    assert.equal(rag.getDocumentIndexStatus({ documentKey: 'paper-excluded', sourceType: 'pdf-text' }), null);

    await assert.rejects(
      () => clearPaperRagIndex({ store, ragStore: rag, withPaperRagLock: lock.withPaperRagLock }, { request: { paperId: '' } }),
      /paperId is required/,
    );
    await assert.rejects(
      () => clearPaperRagIndex({ store, ragStore: rag, withPaperRagLock: lock.withPaperRagLock }, { request: { paperId: 'unknown-paper' } }),
      /Unknown paper id: unknown-paper/,
    );
  } finally {
    rag.close();
    store.close();
    rmSync(appPaths.dataDir, { recursive: true, force: true });
  }
});

test('library_delete_paper still removes RAG indexes for deleted papers', async () => {
  const appPaths = createAppPaths();
  const store = createLibraryStore(appPaths);
  const rag = createRagStore({ ragDatabasePath: appPaths.ragDatabasePath });
  try {
    seedPaper(store, 'paper-del');
    rag.indexDocument({
      documentKey: 'paper-del',
      title: 'To Delete',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-del',
      embeddingModelKey: 'embedding-test',
      totalChunkCount: 1,
      chunks: [{ chunkId: 'd-1', chunkIndex: 0, text: 'delete me', embedding: [1, 0, 0, 0] }],
    });
    const libraryCommands = createLibraryCommands({ appPaths, store, ragStore: rag });
    await libraryCommands.library_delete_paper({ request: { paperId: 'paper-del' } });
    assert.equal(store.getPaper('paper-del'), null);
    assert.equal(rag.getDocumentIndexStatus({ documentKey: 'paper-del', sourceType: 'mineru-markdown' }), null);
  } finally {
    rag.close();
    store.close();
    rmSync(appPaths.dataDir, { recursive: true, force: true });
  }
});

test('membership rejects the whole batch when one paper is missing', async () => {
  const appPaths = createAppPaths();
  const store = createLibraryStore(appPaths);
  const lock = createPaperRagLock();

  try {
    seedPaper(store, 'paper-1');
    await assert.rejects(
      () => setLibraryRagMembership({
        store,
        ragStore: { removeDocumentIndex: () => ({ removed: false }) },
        withPaperRagLock: lock.withPaperRagLock,
      }, { request: { paperIds: ['paper-1', 'missing'], enabled: false } }),
      /Unknown paper ids: missing/,
    );
    assert.equal(store.getPaper('paper-1').ragEnabled, true);
  } finally {
    store.close();
    rmSync(appPaths.dataDir, { recursive: true, force: true });
  }
});

test('retrieval excludes stale paper indexes before ranking while preserving note sources', async () => {
  const appPaths = createAppPaths();
  const store = createLibraryStore(appPaths);
  const rag = createRagStore({ ragDatabasePath: appPaths.ragDatabasePath });
  try {
    seedPaper(store, 'excluded');
    seedPaper(store, 'included');
    for (const [documentKey, sourceType, embedding, count] of [
      ['excluded', 'pdf-text', [1, 0], 12],
      ['native-library:excluded', 'pdf-text', [1, 0], 12],
      ['included', 'pdf-text', [0, 1], 2],
      ['excluded', 'note', [1, 0], 1],
    ] as const) {
      rag.indexDocument({
        documentKey, sourceType, title: documentKey, sourceSignature: 'sig', embeddingModelKey: 'model',
        totalChunkCount: count,
        chunks: Array.from({ length: count }, (_, index) => ({
          chunkId: `${sourceType}-${index}`, chunkIndex: index, text: 'shared search phrase', embedding,
        })),
      });
    }
    store.setPapersRagEnabled(['excluded'], false);
    const commands = createAiCommands({ store, ragStore: rag });
    const coverage = await commands.rag_retrieve_document_chunks({ request: {
      queryEmbedding: [1, 0], queryText: 'shared', topK: 2, embeddingModelKey: 'model',
      documentKeys: ['excluded', 'included', 'unindexed'], includeDiagnostics: true, includeIndexCoverage: true,
    } });
    assert.deepEqual(coverage.indexCoverage, { total: 3, excluded: 1, ready: 1, unavailable: 1 });
    const wrongModel = await commands.rag_retrieve_document_chunks({ request: {
      queryEmbedding: [1, 0], topK: 2, embeddingModelKey: 'other', documentKeys: ['included'],
      includeDiagnostics: true, includeIndexCoverage: true,
    } });
    assert.deepEqual(wrongModel.indexCoverage, { total: 1, excluded: 0, ready: 0, unavailable: 1 });
    const wrongDimension = await commands.rag_retrieve_document_chunks({ request: {
      queryEmbedding: [1, 0, 0], topK: 2, embeddingModelKey: 'model', documentKeys: ['included'],
      includeDiagnostics: true, includeIndexCoverage: true,
    } });
    assert.deepEqual(wrongDimension.indexCoverage, { total: 1, excluded: 0, ready: 0, unavailable: 1 });
    for (const embeddingModelKey of ['model', undefined]) {
      const result = await commands.rag_retrieve_document_chunks({ request: {
        queryEmbedding: [1, 0], queryText: 'shared search phrase', topK: 2, embeddingModelKey,
        documentKeys: ['excluded', 'native-library:excluded', 'included'], includeDiagnostics: true,
      } });
      assert.equal(result.results.length, 2);
      assert.ok(result.results.every((row: any) => row.documentKey === 'included'));
      const global = await commands.rag_retrieve_document_chunks({ request: {
        queryEmbedding: [1, 0], queryText: 'shared search phrase', topK: 2, embeddingModelKey,
      } });
      assert.equal(global.length, 2);
      assert.ok(global.every((row: any) => row.documentKey === 'included'));
    }
    store.setPapersRagEnabled(['included'], false);
    const allExcluded = await commands.rag_retrieve_document_chunks({ request: {
      queryEmbedding: [1, 0], queryText: 'shared', topK: 2,
    } });
    assert.deepEqual(allExcluded, []);
    const single = await commands.rag_retrieve_document_chunks({ request: {
      documentKey: 'native-library:excluded', queryEmbedding: [1, 0], queryText: 'shared', topK: 2,
    } });
    assert.deepEqual(single, []);
    const note = await commands.rag_retrieve_document_chunks({ request: {
      documentKey: 'excluded', sourceType: 'note', queryEmbedding: [1, 0], queryText: 'shared', topK: 2,
    } });
    assert.equal(note.length, 1);
    const context = await commands.rag_get_chunk_context({ request: {
      documentKey: 'native-library:excluded', sourceType: 'pdf-text', chunkId: 'pdf-text-0',
    } });
    assert.equal(context.status, 'not-ready');
    const directContext = rag.getChunkContext({
      documentKey: 'native-library:excluded',
      sourceType: 'pdf-text',
      chunkId: 'pdf-text-0',
      excludedDocumentKeys: ['excluded'],
    });
    assert.equal(directContext.status, 'not-ready');
  } finally {
    rag.close();
    store.close();
    rmSync(appPaths.dataDir, { recursive: true, force: true });
  }
});

test('retrieval retries when membership changes during worker execution', async () => {
  let disabled: string[] = [];
  let calls = 0;
  const store = { listRagDisabledPaperIds: () => disabled };
  const ragStore = {
    async retrieveDocumentChunks(request: any) {
      calls += 1;
      if (calls === 1) {
        disabled = ['excluded'];
        return [{ documentKey: 'excluded', sourceType: 'pdf-text' }];
      }
      assert.ok(request.excludedDocumentKeys.includes('excluded'));
      assert.ok(request.excludedDocumentKeys.includes('native-library:excluded'));
      return [{ documentKey: 'included', sourceType: 'pdf-text' }];
    },
    async getChunkContext() {
      disabled = ['excluded'];
      return { status: 'ready', slices: [{ text: 'stale' }] };
    },
  };
  const commands = createAiCommands({ store, ragStore });
  const result = await commands.rag_retrieve_document_chunks({ request: {} });
  assert.equal(calls, 2);
  assert.equal(result[0].documentKey, 'included');
  disabled = [];
  const context = await commands.rag_get_chunk_context({ request: { documentKey: 'excluded', sourceType: 'pdf-text' } });
  assert.equal(context.status, 'not-ready');
  assert.deepEqual(context.slices, []);
});

test('excluding a paper discards uncommitted staging rows while preserving ready indexes and note sources', async () => {
  const appPaths = createAppPaths();
  const store = createLibraryStore(appPaths);
  const rag = createRagStore({ ragDatabasePath: appPaths.ragDatabasePath });
  const lock = createPaperRagLock();

  try {
    seedPaper(store, 'paper-1');
    seedPaper(store, 'paper-2');
    const libraryCommands = createLibraryCommands({ appPaths, store });
    const category = await libraryCommands.library_create_category({ request: { name: 'Aero' } });
    await libraryCommands.library_set_paper_categories({
      request: { paperId: 'paper-2', categoryIds: [category.id] },
    });

    for (const paperId of ['paper-1', 'paper-2']) {
      rag.indexDocument({
        documentKey: paperId,
        title: paperId,
        sourceType: 'mineru-markdown',
        sourceSignature: 'sig-old',
        embeddingModelKey: 'model-a',
        totalChunkCount: 1,
        chunks: [{ chunkId: 'c-old', chunkIndex: 0, pageIndex: 0, text: 'committed body', embedding: [1, 0, 0, 0] }],
      });
      rag.prepareStagedRebuild({
        documentKey: `native-library:${paperId}`,
        sourceType: 'mineru-markdown',
        sourceSignature: 'sig-new',
        embeddingModelKey: 'model-a',
        totalChunkCount: 2,
      });
      rag.stageEmbeddedChunks({
        documentKey: `native-library:${paperId}`,
        sourceType: 'mineru-markdown',
        chunks: [{ chunkId: 'c-staged-1', chunkIndex: 0, pageIndex: 0, text: 'staged body', embedding: [0, 1, 0, 0] }],
      });
      rag.prepareStagedRebuild({
        documentKey: paperId,
        sourceType: 'pdf-text',
        sourceSignature: 'sig-pdf-new',
        embeddingModelKey: 'model-a',
        totalChunkCount: 1,
      });
      rag.stageEmbeddedChunks({
        documentKey: paperId,
        sourceType: 'pdf-text',
        chunks: [{ chunkId: 'p-staged-1', chunkIndex: 0, pageIndex: 0, text: 'staged pdf', embedding: [0, 0, 1, 0] }],
      });
    }

    // Also verify a note index sharing the paper key stays untouched.
    rag.indexDocument({
      documentKey: 'paper-1',
      title: 'Note',
      sourceType: 'note',
      sourceSignature: 'sig-note',
      embeddingModelKey: 'model-a',
      totalChunkCount: 1,
      chunks: [{ chunkId: 'n-1', chunkIndex: 0, pageIndex: null, text: 'note body', embedding: [0, 0, 0, 1] }],
    });

    const excludedSingle = await setLibraryRagMembership(
      { store, ragStore: rag, withPaperRagLock: lock.withPaperRagLock },
      { request: { paperIds: ['paper-1'], enabled: false } },
    );
    assert.equal(excludedSingle.failures.length, 0);

    const excludedCategory = await setCategoryRagMembership(
      { store, ragStore: rag, withPaperRagLock: lock.withPaperRagLock },
      { request: { categoryId: category.id, enabled: false } },
    );
    assert.equal(excludedCategory.failures.length, 0);
    assert.equal(excludedCategory.updatedCount, 1);

    const db = new DatabaseSync(appPaths.ragDatabasePath, { readOnly: true });
    try {
      const stagingCount = Number((db.prepare('SELECT COUNT(*) AS n FROM rag_index_staging').get() as any).n);
      const stagingMetaCount = Number((db.prepare('SELECT COUNT(*) AS n FROM rag_index_staging_meta').get() as any).n);
      assert.equal(stagingCount, 0, 'excluding papers must discard uncommitted staging rows');
      assert.equal(stagingMetaCount, 0, 'excluding papers must discard uncommitted staging meta');
    } finally {
      db.close();
    }

    assert.equal(rag.getDocumentIndexStatus({ documentKey: 'paper-1', sourceType: 'mineru-markdown' })?.status, 'ready');
    assert.equal(rag.getDocumentIndexStatus({ documentKey: 'paper-2', sourceType: 'mineru-markdown' })?.status, 'ready');
    assert.equal(rag.getDocumentIndexStatus({ documentKey: 'paper-1', sourceType: 'note' })?.status, 'ready');

    // Unavailable ragStore stub must not break membership toggle.
    const unavailableExclude = await setLibraryRagMembership(
      {
        store,
        ragStore: {
          available: false,
          discardStagedRebuild() {
            throw new Error('Local RAG storage is unavailable');
          },
        },
        withPaperRagLock: lock.withPaperRagLock,
      },
      { request: { paperIds: ['paper-1'], enabled: false } },
    );
    assert.equal(unavailableExclude.failures.length, 0);
  } finally {
    rag.close();
    store.close();
    rmSync(appPaths.dataDir, { recursive: true, force: true });
  }
});

test('cleanupOrphanStaging cleans stale staging rows even when rag_indexes is ready while protecting active staging', () => {
  const appPaths = createAppPaths();
  const rag = createRagStore({ ragDatabasePath: appPaths.ragDatabasePath }, { skipOrphanStagingCleanup: true });

  try {
    rag.indexDocument({
      documentKey: 'doc-ready',
      title: 'Ready Paper',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-v1',
      embeddingModelKey: 'model-a',
      totalChunkCount: 1,
      chunks: [{ chunkId: 'c1', chunkIndex: 0, pageIndex: 0, text: 'ready text', embedding: [1, 0, 0, 0] }],
    });
    rag.prepareStagedRebuild({
      documentKey: 'doc-ready',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-v2',
      embeddingModelKey: 'model-a',
      totalChunkCount: 2,
    });
    rag.stageEmbeddedChunks({
      documentKey: 'doc-ready',
      sourceType: 'mineru-markdown',
      chunks: [{ chunkId: 'c1-new', chunkIndex: 0, pageIndex: 0, text: 'staged blob', embedding: [0, 1, 0, 0] }],
    });

    const db = new DatabaseSync(appPaths.ragDatabasePath);
    try {
      const countRows = (table: string) =>
        Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE document_key = 'doc-ready'`).get() as any).n);
      const baseNow = Date.now();

      // Active rebuild within heartbeat window must be protected even though rag_indexes is ready.
      cleanupOrphanStaging(db, { nowMs: baseNow });
      assert.equal(countRows('rag_index_staging'), 1);
      assert.equal(countRows('rag_index_staging_meta'), 1);

      // Started > 1h ago, but chunk updated 10s ago -> still active, must be protected.
      db.prepare("UPDATE rag_index_staging_meta SET started_at = ? WHERE document_key = 'doc-ready'")
        .run(baseNow - DEFAULT_ORPHAN_STAGING_MAX_AGE_MS - 600_000);
      db.prepare("UPDATE rag_index_staging SET updated_at = ? WHERE document_key = 'doc-ready'")
        .run(baseNow - 10_000);
      cleanupOrphanStaging(db, { nowMs: baseNow });
      assert.equal(countRows('rag_index_staging'), 1);
      assert.equal(countRows('rag_index_staging_meta'), 1);

      // Both started_at and updated_at past heartbeat window -> stale staging BLOB & meta must be cleaned, ready index intact.
      db.prepare("UPDATE rag_index_staging SET updated_at = ? WHERE document_key = 'doc-ready'")
        .run(baseNow - DEFAULT_ORPHAN_STAGING_MAX_AGE_MS - 60_000);
      cleanupOrphanStaging(db, { nowMs: baseNow });
      assert.equal(countRows('rag_index_staging'), 0, 'stale staging rows for ready index must be cleaned');
      assert.equal(countRows('rag_index_staging_meta'), 0, 'stale staging meta for ready index must be cleaned');
    } finally {
      db.close();
    }

    const status = rag.getDocumentIndexStatus({ documentKey: 'doc-ready', sourceType: 'mineru-markdown' });
    assert.equal(status?.status, 'ready');
    assert.equal(status?.sourceSignature, 'sig-v1');
  } finally {
    rag.close();
    rmSync(appPaths.dataDir, { recursive: true, force: true });
  }
});
