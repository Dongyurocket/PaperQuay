import type { ReactNode } from 'react';
import { hasVisibleReaderLayer } from '../reader/readerEscape';
import { IconButton } from '../../ui/button';
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { Bookmark, Images, ListTree } from 'lucide-react';
import 'pdfjs-dist/web/pdf_viewer.css';
import EmptyState from '../../components/EmptyState';
import { ContextMenu } from '../../components/ContextMenu';
import {
  getPdfReadingAppearancePreference,
  savePdfReadingAppearancePreference,
  subscribeAppSettings,
} from '../../app/settings/appSettingsCache';
import { registerCommands } from '../../ui/commands';
import type { MineruOutlineIndexItem } from '../reader/mineruSegments.ts';
import type { Note } from '../../types/notes';
import type {
  PaperAnnotation,
  PdfAreaCaptureResult,
  PdfBlockSelectContext,
  PdfHighlightTarget,
  PdfReadingAppearance,
  PdfReadingHeatmap,
  PdfScrollPosition,
  PdfSource,
  PositionedMineruBlock,
  TextSelectionPayload,
} from '../../types/reader';
import { setHoveredBlock } from '../../stores/useReaderHoverStore';
import { cn } from '../../utils/cn';
import { useLocaleText } from '../../i18n/uiLanguage';
import { emitToast, emitToastDismiss } from '../../ui/toastBridge';
import { PdfAnnotationsBookmarksSidebar } from './PdfAnnotationsBookmarksSidebar';
import { PdfAnnotationLayer, PdfSelectionActions, usePdfNotes, exportFlattenedPdf } from './PdfAnnotationLayer';
import { loadPdfAnnotationToolColors, PDF_ANNOTATION_COLOR_PRESETS } from './annotationColors';
import { buildPdfJsDocumentInit, getPdfSourceSignature } from './pdfDocumentSource';
import { PdfAreaCropOverlay } from './PdfAreaCropOverlay';
import {
  dispatchPdfFindClose,
  dispatchPdfFindQuery,
  INITIAL_PDF_FIND_MATCH_STATE,
  normalizePdfFindMatchesCount,
  PdfFindBar,
  reducePdfFindControlState,
  type PdfFindMatchState,
} from './PdfFindBar';
import { PdfPageOverlay } from './PdfPageOverlay';
import { PdfReadingHeatmapBar } from './PdfReadingHeatmapBar';
import { PdfThumbnailSidebar } from './PdfThumbnailSidebar';
import { PdfOutlinePanel } from './PdfOutlinePanel';
import {
  PdfViewerToolbar,
  type AnnotationEditorTool,
} from './PdfViewerToolbar';
import { getPdfZoomPresetValue, type PdfZoomPreset } from './toolbar/pdfToolbarLogic';
import { usePdfAnnotations } from './hooks/usePdfAnnotations';
import { usePdfBlockOverlay } from './hooks/usePdfBlockOverlay';
import {
  usePdfDocumentLifecycle,
  type PdfViewerLayoutApi,
} from './hooks/usePdfDocumentLifecycle';
import { usePdfOutline } from './hooks/usePdfOutline';
import { usePdfScrollRestore } from './hooks/usePdfScrollRestore';
import { usePdfSelection } from './hooks/usePdfSelection';
import { usePdfThumbnails } from './hooks/usePdfThumbnails';
import { isPaneResizeActive, RESIZE_END_EVENT } from '../../ui/paneResizeSession';

let pdfViewerToastSequence = 0;

const EMPTY_PAGE_BLOCKS: PositionedMineruBlock[] = [];
const EMPTY_PAGE_ANNOTATIONS: PaperAnnotation[] = [];
const EMPTY_PAGE_NOTES: Note[] = [];

export interface PdfViewerZoomController {
  zoomIn: () => void;
  zoomOut: () => void;
  setZoomPreset: (preset: PdfZoomPreset) => void;
}

interface PdfViewerProps {
  pane?: 'reader' | 'compare-original' | 'compare-translated';
  tabId?: string;
  blockById?: ReadonlyMap<string, PositionedMineruBlock>;
  onPageCountChange?: (pageCount: number) => void;
  onDocumentErrorChange?: (error: string) => void;
  /** 外部紧凑工具栏（如双 PDF 对照译文栏）使用的缩放控制句柄 */
  zoomControllerRef?: { current: PdfViewerZoomController | null };
  /** 实时回传 PDF.js 缩放文案，供外部紧凑工具栏显示 */
  onZoomLabelChange?: (zoomLabel: string) => void;
  source: PdfSource;
  pdfData: Uint8Array | null;
  scrollPosition?: PdfScrollPosition | null;
  /** 页码同步信号：token 变化时滚动到指定页（1-based），context 必须匹配当前 PDF */
  pageSyncSignal?: { context: string; page: number; pageOffsetRatio?: number; token: number } | null;
  /** 同步信号实际应用后的页码（已按目标 PDF 页数 clamp） */
  onPageSyncApplied?: (page: number, token: number) => void;
  readingHeatmap?: PdfReadingHeatmap | null;
  currentPdfName?: string;
  defaultSaveDirectory?: string;
  originalPdfPath?: string;
  translating?: boolean;
  translationProgressCompleted?: number;
  translationProgressTotal?: number;
  hideToolbar?: boolean;
  exitControl?: ReactNode;
  blocks: PositionedMineruBlock[];
  hiddenBlockIds?: ReadonlySet<string>;
  getBlockOverrideMarkdown?: (blockId: string) => string | undefined;
  mineruOutlineIndex?: readonly MineruOutlineIndexItem[] | null;
  annotations: PaperAnnotation[];
  activeBlockId: string | null;
  hoveredBlockId?: string | null;
  activeHighlight: PdfHighlightTarget | null;
  highlightScrollSignal?: number;
  selectedAnnotationId?: string | null;
  smoothScroll: boolean;
  active?: boolean;
  enableReadingHeatmap?: boolean;
  softPageShadow: boolean;
  readingAppearance?: PdfReadingAppearance;
  onReadingAppearanceChange?: (appearance: PdfReadingAppearance) => void;
  onCaptureAreaToQa?: (capture: PdfAreaCaptureResult) => void;
  onCaptureAreaToNote?: (capture: PdfAreaCaptureResult) => void;
  onBlockHover?: (block: PositionedMineruBlock | null) => void;
  onBlockSelect: (block: PositionedMineruBlock, context?: PdfBlockSelectContext) => void;
  /** 目录点击 MinerU 标题块时的跳转（父级复用结构块点击的激活+双侧同步逻辑） */
  onOutlineNavigateBlock?: (block: PositionedMineruBlock) => void;
  onAddBlockToNote?: (block: PositionedMineruBlock, selection: TextSelectionPayload) => void;
  onAskBlockInQa?: (block: PositionedMineruBlock) => void;
  blockClickOpensQuickActions?: boolean;
  onAnnotationSelect?: (annotationId: string) => void;
  annotationHost?: HTMLDivElement | null;
  onDismissAnnotation?: () => void;
  onTextSelect?: (selection: TextSelectionPayload) => void;
  /** 当前页变化通知（1-based），包括工具栏跳页和滚动换页 */
  onPageChange?: (page: number, pageOffsetRatio?: number) => void;
  onScrollPositionChange?: (position: PdfScrollPosition) => void;
  onReadingHeatmapChange?: (heatmap: PdfReadingHeatmap) => void;
  onSaveSuccess?: (path: string) => void;
}

function PdfViewer({
  pane = 'reader',
  tabId,
  blockById: externalBlockById,
  onPageCountChange,
  onDocumentErrorChange,
  zoomControllerRef,
  onZoomLabelChange,
  source,
  pdfData,
  scrollPosition = null,
  pageSyncSignal = null,
  onPageSyncApplied,
  readingHeatmap = null,
  currentPdfName = '',
  defaultSaveDirectory = '',
  originalPdfPath = '',
  translating = false,
  translationProgressCompleted = 0,
  translationProgressTotal = 0,
  hideToolbar = false,
  exitControl,
  blocks,
  hiddenBlockIds,
  getBlockOverrideMarkdown,
  mineruOutlineIndex,
  annotations,
  activeBlockId,
  hoveredBlockId = null,
  activeHighlight,
  highlightScrollSignal = 0,
  selectedAnnotationId = null,
  smoothScroll,
  active = true,
  enableReadingHeatmap = true,
  softPageShadow,
  readingAppearance,
  onReadingAppearanceChange,
  onCaptureAreaToQa,
  onCaptureAreaToNote,
  onBlockHover,
  onBlockSelect,
  onOutlineNavigateBlock,
  onAddBlockToNote,
  onAskBlockInQa,
  blockClickOpensQuickActions = false,
  onAnnotationSelect,
  annotationHost,
  onDismissAnnotation,
  onTextSelect,
  onPageChange,
  onScrollPositionChange,
  onReadingHeatmapChange,
  onSaveSuccess,
}: PdfViewerProps) {
  const l = useLocaleText();
  const documentInit = useMemo(() => buildPdfJsDocumentInit(source, pdfData), [pdfData, source]);
  // source 为空且由 pdfData 承载时，签名只由数据内容决定：重命名（currentPdfName）
  // 不能进入该分支的依赖，否则只会改文件名也会重新加载整份 PDF。
  const pdfNameFallback = !source && pdfData ? '' : currentPdfName;
  const sourceSignature = useMemo(
    () => getPdfSourceSignature(source, pdfNameFallback, pdfData),
    [pdfData, pdfNameFallback, source],
  );

  const containerRef = useRef<HTMLDivElement | null>(null);
  const thumbnailSidebarRef = useRef<HTMLElement | null>(null);
  const viewerRef = useRef<HTMLDivElement | null>(null);
  const lRef = useRef(l);
  const activeRef = useRef(active);
  const currentPageRef = useRef(1);
  const sourceSignatureRef = useRef('');
  // 原逻辑在「sourceSignature 变化」effect 内赋值。此处置于渲染期，使同一提交中
  // 先执行的生命周期重置效果即可读到新的 sourceKey，保持换源首帧的页码语义。
  sourceSignatureRef.current = sourceSignature;
  const restoredScrollKeyRef = useRef('');
  const lastPageSyncTokenRef = useRef(0);
  const editorToolRef = useRef<AnnotationEditorTool>('none');
  const viewerApiRef = useRef<PdfViewerLayoutApi>({});
  const retrySavedScrollRestoreRef = useRef<() => void>(() => {});

  const [currentPage, setCurrentPage] = useState(1);
  const [hasSelectedEditor, setHasSelectedEditor] = useState(false);
  const [annotationColors, setAnnotationColors] = useState(() => loadPdfAnnotationToolColors());
  const [outlineCollapsedIds, setOutlineCollapsedIds] = useState<Set<string>>(() => new Set());
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findCaseSensitive, setFindCaseSensitive] = useState(false);
  const [findMatchState, setFindMatchState] = useState<PdfFindMatchState>(INITIAL_PDF_FIND_MATCH_STATE);
  const [findFocusSignal, setFindFocusSignal] = useState(0);
  const [areaCropActive, setAreaCropActive] = useState(false);
  const findSourceTokenRef = useRef({});
  const findQueryRef = useRef('');
  findQueryRef.current = findQuery;
  const [cachedReadingAppearance, setCachedReadingAppearance] = useState<PdfReadingAppearance>(
    () => getPdfReadingAppearancePreference(),
  );
  useEffect(() => {
    setCachedReadingAppearance(getPdfReadingAppearancePreference());
    return subscribeAppSettings(() => {
      setCachedReadingAppearance(getPdfReadingAppearancePreference());
    });
  }, []);
  const resolvedReadingAppearance: PdfReadingAppearance = readingAppearance ?? cachedReadingAppearance;
  const handleReadingAppearanceChange = useCallback(
    (nextAppearance: PdfReadingAppearance) => {
      if (onReadingAppearanceChange) {
        onReadingAppearanceChange(nextAppearance);
      } else {
        void savePdfReadingAppearancePreference(nextAppearance);
      }
    },
    [onReadingAppearanceChange],
  );

  // 每个 PdfViewer 实例独立的 toast key：多个标签页或对照窗格同时翻译时互不覆盖。
  const translationToastKeyRef = useRef('');
  if (!translationToastKeyRef.current) {
    pdfViewerToastSequence += 1;
    translationToastKeyRef.current = `pdf-translation:${pdfViewerToastSequence}`;
  }
  const translationToastKey = translationToastKeyRef.current;

  // 跨 hook 共享的引用同步（原 effect #4/#5），置于 hook 调用前以保持下游读取顺序。
  useEffect(() => {
    lRef.current = l;
  }, [l]);

  useEffect(() => {
    activeRef.current = active;
  }, [active]);

  useEffect(() => {
    const key = translationToastKey;

    if (translating && translationProgressTotal > 0) {
      const progress = Math.min(
        100,
        Math.max(0, (translationProgressCompleted / translationProgressTotal) * 100),
      );
      emitToast({
        tone: 'progress',
        key,
        message: l('正在翻译 PDF 结构块', 'Translating PDF structure blocks'),
        description: `${translationProgressCompleted}/${translationProgressTotal} · ${Math.round(progress)}%`,
        duration: 0,
      });
      return;
    }

    emitToastDismiss(key);
  }, [l, translationToastKey, translating, translationProgressCompleted, translationProgressTotal]);

  useEffect(() => () => emitToastDismiss(translationToastKey), [translationToastKey]);

  const lifecycle = usePdfDocumentLifecycle({
    active,
    annotationColors,
    containerRef,
    currentPageRef,
    documentInit,
    editorToolRef,
    l,
    lRef,
    lastPageSyncTokenRef,
    onDocumentErrorChange,
    onPageCountChange,
    pane,
    restoredScrollKeyRef,
    setCurrentPage,
    setHasSelectedEditor,
    sourceSignature,
    viewerApiRef,
    viewerRef,
  });

  const { paperId, notes } = usePdfNotes(active && pane !== 'compare-translated');
  const [marksOpen, setMarksOpen] = useState(false);
  const [excerpt, setExcerpt] = useState<TextSelectionPayload | null>(null);
  const [exporting, setExporting] = useState(false);
  const highlightRef = useRef<(() => void) | null>(null);
  const capture = useCallback((payload:TextSelectionPayload) => {
    setExcerpt(paperId && payload.pdfLocation?.bbox ? payload : null);
    onTextSelect?.(payload);
  }, [paperId, onTextSelect]);
  useEffect(() => { setExcerpt(null); }, [paperId, sourceSignature]);
  const selection = usePdfSelection({
    active,
    activeRef,
    containerRef,
    editorToolRef,
    onTextSelect: paperId ? capture : onTextSelect,
  });

  const overlay = usePdfBlockOverlay({
    active,
    activeBlockId,
    activeHighlight,
    activeRef,
    annotations,
    blockById: externalBlockById,
    blockClickOpensQuickActions,
    blocks,
    hiddenBlockIds,
    getBlockOverrideMarkdown,
    clearPendingBlockSelect: selection.clearPendingBlockSelect,
    containerRef,
    currentPage,
    documentInit,
    editorToolRef,
    hoveredBlockId,
    l,
    onAddBlockToNote,
    onAskBlockInQa,
    onBlockHover,
    onBlockSelect,
    pageCount: lifecycle.pageCount,
    pageSizes: lifecycle.pageSizes,
    pageSyncSignal,
    pdfViewerRef: lifecycle.pdfViewerRef,
    pendingBlockSelectTimerRef: selection.pendingBlockSelectTimerRef,
    requestPageSize: lifecycle.requestPageSize,
    resolveOriginalPageForSources: lifecycle.resolveOriginalPageForSources,
    retrySavedScrollRestoreRef,
    sourceSignature,
    source,
    tabId,
    viewerRef,
  });

  const clearBlockHover = useCallback(() => {
    if (tabId) {
      setHoveredBlock(tabId, null);
    } else {
      onBlockHover?.(null);
    }
  }, [onBlockHover, tabId]);

  const scroll = usePdfScrollRestore({
    active,
    activeHighlight,
    blockById: overlay.blockById,
    containerRef,
    currentPage,
    currentPageRef,
    documentInit,
    enableReadingHeatmap,
    highlightScrollSignal,
    lastPageSyncTokenRef,
    loading: lifecycle.loading,
    onPageChange,
    onPageSyncApplied,
    onReadingHeatmapChange,
    onScrollPositionChange,
    pageCount: lifecycle.pageCount,
    pageCountRef: lifecycle.pageCountRef,
    pageHosts: overlay.pageHosts,
    pageSyncSignal,
    pagesInitialized: lifecycle.pagesInitialized,
    pdfDocumentRef: lifecycle.pdfDocumentRef,
    pdfViewerRef: lifecycle.pdfViewerRef,
    readingHeatmap,
    resolveOriginalPageForSources: lifecycle.resolveOriginalPageForSources,
    restoredScrollKeyRef,
    scrollPosition,
    setCurrentPage,
    setOutlineCollapsedIds,
    smoothScroll,
    sourceSignature,
    sourceSignatureRef,
    syncPageHosts: overlay.syncPageHosts,
    viewerRef,
  });

  const annotationsState = usePdfAnnotations({
    active,
    annotationColors,
    annotationEditorReadyRef: lifecycle.annotationEditorReadyRef,
    annotationEditorUiManagerRef: lifecycle.annotationEditorUiManagerRef,
    clearPendingBlockSelect: selection.clearPendingBlockSelect,
    clearSelectionCommitTimer: selection.clearSelectionCommitTimer,
    containerRef,
    currentPdfName,
    defaultSaveDirectory,
    editorToolRef,
    eventBusRef: lifecycle.eventBusRef,
    hasSelectedEditor,
    lRef,
    onBlockHover: clearBlockHover,
    onSaveSuccess,
    originalPdfPath,
    pdfDocumentRef: lifecycle.pdfDocumentRef,
    pdfViewerRef: lifecycle.pdfViewerRef,
    setAnnotationColors,
    setDocumentError: lifecycle.setDocumentError,
    setHasLiveTextSelection: selection.setHasLiveTextSelection,
    setHasSelectedEditor,
    source,
  });

  const sharePdf = useCallback(async () => {
    const pdf = lifecycle.pdfDocumentRef.current;
    if (!pdf || exporting) return;
    setExporting(true);
    try {
      lifecycle.annotationEditorUiManagerRef.current?.commitOrRemove?.();
      const path = await exportFlattenedPdf(pdf, paperId, currentPdfName, defaultSaveDirectory,
        [originalPdfPath, source?.kind === 'local-path' ? source.path : ''], l);
      if (path) emitToast({tone:'success', message:l('已导出压平标注 PDF','Flattened PDF exported')});
    } catch (error) {
      emitToast({tone:'error', message:l('导出失败','Export failed') + ' · ' + String(error)});
    } finally {
      setExporting(false);
    }
  }, [
    currentPdfName,
    defaultSaveDirectory,
    exporting,
    l,
    lifecycle.annotationEditorUiManagerRef,
    lifecycle.pdfDocumentRef,
    originalPdfPath,
    paperId,
    source,
  ]);

  const thumbnails = usePdfThumbnails({
    active,
    currentPage,
    documentInit,
    pageCount: lifecycle.pageCount,
    pdfDocumentRef: lifecycle.pdfDocumentRef,
    thumbnailSidebarRef,
    visible: !marksOpen,
  });

  const outline = usePdfOutline({
    blockById: overlay.blockById,
    blocks,
    currentPageRef,
    documentInit,
    linkServiceRef: lifecycle.linkServiceRef,
    lRef,
    mineruOutlineIndex,
    onOutlineNavigateBlock,
    outlineCollapsedIds,
    pageCount: lifecycle.pageCount,
    pdfDocumentRef: lifecycle.pdfDocumentRef,
    scrollToPage: scroll.scrollToPage,
    setOutlineCollapsedIds,
    sidebarTab: thumbnails.sidebarTab,
    sourceSignatureRef,
    thumbnailsCollapsed: thumbnails.thumbnailsCollapsed,
  });

  const { setReadingHeatmapBarVisible, scrollToPage } = scroll;
  const {
    handleVisibleRangeChange,
    setSidebarTab,
    setThumbnailsCollapsed,
    sidebarTab,
    thumbnailsCollapsed,
  } = thumbnails;
  const { handleCreatePdfHighlight } = annotationsState;
  const {
    handleOutlineGoBack,
    handleOutlineNavigate,
    handleOutlineToggleCollapsed,
    outlineBackCount,
    outlineError,
    outlineItems,
    outlineLoading,
  } = outline;

  const handleCreateHighlight = useCallback(() => {
    if (paperId) {
      highlightRef.current?.();
      return;
    }
    return handleCreatePdfHighlight();
  }, [handleCreatePdfHighlight, paperId]);

  const handleToggleReadingHeatmapBar = useCallback(() => {
    setReadingHeatmapBarVisible((current) => !current);
  }, [setReadingHeatmapBarVisible]);

  const handleToggleThumbnailsCollapsed = useCallback(() => {
    setThumbnailsCollapsed((current) => !current);
  }, [setThumbnailsCollapsed]);

  const notesByPage = useMemo(() => {
    const map = new Map<number, Note[]>();
    for (const note of notes) {
      const pageNumber = note.pdfLocation?.pageNumber;
      if (!pageNumber || pageNumber <= 0) {
        continue;
      }
      const list = map.get(pageNumber);
      if (list) {
        list.push(note);
      } else {
        map.set(pageNumber, [note]);
      }
    }
    return map;
  }, [notes]);

  const thumbnailStripExtra = useMemo(
    () => (
      <>
        {exitControl}
        <IconButton
          onClick={() => {
            setMarksOpen(false);
            setSidebarTab('thumbnails');
            setThumbnailsCollapsed(false);
          }}
          title={l('页面缩略图', 'Page thumbnails')}
          aria-label={l('页面缩略图', 'Page thumbnails')}
          aria-pressed={!thumbnailsCollapsed && !marksOpen && sidebarTab === 'thumbnails'}
          className={cn(
            'border transition',
            !marksOpen && sidebarTab === 'thumbnails' && !thumbnailsCollapsed
              ? 'border-[var(--pq-accent-border)] bg-[var(--pq-accent-bg)] text-[var(--pq-accent)] '
              : 'border-[var(--pq-border)] bg-[var(--pq-surface-1)] text-[var(--pq-text-muted)] hover:border-[var(--pq-border-strong)] hover:bg-[var(--pq-surface-2)]',
          )}
        >
          <Images className="h-4 w-4" strokeWidth={1.8} />
        </IconButton>
        <IconButton
          onClick={() => {
            setMarksOpen(false);
            setSidebarTab('outline');
            setThumbnailsCollapsed(false);
          }}
          title={l('文档目录', 'Document outline')}
          aria-label={l('文档目录', 'Document outline')}
          aria-pressed={!thumbnailsCollapsed && !marksOpen && sidebarTab === 'outline'}
          className={cn(
            'border transition',
            !marksOpen && sidebarTab === 'outline' && !thumbnailsCollapsed
              ? 'border-[var(--pq-accent-border)] bg-[var(--pq-accent-bg)] text-[var(--pq-accent)] '
              : 'border-[var(--pq-border)] bg-[var(--pq-surface-1)] text-[var(--pq-text-muted)] hover:border-[var(--pq-border-strong)] hover:bg-[var(--pq-surface-2)]',
          )}
        >
          <ListTree className="h-4 w-4" strokeWidth={1.8} />
        </IconButton>
        {paperId && <IconButton className="border border-[var(--pq-border)] aria-pressed:border-[var(--pq-accent-border)] aria-pressed:bg-[var(--pq-accent-bg)] aria-pressed:text-[var(--pq-accent)]"
          aria-pressed={marksOpen && !thumbnailsCollapsed}
          aria-label={l('批注与书签','Annotations and bookmarks')} title={l('批注与书签','Annotations and bookmarks')}
          onClick={() => { setMarksOpen(true); setThumbnailsCollapsed(false); }}
        >
          <Bookmark aria-hidden="true" className="h-4 w-4" strokeWidth={1.8} />
        </IconButton>}
      </>
    ),
    [exitControl, l, marksOpen, paperId, setSidebarTab, setThumbnailsCollapsed, sidebarTab, thumbnailsCollapsed],
  );

  const thumbnailContentOverride = useMemo(
    () =>
      marksOpen && paperId ? (
        <PdfAnnotationsBookmarksSidebar
          key={paperId}
          paperId={paperId}
          notes={notes}
          page={currentPage}
          jump={scrollToPage}
        />
      ) : sidebarTab === 'outline' ? (
        <PdfOutlinePanel
          items={outlineItems ?? []}
          loading={outlineLoading}
          currentPage={currentPage}
          collapsedIds={outlineCollapsedIds}
          onToggleCollapsed={handleOutlineToggleCollapsed}
          onNavigate={handleOutlineNavigate}
          canGoBack={outlineBackCount > 0}
          onGoBack={handleOutlineGoBack}
          errorMessage={outlineError || undefined}
          l={l}
        />
      ) : undefined,
    [
      currentPage,
      handleOutlineGoBack,
      handleOutlineNavigate,
      handleOutlineToggleCollapsed,
      l,
      marksOpen,
      notes,
      outlineBackCount,
      outlineCollapsedIds,
      outlineError,
      outlineItems,
      outlineLoading,
      paperId,
      scrollToPage,
      sidebarTab,
    ],
  );

  retrySavedScrollRestoreRef.current = scroll.retrySavedScrollRestore;
  const pendingPdfZoomActionsRef = useRef<Array<() => void>>([]);
  const pendingPdfZoomFlushRef = useRef(false);
  viewerApiRef.current = {
    clearPendingBlockSelect: selection.clearPendingBlockSelect,
    clearSelectionCommitTimer: selection.clearSelectionCommitTimer,
    commitPdfPagesInitLayout: overlay.commitPdfPagesInitLayout,
    getSavedScrollPage: scroll.getSavedScrollPage,
    hasPendingPdfZoomAction: () =>
      pendingPdfZoomActionsRef.current.length > 0 || pendingPdfZoomFlushRef.current,
    primeSavedScrollPage: scroll.primeSavedScrollPage,
    refreshPdfViewerLayout: overlay.refreshPdfViewerLayout,
    resetPageHosts: overlay.resetPageHosts,
    resetPageThumbnails: thumbnails.resetPageThumbnails,
    restoreSavedScroll: scroll.restoreSavedScroll,
    retrySavedScrollRestore: scroll.retrySavedScrollRestore,
    syncPageHosts: overlay.syncPageHosts,
  };
  useEffect(() => {
    let disposed = false;
    const flushPendingPdfZoom = () => {
      if (
        disposed ||
        isPaneResizeActive() ||
        pendingPdfZoomActionsRef.current.length === 0 ||
        pendingPdfZoomFlushRef.current
      ) {
        return;
      }
      pendingPdfZoomFlushRef.current = true;
      queueMicrotask(() => {
        pendingPdfZoomFlushRef.current = false;
        if (disposed) return;
        if (isPaneResizeActive()) {
          return;
        }
        const pending = pendingPdfZoomActionsRef.current.splice(0);
        for (const action of pending) action();
      });
    };
    window.addEventListener(RESIZE_END_EVENT, flushPendingPdfZoom);
    return () => {
      disposed = true;
      window.removeEventListener(RESIZE_END_EVENT, flushPendingPdfZoom);
      pendingPdfZoomActionsRef.current = [];
      pendingPdfZoomFlushRef.current = false;
    };
  }, []);
  const runPdfZoomAction = useCallback((action: () => void) => {
    if (isPaneResizeActive()) {
      pendingPdfZoomActionsRef.current.push(action);
      return;
    }
    action();
  }, []);

  const handleZoomIn = useCallback(() => {
    runPdfZoomAction(() => {
      const pdfViewer = lifecycle.pdfViewerRef.current;
      if (!pdfViewer) return;
      if (!overlay.finalizePdfZoomAction(pdfViewer, (viewer) => viewer.increaseScale?.())) {
        pdfViewer.increaseScale?.();
      }
    });
  }, [lifecycle.pdfViewerRef, overlay, runPdfZoomAction]);

  const handleZoomOut = useCallback(() => {
    runPdfZoomAction(() => {
      const pdfViewer = lifecycle.pdfViewerRef.current;
      if (!pdfViewer) return;
      if (!overlay.finalizePdfZoomAction(pdfViewer, (viewer) => viewer.decreaseScale?.())) {
        pdfViewer.decreaseScale?.();
      }
    });
  }, [lifecycle.pdfViewerRef, overlay, runPdfZoomAction]);

  const handleZoomPresetChange = useCallback((preset: PdfZoomPreset) => {
    runPdfZoomAction(() => {
      const pdfViewer = lifecycle.pdfViewerRef.current;

      if (!pdfViewer) {
        return;
      }

      const scaleValue = getPdfZoomPresetValue(preset);
      if (!overlay.finalizePdfZoomAction(pdfViewer, (viewer) => {
        viewer.currentScaleValue = scaleValue;
        viewer.update?.();
      })) {
        pdfViewer.currentScaleValue = scaleValue;
        pdfViewer.update?.();
      }
      lifecycle.setZoomLabel(
        preset === 'page-width'
          ? l('适合宽度', 'Fit width')
          : preset === 'page-fit'
            ? l('适合页面', 'Fit page')
            : '100%',
      );
    });
  }, [l, lifecycle, overlay, runPdfZoomAction]);

  useEffect(() => {
    if (!zoomControllerRef) return undefined;
    zoomControllerRef.current = {
      zoomIn: handleZoomIn,
      zoomOut: handleZoomOut,
      setZoomPreset: handleZoomPresetChange,
    };
    return () => {
      zoomControllerRef.current = null;
    };
  }, [handleZoomIn, handleZoomOut, handleZoomPresetChange, zoomControllerRef]);

  useEffect(() => {
    onZoomLabelChange?.(lifecycle.zoomLabel);
  }, [lifecycle.zoomLabel, onZoomLabelChange]);

  const openFindBar = useCallback(() => {
    setFindOpen(true);
    setFindFocusSignal((current) => current + 1);
  }, []);

  const closeFindBar = useCallback(() => {
    setFindOpen(false);
    setFindMatchState(INITIAL_PDF_FIND_MATCH_STATE);
    dispatchPdfFindClose(lifecycle.eventBusRef.current, findSourceTokenRef.current);
  }, [lifecycle.eventBusRef]);

  useEffect(() => {
    if (!active || !findOpen) return;
    const dismissFind = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented
        || hasVisibleReaderLayer('[data-reader-selection], [data-annotation-popover]')) return;
      event.preventDefault();
      closeFindBar();
    };
    document.addEventListener('keydown', dismissFind);
    return () => document.removeEventListener('keydown', dismissFind);
  }, [active, closeFindBar, findOpen]);

  const handleToggleFind = useCallback(() => {
    if (findOpen) {
      closeFindBar();
    } else {
      openFindBar();
    }
  }, [closeFindBar, findOpen, openFindBar]);

  const handleFindQueryChange = useCallback(
    (nextQuery: string) => {
      setFindQuery(nextQuery);
      if (!nextQuery.trim()) {
        setFindMatchState(INITIAL_PDF_FIND_MATCH_STATE);
        dispatchPdfFindClose(lifecycle.eventBusRef.current, findSourceTokenRef.current);
        return;
      }
      setFindMatchState((current) => ({ ...current, pending: true, notFound: false }));
      dispatchPdfFindQuery(lifecycle.eventBusRef.current, {
        source: findSourceTokenRef.current,
        type: '',
        query: nextQuery,
        caseSensitive: findCaseSensitive,
      });
    },
    [findCaseSensitive, lifecycle.eventBusRef],
  );

  const handleToggleFindCaseSensitive = useCallback(() => {
    const nextCaseSensitive = !findCaseSensitive;
    setFindCaseSensitive(nextCaseSensitive);
    if (!findQuery.trim()) {
      return;
    }
    setFindMatchState((current) => ({ ...current, pending: true, notFound: false }));
    dispatchPdfFindQuery(lifecycle.eventBusRef.current, {
      source: findSourceTokenRef.current,
      type: 'casesensitivitychange',
      query: findQuery,
      caseSensitive: nextCaseSensitive,
    });
  }, [findCaseSensitive, findQuery, lifecycle.eventBusRef]);

  const handleFindStep = useCallback(
    (findPrevious: boolean) => {
      if (!findQuery.trim()) {
        return;
      }
      dispatchPdfFindQuery(lifecycle.eventBusRef.current, {
        source: findSourceTokenRef.current,
        type: 'again',
        query: findQuery,
        caseSensitive: findCaseSensitive,
        findPrevious,
      });
    },
    [findCaseSensitive, findQuery, lifecycle.eventBusRef],
  );

  const handleFindNext = useCallback(() => {
    handleFindStep(false);
  }, [handleFindStep]);

  const handleFindPrevious = useCallback(() => {
    handleFindStep(true);
  }, [handleFindStep]);

  useEffect(() => {
    setFindOpen(false);
    setFindQuery('');
    setFindMatchState(INITIAL_PDF_FIND_MATCH_STATE);
    setAreaCropActive(false);
  }, [sourceSignature]);

  useEffect(() => {
    const eventBus = lifecycle.eventBusRef.current;
    if (!eventBus || typeof eventBus.on !== 'function') {
      return undefined;
    }

    const handleMatchesCount = (event: { matchesCount?: { current?: number; total?: number } }) => {
      if (!findQueryRef.current.trim()) {
        setFindMatchState(INITIAL_PDF_FIND_MATCH_STATE);
        return;
      }
      const { current, total } = normalizePdfFindMatchesCount(event.matchesCount);
      setFindMatchState((previous) => ({
        ...previous,
        current,
        total,
        notFound: total === 0 && !previous.pending,
      }));
    };

    const handleControlState = (event: {
      state?: number;
      matchesCount?: { current?: number; total?: number };
    }) => {
      setFindMatchState((previous) =>
        reducePdfFindControlState(previous, event, findQueryRef.current.trim().length > 0),
      );
    };

    eventBus.on('updatefindmatchescount', handleMatchesCount);
    eventBus.on('updatefindcontrolstate', handleControlState);
    return () => {
      eventBus.off?.('updatefindmatchescount', handleMatchesCount);
      eventBus.off?.('updatefindcontrolstate', handleControlState);
    };
  }, [lifecycle.eventBusRef, lifecycle.pageCount, sourceSignature]);

  useEffect(() => {
    if (!active || hideToolbar || !documentInit) {
      return undefined;
    }

    return registerCommands([{
      id: 'pdf.find-in-document',
      title: l('在 PDF 中查找', 'Find in PDF'),
      group: l('阅读器', 'Reader'),
      shortcut: 'mod+f',
      allowInEditable: true,
      isAvailable: () => activeRef.current && !hideToolbar && Boolean(documentInit),
      run: () => openFindBar(),
    }]);
  }, [active, documentInit, hideToolbar, l, openFindBar]);

  const handleToggleAreaCrop = useCallback(() => {
    setAreaCropActive((current) => {
      const next = !current;
      if (next) {
        annotationsState.setEditorTool('none');
      }
      return next;
    });
  }, [annotationsState]);

  useEffect(() => {
    if (annotationsState.editorTool !== 'none' && areaCropActive) {
      setAreaCropActive(false);
    }
  }, [annotationsState.editorTool, areaCropActive]);

  if (!source && !pdfData) {
    return (
      <>
        {exitControl}
        <EmptyState
        title={l('等待打开 PDF', 'Open a PDF to start')}
        description={l(
          '打开论文后，原始 PDF 会显示在这里，并与右侧 MinerU 结构块保持联动。',
          'After opening a paper, the original PDF will appear here and stay linked with the MinerU blocks on the right.',
        )}
        />
      </>
    );
  }

  if (!documentInit) {
    return (
      <>
        {exitControl}
        <EmptyState
        title={l('正在准备 PDF', 'Preparing the PDF')}
        description={l(
          '桌面端正在为当前文档加载 PDF 内容。',
          'The desktop app is loading the PDF content for this document.',
        )}
        />
      </>
    );
  }

  const canShowReadingHeatmapBar =
    enableReadingHeatmap && lifecycle.pageCount > 0 && Boolean(sourceSignature);
  const showReadingHeatmapBar = canShowReadingHeatmapBar && scroll.readingHeatmapBarVisible;
  const readingHeatmapToggleLabel = showReadingHeatmapBar
    ? l('隐藏阅读热力进度', 'Hide reading heat progress')
    : l('显示阅读热力进度', 'Show reading heat progress');
  const preset = PDF_ANNOTATION_COLOR_PRESETS.find(item => item.highlightHex === annotationColors.highlight);
  const allowLinkedInteractions =
    !areaCropActive && annotationsState.editorTool === 'none' && !selection.hasLiveTextSelection;

  return (
    <div
      className="paperquay-pdf-linked flex h-full min-h-0 flex-col bg-[var(--pq-bg)]"
      data-soft-shadow={softPageShadow ? 'true' : 'false'}
      data-pdf-appearance={resolvedReadingAppearance}
      data-pdf-area-crop={areaCropActive ? 'true' : 'false'}
      data-pdf-phase={lifecycle.documentError ? 'error' : lifecycle.firstPageRendered ? 'page-rendered' : lifecycle.pageCount ? 'document-ready' : 'loading-document'}
    >
      <PdfViewerToolbar
        activeColorTool={annotationsState.activeColorTool}
        annotationColors={annotationColors}
        areaCropActive={areaCropActive}
        canShowReadingHeatmapBar={canShowReadingHeatmapBar}
        currentPage={currentPage}
        editorTool={annotationsState.editorTool}
        enableReadingHeatmap={enableReadingHeatmap}
        findOpen={findOpen}
        hasLiveTextSelection={paperId ? !!excerpt && annotationHost !== null : selection.hasLiveTextSelection}
        hasSelectedEditor={hasSelectedEditor}
        hideToolbar={hideToolbar}
        l={l}
        loading={lifecycle.loading}
        onActiveColorToolChange={annotationsState.setActiveColorTool}
        onAnnotationToolColorChange={annotationsState.updateAnnotationToolColor}
        onCreateHighlight={handleCreateHighlight}
        onDeleteSelected={annotationsState.handleDeleteSelected}
        onEditorToolChange={annotationsState.setEditorTool}
        onReadingAppearanceChange={handleReadingAppearanceChange}
        onSave={sharePdf}
        onScrollToPage={scrollToPage}
        onToggleAreaCrop={handleToggleAreaCrop}
        onToggleFind={handleToggleFind}
        onToggleReadingHeatmapBar={handleToggleReadingHeatmapBar}
        onZoomIn={handleZoomIn}
        onZoomOut={handleZoomOut}
        onZoomPresetChange={handleZoomPresetChange}
        pageCount={lifecycle.pageCount}
        readingAppearance={resolvedReadingAppearance}
        readingHeatmapToggleLabel={readingHeatmapToggleLabel}
        saving={exporting}
        showReadingHeatmapBar={showReadingHeatmapBar}
        translating={translating}
        translationProgressCompleted={translationProgressCompleted}
        translationProgressTotal={translationProgressTotal}
        zoomLabel={lifecycle.zoomLabel}
      />

      <div className="relative flex min-h-0 flex-1">
        <PdfThumbnailSidebar
          ref={thumbnailSidebarRef}
          collapsed={thumbnailsCollapsed}
          pageCount={lifecycle.pageCount}
          currentPage={currentPage}
          pageThumbnails={thumbnails.pageThumbnails}
          onToggleCollapsed={handleToggleThumbnailsCollapsed}
          onScrollToPage={scrollToPage}
          onVisibleRangeChange={handleVisibleRangeChange}
          onWheelCapture={thumbnails.handleThumbnailWheelCapture}
          stripExtra={thumbnailStripExtra}
          contentOverride={thumbnailContentOverride}
          contentTitle={marksOpen && paperId ? l('批注与书签','Annotations and bookmarks') : l('文档目录', 'Document Outline')}
          l={l}
        />

        <div className="relative min-h-0 flex-1">
          {(lifecycle.loading || (lifecycle.pageCount > 0 && !lifecycle.firstPageRendered && !lifecycle.documentError)) ? (
          <div className="absolute inset-0 z-20 flex items-center justify-center bg-[var(--pq-bg-elevated)] backdrop-blur-sm">
            <div className="inline-flex items-center rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-4 py-2 text-sm text-[var(--pq-text-muted)] shadow-[var(--pq-shadow-float)]">
              {lifecycle.pageCount > 0 ? l('正在绘制 PDF 页面…', 'Rendering PDF page...') : l('正在加载 PDF…', 'Loading PDF...')}
            </div>
          </div>
          ) : null}

          {!lifecycle.loading && lifecycle.documentError ? (
            <div role="alert" className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-[var(--pq-surface-1)] px-6 text-center text-sm">
              <div className="font-medium">{currentPdfName}</div>
              <div className="text-[var(--pq-danger)]">{lifecycle.documentError}</div>
              <button type="button" className="rounded border border-[var(--pq-border)] px-3 py-1" onClick={() => lifecycle.setRetryRevision((revision) => revision + 1)}>
                {l('重试', 'Retry')}
              </button>
            </div>
          ) : null}

          <div
            ref={containerRef}
            className={cn(
              'pdf-annotation-scroll absolute inset-0 overflow-auto px-5 pt-5',
              showReadingHeatmapBar ? 'pb-24' : 'pb-5',
            )}
            onMouseUp={active && !areaCropActive ? () => selection.scheduleSelectionCommit() : undefined}
            onKeyUp={active && !areaCropActive ? () => selection.scheduleSelectionCommit() : undefined}
          >
          <div ref={viewerRef} className="pdfViewer" />

          {overlay.overlayPageIndexes.map((pageIndex) => {
            const host = overlay.pageHosts[pageIndex];
            const renderedPage = overlay.renderedPageByIndex.get(pageIndex) ?? null;

            if (!host || !renderedPage || renderedPage.width <= 0 || renderedPage.height <= 0) {
              return null;
            }

            const pageBlocks = overlay.blocksByPage.get(pageIndex) ?? EMPTY_PAGE_BLOCKS;
            const pageAnnotations = overlay.annotationsByPage.get(pageIndex) ?? EMPTY_PAGE_ANNOTATIONS;
            const pageNotes = notesByPage.get(pageIndex + 1) ?? EMPTY_PAGE_NOTES;
            const pageActiveBlockId =
              overlay.activeBlock?.pageIndex === pageIndex ? activeBlockId : null;
            const pageHoveredBlockId =
              !tabId && overlay.hoveredBlock?.pageIndex === pageIndex ? hoveredBlockId : null;
            const pageActiveHighlight =
              activeHighlight && activeHighlight.pageIndex === pageIndex ? activeHighlight : null;
            const activeHighlightSource = pageActiveHighlight
              ? overlay.blockById.get(pageActiveHighlight.blockId) ?? pageActiveHighlight
              : null;
            const pageSelectedAnnotationId =
              selectedAnnotationId && pageAnnotations.some((item) => item.id === selectedAnnotationId)
                ? selectedAnnotationId
                : null;
            const originalPage = overlay.resolveOverlayPageOriginal(pageIndex, renderedPage);

            if (!originalPage) {
              return null;
            }

            return createPortal(
              <>
              <PdfAnnotationLayer original={originalPage} rendered={renderedPage}
                notes={pageNotes} />
              <PdfPageOverlay
                pageIndex={pageIndex}
                originalPage={originalPage}
                renderedPage={renderedPage}
                pageBlocks={pageBlocks}
                pageAnnotations={pageAnnotations}
                activeBlockId={pageActiveBlockId}
                hoveredBlockId={pageHoveredBlockId}
                tabId={tabId}
                selectedAnnotationId={pageSelectedAnnotationId}
                activeHighlight={pageActiveHighlight}
                activeHighlightSource={activeHighlightSource}
                allowLinkedInteractions={allowLinkedInteractions}
                onAnnotationSelect={onAnnotationSelect}
                l={l}
              />
              </>,
              host.overlayElement,
              `pdf-linked-overlay-${pageIndex}`,
            );
          })}

        </div>
        {paperId && excerpt && annotationHost !== null && !areaCropActive && annotationsState.editorTool === 'none' && <PdfSelectionActions
          paperId={paperId} name={currentPdfName} selection={excerpt} container={containerRef}
          host={annotationHost} highlightRef={highlightRef} dismiss={() => { setExcerpt(null); onDismissAnnotation?.(); }}
          toolbarColor={preset && preset.id !== 'red' ? preset.id : annotationColors.highlight} />}
        <PdfFindBar
          open={findOpen}
          query={findQuery}
          caseSensitive={findCaseSensitive}
          matchState={findMatchState}
          focusSignal={findFocusSignal}
          l={l}
          onQueryChange={handleFindQueryChange}
          onToggleCaseSensitive={handleToggleFindCaseSensitive}
          onFindNext={handleFindNext}
          onFindPrevious={handleFindPrevious}
          onClose={closeFindBar}
        />
        <PdfAreaCropOverlay
          active={areaCropActive}
          containerRef={containerRef}
          viewerRef={viewerRef}
          source={source}
          currentPdfName={currentPdfName}
          l={l}
          onCaptureAreaToQa={onCaptureAreaToQa}
          onCaptureAreaToNote={onCaptureAreaToNote}
          onExit={() => setAreaCropActive(false)}
        />
        {showReadingHeatmapBar ? (
          <PdfReadingHeatmapBar
            heatmap={scroll.localReadingHeatmap}
            currentProgressRatio={scroll.readingProgressRatio}
            maxBinMs={scroll.maxReadingHeatmapBinMs}
            onSeek={scroll.scrollToReadingProgress}
            label={l('阅读热力进度', 'Reading heat progress')}
            totalLabel={l('累计', 'Total')}
          />
        ) : null}
        </div>
      </div>

      {overlay.blockContextMenu ? (
        <ContextMenu
          x={overlay.blockContextMenu.x}
          y={overlay.blockContextMenu.y}
          title={l(
            `第 ${overlay.blockContextMenu.block.pageIndex + 1} 页 · 块 ${overlay.blockContextMenu.block.blockIndex + 1}`,
            `Page ${overlay.blockContextMenu.block.pageIndex + 1} · Block ${overlay.blockContextMenu.block.blockIndex + 1}`,
          )}
          entries={overlay.blockContextMenuEntries}
          onClose={() => overlay.setBlockContextMenu(null)}
        />
      ) : null}
    </div>
  );
}

export default memo(PdfViewer);
