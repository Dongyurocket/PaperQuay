import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { createNoteStore } = require('../electron/backend/noteStore.cjs');
const { createRagStore } = require('../electron/backend/ragStore.cjs');
const { rebuildDocumentChunkXrefs } = require('../electron/backend/rag/indexing.cjs');
const { runBackupExport } = require('../electron/backend/backupExport.cjs');
const { applyPendingBackupRestore, stageBackupImport } = require('../electron/backend/backupImport.cjs');
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
const { handleMessage } = require('../electron/mcp/mcpTools.cjs');
const { buildMineruCachePathCandidates, getMineruJsonPathCandidates } = require('../src/shared/mineruCachePaths.cjs');

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), `paperquay-r4-mcp-${prefix}-`));
}

function cleanupTempDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
  } catch {
    // Windows may briefly hold SQLite handles.
  }
}

function makeAppPaths(dataDir: string, userDataDir?: string) {
  return {
    userDataDir: userDataDir ?? path.dirname(dataDir),
    dataDir,
    configPath: path.join(dataDir, '.settings', 'paperquay.config.json'),
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
    notesDatabasePath: path.join(dataDir, 'paperquay-notes.sqlite'),
    ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite'),
    mineruCacheDir: path.join(dataDir, '.mineru-cache'),
    remotePdfDownloadDir: path.join(dataDir, '.downloads', 'pdfs'),
  };
}

function savePaper(dataDir: string, paper: {
  id: string;
  title: string;
  itemType?: string;
  ragEnabled?: boolean;
  attachments?: any[];
}) {
  const store = createLibraryStore({
    dataDir,
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
  });
  try {
    store.savePaper({
      id: paper.id,
      title: paper.title,
      year: '2026',
      itemType: paper.itemType ?? 'book',
      ragEnabled: paper.ragEnabled !== false,
      authors: [{ id: `a-${paper.id}`, name: 'A. Researcher', sortOrder: 0 }],
      tags: [],
      keywords: [],
      categoryIds: [],
      attachments: paper.attachments ?? [],
      importedAt: Date.now(),
      updatedAt: Date.now(),
    });
    if (paper.ragEnabled === false) {
      store.setPapersRagEnabled([paper.id], false);
    }
  } finally {
    store.close();
  }
}

async function callMcpTool(service: any, name: string, args: Record<string, unknown>, protocolVersion = '2025-06-18') {
  let result: any = null;
  let rpcError: any = null;
  await handleMessage({
    service,
    protocolVersion,
    message: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    },
    sendResult: (_id: unknown, value: any) => {
      result = value;
    },
    sendError: (_id: unknown, code: number, message: string, data?: unknown) => {
      rpcError = { code, message, data };
    },
  });
  return { result, rpcError };
}

function writeMineruCacheHeadings(
  dataDir: string,
  paperId: string,
  paperTitle: string,
  pages: any[][],
) {
  const cacheRoot = path.join(dataDir, '.mineru-cache');
  const cache = buildMineruCachePathCandidates(cacheRoot, {
    workspaceId: `native-library:${paperId}`,
    itemKey: paperId,
    title: paperTitle,
  })[0];
  const jsonPath = getMineruJsonPathCandidates(cache)[0];
  mkdirSync(path.dirname(jsonPath), { recursive: true });
  writeFileSync(jsonPath, JSON.stringify(pages), 'utf8');
  return jsonPath;
}

// ---------------------------------------------------------------------------
// 1. MCP Read-Only Tools: get_paper_outline, search_knowledge_base,
//    read_paper_content, get_document_overview (with JSON-RPC protocol check)
// ---------------------------------------------------------------------------

test('MCP long-doc read-only tools support outline pagination, range search, section reading, and persisted overview', async () => {
  const dir = makeTempDir('core');
  try {
    const paperId = 'book-aero-65';
    const paperTitle = 'Rotorcraft Aerodynamics & Acoustics Handbook';
    savePaper(dir, { id: paperId, title: paperTitle, itemType: 'book', ragEnabled: true });

    // Enable embedding config so hybrid vector range search is also exercised.
    mkdirSync(path.join(dir, '.settings'), { recursive: true });
    writeFileSync(
      path.join(dir, '.settings', 'paperquay.config.json'),
      JSON.stringify({
        settings: {
          embeddingBaseUrl: 'http://127.0.0.1:11434/v1',
          embeddingModel: 'test-embed-4d',
          embeddingDimensions: 4,
        },
      }),
      'utf8',
    );

    const ragStore = createRagStore({ ragDatabasePath: path.join(dir, 'paperquay-rag.sqlite') }, { deferVectorBackfill: true });
    const pdfOutline = [
      { title: 'Preface', pageNumber: 1, items: [] },
      {
        title: 'Chapter 1: Hover Momentum Theory',
        pageNumber: 3,
        items: [
          {
            title: '1.1 Actuator Disk Formulation',
            pageNumber: 3,
            items: [
              { title: '1.1.1 Induced Velocity Profile', pageNumber: 5, items: [] },
            ],
          },
          { title: '1.2 Figure of Merit Limits', pageNumber: 10, items: [] },
        ],
      },
      {
        title: 'Chapter 2: Rotor Aeroacoustics',
        pageNumber: 20,
        items: [
          { title: '2.1 FWH Integral Surface', pageNumber: 20, items: [] },
          { title: '2.2 Broadband Trailing-Edge Noise', pageNumber: 35, items: [] },
        ],
      },
      { title: 'Chapter 3: Experimental Validation', pageNumber: 48, items: [] },
      { title: 'References', pageNumber: 62, items: [] },
    ];

    const chunks = [
      {
        chunkId: 'c-0',
        chunkIndex: 0,
        pageIndex: 0,
        sectionId: 'sec-preface',
        sectionPath: ['Preface'],
        text: 'Preface summarizing handbook scope and notation.',
        embedding: [1, 0, 0, 0],
      },
      {
        chunkId: 'c-1',
        chunkIndex: 1,
        pageIndex: 3,
        sectionId: 'sec-1-1',
        sectionPath: ['Chapter 1: Hover Momentum Theory', '1.1 Actuator Disk Formulation'],
        text: 'Actuator disk momentum balance derives thrust coefficient and hover power loading.',
        embedding: [0.95, 0.05, 0, 0],
      },
      {
        chunkId: 'c-2',
        chunkIndex: 2,
        pageIndex: 5,
        sectionId: 'sec-1-1-1',
        sectionPath: ['Chapter 1: Hover Momentum Theory', '1.1 Actuator Disk Formulation', '1.1.1 Induced Velocity Profile'],
        text: 'Induced velocity distribution peaks near 0.75R under nonuniform inflow with acoustic ripple.',
        embedding: [0.85, 0.15, 0, 0],
      },
      {
        chunkId: 'c-3',
        chunkIndex: 3,
        pageIndex: 11,
        sectionId: 'sec-1-2',
        sectionPath: ['Chapter 1: Hover Momentum Theory', '1.2 Figure of Merit Limits'],
        text: 'Profile drag constrains maximum hover figure of merit to approximately 0.82.',
        embedding: [0.7, 0.3, 0, 0],
      },
      {
        chunkId: 'c-4',
        chunkIndex: 4,
        pageIndex: 21,
        sectionId: 'sec-2-1',
        sectionPath: ['Chapter 2: Rotor Aeroacoustics', '2.1 FWH Integral Surface'],
        text: 'The permeable FWH acoustic analogy captures thickness noise, loading noise, and quadrupole terms.',
        embedding: [0, 1, 0, 0],
      },
      {
        chunkId: 'c-5',
        chunkIndex: 5,
        pageIndex: 36,
        sectionId: 'sec-2-2',
        sectionPath: ['Chapter 2: Rotor Aeroacoustics', '2.2 Broadband Trailing-Edge Noise'],
        text: 'Broadband trailing-edge scattering dominates high-frequency rotor acoustic spectra.',
        embedding: [0, 0.9, 0.1, 0],
      },
      {
        chunkId: 'c-6',
        chunkIndex: 6,
        pageIndex: 50,
        sectionId: 'sec-3',
        sectionPath: ['Chapter 3: Experimental Validation'],
        text: 'Anechoic wind tunnel measurements validate acoustic pressure predictions within 1.4 dB.',
        embedding: [0, 0.1, 0.9, 0],
      },
      {
        chunkId: 'c-7',
        chunkIndex: 7,
        pageIndex: 62,
        sectionId: 'sec-ref',
        sectionPath: ['References'],
        text: '[1] Farassat F. Derivation of Formulations 1 and 1A of Farassat.',
        embedding: [0, 0, 0, 1],
      },
    ];

    ragStore.indexDocument({
      documentKey: paperId,
      title: paperTitle,
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-aero-65',
      embeddingModelKey: 'http://127.0.0.1:11434/v1::test-embed-4d::4',
      totalChunkCount: chunks.length,
      pageCount: 65,
      itemType: 'book',
      pdfOutline,
      chunks,
    });

    const treeBefore = ragStore.getDocumentOutlineTree({ documentKey: paperId, maxDepth: 6 });
    const ch1 = treeBefore.nodes.find((n: any) => n.title.startsWith('Chapter 1'));
    const sec11 = treeBefore.nodes.find((n: any) => n.title.startsWith('1.1 Actuator'));
    const ch2 = treeBefore.nodes.find((n: any) => n.title.startsWith('Chapter 2'));
    assert.ok(ch1 && sec11 && ch2, 'expected Chapter 1, 1.1, and Chapter 2 nodes');

    ragStore.saveNodeSummary({
      documentKey: paperId,
      sourceType: 'mineru-markdown',
      nodeId: ch1.nodeId,
      summaryText: 'Establishes hover momentum theory, induced inflow velocity profile, and figure-of-merit limits (pp. 3-19).',
      summaryStatus: 'ready',
      summaryModelKey: 'gpt-4o-mini',
    });
    ragStore.saveNodeSummary({
      documentKey: paperId,
      sourceType: 'mineru-markdown',
      nodeId: ch2.nodeId,
      summaryText: 'Formulates permeable FWH acoustic analogy and trailing-edge broadband noise scaling (pp. 20-47).',
      summaryStatus: 'ready',
      summaryModelKey: 'gpt-4o-mini',
    });
    ragStore.saveDocumentOverview({
      documentKey: paperId,
      sourceType: 'mineru-markdown',
      overviewStatus: 'ready',
      overviewModelKey: 'gpt-4o-mini',
      docType: 'textbook',
      overviewJson: {
        version: 1,
        docType: 'textbook',
        paperTitle,
        pageCount: 65,
        executiveSummary: 'Comprehensive rotorcraft aerodynamics and aeroacoustics reference.',
        coreThemes: ['Hover momentum theory', 'FWH aeroacoustics', 'Anechoic validation'],
        chapters: [
          {
            nodeId: ch1.nodeId,
            title: ch1.title,
            pageStart: 3,
            pageEnd: 19,
            pageRange: 'pp. 3-19',
            summary: 'Hover momentum theory and induced velocity fundamentals.',
            keyPoints: ['Actuator disk thrust balance (p. 4)'],
          },
          {
            nodeId: ch2.nodeId,
            title: ch2.title,
            pageStart: 20,
            pageEnd: 47,
            pageRange: 'pp. 20-47',
            summary: 'FWH integral surface and broadband trailing-edge noise.',
            keyPoints: ['Permeable surface quadrupole terms (p. 22)'],
          },
        ],
      },
    });
    ragStore.close();

    const service = new PaperQuayKnowledgeService({
      dataDir: dir,
      isAppRunning: () => false,
      embedFn: async () => [0, 0.95, 0.05, 0],
    });
    try {
      // 1) get_paper_outline via MCP tools/call: defaults to maxDepth=2 on long doc when omitted!
      const { result: defaultOutlineRes, rpcError: outlineErr } = await callMcpTool(service, 'get_paper_outline', {
        paperId,
      });
      assert.equal(outlineErr, null);
      assert.equal(defaultOutlineRes.isError, false);
      const defaultOutline = defaultOutlineRes.structuredContent;
      assert.equal(defaultOutline.source, 'rag');
      assert.equal(defaultOutline.isLongDocument, true);
      assert.equal(defaultOutline.outlinePreferred, true);
      assert.equal(defaultOutline.structureSource, 'pdf_outline');
      assert.ok(defaultOutline.structureConfidence >= 0.55);
      assert.equal(defaultOutline.pageCount, 65);
      assert.equal(defaultOutline.docType, 'textbook');
      assert.equal(defaultOutline.locatorState, 'page-grounded');
      assert.ok(defaultOutline.nodes.every((n: any) => n.depth <= 2), 'long doc default maxDepth must be 2');
      assert.equal(defaultOutline.nodes.length, defaultOutline.sections.length);

      const ch1Out = defaultOutline.nodes.find((n: any) => n.nodeId === ch1.nodeId);
      assert.ok(ch1Out);
      assert.equal(ch1Out.pageStart, 3);
      assert.equal(ch1Out.pageNumber, 3);
      assert.equal(ch1Out.hasSummary, true);
      assert.match(ch1Out.summaryPreview, /hover momentum theory/i);
      assert.ok(ch1Out.chunkCount >= 3);
      assert.ok(ch1Out.tokenEstimate > 0);

      // Drill down via parentNodeId to depth-3 child without specifying maxDepth
      const childrenOf11 = service.getPaperOutline({ paperId, parentNodeId: sec11.nodeId });
      assert.equal(childrenOf11.totalCount, 1);
      assert.equal(childrenOf11.nodes[0].depth, 3);
      assert.equal(childrenOf11.nodes[0].title, '1.1.1 Induced Velocity Profile');

      // Paginate through all nodes at maxDepth=3
      const page1 = service.getPaperOutline({ paperId, maxDepth: 3, offset: 0, limit: 4 });
      assert.equal(page1.nodes.length, 4);
      assert.equal(page1.hasMore, true);
      assert.equal(page1.nextOffset, 4);
      const page2 = service.getPaperOutline({ paperId, maxDepth: 3, offset: page1.nextOffset, limit: 4 });
      assert.ok(page2.nodes.length > 0);
      assert.notEqual(page2.nodes[0].nodeId, page1.nodes[0].nodeId);

      // Filter via query matching summary text & title
      const queried = service.getPaperOutline({ paperId, maxDepth: 3, query: 'FWH' });
      assert.ok(queried.nodes.some((n: any) => n.nodeId === ch2.nodeId || n.title.includes('FWH')));

      // 2) search_knowledge_base with range filters (pageStart..pageEnd, sectionIds, sectionPathPrefix, nodeId)
      const byPageRange = await service.searchKnowledgeBase({
        query: 'acoustic',
        paperId,
        mode: 'hybrid',
        pageStart: 48,
        pageEnd: 55,
      });
      assert.equal(byPageRange.retrievalMode, 'hybrid');
      assert.equal(byPageRange.total, 1);
      assert.equal(byPageRange.results[0].chunkId, 'c-6');
      assert.equal(byPageRange.results[0].pageNumber, 51);
      assert.equal(byPageRange.results[0].locatorState, 'page-grounded');
      assert.equal(byPageRange.results[0].sectionId, 'sec-3');
      assert.equal(byPageRange.results[0].sectionPath, 'Chapter 3: Experimental Validation');
      assert.ok(byPageRange.results[0].nodeId);

      const bySectionIds = await service.searchKnowledgeBase({
        query: 'acoustic',
        paperId,
        mode: 'keyword',
        sectionIds: ['sec-2-1'],
      });
      assert.equal(bySectionIds.total, 1);
      assert.equal(bySectionIds.results[0].chunkId, 'c-4');

      const byPrefix = await service.searchKnowledgeBase({
        query: 'acoustic',
        paperId,
        mode: 'keyword',
        sectionPathPrefix: 'Chapter 1: Hover Momentum Theory',
      });
      assert.equal(byPrefix.total, 1);
      assert.equal(byPrefix.results[0].chunkId, 'c-2');

      const byNode = await service.searchKnowledgeBase({
        query: 'acoustic',
        paperId,
        mode: 'hybrid',
        nodeId: ch2.nodeId,
      });
      assert.ok(byNode.total >= 2, 'nodeId filter must include descendant sections of Chapter 2');
      assert.ok(byNode.results.every((r: any) => r.pageNumber >= 20 && r.pageNumber <= 47));
      assert.ok(byNode.results.every((r: any) => r.locatorState === 'page-grounded'));

      // 3) read_paper_content by nodeId and sectionId
      const ch1Content = service.readPaperContent({ paperId, nodeId: ch1.nodeId, limit: 2, offset: 0 });
      assert.equal(ch1Content.nodeId, ch1.nodeId);
      assert.equal(ch1Content.sectionTitle, ch1.title);
      assert.equal(ch1Content.matchedTotal, 3);
      assert.equal(ch1Content.chunks.length, 2);
      assert.equal(ch1Content.hasMore, true);
      assert.equal(ch1Content.nextOffset, 2);
      assert.equal(ch1Content.pageStart, 3);
      assert.match(String(ch1Content.pageRange), /^pp\. 3-/);
      assert.equal(ch1Content.locatorState, 'page-grounded');

      const ch1Page2 = service.readPaperContent({ paperId, nodeId: ch1.nodeId, limit: 2, offset: ch1Content.nextOffset });
      assert.equal(ch1Page2.chunks.length, 1);
      assert.equal(ch1Page2.chunks[0].chunkId, 'c-3');
      assert.equal(ch1Page2.hasMore, false);

      const sec22Content = service.readPaperContent({ paperId, sectionId: 'sec-2-2' });
      assert.equal(sec22Content.total, 1);
      assert.equal(sec22Content.chunks[0].chunkId, 'c-5');
      assert.equal(sec22Content.sectionTitle, '2.2 Broadband Trailing-Edge Noise');
      assert.equal(sec22Content.locatorState, 'page-grounded');

      // Mutual exclusivity guards
      assert.throws(() => service.readPaperContent({ paperId, nodeId: ch1.nodeId, sectionId: 'sec-1-1' }), /mutually exclusive/i);
      assert.throws(() => service.readPaperContent({ paperId, nodeId: ch1.nodeId, pageStart: 1 }), /mutually exclusive/i);
      assert.throws(() => service.readPaperContent({ paperId, sectionId: 'sec-1-1', blockId: 'b1' }), /mutually exclusive/i);

      // 4) get_document_overview via MCP tools/call (zero LLM calls, persisted overview & chapter cards)
      const { result: overviewRes, rpcError: overviewErr } = await callMcpTool(service, 'get_document_overview', {
        paperId,
        maxDepth: 2,
        limit: 4,
        offset: 0,
      });
      assert.equal(overviewErr, null);
      assert.equal(overviewRes.isError, false);
      const overview = overviewRes.structuredContent;
      assert.equal(overview.paperId, paperId);
      assert.equal(overview.ragPaused, false);
      assert.equal(overview.overviewStatus, 'ready');
      assert.equal(overview.overviewModelKey, 'gpt-4o-mini');
      assert.equal(overview.pageCount, 65);
      assert.equal(overview.isLongDocument, true);
      assert.equal(overview.completedNodeCount, 2);
      assert.equal(overview.nodes.length, 4);
      assert.equal(overview.hasMore, true);
      assert.equal(overview.nextOffset, 4);
      assert.equal(overview.locatorState, 'page-grounded');
      assert.match(overview.overview.executiveSummary, /aeroacoustics reference/i);
      assert.ok(overview.chapters.some((c: any) => c.nodeId === ch1.nodeId && c.hasSummary && /hover momentum/i.test(c.summaryText)));

      const overviewNoSummaries = service.getDocumentOverview({ paperId, includeNodeSummaries: false, maxDepth: 1 });
      const ch1Slim = overviewNoSummaries.nodes.find((n: any) => n.nodeId === ch1.nodeId);
      assert.equal(ch1Slim.hasSummary, true);
      assert.equal(ch1Slim.summaryText, null);
      assert.equal(ch1Slim.summaryPreview, null);
    } finally {
      service.close();
    }
  } finally {
    cleanupTempDir(dir);
  }
});

// ---------------------------------------------------------------------------
// 2. Legacy pre-v0.11 SQLite Degradation (ZERO SQL errors!)
// ---------------------------------------------------------------------------

test('all 4 MCP long-doc tools degrade cleanly on pre-v0.11 SQLite databases missing derived tables and new columns', async () => {
  const dir = makeTempDir('legacy-db');
  try {
    // Legacy library DB without paper_processing_status.page_count
    const lib = new DatabaseSync(path.join(dir, 'paperquay-library.sqlite'));
    lib.exec(`
      CREATE TABLE papers (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, title_zh TEXT, year TEXT,
        publication TEXT, doi TEXT, url TEXT, abstract_text TEXT, item_type TEXT,
        imported_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, is_favorite INTEGER NOT NULL,
        user_note TEXT, ai_summary TEXT, citation TEXT, source TEXT NOT NULL,
        sort_order INTEGER NOT NULL, rag_enabled INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE authors (id TEXT NOT NULL, paper_id TEXT NOT NULL, name TEXT NOT NULL, given_name TEXT, family_name TEXT, sort_order INTEGER NOT NULL);
      CREATE TABLE tags (id TEXT NOT NULL, paper_id TEXT NOT NULL, name TEXT NOT NULL, color TEXT, sort_order INTEGER NOT NULL);
      CREATE TABLE paper_keywords (paper_id TEXT NOT NULL, keyword TEXT NOT NULL, sort_order INTEGER NOT NULL);
      CREATE TABLE paper_categories (paper_id TEXT NOT NULL, category_id TEXT NOT NULL, sort_order INTEGER NOT NULL);
      CREATE TABLE attachments (id TEXT PRIMARY KEY, paper_id TEXT NOT NULL, kind TEXT NOT NULL, stored_path TEXT NOT NULL, relative_path TEXT, file_name TEXT NOT NULL, file_size INTEGER NOT NULL, created_at INTEGER NOT NULL, missing INTEGER NOT NULL);
      CREATE TABLE paper_processing_status (paper_id TEXT PRIMARY KEY, mineru_status TEXT);
      INSERT INTO papers (id, title, item_type, imported_at, updated_at, is_favorite, source, sort_order, rag_enabled)
      VALUES ('legacy-1', 'Legacy Pre-v0.11 Paper', 'journalArticle', 1, 1, 0, 'local', 0, 1);
      INSERT INTO paper_processing_status (paper_id, mineru_status) VALUES ('legacy-1', 'parsed');
    `);
    lib.close();

    // Legacy RAG DB missing rag_documents, rag_nodes, rag_nodes_fts, rag_chunk_xrefs,
    // rag_chunks.node_id, and rag_indexes.lexical_ready_at!
    const rag = new DatabaseSync(path.join(dir, 'paperquay-rag.sqlite'));
    rag.exec(`
      CREATE TABLE rag_indexes (
        document_key TEXT NOT NULL, source_type TEXT NOT NULL, status TEXT NOT NULL, indexed_at INTEGER NOT NULL
      );
      CREATE TABLE rag_chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        document_key TEXT NOT NULL,
        source_type TEXT NOT NULL,
        chunk_id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        page_index INTEGER,
        block_id TEXT,
        section_id TEXT,
        section_path TEXT,
        text TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE rag_chunks_fts USING fts5(text, content='rag_chunks', content_rowid='id', tokenize='unicode61');
      CREATE TRIGGER rag_chunks_ai AFTER INSERT ON rag_chunks BEGIN
        INSERT INTO rag_chunks_fts(rowid, text) VALUES (new.id, new.text);
      END;
      INSERT INTO rag_indexes VALUES ('legacy-1', 'mineru-markdown', 'ready', 1);
      INSERT INTO rag_chunks (document_key, source_type, chunk_id, chunk_index, page_index, block_id, section_id, section_path, text)
      VALUES
        ('legacy-1', 'mineru-markdown', 'lc-0', 0, 0, 'page-1-block-2', 'sec-intro', '1 Introduction', 'Legacy intro discussing blade loading.'),
        ('legacy-1', 'mineru-markdown', 'lc-1', 1, 3, 'page-4-block-2', 'sec-method', '2 Method > 2.1 Solver', 'Legacy solver discussing acoustic wake.');
    `);
    rag.close();

    const service = new PaperQuayKnowledgeService({ dataDir: dir, isAppRunning: () => false });
    try {
      // 1) get_document_overview degrades gracefully with overviewStatus='none' & warning
      const overview = service.getDocumentOverview({ paperId: 'legacy-1' });
      assert.equal(overview.overviewStatus, 'none');
      assert.deepEqual(overview.nodes, []);
      assert.deepEqual(overview.chapters, []);
      assert.equal(overview.locatorState, 'source-limited');
      assert.match(String(overview.warning), /legacy/i);

      // 2) get_paper_outline degrades to rag_chunks fallback with pagination + query
      const outline = service.getPaperOutline({ paperId: 'legacy-1', offset: 0, limit: 1 });
      assert.equal(outline.source, 'rag');
      assert.equal(outline.total, 2);
      assert.equal(outline.sections.length, 1);
      assert.equal(outline.hasMore, true);
      assert.equal(outline.nextOffset, 1);
      assert.equal(outline.locatorState, 'page-grounded');

      const filteredOutline = service.getPaperOutline({ paperId: 'legacy-1', query: 'Solver' });
      assert.equal(filteredOutline.total, 1);
      assert.equal(filteredOutline.sections[0].title, '2.1 Solver');

      // 3) search_knowledge_base works with pageStart..pageEnd, sectionIds, sectionPathPrefix, and nodeId (no SQL crash!)
      const searchPage = await service.searchKnowledgeBase({
        query: 'acoustic',
        paperId: 'legacy-1',
        mode: 'keyword',
        pageStart: 3,
        pageEnd: 5,
      });
      assert.equal(searchPage.total, 1);
      assert.equal(searchPage.results[0].chunkId, 'lc-1');
      assert.equal(searchPage.results[0].nodeId, null);

      const searchMissingNode = await service.searchKnowledgeBase({
        query: 'acoustic',
        paperId: 'legacy-1',
        mode: 'keyword',
        nodeId: 'n-missing',
      });
      assert.equal(searchMissingNode.total, 0);

      // 4) read_paper_content works with sectionId on legacy DB
      const bySec = service.readPaperContent({ paperId: 'legacy-1', sectionId: 'sec-method' });
      assert.equal(bySec.total, 1);
      assert.equal(bySec.chunks[0].chunkId, 'lc-1');
      assert.equal(bySec.locatorState, 'page-grounded');
    } finally {
      service.close();
    }
  } finally {
    cleanupTempDir(dir);
  }
});

// ---------------------------------------------------------------------------
// 3. Strict ADR-0003 3-Point rag_enabled = 0 Exclusion Across All 4 Tools
// ---------------------------------------------------------------------------

test('ADR-0003: rag_enabled = 0 excludes persisted RAG data across all 4 tools while preserving MinerU file fallbacks', async () => {
  const dir = makeTempDir('adr0003');
  try {
    const paperId = 'paused-book';
    const paperTitle = 'Paused Confidential Monograph';
    savePaper(dir, { id: paperId, title: paperTitle, itemType: 'book', ragEnabled: false });

    const ragStore = createRagStore({ ragDatabasePath: path.join(dir, 'paperquay-rag.sqlite') }, { deferVectorBackfill: true });
    ragStore.indexDocumentLexical({
      documentKey: `native-library:${paperId}`,
      title: paperTitle,
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-paused',
      embeddingModelKey: 'lexical-v1',
      totalChunkCount: 2,
      pageCount: 60,
      itemType: 'book',
      pdfOutline: [
        { title: 'Secret RAG Chapter 1', pageNumber: 1, items: [] },
        { title: 'Secret RAG Chapter 2', pageNumber: 30, items: [] },
      ],
      chunks: [
        {
          chunkId: 'sec-c1',
          chunkIndex: 0,
          pageIndex: 0,
          sectionId: 'rag-sec-1',
          sectionPath: ['Secret RAG Chapter 1'],
          text: 'CONFIDENTIAL_RAG_TOKEN_ALPHA in chapter 1.',
        },
        {
          chunkId: 'sec-c2',
          chunkIndex: 1,
          pageIndex: 30,
          sectionId: 'rag-sec-2',
          sectionPath: ['Secret RAG Chapter 2'],
          text: 'CONFIDENTIAL_RAG_TOKEN_BETA in chapter 2.',
        },
      ],
    });
    const ragNodes = ragStore.getDocumentOutlineTree({ documentKey: `native-library:${paperId}` }).nodes;
    const secretNodeId = ragNodes[0].nodeId;
    ragStore.saveNodeSummary({
      documentKey: `native-library:${paperId}`,
      sourceType: 'mineru-markdown',
      nodeId: secretNodeId,
      summaryText: 'CONFIDENTIAL_SUMMARY_MUST_NOT_LEAK',
      summaryStatus: 'ready',
      summaryModelKey: 'm1',
    });
    ragStore.saveDocumentOverview({
      documentKey: `native-library:${paperId}`,
      sourceType: 'mineru-markdown',
      overviewStatus: 'ready',
      overviewJson: { executiveSummary: 'CONFIDENTIAL_OVERVIEW_MUST_NOT_LEAK' },
      overviewModelKey: 'm1',
    });
    ragStore.close();

    // Also provide a local MinerU cache with distinct heading text to verify safe file fallback!
    writeMineruCacheHeadings(dir, paperId, paperTitle, [
      [
        { type: 'title', content: { text: '1 Public MinerU Heading' }, text_level: 1 },
        { type: 'text', content: { text: 'Public MinerU paragraph body on page 1.' } },
      ],
      [
        { type: 'title', content: { text: '2 Second MinerU Heading' }, text_level: 1 },
        { type: 'text', content: { text: 'Public MinerU paragraph body on page 2.' } },
      ],
    ]);

    const service = new PaperQuayKnowledgeService({ dataDir: dir, isAppRunning: () => false });
    try {
      // 1) get_document_overview must withhold RAG overview & summaries
      const overview = service.getDocumentOverview({ paperId });
      assert.equal(overview.ragPaused, true);
      assert.equal(overview.excluded, true);
      assert.equal(overview.overviewStatus, 'excluded');
      assert.equal(overview.overview, null);
      assert.deepEqual(overview.chapters, []);
      assert.deepEqual(overview.nodes, []);
      assert.equal(overview.locatorState, 'source-limited');
      assert.doesNotMatch(JSON.stringify(overview), /CONFIDENTIAL/);

      // 2) get_paper_outline must skip rag_nodes and fall back to MinerU cache headings
      const outline = service.getPaperOutline({ paperId });
      assert.equal(outline.source, 'mineru');
      assert.equal(outline.total, 2);
      assert.equal(outline.sections[0].title, '1 Public MinerU Heading');
      assert.doesNotMatch(JSON.stringify(outline), /Secret RAG Chapter|CONFIDENTIAL/);

      // 3) search_knowledge_base must return 0 hits across plain and range-filtered calls
      const s1 = await service.searchKnowledgeBase({ query: 'CONFIDENTIAL_RAG_TOKEN_ALPHA', paperId, mode: 'keyword' });
      const s2 = await service.searchKnowledgeBase({
        query: 'CONFIDENTIAL_RAG_TOKEN_ALPHA',
        mode: 'keyword',
        pageStart: 1,
        pageEnd: 40,
        nodeId: secretNodeId,
      });
      assert.equal(s1.total, 0);
      assert.equal(s2.total, 0);

      // 4) read_paper_content must NEVER leak RAG chunks; nodeId matching MinerU heading uses mineru-cache fallback
      const pageRead = service.readPaperContent({ paperId, pageNumber: 1 });
      assert.equal(pageRead.total, 0);

      const ragNodeRead = service.readPaperContent({ paperId, nodeId: secretNodeId });
      assert.equal(ragNodeRead.total, 0);
      assert.equal(ragNodeRead.ragExcluded, true);
      assert.doesNotMatch(JSON.stringify(ragNodeRead), /CONFIDENTIAL/);

      const mineruNodeId = outline.sections[0].nodeId;
      const mineruSectionRead = service.readPaperContent({ paperId, nodeId: mineruNodeId });
      assert.equal(mineruSectionRead.ragExcluded, true);
      assert.equal(mineruSectionRead.effectiveSource, 'mineru-cache');
      assert.equal(mineruSectionRead.sectionTitle, '1 Public MinerU Heading');
      assert.equal(mineruSectionRead.locatorState, 'page-grounded');
      assert.ok(mineruSectionRead.chunks.some((c: any) => /Public MinerU paragraph body on page 1/.test(c.text)));
      assert.doesNotMatch(JSON.stringify(mineruSectionRead), /CONFIDENTIAL/);
    } finally {
      service.close();
    }
  } finally {
    cleanupTempDir(dir);
  }
});

// ---------------------------------------------------------------------------
// 4. 500-Page Synthetic Long-Document E2E Regression (20 chapters, 2,250 chunks)
// ---------------------------------------------------------------------------

test('500-page / 2,250-chunk synthetic textbook E2E: Phase 1 indexing, leaf subdivision, page-480 2-char CJK FTS, 3-level formulas, xrefs, and MCP tools', async () => {
  const dir = makeTempDir('500p-e2e');
  try {
    const paperId = 'textbook-500p';
    const paperTitle = 'Modern Rotorcraft Aeroacoustics & Unsteady Aerodynamics (500p)';
    savePaper(dir, { id: paperId, title: paperTitle, itemType: 'book', ragEnabled: true });

    // Build 20 chapters spanning pages 1..480 (24 pages each -> >12p forces oversized leaf subdivision!),
    // plus Appendix A (pp. 481-492) and References (pp. 493-500).
    const pdfOutline: Array<{ title: string; pageNumber: number; items: any[] }> = [];
    for (let ch = 1; ch <= 20; ch += 1) {
      const startPage = (ch - 1) * 24 + 1; // ch 1 => 1..24, ..., ch 20 => 457..480
      pdfOutline.push({
        title: `第${ch}章 Chapter ${ch}: Rotorcraft Topic ${ch}`,
        pageNumber: startPage,
        items: [],
      });
    }
    pdfOutline.push({ title: 'Appendix A: Asymptotic Derivations', pageNumber: 481, items: [] });
    pdfOutline.push({ title: 'References', pageNumber: 493, items: [] });

    // Exactly 2,250 chunks across 500 pages (4 or 5 chunks per page -> 4.5 avg * 500 = 2,250).
    const chunks: Array<{
      chunkId: string;
      chunkIndex: number;
      pageIndex: number;
      blockId: string;
      sectionId: string;
      sectionPath: string[];
      text: string;
    }> = [];
    let chunkIndex = 0;
    for (let page = 0; page < 500; page += 1) {
      const chunksOnPage = page % 2 === 0 ? 5 : 4; // (5+4)/2 * 500 = 2,250
      const pageNum = page + 1;
      let secTitle: string;
      let secId: string;
      if (pageNum <= 480) {
        const ch = Math.floor((pageNum - 1) / 24) + 1;
        secTitle = `第${ch}章 Chapter ${ch}: Rotorcraft Topic ${ch}`;
        secId = `sec-ch-${ch}`;
      } else if (pageNum <= 492) {
        secTitle = 'Appendix A: Asymptotic Derivations';
        secId = 'sec-app-a';
      } else {
        secTitle = 'References';
        secId = 'sec-refs';
      }

      for (let sub = 0; sub < chunksOnPage; sub += 1) {
        let text = `Page ${pageNum} paragraph ${sub + 1} in ${secTitle} analyzing unsteady inflow and blade loading.`;
        if (pageNum === 55 && sub === 0) {
          text = 'Governing hover thrust balance is written as $$T = 2 \\rho A v_i^2 \\tag{3.2.1}$$ for ideal rotor inflow.';
        } else if (pageNum === 270 && sub === 0) {
          text = 'Far-field acoustic pressure integral is given by $$p\'(x,t) = p_T\'(x,t) + p_L\'(x,t) \\tag{12.104}$$ with permeable FWH formulation.';
        } else if (pageNum === 450 && sub === 0) {
          text = 'Table 19.2: Wind-tunnel acoustic benchmark SPL comparison across tip Mach 0.55 to 0.72.';
        } else if (pageNum === 480 && sub === 0) {
          // Page 480 (0-based 479): rare 2-char CJK term "涡环" + cross-references to Eq. (3.2.1), Eq. (12.104), Eq. (A.12), Table 19.2!
          text = '在下降飞行晚期出现显著涡环不稳定模态，需结合式(3.2.1)、参见式(12.104)、式(A.12)与见表 19.2 进行综合修正。';
        } else if (pageNum === 485 && sub === 0) {
          text = 'Appendix asymptotic closure yields $$\\kappa_A = \\frac{\\Gamma_0}{2\\pi r_c} \\tag{A.12}$$ for vortex core roll-up.';
        }
        chunks.push({
          chunkId: `tb-c-${chunkIndex}`,
          chunkIndex,
          pageIndex: page,
          blockId: `page-${pageNum}-block-${sub + 1}`,
          sectionId: secId,
          sectionPath: [secTitle],
          text,
        });
        chunkIndex += 1;
      }
    }
    assert.equal(chunks.length, 2250);

    const ragDbPath = path.join(dir, 'paperquay-rag.sqlite');
    const ragStore = createRagStore({ ragDatabasePath: ragDbPath }, { deferVectorBackfill: true });
    ragStore.indexDocumentLexical({
      documentKey: paperId,
      title: paperTitle,
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-500p',
      embeddingModelKey: 'lexical-500p',
      totalChunkCount: chunks.length,
      pageCount: 500,
      itemType: 'book',
      pdfOutline,
      chunks,
    });

    // Verify derived metadata & PageIndex leaf subdivision directly on ragStore
    const meta = ragStore.getDocumentStructureMeta({ documentKey: paperId });
    assert.ok(meta);
    assert.equal(meta.isLongDocument, true);
    assert.equal(meta.outlinePreferred, true);
    assert.equal(meta.pageCount, 500);
    assert.equal(meta.totalChunkCount, 2250);
    assert.equal(meta.structureSource, 'pdf_outline');

    const topChapters = ragStore.getDocumentOutlineTree({ documentKey: paperId, maxDepth: 1 });
    assert.equal(topChapters.totalCount, 22); // 20 chapters + Appendix A + References
    const ch20 = topChapters.nodes.find((n: any) => n.title.includes('Chapter 20'));
    assert.ok(ch20, 'Chapter 20 node must exist');
    const ch20Leaves = ragStore.getDocumentOutlineTree({ documentKey: paperId, parentNodeId: ch20.nodeId });
    assert.ok(ch20Leaves.totalCount >= 2, `24-page Chapter 20 must subdivide into >= 2 leaves, got ${ch20Leaves.totalCount}`);
    for (const leaf of ch20Leaves.nodes) {
      assert.match(leaf.nodeId, /-p\d+$/, 'subdivided leaf nodeId must carry -p<k> suffix');
      assert.ok((leaf.pageEnd - leaf.pageStart + 1) <= 12, 'subdivided leaf span must be <= 12 pages');
    }

    // Verify 1-hop rag_chunk_xrefs populated from page-480 chunk -> (3.2.1), (12.104), (A.12), Table 19.2
    const verifyDb = new DatabaseSync(ragDbPath, { readOnly: true });
    const xrefRows = verifyDb.prepare(`
      SELECT target_kind AS kind, target_label AS label
      FROM rag_chunk_xrefs
      WHERE document_key = ?
      ORDER BY target_kind, target_label
    `).all(paperId);
    verifyDb.close();
    assert.ok(xrefRows.some((r: any) => r.kind === 'equation' && r.label === '3.2.1'), 'xref to Eq. (3.2.1) expected');
    assert.ok(xrefRows.some((r: any) => r.kind === 'equation' && r.label === '12.104'), 'xref to Eq. (12.104) expected');
    assert.ok(xrefRows.some((r: any) => r.kind === 'equation' && r.label === 'A.12'), 'xref to Eq. (A.12) expected');
    assert.ok(xrefRows.some((r: any) => r.kind === 'table' && r.label === '19.2'), 'xref to Table 19.2 expected');

    // Verify 1-hop xref context expansion brings definition chunk when retrieving page-480 chunk
    const page480Chunk = chunks.find((c) => c.pageIndex === 479)!;
    const expanded = ragStore.expandPostRerankContext({
      documentKey: paperId,
      sourceType: 'mineru-markdown',
      chunks: [{
        documentKey: paperId,
        sourceType: 'mineru-markdown',
        chunkId: page480Chunk.chunkId,
        chunkIndex: page480Chunk.chunkIndex,
        pageIndex: page480Chunk.pageIndex,
        text: page480Chunk.text,
      }],
      maxXrefItems: 4,
      maxXrefTokens: 1200,
    });
    assert.ok(expanded.xrefAddedCount >= 2, `1-hop xref expansion must resolve formula/table targets, got ${expanded.xrefAddedCount}`);
    assert.ok(expanded.results.some((r: any) => /\\tag\{3\.2\.1\}|\\tag\{12\.104\}|\\tag\{A\.12\}/.test(r.text)));

    // Persist chapter summary + document overview for MCP get_document_overview verification
    ragStore.saveNodeSummary({
      documentKey: paperId,
      sourceType: 'mineru-markdown',
      nodeId: ch20.nodeId,
      summaryText: '第20章分析下降飞行涡环不稳定模态并关联式(3.2.1)与表 19.2（pp. 457-480）。',
      summaryStatus: 'ready',
      summaryModelKey: 'gpt-4o-mini',
    });
    ragStore.saveDocumentOverview({
      documentKey: paperId,
      sourceType: 'mineru-markdown',
      overviewStatus: 'ready',
      overviewModelKey: 'gpt-4o-mini',
      docType: 'textbook',
      overviewJson: {
        version: 1,
        docType: 'textbook',
        paperTitle,
        pageCount: 500,
        executiveSummary: '500-page rotorcraft aerodynamics and aeroacoustics textbook.',
      },
    });
    ragStore.close();

    // Exercise MCP service end-to-end on the 500-page Phase-1 lexically indexed textbook!
    const service = new PaperQuayKnowledgeService({ dataDir: dir, isAppRunning: () => false });
    try {
      // Late-chapter (page 480) 2-char CJK FTS recall!
      const cjkSearch = await service.searchKnowledgeBase({
        query: '涡环',
        paperId,
        mode: 'keyword',
      });
      assert.ok(cjkSearch.total >= 1, '2-char CJK term at page 480 must be recalled via FTS5');
      assert.equal(cjkSearch.results[0].pageNumber, 480);
      assert.ok(cjkSearch.results[0].channels.includes('fts'));
      assert.equal(cjkSearch.results[0].locatorState, 'page-grounded');

      // 3-level formula recall + range-filtered retrieval
      const eqSearch = await service.searchKnowledgeBase({
        query: '式(12.104)',
        paperId,
        mode: 'keyword',
        pageStart: 265,
        pageEnd: 275,
      });
      assert.ok(eqSearch.total >= 1);
      assert.equal(eqSearch.results[0].pageNumber, 270);
      assert.match(eqSearch.results[0].text, /\\tag\{12\.104\}/);

      const nodeScoped = await service.searchKnowledgeBase({
        query: '涡环',
        paperId,
        mode: 'keyword',
        nodeId: ch20.nodeId,
      });
      assert.equal(nodeScoped.total, 1);
      assert.equal(nodeScoped.results[0].pageNumber, 480);

      // MCP get_paper_outline pagination + parentNodeId drill-down
      const outlinePage1 = service.getPaperOutline({ paperId, offset: 0, limit: 15 });
      assert.equal(outlinePage1.isLongDocument, true);
      assert.equal(outlinePage1.outlinePreferred, true);
      assert.equal(outlinePage1.pageCount, 500);
      assert.equal(outlinePage1.nodes.length, 15);
      assert.equal(outlinePage1.hasMore, true);
      assert.equal(outlinePage1.nextOffset, 15);

      const ch20ChildrenMcp = service.getPaperOutline({ paperId, parentNodeId: ch20.nodeId });
      assert.ok(ch20ChildrenMcp.totalCount >= 2);
      const lateLeaf = ch20ChildrenMcp.nodes[ch20ChildrenMcp.nodes.length - 1];
      assert.equal(lateLeaf.pageEnd, 480);

      // MCP read_paper_content(nodeId) on late subdivided leaf
      const leafContent = service.readPaperContent({ paperId, nodeId: lateLeaf.nodeId, limit: 100 });
      assert.equal(leafContent.nodeId, lateLeaf.nodeId);
      assert.equal(leafContent.locatorState, 'page-grounded');
      assert.ok(leafContent.chunks.some((c: any) => c.pageNumber === 480 && c.text.includes('涡环')));

      // MCP get_document_overview on 500p textbook
      const docOverview = service.getDocumentOverview({ paperId, maxDepth: 1, limit: 30 });
      assert.equal(docOverview.overviewStatus, 'ready');
      assert.equal(docOverview.pageCount, 500);
      assert.equal(docOverview.isLongDocument, true);
      assert.equal(docOverview.completedNodeCount, 1);
      assert.equal(docOverview.locatorState, 'page-grounded');
      assert.ok(docOverview.chapters.some((c: any) => c.nodeId === ch20.nodeId && c.summaryText?.includes('涡环')));
    } finally {
      service.close();
    }
  } finally {
    cleanupTempDir(dir);
  }
});

// ---------------------------------------------------------------------------
// 5. .pqbackup Export / Restore & Deterministic Derived Table Rebuild Smoke
// ---------------------------------------------------------------------------

test('.pqbackup export/restore preserves derived long-doc tables for MCP and allows deterministic rebuild from rag_chunks', async () => {
  const rootDir = makeTempDir('pqbackup-smoke');
  try {
    const srcUserData = path.join(rootDir, 'src-user');
    const srcDataDir = path.join(srcUserData, 'PaperQuay');
    const srcStorageDir = path.join(srcUserData, 'Storage');
    const srcTranslatedDir = path.join(srcUserData, 'Translated');
    const backupFile = path.join(rootDir, 'r4-longdoc.pqbackup');
    const password = 'release4-backup-passphrase';

    mkdirSync(path.join(srcDataDir, '.settings'), { recursive: true });
    mkdirSync(srcStorageDir, { recursive: true });
    mkdirSync(srcTranslatedDir, { recursive: true });
    writeFileSync(path.join(srcDataDir, '.settings', 'paperquay.config.json'), JSON.stringify({
      version: 1,
      settings: { mineruCacheDir: '', remotePdfDownloadDir: '' },
    }), 'utf8');

    const pdfPath = path.join(srcStorageDir, 'book-backup.pdf');
    const pdfBytes = Buffer.from('%PDF-1.4 synthetic textbook bytes\n');
    writeFileSync(pdfPath, pdfBytes);

    const srcPaths = makeAppPaths(srcDataDir, srcUserData);
    const libStore = createLibraryStore(srcPaths);
    const library = libStore.load();
    library.settings.storageDir = srcStorageDir;
    library.settings.translatedPdfDir = srcTranslatedDir;
    libStore.save(library);
    libStore.savePaper({
      id: 'bk-book-1',
      title: 'Backup Roundtrip Long Monograph',
      year: '2026',
      itemType: 'book',
      ragEnabled: true,
      authors: [{ id: 'au-1', name: 'B. Author', sortOrder: 0 }],
      tags: [{ id: 'tag-bk-1', name: 'longdoc', color: null }],
      keywords: [],
      categoryIds: [],
      attachments: [{
        id: 'att-bk-1',
        kind: 'pdf',
        storedPath: pdfPath,
        relativePath: 'book-backup.pdf',
        fileName: 'book-backup.pdf',
        mimeType: 'application/pdf',
        fileSize: pdfBytes.length,
        createdAt: Date.now(),
        missing: false,
      }],
      importedAt: Date.now(),
      updatedAt: Date.now(),
    });

    const noteStore = createNoteStore(srcPaths);
    noteStore.createNote({
      paperId: 'bk-book-1',
      title: 'Backup Reading Note',
      content: 'Initial note before backup.',
      tags: ['backup'],
    });

    const ragStore = createRagStore(srcPaths, { deferVectorBackfill: true });
    ragStore.indexDocumentLexical({
      documentKey: 'bk-book-1',
      title: 'Backup Roundtrip Long Monograph',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-bk-1',
      embeddingModelKey: 'lexical-bk-1',
      totalChunkCount: 4,
      pageCount: 54,
      itemType: 'book',
      pdfOutline: [
        { title: 'Chapter 1: Foundations', pageNumber: 1, items: [] },
        { title: 'Chapter 2: Applications', pageNumber: 28, items: [] },
      ],
      chunks: [
        {
          chunkId: 'bk-c0',
          chunkIndex: 0,
          pageIndex: 0,
          sectionId: 'bk-sec-1',
          sectionPath: ['Chapter 1: Foundations'],
          text: 'Core relation: $$E = mc^2 \\tag{1.1}$$ establishes energy equivalence.',
        },
        {
          chunkId: 'bk-c1',
          chunkIndex: 1,
          pageIndex: 10,
          sectionId: 'bk-sec-1',
          sectionPath: ['Chapter 1: Foundations'],
          text: 'Further derivations extend Eq. (1.1) to relativistic frames.',
        },
        {
          chunkId: 'bk-c2',
          chunkIndex: 2,
          pageIndex: 28,
          sectionId: 'bk-sec-2',
          sectionPath: ['Chapter 2: Applications'],
          text: 'Chapter 2 applies Eq. (1.1) in propulsion system design.',
        },
        {
          chunkId: 'bk-c3',
          chunkIndex: 3,
          pageIndex: 50,
          sectionId: 'bk-sec-2',
          sectionPath: ['Chapter 2: Applications'],
          text: 'Closing remarks on propulsion efficiency benchmarks.',
        },
      ],
    });
    const srcTree = ragStore.getDocumentOutlineTree({ documentKey: 'bk-book-1', maxDepth: 1 });
    const srcCh1 = srcTree.nodes[0];
    ragStore.saveNodeSummary({
      documentKey: 'bk-book-1',
      sourceType: 'mineru-markdown',
      nodeId: srcCh1.nodeId,
      summaryText: 'Summarizes Chapter 1 foundations and Eq. (1.1).',
      summaryStatus: 'ready',
      summaryModelKey: 'gpt-4o-mini',
    });
    ragStore.saveDocumentOverview({
      documentKey: 'bk-book-1',
      sourceType: 'mineru-markdown',
      overviewStatus: 'ready',
      overviewModelKey: 'gpt-4o-mini',
      docType: 'textbook',
      overviewJson: { version: 1, executiveSummary: 'Restorable monograph overview.' },
    });

    // Export .pqbackup with RAG database included (matching backend.cjs ragStore.available = true)
    const exportResult = await runBackupExport(
      {
        appPaths: srcPaths,
        store: libStore,
        noteStore,
        ragStore: { ...ragStore, available: true },
      },
      {
        destinationPath: backupFile,
        password,
        options: { includeRag: true, includeDerived: false, includeVault: false, verifyAfterExport: true },
        rendererState: {},
      },
    );
    assert.equal(exportResult.ok, true);
    assert.equal(exportResult.verified, true);
    assert.equal(exportResult.counts.ragChunks, 4);

    ragStore.close();
    noteStore.close();
    libStore.close();

    // Restore into a fresh isolated destination directory
    const dstUserData = path.join(rootDir, 'dst-user');
    const dstDataDir = path.join(dstUserData, 'PaperQuay');
    const dstLibraryDir = path.join(dstUserData, 'RestoredLibrary');
    const dstTranslatedDir = path.join(dstUserData, 'RestoredTranslated');
    mkdirSync(path.join(dstDataDir, '.settings'), { recursive: true });
    mkdirSync(dstLibraryDir, { recursive: true });
    mkdirSync(dstTranslatedDir, { recursive: true });
    const dstPaths = makeAppPaths(dstDataDir, dstUserData);

    const staged = await stageBackupImport(dstPaths, {
      packagePath: backupFile,
      password,
      targets: {
        libraryStorageDir: dstLibraryDir,
        translatedPdfDir: dstTranslatedDir,
      },
      authorizedTargets: [dstLibraryDir, dstTranslatedDir],
      currentRendererState: {},
    });
    assert.equal(staged.ok, true);

    const applied = await applyPendingBackupRestore(dstPaths);
    assert.equal(applied.restored, true);

    // 1) Verify restored derived tables are immediately queryable via MCP
    const restoredService = new PaperQuayKnowledgeService({ dataDir: dstDataDir, isAppRunning: () => false });
    try {
      const restoredOutline = restoredService.getPaperOutline({ paperId: 'bk-book-1', maxDepth: 2 });
      assert.equal(restoredOutline.source, 'rag');
      assert.equal(restoredOutline.isLongDocument, true);
      assert.equal(restoredOutline.pageCount, 54);
      assert.ok(restoredOutline.nodes.some((n: any) => n.nodeId === srcCh1.nodeId && n.hasSummary));

      const restoredOverview = restoredService.getDocumentOverview({ paperId: 'bk-book-1' });
      assert.equal(restoredOverview.overviewStatus, 'ready');
      assert.equal(restoredOverview.overview.executiveSummary, 'Restorable monograph overview.');
      assert.equal(restoredOverview.locatorState, 'page-grounded');

      const restoredSection = restoredService.readPaperContent({ paperId: 'bk-book-1', nodeId: srcCh1.nodeId });
      assert.equal(restoredSection.total, 2);
      assert.equal(restoredSection.locatorState, 'page-grounded');

      const restoredSearch = await restoredService.searchKnowledgeBase({
        query: 'propulsion',
        paperId: 'bk-book-1',
        mode: 'keyword',
        pageStart: 25,
        pageEnd: 54,
      });
      assert.equal(restoredSearch.total, 2);
    } finally {
      restoredService.close();
    }

    // Check rag_chunk_xrefs survived backup/restore
    const checkRestoredDb = new DatabaseSync(dstPaths.ragDatabasePath, { readOnly: true });
    const restoredXrefCount = Number(checkRestoredDb.prepare('SELECT COUNT(*) AS n FROM rag_chunk_xrefs').get()?.n) || 0;
    checkRestoredDb.close();
    assert.ok(restoredXrefCount >= 2, `expected restored xrefs >= 2, got ${restoredXrefCount}`);

    // 2) Delete/clear all derived tables & rag_chunks.node_id, then rebuild deterministically from rag_chunks!
    const wipeDb = new DatabaseSync(dstPaths.ragDatabasePath);
    try {
      wipeDb.exec(`
        DELETE FROM rag_nodes_fts;
        DELETE FROM rag_nodes;
        DELETE FROM rag_documents;
        DELETE FROM rag_chunk_xrefs;
        UPDATE rag_chunks SET node_id = NULL;
      `);
    } finally {
      wipeDb.close();
    }

    const rebuildStore = createRagStore(dstPaths, { deferVectorBackfill: true });
    try {
      const rebuilt = rebuildStore.upsertDocumentStructure({
        documentKey: 'bk-book-1',
        sourceType: 'mineru-markdown',
        itemType: 'book',
        pageCount: 54,
      });
      assert.ok(rebuilt);
      assert.equal(rebuilt.isLongDocument, true);
      assert.ok(rebuilt.nodes.length >= 2);
    } finally {
      rebuildStore.close();
    }

    const xrefRebuildDb = new DatabaseSync(dstPaths.ragDatabasePath);
    let rebuiltXrefResult: { inserted: number };
    try {
      rebuiltXrefResult = rebuildDocumentChunkXrefs(xrefRebuildDb, 'bk-book-1', 'mineru-markdown');
    } finally {
      xrefRebuildDb.close();
    }
    assert.ok(rebuiltXrefResult.inserted >= 2, 'deterministic xref rebuild must restore >= 2 edges');

    // Verify MCP queries work seamlessly on the deterministically rebuilt derived tables
    const rebuiltService = new PaperQuayKnowledgeService({ dataDir: dstDataDir, isAppRunning: () => false });
    try {
      const rebuiltOutline = rebuiltService.getPaperOutline({ paperId: 'bk-book-1' });
      assert.equal(rebuiltOutline.source, 'rag');
      assert.equal(rebuiltOutline.isLongDocument, true);
      assert.ok(rebuiltOutline.nodes.length >= 2);

      const firstNode = rebuiltOutline.nodes[0];
      const rebuiltSection = rebuiltService.readPaperContent({ paperId: 'bk-book-1', nodeId: firstNode.nodeId });
      assert.ok(rebuiltSection.total >= 1);
      assert.equal(rebuiltSection.locatorState, 'page-grounded');
    } finally {
      rebuiltService.close();
    }
  } finally {
    cleanupTempDir(rootDir);
  }
});
