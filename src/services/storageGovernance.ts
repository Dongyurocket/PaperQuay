import { invoke } from '../platform/electron/core.ts';
import { cleanupLegacyPaperHistoryQaStorage } from '../utils/paperHistory.ts';
import type { AppDefaultPaths } from './desktop.ts';
import { RAG_INDEX_STATUS_UPDATED_EVENT } from './ragIndexStatus.ts';

export interface StorageAuditSummaryRequest {
  topN?: number;
  includeTopPapers?: boolean;
}

export interface StoragePausedProtectionSummary {
  enforced: true;
  pausedPaperCount: number;
  pausedRagBytes: number;
}

export interface StorageRagVectorInfo {
  dimensions: number[];
  primaryDimension: number | null;
  quantization: 'float32' | 'int8' | 'mixed' | 'none';
  int8Supported: boolean;
  estimatedInt8SavingsBytes: number;
}

export interface StorageRagAuditSummary {
  available: boolean;
  error?: string | null;
  databasePath: string;
  totalBytes: number;
  fileBytes: number;
  walBytes: number;
  activeBytes: number;
  pausedBytes: number;
  pausedPaperCount: number;
  dualSourceBytes: number;
  dualSourceCount: number;
  orphanBytes: number;
  orphanCount: number;
  sparseHoleBytes: number;
  sparseHoleRatio: number;
  freelistBytes: number;
  reclaimableBytes: number;
  vectorInfo: StorageRagVectorInfo;
}

export interface StorageBucketCountBytes {
  count: number;
  bytes: number;
}

export interface StorageMineruAuditSummary {
  available: boolean;
  rootDir: string;
  exists: boolean;
  scannedDirs: number;
  totalBytes: number;
  activeKeptBytes: number;
  reclaimableBytes: number;
  debugPdfs: StorageBucketCountBytes;
  redundantJson: StorageBucketCountBytes;
  unreferencedImages: StorageBucketCountBytes;
  deletedPaperCaches: StorageBucketCountBytes;
}

export interface StoragePdfAssetsAuditSummary {
  attachmentsCount: number;
  boundAssetsCount: number;
  unboundAttachmentsCount: number;
  assetsCount: number;
  missingAttachmentsCount: number;
}

export interface StorageTopPaperEntry {
  paperId: string;
  title: string;
  ragBytes: number;
  mineruBytes: number;
  totalBytes: number;
  ragEnabled: boolean;
  hasDualSource: boolean;
}

export interface StorageAuditSummary {
  generatedAt: number;
  totalBytes: number;
  reclaimableBytes: number;
  pausedProtection: StoragePausedProtectionSummary;
  rag: StorageRagAuditSummary;
  mineru: StorageMineruAuditSummary;
  pdfAssets: StoragePdfAssetsAuditSummary;
  topPapers: StorageTopPaperEntry[];
}

export type StorageReclaimActionKey =
  | 'orphanRag'
  | 'supersededPdfText'
  | 'mineruDebugPdfs'
  | 'mineruRedundantJson'
  | 'mineruUnreferencedImages'
  | 'mineruDeletedPaperCaches'
  | 'compactRag'
  | 'quantizeInt8';

export interface StorageReclaimActionsRequest {
  orphanRag?: boolean;
  supersededPdfText?: boolean;
  mineruDebugPdfs?: boolean;
  mineruRedundantJson?: boolean;
  mineruUnreferencedImages?: boolean;
  mineruDeletedPaperCaches?: boolean;
  compactRag?: boolean;
  forceCompact?: boolean;
  quantizeInt8?: boolean;
}

export interface StorageReclaimRequest {
  dryRun?: boolean;
  actions: StorageReclaimActionsRequest;
}

export interface StorageReclaimActionOutcome {
  requested: boolean;
  executed: boolean;
  skipped?: boolean;
  reason?: string | null;
  itemCount: number;
  reclaimableBytes: number;
  freedBytes: number;
  errors: string[];
}

export interface StorageReclaimResult {
  dryRun: boolean;
  completedAt: number;
  pausedProtection: {
    enforced: true;
    pausedPaperCount: number;
    skippedPausedPapers: number;
  };
  totalReclaimableBytes: number;
  totalFreedBytes: number;
  actions: Record<StorageReclaimActionKey, StorageReclaimActionOutcome>;
  errors: string[];
  auditAfter?: StorageAuditSummary | null;
}

export interface LegacyLocalStorageSummary {
  available: boolean;
  totalBytes: number;
  totalKeys: number;
  legacyQaBytes: number;
  legacyQaShardCount: number;
  graphCacheBytes: number;
  graphCacheKeys: number;
  reclaimableBytes: number;
  qaMigratedToSqlite: boolean;
}

export interface LegacyLocalStorageCleanupResult {
  freedBytes: number;
  cleanedShards: number;
  removedKeys: number;
  before: LegacyLocalStorageSummary;
  after: LegacyLocalStorageSummary;
}

const PAPER_HISTORY_LEGACY_KEY = 'paper-reader-paper-history-v1';
const PAPER_HISTORY_INDEX_KEY = 'paper-reader-paper-history-index-v2';
const PAPER_HISTORY_RECORD_PREFIX = 'paper-reader-paper-history-v2:';
const PAPER_QA_SQLITE_MIGRATION_KEY = 'paperquay:qa-sessions-sqlite-migrated:v1';
const LEGACY_GRAPH_POSITION_KEYS = [
  'paperquay-graph-positions-v1',
  'paperquay-graph-positions-v2',
] as const;

function toErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  if (typeof error === 'string' && error.trim()) {
    return error;
  }
  return fallback;
}

function utf8ByteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text).length;
  }
  return text.length * 2;
}

function getBrowserLocalStorage(storage?: Storage | null): Storage | null {
  if (storage !== undefined) {
    return storage;
  }
  if (typeof window !== 'undefined' && window.localStorage) {
    return window.localStorage;
  }
  if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis) {
    return (globalThis as { localStorage?: Storage }).localStorage ?? null;
  }
  return null;
}

function hasQaSqliteMigrationFlag(storage: Storage): boolean {
  try {
    const raw = storage.getItem(PAPER_QA_SQLITE_MIGRATION_KEY);
    if (!raw) return false;
    if (raw === '1' || raw === 'true') return true;
    const parsed = JSON.parse(raw) as { version?: unknown } | null;
    return Boolean(parsed && typeof parsed === 'object' && Number(parsed.version) >= 1);
  } catch {
    return false;
  }
}

function stripLegacyQaFromHistoryShard(rawValue: string): {
  changed: boolean;
  nextValue: string;
  reclaimableBytes: number;
} {
  try {
    const parsed = JSON.parse(rawValue) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { changed: false, nextValue: rawValue, reclaimableBytes: 0 };
    }
    const hasNonEmptySessions = Array.isArray(parsed.qaSessions) && parsed.qaSessions.length > 0;
    const hasLegacyMessages = parsed.qaMessages !== undefined;
    if (!hasNonEmptySessions && !hasLegacyMessages) {
      return { changed: false, nextValue: rawValue, reclaimableBytes: 0 };
    }
    const cleaned: Record<string, unknown> = { ...parsed, qaSessions: [] };
    delete cleaned.qaMessages;
    const nextValue = JSON.stringify(cleaned);
    const delta = Math.max(0, utf8ByteLength(rawValue) - utf8ByteLength(nextValue));
    return {
      changed: true,
      nextValue,
      reclaimableBytes: delta,
    };
  } catch {
    return { changed: false, nextValue: rawValue, reclaimableBytes: 0 };
  }
}

export function inspectLegacyLocalStorage(storage?: Storage | null): LegacyLocalStorageSummary {
  const target = getBrowserLocalStorage(storage);
  if (!target) {
    return {
      available: false,
      totalBytes: 0,
      totalKeys: 0,
      legacyQaBytes: 0,
      legacyQaShardCount: 0,
      graphCacheBytes: 0,
      graphCacheKeys: 0,
      reclaimableBytes: 0,
      qaMigratedToSqlite: false,
    };
  }

  const qaMigratedToSqlite = hasQaSqliteMigrationFlag(target);
  const hasV2Index = (() => {
    try {
      return target.getItem(PAPER_HISTORY_INDEX_KEY) !== null;
    } catch {
      return false;
    }
  })();

  let totalBytes = 0;
  let totalKeys = 0;
  let legacyQaBytes = 0;
  let legacyQaShardCount = 0;
  let graphCacheBytes = 0;
  let graphCacheKeys = 0;

  try {
    const keyCount = target.length;
    for (let index = 0; index < keyCount; index += 1) {
      const key = target.key(index);
      if (key === null) continue;
      const value = target.getItem(key) ?? '';
      const entryBytes = utf8ByteLength(key) + utf8ByteLength(value);
      totalKeys += 1;
      totalBytes += entryBytes;

      if ((LEGACY_GRAPH_POSITION_KEYS as readonly string[]).includes(key)) {
        graphCacheKeys += 1;
        graphCacheBytes += entryBytes;
        continue;
      }

      if (key === PAPER_HISTORY_LEGACY_KEY && (qaMigratedToSqlite || hasV2Index)) {
        legacyQaShardCount += 1;
        legacyQaBytes += entryBytes;
        continue;
      }

      if (qaMigratedToSqlite && key.startsWith(PAPER_HISTORY_RECORD_PREFIX)) {
        const stripped = stripLegacyQaFromHistoryShard(value);
        if (stripped.changed && stripped.reclaimableBytes > 0) {
          legacyQaShardCount += 1;
          legacyQaBytes += stripped.reclaimableBytes;
        }
      }
    }
  } catch {
    // Storage enumeration may fail in restricted browser contexts.
  }

  return {
    available: true,
    totalBytes,
    totalKeys,
    legacyQaBytes,
    legacyQaShardCount,
    graphCacheBytes,
    graphCacheKeys,
    reclaimableBytes: legacyQaBytes + graphCacheBytes,
    qaMigratedToSqlite,
  };
}

export function cleanupLegacyLocalStorage(
  storage?: Storage | null,
): LegacyLocalStorageCleanupResult {
  const before = inspectLegacyLocalStorage(storage);
  const target = getBrowserLocalStorage(storage);
  if (!target || !before.available) {
    return {
      freedBytes: 0,
      cleanedShards: 0,
      removedKeys: 0,
      before,
      after: before,
    };
  }

  const qaMigratedToSqlite = before.qaMigratedToSqlite;
  const hasV2Index = (() => {
    try {
      return target.getItem(PAPER_HISTORY_INDEX_KEY) !== null;
    } catch {
      return false;
    }
  })();

  const keysToInspect: string[] = [];
  try {
    for (let index = 0; index < target.length; index += 1) {
      const key = target.key(index);
      if (key !== null) keysToInspect.push(key);
    }
  } catch {
    // Ignore storage enumeration failure.
  }

  let cleanedShards = 0;
  let removedKeys = 0;

  for (const key of keysToInspect) {
    if ((LEGACY_GRAPH_POSITION_KEYS as readonly string[]).includes(key)) {
      try {
        target.removeItem(key);
        removedKeys += 1;
      } catch {}
      continue;
    }

    if (key === PAPER_HISTORY_LEGACY_KEY && (qaMigratedToSqlite || hasV2Index)) {
      try {
        target.removeItem(key);
        removedKeys += 1;
      } catch {}
      continue;
    }

    if (qaMigratedToSqlite && key.startsWith(PAPER_HISTORY_RECORD_PREFIX)) {
      try {
        const raw = target.getItem(key);
        if (raw === null) continue;
        const stripped = stripLegacyQaFromHistoryShard(raw);
        if (stripped.changed) {
          target.setItem(key, stripped.nextValue);
          cleanedShards += 1;
        }
      } catch {}
    }
  }

  const usingGlobalStorage =
    typeof globalThis !== 'undefined'
    && 'localStorage' in globalThis
    && target === (globalThis as { localStorage?: Storage }).localStorage;

  if (qaMigratedToSqlite && usingGlobalStorage && cleanedShards > 0) {
    try {
      cleanupLegacyPaperHistoryQaStorage();
    } catch {}
  }

  const after = inspectLegacyLocalStorage(target);
  return {
    freedBytes: Math.max(0, before.totalBytes - after.totalBytes),
    cleanedShards,
    removedKeys,
    before,
    after,
  };
}

export async function resolveEffectiveMineruCacheDir(configuredDir = ''): Promise<string> {
  const trimmed = configuredDir.trim();
  if (trimmed) {
    return trimmed;
  }
  try {
    const defaults = await invoke<AppDefaultPaths>('get_app_default_paths');
    return typeof defaults?.mineruCacheDir === 'string' ? defaults.mineruCacheDir.trim() : '';
  } catch {
    return '';
  }
}

export async function getStorageAuditSummary(
  request: StorageAuditSummaryRequest = {},
): Promise<StorageAuditSummary> {
  try {
    const args: Record<string, unknown> = {};
    if (typeof request.topN === 'number' && Number.isFinite(request.topN)) {
      args.topN = Math.max(1, Math.min(50, Math.round(request.topN)));
    }
    if (typeof request.includeTopPapers === 'boolean') {
      args.includeTopPapers = request.includeTopPapers;
    }
    return await invoke<StorageAuditSummary>('storage_audit_summary', args);
  } catch (error) {
    throw new Error(toErrorMessage(error, '读取存储审计报告失败'));
  }
}

const RAG_RECLAIM_ACTION_KEYS: readonly StorageReclaimActionKey[] = [
  'orphanRag',
  'supersededPdfText',
  'compactRag',
  'quantizeInt8',
];

export async function runStorageReclaim(
  request: StorageReclaimRequest,
): Promise<StorageReclaimResult> {
  try {
    const result = await invoke<StorageReclaimResult>('storage_reclaim', {
      dryRun: request.dryRun ?? true,
      actions: { ...request.actions },
    });
    const isDryRun = result?.dryRun ?? (request.dryRun ?? true);
    if (!isDryRun && typeof window !== 'undefined') {
      const ragActionExecuted = RAG_RECLAIM_ACTION_KEYS.some((key) => {
        const outcome = result?.actions?.[key];
        if (outcome) {
          return outcome.executed && !outcome.skipped;
        }
        return Boolean(request.actions[key]);
      });
      if (ragActionExecuted && typeof window.dispatchEvent === 'function') {
        window.dispatchEvent(
          new CustomEvent(RAG_INDEX_STATUS_UPDATED_EVENT, { detail: {} }),
        );
      }
    }
    return result;
  } catch (error) {
    throw new Error(toErrorMessage(error, '执行存储空间回收失败'));
  }
}
