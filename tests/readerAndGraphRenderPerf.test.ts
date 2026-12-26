import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

import type { PositionedMineruBlock } from '../src/types/reader.ts';
import type { KnowledgeGraphNode } from '../src/types/knowledgeGraph.ts';
import {
  attachGraphEvents,
  syncGraphHoverHighlight,
  type GraphEventHandlers,
  type GraphHoverPayload,
} from '../src/features/graph/graphEvents.ts';

test.after(stopEsbuild);

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);

// JSDOM environment for React component & hook verification.
const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
});
test.after(() => dom.window.close());
for (const name of [
  'window', 'document', 'navigator', 'Node', 'Element', 'HTMLElement',
  'Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent', 'PointerEvent',
  'getComputedStyle', 'localStorage', 'requestAnimationFrame', 'cancelAnimationFrame',
]) {
  if (name in dom.window) {
    Object.defineProperty(globalThis, name, {
      value: (dom.window as unknown as Record<string, unknown>)[name],
      configurable: true,
      writable: true,
    });
  }
}
if (typeof globalThis.ResizeObserver === 'undefined') {
  (globalThis as unknown as Record<string, unknown>).ResizeObserver = class FakeResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}
if (typeof globalThis.MutationObserver === 'undefined') {
  (globalThis as unknown as Record<string, unknown>).MutationObserver = dom.window.MutationObserver;
}
(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const React = require('react');
const { act } = React;
const { createRoot } = require('react-dom/client');

const LUCIDE_ICON_NAMES = [
  'CheckCircle2',
  'AlertTriangle', 'ArrowDown', 'BookOpen', 'Bot', 'Check', 'CheckSquare',
  'ChevronDown', 'ChevronRight', 'Columns2', 'Copy', 'Crosshair', 'Download',
  'Expand', 'FileJson2', 'FilePlus2', 'FileText', 'Filter', 'GitBranch',
  'HeartPulse', 'ImageIcon', 'Info', 'Languages', 'Layers', 'Link2', 'Loader2',
  'Maximize2', 'MessageSquare', 'Network', 'Pencil', 'RefreshCw', 'Scan',
  'Search', 'SlidersHorizontal', 'Sparkles', 'StickyNote', 'Table2', 'Trash2',
  'Type', 'X', 'ZoomIn', 'ZoomOut',
];

async function loadBundledModule(
  entryPoint: string,
  extraFixtures: Record<string, string> = {},
): Promise<Record<string, any>> {
  const fixtures: Record<string, string> = {
    uiLanguage: `
      const localeText = (zh) => zh;
      export const useAppLocale = () => 'zh-CN';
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
      name: 'u2-perf-test-fixtures',
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, (args) => {
          if (!args.importer) return undefined;
          if (args.path === 'lucide-react') {
            return { path: 'lucide-react', namespace: 'u2-fixture' };
          }
          if (args.path.endsWith('.css')) {
            return { path: args.path, namespace: 'u2-css' };
          }
          const name = args.path.replace(/\.(?:tsx?|jsx?)$/, '').split('/').at(-1) ?? '';
          if (Object.prototype.hasOwnProperty.call(fixtures, name)) {
            return { path: name, namespace: 'u2-fixture' };
          }
          return undefined;
        });
        builder.onLoad({ filter: /.*/, namespace: 'u2-css' }, () => ({
          contents: '',
          loader: 'js',
        }));
        builder.onLoad({ filter: /.*/, namespace: 'u2-fixture' }, (args) => ({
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

function makeBlock(index: number, type: PositionedMineruBlock['type'] = 'paragraph'): PositionedMineruBlock {
  return {
    blockId: `p0-b${index}`,
    pageIndex: 0,
    blockIndex: index,
    type,
    bbox: [10, 20 + index * 30, 400, 45 + index * 30],
    bboxCoordinateSystem: 'normalized-1000',
    content: type === 'image'
      ? { image_source: { path: `images/fig-${index}.png` }, image_caption: [{ content: `Figure ${index}` }] }
      : { text: `Paragraph block ${index} with academic body content.` },
  };
}

function makeGraphNode(id: string, label: string): KnowledgeGraphNode {
  return {
    id,
    type: 'paper',
    label,
    subtitle: `${label} subtitle`,
    degree: 3,
    year: '2025',
    ragStatus: 'ready',
  };
}

// ============================================================================
// 1. Reader QA Bridge Store isolation & no teardown/re-register on keystrokes
// ============================================================================

test('U2: useReaderQaBridgeStore keystroke updates re-render only sidebar subscriber, not Reader / Library / BlockItem', async () => {
  const { useReaderQaBridgeStore } = await loadBundledModule('src/stores/useReaderQaBridgeStore.ts');

  const counts = {
    reader: 0,
    library: 0,
    blockItem: 0,
    sidebar: 0,
  };

  const MemoLibrary = React.memo(function MemoLibrary() {
    counts.library += 1;
    return React.createElement('div', { 'data-testid': 'library' });
  });

  const MemoBlockItem = React.memo(function MemoBlockItem({ blockId }: { blockId: string }) {
    counts.blockItem += 1;
    return React.createElement('div', { 'data-block-id': blockId });
  });

  const SidebarSubscriber = React.memo(function SidebarSubscriber({ tabId }: { tabId: string }) {
    counts.sidebar += 1;
    const props = useReaderQaBridgeStore((state: { bridges: Record<string, { qaInput?: string }> }) =>
      state.bridges[tabId] ?? null,
    );
    return React.createElement('div', { 'data-testid': 'sidebar' }, props?.qaInput ?? '');
  });

  function ReaderShell({ activeTabId }: { activeTabId: string }) {
    counts.reader += 1;
    const hasSidebar = useReaderQaBridgeStore((state: { bridges: Record<string, unknown> }) =>
      Boolean(state.bridges[activeTabId]),
    );
    return React.createElement(
      'div',
      { 'data-has-sidebar': String(hasSidebar) },
      React.createElement(MemoLibrary),
      React.createElement(MemoBlockItem, { blockId: 'p0-b0' }),
      React.createElement(SidebarSubscriber, { tabId: activeTabId }),
    );
  }

  useReaderQaBridgeStore.getState().setTabBridge('tab-1', { qaInput: '' } as any);
  const view = await mountComponent(ReaderShell, { activeTabId: 'tab-1' });
  try {
    const baseline = { ...counts };
    assert.equal(baseline.reader, 1);
    assert.equal(baseline.library, 1);
    assert.equal(baseline.blockItem, 1);
    assert.equal(baseline.sidebar, 1);

    for (let i = 1; i <= 10; i += 1) {
      await act(async () => {
        useReaderQaBridgeStore.getState().setTabBridge('tab-1', { qaInput: 'x'.repeat(i) } as any);
      });
    }

    assert.equal(counts.sidebar, baseline.sidebar + 10, 'sidebar subscriber receives every QA update');
    assert.equal(counts.reader, baseline.reader, 'Reader shell must not re-render on QA keystrokes');
    assert.equal(counts.library, baseline.library, 'memoized LiteratureLibraryView must not re-render on QA keystrokes');
    assert.equal(counts.blockItem, baseline.blockItem, 'memoized BlockItem must not re-render on QA keystrokes');
    assert.equal(view.container.querySelector('[data-testid="sidebar"]')?.textContent, 'x'.repeat(10));

    await act(async () => {
      useReaderQaBridgeStore.getState().removeTabBridge('tab-1');
    });
    assert.equal(useReaderQaBridgeStore.getState().bridges['tab-1'], undefined);
  } finally {
    await view.unmount();
    useReaderQaBridgeStore.getState().removeTabBridge('tab-1');
  }
});

test('U2: useReaderQa updates useReaderQaBridgeStore in place without tearing down bridge or notifying Reader on keystrokes', async () => {
  const storeMod = await loadBundledModule('src/stores/useReaderQaBridgeStore.ts');
  const sharedStore = storeMod.useReaderQaBridgeStore;
  (globalThis as unknown as Record<string, unknown>).__pqTestQaBridgeStore = sharedStore;

  const { useReaderQa } = await loadBundledModule('src/features/reader/hooks/useReaderQa.ts', {
    useReaderQaBridgeStore: `
      export const useReaderQaBridgeStore = globalThis.__pqTestQaBridgeStore;
    `,
    useQaSessions: `
      export const useQaSessions = () => ({
        handleCreateQaSession: () => {},
        handleDeleteQaMessage: () => {},
        handleDeleteQaSession: () => {},
        handleExportQaSessionMarkdown: async () => {},
        handleQaPresetChange: () => {},
        handleRefreshQaSessions: () => {},
        handleRenameQaSession: () => {},
        handleSearchQaSessions: async () => [],
        handleSelectQaSession: () => {},
        qaScopePaperOptions: [],
        resolvePaperTitleByWorkspaceId: () => null,
        updateQaScope: () => {},
      });
    `,
    useQaCitations: `
      export const useQaCitations = () => ({
        handleAddQaAttachments: () => {},
        handleAskAiAboutBlock: async () => {},
        handleCaptureSystemScreenshotNative: async () => {},
        handleLocateRagContextSlice: () => {},
        handleOpenCitationInNewTab: () => {},
        handlePreviewQaCitationContext: () => {},
        handleRemoveAttachment: () => {},
        handleSelectQaAttachments: async () => {},
        handleSelectQaCitation: () => {},
        ragContextCitation: null,
        setRagContextCitation: () => {},
      });
    `,
    useQaStreaming: `
      export const useQaStreaming = () => ({
        handleEditAndResendQaMessage: async () => {},
        handleRegenerateQaMessage: async () => {},
        handleStopQa: () => {},
        handleSubmitQa: async () => {},
        resolveQaRequest: async () => null,
      });
    `,
    documentReaderNotes: 'export const resolveReaderNoteAnchorTarget = () => null;',
    notesDisplay: 'export const noteDisplayTitle = (title) => title || "";',
    pdfTextCache: 'export const createPdfTextCache = () => ({});',
  });

  const bridgeCalls: Array<{ tabId: string; bridge: unknown }> = [];
  const onBridgeStateChange = (tabId: string, bridge: unknown) => {
    bridgeCalls.push({ tabId, bridge });
  };

  let storeRemovedDuringKeystrokes = false;
  let trackingKeystrokes = false;
  const unsubStore = sharedStore.subscribe((state: { bridges: Record<string, unknown> }) => {
    if (trackingKeystrokes && !state.bridges['tab-qa-1']) {
      storeRemovedDuringKeystrokes = true;
    }
  });

  const noop = () => {};
  const asyncNoop = async () => {};
  const l = (zh: string) => zh;
  const sharedDoc = { workspaceId: 'ws-1', itemKey: 'p-1', title: 'Paper 1', source: 'native-library' };
  const sharedSettings = { qaRetrievalMode: 'adaptive', qaQuickTemplates: [] };
  const sharedEmptyArr: unknown[] = [];
  const lastDocumentSignatureRef = { current: 'ws-1::' };
  const pdfTextCacheRef = { current: {} };
  const lRef = { current: l };

  const baseDocumentApi = {
    currentJsonName: 'content.json',
    currentPdfName: 'paper.pdf',
    documentSource: 'native-library',
    handleCancelDocumentTranslation: noop,
    handleClearTranslations: noop,
    handleCloudParse: asyncNoop,
    handleTranslateDocument: asyncNoop,
    handleTranslateSelectedExcerpt: asyncNoop,
    openDocumentItem: asyncNoop,
    selectedExcerptError: '',
    selectedExcerptTranslating: false,
    selectedExcerptTranslation: '',
    translatedCount: 0,
    translating: false,
  };
  const summaryApi = { handleGeneratePaperSummary: asyncNoop };
  const notesApi = {
    handleAddSelectionToNote: asyncNoop,
    handleAppendAssistantMessageToNote: asyncNoop,
    handleCreateStandaloneNote: noop,
    handleDeleteNote: asyncNoop,
    handleJumpToNoteAnchor: noop,
    handlePendingNoteAnchorInsertHandled: noop,
    handleReaderNoteExternalUpdateApply: noop,
    handleSaveAssistantMessageAsNote: noop,
    handleSaveSessionAsNote: noop,
    handleSelectNote: noop,
    handleUpdateNote: asyncNoop,
  };
  const annotationsApi = {
    handleAppendSelectedExcerptToQa: noop,
    handleClearSelectedExcerpt: noop,
  };

  function QaHookHarness({ qaInput, translating }: { qaInput: string; translating: boolean }) {
    const state = {
      activeResearchSkillId: null,
      setActiveResearchSkillId: noop,
      activeNoteId: null,
      activeQaSession: null,
      aiConfigured: true,
      assistantActivePanel: 'chat',
      chatFocusSignal: 0,
      currentDocument: sharedDoc,
      document: sharedDoc,
      flatBlocks: sharedEmptyArr,
      l,
      lRef,
      lastDocumentSignatureRef,
      libraryCategories: sharedEmptyArr,
      notePaperCandidates: sharedEmptyArr,
      notes: sharedEmptyArr,
      notesError: '',
      notesLoading: false,
      notesSaving: false,
      onBridgeStateChange,
      onNotePaperClick: noop,
      onOpenPreferences: noop,
      pdfTextCacheRef,
      pendingNoteAnchorInsert: null,
      qaAnswerRenderMode: 'markdown',
      qaAttachments: sharedEmptyArr,
      qaError: '',
      qaGlobalSessions: sharedEmptyArr,
      qaInput,
      qaMessages: sharedEmptyArr,
      qaModelPresets: sharedEmptyArr,
      qaRagEnabled: true,
      qaReasoningEffort: 'auto',
      qaRetrievalMode: 'adaptive',
      qaRunningSessionIds: sharedEmptyArr,
      qaScopeMode: 'current',
      qaScopePaperIds: sharedEmptyArr,
      qaSessions: sharedEmptyArr,
      readerLocaleText: l,
      readerNoteEditorSourceId: 'editor-1',
      readerNoteExternalUpdate: null,
      retrievalCitations: sharedEmptyArr,
      retrievalMaxRounds: 0,
      retrievalRound: 0,
      retrievalSteps: sharedEmptyArr,
      retrievalTrace: null,
      screenshotBusy: false,
      selectedExcerpt: null,
      selectedQaPresetId: '',
      selectedQaSessionId: '',
      setAssistantActivePanel: noop,
      setAssistantDetached: noop,
      setQaAnswerRenderMode: noop,
      setQaInput: noop,
      setQaRagEnabled: noop,
      setQaReasoningEffort: noop,
      setQaRetrievalMode: noop,
      setStatusMessage: noop,
      setWorkspaceStage: noop,
      settings: sharedSettings,
      statusMessage: '',
      tabId: 'tab-qa-1',
    };
    useReaderQa(state, { ...baseDocumentApi, translating }, summaryApi, notesApi, annotationsApi);
    return null;
  }

  const view = await mountComponent(QaHookHarness, { qaInput: '', translating: false });
  try {
    assert.equal(bridgeCalls.length, 1, 'onBridgeStateChange registers once on mount');
    assert.notEqual(bridgeCalls[0].bridge, null);
    assert.equal(sharedStore.getState().bridges['tab-qa-1']?.qaInput, '');

    trackingKeystrokes = true;
    for (const nextInput of ['h', 'he', 'hel', 'hell', 'hello']) {
      await view.render({ qaInput: nextInput, translating: false });
    }
    trackingKeystrokes = false;

    assert.equal(storeRemovedDuringKeystrokes, false, 'keystrokes must never remove tab bridge from store');
    assert.equal(sharedStore.getState().bridges['tab-qa-1']?.qaInput, 'hello');
    assert.equal(
      bridgeCalls.length,
      1,
      'QA keystrokes must NOT call onBridgeStateChange (0 Reader bridge updates, 0 null teardowns)',
    );

    // Changing translating updates bridgeState in place without first emitting null.
    await view.render({ qaInput: 'hello', translating: true });
    assert.equal(bridgeCalls.length, 2);
    assert.equal((bridgeCalls[1].bridge as { translating: boolean }).translating, true);
    assert.equal(
      bridgeCalls.filter((call) => call.bridge === null).length,
      0,
      'updating bridgeState must not tear down with null before re-registering',
    );
  } finally {
    await view.unmount();
    unsubStore();
    delete (globalThis as unknown as Record<string, unknown>).__pqTestQaBridgeStore;
  }

  assert.equal(
    bridgeCalls.at(-1)?.bridge,
    null,
    'unmount cleans up parent bridge registration once',
  );
  assert.equal(
    sharedStore.getState().bridges['tab-qa-1'],
    undefined,
    'unmount removes tab entry from useReaderQaBridgeStore',
  );
});

// ============================================================================
// 2. BlockViewer full-list renderable memoization & BlockItem stable ref/figure
// ============================================================================

test('U2: BlockViewer memoizes buildRenderableBlocks over full visibleBlocks and preserves BlockItem identity across window slices', async () => {
  const { buildRenderableBlocks } = await loadBundledModule('src/services/mineru.ts');
  const { BlockItem, areBlockItemPropsEqual } = await loadBundledModule('src/features/blocks/blockViewerContent.tsx', {
    assets: 'export const loadMineruAssetDataUrl = async () => "";',
    pdfBlockCrop: 'export const usePdfBlockCrop = () => ({ dataUrl: null, loading: false, error: null });',
  });

  // Verify BlockViewer source computes buildRenderableBlocks on full visibleBlocks before slicing.
  const blockViewerSource = readFileSync(
    path.join(repoRoot, 'src/features/blocks/BlockViewer.tsx'),
    'utf8',
  );
  assert.match(
    blockViewerSource,
    /const allRenderableBlocks = useMemo\(\s*\(\) => buildRenderableBlocks\(visibleBlocks, mineruPath\),\s*\[mineruPath, visibleBlocks\],\s*\);/,
    'BlockViewer must memoize buildRenderableBlocks across full visibleBlocks',
  );
  assert.match(
    blockViewerSource,
    /const renderableBlocks = useMemo\(\s*\(\) => allRenderableBlocks\.slice\(blockWindow\.startIndex, blockWindow\.endIndex\),\s*\[allRenderableBlocks, blockWindow\.endIndex, blockWindow\.startIndex\],\s*\);/,
    'BlockViewer must slice memoized allRenderableBlocks on scroll',
  );

  // Verify real sliding window slicing over memoized allRenderableBlocks causes 0 re-renders on already-visible BlockItems.
  const allBlocks = Array.from({ length: 12 }, (_, idx) => makeBlock(idx));
  const mineruPath = 'C:/cache/test/content_list.json';
  const renderCounts = new Map<string, number>();
  const TrackedBlockItem = React.memo(function TrackedBlockItem(props: { renderable: { block: PositionedMineruBlock } }) {
    const id = props.renderable.block.blockId;
    renderCounts.set(id, (renderCounts.get(id) ?? 0) + 1);
    return React.createElement('div', { 'data-block-id': id }, id);
  }, areBlockItemPropsEqual);

  const stableClick = () => {};
  const stableRegister = () => {};
  const stableMultiSelect = () => false;

  function WindowedList({ start, end }: { start: number; end: number }) {
    const allRenderableBlocks = React.useMemo(
      () => buildRenderableBlocks(allBlocks, mineruPath),
      [],
    );
    const slice = React.useMemo(
      () => allRenderableBlocks.slice(start, end),
      [allRenderableBlocks, start, end],
    );
    return React.createElement(
      'div',
      null,
      slice.map((renderable: { block: PositionedMineruBlock }) =>
        React.createElement(TrackedBlockItem, {
          key: renderable.block.blockId,
          renderable,
          active: false,
          hovered: false,
          flashing: false,
          multiSelectMode: false,
          selectedOrder: null,
          onMultiSelectBlock: stableMultiSelect,
          scale: 1,
          showBlockMeta: false,
          compactMode: false,
          readerFontFamily: 'sans',
          translatedText: undefined,
          translationDisplayMode: 'original',
          customOverrideMarkdown: undefined,
          onClick: stableClick,
          registerRef: stableRegister,
        }),
      ),
    );
  }

  const windowView = await mountComponent(WindowedList, { start: 0, end: 6 });
  try {
    await windowView.render({ start: 2, end: 8 });
    await windowView.render({ start: 3, end: 9 });
    // Blocks 3, 4, 5 stayed in window across all 3 renders and must have rendered exactly ONCE.
    for (const keptId of ['p0-b3', 'p0-b4', 'p0-b5']) {
      assert.equal(renderCounts.get(keptId), 1, `${keptId} must not re-render across scroll window shifts`);
    }
  } finally {
    await windowView.unmount();
  }

  // Verify real BlockItem stabilizes its DOM ref callback (no null/element ResizeObserver churn across re-renders).
  const refEvents: Array<{ blockId: string; attached: boolean }> = [];
  const registerRef = (blockId: string, element: HTMLDivElement | null) => {
    refEvents.push({ blockId, attached: element !== null });
  };
  const imageBlock = makeBlock(0, 'image');
  const [imageRenderable] = buildRenderableBlocks([imageBlock], mineruPath);

  const baseBlockProps = {
    renderable: imageRenderable,
    paperId: 'paper-1',
    workspaceId: 'native-library:paper-1',
    active: false,
    hovered: false,
    flashing: false,
    multiSelectMode: false,
    selectedOrder: null,
    onMultiSelectBlock: stableMultiSelect,
    scale: 1,
    showBlockMeta: false,
    compactMode: false,
    readerFontFamily: 'sans' as const,
    translationDisplayMode: 'original' as const,
    onClick: stableClick,
    registerRef,
  };

  const blockView = await mountComponent(BlockItem, baseBlockProps);
  try {
    assert.deepEqual(refEvents, [{ blockId: 'p0-b0', attached: true }]);
    await blockView.render({ ...baseBlockProps, hovered: true });
    await blockView.render({ ...baseBlockProps, active: true });
    await blockView.render({ ...baseBlockProps, active: true, flashing: true });
    assert.equal(
      refEvents.length,
      1,
      'BlockItem re-renders must not detach/re-attach DOM ref callback (no ResizeObserver thrash)',
    );
  } finally {
    await blockView.unmount();
  }
  assert.deepEqual(
    refEvents,
    [
      { blockId: 'p0-b0', attached: true },
      { blockId: 'p0-b0', attached: false },
    ],
    'BlockItem ref callback detaches only on unmount',
  );
});

// ============================================================================
// 3. usePdfBlockOverlay keeps 6 DOM listeners attached across onAskBlockInQa changes
// ============================================================================

test('U2: usePdfBlockOverlay does not detach or reattach DOM listeners when onAskBlockInQa identity changes', async () => {
  const { usePdfBlockOverlay } = await loadBundledModule(
    'src/features/pdf/hooks/usePdfBlockOverlay.tsx',
    {
      pdfBlockCrop: 'export const getPdfBlockCropDataUrl = async () => "";',
      usePdfDocumentLifecycle: 'export const resolveOverlayOriginalPage = (pageSize, rendered) => pageSize || rendered;',
    },
  );

  const viewerEl = dom.window.document.createElement('div');
  const containerEl = dom.window.document.createElement('div');
  const addedTypes: string[] = [];
  const removedTypes: string[] = [];
  const origAdd = viewerEl.addEventListener.bind(viewerEl);
  const origRemove = viewerEl.removeEventListener.bind(viewerEl);
  viewerEl.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
    addedTypes.push(type);
    return origAdd(type, listener, options);
  }) as typeof viewerEl.addEventListener;
  viewerEl.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
    removedTypes.push(type);
    return origRemove(type, listener, options);
  }) as typeof viewerEl.removeEventListener;

  const activeRef = { current: true };
  const editorToolRef = { current: 'none' as const };
  const pdfViewerRef = { current: null };
  const pendingBlockSelectTimerRef = { current: null as number | null };
  const retrySavedScrollRestoreRef = { current: () => {} };
  const containerRef = { current: containerEl };
  const viewerRef = { current: viewerEl };
  const stableBlocks = [makeBlock(0)];
  const stableAnnotations: unknown[] = [];
  const stablePageSizes = { 0: { width: 600, height: 800 } };
  const stableNoop = () => {};
  const stableResolveOriginal = () => ({ width: 600, height: 800 });
  const l = (zh: string) => zh;

  function OverlayHarness({ onAskBlockInQa }: { onAskBlockInQa?: (block: PositionedMineruBlock) => void }) {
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
      onAskBlockInQa,
      onBlockHover: stableNoop,
      onBlockSelect: stableNoop,
      pageCount: 1,
      pageSizes: stablePageSizes,
      pdfViewerRef,
      pendingBlockSelectTimerRef,
      requestPageSize: stableNoop,
      resolveOriginalPageForSources: stableResolveOriginal,
      retrySavedScrollRestoreRef,
      sourceSignature: 'sig-1',
      source: null,
      viewerRef,
    });
    return null;
  }

  const view = await mountComponent(OverlayHarness, {
    onAskBlockInQa: () => {},
  });
  try {
    assert.deepEqual(
      [...addedTypes].sort(),
      ['click', 'contextmenu', 'pointerdown', 'pointerleave', 'pointermove', 'pointerup'],
      'mount attaches the 6 expected viewer DOM listeners once',
    );
    assert.equal(removedTypes.length, 0);

    for (let i = 0; i < 5; i += 1) {
      await view.render({
        onAskBlockInQa: () => {
          void i;
        },
      });
    }

    assert.equal(addedTypes.length, 6, 'changing onAskBlockInQa must not re-add DOM listeners');
    assert.equal(removedTypes.length, 0, 'changing onAskBlockInQa must not remove DOM listeners');
  } finally {
    await view.unmount();
  }

  assert.equal(removedTypes.length, 6, 'unmount removes all 6 listeners cleanly');
});

// ============================================================================
// 4. Knowledge Graph: mousemove dedup, rAF tooltip isolation, GraphSidebar memo, Escape guard
// ============================================================================

test('U2: repeated mousemove on same graph node does not thrash Cytoscape classes', () => {
  const cyHandlers = new Map<string, Array<(event: any) => void>>();
  let addClassCalls = 0;
  let removeClassCalls = 0;

  const makeChain = () => {
    const chain = {
      empty: () => false,
      addClass() {
        addClassCalls += 1;
        return chain;
      },
      removeClass() {
        removeClassCalls += 1;
        return chain;
      },
      neighborhood: () => chain,
    };
    return chain;
  };
  const elementsChain = makeChain();
  const nodeChain = makeChain();

  const fakeCy = {
    on(eventName: string, selectorOrHandler: any, maybeHandler?: any) {
      const key = typeof selectorOrHandler === 'string' ? `${eventName}:${selectorOrHandler}` : eventName;
      const handler = typeof selectorOrHandler === 'function' ? selectorOrHandler : maybeHandler;
      const list = cyHandlers.get(key) ?? [];
      list.push(handler);
      cyHandlers.set(key, list);
    },
    zoom: () => 1,
    $: () => ({ length: 0 }),
    $id: () => nodeChain,
    elements: () => elementsChain,
  } as any;

  const emitCy = (key: string, event: any) => {
    for (const handler of cyHandlers.get(key) ?? []) {
      handler(event);
    }
  };

  const hoveredElementIdRef = { current: null as string | null };
  const hoverPayloads: Array<GraphHoverPayload | null> = [];
  const handlersRef: { current: GraphEventHandlers } = {
    current: {
      onNodeTap: () => {},
      onEdgeTap: () => {},
      onBackgroundTap: () => {},
      onNodeDoubleTap: () => {},
      onNodeContextMenu: () => {},
      onHover: (payload) => {
        hoverPayloads.push(payload);
        syncGraphHoverHighlight(fakeCy, payload, hoveredElementIdRef);
      },
      onViewAdjusted: () => {},
      onZoom: () => {},
      onDragFree: () => {},
      onQuickRelationTarget: () => false,
      onEscape: () => {},
    },
  };

  const container = dom.window.document.createElement('div');
  const detach = attachGraphEvents(fakeCy, {
    container,
    handlersRef,
    workspaceActiveRef: { current: true },
  });

  try {
    const node1 = makeGraphNode('paper:1', 'Paper One');
    const node2 = makeGraphNode('paper:2', 'Paper Two');

    emitCy('mouseover:node', { target: { data: () => node1 }, renderedPosition: { x: 10, y: 20 } });
    const afterMouseover = { add: addClassCalls, remove: removeClassCalls };
    assert.ok(afterMouseover.add > 0, 'initial mouseover applies focused/faded classes');

    // 25 pixel-level mousemove events on the SAME node must cause ZERO Cytoscape class mutations.
    for (let i = 1; i <= 25; i += 1) {
      emitCy('mousemove:node', {
        target: { data: () => node1 },
        renderedPosition: { x: 10 + i, y: 20 + i },
      });
    }
    assert.equal(addClassCalls, afterMouseover.add, 'mousemove on same node must not call addClass');
    assert.equal(removeClassCalls, afterMouseover.remove, 'mousemove on same node must not call removeClass');
    assert.equal(hoverPayloads.length, 26, 'hover payload coordinates still flow to tooltip channel');

    // Moving onto a different node triggers a single highlight transition.
    emitCy('mouseover:node', { target: { data: () => node2 }, renderedPosition: { x: 80, y: 90 } });
    assert.ok(addClassCalls > afterMouseover.add, 'hovering a new node updates highlight classes');

    const beforeMouseout = { add: addClassCalls, remove: removeClassCalls };
    emitCy('mouseout:node', {});
    assert.equal(removeClassCalls, beforeMouseout.remove + 1, 'mouseout clears hover classes once');
    // Repeated mouseout is a no-op.
    emitCy('mouseout:node', {});
    assert.equal(removeClassCalls, beforeMouseout.remove + 1, 'duplicate mouseout does not re-clear classes');
  } finally {
    detach();
  }
});

test('U2: GraphHoverTooltip coalesces hover updates via rAF without re-rendering workspace or memoized GraphSidebar', async () => {
  const { createGraphHoverChannel, GraphHoverTooltip } = await loadBundledModule(
    'src/features/graph/GraphHoverTooltip.tsx',
  );
  const { GraphSidebar } = await loadBundledModule('src/features/graph/GraphSidebar.tsx');

  // Verify GraphSidebar is wrapped with React.memo.
  assert.equal(
    (GraphSidebar as { $$typeof?: symbol }).$$typeof,
    Symbol.for('react.memo'),
    'GraphSidebar must be wrapped with React.memo',
  );

  // Stub rAF so we can verify coalescing deterministically.
  const prevRaf = dom.window.requestAnimationFrame;
  const prevCancelRaf = dom.window.cancelAnimationFrame;
  const queuedFrames: Array<{ id: number; cb: FrameRequestCallback }> = [];
  let nextFrameId = 1;
  let rafScheduledCount = 0;

  dom.window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    rafScheduledCount += 1;
    const id = nextFrameId++;
    queuedFrames.push({ id, cb });
    return id;
  }) as typeof dom.window.requestAnimationFrame;
  dom.window.cancelAnimationFrame = ((id: number) => {
    const idx = queuedFrames.findIndex((entry) => entry.id === id);
    if (idx >= 0) queuedFrames.splice(idx, 1);
  }) as typeof dom.window.cancelAnimationFrame;

  const channel = createGraphHoverChannel();
  let workspaceRenders = 0;
  let sidebarRenders = 0;

  const MemoSidebarStub = React.memo(function MemoSidebarStub() {
    sidebarRenders += 1;
    return React.createElement('aside', { 'data-testid': 'sidebar' });
  });

  const node = makeGraphNode('paper:1', 'Hover Target Paper');
  const nodeById = new Map<string, KnowledgeGraphNode>([[node.id, node]]);
  const containerRef = { current: { clientWidth: 900 } as HTMLDivElement };
  const displayNodeLabel = (n: Pick<KnowledgeGraphNode, 'label'>) => n.label;
  const edgeTypeLabel = (t: string) => t;
  const ragStatusLabel = (s?: string) => s ?? '';
  const l = (zh: string) => zh;

  function WorkspaceHarness() {
    workspaceRenders += 1;
    return React.createElement(
      'div',
      null,
      React.createElement(MemoSidebarStub),
      React.createElement(GraphHoverTooltip, {
        channel,
        containerRef,
        nodeById,
        displayNodeLabel,
        edgeTypeLabel,
        ragStatusLabel,
        l,
      }),
    );
  }

  const view = await mountComponent(WorkspaceHarness);
  try {
    assert.equal(workspaceRenders, 1);
    assert.equal(sidebarRenders, 1);

    // Publish 15 high-frequency mousemove updates before a single animation frame fires.
    await act(async () => {
      for (let i = 1; i <= 15; i += 1) {
        channel.publish({ kind: 'node', node, x: 50 + i * 4, y: 200 });
      }
    });

    assert.equal(rafScheduledCount, 1, '15 mousemove publishes coalesce into a single rAF');
    assert.equal(workspaceRenders, 1, 'hover publishes must never re-render parent workspace');
    assert.equal(sidebarRenders, 1, 'hover publishes must never re-render GraphSidebar');

    // Flush the coalesced animation frame.
    await act(async () => {
      const frame = queuedFrames.shift();
      frame?.cb(16);
    });

    assert.equal(workspaceRenders, 1, 'flushing tooltip rAF must not re-render parent workspace');
    assert.equal(sidebarRenders, 1, 'flushing tooltip rAF must not re-render GraphSidebar');
    assert.match(view.container.textContent ?? '', /Hover Target Paper/);

    // Mouseout clears tooltip immediately without re-rendering workspace or sidebar.
    await act(async () => {
      channel.publish(null);
    });
    assert.equal(view.container.textContent?.includes('Hover Target Paper'), false);
    assert.equal(workspaceRenders, 1);
    assert.equal(sidebarRenders, 1);
  } finally {
    await view.unmount();
    channel.dispose();
    dom.window.requestAnimationFrame = prevRaf;
    dom.window.cancelAnimationFrame = prevCancelRaf;
  }
});

test('U2: pressing Escape while Knowledge Graph workspaceActive is false does not clear graph selection', () => {
  let escapeCalls = 0;
  let selectionCleared = false;
  const workspaceActiveRef = { current: false };

  const fakeCy = {
    on: () => {},
    zoom: () => 1,
    $: () => ({ length: 0 }),
    elements: () => ({
      removeClass: () => ({
        unselect: () => {
          selectionCleared = true;
        },
      }),
    }),
  } as any;

  const handlersRef: { current: GraphEventHandlers } = {
    current: {
      onNodeTap: () => {},
      onEdgeTap: () => {},
      onBackgroundTap: () => {},
      onNodeDoubleTap: () => {},
      onNodeContextMenu: () => {},
      onHover: () => {},
      onViewAdjusted: () => {},
      onZoom: () => {},
      onDragFree: () => {},
      onQuickRelationTarget: () => false,
      onEscape: () => {
        escapeCalls += 1;
        fakeCy.elements().removeClass('faded focused').unselect();
      },
    },
  };

  const container = dom.window.document.createElement('div');
  const detach = attachGraphEvents(fakeCy, {
    container,
    handlersRef,
    workspaceActiveRef,
  });

  try {
    // Pressing Escape while user is in Reader or Notes (workspaceActive === false) must be ignored.
    dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape' }));
    assert.equal(escapeCalls, 0, 'Escape must not invoke onEscape when graph workspace is inactive');
    assert.equal(selectionCleared, false, 'graph selection must remain intact while workspace is inactive');

    // Once user switches back to Knowledge Graph (workspaceActive === true), Escape works normally.
    workspaceActiveRef.current = true;
    dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape' }));
    assert.equal(escapeCalls, 1, 'Escape invokes onEscape when graph workspace is active');
    assert.equal(selectionCleared, true);
  } finally {
    detach();
  }

  // Verify KnowledgeGraphWorkspace wires workspaceActiveRef guard, memoizes relationTargetOptions,
  // and delegates tooltip to GraphHoverTooltip.
  const workspaceSource = readFileSync(
    path.join(repoRoot, 'src/features/graph/KnowledgeGraphWorkspace.tsx'),
    'utf8',
  );
  assert.match(workspaceSource, /onEscape:\s*\(\)\s*=>\s*\{\s*if\s*\(!workspaceActiveRef\.current\)\s*return;/);
  assert.match(workspaceSource, /attachGraphEvents\(cy,\s*\{[\s\S]*?workspaceActiveRef/);
  assert.match(workspaceSource, /const relationTargetOptions = useMemo\(/);
  assert.match(workspaceSource, /<GraphHoverTooltip\b/);

  // Verify LiteratureLibraryView is memoized and Reader memoizes readerCallbacks.
  const librarySource = readFileSync(
    path.join(repoRoot, 'src/features/literature/LiteratureLibraryView.tsx'),
    'utf8',
  );
  assert.match(librarySource, /export default memo\(LiteratureLibraryView\)/);

  const readerSource = readFileSync(
    path.join(repoRoot, 'src/features/reader/Reader.tsx'),
    'utf8',
  );
  assert.match(readerSource, /const readerCallbacks = useMemo\(/);
});
