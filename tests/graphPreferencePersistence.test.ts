import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

import { DEFAULT_GRAPH_PREFERENCES, type GraphPreferences } from '../src/features/graph/graphPreferences.ts';
import {
  createGraphPreferencePersister,
  type GraphPreferencePersistenceTimers,
} from '../src/features/graph/graphPreferencePersistence.ts';

test.after(stopEsbuild);

test('graph preference persistence coalesces trailing writes and flushes on dispose', () => {
  let nextTimer = 1;
  const pending = new Map<number, { callback: () => void; delayMs: number }>();
  const timers: GraphPreferencePersistenceTimers = {
    setTimeout(callback, delayMs) {
      const handle = nextTimer++;
      pending.set(handle, {
        callback: () => {
          pending.delete(handle);
          callback();
        },
        delayMs,
      });
      return handle;
    },
    clearTimeout(handle) {
      pending.delete(handle as number);
    },
  };
  const saved: number[] = [];
  const persister = createGraphPreferencePersister(
    (preferences) => saved.push(preferences.edgeBudget),
    280,
    timers,
  );
  const preferences = (edgeBudget: number): GraphPreferences => ({
    ...DEFAULT_GRAPH_PREFERENCES,
    edgeBudget,
  });

  persister.schedule(preferences(10));
  persister.schedule(preferences(20));
  persister.schedule(preferences(30));
  assert.deepEqual(saved, []);
  assert.equal(pending.size, 1);
  assert.equal([...pending.values()][0]?.delayMs, 280);
  [...pending.values()][0]?.callback();
  assert.deepEqual(saved, [30]);
  assert.equal(pending.size, 0);

  persister.flush();
  assert.deepEqual(saved, [30], 'flush without pending changes must not duplicate writes');

  persister.schedule(preferences(40));
  persister.schedule(preferences(50));
  persister.dispose();
  assert.deepEqual(saved, [30, 50]);
  assert.equal(pending.size, 0, 'dispose must cancel the pending timer and flush once');

  persister.schedule(preferences(60));
  assert.equal(pending.size, 0, 'disposed persisters must ignore later schedules');
  persister.flush();
  assert.deepEqual(saved, [30, 50]);
});

test('queued parent disposal still captures a child cleanup draft before ignoring later writes', async () => {
  const timers: GraphPreferencePersistenceTimers = {
    setTimeout(callback) {
      return setTimeout(callback, 0);
    },
    clearTimeout(handle) {
      clearTimeout(handle as ReturnType<typeof setTimeout>);
    },
  };
  const saved: number[] = [];
  const persister = createGraphPreferencePersister(
    (preferences) => saved.push(preferences.edgeBudget),
    280,
    timers,
  );
  const preferences = (edgeBudget: number): GraphPreferences => ({
    ...DEFAULT_GRAPH_PREFERENCES,
    edgeBudget,
  });

  persister.schedule(preferences(100));
  persister.flush();
  queueMicrotask(() => persister.dispose());

  persister.schedule(preferences(200));
  await Promise.resolve();
  assert.deepEqual(saved, [100, 200]);

  persister.schedule(preferences(300));
  persister.flush();
  assert.deepEqual(saved, [100, 200], 'disposal must prevent later timers and writes');
});

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
});
test.after(() => dom.window.close());

for (const name of [
  'window', 'document', 'navigator', 'Node', 'Element', 'HTMLElement',
  'Event', 'MouseEvent', 'KeyboardEvent', 'getComputedStyle', 'localStorage',
]) {
  Object.defineProperty(globalThis, name, {
    value: (dom.window as unknown as Record<string, unknown>)[name],
    configurable: true,
    writable: true,
  });
}
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const require = createRequire(import.meta.url);
const React = require('react');
const { act } = React;
const { createRoot } = require('react-dom/client');
(globalThis as Record<string, unknown>).__graphTestReact = React;

const ICONS = [
  'AlertTriangle', 'CheckCircle2', 'Info',
  'BookOpen', 'ChevronDown', 'ChevronRight', 'CircleAlert', 'Crosshair', 'Download', 'FileJson2',
  'FileText', 'Filter', 'GitBranch', 'HeartPulse', 'Layers', 'Link2', 'Loader2',
  'Maximize2', 'MessageSquare', 'Network', 'RefreshCw', 'Search', 'SlidersHorizontal',
  'StickyNote', 'X',
];

async function loadGraphSidebar() {
  const fixtures: Record<string, string> = {
    uiLanguage: 'export const useLocaleText = () => (zh, en) => en;',
    'lucide-react': ICONS.map((name) => `export const ${name} = () => null;`).join('\n'),
  };
  const result = await build({
    entryPoints: ['src/features/graph/GraphSidebar.tsx'],
    absWorkingDir: process.cwd(),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    external: ['react', 'react/*', 'react-dom', 'react-dom/*'],
    loader: { '.css': 'empty' },
    write: false,
    logLevel: 'silent',
    plugins: [{
      name: 'graph-sidebar-fixtures',
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, (args) => {
          if (!args.importer) return undefined;
          const name = args.path.replace(/\.(?:tsx?|jsx?)$/, '').split('/').at(-1) ?? '';
          return fixtures[name]
            ? { path: name, namespace: 'graph-sidebar-fixture' }
            : undefined;
        });
        builder.onLoad({ filter: /.*/, namespace: 'graph-sidebar-fixture' }, (args) => ({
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
  return compiled.exports.GraphSidebar as (props: Record<string, unknown>) => unknown;
}

async function loadKnowledgeGraphWorkspace() {
  const fixtures: Record<string, string> = {
    cytoscape: `
      const collection = {
        length: 0,
        addClass() { return this; },
        removeClass() { return this; },
        unselect() { return this; },
        toggleClass() { return this; },
        forEach() {},
        map() { return []; },
        empty() { return true; },
      };
      const instance = {
        destroyed() { return false; },
        nodes() { return collection; },
        edges() { return collection; },
        elements() { return collection; },
        zoom() { return 1; },
        width() { return 1; },
        height() { return 1; },
        fit() {},
        resize() {},
        style() {},
        batch(callback) { if (callback) callback(); },
        destroy() {},
        on() {},
        use() {},
        $id() { return collection; },
        png() { return new Blob(); },
        animate() {},
        renderer() { return {}; },
      };
      export default function cytoscape() { return Object.create(instance); }
    `,
    'lucide-react': ICONS.map((name) => `export const ${name} = () => null;`).join('\n'),
    menu: 'export const Menu = () => null;',
    appEvents: `
      export const NOTE_CHANGED_EVENT = 'note-changed';
      export const OPEN_GRAPH_FOCUS_EVENT = 'open-graph-focus';
      export const consumePendingGraphFocus = () => null;
      export const emitOpenGlobalQaSession = () => {};
      export const emitOpenLibraryPaper = () => {};
    `,
    uiLanguage: `
      export const useAppLocale = () => 'zh-CN';
      export const useLocaleText = () => (zh) => zh;
    `,
    notesDisplay: 'export const noteDisplayTitle = (label) => label;',
    notes: 'export const createNote = async () => ({ id: "note-1" });',
    qaSessions: 'export const upsertQaSession = async () => ({ id: "qa-1" });',
    markdownToTiptap: 'export const parseMarkdownToTiptap = () => ({});',
    knowledgeGraph: `
      export const createKnowledgeGraphRelation = async () => null;
      export const updateKnowledgeGraphRelation = async () => null;
      export const deleteKnowledgeGraphRelation = async () => {};
      export const getKnowledgeGraph = async () => ({ nodes: [], edges: [], metadata: {} });
      export const invalidateKnowledgeGraphCache = async () => {};
    `,
    library: `
      export const backfillLibraryAuthorAffiliations = async () => ({});
      export const fetchAllLibraryReferences = async () => [];
      export const listenLibraryAffiliationProgress = async () => () => {};
      export const listenLibraryReferenceProgress = async () => () => {};
    `,
    ragIndexStatus: 'export const RAG_INDEX_STATUS_UPDATED_EVENT = "rag-index-status";',
    externalWrite: `
      export const EXTERNAL_GRAPH_WRITE_EVENT = 'external-graph-write';
      export const EXTERNAL_LIBRARY_WRITE_EVENT = 'external-library-write';
      export const EXTERNAL_NOTES_WRITE_EVENT = 'external-notes-write';
    `,
    libraryEvents: `
      export const LIBRARY_READING_UPDATED_EVENT = 'library-reading-updated';
      export const NATIVE_PAPER_UPDATED_EVENT = 'native-paper-updated';
      export const LIBRARY_CATEGORIES_UPDATED_EVENT = 'library-categories-updated';
      export const LIBRARY_PAPERS_DELETED_EVENT = 'library-papers-deleted';
      export const LIBRARY_PAPERS_IMPORTED_EVENT = 'library-papers-imported';
      export const LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT = 'library-rag-membership-updated';
    `,
    useTabsStore: `
      const store = { openNoteTab() {} };
      export function useTabsStore(selector) { return selector ? selector(store) : store; }
    `,
    perfTrace: 'export const perfMark = () => {}; export const perfMeasure = () => {};',
    graphPresentation: `
      export const ragStatusLabel = (status) => status;
      export const DEFAULT_GRAPH_FACETS = {
        communityId: null,
        categoryId: null,
        yearMin: null,
        yearMax: null,
        tag: '',
        readingProgress: 'all',
        ragStatus: '',
        minSimilarity: 0,
      };
      export const UNLINKED_PAPERS_CLUSTER_KEY = '__unlinked_papers__';
      export const aggregateGraphByCategory = (snapshot) => snapshot;
      export const buildGraphElements = () => [];
      export const clampGraphLabel = (label) => label;
      export const collapseIsolatedPaperNodes = (snapshot) => ({ snapshot, isolatedCount: 0, isolatedPaperIds: [] });
      export const computeDegreeByNode = () => new Map();
      export const computeGraphSignature = () => '';
      export const countIsolatedPaperNodes = () => 0;
      export const filterGraphSnapshotByFacets = (snapshot) => snapshot;
      export const hasActivePaperFacets = () => false;
      export const isLocalNodeCompatibleWithNodeTypes = () => true;
      export const matchGraphNodeIds = () => new Set();
      export const resolveAggregatedClusterKey = () => null;
      export const resolveLodRatio = () => 0.2;
      export const resolveZoomLabelBudget = () => ({ maxLabels: 18, maxChars: 28 });
      export const selectLodVisibleEdgeIds = () => new Set();
      export const selectNonOverlappingLabelIds = () => new Set();
      export const shouldHideEdgesOnViewport = () => false;
      export const shouldRefreshOnWorkspaceActivate = () => false;
    `,
    graphStyles: `
      export const buildGraphStyles = () => ({});
      export const degradeStylesForWebgl = (styles) => styles;
      export const resolveGraphTheme = () => ({});
    `,
    graphLayout: `
      export const applyStoredPositions = () => {};
      export const cleanupLegacyGraphPositions = () => {};
      export const disposeGraphLayoutClient = () => {};
      export const graphContainerHasSize = () => false;
      export const isDegenerateGraphTopologyLayout = () => false;
      export const persistGraphPositions = () => {};
      export const resolveGraphUpdateLayoutStrategy = () => null;
      export const runGraphLayout = async () => null;
    `,
    graphResearchActions: `
      export const buildGraphGlobalQaSession = () => null;
      export const buildTopicReadingListNote = () => null;
      export const collectClusterPaperNodes = () => [];
      export const collectNeighborhoodPaperNodes = () => [];
    `,
    graphEvents: `
      export const attachGraphEvents = () => () => {};
      export const syncGraphHoverHighlight = () => {};
    `,
    knowledgeGraphMeta: `
      export const formatGraphSamplingSummary = () => '';
      export const readSnapshotMetadata = () => null;
    `,
    GraphSidebar: `
      export const GRAPH_NODE_TYPE_OPTIONS = [
        { type: 'paper', zh: '论文', en: 'Papers' },
        { type: 'note', zh: '笔记', en: 'Notes' },
        { type: 'tag', zh: '标签', en: 'Tags' },
        { type: 'category', zh: '分类', en: 'Categories' },
        { type: 'reference', zh: '参考文献', en: 'References' },
        { type: 'institution', zh: '机构', en: 'Institutions' },
      ];
      export const GRAPH_EDGE_TYPE_OPTIONS = [
        { type: 'related_by_embedding', zh: '语义', en: 'Semantic' },
        { type: 'note_paper', zh: '笔记论文', en: 'Note paper' },
        { type: 'note_link', zh: '笔记链接', en: 'Note link' },
        { type: 'paper_tag', zh: '论文标签', en: 'Paper tag' },
        { type: 'note_tag', zh: '笔记标签', en: 'Note tag' },
        { type: 'paper_category', zh: '论文分类', en: 'Paper category' },
        { type: 'paper_cites_paper', zh: '文献互引', en: 'Citation' },
        { type: 'paper_reference', zh: '参考文献', en: 'Reference' },
        { type: 'co_author', zh: '合著', en: 'Co-author' },
        { type: 'co_author_institution', zh: '机构合著', en: 'Institution co-author' },
        { type: 'cites_institution', zh: '机构互引', en: 'Institution citation' },
        { type: 'custom_relation', zh: '自定义', en: 'Custom' },
      ];
      export function GraphSidebar(props) {
        globalThis.__graphWorkspaceSidebarProps = props;
        return null;
      }
    `,
    GraphInspector: 'export const GraphInspector = () => null;',
    GraphToolbar: 'export const GraphToolbar = () => null;',
    GraphHoverTooltip: `
      export const createGraphHoverChannel = () => ({ publish() {}, dispose() {} });
      export const GraphHoverTooltip = () => null;
    `,
    AuthorAliasWorkbenchModal: `
      export const AuthorAliasWorkbenchModal = () => null;
    `,
  };

  const result = await build({
    entryPoints: ['src/features/graph/KnowledgeGraphWorkspace.tsx'],
    absWorkingDir: process.cwd(),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    external: ['react', 'react/*', 'react-dom', 'react-dom/*'],
    loader: { '.css': 'empty' },
    write: false,
    logLevel: 'silent',
    plugins: [{
      name: 'knowledge-graph-workspace-fixtures',
      setup(builder) {
        const fixturesByPath: Array<[RegExp, string]> = [
          [/^cytoscape$/, 'cytoscape'],
          [/^lucide-react$/, 'lucide-react'],
          [/\/ui\/menu(?:\.tsx?)?$/, 'menu'],
          [/\/app\/appEvents(?:\.ts)?$/, 'appEvents'],
          [/\/i18n\/uiLanguage(?:\.ts)?$/, 'uiLanguage'],
          [/\/notes\/notesDisplay(?:\.ts)?$/, 'notesDisplay'],
          [/\/services\/notes(?:\.ts)?$/, 'notes'],
          [/\/services\/qaSessions(?:\.ts)?$/, 'qaSessions'],
          [/\/shared\/markdownToTiptap\.cjs$/, 'markdownToTiptap'],
          [/\/services\/knowledgeGraph(?:\.ts)?$/, 'knowledgeGraph'],
          [/\/services\/library(?:\.ts)?$/, 'library'],
          [/\/services\/ragIndexStatus(?:\.ts)?$/, 'ragIndexStatus'],
          [/\/services\/externalWrite(?:\.ts)?$/, 'externalWrite'],
          [/\/literature\/libraryEvents(?:\.ts)?$/, 'libraryEvents'],
          [/\/stores\/useTabsStore(?:\.ts)?$/, 'useTabsStore'],
          [/\/utils\/perfTrace(?:\.ts)?$/, 'perfTrace'],
          [/^\.\/graphPresentation(?:\.ts)?$/, 'graphPresentation'],
          [/^\.\/graphStyles(?:\.ts)?$/, 'graphStyles'],
          [/^\.\/graphLayout(?:\.ts)?$/, 'graphLayout'],
          [/^\.\/graphResearchActions(?:\.ts)?$/, 'graphResearchActions'],
          [/^\.\/graphEvents(?:\.ts)?$/, 'graphEvents'],
          [/^\.\/knowledgeGraphMeta(?:\.ts)?$/, 'knowledgeGraphMeta'],
          [/^\.\/GraphSidebar(?:\.tsx)?$/, 'GraphSidebar'],
          [/^\.\/GraphInspector(?:\.tsx)?$/, 'GraphInspector'],
          [/^\.\/GraphToolbar(?:\.tsx)?$/, 'GraphToolbar'],
          [/^\.\/GraphHoverTooltip(?:\.tsx)?$/, 'GraphHoverTooltip'],
          [/^\.\/AuthorAliasWorkbenchModal(?:\.tsx)?$/, 'AuthorAliasWorkbenchModal'],
        ];
        builder.onResolve({ filter: /.*/ }, (args) => {
          if (!args.importer) return undefined;
          const normalized = args.path.replace(/\\/g, '/');
          const matched = fixturesByPath.find(([pattern]) => pattern.test(normalized));
          return matched
            ? { path: matched[1], namespace: 'knowledge-graph-workspace-fixture' }
            : undefined;
        });
        builder.onLoad({ filter: /.*/, namespace: 'knowledge-graph-workspace-fixture' }, (args) => ({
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
  return compiled.exports.default as (props: Record<string, unknown>) => unknown;
}

function setRangeValue(input: HTMLInputElement, value: number) {
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')?.set;
  assert.ok(setter);
  setter.call(input, String(value));
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
}

test('persisted graph sliders update locally during pointer drag and commit only on release', async () => {
  const GraphSidebar = await loadGraphSidebar();
  const forceChanges: Array<[string, number]> = [];
  const edgeChanges: number[] = [];
  const lodChanges: number[] = [];
  const noop = () => {};
  const props = {
    l: (_zh: string, en: string) => en,
    isEnglish: true,
    workspaceActive: true,
    search: '',
    onSearchChange: noop,
    searchMode: 'spotlight',
    onSearchModeChange: noop,
    searchMatchCount: 0,
    onSearchStep: noop,
    viewMode: 'overview',
    onViewModeChange: noop,
    perspective: 'paper',
    perspectives: [{ id: 'paper', zh: '论文', en: 'Paper', descriptionZh: '', descriptionEn: 'Papers' }],
    activePerspective: { id: 'paper', zh: '论文', en: 'Paper', descriptionZh: '', descriptionEn: 'Papers' },
    onPerspectiveChange: noop,
    colorBy: 'category',
    onColorByChange: noop,
    layoutMode: 'global',
    onLayoutModeChange: noop,
    localLayout: 'force',
    onLocalLayoutChange: noop,
    localDepth: 1,
    onLocalDepthChange: noop,
    localNodeId: '',
    nodeTypes: [],
    edgeTypes: [],
    nodeTypeCounts: { paper: 0, note: 0, tag: 0, category: 0, reference: 0 },
    edgeTypeCounts: {},
    enabledNodeTypes: { paper: true, note: false, tag: false, category: false, reference: false },
    enabledEdgeTypes: {},
    onToggleNodeType: noop,
    onToggleEdgeType: noop,
    embeddingNeighbors: 10,
    onEmbeddingNeighborsChange: noop,
    embeddingBridge: true,
    onEmbeddingBridgeChange: noop,
    forces: { gravity: 0.3, repulsion: 10, edgeLength: 180 },
    onForceChange: (key: string, value: number) => forceChanges.push([key, value]),
    onResetForces: noop,
    renderer: 'canvas',
    onRendererChange: noop,
    webglSupported: false,
    edgeBudget: 50000,
    onEdgeBudgetChange: (value: number) => edgeChanges.push(value),
    lodEnabled: true,
    onLodEnabledChange: noop,
    lodRatio: 0.2,
    onLodRatioChange: (value: number) => lodChanges.push(value),
    aggregateThreshold: 1500,
    onAggregateThresholdChange: noop,
    aggregateEnabled: true,
    onAggregateEnabledChange: noop,
    relationSourceNode: null,
    relationTargetNode: null,
    relationTargetSearch: '',
    onRelationTargetSearchChange: noop,
    relationTargetOptions: [],
    relationLabel: 'related',
    onRelationLabelChange: noop,
    relationDescription: '',
    onRelationDescriptionChange: noop,
    relationWorking: false,
    selectedNode: null,
    onUseSelectedAsSource: noop,
    onChooseRelationTarget: noop,
    onCreateRelation: noop,
    collapsedPanels: {
      localDepth: false, communities: false, facets: false, noteHealth: false,
      nodeTypes: false, edgeTypes: false, embedding: false, forces: false,
      performance: false, customRelations: false, graphStats: false,
    },
    onTogglePanel: noop,
    nodeCount: 0,
    edgeCount: 0,
    samplingSummary: '',
    topNodes: [],
    onFocusNode: noop,
    displayNodeLabel: (node: { label: string }) => node.label,
    perf: { snapshotMs: null, elementsMs: null, layoutMs: null, firstFrameMs: null, interactionP50: null, interactionP95: null, layoutStrategy: null },
    referenceSyncProgress: null,
    referenceSyncWorking: false,
    onSyncReferences: noop,
    onRefresh: noop,
    onRerunLayout: noop,
    onFit: noop,
    onFocusSelectedAsLocal: noop,
    onExportPng: noop,
    onExportJson: noop,
    canFocusSelected: false,
  };

  const container = dom.window.document.createElement('div');
  dom.window.document.body.append(container);
  const root = createRoot(container);
  let unmounted = false;
  try {
    await act(async () => {
      root.render(React.createElement(GraphSidebar, props));
    });

    const gravity = container.querySelector<HTMLInputElement>('input[aria-label="Gravity"]');
    assert.ok(gravity);
    await act(async () => {
      gravity.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true, button: 0 }));
      setRangeValue(gravity, 0.75);
      setRangeValue(gravity, 0.82);
    });
    assert.deepEqual(forceChanges, [], 'pointer drag must keep draft local');
    assert.equal(gravity.value, '0.82');
    assert.match(container.textContent ?? '', /0\.82/);

    await act(async () => {
      gravity.dispatchEvent(new dom.window.MouseEvent('pointerup', { bubbles: true, button: 0 }));
    });
    assert.deepEqual(forceChanges, [['gravity', 0.82]]);

    const edgeBudget = container.querySelector<HTMLInputElement>('input[aria-label="Edge budget"]');
    assert.ok(edgeBudget);
    await act(async () => {
      setRangeValue(edgeBudget, 65000);
    });
    assert.deepEqual(edgeChanges, [65000], 'keyboard/programmatic changes commit immediately');

    const lod = container.querySelector<HTMLInputElement>('input[aria-label="LOD keep ratio"]');
    assert.ok(lod);
    await act(async () => {
      lod.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true, button: 0 }));
      setRangeValue(lod, 45);
    });
    assert.deepEqual(lodChanges, []);
    await act(async () => {
      lod.dispatchEvent(new dom.window.MouseEvent('pointercancel', { bubbles: true, button: 0 }));
    });
    assert.deepEqual(lodChanges, [0.45]);

    const repulsion = container.querySelector<HTMLInputElement>('input[aria-label="Repulsion"]');
    assert.ok(repulsion);
    await act(async () => {
      repulsion.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true, button: 0 }));
      setRangeValue(repulsion, 14);
    });
    assert.deepEqual(forceChanges, [['gravity', 0.82]]);
    unmounted = true;
    await act(async () => root.unmount());
    assert.deepEqual(
      forceChanges.at(-1),
      ['repulsion', 14],
      'unmounting while a slider drag is pending must flush the draft',
    );
  } finally {
    if (!unmounted) {
      await act(async () => root.unmount());
    }
    container.remove();
  }
});

test('StrictMode remount keeps graph preference scheduling alive after the first cleanup', async () => {
  const storageKey = 'paperquay-graph-preferences-v1';
  dom.window.localStorage.removeItem(storageKey);
  const originalGetContext = dom.window.HTMLCanvasElement.prototype.getContext;
  dom.window.HTMLCanvasElement.prototype.getContext = () => null;
  const previousResizeObserver = (globalThis as Record<string, unknown>).ResizeObserver;
  const previousMutationObserver = (globalThis as Record<string, unknown>).MutationObserver;
  (globalThis as Record<string, unknown>).ResizeObserver = class FakeResizeObserver {
    observe() {}
    disconnect() {}
  };
  (globalThis as Record<string, unknown>).MutationObserver = dom.window.MutationObserver;
  delete (globalThis as Record<string, any>).__graphWorkspaceSidebarProps;

  const container = dom.window.document.createElement('div');
  dom.window.document.body.append(container);
  const root = createRoot(container);
  let unmounted = false;
  try {
    const KnowledgeGraphWorkspace = await loadKnowledgeGraphWorkspace();
    await act(async () => {
      root.render(React.createElement(
        React.StrictMode,
        null,
        React.createElement(KnowledgeGraphWorkspace, { workspaceActive: false }),
      ));
      await Promise.resolve();
    });
    const controls = container.querySelector<HTMLButtonElement>('button[aria-expanded="false"]');
    if (controls) await act(async () => controls.click());
    const sidebarProps = (globalThis as Record<string, any>).__graphWorkspaceSidebarProps as
      | { onEdgeBudgetChange?: (value: number) => void }
      | undefined;
    assert.ok(sidebarProps?.onEdgeBudgetChange);

    await act(async () => {
      sidebarProps.onEdgeBudgetChange?.(65_000);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 340));
    });

    const saved = JSON.parse(dom.window.localStorage.getItem(storageKey) ?? 'null');
    assert.equal(
      saved?.edgeBudget,
      65_000,
      'a preference change after StrictMode setup-cleanup-setup must still persist',
    );

    unmounted = true;
    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });
  } finally {
    if (!unmounted) {
      await act(async () => {
        root.unmount();
        await Promise.resolve();
      });
    }
    dom.window.HTMLCanvasElement.prototype.getContext = originalGetContext;
    if (previousResizeObserver === undefined) {
      delete (globalThis as Record<string, unknown>).ResizeObserver;
    } else {
      (globalThis as Record<string, unknown>).ResizeObserver = previousResizeObserver;
    }
    if (previousMutationObserver === undefined) {
      delete (globalThis as Record<string, unknown>).MutationObserver;
    } else {
      (globalThis as Record<string, unknown>).MutationObserver = previousMutationObserver;
    }
    delete (globalThis as Record<string, any>).__graphWorkspaceSidebarProps;
    dom.window.localStorage.removeItem(storageKey);
    container.remove();
  }
});
