import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
  type MouseEvent,
} from 'react';
import { PanelRightOpen, X } from 'lucide-react';
import { useLocaleText } from '../../i18n/uiLanguage';
import * as libraryService from '../../services/library';
import type { ListPapersRequest, LiteratureCategory, LiteraturePaper, LiteraturePaperTaskState } from '../../types/library';
import type { QaModelPreset, RagDocumentIndexStatus } from '../../types/reader';
import type {
  RagBatchMode,
  RagBatchRequest,
  RagBatchSelection,
} from '../../services/ragIndexStatus';
import { MissingCitedPapersModal } from './components/MissingCitedPapersModal';
import { DuplicateMergeModal } from './components/DuplicateMergeModal';
import { ComparisonMatrixModal } from './components/ComparisonMatrixModal';
import { ReadingAnalyticsModal } from './components/ReadingAnalyticsModal';
import { useTierTriageHotkeys } from './hooks/useTierTriageHotkeys';
import ImportConfirmationDialog from './components/ImportConfirmationDialog';
import CitationExportModal, { resolveCategoryPapersForExport } from './components/CitationExportModal';
import CitationImportModal, { OPEN_CITATION_IMPORT_MODAL_EVENT } from './components/CitationImportModal';
import LiteratureCategorySidebar from './components/LiteratureCategorySidebar';
import { useAttachmentRebuild } from './hooks/useAttachmentRebuild';
import type { AttachmentIntent } from './components/PaperAttachments';
import LiteraturePaperDetails from './components/LiteraturePaperDetails';
import TranslatedPdfLanguageDialogs from './components/TranslatedPdfLanguageDialog';
import TranslatedPdfLanguageBatchDialog from './components/TranslatedPdfLanguageBatchDialog';
import LiteraturePaperList, {
  type LiteraturePaperListStatus,
  type LiteraturePaperRagStatus,
} from './components/LiteraturePaperList';
import {
  CATEGORY_SIDEBAR_DEFAULT_WIDTH,
  DETAILS_PANEL_DEFAULT_WIDTH,
  type LiteratureLibraryDemoState,
} from './literatureLibraryUtils';
import {
  loadPaperTitleDisplayMode,
  type PaperTitleDisplayMode,
} from './titleDisplay';
import { usePaperFileLocationMenu } from './usePaperFileLocationMenu';
import type { RagPaperAction } from './ragActions';
import { PdfBatchQualityDialog } from './components/PdfQualityPanel';
import { Button, IconButton } from '../../ui/button';
import { Menu, type MenuEntry } from '../../ui/menu';
import { toast } from '../../ui/toast';
import { useLibraryCatalog } from './hooks/useLibraryCatalog';
import { usePaperSelection } from './hooks/usePaperSelection';
import { useMetadataJobs, type TranslatedLanguageEditRequest } from './hooks/useMetadataJobs';
import { useImportFlow } from './hooks/useImportFlow';
import { usePdfAssetAudit } from './hooks/usePdfAssetAudit';
import { useBatchOperations, type LibraryConfirmDialogState } from './hooks/useBatchOperations';
import { useCategoryActions } from './hooks/useCategoryActions';
import { useSavedLibraryViews } from './hooks/useSavedLibraryViews';
import { useLibraryPaneLayout } from './hooks/useLibraryPaneLayout';
import MetadataParseDialog from './dialogs/MetadataParseDialog';
import PdfAssetAuditDialog from './dialogs/PdfAssetAuditDialog';
import LibraryTextInputDialogs from './dialogs/LibraryTextInputDialogs';
import LibraryWorkspaceConfirmDialog from './dialogs/LibraryWorkspaceConfirmDialog';
import PdfFilenameNormalizeDialog, {
  PdfNamingSyncPromptBanner,
  usePdfNamingSync,
  type PdfNormalizeDialogRequest,
} from './dialogs/PdfFilenameNormalizeDialog';
import {
  AuthorAliasWorkbenchModal,
  OPEN_AUTHOR_ALIAS_WORKBENCH_EVENT,
} from '../graph/AuthorAliasWorkbenchModal';
import type { ParagraphTranslationLookup } from './paragraphTranslationStatus';
import {
  BatchSelectionDetailsSummary,
  buildBatchMoreMenuEntries,
} from './libraryBatchMenu';
import { buildPaperContextMenuEntries } from './libraryPaperContextMenu';
import { LibraryBatchToolbar } from './components/LibraryBatchToolbar';

interface LiteratureLibraryViewProps {
  translatedLanguageEditRequest?: TranslatedLanguageEditRequest | null;
  onTranslatedLanguageEditHandled?: () => void;
  active?: boolean;
  onOpenPaper: (paper: LiteraturePaper) => void;
  mineruCacheDir?: string;
  autoLoadSiblingJson?: boolean;
  showReadingHeatmap?: boolean;
  demoLibrary?: LiteratureLibraryDemoState | null;
  paperActionStates?: Record<string, LiteraturePaperTaskState | null | undefined>;
  onRunMineruParse?: (paper: LiteraturePaper) => void;
  lookupParagraphTranslation?: ParagraphTranslationLookup;
  onTranslatePaper?: (paper: LiteraturePaper) => void;
  onTranslatePaperTitle?: (paper: LiteraturePaper) => Promise<string | null>;
  onGenerateSummary?: (paper: LiteraturePaper) => void;
  /** 选中批量：触发 MinerU 结构解析（传入选中文献 ID 列表）。 */
  onBatchMineruParse?: (paperIds: string[]) => void;
  /** 当前是否有批量 MinerU 解析任务正在运行。 */
  batchMineruRunning?: boolean;
  /** 批量标题翻译（P1）：由 Reader 层注入，作用于多选集合。 */
  onBatchTranslatePaperTitles?: (papers: LiteraturePaper[]) => void;
  /** 批量导出 Bib（P2）：由 Reader 层注入，作用于多选集合。mode=merged 合并单文件，separate 每篇一个文件。 */
  onBatchExportBib?: (papers: LiteraturePaper[], mode: 'merged' | 'separate') => void;
  batchTitleTranslationRunning?: boolean;
  /** 元数据智能提取所用的 LLM 预设（通常复用总结模型预设）。 */
  metadataLlmPreset?: QaModelPreset | null;
  /** 本地 RAG 索引可用（启用且 embedding 配置完整）。 */
  ragIndexAvailable?: boolean;
  /** paper id（rag_indexes.document_key）→ 聚合索引状态。 */
  ragBadgeByDocumentKey?: Record<string, LiteraturePaperRagStatus>;
  /** paper id → 逐来源索引状态，详情页面板使用。 */
  ragStatusEntriesByDocumentKey?: Record<string, RagDocumentIndexStatus[]>;
  /** 正在建立索引的文献 id。 */
  ragIndexingDocumentKey?: string;
  /** 右键菜单：为单篇文献建立/重建 RAG 索引。 */
  onIndexPaperRag?: (paperId: string) => void;
  /** 选中批量：按模式建立/重试/更新/重建 RAG 索引。 */
  onBatchRagIndex?: (request: RagBatchRequest) => void;
  /** 批量执行前预览候选与跳过原因，用于确认框。 */
  onPreviewBatchRagIndex?: (request: RagBatchRequest) => Promise<RagBatchSelection | null>;
  ragIndexRunning?: boolean;
  ragIndexPaused?: boolean;
  ragIndexProgress?: {
    total: number;
    completed: number;
    succeeded: number;
    skipped: number;
    failed: number;
    currentLabel: string;
  };
  onToggleRagIndexPause?: () => void;
  onCancelRagIndex?: () => void;
  /** MinerU 批量检测状态字典同步至父级。 */
  onPaperStatusesChange?: (statuses: Record<string, LiteraturePaperListStatus>) => void;
}

interface PaperContextMenuState {
  paper: LiteraturePaper;
  x: number;
  y: number;
}

const EMPTY_RAG_STATUS_ENTRIES: RagDocumentIndexStatus[] = [];

function LiteratureLibraryView({
  translatedLanguageEditRequest,
  onTranslatedLanguageEditHandled,
  active = true,
  onOpenPaper,
  mineruCacheDir = '',
  autoLoadSiblingJson = true,
  showReadingHeatmap = true,
  demoLibrary = null,
  paperActionStates = {},
  onRunMineruParse,
  lookupParagraphTranslation,
  onTranslatePaper,
  onTranslatePaperTitle,
  onGenerateSummary,
  onBatchMineruParse,
  batchMineruRunning = false,
  onBatchTranslatePaperTitles,
  onBatchExportBib,
  batchTitleTranslationRunning = false,
  metadataLlmPreset = null,
  ragIndexAvailable = false,
  ragBadgeByDocumentKey,
  ragStatusEntriesByDocumentKey,
  ragIndexingDocumentKey = '',
  onIndexPaperRag,
  onBatchRagIndex,
  onPreviewBatchRagIndex,
  ragIndexRunning = false,
  ragIndexPaused = false,
  ragIndexProgress,
  onToggleRagIndexPause,
  onCancelRagIndex,
  onPaperStatusesChange,
}: LiteratureLibraryViewProps) {
  const l = useLocaleText();
  const demoMode = Boolean(demoLibrary);
  const [working, setWorking] = useState(false);
  const [batchWorking, setBatchWorking] = useState(false);
  const [paperSaving, setPaperSaving] = useState(false);
  const [pdfNormalizeDialog, setPdfNormalizeDialog] = useState<PdfNormalizeDialogRequest | null>(null);
  const [authorAliasesOpen, setAuthorAliasesOpen] = useState(false);
  const [citationExportState, setCitationExportState] = useState<{ papers: LiteraturePaper[]; category?: LiteratureCategory | null } | null>(null);
  const [citationImportOpen, setCitationImportOpen] = useState(false);
  const [citationKeys, setCitationKeys] = useState<Array<{ id: string; citationKey?: string | null }>>([]);
  const [dialogBusy, setDialogBusy] = useState(false);
  const [batchMoreMenu, setBatchMoreMenu] = useState<{
    x: number;
    y: number;
    anchor: HTMLButtonElement;
  } | null>(null);
  const [attachmentIntent, setAttachmentIntent] = useState<AttachmentIntent>();
  const [paperContextMenu, setPaperContextMenu] = useState<PaperContextMenuState | null>(null);
  const [confirmDialog, setConfirmDialog] = useState<LibraryConfirmDialogState | null>(null);
  const [titleDisplayMode, setTitleDisplayMode] = useState<PaperTitleDisplayMode>(
    () => loadPaperTitleDisplayMode(),
  );

  const catalog = useLibraryCatalog({
    demoLibrary,
    mineruCacheDir,
    autoLoadSiblingJson,
    l,
    onPaperStatusesChange,
  });
  useEffect(() => {
    const handleOpenAliases = () => { if (!demoMode) setAuthorAliasesOpen(true); };
    const handleOpenImport = () => setCitationImportOpen(true);
    window.addEventListener(OPEN_AUTHOR_ALIAS_WORKBENCH_EVENT, handleOpenAliases);
    window.addEventListener(OPEN_CITATION_IMPORT_MODAL_EVENT, handleOpenImport);
    return () => {
      window.removeEventListener(OPEN_AUTHOR_ALIAS_WORKBENCH_EVENT, handleOpenAliases);
      window.removeEventListener(OPEN_CITATION_IMPORT_MODAL_EVENT, handleOpenImport);
    };
  }, [demoMode]);

  const pdfNamingSync = usePdfNamingSync({
    librarySettings: catalog.settings,
    demoMode,
    l,
    refreshLibrary: catalog.refreshAll,
    setStatusMessage: catalog.setStatusMessage,
  });
  const selection = usePaperSelection({
    demoLibrary,
    papers: catalog.papers,
    papersRef: catalog.papersRef,
    papersTotal: catalog.papersTotal,
    selectedPaperId: catalog.selectedPaperId,
    setSelectedPaperId: catalog.setSelectedPaperId,
    selectedCategoryId: catalog.selectedCategoryId,
    searchQuery: catalog.searchQuery,
    filters: catalog.filters,
    mineruPaperIds: catalog.mineruPaperIds,
    paperSort: catalog.paperSort,
    resolveDemoPapers: catalog.resolveDemoPapers,
    l,
    setBatchWorking,
    setStatusMessage: catalog.setStatusMessage,
    setError: catalog.setError,
  });
  const metadataJobs = useMetadataJobs({
    catalog,
    demoMode,
    l,
    metadataLlmPreset,
    setStatusMessage: catalog.setStatusMessage,
    setError: catalog.setError,
    setPaperSaving,
    setDialogBusy,
    setConfirmDialog,
    onPdfNamingSync: pdfNamingSync.runSync,
  });
  const importFlow = useImportFlow({
    active,
    catalog,
    demoMode,
    l,
    metadataWorking: metadataJobs.metadataWorking,
    setMetadataWorking: metadataJobs.setMetadataWorking,
    resolveLlmMetadataFallback: metadataJobs.resolveLlmMetadataFallback,
    setStatusMessage: catalog.setStatusMessage,
    setError: catalog.setError,
    working,
    setWorking,
  });
  const pdfAssetAudit = usePdfAssetAudit();
  const batch = useBatchOperations({
    catalog,
    demoMode,
    l,
    setStatusMessage: catalog.setStatusMessage,
    setError: catalog.setError,
    setBatchWorking,
    setDialogBusy,
    setPaperSaving,
    setConfirmDialog,
    setPaperContextMenu,
    paperSelectionRef: selection.paperSelectionRef,
    resolveSelectedPapers: selection.resolveSelectedPapers,
    clearMultiSelection: selection.clearMultiSelection,
    onPdfNamingSync: pdfNamingSync.runSync,
    openPdfNormalizeDialog: setPdfNormalizeDialog,
  });
  const categoryActions = useCategoryActions({
    catalog,
    demoMode,
    l,
    setStatusMessage: catalog.setStatusMessage,
    setError: catalog.setError,
    setDialogBusy,
    setConfirmDialog,
  });
  const savedViewsState = useSavedLibraryViews({
    active,
    demoLibrary,
    demoMode,
    catalog,
    l,
    setDialogBusy,
  });

  const {
    categories,
    papers,
    papersTotal,
    ragStatusAvailable,
    papersLoadingMore,
    paperStatuses,
    loading,
    papersRefreshing,
    statusMessage,
    error,
    searchQuery,
    setSearchQuery,
    selectedCategoryId,
    selectedPaper,
    flatCategories,
    libraryStorageDir,
    paperSort,
    setPaperSort,
    filters,
    setFilters,
    libraryTags,
    refreshAll,
    loadMorePapers,
    handleSelectCategory,
    showDemoLockedMessage,
    setStatusMessage,
    setError,
    setSelectedPaperId,
  } = catalog;

  const {
    multiSelectedPaperIds,
    selectedCount,
    selectAllState,
    multiSelectedPapers,
    paperSelectionRef,
    clearMultiSelection,
    handleSelectPaperWithModifiers,
    resolveSelectedPapers,
    handleToggleSelectAll,
  } = selection;

  const paneLayout = useLibraryPaneLayout({
    l,
    selectedPaperId: selectedPaper?.id ?? null,
    papersTotal,
    selectAllState,
    paperSelectionRef,
    handleSelectPaperWithModifiers,
    handleToggleSelectAll,
  });
  const {
    libraryRootRef,
    detailsDrawerRef,
    responsiveLayout,
    detailsDrawerOpen,
    setDetailsDrawerOpen,
    handleDetailsDirtyChange,
    handleRequestDetailsDrawerOpenChange,
    handleSelectPaperRow,
    handleGuardedToggleSelectAll,
    commitCategorySidebarWidth,
    commitDetailsPanelWidth,
    handleStartCategorySidebarResize,
    handleStartDetailsPanelResize,
  } = paneLayout;

  const attachmentRebuild = useAttachmentRebuild(libraryStorageDir);
  const selectedPaperRagEntries = useMemo(() => {
    if (!selectedPaper || !ragStatusEntriesByDocumentKey) {
      return EMPTY_RAG_STATUS_ENTRIES;
    }
    const direct = ragStatusEntriesByDocumentKey[selectedPaper.id];
    const legacy = ragStatusEntriesByDocumentKey[`native-library:${selectedPaper.id}`];
    if (!direct?.length && !legacy?.length) {
      return EMPTY_RAG_STATUS_ENTRIES;
    }
    if (!legacy?.length) {
      return direct ?? EMPTY_RAG_STATUS_ENTRIES;
    }
    if (!direct?.length) {
      return legacy;
    }
    return [...direct, ...legacy];
  }, [ragStatusEntriesByDocumentKey, selectedPaper]);

  // citationKey 查重只需 id + key；不再为详情表单保留整库 LiteraturePaper 快照。
  useEffect(() => {
    if (!active) {
      return undefined;
    }
    if (demoLibrary) {
      setCitationKeys(demoLibrary.papers.map((paper) => ({
        id: paper.id,
        citationKey: paper.citationKey ?? null,
      })));
      return undefined;
    }

    let cancelled = false;
    void libraryService.listLibraryCitationKeys()
      .then((keys) => { if (!cancelled) setCitationKeys(keys); })
      .catch(() => { if (!cancelled) setCitationKeys([]); });
    return () => { cancelled = true; };
  }, [active, demoLibrary, selectedPaper?.updatedAt]);

  const {
    builtInSmartViews,
    savedViews,
    smartViewCounts,
    activeSavedViewId,
    savedViewDialog,
    setSavedViewDialog,
    clearActiveSavedView,
    handleSelectSavedView,
    handleOpenCreateSavedView,
    handleSubmitSavedViewName,
    handleUpdateSavedViewRules,
    handleDeleteSavedView,
  } = savedViewsState;

  const [qualitySelection, setQualitySelection] = useState<readonly string[]>([]);
  const [research, setResearch] = useState('');
  const [rapid, setRapid] = useState(false);
  const closeResearch = () => setResearch('');
  useTierTriageHotkeys(catalog, active && !demoMode && !working && !batchWorking && !paperSaving && !selectedCount, rapid);
  useEffect(() => {
    if (!active || demoMode) return;
    const open = (event: Event) => {
      const action = (event as CustomEvent<string>).detail;
      if (action === 'rapid' || action === 'stop') setRapid(action === 'rapid');
      else {
        if (action === 'pdf-quality') setQualitySelection([...paperSelectionRef.current.ids]);
        setResearch(action);
      }
    };
    window.addEventListener('paperquay:library-research', open);
    return () => window.removeEventListener('paperquay:library-research', open);
  }, [active, demoMode, paperSelectionRef]);

  const handleSelectCategoryFromSidebar = useCallback((categoryId: string) => {
    clearActiveSavedView();
    handleSelectCategory(categoryId);
  }, [clearActiveSavedView, handleSelectCategory]);

  const handleFiltersChangeFromUser = useCallback((next: typeof filters) => {
    clearActiveSavedView();
    setFilters(next);
  }, [clearActiveSavedView, setFilters]);

  const handleSearchQueryChangeFromUser = useCallback((next: string) => {
    clearActiveSavedView();
    setSearchQuery(next);
  }, [clearActiveSavedView, setSearchQuery]);

  const handleSortChangeFromUser = useCallback((
    sortBy: NonNullable<ListPapersRequest['sortBy']>,
    sortDirection: NonNullable<ListPapersRequest['sortDirection']>,
  ) => {
    clearActiveSavedView();
    setPaperSort({ sortBy, sortDirection });
  }, [clearActiveSavedView, setPaperSort]);

  useEffect(() => {
    if (selectedCount === 0) {
      setBatchMoreMenu(null);
    }
  }, [selectedCount]);

  const handlePaperContextMenu = (
    event: MouseEvent<HTMLDivElement>,
    paper: LiteraturePaper,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    setSelectedPaperId(paper.id);
    setPaperContextMenu({
      paper,
      x: event.clientX,
      y: event.clientY,
    });
  };

  const clearPaperRagIndexAfterConfirm = async (paper: LiteraturePaper) => {
    if (demoMode) {
      showDemoLockedMessage();
      setConfirmDialog(null);
      return;
    }

    setBatchWorking(true);
    setDialogBusy(true);
    setError('');

    try {
      const result = await libraryService.clearLibraryPaperRagIndex(paper.id);
      await refreshAll();
      setStatusMessage(
        result.removed
          ? l('已清除这篇文献的 RAG 索引。', 'Cleared RAG index for this paper.')
          : l('这篇文献当前没有可清除的索引。', 'This paper has no RAG index to clear.'),
      );
      setConfirmDialog(null);
    } catch (nextError) {
      const message = nextError instanceof Error
        ? nextError.message
        : l('清除文献索引失败', 'Failed to clear paper RAG index');
      setError(message);
      setStatusMessage(message);
    } finally {
      setBatchWorking(false);
      setDialogBusy(false);
    }
  };

  /** 行内角标与详情面板的共用动作入口。 */
  const handlePaperRagAction = useCallback((paper: LiteraturePaper, action: RagPaperAction) => {
    if (demoMode) {
      showDemoLockedMessage();
      return;
    }

    switch (action) {
      case 'include':
        void batch.applyRagMembership([paper.id], true);
        return;
      case 'exclude':
        void batch.applyRagMembership([paper.id], false);
        return;
      case 'clear-index':
        setConfirmDialog({ kind: 'clear-paper-rag-index', paper });
        return;
      case 'open-details':
        setSelectedPaperId(paper.id);
        if (responsiveLayout.detailsAsDrawer) {
          setDetailsDrawerOpen(true);
        }
        return;
      case 'parse-mineru':
        onRunMineruParse?.(paper);
        return;
      default:
        onIndexPaperRag?.(paper.id);
    }
  }, [
    batch,
    demoMode,
    onIndexPaperRag,
    onRunMineruParse,
    responsiveLayout.detailsAsDrawer,
    setDetailsDrawerOpen,
    setSelectedPaperId,
    showDemoLockedMessage,
  ]);

  const openBatchRagIndexConfirm = useCallback(async (mode: RagBatchMode) => {
    if (demoMode) {
      showDemoLockedMessage();
      return;
    }

    const paperIds = paperSelectionRef.current.ids;
    if (paperIds.length === 0 || !onPreviewBatchRagIndex) return;

    try {
      const batchSelection = await onPreviewBatchRagIndex({ mode, paperIds });
      if (!batchSelection) {
        setStatusMessage(l(
          '请先在设置中启用本地 RAG 并完成 Embedding 配置。',
          'Enable local RAG and finish the embedding configuration in settings first.',
        ));
        return;
      }
      if (batchSelection.candidateIds.length === 0) {
        if (mode === 'parse-updated') {
          const checkedReady = batchSelection.parseUpdated?.checkedReady ?? 0;
          setStatusMessage(l(
            `已本地检查 ${checkedReady} 篇已就绪文献，均与当前解析/清洗结果一致，无需刷新。`,
            `Checked ${checkedReady} ready papers locally — all match current parsed/cleaned content; no refresh needed.`,
          ));
          return;
        }
        const skipped = batchSelection.skipped;
        setStatusMessage(l(
          `选中范围内没有可索引的文献（未解析 ${skipped.unparsed}，已排除 ${skipped.excluded}，已就绪 ${skipped.ready}，待索引 ${skipped.pending}）。`,
          `No indexable papers in the selection (${skipped.unparsed} unparsed, ${skipped.excluded} excluded, ${skipped.ready} ready, ${skipped.pending} pending).`,
        ));
        return;
      }
      setConfirmDialog({ kind: 'batch-rag-index', paperIds, mode, selection: batchSelection });
    } catch (nextError) {
      const message = nextError instanceof Error
        ? nextError.message
        : l('无法准备 RAG 批量索引', 'Could not prepare the RAG batch');
      setError(message);
      setStatusMessage(message);
    }
  }, [
    demoMode,
    l,
    onPreviewBatchRagIndex,
    paperSelectionRef,
    setConfirmDialog,
    setError,
    setStatusMessage,
    showDemoLockedMessage,
  ]);

  const paperFileLocationEntries = usePaperFileLocationMenu({
    paper: paperContextMenu?.paper ?? null,
    storageDir: libraryStorageDir,
    mineruCacheDir,
    autoLoadSiblingJson,
    l,
  });

  const userCategory = catalog.selectedCategory && !catalog.selectedCategory.isSystem && !activeSavedViewId
    ? catalog.selectedCategory : null;
  const requestCategoryRemoval = (paperIds: string[]) => {
    if (userCategory && paperIds.length) setConfirmDialog({ kind: 'remove-from-category', category: userCategory, paperIds });
  };

  const paperContextMenuEntries = (): MenuEntry[] => {
    if (!paperContextMenu) {
      return [];
    }
    return buildPaperContextMenuEntries({
      paper: paperContextMenu.paper,
      l,
      demoMode,
      paperSaving,
      batchWorking,
      selectedCount,
      userCategory,
      ragIndexAvailable,
      ragBadgeByDocumentKey,
      ragIndexingDocumentKey,
      paperFileLocationEntries,
      onCloseMenu: () => setPaperContextMenu(null),
      onShowDemoLockedMessage: showDemoLockedMessage,
      onManageAttachments: (paper, intent) => {
        handleSelectPaperRow(paper.id);
        if (responsiveLayout.detailsAsDrawer) setDetailsDrawerOpen(true);
        setAttachmentIntent(intent);
      },
      onToggleFavorite: metadataJobs.handleToggleFavorite,
      onOpenTagDialog: metadataJobs.setTagDialogPaper,
      onSetPaperTier: metadataJobs.handleSetPaperTier,
      onOpenMetadataDialog: (paper) => {
        metadataJobs.setMetadataDialog({ paper, title: paper.title, doi: paper.doi ?? '' });
      },
      applyRagMembership: batch.applyRagMembership,
      onIndexPaperRag,
      onRequestCategoryRemoval: requestCategoryRemoval,
      onDeletePaper: batch.handleDeletePaper,
    });
  };

  const handleOpenBatchCitationExport = useCallback(() => {
    void resolveSelectedPapers(paperSelectionRef.current.ids)
      .then((resolved) => { if (resolved.length > 0) setCitationExportState({ papers: resolved }); })
      .catch((nextError) => {
        const message = nextError instanceof Error ? nextError.message : l('读取选中文献失败', 'Failed to load the selected papers');
        setError(message);
        setStatusMessage(message);
      });
  }, [l, paperSelectionRef, resolveSelectedPapers, setError, setStatusMessage]);

  const handleOpenCategoryCitationExport = useCallback(async (category: LiteratureCategory) => {
    try {
      const categoryPapers = await resolveCategoryPapersForExport(
        category,
        demoLibrary?.papers,
        (categoryId) => libraryService.listAllLibraryPapers({ categoryId }),
      );
      setCitationExportState({ papers: categoryPapers, category });
    } catch (nextError) {
      const message = nextError instanceof Error ? nextError.message : l('读取分类文献失败', 'Failed to load category papers');
      setError(message);
      setStatusMessage(message);
    }
  }, [demoLibrary?.papers, l, setError, setStatusMessage]);

  const batchMoreMenuEntries = (): MenuEntry[] => buildBatchMoreMenuEntries({
    l,
    demoMode,
    batchWorking,
    batchMineruRunning,
    batchTitleTranslationRunning,
    ragIndexRunning,
    selectedCount,
    userCategory,
    paperSelectionRef,
    resolveSelectedPapers,
    setError,
    setStatusMessage,
    onBatchDeletePapers: batch.handleBatchDeletePapers,
    onBatchSetFavorite: batch.handleBatchSetFavorite,
    onOpenBatchCitationExport: handleOpenBatchCitationExport,
    onBatchMineruParse,
    onBatchTranslatePaperTitles,
    onBatchExportBib,
    onBatchSetTier: batch.handleBatchSetTier,
    onPreviewBatchRagIndex,
    onOpenBatchRagIndexConfirm: openBatchRagIndexConfirm,
    onBeginBatchTranslatedPdfLanguage: batch.handleBeginBatchTranslatedPdfLanguage,
    onOpenBatchPdfQuality: (ids) => {
      setQualitySelection(ids);
      setResearch('pdf-quality');
    },
    onOpenBatchPdfNormalizeDialog: batch.handleOpenBatchPdfNormalizeDialog,
  });

  const detailsPaneContent = selectedCount >= 2 ? (
    <BatchSelectionDetailsSummary
      l={l}
      selectedCount={selectedCount}
      multiSelectedPapers={multiSelectedPapers}
    />
  ) : (
    <LiteraturePaperDetails
      active={active}
      selectedPaper={selectedPaper}
      titleDisplayMode={titleDisplayMode}
      saving={paperSaving}
      categories={categories}
      libraryTags={libraryTags}
      citationKeys={citationKeys}
      paperStatus={selectedPaper ? paperStatuses[selectedPaper.id] : undefined}
      storageDir={libraryStorageDir}
      mineruCacheDir={mineruCacheDir}
      autoLoadSiblingJson={autoLoadSiblingJson}
      onOpenPaper={onOpenPaper}
      onSavePaper={metadataJobs.handleSavePaper}
      onRestorePaperSelection={setSelectedPaperId}
      actionState={selectedPaper ? paperActionStates[selectedPaper.id] ?? null : null}
      onRunMineruParse={onRunMineruParse}
      lookupParagraphTranslation={active ? lookupParagraphTranslation : undefined}
      onTranslatePaper={onTranslatePaper}
      onTranslatePaperTitle={onTranslatePaperTitle}
      onGenerateTranslatedPdf={(paper) => void metadataJobs.handleGenerateTranslatedPdf(paper)}
      attachmentRebuild={attachmentRebuild}
      attachmentIntent={attachmentIntent}
      onAttachmentIntent={setAttachmentIntent}
      onLanguageChanged={(id) => void pdfNamingSync.runSync([id], 'translatedLanguage')}
      onAttachmentRefresh={refreshAll}
      demoMode={demoMode}
      onRetainPdfChanged={() => void refreshAll()}
      onGenerateSummary={onGenerateSummary}
      ragStatus={
        selectedPaper?.ragEnabled === false
          ? 'excluded'
          : selectedPaper
            ? ragBadgeByDocumentKey?.[selectedPaper.id] ?? 'none'
            : 'none'
      }
      ragStatusEntries={selectedPaperRagEntries}
      ragIndexAvailable={ragIndexAvailable}
      ragIndexing={Boolean(selectedPaper && ragIndexingDocumentKey === selectedPaper.id)}
      ragMembershipBusy={batchWorking}
      ragIndexRunning={ragIndexRunning}
      onRagAction={handlePaperRagAction}
      onSetRagMembership={(paper, enabled) => {
        void batch.applyRagMembership([paper.id], enabled);
      }}
      onIndexPaperRag={onIndexPaperRag ? (paper) => onIndexPaperRag(paper.id) : undefined}
      onDeletePaper={batch.handleDeletePaper}
      onNormalizePdfNames={(paper) => setPdfNormalizeDialog({ scope: { paperIds: [paper.id] } })}
      onNormalizeTranslatedPdfNames={(paper) => setPdfNormalizeDialog({ scope: { paperIds: [paper.id], roles: ['translated'] } })}
      onDirtyStateChange={handleDetailsDirtyChange}
    />
  );

  return (
    <div
      ref={libraryRootRef}
      data-pane-resize-root="library"
      data-library-details-mode={responsiveLayout.detailsAsDrawer ? 'drawer' : 'split'}
      className="pq-library-workspace pq-workspace-surface group/library relative grid h-full min-h-0 overflow-hidden text-[var(--pq-text)]"
      style={{
        '--library-category-width': `${responsiveLayout.categoryWidth}px`,
        '--library-details-width': `${responsiveLayout.detailsWidth}px`,
        gridTemplateColumns: responsiveLayout.detailsAsDrawer
          ? 'var(--library-category-width) minmax(0, 1fr)'
          : 'var(--library-category-width) minmax(360px, 1fr) var(--library-details-width)',
        gridTemplateRows: 'minmax(0, 1fr)',
      } as CSSProperties}
    >
      <div className="h-full min-h-0 overflow-hidden">
        <LiteratureCategorySidebar
          categories={flatCategories}
          selectedCategoryId={selectedCategoryId}
          onCreateCategory={categoryActions.handleCreateCategory}
          onSelectCategory={handleSelectCategoryFromSidebar}
          onRenameCategory={categoryActions.handleRenameCategory}
          onDeleteCategory={categoryActions.handleDeleteCategory}
          onToggleCategoryDefaultRag={(category) => void categoryActions.handleToggleCategoryDefaultRag(category)}
          onSetCategoryRagMembership={(category, enabled) => void categoryActions.handleSetCategoryRagMembership(category, enabled)}
          onExportCategoryCitations={(category) => void handleOpenCategoryCitationExport(category)}
          onCategoryMove={(categoryId, parentId) => void categoryActions.handleMoveCategory(categoryId, parentId)}
          builtInViews={builtInSmartViews}
          savedViews={savedViews}
          smartViewCounts={smartViewCounts}
          activeSavedViewId={activeSavedViewId}
          onSelectSavedView={handleSelectSavedView}
          onCreateSavedView={handleOpenCreateSavedView}
          onRenameSavedView={(view) => setSavedViewDialog({ mode: 'rename', view })}
          onUpdateSavedViewRules={(view) => void handleUpdateSavedViewRules(view)}
          onDeleteSavedView={(view) => void handleDeleteSavedView(view)}
          externalDragOverCategoryId={categoryActions.paperDragOverCategoryId}
          onCategoryDrop={(event, category) => void categoryActions.handleCategoryDrop(event, category)}
        />
      </div>

      <div className="flex h-full min-h-0 flex-col overflow-hidden">
        <PdfNamingSyncPromptBanner
          prompt={pdfNamingSync.prompt}
          onNormalizeNow={(prompt) => {
            setPdfNormalizeDialog({
              scope: {
                paperIds: prompt.paperIds,
                ...(prompt.roles ? { roles: prompt.roles } : {}),
              },
            });
            pdfNamingSync.dismissPrompt();
          }}
          onDismiss={pdfNamingSync.dismissPrompt}
        />
        {selectedCount > 0 ? (
          <LibraryBatchToolbar
            l={l}
            selectedCount={selectedCount}
            batchWorking={batchWorking}
            batchMineruRunning={batchMineruRunning}
            demoMode={demoMode}
            flatCategories={flatCategories}
            userCategory={userCategory}
            batchMoreMenuOpen={Boolean(batchMoreMenu)}
            onMoveToCategory={(categoryId) => { void batch.handleBatchMoveToCategory(categoryId); }}
            onIncludeRag={batch.handleBatchIncludeRag}
            onExcludeRag={batch.handleBatchExcludeRag}
            onBatchMineruParse={onBatchMineruParse ? () => {
              const ids = [...paperSelectionRef.current.ids];
              if (ids.length > 0) {
                onBatchMineruParse(ids);
              }
            } : undefined}
            onOpenCompareMatrix={() => setResearch('matrix')}
            onOpenBatchCitationExport={handleOpenBatchCitationExport}
            onToggleBatchMoreMenu={(event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              setBatchMoreMenu((current) => (
                current ? null : { x: rect.left, y: rect.bottom + 4, anchor: event.currentTarget }
              ));
            }}
            onRemoveOrDelete={() => (
              userCategory ? requestCategoryRemoval(paperSelectionRef.current.ids) : batch.handleBatchDeletePapers()
            )}
            onClearSelection={clearMultiSelection}
          />
        ) : null}
        {responsiveLayout.detailsAsDrawer && (selectedPaper || selectedCount >= 2) ? (
          <div
            data-library-narrow-details-bar
            className="flex items-center justify-between gap-2 border-b border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-1.5 text-xs"
          >
            <span className="min-w-0 truncate text-[var(--pq-text-muted)]">
              {selectedCount >= 2
                ? l(`已选择 ${selectedCount} 篇文献`, `${selectedCount} papers selected`)
                : selectedPaper?.title}
            </span>
            <Button
              size="sm"
              data-library-open-details-drawer
              aria-expanded={detailsDrawerOpen}
              onClick={() => handleRequestDetailsDrawerOpenChange(!detailsDrawerOpen)}
            >
              <PanelRightOpen aria-hidden="true" className="h-3.5 w-3.5 shrink-0" strokeWidth={1.9} />
              <span>{detailsDrawerOpen ? l('收起详情', 'Hide details') : l('查看详情', 'Details')}</span>
            </Button>
          </div>
        ) : null}
        {ragIndexRunning && ragIndexProgress ? (
          <div className="mt-2 flex flex-wrap items-center gap-2 rounded-[var(--pq-radius-sm)] border border-[var(--pq-accent-border)] bg-[var(--pq-accent-bg)] px-2.5 py-1.5 text-xs text-[var(--pq-accent)]">
            <span className="min-w-0 flex-1 truncate">
              {l(
                `RAG 索引 ${ragIndexProgress.completed}/${ragIndexProgress.total}：成功 ${ragIndexProgress.succeeded}，跳过 ${ragIndexProgress.skipped}，失败 ${ragIndexProgress.failed}`,
                `RAG indexing ${ragIndexProgress.completed}/${ragIndexProgress.total}: ${ragIndexProgress.succeeded} succeeded, ${ragIndexProgress.skipped} skipped, ${ragIndexProgress.failed} failed`,
              )}
              {ragIndexProgress.currentLabel ? ` · ${ragIndexProgress.currentLabel}` : ''}
            </span>
            <Button
              onClick={onToggleRagIndexPause}
              disabled={!onToggleRagIndexPause}
              className="disabled:opacity-50"
            >
              {ragIndexPaused ? l('继续', 'Resume') : l('暂停', 'Pause')}
            </Button>
            <Button
              onClick={onCancelRagIndex}
              disabled={!onCancelRagIndex}
              className="disabled:opacity-50"
            >
              {l('取消', 'Cancel')}
            </Button>
          </div>
        ) : null}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {rapid && <div role="status" className="px-3 text-xs text-[var(--pq-accent)]">{l('快速分拣 · 1–3 分档 · 4 参考 · 5 归档 · 0 清除', 'Rapid triage · 1–3 tiers · 4 reference · 5 archive · 0 clear')}</div>}
          <LiteraturePaperList
            rapid={rapid}
            customCategoryName={userCategory?.name}
            active={active}
            loading={loading}
            working={working}
            refreshing={papersRefreshing}
            papers={papers}
            papersTotal={papersTotal}
            loadingMore={papersLoadingMore}
            onLoadMore={() => void loadMorePapers()}
            paperStatuses={paperStatuses}
            showReadingHeatmap={showReadingHeatmap}
            storageDir={libraryStorageDir}
            selectedPaper={selectedPaper}
            multiSelectedPaperIds={multiSelectedPaperIds}
            selectAllState={selectAllState}
            onToggleSelectAll={() => void handleGuardedToggleSelectAll()}
            searchQuery={searchQuery}
            selectedCategoryId={selectedCategoryId}
            filters={filters}
            onFiltersChange={handleFiltersChangeFromUser}
            ragStatusDisabled={Boolean(demoLibrary)}
            ragStatusUnavailable={!demoLibrary && ragStatusAvailable === false}
            ragIndexRunning={ragIndexRunning}
            tags={libraryTags}
            libraryTotal={categories.find((category) => category.id === selectedCategoryId)?.paperCount ?? categories.find((category) => category.systemKey === 'all')?.paperCount ?? papersTotal}
            sortBy={paperSort.sortBy}
            sortDirection={paperSort.sortDirection}
            titleDisplayMode={titleDisplayMode}
            statusMessage={statusMessage}
            error={error}
            onSearchQueryChange={handleSearchQueryChangeFromUser}
            onSortChange={handleSortChangeFromUser}
            onTitleDisplayModeChange={setTitleDisplayMode}
            onImportPdfs={() => void importFlow.handleImportPdfs()}
            onInspectPdfAssets={() => void pdfAssetAudit.handleInspectPdfAssets()}
            onSaveAsView={demoMode ? undefined : handleOpenCreateSavedView}
            onRefresh={() => void refreshAll()
              .then(() => toast.success(l('文献库已刷新', 'Library refreshed')))
              .catch((nextError: unknown) => toast.error(nextError instanceof Error ? nextError.message : l('刷新失败', 'Refresh failed')))}
            onSelectPaper={handleSelectPaperRow}
            onOpenPaper={onOpenPaper}
            onPaperDragStart={categoryActions.handlePaperDragStart}
            onPaperReorder={(draggedPaperId, targetPaperId, placement) =>
              void batch.handlePaperReorder(draggedPaperId, targetPaperId, placement)
            }
            onPaperDropOnCategory={categoryActions.handlePaperDropOnCategory}
            onPaperPointerDragOverCategory={categoryActions.setPaperDragOverCategoryId}
            onPaperContextMenu={handlePaperContextMenu}
            onRagAction={handlePaperRagAction}
            ragBadgeByDocumentKey={ragBadgeByDocumentKey}
            ragIndexingDocumentKey={ragIndexingDocumentKey}
            ragIndexAvailable={ragIndexAvailable}
          />
        </div>
      </div>

      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={l('拖动调整本地文库导航宽度', 'Drag to resize the local library navigation')}
        title={l('拖动调整本地文库导航宽度', 'Drag to resize the local library navigation')}
        onPointerDown={handleStartCategorySidebarResize}
        onDoubleClick={() => commitCategorySidebarWidth(CATEGORY_SIDEBAR_DEFAULT_WIDTH)}
        data-library-resize-handle="category"
        className="absolute bottom-0 top-0 z-40 w-4 -translate-x-1/2 cursor-col-resize touch-none bg-transparent hover:bg-[color-mix(in_srgb,var(--pq-accent)_4%,transparent)] group-data-[pane-resizing-axis=category]/library:!bg-[color-mix(in_srgb,var(--pq-accent)_10%,transparent)]"
        style={{
          left: 'var(--library-category-width)',
          touchAction: 'none',
        }}
      >
        <div className="mx-auto h-full w-px bg-[var(--pq-surface-3)] hover:bg-[var(--pq-accent-bg)] group-data-[pane-resizing-axis=category]/library:bg-[var(--pq-accent)] group-data-[pane-resizing-axis=category]/library:shadow-[0_0_0_3px_var(--pq-accent-ring)]" />
      </div>

      {!responsiveLayout.detailsAsDrawer ? (
        <>
          <div className="h-full min-h-0 overflow-hidden">
            {detailsPaneContent}
          </div>

          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={l('拖动调整详情面板宽度', 'Drag to resize the details panel')}
            title={l('拖动调整详情面板宽度', 'Drag to resize the details panel')}
            onPointerDown={handleStartDetailsPanelResize}
            onDoubleClick={() => commitDetailsPanelWidth(DETAILS_PANEL_DEFAULT_WIDTH)}
            data-library-resize-handle="details"
            className="absolute bottom-0 top-0 z-40 w-4 translate-x-1/2 cursor-col-resize touch-none bg-transparent hover:bg-[color-mix(in_srgb,var(--pq-accent)_4%,transparent)] group-data-[pane-resizing-axis=details]/library:!bg-[color-mix(in_srgb,var(--pq-accent)_10%,transparent)]"
            style={{
              right: 'calc(var(--library-details-width) - 1px)',
              touchAction: 'none',
            }}
          >
            <div className="mx-auto h-full w-px bg-[var(--pq-surface-3)] hover:bg-[var(--pq-accent-bg)] group-data-[pane-resizing-axis=details]/library:bg-[var(--pq-accent)] group-data-[pane-resizing-axis=details]/library:shadow-[0_0_0_3px_var(--pq-accent-ring)]" />
          </div>
        </>
      ) : detailsDrawerOpen ? (
        <>
          <div
            data-library-details-backdrop
            aria-hidden="true"
            onClick={() => handleRequestDetailsDrawerOpenChange(false)}
            className="absolute inset-0 z-50 bg-[var(--pq-overlay-soft)]"
          />
          <div
            ref={detailsDrawerRef}
            role="dialog"
            aria-modal="true"
            aria-label={selectedCount >= 2 ? l('批量操作', 'Batch Operations') : l('文献详情', 'Paper Details')}
            data-library-details-drawer
            className="absolute inset-y-0 right-0 z-[51] flex min-h-0 flex-col border-l border-[var(--pq-border)] bg-[var(--pq-surface-1)]"
            style={{
              width: `${responsiveLayout.drawerWidth}px`,
              maxWidth: 'calc(100% - 12px)',
              boxShadow: 'var(--pq-shadow-dialog)',
            }}
          >
            <div className="pq-toolbar flex shrink-0 items-center justify-between gap-2 border-b border-[var(--pq-border)] px-3 py-2">
              <span className="truncate text-xs font-semibold text-[var(--pq-text)]">
                {selectedCount >= 2 ? l('批量操作', 'Batch Operations') : l('文献详情', 'Paper Details')}
              </span>
              <IconButton
                size="sm"
                data-library-close-details-drawer
                onClick={() => handleRequestDetailsDrawerOpenChange(false)}
                aria-label={l('关闭详情面板', 'Close details panel')}
                title={l('关闭详情面板', 'Close details panel')}
              >
                <X className="h-4 w-4" strokeWidth={2} />
              </IconButton>
            </div>
            <div className="min-h-0 flex-1 overflow-hidden">
              {detailsPaneContent}
            </div>
          </div>
        </>
      ) : null}

      {importFlow.dropActive ? (
        <div className="pointer-events-none absolute inset-3 z-40 flex items-center justify-center rounded-2xl border-2 border-dashed border-[var(--pq-accent-border-strong)] bg-[var(--pq-accent-bg)] text-center backdrop-blur-[2px]">
          <div className="pq-acrylic px-8 py-6">
            <div className="text-xl font-semibold">
              {l('松开鼠标导入 PDF', 'Drop to import PDFs')}
            </div>
            <div className="mt-2 text-sm text-[var(--pq-text-muted)]">
              {l('导入前会先显示元数据确认界面。', 'A metadata confirmation screen will appear before import.')}
            </div>
          </div>
        </div>
      ) : null}

      {batchMoreMenu ? (
        <Menu
          x={batchMoreMenu.x}
          y={batchMoreMenu.y}
          keyboardAnchor={batchMoreMenu.anchor}
          width={256}
          entries={batchMoreMenuEntries()}
          onClose={() => setBatchMoreMenu(null)}
        />
      ) : null}

      {paperContextMenu ? (
        <Menu
          x={paperContextMenu.x}
          y={paperContextMenu.y}
          title={paperContextMenu.paper.title}
          entries={paperContextMenuEntries()}
          onClose={() => setPaperContextMenu(null)}
          width={264}
        />
      ) : null}

      {research === 'pdf-quality' && <PdfBatchQualityDialog selectedPaperIds={qualitySelection} onClose={closeResearch} />}
      {research === 'matrix' && <ComparisonMatrixModal paperIds={multiSelectedPaperIds} onClose={closeResearch} />}
      {research === 'analytics' && <ReadingAnalyticsModal onClose={closeResearch} />}
      {research === 'missing' && <MissingCitedPapersModal onClose={closeResearch} />}
      {research === 'duplicates' && <DuplicateMergeModal onClose={closeResearch} onMerged={() => { clearMultiSelection(); void refreshAll().catch(() => toast.error(l('刷新失败', 'Refresh failed'))); }} />}
      <MetadataParseDialog
        state={metadataJobs.metadataDialog}
        busy={metadataJobs.metadataDialogBusy}
        storageDir={libraryStorageDir}
        onChangeTitle={(value) =>
          metadataJobs.setMetadataDialog((current) =>
            current ? { ...current, title: value } : current,
          )
        }
        onChangeDoi={(value) =>
          metadataJobs.setMetadataDialog((current) =>
            current ? { ...current, doi: value } : current,
          )
        }
        onClose={() => metadataJobs.setMetadataDialog(null)}
        onSubmit={() => void metadataJobs.handleSubmitMetadataDialog()}
      />

      <ImportConfirmationDialog
        open={importFlow.importDialogOpen}
        drafts={importFlow.importDrafts}
        categories={categories}
        working={working}
        metadataWorking={metadataJobs.metadataWorking || importFlow.localImportMetadataWorking}
        onDraftChange={importFlow.handleImportDraftChange}
        onRemoveDraft={importFlow.handleRemoveImportDraft}
        onAutoFillMetadata={() => void importFlow.handleAutoFillImportMetadata(importFlow.importDrafts)}
        onClose={importFlow.handleCloseImportDialog}
        onConfirm={() => void importFlow.handleConfirmImportDrafts()}
      />

      <TranslatedPdfLanguageDialogs
        active={active}
        demoMode={demoMode}
        request={translatedLanguageEditRequest}
        onHandled={onTranslatedLanguageEditHandled}
        jobs={metadataJobs}
        storageDir={libraryStorageDir}
        saving={paperSaving}
      />

      {batch.translatedPdfLanguageBatch ? <TranslatedPdfLanguageBatchDialog
        entries={batch.translatedPdfLanguageBatch.entries}
        skippedCount={batch.translatedPdfLanguageBatch.skippedCount}
        saving={batchWorking}
        onClose={() => batch.setTranslatedPdfLanguageBatch(null)}
        onSave={batch.handleSaveBatchTranslatedPdfLanguage}
      /> : null}

      <PdfAssetAuditDialog
        open={pdfAssetAudit.pdfAssetAuditOpen}
        loading={pdfAssetAudit.pdfAssetAuditLoading}
        error={pdfAssetAudit.pdfAssetAuditError}
        inventory={pdfAssetAudit.pdfAssetInventory}
        namePlan={pdfAssetAudit.pdfAssetNamePlan}
        operations={pdfAssetAudit.pdfAssetOperations}
        duplicateAttachmentIds={pdfAssetAudit.duplicatePdfAttachmentIds}
        onRefresh={pdfAssetAudit.handleInspectPdfAssets}
        onClose={() => pdfAssetAudit.setPdfAssetAuditOpen(false)}
      />

      <PdfFilenameNormalizeDialog
        open={pdfNormalizeDialog !== null}
        title={pdfNormalizeDialog?.title}
        scope={pdfNormalizeDialog?.scope}
        overrideConfig={pdfNormalizeDialog?.overrideConfig}
        onClose={() => setPdfNormalizeDialog(null)}
        onApplied={catalog.refreshAll}
      />

      <AuthorAliasWorkbenchModal open={authorAliasesOpen} onClose={() => setAuthorAliasesOpen(false)} onChanged={() => { void catalog.refreshAll(); }} />
      <CitationExportModal open={citationExportState !== null} papers={citationExportState?.papers ?? []} category={citationExportState?.category ?? null} onClose={() => setCitationExportState(null)} />
      <CitationImportModal open={citationImportOpen} categories={categories} defaultCategoryId={selectedCategoryId} demoMode={demoMode} existingPapersOverride={demoLibrary ? demoLibrary.papers : null} onClose={() => setCitationImportOpen(false)} onImported={() => refreshAll()} />

      <LibraryTextInputDialogs
        l={l}
        dialogBusy={dialogBusy}
        categories={categories}
        categoryNameDialog={categoryActions.categoryNameDialog ?? null}
        onCloseCategoryNameDialog={() => categoryActions.setCategoryNameDialog(null)}
        onSubmitCategoryName={categoryActions.handleSubmitCategoryName}
        savedViewDialog={savedViewDialog ?? null}
        onCloseSavedViewDialog={() => setSavedViewDialog(null)}
        onSubmitSavedViewName={handleSubmitSavedViewName}
        tagDialogPaper={metadataJobs.tagDialogPaper ?? null}
        onCloseTagDialog={() => metadataJobs.setTagDialogPaper(null)}
        onSubmitPaperTag={metadataJobs.handleSubmitPaperTag}
      />

      <LibraryWorkspaceConfirmDialog
        confirmDialog={confirmDialog}
        setConfirmDialog={setConfirmDialog}
        dialogBusy={dialogBusy}
        l={l}
        onRemoveFromCategory={batch.removeFromCategory}
        onDeleteCategory={categoryActions.deleteCategoryAfterConfirm}
        onRemoveTranslatedPdf={metadataJobs.removeTranslatedPdfAfterConfirm}
        onDeletePapers={batch.deletePapersAfterConfirm}
        onClearPaperRagIndex={clearPaperRagIndexAfterConfirm}
        onBatchRagIndex={onBatchRagIndex}
        onDeletePaper={batch.deletePaperAfterConfirm}
      />
    </div>
  );
}

export default memo(LiteratureLibraryView);
