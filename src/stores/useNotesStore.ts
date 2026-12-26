import { create } from 'zustand';
import type { CreateNoteRequest, ListNotesRequest, Note, NoteTagSummary, UpdateNoteRequest } from '../types/notes';
import {
  createNote,
  deleteNote,
  listAllNotes,
  searchNotes,
  listNoteTags,
  type NoteMutationOptions,
  updateNote,
} from '../services/notes';
import { resolveNextActiveNoteId } from './notesSelection.ts';

export const GLOBAL_NOTES_PAPER_ID = 'global-notes';
export const NOTES_STORE_SOURCE_ID = 'paperquay:notes-store';

// 搜索/标签切换会连续触发 loadNotes；用代次丢弃旧请求的晚到分页结果，
// 避免旧结果覆盖新筛选。
let notesLoadGeneration = 0;

// 追踪当前 store 正在进行的写操作 sourceId，便于在同步广播 NOTE_CHANGED_EVENT 时识别自身回声。
const inFlightMutationSourceCounts = new Map<string, number>();

function trackMutationSourceStart(sourceId: string): void {
  inFlightMutationSourceCounts.set(sourceId, (inFlightMutationSourceCounts.get(sourceId) ?? 0) + 1);
}

function trackMutationSourceEnd(sourceId: string): void {
  const remaining = (inFlightMutationSourceCounts.get(sourceId) ?? 1) - 1;
  if (remaining <= 0) {
    inFlightMutationSourceCounts.delete(sourceId);
  } else {
    inFlightMutationSourceCounts.set(sourceId, remaining);
  }
}

function compareWorkspaceNotes(left: Note, right: Note): number {
  const pinnedDiff = Number(Boolean(right.isPinned)) - Number(Boolean(left.isPinned));
  if (pinnedDiff !== 0) return pinnedDiff;
  return (right.updatedAt ?? 0) - (left.updatedAt ?? 0);
}

/** error 字段只存稳定码（供 noteErrorMessage 映射），不存后端原始 message。 */
function resolveErrorCode(error: unknown, fallbackCode: string): string {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && code) return code;
  }

  const message = error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : '';
  const match = /^\s*([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b/.exec(message);
  return match ? match[1] : fallbackCode;
}

interface NotesState {
  notes: Note[];
  tags: NoteTagSummary[];
  activeNoteId: string | null;
  search: string;
  pageKind: Note['pageKind'];
  setPageKind: (kind: Note['pageKind']) => void;
  channels: Record<string, string[]>;
  tag: string | null;
  loading: boolean;
  savingCount: number;
  saving: boolean;
  error: string;
  sourceId: string;
  isOwnNoteChange: (detail?: { sourceId?: string | null } | null) => boolean;
  setActiveNoteId: (noteId: string | null) => void;
  setSearch: (search: string) => void;
  setTag: (tag: string | null) => void;
  loadNotes: (request?: ListNotesRequest) => Promise<void>;
  refreshTags: () => Promise<void>;
  createWorkspaceNote: (draft?: Partial<CreateNoteRequest>, options?: NoteMutationOptions) => Promise<Note>;
  updateWorkspaceNote: (noteId: string, patch: UpdateNoteRequest, options?: NoteMutationOptions) => Promise<Note>;
  deleteWorkspaceNote: (noteId: string, options?: NoteMutationOptions) => Promise<void>;
}

export const useNotesStore = create<NotesState>()((set, get) => {
  const beginSaving = () => {
    set((state) => {
      const nextCount = Math.max(0, state.savingCount) + 1;
      return { savingCount: nextCount, saving: nextCount > 0, error: '' };
    });
  };

  const endSaving = () => {
    set((state) => {
      const nextCount = Math.max(0, state.savingCount - 1);
      return { savingCount: nextCount, saving: nextCount > 0 };
    });
  };

  return {
    notes: [],
    tags: [],
    activeNoteId: null,
    search: '',
    pageKind: null,
    setPageKind: (pageKind) => set({ pageKind }),
    channels: {},
    tag: null,
    loading: false,
    savingCount: 0,
    saving: false,
    error: '',
    sourceId: NOTES_STORE_SOURCE_ID,

    isOwnNoteChange: (detail) => {
      const sourceId = detail?.sourceId;
      if (!sourceId) return false;
      return sourceId === NOTES_STORE_SOURCE_ID || (inFlightMutationSourceCounts.get(sourceId) ?? 0) > 0;
    },

    setActiveNoteId: (noteId) => set({ activeNoteId: noteId }),
    setSearch: (search) => set({ search }),
    setTag: (tag) => set({ tag }),

    async loadNotes(request = {}) {
      const { search, tag, pageKind, notes: previousNotes, activeNoteId: previousActiveNoteId } = get();
      const generation = notesLoadGeneration + 1;
      notesLoadGeneration = generation;
      let receivedPartialPage = false;
      set({ loading: true, error: '' });

      try {
        const { search: query, ...scope } = { search, tag: tag || undefined, pageKind: pageKind || undefined, ...request };
        if (query?.trim()) {
          const result = await searchNotes({ ...scope, query: query.trim(), mode: 'hybrid', limit: 100 });
          if (notesLoadGeneration !== generation) return;
          set({
            notes: result.notes,
            channels: Object.fromEntries(result.notes.map((item) => [item.id, item.channels])),
          });
          return;
        }
        const notes = await listAllNotes(
          scope,
          {
            onPage: (_page, accumulated) => {
              if (notesLoadGeneration !== generation) return;
              receivedPartialPage = true;
              set({ notes: accumulated });
            },
          },
        );

        if (notesLoadGeneration !== generation) return;
        set((state) => ({
          notes,
          channels: {},
          activeNoteId: resolveNextActiveNoteId(state.activeNoteId, notes),
        }));
      } catch (error) {
        if (notesLoadGeneration !== generation) return;
        set((state) => ({
          notes: receivedPartialPage ? previousNotes : state.notes,
          activeNoteId: receivedPartialPage ? previousActiveNoteId : state.activeNoteId,
          error: resolveErrorCode(error, 'NOTES_LIST_FAILED'),
        }));
      } finally {
        if (notesLoadGeneration === generation) set({ loading: false });
      }
    },

    async refreshTags() {
      try {
        set({ tags: await listNoteTags() });
      } catch {
        set({ tags: [] });
      }
    },

    async createWorkspaceNote(draft = {}, options = {}) {
      const effectiveSourceId = options.sourceId ?? NOTES_STORE_SOURCE_ID;
      const effectiveOptions: NoteMutationOptions = { ...options, sourceId: effectiveSourceId };
      trackMutationSourceStart(effectiveSourceId);
      beginSaving();

      try {
        const note = await createNote(
          {
            paperId: draft.paperId || GLOBAL_NOTES_PAPER_ID,
            type: draft.type || 'standalone',
            pageKind: draft.pageKind ?? null,
            // 空标题不再回退成中文哨兵：未命名笔记由展示层按界面语言渲染。
            title: draft.title ?? '',
            content: draft.content ?? '',
            contentJson: draft.contentJson ?? null,
            contentHtml: draft.contentHtml ?? null,
            contentText: draft.contentText ?? '',
            excerpt: draft.excerpt ?? null,
            pdfLocation: draft.pdfLocation ?? null,
            anchors: draft.anchors ?? [],
            tags: draft.tags ?? [],
            color: draft.color || '#f3f4f6',
            linkedNoteIds: draft.linkedNoteIds ?? [],
            linkedPaperIds: draft.linkedPaperIds ?? [],
            linkedNoteTitles: draft.linkedNoteTitles ?? [],
            linkedPaperId: draft.linkedPaperId ?? null,
            folderId: draft.folderId ?? null,
            wordCount: draft.wordCount ?? 0,
            isFavorite: draft.isFavorite ?? false,
            isPinned: draft.isPinned ?? false,
          },
          effectiveOptions,
        );

        set((state) => ({
          notes: state.search.trim() ? state.notes
            : [note, ...state.notes.filter((item) => item.id !== note.id)].sort(compareWorkspaceNotes),
          activeNoteId: note.id,
        }));
        const { search, tag, pageKind, loadNotes, refreshTags } = get();
        if (search.trim() || tag || pageKind) void loadNotes();
        void refreshTags();
        return note;
      } catch (error) {
        const code = resolveErrorCode(error, 'NOTE_CREATE_FAILED');
        set({ error: code });
        throw error instanceof Error ? error : new Error(code);
      } finally {
        trackMutationSourceEnd(effectiveSourceId);
        endSaving();
      }
    },

    async updateWorkspaceNote(noteId, patch, options = {}) {
      const effectiveSourceId = options.sourceId ?? NOTES_STORE_SOURCE_ID;
      const effectiveOptions: NoteMutationOptions = { ...options, sourceId: effectiveSourceId };
      trackMutationSourceStart(effectiveSourceId);
      beginSaving();

      try {
        const note = await updateNote(noteId, patch, effectiveOptions);

        set((state) => {
          const notes = state.notes.map((item) => (item.id === note.id ? note : item));
          return { notes: state.search.trim() ? notes : notes.sort(compareWorkspaceNotes) };
        });
        const { search, tag, pageKind, loadNotes, refreshTags } = get();
        if (search.trim() || tag || pageKind) void loadNotes();
        void refreshTags();
        return note;
      } catch (error) {
        const code = resolveErrorCode(error, 'NOTE_UPDATE_FAILED');
        set({ error: code });
        throw error instanceof Error ? error : new Error(code);
      } finally {
        trackMutationSourceEnd(effectiveSourceId);
        endSaving();
      }
    },

    async deleteWorkspaceNote(noteId, options = {}) {
      const effectiveSourceId = options.sourceId ?? NOTES_STORE_SOURCE_ID;
      const effectiveOptions: NoteMutationOptions = { ...options, sourceId: effectiveSourceId };
      trackMutationSourceStart(effectiveSourceId);
      beginSaving();

      try {
        await deleteNote(noteId, effectiveOptions);
        set((state) => {
          const notes = state.notes.filter((note) => note.id !== noteId);
          return {
            notes,
            activeNoteId: state.activeNoteId === noteId ? notes[0]?.id ?? null : state.activeNoteId,
          };
        });
        void get().refreshTags();
      } catch (error) {
        const code = resolveErrorCode(error, 'NOTE_DELETE_FAILED');
        set({ error: code });
        throw error instanceof Error ? error : new Error(code);
      } finally {
        trackMutationSourceEnd(effectiveSourceId);
        endSaving();
      }
    },
  };
});
