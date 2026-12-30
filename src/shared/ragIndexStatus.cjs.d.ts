export type RagAggregateStatus =
  | 'ready'
  | 'lexical-only'
  | 'stale'
  | 'pending'
  | 'failed'
  | 'none'
  | 'excluded';

export const LEXICAL_ONLY_MODEL_KEY: 'lexical-only';

export interface RagIndexStatusRow {
  documentKey: string;
  sourceType: string;
  status: 'pending' | 'ready' | 'failed' | string;
  embeddingModelKey?: string | null;
  extractorVersion?: string | null;
  lexicalReadyAt?: number | null;
  embeddingDimension?: number | null;
  indexedChunkCount?: number | null;
}

export interface RagAggregateOptions {
  /** 当前配置的 embedding 模型；模型不一致的 ready 索引同样视为待更新。 */
  embeddingModelKey?: string;
  /** 当前 MinerU 抽取器版本；由 renderer facade / Electron caller 注入。 */
  extractorVersion?: string;
}

export function isLexicalOnlyEntry(entry: RagIndexStatusRow | null | undefined): boolean;

export function needsVectorUpgrade(
  entryOrEntries: RagIndexStatusRow | readonly RagIndexStatusRow[] | null | undefined,
  options?: RagAggregateOptions,
): boolean;

export function isRagIndexStale(
  entry: RagIndexStatusRow,
  options?: RagAggregateOptions,
): boolean;

export function aggregateRagIndexStatus(
  entries: readonly RagIndexStatusRow[] | undefined,
  options?: RagAggregateOptions,
): RagAggregateStatus;

export function groupRagIndexStatuses<T extends RagIndexStatusRow>(
  entries: readonly T[] | undefined,
): Record<string, T[]>;
