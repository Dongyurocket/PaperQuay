import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

import type { Note, NoteFolder } from '../src/types/notes.ts';
import type { NoteChangedEventDetail } from '../src/app/appEvents.ts';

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
  __n5ListAllNotes?: (request?: { search?: string; tag?: string }) => Promise<Note[]>;
  __n5ListNoteTags?: () => Promise<Array<{ tag: string; count: number }>>;
  __n5ListNoteFolders?: () => Promise<NoteFolder[]>;
  __n5WorkspaceState?: Record<string, unknown>;
  __n5WorkspaceFolders?: NoteFolder[];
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
    updatedAt: overrides.updatedAt ?? 100,
    linkedNoteIds: overrides.linkedNoteIds ?? [],
    linkedPaperIds: overrides.linkedPaperIds ?? [],
    folderId: overrides.folderId ?? null,
    wordCount: overrides.wordCount ?? 1,
    isPinned: overrides.isPinned ?? false,
    isFavorite: overrides.isFavorite ?? false,
    ...overrides,
  };
}

function makeFolder(overrides: Partial<NoteFolder> = {}): NoteFolder {
  return {
    id: overrides.id ?? 'folder-1',
    name: overrides.name ?? 'Folder 1',
    parentId: overrides.parentId ?? null,
    sortOrder: overrides.sortOrder ?? 0,
    createdAt: overrides.createdAt ?? 1,
    updatedAt: overrides.updatedAt ?? 1,
  };
}

async function bundleEntry<T = Record<string, unknown>>(
  entry: { entryPoint?: string; stdin?: string; sourcefile?: string },
  mocks: Record<string, string> = {},
): Promise<T> {
  const result = await build({
    ...(entry.entryPoint
      ? { entryPoints: [entry.entryPoint] }
      : {
          stdin: {
            contents: entry.stdin ?? '',
            resolveDir: process.cwd(),
            loader: 'tsx',
            sourcefile: entry.sourcefile ?? 'n5Entry.tsx',
          },
        }),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    external: ['react', 'react/*', 'react-dom', 'react-dom/*'],
    define: { 'import.meta.url': JSON.stringify(import.meta.url) },
    loader: { '.css': 'empty' },
    write: false,
    logLevel: 'silent',
    plugins: [
      {
        name: 'n5-mocks',
        setup(builder) {
          builder.onResolve({ filter: /.*/ }, (args) =>
            mocks[args.path] ? { path: args.path, namespace: 'n5-mock' } : undefined,
          );
          builder.onLoad({ filter: /.*/, namespace: 'n5-mock' }, (args) => ({
            contents: mocks[args.path],
            loader: 'js',
          }));
        },
      },
    ],
  });
  const mod = { exports: {} as T };
  new Function('require', 'module', 'exports', result.outputFiles[0].text)(require, mod, mod.exports);
  return mod.exports;
}

const LUCIDE_STUBS = [
  'AlertTriangle', 'CheckCircle2', 'Info', 'Loader2',
  'Check', 'ChevronDown', 'ChevronRight', 'Copy', 'FileText', 'Folder', 'FolderOpen',
  'FolderPlus', 'FolderSync', 'Network', 'NotebookText', 'PanelRightClose', 'PanelRightOpen',
  'Pencil', 'Pin', 'Plus', 'RefreshCw', 'Search', 'Star', 'Trash2', 'X',
].map((icon) => `export const ${icon} = () => null;`).join('\n');

async function flushAsync(ms = 20) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

function createMockDataTransfer(options: { domStringListTypes?: boolean } = {}) {
  const store = new Map<string, string>();
  const makeTypes = () => {
    const keys = [...store.keys()];
    if (options.domStringListTypes) {
      return {
        length: keys.length,
        contains: (value: string) => keys.includes(value),
        item: (index: number) => keys[index] ?? null,
        [Symbol.iterator]: function* () {
          yield* keys;
        },
      };
    }
    return keys;
  };
  return {
    effectAllowed: 'none',
    dropEffect: 'none',
    setData(type: string, value: string) {
      store.set(type, value);
    },
    getData(type: string) {
      return store.get(type) ?? '';
    },
    get types() {
      return makeTypes();
    },
  };
}

function dispatchDragEvent(
  target: Element,
  type: 'dragstart' | 'dragover' | 'dragleave' | 'drop' | 'dragend',
  dataTransfer?: ReturnType<typeof createMockDataTransfer>,
) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  if (dataTransfer) {
    Object.defineProperty(event, 'dataTransfer', { value: dataTransfer, configurable: true });
  }
  target.dispatchEvent(event);
  return event;
}

test('N5 structure: App mounts useExternalNoteSyncBridge unconditionally and NotesWorkspace drops dead EXTERNAL_NOTES_WRITE listener', () => {
  const appSource = readFileSync(path.join(process.cwd(), 'src/app/App.tsx'), 'utf8');
  const workspaceSource = readFileSync(path.join(process.cwd(), 'src/features/notes/NotesWorkspace.tsx'), 'utf8');

  assert.match(appSource, /useExternalNoteSyncBridge\(\)/, 'App must mount useExternalNoteSyncBridge at top level');
  const bridgeIdx = appSource.indexOf('useExternalNoteSyncBridge()');
  const lazyIdx = appSource.indexOf('<LazyNotesWorkspace');
  assert.ok(bridgeIdx !== -1 && bridgeIdx < lazyIdx, 'bridge hook must be mounted unconditionally before lazy workspace render');

  assert.equal(
    workspaceSource.includes('EXTERNAL_NOTES_WRITE'),
    false,
    'NotesWorkspace must not keep the broken duplicate EXTERNAL_NOTES_WRITE listener',
  );
});

test('N5 external sync: snapshots BEFORE loadNotes(), diffs updated/created/deleted notes accurately, and avoids false positives on unchanged notes', async () => {
  const mod = await bundleEntry<{
    useExternalNoteSyncBridge: () => void;
    useNotesStore: {
      getState: () => {
        notes: Note[];
        search: string;
        tag: string | null;
        error: string;
        loadNotes: () => Promise<void>;
      };
      setState: (partial: Record<string, unknown>) => void;
    };
    useReaderNotesStore: {
      getState: () => { notes: Note[]; activeNoteId: string | null };
      setState: (partial: Record<string, unknown>) => void;
    };
    useTabsStore: {
      getState: () => { tabs: Array<{ id: string; type: string; noteId?: string }>; openNoteTab: (id: string, title: string) => void };
      setState: (partial: Record<string, unknown>) => void;
    };
    EXTERNAL_NOTES_WRITE_EVENT: string;
    NOTE_CHANGED_EVENT: string;
    EXTERNAL_NOTE_WRITE_SOURCE_ID: string;
    EXTERNAL_NOTE_FOLDERS_EVENT_ID: string;
  }>(
    {
      stdin: `
        export {
          useExternalNoteSyncBridge,
          EXTERNAL_NOTE_WRITE_SOURCE_ID,
          EXTERNAL_NOTE_FOLDERS_EVENT_ID,
        } from './src/features/notes/useExternalNoteSyncBridge.ts';
        export { useNotesStore } from './src/stores/useNotesStore.ts';
        export { useReaderNotesStore } from './src/stores/useReaderNotesStore.ts';
        export { useTabsStore } from './src/stores/useTabsStore.ts';
        export { EXTERNAL_NOTES_WRITE_EVENT } from './src/services/externalWrite.ts';
        export { NOTE_CHANGED_EVENT } from './src/app/appEvents.ts';
      `,
      sourcefile: 'n5BridgeEntry.ts',
    },
    {
      '../services/notes': `
        export const searchNotes = async ({ query }) => ({ notes: await globalThis.__n5ListAllNotes({ search: query }) });
        export const listAllNotes = (req) => globalThis.__n5ListAllNotes(req);
        export const listNoteTags = () => globalThis.__n5ListNoteTags();
        export const listNoteFolders = () => globalThis.__n5ListNoteFolders();
        export const createNote = async () => { throw new Error('unused'); };
        export const updateNote = async () => { throw new Error('unused'); };
        export const deleteNote = async () => { throw new Error('unused'); };
      `,
      '../../services/notes': `
        export const listAllNotes = (req) => globalThis.__n5ListAllNotes(req);
        export const listNoteTags = () => globalThis.__n5ListNoteTags();
        export const listNoteFolders = () => globalThis.__n5ListNoteFolders();
      `,
    },
  );

  const noteA1 = makeNote({ id: 'note-a', title: 'A v1', updatedAt: 100 });
  const noteB1 = makeNote({ id: 'note-b', title: 'B v1', updatedAt: 100 });
  const noteDel = makeNote({ id: 'note-del', title: 'To Delete', updatedAt: 100 });

  const noteA2 = makeNote({ id: 'note-a', title: 'A v2 from MCP', updatedAt: 200 });
  const noteCreated = makeNote({ id: 'note-new', title: 'Created by MCP', updatedAt: 200 });

  let dbNotes = [noteA2, noteB1, noteCreated];
  const dbFolders = [makeFolder({ id: 'f1', name: 'MCP Folder', updatedAt: 10 })];

  testGlobals.__n5ListAllNotes = async (req) => {
    if (req?.search) {
      return dbNotes.filter((item) => item.title.includes(req.search ?? ''));
    }
    return [...dbNotes];
  };
  testGlobals.__n5ListNoteTags = async () => [];
  testGlobals.__n5ListNoteFolders = async () => [...dbFolders];

  mod.useNotesStore.setState({
    notes: [noteA1, noteB1, noteDel],
    tags: [],
    activeNoteId: noteA1.id,
    search: '',
    tag: null,
    loading: false,
    savingCount: 0,
    saving: false,
    error: '',
  });
  mod.useReaderNotesStore.setState({ notes: [], activeNoteId: null });
  mod.useTabsStore.setState({
    tabs: [
      { id: 'home', type: 'library', title: 'Home' },
      { id: 'note:note-a', type: 'note', title: 'A v1', noteId: 'note-a' },
      { id: 'note:note-del', type: 'note', title: 'To Delete', noteId: 'note-del' },
    ],
    activeTabId: 'note:note-a',
  });

  const emitted: NoteChangedEventDetail[] = [];
  const onNoteChanged = (event: Event) => {
    emitted.push((event as CustomEvent<NoteChangedEventDetail>).detail);
  };
  window.addEventListener(mod.NOTE_CHANGED_EVENT, onNoteChanged);

  function BridgeHost() {
    mod.useExternalNoteSyncBridge();
    return null;
  }

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(React.createElement(BridgeHost));
    });

    // 1. Trigger external write: loadNotes() mutates useNotesStore in place BEFORE diffing,
    //    so only a pre-fetch snapshot can detect that note-a changed from 100 -> 200.
    window.dispatchEvent(new CustomEvent(mod.EXTERNAL_NOTES_WRITE_EVENT, { detail: { scope: 'notes', revision: 1 } }));
    await flushAsync();

    const noteEvents = emitted.filter((item) => !item.noteId.startsWith('folder:'));
    assert.deepEqual(
      noteEvents.map((item) => ({ action: item.action, noteId: item.noteId, sourceId: item.sourceId })),
      [
        { action: 'updated', noteId: 'note-a', sourceId: mod.EXTERNAL_NOTE_WRITE_SOURCE_ID },
        { action: 'created', noteId: 'note-new', sourceId: mod.EXTERNAL_NOTE_WRITE_SOURCE_ID },
        { action: 'deleted', noteId: 'note-del', sourceId: mod.EXTERNAL_NOTE_WRITE_SOURCE_ID },
      ],
      'must emit updated for note-a, created for note-new, deleted for note-del, and nothing for unchanged note-b',
    );
    assert.equal((noteEvents[0].note as Note)?.updatedAt, 200);
    assert.equal(
      mod.useTabsStore.getState().tabs.some((tab) => tab.id === 'note:note-del'),
      false,
      'externally deleted note tab must be closed',
    );
    assert.ok(
      emitted.some((item) => item.noteId === mod.EXTERNAL_NOTE_FOLDERS_EVENT_ID),
      'initial external sync should emit folder refresh signal',
    );

    // 2. Second external write with NO note/folder version change must emit ZERO events.
    emitted.length = 0;
    window.dispatchEvent(new CustomEvent(mod.EXTERNAL_NOTES_WRITE_EVENT, { detail: { scope: 'notes', revision: 2 } }));
    await flushAsync();
    assert.deepEqual(emitted, [], 'unchanged external write must not emit duplicate events');

    // 3. Active workspace search filter hides note-b from useNotesStore.notes, yet MCP updates note-b:
    //    unfiltered fetch must detect note-b update without falsely deleting filtered-out notes.
    mod.useNotesStore.setState({ search: 'A v2', notes: [noteA2] });
    const noteB2 = makeNote({ id: 'note-b', title: 'B v2 hidden by filter', updatedAt: 300 });
    dbNotes = [noteA2, noteB2, noteCreated];
    emitted.length = 0;

    window.dispatchEvent(new CustomEvent(mod.EXTERNAL_NOTES_WRITE_EVENT, { detail: { scope: 'notes', revision: 3 } }));
    await flushAsync();

    assert.deepEqual(
      emitted.map((item) => ({ action: item.action, noteId: item.noteId })),
      [{ action: 'updated', noteId: 'note-b' }],
      'filtered workspace must still diff unfiltered notes accurately and not falsely delete hidden notes',
    );
  } finally {
    window.removeEventListener(mod.NOTE_CHANGED_EVENT, onNoteChanged);
    await act(async () => root.unmount());
    container.remove();
    delete testGlobals.__n5ListAllNotes;
    delete testGlobals.__n5ListNoteTags;
    delete testGlobals.__n5ListNoteFolders;
  }
});

test('N5 external sync: updates reader sidebar notes via useReaderNotes even when NotesWorkspace is NEVER mounted (warm reader + true cold start)', async () => {
  const mod = await bundleEntry<{
    useExternalNoteSyncBridge: () => void;
    useReaderNotes: (state: Record<string, unknown>, documentApi: Record<string, unknown>) => unknown;
    useNotesStore: {
      getState: () => { notes: Note[] };
      setState: (partial: Record<string, unknown>) => void;
    };
    useReaderNotesStore: {
      getState: () => {
        notes: Note[];
        activeNoteId: string | null;
        setNotes: (value: Note[] | ((current: Note[]) => Note[])) => void;
        setActiveNoteId: (value: string | null | ((current: string | null) => string | null)) => void;
        setNotesLoading: (value: boolean) => void;
        setNotesSaving: (value: boolean) => void;
        setNotesError: (value: string) => void;
      };
      setState: (partial: Record<string, unknown>) => void;
    };
    EXTERNAL_NOTES_WRITE_EVENT: string;
    NOTE_CHANGED_EVENT: string;
    EXTERNAL_NOTE_SYNC_EVENT_ID: string;
  }>(
    {
      stdin: `
        export {
          useExternalNoteSyncBridge,
          EXTERNAL_NOTE_SYNC_EVENT_ID,
        } from './src/features/notes/useExternalNoteSyncBridge.ts';
        export { useReaderNotes } from './src/features/reader/hooks/useReaderNotes.ts';
        export { useNotesStore } from './src/stores/useNotesStore.ts';
        export { useReaderNotesStore } from './src/stores/useReaderNotesStore.ts';
        export { EXTERNAL_NOTES_WRITE_EVENT } from './src/services/externalWrite.ts';
        export { NOTE_CHANGED_EVENT } from './src/app/appEvents.ts';
      `,
      sourcefile: 'n5ReaderSyncEntry.ts',
    },
    {
      '../services/notes': `
        export const searchNotes = async ({ query }) => ({ notes: await globalThis.__n5ListAllNotes({ search: query }) });
        export const listAllNotes = (req) => globalThis.__n5ListAllNotes(req);
        export const listNoteTags = () => globalThis.__n5ListNoteTags();
        export const listNoteFolders = () => globalThis.__n5ListNoteFolders();
        export const createNote = async () => { throw new Error('unused'); };
        export const updateNote = async () => { throw new Error('unused'); };
        export const deleteNote = async () => { throw new Error('unused'); };
      `,
      '../../services/notes': `
        export const listAllNotes = (req) => globalThis.__n5ListAllNotes(req);
        export const listNoteTags = () => globalThis.__n5ListNoteTags();
        export const listNoteFolders = () => globalThis.__n5ListNoteFolders();
      `,
      '../../../services/notes': `
        export const listAllNotes = (req) => globalThis.__n5ListAllNotes(req);
        export const createNote = async () => { throw new Error('unused'); };
        export const updateNote = async () => { throw new Error('unused'); };
        export const deleteNote = async () => { throw new Error('unused'); };
      `,
      '../../../services/zotero': 'export const listLocalZoteroRelatedNotes = async () => [];',
      '../../../services/noteDistill': 'export const distillExcerpt = async () => ({}); export const reidentifyExcerptImage = async () => ({});',
      '../../pdf/pdfBlockCrop': 'export const getPdfBlockCropDataUrl = async () => null;',
      '../../../services/modelPresets': 'export const loadQaModelPreset = () => null;',
    },
  );

  const noteReaderV1 = makeNote({ id: 'reader-note-1', title: 'Reader Note v1', updatedAt: 100 });
  const noteReaderV2 = makeNote({ id: 'reader-note-1', title: 'Reader Note v2 from MCP', updatedAt: 250 });
  const noteNewMcp = makeNote({ id: 'mcp-note-2', title: 'MCP Note 2', updatedAt: 250 });

  let dbNotes = [noteReaderV1];
  let reloadCalls = 0;
  testGlobals.__n5ListAllNotes = async () => {
    reloadCalls += 1;
    return [...dbNotes];
  };
  testGlobals.__n5ListNoteTags = async () => [];
  testGlobals.__n5ListNoteFolders = async () => [];

  // NotesWorkspace is NEVER mounted: useNotesStore starts completely empty!
  mod.useNotesStore.setState({ notes: [], search: '', tag: null, error: '', activeNoteId: null });
  mod.useReaderNotesStore.setState({ notes: [], activeNoteId: null });

  let latestExternalUpdate: Note | null = null;
  const noop = () => {};

  function ReaderOnlyApp() {
    mod.useExternalNoteSyncBridge();
    const readerState = mod.useReaderNotesStore.getState();
    const [activeId, setActiveId] = React.useState<string | null>(readerState.activeNoteId);
    const [notes, setNotesLocal] = React.useState<Note[]>(readerState.notes);
    const [extUpdate, setExtUpdate] = React.useState<Note | null>(null);
    latestExternalUpdate = extUpdate;

    const syncedSetNotes = React.useCallback((value: Note[] | ((current: Note[]) => Note[])) => {
      mod.useReaderNotesStore.getState().setNotes(value);
      setNotesLocal(mod.useReaderNotesStore.getState().notes);
    }, []);
    const syncedSetActiveId = React.useCallback((value: string | null | ((current: string | null) => string | null)) => {
      mod.useReaderNotesStore.getState().setActiveNoteId(value);
      setActiveId(mod.useReaderNotesStore.getState().activeNoteId);
    }, []);
    const lRef = React.useRef((zh: string) => zh);

    mod.useReaderNotes(
      {
        activeNoteId: activeId,
        currentDocument: { workspaceId: 'paper-1', title: 'Paper 1', source: 'native-library' },
        flatBlocks: [],
        lRef,
        locale: 'zh-CN',
        notes,
        readerNoteEditorSourceId: 'reader-sidebar-tab-1',
        settings: {},
        setActiveNoteId: syncedSetActiveId,
        setNotes: syncedSetNotes,
        setNotesError: noop,
        setNotesLoading: noop,
        setNotesSaving: noop,
        setReaderNoteExternalUpdate: setExtUpdate,
        setSelectedAnnotationId: noop,
        setAssistantActivePanel: noop,
        setStatusMessage: noop,
        setWorkspaceStage: noop,
        setActiveBlockId: noop,
        setHoveredBlockId: noop,
        setPendingBlockAnchorJump: noop,
        setPdfHighlightSignal: noop,
        setActivePdfHighlight: noop,
        setSelectedExcerpt: noop,
        setPendingNoteAnchorInsert: noop,
        setDistillPreview: noop,
        setDistillPreviewAppendTarget: noop,
        setDistillVisionAvailable: noop,
        setDistillVisionBusy: noop,
        setSelectionDistilling: noop,
      },
      {
        activateBlock: noop,
        blockById: new Map(),
        pdfDocumentError: '',
        pdfPageCount: 1,
        resetSelectedExcerptTranslationState: noop,
      },
    );

    return null;
  }

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);

  let firstMounted = true;
  try {
    // Sub-case A: Reader mounts & loads noteReaderV1 into useReaderNotesStore; NotesWorkspace stays unmounted.
    await act(async () => {
      root.render(React.createElement(ReaderOnlyApp));
    });
    await flushAsync();

    assert.equal(mod.useNotesStore.getState().notes.length, 0, 'NotesWorkspace store must still be empty before external write');
    assert.deepEqual(mod.useReaderNotesStore.getState().notes.map((n) => n.id), ['reader-note-1']);
    assert.equal(mod.useReaderNotesStore.getState().activeNoteId, 'reader-note-1');

    // MCP edits reader-note-1 and adds mcp-note-2.
    dbNotes = [noteReaderV2, noteNewMcp];
    window.dispatchEvent(new CustomEvent(mod.EXTERNAL_NOTES_WRITE_EVENT, { detail: { scope: 'notes', revision: 1 } }));
    await flushAsync();

    assert.equal(
      latestExternalUpdate?.id,
      'reader-note-1',
      'reader sidebar active note editor must receive external update notification even when NotesWorkspace is unmounted',
    );
    assert.equal(latestExternalUpdate?.updatedAt, 250);
    assert.ok(
      mod.useReaderNotesStore.getState().notes.some((item) => item.id === 'mcp-note-2'),
      'reader sidebar notes list must receive newly created MCP note',
    );

    // Sub-case B: True cold start where NEITHER useNotesStore NOR useReaderNotesStore has any notes yet,
    // then MCP creates the first note and triggers EXTERNAL_NOTES_WRITE_EVENT.
    firstMounted = false;
    await act(async () => root.unmount());
    mod.useNotesStore.setState({ notes: [], search: '', tag: null, error: '', activeNoteId: null });
    mod.useReaderNotesStore.setState({ notes: [], activeNoteId: null });
    latestExternalUpdate = null;

    dbNotes = [];

    const coldEvents: NoteChangedEventDetail[] = [];
    const onColdEvent = (event: Event) => {
      coldEvents.push((event as CustomEvent<NoteChangedEventDetail>).detail);
    };
    window.addEventListener(mod.NOTE_CHANGED_EVENT, onColdEvent);

    const root2 = createRoot(container);
    try {
      await act(async () => {
        root2.render(React.createElement(ReaderOnlyApp));
      });
      await flushAsync();
      assert.equal(mod.useNotesStore.getState().notes.length, 0);
      assert.equal(mod.useReaderNotesStore.getState().notes.length, 0);

      const coldNote = makeNote({ id: 'cold-note-1', title: 'Cold Start MCP Note', updatedAt: 400 });
      dbNotes = [coldNote];

      const callsBefore = reloadCalls;
      window.dispatchEvent(new CustomEvent(mod.EXTERNAL_NOTES_WRITE_EVENT, { detail: { scope: 'notes', revision: 2 } }));
      await flushAsync();

      assert.ok(
        coldEvents.some((item) => item.noteId === mod.EXTERNAL_NOTE_SYNC_EVENT_ID),
        'cold-start external write must broadcast general sync event',
      );
      assert.ok(reloadCalls > callsBefore, 'reader sidebar must reload notes on cold-start external sync');
      assert.deepEqual(
        mod.useReaderNotesStore.getState().notes.map((n) => n.id),
        ['cold-note-1'],
        'reader sidebar store must populate with MCP notes after cold-start external write',
      );
    } finally {
      window.removeEventListener(mod.NOTE_CHANGED_EVENT, onColdEvent);
      await act(async () => root2.unmount());
    }
  } finally {
    if (firstMounted) await act(async () => root.unmount());
    container.remove();
    delete testGlobals.__n5ListAllNotes;
    delete testGlobals.__n5ListNoteTags;
    delete testGlobals.__n5ListNoteFolders;
  }
});

test('N5 drag-and-drop: dragging a note to a folder and back to Uncategorized updates draggingNoteId, allows dragOver, and calls updateWorkspaceNote', async () => {
  const { NotesWorkspace } = await bundleEntry<{
    NotesWorkspace: React.ComponentType<{ workspaceActive?: boolean }>;
  }>(
    { entryPoint: 'src/features/notes/NotesWorkspace.tsx' },
    {
      'lucide-react': LUCIDE_STUBS,
      './NoteEditor': 'export function NoteEditor() { return null; }',
      './NotesGraphView': 'export function NotesGraphView() { return null; }',
      './NotesContextMenu': `
        export function NotesContextMenu() { return null; }
        export const copyTextToClipboard = async () => true;
        export const shouldUseNativeTextContextMenu = () => false;
      `,
      '../../services/library': 'export const listAllLibraryPapers = async () => [];',
      '../../services/notes': `
        export const listNoteTrash = async () => [];
        export const restoreNote = async () => {};
        export const emptyNoteTrash = async () => {};
        export const purgeNote = async () => {};
        export const listNoteRevisions = async () => [];
        export const restoreNoteRevision = async () => {};
        export const getNote = async () => null;
        export const cancelNotesVaultAutoSync = async () => {};
        export const exportNotes = async () => ({ files: [] });
        export const listUnlinkedMentions = async () => [];
        export const linkMention = async () => { throw new Error('Unexpected mention edit'); };
        export const createNoteFolder = async (req) => ({ id: 'folder-created', name: req.name, parentId: req.parentId ?? null, sortOrder: 0, createdAt: 1, updatedAt: 1 });
        export const deleteNoteFolder = async () => ({ deletedFolderIds: [] });
        export const listNoteFolders = async () => globalThis.__n5WorkspaceFolders ?? [];
        export const renameNoteFolder = async (id, name) => ({ id, name, parentId: null, sortOrder: 0, createdAt: 1, updatedAt: 1 });
        export const getNotesVaultSettings = async () => ({ dir: '', updatedAtMs: 0 });
        export const syncNotesVaultNow = async () => ({});
        export const updateNotesVaultSettings = async () => ({ dir: '', updatedAtMs: 0 });
        export const rebuildNotesIndex = async () => ({ queued: 0 });
        export const getNotesIndexStatus = async () => ({ pending: 0, running: false, completed: 0, failed: 0, lastError: null });
      `,
      '../../stores/useNotesStore': `
        const getState = () => globalThis.__n5WorkspaceState;
        export const GLOBAL_NOTES_PAPER_ID = 'global-notes';
        export const NOTES_STORE_SOURCE_ID = 'paperquay:notes-store';
        export const useNotesStore = Object.assign(() => getState(), { getState });
      `,
      '../../stores/useTabsStore': `
        const state = { tabs: [], activeTabId: null, openNoteTab() {}, updateNoteTabTitle() {}, setNoteTabExternalUpdate() {}, closeTab() {} };
        export const useTabsStore = Object.assign((selector) => selector(state), { getState: () => state });
      `,
      '../../ui/confirmHost': 'export const confirmAction = async () => true;',
      '../../services/desktop': 'export const revealLocalPath = async () => ({ ok: true }); export const selectDirectory = async () => null;',
      '../reader/readerShared': 'export const loadSettings = () => null;',
      '../../app/settings/useAppSettings': 'export const useAppSettingsSnapshot = () => null;',
    },
  );

  const folderTarget = makeFolder({ id: 'folder-target', name: 'Target Folder' });
  const folderSource = makeFolder({ id: 'folder-source', name: 'Source Folder' });
  const noteUncat = makeNote({ id: 'note-uncat', title: 'Loose Note', folderId: null });
  const noteInFolder = makeNote({ id: 'note-in-folder', title: 'Filed Note', folderId: 'folder-source' });

  testGlobals.__n5WorkspaceFolders = [folderTarget, folderSource];

  const moveCalls: Array<{ noteId: string; patch: Record<string, unknown> }> = [];
  testGlobals.__n5WorkspaceState = {
    notes: [noteUncat, noteInFolder],
    tags: [],
    activeNoteId: noteUncat.id,
    search: '',
    tag: null,
    loading: false,
    saving: false,
    error: '',
    isOwnNoteChange: () => false,
    setActiveNoteId() {},
    setSearch() {},
    setTag() {},
    async loadNotes() {},
    async refreshTags() {},
    async createWorkspaceNote() { return noteUncat; },
    async updateWorkspaceNote(noteId: string, patch: Record<string, unknown>) {
      moveCalls.push({ noteId, patch });
      return makeNote({ id: noteId, ...(patch as Partial<Note>) });
    },
    async deleteWorkspaceNote() {},
  };

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(React.createElement(NotesWorkspace, { workspaceActive: true }));
    });
    await flushAsync();

    // Expand Uncategorized and Source Folder so both draggable note articles are rendered.
    const expandUncatBtn = container.querySelector('button[aria-label="展开未分类"]') as HTMLButtonElement | null;
    assert.ok(expandUncatBtn, 'expand uncategorized button must render');
    await act(async () => expandUncatBtn.click());

    const expandSourceBtn = [...container.querySelectorAll('button[aria-label="展开分类"]')].find((btn) =>
      btn.parentElement?.textContent?.includes('Source Folder'),
    ) as HTMLButtonElement | undefined;
    assert.ok(expandSourceBtn, 'expand Source Folder button must render');
    await act(async () => expandSourceBtn.click());

    const articles = [...container.querySelectorAll('article[draggable="true"]')];
    const looseArticle = articles.find((el) => el.textContent?.includes('Loose Note'));
    const filedArticle = articles.find((el) => el.textContent?.includes('Filed Note'));
    assert.ok(looseArticle, 'Loose Note draggable item must render');
    assert.ok(filedArticle, 'Filed Note draggable item must render');

    const targetFolderButton = [...container.querySelectorAll('button')].find((btn) =>
      btn.textContent?.includes('Target Folder'),
    ) as HTMLButtonElement | undefined;
    const uncategorizedButton = [...container.querySelectorAll('button')].find((btn) =>
      btn.textContent?.includes('未分类'),
    ) as HTMLButtonElement | undefined;
    assert.ok(targetFolderButton, 'Target Folder drop target must render');
    assert.ok(uncategorizedButton, 'Uncategorized drop target must render');

    // 1. Drag Loose Note -> Target Folder (standard dataTransfer flow).
    const dt1 = createMockDataTransfer();
    await act(async () => {
      dispatchDragEvent(looseArticle, 'dragstart', dt1);
    });
    assert.equal(
      looseArticle.getAttribute('data-dragging'),
      'true',
      'handleNoteDragStart must set draggingNoteId so data-dragging becomes true',
    );
    assert.equal(dt1.getData('application/x-paperquay-note-id'), 'note-uncat');

    let dragOverEvent!: Event;
    await act(async () => {
      dragOverEvent = dispatchDragEvent(targetFolderButton, 'dragover', dt1);
    });
    assert.equal(dragOverEvent.defaultPrevented, true, 'folder dragOver must call preventDefault to allow drop');
    assert.equal(dt1.dropEffect, 'move');

    await act(async () => {
      dispatchDragEvent(targetFolderButton, 'drop', dt1);
    });
    assert.equal(looseArticle.getAttribute('data-dragging'), 'false', 'drop must reset draggingNoteId');
    assert.deepEqual(moveCalls, [{ noteId: 'note-uncat', patch: { folderId: 'folder-target' } }]);

    // 2. Drag Filed Note -> Uncategorized (DOMStringList types + draggingNoteId fallback when getData is empty).
    moveCalls.length = 0;
    const dt2 = createMockDataTransfer({ domStringListTypes: true });
    await act(async () => {
      dispatchDragEvent(filedArticle, 'dragstart', dt2);
    });
    assert.equal(filedArticle.getAttribute('data-dragging'), 'true');

    let uncatDragOver!: Event;
    await act(async () => {
      uncatDragOver = dispatchDragEvent(uncategorizedButton, 'dragover', dt2);
    });
    assert.equal(uncatDragOver.defaultPrevented, true, 'uncategorized dragOver must allow drop');
    assert.equal(dt2.dropEffect, 'move');

    // Drop with empty dataTransfer.getData to verify draggingNoteId fallback works cleanly.
    const emptyDt = createMockDataTransfer();
    await act(async () => {
      dispatchDragEvent(uncategorizedButton, 'drop', emptyDt);
    });
    assert.equal(filedArticle.getAttribute('data-dragging'), 'false');
    assert.deepEqual(moveCalls, [{ noteId: 'note-in-folder', patch: { folderId: null } }]);

    // 3. DragOver accepted via MIME type alone even if draggingNoteId state is null (e.g. DOMStringList.contains).
    const mimeOnlyDt = createMockDataTransfer({ domStringListTypes: true });
    mimeOnlyDt.setData('application/x-paperquay-note-id', 'note-uncat');
    let mimeDragOver!: Event;
    await act(async () => {
      mimeDragOver = dispatchDragEvent(targetFolderButton, 'dragover', mimeOnlyDt);
    });
    assert.equal(
      mimeDragOver.defaultPrevented,
      true,
      'folder dragOver must accept NOTE_DRAG_MIME even when draggingNoteId is null',
    );
  } finally {
    await act(async () => root.unmount());
    container.remove();
    delete testGlobals.__n5WorkspaceState;
    delete testGlobals.__n5WorkspaceFolders;
  }
});
