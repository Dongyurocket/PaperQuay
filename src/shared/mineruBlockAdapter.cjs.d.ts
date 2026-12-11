export interface NormalizedMineruBlock {
  type: string;
  rawType: string;
  content: Record<string, unknown>;
  bbox: [number, number, number, number] | undefined;
  bboxCoordinateSystem: 'pdf' | 'normalized-1000';
  bboxPageSize: [number, number] | undefined;
}

export interface MiddleBlockExtractHooks {
  formatSpanMath?: (span: Record<string, unknown>) => string;
  formatSpanText?: (value: unknown) => string;
}

export function normalizeRawBlockType(rawType: unknown, textLevel?: unknown): string;
export function pickFlatContent(rawBlock: Record<string, unknown>): Record<string, unknown>;
export function extractMiddleBlockContent(
  rawBlock: Record<string, unknown>,
  hooks?: MiddleBlockExtractHooks,
): Record<string, unknown>;
export function normalizeMineruJsonPages(
  parsed: unknown,
  hooks?: MiddleBlockExtractHooks,
): NormalizedMineruBlock[][];
export function flattenNormalizedMineruPages<T>(
  pages: T[][],
): Array<{ block: T; pageIndex: number; blockIndex: number; blockId: string }>;
