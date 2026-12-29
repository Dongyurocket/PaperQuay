import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { build, stop } from 'esbuild';
import { ragIndexTaskKey, ragSourceRequest } from '../src/services/ragSource.ts';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { createRagStore } = require('../electron/backend/ragStore.cjs');

function fixture(t: import('node:test').TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), 'rag-source-'));
  const paths = { libraryDatabasePath: path.join(dir, 'library.db'), ragDatabasePath: path.join(dir, 'rag.db') };
  const library = new DatabaseSync(paths.libraryDatabasePath);
  library.exec(`
    CREATE TABLE papers(id TEXT PRIMARY KEY, rag_enabled INTEGER, title TEXT);
    CREATE TABLE paper_pdf_sources(paper_id TEXT PRIMARY KEY, primary_attachment_id TEXT,
      source_revision INTEGER, source_paused INTEGER, content_hash TEXT);
    INSERT INTO papers VALUES ('paper_a',1,'A'),('paper_b',1,'B');
    INSERT INTO paper_pdf_sources VALUES ('paper_a','old',0,0,'one'),('paper_b','other',0,0,'two');
  `);
  const stores = [createRagStore(paths)];
  t.after(() => {
    for (const store of stores) store.close();
    library.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const request = {
    documentKey: 'paper_a', sourceType: 'pdf-text', title: 'A', sourceRevision: 0,
    sourceSignature: 'same', embeddingModelKey: 'test', totalChunkCount: 1,
    chunks: [{ chunkId: 'old', chunkIndex: 0, pageIndex: 0, text: 'xylophone', embedding: [1, 0] }],
  };
  stores[0].indexDocument(request);
  stores[0].prepareStagedRebuild({ ...request, sourceSignature: 'other' });
  stores[0].indexDocument({ ...request, documentKey: 'paper_b' });
  library.exec("UPDATE paper_pdf_sources SET source_revision=1, source_paused=1, primary_attachment_id='new' WHERE paper_id='paper_a'");
  stores[0].close();
  const store = createRagStore(paths);
  stores.push(store);
  return { store, library, request, paths };
}

test('replacement hides old aliases, chunks and vector hits after restart while other papers remain searchable', (t) => {
  const { store, request } = fixture(t);
  const query = { queryText: 'xylophone', queryEmbedding: [1, 0], topK: 10 };
  for (const rows of [store.retrieveKeywordChunks(query), store.retrieveDocumentChunks(query)]) {
    assert.deepEqual(rows.map((row: any) => row.documentKey), ['paper_b']);
  }
  assert.equal(store.getDocumentIndexStatus(request), null);
  assert.deepEqual(store.getDocumentOutlineTree(request).nodes, []);
  assert.deepEqual(store.readDocumentPages({ ...request, pageStart: 1 }).slices, []);
  assert.deepEqual(store.getChunkContext({ ...request, chunkId: 'old' }).slices, []);
  assert.deepEqual(store.listDocumentSimilarities(), []);
  assert.deepEqual(store.listIndexedChunkIds(request), []);
  assert.deepEqual(store.retrieveKeywordChunks({ ...query, documentKey: 'native-library:paper_a' }), []);
});

test('only an explicit current rebuild resumes a paused member and retires both old index and staging', (t) => {
  const { store, library, request, paths } = fixture(t);
  const fresh = { ...request, sourceRevision: 1, chunks: [{ ...request.chunks[0], text: 'newterm' }] };
  for (const method of ['indexDocument', 'indexDocumentLexical', 'attachChunkVectors', 'reportFailure',
    'finalizeDocumentIndex', 'commitStagedRebuild', 'saveDocumentOverview', 'saveNodeSummary']) {
    assert.throws(() => store[method](request), /source_revision/);
  }
  assert.throws(() => store.indexDocument(fresh), /paused/);
  assert.throws(() => store.indexDocument({ ...request, rebuild: true }), /source_revision/);
  library.exec('UPDATE papers SET rag_enabled=0');
  assert.throws(() => store.indexDocument({ ...fresh, rebuild: true }), /excluded/);
  library.exec('UPDATE papers SET rag_enabled=1');
  store.indexDocument({ ...fresh, rebuild: true });
  const rag = new DatabaseSync(paths.ragDatabasePath, { readOnly: true });
  try {
    assert.equal(rag.prepare("SELECT count(*) AS n FROM rag_index_staging_meta WHERE document_key='paper_a'").get().n, 0);
  } finally {
    rag.close();
  }
  assert.equal(library.prepare("SELECT source_paused FROM paper_pdf_sources WHERE paper_id='paper_a'").get().source_paused, 0);
  assert.equal(store.retrieveKeywordChunks({ documentKey: 'paper_a', queryText: 'newterm' }).length, 1);
  assert.throws(() => store.indexDocument({ ...request, sourceRevision: undefined }), /source_revision/);
  library.exec("UPDATE paper_pdf_sources SET primary_attachment_id=NULL WHERE paper_id='paper_a'");
  assert.throws(() => store.indexDocument({ ...fresh, rebuild: true }), /missing/);
});

test('MCP raw SQL and adaptive QA reject paused evidence before embedding', async (t) => {
  const { paths, store } = fixture(t);
  const { searchKnowledgeBase, readPaperContent } = require('../electron/mcp/domains/rag.cjs');
  const service = {
    appPaths: paths,
    getLibraryDb: () => new DatabaseSync(paths.libraryDatabasePath, { readOnly: true }),
    getRagDb: () => new DatabaseSync(paths.ragDatabasePath, { readOnly: true }),
    getExcludedPaperIds: () => new Set(),
  };
  const result = await searchKnowledgeBase(service, { query: 'xylophone', mode: 'keyword', paperId: 'paper_a' });
  assert.deepEqual(result.results, []);
  assert.deepEqual(readPaperContent(service, { paperId: 'paper_a', pageNumber: 1 }).chunks, []);
  const { createQaRetrievalToolbox } = require('../electron/backend/qaRetrievalToolbox.cjs');
  let calls = 0;
  const toolbox = createQaRetrievalToolbox({
    appPaths: paths, scopeMode: 'current', currentDocumentKey: 'paper_a', ragStore: store,
    embedding: { model: 'local' },
    embedTexts: async () => {
      calls++;
      return [[1, 0]];
    },
  });
  await toolbox.execute('search_evidence', { query: 'xylophone' });
  assert.equal(calls, 0);
});

test('concurrent rebuilds carry their original revision and explicit false through the scheduler', () => {
  const key = 'native-library:paper_a';
  const old = ragIndexTaskKey(key, { sourceRevision: 1, rebuild: false });
  const fresh = ragIndexTaskKey(key, { sourceRevision: 2, rebuild: true });
  assert.deepEqual(ragSourceRequest({ documentKey: fresh }), { documentKey: key, sourceRevision: 2, rebuild: true });
  assert.deepEqual(ragSourceRequest({ documentKey: old }), { documentKey: key, sourceRevision: 1, rebuild: false });
});

test('rerank drops the old generation even when the new one becomes ready before the response', async (t) => {
  const { store, library, request } = fixture(t);
  store.indexDocument({
    ...request, documentKey: 'paper_b', totalChunkCount: 2,
    chunks: [...request.chunks, { ...request.chunks[0], chunkIndex: 1, chunkId: 'second', pageIndex: 1, text: 'xylophone two' }],
  });
  let called = false;
  const rows = await store.retrieveDocumentChunksWithRerank({
    queryText: 'xylophone', queryEmbedding: [1, 0],
    rerank: { enabled: true, provider: 'cohere', model: 'mock', baseUrl: 'https://example.invalid/rerank', apiKey: 'mock' },
  }, {
    fetchImpl: async () => {
      called = true;
      library.exec("UPDATE paper_pdf_sources SET source_revision=2, primary_attachment_id='next' WHERE paper_id='paper_b'");
      store.indexDocument({ ...request, sourceRevision: 2, documentKey: 'paper_b' });
      return Response.json({ results: [{ index: 0, relevance_score: 1 }] });
    },
  });
  assert.equal(called, true);
  assert.deepEqual(rows, []);
});

test('stale SQL migration and stale read requests cannot overwrite or retrieve the new edition', (t) => {
  const { store, request } = fixture(t);
  const fresh = { ...request, sourceRevision: 1, rebuild: true, chunks: [{ ...request.chunks[0], text: 'newterm' }] };
  store.indexDocument(fresh);
  const migration = store.migrateFromLibraryRagIndexes({
    'paper_a::pdf-text': { status: { ...request, sourceSignature: 'legacy' }, chunks: request.chunks },
  });
  assert.equal(migration.migratedCount, 0);
  assert.equal(store.retrieveKeywordChunks({ documentKey: 'paper_a', sourceRevision: 1, queryText: 'newterm' }).length, 1);
  assert.deepEqual(store.retrieveKeywordChunks({ documentKey: 'paper_a', sourceRevision: 0, queryText: 'newterm' }), []);
});

test('desktop explicit rebuild reaches SQLite with the captured revision and suppresses automatic work', async (t) => {
  const { store, library } = fixture(t);
  const result = await build({
    stdin: {
      contents: `export { indexLibraryPaperMineruSource } from './src/features/reader/libraryRagIndexing';
        export { resolveLocalRag } from './src/services/localRag';`,
      resolveDir: process.cwd(),
    },
    bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent',
    external: ['react', 'react/*', 'react-dom', 'react-dom/*', 'lucide-react'],
  });
  t.after(stop);
  const mod = { exports: {} as Record<string, any> };
  new Function('require', 'module', 'exports', result.outputFiles[0].text)(require, mod, mod.exports);
  const input = {
    item: {
      source: 'native-library', workspaceId: 'native-library:paper_a', itemKey: 'paper_a', title: 'A',
      sourceRevision: 1, sourcePaused: true, primaryAttachmentId: 'new', localPdfPath: 'mock.pdf',
    },
    settings: {
      localRagEnabled: true, ragSourceMode: 'pdf-text', embeddingModel: 'mock', embeddingBatchSize: 1,
      embeddingDimensions: 2, embeddingBaseUrl: 'https://example.invalid', mineruCacheDir: '',
    },
    force: true, embeddingApiKey: 'mock', l: (zh: string) => zh,
  };
  const calls: string[] = [];
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  const invoke = async (name: string, { request }: any) => {
    calls.push(name);
    switch (name) {
      case 'pdf_extract_text_pages':
        return { pageCount: 1, startPage: 1, endPage: 1, hasMore: false,
          pages: [{ pageNumber: 1, text: 'A new chapter about helicopters. '.repeat(24) }] };
      case 'rag_get_document_index_status': return store.getDocumentIndexStatus(request);
      case 'rag_index_document_lexical': return store.indexDocumentLexical(request);
      case 'rag_embed_text': return [1, 0];
      case 'rag_retrieve_document_chunks': return store.retrieveDocumentChunks(request);
      case 'rag_embed_chunks':
        assert.equal(request.embedding.indexSource, undefined);
        return request.chunks.map((chunk: any) => ({ ...chunk, embedding: [1, 0] }));
      case 'rag_attach_chunk_vectors': return store.attachChunkVectors(request);
      case 'rag_finalize_document_index': return store.finalizeDocumentIndex(request);
      case 'read_text_file_if_exists': return null;
      default: throw new Error(name);
    }
  };
  Object.defineProperty(globalThis, 'window', {
    configurable: true, value: { paperquay: { invoke }, dispatchEvent: () => true },
  });
  const index = mod.exports.indexLibraryPaperMineruSource;
  assert.deepEqual(await index(input), { outcome: 'skipped' });
  const qa = {
    ...input, question: 'helicopters', pdfDocumentText: 'Helicopters. '.repeat(50),
    mineruBlocks: [], mineruDocumentText: '',
    embedding: { baseUrl: input.settings.embeddingBaseUrl, model: 'mock', apiKey: 'mock', dimensions: 2 },
  };
  assert.equal((await mod.exports.resolveLocalRag(qa)).kind, 'excluded');
  assert.deepEqual(calls, []);
  assert.deepEqual(await index({ ...input, rebuild: true }), { outcome: 'indexed' });
  assert.ok(calls.includes('rag_attach_chunk_vectors'));
  assert.equal(store.getDocumentIndexStatus({ documentKey: 'paper_a', sourceType: 'pdf-text' }).status, 'ready');
  library.exec("UPDATE paper_pdf_sources SET source_revision=2 WHERE paper_id='paper_a'");
  await assert.rejects(index({ ...input, rebuild: true }), /source_revision/);
  const live = { ...qa, item: { ...qa.item, sourcePaused: false, sourceRevision: 2 },
    settings: { ...qa.settings, localRagTopK: 2 }, syncIndexing: true };
  const resolution = await mod.exports.resolveLocalRag(live);
  assert.equal(resolution.kind, 'retrieved', JSON.stringify(resolution));
  assert.equal(store.getDocumentIndexStatus({ documentKey: 'paper_a', sourceType: 'pdf-text', sourceRevision: 2 }).status, 'ready');
});

test('independent worker lanes see replacement, late embeddings and exclusion', async (t) => {
  const { paths, library, request } = fixture(t);
  const { createRagWorkerStore } = require('../electron/backend/ragWorkerHost.cjs');
  const worker = createRagWorkerStore(paths);
  try {
    const current = { ...request, sourceRevision: 1, rebuild: true };
    await worker.indexDocumentLexical(current);
    const query = { documentKey: request.documentKey, queryText: 'xylophone' };
    assert.equal((await worker.retrieveKeywordChunks(query)).length, 1);
    library.exec("UPDATE paper_pdf_sources SET source_revision=2, primary_attachment_id='third' WHERE paper_id='paper_a'");
    assert.deepEqual(await worker.retrieveKeywordChunks(query), []);
    await assert.rejects(worker.attachChunkVectors(current), /source_revision/);
    library.exec("UPDATE papers SET rag_enabled=0 WHERE id='paper_a'");
    await assert.rejects(worker.indexDocument({ ...current, sourceRevision: 2 }), /excluded/);
  } finally {
    await worker.close();
  }
});

test('revision zero text-only imports survive restart, but cannot resume a removed source', (t) => {
  const { store, library, request, paths } = fixture(t);
  library.exec(`
    INSERT INTO papers VALUES ('legacy',1,'legacy');
    INSERT INTO paper_pdf_sources VALUES ('legacy',NULL,0,0,NULL);
  `);
  const legacy = { ...request, documentKey: 'legacy', sourceRevision: undefined };
  store.indexDocument(legacy);
  const reopened = createRagStore(paths, { readOnly: true });
  try {
    assert.equal(reopened.retrieveKeywordChunks({ documentKey: 'legacy', queryText: 'xylophone' }).length, 1);
  } finally {
    reopened.close();
  }
  assert.equal(store.retrieveKeywordChunks({ documentKey: 'legacy', queryText: 'xylophone' }).length, 1);
  assert.throws(() => store.indexDocument({ ...legacy, sourceRevision: 0, rebuild: true }), /missing/);
  library.exec("UPDATE paper_pdf_sources SET source_revision=1 WHERE paper_id='legacy'");
  assert.throws(() => store.indexDocument(legacy), /source_revision/);
  assert.deepEqual(store.retrieveKeywordChunks({ documentKey: 'legacy', queryText: 'xylophone' }), []);
});

test('MCP stats, persisted overview and outline suppress stale rows even with pause cleared', (t) => {
  const { library, paths } = fixture(t);
  library.exec("UPDATE paper_pdf_sources SET source_paused=0");
  const { getKnowledgeBaseStats } = require('../electron/mcp/domains/shared.cjs');
  const { getDocumentOverview } = require('../electron/mcp/domains/paperBriefs.cjs');
  const { createMineruLongDocHelpers } = require('../electron/mcp/domains/mineruLongDocHelpers.cjs');
  const service = {
    appPaths: paths,
    getLibraryDb: () => new DatabaseSync(paths.libraryDatabasePath, { readOnly: true }),
    getRagDb: () => new DatabaseSync(paths.ragDatabasePath, { readOnly: true }),
    getExcludedPaperIds: () => new Set(),
    getPaperDetails: () => ({ id: 'paper_a', title: 'A', sourceRevision: 1, ragEnabled: true }),
  };
  const stats = getKnowledgeBaseStats(service).knowledgeBase;
  assert.equal(stats.readyIndexes, 1);
  assert.equal(stats.chunks, 1);
  const params = { paperId: 'paper_a' };
  const overview = getDocumentOverview(service, params);
  assert.equal(overview.locatorState, 'source-limited');
  assert.equal(overview.ragEnabled, true);
  const outline = createMineruLongDocHelpers({}).getPaperOutline(service, params);
  assert.deepEqual(outline.nodes, []);
  assert.equal(outline.source, 'none');
});

test('adaptive QA fallback resolves the MinerU directory for the live revision using both document aliases', async (t) => {
  const { paths, request, store } = fixture(t);
  const { buildMineruCachePaths } = require('../src/shared/mineruCachePaths.cjs');
  const { createQaRetrievalToolbox } = require('../electron/backend/qaRetrievalToolbox.cjs');
  store.indexDocument({ ...request, sourceRevision: 1, rebuild: true });
  const mineruCacheDir = path.join(path.dirname(paths.libraryDatabasePath), 'mineru');
  for (const [workspaceId, sourceRevision, heading] of [
    ['native-library:paper_a', 0, 'Obsolete'],
    ['paper_a', 1, 'Current chapter'],
  ] as const) {
    const cache = buildMineruCachePaths(mineruCacheDir, { workspaceId, sourceRevision });
    mkdirSync(cache.directory, { recursive: true });
    writeFileSync(cache.contentJsonPath, JSON.stringify([[
      { type: 'title', content: { title_content: [{ content: heading }] } },
    ]]));
  }
  const toolbox = createQaRetrievalToolbox({
    appPaths: { ...paths, mineruCacheDir }, scopeMode: 'current', currentDocumentKey: 'native-library:paper_a',
    ragStore: {},
  });
  const result = await toolbox.execute('get_paper_outline');
  assert.equal(result.sections[0]?.title, 'Current chapter', JSON.stringify(result));
});

function fullSchemaFixture(t: import('node:test').TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), 'rag-source-full-'));
  const paths = {
    dataDir: dir,
    configPath: path.join(dir, 'config.json'),
    libraryDatabasePath: path.join(dir, 'paperquay-library.sqlite'),
    notesDatabasePath: path.join(dir, 'paperquay-notes.sqlite'),
    ragDatabasePath: path.join(dir, 'paperquay-rag.sqlite'),
  };
  const library = new DatabaseSync(paths.libraryDatabasePath);
  library.exec(`
    CREATE TABLE papers(
      id TEXT PRIMARY KEY, rag_enabled INTEGER, title TEXT,
      doi TEXT, year INTEGER, publication TEXT, institution TEXT, tier TEXT, title_zh TEXT
    );
    CREATE TABLE attachments(
      id TEXT PRIMARY KEY, paper_id TEXT NOT NULL, kind TEXT NOT NULL,
      stored_path TEXT NOT NULL, file_name TEXT NOT NULL, mime_type TEXT NOT NULL,
      file_size INTEGER NOT NULL, created_at INTEGER NOT NULL, missing INTEGER NOT NULL
    );
    CREATE TABLE paper_pdf_sources(
      paper_id TEXT PRIMARY KEY, primary_attachment_id TEXT,
      source_revision INTEGER NOT NULL, source_paused INTEGER NOT NULL,
      content_hash TEXT, source_status TEXT NOT NULL DEFAULT 'single'
    );
    INSERT INTO papers(id, rag_enabled, title) VALUES
      ('paper_a', 1, 'Paper A'),
      ('paper_b', 1, 'Paper B'),
      ('paper_c', 1, 'Paper C');
    INSERT INTO attachments VALUES
      ('att_a1', 'paper_a', 'pdf', '/tmp/a1.pdf', 'a1.pdf', 'application/pdf', 100, 1, 0),
      ('att_b1', 'paper_b', 'pdf', '/tmp/b1.pdf', 'b1.pdf', 'application/pdf', 100, 1, 0),
      ('att_b_tr', 'paper_b', 'translated-pdf', '/tmp/b1-zh.pdf', 'b1-zh.pdf', 'application/pdf', 100, 2, 0),
      ('att_b_ver', 'paper_b', 'version-pdf', '/tmp/b0.pdf', 'b0.pdf', 'application/pdf', 100, 3, 0),
      ('att_c1', 'paper_c', 'pdf', '/tmp/c1.pdf', 'c1.pdf', 'application/pdf', 100, 1, 0);
    INSERT INTO paper_pdf_sources VALUES
      ('paper_a', 'att_a1', 0, 0, 'hash_a1', 'single'),
      ('paper_b', 'att_b1', 0, 0, 'hash_b1', 'single'),
      ('paper_c', 'att_c1', 0, 0, 'hash_c1', 'single');
  `);
  const store = createRagStore(paths, { deferVectorBackfill: true, deferFtsRebuild: true });
  t.after(() => {
    store.close();
    library.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, paths, library, store };
}

test('persisted source_status=ambiguous and multi-kind=pdf attachments block RAG retrieval, indexing, graph, and MCP reads', async (t) => {
  const { dir, paths, library, store } = fullSchemaFixture(t);
  const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
  const { getKnowledgeBaseStats, isPdfSourceUnavailable, isRagSourceBlocked } = require('../electron/mcp/domains/shared.cjs');
  const { createQaRetrievalToolbox } = require('../electron/backend/qaRetrievalToolbox.cjs');

  // Seed rev-0 indexes for all 3 papers while healthy so stale indexes exist when ambiguity is triggered.
  const seed = (documentKey: string, token: string, embedding: number[]) => {
    store.indexDocument({
      documentKey,
      sourceType: 'pdf-text',
      title: documentKey,
      sourceRevision: 0,
      sourceSignature: `sig-${documentKey}`,
      embeddingModelKey: 'model-v1',
      totalChunkCount: 2,
      chunks: [
        { chunkId: `${documentKey}-c0`, chunkIndex: 0, pageIndex: 0, text: `SharedToken ${token} intro`, sectionPath: ['Introduction'], embedding },
        { chunkId: `${documentKey}-c1`, chunkIndex: 1, pageIndex: 1, text: `SharedToken ${token} methods`, sectionPath: ['Methods'], embedding },
      ],
    });
  };
  seed('paper_a', 'AmbigStatusToken', [1, 0, 0]);
  seed('paper_b', 'HealthyBToken', [0.95, 0.31, 0]);
  seed('paper_c', 'MultiPdfToken', [0.98, 0.2, 0]);

  // Add a second healthy paper D so healthy similarity edge (B <-> D) stays non-empty.
  library.exec(`
    INSERT INTO papers(id, rag_enabled, title) VALUES ('paper_d', 1, 'Paper D');
    INSERT INTO attachments VALUES ('att_d1', 'paper_d', 'pdf', '/tmp/d1.pdf', 'd1.pdf', 'application/pdf', 100, 1, 0);
    INSERT INTO paper_pdf_sources VALUES ('paper_d', 'att_d1', 0, 0, 'hash_d1', 'single');
  `);
  seed('paper_d', 'HealthyDToken', [0.94, 0.34, 0]);

  // Mark paper_a with persisted source_status='ambiguous' (even with source_paused=0 and 1 attachment).
  library.exec("UPDATE paper_pdf_sources SET source_status='ambiguous', source_paused=0 WHERE paper_id='paper_a'");
  // Insert a second kind='pdf' row for paper_c (even with source_status='single' and source_paused=0).
  library.exec("INSERT INTO attachments VALUES ('att_c2', 'paper_c', 'pdf', '/tmp/c2.pdf', 'c2.pdf', 'application/pdf', 100, 2, 0)");

  // 1. Direct shared helpers
  assert.equal(isPdfSourceUnavailable({ sourceStatus: 'ambiguous', sourcePaused: false, sourceRevision: 0, primaryAttachmentId: 'att_a1' }), true);
  assert.equal(isPdfSourceUnavailable({ state: 'ambiguous', sourcePaused: false, sourceRevision: 0, primaryAttachmentId: 'att_a1' }), true);
  assert.equal(isPdfSourceUnavailable({ attachments: [{ kind: 'pdf' }, { kind: 'pdf' }] }), true);
  assert.equal(isPdfSourceUnavailable({ attachments: [{ kind: 'pdf' }, { kind: 'translated-pdf' }, { kind: 'version-pdf' }] }), false);

  // 2. RAG store retrieval & metadata: both ambiguous papers hidden, healthy B & D remain searchable.
  const kwHits = store.retrieveKeywordChunks({ queryText: 'SharedToken', topK: 20 });
  assert.deepEqual([...new Set(kwHits.map((r: any) => r.documentKey))].sort(), ['paper_b', 'paper_d']);
  const vecHits = store.retrieveDocumentChunks({ queryText: 'SharedToken', queryEmbedding: [1, 0, 0], topK: 20 });
  assert.deepEqual([...new Set(vecHits.map((r: any) => r.documentKey))].sort(), ['paper_b', 'paper_d']);
  assert.deepEqual(store.retrieveKeywordChunks({ queryText: 'AmbigStatusToken', topK: 10 }), []);
  assert.deepEqual(store.retrieveKeywordChunks({ queryText: 'MultiPdfToken', topK: 10 }), []);

  const expanded = store.expandPostRerankContext({
    chunks: [
      { documentKey: 'paper_a', sourceType: 'pdf-text', chunkId: 'paper_a-c0', text: 'SharedToken AmbigStatusToken intro' },
      { documentKey: 'paper_c', sourceType: 'pdf-text', chunkId: 'paper_c-c0', text: 'SharedToken MultiPdfToken intro' },
      { documentKey: 'paper_b', sourceType: 'pdf-text', chunkId: 'paper_b-c0', text: 'SharedToken HealthyBToken intro' },
    ],
  });
  assert.deepEqual(expanded.results.map((r: any) => r.documentKey), ['paper_b']);

  const sims = store.listDocumentSimilarities({ strategy: 'global-top', minSimilarity: 0.1 });
  assert.ok(sims.length >= 1, 'healthy papers B and D should still produce similarity edges');
  for (const edge of sims) {
    assert.ok(!['paper_a', 'paper_c'].includes(edge.sourceDocumentKey));
    assert.ok(!['paper_a', 'paper_c'].includes(edge.targetDocumentKey));
  }

  for (const blockedId of ['paper_a', 'paper_c']) {
    assert.equal(store.getDocumentIndexStatus({ documentKey: blockedId, sourceType: 'pdf-text' }), null);
    assert.deepEqual(store.listIndexedChunkIds({ documentKey: blockedId, sourceType: 'pdf-text' }), []);
    assert.deepEqual(store.getDocumentOutlineTree({ documentKey: blockedId }).nodes, []);
    // All write methods rejected with MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW even when rebuild=true.
    const writeReq = {
      documentKey: blockedId,
      sourceType: 'pdf-text',
      title: blockedId,
      sourceRevision: 0,
      rebuild: true,
      sourceSignature: 'sig-new',
      embeddingModelKey: 'model-v1',
      totalChunkCount: 1,
      chunks: [{ chunkId: 'x', chunkIndex: 0, pageIndex: 0, text: 'blocked write', embedding: [1, 0, 0] }],
    };
    assert.throws(() => store.indexDocument(writeReq), /MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW/);
    assert.throws(() => store.indexDocumentLexical(writeReq), /MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW/);
    assert.throws(() => store.prepareStagedRebuild(writeReq), /MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW/);
    assert.throws(() => store.getDocumentIndexStatus({ documentKey: blockedId, sourceType: 'pdf-text', checkSource: true }), /MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW/);
  }
  const statuses = store.listIndexStatuses().map((s: any) => s.documentKey).sort();
  assert.deepEqual(statuses, ['paper_b', 'paper_d']);

  // 3. MCP service: getExcludedPaperIds, isSourcePaused, isSourceAmbiguous, search, readPaperContent, graph, graphSummary, stats.
  const service = new PaperQuayKnowledgeService({ dataDir: dir });
  t.after(() => service.close());
  const excludedIds = service.getExcludedPaperIds();
  assert.equal(excludedIds.has('paper_a'), true);
  assert.equal(excludedIds.has('native-library:paper_a'), true);
  assert.equal(excludedIds.has('paper_c'), true);
  assert.equal(excludedIds.has('native-library:paper_c'), true);
  assert.equal(excludedIds.has('paper_b'), false);
  assert.equal(excludedIds.has('paper_d'), false);

  assert.equal(service.isSourcePaused('paper_a'), true);
  assert.equal(service.isSourcePaused('paper_c'), true);
  assert.equal(service.isSourceAmbiguous('paper_a'), true);
  assert.equal(service.isSourceAmbiguous('paper_c'), true);
  assert.equal(service.isSourcePaused('paper_b'), false);

  const ragRo = new DatabaseSync(paths.ragDatabasePath, { readOnly: true });
  try {
    assert.equal(isRagSourceBlocked(service, ragRo, 'paper_a', { sourceRevision: 0 }), true);
    assert.equal(isRagSourceBlocked(service, ragRo, 'native-library:paper_c', { sourceRevision: 0 }), true);
    assert.equal(isRagSourceBlocked(service, ragRo, 'paper_b', { sourceRevision: 0 }), false);
  } finally {
    ragRo.close();
  }

  const mcpSearch = await service.searchKnowledgeBase({ query: 'SharedToken', mode: 'keyword', limit: 20 });
  assert.deepEqual([...new Set(mcpSearch.results.map((r: any) => r.paperId))].sort(), ['paper_b', 'paper_d']);

  for (const blockedId of ['paper_a', 'paper_c']) {
    assert.throws(
      () => service.readPaperContent({ paperId: blockedId, pageNumber: 1 }),
      (err: any) => err?.code === 'MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW',
    );
  }
  const okContent = service.readPaperContent({ paperId: 'paper_b', pageNumber: 1 });
  assert.equal(okContent.chunks.length, 1);
  assert.match(okContent.chunks[0].text, /HealthyBToken/);

  const stats = getKnowledgeBaseStats(service).knowledgeBase;
  assert.equal(stats.readyIndexes, 2);
  assert.equal(stats.chunks, 4);

  const graphNeighbors = service.getPaperGraphNeighbors({
    paperId: 'paper_b',
    includeCitations: false,
    includeCustomRelations: false,
    includeCoAuthors: false,
    includeNotes: false,
    includeSemantic: true,
    minCenteredCosine: 0,
  });
  for (const neighbor of graphNeighbors.semanticNeighbors) {
    assert.ok(!['paper_a', 'paper_c'].includes(neighbor.paperId));
  }

  const summary = service.getLibraryGraphSummary({
    includeCitationHubs: false,
    includeAuthorVariants: false,
    includeTagCooccurrence: false,
    includeInstitutions: false,
    includeIsolated: false,
  });
  assert.equal(summary.overview.semanticCoverage.indexedRagEnabledPapers, 2);

  // 4. Adaptive QA toolbox excludes both ambiguous papers.
  const toolbox = createQaRetrievalToolbox({
    appPaths: paths,
    scopeMode: 'library',
    ragStore: store,
    includeGraphTool: true,
  });
  const qaSearch = await toolbox.execute('search_evidence', { query: 'SharedToken', mode: 'keyword' });
  const qaDocIds = [...new Set((qaSearch.evidence ?? []).map((e: any) => e.documentKey))].sort();
  assert.deepEqual(qaDocIds, ['paper_b', 'paper_d']);
});

test('synchronized mid-query PDF replacement races return zero old tokens across lexical, vector, expandPostRerankContext, listDocumentSimilarities, and getDocumentOutlineTree', (t) => {
  const { paths, library, store } = fullSchemaFixture(t);
  const retrieval = require('../electron/backend/rag/retrieval.cjs');

  const seedPaper = (documentKey: string, token: string, embedding: number[], heading: string) => {
    store.indexDocument({
      documentKey,
      sourceType: 'pdf-text',
      title: documentKey,
      sourceRevision: 0,
      sourceSignature: `sig-${documentKey}-v0`,
      embeddingModelKey: 'model-race',
      totalChunkCount: 2,
      chunks: [
        {
          chunkId: `${documentKey}-c0`,
          chunkIndex: 0,
          pageIndex: 0,
          sectionId: 'sec-1',
          sectionPath: [heading],
          text: `RaceSharedToken ${token} See Section 2 for details.`,
          embedding,
        },
        {
          chunkId: `${documentKey}-c1`,
          chunkIndex: 1,
          pageIndex: 1,
          sectionId: 'sec-2',
          sectionPath: [`${heading} Details`],
          text: `RaceSharedToken ${token} appendix proof.`,
          embedding,
        },
      ],
    });
  };
  seedPaper('paper_a', 'OldAlphaTokenV0', [1, 0, 0], 'OldAlphaHeading');
  seedPaper('paper_b', 'StableBetaToken', [0.96, 0.28, 0], 'StableBetaHeading');
  seedPaper('paper_c', 'StableGammaToken', [0.95, 0.31, 0], 'StableGammaHeading');

  const resetPaperA = (rev = 0) => {
    library.prepare("UPDATE paper_pdf_sources SET source_revision=?, source_paused=0, primary_attachment_id='att_a1', source_status='single' WHERE paper_id='paper_a'").run(rev);
    const rag = new DatabaseSync(paths.ragDatabasePath);
    try {
      rag.exec('CREATE TABLE IF NOT EXISTS rag_pdf_sources(paper_id TEXT PRIMARY KEY, source_revision INTEGER NOT NULL)');
      rag.prepare('INSERT INTO rag_pdf_sources VALUES (?,?) ON CONFLICT(paper_id) DO UPDATE SET source_revision=excluded.source_revision').run('paper_a', rev);
    } finally {
      rag.close();
    }
  };

  const withRaceHook = <T>(methodName: string, onFirstCall: () => void, run: () => T): { result: T; calls: number } => {
    const original = retrieval[methodName];
    let calls = 0;
    retrieval[methodName] = function wrapped(...args: any[]) {
      calls += 1;
      const out = original.apply(this, args);
      if (calls === 1) onFirstCall();
      return out;
    };
    try {
      return { result: run(), calls };
    } finally {
      retrieval[methodName] = original;
    }
  };

  // 1. Lexical retrieval mid-query replacement
  resetPaperA(0);
  const lexRace = withRaceHook(
    'retrieveKeywordChunks',
    () => library.exec("UPDATE paper_pdf_sources SET source_revision=1, source_paused=1, primary_attachment_id='att_a2' WHERE paper_id='paper_a'"),
    () => store.retrieveKeywordChunks({ queryText: 'RaceSharedToken', topK: 20 }),
  );
  assert.equal(lexRace.calls, 2);
  assert.ok(!lexRace.result.some((r: any) => r.documentKey === 'paper_a' || String(r.text).includes('OldAlphaTokenV0')));
  assert.deepEqual([...new Set(lexRace.result.map((r: any) => r.documentKey))].sort(), ['paper_b', 'paper_c']);

  // 2. Vector/hybrid retrieveDocumentChunks mid-query replacement (even if rev 1 is unpaused mid-flight)
  resetPaperA(0);
  const vecRace = withRaceHook(
    'retrieveDocumentChunks',
    () => library.exec("UPDATE paper_pdf_sources SET source_revision=1, source_paused=0, primary_attachment_id='att_a2' WHERE paper_id='paper_a'"),
    () => store.retrieveDocumentChunks({ queryText: 'RaceSharedToken', queryEmbedding: [1, 0, 0], topK: 20 }),
  );
  assert.equal(vecRace.calls, 2);
  assert.ok(!vecRace.result.some((r: any) => r.documentKey === 'paper_a' || String(r.text).includes('OldAlphaTokenV0')));
  assert.deepEqual([...new Set(vecRace.result.map((r: any) => r.documentKey))].sort(), ['paper_b', 'paper_c']);

  // 3. P0-6: expandPostRerankContext mid-query replacement
  resetPaperA(0);
  const expandRace = withRaceHook(
    'expandPostRerankContext',
    () => library.exec("UPDATE paper_pdf_sources SET source_revision=1, source_paused=1, primary_attachment_id='att_a2' WHERE paper_id='paper_a'"),
    () => store.expandPostRerankContext({
      chunks: [
        { documentKey: 'paper_a', sourceType: 'pdf-text', chunkId: 'paper_a-c0', text: 'RaceSharedToken OldAlphaTokenV0 See Section 2 for details.' },
        { documentKey: 'paper_b', sourceType: 'pdf-text', chunkId: 'paper_b-c0', text: 'RaceSharedToken StableBetaToken See Section 2 for details.' },
      ],
    }),
  );
  assert.equal(expandRace.calls, 2);
  assert.deepEqual(expandRace.result.results.map((r: any) => r.documentKey), ['paper_b']);
  assert.ok(!JSON.stringify(expandRace.result).includes('OldAlphaTokenV0'));

  // 4. P0-9: listDocumentSimilarities mid-query replacement
  resetPaperA(0);
  const simRace = withRaceHook(
    'listDocumentSimilarities',
    () => library.exec("UPDATE paper_pdf_sources SET source_revision=1, source_paused=1, primary_attachment_id='att_a2' WHERE paper_id='paper_a'"),
    () => store.listDocumentSimilarities({ strategy: 'global-top', minSimilarity: 0.1 }),
  );
  assert.equal(simRace.calls, 2);
  assert.ok(simRace.result.length >= 1, 'unaffected papers B and C should keep similarity edge');
  for (const edge of simRace.result) {
    assert.notEqual(edge.sourceDocumentKey, 'paper_a');
    assert.notEqual(edge.targetDocumentKey, 'paper_a');
  }

  // 5. P0-9: getDocumentOutlineTree mid-query replacement returns post-recheck sourceRevision (not stale pre-query 0!)
  resetPaperA(0);
  const outlineRace = withRaceHook(
    'getDocumentOutlineTree',
    () => library.exec("UPDATE paper_pdf_sources SET source_revision=2, source_paused=1, primary_attachment_id='att_a3' WHERE paper_id='paper_a'"),
    () => store.getDocumentOutlineTree({ documentKey: 'paper_a' }),
  );
  assert.equal(outlineRace.calls, 2);
  assert.deepEqual(outlineRace.result.nodes, []);
  assert.equal(outlineRace.result.sourceRevision, 2, 'must return post-recheck active sourceRevision');
});

test('synchronized mid-query replacement races in MCP readPaperContent, hybrid searchKnowledgeBase, graph, graphSummary, and QA toolbox', async (t) => {
  const { dir, paths, library, store } = fullSchemaFixture(t);
  const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
  const { readPaperContent } = require('../electron/mcp/domains/rag.cjs');
  const { getPaperGraphNeighbors } = require('../electron/mcp/domains/graph.cjs');
  const { getLibraryGraphSummary } = require('../electron/mcp/domains/graphSummary.cjs');
  const { createQaRetrievalToolbox } = require('../electron/backend/qaRetrievalToolbox.cjs');
  const retrieval = require('../electron/backend/rag/retrieval.cjs');
  const { buildEmbeddingModelKey } = require('../src/shared/embeddingConfig.cjs');
  const embeddingModelKey = buildEmbeddingModelKey({
    baseUrl: 'https://example.invalid/v1',
    model: 'mock-embed',
    dimensions: 3,
  });

  const seedPaper = (documentKey: string, token: string, embedding: number[]) => {
    store.indexDocument({
      documentKey,
      sourceType: 'pdf-text',
      title: documentKey,
      sourceRevision: 0,
      sourceSignature: `sig-${documentKey}`,
      embeddingModelKey,
      totalChunkCount: 1,
      chunks: [
        {
          chunkId: `${documentKey}-c0`,
          chunkIndex: 0,
          pageIndex: 0,
          sectionId: 'sec-intro',
          sectionPath: ['Intro'],
          text: `McpRaceShared ${token} detailed content`,
          embedding,
        },
      ],
    });
  };
  seedPaper('paper_a', 'McpOldTokenA', [1, 0, 0]);
  seedPaper('paper_b', 'McpHealthyTokenB', [0.96, 0.28, 0]);
  seedPaper('paper_c', 'McpHealthyTokenC', [0.95, 0.31, 0]);

  const resetPaperA = () => {
    library.exec("UPDATE paper_pdf_sources SET source_revision=0, source_paused=0, primary_attachment_id='att_a1', source_status='single' WHERE paper_id='paper_a'");
    const rag = new DatabaseSync(paths.ragDatabasePath);
    try {
      rag.exec('CREATE TABLE IF NOT EXISTS rag_pdf_sources(paper_id TEXT PRIMARY KEY, source_revision INTEGER NOT NULL)');
      rag.exec("INSERT INTO rag_pdf_sources VALUES ('paper_a', 0) ON CONFLICT(paper_id) DO UPDATE SET source_revision=0");
    } finally {
      rag.close();
    }
  };

  // 1. P0-9: MCP readPaperContent mid-query replacement (post-query barrier recheck discards stale chunks)
  resetPaperA();
  let ragReadHookFired = false;
  const readRaceService = {
    appPaths: paths,
    getLibraryDb: () => new DatabaseSync(paths.libraryDatabasePath, { readOnly: true }),
    getExcludedPaperIds: () => new Set(),
    getRagDb: () => {
      const db = new DatabaseSync(paths.ragDatabasePath, { readOnly: true });
      const origPrepare = db.prepare.bind(db);
      db.prepare = ((sql: string) => {
        const stmt = origPrepare(sql);
        if (!ragReadHookFired && /FROM rag_chunks/i.test(sql)) {
          const origAll = stmt.all.bind(stmt);
          stmt.all = (...params: any[]) => {
            const rows = origAll(...params);
            if (!ragReadHookFired) {
              ragReadHookFired = true;
              // Mid-query replacement right after rag_chunks rows were read!
              library.exec("UPDATE paper_pdf_sources SET source_revision=1, source_paused=1, primary_attachment_id='att_a2' WHERE paper_id='paper_a'");
            }
            return rows;
          };
        }
        return stmt;
      }) as any;
      return db;
    },
  };
  const readRaceRes = readPaperContent(readRaceService, { paperId: 'paper_a', pageNumber: 1 });
  assert.equal(ragReadHookFired, true);
  assert.deepEqual(readRaceRes.chunks, []);
  assert.equal(readRaceRes.locatorState, 'source-limited');

  // 2. MCP hybrid searchKnowledgeBase mid-query replacement during async embedQuery
  resetPaperA();
  mkdirSync(path.join(dir, '.settings'), { recursive: true });
  writeFileSync(
    path.join(dir, '.settings', 'paperquay.config.json'),
    JSON.stringify({
      settings: {
        embeddingProvider: 'openai',
        embeddingModel: 'mock-embed',
        embeddingBaseUrl: 'https://example.invalid/v1',
        embeddingDimensions: 3,
      },
    }),
  );
  let embedFired = false;
  const hybridService = new PaperQuayKnowledgeService({
    dataDir: dir,
    embedFn: async () => {
      embedFired = true;
      // Mid-query replacement after FTS ran and before vector retrieval & post-recheck.
      library.exec("UPDATE paper_pdf_sources SET source_revision=1, source_paused=1, primary_attachment_id='att_a2' WHERE paper_id='paper_a'");
      return [1, 0, 0];
    },
  });
  t.after(() => hybridService.close());
  const hybridRes = await hybridService.searchKnowledgeBase({ query: 'McpRaceShared', mode: 'hybrid', limit: 20 });
  assert.equal(embedFired, true);
  assert.ok(!hybridRes.results.some((r: any) => r.paperId === 'paper_a' || String(r.text).includes('McpOldTokenA')));
  assert.deepEqual([...new Set(hybridRes.results.map((r: any) => r.paperId))].sort(), ['paper_b', 'paper_c']);

  // 3. MCP graph.cjs getPaperGraphNeighbors mid-query replacement during listDocumentSimilarities
  resetPaperA();
  const origListSims = retrieval.listDocumentSimilarities;
  let graphSimCalls = 0;
  retrieval.listDocumentSimilarities = function wrapped(...args: any[]) {
    graphSimCalls += 1;
    const out = origListSims.apply(this, args);
    if (graphSimCalls === 1) {
      library.exec("UPDATE paper_pdf_sources SET source_revision=1, source_paused=1, primary_attachment_id='att_a2' WHERE paper_id='paper_a'");
    }
    return out;
  };
  try {
    const graphRes = getPaperGraphNeighbors(hybridService, {
      paperId: 'paper_b',
      includeCitations: false,
      includeCustomRelations: false,
      includeCoAuthors: false,
      includeNotes: false,
      includeSemantic: true,
      minCenteredCosine: 0,
    });
    assert.equal(graphSimCalls, 2);
    assert.ok(!graphRes.semanticNeighbors.some((n: any) => n.paperId === 'paper_a'));
  } finally {
    retrieval.listDocumentSimilarities = origListSims;
  }

  // 4. MCP graphSummary.cjs getLibraryGraphSummary mid-query replacement during rag_indexes scan
  resetPaperA();
  let summaryHookFired = false;
  const summaryRaceService = {
    appPaths: paths,
    getLibraryDb: () => new DatabaseSync(paths.libraryDatabasePath, { readOnly: true }),
    getExcludedPaperIds: () => hybridService.getExcludedPaperIds(),
    getRagDb: () => {
      const db = new DatabaseSync(paths.ragDatabasePath, { readOnly: true });
      const origPrepare = db.prepare.bind(db);
      db.prepare = ((sql: string) => {
        const stmt = origPrepare(sql);
        if (!summaryHookFired && /FROM rag_indexes/i.test(sql)) {
          const origAll = stmt.all.bind(stmt);
          stmt.all = (...params: any[]) => {
            const rows = origAll(...params);
            if (!summaryHookFired) {
              summaryHookFired = true;
              library.exec("UPDATE paper_pdf_sources SET source_status='ambiguous' WHERE paper_id='paper_a'");
            }
            return rows;
          };
        }
        return stmt;
      }) as any;
      return db;
    },
  };
  const summaryRes = getLibraryGraphSummary(summaryRaceService, {
    includeCitationHubs: false,
    includeAuthorVariants: false,
    includeTagCooccurrence: false,
    includeInstitutions: false,
    includeIsolated: false,
  });
  assert.equal(summaryHookFired, true);
  assert.equal(summaryRes.overview.semanticCoverage.indexedRagEnabledPapers, 2);

  // 5. qaRetrievalToolbox direct/worker graph neighbors mid-query replacement
  resetPaperA();
  let qaSimCalls = 0;
  const racingRagStore = {
    available: true,
    listDocumentSimilarities(req: any) {
      qaSimCalls += 1;
      const out = store.listDocumentSimilarities(req);
      if (qaSimCalls === 1) {
        library.exec("UPDATE paper_pdf_sources SET source_revision=1, source_paused=1, primary_attachment_id='att_a2' WHERE paper_id='paper_a'");
      }
      return out;
    },
  };
  const toolbox = createQaRetrievalToolbox({
    appPaths: paths,
    scopeMode: 'library',
    ragStore: racingRagStore,
    includeGraphTool: true,
  });
  const qaGraph = await toolbox.execute('get_paper_graph_neighbors', {
    paperRef: 'paper_b',
    includeCitations: false,
    includeCustomRelations: false,
    includeCoAuthors: false,
    includeNotes: false,
    includeSemantic: true,
  });
  assert.ok(qaSimCalls >= 2);
  assert.ok(!(qaGraph.semanticNeighbors ?? []).some((n: any) => n.paperId === 'paper_a'));
});

test('delayed async indexing writebacks (lexical, vector, staged rebuild, attachment mismatch) discard cleanly without mutating live rev-1 index', (t) => {
  const { library, store } = fullSchemaFixture(t);

  // Start a rev-0 staged rebuild and a rev-0 lexical index before replacement.
  const rev0Base = {
    documentKey: 'paper_a',
    sourceType: 'pdf-text',
    title: 'Paper A',
    sourceRevision: 0,
    primaryAttachmentId: 'att_a1',
    sourceSignature: 'sig-v0',
    embeddingModelKey: 'model-v1',
    totalChunkCount: 1,
  };
  store.indexDocumentLexical({
    ...rev0Base,
    chunks: [{ chunkId: 'v0-c0', chunkIndex: 0, pageIndex: 0, text: 'DelayedOldV0Token' }],
  });
  store.prepareStagedRebuild({ ...rev0Base, sourceSignature: 'sig-v0-staged' });
  store.stageEmbeddedChunks({
    ...rev0Base,
    chunks: [{ chunkId: 'v0-c0', chunkIndex: 0, pageIndex: 0, text: 'DelayedOldV0Token', embedding: [1, 0] }],
  });

  // PDF is replaced -> revision 1, paused, new primary attachment att_a2, then explicitly rebuilt with rev-1 content.
  library.exec("UPDATE paper_pdf_sources SET source_revision=1, source_paused=1, primary_attachment_id='att_a2' WHERE paper_id='paper_a'");
  store.indexDocument({
    documentKey: 'paper_a',
    sourceType: 'pdf-text',
    title: 'Paper A v2',
    sourceRevision: 1,
    primaryAttachmentId: 'att_a2',
    rebuild: true,
    sourceSignature: 'sig-v1',
    embeddingModelKey: 'model-v1',
    totalChunkCount: 1,
    chunks: [{ chunkId: 'v1-c0', chunkIndex: 0, pageIndex: 0, text: 'LiveFreshV1Token', embedding: [0, 1] }],
  });

  // Release delayed rev-0 writebacks — every single one must fail without mutating the live rev-1 index.
  assert.throws(() => store.attachChunkVectors({
    ...rev0Base,
    chunks: [{ chunkId: 'v0-c0', embedding: [1, 0] }],
  }), /source_revision/);
  assert.throws(() => store.finalizeDocumentIndex(rev0Base), /source_revision/);
  assert.throws(() => store.commitStagedRebuild({ ...rev0Base, sourceSignature: 'sig-v0-staged' }), /source_revision/);
  assert.throws(() => store.reportFailure({ ...rev0Base, errorMessage: 'late fail' }), /source_revision/);
  assert.throws(() => store.saveDocumentOverview({ ...rev0Base, overviewJson: { summary: 'DelayedOldV0Token' } }), /source_revision/);
  assert.throws(() => store.saveNodeSummary({ ...rev0Base, nodeId: 'n1', summaryText: 'DelayedOldV0Token' }), /source_revision/);

  // Also reject matching revision with mismatched primaryAttachmentId.
  assert.throws(() => store.indexDocument({
    ...rev0Base,
    sourceRevision: 1,
    primaryAttachmentId: 'att_a1',
    chunks: [{ chunkId: 'wrong-att', chunkIndex: 0, pageIndex: 0, text: 'DelayedOldV0Token', embedding: [1, 0] }],
  }), /rag_source_attachment_mismatch/);

  // Verify live rev-1 index is completely intact and rev-0 token has zero hits.
  assert.deepEqual(store.retrieveKeywordChunks({ queryText: 'DelayedOldV0Token', topK: 10 }), []);
  const liveHits = store.retrieveKeywordChunks({ queryText: 'LiveFreshV1Token', topK: 10 });
  assert.equal(liveHits.length, 1);
  assert.equal(liveHits[0].documentKey, 'paper_a');
  assert.equal(store.getDocumentIndexStatus({ documentKey: 'paper_a', sourceType: 'pdf-text' }).status, 'ready');
});
