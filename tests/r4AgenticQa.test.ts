import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import {
  getToolDefinitions,
  isQaRetrievalToolName,
  LONG_DOC_TOOL_NAMES,
} from '../src/shared/qaToolDefinitions.cjs';
import {
  buildAdaptiveQaRules,
  buildHtmlVisualQaPrompt,
  buildLongDocumentPromptGuidance,
  buildMarkdownQaPrompt,
} from '../src/shared/qaPromptSystem.cjs';
import {
  QA_RESEARCH_SKILLS,
  getQaResearchSkill,
  getSkillLongDocumentHints,
  validateCustomResearchSkill,
} from '../src/shared/qaResearchSkills.cjs';

const require = createRequire(import.meta.url);
const {
  createEvidenceRegistry,
  resolveEvidenceBudget,
  DEFAULT_CONTEXT_WINDOW_FALLBACK,
  SHORT_DOC_MAX_EVIDENCE_TOKENS,
  LONG_DOC_MAX_EVIDENCE_TOKENS,
} = require('../electron/backend/qaEvidenceRegistry.cjs');
const { createQaRetrievalToolbox } = require('../electron/backend/qaRetrievalToolbox.cjs');
const {
  runAdaptiveQaLoop,
  pickAdaptiveRequestOptions,
  resolveAdaptiveLoopBudgets,
  foldStaleToolMessages,
  shouldRewriteAdaptiveFollowUpQuery,
  clearToolCapabilityCache,
} = require('../electron/backend/qaAgenticLoop.cjs');
const { createRagStore } = require('../electron/backend/ragStore.cjs');
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { buildMineruCachePathCandidates, getMineruJsonPathCandidates } = require('../src/shared/mineruCachePaths.cjs');
const { parseEditFilePath } = require('../electron/backend/parseEditCommands.cjs');
const { computeBlockFingerprintFromParts } = require('../src/shared/parseEditFingerprint.cjs');

function makeChunk(documentKey: string, overrides: Record<string, unknown> = {}) {
  return {
    documentKey,
    sourceType: 'mineru-markdown',
    chunkId: `${documentKey}-c1`,
    chunkIndex: 0,
    pageIndex: 0,
    text: 'Sample aerospace textbook derivation passage.',
    channels: ['fts'],
    ...overrides,
  };
}

function sendSse(res: http.ServerResponse, chunks: unknown[]) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const chunk of chunks) {
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  }
  res.end('data: [DONE]\n\n');
}

async function createMockServer(
  handler: (body: Record<string, any>, res: http.ServerResponse, callIndex: number) => void | Promise<void>,
) {
  const requests: Array<Record<string, any>> = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const parsed = JSON.parse(raw) as Record<string, any>;
    requests.push(parsed);
    await handler(parsed, res, requests.length);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as import('node:net').AddressInfo;
  return {
    requests,
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

// ============================================================================
// 1. Tool Definitions & Backward Compatibility
// ============================================================================

test('qaToolDefinitions preserves short-doc counts and exposes all 11 tools cleanly for long documents', () => {
  assert.deepEqual([...LONG_DOC_TOOL_NAMES], ['read_section', 'list_paper_figures_and_tables']);
  for (const name of [
    'search_evidence',
    'get_paper_outline',
    'read_paper_pages',
    'read_section',
    'list_paper_figures_and_tables',
    'expand_chunk_context',
    'lookup_references',
    'list_scope_papers',
    'read_paper_figure',
    'search_notes_and_annotations',
    'get_paper_graph_neighbors',
  ]) {
    assert.equal(isQaRetrievalToolName(name), true, `${name} must be recognized`);
  }

  // Backward-compatible short-paper counts
  assert.equal(getToolDefinitions({ scopeMode: 'current' }).length, 7);
  assert.equal(getToolDefinitions({ scopeMode: 'selected' }).length, 8);
  assert.equal(getToolDefinitions({ scopeMode: 'library' }).length, 9);

  // Opt-in or automatic long-doc exposure (includeLongDocTools / isLongDocument / outlinePreferred / pageCount >= 25)
  const longCurrent = getToolDefinitions({ scopeMode: 'current', isLongDocument: true }) as Array<any>;
  assert.equal(longCurrent.length, 9);
  assert.ok(longCurrent.some((t) => t.function.name === 'read_section'));
  assert.ok(longCurrent.some((t) => t.function.name === 'list_paper_figures_and_tables'));

  const longLibrary = getToolDefinitions({ scopeMode: 'library', includeLongDocTools: true }) as Array<any>;
  assert.equal(longLibrary.length, 11);
  assert.ok(longLibrary.every((t) => t.function.parameters.additionalProperties === false));

  assert.equal(getToolDefinitions({ scopeMode: 'current', pageCount: 25 }).length, 9);
  assert.equal(getToolDefinitions({ scopeMode: 'current', pageCount: 24 }).length, 7);
  assert.equal(getToolDefinitions({ scopeMode: 'current', pageCount: 120, includeLongDocTools: false }).length, 7);
  assert.equal(getToolDefinitions({ scopeMode: 'current', isLongDocument: true, includeFigure: false }).length, 7);

  // Verify upgraded parameter schemas
  const byName = new Map(longLibrary.map((tool) => [tool.function.name, tool.function]));
  const outlineParams = byName.get('get_paper_outline').parameters.properties;
  assert.equal(outlineParams.maxDepth.maximum, 6);
  assert.ok(outlineParams.parentNodeId && outlineParams.offset && outlineParams.limit && outlineParams.query);
  assert.equal(outlineParams.limit.default, 40);
  assert.equal(outlineParams.limit.maximum, 100);

  const searchParams = byName.get('search_evidence').parameters.properties;
  assert.ok(searchParams.pageStart && searchParams.pageEnd && searchParams.nodeId && searchParams.sectionPathPrefix);

  assert.match(byName.get('read_paper_pages').description, /5/);

  const readSection = byName.get('read_section');
  assert.deepEqual(readSection.parameters.required, ['nodeId']);
  assert.equal(readSection.parameters.properties.maxTokens.minimum, 500);
  assert.equal(readSection.parameters.properties.maxTokens.maximum, 8000);
  assert.equal(readSection.parameters.properties.maxTokens.default, 3600);

  const listFigs = byName.get('list_paper_figures_and_tables');
  assert.deepEqual(listFigs.parameters.properties.kinds.items.enum, ['figure', 'table', 'chart', 'image']);
  assert.equal(listFigs.parameters.properties.limit.default, 20);
  assert.equal(listFigs.parameters.properties.limit.maximum, 50);
});

// ============================================================================
// 2. get_paper_outline: Pagination, maxDepth=2 on Long Docs, >80 Sections, Filters
// ============================================================================

test('get_paper_outline uses ragStore.getDocumentOutlineTree when available, defaults maxDepth=2 on long docs, and enforces ADR-0003', async () => {
  const calls: Array<Record<string, any>> = [];
  const allNodes = Array.from({ length: 125 }, (_, i) => ({
    nodeId: `node-${i + 1}`,
    parentNodeId: i % 5 === 0 ? null : `node-${Math.floor(i / 5) * 5 + 1}`,
    depth: i % 5 === 0 ? 1 : (i % 5 === 4 ? 3 : 2),
    level: i % 5 === 0 ? 1 : (i % 5 === 4 ? 3 : 2),
    title: i === 7 ? 'Chapter 2: 涡环状态分析' : `Section ${i + 1}`,
    role: 'body',
    pageStart: i * 2 + 1,
    pageEnd: i * 2 + 2,
    chunkCount: 6,
    tokenEstimate: 1800,
    hasSummary: i === 0,
    summaryPreview: i === 0 ? 'Overview of chapter 1' : null,
  }));

  const ragStore = {
    getDocumentOutlineTree(req: Record<string, any>) {
      calls.push(req);
      if (Array.isArray(req.excludedDocumentKeys) && req.excludedDocumentKeys.includes(req.documentKey)) {
        return { document: null, nodes: [], totalCount: 0, hasMore: false, nextOffset: null };
      }
      const filtered = allNodes.filter((n) => {
        if (req.parentNodeId) {
          if (n.parentNodeId !== req.parentNodeId) return false;
        } else if (req.maxDepth !== undefined && n.depth > req.maxDepth) {
          return false;
        }
        if (req.query && !n.title.toLowerCase().includes(String(req.query).toLowerCase())) return false;
        return true;
      });
      const offset = req.offset ?? 0;
      const limit = req.limit ?? 40;
      const page = filtered.slice(offset, offset + limit);
      const hasMore = offset + page.length < filtered.length;
      return {
        document: { documentKey: req.documentKey, pageCount: 260, isLongDocument: true, docType: 'textbook' },
        nodes: page,
        totalCount: filtered.length,
        hasMore,
        nextOffset: hasMore ? offset + page.length : null,
        structureSource: 'pdf_outline',
        structureConfidence: 0.91,
        isLongDocument: true,
        outlinePreferred: true,
        pageCount: 260,
        docType: 'textbook',
      };
    },
  };

  const box = createQaRetrievalToolbox({
    scopeMode: 'current',
    currentDocumentKey: 'native-library:book-1',
    isLongDocument: true,
    pageCount: 260,
    ragStore,
  });

  // Page 1: default maxDepth=2 on long doc, default limit=40
  const p1 = await box.execute('get_paper_outline', {});
  assert.equal(calls[0].maxDepth, 2);
  assert.equal(p1.limit, 40);
  assert.equal(p1.offset, 0);
  assert.equal(p1.nodes.length, 40);
  assert.equal(p1.sections.length, 40);
  assert.equal(p1.totalCount, 100); // 125 - 25 depth-3 nodes
  assert.equal(p1.hasMore, true);
  assert.equal(p1.nextOffset, 40);
  assert.equal(p1.structureSource, 'pdf_outline');
  assert.equal(p1.structureConfidence, 0.91);
  assert.equal(p1.isLongDocument, true);
  assert.equal(p1.nodes[0].nodeId, 'node-1');
  assert.equal(p1.nodes[0].hasSummary, true);
  assert.equal(p1.nodes[0].summaryPreview, 'Overview of chapter 1');

  // Paginate past 80 items with zero silent truncation
  const p2 = await box.execute('get_paper_outline', { maxDepth: 3, offset: 0, limit: 100 });
  assert.equal(p2.nodes.length, 100);
  assert.equal(p2.totalCount, 125);
  assert.equal(p2.hasMore, true);
  assert.equal(p2.nextOffset, 100);

  const p3 = await box.execute('get_paper_outline', { maxDepth: 3, offset: 100, limit: 40 });
  assert.equal(p3.nodes.length, 25);
  assert.equal(p3.hasMore, false);
  assert.equal(p3.nextOffset, null);

  // Drill into parentNodeId and CJK query filter
  const children = await box.execute('get_paper_outline', { parentNodeId: 'node-1' });
  assert.equal(children.nodes.length, 4);
  assert.ok(children.nodes.every((n: any) => n.parentNodeId === 'node-1'));

  const cjk = await box.execute('get_paper_outline', { query: '涡环状态' });
  assert.equal(cjk.nodes.length, 1);
  assert.equal(cjk.nodes[0].nodeId, 'node-8');

  // ADR-0003 exclusion check
  const excludedBox = createQaRetrievalToolbox({
    scopeMode: 'current',
    currentDocumentKey: 'native-library:book-1',
    excludedRagKeys: () => ['book-1'],
    ragStore,
  });
  assert.equal((await excludedBox.execute('get_paper_outline', {})).error, 'SCOPE_DENIED');
});

test('get_paper_outline fallback synthesizes tree nodes and paginates >80 sections without truncation cap', async () => {
  const snapshotSections = Array.from({ length: 110 }, (_, i) => ({
    title: i === 95 ? 'Appendix B: Blade Element Verification' : `Heading ${i + 1}`,
    level: i % 10 === 0 ? 1 : (i % 10 === 9 ? 3 : 2),
    pageNumber: i * 2 + 1,
  }));
  const box = createQaRetrievalToolbox({
    scopeMode: 'current',
    currentDocumentKey: 'standalone:long-book',
    isLongDocument: true,
    pageCount: 240,
    outlineSnapshot: snapshotSections,
  });

  // Default maxDepth=2 on long document excludes level-3 headings (110 - 11 = 99)
  const firstPage = await box.execute('get_paper_outline', {});
  assert.equal(firstPage.totalCount, 99);
  assert.equal(firstPage.nodes.length, 40);
  assert.equal(firstPage.hasMore, true);
  assert.equal(firstPage.nextOffset, 40);
  assert.equal(firstPage.isLongDocument, true);
  assert.equal(firstPage.nodes[0].nodeId, 'sec-1');
  assert.equal(firstPage.nodes[0].parentNodeId, null);
  assert.equal(firstPage.nodes[1].parentNodeId, 'sec-1');
  assert.ok(firstPage.nodes[0].pageEnd >= firstPage.nodes[0].pageStart);

  // Explicit limit=100 + offset paginates all 110 sections beyond 80!
  const all100 = await box.execute('get_paper_outline', { maxDepth: 3, offset: 0, limit: 100 });
  assert.equal(all100.nodes.length, 100);
  assert.equal(all100.totalCount, 110);
  assert.equal(all100.hasMore, true);
  assert.equal(all100.nextOffset, 100);

  const tail = await box.execute('get_paper_outline', { maxDepth: 3, offset: 100, limit: 40 });
  assert.equal(tail.nodes.length, 10);
  assert.equal(tail.hasMore, false);
  assert.equal(tail.nextOffset, null);

  // Query filter + parentNodeId
  const searched = await box.execute('get_paper_outline', { maxDepth: 3, query: 'blade element' });
  assert.equal(searched.nodes.length, 1);
  assert.equal(searched.nodes[0].role, 'appendix');

  const kids = await box.execute('get_paper_outline', { parentNodeId: 'sec-1' });
  assert.ok(kids.nodes.length > 0 && kids.nodes.every((n: any) => n.parentNodeId === 'sec-1'));
});

// ============================================================================
// 3. search_evidence: 1-based -> 0-based pageStart/pageEnd, nodeId, sectionPathPrefix
// ============================================================================

test('search_evidence translates 1-based pageStart/pageEnd to 0-based and forwards nodeId/sectionPathPrefix', async (t) => {
  const captured: Array<Record<string, any>> = [];
  const box = createQaRetrievalToolbox({
    scopeMode: 'current',
    currentDocumentKey: 'native-library:thesis-1',
    embedding: { model: 'embed-v1' },
    embedTexts: async () => [[1, 0, 0, 0]],
    excludedRagKeys: () => ['disabled-paper'],
    ragStore: {
      retrieveDocumentChunks(req: Record<string, any>) {
        captured.push({ method: 'hybrid', req });
        return [makeChunk('native-library:thesis-1', { chunkId: 'h1', pageIndex: 11 })];
      },
      retrieveKeywordChunks(req: Record<string, any>) {
        captured.push({ method: 'keyword', req });
        return [makeChunk('native-library:thesis-1', { chunkId: 'k1', pageIndex: 12 })];
      },
    },
  });

  // Invalid ranges rejected cleanly
  assert.equal((await box.execute('search_evidence', { query: 'rotor', pageStart: 0 })).error, 'INVALID_ARGUMENT');
  assert.equal((await box.execute('search_evidence', { query: 'rotor', pageStart: 10, pageEnd: 5 })).error, 'INVALID_ARGUMENT');

  // Hybrid forwarding
  const hybridRes = await box.execute('search_evidence', {
    query: 'vortex ring state',
    mode: 'hybrid',
    pageStart: 12,
    pageEnd: 20,
    nodeId: 'node-ch3',
    sectionPathPrefix: 'Chapter 3 > 3.2',
  });
  assert.equal(hybridRes.evidence.length, 1);
  assert.equal(captured[0].method, 'hybrid');
  assert.equal(captured[0].req.pageStart, 11);
  assert.equal(captured[0].req.pageEnd, 19);
  assert.equal(captured[0].req.nodeId, 'node-ch3');
  assert.equal(captured[0].req.sectionPathPrefix, 'Chapter 3 > 3.2');
  assert.ok(captured[0].req.excludedDocumentKeys.includes('disabled-paper'));

  // Keyword forwarding
  const kwRes = await box.execute('search_evidence', {
    query: 'boundary layer',
    mode: 'keyword',
    pageStart: 13,
    pageEnd: 15,
    nodeId: 'node-ch4',
    sectionPathPrefix: 'Chapter 4',
  });
  assert.equal(kwRes.evidence.length, 1);
  assert.equal(captured[1].method, 'keyword');
  assert.equal(captured[1].req.pageStart, 12);
  assert.equal(captured[1].req.pageEnd, 14);
  assert.equal(captured[1].req.nodeId, 'node-ch4');
  assert.equal(captured[1].req.sectionPathPrefix, 'Chapter 4');

  // End-to-end real SQLite range filtering via createRagStore
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pq-r4-search-range-'));
  const store = createRagStore({ ragDatabasePath: path.join(dir, 'paperquay-rag.sqlite') });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  store.indexDocument({
    documentKey: 'native-library:book-range',
    sourceType: 'mineru-markdown',
    title: 'Long Book',
    sourceSignature: 'sig-book-range',
    embeddingModelKey: 'model-a',
    chunks: [
      { chunkId: 'p2', chunkIndex: 0, pageIndex: 1, sectionPath: ['Chapter 1', '1.1 Intro'], text: 'Rotor hover thrust in chapter one.', embedding: [1, 0, 0, 0] },
      { chunkId: 'p12', chunkIndex: 1, pageIndex: 11, sectionPath: ['Chapter 3', '3.2 Hover'], text: 'Rotor hover thrust in chapter three.', embedding: [1, 0, 0, 0] },
      { chunkId: 'p30', chunkIndex: 2, pageIndex: 29, sectionPath: ['Chapter 6', '6.1 Cruise'], text: 'Rotor hover thrust in chapter six.', embedding: [1, 0, 0, 0] },
    ],
  });
  const realBox = createQaRetrievalToolbox({
    scopeMode: 'current',
    currentDocumentKey: 'native-library:book-range',
    ragStore: store,
  });
  const scoped = await realBox.execute('search_evidence', {
    query: 'rotor hover thrust',
    mode: 'keyword',
    pageStart: 10,
    pageEnd: 15,
    sectionPathPrefix: 'Chapter 3',
  });
  assert.equal(scoped.evidence.length, 1);
  assert.equal(scoped.evidence[0].chunkId, 'p12');
  assert.equal(scoped.evidence[0].pageNumber, 12);
});

// ============================================================================
// 4. read_paper_pages: 5-page / 4,000-tok Long-Doc Expansion vs 3-page Short Cap
// ============================================================================

test('read_paper_pages expands to 5 pages and 4,000 tokens for long docs while keeping 3 pages / 2,700 tokens for short papers', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pq-r4-read-pages-'));
  const store = createRagStore({ ragDatabasePath: path.join(dir, 'paperquay-rag.sqlite') });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  // Index 7 pages, each ~650 tokens (total 5 pages ~3,250 tokens -> exceeds 2,700 short cap, fits 4,000 long cap!)
  const pageText = (n: number) => `Page ${n} derivation: ` + 'blade element momentum theory thrust equation '.repeat(40);
  store.indexDocument({
    documentKey: 'native-library:doc-pages',
    sourceType: 'mineru-markdown',
    title: 'Aerodynamics',
    sourceSignature: 'sig-pages',
    embeddingModelKey: 'model-a',
    chunks: Array.from({ length: 7 }, (_, i) => ({
      chunkId: `pg-${i + 1}`,
      chunkIndex: i,
      pageIndex: i,
      text: pageText(i + 1),
      embedding: [1, 0, 0, 0],
    })),
  });

  // Short paper: max 3 pages, 2,700 tokens
  const shortBox = createQaRetrievalToolbox({
    scopeMode: 'current',
    currentDocumentKey: 'native-library:doc-pages',
    isLongDocument: false,
    pageCount: 14,
    ragStore: store,
  });
  const shortRes = await shortBox.execute('read_paper_pages', { pageStart: 1, pageEnd: 7 });
  assert.equal(shortRes.pageStart, 1);
  assert.equal(shortRes.pageEnd, 3);
  assert.equal(shortRes.truncated, true);
  assert.deepEqual(shortRes.evidence.map((e: any) => e.pageNumber), [1, 2, 3]);

  // Long document: max 5 pages, 4,000 tokens (even when underlying SQLite store returns 3 pages per call!)
  const longBox = createQaRetrievalToolbox({
    scopeMode: 'current',
    currentDocumentKey: 'native-library:doc-pages',
    isLongDocument: true,
    pageCount: 180,
    ragStore: store,
  });
  const longRes = await longBox.execute('read_paper_pages', { pageStart: 1, pageEnd: 7 });
  assert.equal(longRes.pageStart, 1);
  assert.equal(longRes.pageEnd, 5);
  assert.equal(longRes.truncated, true);
  assert.deepEqual(longRes.evidence.map((e: any) => e.pageNumber), [1, 2, 3, 4, 5]);
  assert.equal(longBox.registry.listCitations().length, 5);
  assert.ok(longBox.registry.getBudget().usedEvidenceTokens > 2700, 'long doc must allow >2,700 tokens up to 4,000');
});

// ============================================================================
// 5. read_section: Sequential Chunk Pagination, [Sn] Handles, ADR-0003 Exclusion
// ============================================================================

test('read_section supports ragStore.readDocumentSection pagination, [Sn] registration, fallback, and ADR-0003 exclusion', async (t) => {
  const sectionChunks = Array.from({ length: 5 }, (_, i) =>
    makeChunk('native-library:book-sec', {
      chunkId: `sec3-c${i + 1}`,
      chunkIndex: 20 + i,
      pageIndex: 10 + Math.floor(i / 2),
      sectionPath: ['Chapter 3', '3.1 Momentum Theory'],
      text: `Chunk ${i + 1} of Section 3.1 momentum theory derivation.`,
    }),
  );

  const ragStore = {
    readDocumentSection(req: Record<string, any>) {
      if (Array.isArray(req.excludedDocumentKeys) && req.excludedDocumentKeys.includes(req.documentKey)) {
        return { node: null, chunks: [], totalChunks: 0, offsetChunks: 0, nextOffsetChunks: null, hasMore: false, truncated: false };
      }
      if (req.nodeId !== 'node-3-1') return null;
      const offset = req.offsetChunks ?? 0;
      const page = sectionChunks.slice(offset, offset + 2);
      const hasMore = offset + page.length < sectionChunks.length;
      return {
        node: { nodeId: 'node-3-1', parentNodeId: 'node-3', depth: 2, level: 2, title: '3.1 Momentum Theory', pageStart: 11, pageEnd: 13 },
        chunks: page,
        totalChunks: sectionChunks.length,
        offsetChunks: offset,
        nextOffsetChunks: hasMore ? offset + page.length : null,
        hasMore,
        truncated: hasMore,
        estimatedTokens: 200,
      };
    },
  };

  const box = createQaRetrievalToolbox({
    scopeMode: 'current',
    currentDocumentKey: 'native-library:book-sec',
    isLongDocument: true,
    ragStore,
  });

  assert.equal((await box.execute('read_section', {})).error, 'INVALID_ARGUMENT');

  const page1 = await box.execute('read_section', { nodeId: 'node-3-1', offsetChunks: 0, maxTokens: 2000 });
  assert.equal(page1.found, true);
  assert.equal(page1.node.nodeId, 'node-3-1');
  assert.equal(page1.evidence.length, 2);
  assert.deepEqual(page1.evidence.map((e: any) => e.citationId), ['S1', 'S2']);
  assert.equal(page1.totalChunks, 5);
  assert.equal(page1.offsetChunks, 0);
  assert.equal(page1.nextOffsetChunks, 2);
  assert.equal(page1.hasMore, true);

  const page2 = await box.execute('read_section', { nodeId: 'node-3-1', offsetChunks: page1.nextOffsetChunks });
  assert.equal(page2.evidence.length, 2);
  assert.deepEqual(page2.evidence.map((e: any) => e.citationId), ['S3', 'S4']);
  assert.equal(page2.nextOffsetChunks, 4);
  assert.equal(page2.hasMore, true);

  const page3 = await box.execute('read_section', { nodeId: 'node-3-1', offsetChunks: page2.nextOffsetChunks });
  assert.equal(page3.evidence.length, 1);
  assert.equal(page3.evidence[0].citationId, 'S5');
  assert.equal(page3.hasMore, false);
  assert.equal(page3.nextOffsetChunks, null);
  assert.equal(box.registry.listCitations().length, 5);

  // ADR-0003 exclusion blocks read_section
  const blockedBox = createQaRetrievalToolbox({
    scopeMode: 'current',
    currentDocumentKey: 'native-library:book-sec',
    excludedRagKeys: () => ['book-sec'],
    ragStore,
  });
  assert.equal((await blockedBox.execute('read_section', { nodeId: 'node-3-1' })).error, 'SCOPE_DENIED');

  // Fallback path when ragStore.readDocumentSection is absent (reads SQLite rag_chunks by section_id)
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pq-r4-read-section-fb-'));
  const appPaths = { ragDatabasePath: path.join(dir, 'paperquay-rag.sqlite') };
  const store = createRagStore(appPaths);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  store.indexDocument({
    documentKey: 'standalone:sec-doc',
    sourceType: 'mineru-markdown',
    title: 'Fallback Section Doc',
    sourceSignature: 'sig-sec-fb',
    embeddingModelKey: 'model-a',
    chunks: [
      { chunkId: 'fb-1', chunkIndex: 0, pageIndex: 3, sectionId: 'sec-methods', sectionPath: ['2. Methods'], text: 'Fallback section chunk one.', embedding: [1, 0, 0, 0] },
      { chunkId: 'fb-2', chunkIndex: 1, pageIndex: 4, sectionId: 'sec-methods', sectionPath: ['2. Methods'], text: 'Fallback section chunk two.', embedding: [1, 0, 0, 0] },
    ],
  });
  const fbBox = createQaRetrievalToolbox({
    scopeMode: 'current',
    currentDocumentKey: 'standalone:sec-doc',
    appPaths,
    ragStore: store,
  });
  const fbRes = await fbBox.execute('read_section', { nodeId: 'sec-methods' });
  assert.equal(fbRes.found, true);
  assert.equal(fbRes.evidence.length, 2);
  assert.deepEqual(fbRes.evidence.map((e: any) => e.citationId), ['S1', 'S2']);
});

test('real SQLite createRagStore 30-page integration: get_paper_outline and read_section (primary & SQLite fallback) use exact 1-based pages with zero off-by-one shift', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pq-r4-toolbox-30p-'));
  const appPaths = { ragDatabasePath: path.join(dir, 'paperquay-rag.sqlite') };
  const store = createRagStore(appPaths, { deferVectorBackfill: true });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const documentKey = 'native-library:book-30p';
  const chunks = Array.from({ length: 30 }, (_, pageIndex) => {
    const chapterTitle = pageIndex < 10
      ? 'Chapter 1 Introduction'
      : pageIndex < 20
        ? 'Chapter 2 Methods'
        : 'Chapter 3 Results';
    return {
      chunkId: `p${pageIndex + 1}`,
      chunkIndex: pageIndex,
      pageIndex,
      sectionPath: [chapterTitle],
      text: `${chapterTitle} verified text on page ${pageIndex + 1}.`,
      embedding: [1, 0, 0, 0],
    };
  });

  store.indexDocument({
    documentKey,
    title: '30-Page Integration Book',
    sourceType: 'mineru-markdown',
    sourceSignature: 'sig-toolbox-30p',
    embeddingModelKey: 'embed-v1',
    totalChunkCount: 30,
    pageCount: 30,
    itemType: 'book',
    pdfOutline: [
      { title: 'Chapter 1 Introduction', pageNumber: 1, items: [] },
      { title: 'Chapter 2 Methods', pageNumber: 11, items: [] },
      { title: 'Chapter 3 Results', pageNumber: 21, items: [] },
    ],
    chunks,
  });

  const box = createQaRetrievalToolbox({
    scopeMode: 'current',
    currentDocumentKey: documentKey,
    appPaths,
    ragStore: store,
  });

  // 1) get_paper_outline converts real 0-based rag_nodes pageStart/pageEnd to exact 1-based bounds.
  const outline = await box.execute('get_paper_outline', {});
  assert.deepEqual(
    outline.nodes.map((n: any) => ({
      nodeId: n.nodeId,
      title: n.title,
      pageStart: n.pageStart,
      pageEnd: n.pageEnd,
      pageNumber: n.pageNumber,
    })),
    [
      { nodeId: 'n-1', title: 'Chapter 1 Introduction', pageStart: 1, pageEnd: 10, pageNumber: 1 },
      { nodeId: 'n-2', title: 'Chapter 2 Methods', pageStart: 11, pageEnd: 20, pageNumber: 11 },
      { nodeId: 'n-3', title: 'Chapter 3 Results', pageStart: 21, pageEnd: 30, pageNumber: 21 },
    ],
  );
  assert.deepEqual(outline.sections, outline.nodes);

  // 2) Primary read_section returns exact 1-based node pages and exact page chunks (pp. 11..20 for Ch2).
  const primaryCh2 = await box.execute('read_section', { nodeId: 'n-2', maxTokens: 8000 });
  assert.equal(primaryCh2.found, true);
  assert.equal(primaryCh2.node.pageStart, 11);
  assert.equal(primaryCh2.node.pageEnd, 20);
  assert.equal(primaryCh2.node.pageNumber, 11);
  assert.deepEqual(
    primaryCh2.evidence.map((e: any) => e.pageNumber),
    [11, 12, 13, 14, 15, 16, 17, 18, 19, 20],
  );

  // 3) SQLite rag_nodes.page_start..page_end fallback (no readDocumentSection method, no chunk node_id/chunk_start/chunk_end).
  const rawDb = new DatabaseSync(appPaths.ragDatabasePath);
  try {
    rawDb.exec('UPDATE rag_chunks SET node_id = NULL, section_id = NULL');
    rawDb.exec('UPDATE rag_nodes SET chunk_start = NULL, chunk_end = NULL');
  } finally {
    rawDb.close();
  }

  const fallbackBox = createQaRetrievalToolbox({
    scopeMode: 'current',
    currentDocumentKey: documentKey,
    appPaths,
    ragStore: {}, // omit readDocumentSection so SQLite rag_nodes page_start..page_end branch executes
  });
  const fbCh1 = await fallbackBox.execute('read_section', { nodeId: 'n-1', maxTokens: 8000 });
  assert.equal(fbCh1.found, true);
  assert.equal(fbCh1.node.pageStart, 1);
  assert.equal(fbCh1.node.pageEnd, 10);
  assert.equal(fbCh1.node.pageNumber, 1);
  assert.deepEqual(
    fbCh1.evidence.map((e: any) => e.pageNumber),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
  );

  const fbCh2 = await fallbackBox.execute('read_section', { nodeId: 'n-2', maxTokens: 8000 });
  assert.equal(fbCh2.found, true);
  assert.equal(fbCh2.node.pageStart, 11);
  assert.equal(fbCh2.node.pageEnd, 20);
  assert.equal(fbCh2.node.pageNumber, 11);
  assert.deepEqual(
    fbCh2.evidence.map((e: any) => e.pageNumber),
    [11, 12, 13, 14, 15, 16, 17, 18, 19, 20],
  );

  const fbCh3 = await fallbackBox.execute('read_section', { nodeId: 'n-3', maxTokens: 8000 });
  assert.equal(fbCh3.found, true);
  assert.equal(fbCh3.node.pageStart, 21);
  assert.equal(fbCh3.node.pageEnd, 30);
  assert.equal(fbCh3.node.pageNumber, 21);
  assert.deepEqual(
    fbCh3.evidence.map((e: any) => e.pageNumber),
    [21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
  );
});

// ============================================================================
// 6. list_paper_figures_and_tables: Async Cache, Zero Sync Read, Filtering
// ============================================================================

test('list_paper_figures_and_tables reads MinerU JSON asynchronously with per-doc cache and filters by keyword/page/kinds', async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'pq-r4-list-figs-'));
  const cacheRoot = path.join(dataDir, '.mineru-cache');
  const libraryDatabasePath = path.join(dataDir, 'paperquay-library.sqlite');
  const libDb = new DatabaseSync(libraryDatabasePath);
  libDb.exec(`
    CREATE TABLE papers (id TEXT PRIMARY KEY, title TEXT, rag_enabled INTEGER DEFAULT 1);
    INSERT INTO papers VALUES ('paper-fig', 'Rotorcraft Textbook', 1);
  `);
  t.after(() => {
    libDb.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const cachePaths = buildMineruCachePathCandidates(cacheRoot, {
    workspaceId: 'native-library:paper-fig',
    itemKey: 'paper-fig',
    title: 'Rotorcraft Textbook',
  })[0];
  const jsonPath = getMineruJsonPathCandidates(cachePaths)[0];
  mkdirSync(path.dirname(jsonPath), { recursive: true });
  const deletedCaption = 'Figure 99: Spurious artifact';
  writeFileSync(jsonPath, JSON.stringify([
    [
      {
        type: 'image',
        content: {
          image_caption: [{ type: 'text', content: 'Figure 1.2: Hover inflow velocity distribution' }],
        },
      },
      {
        type: 'table',
        content: {
          table_caption: [{ type: 'text', content: '表 1.1 不同桨尖马赫数下的气动效率对比' }],
          html: '<table><tr><td>M_tip</td><td>FM</td></tr><tr><td>0.62</td><td>0.78</td></tr></table>',
        },
      },
    ],
    [
      {
        type: 'chart',
        content: {
          image_caption: [{ type: 'text', content: 'Chart 2.1: Broadband SPL noise spectrum' }],
        },
      },
      {
        type: 'image',
        content: {
          image_caption: [{ type: 'text', content: deletedCaption }],
        },
      },
    ],
  ]));

  // Mark page-2-block-2 deleted via parse edits
  const editPath = parseEditFilePath({ dataDir }, path.dirname(jsonPath));
  mkdirSync(path.dirname(editPath), { recursive: true });
  writeFileSync(editPath, JSON.stringify({
    blocks: {
      'page-2-block-2': {
        hash: computeBlockFingerprintFromParts('image', deletedCaption),
        deleted: true,
      },
    },
  }));

  let syncReadCount = 0;
  let asyncReadCount = 0;
  const origSync = fs.readFileSync;
  const origAsync = fs.promises.readFile;
  t.mock.method(fs, 'readFileSync', function spySync(filePath: any, ...rest: any[]) {
    if (typeof filePath === 'string' && filePath.includes('content_list')) syncReadCount += 1;
    return (origSync as any).call(fs, filePath, ...rest);
  });
  t.mock.method(fs.promises, 'readFile', function spyAsync(filePath: any, ...rest: any[]) {
    if (typeof filePath === 'string' && filePath.includes('content_list')) asyncReadCount += 1;
    return (origAsync as any).call(fs.promises, filePath, ...rest);
  });

  const box = createQaRetrievalToolbox({
    scopeMode: 'current',
    currentDocumentKey: 'native-library:paper-fig',
    appPaths: { dataDir, mineruCacheDir: cacheRoot, libraryDatabasePath },
  });

  const all = await box.execute('list_paper_figures_and_tables', {});
  assert.equal(all.totalCount, 3);
  assert.equal(all.truncated, false);
  assert.equal(all.items[0].blockId, 'page-1-block-1');
  assert.equal(all.items[0].pageNumber, 1);
  assert.equal(all.items[0].kind, 'figure');
  assert.equal(all.items[0].label, 'Figure 1.2');
  assert.equal(all.items[1].kind, 'table');
  assert.equal(all.items[1].label, '表 1.1');
  assert.equal(all.items[2].kind, 'chart');
  assert.equal(box.registry.listCitations().length, 0, 'listing figures must not consume [Sn] citations');

  // Filter by keyword (CJK), kinds, and page range
  const tablesOnly = await box.execute('list_paper_figures_and_tables', { kinds: ['table'], keyword: '马赫数' });
  assert.equal(tablesOnly.totalCount, 1);
  assert.equal(tablesOnly.items[0].blockId, 'page-1-block-2');

  const page2Only = await box.execute('list_paper_figures_and_tables', { pageStart: 2, pageEnd: 2, kinds: ['chart'] });
  assert.equal(page2Only.totalCount, 1);
  assert.equal(page2Only.items[0].blockId, 'page-2-block-1');

  const limited = await box.execute('list_paper_figures_and_tables', { limit: 2 });
  assert.equal(limited.items.length, 2);
  assert.equal(limited.totalCount, 3);
  assert.equal(limited.truncated, true);

  assert.equal(syncReadCount, 0, 'must never call fs.readFileSync on MinerU JSON');
  assert.equal(asyncReadCount, 1, 'per-document cache must read MinerU JSON only once across repeated calls');
});

// ============================================================================
// 7. Dynamic Long-Document Budgets & 64K Fallback & 32K Context Rot Cap
// ============================================================================

test('dynamic budgets enforce 64K unconfigured fallback, 32K Context Rot cap, and short-paper preservation', () => {
  assert.equal(DEFAULT_CONTEXT_WINDOW_FALLBACK, 64_000);
  assert.equal(SHORT_DOC_MAX_EVIDENCE_TOKENS, 16_000);
  assert.equal(LONG_DOC_MAX_EVIDENCE_TOKENS, 32_000);

  // Unconfigured contextWindow falls back to 64K and still trims when usedContextTokens is high
  const fallbackTrimmed = resolveEvidenceBudget({ usedContextTokens: 50_000, reservedOutputTokens: 4_000 });
  assert.equal(fallbackTrimmed.effectiveContextWindow, 64_000);
  assert.equal(fallbackTrimmed.usedFallbackContextWindow, true);
  assert.equal(fallbackTrimmed.maxEvidenceTokens, 6_000);

  // Short paper preserves existing defaults
  const shortBudgets = resolveAdaptiveLoopBudgets({ enabled: true, contextWindow: 128_000 });
  assert.equal(shortBudgets.isLongDocument, false);
  assert.equal(shortBudgets.maxRounds, 4);
  assert.equal(shortBudgets.maxToolCalls, 10);
  assert.equal(shortBudgets.maxEvidenceTokens, 16_000);

  // Long document on 1M context window: maxRounds=5 (up to 6), maxToolCalls=maxRounds*3 (up to 18), hard 32K evidence cap!
  const long1M = resolveAdaptiveLoopBudgets({ enabled: true, isLongDocument: true, contextWindow: 1_000_000 });
  assert.equal(long1M.isLongDocument, true);
  assert.equal(long1M.maxRounds, 5);
  assert.equal(long1M.maxToolCalls, 15);
  assert.equal(long1M.maxEvidenceTokens, 32_000);

  const long6Rounds = resolveAdaptiveLoopBudgets({ enabled: true, pageCount: 320, maxRounds: 6, contextWindow: 200_000 });
  assert.equal(long6Rounds.maxRounds, 6);
  assert.equal(long6Rounds.maxToolCalls, 18);
  assert.equal(long6Rounds.maxEvidenceTokens, 32_000);

  // Explicit excessive maxEvidenceTokens is still capped at 32K against Context Rot
  assert.equal(createEvidenceRegistry({ isLongDocument: true, maxEvidenceTokens: 99_999 }).getBudget().maxEvidenceTokens, 32_000);

  // Small context window (<64K) on a long document does NOT inflate to 32K
  const smallWindowLong = resolveAdaptiveLoopBudgets({ enabled: true, isLongDocument: true, contextWindow: 32_000 });
  assert.equal(smallWindowLong.maxRounds, 4);
  assert.equal(smallWindowLong.maxToolCalls, 10);
  assert.equal(smallWindowLong.maxEvidenceTokens, 16_000);

  // pickAdaptiveRequestOptions forwards pure-data long-doc keys and strips trusted main-process dependencies
  const picked = pickAdaptiveRequestOptions({
    enabled: true,
    isLongDocument: true,
    pageCount: 280,
    docType: 'thesis',
    structureConfidence: 0.82,
    outlinePreferred: true,
    rewrittenQuery: 'expanded query',
    selectedNodeIds: ['n-1', 'n-2'],
    selectedSectionPathPrefix: 'Chapter 3',
    lockedSectionPrefix: 'Chapter 3',
    ragStore: { bad: true },
    excludedRagKeys: () => [],
  });
  assert.equal(picked.isLongDocument, true);
  assert.equal(picked.pageCount, 280);
  assert.equal(picked.docType, 'thesis');
  assert.equal(picked.structureConfidence, 0.82);
  assert.equal(picked.outlinePreferred, true);
  assert.equal(picked.rewrittenQuery, 'expanded query');
  assert.deepEqual(picked.selectedNodeIds, ['n-1', 'n-2']);
  assert.equal(picked.selectedSectionPathPrefix, 'Chapter 3');
  assert.equal(picked.lockedSectionPrefix, 'Chapter 3');
  assert.equal(picked.ragStore, undefined);
  assert.equal(picked.excludedRagKeys, undefined);
});

// ============================================================================
// 8. In-Loop Context Folding (foldStaleToolMessages + End-to-End Loop)
// ============================================================================

test('foldStaleToolMessages folds rounds >2 old while keeping latest 2 rounds and non-evidence tools verbatim', () => {
  const registry = createEvidenceRegistry();
  for (let i = 1; i <= 6; i += 1) {
    registry.registerEvidence(makeChunk('doc', { chunkId: `c${i}`, pageIndex: 11 + i - 1, text: `Passage ${i} `.repeat(30) }));
  }

  const longPassage = 'Detailed aerodynamic boundary layer equation and experimental results. '.repeat(20);
  const messages = [
    { role: 'system', content: 'System rules' },
    { role: 'user', content: 'Analyze chapters 2-5' },
    // Round 1: evidence tool + outline metadata tool
    { role: 'assistant', content: '', toolCalls: [{ id: 'r1-ev', name: 'search_evidence', arguments: {} }, { id: 'r1-out', name: 'get_paper_outline', arguments: {} }] },
    {
      role: 'tool',
      toolCallId: 'r1-ev',
      content: JSON.stringify({
        evidence: [
          { citationId: 'S1', pageNumber: 12, text: longPassage },
          { citationId: 'S2', pageNumber: 13, text: longPassage },
          { citationId: 'S3', pageNumber: 14, text: longPassage },
          { citationId: 'S4', pageNumber: 15, text: longPassage },
        ],
      }),
    },
    { role: 'tool', toolCallId: 'r1-out', content: JSON.stringify({ sections: [{ title: 'Chapter 1', pageNumber: 1 }] }) },
    // Round 2: recent
    { role: 'assistant', content: '', toolCalls: [{ id: 'r2-ev', name: 'read_section', arguments: {} }] },
    { role: 'tool', toolCallId: 'r2-ev', content: JSON.stringify({ evidence: [{ citationId: 'S5', pageNumber: 16, text: longPassage }] }) },
    // Round 3: recent
    { role: 'assistant', content: '', toolCalls: [{ id: 'r3-ev', name: 'read_section', arguments: {} }] },
    { role: 'tool', toolCallId: 'r3-ev', content: JSON.stringify({ evidence: [{ citationId: 'S6', pageNumber: 17, text: longPassage }] }) },
  ];

  // After round 2 (currentRound=2): nothing folded yet
  const atRound2 = foldStaleToolMessages(messages.slice(0, 7), 2, { registry });
  assert.ok(atRound2[3].content.includes(longPassage), 'round 1 stays verbatim when currentRound=2');

  // At currentRound=3: round 1 evidence folded, round 1 outline kept, rounds 2 & 3 kept verbatim!
  const atRound3 = foldStaleToolMessages(messages, 3, { registry });
  assert.equal(
    atRound3[3].content,
    '[Folded round 1 tool result: registered S1..S4 on pp. 12–15; full text remains indexed in EvidenceRegistry]',
  );
  assert.ok(atRound3[4].content.includes('Chapter 1'), 'non-evidence metadata tool must not be folded');
  assert.ok(atRound3[6].content.includes(longPassage), 'round 2 must remain verbatim');
  assert.ok(atRound3[8].content.includes(longPassage), 'round 3 must remain verbatim');
  // Original input array untouched (pure function)
  assert.ok(messages[3].content.includes(longPassage));
});

test('runAdaptiveQaLoop automatically folds stale round-1 tool outputs by round 4 while keeping rounds 2-3 intact', async () => {
  clearToolCapabilityCache();
  const registry = createEvidenceRegistry();
  const verbose = 'Verbose experimental derivation text for context folding verification. '.repeat(15);
  const s = await createMockServer((_body, res, n) => {
    if (n <= 3) {
      sendSse(res, [{
        choices: [{
          index: 0,
          delta: {
            tool_calls: [{
              index: 0,
              id: `tc-r${n}`,
              type: 'function',
              function: { name: 'search_evidence', arguments: JSON.stringify({ query: `topic-${n}` }) },
            }],
          },
        }],
      }]);
      return;
    }
    sendSse(res, [{ choices: [{ index: 0, delta: { content: 'Synthesized from [S1], [S2], [S3].' } }] }]);
  });

  try {
    const result = await runAdaptiveQaLoop({
      options: {
        baseUrl: s.baseUrl,
        model: 'fold-test',
        messages: [{ role: 'user', content: 'Synthesize across sections' }],
        adaptiveRetrieval: { enabled: true, isLongDocument: true, pageCount: 200 },
      },
      deps: {
        registry,
        toolbox: {
          getToolDefinitions: () => getToolDefinitions({ scopeMode: 'current', isLongDocument: true }),
          async execute(_name: string, args: Record<string, any>) {
            const pageNumber = Number(String(args.query).split('-')[1]) + 10;
            const reg = registry.registerEvidence(makeChunk('book', { chunkId: args.query, pageIndex: pageNumber - 1, text: `${args.query}: ${verbose}` }));
            return { evidence: [{ citationId: reg.citationId, pageNumber, alreadySeen: false, text: `${args.query}: ${verbose}` }] };
          },
          close() {},
        },
      },
    });

    assert.equal(result.finalCitations.length, 3);
    assert.equal(s.requests.length, 4);
    const r4ToolMsgs = s.requests[3].messages.filter((m: any) => m.role === 'tool');
    assert.equal(r4ToolMsgs.length, 3);
    assert.match(r4ToolMsgs[0].content, /^\[Folded round 1 tool result: registered S1 on p\. 11; full text remains indexed in EvidenceRegistry\]$/);
    assert.ok(r4ToolMsgs[1].content.includes(verbose), 'round 2 tool output must remain verbatim');
    assert.ok(r4ToolMsgs[2].content.includes(verbose), 'round 3 tool output must remain verbatim');
  } finally {
    await s.close();
  }
});

// ============================================================================
// 9. Anti-Early-Stop Outline Guidance
// ============================================================================

test('zeroRounds anti-early-stop injects outline nudge once on long documents when get_paper_outline has not been called', async () => {
  clearToolCapabilityCache();
  const registry = createEvidenceRegistry({
    seedCitations: [makeChunk('book', { chunkId: 'seed-1', pageIndex: 0, text: 'Seed intro text' })],
  });
  const callLog: string[] = [];

  const s = await createMockServer((body, res, n) => {
    if (n === 1 || n === 2) {
      // Two zero-new-evidence search rounds (return already-seen seed)
      sendSse(res, [{
        choices: [{
          index: 0,
          delta: {
            tool_calls: [{
              index: 0,
              id: `tc-miss-${n}`,
              type: 'function',
              function: { name: 'search_evidence', arguments: JSON.stringify({ query: `broad-${n}` }) },
            }],
          },
        }],
      }]);
      return;
    }
    if (n === 3) {
      // Confirm system nudge was injected before round 3!
      const hasNudge = body.messages.some(
        (m: any) => m.role === 'system' && typeof m.content === 'string' && m.content.includes('get_paper_outline'),
      );
      assert.equal(hasNudge, true, 'round 3 must receive outline anti-early-stop system nudge');
      sendSse(res, [{
        choices: [{
          index: 0,
          delta: {
            tool_calls: [{
              index: 0,
              id: 'tc-outline',
              type: 'function',
              function: { name: 'get_paper_outline', arguments: JSON.stringify({ maxDepth: 2 }) },
            }],
          },
        }],
      }]);
      return;
    }
    if (n === 4) {
      sendSse(res, [{
        choices: [{
          index: 0,
          delta: {
            tool_calls: [{
              index: 0,
              id: 'tc-sec',
              type: 'function',
              function: { name: 'read_section', arguments: JSON.stringify({ nodeId: 'node-ch5' }) },
            }],
          },
        }],
      }]);
      return;
    }
    sendSse(res, [{ choices: [{ index: 0, delta: { content: 'Located in Chapter 5 via outline [S2].' } }] }]);
  });

  try {
    const result = await runAdaptiveQaLoop({
      options: {
        baseUrl: s.baseUrl,
        model: 'nudge-test',
        messages: [{ role: 'user', content: 'Find the derivation in Chapter 5' }],
        adaptiveRetrieval: { enabled: true, isLongDocument: true, pageCount: 220, maxRounds: 5 },
      },
      deps: {
        registry,
        toolbox: {
          getToolDefinitions: () => getToolDefinitions({ scopeMode: 'current', isLongDocument: true }),
          async execute(name: string) {
            callLog.push(name);
            if (name === 'search_evidence') {
              return { evidence: [{ citationId: 'S1', alreadySeen: true, snippetPreview: 'Seed intro text' }] };
            }
            if (name === 'get_paper_outline') {
              return { nodes: [{ nodeId: 'node-ch5', title: 'Chapter 5', pageStart: 80, pageEnd: 95 }], sections: [{ nodeId: 'node-ch5', title: 'Chapter 5' }], totalCount: 1, hasMore: false };
            }
            if (name === 'read_section') {
              const reg = registry.registerEvidence(makeChunk('book', { chunkId: 'ch5-1', pageIndex: 80, text: 'Chapter 5 exact derivation' }));
              return { found: true, evidence: [{ citationId: reg.citationId, alreadySeen: false, pageNumber: 81, text: 'Chapter 5 exact derivation' }] };
            }
            return {};
          },
          close() {},
        },
      },
    });

    assert.deepEqual(callLog, ['search_evidence', 'search_evidence', 'get_paper_outline', 'read_section']);
    assert.equal(result.retrievalTrace.outlineNudgeInjected, true);
    assert.equal(result.finalCitations.length, 2);
    assert.match(result.answer, /\[S2\]/);
    // Ensure nudge appeared only once in conversation messages
    const nudgeMessages = s.requests.at(-1)!.messages.filter(
      (m: any) => m.role === 'system' && typeof m.content === 'string' && m.content.includes('连续两轮未获得新增证据'),
    );
    assert.equal(nudgeMessages.length, 1);
  } finally {
    await s.close();
  }
});

// ============================================================================
// 10. Adaptive Mode Multi-Turn Coreference Rewrite Support
// ============================================================================

test('adaptive mode coreference rewrite fires on pronoun follow-ups and skips bare explicit formula/structure queries', async () => {
  const history = [
    { role: 'user', content: '本文的悬停涡环模型有哪些关键假设？' },
    { role: 'assistant', content: '作者假设轴对称不可压入流并采用 Prandtl 叶尖损失修正 [S1]。' },
  ];

  // Triggers on multi-turn coreference / ellipsis
  assert.equal(shouldRewriteAdaptiveFollowUpQuery('它的主要局限是什么？', history), true);
  assert.equal(shouldRewriteAdaptiveFollowUpQuery('How does it compare with the XV-15 baseline?', history), true);

  // Skips single-turn queries without prior history
  assert.equal(shouldRewriteAdaptiveFollowUpQuery('它的主要局限是什么？', []), false);

  // Skips bare explicit formula / figure / table / section queries
  assert.equal(shouldRewriteAdaptiveFollowUpQuery('请推导公式 (3.2.1)', history), false);
  assert.equal(shouldRewriteAdaptiveFollowUpQuery('Explain Eq. (12)', history), false);
  assert.equal(shouldRewriteAdaptiveFollowUpQuery('查看表 7.4 的数据', history), false);
  assert.equal(shouldRewriteAdaptiveFollowUpQuery('阅读第 3 章内容', history), false);

  // End-to-end: deps.rewriteQuery fires on pronoun follow-up
  clearToolCapabilityCache();
  let rewriteCalls = 0;
  const s = await createMockServer((_body, res) => {
    sendSse(res, [{ choices: [{ index: 0, delta: { content: 'Rewritten follow-up answered.' } }] }]);
  });
  try {
    const res1 = await runAdaptiveQaLoop({
      options: {
        baseUrl: s.baseUrl,
        model: 'rewrite-test',
        title: 'Rotorcraft Hover Modeling',
        messages: [...history, { role: 'user', content: '它的主要局限是什么？' }],
        adaptiveRetrieval: { enabled: true },
      },
      deps: {
        rewriteQuery: async () => {
          rewriteCalls += 1;
          return '悬停涡环模型及 Prandtl 叶尖损失修正的主要局限';
        },
        toolbox: { getToolDefinitions: () => [], execute: async () => ({}), close() {} },
      },
    });
    assert.equal(rewriteCalls, 1);
    assert.equal(res1.retrievalTrace.rewrittenQuery, '悬停涡环模型及 Prandtl 叶尖损失修正的主要局限');
    assert.ok(
      s.requests[0].messages.some(
        (m: any) => m.role === 'system' && m.content.includes('悬停涡环模型及 Prandtl 叶尖损失修正的主要局限'),
      ),
    );

    // Explicit formula query skips deps.rewriteQuery
    const res2 = await runAdaptiveQaLoop({
      options: {
        baseUrl: s.baseUrl,
        model: 'rewrite-test',
        messages: [...history, { role: 'user', content: '请解释公式 (3.2.1)' }],
        adaptiveRetrieval: { enabled: true },
      },
      deps: {
        rewriteQuery: async () => {
          rewriteCalls += 1;
          return 'should not be called';
        },
        toolbox: { getToolDefinitions: () => [], execute: async () => ({}), close() {} },
      },
    });
    assert.equal(rewriteCalls, 1, 'bare explicit formula query must not trigger coreference rewrite');
    assert.equal(res2.retrievalTrace.rewrittenQuery, undefined);

    // Pre-computed adaptive.rewrittenQuery is honored without invoking deps.rewriteQuery
    const res3 = await runAdaptiveQaLoop({
      options: {
        baseUrl: s.baseUrl,
        model: 'rewrite-test',
        messages: [...history, { role: 'user', content: '为什么呢？' }],
        adaptiveRetrieval: { enabled: true, rewrittenQuery: 'Prandtl 叶尖损失修正失效的物理原因' },
      },
      deps: {
        rewriteQuery: async () => {
          rewriteCalls += 1;
          return 'should not override adaptive.rewrittenQuery';
        },
        toolbox: { getToolDefinitions: () => [], execute: async () => ({}), close() {} },
      },
    });
    assert.equal(rewriteCalls, 1);
    assert.equal(res3.retrievalTrace.rewrittenQuery, 'Prandtl 叶尖损失修正失效的物理原因');
  } finally {
    await s.close();
  }
});

// ============================================================================
// 11. Long-Document Prompt Guidance & Skill Metadata
// ============================================================================

test('qaPromptSystem injects long-document & low-confidence guidance while keeping short-paper prompts untouched', () => {
  // Short papers (<25 pages, !isLongDocument, !outlinePreferred) emit empty guidance & unchanged prompt text
  assert.equal(buildLongDocumentPromptGuidance({ pageCount: 12, docType: 'paper' }), '');
  const baselineMd = buildMarkdownQaPrompt({ adaptiveRetrieval: { enabled: true } });
  const shortPaperMd = buildMarkdownQaPrompt({ pageCount: 18, docType: 'paper', adaptiveRetrieval: { enabled: true } });
  assert.equal(shortPaperMd, baselineMd, 'short paper prompt must stay byte-for-byte identical');

  const baselineHtml = buildHtmlVisualQaPrompt({ adaptiveRetrieval: { enabled: true } });
  const shortPaperHtml = buildHtmlVisualQaPrompt({ pageCount: 24, isLongDocument: false, adaptiveRetrieval: { enabled: true } });
  assert.equal(shortPaperHtml, baselineHtml);

  // Long document (>=25 pages or isLongDocument) injects navigation & tool guidance
  const longMd = buildMarkdownQaPrompt({
    pageCount: 260,
    docType: 'textbook',
    isLongDocument: true,
    structureConfidence: 0.85,
    adaptiveRetrieval: { enabled: true },
  });
  assert.match(longMd, /Long-document navigation guidance/);
  assert.match(longMd, /docType=textbook/);
  assert.match(longMd, /pageCount=260/);
  assert.match(longMd, /get_paper_outline/);
  assert.match(longMd, /maxDepth: 2/);
  assert.match(longMd, /search_evidence/);
  assert.match(longMd, /nodeId/);
  assert.match(longMd, /sectionPathPrefix/);
  assert.match(longMd, /read_section/);
  assert.match(longMd, /list_paper_figures_and_tables/);
  assert.doesNotMatch(longMd, /Low structure confidence warning/);

  // Low structureConfidence (<0.6) injects explicit warning
  const lowConfGuidance = buildLongDocumentPromptGuidance({
    pageCount: 80,
    docType: 'report',
    isLongDocument: true,
    structureConfidence: 0.42,
  });
  assert.match(lowConfGuidance, /Low structure confidence warning \(0\.42\)/);
  assert.match(lowConfGuidance, /keyword\/hybrid search_evidence/);

  // buildAdaptiveQaRules optional second arg supports long-doc options while keeping 1-arg signature unchanged
  const adaptiveLong = buildAdaptiveQaRules('Simplified Chinese', { pageCount: 30, outlinePreferred: true });
  assert.match(adaptiveLong, /Long-document navigation guidance/);

  // Skill long-document metadata
  assert.equal(QA_RESEARCH_SKILLS.length, 6);
  const xrayHints = getSkillLongDocumentHints(getQaResearchSkill('xray'));
  assert.equal(xrayHints?.preferOutlineFirst, true);
  assert.equal(xrayHints?.preferSectionRead, true);
  assert.equal(xrayHints?.preferChapterMapReduce, true);
  assert.equal(xrayHints?.outlineDefaultMaxDepth, 2);

  const customCheck = validateCustomResearchSkill({
    id: 'custom-book-study',
    command: '/book-study',
    label: '教材精读',
    promptDelta: 'Read chapter sections sequentially and verify equations with [Sn].',
    allowedScopes: ['current'],
    longDocumentHints: { preferOutlineFirst: true, preferSectionRead: true, outlineDefaultMaxDepth: 2 },
  });
  assert.equal(customCheck.ok, true);
  assert.deepEqual(customCheck.skill?.longDocumentHints, {
    preferOutlineFirst: true,
    preferSectionRead: true,
    outlineDefaultMaxDepth: 2,
  });
});
