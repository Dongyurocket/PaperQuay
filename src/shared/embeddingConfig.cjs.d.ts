export interface EmbeddingConfigDocument {
  settings?: {
    embeddingBaseUrl?: string | null;
    embeddingModel?: string | null;
    embeddingDimensions?: number | string | null;
    embeddingRequestTimeoutSeconds?: number | null;
  };
  secrets?: {
    embeddingApiKey?: string | null;
  };
}

export interface ResolvedEmbeddingConfig {
  baseUrl: string;
  model: string;
  dimensions: number | null;
  apiKey: string;
  timeoutSeconds: number;
}

export interface ResolveEmbeddingConfigOptions {
  timeoutSeconds?: number;
  requireApiKey?: boolean;
  defaultTimeoutSeconds?: number;
}

export type EmbeddingProviderId = 'openai' | 'siliconflow' | 'dashscope' | 'generic';

export interface EmbeddingProviderProfileOptions {
  baseUrl?: string | null;
  model?: string | null;
  batchSizeOverride?: number | string | null;
  concurrencyOverride?: number | string | null;
  maxTokensPerBatchOverride?: number | string | null;
}

export interface ResolvedEmbeddingProviderProfile {
  provider: EmbeddingProviderId;
  batchSize: number;
  defaultBatchSize: number;
  maxBatchSize: number;
  maxTokensPerBatch: number;
  defaultMaxTokensPerBatch: number;
  concurrency: number;
  defaultConcurrency: number;
  maxConcurrency: number;
}

export interface PackEmbeddingBatchesOptions<T> {
  maxItems?: number;
  maxTokensPerBatch?: number;
  getText?: (item: T) => string;
  estimateTokens?: (text: string, item: T) => number;
}

export interface EmbeddingAimdControllerOptions {
  initialConcurrency?: number;
  minConcurrency?: number;
  maxConcurrency?: number;
  increaseAfterSuccesses?: number;
  baseCooldownMs?: number;
  maxCooldownMs?: number;
  now?: () => number;
}

export interface EmbeddingAimdState {
  limit: number;
  initialConcurrency: number;
  minConcurrency: number;
  maxConcurrency: number;
  consecutiveSuccesses: number;
  consecutiveRateLimits: number;
  cooldownUntil: number;
}

export interface EmbeddingAimdController {
  getLimit(): number;
  getCooldownUntil(): number;
  getCooldownRemainingMs(): number;
  getState(): EmbeddingAimdState;
  recordSuccess(): number;
  recordRateLimit(retryAfterMs?: number | null): number;
  reset(): number;
}

export interface RunConcurrentEmbeddingBatchesOptions<TBatch, TResult> {
  batches: readonly TBatch[];
  aimdController?: EmbeddingAimdController;
  signal?: AbortSignal;
  runBatch: (
    batch: TBatch,
    batchIndex: number,
    context: { signal?: AbortSignal; attempt: number },
  ) => Promise<TResult>;
  onBatchComplete?: (result: TResult, batchIndex: number, batch: TBatch) => void | Promise<void>;
  onRateLimit?: (info: {
    batchIndex: number;
    error: unknown;
    retryAfterMs?: number;
    nextLimit: number;
  }) => void;
  maxRateLimitRetries?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export const DEFAULT_EMBEDDING_TIMEOUT_SECONDS: number;
export const MIN_EMBEDDING_TIMEOUT_SECONDS: number;
export const MAX_EMBEDDING_TIMEOUT_SECONDS: number;
export const DEFAULT_EMBEDDING_BATCH_SIZE: number;
export const MIN_EMBEDDING_BATCH_SIZE: number;
export const MAX_EMBEDDING_BATCH_SIZE: number;
export const DEFAULT_EMBEDDING_CONCURRENCY: number;
export const MIN_EMBEDDING_CONCURRENCY: number;
export const MAX_EMBEDDING_CONCURRENCY: number;
export const MIN_EMBEDDING_TOKENS_PER_BATCH: number;
export const DEFAULT_EMBEDDING_MAX_TOKENS_PER_BATCH: number;
export const EMBEDDING_PROVIDER_PROFILES: Readonly<
  Record<
    EmbeddingProviderId,
    {
      readonly provider: EmbeddingProviderId;
      readonly defaultBatchSize: number;
      readonly maxBatchSize: number;
      readonly defaultMaxTokensPerBatch: number;
      readonly maxTokensPerBatchLimit: number;
    }
  >
>;

export function normalizeEmbeddingBaseUrl(baseUrl: string | null | undefined): string;
export function buildEmbeddingModelKey(config: {
  baseUrl?: string | null;
  model?: string | null;
  dimensions?: number | null;
}): string;
export function resolveEmbeddingConfigFromDocument(
  document: EmbeddingConfigDocument | null | undefined,
  options?: ResolveEmbeddingConfigOptions,
): ResolvedEmbeddingConfig | null;
export function resolveEmbeddingProviderProfile(
  options?: EmbeddingProviderProfileOptions,
): ResolvedEmbeddingProviderProfile;
export function estimateEmbeddingTokens(text: unknown): number;
export function packEmbeddingBatches<T>(
  items: readonly T[],
  options?: PackEmbeddingBatchesOptions<T>,
): T[][];
export function createEmbeddingAimdController(
  options?: EmbeddingAimdControllerOptions,
): EmbeddingAimdController;
export function runConcurrentEmbeddingBatches<TBatch, TResult>(
  options: RunConcurrentEmbeddingBatchesOptions<TBatch, TResult>,
): Promise<TResult[]>;
export function isEmbeddingRateLimitError(error: unknown): boolean;
export function clampEmbeddingDimensions(value: unknown): number | null;
export function clampEmbeddingTimeoutSeconds(value: unknown, fallback?: number): number;
export function clampEmbeddingBatchSize(value: unknown, fallback?: number): number;
export function normalizeEmbeddingBatchSize(value: unknown, fallback?: number): number;
export function normalizeEmbeddingConcurrency(value: unknown, fallback?: number): number;
