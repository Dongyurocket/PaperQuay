import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

import {
  chooseMountedReaderTabIds,
  estimatePdfDocumentBytes,
} from '../src/features/reader/readerResourceBudget.ts';
import { DEFAULT_LIBRARY_FILTERS } from '../src/features/literature/libraryFilters.ts';
import type { LiteraturePaper } from '../src/types/library.ts';
import type { PositionedMineruBlock } from '../src/types/reader.ts';

test.after(stopEsbuild);

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);
const React = require('react');
const { act } = React;
const { createRoot } = require('react-dom/client');

const LUCIDE_EXPORTS = [
  'AlertTriangle', 'Archive', 'ArrowDownUp', 'Bookmark', 'BookOpenText', 'Check',
  'CheckCircle2', 'ChevronDown', 'ChevronRight', 'Copy', 'Database', 'ExternalLink',
  'FilePlus2', 'FileText', 'Filter', 'Folder', 'FolderOpen', 'FolderPlus',
  'GitBranch', 'GripVertical', 'Info', 'Languages', 'LayoutGrid', 'Loader2',
  'MoreHorizontal', 'PanelRightOpen', 'Pencil', 'Plus', 'RefreshCw', 'Search',
  'Sparkles', 'Square', 'SquareCheck', 'SquareMinus', 'Star', 'Tag', 'Trash2', 'X',
].map((name) => `export const ${name} = () => null;`).join('\n');

function makePaper(id: string, overrides: Partial<LiteraturePaper> = {}): LiteraturePaper {
  return {
    id,
    title: `Paper ${id}`,
    titleZh: null,
    year: '2026',
    publication: 'Journal of Aeroacoustics',
    doi: `10.1000/${id}`,
    url: null,
    abstractText: null,
    itemType: 'journalArticle',
    tier: null,
    keywords: [],
    importedAt: 1,
    updatedAt: 100,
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

const dom = new JSDOM('<!doctype html><html lang="en"><body><div id="root"></div></body></html>', {
  url: 'https://paperquay.test/',
  pretendToBeVisual: true,
});
test.after(() => dom.window.close());

for (const key of [
  'window', 'document', 'navigator', 'Node', 'Element', 'HTMLElement',
  'HTMLInputElement', 'HTMLButtonElement', 'Event', 'CustomEvent',
  'KeyboardEvent', 'MouseEvent', 'getComputedStyle', 'localStorage',
  'requestAnimationFrame', 'cancelAnimationFrame',
] as const) {
  Object.defineProperty(globalThis, key, {
    value: (dom.window as unknown as Record<string, unknown>)[key],
    configurable: true,
    writable: true,
  });
}
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function setupDom() {
  dom.window.localStorage.clear();
  return {
    dom,
    cleanup() {
      dom.window.localStorage.clear();
    },
  };
}

async function loadBundledModule<T = Record<string, any>>(
  entryPoint: string,
  mocks: Record<string, string> = {},
): Promise<T> {
  const allMocks: Record<string, string> = {
    uiLanguage: `
      export const useLocaleText = () => (_zh, en) => en;
      export const useAppLocale = () => 'en-US';
    `,
    'lucide-react': LUCIDE_EXPORTS,
    ...mocks,
  };

  const result = await build({
    entryPoints: [path.resolve(repoRoot, entryPoint)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    external: ['react', 'react/*', 'react-dom', 'react-dom/*'],
    define: { 'import.meta.url': JSON.stringify(import.meta.url) },
    loader: { '.css': 'empty' },
    write: false,
    logLevel: 'silent',
    plugins: [{
      name: 'phase3-test-mocks',
      setup(builder) {
        builder.onResolve({ filter: /^pdfjs-dist(\/.*)?$/ }, (args) => ({
          path: args.path,
          namespace: 'pdfjs-stub',
        }));
        builder.onResolve({ filter: /.*/ }, (args) => {
          if (!args.importer) return undefined;
          const normalized = args.path.replace(/\\/g, '/');
          const base = normalized.replace(/\.(?:tsx?|jsx?)$/, '').split('/').at(-1) ?? normalized;
          if (allMocks[args.path]) return { path: args.path, namespace: 'virtual' };
          if (allMocks[normalized]) return { path: normalized, namespace: 'virtual' };
          if (allMocks[base]) return { path: base, namespace: 'virtual' };
          return undefined;
        });
        builder.onLoad({ filter: /.*/, namespace: 'virtual' }, (args) => ({
          contents: allMocks[args.path],
          loader: 'js',
        }));
        builder.onLoad({ filter: /.*/, namespace: 'pdfjs-stub' }, (args) => {
          if (args.path.includes('?url')) {
            return { contents: 'export default "";', loader: 'js' };
          }
          return {
            contents: `
              export const GlobalWorkerOptions = {};
              export function getDocument() { throw new Error('unexpected getDocument'); }
            `,
            loader: 'js',
          };
        });
      },
    }],
  });

  const mod = { exports: {} as T };
  new Function('require', 'module', 'exports', result.outputFiles[0].text)(require, mod, mod.exports);
  return mod.exports;
}

async function mountComponent(dom: JSDOM, Component: any, props: Record<string, unknown>) {
  const container = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(container);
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
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

// ============================================================================
// 1. D-P1-6 & D-P2-2: Batch translated-language single reload & incremental catalog refresh
// ============================================================================

test('D-P1-6 & D-P2-2: batch translated-language triggers ONE incremental reload (not N) and category move avoids duplicate listLibraryCategories', async (t) => {
  const env = setupDom();
  t.after(() => env.cleanup());

  let batchUpdateCalls = 0;
  let translatedLangCalls = 0;
  let deleteBatchCalls = 0;
  const updatedPapers = [makePaper('p1'), makePaper('p2'), makePaper('p3'), makePaper('p4'), makePaper('p5')];
  (globalThis as Record<string, unknown>).__pqPhase3BatchLib = {
    updateTranslatedPdfLanguages: async () => {
      translatedLangCalls += 1;
      return { changedCount: updatedPapers.length, papers: updatedPapers };
    },
    batchUpdateLibraryPapers: async () => {
      batchUpdateCalls += 1;
      return { updated: updatedPapers.length, papers: updatedPapers };
    },
    batchDeleteLibraryPapers: async () => {
      deleteBatchCalls += 1;
      return { deleted: 2, fileFailures: [], ragFailures: [] };
    },
  };
  t.after(() => {
    delete (globalThis as Record<string, unknown>).__pqPhase3BatchLib;
  });

  const { useBatchOperations } = await loadBundledModule(
    'src/features/literature/hooks/useBatchOperations.ts',
    {
      library: `
        export const batchDeleteLibraryPapers = (...args) => globalThis.__pqPhase3BatchLib.batchDeleteLibraryPapers(...args);
        export const batchUpdateLibraryPapers = (...args) => globalThis.__pqPhase3BatchLib.batchUpdateLibraryPapers(...args);
        export const deleteLibraryPaper = async () => {};
        export const reorderLibraryPapers = async () => {};
        export const setLibraryRagMembership = async (ids) => ({ papers: ids.map((id) => ({ id })), failures: [] });
        export const updateTranslatedPdfLanguages = (...args) => globalThis.__pqPhase3BatchLib.updateTranslatedPdfLanguages(...args);
      `,
    },
  );

  let refreshAllCalls = 0;
  let incrementalRefreshCalls = 0;
  let reloadAfterPaperUpdateCalls = 0;
  const namingSyncCalls: Array<{ ids: string[]; kind: string }> = [];
  let latestOps: any = null;

  function Harness() {
    latestOps = useBatchOperations({
      catalog: {
        flatCategories: [{ id: 'cat-1', name: 'Rotor', isSystem: false }],
        papers: updatedPapers,
        setPapers: () => {},
        paperSort: { sortBy: 'manual', sortDirection: 'asc' },
        refreshAll: async () => { refreshAllCalls += 1; },
        refreshCurrentPageAndCategories: async () => { incrementalRefreshCalls += 1; },
        refreshPapers: async () => [],
        reloadAfterPaperUpdate: async () => { reloadAfterPaperUpdateCalls += 1; },
        showDemoLockedMessage: () => {},
      },
      demoMode: false,
      l: (_zh: string, en: string) => en,
      setStatusMessage: () => {},
      setError: () => {},
      setBatchWorking: () => {},
      setDialogBusy: () => {},
      setPaperSaving: () => {},
      setConfirmDialog: () => {},
      setPaperContextMenu: () => {},
      paperSelectionRef: { current: { ids: updatedPapers.map((p) => p.id) } },
      resolveSelectedPapers: async () => updatedPapers,
      clearMultiSelection: () => {},
      onPdfNamingSync: (ids: string[], kind: string) => { namingSyncCalls.push({ ids, kind }); },
    });
    return null;
  }

  const view = await mountComponent(env.dom, Harness, {});
  t.after(() => view.unmount());

  // 1) Batch translated-language update across 5 papers -> strictly 1 incremental reload, 0 per-paper reload loops, 0 refreshAll!
  await act(async () => {
    await latestOps.handleSaveBatchTranslatedPdfLanguage(
      updatedPapers.map((paper) => ({
        paperId: paper.id,
        attachmentId: `att-${paper.id}`,
        language: 'zh-CN',
        expectedUpdatedAt: paper.updatedAt,
      })),
    );
  });
  assert.equal(translatedLangCalls, 1);
  assert.equal(incrementalRefreshCalls, 1, 'batch translated-language must trigger ONE refresh instead of N');
  assert.equal(reloadAfterPaperUpdateCalls, 0, 'must not call per-paper reloadAfterPaperUpdate in a loop');
  assert.equal(refreshAllCalls, 0, 'routine translated-language update must use incremental refresh, not refreshAll');
  assert.equal(namingSyncCalls.length, 1);
  assert.deepEqual(namingSyncCalls[0].ids, ['p1', 'p2', 'p3', 'p4', 'p5']);

  // 2) Batch category move uses ONE incremental refresh (and source has no duplicate listLibraryCategories call).
  await act(async () => {
    await latestOps.handleBatchMoveToCategory('cat-1');
  });
  assert.equal(batchUpdateCalls, 1);
  assert.equal(incrementalRefreshCalls, 2);
  assert.equal(refreshAllCalls, 0);

  // 3) Deletion flow MUST still run full refreshAll for deletion reconciliation & history pruning.
  await act(async () => {
    await latestOps.deletePapersAfterConfirm(['p1', 'p2'], false);
  });
  assert.equal(deleteBatchCalls, 1);
  assert.equal(refreshAllCalls, 1, 'batch deletion must still invoke full refreshAll');

  // 4) Static guard: useBatchOperations no longer imports duplicate listLibraryCategories,
  //    and useLibraryCatalog.reloadAfterPaperUpdate omits stale frontend mineruPaperIds.
  const batchSource = readFileSync(path.join(repoRoot, 'src/features/literature/hooks/useBatchOperations.ts'), 'utf8');
  assert.equal(batchSource.includes('listLibraryCategories'), false);
  const catalogSource = readFileSync(path.join(repoRoot, 'src/features/literature/hooks/useLibraryCatalog.ts'), 'utf8');
  const reloadStart = catalogSource.indexOf('const reloadAfterPaperUpdate');
  const reloadSlice = catalogSource.slice(reloadStart, reloadStart + 600);
  assert.equal(reloadSlice.includes('mineruPaperIds'), false, 'reloadAfterPaperUpdate must omit stale frontend mineruPaperIds');
  assert.equal(catalogSource.includes('const refreshCurrentPageAndCategories = useCallback'), true);
});

// ============================================================================
// 2. T3: PdfQualityPanel 3-worker concurrent pool ordering + checkpoint resume
// ============================================================================

test('T3: PdfQualityPanel runs 3 concurrent workers, preserves original-index order, and resumes cleanly from completedPaperIds checkpoint', async (t) => {
  const env = setupDom();
  t.after(() => env.cleanup());

  const { PdfQualityPanel, PDF_QUALITY_BATCH_CONCURRENCY } = await loadBundledModule(
    'src/features/literature/components/PdfQualityPanel.tsx',
    {
      AttachmentPreview: 'export default () => null;',
    },
  );
  assert.equal(PDF_QUALITY_BATCH_CONCURRENCY, 3);

  const papers = ['p1', 'p2', 'p3', 'p4', 'p5'].map((id, idx) =>
    makePaper(id, { title: `Study ${idx + 1}`, doi: null, updatedAt: 42 }),
  );
  let activeInFlight = 0;
  let peakInFlight = 0;
  const inspectedIds: string[] = [];
  const resolvers = new Map<string, () => void>();
  let autoResolve = false;

  Object.assign(env.dom.window, {
    paperquay: {
      async invoke(command: string, args: { request?: Record<string, unknown>; paperId?: string }) {
        if (command === 'library_get_paper') {
          return papers.find((p) => p.id === args.paperId) ?? papers[0];
        }
        if (command === 'library_inspect_pdf_identity') {
          const id = (args.request?.paperIds as string[])[0];
          inspectedIds.push(id);
          activeInFlight += 1;
          peakInFlight = Math.max(peakInFlight, activeInFlight);
          if (!autoResolve) {
            await new Promise<void>((resolve) => { resolvers.set(id, resolve); });
          }
          activeInFlight -= 1;
          return {
            items: [{
              paperId: id,
              attachmentId: null,
              fileName: `${id}.pdf`,
              contentHash: 'a'.repeat(64),
              pageCount: 10,
              title: null,
              doi: null,
              reason: null,
              status: 'consistent',
              evidence: [],
            }],
          };
        }
        throw new Error(`Unexpected command: ${command}`);
      },
    },
  });

  const view = await mountComponent(env.dom, PdfQualityPanel, { paper: papers[0], bulkPapers: papers });
  t.after(() => view.unmount());

  const button = (text: string) =>
    Array.from(env.dom.window.document.querySelectorAll('button') as NodeListOf<HTMLButtonElement>)
      .find((el) => el.textContent?.includes(text));
  const waitFor = async (predicate: () => boolean) => {
    for (let i = 0; !predicate() && i < 100; i += 1) {
      await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
    }
    assert.ok(predicate(), env.dom.window.document.body.textContent ?? '');
  };

  await act(async () => { button('Select all')!.click(); });
  await act(async () => { button('Check selected')!.click(); });

  // Bounded 3-worker concurrency: exactly 3 items in flight (p1, p2, p3), p4 & p5 queued.
  await waitFor(() => resolvers.size === 3);
  assert.equal(peakInFlight, 3, 'pool must run 3 workers concurrently');
  assert.deepEqual([...resolvers.keys()], ['p1', 'p2', 'p3']);

  // Pause before releasing so workers do NOT claim p4/p5 after finishing p1/p2/p3.
  await act(async () => { button('Pause')!.click(); });

  // Resolve OUT OF ORDER: p3 first, then p1, then p2.
  await act(async () => { resolvers.get('p3')!(); resolvers.delete('p3'); });
  await waitFor(() => (env.dom.window.document.body.textContent ?? '').includes('1 / 5'));
  await act(async () => { resolvers.get('p1')!(); resolvers.delete('p1'); });
  await waitFor(() => (env.dom.window.document.body.textContent ?? '').includes('2 / 5'));
  await act(async () => { resolvers.get('p2')!(); resolvers.delete('p2'); });
  await waitFor(() => (env.dom.window.document.body.textContent ?? '').includes('3 / 5'));

  // Displayed articles MUST follow deterministic original-index order (Study 1, Study 2, Study 3).
  const displayedHeaders = Array.from(view.container.querySelectorAll('article > p:first-child') as NodeListOf<HTMLElement>)
    .map((el) => el.textContent?.trim() ?? '');
  assert.deepEqual(displayedHeaders, [
    'Study 1 · p1.pdf',
    'Study 2 · p2.pdf',
    'Study 3 · p3.pdf',
  ]);

  // Verify checkpoint persisted completedPaperIds cleanly.
  const storageKey = Object.keys(env.dom.window.localStorage).find((k) => k.startsWith('paperquay-pdf-quality-bulk-'))!;
  assert.ok(storageKey);
  const checkpointPayload = JSON.parse(env.dom.window.localStorage.getItem(storageKey)!);
  assert.deepEqual(checkpointPayload.plan.completedPaperIds, ['p1', 'p2', 'p3']);

  // Remount and resume: must inspect ONLY p4 & p5 (never re-check p1/p2/p3 and never skip p4/p5).
  await view.unmount();
  autoResolve = true;
  const resumedView = await mountComponent(env.dom, PdfQualityPanel, { paper: papers[0], bulkPapers: papers });
  t.after(() => resumedView.unmount());

  await act(async () => { button('Resume saved task')!.click(); });
  await waitFor(() => (env.dom.window.document.body.textContent ?? '').includes('5 / 5'));

  assert.deepEqual(inspectedIds, ['p1', 'p2', 'p3', 'p4', 'p5'], 'resume must check only uncompleted papers');
  assert.equal(env.dom.window.localStorage.getItem(storageKey), null, 'checkpoint clears after all papers complete');
  const finalHeaders = Array.from(resumedView.container.querySelectorAll('article > p:first-child') as NodeListOf<HTMLElement>)
    .map((el) => el.textContent?.trim() ?? '');
  assert.equal(finalHeaders.length, 5);
  assert.ok(finalHeaders[0].startsWith('Study 1'));
  assert.ok(finalHeaders[3].startsWith('Study 4'));
  assert.ok(finalHeaders[4].startsWith('Study 5'));
});

test('P1-05: PdfQualityPanel crosses 500->501+ boundary with out-of-order concurrent completion, persists every save(), and resumes without re-scanning 501+ papers (501 / 1000 / 5000)', async (t) => {
  const env = setupDom();
  t.after(() => env.cleanup());

  const {
    openCheckpoint,
    applyOutcomeSummaryUpdate,
    createEmptyOutcomeSummary,
  } = await import('../src/features/literature/components/PdfQualityCheckpoint.ts');

  // Part A: Live PdfQualityPanel crossing 498 -> 503 (past 500/501 boundary) with out-of-order 3-worker completion + reload resume.
  const { PdfQualityPanel } = await loadBundledModule(
    'src/features/literature/components/PdfQualityPanel.tsx',
    {
      AttachmentPreview: 'export default () => null;',
    },
  );

  const totalPapers = 506;
  const preCompletedCount = 498;
  const papers = Array.from({ length: totalPapers }, (_, idx) =>
    makePaper(`lg-${String(idx + 1).padStart(4, '0')}`, {
      title: `Large Study ${idx + 1}`,
      doi: null,
      updatedAt: 88,
      primaryAttachmentId: null,
      sourceRevision: 1,
    }),
  );
  const paperMap = new Map(papers.map((p) => [p.id, p]));

  const seedCompleted = papers.slice(0, preCompletedCount).map((p) => ({
    paperId: p.id,
    status: 'consistent' as const,
    reason: null,
    pageCount: 10,
  }));
  const seedOutcomes: Record<string, { paperId: string; status: 'success'; code: string; updatedAt: number }> = {};
  for (let i = 0; i < preCompletedCount; i += 1) {
    seedOutcomes[papers[i].id] = {
      paperId: papers[i].id,
      status: 'success',
      code: 'consistent',
      updatedAt: 1000 + i,
    };
  }
  const seedCp = openCheckpoint(papers[0].id, 'bulk');
  assert.equal(seedCp.save({
    kind: 'inspection',
    deep: false,
    papers: papers.map(({ id, updatedAt, primaryAttachmentId, sourceRevision }) => ({
      id, updatedAt, primaryAttachmentId, sourceRevision,
    })),
    completed: seedCompleted,
    completedPaperIds: papers.slice(0, preCompletedCount).map((p) => p.id),
    outcomes: seedOutcomes,
    outcomeSummary: { success: preCompletedCount, conflict: 0, skipped: 0, failed: 0, total: preCompletedCount },
  }), true);

  const inspectedIds: string[] = [];
  const resolvers = new Map<string, () => void>();
  let holdWorkers = true;
  Object.assign(env.dom.window, {
    paperquay: {
      async invoke(command: string, args: { request?: Record<string, unknown>; paperId?: string }) {
        if (command === 'library_get_paper') {
          return paperMap.get(String(args.paperId ?? '')) ?? papers[0];
        }
        if (command === 'library_inspect_pdf_identity') {
          const id = (args.request?.paperIds as string[])[0];
          inspectedIds.push(id);
          if (holdWorkers) {
            await new Promise<void>((resolve) => { resolvers.set(id, resolve); });
          }
          const num = Number(id.replace('lg-', ''));
          const status = num === 501 ? 'mismatch' : num === 502 ? 'insufficient' : 'consistent';
          return {
            items: [{
              paperId: id,
              attachmentId: null,
              fileName: `${id}.pdf`,
              contentHash: 'e'.repeat(64),
              pageCount: 10,
              title: null,
              doi: null,
              reason: status === 'insufficient' ? 'no-text' : null,
              status,
              evidence: [],
            }],
          };
        }
        throw new Error(`Unexpected command: ${command}`);
      },
    },
  });

  const button = (text: string) =>
    Array.from(env.dom.window.document.querySelectorAll('button') as NodeListOf<HTMLButtonElement>)
      .find((el) => el.textContent?.includes(text));
  const waitFor = async (predicate: () => boolean) => {
    for (let i = 0; !predicate() && i < 120; i += 1) {
      await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
    }
    assert.ok(predicate(), env.dom.window.document.body.textContent ?? '');
  };

  const view = await mountComponent(env.dom, PdfQualityPanel, { paper: papers[0], bulkPapers: papers });
  t.after(() => view.unmount());
  assert.match(env.dom.window.document.body.textContent ?? '', /498 \/ 506/);

  await act(async () => { button('Resume saved task')!.click(); });
  // Wave 1: lg-0499, lg-0500, lg-0501 in flight -> resolve OUT OF ORDER: 501 first, then 499, then 500!
  await waitFor(() => resolvers.size === 3);
  assert.deepEqual([...resolvers.keys()], ['lg-0499', 'lg-0500', 'lg-0501']);

  await act(async () => { resolvers.get('lg-0501')!(); resolvers.delete('lg-0501'); });
  await waitFor(() => (env.dom.window.document.body.textContent ?? '').includes('499 / 506'));
  await act(async () => { resolvers.get('lg-0499')!(); resolvers.delete('lg-0499'); });
  await waitFor(() => (env.dom.window.document.body.textContent ?? '').includes('500 / 506'));
  // Pause before finishing lg-0500, lg-0502, lg-0503 so exactly 503 complete!
  await waitFor(() => resolvers.has('lg-0500') && resolvers.has('lg-0502') && resolvers.has('lg-0503'));
  await act(async () => { button('Pause')!.click(); });

  // Resolve 503 -> 500 -> 502 out of order, crossing 500 -> 501 -> 502 -> 503!
  await act(async () => { resolvers.get('lg-0503')!(); resolvers.delete('lg-0503'); });
  await waitFor(() => (env.dom.window.document.body.textContent ?? '').includes('501 / 506'));
  assert.doesNotMatch(env.dom.window.document.body.textContent ?? '', /Could not save progress/);
  await act(async () => { resolvers.get('lg-0500')!(); resolvers.delete('lg-0500'); });
  await waitFor(() => (env.dom.window.document.body.textContent ?? '').includes('502 / 506'));
  await act(async () => { resolvers.get('lg-0502')!(); resolvers.delete('lg-0502'); });
  await waitFor(() => (env.dom.window.document.body.textContent ?? '').includes('503 / 506'));
  assert.doesNotMatch(env.dom.window.document.body.textContent ?? '', /Could not save progress/);

  const storageKey = 'paperquay-pdf-quality-bulk-v1:library';
  const savedAfter503 = JSON.parse(env.dom.window.localStorage.getItem(storageKey)!);
  assert.equal(savedAfter503.version, 1);
  assert.equal(savedAfter503.plan.completedPaperIds.length, 503);
  assert.equal(Object.keys(savedAfter503.plan.outcomes).length, 500);
  assert.deepEqual(savedAfter503.plan.outcomeSummary, {
    success: 501,
    conflict: 1,
    skipped: 0,
    failed: 1,
    total: 503,
  });

  // Unmount, remount, and resume: banner shows 503 / 506 and ONLY lg-0504, lg-0505, lg-0506 are inspected!
  await view.unmount();
  holdWorkers = false;
  const resumedView = await mountComponent(env.dom, PdfQualityPanel, { paper: papers[0], bulkPapers: papers });
  t.after(() => resumedView.unmount());
  assert.match(env.dom.window.document.body.textContent ?? '', /503 \/ 506/);

  await act(async () => { button('Resume saved task')!.click(); });
  await waitFor(() => (env.dom.window.document.body.textContent ?? '').includes('506 / 506'));
  assert.doesNotMatch(env.dom.window.document.body.textContent ?? '', /Could not save progress/);
  assert.equal(env.dom.window.localStorage.getItem(storageKey), null);

  // Verify none of the first 503 papers were ever re-scanned!
  const uniqueInspected = new Set(inspectedIds);
  assert.equal(uniqueInspected.size, inspectedIds.length, 'no paper may be scanned twice across pause/reload/resume');
  assert.deepEqual(
    [...uniqueInspected].sort(),
    ['lg-0499', 'lg-0500', 'lg-0501', 'lg-0502', 'lg-0503', 'lg-0504', 'lg-0505', 'lg-0506'],
  );

  // Part B: Stress checkpoint save() + out-of-order concurrent resume across 501, 1,000, and 5,000 papers.
  for (const scale of [501, 1000, 5000]) {
    env.dom.window.localStorage.clear();
    const total = scale + 3;
    const versions = Array.from({ length: total }, (_, idx) => ({
      id: `s${scale}-${String(idx + 1).padStart(4, '0')}`,
      updatedAt: 100,
      primaryAttachmentId: `att-${idx + 1}`,
      sourceRevision: 1,
    }));
    const cp = openCheckpoint(versions[0].id, 'bulk');
    const completedIds: string[] = [];
    const completedSummaries: Array<{ paperId: string; status: 'consistent' | 'mismatch'; reason: null; pageCount: number }> = [];
    const outcomes: Record<string, { paperId: string; status: 'success' | 'conflict'; code: string; updatedAt: number }> = {};
    let outcomeSummary = createEmptyOutcomeSummary();

    // Complete items in out-of-order triplets (2, 0, 1) and verify save() === true around critical thresholds.
    for (let base = 0; base < scale; base += 3) {
      const order = [base + 2, base, base + 1].filter((idx) => idx < scale);
      for (const idx of order) {
        const id = versions[idx].id;
        const isConflict = idx % 7 === 0;
        const idStatus = isConflict ? 'mismatch' : 'consistent';
        const outcomeStatus = isConflict ? 'conflict' : 'success';
        completedIds.push(id);
        completedSummaries.push({ paperId: id, status: idStatus, reason: null, pageCount: 8 });
        outcomes[id] = { paperId: id, status: outcomeStatus, code: idStatus, updatedAt: 5000 + completedIds.length };
        outcomeSummary = applyOutcomeSummaryUpdate(outcomeSummary, undefined, outcomeStatus);

        const shouldSave = completedIds.length <= 5
          || (completedIds.length >= 499 && completedIds.length <= 503)
          || completedIds.length === scale;
        if (shouldSave) {
          assert.equal(cp.save({
            kind: 'inspection',
            deep: false,
            papers: versions,
            completed: completedSummaries,
            completedPaperIds: completedIds,
            outcomes,
            outcomeSummary,
          }), true, `checkpoint.save() must succeed at ${completedIds.length}/${total}`);
        }
      }
    }

    const reloaded = openCheckpoint(versions[0].id, 'bulk').initial;
    assert.ok(reloaded && reloaded.kind === 'inspection');
    assert.equal(reloaded.completedPaperIds?.length, scale);
    assert.equal(Object.keys(reloaded.outcomes ?? {}).length, 500);
    assert.deepEqual(reloaded.outcomeSummary, outcomeSummary);
    const doneSet = new Set(reloaded.completedPaperIds);
    const remaining = versions.filter((v) => !doneSet.has(v.id)).map((v) => v.id);
    assert.deepEqual(remaining, versions.slice(scale).map((v) => v.id));
  }
});

// ============================================================================
// 3. C-P2-4: readerResourceBudget continue over oversized tab + pdf-compare doubling
// ============================================================================

test('C-P2-4: chooseMountedReaderTabIds skips oversized tab via continue and estimatePdfDocumentBytes doubles for pdf-compare', () => {
  const mounted = chooseMountedReaderTabIds({
    readerTabIds: ['active-tab', 'huge-tab', 'small-tab'],
    activeTabId: 'active-tab',
    recentTabIds: ['huge-tab', 'small-tab'],
    tabByteEstimates: {
      'active-tab': 80 * 1024 * 1024,
      'huge-tab': 90 * 1024 * 1024,
      'small-tab': 20 * 1024 * 1024,
    },
    maxTotalBytes: 120 * 1024 * 1024,
  });
  assert.deepEqual(mounted, ['active-tab', 'small-tab']);

  const singleEstimate = estimatePdfDocumentBytes({ numPages: 50 });
  const compareViaOption = estimatePdfDocumentBytes({ numPages: 50 }, { readingViewMode: 'pdf-compare' });
  const compareViaDoc = estimatePdfDocumentBytes({ numPages: 50, readingViewMode: 'pdf-compare' });
  const dualPaneEstimate = estimatePdfDocumentBytes({ numPages: 50 }, { readingViewMode: 'dual-pane' });

  assert.equal(compareViaOption, singleEstimate * 2);
  assert.equal(compareViaDoc, singleEstimate * 2);
  assert.equal(dualPaneEstimate, singleEstimate);
});

// ============================================================================
// 4. D-P2-3: LiteratureFilterPopover ignores internal scroll events
// ============================================================================

test('D-P2-3: LiteratureFilterPopover ignores internal scroll events and repositions only on external scroll', async (t) => {
  const env = setupDom();
  t.after(() => env.cleanup());

  const { default: LiteratureFilterPopover } = await loadBundledModule(
    'src/features/literature/components/LiteratureFilterPopover.tsx',
  );

  let rectReads = 0;
  const anchor = env.dom.window.document.createElement('button');
  anchor.getBoundingClientRect = () => {
    rectReads += 1;
    return { left: 100, right: 180, top: 80, bottom: 112, width: 80, height: 32, x: 100, y: 80, toJSON() {} };
  };
  env.dom.window.document.body.appendChild(anchor);
  t.after(() => anchor.remove());

  const view = await mountComponent(env.dom, LiteratureFilterPopover, {
    id: 'phase3-filter-popover',
    anchor,
    filters: DEFAULT_LIBRARY_FILTERS,
    tags: [{ id: 't1', name: 'aero', color: null, count: 3 }],
    onChange: () => {},
    onClose: () => {},
  });
  t.after(() => view.unmount());

  const dialog = env.dom.window.document.getElementById('phase3-filter-popover') as HTMLElement;
  const popoverBody = dialog.querySelector('[data-filter-popover-body]') as HTMLElement;
  assert.ok(popoverBody);

  const baselineReads = rectReads;

  // Dispatch capture-phase scroll inside the popover body -> must NOT trigger reposition re-render!
  await act(async () => {
    popoverBody.dispatchEvent(new env.dom.window.Event('scroll', { bubbles: false }));
  });
  assert.equal(rectReads, baselineReads, 'scrolling inside popover must not trigger reposition re-render');

  // Dispatch scroll on an external element outside the popover -> MUST trigger reposition!
  const externalScroller = env.dom.window.document.createElement('div');
  env.dom.window.document.body.appendChild(externalScroller);
  t.after(() => externalScroller.remove());
  await act(async () => {
    externalScroller.dispatchEvent(new env.dom.window.Event('scroll', { bubbles: false }));
  });
  assert.ok(rectReads > baselineReads, 'scrolling outside popover should still trigger reposition');
});

// ============================================================================
// 5. D-P1-7: LiteraturePaperDetails direct conflict reload fallback & dirty state callback
// ============================================================================

test('D-P1-7: LiteraturePaperDetails falls back to direct getLibraryPaper on PAPER_CONFLICT and emits onDirtyStateChange', async (t) => {
  const env = setupDom();
  t.after(() => env.cleanup());

  let getPaperCalls = 0;
  let shouldFailInitialFetch = true;
  const stalePaper = makePaper('p-conflict', { title: 'Original Title', updatedAt: 100 });
  const freshPaper = makePaper('p-conflict', { title: 'Externally Updated Title', updatedAt: 250 });

  (globalThis as Record<string, unknown>).__pqPhase3DetailsGetPaper = async (paperId: string) => {
    getPaperCalls += 1;
    assert.equal(paperId, 'p-conflict');
    if (shouldFailInitialFetch) {
      shouldFailInitialFetch = false;
      throw new Error('transient refresh failure');
    }
    return freshPaper;
  };
  t.after(() => {
    delete (globalThis as Record<string, unknown>).__pqPhase3DetailsGetPaper;
  });

  const { default: LiteraturePaperDetails } = await loadBundledModule(
    'src/features/literature/components/LiteraturePaperDetails.tsx',
    {
      library: `
        export const getLibraryPaper = (id) => globalThis.__pqPhase3DetailsGetPaper(id);
      `,
      useWheelScrollDelegate: 'export const useWheelScrollDelegate = () => () => {};',
      paperHistory: 'export const loadPaperHistory = () => null; export const PAPER_READING_HEATMAP_UPDATED_EVENT = "pq-test:hm";',
      clipboard: 'export const copyTextToClipboard = async () => true;',
      bibtex: 'export const paperToBibtexEntry = () => "";',
      literatureUi: 'export const paperPdfPath = () => "/tmp/p.pdf"; export const paperTranslatedPdfAttachment = () => null;',
      titleDisplay: 'export const resolvePaperTitleDisplay = (p) => ({ primary: p.title, secondary: null });',
      paperDetailsSections: 'export const loadPaperDetailsSections = () => ({ information: false, abstract: false, overview: false, keywords: false, notes: false, readingTime: true }); export const persistPaperDetailsSections = () => {};',
      paperOverviewPresentation: 'export const parsePaperOverviewForDisplay = () => [];',
      PaperEditForm: `
        import React from 'react';
        export default function PaperEditForm({ paper, draft, onDraftChange, onSave }) {
          return React.createElement('div', { 'data-mock-edit': '1' },
            React.createElement('button', {
              type: 'button',
              'data-make-dirty': '1',
              onClick: () => onDraftChange({ ...draft, title: 'Edited Title' }),
            }, 'Modify'),
            React.createElement('button', {
              type: 'button',
              'data-trigger-save': '1',
              onClick: () => void onSave({ paperId: paper.id, expectedUpdatedAt: paper.updatedAt, title: draft.title }).catch(() => {}),
            }, 'Save'),
          );
        }
      `,
      PaperAttachments: 'export default () => null;',
      PaperDetailsStatusBar: 'export default () => null;',
      PaperRagPanel: 'export default () => null;',
      MetadataRecognitionDialog: 'export default () => null;',
      usePaperFileLocationMenu: 'export const usePaperFileLocationMenu = () => [];',
      LiteratureReadingTimeChart: 'export default () => null;',
      RetainPdfTranslationPanel: 'export default () => null;',
      dialog: 'export const Dialog = ({ open, children }) => (open ? children : null);',
      menu: 'export const Menu = () => null;',
      toast: 'export const toast = () => {};',
    },
  );

  const dirtyEvents: boolean[] = [];
  const savedRequests: Array<Record<string, unknown>> = [];
  const view = await mountComponent(env.dom, LiteraturePaperDetails, {
    selectedPaper: stalePaper,
    titleDisplayMode: 'original',
    saving: false,
    categories: [],
    libraryTags: [],
    citationKeys: [],
    onOpenPaper: () => {},
    onSavePaper: async (request: Record<string, unknown>) => {
      savedRequests.push(request);
      throw new Error('PAPER_CONFLICT: modified externally');
    },
    onRestorePaperSelection: () => {},
    onDirtyStateChange: (dirty: boolean) => { dirtyEvents.push(dirty); },
  });
  t.after(() => view.unmount());

  assert.equal(dirtyEvents.at(-1), false);

  // Open Edit and modify title -> onDirtyStateChange reports true.
  const editBtn = Array.from(view.container.querySelectorAll('button') as NodeListOf<HTMLButtonElement>)
    .find((b) => b.textContent?.trim() === 'Edit')!;
  await act(async () => { editBtn.click(); });
  await act(async () => {
    (view.container.querySelector('[data-make-dirty]') as HTMLButtonElement).click();
  });
  assert.equal(dirtyEvents.at(-1), true, 'dirty edit form must notify parent via onDirtyStateChange(true)');

  // Trigger save -> rejects with PAPER_CONFLICT; initial background getLibraryPaper fails transiently AND selectedPaper stays stale!
  await act(async () => {
    (view.container.querySelector('[data-trigger-save]') as HTMLButtonElement).click();
  });
  assert.equal(savedRequests.length, 1);

  const reloadBtn = Array.from(view.container.querySelectorAll('button') as NodeListOf<HTMLButtonElement>)
    .find((b) => b.textContent?.trim() === 'Reload')!;
  const overwriteBtn = Array.from(view.container.querySelectorAll('button') as NodeListOf<HTMLButtonElement>)
    .find((b) => b.textContent?.trim() === 'Overwrite')!;
  assert.ok(reloadBtn && overwriteBtn);
  // Reload MUST stay enabled even when selectedPaper is stale and initial refresh failed!
  assert.equal(reloadBtn.disabled, false, 'Reload button must remain clickable for direct single-paper fallback');
  // Overwrite MUST stay disabled without a fresh snapshot (preserves optimistic concurrency lock!).
  assert.equal(overwriteBtn.disabled, true, 'Overwrite must stay disabled until a fresh snapshot is fetched');

  // Click Reload -> directly calls getLibraryPaper('p-conflict'), applies latest snapshot, exits edit, clears dirty!
  await act(async () => { reloadBtn.click(); });
  assert.ok(getPaperCalls >= 2);
  assert.match(view.container.textContent ?? '', /Externally Updated Title/);
  assert.equal(dirtyEvents.at(-1), false, 'reloading latest snapshot clears dirty state');
});

// ============================================================================
// 6. C-P2-4: usePdfThumbnails visible guard & pdfBlockCrop distant borrowed page cleanup
// ============================================================================

test('C-P2-4: usePdfThumbnails pauses rendering when visible=false or sidebarTab=outline, and pdfBlockCrop cleans up distant borrowed pages', async (t) => {
  const env = setupDom();
  t.after(() => env.cleanup());

  // Part A: usePdfThumbnails skips getPage when visible=false (e.g. bookmarks open) or sidebarTab='outline'.
  env.dom.window.localStorage.setItem('paperquay-pdf-thumbnails-collapsed-v2', 'false');
  env.dom.window.localStorage.setItem('paperquay-pdf-sidebar-tab-v1', 'thumbnails');

  const { usePdfThumbnails } = await loadBundledModule(
    'src/features/pdf/hooks/usePdfThumbnails.ts',
    {
      useWheelScrollDelegate: 'export const useWheelScrollDelegate = () => () => {};',
    },
  );

  let thumbnailGetPageCalls = 0;
  const fakeDoc = {
    numPages: 10,
    async getPage() {
      thumbnailGetPageCalls += 1;
      return {
        getViewport: ({ scale }: { scale: number }) => ({ width: 200 * scale, height: 300 * scale }),
        render: () => ({ promise: Promise.resolve() }),
        cleanup() {},
      };
    },
  };

  let hookApi: any = null;
  function ThumbnailHarness({ visible }: { visible?: boolean }) {
    const docRef = React.useRef(fakeDoc);
    const sidebarRef = React.useRef(null);
    hookApi = usePdfThumbnails({
      active: true,
      currentPage: 1,
      documentInit: { url: 'test.pdf' },
      pageCount: 10,
      pdfDocumentRef: docRef,
      thumbnailSidebarRef: sidebarRef,
      visible,
    });
    return null;
  }

  const thumbView = await mountComponent(env.dom, ThumbnailHarness, { visible: false });
  t.after(() => thumbView.unmount());
  await act(async () => new Promise((resolve) => setTimeout(resolve, 25)));
  assert.equal(thumbnailGetPageCalls, 0, 'must not render thumbnail canvases while visible=false (bookmarks open)');

  // Switch to outline tab with visible=true -> still must not render thumbnail canvases!
  await act(async () => { hookApi.setSidebarTab('outline'); });
  await thumbView.render({ visible: true });
  await act(async () => new Promise((resolve) => setTimeout(resolve, 25)));
  assert.equal(thumbnailGetPageCalls, 0, 'must not render thumbnail canvases while outline tab is active');

  // Part B: pdfBlockCrop calls cleanup() in finally for distant borrowed pages (|page - activePage| > 5),
  //         and keeps nearby borrowed pages (|page - activePage| <= 5) intact.
  const cropMod = await loadBundledModule<typeof import('../src/features/pdf/pdfBlockCrop.ts')>(
    'src/features/pdf/pdfBlockCrop.ts',
  );
  const cleanedPages: number[] = [];
  const activeDoc = {
    numPages: 200,
    async getPage(pageNumber: number) {
      return {
        getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale }),
        render: () => ({ promise: Promise.resolve() }),
        cleanup() { cleanedPages.push(pageNumber); },
      };
    },
  } as unknown as import('pdfjs-dist').PDFDocumentProxy;

  const origCreateElement = env.dom.window.document.createElement.bind(env.dom.window.document);
  env.dom.window.document.createElement = ((tag: string) => {
    if (tag === 'canvas') {
      return {
        width: 0,
        height: 0,
        getContext: () => ({ fillStyle: '', fillRect() {} }),
        toDataURL: () => 'data:image/png;base64,AAAA',
      } as unknown as HTMLCanvasElement;
    }
    return origCreateElement(tag);
  }) as typeof env.dom.window.document.createElement;
  t.after(() => {
    env.dom.window.document.createElement = origCreateElement;
  });

  const source = { kind: 'local-path' as const, path: 'C:/books/phase3-crop.pdf' };
  const unregister = cropMod.registerActivePdfDocumentProxy(source, activeDoc);
  t.after(() => {
    unregister();
    cropMod.clearPdfBlockCropCache();
  });

  const makeCropBlock = (blockId: string, pageIndex: number): PositionedMineruBlock => ({
    blockId,
    pageIndex,
    blockIndex: 0,
    type: 'paragraph',
    content: { text: 'test' },
    bbox: [50, 50, 450, 200],
    bboxCoordinateSystem: 'normalized-1000',
  });

  // Active page = 10; crop page 15 (|15 - 10| = 5 <= 5) -> NO cleanup.
  await cropMod.getPdfBlockCropDataUrl(source, makeCropBlock('near-p15', 14), {
    format: 'png',
    activePageNumber: 10,
  });
  assert.deepEqual(cleanedPages, [], 'nearby borrowed page within 5 pages of activePageNumber must not be cleaned up');

  // Active page = 10; crop page 16 (|16 - 10| = 6 > 5) -> MUST cleanup in finally!
  await cropMod.getPdfBlockCropDataUrl(source, makeCropBlock('far-p16', 15), {
    format: 'png',
    activePageNumber: 10,
  });
  assert.deepEqual(cleanedPages, [16], 'distant borrowed page (>5 pages away) must call page.cleanup() in finally');
});

// ============================================================================
// 7. D-P1-7: LiteratureLibraryView guards narrow drawer dismissal & multi-select switch when dirty
// ============================================================================

test('D-P1-7: LiteratureLibraryView guards narrow drawer dismissal and multi-select switch with confirmAction when details draft is dirty', async (t) => {
  const env = setupDom();
  t.after(() => env.cleanup());

  let roCallback: ((entries: Array<{ contentRect: { width: number } }>) => void) | null = null;
  const origRO = (globalThis as Record<string, unknown>).ResizeObserver;
  (globalThis as Record<string, unknown>).ResizeObserver = class MockResizeObserver {
    constructor(cb: (entries: Array<{ contentRect: { width: number } }>) => void) { roCallback = cb; }
    observe() {}
    disconnect() {}
  };
  t.after(() => {
    (globalThis as Record<string, unknown>).ResizeObserver = origRO;
  });

  let nextConfirmAnswer = false;
  let confirmCalls = 0;
  let multiSelectCalls = 0;
  let toggleSelectAllCalls = 0;
  (globalThis as Record<string, unknown>).__pqPhase3ViewGuards = {
    confirmAction: async () => {
      confirmCalls += 1;
      return nextConfirmAnswer;
    },
    onMultiSelect: () => { multiSelectCalls += 1; },
    onToggleSelectAll: async () => { toggleSelectAllCalls += 1; },
  };
  t.after(() => {
    delete (globalThis as Record<string, unknown>).__pqPhase3ViewGuards;
  });

  const noop = 'const noop = () => {};';
  const asyncNoop = 'const asyncNoop = async () => {};';
  const { default: LiteratureLibraryView } = await loadBundledModule(
    'src/features/literature/LiteratureLibraryView.tsx',
    {
      confirmHost: 'export const confirmAction = (opts) => globalThis.__pqPhase3ViewGuards.confirmAction(opts);',
      '../../services/library': `
        export const clearLibraryPaperRagIndex = async () => {};
        export const createSavedLibraryView = async () => ({ id: 'v', name: 'v' });
        export const deleteSavedLibraryView = async () => {};
        export const listLibraryCitationKeys = async () => [];
        export const listSavedLibraryViews = async () => [];
        export const updateSavedLibraryView = async () => ({ id: 'v', name: 'v' });
      `,
      ImportConfirmationDialog: 'export default () => null;',
      LibraryConfirmDialog: 'export default () => null;',
      PdfQualityPanel: 'export function PdfBatchQualityDialog() { return null; }',
      LibraryTextInputDialog: 'export default () => null;',
      LiteratureCategorySidebar: 'export default () => null;',
      useAttachmentRebuild: 'export const useAttachmentRebuild = () => ({ states: {} });',
      LiteraturePaperDetails: `
        import React from 'react';
        export default function LiteraturePaperDetails({ onDirtyStateChange }) {
          return React.createElement('div', { 'data-mock-details': '1' },
            React.createElement('button', { type: 'button', 'data-set-dirty': '1', onClick: () => onDirtyStateChange?.(true) }, 'Dirty'),
          );
        }
      `,
      TranslatedPdfLanguageBatchDialog: 'export default () => null;',
      TranslatedPdfLanguageConfirmDialog: 'export default () => null;',
      LiteraturePaperList: `
        import React from 'react';
        export default function LiteraturePaperList({ onSelectPaper, onToggleSelectAll }) {
          return React.createElement('div', null,
            React.createElement('button', { type: 'button', 'data-ctrl-select-p2': '1', onClick: () => onSelectPaper('p2', { ctrlKey: true }) }, 'CtrlSelectP2'),
            React.createElement('button', { type: 'button', 'data-select-all': '1', onClick: () => onToggleSelectAll() }, 'SelectAll'),
          );
        }
      `,
      MetadataParseDialog: 'export default () => null;',
      PdfAssetAuditDialog: 'export default () => null;',
      PdfFilenameNormalizeDialog: `
        export default () => null;
        export function PdfNamingSyncPromptBanner() { return null; }
        export function usePdfNamingSync() { return { prompt: null, dismissPrompt() {}, runSync() {} }; }
      `,
      AuthorAliasWorkbenchModal: `
        export function AuthorAliasWorkbenchModal() { return null; }
        export const OPEN_AUTHOR_ALIAS_WORKBENCH_EVENT = 'paperquay:open-author-alias-workbench';
      `,
      usePaperFileLocationMenu: 'export const usePaperFileLocationMenu = () => [];',
      useLibraryCatalog: `
        ${noop}
        export function useLibraryCatalog() {
          const p1 = { id: 'p1', title: 'Alpha', categoryIds: [], authors: [], tags: [], attachments: [], keywords: [], ragEnabled: true };
          const p2 = { id: 'p2', title: 'Beta', categoryIds: [], authors: [], tags: [], attachments: [], keywords: [], ragEnabled: true };
          return {
            settings: {}, categories: [], flatCategories: [], papers: [p1, p2], papersTotal: 2,
            papersRef: { current: [p1, p2] }, ragStatusAvailable: true, papersLoadingMore: false,
            paperStatuses: {}, loading: false, papersRefreshing: false, statusMessage: '', error: '',
            searchQuery: '', setSearchQuery: noop, selectedPaperId: 'p1', setSelectedPaperId: noop,
            selectedCategoryId: null, selectedPaper: p1, libraryStorageDir: '', mineruPaperIds: [],
            paperSort: { sortBy: 'title', sortDirection: 'asc' }, setPaperSort: noop,
            filters: {}, setFilters: noop, libraryTags: [], refreshAll: async () => {},
            refreshCurrentPageAndCategories: async () => {},
            loadMorePapers: async () => {}, handleSelectCategory: noop, resolveDemoPapers: () => [],
            showDemoLockedMessage: noop, setStatusMessage: noop, setError: noop,
          };
        }
      `,
      usePaperSelection: `
        ${noop}
        export function usePaperSelection() {
          return {
            multiSelectedPaperIds: [], selectedCount: 0, selectAllState: 'none',
            multiSelectedPapers: [], paperSelectionRef: { current: { ids: [] } },
            clearMultiSelection: noop,
            handleSelectPaperWithModifiers: () => globalThis.__pqPhase3ViewGuards.onMultiSelect(),
            resolveSelectedPapers: async () => [],
            handleToggleSelectAll: () => globalThis.__pqPhase3ViewGuards.onToggleSelectAll(),
          };
        }
      `,
      useMetadataJobs: `
        ${noop} ${asyncNoop}
        export function useMetadataJobs() {
          return {
            metadataWorking: false, setMetadataWorking: noop, resolveLlmMetadataFallback: async () => null,
            handleSavePaper: asyncNoop, handleToggleFavorite: asyncNoop, handleSetPaperTier: asyncNoop,
            handleGenerateTranslatedPdf: asyncNoop, handleAttachTranslatedPdf: asyncNoop,
            handleRemoveTranslatedPdf: asyncNoop, handleUpdateTranslatedPdfLanguage: asyncNoop,
            removeTranslatedPdfAfterConfirm: asyncNoop, tagDialogPaper: null, setTagDialogPaper: noop,
            metadataDialog: null, setMetadataDialog: noop, metadataDialogBusy: false,
            handleSubmitMetadataDialog: asyncNoop, handleSubmitPaperTag: asyncNoop,
            translatedPdfAttachDraft: null, setTranslatedPdfAttachDraft: noop,
            handleConfirmTranslatedPdfAttach: asyncNoop,
          };
        }
      `,
      useImportFlow: `${asyncNoop} export function useImportFlow() { return { dropActive: false, importDialogOpen: false, importDrafts: [], localImportMetadataWorking: false, handleImportPdfs: asyncNoop, handleImportDraftChange: () => {}, handleRemoveImportDraft: () => {}, handleAutoFillImportMetadata: asyncNoop, handleCloseImportDialog: () => {}, handleConfirmImportDrafts: asyncNoop }; }`,
      usePdfAssetAudit: `${asyncNoop} export function usePdfAssetAudit() { return { pdfAssetAuditOpen: false, setPdfAssetAuditOpen: () => {}, pdfAssetAuditLoading: false, pdfAssetAuditError: '', pdfAssetInventory: null, pdfAssetNamePlan: null, pdfAssetOperations: [], duplicatePdfAttachmentIds: new Set(), handleInspectPdfAssets: asyncNoop }; }`,
      useBatchOperations: `
        ${noop} ${asyncNoop}
        export function useBatchOperations() {
          return {
            handleBeginBatchTranslatedPdfLanguage: noop, handleOpenBatchPdfNormalizeDialog: noop,
            handleBatchSetTier: asyncNoop, handleBatchMoveToCategory: asyncNoop,
            handleBatchIncludeRag: noop, handleBatchExcludeRag: noop, handleBatchSetFavorite: noop,
            handleBatchDeletePapers: noop, handlePaperReorder: asyncNoop, applyRagMembership: asyncNoop,
            handleDeletePaper: noop, deletePapersAfterConfirm: asyncNoop, deletePaperAfterConfirm: asyncNoop,
            translatedPdfLanguageBatch: null, setTranslatedPdfLanguageBatch: noop, handleSaveBatchTranslatedPdfLanguage: asyncNoop,
          };
        }
      `,
      useCategoryActions: `
        ${noop} ${asyncNoop}
        export function useCategoryActions() {
          return {
            handleCreateCategory: noop, handleRenameCategory: noop, handleDeleteCategory: noop,
            handleToggleCategoryDefaultRag: noop, handleSetCategoryRagMembership: noop, handleMoveCategory: noop,
            handleCategoryDrop: asyncNoop, handlePaperDragStart: noop, handlePaperDropOnCategory: noop,
            paperDragOverCategoryId: null, setPaperDragOverCategoryId: noop, deleteCategoryAfterConfirm: asyncNoop,
            categoryNameDialog: null, setCategoryNameDialog: noop, handleSubmitCategoryName: asyncNoop,
          };
        }
      `,
      useSavedLibraryViews: `
        ${noop} ${asyncNoop}
        export function useSavedLibraryViews() {
          return {
            builtInSmartViews: [], savedViews: [], smartViewCounts: {}, activeSavedViewId: null,
            savedViewDialog: null, setSavedViewDialog: noop, clearActiveSavedView: noop,
            handleSelectSavedView: noop, handleOpenCreateSavedView: noop,
            handleSubmitSavedViewName: asyncNoop, handleUpdateSavedViewRules: asyncNoop,
            handleDeleteSavedView: asyncNoop,
          };
        }
      `,
    },
  );

  const view = await mountComponent(env.dom, LiteratureLibraryView, { onOpenPaper: () => {} });
  t.after(() => view.unmount());

  // 1) Mark details dirty in split mode and try Ctrl+click multi-select + Select All when confirmAction returns false -> blocked!
  await act(async () => {
    (view.container.querySelector('[data-set-dirty]') as HTMLButtonElement).click();
  });
  nextConfirmAnswer = false;
  await act(async () => {
    (view.container.querySelector('[data-ctrl-select-p2]') as HTMLButtonElement).click();
  });
  assert.equal(confirmCalls, 1);
  assert.equal(multiSelectCalls, 0, 'declining discard must block multi-select switch');

  await act(async () => {
    (view.container.querySelector('[data-select-all]') as HTMLButtonElement).click();
  });
  assert.equal(confirmCalls, 2);
  assert.equal(toggleSelectAllCalls, 0, 'declining discard must block select-all switch');

  // 2) Switch to narrow drawer mode (< 1040px) while dirty -> drawer stays open to preserve draft; backdrop/X/Escape blocked when declined!
  await act(async () => {
    roCallback!([{ contentRect: { width: 920 } }]);
  });
  assert.ok(view.container.querySelector('[data-library-details-drawer]'), 'resizing narrow while dirty keeps drawer open');

  await act(async () => {
    (view.container.querySelector('[data-library-details-backdrop]') as HTMLElement).click();
  });
  assert.equal(confirmCalls, 3);
  assert.ok(view.container.querySelector('[data-library-details-drawer]'), 'declining discard keeps drawer open on backdrop click');

  await act(async () => {
    (view.container.querySelector('[data-library-close-details-drawer]') as HTMLButtonElement).click();
  });
  assert.equal(confirmCalls, 4);
  assert.ok(view.container.querySelector('[data-library-details-drawer]'), 'declining discard keeps drawer open on X click');

  // Confirm discard -> drawer closes cleanly!
  nextConfirmAnswer = true;
  await act(async () => {
    (view.container.querySelector('[data-library-close-details-drawer]') as HTMLButtonElement).click();
  });
  assert.equal(confirmCalls, 5);
  assert.equal(view.container.querySelector('[data-library-details-drawer]'), null, 'confirming discard closes drawer');
});

// ============================================================================
// 6. R3-P2-01: useReaderLibrarySync keeps notePaperCandidatesDirty until commit
// ============================================================================

test('R3-P2-01: useReaderLibrarySync preserves notePaperCandidatesDirty when sidebar closes mid-flight and reloads on return', async (t) => {
  const env = setupDom();
  t.after(() => env.cleanup());

  const pendingFetches: Array<(papers: LiteraturePaper[]) => void> = [];
  let listCalls = 0;

  (globalThis as Record<string, unknown>).__pqR3SyncMock = {
    listAllLibraryPapers: () => {
      listCalls += 1;
      return new Promise<LiteraturePaper[]>((resolve) => {
        pendingFetches.push(resolve);
      });
    },
    listLibraryCategories: async () => [{ id: 'cat-1', name: 'Aero', isSystem: false }],
    getLibraryPaper: async () => null,
  };
  t.after(() => {
    delete (globalThis as Record<string, unknown>).__pqR3SyncMock;
  });

  const { useReaderLibrarySync } = await loadBundledModule(
    'src/features/reader/hooks/useReaderLibrarySync.ts',
    {
      library: `
        export const getLibraryPaper = (...args) => globalThis.__pqR3SyncMock.getLibraryPaper(...args);
        export const listAllLibraryPapers = (...args) => globalThis.__pqR3SyncMock.listAllLibraryPapers(...args);
        export const listLibraryCategories = (...args) => globalThis.__pqR3SyncMock.listLibraryCategories(...args);
      `,
      useTabsStore: `
        export const useTabsStore = {
          getState: () => ({
            tabs: [],
            updateReaderTabTitle: () => {},
            closeReaderTabsByDocumentIds: () => {},
          }),
        };
      `,
      paperHistory: `export const remapPaperHistoryPaths = () => {};`,
      readerShared: `export const createNativeLibraryWorkspaceItem = () => null;`,
    },
  );

  let latestCandidates: LiteraturePaper[] = [];
  const emptyMap = new Map();
  const ragLibraryDirtyRef = { current: false };
  const noop = () => {};

  function Harness({ showSidebar }: { showSidebar: boolean }) {
    const sync = useReaderLibrarySync({
      showReaderAssistantSidebar: showSidebar,
      configHydrated: true,
      readerTabs: [],
      workspaceItemMap: emptyMap,
      librarySettings: null,
      setNativeLibraryItems: noop,
      setLibraryPreviewStates: noop,
      setLibraryTranslationSnapshots: noop,
      setRagLibraryItems: noop,
      ragLibraryDirtyRef,
      setSelectedLibraryItemId: noop,
    });
    latestCandidates = sync.notePaperCandidates;
    return null;
  }

  // 1) Open Reader assistant sidebar -> starts Fetch #1 (remains in flight).
  const view = await mountComponent(env.dom, Harness, { showSidebar: true });
  t.after(() => view.unmount());
  assert.equal(listCalls, 1);
  assert.equal(pendingFetches.length, 1);

  // 2) User switches back to Library BEFORE Fetch #1 finishes -> cleanup cancels Fetch #1.
  await view.render({ showSidebar: false });
  await act(async () => {
    pendingFetches.shift()!([makePaper('p-stale')]);
    await Promise.resolve();
  });
  assert.deepEqual(latestCandidates, [], 'cancelled fetch must not commit stale candidates');

  // 3) User returns to Reader -> dirty flag MUST still be true, triggering Fetch #2!
  await view.render({ showSidebar: true });
  assert.equal(listCalls, 2, 'returning to Reader after cancelled fetch must re-fetch notePaperCandidates');
  assert.equal(pendingFetches.length, 1);

  // 4) While Fetch #2 is in flight, an import event marks candidates dirty again.
  await act(async () => {
    env.dom.window.dispatchEvent(new env.dom.window.CustomEvent('paperquay:library-papers-imported'));
  });

  // 5) Fetch #2 resolves and commits; because a newer dirty epoch arrived mid-flight, dirty stays true for debounced Fetch #3!
  await act(async () => {
    pendingFetches.shift()!([makePaper('p-v2')]);
    await Promise.resolve();
  });
  assert.deepEqual(latestCandidates.map((p) => p.id), ['p-v2']);

  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 260));
  });
  assert.equal(listCalls, 3, 'dirty event arriving during in-flight fetch must still trigger follow-up refresh');
  await act(async () => {
    pendingFetches.shift()!([makePaper('p-v3')]);
    await Promise.resolve();
  });
  assert.deepEqual(latestCandidates.map((p) => p.id), ['p-v3']);

  // 6) Close & re-open sidebar when cleanly committed with no new dirty events -> no redundant fetch!
  await view.render({ showSidebar: false });
  await view.render({ showSidebar: true });
  assert.equal(listCalls, 3, 'committed clean candidates must not re-fetch unnecessarily');
});
