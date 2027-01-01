import type { JSONContent } from '@tiptap/core';
import type { BBox, BBoxCoordinateSystem, BBoxPageSize } from './reader';

export type NoteType = 'highlight' | 'area' | 'standalone' | 'ai-chat';
export type NotePageKind =
  | 'paper-card'
  | 'concept'
  | 'synthesis'
  | 'qa'
  | 'excerpt'
  | 'index'
  | 'log'
  | 'overview';
export type NotePolishScope = 'none' | 'linked-papers' | 'library';

export interface NotePolishCitation {
  id: string;
  paperId: string;
  paperTitle: string;
  chunkId: string;
  blockId: string | null;
  pageIndex: number | null;
  excerpt: string;
  sourceType: string | null;
}

export interface NotePolishResult {
  text: string;
  citations: NotePolishCitation[];
  notice?: string | null;
}

export interface NotePdfLocation {
  attachmentId?: string | null;
  contentHash?: string | null;
  sourceRevision?: number | null;
  pageNumber: number;
  boundingRect?: { x: number; y: number; width: number; height: number };
  bbox?: BBox;
  bboxCoordinateSystem?: BBoxCoordinateSystem;
  bboxPageSize?: BBoxPageSize;
  highlightColor?: string;
}

export interface NoteAnchor {
  id: string;
  paperId?: string;
  label: string;
  sourceTitle?: string;
  excerpt: string;
  source?: 'pdf' | 'blocks' | 'ai-chat' | 'manual';
  /** The immutable snapshot was produced by an explicit user-confirmed AI re-identification. */
  aiEnhanced?: boolean;
  blockId?: string | null;
  blockIds?: string[];
  pageIndex?: number | null;
  pageEndIndex?: number | null;
  pdfLocation?: NotePdfLocation;
  createdAt: number;
}

export interface NoteAnchorInsertRequest {
  image?: import('./noteFigure').NoteFigure;
  requestId: string;
  noteId?: string;
  anchor: NoteAnchor;
}

export interface Note {
  id: string;
  paperId: string;
  type: NoteType;
  pageKind: NotePageKind | null;
  title: string;
  content: string;
  contentJson?: JSONContent | null;
  contentHtml?: string | null;
  contentText?: string | null;
  excerpt?: string;
  pdfLocation?: NotePdfLocation;
  aiChatId?: string;
  aiChatMessageIds: string[];
  anchors: NoteAnchor[];
  linkedPaperId?: string | null;
  folderId?: string | null;
  tags: string[];
  color: string;
  createdAt: number;
  updatedAt: number;
  deletedAt?: number | null;
  wordCount?: number;
  isFavorite?: boolean;
  isPinned?: boolean;
  linkedNoteIds: string[];
  linkedPaperIds: string[];
  backlinks?: NoteBacklink[];
}

export interface NoteBacklink {
  sourceNoteId: string;
  targetNoteId: string;
  linkText: string;
  sourceTitle: string;
  sourceExcerpt?: string | null;
  sourceUpdatedAt: number;
  createdAt: number;
}

export interface NoteTagSummary {
  tag: string;
  count: number;
}

export interface NoteFolder {
  id: string;
  name: string;
  parentId: string | null;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
}

export interface ListNotesRequest {
  noteIds?: string[];
  paperId?: string | null;
  linkedPaperId?: string | null;
  type?: NoteType | null;
  pageKind?: NotePageKind | null;
  tag?: string | null;
  search?: string | null;
  includeDeleted?: boolean;
  limit?: number;
}

export interface CreateNoteRequest {
  paperId: string;
  type: NoteType;
  pageKind?: NotePageKind | null;
  title: string;
  content?: string;
  contentJson?: JSONContent | null;
  contentHtml?: string | null;
  contentText?: string | null;
  excerpt?: string | null;
  pdfLocation?: NotePdfLocation | null;
  aiChatId?: string | null;
  aiChatMessageIds?: string[];
  anchors?: NoteAnchor[];
  linkedPaperId?: string | null;
  folderId?: string | null;
  tags?: string[];
  color?: string;
  wordCount?: number;
  isFavorite?: boolean;
  isPinned?: boolean;
  linkedNoteIds?: string[];
  linkedPaperIds?: string[];
  linkedNoteTitles?: string[];
}

export type UpdateNoteRequest = Partial<Omit<CreateNoteRequest, 'paperId'>> & {
  paperId?: string;
  deletedAt?: number | null;
};
