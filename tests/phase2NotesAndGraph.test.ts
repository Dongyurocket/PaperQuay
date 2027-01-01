import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

import { EXTERNAL_NOTES_WRITE_EVENT } from '../src/services/externalWrite.ts';
import { NOTE_CHANGED_EVENT, OPEN_GRAPH_FOCUS_EVENT } from '../src/app/appEvents.ts';
import { attachGraphEvents, isEditableEventTarget } from '../src/features/graph/graphEvents.ts';
import type { KnowledgeGraphEdge, KnowledgeGraphNode, KnowledgeGraphSnapshot } from '../src/types/knowledgeGraph.ts';
import type { Note, NoteFolder } from '../src/types/notes.ts';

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
  'HTMLTextAreaElement',
  'HTMLSelectElement',
  'HTMLButtonElement',
  'HTMLTableCellElement',
  'ShadowRoot',
  'MutationObserver',
  'DOMParser',
  'CustomEvent',
  'Event',
  'MouseEvent',
  'PointerEvent',
  'KeyboardEvent',
  'getComputedStyle',
  'localStorage',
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

globalThis.requestAnimationFrame = dom.window.requestAnimationFrame.bind(dom.window);
globalThis.cancelAnimationFrame = dom.window.cancelAnimationFrame.bind(dom.window);
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const require = createRequire(import.meta.url);
const React = require('react') as typeof import('react');
const { act } = React;
const { createRoot } = require('react-dom/client') as typeof import('react-dom/client');

interface Phase2Globals {
  __p2ToastErrors?: string[];
  __p2ToastInfo?: string[];
  __p2ConfirmResult?: boolean;
  __p2WorkspaceState?: Record<string, unknown>;
  __p2WorkspaceFolders?: NoteFolder[];
  __p2AllNotes?: Note[];
  __p2LastEditorProps?: Record<string, unknown> | null;
  __p2EditorMountCount?: number;
  __p2VaultSyncCalls?: number;
  __p2CreateFolderError?: Error | null;
  __p2GraphGet?: (req: Record<string, unknown>) => Promise<KnowledgeGraphSnapshot>;
  __p2GraphInspectorProps?: Record<string, unknown> | null;
  __p2GraphSidebarProps?: Record<string, unknown> | null;
}

const g = globalThis as unknown as Phase2Globals;

function makeNote(overrides: Partial<Note> = {}): Note {
  return {
    id: overrides.id ?? 'note-1',
    paperId: overrides.paperId ?? 'global-notes',
    type: overrides.type ?? 'standalone',
    pageKind: overrides.pageKind ?? null,
    title: overrides.title ?? 'Original Title',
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

async function bundleEntry<T = Record<string, unknown>>(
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
      name: 'phase2-mocks',
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, (args) => {
          if (!args.importer) return undefined;
          if (Object.prototype.hasOwnProperty.call(mocks, args.path)) {
            return { path: args.path, namespace: 'phase2-mock' };
          }
          const base = args.path.replace(/\.(?:tsx?|jsx?)$/, '').split('/').at(-1) ?? '';
          if (Object.prototype.hasOwnProperty.call(mocks, base)) {
            return { path: base, namespace: 'phase2-mock' };
          }
          return undefined;
        });
        builder.onLoad({ filter: /.*/, namespace: 'phase2-mock' }, (args) => ({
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

async function flushAsync(ms = 25) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function setInputValue(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')?.set?.call(input, value);
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
}

// ============================================================================
// 1. D-P1-8 & D-P2-5: NoteEditor & externalSync
// ============================================================================

test('D-P1-8 & D-P2-5: metadata-only sidebar updates do not trigger false conflict, listener is not re-attached per keystroke, genuine edits still conflict, manual save error toasts, and active=false blocks Ctrl+S', async () => {
  const { isMetadataOnlyNoteUpdate } = await bundleEntry<{
    isMetadataOnlyNoteUpdate: (params: {
      incomingSignature: string;
      localSignature: string;
      lastSavedSignature: string;
    }) => boolean;
  }>('src/features/notes/editor/externalSync.ts');
  assert.equal(
    isMetadataOnlyNoteUpdate({ incomingSignature: 'saved', localSignature: 'dirty', lastSavedSignature: 'saved' }),
    true,
  );
  assert.equal(
    isMetadataOnlyNoteUpdate({ incomingSignature: 'external', localSignature: 'dirty', lastSavedSignature: 'saved' }),
    false,
  );

  g.__p2ToastErrors = [];
  g.__p2ConfirmResult = false;

  const { NoteEditor } = await bundleEntry<{
    NoteEditor: React.ComponentType<Record<string, unknown>>;
  }>('src/features/notes/NoteEditor.tsx', {
    toast: `
      const fn = (msg) => { (globalThis.__p2ToastInfo ??= []).push(String(msg)); };
      fn.error = (msg) => { (globalThis.__p2ToastErrors ??= []).push(String(msg)); };
      fn.success = () => {};
      fn.info = fn;
      export const toast = fn;
    `,
    confirmHost: `
      export const confirmAction = () => Promise.resolve(globalThis.__p2ConfirmResult !== false);
      export const ConfirmHost = () => null;
    `,
  });

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true, writable: true });
  const externalFlags: Array<{ noteId: string; value: boolean }> = [];
  const updateCalls: Array<{ noteId: string; patch: Record<string, unknown>; options?: Record<string, unknown> }> = [];
  let shouldFailSave = false;

  const onUpdate = async (noteId: string, patch: Record<string, unknown>, options?: Record<string, unknown>) => {
    updateCalls.push({ noteId, patch, options });
    if (shouldFailSave) {
      throw new Error('Disk write failed');
    }
    return makeNote({ id: noteId, title: String(patch.title ?? 'Original Title'), updatedAt: 500 });
  };

  const baseNote = makeNote({ id: 'meta-note', title: 'Original Title', updatedAt: 100, isPinned: false });
  const renderEditor = async (noteProp: Note, extra: Record<string, unknown> = {}) => {
    await act(async () => {
      root.render(React.createElement(NoteEditor, {
        note: noteProp,
        saving: false,
        onUpdate,
        editorSourceId: 'p2-meta-test',
        onExternalUpdateChange: (noteId: string, value: boolean) => externalFlags.push({ noteId, value }),
        ...extra,
      }));
    });
  };

  // Spy on window.addEventListener/removeEventListener for NOTE_CHANGED_EVENT
  const origAdd = window.addEventListener.bind(window);
  const origRemove = window.removeEventListener.bind(window);
  let noteChangedAdds = 0;
  let noteChangedRemoves = 0;
  window.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
    if (type === NOTE_CHANGED_EVENT) noteChangedAdds += 1;
    return origAdd(type, listener, options);
  }) as typeof window.addEventListener;
  window.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
    if (type === NOTE_CHANGED_EVENT) noteChangedRemoves += 1;
    return origRemove(type, listener, options);
  }) as typeof window.removeEventListener;

  try {
    await renderEditor(baseNote);
    const titleInput = container.querySelector('input') as HTMLInputElement;
    assert.ok(titleInput);

    const addsAfterMount = noteChangedAdds;
    const removesAfterMount = noteChangedRemoves;

    // Typing multiple title changes must NOT detach/re-attach NOTE_CHANGED_EVENT listener.
    await setInputValue(titleInput, 'Draft 1');
    await setInputValue(titleInput, 'Draft 12');
    await setInputValue(titleInput, 'Draft 123');
    assert.equal(noteChangedAdds, addsAfterMount, 'typing title must not re-attach NOTE_CHANGED_EVENT listener');
    assert.equal(noteChangedRemoves, removesAfterMount, 'typing title must not detach NOTE_CHANGED_EVENT listener');

    // 1. Metadata-only update via NOTE_CHANGED_EVENT (e.g. sidebar toggles isPinned) must NOT trigger conflict.
    const pinnedMetaUpdate = makeNote({
      ...baseNote,
      isPinned: true,
      folderId: 'folder-9',
      updatedAt: 200,
    });
    await act(async () => {
      window.dispatchEvent(new CustomEvent(NOTE_CHANGED_EVENT, {
        detail: {
          action: 'updated',
          noteId: baseNote.id,
          note: pinnedMetaUpdate,
          updatedAt: 200,
          sourceId: 'paperquay:notes-store',
        },
      }));
    });
    assert.equal(
      externalFlags.some((entry) => entry.value === true),
      false,
      'metadata-only NOTE_CHANGED_EVENT must not set externalUpdateAvailable',
    );
    assert.equal(titleInput.value, 'Draft 123', 'local dirty draft must stay intact');

    // 2. Metadata-only update via React props (e.g. sidebar toggles isFavorite) must NOT trigger conflict.
    const favoriteMetaUpdate = makeNote({
      ...pinnedMetaUpdate,
      isFavorite: true,
      updatedAt: 300,
    });
    await renderEditor(favoriteMetaUpdate);
    assert.equal(
      externalFlags.some((entry) => entry.value === true),
      false,
      'metadata-only React prop update must not set externalUpdateAvailable',
    );
    assert.equal(titleInput.value, 'Draft 123');

    // 3. active={false} disables Ctrl+S shortcut while mounted.
    await renderEditor(favoriteMetaUpdate, { active: false });
    const editorRoot = container.firstElementChild as HTMLElement;
    assert.ok(editorRoot);
    await act(async () => {
      editorRoot.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }));
    });
    assert.equal(updateCalls.length, 0, 'Ctrl+S must be ignored when active=false');

    // 4. D-P2-5: Manual save failure (non-conflict) shows toast.error and sends advanced expectedUpdatedAt=300!
    await renderEditor(favoriteMetaUpdate, { active: true });
    shouldFailSave = true;
    await act(async () => {
      editorRoot.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }));
    });
    await flushAsync();
    assert.equal(updateCalls.length, 1);
    assert.equal(
      updateCalls[0].options?.expectedUpdatedAt,
      300,
      'appliedUpdatedAtRef must have silently advanced through metadata-only updates',
    );
    assert.ok(
      (g.__p2ToastErrors?.length ?? 0) >= 1,
      'manual save non-conflict failure must show toast.error',
    );

    // 5. Genuine external content/title edit MUST still trigger externalUpdateAvailable!
    const genuineExternal = makeNote({
      ...favoriteMetaUpdate,
      title: 'Edited Externally by MCP',
      updatedAt: 400,
    });
    await act(async () => {
      window.dispatchEvent(new CustomEvent(NOTE_CHANGED_EVENT, {
        detail: {
          action: 'updated',
          noteId: baseNote.id,
          note: genuineExternal,
          updatedAt: 400,
          sourceId: 'external-write',
        },
      }));
    });
    assert.equal(
      externalFlags.some((entry) => entry.noteId === baseNote.id && entry.value === true),
      true,
      'genuine external title/content edit must still trigger externalUpdateAvailable',
    );
  } finally {
    window.addEventListener = origAdd;
    window.removeEventListener = origRemove;
    await act(async () => root.unmount());
    window.localStorage.clear();
    container.remove();
    delete g.__p2ToastErrors;
    delete g.__p2ToastInfo;
    delete g.__p2ConfirmResult;
  }
});

// ============================================================================
// 2. D-P1-9 & D-P2-1: NotesWorkspace, App.tsx, TabItem.tsx
// ============================================================================

test('D-P1-9: NotesWorkspace dispatches EXTERNAL_NOTES_WRITE_EVENT on manual vault sync, avoids initial double loadNotes, keeps NoteEditor mounted when toggling graph, supplies unfiltered wiki-link catalog, and toasts folder errors', async (t) => {
  const LUCIDE_STUBS = [
    'AlertTriangle', 'CheckCircle2', 'Info', 'Loader2',
    'Check', 'ChevronDown', 'ChevronRight', 'Copy', 'FileText', 'Folder', 'FolderOpen',
    'FolderPlus', 'FolderSync', 'Network', 'NotebookText', 'PanelRightClose', 'PanelRightOpen',
    'Pencil', 'Pin', 'Plus', 'RefreshCw', 'Search', 'Star', 'Trash2', 'X',
  ].map((icon) => `export const ${icon} = () => null;`).join('\n');

  g.__p2ToastErrors = [];
  g.__p2EditorMountCount = 0;
  g.__p2LastEditorProps = null;
  g.__p2VaultSyncCalls = 0;
  g.__p2CreateFolderError = new Error('Folder already exists');

  const noteMatched = makeNote({ id: 'note-1', title: 'Matched Alpha', tags: ['aero'] });
  const noteHiddenByFilter = makeNote({ id: 'note-2', title: 'Unfiltered Beta Target', tags: ['other'] });
  g.__p2AllNotes = [noteMatched, noteHiddenByFilter];
  g.__p2WorkspaceFolders = [];

  const { NotesWorkspace } = await bundleEntry<{
    NotesWorkspace: React.ComponentType<{ workspaceActive?: boolean }>;
  }>('src/features/notes/NotesWorkspace.tsx', {
    'lucide-react': LUCIDE_STUBS,
    toast: `
      const fn = () => {};
      fn.error = (msg) => { (globalThis.__p2ToastErrors ??= []).push(String(msg)); };
      fn.success = () => {};
      fn.info = () => {};
      export const toast = fn;
    `,
    './NoteEditor': `
      import { useEffect } from 'react';
      export function NoteEditor(props) {
        globalThis.__p2LastEditorProps = props;
        useEffect(() => {
          globalThis.__p2EditorMountCount = (globalThis.__p2EditorMountCount ?? 0) + 1;
        }, []);
        return null;
      }
    `,
    './NotesGraphView': 'export function NotesGraphView() { return null; }',
    './NotesContextMenu': `
      export function NotesContextMenu() { return null; }
      export const copyTextToClipboard = async () => true;
      export const shouldUseNativeTextContextMenu = () => false;
    `,
    '../../services/library': 'export const listAllLibraryPapers = async () => [];',
    '../../services/notes': `
      export const listAllNotes = async () => globalThis.__p2AllNotes ?? [];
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
      export const linkMention = async () => {};
      export const createNoteFolder = async () => {
        if (globalThis.__p2CreateFolderError) throw globalThis.__p2CreateFolderError;
        return { id: 'f-new', name: 'New', parentId: null, sortOrder: 0, createdAt: 1, updatedAt: 1 };
      };
      export const deleteNoteFolder = async () => ({ deletedFolderIds: [] });
      export const listNoteFolders = async () => globalThis.__p2WorkspaceFolders ?? [];
      export const renameNoteFolder = async (id, name) => ({ id, name, parentId: null, sortOrder: 0, createdAt: 1, updatedAt: 1 });
      export const getNotesVaultSettings = async () => ({ dir: '/tmp/vault', updatedAtMs: 1 });
      export const syncNotesVaultNow = async () => {
        globalThis.__p2VaultSyncCalls = (globalThis.__p2VaultSyncCalls ?? 0) + 1;
        return { exported: 0, imported: 1, conflicts: 0 };
      };
      export const updateNotesVaultSettings = async () => ({ dir: '/tmp/vault', updatedAtMs: 2 });
      export const rebuildNotesIndex = async () => ({ queued: 0 });
      export const getNotesIndexStatus = async () => ({ pending: 0, running: false, completed: 0, failed: 0, lastError: null });
    `,
    '../../stores/useNotesStore': `
      const getState = () => globalThis.__p2WorkspaceState;
      export const GLOBAL_NOTES_PAPER_ID = 'global-notes';
      export const NOTES_STORE_SOURCE_ID = 'paperquay:notes-store';
      export const useNotesStore = Object.assign(() => getState(), { getState });
    `,
    '../../stores/useTabsStore': `
      const state = { tabs: [], activeTabId: null, openNoteTab() {}, updateNoteTabTitle() {}, setNoteTabExternalUpdate() {}, closeTab() {} };
      export const useTabsStore = Object.assign((selector) => selector(state), { getState: () => state });
    `,
    confirmHost: 'export const confirmAction = async () => true;',
    '../../services/desktop': 'export const revealLocalPath = async () => ({ ok: true }); export const selectDirectory = async () => null;',
    '../reader/readerShared': 'export const loadSettings = () => null;',
    '../../app/settings/useAppSettings': 'export const useAppSettingsSnapshot = () => null;',
  });

  let loadNotesCalls = 0;
  const makeState = (overrides: Record<string, unknown> = {}) => ({
    notes: [noteMatched, noteHiddenByFilter],
    tags: [{ tag: 'aero', count: 1 }],
    activeNoteId: noteMatched.id,
    search: '',
    pageKind: null,
    tag: null,
    loading: false,
    saving: false,
    error: '',
    isOwnNoteChange: () => false,
    setActiveNoteId() {},
    setSearch() {},
    setPageKind() {},
    setTag() {},
    async loadNotes() { loadNotesCalls += 1; },
    async refreshTags() {},
    async createWorkspaceNote() { throw new Error('Create failed'); },
    async updateWorkspaceNote() { return noteMatched; },
    async deleteWorkspaceNote() {},
    ...overrides,
  });

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true, writable: true });

  let externalNotesWriteDispatches = 0;
  const onExternalNotesWrite = () => { externalNotesWriteDispatches += 1; };
  window.addEventListener(EXTERNAL_NOTES_WRITE_EVENT, onExternalNotesWrite);

  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    // 1. Initial mount must call loadNotes only ONCE (no duplicate 220ms filter effect fire).
    g.__p2WorkspaceState = makeState();
    await act(async () => {
      root.render(React.createElement(NotesWorkspace, { workspaceActive: true }));
    });
    await act(async () => {
      t.mock.timers.tick(500);
    });
    assert.equal(loadNotesCalls, 1, 'initial mount must not double-call loadNotes');

    // 2. Manual vault sync dispatches EXTERNAL_NOTES_WRITE_EVENT and does NOT directly call loadNotes().
    const loadsBeforeSync = loadNotesCalls;
    const syncBtn = container.querySelector('button[aria-label="同步笔记 vault（兼容 Obsidian）"]') as HTMLButtonElement | null;
    assert.ok(syncBtn, 'vault sync button must render');
    await act(async () => {
      syncBtn.click();
    });
    assert.equal(g.__p2VaultSyncCalls, 1);
    assert.equal(externalNotesWriteDispatches, 1, 'manual vault sync must dispatch EXTERNAL_NOTES_WRITE_EVENT');
    assert.equal(loadNotesCalls, loadsBeforeSync, 'manual vault sync must delegate reload to useExternalNoteSyncBridge');

    // 3. Toggling Notes Graph keeps NoteEditor mounted with hidden attribute and active=false!
    assert.equal(g.__p2EditorMountCount, 1);
    assert.equal(g.__p2LastEditorProps?.active, true);
    const graphBtn = container.querySelector('button[aria-label="查看笔记图谱与体检"]') as HTMLButtonElement | null;
    assert.ok(graphBtn);
    await act(async () => graphBtn.click());
    assert.equal(g.__p2EditorMountCount, 1, 'toggling to graph must NOT unmount NoteEditor');
    assert.equal(g.__p2LastEditorProps?.active, false, 'NoteEditor must receive active=false while hidden');
    const hiddenWrapper = container.querySelector('div[hidden]');
    assert.ok(hiddenWrapper, 'NoteEditor wrapper must carry hidden attribute in graph view');

    const backToEditorBtn = container.querySelector('button[aria-label="返回编辑器"]') as HTMLButtonElement | null;
    assert.ok(backToEditorBtn);
    await act(async () => backToEditorBtn.click());
    assert.equal(g.__p2EditorMountCount, 1, 'returning from graph must NOT remount NoteEditor');
    assert.equal(g.__p2LastEditorProps?.active, true);

    // 4. Active sidebar filter still supplies unfiltered note catalog to NoteEditor for [[ autocomplete.
    g.__p2WorkspaceState = makeState({ search: 'Alpha', notes: [noteMatched] });
    await act(async () => {
      root.render(React.createElement(NotesWorkspace, { workspaceActive: true }));
    });
    const editorNotes = (g.__p2LastEditorProps?.notes ?? []) as Note[];
    assert.ok(
      editorNotes.some((item) => item.id === 'note-2' && item.title === 'Unfiltered Beta Target'),
      'unfiltered note catalog must remain available to NoteEditor during active sidebar filter',
    );

    // 5. Folder creation error surfaces via toast.error instead of being swallowed.
    g.__p2WorkspaceState = makeState({ search: '', notes: [noteMatched, noteHiddenByFilter] });
    await act(async () => {
      root.render(React.createElement(NotesWorkspace, { workspaceActive: true }));
    });
    const addFolderBtn = container.querySelector('button[aria-label="新建一级分类"]') as HTMLButtonElement | null;
    assert.ok(addFolderBtn);
    await act(async () => addFolderBtn.click());
    const folderInput = container.querySelector('input[placeholder="分类名称"]') as HTMLInputElement | null;
    assert.ok(folderInput);
    await setInputValue(folderInput, 'Duplicate Folder');
    await act(async () => {
      folderInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    assert.ok(
      (g.__p2ToastErrors?.length ?? 0) >= 1,
      'commitFolderEdit failure must show toast.error',
    );
  } finally {
    window.removeEventListener(EXTERNAL_NOTES_WRITE_EVENT, onExternalNotesWrite);
    await act(async () => root.unmount());
    container.remove();
    delete g.__p2ToastErrors;
    delete g.__p2EditorMountCount;
    delete g.__p2LastEditorProps;
    delete g.__p2VaultSyncCalls;
    delete g.__p2CreateFolderError;
    delete g.__p2WorkspaceState;
    delete g.__p2WorkspaceFolders;
    delete g.__p2AllNotes;
  }
});

test('D-P1-9 & D-P2-1: AppVaultAutoSyncHost uses lRef and dispatches EXTERNAL_NOTES_WRITE_EVENT; handleJumpToReader HOME_TAB_ID flash is removed; TabItem renders GitBranch for graph tabs', async () => {
  const appSource = readFileSync(path.resolve('src/app/App.tsx'), 'utf8');
  assert.match(appSource, /const lRef = useRef\(l\);/);
  assert.match(appSource, /}, \[enabled, intervalMinutes\]\);/);
  assert.match(appSource, /EXTERNAL_NOTES_WRITE_EVENT/);
  assert.equal(appSource.includes('handleJumpToReader'), false, 'unconditional HOME_TAB_ID setTimeout(0) flash must be removed');

  const { default: TabItem } = await bundleEntry<{
    default: React.ComponentType<Record<string, unknown>>;
  }>('src/components/tabs/TabItem.tsx', {
    'lucide-react': `
      import React from 'react';
      export const FileText = () => React.createElement('svg', { 'data-icon': 'FileText' });
      export const GitBranch = () => React.createElement('svg', { 'data-icon': 'GitBranch' });
      export const Library = () => React.createElement('svg', { 'data-icon': 'Library' });
      export const NotebookText = () => React.createElement('svg', { 'data-icon': 'NotebookText' });
      export const X = () => React.createElement('svg', { 'data-icon': 'X' });
    `,
    uiLanguage: `export const useLocaleText = () => (zh) => zh;`,
  });

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true, writable: true });
  const noop = () => {};

  try {
    await act(async () => {
      root.render(React.createElement(TabItem, {
        tab: { id: 'graph', type: 'graph', title: '知识图谱' },
        active: true,
        dragging: false,
        dropPosition: null,
        onSelect: noop,
        onClose: noop,
        onDragStart: noop,
        onDragOver: noop,
        onDragLeave: noop,
        onDrop: noop,
        onDragEnd: noop,
        onContextMenu: noop,
      }));
    });
    assert.ok(
      container.querySelector('svg[data-icon="GitBranch"]'),
      'graph tab must render GitBranch icon instead of FileText',
    );
    assert.equal(container.querySelector('svg[data-icon="FileText"]'), null);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

// ============================================================================
// 3. D-P1-10: graphEvents Escape guard, KnowledgeGraphWorkspace cancelled load
//    & applyFocus uncollapse/select, GraphInspector true count + pagination
// ============================================================================

test('D-P1-10: graphEvents ignores Escape in input/textarea/select/contentEditable or defaultPrevented/IME', () => {
  const input = document.createElement('input');
  const textarea = document.createElement('textarea');
  const select = document.createElement('select');
  const editable = document.createElement('div');
  Object.defineProperty(editable, 'isContentEditable', { value: true, configurable: true });
  const plainDiv = document.createElement('div');
  document.body.append(input, textarea, select, editable, plainDiv);

  assert.equal(isEditableEventTarget(input), true);
  assert.equal(isEditableEventTarget(textarea), true);
  assert.equal(isEditableEventTarget(select), true);
  assert.equal(isEditableEventTarget(editable), true);
  assert.equal(isEditableEventTarget(plainDiv), false);

  let escapeCalls = 0;
  const fakeCy = { on() {} } as unknown as Parameters<typeof attachGraphEvents>[0];
  const workspaceActiveRef = { current: true };
  const detach = attachGraphEvents(fakeCy, {
    container: plainDiv,
    workspaceActiveRef,
    handlersRef: {
      current: {
        onNodeTap() {},
        onEdgeTap() {},
        onBackgroundTap() {},
        onNodeDoubleTap() {},
        onNodeContextMenu() {},
        onHover() {},
        onViewAdjusted() {},
        onZoom() {},
        onDragFree() {},
        onQuickRelationTarget: () => false,
        onEscape: () => { escapeCalls += 1; },
      },
    },
  });

  try {
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    select.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    editable.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));

    const prevented = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    prevented.preventDefault();
    plainDiv.dispatchEvent(prevented);

    const composing = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    Object.defineProperty(composing, 'isComposing', { value: true });
    plainDiv.dispatchEvent(composing);

    assert.equal(escapeCalls, 0, 'Escape inside editable controls, IME, or defaultPrevented must not close inspector');

    plainDiv.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    assert.equal(escapeCalls, 1, 'Escape on non-editable element must still invoke onEscape');
  } finally {
    detach();
    input.remove();
    textarea.remove();
    select.remove();
    editable.remove();
    plainDiv.remove();
  }
});

test('D-P1-10: KnowledgeGraphWorkspace recovers cleanly after cancelled in-flight load and applyFocus uncollapses + auto-selects isolated target node', async () => {
  const LUCIDE_EXPORTS = [
    'AlertTriangle', 'ArrowDownUp', 'BookOpen', 'Check', 'CheckCircle2', 'ChevronDown', 'ChevronRight',
    'CircleAlert', 'Crosshair', 'Download', 'ExternalLink', 'FileJson2', 'FilePlus2',
    'FileText', 'Filter', 'GitBranch', 'HeartPulse', 'Info', 'Layers', 'LayoutGrid',
    'Link2', 'Loader2', 'Maximize2', 'MessageSquare', 'Minus', 'MoreHorizontal',
    'Network', 'Plus', 'RefreshCw', 'Search', 'SlidersHorizontal', 'Sparkles',
    'Square', 'SquareCheck', 'SquareMinus', 'StickyNote', 'Trash2', 'X',
  ].map((name) => `export const ${name} = () => null;`).join('\n');

  const resolvers: Array<(snap: KnowledgeGraphSnapshot) => void> = [];
  const requests: Array<Record<string, unknown>> = [];
  g.__p2GraphGet = (req) => {
    requests.push(req);
    return new Promise<KnowledgeGraphSnapshot>((resolve) => {
      resolvers.push(resolve);
    });
  };
  g.__p2GraphInspectorProps = null;
  g.__p2GraphSidebarProps = null;

  const { default: KnowledgeGraphWorkspace } = await bundleEntry<{
    default: React.ComponentType<{ workspaceActive?: boolean }>;
  }>('src/features/graph/KnowledgeGraphWorkspace.tsx', {
    'lucide-react': LUCIDE_EXPORTS,
    uiLanguage: `
      const localeFn = (zh) => zh;
      export const useAppLocale = () => 'zh-CN';
      export const useLocaleText = () => localeFn;
    `,
    cytoscape: `
      export default function cytoscape() {
        return {
          on() {},
          off() {},
          style() {},
          resize() {},
          destroy() {},
          zoom: () => 1,
          elements: () => ({ removeClass() { return this; }, addClass() { return this; } }),
          $: () => ({ length: 0 }),
          $id: () => ({ empty: () => true }),
        };
      }
    `,
    GraphCanvasController: `
      export class GraphCanvasController {
        static filterSnapshot(snap) { return snap; }
        constructor(cy) { this.cy = cy; }
        syncSnapshot() {}
        setHighlight() {}
        setHealthHighlight() {}
        syncLod() {}
        resize() {}
        select() {}
        clearSelection() {}
        fit() {}
        zoomBy() {}
        rerunLayout() {}
        focusNode() { return true; }
        exportPng() { return null; }
        markAdjusted() {}
        scheduleLabels() {}
        preserveNextRelationView() {}
        dispose() {}
      }
    `,
    GraphSidebar: `
      export const GRAPH_NODE_TYPE_OPTIONS = [
        { type: 'paper', zh: '论文', en: 'Paper' },
        { type: 'note', zh: '笔记', en: 'Note' },
        { type: 'tag', zh: '标签', en: 'Tag' },
        { type: 'category', zh: '分类', en: 'Category' },
        { type: 'reference', zh: '参考文献', en: 'Reference' },
        { type: 'institution', zh: '机构', en: 'Institution' },
      ];
      export const GRAPH_EDGE_TYPE_OPTIONS = [
        { type: 'related_by_embedding', zh: '语义相似', en: 'Semantic' },
        { type: 'paper_cites_paper', zh: '互引', en: 'Citation' },
        { type: 'custom_relation', zh: '自定义', en: 'Custom' },
        { type: 'note_paper', zh: '笔记-文献', en: 'Note-Paper' },
        { type: 'note_link', zh: '双链', en: 'Note link' },
        { type: 'paper_tag', zh: '标签', en: 'Paper tag' },
        { type: 'note_tag', zh: '笔记标签', en: 'Note tag' },
        { type: 'paper_category', zh: '分类', en: 'Category' },
        { type: 'paper_reference', zh: '引文', en: 'Reference' },
        { type: 'co_author', zh: '合著', en: 'Co-author' },
        { type: 'co_author_institution', zh: '机构合著', en: 'Institution co-author' },
        { type: 'cites_institution', zh: '机构互引', en: 'Institution citation' },
      ];
      export function GraphSidebar(props) { globalThis.__p2GraphSidebarProps = props; return null; }
    `,
    GraphInspector: 'export function GraphInspector(props) { globalThis.__p2GraphInspectorProps = props; return null; }',
    GraphToolbar: 'export function GraphToolbar() { return null; }',
    GraphHoverTooltip: `
      export function createGraphHoverChannel() { return { publish() {}, subscribe() { return () => {}; }, dispose() {} }; }
      export function GraphHoverTooltip() { return null; }
    `,
    AuthorAliasWorkbenchModal: 'export function AuthorAliasWorkbenchModal() { return null; }',
    knowledgeGraph: `
      export const getKnowledgeGraph = (req) => globalThis.__p2GraphGet(req);
      export const invalidateKnowledgeGraphCache = async () => {};
      export const createKnowledgeGraphRelation = async () => ({});
      export const updateKnowledgeGraphRelation = async () => ({});
      export const deleteKnowledgeGraphRelation = async () => {};
    `,
    library: `
      export const backfillLibraryAuthorAffiliations = async () => ({ updated: 0, skipped: 0, failed: 0 });
      export const fetchAllLibraryReferences = async () => {};
      export const listenLibraryAffiliationProgress = async () => () => {};
      export const listenLibraryReferenceProgress = async () => () => {};
    `,
    notes: 'export const createNote = async () => ({ id: "n", title: "n" });',
    qaSessions: 'export const upsertQaSession = async () => {};',
  });

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true, writable: true });

  const isolatedSnap: KnowledgeGraphSnapshot = {
    generatedAt: 1,
    nodes: [
      { id: 'paper:p1', type: 'paper', paperId: 'p1', label: 'Connected A' },
      { id: 'paper:p2', type: 'paper', paperId: 'p2', label: 'Connected B' },
      { id: 'paper:iso', type: 'paper', paperId: 'iso', label: 'Isolated Target Paper' },
    ],
    edges: [
      { id: 'e1', source: 'paper:p1', target: 'paper:p2', type: 'paper_cites_paper', label: 'cites', weight: 1 },
    ],
  };

  try {
    // 1. Mount active -> starts first load (stays in-flight).
    await act(async () => {
      root.render(React.createElement(KnowledgeGraphWorkspace, { workspaceActive: true }));
    });
    assert.equal(requests.length, 1);
    assert.match(container.textContent ?? '', /正在构建图谱/);

    // 2. Switch away BEFORE first load resolves -> cleanup must cancel & reset loading/lastFetchedSignatureRef.
    await act(async () => {
      root.render(React.createElement(KnowledgeGraphWorkspace, { workspaceActive: false }));
    });
    assert.doesNotMatch(container.textContent ?? '', /正在构建图谱/, 'cleanup of cancelled load must clear loading spinner');

    // Late resolution of cancelled first request must be ignored.
    await act(async () => {
      resolvers[0](isolatedSnap);
    });

    // 3. Switch back -> MUST trigger a fresh load instead of hanging on stale signature!
    await act(async () => {
      root.render(React.createElement(KnowledgeGraphWorkspace, { workspaceActive: true }));
    });
    assert.equal(requests.length, 2, 'returning after a cancelled load must cleanly reload');

    await act(async () => {
      resolvers[1](isolatedSnap);
    });
    await flushAsync();
    assert.doesNotMatch(container.textContent ?? '', /正在构建图谱/);

    // 4. Enable collapseIsolatedPapers, then trigger OPEN_GRAPH_FOCUS_EVENT for the isolated paper.
    const toggleCollapse = g.__p2GraphSidebarProps?.onToggleCollapseIsolatedPapers as (() => void) | undefined;
    assert.ok(toggleCollapse);
    await act(async () => {
      toggleCollapse();
    });
    assert.equal(g.__p2GraphSidebarProps?.collapseIsolatedPapers, true);

    await act(async () => {
      window.dispatchEvent(new CustomEvent(OPEN_GRAPH_FOCUS_EVENT, { detail: { paperId: 'iso' } }));
    });
    assert.equal(
      g.__p2GraphSidebarProps?.collapseIsolatedPapers,
      false,
      'applyFocus must reset collapseIsolatedPapers to false',
    );
    assert.equal(requests.length, 3, 'focusing local node must request focused snapshot');

    // Resolve focused snapshot containing the isolated target paper -> auto-selects it in GraphInspector!
    await act(async () => {
      resolvers[2]({
        generatedAt: 2,
        nodes: [{ id: 'paper:iso', type: 'paper', paperId: 'iso', label: 'Isolated Target Paper' }],
        edges: [],
      });
    });
    await flushAsync();
    const selectedNode = g.__p2GraphInspectorProps?.node as KnowledgeGraphNode | null;
    assert.equal(selectedNode?.id, 'paper:iso', 'applyFocus must auto-select target node once focused snapshot arrives');
  } finally {
    await act(async () => root.unmount());
    container.remove();
    delete g.__p2GraphGet;
    delete g.__p2GraphInspectorProps;
    delete g.__p2GraphSidebarProps;
  }
});

test('D-P1-10: GraphInspector displays true totalConnectionsCount in Connections tab & Stats and paginates with Show more / Show all & quick filter', async () => {
  const { GraphInspector } = await bundleEntry<{
    GraphInspector: React.ComponentType<Record<string, unknown>>;
  }>('src/features/graph/GraphInspector.tsx', {
    'lucide-react': [
      'AlertTriangle', 'BookOpen', 'Crosshair', 'ExternalLink', 'Info', 'Link2',
      'MessageSquare', 'Search', 'Trash2', 'X',
    ].map((name) => `export const ${name} = () => null;`).join('\n'),
  });

  const centerNode: KnowledgeGraphNode = {
    id: 'paper:hub',
    type: 'paper',
    paperId: 'hub',
    label: 'Hub Paper',
    degree: 50,
  };
  const nodeById = new Map<string, KnowledgeGraphNode>([[centerNode.id, centerNode]]);
  const connections: Array<{ edge: KnowledgeGraphEdge; other: KnowledgeGraphNode }> = [];
  for (let i = 1; i <= 50; i += 1) {
    const other: KnowledgeGraphNode = {
      id: `paper:n${i}`,
      type: 'paper',
      paperId: `n${i}`,
      label: i === 45 ? 'Special Rotorcraft Target 45' : `Neighbor Paper ${i}`,
    };
    nodeById.set(other.id, other);
    connections.push({
      edge: {
        id: `edge-${i}`,
        source: centerNode.id,
        target: other.id,
        type: 'paper_cites_paper',
        label: 'cites',
        weight: 1 - i * 0.01,
      },
      other,
    });
  }

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true, writable: true });
  const noop = () => {};

  try {
    await act(async () => {
      root.render(React.createElement(GraphInspector, {
        node: centerNode,
        edge: null,
        nodeById,
        connections,
        totalConnectionsCount: 50,
        customEdges: [],
        edgeEdit: null,
        displayNodeLabel: (n: KnowledgeGraphNode) => n.label,
        edgeTypeLabel: () => '引用',
        ragStatusLabel: () => '已索引',
        l: (zh: string) => zh,
        onClose: noop,
        onOpenNode: noop,
        onFocusLocal: noop,
        onStartQuickRelation: noop,
        onSelectEdge: noop,
        onSelectNode: noop,
        onDeleteRelation: noop,
        onEdgeEditChange: noop,
        onSaveEdgeEdit: noop,
        onFocusEdgeNode: noop,
      }));
    });

    // Connections tab header displays true total 50 (not capped at 32).
    const connectionsTab = container.querySelector('#graph-inspector-tab-connections') as HTMLButtonElement | null;
    assert.ok(connectionsTab);
    assert.equal(connectionsTab.textContent, '连接 50');

    // Open Connections tab -> initially renders 32 items + pagination controls.
    await act(async () => connectionsTab.click());
    assert.match(container.textContent ?? '', /已显示 32 \/ 50/);
    assert.equal(container.querySelectorAll('button[aria-label="查看关系详情"]').length, 32);

    // Quick filter locates item #45 beyond the initial page!
    const filterInput = container.querySelector('input[aria-label="筛选连接"]') as HTMLInputElement | null;
    assert.ok(filterInput, 'quick filter input must render when connections exceed page size');
    await setInputValue(filterInput, 'Rotorcraft Target 45');
    assert.equal(container.querySelectorAll('button[aria-label="查看关系详情"]').length, 1);
    assert.match(container.textContent ?? '', /Special Rotorcraft Target 45/);

    // Clear filter and click "显示全部" -> reveals all 50 connections.
    const clearBtn = container.querySelector('button[aria-label="清除连接筛选"]') as HTMLButtonElement | null;
    assert.ok(clearBtn);
    await act(async () => clearBtn.click());
    const showAllBtn = [...container.querySelectorAll('button')].find((btn) => btn.textContent?.includes('显示全部'));
    assert.ok(showAllBtn);
    await act(async () => showAllBtn.click());
    assert.equal(container.querySelectorAll('button[aria-label="查看关系详情"]').length, 50);

    // Stats tab displays true total 50 as well.
    const statsTab = container.querySelector('#graph-inspector-tab-stats') as HTMLButtonElement | null;
    assert.ok(statsTab);
    await act(async () => statsTab.click());
    assert.match(container.textContent ?? '', /可见连接50/);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
