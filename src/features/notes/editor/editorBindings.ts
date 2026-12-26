import type { Editor } from '@tiptap/core';
import { useCallback, useEffect, useRef, useState, type MutableRefObject, type MouseEvent as ReactMouseEvent } from 'react';
import { NOTE_CHANGED_EVENT, type NoteChangedEventDetail } from '../../../app/appEvents';
import { useLocaleText } from '../../../i18n/uiLanguage';
import { listAllNotes } from '../../../services/notes';
import type { LiteraturePaper } from '../../../types/library';
import type { Note } from '../../../types/notes';
import { toast } from '../../../ui/toast';
import { clampDocPosition, getEditorContextAtPoint, type NoteEditorContextMenuState } from '../noteEditorBlockUtils';
import { isNoteRecord } from '../noteEditorUtils';
import { noteErrorMessage } from '../notesText';

export function useReferenceRefresh(editor: Editor | null, papers: LiteraturePaper[], notes: Note[],
  filtered: boolean, titleIndex: MutableRefObject<Map<string, string>>) {
  const l = useLocaleText();
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    editor.view.dispatch(editor.state.tr.setMeta('notePapersChanged', true));
  }, [editor, papers]);

  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    let cancelled = false;
    const refresh = () => editor.view.dom.dispatchEvent(new Event('noteTitlesChanged'));
    const changed = new Set<string>();
    if (filtered) {
      void listAllNotes().then((rows) => {
        if (cancelled || editor.isDestroyed) return;
        for (const row of rows) {
          if (!changed.has(row.id)) titleIndex.current.set(row.id, row.title);
        }
        refresh();
      }).catch((error) => {
        if (!cancelled) toast.error(noteErrorMessage(error, l));
      });
    }
    const updateTitle = (event: Event) => {
      const detail = (event as CustomEvent<NoteChangedEventDetail>).detail;
      if (detail.action === 'deleted') titleIndex.current.delete(detail.noteId);
      else if (isNoteRecord(detail.note, detail.noteId)) titleIndex.current.set(detail.noteId, detail.note.title);
      else return;
      changed.add(detail.noteId);
      refresh();
    };
    window.addEventListener(NOTE_CHANGED_EVENT, updateTitle);
    return () => {
      cancelled = true;
      window.removeEventListener(NOTE_CHANGED_EVENT, updateTitle);
    };
  }, [editor, filtered, l, titleIndex]);

  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    if (!filtered) titleIndex.current.clear();
    for (const row of notes) titleIndex.current.set(row.id, row.title);
    editor.view.dom.dispatchEvent(new Event('noteTitlesChanged'));
  }, [editor, filtered, notes, titleIndex]);
}

export function useHeadingJump(editor: Editor | null, pendingHeadingJump: {
  requestId: string; index: number; text: string;
} | null) {
  const handledHeadingJumpRequestRef = useRef('');
  useEffect(() => {
    if (!editor || editor.isDestroyed || !pendingHeadingJump) return;
    if (handledHeadingJumpRequestRef.current === pendingHeadingJump.requestId) return;
    handledHeadingJumpRequestRef.current = pendingHeadingJump.requestId;

    const headings: Array<{ pos: number; text: string }> = [];
    editor.state.doc.descendants((docNode, pos) => {
      if (docNode.type.name === 'heading') {
        const text = docNode.textContent.trim();
        if (text) headings.push({ pos, text });
      }
    });
    const target = headings[pendingHeadingJump.index]
      ?? headings.find((item) => item.text === pendingHeadingJump.text)
      ?? headings.find((item) => item.text.toLowerCase() === pendingHeadingJump.text.trim().toLowerCase());
    if (!target) return;

    const focusPos = clampDocPosition(editor, target.pos + 1);
    editor.chain().focus(focusPos).scrollIntoView().run();
    const domNode = editor.view.nodeDOM(target.pos);
    if (domNode instanceof HTMLElement && typeof domNode.scrollIntoView === 'function') {
      domNode.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, [editor, pendingHeadingJump]);
}

export function useEditorContextMenu(editor: Editor | null) {
  const [editorContextMenu, setEditorContextMenu] = useState<NoteEditorContextMenuState | null>(null);
  const editorBodyRef = useRef<HTMLDivElement | null>(null);
  const openEditorContextMenu = useCallback((clientX: number, clientY: number) => {
    if (!editor || editor.isDestroyed) return false;

    const context = getEditorContextAtPoint(editor, clientX, clientY);
    if (!context) return false;

    setEditorContextMenu({
      x: clientX,
      y: clientY,
      ...context,
    });
    return true;
  }, [editor]);

  const handleEditorContextMenu = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (!editor || editor.isDestroyed) return;
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const editorBody = event.currentTarget;
    if (!editorBody.contains(target)) return;
    if (target.closest('input, textarea, select')) {
      setEditorContextMenu(null);
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    openEditorContextMenu(event.clientX, event.clientY);
  }, [editor, openEditorContextMenu]);

  useEffect(() => {
    const editorBody = editorBodyRef.current;
    if (!editorBody || !editor || editor.isDestroyed) return undefined;

    const handleNativeContextMenu = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (!editorBody.contains(target)) return;
      if (target.closest('input, textarea, select')) {
        setEditorContextMenu(null);
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      openEditorContextMenu(event.clientX, event.clientY);
    };

    editorBody.addEventListener('contextmenu', handleNativeContextMenu, true);

    return () => {
      editorBody.removeEventListener('contextmenu', handleNativeContextMenu, true);
    };
  }, [editor, openEditorContextMenu]);
  return { editorContextMenu, setEditorContextMenu, editorBodyRef, handleEditorContextMenu };
}
