import type { Editor, JSONContent } from '@tiptap/core';
import type { Note } from '../../../types/notes';
import { UNTITLED_NOTE_TITLE } from '../notesText.ts';
import {
  contentHash,
  fastContentSignature,
  fastSignature,
  fastSignatureFromContent,
  legacyFastSignatureV2,
  signature,
  snapshotFromNote,
  type EditorSnapshot,
  type NoteEditorDraft,
  type NoteEditorSnapshotTracker,
} from '../noteEditorUtils.ts';

/** 旧版把中文「未命名笔记」或英文「Untitled Note」哨兵写进数据层；编辑器统一视为空标题。 */
export function normalizeEditableNoteTitle(value: string | null | undefined): string {
  const title = value ?? '';
  return title === UNTITLED_NOTE_TITLE || title.trim() === 'Untitled Note' ? '' : title;
}

/** 统一草稿快速签名口径：与编辑器状态一致，先对旧哨兵标题做归一化。 */
export function computeDraftFastSignature(draft: NoteEditorDraft): string {
  return fastSignature({
    title: normalizeEditableNoteTitle(draft.title),
    tagText: draft.tagText,
    color: draft.color,
    pageKind: draft.pageKind,
    contentJson: draft.snapshot.contentJson,
    contentText: draft.snapshot.contentText,
  });
}

export interface IncomingNoteHydrationState {
  incomingSnapshot: EditorSnapshot;
  nextTitle: string;
  nextTagText: string;
  nextColor: string;
  incomingSignature: string;
  draftSignatureMatches: (stored: string) => boolean;
}

/** 计算外部/入库笔记的标准与历史兼容签名，供草稿恢复与冲突判定复用。 */
export function buildIncomingNoteHydrationState(note: Note | null): IncomingNoteHydrationState {
  const incomingSnapshot = snapshotFromNote(note);
  const nextTitle = normalizeEditableNoteTitle(note?.title);
  const nextTagText = note?.tags.join(', ') ?? '';
  const nextColor = note?.color ?? '#fef3c7';
  const incomingContentSignature = fastContentSignature(
    incomingSnapshot.contentJson,
    incomingSnapshot.contentText,
  );
  const incomingSignature = fastSignatureFromContent(
    { title: nextTitle, tagText: nextTagText, color: nextColor, pageKind: note?.pageKind },
    incomingContentSignature,
  );
  // 兼容旧版本写入的草稿（v2 快速签名 / v1 完整 JSON.stringify 签名），避免升级后误报冲突。
  const incomingLegacyFastSignature = legacyFastSignatureV2({
    title: nextTitle,
    tagText: nextTagText,
    color: nextColor,
    contentJson: incomingSnapshot.contentJson,
    contentText: incomingSnapshot.contentText,
  });
  const incomingLegacySignature = signature({
    title: nextTitle,
    tagText: nextTagText,
    color: nextColor,
    snapshot: incomingSnapshot,
  });

  return {
    incomingSnapshot,
    nextTitle,
    nextTagText,
    nextColor,
    incomingSignature,
    draftSignatureMatches: (stored: string) =>
      stored === incomingSignature ||
      stored === fastSignatureFromContent({ title: nextTitle, tagText: nextTagText, color: nextColor }, incomingContentSignature) ||
      stored === incomingLegacyFastSignature ||
      stored === incomingLegacySignature,
  };
}

/** 延迟回填草稿正文时的稳定身份令牌：仅绑定笔记与待回填正文，不随标题/标签/颜色变化失效。 */
export interface PendingDraftSyncToken {
  noteId: string;
  updatedAt: number;
  contentHash: string;
  contentJson: JSONContent;
}

export function createPendingDraftSyncToken(
  noteId: string,
  draft: NoteEditorDraft,
): PendingDraftSyncToken {
  return {
    noteId,
    updatedAt: draft.updatedAt,
    contentHash: contentHash(draft.snapshot.contentJson),
    contentJson: draft.snapshot.contentJson,
  };
}

export interface KeepPendingDraftSyncInput {
  token: PendingDraftSyncToken | null;
  noteId: string | null;
  sameNote: boolean;
  forceApplyIncoming: boolean;
  hasStoredDraft: boolean;
  draftMatchesIncoming: boolean;
}

/**
 * 非 canRestoreDraft 分支下，仅当当前仍是同一篇笔记、未强制应用外部版本、
 * 且存在尚未与外部一致的挂起草稿等待编辑器挂载回填时，才保留挂起令牌；
 * 其他情况（切笔记、无草稿、草稿已匹配或强制刷新）一律立即复位。
 */
export function shouldKeepPendingDraftSync(input: KeepPendingDraftSyncInput): boolean {
  if (!input.token || !input.noteId) return false;
  if (
    !input.sameNote ||
    input.forceApplyIncoming ||
    !input.hasStoredDraft ||
    input.draftMatchesIncoming
  ) {
    return false;
  }
  return input.token.noteId === input.noteId;
}

export type PendingDraftBackfillDecision =
  | { action: 'clear' }
  | { action: 'apply'; contentJson: JSONContent };

export interface PendingDraftBackfillInput {
  token: PendingDraftSyncToken | null;
  activeNoteId: string | null;
  loadedNoteId: string | null;
  currentContentJson: JSONContent;
  storedDraft: NoteEditorDraft | null;
  editorContentJson: JSONContent;
}

/**
 * 判定延迟回填动作：只核对 noteId 与待回填正文哈希，不与可变元数据（title/tagText/color）绑定。
 * 无论草稿标题是否归一化、或在编辑器挂载前元数据是否已修改，都不会卡死挂起标志。
 */
export function resolvePendingDraftBackfill(
  input: PendingDraftBackfillInput,
): PendingDraftBackfillDecision {
  const {
    token,
    activeNoteId,
    loadedNoteId,
    currentContentJson,
    storedDraft,
    editorContentJson,
  } = input;
  if (!token || !activeNoteId || loadedNoteId !== activeNoteId || token.noteId !== activeNoteId) {
    return { action: 'clear' };
  }
  if (!storedDraft || storedDraft.noteId !== activeNoteId) {
    return { action: 'clear' };
  }
  if (
    contentHash(currentContentJson) !== token.contentHash ||
    contentHash(storedDraft.snapshot.contentJson) !== token.contentHash
  ) {
    return { action: 'clear' };
  }
  if (contentHash(editorContentJson) === token.contentHash) {
    return { action: 'clear' };
  }
  return { action: 'apply', contentJson: storedDraft.snapshot.contentJson };
}

/** 把待回填草稿正文写入已就绪编辑器，始终在 finally 中复位挂起状态并刷新节流快照基线。 */
export function applyDraftContentToEditor(
  editor: Editor,
  contentJson: JSONContent,
  clearPending: () => void,
  tracker: NoteEditorSnapshotTracker | null,
): void {
  try {
    editor.commands.setContent(contentJson, { emitUpdate: false });
  } finally {
    clearPending();
  }
  tracker?.flush();
}
