import { invoke } from '../platform/electron/core';
import { emitRagIndexStatusUpdated } from './ragIndexStatus.ts';

const LIBRARY_PAPERS_DELETED_EVENT = 'paperquay:papers-deleted';
const NATIVE_PAPER_UPDATED_EVENT = 'paperquay:native-paper-updated';

export interface MissingCitedPaper {
  key: string;
  title: string;
  authors: string[];
  year?: number | null;
  doi?: string | null;
  arxivId?: string | null;
  citationCount: number;
  citingPaperIds: string[];
  citingPaperTitles: string[];
}

export interface DuplicateCluster {
  id: string;
  reason: 'sha256' | 'doi' | 'title';
  confidence: number;
  paperIds: string[];
  suggestedPrimaryId: string;
}

export async function extractMineruReferences(paperId: string, force = false) {
  return invoke<{ paperId: string; extractedCount: number; savedCount: number }>('library_extract_mineru_references', { paperId, force });
}

export async function listMissingCitedPapers(request: { minCitations?: number; limit?: number } = {}) {
  const result = await invoke<{ items: MissingCitedPaper[] }>('library_list_missing_cited_papers', request);
  return result.items;
}

export async function findDuplicatePapers(titleThreshold?: number) {
  const result = await invoke<{ clusters: DuplicateCluster[] }>('library_find_duplicate_papers', titleThreshold === undefined ? {} : { titleThreshold });
  return result.clusters;
}

export async function mergeDuplicatePapers(request: { primaryPaperId: string; duplicatePaperIds: string[]; deleteMergedFiles?: boolean }) {
  const result = await invoke<{
    mergedPaperId: string;
    mergedCount: number;
    preservedAttachments: number;
    preservedNotes: number;
    preservedQaSessions: number;
    preservedRelations: number;
  }>('library_merge_duplicate_papers', request);

  if (typeof window !== 'undefined') {
    const primaryId = result?.mergedPaperId || request.primaryPaperId;
    const duplicateIds = Array.isArray(request.duplicatePaperIds) ? request.duplicatePaperIds : [];
    if (duplicateIds.length > 0) {
      const normalized = [...new Set(duplicateIds.map((id) => String(id ?? '').trim()).filter(Boolean))];
      if (normalized.length > 0 && typeof window.dispatchEvent === 'function') {
        const workspaceIds = normalized.map((id) =>
          id.startsWith('native-library:') ? id : `native-library:${id}`,
        );
        window.dispatchEvent(
          new CustomEvent(LIBRARY_PAPERS_DELETED_EVENT, {
            detail: { paperIds: normalized, workspaceIds },
          }),
        );
      }
      for (const duplicateId of normalized) {
        emitRagIndexStatusUpdated({ documentKey: duplicateId });
      }
    }
    if (primaryId) {
      emitRagIndexStatusUpdated({ documentKey: primaryId });
      if (typeof window.dispatchEvent === 'function') {
        window.dispatchEvent(
          new CustomEvent(NATIVE_PAPER_UPDATED_EVENT, {
            detail: { paperId: primaryId },
          }),
        );
      }
    }
  }

  return result;
}
