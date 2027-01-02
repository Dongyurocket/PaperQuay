import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { createRagStore } = require('../electron/backend/ragStore.cjs');
const { createSourceBarrier } = require('../electron/backend/rag/sourceBarrier.cjs');
const { resolveOverviewSource, buildDerivedOverviewOutline } = require('../electron/backend/rag/structureRecovery.cjs');
const indexing = require('../electron/backend/rag/indexing.cjs');
const schema = require('../electron/backend/rag/schema.cjs');

type Db = import('node:sqlite').DatabaseSync;
const mineru = 'mineru-markdown';
const pdf = 'pdf-text';
const bare = 'paper_x';
const alias = 'native-library:paper_x';
const cursorKey = 'structure_backfill_cursor_v1';
const deferred = { deferVectorBackfill: true, deferStructureBackfill: true };
const automatic = { deferVectorBackfill: true, deferStructureBackfill: false };
const oneDoc = { maxDocs: 1, maxDurationMs: Infinity };

function fixture(t: TestContext) {
  const root = path.resolve(import.meta.dirname, '../.tmp-work');
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(path.join(root, 'rag-structure-'));
  const paths = { ragDatabasePath: path.join(dir, 'rag.db'), libraryDatabasePath: path.join(dir, 'library.db') };
  const handles: Array<{ close(): void }> = [];
  t.after(() => {
    try {
      for (const handle of handles.reverse()) handle.close();
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  function connect(filename: string, readOnly = false): Db {
    const connection = new DatabaseSync(filename, { readOnly });
    handles.push({ close() { if (connection.isOpen) connection.close(); } });
    return connection;
  }
  function open(options: Record<string, boolean> = deferred) {
    const store = createRagStore(paths, { disableFts: true, ...options });
    handles.push(store);
    return store;
  }
  const db: Db = schema.openDatabase(paths.ragDatabasePath, deferred);
  handles.push({ close() { if (db.isOpen) db.close(); } });
  return { db, dir, paths, open, connect };
}

function chunks(count: number, pages: number, headings: number, label: string) {
  return Array.from({ length: count }, (_, i) => ({
    chunkId: `c-${i}`,
    chunkIndex: i,
    pageIndex: Math.floor(i * pages / count),
    sectionPath: [`${label} area ${1 + Math.floor(i * headings / count)}`],
    text: `${label} paragraph ${i} — 正文 Δp = ${i + 1} Pa.\nSecond line.`,
  }));
}

// Insert the pre-outline layout directly. Normal indexing can evict a sibling PDF
// source, and generates nodes eagerly on current versions.
function seed(db: Db, documentKey = bare, sourceType = mineru, label = 'Methods', count = 6) {
  db.prepare(`INSERT INTO rag_indexes
    (document_key, source_type, title, source_signature, embedding_model_key, embedding_dimension,
     total_chunk_count, chunk_count, indexed_chunk_count, indexed_at, status)
    VALUES (?, ?, ?, ?, 'legacy', 0, ?, ?, ?, 1, 'ready')`)
    .run(documentKey, sourceType, label, `sig-${label}`, count, count, count);
  const insert = db.prepare(`INSERT INTO rag_chunks
    (document_key, source_type, chunk_id, chunk_index, page_index, section_path, text)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  for (const chunk of chunks(count, 3, 3, label)) {
    insert.run(documentKey, sourceType, chunk.chunkId, chunk.chunkIndex, chunk.pageIndex,
      JSON.stringify(chunk.sectionPath), chunk.text);
  }
  return { documentKey, sourceType };
}

function seedVectors(db: Db, documentKey: string, sourceType: string, count: number, dimension: number) {
  const target = { documentKey, sourceType };
  indexing.indexDocument(db, {
    ...target, title: 'Legacy study', sourceSignature: `sig-${documentKey}`,
    embeddingModelKey: `fixture-${dimension}`, totalChunkCount: count,
    chunks: chunks(count, 16, 22, 'Methods').map((chunk, i) => ({
      ...chunk, embedding: Array.from({ length: dimension }, (_, j) => (i + j + 1) / (count + dimension)),
    })),
  });
  for (const table of ['rag_nodes', 'rag_documents']) {
    db.prepare(`DELETE FROM ${table} WHERE document_key=? AND source_type=?`).run(documentKey, sourceType);
  }
  db.prepare('UPDATE rag_chunks SET node_id=NULL WHERE document_key=? AND source_type=?').run(documentKey, sourceType);
  return target;
}

function vectorSnapshot(db: Db) {
  const dimensions = db.prepare('SELECT dimension FROM rag_vec_dimensions ORDER BY dimension').all();
  return {
    text: db.prepare('SELECT id, chunk_id, hex(text) AS bytes FROM rag_chunks ORDER BY id').all(),
    vectors: dimensions.flatMap(({ dimension }) => db.prepare(`
      SELECT rowid, document_key, source_type, hex(embedding) AS bytes
      FROM rag_vec_${Number(dimension)} ORDER BY rowid`).all()),
    documents: db.prepare(`SELECT * FROM rag_document_vectors
      ORDER BY document_key, dimension, embedding_model_key`).all(),
  };
}

function structure(db: Db) {
  return {
    documents: db.prepare('SELECT * FROM rag_documents ORDER BY document_key, source_type').all(),
    nodes: db.prepare('SELECT * FROM rag_nodes ORDER BY document_key, source_type, ordinal').all(),
    mappings: db.prepare('SELECT id, node_id FROM rag_chunks ORDER BY id').all(),
  };
}

function assertMapped(db: Db, target: { documentKey: string; sourceType: string }, count = 6) {
  const rows = db.prepare(`SELECT c.chunk_id, c.section_path, n.node_id, n.title
    FROM rag_chunks c LEFT JOIN rag_nodes n
      ON n.document_key=c.document_key AND n.source_type=c.source_type AND n.node_id=c.node_id
    WHERE c.document_key=? AND c.source_type=? ORDER BY c.chunk_index`).all(target.documentKey, target.sourceType);
  assert.equal(rows.length, count);
  for (const row of rows) {
    assert.ok(row.node_id, `unmapped ${target.documentKey}/${target.sourceType}/${row.chunk_id}`);
    if (row.section_path) assert.equal(row.title, JSON.parse(String(row.section_path)).at(-1));
  }
}

function managedFixture(t: TestContext, names: string[]) {
  const f = fixture(t);
  const library = f.connect(f.paths.libraryDatabasePath);
  library.exec(`
    CREATE TABLE papers(id TEXT PRIMARY KEY, rag_enabled INTEGER);
    CREATE TABLE paper_pdf_sources(paper_id TEXT PRIMARY KEY, primary_attachment_id TEXT,
      source_revision INTEGER, source_paused INTEGER, source_status TEXT);
    CREATE TABLE attachments(id TEXT PRIMARY KEY, paper_id TEXT, kind TEXT);
  `);
  f.db.exec('CREATE TABLE rag_pdf_sources(paper_id TEXT PRIMARY KEY, source_revision INTEGER NOT NULL)');
  for (const id of names) {
    library.prepare('INSERT INTO papers VALUES (?,1)').run(id);
    library.prepare("INSERT INTO paper_pdf_sources VALUES (?, ?, 0, 0, 'single')").run(id, `att-${id}`);
    library.prepare("INSERT INTO attachments VALUES (?, ?, 'pdf')").run(`att-${id}`, id);
    seed(f.db, id);
  }
  return { ...f, library, barrier: createSourceBarrier(f.paths, () => f.db) };
}

test('A01 recovers all 22 headings and 151 chunk assignments on 16 legacy pages', (t) => {
  const { db, open } = fixture(t);
  const target = seedVectors(db, bare, mineru, 151, 3);
  assert.equal(db.prepare('SELECT status FROM rag_indexes').get()?.status, 'ready');
  assert.equal(structure(db).nodes.length, 0);
  const before = vectorSnapshot(db);
  assert.equal(before.vectors.length, 151);
  assert.equal(before.documents.length, 1);
  const store = open();
  const result = store.ensureDocumentStructure(target);
  assert.equal(result.status, 'written');
  assert.equal(result.nodeCount, 22);
  const tree = store.getDocumentOverviewOutlinePreview(target);
  assert.equal(tree.origin, 'persisted');
  assert.equal(tree.structureSource, 'mineru_headings');
  assert.equal(tree.pageCount, 16);
  assert.equal(tree.document.headingCount, 22);
  assert.equal(tree.document.totalChunkCount, 151);
  assert.deepEqual(tree.nodes.map((node: any) => node.title),
    Array.from({ length: 22 }, (_, i) => `Methods area ${i + 1}`));
  assertMapped(db, target, 151);
  assert.deepEqual(vectorSnapshot(db), before);
});

test('A02 clears only the legacy zero-heading error placeholder on successful recovery', (t) => {
  const { db, open } = fixture(t);
  const target = seed(db);
  db.prepare(`INSERT INTO rag_documents(document_key, source_type, heading_count,
    overview_status, overview_json, overview_model_key) VALUES (?, ?, 0, 'error', NULL, 'broken')`).run(bare, mineru);
  assert.equal(open().ensureDocumentStructure(target).status, 'written');
  const [doc] = structure(db).documents;
  assert.equal(doc.heading_count, 3);
  assert.equal(doc.overview_status, 'none');
  assert.equal(doc.overview_model_key, null);
  assert.equal(doc.overview_json, null);
  assertMapped(db, target);
});

test('A03 preserves manual overrides, document type and existing overview metadata', (t) => {
  const { db, open } = fixture(t);
  const store = open();
  for (const [override, status, type] of [
    [1, 'ready', 'book'], [0, 'paused', 'thesis'], [null, 'running', 'paper'], [0, 'error', 'book'],
  ] as const) {
    const target = seed(db, `paper_${status}`);
    const overview = `{ "summary": "${status} 已保存" }`;
    db.prepare(`INSERT INTO rag_documents(document_key, source_type, long_doc_override, doc_type,
      overview_status, overview_json, overview_model_key) VALUES (?, ?, ?, ?, ?, ?, 'saved-model')`)
      .run(target.documentKey, mineru, override, type, status, overview);
    assert.equal(store.ensureDocumentStructure(target).status, 'written');
    const doc = db.prepare('SELECT * FROM rag_documents WHERE document_key=?').get(target.documentKey)!;
    assert.deepEqual([doc.long_doc_override, doc.doc_type, doc.overview_status, doc.overview_json, doc.overview_model_key],
      [override, type, status, overview, 'saved-model']);
    assertMapped(db, target);
  }
});

test('A04 ensure never replaces a native PDF tree or its summaries and mappings', (t) => {
  const { db, open } = fixture(t);
  const target = seed(db, bare, pdf);
  const store = open();
  const native = store.upsertDocumentStructure({
    ...target, pageCount: 3,
    pdfOutline: ['Native introduction', 'Native results', 'Native conclusions']
      .map((title, i) => ({ title, pageNumber: i + 1, items: [] })),
  });
  assert.equal(native.structureSource, 'pdf_outline');
  db.exec("UPDATE rag_nodes SET summary_status='ready', summary_text='retained'");
  const before = structure(db);
  assert.ok(before.nodes.length > 0);
  assert.equal(store.ensureDocumentStructure(target).status, 'already_present');
  assert.deepEqual(structure(db), before);
});

test('A05 maxDocs=1 resumes at the other source of the same physical key', (t) => {
  const { db, open } = fixture(t);
  const first = seed(db, bare, mineru, 'Miner');
  const second = seed(db, bare, pdf, 'Original');
  const store = open();
  const step = store.stepStructureBackfill(oneDoc);
  assert.equal(step.written, 1);
  assert.deepEqual(step.cursor, first);
  assert.deepEqual(store.structureBackfillStatus().cursor, first);
  assertMapped(db, first);
  assert.equal(structure(db).documents.length, 1);
  const end = store.stepStructureBackfill(oneDoc);
  assert.equal(end.written, 1);
  assert.equal(end.scanComplete, true);
  assertMapped(db, second);
  assert.equal(store.structureBackfillStatus().cursor, null);
});

test('A06 aliases keep independent chunks and an empty requested placeholder cannot shadow real text', (t) => {
  const { db, open } = fixture(t);
  const real = seed(db, alias, mineru, 'Prefixed');
  db.prepare('INSERT INTO rag_documents(document_key, source_type) VALUES (?, ?)').run(bare, mineru);
  const store = open();
  const preview = store.getDocumentOverviewOutlinePreview({ documentKey: bare, sourceType: 'auto' });
  assert.equal(preview.documentKey, alias);
  assert.equal(preview.origin, 'derived');
  const other = seed(db, bare, mineru, 'Bare');
  assert.equal(store.ensureDocumentStructure({ ...real, exactPhysicalKey: true }).status, 'written');
  assertMapped(db, real);
  assert.equal(db.prepare('SELECT count(node_id) AS n FROM rag_chunks WHERE document_key=?').get(bare)?.n, 0);
  assert.equal(store.ensureDocumentStructure({ ...other, exactPhysicalKey: true }).status, 'written');
  assertMapped(db, real);
  assertMapped(db, other);
});

test('A07 a usable tree outranks ready chunks, orphan nodes and empty metadata across aliases', (t) => {
  const { db, open } = fixture(t);
  const ready = seed(db, bare, mineru, 'Ready');
  const persisted = seed(db, alias, pdf, 'Native');
  const store = open();
  assert.equal(store.ensureDocumentStructure(persisted).status, 'written');
  const request = { documentKey: bare, sourceType: 'auto' };
  const preferred = resolveOverviewSource(db, request);
  assert.equal(preferred.documentKey, alias);
  assert.equal(preferred.sourceType, pdf);
  assert.equal(preferred.hasNodes, true);
  assert.equal(preferred.hasNonEmptyText, true);
  db.prepare('DELETE FROM rag_chunks WHERE document_key=?').run(alias);
  db.prepare('INSERT INTO rag_documents(document_key, source_type) VALUES (?, ?)').run(alias, mineru);
  const fallback = resolveOverviewSource(db, { ...request, documentKey: alias });
  assert.equal(fallback.documentKey, ready.documentKey);
  assert.equal(fallback.sourceType, ready.sourceType);
  assert.equal(fallback.hasNodes, false);
  assert.equal(fallback.hasNonEmptyText, true);
  assert.equal(store.ensureDocumentStructure({ documentKey: alias }).status, 'written');
  assertMapped(db, ready);
  const recovered = store.getDocumentOverviewOutlinePreview({ documentKey: alias, sourceType: 'auto' });
  assert.equal(recovered.origin, 'persisted');
  assert.equal(recovered.documentKey, bare);
  assert.equal(recovered.sourceType, mineru);
  assert.ok(recovered.nodes.every((node: any) => node.title.startsWith('Ready area')));
});

test('A07b background scan backfills the exact prefixed key despite a same-source bare tree', (t) => {
  const { db, open } = fixture(t);
  const existing = seed(db, bare, mineru, 'Existing');
  const missing = seed(db, alias, mineru, 'Missing');
  const store = open();
  assert.equal(store.ensureDocumentStructure(existing).status, 'written');
  const before = db.prepare('SELECT * FROM rag_nodes WHERE document_key=? ORDER BY ordinal');
  const original = before.all(bare);
  assert.equal(resolveOverviewSource(db, missing).documentKey, bare);
  assert.equal(resolveOverviewSource(db, missing, { exactPhysicalKey: true }).hasNodes, false);
  const step = store.stepStructureBackfill(oneDoc);
  assert.equal(step.written, 1);
  assert.equal(step.skipped, 0);
  assertMapped(db, missing);
  assertMapped(db, existing);
  assert.deepEqual(before.all(bare), original);
});

test('A08 ignores empty, whitespace, note, orphan and pending sources but accepts lexical-ready chunks', (t) => {
  const { db, open } = fixture(t);
  seed(db, 'paper_empty', mineru, 'Empty', 0);
  seed(db, 'paper_blank');
  seed(db, 'paper_note', 'note');
  seed(db, 'paper_orphan');
  seed(db, 'paper_pending');
  const lexical = seed(db, 'paper_lexical');
  db.exec(`
    UPDATE rag_chunks SET text=' ' || char(9, 10, 13) WHERE document_key='paper_blank';
    DELETE FROM rag_indexes WHERE document_key='paper_orphan';
    UPDATE rag_indexes SET status='pending', lexical_ready_at=NULL WHERE document_key='paper_pending';
    UPDATE rag_indexes SET status='pending', lexical_ready_at=42 WHERE document_key='paper_lexical';
  `);
  const step = open().stepStructureBackfill({ maxDocs: 10, maxDurationMs: Infinity });
  assert.equal(step.scanComplete, true);
  assert.equal(step.written, 1);
  const state = structure(db);
  assert.deepEqual(state.documents.map((row) => row.document_key), [lexical.documentKey]);
  assert.ok(state.nodes.every((row) => row.document_key === lexical.documentKey));
  assert.equal(state.mappings.filter((row) => row.node_id).length, 6);
  assertMapped(db, lexical);
});

test('A09 derived writes respect membership, pause, ambiguous PDFs and missing primaries until restored', (t) => {
  const ids = ['paper_excluded', 'paper_paused', 'paper_multiple', 'paper_changed', 'paper_stamped'];
  const { db, library, barrier, open } = managedFixture(t, ids);
  library.exec(`
    UPDATE papers SET rag_enabled=0 WHERE id='paper_excluded';
    UPDATE paper_pdf_sources SET source_paused=1 WHERE paper_id='paper_paused';
    INSERT INTO attachments VALUES ('extra', 'paper_multiple', 'pdf');
    UPDATE paper_pdf_sources SET primary_attachment_id=NULL, source_revision=1 WHERE paper_id='paper_changed';
    UPDATE paper_pdf_sources SET primary_attachment_id=NULL WHERE paper_id='paper_stamped';
  `);
  db.exec("INSERT INTO rag_pdf_sources VALUES ('paper_stamped',0)");
  const reasons = ['excluded', 'paused', 'ambiguous', 'source_missing', 'source_missing'];
  const store = open();
  const before = structure(db);
  const changes = () => db.prepare('SELECT total_changes() AS n').get()?.n;
  const initial = changes();
  for (const [i, id] of ids.entries()) {
    const request = { documentKey: `native-library:${id}`, sourceType: mineru };
    const expected = { status: 'blocked', reason: reasons[i] };
    assert.deepEqual(barrier.writeDerived(db, request, () => assert.fail(id)), expected);
    assert.deepEqual(store.ensureDocumentStructure(request), expected);
  }
  assert.equal(changes(), initial);
  const batch = { maxDocs: 8, maxDurationMs: Infinity };
  const blocked = store.stepStructureBackfill(batch);
  assert.equal(blocked.blocked, ids.length);
  assert.equal(blocked.written, 0);
  assert.equal(blocked.scanComplete, true);
  assert.deepEqual(structure(db), before);
  assert.equal(library.prepare("SELECT source_paused FROM paper_pdf_sources WHERE paper_id='paper_paused'").get()?.source_paused, 1);
  library.exec(`
    UPDATE papers SET rag_enabled=1;
    UPDATE paper_pdf_sources SET source_paused=0, primary_attachment_id='att-' || paper_id;
    DELETE FROM attachments WHERE id='extra';
  `);
  db.exec("INSERT INTO rag_pdf_sources VALUES ('paper_changed',1)");
  const recovered = store.stepStructureBackfill(batch);
  assert.equal(recovered.written, ids.length);
  assert.equal(recovered.blocked, 0);
  for (const documentKey of ids) assertMapped(db, { documentKey, sourceType: mineru });
});

test('A10 replaced PDFs and stale revisions never discard the old index, restamp or resume a paused source', (t) => {
  const { db, library, barrier, open } = managedFixture(t, [bare]);
  db.prepare('INSERT INTO rag_pdf_sources VALUES (?,0)').run(bare);
  const store = open();
  const remove = t.mock.method(indexing, 'removeDocumentIndex');
  const snapshot = () => ({
    indexes: db.prepare('SELECT * FROM rag_indexes').all(),
    chunks: db.prepare('SELECT * FROM rag_chunks ORDER BY id').all(),
    stamps: db.prepare('SELECT * FROM rag_pdf_sources').all(),
    ...structure(db),
  });
  const before = snapshot();
  const target = { documentKey: bare, sourceType: mineru, rebuild: true };
  const stale = (request: object, reason: string) => {
    const expected = { status: 'stale', reason };
    assert.deepEqual(barrier.writeDerived(db, request, () => assert.fail('stale write executed')), expected);
    assert.deepEqual(store.ensureDocumentStructure(request), expected);
    assert.deepEqual(snapshot(), before);
  };
  stale({ ...target, primaryAttachmentId: 'another-pdf', sourceRevision: 0 }, 'source_changed');
  library.exec("UPDATE paper_pdf_sources SET primary_attachment_id='replacement', source_revision=1");
  stale({ ...target, sourceRevision: 0 }, 'source_changed');
  stale({ ...target, sourceRevision: 1 }, 'revision_mismatch');
  assert.equal(store.stepStructureBackfill().blocked, 1);
  library.exec('UPDATE paper_pdf_sources SET source_paused=1');
  assert.deepEqual(store.ensureDocumentStructure({ ...target, sourceRevision: 1 }),
    { status: 'blocked', reason: 'paused' });
  assert.equal(library.prepare('SELECT source_paused FROM paper_pdf_sources').get()?.source_paused, 1);
  assert.equal(remove.mock.callCount(), 0);
  assert.deepEqual(snapshot(), before);
});

test('A11 a competing writer committing immediately before BEGIN wins the in-transaction node check', (t) => {
  const { db, paths, connect } = fixture(t);
  const request = seed(db);
  assert.equal(resolveOverviewSource(db, request).hasNodes, false);
  const rival = connect(paths.ragDatabasePath);
  const exec = db.exec.bind(db);
  let winner: ReturnType<typeof structure> | undefined;
  t.mock.method(db, 'exec', (sql: string) => {
    if (!winner && /^BEGIN IMMEDIATE/i.test(sql)) {
      rival.exec(`
        BEGIN IMMEDIATE;
        INSERT INTO rag_documents(document_key,source_type,structure_source,heading_count)
          VALUES ('paper_x','mineru-markdown','pdf_outline',1);
        INSERT INTO rag_nodes(document_key,source_type,node_id,title,summary_text,chunk_count)
          VALUES ('paper_x','mineru-markdown','winner','Native outline','Keep this',6);
        UPDATE rag_chunks SET node_id='winner';
        COMMIT;
      `);
      winner = structure(rival);
    }
    return exec(sql);
  });
  const result = indexing.ensureDocumentStructure(db, request);
  assert.ok(winner, 'the competing writer must commit before the recovery lock');
  assert.equal(result.status, 'already_present');
  assert.deepEqual(structure(db), winner);
});

test('A12 an error partway through chunk mapping rolls back metadata, nodes, FTS and prior mappings', (t) => {
  const { db, open } = fixture(t);
  const request = seed(db);
  const store = open();
  const before = structure(db);
  db.exec(`CREATE TRIGGER fail_mapping BEFORE UPDATE OF node_id ON rag_chunks
    WHEN NEW.node_id IS NOT NULL AND (SELECT count(node_id) FROM rag_chunks) = 2
      AND EXISTS (SELECT 1 FROM rag_documents) AND EXISTS (SELECT 1 FROM rag_nodes)
    BEGIN SELECT RAISE(ABORT, 'injected mapping failure'); END`);
  assert.throws(() => store.ensureDocumentStructure(request), /injected mapping failure/);
  assert.deepEqual(structure(db), before);
  if (schema.hasRagNodesFtsTable(db)) {
    assert.equal(db.prepare('SELECT count(*) AS n FROM rag_nodes_fts').get()?.n, 0);
  }
  db.exec('DROP TRIGGER fail_mapping');
  assert.equal(store.ensureDocumentStructure(request).status, 'written');
  assertMapped(db, request);
});

test('A13 resumes after interruption, exits an all-blocked pass and restarts on corrupt cursor JSON', (t) => {
  const ids = ['paper_a', 'paper_b', 'paper_c'];
  const { db, library, open } = managedFixture(t, ids);
  library.exec('UPDATE papers SET rag_enabled=0');
  const first = open();
  const step = first.stepStructureBackfill(oneDoc);
  assert.equal(step.blocked, 1);
  const cursor = { documentKey: ids[0], sourceType: mineru };
  assert.deepEqual(step.cursor, cursor);
  assert.deepEqual(JSON.parse(schema.readStoreMeta(db, cursorKey)), cursor);
  first.close();

  // If the persisted cursor were ignored this newly eligible row would be written.
  library.exec("UPDATE papers SET rag_enabled=1 WHERE id='paper_a'");
  const resumed = open();
  assert.deepEqual(resumed.structureBackfillStatus().cursor, cursor);
  const end = resumed.stepStructureBackfill({ maxDocs: 8, maxDurationMs: Infinity });
  assert.equal(end.blocked, 2);
  assert.equal(end.written, 0);
  assert.equal(end.scanComplete, true);
  assert.equal(end.cursor, null);
  assert.equal(resumed.structureBackfillStatus().cursor, null);
  assert.equal(db.prepare('SELECT value FROM rag_store_meta WHERE key=?').get(cursorKey), undefined);
  assert.equal(structure(db).documents.length, 0);
  resumed.close();

  schema.writeStoreMeta(db, cursorKey, '{"documentKey":');
  const restarted = open();
  const recovered = restarted.stepStructureBackfill(oneDoc);
  assert.equal(recovered.written, 1);
  assert.deepEqual(recovered.cursor, cursor);
  assertMapped(db, cursor);
  assert.deepEqual(JSON.parse(schema.readStoreMeta(db, cursorKey)), cursor);
});

test('A14 defers a large document, completes normal work and exposes the entire deferred tree atomically', (t) => {
  const { db, paths, connect, open } = fixture(t);
  const large = seed(db, 'paper_a', mineru, 'Long', 42);
  const small = seed(db, 'paper_b', mineru, 'Short');
  const store = open();
  const budget = { ...oneDoc, maxChunks: 6, largeDocChunkThreshold: 10 };
  const first = store.stepStructureBackfill(budget);
  assert.equal(first.deferred, 1);
  assert.equal(store.structureBackfillStatus().deferredCount, 1);
  assert.equal(first.written, 1);
  assert.equal(first.scanComplete, false);
  assert.deepEqual(first.cursor, small);
  assertMapped(db, small);
  const reader = connect(paths.ragDatabasePath, true);
  const visible = () => [
    reader.prepare("SELECT count(*) AS n FROM rag_documents WHERE document_key='paper_a'").get()?.n,
    reader.prepare("SELECT count(*) AS n FROM rag_nodes WHERE document_key='paper_a'").get()?.n,
    reader.prepare("SELECT count(node_id) AS n FROM rag_chunks WHERE document_key='paper_a'").get()?.n,
  ];
  assert.deepEqual(visible(), [0, 0, 0]);
  const observations: ReturnType<typeof visible>[] = [];
  const run = indexing.stepDocumentStructureBackfill;
  t.mock.method(indexing, 'stepDocumentStructureBackfill', (writer: Db, options: object, barrier: object) => {
    writer.function('observe_mapping', () => { observations.push(visible()); return 0; });
    writer.exec(`CREATE TEMP TRIGGER observe_tree AFTER UPDATE OF node_id ON rag_chunks
      WHEN NEW.document_key='paper_a' AND NEW.node_id IS NOT NULL AND NEW.chunk_index=20
      BEGIN SELECT observe_mapping(); END`);
    return run(writer, options, barrier);
  });
  const last = store.stepStructureBackfill(budget);
  assert.deepEqual(observations, [[0, 0, 0]]);
  assert.equal(last.written, 1);
  assert.equal(last.processedChunks, 42);
  assert.equal(last.scanComplete, true);
  assert.equal(store.structureBackfillStatus().deferredCount, 0);
  assert.deepEqual(visible(), [1, 3, 42]);
  assertMapped(db, large, 42);
});

test('A15 soft document, chunk and time budgets advance only through processed or deferred candidates', (t) => {
  const { db, open } = fixture(t);
  const large = seed(db, 'paper_a', mineru, 'Long', 15);
  const targets = ['paper_b', 'paper_c', 'paper_d', 'paper_e'].map((id) => seed(db, id));
  const store = open();
  const budget = { prefetchLimit: 8, maxDocs: 8, maxChunks: 100, maxDurationMs: Infinity, largeDocChunkThreshold: 10 };
  for (const [i, limit] of [{ maxDocs: 1 }, { maxChunks: 5 }, { maxDurationMs: 1 }].entries()) {
    let tick = 0;
    const clock = i === 2 ? t.mock.method(Date, 'now', () => ++tick) : null;
    const step = store.stepStructureBackfill({ ...budget, ...limit });
    clock?.mock.restore();
    assert.equal(step.deferred, i === 0 ? 1 : 0);
    assert.equal(step.processedDocs, 1);
    assert.equal(step.written, 1);
    assert.equal(step.processedChunks, 6);
    assert.equal(step.scanComplete, false);
    assert.deepEqual(step.cursor, targets[i]);
    assert.deepEqual(JSON.parse(schema.readStoreMeta(db, cursorKey)), targets[i]);
    assertMapped(db, targets[i]);
    assert.equal(structure(db).documents.length, i + 1);
  }
  assert.equal(store.stepStructureBackfill(budget).written, 1);
  assertMapped(db, targets[3]);
  const end = store.stepStructureBackfill(budget);
  assert.equal(end.scanComplete, true);
  assert.equal(end.cursor, null);
  assertMapped(db, large, 15);
  assert.equal(store.structureBackfillStatus().written, 5);
});

test('A16 close cancels the queued immediate before any background write', async (t) => {
  const { db, open } = fixture(t);
  seed(db);
  const before = structure(db);
  const steps = t.mock.method(indexing, 'stepDocumentStructureBackfill');
  const cancel = t.mock.method(globalThis, 'clearImmediate');
  const store = open(automatic);
  assert.equal(store.structureBackfillStatus().running, true);
  assert.deepEqual(structure(db), before);
  store.close();
  assert.equal(cancel.mock.callCount(), 1);
  cancel.mock.restore();
  await nextTurn();
  assert.equal(steps.mock.callCount(), 0);
  assert.equal(store.structureBackfillStatus().running, false);
  assert.deepEqual(structure(db), before);
});

test('A17 replaceWithSnapshot cancels the old generation, drops its queue and scans the reopened DB', async (t) => {
  const { db, open, dir, paths, connect } = fixture(t);
  const snapshot = path.join(dir, 'snapshot.db');
  const replacement = fixture(t);
  const fresh = seed(replacement.db, 'paper_fresh', pdf, 'Restored');
  schema.snapshotTo(replacement.db, snapshot);
  seed(db, 'paper_a', mineru, 'Deferred', 24);
  seed(db, 'paper_b');
  db.close(); // No extra live handle during the Windows file swap.
  const store = open(automatic);
  assert.equal(store.stepStructureBackfill({ ...oneDoc, largeDocChunkThreshold: 10 }).deferred, 1);
  assert.equal(store.structureBackfillStatus().deferredCount, 1);
  assert.equal(store.structureBackfillStatus().running, true);

  const cancel = t.mock.method(globalThis, 'clearImmediate');
  const replacing = store.replaceWithSnapshot(snapshot);
  const cancelled = cancel.mock.callCount();
  cancel.mock.restore();
  const pending = store.structureBackfillStatus();
  await replacing;
  assert.equal(cancelled, 1);
  assert.equal(pending.deferredCount, 0);
  await nextTurn();
  const status = store.structureBackfillStatus();
  assert.equal(status.lastError, null);
  assert.equal(status.scanComplete, true);
  assert.equal(status.running, false);
  assert.equal(status.deferredCount, 0);
  assert.equal(status.scanned, 1);
  assert.equal(status.written, 1);
  assert.equal(status.skipped, 0);
  const reader = connect(paths.ragDatabasePath, true);
  assert.deepEqual(structure(reader).documents.map((row) => row.document_key), [fresh.documentKey]);
  assertMapped(reader, fresh);
});

test('A18 read-only and deferred stores never auto-scan and default startup writes zero nodes synchronously', async (t) => {
  const { db, open } = fixture(t);
  const target = seed(db);
  const steps = t.mock.method(indexing, 'stepDocumentStructureBackfill');
  for (const options of [{ readOnly: true }, { deferStructureBackfill: true }, { deferVectorBackfill: true }]) {
    const store = open(options);
    assert.equal(store.structureBackfillStatus().running, false);
    await nextTurn();
    assert.equal(steps.mock.callCount(), 0);
    assert.equal(store.structureBackfillStatus().scanned, 0);
    assert.equal(structure(db).nodes.length, 0);
    store.close();
  }
  const store = open({});
  assert.equal(store.structureBackfillStatus().running, true);
  assert.equal(steps.mock.callCount(), 0);
  assert.equal(structure(db).nodes.length, 0);
  await nextTurn();
  assert.equal(steps.mock.callCount(), 1);
  assert.equal(store.structureBackfillStatus().written, 1);
  assertMapped(db, target);
});

test('A19 read-only preview on a pre-mapping schema leaves it untouched until a writer upgrades it', (t) => {
  const { db, paths, open, connect } = fixture(t);
  const request = seed(db);
  db.exec(`
    DROP INDEX idx_rag_chunks_doc_node;
    ALTER TABLE rag_chunks DROP COLUMN section_path;
    ALTER TABLE rag_chunks DROP COLUMN node_id;
    DROP TABLE rag_nodes;
    DROP TABLE rag_documents;
  `);
  const ddl = () => db.prepare('SELECT name, sql FROM sqlite_master ORDER BY name').all();
  const before = ddl();
  const reader = connect(paths.ragDatabasePath, true);
  const derived = buildDerivedOverviewOutline(reader, request);
  assert.equal(derived.origin, 'derived');
  assert.ok(derived.nodes.length > 0);
  const readStore = open({ readOnly: true });
  const preview = readStore.getDocumentOverviewOutlinePreview(request);
  assert.equal(preview.origin, 'derived');
  assert.deepEqual(preview.nodes, derived.nodes);
  assert.deepEqual(ddl(), before);
  readStore.close();
  reader.close();
  const store = open();
  const columns = schema.getTableColumns(db, 'rag_chunks');
  assert.equal(columns.has('section_path'), true);
  assert.equal(columns.has('node_id'), true);
  assert.equal(store.ensureDocumentStructure(request).status, 'written');
  const tree = store.getDocumentOverviewOutlinePreview(request);
  assert.equal(tree.origin, 'persisted');
  assert.equal(tree.structureFingerprint, preview.structureFingerprint);
  assertMapped(db, request);
});

test('A20 on-demand and background recovery preserve raw chunk text, vec0 bytes and document vectors', (t) => {
  const { db, open } = fixture(t);
  const first = seedVectors(db, 'paper_a', mineru, 44, 3);
  const second = seedVectors(db, 'paper_b', pdf, 66, 4);
  const store = open();
  const before = vectorSnapshot(db);
  assert.equal(before.documents.length, 2);
  assert.equal(before.text.length, 110);
  assert.equal(before.vectors.length, 110);
  assert.ok(before.documents.every((row) => row.embedding instanceof Uint8Array && row.embedding.byteLength > 0));
  assert.ok(before.vectors.every((row) => typeof row.bytes === 'string' && row.bytes.length > 0));
  assert.equal(store.ensureDocumentStructure(first).status, 'written');
  assert.deepEqual(vectorSnapshot(db), before);
  assert.equal(store.stepStructureBackfill().written, 1);
  assertMapped(db, first, 44);
  assertMapped(db, second, 66);
  assert.deepEqual(vectorSnapshot(db), before);
});
