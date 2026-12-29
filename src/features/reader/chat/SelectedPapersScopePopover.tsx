import { ChatAnchoredPopover } from './ChatAnchoredPopover';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Bookmark, ChevronDown, Search, X } from 'lucide-react';
import type { LiteratureCategory, SavedLibraryView } from '../../../types/library';
import type { ReaderQaScopeMode } from '../../../types/reader';
import { listAllLibraryPaperIds, listSavedLibraryViews } from '../../../services/library';
import { buildPaperQuery, parseLibraryFilters } from '../../literature/libraryFilters';
import { cn } from '../../../utils/cn';
import {
  formatRagStatusBadge,
  type QaScopePaperOption,
  type ReaderChatLocaleText,
} from './chatHelpers';

const SMART_VIEW_QA_RECOMMENDED_LIMIT = 30;

interface ResolvedSmartViewSummary {
  viewId: string;
  viewName: string;
  matchedTotal: number;
  ragAvailableIds: string[];
  excludedCount: number;
  truncated: boolean;
}

export function SelectedPapersScopePopover({
  open, onOpenChange, qaScopePaperIds,
  qaScopePaperOptions,
  qaScopeCategories = [],
  onQaScopeChange,
  l,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  qaScopePaperIds: string[];
  qaScopePaperOptions: QaScopePaperOption[];
  qaScopeCategories?: LiteratureCategory[];
  onQaScopeChange: (mode: ReaderQaScopeMode, paperIds: string[]) => void;
  l: ReaderChatLocaleText;
}) {
  const id = useId();
  const close = useCallback(() => onOpenChange(false), [onOpenChange]);
  const [query, setQuery] = useState('');
  const [selectedCategoryId, setSelectedCategoryId] = useState<string>('all');
  const [savedViews, setSavedViews] = useState<SavedLibraryView[]>([]);
  const [selectedViewId, setSelectedViewId] = useState<string>('');
  const [viewResolving, setViewResolving] = useState(false);
  const [viewSummary, setViewSummary] = useState<ResolvedSmartViewSummary | null>(null);
  const [viewError, setViewError] = useState('');
  const viewRequest = useRef<object | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return undefined;
    setViewResolving(false);
    let cancelled = false;
    void listSavedLibraryViews()
      .then((views) => { if (!cancelled) setSavedViews(views); })
      .catch(() => { if (!cancelled) setSavedViews([]); });
    return () => { cancelled = true; viewRequest.current = null; };
  }, [open]);

  const handleApplySavedView = async (viewId: string) => {
    setSelectedViewId(viewId);
    setViewError('');
    if (!viewId) {
      setViewSummary(null);
      return;
    }
    const view = savedViews.find((item) => item.id === viewId);
    if (!view) return;

    const request = {};
    viewRequest.current = request;
    setViewResolving(true);
    try {
      const parsedFilters = parseLibraryFilters(view.filterJson);
      const sort = {
        sortBy: view.sortBy ?? 'year',
        sortDirection: view.sortDirection ?? 'desc',
      } as const;
      const baseQuery = buildPaperQuery(parsedFilters, sort, null, '');
      const [allMatchedIds, ragMatchedIds] = await Promise.all([
        listAllLibraryPaperIds({ ...baseQuery, ragEnabled: null }),
        listAllLibraryPaperIds({ ...baseQuery, ragEnabled: true }),
      ]);
      if (request !== viewRequest.current) return;
      const availableSet = new Set(qaScopePaperOptions.map((item) => item.id));
      const validRagIds = availableSet.size > 0
        ? ragMatchedIds.filter((id) => availableSet.has(id))
        : ragMatchedIds;
      const excludedCount = Math.max(0, allMatchedIds.length - validRagIds.length);
      const truncated = validRagIds.length > SMART_VIEW_QA_RECOMMENDED_LIMIT;
      setViewSummary({
        viewId: view.id,
        viewName: view.name,
        matchedTotal: allMatchedIds.length,
        ragAvailableIds: validRagIds,
        excludedCount,
        truncated,
      });
      onQaScopeChange('selected', validRagIds.slice(0, SMART_VIEW_QA_RECOMMENDED_LIMIT));
    } catch (error) {
      if (request !== viewRequest.current) return;
      setViewError(error instanceof Error ? error.message : l('解析智能视图失败', 'Failed to evaluate Smart View'));
    } finally {
      if (request === viewRequest.current) setViewResolving(false);
    }
  };

  const filteredOptions = useMemo(() => {
    const q = query.trim().toLowerCase();
    return qaScopePaperOptions.filter((paper) => {
      if (
        selectedCategoryId !== 'all' &&
        !(paper.categoryIds ?? []).includes(selectedCategoryId)
      ) {
        return false;
      }
      if (!q) return true;
      return (
        paper.title.toLowerCase().includes(q) ||
        (paper.titleZh?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [qaScopePaperOptions, query, selectedCategoryId]);

  const selectedSet = useMemo(() => new Set(qaScopePaperIds), [qaScopePaperIds]);

  const handleSelectAllFiltered = () => {
    const merged = new Set(qaScopePaperIds);
    for (const paper of filteredOptions) merged.add(paper.id);
    onQaScopeChange('selected', Array.from(merged));
  };

  const handleClearAll = () => {
    onQaScopeChange('selected', []);
  };

  return (
    <div className="relative">
      <button
        type="button"
        ref={trigger}
        aria-haspopup="dialog"
        aria-controls={open ? id : undefined}
        onClick={() => onOpenChange(!open)}
        aria-expanded={open}
        className={cn(
          'inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 transition',
          open
            ? 'border-[var(--pq-accent)] bg-[var(--pq-accent-soft)] text-[var(--pq-accent)]'
            : 'border-[var(--pq-border)] text-[var(--pq-text-muted)] hover:border-[var(--pq-border-strong)] hover:text-[var(--pq-text)]',
        )}
      >
        <span>
          {viewSummary
            ? l(`视图：${viewSummary.viewName} · 已选 ${qaScopePaperIds.length} 篇`, `View: ${viewSummary.viewName} · ${qaScopePaperIds.length} selected`)
            : l(`已选 ${qaScopePaperIds.length} 篇`, `${qaScopePaperIds.length} selected`)}
        </span>
        <ChevronDown className="h-3 w-3" strokeWidth={1.8} />
      </button>

      {open ? (
        <ChatAnchoredPopover anchor={trigger} id={id} width={340} label={l('选择文献', 'Choose papers')}
          onClose={close} className="flex flex-col text-[var(--pq-text)]">
          <div className="space-y-2 border-b border-[var(--pq-border-soft)] p-2.5">
            {savedViews.length > 0 ? (
              <div className="space-y-1.5">
                <div className="flex items-center gap-1.5">
                  <Bookmark className="h-3.5 w-3.5 shrink-0 text-[var(--pq-accent)]" strokeWidth={1.9} />
                  <select
                    aria-label={l('按智能视图选定检索范围', 'Select scope from Smart View')}
                    value={selectedViewId}
                    disabled={viewResolving}
                    onChange={(event) => void handleApplySavedView(event.target.value)}
                    className="min-w-0 flex-1 rounded-lg border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-2 py-1 text-[11px] text-[var(--pq-text)] outline-none"
                  >
                    <option value="">{l('智能视图快捷选定…', 'Quick-select Smart View…')}</option>
                    {savedViews.map((view) => (
                      <option key={view.id} value={view.id}>
                        {view.name}
                      </option>
                    ))}
                  </select>
                </div>
                {viewError ? (
                  <div className="text-[11px] text-[var(--pq-danger)]">{viewError}</div>
                ) : viewSummary ? (
                  <div className="rounded-lg border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-2 py-1.5 text-[11px] text-[var(--pq-text-muted)]">
                    <div>
                      {viewSummary.excludedCount > 0
                        ? l(
                          `命中 ${viewSummary.matchedTotal} 篇 · ${viewSummary.ragAvailableIds.length} 篇在知识库可用（${viewSummary.excludedCount} 篇已移出知识库）`,
                          `Matched ${viewSummary.matchedTotal} · ${viewSummary.ragAvailableIds.length} available in KB (${viewSummary.excludedCount} excluded)`,
                        )
                        : l(
                          `命中 ${viewSummary.matchedTotal} 篇 · 全部 ${viewSummary.ragAvailableIds.length} 篇在知识库可用`,
                          `Matched ${viewSummary.matchedTotal} · all ${viewSummary.ragAvailableIds.length} available in KB`,
                        )}
                    </div>
                    {viewSummary.truncated ? (
                      <div className="mt-1 flex flex-wrap items-center gap-2 text-[var(--pq-warning)]">
                        <span>
                          {l(
                            `已按排序载入前 ${SMART_VIEW_QA_RECOMMENDED_LIMIT} 篇（单次跨文献检索建议上限）。`,
                            `Loaded top ${SMART_VIEW_QA_RECOMMENDED_LIMIT} papers (recommended cross-paper limit).`,
                          )}
                        </span>
                        <button
                          type="button"
                          onClick={() => onQaScopeChange('selected', viewSummary.ragAvailableIds)}
                          className="font-medium text-[var(--pq-accent)] hover:underline"
                        >
                          {l(`载入全部 ${viewSummary.ragAvailableIds.length} 篇`, `Load all ${viewSummary.ragAvailableIds.length}`)}
                        </button>
                        <button
                          type="button"
                          onClick={() => { close(); onQaScopeChange('library', []); }}
                          className="font-medium text-[var(--pq-text)] hover:underline"
                        >
                          {l('改用全库', 'Use whole library')}
                        </button>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className="flex items-center gap-1.5 rounded-lg border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-2 py-1">
              <Search className="h-3.5 w-3.5 shrink-0 text-[var(--pq-text-faint)]" strokeWidth={1.8} />
              <input
                type="text"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={l('搜索文献标题…', 'Search paper titles...')}
                className="min-w-0 flex-1 bg-transparent text-xs text-[var(--pq-text)] outline-none placeholder:text-[var(--pq-text-faint)]"
                data-initial-focus
                aria-label={l('搜索文献标题', 'Search paper titles')}
              />
              {query ? (
                <button
                  type="button"
                  aria-label={l('清除搜索', 'Clear search')}
                  onClick={() => setQuery('')}
                  className="text-[var(--pq-text-faint)] hover:text-[var(--pq-text)]"
                >
                  <X className="h-3 w-3" />
                </button>
              ) : null}
            </div>

            {qaScopeCategories.length > 0 ? (
              <div className="flex items-center gap-1.5">
                <select
                  aria-label={l('筛选分类', 'Filter by category')}
                  value={selectedCategoryId}
                  onChange={(event) => setSelectedCategoryId(event.target.value)}
                  className="min-w-0 flex-1 rounded-lg border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-2 py-1 text-[11px] text-[var(--pq-text)] outline-none"
                >
                  <option value="all">{l('全部分类', 'All categories')}</option>
                  {qaScopeCategories.map((category) => (
                    <option key={category.id} value={category.id}>
                      {category.name}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}

            <div className="flex items-center justify-between gap-2 text-[11px]">
              <span className="text-[var(--pq-text-faint)]">
                {l(
                  `共 ${filteredOptions.length} 篇 · 已选 ${qaScopePaperIds.length} 篇`,
                  `${filteredOptions.length} shown · ${qaScopePaperIds.length} selected`,
                )}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleSelectAllFiltered}
                  disabled={filteredOptions.length === 0}
                  className="font-medium text-[var(--pq-accent)] hover:underline disabled:opacity-40"
                >
                  {l('全选', 'Select all')}
                </button>
                <button
                  type="button"
                  onClick={handleClearAll}
                  disabled={qaScopePaperIds.length === 0}
                  className="text-[var(--pq-text-muted)] hover:text-[var(--pq-text)] hover:underline disabled:opacity-40"
                >
                  {l('清空', 'Clear')}
                </button>
              </div>
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
            {filteredOptions.length === 0 ? (
              <div className="px-2 py-4 text-center text-xs text-[var(--pq-text-faint)]">
                {qaScopePaperOptions.length === 0
                  ? l('文库里还没有可检索的文献', 'No searchable papers in the library yet')
                  : l('没有匹配的文献', 'No matching papers')}
              </div>
            ) : (
              filteredOptions.map((paper) => {
                const checked = selectedSet.has(paper.id);
                const badge = formatRagStatusBadge(paper.ragBadge, l);
                return (
                  <label
                    key={paper.id}
                    className={cn(
                      'flex cursor-pointer items-start gap-2 rounded-lg px-2 py-1.5 transition',
                      checked ? 'bg-[var(--pq-accent-soft)]/60' : 'hover:bg-[var(--pq-hover)]',
                    )}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(event) => {
                        const next = event.target.checked
                          ? [...qaScopePaperIds, paper.id]
                          : qaScopePaperIds.filter((id) => id !== paper.id);
                        onQaScopeChange('selected', next);
                      }}
                      className="mt-0.5 shrink-0"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-xs font-medium text-[var(--pq-text)]" title={paper.title}>
                        {paper.title}
                      </span>
                      {paper.titleZh && paper.titleZh.trim() !== paper.title.trim() ? (
                        <span className="block truncate text-[11px] text-[var(--pq-text-faint)]">
                          {paper.titleZh}
                        </span>
                      ) : null}
                    </span>
                    <span
                      className={cn(
                        'shrink-0 rounded-full px-1.5 py-0.5 text-[11px] font-medium',
                        badge.tone === 'success' && 'bg-[var(--pq-success-bg)] text-[var(--pq-success)]',
                        badge.tone === 'warning' && 'bg-[var(--pq-warning-bg)] text-[var(--pq-warning)]',
                        badge.tone === 'danger' && 'bg-[var(--pq-error-bg)] text-[var(--pq-danger)]',
                        badge.tone === 'neutral' && 'bg-[var(--pq-surface-2)] text-[var(--pq-text-faint)]',
                      )}
                    >
                      {badge.label}
                    </span>
                  </label>
                );
              })
            )}
          </div>
        </ChatAnchoredPopover>
      ) : null}
    </div>
  );
}
