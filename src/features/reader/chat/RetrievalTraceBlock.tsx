import { useState } from 'react';
import { ChevronDown, ChevronRight, Loader2, Search } from 'lucide-react';
import type {
  DocumentChatCitation,
  QaRetrievalMode,
  QaRetrievalStep,
  QaRetrievalTrace,
} from '../../../types/reader';
import type { ReaderChatLocaleText } from './chatHelpers';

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
  if (mode !== 'adaptive' && !trace && !loading) return null;
  const title = trace?.fallbackReason
    ? trace.fallbackReason === 'tools-unsupported'
      ? l('模型不支持工具调用，已自动回退单轮检索', 'Model does not support tool calling; fell back to single-round retrieval')
      : l('已自动回退单轮检索', 'Fell back to single-round retrieval')
    : loading
      ? l(
          `正在多轮检索 · 第 ${round || 1}/${maxRounds || 4} 轮${activeStep ? ` · ${activeStep.tool}` : ''} · 已收集 ${citations.length} 条证据`,
          `Adaptive retrieving · Round ${round || 1}/${maxRounds || 4}${activeStep ? ` · ${activeStep.tool}` : ''} · ${citations.length} evidence collected`,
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
          {steps.map((step) => (
            <div key={`${step.round}:${step.id}`} className="rounded-lg border border-[var(--pq-border-soft)] bg-[var(--pq-surface-1)] px-2 py-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-[var(--pq-text)]">R{step.round} · {step.tool}</span>
                <span>{l(`${step.hitCount} 条命中`, `${step.hitCount} hits`)} · {step.durationMs}ms</span>
              </div>
              {step.argsPreview ? <div className="mt-1 truncate">{JSON.stringify(step.argsPreview)}</div> : null}
              {step.newCitationIds.length > 0 ? (
                <div className="mt-1 flex flex-wrap gap-1">
                  {step.newCitationIds.map((id) => <span key={id} className="rounded-full bg-[var(--pq-accent-soft)] px-1.5 py-0.5 text-[var(--pq-accent)]">[{id}]</span>)}
                </div>
              ) : null}
            </div>
          ))}
          {trace?.roundNotes?.map((note) => (
            <div key={`note:${note.round}`} className="rounded-lg bg-[var(--pq-surface-1)] px-2 py-1.5">
              <span className="font-medium text-[var(--pq-text)]">R{note.round} · {l('临时草稿', 'Draft note')}</span>
              <div className="mt-1 whitespace-pre-wrap">{note.text}</div>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
