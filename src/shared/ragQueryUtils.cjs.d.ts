export interface StrippedRagQuery {
  question: string;
  excerpt: string;
  combined: string;
}

export const EN_STOPWORDS: Set<string>;
export const ZH_STOPWORDS: Set<string>;

export function stripRagQueryTemplateNoise(rawQuery: string): StrippedRagQuery;
export function stripChunkMetadataHeader(value: unknown): string;
export function extractFormulaNumbers(
  text: string,
  options?: { includeStandaloneParens?: boolean },
): string[];
export function extractReferenceNumbers(text: string): string[];
export function hasSourceOriginIntent(text: string): boolean;
export function extractShortSymbolTokens(text: string): string[];
export function extractShortCoreTerms(rawQuery: string): string[];
export function extractQueryContentTerms(rawQuery: string): string[];
export function computeQueryTermCoverage(chunkText: string, rawQuery: string): number | null;
export function isStopwordToken(token: string): boolean;
export function tokenizeMixedLanguageText(
  text: string,
  options?: { includeCjkBigrams?: boolean; keepStopwords?: boolean },
): string[];
export function buildFtsMatchQuery(value: string): string;
export function buildLayeredFtsMatchQueries(value: string): string[];
export function compactMathSpaces(text: string): string;
export function chunkMatchesFormulaNumber(text: string, rawNum: string): boolean;
export function chunkMatchesReferenceEntry(text: string, rawNum: string): boolean;
export function scoreChunkByExactQuerySignals(chunkText: string, rawQuery: string): number;
export function dedupeCrossSourceByPage<
  T extends {
    documentKey?: string;
    paperId?: string;
    sourceType?: string;
    pageIndex?: number | null;
    channels?: string[];
  },
>(rows: T[], limit?: number): T[];
export function applyPerPaperDiversityQuota<
  T extends {
    documentKey?: string;
    paperId?: string;
  },
>(
  rows: T[],
  limit: number,
  options?: { maxChunksPerPaper?: number; allowBackfill?: boolean },
): T[];
