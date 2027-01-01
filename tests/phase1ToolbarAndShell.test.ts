import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

import {
  applyRagIndexBackgroundUpdate,
  listBackgroundTasks,
  resetBackgroundTasksForTests,
  subscribeBackgroundTasks,
} from '../src/services/backgroundTasks.ts';
import { DEFAULT_LIBRARY_FILTERS } from '../src/features/literature/libraryFilters.ts';

test.after(stopEsbuild);

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);

const dom = new JSDOM('<!doctype html><html lang="zh-CN"><body></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
});
test.after(() => dom.window.close());

for (const name of [
  'window', 'document', 'navigator', 'Node', 'Element', 'HTMLElement',
  'HTMLInputElement', 'HTMLButtonElement', 'Event', 'CustomEvent',
  'KeyboardEvent', 'MouseEvent', 'getComputedStyle', 'localStorage',
  'requestAnimationFrame', 'cancelAnimationFrame',
]) {
  Object.defineProperty(globalThis, name, {
    value: (dom.window as unknown as Record<string, unknown>)[name],
    configurable: true,
    writable: true,
  });
}
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
if (typeof dom.window.Element.prototype.scrollIntoView !== 'function') {
  dom.window.Element.prototype.scrollIntoView = () => {};
}

const React = require('react');
const { act } = React;
const { createRoot } = require('react-dom/client');

const LUCIDE_SVG_MOCK = `
import React from 'react';
function makeIcon(name) {
  return function MockIcon(props) {
    return React.createElement('svg', { 'data-icon': name, ...props });
  };
}
export const AlertTriangle = makeIcon('AlertTriangle');
export const ArrowDownUp = makeIcon('ArrowDownUp');
export const BookOpen = makeIcon('BookOpen');
export const Check = makeIcon('Check');
export const CheckCircle2 = makeIcon('CheckCircle2');
export const ChevronDown = makeIcon('ChevronDown');
export const ChevronUp = makeIcon('ChevronUp');
export const Command = makeIcon('Command');
export const Compass = makeIcon('Compass');
export const CornerDownLeft = makeIcon('CornerDownLeft');
export const FilePlus2 = makeIcon('FilePlus2');
export const FileText = makeIcon('FileText');
export const Filter = makeIcon('Filter');
export const Info = makeIcon('Info');
export const LayoutGrid = makeIcon('LayoutGrid');
export const Library = makeIcon('Library');
export const Loader2 = makeIcon('Loader2');
export const MoreHorizontal = makeIcon('MoreHorizontal');
export const PanelsTopLeft = makeIcon('PanelsTopLeft');
export const Search = makeIcon('Search');
export const Settings = makeIcon('Settings');
export const Square = makeIcon('Square');
export const SquareCheck = makeIcon('SquareCheck');
export const SquareMinus = makeIcon('SquareMinus');
export const TriangleAlert = makeIcon('TriangleAlert');
export const X = makeIcon('X');
`;

async function loadBundledModule(
  entryPoint: string,
  mocks: Record<string, string> = {},
): Promise<Record<string, any>> {
  const allMocks: Record<string, string> = {
    uiLanguage: `
      export const useLocaleText = () => (zh, _en) => zh;
      export const useAppLocale = () => 'zh-CN';
    `,
    'lucide-react': LUCIDE_SVG_MOCK,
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
      name: 'phase1-toolbar-shell-mocks',
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, (args) => {
          if (!args.importer) return undefined;
          const normalized = args.path.replace(/\\/g, '/');
          const name = normalized.replace(/\.(?:tsx?|jsx?)$/, '').split('/').at(-1) ?? normalized;
          if (allMocks[args.path]) return { path: args.path, namespace: 'virtual' };
          if (allMocks[normalized]) return { path: normalized, namespace: 'virtual' };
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

async function mountElement(element: unknown) {
  const container = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(element);
  });
  return {
    container,
    async rerender(nextElement: unknown) {
      await act(async () => {
        root.render(nextElement);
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

function classTokens(element: Element | null): string[] {
  return (element?.getAttribute('class') ?? '').split(/\s+/).filter(Boolean);
}

// ============================================================================
// T2: Toolbar Icon Shrinking Fix + BlockReparseModal + ReaderWorkspaceHeader
// ============================================================================

test('T2: LiteratureToolbar narrow buttons override px-3 with px-0, preserve shrink-0 on icons, and form a combo split button', async () => {
  const { default: LiteratureToolbar } = await loadBundledModule(
    'src/features/literature/components/LiteratureToolbar.tsx',
  );

  const view = await mountElement(
    React.createElement(LiteratureToolbar, {
      working: false,
      refreshing: false,
      total: 12,
      libraryTotal: 20,
      selectAllState: 'none',
      onToggleSelectAll: () => {},
      search: '',
      onSearch: () => {},
      filters: DEFAULT_LIBRARY_FILTERS,
      onFilters: () => {},
      tags: [],
      sortBy: 'manual',
      sortDirection: 'asc',
      onSort: () => {},
      titleMode: 'both',
      onTitleMode: () => {},
      showHeatmap: false,
      onHeatmap: () => {},
      compact: false,
      onCompact: () => {},
      onImport: () => {},
      onAudit: () => {},
      onRefresh: () => {},
      statusMessage: '',
      error: '',
    }),
  );

  try {
    const selectAllBtn = view.container.querySelector('button[role="checkbox"]');
    const filterBtn = view.container.querySelector('button[aria-haspopup="dialog"]');
    const sortBtn = view.container.querySelector('button[title="排序"]');
    const importBtn = view.container.querySelector('button[title="导入 PDF"]');
    const importTriggerBtn = view.container.querySelector('button[data-import-menu-trigger]');

    const narrowButtons = [
      { name: 'Select-All', el: selectAllBtn, widePad: '[@container(min-width:480px)]:px-2' },
      { name: 'Filter', el: filterBtn, widePad: '[@container(min-width:480px)]:px-2' },
      { name: 'Sort', el: sortBtn, widePad: '[@container(min-width:800px)]:px-2' },
      { name: 'Import PDF', el: importBtn, widePad: '[@container(min-width:640px)]:px-2.5' },
      { name: 'Import Split Dropdown', el: importTriggerBtn, widePad: null },
    ];

    for (const { name, el, widePad } of narrowButtons) {
      assert.ok(el, `${name} button must render`);
      const tokens = classTokens(el);
      assert.ok(tokens.includes('px-0'), `${name} button must apply base px-0`);
      assert.equal(tokens.includes('px-3'), false, `${name} button must not retain default md px-3`);
      if (widePad) {
        assert.ok(tokens.includes(widePad), `${name} button must keep wider container padding ${widePad}`);
      }
      const svg = el.querySelector('svg');
      assert.ok(svg, `${name} button must contain an SVG icon`);
      assert.ok(classTokens(svg).includes('shrink-0'), `${name} button icon must have shrink-0`);
    }

    // Combo Split Button contract: joined inner corners, hairline divider, w-7 dropdown, independent aria-labels.
    const importTokens = classTokens(importBtn);
    const triggerTokens = classTokens(importTriggerBtn);
    assert.ok(importTokens.includes('rounded-r-none'), 'Import PDF primary button must have rounded-r-none');
    assert.ok(triggerTokens.includes('rounded-l-none'), 'Import split trigger must have rounded-l-none');
    assert.ok(triggerTokens.includes('w-7'), 'Import split trigger must use w-7');
    assert.ok(triggerTokens.includes('border-l'), 'Import split trigger must render a hairline border-l divider');
    assert.ok(importBtn?.getAttribute('aria-label'), 'Import PDF button must expose an accessible name');
    assert.ok(importTriggerBtn?.getAttribute('aria-label'), 'Import split trigger must expose an independent accessible name');
    assert.notEqual(
      importBtn?.getAttribute('aria-label'),
      importTriggerBtn?.getAttribute('aria-label'),
    );
  } finally {
    await view.unmount();
  }
});

test('T2: BlockReparseModal uses IconButton for close and readerWorkspaceHeader icons include shrink-0', () => {
  const modalSource = readFileSync(path.resolve(repoRoot, 'src/features/blocks/BlockReparseModal.tsx'), 'utf8');
  assert.match(modalSource, /import \{[^}]*\bIconButton\b[^}]*\} from '\.\.\/\.\.\/ui\/button'/);
  assert.match(
    modalSource,
    /<IconButton\s+size="sm"\s+onClick=\{requestClose\}[^>]*><X\s+className="h-4 w-4 shrink-0"\s*\/><\/IconButton>/,
  );

  const headerSource = readFileSync(path.resolve(repoRoot, 'src/features/reader/readerWorkspaceHeader.tsx'), 'utf8');
  for (const iconName of ['Sparkles', 'BookOpen', 'FileText', 'Columns2', 'BookCopy']) {
    assert.match(
      headerSource,
      new RegExp(`<${iconName}\\s+className="h-4 w-4 shrink-0"`),
      `readerWorkspaceHeader ${iconName} icon must include shrink-0`,
    );
  }
});

// ============================================================================
// D-P1-1: Gate Global PDF Drop on Library Active State + Stable Subscription
// ============================================================================

test('D-P1-1: useDesktopPdfDrop gates subscription on active, clears drag highlight on deactivation, and ignores drops when inactive', async () => {
  const { useDesktopPdfDrop } = await loadBundledModule(
    'src/features/literature/useDesktopPdfDrop.ts',
  );

  let activeListener: ((payload: { type: 'enter' | 'over' | 'leave' | 'drop'; paths: string[] }) => void) | null = null;
  let subscribeCount = 0;
  let unsubscribeCount = 0;

  const previousBridge = (dom.window as unknown as Record<string, unknown>).paperquay;
  (dom.window as unknown as Record<string, unknown>).paperquay = {
    onFileDrop: (handler: (payload: { type: 'enter' | 'over' | 'leave' | 'drop'; paths: string[] }) => void) => {
      subscribeCount += 1;
      activeListener = handler;
      return () => {
        unsubscribeCount += 1;
        if (activeListener === handler) {
          activeListener = null;
        }
      };
    },
  };

  const dropped: string[][] = [];
  const dragStates: boolean[] = [];

  function Harness({ active }: { active: boolean }) {
    useDesktopPdfDrop({
      active,
      onPdfPaths: React.useCallback((paths: string[]) => {
        dropped.push(paths);
      }, []),
      onDragStateChange: React.useCallback((value: boolean) => {
        dragStates.push(value);
      }, []),
    });
    return null;
  }

  const view = await mountElement(React.createElement(Harness, { active: false }));
  try {
    // Inactive on mount: never subscribes and forces drag highlight off.
    assert.equal(subscribeCount, 0);
    assert.equal(activeListener, null);
    assert.equal(dragStates.at(-1), false);

    // Activate: subscribes and handles enter + drop.
    await view.rerender(React.createElement(Harness, { active: true }));
    await Promise.resolve();
    assert.equal(subscribeCount, 1);
    assert.ok(activeListener);

    act(() => {
      activeListener?.({ type: 'enter', paths: ['C:/papers/a.pdf'] });
    });
    assert.equal(dragStates.at(-1), true);

    act(() => {
      activeListener?.({ type: 'drop', paths: ['C:/papers/a.pdf', 'C:/papers/notes.txt'] });
    });
    assert.deepEqual(dropped, [['C:/papers/a.pdf']]);
    assert.equal(dragStates.at(-1), false);

    // Enter while active, then switch workspace (active -> false): unsubscribes & clears highlight.
    const staleListener = activeListener;
    act(() => {
      activeListener?.({ type: 'over', paths: ['C:/papers/b.pdf'] });
    });
    assert.equal(dragStates.at(-1), true);

    await view.rerender(React.createElement(Harness, { active: false }));
    assert.equal(unsubscribeCount, 1);
    assert.equal(activeListener, null);
    assert.equal(dragStates.at(-1), false);

    // Even if a stale callback fires after deactivation, it is ignored.
    act(() => {
      staleListener?.({ type: 'drop', paths: ['C:/papers/b.pdf'] });
    });
    assert.deepEqual(dropped, [['C:/papers/a.pdf']]);
  } finally {
    await view.unmount();
    (dom.window as unknown as Record<string, unknown>).paperquay = previousBridge;
  }
});

test('D-P1-1: useImportFlow passes active to useDesktopPdfDrop and keeps onFileDrop stable across draft edits', async () => {
  const { useImportFlow } = await loadBundledModule(
    'src/features/literature/hooks/useImportFlow.ts',
    {
      pdfMetadata: 'export const extractLocalPdfMetadataPreview = async () => null;',
      metadata: 'export const lookupLiteratureMetadata = async () => null;',
      zotero: 'export const detectLocalZoteroDataDir = async () => null; export const loadLocalZoteroSyncSnapshot = async () => ({ collections: [], allItems: [] });',
      library: `
        export const assignPaperToLibraryCategory = async () => {};
        export const createLibraryCategory = async () => ({ id: 'c1', name: 'x', parentId: null, isSystem: false });
        export const getLibrarySettings = async () => ({ zoteroLocalDataDir: '', importMode: 'copy' });
        export const importPdfsToLibrary = async () => [];
        export const listLibraryCategories = async () => [];
        export const selectLibraryPdfFiles = async () => [];
        export const updateLibrarySettings = async (s) => s;
      `,
    },
  );

  let subscribeCount = 0;
  let activeListener: ((payload: { type: 'enter' | 'over' | 'leave' | 'drop'; paths: string[] }) => void) | null = null;
  const previousBridge = (dom.window as unknown as Record<string, unknown>).paperquay;
  (dom.window as unknown as Record<string, unknown>).paperquay = {
    onFileDrop: (handler: (payload: { type: 'enter' | 'over' | 'leave' | 'drop'; paths: string[] }) => void) => {
      subscribeCount += 1;
      activeListener = handler;
      return () => {
        if (activeListener === handler) activeListener = null;
      };
    },
  };

  let latestFlow: any = null;
  const stableCategories: unknown[] = [];
  const stableLocale = (zh: string) => zh;
  const noop = () => {};
  const noopAsync = async () => null;

  function FlowHarness({ active }: { active: boolean }) {
    const [, setStatus] = React.useState('');
    const [, setError] = React.useState('');
    const [working, setWorking] = React.useState(false);
    const [metadataWorking, setMetadataWorking] = React.useState(false);
    const catalog = React.useMemo(() => ({
      categories: stableCategories,
      selectedCategoryId: null,
      refreshAll: async () => {},
      settings: null,
      setSettings: noop,
      showDemoLockedMessage: noop,
    }), []);

    latestFlow = useImportFlow({
      active,
      catalog,
      demoMode: false,
      l: stableLocale,
      metadataWorking,
      setMetadataWorking,
      resolveLlmMetadataFallback: noopAsync,
      setStatusMessage: setStatus,
      setError,
      working,
      setWorking,
    });
    return null;
  }

  const view = await mountElement(React.createElement(FlowHarness, { active: true }));
  try {
    await Promise.resolve();
    assert.equal(subscribeCount, 1);

    await act(async () => {
      activeListener?.({ type: 'drop', paths: ['C:/papers/alpha.pdf'] });
    });
    assert.equal(latestFlow.importDrafts.length, 1);
    assert.equal(subscribeCount, 1, 'adding drafts must not re-subscribe onFileDrop');

    await act(async () => {
      latestFlow.handleImportDraftChange('C:/papers/alpha.pdf', { title: 'Edited Alpha' });
    });
    assert.equal(latestFlow.importDrafts[0].title, 'Edited Alpha');
    assert.equal(subscribeCount, 1, 'editing a draft must not re-subscribe onFileDrop');

    // Dropping the same path + a new path deduplicates via ref/current state.
    await act(async () => {
      activeListener?.({ type: 'drop', paths: ['C:/papers/alpha.pdf', 'C:/papers/beta.pdf'] });
    });
    assert.equal(latestFlow.importDrafts.length, 2);
    assert.equal(subscribeCount, 1);

    // Switching inactive unsubscribes.
    await view.rerender(React.createElement(FlowHarness, { active: false }));
    assert.equal(activeListener, null);
  } finally {
    await view.unmount();
    (dom.window as unknown as Record<string, unknown>).paperquay = previousBridge;
  }
});

// ============================================================================
// D-P1-2: TaskCenter z-index below Dialog
// ============================================================================

test('D-P1-2: TaskCenter renders below modal Dialog z-index', async () => {
  const { TaskCenter } = await loadBundledModule('src/ui/taskCenter.tsx', {
    backgroundTasks: `
      export const bindRagIndexBackgroundTasks = () => () => {};
      export const listBackgroundTasks = () => [{
        id: 'rag:doc-1',
        kind: 'rag',
        title: 'Test Paper',
        status: 'running',
        completed: null,
        total: null,
        startedAt: 1,
        updatedAt: 1,
      }];
      export const removeBackgroundTask = () => {};
      export const subscribeBackgroundTasks = () => () => {};
      export const taskCenterPercent = () => null;
    `,
    retainPdf: 'export const bindRetainPdfBackgroundTasks = () => () => {};',
  });
  const { Dialog } = await loadBundledModule('src/ui/dialog.tsx');

  const taskView = await mountElement(React.createElement(TaskCenter, {}));
  const dialogView = await mountElement(
    React.createElement(Dialog, { open: true, onClose: () => {} }, React.createElement('div', null, 'Modal')),
  );

  try {
    const taskRoot = taskView.container.firstElementChild as HTMLElement | null;
    const dialogBackdrop = dom.window.document.body.querySelector('div.fixed.inset-0') as HTMLElement | null;

    assert.ok(taskRoot, 'TaskCenter must render when a task is running');
    assert.ok(dialogBackdrop, 'Dialog must portal its fixed overlay into document.body');

    const taskZMatch = taskRoot.className.match(/\bz-\[(\d+)\]/);
    const dialogZMatch = dialogBackdrop.className.match(/\bz-\[(\d+)\]/);
    assert.ok(taskZMatch, `TaskCenter must declare explicit z-[...] class, got: ${taskRoot.className}`);
    assert.ok(dialogZMatch, `Dialog must declare explicit z-[...] class, got: ${dialogBackdrop.className}`);

    const taskZ = Number(taskZMatch[1]);
    const dialogZ = Number(dialogZMatch[1]);
    assert.equal(taskZ, 90);
    assert.equal(dialogZ, 120);
    assert.ok(taskZ < dialogZ, `TaskCenter z-index (${taskZ}) must be strictly below Dialog (${dialogZ})`);
  } finally {
    await dialogView.unmount();
    await taskView.unmount();
  }
});

// ============================================================================
// D-P1-4: Dialog Out-of-Order Scroll-Lock Reference Counting
// ============================================================================

test('D-P1-4: Dialog reference-counts document.body.style.overflow across out-of-order nested unmounts', async () => {
  const { Dialog } = await loadBundledModule('src/ui/dialog.tsx');
  dom.window.document.body.style.overflow = 'auto';

  function NestedDialogs({ openA, openB }: { openA: boolean; openB: boolean }) {
    return React.createElement(
      React.Fragment,
      null,
      React.createElement(Dialog, { open: openA, onClose: () => {} }, React.createElement('p', null, 'A')),
      React.createElement(Dialog, { open: openB, onClose: () => {} }, React.createElement('p', null, 'B')),
    );
  }

  const view = await mountElement(React.createElement(NestedDialogs, { openA: true, openB: false }));
  try {
    assert.equal(dom.window.document.body.style.overflow, 'hidden', 'opening first dialog locks body scroll');

    await view.rerender(React.createElement(NestedDialogs, { openA: true, openB: true }));
    assert.equal(dom.window.document.body.style.overflow, 'hidden', 'opening second dialog keeps body scroll locked');

    // Out-of-order unmount: close A while B is still open.
    await view.rerender(React.createElement(NestedDialogs, { openA: false, openB: true }));
    assert.equal(
      dom.window.document.body.style.overflow,
      'hidden',
      'closing outer dialog while inner dialog remains open must keep body scroll locked',
    );

    // Close the last remaining dialog B: original overflow ('auto') must be restored!
    await view.rerender(React.createElement(NestedDialogs, { openA: false, openB: false }));
    assert.equal(
      dom.window.document.body.style.overflow,
      'auto',
      'closing the last open dialog must restore the original body overflow instead of locking it forever',
    );
  } finally {
    await view.unmount();
    dom.window.document.body.style.overflow = '';
  }
});

// ============================================================================
// D-P1-3: CommandPalette Refreshes Dynamic isAvailable() on Open
// ============================================================================

test('D-P1-3: CommandPalette re-evaluates dynamic isAvailable() predicates whenever reopened', async () => {
  const bundle = await build({
    stdin: {
      contents: `
        export { CommandPalette } from './src/ui/commandPalette.tsx';
        export { registerCommands } from './src/ui/commands.ts';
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
    plugins: [{
      name: 'palette-mocks',
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, (args) => {
          if (!args.importer) return undefined;
          const normalized = args.path.replace(/\\/g, '/');
          const name = normalized.replace(/\.(?:tsx?|jsx?)$/, '').split('/').at(-1) ?? normalized;
          if (args.path === 'lucide-react') return { path: 'lucide-react', namespace: 'virtual' };
          if (name === 'uiLanguage') return { path: 'uiLanguage', namespace: 'virtual' };
          return undefined;
        });
        builder.onLoad({ filter: /.*/, namespace: 'virtual' }, (args) => ({
          contents: args.path === 'lucide-react'
            ? LUCIDE_SVG_MOCK
            : `export const useLocaleText = () => (zh) => zh; export const useAppLocale = () => 'zh-CN';`,
          loader: 'js',
        }));
      },
    }],
  });

  const mod = { exports: {} as Record<string, any> };
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, mod, mod.exports);
  const { CommandPalette, registerCommands } = mod.exports;

  let workspaceReady = false;
  const unregister = registerCommands([
    {
      id: 'test.dynamic-cmd',
      title: 'Dynamic Workspace Action',
      group: '文库',
      isAvailable: () => workspaceReady,
      run: () => {},
    },
  ]);

  const view = await mountElement(React.createElement(CommandPalette, { open: false, onClose: () => {} }));
  try {
    // Flip predicate while palette is closed (no registerCommands call -> revision unchanged).
    workspaceReady = true;
    await view.rerender(React.createElement(CommandPalette, { open: true, onClose: () => {} }));

    const listboxOpen1 = dom.window.document.body.querySelector('#pq-command-listbox');
    assert.ok(listboxOpen1?.textContent?.includes('Dynamic Workspace Action'), 'reopening palette must show newly available command');

    // Close palette, flip predicate back to false, reopen without changing revision.
    await view.rerender(React.createElement(CommandPalette, { open: false, onClose: () => {} }));
    workspaceReady = false;
    await view.rerender(React.createElement(CommandPalette, { open: true, onClose: () => {} }));

    const listboxOpen2 = dom.window.document.body.querySelector('#pq-command-listbox');
    assert.equal(
      listboxOpen2?.textContent?.includes('Dynamic Workspace Action') ?? false,
      false,
      'reopening palette must hide commands whose isAvailable() became false',
    );
  } finally {
    await view.unmount();
    unregister();
  }
});

// ============================================================================
// D-P1-5: backgroundTasks Empty sourceType Completion
// ============================================================================

test('D-P1-5: applyRagIndexBackgroundUpdate finishes cleanly when sourceType is omitted or blank', () => {
  resetBackgroundTasksForTests();
  try {
    const seenStatuses: string[] = [];
    const unsubscribe = subscribeBackgroundTasks(() => {
      for (const task of listBackgroundTasks()) {
        seenStatuses.push(`${task.id}:${task.status}`);
      }
    });

    applyRagIndexBackgroundUpdate({
      documentKey: 'paper-empty-source',
      status: 'pending',
      title: 'Aerodynamics Paper',
      sourceType: '',
    });
    assert.equal(listBackgroundTasks().length, 1);
    assert.equal(listBackgroundTasks()[0]?.status, 'running');

    applyRagIndexBackgroundUpdate({
      documentKey: 'paper-empty-source',
      status: 'ready',
      title: 'Aerodynamics Paper',
    });

    unsubscribe();
    assert.deepEqual(listBackgroundTasks(), [], 'RAG task with empty sourceType must not stall permanently');
    assert.ok(seenStatuses.includes('rag:paper-empty-source:success'), 'RAG task must emit success before removal');
  } finally {
    resetBackgroundTasksForTests();
  }
});
