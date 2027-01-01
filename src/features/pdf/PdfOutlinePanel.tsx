import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  CornerUpLeft,
  FileText,
  ListTree,
  MessageSquarePlus,
  Plus,
  Search,
  X,
} from 'lucide-react';
import type { RagOutlineTreeNode } from '../../types/reader';
import { cn } from '../../utils/cn';
import {
  areVirtualWindowsEqual,
  resolveVirtualWindow,
  type VirtualWindow,
} from '../../utils/virtualWindow';
import {
  formatOutlineNodePageRange,
  resolveOutlineNodeZeroBasedPageRange,
} from '../reader/longDocQaHelpers';
import {
  filterOutline,
  flattenOutline,
  type ReaderOutlineItem,
} from './pdfOutline';

type LocaleText = (zh: string, en: string) => string;

export interface PdfOutlinePanelProps {
  items: ReaderOutlineItem[];
  loading: boolean;
  /** 1-based 当前页 */
  currentPage: number;
  collapsedIds: ReadonlySet<string>;
  onToggleCollapsed: (id: string) => void;
  onNavigate: (item: ReaderOutlineItem) => void;
  /** 返回上一个阅读位置（跳转前记录），无历史时隐藏 */
  canGoBack: boolean;
  onGoBack: () => void;
  errorMessage?: string;
  l: LocaleText;
  nodeTree?: RagOutlineTreeNode[];
  selectedNodeIds?: string[];
  onAskAboutSection?: (node: RagOutlineTreeNode) => void;
  onToggleSectionScope?: (node: RagOutlineTreeNode) => void;
}

export const OUTLINE_ROW_ESTIMATE_PX = 30;
export const OUTLINE_VIRTUAL_OVERSCAN = 10;
const OUTLINE_VIEWPORT_FALLBACK_PX = 480;

export interface OutlinePageLookup {
  entries: Array<{ id: string; pageIndex: number }>;
  isPageSorted: boolean;
}

export function resolveOutlineVirtualWindow(
  itemCount: number,
  scrollTop: number,
  viewportHeight: number,
  overscan = OUTLINE_VIRTUAL_OVERSCAN,
): VirtualWindow {
  return resolveVirtualWindow({
    itemCount: Math.max(0, itemCount),
    getItemSize: () => OUTLINE_ROW_ESTIMATE_PX,
    scrollOffset: scrollTop,
    viewportSize: viewportHeight,
    overscan,
  });
}

/**
 * 一次性按先序遍历提取所有带页码的大纲条目并检测是否按页非递减有序，
 * 使翻页时的当前章节高亮查找从 O(M) 整树遍历降至 O(log M) 二分查找。
 */
export function buildOutlinePageLookup(items: readonly ReaderOutlineItem[]): OutlinePageLookup {
  const entries: Array<{ id: string; pageIndex: number }> = [];
  let isPageSorted = true;
  let previousPageIndex = Number.NEGATIVE_INFINITY;

  const walk = (list: readonly ReaderOutlineItem[]) => {
    for (const item of list) {
      if (typeof item.pageIndex === 'number' && Number.isFinite(item.pageIndex)) {
        if (item.pageIndex < previousPageIndex) {
          isPageSorted = false;
        }
        previousPageIndex = item.pageIndex;
        entries.push({ id: item.id, pageIndex: item.pageIndex });
      }
      if (item.children.length > 0) {
        walk(item.children);
      }
    }
  };

  walk(items);
  return { entries, isPageSorted };
}

/**
 * 查找 `pageIndex <= currentPageIndex` 的最后一项（与 `findActiveOutlineId` 语义完全一致）。
 * 当条目按页非递减有序时走 O(log M) 上界二分；极少数乱序原生书签回退线性扫描。
 */
export function findActiveOutlineIdBinarySearch(
  lookup: OutlinePageLookup,
  currentPageIndex: number,
): string | null {
  const { entries, isPageSorted } = lookup;
  if (entries.length === 0) {
    return null;
  }

  if (isPageSorted) {
    let low = 0;
    let high = entries.length - 1;
    let matchIndex = -1;
    while (low <= high) {
      const mid = (low + high) >>> 1;
      if (entries[mid].pageIndex <= currentPageIndex) {
        matchIndex = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return matchIndex >= 0 ? entries[matchIndex].id : null;
  }

  let activeId: string | null = null;
  for (let index = 0; index < entries.length; index += 1) {
    if (entries[index].pageIndex <= currentPageIndex) {
      activeId = entries[index].id;
    }
  }
  return activeId;
}

function normalizeHeadingTitle(title: string): string {
  return title.replace(/\s+/g, ' ').trim().toLowerCase();
}

function buildOutlineItemsFromNodeTree(nodes: readonly RagOutlineTreeNode[]): ReaderOutlineItem[] {
  const sorted = [...nodes].sort((left, right) => (left.ordinal - right.ordinal) || (left.depth - right.depth));
  const itemById = new Map<string, ReaderOutlineItem>();
  const roots: ReaderOutlineItem[] = [];

  for (const node of sorted) {
    const zeroRange = resolveOutlineNodeZeroBasedPageRange(node);
    itemById.set(node.nodeId, {
      id: node.nodeId,
      title: node.title,
      depth: Math.max(1, Math.min(9, Number(node.depth) || 1)),
      source: 'mineru-heading',
      children: [],
      pageIndex: zeroRange?.pageStart,
    });
  }

  for (const node of sorted) {
    const current = itemById.get(node.nodeId);
    if (!current) continue;
    const parent = node.parentNodeId ? itemById.get(node.parentNodeId) : undefined;
    if (parent && parent !== current) {
      parent.children.push(current);
    } else {
      roots.push(current);
    }
  }

  return roots;
}

function resolveMatchingOutlineNode(
  item: ReaderOutlineItem,
  byId: ReadonlyMap<string, RagOutlineTreeNode>,
  byTitle: ReadonlyMap<string, RagOutlineTreeNode[]>,
): RagOutlineTreeNode | null {
  const exact = byId.get(item.id);
  if (exact) return exact;
  const candidates = byTitle.get(normalizeHeadingTitle(item.title));
  if (!candidates || candidates.length === 0) return null;
  if (candidates.length === 1 || typeof item.pageIndex !== 'number') {
    return candidates[0];
  }
  let best = candidates[0];
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of candidates) {
    const zeroRange = resolveOutlineNodeZeroBasedPageRange(candidate);
    const distance = zeroRange ? Math.abs(zeroRange.pageStart - item.pageIndex) : Number.POSITIVE_INFINITY;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = candidate;
    }
  }
  return best;
}

export const PdfOutlinePanel = memo(function PdfOutlinePanel({
  items,
  loading,
  currentPage,
  collapsedIds,
  onToggleCollapsed,
  onNavigate,
  canGoBack,
  onGoBack,
  errorMessage,
  l,
  nodeTree,
  selectedNodeIds,
  onAskAboutSection,
  onToggleSectionScope,
}: PdfOutlinePanelProps) {
  const [query, setQuery] = useState('');
  const [expandedSummaryNodeId, setExpandedSummaryNodeId] = useState<string | null>(null);
  const [scrollMetrics, setScrollMetrics] = useState({
    scrollTop: 0,
    viewportHeight: OUTLINE_VIEWPORT_FALLBACK_PX,
  });
  const listRef = useRef<HTMLDivElement | null>(null);
  const pendingFocusIndexRef = useRef<number | null>(null);
  const lastWindowRef = useRef<VirtualWindow>({
    startIndex: 0,
    endIndex: 0,
    paddingStart: 0,
    paddingEnd: 0,
    totalSize: 0,
  });

  const effectiveItems = useMemo(() => {
    if (items.length > 0) return items;
    if (nodeTree && nodeTree.length > 0) return buildOutlineItemsFromNodeTree(nodeTree);
    return items;
  }, [items, nodeTree]);

  const { nodeById, nodesByTitle } = useMemo(() => {
    const byId = new Map<string, RagOutlineTreeNode>();
    const byTitle = new Map<string, RagOutlineTreeNode[]>();
    for (const node of nodeTree ?? []) {
      byId.set(node.nodeId, node);
      const key = normalizeHeadingTitle(node.title);
      if (key) {
        const list = byTitle.get(key);
        if (list) list.push(node);
        else byTitle.set(key, [node]);
      }
    }
    return { nodeById: byId, nodesByTitle: byTitle };
  }, [nodeTree]);

  const selectedNodeSet = useMemo(
    () => new Set((selectedNodeIds ?? []).map((id) => id.trim()).filter(Boolean)),
    [selectedNodeIds],
  );

  const visibleItems = useMemo(() => filterOutline(effectiveItems, query), [effectiveItems, query]);
  const searching = query.trim().length > 0;
  // 搜索时全部展开，便于看到命中上下文
  const rows = useMemo(
    () => flattenOutline(visibleItems, searching ? new Set<string>() : collapsedIds),
    [visibleItems, searching, collapsedIds],
  );
  const rowIndexById = useMemo(() => {
    const indexMap = new Map<string, number>();
    for (let index = 0; index < rows.length; index += 1) {
      indexMap.set(rows[index].item.id, index);
    }
    return indexMap;
  }, [rows]);
  const outlinePageLookup = useMemo(
    () => buildOutlinePageLookup(effectiveItems),
    [effectiveItems],
  );
  const activeId = useMemo(
    () => findActiveOutlineIdBinarySearch(outlinePageLookup, Math.max(0, currentPage - 1)),
    [outlinePageLookup, currentPage],
  );

  const outlineWindow = useMemo(
    () =>
      resolveOutlineVirtualWindow(
        rows.length,
        scrollMetrics.scrollTop,
        scrollMetrics.viewportHeight,
      ),
    [rows.length, scrollMetrics.scrollTop, scrollMetrics.viewportHeight],
  );
  lastWindowRef.current = outlineWindow;

  const syncScrollMetrics = useCallback(
    (nextScrollTop?: number, nextViewportHeight?: number) => {
      const scroller = listRef.current;
      const scrollTop = nextScrollTop ?? scroller?.scrollTop ?? 0;
      const viewportHeight =
        nextViewportHeight ??
        (scroller && scroller.clientHeight > 0
          ? scroller.clientHeight
          : OUTLINE_VIEWPORT_FALLBACK_PX);
      const nextWindow = resolveOutlineVirtualWindow(rows.length, scrollTop, viewportHeight);
      if (areVirtualWindowsEqual(lastWindowRef.current, nextWindow)) {
        return;
      }
      setScrollMetrics({ scrollTop, viewportHeight });
    },
    [rows.length],
  );

  useEffect(() => {
    const scroller = listRef.current;
    if (!scroller) {
      return undefined;
    }

    syncScrollMetrics(
      scroller.scrollTop,
      scroller.clientHeight || OUTLINE_VIEWPORT_FALLBACK_PX,
    );

    if (typeof ResizeObserver === 'undefined') {
      return undefined;
    }

    const observer = new ResizeObserver(() => {
      syncScrollMetrics();
    });
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [syncScrollMetrics]);

  // 当前位置行滚动到可视区域（仅未搜索时跟随）：使用 index * 30 计算位置，避免 querySelector + offsetTop 强回流
  useEffect(() => {
    if (!activeId || searching) {
      return;
    }

    const activeIndex = rowIndexById.get(activeId);
    const scroller = listRef.current;
    if (activeIndex === undefined || !scroller) {
      return;
    }

    const rowTop = activeIndex * OUTLINE_ROW_ESTIMATE_PX;
    const rowBottom = rowTop + OUTLINE_ROW_ESTIMATE_PX;
    const viewHeight = scroller.clientHeight || OUTLINE_VIEWPORT_FALLBACK_PX;
    const viewTop = scroller.scrollTop;
    const viewBottom = viewTop + viewHeight;

    if (rowTop < viewTop || rowBottom > viewBottom) {
      const nextScrollTop = Math.max(0, rowTop - viewHeight / 3);
      scroller.scrollTop = nextScrollTop;
      syncScrollMetrics(nextScrollTop, viewHeight);
    }
  }, [activeId, rowIndexById, searching, syncScrollMetrics]);

  useEffect(() => {
    const targetIndex = pendingFocusIndexRef.current;
    if (targetIndex === null) {
      return;
    }
    if (targetIndex < outlineWindow.startIndex || targetIndex >= outlineWindow.endIndex) {
      return;
    }
    pendingFocusIndexRef.current = null;
    const button = listRef.current?.querySelector<HTMLButtonElement>(
      `[data-outline-row-index="${targetIndex}"] button[data-outline-nav="true"]`,
    );
    button?.focus();
  }, [outlineWindow.endIndex, outlineWindow.startIndex]);

  const focusRowAtIndex = useCallback(
    (targetIndex: number) => {
      if (rows.length === 0) {
        return;
      }
      const clampedIndex = Math.max(0, Math.min(rows.length - 1, targetIndex));
      const scroller = listRef.current;
      if (scroller) {
        const rowTop = clampedIndex * OUTLINE_ROW_ESTIMATE_PX;
        const rowBottom = rowTop + OUTLINE_ROW_ESTIMATE_PX;
        const viewHeight = scroller.clientHeight || OUTLINE_VIEWPORT_FALLBACK_PX;
        const viewTop = scroller.scrollTop;
        const viewBottom = viewTop + viewHeight;
        if (rowTop < viewTop) {
          scroller.scrollTop = rowTop;
          syncScrollMetrics(rowTop, viewHeight);
        } else if (rowBottom > viewBottom) {
          const nextScrollTop = Math.max(0, rowBottom - viewHeight);
          scroller.scrollTop = nextScrollTop;
          syncScrollMetrics(nextScrollTop, viewHeight);
        }
      }

      const button = scroller?.querySelector<HTMLButtonElement>(
        `[data-outline-row-index="${clampedIndex}"] button[data-outline-nav="true"]`,
      );
      if (button) {
        pendingFocusIndexRef.current = null;
        button.focus();
      } else {
        pendingFocusIndexRef.current = clampedIndex;
      }
    },
    [rows.length, syncScrollMetrics],
  );

  const handleRowKeyDown = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>, rowIndex: number) => {
      const row = rows[rowIndex];
      if (!row) {
        return;
      }

      if (event.key === 'ArrowDown') {
        event.preventDefault();
        focusRowAtIndex(rowIndex + 1);
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        focusRowAtIndex(rowIndex - 1);
      } else if (event.key === 'Home') {
        event.preventDefault();
        focusRowAtIndex(0);
      } else if (event.key === 'End') {
        event.preventDefault();
        focusRowAtIndex(rows.length - 1);
      } else if (event.key === 'ArrowRight' && row.hasChildren && row.collapsed) {
        event.preventDefault();
        onToggleCollapsed(row.item.id);
      } else if (event.key === 'ArrowLeft' && row.hasChildren && !row.collapsed) {
        event.preventDefault();
        onToggleCollapsed(row.item.id);
      }
    },
    [focusRowAtIndex, onToggleCollapsed, rows],
  );

  const visibleRowSlice = useMemo(
    () => rows.slice(outlineWindow.startIndex, outlineWindow.endIndex),
    [outlineWindow.endIndex, outlineWindow.startIndex, rows],
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-1.5 border-b border-[var(--pq-border)] px-2.5 py-2.5">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--pq-text-faint)] dark:text-[var(--pq-text-faint)]" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={l('搜索标题', 'Search headings')}
            className="pq-input h-7 w-full pl-7 pr-6 text-xs"
          />
          {query ? (
            <button
              type="button"
              onClick={() => setQuery('')}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-[var(--pq-text-faint)] hover:text-[var(--pq-text-muted)] dark:hover:text-[var(--pq-text)]"
              aria-label={l('清除搜索', 'Clear search')}
            >
              <X className="h-3 w-3" />
            </button>
          ) : null}
        </div>
        {canGoBack ? (
          <button
            type="button"
            onClick={onGoBack}
            title={l('返回上一个位置', 'Back to previous location')}
            aria-label={l('返回上一个位置', 'Back to previous location')}
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--pq-border)] bg-[var(--pq-surface-1)] text-[var(--pq-text-muted)] transition hover:border-[var(--pq-border-strong)] hover:text-[var(--pq-text)]"
          >
            <CornerUpLeft className="h-3.5 w-3.5" strokeWidth={1.8} />
          </button>
        ) : null}
      </div>

      <div
        ref={listRef}
        data-wheel-scroll-target
        className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain px-1.5 py-2"
        onScroll={() => syncScrollMetrics()}
      >
        {loading ? (
          <div className="px-2 py-6 text-center text-xs text-[var(--pq-text-faint)] dark:text-[var(--pq-text-faint)]">
            {l('正在读取目录…', 'Loading outline...')}
          </div>
        ) : errorMessage ? (
          <div className="px-2 py-6 text-center text-xs text-[var(--pq-warning)] ">
            {errorMessage}
          </div>
        ) : rows.length === 0 ? (
          <div className="flex flex-col items-center gap-2 px-3 py-8 text-center text-xs text-[var(--pq-text-faint)] dark:text-[var(--pq-text-faint)]">
            <ListTree className="h-5 w-5" strokeWidth={1.6} />
            {searching
              ? l('没有匹配的标题', 'No matching headings')
              : l('本文档没有可用目录', 'No outline available for this document')}
          </div>
        ) : (
          <div
            style={{
              paddingTop: outlineWindow.paddingStart,
              paddingBottom: outlineWindow.paddingEnd,
            }}
          >
          <ul className="space-y-0.5">
            {visibleRowSlice.map(({ item, depth, hasChildren, collapsed }, offset) => {
              const rowIndex = outlineWindow.startIndex + offset;
              const isActive = item.id === activeId;
              const matchedNode = nodeTree?.length
                ? resolveMatchingOutlineNode(item, nodeById, nodesByTitle)
                : null;
              const pageRangeLabel = matchedNode ? formatOutlineNodePageRange(matchedNode) : '';
              const summaryText = matchedNode
                ? (matchedNode.summaryPreview || matchedNode.summaryText || '').trim()
                : '';
              const hasSummary = Boolean(matchedNode?.hasSummary || summaryText);
              const isSummaryOpen = Boolean(
                matchedNode && expandedSummaryNodeId === matchedNode.nodeId,
              );
              const isScoped = Boolean(matchedNode && selectedNodeSet.has(matchedNode.nodeId));
              return (
                <li
                  key={item.id}
                  data-outline-row-index={rowIndex}
                  className="pq-outline-row"
                >
                  <div
                    data-outline-id={item.id}
                    data-node-id={matchedNode?.nodeId}
                    className={cn(
                      'group flex w-full items-center gap-0.5 rounded-lg pr-1 text-left transition-colors',
                      isActive
                        ? 'bg-[var(--pq-accent-bg)] text-[var(--pq-accent)]'
                        : isScoped
                          ? 'bg-[var(--pq-accent-soft)] text-[var(--pq-text)]'
                          : 'text-[var(--pq-text-muted)] hover:bg-[var(--pq-hover)]',
                    )}
                    style={{
                      paddingLeft: `${(depth - 1) * 12 + 2}px`,
                      minHeight: OUTLINE_ROW_ESTIMATE_PX,
                    }}
                  >
                    {hasChildren ? (
                      <button
                        type="button"
                        onClick={() => onToggleCollapsed(item.id)}
                        className="inline-flex h-6 w-5 shrink-0 items-center justify-center text-[var(--pq-text-faint)] transition hover:text-[var(--pq-text-muted)] dark:hover:text-[var(--pq-text)]"
                        aria-label={collapsed ? l('展开', 'Expand') : l('折叠', 'Collapse')}
                      >
                        {collapsed ? (
                          <ChevronRight className="h-3.5 w-3.5" strokeWidth={1.8} />
                        ) : (
                          <ChevronDown className="h-3.5 w-3.5" strokeWidth={1.8} />
                        )}
                      </button>
                    ) : (
                      <span className="w-5 shrink-0" />
                    )}
                    <button
                      type="button"
                      data-outline-nav="true"
                      onClick={() => onNavigate(item)}
                      onKeyDown={(event) => handleRowKeyDown(event, rowIndex)}
                      title={pageRangeLabel ? `${item.title} (${pageRangeLabel})` : item.title}
                      className={cn(
                        'min-w-0 flex-1 truncate py-1.5 text-left text-xs leading-5',
                        depth === 1 ? 'font-medium' : 'font-normal',
                        isActive && 'font-medium',
                      )}
                      style={{ minHeight: OUTLINE_ROW_ESTIMATE_PX - 8 }}
                    >
                      {item.title}
                    </button>
                    {pageRangeLabel ? (
                      <span
                        data-testid="outline-page-range"
                        className="shrink-0 whitespace-nowrap px-1 text-[11px] tabular-nums text-[var(--pq-text-faint)]"
                      >
                        {pageRangeLabel}
                      </span>
                    ) : null}
                    <div className="hidden shrink-0 items-center group-hover:flex group-focus-within:flex">
                      {matchedNode && hasSummary ? (
                        <button
                          type="button"
                          data-outline-action="summary"
                          aria-expanded={isSummaryOpen}
                          aria-label={l(
                            `查看「${matchedNode.title}」章节摘要`,
                            `View summary for "${matchedNode.title}"`,
                          )}
                          title={l('章节摘要', 'Chapter summary')}
                          onClick={() =>
                            setExpandedSummaryNodeId((current) =>
                              current === matchedNode.nodeId ? null : matchedNode.nodeId,
                            )
                          }
                          className={cn(
                            'inline-flex h-6 shrink-0 items-center gap-0.5 rounded px-1.5 text-[11px] font-medium transition',
                            isSummaryOpen
                              ? 'bg-[var(--pq-accent-soft)] text-[var(--pq-accent)]'
                              : 'text-[var(--pq-accent)] hover:bg-[var(--pq-accent-soft)]',
                          )}
                        >
                          <FileText className="h-3 w-3" strokeWidth={1.8} />

                        </button>
                      ) : null}
                      {matchedNode && onAskAboutSection ? (
                        <button
                          type="button"
                          data-outline-action="ask"
                          onClick={() => onAskAboutSection(matchedNode)}
                          title={l('围绕本节提问', 'Ask about section')}
                          aria-label={l(
                            `围绕本节提问：${matchedNode.title}`,
                            `Ask about section: ${matchedNode.title}`,
                          )}
                          className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-accent-soft)] hover:text-[var(--pq-accent)]"
                        >
                          <MessageSquarePlus className="h-3.5 w-3.5" strokeWidth={1.8} />
                        </button>
                      ) : null}
                      {matchedNode && onToggleSectionScope ? (
                        <button
                          type="button"
                          data-outline-action="scope"
                          aria-pressed={isScoped}
                          onClick={() => onToggleSectionScope(matchedNode)}
                          title={
                            isScoped
                              ? l('移出范围', 'Remove from scope')
                              : l('加入范围', 'Add to scope')
                          }
                          aria-label={
                            isScoped
                              ? l(
                                  `移出范围：${matchedNode.title}`,
                                  `Remove from scope: ${matchedNode.title}`,
                                )
                              : l(
                                  `加入范围：${matchedNode.title}`,
                                  `Add to scope: ${matchedNode.title}`,
                                )
                          }
                          className={cn(
                            'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded transition',
                            isScoped
                              ? 'bg-[var(--pq-accent-soft)] text-[var(--pq-accent)]'
                              : 'text-[var(--pq-text-muted)] hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]',
                          )}
                        >
                          {isScoped ? (
                            <Check className="h-3.5 w-3.5" strokeWidth={2} />
                          ) : (
                            <Plus className="h-3.5 w-3.5" strokeWidth={1.9} />
                          )}
                        </button>
                      ) : null}
                    </div>
                  </div>
                  {matchedNode && hasSummary && isSummaryOpen ? (
                    <div
                      role="region"
                      data-testid="outline-summary-popover"
                      aria-label={l(
                        `${matchedNode.title} 章节摘要`,
                        `${matchedNode.title} summary`,
                      )}
                      className="my-1 ml-6 mr-1 rounded-lg border border-[var(--pq-border)] bg-[var(--pq-surface-1)] p-2.5 text-xs leading-5 text-[var(--pq-text-muted)] shadow-sm"
                    >
                      <div className="mb-1 flex items-center justify-between gap-2 text-[11px] font-medium text-[var(--pq-text)]">
                        <span className="truncate">{matchedNode.title}</span>
                        {pageRangeLabel ? (
                          <span className="shrink-0 tabular-nums text-[var(--pq-text-faint)]">
                            {pageRangeLabel}
                          </span>
                        ) : null}
                      </div>
                      <p className="whitespace-pre-wrap break-words">
                        {summaryText || l('该章节摘要已就绪。', 'Chapter summary is ready.')}
                      </p>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
          </div>
        )}
      </div>
    </div>
  );
});
