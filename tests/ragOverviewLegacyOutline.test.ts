import test, { after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { createRagStore } = require('../electron/backend/ragStore.cjs');
const { createNoteStore } = require('../electron/backend/noteStore.cjs');
const {
  estimateDocumentOverview, generateDocumentOverview, getDocumentOverview, exportOverviewToNote, pauseDocumentOverview,
} = require('../electron/backend/rag/overview.cjs');
const { estimateDocumentOverviewTool } = require('../electron/mcp/domains/overviewWrite.cjs');
const paperBriefs = require('../electron/mcp/domains/paperBriefs.cjs');

const DOCUMENT_KEY = 'paper_legacy_outline';
const SOURCE_TYPE = 'mineru-markdown';
const MODEL_KEY = 'legacy-outline-test-model';
const SOURCE_SIGNATURE = 'legacy-source-v1';
const scratchRoot = path.resolve('.tmp-work');
const createdScratchRoot = !existsSync(scratchRoot);
mkdirSync(scratchRoot, { recursive: true });
after(() => {
  if (createdScratchRoot && readdirSync(scratchRoot).length === 0) rmSync(scratchRoot);
});

type Row = Record<string, any>;

function createFixture(t: TestContext, options: { empty?: boolean; large?: boolean } = {}) {
  const dir = mkdtempSync(path.join(scratchRoot, 'overview-legacy-'));
  const resources: any[] = [];
  t.after(() => {
    try {
      for (const resource of resources.reverse()) resource.close();
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
    }
  });
  const appPaths = {
    dataDir: dir,
    ragDatabasePath: path.join(dir, 'rag.sqlite'),
    libraryDatabasePath: path.join(dir, 'library.sqlite'),
  };
  const library = new DatabaseSync(appPaths.libraryDatabasePath);
  resources.push(library);
  library.exec(`
    CREATE TABLE papers(id TEXT PRIMARY KEY, title TEXT, rag_enabled INTEGER);
    CREATE TABLE paper_pdf_sources(
      paper_id TEXT PRIMARY KEY, source_revision INTEGER, primary_attachment_id TEXT,
      source_paused INTEGER, source_status TEXT
    );
  `);
  library.prepare('INSERT INTO papers VALUES (?, ?, 1)').run(DOCUMENT_KEY, 'Legacy research report');
  library.prepare("INSERT INTO paper_pdf_sources VALUES (?, 0, 'pdf-original', 0, 'single')").run(DOCUMENT_KEY);
  const store = createRagStore(appPaths, {
    deferVectorBackfill: true, deferStructureBackfill: true, deferFtsRebuild: true,
  });
  resources.push(store);
  const db = new DatabaseSync(appPaths.ragDatabasePath);
  resources.push(db);
  db.exec('CREATE TABLE IF NOT EXISTS rag_pdf_sources(paper_id TEXT PRIMARY KEY, source_revision INTEGER NOT NULL)');
  db.prepare('INSERT INTO rag_pdf_sources VALUES (?, 0)').run(DOCUMENT_KEY);
  const chunks: Row[] = [];
  if (!options.empty) {
    if (options.large) {
      // More than ten pages of the old 500-node outline API, all backed by real chunks.
      for (let index = 0; index < 5002; index += 1) {
        chunks.push({
          chunkId: `large-${index}`, chunkIndex: index, pageIndex: Math.floor(index / 2),
          sectionPath: [`Topic ${index + 1} Detailed Analysis`],
          text: `Body evidence for topic ${index + 1}. `.repeat(8),
        });
      }
    } else {
      for (let index = 0; index < 4; index += 1) {
        const chapter = Math.floor(index / 2) + 1;
        const section = index % 2 + 1;
        chunks.push({
          chunkId: `body-${index}`, chunkIndex: index, pageIndex: index * 2,
          sectionPath: [
            `Chapter ${chapter} ${chapter === 1 ? 'Methods' : 'Results'}`,
            `${chapter}.${section} ${section === 1 ? 'Experimental Evidence' : 'Quantitative Analysis'}`,
          ],
          text: `The measured response in experiment ${index + 1} supports the documented model. `.repeat(30),
        });
      }
    }
  }
  db.prepare(`INSERT INTO rag_indexes (
    document_key, source_type, title, source_signature, embedding_model_key, embedding_dimension,
    total_chunk_count, chunk_count, indexed_chunk_count, indexed_at, status
  ) VALUES (?, ?, ?, ?, 'unused-embedding-model', 4, ?, ?, ?, 1, 'ready')`).run(
    DOCUMENT_KEY, SOURCE_TYPE, 'Legacy research report', SOURCE_SIGNATURE,
    chunks.length, chunks.length, chunks.length,
  );
  const insertChunk = db.prepare(`INSERT INTO rag_chunks (
    document_key, source_type, chunk_id, chunk_index, page_index, text, section_path
  ) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  db.exec('BEGIN');
  try {
    for (const chunk of chunks) {
      insertChunk.run(DOCUMENT_KEY, SOURCE_TYPE, chunk.chunkId, chunk.chunkIndex,
        chunk.pageIndex, chunk.text, JSON.stringify(chunk.sectionPath));
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }

  const calls = {
    ensure: [] as Row[], preview: [] as Row[], outline: [] as Row[], reads: [] as Row[],
    overview: [] as Row[], summaries: [] as Row[], finished: [] as Row[], chat: [] as Row[],
  };
  const ragStore: Row = { ...store };
  for (const [method, list] of [
    ['ensureDocumentStructure', calls.ensure], ['getDocumentOverviewOutlinePreview', calls.preview],
    ['getDocumentOutlineTree', calls.outline], ['readDocumentSection', calls.reads],
    ['saveDocumentOverview', calls.overview], ['saveNodeSummariesBatch', calls.summaries],
    ['finishAgentRun', calls.finished],
  ] as const) {
    ragStore[method] = (request: Row) => {
      list.push({ ...request });
      return store[method](request);
    };
  }
  const chat = async (_config: Row, messages: Row[]) => {
    const input = JSON.parse(messages.at(-1)!.content);
    calls.chat.push(input);
    return {
      choices: [{ message: { content: JSON.stringify({
        title: 'Grounded research overview', overview: 'Overview grounded in the supplied sections.',
        summary: 'The supplied evidence supports the reported result.',
        keyPoints: ['Measured evidence is discussed in the supplied section.'],
        keyEquationsOrTables: [], chapters: [],
      }) } }],
      usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 },
    };
  };
  const request: Row = {
    documentKey: DOCUMENT_KEY, sourceType: SOURCE_TYPE, modelKey: MODEL_KEY,
    docType: 'report', granularity: 'detailed',
  };
  const service: Row = {
    getExcludedPaperIds: () => [],
    getRagDb(options: Row) {
      assert.deepEqual(options, { withVec: false });
      return new DatabaseSync(appPaths.ragDatabasePath, { readOnly: true });
    },
    getLibraryDb: () => new DatabaseSync(appPaths.libraryDatabasePath, { readOnly: true }),
  };
  const estimate = (extra: Row = {}) => estimateDocumentOverview({ ragStore, ...request, ...extra });
  const generate = (extra: Row = {}) => generateDocumentOverview({
    ragStore, ...request, sourceRevision: 0, expectedSourceSignature: SOURCE_SIGNATURE,
    llmConfig: { model: MODEL_KEY }, concurrency: 1, launchStaggerMs: 0,
    chatRequestImpl: chat, ...extra,
  });
  const count = (table: string) => Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
  const materialize = () => {
    const result = store.ensureDocumentStructure({ ...request, sourceRevision: 0, exactPhysicalKey: true });
    assert.equal(result.status, 'written');
    assert.ok(count('rag_nodes') > 0);
    return result;
  };
  return { db, library, store, ragStore, appPaths, service, request, calls, chat, estimate, generate, count, materialize, resources };
}

function databaseSnapshot(db: any) {
  return {
    schemaVersion: db.prepare('PRAGMA schema_version').get().schema_version,
    userVersion: db.prepare('PRAGMA user_version').get().user_version,
    dataVersion: db.prepare('PRAGMA data_version').get().data_version,
    schema: db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all(),
    tables: Object.fromEntries(['rag_indexes', 'rag_chunks', 'rag_nodes', 'rag_documents', 'rag_store_meta']
      .map(table => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()])),
  };
}

function assertNoOverviewWrites(fixture: ReturnType<typeof createFixture>) {
  assert.equal(fixture.count('rag_documents'), 0);
  assert.deepEqual(fixture.calls.overview, []);
  assert.equal(fixture.calls.chat.length, 0);
}

test('B01–B02 desktop and MCP estimate the exact same legacy database without writes or migrations', async t => {
  const fixture = createFixture(t);
  const { db, request, service, calls } = fixture;
  const readOnlyStore = createRagStore(fixture.appPaths, { readOnly: true });
  fixture.resources.push(readOnlyStore);
  const network = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('Estimation must never contact a model');
  });
  const before = databaseSnapshot(db);
  let desktop: Row;
  await t.test('B01 desktop derives accurate non-zero counts and token costs using a read-only store', async () => {
    desktop = await fixture.estimate({ ragStore: readOnlyStore });
    assert.equal(desktop.outlineOrigin, 'derived');
    assert.equal(desktop.chapterCount, 2);
    assert.equal(desktop.leafCount, 4);
    assert.equal(desktop.totalNodes, 6);
    assert.equal(desktop.estimatedCalls, 7);
    const preview = readOnlyStore.getDocumentOverviewOutlinePreview(request);
    const leaves = preview.nodes.filter((node: Row) => node.depth === 2);
    const leafTokens = leaves.reduce((total: number, node: Row) => total + Math.min(6000, node.tokenEstimate), 0);
    const expectedInput = leafTokens + 6 * 320 + 4 * 380 + 2 * 420 + 420;
    const expectedOutput = 4 * 350 + 2 * 450 + 900;
    assert.equal(desktop.estimatedInputTokens, expectedInput);
    assert.equal(desktop.estimatedOutputTokens, expectedOutput);
    assert.equal(desktop.estimatedTotalTokens, expectedInput + expectedOutput);
    assert.equal(fixture.count('rag_nodes'), 0);
    assertNoOverviewWrites(fixture);
    assert.deepEqual(databaseSnapshot(db), before);
    assert.equal(network.mock.callCount(), 0);
  });
  await t.test('B02 MCP matches every desktop cost field on the same read-only SQLite file', async () => {
    const mcp = await estimateDocumentOverviewTool(service, request);
    for (const field of ['totalNodes', 'chapterCount', 'leafCount', 'estimatedCalls', 'estimatedTotalTokens']) {
      assert.equal(mcp[field], desktop![field], field);
    }
    assert.equal(mcp.outlineOrigin, 'derived');
    assert.equal(fixture.count('rag_nodes'), 0);
    assertNoOverviewWrites(fixture);
    assert.equal(calls.ensure.length, 0);
    assert.equal(network.mock.callCount(), 0);
    assert.deepEqual(databaseSnapshot(db), before);
  });
});

test('B03 immediate generation after estimation materializes the missing structure exactly once', async t => {
  const fixture = createFixture(t);
  const estimate = await fixture.estimate();
  assert.equal(estimate.outlineOrigin, 'derived');
  assert.equal(fixture.count('rag_nodes'), 0);
  const result = await fixture.generate({
    sourceRevision: estimate.sourceRevision, expectedSourceSignature: estimate.sourceSignature,
  });
  assert.equal(result.status, 'ready');
  assert.equal(result.completedNodeCount, estimate.totalNodes);
  assert.equal(result.llmCallsUsed, estimate.estimatedCalls);
  assert.equal(fixture.calls.ensure.length, 1);
  assert.equal(fixture.calls.ensure[0].exactPhysicalKey, true);
  assert.equal(fixture.calls.ensure[0].sourceRevision, 0);
  assert.equal(fixture.calls.ensure[0].expectedSourceSignature, SOURCE_SIGNATURE);
  assert.equal(fixture.count('rag_nodes'), 6);
  assert.deepEqual(fixture.calls.overview.map(row => row.overviewStatus), ['running', 'ready']);
  assert.equal(fixture.db.prepare('SELECT overview_status FROM rag_documents').get().overview_status, 'ready');
});

test('B04 generation reuses a tree already materialized by background backfill', async t => {
  const fixture = createFixture(t);
  const backfill = fixture.store.stepStructureBackfill({ limit: 1 });
  assert.equal(backfill.written, 1);
  const estimate = await fixture.estimate();
  assert.equal(estimate.outlineOrigin, 'persisted');
  const result = await fixture.generate();
  assert.equal(result.status, 'ready');
  assert.equal(fixture.calls.ensure.length, 0);
  assert.equal(fixture.calls.chat.length, estimate.estimatedCalls);
});

test('B05 zero chunks are not_indexed and cannot create dirty overview rows', async t => {
  const fixture = createFixture(t, { empty: true });
  const estimate = await fixture.estimate();
  assert.equal(estimate.unavailableReason, 'not_indexed');
  assert.equal(estimate.totalNodes, 0);
  assert.equal(estimate.estimatedCalls, 0);
  await assert.rejects(fixture.generate({ expectedSourceSignature: undefined }), { code: 'OVERVIEW_NO_OUTLINE_NODES' });
  assertNoOverviewWrites(fixture);
});

test('B06 references and index nodes are all filtered before any overview write', async t => {
  const fixture = createFixture(t);
  fixture.materialize();
  fixture.db.exec("UPDATE rag_nodes SET role = CASE WHEN ordinal % 2 = 0 THEN 'references' ELSE 'index' END; DELETE FROM rag_documents");
  const estimate = await fixture.estimate();
  assert.equal(estimate.unavailableReason, 'all_nodes_filtered');
  assert.equal(estimate.totalNodes, 0);
  assert.equal(estimate.estimatedCalls, 0);
  await assert.rejects(fixture.generate(), { code: 'OVERVIEW_NO_OUTLINE_NODES' });
  assertNoOverviewWrites(fixture);
});

test('B07 cancellation before running never writes a dirty paused overview', async t => {
  for (const stage of ['already_aborted', 'immediately_before_running'] as const) {
    await t.test(stage, async subtest => {
      const fixture = createFixture(subtest);
      fixture.materialize();
      fixture.db.exec('DELETE FROM rag_documents');
      const controller = new AbortController();
      if (stage === 'already_aborted') {
        controller.abort();
      } else {
        const createRun = fixture.ragStore.createAgentRun;
        fixture.ragStore.createAgentRun = (request: Row) => {
          const result = createRun(request);
          controller.abort();
          return result;
        };
      }
      const result = await fixture.generate({ signal: controller.signal });
      assert.equal(result.paused, true);
      assertNoOverviewWrites(fixture);
      assert.equal(fixture.calls.ensure.length, 0);
      if (stage === 'immediately_before_running') {
        assert.equal(fixture.calls.finished.at(-1)?.status, 'aborted');
      }
    });
  }
});

test('B08 failure in the running write cannot cause a follow-up error write', async t => {
  const fixture = createFixture(t);
  fixture.materialize();
  fixture.db.exec(`DELETE FROM rag_documents;
    CREATE TRIGGER reject_running BEFORE INSERT ON rag_documents
    WHEN NEW.overview_status = 'running' BEGIN SELECT RAISE(ABORT, 'running-write-failed'); END;
  `);
  await assert.rejects(fixture.generate(), /running-write-failed/);
  assert.deepEqual(fixture.calls.overview.map(row => row.overviewStatus), ['running']);
  assert.equal(fixture.count('rag_documents'), 0);
  assert.equal(fixture.calls.chat.length, 0);
  assert.equal(fixture.calls.finished.at(-1)?.status, 'error');
});

test('B09 a model failure after running persists error and finishes the agent run as error', async t => {
  const fixture = createFixture(t);
  fixture.materialize();
  let attemptedCalls = 0;
  await assert.rejects(fixture.generate({
    chatRequestImpl: async () => {
      attemptedCalls += 1;
      assert.equal(fixture.db.prepare('SELECT overview_status FROM rag_documents').get().overview_status, 'running');
      throw Object.assign(new Error('HTTP 401 invalid test credentials'), { httpStatus: 401 });
    },
  }), /HTTP 401/);
  assert.equal(attemptedCalls, 1);
  assert.deepEqual(fixture.calls.overview.map(row => row.overviewStatus), ['running', 'error']);
  assert.equal(fixture.db.prepare('SELECT overview_status FROM rag_documents').get().overview_status, 'error');
  assert.equal(fixture.calls.finished.at(-1)?.status, 'error');
  assert.equal(fixture.db.prepare('SELECT status FROM agent_runs').get().status, 'error');
});

test('B10 pause commits completed nodes and resume never bills a completed node twice', async t => {
  const fixture = createFixture(t);
  fixture.materialize();
  const estimate = await fixture.estimate();
  const requestId = 'legacy-pause-resume';
  let pausedNodeId = '';
  const paused = await fixture.generate({
    requestId,
    onProgress(event: Row) {
      if (event.phase === 'leaf' && !pausedNodeId) {
        pausedNodeId = event.currentNodeId;
        assert.equal(pauseDocumentOverview(requestId).paused, true);
      }
    },
  });
  assert.equal(paused.paused, true);
  assert.ok(pausedNodeId);
  assert.equal(paused.completedNodeCount, 1);
  const committed = fixture.db.prepare("SELECT node_id, summary_text FROM rag_nodes WHERE summary_status = 'ready'").all();
  assert.equal(committed.length, 1);
  assert.ok(committed[0].summary_text);
  assert.equal(fixture.db.prepare('SELECT overview_status FROM rag_documents').get().overview_status, 'paused');
  assert.equal(fixture.calls.finished.at(-1)?.status, 'aborted');
  const billedBeforeResume = fixture.calls.chat.length;
  const resumed = await fixture.generate({ requestId: 'legacy-resumed' });
  assert.equal(resumed.status, 'ready');
  assert.equal(resumed.skippedNodeCount, 1);
  assert.equal(resumed.llmCallsUsed, estimate.estimatedCalls - 1);
  assert.equal(billedBeforeResume, 1);
  assert.equal(fixture.calls.chat.length, estimate.estimatedCalls);
  const billedNodes = fixture.calls.chat.filter(input => input.node).map(input => input.node.nodeId);
  assert.equal(billedNodes.length, new Set(billedNodes).size);
  assert.deepEqual(fixture.calls.overview.map(row => row.overviewStatus), ['running', 'paused', 'running', 'ready']);
});

test('B11 revision drift between estimate and generate rejects before recovery or billing', async t => {
  const fixture = createFixture(t);
  const estimate = await fixture.estimate();
  assert.equal(estimate.sourceRevision, 0);
  fixture.library.exec('UPDATE paper_pdf_sources SET source_revision = 1');
  fixture.db.exec('UPDATE rag_pdf_sources SET source_revision = 1');
  await assert.rejects(fixture.generate({ sourceRevision: estimate.sourceRevision }), { code: 'OVERVIEW_SOURCE_CHANGED' });
  assert.equal(fixture.calls.ensure.length, 0);
  assertNoOverviewWrites(fixture);
});

test('B12 signature drift between estimate and generate rejects before recovery or billing', async t => {
  const fixture = createFixture(t);
  const estimate = await fixture.estimate();
  fixture.db.exec("UPDATE rag_indexes SET source_signature = 'replacement-signature'");
  await assert.rejects(fixture.generate({ expectedSourceSignature: estimate.sourceSignature }), { code: 'OVERVIEW_SOURCE_CHANGED' });
  assert.equal(fixture.calls.ensure.length, 0);
  assertNoOverviewWrites(fixture);
});

test('B13 source replacement during section reads or checkSource cannot write stale terminal overviews', async t => {
  for (const stage of ['section_read', 'check_source'] as const) {
    await t.test(stage, async subtest => {
      const fixture = createFixture(subtest);
      fixture.materialize();
      let replaced = false;
      const replaceSource = () => {
        assert.equal(fixture.db.prepare('SELECT overview_status FROM rag_documents').get().overview_status, 'running');
        fixture.library.exec("UPDATE paper_pdf_sources SET source_revision = 1, primary_attachment_id = 'pdf-replacement'");
        fixture.db.exec(`
          UPDATE rag_pdf_sources SET source_revision = 1;
          UPDATE rag_indexes SET source_signature = 'replacement-signature';
          DELETE FROM rag_documents;
        `);
        replaced = true;
      };
      if (stage === 'section_read') {
        const read = fixture.ragStore.readDocumentSection;
        fixture.ragStore.readDocumentSection = (request: Row) => {
          if (fixture.calls.chat.length && !replaced) replaceSource();
          return read(request);
        };
      } else {
        const status = fixture.ragStore.getDocumentIndexStatus;
        fixture.ragStore.getDocumentIndexStatus = (request: Row) => {
          if (request.checkSource && !replaced) replaceSource();
          return status(request);
        };
      }
      await assert.rejects(fixture.generate(), /OVERVIEW_SOURCE_CHANGED|rag_source_revision_mismatch/);
      assert.equal(replaced, true);
      assert.deepEqual(fixture.calls.overview.map(row => row.overviewStatus), ['running']);
      assert.equal(fixture.count('rag_documents'), 0);
      assert.equal(fixture.calls.finished.at(-1)?.status, 'error');
      assert.equal(fixture.calls.chat.length, stage === 'section_read' ? 1 : 0);
      const writesAfterReturn = fixture.calls.overview.length;
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(fixture.calls.overview.length, writesAfterReturn);
    });
  }
});

test('B14 large derived outlines use one preview call and flag truncation above 5000 nodes', async t => {
  const fixture = createFixture(t, { large: true });
  const before = databaseSnapshot(fixture.db);
  const estimate = await fixture.estimate();
  assert.equal(estimate.outlineOrigin, 'derived');
  assert.equal(estimate.truncated, true);
  assert.ok(estimate.totalNodes > 500);
  assert.ok(estimate.totalNodes <= 5000);
  assert.equal(fixture.calls.preview.length, 1);
  assert.equal(fixture.calls.outline.length, 0);
  assert.equal(fixture.calls.ensure.length, 0);
  assert.equal(fixture.count('rag_nodes'), 0);
  assertNoOverviewWrites(fixture);
  assert.deepEqual(databaseSnapshot(fixture.db), before);
});

test('B15 MCP dual source snapshots reject a revision change during read-only estimation', async t => {
  const fixture = createFixture(t);
  const before = databaseSnapshot(fixture.db);
  let snapshots = 0;
  const getLibraryDb = fixture.service.getLibraryDb;
  fixture.service.getLibraryDb = () => {
    snapshots += 1;
    if (snapshots === 2) fixture.library.exec('UPDATE paper_pdf_sources SET source_revision = 1');
    return getLibraryDb();
  };
  const estimate = await estimateDocumentOverviewTool(fixture.service, fixture.request);
  assert.equal(snapshots, 2);
  assert.equal(estimate.unavailableReason, 'source_changed');
  assert.equal(estimate.totalNodes, 0);
  assert.equal(estimate.chapterCount, 0);
  assert.equal(estimate.leafCount, 0);
  assert.equal(estimate.estimatedCalls, 0);
  assert.equal(estimate.estimatedTotalTokens, 0);
  assert.equal(fixture.count('rag_nodes'), 0);
  assertNoOverviewWrites(fixture);
  assert.deepEqual(databaseSnapshot(fixture.db), before);
});

test('B16 title-only sections reject before running with zero model calls', async t => {
  const fixture = createFixture(t);
  fixture.materialize();
  fixture.db.exec('DELETE FROM rag_documents');
  const node = fixture.store.getDocumentOutlineTree(fixture.request).nodes[0];
  fixture.ragStore.readDocumentSection = (request: Row) => {
    fixture.calls.reads.push(request);
    return {
      node: { ...node, title: 'A plausible section title without body text' },
      chunks: [{ chunkId: 'empty-body', pageIndex: 0, text: ' \t\r\n ' }],
      totalChunks: 1, hasMore: false, nextOffsetChunks: null, sourceRevision: 0,
      sourceSignature: SOURCE_SIGNATURE,
    };
  };
  await assert.rejects(fixture.generate(), { code: 'OVERVIEW_NO_OUTLINE_NODES' });
  assert.equal(fixture.calls.reads.length, 4);
  assertNoOverviewWrites(fixture);
  assert.equal(fixture.calls.finished.length, 0);
});

test('B17 orphan requested-alias persisted tree never shadows usable alternate-alias tree in estimate or generate', async t => {
  const fixture = createFixture(t);
  const prefixedKey = `native-library:${DOCUMENT_KEY}`;
  const altSignature = 'alt-alias-usable-v2';

  // Replace the bare-key chunks with an orphan persisted tree (zero chunks!) while placing the
  // real persisted tree + chunks under the alternate alias `native-library:<paperId>`.
  fixture.db.exec('DELETE FROM rag_chunks');
  fixture.db.exec('DELETE FROM rag_indexes');
  fixture.db.prepare(`INSERT INTO rag_documents (
    document_key, source_type, page_count, heading_count, total_chunk_count, doc_type,
    is_long_document, outline_preferred, structure_source, structure_confidence, overview_status, updated_at
  ) VALUES (?, ?, 4, 1, 0, 'report', 0, 0, 'mineru_headings', 0.8, 'none', 1)`).run(
    DOCUMENT_KEY, SOURCE_TYPE,
  );
  fixture.db.prepare(`INSERT INTO rag_nodes (
    document_key, source_type, node_id, parent_node_id, depth, ordinal, title, role,
    page_start, page_end, chunk_start, chunk_end, chunk_count, token_estimate, summary_status
  ) VALUES (?, ?, 'orphan-1', NULL, 1, 0, 'Orphan Heading Without Chunks', 'body', 0, 1, NULL, NULL, 0, 0, 'none')`).run(
    DOCUMENT_KEY, SOURCE_TYPE,
  );

  fixture.store.indexDocument({
    documentKey: prefixedKey,
    title: 'Usable Alternate Alias Paper',
    sourceType: SOURCE_TYPE,
    sourceSignature: altSignature,
    embeddingModelKey: 'unused-embedding-model',
    totalChunkCount: 2,
    pageCount: 4,
    itemType: 'journalArticle',
    mineruHeadings: [
      { title: '1. Background', pageIndex: 0, chunkIndex: 0, level: 1 },
      { title: '2. Experimental Findings', pageIndex: 2, chunkIndex: 1, level: 1 },
    ],
    chunks: [
      {
        chunkId: 'alt-c0', chunkIndex: 0, pageIndex: 0,
        text: 'Background evidence stored on the alternate physical alias. '.repeat(12),
        embedding: [1, 0, 0, 0],
      },
      {
        chunkId: 'alt-c1', chunkIndex: 1, pageIndex: 2,
        text: 'Experimental findings stored on the alternate physical alias. '.repeat(12),
        embedding: [0, 1, 0, 0],
      },
    ],
  });

  const est = await fixture.estimate({ documentKey: DOCUMENT_KEY });
  assert.equal(est.outlineOrigin, 'persisted');
  assert.equal(est.documentKey, prefixedKey);
  assert.equal(est.sourceSignature, altSignature);
  assert.equal(est.unavailableReason, undefined);
  assert.equal(est.totalNodes, 2);

  const generated = await fixture.generate({
    documentKey: DOCUMENT_KEY,
    expectedSourceSignature: est.sourceSignature,
    expectedStructureFingerprint: est.structureFingerprint,
  });
  assert.equal(generated.status, 'ready');
  assert.equal(generated.documentKey, prefixedKey);
  assert.equal(generated.sourceSignature, altSignature);
  assert.equal(generated.structureFingerprint, est.structureFingerprint);
  assert.equal(generated.llmCallsUsed, est.estimatedCalls);
  assert.equal(generated.chapters.length, 2);

  // Reload with bare DOCUMENT_KEY via desktop getDocumentOverview, exportOverviewToNote, and MCP paperBriefs:
  // all three must resolve the usable alternate alias and NEVER hit the orphan bare heading.
  const reloaded = await getDocumentOverview({
    ragStore: fixture.ragStore,
    documentKey: DOCUMENT_KEY,
    sourceType: SOURCE_TYPE,
  });
  assert.equal(reloaded.status, 'ready');
  assert.equal(reloaded.documentKey, prefixedKey);
  assert.deepEqual(
    reloaded.chapters.map((c: Row) => c.title),
    ['1. Background', '2. Experimental Findings'],
  );

  const noteStore = createNoteStore({
    notesDatabasePath: path.join(fixture.appPaths.dataDir, 'notes-b17.sqlite'),
  });
  fixture.resources.push(noteStore);
  const exported = await exportOverviewToNote({
    ragStore: fixture.ragStore,
    noteStore,
    paperId: DOCUMENT_KEY,
    documentKey: DOCUMENT_KEY,
    sourceType: SOURCE_TYPE,
    locale: 'en-US',
  });
  assert.equal(exported.chapterCount, 2);
  const savedNote = noteStore.getNote({ id: exported.noteId });
  assert.ok(savedNote);
  assert.ok(String(savedNote.content).includes('1. Background'));
  assert.ok(String(savedNote.content).includes('2. Experimental Findings'));
  assert.equal(String(savedNote.content).includes('Orphan Heading Without Chunks'), false);

  const mcpService = {
    getPaperDetails: () => ({
      id: DOCUMENT_KEY,
      title: 'Usable Alternate Alias Paper',
      itemType: 'journalArticle',
      ragEnabled: true,
      primaryAttachmentId: 'pdf-original',
      sourceRevision: 0,
      sourcePaused: false,
    }),
    getExcludedPaperIds: () => new Set<string>(),
    getRagDb: () => new DatabaseSync(fixture.appPaths.ragDatabasePath, { readOnly: true }),
    getLibraryDb: () => new DatabaseSync(fixture.appPaths.libraryDatabasePath, { readOnly: true }),
  };
  const mcpReloaded = paperBriefs.getDocumentOverview(mcpService, { paperId: DOCUMENT_KEY });
  assert.equal(mcpReloaded.overviewStatus, 'ready');
  assert.deepEqual(
    mcpReloaded.chapters.map((c: Row) => c.title),
    ['1. Background', '2. Experimental Findings'],
  );
});

test('B18 persisted >5000-node tree keeps full-tree structureFingerprint parity between estimate and generate', async t => {
  const fixture = createFixture(t, { empty: true });
  fixture.db.exec('DELETE FROM rag_indexes');
  fixture.db.prepare(`INSERT INTO rag_indexes (
    document_key, source_type, title, source_signature, embedding_model_key, embedding_dimension,
    total_chunk_count, chunk_count, indexed_chunk_count, indexed_at, status
  ) VALUES (?, ?, ?, ?, 'unused-embedding-model', 4, 1, 1, 1, 1, 'ready')`).run(
    DOCUMENT_KEY, SOURCE_TYPE, '5001-Node Persisted Monograph', SOURCE_SIGNATURE,
  );
  fixture.db.prepare(`INSERT INTO rag_documents (
    document_key, source_type, page_count, heading_count, total_chunk_count, doc_type,
    is_long_document, outline_preferred, structure_source, structure_confidence, overview_status, updated_at
  ) VALUES (?, ?, 5001, 5001, 1, 'book', 1, 1, 'pdf_outline', 0.95, 'none', 1)`).run(
    DOCUMENT_KEY, SOURCE_TYPE,
  );
  fixture.db.prepare(`INSERT INTO rag_chunks (
    document_key, source_type, chunk_id, chunk_index, page_index, text, section_path, node_id
  ) VALUES (?, ?, 'c-0', 0, 0, ?, '["Section 1"]', 'n-0')`).run(
    DOCUMENT_KEY, SOURCE_TYPE, 'Real technical content for the first active section. '.repeat(14),
  );
  const insertNode = fixture.db.prepare(`INSERT INTO rag_nodes (
    document_key, source_type, node_id, parent_node_id, depth, ordinal, title, role,
    page_start, page_end, chunk_start, chunk_end, chunk_count, token_estimate, summary_status
  ) VALUES (?, ?, ?, NULL, 1, ?, ?, 'body', ?, ?, ?, ?, ?, ?, 'none')`);
  fixture.db.exec('BEGIN');
  try {
    for (let i = 0; i < 5001; i += 1) {
      const hasChunk = i === 0;
      insertNode.run(
        DOCUMENT_KEY, SOURCE_TYPE, `n-${i}`, i, `Section ${i + 1}`,
        i, i, hasChunk ? 0 : null, hasChunk ? 0 : null, hasChunk ? 1 : 0, hasChunk ? 160 : 0,
      );
    }
    fixture.db.exec('COMMIT');
  } catch (error) {
    fixture.db.exec('ROLLBACK');
    throw error;
  }

  const treeMeta = fixture.store.getDocumentOutlineTree({
    documentKey: DOCUMENT_KEY, sourceType: SOURCE_TYPE, offset: 0, limit: 10,
  });
  assert.equal(treeMeta.totalCount, 5001);

  const est = await fixture.estimate();
  assert.equal(est.outlineOrigin, 'persisted');
  assert.equal(est.truncated, true);
  assert.equal(est.structureFingerprint, treeMeta.structureFingerprint);
  assert.equal(est.totalNodes, 1);
  assert.equal(est.estimatedCalls, 2);

  const generated = await fixture.generate({
    expectedStructureFingerprint: est.structureFingerprint,
  });
  assert.equal(generated.status, 'ready');
  assert.equal(generated.structureFingerprint, treeMeta.structureFingerprint);
  assert.equal(generated.llmCallsUsed, est.estimatedCalls);
});
