import { canUseOriginal } from './readerAttachments';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { flattenMineruPages, parseMineruPages } from '../../services/mineru';
import {
  buildRagEmbeddingModelKey,
  cancelActiveRagIndexing,
  ragListIndexStatuses,
} from '../../services/rag';
import { isRagAuthOrBillingError } from '../../services/ragIndexError';
import {
  resolveRagBatchForce,
  aggregateRagIndexStatus,
  groupRagIndexStatuses,
  RAG_INDEX_STATUS_UPDATED_EVENT,
  selectRagBatchTargets,
  summarizeRagIndexOverview,
  type RagAggregateStatus,
  type RagBatchMode,
  type RagBatchSelection,
  type RagIndexOverview,
} from '../../services/ragIndexStatus';
import type { RagDocumentIndexStatus, ReaderSettings, WorkspaceItem } from '../../types/reader';
import {
  indexLibraryPaperMineruSource,
  inspectLibraryPaperMineruRagRefresh,
} from './libraryRagIndexing';
import { EMPTY_BATCH_PROGRESS, sleep, type BatchProgressState } from './readerShared';
import { confirmAction } from '../../ui/confirmHost';
import { toast } from '../../ui/toast';

type LocaleTextPicker = <T>(zh: T, en: T) => T;

interface UseReaderRagIndexActionsOptions {
  allKnownItems: WorkspaceItem[];
  configHydrated: boolean;
  embeddingApiKey: string;
  /** 全库文献条目（按需加载）；缺省时只覆盖已打开文献。 */
  libraryItems?: WorkspaceItem[];
  /** 全库 MinerU 解析状态（workspaceId → 是否已解析）。 */
  libraryMineruParsed?: Record<string, boolean | undefined>;
  /** 单篇按需解析：文献库详情页或批量任务遇到尚未加载的文献时使用。 */
  resolveIndexableItem?: (documentKey: string) => Promise<WorkspaceItem | null>;
  findExistingMineruJson: (
    item: WorkspaceItem,
  ) => Promise<{ jsonText: string; path: string } | null>;
  itemParseStatusMap: Record<string, boolean | undefined>;
  l: LocaleTextPicker;
  setStatusMessage: (message: string) => void;
  settings: ReaderSettings;
}

export interface RagBatchOptions {
  mode?: RagBatchMode;
  /** 只处理这些文献（文献库选中批量）；缺省时按设置页全库候选。 */
  paperIds?: string[];
  reason?: 'manual' | 'auto';
  /** 手动动作绕过失败冷却；自动重试保留冷却。 */
  force?: boolean;
}

export interface IndexableRagEntry {
  documentKey: string;
  workspaceId: string;
  title: string;
  ragEnabled?: boolean;
  item: WorkspaceItem;
}

function toIndexableRagEntry(item: WorkspaceItem): IndexableRagEntry {
  return {
    documentKey: item.itemKey,
    workspaceId: item.workspaceId,
    title: item.title,
    ragEnabled: item.ragEnabled,
    item,
  };
}

/**
 * Resolve the freshest indexable entry for an explicit user-triggered index action.
 * Prefers a fresh SQLite read (`resolveIndexableItem`) so stale in-memory workspace
 * snapshots (e.g. `ragEnabled`, `sourceRevision`, `sourcePaused`) never block indexing;
 * falls back to cached entries only when `resolveIndexableItem` is absent or returns null.
 */
export async function resolveFreshIndexableEntry(
  documentKey: string,
  cachedEntries: readonly IndexableRagEntry[],
  resolveIndexableItem?: (documentKey: string) => Promise<WorkspaceItem | null>,
): Promise<IndexableRagEntry | undefined> {
  if (resolveIndexableItem) {
    try {
      const item = await resolveIndexableItem(documentKey);
      if (item) {
        return toIndexableRagEntry(item);
      }
    } catch {
      // Fresh read failed; fall back to cached entry below.
    }
  }

  return cachedEntries.find((candidate) => candidate.documentKey === documentKey);
}

/**
 * Resolve batch entries for RAG preview/indexing.
 * When explicit `paperIds` are provided and `resolveIndexableItem` is available,
 * reads fresh snapshots from SQLite first and falls back to cached entries if unavailable.
 */
export async function resolveFreshBatchEntries(
  paperIds: readonly string[] | undefined,
  cachedEntries: readonly IndexableRagEntry[],
  resolveIndexableItem?: (documentKey: string) => Promise<WorkspaceItem | null>,
): Promise<IndexableRagEntry[]> {
  if (!paperIds) {
    return [...cachedEntries];
  }

  const byDocumentKey = new Map(cachedEntries.map((entry) => [entry.documentKey, entry]));
  const entries: IndexableRagEntry[] = [];
  const seen = new Set<string>();

  for (const paperId of [...new Set(paperIds)]) {
    let entry: IndexableRagEntry | undefined;

    if (resolveIndexableItem) {
      try {
        const item = await resolveIndexableItem(paperId);
        if (item) {
          entry = toIndexableRagEntry(item);
        }
      } catch {
        // 解析失败回退到缓存条目。
      }
    }

    if (!entry) {
      entry = byDocumentKey.get(paperId);
    }

    if (entry && !seen.has(entry.documentKey)) {
      seen.add(entry.documentKey);
      entries.push(entry);
    }
  }

  return entries;
}

export interface RagIndexStatusEventPatchDetail {
  documentKey?: string;
  paperId?: string;
  status?: RagAggregateStatus;
  title?: string;
  error?: string;
  sourceType?: string;
  phase?: 'lexical-ready' | 'embedding' | 'ready' | 'failed';
  lexicalReadyAt?: number | null;
  indexedChunkCount?: number;
  totalChunkCount?: number;
  indexedChunks?: number;
  totalChunks?: number;
  embeddingModelKey?: string;
  sourceSignature?: string;
  extractorVersion?: string | null;
}

function normalizeStatusDocumentId(value: string | undefined): string {
  return (value ?? '').trim().replace(/^native-library:/, '');
}

/**
 * 尝试按 `RAG_INDEX_STATUS_UPDATED_EVENT` 携带的单篇增量 detail 就地 patch `statusEntries`：
 * - 当目标文献（含来源）已在 `statusEntries` 中且为进行中进度事件（`pending` / `lexical-ready` / `embedding`）时，
 *   直接局部更新计数与状态并返回 `shouldRefreshAll: false`，彻底消除 Phase 2 的 150+ 次全库 IPC 刷新风暴；
 * - 缺失条目、终态完成（`ready`/`failed`/`excluded`/`none`/`stale`）或批量空事件返回 `shouldRefreshAll: true`，
 *   由调用方防抖同步一次全库状态。
 */
export function patchRagStatusEntriesFromEvent(
  entries: readonly RagDocumentIndexStatus[],
  detail: RagIndexStatusEventPatchDetail | null | undefined,
): {
  nextEntries: RagDocumentIndexStatus[];
  matched: boolean;
  shouldRefreshAll: boolean;
} {
  if (!detail) {
    return { nextEntries: [...entries], matched: false, shouldRefreshAll: true };
  }

  const rawDocumentKey = (detail.documentKey ?? '').trim();
  const rawPaperId = (detail.paperId ?? '').trim();
  const normalizedTarget = normalizeStatusDocumentId(rawPaperId || rawDocumentKey);

  if (!normalizedTarget || !detail.status) {
    return { nextEntries: [...entries], matched: false, shouldRefreshAll: true };
  }

  if (
    detail.status === 'excluded'
    || detail.status === 'none'
    || detail.status === 'stale'
  ) {
    return { nextEntries: [...entries], matched: false, shouldRefreshAll: true };
  }

  const targetSourceType = (detail.sourceType ?? '').trim();
  const matchIndex = entries.findIndex((entry) => {
    const entryNorm = normalizeStatusDocumentId(entry.documentKey);
    const keyMatches =
      entry.documentKey === rawDocumentKey
      || entry.documentKey === rawPaperId
      || entryNorm === normalizedTarget;
    if (!keyMatches) {
      return false;
    }
    return !targetSourceType || entry.sourceType === targetSourceType;
  });

  if (matchIndex < 0) {
    return { nextEntries: [...entries], matched: false, shouldRefreshAll: true };
  }

  const current = entries[matchIndex];
  const nextIndexedChunks =
    detail.indexedChunkCount ?? detail.indexedChunks ?? current.indexedChunkCount;
  const nextTotalChunks =
    detail.totalChunkCount ?? detail.totalChunks ?? current.totalChunkCount;
  const nextStatus: RagDocumentIndexStatus['status'] =
    detail.status === 'ready'
      ? 'ready'
      : detail.status === 'failed'
        ? 'failed'
        : 'pending';

  const updated: RagDocumentIndexStatus = {
    ...current,
    status: nextStatus,
    indexedChunkCount: nextIndexedChunks,
    totalChunkCount: nextTotalChunks,
    chunkCount: Math.max(current.chunkCount, nextIndexedChunks, nextTotalChunks),
    ...(detail.lexicalReadyAt !== undefined ? { lexicalReadyAt: detail.lexicalReadyAt } : {}),
    ...(detail.sourceSignature ? { sourceSignature: detail.sourceSignature } : {}),
    ...(detail.embeddingModelKey ? { embeddingModelKey: detail.embeddingModelKey } : {}),
    ...(detail.extractorVersion !== undefined ? { extractorVersion: detail.extractorVersion } : {}),
    lastError: nextStatus === 'failed' ? (detail.error ?? current.lastError ?? null) : null,
    indexedAt: Date.now(),
  };

  const nextEntries = entries.slice();
  nextEntries[matchIndex] = updated;

  const isTerminalTransition =
    nextStatus === 'ready'
    || nextStatus === 'failed'
    || detail.phase === 'ready'
    || detail.phase === 'failed';

  return {
    nextEntries,
    matched: true,
    shouldRefreshAll: isTerminalTransition,
  };
}

export interface UseReaderRagIndexActionsResult {
  ragIndexAvailable: boolean;
  /** documentKey（native-library 即 paper id）→ 聚合角标状态 */
  ragBadgeByDocumentKey: Record<string, RagAggregateStatus>;
  ragIndexOverview: RagIndexOverview;
  ragIndexPaused: boolean;
  ragIndexProgress: BatchProgressState;
  ragIndexRunning: boolean;
  ragCheckingParseUpdated: boolean;
  ragIndexingDocumentKey: string;
  ragStatusByDocumentKey: Record<string, RagDocumentIndexStatus[]>;
  previewBatchRagIndex: (options?: RagBatchOptions) => Promise<RagBatchSelection | null>;
  handleBatchRagIndex: (options?: RagBatchOptions) => Promise<void>;
  handleCheckParseUpdatedRagIndexes: (options?: { paperIds?: string[] }) => Promise<void>;
  handleCancelRagIndex: () => void;
  handleIndexPaperRag: (documentKey: string) => Promise<void>;
  handleToggleRagIndexPause: () => void;
  refreshRagIndexStatuses: () => Promise<void>;
}

export function useReaderRagIndexActions({
  allKnownItems,
  configHydrated,
  embeddingApiKey,
  findExistingMineruJson,
  libraryItems,
  libraryMineruParsed,
  resolveIndexableItem,
  itemParseStatusMap,
  l,
  setStatusMessage,
  settings,
}: UseReaderRagIndexActionsOptions): UseReaderRagIndexActionsResult {
  const [statusEntries, setStatusEntries] = useState<RagDocumentIndexStatus[]>([]);
  const statusEntriesRef = useRef<RagDocumentIndexStatus[]>(statusEntries);
  statusEntriesRef.current = statusEntries;
  const [ragIndexRunning, setRagIndexRunning] = useState(false);
  const [ragIndexPaused, setRagIndexPaused] = useState(false);
  const [ragCheckingParseUpdated, setRagCheckingParseUpdated] = useState(false);
  const [ragIndexingDocumentKey, setRagIndexingDocumentKey] = useState('');
  const [ragIndexProgress, setRagIndexProgress] =
    useState<BatchProgressState>(EMPTY_BATCH_PROGRESS);

  const runningRef = useRef(false);
  // 单篇索引锁：批量与单篇、两次单篇点击都不允许同时写同一篇索引。
  const paperIndexRunningRef = useRef(false);
  const pausedRef = useRef(false);
  const cancelRequestedRef = useRef(false);
  const activeAbortControllerRef = useRef<AbortController | null>(null);
  const activeDocumentKeyRef = useRef('');
  // 自动重试的本会话计数与上次自动批次时间；不写入数据库，重启后重新计数。
  const autoRetryAttemptsRef = useRef(new Map<string, number>());
  const lastAutoRetryAtRef = useRef(0);
  const autoRetryStateRef = useRef({
    handleBatchRagIndex: null as null | ((options?: RagBatchOptions) => Promise<void>),
    ragStatusByDocumentKey: {} as Record<string, RagDocumentIndexStatus[]>,
    aggregateOptions: {} as { embeddingModelKey?: string },
  });

  const ragIndexAvailable = Boolean(
    settings.localRagEnabled &&
      settings.ragSourceMode !== 'off' &&
      settings.embeddingBaseUrl.trim() &&
      settings.embeddingModel.trim() &&
      embeddingApiKey.trim(),
  );

  const refreshRagIndexStatuses = useCallback(async () => {
    try {
      const nextEntries = await ragListIndexStatuses();
      statusEntriesRef.current = nextEntries;
      setStatusEntries(nextEntries);
    } catch {
      // 状态列表仅用于展示，失败时不打断使用；保留旧数据。
    }
  }, []);

  useEffect(() => {
    if (configHydrated) {
      void refreshRagIndexStatuses();
    }
  }, [configHydrated, refreshRagIndexStatuses]);

  // 任意索引路径派发状态事件：若单篇条目已在 statusEntries 中且为增量进度（embedding/lexical-ready），
  // 直接局部 patch 对应条目，消除 Phase 2 150+ 次全库 ragListIndexStatuses() IPC 风暴；
  // 仅在终态完成、缺失条目或批量/空事件时防抖刷新全库。
  useEffect(() => {
    let timer: number | undefined;

    const handleUpdated = (event: Event) => {
      const detail = (event as CustomEvent<RagIndexStatusEventPatchDetail | undefined>)?.detail;
      const patched = patchRagStatusEntriesFromEvent(statusEntriesRef.current, detail);

      if (patched.matched) {
        statusEntriesRef.current = patched.nextEntries;
        setStatusEntries(patched.nextEntries);
      }

      if (patched.shouldRefreshAll) {
        window.clearTimeout(timer);
        timer = window.setTimeout(() => {
          void refreshRagIndexStatuses();
        }, 400);
      }
    };

    window.addEventListener(RAG_INDEX_STATUS_UPDATED_EVENT, handleUpdated);

    return () => {
      window.clearTimeout(timer);
      window.removeEventListener(RAG_INDEX_STATUS_UPDATED_EVENT, handleUpdated);
    };
  }, [refreshRagIndexStatuses]);

  const ragStatusByDocumentKey = useMemo(
    () => groupRagIndexStatuses(statusEntries),
    [statusEntries],
  );

  const aggregateOptions = useMemo(
    () => ({
      embeddingModelKey: buildRagEmbeddingModelKey({
        baseUrl: settings.embeddingBaseUrl,
        apiKey: embeddingApiKey,
        model: settings.embeddingModel,
        dimensions: settings.embeddingDimensions,
        timeoutSeconds: settings.embeddingRequestTimeoutSeconds,
      }),
    }),
    [
      embeddingApiKey,
      settings.embeddingBaseUrl,
      settings.embeddingDimensions,
      settings.embeddingModel,
      settings.embeddingRequestTimeoutSeconds,
    ],
  );

  const mergedParseStatusMap = useMemo(
    () => ({ ...itemParseStatusMap, ...libraryMineruParsed }),
    [itemParseStatusMap, libraryMineruParsed],
  );

  const indexableItems = useMemo(() => {
    const byDocumentKey = new Map<string, IndexableRagEntry>();

    for (const item of [...allKnownItems, ...(libraryItems ?? [])]) {
      if (item.source !== 'native-library' || byDocumentKey.has(item.itemKey)) {
        continue;
      }

      byDocumentKey.set(item.itemKey, toIndexableRagEntry(item));
    }

    return Array.from(byDocumentKey.values());
  }, [allKnownItems, libraryItems]);

  // 角标必须以索引状态列表为准：它覆盖全库，不依赖文献是否已打开。
  const ragBadgeByDocumentKey = useMemo(() => {
    const badges: Record<string, RagAggregateStatus> = {};

    for (const [documentKey, entries] of Object.entries(ragStatusByDocumentKey)) {
      badges[documentKey] = aggregateRagIndexStatus(entries, aggregateOptions);
    }

    return badges;
  }, [aggregateOptions, ragStatusByDocumentKey]);

  const ragIndexOverview = useMemo(
    () =>
      summarizeRagIndexOverview({
        items: indexableItems,
        mineruParsedByWorkspaceId: mergedParseStatusMap,
        statusByDocumentKey: ragStatusByDocumentKey,
        aggregateOptions,
      }),
    [aggregateOptions, indexableItems, mergedParseStatusMap, ragStatusByDocumentKey],
  );

  const indexOneItem = useCallback(
    async (
      entry: (typeof indexableItems)[number],
      { force = true, rebuild = false, signal }: { force?: boolean; rebuild?: boolean; signal?: AbortSignal } = {},
    ) => {
      const { item } = entry;
      if (item.ragEnabled === false) return { outcome: 'excluded' as const };
      const resume = rebuild && item.sourceRevision != null;
      if (!canUseOriginal(resume ? { ...item, sourcePaused: false } : item)) {
        return { outcome: 'skipped' as const };
      }
      const existingParse = await findExistingMineruJson(item);

      const allowPdfFallback = rebuild && item.localPdfPath && settings.ragSourceMode !== 'mineru-markdown';
      if (!existingParse && !allowPdfFallback) {
        return { outcome: 'skipped' as const };
      }

      return indexLibraryPaperMineruSource({
        item: entry.item,
        settings,
        embeddingApiKey,
        contentJsonText: existingParse?.jsonText,
        mineruPath: existingParse?.path,
        rebuild: resume,
        force,
        signal,
        l,
      });
    },
    [embeddingApiKey, findExistingMineruJson, l, settings],
  );

  const resolveBatchEntries = useCallback(
    (paperIds?: string[]) =>
      resolveFreshBatchEntries(paperIds, indexableItems, resolveIndexableItem),
    [indexableItems, resolveIndexableItem],
  );

  const buildBatchSelection = useCallback((entries: typeof indexableItems, mode: RagBatchMode) => {
    const selection = selectRagBatchTargets(entries.map((entry) => ({
      paperId: entry.documentKey,
      ragEnabled: entry.ragEnabled,
      sourcePaused: entry.item.sourcePaused,
      primaryAttachmentId: entry.item.primaryAttachmentId,
      mineruParsed: mergedParseStatusMap[entry.workspaceId] === true,
      status: aggregateRagIndexStatus(ragStatusByDocumentKey[entry.documentKey], aggregateOptions),
    })), mode);
    const byDocumentKey = new Map(entries.map((entry) => [entry.documentKey, entry]));

    return {
      selection,
      entries: selection.candidateIds.flatMap((paperId) => {
        const entry = byDocumentKey.get(paperId);
        return entry ? [entry] : [];
      }),
    };
  }, [aggregateOptions, mergedParseStatusMap, ragStatusByDocumentKey]);

  const inspectParseUpdatedSelection = useCallback(async (
    entries: typeof indexableItems,
  ): Promise<{ selection: RagBatchSelection; entries: typeof indexableItems }> => {
    const base = buildBatchSelection(entries, 'parse-updated');
    const affectedEntries: typeof indexableItems = [];
    let checkedReady = 0;
    let pdfjsRepairedCount = 0;
    let parseEditedCount = 0;
    const skipped = { ...base.selection.skipped };

    for (const entry of base.entries) {
      const existingParse = await findExistingMineruJson(entry.item);
      if (!existingParse) {
        skipped.unparsed += 1;
        continue;
      }

      const blocks = flattenMineruPages(parseMineruPages(existingParse.jsonText));
      const check = await inspectLibraryPaperMineruRagRefresh({
        item: entry.item,
        settings,
        blocks,
        mineruPath: existingParse.path,
        existingStatuses: ragStatusByDocumentKey[entry.documentKey],
        l,
      });
      if (check.reason !== 'not-ready' && check.reason !== 'no-content') {
        checkedReady += 1;
      }
      if (check.needsRefresh) {
        affectedEntries.push(entry);
        if (check.hasPdfjsRepairPatch) pdfjsRepairedCount += 1;
        if (check.hasParseEdits) parseEditedCount += 1;
      } else {
        skipped.ready += 1;
      }
    }

    return {
      selection: {
        candidateIds: affectedEntries.map((entry) => entry.documentKey),
        skipped,
        parseUpdated: {
          checkedReady,
          affectedCount: affectedEntries.length,
          pdfjsRepairedCount,
          parseEditedCount,
        },
      },
      entries: affectedEntries,
    };
  }, [buildBatchSelection, findExistingMineruJson, l, ragStatusByDocumentKey, settings]);

  const previewBatchRagIndex = useCallback(async (options: RagBatchOptions = {}) => {
    if (!ragIndexAvailable) {
      return null;
    }

    const entries = await resolveBatchEntries(options.paperIds);
    const mode = options.mode ?? 'all-legacy';
    if (mode === 'parse-updated') {
      const inspected = await inspectParseUpdatedSelection(entries);
      return inspected.selection;
    }
    return buildBatchSelection(entries, mode).selection;
  }, [buildBatchSelection, inspectParseUpdatedSelection, ragIndexAvailable, resolveBatchEntries]);

  const handleBatchRagIndex = useCallback(
    async (options: RagBatchOptions = {}) => {
      if (runningRef.current) {
        return;
      }
      if (paperIndexRunningRef.current) {
        setStatusMessage(
          l('单篇索引正在进行，请等待完成后再启动批量任务。', 'A single-paper index is running; wait before starting a batch.'),
        );
        return;
      }

      if (!ragIndexAvailable) {
        setStatusMessage(
          l(
            '请先在设置中启用本地 RAG 并完成 Embedding 配置。',
            'Enable local RAG and finish the embedding configuration in settings first.',
          ),
        );
        return;
      }

      const mode = options.mode ?? 'all-legacy';
      const force = resolveRagBatchForce(options.reason, options.force);
      if (options.reason !== 'auto') {
        // 用户主动重试/建立索引后，给自动重试一次全新的计数。
        autoRetryAttemptsRef.current.clear();
        lastAutoRetryAtRef.current = 0;
      }
      const resolvedEntries = await resolveBatchEntries(options.paperIds);
      const batchEntries = options.reason === 'auto'
        ? resolvedEntries.filter(entry => canUseOriginal(entry.item))
        : resolvedEntries;
      const { selection, entries: candidates } = mode === 'parse-updated'
        ? await inspectParseUpdatedSelection(batchEntries)
        : buildBatchSelection(batchEntries, mode);

      if (candidates.length === 0) {
        const skipped = selection.skipped;
        const detail = l(
          `未解析 ${skipped.unparsed}，已排除 ${skipped.excluded}，已就绪 ${skipped.ready}，待索引 ${skipped.pending}，其他 ${skipped.other}。`,
          `${skipped.unparsed} unparsed, ${skipped.excluded} excluded, ${skipped.ready} ready, ${skipped.pending} pending, ${skipped.other} other.`,
        );
        setStatusMessage(
          mode === 'failed'
            ? l(`选中范围内没有索引失败的文献。${detail}`, `No failed indexes in the selected scope. ${detail}`)
            : mode === 'stale'
              ? l(`选中范围内没有需要更新的索引。${detail}`, `No stale indexes in the selected scope. ${detail}`)
              : mode === 'parse-updated'
                ? l(
                  `已检查 ${selection.parseUpdated?.checkedReady ?? 0} 篇已就绪文献，均与当前解析/清洗结果一致，无需刷新。`,
                  `Checked ${selection.parseUpdated?.checkedReady ?? 0} ready papers — all match current parsed/cleaned content; no refresh needed.`,
                )
                : mode === 'rebuild'
                  ? l(`选中范围内没有可重建的文献。${detail}`, `No papers can be rebuilt in the selected scope. ${detail}`)
                  : l(`选中范围内没有需要建立索引的文献。${detail}`, `No papers need indexing in the selected scope. ${detail}`),
        );
        return;
      }

      if (runningRef.current) {
        // 预览/解析条目是异步的；两个入口同时触发时只允许一个批次真正开跑。
        return;
      }

      runningRef.current = true;
      cancelRequestedRef.current = false;
      pausedRef.current = false;
      setRagIndexRunning(true);
      setRagIndexPaused(false);
      setRagIndexProgress({
        running: true,
        paused: false,
        cancelRequested: false,
        total: candidates.length,
        completed: 0,
        succeeded: 0,
        skipped: 0,
        failed: 0,
        currentLabel: '',
      });

      const progress: BatchProgressState = {
        running: true,
        paused: false,
        cancelRequested: false,
        total: candidates.length,
        completed: 0,
        succeeded: 0,
        skipped: 0,
        failed: 0,
        currentLabel: '',
      };

      const syncProgress = () => setRagIndexProgress({ ...progress });
      let firstFailureMessage = '';
      let haltedForAuth = false;

      try {
        for (const entry of candidates) {
          if (cancelRequestedRef.current) {
            break;
          }

          while (pausedRef.current && !cancelRequestedRef.current) {
            progress.paused = true;
            syncProgress();
            await sleep(400);
          }

          if (cancelRequestedRef.current) {
            break;
          }

          progress.paused = false;
          progress.currentLabel = entry.title;
          syncProgress();
          activeDocumentKeyRef.current = entry.documentKey;
          setRagIndexingDocumentKey(entry.documentKey);
          const itemController = new AbortController();
          activeAbortControllerRef.current = itemController;

          try {
            const result = await indexOneItem(entry, {
              force,
              rebuild: mode === 'rebuild' && options.reason !== 'auto',
              signal: itemController.signal,
            });

            if (result.outcome === 'failed') {
              progress.failed += 1;
              firstFailureMessage ||= result.errorMessage ?? '';

              if (isRagAuthOrBillingError(result.errorMessage)) {
                // 余额不足 / Key 失效时继续只会把剩余文献全部标失败。
                haltedForAuth = true;
                cancelRequestedRef.current = true;
                break;
              }
            } else if (result.outcome === 'skipped' || result.outcome === 'excluded') {
              progress.skipped += 1;
            } else {
              progress.succeeded += 1;
            }
          } catch (error) {
            if (
              cancelRequestedRef.current ||
              itemController.signal.aborted ||
              (error instanceof Error && error.name === 'AbortError')
            ) {
              cancelRequestedRef.current = true;
              break;
            }
            progress.failed += 1;
            const message = error instanceof Error ? error.message : String(error ?? '');
            firstFailureMessage ||= message;

            if (isRagAuthOrBillingError(message)) {
              haltedForAuth = true;
              cancelRequestedRef.current = true;
              break;
            }
          } finally {
            if (activeAbortControllerRef.current === itemController) {
              activeAbortControllerRef.current = null;
            }
          }

          progress.completed += 1;
          syncProgress();
          await refreshRagIndexStatuses();
        }
      } finally {
        activeAbortControllerRef.current = null;
        activeDocumentKeyRef.current = '';
        setRagIndexingDocumentKey('');
        runningRef.current = false;
        pausedRef.current = false;
        setRagIndexRunning(false);
        setRagIndexPaused(false);
        setRagIndexProgress((current) => ({ ...current, running: false, paused: false }));
        await refreshRagIndexStatuses();
      }

      const cancelled = cancelRequestedRef.current;
      const failureSuffix =
        progress.failed > 0 && firstFailureMessage
          ? l(` 首个失败原因：${firstFailureMessage}`, ` First failure: ${firstFailureMessage}`)
          : '';
      const stopReason = haltedForAuth
        ? l('已暂停（Embedding 认证或余额异常），', 'paused after an embedding auth/balance error, ')
        : cancelled
          ? l('已取消，', 'cancelled, ')
          : '';
      setStatusMessage(
        l(
          `RAG 索引${stopReason}完成 ${progress.completed}/${progress.total}：成功 ${progress.succeeded}，跳过 ${progress.skipped}，失败 ${progress.failed}。${failureSuffix}`,
          `RAG indexing ${stopReason}finished ${progress.completed}/${progress.total}: ${progress.succeeded} succeeded, ${progress.skipped} skipped, ${progress.failed} failed.${failureSuffix}`,
        ),
      );
    },
    [
      buildBatchSelection,
      indexOneItem,
      inspectParseUpdatedSelection,
      l,
      ragIndexAvailable,
      refreshRagIndexStatuses,
      resolveBatchEntries,
      setStatusMessage,
    ],
  );

  const handleCheckParseUpdatedRagIndexes = useCallback(
    async (options: { paperIds?: string[] } = {}) => {
      if (runningRef.current || paperIndexRunningRef.current || ragCheckingParseUpdated) {
        return;
      }
      if (!ragIndexAvailable) {
        setStatusMessage(
          l(
            '请先在设置中启用本地 RAG 并完成 Embedding 配置。',
            'Enable local RAG and finish the embedding configuration in settings first.',
          ),
        );
        return;
      }

      setRagCheckingParseUpdated(true);
      try {
        const selection = await previewBatchRagIndex({
          mode: 'parse-updated',
          paperIds: options.paperIds,
        });
        if (!selection) {
          return;
        }
        const checkedReady = selection.parseUpdated?.checkedReady ?? 0;
        const affectedCount = selection.candidateIds.length;
        if (affectedCount === 0) {
          const message = l(
            `已本地检查 ${checkedReady} 篇就绪文献，均与当前解析/清洗结果一致，无需刷新。`,
            `Checked ${checkedReady} ready papers locally — all match current parsed/cleaned content; no refresh needed.`,
          );
          setStatusMessage(message);
          toast.info(message);
          return;
        }

        const pdfjsCount = selection.parseUpdated?.pdfjsRepairedCount ?? 0;
        const editCount = selection.parseUpdated?.parseEditedCount ?? 0;
        const breakdownPartsZh: string[] = [];
        const breakdownPartsEn: string[] = [];
        if (pdfjsCount > 0) {
          breakdownPartsZh.push(`含 PDF.js 字符修复 ${pdfjsCount} 篇`);
          breakdownPartsEn.push(`${pdfjsCount} with PDF.js character repair`);
        }
        if (editCount > 0) {
          breakdownPartsZh.push(`含手工块编辑 ${editCount} 篇`);
          breakdownPartsEn.push(`${editCount} with manual block edits`);
        }
        const breakdownZh = breakdownPartsZh.length > 0 ? `（${breakdownPartsZh.join('、')}）` : '';
        const breakdownEn = breakdownPartsEn.length > 0 ? ` (${breakdownPartsEn.join(', ')})` : '';

        const confirmed = await confirmAction({
          title: l('刷新受解析更新影响的 RAG 索引', 'Refresh Parse-Updated RAG Indexes'),
          description: l(
            `本地已核对 ${checkedReady} 篇已就绪文献，发现 ${affectedCount} 篇的当前解析/清洗文本与已存 RAG 索引不一致${breakdownZh}。确认后仅对这 ${affectedCount} 篇调用 Embedding 服务重建索引，其余文献保持不变。`,
            `Locally checked ${checkedReady} ready papers and found ${affectedCount} whose parsed/cleaned content differs from the stored RAG index${breakdownEn}. Confirm to call the embedding service for only these ${affectedCount} papers; all other indexes remain untouched.`,
          ),
          confirmLabel: l(`刷新这 ${affectedCount} 篇`, `Refresh ${affectedCount} Papers`),
          cancelLabel: l('取消', 'Cancel'),
        });
        if (!confirmed) {
          return;
        }

        await handleBatchRagIndex({
          mode: 'rebuild',
          paperIds: selection.candidateIds,
          reason: 'manual',
          force: true,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error ?? '');
        toast.error(l(`检查索引差异失败：${message}`, `Failed to check index changes: ${message}`));
      } finally {
        setRagCheckingParseUpdated(false);
      }
    },
    [
      handleBatchRagIndex,
      l,
      previewBatchRagIndex,
      ragCheckingParseUpdated,
      ragIndexAvailable,
      setStatusMessage,
    ],
  );

  const handleIndexPaperRag = useCallback(
    async (documentKey: string) => {
      if (runningRef.current || paperIndexRunningRef.current) {
        setStatusMessage(
          l('已有索引任务进行中，请等待完成。', 'Another indexing task is running; wait for it to finish.'),
        );
        return;
      }

      if (!ragIndexAvailable) {
        setStatusMessage(
          l(
            '请先在设置中启用本地 RAG 并完成 Embedding 配置。',
            'Enable local RAG and finish the embedding configuration in settings first.',
          ),
        );
        return;
      }

      const entry = await resolveFreshIndexableEntry(
        documentKey,
        indexableItems,
        resolveIndexableItem,
      );

      if (!entry) {
        setStatusMessage(
          l('未找到该文献对应的阅读器条目。', 'Document entry not found for this paper.'),
        );
        return;
      }

      paperIndexRunningRef.current = true;
      cancelRequestedRef.current = false;
      activeDocumentKeyRef.current = documentKey;
      const singleController = new AbortController();
      activeAbortControllerRef.current = singleController;
      setRagIndexingDocumentKey(documentKey);
      setStatusMessage(l(`正在为《${entry.title}》建立 RAG 索引…`, `Indexing "${entry.title}"…`));
      autoRetryAttemptsRef.current.delete(documentKey);

      try {
        const result = await indexOneItem(entry, { rebuild: true, signal: singleController.signal });

        if (result.outcome === 'failed') {
          setStatusMessage(
            l(
              `《${entry.title}》索引失败：${result.errorMessage ?? '未知错误'}`,
              `Failed to index "${entry.title}": ${result.errorMessage ?? 'unknown error'}`,
            ),
          );
        } else if (result.outcome === 'excluded') {
          setStatusMessage(
            l(
              `《${entry.title}》已移出本地知识库，请先加入后再建立索引。`,
              `"${entry.title}" is excluded from the local knowledge base. Include it before indexing.`,
            ),
          );
        } else if (result.outcome === 'skipped') {
          setStatusMessage(
            l(`《${entry.title}》暂无可索引内容。`, `Nothing indexable for "${entry.title}" yet.`),
          );
        } else {
          setStatusMessage(l(`《${entry.title}》索引完成。`, `Finished indexing "${entry.title}".`));
        }
      } catch (error) {
        if (
          cancelRequestedRef.current ||
          singleController.signal.aborted ||
          (error instanceof Error && error.name === 'AbortError')
        ) {
          setStatusMessage(
            l(`已取消《${entry.title}》的 RAG 索引。`, `Cancelled RAG indexing for "${entry.title}".`),
          );
          return;
        }
        // indexOneItem 上层（状态查询/缓存读取等 IPC）可能直接抛错，
        // 必须在状态栏给出反馈，否则按钮看起来“点了没反应”。
        const message = error instanceof Error ? error.message : String(error);
        setStatusMessage(
          l(
            `《${entry.title}》索引失败：${message || '未知错误'}`,
            `Failed to index "${entry.title}": ${message || 'unknown error'}`,
          ),
        );
      } finally {
        if (activeAbortControllerRef.current === singleController) {
          activeAbortControllerRef.current = null;
        }
        activeDocumentKeyRef.current = '';
        paperIndexRunningRef.current = false;
        setRagIndexingDocumentKey('');
        await refreshRagIndexStatuses();
      }
    },
    [
      indexOneItem,
      indexableItems,
      l,
      ragIndexAvailable,
      refreshRagIndexStatuses,
      resolveIndexableItem,
      setStatusMessage,
    ],
  );

  const handleToggleRagIndexPause = useCallback(() => {
    if (!runningRef.current) {
      return;
    }

    pausedRef.current = !pausedRef.current;
    setRagIndexPaused(pausedRef.current);
    setRagIndexProgress((current) => ({ ...current, paused: pausedRef.current }));
  }, []);

  const handleCancelRagIndex = useCallback(() => {
    const activeDocKey = activeDocumentKeyRef.current || undefined;
    if (!runningRef.current && !paperIndexRunningRef.current) {
      cancelActiveRagIndexing(activeDocKey);
      return;
    }

    cancelRequestedRef.current = true;
    pausedRef.current = false;
    activeAbortControllerRef.current?.abort();
    cancelActiveRagIndexing(activeDocKey);
    if (runningRef.current) {
      setRagIndexProgress((current) => ({ ...current, cancelRequested: true, paused: false }));
    }
  }, []);

  // 自动重试只读最新状态，不把状态变化写进 effect 依赖，否则每次刷新都会重置计数。
  autoRetryStateRef.current = {
    handleBatchRagIndex,
    ragStatusByDocumentKey,
    aggregateOptions,
  };

  useEffect(() => {
    autoRetryAttemptsRef.current.clear();
    lastAutoRetryAtRef.current = 0;

    if (!settings.ragAutoRetryFailed || !ragIndexAvailable || settings.ragAutoRetryMaxAttempts <= 0) {
      return undefined;
    }

    const tick = () => {
      if (runningRef.current) {
        return;
      }

      const now = Date.now();
      const intervalMs = settings.ragAutoRetryIntervalMinutes * 60_000;
      if (lastAutoRetryAtRef.current > 0 && now - lastAutoRetryAtRef.current < intervalMs) {
        return;
      }

      const state = autoRetryStateRef.current;
      const attempts = autoRetryAttemptsRef.current;
      const targets: string[] = [];

      for (const [documentKey, entries] of Object.entries(state.ragStatusByDocumentKey)) {
        if (aggregateRagIndexStatus(entries, state.aggregateOptions) !== 'failed') {
          attempts.delete(documentKey);
          continue;
        }

        if ((attempts.get(documentKey) ?? 0) >= settings.ragAutoRetryMaxAttempts) {
          continue;
        }

        const failedEntries = entries.filter((entry) => entry.status === 'failed');
        if (failedEntries.some((entry) => isRagAuthOrBillingError(entry.lastError))) {
          continue;
        }
        if (failedEntries.some((entry) => typeof entry.cooldownUntil === 'number' && entry.cooldownUntil > now)) {
          continue;
        }

        targets.push(documentKey);
      }

      if (targets.length === 0) {
        return;
      }

      lastAutoRetryAtRef.current = now;
      for (const documentKey of targets) {
        attempts.set(documentKey, (attempts.get(documentKey) ?? 0) + 1);
      }
      void state.handleBatchRagIndex?.({
        mode: 'failed',
        paperIds: targets,
        reason: 'auto',
        force: false,
      });
    };

    const timer = setInterval(tick, 60_000);
    return () => clearInterval(timer);
  }, [
    ragIndexAvailable,
    embeddingApiKey,
    settings.embeddingBaseUrl,
    settings.embeddingDimensions,
    settings.embeddingModel,
    settings.ragAutoRetryFailed,
    settings.ragAutoRetryIntervalMinutes,
    settings.ragAutoRetryMaxAttempts,
  ]);

  return {
    ragIndexAvailable,
    ragBadgeByDocumentKey,
    ragIndexOverview,
    ragIndexPaused,
    ragIndexProgress,
    ragIndexRunning,
    ragCheckingParseUpdated,
    ragIndexingDocumentKey,
    ragStatusByDocumentKey,
    previewBatchRagIndex,
    handleBatchRagIndex,
    handleCheckParseUpdatedRagIndexes,
    handleCancelRagIndex,
    handleIndexPaperRag,
    handleToggleRagIndexPause,
    refreshRagIndexStatuses,
  };
}
