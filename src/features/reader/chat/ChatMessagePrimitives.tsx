import { ChatAnchoredPopover } from './ChatAnchoredPopover';
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import {
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  Loader2,
} from 'lucide-react';
import type { DocumentChatCitation } from '../../../types/reader';
import { copyTextToClipboard } from '../../../utils/clipboard';
import { cn } from '../../../utils/cn';
import { formatCitationBracketLabel, formatCitationDisplayId } from '../readerQaCitations';
import { extractReactNodeText, type ReaderChatLocaleText } from './chatHelpers';

export function CopyableCodeBlock({
  children,
  l,
}: {
  children: ReactNode;
  l: ReaderChatLocaleText;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  const handleCopy = async () => {
    const code = extractReactNodeText(children).replace(/\n$/, '');
    if (!code) return;
    const ok = await copyTextToClipboard(code, { preserveWhitespace: true });
    if (ok) {
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1800);
    }
  };

  return (
    <div className="group/code relative my-3">
      <pre className="!my-0">{children}</pre>
      <button
        type="button"
        onClick={() => void handleCopy()}
        className={cn(
          'absolute right-2 top-2 inline-flex items-center gap-1 rounded-lg border border-[var(--pq-border)] bg-[var(--pq-surface)] px-2 py-1 text-[11px] font-medium text-[var(--pq-text-muted)] shadow-xs transition hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]',
          copied ? 'opacity-100 text-[var(--pq-success)]' : 'opacity-0 focus:opacity-100 group-hover/code:opacity-100',
        )}
        title={l('复制代码', 'Copy code')}
      >
        {copied ? <Check className="h-3 w-3" strokeWidth={2} /> : <Copy className="h-3 w-3" strokeWidth={1.8} />}
        <span>{copied ? l('已复制', 'Copied') : l('复制', 'Copy')}</span>
      </button>
    </div>
  );
}

export function InlineCitationBadge({
  citation,
  label,
  l,
  onClick,
  onOpenInNewTab,
  onContext,
}: {
  citation: DocumentChatCitation;
  label: ReactNode;
  l: ReaderChatLocaleText;
  onClick: (citation: DocumentChatCitation) => void;
  onOpenInNewTab?: (citation: DocumentChatCitation) => void;
  onContext?: (citation: DocumentChatCitation) => void;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const badgeRef = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);
  const activate = (action: (source: DocumentChatCitation) => void) => {
    badgeRef.current?.focus({ preventScroll: true });
    close();
    action(citation);
  };
  useEffect(() => {
    if (!open) return;
    const row = badgeRef.current?.closest<HTMLElement>('.pq-chat-message-row');
    row?.setAttribute('data-pq-tooltip-open', 'true');
    return () => row?.removeAttribute('data-pq-tooltip-open');
  }, [open]);

  const displayId = formatCitationDisplayId(citation.label);
  const bracketLabel = formatCitationBracketLabel(citation.label);
  const pageLabel =
    citation.pageIndex !== null && citation.pageIndex !== undefined
      ? l(`第 ${citation.pageIndex + 1} 页`, `Page ${citation.pageIndex + 1}`)
      : citation.sourceType === 'note'
        ? l('笔记', 'Note')
        : citation.sourceType === 'annotation'
          ? l('批注', 'Annotation')
          : citation.sourceType;

  return (
    <span className="inline-block align-baseline">
      <button
        ref={badgeRef}
        type="button"
        onFocus={() => setOpen(true)}
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        className="mx-0.5 focus-visible:outline-[var(--pq-accent)] inline-flex h-[18px] min-w-[18px] -translate-y-[1px] items-center justify-center rounded-full border border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)] px-1.5 text-[11px] font-semibold leading-none text-[var(--pq-accent)] transition hover:bg-[var(--pq-accent-bg-hover)]"
        aria-label={l(`引用 ${displayId}`, `Source ${displayId}`)}
      >
        {label}
      </button>
      {open ? (
        <ChatAnchoredPopover anchor={badgeRef} id={id} width={288} onClose={close}
          label={l(`引用 ${displayId}`, `Source ${displayId}`)}
          className="p-2.5 text-left text-xs leading-5 text-[var(--pq-text)]">
          <span className="flex items-center justify-between gap-2 text-[11px] font-semibold text-[var(--pq-accent)]">
            <span className="truncate">
              {bracketLabel} {pageLabel}
            </span>
            {citation.evidenceKind && citation.evidenceKind !== 'text' ? (
              <span className="rounded-full bg-[var(--pq-surface-2)] px-1.5 py-0.5 text-[11px] uppercase text-[var(--pq-text-muted)]">
                {citation.evidenceKind}
              </span>
            ) : null}
          </span>
          {citation.paperTitle || citation.title ? (
            <span className="mt-0.5 block truncate text-[11px] font-medium text-[var(--pq-text)]">
              {citation.paperTitle || citation.title}
            </span>
          ) : null}
          {citation.previewText ? (
            <span className="mt-1 line-clamp-3 block text-[11px] leading-4 text-[var(--pq-text-muted)]">
              {citation.previewText}
            </span>
          ) : null}
          <span className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-[var(--pq-border-soft)] pt-1.5">
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                activate(onClick);
              }}
              className="rounded-md bg-[var(--pq-accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--pq-accent)] transition hover:bg-[var(--pq-accent-bg-hover)]"
            >
              {l('定位来源', 'Jump to source')}
            </button>
            {citation.paperId && onOpenInNewTab ? (
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  activate(onOpenInNewTab);
                }}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--pq-border)] px-2 py-0.5 text-[11px] text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]"
              >
                <ExternalLink className="h-3 w-3" strokeWidth={1.8} />
                {l('新标签打开', 'Open in new tab')}
              </button>
            ) : null}
            {citation.chunkId && onContext ? (
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  activate(onContext);
                }}
                className="rounded-md border border-[var(--pq-border)] px-2 py-0.5 text-[11px] text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]"
              >
                {l('上下文', 'Context')}
              </button>
            ) : null}
          </span>
        </ChatAnchoredPopover>
      ) : null}
    </span>
  );
}

export function ThinkingProcessBlock({
  thinking,
  isThinkingActive,
  thinkingStartedAt,
  thinkingFinishedAt,
  savedDurationMs,
  hasAnswerContent,
  l,
}: {
  thinking: string;
  isThinkingActive: boolean;
  thinkingStartedAt: number | null;
  thinkingFinishedAt: number | null;
  savedDurationMs?: number;
  hasAnswerContent: boolean;
  l: ReaderChatLocaleText;
}) {
  const [manualOverride, setManualOverride] = useState<boolean | null>(null);
  const [liveNow, setLiveNow] = useState(() => Date.now());

  useEffect(() => {
    if (!isThinkingActive) return undefined;
    const interval = window.setInterval(() => setLiveNow(Date.now()), 200);
    return () => window.clearInterval(interval);
  }, [isThinkingActive]);

  if (!thinking.trim()) return null;

  // Auto-open while thinking before answer text begins; auto-collapse once answer text starts.
  const expanded = manualOverride !== null ? manualOverride : isThinkingActive && !hasAnswerContent;
  const elapsedMs =
    savedDurationMs !== undefined
      ? savedDurationMs
      : thinkingStartedAt !== null
        ? Math.max(0, (thinkingFinishedAt ?? (isThinkingActive ? liveNow : thinkingStartedAt)) - thinkingStartedAt)
        : null;
  const durationLabel =
    elapsedMs !== null && elapsedMs > 0 ? `${(elapsedMs / 1000).toFixed(1)}s` : '';

  return (
    <div className="mb-3 overflow-hidden rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-2)]">
      <button
        type="button"
        onClick={() => setManualOverride(!expanded)}
        aria-expanded={expanded}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs font-medium text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]"
      >
        {isThinkingActive ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--pq-accent)]" strokeWidth={1.9} />
        ) : (
          <Brain className="h-3.5 w-3.5 shrink-0 text-[var(--pq-accent)]" strokeWidth={1.8} />
        )}
        <span className="min-w-0 flex-1 truncate">
          {isThinkingActive
            ? l(
                `正在思考${durationLabel ? ` · ${durationLabel}` : '…'}`,
                `Thinking${durationLabel ? ` · ${durationLabel}` : '...'}`,
              )
            : l(
                `思考过程${durationLabel ? `（耗时 ${durationLabel}）` : ''}`,
                `Thinking process${durationLabel ? ` (${durationLabel})` : ''}`,
              )}
        </span>
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--pq-text-faint)]" strokeWidth={1.8} />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--pq-text-faint)]" strokeWidth={1.8} />
        )}
      </button>
      {expanded ? (
        <div className="max-h-60 overflow-y-auto border-t border-[var(--pq-border-soft)] px-3 py-2.5 text-xs leading-6 whitespace-pre-wrap text-[var(--pq-text-muted)]">
          {thinking}
        </div>
      ) : null}
    </div>
  );
}
