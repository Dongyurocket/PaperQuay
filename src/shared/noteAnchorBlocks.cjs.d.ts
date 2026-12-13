import type { JSONContent } from '@tiptap/core';
import type { NoteAnchor } from '../types/notes';

export interface QaCitationAnchorInput {
  id?: string;
  label?: string;
  paperId?: string | null;
  paperTitle?: string | null;
  sourceType?: string | null;
  pageIndex?: number | null;
  pageNumber?: number | null;
  blockId?: string | null;
  previewText?: string | null;
  excerpt?: string | null;
}

export interface QaCitationAnchorContext {
  paperId: string;
  paperTitle: string;
  messageId: string;
  createdAt: number;
}

export interface QaCitationAnchorsResult {
  anchors: NoteAnchor[];
  anchorByCitationLabel: Map<string, { id: string; label: string }>;
  unlocated: string[];
}

export function normalizeAnchorPageLabel(value: string): string;
export function noteAnchorBlockFromAnchor(anchor: Partial<NoteAnchor> & { id: string }): JSONContent;
export function buildAnchorsFromQaCitations(
  citations: QaCitationAnchorInput[],
  context: QaCitationAnchorContext,
): QaCitationAnchorsResult;
export function appendNoteAnchorBlocks(
  documentJson: Record<string, unknown>,
  anchors: Array<Partial<NoteAnchor> & { id: string }>,
): JSONContent;
