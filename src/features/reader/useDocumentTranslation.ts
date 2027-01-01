import { canUseOriginal } from './readerAttachments';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from "react";

import {
  translateBlocksMicrosoftFree,
  translateBlocksOpenAICompatible,
  translateTextMicrosoftFree,
  translateTextOpenAICompatible,
} from "../../services/translation";
import type { BlockReparseOverrideApi } from "../../services/blockReparseOverrides";
import type {
  PositionedMineruBlock,
  QaModelPreset,
  ReaderSettings,
  SelectedExcerpt,
  TranslationMap,
  WorkspaceItem,
} from "../../types/reader";
import {
  getModelRuntimeConfig,
} from "./readerShared";
import {
  MAX_SELECTION_TRANSLATE_CHUNK_CHARS,
  MAX_SELECTION_TRANSLATE_CHUNKS,
  splitSelectionForTranslation,
} from "./selectionGuards";
import type { ReaderDocumentTranslationSnapshot } from "./documentReaderShared";

import {
  countTranslatedBlocks,
  mergeReaderTranslations,
  sanitizeTranslationErrorMessage,
  translateBlocksBestEffort,
} from "./readerTranslation";
import {
  buildBlockTranslationInput,
  buildBlockTranslationInputs,
  collectPrunedTranslationBlockIds,
  computeBlockTranslationSourceHash,
  mergeSourceHashes,
  reconcileTranslations,
  sameTranslationMap,
  verifyTranslationBlockChunk,
  withCurrentSourceHashes,
} from "./translationSource";
import {
  awaitPendingTranslationCacheWrites,
  beginTranslationCacheRestore,
  createThrottledTranslationCacheWriter,
  createTranslationCacheIdentity,
  deleteCachedDocumentTranslationBlocks,
  deleteTranslationCache,
  hasTranslationCacheClearedMarker,
  isTranslationCacheRestoreTokenCurrent,
  markTranslationCacheCleared,
  readTranslationCache,
  translationCacheSessionKey,
  writeTranslationCache,
  type TranslationCacheIdentity,
  type TranslationCacheRestoreToken,
} from "./readerTranslationCache";
import {
  failBackgroundTask,
  finishBackgroundTask,
  nextProgressPublishGate,
  removeBackgroundTask,
  shouldPublishBackgroundProgress,
  translationBackgroundTaskId,
  upsertBackgroundTask,
  type ProgressPublishGate,
} from "../../services/backgroundTasks.ts";
import {
  cancelActiveDocumentTranslation,
  registerActiveDocumentTranslation,
  unregisterActiveDocumentTranslation,
} from "./documentTranslationManager.ts";

type LocaleTextFn = (zh: string, en: string) => string;

function translationCacheFailureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 旧测试/旧调用方可能没有传入 hiddenBlockIds；缺省视为没有隐藏块。 */
const EMPTY_HIDDEN_BLOCK_IDS = new Set<string>();
/** 全文翻译进度向 React 状态提交的节流窗口，避免每批（10 块）触发整棵阅读器重渲染。 */
const TRANSLATION_UI_THROTTLE_MS = 300;
/** 重开后空闲异步全量哈希校验每批块数，避免超长书阻塞首屏交互。 */
const IDLE_HASH_VERIFY_CHUNK_SIZE = 200;

function scheduleIdleWork(callback: () => void): () => void {
  if (
    typeof window !== "undefined"
    && typeof window.requestIdleCallback === "function"
    && typeof window.cancelIdleCallback === "function"
  ) {
    const handle = window.requestIdleCallback(() => callback(), { timeout: 250 });
    return () => window.cancelIdleCallback(handle);
  }

  const handle = setTimeout(callback, 0);
  return () => clearTimeout(handle);
}

interface UseDocumentTranslationOptions {
  currentDocument: WorkspaceItem;
  flatBlocks: PositionedMineruBlock[];
  /** AI 重解析覆盖：翻译输入与失效判断都以修复后的文本为准。 */
  blockReparse: BlockReparseOverrideApi;
  libraryOperationRunning: boolean;
  onOpenPreferences: () => void;
  selectedExcerpt: SelectedExcerpt | null;
  selectionTranslationModelPreset: QaModelPreset | null;
  settings: ReaderSettings;
  setError: (value: string) => void;
  setStatusMessage: (value: string) => void;
  translationModelPreset: QaModelPreset | null;
  translationSnapshot?: ReaderDocumentTranslationSnapshot | null;
  updateLibraryOperation: (
    kind: "translation",
    status: "running" | "success" | "error",
    message: string,
    completed?: number | null,
    total?: number | null,
  ) => void;
  lRef: MutableRefObject<LocaleTextFn>;
}

interface UseDocumentTranslationResult {
  applySelectedExcerptTranslation: (translation: string) => void;
  blockTranslations: TranslationMap;
  handleCancelDocumentTranslation: () => void;
  handleClearTranslations: () => void;
  handleRetranslateBlock: (block: PositionedMineruBlock) => Promise<void>;
  handleRetranslateBlocks: (blocks: readonly PositionedMineruBlock[]) => Promise<void>;
  handleTranslateDocument: () => Promise<void>;
  handleTranslateSelectedExcerpt: (
    openPreferencesOnMissingKey?: boolean,
  ) => Promise<void>;
  resetDocumentTranslationState: () => void;
  resetSelectedExcerptTranslationState: () => void;
  selectedExcerptError: string;
  selectedExcerptTranslation: string;
  selectedExcerptTranslating: boolean;
  translatedCount: number;
  translating: boolean;
  translationCancelling: boolean;
  translationProgressCompleted: number;
  translationProgressTotal: number;
}

export function useDocumentTranslation({
  currentDocument,
  flatBlocks,
  blockReparse,
  libraryOperationRunning,
  onOpenPreferences,
  selectedExcerpt,
  selectionTranslationModelPreset,
  settings,
  setError,
  setStatusMessage,
  translationModelPreset,
  translationSnapshot = null,
  updateLibraryOperation,
  lRef,
}: UseDocumentTranslationOptions): UseDocumentTranslationResult {
  const documentTranslationAbortControllerRef = useRef<AbortController | null>(null);
  const documentTranslationRequestIdRef = useRef(0);
  const selectedExcerptAbortControllerRef = useRef<AbortController | null>(null);
  const selectedExcerptRequestIdRef = useRef(0);
  const selectionRequestKeyRef = useRef("");
  const blockTranslationsRef = useRef<TranslationMap>({});
  const translationProgressTotalRef = useRef(0);
  const translationPublishGateRef = useRef<ProgressPublishGate | null>(null);
  const translationTaskIdRef = useRef("");
  const mountedRef = useRef(true);
  /** 每次打开恢复/清除/切换文档推进代次，确保过期空闲校验绝不污染新状态。 */
  const restoreVerificationGenerationRef = useRef(0);
  const cancelPendingIdleVerificationRef = useRef<(() => void) | null>(null);
  /** 当前恢复代次内由实时翻译/重译/快照写入的块集合，空闲校验绝不误删这些块。 */
  const writtenBlockIdsInGenerationRef = useRef<Set<string>>(new Set());
  /** 源文本/覆盖/隐藏状态版本号，确保异步空闲校验只提交匹配源版本的结论。 */
  const sourceVersionRef = useRef(0);
  const prevSourceVersionRefsRef = useRef<{
    flatBlocks: PositionedMineruBlock[];
    blockOverrides: Record<string, string>;
    hiddenBlockIds: ReadonlySet<string>;
  } | null>(null);
  /** 已尝试过磁盘恢复的会话签名，避免会内删除/失效清零后触发重复读盘复活。 */
  const restoredSessionSignatureRef = useRef("");
  /** 当前内存译文对应的源文本指纹；与 blockTranslationsRef 同步更新。 */
  const translationSourceHashesRef = useRef<Record<string, string>>({});
  /** 记录已完成对账的版本快照，翻译刚结束（translating: true -> false）时跳过全量重哈希。 */
  const lastReconciledSnapshotRef = useRef<{
    flatBlocks: PositionedMineruBlock[];
    blockOverrides: Record<string, string>;
    hiddenBlockIds: ReadonlySet<string>;
    translations: TranslationMap;
  } | null>(null);
  const prevCustomSourceBlockIdsRef = useRef<ReadonlySet<string>>(EMPTY_HIDDEN_BLOCK_IDS);
  const latestReconcileSourceRef = useRef<{
    flatBlocks: PositionedMineruBlock[];
    blockOverrides: Record<string, string>;
    hiddenBlockIds: ReadonlySet<string>;
    customSourceBlockIds: ReadonlySet<string>;
  }>({
    flatBlocks,
    blockOverrides: blockReparse.overrides,
    hiddenBlockIds: blockReparse.hiddenBlockIds ?? EMPTY_HIDDEN_BLOCK_IDS,
    customSourceBlockIds: EMPTY_HIDDEN_BLOCK_IDS,
  });

  const [blockTranslations, setBlockTranslations] = useState<TranslationMap>(
    {},
  );
  const [translatedCount, setTranslatedCount] = useState(0);
  const [blockTranslationTargetLanguage, setBlockTranslationTargetLanguage] =
    useState("");
  const [translating, setTranslating] = useState(false);
  const [translationCancelling, setTranslationCancelling] = useState(false);
  const [translationProgressCompleted, setTranslationProgressCompleted] =
    useState(0);
  const [translationProgressTotal, setTranslationProgressTotal] = useState(0);
  const [selectedExcerptTranslation, setSelectedExcerptTranslation] =
    useState("");
  const [selectedExcerptTranslating, setSelectedExcerptTranslating] =
    useState(false);
  const [selectedExcerptError, setSelectedExcerptError] = useState("");

  const {
    overrides: blockOverrides,
    getOverrideMarkdown,
    hiddenBlockIds: rawHiddenBlockIds,
  } = blockReparse;
  const hiddenBlockIds = rawHiddenBlockIds ?? EMPTY_HIDDEN_BLOCK_IDS;
  // 被用户判定为多余内容的块不参与翻译；已有译文在协调时一并移除。
  const customSourceBlockIds = useMemo(
    () => new Set([...Object.keys(blockOverrides), ...hiddenBlockIds]),
    [blockOverrides, hiddenBlockIds],
  );
  latestReconcileSourceRef.current = {
    flatBlocks,
    blockOverrides,
    hiddenBlockIds,
    customSourceBlockIds,
  };
  if (
    !prevSourceVersionRefsRef.current
    || prevSourceVersionRefsRef.current.flatBlocks !== flatBlocks
    || prevSourceVersionRefsRef.current.blockOverrides !== blockOverrides
    || prevSourceVersionRefsRef.current.hiddenBlockIds !== hiddenBlockIds
  ) {
    sourceVersionRef.current += 1;
    prevSourceVersionRefsRef.current = {
      flatBlocks,
      blockOverrides,
      hiddenBlockIds,
    };
  }
  const knownBlockIds = useMemo(
    () =>
      new Set(
        flatBlocks
          .filter((block) => !block.contentSourceBlockId && !hiddenBlockIds.has(block.blockId))
          .map((block) => block.blockId),
      ),
    [flatBlocks, hiddenBlockIds],
  );
  const blockById = useMemo(
    () => new Map(flatBlocks.map((block) => [block.blockId, block])),
    [flatBlocks],
  );
  const latestBlockLookupRef = useRef({
    blockById,
    getOverrideMarkdown,
    knownBlockIds,
  });
  latestBlockLookupRef.current = {
    blockById,
    getOverrideMarkdown,
    knownBlockIds,
  };

  /**
   * 只计算候选块的当前源文本指纹。整篇逐块重算 markdown 代价高，而校验与
   * 失效只涉及已有译文的块；全文翻译的指纹在构造输入时直接产出。
   */
  const buildCurrentHashesFor = useCallback(
    (blockIds: Iterable<string>): Record<string, string> => {
      const hashes: Record<string, string> = {};

      for (const blockId of blockIds) {
        const block = blockById.get(blockId);

        if (!block || block.contentSourceBlockId) {
          continue;
        }

        hashes[blockId] = computeBlockTranslationSourceHash(block, getOverrideMarkdown);
      }

      return hashes;
    },
    [blockById, getOverrideMarkdown],
  );

  /**
   * 同时更新内存译文与它们对应的源文本指纹。所有写入译文的位置都必须走这里，
   * 否则下一次校验会把刚生成的译文当成过期。
   */
  const applyTranslationState = useCallback(
    (
      translations: TranslationMap,
      sourceHashes: Record<string, string>,
      precomputedCount?: number,
    ) => {
      blockTranslationsRef.current = translations;
      translationSourceHashesRef.current = sourceHashes;
      setBlockTranslations(translations);
      setTranslatedCount(
        precomputedCount !== undefined ? precomputedCount : Object.keys(translations).length,
      );
    },
    [],
  );

  const reconcileWithCurrentSources = useCallback(
    (
      translations: TranslationMap | null | undefined,
      sourceHashes: Record<string, string> | null | undefined,
      options?: {
        /** 仅对 customSourceBlockIds（被编辑/修补/隐藏的块）做差量哈希对账，避免打开超长书阻塞。 */
        customOnly?: boolean;
        /** 显式指定需要计算当前哈希的候选块 ID 集合。 */
        candidateBlockIds?: Iterable<string>;
      },
    ) => {
      const targetTranslations = translations ?? {};
      let hashBlockIds: Iterable<string>;
      if (options?.candidateBlockIds) {
        const filtered: string[] = [];
        for (const blockId of options.candidateBlockIds) {
          if (blockId in targetTranslations) {
            filtered.push(blockId);
          }
        }
        hashBlockIds = filtered;
      } else if (options?.customOnly) {
        const filtered: string[] = [];
        for (const blockId of customSourceBlockIds) {
          if (blockId in targetTranslations) {
            filtered.push(blockId);
          }
        }
        hashBlockIds = filtered;
      } else {
        hashBlockIds = Object.keys(targetTranslations);
      }

      return reconcileTranslations({
        translations: targetTranslations,
        storedHashes: sourceHashes,
        currentHashes: buildCurrentHashesFor(hashBlockIds),
        customSourceBlockIds,
        knownBlockIds,
      });
    },
    [buildCurrentHashesFor, customSourceBlockIds, knownBlockIds],
  );

  // 译文缓存按目标语言 + 模型身份 + 源语言隔离；切换模型后不会读到另一套
  // 译文，旧版 <targetLanguage>.json 仍会作为读取候选。
  const documentTranslationCacheIdentity = useMemo(
    () =>
      createTranslationCacheIdentity(
        translationModelPreset?.baseUrl,
        translationModelPreset?.model,
        settings.translationSourceLanguage,
      ),
    [settings.translationSourceLanguage, translationModelPreset],
  );
  const latestCacheContextRef = useRef<{
    item: WorkspaceItem;
    mineruCacheDir: string;
    targetLanguage: string;
    identity: TranslationCacheIdentity | null;
  }>({
    item: currentDocument,
    mineruCacheDir: settings.mineruCacheDir,
    targetLanguage: settings.translationTargetLanguage,
    identity: documentTranslationCacheIdentity,
  });
  latestCacheContextRef.current = {
    item: currentDocument,
    mineruCacheDir: settings.mineruCacheDir,
    targetLanguage: settings.translationTargetLanguage,
    identity: documentTranslationCacheIdentity,
  };

  const cancelPendingIdleVerification = useCallback(() => {
    cancelPendingIdleVerificationRef.current?.();
    cancelPendingIdleVerificationRef.current = null;
  }, []);

  const pruneCachedBlocks = useCallback(
    (
      blockIds: readonly string[],
      overrideContext?: {
        item: WorkspaceItem;
        mineruCacheDir: string;
        targetLanguage: string;
        identity: TranslationCacheIdentity | null;
      },
    ) => {
      if (blockIds.length === 0) {
        return;
      }

      const context = overrideContext ?? latestCacheContextRef.current;
      if (!context.mineruCacheDir.trim()) {
        return;
      }

      void deleteCachedDocumentTranslationBlocks({
        item: context.item,
        mineruCacheDir: context.mineruCacheDir,
        targetLanguage: context.targetLanguage,
        blockIds,
        identity: context.identity,
      }).catch((cacheError) => {
        console.warn('Failed to prune stale translation cache blocks', cacheError);
      });
    },
    [],
  );

  const scheduleFullHashVerification = useCallback(
    (params: {
      restoreToken: TranslationCacheRestoreToken;
      snapshotTranslations: TranslationMap;
      snapshotSourceHashes: Record<string, string>;
      cacheContext: {
        item: WorkspaceItem;
        mineruCacheDir: string;
        targetLanguage: string;
        identity: TranslationCacheIdentity | null;
      };
      preserveWrittenIds?: boolean;
    }) => {
      cancelPendingIdleVerification();
      const verificationGeneration = restoreVerificationGenerationRef.current + 1;
      restoreVerificationGenerationRef.current = verificationGeneration;
      if (!params.preserveWrittenIds) {
        writtenBlockIdsInGenerationRef.current = new Set();
      }

      const capturedSourceVersion = sourceVersionRef.current;
      const capturedSource = latestReconcileSourceRef.current;
      const capturedLookup = latestBlockLookupRef.current;
      const candidateBlockIds = Object.keys(params.snapshotTranslations);

      if (candidateBlockIds.length === 0) {
        return;
      }

      let cursor = 0;
      const accumulatedStaleIds: string[] = [];
      const accumulatedVerifiedHashes: Record<string, string> = {};

      const runNextSlice = () => {
        cancelPendingIdleVerificationRef.current = null;

        if (
          !mountedRef.current
          || restoreVerificationGenerationRef.current !== verificationGeneration
          || !isTranslationCacheRestoreTokenCurrent(params.restoreToken)
        ) {
          return;
        }

        if (sourceVersionRef.current !== capturedSourceVersion) {
          // 若仍在同一批 flatBlocks（例如 blockOverrides 刚完成异步加载），
          // 基于最新源版本与当前内存译文重新调度一次校验；不提交旧源版本结果。
          if (
            latestReconcileSourceRef.current.flatBlocks === capturedSource.flatBlocks
            && Object.keys(blockTranslationsRef.current).length > 0
          ) {
            scheduleFullHashVerification({
              restoreToken: params.restoreToken,
              snapshotTranslations: { ...blockTranslationsRef.current },
              snapshotSourceHashes: { ...translationSourceHashesRef.current },
              cacheContext: params.cacheContext,
              preserveWrittenIds: true,
            });
          }
          return;
        }

        const slice = candidateBlockIds.slice(cursor, cursor + IDLE_HASH_VERIFY_CHUNK_SIZE);
        cursor += slice.length;

        const chunkCurrentHashes: Record<string, string> = {};
        for (const blockId of slice) {
          const block = capturedLookup.blockById.get(blockId);
          if (!block || block.contentSourceBlockId) {
            continue;
          }
          chunkCurrentHashes[blockId] = computeBlockTranslationSourceHash(
            block,
            capturedLookup.getOverrideMarkdown,
          );
        }

        const verified = verifyTranslationBlockChunk({
          blockIds: slice,
          translations: params.snapshotTranslations,
          storedHashes: params.snapshotSourceHashes,
          currentHashes: chunkCurrentHashes,
          customSourceBlockIds: capturedSource.customSourceBlockIds,
          knownBlockIds: capturedLookup.knownBlockIds,
        });

        accumulatedStaleIds.push(...verified.staleBlockIds);
        Object.assign(accumulatedVerifiedHashes, verified.verifiedHashes);

        if (cursor < candidateBlockIds.length) {
          cancelPendingIdleVerificationRef.current = scheduleIdleWork(runNextSlice);
          return;
        }

        // 所有分片完成：仅当恢复代次、恢复 token 与源版本仍完全匹配时才提交。
        if (
          !mountedRef.current
          || restoreVerificationGenerationRef.current !== verificationGeneration
          || !isTranslationCacheRestoreTokenCurrent(params.restoreToken)
          || sourceVersionRef.current !== capturedSourceVersion
        ) {
          return;
        }

        const liveTranslations = blockTranslationsRef.current;
        const liveHashes = translationSourceHashesRef.current;
        const writtenIds = writtenBlockIdsInGenerationRef.current;

        // 为仍匹配恢复快照的无指纹旧缓存回填当前哈希（便于后续会内编辑即时失效）。
        let hashesUpdated = false;
        const nextHashes: Record<string, string> = { ...liveHashes };
        for (const [blockId, currentHash] of Object.entries(accumulatedVerifiedHashes)) {
          if (
            !writtenIds.has(blockId)
            && blockId in liveTranslations
            && liveTranslations[blockId] === params.snapshotTranslations[blockId]
            && !nextHashes[blockId]
          ) {
            nextHashes[blockId] = currentHash;
            hashesUpdated = true;
          }
        }

        const confirmedStaleIds: string[] = [];
        for (const blockId of accumulatedStaleIds) {
          // 跳过异步校验期间刚翻译/重译过的新块，或已被外部更新的块。
          if (writtenIds.has(blockId)) continue;
          if (!(blockId in liveTranslations)) continue;
          if (liveTranslations[blockId] !== params.snapshotTranslations[blockId]) continue;
          if ((liveHashes[blockId] ?? "") !== (params.snapshotSourceHashes[blockId] ?? "")) continue;
          confirmedStaleIds.push(blockId);
        }

        if (confirmedStaleIds.length === 0) {
          if (hashesUpdated) {
            translationSourceHashesRef.current = nextHashes;
          }
          return;
        }

        const staleSet = new Set(confirmedStaleIds);
        const nextTranslations: TranslationMap = {};
        const finalHashes: Record<string, string> = {};
        for (const [blockId, translatedText] of Object.entries(liveTranslations)) {
          if (staleSet.has(blockId)) continue;
          nextTranslations[blockId] = translatedText;
          if (nextHashes[blockId]) {
            finalHashes[blockId] = nextHashes[blockId];
          }
        }

        const nextCount = Object.keys(nextTranslations).length;
        applyTranslationState(nextTranslations, finalHashes, nextCount);
        setTranslationProgressCompleted(nextCount);
        const latestSource = latestReconcileSourceRef.current;
        lastReconciledSnapshotRef.current = {
          flatBlocks: latestSource.flatBlocks,
          blockOverrides: latestSource.blockOverrides,
          hiddenBlockIds: latestSource.hiddenBlockIds,
          translations: nextTranslations,
        };
        prevCustomSourceBlockIdsRef.current = latestSource.customSourceBlockIds;

        pruneCachedBlocks(confirmedStaleIds, params.cacheContext);

        const message = nextCount === 0
          ? lRef.current(
              `${confirmedStaleIds.length} 段历史译文的原文已更新，需要重新翻译`,
              `${confirmedStaleIds.length} saved translation(s) no longer match the current source text and need to be retranslated`,
            )
          : lRef.current(
              `${confirmedStaleIds.length} 段译文对应的原文已更新，已标记为待重新翻译`,
              `${confirmedStaleIds.length} translation(s) no longer match the current source text and will be retranslated`,
            );
        setStatusMessage(message);
        updateLibraryOperation(
          "translation",
          "success",
          message,
          nextCount > 0 ? nextCount : null,
          latestSource.flatBlocks.length || null,
        );
      };

      cancelPendingIdleVerificationRef.current = scheduleIdleWork(runNextSlice);
    },
    [
      applyTranslationState,
      cancelPendingIdleVerification,
      lRef,
      pruneCachedBlocks,
      setStatusMessage,
      updateLibraryOperation,
    ],
  );

  useEffect(() => {
    blockTranslationsRef.current = blockTranslations;
  }, [blockTranslations]);

  // 源文本或 AI 覆盖变化后立即剪掉不再对应的译文，避免界面继续显示旧译文。
  // 这里只改内存状态；磁盘缓存在下一次翻译写入时按新指纹覆盖，读取时仍会
  // 经过同一套校验，不会把已失效的译文又贴回来。
  useEffect(() => {
    if (!flatBlocks.length || translating) {
      return;
    }

    const currentTranslations = blockTranslationsRef.current;
    const currentTranslationCount = Object.keys(currentTranslations).length;

    if (currentTranslationCount === 0) {
      prevCustomSourceBlockIdsRef.current = customSourceBlockIds;
      lastReconciledSnapshotRef.current = {
        flatBlocks,
        blockOverrides,
        hiddenBlockIds,
        translations: currentTranslations,
      };
      return;
    }

    const lastSnapshot = lastReconciledSnapshotRef.current;
    // 翻译刚完成（translating: true -> false）或同一版本已对账时，直接跳过对全量 20,000 块的冗余同步重哈希。
    if (
      lastSnapshot
      && lastSnapshot.flatBlocks === flatBlocks
      && lastSnapshot.blockOverrides === blockOverrides
      && lastSnapshot.hiddenBlockIds === hiddenBlockIds
      && lastSnapshot.translations === currentTranslations
    ) {
      return;
    }

    // 若 flatBlocks 引用未变，仅覆盖/隐藏集合发生变化，则只对涉及变更的块做 O(K) 差量哈希校验。
    let reconcileOptions: { customOnly?: boolean; candidateBlockIds?: Iterable<string> } | undefined;
    if (lastSnapshot && lastSnapshot.flatBlocks === flatBlocks) {
      const changedIds = new Set<string>(customSourceBlockIds);
      for (const prevId of prevCustomSourceBlockIdsRef.current) {
        changedIds.add(prevId);
      }
      reconcileOptions = { candidateBlockIds: changedIds };
    }

    const reconciled = reconcileWithCurrentSources(
      currentTranslations,
      translationSourceHashesRef.current,
      reconcileOptions,
    );
    prevCustomSourceBlockIdsRef.current = customSourceBlockIds;

    if (sameTranslationMap(reconciled.translations, currentTranslations)) {
      translationSourceHashesRef.current = reconciled.sourceHashes;
      lastReconciledSnapshotRef.current = {
        flatBlocks,
        blockOverrides,
        hiddenBlockIds,
        translations: currentTranslations,
      };
      return;
    }

    const reconciledCount = Object.keys(reconciled.translations).length;
    const prunedBlockIds = collectPrunedTranslationBlockIds(
      currentTranslations,
      reconciled.translations,
    );
    const staleCount = currentTranslationCount - reconciledCount;

    applyTranslationState(reconciled.translations, reconciled.sourceHashes, reconciledCount);
    setTranslationProgressCompleted(reconciledCount);
    lastReconciledSnapshotRef.current = {
      flatBlocks,
      blockOverrides,
      hiddenBlockIds,
      translations: reconciled.translations,
    };

    if (prunedBlockIds.length > 0) {
      pruneCachedBlocks(prunedBlockIds);
    }

    if (staleCount > 0) {
      setStatusMessage(
        lRef.current(
          `${staleCount} 段译文对应的原文已更新，已标记为待重新翻译`,
          `${staleCount} translation(s) no longer match the current source text and will be retranslated`,
        ),
      );
    }
  }, [
    applyTranslationState,
    blockOverrides,
    customSourceBlockIds,
    flatBlocks,
    hiddenBlockIds,
    pruneCachedBlocks,
    reconcileWithCurrentSources,
    setStatusMessage,
    translating,
    lRef,
  ]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      restoreVerificationGenerationRef.current += 1;
      cancelPendingIdleVerification();
      selectedExcerptRequestIdRef.current += 1;
      selectedExcerptAbortControllerRef.current?.abort();
      selectedExcerptAbortControllerRef.current = null;
      selectionRequestKeyRef.current = "";
    };
  }, [cancelPendingIdleVerification]);

  useEffect(() => {
    translationProgressTotalRef.current = translationProgressTotal;
  }, [translationProgressTotal]);

  translationTaskIdRef.current = translationBackgroundTaskId(currentDocument.itemKey);

  const publishTranslationProgress = useCallback(
    (
      completed: number,
      total: number,
      force = false,
      options?: {
        taskId?: string;
        title?: string;
        onCancel?: () => void;
        signal?: AbortSignal;
      },
    ) => {
      if (options?.signal?.aborted) {
        return;
      }

      const now = Date.now();

      if (
        !force
        && !shouldPublishBackgroundProgress(
          translationPublishGateRef.current,
          completed,
          total,
          now,
        )
      ) {
        return;
      }

      translationPublishGateRef.current = nextProgressPublishGate(completed, total, now);
      upsertBackgroundTask({
        id: options?.taskId ?? translationBackgroundTaskId(currentDocument.itemKey),
        kind: "translate",
        title: options?.title ?? (currentDocument.title.trim() || currentDocument.itemKey),
        completed,
        total,
        ...(options?.onCancel ? { onCancel: options.onCancel } : {}),
      });
    },
    [currentDocument.itemKey, currentDocument.title],
  );

  const settleTranslationTask = useCallback(
    (
      requestId: number,
      outcome: "success" | "error" | "dismiss",
      error?: string,
      target?: { taskId?: string; title?: string },
    ) => {
      if (documentTranslationRequestIdRef.current !== requestId) {
        return;
      }

      const taskId = target?.taskId ?? translationBackgroundTaskId(currentDocument.itemKey);
      const title = target?.title ?? (currentDocument.title.trim() || currentDocument.itemKey);

      if (outcome === "success") {
        finishBackgroundTask(taskId);
        return;
      }

      if (outcome === "dismiss") {
        removeBackgroundTask(taskId);
        return;
      }

      failBackgroundTask(taskId, error || "翻译失败", {
        kind: "translate",
        title,
      });
    },
    [currentDocument.itemKey, currentDocument.title],
  );

  const tryLoadSavedTranslations = useCallback(
    async (item: WorkspaceItem) => {
      await awaitPendingTranslationCacheWrites(item, settings.translationTargetLanguage);
      return readTranslationCache({
        item,
        mineruCacheDir: settings.mineruCacheDir,
        targetLanguage: settings.translationTargetLanguage,
        identity: documentTranslationCacheIdentity,
      });
    },
    [
      documentTranslationCacheIdentity,
      settings.mineruCacheDir,
      settings.translationTargetLanguage,
    ],
  );

  const saveTranslationCache = useCallback(
    async (
      item: WorkspaceItem,
      translations: TranslationMap,
      sourceHashes: Record<string, string>,
    ) => {
      await writeTranslationCache({
        item,
        mineruCacheDir: settings.mineruCacheDir,
        sourceLanguage: settings.translationSourceLanguage,
        targetLanguage: settings.translationTargetLanguage,
        translations,
        sourceHashes,
        identity: documentTranslationCacheIdentity,
      });
    },
    [
      documentTranslationCacheIdentity,
      settings.mineruCacheDir,
      settings.translationSourceLanguage,
      settings.translationTargetLanguage,
    ],
  );

  useEffect(() => {
    if (
      blockTranslationTargetLanguage &&
      blockTranslationTargetLanguage !== settings.translationTargetLanguage
    ) {
      restoreVerificationGenerationRef.current += 1;
      cancelPendingIdleVerification();
      writtenBlockIdsInGenerationRef.current.clear();
      restoredSessionSignatureRef.current = "";
      applyTranslationState({}, {});
      setBlockTranslationTargetLanguage("");
    }
  }, [
    applyTranslationState,
    blockTranslationTargetLanguage,
    cancelPendingIdleVerification,
    settings.translationTargetLanguage,
  ]);

  useEffect(() => {
    if (
      !translationSnapshot ||
      translationSnapshot.targetLanguage !== settings.translationTargetLanguage
    ) {
      return;
    }

    // 用户刚清除过译文时，文库页快照里的旧译文不应把清除结果又贴回来；
    // 新译文成功写入缓存后会解除这个会话标记。
    if (
      hasTranslationCacheClearedMarker(
        currentDocument,
        settings.translationTargetLanguage,
      )
    ) {
      return;
    }

    const incoming = reconcileWithCurrentSources(
      translationSnapshot.translations,
      translationSnapshot.sourceHashes,
    );
    const incomingCount = countTranslatedBlocks(incoming.translations);

    if (incomingCount === 0) {
      return;
    }

    if (
      blockTranslationTargetLanguage === translationSnapshot.targetLanguage &&
      translatedCount >= incomingCount
    ) {
      return;
    }

    for (const blockId of Object.keys(incoming.translations)) {
      writtenBlockIdsInGenerationRef.current.add(blockId);
    }
    applyTranslationState(incoming.translations, incoming.sourceHashes);
    setBlockTranslationTargetLanguage(translationSnapshot.targetLanguage);
    setStatusMessage(
      lRef.current(
        `已加载文库页刚生成的全文翻译 ${incomingCount} 条`,
        `Loaded ${incomingCount} translations generated from the library page`,
      ),
    );
  }, [
    applyTranslationState,
    blockTranslationTargetLanguage,
    currentDocument,
    reconcileWithCurrentSources,
    settings.translationTargetLanguage,
    setStatusMessage,
    translatedCount,
    translationSnapshot,
    lRef,
  ]);

  useEffect(() => {
    if (!canUseOriginal(currentDocument) || !flatBlocks.length || !settings.mineruCacheDir.trim()) {
      return;
    }

    const identityKey = documentTranslationCacheIdentity
      ? `${documentTranslationCacheIdentity.baseUrl}\u0000${documentTranslationCacheIdentity.model}\u0000${documentTranslationCacheIdentity.sourceLanguage}`
      : "";
    const restoreSessionSignature = `${translationCacheSessionKey(currentDocument, settings.translationTargetLanguage)}\u0000${settings.mineruCacheDir.trim()}\u0000${identityKey}`;

    if (restoredSessionSignatureRef.current === restoreSessionSignature) {
      return;
    }

    if (
      blockTranslationTargetLanguage === settings.translationTargetLanguage &&
      translatedCount > 0
    ) {
      restoredSessionSignatureRef.current = restoreSessionSignature;
      return;
    }

    // 清除标记存在时不再读磁盘；token 记录恢复开始时的 generation，
    // 读取期间若用户点了清除，结果会被丢弃而不是回填旧译文。
    const restoreToken = beginTranslationCacheRestore(
      currentDocument,
      settings.translationTargetLanguage,
    );

    if (!restoreToken) {
      return;
    }

    let cancelled = false;
    const cacheContext = {
      item: currentDocument,
      mineruCacheDir: settings.mineruCacheDir,
      targetLanguage: settings.translationTargetLanguage,
      identity: documentTranslationCacheIdentity,
    };

    void (async () => {
      const cachedTranslationResult =
        await tryLoadSavedTranslations(currentDocument);

      if (
        cancelled ||
        !isTranslationCacheRestoreTokenCurrent(restoreToken)
      ) {
        return;
      }

      restoredSessionSignatureRef.current = restoreSessionSignature;

      if (!cachedTranslationResult) {
        return;
      }

      // 打开带译文缓存的书籍时，首帧仅对 customSourceBlockIds（存在手动编辑/AI 重析覆盖的块）
      // 做差量哈希校验，并经 knownBlockIds O(1) 过滤隐藏或不存在的块，避免打开即对 20,000 块同步重哈希；
      // 首帧落定后再调度空闲异步全量哈希校验，确保还原编辑后的过期块无法在重开时复活。
      const restored = reconcileWithCurrentSources(
        cachedTranslationResult.translations,
        cachedTranslationResult.sourceHashes,
        { customOnly: true },
      );
      const fastPrunedBlockIds = collectPrunedTranslationBlockIds(
        cachedTranslationResult.translations,
        restored.translations,
      );
      if (fastPrunedBlockIds.length > 0) {
        pruneCachedBlocks(fastPrunedBlockIds, cacheContext);
      }

      const restoredCount = Object.keys(restored.translations).length;
      const staleCount =
        Object.keys(cachedTranslationResult.translations).length - restoredCount;

      if (restoredCount === 0) {
        // 缓存全部过期（例如每段都修复过）：不要把空结果说成“已恢复 0 条”，
        // 而是明确提示需要重新翻译。
        if (staleCount > 0) {
          const staleMessage = lRef.current(
            `${staleCount} 段历史译文的原文已更新，需要重新翻译`,
            `${staleCount} saved translation(s) no longer match the current source text and need to be retranslated`,
          );
          setStatusMessage(staleMessage);
          updateLibraryOperation(
            "translation",
            "success",
            staleMessage,
            null,
            flatBlocks.length || null,
          );
        }

        return;
      }

      const restoredMessage = staleCount > 0
        ? lRef.current(
            `已恢复历史翻译 ${restoredCount} 条（${settings.translationTargetLanguage}）；${staleCount} 段因原文更新待重新翻译`,
            `Restored ${restoredCount} saved translations (${settings.translationTargetLanguage}); ${staleCount} need retranslation because the source text changed`,
          )
        : lRef.current(
            `已恢复历史翻译 ${restoredCount} 条（${settings.translationTargetLanguage}）`,
            `Restored ${restoredCount} saved translations (${settings.translationTargetLanguage})`,
          );

      applyTranslationState(restored.translations, restored.sourceHashes, restoredCount);
      const latestSource = latestReconcileSourceRef.current;
      lastReconciledSnapshotRef.current = {
        flatBlocks: latestSource.flatBlocks,
        blockOverrides: latestSource.blockOverrides,
        hiddenBlockIds: latestSource.hiddenBlockIds,
        translations: restored.translations,
      };
      prevCustomSourceBlockIdsRef.current = latestSource.customSourceBlockIds;
      setBlockTranslationTargetLanguage(settings.translationTargetLanguage);
      setStatusMessage(restoredMessage);
      updateLibraryOperation(
        "translation",
        "success",
        restoredMessage,
        restoredCount,
        flatBlocks.length || null,
      );

      scheduleFullHashVerification({
        restoreToken,
        snapshotTranslations: restored.translations,
        snapshotSourceHashes: restored.sourceHashes,
        cacheContext,
      });
    })().catch((error) => {
      if (cancelled) {
        return;
      }

      const detail = translationCacheFailureMessage(error);
      const message = lRef.current(
        `读取已保存的全文译文失败：${detail}`,
        `Failed to restore saved full-document translations: ${detail}`,
      );
      console.error('Failed to restore translation cache', error);
      setError(message);
      setStatusMessage(message);
      updateLibraryOperation('translation', 'error', message, null, flatBlocks.length || null);
    });

    return () => {
      cancelled = true;
    };
  }, [
    applyTranslationState,
    blockTranslationTargetLanguage,
    currentDocument,
    documentTranslationCacheIdentity,
    flatBlocks.length,
    pruneCachedBlocks,
    reconcileWithCurrentSources,
    scheduleFullHashVerification,
    settings.mineruCacheDir,
    settings.translationTargetLanguage,
    setError,
    setStatusMessage,
    translatedCount,
    tryLoadSavedTranslations,
    updateLibraryOperation,
    lRef,
  ]);

  const handleTranslateDocument = useCallback(async () => {
    if (translating || libraryOperationRunning) {
      return;
    }

    const blocksToTranslate = buildBlockTranslationInputs(
      hiddenBlockIds.size > 0
        ? flatBlocks.filter((block) => !hiddenBlockIds.has(block.blockId))
        : flatBlocks,
      getOverrideMarkdown,
    );
    const blocksToTranslateHashes: Record<string, string> = {};

    for (const block of blocksToTranslate) {
      if (block.sourceHash) {
        blocksToTranslateHashes[block.blockId] = block.sourceHash;
      }
    }

    if (blocksToTranslate.length === 0) {
      const message = lRef.current(
        "当前没有可翻译的结构化文本",
        "There is no structured text available to translate",
      );
      setStatusMessage(message);
      updateLibraryOperation("translation", "error", message, 100, 100);
      return;
    }

    const useMicrosoftFree = settings.translationProvider === "microsoft-free";

    if (!useMicrosoftFree && (!translationModelPreset || !translationModelPreset.apiKey.trim())) {
      onOpenPreferences();
      const message = lRef.current(
        "请先在设置中填写 AI 接口 API Key",
        "Configure the AI API key in Settings first",
      );
      setError(message);
      updateLibraryOperation("translation", "error", message, 100, 100);
      return;
    }

    const requestId = documentTranslationRequestIdRef.current + 1;
    const abortController = new AbortController();
    const taskId = translationBackgroundTaskId(currentDocument.itemKey);
    const taskTitle = currentDocument.title.trim() || currentDocument.itemKey;
    const cancelTask = () => {
      cancelActiveDocumentTranslation(taskId);
    };
    const taskProgressOptions = {
      taskId,
      title: taskTitle,
      onCancel: cancelTask,
      signal: abortController.signal,
    };

    documentTranslationRequestIdRef.current = requestId;
    documentTranslationAbortControllerRef.current = abortController;
    registerActiveDocumentTranslation({
      taskId,
      documentKey: currentDocument.itemKey,
      controller: abortController,
      onCancel: () => {
        if (!mountedRef.current || documentTranslationRequestIdRef.current !== requestId) {
          return;
        }
        setTranslationCancelling(true);
        const translatedBlockCount = countTranslatedBlocks(blockTranslationsRef.current);
        const totalBlockCount = translationProgressTotalRef.current || blocksToTranslate.length;
        const message = lRef.current(
          "正在取消全文翻译，当前批次结束后会停止，并保留已完成译文。",
          "Cancelling full-document translation. It will stop after the current batch and keep completed translations.",
        );
        setStatusMessage(message);
        updateLibraryOperation(
          "translation",
          "running",
          message,
          translatedBlockCount,
          totalBlockCount,
        );
      },
    });

    setTranslating(true);
    setTranslationCancelling(false);
    setTranslationProgressTotal(blocksToTranslate.length);
    translationPublishGateRef.current = null;
    publishTranslationProgress(0, blocksToTranslate.length, true, taskProgressOptions);
    setError("");
    const translationStartMessage = lRef.current(
      `正在翻译 ${blocksToTranslate.length} 个结构块`,
      `Translating ${blocksToTranslate.length} structured blocks`,
    );
    setStatusMessage(translationStartMessage);
    updateLibraryOperation(
      "translation",
      "running",
      translationStartMessage,
      0,
      blocksToTranslate.length,
    );
    let cacheWriteError: unknown = null;

    try {
      // 用户清除后、新译文写入前，磁盘上的旧缓存（若删除失败）和文库页
      // 快照都不应作为续译基础，否则清除的旧译文会被静默恢复。
      const translationCacheCleared = hasTranslationCacheClearedMarker(
        currentDocument,
        settings.translationTargetLanguage,
      );
      const cachedTranslationResult = translationCacheCleared
        ? null
        : await tryLoadSavedTranslations(currentDocument).catch((cacheError) => {
            console.warn('Failed to read translation cache before translation resume', cacheError);
            return null;
          });
      if (documentTranslationRequestIdRef.current !== requestId) {
        return;
      }
      if (abortController.signal.aborted) {
        const currentTranslatedCount = countTranslatedBlocks(blockTranslationsRef.current);
        const remainingCount = Math.max(0, blocksToTranslate.length - currentTranslatedCount);
        const cancelledMessage = lRef.current(
          `已取消全文翻译，已保留 ${currentTranslatedCount} 段译文，剩余 ${remainingCount} 段可再次点击翻译全文继续`,
          `Full-document translation cancelled. Kept ${currentTranslatedCount} translated blocks; click Translate Document again to continue the remaining ${remainingCount}`,
        );
        if (mountedRef.current) {
          setStatusMessage(cancelledMessage);
          updateLibraryOperation(
            "translation",
            "success",
            cancelledMessage,
            currentTranslatedCount,
            blocksToTranslate.length,
          );
        }
        settleTranslationTask(requestId, "dismiss", undefined, { taskId, title: taskTitle });
        return;
      }
      // 旧缓存要与当前源文本逐块校验：修复过的块、或 blockId 已漂移的块
      // 不再参与续译，避免“看起来已翻译”把旧译文带回来。
      const cachedResumed = cachedTranslationResult
        ? reconcileWithCurrentSources(
            cachedTranslationResult.translations,
            cachedTranslationResult.sourceHashes,
          )
        : { translations: {}, sourceHashes: {} };
      const snapshotResumed = translationCacheCleared
        ? { translations: {}, sourceHashes: {} }
        : reconcileWithCurrentSources(
            translationSnapshot?.translations,
            translationSnapshot?.sourceHashes,
          );
      const resumedTranslations = mergeReaderTranslations(
        mergeReaderTranslations(
          blockTranslations,
          cachedResumed.translations,
        ),
        snapshotResumed.translations,
      );
      const resumedSourceHashes = withCurrentSourceHashes(
        resumedTranslations,
        mergeSourceHashes(
          translationSourceHashesRef.current,
          cachedResumed.sourceHashes,
          snapshotResumed.sourceHashes,
          blocksToTranslateHashes,
        ),
      );
      const resumedCount = countTranslatedBlocks(resumedTranslations);

      if (mountedRef.current) {
        if (resumedCount > 0) {
          applyTranslationState(resumedTranslations, resumedSourceHashes);
          setBlockTranslationTargetLanguage(settings.translationTargetLanguage);
          setTranslationProgressCompleted(resumedCount);
        } else {
          setTranslationProgressCompleted(0);
        }
      }

      publishTranslationProgress(resumedCount, blocksToTranslate.length, true, taskProgressOptions);

      // 增量合并工作表 + 节流 UI 刷新（300 ms） + 节流落盘（5 秒或累计 ≥80 块 flush 一次），
      // 避免 2,000 批全文翻译每批全量拷贝 20,000 条并反复全量读写 10–25 MB 缓存文件。
      const workingTranslations: TranslationMap = { ...resumedTranslations };
      const workingSourceHashes: Record<string, string> = { ...resumedSourceHashes };
      let latestTranslatedCount = resumedCount;
      let uiFlushTimer: ReturnType<typeof setTimeout> | null = null;
      let uiDirty = false;
      let lastUiFlushAt = Date.now();

      const flushUiProgress = () => {
        if (uiFlushTimer !== null) {
          clearTimeout(uiFlushTimer);
          uiFlushTimer = null;
        }
        if (!uiDirty || !mountedRef.current || documentTranslationRequestIdRef.current !== requestId) {
          return;
        }
        uiDirty = false;
        lastUiFlushAt = Date.now();
        const snapshotTranslations = { ...workingTranslations };
        const snapshotHashes = { ...workingSourceHashes };
        applyTranslationState(snapshotTranslations, snapshotHashes, latestTranslatedCount);
        setBlockTranslationTargetLanguage(settings.translationTargetLanguage);
        setTranslationProgressCompleted(latestTranslatedCount);
        const progressMessage = lRef.current(
          `正在翻译 ${latestTranslatedCount}/${blocksToTranslate.length} 个块`,
          `Translating ${latestTranslatedCount}/${blocksToTranslate.length} blocks`,
        );
        setStatusMessage(progressMessage);
        updateLibraryOperation(
          "translation",
          "running",
          progressMessage,
          latestTranslatedCount,
          blocksToTranslate.length,
        );
      };

      const scheduleUiProgressFlush = () => {
        uiDirty = true;
        const elapsed = Date.now() - lastUiFlushAt;
        if (elapsed >= TRANSLATION_UI_THROTTLE_MS) {
          flushUiProgress();
          return;
        }
        if (uiFlushTimer === null) {
          uiFlushTimer = setTimeout(() => {
            uiFlushTimer = null;
            flushUiProgress();
          }, Math.max(16, TRANSLATION_UI_THROTTLE_MS - elapsed));
        }
      };

      const throttledCacheWriter = createThrottledTranslationCacheWriter({
        item: currentDocument,
        mineruCacheDir: settings.mineruCacheDir,
        sourceLanguage: settings.translationSourceLanguage,
        targetLanguage: settings.translationTargetLanguage,
        identity: documentTranslationCacheIdentity,
        onError: (cacheError) => {
          cacheWriteError = cacheError;
          console.error('Failed to save translation progress', cacheError);
        },
        onFlush: () => {
          cacheWriteError = null;
        },
      });

      let result;
      try {
        result = await translateBlocksBestEffort({
          apiKey: translationModelPreset?.apiKey.trim() ?? "",
          apiMode: translationModelPreset?.apiMode,
          baseUrl: translationModelPreset?.baseUrl ?? "",
          batchSize: Math.max(1, settings.translationBatchSize),
          blocks: blocksToTranslate,
          concurrency: Math.max(1, settings.translationConcurrency),
          existingTranslations: resumedTranslations,
          model: translationModelPreset?.model ?? "",
          onProgress: async (progress) => {
            if (
              documentTranslationRequestIdRef.current !== requestId ||
              abortController.signal.aborted
            ) {
              return;
            }

            const deltaTranslations = progress.deltaTranslations;
            const deltaSourceHashes: Record<string, string> = {};
            let hasDelta = false;
            for (const [blockId, translatedText] of Object.entries(deltaTranslations)) {
              writtenBlockIdsInGenerationRef.current.add(blockId);
              workingTranslations[blockId] = translatedText;
              const blockHash = blocksToTranslateHashes[blockId];
              if (blockHash) {
                workingSourceHashes[blockId] = blockHash;
                deltaSourceHashes[blockId] = blockHash;
              }
              hasDelta = true;
            }
            blockTranslationsRef.current = workingTranslations;
            translationSourceHashesRef.current = workingSourceHashes;
            latestTranslatedCount = progress.translatedCount;

            if (mountedRef.current) {
              scheduleUiProgressFlush();
            }
            publishTranslationProgress(progress.translatedCount, progress.totalBlocks, false, taskProgressOptions);

            if (hasDelta) {
              try {
                await throttledCacheWriter.enqueue(deltaTranslations, deltaSourceHashes);
              } catch (cacheError) {
                cacheWriteError = cacheError;
              }
            }
          },
          maxOutputTokens: translationModelPreset?.maxOutputTokens,
          reasoningEffort: getModelRuntimeConfig(settings, "translation")
            .reasoningEffort,
          requestsPerMinute: settings.translationRequestsPerMinute,
          signal: abortController.signal,
          sourceLanguage: settings.translationSourceLanguage,
          targetLanguage: settings.translationTargetLanguage,
          temperature: getModelRuntimeConfig(settings, "translation").temperature,
          paperTitle: currentDocument.title || undefined,
          glossary: settings.translationGlossary || undefined,
          styleRules: settings.translationStyleRules || undefined,
          translateBatch: useMicrosoftFree
            ? (options) =>
                translateBlocksMicrosoftFree({
                  sourceLanguage: options.sourceLanguage,
                  targetLanguage: options.targetLanguage,
                  blocks: options.blocks,
                  signal: options.signal,
                })
            : translateBlocksOpenAICompatible,
        });
      } finally {
        if (uiFlushTimer !== null) {
          clearTimeout(uiFlushTimer);
          uiFlushTimer = null;
        }
        throttledCacheWriter.dispose();
      }

      if (documentTranslationRequestIdRef.current !== requestId) {
        return;
      }

      const nextTranslations = result.translations;
      const nextTranslatedCount = result.translatedCount;
      const nextSourceHashes = withCurrentSourceHashes(
        nextTranslations,
        blocksToTranslateHashes,
      );
      for (const blockId of Object.keys(nextTranslations)) {
        writtenBlockIdsInGenerationRef.current.add(blockId);
      }

      if (mountedRef.current) {
        applyTranslationState(nextTranslations, nextSourceHashes, nextTranslatedCount);
        setBlockTranslationTargetLanguage(settings.translationTargetLanguage);
        setTranslationProgressCompleted(nextTranslatedCount);
      }
      // 刚翻译完成的结果与当前源文本完全对齐，标记已对账版本号避免 translating: true -> false 触发全量重哈希。
      lastReconciledSnapshotRef.current = {
        flatBlocks,
        blockOverrides,
        hiddenBlockIds,
        translations: nextTranslations,
      };
      prevCustomSourceBlockIdsRef.current = customSourceBlockIds;

      try {
        if (throttledCacheWriter.getPendingCount() > 0) {
          await throttledCacheWriter.flush();
          cacheWriteError = null;
        } else if (throttledCacheWriter.getFlushCount() === 0 && nextTranslatedCount > 0) {
          await saveTranslationCache(currentDocument, nextTranslations, nextSourceHashes);
          cacheWriteError = null;
        }
      } catch (cacheError) {
        cacheWriteError = cacheError;
        console.error('Failed to save completed translation cache', cacheError);
      }

      const cacheStatusSuffix = cacheWriteError
        ? lRef.current(
            '；译文缓存写入失败，本次结果仅保留在当前窗口',
            '; the translation cache could not be written, so this result is only available in the current window',
          )
        : '';

      if (result.cancelled) {
        const remainingCount = Math.max(0, blocksToTranslate.length - nextTranslatedCount);
        const cancelledMessage = lRef.current(
          `已取消全文翻译，已保留 ${nextTranslatedCount} 段译文，剩余 ${remainingCount} 段可再次点击翻译全文继续`,
          `Full-document translation cancelled. Kept ${nextTranslatedCount} translated blocks; click Translate Document again to continue the remaining ${remainingCount}`,
        );

        const finalCancelledMessage = `${cancelledMessage}${cacheStatusSuffix}`;
        if (mountedRef.current) {
          setStatusMessage(finalCancelledMessage);
          updateLibraryOperation(
            "translation",
            cacheWriteError ? "error" : "success",
            finalCancelledMessage,
            nextTranslatedCount,
            blocksToTranslate.length,
          );
          if (cacheWriteError) {
            setError(translationCacheFailureMessage(cacheWriteError));
          }
        }
        if (cacheWriteError) {
          settleTranslationTask(requestId, "error", finalCancelledMessage, { taskId, title: taskTitle });
        } else {
          settleTranslationTask(requestId, "dismiss", undefined, { taskId, title: taskTitle });
        }
        return;
      }

      const failedCount = result.failedBlocks.length;
      const finishedMessage =
        failedCount > 0
          ? lRef.current(
              `翻译已部分完成，已保存 ${nextTranslatedCount} 段译文，剩余 ${failedCount} 段可再次点击翻译全文继续`,
              `Translation partially completed. Saved ${nextTranslatedCount} translated blocks; click Translate Document again to continue the remaining ${failedCount}`,
            )
          : lRef.current(
              `翻译完成，已生成 ${nextTranslatedCount} 段译文`,
              `Translation complete. Generated ${nextTranslatedCount} translated blocks`,
            );
      const finalFinishedMessage = `${finishedMessage}${cacheStatusSuffix}`;
      if (mountedRef.current) {
        setStatusMessage(finalFinishedMessage);
        updateLibraryOperation(
          "translation",
          failedCount > 0 || cacheWriteError ? "error" : "success",
          finalFinishedMessage,
          nextTranslatedCount,
          blocksToTranslate.length,
        );

        if (cacheWriteError) {
          setError(translationCacheFailureMessage(cacheWriteError));
        } else if (failedCount > 0) {
          setError(
            sanitizeTranslationErrorMessage(
              result.failureMessages[0],
              lRef.current,
              "document",
            ),
          );
        }
      }

      if (failedCount > 0 || cacheWriteError) {
        settleTranslationTask(requestId, "error", finalFinishedMessage, { taskId, title: taskTitle });
      } else {
        settleTranslationTask(requestId, "success", undefined, { taskId, title: taskTitle });
      }
    } catch (error) {
      if (documentTranslationRequestIdRef.current !== requestId) {
        return;
      }

      const message = sanitizeTranslationErrorMessage(
        error,
        lRef.current,
        "document",
      );
      if (mountedRef.current) {
        setError(message);
        setStatusMessage(message);
        updateLibraryOperation("translation", "error", message, 100, 100);
      }
      settleTranslationTask(requestId, "error", message, { taskId, title: taskTitle });
    } finally {
      unregisterActiveDocumentTranslation(taskId, abortController);
      if (documentTranslationRequestIdRef.current === requestId) {
        if (mountedRef.current) {
          setTranslating(false);
          setTranslationCancelling(false);
          setTranslationProgressTotal(0);
        }
        if (documentTranslationAbortControllerRef.current === abortController) {
          documentTranslationAbortControllerRef.current = null;
        }
      }
    }
  }, [
    applyTranslationState,
    blockOverrides,
    blockTranslations,
    currentDocument,
    customSourceBlockIds,
    documentTranslationCacheIdentity,
    flatBlocks,
    getOverrideMarkdown,
    hiddenBlockIds,
    libraryOperationRunning,
    onOpenPreferences,
    reconcileWithCurrentSources,
    saveTranslationCache,
    setError,
    setStatusMessage,
    settings,
    translating,
    translationModelPreset,
    translationSnapshot?.sourceHashes,
    translationSnapshot?.translations,
    publishTranslationProgress,
    settleTranslationTask,
    tryLoadSavedTranslations,
    updateLibraryOperation,
    lRef,
  ]);

  const handleCancelDocumentTranslation = useCallback(() => {
    const taskId = translationTaskIdRef.current;

    if (taskId && cancelActiveDocumentTranslation(taskId)) {
      return;
    }

    const abortController = documentTranslationAbortControllerRef.current;

    if (!abortController || abortController.signal.aborted) {
      return;
    }

    abortController.abort();
    setTranslationCancelling(true);

    const translatedBlockCount = countTranslatedBlocks(blockTranslationsRef.current);
    const totalBlockCount = translationProgressTotalRef.current || null;
    const message = lRef.current(
      "正在取消全文翻译，当前批次结束后会停止，并保留已完成译文。",
      "Cancelling full-document translation. It will stop after the current batch and keep completed translations.",
    );

    setStatusMessage(message);
    updateLibraryOperation(
      "translation",
      "running",
      message,
      translatedBlockCount,
      totalBlockCount,
    );
  }, [setStatusMessage, updateLibraryOperation, lRef]);

  const handleRetranslateBlocks = useCallback(
    async (blocks: readonly PositionedMineruBlock[]) => {
      if (translating || libraryOperationRunning || blocks.length === 0) {
        return;
      }

      const uniqueBlocks: PositionedMineruBlock[] = [];
      const seenBlockIds = new Set<string>();
      for (const block of blocks) {
        if (!block?.blockId || seenBlockIds.has(block.blockId)) continue;
        seenBlockIds.add(block.blockId);
        uniqueBlocks.push(block);
      }

      const singleBlockMode = uniqueBlocks.length === 1;
      const blocksToTranslate = uniqueBlocks
        .map((block) => buildBlockTranslationInput(block, getOverrideMarkdown))
        .filter((item): item is NonNullable<typeof item> => Boolean(item));

      if (blocksToTranslate.length === 0) {
        if (singleBlockMode) {
          const message = lRef.current(
            "这个结构块没有可翻译文本",
            "This structured block has no translatable text",
          );
          setStatusMessage(message);
        }
        return;
      }

      // 重译发生在“刚保存修复文本”之后：不能依赖上一次渲染的指纹表，
      // 必须使用本次输入同步算出的指纹。
      const blockSourceHashes: Record<string, string> = {};
      for (const item of blocksToTranslate) {
        if (item.sourceHash) {
          blockSourceHashes[item.blockId] = item.sourceHash;
        }
      }

      const useMicrosoftFree = settings.translationProvider === "microsoft-free";

      if (!useMicrosoftFree && (!translationModelPreset || !translationModelPreset.apiKey.trim())) {
        onOpenPreferences();
        const message = lRef.current(
          "请先在设置中填写 AI 接口 API Key",
          "Configure the AI API key in Settings first",
        );
        setError(message);
        updateLibraryOperation("translation", "error", message, 100, 100);
        return;
      }

      const totalTargets = blocksToTranslate.length;
      const requestId = documentTranslationRequestIdRef.current + 1;
      const abortController = new AbortController();
      const taskId = translationBackgroundTaskId(currentDocument.itemKey);
      const taskTitle = currentDocument.title.trim() || currentDocument.itemKey;
      const cancelTask = () => {
        cancelActiveDocumentTranslation(taskId);
      };
      const taskProgressOptions = {
        taskId,
        title: taskTitle,
        onCancel: cancelTask,
        signal: abortController.signal,
      };

      documentTranslationRequestIdRef.current = requestId;
      documentTranslationAbortControllerRef.current = abortController;
      registerActiveDocumentTranslation({
        taskId,
        documentKey: currentDocument.itemKey,
        controller: abortController,
        onCancel: () => {
          if (!mountedRef.current || documentTranslationRequestIdRef.current !== requestId) {
            return;
          }
          setTranslationCancelling(true);
          const translatedBlockCount = countTranslatedBlocks(blockTranslationsRef.current);
          const totalBlockCount = translationProgressTotalRef.current || totalTargets;
          const message = lRef.current(
            "正在取消全文翻译，当前批次结束后会停止，并保留已完成译文。",
            "Cancelling full-document translation. It will stop after the current batch and keep completed translations.",
          );
          setStatusMessage(message);
          updateLibraryOperation(
            "translation",
            "running",
            message,
            translatedBlockCount,
            totalBlockCount,
          );
        },
      });

      setTranslating(true);
      setTranslationCancelling(false);
      setTranslationProgressCompleted(0);
      setTranslationProgressTotal(totalTargets);
      translationPublishGateRef.current = null;
      publishTranslationProgress(0, totalTargets, true, taskProgressOptions);
      setError("");

      const startMessage = singleBlockMode
        ? lRef.current(
            `正在重新翻译第 ${uniqueBlocks[0].pageIndex + 1} 页的结构块`,
            `Retranslating the structured block on page ${uniqueBlocks[0].pageIndex + 1}`,
          )
        : lRef.current(
            `正在重新翻译 ${totalTargets} 个已修复的结构块`,
            `Retranslating ${totalTargets} repaired structured blocks`,
          );
      setStatusMessage(startMessage);
      updateLibraryOperation("translation", "running", startMessage, 0, totalTargets);
      let cacheWriteError: unknown = null;

      try {
        const result = await translateBlocksBestEffort({
          apiKey: translationModelPreset?.apiKey.trim() ?? "",
          apiMode: translationModelPreset?.apiMode,
          baseUrl: translationModelPreset?.baseUrl ?? "",
          batchSize: singleBlockMode ? 1 : Math.max(1, settings.translationBatchSize),
          blocks: blocksToTranslate,
          concurrency: singleBlockMode ? 1 : Math.max(1, settings.translationConcurrency),
          existingTranslations: {},
          model: translationModelPreset?.model ?? "",
          onProgress: async (progress) => {
            if (
              documentTranslationRequestIdRef.current !== requestId ||
              abortController.signal.aborted
            ) {
              return;
            }

            const deltaTranslations = progress.deltaTranslations;
            const hasDelta = Object.keys(deltaTranslations).length > 0;
            const mergedTranslations = hasDelta
              ? { ...blockTranslationsRef.current, ...deltaTranslations }
              : blockTranslationsRef.current;
            const mergedSourceHashes = hasDelta
              ? { ...translationSourceHashesRef.current }
              : translationSourceHashesRef.current;
            if (hasDelta) {
              for (const blockId of Object.keys(deltaTranslations)) {
                writtenBlockIdsInGenerationRef.current.add(blockId);
                const nextHash = blockSourceHashes[blockId];
                if (nextHash) {
                  mergedSourceHashes[blockId] = nextHash;
                }
              }
            }

            if (mountedRef.current) {
              applyTranslationState(mergedTranslations, mergedSourceHashes);
              setBlockTranslationTargetLanguage(settings.translationTargetLanguage);
              setTranslationProgressCompleted(progress.translatedCount);
            }
            publishTranslationProgress(progress.translatedCount, progress.totalBlocks, false, taskProgressOptions);

            if (hasDelta) {
              const deltaHashes: Record<string, string> = {};
              for (const blockId of Object.keys(deltaTranslations)) {
                if (blockSourceHashes[blockId]) {
                  deltaHashes[blockId] = blockSourceHashes[blockId];
                }
              }
              try {
                await saveTranslationCache(
                  currentDocument,
                  deltaTranslations,
                  deltaHashes,
                );
                cacheWriteError = null;
              } catch (cacheError) {
                cacheWriteError = cacheError;
                console.error('Failed to save retranslated block progress', cacheError);
              }
            }
          },
          maxOutputTokens: translationModelPreset?.maxOutputTokens,
          reasoningEffort: getModelRuntimeConfig(settings, "translation").reasoningEffort,
          requestsPerMinute: settings.translationRequestsPerMinute,
          signal: abortController.signal,
          sourceLanguage: settings.translationSourceLanguage,
          targetLanguage: settings.translationTargetLanguage,
          temperature: getModelRuntimeConfig(settings, "translation").temperature,
          paperTitle: currentDocument.title || undefined,
          glossary: settings.translationGlossary || undefined,
          styleRules: settings.translationStyleRules || undefined,
          translateBatch: useMicrosoftFree
            ? (options) =>
                translateBlocksMicrosoftFree({
                  sourceLanguage: options.sourceLanguage,
                  targetLanguage: options.targetLanguage,
                  blocks: options.blocks,
                  signal: options.signal,
                })
            : translateBlocksOpenAICompatible,
        });

        if (documentTranslationRequestIdRef.current !== requestId) {
          return;
        }

        const nextTranslations = mergeReaderTranslations(
          blockTranslationsRef.current,
          result.translations,
        );
        for (const blockId of Object.keys(result.translations)) {
          writtenBlockIdsInGenerationRef.current.add(blockId);
        }
        const retranslatedCount = blocksToTranslate.filter((item) =>
          Boolean(result.translations[item.blockId]?.trim()),
        ).length;
        const nextSourceHashes = withCurrentSourceHashes(
          nextTranslations,
          mergeSourceHashes(translationSourceHashesRef.current, blockSourceHashes),
        );

        if (mountedRef.current) {
          applyTranslationState(nextTranslations, nextSourceHashes);
          setBlockTranslationTargetLanguage(settings.translationTargetLanguage);
          setTranslationProgressCompleted(retranslatedCount);
        }
        lastReconciledSnapshotRef.current = {
          flatBlocks,
          blockOverrides,
          hiddenBlockIds,
          translations: nextTranslations,
        };
        prevCustomSourceBlockIdsRef.current = customSourceBlockIds;
        try {
          await saveTranslationCache(currentDocument, nextTranslations, nextSourceHashes);
          cacheWriteError = null;
        } catch (cacheError) {
          cacheWriteError = cacheError;
          console.error('Failed to save retranslated block', cacheError);
        }

        const cacheStatusSuffix = cacheWriteError
          ? lRef.current(
              '；译文缓存写入失败，本次结果仅保留在当前窗口',
              '; the translation cache could not be written, so this result is only available in the current window',
            )
          : '';

        if (result.cancelled) {
          const message = singleBlockMode
            ? lRef.current(
                "已取消单块重译，原有译文已保留。",
                "Block retranslation cancelled. Existing translation was kept.",
              )
            : lRef.current(
                `已取消批量重译（已完成 ${retranslatedCount}/${totalTargets} 块）。`,
                `Batch retranslation cancelled (${retranslatedCount}/${totalTargets} completed).`,
              );
          const finalMessage = `${message}${cacheStatusSuffix}`;
          if (mountedRef.current) {
            setStatusMessage(finalMessage);
            updateLibraryOperation(
              "translation",
              cacheWriteError ? "error" : "success",
              finalMessage,
              retranslatedCount,
              totalTargets,
            );
            if (cacheWriteError) {
              setError(translationCacheFailureMessage(cacheWriteError));
            }
          }
          if (cacheWriteError) {
            settleTranslationTask(requestId, "error", finalMessage, { taskId, title: taskTitle });
          } else {
            settleTranslationTask(requestId, "dismiss", undefined, { taskId, title: taskTitle });
          }
          return;
        }

        if (retranslatedCount === 0) {
          const message = singleBlockMode
            ? lRef.current(
                "这个结构块重译失败，已保留原有译文。",
                "Failed to retranslate this block. Existing translation was kept.",
              )
            : lRef.current(
                `${totalTargets} 个已修复结构块重译失败，请稍后手动重译。`,
                `Failed to retranslate ${totalTargets} repaired blocks. Please retry manually later.`,
              );
          if (mountedRef.current) {
            setStatusMessage(message);
            updateLibraryOperation("translation", "error", message, totalTargets, totalTargets);
            setError(
              sanitizeTranslationErrorMessage(
                result.failureMessages[0],
                lRef.current,
                "document",
              ),
            );
          }
          settleTranslationTask(requestId, "error", message, { taskId, title: taskTitle });
          return;
        }

        const message = singleBlockMode
          ? lRef.current(
              "已重新翻译当前结构块",
              "Retranslated the selected structured block",
            )
          : retranslatedCount < totalTargets
            ? lRef.current(
                `已重新翻译 ${retranslatedCount}/${totalTargets} 个已修复结构块`,
                `Retranslated ${retranslatedCount}/${totalTargets} repaired structured blocks`,
              )
            : lRef.current(
                `已重新翻译 ${retranslatedCount} 个已修复结构块`,
                `Retranslated ${retranslatedCount} repaired structured blocks`,
              );
        const finalMessage = `${message}${cacheStatusSuffix}`;
        if (mountedRef.current) {
          setStatusMessage(finalMessage);
          updateLibraryOperation(
            "translation",
            cacheWriteError ? "error" : "success",
            finalMessage,
            retranslatedCount,
            totalTargets,
          );
          if (cacheWriteError) {
            setError(translationCacheFailureMessage(cacheWriteError));
          }
        }
        if (cacheWriteError) {
          settleTranslationTask(requestId, "error", finalMessage, { taskId, title: taskTitle });
        } else {
          settleTranslationTask(requestId, "success", undefined, { taskId, title: taskTitle });
        }
      } catch (error) {
        if (documentTranslationRequestIdRef.current !== requestId) {
          return;
        }

        const message = sanitizeTranslationErrorMessage(
          error,
          lRef.current,
          "document",
        );
        if (mountedRef.current) {
          setError(message);
          setStatusMessage(message);
          updateLibraryOperation("translation", "error", message, totalTargets, totalTargets);
        }
        settleTranslationTask(requestId, "error", message, { taskId, title: taskTitle });
      } finally {
        unregisterActiveDocumentTranslation(taskId, abortController);
        if (documentTranslationRequestIdRef.current === requestId) {
          if (mountedRef.current) {
            setTranslating(false);
            setTranslationCancelling(false);
            setTranslationProgressTotal(0);
          }
          if (documentTranslationAbortControllerRef.current === abortController) {
            documentTranslationAbortControllerRef.current = null;
          }
        }
      }
    },
    [
      applyTranslationState,
      blockOverrides,
      currentDocument,
      customSourceBlockIds,
      flatBlocks,
      getOverrideMarkdown,
      hiddenBlockIds,
      libraryOperationRunning,
      onOpenPreferences,
      saveTranslationCache,
      setError,
      setStatusMessage,
      settings,
      translating,
      publishTranslationProgress,
      settleTranslationTask,
      translationModelPreset,
      updateLibraryOperation,
      lRef,
    ],
  );

  const handleRetranslateBlock = useCallback(
    async (block: PositionedMineruBlock) => {
      await handleRetranslateBlocks([block]);
    },
    [handleRetranslateBlocks],
  );

  const handleClearTranslations = useCallback(() => {
    const targetLanguage = settings.translationTargetLanguage;

    // 先同步推进清除标记与 generation：正在进行的磁盘恢复读取会在 await
    // 之后检查 token，发现已经清除就不再回填旧译文。
    restoreVerificationGenerationRef.current += 1;
    cancelPendingIdleVerification();
    writtenBlockIdsInGenerationRef.current.clear();
    markTranslationCacheCleared(currentDocument, targetLanguage);
    applyTranslationState({}, {});

    void deleteTranslationCache({
      item: currentDocument,
      mineruCacheDir: settings.mineruCacheDir,
      targetLanguage,
      identity: documentTranslationCacheIdentity,
    })
      .then(({ failed }) => {
        if (failed.length === 0) {
          setStatusMessage(
            lRef.current(
              "已清空当前文稿的译文缓存",
              "Cleared the translation cache for the current paper",
            ),
          );
          return;
        }

        // 删除失败时不假装成功：保留会话清除标记，并如实报告失败的缓存文件。
        const firstFailure = failed[0];
        const extraSuffix = failed.length > 1 ? ` (+${failed.length - 1})` : "";
        const detail = `${firstFailure.path}: ${firstFailure.message}${extraSuffix}`;

        setStatusMessage(
          lRef.current(
            `已清空当前文稿的译文缓存，但部分磁盘缓存删除失败：${detail}`,
            `Cleared the translation cache for the current paper, but some disk cache files could not be deleted: ${detail}`,
          ),
        );
      })
      .catch((error) => {
        const detail = translationCacheFailureMessage(error);

        setStatusMessage(
          lRef.current(
            `已清空当前文稿的译文缓存，但部分磁盘缓存删除失败：${detail}`,
            `Cleared the translation cache for the current paper, but some disk cache files could not be deleted: ${detail}`,
          ),
        );
      });
  }, [
    applyTranslationState,
    cancelPendingIdleVerification,
    currentDocument,
    documentTranslationCacheIdentity,
    settings.mineruCacheDir,
    settings.translationTargetLanguage,
    setStatusMessage,
    lRef,
  ]);

  const abortSelectedExcerptTranslation = useCallback(() => {
    selectedExcerptRequestIdRef.current += 1;
    selectedExcerptAbortControllerRef.current?.abort();
    selectedExcerptAbortControllerRef.current = null;
    selectionRequestKeyRef.current = "";
  }, []);

  const applySelectedExcerptTranslation = useCallback(
    (translation: string) => {
      abortSelectedExcerptTranslation();
      setSelectedExcerptTranslation(translation);
      setSelectedExcerptTranslating(false);
      setSelectedExcerptError("");
    },
    [abortSelectedExcerptTranslation],
  );

  const handleTranslateSelectedExcerpt = useCallback(
    async (openPreferencesOnMissingKey = true) => {
      if (!selectedExcerpt) {
        setStatusMessage(
          lRef.current("请先选中一段文本", "Select a text passage first"),
        );
        setSelectedExcerptError(
          lRef.current(
            "请先在 PDF 或结构块视图中选中需要翻译的文本。",
            "Select text in the PDF or structured block view before translating it.",
          ),
        );
        return;
      }

      const selectionRequestKey = `${selectedExcerpt.source}::${selectedExcerpt.text}`;

      if (selectionRequestKeyRef.current === selectionRequestKey) {
        return;
      }

      const useMicrosoftFree = settings.selectionTranslationProvider === "microsoft-free";

      if (
        !useMicrosoftFree &&
        (!selectionTranslationModelPreset ||
          !selectionTranslationModelPreset.baseUrl.trim())
      ) {
        setSelectedExcerptTranslation("");
        setSelectedExcerptError(
          lRef.current(
            "请先在设置中填写 OpenAI 兼容 Base URL。",
            "Configure the OpenAI-compatible Base URL in Settings first.",
          ),
        );
        setStatusMessage(
          lRef.current("缺少翻译接口 Base URL", "Missing translation Base URL"),
        );

        if (openPreferencesOnMissingKey) {
          onOpenPreferences();
        }

        return;
      }

      if (!useMicrosoftFree && !selectionTranslationModelPreset?.apiKey.trim()) {
        setSelectedExcerptTranslation("");
        setSelectedExcerptError(
          lRef.current(
            "请先在设置中填写 AI 接口 API Key。",
            "Configure the AI API key in Settings first.",
          ),
        );
        setStatusMessage(
          lRef.current("缺少翻译接口 API Key", "Missing translation API key"),
        );

        if (openPreferencesOnMissingKey) {
          onOpenPreferences();
        }

        return;
      }

      if (!useMicrosoftFree && !selectionTranslationModelPreset?.model.trim()) {
        setSelectedExcerptTranslation("");
        setSelectedExcerptError(
          lRef.current(
            "请先在设置中填写模型名称。",
            "Configure the model name in Settings first.",
          ),
        );
        setStatusMessage(
          lRef.current("缺少翻译模型名称", "Missing translation model name"),
        );

        if (openPreferencesOnMissingKey) {
          onOpenPreferences();
        }

        return;
      }

      selectedExcerptAbortControllerRef.current?.abort();
      const abortController = new AbortController();
      selectedExcerptAbortControllerRef.current = abortController;
      const requestId = selectedExcerptRequestIdRef.current + 1;
      selectedExcerptRequestIdRef.current = requestId;
      selectionRequestKeyRef.current = selectionRequestKey;

      setSelectedExcerptTranslating(true);
      setSelectedExcerptError("");
      setStatusMessage(
        lRef.current(
          "正在翻译划词内容…",
          "Translating the selected excerpt...",
        ),
      );

      try {
        const chunks = splitSelectionForTranslation(selectedExcerpt.text);
        if (chunks.length > MAX_SELECTION_TRANSLATE_CHUNKS) {
          const maxChars = (MAX_SELECTION_TRANSLATE_CHUNKS * MAX_SELECTION_TRANSLATE_CHUNK_CHARS).toLocaleString();
          const message = lRef.current(
            `选区超过单次划词翻译上限（${selectedExcerpt.text.length.toLocaleString()} / ${maxChars} 字符），请缩小选区，或改用「全文翻译」/「提炼摘录」。`,
            `Selection exceeds the selection-translation cap (${selectedExcerpt.text.length.toLocaleString()} / ${maxChars} chars). Narrow the selection, or use Full Document Translation or Distill Excerpt instead.`,
          );
          setSelectedExcerptError(message);
          setStatusMessage(message);
          return;
        }
        const translatedParts: string[] = [];

        for (let index = 0; index < chunks.length; index += 1) {
          if (selectedExcerptRequestIdRef.current !== requestId || abortController.signal.aborted) {
            return;
          }
          if (chunks.length > 1) {
            setStatusMessage(
              lRef.current(
                `正在分段翻译划词内容（${index + 1}/${chunks.length}）…`,
                `Translating selected excerpt (${index + 1}/${chunks.length})...`,
              ),
            );
          }
          const part = (
            useMicrosoftFree
              ? await translateTextMicrosoftFree({
                  sourceLanguage: settings.translationSourceLanguage,
                  targetLanguage: settings.translationTargetLanguage,
                  text: chunks[index],
                  signal: abortController.signal,
                })
              : await translateTextOpenAICompatible({
                  baseUrl: selectionTranslationModelPreset!.baseUrl,
                  apiKey: selectionTranslationModelPreset!.apiKey.trim(),
                  model: selectionTranslationModelPreset!.model,
                  apiMode: selectionTranslationModelPreset!.apiMode,
                  maxOutputTokens: selectionTranslationModelPreset!.maxOutputTokens,
                  temperature: getModelRuntimeConfig(settings, "selectionTranslation")
                    .temperature,
                  reasoningEffort: getModelRuntimeConfig(
                    settings,
                    "selectionTranslation",
                  ).reasoningEffort,
                  sourceLanguage: settings.translationSourceLanguage,
                  targetLanguage: settings.translationTargetLanguage,
                  text: chunks[index],
                  requestsPerMinute: settings.translationRequestsPerMinute,
                  paperTitle: currentDocument?.title || undefined,
                  glossary: settings.translationGlossary || undefined,
                  styleRules: settings.translationStyleRules || undefined,
                  signal: abortController.signal,
                })
          ).trim();
          if (part) {
            translatedParts.push(part);
          }
        }

        const translatedText = translatedParts.join("\n\n").trim();

        if (selectedExcerptRequestIdRef.current !== requestId || abortController.signal.aborted) {
          return;
        }

        setSelectedExcerptTranslation(translatedText);

        if (!translatedText) {
          setSelectedExcerptError(
            lRef.current(
              "翻译结果为空，请稍后重试。",
              "The translation result was empty. Please try again later.",
            ),
          );
          setStatusMessage(
            lRef.current(
              "划词翻译结果为空",
              "Selected-text translation returned no content",
            ),
          );
          return;
        }

        setStatusMessage(
          lRef.current("划词翻译完成", "Selected-text translation complete"),
        );
      } catch (error) {
        if (selectedExcerptRequestIdRef.current !== requestId || abortController.signal.aborted) {
          return;
        }

        const message = sanitizeTranslationErrorMessage(
          error,
          lRef.current,
          "selection",
        );

        setSelectedExcerptTranslation("");
        setSelectedExcerptError(message);
        setStatusMessage(message);
      } finally {
        if (selectedExcerptAbortControllerRef.current === abortController) {
          selectedExcerptAbortControllerRef.current = null;
        }

        if (selectionRequestKeyRef.current === selectionRequestKey) {
          selectionRequestKeyRef.current = "";
        }

        if (selectedExcerptRequestIdRef.current === requestId) {
          setSelectedExcerptTranslating(false);
        }
      }
    },
    [
      onOpenPreferences,
      currentDocument?.title,
      selectedExcerpt,
      selectionTranslationModelPreset,
      setStatusMessage,
      settings,
      lRef,
    ],
  );

  const resetDocumentTranslationState = useCallback(() => {
    const activeTaskId = translationTaskIdRef.current;
    documentTranslationRequestIdRef.current += 1;
    restoreVerificationGenerationRef.current += 1;
    cancelPendingIdleVerification();
    writtenBlockIdsInGenerationRef.current.clear();
    restoredSessionSignatureRef.current = "";
    if (activeTaskId) {
      cancelActiveDocumentTranslation(activeTaskId);
    }
    documentTranslationAbortControllerRef.current?.abort();
    documentTranslationAbortControllerRef.current = null;
    translationPublishGateRef.current = null;
    if (activeTaskId) {
      removeBackgroundTask(activeTaskId);
    }
    abortSelectedExcerptTranslation();
    applyTranslationState({}, {});
    setBlockTranslationTargetLanguage("");
    setTranslating(false);
    setTranslationCancelling(false);
    setTranslationProgressCompleted(0);
    setTranslationProgressTotal(0);
    setSelectedExcerptTranslation("");
    setSelectedExcerptTranslating(false);
    setSelectedExcerptError("");
  }, [abortSelectedExcerptTranslation, applyTranslationState, cancelPendingIdleVerification]);

  const resetSelectedExcerptTranslationState = useCallback(() => {
    abortSelectedExcerptTranslation();
    setSelectedExcerptTranslation("");
    setSelectedExcerptTranslating(false);
    setSelectedExcerptError("");
  }, [abortSelectedExcerptTranslation]);

  return {
    applySelectedExcerptTranslation,
    blockTranslations,
    handleCancelDocumentTranslation,
    handleClearTranslations,
    handleRetranslateBlock,
    handleRetranslateBlocks,
    handleTranslateDocument,
    handleTranslateSelectedExcerpt,
    resetDocumentTranslationState,
    resetSelectedExcerptTranslationState,
    selectedExcerptError,
    selectedExcerptTranslation,
    selectedExcerptTranslating,
    translatedCount,
    translating,
    translationCancelling,
    translationProgressCompleted,
    translationProgressTotal,
  };
}
