import { Button } from '../../../ui/button';
import { confirmAction } from '../../../ui/confirmHost';
import { memo, useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { Components } from 'react-markdown';
import {
  Camera,
  Check,
  Copy,
  ExternalLink,
  FilePlus2,
  FolderPlus,
  ImagePlus,
  Paperclip,
  Pencil,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import { isImeComposing, useImeSafeTextareaValue } from '../../../hooks/useImeSafeTextareaValue';
import type {
  DocumentChatCitation,
  DocumentChatMessage,
  QaRetrievalMode,
} from '../../../types/reader';
import { cn } from '../../../utils/cn';
import { formatFileSize } from '../../../utils/files';
import { cleanQaAssistantOutput } from '../../../utils/qaOutput';
import { MarkdownPreview } from '../assistantSidebarPrimitives';
import { readerQaStreamStore, type ReaderQaStreamEntry } from '../readerAssistantSidebarProps';
import type { ReaderChatCopyFeedback } from '../readerChatCopyFeedback';
import {
  findCitationByHref,
  formatCitationBracketLabel,
  injectCitationLinks,
  selectCitationCapsules,
} from '../readerQaCitations';
import {
  formatQaContextBadge,
  formatQaContextHint,
  getQaContextBadgeTone,
} from '../readerQaContext';
import { formatChatSessionTime, type ReaderChatLocaleText } from './chatHelpers';
import {
  CopyableCodeBlock,
  InlineCitationBadge,
  ThinkingProcessBlock,
} from './ChatMessagePrimitives';
import { HtmlAnswerPreview, shouldRenderHtmlAnswerPreview } from './HtmlAnswerFrame';
import { RetrievalTraceBlock } from './RetrievalTraceBlock';
import { normalizeQaResearchCard } from '../readerQaEvidenceAudit';

/**
 * Subscribes one chat row to the transient streaming slice for its own message. Completed
 * rows never get that entry, and the store notifies per key, so a delta only re-renders the
 * bubble that is actually streaming.
 */
function useReaderQaStreamEntry(sessionId: string, messageId: string): ReaderQaStreamEntry | null {
  const subscribe = useCallback(
    (listener: () => void) => readerQaStreamStore.subscribe(sessionId, messageId, listener),
    [messageId, sessionId],
  );
  const getSnapshot = useCallback(
    () => readerQaStreamStore.getSnapshot(sessionId, messageId),
    [messageId, sessionId],
  );

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export interface ChatMessageRowProps {
  message: DocumentChatMessage;
  sessionId: string;
  l: ReaderChatLocaleText;
  locale: 'zh-CN' | 'en-US';
  loading: boolean;
  copyFeedback: ReaderChatCopyFeedback | null;
  activeNoteTitle?: string | null;
  onCopy: (messageId: string, content: string) => void;
  onCitationClick?: (citation: DocumentChatCitation) => void;
  onCitationOpenInNewTab?: (citation: DocumentChatCitation) => void;
  onCitationContext?: (citation: DocumentChatCitation) => void;
  onSaveAssistantMessageAsNote?: (message: DocumentChatMessage) => void;
  onAppendAssistantMessageToNote?: (message: DocumentChatMessage) => void;
  onRegenerateMessage?: (messageId: string) => void;
  onEditAndResendMessage?: (messageId: string, nextContent: string) => void;
  latestAnswer?: boolean;
  onDeleteMessage?: (messageId: string) => void;
  onStreamingContentChange?: () => void;
  retrievalMode?: QaRetrievalMode;
}

/**
 * Memoized so streaming deltas (which only notify the active bubble) never re-render
 * completed history rows. Props are primitives or stable callbacks/objects.
 */
export const ChatMessageRow = memo(function ChatMessageRow({
  message,
  sessionId,
  l,
  locale,
  loading,
  copyFeedback,
  activeNoteTitle,
  onCopy,
  onCitationClick,
  onCitationOpenInNewTab,
  onCitationContext,
  onSaveAssistantMessageAsNote,
  onAppendAssistantMessageToNote,
  onRegenerateMessage,
  onEditAndResendMessage,
  latestAnswer = false, onDeleteMessage,
  onStreamingContentChange,
  retrievalMode = 'single',
}: ChatMessageRowProps) {
  const streamEntry = useReaderQaStreamEntry(sessionId, message.id);
  const isStreaming = streamEntry !== null;
  const assistantMessage = message.role === 'assistant';
  const effectiveContent = assistantMessage && streamEntry ? streamEntry.text : message.content;
  const effectiveThinking = assistantMessage
    ? (streamEntry?.thinking || message.thinking || '')
    : '';
  const citations = (assistantMessage ? streamEntry?.meta.citations : undefined) ?? message.citations;
  const qaContext = (assistantMessage ? streamEntry?.meta.qaContext : undefined) ?? message.qaContext;
  // 历史消息严格只读自身持久化的 retrievalTrace/citations；仅流式气泡订阅瞬态分片状态，
  // 防止同 tab 切会话串台，并保证流式事件期间历史 ChatMessageRow 0 次重渲染。
  const liveMeta = isStreaming ? streamEntry.meta : undefined;
  const effectiveTrace = isStreaming ? (liveMeta?.retrievalTrace ?? message.retrievalTrace ?? null) : (message.retrievalTrace ?? null);
  const effectiveRetrievalRound = isStreaming
    ? (liveMeta?.retrievalRound ?? effectiveTrace?.roundsUsed ?? 0)
    : (message.retrievalTrace?.roundsUsed ?? 0);
  const effectiveRetrievalMaxRounds = isStreaming
    ? (liveMeta?.retrievalMaxRounds ?? effectiveTrace?.maxRounds ?? 0)
    : (message.retrievalTrace?.maxRounds ?? 0);
  const effectiveRetrievalSteps = isStreaming
    ? (liveMeta?.retrievalSteps ?? effectiveTrace?.steps ?? [])
    : (message.retrievalTrace?.steps ?? []);
  const effectiveRetrievalCitations = isStreaming
    ? (liveMeta?.retrievalCitations?.length ? liveMeta.retrievalCitations : citations ?? [])
    : (citations ?? []);
  const showRetrievalTrace = Boolean(
    (isStreaming && (effectiveRetrievalRound > 0 || effectiveRetrievalSteps.length > 0 || effectiveTrace)) ||
    (!isStreaming && message.retrievalTrace),
  );
  const [allCitationsOpen, setAllCitationsOpen] = useState(false);
  async function requestDeleteTurn() {
    if (!onDeleteMessage) return;
    const confirmed = await confirmAction({
      title: l('删除这轮问答？', 'Delete this turn?'),
      description: l('此问题和对应回答将从会话中删除。', 'This removes the question and its answer from the chat.'),
      confirmLabel: l('删除', 'Delete'), cancelLabel: l('取消', 'Cancel'), danger: true,
    });
    if (confirmed) onDeleteMessage(message.id);
  }
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState(message.content);
  const editInput = useImeSafeTextareaValue(editDraft, setEditDraft);
  const parsed = useMemo(() => {
    let raw = (
      assistantMessage ? cleanQaAssistantOutput(effectiveContent) : effectiveContent
    ).trim();
    if (message.researchSkill?.id === 'paper-card') raw = normalizeQaResearchCard(raw);
    const htmlAnswer = assistantMessage && message.renderMode === 'html';
    const renderHtmlPreview = htmlAnswer && shouldRenderHtmlAnswerPreview(raw);

    return {
      raw,
      htmlAnswer,
      renderHtmlPreview,
      rendered: assistantMessage && !renderHtmlPreview
        ? injectCitationLinks(raw, citations)
        : raw,
    };
  }, [assistantMessage, citations, effectiveContent, message.renderMode, message.researchSkill?.id]);
  const citationCapsules = useMemo(
    () => selectCitationCapsules(citations ?? [], parsed.raw),
    [citations, parsed.raw],
  );
  const qaContextBadge = assistantMessage ? formatQaContextBadge(qaContext, l) : null;
  const qaContextHint = assistantMessage ? formatQaContextHint(qaContext, l) : null;
  const qaContextBadgeTone = assistantMessage
    ? getQaContextBadgeTone(qaContext)
    : 'neutral';
  const answerMarkdownComponents = useMemo<Components>(() => ({
    pre: ({ children }) => <CopyableCodeBlock l={l}>{children}</CopyableCodeBlock>,
    a: ({ href, children, ...props }) => {
      const citation =
        href && onCitationClick
          ? findCitationByHref(href, citations)
          : null;

      if (citation && onCitationClick) {
        return (
          <InlineCitationBadge
            citation={citation}
            label={children}
            l={l}
            onClick={onCitationClick}
            onOpenInNewTab={onCitationOpenInNewTab}
            onContext={onCitationContext}
          />
        );
      }

      if (href && citations && findCitationByHref(href, citations)) {
        return <span className="text-[var(--pq-text-faint)]">[{children}]</span>;
      }

      return (
        <a href={href} target="_blank" rel="noreferrer" {...props}>
          {children}
        </a>
      );
    },
  }), [citations, l, onCitationClick, onCitationOpenInNewTab, onCitationContext]);
  const handleAnswerHeightChange = useCallback(() => {
    onStreamingContentChange?.();
  }, [onStreamingContentChange]);
  const rawMessageContent = parsed.raw;
  const isThinkingActive = Boolean(isStreaming && effectiveThinking && !rawMessageContent);

  useEffect(() => {
    if (isStreaming) {
      onStreamingContentChange?.();
    }
  }, [effectiveContent, effectiveThinking, isStreaming, onStreamingContentChange]);

  const buildSavePayload = (): DocumentChatMessage => ({
    ...message,
    content: rawMessageContent,
    citations,
    qaContext,
    ...(effectiveThinking ? { thinking: effectiveThinking } : {}),
  });

  return (
    <div
      className={cn(
        'pq-chat-message-row pq-msg-in group flex flex-col',
        assistantMessage ? 'items-stretch' : 'items-end',
      )}
      data-chat-streaming={isStreaming ? 'true' : undefined}
    >
      {assistantMessage ? (
        <div className="w-full min-w-0">
          {message.researchSkill || message.evidenceAudit ? (
            <div data-testid="qa-research-meta" className="mb-2 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--pq-text-muted)]">
              {message.researchSkill ? <span className="max-w-full break-words rounded-full bg-[var(--pq-accent-soft)] px-2 py-0.5 text-[var(--pq-accent)]">{l(message.researchSkill.label ?? message.researchSkill.id, message.researchSkill.labelEn ?? message.researchSkill.id)}</span> : null}
              {message.locatorState ? (
                <span className={cn('max-w-full break-words rounded-full px-2 py-0.5',
                  message.locatorState === 'page-grounded' ? 'bg-[var(--pq-success-bg)] text-[var(--pq-success)]'
                    : message.locatorState === 'structure-grounded' ? 'bg-[var(--pq-info-bg)] text-[var(--pq-info)]' : 'bg-[var(--pq-warning-bg)] text-[var(--pq-warning)]')}>
                  {message.locatorState === 'page-grounded' ? l('定位已验证（可跳原文）', 'Page location verified')
                    : message.locatorState === 'structure-grounded' ? l('结构定位（可跳原文）', 'Structural location available') : l('证据受限', 'Limited evidence')}
                </span>
              ) : null}
              {message.evidenceAudit?.singleRoundFallback ? <span className="break-words text-[var(--pq-warning)]">{l('单轮受限检索（覆盖范围小于多轮模式）', 'Single-round retrieval (less coverage than adaptive)')}</span> : null}
              {message.evidenceAudit?.provenanceSummary ? (() => {
                const ps = message.evidenceAudit.provenanceSummary;
                const droppedCount = ps.droppedCount ?? ps.droppedSources?.length ?? 0;
                const fabricatedCount = ps.fabricatedCount ?? ps.fabricatedSourceIds?.length ?? 0;
                const directRate =
                  typeof ps.directFidelityRate === 'number'
                    ? ps.directFidelityRate
                    : ps.totalMapSources > 0
                      ? Math.max(0, ps.totalMapSources - droppedCount) / ps.totalMapSources
                      : ps.fidelityRate;
                const coverageRate = ps.backfilledCoverageRate ?? ps.fidelityRate;
                const hasIssue = droppedCount > 0 || fabricatedCount > 0 || directRate < 1;
                const directPct = Math.round(directRate * 100);
                const coveragePct = Math.round(coverageRate * 100);
                const warningLabel = droppedCount > 0 && fabricatedCount > 0
                  ? l(
                      `正文直引 ${directPct}%（补录后 ${coveragePct}%，遗漏 ${droppedCount}、未登记 ${fabricatedCount}）`,
                      `Direct citations ${directPct}% (${coveragePct}% with backfill; ${droppedCount} dropped, ${fabricatedCount} unregistered)`,
                    )
                  : droppedCount > 0
                    ? l(
                        `正文直引 ${directPct}%（补录后 ${coveragePct}%，遗漏 ${droppedCount} 项）`,
                        `Direct citations ${directPct}% (${coveragePct}% with backfill; ${droppedCount} dropped)`,
                      )
                    : fabricatedCount > 0
                      ? l(
                          `正文直引 ${directPct}%（含 ${fabricatedCount} 项未登记引用）`,
                          `Direct citations ${directPct}% (${fabricatedCount} unregistered citations)`,
                        )
                      : l(
                          `正文直引 ${directPct}%（补录后 ${coveragePct}%）`,
                          `Direct citations ${directPct}% (${coveragePct}% with backfill)`,
                        );
                return (
                  <span
                    data-testid="qa-provenance-summary"
                    data-provenance-tone={hasIssue ? 'warning' : 'success'}
                    className={cn(
                      'break-words',
                      hasIssue ? 'text-[var(--pq-warning)]' : 'text-[var(--pq-success)]',
                    )}
                  >
                    {hasIssue
                      ? warningLabel
                      : l(
                          `多篇溯源保真率 ${directPct}%`,
                          `Multi-paper provenance fidelity ${directPct}%`,
                        )}
                  </span>
                );
              })() : null}
              {message.evidenceAudit && (message.evidenceAudit.danglingCitations.length > 0 || message.evidenceAudit.noteAsPaperWarnings.length > 0 || message.evidenceAudit.unanchoredQuantCount > 0) ? (
                <details className="max-w-full">
                  <summary className="cursor-pointer text-[var(--pq-warning)]">{l('证据审计提醒', 'Evidence audit reminders')}</summary>
                  <div className="break-words">
                    {message.evidenceAudit.danglingCitations.length ? <p>{l('悬空引用', 'Unknown citations')}: {message.evidenceAudit.danglingCitations.join(', ')}</p> : null}
                    {message.evidenceAudit.noteAsPaperWarnings.length ? <p>{l('笔记/批注可能被误作原文', 'Notes/annotations may be presented as paper claims')}: {message.evidenceAudit.noteAsPaperWarnings.join(', ')}</p> : null}
                    {message.evidenceAudit.unanchoredQuantCount ? <p>{l('未锚定数值/强断言段落', 'Unanchored quantitative/strong claim paragraphs')}: {message.evidenceAudit.unanchoredQuantCount}</p> : null}
                  </div>
                </details>
              ) : null}
              <span className="w-full break-words">{l('已登记的 [Sn] 可跳原文；语义支持需人工核对。', 'Registered [Sn] links open sources; semantic support requires manual review.')}</span>
            </div>
          ) : null}
          {showRetrievalTrace ? (
            <RetrievalTraceBlock
              mode={effectiveTrace?.mode ?? retrievalMode}
              round={effectiveRetrievalRound}
              maxRounds={effectiveRetrievalMaxRounds}
              steps={effectiveRetrievalSteps}
              citations={effectiveRetrievalCitations}
              trace={effectiveTrace}
              loading={isStreaming && loading && effectiveRetrievalRound > 0}
              l={l}
            />
          ) : null}
          {effectiveThinking ? (
            <ThinkingProcessBlock
              thinking={effectiveThinking}
              isThinkingActive={isThinkingActive}
              thinkingStartedAt={streamEntry?.thinkingStartedAt ?? null}
              thinkingFinishedAt={streamEntry?.thinkingFinishedAt ?? null}
              savedDurationMs={streamEntry ? undefined : message.thinkingDurationMs}
              hasAnswerContent={Boolean(rawMessageContent)}
              l={l}
            />
          ) : null}

          {parsed.renderHtmlPreview ? (
            rawMessageContent ? (
              <HtmlAnswerPreview
                content={rawMessageContent}
                citations={citations}
                onCitationClick={onCitationClick}
                streaming={isStreaming}
                onHeightChange={handleAnswerHeightChange}
              />
            ) : (
              <div className="text-[15px] leading-7 text-[var(--pq-text-faint)]">
                {loading && !effectiveThinking ? l('正在思考...', 'Thinking...') : ''}
              </div>
            )
          ) : (
            <MarkdownPreview
              content={
                parsed.rendered ||
                (assistantMessage && loading && !effectiveThinking ? l('正在思考...', 'Thinking...') : '')
              }
              cacheNormalization={!isStreaming}
              streaming={isStreaming}
              components={answerMarkdownComponents}
              className={cn(
                'text-[15px] leading-7',
                !rawMessageContent && loading && 'text-[var(--pq-text-faint)]',
              )}
            />
          )}

          {qaContextHint ? (
            <div className="mt-3 rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2 text-xs leading-5 text-[var(--pq-text-muted)]">
              {qaContextHint}
            </div>
          ) : null}

          {assistantMessage && citations && citations.length > 0 ? (
            <div className="mt-3 flex flex-wrap gap-2">
              {(allCitationsOpen ? citations : citationCapsules.visible).map((citation) => (
                <span
                  key={citation.id}
                  className="inline-flex items-center overflow-hidden rounded-full border border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)] text-[11px] text-[var(--pq-accent)]"
                >
                  <button
                    type="button"
                    onClick={() => onCitationClick?.(citation)}
                    className="inline-flex items-center gap-1 px-2.5 py-1 transition hover:bg-[var(--pq-accent-bg-hover)]"
                    title={
                      [
                        citation.paperTitle ?? '',
                        citation.pageIndex !== null && citation.pageIndex !== undefined
                          ? l(`第 ${citation.pageIndex + 1} 页`, `Page ${citation.pageIndex + 1}`)
                          : citation.sourceType,
                        citation.previewText ?? '',
                      ]
                        .filter(Boolean)
                        .join('\n')
                    }
                  >
                    <span className="font-semibold">{formatCitationBracketLabel(citation.label)}</span>
                    {citation.paperTitle ? (
                      <span className="max-w-[140px] truncate opacity-85">{citation.paperTitle}</span>
                    ) : null}
                  </button>
                  {citation.paperId && onCitationOpenInNewTab ? (
                    <button
                      type="button"
                      onClick={() => onCitationOpenInNewTab(citation)}
                      className="border-l border-[var(--pq-accent-border)] px-2 py-1 transition hover:bg-[var(--pq-accent-bg-hover)]"
                      title={l('在新标签页打开该文献并跳转', 'Open this paper in a new tab and jump to source')}
                    >
                      <ExternalLink className="h-3 w-3" strokeWidth={1.8} />
                    </button>
                  ) : null}
                  {citation.chunkId && onCitationContext ? (
                    <button
                      type="button"
                      onClick={() => onCitationContext(citation)}
                      className="border-l border-[var(--pq-accent-border)] px-2 py-1 transition hover:bg-[var(--pq-accent-bg-hover)]"
                      title={l('查看该切片的前后文', 'Show the context around this chunk')}
                    >
                      {l('上下文', 'Context')}
                    </button>
                  ) : null}
                </span>
              ))}
              {citationCapsules.hiddenCount > 0 ? (
                <button type="button" aria-expanded={allCitationsOpen} onClick={() => setAllCitationsOpen((value) => !value)}
                  className="inline-flex items-center rounded-full border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-2.5 py-1 text-[11px] text-[var(--pq-text-muted)]">
                  {allCitationsOpen ? l('收起引用', 'Show fewer sources') : l(
                    `+${citationCapsules.hiddenCount} 条已检索`,
                    `+${citationCapsules.hiddenCount} retrieved`,
                  )}
                </button>
              ) : null}
            </div>
          ) : null}

          {message.attachments && message.attachments.length > 0 ? (
            <div className="mt-3 flex flex-wrap gap-2">
              {message.attachments.map((attachment) => {
                const AttachmentIcon =
                  attachment.kind === 'image'
                    ? ImagePlus
                    : attachment.kind === 'screenshot'
                      ? Camera
                      : Paperclip;

                return (
                  <span
                    key={attachment.id}
                    className="inline-flex items-center gap-2 rounded-full border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-1 text-xs text-[var(--pq-text-muted)]"
                  >
                    <AttachmentIcon className="h-3.5 w-3.5" strokeWidth={1.8} />
                    <span className="max-w-[180px] truncate">{attachment.name}</span>
                    <span className="text-[var(--pq-text-faint)]">
                      {formatFileSize(attachment.size)}
                    </span>
                  </span>
                );
              })}
            </div>
          ) : null}

          {/* Hover-reveal meta + actions row, below the answer */}
          <div className={cn('mt-2 flex flex-wrap items-center gap-2 text-[11px] text-[var(--pq-text-faint)] transition-opacity duration-200 focus-within:opacity-100 group-hover:opacity-100', latestAnswer || copyFeedback?.messageId === message.id ? 'opacity-100' : 'opacity-0')}>
            {message.modelLabel ? (
              <span className="pq-chip px-2 py-0.5 text-[11px]">
                {message.modelLabel}
              </span>
            ) : null}
            {parsed.htmlAnswer ? (
              <span className="rounded-full border border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)] px-2 py-0.5 text-[11px] font-semibold text-[var(--pq-accent)]">
                HTML
              </span>
            ) : null}
            {qaContextBadge ? (
              <span
                className={cn(
                  'rounded-full px-2 py-0.5 text-[11px]',
                  qaContextBadgeTone === 'success' &&
                    'border border-[color-mix(in_srgb,var(--pq-success)_28%,transparent)] bg-[var(--pq-success-bg)] text-[var(--pq-success)]',
                  qaContextBadgeTone === 'warning' &&
                    'border border-[color-mix(in_srgb,var(--pq-warning)_28%,transparent)] bg-[var(--pq-warning-bg)] text-[var(--pq-warning)]',
                  qaContextBadgeTone === 'neutral' &&
                    'border border-[var(--pq-border)] bg-[var(--pq-surface-2)] text-[var(--pq-text-muted)]',
                )}
              >
                {qaContextBadge}
              </span>
            ) : null}
            <span>{formatChatSessionTime(message.createdAt, locale)}</span>
            {rawMessageContent ? (
              <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-1">
                <button
                  type="button"
                  onClick={() => void onCopy(message.id, assistantMessage ? rawMessageContent : message.content)}
                  className="inline-flex min-h-6 items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--pq-accent)]"
                  title={l('复制原始内容', 'Copy raw content')}
                  aria-label={l(
                    copyFeedback?.messageId === message.id && copyFeedback.status === 'success' ? '已复制' : '复制原始内容',
                    copyFeedback?.messageId === message.id && copyFeedback.status === 'success' ? 'Copied' : 'Copy raw content',
                  )}
                >
                  {copyFeedback?.messageId === message.id && copyFeedback.status === 'success' ? (
                    <Check className="h-3.5 w-3.5" strokeWidth={2} />
                  ) : (
                    <Copy className="h-3.5 w-3.5" strokeWidth={1.8} />
                  )}
                  {l(
                    copyFeedback?.messageId === message.id && copyFeedback.status === 'success' ? '已复制' : '复制',
                    copyFeedback?.messageId === message.id && copyFeedback.status === 'success' ? 'Copied' : 'Copy',
                  )}
                </button>
                {onRegenerateMessage && !loading ? (
                  <button
                    type="button"
                    onClick={() => onRegenerateMessage(message.id)}
                    className="inline-flex min-h-6 items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]"
                    title={l('重新生成此条回答', 'Regenerate this answer')}
                  >
                    <RotateCcw className="h-3 w-3" strokeWidth={1.8} />
                    {l('重试', 'Retry')}
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={() => onSaveAssistantMessageAsNote?.(buildSavePayload())}
                  disabled={!onSaveAssistantMessageAsNote}
                  className="inline-flex min-h-6 items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--pq-accent)] disabled:cursor-not-allowed disabled:opacity-50"
                  title={l('保存为新笔记', 'Save as new note')}
                >
                  <FilePlus2 className="h-3 w-3" strokeWidth={1.8} />
                  {l('存为笔记', 'Save')}
                </button>
                {onAppendAssistantMessageToNote && activeNoteTitle ? (
                  <button
                    type="button"
                    onClick={() => onAppendAssistantMessageToNote(buildSavePayload())}
                    className="inline-flex min-h-6 items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]"
                    title={l(`追加到当前笔记：${activeNoteTitle}`, `Append to current note: ${activeNoteTitle}`)}
                  >
                    <FolderPlus className="h-3 w-3" strokeWidth={1.8} />
                    {l('追加笔记', 'Append')}
                  </button>
                ) : null}
                {onDeleteMessage && !loading ? (
                  <button
                    type="button"
                    onClick={() => void requestDeleteTurn()}
                    className="inline-flex min-h-6 items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-error-bg)] hover:text-[var(--pq-danger)]"
                    title={l('删除此轮对话', 'Delete this turn')}
                  >
                    <Trash2 className="h-3 w-3" strokeWidth={1.8} />
                  </button>
                ) : null}
              </div>
            ) : null}
            {copyFeedback?.messageId === message.id && copyFeedback.status === 'error' ? (
              <span role="status" className="basis-full text-[11px] text-[var(--pq-danger)]">
                {l('复制失败，请重试', 'Copy failed. Try again.')}
              </span>
            ) : null}
          </div>
        </div>
      ) : (
        <div className="flex max-w-[85%] flex-col items-end">
          {editing ? (
            <div className="w-full min-w-[260px] rounded-2xl border border-[var(--pq-accent-border)] bg-[var(--pq-surface)] p-3 shadow-sm">
              <textarea
                value={editInput.value}
                onChange={editInput.onChange}
                onCompositionStart={editInput.onCompositionStart}
                onCompositionEnd={editInput.onCompositionEnd}
                onBlur={editInput.onBlur}
                onKeyDown={(event) => {
                  if (isImeComposing(event) || editInput.isComposingRef.current) return;
                  if (event.key === 'Escape') {
                    event.preventDefault();
                    editInput.setValue(message.content);
                    setEditing(false);
                  }
                  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !loading) {
                    event.preventDefault();
                    const text = event.currentTarget.value.trim();
                    if (!text) return;
                    setEditing(false);
                    onEditAndResendMessage?.(message.id, text);
                  }
                }}
                rows={3}
                className="w-full resize-y rounded-lg border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-2.5 py-2 text-sm leading-6 text-[var(--pq-text)] outline-none focus:border-[var(--pq-accent)]"
                autoFocus
              />
              <div className="mt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => {
                    editInput.setValue(message.content);
                    setEditing(false);
                  }}
                  className="rounded-lg border border-[var(--pq-border)] px-2.5 py-1 text-xs text-[var(--pq-text-muted)] hover:bg-[var(--pq-hover)]"
                >
                  {l('取消', 'Cancel')}
                </button>
                <Button
                  disabled={!editInput.value.trim() || loading}
                  onClick={() => {
                    const trimmed = editInput.value.trim();
                    if (!trimmed) return;
                    setEditing(false);
                    onEditAndResendMessage?.(message.id, trimmed);
                  }}
                  size="sm" variant="primary" className="rounded-lg disabled:opacity-50"
                >
                  {l('保存并重发', 'Save & Resend')}
                </Button>
              </div>
            </div>
          ) : (
            <div className="pq-chat-bubble-user min-w-0 rounded-2xl px-4 py-2.5 text-[15px] leading-7 text-[var(--pq-text)]">
              <MarkdownPreview content={parsed.rendered} className="text-[15px] leading-7" />
            </div>
          )}

          {message.attachments && message.attachments.length > 0 ? (
            <div className="mt-2 flex flex-wrap justify-end gap-2">
              {message.attachments.map((attachment) => {
                const AttachmentIcon =
                  attachment.kind === 'image'
                    ? ImagePlus
                    : attachment.kind === 'screenshot'
                      ? Camera
                      : Paperclip;

                return (
                  <span
                    key={attachment.id}
                    className="inline-flex items-center gap-2 rounded-full border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-1 text-xs text-[var(--pq-text-muted)]"
                  >
                    <AttachmentIcon className="h-3.5 w-3.5" strokeWidth={1.8} />
                    <span className="max-w-[180px] truncate">{attachment.name}</span>
                    <span className="text-[var(--pq-text-faint)]">
                      {formatFileSize(attachment.size)}
                    </span>
                  </span>
                );
              })}
            </div>
          ) : null}

          <div className={cn('mt-1 flex max-w-full flex-wrap items-center justify-end gap-1 transition-opacity duration-200 focus-within:opacity-100 group-hover:opacity-100', copyFeedback?.messageId === message.id ? 'opacity-100' : 'opacity-0')}>
            <span className="px-1 text-[11px] text-[var(--pq-text-faint)]">
              {formatChatSessionTime(message.createdAt, locale)}
            </span>
            {onEditAndResendMessage && !loading && !editing ? (
              <button
                type="button"
                onClick={() => {
                  editInput.setValue(message.content);
                  setEditing(true);
                }}
                className="pq-icon-button h-6 w-6 rounded-lg text-[var(--pq-text-muted)]"
                title={l('编辑并重发', 'Edit & resend')}
                aria-label={l('编辑并重发', 'Edit & resend')}
              >
                <Pencil className="h-3.5 w-3.5" strokeWidth={1.8} />
              </button>
            ) : null}
            {rawMessageContent ? (
              <button
                type="button"
                onClick={() => void onCopy(message.id, assistantMessage ? rawMessageContent : message.content)}
                className="pq-icon-button h-6 w-6 rounded-lg text-[var(--pq-text-muted)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--pq-accent)]"
                title={l('复制消息', 'Copy message')}
                aria-label={l(
                  copyFeedback?.messageId === message.id && copyFeedback.status === 'success' ? '已复制' : '复制消息',
                  copyFeedback?.messageId === message.id && copyFeedback.status === 'success' ? 'Copied' : 'Copy message',
                )}
              >
                {copyFeedback?.messageId === message.id && copyFeedback.status === 'success' ? (
                  <Check className="h-3.5 w-3.5" strokeWidth={2} />
                ) : (
                  <Copy className="h-3.5 w-3.5" strokeWidth={1.8} />
                )}
              </button>
            ) : null}
            {onDeleteMessage && !loading ? (
              <button
                type="button"
                onClick={() => void requestDeleteTurn()}
                className="pq-icon-button h-6 w-6 rounded-lg text-[var(--pq-text-muted)] hover:bg-[var(--pq-error-bg)] hover:text-[var(--pq-danger)]"
                title={l('删除此轮对话', 'Delete this turn')}
                aria-label={l('删除此轮对话', 'Delete this turn')}
              >
                <Trash2 className="h-3.5 w-3.5" strokeWidth={1.8} />
              </button>
            ) : null}
            {copyFeedback?.messageId === message.id && copyFeedback.status === 'error' ? (
              <span role="status" className="basis-full text-right text-[11px] text-[var(--pq-danger)]">
                {l('复制失败，请重试', 'Copy failed. Try again.')}
              </span>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
});
