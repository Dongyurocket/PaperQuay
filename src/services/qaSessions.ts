import { invoke } from '../platform/electron/core.ts';
import type {
  DocumentChatSession,
  QaSessionImportBatchResult,
  QaSessionScopeType,
  QaSessionSearchHit,
} from '../types/reader.ts';
import {
  collectLegacyLocalStorageQaSessions,
  isQaSessionsMigratedToSqlite,
  markQaSessionsMigratedToSqlite,
  cleanupLegacyPaperHistoryQaStorage,
  type LegacyMigratedQaSession,
} from '../utils/paperHistory.ts';

export type QaSessionMutationEvent =
  | {
      type: 'upsert';
      session: DocumentChatSession;
    }
  | {
      type: 'rename';
      sessionId: string;
      title: string;
      session: DocumentChatSession | null;
    }
  | {
      type: 'delete';
      sessionId: string;
      scopeType?: QaSessionScopeType;
      workspaceId?: string | null;
    };

type QaSessionMutationListener = (event: QaSessionMutationEvent) => void;

const mutationListeners = new Set<QaSessionMutationListener>();

function emitQaSessionMutation(event: QaSessionMutationEvent): void {
  for (const listener of [...mutationListeners]) {
    try {
      listener(event);
    } catch {
      // 忽略单个订阅方异常，不影响其他标签页同步。
    }
  }
}

export function subscribeQaSessionMutations(listener: QaSessionMutationListener): () => void {
  mutationListeners.add(listener);
  return () => {
    mutationListeners.delete(listener);
  };
}

export function isQaSessionSqliteAvailable(): boolean {
  return typeof window !== 'undefined' && typeof window.paperquay?.invoke === 'function';
}

export interface ListQaSessionsRequest {
  scopeType?: 'paper' | 'global' | 'all';
  workspaceId?: string | null;
  includeMessages?: boolean;
  limit?: number;
  offset?: number;
}

export async function listQaSessions(
  request: ListQaSessionsRequest = {},
): Promise<DocumentChatSession[]> {
  return invoke<DocumentChatSession[]>('qa_sessions_list', {
    scopeType: request.scopeType,
    workspaceId: request.workspaceId ?? null,
    includeMessages: request.includeMessages,
    limit: request.limit,
    offset: request.offset,
  });
}

export async function getQaSession(sessionId: string): Promise<DocumentChatSession | null> {
  return invoke<DocumentChatSession | null>('qa_sessions_get', { sessionId });
}

export async function upsertQaSession(
  session: Partial<DocumentChatSession> & { id: string },
  options?: { pruneRemovedMessages?: boolean; silent?: boolean },
): Promise<DocumentChatSession | null> {
  const saved = await invoke<DocumentChatSession | null>('qa_sessions_upsert', {
    session,
    pruneRemovedMessages: options?.pruneRemovedMessages,
  });
  if (saved && !options?.silent) {
    emitQaSessionMutation({ type: 'upsert', session: saved });
  }
  return saved;
}

export async function renameQaSession(
  sessionId: string,
  title: string,
): Promise<DocumentChatSession | null> {
  const updated = await invoke<DocumentChatSession | null>('qa_sessions_rename', {
    sessionId,
    title,
  });
  emitQaSessionMutation({ type: 'rename', sessionId, title, session: updated });
  return updated;
}

export async function deleteQaSession(
  sessionId: string,
  meta?: { scopeType?: QaSessionScopeType; workspaceId?: string | null },
): Promise<{ deleted: boolean }> {
  const result = await invoke<{ deleted: boolean }>('qa_sessions_delete', { sessionId });
  if (result?.deleted) {
    emitQaSessionMutation({
      type: 'delete',
      sessionId,
      scopeType: meta?.scopeType,
      workspaceId: meta?.workspaceId,
    });
  }
  return result;
}

export interface SearchQaSessionsRequest {
  query: string;
  scopeType?: 'paper' | 'global' | 'all';
  workspaceId?: string | null;
  limit?: number;
}

export async function searchQaSessions(
  request: SearchQaSessionsRequest,
): Promise<QaSessionSearchHit[]> {
  return invoke<QaSessionSearchHit[]>('qa_sessions_search', {
    query: request.query,
    scopeType: request.scopeType,
    workspaceId: request.workspaceId ?? null,
    limit: request.limit,
  });
}

export async function importQaSessionsBatch(
  sessions: Array<Partial<DocumentChatSession> & { id: string }>,
  conflictStrategy: 'keep-newer' | 'skip-existing' | 'overwrite' = 'keep-newer',
): Promise<QaSessionImportBatchResult> {
  return invoke<QaSessionImportBatchResult>('qa_sessions_import_batch', {
    sessions,
    conflictStrategy,
  });
}

export interface QaSessionsMigrationStatus {
  available: boolean;
  migrated: boolean;
  alreadyDone: boolean;
  sourceCount: number;
  importedCount: number;
  updatedCount: number;
  skippedCount: number;
}

export interface QaSessionsMigrationDeps {
  isAvailable?: () => boolean;
  collectLegacy?: () => LegacyMigratedQaSession[];
  importBatch?: (
    sessions: LegacyMigratedQaSession[],
    conflictStrategy: 'keep-newer' | 'skip-existing' | 'overwrite',
  ) => Promise<QaSessionImportBatchResult>;
  batchSize?: number;
}

export const PAPER_QA_LEGACY_CLEANUP_V2_KEY = 'paperquay:qa-sessions-legacy-cleanup:v2';

const DEFAULT_MIGRATION_BATCH_SIZE = 50;
let inflightMigrationPromise: Promise<QaSessionsMigrationStatus> | null = null;

function hasCompletedLegacyQaStorageCleanupV2(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(PAPER_QA_LEGACY_CLEANUP_V2_KEY) === '1';
  } catch {
    return false;
  }
}

function runOneTimeLegacyQaStorageCleanupV2(): void {
  if (hasCompletedLegacyQaStorageCleanupV2()) return;
  cleanupLegacyPaperHistoryQaStorage();
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(PAPER_QA_LEGACY_CLEANUP_V2_KEY, '1');
    }
  } catch {
    // 配额紧张时不阻断应用运行。
  }
}

/** 仅用于测试重置单飞迁移状态。 */
export function resetQaSessionsMigrationStateForTest(): void {
  inflightMigrationPromise = null;
}

/**
 * 一次性 `localStorage -> SQLite` 静默无损迁移（幂等 + 单飞并发保护）。
 * - 若已有迁移标记，直接跳过扫描与 IPC。
 * - 若存在旧会话，分批以 `conflictStrategy: 'keep-newer'` 幂等导入 SQLite（不覆盖 SQLite 中更新的会话）。
 * - 全部批次成功后写入完成标记；保留原 `localStorage` 分片作一个版本的只读兜底。
 * - 任一批次失败不写完成标记，允许下次启动或打开阅读器时自动重试。
 */
export async function ensureQaSessionsMigratedToSqlite(
  deps?: QaSessionsMigrationDeps,
): Promise<QaSessionsMigrationStatus> {
  const availableCheck = deps?.isAvailable ?? isQaSessionSqliteAvailable;
  if (!availableCheck()) {
    return {
      available: false,
      migrated: false,
      alreadyDone: false,
      sourceCount: 0,
      importedCount: 0,
      updatedCount: 0,
      skippedCount: 0,
    };
  }

  if (isQaSessionsMigratedToSqlite()) {
    if (!deps) runOneTimeLegacyQaStorageCleanupV2();
    return {
      available: true,
      migrated: true,
      alreadyDone: true,
      sourceCount: 0,
      importedCount: 0,
      updatedCount: 0,
      skippedCount: 0,
    };
  }

  const runMigration = async (): Promise<QaSessionsMigrationStatus> => {
    const collect = deps?.collectLegacy ?? collectLegacyLocalStorageQaSessions;
    const importBatch = deps?.importBatch ?? importQaSessionsBatch;
    const batchSize = Math.max(1, deps?.batchSize ?? DEFAULT_MIGRATION_BATCH_SIZE);

    const legacySessions = collect();
    let importedCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;

    for (let index = 0; index < legacySessions.length; index += batchSize) {
      const slice = legacySessions.slice(index, index + batchSize);
      const res = await importBatch(slice, 'keep-newer');
      importedCount += Number(res?.importedCount) || 0;
      updatedCount += Number(res?.updatedCount) || 0;
      skippedCount += Number(res?.skippedCount) || 0;
    }

    markQaSessionsMigratedToSqlite({
      sourceCount: legacySessions.length,
      importedCount,
      updatedCount,
      skippedCount,
    });
    if (!deps) runOneTimeLegacyQaStorageCleanupV2();

    return {
      available: true,
      migrated: true,
      alreadyDone: false,
      sourceCount: legacySessions.length,
      importedCount,
      updatedCount,
      skippedCount,
    };
  };

  // 自定义依赖的测试路径直接执行；默认运行时路径共享单飞 Promise。
  if (deps) {
    return runMigration();
  }

  if (!inflightMigrationPromise) {
    inflightMigrationPromise = runMigration().finally(() => {
      inflightMigrationPromise = null;
    });
  }

  return inflightMigrationPromise;
}
