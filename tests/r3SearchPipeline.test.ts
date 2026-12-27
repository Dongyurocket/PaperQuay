import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const sqliteVec = require('sqlite-vec');
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { createAppSettingsStore } = require('../electron/backend/appSettings.cjs');
const { createRagStore } = require('../electron/backend/ragStore.cjs');
const { createRagWorkerStore } = require('../electron/backend/ragWorkerHost.cjs');
const {
  detectStrongLexicalSignal,
  searchExactSignalChunks,
  searchFtsChunks,
  searchVectorChunks,
} = require('../electron/shared/ragSearch.cjs');
const {
  expandPostRerankContext,
  retrieveDocumentChunksWithRerank,
} = require('../electron/backend/rag/retrieval.cjs');
const { estimateTextTokens } = require('../src/shared/qaTokenEstimate.cjs');

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), `paperquay-r3-search-${prefix}-`));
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

// ---------------------------------------------------------------------------
// 1. Dual-column bm25(1.0, 0.35), layered AND->OR, 500-page 2-char CJK recall,
//    no unordered LIKE truncation, and legacy single-column safe fallback
// ---------------------------------------------------------------------------

test('dual-column bm25(1.0, 0.35) weights body > section_path, layered AND->OR merges >4 core terms, and 2-char Chinese recalls on page 480 of a 500-page book without LIKE truncation', () => {
  const dir = makeTempDir('dual-layered-500p');
  const dbPath = path.join(dir, 'paperquay-rag.sqlite');
  const store = createRagStore({ ragDatabasePath: dbPath }, { deferVectorBackfill: true });

  try {
    const chunks = Array.from({ length: 500 }, (_, page) => {
      if (page === 470) {
        return {
          chunkId: 'page-470-sec-only',
          chunkIndex: page,
          pageIndex: page,
          sectionId: 'sec-12-1',
          sectionPath: ['第12章', '12.1 湍流与旋翼'],
          text: '[Paper: 旋翼空气动力学专著 | Section: 第12章 > 12.1 湍流与旋翼]\n本节仅通过风洞试验测量给出整体性能曲线与实验布置。',
          embedding: [0, 1, 0, 0],
        };
      }
      if (page === 480) {
        return {
          chunkId: 'page-480-body-rich',
          chunkIndex: page,
          pageIndex: page,
          sectionId: 'sec-12-2',
          sectionPath: ['第12章', '12.2 理论推导'],
          text: '[Paper: 旋翼空气动力学专著 | Section: 第12章 > 12.2 理论推导]\n第12章在边界层湍流模型分析中详细推导了旋翼阻尼系数，建立了湍流模型与阻尼闭式解析方程。',
          embedding: [0, 0, 1, 0],
        };
      }
      if (page === 482) {
        return {
          chunkId: 'page-482-partial',
          chunkIndex: page,
          pageIndex: page,
          sectionId: 'sec-12-3',
          sectionPath: ['第12章', '12.3 算例'],
          text: '[Paper: 旋翼空气动力学专著 | Section: 第12章 > 12.3 算例]\n本算例仅展示边界层压力分布数据。',
          embedding: [0, 0, 0, 1],
        };
      }
      // First 260 pages all mention "模型" once so an unordered LIKE LIMIT 120..200 would drown page 480.
      const extraModel = page < 260 ? '概述一般工程计算模型与常规背景。' : '常规章节背景介绍与符号说明。';
      return {
        chunkId: `page-${page}`,
        chunkIndex: page,
        pageIndex: page,
        sectionId: `sec-${Math.floor(page / 50) + 1}`,
        sectionPath: [`第${Math.floor(page / 50) + 1}章`, '常规内容'],
        text: `[Paper: 旋翼空气动力学专著]\n第 ${page} 页：${extraModel}`,
        embedding: [1, 0, 0, 0],
      };
    });

    store.indexDocument({
      documentKey: 'book-500',
      title: '旋翼空气动力学专著',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-500',
      embeddingModelKey: 'embed-v1',
      totalChunkCount: chunks.length,
      chunks,
    });

    const db = openVecDb(dbPath, true);
    try {
      // 1) Dual-column weighting: body match (weight 1.0) strictly outranks section_path-only match (weight 0.35).
      const weightRes = searchFtsChunks(db, {
        queryText: '湍流',
        documentKey: 'book-500',
        sourceType: 'mineru-markdown',
        readyMode: 'index',
        limit: 5,
      });
      assert.equal(weightRes.status, 'searched');
      assert.deepEqual(
        weightRes.rows.map((r: any) => r.chunkId),
        ['page-480-body-rich', 'page-470-sec-only'],
        'body match must rank ahead of section_path-only match under bm25(1.0, 0.35)',
      );
      assert.ok(weightRes.rows[0].score < weightRes.rows[1].score);

      // 2) All 2-char Chinese domain terms recall page 480 of the 500-page book via FTS5,
      //    and searchExactSignalChunks does NOT run unordered LIKE LIMIT truncation on bigram-edge DB!
      for (const term of ['湍流', '旋翼', '阻尼', '模型']) {
        const ftsRes = searchFtsChunks(db, {
          queryText: term,
          documentKey: 'book-500',
          sourceType: 'mineru-markdown',
          readyMode: 'index',
          limit: 10,
        });
        assert.equal(ftsRes.status, 'searched');
        assert.ok(
          ftsRes.rows.some((r: any) => r.chunkId === 'page-480-body-rich'),
          `expected 2-char term "${term}" to recall page-480-body-rich via FTS5`,
        );

        const exactRes = searchExactSignalChunks(db, {
          queryText: term,
          documentKey: 'book-500',
          sourceType: 'mineru-markdown',
          readyMode: 'index',
          limit: 10,
        });
        assert.deepEqual(
          exactRes,
          [],
          `bigram-edge DB must not run unordered LIKE scan in searchExactSignalChunks for "${term}"`,
        );
      }

      // 3) Layered AND -> OR for >4 core terms: strict AND hits page-480-body-rich (1 hit < min(6, limit)),
      //    then merges broad OR fallback keeping strict hit ranked #1 without duplicates.
      const layeredRes = searchFtsChunks(db, {
        queryText: '第12章 边界层 湍流 模型 推导',
        documentKey: 'book-500',
        sourceType: 'mineru-markdown',
        readyMode: 'index',
        limit: 8,
      });
      assert.equal(layeredRes.status, 'searched');
      assert.equal(layeredRes.strictHitCount, 1);
      assert.equal(layeredRes.layeredFallbackUsed, true);
      assert.equal(layeredRes.rows[0].chunkId, 'page-480-body-rich', 'strict AND hit must rank first');
      assert.ok(layeredRes.rows.length > 1, 'broad OR fallback must supplement strict hits when < 6');
      assert.ok(layeredRes.rows.some((r: any) => r.chunkId === 'page-482-partial'));
      const uniqueIds = new Set(layeredRes.rows.map((r: any) => r.chunkId));
      assert.equal(uniqueIds.size, layeredRes.rows.length, 'layered merge must deduplicate by chunk key');
    } finally {
      db.close();
    }

    // 4) Strict AND skips broad OR fallback once strict hits >= min(safeLimit, 6).
    store.indexDocument({
      documentKey: 'book-strict-many',
      title: 'Strict Many',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-strict',
      embeddingModelKey: 'embed-v1',
      totalChunkCount: 10,
      chunks: Array.from({ length: 10 }, (_, idx) => ({
        chunkId: `sm-${idx}`,
        chunkIndex: idx,
        pageIndex: idx,
        text: idx < 7
          ? `turbulent boundary layer hover rotor wake experiment run ${idx}`
          : `turbulent flow only partial chunk ${idx}`,
        embedding: [1, 0, 0, 0],
      })),
    });

    const db2 = openVecDb(dbPath, true);
    try {
      const strictOnly = searchFtsChunks(db2, {
        queryText: 'turbulent boundary layer hover rotor wake',
        documentKey: 'book-strict-many',
        sourceType: 'mineru-markdown',
        readyMode: 'index',
        limit: 8,
      });
      assert.equal(strictOnly.status, 'searched');
      assert.equal(strictOnly.layeredFallbackUsed, false);
      assert.equal(strictOnly.rows.length, 7);
      assert.ok(strictOnly.rows.every((r: any) => Number(r.chunkId.slice(3)) < 7));
    } finally {
      db2.close();
    }

    // 5) Legacy single-column FTS DB read read-only by MCP falls back safely to bm25(rag_chunks_fts).
    const legacyPath = path.join(dir, 'legacy-single-col.sqlite');
    const legacySeed = new DatabaseSync(legacyPath);
    legacySeed.exec(`
      CREATE TABLE rag_chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        document_key TEXT NOT NULL,
        source_type TEXT NOT NULL,
        chunk_id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        page_index INTEGER,
        block_id TEXT,
        text TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE rag_chunks_fts USING fts5(text, tokenize='unicode61');
      INSERT INTO rag_chunks (document_key, source_type, chunk_id, chunk_index, page_index, text)
      VALUES ('leg-doc', 'pdf-text', 'leg-0', 0, 0, 'legacy rotorcraft momentum equation');
      INSERT INTO rag_chunks_fts(rowid, text) VALUES (1, 'legacy rotorcraft momentum equation');
    `);
    legacySeed.close();

    const roLegacy = new DatabaseSync(legacyPath, { readOnly: true });
    try {
      const legacyFts = searchFtsChunks(roLegacy, {
        queryText: 'rotorcraft momentum',
        documentKey: 'leg-doc',
        limit: 5,
      });
      assert.equal(legacyFts.status, 'searched');
      assert.deepEqual(legacyFts.rows.map((r: any) => r.chunkId), ['leg-0']);
    } finally {
      roLegacy.close();
    }
  } finally {
    store.close();
    cleanupTempDir(dir);
  }
});

// ---------------------------------------------------------------------------
// 2. Range filtering across vector (float32 + int8), FTS, exact,
//    retrieveDocumentChunks, and retrieveKeywordChunks (ZERO empty dilution!)
// ---------------------------------------------------------------------------

test('range filtering (pageStart/pageEnd, sectionIds, sectionPathPrefix) avoids empty-window dilution on page 450+ across vector, FTS, exact, and store APIs', () => {
  const dir = makeTempDir('range-filter-500p');
  const dbPath = path.join(dir, 'paperquay-rag.sqlite');
  const store = createRagStore({ ragDatabasePath: dbPath }, { deferVectorBackfill: true });

  try {
    // 500-page synthetic book: pages 0..449 have [1, 0, 0, 0] (cosine distance 0.0 to query [1, 0, 0, 0]),
    // which would 100% saturate global KNN top-256 and dilute page 480+ to 0 hits without exact range scoring!
    const chunks = Array.from({ length: 500 }, (_, page) => {
      if (page === 480) {
        return {
          chunkId: 'p480-best',
          chunkIndex: page,
          pageIndex: page,
          sectionId: 'sec-12-4',
          sectionPath: ['Chapter 12', '12.4 Rotor Acoustics'],
          text: 'Far-field acoustic pressure follows Eq. (12.104): p = k_a \\dot{F} \\tag{12.104} with hover noise.',
          embedding: [0.8, 0.6, 0, 0], // cosine dist = 0.2
        };
      }
      if (page === 482) {
        return {
          chunkId: 'p482-mid',
          chunkIndex: page,
          pageIndex: page,
          sectionId: 'sec-12-4',
          sectionPath: ['Chapter 12', '12.4 Rotor Acoustics'],
          text: 'Measured hover noise directivity matches the tonal harmonic spectrum.',
          embedding: [0.5, 0.8660254, 0, 0], // cosine dist = 0.5
        };
      }
      if (page === 485) {
        return {
          chunkId: 'p485-other-sec',
          chunkIndex: page,
          pageIndex: page,
          sectionId: 'sec-12-5',
          sectionPath: ['Chapter 12', '12.5 Summary'],
          text: 'Chapter summary covering hover noise suppression guidelines.',
          embedding: [0.2, 0.9797959, 0, 0], // cosine dist = 0.8
        };
      }
      const chapterNum = page < 50 ? 1 : Math.floor(page / 50) + 1;
      return {
        chunkId: `p${page}`,
        chunkIndex: page,
        pageIndex: page,
        sectionId: `sec-${chapterNum}`,
        sectionPath: [`Chapter ${chapterNum}`, `${chapterNum}.1 Overview`],
        text: `Chapter ${chapterNum} page ${page} discusses hover noise and general background.`,
        // Pages 0..449 saturate global KNN with exact match [1,0,0,0]; late non-target pages are orthogonal.
        embedding: page < 450 ? [1, 0, 0, 0] : [0, 0, 1, 0],
      };
    });

    store.indexDocument({
      documentKey: 'book-range',
      title: 'Rotor Acoustics Book',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-range',
      embeddingModelKey: 'embed-v1',
      totalChunkCount: chunks.length,
      chunks,
    });

    const db = openVecDb(dbPath, true);
    try {
      // Vector search on pages 475..485 MUST NOT be diluted to 0 by 450 closer vectors on pages 0..449!
      const vecRange = searchVectorChunks(db, {
        queryVector: [1, 0, 0, 0],
        dimension: 4,
        limit: 5,
        documentKey: 'book-range',
        sourceType: 'mineru-markdown',
        modelKey: 'embed-v1',
        pageStart: 475,
        pageEnd: 485,
      });
      assert.deepEqual(
        vecRange.slice(0, 3).map((r: any) => r.chunkId),
        ['p480-best', 'p482-mid', 'p485-other-sec'],
      );
      assert.ok(vecRange.every((r: any) => r.pageIndex >= 475 && r.pageIndex <= 485));
      assert.ok(Math.abs(vecRange[0].vectorDistance - 0.2) < 1e-4);

      // Vector search with sectionIds filter.
      const vecSecIds = searchVectorChunks(db, {
        queryVector: [1, 0, 0, 0],
        dimension: 4,
        limit: 5,
        documentKey: 'book-range',
        sourceType: 'mineru-markdown',
        modelKey: 'embed-v1',
        sectionIds: ['sec-12-4'],
      });
      assert.deepEqual(vecSecIds.map((r: any) => r.chunkId), ['p480-best', 'p482-mid']);

      // Case-insensitive sectionPathPrefix filter + digit boundary check ("Chapter 1" must NOT match "Chapter 12").
      const vecPrefix = searchVectorChunks(db, {
        queryVector: [1, 0, 0, 0],
        dimension: 4,
        limit: 5,
        documentKey: 'book-range',
        sourceType: 'mineru-markdown',
        modelKey: 'embed-v1',
        sectionPathPrefix: 'chapter 12 > 12.4',
      });
      assert.deepEqual(vecPrefix.map((r: any) => r.chunkId), ['p480-best', 'p482-mid']);

      const ch1Only = searchVectorChunks(db, {
        queryVector: [1, 0, 0, 0],
        dimension: 4,
        limit: 10,
        documentKey: 'book-range',
        sourceType: 'mineru-markdown',
        modelKey: 'embed-v1',
        sectionPathPrefix: 'Chapter 1',
      });
      assert.ok(ch1Only.length > 0);
      assert.ok(ch1Only.every((r: any) => r.pageIndex < 50), '"Chapter 1" prefix must not match "Chapter 12"');

      // FTS & Exact channels also honor pageStart/pageEnd, sectionIds, and sectionPathPrefix.
      const ftsRange = searchFtsChunks(db, {
        queryText: 'hover noise',
        documentKey: 'book-range',
        sourceType: 'mineru-markdown',
        readyMode: 'index',
        pageStart: 478,
        pageEnd: 483,
        limit: 10,
      });
      assert.ok(ftsRange.rows.length >= 2);
      assert.ok(ftsRange.rows.every((r: any) => r.pageIndex >= 478 && r.pageIndex <= 483));
      assert.ok(ftsRange.rows.some((r: any) => r.chunkId === 'p480-best'));
      assert.ok(ftsRange.rows.some((r: any) => r.chunkId === 'p482-mid'));

      const ftsSectionRange = searchFtsChunks(db, {
        queryText: 'hover noise',
        documentKey: 'book-range',
        sourceType: 'mineru-markdown',
        readyMode: 'index',
        pageStart: 478,
        pageEnd: 483,
        sectionPathPrefix: 'Chapter 12',
        limit: 5,
      });
      assert.deepEqual(ftsSectionRange.rows.map((r: any) => r.chunkId).sort(), ['p480-best', 'p482-mid']);

      const exactInRange = searchExactSignalChunks(db, {
        queryText: 'Eq. (12.104)',
        documentKey: 'book-range',
        sourceType: 'mineru-markdown',
        readyMode: 'index',
        pageStart: 475,
        pageEnd: 485,
        limit: 5,
      });
      assert.deepEqual(exactInRange.map((r: any) => r.chunkId), ['p480-best']);

      const exactOutOfRange = searchExactSignalChunks(db, {
        queryText: 'Eq. (12.104)',
        documentKey: 'book-range',
        sourceType: 'mineru-markdown',
        readyMode: 'index',
        pageStart: 0,
        pageEnd: 100,
        limit: 5,
      });
      assert.deepEqual(exactOutOfRange, []);
    } finally {
      db.close();
    }

    // Store-level retrieveDocumentChunks & retrieveKeywordChunks report rangeFiltered accurately.
    const hybridRangeDiag = store.retrieveDocumentChunks({
      documentKey: 'book-range',
      sourceType: 'mineru-markdown',
      embeddingModelKey: 'embed-v1',
      queryEmbedding: [1, 0, 0, 0],
      queryText: 'hover noise',
      pageStart: 479,
      pageEnd: 483,
      sectionPathPrefix: 'Chapter 12',
      topK: 4,
      includeDiagnostics: true,
    });
    assert.equal(hybridRangeDiag.rangeFiltered, true);
    assert.deepEqual(
      hybridRangeDiag.results.map((r: any) => r.chunkId).sort(),
      ['p480-best', 'p482-mid'],
    );

    const kwRangeDiag = store.retrieveKeywordChunks({
      documentKey: 'book-range',
      sourceType: 'mineru-markdown',
      queryText: 'hover noise',
      sectionIds: ['sec-12-5'],
      topK: 4,
      includeDiagnostics: true,
    });
    assert.equal(kwRangeDiag.rangeFiltered, true);
    assert.deepEqual(kwRangeDiag.results.map((r: any) => r.chunkId), ['p485-other-sec']);

    // Inverted range (pageStart > pageEnd) cleanly yields 0 results.
    const emptyRangeDiag = store.retrieveDocumentChunks({
      documentKey: 'book-range',
      sourceType: 'mineru-markdown',
      embeddingModelKey: 'embed-v1',
      queryEmbedding: [1, 0, 0, 0],
      queryText: 'hover noise',
      pageStart: 490,
      pageEnd: 480,
      topK: 4,
      includeDiagnostics: true,
    });
    assert.equal(emptyRangeDiag.rangeFiltered, true);
    assert.deepEqual(emptyRangeDiag.results, []);

    // Verify int8-quantized vector tables also score exact in-range vectors without dilution.
    const migrated = store.migrateVectorQuantization({
      targetQuantization: 'int8',
      skipDiskSpaceCheck: true,
    });
    assert.deepEqual(migrated.migratedDimensions, [4]);

    const int8Db = openVecDb(dbPath, true);
    try {
      const vecInt8 = searchVectorChunks(int8Db, {
        queryVector: [1, 0, 0, 0],
        dimension: 4,
        limit: 3,
        documentKey: 'book-range',
        sourceType: 'mineru-markdown',
        modelKey: 'embed-v1',
        pageStart: 479,
        pageEnd: 486,
      });
      assert.deepEqual(
        vecInt8.map((r: any) => r.chunkId),
        ['p480-best', 'p482-mid', 'p485-other-sec'],
      );
    } finally {
      int8Db.close();
    }
  } finally {
    store.close();
    cleanupTempDir(dir);
  }
});

// ---------------------------------------------------------------------------
// 3. detectStrongLexicalSignal positive & negative cases
// ---------------------------------------------------------------------------

test('detectStrongLexicalSignal accurately distinguishes exact formula/table/figure hits, strong BM25 leads, weak hits, and ties', () => {
  // Positive 1: explicit formula hit in exact channel.
  const eqHit = detectStrongLexicalSignal({
    queryText: '请解释式 (3.2.1) 中的湍流阻尼项',
    exactRows: [{ documentKey: 'd1', sourceType: 'mineru-markdown', chunkId: 'c1', text: 'u_t + u u_x = 0 \\tag{3.2.1}', score: -112, exactMatched: true }],
    ftsRows: [],
  });
  assert.equal(eqHit.strong, true);
  assert.equal(eqHit.reason, 'exact-signal');

  // Positive 2: explicit table/figure hit in exact channel.
  const tabHit = detectStrongLexicalSignal({
    queryText: 'Compare values in Table 7.4',
    exactRows: [{ documentKey: 'd1', sourceType: 'mineru-markdown', chunkId: 'c2', text: 'Table 7.4: Wind-tunnel thrust data', score: -112, exactMatched: true }],
    ftsRows: [],
  });
  assert.equal(tabHit.strong, true);
  assert.equal(tabHit.reason, 'exact-signal');

  const figHit = detectStrongLexicalSignal({
    queryText: '图 12.2 展示了什么趋势？',
    exactRows: [{ documentKey: 'd1', sourceType: 'mineru-markdown', chunkId: 'c3', text: '图 12.2 悬停噪声指向性对比曲线', score: -112, exactMatched: true }],
    ftsRows: [],
  });
  assert.equal(figHit.strong, true);
  assert.equal(figHit.reason, 'exact-signal');

  // Negative: explicit formula in query but exact channel missed it (empty exactRows).
  const eqMiss = detectStrongLexicalSignal({
    queryText: 'Explain Eq. (9.9.9)',
    exactRows: [],
    ftsRows: [{ documentKey: 'd1', sourceType: 'mineru-markdown', chunkId: 'c4', text: 'unrelated', score: -2.0 }],
  });
  assert.equal(eqMiss.strong, false);
  assert.equal(eqMiss.reason, null);

  // Positive 3: strong BM25 lead (topScore >= 0.85 and margin >= 0.15).
  const bm25Lead = detectStrongLexicalSignal({
    queryText: 'hover induced velocity momentum theory',
    exactRows: [],
    ftsRows: [
      { documentKey: 'd1', sourceType: 'mineru-markdown', chunkId: 'top', text: 'a', score: -14.0 },
      { documentKey: 'd1', sourceType: 'mineru-markdown', chunkId: 'second', text: 'b', score: -4.0 },
    ],
  });
  assert.equal(bm25Lead.strong, true);
  assert.equal(bm25Lead.reason, 'bm25-lead');
  assert.ok(bm25Lead.topScore >= 0.85);
  assert.ok(bm25Lead.margin >= 0.15);

  // Negative: single weak hit must NEVER false-trigger!
  const singleWeak = detectStrongLexicalSignal({
    queryText: 'general background',
    exactRows: [],
    ftsRows: [
      { documentKey: 'd1', sourceType: 'mineru-markdown', chunkId: 'weak', text: 'a', score: -2.0 },
    ],
  });
  assert.equal(singleWeak.strong, false);
  assert.equal(singleWeak.reason, null);
  assert.ok(singleWeak.topScore < 0.85);

  // Negative: strong scores but close tie (margin < 0.15).
  const closeTie = detectStrongLexicalSignal({
    queryText: 'rotor wake turbulence',
    exactRows: [],
    ftsRows: [
      { documentKey: 'd1', sourceType: 'mineru-markdown', chunkId: 't1', text: 'a', score: -12.0 },
      { documentKey: 'd1', sourceType: 'mineru-markdown', chunkId: 't2', text: 'b', score: -11.0 },
    ],
  });
  assert.equal(closeTie.strong, false);
  assert.equal(closeTie.reason, null);
  assert.ok(closeTie.topScore >= 0.85);
  assert.ok(closeTie.margin < 0.15);
});

// ---------------------------------------------------------------------------
// 4. Full retrieveDocumentChunksWithRerank: Top-35..40 RRF pool -> HTTP / LLM /
//    RRF fallback -> post-rerank 1-hop xref (<=4 items, <=1200 tok) ->
//    post-rerank bounded auto-merge (>=2 hits, >50% or <=1200 tok)
// ---------------------------------------------------------------------------

test('retrieveDocumentChunksWithRerank feeds Top-35..40 pool to reranker, runs 1-hop xref & same-section auto-merge strictly AFTER reranking, supports HTTP/LLM/RRF fallback, and keeps non-rerank sync', async () => {
  const dir = makeTempDir('rerank-pipeline');
  const dataDir = path.join(dir, 'data');
  const dbPath = path.join(dataDir, 'paperquay-rag.sqlite');
  const configPath = path.join(dataDir, '.settings', 'paperquay.config.json');
  mkdirSync(path.dirname(configPath), { recursive: true });

  const settingsStore = createAppSettingsStore({
    appPaths: { dataDir, configPath },
  });
  settingsStore.patch({
    rerankEnabled: true,
    rerankProvider: 'siliconflow',
    rerankModel: 'Qwen/Qwen3-Reranker-4B',
    rerankTopN: 6,
  });
  settingsStore.patchSecrets({ rerankApiKey: 'sk-enc-v2-stored-key' });

  const chunks: Array<Record<string, any>> = [];
  // 0..2: small subsection `sec-merge-small` (3 chunks, ~120 tok total) -> 2 hits trigger full auto-merge!
  chunks.push(
    {
      chunkId: 'ms-0',
      chunkIndex: 0,
      pageIndex: 2,
      blockId: 'blk-ms-0',
      sectionId: 'sec-merge-small',
      sectionPath: ['Chapter 3', '3.2 Turbulence Closure'],
      text: '[Paper: Rotor Book | Section: Chapter 3 > 3.2 Turbulence Closure]\nTurbulence closure part one defines eddy viscosity in hover.',
      embedding: [0.91, 0.1, 0, 0],
    },
    {
      chunkId: 'ms-1',
      chunkIndex: 1,
      pageIndex: 2,
      blockId: 'blk-ms-1',
      sectionId: 'sec-merge-small',
      sectionPath: ['Chapter 3', '3.2 Turbulence Closure'],
      text: '[Paper: Rotor Book | Section: Chapter 3 > 3.2 Turbulence Closure]\nTurbulence closure part two connects mixing length to tip vortex core radius.',
      embedding: [0.89, 0.15, 0, 0],
    },
    {
      chunkId: 'ms-2',
      chunkIndex: 2,
      pageIndex: 2,
      blockId: 'blk-ms-2',
      sectionId: 'sec-merge-small',
      sectionPath: ['Chapter 3', '3.2 Turbulence Closure'],
      text: '[Paper: Rotor Book | Section: Chapter 3 > 3.2 Turbulence Closure]\nTurbulence closure part three gives empirical constants calibrated from wind-tunnel tests.',
      embedding: [0.2, 0.9, 0, 0],
    },
  );

  // 3..8: huge subsection `sec-nomerge-big` (6 chunks, ~1600+ tok total) -> only 2 hits (33% <= 50% and >1200 tok) MUST NOT merge!
  const bigSentence = 'Detailed numerical discretization residual convergence benchmark across multi-grid aerodynamic meshes. '.repeat(12);
  for (let i = 0; i < 6; i += 1) {
    chunks.push({
      chunkId: `big-${i}`,
      chunkIndex: 3 + i,
      pageIndex: 5 + i,
      blockId: `blk-big-${i}`,
      sectionId: 'sec-nomerge-big',
      sectionPath: ['Chapter 4', '4.1 Large Discretization'],
      text: `Turbulence big section chunk ${i}: ${bigSentence}`,
      embedding: i === 0 ? [0.94, 0.07, 0, 0] : i === 1 ? [0.93, 0.08, 0, 0] : [0.1, 0.9, 0, 0],
    });
  }

  // 9: citing chunk referencing 6 distinct targets (4+ equations/tables/figures + 1 section) to test <=4 items & <=1200 tok cap!
  chunks.push({
    chunkId: 'cite-hub',
    chunkIndex: 9,
    pageIndex: 15,
    blockId: 'blk-cite-hub',
    sectionId: 'sec-5-1',
    sectionPath: ['Chapter 5', '5.1 Turbulence Synthesis'],
    text: 'Turbulence synthesis combines turbulence Eq. (3.2.1), Eq. (3.2.2), Eq. (3.2.3), Table 7.4, Fig. 12.2, and Sec. 9.1 for final validation.',
    embedding: [0.95, 0.05, 0, 0],
  });

  // 10..15: the 6 xref target definition chunks (low vector similarity so they are NOT in top-6 before xref expansion!).
  chunks.push(
    {
      chunkId: 'def-eq-321',
      chunkIndex: 10,
      pageIndex: 20,
      blockId: 'blk-eq-321',
      sectionId: 'sec-def-1',
      sectionPath: ['Appendix', 'Equations'],
      text: 'Governing eddy law: \\nu_t = C_\\mu k^2 / \\epsilon \\tag{3.2.1}',
      embedding: [0, 0, 0, 1],
    },
    {
      chunkId: 'def-eq-322',
      chunkIndex: 11,
      pageIndex: 21,
      blockId: 'blk-eq-322',
      sectionId: 'sec-def-2',
      sectionPath: ['Appendix', 'Equations'],
      text: 'Kinetic transport equation: Dk/Dt = P - \\epsilon \\tag{3.2.2}',
      embedding: [0, 0, 0, 1],
    },
    {
      chunkId: 'def-eq-323',
      chunkIndex: 12,
      pageIndex: 22,
      blockId: 'blk-eq-323',
      sectionId: 'sec-def-3',
      sectionPath: ['Appendix', 'Equations'],
      text: 'Dissipation balance: D\\epsilon/Dt = C_1 P \\epsilon / k \\tag{3.2.3}',
      embedding: [0, 0, 0, 1],
    },
    {
      chunkId: 'def-tab-74',
      chunkIndex: 13,
      pageIndex: 23,
      blockId: 'blk-tab-74',
      sectionId: 'sec-def-4',
      sectionPath: ['Chapter 7', '7.2 Tables'],
      text: 'Table 7.4: Measured hover thrust and figure of merit\n| Blade | FM |\n| --- | --- |\n| Baseline | 0.74 |',
      embedding: [0, 0, 0, 1],
    },
    {
      chunkId: 'def-fig-122',
      chunkIndex: 14,
      pageIndex: 24,
      blockId: 'blk-fig-122',
      sectionId: 'sec-def-5',
      sectionPath: ['Chapter 12', '12.2 Figures'],
      text: 'Fig. 12.2: Acoustic directivity polar plot across azimuthal angles.',
      embedding: [0, 0, 0, 1],
    },
    {
      chunkId: 'def-sec-91',
      chunkIndex: 15,
      pageIndex: 25,
      blockId: 'blk-sec-91',
      sectionId: 'sec-def-6',
      sectionPath: ['Chapter 9', '9.1 Validation Setup'],
      text: '## 9.1 Validation Setup\nCompact wind-tunnel setup notes.',
      embedding: [0, 0, 0, 1],
    },
  );

  // 16..49: 34 additional turbulence chunks so RRF candidate pool reaches 35..40!
  for (let i = 16; i < 50; i += 1) {
    chunks.push({
      chunkId: `filler-${i}`,
      chunkIndex: i,
      pageIndex: 30 + i,
      sectionId: `sec-fill-${i}`,
      sectionPath: ['Chapter 6', `6.${i} Filler`],
      text: `Turbulence filler passage number ${i} discussing auxiliary rotor parameters.`,
      embedding: [0.7 - i * 0.005, 0.5, 0, 0],
    });
  }

  let capturedAuthHeader = '';
  let capturedDocsCount = 0;
  let capturedDocsText: string[] = [];

  const mockHttpFetch: typeof fetch = (async (_url: any, init: any) => {
    capturedAuthHeader = String(init?.headers?.Authorization ?? '');
    const body = JSON.parse(String(init?.body ?? '{}'));
    const docs: string[] = body.documents ?? [];
    capturedDocsCount = docs.length;
    capturedDocsText = docs;

    // Promote cite-hub, ms-0, ms-1, big-0, big-1 to top 5!
    const results: Array<{ index: number; relevance_score: number }> = [];
    docs.forEach((docText, index) => {
      if (docText.includes('Turbulence synthesis combines')) {
        results.push({ index, relevance_score: 0.99 });
      } else if (docText.includes('Turbulence closure part one')) {
        results.push({ index, relevance_score: 0.96 });
      } else if (docText.includes('Turbulence closure part two')) {
        results.push({ index, relevance_score: 0.94 });
      } else if (docText.includes('Turbulence big section chunk 0')) {
        results.push({ index, relevance_score: 0.91 });
      } else if (docText.includes('Turbulence big section chunk 1')) {
        results.push({ index, relevance_score: 0.89 });
      }
    });
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({ results });
      },
    } as Response;
  }) as typeof fetch;

  const store = createRagStore(
    { dataDir, configPath, ragDatabasePath: dbPath },
    { deferVectorBackfill: true, rerankFetchImpl: mockHttpFetch },
  );

  try {
    store.indexDocument({
      documentKey: 'doc-pipeline',
      title: 'Rotor Book',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-pipe',
      embeddingModelKey: 'embed-v1',
      totalChunkCount: chunks.length,
      chunks,
    });

    // Backward-compat: retrieveDocumentChunks WITHOUT request.rerank stays SYNCHRONOUS!
    const syncRes = store.retrieveDocumentChunks({
      documentKey: 'doc-pipeline',
      sourceType: 'mineru-markdown',
      embeddingModelKey: 'embed-v1',
      queryEmbedding: [1, 0, 0, 0],
      queryText: 'Turbulence',
      topK: 5,
    });
    assert.equal(Array.isArray(syncRes), true, 'non-rerank retrieveDocumentChunks must remain synchronous');
    assert.equal(typeof (syncRes as any).then, 'undefined');

    // Mode 1: HTTP Rerank API via ragStore.retrieveDocumentChunks (resolving enc:v2: rerankApiKey automatically!)
    const httpDiag = await store.retrieveDocumentChunks({
      documentKey: 'doc-pipeline',
      sourceType: 'mineru-markdown',
      embeddingModelKey: 'embed-v1',
      queryEmbedding: [1, 0, 0, 0],
      queryText: 'Turbulence',
      topK: 5,
      includeDiagnostics: true,
      rerank: {
        enabled: true,
        provider: 'siliconflow',
        model: 'Qwen/Qwen3-Reranker-4B',
        topN: 5,
        // Intentionally omit apiKey -> must resolve stored enc:v2: secret!
      },
    });

    assert.equal(capturedAuthHeader, 'Bearer sk-enc-v2-stored-key', 'must resolve encrypted rerankApiKey');
    assert.ok(
      httpDiag.rerankCandidateCount >= 35 && httpDiag.rerankCandidateCount <= 40,
      `expected Top-35..40 RRF pool, got ${httpDiag.rerankCandidateCount}`,
    );
    assert.ok(
      capturedDocsCount >= 35 && capturedDocsCount <= 40,
      `expected full Top-35..40 RRF pool forwarded to reranker, got ${capturedDocsCount}`,
    );
    // Verify post-rerank expansion NEVER ran before rerank (none of the low-similarity xref target chunks were pre-injected!).
    assert.equal(
      capturedDocsText.some((txt) => txt.includes('\\tag{3.2.1}')),
      false,
      'xref targets must NOT be expanded before reranking',
    );
    assert.equal(
      capturedDocsText.some((txt) => txt.includes('part one') && txt.includes('part three')),
      false,
      'auto-merge must NOT run before reranking',
    );

    assert.equal(httpDiag.rerankMode, 'http-api');
    assert.equal(httpDiag.rerankProvider, 'siliconflow');
    assert.equal(httpDiag.rerankModel, 'Qwen/Qwen3-Reranker-4B');
    assert.equal(httpDiag.rerankFallbackReason, null);
    assert.equal(httpDiag.rangeFiltered, false);
    assert.equal(httpDiag.autoMergedCount, 1, 'small subsection ms-0/ms-1 must auto-merge; huge big-0/big-1 must not');
    assert.equal(httpDiag.xrefAddedCount, 4, '1-hop xref expansion must cap at maxXrefItems = 4');

    // Check reranked items metadata.
    const citeRow = httpDiag.results.find((r: any) => r.chunkId === 'cite-hub');
    assert.ok(citeRow);
    assert.equal(citeRow.rerankRank, 1);
    assert.equal(citeRow.rerankScore, 0.99);

    // Check auto-merged subsection item replaced ms-0 and ms-1 in place and pulled ms-2 in section order!
    const mergedRow = httpDiag.results.find((r: any) => r.autoMerged === true);
    assert.ok(mergedRow, 'expected an autoMerged subsection item');
    assert.deepEqual(mergedRow.mergedChunkIds, ['ms-0', 'ms-1', 'ms-2']);
    assert.equal(mergedRow.sectionId, 'sec-merge-small');
    assert.deepEqual(mergedRow.sectionPath, ['Chapter 3', '3.2 Turbulence Closure']);
    assert.equal(mergedRow.blockId, 'blk-ms-0');
    assert.equal(mergedRow.pageIndex, 2);
    assert.match(mergedRow.text, /part one[\s\S]*part two[\s\S]*part three/);
    assert.ok(estimateTextTokens(mergedRow.text) <= 1200);
    assert.equal(httpDiag.results.filter((r: any) => r.sectionId === 'sec-merge-small').length, 1);

    // Check huge subsection did NOT merge (both big-0 and big-1 remain separate).
    assert.equal(
      httpDiag.results.filter((r: any) => r.sectionId === 'sec-nomerge-big' && !r.autoMerged).length,
      2,
    );

    // Check 1-hop xref expanded items.
    const xrefItems = httpDiag.results.filter((r: any) => r.xrefExpanded === true);
    assert.equal(xrefItems.length, 4);
    const totalXrefTokens = xrefItems.reduce((sum: number, item: any) => sum + estimateTextTokens(item.text), 0);
    assert.ok(totalXrefTokens <= 1200, `xref token budget exceeded: ${totalXrefTokens}`);
    for (const item of xrefItems) {
      assert.equal(item.xrefSourceChunkId, 'cite-hub');
      assert.ok(['equation', 'table', 'figure', 'section'].includes(item.xrefTargetKind));
      assert.ok(typeof item.xrefTargetLabel === 'string' && item.xrefTargetLabel.length > 0);
    }

    // Mode 2: LLM Listwise fallback (HTTP disabled, llmFallbackEnabled: true).
    const llmDiag = await store.retrieveDocumentChunksWithRerank(
      {
        documentKey: 'doc-pipeline',
        sourceType: 'mineru-markdown',
        embeddingModelKey: 'embed-v1',
        queryEmbedding: [1, 0, 0, 0],
        queryText: 'Turbulence',
        topK: 4,
        includeDiagnostics: true,
        rerank: {
          enabled: false,
          llmFallbackEnabled: true,
          topN: 4,
          llmFallbackConfig: {
            baseUrl: 'http://127.0.0.1:11434/v1',
            apiKey: 'local',
            model: 'qwen-test',
          },
        },
      },
      {
        chatRequestImpl: async () => JSON.stringify({
          ordered_ids: ['cite-hub', 'ms-0', 'ms-1', 'filler-16'],
        }),
      },
    );
    assert.equal(llmDiag.rerankMode, 'llm-listwise');
    assert.equal(llmDiag.rerankModel, 'qwen-test');
    assert.equal(llmDiag.results[0].chunkId, 'cite-hub');
    assert.equal(llmDiag.results[0].rerankRank, 1);
    assert.equal(llmDiag.autoMergedCount, 1);
    assert.equal(llmDiag.xrefAddedCount, 4);

    // Mode 3: Error -> seamless RRF fallback (never throws!).
    const fallbackDiag = await store.retrieveDocumentChunksWithRerank(
      {
        documentKey: 'doc-pipeline',
        sourceType: 'mineru-markdown',
        embeddingModelKey: 'embed-v1',
        queryEmbedding: [1, 0, 0, 0],
        queryText: 'Turbulence',
        topK: 4,
        includeDiagnostics: true,
        rerank: {
          enabled: true,
          provider: 'siliconflow',
          model: 'Qwen/Qwen3-Reranker-4B',
          apiKey: 'sk-test',
          llmFallbackEnabled: false,
          topN: 4,
        },
      },
      {
        fetchImpl: (async () => ({
          ok: false,
          status: 503,
          async text() {
            return 'Service Unavailable';
          },
        })) as unknown as typeof fetch,
      },
    );
    assert.equal(fallbackDiag.rerankMode, 'rrf-fallback');
    assert.match(String(fallbackDiag.rerankFallbackReason), /503|RERANK_HTTP_ERROR/);
    assert.ok(fallbackDiag.results.length >= 4);
  } finally {
    store.close();
    cleanupTempDir(dir);
  }
});

// ---------------------------------------------------------------------------
// 5. ADR-0003 excludedDocumentKeys enforcement across vector, FTS, exact,
//    rerank, 1-hop xref, and auto-merge
// ---------------------------------------------------------------------------

test('ADR-0003 excludedDocumentKeys blocks paused papers across vector, FTS, exact, rerank, xref, and auto-merge', async () => {
  const dir = makeTempDir('adr0003-exclusion');
  const dbPath = path.join(dir, 'paperquay-rag.sqlite');
  const store = createRagStore({ ragDatabasePath: dbPath }, { deferVectorBackfill: true });

  try {
    store.indexDocument({
      documentKey: 'native-library:paper-paused',
      title: 'Paused Paper',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-paused',
      embeddingModelKey: 'embed-v1',
      totalChunkCount: 3,
      chunks: [
        {
          chunkId: 'paused-0',
          chunkIndex: 0,
          pageIndex: 0,
          sectionId: 'sec-p',
          sectionPath: ['Chapter 1', 'Paused'],
          text: 'Vortex ring state analysis cites Eq. (4.1) in paused paper.',
          embedding: [1, 0, 0, 0],
        },
        {
          chunkId: 'paused-1',
          chunkIndex: 1,
          pageIndex: 0,
          sectionId: 'sec-p',
          sectionPath: ['Chapter 1', 'Paused'],
          text: 'Vortex ring state continuation in paused paper.',
          embedding: [0.99, 0.01, 0, 0],
        },
        {
          chunkId: 'paused-eq',
          chunkIndex: 2,
          pageIndex: 1,
          sectionId: 'sec-eq',
          sectionPath: ['Chapter 1', 'Equations'],
          text: 'Paused equation: v_i = 0.5 v_h \\tag{4.1}',
          embedding: [0.98, 0.02, 0, 0],
        },
      ],
    });

    store.indexDocument({
      documentKey: 'paper-active',
      title: 'Active Paper',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-active',
      embeddingModelKey: 'embed-v1',
      totalChunkCount: 2,
      chunks: [
        {
          chunkId: 'act-0',
          chunkIndex: 0,
          pageIndex: 0,
          sectionId: 'sec-a',
          sectionPath: ['Chapter 1', 'Active'],
          text: 'Vortex ring state analysis cites Eq. (4.1) in active paper.',
          embedding: [0.6, 0.8, 0, 0],
        },
        {
          chunkId: 'act-eq',
          chunkIndex: 1,
          pageIndex: 1,
          sectionId: 'sec-a-eq',
          sectionPath: ['Chapter 1', 'Equations'],
          text: 'Active equation: v_i = 0.7 v_h \\tag{4.1}',
          embedding: [0.1, 0.9, 0, 0],
        },
      ],
    });

    const excluded = ['paper-paused'];

    const db = openVecDb(dbPath, true);
    try {
      const vecStandard = searchVectorChunks(db, {
        queryVector: [1, 0, 0, 0],
        dimension: 4,
        limit: 10,
        modelKey: 'embed-v1',
        excludedDocumentKeys: excluded,
      });
      assert.ok(vecStandard.every((r: any) => !String(r.documentKey).includes('paper-paused')));

      const vecRange = searchVectorChunks(db, {
        queryVector: [1, 0, 0, 0],
        dimension: 4,
        limit: 10,
        modelKey: 'embed-v1',
        pageStart: 0,
        pageEnd: 5,
        excludedDocumentKeys: excluded,
      });
      assert.ok(vecRange.every((r: any) => !String(r.documentKey).includes('paper-paused')));

      const ftsRes = searchFtsChunks(db, {
        queryText: 'Vortex ring state',
        readyMode: 'index',
        limit: 10,
        excludedDocumentKeys: excluded,
      });
      assert.ok(ftsRes.rows.every((r: any) => !String(r.documentKey).includes('paper-paused')));

      const exactRes = searchExactSignalChunks(db, {
        queryText: 'Eq. (4.1)',
        documentKeys: ['native-library:paper-paused', 'paper-active'],
        readyMode: 'index',
        limit: 10,
        excludedDocumentKeys: excluded,
      });
      assert.ok(exactRes.length > 0);
      assert.ok(exactRes.every((r: any) => !String(r.documentKey).includes('paper-paused')));

      // Full rerank + xref + auto-merge pipeline must never leak excluded paper.
      const rerankDiag = await retrieveDocumentChunksWithRerank(
        db,
        {
          queryText: 'Vortex ring state Eq. (4.1)',
          queryEmbedding: [1, 0, 0, 0],
          embeddingModelKey: 'embed-v1',
          topK: 6,
          excludedDocumentKeys: excluded,
          includeDiagnostics: true,
          rerank: {
            enabled: true,
            provider: 'custom',
            baseUrl: 'http://127.0.0.1:9/v1/rerank',
            model: 'm',
            apiKey: 'k',
            topN: 6,
          },
        },
        true,
        {
          fetchImpl: (async (_url: any, init: any) => {
            const parsed = JSON.parse(String(init?.body ?? '{}'));
            return {
              ok: true,
              status: 200,
              async text() {
                return JSON.stringify({
                  results: (parsed.documents ?? []).map((_: any, idx: number) => ({
                    index: idx,
                    relevance_score: 1 - idx * 0.1,
                  })),
                });
              },
            } as Response;
          }) as typeof fetch,
        },
      );
      assert.ok(rerankDiag.results.length > 0);
      assert.ok(rerankDiag.results.every((r: any) => !String(r.documentKey).includes('paper-paused')));

      // Direct expandPostRerankContext defense-in-depth blocks excluded chunks, auto-merge, and xrefs.
      const directExpanded = expandPostRerankContext(db, {
        chunks: [
          { documentKey: 'native-library:paper-paused', sourceType: 'mineru-markdown', chunkId: 'paused-0', text: 'x', sectionId: 'sec-p' },
          { documentKey: 'native-library:paper-paused', sourceType: 'mineru-markdown', chunkId: 'paused-1', text: 'y', sectionId: 'sec-p' },
          { documentKey: 'paper-active', sourceType: 'mineru-markdown', chunkId: 'act-0', text: 'Vortex ring state analysis cites Eq. (4.1) in active paper.', sectionId: 'sec-a' },
        ],
        excludedDocumentKeys: excluded,
      });
      assert.ok(directExpanded.results.every((r: any) => !String(r.documentKey).includes('paper-paused')));
      assert.equal(directExpanded.autoMergedCount, 0);
      assert.ok(directExpanded.results.some((r: any) => r.chunkId === 'act-eq' && r.xrefExpanded === true));
    } finally {
      db.close();
    }
  } finally {
    store.close();
    cleanupTempDir(dir);
  }
});

// ---------------------------------------------------------------------------
// 6. ragWorkerHost real worker-thread round-trip: rerank (with enc:v2: secret
//    decryption), range filters, xref expansion, and getFtsRebuildStatus
// ---------------------------------------------------------------------------

test('ragWorkerHost executes async rerank (resolving enc:v2: key), range filters, xref expansion, and getFtsRebuildStatus across real worker threads', async () => {
  const dir = makeTempDir('worker-roundtrip');
  const dataDir = path.join(dir, 'data');
  const appPaths = {
    dataDir,
    configPath: path.join(dataDir, '.settings', 'paperquay.config.json'),
    ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite'),
  };
  mkdirSync(path.dirname(appPaths.configPath), { recursive: true });

  // Encrypt rerankApiKey via enc:v2: inside isolated temp dir.
  const settingsStore = createAppSettingsStore({ appPaths });
  settingsStore.patch({
    rerankEnabled: true,
    rerankProvider: 'custom',
    rerankModel: 'worker-reranker-v1',
    rerankTopN: 4,
  });
  settingsStore.patchSecrets({ rerankApiKey: 'sk-worker-enc-v2-secret' });

  // Start local loopback HTTP server simulating /v1/rerank.
  const receivedHeaders: Array<string | undefined> = [];
  const server = createServer((req, res) => {
    receivedHeaders.push(req.headers.authorization);
    const bodyChunks: Buffer[] = [];
    req.on('data', (chunk) => bodyChunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      const payload = JSON.parse(Buffer.concat(bodyChunks).toString('utf8'));
      const docs: string[] = Array.isArray(payload.documents) ? payload.documents : [];
      // Reverse preference so the target chunk on page 22 rises to rank 1.
      const results = docs.map((docText, index) => ({
        index,
        relevance_score: docText.includes('Eq. (8.5)') ? 0.98 : 0.4 - index * 0.01,
      }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ results }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as import('node:net').AddressInfo;
  const rerankBaseUrl = `http://127.0.0.1:${address.port}/v1/rerank`;

  const workerStore = createRagWorkerStore(appPaths, { deferVectorBackfill: true });
  try {
    const ftsStatus = await workerStore.getFtsRebuildStatus();
    assert.equal(ftsStatus.pending, false);
    assert.equal(ftsStatus.version, ftsStatus.targetVersion);

    await workerStore.indexDocument({
      documentKey: 'worker-book',
      title: 'Worker Book',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-wb',
      embeddingModelKey: 'embed-v1',
      totalChunkCount: 4,
      chunks: [
        {
          chunkId: 'wb-early',
          chunkIndex: 0,
          pageIndex: 1,
          sectionId: 'sec-1',
          sectionPath: ['Chapter 1', 'Intro'],
          text: 'Early page discussing rotor dynamics.',
          embedding: [1, 0, 0, 0],
        },
        {
          chunkId: 'wb-range-1',
          chunkIndex: 1,
          pageIndex: 20,
          sectionId: 'sec-8',
          sectionPath: ['Chapter 8', '8.2 Flutter'],
          text: 'Page 20 discusses general aeroelastic flutter onset.',
          embedding: [0.9, 0.4358899, 0, 0],
        },
        {
          chunkId: 'wb-range-2',
          chunkIndex: 2,
          pageIndex: 22,
          sectionId: 'sec-8',
          sectionPath: ['Chapter 8', '8.2 Flutter'],
          text: 'Page 22 proves flutter stability using Eq. (8.5) in detail.',
          embedding: [0.6, 0.8, 0, 0],
        },
        {
          chunkId: 'wb-eq-85',
          chunkIndex: 3,
          pageIndex: 45,
          sectionId: 'sec-app',
          sectionPath: ['Appendix', 'Equations'],
          text: 'Flutter determinant condition: \\det(K - \\omega^2 M) = 0 \\tag{8.5}',
          embedding: [0, 0, 0, 1],
        },
      ],
    });

    // Call retrieveDocumentChunks over real worker thread with range filter + rerank (omitting apiKey!).
    const diag = await workerStore.retrieveDocumentChunks({
      documentKey: 'worker-book',
      sourceType: 'mineru-markdown',
      embeddingModelKey: 'embed-v1',
      queryEmbedding: [1, 0, 0, 0],
      queryText: 'aeroelastic flutter',
      pageStart: 19,
      pageEnd: 25,
      topK: 4,
      includeDiagnostics: true,
      enableAutoMerge: false,
      enableXrefExpansion: true,
      rerank: {
        enabled: true,
        provider: 'custom',
        baseUrl: rerankBaseUrl,
        model: 'worker-reranker-v1',
        topN: 4,
      },
    });

    assert.equal(receivedHeaders.length, 1);
    assert.equal(receivedHeaders[0], 'Bearer sk-worker-enc-v2-secret', 'worker must decrypt enc:v2: rerankApiKey');
    assert.equal(diag.rangeFiltered, true);
    assert.equal(diag.rerankMode, 'http-api');
    assert.equal(diag.rerankModel, 'worker-reranker-v1');
    assert.equal(diag.results[0].chunkId, 'wb-range-2', 'reranker must promote wb-range-2 to rank 1');
    assert.equal(diag.results[0].rerankRank, 1);
    assert.equal(diag.results[0].rerankScore, 0.98);
    // Out-of-range page 1 must NOT leak into range-filtered ranked hits!
    assert.equal(diag.results.some((r: any) => r.chunkId === 'wb-early'), false);
    // 1-hop xref from wb-range-2 must expand Eq. (8.5) from page 45 AFTER reranking!
    assert.equal(diag.xrefAddedCount, 1);
    const xrefHit = diag.results.find((r: any) => r.chunkId === 'wb-eq-85');
    assert.ok(xrefHit);
    assert.equal(xrefHit.xrefExpanded, true);
    assert.equal(xrefHit.xrefTargetKind, 'equation');
    assert.equal(xrefHit.xrefTargetLabel, '8.5');
    assert.equal(xrefHit.xrefSourceChunkId, 'wb-range-2');
  } finally {
    await workerStore.close({ timeoutMs: 3000 });
    server.close();
    cleanupTempDir(dir);
  }
});

// ---------------------------------------------------------------------------
// 7. Post-rerank token caps (1,200 tok xref & auto-merge) + missing xref table guard
// ---------------------------------------------------------------------------

test('expandPostRerankContext enforces 1,200-token caps for xref and >50% auto-merge and guards missing rag_chunk_xrefs table', () => {
  const dir = makeTempDir('post-rerank-caps');
  const dbPath = path.join(dir, 'paperquay-rag.sqlite');
  const store = createRagStore({ ragDatabasePath: dbPath }, { deferVectorBackfill: true });

  try {
    // ~450 tokens per chunk so 3 chunks exceed 1,200 tokens, while 2 chunks fit (~900 tokens <= 1,200).
    const chunkBody450 = 'Aerodynamic blade vortex interaction pressure fluctuation analysis in descending flight. '.repeat(18);
    assert.ok(estimateTextTokens(chunkBody450) > 400 && estimateTextTokens(chunkBody450) < 550);

    store.indexDocument({
      documentKey: 'cap-doc',
      title: 'Cap Test',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-cap',
      embeddingModelKey: 'embed-v1',
      totalChunkCount: 7,
      chunks: [
        // Subsection with 3 chunks (~1,350 tok > 1,200), 2/3 hits (>50%) -> merges 2 chunks <= 1,200 tok!
        { chunkId: 'sec-m0', chunkIndex: 0, pageIndex: 1, blockId: 'b0', sectionId: 'sec-ratio', sectionPath: ['Ch 2', '2.1 Ratio'], text: `Part A: ${chunkBody450}`, embedding: [1, 0, 0, 0] },
        { chunkId: 'sec-m1', chunkIndex: 1, pageIndex: 1, blockId: 'b1', sectionId: 'sec-ratio', sectionPath: ['Ch 2', '2.1 Ratio'], text: `Part B: ${chunkBody450}`, embedding: [0.9, 0.1, 0, 0] },
        { chunkId: 'sec-m2', chunkIndex: 2, pageIndex: 2, blockId: 'b2', sectionId: 'sec-ratio', sectionPath: ['Ch 2', '2.1 Ratio'], text: `Part C: ${chunkBody450}`, embedding: [0.1, 0.9, 0, 0] },
        // Citing chunk referencing 3 large equations (~450 tok each -> 3 * 450 = 1350 > 1200 -> caps at 2 items <= 1200 tok!)
        { chunkId: 'cap-cite', chunkIndex: 3, pageIndex: 5, blockId: 'b3', sectionId: 'sec-cite', sectionPath: ['Ch 3'], text: 'See Eq. (1.1), Eq. (1.2), and Eq. (1.3).', embedding: [0.8, 0.2, 0, 0] },
        { chunkId: 'cap-eq1', chunkIndex: 4, pageIndex: 6, blockId: 'b4', sectionId: 'sec-e1', text: `F = ma \\tag{1.1}\n${chunkBody450}`, embedding: [0, 0, 0, 1] },
        { chunkId: 'cap-eq2', chunkIndex: 5, pageIndex: 7, blockId: 'b5', sectionId: 'sec-e2', text: `E = mc^2 \\tag{1.2}\n${chunkBody450}`, embedding: [0, 0, 0, 1] },
        { chunkId: 'cap-eq3', chunkIndex: 6, pageIndex: 8, blockId: 'b6', sectionId: 'sec-e3', text: `p = \\rho R T \\tag{1.3}\n${chunkBody450}`, embedding: [0, 0, 0, 1] },
      ],
    });

    const expanded = store.expandPostRerankContext({
      chunks: [
        { documentKey: 'cap-doc', sourceType: 'mineru-markdown', chunkId: 'sec-m0', pageIndex: 1, blockId: 'b0', sectionId: 'sec-ratio', text: `Part A: ${chunkBody450}`, score: 0.1 },
        { documentKey: 'cap-doc', sourceType: 'mineru-markdown', chunkId: 'sec-m1', pageIndex: 1, blockId: 'b1', sectionId: 'sec-ratio', text: `Part B: ${chunkBody450}`, score: 0.2 },
        { documentKey: 'cap-doc', sourceType: 'mineru-markdown', chunkId: 'cap-cite', pageIndex: 5, blockId: 'b3', sectionId: 'sec-cite', text: 'See Eq. (1.1), Eq. (1.2), and Eq. (1.3).', score: 0.3 },
      ],
    });

    assert.equal(expanded.autoMergedCount, 1);
    const merged = expanded.results.find((r: any) => r.autoMerged === true);
    assert.ok(merged);
    assert.deepEqual(merged.mergedChunkIds, ['sec-m0', 'sec-m1']);
    assert.ok(estimateTextTokens(merged.text) <= 1200, 'auto-merged passage must stay <= 1200 tokens');

    assert.equal(expanded.xrefAddedCount, 2, '1,200-token xref cap must stop at 2 large items instead of exceeding budget');
    assert.ok(expanded.xrefTokensUsed <= 1200);

    // Table-existence guard: legacy DB without rag_chunk_xrefs never throws.
    const noXrefPath = path.join(dir, 'no-xref.sqlite');
    const legacyDb = new DatabaseSync(noXrefPath);
    legacyDb.exec(`
      CREATE TABLE rag_chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        document_key TEXT NOT NULL,
        source_type TEXT NOT NULL,
        chunk_id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        page_index INTEGER,
        block_id TEXT,
        text TEXT NOT NULL
      );
      INSERT INTO rag_chunks (document_key, source_type, chunk_id, chunk_index, page_index, text)
      VALUES ('old-doc', 'pdf-text', 'old-0', 0, 0, 'See Eq. (1.1) for details.');
    `);
    try {
      const safeExpanded = expandPostRerankContext(legacyDb, {
        chunks: [{ documentKey: 'old-doc', sourceType: 'pdf-text', chunkId: 'old-0', text: 'See Eq. (1.1) for details.' }],
      });
      assert.equal(safeExpanded.xrefAddedCount, 0);
      assert.equal(safeExpanded.autoMergedCount, 0);
      assert.equal(safeExpanded.results.length, 1);
    } finally {
      legacyDb.close();
    }
  } finally {
    store.close();
    cleanupTempDir(dir);
  }
});
