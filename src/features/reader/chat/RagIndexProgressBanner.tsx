import { Button } from '../../../ui/button';
import { useEffect, useState } from 'react';
import { CheckCircle2, Loader2, X } from 'lucide-react';
import { cancelActiveRagIndexing } from '../../../services/rag';
import {
  RAG_INDEX_STATUS_UPDATED_EVENT,
  type RagIndexProgressPhase,
  type RagIndexStatusUpdatedDetail,
} from '../../../services/ragIndexStatus';

export interface LiveRagIndexProgressState {
  documentKey: string;
  title: string;
  sourceType: string;
  phase: RagIndexProgressPhase;
  lexicalReadyAt: number | null;
  indexedChunkCount: number;
  totalChunkCount: number;
  reusedChunkCount: number;
}

export function normalizeRagProgressDocumentKey(documentKey: string | null | undefined): string {
  return typeof documentKey === 'string'
    ? documentKey.trim().replace(/^native-library:/, '')
    : '';
}

export function applyRagIndexProgressEvent(
  current: LiveRagIndexProgressState | null,
  detail: RagIndexStatusUpdatedDetail | null | undefined,
  filterDocumentKey?: string,
): LiveRagIndexProgressState | null {
  if (!detail?.documentKey) {
    return current;
  }

  const incomingKey = normalizeRagProgressDocumentKey(detail.documentKey);
  if (!incomingKey) {
    return current;
  }

  if (filterDocumentKey) {
    const expectedKey = normalizeRagProgressDocumentKey(filterDocumentKey);
    if (expectedKey && incomingKey !== expectedKey) {
      return current;
    }
  }

  if (detail.status === 'ready' || detail.status === 'failed' || detail.status === 'excluded') {
    if (!current || normalizeRagProgressDocumentKey(current.documentKey) === incomingKey) {
      return null;
    }
    return current;
  }

  if (detail.status !== 'pending') {
    return current;
  }

  const sameDoc = current && normalizeRagProgressDocumentKey(current.documentKey) === incomingKey;
  const totalChunkCount =
    typeof detail.totalChunkCount === 'number' && detail.totalChunkCount >= 0
      ? detail.totalChunkCount
      : (sameDoc ? current.totalChunkCount : 0);
  const indexedChunkCount =
    typeof detail.indexedChunkCount === 'number' && detail.indexedChunkCount >= 0
      ? detail.indexedChunkCount
      : (sameDoc ? current.indexedChunkCount : 0);
  const lexicalReadyAt =
    typeof detail.lexicalReadyAt === 'number' && detail.lexicalReadyAt > 0
      ? detail.lexicalReadyAt
      : (sameDoc ? current.lexicalReadyAt : null);
  const reusedChunkCount =
    typeof detail.reusedChunkCount === 'number' && detail.reusedChunkCount >= 0
      ? detail.reusedChunkCount
      : (sameDoc ? current.reusedChunkCount : 0);

  return {
    documentKey: detail.documentKey,
    title: detail.title?.trim() || (sameDoc ? current.title : detail.documentKey),
    sourceType: detail.sourceType?.trim() || (sameDoc ? current.sourceType : ''),
    phase: detail.phase ?? (lexicalReadyAt ? 'lexical-ready' : 'embedding'),
    lexicalReadyAt,
    indexedChunkCount,
    totalChunkCount,
    reusedChunkCount,
  };
}

export function formatRagIndexProgressPercent(
  indexedChunkCount: number,
  totalChunkCount: number,
): number | null {
  if (!Number.isFinite(totalChunkCount) || totalChunkCount <= 0) {
    return null;
  }
  const safeIndexed = Math.max(0, Math.min(totalChunkCount, Math.round(indexedChunkCount)));
  return Math.min(100, Math.round((safeIndexed / totalChunkCount) * 100));
}

export interface RagIndexProgressBannerProps {
  l: (zh: string, en: string) => string;
  documentKey?: string;
  onCancel?: (documentKey: string) => void;
}

export function RagIndexProgressBanner({
  l,
  documentKey,
  onCancel,
}: RagIndexProgressBannerProps) {
  const [progress, setProgress] = useState<LiveRagIndexProgressState | null>(null);

  useEffect(() => {
    const handleUpdated = (event: Event) => {
      const detail = (event as CustomEvent<RagIndexStatusUpdatedDetail>).detail;
      setProgress((current) => applyRagIndexProgressEvent(current, detail, documentKey));
    };

    window.addEventListener(RAG_INDEX_STATUS_UPDATED_EVENT, handleUpdated);
    return () => {
      window.removeEventListener(RAG_INDEX_STATUS_UPDATED_EVENT, handleUpdated);
    };
  }, [documentKey]);

  if (!progress) {
    return null;
  }

  const percent = formatRagIndexProgressPercent(
    progress.indexedChunkCount,
    progress.totalChunkCount,
  );
  const lexicalReady = Boolean(
    progress.lexicalReadyAt || progress.phase === 'lexical-ready' || progress.phase === 'embedding',
  );

  const handleCancel = () => {
    cancelActiveRagIndexing(progress.documentKey);
    onCancel?.(progress.documentKey);
    setProgress(null);
  };

  return (
    <div
      role={documentKey ? 'region' : 'status'}
      aria-label={l('文献索引进度', 'Paper indexing progress')}
      aria-live={documentKey ? 'off' : 'polite'}
      data-rag-progress-banner
      className="mb-2 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2 text-xs text-[var(--pq-text)]"
    >
      <div className="flex flex-wrap items-center gap-2">
        <Loader2
          className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--pq-accent)]"
          strokeWidth={1.9}
          aria-hidden="true"
        />
        <span
          className="min-w-0 flex-1 truncate font-medium text-[var(--pq-text)]"
          title={!documentKey && progress.title ? progress.title : undefined}
        >
          {progress.totalChunkCount > 0
            ? l(
                `正在建立向量索引：${progress.indexedChunkCount}/${progress.totalChunkCount} 段`,
                `Indexing vectors: ${progress.indexedChunkCount}/${progress.totalChunkCount} chunks`,
              )
            : l('正在建立本地 RAG 索引…', 'Building local RAG index…')}
          {!documentKey && progress.title ? (
            <span className="ml-1.5 font-normal text-[var(--pq-text-muted)]">
              · {progress.title}
            </span>
          ) : null}
        </span>
        {lexicalReady ? (
          <span
            data-rag-lexical-ready-badge
            className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-[color-mix(in_srgb,var(--pq-success)_28%,transparent)] bg-[var(--pq-success-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--pq-success)]"
          >
            <CheckCircle2 className="h-3 w-3 shrink-0" strokeWidth={2} aria-hidden="true" />
            <span>{l('关键词已就绪', 'Keyword search ready')}</span>
          </span>
        ) : null}
        <Button
          onClick={handleCancel}
          aria-label={l('取消 RAG 索引', 'Cancel RAG indexing')}
          title={l('取消 RAG 索引', 'Cancel RAG indexing')}
          size="sm" className="inline-flex shrink-0 items-center text-[var(--pq-text-muted)] hover:bg-[var(--pq-error-bg)] hover:text-[var(--pq-danger)]"
        >
          <X className="h-3 w-3 shrink-0" strokeWidth={2} aria-hidden="true" />
          <span>{l('取消', 'Cancel')}</span>
        </Button>
      </div>
      {progress.totalChunkCount > 0 ? (
        <div
          className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-[var(--pq-surface-3)]"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={progress.totalChunkCount}
          aria-valuenow={Math.min(progress.totalChunkCount, progress.indexedChunkCount)}
          aria-label={l('本地 RAG 索引进度', 'Local RAG indexing progress')}
        >
          <div
            className="h-full rounded-full bg-[var(--pq-accent)] transition-all duration-150"
            style={{ width: `${percent ?? 0}%` }}
          />
        </div>
      ) : null}
    </div>
  );
}
