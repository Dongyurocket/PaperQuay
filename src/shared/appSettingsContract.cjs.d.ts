import type { ReaderSecrets, ReaderSettings } from '../types/reader';

declare module '../types/reader' {
  interface ReaderSettings {
    aiRepairBatchSize?: number;
    overviewConcurrency?: number;
    overviewLowReasoning?: boolean;
  }
}

export type RerankProvider = 'siliconflow' | 'dashscope' | 'cohere' | 'jina' | 'custom';

export interface RerankSettingsValues {
  rerankEnabled: boolean;
  rerankProvider: RerankProvider;
  rerankBaseUrl: string;
  rerankModel: string;
  rerankLlmFallbackEnabled: boolean;
  rerankTopN: number;
}

export type AppSettingsValues = Partial<ReaderSettings> & {
  aiRepairBatchSize?: number;
  overviewConcurrency?: number;
  overviewLowReasoning?: boolean;
  ragEmbeddingConcurrency?: number;
  mcpCustomSkillDirs?: string[];
} & Partial<RerankSettingsValues>;

export type AppSecretsValues = Partial<ReaderSecrets> & {
  rerankApiKey?: string;
};

export interface AppSettingsDocument {
  version: number;
  revision: number;
  settings: AppSettingsValues;
  secrets: AppSecretsValues | null;
  secretsEncrypted: string | null;
  zoteroLocalDataDir: string;
  leftSidebarCollapsed: boolean;
  updatedAt: number;
  migratedFromVersion: number | null;
  changed: boolean;
}

export interface AppSettingsPublicDocument {
  version: number;
  revision: number;
  settings: AppSettingsValues & {
    aiRepairBatchSize: number;
    overviewConcurrency: number;
    overviewLowReasoning: boolean;
    ragEmbeddingConcurrency: number;
    mcpCustomSkillDirs: string[];
  } & RerankSettingsValues;
  zoteroLocalDataDir: string;
  leftSidebarCollapsed: boolean;
  updatedAt: number;
}

export interface LegacyAppSettingsSnapshot {
  settings?: AppSettingsValues | null;
  secrets?: AppSecretsValues | null;
  noteCitationStyle?: string | null;
  zoteroLocalDataDir?: string | null;
}

export const APP_SETTINGS_VERSION: number;
export const AI_REPAIR_CONCURRENCY_MIN: number;
export const AI_REPAIR_CONCURRENCY_DEFAULT: number;
export const AI_REPAIR_CONCURRENCY_MAX: number;
export const AI_REPAIR_BATCH_SIZE_DEFAULT: number;
export const AI_REPAIR_BATCH_SIZE_MIN: number;
export const AI_REPAIR_BATCH_SIZE_MAX: number;
export const AI_REPAIR_BATCH_SIZE_PRESETS: readonly number[];
export const OVERVIEW_CONCURRENCY_MIN: number;
export const OVERVIEW_CONCURRENCY_DEFAULT: number;
export const OVERVIEW_CONCURRENCY_MAX: number;
export const OVERVIEW_LOW_REASONING_DEFAULT: boolean;
export const DEFAULT_RAG_EMBEDDING_CONCURRENCY: number;
export const MIN_RAG_EMBEDDING_CONCURRENCY: number;
export const MAX_RAG_EMBEDDING_CONCURRENCY: number;
export const RERANK_PROVIDERS: readonly RerankProvider[];
export const DEFAULT_RERANK_PROVIDER: RerankProvider;
export const DEFAULT_RERANK_TOP_N: number;
export const MIN_RERANK_TOP_N: number;
export const MAX_RERANK_TOP_N: number;
export const NOTE_CITATION_STYLES: readonly string[];
export const PDF_READING_APPEARANCES: readonly string[];
export const SETTING_KEYS: readonly (
  | keyof ReaderSettings
  | 'aiRepairBatchSize'
  | 'overviewConcurrency'
  | 'overviewLowReasoning'
  | 'ragEmbeddingConcurrency'
  | keyof RerankSettingsValues
)[];
/** Includes optional RetainPDF and Reranker credential overrides, encrypted with all other secrets. */
export const SECRET_KEYS: readonly (keyof ReaderSecrets | 'rerankApiKey')[];

export function assertSettingsRevision(
  document: AppSettingsDocument,
  expectedRevision: number | undefined,
  options?: { required?: boolean },
): void;
export function buildPublicAppSettings(document: AppSettingsDocument): AppSettingsPublicDocument;
export function contractError(code: string, message: string, details?: unknown): Error;
export function isPlainObject(value: unknown): value is Record<string, unknown>;
export function mergeLegacyAppSettings(
  document: AppSettingsDocument,
  legacy?: LegacyAppSettingsSnapshot,
  options?: { legacyZoteroDir?: string },
): AppSettingsDocument;
export function migrateAppSettingsDocument(raw: unknown): AppSettingsDocument;
export function normalizeAiRepairBatchSize(value: unknown): number;
export function normalizeAiRepairConcurrency(value: unknown): number;
export function normalizeNoteCitationStyle(value: unknown): string | null;
export function normalizeOverviewConcurrency(value: unknown): number;
export function normalizeOverviewLowReasoning(value: unknown): boolean;
export function normalizeRagEmbeddingConcurrency(value: unknown): number;
export function normalizeRerankProvider(value: unknown): RerankProvider;
export function normalizeRerankTopN(value: unknown): number;
export function normalizeSecretsPatch(patch: unknown): AppSecretsValues;
export function normalizeSettingsPatch(patch: unknown): AppSettingsValues;
