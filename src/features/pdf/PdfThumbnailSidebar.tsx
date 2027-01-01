import { IconButton } from '../../ui/button';
import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type WheelEventHandler,
} from 'react';
import { PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import { cn } from '../../utils/cn';
import { areVirtualWindowsEqual, type VirtualWindow } from '../../utils/virtualWindow';
import { resolveThumbnailWindow, THUMBNAIL_ITEM_STRIDE_PX } from './pdfViewerUtils';

type LocaleText = (zh: string, en: string) => string;

export interface PdfThumbnailVisibleRange {
  /** 1-based inclusive start page in the virtualized thumbnail viewport */
  startPage: number;
  /** 1-based inclusive end page in the virtualized thumbnail viewport */
  endPage: number;
}

interface PdfThumbnailSidebarProps {
  collapsed: boolean;
  pageCount: number;
  currentPage: number;
  pageThumbnails: Record<number, string>;
  onToggleCollapsed: () => void;
  onScrollToPage: (pageIndex: number) => void;
  onVisibleRangeChange?: (range: PdfThumbnailVisibleRange | null) => void;
  onWheelCapture: WheelEventHandler<HTMLElement>;
  /** 折叠按钮下方的额外按钮（如「目录/缩略图」切换） */
  stripExtra?: ReactNode;
  /** 非空时替换缩略图列表内容区（目录面板等），并改用 contentTitle 作标题 */
  contentOverride?: ReactNode;
  contentTitle?: string;
  l: LocaleText;
}

const EMPTY_THUMBNAIL_WINDOW: VirtualWindow = {
  startIndex: 0,
  endIndex: 0,
  paddingStart: 0,
  paddingEnd: 0,
  totalSize: 0,
};

const THUMBNAIL_VIEWPORT_FALLBACK_PX = 640;

export const PdfThumbnailSidebar = memo(forwardRef<HTMLElement, PdfThumbnailSidebarProps>(function PdfThumbnailSidebar(
  {
    collapsed,
    pageCount,
    currentPage,
    pageThumbnails,
    onToggleCollapsed,
    onScrollToPage,
    onVisibleRangeChange,
    onWheelCapture,
    stripExtra,
    contentOverride,
    contentTitle,
    l,
  },
  ref,
) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const lastReportedRangeRef = useRef<PdfThumbnailVisibleRange | null>(null);
  const [thumbWindow, setThumbWindow] = useState<VirtualWindow>(EMPTY_THUMBNAIL_WINDOW);
  const toggleLabel = collapsed
    ? l('展开侧栏', 'Expand sidebar')
    : l('收起侧栏', 'Collapse sidebar');

  const updateThumbWindow = useCallback((scrollTop?: number, viewportHeight?: number) => {
    const scroller = listRef.current;
    const next = resolveThumbnailWindow(
      pageCount,
      scrollTop ?? scroller?.scrollTop ?? 0,
      viewportHeight ?? scroller?.clientHeight ?? THUMBNAIL_VIEWPORT_FALLBACK_PX,
    );

    setThumbWindow((current) => (areVirtualWindowsEqual(current, next) ? current : next));
  }, [pageCount]);

  useLayoutEffect(() => {
    if (collapsed || pageCount <= 0) {
      setThumbWindow(EMPTY_THUMBNAIL_WINDOW);
      return;
    }

    const scroller = listRef.current;
    const index = Math.max(0, Math.min(pageCount - 1, currentPage - 1));
    const itemSize = THUMBNAIL_ITEM_STRIDE_PX;
    const targetTop = index * itemSize;

    if (scroller) {
      const viewTop = scroller.scrollTop;
      const viewBottom = viewTop + scroller.clientHeight;

      if (targetTop < viewTop || targetTop + itemSize > viewBottom) {
        scroller.scrollTop = Math.max(0, targetTop - Math.max(0, scroller.clientHeight - itemSize) / 2);
      }

      updateThumbWindow(scroller.scrollTop, scroller.clientHeight || THUMBNAIL_VIEWPORT_FALLBACK_PX);
      return;
    }

    updateThumbWindow(Math.max(0, targetTop - THUMBNAIL_VIEWPORT_FALLBACK_PX / 2), THUMBNAIL_VIEWPORT_FALLBACK_PX);
  }, [collapsed, currentPage, pageCount, updateThumbWindow]);

  useEffect(() => {
    if (collapsed) {
      return undefined;
    }

    const scroller = listRef.current;

    if (!scroller) {
      return undefined;
    }

    const observer = new ResizeObserver(() => {
      updateThumbWindow();
    });

    observer.observe(scroller);

    return () => observer.disconnect();
  }, [collapsed, pageCount, updateThumbWindow]);

  useEffect(() => {
    if (!onVisibleRangeChange) {
      return;
    }

    const nextRange: PdfThumbnailVisibleRange | null =
      collapsed || Boolean(contentOverride) || pageCount <= 0 || thumbWindow.endIndex <= thumbWindow.startIndex
        ? null
        : {
            startPage: thumbWindow.startIndex + 1,
            endPage: Math.min(pageCount, thumbWindow.endIndex),
          };
    const previous = lastReportedRangeRef.current;
    if (
      previous?.startPage === nextRange?.startPage &&
      previous?.endPage === nextRange?.endPage
    ) {
      return;
    }
    lastReportedRangeRef.current = nextRange;
    onVisibleRangeChange(nextRange);
  }, [
    collapsed,
    contentOverride,
    onVisibleRangeChange,
    pageCount,
    thumbWindow.endIndex,
    thumbWindow.startIndex,
  ]);

  const visiblePageIndexes = Array.from(
    { length: Math.max(0, thumbWindow.endIndex - thumbWindow.startIndex) },
    (_, offset) => thumbWindow.startIndex + offset,
  );

  return (
    <aside
      ref={ref}
      onWheelCapture={onWheelCapture}
      className={cn(
        'flex min-h-0 shrink-0 transition-[width,background-color,box-shadow] duration-300 ease-out',
        collapsed
          ? 'pointer-events-none absolute inset-y-0 left-0 z-30 w-10 border-r-0 bg-transparent'
          : cn(
              'relative border-r border-[var(--pq-border)] bg-[var(--pq-bg-elevated)] shadow-[var(--pq-shadow-soft)] backdrop-blur-xl',
              contentOverride ? 'w-[248px]' : 'w-[184px]',
            ),
      )}
    >
      <div className="flex min-h-0 w-full">
        <div
          className={cn(
            'flex shrink-0 flex-col items-center gap-3 transition-all duration-300 ease-out',
            collapsed
              ? 'pointer-events-auto w-10 px-1 py-3'
              : 'w-10 border-r border-[var(--pq-border)] px-1.5 py-4',
          )}
        >
          <IconButton
            onClick={onToggleCollapsed}
            className={cn(
              'border border-[var(--pq-border)] bg-[var(--pq-surface-1)]',
              collapsed && 'shadow-[var(--pq-shadow-soft)]',
            )}
            title={toggleLabel}
            aria-label={toggleLabel}
          >
            {collapsed ? (
              <PanelLeftOpen className="h-4 w-4" strokeWidth={1.8} />
            ) : (
              <PanelLeftClose className="h-4 w-4" strokeWidth={1.8} />
            )}
          </IconButton>
          {stripExtra}
        </div>

        <div
          className={cn(
            'min-h-0 overflow-hidden transition-[width,opacity] duration-300 ease-out',
            collapsed ? 'w-0 opacity-0' : cn('opacity-100', contentOverride ? 'w-52' : 'w-36'),
          )}
        >
          {!collapsed ? (
            <div className="flex h-full min-h-0 flex-col">
              <div className="border-b border-[var(--pq-border)] px-2.5 py-3 text-xs font-medium text-[var(--pq-text-muted)]">
                {contentOverride ? (contentTitle ?? l('目录', 'Outline')) : l('页面缩略图', 'Page Thumbnails')}
              </div>
              {contentOverride ?? (
              <div
                ref={listRef}
                data-wheel-scroll-target
                className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain px-2.5 py-3"
                onScroll={() => updateThumbWindow()}
              >
                <div
                  style={{
                    paddingTop: thumbWindow.paddingStart,
                    paddingBottom: thumbWindow.paddingEnd,
                  }}
                >
                  <div className="space-y-2.5">
                    {visiblePageIndexes.map((pageIndex) => {
                      const isActivePage = currentPage === pageIndex + 1;
                      const thumbnailUrl = pageThumbnails[pageIndex];

                      return (
                        <button
                          key={`thumbnail-${pageIndex}`}
                          type="button"
                          onClick={() => onScrollToPage(pageIndex)}
                          className={cn(
                            'group w-full rounded-xl border p-1.5 text-left transition-all duration-200',
                            isActivePage
                              ? 'border-[color-mix(in_srgb,var(--pq-accent)_28%,transparent)] bg-[var(--pq-surface-1)] shadow-[var(--pq-shadow-soft)] dark:bg-[var(--pq-surface-2)]'
                              : 'border-[var(--pq-border)] bg-[var(--pq-surface-1)] hover:border-[var(--pq-border-strong)] hover:bg-[var(--pq-surface-2)]',
                          )}
                        >
                          <div className="aspect-[0.74] overflow-hidden rounded-lg border border-[var(--pq-border)] bg-[var(--pq-surface-2)] dark:bg-[var(--pq-surface-1)]">
                            {thumbnailUrl ? (
                              <img
                                src={thumbnailUrl}
                                alt={l(
                                  `第 ${pageIndex + 1} 页缩略图`,
                                  `Thumbnail for page ${pageIndex + 1}`,
                                )}
                                className="block h-full w-full object-contain"
                              />
                            ) : (
                              <div className="flex h-full w-full items-center justify-center bg-[var(--pq-surface-2)] text-xs text-[var(--pq-text-faint)]">
                                {l('渲染中', 'Rendering')}
                              </div>
                            )}
                          </div>
                          <div className="mt-2 flex items-center justify-between text-[11px] font-medium text-[var(--pq-text-muted)] dark:text-[var(--pq-text-faint)]">
                            <span>{l(`第 ${pageIndex + 1} 页`, `Page ${pageIndex + 1}`)}</span>
                            {isActivePage ? (
                              <span className="text-[var(--pq-accent)] ">
                                {l('当前', 'Current')}
                              </span>
                            ) : null}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
              )}
            </div>
          ) : null}
        </div>
      </div>
    </aside>
  );
}));
