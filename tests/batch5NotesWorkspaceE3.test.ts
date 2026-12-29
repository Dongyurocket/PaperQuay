import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

import {
  normalizeAnchorSourceTitle,
  slashCommandItems,
} from '../src/features/notes/noteEditorUtils.ts';
import type { LiteraturePaper } from '../src/types/library.ts';
import type { Note, NoteAnchor, NoteFolder } from '../src/types/notes.ts';

test.after(stopEsbuild);

const dom = new JSDOM('<!doctype html><html lang="zh-CN"><body></body></html>', {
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
  'SVGElement',
  'HTMLInputElement',
  'HTMLTableCellElement',
  'ShadowRoot',
  'MutationObserver',
  'DOMParser',
  'CustomEvent',
  'Event',
  'MouseEvent',
  'KeyboardEvent',
  'getComputedStyle',
  'localStorage',
]) {
  Object.defineProperty(globalThis, name, {
    value: (dom.window as unknown as Record<string, unknown>)[name],
    configurable: true,
    writable: true,
  });
}

globalThis.requestAnimationFrame = dom.window.requestAnimationFrame.bind(dom.window);
globalThis.cancelAnimationFrame = dom.window.cancelAnimationFrame.bind(dom.window);
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const require = createRequire(import.meta.url);
const React = require('react') as typeof import('react');
const { act } = React;
const { createRoot } = require('react-dom/client') as typeof import('react-dom/client');

interface TestGlobals {
  __b5ListAllNotes?: (...args: unknown[]) => Promise<Note[]>;
  __b5CreateNote?: (...args: unknown[]) => Promise<Note>;
  __b5UpdateNote?: (...args: unknown[]) => Promise<Note>;
  __b5DeleteNote?: (...args: unknown[]) => Promise<void>;
  __b5ListNoteTags?: () => Promise<Array<{ tag: string; count: number }>>;
  __b5ListPapers?: () => Promise<LiteraturePaper[]>;
  __b5Folders?: NoteFolder[];
  __b5NotesState?: Record<string, unknown>;
  __b5ConfirmCalls?: Array<Record<string, unknown>>;
  __b5ConfirmResult?: boolean;
  __b5LastEditorProps?: Record<string, unknown> | null;
  __b5ContextMenuProps?: Record<string, unknown> | null;
}

const testGlobals = globalThis as unknown as TestGlobals;

function makeNote(overrides: Partial<Note> = {}): Note {
  return {
    id: overrides.id ?? 'note-1',
    paperId: overrides.paperId ?? 'global-notes',
    type: overrides.type ?? 'standalone',
    pageKind: overrides.pageKind ?? null,
    title: overrides.title ?? 'Sample Note',
    content: overrides.content ?? 'Body',
    contentJson: overrides.contentJson ?? {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Body' }] }],
    },
    contentHtml: overrides.contentHtml ?? '<p>Body</p>',
    contentText: overrides.contentText ?? 'Body',
    aiChatMessageIds: overrides.aiChatMessageIds ?? [],
    anchors: overrides.anchors ?? [],
    tags: overrides.tags ?? [],
    color: overrides.color ?? '#fef3c7',
    createdAt: overrides.createdAt ?? 1,
    updatedAt: overrides.updatedAt ?? 10,
    linkedNoteIds: overrides.linkedNoteIds ?? [],
    linkedPaperIds: overrides.linkedPaperIds ?? [],
    folderId: overrides.folderId ?? null,
    wordCount: overrides.wordCount ?? 1,
    isPinned: overrides.isPinned ?? false,
    isFavorite: overrides.isFavorite ?? false,
    ...overrides,
  };
}

function makePaper(id: string, title: string): LiteraturePaper {
  return {
    id,
    title,
    authors: [{ name: 'Alice Smith' }],
    year: '2025',
  } as unknown as LiteraturePaper;
}

async function bundleModule<T = Record<string, unknown>>(
  entryPoint: string,
  mocks: Record<string, string> = {},
): Promise<T> {
  const result = await build({
    entryPoints: [entryPoint],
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
      name: 'batch5-e3-mocks',
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, (args) => (
          mocks[args.path] ? { path: args.path, namespace: 'batch5-mock' } : undefined
        ));
        builder.onLoad({ filter: /.*/, namespace: 'batch5-mock' }, (args) => ({
          contents: mocks[args.path],
          loader: 'js',
        }));
      },
    }],
  });
  const mod = { exports: {} as T };
  new Function('require', 'module', 'exports', result.outputFiles[0].text)(require, mod, mod.exports);
  return mod.exports;
}

const LUCIDE_STUBS = [
  'Bold', 'BookMarked', 'Ellipsis', 'Check', 'ChevronDown', 'ChevronRight', 'Code2', 'Copy', 'FileText',
  'Folder', 'FolderOpen', 'FolderPlus', 'FolderSync', 'Heading1', 'Heading2', 'Highlighter', 'History',
  'ImageIcon', 'Italic', 'Link2', 'List', 'ListChecks', 'ListOrdered', 'Network', 'NotebookText',
  'PanelRightClose', 'PanelRightOpen', 'Pencil', 'Pilcrow', 'Pin', 'Plus', 'Quote', 'Redo2',
  'RefreshCw', 'Search', 'Sigma', 'SquareSigma', 'Star', 'Strikethrough', 'Table2', 'Trash2', 'Undo2', 'X',
  'AlertTriangle', 'CheckCircle2', 'Info', 'Loader2',
].map((icon) => `export const ${icon} = () => null;`).join('\n');

test('E3: Chinese slash searches match all built-in commands including /表格 /公式 /标题 /引用 /待办', () => {
  assert.ok(slashCommandItems('/表格').some((item) => item.id === 'table'));
  assert.ok(slashCommandItems('/公式').some((item) => item.id === 'math'));
  assert.deepEqual(
    slashCommandItems('/标题').map((item) => item.id),
    ['heading-1', 'heading-2', 'heading-3'],
  );
  const quoteIds = slashCommandItems('/引用').map((item) => item.id);
  assert.ok(quoteIds.includes('quote'));
  assert.ok(quoteIds.includes('paper-reference'));
  assert.ok(slashCommandItems('/待办').some((item) => item.id === 'task-list'));
  assert.ok(slashCommandItems('/代码块').some((item) => item.id === 'code-block'));
  assert.ok(slashCommandItems('/无序列表').some((item) => item.id === 'bullet-list'));
  assert.ok(slashCommandItems('/有序列表').some((item) => item.id === 'ordered-list'));
  assert.ok(slashCommandItems('/组件块').some((item) => item.id === 'component'));
  assert.ok(slashCommandItems('/模板').some((item) => item.id === 'template:paper-card'));

  // Residual anchor source title fallback respects explicit locale without breaking default behavior.
  assert.equal(normalizeAnchorSourceTitle('PDF 12', '正文摘录', 'en-US'), 'Paper');
  assert.equal(normalizeAnchorSourceTitle('PDF 12', '正文摘录', 'zh-CN'), '文献');
  assert.equal(normalizeAnchorSourceTitle('', 'Excerpt', 'en-US'), 'Paper');
});

test('E3 + E8: NoteEditorToolbar forwards note.anchors to extractNoteReferences, adds aria-label, closes popovers on outside click / Escape, and guards IME Enter', async () => {
  const { NoteEditorToolbar } = await bundleModule<{
    NoteEditorToolbar: React.ComponentType<Record<string, unknown>>;
  }>('src/features/notes/NoteEditorToolbar.tsx', {
    'lucide-react': LUCIDE_STUBS,
    '@tiptap/react': `export const useEditorState = ({ editor, selector }) => (editor ? selector({ editor }) : null);`,
  });

  const anchor: NoteAnchor = {
    id: 'excerpt-anchor-42',
    paperId: 'paper-anchor-1',
    label: 'P5',
    sourceTitle: 'Anchor Paper',
    excerpt: 'Key result',
    source: 'pdf',
    pageIndex: 4,
    createdAt: 1,
  };
  const papers = [makePaper('paper-anchor-1', 'Anchor Paper Full Title')];

  const insertedNodes: unknown[] = [];
  const docJson = {
    type: 'doc',
    content: [
      {
        type: 'noteAnchorBlock',
        attrs: {
          anchorId: 'excerpt-anchor-42',
          label: 'P5',
          sourceTitle: 'Anchor Paper',
          excerpt: 'Key result',
        },
      },
    ],
  };

  const chain: Record<string, (...args: unknown[]) => unknown> = new Proxy(
    {} as Record<string, (...args: unknown[]) => unknown>,
    {
      get: (_target, prop) => {
        if (prop === 'insertContent') {
          return (content: unknown) => {
            insertedNodes.push(content);
            return chain;
          };
        }
        return () => chain;
      },
    },
  );

  const fakeEditor = {
    isDestroyed: false,
    isActive: () => false,
    can: () => ({ undo: () => true, redo: () => true }),
    chain: () => chain,
    getAttributes: () => ({}),
    getJSON: () => docJson,
    state: {
      selection: { from: 0, to: 0 },
      doc: {
        content: { size: 0 },
        forEach() {},
        nodeAt: () => null,
      },
    },
  };

  let pickerOpen = true;
  let pickerCloseCount = 0;
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true, writable: true });

  const renderToolbar = async () => {
    await act(async () => {
      root.render(React.createElement(NoteEditorToolbar, {
        editor: fakeEditor,
        papers,
        anchors: [anchor],
        citationStyle: 'gbt7714',
        referencePickerOpen: pickerOpen,
        onReferencePickerToggle: () => { pickerOpen = !pickerOpen; },
        onReferencePickerClose: () => {
          pickerCloseCount += 1;
          pickerOpen = false;
        },
      }));
    });
  };

  try {
    await renderToolbar();

    // Every icon-only button in the toolbar must expose an accessible aria-label.
    const iconButtons = [...container.querySelectorAll('button.pq-icon-button')];
    assert.ok(iconButtons.length >= 15, 'expected icon-only toolbar buttons');
    for (const button of iconButtons) {
      assert.ok(
        button.getAttribute('aria-label')?.trim(),
        `icon button missing aria-label: ${button.outerHTML}`,
      );
    }

    // IME composing Enter inside reference search must NOT insert a citation.
    const searchInput = container.querySelector('input[aria-label="搜索文献标题或 ID"]');
    assert.ok(searchInput);
    await act(async () => {
      const imeEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      Object.defineProperty(imeEvent, 'isComposing', { value: true });
      searchInput.dispatchEvent(imeEvent);
    });
    assert.equal(insertedNodes.length, 0, 'IME Enter must not insert a paper reference');

    // Clicking "插入/更新文末参考文献列表" must extract paper-anchor-1 using forwarded anchors!
    const insertListBtn = [...container.querySelectorAll('button')].find((btn) =>
      btn.textContent?.includes('插入/更新文末参考文献列表'),
    );
    assert.ok(insertListBtn);
    await act(async () => {
      insertListBtn.click();
    });
    assert.equal(insertedNodes.length, 1, 'reference list should be inserted from anchor-cited paper');
    const serialized = JSON.stringify(insertedNodes[0]);
    assert.match(serialized, /Anchor Paper Full Title/, 'anchor-cited paper must appear in bibliography');

    // Outside click closes reference picker.
    pickerOpen = true;
    await renderToolbar();
    const beforeOutsideClose = pickerCloseCount;
    await act(async () => {
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    assert.equal(pickerCloseCount, beforeOutsideClose + 1, 'outside click must close reference picker');
    pickerOpen = false;
    await renderToolbar();

    // Template dropdown closes on Escape and outside mousedown.
    const templateBtn = container.querySelector('button[title="插入模板"]') as HTMLButtonElement | null;
    assert.ok(templateBtn);
    await act(async () => templateBtn.click());
    assert.equal(Boolean(container.querySelector('.pq-note-toolbar-menu')), true, 'template menu should open');
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    assert.equal(Boolean(container.querySelector('.pq-note-toolbar-menu')), false, 'Escape must close template menu');

    await act(async () => templateBtn.click());
    assert.equal(Boolean(container.querySelector('.pq-note-toolbar-menu')), true, 'template menu should reopen');
    await act(async () => {
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    assert.equal(Boolean(container.querySelector('.pq-note-toolbar-menu')), false, 'outside click must close template menu');

    // Input menu (Math) closes on Escape and outside click, and blocks IME Enter submission.
    const mathBtn = container.querySelector('button[aria-label="公式"]') as HTMLButtonElement | null;
    assert.ok(mathBtn);
    await act(async () => mathBtn.click());
    assert.equal(Boolean(container.querySelector('form')), true, 'math input popover should open');
    const mathInput = container.querySelector('form input') as HTMLInputElement | null;
    assert.ok(mathInput);
    const imeEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    Object.defineProperty(imeEnter, 'isComposing', { value: true });
    await act(async () => {
      mathInput.dispatchEvent(imeEnter);
    });
    assert.equal(imeEnter.defaultPrevented, true, 'IME Enter inside form input must preventDefault');

    await act(async () => {
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    assert.equal(Boolean(container.querySelector('form')), false, 'outside click must close input menu');
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test('E3: useNotesStore preserves notes on loadNotes failure, sorts pinned above new unpinned notes, ref-counts overlapping saves, and detects own sourceId echoes', async () => {
  const { useNotesStore, NOTES_STORE_SOURCE_ID } = await bundleModule<{
    useNotesStore: {
      getState: () => {
        notes: Note[];
        activeNoteId: string | null;
        saving: boolean;
        savingCount: number;
        error: string;
        sourceId: string;
        isOwnNoteChange: (detail?: { sourceId?: string | null } | null) => boolean;
        loadNotes: () => Promise<void>;
        createWorkspaceNote: (draft?: Partial<Note>, options?: { sourceId?: string }) => Promise<Note>;
        updateWorkspaceNote: (id: string, patch: Partial<Note>, options?: { sourceId?: string }) => Promise<Note>;
      };
      setState: (partial: Record<string, unknown>) => void;
    };
    NOTES_STORE_SOURCE_ID: string;
  }>('src/stores/useNotesStore.ts', {
    '../services/notes': `
      export const listAllNotes = (...args) => globalThis.__b5ListAllNotes(...args);
      export const createNote = (...args) => globalThis.__b5CreateNote(...args);
      export const updateNote = (...args) => globalThis.__b5UpdateNote(...args);
      export const deleteNote = (...args) => globalThis.__b5DeleteNote(...args);
      export const listNoteTags = () => (globalThis.__b5ListNoteTags ? globalThis.__b5ListNoteTags() : Promise.resolve([]));
      export const searchNotes = async () => ({ notes: [], total: 0, retrievalMode: 'keyword' });
    `,
  });

  const pinned = makeNote({ id: 'pinned', title: 'Pinned', isPinned: true, updatedAt: 10 });
  const older = makeNote({ id: 'older', title: 'Older', isPinned: false, updatedAt: 20 });

  useNotesStore.setState({
    notes: [pinned, older],
    activeNoteId: pinned.id,
    saving: false,
    savingCount: 0,
    error: '',
  });

  try {
    // 1. Transient loadNotes failure preserves previous notes and activeNoteId while setting error.
    testGlobals.__b5ListAllNotes = async () => {
      throw new Error('NOTES_LIST_FAILED: temporary I/O hiccup');
    };
    await useNotesStore.getState().loadNotes();
    assert.deepEqual(
      useNotesStore.getState().notes.map((n) => n.id),
      ['pinned', 'older'],
      'transient loadNotes error must not wipe existing notes',
    );
    assert.equal(useNotesStore.getState().activeNoteId, 'pinned');
    assert.equal(useNotesStore.getState().error, 'NOTES_LIST_FAILED');

    // 2. Creating an unpinned note places it BELOW pinned notes (never above).
    const recordedCreateOptions: Array<Record<string, unknown>> = [];
    testGlobals.__b5CreateNote = async (_req, options) => {
      recordedCreateOptions.push((options ?? {}) as Record<string, unknown>);
      return makeNote({ id: 'fresh', title: 'Fresh', isPinned: false, updatedAt: 999 });
    };
    await useNotesStore.getState().createWorkspaceNote({ title: 'Fresh' });
    assert.deepEqual(
      useNotesStore.getState().notes.map((n) => n.id),
      ['pinned', 'fresh', 'older'],
      'newly created unpinned note must stay below pinned notes',
    );
    assert.equal(
      recordedCreateOptions[0]?.sourceId,
      NOTES_STORE_SOURCE_ID,
      'default store mutations must stamp NOTES_STORE_SOURCE_ID',
    );

    // 3. Overlapping saves keep saving === true until ALL finish.
    let resolveFirst!: (note: Note) => void;
    let rejectSecond!: (err: Error) => void;
    let callIdx = 0;
    let sawOwnEchoDuringCustomSource = false;
    testGlobals.__b5UpdateNote = (id, _patch, options) => {
      const opt = (options ?? {}) as { sourceId?: string };
      if (opt.sourceId === 'custom-editor-source') {
        sawOwnEchoDuringCustomSource = useNotesStore.getState().isOwnNoteChange({ sourceId: opt.sourceId });
      }
      callIdx += 1;
      if (callIdx === 1) {
        return new Promise<Note>((resolve) => { resolveFirst = resolve; });
      }
      return new Promise<Note>((_resolve, reject) => { rejectSecond = reject; });
    };

    const p1 = useNotesStore.getState().updateWorkspaceNote('fresh', { title: 'A' }, { sourceId: 'custom-editor-source' });
    const p2 = useNotesStore.getState().updateWorkspaceNote('older', { title: 'B' });
    assert.equal(useNotesStore.getState().savingCount, 2);
    assert.equal(useNotesStore.getState().saving, true);
    assert.equal(sawOwnEchoDuringCustomSource, true, 'in-flight custom sourceId must be recognized as own change');

    resolveFirst(makeNote({ id: 'fresh', title: 'A', isPinned: false, updatedAt: 1000 }));
    await p1;
    assert.equal(useNotesStore.getState().savingCount, 1);
    assert.equal(useNotesStore.getState().saving, true, 'saving must remain true while second save is in-flight');

    rejectSecond(new Error('NOTE_UPDATE_FAILED'));
    await assert.rejects(p2);
    assert.equal(useNotesStore.getState().savingCount, 0);
    assert.equal(useNotesStore.getState().saving, false, 'saving returns to false once all saves settle');

    // 4. Own sourceId echo recognition vs external sourceId.
    assert.equal(useNotesStore.getState().isOwnNoteChange({ sourceId: NOTES_STORE_SOURCE_ID }), true);
    assert.equal(useNotesStore.getState().isOwnNoteChange({ sourceId: 'reader-sidebar' }), false);
    assert.equal(useNotesStore.getState().isOwnNoteChange({ sourceId: undefined }), false);
  } finally {
    delete testGlobals.__b5ListAllNotes;
    delete testGlobals.__b5CreateNote;
    delete testGlobals.__b5UpdateNote;
    delete testGlobals.__b5DeleteNote;
  }
});

test('E3: editor/extensions caps [[ suggestions at 12 on empty query and localizes counts in zh-CN / en-US', async () => {
  const { createNoteEditorExtensions, WIKI_LINK_SUGGESTION_LIMIT } = await bundleModule<{
    createNoteEditorExtensions: (opts: Record<string, unknown>) => Array<{
      name: string;
      options: { items?: (query: string) => Array<{ id: string; label: string; description?: string }> };
    }>;
    WIKI_LINK_SUGGESTION_LIMIT: number;
  }>('src/features/notes/editor/extensions.tsx', {
    'lucide-react': LUCIDE_STUBS,
  });

  assert.equal(WIKI_LINK_SUGGESTION_LIMIT, 12);

  const manyNotes = Array.from({ length: 25 }, (_, index) =>
    makeNote({ id: `n-${index}`, title: `Note ${index}`, contentText: `Snippet ${index}` }),
  );
  const extensions = createNoteEditorExtensions({
    text: { untitled: '未命名笔记', headingPlaceholder: '输入标题...', bodyPlaceholder: '开始写作...' },
    noteId: 'current-note',
    locale: 'zh-CN',
    slashCommandItems: () => [],
    latestCandidatesRef: {
      current: {
        notes: manyNotes,
        tags: [{ tag: 'aerodynamics', count: 7 }],
        papers: [],
      },
    },
    latestAnchorsRef: { current: [] },
    latestCitationStyleRef: { current: 'gbt7714' },
    jumpToAnchorId: () => {},
    setReferencePickerOpen: () => {},
    setPageKind: () => {},
  });

  const wikiExt = extensions.find((ext) => ext.name === 'wikiLink');
  const hashExt = extensions.find((ext) => ext.name === 'hashTag');
  assert.ok(wikiExt?.options.items);
  assert.ok(hashExt?.options.items);

  try {
    document.documentElement.lang = 'zh-CN';
    const zhWikiItems = wikiExt.options.items('');
    assert.equal(zhWikiItems.length, 12, '[[ empty query must be capped at 12 items');
    assert.match(
      zhWikiItems[11]?.description ?? '',
      /共 25 条.*13/,
      'zh-CN wikilink overflow hint should show total and remaining count',
    );
    const zhHashItems = hashExt.options.items('');
    assert.equal(zhHashItems[0]?.description, '共 7 条');

    document.documentElement.lang = 'en-US';
    const enWikiItems = wikiExt.options.items('');
    assert.equal(enWikiItems.length, 12);
    assert.match(
      enWikiItems[11]?.description ?? '',
      /25 notes.*13 more/,
      'en-US wikilink overflow hint should show localized English count',
    );
    const enHashItems = hashExt.options.items('');
    assert.equal(enHashItems[0]?.description, '7 notes');
  } finally {
    document.documentElement.lang = 'zh-CN';
  }
});

test('E3: NoteEditor preserves liveDirty when body edits happen during in-flight save and updates labels/placeholders on locale switch without losing text', async () => {
  const bundle = await build({
    stdin: {
      contents: `
        export { NoteEditor } from './src/features/notes/NoteEditor.tsx';
        export { AppLocaleProvider } from './src/i18n/uiLanguage.tsx';
      `,
      resolveDir: process.cwd(),
      loader: 'ts',
      sourcefile: 'noteEditorBatch5Entry.ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    define: { 'import.meta.url': JSON.stringify(import.meta.url) },
    external: ['react', 'react/*', 'react-dom', 'react-dom/*'],
    loader: { '.css': 'empty' },
    write: false,
    logLevel: 'silent',
    plugins: [{
      name: 'note-editor-confirm-stub',
      setup(builder) {
        builder.onResolve({ filter: /(^|\/)ui\/confirmHost(\.tsx)?$/ }, () => ({
          path: 'confirmHost',
          namespace: 'stub',
        }));
        builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          loader: 'js',
          contents: 'export const confirmAction = async () => true; export const ConfirmHost = () => null;',
        }));
      },
    }],
  });
  const mod = { exports: {} as Record<string, React.ComponentType<Record<string, unknown>>> };
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, mod, mod.exports);
  const { NoteEditor, AppLocaleProvider } = mod.exports;

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true, writable: true });

  let resolveSave: ((note: Note) => void) | null = null;
  const savedPatches: Array<Record<string, unknown>> = [];
  const onUpdate = (_id: string, patch: Record<string, unknown>) => {
    savedPatches.push(patch);
    return new Promise<Note>((resolve) => {
      resolveSave = resolve;
    });
  };

  const baseNote = makeNote({
    id: 'live-dirty-note',
    title: 'Draft Note',
    content: '',
    contentText: '',
    contentHtml: '<p></p>',
    contentJson: { type: 'doc', content: [{ type: 'paragraph' }] },
  });

  const renderWithLocale = async (locale: 'zh-CN' | 'en-US') => {
    document.documentElement.lang = locale;
    await act(async () => {
      root.render(
        React.createElement(
          AppLocaleProvider,
          { value: locale },
          React.createElement(NoteEditor, {
            note: baseNote,
            saving: false,
            onUpdate,
            editorSourceId: 'batch5-live-dirty',
          }),
        ),
      );
    });
  };

  try {
    await renderWithLocale('zh-CN');

    const textbox = container.querySelector('[role="textbox"]') as HTMLElement | null;
    assert.ok(textbox, 'Tiptap textbox must render');
    assert.equal(textbox.getAttribute('aria-label'), '笔记正文');
    const emptyParagraph = textbox.querySelector('p[data-placeholder]');
    assert.equal(emptyParagraph?.getAttribute('data-placeholder'), '开始写作...');

    // Switch locale to en-US on empty editor: aria-label & Placeholder must update!
    await renderWithLocale('en-US');
    assert.equal(textbox.getAttribute('aria-label'), 'Note body');
    assert.equal(
      textbox.querySelector('p[data-placeholder]')?.getAttribute('data-placeholder'),
      'Start writing...',
      'Placeholder decoration must update when locale switches',
    );

    // Type unsaved text in title, then switch locale back to zh-CN: unsaved text must remain intact!
    const titleInput = container.querySelector('input') as HTMLInputElement | null;
    assert.ok(titleInput);
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')?.set?.call(
        titleInput,
        'Unsaved Title Edit',
      );
      titleInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
    await renderWithLocale('zh-CN');
    assert.equal(titleInput.value, 'Unsaved Title Edit', 'locale switch must not lose unsaved title');
    assert.equal(textbox.getAttribute('aria-label'), '笔记正文');

    // Start async save while liveDirty is triggered mid-flight via ProseMirror text update!
    const saveButton = [...container.querySelectorAll('button')].find((btn) =>
      btn.textContent?.includes('保存'),
    ) as HTMLButtonElement | undefined;
    assert.ok(saveButton, 'Save button must be present');
    await act(async () => {
      saveButton.click();
    });
    assert.equal(typeof resolveSave, 'function', 'onUpdate should be pending');

    // While save is in-flight, simulate a live editor mutation before the 120ms throttle fires!
    await act(async () => {
      const p = textbox.querySelector('p');
      assert.ok(p);
      p.textContent = 'Typed while saving';
      // Wait one microtask for MutationObserver -> ProseMirror DOMObserver -> Tiptap onUpdate
      await new Promise((resolve) => setTimeout(resolve, 15));
    });

    // Resolve the first save BEFORE the 120ms snapshot throttle commits!
    await act(async () => {
      resolveSave?.(makeNote({ ...baseNote, title: 'Unsaved Title Edit', updatedAt: 20 }));
    });

    const saveButtonAfter = [...container.querySelectorAll('button')].find((btn) =>
      btn.textContent?.includes('保存'),
    ) as HTMLButtonElement | undefined;
    assert.ok(saveButtonAfter);
    assert.equal(
      saveButtonAfter.disabled,
      false,
      'typing in body during an in-flight save must keep liveDirty/dirty enabled after save resolves',
    );
    assert.equal(saveButtonAfter.className.includes('hidden'), false);
  } finally {
    await act(async () => root.unmount());
    window.localStorage.clear();
    container.remove();
    document.documentElement.lang = 'zh-CN';
  }
});

test('E3 + E8: NotesWorkspace flattens search/tag hits, renders clearable #tag chip, confirms right-click delete, omits nested <main>, refreshes papers on library events, filters own echoes, guards IME folder Enter, and makes outline clickable', async () => {
  const { NotesWorkspace } = await bundleModule<{
    NotesWorkspace: React.ComponentType<{ workspaceActive?: boolean }>;
  }>('src/features/notes/NotesWorkspace.tsx', {
    'lucide-react': LUCIDE_STUBS,
    './NoteEditor': `
      export function NoteEditor(props) {
        globalThis.__b5LastEditorProps = props;
        return null;
      }
    `,
    './NotesGraphView': 'export function NotesGraphView() { return null; }',
    './NotesContextMenu': `
      export function NotesContextMenu(props) {
        globalThis.__b5ContextMenuProps = props;
        return null;
      }
      export const copyTextToClipboard = async () => true;
      export const shouldUseNativeTextContextMenu = () => false;
    `,
    '../../services/library': `
      export const listAllLibraryPapers = () => globalThis.__b5ListPapers();
    `,
    '../../services/notes': `
      export const cancelNotesVaultAutoSync = async () => {};
      export const exportNotes = async () => ({ files: [] });
      export const listUnlinkedMentions = async () => [];
      export const linkMention = async () => { throw new Error('Unexpected mention edit'); };
      export const createNoteFolder = async (req) => ({ id: 'folder-created', name: req.name, parentId: req.parentId ?? null });
      export const deleteNoteFolder = async () => ({ deletedFolderIds: [] });
      export const listNoteFolders = async () => globalThis.__b5Folders ?? [];
      export const renameNoteFolder = async (id, name) => ({ id, name, parentId: null });
      export const getNotesVaultSettings = async () => ({ dir: '', updatedAtMs: 0 });
      export const syncNotesVaultNow = async () => ({});
      export const updateNotesVaultSettings = async () => ({ dir: '', updatedAtMs: 0 });
      export const rebuildNotesIndex = async () => ({ queued: 0 });
      export const getNote = async () => null;
      export const getNotesIndexStatus = async () => ({ pending: 0, running: false, completed: 0, failed: 0, lastError: null });
      export const searchNotes = async () => ({ notes: [], total: 0, retrievalMode: 'keyword' });
      export const listNoteTrash = async () => [];
      export const restoreNote = async (id) => ({ id, title: '', updatedAt: 0 });
      export const purgeNote = async () => ({ purged: true });
      export const emptyNoteTrash = async () => ({ purgedCount: 0 });
      export const listNoteRevisions = async () => [];
      export const restoreNoteRevision = async (noteId) => ({ id: noteId, title: '', updatedAt: 0 });
    `,
    '../../stores/useNotesStore': `
      const getState = () => globalThis.__b5NotesState;
      export const GLOBAL_NOTES_PAPER_ID = 'global-notes';
      export const NOTES_STORE_SOURCE_ID = 'paperquay:notes-store';
      export const useNotesStore = Object.assign(() => getState(), { getState });
    `,
    '../../stores/useTabsStore': `
      const state = { tabs: [], activeTabId: null, openNoteTab() {}, updateNoteTabTitle() {}, setNoteTabExternalUpdate() {}, closeTab() {} };
      export const useTabsStore = Object.assign((selector) => selector(state), { getState: () => state });
    `,
    '../../ui/confirmHost': `
      export const confirmAction = async (options) => {
        (globalThis.__b5ConfirmCalls ??= []).push(options);
        return Boolean(globalThis.__b5ConfirmResult);
      };
    `,
    '../../services/desktop': 'export const revealLocalPath = async () => ({ ok: true }); export const selectDirectory = async () => null;',
    '../reader/readerShared': 'export const loadSettings = () => null;',
    '../../app/settings/useAppSettings': 'export const useAppSettingsSnapshot = () => null;',
  });

  const folderNote = makeNote({
    id: 'nested-hit',
    title: 'Collapsed Folder Hit',
    folderId: 'folder-a',
    tags: ['aero'],
    contentJson: {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Introduction' }] },
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Aerodynamics' }] },
      ],
    },
  });
  testGlobals.__b5Folders = [{ id: 'folder-a', name: 'Rotorcraft', parentId: null, sortOrder: 0, createdAt: 1, updatedAt: 1 }];
  testGlobals.__b5ConfirmCalls = [];
  testGlobals.__b5ConfirmResult = false;
  testGlobals.__b5LastEditorProps = null;
  testGlobals.__b5ContextMenuProps = null;

  let paperFetchCount = 0;
  let currentPapers = [makePaper('p1', 'Initial Paper')];
  testGlobals.__b5ListPapers = async () => {
    paperFetchCount += 1;
    return currentPapers;
  };

  let loadNotesCalls = 0;
  let deletedIds: string[] = [];
  let setTagCalls: Array<string | null> = [];
  const makeState = (overrides: Record<string, unknown> = {}) => ({
    notes: [folderNote],
    tags: [{ tag: 'aero', count: 1 }],
    activeNoteId: folderNote.id,
    search: '',
    tag: null,
    loading: false,
    saving: false,
    error: '',
    isOwnNoteChange: (detail?: { sourceId?: string | null }) => detail?.sourceId === 'paperquay:notes-store',
    setActiveNoteId() {},
    setSearch() {},
    setTag(next: string | null) { setTagCalls.push(next); },
    async loadNotes() { loadNotesCalls += 1; },
    async refreshTags() {},
    async createWorkspaceNote() { return folderNote; },
    async updateWorkspaceNote() { return folderNote; },
    async deleteWorkspaceNote(id: string) { deletedIds.push(id); },
    ...overrides,
  });

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true, writable: true });

  const renderWorkspace = async (stateOverrides: Record<string, unknown> = {}, workspaceActive = true) => {
    testGlobals.__b5NotesState = makeState(stateOverrides);
    await act(async () => {
      root.render(React.createElement(NotesWorkspace, { workspaceActive }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };

  try {
    // 1. Default collapsed tree hides note inside collapsed folder; no nested <main> landmark.
    await renderWorkspace();
    assert.equal(container.querySelectorAll('main').length, 0, 'NotesWorkspace must not render a nested <main>');
    assert.doesNotMatch(container.textContent ?? '', /Collapsed Folder Hit/);

    // 2. Active text search switches to flat matched list so hit inside collapsed folder is immediately visible!
    await renderWorkspace({ search: 'Collapsed' });
    const flatList = container.querySelector('[data-testid="filtered-notes-list"]');
    assert.ok(flatList, 'search must switch sidebar to flat matched list');
    assert.match(flatList.textContent ?? '', /Collapsed Folder Hit/);

    // 3. Active #tag filter shows clickable clear badge and flattens matches.
    setTagCalls = [];
    await renderWorkspace({ tag: 'aero' });
    const tagChip = container.querySelector('[data-testid="active-tag-filter"] button') as HTMLButtonElement | null;
    assert.ok(tagChip, 'active #tag filter badge must render');
    assert.match(tagChip.textContent ?? '', /#aero/);
    await act(async () => tagChip.click());
    assert.deepEqual(setTagCalls, [null], 'clicking active #tag badge must clear tag filter');

    // 4. Right-click delete routes through confirmAction (cancel prevents delete; confirm executes delete).
    const flatNoteArticle = container.querySelector('[data-testid="filtered-notes-list"] article');
    assert.ok(flatNoteArticle);
    await act(async () => {
      flatNoteArticle.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 20, clientY: 20 }));
    });
    const entries = (testGlobals.__b5ContextMenuProps?.entries ?? []) as Array<{ id?: string; onSelect?: () => void }>;
    const deleteEntry = entries.find((entry) => entry.id === 'delete-note');
    assert.ok(deleteEntry?.onSelect);

    testGlobals.__b5ConfirmResult = false;
    deletedIds = [];
    await act(async () => {
      deleteEntry.onSelect?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(testGlobals.__b5ConfirmCalls?.length, 1, 'right-click delete must invoke confirmAction');
    assert.deepEqual(deletedIds, [], 'canceling confirmation must not delete note');

    testGlobals.__b5ConfirmResult = true;
    await act(async () => {
      deleteEntry.onSelect?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.deepEqual(deletedIds, ['nested-hit'], 'confirming dialog must delete note');

    // 5. Library change events refresh papers instead of fetching only once on first activation.
    const initialFetches = paperFetchCount;
    assert.ok(initialFetches >= 1);
    currentPapers = [makePaper('p1', 'Initial Paper'), makePaper('p2', 'Newly Added Paper')];
    await act(async () => {
      window.dispatchEvent(new CustomEvent('paperquay:native-paper-updated', { detail: { paper: currentPapers[1] } }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(paperFetchCount, initialFetches + 1, 'NATIVE_PAPER_UPDATED_EVENT must refresh papers');
    assert.equal((testGlobals.__b5LastEditorProps?.papers as LiteraturePaper[])?.length, 2);

    await act(async () => {
      window.dispatchEvent(new CustomEvent('paperquay:external-library-write', { detail: { scope: 'library' } }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(paperFetchCount, initialFetches + 2, 'EXTERNAL_LIBRARY_WRITE_EVENT must refresh papers');

    // 6. Own NOTE_CHANGED_EVENT echo is ignored; external NOTE_CHANGED_EVENT triggers loadNotes.
    const callsBeforeEcho = loadNotesCalls;
    await act(async () => {
      window.dispatchEvent(new CustomEvent('paperquay:note-changed', {
        detail: { action: 'updated', noteId: folderNote.id, sourceId: 'paperquay:notes-workspace-editor' },
      }));
      window.dispatchEvent(new CustomEvent('paperquay:note-changed', {
        detail: { action: 'updated', noteId: folderNote.id, sourceId: 'paperquay:notes-store' },
      }));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assert.equal(loadNotesCalls, callsBeforeEcho, 'own sourceId echo must not trigger redundant loadNotes');

    await act(async () => {
      window.dispatchEvent(new CustomEvent('paperquay:note-changed', {
        detail: { action: 'updated', noteId: folderNote.id, sourceId: 'reader-sidebar' },
      }));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assert.equal(loadNotesCalls, callsBeforeEcho + 1, 'external note change must trigger loadNotes');

    // 7. Outline entries in right panel are clickable buttons that emit pendingHeadingJump to NoteEditor.
    const outlineButton = [...container.querySelectorAll('aside button')].find((btn) =>
      btn.textContent?.trim() === 'Aerodynamics',
    ) as HTMLButtonElement | undefined;
    assert.ok(outlineButton, 'outline heading must render as a clickable button');
    await act(async () => outlineButton.click());
    const jump = testGlobals.__b5LastEditorProps?.pendingHeadingJump as { index?: number; text?: string } | null;
    assert.equal(jump?.index, 1);
    assert.equal(jump?.text, 'Aerodynamics');

    // 8. Inline folder editor guards Enter during IME composition.
    await renderWorkspace({ search: '', tag: null });
    const addFolderBtn = container.querySelector('button[aria-label="新建一级分类"]') as HTMLButtonElement | null;
    assert.ok(addFolderBtn);
    await act(async () => addFolderBtn.click());
    const folderInput = container.querySelector('input[placeholder="分类名称"]') as HTMLInputElement | null;
    assert.ok(folderInput, 'inline folder editor must open');
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')?.set?.call(
        folderInput,
        '测试分类',
      );
      folderInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
    await act(async () => {
      const imeEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      Object.defineProperty(imeEnter, 'isComposing', { value: true });
      folderInput.dispatchEvent(imeEnter);
    });
    assert.ok(
      container.querySelector('input[placeholder="分类名称"]'),
      'IME Enter must not prematurely commit inline folder editor',
    );
  } finally {
    await act(async () => root.unmount());
    container.remove();
    delete testGlobals.__b5Folders;
    delete testGlobals.__b5ListPapers;
    delete testGlobals.__b5NotesState;
    delete testGlobals.__b5ConfirmCalls;
    delete testGlobals.__b5ConfirmResult;
    delete testGlobals.__b5LastEditorProps;
    delete testGlobals.__b5ContextMenuProps;
  }
});

test('E8: NotesGraphView SVG nodes are keyboard-focusable with role="button", aria-label, focus ring, and Enter/Space activation', async () => {
  const { NotesGraphView } = await bundleModule<{
    NotesGraphView: React.ComponentType<{
      notes: Note[];
      folders: NoteFolder[];
      onOpenNote: (id: string) => void;
    }>;
  }>('src/features/notes/NotesGraphView.tsx', {
    '../../stores/useNotesStore': "export const GLOBAL_NOTES_PAPER_ID = 'global-notes';",
  });

  const opened: string[] = [];
  const notes = [
    makeNote({ id: 'g-1', title: 'Tiltrotor Hover' }),
    makeNote({ id: 'g-2', title: 'Aeroacoustics' }),
  ];

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true, writable: true });

  try {
    await act(async () => {
      root.render(React.createElement(NotesGraphView, {
        notes,
        folders: [],
        onOpenNote: (id: string) => opened.push(id),
      }));
    });

    const nodeGroups = [...container.querySelectorAll('svg g[role="button"]')];
    assert.equal(nodeGroups.length, 2, 'each graph node must expose role="button"');
    for (const nodeEl of nodeGroups) {
      assert.equal(nodeEl.getAttribute('tabindex'), '0', 'graph node must be keyboard focusable');
      assert.ok(nodeEl.getAttribute('aria-label')?.trim(), 'graph node must have an aria-label');
    }

    // Focusing a node renders a visible focus ring circle (React delegates onFocus via focusin).
    await act(async () => {
      nodeGroups[0].dispatchEvent(new dom.window.FocusEvent('focusin', { bubbles: true }));
    });
    assert.equal(nodeGroups[0].querySelectorAll('circle').length, 2, 'focused node should render a focus ring circle');

    // Enter activates node 0.
    await act(async () => {
      nodeGroups[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    // Space activates node 1.
    await act(async () => {
      nodeGroups[1].dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
    });
    assert.deepEqual(opened, ['g-1', 'g-2'], 'Enter and Space must open the focused graph node');
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
