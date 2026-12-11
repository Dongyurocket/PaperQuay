export interface SynthesisMapSource {
  paperId: string;
  paperTitle?: string;
  sourceId?: string;
  citationId?: string;
  label?: string;
  text?: string;
  previewText?: string;
  [key: string]: unknown;
}

export interface SynthesisMapRecord {
  paperId: string;
  paperTitle?: string;
  claims: Array<{
    dimension: string;
    statement: string;
    sourceIds: string[];
    condition?: string;
    limit?: string;
  }>;
}

export function groupSynthesisSourcesByPaper(
  sources: SynthesisMapSource[],
  options?: { tokenBudget?: number },
): { groups: Array<{ paperId: string; paperTitle: string; sources: SynthesisMapSource[] }>; batches: Array<{ batchIndex: number; papers: Array<{ paperId: string; paperTitle: string; sources: SynthesisMapSource[] }> }>; tokenBudget: number };
export function buildSynthesisMapPrompt(options: Record<string, unknown>): string;
export function parseAndValidateSynthesisMapOutput(rawText: string, allowedByPaper: Map<string, string[]> | Record<string, string[]>): {
  papers: SynthesisMapRecord[];
  filteredCount: number;
  filteredSourceIds: Array<{ paperId: string; sourceId: string }>;
  invalidClaims: Array<Record<string, unknown>>;
  valid: boolean;
};
export function buildSynthesisReducePrompt(options: { question?: string; mapRecords: SynthesisMapRecord[]; responseLanguage?: string }): string;
export function verifyAndBackfillSynthesisReduce(reduceText: string, mapRecords: SynthesisMapRecord[]): {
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
