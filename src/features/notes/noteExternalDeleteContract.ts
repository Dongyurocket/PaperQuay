/**
 * 外部进程（MCP / CLI / 同步）删除桌面端正在编辑的脏草稿笔记时的共享事件与类型契约。
 * 供 `useExternalNoteSyncBridge.ts`（检测并广播冲突）与 `NoteEditor.tsx`（保留草稿并展示冲突解决操作）消费。
 */

export const NOTE_EXTERNAL_DELETE_CONFLICT_EVENT = 'paperquay:note-external-delete-conflict';

export type ExternalDeleteResolutionAction = 'save-as-new' | 'export-draft' | 'discard';

export interface ExternalDeletedDirtyNoteDraft {
  noteId: string;
  title: string;
  contentJson: unknown;
  deletedAt: number;
}

export interface NoteExternalDeleteConflictEventDetail {
  draft: ExternalDeletedDirtyNoteDraft;
  sourceId?: string;
}

export interface NoteExternalDeleteResolutionDetail {
  noteId: string;
  action: ExternalDeleteResolutionAction;
  resolvedAt: number;
}

export function emitNoteExternalDeleteConflict(
  draft: ExternalDeletedDirtyNoteDraft,
  options?: { sourceId?: string },
): NoteExternalDeleteConflictEventDetail {
  const detail: NoteExternalDeleteConflictEventDetail = {
    draft: {
      noteId: draft.noteId,
      title: draft.title,
      contentJson: draft.contentJson,
      deletedAt: Number.isFinite(draft.deletedAt) ? draft.deletedAt : Date.now(),
    },
    ...(options?.sourceId ? { sourceId: options.sourceId } : {}),
  };

  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(
      new CustomEvent<NoteExternalDeleteConflictEventDetail>(
        NOTE_EXTERNAL_DELETE_CONFLICT_EVENT,
        { detail },
      ),
    );
  }

  return detail;
}
