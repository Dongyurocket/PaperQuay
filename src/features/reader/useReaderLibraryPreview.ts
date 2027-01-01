import { canUseOriginal } from './readerAttachments';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';

import {
  listLocalDirectoryFiles,
  readLocalTextFileIfExists,
  readMineruParseEdits,
} from '../../services/desktop';
import { updateLibraryPaper } from '../../services/library';
import { applyMineruBlockEdits, sanitizeMineruBlockEdits } from '../../services/parseEdits';
import {
  summarizeDocumentOpenAICompatible,
} from '../../services/summary';
import {
  HOME_TAB_ID,
} from '../../stores/useTabsStore';
import type {
  PaperSummary,
  PositionedMineruBlock,
  QaModelPreset,
  ReaderSettings,
  WorkspaceItem,
} from '../../types/reader';
import type {
  LiteraturePaperTaskKind,
  LiteraturePaperTaskState,
} from '../../types/library';
import { getFileNameFromPath } from '../../utils/text';
import { buildMineruCachePathCandidates } from '../../utils/mineruCache';
import { loadPaperHistory } from '../../utils/paperHistory';
import {
  flattenMineruPages,
  parseMineruPages,
} from '../../services/mineru';
import {
  resolveSummaryOutputLanguage,
  SUMMARY_PROMPT_VERSION,
} from '../../services/summarySource';
import {
  buildPaperSummarySourceKey,
  buildSummaryModelKey,
} from './documentReaderSummarySource';
import {
  buildLibraryPreviewSummaryRequest,
  hasExistingMineruOutput,
  loadReaderLibraryPreviewBlocks,
  readExistingMineruJson,
  readSavedPreviewSummary,
  writeMineruParseCache,
  writePreviewSummaryCache,
} from './readerLibraryPreview';
import { countTranslatedBlocks } from './readerTranslation';
import { readTranslationCache, subscribeTranslationCacheChanges } from './readerTranslationCache';
import { buildCachedTranslationTask } from '../literature/paperTaskProgress';
import { waitForPaneResizeEnd } from '../../ui/paneResizeSession';
import type {
  LibraryPreviewSyncPayload,
  ReaderDocumentTranslationSnapshot,
} from './documentReaderShared';
import {
  EMPTY_LIBRARY_PREVIEW_STATE,
  formatPaperSummaryForLibrary,
  getModelRuntimeConfig,
  textSignature,
  type LibraryPreviewLoadResult,
  type LibraryPreviewOutcome,
  type LibraryPreviewState,
  type MineruCacheManifest,
  type PreferencesSectionKey,
} from './readerShared';

type LocaleTextFn = <T,>(zh: T, en: T) => T;

function arePreviewOperationsEqual(
  left: LiteraturePaperTaskState | null | undefined,
  right: LiteraturePaperTaskState | null | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.kind === right.kind
    && left.status === right.status
    && left.message === right.message
    && left.completed === right.completed
    && left.total === right.total
  );
}

function areLibraryPreviewStatesShallowEqual(
  left: LibraryPreviewState | undefined,
  right: LibraryPreviewState,
): boolean {
  if (!left) return false;
  return (
    left.summary === right.summary
    && left.loading === right.loading
    && left.error === right.error
    && left.hasBlocks === right.hasBlocks
    && left.blockCount === right.blockCount
    && left.currentPdfName === right.currentPdfName
    && left.currentJsonName === right.currentJsonName
    && left.statusMessage === right.statusMessage
    && left.sourceKey === right.sourceKey
    && arePreviewOperationsEqual(left.operation, right.operation)
  );
}

type CreatePaperTaskState = (
  kind: LiteraturePaperTaskKind,
  status: LiteraturePaperTaskState['status'],
  message: string,
  completed?: number | null,
  total?: number | null,
) => LiteraturePaperTaskState;

export interface UseReaderLibraryPreviewOptions {
  activeTabId: string | null;
  allKnownItems: WorkspaceItem[];
  createPaperTaskState: CreatePaperTaskState;
  l: LocaleTextFn;
  selectedLibraryItem: WorkspaceItem | null;
  setError: (value: string) => void;
  setPreferencesOpen: (value: boolean) => void;
  setPreferredPreferencesSection: (value: PreferencesSectionKey | undefined) => void;
  setStatusMessage: (value: string) => void;
  settings: ReaderSettings;
  summaryModelPreset: QaModelPreset | null | undefined;
}

export interface UseReaderLibraryPreviewResult {
  findExistingMineruJson: (item: WorkspaceItem) => Promise<Awaited<ReturnType<typeof readExistingMineruJson>>>;
  generateLibraryPreview: (
    item: WorkspaceItem,
    force?: boolean,
    options?: { allowGenerate?: boolean },
  ) => Promise<LibraryPreviewOutcome>;
  handleLibraryPreviewSync: (payload: LibraryPreviewSyncPayload) => void;
  itemParseStatusMap: Record<string, boolean | undefined>;
  libraryPreviewStates: Record<string, LibraryPreviewState>;
  libraryTranslationSnapshots: Record<string, ReaderDocumentTranslationSnapshot>;
  loadLibraryPreviewBlocks: (item: WorkspaceItem) => Promise<LibraryPreviewLoadResult>;
  saveLibraryMineruParseCache: (options: {
    item: WorkspaceItem;
    pdfPath: string;
    sourceKind: MineruCacheManifest['sourceKind'];
    contentJsonText?: string | null;
    middleJsonText?: string | null;
    markdownText?: string | null;
    batchId?: string;
    dataId?: string;
    fileName?: string;
    zipEntries?: string[];
  }) => Promise<Awaited<ReturnType<typeof writeMineruParseCache>>>;
  setItemParseStatusMap: Dispatch<SetStateAction<Record<string, boolean | undefined>>>;
  setLibraryPreviewStates: Dispatch<SetStateAction<Record<string, LibraryPreviewState>>>;
  setLibraryTranslationSnapshots: Dispatch<SetStateAction<Record<string, ReaderDocumentTranslationSnapshot>>>;
  syncLibraryParsedState: (
    item: WorkspaceItem,
    jsonText: string,
    jsonPath: string,
    status: string,
  ) => {
    pages: ReturnType<typeof parseMineruPages>;
    blocks: ReturnType<typeof flattenMineruPages>;
  };
  updateLibraryPreviewOperation: (
    item: WorkspaceItem,
    operation: LiteraturePaperTaskState | null,
    patch?: Partial<Omit<LibraryPreviewState, 'operation'>>,
  ) => void;
}

export function useReaderLibraryPreview({
  activeTabId,
  allKnownItems,
  createPaperTaskState,
  l,
  selectedLibraryItem,
  setPreferencesOpen,
  setPreferredPreferencesSection,
  settings,
  summaryModelPreset,
}: UseReaderLibraryPreviewOptions): UseReaderLibraryPreviewResult {
  const libraryPreviewRequestIdRef = useRef<Record<string, number>>({});
  const liveItems = useRef(allKnownItems);
  useEffect(() => {
    const previous = liveItems.current;
    liveItems.current = allKnownItems;
    const byId = new Map(allKnownItems.map(item => [item.workspaceId, item]));
    for (const item of previous) {
      const next = byId.get(item.workspaceId);
      if (item.sourceRevision !== next?.sourceRevision || item.primaryAttachmentId !== next?.primaryAttachmentId ||
          item.sourcePaused !== next?.sourcePaused) {
        const requests = libraryPreviewRequestIdRef.current;
        requests[item.workspaceId] = (requests[item.workspaceId] ?? 0) + 1;
      }
    }
  }, [allKnownItems]);
  const savedNativeSummaryKeysRef = useRef<Set<string>>(new Set());

  const [libraryPreviewStates, setLibraryPreviewStates] = useState<
    Record<string, LibraryPreviewState>
  >({});
  const [itemParseStatusMap, setItemParseStatusMap] = useState<Record<string, boolean | undefined>>(
    {},
  );
  const [libraryTranslationSnapshots, setLibraryTranslationSnapshots] = useState<
    Record<string, ReaderDocumentTranslationSnapshot>
  >({});
  const libraryPreviewStatesRef = useRef(libraryPreviewStates);
  libraryPreviewStatesRef.current = libraryPreviewStates;
  const itemParseStatusMapRef = useRef(itemParseStatusMap);
  itemParseStatusMapRef.current = itemParseStatusMap;

  useEffect(() => subscribeTranslationCacheChanges((item, language, cleared) => {
    if (!cleared) return;
    const id = item.workspaceId;
    const live = liveItems.current.find(entry => entry.workspaceId === id);
    if (live && (live.sourceRevision ?? 0) !== (item.sourceRevision ?? 0)) return;
    setLibraryTranslationSnapshots(current => {
      if (current[id]?.targetLanguage !== language) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
    if (language !== settings.translationTargetLanguage) return;
    setLibraryPreviewStates(current => {
      if (current[id]?.operation?.kind !== 'translation') return current;
      return { ...current, [id]: { ...current[id], loading: false, operation: null, error: '', statusMessage: '' } };
    });
  }), [settings.translationTargetLanguage]);

  const notLoadedText = l('未加载', 'Not Loaded');
  const noPdfLoadedText = l('未加载 PDF', 'No PDF Loaded');
  const noJsonLoadedText = l('未加载 JSON', 'No JSON Loaded');

  const updateLibraryPreviewOperation = useCallback(
    (
      item: WorkspaceItem,
      operation: LiteraturePaperTaskState | null,
      patch: Partial<Omit<LibraryPreviewState, 'operation'>> = {},
    ) => {
      setLibraryPreviewStates((current) => ({
        ...current,
        [item.workspaceId]: {
          ...(current[item.workspaceId] ?? EMPTY_LIBRARY_PREVIEW_STATE),
          ...patch,
          operation,
        },
      }));
    },
    [],
  );

  const persistNativeLibraryOverview = useCallback(
    async (item: WorkspaceItem, summary: PaperSummary, sourceKey: string) => {
      if (item.source !== 'native-library') {
        return;
      }

      const summaryText = formatPaperSummaryForLibrary(summary);

      if (!summaryText) {
        return;
      }

      const liveItem = liveItems.current.find((entry) => entry.workspaceId === item.workspaceId);
      if (
        liveItem &&
        (liveItem.sourceRevision !== item.sourceRevision ||
          liveItem.primaryAttachmentId !== item.primaryAttachmentId ||
          !canUseOriginal(liveItem))
      ) {
        return;
      }

      const revisionTag = Number.isSafeInteger(item.sourceRevision) ? String(item.sourceRevision) : 'none';
      const saveKey = `${item.itemKey}::${revisionTag}::${sourceKey || 'overview'}::${textSignature(summaryText)}`;

      if (savedNativeSummaryKeysRef.current.has(saveKey)) {
        return;
      }

      const itemUpdatedAt = (item as WorkspaceItem & { updatedAt?: number }).updatedAt;
      savedNativeSummaryKeysRef.current.add(saveKey);
      let updatedPaper;
      try {
        updatedPaper = await updateLibraryPaper({
          paperId: item.itemKey,
          aiSummary: summaryText,
          ...(Number.isSafeInteger(item.sourceRevision)
            ? {
                sourceRevision: item.sourceRevision,
                expectedSourceRevision: item.sourceRevision,
              }
            : {}),
          ...(typeof itemUpdatedAt === 'number' && Number.isFinite(itemUpdatedAt)
            ? { expectedUpdatedAt: itemUpdatedAt }
            : {}),
        });
      } catch (error) {
        savedNativeSummaryKeysRef.current.delete(saveKey);
        throw error;
      }

      window.dispatchEvent(
        new CustomEvent('paperquay:native-summary-updated', {
          detail: {
            paperId: updatedPaper.id,
            aiSummary: updatedPaper.aiSummary,
          },
        }),
      );
    },
    [],
  );

  const handleLibraryPreviewSync = useCallback((payload: LibraryPreviewSyncPayload) => {
    if (payload.item.activeAttachmentId && !liveItems.current.some(item =>
      item.workspaceId === payload.item.workspaceId && item.sourceRevision === payload.item.sourceRevision &&
      item.primaryAttachmentId === payload.item.activeAttachmentId && canUseOriginal(item))) return;
    if (payload.summary) {
      void persistNativeLibraryOverview(
        payload.item,
        payload.summary,
        payload.sourceKey ?? 'overview',
      ).catch(() => undefined);
    }

    const workspaceId = payload.item.workspaceId;
    const existingState = libraryPreviewStatesRef.current[workspaceId];
    const hasSummary = Object.prototype.hasOwnProperty.call(payload, 'summary');
    const hasLoading = Object.prototype.hasOwnProperty.call(payload, 'loading');
    const hasError = Object.prototype.hasOwnProperty.call(payload, 'error');
    const hasOperation = Object.prototype.hasOwnProperty.call(payload, 'operation');

    const nextState: LibraryPreviewState = {
      summary: hasSummary ? payload.summary ?? null : existingState?.summary ?? null,
      loading: hasLoading ? Boolean(payload.loading) : false,
      error: hasError ? payload.error ?? '' : '',
      operation: hasOperation ? payload.operation ?? null : existingState?.operation ?? null,
      hasBlocks: payload.hasBlocks,
      blockCount: payload.blockCount,
      currentPdfName: payload.currentPdfName,
      currentJsonName: payload.currentJsonName,
      statusMessage: payload.statusMessage,
      sourceKey: payload.sourceKey,
    };

    const parseStatusChanged = itemParseStatusMapRef.current[workspaceId] !== payload.hasBlocks;
    const previewStateChanged = !areLibraryPreviewStatesShallowEqual(existingState, nextState);

    if (!parseStatusChanged && !previewStateChanged) {
      return;
    }

    if (payload.item.source === 'native-library' && payload.hasBlocks && parseStatusChanged) {
      window.dispatchEvent(
        new CustomEvent('paperquay:native-mineru-status-updated', {
          detail: {
            paperId: payload.item.itemKey,
            mineruParsed: true,
          },
        }),
      );
    }

    if (parseStatusChanged) {
      itemParseStatusMapRef.current = {
        ...itemParseStatusMapRef.current,
        [workspaceId]: payload.hasBlocks,
      };
      setItemParseStatusMap((current) =>
        current[workspaceId] === payload.hasBlocks
          ? current
          : {
              ...current,
              [workspaceId]: payload.hasBlocks,
            },
      );
    }

    if (previewStateChanged) {
      libraryPreviewStatesRef.current = {
        ...libraryPreviewStatesRef.current,
        [workspaceId]: nextState,
      };
      setLibraryPreviewStates((current) => {
        if (areLibraryPreviewStatesShallowEqual(current[workspaceId], nextState)) {
          return current;
        }
        return {
          ...current,
          [workspaceId]: nextState,
        };
      });
    }
  }, [persistNativeLibraryOverview]);

  const findExistingMineruJson = useCallback(
    async (item: WorkspaceItem) =>
      readExistingMineruJson(item, {
        autoLoadSiblingJson: settings.autoLoadSiblingJson,
        mineruCacheDir: settings.mineruCacheDir,
      }),
    [settings.autoLoadSiblingJson, settings.mineruCacheDir],
  );

  useEffect(() => {
    if (allKnownItems.length === 0) {
      setItemParseStatusMap({});
      return;
    }

    let cancelled = false;

    void (async () => {
      const nextEntries = await Promise.all(
        allKnownItems.map(async (item) => [
          item.workspaceId,
          canUseOriginal(item) && await hasExistingMineruOutput(item, {
            autoLoadSiblingJson: settings.autoLoadSiblingJson,
            mineruCacheDir: settings.mineruCacheDir,
          }),
        ] as const),
      );
      await waitForPaneResizeEnd();

      if (cancelled) {
        return;
      }

      setItemParseStatusMap((current) => {
        let changed = false;
        for (const [workspaceId, parsed] of nextEntries) {
          if (current[workspaceId] !== parsed) {
            changed = true;
            break;
          }
        }
        return changed ? { ...current, ...Object.fromEntries(nextEntries) } : current;
      });
    })();

    return () => {
      cancelled = true;
    };
  }, [allKnownItems, settings.autoLoadSiblingJson, settings.mineruCacheDir]);

  useEffect(() => {
    if (allKnownItems.length === 0 || !settings.mineruCacheDir.trim()) {
      return undefined;
    }

    let cancelled = false;

    void (async () => {
      const restoredEntries = (
        await Promise.all(
          allKnownItems.map(async (item) => {
            // Native library details load saved coverage for the selected paper.
            // Reader tabs restore their own translations against the current blocks.
            if (item.source === 'native-library' || !canUseOriginal(item)) return null;
            const cachedTranslation = await readTranslationCache({
              item,
              mineruCacheDir: settings.mineruCacheDir,
              targetLanguage: settings.translationTargetLanguage,
            }).catch(() => null);

            if (!cachedTranslation) {
              return null;
            }

            const count = countTranslatedBlocks(cachedTranslation.translations);

            if (count === 0) {
              return null;
            }

            return {
              item,
              count,
              translations: cachedTranslation.translations,
              sourceHashes: cachedTranslation.sourceHashes,
            };
          }),
        )
      ).filter((entry): entry is {
        item: WorkspaceItem;
        count: number;
        translations: ReaderDocumentTranslationSnapshot['translations'];
        sourceHashes: NonNullable<ReaderDocumentTranslationSnapshot['sourceHashes']>;
      } => Boolean(entry));

      await waitForPaneResizeEnd();
      if (cancelled || restoredEntries.length === 0) {
        return;
      }

      const restoredAt = Date.now();

      setLibraryTranslationSnapshots((current) => {
        let changed = false;
        const next = { ...current };

        for (const entry of restoredEntries) {
          const previousSnapshot = current[entry.item.workspaceId] ?? null;
          const previousCount =
            previousSnapshot?.targetLanguage === settings.translationTargetLanguage
              ? countTranslatedBlocks(previousSnapshot.translations)
              : 0;

          if (previousCount >= entry.count) {
            continue;
          }

          next[entry.item.workspaceId] = {
            targetLanguage: settings.translationTargetLanguage,
            translations: entry.translations,
            sourceHashes: entry.sourceHashes,
            updatedAt: restoredAt,
          };
          changed = true;
        }

        return changed ? next : current;
      });

      setLibraryPreviewStates((current) => {
        let changed = false;
        const next = { ...current };

        for (const entry of restoredEntries) {
          const previousState = current[entry.item.workspaceId] ?? EMPTY_LIBRARY_PREVIEW_STATE;

          if (previousState.operation?.status === 'running') {
            continue;
          }

          const cachedTask = buildCachedTranslationTask({ count: entry.count, l });

          next[entry.item.workspaceId] = {
            ...previousState,
            loading: false,
            error: '',
            operation: createPaperTaskState(
              'translation',
              cachedTask.status,
              cachedTask.message,
              cachedTask.completed,
              cachedTask.total,
            ),
            currentPdfName:
              previousState.currentPdfName ||
              (entry.item.localPdfPath ? getFileNameFromPath(entry.item.localPdfPath) : noPdfLoadedText),
            currentJsonName: previousState.currentJsonName || notLoadedText,
            statusMessage: previousState.statusMessage || cachedTask.message,
          };
          changed = true;
        }

        return changed ? next : current;
      });
    })();

    return () => {
      cancelled = true;
    };
  }, [
    allKnownItems,
    createPaperTaskState,
    l,
    noPdfLoadedText,
    notLoadedText,
    settings.mineruCacheDir,
    settings.translationTargetLanguage,
  ]);

  const saveLibraryMineruParseCache = useCallback(
    async (options: {
      item: WorkspaceItem;
      pdfPath: string;
      sourceKind: MineruCacheManifest['sourceKind'];
      contentJsonText?: string | null;
      middleJsonText?: string | null;
      markdownText?: string | null;
      batchId?: string;
      dataId?: string;
      fileName?: string;
      zipEntries?: string[];
      modelVersion?: MineruCacheManifest['modelVersion'];
      language?: string;
      usedOcr?: boolean;
      mineruBackend?: string;
      mineruOcrEnable?: boolean;
      mineruVersion?: string;
      qualitySummary?: MineruCacheManifest['qualitySummary'];
    }) =>
      writeMineruParseCache({
        ...options,
        mineruCacheDir: settings.mineruCacheDir,
      }),
    [settings.mineruCacheDir],
  );

  const syncLibraryParsedState = useCallback(
    (
      item: WorkspaceItem,
      jsonText: string,
      jsonPath: string,
      status: string,
    ) => {
      const pages = parseMineruPages(jsonText);
      const blocks = flattenMineruPages(pages);
      const currentJsonName = getFileNameFromPath(jsonPath);
      const currentPdfName = item.localPdfPath
        ? getFileNameFromPath(item.localPdfPath)
        : noPdfLoadedText;

      setItemParseStatusMap((current) => ({
        ...current,
        [item.workspaceId]: true,
      }));
      setLibraryPreviewStates((current) => {
        const previousState = current[item.workspaceId] ?? EMPTY_LIBRARY_PREVIEW_STATE;

        return {
          ...current,
          [item.workspaceId]: {
            ...previousState,
            loading: false,
            error: '',
            hasBlocks: blocks.length > 0,
            blockCount: blocks.length,
            currentPdfName,
            currentJsonName,
            statusMessage: status,
            sourceKey:
              previousState.sourceKey || `${item.workspaceId}::${currentJsonName}::${blocks.length}`,
          },
        };
      });

      return {
        pages,
        blocks,
      };
    },
    [noPdfLoadedText],
  );

  const loadLibraryPreviewBlocks = useCallback(
    async (item: WorkspaceItem): Promise<LibraryPreviewLoadResult> => {
      const result = await loadReaderLibraryPreviewBlocks({
        item,
        settings,
        l,
        noJsonLoadedText,
        noPdfLoadedText,
        notLoadedText,
      });
      const jsonPath = result.jsonPath?.trim() ?? '';

      if (!jsonPath || result.blocks.length === 0) {
        return result;
      }

      try {
        const separatorIndex = Math.max(jsonPath.lastIndexOf('/'), jsonPath.lastIndexOf('\\'));
        const parsePath = separatorIndex > 0 ? jsonPath.slice(0, separatorIndex) : jsonPath;
        const file = await readMineruParseEdits(parsePath);
        const { edits } = sanitizeMineruBlockEdits(file.blocks);

        if (Object.keys(edits).length === 0) {
          return result;
        }

        const applied = applyMineruBlockEdits(result.blocks, edits);

        return applied.appliedCount > 0 ? { ...result, blocks: applied.blocks } : result;
      } catch {
        return result;
      }
    },
    [l, noJsonLoadedText, noPdfLoadedText, notLoadedText, settings],
  );

  const resolveLibraryPreviewSummaryRequest = useCallback(
    async (
      item: WorkspaceItem,
      blocks: PositionedMineruBlock[],
    ) =>
      buildLibraryPreviewSummaryRequest({
        item,
        blocks,
        settings,
        l,
        modelKey: buildSummaryModelKey(summaryModelPreset),
      }),
    [l, settings, summaryModelPreset],
  );

  const tryLoadSavedPreviewSummary = useCallback(
    async (item: WorkspaceItem, sourceKey: string, legacySourceKeys: string[] = []) =>
      readSavedPreviewSummary({
        item,
        mineruCacheDir: settings.mineruCacheDir,
        sourceKey,
        legacySourceKeys,
      }),
    [settings.mineruCacheDir],
  );

  const savePreviewSummary = useCallback(
    async (
      item: WorkspaceItem,
      sourceKey: string,
      summary: PaperSummary,
    ) =>
      writePreviewSummaryCache({
        item,
        mineruCacheDir: settings.mineruCacheDir,
        sourceKey,
        summary,
      }),
    [settings.mineruCacheDir],
  );

  /**
   * 仅通过轻量元数据与磁盘已缓存概览文件探测概览（不读取 20,000 块 JSON、不构建 summaryBlockInputs），
   * 专供文库单击选中（allowGenerate: false）零卡顿快路径使用。
   */
  const tryLoadCachedSummaryWithoutBlocks = useCallback(
    async (
      item: WorkspaceItem,
      hintSourceKeys: string[],
    ): Promise<{ summary: PaperSummary; matchedSourceKey: string } | null> => {
      const summaryLanguage = resolveSummaryOutputLanguage(settings);
      const modelKey = buildSummaryModelKey(summaryModelPreset);
      const candidateKeys = new Set<string>();
      for (const hint of hintSourceKeys) {
        if (hint.trim()) {
          candidateKeys.add(hint.trim());
        }
      }
      if (settings.summarySourceMode === 'pdf-text' && item.localPdfPath?.trim()) {
        const pdfKey = buildPaperSummarySourceKey({
          item,
          promptVersion: SUMMARY_PROMPT_VERSION,
          summaryLanguage,
          summarySourceMode: 'pdf-text',
          pdfSignature: `local:${item.localPdfPath.trim()}`,
          modelKey,
        });
        if (pdfKey) {
          candidateKeys.add(pdfKey);
        }
      }

      const keyList = Array.from(candidateKeys);
      const primaryKey = keyList[0] ?? `${item.itemKey || item.workspaceId}::preview`;
      const directHit = await tryLoadSavedPreviewSummary(
        item,
        primaryKey,
        keyList.slice(1),
      ).catch(() => null);
      if (directHit) {
        return directHit;
      }

      const cacheDir = settings.mineruCacheDir.trim();
      if (!cacheDir) {
        return null;
      }

      const expectedMode = settings.summarySourceMode === 'pdf-text' ? 'pdf-text' : 'mineru-markdown';
      const expectedModelSuffix = modelKey ? `::model:${modelKey}` : '';
      const validPrefixes = [item.itemKey?.trim(), item.workspaceId?.trim()].filter(Boolean) as string[];

      for (const cachePaths of buildMineruCachePathCandidates(cacheDir, item)) {
        const files = await listLocalDirectoryFiles(cachePaths.summariesDir, 'json').catch(() => []);
        if (!files || files.length === 0) {
          continue;
        }
        const sorted = [...files].sort((left, right) => (right.modifiedAtMs ?? 0) - (left.modifiedAtMs ?? 0));
        for (const entry of sorted) {
          try {
            const raw = await readLocalTextFileIfExists(entry.path);
            if (!raw) continue;
            const parsed = JSON.parse(raw) as { sourceKey?: unknown; summary?: unknown } | null;
            if (!parsed || typeof parsed !== 'object' || !parsed.summary || typeof parsed.sourceKey !== 'string') {
              continue;
            }
            const key = parsed.sourceKey.trim();
            if (!key) continue;
            const matchesItem = validPrefixes.some((prefix) => key.startsWith(`${prefix}::`));
            const matchesMeta =
              key.includes(`::${SUMMARY_PROMPT_VERSION}::${summaryLanguage}::${expectedMode}::`)
              && (!expectedModelSuffix || key.endsWith(expectedModelSuffix));
            if (matchesItem && matchesMeta) {
              return { summary: parsed.summary as PaperSummary, matchedSourceKey: key };
            }
          } catch {
            continue;
          }
        }
      }

      return null;
    },
    [settings, summaryModelPreset, tryLoadSavedPreviewSummary],
  );

  const generateLibraryPreview = useCallback(
    async (
      item: WorkspaceItem,
      force = false,
      options?: {
        allowGenerate?: boolean;
      },
    ): Promise<LibraryPreviewOutcome> => {
      if (!canUseOriginal(item)) return 'skipped';
      const allowGenerate = options?.allowGenerate ?? true;
      const cachedState = libraryPreviewStates[item.workspaceId];

      if (!force && cachedState) {
        if (cachedState.loading || cachedState.summary) {
          return 'loaded';
        }

        if (cachedState.hasBlocks && !allowGenerate) {
          setLibraryPreviewStates((current) => ({
            ...current,
            [item.workspaceId]: {
              ...cachedState,
              loading: false,
              error: '',
              statusMessage:
                cachedState.statusMessage ||
                l(
                  '结构化内容已就绪，可以手动生成概览。',
                  'Structured content is ready. You can generate the overview manually.',
                ),
            },
          }));
          return 'loaded';
        }
      }

      const requestId = (libraryPreviewRequestIdRef.current[item.workspaceId] ?? 0) + 1;
      libraryPreviewRequestIdRef.current[item.workspaceId] = requestId;

      // 文库被动预览（allowGenerate: false）：严禁全量读取/展平 20,000 块或构建 summaryBlockInputs，
      // 仅检查阅读历史、轻量磁盘概览缓存与 O(1) MinerU 存在性 stat。
      if (!allowGenerate) {
        try {
          const pdfName = item.localPdfPath ? getFileNameFromPath(item.localPdfPath) : noPdfLoadedText;
          const history = !item.sourceRevision ? loadPaperHistory(item.workspaceId) : null;
          const knownParsed = itemParseStatusMapRef.current[item.workspaceId];
          const hasMineruOutput = typeof knownParsed === 'boolean'
            ? knownParsed
            : await hasExistingMineruOutput(item, {
                autoLoadSiblingJson: settings.autoLoadSiblingJson,
                mineruCacheDir: settings.mineruCacheDir,
              }).catch(() => false);

          if (libraryPreviewRequestIdRef.current[item.workspaceId] !== requestId) {
            return 'skipped';
          }

          const currentJsonName =
            cachedState?.currentJsonName
            || (history?.lastMineruPath ? getFileNameFromPath(history.lastMineruPath) : '')
            || (hasMineruOutput ? 'content_list_v2.json' : (settings.autoLoadSiblingJson ? notLoadedText : noJsonLoadedText));

          if (!force && history?.paperSummary) {
            const sourceKey = history.paperSummarySourceKey || cachedState?.sourceKey || '';
            setLibraryPreviewStates((current) => ({
              ...current,
              [item.workspaceId]: {
                summary: history.paperSummary,
                loading: false,
                error: '',
                operation: current[item.workspaceId]?.operation ?? null,
                hasBlocks: hasMineruOutput || Boolean(history.lastMineruPath) || Boolean(cachedState?.hasBlocks),
                blockCount: current[item.workspaceId]?.blockCount ?? 0,
                currentPdfName: pdfName,
                currentJsonName,
                statusMessage: l('已从阅读历史恢复概览', 'Overview restored from reading history'),
                sourceKey,
              },
            }));
            void persistNativeLibraryOverview(item, history.paperSummary, sourceKey).catch(() => undefined);
            return 'loaded';
          }

          const cachedSummaryResult = force
            ? null
            : await tryLoadCachedSummaryWithoutBlocks(item, [
                history?.paperSummarySourceKey ?? '',
                cachedState?.sourceKey ?? '',
              ]);

          if (libraryPreviewRequestIdRef.current[item.workspaceId] !== requestId) {
            return 'skipped';
          }

          if (cachedSummaryResult?.summary) {
            const matchedKey = cachedSummaryResult.matchedSourceKey || cachedState?.sourceKey || '';
            setLibraryPreviewStates((current) => ({
              ...current,
              [item.workspaceId]: {
                summary: cachedSummaryResult.summary,
                loading: false,
                error: '',
                operation: current[item.workspaceId]?.operation ?? null,
                hasBlocks: hasMineruOutput || Boolean(cachedState?.hasBlocks),
                blockCount: current[item.workspaceId]?.blockCount ?? 0,
                currentPdfName: pdfName,
                currentJsonName,
                statusMessage: l('已加载缓存概览', 'Loaded the cached overview'),
                sourceKey: matchedKey,
              },
            }));
            void persistNativeLibraryOverview(item, cachedSummaryResult.summary, matchedKey).catch(() => undefined);
            return 'loaded';
          }

          setLibraryPreviewStates((current) => ({
            ...current,
            [item.workspaceId]: {
              summary: null,
              loading: false,
              error: '',
              operation: current[item.workspaceId]?.operation ?? null,
              hasBlocks: hasMineruOutput,
              blockCount: current[item.workspaceId]?.blockCount ?? 0,
              currentPdfName: pdfName,
              currentJsonName,
              statusMessage: hasMineruOutput
                ? l(
                    '结构化内容已就绪，可以手动生成概览。',
                    'Structured content is ready. You can generate the overview manually.',
                  )
                : l(
                    '尚未检测到结构化结果，请手动选择 JSON 或执行 MinerU 解析。',
                    'No structured result detected yet. Choose a JSON file or run MinerU parsing.',
                  ),
              sourceKey: current[item.workspaceId]?.sourceKey ?? '',
            },
          }));
          return 'skipped';
        } catch {
          return 'skipped';
        }
      }

      setLibraryPreviewStates((current) => ({
        ...current,
        [item.workspaceId]: {
          summary: force ? null : current[item.workspaceId]?.summary ?? null,
          loading: true,
          error: '',
          operation: allowGenerate
            ? createPaperTaskState(
                'overview',
                'running',
                l(
                  '正在整理预览内容并生成 AI 概览...',
                  'Preparing the preview and generating the AI overview...',
                ),
                15,
                100,
              )
            : current[item.workspaceId]?.operation ?? null,
          hasBlocks: current[item.workspaceId]?.hasBlocks ?? false,
          blockCount: current[item.workspaceId]?.blockCount ?? 0,
          currentPdfName: item.localPdfPath ? getFileNameFromPath(item.localPdfPath) : noPdfLoadedText,
          currentJsonName: current[item.workspaceId]?.currentJsonName ?? notLoadedText,
          statusMessage: l(
            '正在整理预览内容并生成 AI 概览...',
            'Preparing the preview and generating the AI overview...',
          ),
          sourceKey: current[item.workspaceId]?.sourceKey ?? '',
        },
      }));

      try {
        const previewContext = await loadLibraryPreviewBlocks(item);
        const summaryRequest = await resolveLibraryPreviewSummaryRequest(item, previewContext.blocks);
        const {
          summaryInputs,
          sourceKey,
          legacySourceKeys,
          documentText,
          errorMessage,
        } = summaryRequest;
        const historySummary =
          !item.sourceRevision && loadPaperHistory(item.workspaceId)?.paperSummarySourceKey === sourceKey
            ? loadPaperHistory(item.workspaceId)?.paperSummary ?? null
            : null;
        const cachedSummaryResult = force
          ? null
          : await tryLoadSavedPreviewSummary(item, sourceKey, legacySourceKeys);
        const cachedSummary = cachedSummaryResult?.summary ?? null;

        if (libraryPreviewRequestIdRef.current[item.workspaceId] !== requestId) {
          return 'skipped';
        }

        if (errorMessage && !documentText.trim() && summaryInputs.length === 0) {
          setLibraryPreviewStates((current) => ({
            ...current,
            [item.workspaceId]: {
              summary: null,
              loading: false,
              error: '',
              operation: allowGenerate
                ? createPaperTaskState('overview', 'error', errorMessage, 100, 100)
                : current[item.workspaceId]?.operation ?? null,
              hasBlocks: false,
              blockCount: 0,
              currentPdfName: previewContext.currentPdfName,
              currentJsonName: previewContext.currentJsonName,
              statusMessage: errorMessage,
              sourceKey,
            },
          }));
          return 'skipped';
        }

        if (!force && historySummary) {
          setLibraryPreviewStates((current) => ({
            ...current,
            [item.workspaceId]: {
              summary: historySummary,
              loading: false,
              error: '',
              operation: allowGenerate
                ? createPaperTaskState(
                    'overview',
                    'success',
                    l('已从阅读历史恢复概览', 'Overview restored from reading history'),
                    100,
                    100,
                  )
                : current[item.workspaceId]?.operation ?? null,
              hasBlocks: Boolean(documentText.trim()) || previewContext.blocks.length > 0,
              blockCount: previewContext.blocks.length,
              currentPdfName: previewContext.currentPdfName,
              currentJsonName: previewContext.currentJsonName,
              statusMessage: l('已从阅读历史恢复概览', 'Overview restored from reading history'),
              sourceKey,
            },
          }));
          void persistNativeLibraryOverview(item, historySummary, sourceKey).catch(() => undefined);
          return 'loaded';
        }

        if (!force && cachedSummary) {
          setLibraryPreviewStates((current) => ({
            ...current,
            [item.workspaceId]: {
              summary: cachedSummary,
              loading: false,
              error: '',
              operation: allowGenerate
                ? createPaperTaskState(
                    'overview',
                    'success',
                    l('已加载缓存概览', 'Loaded the cached overview'),
                    100,
                    100,
                  )
                : current[item.workspaceId]?.operation ?? null,
              hasBlocks: Boolean(documentText.trim()) || previewContext.blocks.length > 0,
              blockCount: previewContext.blocks.length,
              currentPdfName: previewContext.currentPdfName,
              currentJsonName: previewContext.currentJsonName,
              statusMessage: l('已加载缓存概览', 'Loaded the cached overview'),
              sourceKey,
            },
          }));
          void persistNativeLibraryOverview(item, cachedSummary, sourceKey).catch(() => undefined);

          if (
            cachedSummaryResult &&
            cachedSummaryResult.matchedSourceKey !== sourceKey &&
            sourceKey.trim()
          ) {
            void savePreviewSummary(item, sourceKey, cachedSummary).catch(() => undefined);
          }

          return 'loaded';
        }

        if (!force && cachedState?.summary && cachedState.sourceKey === sourceKey) {
          setLibraryPreviewStates((current) => ({
            ...current,
            [item.workspaceId]: {
              ...cachedState,
              loading: false,
              operation: allowGenerate
                ? createPaperTaskState(
                    'overview',
                    'success',
                    l('已加载当前概览', 'Loaded the current overview'),
                    100,
                    100,
                  )
                : cachedState.operation ?? null,
            },
          }));
          return 'loaded';
        }

        if (!allowGenerate) {
          setLibraryPreviewStates((current) => ({
            ...current,
            [item.workspaceId]: {
              summary: null,
              loading: false,
              error: '',
              operation: current[item.workspaceId]?.operation ?? null,
              hasBlocks: Boolean(documentText.trim()) || previewContext.blocks.length > 0,
              blockCount: previewContext.blocks.length,
              currentPdfName: previewContext.currentPdfName,
              currentJsonName: previewContext.currentJsonName,
              statusMessage: previewContext.blocks.length > 0
                ? l(
                    '结构化内容已就绪，可以手动生成概览。',
                    'Structured content is ready. You can generate the overview manually.',
                  )
                : previewContext.statusMessage,
              sourceKey,
            },
          }));
          return 'skipped';
        }

        if (!summaryModelPreset || !summaryModelPreset.apiKey.trim() || !summaryModelPreset.baseUrl.trim()) {
          setLibraryPreviewStates((current) => ({
            ...current,
            [item.workspaceId]: {
              summary: null,
              loading: false,
              error: '',
              operation: createPaperTaskState(
                'overview',
                'error',
                l(
                  '概览模型尚未配置完成，请检查 Base URL、模型名称和 API Key。',
                  'The overview model is not configured yet. Check the Base URL, model name, and API key.',
                ),
                100,
                100,
              ),
              hasBlocks: Boolean(documentText.trim()) || previewContext.blocks.length > 0,
              blockCount: previewContext.blocks.length,
              currentPdfName: previewContext.currentPdfName,
              currentJsonName: previewContext.currentJsonName,
              statusMessage: l(
                '概览模型尚未配置完成，请检查 Base URL、模型名称和 API Key。',
                'The overview model is not configured yet. Check the Base URL, model name, and API key.',
              ),
              sourceKey,
            },
          }));
          setPreferredPreferencesSection('models');
          setPreferencesOpen(true);
          return 'skipped';
        }

        setLibraryPreviewStates((current) => ({
          ...current,
          [item.workspaceId]: {
            ...(current[item.workspaceId] ?? EMPTY_LIBRARY_PREVIEW_STATE),
            operation: createPaperTaskState(
              'overview',
              'running',
              l('正在调用概览模型生成结构化结果...', 'Calling the overview model for a structured result...'),
              55,
              100,
            ),
            statusMessage: l('正在调用概览模型生成结构化结果...', 'Calling the overview model for a structured result...'),
          },
        }));

        const summary = await summarizeDocumentOpenAICompatible({
          baseUrl: summaryModelPreset.baseUrl,
          apiKey: summaryModelPreset.apiKey.trim(),
          model: summaryModelPreset.model,
          apiMode: summaryModelPreset.apiMode,
          contextWindow: summaryModelPreset.contextWindow,
          maxOutputTokens: summaryModelPreset.maxOutputTokens,
          temperature: getModelRuntimeConfig(settings, 'summary').temperature,
          reasoningEffort: getModelRuntimeConfig(settings, 'summary').reasoningEffort,
          additionalInstructions: settings.summaryAdditionalInstructions || undefined,
          title: item.title,
          authors: item.creators || undefined,
          year: item.year || undefined,
          outputLanguage: resolveSummaryOutputLanguage(settings),
          blocks: summaryInputs,
          documentText,
        });

        if (libraryPreviewRequestIdRef.current[item.workspaceId] !== requestId) {
          return 'skipped';
        }

        await savePreviewSummary(item, sourceKey, summary).catch(() => undefined);

        setLibraryPreviewStates((current) => ({
          ...current,
          [item.workspaceId]: {
            summary,
            loading: false,
            error: '',
            operation: createPaperTaskState(
              'overview',
              'success',
              l('AI 概览已生成', 'AI overview generated'),
              100,
              100,
            ),
            hasBlocks: Boolean(documentText.trim()) || previewContext.blocks.length > 0,
            blockCount: previewContext.blocks.length,
            currentPdfName: previewContext.currentPdfName,
            currentJsonName: previewContext.currentJsonName,
            statusMessage: l('AI 概览已生成', 'AI overview generated'),
            sourceKey,
          },
        }));
        void persistNativeLibraryOverview(item, summary, sourceKey).catch(() => undefined);
        return 'generated';
      } catch (nextError) {
        if (libraryPreviewRequestIdRef.current[item.workspaceId] !== requestId) {
          return 'skipped';
        }

        setLibraryPreviewStates((current) => ({
          ...current,
          [item.workspaceId]: {
            summary: null,
            loading: false,
            error:
              nextError instanceof Error
                ? nextError.message
                : l('生成预览概览失败', 'Failed to generate the preview overview'),
            operation: createPaperTaskState(
              'overview',
              'error',
              nextError instanceof Error
                ? nextError.message
                : l('生成预览概览失败', 'Failed to generate the preview overview'),
              100,
              100,
            ),
            hasBlocks: libraryPreviewStates[item.workspaceId]?.hasBlocks ?? false,
            blockCount: libraryPreviewStates[item.workspaceId]?.blockCount ?? 0,
            currentPdfName:
              libraryPreviewStates[item.workspaceId]?.currentPdfName ??
              (item.localPdfPath ? getFileNameFromPath(item.localPdfPath) : noPdfLoadedText),
            currentJsonName: libraryPreviewStates[item.workspaceId]?.currentJsonName ?? notLoadedText,
            statusMessage: l('生成预览概览失败', 'Failed to generate the preview overview'),
            sourceKey: libraryPreviewStates[item.workspaceId]?.sourceKey ?? '',
          },
        }));
        return 'failed';
      }
    },
    [
      createPaperTaskState,
      l,
      libraryPreviewStates,
      loadLibraryPreviewBlocks,
      noJsonLoadedText,
      noPdfLoadedText,
      notLoadedText,
      persistNativeLibraryOverview,
      resolveLibraryPreviewSummaryRequest,
      savePreviewSummary,
      setPreferencesOpen,
      setPreferredPreferencesSection,
      settings,
      summaryModelPreset,
      tryLoadCachedSummaryWithoutBlocks,
      tryLoadSavedPreviewSummary,
    ],
  );

  const generateLibraryPreviewRef = useRef(generateLibraryPreview);

  useEffect(() => {
    generateLibraryPreviewRef.current = generateLibraryPreview;
  }, [generateLibraryPreview]);

  useEffect(() => {
    if (activeTabId !== HOME_TAB_ID || !selectedLibraryItem || !canUseOriginal(selectedLibraryItem)) {
      return;
    }

    void generateLibraryPreviewRef.current(selectedLibraryItem, false, { allowGenerate: false });
  }, [activeTabId, selectedLibraryItem]);

  return {
    findExistingMineruJson,
    generateLibraryPreview,
    handleLibraryPreviewSync,
    itemParseStatusMap,
    libraryPreviewStates,
    libraryTranslationSnapshots,
    loadLibraryPreviewBlocks,
    saveLibraryMineruParseCache,
    setItemParseStatusMap,
    setLibraryPreviewStates,
    setLibraryTranslationSnapshots,
    syncLibraryParsedState,
    updateLibraryPreviewOperation,
  };
}
