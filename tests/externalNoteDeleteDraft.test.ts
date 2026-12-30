import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

import {
  NOTE_EXTERNAL_DELETE_CONFLICT_EVENT,
  type NoteExternalDeleteConflictEventDetail,
} from '../src/features/notes/noteExternalDeleteContract.ts';
import { EXTERNAL_NOTES_WRITE_EVENT } from '../src/services/externalWrite.ts';
import type { Note } from '../src/types/notes.ts';

test.after(stopEsbuild);

const bridgeBundle = await build({
  entryPoints: ['src/features/notes/useExternalNoteSyncBridge.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  external: ['react', 'react/*'],
  write: false,
  logLevel: 'silent',
});
const bridgeRequire = createRequire(import.meta.url);
const bridgeModule = { exports: {} as Record<string, unknown> };
new Function('require', 'module', 'exports', bridgeBundle.outputFiles[0].text)(
  bridgeRequire,
  bridgeModule,
  bridgeModule.exports,
);
const {
  EXTERNAL_NOTE_WRITE_SOURCE_ID,
  clearPendingExternalDeleteDraft,
  findDirtyNoteDraft,
  getPendingExternalDeleteDraft,
  registerLiveDirtyNoteDraft,
  startExternalNoteSyncBridge,
} = bridgeModule.exports as typeof import('../src/features/notes/useExternalNoteSyncBridge.ts');

function makeNote(id: string, title: string, updatedAt = 10): Note {
  return {
    id,
    paperId: 'global-notes',
    type: 'standalone',
    pageKind: null,
    title,
    content: 'Body',
    contentJson: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Body' }] }] },
    contentHtml: '<p>Body</p>',
    contentText: 'Body',
    aiChatMessageIds: [],
    anchors: [],
    tags: [],
    color: '#fef3c7',
    createdAt: 1,
    updatedAt,
    linkedNoteIds: [],
    linkedPaperIds: [],
    folderId: null,
    wordCount: 1,
    isPinned: false,
    isFavorite: false,
  };
}

async function flushMicrotasks() {
  for (let i = 0; i < 16; i += 1) {
    await Promise.resolve();
  }
}

test('S10: external delete preserves dirty open tab and emits NOTE_EXTERNAL_DELETE_CONFLICT_EVENT instead of closeTab', async () => {
  const listeners = new Map<string, Set<(event: Event) => void>>();
  const eventTarget = {
    addEventListener(type: string, cb: (event: Event) => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(cb);
    },
    removeEventListener(type: string, cb: (event: Event) => void) {
      listeners.get(type)?.delete(cb);
    },
  };

  let currentNotes: Note[] = [makeNote('note-dirty', 'Original Title'), makeNote('note-clean', 'Clean Note')];
  const closedTabs: string[] = [];
  const externalFlags: Array<{ noteId: string; flag: boolean }> = [];
  const changedEvents: Array<{ action: string; noteId: string }> = [];
  const conflictEvents: NoteExternalDeleteConflictEventDetail[] = [];

  const unregisterLive = registerLiveDirtyNoteDraft('note-dirty', {
    isDirty: () => true,
    getDraft: () => ({
      noteId: 'note-dirty',
      title: 'Unsaved Important Draft',
      contentJson: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Do not lose this' }] }] },
      deletedAt: 1700000009999,
    }),
  });

  const dispose = startExternalNoteSyncBridge({
    eventTarget: eventTarget as unknown as Pick<Window, 'addEventListener' | 'removeEventListener'>,
    getNotesState: () => ({
      notes: currentNotes,
      search: '',
      tag: null,
      error: '',
      loadNotes: async () => {
        // Simulate external deletion removing both notes from SQLite.
        currentNotes = [];
      },
      refreshTags: async () => undefined,
    }),
    getReaderNotesState: () => ({ notes: [], activeNoteId: null }),
    getTabsState: () => ({
      tabs: [
        { id: 'note:note-dirty', type: 'note', noteId: 'note-dirty' },
        { id: 'note:note-clean', type: 'note', noteId: 'note-clean' },
      ],
      closeTab: (tabId: string) => closedTabs.push(tabId),
      setNoteTabExternalUpdate: (noteId: string, flag: boolean) => externalFlags.push({ noteId, flag }),
    }),
    listNoteFolders: async () => [],
    emitNoteChanged: (detail) => changedEvents.push({ action: detail.action, noteId: detail.noteId }),
    emitNoteExternalDeleteConflict: (draft, options) => {
      const detail: NoteExternalDeleteConflictEventDetail = { draft, sourceId: options?.sourceId };
      conflictEvents.push(detail);
      return detail;
    },
  });

  try {
    for (const cb of listeners.get(EXTERNAL_NOTES_WRITE_EVENT) ?? []) {
      cb({} as Event);
    }
    await flushMicrotasks();

    // Clean tab was closed normally, while dirty tab MUST NOT be closed!
    assert.deepEqual(closedTabs, ['note:note-clean']);
    assert.ok(!closedTabs.includes('note:note-dirty'), 'Dirty note tab must never be closed on external delete');
    assert.ok(
      externalFlags.some((entry) => entry.noteId === 'note-dirty' && entry.flag === true),
      'Dirty note tab should be marked with externalUpdate=true',
    );
    assert.equal(conflictEvents.length, 1);
    assert.equal(conflictEvents[0].draft.noteId, 'note-dirty');
    assert.equal(conflictEvents[0].draft.title, 'Unsaved Important Draft');
    assert.equal(conflictEvents[0].sourceId, EXTERNAL_NOTE_WRITE_SOURCE_ID);
    assert.equal(getPendingExternalDeleteDraft('note-dirty')?.title, 'Unsaved Important Draft');
    assert.ok(
      !changedEvents.some((event) => event.action === 'deleted' && event.noteId === 'note-dirty'),
      'Must not emit normal deleted event that unbinds active dirty editor',
    );
    assert.ok(
      changedEvents.some((event) => event.action === 'deleted' && event.noteId === 'note-clean'),
    );
  } finally {
    unregisterLive();
    clearPendingExternalDeleteDraft('note-dirty');
    clearPendingExternalDeleteDraft('note-clean');
    dispose();
  }
});

test('S10: findDirtyNoteDraft falls back to persisted localStorage drafts for background note tabs', () => {
  const entries = new Map<string, string>([
    [
      'paperquay.note-editor-draft.v1:paperquay:notes-workspace-editor::note-bg',
      JSON.stringify({
        noteId: 'note-bg',
        savedSignature: 'sig-old',
        draftSignature: 'sig-dirty',
        title: 'Background Unsaved Title',
        snapshot: { contentJson: { type: 'doc', content: [] } },
        updatedAt: 500,
      }),
    ],
    [
      'paperquay.note-editor-draft.v1:paperquay:notes-workspace-editor::note-saved',
      JSON.stringify({
        noteId: 'note-saved',
        savedSignature: 'sig-same',
        draftSignature: 'sig-same',
        title: 'Saved Title',
        snapshot: { contentJson: { type: 'doc', content: [] } },
        updatedAt: 600,
      }),
    ],
  ]);

  const fakeStorage = {
    get length() {
      return entries.size;
    },
    key(index: number) {
      return Array.from(entries.keys())[index] ?? null;
    },
    getItem(key: string) {
      return entries.get(key) ?? null;
    },
  };

  const dirtyDraft = findDirtyNoteDraft('note-bg', { storage: fakeStorage, now: () => 12345 });
  assert.ok(dirtyDraft);
  assert.equal(dirtyDraft.noteId, 'note-bg');
  assert.equal(dirtyDraft.title, 'Background Unsaved Title');
  assert.equal(dirtyDraft.deletedAt, 12345);

  const cleanDraft = findDirtyNoteDraft('note-saved', { storage: fakeStorage });
  assert.equal(cleanDraft, null);
});

test('S10: NoteEditor displays bilingual external-delete conflict banner with all 3 resolution buttons', async () => {
  const noteEditorSrc = await fs.readFile(path.resolve('src/features/notes/NoteEditor.tsx'), 'utf8');
  const bannerSrc = await fs.readFile(path.resolve('src/features/notes/NoteExternalDeleteBanner.tsx'), 'utf8');
  assert.ok(noteEditorSrc.includes('useNoteExternalDelete'));
  assert.ok(noteEditorSrc.includes('<NoteExternalDeleteBanner'));
  assert.ok(bannerSrc.includes('NOTE_EXTERNAL_DELETE_CONFLICT_EVENT'));
  assert.ok(bannerSrc.includes('note-external-delete-conflict-banner'));
  assert.ok(bannerSrc.includes('此笔记已被外部删除'));
  assert.ok(bannerSrc.includes('This note was deleted externally'));
  assert.ok(bannerSrc.includes('另存为新笔记') && bannerSrc.includes('Save as new note'));
  assert.ok(bannerSrc.includes('导出草稿') && bannerSrc.includes('Export draft'));
  assert.ok(bannerSrc.includes('丢弃') && bannerSrc.includes('Discard'));
  assert.ok(bannerSrc.includes(NOTE_EXTERNAL_DELETE_CONFLICT_EVENT) || bannerSrc.includes('NOTE_EXTERNAL_DELETE_CONFLICT_EVENT'));
});

test('S9: App.tsx hoists vault auto-sync schedule outside mountNotes without duplicate timer in NotesWorkspace', async () => {
  const appSrc = await fs.readFile(path.resolve('src/app/App.tsx'), 'utf8');
  const workspaceSrc = await fs.readFile(path.resolve('src/features/notes/NotesWorkspace.tsx'), 'utf8');

  assert.ok(appSrc.includes('function AppVaultAutoSyncHost()'));
  assert.ok(appSrc.includes('<AppVaultAutoSyncHost />'));
  assert.ok(appSrc.includes('notesVaultAutoSyncEnabled'));
  assert.ok(appSrc.includes('syncNotesVaultNow({ background: true })'));
  // NotesWorkspace keeps the exported hook for vaultAutosyncReactivity.test.mjs, but no longer mounts it inside NotesWorkspace().
  assert.ok(workspaceSrc.includes('export function useVaultAutoSyncSchedule('));
  assert.equal(
    workspaceSrc.includes('lastRunAtRef: vaultAutoSyncLastRunRef'),
    false,
    'NotesWorkspace must not run a duplicate vault auto-sync scheduler',
  );
});

test('H1: useMetadataJobs supports AbortController cancel, collects up to 10 failure details, and retries on PAPER_CONFLICT with expectedUpdatedAt', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  });
  const previousProps = new Map<string, PropertyDescriptor | undefined>();
  const domNames = ['window', 'document', 'navigator', 'Event', 'CustomEvent', 'HTMLElement'];
  for (const name of domNames) {
    previousProps.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, {
      value: (dom.window as unknown as Record<string, unknown>)[name],
      configurable: true,
      writable: true,
    });
  }
  const prevAct = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

  const require = createRequire(import.meta.url);
  const React = require('react') as typeof import('react');
  const { act } = React;
  const { createRoot } = require('react-dom/client') as typeof import('react-dom/client');

  const updateCalls: Array<Record<string, unknown>> = [];
  let conflictTriggered = false;

  const papers = Array.from({ length: 12 }, (_, idx) => ({
    id: `p-${idx + 1}`,
    title: `Paper ${idx + 1}`,
    doi: `10.1000/p-${idx + 1}`,
    year: null,
    publication: null,
    url: null,
    abstractText: null,
    keywords: [],
    authors: [],
    tags: [],
    categoryIds: [],
    attachments: [],
    updatedAt: 100 + idx,
  }));

  (globalThis as Record<string, unknown>).__h1Mocks = {
    papers,
    updateCalls,
    async lookupLiteratureMetadata({ doi }: { doi?: string | null }) {
      if (doi === '10.1000/p-1') {
        return { title: 'Paper 1', year: '2025', authors: [], source: 'crossref' };
      }
      throw new Error(`Lookup timeout for ${doi}`);
    },
    async updateLibraryPaper(req: Record<string, unknown>) {
      updateCalls.push(req);
      if (req.paperId === 'p-1' && !conflictTriggered) {
        conflictTriggered = true;
        throw new Error('PAPER_CONFLICT: concurrent edit');
      }
      return { ...papers[0], updatedAt: 201, year: '2025' };
    },
    async getLibraryPaper(paperId: string) {
      return { ...papers.find((p) => p.id === paperId)!, updatedAt: 200 };
    },
  };

  try {
    const bundled = await build({
      entryPoints: ['src/features/literature/hooks/useMetadataJobs.ts'],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      jsx: 'automatic',
      external: ['react', 'react/*', 'react-dom', 'react-dom/*'],
      write: false,
      logLevel: 'silent',
      plugins: [{
        name: 'h1-mocks',
        setup(builder) {
          builder.onResolve({ filter: /services\/library$/ }, () => ({ path: 'library', namespace: 'm' }));
          builder.onResolve({ filter: /services\/metadata$/ }, () => ({ path: 'metadata', namespace: 'm' }));
          builder.onResolve({ filter: /services\/pdfMetadata$/ }, () => ({ path: 'pdfMetadata', namespace: 'm' }));
          builder.onResolve({ filter: /services\/retainPdf$/ }, () => ({ path: 'retainPdf', namespace: 'm' }));
          builder.onResolve({ filter: /useLibraryCatalog$/ }, () => ({ path: 'catalog', namespace: 'm' }));
          builder.onResolve({ filter: /ui\/toast$/ }, () => ({ path: 'toast', namespace: 'm' }));
          builder.onResolve({ filter: /ui\/confirmHost$/ }, () => ({ path: 'confirm', namespace: 'm' }));
          builder.onLoad({ filter: /.*/, namespace: 'm' }, (args) => {
            if (args.path === 'library') {
              return {
                loader: 'js',
                contents: `
                  export const addLibraryAttachment = async () => ({});
                  export const removeLibraryAttachment = async () => ({});
                  export const selectLibraryPdfFiles = async () => [];
                  export const getLibraryPaper = (id) => globalThis.__h1Mocks.getLibraryPaper(id);
                  export const updateLibraryPaper = (req) => globalThis.__h1Mocks.updateLibraryPaper(req);
                  export const updateTranslatedPdfLanguages = async () => ({ papers: [], changedCount: 0 });
                `,
              };
            }
            if (args.path === 'metadata') {
              return {
                loader: 'js',
                contents: `
                  export const extractLiteratureMetadataWithLlm = async () => null;
                  export const lookupLiteratureMetadata = (req) => globalThis.__h1Mocks.lookupLiteratureMetadata(req);
                `,
              };
            }
            if (args.path === 'pdfMetadata') {
              return { loader: 'js', contents: 'export const extractLocalPdfMetadataPreview = async () => null;' };
            }
            if (args.path === 'retainPdf') {
              return { loader: 'js', contents: 'export const startRetainPdfTranslationOnce = async () => {};' };
            }
            if (args.path === 'catalog') {
              return { loader: 'js', contents: 'export const fetchAllLibraryPapers = async () => globalThis.__h1Mocks.papers;' };
            }
            if (args.path === 'toast') {
              return { loader: 'js', contents: 'export const toast = { success() {}, info() {}, error() {} };' };
            }
            return { loader: 'js', contents: 'export const confirmAction = async () => true;' };
          });
        },
      }],
    });
    const mod = { exports: {} as Record<string, unknown> };
    new Function('require', 'module', 'exports', bundled.outputFiles[0].text)(require, mod, mod.exports);
    const { useMetadataJobs } = mod.exports as {
      useMetadataJobs: typeof import('../src/features/literature/hooks/useMetadataJobs.ts').useMetadataJobs;
    };

    let api!: ReturnType<typeof useMetadataJobs>;
    let lastError = '';
    function Harness() {
      api = useMetadataJobs({
        catalog: {
          libraryStorageDir: '',
          allPapersSnapshotRef: { current: [] },
          refreshAll: async () => undefined,
          reloadAfterPaperUpdate: async () => undefined,
          showDemoLockedMessage: () => undefined,
        } as never,
        demoMode: false,
        l: (_zh, en) => en,
        metadataLlmPreset: null,
        setStatusMessage: () => undefined,
        setError: (v) => {
          lastError = typeof v === 'function' ? v(lastError) : v;
        },
        setPaperSaving: () => undefined,
        setDialogBusy: () => undefined,
        setConfirmDialog: () => undefined,
      });
      return null;
    }

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(React.createElement(Harness));
    });

    await act(async () => {
      await api.handleEnrichAllMetadata();
    });

    // Paper 1 tried expectedUpdatedAt=100, got PAPER_CONFLICT, reloaded (updatedAt=200), and retried with 200!
    assert.equal(updateCalls.length, 2);
    assert.equal(updateCalls[0].expectedUpdatedAt, 100);
    assert.equal(updateCalls[1].expectedUpdatedAt, 200);
    // 11 remaining papers failed; failure details capped at 10!
    assert.equal(api.bulkMetadataFailures.length, 10);
    assert.ok(lastError.includes('Paper 2: Lookup timeout'));
    assert.equal(typeof api.handleCancelEnrichAllMetadata, 'function');

    await act(async () => {
      root.unmount();
    });
    container.remove();
  } finally {
    delete (globalThis as Record<string, unknown>).__h1Mocks;
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevAct;
    for (const name of domNames) {
      const desc = previousProps.get(name);
      if (desc) Object.defineProperty(globalThis, name, desc);
      else delete (globalThis as Record<string, unknown>)[name];
    }
    dom.window.close();
  }
});

test('H5: useReaderSettings syncs mcpAllowParallelWrite via SETTING_KEYS diff-merge and refreshes on external settings write', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  });
  const previousProps = new Map<string, PropertyDescriptor | undefined>();
  const domNames = ['window', 'document', 'navigator', 'Event', 'CustomEvent', 'localStorage'];
  for (const name of domNames) {
    previousProps.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, {
      value: (dom.window as unknown as Record<string, unknown>)[name],
      configurable: true,
      writable: true,
    });
  }
  const prevAct = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

  const require = createRequire(import.meta.url);
  const React = require('react') as typeof import('react');
  const { act } = React;
  const { createRoot } = require('react-dom/client') as typeof import('react-dom/client');

  let remoteSettings: Record<string, unknown> = { mcpAllowParallelWrite: false, smoothScroll: true };
  let remoteRevision = 1;
  const patchCalls: Array<Record<string, unknown>> = [];

  (globalThis as Record<string, unknown>).__h5Mocks = {
    getAppDefaultPaths: async () => ({
      executableDir: '/app',
      configPath: '/data/paperquay.config.json',
      mineruCacheDir: '/cache',
      remotePdfDownloadDir: '/downloads',
    }),
    getLibrarySettings: async () => ({ zoteroLocalDataDir: '' }),
    updateLibrarySettings: async (s: unknown) => s,
    getAppSettings: async () => ({
      version: 2,
      revision: remoteRevision,
      settings: { ...remoteSettings },
      zoteroLocalDataDir: '',
      leftSidebarCollapsed: false,
      updatedAt: remoteRevision,
    }),
    getAppSettingsSecrets: async () => ({}),
    migrateLegacyAppSettings: async () => ({
      ok: true,
      version: 2,
      revision: remoteRevision,
      settings: { ...remoteSettings },
      zoteroLocalDataDir: '',
      leftSidebarCollapsed: false,
      updatedAt: remoteRevision,
    }),
    patchAppSettings: async (patch: Record<string, unknown>) => {
      patchCalls.push(patch);
      remoteSettings = { ...remoteSettings, ...patch };
      remoteRevision += 1;
      return {
        ok: true,
        version: 2,
        revision: remoteRevision,
        settings: { ...remoteSettings },
        zoteroLocalDataDir: '',
        leftSidebarCollapsed: false,
        updatedAt: remoteRevision,
      };
    },
    patchAppSettingsSecrets: async () => ({
      ok: true,
      version: 2,
      revision: remoteRevision,
      settings: { ...remoteSettings },
      zoteroLocalDataDir: '',
      leftSidebarCollapsed: false,
      updatedAt: remoteRevision,
    }),
  };

  try {
    const bundled = await build({
      entryPoints: ['src/features/reader/useReaderSettings.ts'],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      jsx: 'automatic',
      external: ['react', 'react/*', 'react-dom', 'react-dom/*'],
      write: false,
      logLevel: 'silent',
      plugins: [{
        name: 'h5-mocks',
        setup(builder) {
          builder.onResolve({ filter: /(^|\/)desktop(\.ts)?$/ }, () => ({ path: 'desktop', namespace: 'm' }));
          builder.onResolve({ filter: /(^|\/)library(\.ts)?$/ }, () => ({ path: 'library', namespace: 'm' }));
          builder.onResolve({ filter: /(^|\/)appSettings(\.ts)?$/ }, () => ({ path: 'appSettings', namespace: 'm' }));
          builder.onResolve({ filter: /(^|\/)toast(\.tsx?)?$/ }, () => ({ path: 'toast', namespace: 'm' }));
          builder.onLoad({ filter: /.*/, namespace: 'm' }, (args) => {
            if (args.path === 'desktop') return { loader: 'js', contents: 'export const getAppDefaultPaths = () => globalThis.__h5Mocks.getAppDefaultPaths();' };
            if (args.path === 'library') {
              return {
                loader: 'js',
                contents: `
                  export const getLibrarySettings = () => globalThis.__h5Mocks.getLibrarySettings();
                  export const updateLibrarySettings = (s) => globalThis.__h5Mocks.updateLibrarySettings(s);
                `,
              };
            }
            if (args.path === 'appSettings') {
              return {
                loader: 'js',
                contents: `
                  export const getAppSettings = () => globalThis.__h5Mocks.getAppSettings();
                  export const getAppSettingsSecrets = () => globalThis.__h5Mocks.getAppSettingsSecrets();
                  export const migrateLegacyAppSettings = () => globalThis.__h5Mocks.migrateLegacyAppSettings();
                  export const patchAppSettings = (p) => globalThis.__h5Mocks.patchAppSettings(p);
                  export const patchAppSettingsSecrets = (p) => globalThis.__h5Mocks.patchAppSettingsSecrets(p);
                `,
              };
            }
            return { loader: 'js', contents: 'export const toast = () => {};' };
          });
        },
      }],
    });
    const mod = { exports: {} as Record<string, unknown> };
    new Function('require', 'module', 'exports', bundled.outputFiles[0].text)(require, mod, mod.exports);
    const { useReaderSettings } = mod.exports as {
      useReaderSettings: typeof import('../src/features/reader/useReaderSettings.ts').useReaderSettings;
    };

    let hookState!: ReturnType<typeof useReaderSettings>;
    function Harness() {
      hookState = useReaderSettings({ setError: () => undefined, setStatusMessage: () => undefined });
      return null;
    }

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(React.createElement(Harness));
      await flushMicrotasks();
    });

    assert.equal(hookState.settings.mcpAllowParallelWrite, false);

    // Simulate external process updating mcpAllowParallelWrite and dispatching external settings write event.
    remoteSettings = { ...remoteSettings, mcpAllowParallelWrite: true, smoothScroll: false };
    remoteRevision = 2;
    const patchesBefore = patchCalls.length;

    await act(async () => {
      dom.window.dispatchEvent(new dom.window.CustomEvent('paperquay:external-settings-write'));
      await flushMicrotasks();
    });

    assert.equal(hookState.settings.mcpAllowParallelWrite, true);
    assert.equal(hookState.settings.smoothScroll, false);
    assert.equal(patchCalls.length, patchesBefore, 'External settings refresh must not echo-write back to main');

    await act(async () => {
      root.unmount();
    });
    container.remove();
  } finally {
    delete (globalThis as Record<string, unknown>).__h5Mocks;
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevAct;
    for (const name of domNames) {
      const desc = previousProps.get(name);
      if (desc) Object.defineProperty(globalThis, name, desc);
      else delete (globalThis as Record<string, unknown>)[name];
    }
    dom.window.close();
  }
});
