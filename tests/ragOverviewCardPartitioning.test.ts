import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

import type {
  RagDocumentOverviewPayload,
  RagOverviewEstimate,
  RagOverviewGranularity,
} from '../src/types/reader';

test.after(stopEsbuild);

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);

const {
  buildDocumentOutlineTree,
  classifySectionRole,
} = require('../src/shared/longDocOutline.cjs');
const {
  buildOverviewSynthesisPlan,
  classifyOverviewContentKind,
} = require('../electron/backend/rag/overviewPlanner.cjs');
const {
  estimateDocumentOverview,
  exportOverviewToNote,
  generateDocumentOverview,
  getDocumentOverview,
  pauseDocumentOverview,
} = require('../electron/backend/rag/overview.cjs');
const { createRagStore } = require('../electron/backend/ragStore.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { createNoteStore } = require('../electron/backend/noteStore.cjs');
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
const paperBriefs = require('../electron/mcp/domains/paperBriefs.cjs');

// ===========================================================================
// Shared helpers (strict temp-dir isolation + deterministic mock chat)
// ===========================================================================

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `pq-d01-d24-${prefix}-`));
}

function cleanupTempDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  } catch {
    // Windows may briefly hold SQLite WAL handles.
  }
}

function openIsolatedRagStore(tmpDir: string) {
  return createRagStore(
    { ragDatabasePath: path.join(tmpDir, 'paperquay-rag.sqlite') },
    { deferVectorBackfill: true, deferStructureBackfill: true },
  );
}

interface PlanNodeInput {
  nodeId: string;
  parentNodeId?: string | null;
  depth?: number;
  ordinal: number;
  title: string;
  role?: string;
  pageStart?: number | null;
  pageEnd?: number | null;
  chunkCount?: number;
  tokenEstimate?: number;
}

function makePlanNode(input: PlanNodeInput) {
  const pageStart = input.pageStart ?? 0;
  const pageEnd = input.pageEnd ?? pageStart;
  return {
    nodeId: input.nodeId,
    parentNodeId: input.parentNodeId ?? null,
    depth: input.depth ?? 1,
    ordinal: input.ordinal,
    title: input.title,
    sectionPath: [input.title],
    role: input.role ?? 'body',
    pageStart,
    pageEnd,
    pageNumber: pageStart + 1,
    pageStartIndex: pageStart,
    pageEndIndex: pageEnd,
    chunkCount: input.chunkCount ?? 4,
    tokenEstimate: input.tokenEstimate ?? 600,
    hasSummary: false,
    summaryStatus: 'none',
    summaryText: null,
    summaryPreview: null,
    summaryModelKey: null,
    summaryInputFingerprint: null,
  };
}

interface RecordedLlmCall {
  kind: 'node' | 'doc_group' | 'doc_final';
  id: string | null;
  title: string;
  sectionText: string;
  chapterIds: string[];
}

function createDeterministicOverviewChat(
  options: {
    onCall?: (call: RecordedLlmCall, userPayload: Record<string, any>) => void | Promise<void>;
  } = {},
) {
  const calls: RecordedLlmCall[] = [];

  const chatRequestImpl = async (
    _config: Record<string, unknown>,
    messages: Array<{ role: string; content: string }>,
  ) => {
    const userPayload = JSON.parse(messages[1]?.content ?? '{}');
    let record: RecordedLlmCall;
    let responseBody: Record<string, unknown>;

    if (userPayload.node) {
      const node = userPayload.node;
      record = {
        kind: 'node',
        id: String(node.nodeId || ''),
        title: String(node.title || ''),
        sectionText: typeof userPayload.sectionText === 'string' ? userPayload.sectionText : '',
        chapterIds: [],
      };
      responseBody = {
        summary: `Grounded summary for ${node.title} (${node.pageRange || node.nodeId}).`,
        keyPoints: [`Key finding from ${node.title} (${node.pageRange || node.nodeId}).`],
        keyEquationsOrTables: [],
        pageRange: node.pageRange || '',
      };
    } else if (userPayload.groupId) {
      const chapterSummaries = Array.isArray(userPayload.chapterSummaries)
        ? userPayload.chapterSummaries
        : [];
      record = {
        kind: 'doc_group',
        id: String(userPayload.groupId),
        title: String(userPayload.groupTitle || userPayload.groupId),
        sectionText: '',
        chapterIds: chapterSummaries.map((c: any) => String(c.nodeId || '')),
      };
      responseBody = {
        summary: `Group synthesis for ${userPayload.groupTitle} (${userPayload.pageRange || ''}).`,
        keyPoints: [`Covers ${chapterSummaries.length} chapters in ${userPayload.groupId}.`],
        keyEquationsOrTables: [],
        pageRange: userPayload.pageRange || '',
      };
    } else {
      const chapterSummaries = Array.isArray(userPayload.chapterSummaries)
        ? userPayload.chapterSummaries
        : [];
      record = {
        kind: 'doc_final',
        id: null,
        title: String(userPayload.paperTitle || 'Document'),
        sectionText: '',
        chapterIds: chapterSummaries.map((c: any) => String(c.nodeId || '')),
      };
      responseBody = {
        title: userPayload.paperTitle || 'Document Overview',
        executiveSummary: `Executive synthesis across ${chapterSummaries.length} inputs.`,
        coreThemes: ['Structure Accuracy', 'Deterministic Partitioning'],
        readingGuide: 'Read sequentially from first chapter to last chapter.',
        keyTakeaways: ['Verified deterministic planning and overview synthesis.'],
        limitationsOrCaveats: 'None noted in test fixture.',
        chapters: chapterSummaries.map((c: any) => ({
          nodeId: c.nodeId,
          title: c.title,
          pageRange: c.pageRange || '',
          summary: c.summary || `Finalized summary for ${c.title}.`,
        })),
      };
    }

    calls.push(record);
    if (options.onCall) {
      await options.onCall(record, userPayload);
    }

    return {
      choices: [{ message: { content: JSON.stringify(responseBody) } }],
      usage: { prompt_tokens: 200, completion_tokens: 80, total_tokens: 280 },
    };
  };

  return { calls, chatRequestImpl };
}

let cachedPanelComponent: Record<string, any> | null = null;

async function loadOverviewPanelComponent() {
  if (cachedPanelComponent) return cachedPanelComponent;
  const uiBundle = await build({
    stdin: {
      contents: `
        export { LongDocOverviewPanel } from './src/features/reader/LongDocOverviewPanel';
      `,
      resolveDir: repoRoot,
      loader: 'tsx',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    external: ['react', 'react/*', 'react-dom', 'react-dom/*'],
    loader: { '.css': 'empty' },
    write: false,
    logLevel: 'silent',
  });

  const mod = { exports: {} as Record<string, any> };
  new Function('require', 'module', 'exports', uiBundle.outputFiles[0].text)(
    require,
    mod,
    mod.exports,
  );
  cachedPanelComponent = mod.exports;
  return cachedPanelComponent;
}

function setupJsdom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  });
  const saved: Record<string, unknown> = {};
  const keys = [
    'window',
    'document',
    'HTMLElement',
    'Element',
    'Node',
    'Event',
    'MouseEvent',
    'KeyboardEvent',
    'IS_REACT_ACT_ENVIRONMENT',
    'requestAnimationFrame',
    'cancelAnimationFrame',
  ];
  for (const key of keys) saved[key] = (globalThis as Record<string, unknown>)[key];
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const React = require('react');
  const { act } = React;
  const { createRoot } = require('react-dom/client');
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  return {
    dom,
    React,
    act,
    container,
    root,
    async cleanup() {
      await act(async () => root.unmount());
      dom.window.close();
      Object.assign(globalThis, saved);
    },
  };
}

// ===========================================================================
// D01: IEEE/AIAA Roman numbering grammar — zero hierarchy inversion
// ===========================================================================

test('D01: IEEE/AIAA Roman numbering grammar nests 1./2./3. under B. (depth=3) and pops C. back under III. (depth=2)', () => {
  const headings = [
    { title: 'I. Introduction', pageIndex: 0, chunkIndex: 0, level: 1 },
    { title: 'II. Methodology', pageIndex: 1, chunkIndex: 2, level: 1 },
    { title: 'A. Geometric Parameterization', pageIndex: 1, chunkIndex: 3, level: 1 },
    { title: 'B. Aerodynamic Solver', pageIndex: 2, chunkIndex: 4, level: 1 },
    { title: 'C. Structural Finite Element Model', pageIndex: 3, chunkIndex: 5, level: 1 },
    { title: 'D. Coupled Aerostructural Interface', pageIndex: 4, chunkIndex: 6, level: 1 },
    { title: 'E. Aeroacoustic FWH Formulation', pageIndex: 5, chunkIndex: 7, level: 1 },
    { title: 'F. Broadband Trailing-Edge Model', pageIndex: 6, chunkIndex: 8, level: 1 },
    { title: 'G. Adjoint Gradient Computation', pageIndex: 7, chunkIndex: 9, level: 1 },
    { title: 'H. Optimization Problem Formulation', pageIndex: 8, chunkIndex: 10, level: 1 },
    { title: 'III. Results and Discussion', pageIndex: 9, chunkIndex: 11, level: 1 },
    { title: 'A. Baseline Validation', pageIndex: 9, chunkIndex: 12, level: 1 },
    { title: 'B. Aerostructural Optimization', pageIndex: 10, chunkIndex: 13, level: 1 },
    { title: '1. Hover Performance Trade-off', pageIndex: 10, chunkIndex: 14, level: 1 },
    { title: '(1) Tip Mach Sensitivity', pageIndex: 11, chunkIndex: 15, level: 1 },
    { title: '2. Cruise Drag Reduction', pageIndex: 11, chunkIndex: 16, level: 1 },
    { title: '3. Blade Structural Margin', pageIndex: 12, chunkIndex: 17, level: 1 },
    { title: 'C. Aerostructural-Acoustic Optimization', pageIndex: 13, chunkIndex: 18, level: 1 },
    { title: 'IV. Conclusion', pageIndex: 15, chunkIndex: 19, level: 1 },
  ];

  const chunks = headings.map((h, idx) => ({
    chunkId: `c-${idx}`,
    chunkIndex: h.chunkIndex,
    pageIndex: h.pageIndex,
    text: `Substantive body text for ${h.title} with quantitative rotor aerodynamic results.`,
    sectionPath: [h.title],
  }));

  const tree = buildDocumentOutlineTree({
    mineruHeadings: headings,
    chunks,
    pageCount: 16,
    docType: 'paper',
  });

  assert.equal(tree.structureSource, 'mineru_headings');
  const byTitle = new Map<string, any>(tree.nodes.map((n: any) => [n.title, n]));

  // Top-level Roman chapters at depth 1
  for (const romanTitle of ['I. Introduction', 'II. Methodology', 'III. Results and Discussion', 'IV. Conclusion']) {
    const node = byTitle.get(romanTitle);
    assert.ok(node, `expected top-level node "${romanTitle}"`);
    assert.equal(node.depth, 1, `${romanTitle} must have depth=1`);
    assert.equal(node.parentNodeId, null, `${romanTitle} must be a root`);
  }

  // II. Methodology owns A..H at depth 2
  const secII = byTitle.get('II. Methodology');
  const childrenOfII = tree.nodes.filter((n: any) => n.parentNodeId === secII.nodeId);
  assert.equal(childrenOfII.length, 8);
  assert.ok(childrenOfII.every((n: any) => n.depth === 2));

  // III. Results owns A., B., C. at depth 2
  const secIII = byTitle.get('III. Results and Discussion');
  const secIIIA = byTitle.get('A. Baseline Validation');
  const secIIIB = byTitle.get('B. Aerostructural Optimization');
  const secIIIC = byTitle.get('C. Aerostructural-Acoustic Optimization');
  assert.equal(secIIIA.depth, 2);
  assert.equal(secIIIA.parentNodeId, secIII.nodeId);
  assert.equal(secIIIB.depth, 2);
  assert.equal(secIIIB.parentNodeId, secIII.nodeId);
  assert.equal(secIIIC.depth, 2, 'C. must pop back to depth=2 under III., never inverted under 3.');
  assert.equal(secIIIC.parentNodeId, secIII.nodeId, 'C. parent must be III. Results and Discussion');

  // 1., 2., 3. nest cleanly under B. at depth 3; (1) nests under 1. at depth 4
  for (const subTitle of ['1. Hover Performance Trade-off', '2. Cruise Drag Reduction', '3. Blade Structural Margin']) {
    const sub = byTitle.get(subTitle);
    assert.ok(sub);
    assert.equal(sub.depth, 3, `${subTitle} must nest at depth=3`);
    assert.equal(sub.parentNodeId, secIIIB.nodeId, `${subTitle} must have B. as parent`);
  }
  const depth4 = byTitle.get('(1) Tip Mach Sensitivity');
  assert.equal(depth4.depth, 4);
  assert.equal(depth4.parentNodeId, byTitle.get('1. Hover Performance Trade-off').nodeId);
});

// ===========================================================================
// D02: Chinese hierarchy (第X章 > 第X节, 一、 > （一） > 1. > （1）)
// ===========================================================================

test('D02: Chinese hierarchy maps 第X章 > 第X节 and 一、 > （一） > 1. > （1） continuously without 1. jumping above （一）', () => {
  // Part A: 第X章 > 第X节
  const thesisHeadings = [
    { title: '第1章 绪论', pageIndex: 0, chunkIndex: 0, level: 1 },
    { title: '第1节 研究背景与意义', pageIndex: 0, chunkIndex: 1, level: 1 },
    { title: '第2节 国内外研究现状', pageIndex: 2, chunkIndex: 2, level: 1 },
    { title: '第2章 倾转旋翼气动建模', pageIndex: 5, chunkIndex: 3, level: 1 },
    { title: '第1节 动量叶素理论', pageIndex: 5, chunkIndex: 4, level: 1 },
  ];
  const thesisTree = buildDocumentOutlineTree({
    mineruHeadings: thesisHeadings,
    chunks: thesisHeadings.map((h, i) => ({
      chunkId: `zh-a-${i}`,
      chunkIndex: i,
      pageIndex: h.pageIndex,
      text: `${h.title} 的正文内容说明。`,
    })),
    pageCount: 10,
    docType: 'thesis',
  });
  const byTitleA = new Map<string, any>(thesisTree.nodes.map((n: any) => [n.title, n]));
  assert.equal(byTitleA.get('第1章 绪论').depth, 1);
  assert.equal(byTitleA.get('第1节 研究背景与意义').depth, 2);
  assert.equal(byTitleA.get('第1节 研究背景与意义').parentNodeId, byTitleA.get('第1章 绪论').nodeId);
  assert.equal(byTitleA.get('第2节 国内外研究现状').depth, 2);
  assert.equal(byTitleA.get('第2节 国内外研究现状').parentNodeId, byTitleA.get('第1章 绪论').nodeId);
  assert.equal(byTitleA.get('第2章 倾转旋翼气动建模').depth, 1);
  assert.equal(byTitleA.get('第1节 动量叶素理论').depth, 2);
  assert.equal(byTitleA.get('第1节 动量叶素理论').parentNodeId, byTitleA.get('第2章 倾转旋翼气动建模').nodeId);

  // Part B: 一、 > （一） > 1. > （1）
  const officialHeadings = [
    { title: '一、研究背景', pageIndex: 0, chunkIndex: 0, level: 1 },
    { title: '（一）国内研究现状', pageIndex: 0, chunkIndex: 1, level: 1 },
    { title: '1. 旋翼气动分析', pageIndex: 1, chunkIndex: 2, level: 1 },
    { title: '（1）悬停工况建模', pageIndex: 2, chunkIndex: 3, level: 1 },
    { title: '（2）巡航工况建模', pageIndex: 3, chunkIndex: 4, level: 1 },
    { title: '2. 声学预测方法', pageIndex: 4, chunkIndex: 5, level: 1 },
    { title: '（二）国外研究现状', pageIndex: 5, chunkIndex: 6, level: 1 },
    { title: '二、总体设计方案', pageIndex: 7, chunkIndex: 7, level: 1 },
  ];
  const officialTree = buildDocumentOutlineTree({
    mineruHeadings: officialHeadings,
    chunks: officialHeadings.map((h, i) => ({
      chunkId: `zh-b-${i}`,
      chunkIndex: i,
      pageIndex: h.pageIndex,
      text: `${h.title} 的详细技术描述。`,
    })),
    pageCount: 10,
    docType: 'report',
  });
  const byTitleB = new Map<string, any>(officialTree.nodes.map((n: any) => [n.title, n]));

  const lv1 = byTitleB.get('一、研究背景');
  const lv2a = byTitleB.get('（一）国内研究现状');
  const lv3a = byTitleB.get('1. 旋翼气动分析');
  const lv4a = byTitleB.get('（1）悬停工况建模');
  const lv4b = byTitleB.get('（2）巡航工况建模');
  const lv3b = byTitleB.get('2. 声学预测方法');
  const lv2b = byTitleB.get('（二）国外研究现状');
  const lv1b = byTitleB.get('二、总体设计方案');

  assert.equal(lv1.depth, 1);
  assert.equal(lv2a.depth, 2);
  assert.equal(lv2a.parentNodeId, lv1.nodeId);
  assert.equal(lv3a.depth, 3, '1. must stay nested under （一）, never jump above it');
  assert.equal(lv3a.parentNodeId, lv2a.nodeId);
  assert.equal(lv4a.depth, 4);
  assert.equal(lv4a.parentNodeId, lv3a.nodeId);
  assert.equal(lv4b.depth, 4);
  assert.equal(lv4b.parentNodeId, lv3a.nodeId);
  assert.equal(lv3b.depth, 3);
  assert.equal(lv3b.parentNodeId, lv2a.nodeId);
  assert.equal(lv2b.depth, 2);
  assert.equal(lv2b.parentNodeId, lv1.nodeId);
  assert.equal(lv1b.depth, 1);
  assert.equal(lv1b.parentNodeId, null);
});

// ===========================================================================
// D03: Example / Problem / Exercise / Theorem / Box stay nested inside chapter
// ===========================================================================

test('D03: isolated Example 1.2, Problem 3.4, Exercise 2, Theorem 4.1, and Box 1 do not float to depth=1', () => {
  const headings = [
    { title: 'Chapter 1: Rotor Momentum Theory', pageIndex: 0, chunkIndex: 0, level: 1 },
    { title: '1.1 Governing Equations', pageIndex: 1, chunkIndex: 1, level: 1 },
    { title: 'Example 1.2: Hover Thrust Estimation', pageIndex: 2, chunkIndex: 2, level: 1 },
    { title: 'Theorem 4.1: Circulation Conservation', pageIndex: 4, chunkIndex: 3, level: 1 },
    { title: 'Box 1: Engineering Tip on Disk Loading', pageIndex: 5, chunkIndex: 4, level: 1 },
    { title: 'Chapter 2: Blade Element Modeling', pageIndex: 7, chunkIndex: 5, level: 1 },
    { title: 'Problem 3.4: Optimal Twist Distribution', pageIndex: 9, chunkIndex: 6, level: 1 },
    { title: 'Exercise 2: Profile Power Comparison', pageIndex: 11, chunkIndex: 7, level: 1 },
  ];

  const tree = buildDocumentOutlineTree({
    mineruHeadings: headings,
    chunks: headings.map((h, i) => ({
      chunkId: `ex-${i}`,
      chunkIndex: i,
      pageIndex: h.pageIndex,
      text: `Textbook discussion for ${h.title} with derivations.`,
    })),
    pageCount: 14,
    docType: 'textbook',
  });

  const byTitle = new Map<string, any>(tree.nodes.map((n: any) => [n.title, n]));
  const ch1 = byTitle.get('Chapter 1: Rotor Momentum Theory');
  const sec11 = byTitle.get('1.1 Governing Equations');
  const ch2 = byTitle.get('Chapter 2: Blade Element Modeling');

  assert.equal(ch1.depth, 1);
  assert.equal(sec11.depth, 2);
  assert.equal(sec11.parentNodeId, ch1.nodeId);
  assert.equal(ch2.depth, 1);

  for (const title of [
    'Example 1.2: Hover Thrust Estimation',
    'Theorem 4.1: Circulation Conservation',
    'Box 1: Engineering Tip on Disk Loading',
  ]) {
    const node = byTitle.get(title);
    assert.ok(node, `expected ${title}`);
    assert.ok(node.depth > 1, `${title} must NOT float to depth=1`);
    assert.equal(node.parentNodeId, sec11.nodeId, `${title} must nest under 1.1`);
  }

  for (const title of [
    'Problem 3.4: Optimal Twist Distribution',
    'Exercise 2: Profile Power Comparison',
  ]) {
    const node = byTitle.get(title);
    assert.ok(node, `expected ${title}`);
    assert.ok(node.depth > 1, `${title} must NOT float to depth=1`);
    assert.equal(node.parentNodeId, ch2.nodeId, `${title} must nest under Chapter 2`);
  }

  // Only the two real chapters should be depth=1 roots.
  const roots = tree.nodes.filter((n: any) => n.depth === 1);
  assert.deepEqual(
    roots.map((r: any) => r.title),
    ['Chapter 1: Rotor Momentum Theory', 'Chapter 2: Blade Element Modeling'],
  );
});

// ===========================================================================
// D04: Spaced decorative headings (O U T L I N E, C O N T E N T S)
// ===========================================================================

test('D04: spaced decorative headings (O U T L I N E, C O N T E N T S) are normalized and denoised cleanly', () => {
  // 1. MinerU heading denoising
  const mineruTree = buildDocumentOutlineTree({
    mineruHeadings: [
      { title: 'C O N T E N T S', pageIndex: 0, chunkIndex: 0, level: 1 },
      { title: 'O U T L I N E', pageIndex: 1, chunkIndex: 1, level: 1 },
      { title: 'Chapter 1: Introduction', pageIndex: 2, chunkIndex: 2, level: 1 },
      { title: 'Chapter 2: Acoustics', pageIndex: 6, chunkIndex: 3, level: 1 },
    ],
    chunks: [
      { chunkId: 'c0', chunkIndex: 0, pageIndex: 0, text: 'Table of contents listing chapters.' },
      { chunkId: 'c1', chunkIndex: 1, pageIndex: 1, text: 'Brief chapter outline bullets.' },
      { chunkId: 'c2', chunkIndex: 2, pageIndex: 2, text: 'Chapter 1 substantive introduction.' },
      { chunkId: 'c3', chunkIndex: 3, pageIndex: 6, text: 'Chapter 2 acoustic formulation.' },
    ],
    pageCount: 10,
    docType: 'textbook',
  });

  const titles = mineruTree.nodes.map((n: any) => n.title);
  assert.equal(
    titles.some((t: string) => /O\s*U\s*T\s*L\s*I\s*N\s*E/i.test(t)),
    false,
    'O U T L I N E must be denoised out of MinerU headings',
  );
  const contentsNode = mineruTree.nodes.find((n: any) => n.title === 'CONTENTS');
  assert.ok(contentsNode, 'C O N T E N T S should normalize to CONTENTS');
  assert.equal(contentsNode.role, 'front_matter');

  // 2. PDF outline normalization
  const pdfTree = buildDocumentOutlineTree({
    pdfOutline: [
      { title: 'C O N T E N T S', pageNumber: 1, items: [] },
      { title: 'Chapter 1: Introduction', pageNumber: 3, items: [] },
      { title: 'Chapter 2: Acoustics', pageNumber: 7, items: [] },
    ],
    chunks: [
      { chunkId: 'p0', chunkIndex: 0, pageIndex: 0, text: 'Contents page text.' },
      { chunkId: 'p1', chunkIndex: 1, pageIndex: 2, text: 'Chapter 1 body.' },
      { chunkId: 'p2', chunkIndex: 2, pageIndex: 6, text: 'Chapter 2 body.' },
    ],
    pageCount: 10,
  });
  assert.equal(pdfTree.nodes[0].title, 'CONTENTS');
  assert.equal(pdfTree.nodes[0].role, 'front_matter');

  // 3. Planner classification & boilerplate filtering
  assert.equal(classifyOverviewContentKind('O U T L I N E'), 'decorative_outline');
  assert.equal(classifyOverviewContentKind('C O N T E N T S'), 'decorative_outline');
  assert.equal(classifyOverviewContentKind('T A B L E  O F  C O N T E N T S'), 'decorative_outline');

  const plannerNodes = [
    makePlanNode({ nodeId: 'n-outline', ordinal: 0, title: 'O U T L I N E', role: 'body', tokenEstimate: 120 }),
    makePlanNode({ nodeId: 'n-contents', ordinal: 1, title: 'C O N T E N T S', role: 'front_matter', tokenEstimate: 200 }),
    makePlanNode({ nodeId: 'n-ch1', ordinal: 2, title: 'Chapter 1: Introduction', role: 'body', tokenEstimate: 900 }),
  ];
  const standardPlan = buildOverviewSynthesisPlan({ nodes: plannerNodes, granularity: 'standard' });
  assert.equal(standardPlan.filteredContentCount, 2);
  assert.deepEqual(standardPlan.units.map((u: any) => u.unitId), ['n-ch1']);

  const detailedPlan = buildOverviewSynthesisPlan({ nodes: plannerNodes, granularity: 'detailed' });
  assert.equal(detailedPlan.filteredContentCount, 0);
  assert.equal(detailedPlan.units.length, 3);
});

// ===========================================================================
// D05: Paper title root (n-1) safe front_matter marking without cascading
// ===========================================================================

test('D05: matching paper title root n-1 becomes front_matter only when it does not carry body child sections', () => {
  const docTitle = 'Aerostructural-Acoustic Optimization of Tiltrotor eVTOL Aircraft';

  // Case A: n-1 matches document title, carries no body children, followed by body chapters -> front_matter
  const treeClean = buildDocumentOutlineTree({
    title: docTitle,
    mineruHeadings: [
      { title: docTitle, pageIndex: 0, chunkIndex: 0, level: 1 },
      { title: 'Abstract', pageIndex: 0, chunkIndex: 1, level: 2 },
      { title: 'I. Introduction', pageIndex: 1, chunkIndex: 2, level: 1 },
      { title: 'II. Methodology', pageIndex: 3, chunkIndex: 3, level: 1 },
    ],
    chunks: [
      { chunkId: 'a0', chunkIndex: 0, pageIndex: 0, text: 'Author list and affiliations.' },
      { chunkId: 'a1', chunkIndex: 1, pageIndex: 0, text: 'Abstract summarizing key results.' },
      { chunkId: 'a2', chunkIndex: 2, pageIndex: 1, text: 'Introduction text.' },
      { chunkId: 'a3', chunkIndex: 3, pageIndex: 3, text: 'Methodology text.' },
    ],
    pageCount: 6,
  });

  const n1Clean = treeClean.nodes.find((n: any) => n.nodeId === 'n-1');
  const introClean = treeClean.nodes.find((n: any) => n.title === 'I. Introduction');
  assert.equal(n1Clean.role, 'front_matter');
  assert.equal(introClean.role, 'body');

  // Case B: n-1 matches document title BUT carries real body child sections -> must NOT cascade front_matter!
  const treeWithBodyChildren = buildDocumentOutlineTree({
    title: docTitle,
    mineruHeadings: [
      { title: docTitle, pageIndex: 0, chunkIndex: 0, level: 1 },
      { title: '1.1 Aerodynamic Model', pageIndex: 1, chunkIndex: 1, level: 2 },
      { title: '1.2 Acoustic Prediction', pageIndex: 2, chunkIndex: 2, level: 2 },
      { title: '2. Experimental Validation', pageIndex: 4, chunkIndex: 3, level: 1 },
    ],
    chunks: [
      { chunkId: 'b0', chunkIndex: 0, pageIndex: 0, text: 'Title intro.' },
      { chunkId: 'b1', chunkIndex: 1, pageIndex: 1, text: 'Aerodynamic model details.' },
      { chunkId: 'b2', chunkIndex: 2, pageIndex: 2, text: 'Acoustic prediction details.' },
      { chunkId: 'b3', chunkIndex: 3, pageIndex: 4, text: 'Validation details.' },
    ],
    pageCount: 6,
  });

  const n1Wrapped = treeWithBodyChildren.nodes.find((n: any) => n.nodeId === 'n-1');
  const child11 = treeWithBodyChildren.nodes.find((n: any) => n.title === '1.1 Aerodynamic Model');
  const child12 = treeWithBodyChildren.nodes.find((n: any) => n.title === '1.2 Acoustic Prediction');
  assert.equal(n1Wrapped.role, 'body', 'root carrying body children must not become front_matter');
  assert.equal(child11.role, 'body', 'body child 1.1 must never inherit front_matter');
  assert.equal(child12.role, 'body', 'body child 1.2 must never inherit front_matter');
});

// ===========================================================================
// D06: subdivideOversizedLeaves sparse 2-chunk 32-page chapter + no nested titles
// ===========================================================================

test('D06: subdivideOversizedLeaves skips empty middle bands, keeps 100% chunk mapping, and avoids nested (Pages ...) titles', () => {
  // Part A: Sparse 32-page chapter with ONLY 2 chunks (page 0 and page 31, pages 1..30 empty)
  const sparseChunks = [
    { chunkId: 'sparse-first', chunkIndex: 0, pageIndex: 0, text: 'Opening text on page 1.' },
    { chunkId: 'sparse-last', chunkIndex: 1, pageIndex: 31, text: 'Closing text on page 32.' },
  ];
  const sparseTree = buildDocumentOutlineTree({
    pdfOutline: [
      { title: 'Chapter 1: Sparse Survey', pageNumber: 1, items: [] },
      { title: 'Chapter 2: Tail Summary', pageNumber: 33, items: [] },
    ],
    chunks: [
      ...sparseChunks,
      { chunkId: 'ch2-c', chunkIndex: 2, pageIndex: 32, text: 'Chapter 2 content.' },
    ],
    pageCount: 34,
    maxLeafPages: 12,
  });

  const ch1 = sparseTree.nodes.find((n: any) => n.title === 'Chapter 1: Sparse Survey');
  assert.ok(ch1);
  const ch1Slices = sparseTree.nodes.filter((n: any) => n.parentNodeId === ch1.nodeId);
  assert.equal(ch1Slices.length, 2, 'empty middle band must be skipped, leaving exactly 2 non-empty slices');
  assert.equal(
    sparseTree.nodes.some((n: any) => n.chunkCount === 0),
    false,
    'ZERO nodes may have chunkCount === 0',
  );
  assert.equal(Object.keys(sparseTree.chunkNodeMap).length, 3, '100% chunk mapping preserved');
  assert.ok(ch1Slices.some((s: any) => s.nodeId === sparseTree.chunkNodeMap['sparse-first']));
  assert.ok(ch1Slices.some((s: any) => s.nodeId === sparseTree.chunkNodeMap['sparse-last']));

  // Part B: Multi-level recursive subdivision never produces nested "(Pages ...) (Pages ...)" or "(Pages ...) (Part ...)"
  const denseChunks = Array.from({ length: 24 }, (_, idx) => ({
    chunkId: `dense-${idx}`,
    chunkIndex: idx,
    pageIndex: idx * 2,
    text: `Detailed mathematical derivation segment ${idx} `.repeat(35),
  }));
  const recursiveTree = buildDocumentOutlineTree({
    pdfOutline: [
      { title: 'Chapter 1: Huge Derivation', pageNumber: 1, items: [] },
      { title: 'Chapter 2: Appendix Notes', pageNumber: 50, items: [] },
    ],
    chunks: [
      ...denseChunks,
      { chunkId: 'dense-end', chunkIndex: 24, pageIndex: 49, text: 'Short appendix note.' },
    ],
    pageCount: 52,
    maxLeafPages: 8,
    maxLeafTokens: 450,
  });

  assert.equal(
    recursiveTree.nodes.some((n: any) => n.chunkCount === 0),
    false,
    'recursive subdivision must produce ZERO empty slices',
  );
  assert.equal(Object.keys(recursiveTree.chunkNodeMap).length, 25, '100% chunk mapping after recursive split');
  const nestedLabelRe = /\((?:Pages?\s+\d+[^)]*|Part\s+\d+)\)\s*\((?:Pages?\s+\d+[^)]*|Part\s+\d+)\)/i;
  for (const node of recursiveTree.nodes) {
    assert.equal(
      nestedLabelRe.test(node.title),
      false,
      `recursive subdivision must never produce nested title: "${node.title}"`,
    );
  }
});

// ===========================================================================
// D07: overviewPlanner skips explicit chunkCount === 0 nodes in all granularities
// ===========================================================================

test('D07: overviewPlanner skips explicit chunkCount === 0 empty nodes across compact, standard, and detailed', () => {
  const nodes = [
    makePlanNode({ nodeId: 'ch1', ordinal: 0, title: 'Chapter 1: Intro', pageStart: 0, pageEnd: 5, chunkCount: 6, tokenEstimate: 1200 }),
    makePlanNode({ nodeId: 'empty-leaf', ordinal: 1, title: 'Blank Divider Page', pageStart: 6, pageEnd: 6, chunkCount: 0, tokenEstimate: 0 }),
    makePlanNode({ nodeId: 'empty-parent', ordinal: 2, title: 'Empty Wrapper', pageStart: 7, pageEnd: 8, chunkCount: 0, tokenEstimate: 0 }),
    makePlanNode({
      nodeId: 'empty-child',
      parentNodeId: 'empty-parent',
      depth: 2,
      ordinal: 3,
      title: 'Empty Child',
      pageStart: 7,
      pageEnd: 8,
      chunkCount: 0,
      tokenEstimate: 0,
    }),
    makePlanNode({ nodeId: 'ch2', ordinal: 4, title: 'Chapter 2: Results', pageStart: 9, pageEnd: 15, chunkCount: 8, tokenEstimate: 1800 }),
  ];

  const emptyIds = new Set(['empty-leaf', 'empty-parent', 'empty-child']);
  for (const granularity of ['compact', 'standard', 'detailed'] as const) {
    const plan = buildOverviewSynthesisPlan({ nodes, granularity });
    assert.ok(plan.emptySkippedNodeCount >= 3, `${granularity}: expected >= 3 empty skipped nodes`);
    for (const unit of plan.units) {
      assert.equal(emptyIds.has(unit.unitId), false, `${granularity}: empty unitId leaked`);
      assert.equal(
        unit.includedNodeIds.some((id: string) => emptyIds.has(id)),
        false,
        `${granularity}: empty node leaked into includedNodeIds`,
      );
    }
    assert.deepEqual(
      plan.plannedChapters.map((c: any) => c.nodeId),
      ['ch1', 'ch2'],
      `${granularity}: plannedChapters must contain only non-empty chapters`,
    );
  }
});

// ===========================================================================
// D08: overviewPlanner merges adjacent same-parent micro-leaves within budget
// ===========================================================================

test('D08: overviewPlanner merges adjacent same-parent micro-leaves within <=4500 budget using selected_nodes', () => {
  const nodes = [
    // Parent 1 exceeds collapse budget (9020 tokens), so it drills into children
    makePlanNode({ nodeId: 'ch1', ordinal: 0, title: 'Chapter 1: System Design', pageStart: 0, pageEnd: 19, chunkCount: 30, tokenEstimate: 9020 }),
    makePlanNode({ nodeId: 's1', parentNodeId: 'ch1', depth: 2, ordinal: 1, title: '1.1 Large Overview', pageStart: 0, pageEnd: 8, chunkCount: 14, tokenEstimate: 4450 }),
    makePlanNode({ nodeId: 's2', parentNodeId: 'ch1', depth: 2, ordinal: 2, title: '1.2 Micro Note A', pageStart: 9, pageEnd: 9, chunkCount: 1, tokenEstimate: 100 }),
    makePlanNode({ nodeId: 's3', parentNodeId: 'ch1', depth: 2, ordinal: 3, title: '1.3 Micro Note B', pageStart: 10, pageEnd: 10, chunkCount: 1, tokenEstimate: 120 }),
    makePlanNode({ nodeId: 's4', parentNodeId: 'ch1', depth: 2, ordinal: 4, title: '1.4 Micro Note C', pageStart: 11, pageEnd: 11, chunkCount: 1, tokenEstimate: 150 }),
    makePlanNode({ nodeId: 's5', parentNodeId: 'ch1', depth: 2, ordinal: 5, title: '1.5 Large Detailed Analysis', pageStart: 12, pageEnd: 19, chunkCount: 13, tokenEstimate: 4200 }),
    // Parent 2 also has a micro-leaf; must NEVER merge across parents with Parent 1
    makePlanNode({ nodeId: 'ch2', ordinal: 6, title: 'Chapter 2: Validation', pageStart: 20, pageEnd: 29, chunkCount: 20, tokenEstimate: 6100 }),
    makePlanNode({ nodeId: 's6', parentNodeId: 'ch2', depth: 2, ordinal: 7, title: '2.1 Micro Preamble', pageStart: 20, pageEnd: 20, chunkCount: 1, tokenEstimate: 90 }),
    makePlanNode({ nodeId: 's7', parentNodeId: 'ch2', depth: 2, ordinal: 8, title: '2.2 Full Wind Tunnel Test', pageStart: 21, pageEnd: 29, chunkCount: 19, tokenEstimate: 6010 }),
  ];

  const plan = buildOverviewSynthesisPlan({ nodes, granularity: 'standard' });
  const ch1Children = plan.childrenByParent.get('ch1') ?? [];
  assert.equal(ch1Children.length, 3, 's1, merged(s2+s3+s4), and s5 should form 3 planned children');

  const merged = ch1Children[1];
  assert.equal(merged.primaryNodeId, 's2');
  assert.equal(merged.inputKind, 'merged');
  assert.equal(merged.readMode, 'selected_nodes');
  assert.deepEqual(merged.includedNodeIds, ['s2', 's3', 's4']);
  assert.deepEqual(merged.absorbedNodeIds, ['s3', 's4']);
  assert.equal(merged.tokenEstimate, 370);
  assert.ok(merged.tokenEstimate <= 4500);
  assert.equal(merged.pageRange, 'pp. 10-12');

  // Large siblings stayed unmerged because 4450+100 > 4500 and 370+4200 > 4500
  assert.deepEqual(ch1Children[0].includedNodeIds, ['s1']);
  assert.deepEqual(ch1Children[2].includedNodeIds, ['s5']);

  // Cross-parent micro-leaf s6 remained under ch2 and did not merge with s5 or ch1
  const ch2Children = plan.childrenByParent.get('ch2') ?? [];
  assert.equal(ch2Children.some((u: any) => u.includedNodeIds.includes('s6')), true);
  assert.equal(ch1Children.some((u: any) => u.includedNodeIds.includes('s6')), false);
});

// ===========================================================================
// D09: Single-child redundant parent passthrough (directTokens < 120)
// ===========================================================================

test('D09: single-child redundant parent passthrough (directTokens < 120) eliminates redundant parent LLM call', async (t) => {
  // Unit-level planner checks
  const nodes = [
    // Zero direct tokens -> pure passthrough
    makePlanNode({ nodeId: 'p1', ordinal: 0, title: 'Part I: Aerodynamics', pageStart: 0, pageEnd: 5, chunkCount: 6, tokenEstimate: 1000 }),
    makePlanNode({ nodeId: 'c1', parentNodeId: 'p1', depth: 2, ordinal: 1, title: '1.1 Rotor Theory', pageStart: 0, pageEnd: 5, chunkCount: 6, tokenEstimate: 1000 }),
    // Small direct tokens (50 < 120) + generic child title -> passthrough via selected_nodes inheriting parent title
    makePlanNode({ nodeId: 'p2', ordinal: 2, title: 'Chapter 2: Acoustic Model', pageStart: 6, pageEnd: 11, chunkCount: 7, tokenEstimate: 1050 }),
    makePlanNode({ nodeId: 'c2', parentNodeId: 'p2', depth: 2, ordinal: 3, title: 'Section 1', pageStart: 6, pageEnd: 11, chunkCount: 6, tokenEstimate: 1000 }),
    // Substantial direct tokens (500 >= 120) -> NOT passthrough
    makePlanNode({ nodeId: 'p3', ordinal: 4, title: 'Chapter 3: Synthesis', pageStart: 12, pageEnd: 20, chunkCount: 12, tokenEstimate: 1500 }),
    makePlanNode({ nodeId: 'c3', parentNodeId: 'p3', depth: 2, ordinal: 5, title: '3.1 Detailed Subtopic', pageStart: 14, pageEnd: 20, chunkCount: 8, tokenEstimate: 1000 }),
  ];

  const standardPlan = buildOverviewSynthesisPlan({ nodes, granularity: 'standard' });
  const detailedPlan = buildOverviewSynthesisPlan({ nodes, granularity: 'detailed' });

  // Detailed keeps all 6 nodes; standard collapses p1->c1 and p2->c2, saving 2 redundant parent calls
  assert.equal(detailedPlan.units.length, 6);
  assert.equal(standardPlan.units.length, 4);

  const u1 = standardPlan.byId.get('c1');
  assert.ok(u1);
  assert.equal(u1.depth, 1);
  assert.equal(u1.inputKind, 'passthrough');
  assert.equal(u1.readMode, 'subtree');
  assert.deepEqual(u1.passthroughFromNodeIds, ['p1']);
  assert.equal(standardPlan.byId.has('p1'), false);

  const u2 = standardPlan.byId.get('c2');
  assert.ok(u2);
  assert.equal(u2.depth, 1);
  assert.equal(u2.title, 'Chapter 2: Acoustic Model', 'generic child title should inherit parent title');
  assert.equal(u2.readMode, 'selected_nodes');
  assert.deepEqual(u2.includedNodeIds, ['p2', 'c2']);
  assert.deepEqual(u2.passthroughFromNodeIds, ['p2']);

  // Negative control: p3 (directTokens = 500 >= 120) stays a synthesis parent
  const u3 = standardPlan.byId.get('p3');
  assert.ok(u3);
  assert.equal(u3.inputKind, 'synthesis');
  assert.deepEqual(u3.childUnitIds, ['c3']);

  // End-to-end LLM execution check on real SQLite store verifying redundant parent call is eliminated
  const tmpDir = makeTempDir('d09');
  const ragStore = openIsolatedRagStore(tmpDir);
  t.after(() => {
    ragStore.close();
    cleanupTempDir(tmpDir);
  });

  const documentKey = 'paper_d09_passthrough';
  ragStore.indexDocument({
    documentKey,
    title: 'Single-Child Passthrough Doc',
    sourceType: 'mineru-markdown',
    sourceSignature: 'sig-d09',
    embeddingModelKey: 'embed-d09',
    totalChunkCount: 2,
    pageCount: 6,
    pdfOutline: [
      {
        title: 'Chapter 1: Wrapper',
        pageNumber: 1,
        items: [{ title: '1.1 Core Content', pageNumber: 1, items: [] }],
      },
      { title: 'Chapter 2: Conclusions', pageNumber: 4, items: [] },
    ],
    chunks: [
      { chunkId: 'd09-c0', chunkIndex: 0, pageIndex: 1, text: 'Detailed rotor analysis content '.repeat(30), embedding: [1, 0, 0, 0] },
      { chunkId: 'd09-c1', chunkIndex: 1, pageIndex: 4, text: 'Final conclusions and recommendations '.repeat(30), embedding: [0, 1, 0, 0] },
    ],
  });

  const estStd = await estimateDocumentOverview({ ragStore, documentKey, modelKey: 'mock-m', granularity: 'standard' });
  const estDet = await estimateDocumentOverview({ ragStore, documentKey, modelKey: 'mock-m', granularity: 'detailed' });
  assert.equal(estDet.estimatedCalls, 4, 'detailed: 1.1 + Ch1 parent + Ch2 + doc overview = 4');
  assert.equal(estStd.estimatedCalls, 3, 'standard passthrough eliminates redundant Ch1 parent call -> 3');

  const { calls, chatRequestImpl } = createDeterministicOverviewChat();
  const genStd = await generateDocumentOverview({
    ragStore,
    documentKey,
    modelKey: 'mock-m',
    granularity: 'standard',
    chatRequestImpl,
  });
  assert.equal(genStd.llmCallsUsed, 3);
  assert.equal(calls.filter((c) => c.kind === 'node').length, 2);
});

// ===========================================================================
// D10: Three granularities on 600+ node textbook fixture
// ===========================================================================

test('D10: compact/standard/detailed granularities compress 600+ node textbook dramatically in standard and further in compact', () => {
  const nodes: Array<Record<string, any>> = [];
  let ordinal = 0;
  let pageCursor = 0;

  // 15 chapters: 6 concise chapters (~3,000 tokens each, <= 4,500) + 9 deep chapters (~15,000 tokens each)
  for (let ch = 1; ch <= 15; ch += 1) {
    const isShortChapter = ch <= 6;
    const sectionsPerChapter = isShortChapter ? 3 : 5;
    const subsectionsPerSection = 4;
    const leavesPerSubsection = 2;
    const leafTokens = isShortChapter ? 120 : 375;

    const chId = `ch-${ch}`;
    const chStartPage = pageCursor;
    const chNodes: PlanNodeInput[] = [];
    let chTokens = 0;
    let chChunks = 0;

    for (let s = 1; s <= sectionsPerChapter; s += 1) {
      const sId = `${chId}-s${s}`;
      const sStartPage = pageCursor;
      const sNodes: PlanNodeInput[] = [];
      let sTokens = 0;
      let sChunks = 0;

      for (let sub = 1; sub <= subsectionsPerSection; sub += 1) {
        const subId = `${sId}-u${sub}`;
        const subStartPage = pageCursor;
        const subNodes: PlanNodeInput[] = [];
        let subTokens = 0;
        let subChunks = 0;

        for (let lf = 1; lf <= leavesPerSubsection; lf += 1) {
          const lfId = `${subId}-l${lf}`;
          subNodes.push({
            nodeId: lfId,
            parentNodeId: subId,
            depth: 4,
            ordinal: 0,
            title: `${ch}.${s}.${sub}.${lf} Detailed Topic`,
            role: 'body',
            pageStart: pageCursor,
            pageEnd: pageCursor,
            chunkCount: 2,
            tokenEstimate: leafTokens,
          });
          subTokens += leafTokens;
          subChunks += 2;
          pageCursor += 1;
        }

        sNodes.push({
          nodeId: subId,
          parentNodeId: sId,
          depth: 3,
          ordinal: 0,
          title: `${ch}.${s}.${sub} Subsection`,
          role: 'body',
          pageStart: subStartPage,
          pageEnd: pageCursor - 1,
          chunkCount: subChunks,
          tokenEstimate: subTokens,
        });
        sNodes.push(...subNodes);
        sTokens += subTokens;
        sChunks += subChunks;
      }

      chNodes.push({
        nodeId: sId,
        parentNodeId: chId,
        depth: 2,
        ordinal: 0,
        title: `${ch}.${s} Section`,
        role: 'body',
        pageStart: sStartPage,
        pageEnd: pageCursor - 1,
        chunkCount: sChunks,
        tokenEstimate: sTokens,
      });
      chNodes.push(...sNodes);
      chTokens += sTokens;
      chChunks += sChunks;
    }

    nodes.push(makePlanNode({
      nodeId: chId,
      ordinal: ordinal++,
      title: `Chapter ${ch}: Textbook Topic ${ch}`,
      role: 'body',
      pageStart: chStartPage,
      pageEnd: pageCursor - 1,
      chunkCount: chChunks,
      tokenEstimate: chTokens,
    }));
    for (const child of chNodes) {
      nodes.push(makePlanNode({ ...child, ordinal: ordinal++ }));
    }
  }

  // Add an explicit empty node & references node
  nodes.push(makePlanNode({ nodeId: 'empty-0', ordinal: ordinal++, title: 'Blank Page', pageStart: pageCursor, pageEnd: pageCursor, chunkCount: 0, tokenEstimate: 0 }));
  nodes.push(makePlanNode({ nodeId: 'refs', ordinal: ordinal++, title: 'References', role: 'references', pageStart: pageCursor + 1, pageEnd: pageCursor + 5, chunkCount: 10, tokenEstimate: 1500 }));

  const nonEmptyBodyNodes = nodes.filter((n) => n.role === 'body' && n.chunkCount > 0);
  assert.ok(nonEmptyBodyNodes.length >= 600, `fixture must have >=600 non-empty nodes (got ${nonEmptyBodyNodes.length})`);

  const detailedPlan = buildOverviewSynthesisPlan({ nodes, granularity: 'detailed' });
  const standardPlan = buildOverviewSynthesisPlan({ nodes, granularity: 'standard' });
  const compactPlan = buildOverviewSynthesisPlan({ nodes, granularity: 'compact' });

  assert.equal(detailedPlan.units.length, nonEmptyBodyNodes.length, 'detailed retains full non-empty tree');
  assert.equal(detailedPlan.emptySkippedNodeCount, 1);
  assert.ok(
    standardPlan.units.length < detailedPlan.units.length * 0.25,
    `standard (${standardPlan.units.length}) must compress >75% vs detailed (${detailedPlan.units.length})`,
  );
  assert.ok(
    compactPlan.units.length < standardPlan.units.length,
    `compact (${compactPlan.units.length}) must compress further than standard (${standardPlan.units.length})`,
  );
  assert.equal(standardPlan.plannedChapters.length, 15);
  assert.equal(compactPlan.plannedChapters.length, 15);
});

// ===========================================================================
// D11: Deterministic estimate-vs-execution exactness
// ===========================================================================

test('D11: zero-retry stable run matches estimate.estimatedCalls, planned unit IDs, and plannedChapters 100%', async (t) => {
  const tmpDir = makeTempDir('d11');
  const ragStore = openIsolatedRagStore(tmpDir);
  t.after(() => {
    ragStore.close();
    cleanupTempDir(tmpDir);
  });

  const documentKey = 'paper_d11_exact';
  const pdfOutline = [
    {
      title: 'Chapter 1: Foundations',
      pageNumber: 1,
      items: [
        { title: '1.1 Momentum Theory', pageNumber: 1, items: [] },
        { title: '1.2 Blade Element Theory', pageNumber: 4, items: [] },
      ],
    },
    {
      title: 'Chapter 2: Wrapper Chapter',
      pageNumber: 7,
      items: [{ title: '2.1 Single Core Section', pageNumber: 7, items: [] }],
    },
    {
      title: 'Chapter 3: Aeroacoustics',
      pageNumber: 10,
      items: [
        { title: '3.1 Loading Noise', pageNumber: 10, items: [] },
        { title: '3.2 Thickness Noise', pageNumber: 12, items: [] },
      ],
    },
    { title: 'References', pageNumber: 15, items: [] },
  ];

  const chunks = [
    { chunkId: 'c0', chunkIndex: 0, pageIndex: 0, text: 'Momentum theory fundamental equations '.repeat(120), embedding: [1, 0, 0, 0] },
    { chunkId: 'c1', chunkIndex: 1, pageIndex: 3, text: 'Blade element section lift drag equations '.repeat(120), embedding: [0.9, 0.1, 0, 0] },
    { chunkId: 'c2', chunkIndex: 2, pageIndex: 6, text: 'Core section single child body '.repeat(120), embedding: [0.5, 0.5, 0, 0] },
    { chunkId: 'c3', chunkIndex: 3, pageIndex: 9, text: 'Loading noise dipole formulation '.repeat(25), embedding: [0.1, 0.9, 0, 0] },
    { chunkId: 'c4', chunkIndex: 4, pageIndex: 11, text: 'Thickness noise monopole formulation '.repeat(25), embedding: [0, 1, 0, 0] },
    { chunkId: 'c5', chunkIndex: 5, pageIndex: 14, text: '[1] Farassat F. Acoustic analogy references.', embedding: [0, 0, 1, 0] },
  ];

  ragStore.indexDocument({
    documentKey,
    title: 'Exactness Verification Monograph',
    sourceType: 'mineru-markdown',
    sourceSignature: 'sig-d11',
    embeddingModelKey: 'embed-d11',
    totalChunkCount: chunks.length,
    pageCount: 16,
    itemType: 'book',
    pdfOutline,
    chunks,
  });

  const outline = ragStore.getDocumentOutlineTree({ documentKey, limit: 500 });

  for (const granularity of ['standard', 'compact', 'detailed'] as const) {
    const modelKey = `mock-d11-${granularity}`;
    const estimate = await estimateDocumentOverview({
      ragStore,
      documentKey,
      modelKey,
      granularity,
      forceRegenerate: true,
    });
    const expectedPlan = buildOverviewSynthesisPlan({
      nodes: outline.nodes,
      granularity,
      docType: estimate.docType,
      sourceSignature: estimate.sourceSignature ?? '',
      structureFingerprint: estimate.structureFingerprint,
      zeroBasedPages: true,
    });

    const { calls, chatRequestImpl } = createDeterministicOverviewChat();
    const generated = await generateDocumentOverview({
      ragStore,
      documentKey,
      modelKey,
      granularity,
      forceRegenerate: true,
      concurrency: 3,
      launchStaggerMs: 0,
      chatRequestImpl,
    });

    assert.equal(generated.llmCallsUsed, estimate.estimatedCalls, `${granularity}: llmCallsUsed === estimatedCalls`);
    const executedUnitIds = calls.filter((c) => c.kind === 'node').map((c) => c.id).sort();
    const plannedUnitIds = expectedPlan.units.map((u: any) => u.unitId).sort();
    assert.deepEqual(executedUnitIds, plannedUnitIds, `${granularity}: executed unit IDs === planned unit IDs`);
    assert.deepEqual(generated.plannedChapters, estimate.plannedChapters, `${granularity}: plannedChapters exact match`);
    assert.deepEqual(
      generated.chapters.map((c: any) => ({ nodeId: c.nodeId, title: c.title, pageRange: c.pageRange })),
      estimate.plannedChapters.map((c: any) => ({ nodeId: c.nodeId, title: c.title, pageRange: c.pageRange })),
      `${granularity}: produced chapters match estimate.plannedChapters 100%`,
    );
  }
});

// ===========================================================================
// D12: Persistent-plan pause/resume across cold store restart (zero duplicate billing)
// ===========================================================================

test('D12: cold-restart pause/resume uses persisted summary_input_fingerprint with zero duplicate billing', async (t) => {
  const tmpDir = makeTempDir('d12');
  const ragDbPath = path.join(tmpDir, 'paperquay-rag.sqlite');
  let store1: any = null;
  let store2: any = null;
  t.after(() => {
    store1?.close();
    store2?.close();
    cleanupTempDir(tmpDir);
  });

  store1 = createRagStore({ ragDatabasePath: ragDbPath }, { deferVectorBackfill: true, deferStructureBackfill: true });
  const documentKey = 'paper_d12_resume';
  const modelKey = 'mock-d12';

  // Chapter 1 has 2 adjacent micro-leaves (merged under 'standard'), plus 3 other standalone chapters
  const pdfOutline = [
    {
      title: 'Chapter 1: Big Chapter',
      pageNumber: 1,
      items: [
        { title: '1.1 Major Section', pageNumber: 1, items: [] },
        { title: '1.2 Tiny Note A', pageNumber: 3, items: [] },
        { title: '1.3 Tiny Note B', pageNumber: 4, items: [] },
      ],
    },
    { title: 'Chapter 2: Rotor Wake', pageNumber: 5, items: [] },
    { title: 'Chapter 3: Hover Acoustics', pageNumber: 8, items: [] },
    { title: 'Chapter 4: Forward Flight', pageNumber: 11, items: [] },
  ];
  const chunks = [
    { chunkId: 'r0', chunkIndex: 0, pageIndex: 0, text: 'Major rotorcraft theoretical derivation '.repeat(460), embedding: [1, 0, 0, 0] },
    { chunkId: 'r1', chunkIndex: 1, pageIndex: 2, text: 'Short micro note A on blade tip Mach.', embedding: [0.9, 0.1, 0, 0] },
    { chunkId: 'r2', chunkIndex: 2, pageIndex: 3, text: 'Short micro note B on root cutout.', embedding: [0.8, 0.2, 0, 0] },
    { chunkId: 'r3', chunkIndex: 3, pageIndex: 5, text: 'Chapter 2 rotor wake measurements '.repeat(60), embedding: [0.5, 0.5, 0, 0] },
    { chunkId: 'r4', chunkIndex: 4, pageIndex: 8, text: 'Chapter 3 hover acoustic validation '.repeat(60), embedding: [0.2, 0.8, 0, 0] },
    { chunkId: 'r5', chunkIndex: 5, pageIndex: 11, text: 'Chapter 4 forward flight trim results '.repeat(60), embedding: [0, 1, 0, 0] },
  ];

  store1.indexDocument({
    documentKey,
    title: 'Pause Resume Textbook',
    sourceType: 'mineru-markdown',
    sourceSignature: 'sig-d12',
    embeddingModelKey: 'embed-d12',
    totalChunkCount: chunks.length,
    pageCount: 14,
    itemType: 'book',
    pdfOutline,
    chunks,
  });

  const estBefore = await estimateDocumentOverview({ ragStore: store1, documentKey, modelKey, granularity: 'standard' });
  assert.ok(estBefore.totalNodes >= 5);

  const requestId = 'req-d12-pause';
  const committedIdsRun1: string[] = [];
  const run1Chat = createDeterministicOverviewChat();
  const pausedResult = await generateDocumentOverview({
    ragStore: store1,
    documentKey,
    modelKey,
    granularity: 'standard',
    concurrency: 1,
    requestId,
    chatRequestImpl: run1Chat.chatRequestImpl,
    onProgress: (evt: any) => {
      if (evt.phase === 'leaf' && evt.currentNodeId) {
        committedIdsRun1.push(evt.currentNodeId);
        if (committedIdsRun1.length === 2) {
          pauseDocumentOverview(requestId);
        }
      }
    },
  });

  assert.equal(pausedResult.paused, true);
  assert.equal(committedIdsRun1.length, 2);

  // Simulate process exit / full in-memory discard
  store1.close();
  store1 = null;

  store2 = createRagStore({ ragDatabasePath: ragDbPath }, { deferVectorBackfill: true, deferStructureBackfill: true });
  const persistedTree = store2.getDocumentOutlineTree({ documentKey, limit: 500 });
  const fingerprintedNodes = persistedTree.nodes.filter(
    (n: any) => n.summaryStatus === 'ready' && Boolean(n.summaryInputFingerprint),
  );
  assert.equal(fingerprintedNodes.length, 2, 'committed units must persist summary_input_fingerprint in SQLite');

  const estAfterRestart = await estimateDocumentOverview({ ragStore: store2, documentKey, modelKey, granularity: 'standard' });
  assert.equal(estAfterRestart.completedNodeCount, 2);
  assert.equal(estAfterRestart.pendingNodeCount, estBefore.totalNodes - 2);

  const run2Chat = createDeterministicOverviewChat();
  const resumedResult = await generateDocumentOverview({
    ragStore: store2,
    documentKey,
    modelKey,
    granularity: 'standard',
    concurrency: 2,
    launchStaggerMs: 0,
    chatRequestImpl: run2Chat.chatRequestImpl,
  });

  assert.equal(resumedResult.paused, false);
  assert.equal(resumedResult.status, 'ready');
  assert.equal(resumedResult.skippedNodeCount, 2);
  assert.equal(resumedResult.llmCallsUsed, estAfterRestart.estimatedCalls);

  const executedInRun2 = new Set(run2Chat.calls.filter((c) => c.kind === 'node').map((c) => c.id));
  for (const prevId of committedIdsRun1) {
    assert.equal(executedInRun2.has(prevId), false, `unit ${prevId} must NOT be re-billed after cold restart`);
  }
});

// ===========================================================================
// D13: LongDocOverviewPanel JSDOM test (plannedChapters preview, granularity,
//      expanded chapter subsections & absorbed sections + page jump click)
// ===========================================================================

test('D13: LongDocOverviewPanel supports plannedChapters preview, granularity switching, subsection list, and page jumps', async () => {
  const { LongDocOverviewPanel } = await loadOverviewPanelComponent();
  const env = setupJsdom();
  const { React, act, container, root } = env;
  const en = (_zh: string, e: string) => e;

  const estimateRequests: Array<Record<string, unknown>> = [];
  const generateRequests: Array<Record<string, unknown>> = [];
  const jumpedPages: Array<{ pageNumber: number; nodeId?: string }> = [];

  const makeEstimate = (granularity: RagOverviewGranularity): RagOverviewEstimate => ({
    ok: true,
    documentKey: 'doc-d13',
    sourceType: 'mineru-markdown',
    docType: 'textbook',
    pageCount: 120,
    granularity,
    planFingerprint: `plan-fp-${granularity}`,
    structureFingerprint: 'struct-fp-d13',
    totalNodes: granularity === 'compact' ? 2 : granularity === 'standard' ? 5 : 12,
    chapterCount: 2,
    leafCount: granularity === 'compact' ? 2 : granularity === 'standard' ? 4 : 10,
    completedNodeCount: 0,
    pendingNodeCount: granularity === 'compact' ? 2 : granularity === 'standard' ? 5 : 12,
    estimatedInputTokens: granularity === 'compact' ? 4000 : granularity === 'standard' ? 9500 : 21000,
    estimatedOutputTokens: 1500,
    estimatedTotalTokens: granularity === 'compact' ? 5500 : granularity === 'standard' ? 11000 : 22500,
    estimatedCalls: granularity === 'compact' ? 3 : granularity === 'standard' ? 6 : 13,
    filteredContentCount: granularity === 'detailed' ? 0 : 1,
    excludedNoiseNodeCount: 1,
    modelKey: 'gpt-4o-mini',
    alreadyReady: false,
    plannedChapters: [
      {
        nodeId: 'ch-1',
        title: 'Chapter 1: Rotor Aerodynamics',
        pageStart: 1,
        pageEnd: 55,
        pageRange: 'pp. 1-55',
        tokenEstimate: 6200,
        subSectionCount: granularity === 'compact' ? 0 : 2,
        absorbedCount: granularity === 'compact' ? 3 : 1,
        role: 'body',
      },
      {
        nodeId: 'ch-2',
        title: 'Chapter 2: Aeroacoustic Modeling',
        pageStart: 56,
        pageEnd: 118,
        pageRange: 'pp. 56-118',
        tokenEstimate: 4800,
        subSectionCount: granularity === 'detailed' ? 3 : 0,
        absorbedCount: granularity === 'detailed' ? 0 : 2,
        role: 'body',
      },
    ],
  });

  const api = {
    estimateOverview: async (opts: Record<string, unknown>) => {
      estimateRequests.push(opts);
      const gran = (opts.granularity as RagOverviewGranularity | undefined) ?? 'standard';
      return makeEstimate(gran);
    },
    generateOverview: async (opts: Record<string, unknown>): Promise<RagDocumentOverviewPayload> => {
      generateRequests.push(opts);
      const gran = (opts.granularity as RagOverviewGranularity | undefined) ?? 'standard';
      return {
        ok: true,
        status: 'ready',
        overviewStatus: 'ready',
        documentKey: 'doc-d13',
        sourceType: 'mineru-markdown',
        docType: 'textbook',
        granularity: gran,
        planFingerprint: `plan-fp-${gran}`,
        pageCount: 120,
        totalNodes: 5,
        completedNodeCount: 5,
        overview: {
          title: 'Rotorcraft Design Guide',
          executiveSummary: 'Synthesizes rotor aerodynamics and FWH aeroacoustics.',
          coreThemes: ['Momentum theory', 'FWH acoustics'],
          readingGuide: 'Start with Chapter 1 (pp. 1-55) before Chapter 2 (pp. 56-118).',
        },
        chapters: [
          {
            nodeId: 'ch-1',
            title: 'Chapter 1: Rotor Aerodynamics',
            pageStart: 1,
            pageEnd: 55,
            pageNumber: 1,
            pageRange: 'pp. 1-55',
            summary: 'Covers blade element momentum theory and tip loss corrections.',
            subSections: [
              {
                nodeId: 'ch-1-1',
                title: '1.1 Hover Momentum Theory',
                pageStart: 1,
                pageEnd: 24,
                pageRange: 'pp. 1-24',
                summary: 'Derives actuator disk induced velocity and hover power.',
              },
              {
                nodeId: 'ch-1-2',
                title: '1.2 Tip Loss & Wake Contraction',
                pageStart: 25,
                pageEnd: 55,
                pageRange: 'pp. 25-55',
                summary: 'Models Prandtl tip-loss factor and contracted slipstream.',
                absorbed: true,
              },
            ],
          },
          {
            nodeId: 'ch-2',
            title: 'Chapter 2: Aeroacoustic Modeling',
            pageStart: 56,
            pageEnd: 118,
            pageNumber: 56,
            pageRange: 'pp. 56-118',
            summary: 'Couples aerodynamic loads with Farassat 1A acoustics.',
            absorbedTitles: [
              {
                nodeId: 'ch-2-1',
                title: '2.1 Permeable FWH Surface',
                pageStart: 56,
                pageEnd: 80,
                pageRange: 'pp. 56-80',
              },
              {
                nodeId: 'ch-2-2',
                title: '2.2 Broadband Trailing-Edge Noise',
                pageStart: 81,
                pageEnd: 118,
                pageRange: 'pp. 81-118',
              },
            ],
          },
        ],
        nodes: [],
      };
    },
    listenProgress: async () => () => {},
  };

  try {
    await act(async () => {
      root.render(
        React.createElement(LongDocOverviewPanel, {
          documentKey: 'doc-d13',
          paperId: 'doc-d13',
          paperTitle: 'Rotorcraft Design Guide',
          defaultDocType: 'textbook',
          aiConfigured: true,
          onJumpToPage: (pageNumber: number, nodeId?: string) => jumpedPages.push({ pageNumber, nodeId }),
          l: en,
          api,
        }),
      );
    });

    // Step 1: Trigger estimate
    const startBtn = container.querySelector('[data-testid="long-doc-overview-start-btn"]') as HTMLButtonElement;
    assert.ok(startBtn);
    await act(async () => startBtn.click());
    assert.equal(estimateRequests.length, 1);
    assert.equal(estimateRequests[0].granularity, 'standard');

    // Step 2: Planned chapters preview starts collapsed, toggles open cleanly
    const toggleBtn = container.querySelector('[data-testid="long-doc-planned-chapters-toggle"]') as HTMLButtonElement;
    assert.ok(toggleBtn);
    assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false');
    assert.equal(container.querySelector('[data-testid="long-doc-planned-chapters-list"]'), null);

    await act(async () => toggleBtn.click());
    assert.equal(toggleBtn.getAttribute('aria-expanded'), 'true');
    const previewList = container.querySelector('[data-testid="long-doc-planned-chapters-list"]');
    assert.ok(previewList);
    assert.match(previewList.textContent ?? '', /Chapter 1: Rotor Aerodynamics/);
    assert.match(previewList.textContent ?? '', /pp\. 1-55/);
    assert.match(previewList.textContent ?? '', /Chapter 2: Aeroacoustic Modeling/);

    // Step 3: Switch granularity standard -> compact -> detailed -> compact
    const compactBtn = container.querySelector('[data-testid="long-doc-granularity-compact"]') as HTMLButtonElement;
    const detailedBtn = container.querySelector('[data-testid="long-doc-granularity-detailed"]') as HTMLButtonElement;
    assert.ok(compactBtn && detailedBtn);

    await act(async () => compactBtn.click());
    assert.equal(estimateRequests.length, 2);
    assert.equal(estimateRequests[1].granularity, 'compact');
    assert.equal(compactBtn.getAttribute('aria-checked'), 'true');
    // Collapses preview on granularity change
    assert.equal(container.querySelector('[data-testid="long-doc-planned-chapters-list"]'), null);

    await act(async () => detailedBtn.click());
    assert.equal(estimateRequests.length, 3);
    assert.equal(estimateRequests[2].granularity, 'detailed');
    assert.equal(detailedBtn.getAttribute('aria-checked'), 'true');

    await act(async () => compactBtn.click());
    assert.equal(estimateRequests.length, 4);
    assert.equal(estimateRequests[3].granularity, 'compact');

    // Step 4: Confirm generation with selected granularity
    const confirmBtn = container.querySelector('[data-testid="long-doc-overview-confirm-btn"]') as HTMLButtonElement;
    assert.ok(confirmBtn);
    await act(async () => confirmBtn.click());
    assert.equal(generateRequests.length, 1);
    assert.equal(generateRequests[0].granularity, 'compact');

    // Step 5: Expand Chapter 1 card -> verify subsection list & click subsection page jump
    const cards = container.querySelectorAll('[data-testid="long-doc-chapter-card"]');
    assert.equal(cards.length, 2);
    const ch1Header = cards[0].querySelector('button[aria-expanded]') as HTMLButtonElement;
    assert.ok(ch1Header);
    await act(async () => ch1Header.click());

    const subSectionContainer = cards[0].querySelector('[data-testid="long-doc-chapter-subsections"]');
    assert.ok(subSectionContainer, 'expanded chapter card must render subsection list');
    assert.match(subSectionContainer.textContent ?? '', /1\.1 Hover Momentum Theory/);
    assert.match(subSectionContainer.textContent ?? '', /1\.2 Tip Loss & Wake Contraction/);

    const subJumpButtons = subSectionContainer.querySelectorAll('button');
    assert.equal(subJumpButtons.length, 2);
    await act(async () => (subJumpButtons[1] as HTMLButtonElement).click());
    assert.deepEqual(jumpedPages[0], { pageNumber: 25, nodeId: 'ch-1-2' });

    // Step 6: Expand Chapter 2 card -> verify absorbed sections list & click jump
    const ch2Header = cards[1].querySelector('button[aria-expanded]') as HTMLButtonElement;
    await act(async () => ch2Header.click());
    const absorbedContainer = cards[1].querySelector('[data-testid="long-doc-chapter-absorbed-sections"]');
    assert.ok(absorbedContainer, 'merged chapter card must render absorbed sections');
    const absJumpButtons = absorbedContainer.querySelectorAll('button');
    assert.equal(absJumpButtons.length, 2);
    await act(async () => (absJumpButtons[1] as HTMLButtonElement).click());
    assert.deepEqual(jumpedPages[1], { pageNumber: 81, nodeId: 'ch-2-2' });
  } finally {
    await env.cleanup();
  }
});

// ===========================================================================
// D14: refreshDocumentStructure — 6 sub-cases
// ===========================================================================

test('D14: refreshDocumentStructure covers (1) refresh, (2) unchanged, (3) concurrent isolation, (4) chunk-fingerprint inheritance, (5) pdf_outline protection, (6) transactional rollback', async (t) => {
  const tmpDir = makeTempDir('d14');
  const ragDbPath = path.join(tmpDir, 'paperquay-rag.sqlite');
  const ragStore = createRagStore(
    { ragDatabasePath: ragDbPath },
    { deferVectorBackfill: true, deferStructureBackfill: true },
  );
  t.after(() => {
    ragStore.close();
    cleanupTempDir(tmpDir);
  });

  const documentKey = 'paper_d14_refresh';
  const sourceType = 'mineru-markdown';
  const initialHeadings = [
    { title: 'I. Introduction', pageIndex: 0, chunkIndex: 0, level: 1 },
    { title: 'II. Methodology', pageIndex: 2, chunkIndex: 1, level: 1 },
  ];
  const chunks = [
    { chunkId: 'c0', chunkIndex: 0, pageIndex: 0, sectionPath: ['I. Introduction'], text: 'Introduction text about tiltrotor design.', embedding: [1, 0, 0, 0] },
    { chunkId: 'c1', chunkIndex: 1, pageIndex: 2, sectionPath: ['II. Methodology'], text: 'Methodology part 1 aerodynamic solver.', embedding: [0.5, 0.5, 0, 0] },
    { chunkId: 'c2', chunkIndex: 2, pageIndex: 4, sectionPath: ['II. Methodology'], text: 'Methodology part 2 acoustic solver.', embedding: [0, 1, 0, 0] },
  ];

  ragStore.indexDocument({
    documentKey,
    title: 'D14 Refresh Paper',
    sourceType,
    sourceSignature: 'sig-d14',
    embeddingModelKey: 'embed-d14',
    totalChunkCount: chunks.length,
    pageCount: 6,
    mineruHeadings: initialHeadings,
    chunks,
  });

  const tree0 = ragStore.getDocumentOutlineTree({ documentKey, sourceType, limit: 100 });
  const fp0 = tree0.structureFingerprint;
  const intro0 = tree0.nodes.find((n: any) => n.title === 'I. Introduction');
  const method0 = tree0.nodes.find((n: any) => n.title === 'II. Methodology');
  assert.ok(intro0 && method0);

  ragStore.saveNodeSummary({
    documentKey,
    sourceType,
    nodeId: intro0.nodeId,
    summaryText: 'Persisted intro summary.',
    summaryStatus: 'ready',
    summaryModelKey: 'gpt-4o-mini',
  });
  ragStore.saveNodeSummary({
    documentKey,
    sourceType,
    nodeId: method0.nodeId,
    summaryText: 'Persisted method summary.',
    summaryStatus: 'ready',
    summaryModelKey: 'gpt-4o-mini',
  });

  // Sub-case (2): Unchanged structure returns status: 'unchanged' preserving all summaries
  const unchangedRes = ragStore.refreshDocumentStructure({
    documentKey,
    sourceType,
    mineruHeadings: initialHeadings,
    pageCount: 6,
  });
  assert.equal(unchangedRes.status, 'unchanged');
  assert.equal(unchangedRes.structureFingerprint, fp0);
  assert.equal(unchangedRes.preservedSummaryCount, 2);
  assert.equal(unchangedRes.invalidatedSummaryCount, 0);

  // Sub-case (1) & (4): Successful refresh updating structure & fingerprint, inheriting unchanged node summary via chunk fingerprint
  const splitHeadings = [
    { title: 'I. Introduction', pageIndex: 0, chunkIndex: 0, level: 1 },
    { title: 'II. Methodology', pageIndex: 2, chunkIndex: 1, level: 1 },
    { title: 'A. Acoustic Formulation', pageIndex: 4, chunkIndex: 2, level: 2 },
  ];
  const refreshedRes = ragStore.refreshDocumentStructure({
    documentKey,
    sourceType,
    mineruHeadings: splitHeadings,
    pageCount: 6,
  });
  assert.equal(refreshedRes.status, 'refreshed');
  assert.notEqual(refreshedRes.structureFingerprint, fp0);
  assert.equal(refreshedRes.nodeCount, 3);
  assert.equal(refreshedRes.preservedSummaryCount, 1, 'unchanged I. Introduction inherits summary');
  assert.equal(refreshedRes.invalidatedSummaryCount, 1, 'modified II. Methodology summary invalidated');

  const tree1 = ragStore.getDocumentOutlineTree({ documentKey, sourceType, limit: 100 });
  const intro1 = tree1.nodes.find((n: any) => n.title === 'I. Introduction');
  const method1 = tree1.nodes.find((n: any) => n.title === 'II. Methodology');
  assert.equal(intro1.summaryStatus, 'ready');
  assert.equal(intro1.summaryText, 'Persisted intro summary.');
  assert.equal(method1.summaryStatus, 'none');
  assert.equal(method1.summaryText, null);

  // Sub-case (3): Concurrent generation isolation — stale structureFingerprint rejected when saving
  assert.throws(
    () => ragStore.saveNodeSummary({
      documentKey,
      sourceType,
      nodeId: intro1.nodeId,
      summaryText: 'Stale write from pre-refresh run',
      summaryStatus: 'ready',
      summaryModelKey: 'gpt-4o-mini',
      expectedStructureFingerprint: fp0,
    }),
    (err: any) => err?.code === 'OVERVIEW_STRUCTURE_CHANGED',
  );

  // Sub-case (6): Transactional rollback on error
  const rawDb = new DatabaseSync(ragDbPath);
  try {
    rawDb.exec(`
      CREATE TRIGGER d14_abort_refresh BEFORE INSERT ON rag_nodes
      WHEN NEW.title = 'Trigger Abort Section'
      BEGIN
        SELECT RAISE(ABORT, 'simulated_refresh_tx_failure');
      END;
    `);
    assert.throws(
      () => ragStore.refreshDocumentStructure({
        documentKey,
        sourceType,
        mineruHeadings: [
          { title: 'I. Introduction', pageIndex: 0, chunkIndex: 0, level: 1 },
          { title: 'Trigger Abort Section', pageIndex: 2, chunkIndex: 1, level: 1 },
        ],
        pageCount: 6,
      }),
      /simulated_refresh_tx_failure/,
    );
  } finally {
    rawDb.exec('DROP TRIGGER IF EXISTS d14_abort_refresh');
    rawDb.close();
  }

  // Verify DB state rolled back completely to tree1
  const treeAfterRollback = ragStore.getDocumentOutlineTree({ documentKey, sourceType, limit: 100 });
  assert.equal(treeAfterRollback.structureFingerprint, refreshedRes.structureFingerprint);
  assert.equal(treeAfterRollback.nodes.length, 3);
  assert.equal(
    treeAfterRollback.nodes.find((n: any) => n.title === 'I. Introduction')?.summaryText,
    'Persisted intro summary.',
  );

  // Sub-case (5): Native pdf_outline anti-downgrade
  const pdfDocKey = 'paper_d14_native_pdf';
  ragStore.indexDocument({
    documentKey: pdfDocKey,
    title: 'Native PDF Outline Doc',
    sourceType,
    sourceSignature: 'sig-d14-pdf',
    embeddingModelKey: 'embed-d14',
    totalChunkCount: 2,
    pageCount: 6,
    pdfOutline: [
      { title: 'Chapter 1: Native One', pageNumber: 1, items: [] },
      { title: 'Chapter 2: Native Two', pageNumber: 4, items: [] },
    ],
    chunks: [
      { chunkId: 'np0', chunkIndex: 0, pageIndex: 0, text: 'Native ch1 content.', embedding: [1, 0, 0, 0] },
      { chunkId: 'np1', chunkIndex: 1, pageIndex: 3, text: 'Native ch2 content.', embedding: [0, 1, 0, 0] },
    ],
  });

  const protectedRes = ragStore.refreshDocumentStructure({ documentKey: pdfDocKey, sourceType });
  assert.equal(protectedRes.status, 'preserved_native_outline');
  assert.equal(protectedRes.reason, 'pdf_outline_protected');
  assert.equal(protectedRes.structureSource, 'pdf_outline');
});

// ===========================================================================
// D15: Merged chapter with >64 short chunks — stoppedByTokenCap pagination fix
// ===========================================================================

test('D15: merged chapter with 85 short chunks paginates past 64-chunk page limit and feeds chunk #1 and #85 to LLM', async (t) => {
  const tmpDir = makeTempDir('d15');
  const ragStore = openIsolatedRagStore(tmpDir);
  t.after(() => {
    ragStore.close();
    cleanupTempDir(tmpDir);
  });

  const documentKey = 'paper_d15_pagination';
  const totalShortChunks = 85;
  const chunks = Array.from({ length: totalShortChunks }, (_, i) => {
    const marker = i === 0
      ? 'SENTINEL_CHUNK_001_START'
      : i === 64
        ? 'SENTINEL_CHUNK_065_PAGE2'
        : i === totalShortChunks - 1
          ? 'SENTINEL_CHUNK_085_TAIL'
          : `BODY_CHUNK_${String(i + 1).padStart(3, '0')}`;
    const sub = i < 42 ? '1.1 First Half' : '1.2 Second Half';
    return {
      chunkId: `p15-c${i}`,
      chunkIndex: i,
      pageIndex: Math.floor(i / 15),
      sectionPath: ['Chapter 1: Dense Short Chunks', sub],
      text: `${marker}: rotor blade note ${i + 1}.`,
      embedding: [1, 0, 0, 0],
    };
  });

  ragStore.indexDocument({
    documentKey,
    title: 'D15 Pagination Doc',
    sourceType: 'mineru-markdown',
    sourceSignature: 'sig-d15',
    embeddingModelKey: 'embed-d15',
    totalChunkCount: chunks.length,
    pageCount: 8,
    pdfOutline: [
      {
        title: 'Chapter 1: Dense Short Chunks',
        pageNumber: 1,
        items: [
          { title: '1.1 First Half', pageNumber: 1, items: [] },
          { title: '1.2 Second Half', pageNumber: 4, items: [] },
        ],
      },
      { title: 'References', pageNumber: 7, items: [] },
    ],
    chunks,
  });

  const tree = ragStore.getDocumentOutlineTree({ documentKey, limit: 100 });
  const ch1 = tree.nodes.find((n: any) => n.title === 'Chapter 1: Dense Short Chunks');
  assert.ok(ch1);

  // Direct readDocumentSection check: page 1 of 64 chunks must report hasMore=true & stoppedByTokenCap=false
  const page1 = ragStore.readDocumentSection({
    documentKey,
    sourceType: 'mineru-markdown',
    nodeId: ch1.nodeId,
    offsetChunks: 0,
    limitChunks: 64,
    maxTokens: 6000,
  });
  assert.equal(page1.chunks.length, 64);
  assert.equal(page1.hasMore, true);
  assert.equal(page1.truncated, true);
  assert.equal(page1.stoppedByTokenCap, false, 'pagination hit chunk limit, NOT token cap');
  assert.equal(page1.nextOffsetChunks, 64);

  // End-to-end overview generation in compact mode merges Chapter 1 into a single unit and reads all 85 chunks
  const { calls, chatRequestImpl } = createDeterministicOverviewChat();
  const genRes = await generateDocumentOverview({
    ragStore,
    documentKey,
    modelKey: 'mock-d15',
    granularity: 'compact',
    chatRequestImpl,
  });
  assert.equal(genRes.status, 'ready');

  const ch1Call = calls.find((c) => c.kind === 'node' && c.id === ch1.nodeId);
  assert.ok(ch1Call, 'expected merged Chapter 1 LLM call');
  assert.match(ch1Call.sectionText, /SENTINEL_CHUNK_001_START/, 'first chunk must be present in prompt');
  assert.match(ch1Call.sectionText, /SENTINEL_CHUNK_065_PAGE2/, 'chunk #65 (page 2) must be present in prompt');
  assert.match(ch1Call.sectionText, /SENTINEL_CHUNK_085_TAIL/, '85th chunk must be present in prompt');
});

// ===========================================================================
// D16: 30,000-token chapter with 100-token micro-leaf + compact depth 3/4+ drill-down
// ===========================================================================

test('D16: 30k-token chapter with a 100-token micro-leaf never collapses whole chapter, and compact drills recursively to depth 3/4+', () => {
  // Part A: 30,000-token chapter containing one 100-token micro-leaf
  const bigChapterNodes = [
    makePlanNode({ nodeId: 'big-ch', ordinal: 0, title: 'Chapter 1: Massive Analysis', pageStart: 0, pageEnd: 59, chunkCount: 90, tokenEstimate: 30000 }),
    makePlanNode({ nodeId: 'big-s1', parentNodeId: 'big-ch', depth: 2, ordinal: 1, title: '1.1 Large Theory', pageStart: 0, pageEnd: 29, chunkCount: 44, tokenEstimate: 14950 }),
    makePlanNode({ nodeId: 'big-micro', parentNodeId: 'big-ch', depth: 2, ordinal: 2, title: '1.2 Tiny Remark', pageStart: 30, pageEnd: 30, chunkCount: 1, tokenEstimate: 100 }),
    makePlanNode({ nodeId: 'big-s3', parentNodeId: 'big-ch', depth: 2, ordinal: 3, title: '1.3 Large Experiments', pageStart: 31, pageEnd: 59, chunkCount: 45, tokenEstimate: 14950 }),
  ];

  for (const granularity of ['standard', 'compact'] as const) {
    const plan = buildOverviewSynthesisPlan({ nodes: bigChapterNodes, granularity });
    const chUnit = plan.byId.get('big-ch');
    assert.ok(chUnit);
    assert.equal(
      chUnit.readMode,
      'children_synthesis',
      `${granularity}: 30k-token chapter MUST NOT collapse as a whole`,
    );
    assert.equal(chUnit.childUnitIds.length, 3, `${granularity}: children exceeding budget must remain separate`);
  }

  // Part B: compact recursively drills down to depth 3, depth 4, and depth 5 when parents exceed 4,500 budget
  const deepNodes = [
    makePlanNode({ nodeId: 'd1', ordinal: 0, depth: 1, title: 'Chapter 1: Deep Hierarchy', pageStart: 0, pageEnd: 99, chunkCount: 100, tokenEstimate: 24000 }),
    // Branch 1: depth 2 exceeds budget (18,000) -> depth 3a exceeds budget (12,000) -> depth 4a exceeds budget (7,000) -> depth 5 leaves!
    makePlanNode({ nodeId: 'd2-a', parentNodeId: 'd1', ordinal: 1, depth: 2, title: '1.1 Oversized Section', pageStart: 0, pageEnd: 79, chunkCount: 75, tokenEstimate: 18000 }),
    makePlanNode({ nodeId: 'd3-a', parentNodeId: 'd2-a', ordinal: 2, depth: 3, title: '1.1.1 Oversized Subsection', pageStart: 0, pageEnd: 59, chunkCount: 50, tokenEstimate: 12000 }),
    makePlanNode({ nodeId: 'd4-a', parentNodeId: 'd3-a', ordinal: 3, depth: 4, title: '1.1.1.1 Oversized Sub-subsection', pageStart: 0, pageEnd: 35, chunkCount: 30, tokenEstimate: 7000 }),
    makePlanNode({ nodeId: 'd5-1', parentNodeId: 'd4-a', ordinal: 4, depth: 5, title: '1.1.1.1.1 Deep Leaf A', pageStart: 0, pageEnd: 17, chunkCount: 15, tokenEstimate: 3500 }),
    makePlanNode({ nodeId: 'd5-2', parentNodeId: 'd4-a', ordinal: 5, depth: 5, title: '1.1.1.1.2 Deep Leaf B', pageStart: 18, pageEnd: 35, chunkCount: 15, tokenEstimate: 3500 }),
    makePlanNode({ nodeId: 'd4-b', parentNodeId: 'd3-a', ordinal: 6, depth: 4, title: '1.1.1.2 Depth-4 Leaf', pageStart: 36, pageEnd: 59, chunkCount: 20, tokenEstimate: 5000 }),
    // Sibling depth-3 within budget (<= 4500) -> compact SHOULD collapse this depth-3 subtree
    makePlanNode({ nodeId: 'd3-b', parentNodeId: 'd2-a', ordinal: 7, depth: 3, title: '1.1.2 Compactable Depth-3', pageStart: 60, pageEnd: 79, chunkCount: 25, tokenEstimate: 3200 }),
    makePlanNode({ nodeId: 'd4-c1', parentNodeId: 'd3-b', ordinal: 8, depth: 4, title: '1.1.2.1 Small Child 1', pageStart: 60, pageEnd: 69, chunkCount: 12, tokenEstimate: 1600 }),
    makePlanNode({ nodeId: 'd4-c2', parentNodeId: 'd3-b', ordinal: 9, depth: 4, title: '1.1.2.2 Small Child 2', pageStart: 70, pageEnd: 79, chunkCount: 13, tokenEstimate: 1600 }),
    // Branch 2: depth 2 within budget (<= 4500)
    makePlanNode({ nodeId: 'd2-b', parentNodeId: 'd1', ordinal: 10, depth: 2, title: '1.2 Concise Section', pageStart: 80, pageEnd: 99, chunkCount: 25, tokenEstimate: 4000 }),
  ];

  const compactPlan = buildOverviewSynthesisPlan({ nodes: deepNodes, granularity: 'compact' });
  assert.equal(compactPlan.byId.get('d1')?.readMode, 'children_synthesis');
  assert.equal(compactPlan.byId.get('d2-a')?.readMode, 'children_synthesis');
  assert.equal(compactPlan.byId.get('d3-a')?.readMode, 'children_synthesis', 'compact must drill into depth 3');
  assert.equal(compactPlan.byId.get('d4-a')?.readMode, 'children_synthesis', 'compact must drill into depth 4');
  assert.equal(compactPlan.byId.get('d5-1')?.depth, 5, 'compact must reach depth 5 leaf');
  assert.equal(compactPlan.byId.get('d5-2')?.depth, 5, 'compact must reach depth 5 leaf');
  // Meanwhile, within-budget depth-3 node d3-b collapses its depth-4 children
  const collapsedD3 = compactPlan.byId.get('d3-b');
  assert.ok(collapsedD3);
  assert.equal(collapsedD3.inputKind, 'merged');
  assert.deepEqual(collapsedD3.absorbedNodeIds, ['d4-c1', 'd4-c2']);
});

// ===========================================================================
// D17: readDocumentSection selected_nodes / direct_only — zero excluded leakage
// ===========================================================================

test('D17: readDocumentSection selected_nodes and direct_only never leak excluded descendants (references/index) and never omit/duplicate chunks', async (t) => {
  const tmpDir = makeTempDir('d17');
  const ragDbPath = path.join(tmpDir, 'paperquay-rag.sqlite');
  const ragStore = createRagStore(
    { ragDatabasePath: ragDbPath },
    { deferVectorBackfill: true, deferStructureBackfill: true },
  );
  t.after(() => {
    ragStore.close();
    cleanupTempDir(tmpDir);
  });

  const documentKey = 'paper_d17_read_modes';
  const sourceType = 'mineru-markdown';
  const mineruHeadings = [
    { title: 'Chapter 1: Rotor Design', pageIndex: 0, chunkIndex: 0, level: 1 },
    { title: '1.1 Blade Geometry', pageIndex: 1, chunkIndex: 2, level: 2 },
    { title: '1.2 Structural Layup', pageIndex: 2, chunkIndex: 4, level: 2 },
    { title: 'References', pageIndex: 3, chunkIndex: 6, level: 2 },
    { title: 'Subject Index', pageIndex: 4, chunkIndex: 8, level: 2 },
    { title: 'Chapter 2: Flight Tests', pageIndex: 5, chunkIndex: 9, level: 1 },
  ];

  const chunks = [
    { chunkId: 'c0', chunkIndex: 0, pageIndex: 0, text: 'CH1_DIRECT_0: Chapter 1 direct intro paragraph 1.', embedding: [1, 0, 0, 0] },
    { chunkId: 'c1', chunkIndex: 1, pageIndex: 0, text: 'CH1_DIRECT_1: Chapter 1 direct intro paragraph 2.', embedding: [1, 0, 0, 0] },
    { chunkId: 'c2', chunkIndex: 2, pageIndex: 1, text: 'SEC11_0: Blade twist and chord taper.', embedding: [0.9, 0.1, 0, 0] },
    { chunkId: 'c3', chunkIndex: 3, pageIndex: 1, text: 'SEC11_1: Airfoil selection NACA 0012.', embedding: [0.9, 0.1, 0, 0] },
    { chunkId: 'c4', chunkIndex: 4, pageIndex: 2, text: 'SEC12_0: Carbon spar layup schedule.', embedding: [0.5, 0.5, 0, 0] },
    { chunkId: 'c5', chunkIndex: 5, pageIndex: 2, text: 'SEC12_1: Fatigue life safety margin.', embedding: [0.5, 0.5, 0, 0] },
    { chunkId: 'c6', chunkIndex: 6, pageIndex: 3, text: 'SECRET_REF_LEAK_1: [1] Excluded bibliography entry.', embedding: [0, 1, 0, 0] },
    { chunkId: 'c7', chunkIndex: 7, pageIndex: 3, text: 'SECRET_REF_LEAK_2: [2] Excluded reference entry.', embedding: [0, 1, 0, 0] },
    { chunkId: 'c8', chunkIndex: 8, pageIndex: 4, text: 'SECRET_INDEX_LEAK: Aerodynamics, 1, 2, 3.', embedding: [0, 0, 1, 0] },
    { chunkId: 'c9', chunkIndex: 9, pageIndex: 5, text: 'CH2_0: Flight test telemetry results.', embedding: [0, 0, 0, 1] },
  ];

  ragStore.indexDocument({
    documentKey,
    title: 'D17 Isolation Test',
    sourceType,
    sourceSignature: 'sig-d17',
    embeddingModelKey: 'embed-d17',
    totalChunkCount: chunks.length,
    pageCount: 6,
    mineruHeadings,
    chunks,
  });

  const tree = ragStore.getDocumentOutlineTree({ documentKey, sourceType, limit: 100 });
  const ch1 = tree.nodes.find((n: any) => n.title === 'Chapter 1: Rotor Design');
  const sec11 = tree.nodes.find((n: any) => n.title === '1.1 Blade Geometry');
  const sec12 = tree.nodes.find((n: any) => n.title === '1.2 Structural Layup');
  const refs = tree.nodes.find((n: any) => n.title === 'References');
  const idx = tree.nodes.find((n: any) => n.title === 'Subject Index');
  assert.ok(ch1 && sec11 && sec12 && refs && idx);
  assert.equal(refs.role, 'references');
  assert.equal(idx.role, 'index');
  assert.equal(refs.parentNodeId, ch1.nodeId);
  assert.equal(idx.parentNodeId, ch1.nodeId);

  // 1. direct_only reads ONLY ch1's own chunks (c0, c1)
  const directRes = ragStore.readDocumentSection({
    documentKey,
    sourceType,
    nodeId: ch1.nodeId,
    readMode: 'direct_only',
  });
  assert.deepEqual(directRes.chunks.map((c: any) => c.chunkId), ['c0', 'c1']);

  // 2. selected_nodes reads exact requested nodes (ch1 + 1.1 + 1.2) -> c0..c5, zero dupes, zero refs/index/ch2
  const selectedRes = ragStore.readDocumentSection({
    documentKey,
    sourceType,
    nodeId: ch1.nodeId,
    readMode: 'selected_nodes',
    nodeIds: [ch1.nodeId, sec11.nodeId, sec12.nodeId],
  });
  assert.deepEqual(selectedRes.chunks.map((c: any) => c.chunkId), ['c0', 'c1', 'c2', 'c3', 'c4', 'c5']);
  assert.equal(selectedRes.chunks.some((c: any) => /SECRET_REF_LEAK|SECRET_INDEX_LEAK/.test(c.text)), false);

  // 3. End-to-end overview generation with excluded descendants NEVER leaks SECRET_REF_LEAK / SECRET_INDEX_LEAK
  const { calls, chatRequestImpl } = createDeterministicOverviewChat();
  const genRes = await generateDocumentOverview({
    ragStore,
    documentKey,
    sourceType,
    modelKey: 'mock-d17',
    granularity: 'compact',
    chatRequestImpl,
  });
  assert.equal(genRes.status, 'ready');
  for (const call of calls) {
    assert.equal(/SECRET_REF_LEAK|SECRET_INDEX_LEAK/.test(call.sectionText), false, 'excluded descendants must NEVER enter LLM prompt');
  }

  // 4. Legacy fallback when rag_chunks.node_id is NULL (range-subtraction path in retrieval.cjs)
  const rawDb = new DatabaseSync(ragDbPath);
  try {
    rawDb.prepare('UPDATE rag_chunks SET node_id = NULL WHERE document_key = ? AND source_type = ?')
      .run(documentKey, sourceType);
  } finally {
    rawDb.close();
  }

  const legacyDirect = ragStore.readDocumentSection({
    documentKey,
    sourceType,
    nodeId: ch1.nodeId,
    readMode: 'direct_only',
  });
  assert.deepEqual(legacyDirect.chunks.map((c: any) => c.chunkId), ['c0', 'c1']);

  const legacySelected = ragStore.readDocumentSection({
    documentKey,
    sourceType,
    nodeId: ch1.nodeId,
    readMode: 'selected_nodes',
    nodeIds: [ch1.nodeId, sec11.nodeId],
  });
  assert.deepEqual(legacySelected.chunks.map((c: any) => c.chunkId), ['c0', 'c1', 'c2', 'c3']);
  assert.equal(legacySelected.chunks.some((c: any) => /SECRET_REF_LEAK|SECRET_INDEX_LEAK/.test(c.text)), false);
});

// ===========================================================================
// D18: Cross-granularity switch & restart reuse + preserving absorbed child summaries
// ===========================================================================

test('D18: cross-granularity switch reuses unchanged leaf via unitFingerprint, regenerates changed units, keeps absorbed child summaries, and enforces planFingerprint', async (t) => {
  const tmpDir = makeTempDir('d18');
  const ragDbPath = path.join(tmpDir, 'paperquay-rag.sqlite');
  let store: any = null;
  t.after(() => {
    store?.close();
    cleanupTempDir(tmpDir);
  });

  const documentKey = 'paper_d18_granularity';
  const modelKey = 'mock-d18';
  store = createRagStore({ ragDatabasePath: ragDbPath }, { deferVectorBackfill: true, deferStructureBackfill: true });

  store.indexDocument({
    documentKey,
    title: 'Cross-Granularity Reuse Doc',
    sourceType: 'mineru-markdown',
    sourceSignature: 'sig-d18',
    embeddingModelKey: 'embed-d18',
    totalChunkCount: 3,
    pageCount: 9,
    pdfOutline: [
      { title: 'Chapter 1: Standalone Leaf', pageNumber: 1, items: [] },
      {
        title: 'Chapter 2: Collapsible Parent',
        pageNumber: 4,
        items: [
          { title: '2.1 Subtopic Alpha', pageNumber: 4, items: [] },
          { title: '2.2 Subtopic Beta', pageNumber: 7, items: [] },
        ],
      },
    ],
    chunks: [
      { chunkId: 'g0', chunkIndex: 0, pageIndex: 0, text: 'Chapter 1 standalone leaf body '.repeat(120), embedding: [1, 0, 0, 0] },
      { chunkId: 'g1', chunkIndex: 1, pageIndex: 3, text: 'Subtopic Alpha body text '.repeat(45), embedding: [0, 1, 0, 0] },
      { chunkId: 'g2', chunkIndex: 2, pageIndex: 6, text: 'Subtopic Beta body text '.repeat(45), embedding: [0, 0, 1, 0] },
    ],
  });

  const tree0 = store.getDocumentOutlineTree({ documentKey, limit: 100 });
  const ch1Id = tree0.nodes.find((n: any) => n.title === 'Chapter 1: Standalone Leaf').nodeId;
  const ch2Id = tree0.nodes.find((n: any) => n.title === 'Chapter 2: Collapsible Parent').nodeId;
  const ch21Id = tree0.nodes.find((n: any) => n.title === '2.1 Subtopic Alpha').nodeId;
  const ch22Id = tree0.nodes.find((n: any) => n.title === '2.2 Subtopic Beta').nodeId;

  // Step 1: Run in 'detailed' (ch1, ch2-1, ch2-2, ch2 synthesis + final = 5 calls)
  const detailedChat = createDeterministicOverviewChat();
  const detailedRes = await generateDocumentOverview({
    ragStore: store,
    documentKey,
    modelKey,
    granularity: 'detailed',
    launchStaggerMs: 0,
    chatRequestImpl: detailedChat.chatRequestImpl,
  });
  assert.equal(detailedRes.llmCallsUsed, 5);

  const treeAfterDetailed = store.getDocumentOutlineTree({ documentKey, limit: 100 });
  const ch21SummaryBefore = treeAfterDetailed.nodes.find((n: any) => n.nodeId === ch21Id)?.summaryText;
  const ch22SummaryBefore = treeAfterDetailed.nodes.find((n: any) => n.nodeId === ch22Id)?.summaryText;
  assert.ok(ch21SummaryBefore && ch22SummaryBefore);

  // Close & reopen to prove cold restart
  store.close();
  store = createRagStore({ ragDatabasePath: ragDbPath }, { deferVectorBackfill: true, deferStructureBackfill: true });

  // Step 2: Estimate & generate in 'compact'
  // ch1 is an unchanged leaf -> REUSED; ch2 changes from synthesis to merged -> REGENERATED; overview planFingerprint differs -> alreadyReady=false!
  const compactEst = await estimateDocumentOverview({ ragStore: store, documentKey, modelKey, granularity: 'compact' });
  assert.equal(compactEst.alreadyReady, false, 'overview_json must require matching planFingerprint');
  assert.equal(compactEst.completedNodeCount, 1, 'unchanged leaf ch1 must be reused');
  assert.equal(compactEst.pendingNodeCount, 1, 'merged ch2 must regenerate');
  assert.equal(compactEst.estimatedCalls, 2, '1 merged ch2 + 1 doc overview');

  const compactChat = createDeterministicOverviewChat();
  const compactRes = await generateDocumentOverview({
    ragStore: store,
    documentKey,
    modelKey,
    granularity: 'compact',
    launchStaggerMs: 0,
    chatRequestImpl: compactChat.chatRequestImpl,
  });
  assert.equal(compactRes.llmCallsUsed, 2);
  assert.equal(compactRes.skippedNodeCount, 1);
  assert.deepEqual(
    compactChat.calls.filter((c) => c.kind === 'node').map((c) => c.id),
    [ch2Id],
    'only merged ch2 should be invoked; unchanged ch1 must be skipped',
  );

  // Absorbed child summaries (2.1 and 2.2) MUST remain intact in SQLite!
  const treeAfterCompact = store.getDocumentOutlineTree({ documentKey, limit: 100 });
  assert.equal(treeAfterCompact.nodes.find((n: any) => n.nodeId === ch21Id)?.summaryText, ch21SummaryBefore);
  assert.equal(treeAfterCompact.nodes.find((n: any) => n.nodeId === ch22Id)?.summaryText, ch22SummaryBefore);
  assert.equal(treeAfterCompact.nodes.find((n: any) => n.nodeId === ch1Id)?.summaryStatus, 'ready');

  // Step 3: Restart again and switch BACK to 'detailed' -> independent rag_node_summary_cache preserves
  // ALL 4 detailed entries (ch1, 2.1, 2.2, and ch2 synthesis) without clobbering across granularity switches!
  // Only the document overview needs regeneration because the active overview_json carries compact's planFingerprint.
  store.close();
  store = createRagStore({ ragDatabasePath: ragDbPath }, { deferVectorBackfill: true, deferStructureBackfill: true });

  const detailedEst2 = await estimateDocumentOverview({ ragStore: store, documentKey, modelKey, granularity: 'detailed' });
  assert.equal(detailedEst2.alreadyReady, false, 'persisted compact planFingerprint must not satisfy detailed');
  assert.equal(detailedEst2.completedNodeCount, 4, 'ch1 + 2.1 + 2.2 + ch2 synthesis are all preserved in rag_node_summary_cache');
  assert.equal(detailedEst2.pendingNodeCount, 0, 'zero node summaries need regeneration when returning to detailed');
  assert.equal(detailedEst2.estimatedCalls, 1, 'only final document overview call needed');
});

// ===========================================================================
// D19: Refresh summary inheritance & ancestor invalidation + stale overview_json
// ===========================================================================

test('D19: refreshDocumentStructure inherits unchanged node summaries, invalidates modified node & ancestor, and marks old overview_json stale', async (t) => {
  const tmpDir = makeTempDir('d19');
  const ragStore = openIsolatedRagStore(tmpDir);
  const libStore = createLibraryStore({
    dataDir: tmpDir,
    libraryDatabasePath: path.join(tmpDir, 'paperquay-library.sqlite'),
  });
  t.after(() => {
    ragStore.close();
    libStore.close();
    cleanupTempDir(tmpDir);
  });

  const paperId = 'paper_d19_stale';
  const sourceType = 'mineru-markdown';
  const modelKey = 'mock-d19';

  libStore.savePaper({
    id: paperId,
    title: 'D19 Refresh Inheritance Paper',
    year: '2026',
    itemType: 'book',
    ragEnabled: true,
    authors: [{ id: 'a1', name: 'Test Author', sortOrder: 0 }],
    tags: [],
    keywords: [],
    categoryIds: [],
    attachments: [],
    importedAt: Date.now(),
    updatedAt: Date.now(),
  });

  const initialHeadings = [
    { title: 'Chapter 1: Stable Core', pageIndex: 0, chunkIndex: 0, level: 1 },
    { title: '1.1 Stable Part A', pageIndex: 0, chunkIndex: 0, level: 2 },
    { title: '1.2 Stable Part B', pageIndex: 1, chunkIndex: 1, level: 2 },
    { title: 'Chapter 2: Evolving Analysis', pageIndex: 2, chunkIndex: 2, level: 1 },
    { title: '2.1 Unchanged Model', pageIndex: 2, chunkIndex: 2, level: 2 },
    { title: '2.2 Combined Experiments', pageIndex: 3, chunkIndex: 3, level: 2 },
  ];

  const chunks = [
    { chunkId: 's0', chunkIndex: 0, pageIndex: 0, text: 'Stable Part A equations and discussion.', embedding: [1, 0, 0, 0] },
    { chunkId: 's1', chunkIndex: 1, pageIndex: 1, text: 'Stable Part B derivations and discussion.', embedding: [0.8, 0.2, 0, 0] },
    { chunkId: 's2', chunkIndex: 2, pageIndex: 2, text: 'Model 2.1 steady-state equations.', embedding: [0.5, 0.5, 0, 0] },
    { chunkId: 's3', chunkIndex: 3, pageIndex: 3, text: 'Experiment run A wind tunnel measurements.', embedding: [0.2, 0.8, 0, 0] },
    { chunkId: 's4', chunkIndex: 4, pageIndex: 4, text: 'Experiment run B acoustic measurements.', embedding: [0, 1, 0, 0] },
  ];

  ragStore.indexDocument({
    documentKey: paperId,
    title: 'D19 Refresh Inheritance Paper',
    sourceType,
    sourceSignature: 'sig-d19',
    embeddingModelKey: 'embed-d19',
    totalChunkCount: chunks.length,
    pageCount: 6,
    itemType: 'book',
    mineruHeadings: initialHeadings,
    chunks,
  });

  // Generate full 'detailed' overview so every node & document overview is 'ready'
  const { chatRequestImpl } = createDeterministicOverviewChat();
  const genRes = await generateDocumentOverview({
    ragStore,
    documentKey: paperId,
    sourceType,
    modelKey,
    granularity: 'detailed',
    launchStaggerMs: 0,
    chatRequestImpl,
  });
  assert.equal(genRes.status, 'ready');

  const beforeTree = ragStore.getDocumentOutlineTree({ documentKey: paperId, sourceType, limit: 100 });
  const beforeSummaries = new Map(beforeTree.nodes.map((n: any) => [n.title, n.summaryText]));

  // Refresh structure: split 2.2 into 2.2 + 2.3 (leaves Chapter 1, 1.1, 1.2, and 2.1 chunk sets identical!)
  const updatedHeadings = [
    { title: 'Chapter 1: Stable Core', pageIndex: 0, chunkIndex: 0, level: 1 },
    { title: '1.1 Stable Part A', pageIndex: 0, chunkIndex: 0, level: 2 },
    { title: '1.2 Stable Part B', pageIndex: 1, chunkIndex: 1, level: 2 },
    { title: 'Chapter 2: Evolving Analysis', pageIndex: 2, chunkIndex: 2, level: 1 },
    { title: '2.1 Unchanged Model', pageIndex: 2, chunkIndex: 2, level: 2 },
    { title: '2.2 Wind Tunnel Tests', pageIndex: 3, chunkIndex: 3, level: 2 },
    { title: '2.3 Acoustic Tests', pageIndex: 4, chunkIndex: 4, level: 2 },
  ];

  const refreshRes = ragStore.refreshDocumentStructure({
    documentKey: paperId,
    sourceType,
    mineruHeadings: updatedHeadings,
    pageCount: 6,
  });
  assert.equal(refreshRes.status, 'refreshed');
  assert.equal(refreshRes.preservedSummaryCount, 4, 'Ch1, 1.1, 1.2, and 2.1 must inherit summaries');
  assert.equal(refreshRes.invalidatedSummaryCount, 2, 'modified 2.2 and its ancestor Ch2 must be invalidated');

  const afterTree = ragStore.getDocumentOutlineTree({ documentKey: paperId, sourceType, limit: 100 });
  const afterByTitle = new Map<string, any>(afterTree.nodes.map((n: any) => [n.title, n]));

  // Unchanged nodes inherited exact summary_text
  for (const unchangedTitle of ['Chapter 1: Stable Core', '1.1 Stable Part A', '1.2 Stable Part B', '2.1 Unchanged Model']) {
    const node = afterByTitle.get(unchangedTitle);
    assert.ok(node);
    assert.equal(node.summaryStatus, 'ready', `${unchangedTitle} must remain ready`);
    assert.equal(node.summaryText, beforeSummaries.get(unchangedTitle), `${unchangedTitle} must inherit exact summary_text`);
  }

  // Modified descendants AND ancestor Chapter 2 invalidated
  for (const invalidatedTitle of ['Chapter 2: Evolving Analysis', '2.2 Wind Tunnel Tests', '2.3 Acoustic Tests']) {
    const node = afterByTitle.get(invalidatedTitle);
    assert.ok(node);
    assert.equal(node.summaryStatus, 'none', `${invalidatedTitle} must be invalidated`);
    assert.equal(node.summaryText, null);
  }

  // Old overview_json remains persisted & viewable with overview_status = 'stale'
  const meta = ragStore.getDocumentStructureMeta({ documentKey: paperId, sourceType });
  assert.equal(meta.overviewStatus, 'stale');
  assert.ok(meta.overviewJson && JSON.parse(meta.overviewJson).executiveSummary, 'old overview_json must remain viewable');

  // MCP reader shows stale status + live refreshed chapters + viewable historical overview via staleOverview
  const service = new PaperQuayKnowledgeService({ dataDir: tmpDir, isAppRunning: () => false });
  const mcpView = paperBriefs.getDocumentOverview(service, { paperId });
  assert.equal(mcpView.overviewStatus, 'stale');
  assert.equal(mcpView.overview, null, 'stale overview must not be exposed as active overview');
  assert.ok(mcpView.staleOverview?.executiveSummary, 'old overview remains viewable via staleOverview');

  // Desktop estimate & getDocumentOverview NEVER falsely treat stale overview as 'ready'
  const postEstimate = await estimateDocumentOverview({ ragStore, documentKey: paperId, sourceType, modelKey, granularity: 'detailed' });
  assert.equal(postEstimate.alreadyReady, false);
  const desktopView = await getDocumentOverview({ ragStore, documentKey: paperId, sourceType });
  assert.notEqual(desktopView.overviewStatus, 'ready');
  assert.equal(desktopView.overview, null);
  assert.ok(desktopView.staleOverview?.executiveSummary, 'desktop also preserves viewable staleOverview');
  assert.deepEqual(
    mcpView.chapters.map((c: any) => ({ nodeId: c.nodeId, title: c.title })),
    desktopView.chapters.map((c: any) => ({ nodeId: c.nodeId, title: c.title })),
    'MCP and desktop must expose the exact same live refreshed chapters when overview is stale',
  );
});

// ===========================================================================
// D20: Concurrent refresh + generation race rejects stale structureFingerprint writes
// ===========================================================================

test('D20: in-flight generation carrying old structureFingerprint is rejected when saving after refreshDocumentStructure commits', async (t) => {
  const tmpDir = makeTempDir('d20');
  const ragStore = openIsolatedRagStore(tmpDir);
  t.after(() => {
    ragStore.close();
    cleanupTempDir(tmpDir);
  });

  const documentKey = 'paper_d20_race';
  const sourceType = 'mineru-markdown';
  const initialHeadings = [
    { title: 'I. Introduction', pageIndex: 0, chunkIndex: 0, level: 1 },
    { title: 'II. Results', pageIndex: 2, chunkIndex: 1, level: 1 },
  ];
  const chunks = [
    { chunkId: 'race-c0', chunkIndex: 0, pageIndex: 0, text: 'Intro text before refresh.', embedding: [1, 0, 0, 0] },
    { chunkId: 'race-c1', chunkIndex: 1, pageIndex: 2, text: 'Results part 1.', embedding: [0.5, 0.5, 0, 0] },
    { chunkId: 'race-c2', chunkIndex: 2, pageIndex: 3, text: 'Results part 2.', embedding: [0, 1, 0, 0] },
  ];

  ragStore.indexDocument({
    documentKey,
    title: 'D20 Concurrency Race Doc',
    sourceType,
    sourceSignature: 'sig-d20',
    embeddingModelKey: 'embed-d20',
    totalChunkCount: chunks.length,
    pageCount: 5,
    mineruHeadings: initialHeadings,
    chunks,
  });

  const oldTree = ragStore.getDocumentOutlineTree({ documentKey, sourceType, limit: 100 });
  const oldFp = oldTree.structureFingerprint;
  let refreshCommitted = false;
  let newFp = '';

  const { chatRequestImpl } = createDeterministicOverviewChat({
    onCall: () => {
      if (!refreshCommitted) {
        refreshCommitted = true;
        const refreshRes = ragStore.refreshDocumentStructure({
          documentKey,
          sourceType,
          mineruHeadings: [
            { title: 'I. Introduction', pageIndex: 0, chunkIndex: 0, level: 1 },
            { title: 'II. Results', pageIndex: 2, chunkIndex: 1, level: 1 },
            { title: 'A. Acoustic Validation', pageIndex: 3, chunkIndex: 2, level: 2 },
          ],
          pageCount: 5,
        });
        assert.equal(refreshRes.status, 'refreshed');
        newFp = refreshRes.structureFingerprint;
        assert.notEqual(newFp, oldFp);
      }
    },
  });

  await assert.rejects(
    () => generateDocumentOverview({
      ragStore,
      documentKey,
      sourceType,
      modelKey: 'mock-d20',
      granularity: 'detailed',
      concurrency: 1,
      chatRequestImpl,
    }),
    (err: any) => err?.code === 'OVERVIEW_STRUCTURE_CHANGED',
    'in-flight generation with stale structureFingerprint must reject with OVERVIEW_STRUCTURE_CHANGED',
  );

  // Refreshed tree must be untouched (no stale summary written, no 'error' status clobbering 'stale')
  const postTree = ragStore.getDocumentOutlineTree({ documentKey, sourceType, limit: 100 });
  assert.equal(postTree.structureFingerprint, newFp);
  assert.equal(postTree.nodes.length, 3);
  assert.equal(postTree.nodes.every((n: any) => n.summaryStatus === 'none'), true);
  assert.notEqual(postTree.document?.overviewStatus, 'error');

  // Direct write primitives must also reject stale expectedStructureFingerprint
  const firstNodeId = postTree.nodes[0].nodeId;
  assert.throws(
    () => ragStore.saveNodeSummariesBatch({
      documentKey,
      sourceType,
      expectedStructureFingerprint: oldFp,
      items: [{ nodeId: firstNodeId, summaryText: 'stale batch', summaryStatus: 'ready', summaryModelKey: 'mock-d20' }],
    }),
    (err: any) => err?.code === 'OVERVIEW_STRUCTURE_CHANGED',
  );
  assert.throws(
    () => ragStore.saveDocumentOverview({
      documentKey,
      sourceType,
      expectedStructureFingerprint: oldFp,
      overviewStatus: 'ready',
      overviewJson: { version: 2, executiveSummary: 'stale overview' },
      overviewModelKey: 'mock-d20',
    }),
    (err: any) => err?.code === 'OVERVIEW_STRUCTURE_CHANGED',
  );
});

// ===========================================================================
// D21: Explicit refreshDocumentStructure without pdfOutline refuses downgrade
// ===========================================================================

test('D21: refreshDocumentStructure without pdfOutline refuses to downgrade existing pdf_outline tree', (t) => {
  const tmpDir = makeTempDir('d21');
  const ragStore = openIsolatedRagStore(tmpDir);
  t.after(() => {
    ragStore.close();
    cleanupTempDir(tmpDir);
  });

  const documentKey = 'paper_d21_native_guard';
  const sourceType = 'mineru-markdown';

  ragStore.indexDocument({
    documentKey,
    title: 'Native PDF Outline Protection',
    sourceType,
    sourceSignature: 'sig-d21',
    embeddingModelKey: 'embed-d21',
    totalChunkCount: 3,
    pageCount: 12,
    itemType: 'book',
    pdfOutline: [
      { title: 'Chapter 1: Native Bookmark One', pageNumber: 1, items: [] },
      { title: 'Chapter 2: Native Bookmark Two', pageNumber: 5, items: [] },
      { title: 'Chapter 3: Native Bookmark Three', pageNumber: 9, items: [] },
    ],
    chunks: [
      { chunkId: 'n0', chunkIndex: 0, pageIndex: 0, text: 'Content for bookmark 1.', embedding: [1, 0, 0, 0] },
      { chunkId: 'n1', chunkIndex: 1, pageIndex: 4, text: 'Content for bookmark 2.', embedding: [0, 1, 0, 0] },
      { chunkId: 'n2', chunkIndex: 2, pageIndex: 8, text: 'Content for bookmark 3.', embedding: [0, 0, 1, 0] },
    ],
  });

  const before = ragStore.getDocumentOutlineTree({ documentKey, sourceType, limit: 100 });
  assert.equal(before.structureSource, 'pdf_outline');

  // Calling refresh without pdfOutline (or with empty array) MUST refuse downgrade
  for (const req of [
    { documentKey, sourceType },
    { documentKey, sourceType, pdfOutline: [] },
    { documentKey, sourceType, mineruHeadings: [{ title: '1. Heuristic Fallback', pageIndex: 0, chunkIndex: 0 }] },
  ]) {
    const res = ragStore.refreshDocumentStructure(req);
    assert.equal(res.status, 'preserved_native_outline');
    assert.equal(res.reason, 'pdf_outline_protected');
    assert.equal(res.structureSource, 'pdf_outline');
    assert.equal(res.structureFingerprint, before.structureFingerprint);
  }

  const after = ragStore.getDocumentOutlineTree({ documentKey, sourceType, limit: 100 });
  assert.equal(after.structureSource, 'pdf_outline');
  assert.equal(after.structureFingerprint, before.structureFingerprint);
  assert.deepEqual(
    after.nodes.map((n: any) => n.title),
    ['Chapter 1: Native Bookmark One', 'Chapter 2: Native Bookmark Two', 'Chapter 3: Native Bookmark Three'],
  );

  // Explicit non-empty pdfOutline DOES allow refreshing the native outline
  const upgraded = ragStore.refreshDocumentStructure({
    documentKey,
    sourceType,
    pageCount: 12,
    pdfOutline: [
      { title: 'Chapter 1: Native Bookmark One (Updated)', pageNumber: 1, items: [] },
      { title: 'Chapter 2: Native Bookmark Two', pageNumber: 5, items: [] },
      { title: 'Chapter 3: Native Bookmark Three', pageNumber: 9, items: [] },
    ],
  });
  assert.equal(upgraded.status, 'refreshed');
  assert.equal(upgraded.structureSource, 'pdf_outline');
});

// ===========================================================================
// D22: Negative guards regression
// ===========================================================================

test('D22: negative guards protect ambiguous single letters (I./V./X./C.), appendix A.1, substantive titles, Chapter 2 (Part 1), and short doc titles', () => {
  // 1. Ambiguous single letters (I., V., X., C.) do NOT trigger false Roman root inversions
  const letterRunHeadings = [
    { title: '1. System Architecture', pageIndex: 0, chunkIndex: 0, level: 1 },
    { title: '1.1 Component List', pageIndex: 0, chunkIndex: 1, level: 1 },
    { title: 'A. Airframe', pageIndex: 1, chunkIndex: 2, level: 1 },
    { title: 'B. Battery Pack', pageIndex: 1, chunkIndex: 3, level: 1 },
    { title: 'C. Control Law', pageIndex: 2, chunkIndex: 4, level: 1 },
    { title: 'D. Drive Train', pageIndex: 2, chunkIndex: 5, level: 1 },
    { title: 'E. Energy Bus', pageIndex: 3, chunkIndex: 6, level: 1 },
    { title: 'F. Flight Computer', pageIndex: 3, chunkIndex: 7, level: 1 },
    { title: 'G. Gearbox', pageIndex: 4, chunkIndex: 8, level: 1 },
    { title: 'H. Hub Mechanism', pageIndex: 4, chunkIndex: 9, level: 1 },
    { title: 'I. Inertial Sensor', pageIndex: 5, chunkIndex: 10, level: 1 },
    { title: '2. Standalone Checks', pageIndex: 6, chunkIndex: 11, level: 1 },
    { title: '2.1 Verification Topics', pageIndex: 6, chunkIndex: 12, level: 1 },
    { title: 'V. Velocity Margin', pageIndex: 7, chunkIndex: 13, level: 1 },
    { title: 'X. Cross-Axis Coupling', pageIndex: 8, chunkIndex: 14, level: 1 },
  ];
  const letterTree = buildDocumentOutlineTree({
    mineruHeadings: letterRunHeadings,
    chunks: letterRunHeadings.map((h, i) => ({
      chunkId: `neg-l-${i}`,
      chunkIndex: i,
      pageIndex: h.pageIndex,
      text: `Section content for ${h.title}.`,
    })),
    pageCount: 10,
  });
  const lMap = new Map<string, any>(letterTree.nodes.map((n: any) => [n.title, n]));
  assert.equal(lMap.get('C. Control Law').depth, 2, 'C. in alphabetical run must NOT jump to depth 1');
  assert.equal(lMap.get('I. Inertial Sensor').depth, 2, 'I. after H. must NOT jump to depth 1 as Roman I');
  assert.ok(lMap.get('V. Velocity Margin').depth > 1, 'isolated V. without IV. must NOT become depth-1 Roman root');
  assert.ok(lMap.get('X. Cross-Axis Coupling').depth > 1, 'isolated X. without IX. must NOT become depth-1 Roman root');

  // 2. Appendix A.1 preserves appendix role and decimal hierarchy
  assert.equal(classifySectionRole('A.1 Derivation of Induced Inflow', 16, 20), 'appendix');
  const appHeadings = [
    { title: 'Chapter 1: Theory', pageIndex: 0, chunkIndex: 0, level: 1 },
    { title: '1.1 Equations', pageIndex: 2, chunkIndex: 1, level: 1 },
    { title: 'Appendix A: Supplementary Proofs', pageIndex: 12, chunkIndex: 2, level: 1 },
    { title: 'A.1 Derivation of Induced Inflow', pageIndex: 14, chunkIndex: 3, level: 1 },
  ];
  const appTree = buildDocumentOutlineTree({
    mineruHeadings: appHeadings,
    chunks: appHeadings.map((h, i) => ({ chunkId: `app-${i}`, chunkIndex: i, pageIndex: h.pageIndex, text: `${h.title} body.` })),
    pageCount: 18,
  });
  const a1Node = appTree.nodes.find((n: any) => n.title === 'A.1 Derivation of Induced Inflow');
  assert.ok(a1Node);
  assert.equal(a1Node.role, 'appendix');
  assert.equal(a1Node.depth, 2);

  // 3. Legitimate titles must NOT be falsely denoised or filtered as boilerplate
  const legitimateTitles = [
    'Outline of the Proposed Method',
    'Data Availability in Distributed Systems',
    'Funding Models for Research',
  ];
  const legitTree = buildDocumentOutlineTree({
    mineruHeadings: legitimateTitles.map((title, idx) => ({
      title,
      pageIndex: idx * 2,
      chunkIndex: idx,
      level: 1,
    })),
    chunks: legitimateTitles.map((title, idx) => ({
      chunkId: `legit-c-${idx}`,
      chunkIndex: idx,
      pageIndex: idx * 2,
      text: `Substantive technical discussion for ${title}.`,
    })),
    pageCount: 8,
  });
  assert.deepEqual(
    legitTree.nodes.map((n: any) => ({ title: n.title, role: n.role })),
    legitimateTitles.map((title) => ({ title, role: 'body' })),
    'substantive titles must not be denoised or misclassified as front_matter/noise',
  );
  for (const title of legitimateTitles) {
    assert.equal(classifySectionRole(title, 2, 12), 'body', `"${title}" must be role='body'`);
    assert.equal(classifyOverviewContentKind(title), 'normal', `"${title}" must be contentKind='normal'`);
  }
  const legitPlan = buildOverviewSynthesisPlan({
    nodes: legitimateTitles.map((title, idx) => makePlanNode({
      nodeId: `legit-${idx}`,
      ordinal: idx,
      title,
      role: 'body',
      tokenEstimate: 250,
    })),
    granularity: 'standard',
  });
  assert.equal(legitPlan.filteredContentCount, 0);
  assert.equal(legitPlan.units.length, 3);

  // 4. Real "Chapter 2 (Part 1)" is preserved even across oversized recursive subdivision
  const part1Chunks = Array.from({ length: 16 }, (_, idx) => ({
    chunkId: `p1-${idx}`,
    chunkIndex: idx,
    pageIndex: idx * 2,
    text: `Substantive derivation for Chapter 2 Part 1 block ${idx} `.repeat(35),
  }));
  const part1Tree = buildDocumentOutlineTree({
    pdfOutline: [
      { title: 'Chapter 2 (Part 1)', pageNumber: 1, items: [] },
      { title: 'Chapter 2 (Part 2)', pageNumber: 34, items: [] },
    ],
    chunks: [
      ...part1Chunks,
      { chunkId: 'p2-0', chunkIndex: 16, pageIndex: 33, text: 'Part 2 summary text.' },
    ],
    pageCount: 36,
    maxLeafPages: 8,
    maxLeafTokens: 450,
  });
  const part1Root = part1Tree.nodes.find((n: any) => n.nodeId === 'n-1');
  assert.equal(part1Root.title, 'Chapter 2 (Part 1)');
  const part1Descendants = part1Tree.nodes.filter((n: any) => n.nodeId.startsWith('n-1-'));
  assert.ok(part1Descendants.length >= 2);
  for (const desc of part1Descendants) {
    assert.ok(
      desc.title.startsWith('Chapter 2 (Part 1) '),
      `original "(Part 1)" must never be stripped during subdivision: got "${desc.title}"`,
    );
  }

  // 5. Short document titles: substring mismatch stays 'body', exact match becomes 'front_matter'
  const shortTitleMismatchTree = buildDocumentOutlineTree({
    title: 'Aero',
    mineruHeadings: [
      { title: 'Aerodynamics of Tiltrotors', pageIndex: 0, chunkIndex: 0, level: 1 },
      { title: 'Structural Dynamics', pageIndex: 3, chunkIndex: 1, level: 1 },
    ],
    chunks: [
      { chunkId: 'st0', chunkIndex: 0, pageIndex: 0, text: 'Aerodynamics content.' },
      { chunkId: 'st1', chunkIndex: 1, pageIndex: 3, text: 'Structural content.' },
    ],
    pageCount: 6,
  });
  assert.equal(
    shortTitleMismatchTree.nodes[0].role,
    'body',
    'short doc title substring must not falsely mark substantive heading as front_matter',
  );

  const shortTitleExactTree = buildDocumentOutlineTree({
    title: 'Aero',
    mineruHeadings: [
      { title: 'Aero', pageIndex: 0, chunkIndex: 0, level: 1 },
      { title: 'Chapter 1: Introduction', pageIndex: 1, chunkIndex: 1, level: 1 },
    ],
    chunks: [
      { chunkId: 'se0', chunkIndex: 0, pageIndex: 0, text: 'Cover page.' },
      { chunkId: 'se1', chunkIndex: 1, pageIndex: 1, text: 'Chapter 1 body.' },
    ],
    pageCount: 4,
  });
  assert.equal(shortTitleExactTree.nodes[0].role, 'front_matter');
});

// ===========================================================================
// D23: Oversized document overview synthesis (40 chapters, budget=3000)
// ===========================================================================

test('D23: 40-chapter oversized overview triggers deterministic Group-and-Reduce matching estimate, DAG, progress, and pause/resume', async (t) => {
  const tmpDir = makeTempDir('d23');
  const ragStore = openIsolatedRagStore(tmpDir);
  t.after(() => {
    ragStore.close();
    cleanupTempDir(tmpDir);
  });

  const documentKey = 'paper_d23_40ch';
  const modelKey = 'mock-d23';
  const chapterCount = 40;
  const maxDocumentOverviewInputTokens = 3000;

  const pdfOutline = Array.from({ length: chapterCount }, (_, idx) => ({
    title: `Chapter ${idx + 1}: Topic ${idx + 1}`,
    pageNumber: idx + 1,
    items: [],
  }));
  const chunks = Array.from({ length: chapterCount }, (_, idx) => ({
    chunkId: `ch40-c${idx}`,
    chunkIndex: idx,
    pageIndex: idx,
    sectionPath: [`Chapter ${idx + 1}: Topic ${idx + 1}`],
    text: `Chapter ${idx + 1} technical methodology and quantitative findings for case ${idx + 1}.`,
    embedding: [1, 0, 0, 0],
  }));

  ragStore.indexDocument({
    documentKey,
    title: '40-Chapter Encyclopedia',
    sourceType: 'mineru-markdown',
    sourceSignature: 'sig-d23',
    embeddingModelKey: 'embed-d23',
    totalChunkCount: chunks.length,
    pageCount: chapterCount,
    itemType: 'book',
    pdfOutline,
    chunks,
  });

  // 1. Estimate must include exact documentGroupUnits synthesis calls
  const est = await estimateDocumentOverview({
    ragStore,
    documentKey,
    modelKey,
    granularity: 'standard',
    maxDocumentOverviewInputTokens,
  });
  assert.equal(est.chapterCount, chapterCount);
  assert.ok(est.documentGroupCount > 0, '40 chapters with 3000-token budget must trigger documentGroupUnits');
  assert.equal(
    est.estimatedCalls,
    chapterCount + est.documentGroupCount + 1,
    'estimatedCalls must equal 40 chapters + group calls + 1 final overview',
  );

  // 2. Pause mid-way during the document Group-and-Reduce phase (after all 40 chapters committed & 3 group calls completed)
  const reqPauseId = 'req-d23-pause-group';
  const pauseEvents: Array<Record<string, any>> = [];
  const pauseChat = createDeterministicOverviewChat();
  const pausedRes = await generateDocumentOverview({
    ragStore,
    documentKey,
    modelKey,
    granularity: 'standard',
    maxDocumentOverviewInputTokens,
    concurrency: 1,
    requestId: reqPauseId,
    chatRequestImpl: pauseChat.chatRequestImpl,
    onProgress: (evt: any) => {
      pauseEvents.push(evt);
      if (evt.phase === 'document' && evt.completed === 3) {
        pauseDocumentOverview(reqPauseId);
      }
    },
  });
  assert.equal(pausedRes.paused, true);
  assert.equal(pausedRes.documentGroupCount, est.documentGroupCount);

  const docPauseEvents = pauseEvents.filter((e) => e.phase === 'document');
  assert.equal(docPauseEvents.length, 3);
  assert.ok(docPauseEvents.every((e) => e.total === est.documentGroupCount + 1));

  // 3. Re-estimate after pause: all 40 chapter leaves + 3 committed documentGroupUnits are persisted;
  //    remaining calls = (documentGroupCount - 3) + 1 (ZERO duplicate billing!)
  const estResume = await estimateDocumentOverview({
    ragStore,
    documentKey,
    modelKey,
    granularity: 'standard',
    maxDocumentOverviewInputTokens,
  });
  assert.equal(estResume.completedNodeCount, chapterCount);
  assert.equal(estResume.pendingNodeCount, 0);
  assert.equal(estResume.alreadyReady, false);
  assert.equal(estResume.documentGroupCount, est.documentGroupCount);
  assert.equal(estResume.estimatedCalls, (est.documentGroupCount - 3) + 1);

  // Checkpoint metadata must stay hidden from displayed overview while paused
  const pausedRead = await getDocumentOverview({ ragStore, documentKey });
  assert.equal(pausedRead.overview, null);

  // 4. Resume: skips all 40 chapter leaves + 3 committed group units, executes exact remaining calls with zero duplicate billing
  const resumeEvents: Array<Record<string, any>> = [];
  const resumeChat = createDeterministicOverviewChat();
  const resumedRes = await generateDocumentOverview({
    ragStore,
    documentKey,
    modelKey,
    granularity: 'standard',
    maxDocumentOverviewInputTokens,
    concurrency: 4,
    launchStaggerMs: 0,
    chatRequestImpl: resumeChat.chatRequestImpl,
    onProgress: (evt: any) => resumeEvents.push(evt),
  });

  assert.equal(resumedRes.status, 'ready');
  assert.equal(resumedRes.skippedNodeCount, chapterCount);
  assert.equal(resumedRes.llmCallsUsed, estResume.estimatedCalls);
  assert.equal(resumeChat.calls.filter((c) => c.kind === 'node').length, 0);
  const committedPauseGroupIds = new Set(docPauseEvents.map((e) => e.currentNodeId));
  const resumedGroupIds = resumeChat.calls.filter((c) => c.kind === 'doc_group').map((c) => c.id);
  assert.equal(committedPauseGroupIds.size, 3);
  assert.equal(resumedGroupIds.length, est.documentGroupCount - 3);
  assert.equal(
    resumedGroupIds.some((id) => committedPauseGroupIds.has(id)),
    false,
    'none of the 3 committed documentGroupUnits may be re-billed on resume',
  );
  assert.equal(
    new Set([...committedPauseGroupIds, ...resumedGroupIds]).size,
    est.documentGroupCount,
    'committed pause groups + resumed groups must partition all documentGroupUnits exactly once',
  );
  assert.equal(resumeChat.calls.filter((c) => c.kind === 'doc_final').length, 1);
  assert.equal(resumedRes.chapters.length, chapterCount);
  assert.equal('_pendingDocumentGroups' in (resumedRes.overview ?? {}), false);

  const docResumeEvents = resumeEvents.filter((e) => e.phase === 'document');
  assert.equal(docResumeEvents.length, (est.documentGroupCount - 3) + 1);
  assert.deepEqual(
    docResumeEvents.map((e) => e.completed),
    Array.from({ length: (est.documentGroupCount - 3) + 1 }, (_, i) => i + 4),
  );
  assert.ok(docResumeEvents.every((e) => e.total === est.documentGroupCount + 1));

  // 5. Multi-level (level 1 + level 2) cold pause/resume across two pauses: zero duplicate billing across layers
  {
    const multiDocKey = 'paper_d23_multilevel';
    const multiChapters = 65;
    const multiBudget = 1600;
    const multiOutline = Array.from({ length: multiChapters }, (_, idx) => ({
      title: `Chapter ${idx + 1}: Multi Topic ${idx + 1}`,
      pageNumber: idx + 1,
      items: [],
    }));
    const multiChunks = Array.from({ length: multiChapters }, (_, idx) => ({
      chunkId: `ml-c${idx}`,
      chunkIndex: idx,
      pageIndex: idx,
      sectionPath: [`Chapter ${idx + 1}: Multi Topic ${idx + 1}`],
      text: `Multi-level chapter ${idx + 1} modeling analysis and validation.`,
      embedding: [1, 0, 0, 0],
    }));
    ragStore.indexDocument({
      documentKey: multiDocKey,
      title: '65-Chapter Multi-Level Compendium',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-d23-ml',
      embeddingModelKey: 'embed-d23-ml',
      totalChunkCount: multiChunks.length,
      pageCount: multiChapters,
      itemType: 'book',
      pdfOutline: multiOutline,
      chunks: multiChunks,
    });
    const est0 = await estimateDocumentOverview({
      ragStore,
      documentKey: multiDocKey,
      modelKey,
      granularity: 'standard',
      maxDocumentOverviewInputTokens: multiBudget,
    });
    assert.ok(est0.documentGroupCount >= 10, '65 chapters with 1600-token budget must produce multi-level group units');

    // Pause 1: after 4 group calls (during level 1)
    const req1 = 'req-d23-ml-1';
    const chat1 = createDeterministicOverviewChat();
    const committedMl1 = new Set<string>();
    const res1 = await generateDocumentOverview({
      ragStore,
      documentKey: multiDocKey,
      modelKey,
      granularity: 'standard',
      maxDocumentOverviewInputTokens: multiBudget,
      concurrency: 1,
      requestId: req1,
      chatRequestImpl: chat1.chatRequestImpl,
      onProgress: (evt: any) => {
        if (evt.phase === 'document') {
          if (evt.currentNodeId) committedMl1.add(evt.currentNodeId);
          if (evt.completed === 4) pauseDocumentOverview(req1);
        }
      },
    });
    assert.equal(res1.paused, true);
    assert.equal(committedMl1.size, 4);

    const est1 = await estimateDocumentOverview({
      ragStore,
      documentKey: multiDocKey,
      modelKey,
      granularity: 'standard',
      maxDocumentOverviewInputTokens: multiBudget,
    });
    assert.equal(est1.estimatedCalls, (est0.documentGroupCount - 4) + 1);

    // Pause 2: after reaching level-2 reduction (1 group remaining before final)
    const secondStopAt = est0.documentGroupCount - 1;
    const req2 = 'req-d23-ml-2';
    const chat2 = createDeterministicOverviewChat();
    const committedMl2 = new Set<string>();
    const res2 = await generateDocumentOverview({
      ragStore,
      documentKey: multiDocKey,
      modelKey,
      granularity: 'standard',
      maxDocumentOverviewInputTokens: multiBudget,
      concurrency: 1,
      requestId: req2,
      chatRequestImpl: chat2.chatRequestImpl,
      onProgress: (evt: any) => {
        if (evt.phase === 'document') {
          if (evt.currentNodeId) committedMl2.add(evt.currentNodeId);
          if (evt.completed === secondStopAt) pauseDocumentOverview(req2);
        }
      },
    });
    assert.equal(res2.paused, true);
    assert.equal(
      chat2.calls.filter((c) => c.kind === 'doc_group').some((c) => committedMl1.has(String(c.id))),
      false,
      'resume run 2 must not re-bill any group committed in run 1',
    );

    const est2 = await estimateDocumentOverview({
      ragStore,
      documentKey: multiDocKey,
      modelKey,
      granularity: 'standard',
      maxDocumentOverviewInputTokens: multiBudget,
    });
    assert.equal(est2.estimatedCalls, 2, 'only 1 remaining group + 1 final overview must remain');

    const chat3 = createDeterministicOverviewChat();
    const res3 = await generateDocumentOverview({
      ragStore,
      documentKey: multiDocKey,
      modelKey,
      granularity: 'standard',
      maxDocumentOverviewInputTokens: multiBudget,
      concurrency: 4,
      launchStaggerMs: 0,
      chatRequestImpl: chat3.chatRequestImpl,
    });
    assert.equal(res3.status, 'ready');
    assert.equal(res3.llmCallsUsed, 2);
    const run3GroupIds = chat3.calls.filter((c) => c.kind === 'doc_group').map((c) => String(c.id));
    assert.equal(run3GroupIds.length, 1);
    assert.equal(
      run3GroupIds.some((id) => committedMl1.has(id) || committedMl2.has(id)),
      false,
      'final resume run must not re-bill any group committed in runs 1 or 2',
    );
    assert.equal(
      new Set([...committedMl1, ...committedMl2, ...run3GroupIds]).size,
      est0.documentGroupCount,
      'multi-level pause/resume must cover all documentGroupUnits with zero duplicate committed billing',
    );
  }
});

// ===========================================================================
// D24: Full-stack read consistency (Desktop getDocumentOverview, MCP
//      paperBriefs.getDocumentOverview, and exportOverviewToNote)
// ===========================================================================

test('D24: persisted v2 overview produces consistent planned chapters, titles, and page ranges across desktop, MCP, and note export', async (t) => {
  const tmpDir = makeTempDir('d24');
  const ragStore = openIsolatedRagStore(tmpDir);
  const libStore = createLibraryStore({
    dataDir: tmpDir,
    libraryDatabasePath: path.join(tmpDir, 'paperquay-library.sqlite'),
  });
  const noteStore = createNoteStore({
    notesDatabasePath: path.join(tmpDir, 'paperquay-notes.sqlite'),
  });
  t.after(() => {
    ragStore.close();
    libStore.close();
    noteStore.close();
    cleanupTempDir(tmpDir);
  });

  const paperId = 'paper_d24_fullstack';
  const paperTitle = 'Tiltrotor Aerodynamics & Aeroacoustics Handbook';
  const sourceType = 'mineru-markdown';
  const modelKey = 'mock-d24';

  libStore.savePaper({
    id: paperId,
    title: paperTitle,
    year: '2026',
    itemType: 'book',
    ragEnabled: true,
    authors: [{ id: 'a-d24', name: 'Dr. Rotor', sortOrder: 0 }],
    tags: [],
    keywords: [],
    categoryIds: [],
    attachments: [],
    importedAt: Date.now(),
    updatedAt: Date.now(),
  });

  // Tree exercising: (1) merged micro-leaves subtree, (2) single-child passthrough, (3) retained multi-subsection chapter,
  // (4) filtered short Acknowledgments, and (5) excluded References
  const pdfOutline = [
    {
      title: 'Chapter 1: Hover Fundamentals',
      pageNumber: 1,
      items: [
        { title: '1.1 Actuator Disk', pageNumber: 1, items: [] },
        { title: '1.2 Tip Loss Note', pageNumber: 3, items: [] },
      ],
    },
    {
      title: 'Chapter 2: Single-Child Wrapper',
      pageNumber: 5,
      items: [
        { title: '2.1 Forward Flight Trim', pageNumber: 5, items: [] },
      ],
    },
    {
      title: 'Chapter 3: Aeroacoustic Synthesis',
      pageNumber: 9,
      items: [
        { title: '3.1 Thickness & Loading Noise', pageNumber: 9, items: [] },
        { title: '3.2 Broadband Scattering', pageNumber: 12, items: [] },
      ],
    },
    { title: 'Acknowledgments', pageNumber: 15, items: [] },
    { title: 'References', pageNumber: 16, items: [] },
  ];

  const chunks = [
    { chunkId: 'f0', chunkIndex: 0, pageIndex: 0, text: 'Actuator disk hover theory '.repeat(25), embedding: [1, 0, 0, 0] },
    { chunkId: 'f1', chunkIndex: 1, pageIndex: 2, text: 'Brief tip loss correction note.', embedding: [0.9, 0.1, 0, 0] },
    { chunkId: 'f2', chunkIndex: 2, pageIndex: 4, text: 'Forward flight rotor trim derivation '.repeat(110), embedding: [0.6, 0.4, 0, 0] },
    { chunkId: 'f3', chunkIndex: 3, pageIndex: 8, text: 'Thickness and loading FWH formulations '.repeat(180), embedding: [0.2, 0.8, 0, 0] },
    { chunkId: 'f4', chunkIndex: 4, pageIndex: 11, text: 'Broadband trailing-edge scattering analysis '.repeat(180), embedding: [0.1, 0.9, 0, 0] },
    { chunkId: 'f5', chunkIndex: 5, pageIndex: 14, text: 'The authors thank the research institute for support.', embedding: [0, 0, 1, 0] },
    { chunkId: 'f6', chunkIndex: 6, pageIndex: 15, text: '[1] Leishman JG. Principles of Helicopter Aerodynamics.', embedding: [0, 0, 0, 1] },
  ];

  ragStore.indexDocument({
    documentKey: paperId,
    title: paperTitle,
    sourceType,
    sourceSignature: 'sig-d24',
    embeddingModelKey: 'embed-d24',
    totalChunkCount: chunks.length,
    pageCount: 16,
    itemType: 'book',
    pdfOutline,
    chunks,
  });

  const { chatRequestImpl } = createDeterministicOverviewChat();
  const generated = await generateDocumentOverview({
    ragStore,
    documentKey: paperId,
    sourceType,
    paperTitle,
    modelKey,
    granularity: 'standard',
    launchStaggerMs: 0,
    chatRequestImpl,
  });
  assert.equal(generated.status, 'ready');
  assert.equal(generated.overview.version, 2);
  assert.equal(generated.overview.granularity, 'standard');
  assert.ok(generated.overview.planFingerprint);

  // 1. Desktop read: overview.cjs getDocumentOverview
  const desktopOverview = await getDocumentOverview({
    ragStore,
    documentKey: paperId,
    sourceType,
  });

  // 2. MCP read: paperBriefs.getDocumentOverview
  const service = new PaperQuayKnowledgeService({ dataDir: tmpDir, isAppRunning: () => false });
  const mcpOverview = paperBriefs.getDocumentOverview(service, { paperId });

  // 3. Export to Note: exportOverviewToNote
  const exported = await exportOverviewToNote({
    ragStore,
    noteStore,
    paperId,
    paperTitle,
    documentKey: paperId,
    sourceType,
    locale: 'en-US',
  });
  const savedNote = noteStore.getNote({ id: exported.noteId });
  assert.ok(savedNote);

  const normalizeChapterSummary = (chapters: Array<Record<string, any>>) =>
    chapters.map((ch) => ({
      nodeId: ch.nodeId,
      title: ch.title,
      pageStart: ch.pageStart,
      pageEnd: ch.pageEnd,
      pageRange: ch.pageRange,
    }));

  const expectedChapters = normalizeChapterSummary(generated.chapters);
  assert.equal(expectedChapters.length, 3, 'Acknowledgments and References must be excluded from planned chapters');
  assert.equal(
    expectedChapters.some((c) => /Acknowledgments|References/i.test(c.title)),
    false,
  );

  // Desktop === Generated
  assert.equal(desktopOverview.overviewStatus, 'ready');
  assert.equal(desktopOverview.granularity, 'standard');
  assert.equal(desktopOverview.planFingerprint, generated.planFingerprint);
  assert.deepEqual(normalizeChapterSummary(desktopOverview.chapters), expectedChapters);

  // MCP === Desktop === Generated
  assert.equal(mcpOverview.overviewStatus, 'ready');
  assert.equal(mcpOverview.granularity, 'standard');
  assert.equal(mcpOverview.planFingerprint, generated.planFingerprint);
  assert.deepEqual(normalizeChapterSummary(mcpOverview.chapters), expectedChapters);

  // Exported note === Desktop === MCP
  assert.equal(exported.chapterCount, expectedChapters.length);
  assert.equal(exported.anchorCount, expectedChapters.length);
  assert.deepEqual(
    savedNote.anchors.map((a: any) => ({
      id: a.id,
      pageStart: a.pageIndex + 1,
      pageEnd: (a.pageEndIndex ?? a.pageIndex) + 1,
      pdfLocationPage: a.pdfLocation?.pageNumber,
    })),
    expectedChapters.map((c, idx) => ({
      id: `overview:${paperId}:${c.nodeId}:${idx + 1}`,
      pageStart: c.pageStart,
      pageEnd: c.pageEnd,
      pdfLocationPage: c.pageStart,
    })),
  );
  for (const ch of expectedChapters) {
    assert.ok(
      String(savedNote.content).includes(`### ${ch.title} (`),
      `exported note markdown must include heading for "${ch.title}"`,
    );
  }
});

// ===========================================================================
// D25: Retained synthesis parent with direct body text + excluded descendant
// ===========================================================================

test('D25: retained synthesis parent reads direct_only body text into prompt while excluding references descendant', async (t) => {
  const tmpDir = makeTempDir('d25');
  const ragStore = openIsolatedRagStore(tmpDir);
  t.after(() => {
    ragStore.close();
    cleanupTempDir(tmpDir);
  });

  const documentKey = 'paper_d25_direct_parent';
  const sourceType = 'mineru-markdown';
  const directMarker = 'PARENT_DIRECT_INTRO_MARKER_XYZ987';
  const excludedMarker = 'EXCLUDED_REF_DESCENDANT_SECRET_456';

  const pdfOutline = [
    {
      title: 'Chapter 1: Rotor Aerodynamics',
      pageNumber: 1,
      items: [
        { title: '1.1 Blade Element Momentum Theory', pageNumber: 2, items: [] },
        { title: '1.2 Free-Wake Vortex Lattice', pageNumber: 4, items: [] },
        { title: 'References', pageNumber: 6, items: [] },
      ],
    },
  ];
  const chunks = [
    {
      chunkId: 'd25-direct', chunkIndex: 0, pageIndex: 0,
      text: `${directMarker} This chapter opening defines the coupled hover and forward-flight formulation.`,
      embedding: [1, 0, 0, 0],
    },
    {
      chunkId: 'd25-c1', chunkIndex: 1, pageIndex: 1,
      text: 'Blade element momentum equations and inflow models. '.repeat(140),
      embedding: [0.8, 0.2, 0, 0],
    },
    {
      chunkId: 'd25-c2', chunkIndex: 2, pageIndex: 3,
      text: 'Free-wake vortex filament convection and tip-vortex core radius. '.repeat(140),
      embedding: [0.2, 0.8, 0, 0],
    },
    {
      chunkId: 'd25-ref', chunkIndex: 3, pageIndex: 5,
      text: `[1] ${excludedMarker} Bibliography entry that must never leak into parent direct text.`,
      embedding: [0, 0, 1, 0],
    },
  ];

  ragStore.indexDocument({
    documentKey,
    title: 'Direct Parent Synthesis Book',
    sourceType,
    sourceSignature: 'sig-d25',
    embeddingModelKey: 'embed-d25',
    totalChunkCount: chunks.length,
    pageCount: 6,
    itemType: 'book',
    pdfOutline,
    chunks,
  });

  const tree = ragStore.getDocumentOutlineTree({ documentKey, sourceType, limit: 50 });
  const plan = buildOverviewSynthesisPlan({
    nodes: tree.nodes,
    granularity: 'detailed',
    docType: 'textbook',
    sourceSignature: 'sig-d25',
    structureFingerprint: tree.structureFingerprint,
  });
  const parentUnit = plan.units.find((u: any) => u.inputKind === 'synthesis');
  assert.ok(parentUnit, 'Chapter 1 must remain a retained synthesis parent');
  assert.equal(parentUnit.hasDirectText, true);
  assert.ok(parentUnit.directTokens > 0);

  let capturedParentPrompt: Record<string, any> | null = null;
  const baseChat = createDeterministicOverviewChat();
  const res = await generateDocumentOverview({
    ragStore,
    documentKey,
    sourceType,
    modelKey: 'mock-d25',
    docType: 'textbook',
    granularity: 'detailed',
    launchStaggerMs: 0,
    chatRequestImpl: async (cfg: any, messages: any[]) => {
      const payload = JSON.parse(messages[1].content);
      if (payload.node?.nodeId === parentUnit.primaryNodeId) {
        capturedParentPrompt = payload;
      }
      return baseChat.chatRequestImpl(cfg, messages);
    },
  });
  assert.equal(res.status, 'ready');
  assert.ok(capturedParentPrompt, 'synthesis parent prompt must have been executed');
  assert.ok(Array.isArray(capturedParentPrompt.childSummaries) && capturedParentPrompt.childSummaries.length === 2);
  assert.ok(
    String(capturedParentPrompt.sectionText || '').includes(directMarker),
    'synthesis parent prompt must include its direct body text marker',
  );
  assert.equal(
    String(capturedParentPrompt.sectionText || '').includes(excludedMarker),
    false,
    'synthesis parent direct text must never leak excluded references descendant',
  );

  // Legacy fingerprintless cache regression (P1-B): even when parent + children all have legacy
  // ready summaries with NULL summary_input_fingerprint, a direct-text synthesis parent MUST NOT
  // be reused (and any ancestor above it must also regenerate) so direct body text is never omitted.
  const rawDb = new DatabaseSync(path.join(tmpDir, 'paperquay-rag.sqlite'));
  try {
    rawDb.prepare(`
      UPDATE rag_nodes
      SET summary_status = 'ready',
          summary_text = 'Legacy summary without direct body text',
          summary_model_key = 'mock-d25',
          summary_input_fingerprint = NULL
      WHERE document_key = ? AND source_type = ?
    `).run(documentKey, sourceType);
    rawDb.prepare(`
      UPDATE rag_documents
      SET overview_status = 'ready',
          overview_model_key = 'mock-d25',
          doc_type = 'textbook',
          overview_json = ?
      WHERE document_key = ? AND source_type = ?
    `).run(JSON.stringify({ version: 1, docType: 'textbook', executiveSummary: 'Legacy doc overview' }), documentKey, sourceType);
  } finally {
    rawDb.close();
  }

  const legacyEst = await estimateDocumentOverview({
    ragStore,
    documentKey,
    sourceType,
    modelKey: 'mock-d25',
    docType: 'textbook',
    granularity: 'detailed',
  });
  assert.equal(legacyEst.totalNodes, 3);
  assert.equal(legacyEst.completedNodeCount, 2, 'only the 2 fingerprintless leaves may be reused');
  assert.equal(legacyEst.pendingNodeCount, 1, 'direct-text synthesis parent must regenerate');
  assert.equal(legacyEst.alreadyReady, false);
  assert.equal(legacyEst.estimatedCalls, 2, '1 direct-text parent + 1 document overview');

  let legacyParentPrompt: Record<string, any> | null = null;
  const legacyChat = createDeterministicOverviewChat();
  const legacyRes = await generateDocumentOverview({
    ragStore,
    documentKey,
    sourceType,
    modelKey: 'mock-d25',
    docType: 'textbook',
    granularity: 'detailed',
    launchStaggerMs: 0,
    chatRequestImpl: async (cfg: any, messages: any[]) => {
      const payload = JSON.parse(messages[1].content);
      if (payload.node?.nodeId === parentUnit.primaryNodeId) {
        legacyParentPrompt = payload;
      }
      return legacyChat.chatRequestImpl(cfg, messages);
    },
  });
  assert.equal(legacyRes.status, 'ready');
  assert.equal(legacyRes.skippedNodeCount, 2);
  assert.equal(legacyRes.llmCallsUsed, 2);
  assert.ok(legacyParentPrompt && String(legacyParentPrompt.sectionText || '').includes(directMarker));
});

// ===========================================================================
// D26: docType switch invalidates node summary reuse via unitFingerprint
// ===========================================================================

test('D26: changing docType from paper to textbook invalidates node summary reuse and re-runs all units', async (t) => {
  const tmpDir = makeTempDir('d26');
  const ragStore = openIsolatedRagStore(tmpDir);
  t.after(() => {
    ragStore.close();
    cleanupTempDir(tmpDir);
  });

  const documentKey = 'paper_d26_doctype';
  const sourceType = 'mineru-markdown';
  const modelKey = 'mock-d26';
  ragStore.indexDocument({
    documentKey,
    title: 'Dual Mode Study',
    sourceType,
    sourceSignature: 'sig-d26',
    embeddingModelKey: 'embed-d26',
    totalChunkCount: 2,
    pageCount: 4,
    itemType: 'journalArticle',
    mineruHeadings: [
      { title: '1. Introduction', pageIndex: 0, chunkIndex: 0, level: 1 },
      { title: '2. Method', pageIndex: 2, chunkIndex: 1, level: 1 },
    ],
    chunks: [
      { chunkId: 'dt-0', chunkIndex: 0, pageIndex: 0, text: 'Introduction text '.repeat(40), embedding: [1, 0, 0, 0] },
      { chunkId: 'dt-1', chunkIndex: 1, pageIndex: 2, text: 'Method derivation '.repeat(40), embedding: [0, 1, 0, 0] },
    ],
  });

  const chatPaper = createDeterministicOverviewChat();
  const resPaper = await generateDocumentOverview({
    ragStore,
    documentKey,
    sourceType,
    modelKey,
    docType: 'paper',
    granularity: 'standard',
    launchStaggerMs: 0,
    chatRequestImpl: chatPaper.chatRequestImpl,
  });
  assert.equal(resPaper.status, 'ready');
  assert.equal(resPaper.llmCallsUsed, 3);

  // Same docType: 100% cache hit
  const estSame = await estimateDocumentOverview({
    ragStore,
    documentKey,
    sourceType,
    modelKey,
    docType: 'paper',
    granularity: 'standard',
  });
  assert.equal(estSame.alreadyReady, true);
  assert.equal(estSame.estimatedCalls, 0);

  // Different docType ('textbook'): unitFingerprint must differ -> zero node reuse!
  const estTextbook = await estimateDocumentOverview({
    ragStore,
    documentKey,
    sourceType,
    modelKey,
    docType: 'textbook',
    granularity: 'standard',
  });
  assert.equal(estTextbook.alreadyReady, false);
  assert.equal(estTextbook.completedNodeCount, 0);
  assert.equal(estTextbook.pendingNodeCount, 2);
  assert.equal(estTextbook.estimatedCalls, 3);

  const chatTextbook = createDeterministicOverviewChat();
  const resTextbook = await generateDocumentOverview({
    ragStore,
    documentKey,
    sourceType,
    modelKey,
    docType: 'textbook',
    granularity: 'standard',
    launchStaggerMs: 0,
    chatRequestImpl: chatTextbook.chatRequestImpl,
  });
  assert.equal(resTextbook.status, 'ready');
  assert.equal(resTextbook.skippedNodeCount, 0);
  assert.equal(resTextbook.llmCallsUsed, 3);
  assert.equal(chatTextbook.calls.filter((c) => c.kind === 'node').length, 2);

  // Legacy fingerprintless cache regression (P1-C): NULL summary_input_fingerprint nodes + v1
  // overview without planFingerprint must NEVER reuse across docType changes ('report' -> 'textbook').
  const rawDb = new DatabaseSync(path.join(tmpDir, 'paperquay-rag.sqlite'));
  try {
    rawDb.prepare(`
      UPDATE rag_nodes
      SET summary_status = 'ready',
          summary_text = 'Legacy report summary',
          summary_model_key = ?,
          summary_input_fingerprint = NULL
      WHERE document_key = ? AND source_type = ?
    `).run(modelKey, documentKey, sourceType);
    rawDb.prepare(`
      UPDATE rag_documents
      SET doc_type = 'report',
          overview_status = 'ready',
          overview_model_key = ?,
          overview_json = ?
      WHERE document_key = ? AND source_type = ?
    `).run(
      modelKey,
      JSON.stringify({ version: 1, docType: 'report', modelKey, executiveSummary: 'Legacy report overview' }),
      documentKey,
      sourceType,
    );
  } finally {
    rawDb.close();
  }

  // Same legacy docType ('report') remains reusable
  const estLegacySame = await estimateDocumentOverview({
    ragStore,
    documentKey,
    sourceType,
    modelKey,
    docType: 'report',
    granularity: 'standard',
  });
  assert.equal(estLegacySame.completedNodeCount, 2);
  assert.equal(estLegacySame.alreadyReady, true);
  assert.equal(estLegacySame.estimatedCalls, 0);

  // Switching docType ('report' -> 'textbook') invalidates BOTH legacy nodes AND legacy v1 overview
  const estLegacyDiff = await estimateDocumentOverview({
    ragStore,
    documentKey,
    sourceType,
    modelKey,
    docType: 'textbook',
    granularity: 'standard',
  });
  assert.equal(estLegacyDiff.completedNodeCount, 0);
  assert.equal(estLegacyDiff.pendingNodeCount, 2);
  assert.equal(estLegacyDiff.alreadyReady, false);
  assert.equal(estLegacyDiff.estimatedCalls, 3);

  // P1-C failed/paused retry + cold-restart regression for BOTH legacy shapes:
  // (1) overview_json = NULL, and (2) v1 overview_json WITHOUT docType field.
  // Switching report -> textbook and failing/pausing MUST NOT overwrite the original docType
  // provenance of untouched NULL-fingerprint nodes on retry, while same-type recovery still reuses.
  for (const variant of [
    { label: 'null_overview_json', overviewStatus: 'paused', overviewJson: null },
    {
      label: 'v1_without_docType',
      overviewStatus: 'ready',
      overviewJson: JSON.stringify({ version: 1, modelKey, executiveSummary: 'Legacy v1 overview without docType' }),
    },
  ]) {
    const db = new DatabaseSync(path.join(tmpDir, 'paperquay-rag.sqlite'));
    try {
      db.prepare(`
        UPDATE rag_nodes
        SET summary_status = 'ready',
            summary_text = 'Legacy report summary',
            summary_model_key = ?,
            summary_input_fingerprint = NULL
        WHERE document_key = ? AND source_type = ?
      `).run(modelKey, documentKey, sourceType);
      db.prepare(`
        UPDATE rag_documents
        SET doc_type = 'report',
            overview_status = ?,
            overview_model_key = ?,
            overview_json = ?
        WHERE document_key = ? AND source_type = ?
      `).run(variant.overviewStatus, modelKey, variant.overviewJson, documentKey, sourceType);
    } finally {
      db.close();
    }

    // 1. Initial cross-docType estimate -> 0 reusable
    const estBeforeFail = await estimateDocumentOverview({
      ragStore, documentKey, sourceType, modelKey, docType: 'textbook', granularity: 'standard',
    });
    assert.equal(estBeforeFail.completedNodeCount, 0, `${variant.label}: initial switch must reuse 0`);
    assert.equal(estBeforeFail.estimatedCalls, 3);

    // 2. First cross-docType attempt fails with HTTP 401 before writing any node summary
    await assert.rejects(
      () => generateDocumentOverview({
        ragStore, documentKey, sourceType, modelKey, docType: 'textbook', granularity: 'standard',
        concurrency: 1, launchStaggerMs: 0,
        chatRequestImpl: async () => {
          throw Object.assign(new Error('HTTP 401 unauthorized'), { httpStatus: 401 });
        },
      }),
      /401/,
    );

    // 3. Cold reopen after failed run: retry estimate as 'textbook' STILL reuses 0 (no doc_type overwrite leak!)
    const coldStore1 = openIsolatedRagStore(tmpDir);
    try {
      const estAfterFail = await estimateDocumentOverview({
        ragStore: coldStore1, documentKey, sourceType, modelKey, docType: 'textbook', granularity: 'standard',
      });
      assert.equal(estAfterFail.completedNodeCount, 0, `${variant.label}: failed retry must still reuse 0`);
      assert.equal(estAfterFail.pendingNodeCount, 2);
      assert.equal(estAfterFail.estimatedCalls, 3);

      // Same-type recovery back to 'report' still recognizes original report summaries
      const estBackToReport = await estimateDocumentOverview({
        ragStore: coldStore1, documentKey, sourceType, modelKey, docType: 'report', granularity: 'standard',
      });
      assert.equal(estBackToReport.completedNodeCount, 2, `${variant.label}: same-type recovery must still reuse 2`);

      // 4. Pause after 1st textbook leaf commits -> cold reopen -> resume finishes with 1 reused + 1 remaining + 1 final
      const pauseId = `req-d26-${variant.label}`;
      const pauseChat = createDeterministicOverviewChat();
      const paused = await generateDocumentOverview({
        ragStore: coldStore1, documentKey, sourceType, modelKey, docType: 'textbook', granularity: 'standard',
        concurrency: 1, launchStaggerMs: 0, requestId: pauseId,
        chatRequestImpl: pauseChat.chatRequestImpl,
        onProgress: (evt: any) => {
          if (evt.phase === 'leaf' && evt.completed === 1) pauseDocumentOverview(pauseId);
        },
      });
      assert.equal(paused.paused, true);
    } finally {
      coldStore1.close();
    }

    const coldStore2 = openIsolatedRagStore(tmpDir);
    try {
      const estAfterPause = await estimateDocumentOverview({
        ragStore: coldStore2, documentKey, sourceType, modelKey, docType: 'textbook', granularity: 'standard',
      });
      assert.equal(estAfterPause.completedNodeCount, 1, `${variant.label}: only the committed textbook leaf may reuse`);
      assert.equal(estAfterPause.pendingNodeCount, 1, `${variant.label}: untouched legacy report node must still regenerate`);
      assert.equal(estAfterPause.estimatedCalls, 2);

      const resumeChat = createDeterministicOverviewChat();
      const resumed = await generateDocumentOverview({
        ragStore: coldStore2, documentKey, sourceType, modelKey, docType: 'textbook', granularity: 'standard',
        concurrency: 1, launchStaggerMs: 0,
        chatRequestImpl: resumeChat.chatRequestImpl,
      });
      assert.equal(resumed.status, 'ready');
      assert.equal(resumed.skippedNodeCount, 1);
      assert.equal(resumed.llmCallsUsed, 2);
      assert.equal('_legacyNodeDocType' in (resumed.overview ?? {}), false);
    } finally {
      coldStore2.close();
    }
  }
});

// ===========================================================================
// D27: Post-refresh consistency across Desktop, MCP, and Export before regen
// ===========================================================================

test('D27: post-refresh before regeneration yields identical live chapters across desktop, MCP, and note export without stale cards', async (t) => {
  const tmpDir = makeTempDir('d27');
  const ragStore = openIsolatedRagStore(tmpDir);
  const libStore = createLibraryStore({
    dataDir: tmpDir,
    libraryDatabasePath: path.join(tmpDir, 'paperquay-library.sqlite'),
  });
  const noteStore = createNoteStore({
    notesDatabasePath: path.join(tmpDir, 'paperquay-notes.sqlite'),
  });
  t.after(() => {
    ragStore.close();
    libStore.close();
    noteStore.close();
    cleanupTempDir(tmpDir);
  });

  const paperId = 'paper_d27_post_refresh';
  const sourceType = 'mineru-markdown';
  const modelKey = 'mock-d27';
  libStore.savePaper({
    id: paperId,
    title: 'Post-Refresh Consistency Monograph',
    year: '2026',
    itemType: 'book',
    ragEnabled: true,
    authors: [{ id: 'a-d27', name: 'Dr. Sync', sortOrder: 0 }],
    tags: [],
    keywords: [],
    categoryIds: [],
    attachments: [],
    importedAt: Date.now(),
    updatedAt: Date.now(),
  });

  const chunks = [
    { chunkId: 'r0', chunkIndex: 0, pageIndex: 0, text: 'Stable Chapter 1 content '.repeat(35), embedding: [1, 0, 0, 0] },
    { chunkId: 'r1', chunkIndex: 1, pageIndex: 2, text: 'Old Chapter 2 first part '.repeat(35), embedding: [0.5, 0.5, 0, 0] },
    { chunkId: 'r2', chunkIndex: 2, pageIndex: 4, text: 'Newly split Chapter 3 content '.repeat(35), embedding: [0, 1, 0, 0] },
    { chunkId: 'r3', chunkIndex: 3, pageIndex: 5, text: '[1] Reference list entry.', embedding: [0, 0, 1, 0] },
  ];

  ragStore.indexDocument({
    documentKey: paperId,
    title: 'Post-Refresh Consistency Monograph',
    sourceType,
    sourceSignature: 'sig-d27',
    embeddingModelKey: 'embed-d27',
    totalChunkCount: chunks.length,
    pageCount: 6,
    itemType: 'book',
    mineruHeadings: [
      { title: 'Chapter 1: Stable Core', pageIndex: 0, chunkIndex: 0, level: 1 },
      { title: 'Chapter 2: Old Merged Scope', pageIndex: 2, chunkIndex: 1, level: 1 },
      { title: 'References', pageIndex: 5, chunkIndex: 3, level: 1 },
    ],
    chunks,
  });

  const chat = createDeterministicOverviewChat();
  const initialGen = await generateDocumentOverview({
    ragStore,
    documentKey: paperId,
    sourceType,
    modelKey,
    granularity: 'standard',
    launchStaggerMs: 0,
    chatRequestImpl: chat.chatRequestImpl,
  });
  assert.equal(initialGen.status, 'ready');
  assert.equal(initialGen.chapters.length, 2);

  // Refresh structure: split Chapter 2 into Chapter 2 + Chapter 3 (keep References)
  const refreshed = ragStore.refreshDocumentStructure({
    documentKey: paperId,
    sourceType,
    pageCount: 6,
    mineruHeadings: [
      { title: 'Chapter 1: Stable Core', pageIndex: 0, chunkIndex: 0, level: 1 },
      { title: 'Chapter 2: Refined Methods', pageIndex: 2, chunkIndex: 1, level: 1 },
      { title: 'Chapter 3: New Experiments', pageIndex: 4, chunkIndex: 2, level: 1 },
      { title: 'References', pageIndex: 5, chunkIndex: 3, level: 1 },
    ],
  });
  assert.equal(refreshed.status, 'refreshed');
  assert.equal(refreshed.preservedSummaryCount, 1);

  const desktopView = await getDocumentOverview({ ragStore, documentKey: paperId, sourceType });
  const service = new PaperQuayKnowledgeService({ dataDir: tmpDir, isAppRunning: () => false });
  const mcpView = paperBriefs.getDocumentOverview(service, { paperId });
  const exported = await exportOverviewToNote({
    ragStore,
    noteStore,
    paperId,
    documentKey: paperId,
    sourceType,
    locale: 'en-US',
  });
  const savedNote = noteStore.getNote({ id: exported.noteId });
  assert.ok(savedNote);

  assert.equal(desktopView.overview, null);
  assert.equal(mcpView.overview, null);
  assert.equal(mcpView.overviewStatus, 'stale');
  assert.ok(desktopView.staleOverview?.executiveSummary);
  assert.ok(mcpView.staleOverview?.executiveSummary);

  const liveTitles = ['Chapter 1: Stable Core', 'Chapter 2: Refined Methods', 'Chapter 3: New Experiments'];
  assert.deepEqual(desktopView.chapters.map((c: any) => c.title), liveTitles);
  assert.deepEqual(mcpView.chapters.map((c: any) => c.title), liveTitles);
  assert.equal(exported.chapterCount, 3);
  for (const title of liveTitles) {
    assert.ok(String(savedNote.content).includes(`### ${title} (`));
  }
  assert.equal(String(savedNote.content).includes('Old Merged Scope'), false);

  // Legacy fingerprintless stale overview regression (P1-D): even when a pre-v2 overview_json lacks
  // structureFingerprint and was marked overview_status = 'stale' without _staleOverview, running,
  // paused, failed regeneration, and cold-reopen reads MUST keep overview = null and expose the old
  // result only via staleOverview until a brand-new overview commits successfully.
  const rawDb = new DatabaseSync(path.join(tmpDir, 'paperquay-rag.sqlite'));
  try {
    rawDb.prepare(`
      UPDATE rag_documents
      SET overview_status = 'stale',
          overview_json = ?
      WHERE document_key = ? AND source_type = ?
    `).run(
      JSON.stringify({
        version: 1,
        docType: 'report',
        executiveSummary: 'LEGACY_FINGERPRINTLESS_STALE_OVERVIEW',
        chapters: [{ nodeId: 'old-n1', title: 'OLD_STALE_CHAPTER_CARD', summary: 'Old summary' }],
      }),
      paperId,
      sourceType,
    );
  } finally {
    rawDb.close();
  }

  // (a) Running + (b) Failed regeneration on legacy stale overview
  let seenDuringRunningDesktop: Record<string, any> | null = null;
  let seenDuringRunningMcp: Record<string, any> | null = null;
  await assert.rejects(
    () => generateDocumentOverview({
      ragStore,
      documentKey: paperId,
      sourceType,
      modelKey,
      docType: 'book',
      granularity: 'standard',
      forceRegenerate: true,
      concurrency: 1,
      launchStaggerMs: 0,
      chatRequestImpl: async () => {
        seenDuringRunningDesktop = await getDocumentOverview({ ragStore, documentKey: paperId, sourceType });
        const runningSvc = new PaperQuayKnowledgeService({ dataDir: tmpDir, isAppRunning: () => false });
        seenDuringRunningMcp = paperBriefs.getDocumentOverview(runningSvc, { paperId });
        throw Object.assign(new Error('HTTP 401 unauthorized'), { httpStatus: 401 });
      },
    }),
    /401/,
  );

  // Mid-flight ('running'): stale legacy overview never resurrected
  assert.ok(seenDuringRunningDesktop);
  assert.equal(seenDuringRunningDesktop.overview, null);
  assert.equal(seenDuringRunningDesktop.overviewStatus, 'running');
  assert.equal(seenDuringRunningDesktop.staleOverview?.executiveSummary, 'LEGACY_FINGERPRINTLESS_STALE_OVERVIEW');
  assert.equal('_staleOverview' in (seenDuringRunningDesktop.staleOverview ?? {}), false);
  assert.ok(seenDuringRunningMcp);
  assert.equal(seenDuringRunningMcp.overview, null);
  assert.equal(seenDuringRunningMcp.overviewStatus, 'running');
  assert.equal(seenDuringRunningMcp.staleOverview?.executiveSummary, 'LEGACY_FINGERPRINTLESS_STALE_OVERVIEW');

  // After failure ('error') + cold reopen: stale legacy overview STILL withheld
  const coldRagStore = openIsolatedRagStore(tmpDir);
  t.after(() => coldRagStore.close());
  const failedDesktop = await getDocumentOverview({ ragStore: coldRagStore, documentKey: paperId, sourceType });
  const failedSvc = new PaperQuayKnowledgeService({ dataDir: tmpDir, isAppRunning: () => false });
  const failedMcp = paperBriefs.getDocumentOverview(failedSvc, { paperId });
  assert.equal(failedDesktop.overviewStatus, 'error');
  assert.equal(failedDesktop.overview, null);
  assert.equal(failedDesktop.staleOverview?.executiveSummary, 'LEGACY_FINGERPRINTLESS_STALE_OVERVIEW');
  assert.deepEqual(failedDesktop.chapters.map((c: any) => c.title), liveTitles);
  assert.equal(failedMcp.overviewStatus, 'error');
  assert.equal(failedMcp.overview, null);
  assert.equal(failedMcp.staleOverview?.executiveSummary, 'LEGACY_FINGERPRINTLESS_STALE_OVERVIEW');
  assert.deepEqual(failedMcp.chapters.map((c: any) => c.title), liveTitles);

  // (c) Paused regeneration: returned paused result AND cold reload keep overview = null
  const pauseReqId = 'req-d27-legacy-stale-pause';
  const pauseChat = createDeterministicOverviewChat();
  const pausedRes = await generateDocumentOverview({
    ragStore: coldRagStore,
    documentKey: paperId,
    sourceType,
    modelKey,
    docType: 'book',
    granularity: 'standard',
    concurrency: 1,
    requestId: pauseReqId,
    launchStaggerMs: 0,
    chatRequestImpl: pauseChat.chatRequestImpl,
    onProgress: (evt: any) => {
      if (evt.phase === 'leaf' && evt.completed >= 1) pauseDocumentOverview(pauseReqId);
    },
  });
  assert.equal(pausedRes.paused, true);
  assert.equal(pausedRes.overview, null, 'paused return must never expose stale overview as current overview');
  assert.equal(pausedRes.staleOverview?.executiveSummary, 'LEGACY_FINGERPRINTLESS_STALE_OVERVIEW');

  const pausedDesktop = await getDocumentOverview({ ragStore: coldRagStore, documentKey: paperId, sourceType });
  const pausedSvc = new PaperQuayKnowledgeService({ dataDir: tmpDir, isAppRunning: () => false });
  const pausedMcp = paperBriefs.getDocumentOverview(pausedSvc, { paperId });
  assert.equal(pausedDesktop.overviewStatus, 'paused');
  assert.equal(pausedDesktop.overview, null);
  assert.equal(pausedDesktop.staleOverview?.executiveSummary, 'LEGACY_FINGERPRINTLESS_STALE_OVERVIEW');
  assert.equal(pausedMcp.overviewStatus, 'paused');
  assert.equal(pausedMcp.overview, null);
  assert.equal(pausedMcp.staleOverview?.executiveSummary, 'LEGACY_FINGERPRINTLESS_STALE_OVERVIEW');

  // (d) Completing regeneration replaces stale overview cleanly with current v2 overview
  const finalChat = createDeterministicOverviewChat();
  const finalRes = await generateDocumentOverview({
    ragStore: coldRagStore,
    documentKey: paperId,
    sourceType,
    modelKey,
    docType: 'book',
    granularity: 'standard',
    concurrency: 2,
    launchStaggerMs: 0,
    chatRequestImpl: finalChat.chatRequestImpl,
  });
  assert.equal(finalRes.status, 'ready');
  const freshDesktop = await getDocumentOverview({ ragStore: coldRagStore, documentKey: paperId, sourceType });
  const freshSvc = new PaperQuayKnowledgeService({ dataDir: tmpDir, isAppRunning: () => false });
  const freshMcp = paperBriefs.getDocumentOverview(freshSvc, { paperId });
  assert.equal(freshDesktop.overviewStatus, 'ready');
  assert.ok(freshDesktop.overview?.executiveSummary);
  assert.equal(freshDesktop.staleOverview, undefined);
  assert.equal(freshMcp.overviewStatus, 'ready');
  assert.ok(freshMcp.overview?.executiveSummary);
  assert.equal(freshMcp.staleOverview, undefined);
});
