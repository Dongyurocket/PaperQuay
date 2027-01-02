import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  MessageSquarePlus,
  Sparkles,
} from 'lucide-react';
import { Button } from '../../../ui/button';
import type { RagOverviewChapterCardV2 } from '../../../services/desktop';
import type { RagOverviewChapterCard, RagOverviewPlannedChapter } from '../../../types/reader';
import { formatOutlineNodePageRange, resolveOutlineNodeDisplayPageRange } from '../longDocQaHelpers';
import { sanitizeOverviewSummaryText } from './summarySanitizer';

export interface LongDocChapterCardProps {
  chapter: RagOverviewChapterCardV2;
  expanded: boolean;
  selected: boolean;
  corruptedNodeIds: ReadonlySet<string>;
  plannedChapter?: RagOverviewPlannedChapter | null;
  disabled: boolean;
  aiConfigured: boolean;
  onToggleExpand: (nodeId: string) => void;
  onToggleSelect: (nodeId: string) => void;
  onGenerateChapter: (nodeId: string) => void;
  onJumpToPage?: (pageNumber: number, nodeId?: string) => void;
  onAskAboutChapter?: (chapter: RagOverviewChapterCard) => void;
  formatTokenCount: (count: number | undefined) => string;
  l: (zh: string, en: string) => string;
}

export function LongDocChapterCard({
  chapter,
  expanded,
  selected,
  corruptedNodeIds,
  plannedChapter,
  disabled,
  aiConfigured,
  onToggleExpand,
  onToggleSelect,
  onGenerateChapter,
  onJumpToPage,
  onAskAboutChapter,
  formatTokenCount,
  l,
}: LongDocChapterCardProps) {
  const pageRange = chapter.pageRange || formatOutlineNodePageRange(chapter);
  const displayPages = resolveOutlineNodeDisplayPageRange(chapter);
  const backendCorrupted =
    chapter.corrupted === true ||
    chapter.summaryStatus === 'error' ||
    corruptedNodeIds.has(chapter.nodeId);
  const sanitized = sanitizeOverviewSummaryText(chapter.summary, backendCorrupted);
  const hasHealthySummary = Boolean(sanitized.text) && !sanitized.corrupted;
  const subSectionCount = Math.max(0, Number(plannedChapter?.subSectionCount) || 0);
  const absorbedCount = Math.max(
    0,
    Number(plannedChapter?.absorbedCount ?? chapter.absorbedCount) || 0,
  );

  return (
    <div
      data-testid="long-doc-chapter-card"
      className="overflow-hidden rounded-lg border border-[var(--pq-border)] bg-[var(--pq-surface-1)]"
    >
      <div className="flex items-center gap-1.5 px-2 py-1.5">
        <input
          type="checkbox"
          data-testid={`long-doc-chapter-checkbox-${chapter.nodeId}`}
          aria-label={l(`选择章节：${chapter.title}`, `Select chapter: ${chapter.title}`)}
          checked={selected}
          disabled={disabled}
          onChange={() => onToggleSelect(chapter.nodeId)}
          className="h-3.5 w-3.5 shrink-0 rounded border-[var(--pq-border-strong)] accent-[var(--pq-accent)]"
        />

        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => onToggleExpand(chapter.nodeId)}
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1 py-0.5 text-left transition hover:bg-[var(--pq-hover)]"
        >
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--pq-text-faint)]" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--pq-text-faint)]" />
          )}
          <span className="min-w-0 flex-1 truncate font-medium text-[var(--pq-text)]">
            {chapter.title}
          </span>
        </button>

        <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
          {sanitized.corrupted ? (
            <span
              data-testid="long-doc-corrupted-badge"
              className="inline-flex items-center gap-0.5 rounded-full bg-[var(--pq-warning-bg)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--pq-warning)]"
            >
              <AlertTriangle className="h-3 w-3" />
              <span>{l('摘要异常', 'Corrupted')}</span>
            </span>
          ) : null}

          {plannedChapter ? (
            <>
              <span
                data-testid={`long-doc-chapter-plan-badge-${chapter.nodeId}`}
                className={
                  hasHealthySummary
                    ? 'rounded-full bg-[var(--pq-success-bg)] px-1.5 py-0.5 text-[11px] text-[var(--pq-success)]'
                    : 'rounded-full bg-[var(--pq-accent-soft)] px-1.5 py-0.5 text-[11px] text-[var(--pq-accent)]'
                }
              >
                {hasHealthySummary ? l('可复用', 'Reusable') : l('待生成', 'Pending')}
              </span>
              {typeof plannedChapter.tokenEstimate === 'number' ? (
                <span className="text-[11px] tabular-nums text-[var(--pq-text-faint)]">
                  ~{formatTokenCount(plannedChapter.tokenEstimate)}
                </span>
              ) : null}
              {subSectionCount > 0 ? (
                <span className="rounded-full bg-[var(--pq-surface-2)] px-1.5 py-0.5 text-[11px] tabular-nums text-[var(--pq-text-muted)]">
                  {l(`${subSectionCount} 子节`, `${subSectionCount} sub`)}
                </span>
              ) : null}
              {absorbedCount > 0 ? (
                <span className="rounded-full bg-[var(--pq-surface-3)] px-1.5 py-0.5 text-[11px] tabular-nums text-[var(--pq-text-muted)]">
                  {l(`合并 ${absorbedCount}`, `merged ${absorbedCount}`)}
                </span>
              ) : null}
            </>
          ) : null}

          {pageRange ? (
            <span className="rounded-full border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-1.5 py-0.5 text-[11px] tabular-nums text-[var(--pq-text-muted)]">
              {pageRange}
            </span>
          ) : null}

          {!hasHealthySummary ? (
            <button
              type="button"
              data-testid={`long-doc-chapter-generate-btn-${chapter.nodeId}`}
              disabled={disabled || !aiConfigured}
              onClick={() => onGenerateChapter(chapter.nodeId)}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--pq-accent)] transition hover:bg-[var(--pq-accent-bg-hover)] disabled:opacity-50"
            >
              <Sparkles className="h-3 w-3" />
              <span>
                {sanitized.corrupted
                  ? l('修复本章', 'Repair')
                  : l('生成本章', 'Generate')}
              </span>
            </button>
          ) : null}
        </div>
      </div>

      {expanded ? (
        <div className="space-y-2 border-t border-[var(--pq-border-soft)] bg-[var(--pq-surface-2)] px-3 py-2.5 text-xs leading-5 text-[var(--pq-text-muted)]">
          {sanitized.corrupted ? (
            <div
              data-testid="long-doc-chapter-corrupted-notice"
              className="space-y-1 rounded-lg border border-[var(--pq-border)] bg-[var(--pq-warning-bg)] px-2.5 py-2 text-[11px] leading-4 text-[var(--pq-warning)]"
            >
              <div className="font-medium">
                {sanitized.extractedFromJson
                  ? l(
                      '该章节摘要原始数据存在截断或 JSON 异常，下方为安全提取的参考内容：',
                      'This chapter summary had truncated/malformed JSON; showing safely extracted fallback below:',
                    )
                  : l(
                      '该章节摘要截断或格式异常，已隐藏损坏原始文本。请点击「修复本章」或「仅修复损坏项」重新生成。',
                      'This chapter summary was truncated or malformed; raw broken output is hidden. Click "Repair" or "Repair Corrupted Only" to regenerate.',
                    )}
              </div>
              {sanitized.text ? (
                <p className="whitespace-pre-wrap text-[var(--pq-text-muted)]">{sanitized.text}</p>
              ) : null}
            </div>
          ) : (
            <p className="whitespace-pre-wrap">
              {sanitized.text || l('该章节尚未生成摘要。', 'Summary not generated yet.')}
            </p>
          )}

          {Array.isArray(chapter.keyPoints) && chapter.keyPoints.length > 0 ? (
            <ul className="list-disc space-y-1 pl-4 text-[11px]">
              {chapter.keyPoints.map((point, index) => (
                <li key={`${index}-${point}`}>{point}</li>
              ))}
            </ul>
          ) : null}

          {Array.isArray(chapter.keyEquationsOrTables) && chapter.keyEquationsOrTables.length > 0 ? (
            <div className="text-[11px] text-[var(--pq-text-faint)]">
              <span className="font-medium text-[var(--pq-text-muted)]">
                {l('关键公式 / 图表：', 'Key equations / tables: ')}
              </span>
              {chapter.keyEquationsOrTables.join(' · ')}
            </div>
          ) : null}

          {Array.isArray(chapter.subSections) && chapter.subSections.length > 0 ? (
            <div
              data-testid="long-doc-chapter-subsections"
              className="space-y-1.5 border-t border-[var(--pq-border-soft)] pt-2"
            >
              <div className="text-[11px] font-medium text-[var(--pq-text)]">
                {l(
                  `下属小节（${chapter.subSections.length}）`,
                  `Subsections (${chapter.subSections.length})`,
                )}
              </div>
              <ul className="space-y-1.5">
                {chapter.subSections.map((sub, index) => {
                  const subPageRange =
                    sub.pageRange ||
                    formatOutlineNodePageRange({
                      pageStart: sub.pageStart ?? null,
                      pageEnd: sub.pageEnd ?? null,
                      pageNumber: sub.pageNumber ?? null,
                    });
                  const subDisplayPages = resolveOutlineNodeDisplayPageRange({
                    pageStart: sub.pageStart ?? null,
                    pageEnd: sub.pageEnd ?? null,
                    pageNumber: sub.pageNumber ?? null,
                    pageRange: sub.pageRange ?? null,
                  });
                  const subSanitized = sanitizeOverviewSummaryText(
                    sub.summary,
                    sub.corrupted === true ||
                      sub.summaryStatus === 'error' ||
                      corruptedNodeIds.has(sub.nodeId),
                  );
                  return (
                    <li
                      key={`${index}-${sub.nodeId}`}
                      className="rounded-md border border-[var(--pq-border-soft)] bg-[var(--pq-surface-1)] px-2.5 py-1.5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <span className="min-w-0 flex-1 font-medium text-[var(--pq-text)]">
                          {sub.title}
                        </span>
                        <div className="flex shrink-0 items-center gap-1">
                          {subSanitized.corrupted ? (
                            <span className="rounded-full bg-[var(--pq-warning-bg)] px-1.5 py-0.5 text-[11px] text-[var(--pq-warning)]">
                              {l('异常', 'Corrupted')}
                            </span>
                          ) : null}
                          {sub.absorbed ? (
                            <span className="rounded-full bg-[var(--pq-surface-3)] px-1.5 py-0.5 text-[11px] text-[var(--pq-text-muted)]">
                              {l('已合并', 'Merged')}
                            </span>
                          ) : null}
                          {onJumpToPage && subDisplayPages ? (
                            <button
                              type="button"
                              onClick={() => onJumpToPage(subDisplayPages.startPage, sub.nodeId)}
                              className="rounded-full border border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)] px-2 py-0.5 text-[11px] font-medium tabular-nums text-[var(--pq-accent)] transition hover:bg-[var(--pq-accent-bg-hover)]"
                            >
                              {subPageRange ||
                                l(
                                  `第 ${subDisplayPages.startPage} 页`,
                                  `p. ${subDisplayPages.startPage}`,
                                )}
                            </button>
                          ) : subPageRange ? (
                            <span className="rounded-full border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-2 py-0.5 text-[11px] tabular-nums text-[var(--pq-text-muted)]">
                              {subPageRange}
                            </span>
                          ) : null}
                        </div>
                      </div>
                      {subSanitized.corrupted && !subSanitized.text ? (
                        <p className="mt-1 text-[11px] leading-4 text-[var(--pq-warning)]">
                          {l(
                            '小节摘要格式异常，建议点击「仅修复损坏项」重新生成。',
                            'Subsection summary malformed; use "Repair Corrupted Only" to regenerate.',
                          )}
                        </p>
                      ) : subSanitized.text ? (
                        <p className="mt-1 whitespace-pre-wrap text-[11px] leading-4 text-[var(--pq-text-muted)]">
                          {subSanitized.text}
                        </p>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : Array.isArray(chapter.absorbedTitles) && chapter.absorbedTitles.length > 0 ? (
            <div
              data-testid="long-doc-chapter-absorbed-sections"
              className="space-y-1.5 border-t border-[var(--pq-border-soft)] pt-2"
            >
              <div className="text-[11px] font-medium text-[var(--pq-text)]">
                {l('已合并涵盖小节', 'Merged sections')}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {chapter.absorbedTitles.map((rawAbsorbed, index) => {
                  const absorbed =
                    typeof rawAbsorbed === 'string'
                      ? {
                          nodeId: `${chapter.nodeId}-absorbed-${index}`,
                          title: rawAbsorbed,
                          pageStart: null,
                          pageEnd: null,
                          pageRange: null,
                        }
                      : rawAbsorbed;
                  const absPageRange =
                    absorbed.pageRange ||
                    formatOutlineNodePageRange({
                      pageStart: absorbed.pageStart ?? null,
                      pageEnd: absorbed.pageEnd ?? null,
                      pageNumber: null,
                    });
                  const absDisplayPages = resolveOutlineNodeDisplayPageRange({
                    pageStart: absorbed.pageStart ?? null,
                    pageEnd: absorbed.pageEnd ?? null,
                    pageNumber: null,
                    pageRange: absorbed.pageRange ?? null,
                  });
                  const tagLabel = absPageRange
                    ? `${absorbed.title} (${absPageRange})`
                    : absorbed.title;
                  return onJumpToPage && absDisplayPages ? (
                    <button
                      key={`${index}-${absorbed.nodeId}`}
                      type="button"
                      onClick={() => onJumpToPage(absDisplayPages.startPage, absorbed.nodeId)}
                      className="rounded-full border border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)] px-2 py-0.5 text-[11px] text-[var(--pq-accent)] transition hover:bg-[var(--pq-accent-bg-hover)]"
                    >
                      {tagLabel}
                    </button>
                  ) : (
                    <span
                      key={`${index}-${absorbed.nodeId}`}
                      className="rounded-full border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-2 py-0.5 text-[11px] text-[var(--pq-text-muted)]"
                    >
                      {tagLabel}
                    </span>
                  );
                })}
              </div>
            </div>
          ) : null}

          {(onJumpToPage && displayPages) || onAskAboutChapter || aiConfigured ? (
            <div className="flex flex-wrap items-center gap-2 pt-1">
              {onJumpToPage && displayPages ? (
                <Button
                  onClick={() => onJumpToPage(displayPages.startPage, chapter.nodeId)}
                  size="sm"
                  className="rounded-md font-medium text-[var(--pq-accent)]"
                >
                  {l(
                    `跳转第 ${displayPages.startPage} 页`,
                    `Jump to p. ${displayPages.startPage}`,
                  )}
                </Button>
              ) : null}
              {onAskAboutChapter ? (
                <Button
                  onClick={() => onAskAboutChapter(chapter)}
                  size="sm"
                  className="inline-flex items-center rounded-md font-medium text-[var(--pq-text-muted)]"
                >
                  <MessageSquarePlus className="h-3 w-3" />
                  <span>{l('围绕本章提问', 'Ask about chapter')}</span>
                </Button>
              ) : null}
              {hasHealthySummary ? (
                <Button
                  size="sm"
                  disabled={disabled || !aiConfigured}
                  onClick={() => onGenerateChapter(chapter.nodeId)}
                  className="inline-flex items-center rounded-md font-medium text-[var(--pq-text-muted)]"
                >
                  <Sparkles className="h-3 w-3" />
                  <span>{l('重新生成本章', 'Regenerate chapter')}</span>
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
