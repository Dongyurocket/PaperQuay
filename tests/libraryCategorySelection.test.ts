import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import type { LibraryCatalogProbeHandle } from './fixtures/libraryCatalogProbe';

test.after(stopEsbuild);

const { act } = React;

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
});
test.after(() => dom.window.close());
for (const name of [
  'window', 'document', 'navigator', 'Node', 'Element', 'HTMLElement',
  'HTMLInputElement', 'Event', 'CustomEvent', 'MouseEvent', 'localStorage',
]) {
  Object.defineProperty(globalThis, name, {
    value: (dom.window as unknown as Record<string, unknown>)[name],
    configurable: true,
    writable: true,
  });
}
(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const require = createRequire(import.meta.url);

// esbuild 别名：图书馆/桌面服务在 jsdom 里不可用，用全局闸门交给用例计数与应答。
const MOCKS: Record<string, string> = {
  library: `
export const initializeLiteratureLibrary = () => globalThis.__libraryCatalogTest.initialize();
export const queryLibraryPapers = (request) => globalThis.__libraryCatalogTest.query(request);
export const listLibraryCategories = () => globalThis.__libraryCatalogTest.listCategories();
export const listAllLibraryPapers = async () =>
  globalThis.__libraryCatalogTest.listAllPapers
    ? globalThis.__libraryCatalogTest.listAllPapers()
    : [];
export const listLibraryTags = async () => [];
export const getLibraryPaperSummary = async (paperId) =>
  globalThis.__libraryCatalogTest.getSummary
    ? globalThis.__libraryCatalogTest.getSummary(paperId)
    : null;
export const getLibraryPaper = (paperId) => globalThis.__libraryCatalogTest.getPaper(paperId);
`,
  desktop: `
export const localPathsExist = async (paths) =>
  globalThis.__libraryCatalogTest.localPathsExist
    ? globalThis.__libraryCatalogTest.localPathsExist(paths)
    : paths.map(() => false);
`,
  lucide: `
export const Database = () => null;
export const Folder = () => null;
export const FolderOpen = () => null;
export const Star = () => null;
`,
};

const bundle = await build({
  entryPoints: ['tests/fixtures/libraryCatalogProbe.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  jsx: 'automatic',
  external: ['react', 'react/*', 'react-dom', 'react-dom/*'],
  write: false,
  logLevel: 'silent',
  plugins: [{
    name: 'library-catalog-test-mocks',
    setup(builder) {
      builder.onResolve({ filter: /services\/library$/ }, () => ({ path: 'library', namespace: 'mock' }));
      builder.onResolve({ filter: /services\/desktop$/ }, () => ({ path: 'desktop', namespace: 'mock' }));
      builder.onResolve({ filter: /^lucide-react$/ }, () => ({ path: 'lucide', namespace: 'mock' }));
      builder.onLoad({ filter: /.*/, namespace: 'mock' }, (args) => ({
        contents: MOCKS[args.path],
        loader: 'js',
      }));
    },
  }],
});

const probeModule = { exports: {} as Record<string, unknown> };
new Function('require', 'module', 'exports', bundle.outputFiles![0].text)(
  require,
  probeModule,
  probeModule.exports,
);
const { LibraryCatalogProbe } = probeModule.exports as {
  LibraryCatalogProbe: React.ComponentType<{ onCatalog?: (catalog: LibraryCatalogProbeHandle) => void }>;
};

const categories = () => [
  {
    id: 'cat-all', name: '全部', parentId: null, sortOrder: 0,
    isSystem: true, systemKey: 'all', createdAt: 0, updatedAt: 0, paperCount: 0,
  },
  {
    id: 'cat-2', name: '分类二', parentId: null, sortOrder: 1,
    isSystem: false, systemKey: null, createdAt: 0, updatedAt: 0, paperCount: 0,
  },
];

const settings = {
  storageDir: 'C:/paperquay-test-library',
  zoteroLocalDataDir: '',
  importMode: 'copy',
  autoRenameFiles: false,
  fileNamingRule: '',
  createCategoryFolders: false,
  folderWatchEnabled: false,
  preserveOriginalPath: false,
  openAlexEnabled: false,
  openAlexApiKey: '',
  openAlexMailto: '',
};

function makePaper(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    title: `Paper ${id}`,
    titleZh: null,
    year: '2026',
    publication: 'Journal',
    doi: null,
    url: null,
    abstractText: null,
    itemType: 'journalArticle',
    keywords: [],
    importedAt: 1,
    updatedAt: 1,
    lastReadAt: null,
    readingProgress: 0,
    isFavorite: false,
    userNote: null,
    aiSummary: null,
    citation: null,
    source: 'local',
    sortOrder: 0,
    authors: [],
    tags: [],
    categoryIds: [],
    attachments: [],
    ragEnabled: true,
    ...overrides,
  };
}

interface ProbeHarness {
  queries: Array<Record<string, any>>;
  getCatalog: () => LibraryCatalogProbeHandle;
  root: ReturnType<typeof createRoot>;
  container: HTMLElement;
}

/** 真实防抖下轮询等待条件成立，避免 fake timers 卡住 jsdom 的 rAF/调度。 */
async function waitFor(condition: () => boolean, label: string, timeoutMs = 3000): Promise<void> {
  const startedAt = Date.now();
  while (!condition()) {
    if (Date.now() - startedAt > timeoutMs) assert.fail(`Timed out waiting for ${label}`);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
  }
}

async function settle(ms: number): Promise<void> {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
}

async function mountProbe(
  initialPapers: Array<Record<string, unknown>> = [],
  options: {
    localPathsExist?: (paths: string[]) => Promise<boolean[]>;
    listAllPapers?: () => Promise<Array<Record<string, unknown>>>;
    query?: (request: Record<string, any>) => Promise<Record<string, any>>;
    initialFilters?: Record<string, unknown>;
    waitForReady?: boolean;
    assertSingleInitialQuery?: boolean;
  } = {},
): Promise<ProbeHarness> {
  dom.window.localStorage.clear();
  if (options.initialFilters) {
    dom.window.localStorage.setItem(
      'paperquay-literature-filters-v1',
      JSON.stringify(options.initialFilters),
    );
  }
  const queries: Array<Record<string, any>> = [];
  (globalThis as Record<string, any>).__libraryCatalogTest = {
    initialize: async () => ({ settings, categories: categories() }),
    query: async (request: Record<string, any>) => {
      queries.push(request);
      if (options.query) {
        return options.query(request);
      }
      return {
        papers: request.offset ? [] : initialPapers,
        total: initialPapers.length,
        offset: request.offset ?? 0,
        limit: request.limit ?? 0,
      };
    },
    listCategories: async () => categories(),
    listAllPapers: options.listAllPapers,
    localPathsExist: options.localPathsExist,
  };

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  let latest: LibraryCatalogProbeHandle | null = null;

  await act(async () => {
    root.render(React.createElement(LibraryCatalogProbe, {
      onCatalog: (catalog: LibraryCatalogProbeHandle) => { latest = catalog; },
    }));
  });
  if (options.waitForReady === false) {
    return { queries, getCatalog: () => latest!, root, container };
  }
  await waitFor(
    () => Boolean(latest) && !latest!.loading && latest!.selectedCategoryId === 'cat-all',
    'first-screen library load',
  );
  // 首屏只查一次，且 first-screen skip 已被防抖 effect 消费。
  await settle(220);
  if (options.assertSingleInitialQuery !== false) {
    assert.equal(queries.length, 1, '首屏只发一次查询，first-screen skip 不应重复查询');
  }
  assert.equal(queries[0].categoryId, 'cat-all');

  return { queries, getCatalog: () => latest!, root, container };
}

async function unmountProbe(probe: ProbeHarness): Promise<void> {
  await act(async () => { probe.root.unmount(); });
  probe.container.remove();
  delete (globalThis as Record<string, any>).__libraryCatalogTest;
}

test('a late paper snapshot cannot undo setting or clearing a translated attachment language', async () => {
  const snapshot = (updatedAt: number, language: string | null) => makePaper('paper-1', {
    sourceRevision: 0, updatedAt, attachments: [{ id: 'translation', kind: 'translated-pdf', language }],
  });
  const initial = snapshot(10, 'und');
  const saved = snapshot(20, 'zh-CN');
  const cleared = snapshot(30, null);
  const probe = await mountProbe([initial]);
  const notify = (paper: object) => window.dispatchEvent(
    new CustomEvent('paperquay:native-paper-updated', { detail: { paper } }),
  );
  try {
    for (const [fresh, late] of [[saved, initial], [cleared, saved]]) {
      await act(async () => { notify(fresh); notify(late); });
      const accepted = probe.getCatalog().selectedPaper;
      assert.equal(accepted?.id, initial.id);
      assert.deepEqual(accepted?.attachments, fresh.attachments);
    }
  } finally {
    await unmountProbe(probe);
  }
});

test('parallel page and full-library reads keep the newest translation in the visible row', async () => {
  const translation = (language: string | null) => [{ id: 'translation', kind: 'translated-pdf', language }];
  const initial = makePaper('paper-1', { updatedAt: 10, attachments: translation('pt-BR') });
  const cleared = { ...initial, updatedAt: 20, attachments: translation(null) };
  const probe = await mountProbe([initial], { listAllPapers: async () => [cleared] });
  try {
    await act(async () => { await probe.getCatalog().refreshAll(); });
    assert.deepEqual(probe.getCatalog().selectedPaper?.attachments, cleared.attachments);
  } finally {
    await unmountProbe(probe);
  }
});

test('reading summaries compare source generations before merging translated attachments', async () => {
  const initial = makePaper('paper-1', { sourceRevision: 0, updatedAt: 50 });
  const probe = await mountProbe([initial]);
  const replacement = { ...initial, sourceRevision: 1, updatedAt: 10, primaryAttachmentId: 'original-2',
    attachments: [{ id: 'original-2', kind: 'pdf' }, { id: 'translation', kind: 'translated-pdf', language: null }] };
  try {
    for (const summary of [replacement, initial]) {
      (globalThis as Record<string, any>).__libraryCatalogTest.getSummary = async () => summary;
      await act(async () => {
        window.dispatchEvent(new CustomEvent('paperquay:library-reading-updated', { detail: { paperId: initial.id } }));
      });
      const accepted = probe.getCatalog().selectedPaper;
      assert.equal(accepted?.sourceRevision, 1);
      assert.equal(accepted?.primaryAttachmentId, 'original-2');
      assert.deepEqual(accepted?.attachments, replacement.attachments);
    }
  } finally {
    await unmountProbe(probe);
  }
});

test('unversioned events read back the attachment by paper ID and ignore superseded reads', async () => {
  const initial = makePaper('paper-1', { sourceRevision: 0 });
  const probe = await mountProbe([initial]);
  const reads: Array<(paper: object) => void> = [];
  (globalThis as Record<string, any>).__libraryCatalogTest.getPaper = (id: string) => {
    assert.equal(id, initial.id);
    return new Promise<object>(resolve => reads.push(resolve));
  };
  const unknown = { ...initial, updatedAt: undefined, title: 'unverified' };
  const notify = (paper: object) => window.dispatchEvent(
    new CustomEvent('paperquay:native-paper-updated', { detail: { paper } }),
  );
  try {
    await act(async () => { notify(unknown); notify(unknown); });
    assert.equal(probe.getCatalog().selectedPaper?.title, initial.title);
    assert.equal(reads.length, 2);
    await act(async () => reads[1]({ ...initial, updatedAt: 30, title: 'new read' }));
    await act(async () => reads[0]({ ...initial, updatedAt: 20, title: 'old read' }));
    assert.equal(probe.getCatalog().selectedPaper?.title, 'new read');

    // An id-only invalidation can be followed by an intermediate notification while IPC is pending.
    await act(async () => {
      window.dispatchEvent(new CustomEvent('paperquay:native-paper-updated', { detail: { paperId: initial.id } }));
      notify({ ...initial, updatedAt: 40, title: 'intermediate' });
    });
    assert.equal(probe.getCatalog().selectedPaper?.title, 'intermediate');
    await act(async () => reads[2]({ ...initial, updatedAt: 50, title: 'committed' }));
    assert.equal(probe.getCatalog().selectedPaper?.title, 'committed');
    await act(async () => {
      notify(unknown);
      notify({ ...initial, updatedAt: 1, sourceRevision: 1, title: 'replacement' });
      reads[3]({ ...initial, updatedAt: 60, title: 'previous generation' });
    });
    assert.equal(probe.getCatalog().selectedPaper?.title, 'replacement');
  } finally {
    await unmountProbe(probe);
  }
});

test('点击当前已选分类不查询，且不会吞掉随后的筛选查询', async () => {
  const probe = await mountProbe();
  try {
    const beforeClick = probe.queries.length;
    await act(async () => { probe.getCatalog().handleSelectCategory('cat-all'); });
    const afterClick = probe.queries.length;
    assert.equal(afterClick, beforeClick, '点击当前已选分类不应发请求');

    await act(async () => {
      probe.getCatalog().setFilters((filters) => ({ ...filters, favorite: true }));
    });
    await waitFor(
      () => probe.queries.length === afterClick + 1,
      '筛选变化后的防抖查询',
    );
    await settle(250);
    assert.equal(probe.queries.length, afterClick + 1, '陈旧 skip 不得吞掉或复制后续查询');
    assert.equal(probe.queries[probe.queries.length - 1].favorite, true, '查询携带新的筛选条件');
  } finally {
    await unmountProbe(probe);
  }
});

test('文库后台摘要、MinerU 与文献更新在窗格拖动结束后合并提交', async () => {
  const paper = {
    id: 'paper-resize-events',
    title: 'Drag-safe title',
    titleZh: null,
    year: '2026',
    publication: 'Journal',
    doi: null,
    url: null,
    abstractText: null,
    itemType: 'journalArticle',
    keywords: [],
    importedAt: 1,
    updatedAt: 1,
    lastReadAt: null,
    readingProgress: 0,
    isFavorite: false,
    userNote: null,
    aiSummary: null,
    citation: null,
    source: 'local',
    sortOrder: 0,
    authors: [],
    tags: [],
    categoryIds: [],
    attachments: [],
    ragEnabled: true,
  };
  const probe = await mountProbe([paper]);
  try {
    assert.equal(probe.getCatalog().selectedPaper?.id, paper.id);
    await settle(40);

    document.body.classList.add('pq-resizing');
    await act(async () => {
      window.dispatchEvent(new CustomEvent('paperquay:native-paper-updated', {
        detail: { paper: { ...paper, title: 'Updated while resizing' } },
      }));
      window.dispatchEvent(new CustomEvent('paperquay:native-summary-updated', {
        detail: { paperId: paper.id, aiSummary: 'first summary' },
      }));
      window.dispatchEvent(new CustomEvent('paperquay:native-summary-updated', {
        detail: { paperId: paper.id, aiSummary: 'latest summary' },
      }));
      window.dispatchEvent(new CustomEvent('paperquay:native-mineru-status-updated', {
        detail: { paperId: paper.id, mineruParsed: true },
      }));
    });

    assert.equal(probe.getCatalog().selectedPaper?.title, paper.title);
    assert.equal(probe.getCatalog().selectedPaper?.aiSummary, null);
    assert.notEqual(probe.getCatalog().paperStatuses[paper.id]?.mineruParsed, true);

    await act(async () => {
      document.body.classList.remove('pq-resizing');
      window.dispatchEvent(new Event('pq-resize-end'));
    });

    const catalog = probe.getCatalog();
    assert.equal(catalog.selectedPaper?.title, 'Updated while resizing');
    assert.equal(catalog.selectedPaper?.aiSummary, 'latest summary');
    assert.equal(catalog.paperStatuses[paper.id]?.mineruParsed, true);
    assert.equal(catalog.paperStatuses[paper.id]?.checkingMineru, false);
  } finally {
    document.body.classList.remove('pq-resizing');
    await unmountProbe(probe);
  }
});

test('拖动期间较晚到达的原生论文快照不会被较早摘要覆盖', async () => {
  const paper = makePaper('paper-order-race', { aiSummary: 'initial summary' });
  const probe = await mountProbe([paper]);
  try {
    document.body.classList.add('pq-resizing');
    await act(async () => {
      window.dispatchEvent(new CustomEvent('paperquay:native-summary-updated', {
        detail: { paperId: paper.id, aiSummary: 'earlier summary event' },
      }));
      window.dispatchEvent(new CustomEvent('paperquay:native-paper-updated', {
        detail: {
          paper: {
            ...paper,
            title: 'Later full paper snapshot',
            aiSummary: 'summary from later snapshot',
          },
        },
      }));
    });
    assert.equal(probe.getCatalog().selectedPaper?.title, paper.title);
    assert.equal(probe.getCatalog().selectedPaper?.aiSummary, 'initial summary');

    await act(async () => {
      document.body.classList.remove('pq-resizing');
      window.dispatchEvent(new Event('pq-resize-end'));
    });
    assert.equal(probe.getCatalog().selectedPaper?.title, 'Later full paper snapshot');
    assert.equal(probe.getCatalog().selectedPaper?.aiSummary, 'summary from later snapshot');
  } finally {
    document.body.classList.remove('pq-resizing');
    await unmountProbe(probe);
  }
});

test('后台 MinerU 检查不会覆盖拖动期间到达的原生状态', async () => {
  let resolvePaths!: (value: boolean[]) => void;
  const pendingPaths = new Promise<boolean[]>((resolve) => {
    resolvePaths = resolve;
  });
  const paper = makePaper('paper-status-race');
  const probe = await mountProbe([paper], {
    localPathsExist: () => pendingPaths,
  });
  try {
    document.body.classList.add('pq-resizing');
    await act(async () => {
      resolvePaths([false]);
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      window.dispatchEvent(new CustomEvent('paperquay:native-mineru-status-updated', {
        detail: { paperId: paper.id, mineruParsed: true },
      }));
      window.dispatchEvent(new CustomEvent('paperquay:native-summary-updated', {
        detail: { paperId: paper.id, aiSummary: 'summary from while dragging' },
      }));
    });
    await act(async () => {
      document.body.classList.remove('pq-resizing');
      window.dispatchEvent(new Event('pq-resize-end'));
      await Promise.resolve();
      await Promise.resolve();
    });

    const status = probe.getCatalog().paperStatuses[paper.id];
    assert.equal(status?.mineruParsed, true, 'stale path scan must not clear native MinerU status');
    assert.equal(status?.overviewGenerated, true, 'stale path scan must preserve summary state');
    assert.equal(status?.checkingMineru, false);
  } finally {
    document.body.classList.remove('pq-resizing');
    await unmountProbe(probe);
  }
});

test('刷新查询结果会合并查询期间到达的原生论文与摘要更新', async () => {
  const paper = makePaper('paper-query-race');
  const probe = await mountProbe([paper]);
  try {
    let resolveQuery!: (value: Record<string, unknown>) => void;
    const pendingQuery = new Promise<Record<string, unknown>>((resolve) => {
      resolveQuery = resolve;
    });
    let deferredRequest: Record<string, unknown> | null = null;
    (globalThis as Record<string, any>).__libraryCatalogTest.query = async (
      request: Record<string, unknown>,
    ) => {
      deferredRequest = request;
      probe.queries.push(request);
      return pendingQuery;
    };

    let refreshPromise!: Promise<unknown>;
    await act(async () => {
      refreshPromise = probe.getCatalog().refreshPapers();
    });
    assert.ok(deferredRequest, 'refresh should issue the deferred query');
    await act(async () => {
      document.body.classList.add('pq-resizing');
      window.dispatchEvent(new CustomEvent('paperquay:native-paper-updated', {
        detail: { paper: { ...paper, title: 'Fresh native title', aiSummary: 'older summary' } },
      }));
      window.dispatchEvent(new CustomEvent('paperquay:native-summary-updated', {
        detail: { paperId: paper.id, aiSummary: 'Fresh native summary' },
      }));
      resolveQuery({
        papers: [paper],
        total: 1,
        offset: 0,
        limit: 500,
        ragStatusAvailable: null,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      document.body.classList.remove('pq-resizing');
      window.dispatchEvent(new Event('pq-resize-end'));
      await refreshPromise;
    });

    const selected = probe.getCatalog().selectedPaper;
    assert.equal(selected?.title, 'Fresh native title');
    assert.equal(selected?.aiSummary, 'Fresh native summary');
  } finally {
    document.body.classList.remove('pq-resizing');
    await unmountProbe(probe);
  }
});

test('首屏首查结果会合并查询期间到达的原生论文与摘要更新', async () => {
  const paper = makePaper('paper-initial-query-race');
  let resolveInitialQuery!: (value: Record<string, any>) => void;
  const initialQuery = new Promise<Record<string, any>>((resolve) => {
    resolveInitialQuery = resolve;
  });
  let queryCount = 0;
  const probe = await mountProbe([], {
    waitForReady: false,
    query: () => {
      queryCount += 1;
      return queryCount === 1 ? initialQuery : new Promise(() => {});
    },
  });
  try {
    await waitFor(() => queryCount === 1, 'initial query started');
    await act(async () => {
      window.dispatchEvent(new CustomEvent('paperquay:native-paper-updated', {
        detail: {
          paper: {
            ...paper,
            title: 'Fresh initial native title',
            aiSummary: 'stale paper snapshot summary',
          },
        },
      }));
      window.dispatchEvent(new CustomEvent('paperquay:native-summary-updated', {
        detail: { paperId: paper.id, aiSummary: 'Fresh initial native summary' },
      }));
    });
    await act(async () => {
      resolveInitialQuery({
        papers: [paper],
        total: 1,
        offset: 0,
        limit: 500,
        ragStatusAvailable: null,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(
      () => Boolean(probe.getCatalog()?.selectedPaper) && !probe.getCatalog().loading,
      'initial query completed',
    );

    const selected = probe.getCatalog().selectedPaper;
    assert.equal(selected?.title, 'Fresh initial native title');
    assert.equal(selected?.aiSummary, 'Fresh initial native summary');
  } finally {
    await unmountProbe(probe);
  }
});

test('首屏 MinerU 全量补齐会合并快照请求期间到达的原生更新', async () => {
  const paper = makePaper('paper-initial-mineru-race', {
    aiSummary: 'initial summary',
  });
  let resolveAllPapers!: (papers: Array<Record<string, unknown>>) => void;
  const allPapers = new Promise<Array<Record<string, unknown>>>((resolve) => {
    resolveAllPapers = resolve;
  });
  let listAllStarted = false;
  let pathChecks = 0;
  let queryCount = 0;
  const probe = await mountProbe([], {
    initialFilters: {
      favorite: false,
      recentlyRead: false,
      tagIds: [],
      tagMatchMode: 'any',
      excludeTagIds: [],
      tiers: [],
      yearFrom: null,
      yearTo: null,
      itemTypes: [],
      readStatus: null,
      hasPdf: false,
      hasTranslatedPdf: false,
      missingFile: false,
      hasSummary: false,
      mineruParsed: true,
      source: '',
      ragMembership: 'all',
      ragStatus: 'all',
    },
    assertSingleInitialQuery: false,
    query: () => {
      queryCount += 1;
      if (queryCount > 1) {
        return new Promise(() => {});
      }
      return Promise.resolve({
        papers: [paper],
        total: 1,
        offset: 0,
        limit: 500,
        ragStatusAvailable: null,
      });
    },
    listAllPapers: () => {
      listAllStarted = true;
      return allPapers;
    },
    localPathsExist: async () => {
      pathChecks += 1;
      return [];
    },
  });
  try {
    await waitFor(
      () => listAllStarted && pathChecks >= 1,
      'initial MinerU all-paper request and status scan',
    );
    await act(async () => {
      window.dispatchEvent(new CustomEvent('paperquay:native-summary-updated', {
        detail: { paperId: paper.id, aiSummary: null },
      }));
      window.dispatchEvent(new CustomEvent('paperquay:native-paper-updated', {
        detail: {
          paper: {
            ...paper,
            title: 'Fresh MinerU snapshot title',
            aiSummary: null,
          },
        },
      }));
    });
    await act(async () => {
      resolveAllPapers([{
        ...paper,
        title: 'Stale MinerU snapshot title',
        aiSummary: 'stale MinerU snapshot summary',
      }]);
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(
      () => probe.getCatalog().allPapersSnapshotRef.current[0]?.title ===
        'Fresh MinerU snapshot title',
      'merged MinerU full snapshot',
    );
    await settle(20);

    const snapshotPaper = probe.getCatalog().allPapersSnapshotRef.current[0];
    assert.equal(snapshotPaper?.aiSummary, null);
    assert.equal(
      probe.getCatalog().paperStatuses[paper.id]?.overviewGenerated,
      false,
      'MinerU status scan must use the merged summary state',
    );
  } finally {
    await unmountProbe(probe);
  }
});

test('全库刷新快照与 MinerU 优先队列都使用合并后的原生更新', async () => {
  const visiblePaper = makePaper('paper-refresh-all-visible');
  const hiddenPaper = makePaper('paper-refresh-all-hidden');
  let pathChecks = 0;
  const probe = await mountProbe([visiblePaper], {
    localPathsExist: async () => {
      pathChecks += 1;
      return [];
    },
  });
  try {
    const pathChecksBeforeRefreshAll = pathChecks;
    let resolveRefreshQuery!: (value: Record<string, any>) => void;
    let resolveAllPapers!: (papers: Array<Record<string, unknown>>) => void;
    let refreshQueryStarted = false;
    let listAllStarted = false;
    const refreshQuery = new Promise<Record<string, any>>((resolve) => {
      resolveRefreshQuery = resolve;
    });
    const allPapers = new Promise<Array<Record<string, unknown>>>((resolve) => {
      resolveAllPapers = resolve;
    });
    (globalThis as Record<string, any>).__libraryCatalogTest.query = async (
      request: Record<string, any>,
    ) => {
      probe.queries.push(request);
      refreshQueryStarted = true;
      return refreshQuery;
    };
    (globalThis as Record<string, any>).__libraryCatalogTest.listAllPapers = async () => {
      listAllStarted = true;
      return allPapers;
    };

    await act(async () => {
      window.dispatchEvent(new Event('paperquay:external-library-write'));
      await Promise.resolve();
    });
    await waitFor(
      () => refreshQueryStarted && listAllStarted,
      'refreshAll requests started',
    );
    await act(async () => {
      window.dispatchEvent(new CustomEvent('paperquay:native-summary-updated', {
        detail: { paperId: hiddenPaper.id, aiSummary: null },
      }));
      window.dispatchEvent(new CustomEvent('paperquay:native-paper-updated', {
        detail: {
          paper: {
            ...hiddenPaper,
            title: 'Fresh refreshAll title',
            aiSummary: null,
          },
        },
      }));
    });
    await act(async () => {
      resolveRefreshQuery({
        papers: [visiblePaper],
        total: 1,
        offset: 0,
        limit: 500,
        ragStatusAvailable: null,
      });
      resolveAllPapers([
        visiblePaper,
        {
          ...hiddenPaper,
          title: 'Stale refreshAll title',
          aiSummary: 'stale refreshAll summary',
        },
      ]);
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(
      () => probe.getCatalog().allPapersSnapshotRef.current
        .find((paper) => paper.id === hiddenPaper.id)?.title === 'Fresh refreshAll title',
      'merged refreshAll full snapshot',
    );
    await waitFor(
      () => pathChecks > pathChecksBeforeRefreshAll,
      'prioritized MinerU status scan',
    );
    await settle(10);

    const hiddenSnapshot = probe.getCatalog().allPapersSnapshotRef.current
      .find((paper) => paper.id === hiddenPaper.id);
    assert.equal(hiddenSnapshot?.aiSummary, null);
    assert.equal(
      probe.getCatalog().paperStatuses[hiddenPaper.id]?.overviewGenerated,
      false,
      'prioritized queue must derive status from the merged snapshot',
    );
  } finally {
    await unmountProbe(probe);
  }
});

test('元数据更新后的重查会合并查询期间到达的原生论文与摘要更新', async () => {
  const paper = makePaper('paper-metadata-query-race');
  const probe = await mountProbe([paper]);
  try {
    await settle(20);
    let resolveQuery!: (value: Record<string, unknown>) => void;
    const pendingQuery = new Promise<Record<string, unknown>>((resolve) => {
      resolveQuery = resolve;
    });
    (globalThis as Record<string, any>).__libraryCatalogTest.query = async (
      request: Record<string, unknown>,
    ) => {
      probe.queries.push(request);
      return pendingQuery;
    };

    let reloadPromise!: Promise<void>;
    await act(async () => {
      reloadPromise = probe.getCatalog().reloadAfterPaperUpdate({
        ...paper,
        title: 'Metadata result',
      });
    });
    await act(async () => {
      document.body.classList.add('pq-resizing');
      window.dispatchEvent(new CustomEvent('paperquay:native-paper-updated', {
        detail: {
          paper: {
            ...paper,
            title: 'Native title during metadata query',
            aiSummary: 'Native snapshot summary',
          },
        },
      }));
      window.dispatchEvent(new CustomEvent('paperquay:native-summary-updated', {
        detail: { paperId: paper.id, aiSummary: 'Latest native summary' },
      }));
      resolveQuery({
        papers: [{ ...paper, title: 'Metadata result' }],
        total: 1,
        offset: 0,
        limit: 500,
        ragStatusAvailable: null,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      document.body.classList.remove('pq-resizing');
      window.dispatchEvent(new Event('pq-resize-end'));
      await reloadPromise;
    });

    const selected = probe.getCatalog().selectedPaper;
    assert.equal(selected?.title, 'Native title during metadata query');
    assert.equal(selected?.aiSummary, 'Latest native summary');
  } finally {
    document.body.classList.remove('pq-resizing');
    await unmountProbe(probe);
  }
});

test('较早发出的阅读摘要请求不会覆盖较新的阅读事件', async () => {
  const paper = makePaper('paper-reading-race');
  const probe = await mountProbe([paper]);
  try {
    let resolveFirst!: (value: Record<string, unknown>) => void;
    let resolveSecond!: (value: Record<string, unknown>) => void;
    const first = new Promise<Record<string, unknown>>((resolve) => {
      resolveFirst = resolve;
    });
    const second = new Promise<Record<string, unknown>>((resolve) => {
      resolveSecond = resolve;
    });
    let requestCount = 0;
    (globalThis as Record<string, any>).__libraryCatalogTest.getSummary = () => {
      requestCount += 1;
      return requestCount === 1 ? first : second;
    };

    await act(async () => {
      window.dispatchEvent(new CustomEvent('paperquay:library-reading-updated', {
        detail: { paperId: paper.id, readingProgress: 0.25, lastReadAt: 100 },
      }));
      window.dispatchEvent(new CustomEvent('paperquay:library-reading-updated', {
        detail: { paperId: paper.id, readingProgress: 0.8, lastReadAt: 200 },
      }));
      await Promise.resolve();
    });
    await act(async () => {
      resolveSecond({ id: paper.id, readingProgress: 0.8, lastReadAt: 200 });
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(probe.getCatalog().selectedPaper?.readingProgress, 0.8);

    await act(async () => {
      resolveFirst({ id: paper.id, readingProgress: 0.25, lastReadAt: 100 });
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(probe.getCatalog().selectedPaper?.readingProgress, 0.8);
    assert.equal(probe.getCatalog().selectedPaper?.lastReadAt, 200);
  } finally {
    await unmountProbe(probe);
  }
});

test('较早发出的阅读摘要响应不会覆盖期间到达的原生摘要事件', async () => {
  const paper = makePaper('paper-reading-native-race', { aiSummary: 'initial summary' });
  const probe = await mountProbe([paper]);
  try {
    let resolveSummary!: (value: Record<string, unknown>) => void;
    const pendingSummary = new Promise<Record<string, unknown>>((resolve) => {
      resolveSummary = resolve;
    });
    (globalThis as Record<string, any>).__libraryCatalogTest.getSummary = () =>
      pendingSummary;

    await act(async () => {
      window.dispatchEvent(new CustomEvent('paperquay:library-reading-updated', {
        detail: { paperId: paper.id, readingProgress: 0.6, lastReadAt: 200 },
      }));
      await Promise.resolve();
      window.dispatchEvent(new CustomEvent('paperquay:native-summary-updated', {
        detail: { paperId: paper.id, aiSummary: 'native summary wins' },
      }));
      await Promise.resolve();
    });
    await act(async () => {
      resolveSummary({
        id: paper.id,
        aiSummary: 'stale reading summary',
        readingProgress: 0.6,
        lastReadAt: 200,
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    assert.equal(probe.getCatalog().selectedPaper?.aiSummary, 'native summary wins');
  } finally {
    await unmountProbe(probe);
  }
});

test('较早发出的阅读摘要响应不会覆盖期间到达的原生论文更新', async () => {
  const paper = makePaper('paper-reading-native-paper-race', { aiSummary: 'initial summary' });
  const probe = await mountProbe([paper]);
  try {
    let resolveSummary!: (value: Record<string, unknown>) => void;
    const pendingSummary = new Promise<Record<string, unknown>>((resolve) => {
      resolveSummary = resolve;
    });
    (globalThis as Record<string, any>).__libraryCatalogTest.getSummary = () =>
      pendingSummary;

    await act(async () => {
      window.dispatchEvent(new CustomEvent('paperquay:library-reading-updated', {
        detail: { paperId: paper.id, readingProgress: 0.6, lastReadAt: 200 },
      }));
      await Promise.resolve();
    });
    await act(async () => {
      window.dispatchEvent(new CustomEvent('paperquay:native-paper-updated', {
        detail: {
          paper: {
            ...paper,
            title: 'native paper title wins',
            aiSummary: 'native paper summary wins',
          },
        },
      }));
      await Promise.resolve();
    });
    await act(async () => {
      resolveSummary({
        id: paper.id,
        title: 'stale reading summary title',
        aiSummary: 'stale reading summary',
        readingProgress: 0.6,
        lastReadAt: 200,
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    const selected = probe.getCatalog().selectedPaper;
    assert.equal(selected?.title, 'native paper title wins');
    assert.equal(selected?.aiSummary, 'native paper summary wins');
  } finally {
    await unmountProbe(probe);
  }
});

test('同一事件循环内对未选分类连点两次只发一次请求', async () => {
  const probe = await mountProbe();
  try {
    const beforeClick = probe.queries.length;
    const catalog = probe.getCatalog();
    await act(async () => {
      catalog.handleSelectCategory('cat-2');
      catalog.handleSelectCategory('cat-2');
    });
    assert.equal(probe.queries.length, beforeClick + 1, '双击只应触发一次分类查询');
    await settle(250);
    assert.equal(probe.queries.length, beforeClick + 1, '随后的防抖查询应按条件键跳过');
    assert.equal(probe.getCatalog().selectedCategoryId, 'cat-2');
  } finally {
    await unmountProbe(probe);
  }
});

test('分类 A 切到 B 立即查询一次，防抖不再重复', async () => {
  const probe = await mountProbe();
  try {
    const beforeClick = probe.queries.length;
    assert.equal(probe.getCatalog().selectedCategoryId, 'cat-all');

    await act(async () => { probe.getCatalog().handleSelectCategory('cat-2'); });
    assert.equal(probe.queries.length, beforeClick + 1, '切换分类立即查询一次');
    assert.equal(probe.queries[beforeClick].categoryId, 'cat-2');
    await settle(250);
    assert.equal(probe.queries.length, beforeClick + 1, '防抖不再重复同一条件');

    await act(async () => { probe.getCatalog().handleSelectCategory('cat-all'); });
    assert.equal(probe.queries.length, beforeClick + 2, '切回原分类立即查询一次');
    assert.equal(probe.queries[beforeClick + 1].categoryId, 'cat-all');
    await settle(250);
    assert.equal(probe.queries.length, beforeClick + 2, '切回后仍无重复查询');
  } finally {
    await unmountProbe(probe);
  }
});

test('分类动作（创建/删除/拖放）直接查询后，防抖不再重复同一条件', async () => {
  const probe = await mountProbe();
  try {
    const before = probe.queries.length;
    // 模拟 useCategoryActions 的「设置分类 + refreshPapers」路径：
    // 先登记本次分类查询的条件键，再选中分类并直接查询。
    await act(async () => {
      const catalog = probe.getCatalog();
      catalog.markCategoryQueryHandled('cat-2');
      catalog.setSelectedCategoryId('cat-2');
      await catalog.refreshPapers('cat-2');
    });
    assert.equal(probe.queries.length, before + 1, '设置分类 + refreshPapers 立即查询一次');
    assert.equal(probe.queries[before].categoryId, 'cat-2');
    await settle(260);
    assert.equal(probe.queries.length, before + 1, '超过防抖窗口后仍不应重复同一条件查询');
    assert.equal(probe.getCatalog().selectedCategoryId, 'cat-2');
  } finally {
    await unmountProbe(probe);
  }
});

test('useCategoryActions 三处直接分类查询都先登记条件键再改选择（源码守卫）', () => {
  const source = readFileSync(
    fileURLToPath(new URL('../src/features/literature/hooks/useCategoryActions.ts', import.meta.url)),
    'utf8',
  );
  // useCategoryActions 依赖确认弹窗/忙碌状态与 IPC 服务，jsdom 里低成本挂载成本过高；
  // 这里用源码守卫锁住三处直接查询的调用顺序，行为由上面的探针用例覆盖。
  const blocks: Array<[string, string, string]> = [
    [
      'handleSubmitCategoryName 创建分支',
      'const handleSubmitCategoryName = async (name: string) => {',
      'const handleDeleteCategory = (category: LiteratureCategory) => {',
    ],
    [
      'deleteCategoryAfterConfirm',
      'const deleteCategoryAfterConfirm = async (category: LiteratureCategory) => {',
      'const handleMoveCategory = async',
    ],
    [
      'assignPaperToCategory',
      'const assignPaperToCategory = async (paperId: string, category: LiteratureCategory) => {',
      'const handlePaperDropOnCategory =',
    ],
  ];

  for (const [label, start, end] of blocks) {
    const startIndex = source.indexOf(start);
    assert.notEqual(startIndex, -1, `${label} 必须存在`);
    const endIndex = source.indexOf(end, startIndex);
    assert.notEqual(endIndex, -1, `${label} 的结束标记必须存在`);
    const block = source.slice(startIndex, endIndex);
    const markIndex = block.indexOf('markCategoryQueryHandled(');
    const selectIndex = block.indexOf('setSelectedCategoryId(');
    const refreshIndex = block.indexOf('await refreshPapers(');

    assert.notEqual(markIndex, -1, `${label} 必须调用 markCategoryQueryHandled`);
    assert.notEqual(selectIndex, -1, `${label} 必须设置选中分类`);
    assert.notEqual(refreshIndex, -1, `${label} 必须直接查询文献`);
    assert.ok(markIndex < selectIndex, `${label} 必须在 setSelectedCategoryId 之前登记条件键`);
    assert.ok(selectIndex < refreshIndex, `${label} 必须在 refreshPapers 之前改选择`);
  }

  assert.equal(
    source.match(/markCategoryQueryHandled\(/g)?.length,
    3,
    '三处直接查询各调用一次 markCategoryQueryHandled',
  );
});
