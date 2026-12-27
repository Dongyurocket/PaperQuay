export interface SynthesisMapSource {
  paperId?: string;
  paperTitle?: string;
  sourceId?: string;
  citationId?: string;
  label?: string;
  id?: string;
  text?: string;
  previewText?: string;
  content?: string;
  pageIndex?: number;
  pageNumber?: number;
  pageStart?: number;
  pageEnd?: number;
  nodeId?: string;
  chapterNodeId?: string;
  rootNodeId?: string;
  chapterTitle?: string;
  sectionPath?: string | string[];
  [key: string]: unknown;
}

export interface SynthesisMapClaim {
  dimension: string;
  statement: string;
  sourceIds: string[];
  condition?: string;
  limit?: string;
}

export interface SynthesisMapRecord {
  paperId: string;
  paperTitle?: string;
  claims: SynthesisMapClaim[];
}

export interface SynthesisNodeGroup {
  groupId: string;
  nodeId: string;
  chapterTitle: string;
  pageStart: number | null;
  pageEnd: number | null;
  paperId: string;
  paperTitle: string;
  sources: SynthesisMapSource[];
}

export interface SynthesisNodeMapRecord {
  groupId: string;
  nodeId: string;
  chapterTitle: string;
  pageStart: number | null;
  pageEnd: number | null;
  paperId: string;
  paperTitle: string;
  claims: SynthesisMapClaim[];
}

export interface SynthesisMapReduceDecision {
  enabled: boolean;
  groupingMode: 'paper' | 'node' | 'none';
  reason: string;
}

export const DEFAULT_SYNTHESIS_BATCH_TOKEN_BUDGET: number;
export const DEFAULT_SINGLE_DOC_PAGE_BAND_SIZE: number;

export function groupSynthesisSourcesByPaper(
  sources: SynthesisMapSource[],
  options?: { tokenBudget?: number },
): {
  groups: Array<{ paperId: string; paperTitle: string; sources: SynthesisMapSource[] }>;
  batches: Array<{ batchIndex: number; papers: Array<{ paperId: string; paperTitle: string; sources: SynthesisMapSource[] }> }>;
  tokenBudget: number;
};

export function groupSynthesisSourcesByNode(
  sources: SynthesisMapSource[],
  options?: {
    tokenBudget?: number;
    pageBandSize?: number;
    paperId?: string;
    paperTitle?: string;
  },
): {
  groups: SynthesisNodeGroup[];
  batches: Array<{ batchIndex: number; groups: SynthesisNodeGroup[] }>;
  tokenBudget: number;
  groupingMode: 'node';
};

export function shouldUseSynthesisMapReduce(options?: {
  scopeMode?: string;
  paperIds?: string[] | Set<string>;
  isLongDocument?: boolean;
  pageCount?: number;
  totalChunkCount?: number;
  sources?: SynthesisMapSource[];
  command?: string;
}): SynthesisMapReduceDecision;

export function buildSynthesisMapPrompt(options?: Record<string, unknown>): string;

export function buildSingleDocSynthesisMapPrompt(options?: {
  question?: string;
  responseLanguage?: string;
  paperTitle?: string;
}): string;

export function parseAndValidateSynthesisMapOutput(
  rawText: string,
  allowedByPaper: Map<string, string[] | Set<string>> | Record<string, string[]>,
): {
  papers: SynthesisMapRecord[];
  groups?: SynthesisNodeMapRecord[];
  filteredCount: number;
  filteredSourceIds: Array<{ paperId: string; sourceId: string; groupId?: string; nodeId?: string }>;
  invalidClaims: Array<Record<string, unknown>>;
  valid: boolean;
};

export function parseAndValidateSingleDocMapOutput(
  rawText: string,
  allowedByGroup: Map<string, string[] | Set<string>> | Record<string, string[]>,
): {
  groups: SynthesisNodeMapRecord[];
  papers: SynthesisNodeMapRecord[];
  filteredCount: number;
  filteredSourceIds: Array<{ groupId: string; nodeId: string; paperId: string; sourceId: string }>;
  invalidClaims: Array<Record<string, unknown>>;
  valid: boolean;
};

export function buildSynthesisReducePrompt(options: {
  question?: string;
  mapRecords: SynthesisMapRecord[] | SynthesisNodeMapRecord[];
  responseLanguage?: string;
  groupingMode?: 'paper' | 'node';
}): string;

export function verifyAndBackfillSynthesisReduce(
  reduceText: string,
  mapRecords: SynthesisMapRecord[] | SynthesisNodeMapRecord[],
): {
  fabricatedSourceIds: string[];
  droppedSources: Array<[string, string]>;
  augmentedText: string;
  provenanceSummary: {
    totalMapSources: number;
    preservedCount: number;
    fidelityRate: number;
    fabricatedSourceIds: string[];
    droppedSources: Array<[string, string]>;
    backfilled: boolean;
  };
};
