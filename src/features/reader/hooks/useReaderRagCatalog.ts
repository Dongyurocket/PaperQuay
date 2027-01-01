import { EXTERNAL_LIBRARY_WRITE_EVENT, EXTERNAL_RAG_WRITE_EVENT } from '../../../services/externalWrite';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { localPathsExist, repairMineruCacheImages } from '../../../services/desktop';
import { ragCompactStorage, ragStorageStats } from '../../../services/rag';
import { buildMineruCachePathCandidates } from '../../../utils/mineruCache';
import { formatFileSize } from '../../../utils/files';
import { getLibraryPaper, listAllLibraryPapers } from '../../../services/library';
import type { LiteraturePaper } from '../../../types/library';
import type { RagStorageStats, WorkspaceItem } from '../../../types/reader';
import { mineruOutputPathCandidatesForPaper } from '../../literature/literatureLibraryUtils';
import {
  LIBRARY_PAPERS_DELETED_EVENT,
  LIBRARY_PAPERS_IMPORTED_EVENT,
  LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT,
  NATIVE_PAPER_UPDATED_EVENT,
} from '../../literature/libraryEvents';
import { useReaderRagIndexActions } from '../useReaderRagIndexActions';
import { createNativeLibraryWorkspaceItem } from '../readerShared';
import type { useReaderFeedbackState } from './useReaderToastFeedback';
import type { useReaderLibraryPreview } from '../useReaderLibraryPreview';
import type { LibrarySettings } from '../../../types/library';
import type { ReaderSettings } from '../../../types/reader';

const NATIVE_MINERU_STATUS_UPDATED_EVENT = 'paperquay:native-mineru-status-updated';
function resolvePaperSqlMineruStatus(
  paper: LiteraturePaper,
): 'parsed' | 'missing' | 'unknown' | null {
  const status = (paper as LiteraturePaper & { mineruStatus?: unknown }).mineruStatus;
  if (status === 'parsed' || status === 'available') return 'parsed';
  if (status === 'missing') return 'missing';
  if (status === 'unknown') return 'unknown';
  return null;
}

type RagCatalogOptions = {
  preferencesOpen: boolean;
  configHydrated: boolean;
  librarySettings: LibrarySettings | null;
  settings: ReaderSettings;
  l: <T>(zh: T, en: T) => T;
  standaloneItems: WorkspaceItem[];
  allKnownItems: WorkspaceItem[];
  itemParseStatusMap: ReturnType<typeof useReaderLibraryPreview>['itemParseStatusMap'];
  embeddingApiKey: string;
  findExistingMineruJson: ReturnType<typeof useReaderLibraryPreview>['findExistingMineruJson'];
} & Pick<ReturnType<typeof useReaderFeedbackState>, 'setStatusMessage' | 'setError'>;

export function useReaderRagCatalog(options: RagCatalogOptions) {
  const {
    preferencesOpen, configHydrated, librarySettings, settings, setStatusMessage, l, setError,
    standaloneItems, allKnownItems, itemParseStatusMap, embeddingApiKey, findExistingMineruJson,
  } = options;
  const [libraryPaperStatuses, setLibraryPaperStatuses] = useState<Record<string, { mineruParsed?: boolean }>>({});
  const [ragLibraryItems, setRagLibraryItems] = useState<WorkspaceItem[]>([]);
  const [ragLibraryMineruParsed, setRagLibraryMineruParsed] =
    useState<Record<string, boolean | undefined>>({});
  const [ragLibraryRefreshVersion, setRagLibraryRefreshVersion] = useState(0);
  const ragLibraryDirtyRef = useRef(true);
  const ragLibraryGenerationRef = useRef(0);
  const preferencesOpenRef = useRef(preferencesOpen);
  preferencesOpenRef.current = preferencesOpen;
  const repairingMineruImagesRef = useRef(false);
  const [ragStorageInfo, setRagStorageInfo] = useState<RagStorageStats | null>(null);
  const [ragCompacting, setRagCompacting] = useState(false);
  // S4：订阅文库导入、文献变更、MinerU 状态更新及外部 library/rag 写入，触发置脏刷新。
  useEffect(() => {
    let debounceTimer: number | undefined;
    const scheduleDirtyRefresh = () => {
      ragLibraryDirtyRef.current = true;
      if (!preferencesOpenRef.current) {
        return;
      }
      window.clearTimeout(debounceTimer);
      debounceTimer = window.setTimeout(() => {
        setRagLibraryRefreshVersion((version) => version + 1);
      }, 250);
    };

    const handleNativeMineruStatusUpdated = (event: Event) => {
      const detail = (event as CustomEvent<{ paperId?: string; mineruParsed?: boolean }>).detail;
      if (detail?.paperId && typeof detail.mineruParsed === 'boolean') {
        const workspaceId = `native-library:${detail.paperId}`;
        setRagLibraryMineruParsed((current) =>
          current[workspaceId] === detail.mineruParsed
            ? current
            : { ...current, [workspaceId]: detail.mineruParsed },
        );
      }
      scheduleDirtyRefresh();
    };

    window.addEventListener(LIBRARY_PAPERS_IMPORTED_EVENT, scheduleDirtyRefresh);
    window.addEventListener(NATIVE_PAPER_UPDATED_EVENT, scheduleDirtyRefresh);
    window.addEventListener(LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT, scheduleDirtyRefresh);
    window.addEventListener(LIBRARY_PAPERS_DELETED_EVENT, scheduleDirtyRefresh);
    window.addEventListener(EXTERNAL_LIBRARY_WRITE_EVENT, scheduleDirtyRefresh);
    window.addEventListener(EXTERNAL_RAG_WRITE_EVENT, scheduleDirtyRefresh);
    window.addEventListener(NATIVE_MINERU_STATUS_UPDATED_EVENT, handleNativeMineruStatusUpdated);

    return () => {
      window.clearTimeout(debounceTimer);
      window.removeEventListener(LIBRARY_PAPERS_IMPORTED_EVENT, scheduleDirtyRefresh);
      window.removeEventListener(NATIVE_PAPER_UPDATED_EVENT, scheduleDirtyRefresh);
      window.removeEventListener(LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT, scheduleDirtyRefresh);
      window.removeEventListener(LIBRARY_PAPERS_DELETED_EVENT, scheduleDirtyRefresh);
      window.removeEventListener(EXTERNAL_LIBRARY_WRITE_EVENT, scheduleDirtyRefresh);
      window.removeEventListener(EXTERNAL_RAG_WRITE_EVENT, scheduleDirtyRefresh);
      window.removeEventListener(NATIVE_MINERU_STATUS_UPDATED_EVENT, handleNativeMineruStatusUpdated);
    };
  }, []);

  useEffect(() => {
    if (!preferencesOpen || !configHydrated) {
      return undefined;
    }

    const generation = ++ragLibraryGenerationRef.current;
    ragLibraryDirtyRef.current = false;
    let cancelled = false;
    const isStale = () => cancelled || generation !== ragLibraryGenerationRef.current;

    void (async () => {
      try {
        const papers = await listAllLibraryPapers({
          sortBy: 'updatedAt',
          sortDirection: 'desc',
        });
        const entries = papers
          .map((paper) => ({
            paper,
            item: createNativeLibraryWorkspaceItem(paper, librarySettings?.storageDir),
          }))
          .filter((entry): entry is { paper: LiteraturePaper; item: WorkspaceItem } =>
            Boolean(entry.item),
          );

        if (isStale()) return;
        setRagLibraryItems(entries.map((entry) => entry.item));

        const parsed: Record<string, boolean | undefined> = {};
        const unknownEntries: Array<{ paper: LiteraturePaper; item: WorkspaceItem }> = [];

        for (const entry of entries) {
          const sqlStatus = resolvePaperSqlMineruStatus(entry.paper);
          if (sqlStatus === 'parsed') {
            parsed[entry.item.workspaceId] = true;
          } else if (sqlStatus === 'missing') {
            parsed[entry.item.workspaceId] = false;
          } else {
            unknownEntries.push(entry);
          }
        }

        if (unknownEntries.length === 0) {
          setRagLibraryMineruParsed(parsed);
          return;
        }

        // 先应用 SQLite 已知状态，仅对 unknown 项执行磁盘探针。
        setRagLibraryMineruParsed((current) => ({ ...current, ...parsed }));

        const pathSets = unknownEntries.map((entry) =>
          mineruOutputPathCandidatesForPaper(
            entry.paper,
            settings.mineruCacheDir,
            settings.autoLoadSiblingJson,
            librarySettings?.storageDir,
          ),
        );
        const allPaths = Array.from(new Set(pathSets.flat()));
        const existence = new Map<string, boolean>();
        const batchSize = 200;

        for (let index = 0; index < allPaths.length; index += batchSize) {
          const slice = allPaths.slice(index, index + batchSize);
          const found = await localPathsExist(slice);
          slice.forEach((path, pathIndex) => existence.set(path, found[pathIndex] === true));
          if (isStale()) return;
        }

        unknownEntries.forEach((entry, index) => {
          parsed[entry.item.workspaceId] = pathSets[index].some(
            (path) => existence.get(path) === true,
          );
        });
        if (!isStale()) {
          setRagLibraryMineruParsed(parsed);
        }
      } catch {
        // 允许下次打开设置或事件到达时重试。
        ragLibraryDirtyRef.current = true;
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    configHydrated,
    librarySettings?.storageDir,
    preferencesOpen,
    ragLibraryRefreshVersion,
    settings.autoLoadSiblingJson,
    settings.mineruCacheDir,
  ]);

  /**
   * 全库扫描解析缓存，把指向不存在文件的图片引用重新指向实际存在的 part_N_ 文件。
   *
   * 用于修复历史「拆分合并」产物：图片被重命名成 part_N_ 前缀，但 content_list
   * 里的引用没有同步改写。后端幂等且按 mtime+size 记忆化，可随时重复执行。
   */
  const handleRepairMineruCacheImages = useCallback(async () => {
    if (repairingMineruImagesRef.current) {
      setStatusMessage(
        l('正在检查解析缓存的图片引用，请等待完成。', 'Image reference repair is already running; wait for it to finish.'),
      );
      return;
    }

    const cacheDir = settings.mineruCacheDir.trim();

    if (!cacheDir) {
      const message = l(
        '请先在设置中配置解析缓存目录',
        'Configure the parse cache directory in Settings first',
      );
      setError(message);
      setStatusMessage(message);
      return;
    }

    repairingMineruImagesRef.current = true;
    setError('');
    setStatusMessage(l('正在全库检查解析缓存的图片引用…', 'Checking image references across all parse caches...'));

    try {
      const libraryPapers = await listAllLibraryPapers({
        sortBy: 'updatedAt',
        sortDirection: 'desc',
      });
      const candidatesByWorkspaceId = new Map<string, WorkspaceItem>();
      for (const paper of libraryPapers) {
        const item = createNativeLibraryWorkspaceItem(paper, librarySettings?.storageDir);
        if (item) {
          candidatesByWorkspaceId.set(item.workspaceId, item);
        }
      }
      for (const item of standaloneItems) {
        if (!candidatesByWorkspaceId.has(item.workspaceId)) {
          candidatesByWorkspaceId.set(item.workspaceId, item);
        }
      }
      for (const item of allKnownItems) {
        if (!candidatesByWorkspaceId.has(item.workspaceId)) {
          candidatesByWorkspaceId.set(item.workspaceId, item);
        }
      }

      const candidates = Array.from(candidatesByWorkspaceId.values());
      const scannedDocuments = candidates.length;

      if (scannedDocuments === 0) {
        setStatusMessage(
          l(
            '图片引用检查完成：共扫描 0 份文献，修复 0 条引用（当前文库没有可扫描的 PDF 文献）',
            'Image reference check finished: scanned 0 documents, fixed 0 references (no scan-eligible PDF documents in the library)',
          ),
        );
        return;
      }

      let fixed = 0;
      let unresolved = 0;
      let changedDocuments = 0;
      let succeededDirectories = 0;
      let failedDirectories = 0;
      let firstErrorMessage = '';
      const seenDirectories = new Set<string>();

      for (const item of candidates) {
        let itemFixed = 0;

        for (const cachePaths of buildMineruCachePathCandidates(cacheDir, item)) {
          if (seenDirectories.has(cachePaths.directory)) continue;
          seenDirectories.add(cachePaths.directory);

          try {
            const report = await repairMineruCacheImages(cachePaths.directory);
            succeededDirectories += 1;

            if (report.fixed > 0) {
              itemFixed += report.fixed;
              fixed += report.fixed;
            }

            unresolved += report.unresolved;
          } catch (directoryError) {
            failedDirectories += 1;
            if (!firstErrorMessage) {
              firstErrorMessage =
                directoryError instanceof Error ? directoryError.message : String(directoryError);
            }
          }
        }

        if (itemFixed > 0) {
          changedDocuments += 1;
        }
      }

      if (succeededDirectories === 0 && failedDirectories > 0) {
        const message = l(
          `图片引用修复失败：共尝试扫描 ${scannedDocuments} 份文献，但缓存目录不可访问（${firstErrorMessage}）`,
          `Image reference repair failed: attempted ${scannedDocuments} document(s), but the cache directory could not be accessed (${firstErrorMessage})`,
        );
        setError(message);
        setStatusMessage(message);
        return;
      }

      const summary = changedDocuments > 0
        ? l(
            `图片引用修复完成：共扫描 ${scannedDocuments} 份文献，修复 ${fixed} 条引用（涉及 ${changedDocuments} 份文献）${unresolved > 0 ? `，仍有 ${unresolved} 条无法定位` : ''}`,
            `Image reference repair finished: scanned ${scannedDocuments} document(s), fixed ${fixed} reference(s) across ${changedDocuments} document(s)${unresolved > 0 ? `, ${unresolved} could not be resolved` : ''}`,
          )
        : l(
            `图片引用检查完成：共扫描 ${scannedDocuments} 份文献，修复 0 条引用${unresolved > 0 ? `，仍有 ${unresolved} 条无法定位` : '（无需修复）'}`,
            `Image reference check finished: scanned ${scannedDocuments} document(s), fixed 0 references${unresolved > 0 ? `, ${unresolved} could not be resolved` : ' (nothing to repair)'}`,
          );

      setStatusMessage(summary);
    } catch (scanError) {
      const message = l(
        `图片引用检查失败：${scanError instanceof Error ? scanError.message : String(scanError)}`,
        `Image reference check failed: ${scanError instanceof Error ? scanError.message : String(scanError)}`,
      );
      setError(message);
      setStatusMessage(message);
    } finally {
      repairingMineruImagesRef.current = false;
    }
  }, [
    allKnownItems,
    l,
    librarySettings?.storageDir,
    setError,
    setStatusMessage,
    settings.mineruCacheDir,
    standaloneItems,
  ]);

  const effectiveItemParseStatusMap = useMemo(() => {
    const merged: Record<string, boolean | undefined> = { ...itemParseStatusMap };
    for (const [paperId, status] of Object.entries(libraryPaperStatuses)) {
      if (status?.mineruParsed) {
        merged[`native-library:${paperId}`] = true;
      }
    }
    return merged;
  }, [itemParseStatusMap, libraryPaperStatuses]);

  const resolveIndexableItemForRag = useCallback(async (documentKey: string) => {
    try {
      const paper = await getLibraryPaper(documentKey);
      return paper ? createNativeLibraryWorkspaceItem(paper, librarySettings?.storageDir) : null;
    } catch {
      return null;
    }
  }, [librarySettings?.storageDir]);

  const refreshRagStorageStats = useCallback(async () => {
    try {
      setRagStorageInfo(await ragStorageStats());
    } catch {
      // 存储统计仅用于展示，失败时保留旧值。
    }
  }, []);

  useEffect(() => {
    if (preferencesOpen) {
      void refreshRagStorageStats();
    }
  }, [preferencesOpen, ragLibraryRefreshVersion, refreshRagStorageStats]);

  const handleCompactRagStorage = useCallback(async () => {
    if (ragCompacting) {
      return;
    }

    setRagCompacting(true);

    try {
      const result = await ragCompactStorage();
      setStatusMessage(
        l(
          `索引存储整理完成：${formatFileSize(result.beforeBytes)} → ${formatFileSize(result.afterBytes)}。`,
          `Index storage compacted: ${formatFileSize(result.beforeBytes)} → ${formatFileSize(result.afterBytes)}.`,
        ),
      );
      await refreshRagStorageStats();
    } catch (error) {
      setStatusMessage(
        l(
          `整理索引存储失败：${error instanceof Error ? error.message : String(error)}`,
          `Failed to compact index storage: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    } finally {
      setRagCompacting(false);
    }
  }, [l, ragCompacting, refreshRagStorageStats, setStatusMessage]);

  const {
    ragIndexAvailable,
    ragBadgeByDocumentKey,
    ragStatusByDocumentKey,
    ragIndexOverview,
    ragIndexPaused,
    ragIndexProgress,
    ragIndexRunning,
    ragCheckingParseUpdated,
    ragIndexingDocumentKey,
    handleBatchRagIndex,
    handleCheckParseUpdatedRagIndexes,
    previewBatchRagIndex,
    handleCancelRagIndex,
    handleIndexPaperRag,
    handleToggleRagIndexPause,
  } = useReaderRagIndexActions({
    allKnownItems,
    configHydrated,
    embeddingApiKey,
    findExistingMineruJson,
    libraryItems: ragLibraryItems,
    libraryMineruParsed: ragLibraryMineruParsed,
    resolveIndexableItem: resolveIndexableItemForRag,
    itemParseStatusMap: effectiveItemParseStatusMap,
    l,
    setStatusMessage,
    settings,
  });

  return {
    setRagLibraryItems, ragLibraryDirtyRef, handleIndexPaperRag, handleBatchRagIndex,
    ragIndexAvailable, ragBadgeByDocumentKey, ragStatusByDocumentKey, ragIndexingDocumentKey,
    previewBatchRagIndex, ragIndexRunning, ragIndexPaused, ragIndexProgress,
    handleToggleRagIndexPause, handleCancelRagIndex, setLibraryPaperStatuses,
    handleRepairMineruCacheImages, ragIndexOverview, ragCheckingParseUpdated, ragStorageInfo,
    ragCompacting, handleCheckParseUpdatedRagIndexes, handleCompactRagStorage,
  };
}
