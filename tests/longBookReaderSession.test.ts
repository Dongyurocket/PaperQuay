import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

import {
  computeMineruBlocksContentSignature,
  getMineruContentSignature,
  getSummaryBlockInputs,
} from '../src/features/reader/documentReaderSummarySource.ts';
import { resolveQaDirectives } from '../src/features/reader/readerQaCommands.ts';
import {
  chooseMountedReaderTabIds,
  DEFAULT_READER_TOTAL_MEMORY_BUDGET_BYTES,
  estimateMineruParseBytes,
  estimatePdfDocumentBytes,
} from '../src/features/reader/readerResourceBudget.ts';
import {
  clearTabHover,
  getHoveredBlockId,
  setHoveredBlock,
} from '../src/stores/useReaderHoverStore.ts';
import {
  PERF_TRACE_NAMES,
  perfMark,
  perfMeasure,
  perfMeasureSpan,
} from '../src/utils/perfTrace.ts';
import { createDocumentOpenGeneration } from '../src/features/reader/documentOpenGeneration.ts';
import { createPaneResizeSession } from '../src/ui/paneResizeSession.ts';
import type { MineruPage, PositionedMineruBlock, WorkspaceItem } from '../src/types/reader.ts';

test.after(stopEsbuild);

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
});
test.after(() => dom.window.close());

for (const name of [
  'window',
  'document',
  'navigator',
  'Node',
  'Element',
  'HTMLElement',
  'Event',
  'CustomEvent',
  'MouseEvent',
]) {
  Object.defineProperty(globalThis, name, {
    value: (dom.window as unknown as Record<string, unknown>)[name],
    configurable: true,
    writable: true,
  });
}
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const require = createRequire(import.meta.url);
const React = require('react');
const { act } = React;
const { createRoot } = require('react-dom/client');

function makeBlock(index: number, pageIndex = Math.floor(index / 20)): PositionedMineruBlock {
  return {
    blockId: `page-${pageIndex + 1}-block-${(index % 20) + 1}`,
    pageIndex,
    blockIndex: index % 20,
    type: index % 20 === 0 ? 'title' : 'paragraph',
    content: { text: `Block ${index} sample prose on page ${pageIndex + 1}.` },
  };
}

function makeWorkspaceItem(overrides: Partial<WorkspaceItem> = {}): WorkspaceItem {
  return {
    itemKey: overrides.itemKey ?? 'book-1100',
    workspaceId: overrides.workspaceId ?? 'native-library:book-1100',
    groupKey: overrides.groupKey ?? 'native-library:book-1100',
    title: overrides.title ?? 'Long Technical Monograph',
    creators: overrides.creators ?? 'Author A',
    year: overrides.year ?? '2026',
    itemType: overrides.itemType ?? 'book',
    source: overrides.source ?? 'native-library',
    localPdfPath: overrides.localPdfPath ?? 'C:/papers/book-1100.pdf',
    ...overrides,
  };
}

test('B1-3: getSummaryBlockInputs and getMineruContentSignature memoize lazily by WeakMap reference', () => {
  const blocks = Array.from({ length: 120 }, (_, i) => makeBlock(i));

  const firstInputs = getSummaryBlockInputs(blocks);
  const secondInputs = getSummaryBlockInputs(blocks);
  assert.equal(firstInputs, secondInputs, 'same blocks reference must hit WeakMap cache');
  assert.equal(firstInputs.length, 120);

  const firstSig = getMineruContentSignature(blocks);
  const secondSig = computeMineruBlocksContentSignature(blocks);
  assert.equal(firstSig, secondSig);
  assert.match(firstSig, /^blocks:120:/);

  const emptyInputs = getSummaryBlockInputs([]);
  assert.equal(emptyInputs.length, 0);
  assert.equal(getMineruContentSignature([]), '');

  const updatedBlocks = [...blocks, makeBlock(120)];
  const updatedInputs = getSummaryBlockInputs(updatedBlocks);
  assert.notEqual(updatedInputs, firstInputs);
  assert.equal(updatedInputs.length, 121);
});

test('B1-6: resolveQaDirectives uses O(1) blocksByPage lookup / WeakMap page index on 20,000 blocks', () => {
  const blocks = Array.from({ length: 20_000 }, (_, i) => makeBlock(i, Math.floor(i / 20)));
  const blocksByPage = new Map<number, PositionedMineruBlock[]>();
  for (const block of blocks) {
    let list = blocksByPage.get(block.pageIndex);
    if (!list) {
      list = [];
      blocksByPage.set(block.pageIndex, list);
    }
    list.push(block);
  }

  const startedAt = performance.now();
  const resolved = resolveQaDirectives({
    input: 'Summarize @page 500-504',
    blocks,
    blocksByPage,
    paperWorkspaceId: 'native-library:book-1100',
  });
  const elapsedMs = performance.now() - startedAt;

  assert.equal(resolved.summaryLabels.length, 5);
  assert.match(resolved.injectedContext, /Direct Context: Page 500/);
  assert.match(resolved.injectedContext, /Direct Context: Page 504/);
  assert.ok(elapsedMs < 200, `Expected O(1) page directive resolution to finish quickly, took ${elapsedMs.toFixed(1)}ms`);

  // Without explicit blocksByPage, WeakMap caches the page index on first call and reuses it on repeat calls.
  const second = resolveQaDirectives({
    input: 'Check @page 999',
    blocks,
    paperWorkspaceId: 'native-library:book-1100',
  });
  assert.match(second.injectedContext, /Direct Context: Page 999/);
});

test('B3-2: pdfjsBlockRepair coalesces onPatchUpdate using batch size 50 and scans without JSON.stringify', async () => {
  const bundle = await build({
    bundle: true,
    entryPoints: ['src/features/reader/pdfjsBlockRepair.ts'],
    format: 'esm',
    platform: 'node',
    write: false,
    logLevel: 'silent',
    plugins: [{
      name: 'stub-pdfjs-dist',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^pdfjs-dist$/ }, (args) => ({ path: args.path, namespace: 'stub' }));
        pluginBuild.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: 'export function getDocument() { throw new Error("not used"); }',
          loader: 'js',
        }));
      },
    }],
  });
  const mod = await import(
    `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text, 'utf8').toString('base64')}`
  ) as typeof import('../src/features/reader/pdfjsBlockRepair.ts');

  assert.equal(mod.DEFAULT_PDFJS_REPAIR_PATCH_BATCH_SIZE, 50);

  // Verify zero JSON.stringify calls during repair candidate scanning.
  const originalStringify = JSON.stringify;
  let stringifyCallsDuringScan = 0;
  JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
    stringifyCallsDuringScan += 1;
    return originalStringify(...args);
  }) as typeof JSON.stringify;
  try {
    const cleanPages: MineruPage[] = Array.from({ length: 100 }, (_, i) => [
      { type: 'paragraph', bbox: [0, 0, 1000, 1000], content: { text: `Clean page ${i + 1}` } },
    ]);
    assert.equal(mod.pagesHaveRepairableReplacement(cleanPages), false);
    assert.equal(stringifyCallsDuringScan, 0, 'garble scanning must not call JSON.stringify');
  } finally {
    JSON.stringify = originalStringify;
  }

  // 60 garbled pages -> with default batch size 50, onPatchUpdate fires at page 50 and final flush at page 60 (2 times, not 6).
  const pages: MineruPage[] = Array.from({ length: 60 }, (_, idx) => [
    {
      type: 'paragraph',
      bbox: [0, 0, 1000, 1000],
      content: { text: `page${idx + 1} left \uFFFD right` },
    },
  ]);
  const patchUpdateSizes: number[] = [];
  const mockDoc = {
    async getPage(pageNumber: number) {
      return {
        getViewport: () => ({ width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] }),
        async getTextContent() {
          return {
            items: [{
              str: `page${pageNumber} left 𝑐 right`,
              transform: [12, 0, 0, 12, 100, 700],
              width: 120,
              hasEOL: false,
            }],
          };
        },
        cleanup() {},
      };
    },
  };

  const result = await mod.repairMineruPagesWithPdfJs({
    pages,
    pdfDocument: mockDoc as never,
    sourceSignature: 'sig-60',
    pdfFingerprint: 'fp-60',
    onPatchUpdate: (partial) => {
      patchUpdateSizes.push(Object.keys(partial.blocks).length);
    },
  });

  assert.ok(result);
  assert.equal(Object.keys(result.blocks).length, 60);
  assert.deepEqual(
    patchUpdateSizes,
    [50, 60],
    '60 repaired pages should coalesce into 2 patch updates (at 50 and 60) instead of 6',
  );
});

test('B1-3 / B1-5 / B1-6 / B2-5 / B3-1: useReaderDocument streams first segment, skips eager summary & garble repair, debounces history save, tracks memory estimate, and cleans hover + asset cache on unmount', async () => {
  const control = {
    summaryBuildCalls: 0,
    saveHistoryCalls: [] as Array<{ workspaceId: string; lastActiveBlockId: string | null }>,
    readRepairPatchCalls: 0,
    clearedAssetDirs: [] as string[],
    memoryReports: [] as Array<{ tabId: string; bytes: number }>,
    loadSavedMineruArgs: null as null | {
      hasOutlineCallback: boolean;
      hasSegmentCallback: boolean;
    },
    savedMineruResult: null as null | {
      pages: MineruPage[];
      blocks: PositionedMineruBlock[];
      outlineIndex: Array<{ blockId: string; pageIndex: number; level: number | null; title: string }>;
      hasReplacementChar: boolean;
      path: string;
      message: string;
    },
  };
  (globalThis as unknown as Record<string, unknown>).__longBookDocCtrl = control;

  const bundle = await build({
    entryPoints: ['src/features/reader/hooks/useReaderDocument.ts'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['react', 'react-dom', 'react-dom/*'],
    write: false,
    logLevel: 'silent',
    plugins: [{
      name: 'long-book-doc-stubs',
      setup(builder) {
        builder.onResolve({ filter: /useLibraryReadingTracking/ }, () => ({ path: 'track', namespace: 's' }));
        builder.onResolve({ filter: /services\/desktop/ }, () => ({ path: 'desktop', namespace: 's' }));
        builder.onResolve({ filter: /mineruParseWorker/ }, () => ({ path: 'worker', namespace: 's' }));
        builder.onResolve({ filter: /pdfjsBlockRepair(?:\.ts)?$/ }, () => ({ path: 'repair', namespace: 's' }));
        builder.onResolve({ filter: /pdfHealthProbe/ }, () => ({ path: 'probe', namespace: 's' }));
        builder.onResolve({ filter: /mineruOcrFallback/ }, () => ({ path: 'ocr', namespace: 's' }));
        builder.onResolve({ filter: /libraryRagIndexing/ }, () => ({ path: 'ragIdx', namespace: 's' }));
        builder.onResolve({ filter: /services\/rag(?:\.ts)?$/ }, () => ({ path: 'rag', namespace: 's' }));
        builder.onResolve({ filter: /services\/retainPdf/ }, () => ({ path: 'retain', namespace: 's' }));
        builder.onResolve({ filter: /services\/summarySource/ }, () => ({ path: 'summarySource', namespace: 's' }));
        builder.onResolve({ filter: /services\/zotero/ }, () => ({ path: 'zotero', namespace: 's' }));
        builder.onResolve({ filter: /utils\/paperHistory/ }, () => ({ path: 'history', namespace: 's' }));
        builder.onResolve({ filter: /useDocumentTranslation/ }, () => ({ path: 'trans', namespace: 's' }));
        builder.onResolve({ filter: /useBlockReparseOverrides/ }, () => ({ path: 'reparse', namespace: 's' }));
        builder.onResolve({ filter: /documentReaderCache/ }, () => ({ path: 'cache', namespace: 's' }));
        builder.onResolve({ filter: /readerLibraryPreview/ }, () => ({ path: 'libPrev', namespace: 's' }));

        builder.onLoad({ filter: /.*/, namespace: 's' }, (args) => {
          switch (args.path) {
            case 'track':
              return { loader: 'js', contents: 'export const useLibraryReadingTracking = () => () => {};' };
            case 'desktop':
              return {
                loader: 'js',
                contents: `
                  export const downloadRemoteFileToPath = async () => {};
                  export const finishMineruCacheReparse = async () => {};
                  export const loadPdfBinary = async () => null;
                  export const listLocalDirectoryFiles = async () => [];
                  export const localPathExists = async () => true;
                  export const prepareMineruReparse = async () => {};
                  export const readLocalBinaryFile = async () => new Uint8Array();
                  export const readLocalTextFile = async () => '';
                  export const readLocalTextFileIfExists = async () => null;
                  export const readMineruRepairPatch = async () => {
                    globalThis.__longBookDocCtrl.readRepairPatchCalls += 1;
                    return null;
                  };
                  export const writeMineruRepairPatch = async () => {};
                  export const repairMineruCacheImages = async () => {};
                  export const selectLocalMineruJsonPath = async () => null;
                `,
              };
            case 'worker':
              return { loader: 'js', contents: 'export const parseMineruPagesOffThread = async () => [];' };
            case 'repair':
              return { loader: 'js', contents: 'export const repairMineruPagesWithPdfJs = async () => null;' };
            case 'probe':
              return { loader: 'js', contents: 'export const probePdfForMineruParse = async () => null;' };
            case 'ocr':
              return {
                loader: 'js',
                contents: `
                  export const PARSE_ENGINE_LABEL = 'MinerU';
                  export const buildMineruCacheWritePayload = () => ({});
                  export const getMissingMineruCredentialMessage = () => '';
                  export const runDocumentParseWithFallback = async () => { throw new Error('unused'); };
                `,
              };
            case 'ragIdx':
              return { loader: 'js', contents: 'export const scheduleLibraryItemRagIndexing = async () => {};' };
            case 'rag':
              return { loader: 'js', contents: 'export const setActiveReadingPriorityHint = () => {};' };
            case 'retain':
              return { loader: 'js', contents: 'export const startRetainPdfTranslationOnce = async () => {};' };
            case 'summarySource':
              return {
                loader: 'js',
                contents: `
                  export function buildSummaryBlockInputs(blocks) {
                    globalThis.__longBookDocCtrl.summaryBuildCalls += 1;
                    return blocks.map((b) => ({ blockId: b.blockId, blockType: b.type, pageIndex: b.pageIndex, text: 'x' }));
                  }
                  export const extractPdfTextByPdfJs = async () => '';
                `,
              };
            case 'zotero':
              return { loader: 'js', contents: 'export const buildZoteroAttachmentPdfUrl = () => ""; export const lookupZoteroKey = async () => ({ userId: "" });' };
            case 'history':
              return {
                loader: 'js',
                contents: `
                  export const isQaSessionsMigratedToSqlite = () => true;
                  export const loadPaperHistory = () => null;
                  export const PAPER_READING_HEATMAP_UPDATED_EVENT = 'paperquay:reading-heatmap-updated';
                  export function savePaperHistory(record) {
                    globalThis.__longBookDocCtrl.saveHistoryCalls.push({
                      workspaceId: record.workspaceId,
                      lastActiveBlockId: record.lastActiveBlockId,
                    });
                  }
                `,
              };
            case 'trans':
              return {
                loader: 'js',
                contents: `
                  export const useDocumentTranslation = () => ({
                    applySelectedExcerptTranslation: () => {},
                    blockTranslations: {},
                    handleCancelDocumentTranslation: () => {},
                    handleClearTranslations: () => {},
                    handleRetranslateBlock: async () => {},
                    handleRetranslateBlocks: async () => {},
                    handleTranslateDocument: async () => {},
                    handleTranslateSelectedExcerpt: async () => {},
                    resetDocumentTranslationState: () => {},
                    resetSelectedExcerptTranslationState: () => {},
                    selectedExcerptError: '',
                    selectedExcerptTranslating: false,
                    selectedExcerptTranslation: '',
                    translatedCount: 0,
                    translating: false,
                    translationCancelling: false,
                    translationProgressCompleted: 0,
                    translationProgressTotal: 0,
                  });
                `,
              };
            case 'reparse':
              return {
                loader: 'js',
                contents: `
                  export const useBlockReparseOverrides = (opts) => ({
                    edits: {}, editCount: 0, staleCount: 0, hiddenBlockIds: new Set(), overrides: {},
                    effectiveBlocks: Array.isArray(opts?.blocks) ? opts.blocks : [], storageReady: true, storageError: '',
                    getOverrideMarkdown: () => undefined,
                    saveOverride: async () => {}, restoreBlock: async () => {}, restoreAll: async () => {}, deleteBlock: async () => {},
                  });
                `,
              };
            case 'cache':
              return {
                loader: 'js',
                contents: `
                  export async function loadSavedMineruPages(opts) {
                    const ctrl = globalThis.__longBookDocCtrl;
                    ctrl.loadSavedMineruArgs = {
                      hasOutlineCallback: typeof opts.onOutlineIndex === 'function',
                      hasSegmentCallback: typeof opts.onSegment === 'function',
                    };
                    const res = ctrl.savedMineruResult;
                    if (!res) return null;
                    opts.onOutlineIndex?.(res.outlineIndex, { pageCount: res.pages.length, blockCount: res.blocks.length, hasReplacementChar: res.hasReplacementChar });
                    opts.onSegment?.(res.pages.slice(0, 1), {
                      segmentIndex: 0,
                      totalSegments: 2,
                      done: false,
                      allPagesSoFar: res.pages.slice(0, 1),
                      blocks: res.blocks.slice(0, 2),
                      allBlocksSoFar: res.blocks.slice(0, 2),
                      hasReplacementChar: res.hasReplacementChar,
                    });
                    return res;
                  }
                  export const resolveSavedPdfPath = async () => null;
                `,
              };
            default:
              return { loader: 'js', contents: 'export const writeMineruParseCache = async () => null;' };
          }
        });
      },
    }],
  });

  const mod = { exports: {} as Record<string, unknown> };
  new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(mod, mod.exports, require);
  const useReaderDocument = mod.exports.useReaderDocument as (state: Record<string, unknown>) => Record<string, unknown>;

  const pages: MineruPage[] = [
    [
      { type: 'title', content: { text: 'Chapter 1' } },
      { type: 'paragraph', content: { text: 'Paragraph 1 body' } },
    ],
    [
      { type: 'paragraph', content: { text: 'Paragraph 2 body' } },
    ],
  ];
  const workerBlocks: PositionedMineruBlock[] = [
    { blockId: 'page-1-block-1', pageIndex: 0, blockIndex: 0, type: 'title', content: { text: 'Chapter 1' } },
    { blockId: 'page-1-block-2', pageIndex: 0, blockIndex: 1, type: 'paragraph', content: { text: 'Paragraph 1 body' } },
    { blockId: 'page-2-block-1', pageIndex: 1, blockIndex: 0, type: 'paragraph', content: { text: 'Paragraph 2 body' } },
  ];
  control.savedMineruResult = {
    pages,
    blocks: workerBlocks,
    outlineIndex: [{ blockId: 'page-1-block-1', pageIndex: 0, level: 1, title: 'Chapter 1' }],
    hasReplacementChar: false,
    path: 'C:/cache/book-1100/content_list_v2.json',
    message: 'Restored',
  };

  const docItem = makeWorkspaceItem();
  const noop = () => {};
  let latestApi: Record<string, unknown> | null = null;
  let capturedBlocks: PositionedMineruBlock[] = [];
  const resizeSession = createPaneResizeSession();

  function DocSessionHarness({ tabId, mineruPathOverride }: { tabId: string; mineruPathOverride?: string }) {
    const [currentDocument, setCurrentDocument] = React.useState(docItem);
    const [pdfSource, setPdfSource] = React.useState({ kind: 'local-path', path: docItem.localPdfPath });
    const [pdfPath, setPdfPath] = React.useState(docItem.localPdfPath);
    const [mineruPages, setMineruPages] = React.useState([] as MineruPage[]);
    const [flatBlocks, setFlatBlocks] = React.useState([] as PositionedMineruBlock[]);
    const [mineruPath, setMineruPath] = React.useState(mineruPathOverride ?? '');
    const [activeBlockId, setActiveBlockId] = React.useState(null as string | null);

    const documentOpenGenerationRef = React.useRef(createDocumentOpenGeneration());
    const forceSaveCurrentPaperHistoryRef = React.useRef(() => undefined);
    const pdfScrollPositionsRef = React.useRef({});
    const pdfReadingHeatmapsRef = React.useRef({});
    const qaHistoryReadyWorkspaceRef = React.useRef(docItem.workspaceId);
    const clearCurrentTabHover = React.useCallback(() => clearTabHover(tabId), [tabId]);
    const setHoveredBlockId = React.useCallback((next: string | null) => setHoveredBlock(tabId, next), [tabId]);
    const clearMineruAssetCache = React.useCallback((dir?: string) => {
      if (dir) control.clearedAssetDirs.push(dir);
    }, []);
    const onMemoryEstimateChange = React.useCallback((id: string, bytes: number) => {
      control.memoryReports.push({ tabId: id, bytes });
    }, []);
    const trackedSetFlatBlocks = React.useCallback((next: PositionedMineruBlock[]) => {
      capturedBlocks = next;
      setFlatBlocks(next);
    }, []);

    latestApi = useReaderDocument({
      tabId,
      activeBlockId,
      annotations: [],
      autoSummarySourceKeyRef: { current: '' },
      autoTranslatedSelectionKeyRef: { current: '' },
      cachedSummaryAttemptKeyRef: { current: '' },
      cachedSummaryRequestIdRef: { current: 0 },
      clearCurrentTabHover,
      clearMineruAssetCache,
      currentDocument,
      document: docItem,
      documentOpenGenerationRef,
      embeddingApiKey: '',
      flatBlocks,
      forceSaveCurrentPaperHistoryRef,
      isActive: true,
      l: (zh: string) => zh,
      lRef: { current: (zh: string) => zh },
      lastCapturedSelectionRef: { current: null },
      latestPaneWidthRatioRef: { current: 0.5 },
      layoutRef: { current: null },
      libraryOperation: null,
      mineruApiToken: '',
      mineruOutlineIndex: null,
      mineruPages,
      mineruPath,
      onAttachTranslatedPdf: undefined,
      onDocumentResolved: noop,
      onLibraryPreviewSync: noop,
      onMemoryEstimateChange,
      onOpenPreferences: noop,
      onZoteroUserIdChange: noop,
      paperOpenedAtRef: { current: Date.now() },
      paperSummary: null,
      paperSummarySourceKey: '',
      pdfData: null,
      pdfDocumentErrorSnapshot: null,
      pdfPageCountSnapshot: { sourceKey: `local:${docItem.localPdfPath}`, data: null, count: 1100 },
      pdfPath,
      pdfReadingHeatmapsRef,
      pdfScrollPositionsRef,
      pdfSource,
      pdfTextCacheRef: { current: { invalidate: noop } },
      pendingHistoryActiveBlockIdRef: { current: null },
      projectPdfFiles: [],
      qaHistoryReadyWorkspaceRef,
      qaSessions: [],
      qaSessionsRef: { current: [] },
      readerLocaleText: (zh: string) => zh,
      readingViewMode: 'dual-pane',
      restoredHistoryRef: { current: docItem.workspaceId },
      selectedExcerpt: null,
      selectedQaPresetId: '',
      selectedQaPresetIdRef: { current: '' },
      selectedQaSessionId: '',
      selectedQaSessionIdRef: { current: '' },
      selectionTranslationModelPreset: null,
      setActiveBlockId,
      setActivePdfHighlight: noop,
      setAnnotations: noop,
      setAttachTranslatedPdfBusy: noop,
      setBlockScrollSignal: noop,
      setCapturingScreenshot: noop,
      setCurrentDocument,
      setError: noop,
      setFlatBlocks: trackedSetFlatBlocks,
      setHoveredBlockId,
      setIsDraggingSplitter: noop,
      setLeftPaneWidthRatio: noop,
      setLibraryOperation: noop,
      setLoading: noop,
      setMineruOutlineIndex: noop,
      setMineruPages,
      setMineruPath,
      setPaperSummary: noop,
      setPaperSummaryError: noop,
      setPaperSummaryLoading: noop,
      setPaperSummarySourceKey: noop,
      setPdfData: noop,
      setPdfHighlightSignal: noop,
      setPdfOpenFailed: noop,
      setPdfPath,
      setPdfSource,
      setProjectPdfFiles: noop,
      setReadingViewMode: noop,
      setRestoringDocumentBlocks: noop,
      setSelectedAnnotationId: noop,
      setSelectedExcerpt: noop,
      setStatusMessage: noop,
      setSummaryCacheLoading: noop,
      setWorkspaceStage: noop,
      setZoteroRelatedNotes: noop,
      setZoteroRelatedNotesError: noop,
      setZoteroRelatedNotesLoading: noop,
      settings: {
        autoLoadSiblingJson: false,
        mineruCacheDir: 'C:/cache',
        remotePdfDownloadDir: '',
      },
      startSplitResize: resizeSession,
      translationModelPreset: null,
      translationSnapshot: null,
      updateLibraryOperation: noop,
      workspaceStage: 'reading',
      zoteroApiKey: '',
      zoteroUserId: '',
    });
    return null;
  }

  const container1 = document.createElement('div');
  const container2 = document.createElement('div');
  document.body.append(container1, container2);
  const root1 = createRoot(container1);
  const root2 = createRoot(container2);

  try {
    await act(async () => {
      root1.render(React.createElement(DocSessionHarness, { tabId: 'tab-long-1' }));
    });

    // Open document and wait for deferred MinerU hydration.
    await act(async () => {
      await (latestApi!.openWorkspaceDocument as (
        item: WorkspaceItem,
        source: { kind: 'local-path'; path: string },
        status: string,
        stage: string,
      ) => Promise<boolean>)(
        docItem,
        { kind: 'local-path', path: docItem.localPdfPath! },
        'Opening',
        'reading',
      );
      await new Promise((resolve) => setTimeout(resolve, 140));
    });

    // B3-1: streaming callbacks wired & Worker pre-flattened blocks reused by exact reference.
    assert.deepEqual(control.loadSavedMineruArgs, {
      hasOutlineCallback: true,
      hasSegmentCallback: true,
    });
    assert.equal(capturedBlocks, workerBlocks, 'must reuse Worker blocks directly without re-flattening');

    // B1-3: zero eager buildSummaryBlockInputs calls during reading-stage open.
    assert.equal(control.summaryBuildCalls, 0, 'opening in reading stage must NOT compute summaryBlockInputs');
    const lazyInputs = (latestApi!.getSummaryBlockInputs as () => unknown[])();
    assert.equal(lazyInputs.length, 3);
    assert.equal(control.summaryBuildCalls, 1, 'getSummaryBlockInputs computes on first demand');
    (latestApi!.getSummaryBlockInputs as () => unknown[])();
    assert.equal(control.summaryBuildCalls, 1, 'repeat getSummaryBlockInputs hits WeakMap cache');

    // B1-3: hasReplacementChar === false skips triggerBackgroundPdfjsRepair (only 1 readMineruRepairPatch from sidecar check).
    assert.equal(control.readRepairPatchCalls, 1);

    // B2-5: memory estimate reported using estimatePdfDocumentBytes + estimateMineruParseBytes.
    const expectedMinPdfBytes = estimatePdfDocumentBytes({ numPages: 1100 });
    const expectedParseBytes = estimateMineruParseBytes(pages);
    const lastReport = control.memoryReports.at(-1);
    assert.ok(lastReport && lastReport.tabId === 'tab-long-1');
    assert.equal(lastReport.bytes, expectedMinPdfBytes + expectedParseBytes);

    // B1-6: debounced history persistence coalesces rapid saves and flushes immediately on flushCurrentPaperHistory.
    control.saveHistoryCalls.length = 0;
    const saveHistory = latestApi!.saveCurrentPaperHistory as () => void;
    const flushHistory = latestApi!.flushCurrentPaperHistory as (force?: boolean) => void;
    for (let i = 0; i < 15; i += 1) {
      saveHistory();
    }
    assert.equal(control.saveHistoryCalls.length, 0, 'rapid saves must be debounced (0 synchronous writes)');
    flushHistory(true);
    assert.equal(control.saveHistoryCalls.length, 1, 'flushCurrentPaperHistory writes immediately once');

    // B1-5: hover state written directly to store, cleared on unmount; ref-counted asset cache clears only when last tab closes.
    setHoveredBlock('tab-long-1', 'page-1-block-2');
    assert.equal(getHoveredBlockId('tab-long-1'), 'page-1-block-2');
    control.clearedAssetDirs.length = 0;

    await act(async () => {
      root2.render(React.createElement(DocSessionHarness, {
        tabId: 'tab-long-2',
        mineruPathOverride: 'C:/cache/book-1100/content_list_v2.json',
      }));
    });
    assert.equal(control.clearedAssetDirs.length, 0);

    // Unmount first tab: hover cleared for tab-long-1, but shared asset cache dir NOT yet cleared because tab-long-2 holds it.
    await act(async () => {
      root1.unmount();
    });
    assert.equal(getHoveredBlockId('tab-long-1'), null, 'unmounting tab must clear its hover store entry');
    assert.equal(control.clearedAssetDirs.length, 0, 'shared cache dir must not be cleared while another tab references it');

    // Unmount second (last) tab: now clearMineruAssetCache(dir) fires!
    await act(async () => {
      root2.unmount();
    });
    assert.deepEqual(control.clearedAssetDirs, ['C:/cache/book-1100']);
  } finally {
    container1.remove();
    container2.remove();
    clearTabHover('tab-long-1');
    clearTabHover('tab-long-2');
  }
});

test('B1-6 / B2-5: useReaderLibraryPreview short-circuits identical sync payloads and skips block loading on allowGenerate: false', async () => {
  const previewCtrl = {
    loadBlocksCalls: 0,
    buildSummaryRequestCalls: 0,
    hasExistingOutputCalls: 0,
    hasExistingOutputResult: true,
    savedSummary: null as { overview: string } | null,
    historySummary: null as { overview: string } | null,
  };
  (globalThis as unknown as Record<string, unknown>).__longBookPreviewCtrl = previewCtrl;

  const bundle = await build({
    stdin: {
      contents: `
        import React from 'react';
        import { useReaderLibraryPreview } from './src/features/reader/useReaderLibraryPreview.ts';
        export function Harness({ item, settings, onApi }) {
          const l = React.useCallback((zh) => zh, []);
          const createPaperTaskState = React.useCallback((kind, status, message, completed = null, total = null) => ({
            kind, status, message, completed, total,
          }), []);
          const allKnownItems = React.useMemo(() => [item], [item]);
          const api = useReaderLibraryPreview({
            activeTabId: 'home',
            allKnownItems,
            createPaperTaskState,
            l,
            selectedLibraryItem: null,
            setError() {},
            setPreferencesOpen() {},
            setPreferredPreferencesSection() {},
            setStatusMessage() {},
            settings,
            summaryModelPreset: null,
          });
          onApi(api);
          return null;
        }
      `,
      resolveDir: process.cwd(),
      loader: 'tsx',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/*'],
    write: false,
    logLevel: 'silent',
    plugins: [{
      name: 'preview-stubs',
      setup(builder) {
        builder.onResolve({ filter: /services\/desktop/ }, () => ({ path: 'desktop', namespace: 'p' }));
        builder.onResolve({ filter: /services\/library/ }, () => ({ path: 'library', namespace: 'p' }));
        builder.onResolve({ filter: /services\/summary(?:\.ts)?$/ }, () => ({ path: 'summary', namespace: 'p' }));
        builder.onResolve({ filter: /utils\/paperHistory/ }, () => ({ path: 'history', namespace: 'p' }));
        builder.onResolve({ filter: /readerLibraryPreview(?:\.ts)?$/ }, () => ({ path: 'rlp', namespace: 'p' }));
        builder.onLoad({ filter: /.*/, namespace: 'p' }, (args) => {
          switch (args.path) {
            case 'desktop':
              return {
                loader: 'js',
                contents: `
                  export const readMineruParseEdits = async () => null;
                  export const listLocalDirectoryFiles = async () => [];
                  export const readLocalTextFileIfExists = async () => null;
                `,
              };
            case 'library':
              return { loader: 'js', contents: 'export const updateLibraryPaper = async () => null;' };
            case 'summary':
              return { loader: 'js', contents: 'export const summarizeDocumentOpenAICompatible = async () => ({ overview: "gen" });' };
            case 'history':
              return {
                loader: 'js',
                contents: `
                  export function loadPaperHistory() {
                    const s = globalThis.__longBookPreviewCtrl.historySummary;
                    return s ? { paperSummary: s, paperSummarySourceKey: 'k1', lastMineruPath: 'C:/cache/c.json' } : null;
                  }
                `,
              };
            default:
              return {
                loader: 'js',
                contents: `
                  export async function loadReaderLibraryPreviewBlocks() {
                    globalThis.__longBookPreviewCtrl.loadBlocksCalls += 1;
                    return { blocks: [], currentPdfName: 'a.pdf', currentJsonName: 'c.json', statusMessage: '' };
                  }
                  export async function buildLibraryPreviewSummaryRequest() {
                    globalThis.__longBookPreviewCtrl.buildSummaryRequestCalls += 1;
                    return { summaryInputs: [], sourceKey: 'k1', legacySourceKeys: [], documentText: '', errorMessage: '' };
                  }
                  export async function readSavedPreviewSummary() {
                    const s = globalThis.__longBookPreviewCtrl.savedSummary;
                    return s ? { summary: s, matchedSourceKey: 'k1' } : null;
                  }
                  export async function hasExistingMineruOutput() {
                    globalThis.__longBookPreviewCtrl.hasExistingOutputCalls += 1;
                    return globalThis.__longBookPreviewCtrl.hasExistingOutputResult;
                  }
                  export const readExistingMineruJson = async () => null;
                  export const writeMineruParseCache = async () => null;
                  export const writePreviewSummaryCache = async () => {};
                `,
              };
          }
        });
      },
    }],
  });

  const mod = { exports: {} as Record<string, unknown> };
  new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(mod, mod.exports, require);
  const Harness = mod.exports.Harness as (props: Record<string, unknown>) => unknown;

  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const item = makeWorkspaceItem({ itemKey: 'long-book-preview', workspaceId: 'native-library:long-book-preview' });
  const settings = {
    mineruCacheDir: 'C:/cache',
    autoLoadSiblingJson: false,
    summarySourceMode: 'mineru-markdown',
    summaryOutputLanguage: 'zh-CN',
    uiLanguage: 'zh-CN',
    translationTargetLanguage: 'Chinese',
  };

  let renderCount = 0;
  let latestApi: {
    handleLibraryPreviewSync: (payload: Record<string, unknown>) => void;
    generateLibraryPreview: (item: WorkspaceItem, force?: boolean, options?: { allowGenerate?: boolean }) => Promise<string>;
    libraryPreviewStates: Record<string, { hasBlocks: boolean; summary: { overview: string } | null }>;
  } | null = null;

  let mineruEvents = 0;
  const onMineruEvent = () => {
    mineruEvents += 1;
  };
  window.addEventListener('paperquay:native-mineru-status-updated', onMineruEvent);

  try {
    await act(async () => {
      root.render(React.createElement(Harness, {
        item,
        settings,
        onApi: (api: typeof latestApi) => {
          renderCount += 1;
          latestApi = api;
        },
      }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    // 1. Passive library click (allowGenerate: false) on a parsed long book MUST NOT call loadReaderLibraryPreviewBlocks or buildLibraryPreviewSummaryRequest.
    let outcome = '';
    await act(async () => {
      outcome = await latestApi!.generateLibraryPreview(item, false, { allowGenerate: false });
    });
    assert.equal(outcome, 'skipped');
    assert.equal(previewCtrl.loadBlocksCalls, 0, 'passive preview must never load 20,000 blocks');
    assert.equal(previewCtrl.buildSummaryRequestCalls, 0, 'passive preview must never build summary inputs');
    assert.equal(latestApi!.libraryPreviewStates[item.workspaceId]?.hasBlocks, true);

    // 2. handleLibraryPreviewSync shallow-equality short-circuit prevents duplicate renders & duplicate events.
    const syncPayload = {
      item,
      hasBlocks: true,
      blockCount: 20_000,
      currentPdfName: 'book-1100.pdf',
      currentJsonName: 'content_list_v2.json',
      statusMessage: 'Loaded 20000 structured blocks',
      sourceKey: 'src-20000',
    };
    const rendersBefore = renderCount;
    const eventsBefore = mineruEvents;
    await act(async () => {
      latestApi!.handleLibraryPreviewSync(syncPayload);
    });
    const rendersAfterFirst = renderCount;
    const eventsAfterFirst = mineruEvents;
    assert.ok(rendersAfterFirst > rendersBefore, 'first distinct sync updates state');

    await act(async () => {
      latestApi!.handleLibraryPreviewSync({ ...syncPayload });
      latestApi!.handleLibraryPreviewSync({ ...syncPayload });
    });
    assert.equal(renderCount, rendersAfterFirst, 'identical sync payloads must short-circuit with 0 re-renders');
    assert.equal(mineruEvents, eventsAfterFirst, 'identical sync payloads must not re-dispatch native-mineru-status-updated');
    void eventsBefore;
  } finally {
    window.removeEventListener('paperquay:native-mineru-status-updated', onMineruEvent);
    await act(async () => root.unmount());
    container.remove();
  }
});

test('B2-5 / B1-5 / B1-6: structural contracts for Reader byte budget, memo wrappers, hover isolation, sidebar decoupling, and perfTrace constants', () => {
  const rootDir = process.cwd();
  const read = (rel: string) => readFileSync(path.join(rootDir, rel), 'utf8');

  // Cross-tab byte budget enforcement (> 256 MB unmounts heavy inactive tab).
  const heavyBytes = Math.ceil(DEFAULT_READER_TOTAL_MEMORY_BUDGET_BYTES * 0.7);
  const mounted = chooseMountedReaderTabIds({
    readerTabIds: ['tab-a', 'tab-b'],
    activeTabId: 'tab-a',
    recentTabIds: ['tab-a', 'tab-b'],
    tabByteEstimates: { 'tab-a': heavyBytes, 'tab-b': heavyBytes },
  });
  assert.deepEqual(mounted, ['tab-a'], 'two heavy tabs exceeding 256 MB budget must keep only active tab mounted');

  // Reader.tsx wires tabByteEstimates, evictPreparedRagDocumentCache, and clearTabHover.
  const readerSrc = read('src/features/reader/Reader.tsx');
  assert.match(readerSrc, /tabByteEstimates/);
  assert.match(readerSrc, /chooseMountedReaderTabIds\([\s\S]*tabByteEstimates/);
  assert.match(readerSrc, /evictPreparedRagDocumentCache\(/);
  assert.match(readerSrc, /clearTabHover\(/);

  // DocumentReaderTab & LiteratureLibraryView are wrapped with React.memo.
  assert.match(read('src/features/reader/DocumentReaderTab.tsx'), /export default memo\(DocumentReaderTab\);/);
  assert.match(read('src/features/literature/LiteratureLibraryView.tsx'), /export default memo\(LiteratureLibraryView\);/);

  // readerTabContext no longer owns hoveredBlockId React useState.
  const tabCtxSrc = read('src/features/reader/hooks/readerTabContext.ts');
  assert.doesNotMatch(tabCtxSrc, /useState<string \| null>\(null\);\s*\/\/.*hover|const \[hoveredBlockId,\s*setHoveredBlockId\]/);
  assert.match(tabCtxSrc, /setHoveredBlock\(tabId,\s*next\)/);

  // ReaderWorkspace passes tabId, blockById, translatedCount and does not bump repairPatchRevision on props.blocks changes.
  const wsSrc = read('src/features/reader/ReaderWorkspace.tsx');
  assert.match(wsSrc, /<PdfViewer[\s\S]*tabId=\{tabId\}[\s\S]*blockById=\{effectiveBlockById\}/);
  assert.match(wsSrc, /<BlockViewer[\s\S]*tabId=\{tabId\}[\s\S]*blockById=\{effectiveBlockById\}[\s\S]*translatedCount=\{translatedCount\}/);
  assert.doesNotMatch(wsSrc, /prevRepairBlocksRef/);

  // useReaderQa strips transient statusMessage from assistantSidebarProps.
  const qaSrc = read('src/features/reader/hooks/useReaderQa.ts');
  assert.match(qaSrc, /sidebarStatusMessage/);
  assert.doesNotMatch(qaSrc, /statusMessage,\s*\n\s*tabId/);

  // perfTrace exports required long-book trace constants and span helper.
  assert.equal(PERF_TRACE_NAMES.MINERU_HYDRATE_TOTAL, 'mineru.hydrate.total');
  assert.equal(PERF_TRACE_NAMES.VIRTUAL_WINDOW_RESOLVE, 'virtualWindow.resolve');
  assert.equal(PERF_TRACE_NAMES.PARSE_EDITS_RESOLVE, 'parseEdits.resolve');
  assert.equal(PERF_TRACE_NAMES.TRANSLATION_CACHE_FLUSH, 'translationCache.flush');
  perfMark('test-start');
  assert.equal(typeof perfMeasure('test-end', 'test-start'), 'number');
  assert.equal(perfMeasureSpan('span-test', () => 42), 42);
});
