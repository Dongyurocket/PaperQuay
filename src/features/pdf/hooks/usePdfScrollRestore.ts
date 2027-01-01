import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  PdfHighlightTarget,
  PdfReadingHeatmap,
  PdfScrollPosition,
  PositionedMineruBlock,
} from '../../../types/reader';
import { bboxToRect, type PageSize } from '../../../utils/bbox';
import { scrollInstantly } from '../instantScroll';
import { isHighlightScrollReady } from '../highlightScroll';
import { createScrollRestoreScheduler } from '../scrollRestoreScheduler';
import { isPaneResizeActive, RESIZE_END_EVENT } from '../../../ui/paneResizeSession';
import {
  getPdfReadingProgressRatio,
  usePdfReadingHeatmap,
} from '../pdfReadingHeatmap';
import {
  getPageElementHeight,
  getRenderedPageSize,
  resolveScrollAnchorPage,
  type PageHostState,
} from '../pdfPageDomUtils';
import {
  buildScrollRestoreKey,
  clampScrollRatio,
  loadStoredBoolean,
  resolveBBoxBaseSize,
} from '../pdfViewerUtils';
import type { PdfJsDocumentInit } from '../pdfDocumentSource';
import { loadOutlineCollapsedIds } from './usePdfOutline';
import type { BBoxPageSizeSource } from './usePdfDocumentLifecycle';

const PDF_READING_HEATMAP_BAR_VISIBLE_STORAGE_KEY =
  'paperquay-pdf-reading-heatmap-bar-visible-v1';
const USER_SCROLL_RESTORE_GUARD_MS = 700;
const SCROLL_EMIT_TRAILING_MS = 360;
const PAGE_SYNC_RETRY_DELAY_MS = 40;
const PAGE_SYNC_MAX_RETRIES = 16;
export const READING_PROGRESS_QUANTIZE_STEPS = 500;

export interface PdfPageSyncSignal {
  context: string;
  page: number;
  pageOffsetRatio?: number;
  token: number;
}

export function buildEmittedScrollPositionKey(position: PdfScrollPosition): string {
  return [
    position.sourceKey,
    position.updatedAt,
    position.page,
    Math.round(position.top),
    Math.round(position.left),
    Math.round(position.pageOffsetTop),
    Math.round((position.pageOffsetRatio ?? -1) * 100000),
  ].join(':');
}

export function shouldSkipIncomingScrollPosition(options: {
  incoming: PdfScrollPosition | null;
  sourceSignature: string;
  currentPosition: PdfScrollPosition | null;
  lastEmittedKey: string;
  externalScrollRestoreKey: string;
  restoredScrollKey: string;
}): boolean {
  const {
    incoming,
    sourceSignature,
    currentPosition,
    lastEmittedKey,
    externalScrollRestoreKey,
    restoredScrollKey,
  } = options;

  if (!incoming || !sourceSignature || incoming.sourceKey !== sourceSignature) {
    return true;
  }

  if (lastEmittedKey && buildEmittedScrollPositionKey(incoming) === lastEmittedKey) {
    return true;
  }

  if (
    currentPosition &&
    currentPosition.sourceKey === incoming.sourceKey &&
    currentPosition.updatedAt > incoming.updatedAt
  ) {
    return true;
  }

  const restoreKey = buildScrollRestoreKey(incoming);

  if (
    externalScrollRestoreKey === restoreKey &&
    restoredScrollKey === restoreKey
  ) {
    return true;
  }

  return false;
}

export function quantizeReadingProgressRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) {
    return 0;
  }
  const clamped = Math.min(1, Math.max(0, ratio));
  return Math.round(clamped * READING_PROGRESS_QUANTIZE_STEPS) / READING_PROGRESS_QUANTIZE_STEPS;
}

function getPageDivFromPdfViewer(
  viewer: HTMLDivElement,
  pdfViewer: PdfJsLoose,
  pageNumber: number,
): HTMLDivElement | null {
  if (!Number.isInteger(pageNumber) || pageNumber < 1) {
    return null;
  }
  const directDiv = pdfViewer?._pages?.[pageNumber - 1]?.div;
  if (directDiv && typeof directDiv === 'object' && 'offsetTop' in directDiv) {
    return directDiv as HTMLDivElement;
  }
  return viewer.querySelector<HTMLDivElement>(`.page[data-page-number="${pageNumber}"]`);
}

function readFastPageHeight(pageElement: HTMLDivElement): number {
  return pageElement.clientHeight || pageElement.offsetHeight || 0;
}

/**
 * O(1) 优先从 `pdfViewer._currentPageNumber` 与对应 `.page` 的 `offsetTop`/`clientHeight`
 * 解析当前滚动锚点页，避免每次滚动都触发 `document.elementsFromPoint` 和 `getBoundingClientRect`；
 * 当大幅跳转导致 `_currentPageNumber` 尚未同步或 DOM 缺失时，再回退 `resolveScrollAnchorPage`。
 */
export function resolveFastScrollAnchorPage(
  container: HTMLDivElement,
  viewer: HTMLDivElement | null,
  pdfViewer: PdfJsLoose,
  fallbackPage: number,
): {
  page: number;
  pageElement: HTMLDivElement | null;
} {
  const rawViewerPage = Number(pdfViewer?._currentPageNumber ?? pdfViewer?.currentPageNumber);
  if (viewer && Number.isFinite(rawViewerPage) && rawViewerPage >= 1) {
    const basePage = Math.round(rawViewerPage);
    const scrollTop = Math.max(0, container.scrollTop);
    const probePages = [basePage, basePage + 1, basePage - 1];

    for (const candidatePage of probePages) {
      if (candidatePage < 1) {
        continue;
      }
      const pageElement = getPageDivFromPdfViewer(viewer, pdfViewer, candidatePage);
      if (!pageElement) {
        continue;
      }
      const height = readFastPageHeight(pageElement);
      if (height <= 0) {
        continue;
      }
      const top = pageElement.offsetTop;
      const bottom = top + height;
      if (scrollTop >= top - 24 && scrollTop <= bottom + 24) {
        return {
          page: candidatePage,
          pageElement,
        };
      }
    }
  }

  return resolveScrollAnchorPage(container, viewer, fallbackPage);
}

// pdfjs-dist 的运行时句柄与官方 .d.ts 存在差异，只在边界处集中用别名标注。
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- pdfjs 运行时 API 与类型声明不一致
type PdfJsLoose = any;

type MutableRef<T> = { current: T };
type NumberStateSetter = (value: number | ((current: number) => number)) => void;
type OutlineCollapsedIdsSetter = (
  value: Set<string> | ((current: Set<string>) => Set<string>),
) => void;

interface UsePdfScrollRestoreOptions {
  active: boolean;
  activeHighlight: PdfHighlightTarget | null;
  blockById: ReadonlyMap<string, PositionedMineruBlock>;
  containerRef: MutableRef<HTMLDivElement | null>;
  currentPage: number;
  currentPageRef: MutableRef<number>;
  documentInit: PdfJsDocumentInit | null;
  enableReadingHeatmap: boolean;
  highlightScrollSignal: number;
  lastPageSyncTokenRef: MutableRef<number>;
  loading: boolean;
  onPageChange?: (page: number, pageOffsetRatio?: number) => void;
  onPageSyncApplied?: (page: number, token: number) => void;
  onReadingHeatmapChange?: (heatmap: PdfReadingHeatmap) => void;
  onScrollPositionChange?: (position: PdfScrollPosition) => void;
  pageCount: number;
  pageCountRef: MutableRef<number>;
  pageHosts: Record<number, PageHostState>;
  pageSyncSignal?: PdfPageSyncSignal | null;
  pagesInitialized: boolean;
  pdfDocumentRef: MutableRef<PdfJsLoose>;
  pdfViewerRef: MutableRef<PdfJsLoose>;
  readingHeatmap: PdfReadingHeatmap | null;
  resolveOriginalPageForSources: (
    pageIndex: number,
    renderedPage: PageSize,
    sources: BBoxPageSizeSource[],
  ) => PageSize | null;
  restoredScrollKeyRef: MutableRef<string>;
  scrollPosition: PdfScrollPosition | null;
  setCurrentPage: NumberStateSetter;
  setOutlineCollapsedIds: OutlineCollapsedIdsSetter;
  smoothScroll: boolean;
  sourceSignature: string;
  sourceSignatureRef: MutableRef<string>;
  syncPageHosts: () => boolean;
  viewerRef: MutableRef<HTMLDivElement | null>;
}

function setNumberStateIfChanged(setter: NumberStateSetter, value: number) {
  setter((current) => (current === value ? current : value));
}

export function usePdfScrollRestore({
  active,
  activeHighlight,
  blockById,
  containerRef,
  currentPage,
  currentPageRef,
  documentInit,
  enableReadingHeatmap,
  highlightScrollSignal,
  lastPageSyncTokenRef,
  loading,
  onPageChange,
  onPageSyncApplied,
  onReadingHeatmapChange,
  onScrollPositionChange,
  pageCount,
  pageCountRef,
  pageHosts,
  pageSyncSignal,
  pagesInitialized,
  pdfDocumentRef,
  pdfViewerRef,
  readingHeatmap,
  resolveOriginalPageForSources,
  restoredScrollKeyRef,
  scrollPosition,
  setCurrentPage,
  setOutlineCollapsedIds,
  smoothScroll,
  sourceSignature,
  sourceSignatureRef,
  syncPageHosts,
  viewerRef,
}: UsePdfScrollRestoreOptions) {
  const [readingProgressRatio, setReadingProgressRatio] = useState(0);
  const [readingHeatmapBarVisible, setReadingHeatmapBarVisible] = useState(() =>
    loadStoredBoolean(PDF_READING_HEATMAP_BAR_VISIBLE_STORAGE_KEY, true),
  );
  const scrollPositionRef = useRef<PdfScrollPosition | null>(scrollPosition);
  const lastEmittedScrollPositionKeyRef = useRef('');
  const pageSyncSignalRef = useRef(pageSyncSignal);
  pageSyncSignalRef.current = pageSyncSignal;
  if (
    scrollPosition &&
    sourceSignature &&
    scrollPosition.sourceKey === sourceSignature &&
    (
      !lastEmittedScrollPositionKeyRef.current ||
      buildEmittedScrollPositionKey(scrollPosition) !== lastEmittedScrollPositionKeyRef.current
    ) &&
    (
      !scrollPositionRef.current ||
      scrollPositionRef.current.sourceKey !== sourceSignature ||
      scrollPosition.updatedAt >= scrollPositionRef.current.updatedAt
    )
  ) {
    scrollPositionRef.current = scrollPosition;
  }
  const restoringScrollRef = useRef(false);
  const externalScrollRestoreKeyRef = useRef('');
  const pendingScrollRestoreKeyRef = useRef('');
  const lastUserScrollAtRef = useRef(0);
  const lastHandledHighlightSignalRef = useRef(0);
  const scrollRestoreSchedulerRef = useRef(createScrollRestoreScheduler((callback) => {
    window.requestAnimationFrame(callback);
  }));

  const buildCurrentScrollPosition = useCallback((): PdfScrollPosition | null => {
    const container = containerRef.current;
    const viewer = viewerRef.current;

    if (!container || !sourceSignature) {
      return null;
    }

    const { page, pageElement } = resolveFastScrollAnchorPage(
      container,
      viewer,
      pdfViewerRef.current,
      currentPageRef.current || 1,
    );
    const pageHeight = pageElement
      ? pageElement.clientHeight || getPageElementHeight(pageElement)
      : 0;
    const pageOffsetTop = pageElement
      ? Math.max(0, container.scrollTop - pageElement.offsetTop)
      : 0;

    return {
      sourceKey: sourceSignature,
      top: Math.max(0, container.scrollTop),
      left: Math.max(0, container.scrollLeft),
      page,
      pageOffsetTop,
      pageOffsetRatio: pageHeight > 0 ? clampScrollRatio(pageOffsetTop / pageHeight) : undefined,
      pageHeight: pageHeight > 0 ? pageHeight : undefined,
      updatedAt: Date.now(),
    };
  }, [containerRef, currentPageRef, pdfViewerRef, sourceSignature, viewerRef]);

  // 页数变化只更新进度计算，不能改变布局回调身份而触发同源 PDF 重载。
  const updateLocalScrollPosition = useCallback((options?: { syncPageState?: boolean }) => {
    const nextPosition = buildCurrentScrollPosition();

    if (!nextPosition) {
      return null;
    }

    scrollPositionRef.current = nextPosition;
    setNumberStateIfChanged(
      setReadingProgressRatio,
      quantizeReadingProgressRatio(
        getPdfReadingProgressRatio(nextPosition, pageCountRef.current),
      ),
    );

    if (currentPageRef.current !== nextPosition.page) {
      currentPageRef.current = nextPosition.page;

      if (options?.syncPageState !== false) {
        setNumberStateIfChanged(setCurrentPage, nextPosition.page);
      }
    }

    return nextPosition;
  }, [buildCurrentScrollPosition, currentPageRef, pageCountRef, setCurrentPage]);

  const emitScrollPosition = useCallback((options?: { syncPageState?: boolean }) => {
    if (!onScrollPositionChange) {
      return;
    }

    const nextPosition = updateLocalScrollPosition(options) ?? scrollPositionRef.current;

    if (!nextPosition) {
      return;
    }

    const sourceKey = sourceSignatureRef.current;

    if (!sourceKey || nextPosition.sourceKey !== sourceKey) {
      return;
    }

    lastEmittedScrollPositionKeyRef.current = buildEmittedScrollPositionKey(nextPosition);
    onScrollPositionChange(nextPosition);
  }, [onScrollPositionChange, sourceSignatureRef, updateLocalScrollPosition]);

  const getSavedScrollPage = useCallback((pagesCount?: number) => {
    const position = scrollPositionRef.current;
    const sourceKey = sourceSignatureRef.current;

    if (position && sourceKey && position.sourceKey === sourceKey) {
      const page = Math.max(1, Math.round(position.page || 1));
      return pagesCount && pagesCount > 0 ? Math.min(page, pagesCount) : page;
    }

    const syncSignal = pageSyncSignalRef.current;
    if (
      syncSignal &&
      sourceKey &&
      syncSignal.context === sourceKey &&
      Number.isFinite(syncSignal.page) &&
      syncSignal.page > 0
    ) {
      const page = Math.max(1, Math.round(syncSignal.page));
      return pagesCount && pagesCount > 0 ? Math.min(page, pagesCount) : page;
    }

    return 1;
  }, [sourceSignatureRef]);

  const applySavedScrollPosition = useCallback((options?: { force?: boolean }) => {
    const force = Boolean(options?.force);

    if (!force && Date.now() - lastUserScrollAtRef.current < USER_SCROLL_RESTORE_GUARD_MS) {
      return false;
    }

    const position = scrollPositionRef.current;
    const sourceKey = sourceSignatureRef.current;

    if (!position || !sourceKey || position.sourceKey !== sourceKey) {
      return false;
    }

    const restoreKey = buildScrollRestoreKey(position);

    if (!force && restoredScrollKeyRef.current === restoreKey) {
      return true;
    }

    const container = containerRef.current;
    const viewer = viewerRef.current;

    if (!container || !viewer) {
      return false;
    }

    const page = getSavedScrollPage();
    const pageElement = viewer.querySelector<HTMLDivElement>(
      `.page[data-page-number="${page}"]`,
    );
    const pageHeight = pageElement ? getPageElementHeight(pageElement) : 0;

    if (
      !active ||
      !pageElement ||
      container.clientHeight <= 0 ||
      pageHeight <= 0 ||
      (position.top > 0 && container.scrollHeight <= container.clientHeight)
    ) {
      return false;
    }

    const pageOffsetTop =
      typeof position.pageOffsetRatio === 'number' && pageHeight > 0
        ? clampScrollRatio(position.pageOffsetRatio) * pageHeight
        : Math.max(0, position.pageOffsetTop || 0);
    const rawTop = pageElement.offsetTop + pageOffsetTop;
    const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
    const maxLeft = Math.max(0, container.scrollWidth - container.clientWidth);
    const top = Math.min(Math.max(0, rawTop), maxTop);
    const left = Math.min(Math.max(0, position.left), maxLeft);

    restoringScrollRef.current = true;
    scrollInstantly(container, { top, left });
    try {
      const pdfViewer = pdfViewerRef.current;
      if (pdfViewer?.pdfDocument && page > 0 && '_currentPageNumber' in pdfViewer) {
        pdfViewer._currentPageNumber = page;
      }
    } catch {
      // Ignore PDF.js internal page sync failures during layout transitions.
    }
    currentPageRef.current = page;
    setNumberStateIfChanged(setCurrentPage, page);
    restoredScrollKeyRef.current = restoreKey;

    if (pendingScrollRestoreKeyRef.current === restoreKey) {
      pendingScrollRestoreKeyRef.current = '';
    }

    window.setTimeout(() => {
      const appliedPosition = updateLocalScrollPosition({ syncPageState: false });

      if (appliedPosition) {
        restoredScrollKeyRef.current = buildScrollRestoreKey(appliedPosition);
      }

      restoringScrollRef.current = false;
    }, 80);

    return true;
  }, [
    active,
    containerRef,
    currentPageRef,
    getSavedScrollPage,
    pdfViewerRef,
    restoredScrollKeyRef,
    setCurrentPage,
    sourceSignatureRef,
    updateLocalScrollPosition,
    viewerRef,
  ]);

  const primeSavedScrollPage = useCallback((pdfViewer: PdfJsLoose, pagesCount?: number) => {
    const page = getSavedScrollPage(pagesCount);

    currentPageRef.current = page;
    setNumberStateIfChanged(setCurrentPage, page);

    const container = containerRef.current;
    const previousScrollBehavior = container?.style.scrollBehavior;
    if (container) {
      container.style.scrollBehavior = 'auto';
    }
    try {
      const viewerPageCount =
        typeof pdfViewer?.pagesCount === 'number' ? pdfViewer.pagesCount : 0;

      if (pdfViewer?.pdfDocument && page > 0 && viewerPageCount >= page) {
        pdfViewer.currentPageNumber = page;
      } else if (pdfViewer?.pdfDocument && page > 0 && '_currentPageNumber' in pdfViewer) {
        pdfViewer._currentPageNumber = page;
      }
    } catch {
      // PDF.js may reject page changes before pages are initialized.
    } finally {
      if (container && previousScrollBehavior !== undefined) {
        container.style.scrollBehavior = previousScrollBehavior;
      }
    }

    return page;
  }, [containerRef, currentPageRef, getSavedScrollPage, setCurrentPage]);

  const restoreSavedScroll = useCallback((options?: { force?: boolean }) => {
    const force = Boolean(options?.force);

    if (!force && Date.now() - lastUserScrollAtRef.current < USER_SCROLL_RESTORE_GUARD_MS) {
      return;
    }

    const position = scrollPositionRef.current;
    const sourceKey = sourceSignatureRef.current;

    if (!position || !sourceKey || position.sourceKey !== sourceKey) {
      return;
    }

    const restoreKey = buildScrollRestoreKey(position);

    if (!force && restoredScrollKeyRef.current === restoreKey) {
      return;
    }

    scrollRestoreSchedulerRef.current.schedule(() => applySavedScrollPosition({ force }));
  }, [applySavedScrollPosition, restoredScrollKeyRef, sourceSignatureRef]);

  const hasPendingExternalScrollRestore = useCallback(() => {
    const pendingRestoreKey = pendingScrollRestoreKeyRef.current;
    const position = scrollPositionRef.current;
    const sourceKey = sourceSignatureRef.current;

    if (!pendingRestoreKey || !position || !sourceKey || position.sourceKey !== sourceKey) {
      return false;
    }

    return pendingRestoreKey === buildScrollRestoreKey(position);
  }, [sourceSignatureRef]);

  const retrySavedScrollRestore = useCallback(() => {
    restoreSavedScroll({ force: hasPendingExternalScrollRestore() });
  }, [hasPendingExternalScrollRestore, restoreSavedScroll]);

  useEffect(() => {
    scrollRestoreSchedulerRef.current.cancel();
    sourceSignatureRef.current = sourceSignature;
    restoredScrollKeyRef.current = '';
    externalScrollRestoreKeyRef.current = '';
    pendingScrollRestoreKeyRef.current = '';
    lastEmittedScrollPositionKeyRef.current = '';
    lastUserScrollAtRef.current = 0;
    setOutlineCollapsedIds(loadOutlineCollapsedIds(sourceSignature));
  }, [restoredScrollKeyRef, setOutlineCollapsedIds, sourceSignature, sourceSignatureRef]);

  useEffect(() => {
    const currentPosition = scrollPositionRef.current;

    if (!scrollPosition) {
      if (!sourceSignature || currentPosition?.sourceKey !== sourceSignature) {
        scrollPositionRef.current = null;
      }

      return;
    }

    if (scrollPosition.sourceKey !== sourceSignature) {
      return;
    }

    if (
      lastEmittedScrollPositionKeyRef.current &&
      buildEmittedScrollPositionKey(scrollPosition) === lastEmittedScrollPositionKeyRef.current
    ) {
      return;
    }

    if (
      !currentPosition ||
      currentPosition.sourceKey !== scrollPosition.sourceKey ||
      scrollPosition.updatedAt >= currentPosition.updatedAt
    ) {
      scrollPositionRef.current = scrollPosition;
    }
  }, [scrollPosition, sourceSignature]);

  useEffect(() => {
    currentPageRef.current = currentPage;

    if (
      active &&
      pageCount > 0 &&
      !restoringScrollRef.current &&
      !hasPendingExternalScrollRestore()
    ) {
      const ratio =
        scrollPositionRef.current?.sourceKey === sourceSignatureRef.current &&
        scrollPositionRef.current?.page === currentPage
          ? scrollPositionRef.current.pageOffsetRatio
          : undefined;
      if (ratio !== undefined) {
        onPageChange?.(currentPage, ratio);
      } else {
        onPageChange?.(currentPage);
      }
    }
  }, [active, currentPage, currentPageRef, hasPendingExternalScrollRestore, onPageChange, pageCount, sourceSignatureRef]);

  useEffect(() => {
    if (
      shouldSkipIncomingScrollPosition({
        incoming: scrollPosition,
        sourceSignature,
        currentPosition: scrollPositionRef.current,
        lastEmittedKey: lastEmittedScrollPositionKeyRef.current,
        externalScrollRestoreKey: externalScrollRestoreKeyRef.current,
        restoredScrollKey: restoredScrollKeyRef.current,
      })
    ) {
      return;
    }

    const nextPosition = scrollPosition!;
    const restoreKey = buildScrollRestoreKey(nextPosition);

    scrollPositionRef.current = nextPosition;
    currentPageRef.current = Math.max(1, nextPosition.page || 1);
    restoredScrollKeyRef.current = '';
    externalScrollRestoreKeyRef.current = restoreKey;
    pendingScrollRestoreKeyRef.current = restoreKey;
    lastEmittedScrollPositionKeyRef.current = '';
    restoreSavedScroll({ force: true });
  }, [currentPageRef, restoreSavedScroll, restoredScrollKeyRef, scrollPosition, sourceSignature]);

  useEffect(() => {
    if (!active || !pagesInitialized || pageCount <= 0) {
      return;
    }

    const position = scrollPositionRef.current;
    const sourceKey = sourceSignatureRef.current;

    if (!position || !sourceKey || position.sourceKey !== sourceKey) {
      return;
    }

    const restoreKey = buildScrollRestoreKey(position);

    if (restoredScrollKeyRef.current === restoreKey && !pendingScrollRestoreKeyRef.current) {
      return;
    }

    restoreSavedScroll({ force: hasPendingExternalScrollRestore() || restoredScrollKeyRef.current !== restoreKey });
  }, [
    active,
    hasPendingExternalScrollRestore,
    pageCount,
    pagesInitialized,
    restoreSavedScroll,
    restoredScrollKeyRef,
    sourceSignatureRef,
  ]);

  const scrollToPage = useCallback(
    (pageIndex: number, _behavior?: ScrollBehavior, pageOffsetRatio?: number) => {
      const pageHost =
        pageHosts[pageIndex]?.element ??
        viewerRef.current?.querySelector<HTMLDivElement>(
          `.page[data-page-number="${pageIndex + 1}"]`,
        ) ??
        null;
      const container = containerRef.current;

      const appliedPage = pageIndex + 1;

      const previousScrollBehavior = container?.style.scrollBehavior;
      if (container) {
        container.style.scrollBehavior = 'auto';
      }
      try {
        if (pdfViewerRef.current?.pdfDocument) {
          pdfViewerRef.current.currentPageNumber = appliedPage;
          if ('_currentPageNumber' in pdfViewerRef.current) {
            pdfViewerRef.current._currentPageNumber = appliedPage;
          }
        }
      } catch {
        // PDF.js may reject page changes while pages are still being initialized.
      }

      if (pageHost && container) {
        const pageHeight = getPageElementHeight(pageHost);
        const pageOffsetTop =
          typeof pageOffsetRatio === 'number' && Number.isFinite(pageOffsetRatio) && pageHeight > 0
            ? clampScrollRatio(pageOffsetRatio) * pageHeight
            : 0;
        const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
        container.scrollTo({
          top: Math.min(Math.max(0, pageHost.offsetTop + pageOffsetTop), maxTop),
          left: container.scrollLeft,
          behavior: 'auto',
        });
      } else {
        pdfViewerRef.current?.scrollPageIntoView?.({
          pageNumber: appliedPage,
        });
      }
      if (container && previousScrollBehavior !== undefined) {
        container.style.scrollBehavior = previousScrollBehavior;
      }

      currentPageRef.current = appliedPage;
      setNumberStateIfChanged(setCurrentPage, appliedPage);

      window.requestAnimationFrame(() => {
        syncPageHosts();
        window.requestAnimationFrame(syncPageHosts);
      });
    },
    [containerRef, currentPageRef, pageHosts, pdfViewerRef, setCurrentPage, syncPageHosts, viewerRef],
  );

  useEffect(() => {
    if (!active || !pageSyncSignal || pageSyncSignal.token === lastPageSyncTokenRef.current) {
      return undefined;
    }

    if (pageSyncSignal.context !== sourceSignature) {
      return undefined;
    }

    if (
      !Number.isFinite(pageSyncSignal.page) ||
      pageSyncSignal.page <= 0 ||
      pageCount <= 0 ||
      !pagesInitialized ||
      !pdfDocumentRef.current
    ) {
      return undefined;
    }

    const targetIndex = Math.min(
      Math.max(0, Math.round(pageSyncSignal.page) - 1),
      pageCount - 1,
    );
    const safeOffsetRatio =
      typeof pageSyncSignal.pageOffsetRatio === 'number' &&
      Number.isFinite(pageSyncSignal.pageOffsetRatio)
        ? clampScrollRatio(pageSyncSignal.pageOffsetRatio)
        : undefined;

    let cancelled = false;
    let frame = 0;
    let retryTimer = 0;

    const attemptSync = (attempt: number) => {
      if (cancelled || pageSyncSignal.token === lastPageSyncTokenRef.current) {
        return;
      }

      // Wait until PDF.js has materialized and laid out the target page at real
      // non-zero geometry; consuming the token while hidden or before page-width
      // rescale clamps scrollTo at 0 and bounces page 1 back to the paired pane.
      const container = containerRef.current;
      const targetElement =
        pageHosts[targetIndex]?.element ??
        viewerRef.current?.querySelector<HTMLDivElement>(
          `.page[data-page-number="${targetIndex + 1}"]`,
        ) ??
        null;
      const targetHeight = targetElement ? getPageElementHeight(targetElement) : 0;
      const geometryReady =
        Boolean(container) &&
        (container?.clientHeight ?? 0) > 0 &&
        Boolean(targetElement) &&
        targetHeight > 0 &&
        !(
          targetIndex > 0 &&
          ((container?.scrollHeight ?? 0) <= (container?.clientHeight ?? 0) ||
            (targetElement?.offsetTop ?? 0) <= 0)
        );

      if (!geometryReady || !container || !targetElement) {
        if (attempt < PAGE_SYNC_MAX_RETRIES) {
          syncPageHosts();
          retryTimer = window.setTimeout(() => {
            retryTimer = 0;
            if (!cancelled) {
              frame = window.requestAnimationFrame(() => attemptSync(attempt + 1));
            }
          }, PAGE_SYNC_RETRY_DELAY_MS);
          return;
        }

        // Bounded retry budget exhausted: release the token so the paired pane never stays stuck.
        lastPageSyncTokenRef.current = pageSyncSignal.token;
        onPageSyncApplied?.(currentPageRef.current || targetIndex + 1, pageSyncSignal.token);
        return;
      }

      lastPageSyncTokenRef.current = pageSyncSignal.token;
      const appliedPage = targetIndex + 1;
      const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
      const expectedPageOffsetTop =
        safeOffsetRatio !== undefined ? safeOffsetRatio * targetHeight : 0;
      const expectedTargetTop = Math.min(
        Math.max(0, targetElement.offsetTop + expectedPageOffsetTop),
        maxTop,
      );
      const tolerance =
        safeOffsetRatio !== undefined
          ? Math.max(24, targetHeight * 0.08)
          : Math.max(24, targetHeight * 0.25);
      const alreadyAtTarget =
        appliedPage === currentPageRef.current &&
        Math.abs(container.scrollTop - expectedTargetTop) <= tolerance;

      if (alreadyAtTarget) {
        onPageSyncApplied?.(appliedPage, pageSyncSignal.token);
        return;
      }

      // 对照同步必须即时定位，避免平滑滚动途经中间页时反向触发另一栏。
      scrollToPage(targetIndex, 'auto', safeOffsetRatio);
      onPageSyncApplied?.(appliedPage, pageSyncSignal.token);
    };

    frame = window.requestAnimationFrame(() => attemptSync(0));

    return () => {
      cancelled = true;
      if (frame !== 0) {
        window.cancelAnimationFrame(frame);
      }
      if (retryTimer !== 0) {
        window.clearTimeout(retryTimer);
      }
    };
  }, [
    active,
    containerRef,
    currentPageRef,
    lastPageSyncTokenRef,
    onPageSyncApplied,
    pageCount,
    pageHosts,
    pageSyncSignal,
    pagesInitialized,
    pdfDocumentRef,
    scrollToPage,
    sourceSignature,
    syncPageHosts,
    viewerRef,
  ]);

  const scrollToReadingProgress = useCallback(
    (progressRatio: number) => {
      const safeRatio = Number.isFinite(progressRatio)
        ? Math.min(0.999999, Math.max(0, progressRatio))
        : 0;
      const targetPageIndex = Math.min(
        Math.max(0, pageCount - 1),
        Math.max(0, Math.floor(safeRatio * Math.max(1, pageCount))),
      );
      const pageHost = pageHosts[targetPageIndex]?.element;
      const container = containerRef.current;

      if (!container || !pageHost || pageCount <= 0) {
        scrollToPage(targetPageIndex);
        return;
      }

      const pageProgress = safeRatio * pageCount - targetPageIndex;
      const top = pageHost.offsetTop + Math.max(0, pageHost.clientHeight * pageProgress);
      const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);

      restoringScrollRef.current = true;
      container.scrollTo({
        top: Math.min(Math.max(0, top), maxTop),
        left: container.scrollLeft,
        behavior: smoothScroll ? 'smooth' : 'auto',
      });
      currentPageRef.current = targetPageIndex + 1;
      setNumberStateIfChanged(setCurrentPage, targetPageIndex + 1);
      setNumberStateIfChanged(setReadingProgressRatio, quantizeReadingProgressRatio(safeRatio));

      window.setTimeout(() => {
        restoringScrollRef.current = false;
        emitScrollPosition();
      }, smoothScroll ? 280 : 80);
    },
    [
      containerRef,
      currentPageRef,
      emitScrollPosition,
      pageCount,
      pageHosts,
      scrollToPage,
      setCurrentPage,
      smoothScroll,
    ],
  );

  const { heatmap: localReadingHeatmap, maxBinMs: maxReadingHeatmapBinMs } =
    usePdfReadingHeatmap({
      sourceKey: sourceSignature,
      pageCount,
      heatmap: readingHeatmap,
      active: Boolean(active && enableReadingHeatmap && documentInit && sourceSignature && pageCount > 0 && !loading),
      displayActive: readingHeatmapBarVisible,
      getCurrentScrollPosition: buildCurrentScrollPosition,
      onChange: enableReadingHeatmap ? onReadingHeatmapChange : undefined,
    });

  useEffect(() => {
    setNumberStateIfChanged(
      setReadingProgressRatio,
      quantizeReadingProgressRatio(
        getPdfReadingProgressRatio(scrollPositionRef.current, pageCount),
      ),
    );
  }, [pageCount, sourceSignature]);

  const scrollToHighlight = useCallback(
    (highlight: PdfHighlightTarget, options?: { retry?: boolean }) => {
      scrollRestoreSchedulerRef.current.cancel();
      pendingScrollRestoreKeyRef.current = '';
      lastUserScrollAtRef.current = Date.now();
      if (scrollPositionRef.current) {
        restoredScrollKeyRef.current = buildScrollRestoreKey(scrollPositionRef.current);
      }
      const retry = () => {
        if (options?.retry === false) {
          return;
        }

        window.setTimeout(() => {
          syncPageHosts();
          scrollToHighlight(highlight, { retry: false });
        }, 120);
      };
      const container = containerRef.current;
      const viewer = viewerRef.current;

      if (!container) {
        scrollToPage(highlight.pageIndex);
        retry();
        return;
      }

      const hostedPage = pageHosts[highlight.pageIndex];
      const pageElement =
        hostedPage?.element ??
        viewer?.querySelector<HTMLDivElement>(
          `.page[data-page-number="${highlight.pageIndex + 1}"]`,
        ) ??
        null;
      const renderedPage = hostedPage
        ? { width: hostedPage.width, height: hostedPage.height }
        : pageElement
          ? getRenderedPageSize(pageElement)
          : null;

      if (!pageElement || !renderedPage) {
        scrollToPage(highlight.pageIndex);
        retry();
        return;
      }

      const sourceBlock = blockById.get(highlight.blockId) ?? highlight;
      const originalPage = resolveOriginalPageForSources(
        highlight.pageIndex,
        renderedPage,
        [sourceBlock],
      );

      if (!originalPage) {
        scrollToPage(highlight.pageIndex);
        retry();
        return;
      }

      const targetRect = bboxToRect(
        highlight.bbox,
        resolveBBoxBaseSize(sourceBlock, originalPage),
        renderedPage,
      );
      const viewportLead = Math.min(180, Math.max(72, container.clientHeight * 0.28));
      const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
      const maxLeft = Math.max(0, container.scrollWidth - container.clientWidth);
      const top = Math.min(Math.max(0, pageElement.offsetTop + targetRect.top - viewportLead), maxTop);
      const left = Math.min(Math.max(0, container.scrollLeft), maxLeft);
      const page = highlight.pageIndex + 1;

      restoringScrollRef.current = true;
      scrollInstantly(container, { top, left });
      currentPageRef.current = page;
      setNumberStateIfChanged(setCurrentPage, page);
      updateLocalScrollPosition();

      window.requestAnimationFrame(() => {
        syncPageHosts();
        window.requestAnimationFrame(syncPageHosts);
      });

      window.setTimeout(() => {
        restoringScrollRef.current = false;
        emitScrollPosition();
      }, 80);
    },
    [
      blockById,
      containerRef,
      currentPageRef,
      emitScrollPosition,
      pageHosts,
      resolveOriginalPageForSources,
      restoredScrollKeyRef,
      scrollToPage,
      setCurrentPage,
      syncPageHosts,
      updateLocalScrollPosition,
      viewerRef,
    ],
  );

  useEffect(() => {
    const container = containerRef.current;

    if (!active || !container || !onScrollPositionChange || !sourceSignature) {
      return undefined;
    }

    let trailingTimer = 0;
    let scrollPositionFrame = 0;
    let resizePending = false;

    const flushLocalScrollPosition = () => {
      scrollPositionFrame = 0;
      if (isPaneResizeActive()) {
        resizePending = true;
        return;
      }
      updateLocalScrollPosition();
    };

    const handleScroll = () => {
      if (restoringScrollRef.current) {
        return;
      }

      if (hasPendingExternalScrollRestore()) {
        return;
      }
      if (isPaneResizeActive()) {
        resizePending = true;
        return;
      }

      lastUserScrollAtRef.current = Date.now();

      if (scrollPositionFrame === 0) {
        scrollPositionFrame = window.requestAnimationFrame(flushLocalScrollPosition);
      }

      if (trailingTimer !== 0) {
        window.clearTimeout(trailingTimer);
      }

      trailingTimer = window.setTimeout(() => {
        trailingTimer = 0;
        if (isPaneResizeActive()) {
          resizePending = true;
          return;
        }
        emitScrollPosition();
      }, SCROLL_EMIT_TRAILING_MS);
    };
    const finishPaneResize = () => {
      if (!resizePending || isPaneResizeActive()) return;
      resizePending = false;
      handleScroll();
    };

    const cancelPendingExternalRestore = () => {
      scrollRestoreSchedulerRef.current.cancel();
      pendingScrollRestoreKeyRef.current = '';
      lastUserScrollAtRef.current = Date.now();
    };

    container.addEventListener('wheel', cancelPendingExternalRestore, { passive: true });
    container.addEventListener('pointerdown', cancelPendingExternalRestore, { passive: true });
    container.addEventListener('keydown', cancelPendingExternalRestore);
    container.addEventListener('scroll', handleScroll, { passive: true });
    window.addEventListener(RESIZE_END_EVENT, finishPaneResize);

    return () => {
      if (trailingTimer !== 0) {
        window.clearTimeout(trailingTimer);
      }

      if (scrollPositionFrame !== 0) {
        window.cancelAnimationFrame(scrollPositionFrame);
      }

      container.removeEventListener('scroll', handleScroll);
      container.removeEventListener('wheel', cancelPendingExternalRestore);
      container.removeEventListener('pointerdown', cancelPendingExternalRestore);
      container.removeEventListener('keydown', cancelPendingExternalRestore);
      window.removeEventListener(RESIZE_END_EVENT, finishPaneResize);

      // Do not measure hidden tab DOM during cleanup. The PDF viewer remains mounted,
      // so tab switching preserves the live scroll position without restoring.
    };
  }, [
    active,
    containerRef,
    emitScrollPosition,
    hasPendingExternalScrollRestore,
    onScrollPositionChange,
    sourceSignature,
    updateLocalScrollPosition,
  ]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        PDF_READING_HEATMAP_BAR_VISIBLE_STORAGE_KEY,
        String(readingHeatmapBarVisible),
      );
    } catch {
      // 存储失败仅影响热力条显示状态记忆
    }
  }, [readingHeatmapBarVisible]);

  useEffect(() => {
    if (!active || !activeHighlight || pageCount === 0 || loading ||
      !isHighlightScrollReady(pagesInitialized, Boolean(pageHosts[activeHighlight.pageIndex]?.element)) ||
      highlightScrollSignal === lastHandledHighlightSignalRef.current) {
      return;
    }

    const frame = window.requestAnimationFrame(() => {
      lastHandledHighlightSignalRef.current = highlightScrollSignal;
      scrollToHighlight(activeHighlight);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [active, activeHighlight, highlightScrollSignal, loading, pageCount, pageHosts, pagesInitialized, scrollToHighlight]);

  return {
    getSavedScrollPage,
    localReadingHeatmap,
    maxReadingHeatmapBinMs,
    primeSavedScrollPage,
    readingHeatmapBarVisible,
    readingProgressRatio,
    restoreSavedScroll,
    retrySavedScrollRestore,
    scrollToPage,
    scrollToReadingProgress,
    setReadingHeatmapBarVisible,
  };
}
