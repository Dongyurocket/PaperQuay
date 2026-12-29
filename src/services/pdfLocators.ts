import { invoke } from '../platform/electron/core';

export type LocatorMatchType = 'exact' | 'unique' | 'candidate' | 'unresolved';

export type LocatorReason =
  | 'cross-page'
  | 'repeated-text'
  | 'formula'
  | 'short-excerpt'
  | 'scan-no-text'
  | 'bilingual-reflow'
  | 'geometry-mismatch'
  | 'source-detached';

export interface LocatorChoice {
  pageNumber: number;
  pageLabel?: string | null;
  occurrenceIndex?: number;
  pageMatchCount?: number;
  context: string;
}

export interface LocatorGeometryDiff {
  mismatch: boolean;
  anchorPageSize: [number, number] | null;
  targetPageSize: [number, number] | null;
  anchorRotation: number | null;
  targetRotation: number;
  anchorCropBox: [number, number, number, number] | null;
  targetCropBox: [number, number, number, number] | null;
  targetMediaBox: [number, number, number, number] | null;
  widthDelta: number | null;
  heightDelta: number | null;
  sizeMismatch: boolean;
  rotationMismatch: boolean;
  cropBoxMismatch: boolean;
}

export interface LocatorMapping {
  pageNumber: number;
  attachmentId: string;
  contentHash: string;
  exact: boolean;
  pageLabel?: string | null;
  matchType?: LocatorMatchType | null;
}

export interface LocatorRow {
  noteId: string;
  anchorId: string;
  excerpt: string;
  originalAttachmentId?: string | null;
  originalPage: number | null;
  originalName: string | null;
  originalContentHash?: string | null;
  match: LocatorMatchType;
  matchCount?: number;
  pageLabel?: string | null;
  geometryDiff?: LocatorGeometryDiff | null;
  reasons?: LocatorReason[];
  choices: LocatorChoice[];
  pageCount?: number;
  mappedPage: number | null;
  mappedPageLabel?: string | null;
  skipped: boolean;
  token: string;
}

export function resolvePdfLocator(paperId: string, noteId: string, anchorId: string) {
  return invoke<LocatorMapping | null>('library_resolve_pdf_locator', {
    request: { paperId: paperId.replace(/^native-library:/, ''), noteId, anchorId },
  });
}

export function previewPdfLocators(paperId: string, attachmentId: string) {
  return invoke<LocatorRow[]>('library_preview_pdf_locators', { request: { paperId, attachmentId } });
}

export function savePdfLocator(
  paperId: string,
  attachmentId: string,
  row: LocatorRow,
  action: 'accept' | 'skip' | 'undo',
  pageNumber?: number,
) {
  const { noteId, anchorId, token } = row;
  return invoke<LocatorRow>('library_save_pdf_locator', {
    request: {
      paperId,
      attachmentId,
      noteId,
      anchorId,
      token,
      action,
      ...(Number.isInteger(pageNumber) ? { pageNumber } : {}),
    },
  });
}
