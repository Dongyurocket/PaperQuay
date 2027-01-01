import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AnnotationEditorType,
  AnnotationEditorUIManager,
  AnnotationMode,
  GlobalWorkerOptions,
  getDocument,
} from 'pdfjs-dist';
import type {
  PaperAnnotation,
  PdfHighlightTarget,
  PositionedMineruBlock,
} from '../../../types/reader';
import type { PageSize } from '../../../utils/bbox';
import { perfMark, perfMeasure } from '../../../utils/perfTrace';
import { emitToast } from '../../../ui/toastBridge';
import { isPaneResizeActive, RESIZE_END_EVENT } from '../../../ui/paneResizeSession';
import {
  applyPdfAnnotationToolColors,
  buildPdfJsHighlightColorOptions,
  type PdfAnnotationToolColors,
} from '../annotationColors';
import type { AnnotationEditorTool } from '../PdfViewerToolbar';
import * as pdfBlockCrop from '../pdfBlockCrop';
import type { PdfJsDocumentInit } from '../pdfDocumentSource';
import {
  detachPdfViewerDocument,
  isPdfDocumentUsable,
  isPdfLifecycleCancellation,
  releasePdfDocument,
  releasePdfDocumentSoon,
  releasePdfLoadingTask,
  suppressPdfLifecycleRejection,
} from '../pdfViewerUtils';
import { installPdfJsAnnotationGuard, registerPdfAnnotationUiManager } from '../pdfJsAnnotationGuard';
import { resolveToolMode } from './usePdfAnnotations';

// PDF.js binds global event handlers in the manager constructor.
installPdfJsAnnotationGuard(AnnotationEditorUIManager.prototype);

GlobalWorkerOptions.workerSrc = new URL(
  'pdfjs-dist/build/pdf.worker.min.mjs',
  import.meta.url,
).toString();

const PDF_VIEWER_MAX_CANVAS_PIXELS = 5_242_880;
// Reuse the canvas during wheel zoom; redraw at full resolution after input pauses.
const PDF_WHEEL_ZOOM_DRAWING_DELAY_MS = 60;

// pdfjs-dist 的运行时句柄与官方 .d.ts 存在差异（自定义 saveDocument、
// annotationEditorMode 对象写法等），只在边界处集中用别名标注。
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- pdfjs 运行时 API 与类型声明不一致
type PdfJsLoose = any;

type LocaleText = (zh: string, en: string) => string;
type MutableRef<T> = { current: T };
type NumberStateSetter = (value: number | ((current: number) => number)) => void;
type StringStateSetter = (value: string | ((current: string) => string)) => void;
type BooleanStateSetter = (value: boolean | ((current: boolean) => boolean)) => void;

export type BBoxPageSizeSource = Pick<
  PositionedMineruBlock | PdfHighlightTarget | PaperAnnotation,
  'bboxCoordinateSystem' | 'bboxPageSize'
> | null;

/** Scroll/overlay/page APIs that later hooks expose to the PDF.js lifecycle effects. */
export interface PdfViewerLayoutApi {
  clearPendingBlockSelect?: () => void;
  clearSelectionCommitTimer?: () => void;
  commitPdfPagesInitLayout?: () => void;
  getSavedScrollPage?: (pagesCount?: number) => number;
  hasPendingPdfZoomAction?: () => boolean;
  primeSavedScrollPage?: (pdfViewer: PdfJsLoose, pagesCount?: number) => number;
  refreshPdfViewerLayout?: () => void;
  resetPageHosts?: () => void;
  resetPageThumbnails?: () => void;
  restoreSavedScroll?: (options?: { force?: boolean }) => void;
  retrySavedScrollRestore?: () => void;
  syncPageHosts?: () => boolean;
}

interface UsePdfDocumentLifecycleOptions {
  active: boolean;
  annotationColors: PdfAnnotationToolColors;
  containerRef: MutableRef<HTMLDivElement | null>;
  currentPageRef: MutableRef<number>;
  documentInit: PdfJsDocumentInit | null;
  editorToolRef: MutableRef<AnnotationEditorTool>;
  l: LocaleText;
  lRef: MutableRef<LocaleText>;
  lastPageSyncTokenRef: MutableRef<number>;
  onDocumentErrorChange?: (error: string) => void;
  onPageCountChange?: (pageCount: number) => void;
  pane: 'reader' | 'compare-original' | 'compare-translated';
  restoredScrollKeyRef: MutableRef<string>;
  setCurrentPage: NumberStateSetter;
  setHasSelectedEditor: BooleanStateSetter;
  sourceSignature: string;
  viewerApiRef: MutableRef<PdfViewerLayoutApi>;
  viewerRef: MutableRef<HTMLDivElement | null>;
}

function sourceNeedsPdfPageSize(source: BBoxPageSizeSource): boolean {
  return Boolean(
    source &&
      source.bboxCoordinateSystem !== 'normalized-1000' &&
      !source.bboxPageSize,
  );
}

export function resolveOverlayOriginalPage(
  cachedPageSize: PageSize | undefined,
  renderedPage: PageSize,
  sources: BBoxPageSizeSource[],
): PageSize | null {
  if (cachedPageSize) {
    return cachedPageSize;
  }

  return sources.some(sourceNeedsPdfPageSize) ? null : renderedPage;
}

function setNumberStateIfChanged(setter: NumberStateSetter, value: number) {
  setter((current) => (current === value ? current : value));
}

function setStringStateIfChanged(setter: StringStateSetter, value: string) {
  setter((current) => (current === value ? current : value));
}

function setBooleanStateIfChanged(setter: BooleanStateSetter, value: boolean) {
  setter((current) => (current === value ? current : value));
}

const WHEEL_ZOOM_ANCHOR_NEIGHBOR_RADIUS = 2;

function isPointInsideVerticalBounds(element: HTMLElement, clientY: number): boolean {
  const rect = element.getBoundingClientRect();
  return clientY >= rect.top && clientY <= rect.bottom;
}

/**
 * O(1) 解析 Ctrl+Wheel 缩放锚点页：
 * 1. 优先用 `document.elementFromPoint(clientX, clientY)?.closest('.page')` 直接命中；
 * 2. 其次扫描 PDF.js `_getVisiblePages().views`（通常仅 1–3 个可见页）；
 * 3. 最后仅检查当前页前后 ±2 页邻域，绝不对 1,100 个 `.page` 全量 `getBoundingClientRect()`。
 */
export function resolveWheelZoomAnchorPage(
  viewer: HTMLDivElement | null,
  pdfViewer: PdfJsLoose,
  clientX: number,
  clientY: number,
  fallbackPageNumber?: number,
): HTMLDivElement | null {
  if (!viewer) {
    return null;
  }

  if (typeof document !== 'undefined' && typeof document.elementFromPoint === 'function') {
    const hitElement = document.elementFromPoint(clientX, clientY);
    const closestPage =
      hitElement instanceof Element ? hitElement.closest('.page') : null;
    if (closestPage instanceof HTMLDivElement && viewer.contains(closestPage)) {
      return closestPage;
    }
  }

  const visiblePages = typeof pdfViewer?._getVisiblePages === 'function'
    ? pdfViewer._getVisiblePages()
    : null;
  const visibleViews: Array<{ div?: unknown }> = Array.isArray(visiblePages?.views)
    ? visiblePages.views
    : [];
  let firstVisibleDiv: HTMLDivElement | null = null;
  for (const view of visibleViews) {
    const div = view?.div;
    if (!(div instanceof HTMLDivElement) || !viewer.contains(div)) {
      continue;
    }
    if (!firstVisibleDiv) {
      firstVisibleDiv = div;
    }
    if (isPointInsideVerticalBounds(div, clientY)) {
      return div;
    }
  }

  const anchorPageNumber = Math.max(
    1,
    Math.round(
      Number(pdfViewer?._currentPageNumber ?? pdfViewer?.currentPageNumber ?? fallbackPageNumber ?? 1) || 1,
    ),
  );
  let fallbackDiv: HTMLDivElement | null = firstVisibleDiv;
  for (let delta = 0; delta <= WHEEL_ZOOM_ANCHOR_NEIGHBOR_RADIUS; delta += 1) {
    const candidates = delta === 0 ? [anchorPageNumber] : [anchorPageNumber - delta, anchorPageNumber + delta];
    for (const pageNumber of candidates) {
      if (pageNumber < 1) {
        continue;
      }
      const element = viewer.querySelector<HTMLDivElement>(
        `.page[data-page-number="${pageNumber}"]`,
      );
      if (!element) {
        continue;
      }
      if (!fallbackDiv) {
        fallbackDiv = element;
      }
      if (isPointInsideVerticalBounds(element, clientY)) {
        return element;
      }
    }
  }

  return fallbackDiv;
}

export function usePdfDocumentLifecycle({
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
}: UsePdfDocumentLifecycleOptions) {
  const [retryRevision, setRetryRevision] = useState(0);
  const [loadedPageCount, setLoadedPageCount] = useState<{
    documentInit: PdfJsDocumentInit;
    revision: number;
    count: number;
  } | null>(null);
  // 换源时立即停止使用旧文档页数；缓存页签重新激活时也向父层同步。
  const pageCount = loadedPageCount?.documentInit === documentInit && loadedPageCount.revision === retryRevision
    ? loadedPageCount.count : 0;
  const activeRef = useRef(active);
  activeRef.current = active;
  const annotationColorsRef = useRef(annotationColors);
  annotationColorsRef.current = annotationColors;
  const pageCountRef = useRef(0);
  pageCountRef.current = pageCount;
  useEffect(() => {
    onPageCountChange?.(pageCount);
  }, [active, onPageCountChange, pageCount]);

  const [pageSizes, setPageSizes] = useState<Record<number, PageSize>>({});
  const pageSizesRef = useRef<Record<number, PageSize>>({});
  const pendingPageSizeRequestsRef = useRef<Set<number>>(new Set());
  const [loading, setLoading] = useState(false);
  const [renderedDocument, setRenderedDocument] = useState<{ documentInit: PdfJsDocumentInit; revision: number } | null>(null);
  const [initializedDocument, setInitializedDocument] = useState<{ documentInit: PdfJsDocumentInit; revision: number } | null>(null);
  const pagesInitialized = initializedDocument?.documentInit === documentInit && initializedDocument.revision === retryRevision;
  const firstPageRendered = renderedDocument?.documentInit === documentInit && renderedDocument.revision === retryRevision;
  const [zoomLabel, setZoomLabel] = useState('100%');

  const [documentErrorSnapshot, setDocumentErrorSnapshot] = useState<{
    documentInit: PdfJsDocumentInit | null;
    revision: number;
    message: string;
  } | null>(null);
  const documentError = documentErrorSnapshot?.documentInit === documentInit &&
    documentErrorSnapshot.revision === retryRevision ? documentErrorSnapshot.message : '';
  const setDocumentError = useCallback((message: string) => {
    setDocumentErrorSnapshot({ documentInit, revision: retryRevision, message });
  }, [documentInit, retryRevision]);
  useEffect(() => {
    onDocumentErrorChange?.(documentError);
  }, [onDocumentErrorChange, documentError]);
  useEffect(() => {
    if (!documentError) {
      return;
    }

    emitToast({
      tone: 'error',
      key: `pdf-error:${paneRef.current}:${documentError}`,
      message: documentError,
    });
  }, [documentError]);

  const pdfViewerRef = useRef<PdfJsLoose>(null);
  const pdfDocumentRef = useRef<PdfJsLoose>(null);
  const eventBusRef = useRef<PdfJsLoose>(null);
  const linkServiceRef = useRef<PdfJsLoose>(null);
  const findControllerRef = useRef<PdfJsLoose>(null);
  const loadingTaskRef = useRef<PdfJsLoose>(null);
  const annotationEditorUiManagerRef = useRef<PdfJsLoose>(null);
  const annotationEditorReadyRef = useRef(false);
  const paneRef = useRef(pane);
  paneRef.current = pane;
  const firstPageRenderLoggedRef = useRef(false);
  const loadGenerationRef = useRef(0);

  useEffect(() => {
    window.addEventListener('unhandledrejection', suppressPdfLifecycleRejection);
    return () => {
      window.removeEventListener('unhandledrejection', suppressPdfLifecycleRejection);
    };
  }, []);

  useEffect(() => {
    setZoomLabel((current) =>
      current === 'Fit Width' || current === 'Fit width' || current === '适合宽度'
        ? l('适合宽度', 'Fit width')
        : current,
    );
  }, [l]);

  const requestPageSize = useCallback((pageIndex: number) => {
    const pdfDocument = pdfDocumentRef.current;

    if (
      !pdfDocument ||
      !isPdfDocumentUsable(pdfDocument) ||
      pageIndex < 0 ||
      pageIndex >= pageCount ||
      pageSizesRef.current[pageIndex] ||
      pendingPageSizeRequestsRef.current.has(pageIndex)
    ) {
      return;
    }

    pendingPageSizeRequestsRef.current.add(pageIndex);

    void pdfDocument
      .getPage(pageIndex + 1)
      .then((page: PdfJsLoose) => {
        if (pdfDocumentRef.current !== pdfDocument) {
          page?.cleanup?.();
          return;
        }

        const viewport = page.getViewport({ scale: 1 });
        const pageSize = {
          width: viewport.width,
          height: viewport.height,
        };

        pageSizesRef.current = {
          ...pageSizesRef.current,
          [pageIndex]: pageSize,
        };
        setPageSizes(pageSizesRef.current);
        page?.cleanup?.();
      })
      .catch((pageError: unknown) => {
        if (!isPdfLifecycleCancellation(pageError)) {
          console.debug('[paperquay] Failed to resolve PDF page size', pageIndex + 1, pageError);
        }
      })
      .finally(() => {
        pendingPageSizeRequestsRef.current.delete(pageIndex);
      });
  }, [pageCount]);

  const resolveOriginalPageForSources = useCallback(
    (pageIndex: number, renderedPage: PageSize, sources: BBoxPageSizeSource[]) => {
      const originalPage = resolveOverlayOriginalPage(
        pageSizesRef.current[pageIndex],
        renderedPage,
        sources,
      );

      if (!originalPage) {
        requestPageSize(pageIndex);
      }

      return originalPage;
    },
    [requestPageSize],
  );

  useEffect(() => {
    setLoadedPageCount(null);
    lastPageSyncTokenRef.current = 0;
    pageSizesRef.current = {};
    pendingPageSizeRequestsRef.current.clear();
    setPageSizes({});
    viewerApiRef.current.resetPageHosts?.();
    const initialPage = viewerApiRef.current.getSavedScrollPage?.() ?? 1;

    currentPageRef.current = initialPage;
    restoredScrollKeyRef.current = '';
    setNumberStateIfChanged(setCurrentPage, initialPage);
    setStringStateIfChanged(setZoomLabel, '100%');
    setDocumentErrorSnapshot(null);
    viewerApiRef.current.clearSelectionCommitTimer?.();
    viewerApiRef.current.clearPendingBlockSelect?.();
  }, [
    currentPageRef,
    documentInit,
    lastPageSyncTokenRef,
    restoredScrollKeyRef,
    setCurrentPage,
    viewerApiRef,
  ]);

  useEffect(() => {
    const container = containerRef.current;
    const viewer = viewerRef.current;
    const resetPageThumbnails = viewerApiRef.current.resetPageThumbnails;

    if (!container || !viewer || !documentInit) {
      if (!documentInit) {
        setLoadedPageCount(null);
        viewerApiRef.current.resetPageHosts?.();
        setNumberStateIfChanged(setCurrentPage, 1);
        setStringStateIfChanged(setZoomLabel, '100%');
      }

      setLoading(false);
      return undefined;
    }

    let cancelled = false;
    const generation = ++loadGenerationRef.current;
    setLoading(true);
    setDocumentError('');
    firstPageRenderLoggedRef.current = false;
    perfMark('pdf:document-load-start');

    let unregisterAnnotationGuard: (() => void) | undefined;
    let unregisterActivePdfDoc: (() => void) | undefined;
    let handleEditorModeChanged: ((event: { mode: number }) => void) | undefined;
    let eventBus: PdfJsLoose = null;
    let linkService: PdfJsLoose = null;
    let findController: PdfJsLoose = null;
    let handlePagesInit: (() => void) | null = null;
    let finishPendingPagesInit: (() => void) | null = null;
    let handlePageChanging: ((event: { pageNumber?: number }) => void) | null = null;
    let handleScaleChanging: ((event: { scale?: number }) => void) | null = null;
    let handlePageRender:
      | ((event: { source?: { canvas?: HTMLCanvasElement; zoomLayer?: HTMLElement } }) => void)
      | null = null;
    let handlePageRendered:
      | ((event: { error?: unknown; source?: { canvas?: HTMLCanvasElement }; cssTransform?: boolean }) => void)
      | null = null;
    let handleAnnotationEditorUiManager: ((event: { uiManager?: unknown }) => void) | null = null;
    let handleEditorStatesChanged:
      | ((event: { details?: { hasSelectedEditor?: boolean } }) => void)
      | null = null;

    void import('pdfjs-dist/web/pdf_viewer.mjs')
      .then(async (pdfViewerModule) => {
        const {
          EventBus,
          PDFLinkService,
          PDFFindController,
          PDFViewer: PdfJsViewer,
        } = pdfViewerModule as PdfJsLoose;
        if (cancelled) {
          return;
        }

        eventBus = new EventBus();
        eventBusRef.current = eventBus;
        linkService = new PDFLinkService({ eventBus });
        linkServiceRef.current = linkService;
        findController = typeof PDFFindController === 'function'
          ? new PDFFindController({ eventBus, linkService })
          : null;
        findControllerRef.current = findController;
        viewer.textContent = '';

        const pdfViewer = new PdfJsViewer({
          container,
          viewer,
          eventBus,
          linkService,
          ...(findController ? { findController } : {}),
          removePageBorders: true,
          annotationMode: AnnotationMode.ENABLE_FORMS,
          annotationEditorMode: AnnotationEditorType.NONE,
          enableHighlightFloatingButton: false,
          annotationEditorHighlightColors: buildPdfJsHighlightColorOptions(),
          enableHWA: true,
          maxCanvasPixels: PDF_VIEWER_MAX_CANVAS_PIXELS,
        } as PdfJsLoose);

        pdfViewerRef.current = pdfViewer;
        linkService.setViewer(pdfViewer);

        handleAnnotationEditorUiManager = (event) => {
          annotationEditorReadyRef.current = true;
          unregisterAnnotationGuard?.();
          annotationEditorUiManagerRef.current = event.uiManager ?? null;
          if (event.uiManager && typeof event.uiManager === 'object') {
            unregisterAnnotationGuard = registerPdfAnnotationUiManager(event.uiManager, {
              container, isActive: () => activeRef.current,
            });
          }
          applyPdfAnnotationToolColors(
            annotationEditorUiManagerRef.current,
            annotationColorsRef.current,
          );

          pdfViewer.annotationEditorMode = {
            mode: activeRef.current ? resolveToolMode(editorToolRef.current) : AnnotationEditorType.NONE,
            isFromKeyboard: false,
          };
        };

        handleEditorStatesChanged = (event) => {
          setBooleanStateIfChanged(
            setHasSelectedEditor,
            Boolean(event.details?.hasSelectedEditor),
          );
        };

        let pendingPagesInit: (() => void) | null = null;
        const applyPagesInit = (deferredFromResize = false) => {
          viewerApiRef.current.primeSavedScrollPage?.(pdfViewer, pdfViewer.pagesCount);
          const pendingZoomAfterResize =
            deferredFromResize && viewerApiRef.current.hasPendingPdfZoomAction?.();
          if (activeRef.current) {
            if (!pendingZoomAfterResize) {
              pdfViewer.currentScaleValue = 'page-width';
              if (deferredFromResize && viewerApiRef.current.commitPdfPagesInitLayout) {
                viewerApiRef.current.commitPdfPagesInitLayout();
              } else {
                pdfViewer.update?.();
              }
            }
          } else {
            pdfViewer.currentScaleValue = 'page-width';
            viewerApiRef.current.primeSavedScrollPage?.(pdfViewer, pdfViewer.pagesCount);
          }
          setStringStateIfChanged(setZoomLabel, lRef.current('适合宽度', 'Fit width'));
          viewerApiRef.current.syncPageHosts?.();
          viewerApiRef.current.restoreSavedScroll?.({ force: true });
          setInitializedDocument({ documentInit, revision: retryRevision });
          if (!deferredFromResize) {
            window.requestAnimationFrame(() => viewerApiRef.current.refreshPdfViewerLayout?.());
          }
        };
        finishPendingPagesInit = () => {
          if (!pendingPagesInit || isPaneResizeActive()) return;
          const apply = pendingPagesInit;
          pendingPagesInit = null;
          apply();
        };
        handlePagesInit = () => {
          if (isPaneResizeActive()) {
            pendingPagesInit = () => applyPagesInit(true);
            return;
          }
          pendingPagesInit = null;
          applyPagesInit();
        };

        handlePageChanging = (event) => {
          if (!activeRef.current) {
            return;
          }
          const pageNumber = Math.max(1, Math.round(event.pageNumber ?? 1));
          currentPageRef.current = pageNumber;
          setNumberStateIfChanged(setCurrentPage, pageNumber);
        };

        handleScaleChanging = (event) => {
          const scale = Number(event.scale);
          setStringStateIfChanged(
            setZoomLabel,
            Number.isFinite(scale)
              ? `${Math.round(scale * 100)}%`
              : lRef.current('适合宽度', 'Fit width'),
          );
        };

        handlePageRender = (event) => {
          const { canvas, zoomLayer } = event.source ?? {};
          // PDF.js exposes a new canvas before its incremental drawing finishes.
          // Keep its existing zoom layer visible until the replacement is ready.
          if (canvas && zoomLayer && !zoomLayer.contains(canvas)) {
            canvas.classList.add('pq-pdf-render-pending');
          }
        };

        handlePageRendered = (event) => {
          if (cancelled) return;
          if (!event.cssTransform) {
            event.source?.canvas?.classList.remove('pq-pdf-render-pending');
          }
          if (event.error) {
            const error = event.error;
            console.error('PDF load failed', { pane: paneRef.current, generation, phase: 'page-render', type: error instanceof Error ? error.name : typeof error });
            setDocumentError(error instanceof Error ? error.message : lRef.current('PDF 页面渲染失败', 'Failed to render the PDF page'));
            return;
          }
          setRenderedDocument({ documentInit, revision: retryRevision });
          // 基线指标：首个 pagerendered 才是首屏可用的准确信号（loading=false 早于实际绘制）。
          if (!firstPageRenderLoggedRef.current) {
            firstPageRenderLoggedRef.current = true;
            perfMeasure('pdf:first-pagerendered', 'pdf:document-load-start');
          }

          if (viewerApiRef.current.syncPageHosts?.()) {
            viewerApiRef.current.retrySavedScrollRestore?.();
          }
        };

        handleEditorModeChanged = ({ mode }) => {
          if (cancelled || mode === AnnotationEditorType.NONE) return;
          if (!activeRef.current || ![AnnotationEditorType.FREETEXT, AnnotationEditorType.INK, AnnotationEditorType.HIGHLIGHT].includes(mode)) {
            pdfViewer.annotationEditorMode = { mode: AnnotationEditorType.NONE, isFromKeyboard: false };
            // The manager can change mode without updating PDFViewer's cached mode.
            void annotationEditorUiManagerRef.current?.updateMode(AnnotationEditorType.NONE);
          }
        };
        eventBus.on('annotationeditormodechanged', handleEditorModeChanged);
        eventBus.on('annotationeditoruimanager', handleAnnotationEditorUiManager);
        eventBus.on('annotationeditorstateschanged', handleEditorStatesChanged);
        eventBus.on('pagesinit', handlePagesInit);
        eventBus.on('pagechanging', handlePageChanging);
        eventBus.on('scalechanging', handleScaleChanging);
        eventBus.on('pagerender', handlePageRender);
        eventBus.on('pagerendered', handlePageRendered);
        window.addEventListener(RESIZE_END_EVENT, finishPendingPagesInit);

        const loadingTask = getDocument(documentInit as PdfJsLoose);
        loadingTaskRef.current = loadingTask;
        const pdfDocument = await loadingTask.promise;

        if (cancelled) {
          releasePdfDocument(pdfDocument);
          return;
        }

        pdfDocumentRef.current = pdfDocument;
        unregisterActivePdfDoc?.();
        unregisterActivePdfDoc =
          sourceSignature && typeof pdfBlockCrop.registerActivePdfDocumentProxy === 'function'
            ? pdfBlockCrop.registerActivePdfDocumentProxy(sourceSignature, pdfDocument)
            : undefined;
        setLoadedPageCount({ documentInit, revision: retryRevision, count: pdfDocument.numPages });

        if (!cancelled && pdfDocumentRef.current === pdfDocument) {
          pdfViewer.setDocument(pdfDocument);
          linkService.setDocument(pdfDocument, null);
          viewerApiRef.current.primeSavedScrollPage?.(pdfViewer, pdfDocument.numPages);
          window.requestAnimationFrame(() => viewerApiRef.current.refreshPdfViewerLayout?.());
          setLoading(false);
        }
      })
      .catch((loadError: unknown) => {
        if (cancelled) {
          return;
        }

        console.error('PDF load failed', { pane: paneRef.current, generation, phase: 'document-load', type: loadError instanceof Error ? loadError.name : typeof loadError });
        setDocumentError(
          loadError instanceof Error
            ? loadError.message
            : lRef.current('PDF 渲染模块加载失败', 'Failed to load the PDF rendering module'),
        );
        setLoading(false);
      });

    return () => {
      cancelled = true;
      unregisterActivePdfDoc?.();
      unregisterActivePdfDoc = undefined;
      unregisterAnnotationGuard?.();
      if (eventBus && handleEditorModeChanged) eventBus.off('annotationeditormodechanged', handleEditorModeChanged);
      annotationEditorReadyRef.current = false;
      annotationEditorUiManagerRef.current = null;
      eventBusRef.current = null;
      linkServiceRef.current = null;
      findControllerRef.current = null;
      setBooleanStateIfChanged(setHasSelectedEditor, false);

      if (eventBus && handleAnnotationEditorUiManager) {
        eventBus.off('annotationeditoruimanager', handleAnnotationEditorUiManager);
      }
      if (eventBus && handleEditorStatesChanged) {
        eventBus.off('annotationeditorstateschanged', handleEditorStatesChanged);
      }
      if (eventBus && handlePagesInit) {
        eventBus.off('pagesinit', handlePagesInit);
      }
      if (finishPendingPagesInit) {
        window.removeEventListener(RESIZE_END_EVENT, finishPendingPagesInit);
      }
      if (eventBus && handlePageChanging) {
        eventBus.off('pagechanging', handlePageChanging);
      }
      if (eventBus && handleScaleChanging) {
        eventBus.off('scalechanging', handleScaleChanging);
      }
      if (eventBus && handlePageRender) {
        eventBus.off('pagerender', handlePageRender);
      }
      if (eventBus && handlePageRendered) {
        eventBus.off('pagerendered', handlePageRendered);
      }

      const pdfDocumentToDestroy = pdfDocumentRef.current;
      const pdfViewerToDetach = pdfViewerRef.current;
      try {
        findController?.setDocument?.(null);
      } catch {
        // Best-effort find controller teardown.
      }
      detachPdfViewerDocument(pdfViewerToDetach, linkService);
      pdfDocumentRef.current = null;
      pdfViewerRef.current = null;
      resetPageThumbnails?.();
      viewer.textContent = '';

      const loadingTaskToDestroy = loadingTaskRef.current;
      loadingTaskRef.current = null;

      if (pdfDocumentToDestroy) {
        releasePdfDocumentSoon(pdfDocumentToDestroy);
      } else {
        releasePdfLoadingTask(loadingTaskToDestroy);
      }

      setLoading(false);
    };
  }, [
    containerRef,
    currentPageRef,
    documentInit,
    editorToolRef,
    lRef,
    retryRevision,
    setCurrentPage,
    setDocumentError,
    setHasSelectedEditor,
    sourceSignature,
    viewerApiRef,
    viewerRef,
  ]);

  useEffect(() => {
    const container = containerRef.current;

    if (!active || !container) {
      return undefined;
    }

    const handleWheel = (event: WheelEvent) => {
      if (!event.ctrlKey) {
        return;
      }

      event.preventDefault();

      if (event.deltaY === 0) {
        return;
      }

      // Let PDF.js preserve the point under the pointer without a scroll animation.
      const options = {
        origin: [event.clientX, event.clientY],
        drawingDelay: PDF_WHEEL_ZOOM_DRAWING_DELAY_MS,
      };
      const page = resolveWheelZoomAnchorPage(
        viewerRef.current,
        pdfViewerRef.current,
        event.clientX,
        event.clientY,
        currentPageRef.current,
      );
      const before = page?.getBoundingClientRect();
      const anchor = before && before.width > 0 && before.height > 0
        ? {
            x: (event.clientX - before.left) / before.width,
            y: (event.clientY - before.top) / before.height,
          }
        : null;

      if (event.deltaY < 0) {
        pdfViewerRef.current?.increaseScale?.(options);
      } else {
        pdfViewerRef.current?.decreaseScale?.(options);
      }

      // Correct for container padding and page rounding using the actual page geometry.
      // Apply in the same event so no intermediate position is painted or restored later.
      if (page && anchor) {
        const after = page.getBoundingClientRect();
        container.scrollLeft += after.left + anchor.x * after.width - event.clientX;
        container.scrollTop += after.top + anchor.y * after.height - event.clientY;
        pdfViewerRef.current?.update?.();
      }
    };

    container.addEventListener('wheel', handleWheel, { passive: false });

    return () => {
      container.removeEventListener('wheel', handleWheel);
    };
  }, [active, containerRef, currentPageRef, documentInit, viewerRef]);

  return {
    annotationEditorReadyRef,
    annotationEditorUiManagerRef,
    documentError,
    eventBusRef,
    findControllerRef,
    firstPageRendered,
    linkServiceRef,
    loading,
    pageCount,
    pageCountRef,
    pageSizes,
    pagesInitialized,
    pdfDocumentRef,
    pdfViewerRef,
    requestPageSize,
    resolveOriginalPageForSources,
    setDocumentError,
    setRetryRevision,
    setZoomLabel,
    zoomLabel,
  };
}
