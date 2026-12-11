import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, Search, X } from 'lucide-react';
import type { LiteratureCategory } from '../../../types/library';
import type { ReaderQaScopeMode } from '../../../types/reader';
import { cn } from '../../../utils/cn';
import {
  formatRagStatusBadge,
  type QaScopePaperOption,
  type ReaderChatLocaleText,
} from './chatHelpers';

export function SelectedPapersScopePopover({
  qaScopePaperIds,
  qaScopePaperOptions,
  qaScopeCategories = [],
  onQaScopeChange,
  l,
}: {
  qaScopePaperIds: string[];
  qaScopePaperOptions: QaScopePaperOption[];
  qaScopeCategories?: LiteratureCategory[];
  onQaScopeChange: (mode: ReaderQaScopeMode, paperIds: string[]) => void;
  l: ReaderChatLocaleText;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [selectedCategoryId, setSelectedCategoryId] = useState<string>('all');
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return undefined;
    const handlePointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && rootRef.current?.contains(event.target)) return;
      setOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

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
    <div ref={rootRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((current) => !current)}
        aria-expanded={open}
        className={cn(
          'inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 transition',
          open
            ? 'border-[var(--pq-accent)] bg-[var(--pq-accent-soft)] text-[var(--pq-accent)]'
            : 'border-[var(--pq-border)] text-[var(--pq-text-muted)] hover:border-[var(--pq-border-strong)] hover:text-[var(--pq-text)]',
        )}
      >
        <span>{l(`已选 ${qaScopePaperIds.length} 篇`, `${qaScopePaperIds.length} selected`)}</span>
        <ChevronDown className="h-3 w-3" strokeWidth={1.8} />
      </button>

      {open ? (
        <div className="absolute bottom-7 left-0 z-40 flex max-h-80 w-[320px] max-w-[min(320px,calc(100vw-32px))] flex-col overflow-hidden rounded-xl border border-[var(--pq-border)] bg-[var(--pq-bg-elevated)] shadow-[var(--pq-shadow-float)]">
          <div className="space-y-2 border-b border-[var(--pq-border-soft)] p-2.5">
            <div className="flex items-center gap-1.5 rounded-lg border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-2 py-1">
              <Search className="h-3.5 w-3.5 shrink-0 text-[var(--pq-text-faint)]" strokeWidth={1.8} />
              <input
                type="text"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={l('搜索文献标题…', 'Search paper titles...')}
                className="min-w-0 flex-1 bg-transparent text-xs text-[var(--pq-text)] outline-none placeholder:text-[var(--pq-text-faint)]"
                autoFocus
              />
              {query ? (
                <button
                  type="button"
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
                      {paper.titleZh ? (
                        <span className="block truncate text-[11px] text-[var(--pq-text-faint)]">
                          {paper.titleZh}
                        </span>
                      ) : null}
                    </span>
                    <span
                      className={cn(
                        'shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium',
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
        </div>
      ) : null}
    </div>
  );
}
