import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';

const require = createRequire(import.meta.url);
const { createEvidenceRegistry, estimateTokens } = require('../electron/backend/qaEvidenceRegistry.cjs');
const { createQaRetrievalToolbox, getToolDefinitions } = require('../electron/backend/qaRetrievalToolbox.cjs');
const { createRagStore } = require('../electron/backend/ragStore.cjs');
const { createRagWorkerStore, RAG_WORKER_METHODS } = require('../electron/backend/ragWorkerHost.cjs');
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');

function chunk(documentKey = 'a', overrides = {}) {
  return { documentKey, sourceType: 'pdf-text', chunkId: `${documentKey}-1`, chunkIndex: 0, pageIndex: 0, text: 'rotor evidence', channels: ['fts'], ...overrides };
}

function mockStore(overrides = {}) {
  return {
    retrieveKeywordChunks: () => [chunk()],
    retrieveDocumentChunks: () => [chunk()],
    readDocumentPages: () => ({ slices: [chunk()], truncated: false }),
    getChunkContext: () => ({ slices: [chunk()], sectionPath: ['Methods'] }),
    listIndexStatuses: () => [{ documentKey: 'a', sourceType: 'pdf-text', status: 'ready' }],
    ...overrides,
  };
}

function toolbox(overrides = {}) {
  return createQaRetrievalToolbox({ scopeMode: 'current', currentDocumentKey: 'native-library:a', ragStore: mockStore(), ...overrides });
}

function sqliteFixture(t, options = {}) {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'paperquay-qa-toolbox-'));
  const appPaths = {
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
    ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite'),
  };
  /** @type {any} */
  const store = createRagStore(appPaths, options);
  const library = new DatabaseSync(appPaths.libraryDatabasePath);
  library.exec(`
    CREATE TABLE papers (id TEXT PRIMARY KEY, title TEXT, year TEXT, doi TEXT, rag_enabled INTEGER DEFAULT 1);
    INSERT INTO papers VALUES ('a', 'Rotor A', '2024', '10/a', 1), ('b', 'Rotor B', '2025', '10/b', 1), ('c', 'Secret C', '2026', '10/c', 0);
    CREATE TABLE paper_references (paper_id TEXT, seq INTEGER, title TEXT, doi TEXT, authors TEXT, year TEXT);
    INSERT INTO paper_references VALUES ('a', 18, 'Rotor B', '10/b', 'Jane Doe', '2025'),
      ('a', 19, 'Unindexed source', '10/missing', 'John Smith', '2020');
  `);
  t.after(() => {
    store.close();
    library.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  function index(documentKey, sourceType = 'pdf-text', chunks = null, extra = {}) {
    store.indexDocument({
      documentKey, sourceType, title: `Paper ${documentKey}`, sourceSignature: `sig-${documentKey}`,
      embeddingModelKey: 'model-a',
      chunks: (chunks ?? [chunk(documentKey)]).map((row) => ({ ...row, embedding: [1, 0, 0, 0] })),
      ...extra,
    });
  }
  return { store, library, appPaths, dataDir, index };
}

function deferred() {
  /** @type {(value?: any) => void} */
  let resolve = () => {};
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test('OpenAI definitions expose Batch 4 read-only tools per scope and honor includeNotes opt-out', async () => {
  const currentDefs = getToolDefinitions({ scopeMode: 'current' });
  assert.equal(currentDefs.length, 7);
  assert.ok(currentDefs.some((d) => d.function.name === 'read_paper_figure'));
  assert.ok(currentDefs.some((d) => d.function.name === 'search_notes_and_annotations'));
  assert.ok(!currentDefs.some((d) => d.function.name === 'list_scope_papers'));
  assert.ok(!currentDefs.some((d) => d.function.name === 'get_paper_graph_neighbors'));

  const selectedDefs = getToolDefinitions({ scopeMode: 'selected' });
  assert.equal(selectedDefs.length, 8);
  assert.ok(selectedDefs.every((d) => d.type === 'function' && d.function.parameters.additionalProperties === false));
  assert.ok(selectedDefs.some((d) => d.function.name === 'list_scope_papers'));
  assert.ok(!selectedDefs.some((d) => d.function.name === 'get_paper_graph_neighbors'));

  const libraryDefs = getToolDefinitions({ scopeMode: 'library' });
  assert.equal(libraryDefs.length, 9);
  assert.ok(libraryDefs.every((d) => d.type === 'function' && d.function.parameters.additionalProperties === false));
  assert.ok(libraryDefs.some((d) => d.function.name === 'list_scope_papers'));
  assert.ok(libraryDefs.some((d) => d.function.name === 'get_paper_graph_neighbors'));

  const noNotesDefs = getToolDefinitions({ scopeMode: 'library', includeNotes: false });
  assert.equal(noNotesDefs.length, 8);
  assert.ok(!noNotesDefs.some((d) => d.function.name === 'search_notes_and_annotations'));

  assert.equal((await toolbox().execute('list_scope_papers')).error, 'SCOPE_DENIED');
  assert.equal((await toolbox().execute('get_paper_graph_neighbors', { paperRef: 'a' })).error, 'SCOPE_DENIED');
  assert.equal((await toolbox({ scopeMode: 'selected', allowedPaperIds: ['a'] }).execute('get_paper_graph_neighbors', { paperRef: 'a' })).error, 'SCOPE_DENIED');
  assert.equal((await toolbox({ includeNotes: false }).execute('search_notes_and_annotations', { query: 'test' })).error, 'TOOL_DISABLED');
});

test('current and selected reject cross-scope real IDs, aliases, P handles and S anchors', async () => {
  const papers = [{ paperId: 'a', documentKey: 'native-library:a' }, { paperId: 'b' }];
  const registry = createEvidenceRegistry({ papers, seedCitations: [chunk('b')] });
  for (const scopeMode of ['current', 'selected']) {
    const box = toolbox({ scopeMode, papers, registry, allowedPaperIds: ['a'] });
    for (const paperRef of ['b', 'native-library:b', 'P2', 'P999']) {
      for (const name of ['get_paper_outline', 'lookup_references', 'read_paper_pages']) {
        assert.equal((await box.execute(name, { paperRef, pageStart: 1 })).error, 'SCOPE_DENIED', `${scopeMode}: ${name} ${paperRef}`);
      }
      assert.equal((await box.execute('search_evidence', { query: 'rotor', paperRefs: [paperRef] })).error, 'SCOPE_DENIED');
    }
    assert.equal((await box.execute('expand_chunk_context', { citationId: 'S1' })).error, 'SCOPE_DENIED');
  }
  assert.deepEqual((await toolbox({ scopeMode: 'selected', allowedPaperIds: [] })
    .execute('search_evidence', { query: 'rotor' })).evidence, []);
});

test('search filters unexpected worker rows and resolves P1/native aliases', async () => {
  /** @type {any} */
  let request;
  const box = toolbox({
    papers: [{ paperId: 'a', documentKey: 'native-library:a', title: 'A' }],
    ragStore: mockStore({ retrieveKeywordChunks: (value) => { request = value; return [chunk('a'), chunk('b')]; } }),
  });
  const result = await box.execute('search_evidence', { query: 'rotor', paperRefs: ['P1'] });
  assert.deepEqual(request.documentKeys.sort(), ['a', 'native-library:a']);
  assert.equal(result.evidence.length, 1);
  assert.equal(result.evidence[0].citationId, 'S1');
  assert.equal(box.registry.listCitations()[0].id, 'cite:1');
  assert.equal(box.registry.listCitations()[0].label, '1');
  assert.equal(result.evidence[0].pageNumber, 1);
  assert.deepEqual(result.evidence[0].channels, ['fts']);
  const second = await box.execute('search_evidence', { query: 'rotor', paperRefs: ['a'] });
  assert.equal(second.evidence[0].alreadySeen, true);
  assert.equal(second.evidence[0].citationId, 'S1');
  assert.equal(second.evidence[0].text, undefined);
});

test('keyword mode and missing embedding make zero embedding requests; limits clamp to 1..10', async () => {
  let calls = 0;
  const limits = [];
  const ragStore = mockStore({ retrieveKeywordChunks: (request) => { limits.push(request.topK); return [chunk()]; } });
  for (const embedding of [undefined, {}, { model: 'embedding-test', baseUrl: 'https://unused.invalid' }]) {
    const box = toolbox({ embedding, ragStore, embedTexts: () => { calls += 1; throw new Error('must not embed'); } });
    assert.equal((await box.execute('search_evidence', { query: 'rotor', mode: 'keyword', limit: 99 })).retrievalMode, 'keyword');
    if (!embedding?.model) assert.equal((await box.execute('search_evidence', { query: 'rotor', limit: -9 })).retrievalMode, 'keyword');
  }
  assert.equal(calls, 0);
  assert.deepEqual(limits, [10, 1, 10, 1, 10]);
});

test('same-turn normalized queries share an in-flight embedding; signals/config pass through', { timeout: 2000 }, async () => {
  const entered = deferred();
  const vector = deferred();
  const controller = new AbortController();
  let calls = 0;
  const requests = [];
  const config = { model: 'test-model', dimensions: 4, baseUrl: 'https://unused.invalid' };
  const box = toolbox({
    embedding: config, signal: controller.signal,
    embedTexts: (texts, embedding) => {
      calls += 1;
      assert.deepEqual(texts, ['finite element']);
      assert.equal(embedding.signal, controller.signal);
      assert.equal(embedding.model, config.model);
      assert.equal(embedding.dimensions, 4);
      entered.resolve();
      return vector.promise;
    },
    ragStore: mockStore({ retrieveDocumentChunks: (request) => { requests.push(request); return [chunk()]; } }),
  });
  const first = box.execute('search_evidence', { query: ' ﬁnite\u200b element ' });
  await entered.promise;
  const second = box.execute('search_evidence', { query: 'finite element' });
  vector.resolve([[1, 0, 0, 0]]);
  await Promise.all([first, second]);
  await box.execute('search_evidence', { query: 'finite element' });
  assert.equal(calls, 1);
  assert.equal(requests.length, 3);
  assert.ok(requests.every((request) => request.queryText === 'finite element' && request.queryEmbedding[0] === 1));
  assert.equal(box.registry.listCitations().length, 1);
});

test('failed embeddings are evicted so a later call can retry', async () => {
  let calls = 0;
  const box = toolbox({ embedding: { model: 'test' }, embedTexts: async () => {
    calls += 1;
    if (calls === 1) throw new Error('temporary failure');
    return [[1, 0, 0, 0]];
  } });
  assert.equal((await box.execute('search_evidence', { query: 'rotor' })).error, 'TOOL_FAILED');
  assert.equal((await box.execute('search_evidence', { query: 'rotor' })).evidence.length, 1);
  assert.equal(calls, 2);
});

test('library executes three exclusion checkpoints on a stable read', async () => {
  let checks = 0;
  const box = toolbox({ scopeMode: 'library', excludedRagKeys: () => { checks += 1; return new Set(); } });
  assert.equal((await box.execute('search_evidence', { query: 'rotor' })).evidence.length, 1);
  assert.equal(checks, 3);
});

test('library rechecks up to three retrieval attempts and filters the last changed exclusion set', async () => {
  const blocked = new Set();
  const requests = [];
  let calls = 0;
  const box = toolbox({
    scopeMode: 'library', excludedRagKeys: () => new Set(blocked),
    ragStore: mockStore({ retrieveKeywordChunks: (request) => {
      requests.push(request);
      calls += 1;
      blocked.add(['a', 'b', 'c'][calls - 1]);
      return [chunk('a'), chunk('b'), chunk('c'), chunk('d')];
    } }),
  });
  const result = await box.execute('search_evidence', { query: 'rotor' });
  assert.equal(calls, 3);
  assert.ok(requests[1].excludedDocumentKeys.includes('native-library:a'));
  assert.ok(requests[2].excludedDocumentKeys.includes('b'));
  assert.deepEqual(result.evidence.map((entry) => entry.documentKey), ['d']);
  assert.deepEqual(box.registry.listCitations().map((entry) => entry.documentKey), ['d']);
});

test('SQLite mid-retrieval ragEnabled=false is rechecked and never enters results or citations', async (t) => {
  const { store, library, appPaths, index } = sqliteFixture(t);
  index('a'); index('b');
  let first = true;
  const box = toolbox({ scopeMode: 'library', appPaths, ragStore: {
    ...store, retrieveKeywordChunks(request) {
      const rows = store.retrieveKeywordChunks(request);
      if (first) { first = false; library.prepare('UPDATE papers SET rag_enabled = 0 WHERE id = ?').run('b'); }
      return rows;
    },
  } });
  const result = await box.execute('search_evidence', { query: 'rotor' });
  assert.deepEqual(result.evidence.map((entry) => entry.documentKey), ['a']);
  assert.ok(box.registry.listCitations().every((citation) => citation.documentKey === 'a'));
  assert.equal((await box.execute('read_paper_pages', { paperRef: 'b', pageStart: 1 })).error, 'SCOPE_DENIED');
  assert.equal((await box.execute('search_evidence', { query: 'rotor', paperRefs: ['b'] })).error, 'SCOPE_DENIED');
});

test('the third checkpoint catches a final exclusion change even without a retrieval retry', async () => {
  let checks = 0;
  const box = toolbox({ scopeMode: 'library', excludedRagKeys: () => ++checks >= 3 ? ['a'] : [] });
  const result = await box.execute('search_evidence', { query: 'rotor' });
  assert.deepEqual(result.evidence, []);
  assert.deepEqual(box.registry.listCitations(), []);
});

test('read pages truncate to three, prefer MinerU per page, and fall back to ready PDF pages', async (t) => {
  const { store, index } = sqliteFixture(t);
  index('a', 'pdf-text', [0, 1, 2, 3].map((pageIndex) => chunk('a', { chunkId: `pdf-${pageIndex}`, chunkIndex: pageIndex, pageIndex, text: `PDF page ${pageIndex + 1}` })));
  index('a', 'mineru-markdown', [0, 2].map((pageIndex) => chunk('a', { chunkId: `mineru-${pageIndex}`, chunkIndex: pageIndex, pageIndex, text: `Repaired MinerU page ${pageIndex + 1}` })), { ragSourceMode: 'hybrid' });
  const result = store.readDocumentPages({ documentKey: 'a', pageStart: 1, pageEnd: 20, sourceType: 'auto' });
  assert.equal(result.truncated, true);
  assert.equal(result.pageEnd, 3);
  assert.match(result.message, /3/);
  assert.deepEqual(result.slices.map((slice) => [slice.pageIndex, slice.sourceType]), [[0, 'mineru-markdown'], [1, 'pdf-text'], [2, 'mineru-markdown']]);
  const box = toolbox({ ragStore: store });
  const read = await box.execute('read_paper_pages', { pageStart: 1, pageEnd: 20 });
  assert.equal(read.pageEnd, 3);
  assert.equal(read.truncated, true);
  assert.deepEqual(read.evidence.map((row) => row.pageNumber), [1, 2, 3]);
  assert.deepEqual(box.registry.listCitations().map((citation) => citation.id), ['cite:1', 'cite:2', 'cite:3']);
  assert.ok(read.evidence[0].text.includes('Repaired MinerU'));
  const again = await box.execute('read_paper_pages', { pageStart: 1 });
  assert.equal(again.evidence[0].citationId, 'S1');
  assert.equal(again.evidence[0].alreadySeen, true);
  assert.deepEqual(store.readDocumentPages({ documentKey: 'a', pageStart: 1, sourceType: 'pdf-text' }).slices.map((slice) => slice.chunkId), ['pdf-0']);
});

test('page validation, source validation, ready status and exclusions are enforced in SQLite', async (t) => {
  const { store, index } = sqliteFixture(t);
  index('a'); index('b', 'pdf-text', null, { totalChunkCount: 10 });
  for (const args of [{ pageStart: 0 }, { pageStart: 1.5 }, { pageStart: 2, pageEnd: 1 }, { pageStart: 1, sourceType: 'note' }]) {
    assert.throws(() => store.readDocumentPages({ documentKey: 'a', ...args }));
    assert.equal((await toolbox({ ragStore: store }).execute('read_paper_pages', args)).error, 'INVALID_ARGUMENT');
  }
  assert.deepEqual(store.readDocumentPages({ documentKey: 'b', pageStart: 1 }).slices, []);
  assert.deepEqual(store.readDocumentPages({ documentKey: 'a', pageStart: 1, excludedDocumentKeys: ['native-library:a'] }).slices, []);
});

test('S2 expansion uses the original key, clamps neighbor counts, dedupes and rejects foreign slices', async () => {
  /** @type {any} */
  let request;
  const box = toolbox({
    seedCitations: [chunk('a', { chunkId: 'seed' }), chunk('native-library:a')],
    ragStore: mockStore({ getChunkContext: (value) => {
      request = value;
      return { sectionPath: ['Methods'], slices: [
        { chunkId: 'native-library:a-1', text: 'original', pageIndex: 0 },
        { chunkId: 'neighbor', text: 'next', pageIndex: 1 },
        chunk('b'),
      ] };
    } }),
  });
  const result = await box.execute('expand_chunk_context', { citationId: 'S2', before: 50, after: -1 });
  assert.equal(request.documentKey, 'native-library:a');
  assert.equal(request.chunkId, 'native-library:a-1');
  assert.equal(request.before, 4);
  assert.equal(request.after, 0);
  assert.deepEqual(result.evidence.map((entry) => [entry.citationId, entry.alreadySeen]), [['S2', true], ['S3', false]]);
  for (const citationId of ['s2', '2', 'cite:2']) {
    const repeated = await box.execute('expand_chunk_context', { citationId });
    assert.deepEqual(repeated.evidence.map((entry) => entry.citationId), ['S2', 'S3']);
    assert.ok(repeated.evidence.every((entry) => entry.alreadySeen));
  }
  assert.equal((await box.execute('expand_chunk_context', { citationId: 'S999' })).error, 'INVALID_ARGUMENT');
});

test('expansion is denied when its paper is excluded during the await', async () => {
  let excluded = [];
  const box = toolbox({
    seedCitations: [chunk()], excludedRagKeys: () => excluded,
    ragStore: mockStore({ getChunkContext: async () => {
      excluded = ['native-library:a'];
      return { slices: [chunk('a', { chunkId: 'new', text: 'must not leak' })] };
    } }),
  });
  assert.equal((await box.execute('expand_chunk_context', { citationId: 'S1' })).error, 'SCOPE_DENIED');
  assert.equal(box.registry.listCitations().length, 1);
});

test('all evidence tools enforce per-call token limits and the cumulative evidence ceiling', async () => {
  const longText = ('中文 "quoted" \n \\formula ').repeat(5000);
  /** @type {Array<[string, Record<string, any>, number]>} */
  const toolCases = [
    ['search_evidence', { query: 'rotor' }, 2500],
    ['read_paper_pages', { pageStart: 1 }, 2800],
    ['expand_chunk_context', { citationId: 'S1' }, 1800],
  ];
  for (const [name, args, cap] of toolCases) {
    const box = toolbox({
      seedCitations: name === 'expand_chunk_context' ? [chunk()] : [],
      ragStore: mockStore({
        retrieveKeywordChunks: () => [chunk('a', { chunkId: 'long', text: longText })],
        readDocumentPages: () => ({ slices: [chunk('a', { chunkId: 'long', text: longText })] }),
        getChunkContext: () => ({ slices: [chunk('a', { chunkId: 'long', text: longText })] }),
      }),
    });
    const result = await box.execute(name, args);
    assert.ok(!result.error, JSON.stringify(result));
    assert.ok(estimateTokens(JSON.stringify(result)) <= cap, `${name}: ${estimateTokens(JSON.stringify(result))} > ${cap}`);
    assert.equal(result.truncated, true);
  }
  const box = toolbox({ maxEvidenceTokens: 3 });
  const result = await box.execute('search_evidence', { query: 'rotor' });
  assert.ok(box.registry.getBudget().usedEvidenceTokens <= 3);
  assert.equal(result.truncated, true);
});

for (const prefix of ['standalone', 'zotero-local']) {
  test(`${prefix} uses effective snapshots and RAG pages without a library row`, async () => {
    const documentKey = `${prefix}:local-document`;
    const box = toolbox({
      currentDocumentKey: documentKey,
      outlineSnapshot: [{ title: 'Repaired heading', level: 1, pageNumber: 2 }],
      referencesSnapshot: [{ seq: 18, title: 'Local reference' }],
      ragStore: mockStore({
        readDocumentPages: () => ({ slices: [chunk(documentKey, { pageIndex: 1, text: 'Effective repaired paragraph' })] }),
      }),
    });
    assert.equal((await box.execute('get_paper_outline')).sections[0].title, 'Repaired heading');
    assert.equal((await box.execute('lookup_references', { query: '[18]' })).references[0].title, 'Local reference');
    assert.equal((await box.execute('read_paper_pages', { pageStart: 2 })).evidence[0].text, 'Effective repaired paragraph');
    assert.equal(box.registry.listCitations().length, 1, 'metadata is not registered as evidence');
    const fallback = await toolbox({ currentDocumentKey: documentKey }).execute('lookup_references');
    assert.deepEqual(fallback, { available: false, reason: 'non-library-document', references: [] });
  });
}

test('outline snapshots clamp maxDepth to 1..4 and cap at 80 sections without citations', async () => {
  const box = toolbox({ outlineSnapshot: Array.from({ length: 100 }, (_, i) => ({ title: `Section ${i}`, level: i % 4 + 1, pageIndex: i })) });
  const result = await box.execute('get_paper_outline', { maxDepth: 99 });
  assert.equal(result.sections.length, 80);
  assert.equal(result.truncated, true);
  assert.equal(result.sections[0].pageNumber, 1);
  assert.equal((await box.execute('get_paper_outline', { maxDepth: 1 })).sections.length, 25);
  assert.deepEqual(box.registry.listCitations(), []);
});

test('outline falls back to ready rag_chunks.section_path for non-library documents', async (t) => {
  const { appPaths, index, store } = sqliteFixture(t);
  index('standalone:x', 'pdf-text', [chunk('standalone:x', { sectionPath: ['Methods', 'Setup'], pageIndex: 4 })]);
  const box = toolbox({ currentDocumentKey: 'standalone:x', appPaths, ragStore: store });
  const result = await box.execute('get_paper_outline');
  assert.deepEqual(result.sections, [{ title: 'Setup', level: 2, pageNumber: 5 }]);
  assert.deepEqual(box.registry.listCitations(), []);
});

test('library references support query/limit, inLibrary and inScopePaperRef without citations', async (t) => {
  const { store, appPaths, library } = sqliteFixture(t);
  const box = toolbox({ scopeMode: 'selected', allowedPaperIds: ['a', 'b'], appPaths, ragStore: store });
  const result = await box.execute('lookup_references', { paperRef: 'P1', query: '[18]', limit: 99 });
  assert.equal(result.references.length, 1);
  assert.equal(result.references[0].inLibrary, true);
  assert.equal(result.references[0].inScopePaperRef, 'P2');
  library.prepare('UPDATE papers SET rag_enabled = 0 WHERE id = ?').run('b');
  const excluded = await box.execute('lookup_references', { paperRef: 'a' });
  assert.equal(excluded.references[0].inLibrary, true);
  assert.equal(excluded.references[0].inScopePaperRef, null);
  assert.equal(excluded.references[1].inLibrary, false);
  assert.deepEqual(box.registry.listCitations(), []);
});

test('selected list applies metadata filters and excludes disabled or out-of-scope papers', async () => {
  const papers = [
    { paperId: 'a', title: 'Rotor A', year: '2024', authors: [{ name: 'Jane Doe' }, { name: 'John' }], categoryIds: ['cat'], ragEnabled: true },
    { paperId: 'b', title: 'Rotor B', year: '2025', authors: ['Jane Doe'], categoryIds: ['cat'], ragEnabled: false },
    { paperId: 'c', title: 'Rotor C', year: '2023', authors: ['Jane Doe'], categoryIds: ['cat'] },
    { paperId: 'd', title: 'Other', year: '2010', authors: ['Smith'], categoryIds: [] },
  ];
  const box = toolbox({ scopeMode: 'selected', allowedPaperIds: ['a', 'b', 'd'], papers });
  const result = await box.execute('list_scope_papers', { query: 'Rotor', author: 'Jane', yearFrom: 2020, yearTo: 2026, categoryId: 'cat', limit: 99 });
  assert.deepEqual(result.papers, [{ paperRef: 'P1', paperId: 'a', title: 'Rotor A', year: '2024', firstAuthor: 'Jane Doe', ragReady: true }]);
  papers[0].ragEnabled = false;
  assert.deepEqual((await box.execute('list_scope_papers')).papers.map((paper) => paper.paperId), ['d']);
  assert.equal((await box.execute('read_paper_pages', { paperRef: 'P1', pageStart: 1 })).error, 'SCOPE_DENIED');
});

test('library list paginates past excluded rows, caps at 15 and rechecks after readiness await', async () => {
  const papers = Array.from({ length: 70 }, (_, i) => ({ id: `p${i}`, title: `Paper ${i}`, authors: ['Jane'], ragEnabled: true }));
  const blocked = new Set(papers.slice(0, 50).map((paper) => paper.id));
  const box = toolbox({
    scopeMode: 'library', excludedRagKeys: () => blocked,
    knowledgeService: {
      searchPapers: ({ offset, limit }) => ({ papers: papers.slice(offset, offset + limit), total: Math.min(limit, papers.length - offset), matchedTotal: 70, hasMore: offset + limit < 70 }),
    },
    ragStore: mockStore({ listIndexStatuses: async () => { blocked.add('p50'); return []; } }),
  });
  const result = await box.execute('list_scope_papers', { limit: 99 });
  assert.equal(result.papers.length, 14);
  assert.ok(result.papers.every((paper) => Number(paper.paperId.slice(1)) > 50));
  assert.deepEqual(box.registry.listCitations(), []);
});

test('selected list can read metadata directly from an isolated library path', async (t) => {
  const { appPaths, store } = sqliteFixture(t);
  const box = toolbox({ scopeMode: 'selected', allowedPaperIds: ['a', 'c'], appPaths, ragStore: store });
  const result = await box.execute('list_scope_papers', { query: 'Rotor', yearFrom: 2020, limit: 15 });
  assert.deepEqual(result.papers.map((paper) => paper.paperId), ['a']);
  assert.equal(result.papers[0].paperRef, 'P1');
  assert.equal(result.papers[0].ragReady, false);
});

test('dataDir reuses real library search/reference services and never writes to the library', async (t) => {
  const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
  const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
  const originalClose = PaperQuayKnowledgeService.prototype.close;
  const released = new Set();
  const closeMock = t.mock.method(PaperQuayKnowledgeService.prototype, 'close', function () {
    released.add(this);
    return originalClose.call(this);
  });
  const dataDir = mkdtempSync(path.join(tmpdir(), 'paperquay-qa-metadata-'));
  const appPaths = { dataDir, libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite') };
  const library = createLibraryStore(appPaths);
  t.after(() => {
    library.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const db = library.getDatabase();
  const insert = db.prepare(`INSERT INTO papers
    (id, title, year, doi, imported_at, updated_at, reading_progress, is_favorite, source, sort_order, rag_enabled)
    VALUES (?, ?, '2025', ?, 1, 1, 0, 0, 'local', 0, ?)`);
  insert.run('a', 'Unrelated title', '10/a', 1);
  insert.run('b', 'Reference B', '10/b', 1);
  insert.run('c', 'Excluded', '10/c', 0);
  db.exec(`
    INSERT INTO paper_keywords (paper_id, keyword, sort_order) VALUES ('a', 'special-keyword', 0), ('c', 'special-keyword', 0);
    INSERT INTO authors (id, paper_id, name, sort_order) VALUES ('aa', 'a', 'Jane Doe', 0);
    INSERT INTO paper_references (id, paper_id, seq, title, doi, fetched_at) VALUES ('r1', 'a', 18, 'Reference B', '10/b', 1);
  `);
  const version = db.prepare('PRAGMA data_version').get().data_version;
  const box = toolbox({ scopeMode: 'library', appPaths });
  const listed = await box.execute('list_scope_papers', { query: 'special-keyword', author: 'Jane', yearFrom: 2024 });
  assert.deepEqual(listed.papers.map((paper) => paper.paperId), ['a'], 'keyword matches must survive post-filtering');
  assert.equal(listed.papers[0].firstAuthor, 'Jane Doe');
  const refs = await box.execute('lookup_references', { paperRef: listed.papers[0].paperRef, query: '[18]' });
  assert.equal(refs.references[0].inLibrary, true);
  assert.equal(box.registry.resolvePaperRef(refs.references[0].inScopePaperRef).paperId, 'b');
  const selected = toolbox({ scopeMode: 'selected', allowedPaperIds: ['a', 'b', 'c'], appPaths });
  assert.deepEqual((await selected.execute('list_scope_papers')).papers.map((paper) => paper.paperId).sort(), ['a', 'b']);
  assert.equal(db.prepare('PRAGMA data_version').get().data_version, version);
  box.close();
  box.dispose();
  selected.dispose();
  selected.close();
  assert.equal(closeMock.mock.callCount(), 2);
  assert.equal(released.size, 2, 'each internally created service is released exactly once');
  assert.equal((await box.execute('list_scope_papers')).error, 'TOOLBOX_CLOSED');
  assert.equal(closeMock.mock.callCount(), 2);
});

test('close and dispose are idempotent and never close an injected knowledge service', async () => {
  let closes = 0;
  const box = toolbox({ knowledgeService: { close() { closes += 1; } } });
  box.close();
  box.dispose();
  assert.equal(closes, 0);
  assert.equal((await box.execute('get_paper_outline')).error, 'TOOLBOX_CLOSED');
  const unused = toolbox({ appPaths: { dataDir: 'unused-path-must-not-open' } });
  unused.dispose();
  unused.close();
  assert.equal((await unused.execute('get_paper_outline')).error, 'TOOLBOX_CLOSED');
});

test('invalid queries/parameters and tool failures are structured without consuming evidence', async () => {
  const box = toolbox({ ragStore: mockStore({ retrieveKeywordChunks: () => { throw new Error('worker unavailable'); } }) });
  assert.equal((await box.execute('search_evidence', { query: '' })).error, 'INVALID_ARGUMENT');
  assert.equal((await box.execute('search_evidence', { query: 'x', mode: 'vector' })).error, 'INVALID_ARGUMENT');
  assert.equal((await box.execute('search_evidence', { query: 'x', paperRefs: [] })).error, 'INVALID_ARGUMENT');
  assert.equal((await box.execute('search_evidence', { query: 'rotor' })).error, 'TOOL_FAILED');
  assert.equal((await box.execute('unknown_tool')).error, 'UNKNOWN_TOOL');
  assert.equal((await box.execute('search_evidence', null)).error, 'INVALID_ARGUMENT');
  assert.deepEqual(box.registry.listCitations(), []);
});

test('pre-aborted signals reject immediately before invoking dependencies', async () => {
  const controller = new AbortController();
  controller.abort();
  const box = toolbox({ signal: controller.signal, excludedRagKeys: () => assert.fail('must not query permissions') });
  await assert.rejects(box.execute('search_evidence', { query: 'rotor' }), { name: 'AbortError' });
  await assert.rejects(box.execute('read_paper_pages', { pageStart: 1 }), { name: 'AbortError' });
});

test('abort interrupts a pending embedding immediately and discards a late vector', { timeout: 2000 }, async () => {
  const controller = new AbortController();
  const entered = deferred();
  const pending = deferred();
  let workerCalls = 0;
  const box = toolbox({
    embedding: { model: 'test' }, signal: controller.signal,
    embedTexts: (_texts, config) => { assert.equal(config.signal, controller.signal); entered.resolve(); return pending.promise; },
    ragStore: mockStore({ retrieveDocumentChunks: () => { workerCalls += 1; return [chunk()]; } }),
  });
  const result = box.execute('search_evidence', { query: 'rotor' });
  await entered.promise;
  controller.abort();
  await assert.rejects(result, { name: 'AbortError' });
  pending.resolve([[1, 0, 0, 0]]);
  await new Promise(setImmediate);
  assert.equal(workerCalls, 0);
  assert.deepEqual(box.registry.listCitations(), []);
});

for (const name of ['search_evidence', 'read_paper_pages', 'expand_chunk_context']) {
  test(`abort interrupts pending ${name} worker waits and ignores late slices`, { timeout: 2000 }, async () => {
    const controller = new AbortController();
    const entered = deferred();
    const pending = deferred();
    let reads = 0;
    const block = () => { reads += 1; entered.resolve(); return pending.promise; };
    const box = toolbox({
      seedCitations: [chunk()], signal: controller.signal,
      ragStore: mockStore({ retrieveKeywordChunks: block, readDocumentPages: block, getChunkContext: block }),
    });
    const result = box.execute(name, { query: 'rotor', pageStart: 1, citationId: 'S1' });
    await entered.promise;
    controller.abort();
    await assert.rejects(result, { name: 'AbortError' });
    pending.resolve(name === 'search_evidence' ? [chunk('a', { chunkId: 'late' })] : { slices: [chunk('a', { chunkId: 'late' })] });
    await new Promise(setImmediate);
    assert.equal(reads, 1, 'cancellation must prevent subsequent alias/page reads');
    assert.equal(box.registry.listCitations().length, 1);
  });
}

test('keyword SQLite retrieval has no embedding validation and enforces every filter', (t) => {
  const { store, index } = sqliteFixture(t);
  index('a'); index('b'); index('c', 'pdf-text', null, { totalChunkCount: 10 });
  index('a', 'mineru-markdown', [chunk('a', { chunkId: 'mineru', text: 'rotor methods' })], { ragSourceMode: 'hybrid' });
  const query = { queryText: 'rotor', topK: 10 };
  const results = store.retrieveKeywordChunks({ ...query, documentKey: 'a', sourceType: 'pdf-text', embeddingModelKey: 'model-a', sourceSignature: 'sig-a' });
  assert.equal(results.length, 1);
  assert.ok(results[0].channels.includes('fts'));
  assert.deepEqual(store.retrieveDocumentChunks({ ...query, mode: 'keyword', documentKey: 'a' }).map((row) => row.documentKey), ['a', 'a']);
  for (const filter of [
    { embeddingModelKey: 'wrong' }, { modelKey: 'wrong' }, { sourceSignature: 'wrong' },
    { excludedDocumentKeys: ['a'] }, { excludedDocumentKeys: ['native-library:a'] },
    { documentKeys: ['b'] }, { documentKeys: [] },
  ]) assert.deepEqual(store.retrieveKeywordChunks({ ...query, documentKey: 'a', sourceType: 'pdf-text', ...filter }), [], JSON.stringify(filter));
  assert.ok(store.retrieveKeywordChunks(query).every((row) => row.documentKey !== 'c'));
  assert.ok(store.retrieveKeywordChunks({ ...query, documentKeys: ['a'] }).every((row) => row.documentKey === 'a'));
  const diagnostics = store.retrieveKeywordChunks({ ...query, documentKeys: ['a'], includeDiagnostics: true });
  assert.equal(diagnostics.ftsStatus, 'searched');
  assert.ok(diagnostics.ftsHitCount > 0);
  const coverage = store.retrieveKeywordChunks({
    ...query, documentKeys: ['a', 'b', 'c'], excludedDocumentKeys: ['b'],
    includeDiagnostics: true, includeIndexCoverage: true,
    get queryEmbedding() { return assert.fail('keyword must never inspect queryEmbedding'); },
  });
  assert.deepEqual(coverage.indexCoverage, { total: 3, excluded: 1, ready: 1, unavailable: 1 });
});

test('keyword exact fallback works without FTS and reuses C7 normalization', (t) => {
  const { store, index } = sqliteFixture(t, { disableFts: true });
  index('a', 'pdf-text', [chunk('a', { text: 'The boundary condition is defined in Eq. (12). This is a finite element model.' })]);
  const exact = store.retrieveKeywordChunks({ documentKey: 'a', queryText: 'equation (12)', includeDiagnostics: true });
  assert.equal(exact.ftsStatus, 'unavailable');
  assert.equal(exact.results.length, 1);
  assert.deepEqual(exact.results[0].channels, ['exact']);
  for (const filter of [{ modelKey: 'wrong' }, { sourceSignature: 'wrong' }, { excludedDocumentKeys: ['a'] }]) {
    assert.deepEqual(store.retrieveKeywordChunks({ documentKey: 'a', sourceType: 'pdf-text', queryText: 'equation (12)', ...filter }), []);
  }
});

test('keyword FTS uses shared C7 query cleaning for ligatures and invisible characters', (t) => {
  const { store, index } = sqliteFixture(t);
  index('a', 'pdf-text', [chunk('a', { text: 'The finite element technique computes a space-time boundary.' })]);
  assert.equal(store.retrieveKeywordChunks({ documentKey: 'a', queryText: 'ﬁnite\u200b element' }).length, 1);
  assert.equal(store.retrieveKeywordChunks({ documentKey: 'a', queryText: 'space- time' }).length, 1);
});

test('ready PDF is used when the page has only a pending MinerU index', (t) => {
  const { store, index } = sqliteFixture(t);
  index('a');
  index('a', 'mineru-markdown', [chunk('a', { chunkId: 'pending-mineru', text: 'Incomplete MinerU' })], { totalChunkCount: 20 });
  assert.deepEqual(store.readDocumentPages({ documentKey: 'a', pageStart: 1 }).slices.map((slice) => slice.sourceType), ['pdf-text']);
});

test('object snapshots and source-tagged non-library papers do not invoke library-only services', async () => {
  const box = toolbox({
    currentDocumentKey: 'raw-local-id',
    papers: [{ paperId: 'raw-local-id', source: 'standalone' }],
    outlineSnapshot: { sections: [{ title: 'Effective heading', level: 1, pageNumber: 1 }] },
    referencesSnapshot: { references: [{ seq: 1, title: 'Local ref' }] },
    knowledgeService: {
      getPaperOutline: () => assert.fail('non-library outline must use effective snapshot'),
      listPaperReferences: () => assert.fail('non-library refs must use snapshot'),
    },
  });
  assert.equal((await box.execute('get_paper_outline')).sections[0].title, 'Effective heading');
  assert.equal((await box.execute('lookup_references')).references[0].title, 'Local ref');
});

test('references paginate before applying query and limit, and metadata stays outside citations', async () => {
  const offsets = [];
  const box = toolbox({
    papers: [{ paperId: 'a' }],
    knowledgeService: { listPaperReferences: ({ offset }) => {
      offsets.push(offset);
      return offset === 0 ? { references: Array.from({ length: 200 }, (_, seq) => ({ seq, title: 'Other' })), nextOffset: 200 }
        : { references: [{ seq: 201, title: 'Needle reference', paperId: 'b', inLibrary: true }] };
    } },
  });
  const result = await box.execute('lookup_references', { query: 'Needle', limit: 1 });
  assert.deepEqual(offsets, [0, 200]);
  assert.equal(result.references.length, 1);
  assert.equal(result.references[0].inScopePaperRef, null);
  assert.deepEqual(box.registry.listCitations(), []);
});

test('auxiliary metadata also obeys the default single-tool 2500-token budget', async () => {
  const longTitle = '长标题'.repeat(2000);
  const box = toolbox({
    scopeMode: 'selected', allowedPaperIds: ['a'], papers: [{ paperId: 'a', title: longTitle }],
    outlineSnapshot: { a: [{ title: longTitle, level: 1 }] },
    referencesSnapshot: { a: [{ seq: 1, title: longTitle }] },
  });
  for (const name of ['get_paper_outline', 'lookup_references', 'list_scope_papers']) {
    const result = await box.execute(name, { paperRef: 'a' });
    assert.equal(result.truncated, true, name);
    assert.ok(estimateTokens(JSON.stringify(result)) <= 2500, name);
  }
});

test('an instance cannot expose library-only definitions by overriding its current scope', () => {
  const defs = (/** @type {any} */ (toolbox())).getToolDefinitions({ scopeMode: 'library' });
  assert.equal(defs.length, 7);
  assert.ok(!defs.some((d) => d.function.name === 'list_scope_papers'));
  assert.ok(!defs.some((d) => d.function.name === 'get_paper_graph_neighbors'));
});

test('abort interrupts a pending permissions query', { timeout: 2000 }, async () => {
  const entered = deferred();
  const controller = new AbortController();
  const box = toolbox({
    signal: controller.signal,
    excludedRagKeys: () => { entered.resolve(); return new Promise(() => {}); },
  });
  const result = box.execute('search_evidence', { query: 'rotor' });
  await entered.promise;
  controller.abort();
  await assert.rejects(result, { name: 'AbortError' });
  assert.deepEqual(box.registry.listCitations(), []);
});

test('the turn signal still cancels an invocation with a separate per-call signal', async () => {
  const turn = new AbortController();
  const invocation = new AbortController();
  turn.abort();
  await assert.rejects(toolbox({ signal: turn.signal })
    .execute('search_evidence', { query: 'rotor' }, { signal: invocation.signal }), { name: 'AbortError' });
});

test('default utils.embedTexts receives cancellation and closes its pending HTTP request', { timeout: 3000 }, async (t) => {
  const received = deferred();
  const closed = deferred();
  const server = createServer((request) => {
    request.socket.once('close', () => closed.resolve());
    received.resolve();
    // Keep the embedding response pending until its signal is aborted.
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise((done) => server.close(done)); });
  const controller = new AbortController();
  const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
  const box = toolbox({
    embedding: { baseUrl: `http://127.0.0.1:${addr.port}/v1`, model: 'test', maxRetries: 0 },
    signal: controller.signal,
    ragStore: mockStore({ retrieveDocumentChunks: () => assert.fail('embedding must be cancelled before retrieval') }),
  });
  const result = box.execute('search_evidence', { query: 'rotor' });
  await received.promise;
  controller.abort();
  await assert.rejects(result, { name: 'AbortError' });
  await closed.promise;
  assert.deepEqual(box.registry.listCitations(), []);
});

test('keyword results prefer cross-source MinerU pages and retain per-paper diversity', (t) => {
  const { store, index } = sqliteFixture(t);
  index('a', 'pdf-text', Array.from({ length: 4 }, (_, i) => chunk('a', { chunkId: `a-${i}`, chunkIndex: i, pageIndex: i })));
  index('a', 'mineru-markdown', Array.from({ length: 4 }, (_, i) => chunk('a', { chunkId: `m-${i}`, chunkIndex: i, pageIndex: i })));
  index('b');
  const rows = store.retrieveKeywordChunks({ queryText: 'rotor', topK: 4 });
  assert.equal(rows.length, 4);
  assert.ok(rows.some((row) => row.documentKey === 'b'));
  assert.ok(rows.some((row) => row.sourceType === 'mineru-markdown'));
  assert.ok(!rows.some((row) => row.documentKey === 'a' && row.pageIndex === 0 && row.sourceType === 'pdf-text'));
});

test('real worker proxies expose keyword retrieval and readDocumentPages', { timeout: 10_000 }, async (t) => {
  const { store, appPaths, index } = sqliteFixture(t);
  index('a');
  assert.ok(RAG_WORKER_METHODS.includes('retrieveKeywordChunks'));
  assert.ok(RAG_WORKER_METHODS.includes('readDocumentPages'));
  const worker = createRagWorkerStore(appPaths);
  try {
    assert.equal((await worker.retrieveKeywordChunks({ documentKey: 'a', queryText: 'rotor' }))[0].chunkId, 'a-1');
    assert.equal((await worker.readDocumentPages({ documentKey: 'a', pageStart: 1 })).slices[0].chunkId, 'a-1');
    assert.equal(store.getDocumentIndexStatus({ documentKey: 'a', sourceType: 'pdf-text' }).status, 'ready');
  } finally { await worker.close(); }
});

test('toolbox reuses the knowledge service with matching PDF repair and manual edit overlays', async (t) => {
  const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
  const { buildMineruCachePathCandidates, getMineruJsonPathCandidates } = require('../src/shared/mineruCachePaths.cjs');
  const { parseEditFilePath } = require('../electron/backend/parseEditCommands.cjs');
  const { computeBlockFingerprintFromParts } = require('../src/shared/parseEditFingerprint.cjs');
  const { computeRepairBlockOrigHash, PDFJS_REPAIR_PATCH_FILENAME } = require('../src/shared/pdfjsBlockRepairCore.cjs');
  const { dataDir } = sqliteFixture(t);
  const service = new PaperQuayKnowledgeService({ dataDir });
  const cacheRoot = path.join(dataDir, 'cache');
  service.resolveMineruCacheDir = () => cacheRoot;
  service.getPaperDetails = /** @type {any} */ (() => ({ title: 'Patch test' }));
  const cache = buildMineruCachePathCandidates(cacheRoot, { workspaceId: 'native-library:a', itemKey: 'a', title: 'Patch test' })[0];
  const jsonPath = getMineruJsonPathCandidates(cache)[0];
  mkdirSync(path.dirname(jsonPath), { recursive: true });
  const blocks = [
    { type: 'title', content: { title_content: [{ type: 'text', content: 'Raw heading' }] } },
    { type: 'title', content: { title_content: [{ type: 'text', content: 'Raw override' }] } },
  ];
  writeFileSync(jsonPath, JSON.stringify([blocks]));
  const stat = statSync(jsonPath);
  writeFileSync(path.join(path.dirname(jsonPath), PDFJS_REPAIR_PATCH_FILENAME), JSON.stringify({
    schemaVersion: 1, sourceSignature: `${path.basename(jsonPath)}:${stat.mtimeMs}:${stat.size}`,
    blocks: {
      'page-1-block-1': { origHash: computeRepairBlockOrigHash(blocks[0]), spans: { 'title_content.0.content': 'Repaired heading' } },
      'page-1-block-2': { origHash: computeRepairBlockOrigHash(blocks[1]), spans: { 'title_content.0.content': 'Repaired override' } },
    },
  }));
  const editPath = parseEditFilePath({ dataDir }, jsonPath);
  mkdirSync(path.dirname(editPath), { recursive: true });
  writeFileSync(editPath, JSON.stringify({ blocks: {
    'page-1-block-2': { hash: computeBlockFingerprintFromParts('title', 'Raw override'), text: '# Manual override' },
  } }));
  const box = toolbox({ knowledgeService: service, papers: [{ paperId: 'a', title: 'Patch test' }] });
  const result = await box.execute('get_paper_outline');
  assert.deepEqual(result.sections.map((section) => section.title), ['Repaired heading', 'Manual override']);
  assert.deepEqual(box.registry.listCitations(), []);
});

test('evidenceResponse marks truncated=true when tiny remaining budget trims non-empty text to empty', async () => {
  const quoteHeavy = '"'.repeat(40);
  const box = toolbox({
    maxEvidenceTokens: 5,
    ragStore: mockStore({
      retrieveKeywordChunks: () => [chunk('a', { chunkId: 'tiny-budget', text: quoteHeavy })],
    }),
  });
  const result = await box.execute('search_evidence', { query: 'rotor' });
  assert.equal(result.evidence.length, 0);
  assert.equal(result.truncated, true);
  assert.ok(result.message);
});

test('readDb opens SQLite databases with readOnly: true and timeout: 5000', async (t) => {
  const { appPaths, store } = sqliteFixture(t);
  const nodeSqlite = require('../electron/backend/nodeSqlite.cjs');
  const OriginalDatabaseSync = nodeSqlite.DatabaseSync;
  const capturedOptions = [];
  nodeSqlite.DatabaseSync = class SpyDatabaseSync extends OriginalDatabaseSync {
    constructor(filename, options) {
      super(filename, options);
      capturedOptions.push(options);
    }
  };
  t.after(() => { nodeSqlite.DatabaseSync = OriginalDatabaseSync; });

  const box = toolbox({ scopeMode: 'selected', allowedPaperIds: ['a', 'b'], appPaths, ragStore: store });
  const result = await box.execute('lookup_references', { paperRef: 'a' });
  assert.equal(result.available, true);
  assert.ok(capturedOptions.length >= 1);
  assert.ok(capturedOptions.every((opts) => opts?.readOnly === true && opts?.timeout === 5000));
});

test('Batch 4 read_paper_figure enforces scope, registers [Sn] evidence, and caps vision images at 2 per turn', async () => {
  const box = toolbox({
    scopeMode: 'selected',
    allowedPaperIds: ['a'],
    supportsVision: true,
    papers: [{ paperId: 'a', documentKey: 'native-library:a', title: 'Rotor A' }],
    figureSnapshot: {
      a: [
        { blockId: 'page-2-block-1', pageNumber: 2, type: 'table', evidenceKind: 'table', caption: 'Table 1: Hover performance', tableText: '| RPM | Thrust |\n| 1200 | 45 N |', imageAvailable: false },
        { blockId: 'page-3-block-2', pageNumber: 3, type: 'image', evidenceKind: 'image', caption: 'Fig. 1: Wake contour', imageAvailable: true, mimeType: 'image/png', base64: 'iVBORw0KGgo=' },
        { blockId: 'page-4-block-1', pageNumber: 4, type: 'image', evidenceKind: 'image', caption: 'Fig. 2: Noise spectrum', imageAvailable: true, mimeType: 'image/png', base64: 'iVBORw0KGgo=' },
        { blockId: 'page-5-block-1', pageNumber: 5, type: 'image', evidenceKind: 'image', caption: 'Fig. 3: Drag polar', imageAvailable: true, mimeType: 'image/png', base64: 'iVBORw0KGgo=' },
      ],
    },
  });

  // Out-of-scope paper is denied.
  assert.equal((await box.execute('read_paper_figure', { paperRef: 'b', pageNumber: 2 })).error, 'SCOPE_DENIED');
  // Missing both blockId and pageNumber is invalid.
  assert.equal((await box.execute('read_paper_figure', { paperRef: 'a' })).error, 'INVALID_ARGUMENT');

  const tableRes = await box.execute('read_paper_figure', { paperRef: 'P1', blockId: 'page-2-block-1' });
  assert.equal(tableRes.found, true);
  assert.equal(tableRes.type, 'table');
  assert.equal(tableRes.hasTableText, true);
  assert.equal(tableRes.evidence.length, 1);
  assert.equal(tableRes.evidence[0].citationId, 'S1');
  assert.match(tableRes.evidence[0].text, /45 N/);

  const fig1 = await box.execute('read_paper_figure', { paperRef: 'a', blockId: 'page-3-block-2', includeImage: true });
  assert.equal(fig1.imageAttached, true);
  assert.equal(fig1.base64, undefined, 'raw base64 must not bloat tool JSON output');
  const fig2 = await box.execute('read_paper_figure', { paperRef: 'a', pageNumber: 4, includeImage: true });
  assert.equal(fig2.imageAttached, true);
  const fig3 = await box.execute('read_paper_figure', { paperRef: 'a', pageNumber: 5, includeImage: true });
  assert.equal(fig3.imageAttached, false, 'single turn caps vision image attachments at 2');
  const pending = box.drainPendingImages();
  assert.equal(pending.length, 2);
  assert.equal(box.drainPendingImages().length, 0);
});

test('Batch 4 search_notes_and_annotations reads SQLite read-only with independent [N*]/[ANN*] labels and scope checks', async (t) => {
  const { appPaths, dataDir, store } = sqliteFixture(t);
  const notesDbPath = path.join(dataDir, 'paperquay-notes.sqlite');
  const notesDb = new DatabaseSync(notesDbPath);
  try {
    notesDb.exec(`
      CREATE TABLE notes (
        id TEXT PRIMARY KEY, paper_id TEXT, linked_paper_id TEXT, type TEXT NOT NULL,
        page_kind TEXT, title TEXT, content TEXT, content_text TEXT, excerpt TEXT,
        pdf_page_number INTEGER, highlight_color TEXT, is_pinned INTEGER DEFAULT 0,
        is_favorite INTEGER DEFAULT 0, created_at INTEGER DEFAULT 1, updated_at INTEGER DEFAULT 1, deleted_at INTEGER
      );
      INSERT INTO notes (id, paper_id, type, title, content, content_text, excerpt, pdf_page_number) VALUES
        ('n-a', 'native-library:a', 'standalone', '旋翼气动读书笔记', '悬停工况下推力提升显著', '悬停工况下推力提升显著', '悬停推力摘要', NULL),
        ('ann-a', 'native-library:a', 'highlight', '高亮批注', '注意雷诺数影响', '注意雷诺数影响', 'Reynolds number effect', 3),
        ('n-b', 'b', 'standalone', '论文B笔记', '噪声频谱分析记录', '噪声频谱分析记录', '', NULL),
        ('n-c', 'c', 'standalone', '已排除论文C机密笔记', '绝不能泄露的悬停内容', '绝不能泄露的悬停内容', '', NULL),
        ('n-global', NULL, 'standalone', '全局总结笔记', '全库悬停与噪声综述', '全库悬停与噪声综述', '', NULL);
    `);
    const dataVersionBefore = notesDb.prepare('PRAGMA data_version').get().data_version;

    const fullPaths = { ...appPaths, notesDatabasePath: notesDbPath };

    // current scope only returns paper a's notes & annotations; [N1]/[ANN1] do not pollute listCitations().
    const currentBox = toolbox({ scopeMode: 'current', currentDocumentKey: 'native-library:a', appPaths: fullPaths, ragStore: store });
    const currentRes = await currentBox.execute('search_notes_and_annotations', { query: '' });
    assert.equal(currentRes.available, true);
    assert.equal(currentRes.notes.length, 1);
    assert.equal(currentRes.annotations.length, 1);
    assert.equal(currentRes.notes[0].citationId, 'N1');
    assert.equal(currentRes.annotations[0].citationId, 'ANN1');
    assert.deepEqual(currentBox.registry.listCitations(), [], 'notes must stay separate from paper [Sn] citations');
    assert.equal(currentBox.registry.listNoteCitations().length, 2);
    assert.equal((await currentBox.execute('search_notes_and_annotations', { paperRef: 'b' })).error, 'SCOPE_DENIED');

    // library scope includes standalone global notes and enabled papers, but excludes rag_enabled=0 paper c.
    const libBox = toolbox({ scopeMode: 'library', appPaths: fullPaths, ragStore: store });
    const libRes = await libBox.execute('search_notes_and_annotations', { query: '悬停' });
    const hitIds = libRes.evidence.map((e) => e.noteId);
    assert.ok(hitIds.includes('n-a'));
    assert.ok(hitIds.includes('n-global'));
    assert.ok(!hitIds.includes('n-c'), 'notes of ragEnabled=0 paper must never leak');
    assert.equal(notesDb.prepare('PRAGMA data_version').get().data_version, dataVersionBefore, 'must perform zero writes');
  } finally {
    notesDb.close();
  }
});

test('Batch 4 get_paper_graph_neighbors is library-only, read-only, filters excluded papers, and assigns paperRef handles', async (t) => {
  const { appPaths, library, store } = sqliteFixture(t);
  library.exec(`
    CREATE TABLE authors (id TEXT PRIMARY KEY, paper_id TEXT, name TEXT, sort_order INTEGER DEFAULT 0);
    INSERT INTO authors VALUES ('au1', 'a', 'Jane Doe', 0), ('au2', 'b', 'Jane Doe', 0), ('au3', 'c', 'Jane Doe', 0);
    INSERT INTO paper_references VALUES ('b', 1, 'Rotor A', '10/a', 'Jane Doe', '2024');
    INSERT INTO paper_references VALUES ('a', 20, 'Secret C', '10/c', 'Jane Doe', '2026');
  `);
  const libVersionBefore = library.prepare('PRAGMA data_version').get().data_version;

  const box = toolbox({ scopeMode: 'library', appPaths, ragStore: store });
  const res = await box.execute('get_paper_graph_neighbors', { paperRef: 'a' });
  assert.equal(res.available, true);
  assert.deepEqual(res.citations.cites.map((p) => p.paperId), ['b'], 'excluded paper c must be stripped from cites');
  assert.deepEqual(res.citations.citedBy.map((p) => p.paperId), ['b']);
  assert.deepEqual(res.coAuthors.map((p) => p.paperId), ['b'], 'excluded paper c must be stripped from coAuthors');
  assert.ok(res.citations.cites[0].paperRef, 'neighbor paper receives a P-handle');
  assert.equal(box.registry.resolvePaperRef(res.citations.cites[0].paperRef).paperId, 'b');
  assert.equal((await box.execute('get_paper_graph_neighbors', { paperRef: 'c' })).error, 'SCOPE_DENIED');
  assert.deepEqual(box.registry.listCitations(), [], 'graph neighbors are navigation metadata, not [Sn] citations');
  assert.equal(library.prepare('PRAGMA data_version').get().data_version, libVersionBefore, 'must perform zero writes');
});

test('toolbox isolates excluded papers that retain preserved rag_chunks and rag_document_vectors', async (t) => {
  const { appPaths, index, library, store } = sqliteFixture(t);
  index('a', 'mineru-markdown', [chunk('a', { text: 'Rotor hover alpha', sectionPath: ['1 Alpha'], embedding: [1, 0, 0, 0] })], { model: 'model-active' });
  index('b', 'mineru-markdown', [chunk('b', { text: 'Rotor hover beta', sectionPath: ['1 Beta'], embedding: [0.95, 0.31, 0, 0] })], { model: 'model-active' });
  index('c', 'mineru-markdown', [chunk('c', { text: 'Excluded preserved chunk', sectionPath: ['1 Secret Section'], embedding: [1, 0, 0, 0] })], { model: 'model-stale' });
  index('native-library:c', 'pdf-text', [chunk('native-library:c', { text: 'Excluded prefixed chunk', sectionPath: ['2 Secret Prefixed'], embedding: [1, 0, 0, 0] })], { model: 'model-stale' });

  // Confirm c is rag_enabled = 0 in library.sqlite
  assert.equal(library.prepare("SELECT rag_enabled FROM papers WHERE id = 'c'").get().rag_enabled, 0);

  const box = toolbox({ scopeMode: 'library', appPaths, ragStore: store });
  assert.equal((await box.execute('get_paper_outline', { paperRef: 'c' })).error, 'SCOPE_DENIED');
  const graphRes = await box.execute('get_paper_graph_neighbors', {
    paperRef: 'a',
    includeCitations: false,
    includeCoAuthors: false,
    includeCustomRelations: false,
    includeNotes: false,
  });
  assert.equal(graphRes.available, true);
  assert.deepEqual(
    graphRes.semanticNeighbors.map((item) => item.paperId),
    ['b'],
    'direct graph neighbor semantic model selection must ignore excluded papers with preserved vectors',
  );
});
