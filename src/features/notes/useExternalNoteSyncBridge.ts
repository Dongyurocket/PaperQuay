import { useEffect } from 'react';
import {
  NOTE_CHANGED_EVENT,
  emitNoteChanged,
  type NoteChangedEventDetail,
} from '../../app/appEvents';
import { EXTERNAL_NOTES_WRITE_EVENT } from '../../services/externalWrite';
import { listAllNotes, listNoteFolders } from '../../services/notes';
import { shouldNotifyExternalNoteChange } from '../../stores/notesSelection.ts';
import { useNotesStore } from '../../stores/useNotesStore';
import { useReaderNotesStore } from '../../stores/useReaderNotesStore';
import { useTabsStore } from '../../stores/useTabsStore';
import type { Note, NoteFolder } from '../../types/notes';
import {
  emitNoteExternalDeleteConflict,
  type ExternalDeletedDirtyNoteDraft,
  type NoteExternalDeleteConflictEventDetail,
} from './noteExternalDeleteContract';

export const EXTERNAL_NOTE_WRITE_SOURCE_ID = 'external-write';
export const EXTERNAL_NOTE_SYNC_EVENT_ID = 'external-write:sync';
export const EXTERNAL_NOTE_FOLDERS_EVENT_ID = 'folder:external-write';

// 与 noteEditorUtils.ts 保持一致，避免在顶层 App 启动闭包中静态引入 Tiptap/notesTiptap。
const NOTE_EDITOR_DRAFT_STORAGE_PREFIX = 'paperquay.note-editor-draft.v1:';

export interface NoteVersionRecord {
  id: string;
  updatedAt: number;
}

export interface LiveDirtyNoteDraftProvider {
  isDirty: () => boolean;
  getDraft: () => ExternalDeletedDirtyNoteDraft | null;
}

const LIVE_DIRTY_DRAFTS_SYMBOL = Symbol.for('paperquay.liveDirtyNoteDrafts');
const PENDING_EXTERNAL_DELETE_DRAFTS_SYMBOL = Symbol.for('paperquay.pendingExternalDeleteDrafts');

function getLiveDirtyDraftProvidersMap(): Map<string, Set<LiveDirtyNoteDraftProvider>> {
  const host = globalThis as Record<symbol, unknown>;
  let map = host[LIVE_DIRTY_DRAFTS_SYMBOL] as Map<string, Set<LiveDirtyNoteDraftProvider>> | undefined;
  if (!map) {
    map = new Map();
    host[LIVE_DIRTY_DRAFTS_SYMBOL] = map;
  }
  return map;
}

function getPendingExternalDeleteDraftsMap(): Map<string, ExternalDeletedDirtyNoteDraft> {
  const host = globalThis as Record<symbol, unknown>;
  let map = host[PENDING_EXTERNAL_DELETE_DRAFTS_SYMBOL] as Map<string, ExternalDeletedDirtyNoteDraft> | undefined;
  if (!map) {
    map = new Map();
    host[PENDING_EXTERNAL_DELETE_DRAFTS_SYMBOL] = map;
  }
  return map;
}

const liveDirtyDraftProviders = getLiveDirtyDraftProvidersMap();
const pendingExternalDeleteDrafts = getPendingExternalDeleteDraftsMap();

export function registerLiveDirtyNoteDraft(
  noteId: string,
  provider: LiveDirtyNoteDraftProvider,
): () => void {
  if (!noteId) return () => undefined;
  let set = liveDirtyDraftProviders.get(noteId);
  if (!set) {
    set = new Set();
    liveDirtyDraftProviders.set(noteId, set);
  }
  set.add(provider);
  return () => {
    const current = liveDirtyDraftProviders.get(noteId);
    if (!current) return;
    current.delete(provider);
    if (current.size === 0) {
      liveDirtyDraftProviders.delete(noteId);
    }
  };
}

export function getPendingExternalDeleteDraft(noteId: string): ExternalDeletedDirtyNoteDraft | null {
  return pendingExternalDeleteDrafts.get(noteId) ?? null;
}

export function setPendingExternalDeleteDraft(draft: ExternalDeletedDirtyNoteDraft): void {
  if (!draft?.noteId) return;
  pendingExternalDeleteDrafts.set(draft.noteId, draft);
}

export function clearPendingExternalDeleteDraft(noteId: string): void {
  pendingExternalDeleteDrafts.delete(noteId);
}

/**
 * 探测某条笔记当前是否存在未保存的脏草稿：
 * 1. 优先查询已挂载编辑器的实时脏状态（覆盖 300ms 本地草稿防抖窗口）；
 * 2. 回退扫描 localStorage 中持久化的草稿键（覆盖已切离但仍打开的笔记标签页）。
 */
export function findDirtyNoteDraft(
  noteId: string,
  options?: {
    storage?: Pick<Storage, 'length' | 'key' | 'getItem'> | null;
    now?: () => number;
  },
): ExternalDeletedDirtyNoteDraft | null {
  if (!noteId) return null;
  const nowFn = options?.now ?? Date.now;

  const providers = liveDirtyDraftProviders.get(noteId);
  if (providers) {
    for (const provider of providers) {
      try {
        if (!provider.isDirty()) continue;
        const draft = provider.getDraft();
        if (draft) {
          return {
            noteId,
            title: draft.title ?? '',
            contentJson: draft.contentJson ?? { type: 'doc', content: [] },
            deletedAt: Number.isFinite(draft.deletedAt) ? draft.deletedAt : nowFn(),
          };
        }
      } catch {
        // Ignore broken provider and fall through to persisted draft scan.
      }
    }
  }

  let storage: Pick<Storage, 'length' | 'key' | 'getItem'> | null = null;
  if (options && 'storage' in options) {
    storage = options.storage ?? null;
  } else {
    try {
      storage = typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : null;
    } catch {
      storage = null;
    }
  }

  if (!storage) return null;

  const suffix = `::${noteId}`;
  let latestPersisted: { updatedAt: number; draft: ExternalDeletedDirtyNoteDraft } | null = null;
  try {
    const total = storage.length ?? 0;
    for (let index = 0; index < total; index += 1) {
      const storageKey = storage.key(index);
      if (!storageKey || !storageKey.startsWith(NOTE_EDITOR_DRAFT_STORAGE_PREFIX) || !storageKey.endsWith(suffix)) {
        continue;
      }
      const raw = storage.getItem(storageKey);
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw) as {
          noteId?: unknown;
          title?: unknown;
          savedSignature?: unknown;
          draftSignature?: unknown;
          updatedAt?: unknown;
          snapshot?: { contentJson?: unknown } | null;
        };
        if (parsed?.noteId !== noteId) continue;
        if (
          typeof parsed.savedSignature === 'string' &&
          typeof parsed.draftSignature === 'string' &&
          parsed.savedSignature === parsed.draftSignature
        ) {
          continue;
        }
        const updatedAt = typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0;
        if (!latestPersisted || updatedAt >= latestPersisted.updatedAt) {
          latestPersisted = {
            updatedAt,
            draft: {
              noteId,
              title: typeof parsed.title === 'string' ? parsed.title : '',
              contentJson: parsed.snapshot?.contentJson ?? { type: 'doc', content: [] },
              deletedAt: nowFn(),
            },
          };
        }
      } catch {
        continue;
      }
    }
  } catch {
    return null;
  }

  return latestPersisted?.draft ?? null;
}

export interface ExternalNoteSyncDeps {
  getNotesState?: () => {
    notes: Note[];
    search: string;
    tag: string | null;
    pageKind?: Note['pageKind'];
    error: string;
    loadNotes: () => Promise<void>;
    refreshTags: () => Promise<void>;
  };
  subscribeNotes?: (listener: (state: { notes: Note[] }) => void) => () => void;
  getReaderNotesState?: () => {
    notes: Note[];
    activeNoteId: string | null;
  };
  subscribeReaderNotes?: (listener: (state: { notes: Note[] }) => void) => () => void;
  getTabsState?: () => {
    tabs: Array<{ id: string; type: string; noteId?: string }>;
    closeTab: (tabId: string) => void;
    setNoteTabExternalUpdate: (noteId: string, externalUpdate: boolean) => void;
  };
  getDirtyNoteDraft?: (noteId: string) => ExternalDeletedDirtyNoteDraft | null;
  listAllNotes?: () => Promise<Note[]>;
  listNoteFolders?: () => Promise<NoteFolder[]>;
  emitNoteChanged?: (detail: NoteChangedEventDetail) => void;
  emitNoteExternalDeleteConflict?: (
    draft: ExternalDeletedDirtyNoteDraft,
    options?: { sourceId?: string },
  ) => NoteExternalDeleteConflictEventDetail;
  eventTarget?: Pick<Window, 'addEventListener' | 'removeEventListener'>;
}

function isNoteEventRecord(value: unknown): value is Note {
  if (!value || typeof value !== 'object') return false;
  const note = value as Partial<Note>;
  return typeof note.id === 'string' && typeof note.updatedAt === 'number';
}

function buildFoldersSignature(folders: NoteFolder[]): string {
  return [...folders]
    .sort((left, right) => left.id.localeCompare(right.id))
    .map(
      (folder) =>
        `${folder.id}\u0000${folder.name}\u0000${folder.parentId ?? ''}\u0000${folder.sortOrder}\u0000${folder.updatedAt}`,
    )
    .join('\u0001');
}

function mergeNotesIntoMap(
  target: Map<string, { updatedAt: number }>,
  items: readonly NoteVersionRecord[],
) {
  for (const note of items) {
    if (!note?.id || typeof note.updatedAt !== 'number') continue;
    const prev = target.get(note.id);
    if (!prev || note.updatedAt > prev.updatedAt) {
      target.set(note.id, { updatedAt: note.updatedAt });
    }
  }
}

/**
 * 顶层 MCP / 外部进程笔记写入同步桥。
 *
 * 挂载在 App 顶层，即使 NotesWorkspace 尚未懒加载也能把外部更新同步到
 * useNotesStore 与阅读器侧栏（useReaderNotes）。核心顺序为：
 * 先快照旧版本 Map，再刷新 store / 拉取全量笔记，最后精确 diff 并广播
 * NOTE_CHANGED_EVENT。
 */
export function startExternalNoteSyncBridge(deps: ExternalNoteSyncDeps = {}): () => void {
  const eventTarget = deps.eventTarget ?? (typeof window !== 'undefined' ? window : undefined);
  if (!eventTarget) {
    return () => undefined;
  }

  const getNotesState = deps.getNotesState ?? (() => useNotesStore.getState());
  const subscribeNotes =
    deps.subscribeNotes ??
    (typeof useNotesStore.subscribe === 'function'
      ? (listener: (state: { notes: Note[] }) => void) => useNotesStore.subscribe(listener)
      : undefined);
  const getReaderNotesState = deps.getReaderNotesState ?? (() => useReaderNotesStore.getState());
  const subscribeReaderNotes =
    deps.subscribeReaderNotes ??
    (typeof useReaderNotesStore.subscribe === 'function'
      ? (listener: (state: { notes: Note[] }) => void) => useReaderNotesStore.subscribe(listener)
      : undefined);
  const getTabsState = deps.getTabsState ?? (() => useTabsStore.getState());
  const resolveDirtyNoteDraft = deps.getDirtyNoteDraft ?? ((noteId: string) => findDirtyNoteDraft(noteId));
  const fetchAllNotes = deps.listAllNotes ?? (() => listAllNotes({}));
  const fetchNoteFolders = deps.listNoteFolders ?? (() => listNoteFolders());
  const broadcastNoteChanged = deps.emitNoteChanged ?? emitNoteChanged;
  const broadcastExternalDeleteConflict =
    deps.emitNoteExternalDeleteConflict ?? emitNoteExternalDeleteConflict;

  const knownNotes = new Map<string, { updatedAt: number }>();
  let hasNotesBaseline = false;
  let knownFoldersSignature: string | null = null;
  let running = false;
  let rerunRequested = false;
  let disposed = false;

  const handleExternallyDeletedNote = (
    tabsState: ReturnType<typeof getTabsState>,
    noteId: string,
  ) => {
    const hasOpenTab = tabsState.tabs.some((tab) => tab.type === 'note' && tab.noteId === noteId);
    const hasMountedEditor = (liveDirtyDraftProviders.get(noteId)?.size ?? 0) > 0;

    if (hasOpenTab || hasMountedEditor) {
      const dirtyDraft = resolveDirtyNoteDraft(noteId);
      if (dirtyDraft) {
        // S10：目标标签页/编辑器存在未保存脏草稿时，严禁直接 closeTab()，
        // 保留标签页与草稿内容并广播冲突事件供 NoteEditor 展示解决选项。
        setPendingExternalDeleteDraft(dirtyDraft);
        tabsState.setNoteTabExternalUpdate(noteId, true);
        broadcastExternalDeleteConflict(dirtyDraft, { sourceId: EXTERNAL_NOTE_WRITE_SOURCE_ID });
        return;
      }
    }

    clearPendingExternalDeleteDraft(noteId);
    tabsState.setNoteTabExternalUpdate(noteId, false);
    tabsState.closeTab(`note:${noteId}`);
    broadcastNoteChanged({
      action: 'deleted',
      noteId,
      sourceId: EXTERNAL_NOTE_WRITE_SOURCE_ID,
    });
  };

  const seedKnownFromStores = () => {
    mergeNotesIntoMap(knownNotes, getReaderNotesState().notes);
    mergeNotesIntoMap(knownNotes, getNotesState().notes);
    if (knownNotes.size > 0) {
      hasNotesBaseline = true;
    }
  };

  seedKnownFromStores();

  const unsubNotes = subscribeNotes?.((state) => {
    if (running) return;
    mergeNotesIntoMap(knownNotes, state.notes);
    if (state.notes.length > 0) {
      hasNotesBaseline = true;
    }
  });

  const unsubReaderNotes = subscribeReaderNotes?.((state) => {
    if (running) return;
    mergeNotesIntoMap(knownNotes, state.notes);
    if (state.notes.length > 0) {
      hasNotesBaseline = true;
    }
  });

  const handleLocalNoteChanged = (event: Event) => {
    const detail = (event as CustomEvent<NoteChangedEventDetail>).detail;
    if (!detail?.noteId) return;
    if (detail.sourceId === EXTERNAL_NOTE_WRITE_SOURCE_ID) return;

    if (detail.noteId.startsWith('folder:')) {
      knownFoldersSignature = null;
      return;
    }
    if (detail.noteId === EXTERNAL_NOTE_SYNC_EVENT_ID) return;

    if (detail.action === 'deleted') {
      knownNotes.delete(detail.noteId);
      clearPendingExternalDeleteDraft(detail.noteId);
      return;
    }

    if (isNoteEventRecord(detail.note)) {
      knownNotes.set(detail.note.id, { updatedAt: detail.note.updatedAt });
      hasNotesBaseline = true;
    } else if (typeof detail.updatedAt === 'number') {
      knownNotes.set(detail.noteId, { updatedAt: detail.updatedAt });
      hasNotesBaseline = true;
    }
  };

  const runSync = async () => {
    // 必须在 loadNotes() 之前快照旧版本，否则比对时新旧 updatedAt 恒等。
    const notesStateBefore = getNotesState();
    const readerStateBefore = getReaderNotesState();
    const previousNotes = new Map<string, { updatedAt: number }>(knownNotes);
    mergeNotesIntoMap(previousNotes, readerStateBefore.notes);
    mergeNotesIntoMap(previousNotes, notesStateBefore.notes);

    const hadBaseline = hasNotesBaseline || previousNotes.size > 0;
    const hadWorkspaceFilter = Boolean(
      notesStateBefore.search || notesStateBefore.tag || notesStateBefore.pageKind,
    );

    const [loadFailed, , unfilteredNotes, freshFolders] = await Promise.all([
      notesStateBefore.loadNotes().then(() => false).catch(() => true),
      notesStateBefore.refreshTags().catch(() => undefined),
      hadWorkspaceFilter ? fetchAllNotes().catch(() => null) : Promise.resolve<Note[] | null>(null),
      fetchNoteFolders().catch(() => null),
    ]);

    if (disposed) return;

    let freshNotes: Note[] | null = unfilteredNotes;
    if (freshNotes === null) {
      const notesStateAfter = getNotesState();
      const filterActiveAfter = Boolean(
        notesStateAfter.search || notesStateAfter.tag || notesStateAfter.pageKind,
      );
      const loadErrored = loadFailed || Boolean(notesStateAfter.error);
      if (!loadErrored && !filterActiveAfter) {
        freshNotes = notesStateAfter.notes;
      } else {
        freshNotes = await fetchAllNotes().catch(() => null);
      }
    }

    if (disposed) return;

    if (freshNotes !== null) {
      const freshById = new Map<string, Note>(freshNotes.map((note) => [note.id, note]));

      if (!hadBaseline) {
        // 冷启动（NotesWorkspace 与阅读器尚未拉取基线）：广播通用同步信号，让已挂载的阅读器侧栏立即刷新。
        if (freshNotes.length > 0) {
          broadcastNoteChanged({
            action: 'updated',
            noteId: EXTERNAL_NOTE_SYNC_EVENT_ID,
            sourceId: EXTERNAL_NOTE_WRITE_SOURCE_ID,
          });
        }

        const tabsState = getTabsState();
        for (const tab of tabsState.tabs) {
          if (tab.type !== 'note' || !tab.noteId) continue;
          if (!freshById.has(tab.noteId)) {
            handleExternallyDeletedNote(tabsState, tab.noteId);
          }
        }
      } else {
        for (const note of freshNotes) {
          clearPendingExternalDeleteDraft(note.id);
          const previous = previousNotes.get(note.id);
          if (!previous) {
            broadcastNoteChanged({
              action: 'created',
              noteId: note.id,
              note,
              updatedAt: note.updatedAt,
              sourceId: EXTERNAL_NOTE_WRITE_SOURCE_ID,
            });
            continue;
          }
          if (shouldNotifyExternalNoteChange(previous, note)) {
            broadcastNoteChanged({
              action: 'updated',
              noteId: note.id,
              note,
              updatedAt: note.updatedAt,
              sourceId: EXTERNAL_NOTE_WRITE_SOURCE_ID,
            });
          }
        }

        const tabsState = getTabsState();
        const handledDeleted = new Set<string>();
        for (const previousId of previousNotes.keys()) {
          if (freshById.has(previousId)) continue;
          handledDeleted.add(previousId);
          handleExternallyDeletedNote(tabsState, previousId);
        }
        for (const tab of tabsState.tabs) {
          if (tab.type !== 'note' || !tab.noteId) continue;
          if (freshById.has(tab.noteId) || handledDeleted.has(tab.noteId)) continue;
          handledDeleted.add(tab.noteId);
          handleExternallyDeletedNote(tabsState, tab.noteId);
        }
      }

      knownNotes.clear();
      for (const note of freshNotes) {
        knownNotes.set(note.id, { updatedAt: note.updatedAt });
      }
      hasNotesBaseline = true;
    }

    if (freshFolders !== null) {
      const nextSignature = buildFoldersSignature(freshFolders);
      if (knownFoldersSignature === null || knownFoldersSignature !== nextSignature) {
        knownFoldersSignature = nextSignature;
        broadcastNoteChanged({
          action: 'updated',
          noteId: EXTERNAL_NOTE_FOLDERS_EVENT_ID,
          sourceId: EXTERNAL_NOTE_WRITE_SOURCE_ID,
        });
      }
    }
  };

  const scheduleSync = () => {
    if (disposed) return;
    if (running) {
      rerunRequested = true;
      return;
    }
    running = true;
    void runSync().finally(() => {
      running = false;
      if (rerunRequested && !disposed) {
        rerunRequested = false;
        scheduleSync();
      }
    });
  };

  eventTarget.addEventListener(NOTE_CHANGED_EVENT, handleLocalNoteChanged);
  eventTarget.addEventListener(EXTERNAL_NOTES_WRITE_EVENT, scheduleSync);

  return () => {
    disposed = true;
    unsubNotes?.();
    unsubReaderNotes?.();
    eventTarget.removeEventListener(NOTE_CHANGED_EVENT, handleLocalNoteChanged);
    eventTarget.removeEventListener(EXTERNAL_NOTES_WRITE_EVENT, scheduleSync);
  };
}

export function useExternalNoteSyncBridge(deps?: ExternalNoteSyncDeps) {
  useEffect(() => startExternalNoteSyncBridge(deps), [deps]);
}
