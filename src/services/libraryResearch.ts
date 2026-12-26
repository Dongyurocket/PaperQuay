import { invoke } from '../platform/electron/core';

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
  return invoke<{
    mergedPaperId: string;
    mergedCount: number;
    preservedAttachments: number;
    preservedNotes: number;
    preservedQaSessions: number;
    preservedRelations: number;
  }>('library_merge_duplicate_papers', request);
}
