import { invoke } from '../platform/electron/core';

export interface PdfBookmark {
  id: string;
  paperId: string;
  pageNumber: number;
  title: string;
  color?: string | null;
  note?: string | null;
  createdAt: number;
  updatedAt: number;
}

export async function listPdfBookmarks(paperId: string): Promise<PdfBookmark[]> {
  const result = await invoke<{ bookmarks: PdfBookmark[] }>('pdf_bookmarks_list', { paperId });
  return result.bookmarks;
}

export async function upsertPdfBookmark(request: Omit<PdfBookmark, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }): Promise<PdfBookmark> {
  const result = await invoke<{ bookmark: PdfBookmark }>('pdf_bookmarks_upsert', request);
  return result.bookmark;
}

export async function deletePdfBookmark(id: string): Promise<boolean> {
  const result = await invoke<{ deleted: boolean }>('pdf_bookmarks_delete', { id });
  return result.deleted;
}
