import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

test.after(stopEsbuild);

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);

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
(globalThis as Record<string, unknown>).__pqRagPanelTestLocale = () => currentLocale;

const LUCIDE_EXPORTS = [
  'AlertTriangle', 'BookOpenText', 'Check', 'CheckCircle2', 'ChevronDown', 'Database',
  'FilePlus2', 'FileText', 'Languages', 'Loader2', 'RefreshCw', 'Sparkles', 'X',
].map((name) => `export const ${name} = () => null;`).join('\n');

async function loadBundledModule(
  entryPoint: string,
  mocks: Record<string, string> = {},
): Promise<Record<string, any>> {
  const allMocks: Record<string, string> = {
    uiLanguage: `export const useLocaleText = () => (zh, en) => (globalThis.__pqRagPanelTestLocale() === 'en-US' ? en : zh);`,
    'lucide-react': LUCIDE_EXPORTS,
    ...mocks,
  };
  const result = await build({
    entryPoints: [path.resolve(repoRoot, entryPoint)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/*'],
    define: { 'import.meta.url': JSON.stringify(import.meta.url) },
    loader: { '.css': 'empty' },
    write: false,
    logLevel: 'silent',
    plugins: [{
      name: 'rag-panel-test-mocks',
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, (args) => {
          const name = args.path.replace(/\.(?:tsx?|jsx?)$/, '').split('/').at(-1) ?? args.path;
          if (allMocks[args.path]) return { path: args.path, namespace: 'virtual' };
          if (allMocks[name]) return { path: name, namespace: 'virtual' };
          return undefined;
        });
        builder.onLoad({ filter: /.*/, namespace: 'virtual' }, (args) => ({
          contents: allMocks[args.path],
          loader: 'js',
        }));
      },
    }],
  });

  const mod = { exports: {} as Record<string, any> };
  new Function('require', 'module', 'exports', result.outputFiles[0].text)(require, mod, mod.exports);
  return mod.exports;
}

async function mountComponent(Component: any, props: Record<string, unknown>) {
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

function makePaper(id: string, ragEnabled = true) {
  return {
    id,
    title: `Paper ${id}`,
    titleZh: null,
    year: '2025',
    publication: 'Journal',
    doi: null,
    url: null,
    abstractText: null,
    itemType: 'journalArticle',
    keywords: [],
    importedAt: 1,
    updatedAt: 2,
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
    ragEnabled,
  };
}

function makeEntry(documentKey: string, status: 'ready' | 'failed' = 'ready') {
  return {
    documentKey,
    sourceType: 'mineru-markdown',
    status,
    indexedChunkCount: 12,
    totalChunkCount: 12,
    embeddingModelKey: 'https://api.example::text-embedding-3-small::1536',
    extractorVersion: 'mineru-chunks-v6',
    indexedAt: Date.UTC(2026, 0, 1),
    lastError: null,
    rebuildError: null,
    cooldownUntil: null,
  };
}

test('PaperRagPanel shows Clear index button for stored entries (included and excluded), hides when empty, respects busy/indexing, and fires clear-index', async (t) => {
  currentLocale = 'zh-CN';
  const { default: PaperRagPanel } = await loadBundledModule(
    'src/features/literature/details/PaperRagPanel.tsx',
  );

  const actions: string[] = [];
  const includedPaper = makePaper('p-1', true);
  const entries = [makeEntry('p-1', 'ready')];

  const view = await mountComponent(PaperRagPanel, {
    paper: includedPaper,
    status: 'ready',
    entries,
    ragIndexAvailable: true,
    indexing: false,
    busy: false,
    mineruParsed: true,
    onAction: (action: string) => actions.push(action),
  });
  t.after(() => view.unmount());

  // Included + stored entries -> Clear index visible & enabled.
  const clearBtn = view.container.querySelector('[data-rag-clear-index]') as HTMLButtonElement | null;
  assert.ok(clearBtn, 'Clear index button should render when entries.length > 0');
  assert.equal(clearBtn!.textContent?.trim(), '清除索引');
  assert.equal(clearBtn!.disabled, false);
  assert.match(view.container.textContent ?? '', /移出知识库仅暂停参与检索并保留已有索引/);

  await act(async () => { clearBtn!.click(); });
  assert.deepEqual(actions, ['clear-index']);

  // Excluded + stored entries (even when ragIndexAvailable is false!) -> table and Clear index still render & work.
  actions.length = 0;
  await view.render({
    paper: makePaper('p-1', false),
    status: 'excluded',
    entries,
    ragIndexAvailable: false,
    indexing: false,
    busy: false,
    mineruParsed: true,
    onAction: (action: string) => actions.push(action),
  });
  assert.equal(view.container.querySelector('table'), null, 'wide 6-column table should be replaced by compact cards');
  assert.ok(view.container.querySelector('[data-rag-source-card="mineru-markdown"]'), 'preserved index entry card must stay visible when excluded');
  const excludedClearBtn = view.container.querySelector('[data-rag-clear-index]') as HTMLButtonElement | null;
  assert.ok(excludedClearBtn, 'Clear index button must remain available when paper is excluded but has stored index entries');
  assert.equal(excludedClearBtn!.disabled, false);
  assert.doesNotMatch(
    view.container.textContent ?? '',
    /请先在设置中启用本地 RAG/,
    'embedding setup warning should not appear when only Clear index is shown',
  );
  await act(async () => { excludedClearBtn!.click(); });
  assert.deepEqual(actions, ['clear-index']);

  // Switch toggles include directly when excluded.
  const switchBtn = view.container.querySelector('[role="switch"]') as HTMLButtonElement | null;
  assert.ok(switchBtn);
  await act(async () => { switchBtn!.click(); });
  assert.deepEqual(actions, ['clear-index', 'include']);

  // Disabled when indexing or busy.
  await view.render({
    paper: includedPaper,
    status: 'ready',
    entries,
    ragIndexAvailable: true,
    indexing: true,
    busy: false,
    mineruParsed: true,
    onAction: (action: string) => actions.push(action),
  });
  assert.equal((view.container.querySelector('[data-rag-clear-index]') as HTMLButtonElement).disabled, true);

  await view.render({
    paper: includedPaper,
    status: 'ready',
    entries,
    ragIndexAvailable: true,
    indexing: false,
    busy: true,
    mineruParsed: true,
    onAction: (action: string) => actions.push(action),
  });
  assert.equal((view.container.querySelector('[data-rag-clear-index]') as HTMLButtonElement).disabled, true);

  // Hidden when entries.length === 0 (both included and excluded).
  await view.render({
    paper: includedPaper,
    status: 'none',
    entries: [],
    ragIndexAvailable: true,
    indexing: false,
    busy: false,
    mineruParsed: true,
    onAction: (action: string) => actions.push(action),
  });
  assert.equal(view.container.querySelector('[data-rag-clear-index]'), null);

  await view.render({
    paper: makePaper('p-1', false),
    status: 'excluded',
    entries: [],
    ragIndexAvailable: true,
    indexing: false,
    busy: false,
    mineruParsed: true,
    onAction: (action: string) => actions.push(action),
  });
  assert.equal(view.container.querySelector('[data-rag-clear-index]'), null);

  // English locale renders Clear index and lossless helper copy without CJK text.
  currentLocale = 'en-US';
  await view.render({
    paper: makePaper('p-1', false),
    status: 'excluded',
    entries,
    ragIndexAvailable: true,
    indexing: false,
    busy: false,
    mineruParsed: true,
    onAction: (action: string) => actions.push(action),
  });
  const enClearBtn = view.container.querySelector('[data-rag-clear-index]') as HTMLButtonElement | null;
  assert.equal(enClearBtn?.textContent?.trim(), 'Clear index');
  assert.match(view.container.textContent ?? '', /Excluding only pauses retrieval and keeps/);
  assert.equal(/[\u4e00-\u9fff]/.test(view.container.textContent ?? ''), false, 'en-US panel should contain no Chinese text');
});

test('clearLibraryPaperRagIndex invokes library_clear_paper_rag_index, emits status update event, and wraps errors', async () => {
  const calls: Array<{ command: string; payload: unknown }> = [];
  let shouldFail = false;
  (globalThis as Record<string, unknown>).__pqLibraryInvokeMock = async (command: string, payload: unknown) => {
    calls.push({ command, payload });
    if (shouldFail) {
      throw new Error('disk busy');
    }
    return { paperId: (payload as { request: { paperId: string } }).request.paperId, removed: true };
  };

  const { clearLibraryPaperRagIndex } = await loadBundledModule(
    'src/services/library.ts',
    {
      core: 'export const invoke = (...args) => globalThis.__pqLibraryInvokeMock(...args);',
      event: 'export const listen = async () => () => {};',
    },
  );

  const emitted: Array<{ documentKey: string }> = [];
  const onUpdated = (event: Event) => {
    emitted.push((event as CustomEvent<{ documentKey: string }>).detail);
  };
  dom.window.addEventListener('paperquay:rag-index-status-updated', onUpdated);

  try {
    const result = await clearLibraryPaperRagIndex('paper-42');
    assert.deepEqual(result, { paperId: 'paper-42', removed: true });
    assert.deepEqual(calls, [{ command: 'library_clear_paper_rag_index', payload: { request: { paperId: 'paper-42' } } }]);
    assert.deepEqual(emitted, [{ documentKey: 'paper-42' }]);

    shouldFail = true;
    await assert.rejects(() => clearLibraryPaperRagIndex('paper-42'), /disk busy/);
  } finally {
    dom.window.removeEventListener('paperquay:rag-index-status-updated', onUpdated);
    delete (globalThis as Record<string, unknown>).__pqLibraryInvokeMock;
  }
});

test('PaperDetailsStatusBar excludes directly via onSetRagMembership when no custom confirm interceptor is passed', async (t) => {
  currentLocale = 'zh-CN';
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
  const view = await mountComponent(PaperDetailsStatusBar, {
    paper: makePaper('p-direct', true),
    actionState: null,
    ragStatus: 'ready',
    onOpenPaper: () => {},
    onSetRagMembership: (paper: { id: string }, enabled: boolean) => membershipCalls.push([paper.id, enabled]),
  });
  t.after(() => view.unmount());

  const chip = view.container.querySelector('[data-rag-status="ready"]') as HTMLButtonElement | null;
  assert.ok(chip);
  await act(async () => { chip!.click(); });

  const excludeItem = [...dom.window.document.body.querySelectorAll('[role="menuitem"]')]
    .find((btn) => /移出知识库/.test(btn.textContent ?? '')) as HTMLButtonElement | undefined;
  assert.ok(excludeItem, 'RAG status chip menu should expose Exclude item');
  await act(async () => { excludeItem!.click(); });

  assert.deepEqual(membershipCalls, [['p-direct', false]]);
});

test('direct exclude/include toggle removes exclude confirmation dialogs and routes clear-index through danger confirmation', () => {
  const viewSource = readFileSync(path.resolve(repoRoot, 'src/features/literature/LiteratureLibraryView.tsx'), 'utf8');
  const batchSource = readFileSync(path.resolve(repoRoot, 'src/features/literature/hooks/useBatchOperations.ts'), 'utf8');
  const detailsSource = readFileSync(path.resolve(repoRoot, 'src/features/literature/components/LiteraturePaperDetails.tsx'), 'utf8');

  // No exclude confirmation dialog state or branches remain.
  for (const [label, source] of [
    ['LiteratureLibraryView.tsx', viewSource],
    ['useBatchOperations.ts', batchSource],
  ]) {
    assert.equal(source.includes('exclude-rag-paper'), false, `${label} must not keep exclude-rag-paper dialog`);
    assert.equal(source.includes('exclude-rag-papers'), false, `${label} must not keep exclude-rag-papers dialog`);
  }
  assert.equal(detailsSource.includes('excludeConfirmOpen'), false, 'LiteraturePaperDetails must not keep excludeConfirmOpen');
  assert.equal(detailsSource.includes('onRequestExcludeRag'), false, 'LiteraturePaperDetails must not intercept status bar exclude with a confirm dialog');

  // Batch exclude and single exclude call applyRagMembership(..., false) directly.
  assert.match(batchSource, /const handleBatchExcludeRag = \(\) => \{[\s\S]*?void applyRagMembership\(paperIds, false\);/);
  assert.match(viewSource, /case 'exclude':\s*void batch\.applyRagMembership\(\[paper\.id\], false\);/);
  assert.match(viewSource, /id: 'rag-membership',[\s\S]*?void batch\.applyRagMembership\(\[paper\.id\], paper\.ragEnabled === false\);/);

  // Manual clear-index uses confirmation dialog and calls clearLibraryPaperRagIndex.
  assert.match(batchSource, /kind: 'clear-paper-rag-index';\s*paper: LiteraturePaper/);
  assert.match(viewSource, /case 'clear-index':\s*setConfirmDialog\(\{ kind: 'clear-paper-rag-index', paper \}\);/);
  assert.match(viewSource, /clearLibraryPaperRagIndex\(paper\.id\)/);
  assert.match(viewSource, /confirmDialog\.kind === 'clear-paper-rag-index'/);
});
