import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import {
  inspectOverviewCorruption,
  isFrontOrBackMatterChapter,
  mapItemTypeToDefaultDocType,
  resolveDesktopOverviewModelPreset,
  sanitizeOverviewSummaryText,
} from '../src/features/reader/overview/summarySanitizer.ts';
import {
  pauseRagDocumentOverview,
  type RagDocumentOverviewPayloadV2,
  type RagOverviewEstimateV2,
} from '../src/services/desktop.ts';
import type { QaModelPreset, RagOverviewProgressEvent } from '../src/types/reader.ts';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

let cachedBundle: Record<string, any> | null = null;

async function loadUiBundle() {
  if (cachedBundle) return cachedBundle;
  const uiBundle = await build({
    stdin: {
      contents: `
        export { LongDocOverviewPanel } from './src/features/reader/LongDocOverviewPanel';
        export {
          useLongDocOverviewStore,
          resetLongDocOverviewStore,
        } from './src/stores/useLongDocOverviewStore';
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
  cachedBundle = mod.exports;
  return cachedBundle;
}

function setupJsdom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  });
  const savedNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const saved = {
    window: (globalThis as Record<string, unknown>).window,
    document: (globalThis as Record<string, unknown>).document,
    HTMLElement: (globalThis as Record<string, unknown>).HTMLElement,
    Node: (globalThis as Record<string, unknown>).Node,
    Event: (globalThis as Record<string, unknown>).Event,
    CustomEvent: (globalThis as Record<string, unknown>).CustomEvent,
    MutationObserver: (globalThis as Record<string, unknown>).MutationObserver,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent,
    MutationObserver: dom.window.MutationObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });

  const React = require('react');
  const { createRoot } = require('react-dom/client');
  const { act } = require('react');
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);

  return {
    dom,
    React,
    act,
    container,
    root,
    cleanup: async () => {
      await act(async () => root.unmount());
      dom.window.close();
      Object.assign(globalThis, saved);
      if (savedNavigator) {
        Object.defineProperty(globalThis, 'navigator', savedNavigator);
      }
    },
  };
}

// ===========================================================================
// 1. Defensive corruption sanitizer, itemType mapping, and model preset resolution
// ===========================================================================

test('summarySanitizer detects truncated JSON, bare JSON arrays, and math brackets without ever exposing raw broken JSON', () => {
  const bareArray = sanitizeOverviewSummaryText('["以极限为基础建立微积分体系", "涵盖导数与积分应用"]');
  assert.equal(bareArray.corrupted, true);
  assert.equal(bareArray.extractedFromJson, true);
  assert.equal(bareArray.text.includes('["'), false);
  assert.match(bareArray.text, /以极限为基础建立微积分体系/);

  const truncatedObj = sanitizeOverviewSummaryText('{"summary": "本节介绍偏微分方程与边界条件", "keyPoints": ["不完整');
  assert.equal(truncatedObj.corrupted, true);
  assert.equal(truncatedObj.extractedFromJson, true);
  assert.equal(truncatedObj.text.includes('{'), false);
  assert.equal(truncatedObj.text, '本节介绍偏微分方程与边界条件');

  const mathInterval = sanitizeOverviewSummaryText('[0,2]');
  assert.equal(mathInterval.corrupted, true);
  assert.equal(mathInterval.text, '');

  const singleBracket = sanitizeOverviewSummaryText('[8]');
  assert.equal(singleBracket.corrupted, true);
  assert.equal(singleBracket.text, '');

  const healthy = sanitizeOverviewSummaryText('本章系统推导旋翼尾迹涡格法与气动声学方程。');
  assert.equal(healthy.corrupted, false);
  assert.equal(healthy.text, '本章系统推导旋翼尾迹涡格法与气动声学方程。');

  // itemType -> defaultDocType mapping
  assert.equal(mapItemTypeToDefaultDocType('book'), 'textbook');
  assert.equal(mapItemTypeToDefaultDocType('thesis'), 'thesis');
  assert.equal(mapItemTypeToDefaultDocType('report'), 'report');
  assert.equal(mapItemTypeToDefaultDocType('manual'), 'manual');
  assert.equal(mapItemTypeToDefaultDocType('journalArticle'), 'paper');
  assert.equal(mapItemTypeToDefaultDocType(null), 'paper');

  // Model preset priority: [summaryModelPresetId, selectedQaPresetId, qaModelPresets[0]]
  const presets: QaModelPreset[] = [
    { id: 'p-first', label: 'First', baseUrl: 'https://a', apiKey: 'k1', model: 'm-first', apiMode: 'chat_completions' },
    { id: 'p-qa', label: 'QA', baseUrl: 'https://b', apiKey: 'k2', model: 'm-qa', apiMode: 'chat_completions' },
    { id: 'p-summary', label: 'Summary', baseUrl: 'https://c', apiKey: 'k3', model: 'm-summary', apiMode: 'chat_completions' },
  ];
  assert.equal(
    resolveDesktopOverviewModelPreset({
      summaryModelPresetId: 'p-summary',
      selectedQaPresetId: 'p-qa',
      qaModelPresets: presets,
    })?.id,
    'p-summary',
  );
  assert.equal(
    resolveDesktopOverviewModelPreset({
      summaryModelPresetId: 'missing-id',
      selectedQaPresetId: 'p-qa',
      qaModelPresets: presets,
    })?.id,
    'p-qa',
  );
  assert.equal(
    resolveDesktopOverviewModelPreset({
      summaryModelPresetId: '',
      selectedQaPresetId: '',
      qaModelPresets: presets,
    })?.id,
    'p-first',
  );
  assert.equal(
    resolveDesktopOverviewModelPreset({
      summaryModelPresetId: 'p-summary',
      selectedQaPresetId: 'p-qa',
      qaModelPresets: [],
    }),
    null,
  );

  assert.equal(isFrontOrBackMatterChapter({ subRole: 'marketing_front' }), true);
  assert.equal(isFrontOrBackMatterChapter({ subRole: 'exercises' }), true);
  assert.equal(isFrontOrBackMatterChapter({ role: 'references' }), true);
  assert.equal(isFrontOrBackMatterChapter({ role: 'body', subRole: 'standard_body' }), false);

  const report = inspectOverviewCorruption({
    ok: true,
    documentKey: 'doc-c',
    sourceType: 'mineru-markdown',
    docType: 'textbook',
    pageCount: 1400,
    status: 'ready',
    overviewStatus: 'ready',
    overview: { executiveSummary: '["以极限为基础...", "涵盖积分"]' },
    chapters: [
      { nodeId: 'ch-1', title: 'Ch 1', pageStart: 1, pageEnd: 10, summary: '[0,2]' },
      { nodeId: 'ch-2', title: 'Ch 2', pageStart: 11, pageEnd: 20, summary: 'Healthy summary.' },
    ],
    nodes: [],
    totalNodes: 2,
    completedNodeCount: 2,
  });
  assert.equal(report.executiveSummaryCorrupted, true);
  assert.deepEqual(report.corruptedNodeIds, ['ch-1']);
  assert.equal(report.corruptedCount, 1);
});

// ===========================================================================
// 2. Corruption rendering + One-Click Surgical Repair (P0-1)
// ===========================================================================

test('LongDocOverviewPanel hides raw broken JSON summaries and invokes repair_corrupted on one-click repair', async () => {
  const { LongDocOverviewPanel, resetLongDocOverviewStore } = await loadUiBundle();
  resetLongDocOverviewStore();
  const env = setupJsdom();
  const { React, act, container, root } = env;
  const en = (_z: string, e: string) => e;

  const generateCalls: Array<Record<string, unknown>> = [];
  const corruptedPayload: RagDocumentOverviewPayloadV2 = {
    ok: true,
    documentKey: 'doc-corrupt-1',
    sourceType: 'mineru-markdown',
    docType: 'textbook',
    granularity: 'standard',
    structureSource: 'pdf_outline',
    pageCount: 1421,
    status: 'ready',
    overviewStatus: 'ready',
    corruptedSummaryCount: 2,
    corruptedNodeIds: ['ch-bad-1', 'ch-bad-2'],
    executiveSummaryCorrupted: true,
    overview: {
      executiveSummary: '["以极限为基础建立微积分", "强调多元向量微积分应用"]',
    },
    chapters: [
      {
        nodeId: 'ch-bad-1',
        title: 'Chapter 1 Functions',
        pageStart: 1,
        pageEnd: 50,
        summary: '[0,2]',
        corrupted: true,
      },
      {
        nodeId: 'ch-bad-2',
        title: 'Chapter 2 Limits',
        pageStart: 51,
        pageEnd: 110,
        summary: '{"summary": "极限与连续性的严格定义", "keyPoints": ["截断',
      },
    ],
    nodes: [],
    totalNodes: 2,
    completedNodeCount: 2,
  };

  try {
    await act(async () => {
      root.render(
        React.createElement(LongDocOverviewPanel, {
          documentKey: 'doc-corrupt-1',
          paperTitle: 'Stewart Calculus',
          initialOverview: corruptedPayload,
          aiConfigured: true,
          l: en,
          api: {
            generateOverview: async (opts: Record<string, unknown>) => {
              generateCalls.push({ ...opts });
              return {
                ...corruptedPayload,
                corruptedSummaryCount: 0,
                corruptedNodeIds: [],
                executiveSummaryCorrupted: false,
                overview: { executiveSummary: 'Clean repaired executive overview.' },
                chapters: [
                  {
                    nodeId: 'ch-bad-1',
                    title: 'Chapter 1 Functions',
                    pageStart: 1,
                    pageEnd: 50,
                    summary: 'Clean repaired chapter 1 summary.',
                    corrupted: false,
                  },
                  {
                    nodeId: 'ch-bad-2',
                    title: 'Chapter 2 Limits',
                    pageStart: 51,
                    pageEnd: 110,
                    summary: 'Clean repaired chapter 2 summary.',
                    corrupted: false,
                  },
                ],
              };
            },
            listenProgress: async () => () => {},
          },
        }),
      );
    });

    // Expand both cards to verify rendered text never leaks raw JSON tokens.
    const cardExpandBtns = [...container.querySelectorAll('[data-testid="long-doc-chapter-card"] button[aria-expanded]')];
    for (const btn of cardExpandBtns) {
      await act(async () => (btn as HTMLButtonElement).click());
    }

    const bodyText = container.textContent ?? '';
    assert.equal(bodyText.includes('["以极限'), false, 'raw JSON array brackets must never be rendered');
    assert.equal(bodyText.includes('[0,2]'), false, 'bare math interval corruption must never be rendered');
    assert.equal(bodyText.includes('{"summary"'), false, 'truncated JSON object must never be rendered');
    assert.match(bodyText, /以极限为基础建立微积分/);
    assert.match(bodyText, /极限与连续性的严格定义/);

    const banner = container.querySelector('[data-testid="long-doc-overview-corrupted-banner"]');
    assert.ok(banner, 'corrupted warning banner must render');
    assert.match(banner.textContent ?? '', /Detected 2 corrupted summaries/i);

    const repairBtn = container.querySelector('[data-testid="long-doc-overview-repair-btn"]') as HTMLButtonElement;
    assert.ok(repairBtn);
    await act(async () => repairBtn.click());
    assert.equal(generateCalls.length, 1);
    assert.equal(generateCalls[0].synthesisMode, 'repair_corrupted');
    assert.equal(generateCalls[0].forceRegenerate, false);
    assert.equal(
      container.querySelector('[data-testid="long-doc-overview-corrupted-banner"]'),
      null,
      'corrupted banner disappears once repaired',
    );
  } finally {
    await env.cleanup();
    resetLongDocOverviewStore();
  }
});

// ===========================================================================
// 3. T3-4: Store-lifted progress & pause across Paper A <-> Paper B + activeRequestId reconciliation
// ===========================================================================

test('useLongDocOverviewStore preserves progress & pause across Paper A -> Paper B switches and reconciles activeRequestId on mount', async () => {
  const { LongDocOverviewPanel, resetLongDocOverviewStore } = await loadUiBundle();
  resetLongDocOverviewStore();
  const env = setupJsdom();
  const { React, act, container, root } = env;
  const en = (_z: string, e: string) => e;

  let progressHandler: ((evt: RagOverviewProgressEvent) => void) | null = null;
  let resolvePaperA: ((value: RagDocumentOverviewPayloadV2) => void) | null = null;
  let lastRequestId = '';
  const pausePayloads: Array<unknown> = [];
  let generateCount = 0;

  const sharedApi = {
    generateOverview: async (opts: Record<string, unknown>) => {
      generateCount += 1;
      lastRequestId = String(opts.requestId ?? '');
      return new Promise<RagDocumentOverviewPayloadV2>((resolve) => {
        resolvePaperA = resolve;
      });
    },
    pauseOverview: async (req: unknown) => {
      pausePayloads.push(req);
      return { paused: true, requestId: lastRequestId };
    },
    listenProgress: async (handler: (evt: RagOverviewProgressEvent) => void) => {
      progressHandler = handler;
      return () => {
        if (progressHandler === handler) progressHandler = null;
      };
    },
  };

  try {
    // Start executive generation on Paper A.
    await act(async () => {
      root.render(
        React.createElement(LongDocOverviewPanel, {
          documentKey: 'paper-A',
          sourceType: 'mineru-markdown',
          aiConfigured: true,
          l: en,
          api: sharedApi,
        }),
      );
    });

    const execBtn = container.querySelector('[data-testid="long-doc-overview-executive-btn"]') as HTMLButtonElement;
    await act(async () => execBtn.click());
    assert.equal(generateCount, 1);

    await act(async () => {
      progressHandler?.({
        requestId: lastRequestId,
        documentKey: 'paper-A',
        phase: 'chapter',
        completed: 3,
        total: 12,
        currentNodeId: 'ch-3',
        currentNodeTitle: 'Chapter 3 Rotor Acoustics',
        tokensUsed: { totalTokens: 4500 },
      });
    });
    assert.match(container.querySelector('[data-testid="long-doc-overview-progress"]')?.textContent ?? '', /3\/12/);

    // Switch to Paper B (simulating reader tab/document change).
    await act(async () => {
      root.render(
        React.createElement(LongDocOverviewPanel, {
          documentKey: 'paper-B',
          sourceType: 'mineru-markdown',
          aiConfigured: true,
          l: en,
          api: sharedApi,
        }),
      );
    });
    assert.equal(
      container.querySelector('[data-testid="long-doc-overview-progress"]'),
      null,
      'Paper B must NOT display Paper A progress',
    );

    // Switch back to Paper A -> live progress and Pause button must still be active!
    await act(async () => {
      root.render(
        React.createElement(LongDocOverviewPanel, {
          documentKey: 'paper-A',
          sourceType: 'mineru-markdown',
          aiConfigured: true,
          l: en,
          api: sharedApi,
        }),
      );
    });
    const restoredProgress = container.querySelector('[data-testid="long-doc-overview-progress"]');
    assert.ok(restoredProgress, 'Switching back to Paper A must restore live progress');
    assert.match(restoredProgress.textContent ?? '', /Chapter 3 Rotor Acoustics/);
    assert.match(restoredProgress.textContent ?? '', /3\/12/);

    const pauseBtn = container.querySelector('[data-testid="long-doc-overview-pause-btn"]') as HTMLButtonElement;
    assert.ok(pauseBtn, 'Pause button must remain available after Paper A -> B -> A switch');
    await act(async () => pauseBtn.click());
    assert.equal(pausePayloads.length, 1);
    assert.equal((pausePayloads[0] as { documentKey?: string }).documentKey, 'paper-A');

    // Cleanly settle Paper A promise.
    await act(async () => {
      resolvePaperA?.({
        ok: true,
        paused: true,
        documentKey: 'paper-A',
        sourceType: 'mineru-markdown',
        docType: 'textbook',
        pageCount: 100,
        status: 'paused',
        overviewStatus: 'paused',
        overview: null,
        chapters: [],
        nodes: [],
        totalNodes: 12,
        completedNodeCount: 3,
      });
    });

    // Reconcile activeRequestId + longDocOverride + structureSource + docType on cold-start mount.
    const reconcilePausePayloads: Array<unknown> = [];
    await act(async () => {
      root.render(
        React.createElement(LongDocOverviewPanel, {
          documentKey: 'paper-reconcile',
          sourceType: 'mineru-markdown',
          loadPersistedOnMount: true,
          defaultDocType: 'paper',
          aiConfigured: true,
          l: en,
          api: {
            getOverview: async () => ({
              ok: true,
              documentKey: 'paper-reconcile',
              sourceType: 'mineru-markdown',
              docType: 'textbook',
              longDocOverride: true,
              structureSource: 'pdf_outline',
              activeRequestId: 'req-backend-77',
              pageCount: 800,
              status: 'running',
              overviewStatus: 'running',
              overview: null,
              chapters: [],
              nodes: [],
              totalNodes: 20,
              completedNodeCount: 4,
            }),
            pauseOverview: async (req: unknown) => {
              reconcilePausePayloads.push(req);
              return { paused: true, requestId: 'req-backend-77' };
            },
          },
        }),
      );
    });

    // Pause button must be immediately visible because backend reported activeRequestId.
    const reconciledPauseBtn = container.querySelector(
      '[data-testid="long-doc-overview-pause-btn"]',
    ) as HTMLButtonElement;
    assert.ok(reconciledPauseBtn, 'activeRequestId from getOverview must expose Pause button immediately');
    assert.equal(
      (container.querySelector('[data-testid="long-doc-override-on"]') as HTMLButtonElement).getAttribute('aria-checked'),
      'true',
      'longDocOverride=true must restore On radio state',
    );
    assert.equal(
      (container.querySelector('[data-testid="long-doc-type-select"]') as HTMLSelectElement).value,
      'textbook',
      'persisted docType must sync into dropdown without user override',
    );
    assert.match(
      container.querySelector('[data-testid="long-doc-structure-source-badge"]')?.textContent ?? '',
      /PDF Outline/,
    );
    await act(async () => reconciledPauseBtn.click());
    assert.equal(reconcilePausePayloads.length, 1);
    assert.deepEqual(reconcilePausePayloads[0], {
      requestId: 'req-backend-77',
      documentKey: 'paper-reconcile',
      sourceType: 'mineru-markdown',
    });
  } finally {
    await env.cleanup();
    resetLongDocOverviewStore();
  }
});

// ===========================================================================
// 4. docTypeTouchedRef, detailed banner fix, V2 metrics, & Progressive 4-Stage UX
// ===========================================================================

test('LongDocOverviewPanel guards docType overwrite, fixes detailed banner, renders V2 metrics, and runs Stage 0-3 progressive UX', async () => {
  const { LongDocOverviewPanel, resetLongDocOverviewStore } = await loadUiBundle();
  resetLongDocOverviewStore();
  const env = setupJsdom();
  const { React, act, container, root } = env;
  const en = (_z: string, e: string) => e;

  const estimateReqs: Array<Record<string, unknown>> = [];
  const generateReqs: Array<Record<string, unknown>> = [];
  const refreshReqs: Array<Record<string, unknown>> = [];
  const exportReqs: Array<Record<string, unknown>> = [];

  const stagePayload: RagDocumentOverviewPayloadV2 = {
    ok: true,
    documentKey: 'doc-book-1',
    sourceType: 'mineru-markdown',
    docType: 'textbook',
    granularity: 'standard',
    completeness: 'executive_only',
    structureSource: 'mineru_headings',
    pageCount: 1421,
    status: 'paused',
    overviewStatus: 'paused',
    overview: {
      executiveSummary: 'Full-book calculus overview.',
    },
    chapters: [
      {
        nodeId: 'front-ads',
        title: 'WebAssign Promotion',
        role: 'front_matter',
        subRole: 'marketing_front',
        pageStart: 1,
        pageEnd: 3,
        summary: '',
      },
      {
        nodeId: 'ch-1',
        title: 'Chapter 1 Limits',
        role: 'body',
        subRole: 'standard_body',
        pageStart: 23,
        pageEnd: 88,
        summary: 'Rigorous introduction to limits and continuity.',
      },
      {
        nodeId: 'ch-2',
        title: 'Chapter 2 Derivatives',
        role: 'body',
        subRole: 'standard_body',
        pageStart: 89,
        pageEnd: 160,
        summary: '',
      },
      {
        nodeId: 'back-ex',
        title: 'Chapter Exercises',
        role: 'body',
        subRole: 'exercises',
        pageStart: 161,
        pageEnd: 170,
        summary: '',
      },
    ],
    nodes: [],
    totalNodes: 20,
    completedNodeCount: 1,
  };

  try {
    await act(async () => {
      root.render(
        React.createElement(LongDocOverviewPanel, {
          documentKey: 'doc-book-1',
          paperTitle: 'Stewart Calculus',
          defaultDocType: 'paper',
          initialOverview: stagePayload,
          aiConfigured: true,
          l: en,
          api: {
            estimateOverview: async (opts: Record<string, unknown>): Promise<RagOverviewEstimateV2> => {
              estimateReqs.push({ ...opts });
              const gran = (opts.granularity as 'compact' | 'standard' | 'detailed') ?? 'standard';
              return {
                ok: true,
                documentKey: 'doc-book-1',
                sourceType: 'mineru-markdown',
                docType: 'textbook',
                granularity: gran,
                pageCount: 1421,
                totalNodes: 94,
                chapterCount: 16,
                leafCount: 78,
                topLevelChapterCount: 16,
                totalSynthesisTasks: 94,
                leafUnitCount: 78,
                chapterRollupCount: 16,
                rollupFromCachedCount: 12,
                completedNodeCount: 20,
                pendingNodeCount: 74,
                filteredContentCount: gran === 'detailed' ? 0 : 3,
                filteredNoiseCount: 12,
                excludedNoiseNodeCount: 12,
                estimatedInputTokens: 10_000,
                estimatedOutputTokens: 6_000,
                estimatedOutputTokensLow: 4_000,
                estimatedOutputTokensHigh: 12_000,
                estimatedTotalTokens: 16_000,
                estimatedCalls: 75,
                modelKey: 'deepseek-r1',
                alreadyReady: false,
              };
            },
            generateOverview: async (opts: Record<string, unknown>) => {
              generateReqs.push({ ...opts });
              return stagePayload;
            },
            refreshStructure: async (opts: Record<string, unknown>) => {
              refreshReqs.push({ ...opts });
              return {
                status: 'refreshed',
                nodeCount: 120,
                preservedSummaryCount: 10,
                previousChapterCount: 63,
                nextChapterCount: 16,
                previousStructureSource: 'mineru_headings',
                nextStructureSource: 'pdf_outline',
              };
            },
            exportOverviewToNote: async (opts: Record<string, unknown>) => {
              exportReqs.push({ ...opts });
              return {
                ok: true,
                noteId: 'note-new-1',
                title: 'Stewart Calculus — Overview',
                anchorCount: 16,
                chapterCount: 16,
                existingNoteIds: ['note-existing-9'],
              };
            },
            listenProgress: async () => () => {},
          },
        }),
      );
    });

    // Stage 0 & 1 checks: executive_only completeness badge + auxiliary chapters collapsed in drawer by default.
    assert.match(
      container.querySelector('[data-testid="long-doc-completeness-badge"]')?.textContent ?? '',
      /Executive Guide Ready/i,
    );
    assert.match(
      container.querySelector('[data-testid="long-doc-saved-guide-header"]')?.textContent ?? '',
      /Saved Guide \(Standard · 1\/20\)/,
    );
    assert.equal(
      container.querySelectorAll('[data-testid="long-doc-chapter-card"]').length,
      2,
      'Front-matter & exercises must collapse into auxiliary drawer by default',
    );
    assert.match(
      container.querySelector('[data-testid="long-doc-auxiliary-drawer-toggle"]')?.textContent ?? '',
      /\(2\)/,
    );

    // Stage 2: per-chapter generate button + batch checkbox selection.
    const ch2GenBtn = container.querySelector('[data-testid="long-doc-chapter-generate-btn-ch-2"]') as HTMLButtonElement;
    assert.ok(ch2GenBtn);
    await act(async () => ch2GenBtn.click());
    assert.equal(generateReqs.length, 1);
    assert.equal(generateReqs[0].synthesisMode, 'selected_chapters');
    assert.deepEqual(generateReqs[0].targetChapterIds, ['ch-2']);
    assert.equal(generateReqs[0].docType, undefined, 'docType must stay undefined when user has not touched dropdown');

    const cb1 = container.querySelector('[data-testid="long-doc-chapter-checkbox-ch-1"]') as HTMLInputElement;
    const cb2 = container.querySelector('[data-testid="long-doc-chapter-checkbox-ch-2"]') as HTMLInputElement;
    await act(async () => {
      cb1.click();
      cb2.click();
    });
    const batchBtn = container.querySelector('[data-testid="long-doc-batch-generate-btn"]') as HTMLButtonElement;
    assert.ok(batchBtn);
    await act(async () => batchBtn.click());
    assert.equal(generateReqs.length, 2);
    assert.equal(generateReqs[1].synthesisMode, 'selected_chapters');
    assert.deepEqual(generateReqs[1].targetChapterIds, ['ch-1', 'ch-2']);

    // Stage 3: search filter + status filter.
    const searchInput = container.querySelector('[data-testid="long-doc-chapter-search-input"]') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(env.dom.window.HTMLInputElement.prototype, 'value')!.set!;
      setter.call(searchInput, 'Derivatives');
      searchInput.dispatchEvent(new env.dom.window.Event('input', { bubbles: true }));
    });
    assert.equal(container.querySelectorAll('[data-testid="long-doc-chapter-card"]').length, 1);
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(env.dom.window.HTMLInputElement.prototype, 'value')!.set!;
      setter.call(searchInput, '');
      searchInput.dispatchEvent(new env.dom.window.Event('input', { bubbles: true }));
    });

    // Estimate WITHOUT touching docType dropdown -> docType must be undefined!
    const startBtn = container.querySelector('[data-testid="long-doc-overview-start-btn"]') as HTMLButtonElement;
    await act(async () => startBtn.click());
    assert.equal(estimateReqs.length, 1);
    assert.equal(estimateReqs[0].docType, undefined, 'estimateOverview must NOT send docType before user touches dropdown');

    // V2 disambiguated metrics + reasoning token range + standard mode banner.
    const confirmText = container.querySelector('[data-testid="long-doc-overview-confirm-card"]')?.textContent ?? '';
    assert.match(confirmText, /16 \/ 94/);
    assert.match(confirmText, /78 units \+ 16 rollups/);
    assert.match(confirmText, /12 cached rollups/);
    assert.match(confirmText, /~14\.0k–22\.0k/);
    assert.match(
      container.querySelector('[data-testid="long-doc-overview-filtered-badge"]')?.textContent ?? '',
      /switch to "Detailed"/i,
    );

    // Switch granularity to 'detailed' -> filtered banner must NOT say "switch to Detailed"!
    const detailedBtn = container.querySelector('[data-testid="long-doc-granularity-detailed"]') as HTMLButtonElement;
    await act(async () => detailedBtn.click());
    const detailedBadge = container.querySelector('[data-testid="long-doc-overview-filtered-badge"]')?.textContent ?? '';
    assert.match(detailedBadge, /12 reference\/index nodes/i);
    assert.equal(
      /switch to "Detailed"/i.test(detailedBadge),
      false,
      'detailed granularity banner must NEVER tell the user to switch to Detailed',
    );

    // Refresh structure delta display + explicit opt-in AI calibrate TOC.
    const refreshBtn = container.querySelector('[data-testid="long-doc-refresh-structure-btn"]') as HTMLButtonElement;
    await act(async () => refreshBtn.click());
    assert.equal(refreshReqs.length, 1);
    assert.equal(refreshReqs[0].docType, undefined);
    const refreshStatus = container.querySelector('[data-testid="long-doc-structure-refresh-status"]')?.textContent ?? '';
    assert.match(refreshStatus, /63 -> 16/);
    assert.match(refreshStatus, /MinerU Layout -> PDF Outline/);

    const aiCalBtn = container.querySelector('[data-testid="long-doc-ai-calibrate-structure-btn"]') as HTMLButtonElement;
    await act(async () => aiCalBtn.click());
    const aiCalConfirmBtn = container.querySelector('[data-testid="long-doc-ai-calibrate-confirm-btn"]') as HTMLButtonElement;
    assert.ok(aiCalConfirmBtn, 'AI Calibrate TOC must show inline cost confirmation before calling LLM');
    await act(async () => aiCalConfirmBtn.click());
    assert.equal(refreshReqs.length, 2);
    assert.equal(refreshReqs[1].useAiArbitration, true);

    // Touch docType dropdown explicitly -> subsequent estimate MUST send explicit docType!
    const docTypeSelect = container.querySelector('[data-testid="long-doc-type-select"]') as HTMLSelectElement;
    await act(async () => {
      docTypeSelect.value = 'manual';
      docTypeSelect.dispatchEvent(new env.dom.window.Event('change', { bubbles: true }));
    });
    assert.equal(estimateReqs[estimateReqs.length - 1].docType, 'manual');

    // Smart Export: defaults to executive_and_body, and exposes update-existing vs create-new when existingNoteIds returned.
    const exportBtn = container.querySelector('[data-testid="long-doc-overview-export-btn"]') as HTMLButtonElement;
    await act(async () => exportBtn.click());
    assert.equal(exportReqs.length, 1);
    assert.equal(exportReqs[0].scope, 'executive_and_body');

    const updateExistingBtn = container.querySelector(
      '[data-testid="long-doc-export-update-existing-btn"]',
    ) as HTMLButtonElement;
    assert.ok(updateExistingBtn, 'Existing overview note detection must offer Update Existing action');
    await act(async () => updateExistingBtn.click());
    assert.equal(exportReqs.length, 2);
    assert.equal(exportReqs[1].mode, 'update');
    assert.equal(exportReqs[1].existingNoteId, 'note-existing-9');
  } finally {
    await env.cleanup();
    resetLongDocOverviewStore();
  }
});

// ===========================================================================
// 5. desktop.ts object pause payload + AssistantSidebar & token guardrails
// ===========================================================================

test('desktop.ts pauseRagDocumentOverview accepts both string and object payloads, and Wave 4 files pass sidebar & token guardrails', async () => {
  const invoked: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const prevWindow = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = {
    paperquay: {
      invoke: async (cmd: string, args: Record<string, unknown>) => {
        invoked.push({ cmd, args });
        return { paused: true, requestId: args.requestId, documentKey: args.documentKey };
      },
    },
  };
  try {
    await pauseRagDocumentOverview('req-legacy');
    await pauseRagDocumentOverview({
      requestId: 'req-obj',
      documentKey: 'doc-obj',
      sourceType: 'mineru-markdown',
    });
    assert.deepEqual(invoked, [
      { cmd: 'rag_pause_document_overview', args: { requestId: 'req-legacy' } },
      {
        cmd: 'rag_pause_document_overview',
        args: { requestId: 'req-obj', documentKey: 'doc-obj', sourceType: 'mineru-markdown' },
      },
    ]);
  } finally {
    (globalThis as Record<string, unknown>).window = prevWindow;
  }

  // Verify AssistantSidebar keeps info panel mounted with hidden + loadPersistedOnMount={true} + unified preset/itemType wiring.
  const sidebarSrc = readFileSync(path.join(repoRoot, 'src/features/reader/AssistantSidebar.tsx'), 'utf8');
  assert.match(sidebarSrc, /loadPersistedOnMount=\{true\}/);
  assert.match(sidebarSrc, /hidden=\{effectivePanel !== 'info'\}/);
  assert.match(sidebarSrc, /resolveDesktopOverviewModelPreset/);
  assert.match(sidebarSrc, /mapItemTypeToDefaultDocType/);

  // Design token + typography (>=11px) + no native dialog guardrails on all new/modified Wave 4 UI files.
  const wave4Files = [
    'src/features/reader/LongDocOverviewPanel.tsx',
    'src/features/reader/overview/LongDocChapterCard.tsx',
    'src/features/reader/overview/LongDocConfirmCard.tsx',
    'src/features/reader/overview/summarySanitizer.ts',
    'src/stores/useLongDocOverviewStore.ts',
  ];
  const palettePattern =
    /(?:bg|text|border|ring|divide|from|to|via|fill|stroke|placeholder)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-[0-9]{2,3}/;
  const hexPattern = /(?:bg|text|border|ring|fill|stroke|from|to|via)-\[#[0-9a-fA-F]{3,8}\]/;
  const tinyFontPattern = /\btext-\[(?:[0-9]|10)px\]/;

  for (const rel of wave4Files) {
    const src = readFileSync(path.join(repoRoot, rel), 'utf8');
    assert.equal(palettePattern.test(src), false, `${rel} must not use hardcoded Tailwind palette classes`);
    assert.equal(hexPattern.test(src), false, `${rel} must not use arbitrary hex colors`);
    assert.equal(/\btext-white\b/.test(src), false, `${rel} must not use raw text-white`);
    assert.equal(/\bwindow\.(confirm|alert|prompt)\s*\(/.test(src), false, `${rel} must not use native browser dialogs`);
    assert.equal(/fixed inset-0/.test(src), false, `${rel} must not hand-roll fixed overlays`);
    assert.equal(tinyFontPattern.test(src), false, `${rel} must enforce >=11px minimum font size`);
  }
});

test('late IPC progress event arriving after startGeneration settles never resurrects running spinner or blocks subsequent runs', async () => {
  const { useLongDocOverviewStore, resetLongDocOverviewStore } = await loadUiBundle();
  resetLongDocOverviewStore();

  try {
    const result = await useLongDocOverviewStore.getState().startGeneration({
      documentKey: 'paper-late-event',
      requestId: 'req-exec-1',
      sourceType: 'mineru-markdown',
      synthesisMode: 'executive_only',
      request: {
        requestId: 'req-exec-1',
        documentKey: 'paper-late-event',
        sourceType: 'mineru-markdown',
        synthesisMode: 'executive_only',
      },
      generateFn: async () => ({
        ok: true,
        paused: false,
        status: 'paused',
        overviewStatus: 'paused',
        completeness: 'executive_only',
        documentKey: 'paper-late-event',
        sourceType: 'mineru-markdown',
        docType: 'paper',
        pageCount: 14,
        overview: {
          executiveSummary: 'Executive summary completed.',
          coreThemes: ['Theme A'],
          readingGuide: 'Read Section I first.',
        },
        chapters: [],
        nodes: [],
        totalNodes: 20,
        completedNodeCount: 0,
      }),
    });
    assert.ok(result, 'startGeneration must return resolved overview payload');

    const afterSettle = useLongDocOverviewStore.getState().docs['paper-late-event'];
    assert.equal(afterSettle.running, false);
    assert.equal(afterSettle.requestId, null);
    assert.equal(afterSettle.progress, null);

    // Simulate the exact Electron IPC race: trailing `1/1` document progress arrives AFTER invoke resolves.
    useLongDocOverviewStore.getState().applyProgressEvent({
      requestId: 'req-exec-1',
      documentKey: 'paper-late-event',
      phase: 'document',
      completed: 1,
      total: 1,
      currentNodeTitle: 'Mission-Focused MDO',
      tokensUsed: { promptTokens: 4500, completionTokens: 1000, totalTokens: 5500 },
    });

    const afterLateEvent = useLongDocOverviewStore.getState().docs['paper-late-event'];
    assert.equal(afterLateEvent.running, false, 'late trailing progress event must NEVER flip running back to true');
    assert.equal(afterLateEvent.requestId, null);
    assert.equal(afterLateEvent.progress, null);

    // Also verify a stray event on an idle doc with an unknown requestId cannot resurrect running.
    useLongDocOverviewStore.getState().applyProgressEvent({
      requestId: 'req-stray-999',
      documentKey: 'paper-late-event',
      phase: 'document',
      completed: 1,
      total: 1,
    });
    assert.equal(useLongDocOverviewStore.getState().docs['paper-late-event'].running, false);

    // Subsequent on-demand chapter generation must NOT be blocked by a stuck running flag.
    let secondCallCount = 0;
    const secondResult = await useLongDocOverviewStore.getState().startGeneration({
      documentKey: 'paper-late-event',
      requestId: 'req-ch-2',
      sourceType: 'mineru-markdown',
      synthesisMode: 'selected_chapters',
      targetChapterIds: ['n-ch1'],
      request: {
        requestId: 'req-ch-2',
        documentKey: 'paper-late-event',
        sourceType: 'mineru-markdown',
        synthesisMode: 'selected_chapters',
        targetChapterIds: ['n-ch1'],
      },
      generateFn: async () => {
        secondCallCount += 1;
        return {
          ok: true,
          paused: false,
          status: 'paused',
          overviewStatus: 'paused',
          completeness: 'partial',
          documentKey: 'paper-late-event',
          sourceType: 'mineru-markdown',
          docType: 'paper',
          pageCount: 14,
          overview: { executiveSummary: 'Executive summary completed.', coreThemes: [], readingGuide: '' },
          chapters: [],
          nodes: [],
          totalNodes: 20,
          completedNodeCount: 1,
        };
      },
    });
    assert.equal(secondCallCount, 1, 'subsequent generation must run unblocked');
    assert.ok(secondResult);
  } finally {
    resetLongDocOverviewStore();
  }
});
