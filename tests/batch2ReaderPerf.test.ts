import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

import type { PositionedMineruBlock } from '../src/types/reader.ts';

test.after(stopEsbuild);

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
});
test.after(() => dom.window.close());

if (typeof dom.window.PointerEvent === 'undefined') {
  class PolyfillPointerEvent extends dom.window.MouseEvent {
    pointerId: number;
    buttons: number;
    constructor(type: string, init: Record<string, unknown> = {}) {
      super(type, init);
      this.pointerId = Number(init.pointerId ?? 1);
      this.buttons = Number(init.buttons ?? 0);
    }
  }
  (dom.window as unknown as Record<string, unknown>).PointerEvent = PolyfillPointerEvent;
}

for (const name of [
  'window', 'document', 'navigator', 'Node', 'Element', 'HTMLElement', 'HTMLDivElement',
  'Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent', 'PointerEvent', 'FocusEvent',
  'MutationObserver', 'getComputedStyle', 'localStorage', 'requestAnimationFrame', 'cancelAnimationFrame',
]) {
  if (name in dom.window) {
    Object.defineProperty(globalThis, name, {
      value: (dom.window as unknown as Record<string, unknown>)[name],
      configurable: true,
      writable: true,
    });
  }
}

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  callback: ResizeObserverCallback;
  targets = new Set<Element>();
  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    FakeResizeObserver.instances.push(this);
  }
  observe(target: Element) {
    this.targets.add(target);
  }
  unobserve(target: Element) {
    this.targets.delete(target);
  }
  disconnect() {
    this.targets.clear();
  }
  trigger(entries: ResizeObserverEntry[] = []) {
    this.callback(entries, this as unknown as ResizeObserver);
  }
}

(globalThis as unknown as Record<string, unknown>).ResizeObserver = FakeResizeObserver;
(dom.window as unknown as Record<string, unknown>).ResizeObserver = FakeResizeObserver;
(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const React = require('react');
const { act } = React;
const { createRoot } = require('react-dom/client');

const LUCIDE_ICON_NAMES = [
  'AlertCircle', 'AlertTriangle', 'ArrowDown', 'BookCopy', 'BookOpen', 'Bot', 'Check',
  'CheckSquare', 'ChevronDown', 'ChevronRight', 'Columns2', 'Copy', 'Crosshair', 'Download',
  'Expand', 'FileJson2', 'FilePlus2', 'FileText', 'Filter', 'GitBranch', 'HeartPulse',
  'ImageIcon', 'Info', 'Languages', 'Layers', 'Link2', 'Loader2', 'Maximize2',
  'MessageSquare', 'Minus', 'MoreHorizontal', 'Network', 'Pencil', 'Plus', 'RefreshCw',
  'RotateCcw', 'Scan', 'Search', 'SlidersHorizontal', 'Sparkles', 'Square', 'StickyNote',
  'Table2', 'Trash2', 'Type', 'Unlink2', 'X', 'ZoomIn', 'ZoomOut',
];

async function loadBundledModule(
  entryPoint: string,
  extraFixtures: Record<string, string> = {},
): Promise<Record<string, any>> {
  const fixtures: Record<string, string> = {
    uiLanguage: `
      const localeText = (zh, en) => (globalThis.__pqTestLocale === 'en-US' ? en : zh);
      export const useAppLocale = () => globalThis.__pqTestLocale || 'zh-CN';
      export const useLocaleText = () => localeText;
    `,
    'lucide-react': LUCIDE_ICON_NAMES
      .map((name) => `export const ${name} = () => null;`)
      .join('\n'),
    ...extraFixtures,
  };

  const result = await build({
    entryPoints: [entryPoint],
    absWorkingDir: repoRoot,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    external: ['react', 'react/*', 'react-dom', 'react-dom/*', 'zustand', 'zustand/*'],
    loader: { '.css': 'empty' },
    write: false,
    logLevel: 'silent',
    plugins: [{
      name: 'batch2-reader-perf-fixtures',
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, (args) => {
          if (!args.importer) return undefined;
          if (args.path === 'lucide-react') {
            return { path: 'lucide-react', namespace: 'b2-fixture' };
          }
          if (args.path.endsWith('.css')) {
            return { path: args.path, namespace: 'b2-css' };
          }
          const name = args.path.replace(/\.(?:tsx?|jsx?)$/, '').split('/').at(-1) ?? '';
          if (args.path.includes('platform/electron/core') && Object.prototype.hasOwnProperty.call(fixtures, 'platform/electron/core')) {
            return { path: 'platform/electron/core', namespace: 'b2-fixture' };
          }
          if (Object.prototype.hasOwnProperty.call(fixtures, name)) {
            return { path: name, namespace: 'b2-fixture' };
          }
          return undefined;
        });
        builder.onLoad({ filter: /.*/, namespace: 'b2-css' }, () => ({
          contents: '',
          loader: 'js',
        }));
        builder.onLoad({ filter: /.*/, namespace: 'b2-fixture' }, (args) => ({
          contents: fixtures[args.path],
          loader: 'js',
        }));
      },
    }],
  });

  const compiled = { exports: {} as Record<string, any> };
  new Function('require', 'module', 'exports', result.outputFiles[0].text)(
    require,
    compiled,
    compiled.exports,
  );
  return compiled.exports;
}

async function mountComponent(Component: any, props: Record<string, unknown> = {}) {
  const container = dom.window.document.createElement('div');
  dom.window.document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(React.createElement(Component, props));
  });
  return {
    container,
    async render(nextProps: Record<string, unknown>) {
      await act(async () => {
        root.render(React.createElement(Component, nextProps));
      });
    },
    async unmount() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

// ============================================================================
// RDR-04: Single Resize/Measure coordinator, no flushSync, GPU translate3d guide,
//         120ms debounced PDF full redraw, stabilized DocumentReaderTab callbacks
// ============================================================================

test('RDR-04: blockViewerContent uses 1 single RESIZE_END_EVENT listener across N equations and batches reads on Frame 2', async () => {
  const { buildRenderableBlocks } = await loadBundledModule('src/services/mineru.ts');
  const { BlockItem, getBlockContentResizeCoordinatorStats } = await loadBundledModule(
    'src/features/blocks/blockViewerContent.tsx',
    {
      assets: 'export const loadMineruAssetDataUrl = async () => "";',
      pdfBlockCrop: 'export const usePdfBlockCrop = () => ({ dataUrl: null, loading: false, error: null });',
    },
  );

  // Confirm BlockViewer.tsx no longer imports or calls flushSync.
  const blockViewerSource = readFileSync(
    path.join(repoRoot, 'src/features/blocks/BlockViewer.tsx'),
    'utf8',
  );
  assert.equal(/\bflushSync\s*\(/.test(blockViewerSource), false, 'BlockViewer.tsx must not call flushSync');
  assert.equal(/import\s+\{[^}]*flushSync[^}]*\}\s+from\s+['"]react-dom['"]/.test(blockViewerSource), false, 'BlockViewer.tsx must not import flushSync');

  // Intercept window.addEventListener('pq-resize-end') to verify listener count === 1 for N=10 equations.
  let resizeEndAddCount = 0;
  let resizeEndRemoveCount = 0;
  const origAdd = dom.window.addEventListener.bind(dom.window);
  const origRemove = dom.window.removeEventListener.bind(dom.window);
  dom.window.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
    if (type === 'pq-resize-end') resizeEndAddCount += 1;
    return origAdd(type, listener, opts);
  }) as typeof dom.window.addEventListener;
  dom.window.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, opts?: boolean | EventListenerOptions) => {
    if (type === 'pq-resize-end') resizeEndRemoveCount += 1;
    return origRemove(type, listener, opts);
  }) as typeof dom.window.removeEventListener;

  const rafQueue: Array<{ id: number; cb: FrameRequestCallback }> = [];
  let nextRafId = 1;
  const origRaf = dom.window.requestAnimationFrame;
  const origCancelRaf = dom.window.cancelAnimationFrame;
  dom.window.requestAnimationFrame = (cb: FrameRequestCallback) => {
    const id = nextRafId++;
    rafQueue.push({ id, cb });
    return id;
  };
  dom.window.cancelAnimationFrame = (id: number) => {
    const idx = rafQueue.findIndex((entry) => entry.id === id);
    if (idx >= 0) rafQueue.splice(idx, 1);
  };
  globalThis.requestAnimationFrame = dom.window.requestAnimationFrame;
  globalThis.cancelAnimationFrame = dom.window.cancelAnimationFrame;

  const flushOneFrame = async () => {
    const batch = rafQueue.splice(0, rafQueue.length);
    await act(async () => {
      for (const entry of batch) entry.cb(16);
    });
  };

  let tagReads = 0;
  const origGetRect = dom.window.Element.prototype.getBoundingClientRect;
  dom.window.Element.prototype.getBoundingClientRect = function getBoundingClientRect() {
    if (this.classList?.contains('tag') && this.closest?.('.katex-display')) {
      tagReads += 1;
    }
    return origGetRect.call(this);
  };

  const equations: PositionedMineruBlock[] = Array.from({ length: 10 }, (_, idx) => ({
    blockId: `eq-${idx}`,
    pageIndex: 0,
    blockIndex: idx,
    type: 'equation',
    bbox: [0, idx * 40, 500, idx * 40 + 30],
    content: `a_${idx} = b_${idx} + c_${idx}\\tag{${idx + 1}}`,
  }));
  const renderables = buildRenderableBlocks(equations, 'cloud:multi-eq-fixture');
  const stableNoop = () => {};
  const stableRegister = () => {};
  const stableMulti = () => false;

  function MultiEquationHarness() {
    return React.createElement(
      'div',
      null,
      renderables.map((renderable: unknown, idx: number) =>
        React.createElement(BlockItem, {
          key: `eq-${idx}`,
          renderable,
          active: false,
          hovered: false,
          flashing: false,
          multiSelectMode: false,
          selectedOrder: null,
          onMultiSelectBlock: stableMulti,
          scale: 1,
          showBlockMeta: false,
          compactMode: false,
          readerFontFamily: 'sans',
          translationDisplayMode: 'original',
          onClick: stableNoop,
          registerRef: stableRegister,
        }),
      ),
    );
  }

  FakeResizeObserver.instances = [];
  const view = await mountComponent(MultiEquationHarness);
  try {
    const stats = getBlockContentResizeCoordinatorStats();
    assert.equal(stats.listenerCount, 1, 'coordinator registers exactly 1 window listener');
    assert.equal(stats.taskCount, 20, '10 equations × (overflow + tag) share the single coordinator');
    assert.equal(resizeEndAddCount, 1, 'window.addEventListener("pq-resize-end") called ONCE for 10 equations');

    // Trigger resize observations while pane resize is active.
    const readsBeforeResize = tagReads;
    dom.window.document.body.classList.add('pq-resizing');
    for (const obs of FakeResizeObserver.instances) {
      obs.trigger();
    }
    assert.equal(tagReads, readsBeforeResize, 'zero tag reads while resizing');

    // Release -> Frame 1 must NOT measure yet; Frame 2 executes the batched read-then-write pass.
    dom.window.document.body.classList.remove('pq-resizing');
    dom.window.dispatchEvent(new dom.window.Event('pq-resize-end'));
    await flushOneFrame(); // Frame 1
    assert.equal(tagReads, readsBeforeResize, 'Frame 1 defers block measurements to Frame 2');
    await flushOneFrame(); // Frame 2
    assert.ok(tagReads >= readsBeforeResize + 10, 'Frame 2 measures all 10 equation tags in one batch');
  } finally {
    await view.unmount();
    dom.window.addEventListener = origAdd;
    dom.window.removeEventListener = origRemove;
    dom.window.requestAnimationFrame = origRaf;
    dom.window.cancelAnimationFrame = origCancelRaf;
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancelRaf;
    dom.window.Element.prototype.getBoundingClientRect = origGetRect;
  }

  assert.equal(getBlockContentResizeCoordinatorStats().listenerCount, 0, 'listener removed when all blocks unmount');
  assert.equal(resizeEndRemoveCount, 1, 'single listener removed cleanly on unmount');
});

test('RDR-04: usePdfBlockOverlay previews CSS scale on Frame 1 and debounces full PDF.js redraw by 120ms', async () => {
  const { usePdfBlockOverlay, PDF_RESIZE_COMMIT_DEBOUNCE_MS } = await loadBundledModule(
    'src/features/pdf/hooks/usePdfBlockOverlay.tsx',
    {
      pdfBlockCrop: 'export const getPdfBlockCropDataUrl = async () => "";',
      usePdfDocumentLifecycle: 'export const resolveOverlayOriginalPage = (pageSize, rendered) => pageSize || rendered;',
    },
  );
  assert.equal(PDF_RESIZE_COMMIT_DEBOUNCE_MS, 120);

  const containerEl = dom.window.document.createElement('div');
  const viewerEl = dom.window.document.createElement('div');
  const pageEl = dom.window.document.createElement('div');
  pageEl.className = 'page';
  pageEl.dataset.pageNumber = '1';
  viewerEl.appendChild(pageEl);
  containerEl.appendChild(viewerEl);
  dom.window.document.body.appendChild(containerEl);

  let containerWidth = 700;
  Object.defineProperty(containerEl, 'clientWidth', { configurable: true, get: () => containerWidth });
  Object.defineProperty(containerEl, 'clientHeight', { configurable: true, get: () => 900 });
  Object.defineProperty(pageEl, 'offsetWidth', { configurable: true, get: () => 680 });
  Object.defineProperty(pageEl, 'offsetHeight', { configurable: true, get: () => 880 });

  let pdfUpdateCalls = 0;
  const fakePdfViewer = {
    currentScaleValue: 'page-width',
    currentScale: 1.0,
    currentPageNumber: 1,
    update() {
      pdfUpdateCalls += 1;
    },
  };

  const activeRef = { current: true };
  const editorToolRef = { current: 'none' as const };
  const pdfViewerRef = { current: fakePdfViewer };
  const pendingBlockSelectTimerRef = { current: null as number | null };
  const retrySavedScrollRestoreRef = { current: () => {} };
  const containerRef = { current: containerEl };
  const viewerRef = { current: viewerEl };
  const stableBlocks: PositionedMineruBlock[] = [];
  const stableAnnotations: unknown[] = [];
  const stablePageSizes = { 0: { width: 600, height: 800 } };
  const stableNoop = () => {};
  const stableResolveOriginal = () => ({ width: 600, height: 800 });
  const l = (zh: string) => zh;

  function OverlayHarness() {
    usePdfBlockOverlay({
      active: true,
      activeBlockId: null,
      activeHighlight: null,
      activeRef,
      annotations: stableAnnotations,
      blockClickOpensQuickActions: false,
      blocks: stableBlocks,
      clearPendingBlockSelect: stableNoop,
      containerRef,
      currentPage: 1,
      documentInit: null,
      editorToolRef,
      hoveredBlockId: null,
      l,
      onBlockHover: stableNoop,
      onBlockSelect: stableNoop,
      pageCount: 1,
      pageSizes: stablePageSizes,
      pdfViewerRef,
      pendingBlockSelectTimerRef,
      requestPageSize: stableNoop,
      resolveOriginalPageForSources: stableResolveOriginal,
      retrySavedScrollRestoreRef,
      sourceSignature: 'sig-debounce',
      source: null,
      viewerRef,
    });
    return null;
  }

  const waitUntil = async (predicate: () => boolean, timeoutMs = 1000, stepMs = 10) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, stepMs));
    }
    return predicate();
  };

  const view = await mountComponent(OverlayHarness);
  try {
    // Allow initial mount layout commit to settle deterministically.
    assert.equal(
      await waitUntil(() => pdfUpdateCalls >= 1, 1000),
      true,
      'initial mount commits PDF layout once',
    );
    const initialUpdates = pdfUpdateCalls;

    // Simulate split-pane drag release changing container width from 700 -> 500.
    containerWidth = 500;
    dom.window.dispatchEvent(new dom.window.Event('pq-resize-end'));

    // After Frame 1 (well before 120ms debounce): CSS scale preview is active, ZERO pdfViewer.update() calls!
    assert.equal(
      await waitUntil(() => viewerEl.dataset.pdfResizePreview === 'fit', 100, 5),
      true,
      'Frame 1 applies lightweight CSS scale preview',
    );
    assert.equal(pdfUpdateCalls, initialUpdates, 'PDF.js must not redraw synchronously before 120ms debounce');
    assert.match(viewerEl.style.transform, /^scale\(/, 'Frame 1 sets CSS transform scale preview');

    // After 120ms debounce + commit rAF: full-resolution PDF.js redraw runs ONCE and clears preview.
    assert.equal(
      await waitUntil(() => pdfUpdateCalls >= initialUpdates + 1, 1000),
      true,
      'debounced timer triggers full-resolution PDF redraw',
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(pdfUpdateCalls, initialUpdates + 1, 'debounced timer triggers exactly 1 full-resolution PDF redraw');
    assert.equal(viewerEl.dataset.pdfResizePreview, undefined, 'CSS scale preview clears after full redraw');
  } finally {
    await view.unmount();
    containerEl.remove();
  }
});

test('RDR-04: DocumentReaderTab stabilizes callbacks and has zero inline arrow props passed to ReaderWorkspace', () => {
  const source = readFileSync(
    path.join(repoRoot, 'src/features/reader/DocumentReaderTab.tsx'),
    'utf8',
  );
  const workspaceStart = source.indexOf('<ReaderWorkspace');
  const workspaceEnd = source.indexOf('/>', workspaceStart);
  assert.ok(workspaceStart > 0 && workspaceEnd > workspaceStart);
  const jsxProps = source.slice(workspaceStart, workspaceEnd);
  assert.equal(/=\{\s*\([^)]*\)\s*=>/.test(jsxProps), false, 'ReaderWorkspace must receive zero inline arrow closures');
  assert.equal(/=\{\s*currentDocument\.source[\s\S]*?=>/.test(jsxProps), false, 'conditional callback props must reference memoized handlers');
  assert.equal(/=\{\s*onAttachTranslatedPdf\s*\?[\s\S]*?=>/.test(jsxProps), false, 'onAttachTranslatedPdf must reference memoized handler');
});

// ============================================================================
// RDR-07: Docked sidebar receives qaCustomResearchSkills & tracks updates
// ============================================================================

test('RDR-07: useReaderQa forwards qaCustomResearchSkills into docked sidebar bridge store and updates on change', async () => {
  const storeMod = await loadBundledModule('src/stores/useReaderQaBridgeStore.ts');
  const sharedStore = storeMod.useReaderQaBridgeStore;
  (globalThis as unknown as Record<string, unknown>).__pqTestQaBridgeStoreRdr07 = sharedStore;

  const { useReaderQa } = await loadBundledModule('src/features/reader/hooks/useReaderQa.ts', {
    useReaderQaBridgeStore: 'export const useReaderQaBridgeStore = globalThis.__pqTestQaBridgeStoreRdr07;',
    useQaSessions: `
      export const useQaSessions = () => ({
        handleCreateQaSession: () => {}, handleDeleteQaMessage: () => {}, handleDeleteQaSession: () => {},
        handleExportQaSessionMarkdown: async () => {}, handleQaPresetChange: () => {}, handleRefreshQaSessions: () => {},
        handleRenameQaSession: () => {}, handleSearchQaSessions: async () => [], handleSelectQaSession: () => {},
        qaScopePaperOptions: [], resolvePaperTitleByWorkspaceId: () => null, updateQaScope: () => {},
      });
    `,
    useQaCitations: `
      export const useQaCitations = () => ({
        handleAddQaAttachments: () => {}, handleAskAiAboutBlock: async () => {}, handleCaptureSystemScreenshotNative: async () => {},
        handleCancelSystemScreenshotNative: async () => {}, handleLocateRagContextSlice: () => {},
        handleOpenCitationInNewTab: () => {}, handlePreviewQaCitationContext: () => {}, handleRemoveAttachment: () => {},
        handleSelectQaAttachments: async () => {}, handleSelectQaCitation: () => {}, ragContextCitation: null, setRagContextCitation: () => {},
      });
    `,
    useQaStreaming: `
      export const useQaStreaming = () => ({
        handleEditAndResendQaMessage: async () => {}, handleRegenerateQaMessage: async () => {},
        handleStopQa: () => {}, handleSubmitQa: async () => {}, resolveQaRequest: async () => null,
      });
    `,
    documentReaderNotes: 'export const resolveReaderNoteAnchorTarget = () => null;',
    notesDisplay: 'export const noteDisplayTitle = (title) => title || "";',
    pdfTextCache: 'export const createPdfTextCache = () => ({});',
  });

  const noop = () => {};
  const asyncNoop = async () => {};
  const l = (zh: string) => zh;
  const sharedDoc = { workspaceId: 'ws-rdr07', itemKey: 'p-1', title: 'Paper', source: 'native-library' };
  const emptyArr: unknown[] = [];
  const lastDocumentSignatureRef = { current: 'ws-rdr07::' };
  const pdfTextCacheRef = { current: {} };
  const lRef = { current: l };
  const documentApi = {
    currentJsonName: '', currentPdfName: 'paper.pdf', documentSource: 'native-library',
    handleCancelDocumentTranslation: noop, handleClearTranslations: noop, handleCloudParse: asyncNoop,
    handleTranslateDocument: asyncNoop, handleTranslateSelectedExcerpt: asyncNoop, openDocumentItem: asyncNoop,
    selectedExcerptError: '', selectedExcerptTranslating: false, selectedExcerptTranslation: '',
    translatedCount: 0, translating: false,
  };
  const summaryApi = { handleGeneratePaperSummary: asyncNoop };
  const notesApi = {
    handleAddSelectionToNote: asyncNoop, handleAppendAssistantMessageToNote: asyncNoop,
    handleCreateStandaloneNote: noop, handleDeleteNote: asyncNoop, handleJumpToNoteAnchor: noop,
    handlePendingNoteAnchorInsertHandled: noop, handleReaderNoteExternalUpdateApply: noop,
    handleSaveAssistantMessageAsNote: noop, handleSaveSessionAsNote: noop, handleSelectNote: noop,
    handleUpdateNote: asyncNoop,
  };
  const annotationsApi = { handleAppendSelectedExcerptToQa: noop, handleClearSelectedExcerpt: noop };

  function Harness({ skills }: { skills: Array<{ id: string; command: string; label: string }> }) {
    useReaderQa(
      {
        activeResearchSkillId: null, setActiveResearchSkillId: noop, activeNoteId: null,
        activeQaSession: null, aiConfigured: true, assistantActivePanel: 'chat', chatFocusSignal: 0,
        currentDocument: sharedDoc, document: sharedDoc, flatBlocks: emptyArr, l, lRef,
        lastDocumentSignatureRef, libraryCategories: emptyArr, notePaperCandidates: emptyArr,
        notes: emptyArr, notesError: '', notesLoading: false, notesSaving: false,
        onBridgeStateChange: noop, onNotePaperClick: noop, onOpenPreferences: noop,
        pdfTextCacheRef, pendingNoteAnchorInsert: null, qaAnswerRenderMode: 'markdown',
        qaAttachments: emptyArr, qaError: '', qaGlobalSessions: emptyArr, qaInput: '',
        qaMessages: emptyArr, qaModelPresets: emptyArr, qaRagEnabled: true, qaReasoningEffort: 'auto',
        qaRetrievalMode: 'adaptive', qaRunningSessionIds: emptyArr, qaScopeMode: 'current',
        qaScopePaperIds: emptyArr, qaSessions: emptyArr, readerLocaleText: l,
        readerNoteEditorSourceId: 'ed-1', readerNoteExternalUpdate: null, retrievalCitations: emptyArr,
        retrievalMaxRounds: 0, retrievalRound: 0, retrievalSteps: emptyArr, retrievalTrace: null,
        screenshotBusy: false, selectedExcerpt: null, selectedQaPresetId: '', selectedQaSessionId: '',
        setAssistantActivePanel: noop, setAssistantDetached: noop, setQaAnswerRenderMode: noop,
        setQaInput: noop, setQaRagEnabled: noop, setQaReasoningEffort: noop, setQaRetrievalMode: noop,
        setStatusMessage: noop, setWorkspaceStage: noop,
        settings: { qaRetrievalMode: 'adaptive', qaQuickTemplates: [], qaCustomResearchSkills: skills },
        statusMessage: '', tabId: 'tab-rdr07',
      },
      documentApi,
      summaryApi,
      notesApi,
      annotationsApi,
    );
    return null;
  }

  const initialSkills = [{ id: 'custom-1', command: '/ablation', label: '消融审计' }];
  const updatedSkills = [
    ...initialSkills,
    { id: 'custom-2', command: '/repro', label: '复现清单' },
  ];

  const view = await mountComponent(Harness, { skills: initialSkills });
  try {
    assert.deepEqual(
      sharedStore.getState().bridges['tab-rdr07']?.qaCustomResearchSkills,
      initialSkills,
      'docked sidebar bridge receives qaCustomResearchSkills on mount',
    );
    await view.render({ skills: updatedSkills });
    assert.deepEqual(
      sharedStore.getState().bridges['tab-rdr07']?.qaCustomResearchSkills,
      updatedSkills,
      'docked sidebar bridge updates when qaCustomResearchSkills changes',
    );
  } finally {
    await view.unmount();
    delete (globalThis as unknown as Record<string, unknown>).__pqTestQaBridgeStoreRdr07;
  }
});

// ============================================================================
// RDR-08 & RDR-04: useReaderDocument deferred restore + variant switch + GPU split guide
// ============================================================================

test('RDR-08 & RDR-04: same-workspace PDF variant switch preserves deferred MinerU load, restores scroll position, resets restoringDocumentBlocks on cancel, and renders GPU translate3d split guide', async () => {
  const { createDocumentOpenGeneration } = await loadBundledModule('src/features/reader/documentOpenGeneration.ts');
  const { createPaneResizeSession } = await loadBundledModule('src/ui/paneResizeSession.ts');

  const idleQueue: Array<{ id: number; cancelled: boolean; cb: () => void }> = [];
  let nextIdleId = 1;
  const origIdle = (dom.window as unknown as Record<string, unknown>).requestIdleCallback;
  const origCancelIdle = (dom.window as unknown as Record<string, unknown>).cancelIdleCallback;
  (dom.window as unknown as Record<string, unknown>).requestIdleCallback = (cb: () => void) => {
    const entry = { id: nextIdleId++, cancelled: false, cb };
    idleQueue.push(entry);
    return entry.id;
  };
  (dom.window as unknown as Record<string, unknown>).cancelIdleCallback = (id: number) => {
    const entry = idleQueue.find((item) => item.id === id);
    if (entry) entry.cancelled = true;
  };

  let mineruLoads = 0;
  const savedHistoryByWorkspace: Record<string, unknown> = {
    'native-library:paper-1': {
      version: 6,
      workspaceId: 'native-library:paper-1',
      lastOpenedAt: 1000,
      workspaceStage: 'reading',
      readingViewMode: 'dual-pane',
      paperSummary: null,
      paperSummarySourceKey: '',
      annotations: [],
      pdfScrollPositions: {
        'local:C:/papers/paper-1-annotated.pdf': {
          sourceKey: 'local:C:/papers/paper-1-annotated.pdf',
          top: 640,
          left: 0,
          page: 4,
          pageOffsetTop: 20,
          updatedAt: 2000,
        },
      },
      pdfReadingHeatmaps: {},
    },
  };
  (globalThis as unknown as Record<string, unknown>).__pqRdr08State = {
    onMineruLoad: () => {
      mineruLoads += 1;
      return {
        path: 'C:/cache/paper-1/content_list_v2.json',
        message: 'loaded cached mineru',
        pages: [[{ type: 'paragraph', content: { text: 'Restored block after variant switch' }, bbox: [0, 0, 500, 100] }]],
      };
    },
    getHistory: (workspaceId: string) => savedHistoryByWorkspace[workspaceId] ?? null,
  };

  const { useReaderDocument } = await loadBundledModule('src/features/reader/hooks/useReaderDocument.ts', {
    useLibraryReadingTracking: 'export const useLibraryReadingTracking = () => () => {};',
    desktop: `
      export const downloadRemoteFileToPath = async () => {};
      export const extractPdfTextPages = async () => [];
      export const finishMineruCacheReparse = async () => {};
      export const isDesktopBridgeAvailable = () => false;
      export const loadPdfBinary = async () => null;
      export const listLocalDirectoryFiles = async () => [];
      export const localPathExists = async () => true;
      export const prepareMineruReparse = async () => {};
      export const readLocalBinaryFile = async () => new Uint8Array();
      export const readLocalTextFile = async () => '';
      export const readLocalTextFileIfExists = async () => null;
      export const readMineruParseEdits = async () => null;
      export const readMineruRepairPatch = async () => null;
      export const writeMineruRepairPatch = async () => {};
      export const repairMineruCacheImages = async () => {};
      export const selectLocalMineruJsonPath = async () => null;
    `,
    mineruParseWorker: 'export const parseMineruPagesOffThread = async () => [];',
    pdfjsBlockRepair: 'export const repairMineruPagesWithPdfJs = async () => null;',
    pdfHealthProbe: 'export const probePdfForMineruParse = async () => null;',
    mineruOcrFallback: 'export const buildMineruCacheWritePayload = () => ({ pages: [], markdown: "", rawJson: "[]" }); export const getMissingMineruCredentialMessage = () => ""; export const PARSE_ENGINE_LABEL = "MinerU"; export const runDocumentParseWithFallback = async () => { throw new Error("unused"); };',
    retainPdf: 'export const startRetainPdfTranslationOnce = async () => {};',
    summarySource: 'export const buildMineruMarkdownDocument = () => ""; export const buildSummaryBlockInputs = () => []; export const extractPdfTextByPdfJs = async () => "";',
    zotero: 'export const buildZoteroAttachmentPdfUrl = () => ""; export const lookupZoteroKey = async () => ({ userId: "" });',
    paperHistory: `
      export const isQaSessionsMigratedToSqlite = () => true;
      export const loadPaperHistory = (ws) => globalThis.__pqRdr08State.getHistory(ws);
      export const PAPER_READING_HEATMAP_UPDATED_EVENT = 'paperquay:reading-heatmap-updated';
      export const savePaperHistory = () => {};
    `,
    useDocumentTranslation: `
      export const useDocumentTranslation = () => ({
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
        applySelectedExcerptTranslation: () => {},
      });
    `,
    useBlockReparseOverrides: `
      export const useBlockReparseOverrides = (opts) => ({
        edits: {}, editCount: 0, staleCount: 0, hiddenBlockIds: new Set(), overrides: {},
        effectiveBlocks: Array.isArray(opts?.blocks) ? opts.blocks : [], storageReady: true, storageError: '',
        saveOverride: async () => {}, restoreBlock: async () => {}, restoreAll: async () => {}, deleteBlock: async () => {},
      });
    `,
    documentReaderCache: `
      export const loadSavedMineruPages = async () => globalThis.__pqRdr08State.onMineruLoad();
      export const resolveSavedPdfPath = async () => null;
    `,
    readerLibraryPreview: 'export const writeMineruParseCache = async () => null;',
  });

  const layoutEl = dom.window.document.createElement('div');
  layoutEl.setAttribute('data-reader-layout', '');
  layoutEl.getBoundingClientRect = () => ({
    left: 0, top: 0, width: 1000, height: 800, right: 1000, bottom: 800, x: 0, y: 0, toJSON() { return {}; },
  });
  const leftPane = dom.window.document.createElement('section');
  leftPane.className = 'reader-left-pane';
  const leftChild = dom.window.document.createElement('div');
  leftPane.appendChild(leftChild);
  const rightPane = dom.window.document.createElement('section');
  rightPane.className = 'reader-right-pane';
  const rightChild = dom.window.document.createElement('div');
  rightPane.appendChild(rightChild);
  const sepEl = dom.window.document.createElement('div');
  sepEl.setAttribute('role', 'separator');
  layoutEl.append(leftPane, sepEl, rightPane);
  dom.window.document.body.appendChild(layoutEl);

  const l = (zh: string) => zh;
  const noop = () => {};
  let latestApi: any = null;
  let restoringHistory: boolean[] = [];
  let appliedBlocks: PositionedMineruBlock[] = [];
  let persistedRatio = 0.5;
  const setLeftPaneWidthRatioStable = (r: number) => {
    persistedRatio = r;
  };
  const pdfScrollPositionsRef = { current: {} as Record<string, any> };
  const pdfReadingHeatmapsRef = { current: {} as Record<string, any> };
  const latestPaneWidthRatioRef = { current: 0.5 };
  const layoutRef = { current: layoutEl };
  const documentOpenGenerationRef = { current: createDocumentOpenGeneration() };
  const resizeSession = createPaneResizeSession();

  const baseDoc = {
    workspaceId: 'native-library:paper-1',
    itemKey: 'paper-1',
    groupKey: 'native-library',
    title: 'Paper One',
    creators: '',
    year: '2026',
    itemType: 'journalArticle',
    source: 'native-library' as const,
    localPdfPath: 'C:/papers/paper-1.pdf',
  };

  function DocHarness({ doc = baseDoc }: { doc?: typeof baseDoc }) {
    const [currentDocument, setCurrentDocument] = React.useState(doc);
    const [pdfSource, setPdfSource] = React.useState(null);
    const [pdfPath, setPdfPath] = React.useState('');
    const [flatBlocks, setFlatBlocks] = React.useState([]);
    const [mineruPath, setMineruPath] = React.useState('');
    const [restoringDocumentBlocks, setRestoring] = React.useState(false);

    const trackedSetRestoring = React.useCallback((next: boolean) => {
      restoringHistory.push(next);
      setRestoring(next);
    }, []);
    const trackedSetFlatBlocks = React.useCallback((next: PositionedMineruBlock[]) => {
      appliedBlocks = next;
      setFlatBlocks(next);
    }, []);

    latestApi = useReaderDocument({
      activeBlockId: null, annotations: [], autoSummarySourceKeyRef: { current: '' },
      autoTranslatedSelectionKeyRef: { current: '' }, cachedSummaryAttemptKeyRef: { current: '' },
      cachedSummaryRequestIdRef: { current: 0 }, currentDocument, document: doc,
      documentOpenGenerationRef, flatBlocks, forceSaveCurrentPaperHistoryRef: { current: noop },
      isActive: true, l, lRef: { current: l }, lastCapturedSelectionRef: { current: null },
      latestPaneWidthRatioRef, layoutRef, libraryOperation: null, mineruApiToken: '',
      mineruOutlineIndex: null, mineruPath, onAttachTranslatedPdf: undefined,
      onDocumentResolved: noop, onLibraryPreviewSync: noop, onOpenPreferences: noop,
      onZoteroUserIdChange: noop, paperOpenedAtRef: { current: 0 }, paperSummary: null,
      paperSummarySourceKey: '', pdfData: null, pdfDocumentErrorSnapshot: null,
      pdfPageCountSnapshot: null, pdfPath, pdfReadingHeatmapsRef, pdfScrollPositionsRef,
      pdfSource, pdfTextCacheRef: { current: { invalidate: noop } },
      pendingHistoryActiveBlockIdRef: { current: null }, projectPdfFiles: [],
      qaHistoryReadyWorkspaceRef: { current: '' }, qaSessions: [], qaSessionsRef: { current: [] },
      readerLocaleText: l, readingViewMode: 'dual-pane', restoredHistoryRef: { current: '' },
      selectedExcerpt: null, selectedQaPresetId: '', selectedQaPresetIdRef: { current: '' },
      selectedQaSessionId: '', selectedQaSessionIdRef: { current: '' },
      selectionTranslationModelPreset: null, setActiveBlockId: noop, setActivePdfHighlight: noop,
      setAnnotations: noop, setAttachTranslatedPdfBusy: noop, setBlockScrollSignal: noop,
      setCapturingScreenshot: noop, setCurrentDocument, setError: noop,
      setFlatBlocks: trackedSetFlatBlocks, setHoveredBlockId: noop, setIsDraggingSplitter: noop,
      setLeftPaneWidthRatio: setLeftPaneWidthRatioStable,
      setLibraryOperation: noop, setLoading: noop, setMineruOutlineIndex: noop,
      setMineruPages: noop, setMineruPath, setPaperSummary: noop, setPaperSummaryError: noop,
      setPaperSummaryLoading: noop, setPaperSummarySourceKey: noop, setPdfData: noop,
      setPdfHighlightSignal: noop, setPdfOpenFailed: noop, setPdfPath, setPdfSource,
      setProjectPdfFiles: noop, setReadingViewMode: noop,
      setRestoringDocumentBlocks: trackedSetRestoring,
      setSelectedAnnotationId: noop, setSelectedExcerpt: noop, setStatusMessage: noop,
      setSummaryCacheLoading: noop, setWorkspaceStage: noop, setZoteroRelatedNotes: noop,
      setZoteroRelatedNotesError: noop, setZoteroRelatedNotesLoading: noop,
      settings: { autoLoadSiblingJson: false, mineruCacheDir: 'C:/cache', remotePdfDownloadDir: '' },
      startSplitResize: resizeSession, translationModelPreset: null, translationSnapshot: null,
      updateLibraryOperation: noop, workspaceStage: 'reading', zoteroApiKey: '', zoteroUserId: '',
    });
    void restoringDocumentBlocks;
    return null;
  }

  const view = await mountComponent(DocHarness);
  try {
    // 1. Verify handleSplitResizeStart stability & GPU translate3d divider guide (zero frozen-width clipping).
    const firstHandler = latestApi.handleSplitResizeStart;
    await view.render({ doc: baseDoc });
    assert.equal(latestApi.handleSplitResizeStart, firstHandler, 'handleSplitResizeStart must be useCallback-stabilized');

    await act(async () => {
      latestApi.handleSplitResizeStart({
        button: 0,
        pointerId: 11,
        currentTarget: sepEl,
        clientX: 500,
        clientY: 200,
        preventDefault: noop,
      });
    });

    const guide = layoutEl.querySelector<HTMLElement>('[data-reader-split-guide="true"]');
    assert.ok(guide, 'drag start mounts GPU divider guide inside layoutRoot');
    assert.equal(leftChild.style.getPropertyValue('--reader-frozen-width'), '', 'must NOT freeze left child width');
    assert.equal(rightChild.style.getPropertyValue('--reader-frozen-width'), '', 'must NOT freeze right child width');
    assert.equal(leftPane.style.getPropertyValue('--reader-left-preview'), '', 'must NOT mutate left pane width during drag');

    await act(async () => {
      dom.window.dispatchEvent(new dom.window.PointerEvent('pointermove', {
        pointerId: 11, buttons: 1, clientX: 620, clientY: 200,
      }));
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    assert.match(guide.style.transform, /translate3d\(620px,\s*0px,\s*0px\)|translate3d\(620px,\s*0,\s*0\)/);
    assert.equal(leftPane.style.getPropertyValue('--reader-left-preview'), '', 'drag preview keeps pane widths static');

    await act(async () => {
      dom.window.dispatchEvent(new dom.window.PointerEvent('pointerup', {
        pointerId: 11, buttons: 0, clientX: 620, clientY: 200,
      }));
    });
    assert.equal(layoutEl.querySelector('[data-reader-split-guide]'), null, 'guide removed after release');
    assert.ok(Math.abs(persistedRatio - 0.62) < 0.001, `final ratio committed once (got ${persistedRatio})`);
    assert.equal(layoutEl.style.getPropertyValue('--reader-left-ratio'), '62.0000%');

    // 2. RDR-08: Open paper-1 -> deferred MinerU restore queued -> switch PDF variant BEFORE idle callback fires.
    restoringHistory = [];
    appliedBlocks = [];
    idleQueue.length = 0;
    await act(async () => {
      await latestApi.openWorkspaceDocument(
        baseDoc,
        { kind: 'local-path', path: 'C:/papers/paper-1.pdf' },
        'Opening',
        'reading',
      );
    });
    assert.equal(idleQueue.length, 1, 'deferred MinerU startup work queued');
    assert.equal(restoringHistory.at(-1), true, 'restoringDocumentBlocks becomes true while queued');

    // Switch PDF variant within the SAME workspaceId BEFORE the deferred idle callback runs!
    await act(async () => {
      await latestApi.switchCurrentPdfFile('C:/papers/paper-1-annotated.pdf', 'Switched to annotated');
    });
    assert.equal(idleQueue[0].cancelled, false, 'same-workspace PDF variant switch must NOT cancel deferred MinerU load');
    assert.equal(
      pdfScrollPositionsRef.current['local:C:/papers/paper-1-annotated.pdf']?.page,
      4,
      'switchCurrentPdfFile restores saved scroll position for the newly selected PDF source',
    );

    // Now run the deferred idle callback -> MinerU blocks load and restoringDocumentBlocks resets to false!
    await act(async () => {
      idleQueue[0].cb();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assert.equal(mineruLoads, 1, 'deferred MinerU load executed after same-workspace PDF switch');
    assert.equal(appliedBlocks.length, 1, 'MinerU blocks applied cleanly');
    assert.equal(restoringHistory.at(-1), false, 'restoringDocumentBlocks returns to false after restore');

    // 3. Opening a DIFFERENT document cancels pending deferred work AND resets restoringDocumentBlocks to false!
    idleQueue.length = 0;
    restoringHistory = [];
    await act(async () => {
      await latestApi.openWorkspaceDocument(
        baseDoc,
        { kind: 'local-path', path: 'C:/papers/paper-1.pdf' },
        'Opening again',
        'reading',
      );
    });
    assert.equal(idleQueue.length, 1);
    assert.equal(restoringHistory.at(-1), true);

    // Open a different document -> previous idle callback is cancelled and restoringDocumentBlocks resets.
    const doc2 = { ...baseDoc, workspaceId: 'native-library:paper-2', itemKey: 'paper-2', title: 'Paper Two' };
    await act(async () => {
      await latestApi.openWorkspaceDocument(
        doc2,
        { kind: 'local-path', path: 'C:/papers/paper-2.pdf' },
        'Opening paper 2',
        'reading',
      );
    });
    assert.equal(idleQueue[0].cancelled, true, 'opening another document cancels prior deferred work');
    assert.ok(restoringHistory.includes(false), 'cancelPendingDeferredStartupWork resets restoringDocumentBlocks to false');
  } finally {
    await view.unmount();
    layoutEl.remove();
    (dom.window as unknown as Record<string, unknown>).requestIdleCallback = origIdle;
    (dom.window as unknown as Record<string, unknown>).cancelIdleCallback = origCancelIdle;
    delete (globalThis as unknown as Record<string, unknown>).__pqRdr08State;
  }
});

// ============================================================================
// RDR-09: BlockReparseModal AbortController + Stop recognition + WebP crop,
//         appSettingsCache AI repair prefs, usePdfOutline single-key LRU & try/catch
// ============================================================================

test('RDR-09: BlockReparseModal prefers WebP crop, wires AbortController + bilingual Stop recognition, and allows immediate cancel & close', async () => {
  let lastCropOptions: Record<string, unknown> | null = null;
  let activeReparseSignal: AbortSignal | null = null;
  let rejectReparse: ((err: Error) => void) | null = null;

  (globalThis as unknown as Record<string, unknown>).__pqReparseTest = {
    onCrop: (_source: unknown, _block: unknown, opts: Record<string, unknown>) => {
      lastCropOptions = opts;
      return Promise.resolve('data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=');
    },
    onReparse: (req: { signal?: AbortSignal }) => {
      activeReparseSignal = req.signal ?? null;
      return new Promise((_resolve, reject) => {
        rejectReparse = reject;
        req.signal?.addEventListener('abort', () => {
          const err = new Error('BLOCK_REPARSE_CANCELLED') as Error & { code?: string };
          err.name = 'AbortError';
          err.code = 'BLOCK_REPARSE_CANCELLED';
          reject(err);
        }, { once: true });
      });
    },
  };

  const { BlockReparseModal } = await loadBundledModule('src/features/blocks/BlockReparseModal.tsx', {
    pdfBlockCrop: `
      export const DEFAULT_AI_CROP_QUALITY = 0.9;
      export const getPdfBlockCropDataUrl = (...args) => globalThis.__pqReparseTest.onCrop(...args);
    `,
    blockReparse: `
      export const getAvailableReparseModelPresets = async () => [
        { id: 'vision-1', label: 'Vision Model', model: 'gpt-4o', apiKey: 'k', baseUrl: 'https://x', supportsVision: true },
      ];
      export const reparseBlockWithAi = (req) => globalThis.__pqReparseTest.onReparse(req);
    `,
    confirmHost: 'export const confirmAction = async () => true;',
    dialog: `
      import React from 'react';
      export function Dialog({ children }) {
        return React.createElement('div', { role: 'dialog' }, children);
      }
    `,
    'react-markdown': 'export default function ReactMarkdown({ children }) { return children; }',
    'remark-gfm': 'export default function remarkGfm() {}',
    'remark-math': 'export default function remarkMath() {}',
    'rehype-katex': 'export default function rehypeKatex() {}',
  });

  let closeCount = 0;
  const block: PositionedMineruBlock = {
    blockId: 'p0-b1',
    pageIndex: 0,
    blockIndex: 0,
    type: 'equation',
    bbox: [10, 20, 400, 120],
    content: { text: 'x^2 + y^2 = r^2' },
  };

  (globalThis as unknown as Record<string, unknown>).__pqTestLocale = 'zh-CN';
  const view = await mountComponent(BlockReparseModal, {
    block,
    pdfSource: { kind: 'local-path', path: 'C:/papers/eq.pdf' },
    initialText: 'x^2 + y^2 = r^2',
    initialTab: 'ai',
    storageReady: true,
    onApply: async () => {},
    onClose: () => {
      closeCount += 1;
    },
  });

  try {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    assert.equal(lastCropOptions?.format, 'webp', 'AI crop prefers compact WebP encoding');
    assert.equal(lastCropOptions?.mode, 'ai');
    assert.equal(lastCropOptions?.scaleByBlockType, true);

    // Start in-flight recognition -> "停止识别" button appears and AbortSignal is wired.
    const startBtn = [...view.container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('开始重新识别'),
    ) as HTMLButtonElement | undefined;
    assert.ok(startBtn, 'start reparse button renders');
    await act(async () => {
      startBtn.click();
    });
    assert.ok(activeReparseSignal, 'reparseBlockWithAi receives an AbortSignal');
    assert.equal(activeReparseSignal.aborted, false);

    const stopBtn = [...view.container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('停止识别'),
    ) as HTMLButtonElement | undefined;
    assert.ok(stopBtn, 'bilingual "停止识别" button renders during in-flight recognition');

    // Click Stop recognition -> aborts immediately, stays open with no red error alert.
    await act(async () => {
      stopBtn.click();
      await Promise.resolve();
    });
    assert.equal(activeReparseSignal.aborted, true, 'Stop recognition aborts the AbortController');
    assert.equal(view.container.querySelector('[role="alert"]'), null, 'manual stop does not show an error alert');
    assert.equal(closeCount, 0, 'Stop recognition keeps modal open for adjustments');

    // Start again in en-US and click Cancel while in-flight -> aborts AND closes immediately!
    (globalThis as unknown as Record<string, unknown>).__pqTestLocale = 'en-US';
    await view.render({
      block,
      pdfSource: { kind: 'local-path', path: 'C:/papers/eq.pdf' },
      initialText: 'x^2 + y^2 = r^2',
      initialTab: 'ai',
      storageReady: true,
      onApply: async () => {},
      onClose: () => {
        closeCount += 1;
      },
    });

    const enStartBtn = [...view.container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Start re-parse'),
    ) as HTMLButtonElement | undefined;
    assert.ok(enStartBtn);
    await act(async () => {
      enStartBtn.click();
    });
    const secondSignal = activeReparseSignal;
    assert.ok(secondSignal && !secondSignal.aborted);

    const enStopBtn = [...view.container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Stop recognition'),
    ) as HTMLButtonElement | undefined;
    assert.ok(enStopBtn, 'English "Stop recognition" button renders during in-flight recognition');

    const cancelBtn = [...view.container.querySelectorAll('button')].find((b) =>
      b.textContent?.trim() === 'Cancel',
    ) as HTMLButtonElement | undefined;
    assert.ok(cancelBtn && !cancelBtn.disabled, 'Cancel button remains enabled during in-flight recognition');
    await act(async () => {
      cancelBtn.click();
      await Promise.resolve();
    });
    assert.equal(secondSignal.aborted, true, 'Cancel aborts in-flight recognition');
    assert.equal(closeCount, 1, 'Cancel closes modal immediately');
    void rejectReparse;
  } finally {
    await view.unmount();
    delete (globalThis as unknown as Record<string, unknown>).__pqReparseTest;
    delete (globalThis as unknown as Record<string, unknown>).__pqTestLocale;
  }
});

test('RDR-09: appSettingsCache migrates AI repair preferences with legacy fallback and zero raw localStorage writes', async () => {
  const patchedPayloads: Array<Record<string, unknown>> = [];
  const mainState = {
    version: 2,
    revision: 1,
    settings: {} as Record<string, unknown>,
    zoteroLocalDataDir: '',
    leftSidebarCollapsed: false,
    updatedAt: 1,
  };
  (globalThis as unknown as Record<string, unknown>).__pqB2SettingsBridge = {
    async invoke(command: string, args: any = {}) {
      if (command === 'app_settings_get') return { ...mainState, settings: { ...mainState.settings } };
      if (command === 'app_settings_get_secrets') return {};
      if (command === 'app_settings_patch') {
        patchedPayloads.push(args.patch ?? {});
        mainState.settings = { ...mainState.settings, ...(args.patch ?? {}) };
        mainState.revision += 1;
        return { ok: true, ...mainState, settings: { ...mainState.settings } };
      }
      throw new Error(`unexpected command ${command}`);
    },
  };

  const cache = await loadBundledModule('src/app/settings/appSettingsCache.ts', {
    'platform/electron/core': 'export const invoke = (cmd, args) => globalThis.__pqB2SettingsBridge.invoke(cmd, args);',
  });

  dom.window.localStorage.clear();
  dom.window.localStorage.setItem(cache.LEGACY_AI_REPAIR_PRESET_STORAGE_KEY, 'legacy-vision');
  dom.window.localStorage.setItem(cache.LEGACY_AI_REPAIR_CONCURRENCY_STORAGE_KEY, '4');
  dom.window.localStorage.setItem(cache.LEGACY_AI_REPAIR_LOW_REASONING_STORAGE_KEY, '1');

  cache.resetAppSettingsCache();
  await cache.hydrateAppSettings();

  // Before saving into appSettings, legacy localStorage values are read as fallback.
  assert.deepEqual(cache.getAiRepairPreferences(), {
    aiRepairPresetId: 'legacy-vision',
    aiRepairConcurrency: 4,
    aiRepairLowReasoning: true,
  });

  // Saving writes through appSettingsCache and clears legacy localStorage keys without calling setItem.
  const setItemCalls: string[] = [];
  const origSetItem = dom.window.localStorage.setItem.bind(dom.window.localStorage);
  dom.window.localStorage.setItem = ((key: string, value: string) => {
    setItemCalls.push(key);
    return origSetItem(key, value);
  }) as typeof dom.window.localStorage.setItem;

  try {
    const res = await cache.saveAiRepairPreferences({
      aiRepairPresetId: 'preset-v2',
      aiRepairConcurrency: 2,
      aiRepairLowReasoning: false,
    });
    assert.equal(res.ok, true);
    assert.deepEqual(setItemCalls, [], 'saveAiRepairPreferences must NOT write back to localStorage');
    assert.equal(dom.window.localStorage.getItem(cache.LEGACY_AI_REPAIR_PRESET_STORAGE_KEY), null);
    assert.equal(dom.window.localStorage.getItem(cache.LEGACY_AI_REPAIR_CONCURRENCY_STORAGE_KEY), null);
    assert.equal(dom.window.localStorage.getItem(cache.LEGACY_AI_REPAIR_LOW_REASONING_STORAGE_KEY), null);
    assert.deepEqual(patchedPayloads.at(-1), {
      aiRepairPresetId: 'preset-v2',
      aiRepairConcurrency: 2,
      aiRepairLowReasoning: false,
    });
    assert.deepEqual(cache.getAiRepairPreferences(), {
      aiRepairPresetId: 'preset-v2',
      aiRepairConcurrency: 2,
      aiRepairLowReasoning: false,
    });
  } finally {
    dom.window.localStorage.setItem = origSetItem;
    delete (globalThis as unknown as Record<string, unknown>).__pqB2SettingsBridge;
  }
});

test('RDR-09: usePdfOutline consolidates outline collapsed keys into single-key 100-entry LRU and PDF hooks survive quota errors', async () => {
  const {
    loadOutlineCollapsedIds,
    persistOutlineCollapsedIds,
    PDF_OUTLINE_COLLAPSED_LRU_STORAGE_KEY,
    MAX_PDF_OUTLINE_COLLAPSED_LRU_ENTRIES,
  } = await loadBundledModule('src/features/pdf/hooks/usePdfOutline.ts');
  assert.equal(MAX_PDF_OUTLINE_COLLAPSED_LRU_ENTRIES, 100);

  dom.window.localStorage.clear();
  // Seed legacy per-paper key and verify migration into single-key LRU + legacy key cleanup.
  dom.window.localStorage.setItem(
    'paperquay-pdf-outline-collapsed-v1:legacy-paper',
    JSON.stringify(['sec-1', 'sec-2']),
  );
  const migrated = loadOutlineCollapsedIds('legacy-paper');
  assert.deepEqual([...migrated], ['sec-1', 'sec-2']);
  assert.equal(
    dom.window.localStorage.getItem('paperquay-pdf-outline-collapsed-v1:legacy-paper'),
    null,
    'legacy per-paper outline key is removed after migration',
  );

  // Persist 115 distinct papers -> capped at 100 entries in 1 single localStorage key.
  for (let i = 0; i < 115; i += 1) {
    persistOutlineCollapsedIds(`paper-${i}`, new Set([`node-${i}`]));
  }
  const storedRaw = dom.window.localStorage.getItem(PDF_OUTLINE_COLLAPSED_LRU_STORAGE_KEY);
  assert.ok(storedRaw, 'single-key LRU entry exists');
  const parsed = JSON.parse(storedRaw) as Array<[string, string[]]>;
  assert.equal(parsed.length, 100, 'LRU store caps at 100 entries');
  assert.equal(loadOutlineCollapsedIds('paper-0').size, 0, 'oldest paper-0 evicted');
  assert.deepEqual([...loadOutlineCollapsedIds('paper-15')], ['node-15'], 'paper-15 retained and promoted to MRU');
  // Adding one more paper evicts paper-16 (not paper-15 which was just read!).
  persistOutlineCollapsedIds('paper-115', new Set(['node-115']));
  assert.deepEqual([...loadOutlineCollapsedIds('paper-15')], ['node-15'], 'recently read paper-15 survives eviction');
  assert.equal(loadOutlineCollapsedIds('paper-16').size, 0, 'LRU paper-16 evicted');

  // Verify NO legacy prefix keys exist.
  for (let i = 0; i < dom.window.localStorage.length; i += 1) {
    const key = dom.window.localStorage.key(i) ?? '';
    assert.equal(
      key.startsWith('paperquay-pdf-outline-collapsed-v1:'),
      false,
      `unbounded legacy key must not exist: ${key}`,
    );
  }

  // Verify quota-throwing localStorage does not throw in usePdfOutline, usePdfThumbnails, or usePdfScrollRestore.
  const origSetItem = dom.window.localStorage.setItem.bind(dom.window.localStorage);
  dom.window.localStorage.setItem = (() => {
    throw new Error('QuotaExceededError');
  }) as typeof dom.window.localStorage.setItem;
  try {
    assert.doesNotThrow(() => persistOutlineCollapsedIds('paper-quota', new Set(['n1'])));
    assert.doesNotThrow(() => loadOutlineCollapsedIds('paper-15'));
  } finally {
    dom.window.localStorage.setItem = origSetItem;
  }

  // Verify usePdfThumbnails.ts and usePdfScrollRestore.ts wrap all localStorage.setItem writes in try/catch.
  const thumbnailsSource = readFileSync(
    path.join(repoRoot, 'src/features/pdf/hooks/usePdfThumbnails.ts'),
    'utf8',
  );
  const scrollRestoreSource = readFileSync(
    path.join(repoRoot, 'src/features/pdf/hooks/usePdfScrollRestore.ts'),
    'utf8',
  );
  assert.match(
    thumbnailsSource,
    /try\s*\{\s*window\.localStorage\.setItem\(PDF_THUMBNAILS_COLLAPSED_STORAGE_KEY/,
    'usePdfThumbnails must wrap localStorage.setItem in try/catch',
  );
  assert.match(
    scrollRestoreSource,
    /try\s*\{\s*window\.localStorage\.setItem\(\s*PDF_READING_HEATMAP_BAR_VISIBLE_STORAGE_KEY/,
    'usePdfScrollRestore must wrap localStorage.setItem in try/catch',
  );
});
