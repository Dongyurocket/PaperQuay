import { Button } from '../../../ui/button';
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { useLocaleText } from '../../../i18n/uiLanguage';
import type { LibraryTagCount } from '../../../types/library';
import {
  DEFAULT_LIBRARY_FILTERS,
  describeActiveFilters,
  itemTypeLabel,
  LIBRARY_ITEM_TYPES,
  PAPER_TIER_FILTER_VALUES,
  paperTierLabel,
  type LibraryFilterState,
} from '../libraryFilters';

interface Props {
  id: string;
  anchor: HTMLElement;
  filters: LibraryFilterState;
  tags: LibraryTagCount[];
  /** 演示库没有真实 RAG 索引，状态筛选禁用。 */
  ragStatusDisabled?: boolean;
  /** RAG 索引库不可用（非演示模式）。 */
  ragStatusUnavailable?: boolean;
  onChange: (filters: LibraryFilterState) => void;
  onSaveAsView?: () => void;
  onClose: () => void;
}

export default function LiteratureFilterPopover({ id, anchor, filters, tags, ragStatusDisabled, ragStatusUnavailable = false, onChange, onSaveAsView, onClose }: Props) {
  const l = useLocaleText();
  const root = useRef<HTMLDivElement>(null);
  const [tagSearch, setTagSearch] = useState('');
  const [yearError, setYearError] = useState('');
  const [yearFrom, setYearFrom] = useState(filters.yearFrom?.toString() ?? '');
  const [yearTo, setYearTo] = useState(filters.yearTo?.toString() ?? '');
  const [, setPositionRevision] = useState(0);
  useEffect(() => {
    root.current?.querySelector<HTMLInputElement>('input[type="checkbox"]')?.focus();
  }, [anchor]);
  useEffect(() => {
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node) && !anchor.contains(event.target as Node)) onClose();
    };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); anchor.focus(); } };
    const focusOutside = (event: FocusEvent) => {
      if (!root.current?.contains(event.target as Node) && !anchor.contains(event.target as Node)) onClose();
    };
    const reposition = () => setPositionRevision((value) => value + 1);
    const handleScroll = (event: Event) => {
      if (event.target instanceof Node && root.current?.contains(event.target)) {
        return;
      }
      reposition();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    document.addEventListener('focusin', focusOutside);
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', handleScroll, true);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
      document.removeEventListener('focusin', focusOutside);
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', handleScroll, true);
    };
  }, [anchor, onClose]);
  useEffect(() => { setYearFrom(filters.yearFrom?.toString() ?? ''); setYearTo(filters.yearTo?.toString() ?? ''); }, [filters.yearFrom, filters.yearTo]);
  const rect = anchor.getBoundingClientRect();
  const width = Math.min(352, window.innerWidth - 16);
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
  const below = Math.max(0, window.innerHeight - rect.bottom - 14);
  const above = Math.max(0, rect.top - 14);
  const openAbove = below < 320 && above > below;
  const availableHeight = openAbove ? above : below;
  const viewportHeightCap = Math.min(Math.floor(window.innerHeight * 0.75), 520);
  const effectiveMaxHeight = availableHeight > 0
    ? Math.min(availableHeight, viewportHeightCap)
    : viewportHeightCap;
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (/^[0-5]$/.test(event.key)) event.stopPropagation();
    if (event.key !== 'Tab') return;
    const controls = Array.from(root.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled)') ?? []);
    if ((event.shiftKey && document.activeElement === controls[0]) || (!event.shiftKey && document.activeElement === controls[controls.length - 1])) {
      event.preventDefault();
      onClose();
      const next = event.shiftKey ? anchor : anchor.nextElementSibling;
      (next instanceof HTMLElement ? next : anchor).focus();
    }
  };
  const set = (patch: Partial<LibraryFilterState>) => onChange({ ...filters, ...patch });
  const checkbox = (label: string, checked: boolean, update: (checked: boolean) => void) => (
    <label className="flex cursor-pointer items-center gap-2 py-1 text-sm text-[var(--pq-text)]">
      <input type="checkbox" className="shrink-0 accent-[var(--pq-accent)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--pq-accent)]" checked={checked} onChange={(event) => update(event.target.checked)} /><span className="min-w-0 [overflow-wrap:anywhere]">{label}</span>
    </label>
  );
  const toggleArray = (field: 'tagIds' | 'excludeTagIds' | 'itemTypes' | 'tiers', value: string, checked: boolean) => {
    const current = (filters[field] ?? []) as string[];
    const next = checked ? [...new Set([...current, value])] : current.filter((item) => item !== value);
    if (field === 'tagIds' && checked) {
      set({
        tagIds: next,
        excludeTagIds: (filters.excludeTagIds ?? []).filter((item) => item !== value),
      });
      return;
    }
    if (field === 'excludeTagIds' && checked) {
      set({
        excludeTagIds: next,
        tagIds: filters.tagIds.filter((item) => item !== value),
      });
      return;
    }
    set({ [field]: next } as Partial<LibraryFilterState>);
  };
  const commitYears = () => {
    const valid = (s: string) => !s || /^[1-9]\d{3}$/.test(s);
    const from = yearFrom ? Number(yearFrom) : null;
    const to = yearTo ? Number(yearTo) : null;
    if (!valid(yearFrom) || !valid(yearTo) || (from !== null && to !== null && from > to)) {
      setYearError(l('请输入四位年份，起始年份不能晚于结束年份。', 'Enter four-digit years with the start year on or before the end year.'));
      return false;
    }
    setYearError('');
    if (from !== filters.yearFrom || to !== filters.yearTo) set({ yearFrom: from, yearTo: to });
    return true;
  };
  const visibleTags = tags.filter((tag) => tag.name.toLocaleLowerCase().includes(tagSearch.toLocaleLowerCase()));
  const hasActiveFilters =
    describeActiveFilters(filters, l, tags).length > 0
    || yearFrom.trim().length > 0
    || yearTo.trim().length > 0;
  const handleReset = () => {
    setTagSearch('');
    setYearError('');
    setYearFrom('');
    setYearTo('');
    onChange({
      ...DEFAULT_LIBRARY_FILTERS,
      tagIds: [],
      excludeTagIds: [],
      tiers: [],
      itemTypes: [],
    });
  };
  const handleApply = () => {
    if (!commitYears()) return;
    onClose();
    anchor.focus();
  };
  return createPortal(
    <div id={id} data-library-filter-popover ref={root} role="dialog" onKeyDown={handleKeyDown} aria-label={l('筛选文献', 'Filter papers')}
      className="fixed z-[110] flex max-h-[min(75vh,520px)] flex-col overflow-hidden rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-1)]"
      style={{ left, width, top: openAbove ? undefined : rect.bottom + 6, bottom: openAbove ? window.innerHeight - rect.top + 6 : undefined, maxHeight: `${effectiveMaxHeight}px`, boxShadow: 'var(--pq-shadow-dialog)' }}>
      <div data-filter-popover-body className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4">
        <div className="space-y-4 [&_fieldset]:min-w-0">
        <fieldset><legend className="text-xs font-semibold text-[var(--pq-text-muted)]">{l('常用', 'Common')}</legend>
          {checkbox(l('仅收藏', 'Favorites only'), filters.favorite, (v) => set({ favorite: v }))}
          {checkbox(l('最近 30 天阅读', 'Read in the last 30 days'), filters.recentlyRead, (v) => set({ recentlyRead: v }))}
        </fieldset>
        <label className="block text-xs font-semibold text-[var(--pq-text-muted)]">{l('阅读状态', 'Reading status')}
          <select className="pq-input mt-1 h-9 w-full px-2 text-sm" value={filters.readStatus ?? ''} onChange={(e) => set({ readStatus: (e.target.value || null) as LibraryFilterState['readStatus'] })}>
            <option value="">{l('全部', 'All')}</option><option value="unread">{l('未读', 'Unread')}</option><option value="reading">{l('在读', 'Reading')}</option><option value="finished">{l('已读完', 'Finished')}</option>
          </select>
        </label>
        <fieldset><legend className="text-xs font-semibold text-[var(--pq-text-muted)]">{l('出版年份', 'Publication year')}</legend>
          <div className="mt-1 flex items-center gap-2">
            <input aria-label={l('起始年份', 'From year')} className="pq-input h-9 min-w-0 flex-1 px-2 text-sm" aria-invalid={Boolean(yearError)} aria-describedby={yearError ? id + '-year-error' : undefined} inputMode="numeric" maxLength={4} value={yearFrom} onChange={(e) => setYearFrom(e.target.value)} onBlur={commitYears} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); commitYears(); } }} placeholder={l('起始', 'From')} />
            <span>–</span>
            <input aria-label={l('结束年份', 'To year')} className="pq-input h-9 min-w-0 flex-1 px-2 text-sm" aria-invalid={Boolean(yearError)} aria-describedby={yearError ? id + '-year-error' : undefined} inputMode="numeric" maxLength={4} value={yearTo} onChange={(e) => setYearTo(e.target.value)} onBlur={commitYears} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); commitYears(); } }} placeholder={l('结束', 'To')} />
          </div>
          <div className="mt-2 flex gap-2">{[3, 5].map((n) => <Button size="sm" key={n} type="button" className="text-xs" onClick={() => set({ yearFrom: new Date().getFullYear() - n + 1, yearTo: new Date().getFullYear() })}>{l(`近 ${n} 年`, `Last ${n} years`)}</Button>)}</div>
          {yearError && <p id={id + '-year-error'} role="alert" className="mt-1 text-xs text-[var(--pq-danger)]">{yearError}</p>}
        </fieldset>
        <fieldset><legend className="text-xs font-semibold text-[var(--pq-text-muted)]">{l('分档 / 角色', 'Tier / Role')}</legend>
          <div className="mt-1 grid grid-cols-2">
            {PAPER_TIER_FILTER_VALUES.map((tierValue) => (
              <div key={tierValue}>
                {checkbox(paperTierLabel(tierValue, l), (filters.tiers ?? []).includes(tierValue), (v) => toggleArray('tiers', tierValue, v))}
              </div>
            ))}
          </div>
        </fieldset>
        <fieldset><legend className="text-xs font-semibold text-[var(--pq-text-muted)]">{l('文献类型', 'Paper type')}</legend>
          <div className="grid grid-cols-2">{LIBRARY_ITEM_TYPES.map((id) => <div key={id}>{checkbox(itemTypeLabel(id, l), filters.itemTypes.includes(id), (v) => toggleArray('itemTypes', id, v))}</div>)}</div>
        </fieldset>
        <fieldset>
          <legend className="text-xs font-semibold text-[var(--pq-text-muted)]">{l('标签', 'Tags')}</legend>
          <div className="flex justify-end">
            <div className="inline-flex rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] p-0.5 text-[11px]">
              <Button size="sm" variant="ghost"
                type="button"
                aria-pressed={(filters.tagMatchMode ?? 'any') === 'any'}
                onClick={() => set({ tagMatchMode: 'any' })}
                className={`rounded px-1.5 py-0.5 transition ${(filters.tagMatchMode ?? 'any') === 'any' ? 'bg-[var(--pq-surface-1)] font-medium text-[var(--pq-text)]' : 'text-[var(--pq-text-muted)]'}`}
              >
                {l('任一 (OR)', 'Any (OR)')}
              </Button>
              <Button size="sm" variant="ghost"
                type="button"
                aria-pressed={filters.tagMatchMode === 'all'}
                onClick={() => set({ tagMatchMode: 'all' })}
                className={`rounded px-1.5 py-0.5 transition ${filters.tagMatchMode === 'all' ? 'bg-[var(--pq-surface-1)] font-medium text-[var(--pq-text)]' : 'text-[var(--pq-text-muted)]'}`}
              >
                {l('全部 (AND)', 'All (AND)')}
              </Button>
            </div>
          </div>
          <input aria-label={l('搜索标签', 'Search tags')} className="pq-input mt-1 h-9 w-full px-2 text-sm" value={tagSearch} onChange={(e) => setTagSearch(e.target.value)} placeholder={l('搜索标签', 'Search tags')} />
          <div className="mt-1 max-h-36 space-y-0.5 overflow-auto">
            {visibleTags.map((tag) => {
              const included = filters.tagIds.includes(tag.id);
              const excluded = (filters.excludeTagIds ?? []).includes(tag.id);
              return (
                <div key={tag.id} className="flex items-center justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    {checkbox(`${tag.name} (${tag.count})`, included, (v) => toggleArray('tagIds', tag.id, v))}
                  </div>
                  <Button size="sm" variant="ghost"
                    type="button"
                    aria-pressed={excluded}
                    title={excluded ? l('取消排除该标签', 'Stop excluding tag') : l('排除该标签 (NOT)', 'Exclude tag (NOT)')}
                    onClick={() => toggleArray('excludeTagIds', tag.id, !excluded)}
                    className={`shrink-0 rounded border px-1.5 py-0.5 text-[11px] transition ${excluded ? 'border-[color-mix(in_srgb,var(--pq-danger)_40%,transparent)] bg-[var(--pq-error-bg)] text-[var(--pq-danger)]' : 'border-[var(--pq-border)] text-[var(--pq-text-muted)] hover:text-[var(--pq-text)]'}`}
                  >
                    {excluded ? l('已排除', 'Excluded') : l('排除', 'NOT')}
                  </Button>
                </div>
              );
            })}
          </div>
        </fieldset>
        <fieldset><legend className="text-xs font-semibold text-[var(--pq-text-muted)]">{l('附件', 'Attachments')}</legend>
          {checkbox(l('有 PDF', 'Has PDF'), filters.hasPdf, (v) => set({ hasPdf: v }))}
          {checkbox(l('有译版 PDF', 'Has translated PDF'), filters.hasTranslatedPdf, (v) => set({ hasTranslatedPdf: v }))}
          {checkbox(l('文件缺失', 'Missing file'), filters.missingFile, (v) => set({ missingFile: v }))}
        </fieldset>
        <fieldset><legend className="text-xs font-semibold text-[var(--pq-text-muted)]">{l('处理状态', 'Processing')}</legend>
          {checkbox(l('已生成概览', 'Has overview'), filters.hasSummary, (v) => set({ hasSummary: v }))}
          {checkbox(l('MinerU 已解析', 'MinerU parsed'), filters.mineruParsed, (v) => set({ mineruParsed: v }))}
        </fieldset>
        <label className="block text-xs font-semibold text-[var(--pq-text-muted)]">{l('本地知识库', 'Local knowledge base')}
          <select className="pq-input mt-1 h-9 w-full px-2 text-sm" value={filters.ragMembership} onChange={(e) => set({ ragMembership: e.target.value as LibraryFilterState['ragMembership'], ...(e.target.value === 'excluded' ? { ragStatus: 'all' } : {}) })}>
            <option value="all">{l('全部', 'All')}</option><option value="included">{l('已加入', 'Included')}</option><option value="excluded">{l('已排除', 'Excluded')}</option>
          </select>
        </label>
        <label className="block text-xs font-semibold text-[var(--pq-text-muted)]">{l('索引状态', 'Index status')}
          <select
            className="pq-input mt-1 h-9 w-full px-2 text-sm"
            value={filters.ragStatus}
            disabled={ragStatusDisabled}
            title={ragStatusUnavailable
              ? l('索引库不可用：未建立=全部已加入，其余状态为空', 'Index store unavailable: Not built = all included papers, other statuses are empty')
              : ragStatusDisabled
                ? l('演示库不提供 RAG 状态', 'RAG status is unavailable in the demo library')
                : undefined}
            onChange={(e) => set({ ragStatus: e.target.value as LibraryFilterState['ragStatus'], ...(e.target.value !== 'all' && filters.ragMembership === 'excluded' ? { ragMembership: 'included' } : {}) })}
          >
            <option value="all">{l('全部', 'All')}</option>
            <option value="ready">{l('已索引', 'Indexed')}</option>
            <option value="stale">{l('待更新', 'Update needed')}</option>
            <option value="pending">{l('待索引', 'Pending')}</option>
            <option value="failed">{l('失败', 'Failed')}</option>
            <option value="none">{l('未建立（含未解析）', 'Not built (incl. unparsed)')}</option>
          </select>
          {ragStatusUnavailable ? (
            <span className="mt-1 block font-normal text-[var(--pq-warning)]">
              {l('索引库不可用：当前筛选可能降级（未建立=全部已加入，其余为空）。', 'Index store unavailable: filtering is degraded (Not built = all included papers, others empty).')}
            </span>
          ) : ragStatusDisabled ? (
            <span className="mt-1 block font-normal text-[var(--pq-text-muted)]">{l('演示库不提供 RAG 状态。', 'RAG status is unavailable in the demo library.')}</span>
          ) : null}
        </label>
        <label className="block text-xs font-semibold text-[var(--pq-text-muted)]">{l('来源', 'Source')}
          <select className="pq-input mt-1 h-9 w-full px-2 text-sm" value={filters.source} onChange={(e) => set({ source: e.target.value as LibraryFilterState['source'] })}>
            <option value="">{l('全部', 'All')}</option><option value="local">{l('本地', 'Local')}</option><option value="zotero">{l('Zotero', 'Zotero')}</option>
          </select>
        </label>
        </div>
      </div>
      <div
        data-filter-popover-footer
        className="sticky bottom-0 shrink-0 space-y-2 border-t border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-4 py-2.5"
      >
        {onSaveAsView ? (
          <Button size="sm"
            type="button"
            onClick={() => { if (commitYears()) { onClose(); onSaveAsView(); } }} className="w-full justify-center text-xs"
          >
            {l('将当前筛选保存为智能视图…', 'Save current filters as Smart View…')}
          </Button>
        ) : null}
        <div className="flex items-center justify-between gap-2">
          <Button size="sm"
            type="button"
            data-filter-reset
            disabled={!hasActiveFilters}
            onClick={handleReset} className="text-xs"
          >
            {l('重置', 'Reset')}
          </Button>
          <Button size="sm" variant="primary"
            type="button"
            data-filter-apply
            onClick={handleApply} className="text-xs"
          >
            {l('完成', 'Done')}
          </Button>
        </div>
      </div>
    </div>, document.body,
  );
}
