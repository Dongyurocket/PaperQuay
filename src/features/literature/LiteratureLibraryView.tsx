import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { Check, ChevronDown, Database, GitBranch, PanelRightOpen, Sparkles, Star, Tag, Trash2, X } from 'lucide-react';
import { useLocaleText } from '../../i18n/uiLanguage';
import { emitOpenGraphFocus } from '../../app/appEvents';
import * as libraryService from '../../services/library';
import type { ListPapersRequest, LiteratureCategory, LiteraturePaper, LiteraturePaperTaskState, PaperTier } from '../../types/library';
import { getPaperTierOptions } from './savedViewUtils';
import type { QaModelPreset, RagDocumentIndexStatus } from '../../types/reader';
import type {
  RagBatchMode,
  RagBatchRequest,
  RagBatchSelection,
} from '../../services/ragIndexStatus';
import { getFileNameFromPath } from '../../utils/text';
import { MissingCitedPapersModal } from './components/MissingCitedPapersModal';
import { DuplicateMergeModal } from './components/DuplicateMergeModal';
import { ComparisonMatrixModal } from './components/ComparisonMatrixModal';
import { ReadingAnalyticsModal } from './components/ReadingAnalyticsModal';
import { useTierTriageHotkeys } from './hooks/useTierTriageHotkeys';
import ImportConfirmationDialog from './components/ImportConfirmationDialog';
import CitationExportModal, { resolveCategoryPapersForExport } from './components/CitationExportModal';
import CitationImportModal, { OPEN_CITATION_IMPORT_MODAL_EVENT } from './components/CitationImportModal';
import LibraryConfirmDialog from './components/LibraryConfirmDialog';
import LibraryTextInputDialog from './components/LibraryTextInputDialog';
import LiteratureCategorySidebar from './components/LiteratureCategorySidebar';
import { useAttachmentRebuild } from './hooks/useAttachmentRebuild';
import { paperTranslatedPdfAttachment } from './literatureUi';
import { primaryPdf } from './attachmentChange';
import type { AttachmentIntent } from './components/PaperAttachments';
import LiteraturePaperDetails from './components/LiteraturePaperDetails';
import TranslatedPdfLanguageBatchDialog from './components/TranslatedPdfLanguageBatchDialog';
import TranslatedPdfLanguageConfirmDialog from './components/TranslatedPdfLanguageConfirmDialog';
import LiteraturePaperList, {
  type LiteraturePaperListStatus,
  type LiteraturePaperRagStatus,
} from './components/LiteraturePaperList';
import {
  CATEGORY_SIDEBAR_DEFAULT_WIDTH,
  DETAILS_PANEL_DEFAULT_WIDTH,
  CATEGORY_SIDEBAR_WIDTH_STORAGE_KEY,
  DETAILS_PANEL_WIDTH_STORAGE_KEY,
  clampCategorySidebarWidth,
  clampDetailsPanelWidth,
  loadCategorySidebarWidth,
  loadDetailsPanelWidth,
  resolveLibraryResponsiveLayout,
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
import { useDetailsDrawerFocus } from './hooks/useDetailsDrawerFocus';
import { Menu, type MenuEntry } from '../../ui/menu';
import { toast } from '../../ui/toast';
import { usePaneResizeSession } from '../../ui/paneResizeSession';
import { useLibraryCatalog } from './hooks/useLibraryCatalog';
import { usePaperSelection } from './hooks/usePaperSelection';
import { useMetadataJobs } from './hooks/useMetadataJobs';
import { useImportFlow } from './hooks/useImportFlow';
import { usePdfAssetAudit } from './hooks/usePdfAssetAudit';
import { useBatchOperations, type LibraryConfirmDialogState } from './hooks/useBatchOperations';
import { useCategoryActions } from './hooks/useCategoryActions';
import { useSavedLibraryViews } from './hooks/useSavedLibraryViews';
import MetadataParseDialog from './dialogs/MetadataParseDialog';
import PdfAssetAuditDialog from './dialogs/PdfAssetAuditDialog';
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

interface LiteratureLibraryViewProps {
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
  const [categorySidebarWidth, setCategorySidebarWidth] = useState(loadCategorySidebarWidth);
  const [detailsPanelWidth, setDetailsPanelWidth] = useState(loadDetailsPanelWidth);
  const [containerWidth, setContainerWidth] = useState(0);
  const [detailsDrawerOpen, setDetailsDrawerOpen] = useState(false);
  const libraryRootRef = useRef<HTMLDivElement | null>(null);
  const detailsDrawerRef = useRef<HTMLDivElement | null>(null);
  const prevDetailsAsDrawerRef = useRef(false);
  const paneResizeSession = usePaneResizeSession();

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

  useEffect(() => {
    const element = libraryRootRef.current;
    if (!element) return undefined;
    const measure = () => {
      const width = Math.round(element.getBoundingClientRect().width || element.clientWidth || 0);
      setContainerWidth((current) => (current === width ? current : width));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver((entries) => {
      const entryWidth = entries[0]?.contentRect?.width;
      const width = Math.round(
        typeof entryWidth === 'number' && entryWidth > 0
          ? entryWidth
          : element.getBoundingClientRect().width || element.clientWidth || 0,
      );
      setContainerWidth((current) => (current === width ? current : width));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const responsiveLayout = useMemo(
    () => resolveLibraryResponsiveLayout(containerWidth, categorySidebarWidth, detailsPanelWidth),
    [categorySidebarWidth, containerWidth, detailsPanelWidth],
  );

  useEffect(() => {
    if (responsiveLayout.detailsAsDrawer !== prevDetailsAsDrawerRef.current) {
      prevDetailsAsDrawerRef.current = responsiveLayout.detailsAsDrawer;
      setDetailsDrawerOpen(false);
    }
  }, [responsiveLayout.detailsAsDrawer]);

  useDetailsDrawerFocus(responsiveLayout.detailsAsDrawer && detailsDrawerOpen, setDetailsDrawerOpen, libraryRootRef, detailsDrawerRef);
  const handleSelectPaperRow = handleSelectPaperWithModifiers;

  const persistCategorySidebarWidth = useCallback((width: number) => {
    try {
      localStorage.setItem(CATEGORY_SIDEBAR_WIDTH_STORAGE_KEY, String(width));
    } catch {
    }
  }, []);

  const persistDetailsPanelWidth = useCallback((width: number) => {
    try {
      localStorage.setItem(DETAILS_PANEL_WIDTH_STORAGE_KEY, String(width));
    } catch {
    }
  }, []);

  const commitCategorySidebarWidth = useCallback((width: number) => {
    const nextWidth = clampCategorySidebarWidth(width);
    const root = libraryRootRef.current;
    root?.style.setProperty('--library-category-width', `${nextWidth}px`);
    root?.style.removeProperty('--library-category-live');
    root?.querySelector<HTMLElement>('[data-library-resize-handle="category"]')
      ?.style.removeProperty('--library-category-live');
    root?.removeAttribute('data-pane-resizing-axis');
    persistCategorySidebarWidth(nextWidth);
    setCategorySidebarWidth(nextWidth);
  }, [persistCategorySidebarWidth]);

  const commitDetailsPanelWidth = useCallback((width: number) => {
    const nextWidth = clampDetailsPanelWidth(width);
    const root = libraryRootRef.current;
    root?.style.setProperty('--library-details-width', `${nextWidth}px`);
    root?.style.removeProperty('--library-details-live');
    root?.querySelector<HTMLElement>('[data-library-resize-handle="details"]')
      ?.style.removeProperty('--library-details-live');
    root?.removeAttribute('data-pane-resizing-axis');
    persistDetailsPanelWidth(nextWidth);
    setDetailsPanelWidth(nextWidth);
  }, [persistDetailsPanelWidth]);

  const handleStartCategorySidebarResize = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const root = libraryRootRef.current;
    if (!root) return;
    const startClientX = event.clientX;
    const startWidth = responsiveLayout.categoryWidth;
    const maxWidth = responsiveLayout.maxCategoryWidth;
    const isDrawerMode = responsiveLayout.detailsAsDrawer;
    const categoryHandle = root.querySelector<HTMLElement>(
      '[data-library-resize-handle="category"]',
    );
    paneResizeSession.begin<number>(event, {
      kind: isDrawerMode ? 'legacy' : 'library',
      root: isDrawerMode ? null : root,
      initial: startWidth,
      cursor: 'col-resize',
      onStart: () => {
        root.setAttribute('data-pane-resizing-axis', 'category');
        if (isDrawerMode) {
          root.style.setProperty('--library-category-width', `${startWidth}px`);
        } else {
          root.style.setProperty('--library-category-live', `${startWidth}px`);
          categoryHandle?.style.setProperty('--library-category-live', `${startWidth}px`);
        }
      },
      resolve: (moveEvent) => startWidth + moveEvent.clientX - startClientX,
      clamp: (width) => Math.min(clampCategorySidebarWidth(width), maxWidth),
      preview: (width) => {
        if (isDrawerMode) {
          root.style.setProperty('--library-category-width', `${width}px`);
        } else {
          root.style.setProperty('--library-category-live', `${width}px`);
          categoryHandle?.style.setProperty('--library-category-live', `${width}px`);
        }
      },
      commit: commitCategorySidebarWidth,
      cancel: () => {
        if (isDrawerMode) {
          root.style.setProperty('--library-category-width', `${startWidth}px`);
        } else {
          root.style.removeProperty('--library-category-live');
          categoryHandle?.style.removeProperty('--library-category-live');
        }
        root.removeAttribute('data-pane-resizing-axis');
      },
    });
  }, [
    commitCategorySidebarWidth,
    paneResizeSession,
    responsiveLayout.categoryWidth,
    responsiveLayout.detailsAsDrawer,
    responsiveLayout.maxCategoryWidth,
  ]);

  const handleStartDetailsPanelResize = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const root = libraryRootRef.current;
    if (!root || responsiveLayout.detailsAsDrawer) return;
    const startClientX = event.clientX;
    const startWidth = responsiveLayout.detailsWidth;
    const maxWidth = responsiveLayout.maxDetailsWidth;
    const detailsHandle = root.querySelector<HTMLElement>(
      '[data-library-resize-handle="details"]',
    );
    paneResizeSession.begin<number>(event, {
      kind: 'library',
      root,
      initial: startWidth,
      cursor: 'col-resize',
      onStart: () => {
        root.setAttribute('data-pane-resizing-axis', 'details');
        root.style.setProperty('--library-details-live', `${startWidth}px`);
        detailsHandle?.style.setProperty('--library-details-live', `${startWidth}px`);
      },
      resolve: (moveEvent) => startWidth + startClientX - moveEvent.clientX,
      clamp: (width) => Math.min(clampDetailsPanelWidth(width), maxWidth),
      preview: (width) => {
        root.style.setProperty('--library-details-live', `${width}px`);
        detailsHandle?.style.setProperty('--library-details-live', `${width}px`);
      },
      commit: commitDetailsPanelWidth,
      cancel: () => {
        root.style.removeProperty('--library-details-live');
        detailsHandle?.style.removeProperty('--library-details-live');
        root.removeAttribute('data-pane-resizing-axis');
      },
    });
  }, [
    commitDetailsPanelWidth,
    paneResizeSession,
    responsiveLayout.detailsAsDrawer,
    responsiveLayout.detailsWidth,
    responsiveLayout.maxDetailsWidth,
  ]);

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

  const runPaperMenuAction = (action: (paper: LiteraturePaper) => void) => {
    const paper = paperContextMenu?.paper;
    setPaperContextMenu(null);
    if (demoMode) {
      showDemoLockedMessage();
      return;
    }
    if (paper) action(paper);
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
      const selection = await onPreviewBatchRagIndex({ mode, paperIds });
      if (!selection) {
        setStatusMessage(l(
          '请先在设置中启用本地 RAG 并完成 Embedding 配置。',
          'Enable local RAG and finish the embedding configuration in settings first.',
        ));
        return;
      }
      if (selection.candidateIds.length === 0) {
        if (mode === 'parse-updated') {
          const checkedReady = selection.parseUpdated?.checkedReady ?? 0;
          setStatusMessage(l(
            `已本地检查 ${checkedReady} 篇已就绪文献，均与当前解析/清洗结果一致，无需刷新。`,
            `Checked ${checkedReady} ready papers locally — all match current parsed/cleaned content; no refresh needed.`,
          ));
          return;
        }
        const skipped = selection.skipped;
        setStatusMessage(l(
          `选中范围内没有可索引的文献（未解析 ${skipped.unparsed}，已排除 ${skipped.excluded}，已就绪 ${skipped.ready}，待索引 ${skipped.pending}）。`,
          `No indexable papers in the selection (${skipped.unparsed} unparsed, ${skipped.excluded} excluded, ${skipped.ready} ready, ${skipped.pending} pending).`,
        ));
        return;
      }
      setConfirmDialog({ kind: 'batch-rag-index', paperIds, mode, selection });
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

  const handleToggleFavoriteFromContextMenu = () => {
    if (demoMode) {
      showDemoLockedMessage();
      setPaperContextMenu(null);
      return;
    }

    const paper = paperContextMenu?.paper;

    setPaperContextMenu(null);

    if (!paper) {
      return;
    }

    void metadataJobs.handleToggleFavorite(paper);
  };

  const handleDeletePaperFromContextMenu = () => {
    const paper = paperContextMenu?.paper;

    setPaperContextMenu(null);

    if (paper) {
      batch.handleDeletePaper(paper);
    }
  };

  const paperFileLocationEntries = usePaperFileLocationMenu({
    paper: paperContextMenu?.paper ?? null,
    storageDir: libraryStorageDir,
    mineruCacheDir,
    autoLoadSiblingJson,
    l,
  });

  const paperContextMenuEntries = (): MenuEntry[] => {
    if (!paperContextMenu) {
      return [];
    }

    const paper = paperContextMenu.paper;
    const original = primaryPdf(paper);
    const entries: MenuEntry[] = [
      ...(selectedCount < 2 ? [{
        id: 'manage-attachments',
        label: !original ? l('添加原文 PDF', 'Add original PDF')
          : original.missing ? l('重新定位原文 PDF', 'Relocate original PDF') : l('管理附件', 'Manage attachments'),
        disabled: demoMode || paperSaving,
        onSelect: () => {
          handleSelectPaperRow(paper.id);
          if (responsiveLayout.detailsAsDrawer) setDetailsDrawerOpen(true);
          setAttachmentIntent({
            paperId: paper.id,
            action: !original ? 'attach-original' : original.missing ? 'relocate' : undefined,
            attachmentId: original?.id,
          });
        },
      }] : []),
      {
        id: 'toggle-favorite',
        label: paper.isFavorite
          ? l('取消收藏', 'Remove from Favorites')
          : l('加入收藏', 'Add to Favorites'),
        disabled: paperSaving,
        icon: (
          <Star
            className="h-4 w-4 text-[var(--pq-warning)]"
            fill={paper.isFavorite ? 'currentColor' : 'none'}
            strokeWidth={1.9}
          />
        ),
        onSelect: handleToggleFavoriteFromContextMenu,
      },
      {
        id: 'add-tag',
        label: l('添加自定义标签', 'Add Custom Tag'),
        icon: <Tag className="h-4 w-4 text-[var(--pq-info)]" strokeWidth={1.9} />,
        onSelect: () => runPaperMenuAction(metadataJobs.setTagDialogPaper),
      },
      { type: 'separator', id: 'paper-tier-separator' },
      ...getPaperTierOptions(l).map(({ tier, label }): MenuEntry => ({
        id: `set-tier-${tier}`,
        label: l(`分档：${label}`, `Tier: ${label}`),
        checked: paper.tier === tier,
        disabled: paperSaving || demoMode,
        icon: paper.tier === tier ? <Check className="h-4 w-4 text-[var(--pq-accent)]" strokeWidth={2} /> : undefined,
        onSelect: () => {
          setPaperContextMenu(null);
          void metadataJobs.handleSetPaperTier(paper, paper.tier === tier ? null : tier);
        },
      })),
      ...(paper.tier ? [{
        id: 'clear-tier',
        label: l('清除分档', 'Clear Tier'),
        disabled: paperSaving || demoMode,
        onSelect: () => {
          setPaperContextMenu(null);
          void metadataJobs.handleSetPaperTier(paper, null);
        },
      }] : []),
      { type: 'separator', id: 'paper-tier-end-separator' },
      {
        id: 'parse-metadata',
        label: l('解析元数据', 'Parse Metadata'),
        icon: <Sparkles className="h-4 w-4 text-[var(--pq-accent)]" strokeWidth={1.9} />,
        onSelect: () => runPaperMenuAction(item => {
          metadataJobs.setMetadataDialog({ paper: item, title: item.title, doi: item.doi ?? '' });
        }),
      },
      {
        id: 'open-in-graph',
        label: l('在知识图谱中查看', 'View in Knowledge Graph'),
        icon: <GitBranch className="h-4 w-4 text-[var(--pq-text-muted)]" strokeWidth={1.9} />,
        onSelect: () => {
          setPaperContextMenu(null);
          emitOpenGraphFocus({ paperId: paper.id });
        },
      },
      {
        id: 'rag-membership',
        label: paper.ragEnabled === false
          ? l('加入本地知识库', 'Include in Local Knowledge Base')
          : l('移出本地知识库', 'Exclude from Local Knowledge Base'),
        disabled: paperSaving || batchWorking,
        icon: (
          <Database
            className="h-4 w-4 text-[var(--pq-text-muted)] dark:text-[var(--pq-text-faint)]"
            strokeWidth={1.9}
          />
        ),
        onSelect: () => {
          setPaperContextMenu(null);
          void batch.applyRagMembership([paper.id], paper.ragEnabled === false);
        },
      },
    ];

    if (ragIndexAvailable && onIndexPaperRag) {
      const ragStatus = ragBadgeByDocumentKey?.[paper.id] ?? 'none';
      entries.push({
        id: 'rag-index',
        label: ragIndexingDocumentKey === paper.id
          ? l('RAG 索引中…', 'Indexing…')
          : ragStatus === 'failed'
            ? l('重试 RAG 索引', 'Retry RAG indexing')
            : ragStatus === 'stale'
              ? l('更新 RAG 索引', 'Update RAG index')
              : ragStatus === 'none'
                ? l('建立 RAG 索引', 'Build RAG index')
                : l('重建 RAG 索引', 'Rebuild RAG index'),
        disabled: ragIndexingDocumentKey === paper.id || paper.ragEnabled === false,
        icon: <Database className="h-4 w-4 text-[var(--pq-accent)]" strokeWidth={1.9} />,
        onSelect: () => runPaperMenuAction(item => onIndexPaperRag?.(item.id)),
      });
    }

    entries.push(...paperFileLocationEntries);

    entries.push(
      { type: 'separator', id: 'delete-paper-separator' },
      ...(userCategory ? [{
        id: 'remove-paper-from-category', label: l('从当前分类移出', 'Remove from this category'),
        disabled: demoMode || paperSaving || batchWorking || !paper.categoryIds.includes(userCategory.id),
        onSelect: () => requestCategoryRemoval([paper.id]),
      }] : []),
      {
        id: 'delete-paper',
        label: l('永久删除文献…', 'Permanently delete paper…'),
        tone: 'danger',
        icon: <Trash2 className="h-4 w-4" strokeWidth={1.9} />,
        onSelect: handleDeletePaperFromContextMenu,
      },
    );

    return entries;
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

  const userCategory = catalog.selectedCategory && !catalog.selectedCategory.isSystem && !activeSavedViewId
    ? catalog.selectedCategory : null;
  const requestCategoryRemoval = (paperIds: string[]) => {
    if (userCategory && paperIds.length) setConfirmDialog({ kind: 'remove-from-category', category: userCategory, paperIds });
  };

  const batchMoreMenuEntries = (): MenuEntry[] => {
    const runWithSelected = (action: (resolved: LiteraturePaper[]) => void) => {
      void resolveSelectedPapers(paperSelectionRef.current.ids)
        .then(action)
        .catch((nextError) => {
          const message = nextError instanceof Error ? nextError.message : l('读取选中文献失败', 'Failed to load the selected papers');
          setError(message);
          setStatusMessage(message);
        });
    };
    const tierOptions: Array<[PaperTier | null, string]> = [
      ['T1', l('设为分档：T1 核心精读', 'Set Tier: T1 Core')],
      ['T2', l('设为分档：T2 重点参考', 'Set Tier: T2 Important')],
      ['T3', l('设为分档：T3 一般了解', 'Set Tier: T3 Background')],
      ['ref', l('设为分档：ref 工具参考', 'Set Tier: ref Reference')],
      ['archive', l('设为分档：archive 仅存档', 'Set Tier: archive Archive')],
      [null, l('清除分档', 'Clear Tier')],
    ];
    const ragModes: Array<[RagBatchMode, string]> = [
      ['missing', l('本地知识库：补建未建立', 'Local knowledge base: Build missing')],
      ['failed', l('本地知识库：重试失败', 'Local knowledge base: Retry failed')],
      ['stale', l('本地知识库：更新过期', 'Local knowledge base: Update stale')],
      ['parse-updated', l('本地知识库：检查解析更新并刷新', 'Local knowledge base: Refresh parse-updated')],
      ['rebuild', l('本地知识库：重建全部', 'Local knowledge base: Rebuild all')],
    ];
    return [
      ...(userCategory ? [{
        id: 'batch-delete-permanently', label: l('永久删除选中文献…', 'Permanently delete selected papers…'),
        disabled: demoMode || batchWorking, onSelect: batch.handleBatchDeletePapers,
      }] : []),
      { id: 'batch-favorite', label: l('收藏', 'Favorite'), disabled: batchWorking, onSelect: () => { void batch.handleBatchSetFavorite(true); } },
      { id: 'batch-export-citations', label: l('导出多格式引文…', 'Export Citations…'), disabled: batchWorking, onSelect: handleOpenBatchCitationExport },
      ...(onBatchTranslatePaperTitles ? [{
        id: 'batch-translate-titles',
        label: l('翻译标题', 'Translate Titles'),
        disabled: batchWorking || batchTitleTranslationRunning || demoMode,
        onSelect: () => runWithSelected((resolved) => onBatchTranslatePaperTitles(resolved)),
      }] : []),
      ...(onBatchExportBib ? [
        { id: 'export-bib-merged', label: l('导出 Bib（合并单文件）', 'Export Bib (Merge into one .bib)'), disabled: batchWorking, onSelect: () => runWithSelected((resolved) => onBatchExportBib(resolved, 'merged')) },
        { id: 'export-bib-separate', label: l('导出 Bib（每篇一个）', 'Export Bib (One .bib per paper)'), disabled: batchWorking, onSelect: () => runWithSelected((resolved) => onBatchExportBib(resolved, 'separate')) },
      ] : []),
      { type: 'separator', id: 'batch-tier-separator' },
      ...tierOptions.map(([tier, label]) => ({
        id: `batch-tier-${tier ?? 'clear'}`,
        label,
        disabled: batchWorking || demoMode,
        onSelect: () => { void batch.handleBatchSetTier(tier); },
      })),
      ...(onPreviewBatchRagIndex ? [
        { type: 'separator' as const, id: 'batch-rag-separator' },
        ...ragModes.map(([mode, label]) => ({
          id: `batch-rag-${mode}`,
          label,
          disabled: batchWorking || ragIndexRunning || demoMode,
          onSelect: () => { void openBatchRagIndexConfirm(mode); },
        })),
      ] : []),
      { type: 'separator', id: 'batch-files-separator' },
      { id: 'batch-translated-pdf-language', label: l('设置译版语言', 'Set translated PDF language'), disabled: batchWorking || demoMode, onSelect: () => { void batch.handleBeginBatchTranslatedPdfLanguage(); } },
      { id: 'batch-check-pdfs', label: l('PDF 批量校验…', 'Batch PDF check…'), disabled: batchWorking || demoMode,
        onSelect: () => {
          setQualitySelection([...paperSelectionRef.current.ids]);
          setResearch('pdf-quality');
        },
      },
      { id: 'batch-normalize-filenames', label: l('规范化文件名…', 'Normalize Filenames…'), disabled: batchWorking || demoMode, onSelect: () => { void batch.handleOpenBatchPdfNormalizeDialog(); } },
    ];
  };

  const detailsPaneContent = selectedCount >= 2 ? (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto p-4">
      <div className="rounded-[22px] border border-[var(--pq-border)] bg-[var(--pq-bg-elevated)] p-4">
        <div className="text-xs font-semibold uppercase tracking-[0.18em] text-[var(--pq-text-faint)]">
          {l('批量操作', 'Batch Operations')}
        </div>
        <div className="mt-2 text-base font-semibold">
          {l(`已选择 ${selectedCount} 篇文献`, `${selectedCount} papers selected`)}
        </div>
        <p className="mt-2 text-sm leading-6 text-[var(--pq-text-muted)]">
          {l(
            '使用列表顶部的批量工具栏执行移动分类、知识库成员切换、更多批量操作或删除。再次普通点击任一篇文献可退出多选。',
            'Use the batch toolbar above the list to move categories, update KB membership, open more batch actions, or delete. Click any paper normally to exit multi-select.',
          )}
        </p>
        <ul className="mt-3 max-h-72 space-y-1.5 overflow-y-auto text-sm text-[var(--pq-text-muted)]">
          {multiSelectedPapers.slice(0, 12).map((paper) => (
            <li key={paper.id} className="truncate">
              · {paper.title}
            </li>
          ))}
          {selectedCount > multiSelectedPapers.slice(0, 12).length ? (
            <li className="text-[var(--pq-text-faint)]">
              {l(`… 等 ${selectedCount} 篇`, `… and ${selectedCount} papers`)}
            </li>
          ) : null}
        </ul>
      </div>
    </div>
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
          <div
            data-library-batch-bar
            className="flex flex-nowrap items-center gap-1.5 overflow-hidden border-b border-[var(--pq-border)] bg-[var(--pq-accent-soft)] px-3 py-1.5"
          >
            <span className="shrink-0 whitespace-nowrap text-xs font-semibold text-[var(--pq-accent)]">
              {l(`已选 ${selectedCount} 篇`, `${selectedCount} selected`)}
            </span>
            <div className="mx-0.5 h-4 w-px shrink-0 bg-[var(--pq-border)]" />
            <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto">
              <select
                value=""
                disabled={batchWorking}
                onChange={(event) => {
                  const categoryId = event.target.value;
                  event.target.value = '';
                  if (categoryId) {
                    void batch.handleBatchMoveToCategory(categoryId);
                  }
                }}
                aria-label={l('添加到分类', 'Add to category')}
                className="pq-input h-7 max-w-[112px] shrink-0 px-2 text-xs disabled:opacity-50"
                title={l('添加到分类', 'Add to category')}
              >
                <option value="">{l('添加到分类…', 'Add to…')}</option>
                {flatCategories
                  .filter((category) => !category.isSystem)
                  .map((category) => (
                    <option key={category.id} value={category.id}>
                      {'\u00a0\u00a0'.repeat(Math.min(category.depth, 6))}{category.name}
                    </option>
                  ))}
              </select>
              <Button size="sm"
                type="button"
                disabled={batchWorking || demoMode}
                onClick={batch.handleBatchIncludeRag}
              >
                {l('加入本地知识库', 'Include in KB')}
              </Button>
              <Button size="sm"
                type="button"
                disabled={batchWorking || demoMode}
                onClick={batch.handleBatchExcludeRag}
              >
                {l('移出本地知识库', 'Exclude from KB')}
              </Button>
              <Button size="sm" disabled={batchWorking || demoMode} onClick={() => setResearch('matrix')}>{l('对比矩阵', 'Compare')}</Button>
              <Button size="sm" type="button" data-batch-export-citations disabled={batchWorking} onClick={handleOpenBatchCitationExport}>
                {l('导出引文', 'Cite')}
              </Button>
              <Button size="sm"
                type="button"
                data-batch-more-actions
                disabled={batchWorking}
                aria-haspopup="menu"
                aria-expanded={Boolean(batchMoreMenu)}
                onClick={(event) => {
                  const rect = event.currentTarget.getBoundingClientRect();
                  setBatchMoreMenu((current) => (
                    current ? null : { x: rect.left, y: rect.bottom + 4, anchor: event.currentTarget }
                  ));
                }}
              >
                <span>{l('更多批量操作', 'More batch actions')}</span>
                <ChevronDown aria-hidden="true" className="h-3.5 w-3.5 shrink-0 opacity-75" strokeWidth={2} />
              </Button>
            </div>
            <Button size="sm"
              type="button"
              disabled={batchWorking || demoMode}
              onClick={() => userCategory ? requestCategoryRemoval(paperSelectionRef.current.ids) : batch.handleBatchDeletePapers()}
              className="text-[var(--pq-danger)]"
            >
              {userCategory ? l('移出分类', 'Remove') : l('删除', 'Delete')}
            </Button>
            <Button size="sm"
              type="button"
              disabled={batchWorking}
              onClick={clearMultiSelection}
            >
              {l('取消选择', 'Clear')}
            </Button>
          </div>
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
              onClick={() => setDetailsDrawerOpen((open) => !open)}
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
            onToggleSelectAll={() => void handleToggleSelectAll()}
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
        <div className="mx-auto h-full w-px bg-[var(--pq-surface-3)] hover:bg-[var(--pq-accent-bg)] group-data-[pane-resizing-axis=category]/library:bg-[var(--pq-accent)] group-data-[pane-resizing-axis=category]/library:shadow-[0_0_0_3px_rgba(45,212,191,0.16)]" />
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
            <div className="mx-auto h-full w-px bg-[var(--pq-surface-3)] hover:bg-[var(--pq-accent-bg)] group-data-[pane-resizing-axis=details]/library:bg-[var(--pq-accent)] group-data-[pane-resizing-axis=details]/library:shadow-[0_0_0_3px_rgba(45,212,191,0.16)]" />
          </div>
        </>
      ) : detailsDrawerOpen ? (
        <>
          <div
            data-library-details-backdrop
            aria-hidden="true"
            onClick={() => setDetailsDrawerOpen(false)}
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
              <IconButton size="sm"
                data-library-close-details-drawer
                onClick={() => setDetailsDrawerOpen(false)}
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

      {metadataJobs.translatedPdfAttachDraft ? <TranslatedPdfLanguageConfirmDialog
        replacing={Boolean(paperTranslatedPdfAttachment(metadataJobs.translatedPdfAttachDraft.paper, libraryStorageDir))}
        paperTitle={metadataJobs.translatedPdfAttachDraft.paper.title}
        fileName={getFileNameFromPath(metadataJobs.translatedPdfAttachDraft.sourcePath)}
        busy={paperSaving}
        onClose={() => metadataJobs.setTranslatedPdfAttachDraft(null)}
        onConfirm={metadataJobs.handleConfirmTranslatedPdfAttach}
      /> : null}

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
        onApplied={() => {
          pdfNamingSync.dismissPrompt();
          return catalog.refreshAll();
        }}
      />

      <AuthorAliasWorkbenchModal open={authorAliasesOpen} onClose={() => setAuthorAliasesOpen(false)} onChanged={() => { void catalog.refreshAll(); }} />
      <CitationExportModal open={citationExportState !== null} papers={citationExportState?.papers ?? []} category={citationExportState?.category ?? null} onClose={() => setCitationExportState(null)} />
      <CitationImportModal open={citationImportOpen} categories={categories} defaultCategoryId={selectedCategoryId} demoMode={demoMode} existingPapersOverride={demoLibrary ? demoLibrary.papers : null} onClose={() => setCitationImportOpen(false)} onImported={() => refreshAll()} />

      <LibraryTextInputDialog
        open={categoryActions.categoryNameDialog !== null}
        title={
          categoryActions.categoryNameDialog?.mode === 'rename'
            ? l('重命名分类', 'Rename Category')
            : categoryActions.categoryNameDialog?.parentCategory
              ? l('新建子分类', 'New Subcategory')
              : l('新建分类', 'New Category')
        }
        description={
          categoryActions.categoryNameDialog?.mode === 'create' && categoryActions.categoryNameDialog.parentCategory
            ? l(`在“${categoryActions.categoryNameDialog.parentCategory.name}”下创建子分类。`, `Create a subcategory under "${categoryActions.categoryNameDialog.parentCategory.name}".`,
              )
            : categoryActions.categoryNameDialog?.mode === 'create'
              ? l('分类会显示在文库目录树中，可通过拖拽调整位置。', 'The category will appear in the library tree and can be rearranged by drag and drop.')
              : l('只会修改分类名称，不会移动或删除 PDF 文件。', 'Only the category name changes. Paper files are not moved or deleted.')
        }
        label={l('分类名称', 'Category Name')}
        initialValue={categoryActions.categoryNameDialog?.mode === 'rename' ? categoryActions.categoryNameDialog.category.name : ''}
        placeholder={l('例如：文献综述', 'e.g. Literature Review')}
        confirmLabel={categoryActions.categoryNameDialog?.mode === 'rename' ? l('保存', 'Save') : l('创建', 'Create')}
        cancelLabel={l('取消', 'Cancel')}
        busy={dialogBusy}
        validate={(trimmedValue) => {
          const dialog = categoryActions.categoryNameDialog;
          if (!dialog) return null;
          const targetParentId = dialog.mode === 'create'
            ? dialog.parentCategory?.id ?? null
            : dialog.category.parentId ?? null;
          const excludeId = dialog.mode === 'rename' ? dialog.category.id : null;
          const normalized = trimmedValue.toLocaleLowerCase();
          const duplicate = categories.some(
            (item) =>
              !item.isSystem
              && item.id !== excludeId
              && (item.parentId ?? null) === targetParentId
              && item.name.trim().toLocaleLowerCase() === normalized,
          );
          return duplicate
            ? l(
                `同级分类“${trimmedValue}”已存在，请使用其他名称`,
                `Category "${trimmedValue}" already exists at this level.`,
              )
            : null;
        }}
        onClose={() => {
          if (!dialogBusy) {
            categoryActions.setCategoryNameDialog(null);
          }
        }}
        onSubmit={(value) => void categoryActions.handleSubmitCategoryName(value)}
      />

      <LibraryTextInputDialog
        open={savedViewDialog !== null}
        title={
          savedViewDialog?.mode === 'rename'
            ? l('重命名智能视图', 'Rename Smart View')
            : l('保存为智能视图', 'Save as Smart View')
        }
        description={
          savedViewDialog?.mode === 'rename'
            ? l('只修改视图名称，不改变已保存的筛选条件。', 'Only the view name changes; saved filter rules remain unchanged.')
            : l('将当前筛选与排序条件保存为可一键复用的智能视图（同步可用于侧边栏 QA 检索范围）。', 'Save current filters and sort order as a reusable Smart View (also selectable as a QA retrieval scope).')
        }
        label={l('视图名称', 'View Name')}
        initialValue={savedViewDialog?.mode === 'rename' ? savedViewDialog.view.name : ''}
        placeholder={l('例如：T1 核心噪声机理', 'e.g. T1 Core Aeroacoustics')}
        confirmLabel={savedViewDialog?.mode === 'rename' ? l('保存', 'Save') : l('创建视图', 'Save View')}
        cancelLabel={l('取消', 'Cancel')}
        busy={dialogBusy}
        onClose={() => {
          if (!dialogBusy) setSavedViewDialog(null);
        }}
        onSubmit={(value) => void handleSubmitSavedViewName(value)}
      />

      <LibraryTextInputDialog
        open={metadataJobs.tagDialogPaper !== null}
        title={l('添加自定义标签', 'Add Custom Tag')}
        description={
          metadataJobs.tagDialogPaper
            ? l(`为“${metadataJobs.tagDialogPaper.title}”添加自定义标签。状态徽章不会保存为文献标签。`, `Add a custom tag to "${metadataJobs.tagDialogPaper.title}". Status badges are not saved as paper tags.`,
              )
            : ''
        }
        label={l('标签名称', 'Tag Name')}
        initialValue=""
        placeholder={l('例如：待读 / 方法 / 综述', 'e.g. To Read / Method / Review')}
        confirmLabel={l('添加', 'Add')}
        cancelLabel={l('取消', 'Cancel')}
        busy={dialogBusy}
        onClose={() => {
          if (!dialogBusy) {
            metadataJobs.setTagDialogPaper(null);
          }
        }}
        onSubmit={(value) => void metadataJobs.handleSubmitPaperTag(value)}
      />

      <LibraryConfirmDialog
        open={confirmDialog !== null}
        deleteFiles={confirmDialog?.kind === 'delete-paper' || confirmDialog?.kind === 'delete-papers' ? confirmDialog.deleteFiles : undefined}
        onDeleteFilesChange={deleteFiles => setConfirmDialog(current =>
          current?.kind === 'delete-paper' || current?.kind === 'delete-papers' ? { ...current, deleteFiles } : current)}
        title={
          confirmDialog?.kind === 'remove-from-category'
            ? l('从当前分类移出', 'Remove from this category')
            : confirmDialog?.kind === 'delete-category'
            ? l('删除分类', 'Delete Category')
            : confirmDialog?.kind === 'remove-translated-pdf'
              ? l('移除翻译版 PDF', 'Remove Translated PDF')
              : confirmDialog?.kind === 'delete-papers'
                ? l('批量删除文献', 'Delete Selected Papers')
                : confirmDialog?.kind === 'clear-paper-rag-index'
                  ? l('清除 RAG 索引', 'Clear RAG Index')
                  : confirmDialog?.kind === 'batch-rag-index'
                    ? l('批量建立 RAG 索引', 'Batch RAG Indexing')
                    : l('删除文献', 'Delete Paper')
        }
        description={
          confirmDialog?.kind === 'remove-from-category'
            ? l(`移除所选 ${confirmDialog.paperIds.length} 篇文献与「${confirmDialog.category.name}」的直接分类关系？子分类、其他分类、记录和附件均保留。`, `Remove direct membership in "${confirmDialog.category.name}" for ${confirmDialog.paperIds.length} selected papers? Subcategory and other memberships, records and files are preserved.`)
            : confirmDialog?.kind === 'delete-category'
            ? l(`删除分类“${confirmDialog.category.name}”及其所有子分类？这只会移除分类关系，不会删除磁盘上的 PDF 文件。`, `Delete category "${confirmDialog.category.name}" and all subcategories? This only removes category relations and does not delete PDF files on disk.`,
              )
            : confirmDialog?.kind === 'delete-papers'
              ? l(`永久删除选中的 ${confirmDialog.paperIds.length} 篇文献记录？`, `Permanently delete ${confirmDialog.paperIds.length} selected records?`)
              : confirmDialog?.kind === 'delete-paper'
                ? l(`永久删除「${confirmDialog.paper.title}」的文献记录？`, `Permanently delete the record for "${confirmDialog.paper.title}"?`)
              : confirmDialog?.kind === 'remove-translated-pdf'
                ? l(`移除“${confirmDialog.paper.title}”的翻译版 PDF（${confirmDialog.fileName}）？文献库中的副本文件会被删除，原始 PDF 不受影响。`, `Remove the translated PDF (${confirmDialog.fileName}) for "${confirmDialog.paper.title}"? The stored copy will be deleted. The original PDF is not affected.`,
                  )
                : confirmDialog?.kind === 'clear-paper-rag-index'
                  ? l(
                    `永久清除“${confirmDialog.paper.title}”的本地 RAG 索引以释放存储空间？PDF 附件、MinerU 解析缓存、笔记以及是否参与知识库的设置都会保留；之后可随时重新建立索引。`,
                    `Permanently clear the local RAG index for "${confirmDialog.paper.title}" to free storage space? Its PDF, MinerU cache, notes, and knowledge base membership setting are kept; you can rebuild the index anytime.`,
                  )
                  : confirmDialog?.kind === 'batch-rag-index'
                      ? confirmDialog.mode === 'parse-updated'
                        ? l(
                          `已本地核对 ${confirmDialog.selection.parseUpdated?.checkedReady ?? confirmDialog.selection.candidateIds.length} 篇已就绪文献，发现 ${confirmDialog.selection.candidateIds.length} 篇受解析修复/清洗更新影响（含 PDF.js 修复 ${confirmDialog.selection.parseUpdated?.pdfjsRepairedCount ?? 0} 篇、手工编辑 ${confirmDialog.selection.parseUpdated?.parseEditedCount ?? 0} 篇）。确认后将仅对这 ${confirmDialog.selection.candidateIds.length} 篇调用 Embedding 服务刷新索引。`,
                          `Checked ${confirmDialog.selection.parseUpdated?.checkedReady ?? confirmDialog.selection.candidateIds.length} ready papers locally and found ${confirmDialog.selection.candidateIds.length} affected by parse/cleaning updates (${confirmDialog.selection.parseUpdated?.pdfjsRepairedCount ?? 0} with PDF.js repair, ${confirmDialog.selection.parseUpdated?.parseEditedCount ?? 0} with manual edits). Confirm to call the embedding service for only these ${confirmDialog.selection.candidateIds.length} papers.`,
                        )
                        : l(
                          `将处理 ${confirmDialog.selection.candidateIds.length} 篇文献并调用 Embedding 服务。跳过：未解析 ${confirmDialog.selection.skipped.unparsed}、已排除 ${confirmDialog.selection.skipped.excluded}、已就绪 ${confirmDialog.selection.skipped.ready}、待索引 ${confirmDialog.selection.skipped.pending}、其他 ${confirmDialog.selection.skipped.other}。执行后可在批量栏暂停或取消。`,
                          `This will process ${confirmDialog.selection.candidateIds.length} papers and call the embedding service. Skipped: ${confirmDialog.selection.skipped.unparsed} unparsed, ${confirmDialog.selection.skipped.excluded} excluded, ${confirmDialog.selection.skipped.ready} ready, ${confirmDialog.selection.skipped.pending} pending, ${confirmDialog.selection.skipped.other} other. You can pause or cancel from the batch bar.`,
                        )
                      : ''
        }
        confirmLabel={
          confirmDialog?.kind === 'remove-from-category' ? l('移出分类', 'Remove') : confirmDialog?.kind === 'batch-rag-index'
            ? l('开始索引', 'Start indexing')
            : confirmDialog?.kind === 'clear-paper-rag-index'
              ? l('清除索引', 'Clear index')
              : confirmDialog?.kind === 'remove-translated-pdf'
                ? l('移除', 'Remove')
                : l('删除', 'Delete')
        }
        cancelLabel={l('取消', 'Cancel')}
        busy={dialogBusy}
        danger={confirmDialog?.kind !== 'batch-rag-index'}
        onClose={() => {
          if (!dialogBusy) {
            setConfirmDialog(null);
          }
        }}
        onConfirm={() => {
          if (!confirmDialog) {
            return;
          }

          if (confirmDialog.kind === 'remove-from-category') {
            void batch.removeFromCategory(confirmDialog.category, confirmDialog.paperIds);
            return;
          }

          if (confirmDialog.kind === 'delete-category') {
            void categoryActions.deleteCategoryAfterConfirm(confirmDialog.category);
            return;
          }

          if (confirmDialog.kind === 'remove-translated-pdf') {
            void metadataJobs.removeTranslatedPdfAfterConfirm(confirmDialog.attachmentId);
            return;
          }

          if (confirmDialog.kind === 'delete-papers') {
            void batch.deletePapersAfterConfirm(confirmDialog.paperIds, confirmDialog.deleteFiles);
            return;
          }

          if (confirmDialog.kind === 'clear-paper-rag-index') {
            void clearPaperRagIndexAfterConfirm(confirmDialog.paper);
            return;
          }

          if (confirmDialog.kind === 'batch-rag-index') {
            const request = {
              mode: confirmDialog.mode === 'parse-updated' ? ('rebuild' as const) : confirmDialog.mode,
              paperIds: confirmDialog.selection.candidateIds,
            };
            setConfirmDialog(null);
            onBatchRagIndex?.(request);
            return;
          }

          void batch.deletePaperAfterConfirm(confirmDialog.paper, confirmDialog.deleteFiles);
        }}
      />
    </div>
  );
}

export default memo(LiteratureLibraryView);
