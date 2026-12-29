import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

import {
  DEFAULT_GRAPH_FACETS,
  filterGraphSnapshotByFacets,
} from '../src/features/graph/graphPresentation.ts';
import {
  GRAPH_LAYOUT_SUPERSEDED_ERROR,
  createGraphLayoutClient,
  type LayoutWorkerLike,
} from '../src/features/graph/graphLayoutRunner.ts';
import {
  GRAPH_LAYOUT_WORKER_PROTOCOL,
} from '../src/features/graph/graphLayoutMessages.ts';
import type { KnowledgeGraphSnapshot } from '../src/types/knowledgeGraph.ts';

test.after(stopEsbuild);

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);
const { createGraphSnapshotCache } = require('../electron/backend/graphSnapshotCache.cjs');
const {
  createKnowledgeGraphCommands,
  createKnowledgeGraphSnapshot,
} = require('../electron/backend/knowledgeGraphCommands.cjs');
const { createLibraryCommands } = require('../electron/backend/libraryCommands.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');

// JSDOM environment for real React component rendering & interaction tests.
const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
});
test.after(() => dom.window.close());
for (const name of [
  'window', 'document', 'navigator', 'Node', 'Element', 'HTMLElement',
  'Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent', 'getComputedStyle', 'localStorage',
]) {
  Object.defineProperty(globalThis, name, {
    value: (dom.window as Record<string, unknown>)[name],
    configurable: true,
    writable: true,
  });
}
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const React = require('react');
const { act } = React;
const { createRoot } = require('react-dom/client');

let currentLocale: 'zh-CN' | 'en-US' = 'zh-CN';
(globalThis as Record<string, unknown>).__pqTestGetLocale = () => currentLocale;

const LUCIDE_ICON_NAMES = [
  'CheckCircle2',
  'AlertTriangle', 'BookOpen', 'BookOpenText', 'Check', 'ChevronDown', 'ChevronRight',
  'CircleAlert', 'Copy', 'Crosshair', 'Database', 'Download', 'ExternalLink', 'FolderOpen',
  'FileJson2', 'FilePlus2', 'FileText', 'Filter', 'GitBranch', 'GripVertical',
  'HeartPulse', 'Info', 'Languages', 'Layers', 'Link2', 'Loader2', 'Maximize2',
  'MessageSquare', 'MoreHorizontal', 'Network', 'Pencil', 'RefreshCw', 'Save',
  'Search', 'SearchX', 'SlidersHorizontal', 'Sparkles', 'Star', 'StickyNote', 'Trash2', 'X',
];

async function loadBundledModule(
  entryPoint: string,
  extraFixtures: Record<string, string> = {},
): Promise<Record<string, any>> {
  const fixtures: Record<string, string> = {
    uiLanguage: `
      export const useAppLocale = () => globalThis.__pqTestGetLocale();
      export const useLocaleText = () => (zh, en) => (globalThis.__pqTestGetLocale() === 'en-US' ? en : zh);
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
    external: ['react', 'react/*', 'react-dom', 'react-dom/*'],
    loader: { '.css': 'empty' },
    write: false,
    logLevel: 'silent',
    plugins: [{
      name: 'batch5-test-fixtures',
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, (args) => {
          if (!args.importer) return undefined;
          if (args.path === 'lucide-react') {
            return { path: 'lucide-react', namespace: 'batch5-fixture' };
          }
          const name = args.path.replace(/\.(?:tsx?|jsx?)$/, '').split('/').at(-1) ?? '';
          if (Object.prototype.hasOwnProperty.call(fixtures, name)) {
            return { path: name, namespace: 'batch5-fixture' };
          }
          return undefined;
        });
        builder.onLoad({ filter: /.*/, namespace: 'batch5-fixture' }, (args) => ({
          contents: fixtures[args.path],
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

function makePaper(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    title: `Paper ${id}`,
    titleZh: null,
    year: '2024',
    publication: 'Test Journal',
    doi: '10.1000/test.1',
    url: null,
    abstractText: null,
    keywords: [],
    importedAt: 1700000000000,
    updatedAt: 1700000000000,
    lastReadAt: null,
    readingProgress: 0,
    isFavorite: false,
    userNote: null,
    aiSummary: null,
    citation: null,
    source: 'local',
    sortOrder: 0,
    authors: [{ id: 'a1', name: 'A. Author', givenName: 'A.', familyName: 'Author', sortOrder: 0 }],
    tags: [],
    categoryIds: [],
    attachments: [{
      id: `att-${id}`,
      paperId: id,
      kind: 'pdf',
      originalPath: `/tmp/${id}.pdf`,
      storedPath: `/tmp/${id}.pdf`,
      relativePath: `${id}.pdf`,
      fileName: `${id}.pdf`,
      mimeType: 'application/pdf',
      fileSize: 100,
      contentHash: null,
      createdAt: 1,
      missing: false,
    }],
    ragEnabled: true,
    ...overrides,
  };
}

function createFakeWorker() {
  const messages: unknown[] = [];
  const worker = {
    messages,
    terminated: false,
    onmessage: null as ((event: { data: unknown }) => void) | null,
    onerror: null as ((event: unknown) => void) | null,
    postMessage(message: unknown) {
      messages.push(message);
    },
    terminate() {
      worker.terminated = true;
    },
    respond(data: unknown) {
      worker.onmessage?.({ data });
    },
  };
  return worker;
}

const CJK_PATTERN = /[\u4e00-\u9fff]/;

// ============================================================================
// 1. E4 Backend: graphSnapshotCache generation guard & async race
// ============================================================================

test('E4: graphSnapshotCache rejects stale backfill when generation advanced during async build', async () => {
  const cache = createGraphSnapshotCache({ ttlMs: 60_000 });
  const startGen = cache.stats().generation;
  cache.invalidate();
  assert.equal(cache.stats().generation, startGen + 1);

  const staleSnapshot = { nodes: [{ id: 'paper:stale' }], edges: [] };
  const returned = cache.set({ includePapers: true }, 'rev-1', staleSnapshot, startGen);
  assert.equal(returned, staleSnapshot, 'set still returns the built snapshot to the caller');
  assert.equal(cache.get({ includePapers: true }, 'rev-1'), null, 'stale snapshot must not be cached');

  const freshGen = cache.stats().generation;
  const freshSnapshot = { nodes: [{ id: 'paper:fresh' }], edges: [] };
  cache.set({ includePapers: true }, 'rev-1', freshSnapshot, freshGen);
  assert.equal(cache.get({ includePapers: true }, 'rev-1'), freshSnapshot);
});

test('E4: knowledge_graph_get does not backfill cache if invalidated while snapshot build is in flight', async () => {
  const cache = createGraphSnapshotCache({ ttlMs: 60_000 });
  let releaseRag: (() => void) | null = null;
  let buildCount = 0;

  const context = {
    appPaths: { dataDir: '' },
    graphSnapshotCache: cache,
    store: {
      load() {
        buildCount += 1;
        return {
          papers: [{
            id: 'p1',
            title: `Title v${buildCount}`,
            authors: [],
            year: '2025',
            tags: [],
            categoryIds: [],
          }],
          categories: [],
        };
      },
      loadAllReferences() {
        return [];
      },
    },
    noteStore: { listNotes: () => [] },
    ragStore: {
      available: true,
      listIndexStatuses() {
        if (buildCount === 1) {
          return new Promise((resolve) => {
            releaseRag = () => resolve([]);
          });
        }
        return Promise.resolve([]);
      },
      listDocumentSimilarities: () => [],
    },
  };

  const commands = createKnowledgeGraphCommands(context);
  const inFlight = commands.knowledge_graph_get({ request: { includePapers: true } });

  // Wait a microtask so listIndexStatuses has started, then invalidate cache mid-build.
  await Promise.resolve();
  commands.knowledge_graph_invalidate_cache();
  releaseRag?.();

  const first = await inFlight;
  assert.equal(first.nodes[0].label, 'Title v1');
  assert.equal(cache.stats().size, 0, 'in-flight snapshot started before invalidate must not populate cache');

  const second = await commands.knowledge_graph_get({ request: { includePapers: true } });
  assert.equal(second.nodes[0].label, 'Title v2');
  assert.equal(buildCount, 2);
});

// ============================================================================
// 2. E4 Backend + Presentation: ragEnabled: false -> 'excluded' & pending/excluded facets
// ============================================================================

test('E4: knowledgeGraphCommands maps ragEnabled: false to excluded and excludes it from semanticIndexed', async () => {
  const baseContext = (withRagStatuses: boolean) => ({
    appPaths: { dataDir: '' },
    store: {
      load() {
        return {
          papers: [
            { id: 'p-ready', title: 'Ready Paper', authors: [], year: '2025', tags: [], categoryIds: [], ragEnabled: true },
            { id: 'p-pending', title: 'Pending Paper', authors: [], year: '2025', tags: [], categoryIds: [], ragEnabled: true },
            { id: 'p-excluded', title: 'Excluded Paper', authors: [], year: '2025', tags: [], categoryIds: [], ragEnabled: false },
          ],
          categories: [],
        };
      },
      loadAllReferences: () => [],
    },
    noteStore: { listNotes: () => [] },
    ragStore: withRagStatuses
      ? {
          available: true,
          listIndexStatuses: () => [
            { documentKey: 'p-ready', status: 'ready', sourceType: 'mineru' },
            { documentKey: 'p-pending', status: 'pending', sourceType: 'mineru' },
            { documentKey: 'p-excluded', status: 'ready', sourceType: 'mineru' },
          ],
          listDocumentSimilarities: () => [],
        }
      : { available: false },
  });

  const withStatuses = await createKnowledgeGraphSnapshot(baseContext(true), { includePapers: true });
  const byId = new Map<string, any>(withStatuses.nodes.map((node: any) => [node.id, node]));
  assert.equal(byId.get('paper:p-ready')?.ragStatus, 'ready');
  assert.equal(byId.get('paper:p-pending')?.ragStatus, 'pending');
  assert.equal(byId.get('paper:p-excluded')?.ragStatus, 'excluded');
  assert.equal(withStatuses.metadata.graphQuality.semanticCoverage.indexed, 1, 'excluded paper must not count as semanticIndexed');

  const withoutStatuses = await createKnowledgeGraphSnapshot(baseContext(false), { includePapers: true });
  const excludedNoRag = withoutStatuses.nodes.find((node: any) => node.id === 'paper:p-excluded');
  assert.equal(excludedNoRag?.ragStatus, 'excluded', 'ragEnabled: false maps to excluded even when ragStore is unavailable');

  // Facet filtering matches both 'pending' and 'excluded' (plus legacy 'indexing' normalized to 'pending').
  const snap = withStatuses as KnowledgeGraphSnapshot;
  const pendingFiltered = filterGraphSnapshotByFacets(snap, { ...DEFAULT_GRAPH_FACETS, ragStatus: 'pending' });
  assert.deepEqual(pendingFiltered.nodes.map((n) => n.id), ['paper:p-pending']);

  const excludedFiltered = filterGraphSnapshotByFacets(snap, { ...DEFAULT_GRAPH_FACETS, ragStatus: 'excluded' });
  assert.deepEqual(excludedFiltered.nodes.map((n) => n.id), ['paper:p-excluded']);

  const legacyIndexingFiltered = filterGraphSnapshotByFacets(snap, { ...DEFAULT_GRAPH_FACETS, ragStatus: 'indexing' });
  assert.deepEqual(legacyIndexingFiltered.nodes.map((n) => n.id), ['paper:p-pending']);
});

test('E4: knowledgeGraphCommands excludes ragEnabled=false papers with preserved vectors from related_by_embedding edges and restores on re-include', async () => {
  const { createRagStore } = require('../electron/backend/ragStore.cjs');
  const dataDir = mkdtempSync(path.join(tmpdir(), 'paperquay-batch5-graph-excl-'));
  const appPaths = {
    dataDir,
    ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite'),
  };
  const ragStore = createRagStore(appPaths, { skipOrphanStagingCleanup: true, deferVectorBackfill: true });
  let excludedRagEnabled = false;
  const capturedRequests: any[] = [];

  try {
    for (const [id, vec] of [
      ['p-a', [1, 0, 0, 0]],
      ['p-b', [0.95, 0.31, 0, 0]],
      ['p-excluded', [1, 0, 0, 0]],
    ] as const) {
      ragStore.indexDocument({
        documentKey: id,
        title: id,
        sourceType: 'mineru-markdown',
        sourceSignature: `sig-${id}`,
        embeddingModelKey: 'model-test',
        totalChunkCount: 1,
        chunks: [{ chunkId: `c-${id}`, chunkIndex: 0, pageIndex: 0, text: `Body ${id}`, embedding: [...vec] }],
      });
    }

    const makeContext = () => ({
      appPaths,
      store: {
        load() {
          return {
            papers: [
              { id: 'p-a', title: 'Paper A', authors: [], year: '2025', tags: [], categoryIds: [], ragEnabled: true },
              { id: 'p-b', title: 'Paper B', authors: [], year: '2025', tags: [], categoryIds: [], ragEnabled: true },
              { id: 'p-excluded', title: 'Excluded With Preserved Vector', authors: [], year: '2025', tags: [], categoryIds: [], ragEnabled: excludedRagEnabled },
            ],
            categories: [],
          };
        },
        loadAllReferences: () => [],
      },
      noteStore: { listNotes: () => [] },
      ragStore: {
        available: true,
        listIndexStatuses: () => ragStore.listIndexStatuses(),
        listDocumentSimilarities: (req: any) => {
          capturedRequests.push(req);
          return ragStore.listDocumentSimilarities(req);
        },
      },
    });

    const excludedSnap = await createKnowledgeGraphSnapshot(makeContext(), {
      includePapers: true,
      includeEmbeddingEdges: true,
      embeddingMinCenteredCosine: -1,
    });
    assert.deepEqual(capturedRequests[0].documentKeys.sort(), ['p-a', 'p-b']);
    const excludedEmbeddingEdges = excludedSnap.edges.filter((edge: any) => edge.type === 'related_by_embedding');
    assert.ok(excludedEmbeddingEdges.length >= 1, 'enabled papers still form embedding edges');
    assert.equal(
      excludedEmbeddingEdges.some((edge: any) => edge.source === 'paper:p-excluded' || edge.target === 'paper:p-excluded'),
      false,
      'excluded paper with preserved rag_document_vectors must never form related_by_embedding edges',
    );
    assert.equal(excludedSnap.metadata.graphQuality.semanticCoverage.indexed, 2);

    // Defense-in-depth: even if ragStore returns an unfiltered edge touching an excluded paper, snapshot filters it out.
    const defensiveSnap = await createKnowledgeGraphSnapshot({
      ...makeContext(),
      ragStore: {
        available: true,
        listIndexStatuses: () => ragStore.listIndexStatuses(),
        listDocumentSimilarities: () => [
          { sourceDocumentKey: 'p-a', targetDocumentKey: 'p-excluded', similarity: 0.99 },
          { sourceDocumentKey: 'p-a', targetDocumentKey: 'p-b', similarity: 0.91 },
        ],
      },
    }, { includePapers: true, includeEmbeddingEdges: true });
    assert.deepEqual(
      defensiveSnap.edges
        .filter((edge: any) => edge.type === 'related_by_embedding')
        .map((edge: any) => [edge.source, edge.target]),
      [['paper:p-a', 'paper:p-b']],
    );

    // Re-enabling immediately restores semanticIndexed and embedding edges without rebuilding.
    excludedRagEnabled = true;
    const restoredSnap = await createKnowledgeGraphSnapshot(makeContext(), {
      includePapers: true,
      includeEmbeddingEdges: true,
      embeddingMinCenteredCosine: -1,
    });
    assert.equal(restoredSnap.metadata.graphQuality.semanticCoverage.indexed, 3);
    assert.equal(
      restoredSnap.edges.some(
        (edge: any) => edge.type === 'related_by_embedding'
          && (edge.source === 'paper:p-excluded' || edge.target === 'paper:p-excluded'),
      ),
      true,
      're-included paper immediately participates in related_by_embedding edges',
    );
  } finally {
    ragStore.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. E5 Backend: library_assign_paper_category rejects unknown & system categories
// ============================================================================

test('E5: library_assign_paper_category rejects unknown and system category IDs while allowing user categories', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'paperquay-batch5-cat-'));
  const appPaths = {
    dataDir,
    configPath: path.join(dataDir, '.settings', 'paperquay.config.json'),
    mineruCacheDir: path.join(dataDir, '.mineru-cache'),
    remotePdfDownloadDir: path.join(dataDir, '.downloads', 'pdfs'),
    libraryPath: path.join(dataDir, 'paperquay-library.json'),
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
    ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite'),
    screenshotDir: path.join(dataDir, '.screenshots'),
  };
  let store: any = null;
  try {
    store = createLibraryStore(appPaths);
    const library = store.load();
    library.papers.push(makePaper('paper-cat-1'));
    await store.save(library);

    const commands = createLibraryCommands({ appPaths, store });
    const userCategory = await commands.library_create_category({ request: { name: 'Aero' } });
    const systemCategory = store.listCategoriesWithCounts().find((item: any) => item.isSystem);
    assert.ok(systemCategory, 'store must have at least one system category');

    await assert.rejects(
      commands.library_assign_paper_category({ request: { paperId: 'paper-cat-1', categoryId: 'non-existent-cat' } }),
      /Invalid user category/,
    );
    await assert.rejects(
      commands.library_assign_paper_category({ request: { paperId: 'paper-cat-1', categoryId: systemCategory.id } }),
      /Invalid user category/,
    );

    const assigned = await commands.library_assign_paper_category({
      request: { paperId: 'paper-cat-1', categoryId: userCategory.id },
    });
    assert.deepEqual(assigned.categoryIds, [userCategory.id]);
  } finally {
    store?.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. E5 UI: Menu renders MenuItem.hint
// ============================================================================

test('E5: Menu renders MenuItem.hint secondary caption when present', async (t) => {
  const { Menu } = await loadBundledModule('src/ui/menu.tsx');
  const view = await mountComponent(Menu, {
    x: 40,
    y: 40,
    onClose: () => {},
    entries: [
      { id: 'plain', label: 'Plain action', onSelect: () => {} },
      { id: 'with-hint', label: 'Build index', hint: 'Run MinerU first', disabled: true, onSelect: () => {} },
    ],
  });
  t.after(() => view.unmount());

  const menuEl = dom.window.document.body.querySelector('[role="menu"]');
  assert.ok(menuEl, 'Menu should portal a role=menu container');
  const items = [...menuEl!.querySelectorAll('[role="menuitem"]')];
  assert.equal(items.length, 2);
  assert.equal(items[0].textContent?.trim(), 'Plain action');
  assert.match(items[1].textContent ?? '', /Build index/);
  assert.match(items[1].textContent ?? '', /Run MinerU first/);
  assert.ok(
    items[1].innerHTML.includes('text-[var(--pq-text-muted)]'),
    'hint caption should use subtle muted text token',
  );
});

// ============================================================================
// 5. E5 UI: PaperDetailsStatusBar styles excluded/stale cleanly & routes exclude through confirmation
// ============================================================================

test('E5: PaperDetailsStatusBar renders neutral/warning styles for excluded/stale and routes exclude through confirmation', async (t) => {
  currentLocale = 'en-US';
  const { default: PaperDetailsStatusBar } = await loadBundledModule(
    'src/features/literature/details/PaperDetailsStatusBar.tsx',
    {
      desktop: 'export const revealLocalPath = async () => ({ ok: true });',
      toast: 'export const toast = () => {};',
      literatureUi: 'export const paperTranslatedPdfAttachment = () => null;',
      paperTaskProgress: 'export const getPaperTaskProgress = () => null;',
    },
  );

  const membershipCalls: Array<[string, boolean]> = [];
  const confirmCalls: string[] = [];
  const stalePaper = makePaper('p-stale', { ragEnabled: true });

  const view = await mountComponent(PaperDetailsStatusBar, {
    paper: stalePaper,
    actionState: null,
    ragStatus: 'stale',
    onOpenPaper: () => {},
    onSetRagMembership: (paper: any, enabled: boolean) => membershipCalls.push([paper.id, enabled]),
    onRequestExcludeRag: (paper: any) => confirmCalls.push(paper.id),
  });
  t.after(() => view.unmount());

  const staleChip = view.container.querySelector('[data-rag-status="stale"]') as HTMLButtonElement | null;
  assert.ok(staleChip, 'stale RAG chip should render');
  assert.equal(staleChip!.dataset.chipTone, 'warning');
  assert.match(staleChip!.className, /--pq-warning-bg/);
  assert.doesNotMatch(staleChip!.className, /--pq-success/);

  // Open the RAG menu and click Exclude -> MUST invoke confirmation callback, never onSetRagMembership(..., false) directly.
  await act(async () => { staleChip!.click(); });
  const excludeButton = [...dom.window.document.body.querySelectorAll('[role="menuitem"]')]
    .find((btn) => /Exclude from Knowledge Base/.test(btn.textContent ?? '')) as HTMLButtonElement | undefined;
  assert.ok(excludeButton, 'RAG menu should expose Exclude option');
  await act(async () => { excludeButton!.click(); });
  assert.deepEqual(confirmCalls, ['p-stale']);
  assert.deepEqual(membershipCalls, [], 'StatusBar must never bypass confirmation by calling onSetRagMembership(false)');

  // Now render an excluded paper: must use neutral gray tone, NOT green success!
  const excludedPaper = makePaper('p-excl', { ragEnabled: false });
  await view.render({
    paper: excludedPaper,
    actionState: null,
    ragStatus: 'excluded',
    onOpenPaper: () => {},
    onSetRagMembership: (paper: any, enabled: boolean) => membershipCalls.push([paper.id, enabled]),
    onRequestExcludeRag: (paper: any) => confirmCalls.push(paper.id),
  });

  const excludedChip = view.container.querySelector('[data-rag-status="excluded"]') as HTMLButtonElement | null;
  assert.ok(excludedChip, 'excluded RAG chip should render');
  assert.equal(excludedChip!.dataset.chipTone, 'muted');
  assert.match(excludedChip!.className, /--pq-surface-2/);
  assert.match(excludedChip!.className, /--pq-text-muted/);
  assert.doesNotMatch(excludedChip!.className, /--pq-success/);
});

// ============================================================================
// 6. E5 Hook: useBatchOperations counts 'stale' papers in batch exclude
// ============================================================================

test('E5: batch exclude affected index counter includes stale alongside ready/pending/failed', async () => {
  const { countAffectedRagIndexes } = await loadBundledModule(
    'src/features/literature/hooks/useBatchOperations.ts',
    {
      library: `
        export const batchDeleteLibraryPapers = async () => ({ deleted: 0, ragFailures: [], fileFailures: [] });
        export const batchUpdateLibraryPapers = async () => {};
        export const deleteLibraryPaper = async () => {};
        export const listLibraryCategories = async () => [];
        export const reorderLibraryPapers = async () => {};
        export const setLibraryRagMembership = async () => ({ papers: [], failures: [] });
        export const updateTranslatedPdfLanguages = async () => ({ papers: [], changedCount: 0 });
      `,
      libraryPaper: 'export const ATTACHMENT_KIND_TRANSLATED_PDF = "translated_pdf";',
      literatureLibraryUtils: 'export const reorderPaperList = (p) => p;',
      libraryEvents: 'export const emitNativePaperUpdated = () => {};',
    },
  );
  const badges = {
    p1: 'ready',
    p2: 'stale',
    p3: 'pending',
    p4: 'failed',
    p5: 'none',
    p6: 'excluded',
  };
  assert.equal(countAffectedRagIndexes(['p1', 'p2', 'p3', 'p4', 'p5', 'p6'], badges), 4);
  assert.equal(countAffectedRagIndexes(['p2'], badges), 1);
  assert.equal(countAffectedRagIndexes(['p5', 'p6'], badges), 0);
});

// ============================================================================
// 7. E7 Dialogs: TranslatedPdfLanguageBatchDialog & ConfirmDialog i18n, labels, error surfacing
// ============================================================================

test('E7: TranslatedPdfLanguageBatchDialog renders English in en-US, binds accessible labels, and surfaces save errors', async (t) => {
  currentLocale = 'en-US';
  const { default: BatchDialog } = await loadBundledModule(
    'src/features/literature/components/TranslatedPdfLanguageBatchDialog.tsx',
    {
      dialog: 'export const Dialog = ({ open, children }) => (open ? children : null);',
    },
  );

  const paper = makePaper('p-trans');
  const view = await mountComponent(BatchDialog, {
    entries: [{ paper, attachmentId: 'att-tr-1', fileName: 'paper-zh.pdf', language: null }],
    skippedCount: 1,
    saving: false,
    onClose: () => {},
    onSave: async () => { throw new Error('Disk write failed'); },
  });
  t.after(() => view.unmount());

  assert.equal(CJK_PATTERN.test(view.container.textContent ?? ''), false, 'en-US batch dialog must contain no Chinese text');
  assert.match(view.container.textContent ?? '', /Set Translated PDF Language/);

  // Every form control inside dialog has an accessible name (<label htmlFor> or aria-label).
  for (const control of [...view.container.querySelectorAll('input, select')]) {
    const id = control.getAttribute('id');
    const hasLabel = Boolean(
      control.getAttribute('aria-label')
      || (id && view.container.querySelector(`label[for="${id}"]`)),
    );
    assert.equal(hasLabel, true, `control ${control.tagName} must have accessible label`);
  }

  // Trigger save error and verify role="alert" surfaces the error message.
  const saveBtn = [...view.container.querySelectorAll('button')]
    .find((btn) => /Save 1 change/.test(btn.textContent ?? '')) as HTMLButtonElement | undefined;
  assert.ok(saveBtn, 'Save button should be present');
  await act(async () => {
    saveBtn!.click();
    await Promise.resolve();
  });
  const alertEl = view.container.querySelector('[role="alert"]');
  assert.match(alertEl?.textContent ?? '', /Disk write failed/);
});

test('E7: TranslatedPdfLanguageConfirmDialog renders English in en-US, binds labels, and surfaces submit errors', async (t) => {
  currentLocale = 'en-US';
  const { default: ConfirmDialog } = await loadBundledModule(
    'src/features/literature/components/TranslatedPdfLanguageConfirmDialog.tsx',
    {
      dialog: 'export const Dialog = ({ open, children }) => (open ? children : null);',
    },
  );

  const view = await mountComponent(ConfirmDialog, {
    paperTitle: 'Rotor Aeroacoustics',
    fileName: 'rotor-zh.pdf',
    defaultLanguage: 'zh-CN',
    onClose: () => {},
    onConfirm: async () => { throw new Error('Attachment copy failed'); },
  });
  t.after(() => view.unmount());

  assert.equal(CJK_PATTERN.test(view.container.textContent ?? ''), false, 'en-US confirm dialog must contain no Chinese text');
  assert.match(view.container.textContent ?? '', /Confirm Translated PDF Language/);

  const selectEl = view.container.querySelector('select');
  const inputEl = view.container.querySelector('input');
  assert.ok(selectEl?.getAttribute('id') && view.container.querySelector(`label[for="${selectEl.getAttribute('id')}"]`));
  assert.ok(inputEl?.getAttribute('id') && view.container.querySelector(`label[for="${inputEl.getAttribute('id')}"]`));

  const form = view.container.querySelector('form')!;
  await act(async () => {
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
  const alertEl = view.container.querySelector('[role="alert"]');
  assert.ok(alertEl, 'submit error must be rendered in role="alert" instead of swallowed');
  assert.match(alertEl!.textContent ?? '', /Attachment copy failed/);
});

// ============================================================================
// 8. E4 + E7 UI: GraphSidebar RAG options, ARIA labels, focus rings, collapsible active facets
// ============================================================================

test('E4/E7: GraphSidebar uses pending+excluded options, exposes ARIA labels on all sliders/buttons, and allows collapsing active facets', async (t) => {
  currentLocale = 'en-US';
  const { GraphSidebar, GRAPH_NODE_TYPE_OPTIONS, GRAPH_EDGE_TYPE_OPTIONS } = await loadBundledModule(
    'src/features/graph/GraphSidebar.tsx',
  );

  const toggledPanels: string[] = [];
  const l = (_zh: string, en: string) => en;
  const makeProps = (facetsCollapsed: boolean) => ({
    l,
    isEnglish: true,
    workspaceActive: true,
    search: 'rotor',
    onSearchChange: () => {},
    searchMode: 'spotlight',
    onSearchModeChange: () => {},
    searchMatchCount: 2,
    onSearchStep: () => {},
    viewMode: 'overview',
    onViewModeChange: () => {},
    perspective: 'paper',
    perspectives: [{ id: 'paper', zh: '论文', en: 'Paper', descriptionZh: '', descriptionEn: 'Papers' }],
    activePerspective: { id: 'paper', zh: '论文', en: 'Paper', descriptionZh: '', descriptionEn: 'Papers' },
    onPerspectiveChange: () => {},
    colorBy: 'category',
    onColorByChange: () => {},
    layoutMode: 'local',
    onLayoutModeChange: () => {},
    localLayout: 'force',
    onLocalLayoutChange: () => {},
    localDepth: 2,
    onLocalDepthChange: () => {},
    localNodeId: 'paper:1',
    nodeTypes: GRAPH_NODE_TYPE_OPTIONS,
    edgeTypes: GRAPH_EDGE_TYPE_OPTIONS,
    nodeTypeCounts: { paper: 2, note: 1, tag: 0, category: 0, reference: 0 },
    edgeTypeCounts: {
      co_author: 0, related_by_embedding: 1, note_paper: 0, note_link: 0,
      paper_tag: 0, note_tag: 0, paper_category: 0, paper_cites_paper: 0,
      paper_reference: 0, custom_relation: 0,
    },
    enabledNodeTypes: { paper: true, note: false, tag: false, category: false, reference: false },
    enabledEdgeTypes: {
      co_author: false, related_by_embedding: true, note_paper: false, note_link: false,
      paper_tag: false, note_tag: false, paper_category: false, paper_cites_paper: false,
      paper_reference: false, custom_relation: false,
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
    collapsedPanels: {
      localDepth: false,
      communities: false,
      facets: facetsCollapsed,
      noteHealth: false,
      nodeTypes: false,
      edgeTypes: false,
      embedding: false,
      forces: false,
      performance: false,
      customRelations: false,
      graphStats: false,
    },
    onTogglePanel: (panel: string) => toggledPanels.push(panel),
    nodeCount: 2,
    edgeCount: 1,
    samplingSummary: '',
    topNodes: [],
    onFocusNode: () => {},
    displayNodeLabel: (node: any) => node.label,
    perf: {
      snapshotMs: 10, elementsMs: 5, layoutMs: 20, firstFrameMs: 12,
      interactionP50: null, interactionP95: null, layoutStrategy: 'fcose',
    },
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
    facets: { ...DEFAULT_GRAPH_FACETS, ragStatus: 'excluded' },
    hasActiveFacets: true,
    onFacetsChange: () => {},
    onResetFacets: () => {},
  });

  // 1. Expanded with active facets: check all 8 range sliders, RAG options, tabs, and footer actions.
  const view = await mountComponent(GraphSidebar, makeProps(false));
  t.after(() => view.unmount());

  const rangeSliders = [...view.container.querySelectorAll('input[type="range"]')];
  assert.equal(rangeSliders.length, 8, 'all 8 range sliders should be rendered when panels are expanded');
  for (const slider of rangeSliders) {
    const id = slider.getAttribute('id');
    assert.ok(id && view.container.querySelector(`label[for="${id}"]`), 'range slider must have matching <label htmlFor>');
    assert.ok(slider.getAttribute('aria-label'), 'range slider must have aria-label');
  }

  const ragOptions = [...view.container.querySelectorAll('option')].map((opt) => opt.getAttribute('value'));
  assert.ok(ragOptions.includes('pending'), 'RAG filter must use value="pending"');
  assert.ok(ragOptions.includes('excluded'), 'RAG filter must include value="excluded"');
  assert.equal(ragOptions.includes('indexing'), false, 'RAG filter must no longer contain stale value="indexing"');

  const tabs = [...view.container.querySelectorAll('[role="tab"]')];
  assert.equal(tabs.length, 2, 'Global/Local switcher should expose role="tab"');
  assert.equal(tabs.some((tab) => tab.getAttribute('aria-selected') === 'true'), true);

  const footerButtons = [...view.container.querySelectorAll('[role="group"][aria-label="Graph actions"] button')];
  assert.deepEqual(footerButtons.map((button) => button.textContent?.trim()),
    ['Re-layout', 'Center on selection', 'Export PNG', 'Export JSON', 'Sync references']);

  // 2. Collapse Facet Filters while hasActiveFacets=true -> panel MUST collapse and show active indicator badge!
  await view.render(makeProps(true));
  const facetToggle = [...view.container.querySelectorAll('button')]
    .find((btn) => /Facet Filters/.test(btn.textContent ?? '')) as HTMLButtonElement | undefined;
  assert.ok(facetToggle, 'Facet Filters header button should exist');
  assert.equal(facetToggle!.getAttribute('aria-expanded'), 'false', 'Facet Filters must collapse even when hasActiveFacets is true');
  assert.ok(view.container.querySelector('[data-active-facets-badge]'), 'collapsed Facet Filters must display active indicator badge');
  await act(async () => { facetToggle!.click(); });
  assert.deepEqual(toggledPanels, ['facets']);
});

// ============================================================================
// 9. E7 + E8 UI: GraphInspector ARIA tabs & IME Enter guard
// ============================================================================

test('E7/E8: GraphInspector exposes tab semantics and blocks edge-label Enter submit during IME composition', async (t) => {
  const { GraphInspector } = await loadBundledModule('src/features/graph/GraphInspector.tsx');
  let saveCalls = 0;
  const edge = { id: 'rel-1', source: 'paper:1', target: 'paper:2', type: 'custom_relation', label: 'extends', weight: 0.6 };
  const l = (_zh: string, en: string) => en;

  const view = await mountComponent(GraphInspector, {
    node: null,
    edge,
    nodeById: new Map(),
    connections: [],
    customEdges: [],
    edgeEdit: { label: 'extends', description: '', weight: 0.6, working: false },
    displayNodeLabel: (n: any) => n.label,
    edgeTypeLabel: () => 'Custom',
    ragStatusLabel: () => 'Indexed',
    l,
    onClose: () => {},
    onOpenNode: () => {},
    onFocusLocal: () => {},
    onStartQuickRelation: () => {},
    onSelectEdge: () => {},
    onSelectNode: () => {},
    onDeleteRelation: () => {},
    onEdgeEditChange: () => {},
    onSaveEdgeEdit: () => { saveCalls += 1; },
    onFocusEdgeNode: () => {},
  });
  t.after(() => view.unmount());

  const labelInput = view.container.querySelector('input[aria-label="Relation label"]') as HTMLInputElement | null;
  assert.ok(labelInput, 'edge label input must expose aria-label');

  // IME composing Enter MUST NOT trigger save.
  await act(async () => {
    labelInput!.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
      key: 'Enter',
      isComposing: true,
      bubbles: true,
      cancelable: true,
    }));
  });
  assert.equal(saveCalls, 0, 'IME composing Enter must not submit edge edit');

  // Normal Enter triggers save.
  await act(async () => {
    labelInput!.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
      key: 'Enter',
      isComposing: false,
      bubbles: true,
      cancelable: true,
    }));
  });
  assert.equal(saveCalls, 1);

  // Node view exposes tablist/tab/tabpanel semantics and disables Link for tag nodes.
  await view.render({
    node: { id: 'tag:vtol', type: 'tag', label: '#vtol' },
    edge: null,
    nodeById: new Map(),
    connections: [],
    customEdges: [],
    edgeEdit: null,
    displayNodeLabel: (n: any) => n.label,
    edgeTypeLabel: () => 'Tag',
    ragStatusLabel: () => 'None',
    l,
    onClose: () => {},
    onOpenNode: () => {},
    onFocusLocal: () => {},
    onStartQuickRelation: () => {},
    onSelectEdge: () => {},
    onSelectNode: () => {},
    onDeleteRelation: () => {},
    onEdgeEditChange: () => {},
    onSaveEdgeEdit: () => {},
    onFocusEdgeNode: () => {},
  });
  assert.ok(view.container.querySelector('[role="tablist"]'));
  assert.equal(view.container.querySelectorAll('[role="tab"]').length, 3);
  assert.ok(view.container.querySelector('[role="tabpanel"]'));
  const linkBtn = [...view.container.querySelectorAll('button')]
    .find((btn) => btn.textContent?.trim() === 'Link') as HTMLButtonElement | undefined;
  assert.ok(linkBtn, 'Link action button should be rendered');
  assert.equal(linkBtn!.disabled, true, 'Link action must be disabled for non-paper/non-note tag nodes');
  const overview = view.container.querySelector<HTMLButtonElement>('#graph-inspector-tab-overview')!;
  await act(async () => {
    overview.focus();
    overview.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
  });
  assert.equal(dom.window.document.activeElement?.id, 'graph-inspector-tab-stats');
  assert.equal(view.container.querySelector('[role="tabpanel"]')?.id, 'graph-inspector-panel-stats');

});

// ============================================================================
// 10. E4 + E7 UI: KnowledgeGraphWorkspace contracts (saveEdgeEdit unlock, focus reset, Menu context menu, error banner)
// ============================================================================

test('E4/E7: KnowledgeGraphWorkspace unlocks saveEdgeEdit on no-op, clears blocking filters on OPEN_GRAPH_FOCUS_EVENT, stacks dismissible errors, and uses shared Menu', () => {
  const source = readFileSync(path.resolve(repoRoot, 'src/features/graph/KnowledgeGraphWorkspace.tsx'), 'utf8');

  // saveEdgeEdit resets working: false inside finally (including early no-op return).
  assert.match(source, /const saveEdgeEdit = useCallback\(async \(\) => \{[\s\S]*?finally \{\s*setEdgeEdit\(\(current\) => \(current \? \{ \.\.\.current, working: false \} : current\)\);/);
  assert.match(source, /nextLabel === prevLabel[\s\S]*?return;/, 'no-op edge save returns early while finally resets working');

  // OPEN_GRAPH_FOCUS_EVENT clears search, debouncedSearch, and facets.
  assert.match(source, /const applyFocus = \(detail: OpenGraphFocusEventDetail \| null\) => \{[\s\S]*?setSearch\(''\);[\s\S]*?setDebouncedSearch\(''\);[\s\S]*?setFacets\(\{ \.\.\.DEFAULT_GRAPH_FACETS \}\);/);

  // Error banner is dismissible and stacked inside shared flex-col container with quick-relation bar.
  assert.match(source, /data-graph-banner-stack/);
  assert.match(source, /aria-label=\{l\('关闭错误提示', 'Dismiss error'\)\}/);

  // Right-click context menu uses shared Menu primitive and disables illegal actions for unsupported node types.
  assert.match(source, /import \{ Menu, type MenuEntry \} from '\.\.\/\.\.\/ui\/menu';/);
  assert.match(source, /const canCreateCustomRelation = \(node\.type === 'paper' \|\| node\.type === 'note'\) && !isVirtualCluster;/);
  assert.match(source, /<Menu\s+x=\{contextMenu\.x\}\s+y=\{contextMenu\.y\}/);
});

test('Batch4/GraphLayout: shared headless builder preserves preset positions and workspace routes scope switches through full layout with timer cleanup', () => {
  const headlessSource = readFileSync(path.resolve(repoRoot, 'src/features/graph/graphLayoutHeadless.ts'), 'utf8');
  const workerSource = readFileSync(path.resolve(repoRoot, 'src/features/graph/graphLayout.worker.ts'), 'utf8');
  const fallbackSource = readFileSync(path.resolve(repoRoot, 'src/features/graph/graphLayoutFallback.ts'), 'utf8');
  const workspaceSource = readFileSync(path.resolve(repoRoot, 'src/features/graph/KnowledgeGraphWorkspace.tsx'), 'utf8');

  // Layer 1: shared headless builder uses explicit preset layout and type-only cytoscape import.
  assert.match(headlessSource, /import type cytoscape from ['"]cytoscape['"]/);
  assert.match(headlessSource, /layout:\s*\{\s*name:\s*['"]preset['"]\s*\}/);
  assert.match(workerSource, /runHeadlessGraphLayout/);
  assert.match(fallbackSource, /runHeadlessGraphLayout/);

  // Layer 2: workspace forwards current snapshots and resize events to the headless controller.
  assert.match(workspaceSource, /const graphScopeKey = useMemo\(/);
  assert.match(workspaceSource, /facets\.communityId/);
  assert.match(workspaceSource, /canvas\.syncSnapshot\(/);
  assert.match(workspaceSource, /canvas\.resize\(/);
  assert.match(workspaceSource, /const loadRequestKey = useMemo\(/);
  assert.match(workspaceSource, /snapshotState\.requestKey !== loadRequestKey/);
  assert.match(workspaceSource, /const activeEdgeTypes =/);
  assert.match(workspaceSource, /Number\(facets\.minSimilarity\) \|\| 0/);
});

// ============================================================================
// 11. E8 UI: LiteraturePaperDetails blocks Enter during IME composition
// ============================================================================

test('E8: LiteraturePaperDetails inline editor blocks Enter submit when isComposing is true', async (t) => {
  currentLocale = 'zh-CN';
  const { default: LiteraturePaperDetails } = await loadBundledModule(
    'src/features/literature/components/LiteraturePaperDetails.tsx',
    {
      useWheelScrollDelegate: 'export const useWheelScrollDelegate = () => () => {};',
      paperHistory: 'export const loadPaperHistory = () => null; export const PAPER_READING_HEATMAP_UPDATED_EVENT = "pq-test:hm";',
      clipboard: 'export const copyTextToClipboard = async () => true;',
      bibtex: 'export const paperToBibtexEntry = () => "";',
      bibliography: 'export const formatBibliographyEntry = () => "";',
      literatureUi: 'export const paperPdfPath = () => "/tmp/p.pdf"; export const paperTranslatedPdfAttachment = () => null;',
      titleDisplay: 'export const resolvePaperTitleDisplay = (p) => ({ primary: p.title, secondary: null });',
      paperDetailsSections: 'export const loadPaperDetailsSections = () => ({ information: false, abstract: false, overview: false, keywords: false, notes: false, readingTime: true }); export const persistPaperDetailsSections = () => {};',
      paperOverviewPresentation: 'export const parsePaperOverviewForDisplay = () => [];',
      PaperEditForm: 'export default function PaperEditForm() { return null; }',
      PaperAttachments: 'export default function PaperAttachments() { return null; }',
      PdfQualityPanel: 'export function PdfQualityPanel() { return null; }',
      PdfLocatorPanel: 'export function PdfLocatorPanel() { return null; }',
      PaperDetailsStatusBar: 'export default function PaperDetailsStatusBar() { return null; }',
      PaperRagPanel: 'export default function PaperRagPanel() { return null; }',
      MetadataRecognitionDialog: 'export default function MetadataRecognitionDialog() { return null; }',
      usePaperFileLocationMenu: 'export const usePaperFileLocationMenu = () => [];',
      LiteratureReadingTimeChart: 'export default function LiteratureReadingTimeChart() { return null; }',
      RetainPdfTranslationPanel: 'export default function RetainPdfTranslationPanel() { return null; }',
      TranslatedPdfLanguageDialog: 'export default function TranslatedPdfLanguageDialog() { return null; }',
      dialog: 'export const Dialog = ({ open, children }) => (open ? children : null); export const ConfirmDialog = () => null;',
      menu: 'export const Menu = () => null;',
      toast: 'export const toast = () => {};',
    },
  );

  const savedRequests: any[] = [];
  const paper = makePaper('ime-1', { title: 'Original Title' });
  const view = await mountComponent(LiteraturePaperDetails, {
    selectedPaper: paper,
    titleDisplayMode: 'both',
    saving: false,
    categories: [],
    libraryTags: [],
    citationKeys: [],
    onOpenPaper: () => {},
    onSavePaper: async (req: any) => {
      savedRequests.push(req);
      return { ...paper, ...req };
    },
    onRestorePaperSelection: () => {},
  });
  t.after(() => view.unmount());

  // Click inline title edit button to open the input.
  const editTitleBtn = [...view.container.querySelectorAll('button')]
    .find((btn) => btn.getAttribute('title') === '编辑标题') as HTMLButtonElement | undefined;
  assert.ok(editTitleBtn, 'inline title edit button should exist');
  await act(async () => { editTitleBtn!.click(); });

  const input = view.container.querySelector('input') as HTMLInputElement | null;
  assert.ok(input, 'inline title input should appear');

  // Press Enter with isComposing: true -> MUST NOT commit/save!
  await act(async () => {
    input!.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
      key: 'Enter',
      isComposing: true,
      bubbles: true,
      cancelable: true,
    }));
    await Promise.resolve();
  });
  assert.equal(savedRequests.length, 0, 'IME composing Enter must not commit inline edit');

  // Press Enter with isComposing: false -> commits!
  await act(async () => {
    input!.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
      key: 'Enter',
      isComposing: false,
      bubbles: true,
      cancelable: true,
    }));
    await Promise.resolve();
  });
  assert.equal(savedRequests.length, 1);
});

// ============================================================================
// 12. E5 UI: LiteraturePaperList scroll reset, ragStatusUnavailable indicator, compact excluded chip
// ============================================================================

test('E5: LiteraturePaperList resets scrollTop on query changes, shows ragStatusUnavailable banner, and keeps excluded chip visible in compact mode', async (t) => {
  currentLocale = 'en-US';
  const { default: LiteraturePaperList } = await loadBundledModule(
    'src/features/literature/components/LiteraturePaperList.tsx',
    {
      useWheelScrollDelegate: 'export const useWheelScrollDelegate = () => () => {};',
      paperHistory: 'export const loadPaperHistoryMap = () => ({}); export const PAPER_READING_HEATMAP_UPDATED_EVENT = "pq-test:hm";',
      literatureUi: 'export const paperAuthors = () => "Author"; export const paperPdfPath = (p) => p?.attachments?.[0]?.storedPath ?? "";',
      titleDisplay: 'export const resolvePaperTitleDisplay = (p) => ({ primary: p.title, secondary: null });',
      LiteratureReadingHeatmapPreview: 'export default function LiteratureReadingHeatmapPreview() { return null; }',
      LiteratureToolbar: `
        const React = require('react');
        export default function LiteratureToolbar(props) {
          return React.createElement('button', {
            type: 'button',
            'data-toggle-compact': '',
            onClick: () => props.onCompact(!props.compact),
          }, props.compact ? 'compact' : 'comfortable');
        }
      `,
    },
  );

  const list = Array.from({ length: 70 }, (_, idx) => makePaper(`p-${idx}`, {
    ragEnabled: idx === 0 ? false : true,
  }));
  const defaultFilters = {
    favorite: false,
    recentlyRead: false,
    tagIds: [],
    yearFrom: null,
    yearTo: null,
    itemTypes: [],
    readStatus: null,
    hasPdf: false,
    hasTranslatedPdf: false,
    missingFile: false,
    hasSummary: false,
    mineruParsed: false,
    source: '',
    ragMembership: 'all',
    ragStatus: 'all',
  };
  const makeListProps = (overrides: Record<string, unknown> = {}) => ({
    loading: false,
    working: false,
    papers: list,
    paperStatuses: {},
    selectedPaper: null,
    selectedCategoryId: 'cat-a',
    searchQuery: '',
    filters: defaultFilters,
    onFiltersChange: () => {},
    ragStatusUnavailable: true,
    ragIndexAvailable: true,
    tags: [],
    libraryTotal: list.length,
    sortBy: 'importedAt',
    sortDirection: 'desc',
    titleDisplayMode: 'both',
    statusMessage: '',
    error: '',
    onSearchQueryChange: () => {},
    onSortChange: () => {},
    onTitleDisplayModeChange: () => {},
    onImportPdfs: () => {},
    onInspectPdfAssets: () => {},
    onRefresh: () => {},
    onSelectPaper: () => {},
    onOpenPaper: () => {},
    onPaperDragStart: () => {},
    onPaperReorder: () => {},
    onPaperDropOnCategory: () => {},
    onPaperPointerDragOverCategory: () => {},
    onPaperContextMenu: () => {},
    ...overrides,
  });

  const view = await mountComponent(LiteraturePaperList, makeListProps());
  t.after(() => view.unmount());

  // 1. Degraded RAG indicator banner is shown AND non-excluded rows show Index unavailable (not misleading "Not indexed").
  const banner = view.container.querySelector('[data-rag-status-unavailable]');
  assert.ok(banner, 'ragStatusUnavailable must display degraded indicator banner');
  const ragChips = [...view.container.querySelectorAll('[data-paper-rag-chip]')];
  assert.ok(ragChips.some((chip) => /Paused/.test(chip.textContent ?? '')), 'excluded paper keeps Paused label');
  assert.ok(ragChips.some((chip) => /Index unavailable/.test(chip.textContent ?? '')), 'non-excluded paper shows Index unavailable');
  assert.equal(ragChips.some((chip) => /Not indexed/.test(chip.textContent ?? '')), false, 'must not show misleading Not indexed when store is unavailable');

  // 2. Toggle compact mode -> excluded chip MUST remain visible!
  const compactToggle = view.container.querySelector('[data-toggle-compact]') as HTMLButtonElement;
  await act(async () => { compactToggle.click(); });
  const compactChips = [...view.container.querySelectorAll('[data-paper-rag-chip]')];
  assert.ok(compactChips.some((chip) => /Paused/.test(chip.textContent ?? '')), 'excluded RAG chip must stay visible in compact mode');

  // 3. Scroll down and change selectedCategoryId -> scrollTop MUST reset to 0!
  const scroller = view.container.querySelector('[data-wheel-scroll-target]') as HTMLElement;
  await act(async () => {
    scroller.scrollTop = 2400;
    scroller.dispatchEvent(new dom.window.Event('scroll', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  assert.equal(scroller.scrollTop, 2400);

  await view.render(makeListProps({ selectedCategoryId: 'cat-b' }));
  assert.equal(scroller.scrollTop, 0, 'switching category must reset virtual list scrollTop to 0');

  // Scroll down again and change searchQuery -> scrollTop resets to 0!
  await act(async () => {
    scroller.scrollTop = 1800;
    scroller.dispatchEvent(new dom.window.Event('scroll', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  await view.render(makeListProps({ selectedCategoryId: 'cat-b', searchQuery: 'tiltrotor' }));
  assert.equal(scroller.scrollTop, 0, 'changing search query must reset virtual list scrollTop to 0');
});

// ============================================================================
// 13. E4 Layout: graphLayoutRunner supersedes piled-up layout jobs & clears timeouts cleanly
// ============================================================================

test('E4: graphLayoutRunner supersedes queued layout work, terminates busy worker, recreates fresh worker, and clears timeouts', async () => {
  // 1. Strict single-flight superseding mode (supersedePending: true)
  const workersA = [createFakeWorker(), createFakeWorker()];
  let createdA = 0;
  let fallbackCallsA = 0;
  const singleClient = createGraphLayoutClient({
    timeoutMs: 30,
    supersedePending: true,
    createWorker: () => workersA[createdA++] as unknown as LayoutWorkerLike,
    runFallback: () => {
      fallbackCallsA += 1;
      return [{ id: 'fb', x: 0, y: 0 }];
    },
  });

  const first = singleClient.requestLayout([{ id: 'a' }], []);
  const second = singleClient.requestLayout([{ id: 'b' }], []);

  await assert.rejects(first, new RegExp(GRAPH_LAYOUT_SUPERSEDED_ERROR));
  assert.equal(workersA[0].terminated, true, 'busy worker must be terminated when superseded');
  assert.equal(createdA, 2, 'fresh worker must be created for newer request');

  const msgB = workersA[1].messages[0] as { id: number };
  workersA[1].respond({
    id: msgB.id,
    protocol: GRAPH_LAYOUT_WORKER_PROTOCOL,
    ok: true,
    positions: [{ id: 'b', x: 10, y: 20 }],
  });
  assert.deepEqual(await second, [{ id: 'b', x: 10, y: 20 }]);

  // Wait past timeoutMs to prove superseded request's timeout was cleared and does NOT trigger fallback!
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(fallbackCallsA, 0, 'cleared timeout must not trigger fallback');
  singleClient.dispose();

  // 2. Default maxConcurrent=2 prevents unbounded queue pile-up on 3rd concurrent request.
  const workersB = [createFakeWorker(), createFakeWorker()];
  let createdB = 0;
  let fallbackCallsB = 0;
  const defaultClient = createGraphLayoutClient({
    timeoutMs: 30,
    createWorker: () => workersB[createdB++] as unknown as LayoutWorkerLike,
    runFallback: () => {
      fallbackCallsB += 1;
      return [{ id: 'fb', x: 0, y: 0 }];
    },
  });

  const req1 = defaultClient.requestLayout([{ id: 'n1' }], []);
  const req2 = defaultClient.requestLayout([{ id: 'n2' }], []);
  const req3 = defaultClient.requestLayout([{ id: 'n3' }], []);

  await assert.rejects(req1, new RegExp(GRAPH_LAYOUT_SUPERSEDED_ERROR));
  await assert.rejects(req2, new RegExp(GRAPH_LAYOUT_SUPERSEDED_ERROR));
  assert.equal(workersB[0].terminated, true, 'piled-up worker must be terminated on 3rd concurrent request');
  assert.equal(createdB, 2);

  const msg3 = workersB[1].messages[0] as { id: number };
  workersB[1].respond({
    id: msg3.id,
    protocol: GRAPH_LAYOUT_WORKER_PROTOCOL,
    ok: true,
    positions: [{ id: 'n3', x: 5, y: 6 }],
  });
  assert.deepEqual(await req3, [{ id: 'n3', x: 5, y: 6 }]);

  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(fallbackCallsB, 0, 'superseded timers must be cleared without spurious timeout fallback');
  defaultClient.dispose();
});
