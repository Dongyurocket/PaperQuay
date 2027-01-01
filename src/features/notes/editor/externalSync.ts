import { useCallback, useEffect, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type { Editor } from '@tiptap/core';
import { NOTE_CHANGED_EVENT, type NoteChangedEventDetail } from '../../../app/appEvents';
import type { Note, NoteAnchor, NotePageKind } from '../../../types/notes';
import { confirmAction } from '../../../ui/confirmHost';
import {
  clearNoteEditorDraft,
  fastSignature,
  isNoteRecord,
  snapshotFromNote,
  type ContentSnapshot,
  type EditorSnapshot,
} from '../noteEditorUtils';
import { normalizeEditableNoteTitle } from './draftRestore';

type LocaleText = (zh: string, en: string) => string;

export function isMetadataOnlyNoteUpdate({
  incomingSignature,
  localSignature,
  lastSavedSignature,
}: {
  incomingSignature: string;
  localSignature: string;
  lastSavedSignature: string;
}): boolean {
  return incomingSignature === localSignature || incomingSignature === lastSavedSignature;
}

export interface UseNoteExternalUpdateSyncOptions {
  note: Note | null;
  editor: Editor | null;
  l: LocaleText;
  dirty: boolean;
  externalUpdateNote: Note | null;
  metadataDraftRef: MutableRefObject<{
    title: string;
    tagText: string;
    color: string;
    pageKind: NotePageKind | null;
  }>;
  editorSourceIdRef: MutableRefObject<string>;
  loadedNoteIdRef: MutableRefObject<string | null>;
  appliedUpdatedAtRef: MutableRefObject<number | null>;
  lastSavedSignatureRef: MutableRefObject<string>;
  externalNoteRef: MutableRefObject<Note | null>;
  snapshotRef: MutableRefObject<EditorSnapshot>;
  contentRef: MutableRefObject<ContentSnapshot>;
  editRevisionRef: MutableRefObject<number>;
  pendingAnchorsRef: MutableRefObject<Map<string, NoteAnchor>>;
  flushContentSnapshot: () => ContentSnapshot;
  clearPendingDraftSync: () => void;
  setExternalUpdateState: (value: boolean, noteId?: string) => void;
  setTitle: Dispatch<SetStateAction<string>>;
  setTagText: Dispatch<SetStateAction<string>>;
  setColor: Dispatch<SetStateAction<string>>;
  setPageKind: Dispatch<SetStateAction<NotePageKind | null>>;
  setPendingAnchors: Dispatch<SetStateAction<NoteAnchor[]>>;
  setLiveDirty: Dispatch<SetStateAction<boolean>>;
  setRevision: Dispatch<SetStateAction<number>>;
  onExternalUpdateApply?: (note: Note) => void;
}

export function useNoteExternalUpdateSync({
  note,
  editor,
  l,
  dirty,
  externalUpdateNote,
  metadataDraftRef,
  editorSourceIdRef,
  loadedNoteIdRef,
  appliedUpdatedAtRef,
  lastSavedSignatureRef,
  externalNoteRef,
  snapshotRef,
  contentRef,
  editRevisionRef,
  pendingAnchorsRef,
  flushContentSnapshot,
  clearPendingDraftSync,
  setExternalUpdateState,
  setTitle,
  setTagText,
  setColor,
  setPageKind,
  setPendingAnchors,
  setLiveDirty,
  setRevision,
  onExternalUpdateApply,
}: UseNoteExternalUpdateSyncOptions) {
  useEffect(() => {
    if (!note) {
      setExternalUpdateState(false, loadedNoteIdRef.current ?? undefined);
      appliedUpdatedAtRef.current = null;
      return;
    }

    const handleNoteChanged = (event: Event) => {
      const detail = (event as CustomEvent<NoteChangedEventDetail>).detail;
      if (!detail || detail.noteId !== note.id) return;
      if (detail.sourceId && detail.sourceId === editorSourceIdRef.current) return;
      if (detail.action === 'deleted') return;

      const nextUpdatedAt = detail.updatedAt ?? (detail.note as Note | undefined)?.updatedAt ?? 0;
      const appliedUpdatedAt = appliedUpdatedAtRef.current ?? 0;

      if (isNoteRecord(detail.note, note.id)) {
        const incomingNote = detail.note;
        const incomingSnapshot = snapshotFromNote(incomingNote);
        const incomingSignature = fastSignature({
          title: normalizeEditableNoteTitle(incomingNote.title),
          tagText: incomingNote.tags.join(', '),
          color: incomingNote.color ?? '#fef3c7',
          pageKind: incomingNote.pageKind,
          contentJson: incomingSnapshot.contentJson,
          contentText: incomingSnapshot.contentText,
        });
        const localContent = flushContentSnapshot();
        const draft = metadataDraftRef.current;
        const localSignature = fastSignature({
          title: draft.title,
          tagText: draft.tagText,
          color: draft.color,
          pageKind: draft.pageKind,
          contentJson: localContent.contentJson,
          contentText: localContent.contentText,
        });

        if (isMetadataOnlyNoteUpdate({
          incomingSignature,
          localSignature,
          lastSavedSignature: lastSavedSignatureRef.current,
        })) {
          if (nextUpdatedAt > appliedUpdatedAt) {
            appliedUpdatedAtRef.current = nextUpdatedAt;
          }
          return;
        }

        externalNoteRef.current = incomingNote;
        setExternalUpdateState(true, note.id);
        return;
      }

      if (nextUpdatedAt && nextUpdatedAt <= appliedUpdatedAt) return;
      setExternalUpdateState(true, note.id);
    };

    window.addEventListener(NOTE_CHANGED_EVENT, handleNoteChanged);
    return () => window.removeEventListener(NOTE_CHANGED_EVENT, handleNoteChanged);
  }, [
    appliedUpdatedAtRef,
    editorSourceIdRef,
    externalNoteRef,
    flushContentSnapshot,
    lastSavedSignatureRef,
    loadedNoteIdRef,
    metadataDraftRef,
    note,
    setExternalUpdateState,
  ]);

  useEffect(() => {
    if (!note || !isNoteRecord(externalUpdateNote, note.id)) return;

    const incomingSnapshot = snapshotFromNote(externalUpdateNote);
    const incomingSignature = fastSignature({
      title: normalizeEditableNoteTitle(externalUpdateNote.title),
      tagText: externalUpdateNote.tags.join(', '),
      color: externalUpdateNote.color ?? '#fef3c7',
      pageKind: externalUpdateNote.pageKind,
      contentJson: incomingSnapshot.contentJson,
      contentText: incomingSnapshot.contentText,
    });
    const localContent = flushContentSnapshot();
    const localSignature = fastSignature({
      title: metadataDraftRef.current.title,
      tagText: metadataDraftRef.current.tagText,
      color: metadataDraftRef.current.color,
      pageKind: metadataDraftRef.current.pageKind,
      contentJson: localContent.contentJson,
      contentText: localContent.contentText,
    });
    const appliedUpdatedAt = appliedUpdatedAtRef.current ?? 0;

    if (isMetadataOnlyNoteUpdate({
      incomingSignature,
      localSignature,
      lastSavedSignature: lastSavedSignatureRef.current,
    })) {
      if (externalUpdateNote.updatedAt && externalUpdateNote.updatedAt > appliedUpdatedAt) {
        appliedUpdatedAtRef.current = externalUpdateNote.updatedAt;
      }
      return;
    }

    if (!externalUpdateNote.updatedAt || externalUpdateNote.updatedAt >= appliedUpdatedAt) {
      externalNoteRef.current = externalUpdateNote;
      setExternalUpdateState(true, note.id);
    }
  }, [
    appliedUpdatedAtRef,
    externalNoteRef,
    externalUpdateNote,
    flushContentSnapshot,
    lastSavedSignatureRef,
    metadataDraftRef,
    note,
    setExternalUpdateState,
  ]);

  const refreshFromExternalUpdate = useCallback(async (restored?: Note) => {
    if (!restored && dirty && !(await confirmAction({
      title: l('丢弃未保存的编辑？', 'Discard unsaved edits?'),
      description: l('刷新会丢弃当前未保存的编辑，确定继续？', 'Refreshing will discard your unsaved edits. Continue?'),
      danger: true,
    }))) return;
    const incomingNote = restored ?? (
      note && isNoteRecord(externalUpdateNote, note.id)
        ? externalUpdateNote
        : externalNoteRef.current ?? note);
    if (!incomingNote) return;

    const incomingSnapshot = snapshotFromNote(incomingNote);
    const nextTitle = normalizeEditableNoteTitle(incomingNote.title);
    const nextTagText = incomingNote.tags.join(', ');
    const nextColor = incomingNote.color ?? '#fef3c7';

    setTitle(nextTitle);
    setTagText(nextTagText);
    setColor(nextColor);
    setPageKind(incomingNote.pageKind);
    if (editor && !editor.isDestroyed) {
      editor.commands.setContent(incomingSnapshot.contentJson, { emitUpdate: false });
    }
    clearPendingDraftSync();
    snapshotRef.current = incomingSnapshot;
    contentRef.current = {
      contentJson: incomingSnapshot.contentJson,
      contentText: incomingSnapshot.contentText,
    };
    loadedNoteIdRef.current = incomingNote.id;
    appliedUpdatedAtRef.current = incomingNote.updatedAt ?? null;
    lastSavedSignatureRef.current = fastSignature({
      title: nextTitle,
      tagText: nextTagText,
      color: nextColor,
      pageKind: incomingNote.pageKind,
      contentJson: incomingSnapshot.contentJson,
      contentText: incomingSnapshot.contentText,
    });
    editRevisionRef.current += 1;
    pendingAnchorsRef.current.clear();
    setPendingAnchors([]);
    externalNoteRef.current = null;
    clearNoteEditorDraft(editorSourceIdRef.current, incomingNote.id);
    setExternalUpdateState(false, incomingNote.id);
    onExternalUpdateApply?.(incomingNote);
    setLiveDirty(false);
    setRevision((value) => value + 1);
  }, [
    appliedUpdatedAtRef,
    clearPendingDraftSync,
    contentRef,
    dirty,
    editRevisionRef,
    editor,
    editorSourceIdRef,
    externalNoteRef,
    externalUpdateNote,
    l,
    lastSavedSignatureRef,
    loadedNoteIdRef,
    note,
    onExternalUpdateApply,
    pendingAnchorsRef,
    setColor,
    setExternalUpdateState,
    setLiveDirty,
    setPageKind,
    setPendingAnchors,
    setRevision,
    setTagText,
    setTitle,
    snapshotRef,
  ]);

  return { refreshFromExternalUpdate };
}
