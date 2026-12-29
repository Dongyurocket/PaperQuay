import { useState } from 'react';
import { CheckCircle2, ChevronDown, ChevronRight, Loader2, Search, XCircle } from 'lucide-react';
import type {
  DocumentChatCitation,
  QaRetrievalMode,
  QaRetrievalStep,
  QaRetrievalTrace,
} from '../../../types/reader';
import type { ReaderChatLocaleText } from './chatHelpers';

const toolNames: Record<string, [string, string]> = {
  search_evidence: ['搜索论文证据', 'Search paper evidence'],
  get_paper_outline: ['查看论文目录', 'Read paper outline'],
  list_scope_papers: ['列出范围内文献', 'List papers in scope'],
  read_paper_pages: ['阅读原文页', 'Read paper pages'],
  read_section: ['阅读章节', 'Read section'],
  list_paper_figures_and_tables: ['浏览图表', 'Browse figures and tables'],
  read_paper_figure: ['查看图表内容', 'Read figure or table'],
  lookup_references: ['查找参考文献', 'Find references'],
  expand_chunk_context: ['查看引用上下文', 'Read surrounding passages'],
  search_notes_and_annotations: ['搜索笔记与批注', 'Search notes and annotations'],
  get_paper_graph_neighbors: ['查找关联文献', 'Find related papers'],
};

function toolLabel(tool: string, l: ReaderChatLocaleText) {
  const name = Object.prototype.hasOwnProperty.call(toolNames, tool) ? toolNames[tool] : undefined;
  return name ? l(...name) : l('检索文献', 'Retrieve evidence');
}

function describeArguments(preview: QaRetrievalStep['argsPreview'], l: ReaderChatLocaleText) {
  if (!preview) return '';
  let args = preview;
  if (typeof preview.text === 'string') {
    try {
      const parsed = JSON.parse(preview.text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '';
      args = parsed;
    } catch { return ''; } // Older traces can contain a truncated JSON preview.
  }
  const details: string[] = [];
  const query = args.query ?? args.keyword;
  if (typeof query === 'string' && query.trim()) details.push(l(`关键词「${query}」`, `Keywords “${query}”`));
  const firstPage = args.pageStart ?? args.pageNumber;
  if (typeof firstPage === 'number') {
    const range = typeof args.pageEnd === 'number' && args.pageEnd !== firstPage ? `${firstPage}–${args.pageEnd}` : String(firstPage);
    details.push(l(`第 ${range} 页`, `Page ${range}`));
  }
  if (typeof args.citationId === 'string') details.push(l(`引用 ${args.citationId}`, `Source ${args.citationId}`));
  if (typeof args.limit === 'number') details.push(l(`最多 ${args.limit} 条`, `Up to ${args.limit} results`));
  return details.join(' · ');
}

export interface RetrievalTraceBlockProps {
  mode: QaRetrievalMode;
  round: number;
  maxRounds: number;
  steps: QaRetrievalStep[];
  citations: DocumentChatCitation[];
  trace: QaRetrievalTrace | null;
  loading: boolean;
  l: ReaderChatLocaleText;
}

export function RetrievalTraceBlock({
  mode,
  round,
  maxRounds,
  steps,
  citations,
  trace,
  loading,
  l,
}: RetrievalTraceBlockProps) {
  const [expanded, setExpanded] = useState(false);
  const activeStep = steps.find((step) => step.status === 'running') ?? steps[steps.length - 1];
  const chapterProgress = trace?.chapterProgress ?? [];
  const hasChapterProgress = chapterProgress.length > 0;
  const doneChapters = chapterProgress.filter((item) => item.status === 'done').length;
  const totalChapters = trace?.chapterCount ?? chapterProgress[0]?.totalChapters ?? chapterProgress.length;
  if (mode !== 'adaptive' && !trace && !loading) return null;
  const title = trace?.fallbackReason
    ? trace.fallbackReason === 'tools-unsupported'
      ? l('模型不支持工具调用，已自动回退单轮检索', 'Model does not support tool calling; fell back to single-round retrieval')
      : l('已自动回退单轮检索', 'Fell back to single-round retrieval')
    : hasChapterProgress
      ? loading
        ? l(
            `长文档分章综合 · 已完成 ${doneChapters}/${totalChapters} 章`,
            `Long-doc chapter synthesis · ${doneChapters}/${totalChapters} chapters done`,
          )
        : l(
            `长文档分章综合 · ${totalChapters} 章 · ${trace?.totalEvidenceCount ?? citations.length} 条证据`,
            `Long-doc chapter synthesis · ${totalChapters} chapters · ${trace?.totalEvidenceCount ?? citations.length} evidence`,
          )
      : loading
        ? l(
            `正在多轮检索 · 第 ${round || 1}/${maxRounds || 4} 轮${activeStep ? ` · ${toolLabel(activeStep.tool, l)}` : ''} · 已收集 ${citations.length} 条证据`,
            `Adaptive retrieving · Round ${round || 1}/${maxRounds || 4}${activeStep ? ` · ${toolLabel(activeStep.tool, l)}` : ''} · ${citations.length} evidence collected`,
          )
        : l(
            `智能多轮检索 · ${trace?.roundsUsed ?? round} 轮 · ${trace?.toolCallCount ?? steps.length} 次调用 · ${trace?.totalEvidenceCount ?? citations.length} 条证据 · ${((trace?.totalDurationMs ?? 0) / 1000).toFixed(1)}s`,
            `Adaptive retrieval · ${trace?.roundsUsed ?? round} rounds · ${trace?.toolCallCount ?? steps.length} calls · ${trace?.totalEvidenceCount ?? citations.length} evidence · ${((trace?.totalDurationMs ?? 0) / 1000).toFixed(1)}s`,
          );

  return (
    <div className="mb-3 overflow-hidden rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-2)]">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs font-medium text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]"
      >
        {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--pq-accent)]" /> : <Search className="h-3.5 w-3.5 text-[var(--pq-accent)]" />}
        <span className="min-w-0 flex-1 truncate">{title}</span>
        {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
      </button>
      {expanded ? (
        <div className="space-y-2 border-t border-[var(--pq-border-soft)] px-3 py-2.5 text-[11px] text-[var(--pq-text-muted)]">
          {hasChapterProgress ? (
            <div data-testid="synthesis-chapter-progress-list" className="space-y-1.5">
              {chapterProgress.map((chapter) => (
                <div
                  key={`${chapter.chapterIndex}:${chapter.nodeId}`}
                  className="flex items-center justify-between gap-2 rounded-lg border border-[var(--pq-border-soft)] bg-[var(--pq-surface-1)] px-2 py-1.5"
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    {chapter.status === 'done' ? (
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--pq-success)]" />
                    ) : chapter.status === 'failed' ? (
                      <XCircle className="h-3.5 w-3.5 shrink-0 text-[var(--pq-danger)]" />
                    ) : (
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--pq-accent)]" />
                    )}
                    <span className="truncate font-medium text-[var(--pq-text)]">
                      {l(`第 ${chapter.chapterIndex}/${chapter.totalChapters} 章`, `Ch. ${chapter.chapterIndex}/${chapter.totalChapters}`)} · {chapter.chapterTitle}
                    </span>
                  </div>
                  <span className="shrink-0 tabular-nums text-[var(--pq-text-faint)]">
                    {chapter.status === 'done'
                      ? l(`${chapter.claimCount} 条要点`, `${chapter.claimCount} claims`)
                      : chapter.status === 'failed'
                        ? l('失败', 'Failed')
                        : l('分析中…', 'Analyzing…')}
                  </span>
                </div>
              ))}
            </div>
          ) : null}
          {steps.map((step) => (
            <div key={`${step.round}:${step.id}`} className="rounded-lg border border-[var(--pq-border-soft)] bg-[var(--pq-surface-1)] px-2 py-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-[var(--pq-text)]">{l(`第 ${step.round} 轮`, `Round ${step.round}`)} · {toolLabel(step.tool, l)}</span>
                <span>{l(`${step.hitCount} 条命中`, `${step.hitCount} hits`)} · {step.durationMs}ms</span>
              </div>
              {step.argsPreview ? <div className="mt-1 truncate">{describeArguments(step.argsPreview, l)}</div> : null}
              {step.newCitationIds.length > 0 ? (
                <div className="mt-1 flex flex-wrap gap-1">
                  {step.newCitationIds.map((id) => <span key={id} className="rounded-full bg-[var(--pq-accent-soft)] px-1.5 py-0.5 text-[var(--pq-accent)]">[{id}]</span>)}
                </div>
              ) : null}
            </div>
          ))}
          {trace?.roundNotes?.map((note) => (
            <div key={`note:${note.round}`} className="rounded-lg bg-[var(--pq-surface-1)] px-2 py-1.5">
              <span className="font-medium text-[var(--pq-text)]">{l(`第 ${note.round} 轮`, `Round ${note.round}`)} · {l('临时草稿', 'Draft note')}</span>
              <div className="mt-1 whitespace-pre-wrap">{note.text}</div>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
