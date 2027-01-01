import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import {
  assignPaperToLibraryCategory,
  createLibraryCategory,
  getLibrarySettings,
  importPdfsToLibrary,
  listLibraryCategories,
  selectLibraryPdfFiles,
  updateLibrarySettings,
} from '../../../services/library';
import {
  detectLocalZoteroDataDir,
  loadLocalZoteroSyncSnapshot,
} from '../../../services/zotero';
import { lookupLiteratureMetadata } from '../../../services/metadata';
import { extractLocalPdfMetadataPreview } from '../../../services/pdfMetadata';
import { getFileNameFromPath } from '../../../utils/text';
import type {
  ImportedPdfResult,
  ImportPdfRequest,
  LibraryImportMode,
  LiteratureCategory,
} from '../../../types/library';
import type { MetadataLookupResult } from '../../../types/metadata';
export {
  PENDING_CITATION_IMPORTS_STORAGE_KEY,
  applyCitationImportBatch,
  importMetadataFromCitationEntry,
  loadPendingCitationImports,
  mergeResolvedMetadataIntoCitationEntry,
  savePendingCitationImports,
  type CitationImportBatchDeps,
  type CitationImportBatchSummary,
} from '../../../shared/citationImport.cjs';
import type {
  ZoteroCollection,
  ZoteroLibraryItem,
  ZoteroLocalSyncSnapshot,
} from '../../../types/reader';
import {
  mergeLocalPdfMetadataIntoDraft,
  mergeRemoteMetadataIntoDraft,
  titleFromPdfPath,
} from '../importMetadata';
import type { ImportDraftItem } from '../importTypes';
import {
  buildImportDraftsFromPdfPaths,
  categorySignature,
  metadataFromDraft,
  metadataFromZoteroItem,
} from '../literatureLibraryUtils';
import {
  emitLibraryPapersImported,
  emitLibrarySettingsUpdated,
  LIBRARY_SETTINGS_UPDATED_EVENT,
  ZOTERO_IMPORT_REQUEST_EVENT,
  type LibrarySettingsUpdatedEventDetail,
  type ZoteroImportRequestEventDetail,
} from '../libraryEvents';
import { useDesktopPdfDrop } from '../useDesktopPdfDrop';
import { filterZoteroItemsOutsideCollections, uniqueZoteroItems } from '../zoteroImport';
import type { LibraryCatalog } from './useLibraryCatalog';

type LocaleText = (zh: string, en: string) => string;

export interface ImportFlowOptions {
  active?: boolean;
  catalog: LibraryCatalog;
  demoMode: boolean;
  l: LocaleText;
  metadataWorking: boolean;
  setMetadataWorking: Dispatch<SetStateAction<boolean>>;
  resolveLlmMetadataFallback: (input: {
    title: string;
    excerptText: string | null | undefined;
  }) => Promise<MetadataLookupResult | null>;
  setStatusMessage: Dispatch<SetStateAction<string>>;
  setError: Dispatch<SetStateAction<string>>;
  working: boolean;
  setWorking: Dispatch<SetStateAction<boolean>>;
}

export interface ImportFlowState {
  importDrafts: ImportDraftItem[];
  importDialogOpen: boolean;
  dropActive: boolean;
  localImportMetadataWorking: boolean;
  importFirstPageTextRef: MutableRefObject<Map<string, string>>;
  beginImportDrafts: (paths: string[], source?: 'local' | 'drop') => void;
  handleImportPdfs: () => Promise<void>;
  handleImportDraftChange: (path: string, patch: Partial<ImportDraftItem>) => void;
  handleRemoveImportDraft: (path: string) => void;
  handleAutoFillImportMetadata: (
    targetDrafts?: ImportDraftItem[],
    silent?: boolean,
    allowLlm?: boolean,
  ) => Promise<void>;
  handleCloseImportDialog: () => void;
  handleConfirmImportDrafts: () => Promise<void>;
}

export interface DesktopZoteroSyncDeps {
  dataDir: string;
  importMode?: LibraryImportMode | null;
  l: LocaleText;
  onStatus?: (message: string) => void;
  loadSyncSnapshot: (options: { dataDir: string }) => Promise<ZoteroLocalSyncSnapshot>;
  listCategories: () => Promise<LiteratureCategory[]>;
  createCategory: (request: { name: string; parentId: string | null }) => Promise<LiteratureCategory>;
  importPdfs: (request: ImportPdfRequest) => Promise<ImportedPdfResult[]>;
  assignPaperToCategory: (request: { paperId: string; categoryId: string }) => Promise<unknown>;
}

export interface DesktopZoteroSyncSummary {
  empty: boolean;
  collectionsCount: number;
  unfiledCount: number;
  importedCount: number;
  importedPaperIds: string[];
  duplicateCount: number;
  failedCount: number;
  missingPdfCount: number;
  snapshotsCreated: number;
  effectiveImportMode: 'keep' | 'copy';
}

/**
 * 桌面端单快照 Zotero 本地同步（LIB-05）：
 * 无论分类数量多少，仅调用一次 `zotero_load_local_sync_snapshot`（1 次 VACUUM INTO），
 * 完整水合 DOI/刊名/卷期页码/摘要与标签，并遵循 `importMode: 'keep'`（不移动 Zotero 源文件）。
 */
export async function runDesktopZoteroLocalSync(
  deps: DesktopZoteroSyncDeps,
): Promise<DesktopZoteroSyncSummary> {
  const {
    dataDir,
    importMode,
    l,
    onStatus,
    loadSyncSnapshot,
    listCategories,
    createCategory,
    importPdfs,
    assignPaperToCategory,
  } = deps;
  const effectiveImportMode: 'keep' | 'copy' = importMode === 'keep' ? 'keep' : 'copy';

  onStatus?.(l('正在读取 Zotero 本地库快照...', 'Reading local Zotero library snapshot...'));
  const snapshot = await loadSyncSnapshot({ dataDir });
  const zoteroCollections = Array.isArray(snapshot.collections) ? snapshot.collections : [];
  const allZoteroItems = uniqueZoteroItems(
    Array.isArray(snapshot.allItems) ? snapshot.allItems : (snapshot.candidates ?? []),
  );
  const snapshotsCreated = typeof snapshot.snapshotsCreated === 'number' ? snapshot.snapshotsCreated : 1;

  if (zoteroCollections.length === 0 && allZoteroItems.length === 0) {
    return {
      empty: true,
      collectionsCount: 0,
      unfiledCount: 0,
      importedCount: 0,
      importedPaperIds: [],
      duplicateCount: 0,
      failedCount: 0,
      missingPdfCount: 0,
      snapshotsCreated,
      effectiveImportMode,
    };
  }

  let currentCategories = await listCategories();
  const categoryIdByZoteroKey = new Map<string, string>();
  const collectionByKey = new Map(
    zoteroCollections.map((collection) => [collection.collectionKey, collection]),
  );

  const ensureCategoryForCollection = async (
    collection: ZoteroCollection,
    visiting = new Set<string>(),
  ): Promise<string> => {
    const existingId = categoryIdByZoteroKey.get(collection.collectionKey);

    if (existingId) {
      return existingId;
    }

    if (visiting.has(collection.collectionKey)) {
      throw new Error(
        l(
          'Zotero 分类树存在循环引用，无法导入。',
          'The Zotero collection tree has a cycle and cannot be imported.',
        ),
      );
    }

    visiting.add(collection.collectionKey);

    const parentCollection = collection.parentCollectionKey
      ? collectionByKey.get(collection.parentCollectionKey)
      : null;
    const parentId = parentCollection
      ? await ensureCategoryForCollection(parentCollection, visiting)
      : null;
    const normalizedName = collection.name.trim() || l('未命名 Zotero 分类', 'Untitled Zotero Collection');
    const existingCategory = currentCategories.find(
      (category) =>
        !category.isSystem &&
        category.parentId === parentId &&
        categorySignature(category.name, category.parentId) === categorySignature(normalizedName, parentId),
    );
    const category = existingCategory ?? await createCategory({
      name: normalizedName,
      parentId,
    });

    if (!existingCategory) {
      currentCategories = [...currentCategories, category];
    }

    categoryIdByZoteroKey.set(collection.collectionKey, category.id);
    return category.id;
  };

  const ensureTopLevelCategory = async (name: string): Promise<string> => {
    const normalizedName = name.trim();
    const existingCategory = currentCategories.find(
      (category) =>
        !category.isSystem &&
        category.parentId === null &&
        categorySignature(category.name, category.parentId) === categorySignature(normalizedName, null),
    );
    const category = existingCategory ?? await createCategory({
      name: normalizedName,
      parentId: null,
    });

    if (!existingCategory) {
      currentCategories = [...currentCategories, category];
    }

    return category.id;
  };

  for (const collection of zoteroCollections) {
    await ensureCategoryForCollection(collection);
  }

  let importedCount = 0;
  let duplicateCount = 0;
  let failedCount = 0;
  let missingPdfCount = 0;
  const importedPaperIds = new Set<string>();
  const collectionItems: ZoteroLibraryItem[] = [];
  const itemsByCollectionKey = snapshot.itemsByCollectionKey ?? {};

  const importBucket = async (items: ZoteroLibraryItem[], categoryId: string) => {
    const importableItems = items.filter((item) => Boolean(item.localPdfPath));
    missingPdfCount += items.length - importableItems.length;

    if (importableItems.length === 0) {
      return;
    }

    const metadata = Object.fromEntries(
      importableItems.map((item) => [item.localPdfPath as string, metadataFromZoteroItem(item)]),
    );
    const results = await importPdfs({
      paths: importableItems.map((item) => item.localPdfPath as string),
      targetCategoryId: categoryId,
      importMode: effectiveImportMode,
      source: 'zotero',
      metadata,
    });

    for (const result of results) {
      if (result.status === 'imported') {
        importedCount += 1;
        if (result.paper?.id) {
          importedPaperIds.add(result.paper.id);
        }
      } else if (result.status === 'duplicate') {
        duplicateCount += 1;

        if (result.existingPaperId) {
          await assignPaperToCategory({
            paperId: result.existingPaperId,
            categoryId,
          });
        }
      } else {
        failedCount += 1;
      }
    }
  };

  for (const collection of zoteroCollections) {
    const categoryId = categoryIdByZoteroKey.get(collection.collectionKey);

    if (!categoryId) {
      continue;
    }

    const items = uniqueZoteroItems(itemsByCollectionKey[collection.collectionKey] ?? []);
    collectionItems.push(...items);
    await importBucket(items, categoryId);
  }

  const unfiledItems = Array.isArray(snapshot.unfiledItems)
    ? uniqueZoteroItems(snapshot.unfiledItems)
    : filterZoteroItemsOutsideCollections(allZoteroItems, collectionItems);

  if (unfiledItems.length > 0) {
    const unfiledCategoryId = await ensureTopLevelCategory(l('Zotero 未归档', 'Zotero Unfiled'));
    await importBucket(unfiledItems, unfiledCategoryId);
  }

  return {
    empty: false,
    collectionsCount: zoteroCollections.length,
    unfiledCount: unfiledItems.length,
    importedCount,
    importedPaperIds: Array.from(importedPaperIds),
    duplicateCount,
    failedCount,
    missingPdfCount,
    snapshotsCreated,
    effectiveImportMode,
  };
}

/** 导入流程：文件选择、桌面拖放、元数据确认、自动补全与导入进度。 */
export function useImportFlow({
  active = true,
  catalog,
  demoMode,
  l,
  metadataWorking,
  setMetadataWorking,
  resolveLlmMetadataFallback,
  setStatusMessage,
  setError,
  working,
  setWorking,
}: ImportFlowOptions): ImportFlowState {
  const { categories, selectedCategoryId, refreshAll, settings, setSettings, showDemoLockedMessage } = catalog;
  // 导入对话框中文献首页文本缓存（path -> firstPageText），供中文文献 LLM 元数据兜底使用。
  const importFirstPageTextRef = useRef(new Map<string, string>());
  const pendingImportSourceRef = useRef<'local' | 'drop'>('local');
  const zoteroSyncInFlightRef = useRef(false);
  const [importDrafts, setImportDrafts] = useState<ImportDraftItem[]>([]);
  const importDraftsRef = useRef<ImportDraftItem[]>(importDrafts);
  importDraftsRef.current = importDrafts;
  const [importDialogOpen, setImportDialogOpen] = useState(false);
  const [dropActive, setDropActive] = useState(false);
  const [metadataAttemptedPaths, setMetadataAttemptedPaths] = useState<Set<string>>(
    () => new Set(),
  );
  const [localImportMetadataWorking, setLocalImportMetadataWorking] = useState(false);

  const hydrateImportDraftsFromLocalPdf = useCallback(
    async (drafts: ImportDraftItem[]) => {
      if (drafts.length === 0) {
        return;
      }

      setLocalImportMetadataWorking(true);

      try {
        for (const draft of drafts) {
          const preview = await extractLocalPdfMetadataPreview(draft.path).catch(() => null);

          if (!preview) {
            continue;
          }

          if (preview.firstPageText?.trim()) {
            importFirstPageTextRef.current.set(draft.path, preview.firstPageText);
          }

          setImportDrafts((current) =>
            current.map((item) => {
              if (item.path !== draft.path) {
                return item;
              }

              return mergeLocalPdfMetadataIntoDraft(item, preview);
            }),
          );
        }
      } finally {
        setLocalImportMetadataWorking(false);
      }
    },
    [],
  );

  const beginImportDrafts = useCallback(
    (paths: string[], source: 'local' | 'drop' = 'local') => {
      if (demoMode) {
        showDemoLockedMessage();
        return;
      }

      const { pdfPaths, drafts: nextDrafts } = buildImportDraftsFromPdfPaths({
        paths,
        existingDrafts: importDraftsRef.current,
        categories,
        selectedCategoryId,
      });

      if (pdfPaths.length === 0) {
        setStatusMessage(l('没有可导入的 PDF 文件', 'No importable PDF files were found'));
        return;
      }

      pendingImportSourceRef.current = source;
      setImportDrafts((current) => {
        const existingPaths = new Set(current.map((draft) => draft.path));
        const additions = nextDrafts.filter((draft) => !existingPaths.has(draft.path));
        const merged = additions.length > 0 ? [...current, ...additions] : current;
        importDraftsRef.current = merged;
        return merged;
      });
      setImportDialogOpen(true);
      setStatusMessage(
        l(
          `已准备 ${pdfPaths.length} 个 PDF，请确认元数据。`,
          `${pdfPaths.length} PDFs are ready. Please confirm metadata.`,
        ),
      );

      if (nextDrafts.length > 0) {
        void hydrateImportDraftsFromLocalPdf(nextDrafts);
      }
    },
    [
      categories,
      demoMode,
      hydrateImportDraftsFromLocalPdf,
      l,
      selectedCategoryId,
      setStatusMessage,
      showDemoLockedMessage,
    ],
  );

  const handleDropPdfPaths = useCallback(
    (paths: string[]) => {
      beginImportDrafts(paths, 'drop');
    },
    [beginImportDrafts],
  );

  useDesktopPdfDrop({
    active,
    onPdfPaths: handleDropPdfPaths,
    onDragStateChange: setDropActive,
  });

  const handleImportZoteroLibrary = async (preferredDataDir?: string) => {
    if (demoMode) {
      showDemoLockedMessage();
      return;
    }

    if (zoteroSyncInFlightRef.current) {
      setStatusMessage(l('Zotero 同步正在进行中，请稍候。', 'Zotero sync is already in progress.'));
      return;
    }

    zoteroSyncInFlightRef.current = true;
    setWorking(true);
    setError('');

    try {
      const activeSettings = settings ?? await getLibrarySettings();
      let dataDir = preferredDataDir?.trim() || activeSettings.zoteroLocalDataDir.trim();

      if (!dataDir) {
        dataDir = (await detectLocalZoteroDataDir()) ?? '';
      }

      if (!dataDir) {
        setStatusMessage(
          l(
            '未找到 Zotero 本地数据目录。请先选择包含 zotero.sqlite 的文件夹。',
            'No Zotero local data directory was found. Choose the folder containing zotero.sqlite first.',
          ),
        );
        return;
      }

      const nextSettings = await updateLibrarySettings({
        ...activeSettings,
        zoteroLocalDataDir: dataDir,
      });
      setSettings(nextSettings);
      emitLibrarySettingsUpdated(nextSettings, 'literature-zotero-import');

      const summary = await runDesktopZoteroLocalSync({
        dataDir,
        importMode: nextSettings.importMode,
        l,
        onStatus: setStatusMessage,
        loadSyncSnapshot: loadLocalZoteroSyncSnapshot,
        listCategories: listLibraryCategories,
        createCategory: createLibraryCategory,
        importPdfs: importPdfsToLibrary,
        assignPaperToCategory: assignPaperToLibraryCategory,
      });

      if (summary.empty) {
        setStatusMessage(l('没有可导入的 Zotero PDF。', 'No Zotero PDFs are available to import.'));
        return;
      }

      await refreshAll();
      if (summary.importedPaperIds.length > 0) {
        emitLibraryPapersImported({
          paperIds: summary.importedPaperIds,
          source: 'zotero',
        });
      }
      setStatusMessage(
        l(
          `Zotero 导入完成：${summary.collectionsCount} 个分类，${summary.unfiledCount} 个未归档条目，导入 ${summary.importedCount}，重复 ${summary.duplicateCount}，失败 ${summary.failedCount}，缺少本地 PDF ${summary.missingPdfCount}。`,
          `Zotero import finished: ${summary.collectionsCount} collections, ${summary.unfiledCount} unfiled items, ${summary.importedCount} imported, ${summary.duplicateCount} duplicated, ${summary.failedCount} failed, ${summary.missingPdfCount} missing local PDFs.`,
        ),
      );
    } catch (nextError) {
      const message =
        nextError instanceof Error ? nextError.message : l('导入 Zotero 文库失败', 'Failed to import the Zotero library');
      setError(message);
      setStatusMessage(message);
    } finally {
      zoteroSyncInFlightRef.current = false;
      setWorking(false);
    }
  };

  const handleImportZoteroLibraryRef = useRef(handleImportZoteroLibrary);
  handleImportZoteroLibraryRef.current = handleImportZoteroLibrary;

  useEffect(() => {
    const handleLibrarySettingsUpdated = (event: Event) => {
      const detail = (event as CustomEvent<LibrarySettingsUpdatedEventDetail>).detail;

      if (!detail?.settings || detail.source?.startsWith('literature')) {
        return;
      }

      setSettings(detail.settings);
    };

    const handleZoteroImportRequest = (event: Event) => {
      const detail = (event as CustomEvent<ZoteroImportRequestEventDetail>).detail;

      void handleImportZoteroLibraryRef.current(detail?.dataDir);
    };

    window.addEventListener(LIBRARY_SETTINGS_UPDATED_EVENT, handleLibrarySettingsUpdated);
    window.addEventListener(ZOTERO_IMPORT_REQUEST_EVENT, handleZoteroImportRequest);

    return () => {
      window.removeEventListener(LIBRARY_SETTINGS_UPDATED_EVENT, handleLibrarySettingsUpdated);
      window.removeEventListener(ZOTERO_IMPORT_REQUEST_EVENT, handleZoteroImportRequest);
    };
  }, [setSettings]);

  const handleImportPdfs = async () => {
    if (demoMode) {
      showDemoLockedMessage();
      return;
    }

    setError('');

    try {
      const paths = await selectLibraryPdfFiles();

      if (paths.length === 0) {
        setStatusMessage(l('未选择 PDF', 'No PDFs selected'));
        return;
      }

      beginImportDrafts(paths, 'local');
    } catch (nextError) {
      const message =
        nextError instanceof Error ? nextError.message : l('导入 PDF 失败', 'Failed to import PDFs');
      setError(message);
      setStatusMessage(message);
    }
  };

  const handleImportDraftChange = (path: string, patch: Partial<ImportDraftItem>) => {
    setImportDrafts((current) =>
      current.map((draft) => (draft.path === path ? { ...draft, ...patch } : draft)),
    );
  };

  const handleRemoveImportDraft = (path: string) => {
    setImportDrafts((current) => current.filter((draft) => draft.path !== path));
  };

  const handleAutoFillImportMetadata = useCallback(
    // allowLlm=false 用于对话框打开后的静默自动补全：免费远程检索照跑，
    // 但可能产生模型费用的 LLM 兑底只在用户手动点击「自动补全」时启用。
    async (targetDrafts = importDrafts, silent = false, allowLlm = true) => {
      if (demoMode) {
        showDemoLockedMessage();
        return;
      }

      const draftsToLookup = targetDrafts.filter((draft) => draft.path.trim());

      if (draftsToLookup.length === 0) {
        return;
      }

      setMetadataWorking(true);
      setError('');

      let filledCount = 0;
      let missedCount = 0;
      let llmFilledCount = 0;

      try {
        for (const draft of draftsToLookup) {
          const title = draft.title.trim() || titleFromPdfPath(draft.path);
          let metadata = await lookupLiteratureMetadata({
            doi: draft.doi.trim() || null,
            title,
            path: draft.path,
          });

          // 中文文献在 Crossref/OpenAlex 中通常检索不到，用 LLM 从首页文本提取作为兑底。
          if (!metadata && allowLlm) {
            metadata = await resolveLlmMetadataFallback({
              title,
              excerptText: importFirstPageTextRef.current.get(draft.path),
            });

            if (metadata) {
              llmFilledCount += 1;
            }
          }

          if (!metadata) {
            missedCount += 1;
            continue;
          }

          const mergedDraft = mergeRemoteMetadataIntoDraft(draft, metadata);
          const changed =
            mergedDraft.title !== draft.title ||
            mergedDraft.authors !== draft.authors ||
            mergedDraft.year !== draft.year ||
            mergedDraft.publication !== draft.publication ||
            mergedDraft.doi !== draft.doi ||
            mergedDraft.url !== draft.url ||
            mergedDraft.abstractText !== draft.abstractText;

          if (!changed) {
            missedCount += 1;
            continue;
          }

          setImportDrafts((current) =>
            current.map((item) =>
              item.path === draft.path ? mergeRemoteMetadataIntoDraft(item, metadata) : item,
            ),
          );
          filledCount += 1;
        }

        if (!silent) {
          setStatusMessage(
            l(
              `元数据补全完成：匹配 ${filledCount}（其中智能提取 ${llmFilledCount}），未匹配 ${missedCount}。`,
              `Metadata enrichment finished: ${filledCount} matched (${llmFilledCount} via AI extraction), ${missedCount} not matched.`,
            ),
          );
        }
      } catch (nextError) {
        const message =
          nextError instanceof Error ? nextError.message : l('自动补全元数据失败', 'Failed to auto-fill metadata');
        setError(message);
        setStatusMessage(message);
      } finally {
        setMetadataWorking(false);
      }
    },
    [
      demoMode,
      importDrafts,
      l,
      resolveLlmMetadataFallback,
      setError,
      setMetadataWorking,
      setStatusMessage,
      showDemoLockedMessage,
    ],
  );

  useEffect(() => {
    if (
      !importDialogOpen ||
      importDrafts.length === 0 ||
      metadataWorking ||
      localImportMetadataWorking
    ) {
      return;
    }

    const nextDrafts = importDrafts.filter((draft) => !metadataAttemptedPaths.has(draft.path));

    if (nextDrafts.length === 0) {
      return;
    }

    setMetadataAttemptedPaths((current) => {
      const next = new Set(current);

      nextDrafts.forEach((draft) => next.add(draft.path));
      return next;
    });
    void handleAutoFillImportMetadata(nextDrafts, true, false);
  }, [
    handleAutoFillImportMetadata,
    importDialogOpen,
    demoMode,
    importDrafts,
    localImportMetadataWorking,
    showDemoLockedMessage,
    metadataAttemptedPaths,
    metadataWorking,
  ]);

  const handleCloseImportDialog = () => {
    if (working) {
      return;
    }

    setImportDialogOpen(false);
    setImportDrafts([]);
    setMetadataAttemptedPaths(new Set());
    setLocalImportMetadataWorking(false);
    pendingImportSourceRef.current = 'local';
    importFirstPageTextRef.current.clear();
  };

  const handleConfirmImportDrafts = async () => {
    if (demoMode) {
      showDemoLockedMessage();
      return;
    }

    if (importDrafts.length === 0) {
      return;
    }

    setWorking(true);
    setError('');

    try {
      const groupedDrafts = new Map<string, ImportDraftItem[]>();

      for (const draft of importDrafts) {
        const categoryKey = draft.categoryId.trim();
        groupedDrafts.set(categoryKey, [...(groupedDrafts.get(categoryKey) ?? []), draft]);
      }

      const results = [];

      for (const [categoryId, drafts] of groupedDrafts) {
        const metadata = Object.fromEntries(
          drafts.map((draft) => [draft.path, metadataFromDraft(draft)]),
        );
        const imported = await importPdfsToLibrary({
          paths: drafts.map((draft) => draft.path),
          targetCategoryId: categoryId || null,
          metadata,
        });

        results.push(...imported);
      }

      const importedResults = results.filter((result) => result.status === 'imported');
      const importedCount = importedResults.length;
      const importedPaperIds = importedResults
        .map((result) => result.paper?.id)
        .filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
      const importSource = pendingImportSourceRef.current;
      const duplicateCount = results.filter((result) => result.status === 'duplicate').length;
      const failedCount = results.filter((result) => result.status === 'failed').length;
      const duplicateNames = results
        .filter((result) => result.status === 'duplicate')
        .map((result) => getFileNameFromPath(result.sourcePath))
        .slice(0, 3);
      const failedNames = results
        .filter((result) => result.status === 'failed')
        .map((result) => `${getFileNameFromPath(result.sourcePath)}: ${result.message}`)
        .slice(0, 2);

      await refreshAll();
      if (importedPaperIds.length > 0) {
        emitLibraryPapersImported({
          paperIds: importedPaperIds,
          source: importSource,
        });
      }
      pendingImportSourceRef.current = 'local';
      setImportDialogOpen(false);
      setImportDrafts([]);
      importFirstPageTextRef.current.clear();
      setMetadataAttemptedPaths(new Set());
      setLocalImportMetadataWorking(false);
      const duplicateSummary =
        duplicateNames.length > 0
          ? l(` 重复：${duplicateNames.join('、')}`, ` Duplicates: ${duplicateNames.join(', ')}`)
          : '';
      const failedSummary =
        failedNames.length > 0
          ? l(` 失败：${failedNames.join('；')}`, ` Failed: ${failedNames.join('; ')}`)
          : '';
      setStatusMessage(
        l(
          `导入完成：新增 ${importedCount}，重复 ${duplicateCount}，失败 ${failedCount}。${duplicateSummary}${failedSummary}`,
          `Import finished: ${importedCount} imported, ${duplicateCount} duplicated, ${failedCount} failed.${duplicateSummary}${failedSummary}`,
        ),
      );
    } catch (nextError) {
      const message =
        nextError instanceof Error ? nextError.message : l('导入 PDF 失败', 'Failed to import PDFs');
      setError(message);
      setStatusMessage(message);
    } finally {
      setWorking(false);
    }
  };

  return {
    importDrafts,
    importDialogOpen,
    dropActive,
    localImportMetadataWorking,
    importFirstPageTextRef,
    beginImportDrafts,
    handleImportPdfs,
    handleImportDraftChange,
    handleRemoveImportDraft,
    handleAutoFillImportMetadata,
    handleCloseImportDialog,
    handleConfirmImportDrafts,
  };
}
