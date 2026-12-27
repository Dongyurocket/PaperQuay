import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);

const { searchVectorChunks } = require('../electron/shared/ragSearch.cjs');
const {
  chunkMatchesFormulaNumber,
  extractFormulaNumbers,
  scoreChunkByExactQuerySignals,
} = require('../src/shared/ragQueryUtils.cjs');
const { createRagStore } = require('../electron/backend/ragStore.cjs');
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
const mineruDomain = require('../electron/mcp/domains/mineru.cjs');

function makeTempDir(prefix) {
  return mkdtempSync(path.join(os.tmpdir(), `paperquay-${prefix}`));
}

function cleanupDir(dir) {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
}

function openVecDb(dbPath) {
  const db = new DatabaseSync(dbPath, { allowExtension: true });
  db.enableLoadExtension(true);
  require('sqlite-vec').load(db);
  db.enableLoadExtension(false);
  return db;
}

// ---------------------------------------------------------------------------
// (a) searchVectorChunks returns sectionId & sectionPath (with legacy schema guard)
// ---------------------------------------------------------------------------

test('searchVectorChunks projects sectionId and sectionPath and guards older rag_chunks schemas', () => {
  const dir = makeTempDir('r1-vec-section-');
  const dbPath = path.join(dir, 'rag.sqlite');
  const store = createRagStore({ ragDatabasePath: dbPath });
  try {
    store.indexDocument({
      documentKey: 'textbook-1',
      title: 'Rotor Aerodynamics Textbook',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-tb-1',
      embeddingModelKey: 'embed-v1',
      totalChunkCount: 2,
      chunks: [
        {
          chunkId: 'tb-c0',
          chunkIndex: 0,
          pageIndex: 10,
          blockId: 'page-11-block-2',
          sectionId: 'sec-3-2',
          sectionPath: ['Chapter 3', '3.2 Hover Inflow'],
          text: 'Momentum theory inflow equation for hovering rotors.',
          embedding: [1, 0, 0, 0],
        },
        {
          chunkId: 'tb-c1',
          chunkIndex: 1,
          pageIndex: 42,
          blockId: 'page-43-block-1',
          sectionId: null,
          sectionPath: null,
          text: 'Appendix nomenclature table.',
          embedding: [0, 1, 0, 0],
        },
      ],
    });

    const db = openVecDb(dbPath);
    try {
      const hits = searchVectorChunks(db, {
        queryVector: [1, 0, 0, 0],
        dimension: 4,
        limit: 2,
        documentKey: 'textbook-1',
        modelKey: 'embed-v1',
        requireReady: true,
      });

      assert.equal(hits.length, 2);
      assert.equal(hits[0].chunkId, 'tb-c0');
      assert.equal(hits[0].sectionId, 'sec-3-2');
      assert.equal(hits[0].sectionPath, JSON.stringify(['Chapter 3', '3.2 Hover Inflow']));
      assert.equal(hits[1].chunkId, 'tb-c1');
      assert.equal(hits[1].sectionId, null);
      assert.equal(hits[1].sectionPath, null);
    } finally {
      db.close();
    }
  } finally {
    store.close();
  }

  // Older schema without section_id / section_path columns must still work cleanly.
  const legacyDbPath = path.join(dir, 'rag-legacy.sqlite');
  const legacyDb = openVecDb(legacyDbPath);
  try {
    legacyDb.exec(`
      CREATE TABLE rag_chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        document_key TEXT NOT NULL,
        chunk_id TEXT NOT NULL,
        source_type TEXT NOT NULL,
        page_index INTEGER,
        block_id TEXT,
        text TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE rag_vec_4 USING vec0(
        source_type TEXT partition key,
        document_key TEXT,
        embedding float[4] distance_metric=cosine
      );
    `);
    const info = legacyDb.prepare(`
      INSERT INTO rag_chunks (document_key, chunk_id, source_type, page_index, block_id, text)
      VALUES ('legacy-doc', 'leg-0', 'mineru-markdown', 0, 'b-0', 'Legacy chunk content')
    `).run();
    legacyDb.prepare(`
      INSERT INTO rag_vec_4 (rowid, source_type, document_key, embedding)
      VALUES (?, 'mineru-markdown', 'legacy-doc', ?)
    `).run(BigInt(info.lastInsertRowid), new Float32Array([1, 0, 0, 0]));

    const legacyHits = searchVectorChunks(legacyDb, {
      queryVector: [1, 0, 0, 0],
      dimension: 4,
      limit: 4,
      documentKey: 'legacy-doc',
      requireReady: false,
    });
    assert.equal(legacyHits.length, 1);
    assert.equal(legacyHits[0].chunkId, 'leg-0');
    assert.equal(Object.hasOwn(legacyHits[0], 'sectionId'), false);
    assert.equal(Object.hasOwn(legacyHits[0], 'sectionPath'), false);
  } finally {
    legacyDb.close();
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------------
// (b) Multi-doc vector pool quota protection + overflow backfill + ADR-0003
// ---------------------------------------------------------------------------

test('searchVectorChunks protects multi-doc vector pool from a dominant textbook while allowing backfill and enforcing exclusions', () => {
  const dir = makeTempDir('r1-vec-quota-');
  const dbPath = path.join(dir, 'rag.sqlite');
  const store = createRagStore({ ragDatabasePath: dbPath });
  try {
    // One dominant 40-chunk textbook whose vectors are all very close to [1, 0, 0, 0].
    const textbookChunks = Array.from({ length: 40 }, (_, index) => ({
      chunkId: `book-c-${index}`,
      chunkIndex: index,
      pageIndex: Math.floor(index / 2),
      sectionId: `ch-${Math.floor(index / 10) + 1}`,
      sectionPath: [`Chapter ${Math.floor(index / 10) + 1}`],
      text: `Textbook rotor aerodynamics passage ${index}`,
      embedding: [1, 0.002 * (index + 1), 0, 0],
    }));
    store.indexDocument({
      documentKey: 'big-textbook',
      title: 'Big 500p Textbook',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-book',
      embeddingModelKey: 'embed-v1',
      totalChunkCount: textbookChunks.length,
      chunks: textbookChunks,
    });

    // Two matching shorter papers slightly farther than the textbook's 40 chunks.
    /** @type {Array<[string, number]>} */
    const matchingPapers = [['paper-alpha', 0.25], ['paper-beta', 0.30]];
    for (const [paperKey, offset] of matchingPapers) {
      const chunks = Array.from({ length: 4 }, (_, index) => ({
        chunkId: `${paperKey}-c-${index}`,
        chunkIndex: index,
        pageIndex: index,
        sectionId: 'sec-1',
        sectionPath: ['1 Introduction'],
        text: `${paperKey} relevant analysis chunk ${index}`,
        embedding: [1, offset + 0.01 * index, 0, 0],
      }));
      store.indexDocument({
        documentKey: paperKey,
        title: paperKey,
        sourceType: 'mineru-markdown',
        sourceSignature: `sig-${paperKey}`,
        embeddingModelKey: 'embed-v1',
        totalChunkCount: chunks.length,
        chunks,
      });
    }

    // One excluded paper (rag_enabled = 0) with an exact [1, 0, 0, 0] match.
    store.indexDocument({
      documentKey: 'native-library:paper-paused',
      title: 'Paused Paper',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-paused',
      embeddingModelKey: 'embed-v1',
      totalChunkCount: 3,
      chunks: Array.from({ length: 3 }, (_, index) => ({
        chunkId: `paused-${index}`,
        chunkIndex: index,
        pageIndex: index,
        text: `Paused secret content ${index}`,
        embedding: [1, 0, 0, 0],
      })),
    });

    const db = openVecDb(dbPath);
    try {
      // 1. Library-scope search: big-textbook must NOT monopolize all 12 slots.
      const libraryHits = searchVectorChunks(db, {
        queryVector: [1, 0, 0, 0],
        dimension: 4,
        limit: 12,
        modelKey: 'embed-v1',
        excludedDocumentKeys: new Set(['paper-paused']),
        requireReady: true,
      });
      assert.equal(libraryHits.length, 12);
      assert.ok(
        !libraryHits.some((row) => row.documentKey.includes('paper-paused')),
        'ADR-0003 excluded document must never appear in vector results',
      );
      const bookCount = libraryHits.filter((row) => row.documentKey === 'big-textbook').length;
      const alphaCount = libraryHits.filter((row) => row.documentKey === 'paper-alpha').length;
      const betaCount = libraryHits.filter((row) => row.documentKey === 'paper-beta').length;
      assert.ok(bookCount <= 4, `dominant textbook should be capped at <= 4 primary slots, got ${bookCount}`);
      assert.ok(alphaCount >= 4, `paper-alpha should not be starved, got ${alphaCount}`);
      assert.ok(betaCount >= 4, `paper-beta should not be starved, got ${betaCount}`);

      // 2. Single-document scope (direct documentKey and MCP-style alias array): no per-doc cap.
      const singleDocHits = searchVectorChunks(db, {
        queryVector: [1, 0, 0, 0],
        dimension: 4,
        limit: 12,
        documentKey: 'big-textbook',
        modelKey: 'embed-v1',
        requireReady: true,
      });
      assert.equal(singleDocHits.length, 12);
      assert.ok(singleDocHits.every((row) => row.documentKey === 'big-textbook'));

      const mcpSingleDocHits = searchVectorChunks(db, {
        queryVector: [1, 0, 0, 0],
        dimension: 4,
        limit: 12,
        documentKeys: ['big-textbook', 'native-library:big-textbook'],
        modelKey: 'embed-v1',
        requireReady: true,
      });
      assert.equal(mcpSingleDocHits.length, 12);
      assert.ok(mcpSingleDocHits.every((row) => row.documentKey === 'big-textbook'));

      // 3. Overflow backfill: when other docs have far fewer chunks than limit, textbook overflows to fill limit.
      const backfillHits = searchVectorChunks(db, {
        queryVector: [1, 0, 0, 0],
        dimension: 4,
        limit: 20,
        documentKeys: ['big-textbook', 'paper-alpha'],
        modelKey: 'embed-v1',
        requireReady: true,
      });
      assert.equal(backfillHits.length, 20, 'overflow backfill must still return full requested limit');
      assert.equal(backfillHits.filter((row) => row.documentKey === 'paper-alpha').length, 4);
      assert.equal(backfillHits.filter((row) => row.documentKey === 'big-textbook').length, 16);
    } finally {
      db.close();
    }
  } finally {
    store.close();
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------------
// (c) extractFormulaNumbers: 3-level, 3-digit sub-numbers, appendix letters, no year false positives
// ---------------------------------------------------------------------------

test('extractFormulaNumbers supports 3-level, 3-digit, and appendix formula numbers without truncating or false-matching years', () => {
  // 3-level formula numbers
  assert.deepEqual(extractFormulaNumbers('(3.2.1)'), ['3.2.1']);
  assert.deepEqual(extractFormulaNumbers('See Eq. (3.2.1) for the momentum balance.'), ['3.2.1']);
  assert.deepEqual(extractFormulaNumbers('由式(3.2.1)推导可得。'), ['3.2.1']);
  assert.deepEqual(extractFormulaNumbers('Eq. (3.2.1)', { includeStandaloneParens: false }), ['3.2.1']);

  // 3-digit sub-numbers
  assert.deepEqual(extractFormulaNumbers('(12.104)'), ['12.104']);
  assert.deepEqual(extractFormulaNumbers('According to Eq. (12.104), the coefficient converges.'), ['12.104']);
  assert.deepEqual(extractFormulaNumbers('公式(12.104)给出了边界条件。'), ['12.104']);

  // Appendix letter formulas
  assert.deepEqual(extractFormulaNumbers('(A.12)'), ['A.12']);
  assert.deepEqual(extractFormulaNumbers('Derived in Eq. (A.12).'), ['A.12']);
  assert.deepEqual(extractFormulaNumbers('参见式(B-4)与(C.1.2)。'), ['B-4', 'C.1.2']);
  assert.deepEqual(extractFormulaNumbers('(B-4)'), ['B-4']);
  assert.deepEqual(extractFormulaNumbers('(C.1.2)'), ['C.1.2']);
  assert.deepEqual(extractFormulaNumbers('Eqs. (A.12) and (B-4)', { includeStandaloneParens: false }), ['A.12', 'B-4']);

  // Existing behavior preserved
  assert.deepEqual(extractFormulaNumbers('See (1) and (2.3) in the text.'), ['1', '2.3']);
  assert.deepEqual(extractFormulaNumbers('Using Eqs. 5–7 we compute lift.'), ['5', '6', '7']);

  // Avoid false positives on standalone years, citations, IP/4-level versions, or lowercase abbreviations
  assert.deepEqual(extractFormulaNumbers('(2024)'), []);
  assert.deepEqual(extractFormulaNumbers('Smith et al. (2024) reported similar findings in (1999).'), []);
  assert.deepEqual(extractFormulaNumbers('(Smith, 2024) and (2020; 2024)'), []);
  assert.deepEqual(extractFormulaNumbers('See Eq. (2024) or Eq. 2024'), []);
  assert.deepEqual(extractFormulaNumbers('Server (192.168.1.1) and page (p.12) and (v.2)'), []);
  assert.deepEqual(extractFormulaNumbers('freq 5 and req 12'), []);

  // Downstream exact formula matching works with new formula formats
  assert.equal(chunkMatchesFormulaNumber('u_t + u u_x = 0 \\tag{3.2.1}', '3.2.1'), true);
  assert.equal(chunkMatchesFormulaNumber('T = 2 \\rho A v_i^2, (A.12)', 'A.12'), true);
  assert.equal(chunkMatchesFormulaNumber('Using Eqs. (3.2.1) and (A.12), we set x = 1.', 'A.12'), false);
  assert.ok(scoreChunkByExactQuerySignals('Governing relation: F = ma \\tag{B-4}', '请解释式(B-4)') >= 12);
});

// ---------------------------------------------------------------------------
// (d) MCP get_paper_outline RAG fallback parses JSON array section_path & falls back to '>'
// ---------------------------------------------------------------------------

test('MCP get_paper_outline RAG fallback parses JSON array section_path and falls back to >-delimited strings', () => {
  assert.equal(typeof mineruDomain.getPaperOutline, 'function');

  const dir = makeTempDir('r1-mcp-outline-');
  const ragDbPath = path.join(dir, 'paperquay-rag.sqlite');
  const store = createRagStore({ ragDatabasePath: ragDbPath });
  try {
    store.indexDocument({
      documentKey: 'p-json',
      title: 'Textbook With JSON Section Paths',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-json',
      embeddingModelKey: 'embed-v1',
      totalChunkCount: 4,
      chunks: [
        {
          chunkId: 'j-0',
          chunkIndex: 0,
          pageIndex: 0,
          sectionPath: ['Chapter 1'],
          text: 'Chapter 1 intro.',
          embedding: [1, 0, 0, 0],
        },
        {
          chunkId: 'j-1',
          chunkIndex: 1,
          pageIndex: 2,
          sectionPath: ['Chapter 1', '1.1 Background'],
          text: 'Background overview.',
          embedding: [0, 1, 0, 0],
        },
        {
          chunkId: 'j-2',
          chunkIndex: 2,
          pageIndex: 5,
          sectionPath: ['Chapter 1', '1.1 Background', '1.1.1 Deep Detail'],
          text: 'Deep detail.',
          embedding: [0, 0, 1, 0],
        },
        {
          chunkId: 'j-3',
          chunkIndex: 3,
          pageIndex: 7,
          sectionPath: ['Chapter 2 > Overview', '2.1 Setup'],
          text: 'Setup containing > inside segment title.',
          embedding: [0, 0, 0, 1],
        },
      ],
    });
  } finally {
    store.close();
  }

  // Insert legacy '>' delimited section_path rows and an empty JSON array row directly.
  const rawRag = new DatabaseSync(ragDbPath);
  try {
    rawRag.prepare(`
      INSERT INTO rag_chunks (document_key, chunk_id, source_type, chunk_index, page_index, text, section_path)
      VALUES
        ('p-json', 'j-empty', 'mineru-markdown', 4, 8, 'Empty path chunk', '[]'),
        ('p-legacy', 'l-0', 'mineru-markdown', 0, 0, 'Legacy intro', '1 Introduction'),
        ('p-legacy', 'l-1', 'mineru-markdown', 1, 3, 'Legacy method', '2 Method > 2.1 Solver')
    `).run();
  } finally {
    rawRag.close();
  }

  const papersById = {
    'p-json': { title: 'Textbook With JSON Section Paths', ragEnabled: true },
    'p-legacy': { title: 'Legacy Paper With Delimited Paths', ragEnabled: true },
    'p-paused': { title: 'Paused Textbook', ragEnabled: false },
  };
  const service = /** @type {any} */ (new PaperQuayKnowledgeService({ dataDir: dir, isAppRunning: () => false }));
  service.getPaperDetails = ({ paperId }) => papersById[paperId] ?? null;
  try {
    // Release 4 primary path: rag_nodes returns the full hierarchical outline (including parent `Chapter 2 > Overview`).
    const r4TreeOutline = service.getPaperOutline({ paperId: 'p-json', maxDepth: 2 });
    assert.equal(r4TreeOutline.source, 'rag');
    assert.equal(r4TreeOutline.total, 4, 'rag_nodes tree includes parent Chapter 2 > Overview at depth <= 2');
    assert.deepEqual(
      r4TreeOutline.sections.map((s) => ({ level: s.level, title: s.title, sectionPath: s.sectionPath, pageNumber: s.pageNumber })),
      [
        { level: 1, title: 'Chapter 1', sectionPath: 'Chapter 1', pageNumber: 1 },
        { level: 2, title: '1.1 Background', sectionPath: 'Chapter 1 > 1.1 Background', pageNumber: 3 },
        { level: 1, title: 'Chapter 2 > Overview', sectionPath: 'Chapter 2 > Overview', pageNumber: 8 },
        { level: 2, title: '2.1 Setup', sectionPath: 'Chapter 2 > Overview > 2.1 Setup', pageNumber: 8 },
      ],
    );

    // Clear rag_nodes/rag_documents for p-json to verify legacy rag_chunks JSON-array section_path fallback.
    const clearNodesDb = new DatabaseSync(ragDbPath);
    try {
      clearNodesDb.prepare("DELETE FROM rag_nodes WHERE document_key = 'p-json'").run();
      clearNodesDb.prepare("DELETE FROM rag_documents WHERE document_key = 'p-json'").run();
    } finally {
      clearNodesDb.close();
    }

    const jsonOutline = service.getPaperOutline({ paperId: 'p-json', maxDepth: 2 });
    assert.equal(jsonOutline.source, 'rag');
    assert.equal(jsonOutline.total, 3, 'level-3 section and empty [] must be filtered out when maxDepth=2');
    assert.deepEqual(
      jsonOutline.sections.map((s) => ({ level: s.level, title: s.title, sectionPath: s.sectionPath, pageNumber: s.pageNumber })),
      [
        { level: 1, title: 'Chapter 1', sectionPath: 'Chapter 1', pageNumber: 1 },
        { level: 2, title: '1.1 Background', sectionPath: 'Chapter 1 > 1.1 Background', pageNumber: 3 },
        { level: 2, title: '2.1 Setup', sectionPath: 'Chapter 2 > Overview > 2.1 Setup', pageNumber: 8 },
      ],
    );

    const deepOutline = service.getPaperOutline({ paperId: 'p-json', maxDepth: 3 });
    assert.equal(deepOutline.total, 4);
    assert.equal(deepOutline.sections[2].level, 3);
    assert.equal(deepOutline.sections[2].title, '1.1.1 Deep Detail');
    assert.equal(deepOutline.sections[2].sectionPath, 'Chapter 1 > 1.1 Background > 1.1.1 Deep Detail');

    const legacyOutline = service.getPaperOutline({ paperId: 'p-legacy', maxDepth: 3 });
    assert.equal(legacyOutline.source, 'rag');
    assert.equal(legacyOutline.total, 2);
    assert.deepEqual(
      legacyOutline.sections.map((s) => ({ level: s.level, title: s.title, sectionPath: s.sectionPath })),
      [
        { level: 1, title: '1 Introduction', sectionPath: '1 Introduction' },
        { level: 2, title: '2.1 Solver', sectionPath: '2 Method > 2.1 Solver' },
      ],
    );

    // ADR-0003: ragEnabled=false must skip RAG fallback and return source='none'.
    const pausedOutline = service.getPaperOutline({ paperId: 'p-paused', maxDepth: 3 });
    assert.equal(pausedOutline.source, 'none');
    assert.equal(pausedOutline.total, 0);
  } finally {
    service.close();
    cleanupDir(dir);
  }
});
