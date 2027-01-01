import { askAboutBlockLabel } from '../../blocks/blockTypeLabel';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FilePlus2, MessageSquare } from 'lucide-react';
import type { ContextMenuEntry } from '../../../components/ContextMenu';
import {
  extractTranslatableMarkdownFromMineruBlock,
  extractTextFromMineruBlock,
  resolveMineruBlockContentSource,
} from '../../../services/mineru';
import type {
  PaperAnnotation,
  PdfBlockSelectContext,
  PdfHighlightTarget,
  PositionedMineruBlock,
  TextSelectionPayload,
} from '../../../types/reader';
import { isValidBBox, shouldCreateHotspot, type PageSize } from '../../../utils/bbox';
import {
  arePageHostsEqual,
  ensurePageOverlayElement,
  getPageTargetFromEvent,
  getRenderedPageSize,
  hasActiveTextSelection,
  isAnnotationUiTarget,
  resolveBlockClientRect,
  resolvePdfBlockHitByPoint,
  type PageHostState,
} from '../pdfPageDomUtils';
import type { AnnotationEditorTool } from '../PdfViewerToolbar';
import type { PdfJsDocumentInit } from '../pdfDocumentSource';
import { getPdfBlockCropDataUrl } from '../pdfBlockCrop';
import {
  resolveOverlayOriginalPage,
  type BBoxPageSizeSource,
} from './usePdfDocumentLifecycle';
import {
  RESIZING_BODY_CLASS,
  RESIZE_END_EVENT,
  isPaneResizeActive,
} from '../../../ui/paneResizeSession';
import { getHoveredBlockId, setHoveredBlock } from '../../../stores/useReaderHoverStore';

const blockHasTextCache = new WeakMap<PositionedMineruBlock, boolean>();

const OVERLAY_PAGE_RADIUS = 1;
const PDF_FIT_SCALE_PRESETS = new Set(['page-width', 'page-fit', 'page-height', 'auto']);
const PDF_MAX_AUTO_SCALE = 1.25;
export const PDF_RESIZE_COMMIT_DEBOUNCE_MS = 120;

interface PdfLayoutViewport {
  viewer: unknown;
  width: number;
  height: number;
}

interface PdfPreviewTransform {
  viewer: HTMLDivElement;
  previousTransform: string;
  previousTransformOrigin: string;
}

function isPdfPaneResizeActive(): boolean {
  if (isPaneResizeActive()) {
    return true;
  }

  if (typeof document === 'undefined') {
    return false;
  }

  return (
    Boolean(document.body?.classList?.contains?.(RESIZING_BODY_CLASS)) ||
    (typeof document.querySelector === 'function' &&
      Boolean(document.querySelector('[data-pane-resizing]')))
  );
}

function resolvePdfPreviewScaleFactor(
  pdfViewer: PdfJsLoose,
  container: HTMLDivElement,
  previous: PdfLayoutViewport,
  viewerElement: HTMLDivElement | null,
): number | null {
  const preset = String(pdfViewer.currentScaleValue ?? '');
  if (!PDF_FIT_SCALE_PRESETS.has(preset)) {
    return null;
  }

  const nextWidth = container.clientWidth;
  const nextHeight = container.clientHeight;
  if (previous.width <= 0 || previous.height <= 0 || nextWidth <= 0 || nextHeight <= 0) {
    return null;
  }

  const currentScale = Number(pdfViewer.currentScale);
  const currentPageNumber = Number(pdfViewer.currentPageNumber);
  const currentPageSelector = Number.isFinite(currentPageNumber) && currentPageNumber > 0
    ? `.page[data-page-number="${Math.round(currentPageNumber)}"]`
    : '';
  const page = viewerElement?.querySelector<HTMLElement>(
    currentPageSelector || '.page',
  ) ?? viewerElement?.querySelector<HTMLElement>('.page');
  const renderedWidth = page
    ? page.offsetWidth || page.getBoundingClientRect?.().width || 0
    : 0;
  const renderedHeight = page
    ? page.offsetHeight || page.getBoundingClientRect?.().height || 0
    : 0;

  if (
    Number.isFinite(currentScale) &&
    currentScale > 0 &&
    renderedWidth > 0 &&
    renderedHeight > 0
  ) {
    const pageWidthScale = nextWidth / (renderedWidth / currentScale);
    const pageHeightScale = nextHeight / (renderedHeight / currentScale);
    let targetScale = 0;

    if (preset === 'page-width') {
      targetScale = pageWidthScale;
    } else if (preset === 'page-height') {
      targetScale = pageHeightScale;
    } else if (preset === 'page-fit') {
      targetScale = Math.min(pageWidthScale, pageHeightScale);
    } else if (preset === 'auto') {
      const horizontalScale = renderedWidth <= renderedHeight
        ? pageWidthScale
        : Math.min(pageHeightScale, pageWidthScale);
      targetScale = Math.min(PDF_MAX_AUTO_SCALE, horizontalScale);
    }

    if (Number.isFinite(targetScale) && targetScale > 0) {
      return targetScale / currentScale;
    }
  }

  const widthFactor = nextWidth / previous.width;
  const heightFactor = nextHeight / previous.height;
  if (preset === 'page-width') {
    return widthFactor;
  }
  if (preset === 'page-height') {
    return heightFactor;
  }
  return Math.min(widthFactor, heightFactor);
}

type LocaleText = (zh: string, en: string) => string;
// pdfjs-dist 的运行时句柄与官方 .d.ts 存在差异，只在边界处集中用别名标注。
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- pdfjs 运行时 API 与类型声明不一致
type PdfJsLoose = any;

type MutableRef<T> = { current: T };

export function filterVisibleOverlayBlocks(
  blocks: readonly PositionedMineruBlock[],
  hiddenBlockIds?: ReadonlySet<string>,
): PositionedMineruBlock[] {
  if (!hiddenBlockIds || hiddenBlockIds.size === 0) {
    return blocks.filter((block) => shouldCreateHotspot(block));
  }
  return blocks.filter(
    (block) => !hiddenBlockIds.has(block.blockId) && shouldCreateHotspot(block),
  );
}

export function resolveOverlayBlockMarkdown(
  block: PositionedMineruBlock,
  getBlockOverrideMarkdown?: (blockId: string) => string | undefined,
): string {
  const override = getBlockOverrideMarkdown?.(block.blockId)?.trim();
  return override || extractTranslatableMarkdownFromMineruBlock(block).trim();
}

interface UsePdfBlockOverlayOptions {
  active: boolean;
  activeBlockId: string | null;
  activeHighlight: PdfHighlightTarget | null;
  activeRef: MutableRef<boolean>;
  annotations: PaperAnnotation[];
  blockById?: ReadonlyMap<string, PositionedMineruBlock>;
  blockClickOpensQuickActions: boolean;
  blocks: PositionedMineruBlock[];
  hiddenBlockIds?: ReadonlySet<string>;
  getBlockOverrideMarkdown?: (blockId: string) => string | undefined;
  clearPendingBlockSelect: () => void;
  containerRef: MutableRef<HTMLDivElement | null>;
  currentPage: number;
  documentInit: PdfJsDocumentInit | null;
  editorToolRef: MutableRef<AnnotationEditorTool>;
  hoveredBlockId?: string | null;
  l: LocaleText;
  onAddBlockToNote?: (block: PositionedMineruBlock, selection: TextSelectionPayload) => void;
  onAskBlockInQa?: (block: PositionedMineruBlock) => void;
  onBlockHover?: (block: PositionedMineruBlock | null) => void;
  onBlockSelect: (block: PositionedMineruBlock, context?: PdfBlockSelectContext) => void;
  pageCount: number;
  pageSizes: Record<number, PageSize>;
  pageSyncSignal?: { context: string; page: number; token: number } | null;
  pdfViewerRef: MutableRef<PdfJsLoose>;
  pendingBlockSelectTimerRef: MutableRef<number | null>;
  requestPageSize: (pageIndex: number) => void;
  resolveOriginalPageForSources: (
    pageIndex: number,
    renderedPage: PageSize,
    sources: BBoxPageSizeSource[],
  ) => PageSize | null;
  retrySavedScrollRestoreRef: MutableRef<() => void>;
  sourceSignature: string;
  source: import('../../../types/reader').PdfSource;
  tabId?: string;
  viewerRef: MutableRef<HTMLDivElement | null>;
}

export function usePdfBlockOverlay({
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
  clearPendingBlockSelect,
  containerRef,
  currentPage,
  documentInit,
  editorToolRef,
  hoveredBlockId = null,
  l,
  onAddBlockToNote,
  onAskBlockInQa,
  onBlockHover,
  onBlockSelect,
  pageCount,
  pageSizes,
  pageSyncSignal,
  pdfViewerRef,
  pendingBlockSelectTimerRef,
  requestPageSize,
  resolveOriginalPageForSources,
  retrySavedScrollRestoreRef,
  sourceSignature,
  source,
  tabId,
  viewerRef,
}: UsePdfBlockOverlayOptions) {
  const [pageHosts, setPageHosts] = useState<Record<number, PageHostState>>({});
  const [blockContextMenu, setBlockContextMenu] = useState<{
    block: PositionedMineruBlock;
    x: number;
    y: number;
    anchorClientRect?: TextSelectionPayload['anchorClientRect'];
  } | null>(null);
  const pageHostsRef = useRef<Record<number, PageHostState>>({});
  const resizeObserverRef = useRef<ResizeObserver | null>(null);
  const mutationObserverRef = useRef<MutationObserver | null>(null);
  const observedPageElementsRef = useRef<Set<HTMLDivElement>>(new Set());
  const pointerStartRef = useRef<{ x: number; y: number } | null>(null);
  const hoveredBlockIdRef = useRef<string | null>(hoveredBlockId);
  const onBlockHoverRef = useRef(onBlockHover);
  onBlockHoverRef.current = onBlockHover;
  const onAskBlockInQaRef = useRef(onAskBlockInQa);
  onAskBlockInQaRef.current = onAskBlockInQa;
  const renderedPagesRef = useRef<Map<number, PageSize>>(new Map());
  const layoutViewportRef = useRef<PdfLayoutViewport | null>(null);
  const previewTransformRef = useRef<PdfPreviewTransform | null>(null);
  const layoutDirtyRef = useRef(false);
  const layoutForceRef = useRef(false);
  const hostsDirtyRef = useRef(false);
  const layoutCommitFrameRef = useRef(0);
  const mutationFrameRef = useRef(0);
  const resizeCommitTimerRef = useRef<number | null>(null);
  const resizeCommitPendingRef = useRef(false);

  useEffect(() => {
    hoveredBlockIdRef.current = hoveredBlockId;
  }, [hoveredBlockId]);

  const blockById = useMemo<ReadonlyMap<string, PositionedMineruBlock>>(() => {
    if (externalBlockById) {
      return externalBlockById;
    }

    const map = new Map<string, PositionedMineruBlock>();

    for (const block of blocks) {
      map.set(block.blockId, block);
    }

    return map;
  }, [blocks, externalBlockById]);

  const resolveBlockContentSource = useCallback(
    (block: PositionedMineruBlock) =>
      resolveMineruBlockContentSource(block, blockById as Map<string, PositionedMineruBlock>),
    [blockById],
  );

  const hasTranslatableBlockText = useCallback((block: PositionedMineruBlock) => {
    if (getBlockOverrideMarkdown?.(block.blockId)?.trim()) {
      return true;
    }
    const cached = blockHasTextCache.get(block);
    if (cached !== undefined) {
      return cached;
    }
    const computed = Boolean(extractTextFromMineruBlock(block).trim());
    blockHasTextCache.set(block, computed);
    return computed;
  }, [getBlockOverrideMarkdown]);

  const blocksByPage = useMemo(() => {
    const map = new Map<number, PositionedMineruBlock[]>();

    for (const block of blocks) {
      if (!blockHasTextCache.has(block)) {
        blockHasTextCache.set(block, Boolean(extractTextFromMineruBlock(block).trim()));
      }

      if (hiddenBlockIds?.has(block.blockId)) {
        continue;
      }

      if (!shouldCreateHotspot(block)) {
        continue;
      }

      const pageBlocks = map.get(block.pageIndex) ?? [];
      pageBlocks.push(block);
      map.set(block.pageIndex, pageBlocks);
    }

    return map;
  }, [blocks, hiddenBlockIds]);

  const renderedPageByIndex = useMemo(() => {
    const nextMap = new Map<number, PageSize>();
    for (const [key, host] of Object.entries(pageHosts)) {
      const pageIndex = Number(key);
      if (!host || host.width <= 0 || host.height <= 0) {
        continue;
      }
      const previous = renderedPagesRef.current.get(pageIndex);
      if (previous && previous.width === host.width && previous.height === host.height) {
        nextMap.set(pageIndex, previous);
      } else {
        nextMap.set(pageIndex, { width: host.width, height: host.height });
      }
    }
    renderedPagesRef.current = nextMap;
    return nextMap;
  }, [pageHosts]);

  const activeBlock = activeBlockId ? blockById.get(activeBlockId) ?? null : null;
  const hoveredBlock = hoveredBlockId ? blockById.get(hoveredBlockId) ?? null : null;

  const annotationsByPage = useMemo(() => {
    const map = new Map<number, PaperAnnotation[]>();

    for (const annotation of annotations) {
      if (!isValidBBox(annotation.bbox)) {
        continue;
      }

      const pageAnnotations = map.get(annotation.pageIndex) ?? [];
      pageAnnotations.push(annotation);
      map.set(annotation.pageIndex, pageAnnotations);
    }

    return map;
  }, [annotations]);

  const overlayPageIndexes = useMemo(() => {
    const indexes = new Set<number>();
    const currentPageIndex = Math.max(0, currentPage - 1);

    for (
      let pageIndex = Math.max(0, currentPageIndex - OVERLAY_PAGE_RADIUS);
      pageIndex <= Math.min(Math.max(0, pageCount - 1), currentPageIndex + OVERLAY_PAGE_RADIUS);
      pageIndex += 1
    ) {
      indexes.add(pageIndex);
    }

    if (activeBlock) indexes.add(activeBlock.pageIndex);
    if (hoveredBlock) indexes.add(hoveredBlock.pageIndex);
    if (activeHighlight) indexes.add(activeHighlight.pageIndex);
    // A distant sync target needs a host before its token can be acknowledged.
    // The usual current-page radius alone never materializes that target.
    if (pageSyncSignal?.context === sourceSignature && pageCount > 0 &&
      Number.isFinite(pageSyncSignal.page) && pageSyncSignal.page > 0) {
      indexes.add(Math.min(pageCount - 1, Math.max(0, Math.round(pageSyncSignal.page) - 1)));
    }

    return Array.from(indexes).sort((left, right) => left - right);
  }, [activeBlock, activeHighlight, currentPage, hoveredBlock, pageCount, pageSyncSignal, sourceSignature]);
  const overlayPageIndexesRef = useRef(overlayPageIndexes);
  overlayPageIndexesRef.current = overlayPageIndexes;

  const resolvePageOverlaySources = useCallback(
    (pageIndex: number): BBoxPageSizeSource[] => {
      const sources: BBoxPageSizeSource[] = [
        ...(blocksByPage.get(pageIndex) ?? []),
        ...(annotationsByPage.get(pageIndex) ?? []),
      ];

      if (activeBlock?.pageIndex === pageIndex) {
        sources.push(activeBlock);
      }

      if (hoveredBlock?.pageIndex === pageIndex) {
        sources.push(hoveredBlock);
      }

      if (activeHighlight?.pageIndex === pageIndex) {
        sources.push(blockById.get(activeHighlight.blockId) ?? activeHighlight);
      }

      return sources;
    },
    [
      activeBlock,
      activeHighlight,
      annotationsByPage,
      blockById,
      blocksByPage,
      hoveredBlock,
    ],
  );

  const syncPageHosts = useCallback(() => {
    const viewer = viewerRef.current;
    const observer = resizeObserverRef.current;

    if (!viewer || !observer) {
      return false;
    }

    if (isPdfPaneResizeActive()) {
      hostsDirtyRef.current = true;
      return false;
    }

    const nextHosts: Record<number, PageHostState> = {};
    const nextObservedElements = new Set<HTMLDivElement>();

    for (const pageIndex of overlayPageIndexesRef.current) {
      const element = viewer.querySelector<HTMLDivElement>(
        `.page[data-page-number="${pageIndex + 1}"]`,
      );

      if (!element) {
        continue;
      }

      const overlayElement = ensurePageOverlayElement(element);
      nextObservedElements.add(element);

      if (!observedPageElementsRef.current.has(element)) {
        observer.observe(element);
      }

      nextHosts[pageIndex] = {
        element,
        overlayElement,
        width: element.clientWidth || element.getBoundingClientRect().width,
        height: element.clientHeight || element.getBoundingClientRect().height,
      };
    }

    for (const element of observedPageElementsRef.current) {
      if (!nextObservedElements.has(element)) {
        observer.unobserve(element);
      }
    }

    observedPageElementsRef.current = nextObservedElements;

    const changed = !arePageHostsEqual(pageHostsRef.current, nextHosts);

    if (changed) {
      pageHostsRef.current = nextHosts;
      setPageHosts(nextHosts);
    }

    return changed;
  }, [viewerRef]);

  const cancelPendingResizeCommit = useCallback(() => {
    if (resizeCommitTimerRef.current !== null) {
      window.clearTimeout(resizeCommitTimerRef.current);
      resizeCommitTimerRef.current = null;
    }
    resizeCommitPendingRef.current = false;
  }, []);

  const clearPdfPreviewTransform = useCallback(() => {
    const preview = previewTransformRef.current;
    const viewer = preview?.viewer ?? viewerRef.current;

    if (preview && viewer) {
      viewer.style.transform = preview.previousTransform;
      viewer.style.transformOrigin = preview.previousTransformOrigin;
    }
    if (viewer?.dataset) {
      delete viewer.dataset.pdfResizePreview;
    }
    previewTransformRef.current = null;
  }, [viewerRef]);

  const applyPdfPreviewLayout = useCallback(() => {
    const pdfViewer = pdfViewerRef.current;
    const container = containerRef.current;
    const viewer = viewerRef.current;
    const previous = layoutViewportRef.current;

    if (
      !activeRef.current ||
      !pdfViewer ||
      !container ||
      container.clientWidth <= 0 ||
      container.clientHeight <= 0
    ) {
      return;
    }

    layoutDirtyRef.current = true;
    if (!viewer || !previous || previous.viewer !== pdfViewer) {
      clearPdfPreviewTransform();
      if (viewer?.dataset) {
        viewer.dataset.pdfResizePreview = 'frozen';
      }
      return;
    }

    const factor = resolvePdfPreviewScaleFactor(pdfViewer, container, previous, viewer);
    if (factor === null) {
      clearPdfPreviewTransform();
      if (viewer.dataset) {
        viewer.dataset.pdfResizePreview = 'frozen';
      }
      return;
    }

    let preview = previewTransformRef.current;
    if (preview && preview.viewer !== viewer) {
      clearPdfPreviewTransform();
      preview = null;
    }
    if (!preview) {
      preview = {
        viewer,
        previousTransform: viewer.style.transform || '',
        previousTransformOrigin: viewer.style.transformOrigin || '',
      };
      previewTransformRef.current = preview;
    }

    if (Math.abs(factor - 1) < 0.0005) {
      viewer.style.transform = preview.previousTransform;
      viewer.style.transformOrigin = preview.previousTransformOrigin;
    } else {
      viewer.style.transformOrigin = '50% 0';
      viewer.style.transform = `scale(${Math.max(0.1, Math.min(10, factor)).toFixed(4)})`;
    }
    if (viewer.dataset) {
      viewer.dataset.pdfResizePreview = 'fit';
    }
  }, [
    activeRef,
    clearPdfPreviewTransform,
    containerRef,
    pdfViewerRef,
    viewerRef,
  ]);

  const commitPdfViewerLayout = useCallback(() => {
    const pdfViewer = pdfViewerRef.current;
    const container = containerRef.current;

    if (
      !activeRef.current ||
      !pdfViewer ||
      !container ||
      container.clientWidth <= 0 ||
      container.clientHeight <= 0
    ) {
      return;
    }

    const width = container.clientWidth;
    const height = container.clientHeight;
    const previous = layoutViewportRef.current;
    const viewerChanged = !previous || previous.viewer !== pdfViewer;
    const viewportChanged =
      viewerChanged || previous.width !== width || previous.height !== height;
    const force = layoutForceRef.current;
    const dirty = layoutDirtyRef.current;
    const shouldUpdate = viewportChanged || force || dirty;

    layoutForceRef.current = false;
    layoutDirtyRef.current = false;
    clearPdfPreviewTransform();

    if (shouldUpdate) {
      try {
        layoutViewportRef.current = { viewer: pdfViewer, width, height };
        if (viewportChanged) {
          // PDF.js update() renders visible pages but does not recalculate fit scales.
          // Reapply only fit presets; a user's numeric zoom must survive resizing.
          const preset = String(pdfViewer.currentScaleValue ?? '');
          if (PDF_FIT_SCALE_PRESETS.has(preset)) {
            pdfViewer.currentScaleValue = preset;
          }
        }
        pdfViewer.update?.();
      } catch {
        // PDF.js can throw while a document is still being attached.
      }
    }

    const hostsChanged = syncPageHosts();
    const hadHostsDirty = hostsDirtyRef.current;
    hostsDirtyRef.current = false;
    if (hostsChanged || viewerChanged || viewportChanged || hadHostsDirty) {
      retrySavedScrollRestoreRef.current();
    }
  }, [
    activeRef,
    clearPdfPreviewTransform,
    containerRef,
    pdfViewerRef,
    retrySavedScrollRestoreRef,
    syncPageHosts,
  ]);

  const commitPdfPagesInitLayout = useCallback(() => {
    const pdfViewer = pdfViewerRef.current;
    const container = containerRef.current;

    if (
      !activeRef.current ||
      !pdfViewer ||
      !container ||
      container.clientWidth <= 0 ||
      container.clientHeight <= 0
    ) {
      return;
    }

    clearPdfPreviewTransform();
    layoutViewportRef.current = {
      viewer: pdfViewer,
      width: container.clientWidth,
      height: container.clientHeight,
    };
    layoutDirtyRef.current = false;
    layoutForceRef.current = false;
    hostsDirtyRef.current = false;

    try {
      pdfViewer.update?.();
    } catch {
      // PDF.js can throw while pages are still being attached.
    }
  }, [
    activeRef,
    clearPdfPreviewTransform,
    containerRef,
    hostsDirtyRef,
    layoutDirtyRef,
    layoutForceRef,
    layoutViewportRef,
    pdfViewerRef,
  ]);

  const finalizePdfZoomAction = useCallback(
    (pdfViewer: PdfJsLoose, action: (viewer: PdfJsLoose) => void): boolean => {
      const container = containerRef.current;
      if (
        !activeRef.current ||
        !pdfViewer ||
        !container ||
        container.clientWidth <= 0 ||
        container.clientHeight <= 0
      ) {
        return false;
      }

      const width = container.clientWidth;
      const height = container.clientHeight;
      const previous = layoutViewportRef.current;
      const viewportChanged =
        !previous ||
        previous.viewer !== pdfViewer ||
        previous.width !== width ||
        previous.height !== height;

      cancelPendingResizeCommit();
      clearPdfPreviewTransform();
      layoutViewportRef.current = { viewer: pdfViewer, width, height };
      layoutDirtyRef.current = false;
      layoutForceRef.current = false;
      hostsDirtyRef.current = false;

      try {
        action(pdfViewer);
      } catch {
        return false;
      }

      const hostsChanged = syncPageHosts();
      if (hostsChanged || viewportChanged) {
        retrySavedScrollRestoreRef.current();
      }
      return true;
    },
    [
      activeRef,
      cancelPendingResizeCommit,
      clearPdfPreviewTransform,
      containerRef,
      hostsDirtyRef,
      layoutDirtyRef,
      layoutForceRef,
      layoutViewportRef,
      retrySavedScrollRestoreRef,
      syncPageHosts,
    ],
  );

  const schedulePdfCommit = useCallback(() => {
    if (layoutCommitFrameRef.current) {
      return;
    }

    layoutCommitFrameRef.current = window.requestAnimationFrame(() => {
      layoutCommitFrameRef.current = 0;
      if (!activeRef.current) {
        return;
      }
      if (isPdfPaneResizeActive()) {
        layoutDirtyRef.current = true;
        applyPdfPreviewLayout();
        return;
      }
      commitPdfViewerLayout();
    });
  }, [activeRef, applyPdfPreviewLayout, commitPdfViewerLayout]);

  const refreshPdfViewerLayout = useCallback(() => {
    if (!activeRef.current) {
      return;
    }

    layoutForceRef.current = true;
    layoutDirtyRef.current = true;
    if (isPdfPaneResizeActive()) {
      applyPdfPreviewLayout();
      return;
    }
    schedulePdfCommit();
  }, [
    activeRef,
    applyPdfPreviewLayout,
    schedulePdfCommit,
  ]);

  const scheduleDebouncedPdfResizeCommit = useCallback(() => {
    if (!activeRef.current) {
      return;
    }

    resizeCommitPendingRef.current = true;
    if (resizeCommitTimerRef.current !== null) {
      window.clearTimeout(resizeCommitTimerRef.current);
      resizeCommitTimerRef.current = null;
    }

    // Frame 1: apply CSS scale preview for the newly committed split ratio.
    // Full-resolution PDF.js redraw waits for the 120ms debounce timer.
    if (layoutCommitFrameRef.current) {
      window.cancelAnimationFrame(layoutCommitFrameRef.current);
    }
    layoutCommitFrameRef.current = window.requestAnimationFrame(() => {
      layoutCommitFrameRef.current = 0;
      if (!activeRef.current) {
        cancelPendingResizeCommit();
        return;
      }
      if (isPdfPaneResizeActive()) {
        cancelPendingResizeCommit();
        applyPdfPreviewLayout();
        return;
      }
      const container = containerRef.current;
      const previous = layoutViewportRef.current;
      const resized = container && previous
        ? container.clientWidth !== previous.width ||
          container.clientHeight !== previous.height
        : false;
      const needsCommit =
        layoutDirtyRef.current ||
        layoutForceRef.current ||
        hostsDirtyRef.current ||
        previewTransformRef.current !== null ||
        resized;

      if (!needsCommit) {
        cancelPendingResizeCommit();
        return;
      }

      layoutDirtyRef.current = true;
      applyPdfPreviewLayout();

      if (resizeCommitTimerRef.current !== null) {
        window.clearTimeout(resizeCommitTimerRef.current);
      }
      resizeCommitTimerRef.current = window.setTimeout(() => {
        resizeCommitTimerRef.current = null;
        resizeCommitPendingRef.current = false;
        if (!activeRef.current || isPdfPaneResizeActive()) {
          return;
        }
        schedulePdfCommit();
      }, PDF_RESIZE_COMMIT_DEBOUNCE_MS);
    });
  }, [
    activeRef,
    applyPdfPreviewLayout,
    cancelPendingResizeCommit,
    containerRef,
    schedulePdfCommit,
  ]);

  const markPdfLayoutDirty = useCallback((entries: ResizeObserverEntry[] = []) => {
    if (!activeRef.current) {
      return;
    }

    const container = containerRef.current;
    const pdfViewer = pdfViewerRef.current;
    const previous = layoutViewportRef.current;
    const containerChanged = !container || !previous || previous.viewer !== pdfViewer ||
      previous.width !== container.clientWidth ||
      previous.height !== container.clientHeight;
    const pageTargetChanged = entries.some((entry) => entry.target !== container);
    if (pageTargetChanged) {
      hostsDirtyRef.current = true;
    }
    if (
      !containerChanged &&
      !layoutForceRef.current &&
      previewTransformRef.current === null
    ) {
      if (hostsDirtyRef.current && !isPdfPaneResizeActive() && !resizeCommitPendingRef.current) {
        schedulePdfCommit();
      }
      return;
    }

    layoutDirtyRef.current = true;
    if (isPdfPaneResizeActive()) {
      cancelPendingResizeCommit();
      applyPdfPreviewLayout();
      return;
    }
    if (resizeCommitPendingRef.current) {
      applyPdfPreviewLayout();
      return;
    }
    schedulePdfCommit();
  }, [
    activeRef,
    applyPdfPreviewLayout,
    cancelPendingResizeCommit,
    containerRef,
    pdfViewerRef,
    schedulePdfCommit,
  ]);

  const resetPageHosts = useCallback(() => {
    pageHostsRef.current = {};
    setPageHosts({});
  }, []);

  const resolveOverlayPageOriginal = useCallback(
    (pageIndex: number, renderedPage: PageSize) => {
      const pageBlocks = blocksByPage.get(pageIndex) ?? [];
      const pageAnnotations = annotationsByPage.get(pageIndex) ?? [];
      const activePageBlock =
        activeBlock?.pageIndex === pageIndex ? activeBlock : null;
      const activeHighlightSource =
        activeHighlight && activeHighlight.pageIndex === pageIndex
          ? blockById.get(activeHighlight.blockId) ?? activeHighlight
          : null;

      return resolveOverlayOriginalPage(
        pageSizes[pageIndex],
        renderedPage,
        [
          ...pageBlocks,
          ...pageAnnotations,
          activePageBlock,
          activeHighlightSource,
        ],
      );
    },
    [
      activeBlock,
      activeHighlight,
      annotationsByPage,
      blockById,
      blocksByPage,
      pageSizes,
    ],
  );

  useEffect(() => {
    if (!active) {
      return undefined;
    }

    const observer = new ResizeObserver((entries) => {
      markPdfLayoutDirty(entries);
    });
    const mutationObserver = new MutationObserver(() => {
      if (mutationFrameRef.current) {
        return;
      }
      mutationFrameRef.current = window.requestAnimationFrame(() => {
        mutationFrameRef.current = 0;
        if (!activeRef.current) {
          return;
        }
        if (isPdfPaneResizeActive()) {
          hostsDirtyRef.current = true;
          return;
        }
        if (syncPageHosts()) {
          retrySavedScrollRestoreRef.current();
        }
      });
    });
    const finishPaneResize = () => {
      if (!activeRef.current) {
        return;
      }
      scheduleDebouncedPdfResizeCommit();
    };

    resizeObserverRef.current = observer;
    mutationObserverRef.current = mutationObserver;
    if (containerRef.current) observer.observe(containerRef.current);
    syncPageHosts();
    refreshPdfViewerLayout();
    window.addEventListener(RESIZE_END_EVENT, finishPaneResize);

    const viewer = viewerRef.current;

    if (viewer) {
      mutationObserver.observe(viewer, {
        childList: true,
      });
    }

    return () => {
      window.removeEventListener(RESIZE_END_EVENT, finishPaneResize);
      cancelPendingResizeCommit();
      if (layoutCommitFrameRef.current) {
        window.cancelAnimationFrame(layoutCommitFrameRef.current);
        layoutCommitFrameRef.current = 0;
      }
      if (mutationFrameRef.current) {
        window.cancelAnimationFrame(mutationFrameRef.current);
        mutationFrameRef.current = 0;
      }
      clearPdfPreviewTransform();
      observer.disconnect();
      mutationObserver.disconnect();
      observedPageElementsRef.current = new Set();
      resizeObserverRef.current = null;
      mutationObserverRef.current = null;
      layoutDirtyRef.current = false;
      layoutForceRef.current = false;
      hostsDirtyRef.current = false;
    };
  }, [
    active,
    activeRef,
    cancelPendingResizeCommit,
    clearPdfPreviewTransform,
    containerRef,
    hostsDirtyRef,
    layoutCommitFrameRef,
    layoutDirtyRef,
    layoutForceRef,
    markPdfLayoutDirty,
    mutationFrameRef,
    previewTransformRef,
    refreshPdfViewerLayout,
    retrySavedScrollRestoreRef,
    scheduleDebouncedPdfResizeCommit,
    syncPageHosts,
    viewerRef,
  ]);

  useEffect(() => {
    if (!active) {
      return;
    }

    syncPageHosts();
  }, [active, overlayPageIndexes, syncPageHosts]);

  useEffect(() => {
    if (!active || !documentInit) {
      return undefined;
    }

    let firstFrame = 0;
    let secondFrame = 0;

    firstFrame = window.requestAnimationFrame(() => {
      refreshPdfViewerLayout();
      secondFrame = window.requestAnimationFrame(refreshPdfViewerLayout);
    });

    return () => {
      if (firstFrame !== 0) {
        window.cancelAnimationFrame(firstFrame);
      }

      if (secondFrame !== 0) {
        window.cancelAnimationFrame(secondFrame);
      }
    };
  }, [active, documentInit, refreshPdfViewerLayout]);

  useEffect(() => {
    if (!active) {
      return;
    }

    for (const pageIndex of overlayPageIndexes) {
      const host = pageHosts[pageIndex];

      if (!host) {
        continue;
      }

      const renderedPage = {
        width: host.width,
        height: host.height,
      };

      if (renderedPage.width <= 0 || renderedPage.height <= 0) {
        continue;
      }

      const originalPage = resolveOverlayOriginalPage(
        pageSizes[pageIndex],
        renderedPage,
        resolvePageOverlaySources(pageIndex),
      );

      if (!originalPage) {
        requestPageSize(pageIndex);
      }
    }
  }, [
    active,
    overlayPageIndexes,
    pageHosts,
    pageSizes,
    requestPageSize,
    resolvePageOverlaySources,
  ]);

  const buildBlockPdfLocation = useCallback(
    (block: PositionedMineruBlock): TextSelectionPayload['pdfLocation'] =>
      block.bbox
        ? {
            pageNumber: block.pageIndex + 1,
            bbox: block.bbox,
            bboxCoordinateSystem: block.bboxCoordinateSystem,
            bboxPageSize: block.bboxPageSize,
          }
        : undefined,
    [],
  );

  const buildBlockSelectionPayload = useCallback(
    (
      block: PositionedMineruBlock,
      options: {
        x: number;
        y: number;
        anchorClientRect?: TextSelectionPayload['anchorClientRect'];
      },
    ): TextSelectionPayload | null => {
      const contentBlock = resolveBlockContentSource(block);
      const text = resolveOverlayBlockMarkdown(contentBlock, getBlockOverrideMarkdown);

      if (!text && !['image', 'table'].includes(block.type)) {
        return null;
      }

      return {
        text,
        blockId: contentBlock.blockId,
        anchorClientX: options.x,
        anchorClientY: options.y,
        anchorClientRect: options.anchorClientRect,
        placement: 'bottom',
        pdfLocation: buildBlockPdfLocation(block),
      };
    },
    [buildBlockPdfLocation, getBlockOverrideMarkdown, resolveBlockContentSource],
  );

  const blockContextMenuEntries = useMemo<ContextMenuEntry[]>(() => {
    if (!blockContextMenu || (!onAddBlockToNote && !onAskBlockInQa)) {
      return [];
    }

    const entries: ContextMenuEntry[] = [];

    if (onAskBlockInQa) {
      entries.push({
        id: 'ask-block-in-qa',
        label: askAboutBlockLabel(blockContextMenu.block.type, l),
        icon: <MessageSquare className="h-4 w-4" strokeWidth={1.9} />,
        tone: 'accent',
        onSelect: () => {
          onAskBlockInQa(blockContextMenu.block);
        },
      });
    }

    if (onAddBlockToNote) {
      const selection = buildBlockSelectionPayload(blockContextMenu.block, {
        x: blockContextMenu.x,
        y: blockContextMenu.y,
        anchorClientRect: blockContextMenu.anchorClientRect,
      });

      entries.push({
        id: 'add-block-to-note',
        label: ['image', 'table'].includes(blockContextMenu.block.type)
          ? l('插入图片到笔记', 'Insert image into note') : l('整块加入笔记', 'Add Whole Block to Note'),
        icon: <FilePlus2 className="h-4 w-4" strokeWidth={1.9} />,
        tone: entries.length > 0 ? 'default' : 'accent',
        disabled: !selection,
        onSelect: async () => {
          if (selection) {
            if (['image', 'table'].includes(blockContextMenu.block.type) && source) {
              const src = await getPdfBlockCropDataUrl(source, blockContextMenu.block);
              if (!src) return;
              const caption =
                getBlockOverrideMarkdown?.(blockContextMenu.block.blockId)?.trim() ||
                extractTextFromMineruBlock(blockContextMenu.block).trim() ||
                l(`第 ${blockContextMenu.block.pageIndex + 1} 页图片`, `Figure on page ${blockContextMenu.block.pageIndex + 1}`);
              selection.text = caption;
              selection.image = {
                src, alt: caption, title: caption, caption,
                pageIndex: blockContextMenu.block.pageIndex,
                blockId: blockContextMenu.block.blockId,
                bbox: blockContextMenu.block.bbox,
              };
            }
            onAddBlockToNote(blockContextMenu.block, selection);
          }
        },
      });
    }

    return entries;
  }, [blockContextMenu, buildBlockSelectionPayload, getBlockOverrideMarkdown, l, onAddBlockToNote, onAskBlockInQa, source]);

  useEffect(() => {
    const viewer = viewerRef.current;

    if (!active || !viewer) {
      return undefined;
    }

    let pendingMove: {
      target: EventTarget | null;
      clientX: number;
      clientY: number;
    } | null = null;
    let moveAnimationFrame: number | null = null;

    const commitBlockHover = (block: PositionedMineruBlock | null) => {
      const nextBlockId = block?.blockId ?? null;

      if (tabId) {
        hoveredBlockIdRef.current = nextBlockId;
        if (getHoveredBlockId(tabId) === nextBlockId) {
          return;
        }
        setHoveredBlock(tabId, nextBlockId);
        return;
      }

      if (hoveredBlockIdRef.current === nextBlockId) {
        return;
      }

      hoveredBlockIdRef.current = nextBlockId;
      onBlockHoverRef.current?.(block);
    };

    const cancelPendingMove = () => {
      if (moveAnimationFrame !== null) {
        window.cancelAnimationFrame(moveAnimationFrame);
        moveAnimationFrame = null;
      }
      pendingMove = null;
    };

    const getPointerPageTarget = (event: PointerEvent | MouseEvent) =>
      getPageTargetFromEvent(event.target, event.clientX, event.clientY, viewer);

    const getPointerRenderedPage = (pageTarget: ReturnType<typeof getPageTargetFromEvent>) => {
      if (!pageTarget) {
        return null;
      }

      return pageHostsRef.current[pageTarget.pageIndex] ?? getRenderedPageSize(pageTarget.pageElement);
    };

    const resolvePointerBlockHit = (event: MouseEvent | PointerEvent) => {
      const pageTarget = getPointerPageTarget(event);

      if (!pageTarget) {
        return null;
      }

      const renderedPage = getPointerRenderedPage(pageTarget);

      if (!renderedPage) {
        return null;
      }

      const pageBlocks = blocksByPage.get(pageTarget.pageIndex) ?? [];
      const originalPage = resolveOriginalPageForSources(
        pageTarget.pageIndex,
        renderedPage,
        pageBlocks,
      );

      if (!originalPage) {
        return null;
      }

      const hit = resolvePdfBlockHitByPoint(
        event.clientX,
        event.clientY,
        pageTarget.pageElement,
        pageBlocks,
        originalPage,
        renderedPage,
        resolveBlockContentSource,
        hasTranslatableBlockText,
      );

      if (!hit) {
        return null;
      }

      return {
        block: hit.block,
        anchorBlock: hit.anchorBlock,
        anchorClientRect: resolveBlockClientRect(
          pageTarget.pageElement,
          hit.anchorBlock,
          originalPage,
          renderedPage,
        ),
        pdfLocation: buildBlockPdfLocation(hit.anchorBlock),
      };
    };

    const runPendingMoveHitTest = () => {
      moveAnimationFrame = null;
      const move = pendingMove;
      pendingMove = null;

      if (!move) {
        return;
      }

      if (editorToolRef.current !== 'none') {
        commitBlockHover(null);
        return;
      }

      if (hasActiveTextSelection() || isAnnotationUiTarget(move.target)) {
        return;
      }

      const pageTarget = getPageTargetFromEvent(
        move.target,
        move.clientX,
        move.clientY,
        viewer,
      );

      if (!pageTarget) {
        commitBlockHover(null);
        return;
      }

      const pageBlocks = blocksByPage.get(pageTarget.pageIndex) ?? [];
      const renderedPage = getPointerRenderedPage(pageTarget);

      if (!renderedPage) {
        commitBlockHover(null);
        return;
      }

      const originalPage = resolveOriginalPageForSources(
        pageTarget.pageIndex,
        renderedPage,
        pageBlocks,
      );

      if (!originalPage) {
        commitBlockHover(null);
        return;
      }

      const hit = resolvePdfBlockHitByPoint(
        move.clientX,
        move.clientY,
        pageTarget.pageElement,
        pageBlocks,
        originalPage,
        renderedPage,
        resolveBlockContentSource,
        hasTranslatableBlockText,
      );

      commitBlockHover(hit?.block ?? null);
    };

    const handlePointerDown = (event: PointerEvent) => {
      clearPendingBlockSelect();

      if (editorToolRef.current !== 'none') {
        pointerStartRef.current = null;
        cancelPendingMove();
        commitBlockHover(null);
        return;
      }

      if (isAnnotationUiTarget(event.target)) {
        return;
      }

      const pageTarget = getPointerPageTarget(event);

      if (!pageTarget) {
        pointerStartRef.current = null;
        return;
      }

      pointerStartRef.current = {
        x: event.clientX,
        y: event.clientY,
      };
    };

    const handlePointerMove = (event: PointerEvent) => {
      if (editorToolRef.current !== 'none') {
        cancelPendingMove();
        commitBlockHover(null);
        return;
      }

      if (event.buttons !== 0) {
        return;
      }

      pendingMove = {
        target: event.target,
        clientX: event.clientX,
        clientY: event.clientY,
      };

      if (moveAnimationFrame === null) {
        moveAnimationFrame = window.requestAnimationFrame(runPendingMoveHitTest);
      }
    };

    const handlePointerUp = (event: PointerEvent) => {
      if (editorToolRef.current !== 'none') {
        pointerStartRef.current = null;
        return;
      }

      const pageTarget = getPointerPageTarget(event);

      if (!pageTarget) {
        pointerStartRef.current = null;
        return;
      }

      if (isAnnotationUiTarget(event.target)) {
        pointerStartRef.current = null;
        return;
      }

      const renderedPage = getPointerRenderedPage(pageTarget);

      if (!renderedPage) {
        pointerStartRef.current = null;
        return;
      }

      const pointerStart = pointerStartRef.current;
      pointerStartRef.current = null;

      if (pointerStart) {
        const movement = Math.hypot(event.clientX - pointerStart.x, event.clientY - pointerStart.y);

        if (movement > 4) {
          return;
        }
      }

      if (hasActiveTextSelection()) {
        return;
      }

      const pageBlocks = blocksByPage.get(pageTarget.pageIndex) ?? [];
      const originalPage = resolveOriginalPageForSources(
        pageTarget.pageIndex,
        renderedPage,
        pageBlocks,
      );

      if (!originalPage) {
        return;
      }

      const hit = resolvePdfBlockHitByPoint(
        event.clientX,
        event.clientY,
        pageTarget.pageElement,
        pageBlocks,
        originalPage,
        renderedPage,
        resolveBlockContentSource,
        hasTranslatableBlockText,
      );

      if (hit) {
        const anchorClientRect = resolveBlockClientRect(
          pageTarget.pageElement,
          hit.anchorBlock,
          originalPage,
          renderedPage,
        );

        clearPendingBlockSelect();
        pendingBlockSelectTimerRef.current = window.setTimeout(() => {
          pendingBlockSelectTimerRef.current = null;

          if (hasActiveTextSelection()) {
            return;
          }

          onBlockSelect(hit.block, {
            anchorClientX: event.clientX,
            anchorClientY: event.clientY,
            anchorClientRect,
            placement: 'bottom',
            pdfLocation: buildBlockPdfLocation(hit.anchorBlock),
          });
        }, 48);
      }
    };

    const handleClick = (event: MouseEvent) => {
      if (editorToolRef.current !== 'none') {
        return;
      }

      if (isAnnotationUiTarget(event.target) || hasActiveTextSelection()) {
        return;
      }

      const pageTarget = getPointerPageTarget(event);

      if (!pageTarget) {
        return;
      }

      const renderedPage = getPointerRenderedPage(pageTarget);

      if (!renderedPage) {
        return;
      }

      const pageBlocks = blocksByPage.get(pageTarget.pageIndex) ?? [];
      const originalPage = resolveOriginalPageForSources(
        pageTarget.pageIndex,
        renderedPage,
        pageBlocks,
      );

      if (!originalPage) {
        return;
      }

      const hit = resolvePdfBlockHitByPoint(
        event.clientX,
        event.clientY,
        pageTarget.pageElement,
        pageBlocks,
        originalPage,
        renderedPage,
        resolveBlockContentSource,
        hasTranslatableBlockText,
      );

      if (!hit) {
        return;
      }

      clearPendingBlockSelect();
      if (blockClickOpensQuickActions) {
        (event as MouseEvent & { paperQuayPdfBlockSelectClick?: boolean }).paperQuayPdfBlockSelectClick = true;
      }
      onBlockSelect(hit.block, {
        anchorClientX: event.clientX,
        anchorClientY: event.clientY,
        anchorClientRect: resolveBlockClientRect(
          pageTarget.pageElement,
          hit.anchorBlock,
          originalPage,
          renderedPage,
        ),
        placement: 'bottom',
        pdfLocation: buildBlockPdfLocation(hit.anchorBlock),
      });
    };

    const handleContextMenu = (event: MouseEvent) => {
      if ((!onAddBlockToNote && !onAskBlockInQaRef.current) || editorToolRef.current !== 'none') {
        return;
      }

      if (isAnnotationUiTarget(event.target) || hasActiveTextSelection()) {
        return;
      }

      const result = resolvePointerBlockHit(event);

      if (!result) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      clearPendingBlockSelect();
      setBlockContextMenu({
        block: result.anchorBlock,
        x: event.clientX,
        y: event.clientY,
        anchorClientRect: result.anchorClientRect,
      });
    };

    const handlePointerLeave = (event: PointerEvent) => {
      const relatedTarget = event.relatedTarget;

      if (relatedTarget instanceof Node && viewer.contains(relatedTarget)) {
        return;
      }

      cancelPendingMove();
      commitBlockHover(null);
    };

    viewer.addEventListener('pointerdown', handlePointerDown);
    viewer.addEventListener('pointermove', handlePointerMove);
    viewer.addEventListener('pointerup', handlePointerUp);
    viewer.addEventListener('pointerleave', handlePointerLeave);
    viewer.addEventListener('click', handleClick, true);
    viewer.addEventListener('contextmenu', handleContextMenu, true);

    return () => {
      cancelPendingMove();

      if (hoveredBlockIdRef.current !== null) {
        hoveredBlockIdRef.current = null;
        if (tabId) {
          setHoveredBlock(tabId, null);
        } else {
          onBlockHoverRef.current?.(null);
        }
      }

      viewer.removeEventListener('pointerdown', handlePointerDown);
      viewer.removeEventListener('pointermove', handlePointerMove);
      viewer.removeEventListener('pointerup', handlePointerUp);
      viewer.removeEventListener('pointerleave', handlePointerLeave);
      viewer.removeEventListener('click', handleClick, true);
      viewer.removeEventListener('contextmenu', handleContextMenu, true);
    };
  }, [
    active,
    blockClickOpensQuickActions,
    blocksByPage,
    clearPendingBlockSelect,
    editorToolRef,
    onBlockSelect,
    onAddBlockToNote,
    pendingBlockSelectTimerRef,
    buildBlockPdfLocation,
    hasTranslatableBlockText,
    resolveBlockContentSource,
    resolveOriginalPageForSources,
    tabId,
    viewerRef,
  ]);

  return {
    activeBlock,
    annotationsByPage,
    blockById,
    blockContextMenu,
    blockContextMenuEntries,
    blocksByPage,
    commitPdfPagesInitLayout,
    finalizePdfZoomAction,
    hoveredBlock,
    overlayPageIndexes,
    pageHosts,
    refreshPdfViewerLayout,
    renderedPageByIndex,
    resetPageHosts,
    resolveOverlayPageOriginal,
    setBlockContextMenu,
    syncPageHosts,
  };
}
