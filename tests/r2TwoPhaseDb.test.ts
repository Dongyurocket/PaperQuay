import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const sqliteVec = require('sqlite-vec');
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { createRagStore } = require('../electron/backend/ragStore.cjs');
const { createRagWorkerStore, RAG_WORKER_METHODS } = require('../electron/backend/ragWorkerHost.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const {
  STAGED_COMMIT_BATCH_SIZE,
  computeChunkContentHash,
} = require('../electron/backend/rag/indexing.cjs');
const {
  RAG_INDEX_WRITE_COMMANDS,
  createPaperRagLock,
  guardRagIndexCommands,
  ragAttachChunkVectors,
  ragIndexDocumentLexical,
} = require('../electron/backend/ragMembership.cjs');
const {
  searchFtsChunks,
  searchExactSignalChunks,
} = require('../electron/shared/ragSearch.cjs');

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), `paperquay-r2-${prefix}-`));
}

function cleanupTempDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
  } catch {
    // Windows may briefly hold SQLite/worker handles after close.
  }
}

function openVecDb(dbPath: string, readOnly = false) {
  const db = new DatabaseSync(dbPath, { readOnly, allowExtension: true });
  db.enableLoadExtension(true);
  try {
    sqliteVec.load(db);
  } finally {
    db.enableLoadExtension(false);
  }
  return db;
}

function listIndexColumns(db: any, indexName: string): string[] {
  return db
    .prepare(`PRAGMA index_info(${indexName})`)
    .all()
    .sort((left: { seqno: number }, right: { seqno: number }) => left.seqno - right.seqno)
    .map((row: { name: string }) => row.name);
}

test('schema adds lexical_ready_at, content_hash, and idx_rag_chunks_content_hash idempotently on fresh and legacy DBs and guards legacy read-only queries', () => {
  const freshDir = makeTempDir('schema-fresh');
  const freshPath = path.join(freshDir, 'paperquay-rag.sqlite');
  const freshStore = createRagStore({ ragDatabasePath: freshPath });

  try {
    freshStore.close();
    const db = new DatabaseSync(freshPath, { readOnly: true });
    try {
      const indexCols = new Set(db.prepare('PRAGMA table_info(rag_indexes)').all().map((r: any) => r.name));
      const chunkCols = new Set(db.prepare('PRAGMA table_info(rag_chunks)').all().map((r: any) => r.name));
      assert.ok(indexCols.has('lexical_ready_at'), 'fresh DB must have rag_indexes.lexical_ready_at');
      assert.ok(chunkCols.has('content_hash'), 'fresh DB must have rag_chunks.content_hash');
      assert.deepEqual(
        listIndexColumns(db, 'idx_rag_chunks_content_hash'),
        ['document_key', 'source_type', 'content_hash'],
      );
    } finally {
      db.close();
    }
  } finally {
    cleanupTempDir(freshDir);
  }

  // Legacy DB without lexical_ready_at or content_hash: verify read-only search still works via getTableColumns() guard
  // BEFORE migration, and migration adds columns + index idempotently afterwards.
  const legacyDir = makeTempDir('schema-legacy');
  const legacyPath = path.join(legacyDir, 'paperquay-rag.sqlite');
  const legacyDb = new DatabaseSync(legacyPath);
  try {
    legacyDb.exec(`
      CREATE TABLE rag_indexes (
        document_key TEXT NOT NULL,
        source_type TEXT NOT NULL,
        title TEXT,
        source_signature TEXT NOT NULL,
        embedding_model_key TEXT NOT NULL,
        embedding_dimension INTEGER NOT NULL,
        total_chunk_count INTEGER NOT NULL,
        chunk_count INTEGER NOT NULL,
        indexed_chunk_count INTEGER NOT NULL,
        indexed_at INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'ready', 'failed')),
        last_error TEXT,
        failed_at INTEGER,
        retry_after_ms INTEGER,
        cooldown_until INTEGER,
        PRIMARY KEY (document_key, source_type)
      );
      CREATE TABLE rag_chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        document_key TEXT NOT NULL,
        source_type TEXT NOT NULL,
        chunk_id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        page_index INTEGER,
        block_id TEXT,
        text TEXT NOT NULL,
        UNIQUE (document_key, source_type, chunk_id)
      );
      CREATE VIRTUAL TABLE rag_chunks_fts USING fts5(text, tokenize='unicode61');
      INSERT INTO rag_indexes VALUES (
        'legacy-paper', 'mineru-markdown', 'Legacy', 'sig-1', 'model-1', 4, 1, 1, 1, 1000, 'ready', NULL, NULL, NULL, NULL
      );
      INSERT INTO rag_chunks (document_key, source_type, chunk_id, chunk_index, page_index, text)
      VALUES ('legacy-paper', 'mineru-markdown', 'legacy-c0', 0, 0, 'Legacy rotorcraft hover Equation (2.1) analysis.');
      INSERT INTO rag_chunks_fts(rowid, text) SELECT id, text FROM rag_chunks;
    `);
  } finally {
    legacyDb.close();
  }

  const roLegacy = new DatabaseSync(legacyPath, { readOnly: true });
  try {
    const ftsRes = searchFtsChunks(roLegacy, {
      matchQuery: '"rotorcraft"',
      readyMode: 'index',
      dimension: 4,
      limit: 5,
    });
    assert.equal(ftsRes.status, 'searched');
    assert.equal(ftsRes.rows.length, 1);
    assert.equal(ftsRes.rows[0].chunkId, 'legacy-c0');

    const exactRes = searchExactSignalChunks(roLegacy, {
      queryText: 'Equation (2.1)',
      documentKey: 'legacy-paper',
      readyMode: 'exists',
      limit: 5,
    });
    assert.equal(exactRes.length, 1);
    assert.equal(exactRes[0].chunkId, 'legacy-c0');
  } finally {
    roLegacy.close();
  }

  // Open twice with createRagStore to verify idempotent migration.
  const firstOpen = createRagStore({ ragDatabasePath: legacyPath });
  const statusAfterMigrate = firstOpen.getDocumentIndexStatus({
    documentKey: 'legacy-paper',
    sourceType: 'mineru-markdown',
  });
  assert.equal(statusAfterMigrate?.status, 'ready');
  assert.equal(statusAfterMigrate?.lexicalReadyAt, null);
  firstOpen.close();

  const secondOpen = createRagStore({ ragDatabasePath: legacyPath });
  secondOpen.close();

  const verifyDb = new DatabaseSync(legacyPath, { readOnly: true });
  try {
    const indexCols = new Set(verifyDb.prepare('PRAGMA table_info(rag_indexes)').all().map((r: any) => r.name));
    const chunkCols = new Set(verifyDb.prepare('PRAGMA table_info(rag_chunks)').all().map((r: any) => r.name));
    assert.ok(indexCols.has('lexical_ready_at'));
    assert.ok(chunkCols.has('content_hash'));
    assert.deepEqual(
      listIndexColumns(verifyDb, 'idx_rag_chunks_content_hash'),
      ['document_key', 'source_type', 'content_hash'],
    );
  } finally {
    verifyDb.close();
    cleanupTempDir(legacyDir);
  }
});

test('(a) Phase 1 indexDocumentLexical makes a document immediately searchable via FTS, exact, readDocumentPages, and getChunkContext BEFORE any vectors exist', () => {
  const dataDir = makeTempDir('phase1-lexical');
  const dbPath = path.join(dataDir, 'paperquay-rag.sqlite');
  const store = createRagStore({ ragDatabasePath: dbPath });

  try {
    const lexicalResult = store.indexDocumentLexical({
      documentKey: 'textbook-1',
      title: 'Rotorcraft Aerodynamics Textbook',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-v1',
      embeddingModelKey: 'model-embed-v1',
      extractorVersion: 'mineru-chunks-v7',
      totalChunkCount: 3,
      chunks: [
        {
          chunkId: 'ch1-0',
          chunkIndex: 0,
          pageIndex: 0,
          sectionId: 'sec-1',
          sectionPath: ['Chapter 1', 'Momentum Theory'],
          text: 'Chapter 1 introduces actuator disk momentum theory and induced velocity.',
        },
        {
          chunkId: 'ch1-1',
          chunkIndex: 1,
          pageIndex: 1,
          sectionId: 'sec-1',
          sectionPath: ['Chapter 1', 'Momentum Theory'],
          text: 'Equation (3.2.1) defines the thrust coefficient C_T in hover conditions.',
        },
        {
          chunkId: 'ch2-0',
          chunkIndex: 2,
          pageIndex: 2,
          sectionId: 'sec-2',
          sectionPath: ['Chapter 2', 'Blade Element'],
          text: 'Blade element theory integrates sectional lift and drag across the span.',
        },
      ],
    });

    assert.equal(lexicalResult.status, 'pending');
    assert.ok(typeof lexicalResult.lexicalReadyAt === 'number' && lexicalResult.lexicalReadyAt > 0);
    assert.equal(lexicalResult.totalChunkCount, 3);
    assert.equal(lexicalResult.indexedChunkCount, 0);
    assert.deepEqual(lexicalResult.reusedChunkIds, []);
    assert.deepEqual(lexicalResult.pendingChunkIds, ['ch1-0', 'ch1-1', 'ch2-0']);

    // Status APIs expose lexicalReadyAt while keeping status='pending' and indexedChunkCount=0.
    const status = store.getDocumentIndexStatus({
      documentKey: 'textbook-1',
      sourceType: 'mineru-markdown',
    });
    assert.equal(status.status, 'pending');
    assert.equal(status.lexicalReadyAt, lexicalResult.lexicalReadyAt);
    assert.equal(status.chunkCount, 3);
    assert.equal(status.indexedChunkCount, 0);
    assert.equal(status.embeddingDimension, 0);

    const allStatuses = store.listIndexStatuses();
    assert.equal(allStatuses.length, 1);
    assert.equal(allStatuses[0].lexicalReadyAt, lexicalResult.lexicalReadyAt);

    // listIndexedChunkIds must return [] because NO vectors have been attached yet.
    assert.deepEqual(
      store.listIndexedChunkIds({ documentKey: 'textbook-1', sourceType: 'mineru-markdown' }),
      [],
    );

    // Verify deterministic content_hash = sha256(embeddingText + '\0' + embeddingModelKey) stored in DB.
    const inspectDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = inspectDb
        .prepare("SELECT content_hash FROM rag_chunks WHERE document_key = 'textbook-1' AND chunk_id = 'ch1-0'")
        .get() as { content_hash: string };
      const expectedHash = crypto
        .createHash('sha256')
        .update('Chapter 1 introduces actuator disk momentum theory and induced velocity.\0model-embed-v1', 'utf8')
        .digest('hex');
      assert.equal(row.content_hash, expectedHash);
      assert.equal(computeChunkContentHash('Chapter 1 introduces actuator disk momentum theory and induced velocity.', 'model-embed-v1'), expectedHash);
    } finally {
      inspectDb.close();
    }

    // 1) Keyword retrieval works immediately via FTS.
    const keywordHits = store.retrieveKeywordChunks({
      documentKey: 'textbook-1',
      sourceType: 'mineru-markdown',
      queryText: 'actuator disk momentum',
      topK: 3,
      includeDiagnostics: true,
    });
    assert.equal(keywordHits.ftsStatus, 'searched');
    assert.ok(keywordHits.results.some((r: any) => r.chunkId === 'ch1-0'));

    // 2) Hybrid retrieveDocumentChunks works gracefully with a queryEmbedding even before rag_vec_4 exists!
    const hybridHits = store.retrieveDocumentChunks({
      documentKey: 'textbook-1',
      sourceType: 'mineru-markdown',
      embeddingModelKey: 'model-embed-v1',
      queryEmbedding: [1, 0, 0, 0],
      queryText: 'Equation (3.2.1)',
      topK: 3,
      includeDiagnostics: true,
    });
    assert.ok(hybridHits.results.some((r: any) => r.chunkId === 'ch1-1'));
    assert.ok(hybridHits.results.find((r: any) => r.chunkId === 'ch1-1')?.channels?.includes('exact'));

    // 3) Hybrid retrieveDocumentChunks also handles empty/missing queryEmbedding gracefully.
    const noVecHits = store.retrieveDocumentChunks({
      documentKey: 'textbook-1',
      sourceType: 'mineru-markdown',
      queryEmbedding: [],
      queryText: 'Blade element theory',
      topK: 3,
    });
    assert.ok(noVecHits.some((r: any) => r.chunkId === 'ch2-0'));

    // 4) getChunkContext works immediately on lexical-ready doc before any vectors exist.
    const context = store.getChunkContext({
      documentKey: 'textbook-1',
      sourceType: 'mineru-markdown',
      chunkId: 'ch1-1',
      before: 1,
      after: 1,
    });
    assert.equal(context.status, 'ready');
    assert.deepEqual(context.sectionPath, ['Chapter 1', 'Momentum Theory']);
    assert.deepEqual(context.slices.map((s: any) => s.chunkId), ['ch1-0', 'ch1-1']);

    // 5) readDocumentPages also works immediately.
    const pages = store.readDocumentPages({
      documentKey: 'textbook-1',
      pageStart: 1,
      pageEnd: 2,
    });
    assert.deepEqual(pages.slices.map((s: any) => s.chunkId), ['ch1-0', 'ch1-1']);
  } finally {
    store.close();
    cleanupTempDir(dataDir);
  }
});

test('(b) excludedDocumentKeys (rag_enabled = 0) strictly blocks lexical-ready docs and hides failed docs with NULL lexical_ready_at', async () => {
  const dataDir = makeTempDir('excluded-and-failed');
  const ragDatabasePath = path.join(dataDir, 'paperquay-rag.sqlite');
  const libraryDatabasePath = path.join(dataDir, 'paperquay-library.sqlite');
  const store = createRagStore({ ragDatabasePath });
  const libStore = createLibraryStore({ dataDir, libraryDatabasePath, libraryPath: path.join(dataDir, 'lib.json') });

  try {
    // Seed a lexical-ready document (status='pending', lexical_ready_at != null).
    store.indexDocumentLexical({
      documentKey: 'paper_paused',
      title: 'Paused Paper',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-paused',
      embeddingModelKey: 'model-1',
      totalChunkCount: 2,
      chunks: [
        { chunkId: 'p-0', chunkIndex: 0, pageIndex: 0, text: 'Secret paused vortex ring state Equation (4.5).' },
        { chunkId: 'p-1', chunkIndex: 1, pageIndex: 1, text: 'Second paused chunk about rotor wake.' },
      ],
    });

    // Seed a failed doc with lexical_ready_at IS NULL (never finished Phase 1).
    store.indexDocument({
      documentKey: 'paper_failed_nolex',
      title: 'Failed Pre-Lexical',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-fail-nolex',
      embeddingModelKey: 'model-1',
      totalChunkCount: 4,
      chunks: [
        { chunkId: 'f-0', chunkIndex: 0, pageIndex: 0, text: 'Incomplete failed vortex ring Equation (4.5).', embedding: [1, 0, 0, 0] },
      ],
    });
    store.reportFailure({
      documentKey: 'paper_failed_nolex',
      title: 'Failed Pre-Lexical',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-fail-nolex',
      embeddingModelKey: 'model-1',
      totalChunkCount: 4,
      errorMessage: 'HTTP 500 during legacy partial batch',
    });

    // Negative check 1: excludedDocumentKeys strictly blocks lexical-ready doc across ALL channels.
    assert.deepEqual(
      store.retrieveKeywordChunks({
        documentKey: 'paper_paused',
        queryText: 'vortex ring state',
        excludedDocumentKeys: ['paper_paused'],
        topK: 5,
      }),
      [],
    );
    assert.deepEqual(
      store.retrieveDocumentChunks({
        queryEmbedding: [1, 0, 0, 0],
        queryText: 'Equation (4.5)',
        excludedDocumentKeys: ['native-library:paper_paused'],
        topK: 5,
      }),
      [],
    );
    assert.equal(
      store.getChunkContext({
        documentKey: 'paper_paused',
        sourceType: 'mineru-markdown',
        chunkId: 'p-0',
        excludedDocumentKeys: ['paper_paused'],
      }).status,
      'not-ready',
    );
    assert.deepEqual(
      store.readDocumentPages({
        documentKey: 'paper_paused',
        pageStart: 1,
        pageEnd: 2,
        excludedDocumentKeys: ['paper_paused'],
      }).slices,
      [],
    );

    // Negative check 2: failed doc with lexical_ready_at IS NULL stays hidden from FTS/exact & getChunkContext.
    const failedStatus = store.getDocumentIndexStatus({
      documentKey: 'paper_failed_nolex',
      sourceType: 'mineru-markdown',
    });
    assert.equal(failedStatus.status, 'failed');
    assert.equal(failedStatus.lexicalReadyAt, null);
    assert.deepEqual(
      store.retrieveKeywordChunks({
        documentKey: 'paper_failed_nolex',
        queryText: 'Incomplete failed vortex',
        topK: 5,
      }),
      [],
    );
    assert.equal(
      store.getChunkContext({
        documentKey: 'paper_failed_nolex',
        sourceType: 'mineru-markdown',
        chunkId: 'f-0',
      }).status,
      'not-ready',
    );

    // Negative check 3: ragMembership write guards block excluded papers for both new IPC commands.
    assert.ok(RAG_INDEX_WRITE_COMMANDS.includes('rag_index_document_lexical'));
    assert.ok(RAG_INDEX_WRITE_COMMANDS.includes('rag_attach_chunk_vectors'));

    const lib = libStore.load();
    lib.papers.push({
      id: 'paper_locked',
      title: 'Locked Paper',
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
    libStore.save(lib);
    libStore.setPapersRagEnabled(['paper_locked'], false);

    const lock = createPaperRagLock();
    const lexicalReq = {
      documentKey: 'paper_locked',
      title: 'Locked Paper',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-locked',
      embeddingModelKey: 'model-1',
      totalChunkCount: 1,
      chunks: [{ chunkId: 'l-0', chunkIndex: 0, text: 'blocked text' }],
    };
    const attachReq = {
      documentKey: 'paper_locked',
      sourceType: 'mineru-markdown',
      chunks: [{ chunkId: 'l-0', embedding: [1, 0, 0, 0] }],
    };

    await assert.rejects(
      () => ragIndexDocumentLexical({ store: libStore, ragStore: store, withPaperRagLock: lock.withPaperRagLock }, { request: lexicalReq }),
      /rag_index_excluded/,
    );
    await assert.rejects(
      () => ragAttachChunkVectors({ store: libStore, ragStore: store, withPaperRagLock: lock.withPaperRagLock }, { request: attachReq }),
      /rag_index_excluded/,
    );

    const commands: Record<string, (args: any) => Promise<unknown>> = {
      async rag_index_document_lexical({ request }) {
        return store.indexDocumentLexical(request);
      },
      async rag_attach_chunk_vectors({ request }) {
        return store.attachChunkVectors(request);
      },
    };
    guardRagIndexCommands(commands, { store: libStore, withPaperRagLock: lock.withPaperRagLock });
    await assert.rejects(() => commands.rag_index_document_lexical({ request: lexicalReq }), /rag_index_excluded/);
    await assert.rejects(() => commands.rag_attach_chunk_vectors({ request: attachReq }), /rag_index_excluded/);
    assert.equal(store.getDocumentIndexStatus({ documentKey: 'paper_locked', sourceType: 'mineru-markdown' }), null);
  } finally {
    store.close();
    libStore.close();
    cleanupTempDir(dataDir);
  }
});

test('(c) Phase 2 attachChunkVectors incrementally attaches float32 vectors, preserves lexical_ready_at & content_hash, and converges to ready', () => {
  const dataDir = makeTempDir('phase2-attach');
  const dbPath = path.join(dataDir, 'paperquay-rag.sqlite');
  const store = createRagStore({ ragDatabasePath: dbPath });

  try {
    const lex = store.indexDocumentLexical({
      documentKey: 'thesis-1',
      title: 'PhD Thesis',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-thesis',
      embeddingModelKey: 'embed-v1',
      extractorVersion: 'mineru-chunks-v7',
      totalChunkCount: 3,
      chunks: [
        { chunkId: 't-0', chunkIndex: 0, pageIndex: 0, text: 'Alpha chapter on boundary layers.' },
        { chunkId: 't-1', chunkIndex: 1, pageIndex: 1, text: 'Beta chapter on aeroacoustics.' },
        { chunkId: 't-2', chunkIndex: 2, pageIndex: 2, text: 'Gamma chapter on experimental validation.' },
      ],
    });
    assert.equal(lex.status, 'pending');

    // Batch 1: attach 2 of 3 vectors (deferDocumentVectorRebuild=true).
    const batch1 = store.attachChunkVectors({
      documentKey: 'thesis-1',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-thesis',
      embeddingModelKey: 'embed-v1',
      deferDocumentVectorRebuild: true,
      chunks: [
        { chunkId: 't-0', embedding: [1, 0, 0, 0] },
        { chunkId: 't-1', embedding: [0, 1, 0, 0] },
      ],
    });
    assert.equal(batch1.status, 'pending');
    assert.equal(batch1.indexedChunkCount, 2);
    assert.equal(batch1.chunkCount, 3);
    assert.equal(batch1.embeddingDimension, 4);
    assert.equal(batch1.lexicalReadyAt, lex.lexicalReadyAt);
    assert.deepEqual(batch1.attachedChunkIds, ['t-0', 't-1']);
    assert.deepEqual(batch1.missingChunkIds, []);
    assert.deepEqual(
      store.listIndexedChunkIds({ documentKey: 'thesis-1', sourceType: 'mineru-markdown' }).sort(),
      ['t-0', 't-1'],
    );

    // Simulate a Phase 2 failure mid-way: lexical search stays alive AND partial vectors are preserved.
    store.reportFailure({
      documentKey: 'thesis-1',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-thesis',
      embeddingModelKey: 'embed-v1',
      totalChunkCount: 3,
      errorMessage: 'HTTP 429 transient',
      retryAfterMs: 2000,
    });
    const failedMid = store.getDocumentIndexStatus({ documentKey: 'thesis-1', sourceType: 'mineru-markdown' });
    assert.equal(failedMid.status, 'failed');
    assert.equal(failedMid.lexicalReadyAt, lex.lexicalReadyAt);
    assert.equal(failedMid.indexedChunkCount, 2);
    assert.equal(failedMid.chunkCount, 3);
    assert.ok(
      store.retrieveKeywordChunks({
        documentKey: 'thesis-1',
        queryText: 'aeroacoustics',
        topK: 2,
      }).some((r: any) => r.chunkId === 't-1'),
      'lexical-ready doc remains searchable via FTS even after Phase 2 error',
    );

    // Batch 2: attach remaining vector with deferDocumentVectorRebuild=true, then finalizeDocumentIndex.
    const batch2 = store.attachChunkVectors({
      documentKey: 'thesis-1',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-thesis',
      embeddingModelKey: 'embed-v1',
      deferDocumentVectorRebuild: true,
      chunks: [{ chunkId: 't-2', embedding: [0, 0, 1, 0] }],
    });
    assert.equal(batch2.status, 'ready');
    assert.equal(batch2.indexedChunkCount, 3);
    assert.equal(batch2.lexicalReadyAt, lex.lexicalReadyAt);

    const finalized = store.finalizeDocumentIndex({
      documentKey: 'thesis-1',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-thesis',
      embeddingModelKey: 'embed-v1',
      totalChunkCount: 3,
      expectedChunkIds: ['t-0', 't-1', 't-2'],
    });
    assert.equal(finalized.status, 'ready');
    assert.equal(finalized.indexedChunkCount, 3);
    assert.equal(finalized.lexicalReadyAt, lex.lexicalReadyAt);

    // Verify default float32 vec0 table, content_hash preservation, and full vector retrieval.
    const inspectDb = openVecDb(dbPath, true);
    try {
      const vecSql = String(inspectDb.prepare("SELECT sql FROM sqlite_master WHERE name = 'rag_vec_4'").get()?.sql ?? '');
      assert.match(vecSql, /float\[4\]/i);
      const hashes = inspectDb
        .prepare("SELECT chunk_id, content_hash FROM rag_chunks WHERE document_key = 'thesis-1' ORDER BY chunk_index")
        .all() as Array<{ chunk_id: string; content_hash: string }>;
      assert.equal(hashes.length, 3);
      for (const row of hashes) {
        assert.match(row.content_hash, /^[0-9a-f]{64}$/);
      }
      const docVec = inspectDb
        .prepare("SELECT chunk_count FROM rag_document_vectors WHERE document_key = 'thesis-1' AND dimension = 4")
        .get() as { chunk_count: number };
      assert.equal(docVec.chunk_count, 3);
    } finally {
      inspectDb.close();
    }

    const vecHit = store.retrieveDocumentChunks({
      documentKey: 'thesis-1',
      sourceType: 'mineru-markdown',
      embeddingModelKey: 'embed-v1',
      queryEmbedding: [0, 0, 1, 0],
      queryText: 'unrelated',
      topK: 1,
    });
    assert.equal(vecHit[0]?.chunkId, 't-2');
    assert.ok(vecHit[0]?.channels?.includes('vector'));
  } finally {
    store.close();
    cleanupTempDir(dataDir);
  }
});

test('(d) content_hash reuse skips already-embedded unchanged chunks on re-index and avoids cross-model reuse', () => {
  const dataDir = makeTempDir('content-hash-reuse');
  const dbPath = path.join(dataDir, 'paperquay-rag.sqlite');
  const store = createRagStore({ ragDatabasePath: dbPath });

  try {
    // Initial full index (via Phase 1 + Phase 2).
    store.indexDocumentLexical({
      documentKey: 'book-edit',
      title: 'Editable Book',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-v1',
      embeddingModelKey: 'embed-model-A',
      totalChunkCount: 3,
      chunks: [
        { chunkId: 'old-0', chunkIndex: 0, pageIndex: 0, text: 'Unchanged chapter one content.' },
        { chunkId: 'old-1', chunkIndex: 1, pageIndex: 1, text: 'Paragraph before parse edit.' },
        { chunkId: 'old-2', chunkIndex: 2, pageIndex: 2, text: 'Unchanged chapter three content.' },
      ],
    });
    store.attachChunkVectors({
      documentKey: 'book-edit',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-v1',
      embeddingModelKey: 'embed-model-A',
      chunks: [
        { chunkId: 'old-0', embedding: [1, 0, 0, 0] },
        { chunkId: 'old-1', embedding: [0, 1, 0, 0] },
        { chunkId: 'old-2', embedding: [0, 0, 1, 0] },
      ],
    });

    // Re-index after parse-edit: chunk IDs shifted, chunk 1 changed, chunks 0 and 2 unchanged.
    const partialReuse = store.indexDocumentLexical({
      documentKey: 'book-edit',
      title: 'Editable Book',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-v2',
      embeddingModelKey: 'embed-model-A',
      totalChunkCount: 3,
      chunks: [
        { chunkId: 'new-0', chunkIndex: 0, pageIndex: 0, text: 'Unchanged chapter one content.' },
        { chunkId: 'new-1', chunkIndex: 1, pageIndex: 1, text: 'Paragraph AFTER parse edit.' },
        { chunkId: 'new-2', chunkIndex: 2, pageIndex: 2, text: 'Unchanged chapter three content.' },
      ],
    });

    assert.equal(partialReuse.status, 'pending');
    assert.equal(partialReuse.indexedChunkCount, 2);
    assert.deepEqual(partialReuse.reusedChunkIds, ['new-0', 'new-2']);
    assert.deepEqual(partialReuse.pendingChunkIds, ['new-1']);

    // Attach ONLY the single changed chunk -> converges to ready!
    const attached = store.attachChunkVectors({
      documentKey: 'book-edit',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-v2',
      embeddingModelKey: 'embed-model-A',
      chunks: [{ chunkId: 'new-1', embedding: [0, 0, 0, 1] }],
    });
    assert.equal(attached.status, 'ready');
    assert.equal(attached.indexedChunkCount, 3);

    // Verify reused vector for new-2 still matches [0, 0, 1, 0].
    const hitReused = store.retrieveDocumentChunks({
      documentKey: 'book-edit',
      sourceType: 'mineru-markdown',
      embeddingModelKey: 'embed-model-A',
      queryEmbedding: [0, 0, 1, 0],
      topK: 1,
    });
    assert.equal(hitReused[0]?.chunkId, 'new-2');

    // Re-index where ALL chunks match existing content_hash -> immediately status='ready', 0 pending!
    const fullReuse = store.indexDocumentLexical({
      documentKey: 'book-edit',
      title: 'Editable Book',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-v3-metadata-only',
      embeddingModelKey: 'embed-model-A',
      totalChunkCount: 3,
      chunks: [
        { chunkId: 'v3-0', chunkIndex: 0, pageIndex: 0, text: 'Unchanged chapter one content.' },
        { chunkId: 'v3-1', chunkIndex: 1, pageIndex: 1, text: 'Paragraph AFTER parse edit.' },
        { chunkId: 'v3-2', chunkIndex: 2, pageIndex: 2, text: 'Unchanged chapter three content.' },
      ],
    });
    assert.equal(fullReuse.status, 'ready');
    assert.equal(fullReuse.indexedChunkCount, 3);
    assert.deepEqual(fullReuse.reusedChunkIds, ['v3-0', 'v3-1', 'v3-2']);
    assert.deepEqual(fullReuse.pendingChunkIds, []);

    // Switching embeddingModelKey MUST NOT reuse vectors from embed-model-A.
    const modelSwitch = store.indexDocumentLexical({
      documentKey: 'book-edit',
      title: 'Editable Book',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-v3-metadata-only',
      embeddingModelKey: 'embed-model-B',
      totalChunkCount: 3,
      chunks: [
        { chunkId: 'v3-0', chunkIndex: 0, pageIndex: 0, text: 'Unchanged chapter one content.' },
        { chunkId: 'v3-1', chunkIndex: 1, pageIndex: 1, text: 'Paragraph AFTER parse edit.' },
        { chunkId: 'v3-2', chunkIndex: 2, pageIndex: 2, text: 'Unchanged chapter three content.' },
      ],
    });
    assert.equal(modelSwitch.status, 'pending');
    assert.equal(modelSwitch.indexedChunkCount, 0);
    assert.deepEqual(modelSwitch.reusedChunkIds, []);
    assert.deepEqual(modelSwitch.pendingChunkIds, ['v3-0', 'v3-1', 'v3-2']);
  } finally {
    store.close();
    cleanupTempDir(dataDir);
  }
});

test('(e) batched commitStagedRebuild on 550 chunks commits cleanly with zero data loss and preserves old index on pre-flight failure', () => {
  assert.equal(STAGED_COMMIT_BATCH_SIZE, 200);

  const dataDir = makeTempDir('batched-staged-commit');
  const dbPath = path.join(dataDir, 'paperquay-rag.sqlite');
  const store = createRagStore({ ragDatabasePath: dbPath });

  try {
    // Seed an existing 250-chunk ready index so batched delete also spans multiple batches.
    const oldCount = 250;
    store.indexDocument({
      documentKey: 'long-book',
      title: 'Long Textbook v1',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-old',
      embeddingModelKey: 'embed-v1',
      extractorVersion: 'mineru-chunks-v6',
      totalChunkCount: oldCount,
      chunks: Array.from({ length: oldCount }, (_, i) => ({
        chunkId: `old-${i}`,
        chunkIndex: i,
        pageIndex: Math.floor(i / 5),
        text: `Legacy edition paragraph ${i}`,
        embedding: [1, 0, 0, 0],
      })),
    });

    // Stage 550 new chunks (3 batches at STAGED_COMMIT_BATCH_SIZE=200).
    const newCount = 550;
    const expectedIds: string[] = [];
    store.prepareStagedRebuild({
      documentKey: 'long-book',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-new-550',
      embeddingModelKey: 'embed-v1',
      extractorVersion: 'mineru-chunks-v7',
      totalChunkCount: newCount,
    });

    for (let offset = 0; offset < newCount; offset += 100) {
      const batch = [];
      for (let i = offset; i < Math.min(newCount, offset + 100); i += 1) {
        const chunkId = `new-${String(i).padStart(4, '0')}`;
        expectedIds.push(chunkId);
        // Make chunk #549 uniquely aligned with [0, 0, 0, 1] and chunk #0 with [0, 1, 0, 0].
        const embedding = i === 0
          ? [0, 1, 0, 0]
          : i === newCount - 1
            ? [0, 0, 0, 1]
            : [0.6, 0.2, 0.2, 0.1];
        batch.push({
          chunkId,
          chunkIndex: i,
          pageIndex: Math.floor(i / 5),
          sectionId: `sec-${Math.floor(i / 50)}`,
          sectionPath: [`Chapter ${Math.floor(i / 50) + 1}`],
          text: `Second edition content marker_${i} covering boundary layer physics.`,
          embedding,
        });
      }
      store.stageEmbeddedChunks({
        documentKey: 'long-book',
        sourceType: 'mineru-markdown',
        chunks: batch,
      });
    }

    // Pre-flight mismatch must throw WITHOUT touching the old 250-chunk ready index.
    assert.throws(() =>
      store.commitStagedRebuild({
        documentKey: 'long-book',
        title: 'Long Textbook v2',
        sourceType: 'mineru-markdown',
        sourceSignature: 'sig-new-550',
        embeddingModelKey: 'embed-v1',
        extractorVersion: 'mineru-chunks-v7',
        totalChunkCount: newCount,
        expectedChunkIds: expectedIds.slice(0, newCount - 1),
      }),
    );
    const intactOld = store.getDocumentIndexStatus({
      documentKey: 'long-book',
      sourceType: 'mineru-markdown',
    });
    assert.equal(intactOld.status, 'ready');
    assert.equal(intactOld.sourceSignature, 'sig-old');
    assert.equal(intactOld.indexedChunkCount, oldCount);

    // Valid batched commit of all 550 chunks.
    const committed = store.commitStagedRebuild({
      documentKey: 'long-book',
      title: 'Long Textbook v2',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-new-550',
      embeddingModelKey: 'embed-v1',
      extractorVersion: 'mineru-chunks-v7',
      totalChunkCount: newCount,
      expectedChunkIds: expectedIds,
    });

    assert.equal(committed.status, 'ready');
    assert.equal(committed.sourceSignature, 'sig-new-550');
    assert.equal(committed.extractorVersion, 'mineru-chunks-v7');
    assert.equal(committed.chunkCount, newCount);
    assert.equal(committed.indexedChunkCount, newCount);
    assert.ok(typeof committed.lexicalReadyAt === 'number' && committed.lexicalReadyAt > 0);

    // Verify DB state: exact 550 chunks, 550 FTS rows, 550 vec0 rows, 550 non-null content_hashes, 0 staging rows.
    const inspectDb = openVecDb(dbPath, true);
    try {
      const chunkCount = Number(inspectDb.prepare("SELECT COUNT(*) AS n FROM rag_chunks WHERE document_key = 'long-book'").get().n);
      const hashCount = Number(inspectDb.prepare("SELECT COUNT(*) AS n FROM rag_chunks WHERE document_key = 'long-book' AND content_hash IS NOT NULL").get().n);
      const vecCount = Number(inspectDb.prepare("SELECT COUNT(*) AS n FROM rag_vec_4 WHERE document_key = 'long-book'").get().n);
      const ftsCount = Number(inspectDb.prepare('SELECT COUNT(*) AS n FROM rag_chunks_fts').get().n);
      const stagingCount = Number(inspectDb.prepare('SELECT COUNT(*) AS n FROM rag_index_staging').get().n);
      const stagingMetaCount = Number(inspectDb.prepare('SELECT COUNT(*) AS n FROM rag_index_staging_meta').get().n);
      assert.equal(chunkCount, newCount);
      assert.equal(hashCount, newCount);
      assert.equal(vecCount, newCount);
      assert.equal(ftsCount, newCount);
      assert.equal(stagingCount, 0);
      assert.equal(stagingMetaCount, 0);
    } finally {
      inspectDb.close();
    }

    // Spot-check retrieval on first, middle, and last chunks.
    const firstHit = store.retrieveDocumentChunks({
      documentKey: 'long-book',
      sourceType: 'mineru-markdown',
      embeddingModelKey: 'embed-v1',
      sourceSignature: 'sig-new-550',
      queryEmbedding: [0, 1, 0, 0],
      queryText: 'marker_0',
      topK: 2,
    });
    assert.equal(firstHit[0]?.chunkId, 'new-0000');

    const lastHit = store.retrieveDocumentChunks({
      documentKey: 'long-book',
      sourceType: 'mineru-markdown',
      embeddingModelKey: 'embed-v1',
      sourceSignature: 'sig-new-550',
      queryEmbedding: [0, 0, 0, 1],
      queryText: 'marker_549',
      topK: 2,
    });
    assert.equal(lastHit[0]?.chunkId, 'new-0549');

    const middleFts = store.retrieveKeywordChunks({
      documentKey: 'long-book',
      queryText: 'marker_275',
      topK: 2,
    });
    assert.equal(middleFts[0]?.chunkId, 'new-0275');
  } finally {
    store.close();
    cleanupTempDir(dataDir);
  }
});

test('(f) ragWorkerHost round-trip works for indexDocumentLexical and attachChunkVectors across real worker threads', async () => {
  assert.ok(RAG_WORKER_METHODS.includes('indexDocumentLexical'));
  assert.ok(RAG_WORKER_METHODS.includes('attachChunkVectors'));

  const dataDir = makeTempDir('worker-roundtrip');
  const ragDatabasePath = path.join(dataDir, 'paperquay-rag.sqlite');
  const workerStore = createRagWorkerStore({ dataDir, ragDatabasePath });

  try {
    const lexical = await workerStore.indexDocumentLexical({
      documentKey: 'worker-doc',
      title: 'Worker Roundtrip Doc',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-worker-1',
      embeddingModelKey: 'embed-worker',
      totalChunkCount: 2,
      chunks: [
        { chunkId: 'w-0', chunkIndex: 0, pageIndex: 0, text: 'Worker thread lexical chunk zero acoustics.' },
        { chunkId: 'w-1', chunkIndex: 1, pageIndex: 1, text: 'Worker thread lexical chunk one aerodynamics.' },
      ],
    });
    assert.equal(lexical.status, 'pending');
    assert.ok(lexical.lexicalReadyAt > 0);
    assert.deepEqual(lexical.pendingChunkIds, ['w-0', 'w-1']);

    // Searchable immediately across the worker host read lane before Phase 2 vectors exist.
    const keywordHits = await workerStore.retrieveKeywordChunks({
      documentKey: 'worker-doc',
      queryText: 'acoustics',
      topK: 2,
    });
    assert.equal(keywordHits.length, 1);
    assert.equal(keywordHits[0].chunkId, 'w-0');

    const ctx = await workerStore.getChunkContext({
      documentKey: 'worker-doc',
      sourceType: 'mineru-markdown',
      chunkId: 'w-0',
      before: 0,
      after: 1,
    });
    assert.equal(ctx.status, 'ready');
    assert.deepEqual(ctx.slices.map((s: any) => s.chunkId), ['w-0', 'w-1']);

    // Phase 2 attachChunkVectors through worker host -> status='ready'.
    const attached = await workerStore.attachChunkVectors({
      documentKey: 'worker-doc',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-worker-1',
      embeddingModelKey: 'embed-worker',
      chunks: [
        { chunkId: 'w-0', embedding: [1, 0, 0, 0] },
        { chunkId: 'w-1', embedding: [0, 1, 0, 0] },
      ],
    });
    assert.equal(attached.status, 'ready');
    assert.equal(attached.indexedChunkCount, 2);
    assert.equal(attached.lexicalReadyAt, lexical.lexicalReadyAt);

    const vecHits = await workerStore.retrieveDocumentChunks({
      documentKey: 'worker-doc',
      sourceType: 'mineru-markdown',
      embeddingModelKey: 'embed-worker',
      queryEmbedding: [0, 1, 0, 0],
      queryText: 'aerodynamics',
      topK: 2,
    });
    assert.equal(vecHits[0]?.chunkId, 'w-1');
  } finally {
    await workerStore.close({ timeoutMs: 2000 });
    cleanupTempDir(dataDir);
  }
});

test('(g) Module 5: Phase 2 finalizeDocumentIndex preserves Phase 1 high-precision structure/summaries, ignores empty outline arrays, and rebuilds on chunk delete or same-count replacement', () => {
  const dataDir = makeTempDir('module5-finalize');
  const dbPath = path.join(dataDir, 'paperquay-rag.sqlite');
  const store = createRagStore({ ragDatabasePath: dbPath });

  try {
    // 1) Phase 1 builds high-precision pdf_outline tree; save a node summary on Chapter 1.
    store.indexDocumentLexical({
      documentKey: 'm5-pdf-outline',
      title: 'Rotorcraft Monograph',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-m5-1',
      embeddingModelKey: 'embed-v1',
      totalChunkCount: 3,
      pageCount: 20,
      pdfOutline: [
        { title: 'Chapter 1: Exact PDF Bookmark Alpha', pageNumber: 1, items: [] },
        { title: 'Chapter 2: Exact PDF Bookmark Beta', pageNumber: 11, items: [] },
      ],
      chunks: [
        { chunkId: 'm-0', chunkIndex: 0, pageIndex: 1, text: 'Alpha opening body text without headings.' },
        { chunkId: 'm-1', chunkIndex: 1, pageIndex: 5, text: 'Alpha second page body text.' },
        { chunkId: 'm-2', chunkIndex: 2, pageIndex: 14, text: 'Beta late chapter body text.' },
      ],
    });

    const initialTree = store.getDocumentOutlineTree({ documentKey: 'm5-pdf-outline' });
    assert.equal(initialTree.structureSource, 'pdf_outline');
    assert.deepEqual(
      initialTree.nodes.map((n: any) => n.title),
      ['Chapter 1: Exact PDF Bookmark Alpha', 'Chapter 2: Exact PDF Bookmark Beta'],
    );
    const ch1NodeId = initialTree.nodes[0].nodeId;

    store.saveNodeSummary({
      documentKey: 'm5-pdf-outline',
      sourceType: 'mineru-markdown',
      nodeId: ch1NodeId,
      summaryText: 'Preserved Phase 1 Chapter 1 summary.',
      summaryStatus: 'ready',
      summaryModelKey: 'summary-v1',
    });

    // Phase 2 attach vectors + finalizeDocumentIndex with structurePolicy='reuse-if-current' and EMPTY pdfOutline/mineruHeadings.
    store.attachChunkVectors({
      documentKey: 'm5-pdf-outline',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-m5-1',
      embeddingModelKey: 'embed-v1',
      deferDocumentVectorRebuild: true,
      chunks: [
        { chunkId: 'm-0', embedding: [1, 0, 0, 0] },
        { chunkId: 'm-1', embedding: [0, 1, 0, 0] },
        { chunkId: 'm-2', embedding: [0, 0, 1, 0] },
      ],
    });

    const finalizedReuse = store.finalizeDocumentIndex({
      documentKey: 'm5-pdf-outline',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-m5-1',
      embeddingModelKey: 'embed-v1',
      totalChunkCount: 3,
      expectedChunkIds: ['m-0', 'm-1', 'm-2'],
      pdfOutline: [],
      mineruHeadings: [],
      structurePolicy: 'reuse-if-current',
    });
    assert.equal(finalizedReuse.status, 'ready');

    const treeAfterReuse = store.getDocumentOutlineTree({ documentKey: 'm5-pdf-outline' });
    assert.equal(treeAfterReuse.structureSource, 'pdf_outline', 'reuse-if-current must NOT downgrade Phase 1 pdf_outline');
    assert.deepEqual(
      treeAfterReuse.nodes.map((n: any) => n.title),
      ['Chapter 1: Exact PDF Bookmark Alpha', 'Chapter 2: Exact PDF Bookmark Beta'],
    );
    assert.equal(treeAfterReuse.nodes[0].summaryText, 'Preserved Phase 1 Chapter 1 summary.');
    assert.equal(treeAfterReuse.nodes[0].summaryStatus, 'ready');

    // Empty arrays without reuse-if-current also must NOT trigger a downgrade rebuild.
    store.finalizeDocumentIndex({
      documentKey: 'm5-pdf-outline',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-m5-1',
      embeddingModelKey: 'embed-v1',
      totalChunkCount: 3,
      expectedChunkIds: ['m-0', 'm-1', 'm-2'],
      pdfOutline: [],
      mineruHeadings: [],
    });
    const treeAfterEmptyArrays = store.getDocumentOutlineTree({ documentKey: 'm5-pdf-outline' });
    assert.equal(treeAfterEmptyArrays.structureSource, 'pdf_outline');
    assert.equal(treeAfterEmptyArrays.nodes[0].summaryText, 'Preserved Phase 1 Chapter 1 summary.');

    // 2) Phase 1 mineru_headings preservation under Phase 2 reuse-if-current.
    store.indexDocumentLexical({
      documentKey: 'm5-mineru-headings',
      title: 'MinerU Headed Paper',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-m5-mh',
      embeddingModelKey: 'embed-v1',
      totalChunkCount: 2,
      pageCount: 10,
      mineruHeadings: [
        { title: '1. Acoustic Governing Equations', level: 1, pageIndex: 0 },
        { title: '2. Wind Tunnel Validation', level: 1, pageIndex: 5 },
      ],
      chunks: [
        { chunkId: 'mh-0', chunkIndex: 0, pageIndex: 1, text: 'Governing equation derivation.' },
        { chunkId: 'mh-1', chunkIndex: 1, pageIndex: 6, text: 'Wind tunnel test setup.' },
      ],
    });
    const mhInitial = store.getDocumentOutlineTree({ documentKey: 'm5-mineru-headings' });
    assert.equal(mhInitial.structureSource, 'mineru_headings');
    store.saveNodeSummary({
      documentKey: 'm5-mineru-headings',
      sourceType: 'mineru-markdown',
      nodeId: mhInitial.nodes[0].nodeId,
      summaryText: 'Saved MinerU heading summary.',
      summaryStatus: 'ready',
      summaryModelKey: 'summary-v1',
    });
    store.attachChunkVectors({
      documentKey: 'm5-mineru-headings',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-m5-mh',
      embeddingModelKey: 'embed-v1',
      deferDocumentVectorRebuild: true,
      chunks: [
        { chunkId: 'mh-0', embedding: [1, 0, 0, 0] },
        { chunkId: 'mh-1', embedding: [0, 1, 0, 0] },
      ],
    });
    store.finalizeDocumentIndex({
      documentKey: 'm5-mineru-headings',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-m5-mh',
      embeddingModelKey: 'embed-v1',
      totalChunkCount: 2,
      expectedChunkIds: ['mh-0', 'mh-1'],
      mineruHeadings: [],
      structurePolicy: 'reuse-if-current',
    });
    const mhAfter = store.getDocumentOutlineTree({ documentKey: 'm5-mineru-headings' });
    assert.equal(mhAfter.structureSource, 'mineru_headings');
    assert.equal(mhAfter.nodes[0].summaryText, 'Saved MinerU heading summary.');

    // 3) Deleting a chunk via expectedChunkIds DOES trigger clean structure rebuild (even with reuse-if-current).
    const afterDelete = store.finalizeDocumentIndex({
      documentKey: 'm5-pdf-outline',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-m5-1',
      embeddingModelKey: 'embed-v1',
      totalChunkCount: 2,
      expectedChunkIds: ['m-0', 'm-1'],
      pdfOutline: [
        { title: 'Chapter 1: Exact PDF Bookmark Alpha', pageNumber: 1, items: [] },
        { title: 'Chapter 2: Exact PDF Bookmark Beta', pageNumber: 11, items: [] },
      ],
      pageCount: 20,
      structurePolicy: 'reuse-if-current',
    });
    assert.equal(afterDelete.chunkCount, 2);
    const dbAfterDelete = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const docRow = dbAfterDelete
        .prepare("SELECT total_chunk_count FROM rag_documents WHERE document_key = 'm5-pdf-outline' AND source_type = 'mineru-markdown'")
        .get() as { total_chunk_count: number };
      const unmappedAfterDelete = Number(
        dbAfterDelete
          .prepare("SELECT COUNT(*) AS n FROM rag_chunks WHERE document_key = 'm5-pdf-outline' AND (node_id IS NULL OR trim(node_id) = '')")
          .get().n,
      );
      assert.equal(docRow.total_chunk_count, 2, 'chunk deletion via expectedChunkIds must rebuild rag_documents count');
      assert.equal(unmappedAfterDelete, 0, 'all surviving chunks must remain mapped after rebuild');
    } finally {
      dbAfterDelete.close();
    }

    // 4) Module 5 invariant: same-count chunk replacement invalidates rag_chunks.node_id = NULL,
    //    forcing finalizeDocumentIndex (even with reuse-if-current) to rebuild structure cleanly.
    store.indexDocumentLexical({
      documentKey: 'm5-same-count',
      title: 'Same Count Invariant Doc',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-sc-1',
      embeddingModelKey: 'embed-v1',
      totalChunkCount: 3,
      pageCount: 12,
      chunks: [
        { chunkId: 'sc-0', chunkIndex: 0, pageIndex: 0, sectionPath: ['1. Original Intro'], text: 'Intro chunk zero.' },
        { chunkId: 'sc-1', chunkIndex: 1, pageIndex: 4, sectionPath: ['1. Original Intro'], text: 'Middle chunk before replacement.' },
        { chunkId: 'sc-2', chunkIndex: 2, pageIndex: 8, sectionPath: ['1. Original Intro'], text: 'Closing chunk two.' },
      ],
    });

    // Replace chunk sc-1 in-place via incremental indexDocument (same count = 3, deferDocumentVectorRebuild = true, status stays pending).
    store.indexDocument({
      documentKey: 'm5-same-count',
      title: 'Same Count Invariant Doc',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-sc-1',
      embeddingModelKey: 'embed-v1',
      totalChunkCount: 3,
      deferDocumentVectorRebuild: true,
      chunks: [
        {
          chunkId: 'sc-1',
          chunkIndex: 1,
          pageIndex: 4,
          sectionPath: ['2. Replaced Section'],
          text: 'Replaced middle chunk text.',
          embedding: [0, 1, 0, 0],
        },
      ],
    });

    // Verify invariant immediately: chunk count is still 3, yet overwritten chunk sc-1 has node_id = NULL!
    const dbMid = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const count = Number(
        dbMid.prepare("SELECT COUNT(*) AS n FROM rag_chunks WHERE document_key = 'm5-same-count'").get().n,
      );
      const replacedRow = dbMid
        .prepare("SELECT node_id FROM rag_chunks WHERE document_key = 'm5-same-count' AND chunk_id = 'sc-1'")
        .get() as { node_id: string | null };
      assert.equal(count, 3);
      assert.equal(replacedRow.node_id, null, 'same-count chunk overwrite must invalidate rag_chunks.node_id to NULL');
    } finally {
      dbMid.close();
    }

    // Attach remaining 2 vectors, then finalize with reuse-if-current -> must rebuild due to hasUnmappedChunks!
    store.attachChunkVectors({
      documentKey: 'm5-same-count',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-sc-1',
      embeddingModelKey: 'embed-v1',
      deferDocumentVectorRebuild: true,
      chunks: [
        { chunkId: 'sc-0', embedding: [1, 0, 0, 0] },
        { chunkId: 'sc-2', embedding: [0, 0, 1, 0] },
      ],
    });
    const scFinal = store.finalizeDocumentIndex({
      documentKey: 'm5-same-count',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-sc-1',
      embeddingModelKey: 'embed-v1',
      totalChunkCount: 3,
      expectedChunkIds: ['sc-0', 'sc-1', 'sc-2'],
      structurePolicy: 'reuse-if-current',
    });
    assert.equal(scFinal.status, 'ready');

    const rebuiltTree = store.getDocumentOutlineTree({ documentKey: 'm5-same-count' });
    assert.ok(
      rebuiltTree.nodes.some((n: any) => n.title.includes('Replaced Section')),
      'finalizeDocumentIndex must rebuild structure when any chunk has node_id = NULL',
    );
    const dbPost = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const unmapped = Number(
        dbPost
          .prepare("SELECT COUNT(*) AS n FROM rag_chunks WHERE document_key = 'm5-same-count' AND (node_id IS NULL OR trim(node_id) = '')")
          .get().n,
      );
      assert.equal(unmapped, 0, 'all chunks must be cleanly mapped to rebuilt nodes after finalize');
    } finally {
      dbPost.close();
    }
  } finally {
    store.close();
    cleanupTempDir(dataDir);
  }
});
