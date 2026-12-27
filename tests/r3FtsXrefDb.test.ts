import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const sqliteVec = require('sqlite-vec');
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { createRagStore } = require('../electron/backend/ragStore.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const {
  CJK_FTS_NORM_VERSION,
  buildBigramEdgeFtsQueryTokens,
  extractXrefDefinitions,
  extractXrefMentions,
  formatBigramEdgeFtsPhrase,
  normalizeBodyForFts,
  normalizeSectionPathForFts,
  tokenizeCjkBigramEdge,
} = require('../src/shared/cjkFtsTokenizer.cjs');
const {
  buildFtsMatchQuery,
  buildLayeredFtsMatchQueries,
  extractFormulaNumbers,
} = require('../src/shared/ragQueryUtils.cjs');
const {
  FTS_NORM_VERSION,
  createSchema,
  drainBackgroundFtsRebuild,
  existingFtsSchema,
  getFtsRebuildStatus,
  initializeFtsSchema,
  scheduleBackgroundFtsRebuild,
  stepBackgroundFtsRebuild,
} = require('../electron/backend/rag/schema.cjs');
const {
  computeDetailedStorageStats,
  pruneOrphanRagIndexes,
} = require('../electron/backend/rag/indexing.cjs');
const {
  createStorageGovernanceCommands,
  normalizeRagAuditSection,
  readRagChunkXrefCountSafe,
} = require('../electron/backend/storageGovernanceCommands.cjs');

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), `paperquay-r3-${prefix}-`));
}

function cleanupTempDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
  } catch {
    // Windows may briefly hold SQLite handles after close.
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
// 1. Pure-JS cjkFtsTokenizer.cjs contract & app_bigram_edge behavior
// ---------------------------------------------------------------------------

test('cjkFtsTokenizer.cjs has zero require() calls and implements app_bigram_edge + dual normalizers accurately', () => {
  const src = readFileSync(path.resolve('src/shared/cjkFtsTokenizer.cjs'), 'utf8');
  assert.doesNotMatch(src, /\brequire\s*\(/, 'cjkFtsTokenizer.cjs must have ZERO require() calls');
  assert.equal(CJK_FTS_NORM_VERSION, 'v3-dual-bigram-edge-1');
  assert.equal(FTS_NORM_VERSION, CJK_FTS_NORM_VERSION);

  // Exact app_bigram_edge output for 1-char, 2-char, 3-char, and mixed runs.
  assert.equal(tokenizeCjkBigramEdge('熵'), '熵');
  assert.equal(tokenizeCjkBigramEdge('湍流'), '湍 湍流 流');
  assert.equal(tokenizeCjkBigramEdge('边界层'), '边 边界 界层 层');
  assert.equal(tokenizeCjkBigramEdge('第3章 边界层 湍流 模型 推导'), '第 3 章 边 边界 界层 层 湍 湍流 流 模 模型 型 推 推导 导');
  assert.equal(tokenizeCjkBigramEdge('边界层Re_c模型'), '边 边界 界层 层 Re_c 模 模型 型');
  // CJK Extension A (U+3400..U+4DBF) and CJK Compatibility Ideographs (U+F900..U+FAFF).
  assert.equal(tokenizeCjkBigramEdge('\u3400\u3401'), '\u3400 \u3400\u3401 \u3401');
  assert.equal(tokenizeCjkBigramEdge('\uF900\uF901'), '\uF900 \uF900\uF901 \uF901');
  // Pure ASCII & LaTeX identifiers stay cleanly intact.
  assert.equal(tokenizeCjkBigramEdge('C _{m} = -0.5 \\sin(\\alpha), \\tag{6}'), 'C _{m} = -0.5 \\sin(\\alpha), \\tag{6}');

  // normalizeBodyForFts strips [Paper: ... | Section: ...] header and normalizes ligatures / math alphanumerics.
  assert.equal(
    normalizeBodyForFts('[Paper: Rotor Textbook | Section: 第3章 > 边界层]\nThe ﬁnd 𝐂oefficient 湍流 soft\u00ADware.'),
    'The find Coefficient 湍 湍流 流 software.',
  );

  // normalizeSectionPathForFts accepts JSON array string, string array, and '>' / '/' delimited strings.
  assert.equal(normalizeSectionPathForFts('["第3章", "3.2 边界层"]'), '第 3 章 3.2 边 边界 界层 层');
  assert.equal(normalizeSectionPathForFts(['Chapter 3', '湍流模型']), 'Chapter 3 湍 湍流 流模 模型 型');
  assert.equal(normalizeSectionPathForFts('第3章 > 边界层 / 湍流'), '第 3 章 边 边界 界层 层 湍 湍流 流');
  assert.equal(normalizeSectionPathForFts('[]'), '');
  assert.equal(normalizeSectionPathForFts(null), '');

  // Query token builder emits adjacent bigrams (no edge unigrams for len>=2 so substring matches work).
  assert.deepEqual(buildBigramEdgeFtsQueryTokens('熵'), ['熵']);
  assert.deepEqual(buildBigramEdgeFtsQueryTokens('湍流'), ['湍流']);
  assert.deepEqual(buildBigramEdgeFtsQueryTokens('边界层'), ['边界', '界层']);
  assert.deepEqual(buildBigramEdgeFtsQueryTokens('第3章'), ['第', '3', '章']);
  assert.deepEqual(buildBigramEdgeFtsQueryTokens('MTOW'), ['MTOW']);
  assert.equal(formatBigramEdgeFtsPhrase('边界层'), '边界 界层');
});

// ---------------------------------------------------------------------------
// 2. ragQueryUtils.cjs: 2-char Chinese FTS queries + layered queries + formulas
// ---------------------------------------------------------------------------

test('buildFtsMatchQuery emits 2-char CJK terms, buildLayeredFtsMatchQueries layers >4 core terms, and formula extraction stays intact', () => {
  // 2-char Chinese core terms must NOT be dropped.
  for (const term of ['湍流', '旋翼', '阻尼', '模型']) {
    assert.equal(buildFtsMatchQuery(term), `"${term}"`, `expected 2-char term ${term} in FTS query`);
  }
  assert.equal(buildFtsMatchQuery('熵'), '"熵"');

  // Mixed long Chinese query from plan §2.2 R-3 / §5.3.
  const q5 = '第3章 边界层 湍流 模型 推导';
  const broad5 = buildFtsMatchQuery(q5);
  assert.match(broad5, /"第 3 章"/);
  assert.match(broad5, /"边界 界层"/);
  assert.match(broad5, /"湍流"/);
  assert.match(broad5, /"模型"/);
  assert.match(broad5, /"推导"/);

  // > 4 core terms -> [strictQuery (AND), broadQuery (OR)].
  const layered5 = buildLayeredFtsMatchQueries(q5);
  assert.equal(layered5.length, 2, 'queries with >4 core terms must emit [strict, broad]');
  assert.equal(layered5[0], '"第 3 章" AND "边界 界层" AND "湍流" AND "模型" AND "推导"');
  assert.equal(layered5[1], broad5);

  // English >4 core terms also yields [strict, broad].
  const layeredEn = buildLayeredFtsMatchQueries('turbulent boundary layer hover rotor wake');
  assert.equal(layeredEn.length, 2);
  assert.equal(
    layeredEn[0],
    '"turbulent" AND "boundary" AND "layer" AND "hover" AND "rotor" AND "wake"',
  );
  assert.equal(
    layeredEn[1],
    '"turbulent" OR "boundary" OR "layer" OR "hover" OR "rotor" OR "wake"',
  );

  // <= 4 core terms -> single-element array.
  const layeredShort = buildLayeredFtsMatchQueries('边界层 湍流 模型');
  assert.equal(layeredShort.length, 1);
  assert.equal(layeredShort[0], buildFtsMatchQuery('边界层 湍流 模型'));

  // Single 6-char CJK compound is 1 core term (<= 4), not 5 core terms.
  const layeredCompound = buildLayeredFtsMatchQueries('收敛速度分析');
  assert.equal(layeredCompound.length, 1);

  // Empty / stopword-only returns [].
  assert.deepEqual(buildLayeredFtsMatchQueries(''), []);
  assert.deepEqual(buildLayeredFtsMatchQueries('的 了 吗'), []);

  // Existing ASCII & formula behaviors preserved.
  assert.equal(buildFtsMatchQuery('MTOW OR "lift-to-drag"'), '"MTOW" OR "lift" OR "drag"');
  assert.deepEqual(extractFormulaNumbers('由式(3.2.1)、Eq. (12.104)、(A.12) 与式(B-4) 可得'), [
    '3.2.1',
    '12.104',
    'A.12',
    'B-4',
  ]);
  assert.deepEqual(extractFormulaNumbers('Smith et al. (2024)'), []);
});

// ---------------------------------------------------------------------------
// 3. Dual-column rag_chunks_fts(body, section_path) + 2-char CJK recall + header stripping
// ---------------------------------------------------------------------------

test('dual-column rag_chunks_fts(body, section_path) recalls 2-char Chinese terms in late chapters, strips paper titles, and weights body > section_path', () => {
  const dir = makeTempDir('dual-fts');
  const dbPath = path.join(dir, 'paperquay-rag.sqlite');
  const store = createRagStore({ ragDatabasePath: dbPath }, { deferVectorBackfill: true });

  try {
    // Empty fresh DB initializes straight to current v3 dual-column with pending: false.
    const checkDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const info = existingFtsSchema(checkDb);
      assert.equal(info.exists, true);
      assert.equal(info.tokenizer, 'unicode61');
      assert.equal(info.isDualColumn, true);
      assert.equal(info.isCurrentDualBigram, true);
      assert.deepEqual(info.columns, ['body', 'section_path']);
      const rebuildStatus = getFtsRebuildStatus(checkDb);
      assert.equal(rebuildStatus.pending, false);
      assert.equal(rebuildStatus.version, FTS_NORM_VERSION);
    } finally {
      checkDb.close();
    }

    // Build 220 chunks (> old LIKE LIMIT 200 cap) where target 2-char terms appear in late chapters.
    const chunks = Array.from({ length: 220 }, (_, idx) => {
      if (idx === 190) {
        return {
          chunkId: 'late-sec-hit',
          chunkIndex: idx,
          pageIndex: 40,
          sectionId: 'sec-3-2',
          sectionPath: ['第3章', '3.2 边界层 湍流 模型'],
          text: '[Paper: SecretOnlyHeaderTitle | Section: 第3章 > 3.2 边界层 湍流 模型]\n该工况下通过实验测量验证了气动特性变化规律。',
          embedding: [0, 1, 0, 0],
        };
      }
      if (idx === 205) {
        return {
          chunkId: 'late-body-hit',
          chunkIndex: idx,
          pageIndex: 45,
          sectionId: 'sec-3-3',
          sectionPath: ['第3章', '3.3 理论分析'],
          text: '[Paper: SecretOnlyHeaderTitle | Section: 第3章 > 3.3 理论分析]\n本节围绕边界层湍流模型与旋翼阻尼展开详细推导，给出闭式解析解。',
          embedding: [0, 1, 0, 0],
        };
      }
      return {
        chunkId: `filler-${idx}`,
        chunkIndex: idx,
        pageIndex: Math.floor(idx / 5),
        sectionId: 'sec-1',
        sectionPath: ['第1章', '绪论'],
        text: `[Paper: SecretOnlyHeaderTitle | Section: 第1章 > 绪论]\n常规背景介绍段落编号 ${idx}，讨论通用工程概念。`,
        embedding: [1, 0, 0, 0],
      };
    });

    store.indexDocument({
      documentKey: 'book-zh-500',
      title: 'SecretOnlyHeaderTitle',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-zh-500',
      embeddingModelKey: 'embed-v1',
      totalChunkCount: chunks.length,
      chunks,
    });

    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      // 1) Paper title in `[Paper: ...]` header must be stripped from both FTS columns.
      const headerHit = db
        .prepare('SELECT COUNT(*) AS n FROM rag_chunks_fts WHERE rag_chunks_fts MATCH ?')
        .get('"SecretOnlyHeaderTitle"') as { n: number };
      assert.equal(Number(headerHit.n), 0, 'Paper title in metadata header must not pollute FTS');

      // 2) All 4 two-character Chinese domain terms recall directly from FTS5 even past chunk #200!
      for (const term of ['湍流', '旋翼', '阻尼', '模型']) {
        const rows = db
          .prepare(`
            SELECT c.chunk_id AS chunkId, bm25(rag_chunks_fts, 1.0, 0.35) AS score
            FROM rag_chunks_fts
            JOIN rag_chunks c ON c.id = rag_chunks_fts.rowid
            WHERE rag_chunks_fts MATCH ?
            ORDER BY score ASC
          `)
          .all(buildFtsMatchQuery(term)) as Array<{ chunkId: string; score: number }>;
        assert.ok(rows.length >= 1, `2-char term "${term}" must match via FTS5`);
        assert.ok(
          rows.some((row) => row.chunkId === 'late-body-hit'),
          `expected late-body-hit for "${term}", got ${JSON.stringify(rows)}`,
        );
      }

      // 3) Dual-column ranking: body match (weight 1.0) ranks ahead of section_path-only match (weight 0.35),
      // while section_path-only match STILL recalls via FTS5!
      const dualRankRows = db
        .prepare(`
          SELECT c.chunk_id AS chunkId, bm25(rag_chunks_fts, 1.0, 0.35) AS score
          FROM rag_chunks_fts
          JOIN rag_chunks c ON c.id = rag_chunks_fts.rowid
          WHERE rag_chunks_fts MATCH ?
          ORDER BY score ASC
        `)
        .all(buildFtsMatchQuery('湍流')) as Array<{ chunkId: string; score: number }>;
      assert.deepEqual(
        dualRankRows.map((r) => r.chunkId),
        ['late-body-hit', 'late-sec-hit'],
        'body match must outrank section_path-only match under bm25(1.0, 0.35)',
      );
      assert.ok(dualRankRows[0].score < dualRankRows[1].score, 'lower BM25 means higher relevance in SQLite FTS5');

      // 4) Strict layered AND query matches cross-column (`section_path` has 第3章, `body` has 边界层 湍流 模型 推导)!
      const [strictQuery] = buildLayeredFtsMatchQueries('第3章 边界层 湍流 模型 推导');
      const strictRows = db
        .prepare(`
          SELECT c.chunk_id AS chunkId
          FROM rag_chunks_fts
          JOIN rag_chunks c ON c.id = rag_chunks_fts.rowid
          WHERE rag_chunks_fts MATCH ?
        `)
        .all(strictQuery) as Array<{ chunkId: string }>;
      assert.deepEqual(strictRows.map((r) => r.chunkId), ['late-body-hit']);
    } finally {
      db.close();
    }

    // 5) Phase 1 indexDocumentLexical also writes dual-column (body, section_path) immediately.
    store.indexDocumentLexical({
      documentKey: 'book-lex-dual',
      title: 'Lexical Dual Book',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-lex-dual',
      embeddingModelKey: 'embed-v1',
      totalChunkCount: 1,
      chunks: [{
        chunkId: 'lex-0',
        chunkIndex: 0,
        pageIndex: 0,
        sectionPath: ['第5章', '旋翼气动噪声'],
        text: '[Paper: LexicalHeaderSecret | Section: 第5章 > 旋翼气动噪声]\n该节讨论涡环状态下的阻尼特性。',
      }],
    });
    const lexCheckDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const secMatch = lexCheckDb
        .prepare(`
          SELECT c.chunk_id AS chunkId
          FROM rag_chunks_fts
          JOIN rag_chunks c ON c.id = rag_chunks_fts.rowid
          WHERE rag_chunks_fts MATCH 'section_path:"旋翼" AND body:"阻尼"'
        `)
        .all() as Array<{ chunkId: string }>;
      assert.deepEqual(secMatch.map((r) => r.chunkId), ['lex-0']);
    } finally {
      lexCheckDb.close();
    }
  } finally {
    store.close();
    cleanupTempDir(dir);
  }
});

// ---------------------------------------------------------------------------
// 4. Lossless non-blocking batched background FTS migration (>500 chunks)
// ---------------------------------------------------------------------------

test('legacy trigram single-column DB migrates to dual-column FTS in 500-chunk yielding batches with zero vector mutations', async () => {
  const dir = makeTempDir('bg-fts-migration');
  const dbPath = path.join(dir, 'paperquay-rag.sqlite');
  const totalChunks = 1150;

  // Seed a legacy v2 trigram DB with 1,150 chunks + float32 vectors in rag_vec_4.
  const seedDb = openVecDb(dbPath);
  let vectorChecksumBefore = '';
  try {
    createSchema(seedDb);
    seedDb.exec(`
      CREATE VIRTUAL TABLE rag_chunks_fts USING fts5(text, tokenize='trigram');
      CREATE TRIGGER rag_chunks_ad AFTER DELETE ON rag_chunks BEGIN
        DELETE FROM rag_chunks_fts WHERE rowid = old.id;
      END;
      CREATE VIRTUAL TABLE rag_vec_4 USING vec0(
        source_type TEXT partition key,
        document_key TEXT,
        embedding float[4] distance_metric=cosine,
        chunk_size=32
      );
      INSERT OR IGNORE INTO rag_vec_dimensions (dimension) VALUES (4);
      INSERT INTO rag_store_meta (key, value) VALUES ('fts_norm_version', 'v2');
      INSERT INTO rag_indexes VALUES (
        'legacy-book', 'mineru-markdown', 'Legacy Chinese Textbook', 'sig-legacy', 'embed-v1',
        4, ${totalChunks}, ${totalChunks}, ${totalChunks}, 1000, 'ready', NULL, NULL, NULL, NULL, 1000, 'mineru-chunks-v7', NULL, NULL
      );
    `);

    const insertChunk = seedDb.prepare(`
      INSERT INTO rag_chunks (
        document_key, source_type, chunk_id, chunk_index, page_index, text, section_path
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const insertOldFts = seedDb.prepare('INSERT INTO rag_chunks_fts(rowid, text) VALUES (?, ?)');
    const insertVec = seedDb.prepare(
      'INSERT INTO rag_vec_4 (rowid, source_type, document_key, embedding) VALUES (?, ?, ?, ?)',
    );

    seedDb.exec('BEGIN IMMEDIATE');
    for (let i = 0; i < totalChunks; i += 1) {
      const sectionPath = i === totalChunks - 1
        ? JSON.stringify(['第12章', '12.4 尾迹阻尼'])
        : JSON.stringify([`第${Math.floor(i / 100) + 1}章`, '常规内容']);
      const bodyText = i === totalChunks - 1
        ? '[Paper: LegacyTitle | Section: 第12章 > 12.4 尾迹阻尼]\n最终章分析旋翼湍流模型与阻尼特性。'
        : `[Paper: LegacyTitle]\n第 ${i} 段正文讨论常规流体力学背景。`;
      const info = insertChunk.run('legacy-book', 'mineru-markdown', `leg-${i}`, i, Math.floor(i / 4), bodyText, sectionPath);
      const rowId = Number(info.lastInsertRowid);
      insertOldFts.run(rowId, bodyText);
      const vec = new Float32Array([
        Math.cos(i * 0.01),
        Math.sin(i * 0.01),
        (i % 7) * 0.1,
        0.5,
      ]);
      insertVec.run(BigInt(rowId), 'mineru-markdown', 'legacy-book', vec);
    }
    seedDb.exec('COMMIT');

    const beforeVecs = seedDb
      .prepare('SELECT rowid, embedding FROM rag_vec_4 ORDER BY rowid ASC')
      .all() as Array<{ rowid: number; embedding: Uint8Array }>;
    assert.equal(beforeVecs.length, totalChunks);
    vectorChecksumBefore = beforeVecs
      .map((row) => `${row.rowid}:${Buffer.from(row.embedding).toString('hex')}`)
      .join('|');
  } finally {
    seedDb.close();
  }

  // Phase A: initializeFtsSchema recreates empty dual-column table immediately (fast DDL, pending=true, cursor=0).
  const migrateDb = openVecDb(dbPath);
  try {
    assert.equal(existingFtsSchema(migrateDb).tokenizer, 'trigram');
    assert.equal(existingFtsSchema(migrateDb).isDualColumn, false);

    const ok = initializeFtsSchema(migrateDb, { autoSchedule: false });
    assert.equal(ok, true);

    const afterInitSchema = existingFtsSchema(migrateDb);
    assert.equal(afterInitSchema.isCurrentDualBigram, true);
    assert.deepEqual(afterInitSchema.columns, ['body', 'section_path']);

    const initStatus = getFtsRebuildStatus(migrateDb);
    assert.equal(initStatus.pending, true);
    assert.equal(initStatus.cursor, 0);
    assert.equal(initStatus.processed, 0);
    assert.equal(initStatus.total, totalChunks);
    assert.notEqual(initStatus.version, FTS_NORM_VERSION);

    // Zero rows synchronously rebuilt during cold-start DDL!
    assert.equal(Number((migrateDb.prepare('SELECT COUNT(*) AS n FROM rag_chunks_fts').get() as any).n), 0);

    // Step 1 manually (500 chunks) to verify partial cursor persistence across reopen.
    const step1 = stepBackgroundFtsRebuild(migrateDb, { batchSize: 500 });
    assert.equal(step1.done, false);
    assert.equal(step1.processed, 500);
    assert.equal(step1.pending, true);
    assert.ok(step1.cursor > 0);
    assert.equal(Number((migrateDb.prepare('SELECT COUNT(*) AS n FROM rag_chunks_fts').get() as any).n), 500);
  } finally {
    migrateDb.close();
  }

  // Phase B: Reopen DB — initializeFtsSchema must preserve cursor (NOT wipe 500 already rebuilt rows!)
  // and scheduleBackgroundFtsRebuild yields to the event loop between remaining 500-chunk batches.
  const resumeDb = openVecDb(dbPath);
  try {
    assert.equal(initializeFtsSchema(resumeDb, { autoSchedule: false }), true);
    const resumedStatus = getFtsRebuildStatus(resumeDb);
    assert.equal(resumedStatus.pending, true);
    assert.equal(resumedStatus.processed, 500);
    assert.ok(resumedStatus.cursor > 0);

    let eventLoopTicksBetweenBatches = 0;
    const batchSizes: number[] = [];
    const tickProbe = setInterval(() => {
      eventLoopTicksBetweenBatches += 1;
    }, 1);

    const handle = scheduleBackgroundFtsRebuild(resumeDb, {
      batchSize: 500,
      yieldMs: 4,
      onBatch: (step: any) => {
        batchSizes.push(step.processed);
      },
    });
    assert.equal(handle.scheduled, true);
    const summary = await handle.promise;
    clearInterval(tickProbe);

    assert.equal(summary.done, true);
    assert.equal(summary.cancelled, false);
    assert.deepEqual(batchSizes, [500, 150], 'remaining 650 chunks must rebuild in [500, 150] batches');
    assert.ok(eventLoopTicksBetweenBatches >= 1, 'background rebuild must yield to event loop between batches');

    const finalStatus = getFtsRebuildStatus(resumeDb);
    assert.equal(finalStatus.pending, false);
    assert.equal(finalStatus.cursor, 0);
    assert.equal(finalStatus.total, totalChunks);
    assert.equal(finalStatus.processed, totalChunks);
    assert.equal(finalStatus.version, FTS_NORM_VERSION);

    assert.equal(Number((resumeDb.prepare('SELECT COUNT(*) AS n FROM rag_chunks_fts').get() as any).n), totalChunks);

    // Verify 2-char Chinese recall and section_path recall on chunk #1149 after lossless migration.
    const hitLast = resumeDb
      .prepare(`
        SELECT c.chunk_id AS chunkId
        FROM rag_chunks_fts
        JOIN rag_chunks c ON c.id = rag_chunks_fts.rowid
        WHERE rag_chunks_fts MATCH 'section_path:"尾迹" AND body:"湍流" AND body:"模型"'
      `)
      .all() as Array<{ chunkId: string }>;
    assert.deepEqual(hitLast.map((r) => r.chunkId), [`leg-${totalChunks - 1}`]);

    // Verify ZERO vectors in rag_vec_4 were touched or altered!
    const afterVecs = resumeDb
      .prepare('SELECT rowid, embedding FROM rag_vec_4 ORDER BY rowid ASC')
      .all() as Array<{ rowid: number; embedding: Uint8Array }>;
    assert.equal(afterVecs.length, totalChunks);
    const vectorChecksumAfter = afterVecs
      .map((row) => `${row.rowid}:${Buffer.from(row.embedding).toString('hex')}`)
      .join('|');
    assert.equal(vectorChecksumAfter, vectorChecksumBefore, 'FTS migration must not touch any vectors');

    // Re-running initializeFtsSchema on migrated DB is a fast no-op; drainBackgroundFtsRebuild is also a no-op.
    assert.equal(initializeFtsSchema(resumeDb), true);
    const drainNoop = drainBackgroundFtsRebuild(resumeDb);
    assert.equal(drainNoop.done, true);
    assert.equal(drainNoop.totalProcessed, 0);
  } finally {
    resumeDb.close();
    cleanupTempDir(dir);
  }
});

// ---------------------------------------------------------------------------
// 5. Phase 1 deterministic rag_chunk_xrefs extraction, persistence & cleanup
// ---------------------------------------------------------------------------

test('rag_chunk_xrefs extracts equations/tables/figures/sections deterministically, excludes self-loops, isolates docs, and cascades on delete/prune', () => {
  // Unit checks on pure extractors first.
  const eqDefs = extractXrefDefinitions('Governing law: u_t + u u_x = 0 \\tag{3.2.1}\nT = 2 \\rho A v_i^2, (A.12)');
  assert.deepEqual(
    eqDefs.map((d: any) => `${d.kind}:${d.label}`),
    ['equation:3.2.1', 'equation:A.12'],
  );

  // Prose mention "Table 7.4 shows..." must NOT be classified as a table definition.
  assert.deepEqual(
    extractXrefDefinitions('Table 7.4 shows that rotor drag drops by 12%.'),
    [],
  );
  assert.deepEqual(
    extractXrefDefinitions('表 2.1 给出了不同迎角下的升力系数。'),
    [],
  );
  assert.deepEqual(
    extractXrefDefinitions('Table 7.4: Aerodynamic drag breakdown across Mach numbers.').map((d: any) => `${d.kind}:${d.label}`),
    ['table:7.4'],
  );
  assert.deepEqual(
    extractXrefDefinitions('Fig. 12.2: Velocity profile in turbulent boundary layer.').map((d: any) => `${d.kind}:${d.label}`),
    ['figure:12.2'],
  );

  const mentions = extractXrefMentions(
    'As shown in Eq. (3.2.1), Equation (12.104), 式(A.12), 式(B-4), Table 7.4, Tab. A.2, Fig. 12.2, Figure S1, Sec. 3.2, and 第3.2.1节.',
  );
  const mentionKeys = new Set(mentions.map((m: any) => `${m.kind}:${m.label}`));
  for (const expected of [
    'equation:3.2.1',
    'equation:12.104',
    'equation:A.12',
    'equation:B-4',
    'table:7.4',
    'table:A.2',
    'figure:12.2',
    'figure:S1',
    'section:3.2',
    'section:3.2.1',
  ]) {
    assert.ok(mentionKeys.has(expected), `missing expected mention ${expected} in ${JSON.stringify([...mentionKeys])}`);
  }

  // End-to-end DB persistence across indexDocumentLexical, indexDocument, commitStagedRebuild,
  // removeDocumentIndex, and pruneOrphanRagIndexes.
  const dir = makeTempDir('xref-e2e');
  const dbPath = path.join(dir, 'paperquay-rag.sqlite');
  const store = createRagStore({ ragDatabasePath: dbPath }, { deferVectorBackfill: true });

  try {
    // Index doc A via Phase 1 indexDocumentLexical (ZERO vectors, ZERO LLM calls!).
    store.indexDocumentLexical({
      documentKey: 'paper_xref_a',
      title: 'Rotor Aerodynamics',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-xa-1',
      embeddingModelKey: 'embed-v1',
      totalChunkCount: 7,
      chunks: [
        {
          chunkId: 'def-sec-32',
          chunkIndex: 0,
          pageIndex: 10,
          sectionPath: ['Chapter 3', '3.2 Boundary Layer Theory'],
          text: '## 3.2 Boundary Layer Theory\nThis section develops momentum integral equations.',
        },
        {
          chunkId: 'def-eq-321',
          chunkIndex: 1,
          pageIndex: 11,
          sectionPath: ['Chapter 3', '3.2 Boundary Layer Theory'],
          text: 'Momentum balance:\n$$\\frac{\\partial u}{\\partial t} + u \\frac{\\partial u}{\\partial x} = 0 \\tag{3.2.1}$$\nSelf-reference check: Eq. (3.2.1) holds for inviscid flow.',
        },
        {
          chunkId: 'def-eq-12104',
          chunkIndex: 2,
          pageIndex: 52,
          sectionPath: ['Chapter 12', '12.3 Acoustics'],
          text: 'Far-field acoustic pressure is p\'(x,t) = \\frac{1}{4\\pi r} \\dot{F} (12.104)',
        },
        {
          chunkId: 'def-eq-a12',
          chunkIndex: 3,
          pageIndex: 90,
          sectionPath: ['Appendix A', 'A.1 Identities'],
          text: 'Appendix identity:\n\\label{eq:A.12}\n\\int_0^{2\\pi} \\cos^2(\\psi)\\,d\\psi = \\pi',
        },
        {
          chunkId: 'def-tab-74',
          chunkIndex: 4,
          pageIndex: 34,
          sectionPath: ['Chapter 7', '7.2 Experiments'],
          text: 'Table 7.4: Wind-tunnel rotor thrust and torque coefficients\n| Case | C_T | C_Q |\n| --- | --- | --- |\n| Hover | 0.008 | 0.0006 |',
        },
        {
          chunkId: 'def-fig-122',
          chunkIndex: 5,
          pageIndex: 55,
          sectionPath: ['Chapter 12', '12.4 Results'],
          text: 'Fig. 12.2: Comparison of predicted and measured hover noise directivity.',
        },
        {
          chunkId: 'src-citing',
          chunkIndex: 6,
          pageIndex: 60,
          sectionPath: ['Chapter 13', '13.1 Discussion'],
          text: 'Combining Eq. (3.2.1), Equation (12.104), and 式(A.12) with Table 7.4 and Fig. 12.2 confirms the Sec. 3.2 assumptions.',
        },
      ],
    });

    // Index a second document B with its own Eq. (3.2.1) to prove strict document isolation.
    store.indexDocument({
      documentKey: 'paper_xref_b',
      title: 'Other Paper',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-xb-1',
      embeddingModelKey: 'embed-v1',
      totalChunkCount: 2,
      chunks: [
        {
          chunkId: 'b-def',
          chunkIndex: 0,
          pageIndex: 0,
          text: 'Other paper law: E = mc^2 \\tag{3.2.1}',
          embedding: [1, 0, 0, 0],
        },
        {
          chunkId: 'b-cite',
          chunkIndex: 1,
          pageIndex: 1,
          text: 'See Eq. (3.2.1) and Table 7.4 (not defined in doc B).',
          embedding: [0, 1, 0, 0],
        },
      ],
    });

    const inspectDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      // Verify indexes exist on rag_chunk_xrefs.
      const idxNames = inspectDb
        .prepare("PRAGMA index_list('rag_chunk_xrefs')")
        .all()
        .map((r: any) => r.name);
      assert.ok(idxNames.includes('idx_rag_chunk_xrefs_src'));
      assert.ok(idxNames.includes('idx_rag_chunk_xrefs_target'));

      const xrefsA = inspectDb
        .prepare(`
          SELECT
            s.chunk_id AS srcChunkId,
            x.target_kind AS targetKind,
            x.target_label AS targetLabel,
            t.chunk_id AS targetChunkId,
            x.src_chunk_id AS srcRowId,
            x.target_chunk_id AS targetRowId
          FROM rag_chunk_xrefs x
          JOIN rag_chunks s ON s.id = x.src_chunk_id
          JOIN rag_chunks t ON t.id = x.target_chunk_id
          WHERE x.document_key = 'paper_xref_a' AND x.source_type = 'mineru-markdown'
          ORDER BY x.target_kind, x.target_label
        `)
        .all() as Array<any>;

      // Zero self-loops allowed (def-eq-321 cited Eq. (3.2.1) in its own body!).
      assert.ok(xrefsA.every((row) => row.srcRowId !== row.targetRowId), 'self-loops must be excluded');
      assert.equal(xrefsA.some((row) => row.srcChunkId === 'def-eq-321'), false);

      assert.deepEqual(
        xrefsA.map((row) => `${row.srcChunkId}->${row.targetKind}:${row.targetLabel}->${row.targetChunkId}`),
        [
          'src-citing->equation:12.104->def-eq-12104',
          'src-citing->equation:3.2.1->def-eq-321',
          'src-citing->equation:A.12->def-eq-a12',
          'src-citing->figure:12.2->def-fig-122',
          'src-citing->section:3.2->def-sec-32',
          'src-citing->table:7.4->def-tab-74',
        ],
      );

      // Document B must link ONLY to its own b-def (never cross-document to paper_xref_a's Table 7.4 or def-eq-321!).
      const xrefsB = inspectDb
        .prepare(`
          SELECT s.chunk_id AS srcChunkId, x.target_kind AS targetKind, x.target_label AS targetLabel, t.chunk_id AS targetChunkId
          FROM rag_chunk_xrefs x
          JOIN rag_chunks s ON s.id = x.src_chunk_id
          JOIN rag_chunks t ON t.id = x.target_chunk_id
          WHERE x.document_key = 'paper_xref_b'
        `)
        .all() as Array<any>;
      assert.deepEqual(
        xrefsB.map((row) => `${row.srcChunkId}->${row.targetKind}:${row.targetLabel}->${row.targetChunkId}`),
        ['b-cite->equation:3.2.1->b-def'],
      );
    } finally {
      inspectDb.close();
    }

    // Staged rebuild replaces stale xrefs atomically for paper_xref_b.
    store.prepareStagedRebuild({
      documentKey: 'paper_xref_b',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-xb-2',
      embeddingModelKey: 'embed-v1',
      extractorVersion: 'mineru-chunks-v7',
      totalChunkCount: 2,
    });
    store.stageEmbeddedChunks({
      documentKey: 'paper_xref_b',
      sourceType: 'mineru-markdown',
      chunks: [
        {
          chunkId: 'b2-def',
          chunkIndex: 0,
          pageIndex: 0,
          text: '表 7-4 试验工况参数\n| 工况 | 参数 |\n| --- | --- |\n| A | 1 |',
          embedding: [1, 0, 0, 0],
        },
        {
          chunkId: 'b2-cite',
          chunkIndex: 1,
          pageIndex: 1,
          text: '如表 7-4 所示，参数显著提升。',
          embedding: [0, 1, 0, 0],
        },
      ],
    });
    store.commitStagedRebuild({
      documentKey: 'paper_xref_b',
      title: 'Other Paper v2',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-xb-2',
      embeddingModelKey: 'embed-v1',
      extractorVersion: 'mineru-chunks-v7',
      totalChunkCount: 2,
      expectedChunkIds: ['b2-def', 'b2-cite'],
    });

    const afterRebuildDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rebuiltB = afterRebuildDb
        .prepare(`
          SELECT s.chunk_id AS srcChunkId, x.target_kind AS targetKind, x.target_label AS targetLabel, t.chunk_id AS targetChunkId
          FROM rag_chunk_xrefs x
          JOIN rag_chunks s ON s.id = x.src_chunk_id
          JOIN rag_chunks t ON t.id = x.target_chunk_id
          WHERE x.document_key = 'paper_xref_b'
        `)
        .all() as Array<any>;
      assert.deepEqual(
        rebuiltB.map((row) => `${row.srcChunkId}->${row.targetKind}:${row.targetLabel}->${row.targetChunkId}`),
        ['b2-cite->table:7-4->b2-def'],
      );
    } finally {
      afterRebuildDb.close();
    }

    // removeDocumentIndex atomically removes paper_xref_a xrefs while keeping paper_xref_b intact.
    const removed = store.removeDocumentIndex({ documentKey: 'paper_xref_a' });
    assert.equal(removed.removed, true);

    const afterRemoveDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(
        Number((afterRemoveDb.prepare("SELECT COUNT(*) AS n FROM rag_chunk_xrefs WHERE document_key = 'paper_xref_a'").get() as any).n),
        0,
      );
      assert.equal(
        Number((afterRemoveDb.prepare("SELECT COUNT(*) AS n FROM rag_chunk_xrefs WHERE document_key = 'paper_xref_b'").get() as any).n),
        1,
      );
    } finally {
      afterRemoveDb.close();
    }

    // pruneOrphanRagIndexes cleans orphan xrefs (including dangling xrefs with no rag_indexes row!).
    const rwDb = openVecDb(dbPath);
    try {
      rwDb.prepare(`
        INSERT INTO rag_chunk_xrefs (document_key, source_type, src_chunk_id, target_kind, target_label, target_chunk_id)
        VALUES ('paper_dangling_xref', 'mineru-markdown', 9991, 'equation', '1.1', 9992)
      `).run();

      const dryPrune = pruneOrphanRagIndexes(rwDb, { activePaperIds: [], dryRun: true });
      assert.equal(dryPrune.prunedXrefCount, 2);
      assert.ok(dryPrune.orphanPaperIds.includes('paper_xref_b'));
      assert.ok(dryPrune.orphanPaperIds.includes('paper_dangling_xref'));

      const realPrune = pruneOrphanRagIndexes(rwDb, { activePaperIds: [], dryRun: false });
      assert.equal(realPrune.prunedXrefCount, 2);
      assert.equal(Number((rwDb.prepare('SELECT COUNT(*) AS n FROM rag_chunk_xrefs').get() as any).n), 0);
    } finally {
      rwDb.close();
    }
  } finally {
    store.close();
    cleanupTempDir(dir);
  }
});

// ---------------------------------------------------------------------------
// 6. Storage governance stats for rag_chunk_xrefs + older-DB table guard
// ---------------------------------------------------------------------------

test('storageGovernanceCommands reports rag_chunk_xrefs row count & handles older DBs without rag_chunk_xrefs safely', async () => {
  const dir = makeTempDir('gov-xrefs');
  const appPaths = {
    dataDir: dir,
    configPath: path.join(dir, '.settings', 'paperquay.config.json'),
    mineruCacheDir: path.join(dir, '.mineru-cache'),
    remotePdfDownloadDir: path.join(dir, '.downloads', 'pdfs'),
    libraryPath: path.join(dir, 'paperquay-library.json'),
    libraryDatabasePath: path.join(dir, 'paperquay-library.sqlite'),
    ragDatabasePath: path.join(dir, 'paperquay-rag.sqlite'),
  };
  const libStore = createLibraryStore(appPaths);
  const ragStore = createRagStore(appPaths, { deferVectorBackfill: true });

  try {
    const lib = libStore.load();
    lib.papers.push({
      id: 'paper_live_gov',
      title: 'Live Gov Paper',
      titleZh: null, year: '2026', publication: null, doi: null, url: null,
      abstractText: null, keywords: [], importedAt: 1, updatedAt: 1, lastReadAt: null,
      readingProgress: 0, isFavorite: false, userNote: null, aiSummary: null, citation: null,
      source: 'local', sortOrder: 0, authors: [], tags: [], categoryIds: [], attachments: [],
    });
    libStore.save(lib);

    // Seed 1 live paper (2 xrefs) and 1 orphan paper (1 xref).
    ragStore.indexDocument({
      documentKey: 'paper_live_gov',
      title: 'Live Gov Paper',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-live-gov',
      embeddingModelKey: 'embed-v1',
      totalChunkCount: 3,
      chunks: [
        { chunkId: 'g-0', chunkIndex: 0, pageIndex: 0, text: 'F = ma \\tag{1.1}', embedding: [1, 0, 0, 0] },
        { chunkId: 'g-1', chunkIndex: 1, pageIndex: 1, text: 'Table 2.1: Parameters', embedding: [0, 1, 0, 0] },
        { chunkId: 'g-2', chunkIndex: 2, pageIndex: 2, text: 'See Eq. (1.1) and Table 2.1.', embedding: [0, 0, 1, 0] },
      ],
    });
    ragStore.indexDocument({
      documentKey: 'paper_orphan_gov',
      title: 'Orphan Gov Paper',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-orphan-gov',
      embeddingModelKey: 'embed-v1',
      totalChunkCount: 2,
      chunks: [
        { chunkId: 'o-0', chunkIndex: 0, pageIndex: 0, text: 'Fig. 3.1: Wake plot', embedding: [1, 0, 0, 0] },
        { chunkId: 'o-1', chunkIndex: 1, pageIndex: 1, text: 'As seen in Fig. 3.1, wake decays.', embedding: [0, 1, 0, 0] },
      ],
    });

    const govCmds = createStorageGovernanceCommands({
      appPaths,
      store: libStore,
      ragStore,
      pathPolicy: { isReadAllowed: () => true, isWriteAllowed: () => true, isApprovedPath: () => true },
    });

    const beforeAudit = await govCmds.storage_audit_summary({ topN: 10, includeTopPapers: true });
    assert.equal(beforeAudit.rag.available, true);
    assert.equal(beforeAudit.rag.xrefCount, 3, 'governance audit must include all live + orphan rag_chunk_xrefs rows');
    assert.ok(beforeAudit.rag.xrefBytes > 0);

    const reclaimRes = await govCmds.storage_reclaim({
      dryRun: false,
      actions: { orphanRag: true },
    });
    assert.equal((reclaimRes.actions.orphanRag as any).prunedXrefCount, 1);
    assert.equal(reclaimRes.auditAfter?.rag.xrefCount, 2, 'orphan xrefs must be reclaimed leaving 2 live xrefs');

    // Older DB without rag_chunk_xrefs table must never throw (table-existence guard).
    const olderDir = makeTempDir('older-no-xref');
    const olderDbPath = path.join(olderDir, 'older-rag.sqlite');
    const olderDb = new DatabaseSync(olderDbPath);
    try {
      olderDb.exec(`
        CREATE TABLE rag_indexes (
          document_key TEXT NOT NULL, source_type TEXT NOT NULL, title TEXT,
          source_signature TEXT NOT NULL, embedding_model_key TEXT NOT NULL,
          embedding_dimension INTEGER NOT NULL, total_chunk_count INTEGER NOT NULL,
          chunk_count INTEGER NOT NULL, indexed_chunk_count INTEGER NOT NULL,
          indexed_at INTEGER NOT NULL, status TEXT NOT NULL,
          PRIMARY KEY (document_key, source_type)
        );
        CREATE TABLE rag_chunks (
          id INTEGER PRIMARY KEY AUTOINCREMENT, document_key TEXT NOT NULL,
          source_type TEXT NOT NULL, chunk_id TEXT NOT NULL, chunk_index INTEGER NOT NULL,
          text TEXT NOT NULL
        );
        CREATE TABLE rag_vec_dimensions (dimension INTEGER PRIMARY KEY);
        CREATE TABLE rag_store_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      `);
      const olderStats = computeDetailedStorageStats(olderDb, olderDbPath, { activePaperIds: [] });
      assert.equal(olderStats.xrefCount, 0);
      assert.equal(olderStats.xrefBytes, 0);
      assert.equal(readRagChunkXrefCountSafe(olderDbPath), 0);
      const normalized = normalizeRagAuditSection(
        { fileBytes: 4096, walBytes: 0, totalBytes: 4096 },
        { databasePath: olderDbPath, pausedPaperCount: 0, available: true },
      );
      assert.equal(normalized.xrefCount, 0);
    } finally {
      olderDb.close();
      cleanupTempDir(olderDir);
    }
  } finally {
    ragStore.close();
    libStore.close();
    cleanupTempDir(dir);
  }
});
