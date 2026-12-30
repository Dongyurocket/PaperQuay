import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

import {
  buildGraphElements,
  clampGraphLabel,
  collapseIsolatedPaperNodes,
  computeGraphSignature,
  countIsolatedPaperNodes,
  isLocalNodeCompatibleWithNodeTypes,
  MAX_OVERVIEW_HUB_LABELS,
  MAX_OVERVIEW_LABEL_CHARS,
  resolveZoomLabelBudget,
  selectNonOverlappingLabelIds,
  shouldRefreshOnWorkspaceActivate,
  UNLINKED_PAPERS_CLUSTER_ID,
} from '../src/features/graph/graphPresentation.ts';
import {
  isDegenerateGraphLayout,
  packDisconnectedComponents,
} from '../src/features/graph/graphLayoutMessages.ts';
import {
  GRAPH_POSITIONS_STORAGE_KEY,
  LEGACY_GRAPH_POSITIONS_STORAGE_KEY,
  LEGACY_GRAPH_POSITIONS_V2_STORAGE_KEY,
  persistGraphPositions,
  quantizeGraphCoordinate,
} from '../src/features/graph/graphLayout.ts';
import {
  createGraphLayoutClient,
  type LayoutWorkerLike,
} from '../src/features/graph/graphLayoutRunner.ts';
import {
  collectNeighborhoodPaperNodes,
} from '../src/features/graph/graphResearchActions.ts';
import type { KnowledgeGraphSnapshot } from '../src/types/knowledgeGraph.ts';
import type { AuthorAlias, AuthorVariantCandidateGroup } from '../src/types/library.ts';

test.after(stopEsbuild);

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);
const axe = require('axe-core');

const dom = new JSDOM('<!doctype html><html lang="zh-CN"><body></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
  runScripts: 'dangerously',
});
test.after(() => dom.window.close());
dom.window.eval(axe.source);

for (const name of [
  'window', 'document', 'navigator', 'Node', 'Element', 'HTMLElement',
  'HTMLInputElement', 'HTMLButtonElement', 'Event', 'CustomEvent',
  'KeyboardEvent', 'MouseEvent', 'PointerEvent', 'MutationObserver',
  'getComputedStyle', 'localStorage', 'requestAnimationFrame', 'cancelAnimationFrame',
]) {
  const value = (dom.window as unknown as Record<string, unknown>)[name];
  if (value !== undefined) {
    Object.defineProperty(globalThis, name, {
      value,
      configurable: true,
      writable: true,
    });
  }
}
if (typeof (globalThis as Record<string, unknown>).ResizeObserver === 'undefined') {
  (globalThis as Record<string, unknown>).ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const React = require('react');
const { act } = React;
const { createRoot } = require('react-dom/client');

let currentLocale: 'zh-CN' | 'en-US' = 'zh-CN';
(globalThis as Record<string, unknown>).__pqB4GraphLocale = () => currentLocale;

const LUCIDE_EXPORTS = [
  'AlertTriangle', 'ArrowDownUp', 'BookOpen', 'Check', 'CheckCircle2', 'ChevronDown', 'ChevronRight',
  'CircleAlert', 'Crosshair', 'Download', 'ExternalLink', 'FileJson2', 'FilePlus2',
  'FileText', 'Filter', 'GitBranch', 'HeartPulse', 'Info', 'Layers', 'LayoutGrid',
  'Link2', 'Loader2', 'Maximize2', 'MessageSquare', 'Minus', 'MoreHorizontal',
  'Network', 'Plus', 'RefreshCw', 'Search', 'SlidersHorizontal', 'Sparkles',
  'Square', 'SquareCheck', 'SquareMinus', 'StickyNote', 'Trash2', 'X',
].map((name) => `export const ${name} = () => null;`).join('\n');

async function loadBundledModule(
  entryPoint: string,
  mocks: Record<string, string> = {},
): Promise<Record<string, any>> {
  const allMocks: Record<string, string> = {
    uiLanguage: `
      const localeFn = (zh, en) => (globalThis.__pqB4GraphLocale() === 'en-US' ? en : zh);
      export const useLocaleText = () => localeFn;
      export const useAppLocale = () => globalThis.__pqB4GraphLocale();
    `,
    'lucide-react': LUCIDE_EXPORTS,
    ...mocks,
  };

  const result = await build({
    entryPoints: [entryPoint],
    absWorkingDir: repoRoot,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    external: ['react', 'react/*', 'react-dom', 'react-dom/*'],
    loader: { '.css': 'empty' },
    write: false,
    logLevel: 'silent',
    plugins: [{
      name: 'batch4-graph-ui-mocks',
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, (args) => {
          if (!args.importer) return undefined;
          if (Object.prototype.hasOwnProperty.call(allMocks, args.path)) {
            return { path: args.path, namespace: 'batch4-graph-mock' };
          }
          const name = args.path.replace(/\.(?:tsx?|jsx?)$/, '').split('/').at(-1) ?? '';
          if (Object.prototype.hasOwnProperty.call(allMocks, name)) {
            return { path: name, namespace: 'batch4-graph-mock' };
          }
          return undefined;
        });
        builder.onLoad({ filter: /.*/, namespace: 'batch4-graph-mock' }, (args) => ({
          contents: allMocks[args.path],
          loader: 'js',
        }));
      },
    }],
  });

  const compiled = { exports: {} as Record<string, any> };
  new Function('require', 'module', 'exports', result.outputFiles[0].text)(require, compiled, compiled.exports);
  return compiled.exports;
}

async function mountComponent(Component: any, props: Record<string, unknown>) {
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
// 1. KG-01: Label budget, clamping, 2D collision avoidance, isolated grid & cluster
// ============================================================================

test('KG-01: 258-paper overview caps hub labels, clamps to <=28 chars, preserves full label, and avoids 2D screen-space collisions', () => {
  const nodes = Array.from({ length: 258 }, (_, index) => ({
    id: `paper:${index}`,
    type: 'paper' as const,
    label: `Aeroacoustic Rotor Broadband Noise Prediction Study Number ${index} Extended Title`,
    size: index < 80 ? 36 : 24,
    degree: 258 - index,
  }));
  const snapshot: KnowledgeGraphSnapshot = { generatedAt: 1, nodes, edges: [] };
  const elements = buildGraphElements(snapshot, { localizeNodeLabel: (item) => item.label });

  const labeled = elements.filter((item) => Boolean(item.data.displayLabel));
  assert.ok(labeled.length <= MAX_OVERVIEW_HUB_LABELS, `expected <= ${MAX_OVERVIEW_HUB_LABELS} hub labels, got ${labeled.length}`);
  assert.ok(labeled.length >= 8);
  for (const item of labeled) {
    assert.ok(
      String(item.data.displayLabel).length <= MAX_OVERVIEW_LABEL_CHARS,
      `displayLabel should be <= ${MAX_OVERVIEW_LABEL_CHARS} chars`,
    );
    assert.ok(
      String(item.data.label).includes('Extended Title'),
      'full title must be preserved in data.label for hover/selection expansion',
    );
  }

  assert.equal(clampGraphLabel('Short title'), 'Short title');
  assert.ok(clampGraphLabel('A very long academic paper title that definitely exceeds twenty eight chars').length <= 28);
  assert.equal(resolveZoomLabelBudget(0.4, 258).maxLabels, 18);

  // 2D collision avoidance: 20 stacked nodes at identical screen position -> only 1 unpinned + any pinned survive.
  const overlapping = Array.from({ length: 20 }, (_, index) => ({
    id: `p:${index}`,
    x: 200 + (index % 3) * 4,
    y: 200 + (index % 2) * 3,
    priority: 100 - index,
    label: clampGraphLabel(`Paper Title Number ${index}`),
    pinned: index === 15,
  }));
  const kept = selectNonOverlappingLabelIds(overlapping, { maxLabels: 18 });
  assert.ok(kept.has('p:15'), 'pinned selected/hovered node label must always stay visible');
  assert.equal(kept.size, 1, 'overlapping unpinned candidates behind pinned box must be suppressed');
});

test('KG-01: isolated nodes pack into a compact 2D grid block (never a degenerate single line) and support collapsible Unlinked papers cluster', () => {
  const connectedNodes = [
    { id: 'c1' }, { id: 'c2' }, { id: 'c3' }, { id: 'c4' },
  ];
  const isolatedNodes = Array.from({ length: 36 }, (_, index) => ({ id: `iso:${index}` }));
  const edges = [
    { source: 'c1', target: 'c2' },
    { source: 'c2', target: 'c3' },
    { source: 'c3', target: 'c4' },
    { source: 'c4', target: 'c1' },
  ];
  const positions = [
    { id: 'c1', x: 0, y: 0 },
    { id: 'c2', x: 200, y: 0 },
    { id: 'c3', x: 200, y: 200 },
    { id: 'c4', x: 0, y: 200 },
    ...isolatedNodes.map((node, index) => ({ id: node.id, x: index * 10, y: 0 })),
  ];

  const packed = packDisconnectedComponents([...connectedNodes, ...isolatedNodes], edges, positions, { gap: 60 });
  const packedIso = packed.filter((point) => point.id.startsWith('iso:'));
  assert.equal(packedIso.length, 36);
  assert.equal(isDegenerateGraphLayout(packedIso), false, '36 isolated nodes must form a 2D grid, not a rigid horizontal line');
  const uniqueRows = new Set(packedIso.map((point) => Math.round(point.y)));
  assert.ok(uniqueRows.size >= 4, `expected multi-row 2D grid for 36 isolated nodes, got ${uniqueRows.size} row(s)`);

  // Collapsible unlinked papers cluster
  const snapshot: KnowledgeGraphSnapshot = {
    generatedAt: 1,
    nodes: [
      { id: 'paper:1', type: 'paper', paperId: '1', label: 'Connected A' },
      { id: 'paper:2', type: 'paper', paperId: '2', label: 'Connected B' },
      { id: 'paper:3', type: 'paper', paperId: '3', label: 'Isolated C' },
      { id: 'paper:4', type: 'paper', paperId: '4', label: 'Isolated D' },
    ],
    edges: [{ id: 'e1', source: 'paper:1', target: 'paper:2', type: 'paper_cites_paper', label: 'cites' }],
  };
  assert.equal(countIsolatedPaperNodes(snapshot), 2);
  const collapsed = collapseIsolatedPaperNodes(snapshot, { label: 'Unlinked papers (2)' });
  assert.equal(collapsed.isolatedCount, 2);
  assert.deepEqual(collapsed.isolatedPaperIds, ['3', '4']);
  assert.equal(collapsed.snapshot.nodes.length, 3);
  const clusterNode = collapsed.snapshot.nodes.find((item) => item.id === UNLINKED_PAPERS_CLUSTER_ID);
  assert.ok(clusterNode?.isAggregatedCluster);
  assert.equal(clusterNode?.paperCount, 2);

  // Perspective localNodeId compatibility
  assert.equal(isLocalNodeCompatibleWithNodeTypes('note:1', { paper: true, note: false, tag: false, category: false, reference: false, institution: false }), false);
  assert.equal(isLocalNodeCompatibleWithNodeTypes('paper:1', { paper: true, note: false, tag: false, category: false, reference: false, institution: false }), true);
  assert.equal(isLocalNodeCompatibleWithNodeTypes('institution:mit', { paper: false, note: false, tag: false, category: false, reference: false, institution: true }), true);
});

// ============================================================================
// 2. KG-02 & KG-01/05 UI: Workspace activation cache guard, legend decoupling,
//    Custom exits Focus, custom relations default on + optimistic lock
// ============================================================================

test('KG-01/02/05 UI: KnowledgeGraphWorkspace avoids double get on activate, decouples legend from perspective, exits Focus on Custom, defaults custom_relation on, and sends expectedUpdatedAt', async (t) => {
  currentLocale = 'zh-CN';
  const getGraphCalls: unknown[] = [];
  let invalidateCalls = 0;
  const updateCalls: Array<{ id: string; request: Record<string, unknown> }> = [];
  const deleteCalls: Array<{ id: string; expectedUpdatedAt: unknown }> = [];
  let latestSidebarProps: any = null;
  let latestInspectorProps: any = null;
  let latestToolbarProps: any = null;

  const sampleSnapshot: KnowledgeGraphSnapshot = {
    generatedAt: 1,
    nodes: [
      { id: 'paper:p1', type: 'paper', paperId: 'p1', label: 'Paper 1' },
      { id: 'paper:p2', type: 'paper', paperId: 'p2', label: 'Paper 2' },
    ],
    edges: [
      {
        id: 'rel-1',
        source: 'paper:p1',
        target: 'paper:p2',
        type: 'custom_relation',
        label: 'extends',
        description: 'base',
        weight: 0.7,
        updatedAt: 1700000123456,
      },
    ],
  };

  (globalThis as Record<string, unknown>).__b4CaptureSidebar = (p: any) => { latestSidebarProps = p; };
  (globalThis as Record<string, unknown>).__b4CaptureInspector = (p: any) => { latestInspectorProps = p; };
  (globalThis as Record<string, unknown>).__b4CaptureToolbar = (p: any) => { latestToolbarProps = p; };
  (globalThis as Record<string, unknown>).__b4GetGraph = (req: unknown) => {
    getGraphCalls.push(req);
    return Promise.resolve(sampleSnapshot);
  };
  (globalThis as Record<string, unknown>).__b4Invalidate = () => {
    invalidateCalls += 1;
    return Promise.resolve();
  };
  (globalThis as Record<string, unknown>).__b4UpdateRel = (id: string, request: Record<string, unknown>) => {
    updateCalls.push({ id, request });
    return Promise.resolve({ ...sampleSnapshot.edges[0], ...request, updatedAt: 1700000999999 });
  };
  (globalThis as Record<string, unknown>).__b4DeleteRel = (id: string, expectedUpdatedAt: unknown) => {
    deleteCalls.push({ id, expectedUpdatedAt });
    return Promise.resolve({ deleted: true });
  };

  const { default: KnowledgeGraphWorkspace } = await loadBundledModule(
    'src/features/graph/KnowledgeGraphWorkspace.tsx',
    {
      cytoscape: `
        export default function cytoscape() {
          const empty = {
            length: 0,
            [Symbol.iterator]() { return [][Symbol.iterator](); },
            empty: () => true,
            nonempty: () => false,
            remove() {},
            add() {},
            select() {},
            unselect() {},
            removeClass() { return this; },
            addClass() { return this; },
            toggleClass() { return this; },
            forEach() {},
            map() { return []; },
            filter() { return this; },
            data() { return undefined; },
            connectedNodes() { return this; },
            neighborhood() { return this; },
          };
          return {
            elements: () => empty,
            nodes: () => empty,
            edges: () => empty,
            $id: () => empty,
            $: () => empty,
            add() {},
            batch(fn) { fn(); },
            style() {},
            resize() {},
            fit() {},
            zoom: () => 1,
            width: () => 800,
            height: () => 600,
            on() {},
            off() {},
            destroy() {},
            destroyed: () => false,
          };
        }
      `,
      menu: 'export const Menu = () => null;',
      appEvents: `
        export const NOTE_CHANGED_EVENT = 'note-changed';
        export const OPEN_GRAPH_FOCUS_EVENT = 'open-graph-focus';
        export const consumePendingGraphFocus = () => null;
        export const emitOpenGlobalQaSession = () => {};
        export const emitOpenLibraryPaper = () => {};
      `,
      notesDisplay: 'export const noteDisplayTitle = (label) => label;',
      notes: 'export const createNote = async () => ({ id: "n1" });',
      qaSessions: 'export const upsertQaSession = async () => ({ id: "q1" });',
      markdownToTiptap: 'export const parseMarkdownToTiptap = () => ({});',
      knowledgeGraph: `
        export const getKnowledgeGraph = (req) => globalThis.__b4GetGraph(req);
        export const invalidateKnowledgeGraphCache = () => globalThis.__b4Invalidate();
        export const createKnowledgeGraphRelation = async (req) => ({ id: 'rel-new', type: 'custom_relation', ...req, updatedAt: 99 });
        export const updateKnowledgeGraphRelation = (id, req) => globalThis.__b4UpdateRel(id, req);
        export const deleteKnowledgeGraphRelation = (id, ts) => globalThis.__b4DeleteRel(id, ts);
      `,
      library: `
        export const backfillLibraryAuthorAffiliations = async () => ({ updated: 0, skipped: 0, failed: 0 });
        export const fetchAllLibraryReferences = async () => ({ fetched: 0, skipped: 0, failed: 0 });
        export const listenLibraryAffiliationProgress = async () => () => {};
        export const listenLibraryReferenceProgress = async () => () => {};
      `,
      ragIndexStatus: 'export const RAG_INDEX_STATUS_UPDATED_EVENT = "rag-status";',
      externalWrite: `
        export const EXTERNAL_GRAPH_WRITE_EVENT = 'ext-graph';
        export const EXTERNAL_LIBRARY_WRITE_EVENT = 'ext-lib';
        export const EXTERNAL_NOTES_WRITE_EVENT = 'ext-notes';
      `,
      libraryEvents: `
        export const LIBRARY_READING_UPDATED_EVENT = 'lib-reading';
        export const NATIVE_PAPER_UPDATED_EVENT = 'paper-updated';
        export const LIBRARY_CATEGORIES_UPDATED_EVENT = 'lib-categories-updated';
        export const LIBRARY_PAPERS_DELETED_EVENT = 'lib-papers-deleted';
        export const LIBRARY_PAPERS_IMPORTED_EVENT = 'lib-papers-imported';
        export const LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT = 'lib-rag-membership-updated';
      `,
      useTabsStore: 'export const useTabsStore = (sel) => sel({ openNoteTab() {} });',
      perfTrace: 'export const perfMark = () => {}; export const perfMeasure = () => {};',
      graphLayout: `
        export const applyStoredPositions = () => 0;
        export const cleanupLegacyGraphPositions = () => {};
        export const disposeGraphLayoutClient = () => {};
        export const graphContainerHasSize = () => false;
        export const isDegenerateGraphTopologyLayout = () => false;
        export const persistGraphPositions = () => {};
        export const resolveGraphUpdateLayoutStrategy = () => ({ strategy: 'full', useCache: false, incremental: false, fit: true, overlapRatio: 0 });
        export const runGraphLayout = async () => null;
      `,
      graphEvents: 'export const attachGraphEvents = () => () => {}; export const syncGraphHoverHighlight = () => {};',
      GraphSidebar: `
        export const GRAPH_NODE_TYPE_OPTIONS = [
          { type: 'paper', zh: '文献', en: 'Papers' },
          { type: 'note', zh: '笔记', en: 'Notes' },
          { type: 'tag', zh: '标签', en: 'Tags' },
          { type: 'category', zh: '分类', en: 'Collections' },
          { type: 'reference', zh: '引用', en: 'References' },
          { type: 'institution', zh: '机构', en: 'Institutions' },
        ];
        export const GRAPH_EDGE_TYPE_OPTIONS = [
          { type: 'co_author', zh: '共同作者', en: 'Co-authors' },
          { type: 'co_author_institution', zh: '跨机构合著', en: 'Cross-Institution' },
          { type: 'cites_institution', zh: '机构互引', en: 'Institution Citations' },
          { type: 'related_by_embedding', zh: '语义相似', en: 'Embedding' },
          { type: 'note_paper', zh: '笔记引用', en: 'Note Paper' },
          { type: 'note_link', zh: '笔记链接', en: 'Note Links' },
          { type: 'paper_tag', zh: '文献标签', en: 'Paper Tags' },
          { type: 'note_tag', zh: '笔记标签', en: 'Note Tags' },
          { type: 'paper_category', zh: '分类', en: 'Collections' },
          { type: 'paper_cites_paper', zh: '文献互引', en: 'Citations' },
          { type: 'paper_reference', zh: '外部参考文献', en: 'References' },
          { type: 'custom_relation', zh: '自定义关系', en: 'Custom Relations' },
        ];
        export function GraphSidebar(props) { globalThis.__b4CaptureSidebar(props); return null; }
      `,
      GraphInspector: 'export function GraphInspector(props) { globalThis.__b4CaptureInspector(props); return null; }',
      GraphToolbar: 'export function GraphToolbar(props) { globalThis.__b4CaptureToolbar(props); return null; }',
      GraphHoverTooltip: 'export const createGraphHoverChannel = () => ({ publish() {}, dispose() {} }); export const GraphHoverTooltip = () => null;',
      AuthorAliasWorkbenchModal: 'export const AuthorAliasWorkbenchModal = () => null;',
    },
  );

  // Mount hidden -> activate -> single getKnowledgeGraph call, zero cache invalidation.
  const view = await mountComponent(KnowledgeGraphWorkspace, { workspaceActive: false });
  const controls = [...view.container.querySelectorAll('button')].find((button) => button.textContent === '图谱设置');
  if (controls) await act(async () => controls.click());
  t.after(() => view.unmount());
  assert.equal(getGraphCalls.length, 0);

  await view.render({ workspaceActive: true });
  assert.equal(getGraphCalls.length, 1, 'initial activation must fetch graph exactly once');
  assert.equal(invalidateCalls, 0, 'activation must not unconditionally invalidate backend cache');

  // KG-05: custom_relation is enabled by default in paper perspective
  assert.equal(latestSidebarProps.perspective, 'paper');
  assert.equal(latestSidebarProps.enabledEdgeTypes.custom_relation, true);

  // Switch away and back WITHOUT mutations -> zero extra fetches!
  await view.render({ workspaceActive: false });
  await view.render({ workspaceActive: true });
  assert.equal(getGraphCalls.length, 1, 're-activating clean workspace must reuse snapshot');
  assert.equal(invalidateCalls, 0);

  // Switch away, fire mutation event while hidden, switch back -> exactly 1 refresh, 0 invalidate calls!
  await view.render({ workspaceActive: false });
  await act(async () => {
    dom.window.dispatchEvent(new dom.window.CustomEvent('paper-updated'));
  });
  await view.render({ workspaceActive: true });
  assert.equal(getGraphCalls.length, 2, 'dirty hidden workspace must refresh once on activate');
  assert.equal(invalidateCalls, 0);

  // KG-01: Toggling a legend edge type must NOT mutate perspective to 'custom'
  await act(async () => {
    latestToolbarProps.onToggleEdgeType('paper_cites_paper');
  });
  assert.equal(latestSidebarProps.perspective, 'paper', 'legend toggle must remain decoupled from perspective');
  assert.equal(latestSidebarProps.enabledEdgeTypes.paper_cites_paper, false);

  // KG-01: Focus mode can be exited via View Mode -> Custom
  await act(async () => {
    latestInspectorProps.onFocusLocal(sampleSnapshot.nodes[0]);
  });
  assert.equal(latestSidebarProps.viewMode, 'focus');
  await act(async () => {
    latestSidebarProps.onViewModeChange('custom');
  });
  assert.equal(latestSidebarProps.layoutMode, 'global', 'Custom view mode must exit Focus mode');
  assert.equal(latestSidebarProps.viewMode, 'custom');
  assert.equal(latestSidebarProps.perspective, 'paper');
  assert.equal(latestSidebarProps.enabledEdgeTypes.paper_cites_paper, false);

  // KG-01: Switching perspective clears incompatible localNodeId
  await act(async () => {
    latestSidebarProps.onPerspectiveChange('note');
  });
  await act(async () => {
    latestInspectorProps.onFocusLocal({ id: 'note:n1', type: 'note', label: 'Note 1' });
  });
  assert.equal(latestSidebarProps.localNodeId, 'note:n1');
  await act(async () => {
    latestSidebarProps.onPerspectiveChange('paper');
  });
  assert.equal(latestSidebarProps.localNodeId, '', 'incompatible note localNodeId must be cleared when switching to paper perspective');
  assert.equal(latestSidebarProps.layoutMode, 'global');

  // KG-05: Editing & deleting custom relations pass expectedUpdatedAt and do NOT call invalidateKnowledgeGraphCache
  await act(async () => {
    latestInspectorProps.onSelectEdge(sampleSnapshot.edges[0]);
  });
  await act(async () => {
    latestInspectorProps.onEdgeEditChange({
      label: 'refines',
      description: 'updated',
      weight: 0.85,
      working: false,
    });
  });
  await act(async () => {
    latestInspectorProps.onSaveEdgeEdit();
  });
  assert.equal(updateCalls.length, 1);
  assert.equal(updateCalls[0].request.expectedUpdatedAt, 1700000123456);
  assert.equal(invalidateCalls, 0);

  await act(async () => {
    latestInspectorProps.onDeleteRelation('rel-1');
  });
  assert.equal(deleteCalls.length, 1);
  assert.equal(deleteCalls[0].expectedUpdatedAt, 1700000999999);
  assert.equal(invalidateCalls, 0);

  // Pure helper polarity
  assert.equal(shouldRefreshOnWorkspaceActivate(false, true, false), false);
  assert.equal(shouldRefreshOnWorkspaceActivate(false, true, true), true);
});

// ============================================================================
// 3. KG-03 & FEAT-03 UI: AuthorAliasWorkbenchModal + Sidebar & Library entries + axe-core
// ============================================================================

test('KG-03/FEAT-03 UI: AuthorAliasWorkbenchModal merges East Asian variants, deletes rules, passes axe-core with 0 violations, and mounts from GraphSidebar & LiteratureToolbar', async (t) => {
  currentLocale = 'zh-CN';
  const upserts: unknown[] = [];
  const deletes: string[] = [];
  let changedCalls = 0;

  const mockCandidates: AuthorVariantCandidateGroup[] = [
    {
      surname: 'ahn',
      canonicalSuggestion: {
        canonicalKey: 'chi-hyun ahn',
        canonicalName: 'Chi-Hyun Ahn',
        canonicalOrcid: '0000-0001-2345-6789',
      },
      confidence: 'high',
      highAmbiguitySurname: false,
      sharedCoAuthorCount: 3,
      sharedInstitutionCount: 1,
      totalPaperCount: 5,
      variants: [
        {
          key: 'chi-hyun ahn',
          nameKey: 'chi-hyun ahn',
          name: 'Chi-Hyun Ahn',
          orcid: '0000-0001-2345-6789',
          paperCount: 3,
          samplePaperIds: ['p1', 'p2', 'p3'],
          affiliations: ['Seoul National University'],
        },
        {
          key: 'chihyun ahn',
          nameKey: 'chihyun ahn',
          name: 'Chihyun Ahn',
          orcid: null,
          paperCount: 2,
          samplePaperIds: ['p4', 'p5'],
          affiliations: ['Seoul National University'],
        },
      ],
    },
  ];
  mockCandidates[0].variants.push({
    ...mockCandidates[0].variants[1], key: 'c ahn', nameKey: 'c ahn', name: 'C Ahn',
    affiliations: ['Different university'],
  });
  const mockAliases: AuthorAlias[] = [
    {
      aliasKey: 'sangjoon shin',
      canonicalKey: 'sang joon shin',
      canonicalName: 'Sang Joon Shin',
      canonicalOrcid: null,
      createdAt: 1,
      updatedAt: 2,
    },
  ];

  (globalThis as Record<string, unknown>).__b4ListAliases = () => Promise.resolve(mockAliases);
  (globalThis as Record<string, unknown>).__b4FindCandidates = () => Promise.resolve(mockCandidates);
  (globalThis as Record<string, unknown>).__b4UpsertAlias = (req: unknown) => {
    upserts.push(req);
    return Promise.resolve({ aliasKey: 'chihyun ahn', canonicalKey: 'chi-hyun ahn', canonicalName: 'Chi-Hyun Ahn', canonicalOrcid: '0000-0001-2345-6789', createdAt: 1, updatedAt: 2 });
  };
  (globalThis as Record<string, unknown>).__b4DeleteAlias = (key: string) => {
    deletes.push(key);
    return Promise.resolve({ deleted: true });
  };

  const { AuthorAliasWorkbenchModal } = await loadBundledModule(
    'src/features/graph/AuthorAliasWorkbenchModal.tsx',
    {
      confirmHost: 'export const confirmAction = () => globalThis.__b4ConfirmAlias();',
      library: `
        export const listAuthorAliases = () => globalThis.__b4ListAliases();
        export const findAuthorVariantCandidates = () => globalThis.__b4FindCandidates();
        export const upsertAuthorAlias = (req) => globalThis.__b4UpsertAlias(req);
        export const deleteAuthorAlias = (key) => globalThis.__b4DeleteAlias(key);
      `,
      toast: `
        const fn = () => {};
        fn.success = () => {};
        fn.info = () => {};
        fn.error = () => {};
        export const toast = fn;
      `,
      commands: 'export const registerOpenDialogChecker = () => {};',
    },
  );

  const modalView = await mountComponent(AuthorAliasWorkbenchModal, {
    open: true,
    onClose: () => {},
    onChanged: () => { changedCalls += 1; },
  });
  t.after(() => modalView.unmount());

  // Wait for async loadData
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

  const dialogEl = dom.window.document.body.querySelector('[role="dialog"]') as HTMLElement;
  assert.ok(dialogEl, 'AuthorAliasWorkbenchModal must render an accessible dialog');
  assert.ok(dialogEl.textContent?.includes('Chi-Hyun Ahn'));
  assert.ok(dialogEl.textContent?.includes('Chihyun Ahn'));
  assert.ok(dialogEl.textContent?.includes('Seoul National University'));

  // Run axe-core WCAG 2.1 AA check on the open modal -> 0 violations
  const axeResult = await (dom.window as any).axe.run(dialogEl, {
    rules: { 'color-contrast': { enabled: false }, region: { enabled: false } },
  });
  assert.deepEqual(Array.from(axeResult.violations), [], 'AuthorAliasWorkbenchModal must have 0 axe-core violations');

  const excluded = dialogEl.querySelector<HTMLInputElement>('input[aria-label="合并 C Ahn"]');
  assert.ok(excluded);
  await act(async () => excluded.click());
  assert.equal(excluded.checked, false);
  // Only the selected variant is written.
  const mergeButton = [...dialogEl.querySelectorAll('button')].find((btn) => btn.textContent?.includes('确认合并')) as HTMLButtonElement;
  assert.ok(mergeButton);
  await act(async () => {
    mergeButton.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  assert.equal(upserts.length, 1);
  assert.equal((upserts[0] as any).aliasKey, 'chihyun ahn');
  assert.equal((upserts[0] as any).canonicalName, 'Chi-Hyun Ahn');
  assert.equal(changedCalls, 1);

  // Switch to Existing rules tab and delete rule
  const rulesTab = [...dialogEl.querySelectorAll('[role="tab"]')].find((el) => el.textContent?.includes('已有规则')) as HTMLButtonElement;
  assert.ok(rulesTab);
  await act(async () => { rulesTab.click(); });
  assert.ok(dialogEl.textContent?.includes('Sang Joon Shin'));
  const deleteBtn = dialogEl.querySelector('button[aria-label*="sangjoon shin"]') as HTMLButtonElement;
  assert.ok(deleteBtn);
  let allowDelete = false;
  (globalThis as Record<string, unknown>).__b4ConfirmAlias = () => Promise.resolve(allowDelete);
  t.after(() => { delete (globalThis as Record<string, unknown>).__b4ConfirmAlias; });
  await act(async () => deleteBtn.click());
  assert.deepEqual(deletes, []);
  allowDelete = true;
  await act(async () => {
    deleteBtn.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  assert.deepEqual(deletes, ['sangjoon shin']);
  assert.equal(changedCalls, 2);

  // Verify LiteratureToolbar More menu includes Author variants & aliases trigger
  let toolbarOpened = 0;
  const { default: LiteratureToolbar } = await loadBundledModule(
    'src/features/literature/components/LiteratureToolbar.tsx',
    {
      commands: 'export const registerCommands = () => () => {};',
      toast: 'export const toast = () => {};',
      LiteratureFilterPopover: 'export default function LiteratureFilterPopover() { return null; }',
    },
  );
  const toolbarView = await mountComponent(LiteratureToolbar, {
    working: false,
    total: 10,
    libraryTotal: 10,
    selectAllState: 'none',
    search: '',
    onSearch: () => {},
    filters: {
      favorite: false, recentlyRead: false, tagIds: [], tagMatchMode: 'any', excludeTagIds: [],
      tiers: [], yearFrom: null, yearTo: null, itemTypes: [], readStatus: null,
      hasPdf: false, hasTranslatedPdf: false, missingFile: false, hasSummary: false,
      mineruParsed: false, source: '', ragMembership: 'all', ragStatus: 'all',
    },
    onFilters: () => {},
    tags: [],
    sortBy: 'year',
    sortDirection: 'desc',
    onSort: () => {},
    titleMode: 'both',
    onTitleMode: () => {},
    showHeatmap: true,
    onHeatmap: () => {},
    compact: false,
    onCompact: () => {},
    onImport: () => {},
    onAudit: () => {},
    onRefresh: () => {},
    onOpenAuthorAliases: () => { toolbarOpened += 1; },
    statusMessage: '',
    error: '',
  });
  t.after(() => toolbarView.unmount());
  const moreBtn = toolbarView.container.querySelector('button[title="更多"]') as HTMLButtonElement;
  assert.ok(moreBtn);
  await act(async () => { moreBtn.click(); });
  const aliasMenuItem = [...dom.window.document.body.querySelectorAll('[role="menuitem"]')]
    .find((el) => el.textContent?.includes('作者变体与别名')) as HTMLButtonElement;
  assert.ok(aliasMenuItem, 'Library More menu must expose Author variants & aliases');
  await act(async () => { aliasMenuItem.click(); });
  assert.equal(toolbarOpened, 1);
});

// ============================================================================
// 4. KG-06: Position signature, integer quantization, and backup exclusion/cleanup
// ============================================================================

test('KG-06: signature includes layoutMode/localLayout/localNodeId, coordinates quantize to integers, and backup excludes/purges graph position keys', async () => {
  const backupInvokes: Array<{ cmd: string; payload: any }> = [];
  (globalThis as Record<string, unknown>).__b4BackupInvoke = (cmd: string, payload: any) => {
    backupInvokes.push({ cmd, payload });
    if (cmd === 'backup_get_status') {
      return Promise.resolve({ pendingRestore: false, lastExport: null, lastRestore: { direction: 'import', result: 'success' }, oldDataDirs: [] });
    }
    return Promise.resolve({ ok: true });
  };
  const {
    captureRendererState,
    cleanupLegacyGraphPositionKeys,
    estimateBackup,
    filterBackupRendererState,
    getBackupStatus,
    purgeStaleGraphPositionKeys,
    stageBackupImport,
    startBackupExport,
  } = await loadBundledModule('src/services/backupPackage.ts', {
    core: 'export const invoke = (cmd, payload) => globalThis.__b4BackupInvoke(cmd, payload);',
    event: 'export const listen = async () => () => {};',
  });

  const snapshot: KnowledgeGraphSnapshot = {
    generatedAt: 1,
    nodes: [
      { id: 'paper:1', type: 'paper', label: 'A' },
      { id: 'paper:2', type: 'paper', label: 'B' },
    ],
    edges: [{ id: 'e1', source: 'paper:1', target: 'paper:2', type: 'paper_cites_paper', label: 'cites' }],
  };
  const sigGlobal = computeGraphSignature(snapshot, 1, { layoutMode: 'global', localLayout: 'force', localNodeId: '' });
  const sigLocalForce = computeGraphSignature(snapshot, 1, { layoutMode: 'local', localLayout: 'force', localNodeId: 'paper:1' });
  const sigLocalRadial = computeGraphSignature(snapshot, 1, { layoutMode: 'local', localLayout: 'radial', localNodeId: 'paper:1' });
  const sigLocalOtherCenter = computeGraphSignature(snapshot, 1, { layoutMode: 'local', localLayout: 'force', localNodeId: 'paper:2' });

  assert.notEqual(sigGlobal, sigLocalForce);
  assert.notEqual(sigLocalForce, sigLocalRadial);
  assert.notEqual(sigLocalForce, sigLocalOtherCenter);

  // Integer quantization cuts float payload >60%
  assert.equal(quantizeGraphCoordinate(123.4567891234567), 123);
  assert.equal(quantizeGraphCoordinate(-42.6), -43);

  dom.window.localStorage.clear();
  const fakeNodes = [
    { id: () => 'n1', position: () => ({ x: 10.12345678901234, y: 20.98765432109876 }) },
    { id: () => 'n2', position: () => ({ x: 110.5555555555555, y: 20.44444444444444 }) },
    { id: () => 'n3', position: () => ({ x: 60.77777777777777, y: 140.3333333333333 }) },
    { id: () => 'n4', position: () => ({ x: 150.2222222222222, y: 120.8888888888888 }) },
  ];
  const fakeCy = {
    destroyed: () => false,
    nodes: () => ({
      length: fakeNodes.length,
      forEach: (fn: (node: any) => void) => fakeNodes.forEach(fn),
    }),
    edges: () => ({ map: () => [] }),
  };
  persistGraphPositions(fakeCy as any, sigGlobal);
  const rawSaved = dom.window.localStorage.getItem(GRAPH_POSITIONS_STORAGE_KEY) || '{}';
  const parsed = JSON.parse(rawSaved);
  assert.deepEqual(parsed[sigGlobal].n1, { x: 10, y: 21 });
  assert.deepEqual(parsed[sigGlobal].n2, { x: 111, y: 20 });

  // Backup capture excludes all paperquay-graph-positions-* and cleans legacy v1/v2
  dom.window.localStorage.setItem(LEGACY_GRAPH_POSITIONS_STORAGE_KEY, '{"old":1}');
  dom.window.localStorage.setItem(LEGACY_GRAPH_POSITIONS_V2_STORAGE_KEY, '{"old":2}');
  dom.window.localStorage.setItem('paperquay-theme', 'dark');
  const captured = captureRendererState();
  assert.equal(captured['paperquay-theme'], 'dark');
  assert.equal(Object.keys(captured).some((key) => key.startsWith('paperquay-graph-positions-')), false);
  assert.equal(dom.window.localStorage.getItem(LEGACY_GRAPH_POSITIONS_STORAGE_KEY), null);
  assert.equal(dom.window.localStorage.getItem(LEGACY_GRAPH_POSITIONS_V2_STORAGE_KEY), null);

  // estimateBackup & startBackupExport strip any caller-supplied graph position keys
  await estimateBackup({} as any, { 'paperquay-theme': 'dark', 'paperquay-graph-positions-v3': '{}' });
  await startBackupExport({
    destinationPath: 'out.pqbackup',
    password: 'secret',
    options: {} as any,
    rendererState: { 'paperquay-theme': 'dark', 'paperquay-graph-positions-v3': '{}' },
  });
  assert.deepEqual(backupInvokes[0].payload.rendererState, { 'paperquay-theme': 'dark' });
  assert.deepEqual(backupInvokes[1].payload.rendererState, { 'paperquay-theme': 'dark' });

  // stageBackupImport & getBackupStatus after restore purge stale graph position keys
  dom.window.localStorage.setItem(GRAPH_POSITIONS_STORAGE_KEY, '{"stale":1}');
  await stageBackupImport({
    packagePath: 'in.pqbackup',
    password: 'secret',
    targets: { libraryStorageDir: '/tmp/lib' },
    currentRendererState: { 'paperquay-theme': 'dark', 'paperquay-graph-positions-v3': '{}' },
  });
  assert.equal(dom.window.localStorage.getItem(GRAPH_POSITIONS_STORAGE_KEY), null);

  dom.window.localStorage.setItem(GRAPH_POSITIONS_STORAGE_KEY, '{"stale2":1}');
  dom.window.localStorage.setItem(LEGACY_GRAPH_POSITIONS_V2_STORAGE_KEY, '{"old":2}');
  await getBackupStatus();
  assert.equal(dom.window.localStorage.getItem(GRAPH_POSITIONS_STORAGE_KEY), null);
  assert.equal(dom.window.localStorage.getItem(LEGACY_GRAPH_POSITIONS_V2_STORAGE_KEY), null);

  // Direct helpers
  const filtered = filterBackupRendererState({
    'paperquay-theme': 'light',
    'paperquay-graph-positions-v3': '{"sig":{}}',
    'paperquay-graph-positions-v2': '{"old":{}}',
  });
  assert.deepEqual(filtered, { 'paperquay-theme': 'light' });

  dom.window.localStorage.setItem(GRAPH_POSITIONS_STORAGE_KEY, '{"a":1}');
  cleanupLegacyGraphPositionKeys(dom.window.localStorage);
  const removed = purgeStaleGraphPositionKeys(dom.window.localStorage);
  assert.ok(removed.includes(GRAPH_POSITIONS_STORAGE_KEY));
  assert.equal(dom.window.localStorage.getItem(GRAPH_POSITIONS_STORAGE_KEY), null);
  assert.equal(dom.window.localStorage.getItem('paperquay-theme'), 'dark');
});

// ============================================================================
// 5. KG-07 UI: Slider commitOnRelease, single worker fallback, multi-hop BFS + institution
// ============================================================================

test('KG-07 UI: worker postMessage error triggers fallback exactly once (no double fallback)', async () => {
  let fallbackCalls = 0;
  let onFallbackCalls = 0;
  const throwingWorker: LayoutWorkerLike = {
    onmessage: null,
    onerror: null,
    postMessage() {
      throw new Error('worker closed');
    },
    terminate() {},
  };
  const client = createGraphLayoutClient({
    createWorker: () => throwingWorker,
    onFallback: () => { onFallbackCalls += 1; },
    runFallback: () => {
      fallbackCalls += 1;
      return [{ id: 'a', x: 1, y: 2 }];
    },
  });

  const positions = await client.requestLayout([{ id: 'a' }], []);
  assert.deepEqual(positions, [{ id: 'a', x: 1, y: 2 }]);
  assert.equal(fallbackCalls, 1, 'single postMessage failure must run fallback exactly once');
  assert.equal(onFallbackCalls, 1, 'single postMessage failure must call onFallback exactly once');
  client.dispose();
});

test('KG-07 UI: collectNeighborhoodPaperNodes traverses multi-hop BFS up to localDepth and expands institution paperIds', () => {
  const paperSnap: KnowledgeGraphSnapshot = {
    generatedAt: 1,
    nodes: [
      { id: 'paper:p0', type: 'paper', paperId: 'p0', label: 'Center' },
      { id: 'paper:p1', type: 'paper', paperId: 'p1', label: 'Hop 1' },
      { id: 'paper:p2', type: 'paper', paperId: 'p2', label: 'Hop 2' },
      { id: 'paper:p3', type: 'paper', paperId: 'p3', label: 'Hop 3' },
    ],
    edges: [
      { id: 'e1', source: 'paper:p0', target: 'paper:p1', type: 'paper_cites_paper', label: 'cites' },
      { id: 'e2', source: 'paper:p1', target: 'paper:p2', type: 'paper_cites_paper', label: 'cites' },
      { id: 'e3', source: 'paper:p2', target: 'paper:p3', type: 'paper_cites_paper', label: 'cites' },
    ],
  };

  assert.deepEqual(
    collectNeighborhoodPaperNodes(paperSnap, 'paper:p0', undefined, 1).map((n) => n.id).sort(),
    ['paper:p0', 'paper:p1'],
  );
  assert.deepEqual(
    collectNeighborhoodPaperNodes(paperSnap, 'paper:p0', undefined, 2).map((n) => n.id).sort(),
    ['paper:p0', 'paper:p1', 'paper:p2'],
  );
  assert.deepEqual(
    collectNeighborhoodPaperNodes(paperSnap, 'paper:p0', undefined, 3).map((n) => n.id).sort(),
    ['paper:p0', 'paper:p1', 'paper:p2', 'paper:p3'],
  );

  // Institution perspective multi-hop expansion via paperIds
  const instSnap: KnowledgeGraphSnapshot = {
    generatedAt: 1,
    nodes: [
      { id: 'institution:mit', type: 'institution', label: 'MIT', paperIds: ['p1', 'p2'] },
      { id: 'institution:stanford', type: 'institution', label: 'Stanford', paperIds: ['p2', 'p3'] },
      { id: 'institution:eth', type: 'institution', label: 'ETH', paperIds: ['p4'] },
    ],
    edges: [
      { id: 'ie1', source: 'institution:mit', target: 'institution:stanford', type: 'co_author_institution', label: 'co-author' },
      { id: 'ie2', source: 'institution:stanford', target: 'institution:eth', type: 'cites_institution', label: 'cites' },
    ],
  };
  assert.deepEqual(
    collectNeighborhoodPaperNodes(instSnap, 'institution:mit', undefined, 1).map((n) => n.paperId).sort(),
    ['p1', 'p2', 'p3'],
  );
  assert.deepEqual(
    collectNeighborhoodPaperNodes(instSnap, 'institution:mit', undefined, 2).map((n) => n.paperId).sort(),
    ['p1', 'p2', 'p3', 'p4'],
  );
});

test('KG-07 UI: GraphSidebar Local depth and Min similarity sliders defer onChange until pointer release (commitOnRelease)', async (t) => {
  currentLocale = 'en-US';
  const depthCommits: number[] = [];
  const simCommits: number[] = [];
  let aliasButtonClicked = 0;

  const { GraphSidebar, GRAPH_NODE_TYPE_OPTIONS, GRAPH_EDGE_TYPE_OPTIONS } = await loadBundledModule(
    'src/features/graph/GraphSidebar.tsx',
  );

  const view = await mountComponent(GraphSidebar, {
    l: (_zh: string, en: string) => en,
    isEnglish: true,
    workspaceActive: true,
    search: '',
    onSearchChange: () => {},
    searchMode: 'spotlight',
    onSearchModeChange: () => {},
    searchMatchCount: 0,
    onSearchStep: () => {},
    viewMode: 'focus',
    onViewModeChange: () => {},
    perspective: 'paper',
    perspectives: [{ id: 'paper', zh: '论文', en: 'Paper', descriptionZh: '', descriptionEn: '' }],
    activePerspective: { id: 'paper', zh: '论文', en: 'Paper', descriptionZh: '', descriptionEn: '' },
    onPerspectiveChange: () => {},
    colorBy: 'category',
    onColorByChange: () => {},
    layoutMode: 'local',
    onLayoutModeChange: () => {},
    localLayout: 'force',
    onLocalLayoutChange: () => {},
    localDepth: 1,
    onLocalDepthChange: (v: number) => depthCommits.push(v),
    localNodeId: 'paper:1',
    nodeTypes: GRAPH_NODE_TYPE_OPTIONS,
    edgeTypes: GRAPH_EDGE_TYPE_OPTIONS,
    nodeTypeCounts: { paper: 5, note: 0, tag: 0, category: 0, reference: 0, institution: 0 },
    edgeTypeCounts: {
      co_author: 0, co_author_institution: 0, cites_institution: 0, related_by_embedding: 2,
      note_paper: 0, note_link: 0, paper_tag: 0, note_tag: 0, paper_category: 0,
      paper_cites_paper: 2, paper_reference: 0, custom_relation: 0,
    },
    enabledNodeTypes: { paper: true, note: false, tag: false, category: false, reference: false, institution: false },
    enabledEdgeTypes: {
      co_author: false, co_author_institution: false, cites_institution: false, related_by_embedding: true,
      note_paper: false, note_link: false, paper_tag: false, note_tag: false, paper_category: false,
      paper_cites_paper: true, paper_reference: false, custom_relation: true,
    },
    onToggleNodeType: () => {},
    onToggleEdgeType: () => {},
    embeddingNeighbors: 10,
    onEmbeddingNeighborsChange: () => {},
    embeddingBridge: true,
    onEmbeddingBridgeChange: () => {},
    forces: { gravity: 0.3, repulsion: 10, edgeLength: 180 },
    onForceChange: () => {},
    onResetForces: () => {},
    renderer: 'canvas',
    onRendererChange: () => {},
    webglSupported: false,
    edgeBudget: 50000,
    onEdgeBudgetChange: () => {},
    lodEnabled: true,
    onLodEnabledChange: () => {},
    lodRatio: 0.2,
    onLodRatioChange: () => {},
    aggregateThreshold: 1500,
    onAggregateThresholdChange: () => {},
    aggregateEnabled: true,
    onAggregateEnabledChange: () => {},
    relationSourceNode: null,
    relationTargetNode: null,
    relationTargetSearch: '',
    onRelationTargetSearchChange: () => {},
    relationTargetOptions: [],
    relationLabel: 'related',
    onRelationLabelChange: () => {},
    relationDescription: '',
    onRelationDescriptionChange: () => {},
    relationWorking: false,
    selectedNode: null,
    onUseSelectedAsSource: () => {},
    onChooseRelationTarget: () => {},
    onCreateRelation: () => {},
    collapsedPanels: { localDepth: false, facets: false },
    onTogglePanel: () => {},
    nodeCount: 5,
    edgeCount: 4,
    samplingSummary: '',
    topNodes: [],
    onFocusNode: () => {},
    displayNodeLabel: (n: any) => n.label,
    perf: { snapshotMs: null, elementsMs: null, layoutMs: null, firstFrameMs: null, interactionP50: null, interactionP95: null, layoutStrategy: null },
    referenceSyncProgress: null,
    referenceSyncWorking: false,
    onSyncReferences: () => {},
    onRefresh: () => {},
    onRerunLayout: () => {},
    onFit: () => {},
    onFocusSelectedAsLocal: () => {},
    onExportPng: () => {},
    onExportJson: () => {},
    canFocusSelected: false,
    facets: { yearMin: null, yearMax: null, categoryId: '', tag: '', readingProgress: 'all', ragStatus: '', minSimilarity: 0, communityId: '' },
    hasActiveFacets: false,
    onFacetsChange: (next: any) => simCommits.push(next.minSimilarity),
    isolatedPaperCount: 3,
    collapseIsolatedPapers: false,
    onToggleCollapseIsolatedPapers: () => {},
    onOpenAuthorAliases: () => { aliasButtonClicked += 1; },
  });
  t.after(() => view.unmount());

  // Verify Author Variants & Aliases button in GraphSidebar
  const aliasBtn = view.container.querySelector('[data-open-author-aliases]') as HTMLButtonElement;
  assert.ok(aliasBtn, 'GraphSidebar must render Author Variants & Aliases button');
  await act(async () => { aliasBtn.click(); });
  assert.equal(aliasButtonClicked, 1);

  // Verify Unlinked papers toggle in GraphSidebar
  const isolatedBtn = view.container.querySelector('[data-toggle-isolated-papers]') as HTMLButtonElement;
  assert.ok(isolatedBtn?.textContent?.includes('Unlinked papers (3)'));

  const setRangeValue = (input: HTMLInputElement, value: string) => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')?.set;
    setter?.call(input, value);
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    input.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  };

  // Drag Local depth slider across 3 values -> 0 commits during drag, 1 commit on release
  const depthInput = view.container.querySelector('input[aria-label="Local depth"]') as HTMLInputElement;
  assert.ok(depthInput);
  await act(async () => {
    depthInput.dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true }));
    setRangeValue(depthInput, '2');
    setRangeValue(depthInput, '3');
    setRangeValue(depthInput, '4');
  });
  assert.deepEqual(depthCommits, [], 'Local depth must not commit mid-drag');
  await act(async () => {
    depthInput.dispatchEvent(new dom.window.Event('pointerup', { bubbles: true }));
  });
  assert.deepEqual(depthCommits, [4], 'Local depth must commit once on release');

  // Drag Min similarity slider across 3 values -> 0 commits during drag, 1 commit on release
  const simInput = view.container.querySelector('input[aria-label="Min similarity"]') as HTMLInputElement;
  assert.ok(simInput);
  await act(async () => {
    simInput.dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true }));
    setRangeValue(simInput, '0.2');
    setRangeValue(simInput, '0.4');
    setRangeValue(simInput, '0.6');
  });
  assert.deepEqual(simCommits, [], 'Min similarity must not commit mid-drag');
  await act(async () => {
    simInput.dispatchEvent(new dom.window.Event('pointerup', { bubbles: true }));
  });
  assert.deepEqual(simCommits, [0.6], 'Min similarity must commit once on release');
});
