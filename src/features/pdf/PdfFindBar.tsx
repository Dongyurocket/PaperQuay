import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { CaseSensitive, ChevronDown, ChevronUp, Search, X } from 'lucide-react';
import { IconButton } from '../../ui/button';
import { cn } from '../../utils/cn';

type Localize = (zh: string, en: string) => string;

export interface PdfFindMatchState {
  current: number;
  total: number;
  pending: boolean;
  notFound: boolean;
  wrapped: boolean;
}

export const INITIAL_PDF_FIND_MATCH_STATE: PdfFindMatchState = {
  current: 0,
  total: 0,
  pending: false,
  notFound: false,
  wrapped: false,
};

/** PDF.js FindState enum values from pdfjs-dist/web/pdf_viewer.mjs. */
export const PDF_FIND_STATE = {
  FOUND: 0,
  NOT_FOUND: 1,
  WRAPPED: 2,
  PENDING: 3,
} as const;

export interface PdfFindEventBusLike {
  dispatch: (eventName: string, data: Record<string, unknown>) => void;
}

export function normalizePdfFindMatchesCount(
  matchesCount: { current?: number; total?: number } | null | undefined,
): { current: number; total: number } {
  const total = Math.max(0, Math.trunc(Number(matchesCount?.total) || 0));
  const rawCurrent = Math.max(0, Math.trunc(Number(matchesCount?.current) || 0));
  const current = total === 0 ? 0 : Math.min(total, rawCurrent);
  return { current, total };
}

export function reducePdfFindControlState(
  currentState: PdfFindMatchState,
  event: {
    state?: number;
    matchesCount?: { current?: number; total?: number };
  },
  hasQuery: boolean,
): PdfFindMatchState {
  if (!hasQuery) {
    return INITIAL_PDF_FIND_MATCH_STATE;
  }

  const { current, total } = event.matchesCount
    ? normalizePdfFindMatchesCount(event.matchesCount)
    : { current: currentState.current, total: currentState.total };

  if (event.state === PDF_FIND_STATE.PENDING) {
    return {
      current,
      total,
      pending: true,
      notFound: false,
      wrapped: false,
    };
  }

  return {
    current,
    total,
    pending: false,
    notFound: event.state === PDF_FIND_STATE.NOT_FOUND || total === 0,
    wrapped: event.state === PDF_FIND_STATE.WRAPPED,
  };
}

export function dispatchPdfFindQuery(
  eventBus: PdfFindEventBusLike | null | undefined,
  options: {
    source: object;
    type: '' | 'again' | 'casesensitivitychange';
    query: string;
    caseSensitive: boolean;
    findPrevious?: boolean;
  },
): boolean {
  if (!eventBus || typeof eventBus.dispatch !== 'function') {
    return false;
  }

  eventBus.dispatch('find', {
    source: options.source,
    type: options.type,
    query: options.query,
    caseSensitive: options.caseSensitive,
    entireWord: false,
    highlightAll: true,
    findPrevious: Boolean(options.findPrevious),
    matchDiacritics: false,
  });
  return true;
}

export function dispatchPdfFindClose(
  eventBus: PdfFindEventBusLike | null | undefined,
  source: object,
): boolean {
  if (!eventBus || typeof eventBus.dispatch !== 'function') {
    return false;
  }

  eventBus.dispatch('findbarclose', { source });
  return true;
}

export function formatPdfFindStatus(
  query: string,
  matchState: PdfFindMatchState,
  l: Localize,
): string {
  if (!query.trim()) {
    return '';
  }

  if (matchState.pending && matchState.total === 0) {
    return l('搜索中…', 'Searching…');
  }

  if (matchState.notFound) return l('无匹配', 'No matches');
  const count = `${matchState.current} / ${matchState.total}`;
  return matchState.wrapped ? count + ' · ' + l('已回绕', 'Wrapped') : count;
}

export interface PdfFindBarProps {
  open: boolean;
  query: string;
  caseSensitive: boolean;
  matchState: PdfFindMatchState;
  focusSignal: number;
  l: Localize;
  onQueryChange: (value: string) => void;
  onToggleCaseSensitive: () => void;
  onFindNext: () => void;
  onFindPrevious: () => void;
  onClose: () => void;
}

export function PdfFindBar({
  open,
  query,
  caseSensitive,
  matchState,
  focusSignal,
  l,
  onQueryChange,
  onToggleCaseSensitive,
  onFindNext,
  onFindPrevious,
  onClose,
}: PdfFindBarProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) {
      return;
    }

    const input = inputRef.current;
    if (!input) {
      return;
    }

    input.focus();
    input.select();
  }, [focusSignal, open]);

  if (!open) {
    return null;
  }

  const hasQuery = query.trim().length > 0;
  const canNavigate = hasQuery && matchState.total > 0;
  const statusText = formatPdfFindStatus(query, matchState, l);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape' && !event.nativeEvent.isComposing && !event.defaultPrevented) {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }

    if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      event.stopPropagation();
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  };

  return (
    <div
      role="search"
      aria-label={l('PDF 页内查找', 'Find in PDF')}
      data-testid="pdf-find-bar"
      onKeyDown={handleKeyDown}
      className="absolute right-4 top-3 z-30 flex max-w-[calc(100%-2rem)] items-center gap-1.5 rounded-[var(--pq-radius-md)] border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-2.5 py-1.5 shadow-[var(--pq-shadow-float)]"
    >
      <Search
        aria-hidden="true"
        className="h-3.5 w-3.5 shrink-0 text-[var(--pq-text-faint)]"
        strokeWidth={1.9}
      />
      <input
        ref={inputRef}
        type="search"
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            if (!hasQuery) {
              return;
            }
            if (event.shiftKey) {
              onFindPrevious();
            } else {
              onFindNext();
            }
          }
        }}
        placeholder={l('在 PDF 中查找…', 'Find in PDF…')}
        aria-label={l('在 PDF 中查找', 'Find in PDF')}
        data-testid="pdf-find-input"
        className="pq-input !h-7 w-40 min-w-0 sm:w-52 px-2 text-xs"
      />
      <span
        role="status"
        aria-live="polite"
        data-testid="pdf-find-count"
        className={cn(
          'min-w-12 shrink-0 text-center text-[11px] font-medium tabular-nums',
          hasQuery && matchState.notFound && !matchState.pending
            ? 'text-[var(--pq-danger)]'
            : 'text-[var(--pq-text-muted)]',
        )}
      >
        {statusText}
      </span>
      <IconButton
        size="sm"
        onClick={onToggleCaseSensitive}
        title={l('区分大小写', 'Match case')}
        aria-label={l('区分大小写', 'Match case')}
        aria-pressed={caseSensitive}
        data-testid="pdf-find-case-toggle"
        className={cn(
          caseSensitive &&
            '!bg-[var(--pq-accent-soft)] !text-[var(--pq-accent)] !shadow-[inset_0_0_0_1px_var(--pq-accent-border)]',
        )}
      >
        <CaseSensitive className="h-4 w-4" strokeWidth={1.8} />
      </IconButton>
      <IconButton
        size="sm"
        onClick={onFindPrevious}
        disabled={!canNavigate}
        title={l('上一个匹配项 (Shift+Enter)', 'Previous match (Shift+Enter)')}
        aria-label={l('上一个匹配项', 'Previous match')}
        data-testid="pdf-find-prev"
      >
        <ChevronUp className="h-4 w-4" strokeWidth={1.9} />
      </IconButton>
      <IconButton
        size="sm"
        onClick={onFindNext}
        disabled={!canNavigate}
        title={l('下一个匹配项 (Enter)', 'Next match (Enter)')}
        aria-label={l('下一个匹配项', 'Next match')}
        data-testid="pdf-find-next"
      >
        <ChevronDown className="h-4 w-4" strokeWidth={1.9} />
      </IconButton>
      <IconButton
        size="sm"
        onClick={onClose}
        title={l('关闭查找栏 (Esc)', 'Close find bar (Esc)')}
        aria-label={l('关闭查找栏', 'Close find bar')}
        data-testid="pdf-find-close"
      >
        <X className="h-3.5 w-3.5" strokeWidth={1.9} />
      </IconButton>
    </div>
  );
}
