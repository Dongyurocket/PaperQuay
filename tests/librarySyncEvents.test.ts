import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { build, stop as stopEsbuild } from 'esbuild';

import {
  LIBRARY_CATEGORIES_UPDATED_EVENT,
  LIBRARY_PAPERS_DELETED_EVENT,
  LIBRARY_PAPERS_IMPORTED_EVENT,
  LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT,
  NATIVE_PAPER_UPDATED_EVENT,
  emitLibraryCategoriesUpdated,
  emitLibraryPapersDeleted,
  emitLibraryRagMembershipUpdated,
  emitNativePaperUpdated,
  type LibraryPapersDeletedDetail,
  type LibraryRagMembershipUpdatedDetail,
} from '../src/features/literature/libraryEvents.ts';
import { RAG_INDEX_STATUS_UPDATED_EVENT } from '../src/services/ragIndexStatus.ts';
import { EXTERNAL_NOTES_WRITE_EVENT } from '../src/services/externalWrite.ts';
import { runStorageReclaim } from '../src/services/storageGovernance.ts';
import { HOME_TAB_ID, useTabsStore } from '../src/stores/useTabsStore.ts';
import type { LiteraturePaper } from '../src/types/library.ts';
import type { Note } from '../src/types/notes.ts';

test.after(stopEsbuild);

async function loadBundledModule<T>(entryPoint: string, external: string[] = []): Promise<T> {
  const result = await build({
    entryPoints: [entryPoint],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external,
    write: false,
    logLevel: 'silent',
  });
  const req = createRequire(import.meta.url);
  const mod = { exports: {} as Record<string, unknown> };
  new Function('require', 'module', 'exports', result.outputFiles[0].text)(req, mod, mod.exports);
  return mod.exports as T;
}

const libraryService = await loadBundledModule<typeof import('../src/services/library.ts')>(
  'src/services/library.ts',
);
const libraryResearchService = await loadBundledModule<
  typeof import('../src/services/libraryResearch.ts')
>('src/services/libraryResearch.ts');
const bridgeModule = await loadBundledModule<
  typeof import('../src/features/notes/useExternalNoteSyncBridge.ts')
>('src/features/notes/useExternalNoteSyncBridge.ts', ['react', 'react/*']);

function withWindowStub(
  invokeImpl?: (command: string, args?: Record<string, unknown>) => Promise<unknown>,
) {
  const previousWindow = globalThis.window;
  const target = new EventTarget();
  const dispatched: Array<{ type: string; detail: unknown }> = [];
  const origDispatch = target.dispatchEvent.bind(target);
  target.dispatchEvent = (event: Event) => {
    dispatched.push({
      type: event.type,
      detail: (event as CustomEvent).detail,
    });
    return origDispatch(event);
  };
  const stub = Object.assign(target, {
    paperquay: invokeImpl ? { invoke: invokeImpl } : undefined,
  });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: stub,
  });
  return {
    windowStub: stub,
    dispatched,
    restore() {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        writable: true,
        value: previousWindow,
      });
    },
  };
}

function makePaper(id: string, title = 'Test Paper', overrides: Partial<LiteraturePaper> = {}): LiteraturePaper {
  return {
    id,
    title,
    titleZh: null,
    authors: [],
    year: '2025',
    publication: null,
    doi: null,
    url: null,
    abstractText: null,
    keywords: [],
    aiSummary: null,
    userNote: null,
    citation: null,
    source: 'local',
    isFavorite: false,
    tier: null,
    ragEnabled: true,
    readingProgress: 0,
    lastReadAt: null,
    sortOrder: 0,
    importedAt: 1,
    updatedAt: 100,
    categoryIds: [],
    tags: [],
    attachments: [],
    ...overrides,
  };
}

function makeNote(id: string, title: string, pageKind: Note['pageKind'], updatedAt = 10): Note {
  return {
    id,
    paperId: 'global-notes',
    type: 'standalone',
    pageKind,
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

test('libraryEvents helpers deduplicate payloads, match paperHistory workspaceIds, and guard missing window', () => {
  const prevWindow = globalThis.window;
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: undefined });
  try {
    assert.doesNotThrow(() => emitLibraryRagMembershipUpdated([{ paperId: 'p1', enabled: true }]));
    assert.doesNotThrow(() => emitLibraryPapersDeleted(['p1']));
    assert.doesNotThrow(() => emitLibraryCategoriesUpdated());
    assert.doesNotThrow(() => emitNativePaperUpdated(makePaper('p1')));
  } finally {
    Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: prevWindow });
  }

  const env = withWindowStub();
  try {
    emitLibraryRagMembershipUpdated([]);
    emitLibraryPapersDeleted(['', '   ']);
    assert.equal(env.dispatched.length, 0);

    emitLibraryRagMembershipUpdated([
      { paperId: ' p1 ', enabled: false, updatedAt: 10 },
      { paperId: 'p1', enabled: true, updatedAt: 20 },
      { paperId: 'p2', enabled: false },
    ]);
    const membershipEvent = env.dispatched.find((e) => e.type === LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT);
    assert.ok(membershipEvent);
    assert.deepEqual((membershipEvent.detail as LibraryRagMembershipUpdatedDetail).updates, [
      { paperId: 'p1', enabled: true, updatedAt: 20 },
      { paperId: 'p2', enabled: false },
    ]);

    emitLibraryPapersDeleted([' p1 ', 'p2', 'p1']);
    const deletedEvent = env.dispatched.find((e) => e.type === LIBRARY_PAPERS_DELETED_EVENT);
    assert.ok(deletedEvent);
    assert.deepEqual(deletedEvent.detail as LibraryPapersDeletedDetail, {
      paperIds: ['p1', 'p2'],
      workspaceIds: ['native-library:p1', 'native-library:p2'],
    });

    emitLibraryCategoriesUpdated();
    assert.ok(env.dispatched.some((e) => e.type === LIBRARY_CATEGORIES_UPDATED_EVENT));
  } finally {
    env.restore();
  }
});

test('useTabsStore supports updateReaderTabTitle and closeReaderTabsByDocumentIds safely', () => {
  const store = useTabsStore.getState();
  // Reset to clean home tab
  useTabsStore.setState({
    tabs: [{ id: HOME_TAB_ID, type: 'library', title: '我的文库' }],
    activeTabId: HOME_TAB_ID,
  });

  const tab1 = store.openTab('native-library:p1', 'Old Title 1');
  const tab2 = store.openTab('native-library:p2', 'Paper 2');
  assert.equal(useTabsStore.getState().activeTabId, tab2);

  // Updating tab1 title does not change activeTabId
  useTabsStore.getState().updateReaderTabTitle('native-library:p1', 'Updated Title 1');
  assert.equal(useTabsStore.getState().activeTabId, tab2);
  assert.equal(
    useTabsStore.getState().tabs.find((tab) => tab.id === tab1)?.title,
    'Updated Title 1',
  );

  // Closing active tab2 by bare paper ID falls back to adjacent tab1
  useTabsStore.getState().closeReaderTabsByDocumentIds(['p2']);
  assert.equal(useTabsStore.getState().tabs.some((tab) => tab.id === tab2), false);
  assert.equal(useTabsStore.getState().activeTabId, tab1);

  // Closing tab1 by workspaceId falls back to HOME_TAB_ID
  useTabsStore.getState().closeReaderTabsByDocumentIds(['native-library:p1']);
  assert.equal(useTabsStore.getState().tabs.length, 1);
  assert.equal(useTabsStore.getState().activeTabId, HOME_TAB_ID);
});

test('library service emits RAG membership and paper deletion events on mutations', async () => {
  const env = withWindowStub(async (command) => {
    if (command === 'library_set_rag_membership') {
      return {
        papers: [{ paperId: 'p1', enabled: true, removed: false, updatedAt: 555 }],
        failures: [],
      };
    }
    if (command === 'library_set_category_rag_membership') {
      return {
        categoryId: 'cat-1',
        categoryName: 'Cat 1',
        enabled: false,
        totalPapers: 1,
        updatedCount: 1,
        sharedPaperCount: 0,
        papers: [{ paperId: 'p2', enabled: false, removed: false }],
        failures: [],
      };
    }
    if (command === 'library_delete_paper') {
      return undefined;
    }
    if (command === 'library_batch_delete_papers') {
      return { deleted: 2, ragFailures: [], fileFailures: [] };
    }
    throw new Error(`Unexpected command: ${command}`);
  });

  try {
    await libraryService.setLibraryRagMembership(['p1'], true);
    const membershipEvents = env.dispatched.filter((e) => e.type === LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT);
    assert.equal(membershipEvents.length, 1);
    assert.deepEqual((membershipEvents[0].detail as LibraryRagMembershipUpdatedDetail).updates, [
      { paperId: 'p1', enabled: true, updatedAt: 555 },
    ]);
    assert.ok(env.dispatched.some((e) => e.type === RAG_INDEX_STATUS_UPDATED_EVENT));

    await libraryService.setCategoryRagMembership('cat-1', false);
    const catMembershipEvents = env.dispatched.filter((e) => e.type === LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT);
    assert.equal(catMembershipEvents.length, 2);
    assert.deepEqual((catMembershipEvents[1].detail as LibraryRagMembershipUpdatedDetail).updates, [
      { paperId: 'p2', enabled: false },
    ]);

    await libraryService.deleteLibraryPaper({ paperId: 'p3' });
    await libraryService.batchDeleteLibraryPapers({ paperIds: ['p4', 'p5'] });
    const deletedEvents = env.dispatched.filter((e) => e.type === LIBRARY_PAPERS_DELETED_EVENT);
    assert.equal(deletedEvents.length, 2);
    assert.deepEqual((deletedEvents[0].detail as LibraryPapersDeletedDetail).paperIds, ['p3']);
    assert.deepEqual((deletedEvents[0].detail as LibraryPapersDeletedDetail).workspaceIds, [
      'native-library:p3',
    ]);
    assert.deepEqual((deletedEvents[1].detail as LibraryPapersDeletedDetail).paperIds, ['p4', 'p5']);
  } finally {
    env.restore();
  }
});

test('mergeDuplicatePapers emits deleted, RAG status, and primary paper refresh events without extra IPC', async () => {
  const invoked: string[] = [];
  const env = withWindowStub(async (command) => {
    invoked.push(command);
    if (command === 'library_merge_duplicate_papers') {
      return {
        mergedPaperId: 'p-primary',
        mergedCount: 2,
        preservedAttachments: 1,
        preservedNotes: 1,
        preservedQaSessions: 0,
        preservedRelations: 0,
      };
    }
    throw new Error(`Unexpected command: ${command}`);
  });

  try {
    await libraryResearchService.mergeDuplicatePapers({
      primaryPaperId: 'p-primary',
      duplicatePaperIds: ['p-dup-1', 'p-dup-2'],
    });
    assert.deepEqual(invoked, ['library_merge_duplicate_papers']);

    const deleted = env.dispatched.find((e) => e.type === LIBRARY_PAPERS_DELETED_EVENT);
    assert.ok(deleted);
    assert.deepEqual((deleted.detail as LibraryPapersDeletedDetail).paperIds, ['p-dup-1', 'p-dup-2']);

    const updated = env.dispatched.find((e) => e.type === NATIVE_PAPER_UPDATED_EVENT);
    assert.ok(updated);
    assert.equal((updated.detail as { paperId?: string }).paperId, 'p-primary');

    const ragEvents = env.dispatched.filter((e) => e.type === RAG_INDEX_STATUS_UPDATED_EVENT);
    assert.equal(ragEvents.length, 3);
  } finally {
    env.restore();
  }
});

test('runStorageReclaim emits RAG_INDEX_STATUS_UPDATED_EVENT only on non-dryRun executed RAG actions', async () => {
  const env = withWindowStub(async (_command, args) => {
    const dryRun = Boolean(args?.dryRun);
    const actions = (args?.actions ?? {}) as Record<string, boolean>;
    return {
      dryRun,
      completedAt: Date.now(),
      pausedProtection: { enforced: true, pausedPaperCount: 0, skippedPausedPapers: 0 },
      totalReclaimableBytes: 100,
      totalFreedBytes: dryRun ? 0 : 100,
      actions: {
        orphanRag: { requested: Boolean(actions.orphanRag), executed: !dryRun && Boolean(actions.orphanRag), itemCount: 1, reclaimableBytes: 50, freedBytes: 50, errors: [] },
        supersededPdfText: { requested: false, executed: false, itemCount: 0, reclaimableBytes: 0, freedBytes: 0, errors: [] },
        mineruDebugPdfs: { requested: Boolean(actions.mineruDebugPdfs), executed: !dryRun && Boolean(actions.mineruDebugPdfs), itemCount: 1, reclaimableBytes: 50, freedBytes: 50, errors: [] },
        mineruRedundantJson: { requested: false, executed: false, itemCount: 0, reclaimableBytes: 0, freedBytes: 0, errors: [] },
        mineruUnreferencedImages: { requested: false, executed: false, itemCount: 0, reclaimableBytes: 0, freedBytes: 0, errors: [] },
        mineruDeletedPaperCaches: { requested: false, executed: false, itemCount: 0, reclaimableBytes: 0, freedBytes: 0, errors: [] },
        compactRag: { requested: false, executed: false, itemCount: 0, reclaimableBytes: 0, freedBytes: 0, errors: [] },
        quantizeInt8: { requested: false, executed: false, itemCount: 0, reclaimableBytes: 0, freedBytes: 0, errors: [] },
      },
      errors: [],
    };
  });

  try {
    await runStorageReclaim({ dryRun: true, actions: { orphanRag: true } });
    assert.equal(env.dispatched.filter((e) => e.type === RAG_INDEX_STATUS_UPDATED_EVENT).length, 0);

    await runStorageReclaim({ dryRun: false, actions: { mineruDebugPdfs: true } });
    assert.equal(env.dispatched.filter((e) => e.type === RAG_INDEX_STATUS_UPDATED_EVENT).length, 0);

    await runStorageReclaim({ dryRun: false, actions: { orphanRag: true } });
    assert.equal(env.dispatched.filter((e) => e.type === RAG_INDEX_STATUS_UPDATED_EVENT).length, 1);
  } finally {
    env.restore();
  }
});

test('H5: startExternalNoteSyncBridge respects pageKind filter and does not close open tabs of other pageKinds', async () => {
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

  const paperCard = makeNote('note-card', 'Paper Card', 'paper-card', 10);
  const topicNote = makeNote('note-topic', 'Concept Note', 'concept', 10);
  let filteredStoreNotes: Note[] = [paperCard];
  let fetchAllCalls = 0;
  const closedTabs: string[] = [];
  const changedEvents: Array<{ action: string; noteId: string }> = [];

  const dispose = bridgeModule.startExternalNoteSyncBridge({
    eventTarget: eventTarget as unknown as Pick<Window, 'addEventListener' | 'removeEventListener'>,
    getNotesState: () => ({
      notes: filteredStoreNotes,
      search: '',
      tag: null,
      pageKind: 'paper-card',
      error: '',
      loadNotes: async () => {
        // Store only holds pageKind-filtered notes.
        filteredStoreNotes = [paperCard];
      },
      refreshTags: async () => undefined,
    }),
    getReaderNotesState: () => ({ notes: [paperCard, topicNote], activeNoteId: null }),
    getTabsState: () => ({
      tabs: [
        { id: 'note:note-card', type: 'note', noteId: 'note-card' },
        { id: 'note:note-topic', type: 'note', noteId: 'note-topic' },
      ],
      closeTab: (tabId) => closedTabs.push(tabId),
      setNoteTabExternalUpdate: () => undefined,
    }),
    getDirtyNoteDraft: () => null,
    listAllNotes: async () => {
      fetchAllCalls += 1;
      return [paperCard, { ...topicNote, updatedAt: 20 }];
    },
    listNoteFolders: async () => [],
    emitNoteChanged: (detail) => changedEvents.push({ action: detail.action, noteId: detail.noteId }),
  });

  try {
    for (const cb of listeners.get(EXTERNAL_NOTES_WRITE_EVENT) ?? []) {
      cb(new Event(EXTERNAL_NOTES_WRITE_EVENT));
    }
    await flushMicrotasks();

    assert.equal(fetchAllCalls, 1, 'should fetch unfiltered notes when pageKind filter is active');
    assert.deepEqual(closedTabs, [], 'must NOT close open note tabs of other pageKinds');
    assert.equal(
      changedEvents.some((e) => e.action === 'deleted'),
      false,
      'must NOT emit fake deleted events for notes filtered out by pageKind',
    );
    assert.equal(
      changedEvents.some((e) => e.action === 'updated' && e.noteId === 'note-topic'),
      true,
      'should broadcast real update for the unfiltered note',
    );
  } finally {
    dispose();
  }
});

test('Slice 1 wiring: KnowledgeGraphWorkspace, useSavedLibraryViews, and useLibraryCatalog subscribe and reconcile properly', async () => {
  const [graphSrc, savedViewsSrc, catalogSrc] = await Promise.all([
    fs.readFile('src/features/graph/KnowledgeGraphWorkspace.tsx', 'utf8'),
    fs.readFile('src/features/literature/hooks/useSavedLibraryViews.ts', 'utf8'),
    fs.readFile('src/features/literature/hooks/useLibraryCatalog.ts', 'utf8'),
  ]);

  for (const symbol of [
    'LIBRARY_PAPERS_IMPORTED_EVENT',
    'LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT',
    'LIBRARY_PAPERS_DELETED_EVENT',
    'LIBRARY_CATEGORIES_UPDATED_EVENT',
  ]) {
    assert.ok(graphSrc.includes(symbol), `KnowledgeGraphWorkspace must listen to ${symbol}`);
    assert.ok(savedViewsSrc.includes(symbol), `useSavedLibraryViews must listen to ${symbol}`);
  }

  assert.equal(
    catalogSrc.includes('setPapers(current => reconcilePaperQuery(full, current))'),
    false,
    'useLibraryCatalog.acceptFullQuery must not reverse reconcilePaperQuery args',
  );
  assert.ok(
    catalogSrc.includes('newestPaperSnapshot(paper, fresh)'),
    'useLibraryCatalog.acceptFullQuery should pass freshly fetched row as incoming snapshot',
  );
  assert.ok(LIBRARY_PAPERS_IMPORTED_EVENT.length > 0);
});
