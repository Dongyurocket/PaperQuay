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
const { createRagWorkerStore, RAG_WORKER_METHODS, READ_ONLY_METHODS } = require('../electron/backend/ragWorkerHost.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const {
  DOC_TYPES,
  LONG_DOC_CHUNK_THRESHOLD,
  LONG_DOC_ITEM_TYPES,
  LONG_DOC_PAGE_THRESHOLD,
  LONG_DOC_TYPE_PAGE_THRESHOLD,
  NODE_ROLES,
  OUTLINE_PREFERRED_PAGE_THRESHOLD,
  buildDocumentOutlineTree,
  classifySectionRole,
  evaluateLongDocumentFlags,
} = require('../src/shared/longDocOutline.cjs');
const {
  ensureLongDocStructureSchema,
  hasRagDocumentsTable,
  hasRagNodesFtsTable,
  hasRagNodesTable,
} = require('../electron/backend/rag/schema.cjs');
const {
  deleteDocumentSourceData,
} = require('../electron/backend/rag/indexing.cjs');
const {
  createStorageGovernanceCommands,
  normalizeRagAuditSection,
  readRagLongDocStructureCountsSafe,
} = require('../electron/backend/storageGovernanceCommands.cjs');

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), `paperquay-r4-${prefix}-`));
}

function cleanupTempDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
  } catch {
    // Windows may briefly hold SQLite file handles after close.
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

function makeAppPaths(dir: string) {
  return {
    dataDir: dir,
    configPath: path.join(dir, '.settings', 'paperquay.config.json'),
    mineruCacheDir: path.join(dir, '.mineru-cache'),
    remotePdfDownloadDir: path.join(dir, '.downloads', 'pdfs'),
    libraryPath: path.join(dir, 'paperquay-library.json'),
    libraryDatabasePath: path.join(dir, 'paperquay-library.sqlite'),
    ragDatabasePath: path.join(dir, 'paperquay-rag.sqlite'),
    screenshotDir: path.join(dir, '.screenshots'),
  };
}

// ---------------------------------------------------------------------------
// 1. Pure-JS longDocOutline.cjs contract, thresholds, roles & tree builder
// ---------------------------------------------------------------------------

test('longDocOutline.cjs has ZERO require() calls and locks all threshold constants + flag evaluation', () => {
  const src = readFileSync(path.resolve('src/shared/longDocOutline.cjs'), 'utf8');
  assert.doesNotMatch(src, /\brequire\s*\(/, 'src/shared/longDocOutline.cjs must have ZERO require() calls');

  assert.equal(LONG_DOC_PAGE_THRESHOLD, 50);
  assert.equal(LONG_DOC_CHUNK_THRESHOLD, 180);
  assert.equal(LONG_DOC_TYPE_PAGE_THRESHOLD, 30);
  assert.equal(OUTLINE_PREFERRED_PAGE_THRESHOLD, 25);
  assert.deepEqual([...LONG_DOC_ITEM_TYPES], ['book', 'thesis', 'report']);
  assert.deepEqual([...DOC_TYPES], ['paper', 'thesis', 'textbook', 'report', 'manual']);
  assert.deepEqual([...NODE_ROLES], ['front_matter', 'body', 'appendix', 'references', 'index']);

  // Short paper (< 25 pages, < 180 chunks)
  const shortPaper = evaluateLongDocumentFlags({ pageCount: 12, totalChunkCount: 45, itemType: 'journalArticle' });
  assert.equal(shortPaper.isLongDocument, false);
  assert.equal(shortPaper.outlinePreferred, false);
  assert.equal(shortPaper.docType, 'paper');

  // Outline-preferred mid-length paper (25..49 pages)
  const midPaper = evaluateLongDocumentFlags({ pageCount: 28, totalChunkCount: 95, itemType: 'journalArticle' });
  assert.equal(midPaper.isLongDocument, false);
  assert.equal(midPaper.outlinePreferred, true);

  // Page threshold (>= 50 pages)
  const byPages = evaluateLongDocumentFlags({ pageCount: 50, totalChunkCount: 80, itemType: 'journalArticle' });
  assert.equal(byPages.isLongDocument, true);
  assert.equal(byPages.outlinePreferred, true);

  // Chunk threshold (>= 180 chunks even if < 50 pages)
  const byChunks = evaluateLongDocumentFlags({ pageCount: 20, totalChunkCount: 180, itemType: 'journalArticle' });
  assert.equal(byChunks.isLongDocument, true);
  assert.equal(byChunks.outlinePreferred, true);

  // Item type + 30p threshold (thesis / book / report / manual)
  const thesis30 = evaluateLongDocumentFlags({ pageCount: 30, totalChunkCount: 90, itemType: 'thesis' });
  assert.equal(thesis30.isLongDocument, true);
  assert.equal(thesis30.docType, 'thesis');

  const book32 = evaluateLongDocumentFlags({ pageCount: 32, totalChunkCount: 85, itemType: 'book' });
  assert.equal(book32.isLongDocument, true);
  assert.equal(book32.docType, 'textbook');

  const paper32 = evaluateLongDocumentFlags({ pageCount: 32, totalChunkCount: 85, itemType: 'journalArticle' });
  assert.equal(paper32.isLongDocument, false);
  assert.equal(paper32.outlinePreferred, true);

  // Manual overrides (true/1 and false/0)
  const forcedOn = evaluateLongDocumentFlags({ pageCount: 8, totalChunkCount: 15, longDocOverride: true });
  assert.equal(forcedOn.isLongDocument, true);
  assert.equal(forcedOn.outlinePreferred, true);

  const forcedOff = evaluateLongDocumentFlags({ pageCount: 200, totalChunkCount: 900, itemType: 'book', longDocOverride: 0 });
  assert.equal(forcedOff.isLongDocument, false);
  assert.equal(forcedOff.outlinePreferred, true); // >= 25 pages still prefers outline navigation
});

test('classifySectionRole distinguishes front_matter, appendix, references, index, and body (ZH & EN)', () => {
  assert.equal(classifySectionRole('Preface', 0, 120), 'front_matter');
  assert.equal(classifySectionRole('Abstract', 1, 120), 'front_matter');
  assert.equal(classifySectionRole('Front Matter', 0, 120), 'front_matter');
  assert.equal(classifySectionRole('目录', 2, 120), 'front_matter');
  assert.equal(classifySectionRole('前言', 3, 120), 'front_matter');
  assert.equal(classifySectionRole('中文摘要', 1, 120), 'front_matter');

  assert.equal(classifySectionRole('Appendix A: Derivations', 95, 120), 'appendix');
  assert.equal(classifySectionRole('附录 B 实验数据', 100, 120), 'appendix');
  assert.equal(classifySectionRole('A.2 Numerical Details', 98, 120), 'appendix');

  assert.equal(classifySectionRole('References', 108, 120), 'references');
  assert.equal(classifySectionRole('Bibliography', 110, 120), 'references');
  assert.equal(classifySectionRole('参考文献', 112, 120), 'references');

  assert.equal(classifySectionRole('Subject Index', 116, 120), 'index');
  assert.equal(classifySectionRole('Index', 118, 120), 'index');
  assert.equal(classifySectionRole('索引', 119, 120), 'index');

  // Guard against false positives on technical body headings.
  assert.equal(classifySectionRole('Chapter 3: Reference Frame Transformation', 30, 120), 'body');
  assert.equal(classifySectionRole('4.2 索引构建与查询优化', 42, 120), 'body');
  assert.equal(classifySectionRole('2.1 Blade Element Momentum Theory', 18, 120), 'body');
});

test('buildDocumentOutlineTree implements Priority 1 (PDF outline), Priority 2 (denoised MinerU), Priority 3 (synthetic), and oversized leaf subdivision', () => {
  // Priority 1: valid PDF outline (nested `items` shape from pdf_extract_outline)
  const pdfTree = buildDocumentOutlineTree({
    pageCount: 60,
    itemType: 'book',
    pdfOutline: [
      { title: 'Preface', pageNumber: 1, items: [] },
      {
        title: 'Chapter 1: Rotor Aerodynamics',
        pageNumber: 5,
        items: [
          { title: '1.1 Momentum Theory', pageNumber: 5, items: [] },
          { title: '1.2 Blade Element Analysis', pageNumber: 10, items: [] },
        ],
      },
      { title: 'Chapter 2: Long Derivation Chapter', pageNumber: 20, items: [] },
      { title: 'Appendix A: Proofs', pageNumber: 52, items: [] },
      { title: 'References', pageNumber: 57, items: [] },
    ],
    chunks: [
      { chunkId: 'c-0', chunkIndex: 0, pageIndex: 0, text: 'Preface overview.' },
      { chunkId: 'c-1', chunkIndex: 1, pageIndex: 5, text: 'Momentum theory basics.' },
      { chunkId: 'c-2', chunkIndex: 2, pageIndex: 12, text: 'Blade element equations.' },
      { chunkId: 'c-3', chunkIndex: 3, pageIndex: 25, text: 'Mid-chapter derivation.' },
      { chunkId: 'c-3b', chunkIndex: 4, pageIndex: 34, text: 'Middle page-band derivation.' },
      { chunkId: 'c-4', chunkIndex: 5, pageIndex: 45, text: 'Late-chapter derivation.' },
      { chunkId: 'c-5', chunkIndex: 6, pageIndex: 54, text: 'Appendix proof step.' },
    ],
  });

  assert.equal(pdfTree.structureSource, 'pdf_outline');
  assert.ok(pdfTree.structureConfidence >= 0.55, `expected confidence >= 0.55, got ${pdfTree.structureConfidence}`);
  assert.equal(pdfTree.isLongDocument, true);
  assert.equal(pdfTree.docType, 'textbook');

  const ch2 = pdfTree.nodes.find((n: any) => n.title === 'Chapter 2: Long Derivation Chapter');
  assert.ok(ch2, 'Chapter 2 must exist');
  // Chapter 2 spans pages 19..50 (32 pages > 12 maxLeafPages) with chunks across all 3 bands -> MUST subdivide!
  const ch2Children = pdfTree.nodes.filter((n: any) => n.parentNodeId === ch2.nodeId);
  assert.ok(ch2Children.length >= 3, `expected >= 3 subdivided children for 32-page leaf, got ${ch2Children.length}`);
  for (const child of ch2Children) {
    assert.match(child.nodeId, /-p\d+$/, 'synthetic subdivisions use -p<k> node IDs');
    assert.ok((child.pageEnd - child.pageStart + 1) <= 12, 'subdivided leaf must be <= 12 pages');
    assert.ok(child.chunkCount > 0, 'every subdivided leaf must contain real chunks');
  }
  // Every chunk mapped to its deepest containing node (c-3, c-3b, c-4 map to ch2's -p<k> leaves, not ch2 itself).
  assert.ok(pdfTree.chunkNodeMap['c-3'].startsWith(`${ch2.nodeId}-p`));
  assert.ok(pdfTree.chunkNodeMap['c-3b'].startsWith(`${ch2.nodeId}-p`));
  assert.ok(pdfTree.chunkNodeMap['c-4'].startsWith(`${ch2.nodeId}-p`));
  assert.equal(pdfTree.nodes.find((n: any) => n.title === 'Preface')?.role, 'front_matter');
  assert.equal(pdfTree.nodes.find((n: any) => n.title === 'Appendix A: Proofs')?.role, 'appendix');
  assert.equal(pdfTree.nodes.find((n: any) => n.title === 'References')?.role, 'references');

  // Broken PDF outline (all pointing to page 1 + scrambled) -> rejects Priority 1, uses Priority 2 MinerU denoised tree!
  const flatMineruHeadings = [
    { title: 'Journal of Rotorcraft Running Header', level: 1, pageIndex: 0 },
    { title: 'Journal of Rotorcraft Running Header', level: 1, pageIndex: 4 },
    { title: 'Journal of Rotorcraft Running Header', level: 1, pageIndex: 8 },
    { title: 'Journal of Rotorcraft Running Header', level: 1, pageIndex: 12 },
    { title: 'RAW TITLE TO OVERRIDE', textOverride: '第1章 绪论', level: 1, pageIndex: 0 },
    { title: '1.1 研究背景', level: 1, pageIndex: 2 },
    { title: '1.1.1 气动噪声问题', level: 1, pageIndex: 4 },
    { title: '图 1.1 旋翼流场示意图', level: 1, pageIndex: 5 },
    { title: 'Table 1.2 Summary of simulation parameters', level: 1, pageIndex: 6 },
    { title: 'Fig. 2.1 Comparison of lift coefficients', level: 1, pageIndex: 9 },
    { title: 'In this section we discuss in great detail how the proposed numerical solver achieves second-order convergence across unstructured grids.', level: 1, pageIndex: 10 },
    { title: '1.2 本文贡献', level: 1, pageIndex: 11 },
    { title: '第2章 数值方法', level: 1, pageIndex: 16 },
    { title: '2.1 湍流模型', level: 1, pageIndex: 18 },
    { title: '附录 A 公式推导', level: 1, pageIndex: 26 },
    { title: 'A.1 辅助引理', level: 1, pageIndex: 27 },
    { title: '参考文献', level: 1, pageIndex: 29 },
  ];

  const mineruTree = buildDocumentOutlineTree({
    pageCount: 32,
    itemType: 'thesis',
    pdfOutline: [
      { title: 'Broken 1', pageNumber: 1 },
      { title: 'Broken 2', pageNumber: 1 },
      { title: 'Broken 3', pageNumber: 1 },
    ],
    mineruHeadings: flatMineruHeadings,
  });

  assert.equal(mineruTree.structureSource, 'mineru_headings');
  assert.equal(mineruTree.isLongDocument, true); // thesis + 32p >= 30p
  const titles = mineruTree.nodes.map((n: any) => n.title);
  assert.ok(titles.includes('第1章 绪论'), 'must respect textOverride from parse-edits');
  assert.ok(!titles.includes('RAW TITLE TO OVERRIDE'));
  assert.ok(!titles.some((t: string) => t.includes('Running Header')), 'must filter repeated running headers');
  assert.ok(!titles.some((t: string) => /^(?:图|Table|Fig\.)/.test(t)), 'must filter figure/table captions');
  assert.ok(!titles.some((t: string) => t.includes('second-order convergence')), 'must filter long sentence false headings');

  // Verify flat all-level-1 MinerU headings were corrected into a genuine nested hierarchy!
  const nCh1 = mineruTree.nodes.find((n: any) => n.title === '第1章 绪论');
  const n11 = mineruTree.nodes.find((n: any) => n.title === '1.1 研究背景');
  const n111 = mineruTree.nodes.find((n: any) => n.title === '1.1.1 气动噪声问题');
  const nAppA = mineruTree.nodes.find((n: any) => n.title === '附录 A 公式推导');
  const nAppA1 = mineruTree.nodes.find((n: any) => n.title === 'A.1 辅助引理');
  assert.equal(nCh1.depth, 1);
  assert.equal(n11.depth, 2);
  assert.equal(n11.parentNodeId, nCh1.nodeId);
  assert.equal(n111.depth, 3);
  assert.equal(n111.parentNodeId, n11.nodeId);
  assert.equal(nAppA.role, 'appendix');
  assert.equal(nAppA1.depth, 2);
  assert.equal(nAppA1.parentNodeId, nAppA.nodeId);
  assert.equal(nAppA1.role, 'appendix', 'child under appendix inherits appendix role');

  // Priority 3: Synthetic fallback for unstructured scanned book (38 pages, no outline, no headings)
  const synthTree = buildDocumentOutlineTree({
    pageCount: 38,
    chunks: Array.from({ length: 38 }, (_, page) => ({
      chunkId: `scan-${page}`,
      chunkIndex: page,
      pageIndex: page,
      sectionPath: [`Page ${page + 1}`],
      text: `Scanned page ${page + 1} content.`,
    })),
  });
  assert.equal(synthTree.structureSource, 'synthetic');
  assert.equal(synthTree.nodes.length, 4); // 1-12, 13-24, 25-36, 37-38
  assert.equal(synthTree.nodes[0].title, 'Pages 1–12');
  assert.equal(synthTree.nodes[3].title, 'Pages 37–38');
  assert.equal(Object.keys(synthTree.chunkNodeMap).length, 38);

  // Oversized leaf by token budget (> 15,000 tokens on a single giant page) + infinite recursion guard!
  const giantText = 'aerodynamics '.repeat(2500); // ~9300 tokens per chunk
  const giantPageMultiChunk = buildDocumentOutlineTree({
    pageCount: 2,
    pdfOutline: [
      { title: 'Section 1 Giant Page', pageNumber: 1 },
      { title: 'Section 2 Normal Page', pageNumber: 2 },
    ],
    chunks: [
      { chunkId: 'g-0', chunkIndex: 0, pageIndex: 0, text: giantText },
      { chunkId: 'g-1', chunkIndex: 1, pageIndex: 0, text: giantText },
      { chunkId: 'g-2', chunkIndex: 2, pageIndex: 0, text: giantText },
      { chunkId: 'g-3', chunkIndex: 3, pageIndex: 1, text: 'Small closing paragraph.' },
    ],
    maxLeafTokens: 15000,
  });
  const sec1 = giantPageMultiChunk.nodes.find((n: any) => n.title === 'Section 1 Giant Page');
  const sec1Parts = giantPageMultiChunk.nodes.filter((n: any) => n.parentNodeId === sec1.nodeId);
  assert.ok(sec1Parts.length >= 2, 'single giant page with >15k tokens across chunks must subdivide safely');

  // Single giant chunk (> 20k tokens) on 1 page must terminate without infinite recursion!
  const singleAtomicChunk = buildDocumentOutlineTree({
    pageCount: 1,
    chunks: [{ chunkId: 'atomic-0', chunkIndex: 0, pageIndex: 0, text: 'token '.repeat(15000) }],
    maxLeafTokens: 15000,
  });
  assert.equal(singleAtomicChunk.nodes.length, 1);
  assert.equal(singleAtomicChunk.chunkNodeMap['atomic-0'], 'n-1');

  // 1-chunk short doc with structured sectionPath on pageIndex 4 must keep real headings (NOT synthetic Pages 1–5).
  const shortNested = buildDocumentOutlineTree({
    chunks: [
      { chunkId: 'short-1', chunkIndex: 0, pageIndex: 4, sectionPath: ['Methods', 'Setup'], text: 'Experimental setup.' },
    ],
  });
  assert.equal(shortNested.structureSource, 'mineru_headings');
  assert.deepEqual(
    shortNested.nodes.map((n: any) => ({ title: n.title, depth: n.depth, pageStart: n.pageStart, pageEnd: n.pageEnd })),
    [
      { title: 'Methods', depth: 1, pageStart: 4, pageEnd: 4 },
      { title: 'Setup', depth: 2, pageStart: 4, pageEnd: 4 },
    ],
  );

  const shortSingle = buildDocumentOutlineTree({
    chunks: [
      { chunkId: 'short-2', chunkIndex: 0, pageIndex: 4, sectionPath: ['Setup'], text: 'Single structured heading.' },
    ],
  });
  assert.equal(shortSingle.structureSource, 'mineru_headings');
  assert.deepEqual(
    shortSingle.nodes.map((n: any) => ({ title: n.title, depth: n.depth, pageStart: n.pageStart, pageEnd: n.pageEnd })),
    [{ title: 'Setup', depth: 1, pageStart: 4, pageEnd: 4 }],
  );
});

// ---------------------------------------------------------------------------
// 2. Derived SQLite schema, UPSERT persistence, overrides, summaries & FTS
// ---------------------------------------------------------------------------

test('ragStore persists rag_documents/rag_nodes/rag_nodes_fts/rag_chunks.node_id, preserves overrides & summaries on reindex, and supports outline/section/node-scoped retrieval', () => {
  const dir = makeTempDir('db-core');
  const dbPath = path.join(dir, 'paperquay-rag.sqlite');
  const store = createRagStore({ ragDatabasePath: dbPath }, { deferVectorBackfill: true });

  try {
    // 1) Index a 60-page book with PDF outline & chunks across chapters.
    const pdfOutline = [
      { title: 'Preface', pageNumber: 1, items: [] },
      {
        title: '第1章 气动基础',
        pageNumber: 3,
        items: [
          { title: '1.1 悬停动量理论', pageNumber: 3, items: [] },
          { title: '1.2 边界层湍流特性', pageNumber: 8, items: [] },
        ],
      },
      {
        title: '第2章 噪声预测',
        pageNumber: 15,
        items: [
          { title: '2.1 FWH 声学方程', pageNumber: 15, items: [] },
          { title: '2.2 宽频噪声实验', pageNumber: 22, items: [] },
        ],
      },
      { title: 'References', pageNumber: 55, items: [] },
    ];

    const chunks = [
      { chunkId: 'c-0', chunkIndex: 0, pageIndex: 0, sectionId: 'sec-0', sectionPath: ['Preface'], text: 'Preface introducing rotorcraft textbook goals.', embedding: [1, 0, 0, 0] },
      { chunkId: 'c-1', chunkIndex: 1, pageIndex: 3, sectionId: 'sec-1-1', sectionPath: ['第1章 气动基础', '1.1 悬停动量理论'], text: '悬停动量理论给出诱导速度与拉力系数关系。', embedding: [0.9, 0.1, 0, 0] },
      { chunkId: 'c-2', chunkIndex: 2, pageIndex: 4, sectionId: 'sec-1-1', sectionPath: ['第1章 气动基础', '1.1 悬停动量理论'], text: '滑流收缩比在理想悬停状态下为二分之一。', embedding: [0.85, 0.15, 0, 0] },
      { chunkId: 'c-3', chunkIndex: 3, pageIndex: 9, sectionId: 'sec-1-2', sectionPath: ['第1章 气动基础', '1.2 边界层湍流特性'], text: '高雷诺数下边界层转捩并产生显著湍流摩阻。', embedding: [0.1, 0.9, 0, 0] },
      { chunkId: 'c-4', chunkIndex: 4, pageIndex: 16, sectionId: 'sec-2-1', sectionPath: ['第2章 噪声预测', '2.1 FWH 声学方程'], text: 'FWH 声学类比区分厚度噪声与载荷噪声，用于远场预测。', embedding: [0, 0, 1, 0] },
      { chunkId: 'c-5', chunkIndex: 5, pageIndex: 17, sectionId: 'sec-2-1', sectionPath: ['第2章 噪声预测', '2.1 FWH 声学方程'], text: '可穿透积分面法能够包含四极子非线性效应。', embedding: [0, 0.1, 0.9, 0] },
      { chunkId: 'c-6', chunkIndex: 6, pageIndex: 24, sectionId: 'sec-2-2', sectionPath: ['第2章 噪声预测', '2.2 宽频噪声实验'], text: '风洞宽频噪声实验测量了尾缘散射声压级。', embedding: [0, 0, 0.2, 0.8] },
      { chunkId: 'c-7', chunkIndex: 7, pageIndex: 56, sectionId: 'sec-ref', sectionPath: ['References'], text: '[1] Leishman J.G. Principles of Helicopter Aerodynamics.', embedding: [0, 0, 0, 1] },
    ];

    store.indexDocument({
      documentKey: 'book-rotor-60',
      title: 'Rotorcraft Aerodynamics & Acoustics',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-v1',
      embeddingModelKey: 'embed-v1',
      totalChunkCount: chunks.length,
      pageCount: 60,
      itemType: 'book',
      pdfOutline,
      chunks,
    });

    // Verify rag_documents meta
    const meta = store.getDocumentStructureMeta({ documentKey: 'book-rotor-60' });
    assert.ok(meta);
    assert.equal(meta.pageCount, 60);
    assert.equal(meta.docType, 'textbook');
    assert.equal(meta.isLongDocument, true);
    assert.equal(meta.outlinePreferred, true);
    assert.equal(meta.longDocOverride, null);
    assert.equal(meta.structureSource, 'pdf_outline');
    assert.ok(meta.structureConfidence >= 0.55);

    // Verify ADR-0003 exclusion on getDocumentStructureMeta & getDocumentOutlineTree
    assert.equal(
      store.getDocumentStructureMeta({ documentKey: 'book-rotor-60', excludedDocumentKeys: ['book-rotor-60'] }),
      null,
    );
    const excludedOutline = store.getDocumentOutlineTree({
      documentKey: 'book-rotor-60',
      excludedDocumentKeys: ['native-library:book-rotor-60'],
    });
    assert.equal(excludedOutline.nodes.length, 0);
    assert.equal(excludedOutline.document, null);

    // Verify getDocumentOutlineTree: depth filter, parentNodeId, pagination, and query
    const topLevel = store.getDocumentOutlineTree({ documentKey: 'book-rotor-60', maxDepth: 1 });
    assert.equal(topLevel.totalCount, 4); // Preface, Ch1, Ch2, References
    assert.equal(topLevel.nodes.length, 4);
    assert.equal(topLevel.nodes[0].pageNumber, 1);
    assert.equal(topLevel.isLongDocument, true);

    const ch1Node = topLevel.nodes.find((n: any) => n.title === '第1章 气动基础');
    const ch2Node = topLevel.nodes.find((n: any) => n.title === '第2章 噪声预测');
    assert.ok(ch1Node && ch2Node);

    const ch1Children = store.getDocumentOutlineTree({
      documentKey: 'book-rotor-60',
      parentNodeId: ch1Node.nodeId,
    });
    assert.equal(ch1Children.totalCount, 2);
    assert.deepEqual(ch1Children.nodes.map((n: any) => n.title), ['1.1 悬停动量理论', '1.2 边界层湍流特性']);

    // Pagination check
    const page1 = store.getDocumentOutlineTree({ documentKey: 'book-rotor-60', offset: 0, limit: 3 });
    assert.equal(page1.nodes.length, 3);
    assert.equal(page1.hasMore, true);
    assert.equal(page1.nextOffset, 3);
    const page2 = store.getDocumentOutlineTree({ documentKey: 'book-rotor-60', offset: page1.nextOffset, limit: 3 });
    assert.ok(page2.nodes.length > 0);
    assert.notEqual(page2.nodes[0].nodeId, page1.nodes[0].nodeId);

    // Save node summary & document overview, verify FTS indexing & searchNodeSummaries
    const sec21Node = store.getDocumentOutlineTree({
      documentKey: 'book-rotor-60',
      parentNodeId: ch2Node.nodeId,
    }).nodes.find((n: any) => n.title === '2.1 FWH 声学方程');
    assert.ok(sec21Node);

    const savedSummary = store.saveNodeSummary({
      documentKey: 'book-rotor-60',
      sourceType: 'mineru-markdown',
      nodeId: sec21Node.nodeId,
      summaryText: '推导了 FWH 声学类比方程，系统梳理了厚度噪声、载荷噪声与可穿透四极子积分面。',
      summaryStatus: 'ready',
      summaryModelKey: 'gpt-4o-mini',
    });
    assert.equal(savedSummary.hasSummary, true);
    assert.equal(savedSummary.summaryStatus, 'ready');

    const savedOverview = store.saveDocumentOverview({
      documentKey: 'book-rotor-60',
      sourceType: 'mineru-markdown',
      overviewStatus: 'ready',
      overviewJson: { guide: 'Full rotorcraft textbook guide', chapters: 2 },
      overviewModelKey: 'gpt-4o-mini',
    });
    assert.equal(savedOverview.overviewStatus, 'ready');
    assert.match(savedOverview.overviewJson, /Full rotorcraft textbook guide/);

    // Query outline tree by 2-char CJK term appearing only in summaryText ("声学" / "积分")
    const summaryQueryHits = store.getDocumentOutlineTree({
      documentKey: 'book-rotor-60',
      query: '四极子 积分面',
    });
    assert.ok(summaryQueryHits.nodes.some((n: any) => n.nodeId === sec21Node.nodeId));
    const hitNode = summaryQueryHits.nodes.find((n: any) => n.nodeId === sec21Node.nodeId);
    assert.equal(hitNode.hasSummary, true);
    assert.equal(hitNode.summaryModelKey, 'gpt-4o-mini');
    assert.ok(hitNode.summaryPreview && hitNode.summaryPreview.includes('FWH'));

    // searchNodeSummaries via rag_nodes_fts + ADR-0003 exclusion
    const ftsNodeHits = store.searchNodeSummaries({
      queryText: '湍流 边界层',
      limit: 5,
    });
    assert.ok(ftsNodeHits.some((n: any) => n.title === '1.2 边界层湍流特性'));
    const ftsNodeExcluded = store.searchNodeSummaries({
      queryText: '湍流 边界层',
      excludedDocumentKeys: ['book-rotor-60'],
      limit: 5,
    });
    assert.equal(ftsNodeExcluded.length, 0);

    // Manual override persistence & auto recompute on null
    const overriddenOff = store.setDocumentLongDocOverride({
      documentKey: 'book-rotor-60',
      override: false,
    });
    assert.equal(overriddenOff.longDocOverride, false);
    assert.equal(overriddenOff.isLongDocument, false);
    assert.equal(overriddenOff.overviewStatus, 'ready', 'override UPSERT must preserve overview');

    // Re-index with a new sourceSignature -> MUST preserve long_doc_override, overview, AND surviving node summary!
    store.indexDocument({
      documentKey: 'book-rotor-60',
      title: 'Rotorcraft Aerodynamics & Acoustics',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-v2',
      embeddingModelKey: 'embed-v1',
      totalChunkCount: chunks.length,
      pageCount: 60,
      itemType: 'book',
      pdfOutline,
      chunks,
    });

    const afterReindexMeta = store.getDocumentStructureMeta({ documentKey: 'book-rotor-60' });
    assert.equal(afterReindexMeta.longDocOverride, false, 'reindex must preserve manual long_doc_override');
    assert.equal(afterReindexMeta.isLongDocument, false);
    assert.equal(afterReindexMeta.overviewStatus, 'ready', 'reindex must preserve overview_status');
    const afterReindexSec21 = store.getDocumentOutlineTree({
      documentKey: 'book-rotor-60',
      parentNodeId: ch2Node.nodeId,
    }).nodes.find((n: any) => n.nodeId === sec21Node.nodeId);
    assert.equal(afterReindexSec21.hasSummary, true, 'reindex must preserve surviving node summary_text');

    // Clear override -> auto recompute restores isLongDocument = true
    const resetAuto = store.setDocumentLongDocOverride({
      documentKey: 'book-rotor-60',
      override: null,
    });
    assert.equal(resetAuto.longDocOverride, null);
    assert.equal(resetAuto.isLongDocument, true);

    // readDocumentSection: parent node includes all descendant chunks + pagination + maxTokens + ADR-0003
    const ch1Full = store.readDocumentSection({
      documentKey: 'book-rotor-60',
      nodeId: ch1Node.nodeId,
      offsetChunks: 0,
      limitChunks: 40,
      maxTokens: 4000,
    });
    assert.equal(ch1Full.node.nodeId, ch1Node.nodeId);
    assert.equal(ch1Full.totalChunks, 3); // c-1, c-2, c-3
    assert.deepEqual(ch1Full.chunks.map((c: any) => c.chunkId), ['c-1', 'c-2', 'c-3']);
    assert.equal(ch1Full.hasMore, false);
    assert.equal(ch1Full.truncated, false);

    // Pagination by limitChunks=1
    const ch1Page1 = store.readDocumentSection({
      documentKey: 'book-rotor-60',
      nodeId: ch1Node.nodeId,
      offsetChunks: 0,
      limitChunks: 1,
      maxTokens: 4000,
    });
    assert.equal(ch1Page1.chunks.length, 1);
    assert.equal(ch1Page1.hasMore, true);
    assert.equal(ch1Page1.nextOffsetChunks, 1);
    assert.equal(ch1Page1.truncated, true);

    // Excluded paper returns empty section
    const ch1Excluded = store.readDocumentSection({
      documentKey: 'book-rotor-60',
      nodeId: ch1Node.nodeId,
      excludedDocumentKeys: ['book-rotor-60'],
    });
    assert.equal(ch1Excluded.node, null);
    assert.equal(ch1Excluded.chunks.length, 0);

    // Node-scoped retrieval via retrieveDocumentChunks & retrieveKeywordChunks (`nodeId` expands descendants!)
    const ch2VectorHits = store.retrieveDocumentChunks({
      documentKey: 'book-rotor-60',
      queryText: '悬停动量 噪声',
      queryEmbedding: [0.9, 0.1, 0, 0], // vector actually closer to Chapter 1!
      nodeId: ch2Node.nodeId, // strictly scoped to Chapter 2 + descendants!
      topK: 5,
    });
    assert.ok(ch2VectorHits.length > 0);
    assert.ok(
      ch2VectorHits.every((row: any) => ['c-4', 'c-5', 'c-6'].includes(row.chunkId)),
      `expected only Chapter 2 chunks, got ${ch2VectorHits.map((r: any) => r.chunkId).join(', ')}`,
    );

    const ch1KeywordHits = store.retrieveKeywordChunks({
      documentKey: 'book-rotor-60',
      queryText: '边界层 湍流',
      nodeId: ch1Node.nodeId,
      topK: 5,
    });
    assert.ok(ch1KeywordHits.some((row: any) => row.chunkId === 'c-3'));

    // Searching Chapter 2 for Chapter 1's exclusive keyword returns 0 hits
    const wrongChapterHits = store.retrieveKeywordChunks({
      documentKey: 'book-rotor-60',
      queryText: '滑流收缩比',
      nodeId: ch2Node.nodeId,
      topK: 5,
    });
    assert.equal(wrongChapterHits.length, 0);
  } finally {
    store.close();
    cleanupTempDir(dir);
  }
});

// ---------------------------------------------------------------------------
// 3. Phase 1 lexical, finalizeDocumentIndex, commitStagedRebuild & legacy DB fallback
// ---------------------------------------------------------------------------

test('Phase 1 lexical indexing, staged rebuild, and legacy DB without rag_chunks.node_id work seamlessly', () => {
  const dir = makeTempDir('phase1-legacy');
  const dbPath = path.join(dir, 'paperquay-rag.sqlite');
  const store = createRagStore({ ragDatabasePath: dbPath }, { deferVectorBackfill: true });

  try {
    // Phase 1 lexical indexing populates rag_documents + rag_nodes + rag_chunks.node_id immediately (zero vectors!).
    const lexicalChunks = [
      { chunkId: 'lex-0', chunkIndex: 0, pageIndex: 0, sectionPath: ['Chapter 1 Intro'], text: 'Introduction to lexical phase.' },
      { chunkId: 'lex-1', chunkIndex: 1, pageIndex: 4, sectionPath: ['Chapter 2 Theory'], text: 'Deep theory of boundary layers.' },
    ];
    store.indexDocumentLexical({
      documentKey: 'doc-lex',
      title: 'Lexical Doc',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-lex',
      embeddingModelKey: 'embed-v1',
      totalChunkCount: 2,
      pageCount: 10,
      chunks: lexicalChunks,
    });

    const lexOutline = store.getDocumentOutlineTree({ documentKey: 'doc-lex' });
    assert.equal(lexOutline.structureSource, 'mineru_headings');
    assert.equal(lexOutline.nodes.length, 2);
    const lexSec = store.readDocumentSection({
      documentKey: 'doc-lex',
      nodeId: lexOutline.nodes[1].nodeId,
    });
    assert.deepEqual(lexSec.chunks.map((c: any) => c.chunkId), ['lex-1']);

    // Staged rebuild commits structure cleanly as well.
    store.prepareStagedRebuild({
      documentKey: 'doc-staged',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-staged',
      embeddingModelKey: 'embed-v1',
      totalChunkCount: 2,
    });
    store.stageEmbeddedChunks({
      documentKey: 'doc-staged',
      sourceType: 'mineru-markdown',
      embeddingModelKey: 'embed-v1',
      chunks: [
        { chunkId: 'st-0', chunkIndex: 0, pageIndex: 0, sectionPath: ['1 Background'], text: 'Staged chunk zero.', embedding: [1, 0, 0, 0] },
        { chunkId: 'st-1', chunkIndex: 1, pageIndex: 6, sectionPath: ['2 Results'], text: 'Staged chunk one.', embedding: [0, 1, 0, 0] },
      ],
    });
    store.commitStagedRebuild({
      documentKey: 'doc-staged',
      sourceType: 'mineru-markdown',
      title: 'Staged Book',
      sourceSignature: 'sig-staged',
      embeddingModelKey: 'embed-v1',
      totalChunkCount: 2,
      pageCount: 12,
    });
    const stagedOutline = store.getDocumentOutlineTree({ documentKey: 'doc-staged' });
    assert.equal(stagedOutline.nodes.length, 2);
    assert.equal(stagedOutline.nodes[1].title, '2 Results');
  } finally {
    store.close();
  }

  // Legacy DB without rag_chunks.node_id column falls back safely to page_start..page_end for nodeId retrieval & readDocumentSection!
  const legacyPath = path.join(dir, 'legacy-no-node-id.sqlite');
  const legacyDb = openVecDb(legacyPath);
  try {
    legacyDb.exec(`
      CREATE TABLE rag_indexes (
        document_key TEXT NOT NULL, source_type TEXT NOT NULL, title TEXT,
        source_signature TEXT NOT NULL, embedding_model_key TEXT NOT NULL,
        embedding_dimension INTEGER NOT NULL, total_chunk_count INTEGER NOT NULL,
        chunk_count INTEGER NOT NULL, indexed_chunk_count INTEGER NOT NULL,
        indexed_at INTEGER NOT NULL, status TEXT NOT NULL,
        PRIMARY KEY (document_key, source_type)
      );
      CREATE TABLE rag_chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        document_key TEXT NOT NULL, source_type TEXT NOT NULL,
        chunk_id TEXT NOT NULL, chunk_index INTEGER NOT NULL,
        page_index INTEGER, block_id TEXT, text TEXT NOT NULL,
        UNIQUE (document_key, source_type, chunk_id)
      );
      CREATE TABLE rag_nodes (
        node_id TEXT NOT NULL, document_key TEXT NOT NULL, source_type TEXT NOT NULL,
        parent_node_id TEXT, depth INTEGER NOT NULL DEFAULT 1, ordinal INTEGER NOT NULL DEFAULT 0,
        title TEXT NOT NULL, section_path_json TEXT NOT NULL DEFAULT '[]',
        role TEXT NOT NULL DEFAULT 'body', page_start INTEGER, page_end INTEGER,
        chunk_start INTEGER, chunk_end INTEGER, chunk_count INTEGER NOT NULL DEFAULT 0,
        token_estimate INTEGER NOT NULL DEFAULT 0, summary_text TEXT,
        summary_status TEXT NOT NULL DEFAULT 'none', summary_model_key TEXT,
        updated_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (document_key, source_type, node_id)
      );
      CREATE VIRTUAL TABLE rag_chunks_fts USING fts5(body, section_path, tokenize='unicode61 remove_diacritics 2');
    `);
    legacyDb.prepare(
      `INSERT INTO rag_indexes VALUES ('leg-doc', 'mineru-markdown', 'Legacy', 's', 'm', 4, 2, 2, 2, 100, 'ready')`,
    ).run();
    legacyDb.prepare(
      `INSERT INTO rag_chunks (id, document_key, source_type, chunk_id, chunk_index, page_index, text) VALUES (1, 'leg-doc', 'mineru-markdown', 'lc-0', 0, 0, 'alpha early page')`,
    ).run();
    legacyDb.prepare(
      `INSERT INTO rag_chunks (id, document_key, source_type, chunk_id, chunk_index, page_index, text) VALUES (2, 'leg-doc', 'mineru-markdown', 'lc-1', 1, 5, 'alpha target late page')`,
    ).run();
    legacyDb.prepare(`INSERT INTO rag_chunks_fts(rowid, body, section_path) VALUES (1, 'alpha early page', '')`).run();
    legacyDb.prepare(`INSERT INTO rag_chunks_fts(rowid, body, section_path) VALUES (2, 'alpha target late page', '')`).run();
    legacyDb.prepare(
      `INSERT INTO rag_nodes (node_id, document_key, source_type, depth, ordinal, title, page_start, page_end, chunk_count) VALUES ('n-2', 'leg-doc', 'mineru-markdown', 1, 1, 'Late Section', 4, 6, 1)`,
    ).run();

    const { readDocumentSection, retrieveKeywordChunks } = require('../electron/backend/rag/retrieval.cjs');
    const secRes = readDocumentSection(legacyDb, { documentKey: 'leg-doc', nodeId: 'n-2' });
    assert.deepEqual(secRes.chunks.map((c: any) => c.chunkId), ['lc-1']);

    const kwRes = retrieveKeywordChunks(legacyDb, {
      documentKey: 'leg-doc',
      queryText: 'alpha',
      nodeId: 'n-2',
      topK: 5,
    }, true);
    assert.deepEqual(kwRes.map((r: any) => r.chunkId), ['lc-1']);
  } finally {
    legacyDb.close();
    cleanupTempDir(dir);
  }
});

// ---------------------------------------------------------------------------
// 4. Atomic cascade cleanup, storage governance stats & .pqbackup rebuildability
// ---------------------------------------------------------------------------

test('atomic cleanup (deleteDocumentSourceData / removeDocumentIndex / pruneOrphanRagIndexes), storageGovernanceCommands stats, and .pqbackup snapshot/rebuild', async () => {
  const dir = makeTempDir('cleanup-gov-backup');
  const appPaths = makeAppPaths(dir);
  const store = createRagStore(appPaths, { deferVectorBackfill: true });
  const libStore = createLibraryStore(appPaths);

  try {
    // Seed 2 active papers in library, 1 orphan paper only in RAG.
    libStore.savePaper({
      id: 'active-1',
      title: 'Active Paper 1',
      importedAt: 100,
      updatedAt: 100,
      readingProgress: 0,
      isFavorite: false,
      source: 'local',
      sortOrder: 0,
      keywords: [],
      authors: [],
      tags: [],
      categoryIds: [],
      attachments: [],
    });
    libStore.savePaper({
      id: 'active-2',
      title: 'Active Paper 2',
      importedAt: 101,
      updatedAt: 101,
      readingProgress: 0,
      isFavorite: false,
      source: 'local',
      sortOrder: 1,
      keywords: [],
      authors: [],
      tags: [],
      categoryIds: [],
      attachments: [],
    });

    for (const docKey of ['active-1', 'active-2', 'orphan-1']) {
      store.indexDocument({
        documentKey: docKey,
        title: `Title ${docKey}`,
        sourceType: 'mineru-markdown',
        sourceSignature: `sig-${docKey}`,
        embeddingModelKey: 'embed-v1',
        totalChunkCount: 2,
        pageCount: 10,
        chunks: [
          { chunkId: `${docKey}-0`, chunkIndex: 0, pageIndex: 0, sectionPath: ['1 Intro'], text: `Intro of ${docKey}`, embedding: [1, 0, 0, 0] },
          { chunkId: `${docKey}-1`, chunkIndex: 1, pageIndex: 5, sectionPath: ['2 Method'], text: `Method of ${docKey}`, embedding: [0, 1, 0, 0] },
        ],
      });
    }

    store.saveNodeSummary({
      documentKey: 'active-1',
      sourceType: 'mineru-markdown',
      nodeId: 'n-1',
      summaryText: 'Summary for active-1 intro.',
      summaryStatus: 'ready',
      summaryModelKey: 'model-a',
    });

    // Storage stats & storage_audit_summary include documentMetaCount, nodeCount, nodeSummaryCount
    const stats = store.storageStats({ activePaperIds: ['active-1', 'active-2'] });
    assert.equal(stats.documentMetaCount, 3);
    assert.equal(stats.nodeCount, 6);
    assert.equal(stats.nodeSummaryCount, 1);

    const govCmds = createStorageGovernanceCommands({
      appPaths,
      appSettings: { load: () => ({ settings: {} }) },
      pathPolicy: { assertWriteAllowed: () => {} },
      ragStore: { available: true, ...store },
      store: libStore,
    });
    const auditBefore = await govCmds.storage_audit_summary({ topN: 10, includeTopPapers: true });
    assert.equal(auditBefore.rag.documentMetaCount, 3);
    assert.equal(auditBefore.rag.nodeCount, 6);
    assert.equal(auditBefore.rag.nodeSummaryCount, 1);

    // Fallback check when rawStats omits structure counts
    const normalizedFallback = normalizeRagAuditSection(
      { fileBytes: 1000, walBytes: 0, totalBytes: 1000 },
      { databasePath: appPaths.ragDatabasePath, pausedPaperCount: 0, available: true },
    );
    assert.equal(normalizedFallback.documentMetaCount, 3);
    assert.equal(normalizedFallback.nodeCount, 6);
    assert.equal(normalizedFallback.nodeSummaryCount, 1);

    // Older DB without rag_documents / rag_nodes degrades cleanly to 0
    const oldDbPath = path.join(dir, 'older.sqlite');
    const oldDb = new DatabaseSync(oldDbPath);
    oldDb.exec('CREATE TABLE rag_indexes (document_key TEXT PRIMARY KEY)');
    oldDb.close();
    assert.deepEqual(readRagLongDocStructureCountsSafe(oldDbPath), {
      documentMetaCount: 0,
      nodeCount: 0,
      nodeSummaryCount: 0,
    });

    // pruneOrphanRagIndexes cleans orphan-1 from rag_documents, rag_nodes, rag_nodes_fts
    const dryPrune = store.pruneOrphanRagIndexes({ activePaperIds: ['active-1', 'active-2'], dryRun: true });
    assert.equal(dryPrune.prunedDocumentMetaCount, 1);
    assert.equal(dryPrune.prunedNodeCount, 2);

    const realPrune = store.pruneOrphanRagIndexes({ activePaperIds: ['active-1', 'active-2'], dryRun: false });
    assert.equal(realPrune.prunedDocumentMetaCount, 1);
    assert.equal(realPrune.prunedNodeCount, 2);
    assert.equal(store.getDocumentStructureMeta({ documentKey: 'orphan-1' }), null);
    assert.equal(store.searchNodeSummaries({ queryText: 'Intro', documentKey: 'orphan-1' }).length, 0);

    // removeDocumentIndex atomically cleans active-2
    const removed = store.removeDocumentIndex({ documentKey: 'active-2' });
    assert.equal(removed.removed, true);
    assert.equal(store.getDocumentStructureMeta({ documentKey: 'active-2' }), null);
    assert.equal(store.getDocumentOutlineTree({ documentKey: 'active-2' }).nodes.length, 0);

    // .pqbackup snapshotTo -> integrity check -> replaceWithSnapshot preserves structure
    const snapshotPath = path.join(dir, 'rag-snapshot.sqlite');
    store.snapshotTo(snapshotPath);

    const snapDb = openVecDb(snapshotPath, true);
    try {
      const check = snapDb.prepare('PRAGMA integrity_check').get();
      assert.equal(check.integrity_check, 'ok');
      assert.equal(hasRagDocumentsTable(snapDb), true);
      assert.equal(hasRagNodesTable(snapDb), true);
      assert.equal(hasRagNodesFtsTable(snapDb), true);
    } finally {
      snapDb.close();
    }

    // Mutate DB (wipe active-1 structure via direct deleteDocumentSourceData), then restore snapshot!
    const rawDb = openVecDb(appPaths.ragDatabasePath);
    try {
      deleteDocumentSourceData(rawDb, 'active-1', 'mineru-markdown');
    } finally {
      rawDb.close();
    }
    assert.equal(store.getDocumentStructureMeta({ documentKey: 'active-1' }), null);

    await store.replaceWithSnapshot(snapshotPath);
    const restoredMeta = store.getDocumentStructureMeta({ documentKey: 'active-1' });
    assert.ok(restoredMeta);
    const restoredOutline = store.getDocumentOutlineTree({ documentKey: 'active-1' });
    assert.equal(restoredOutline.nodes.length, 2);
    assert.equal(restoredOutline.nodes[0].hasSummary, true);

    // Simulate derived-table drop (rebuildability from chunks after backup without derived structure)
    const rebuildDb = openVecDb(appPaths.ragDatabasePath);
    try {
      rebuildDb.exec('DROP TABLE rag_nodes_fts; DROP TABLE rag_nodes; DROP TABLE rag_documents;');
      ensureLongDocStructureSchema(rebuildDb);
      assert.equal(hasRagDocumentsTable(rebuildDb), true);
      assert.equal(hasRagNodesTable(rebuildDb), true);
      assert.equal(hasRagNodesFtsTable(rebuildDb), true);
    } finally {
      rebuildDb.close();
    }
    const rebuilt = store.upsertDocumentStructure({
      documentKey: 'active-1',
      sourceType: 'mineru-markdown',
      pageCount: 10,
    });
    assert.equal(rebuilt.nodeCount, 2);
    assert.equal(store.getDocumentOutlineTree({ documentKey: 'active-1' }).nodes.length, 2);
  } finally {
    store.close();
    libStore.close();
    cleanupTempDir(dir);
  }
});

// ---------------------------------------------------------------------------
// 5. Worker thread wiring (ragWorkerHost + ragWorker)
// ---------------------------------------------------------------------------

test('ragWorkerHost & ragWorker expose all 8 long-document structure methods end-to-end', async () => {
  const expectedMethods = [
    'upsertDocumentStructure',
    'setDocumentLongDocOverride',
    'saveNodeSummary',
    'saveDocumentOverview',
    'getDocumentStructureMeta',
    'getDocumentOutlineTree',
    'readDocumentSection',
    'searchNodeSummaries',
  ];
  for (const method of expectedMethods) {
    assert.ok(RAG_WORKER_METHODS.includes(method), `RAG_WORKER_METHODS missing ${method}`);
  }
  for (const readMethod of [
    'getDocumentStructureMeta',
    'getDocumentOutlineTree',
    'readDocumentSection',
    'searchNodeSummaries',
  ]) {
    assert.ok(READ_ONLY_METHODS.has(readMethod), `READ_ONLY_METHODS missing ${readMethod}`);
  }

  const dir = makeTempDir('worker-e2e');
  const appPaths = makeAppPaths(dir);
  const workerStore = createRagWorkerStore(appPaths, {
    deferVectorBackfill: true,
    deferFtsRebuild: true,
  });

  try {
    await workerStore.indexDocumentLexical({
      documentKey: 'worker-book',
      title: 'Worker Book',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-w1',
      embeddingModelKey: 'embed-v1',
      totalChunkCount: 6,
      pageCount: 55,
      chunks: [
        { chunkId: 'w-0', chunkIndex: 0, pageIndex: 0, sectionPath: ['Chapter 1'], text: 'Worker chapter one early text.' },
        { chunkId: 'w-1', chunkIndex: 1, pageIndex: 14, sectionPath: ['Chapter 1'], text: 'Worker chapter one mid text.' },
        { chunkId: 'w-2', chunkIndex: 2, pageIndex: 26, sectionPath: ['Chapter 1'], text: 'Worker chapter one late text.' },
        { chunkId: 'w-3', chunkIndex: 3, pageIndex: 30, sectionPath: ['Chapter 2'], text: 'Worker chapter two early text.' },
        { chunkId: 'w-4', chunkIndex: 4, pageIndex: 42, sectionPath: ['Chapter 2'], text: 'Worker chapter two mid text.' },
        { chunkId: 'w-5', chunkIndex: 5, pageIndex: 52, sectionPath: ['Chapter 2'], text: 'Worker chapter two late text.' },
      ],
    });

    const meta = await workerStore.getDocumentStructureMeta({ documentKey: 'worker-book' });
    assert.equal(meta.isLongDocument, true);

    const topOutline = await workerStore.getDocumentOutlineTree({ documentKey: 'worker-book', maxDepth: 1 });
    assert.equal(topOutline.nodes.length, 2);

    const fullOutline = await workerStore.getDocumentOutlineTree({ documentKey: 'worker-book' });
    assert.ok(fullOutline.nodes.length > 2, '55-page 2-chapter book subdivides oversized chapter leaves');
    for (const leaf of fullOutline.nodes.filter((n: any) => n.parentNodeId !== null)) {
      assert.ok((leaf.pageEnd - leaf.pageStart + 1) <= 12, 'every subdivided leaf must be <= 12 pages');
      assert.ok(leaf.chunkCount > 0, 'every subdivided leaf must contain real chunks');
    }

    await workerStore.saveNodeSummary({
      documentKey: 'worker-book',
      sourceType: 'mineru-markdown',
      nodeId: topOutline.nodes[0].nodeId,
      summaryText: 'Worker chapter one summary.',
      summaryStatus: 'ready',
      summaryModelKey: 'test-model',
    });

    const hits = await workerStore.searchNodeSummaries({ queryText: 'summary' });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].documentKey, 'worker-book');

    const section = await workerStore.readDocumentSection({
      documentKey: 'worker-book',
      nodeId: topOutline.nodes[1].nodeId,
    });
    assert.deepEqual(section.chunks.map((c: any) => c.chunkId), ['w-3', 'w-4', 'w-5']);

    const override = await workerStore.setDocumentLongDocOverride({
      documentKey: 'worker-book',
      override: false,
    });
    assert.equal(override.isLongDocument, false);

    const overview = await workerStore.saveDocumentOverview({
      documentKey: 'worker-book',
      overviewStatus: 'ready',
      overviewJson: { ok: true },
      overviewModelKey: 'test-model',
    });
    assert.equal(overview.overviewStatus, 'ready');
  } finally {
    await workerStore.close({ timeoutMs: 2000 });
    cleanupTempDir(dir);
  }
});

// ---------------------------------------------------------------------------
// 6. paper_processing_status.page_count persistence & partial UPSERT preservation
// ---------------------------------------------------------------------------

test('libraryDatabaseStore persists paper_processing_status.page_count via UPSERT, preserves on partial updates, and migrates older DBs', () => {
  const dir = makeTempDir('lib-page-count');
  const appPaths = makeAppPaths(dir);

  // Create a pre-v0.11.0 library DB lacking `paper_processing_status.page_count`.
  const preDb = new DatabaseSync(appPaths.libraryDatabasePath);
  preDb.exec(`
    CREATE TABLE library_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE library_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
    CREATE TABLE categories (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, parent_id TEXT, sort_order INTEGER NOT NULL,
      is_system INTEGER NOT NULL, system_key TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE papers (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, title_zh TEXT, year TEXT, publication TEXT,
      doi TEXT, url TEXT, abstract_text TEXT, imported_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      last_read_at INTEGER, reading_progress REAL NOT NULL, is_favorite INTEGER NOT NULL,
      user_note TEXT, ai_summary TEXT, citation TEXT, source TEXT NOT NULL, sort_order INTEGER NOT NULL
    );
    CREATE TABLE paper_processing_status (
      paper_id TEXT PRIMARY KEY,
      mineru_status TEXT NOT NULL DEFAULT 'unknown',
      mineru_cache_dir TEXT,
      updated_at INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (paper_id) REFERENCES papers(id) ON DELETE CASCADE
    );
    INSERT INTO library_meta VALUES ('initialized', '1'), ('version', '1');
    INSERT INTO papers (id, title, imported_at, updated_at, reading_progress, is_favorite, source, sort_order)
      VALUES ('p-old', 'Pre-migration Thesis', 100, 100, 0, 0, 'local', 0);
    INSERT INTO paper_processing_status (paper_id, mineru_status, mineru_cache_dir, updated_at)
      VALUES ('p-old', 'parsed', '/cache/p-old', 123);
  `);
  preDb.close();

  const libStore = createLibraryStore(appPaths);
  try {
    // Migration added page_count idempotently without losing existing mineru_status/cacheDir.
    const initialStatus = libStore.getPaperProcessingStatus('p-old');
    assert.equal(initialStatus.mineruStatus, 'parsed');
    assert.equal(initialStatus.mineruCacheDir, '/cache/p-old');
    assert.equal(initialStatus.pageCount, null);

    // Partial update setting ONLY pageCount preserves mineruStatus & mineruCacheDir!
    const afterPageCount = libStore.upsertPaperProcessingStatus({
      paperId: 'p-old',
      pageCount: 248,
    });
    assert.equal(afterPageCount.mineruStatus, 'parsed');
    assert.equal(afterPageCount.mineruCacheDir, '/cache/p-old');
    assert.equal(afterPageCount.pageCount, 248);

    // Partial status update omitting pageCount MUST preserve page_count = 248!
    const afterMineruOnly = libStore.upsertPaperProcessingStatus({
      paperId: 'p-old',
      mineruStatus: 'missing',
    });
    assert.equal(afterMineruOnly.mineruStatus, 'missing');
    assert.equal(afterMineruOnly.mineruCacheDir, '/cache/p-old');
    assert.equal(afterMineruOnly.pageCount, 248);

    // Batch partial update also preserves page_count when omitted and updates when provided.
    const updatedCount = libStore.batchUpsertPaperProcessingStatuses([
      { paperId: 'p-old', mineruStatus: 'parsed' },
    ]);
    assert.equal(updatedCount, 1);
    assert.equal(libStore.getPaperProcessingStatus('p-old').pageCount, 248);
    assert.equal(libStore.getPaperProcessingStatus('p-old').mineruStatus, 'parsed');

    // Returned paper & snapshot records expose pageCount cleanly.
    assert.equal(libStore.getPaper('p-old').pageCount, 248);
    assert.equal(libStore.queryPapers({ limit: 10 }).papers[0].pageCount, 248);
    assert.equal(libStore.load().papers.find((p: any) => p.id === 'p-old').pageCount, 248);
    assert.equal(libStore.listPaperProcessingStatusSnapshot({ limit: 10 })[0].pageCount, 248);
  } finally {
    libStore.close();
    cleanupTempDir(dir);
  }
});
