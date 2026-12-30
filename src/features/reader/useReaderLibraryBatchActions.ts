import { useCallback, useEffect, useRef, useState } from 'react';

import { cancelMineruCloudParse } from '../../services/desktop';
import { EXTERNAL_LIBRARY_WRITE_EVENT } from '../../services/externalWrite';
import {
  getLibraryPaper,
  getLibrarySettings,
  listAllLibraryPapers,
} from '../../services/library';
import { parseMineruPages } from '../../services/mineru';
import { resolveSummaryOutputLanguage } from '../../services/summarySource';
import type { WorkspaceItem } from '../../types/reader';
import { toast } from '../../ui/toast';
import { buildMineruCachePaths } from '../../utils/mineruCache';
import {
  createImportedEventDeduper,
  LIBRARY_PAPERS_IMPORTED_EVENT,
  type LibraryPapersImportedDetail,
} from '../literature/libraryEvents';
import { scheduleLibraryItemRagIndexing } from './libraryRagIndexing';
import {
  buildMineruCacheWritePayload,
  getMissingMineruCredentialMessage,
  isMineruAbortError,
  runDocumentParseWithFallback,
} from './mineruOcrFallback';
import { assessMineruParseQuality } from './parseQuality';
import { probePdfForMineruParse } from './pdfHealthProbe';
import { canUseOriginal } from './readerAttachments';
import type { UseReaderLibraryActionsOptions } from './readerLibraryActionTypes';
import {
  clampBatchConcurrency,
  createNativeLibraryWorkspaceItem,
  EMPTY_BATCH_PROGRESS,
  getAutoParseAttemptKey,
  getAutoSummaryAttemptKey,
  normalizeBatchProgress,
  sleep,
  type BatchProgressState,
} from './readerShared';

export const AUTO_MINERU_MAX_TRANSIENT_RETRIES = 3;
export const AUTO_MINERU_BASE_COOLDOWN_MS = 30_000;

/** 跨批量/单篇解析共享的活跃 paperId 互斥锁，防止同一文献被并发重复提交。 */
const activeMineruPaperLocks = new Set<string>();

export function acquireMineruPaperLock(paperId: string): boolean {
  const key = paperId.trim();
  if (!key || activeMineruPaperLocks.has(key)) {
    return false;
  }
  activeMineruPaperLocks.add(key);
  return true;
}

export function releaseMineruPaperLock(paperId: string): void {
  const key = paperId.trim();
  if (key) {
    activeMineruPaperLocks.delete(key);
  }
}

export function isMineruPaperLocked(paperId: string): boolean {
  const key = paperId.trim();
  return Boolean(key && activeMineruPaperLocks.has(key));
}

interface AutoAttemptRecord {
  status: 'done' | 'permanent-fail' | 'cooldown';
  failures: number;
  nextRetryAt: number;
}

interface TaskIdentityBinding {
  workspaceId: string;
  paperId: string;
  source: WorkspaceItem['source'];
  sourceRevision: WorkspaceItem['sourceRevision'];
  primaryAttachmentId: WorkspaceItem['primaryAttachmentId'];
}

export interface BatchActionTriggerOptions {
  auto?: boolean;
  paperIds?: string[];
}

type UseReaderLibraryBatchActionsOptions = Pick<
  UseReaderLibraryActionsOptions,
  | 'allKnownItems'
  | 'configHydrated'
  | 'embeddingApiKey'
  | 'findExistingMineruJson'
  | 'generateLibraryPreview'
  | 'itemParseStatusMap'
  | 'l'
  | 'mineruApiToken'
  | 'saveLibraryMineruParseCache'
  | 'setError'
  | 'setPreferencesOpen'
  | 'setStatusMessage'
  | 'settings'
  | 'summaryConfigured'
  | 'syncLibraryParsedState'
> & {
  librarySettings?: UseReaderLibraryActionsOptions['librarySettings'];
  standaloneItems?: WorkspaceItem[];
  setPreferredPreferencesSection?: UseReaderLibraryActionsOptions['setPreferredPreferencesSection'];
  /** 瞬时错误自动重试冷却基准时长（毫秒，默认 30s，可供单测覆写）。 */
  autoRetryCooldownMs?: number;
};

export interface UseReaderLibraryBatchActionsResult {
  batchMineruPaused: boolean;
  batchMineruProgress: BatchProgressState;
  batchMineruRunning: boolean;
  batchSummaryPaused: boolean;
  batchSummaryProgress: BatchProgressState;
  batchSummaryRunning: boolean;
  handleBatchGenerateSummaries: (options?: BatchActionTriggerOptions) => Promise<void>;
  handleBatchMineruParse: (options?: BatchActionTriggerOptions) => Promise<void>;
  handleCancelBatchMineru: () => void;
  handleCancelBatchSummary: () => void;
  handleToggleBatchMineruPause: () => void;
  handleToggleBatchSummaryPause: () => void;
}

let batchMineruRequestSequence = 0;

function createBatchMineruRequestId(paperId: string): string {
  batchMineruRequestSequence += 1;
  return `batch-mineru-${paperId}-${Date.now().toString(36)}-${batchMineruRequestSequence}`;
}

function isTransientMineruError(error: unknown): boolean {
  if (isMineruAbortError(error)) {
    return false;
  }
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (
      code === 'DELIVERED_ARTIFACT_MISSING'
      || code === 'DELIVERED_ARTIFACT_PATH_UNSAFE'
      || code === 'MINERU_PARSE_CANCELLED'
      || code === 'SSRF_BLOCKED'
    ) {
      return false;
    }
  }
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (
    /(api\s*token|authorization|unauthori[sz]ed|forbidden|http\s*(?:400|401|403|404)|200\s*pages?|exceeds?\s*limit|200\s*页|页数超出|200\s*mb|DELIVERED_ARTIFACT_MISSING|DELIVERED_ARTIFACT_PATH_UNSAFE)/i.test(
      message,
    )
  ) {
    return false;
  }
  return /(timed?\s*out|timeout|network|fetch\s*failed|failed\s*to\s*fetch|econnreset|econnrefused|etimedout|eai_again|socket|http\s*(?:429|5\d\d)|502|503|504|rate\s*limit|temporarily|service\s*unavailable)/i.test(
    message,
  );
}

function dispatchNativeMineruStatusUpdated(item: WorkspaceItem): void {
  if (item.source !== 'native-library' || typeof window === 'undefined') {
    return;
  }
  window.dispatchEvent(
    new CustomEvent('paperquay:native-mineru-status-updated', {
      detail: {
        paperId: item.itemKey,
        mineruParsed: true,
      },
    }),
  );
}

function createTaskBinding(item: WorkspaceItem): TaskIdentityBinding {
  return {
    workspaceId: item.workspaceId,
    paperId: item.itemKey,
    source: item.source,
    sourceRevision: item.sourceRevision,
    primaryAttachmentId: item.primaryAttachmentId,
  };
}

function normalizeRequestedPaperIds(paperIds?: string[]): string[] {
  if (!Array.isArray(paperIds) || paperIds.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const rawId of paperIds) {
    if (typeof rawId !== 'string') continue;
    const trimmed = rawId.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  return normalized;
}

export function useReaderLibraryBatchActions({
  allKnownItems,
  configHydrated,
  embeddingApiKey,
  findExistingMineruJson,
  generateLibraryPreview,
  itemParseStatusMap,
  l,
  librarySettings,
  mineruApiToken,
  saveLibraryMineruParseCache,
  setError,
  setPreferencesOpen,
  setPreferredPreferencesSection,
  setStatusMessage,
  settings,
  standaloneItems,
  summaryConfigured,
  syncLibraryParsedState,
  autoRetryCooldownMs = AUTO_MINERU_BASE_COOLDOWN_MS,
}: UseReaderLibraryBatchActionsOptions): UseReaderLibraryBatchActionsResult {
  const currentItems = useRef(allKnownItems);
  currentItems.current = allKnownItems;
  const standaloneItemsRef = useRef(standaloneItems);
  standaloneItemsRef.current = standaloneItems;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const summaryConfiguredRef = useRef(summaryConfigured);
  summaryConfiguredRef.current = summaryConfigured;
  const storageDirRef = useRef<string | undefined>(librarySettings?.storageDir);
  if (librarySettings?.storageDir) {
    storageDirRef.current = librarySettings.storageDir;
  }

  const autoMineruAttemptedRef = useRef<Map<string, AutoAttemptRecord>>(new Map());
  const autoSummaryAttemptedRef = useRef<Set<string>>(new Set());
  const pendingAutoPaperIdsRef = useRef<Set<string>>(new Set());
  const pendingAutoMineruFullScanRef = useRef(false);
  const pendingAutoSummaryPaperIdsRef = useRef<Set<string>>(new Set());
  const pendingAutoSummaryFullScanRef = useRef(false);
  const importedEventDeduperRef = useRef(createImportedEventDeduper());
  const activeMineruRequestIdsRef = useRef<Set<string>>(new Set());

  const batchMineruRunningRef = useRef(false);
  const batchSummaryRunningRef = useRef(false);
  const batchMineruPausedRef = useRef(false);
  const batchSummaryPausedRef = useRef(false);
  const batchMineruCancelRequestedRef = useRef(false);
  const batchSummaryCancelRequestedRef = useRef(false);

  const [batchMineruRunning, setBatchMineruRunning] = useState(false);
  const [batchSummaryRunning, setBatchSummaryRunning] = useState(false);
  const [batchMineruPaused, setBatchMineruPaused] = useState(false);
  const [batchSummaryPaused, setBatchSummaryPaused] = useState(false);
  const [batchMineruProgress, setBatchMineruProgress] = useState<BatchProgressState>(
    EMPTY_BATCH_PROGRESS,
  );
  const [batchSummaryProgress, setBatchSummaryProgress] = useState<BatchProgressState>(
    EMPTY_BATCH_PROGRESS,
  );

  const resolveStorageDir = useCallback(async (): Promise<string | undefined> => {
    if (storageDirRef.current) {
      return storageDirRef.current;
    }
    try {
      const libSettings = await getLibrarySettings();
      if (libSettings?.storageDir) {
        storageDirRef.current = libSettings.storageDir;
      }
      return storageDirRef.current;
    } catch {
      return storageDirRef.current;
    }
  }, []);

  const resolveStandaloneItems = useCallback((): WorkspaceItem[] => {
    if (Array.isArray(standaloneItemsRef.current)) {
      return standaloneItemsRef.current;
    }
    return currentItems.current.filter((item) => item.source === 'standalone');
  }, []);

  const resolveBatchItems = useCallback(
    async (
      requestedPaperIds?: string[],
    ): Promise<{ items: WorkspaceItem[]; usedLibraryBackend: boolean; storageDir?: string }> => {
      const normalizedIds = normalizeRequestedPaperIds(requestedPaperIds);
      const storageDir = await resolveStorageDir();
      const knownByKey = new Map<string, WorkspaceItem>();
      for (const item of currentItems.current) {
        knownByKey.set(item.itemKey, item);
        knownByKey.set(item.workspaceId, item);
      }
      const standaloneList = resolveStandaloneItems();
      for (const item of standaloneList) {
        knownByKey.set(item.itemKey, item);
        knownByKey.set(item.workspaceId, item);
      }

      if (normalizedIds.length > 0) {
        const resolved: WorkspaceItem[] = [];
        const seenWorkspaceIds = new Set<string>();
        let usedLibraryBackend = false;

        for (const paperId of normalizedIds) {
          const standaloneMatch = standaloneList.find(
            (item) => item.itemKey === paperId || item.workspaceId === paperId,
          );
          if (standaloneMatch) {
            if (!seenWorkspaceIds.has(standaloneMatch.workspaceId)) {
              seenWorkspaceIds.add(standaloneMatch.workspaceId);
              resolved.push(standaloneMatch);
            }
            continue;
          }

          try {
            const freshPaper = await getLibraryPaper(paperId);
            usedLibraryBackend = true;
            if (!freshPaper) {
              continue;
            }
            const workspaceItem = createNativeLibraryWorkspaceItem(freshPaper, storageDir);
            if (workspaceItem && !seenWorkspaceIds.has(workspaceItem.workspaceId)) {
              seenWorkspaceIds.add(workspaceItem.workspaceId);
              resolved.push(workspaceItem);
            }
          } catch {
            const fallbackItem = knownByKey.get(paperId);
            if (fallbackItem && !seenWorkspaceIds.has(fallbackItem.workspaceId)) {
              seenWorkspaceIds.add(fallbackItem.workspaceId);
              resolved.push(fallbackItem);
            }
          }
        }

        return { items: resolved, usedLibraryBackend, storageDir };
      }

      try {
        const allPapers = await listAllLibraryPapers({
          sortBy: 'updatedAt',
          sortDirection: 'desc',
        });
        const merged: WorkspaceItem[] = [];
        const seenWorkspaceIds = new Set<string>();

        for (const paper of allPapers) {
          const workspaceItem = createNativeLibraryWorkspaceItem(paper, storageDir);
          if (workspaceItem && !seenWorkspaceIds.has(workspaceItem.workspaceId)) {
            seenWorkspaceIds.add(workspaceItem.workspaceId);
            merged.push(workspaceItem);
          }
        }

        for (const item of standaloneList) {
          if (!seenWorkspaceIds.has(item.workspaceId)) {
            seenWorkspaceIds.add(item.workspaceId);
            merged.push(item);
          }
        }

        return { items: merged, usedLibraryBackend: true, storageDir };
      } catch {
        const fallbackMerged: WorkspaceItem[] = [];
        const seenWorkspaceIds = new Set<string>();
        for (const item of [...currentItems.current, ...standaloneList]) {
          if (!seenWorkspaceIds.has(item.workspaceId)) {
            seenWorkspaceIds.add(item.workspaceId);
            fallbackMerged.push(item);
          }
        }
        return { items: fallbackMerged, usedLibraryBackend: false, storageDir };
      }
    },
    [resolveStandaloneItems, resolveStorageDir],
  );

  const verifyTaskBindingCurrent = useCallback(
    async (
      binding: TaskIdentityBinding,
      usedLibraryBackend: boolean,
      storageDir?: string,
    ): Promise<boolean> => {
      if (binding.source === 'native-library' && usedLibraryBackend) {
        try {
          const freshPaper = await getLibraryPaper(binding.paperId);
          if (!freshPaper) {
            return false;
          }
          const freshItem = createNativeLibraryWorkspaceItem(freshPaper, storageDir);
          if (!freshItem || !canUseOriginal(freshItem)) {
            return false;
          }
          return (
            (freshItem.sourceRevision ?? null) === (binding.sourceRevision ?? null)
            && (freshItem.primaryAttachmentId ?? null) === (binding.primaryAttachmentId ?? null)
          );
        } catch {
          return false;
        }
      }

      const pool = binding.source === 'standalone'
        ? resolveStandaloneItems()
        : currentItems.current;
      return pool.some(
        (live) =>
          live.workspaceId === binding.workspaceId
          && live.sourceRevision === binding.sourceRevision
          && live.primaryAttachmentId === binding.primaryAttachmentId
          && canUseOriginal(live),
      );
    },
    [resolveStandaloneItems],
  );

  const shouldSkipAutoMineruAttempt = useCallback((attemptKey: string): boolean => {
    const record = autoMineruAttemptedRef.current.get(attemptKey);
    if (!record) {
      return false;
    }
    if (record.status === 'done' || record.status === 'permanent-fail') {
      return true;
    }
    return Date.now() < record.nextRetryAt;
  }, []);

  const handleBatchMineruParseRef = useRef<(options?: BatchActionTriggerOptions) => Promise<void>>(
    async () => undefined,
  );
  const handleBatchGenerateSummariesRef = useRef<
    (options?: BatchActionTriggerOptions) => Promise<void>
  >(async () => undefined);

  const handleBatchMineruParse = useCallback(
    async (options?: BatchActionTriggerOptions) => {
      const auto = options?.auto ?? false;
      const requestedPaperIds = normalizeRequestedPaperIds(options?.paperIds);

      if (batchMineruRunningRef.current) {
        if (auto) {
          if (requestedPaperIds.length > 0) {
            for (const id of requestedPaperIds) {
              pendingAutoPaperIdsRef.current.add(id);
            }
          } else {
            pendingAutoMineruFullScanRef.current = true;
          }
        } else {
          const busyMessage = l(
            'MinerU 批量解析正在进行中，请稍候。',
            'MinerU batch parsing is already running.',
          );
          setStatusMessage(busyMessage);
          toast.info(busyMessage);
        }
        return;
      }

      const missingCredential = getMissingMineruCredentialMessage(
        mineruApiToken,
        settings.mineruApiBaseUrl,
      );
      if (missingCredential) {
        if (!auto) {
          const message = l('缺少 MinerU API Token', 'MinerU API Token is missing');
          setPreferredPreferencesSection?.('mineru');
          setPreferencesOpen(true);
          setError(message);
          setStatusMessage(message);
          toast.error(message);
          setBatchMineruProgress(
            normalizeBatchProgress({
              running: false,
              paused: false,
              cancelRequested: false,
              total: 0,
              completed: 0,
              succeeded: 0,
              skipped: 0,
              failed: 0,
              currentLabel: message,
              lastError: message,
            }),
          );
        }
        return;
      }

      const { items: resolvedItems, usedLibraryBackend, storageDir } =
        await resolveBatchItems(requestedPaperIds.length > 0 ? requestedPaperIds : undefined);

      if (resolvedItems.length === 0) {
        if (!auto) {
          const message = l('当前没有可解析的文献', 'No documents are available for parsing');
          setStatusMessage(message);
          toast.info(message);
          setBatchMineruProgress(
            normalizeBatchProgress({
              running: false,
              paused: false,
              cancelRequested: false,
              total: 0,
              completed: 0,
              succeeded: 0,
              skipped: 0,
              failed: 0,
              currentLabel: message,
            }),
          );
        }
        return;
      }

      const candidates = resolvedItems.filter((item) => {
        if (!canUseOriginal(item)) return false;
        const attemptKey = getAutoParseAttemptKey(item);
        return !(auto && shouldSkipAutoMineruAttempt(attemptKey));
      });

      if (candidates.length === 0) {
        if (!auto) {
          const message = l(
            '当前没有需要执行解析的文献',
            'No documents require parsing right now',
          );
          setStatusMessage(message);
          toast.info(message);
          setBatchMineruProgress(
            normalizeBatchProgress({
              running: false,
              paused: false,
              cancelRequested: false,
              total: 0,
              completed: 0,
              succeeded: 0,
              skipped: 0,
              failed: 0,
              currentLabel: message,
            }),
          );
        }
        return;
      }

      const concurrency = clampBatchConcurrency(settings.libraryBatchConcurrency);

      batchMineruRunningRef.current = true;
      batchMineruPausedRef.current = false;
      batchMineruCancelRequestedRef.current = false;
      activeMineruRequestIdsRef.current.clear();
      setBatchMineruRunning(true);
      setBatchMineruPaused(false);
      setBatchMineruProgress(
        normalizeBatchProgress({
          running: true,
          paused: false,
          cancelRequested: false,
          total: candidates.length,
          completed: 0,
          succeeded: 0,
          skipped: 0,
          failed: 0,
          inFlight: 0,
          currentLabel: candidates[0]?.title ?? '',
        }),
      );

      let parsedCount = 0;
      let existingCount = 0;
      let skippedCount = 0;
      let failedCount = 0;
      let completedCount = 0;
      let successCount = 0;
      let inFlightCount = 0;
      let lastErrorMessage = '';
      let cursor = 0;

      const waitForResumeOrCancel = async () => {
        while (batchMineruPausedRef.current && !batchMineruCancelRequestedRef.current) {
          await sleep(120);
        }

        return batchMineruCancelRequestedRef.current;
      };

      const updateProgress = (currentLabel: string) => {
        setBatchMineruProgress(
          normalizeBatchProgress({
            running: true,
            paused: batchMineruPausedRef.current,
            cancelRequested: batchMineruCancelRequestedRef.current,
            total: candidates.length,
            completed: completedCount,
            succeeded: successCount,
            skipped: skippedCount,
            failed: failedCount,
            inFlight: inFlightCount,
            currentLabel,
            ...(lastErrorMessage ? { lastError: lastErrorMessage } : {}),
          }),
        );
      };

      try {
        const runWorker = async () => {
          while (true) {
            if (await waitForResumeOrCancel()) {
              return;
            }

            const currentIndex = cursor;
            cursor += 1;

            if (currentIndex >= candidates.length || batchMineruCancelRequestedRef.current) {
              return;
            }

            const item = candidates[currentIndex];
            const binding = createTaskBinding(item);
            const attemptKey = getAutoParseAttemptKey(item);
            const currentLabel = `${currentIndex + 1}/${candidates.length} ${item.title}`;

            if (!acquireMineruPaperLock(item.itemKey)) {
              skippedCount += 1;
              completedCount += 1;
              updateProgress(currentLabel);
              continue;
            }

            inFlightCount += 1;
            if (!auto) {
              setStatusMessage(
                l(
                  `批量 MinerU 解析中：${currentLabel}`,
                  `Running MinerU batch parsing: ${currentLabel}`,
                ),
              );
            }
            updateProgress(currentLabel);

            let requestId = '';
            let itemCancelled = false;

            try {
              const stillCurrentAtStart = await verifyTaskBindingCurrent(
                binding,
                usedLibraryBackend,
                storageDir,
              );
              if (!stillCurrentAtStart) {
                skippedCount += 1;
                continue;
              }

              const existingParse = await findExistingMineruJson(item);

              if (batchMineruCancelRequestedRef.current) {
                itemCancelled = true;
                return;
              }

              const stillCurrentAfterProbe = await verifyTaskBindingCurrent(
                binding,
                usedLibraryBackend,
                storageDir,
              );
              if (!stillCurrentAfterProbe) {
                skippedCount += 1;
                continue;
              }

              if (existingParse) {
                const reusedState = syncLibraryParsedState(
                  item,
                  existingParse.jsonText,
                  existingParse.path,
                  l('已复用已有的 MinerU 结果', 'Reused the existing MinerU result'),
                );
                dispatchNativeMineruStatusUpdated(item);
                void scheduleLibraryItemRagIndexing({
                  item,
                  settings,
                  embeddingApiKey,
                  blocks: reusedState.blocks,
                  mineruPath: existingParse.path,
                  // 批量解析复用了旧结果：抽取器签名变化时不在整库扫描中重嵌入，
                  // 重建留给打开文献或手动重建。
                  skipIfSignatureMismatch: true,
                  l,
                });
                existingCount += 1;
                successCount += 1;
                autoMineruAttemptedRef.current.set(attemptKey, {
                  status: 'done',
                  failures: 0,
                  nextRetryAt: Number.POSITIVE_INFINITY,
                });
                continue;
              }

              const pdfPath = item.localPdfPath?.trim() ?? '';

              if (!pdfPath) {
                skippedCount += 1;
                autoMineruAttemptedRef.current.set(attemptKey, {
                  status: 'done',
                  failures: 0,
                  nextRetryAt: Number.POSITIVE_INFINITY,
                });
                continue;
              }

              const cachePaths = settings.mineruCacheDir.trim()
                ? buildMineruCachePaths(settings.mineruCacheDir.trim(), item)
                : null;
              requestId = createBatchMineruRequestId(item.itemKey);
              activeMineruRequestIdsRef.current.add(requestId);

              const parseResult = await runDocumentParseWithFallback({
                requestId,
                documentKey: item.workspaceId,
                pdfPath,
                extractDir: cachePaths?.directory,
                mineruApiToken,
                mineruApiBaseUrl: settings.mineruApiBaseUrl,
                modelVersion: settings.mineruModelVersion,
                language: settings.mineruLanguage,
                ocrMode: settings.mineruOcrMode,
                detectHealthProbe: () => probePdfForMineruParse(pdfPath),
                timeoutSecs: 900,
                pollIntervalSecs: 5,
              });

              const stillCurrentBeforeSave = await verifyTaskBindingCurrent(
                binding,
                usedLibraryBackend,
                storageDir,
              );
              if (!stillCurrentBeforeSave) {
                skippedCount += 1;
                continue;
              }

              const { result, jsonText } = parseResult;

              if (!jsonText?.trim()) {
                throw new Error(
                  l(
                    'MinerU 未返回可用的 JSON 结果',
                    'MinerU did not return a usable JSON result',
                  ),
                );
              }

              const qualitySummary = assessMineruParseQuality(parseMineruPages(jsonText));
              const cacheWritePayload = buildMineruCacheWritePayload(result, cachePaths?.directory);
              const savedPaths = await saveLibraryMineruParseCache({
                item,
                pdfPath,
                sourceKind: 'cloud',
                contentJsonText: cacheWritePayload.contentJsonText,
                middleJsonText: cacheWritePayload.middleJsonText,
                markdownText: cacheWritePayload.markdownText,
                batchId: result.batchId,
                dataId: result.dataId,
                fileName: result.fileName,
                zipEntries: result.zipEntries,
                modelVersion: parseResult.modelVersion,
                language: parseResult.resolvedLanguage,
                usedOcr: parseResult.usedOcr,
                mineruBackend: result.mineruBackend,
                mineruOcrEnable: result.mineruOcrEnable,
                mineruVersion: result.mineruVersion,
                qualitySummary,
              }).catch(() => null);

              const stillCurrentBeforeSync = await verifyTaskBindingCurrent(
                binding,
                usedLibraryBackend,
                storageDir,
              );
              if (!stillCurrentBeforeSync) {
                skippedCount += 1;
                continue;
              }

              const resolvedJsonPath =
                result.contentJsonPath ||
                result.middleJsonPath ||
                parseResult.resolvedJsonPath ||
                (savedPaths
                  ? result.contentJsonText?.trim()
                    ? savedPaths.contentJsonPath
                    : savedPaths.middleJsonPath
                  : 'content_list_v2.json');
              const status = savedPaths
                ? l(
                    `已完成 MinerU 解析并写入缓存：${savedPaths.directory}`,
                    `MinerU parsing finished and was cached in: ${savedPaths.directory}`,
                  )
                : l('已完成 MinerU 解析', 'MinerU parsing finished');

              const parsedState = syncLibraryParsedState(item, jsonText, resolvedJsonPath, status);
              dispatchNativeMineruStatusUpdated(item);
              void scheduleLibraryItemRagIndexing({
                item,
                settings,
                embeddingApiKey,
                blocks: parsedState.blocks,
                mineruPath: resolvedJsonPath,
                contentJsonPath: result.contentJsonPath,
                middleJsonPath: result.middleJsonPath,
                markdownText: result.markdownText,
                markdownPath: result.markdownPath,
                l,
              });
              parsedCount += 1;
              successCount += 1;
              autoMineruAttemptedRef.current.set(attemptKey, {
                status: 'done',
                failures: 0,
                nextRetryAt: Number.POSITIVE_INFINITY,
              });
            } catch (nextError) {
              if (batchMineruCancelRequestedRef.current || isMineruAbortError(nextError)) {
                itemCancelled = true;
                return;
              }
              failedCount += 1;
              lastErrorMessage =
                nextError instanceof Error
                  ? nextError.message
                  : l('MinerU 解析失败', 'MinerU parsing failed');
              if (isTransientMineruError(nextError)) {
                const previousFailures = autoMineruAttemptedRef.current.get(attemptKey)?.failures ?? 0;
                const nextFailures = previousFailures + 1;
                if (nextFailures < AUTO_MINERU_MAX_TRANSIENT_RETRIES) {
                  const backoffMs = Math.max(0, autoRetryCooldownMs) * (2 ** (nextFailures - 1));
                  autoMineruAttemptedRef.current.set(attemptKey, {
                    status: 'cooldown',
                    failures: nextFailures,
                    nextRetryAt: Date.now() + backoffMs,
                  });
                } else {
                  autoMineruAttemptedRef.current.set(attemptKey, {
                    status: 'permanent-fail',
                    failures: nextFailures,
                    nextRetryAt: Number.POSITIVE_INFINITY,
                  });
                }
              } else {
                autoMineruAttemptedRef.current.set(attemptKey, {
                  status: 'permanent-fail',
                  failures: 1,
                  nextRetryAt: Number.POSITIVE_INFINITY,
                });
              }
            } finally {
              if (requestId) {
                activeMineruRequestIdsRef.current.delete(requestId);
              }
              releaseMineruPaperLock(item.itemKey);
              inFlightCount = Math.max(0, inFlightCount - 1);
              if (!itemCancelled) {
                completedCount += 1;
              }
              updateProgress(currentLabel);
            }
          }
        };

        await Promise.all(
          Array.from({ length: Math.min(concurrency, candidates.length) }, () => runWorker()),
        );
      } finally {
        const wasCancelled = batchMineruCancelRequestedRef.current;
        batchMineruRunningRef.current = false;
        batchMineruPausedRef.current = false;
        activeMineruRequestIdsRef.current.clear();
        setBatchMineruRunning(false);
        setBatchMineruPaused(false);
        const finalProgress = normalizeBatchProgress({
          running: false,
          paused: false,
          cancelRequested: wasCancelled,
          total: candidates.length,
          completed: completedCount,
          succeeded: successCount,
          skipped: skippedCount,
          failed: failedCount,
          currentLabel: wasCancelled
            ? l(
                `MinerU 批处理已取消，已完成 ${completedCount}/${candidates.length}`,
                `MinerU batch cancelled after ${completedCount}/${candidates.length}`,
              )
            : candidates.length > 0
              ? l(
                  `批量解析进度 ${completedCount}/${candidates.length}`,
                  `Batch parse progress ${completedCount}/${candidates.length}`,
                )
              : '',
          ...(lastErrorMessage && !wasCancelled ? { lastError: lastErrorMessage } : {}),
        });
        setBatchMineruProgress(finalProgress);

        if (wasCancelled) {
          pendingAutoPaperIdsRef.current.clear();
          pendingAutoMineruFullScanRef.current = false;
        } else if (settingsRef.current.autoMineruParse) {
          if (pendingAutoMineruFullScanRef.current) {
            pendingAutoMineruFullScanRef.current = false;
            pendingAutoPaperIdsRef.current.clear();
            queueMicrotask(() => {
              void handleBatchMineruParseRef.current({ auto: true });
            });
          } else if (pendingAutoPaperIdsRef.current.size > 0) {
            const queuedPaperIds = Array.from(pendingAutoPaperIdsRef.current);
            pendingAutoPaperIdsRef.current.clear();
            queueMicrotask(() => {
              void handleBatchMineruParseRef.current({ auto: true, paperIds: queuedPaperIds });
            });
          }
        }
      }

      if (!auto) {
        const wasCancelled = batchMineruCancelRequestedRef.current;
        const cancelledCount = Math.max(0, candidates.length - (successCount + skippedCount + failedCount));
        if (lastErrorMessage && !wasCancelled) {
          setError(lastErrorMessage);
        }

        const summaryMessage = wasCancelled
          ? l(
              `MinerU 批处理已取消：新增 ${parsedCount}，复用 ${existingCount}，跳过 ${skippedCount}，失败 ${failedCount}，取消 ${cancelledCount}`,
              `MinerU batch cancelled: parsed ${parsedCount}, reused ${existingCount}, skipped ${skippedCount}, failed ${failedCount}, cancelled ${cancelledCount}`,
            )
          : l(
              `MinerU 批处理完成：新增 ${parsedCount}，复用 ${existingCount}，跳过 ${skippedCount}，失败 ${failedCount}`,
              `MinerU batch finished: parsed ${parsedCount}, reused ${existingCount}, skipped ${skippedCount}, failed ${failedCount}`,
            );

        setStatusMessage(summaryMessage);
        if (wasCancelled) {
          toast.info(summaryMessage);
        } else if (failedCount > 0) {
          toast.error(summaryMessage, lastErrorMessage ? { description: lastErrorMessage } : {});
        } else {
          toast.success(summaryMessage);
        }
      }
    },
    [
      autoRetryCooldownMs,
      embeddingApiKey,
      findExistingMineruJson,
      l,
      mineruApiToken,
      resolveBatchItems,
      saveLibraryMineruParseCache,
      setError,
      setPreferencesOpen,
      setPreferredPreferencesSection,
      setStatusMessage,
      settings,
      shouldSkipAutoMineruAttempt,
      syncLibraryParsedState,
      verifyTaskBindingCurrent,
    ],
  );
  handleBatchMineruParseRef.current = handleBatchMineruParse;

  const handleBatchGenerateSummaries = useCallback(
    async (options?: BatchActionTriggerOptions) => {
      const auto = options?.auto ?? false;
      const requestedPaperIds = normalizeRequestedPaperIds(options?.paperIds);

      if (batchSummaryRunningRef.current) {
        if (auto) {
          if (requestedPaperIds.length > 0) {
            for (const id of requestedPaperIds) {
              pendingAutoSummaryPaperIdsRef.current.add(id);
            }
          } else {
            pendingAutoSummaryFullScanRef.current = true;
          }
        } else {
          const busyMessage = l(
            '批量概览生成正在进行中，请稍候。',
            'Batch overview generation is already running.',
          );
          setStatusMessage(busyMessage);
          toast.info(busyMessage);
        }
        return;
      }

      if (!summaryConfigured) {
        if (!auto) {
          const message = l('缺少概览模型配置', 'Overview model configuration is missing');
          setPreferencesOpen(true);
          setError(message);
          setStatusMessage(message);
          toast.error(message);
          setBatchSummaryProgress(
            normalizeBatchProgress({
              running: false,
              paused: false,
              cancelRequested: false,
              total: 0,
              completed: 0,
              succeeded: 0,
              skipped: 0,
              failed: 0,
              currentLabel: message,
              lastError: message,
            }),
          );
        }
        return;
      }

      let resolvedItems: WorkspaceItem[] = [];
      let usedLibraryBackend = false;
      let storageDir: string | undefined;
      try {
        const resolved = await resolveBatchItems(
          requestedPaperIds.length > 0 ? requestedPaperIds : undefined,
        );
        resolvedItems = resolved.items;
        usedLibraryBackend = resolved.usedLibraryBackend;
        storageDir = resolved.storageDir;
      } catch (resolveError) {
        if (!auto) {
          const message =
            resolveError instanceof Error
              ? resolveError.message
              : l('读取文献库失败', 'Failed to load library papers');
          setError(message);
          setStatusMessage(message);
          toast.error(message);
          setBatchSummaryProgress(
            normalizeBatchProgress({
              running: false,
              total: 0,
              completed: 0,
              succeeded: 0,
              skipped: 0,
              failed: 0,
              currentLabel: message,
              lastError: message,
            }),
          );
        }
        return;
      }

      if (resolvedItems.length === 0) {
        if (!auto) {
          const message = l(
            '当前没有可生成概览的文献',
            'No documents are available for overview generation',
          );
          setStatusMessage(message);
          toast.info(message);
          setBatchSummaryProgress(
            normalizeBatchProgress({
              running: false,
              total: 0,
              completed: 0,
              succeeded: 0,
              skipped: 0,
              failed: 0,
              currentLabel: message,
            }),
          );
        }
        return;
      }

      const concurrency = clampBatchConcurrency(settings.libraryBatchConcurrency);
      const preparedCandidates = await Promise.all(
        resolvedItems.filter(canUseOriginal).map(async (item) => {
          const parseResult =
            settings.summarySourceMode === 'mineru-markdown'
              ? await findExistingMineruJson(item).catch(() => null)
              : null;
          const hasParse = Boolean(parseResult);
          const attemptKey = getAutoSummaryAttemptKey(
            item,
            settings.summarySourceMode,
            resolveSummaryOutputLanguage(settings),
            hasParse,
          );

          return {
            item,
            hasParse,
            attemptKey,
          };
        }),
      );
      const candidates = preparedCandidates.filter(
        ({ attemptKey }) => !(auto && autoSummaryAttemptedRef.current.has(attemptKey)),
      );

      if (candidates.length === 0) {
        if (!auto) {
          const message = l(
            '当前没有需要生成概览的文献',
            'No documents require overview generation right now',
          );
          setStatusMessage(message);
          toast.info(message);
          setBatchSummaryProgress(
            normalizeBatchProgress({
              running: false,
              total: 0,
              completed: 0,
              succeeded: 0,
              skipped: 0,
              failed: 0,
              currentLabel: message,
            }),
          );
        }
        return;
      }

      batchSummaryRunningRef.current = true;
      batchSummaryPausedRef.current = false;
      batchSummaryCancelRequestedRef.current = false;
      setBatchSummaryRunning(true);
      setBatchSummaryPaused(false);
      setBatchSummaryProgress(
        normalizeBatchProgress({
          running: true,
          paused: false,
          cancelRequested: false,
          total: candidates.length,
          completed: 0,
          succeeded: 0,
          skipped: 0,
          failed: 0,
          inFlight: 0,
          currentLabel: candidates[0]?.item.title ?? '',
        }),
      );

      let succeededCount = 0;
      let skippedCount = 0;
      let failedCount = 0;
      let completedCount = 0;
      let inFlightCount = 0;
      let lastErrorMessage = '';
      let cursor = 0;

      const waitForResumeOrCancel = async () => {
        while (batchSummaryPausedRef.current && !batchSummaryCancelRequestedRef.current) {
          await sleep(120);
        }

        return batchSummaryCancelRequestedRef.current;
      };

      const updateProgress = (currentLabel: string) => {
        setBatchSummaryProgress(
          normalizeBatchProgress({
            running: true,
            paused: batchSummaryPausedRef.current,
            cancelRequested: batchSummaryCancelRequestedRef.current,
            total: candidates.length,
            completed: completedCount,
            succeeded: succeededCount,
            skipped: skippedCount,
            failed: failedCount,
            inFlight: inFlightCount,
            currentLabel,
            ...(lastErrorMessage ? { lastError: lastErrorMessage } : {}),
          }),
        );
      };

      try {
        const runWorker = async () => {
          while (true) {
            if (await waitForResumeOrCancel()) {
              return;
            }

            const currentIndex = cursor;
            cursor += 1;

            if (currentIndex >= candidates.length || batchSummaryCancelRequestedRef.current) {
              return;
            }

            const candidate = candidates[currentIndex];
            const binding = createTaskBinding(candidate.item);
            const currentLabel = `${currentIndex + 1}/${candidates.length} ${candidate.item.title}`;
            inFlightCount += 1;

            if (!auto) {
              setStatusMessage(
                l(
                  `正在批量生成概览：${currentLabel}`,
                  `Generating overviews in batch: ${currentLabel}`,
                ),
              );
            }

            updateProgress(currentLabel);

            try {
              const stillCurrent = await verifyTaskBindingCurrent(
                binding,
                usedLibraryBackend,
                storageDir,
              );
              if (!stillCurrent) {
                skippedCount += 1;
                continue;
              }

              if (
                settings.summarySourceMode === 'pdf-text' &&
                !candidate.item.localPdfPath?.trim()
              ) {
                skippedCount += 1;
                continue;
              }

              if (settings.summarySourceMode === 'mineru-markdown' && !candidate.hasParse) {
                skippedCount += 1;
                continue;
              }

              const outcome = await generateLibraryPreview(candidate.item, false, {
                allowGenerate: true,
              });

              if (outcome === 'failed') {
                failedCount += 1;
                lastErrorMessage =
                  lastErrorMessage
                  || l(`概览生成失败：${candidate.item.title}`, `Failed to generate overview: ${candidate.item.title}`);
              } else if (outcome === 'skipped') {
                skippedCount += 1;
              } else {
                succeededCount += 1;
              }
            } catch (nextError) {
              failedCount += 1;
              lastErrorMessage =
                nextError instanceof Error
                  ? nextError.message
                  : l('批量生成概览失败', 'Batch overview generation failed');
            } finally {
              inFlightCount = Math.max(0, inFlightCount - 1);
              completedCount += 1;
              autoSummaryAttemptedRef.current.add(candidate.attemptKey);
              updateProgress(currentLabel);
            }
          }
        };

        await Promise.all(
          Array.from({ length: Math.min(concurrency, candidates.length) }, () => runWorker()),
        );
      } catch (outerError) {
        lastErrorMessage =
          outerError instanceof Error
            ? outerError.message
            : l('批量生成概览失败', 'Batch overview generation failed');
      } finally {
        const wasCancelled = batchSummaryCancelRequestedRef.current;
        batchSummaryRunningRef.current = false;
        batchSummaryPausedRef.current = false;
        setBatchSummaryRunning(false);
        setBatchSummaryPaused(false);
        setBatchSummaryProgress(
          normalizeBatchProgress({
            running: false,
            paused: false,
            cancelRequested: wasCancelled,
            total: candidates.length,
            completed: completedCount,
            succeeded: succeededCount,
            skipped: skippedCount,
            failed: failedCount,
            currentLabel: wasCancelled
              ? l(
                  `批量概览已取消，已完成 ${completedCount}/${candidates.length}`,
                  `Batch overview cancelled after ${completedCount}/${candidates.length}`,
                )
              : candidates.length > 0
                ? l(
                    `批量概览进度 ${completedCount}/${candidates.length}`,
                    `Batch overview progress ${completedCount}/${candidates.length}`,
                  )
                : '',
            ...(lastErrorMessage && !wasCancelled ? { lastError: lastErrorMessage } : {}),
          }),
        );

        if (wasCancelled) {
          pendingAutoSummaryPaperIdsRef.current.clear();
          pendingAutoSummaryFullScanRef.current = false;
        } else if (settingsRef.current.autoGenerateSummary && summaryConfiguredRef.current) {
          if (pendingAutoSummaryFullScanRef.current) {
            pendingAutoSummaryFullScanRef.current = false;
            pendingAutoSummaryPaperIdsRef.current.clear();
            queueMicrotask(() => {
              void handleBatchGenerateSummariesRef.current({ auto: true });
            });
          } else if (pendingAutoSummaryPaperIdsRef.current.size > 0) {
            const queuedPaperIds = Array.from(pendingAutoSummaryPaperIdsRef.current);
            pendingAutoSummaryPaperIdsRef.current.clear();
            queueMicrotask(() => {
              void handleBatchGenerateSummariesRef.current({ auto: true, paperIds: queuedPaperIds });
            });
          }
        }
      }

      if (!auto) {
        const wasCancelled = batchSummaryCancelRequestedRef.current;
        const cancelledCount = Math.max(
          0,
          candidates.length - (succeededCount + skippedCount + failedCount),
        );
        if (lastErrorMessage && !wasCancelled) {
          setError(lastErrorMessage);
        }

        const summaryMessage = wasCancelled
          ? l(
              `概览批处理已取消：成功 ${succeededCount}，跳过 ${skippedCount}，失败 ${failedCount}，取消 ${cancelledCount}`,
              `Overview batch cancelled: succeeded ${succeededCount}, skipped ${skippedCount}, failed ${failedCount}, cancelled ${cancelledCount}`,
            )
          : l(
              `概览批处理完成：成功 ${succeededCount}，跳过 ${skippedCount}，失败 ${failedCount}`,
              `Overview batch finished: succeeded ${succeededCount}, skipped ${skippedCount}, failed ${failedCount}`,
            );
        setStatusMessage(summaryMessage);
        if (wasCancelled) {
          toast.info(summaryMessage);
        } else if (failedCount > 0) {
          toast.error(summaryMessage, lastErrorMessage ? { description: lastErrorMessage } : {});
        } else {
          toast.success(summaryMessage);
        }
      }
    },
    [
      findExistingMineruJson,
      generateLibraryPreview,
      l,
      resolveBatchItems,
      setError,
      setPreferencesOpen,
      setStatusMessage,
      settings,
      summaryConfigured,
      verifyTaskBindingCurrent,
    ],
  );
  handleBatchGenerateSummariesRef.current = handleBatchGenerateSummaries;

  const handleToggleBatchMineruPause = useCallback(() => {
    if (!batchMineruRunningRef.current) {
      return;
    }

    const nextPaused = !batchMineruPausedRef.current;
    batchMineruPausedRef.current = nextPaused;
    setBatchMineruPaused(nextPaused);
    setBatchMineruProgress((current) =>
      current.running
        ? normalizeBatchProgress({
            ...current,
            paused: nextPaused,
            cancelRequested: batchMineruCancelRequestedRef.current,
          })
        : current,
    );
    const message = nextPaused
      ? l('已暂停 MinerU 批量解析', 'Paused the MinerU batch parsing')
      : l('已继续 MinerU 批量解析', 'Resumed the MinerU batch parsing');
    setStatusMessage(message);
    toast.info(message);
  }, [l, setStatusMessage]);

  const handleCancelBatchMineru = useCallback(() => {
    if (!batchMineruRunningRef.current || batchMineruCancelRequestedRef.current) {
      return;
    }

    batchMineruCancelRequestedRef.current = true;
    batchMineruPausedRef.current = false;
    pendingAutoPaperIdsRef.current.clear();
    pendingAutoMineruFullScanRef.current = false;
    setBatchMineruPaused(false);

    for (const activeRequestId of Array.from(activeMineruRequestIdsRef.current)) {
      void cancelMineruCloudParse(activeRequestId).catch(() => undefined);
    }

    setBatchMineruProgress((current) =>
      current.running
        ? normalizeBatchProgress({
            ...current,
            paused: false,
            cancelRequested: true,
            currentLabel:
              current.currentLabel ||
              l(
                '正在中止当前 MinerU 解析任务…',
                'Aborting in-flight MinerU parsing tasks...',
              ),
          })
        : current,
    );
    const message = l(
      '正在取消 MinerU 批量解析，正在中止进行中的请求。',
      'Cancelling MinerU batch parsing and aborting in-flight requests.',
    );
    setStatusMessage(message);
    toast.info(message);
  }, [l, setStatusMessage]);

  const handleToggleBatchSummaryPause = useCallback(() => {
    if (!batchSummaryRunningRef.current) {
      return;
    }

    const nextPaused = !batchSummaryPausedRef.current;
    batchSummaryPausedRef.current = nextPaused;
    setBatchSummaryPaused(nextPaused);
    setBatchSummaryProgress((current) =>
      current.running
        ? normalizeBatchProgress({
            ...current,
            paused: nextPaused,
            cancelRequested: batchSummaryCancelRequestedRef.current,
          })
        : current,
    );
    const message = nextPaused
      ? l('已暂停批量概览生成', 'Paused the batch overview generation')
      : l('已继续批量概览生成', 'Resumed the batch overview generation');
    setStatusMessage(message);
    toast.info(message);
  }, [l, setStatusMessage]);

  const handleCancelBatchSummary = useCallback(() => {
    if (!batchSummaryRunningRef.current || batchSummaryCancelRequestedRef.current) {
      return;
    }

    batchSummaryCancelRequestedRef.current = true;
    batchSummaryPausedRef.current = false;
    pendingAutoSummaryPaperIdsRef.current.clear();
    pendingAutoSummaryFullScanRef.current = false;
    setBatchSummaryPaused(false);
    setBatchSummaryProgress((current) =>
      current.running
        ? normalizeBatchProgress({
            ...current,
            paused: false,
            cancelRequested: true,
            currentLabel:
              current.currentLabel ||
              l(
                '正在等待当前任务结束后取消…',
                'Waiting for the current task to finish before cancelling...',
              ),
          })
        : current,
    );
    const message = l(
      '正在取消批量概览生成，当前进行中的任务完成后将停止。',
      'Cancelling the batch overview generation. It will stop after the current tasks finish.',
    );
    setStatusMessage(message);
    toast.info(message);
  }, [l, setStatusMessage]);

  useEffect(() => {
    autoMineruAttemptedRef.current.clear();
  }, [
    mineruApiToken,
    settings.mineruApiBaseUrl,
    settings.autoLoadSiblingJson,
    settings.autoMineruParse,
    settings.mineruCacheDir,
  ]);

  useEffect(() => {
    autoSummaryAttemptedRef.current.clear();
  }, [
    settings.autoGenerateSummary,
    settings.autoLoadSiblingJson,
    settings.mineruCacheDir,
    settings.summaryOutputLanguage,
    settings.summarySourceMode,
    settings.uiLanguage,
    summaryConfigured,
  ]);

  // R2: 订阅新导入文献事件与外部写入事件，将新 paperIds 推入自动队列并在当前批结束后自动续跑。
  useEffect(() => {
    if (!configHydrated || typeof window === 'undefined') {
      return undefined;
    }

    const handlePapersImported = (event: Event) => {
      const detail = (event as CustomEvent<LibraryPapersImportedDetail>).detail;
      if (!detail || !importedEventDeduperRef.current.shouldProcess(detail.eventId)) {
        return;
      }
      const paperIds = normalizeRequestedPaperIds(detail.paperIds);
      if (paperIds.length === 0) {
        return;
      }

      if (settingsRef.current.autoMineruParse) {
        if (batchMineruRunningRef.current) {
          for (const id of paperIds) {
            pendingAutoPaperIdsRef.current.add(id);
          }
        } else {
          void handleBatchMineruParseRef.current({ auto: true, paperIds });
        }
      }

      if (settingsRef.current.autoGenerateSummary && summaryConfiguredRef.current) {
        if (batchSummaryRunningRef.current) {
          for (const id of paperIds) {
            pendingAutoSummaryPaperIdsRef.current.add(id);
          }
        } else {
          void handleBatchGenerateSummariesRef.current({ auto: true, paperIds });
        }
      }
    };

    const handleExternalLibraryWrite = () => {
      if (settingsRef.current.autoMineruParse) {
        if (batchMineruRunningRef.current) {
          pendingAutoMineruFullScanRef.current = true;
        } else {
          void handleBatchMineruParseRef.current({ auto: true });
        }
      }

      if (settingsRef.current.autoGenerateSummary && summaryConfiguredRef.current) {
        if (batchSummaryRunningRef.current) {
          pendingAutoSummaryFullScanRef.current = true;
        } else {
          void handleBatchGenerateSummariesRef.current({ auto: true });
        }
      }
    };

    window.addEventListener(LIBRARY_PAPERS_IMPORTED_EVENT, handlePapersImported);
    window.addEventListener(EXTERNAL_LIBRARY_WRITE_EVENT, handleExternalLibraryWrite);

    return () => {
      window.removeEventListener(LIBRARY_PAPERS_IMPORTED_EVENT, handlePapersImported);
      window.removeEventListener(EXTERNAL_LIBRARY_WRITE_EVENT, handleExternalLibraryWrite);
    };
  }, [configHydrated]);

  useEffect(() => {
    if (!configHydrated || !settings.autoMineruParse) {
      return;
    }

    if (batchMineruRunningRef.current) {
      pendingAutoMineruFullScanRef.current = true;
      return;
    }

    void handleBatchMineruParse({ auto: true });
  }, [
    configHydrated,
    handleBatchMineruParse,
    settings.autoMineruParse,
  ]);

  useEffect(() => {
    if (!configHydrated || !settings.autoGenerateSummary || !summaryConfigured) {
      return;
    }

    if (batchSummaryRunningRef.current) {
      pendingAutoSummaryFullScanRef.current = true;
      return;
    }

    void handleBatchGenerateSummaries({ auto: true });
  }, [
    configHydrated,
    handleBatchGenerateSummaries,
    itemParseStatusMap,
    settings.autoGenerateSummary,
    settings.summaryOutputLanguage,
    settings.uiLanguage,
    summaryConfigured,
  ]);

  return {
    batchMineruPaused,
    batchMineruProgress,
    batchMineruRunning,
    batchSummaryPaused,
    batchSummaryProgress,
    batchSummaryRunning,
    handleBatchGenerateSummaries,
    handleBatchMineruParse,
    handleCancelBatchMineru,
    handleCancelBatchSummary,
    handleToggleBatchMineruPause,
    handleToggleBatchSummaryPause,
  };
}
