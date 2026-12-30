import { useCallback, useEffect, useState, type MutableRefObject } from 'react';
import { AlertTriangle, Download, FilePlus2, Trash2 } from 'lucide-react';
import { emitNoteChanged } from '../../app/appEvents';
import { selectSaveFilePath, writeLocalTextFile } from '../../services/desktop';
import { createNote } from '../../services/notes';
import { useNotesStore } from '../../stores/useNotesStore';
import { useTabsStore } from '../../stores/useTabsStore';
import type { Note, NoteAnchor, NotePageKind } from '../../types/notes';
import { Button } from '../../ui/button';
import { confirmAction } from '../../ui/confirmHost';
import { toast } from '../../ui/toast';
import {
  NOTE_EXTERNAL_DELETE_CONFLICT_EVENT,
  type ExternalDeletedDirtyNoteDraft,
  type NoteExternalDeleteConflictEventDetail,
} from './noteExternalDeleteContract';
import {
  clearNoteEditorDraft,
  mergeAnchors,
  readNoteEditorDraft,
  type EditorSnapshot,
  type NoteEditorSnapshotTracker,
} from './noteEditorUtils';
import {
  collectText,
  extractNoteAnchorIds,
  extractPaperRefs,
  extractWikiTitles,
  titleFromNoteContent,
} from './notesTiptap';
import { noteErrorMessage, type LocaleText } from './notesText';
import { normalizeTagInput } from './noteUtils';

const EXTERNAL_NOTE_WRITE_SOURCE_ID = 'external-write';
const LIVE_DIRTY_DRAFTS_SYMBOL = Symbol.for('paperquay.liveDirtyNoteDrafts');
const PENDING_EXTERNAL_DELETE_DRAFTS_SYMBOL = Symbol.for('paperquay.pendingExternalDeleteDrafts');

interface LiveDirtyNoteDraftProvider {
  isDirty: () => boolean;
  getDraft: () => ExternalDeletedDirtyNoteDraft | null;
}

function registerLiveDirtyNoteDraft(noteId: string, provider: LiveDirtyNoteDraftProvider): () => void {
  if (!noteId) return () => undefined;
  const host = globalThis as Record<symbol, unknown>;
  let map = host[LIVE_DIRTY_DRAFTS_SYMBOL] as Map<string, Set<LiveDirtyNoteDraftProvider>> | undefined;
  if (!map) {
    map = new Map();
    host[LIVE_DIRTY_DRAFTS_SYMBOL] = map;
  }
  let set = map.get(noteId);
  if (!set) {
    set = new Set();
    map.set(noteId, set);
  }
  set.add(provider);
  return () => {
    const current = map?.get(noteId);
    if (!current) return;
    current.delete(provider);
    if (current.size === 0) map?.delete(noteId);
  };
}

function getPendingExternalDeleteDraft(noteId: string): ExternalDeletedDirtyNoteDraft | null {
  const map = (globalThis as Record<symbol, unknown>)[PENDING_EXTERNAL_DELETE_DRAFTS_SYMBOL] as
    | Map<string, ExternalDeletedDirtyNoteDraft>
    | undefined;
  return map?.get(noteId) ?? null;
}

function clearPendingExternalDeleteDraft(noteId: string): void {
  const map = (globalThis as Record<symbol, unknown>)[PENDING_EXTERNAL_DELETE_DRAFTS_SYMBOL] as
    | Map<string, ExternalDeletedDirtyNoteDraft>
    | undefined;
  map?.delete(noteId);
}

export interface UseNoteExternalDeleteOptions {
  note: Note | null;
  l: LocaleText;
  title: string;
  tagText: string;
  color: string;
  pageKind: NotePageKind | null;
  dirtyRef: MutableRefObject<boolean>;
  metadataDraftRef: MutableRefObject<{
    title: string;
    tagText: string;
    color: string;
    pageKind: NotePageKind | null;
  }>;
  snapshotTrackerRef: MutableRefObject<NoteEditorSnapshotTracker | null>;
  editorSourceIdRef: MutableRefObject<string>;
  pendingAnchorsRef: MutableRefObject<Map<string, NoteAnchor>>;
  flushSnapshot: () => EditorSnapshot;
  setExternalUpdateAvailable: (value: boolean) => void;
  setExternalUpdateState: (value: boolean, noteId?: string) => void;
  setLiveDirty: (value: boolean) => void;
  onExternalUpdateChange?: (noteId: string, externalUpdate: boolean) => void;
  onOpenNote?: (noteId: string, heading?: string) => void;
}

export function useNoteExternalDelete({
  note,
  l,
  title,
  tagText,
  color,
  pageKind,
  dirtyRef,
  metadataDraftRef,
  snapshotTrackerRef,
  editorSourceIdRef,
  pendingAnchorsRef,
  flushSnapshot,
  setExternalUpdateAvailable,
  setExternalUpdateState,
  setLiveDirty,
  onExternalUpdateChange,
  onOpenNote,
}: UseNoteExternalDeleteOptions) {
  const [externalDeleteDraft, setExternalDeleteDraft] = useState<ExternalDeletedDirtyNoteDraft | null>(() => (
    note?.id ? getPendingExternalDeleteDraft(note.id) : null
  ));
  const [externalDeleteBusy, setExternalDeleteBusy] = useState(false);

  // S10：同步挂起的外部删除冲突草稿，并向外部同步桥注册实时脏草稿探测回调。
  useEffect(() => {
    const noteId = note?.id ?? null;
    if (!noteId) {
      setExternalDeleteDraft(null);
      return undefined;
    }

    const pending = getPendingExternalDeleteDraft(noteId);
    setExternalDeleteDraft(pending);

    const handleExternalDeleteConflict = (event: Event) => {
      const detail = (event as CustomEvent<NoteExternalDeleteConflictEventDetail>).detail;
      if (!detail?.draft || detail.draft.noteId !== noteId) return;
      setExternalDeleteDraft(detail.draft);
      setExternalUpdateAvailable(true);
      onExternalUpdateChange?.(noteId, true);
    };

    const unregisterProvider = registerLiveDirtyNoteDraft(noteId, {
      isDirty: () => Boolean(dirtyRef.current || snapshotTrackerRef.current?.hasPending()),
      getDraft: () => {
        const snapshot = flushSnapshot();
        return {
          noteId,
          title: metadataDraftRef.current.title,
          contentJson: snapshot.contentJson,
          deletedAt: Date.now(),
        };
      },
    });

    window.addEventListener(NOTE_EXTERNAL_DELETE_CONFLICT_EVENT, handleExternalDeleteConflict);
    return () => {
      unregisterProvider();
      window.removeEventListener(NOTE_EXTERNAL_DELETE_CONFLICT_EVENT, handleExternalDeleteConflict);
    };
  }, [
    dirtyRef,
    flushSnapshot,
    metadataDraftRef,
    note?.id,
    onExternalUpdateChange,
    setExternalUpdateAvailable,
    snapshotTrackerRef,
  ]);

  const handleSaveExternalDeletedAsNew = useCallback(async () => {
    if (!note || externalDeleteBusy) return;
    setExternalDeleteBusy(true);
    try {
      const snapshot = flushSnapshot();
      const contentText = snapshot.contentText || collectText(snapshot.contentJson);
      const nextTitle = title.trim() || titleFromNoteContent(contentText) || l('未命名笔记', 'Untitled note');
      const nextTags = normalizeTagInput(tagText);
      const contentAnchorIds = extractNoteAnchorIds(snapshot.contentJson);
      const savedDraft = readNoteEditorDraft(editorSourceIdRef.current, note.id);
      const nextPendingAnchors = [...(savedDraft?.pendingAnchors ?? []), ...pendingAnchorsRef.current.values()].filter((anchor) =>
        contentAnchorIds.has(anchor.id),
      );
      const nextAnchors = mergeAnchors(nextPendingAnchors, note.anchors).filter((anchor) =>
        contentAnchorIds.has(anchor.id),
      );
      const created = await createNote(
        {
          paperId: note.paperId || 'global-notes',
          type: note.type || 'standalone',
          pageKind,
          title: nextTitle,
          content: contentText,
          contentJson: snapshot.contentJson,
          contentHtml: snapshot.contentHtml,
          contentText,
          anchors: nextAnchors,
          pdfLocation: nextAnchors.find((anchor) => anchor.pdfLocation)?.pdfLocation ?? null,
          tags: nextTags,
          color,
          linkedNoteTitles: extractWikiTitles(contentText),
          linkedPaperIds: extractPaperRefs(contentText),
          folderId: note.folderId ?? null,
          wordCount: snapshot.wordCount,
        },
        { sourceId: editorSourceIdRef.current },
      );
      clearNoteEditorDraft(editorSourceIdRef.current, note.id);
      clearPendingExternalDeleteDraft(note.id);
      setExternalDeleteDraft(null);
      setExternalUpdateState(false, note.id);
      setLiveDirty(false);
      useTabsStore.getState().closeTab(`note:${note.id}`);
      void useNotesStore.getState().loadNotes();
      if (onOpenNote) {
        onOpenNote(created.id);
      } else {
        useTabsStore.getState().openNoteTab(created.id, created.title || l('未命名笔记', 'Untitled note'));
      }
      toast.success(l('已另存为新笔记', 'Saved as a new note'));
    } catch (error) {
      toast.error(noteErrorMessage(error, l));
    } finally {
      setExternalDeleteBusy(false);
    }
  }, [
    color,
    editorSourceIdRef,
    externalDeleteBusy,
    flushSnapshot,
    l,
    note,
    onOpenNote,
    pageKind,
    pendingAnchorsRef,
    setExternalUpdateState,
    setLiveDirty,
    tagText,
    title,
  ]);

  const handleExportExternalDeletedDraft = useCallback(async () => {
    if (!note || externalDeleteBusy) return;
    setExternalDeleteBusy(true);
    try {
      const snapshot = flushSnapshot();
      const contentText = snapshot.contentText || collectText(snapshot.contentJson);
      const exportedTitle = title.trim() || note.title.trim() || l('未命名笔记', 'Untitled note');
      const safeFileBase = exportedTitle.replace(/[\\/:*?"<>|]+/g, '_').slice(0, 80) || 'note-draft';
      const markdown = `# ${exportedTitle}\n\n${contentText}\n`;
      const targetPath = await selectSaveFilePath({
        suggestedFileName: `${safeFileBase}.md`,
        filterName: 'Markdown',
        extensions: ['md'],
      });
      if (!targetPath) return;
      await writeLocalTextFile(targetPath, markdown);
      toast.success(l('草稿已导出为 Markdown 文件', 'Draft exported as a Markdown file'));
    } catch (error) {
      toast.error(noteErrorMessage(error, l));
    } finally {
      setExternalDeleteBusy(false);
    }
  }, [externalDeleteBusy, flushSnapshot, l, note, title]);

  const handleDiscardExternalDeletedDraft = useCallback(async () => {
    if (!note || externalDeleteBusy) return;
    const confirmed = await confirmAction({
      title: l('丢弃未保存草稿？', 'Discard unsaved draft?'),
      description: l(
        '丢弃后将关闭此标签页且无法恢复当前未保存的草稿内容。',
        'Discarding will close this tab and permanently remove your unsaved draft.',
      ),
      confirmLabel: l('丢弃草稿', 'Discard draft'),
      danger: true,
    });
    if (!confirmed) return;
    clearNoteEditorDraft(editorSourceIdRef.current, note.id);
    clearPendingExternalDeleteDraft(note.id);
    setExternalDeleteDraft(null);
    setExternalUpdateState(false, note.id);
    setLiveDirty(false);
    useTabsStore.getState().closeTab(`note:${note.id}`);
    emitNoteChanged({
      action: 'deleted',
      noteId: note.id,
      sourceId: EXTERNAL_NOTE_WRITE_SOURCE_ID,
    });
  }, [editorSourceIdRef, externalDeleteBusy, l, note, setExternalUpdateState, setLiveDirty]);

  return {
    externalDeleteDraft,
    externalDeleteBusy,
    handleSaveExternalDeletedAsNew,
    handleExportExternalDeletedDraft,
    handleDiscardExternalDeletedDraft,
  };
}

export interface NoteExternalDeleteBannerProps {
  l: LocaleText;
  busy: boolean;
  onSaveAsNew: () => void;
  onExportDraft: () => void;
  onDiscard: () => void;
}

export function NoteExternalDeleteBanner({
  l,
  busy,
  onSaveAsNew,
  onExportDraft,
  onDiscard,
}: NoteExternalDeleteBannerProps) {
  return (
    <div
      role="alert"
      data-testid="note-external-delete-conflict-banner"
      className="flex flex-wrap items-start gap-3 border-b border-[var(--pq-border)] bg-[var(--pq-error-bg)] px-4 py-2.5 text-xs text-[var(--pq-text)]"
    >
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--pq-danger)]" strokeWidth={1.8} />
      <div className="min-w-0 flex-1">
        <div className="font-medium text-[var(--pq-text)]">
          {l('此笔记已被外部删除', 'This note was deleted externally')}
        </div>
        <div className="mt-0.5 leading-5 text-[var(--pq-text-muted)]">
          {l(
            '为避免丢失未保存内容，已保留当前标签页和草稿。请选择另存为新笔记、导出草稿或丢弃。',
            'Your tab and unsaved draft have been kept to prevent data loss. Save as a new note, export the draft, or discard it.',
          )}
        </div>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
        <Button
          size="sm"
          variant="primary"
          disabled={busy}
          onClick={onSaveAsNew}
        >
          <FilePlus2 className="h-3.5 w-3.5" strokeWidth={1.8} />
          {l('另存为新笔记', 'Save as new note')}
        </Button>
        <Button
          size="sm"
          disabled={busy}
          onClick={onExportDraft}
        >
          <Download className="h-3.5 w-3.5" strokeWidth={1.8} />
          {l('导出草稿', 'Export draft')}
        </Button>
        <Button
          size="sm"
          disabled={busy}
          onClick={onDiscard}
        >
          <Trash2 className="h-3.5 w-3.5" strokeWidth={1.8} />
          {l('丢弃', 'Discard')}
        </Button>
      </div>
    </div>
  );
}
