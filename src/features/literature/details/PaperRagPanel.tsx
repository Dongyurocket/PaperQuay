import { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Database, Loader2, X } from 'lucide-react';
import { useLocaleText } from '../../../i18n/uiLanguage';
import type { LiteraturePaper } from '../../../types/library';
import type { RagDocumentIndexStatus } from '../../../types/reader';
import { cancelActiveRagIndexing } from '../../../services/rag';
import {
  RAG_INDEX_STATUS_UPDATED_EVENT,
  type RagIndexStatusUpdatedDetail,
} from '../../../services/ragIndexStatus';
import {
  applyRagIndexProgressEvent,
  formatRagIndexProgressPercent,
  type LiveRagIndexProgressState,
} from '../../reader/chat/RagIndexProgressBanner';
import {
  classifyRagIndexError,
  ragIndexErrorHint,
  ragIndexErrorLabel,
} from '../../../services/ragIndexError';
import {
  buildRagActionItems,
  ragStatusDescription,
  ragStatusLabel,
  type RagPaperAction,
} from '../ragActions';
import type { LiteraturePaperRagStatus } from '../components/LiteraturePaperList';

interface Props {
  paper: LiteraturePaper;
  status: LiteraturePaperRagStatus;
  entries: RagDocumentIndexStatus[];
  ragIndexAvailable: boolean;
  indexing: boolean;
  busy: boolean;
  mineruParsed: boolean;
  onAction: (action: RagPaperAction) => void;
  onCancelIndex?: () => void;
}

function sourceLabel(sourceType: string, l: (zh: string, en: string) => string): string {
  if (sourceType === 'mineru-markdown') return 'MinerU Markdown';
  if (sourceType === 'pdf-text') return l('PDF 文本', 'PDF text');
  if (sourceType === 'note') return l('笔记', 'Note');
  return sourceType;
}

function sourceStatusLabel(status: string, l: (zh: string, en: string) => string): string {
  if (status === 'ready') return l('已索引', 'Indexed');
  if (status === 'pending') return l('待索引', 'Pending');
  if (status === 'failed') return l('失败', 'Failed');
  return status;
}

function formatTimestamp(value: number | null | undefined): string {
  if (!value) return '—';
  try {
    return new Date(value).toLocaleString();
  } catch {
    return '—';
  }
}

function shortenModelKey(value: string | null | undefined): string {
  if (!value) return '—';
  return value.length > 30 ? `${value.slice(0, 16)}…${value.slice(-10)}` : value;
}

function entryStatusBadgeClass(status: string): string {
  if (status === 'failed') {
    return 'border-[color-mix(in_srgb,var(--pq-danger)_28%,transparent)] bg-[var(--pq-error-bg)] text-[var(--pq-danger)]';
  }
  if (status === 'ready') {
    return 'border-[color-mix(in_srgb,var(--pq-success)_28%,transparent)] bg-[var(--pq-success-bg)] text-[var(--pq-success)]';
  }
  return 'border-[color-mix(in_srgb,var(--pq-warning)_28%,transparent)] bg-[var(--pq-warning-bg)] text-[var(--pq-warning)]';
}

function statusBadgeClass(status: LiteraturePaperRagStatus): string {
  if (status === 'failed') {
    return 'border-[color-mix(in_srgb,var(--pq-danger)_28%,transparent)] bg-[var(--pq-error-bg)] text-[var(--pq-danger)]';
  }
  if (status === 'stale' || status === 'pending') {
    return 'border-[color-mix(in_srgb,var(--pq-warning)_28%,transparent)] bg-[var(--pq-warning-bg)] text-[var(--pq-warning)]';
  }
  if (status === 'ready') {
    return 'border-[color-mix(in_srgb,var(--pq-accent)_28%,transparent)] bg-[var(--pq-accent-bg)] text-[var(--pq-accent)]';
  }
  return 'border-[var(--pq-border-strong)] bg-[var(--pq-surface-2)] text-[var(--pq-text-muted)]';
}

/** 详情页的本地知识库面板：成员开关、来源明细、错误与逐篇动作。 */
export default function PaperRagPanel({
  paper,
  status,
  entries,
  ragIndexAvailable,
  indexing,
  busy,
  mineruParsed,
  onAction,
  onCancelIndex,
}: Props) {
  const l = useLocaleText();
  const [liveProgress, setLiveProgress] = useState<LiveRagIndexProgressState | null>(null);

  useEffect(() => {
    setLiveProgress(null);
    const handleUpdated = (event: Event) => {
      const detail = (event as CustomEvent<RagIndexStatusUpdatedDetail>).detail;
      setLiveProgress((current) => applyRagIndexProgressEvent(current, detail, paper.id));
    };

    window.addEventListener(RAG_INDEX_STATUS_UPDATED_EVENT, handleUpdated);
    return () => {
      window.removeEventListener(RAG_INDEX_STATUS_UPDATED_EVENT, handleUpdated);
    };
  }, [paper.id]);

  const included = paper.ragEnabled !== false;
  const lexicalReadyEntry = entries.find(
    (entry) =>
      entry.status === 'pending' &&
      typeof entry.lexicalReadyAt === 'number' &&
      entry.lexicalReadyAt > 0,
  );
  const showLiveProgress = Boolean(liveProgress || indexing || lexicalReadyEntry);
  const progressIndexed = liveProgress?.indexedChunkCount ?? lexicalReadyEntry?.indexedChunkCount ?? 0;
  const progressTotal = liveProgress?.totalChunkCount ?? lexicalReadyEntry?.totalChunkCount ?? 0;
  const progressPercent = formatRagIndexProgressPercent(progressIndexed, progressTotal);
  const isLexicalReady = Boolean(
    liveProgress?.lexicalReadyAt ||
      liveProgress?.phase === 'lexical-ready' ||
      liveProgress?.phase === 'embedding' ||
      lexicalReadyEntry,
  );
  const handleCancelIndexing = () => {
    cancelActiveRagIndexing(paper.id);
    onCancelIndex?.();
    setLiveProgress(null);
  };
  const actionItems = buildRagActionItems({
    status,
    ragIndexAvailable,
    mineruParsed,
    indexing,
    busy,
  }, l).filter((item) => ['build', 'retry', 'update', 'rebuild', 'parse-mineru'].includes(item.action));
  const hasStoredIndex = entries.length > 0;
  const now = Date.now();
  const errors = entries.flatMap((entry) => {
    const coolingDown = typeof entry.cooldownUntil === 'number' && entry.cooldownUntil > now;
    const messages = [
      entry.lastError ? { kind: 'last' as const, message: entry.lastError } : null,
      entry.rebuildError ? { kind: 'rebuild' as const, message: entry.rebuildError } : null,
    ].filter(Boolean) as Array<{ kind: 'last' | 'rebuild'; message: string }>;
    return messages.length > 0 || coolingDown
      ? [{ entry, messages, coolingDown }]
      : [];
  });

  return (
    <details className="group rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-1)]" open>
      <summary className="flex cursor-pointer list-none flex-wrap items-center gap-2 p-2.5 text-sm font-semibold">
        <Database className="h-4 w-4 shrink-0 text-[var(--pq-accent)]" strokeWidth={1.9} />
        <span className="shrink-0 whitespace-nowrap">{l('本地知识库', 'Local knowledge base')}</span>
        <span className={`shrink-0 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-semibold ${statusBadgeClass(status)}`}>
          {ragStatusLabel(status, l)}
        </span>
        {indexing ? <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--pq-accent)]" /> : null}
        <span className="ml-auto shrink-0 whitespace-nowrap text-xs font-normal text-[var(--pq-text-muted)]">
          {included ? l('参与检索', 'Included') : l('不参与检索', 'Excluded')}
        </span>
      </summary>

      <div className="space-y-2.5 border-t border-[var(--pq-border-subtle)] p-2.5">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <p className="min-w-0 flex-1 text-xs text-[var(--pq-text-muted)]">{ragStatusDescription(status, l)}</p>
          <button
            type="button"
            role="switch"
            aria-checked={included}
            aria-label={l('参与本地知识库', 'Include in local knowledge base')}
            disabled={busy}
            onClick={() => onAction(included ? 'exclude' : 'include')}
            className={[
              'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition',
              included
                ? 'border-[var(--pq-accent)] bg-[var(--pq-accent)]'
                : 'border-[var(--pq-border-strong)] bg-[var(--pq-surface-3)]',
              busy ? 'cursor-not-allowed opacity-60' : 'cursor-pointer',
            ].join(' ')}
          >
            <span
              className={[
                'inline-block h-3.5 w-3.5 rounded-full bg-[var(--pq-surface-1)] shadow-sm transition-transform',
                included ? 'translate-x-[18px]' : 'translate-x-[3px]',
              ].join(' ')}
            />
          </button>
        </div>

        {showLiveProgress ? (
          <div
            role="status"
            aria-live="polite"
            data-rag-library-progress
            className="space-y-1.5 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border-subtle)] bg-[var(--pq-surface-2)] p-2.5 text-xs"
          >
            <div className="flex flex-wrap items-center gap-2">
              <Loader2
                className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--pq-accent)]"
                strokeWidth={1.9}
                aria-hidden="true"
              />
              <span className="min-w-0 flex-1 truncate font-medium text-[var(--pq-text)] tabular-nums">
                {progressTotal > 0
                  ? l(
                      `向量索引中 ${progressIndexed}/${progressTotal} 段`,
                      `Indexing vectors ${progressIndexed}/${progressTotal} chunks`,
                    )
                  : l('正在建立本地 RAG 索引…', 'Building local RAG index…')}
              </span>
              {isLexicalReady ? (
                <span
                  data-rag-lexical-ready-badge
                  className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-[color-mix(in_srgb,var(--pq-success)_28%,transparent)] bg-[var(--pq-success-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--pq-success)]"
                >
                  <CheckCircle2 className="h-3 w-3 shrink-0" strokeWidth={2} aria-hidden="true" />
                  <span>{l('关键词已就绪', 'Keyword search ready')}</span>
                </span>
              ) : null}
              {indexing || liveProgress ? (
                <button
                  type="button"
                  onClick={handleCancelIndexing}
                  aria-label={l('取消 RAG 索引', 'Cancel RAG indexing')}
                  className="pq-button !h-7 inline-flex shrink-0 items-center gap-1 px-2 text-[11px] text-[var(--pq-text-muted)] hover:bg-[var(--pq-error-bg)] hover:text-[var(--pq-danger)]"
                >
                  <X className="h-3 w-3 shrink-0" strokeWidth={2} aria-hidden="true" />
                  <span>{l('取消', 'Cancel')}</span>
                </button>
              ) : null}
            </div>
            {progressTotal > 0 ? (
              <div
                className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--pq-surface-3)]"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={progressTotal}
                aria-valuenow={Math.min(progressTotal, progressIndexed)}
                aria-label={l('本地 RAG 索引进度', 'Local RAG indexing progress')}
              >
                <div
                  className="h-full rounded-full bg-[var(--pq-accent)] transition-all duration-150"
                  style={{ width: `${progressPercent ?? 0}%` }}
                />
              </div>
            ) : null}
          </div>
        ) : null}

        {entries.length > 0 ? (
          <div data-rag-source-list className="space-y-2">
            {entries.map((entry) => (
              <div
                key={`${entry.documentKey}:${entry.sourceType}`}
                data-rag-source-card={entry.sourceType}
                className="rounded-[var(--pq-radius-sm)] border border-[var(--pq-border-subtle)] bg-[var(--pq-surface-2)] p-2.5 text-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="min-w-0 truncate font-medium text-[var(--pq-text)]">
                    {sourceLabel(entry.sourceType, l)}
                  </span>
                  <span
                    data-rag-entry-status={entry.status}
                    className={`shrink-0 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-medium leading-tight ${entryStatusBadgeClass(entry.status)}`}
                  >
                    {sourceStatusLabel(entry.status, l)}
                  </span>
                </div>
                <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1.5 text-[11px]">
                  <div className="min-w-0">
                    <dt className="text-[var(--pq-text-faint)]">{l('分块', 'Chunks')}</dt>
                    <dd className="mt-0.5 font-medium tabular-nums text-[var(--pq-text)]">
                      {entry.indexedChunkCount}/{entry.totalChunkCount}
                    </dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-[var(--pq-text-faint)]">{l('索引时间', 'Indexed at')}</dt>
                    <dd
                      className="mt-0.5 truncate tabular-nums text-[var(--pq-text-muted)]"
                      title={formatTimestamp(entry.indexedAt)}
                    >
                      {formatTimestamp(entry.indexedAt)}
                    </dd>
                  </div>
                  {entry.embeddingModelKey ? (
                    <div className="min-w-0">
                      <dt className="text-[var(--pq-text-faint)]">{l('模型', 'Model')}</dt>
                      <dd
                        className="mt-0.5 truncate text-[var(--pq-text-muted)]"
                        title={entry.embeddingModelKey}
                      >
                        {shortenModelKey(entry.embeddingModelKey)}
                      </dd>
                    </div>
                  ) : null}
                  {entry.extractorVersion ? (
                    <div className="min-w-0">
                      <dt className="text-[var(--pq-text-faint)]">{l('抽取器', 'Extractor')}</dt>
                      <dd
                        className="mt-0.5 truncate font-mono text-[var(--pq-text-muted)]"
                        title={entry.extractorVersion}
                      >
                        {entry.extractorVersion}
                      </dd>
                    </div>
                  ) : null}
                </dl>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-xs text-[var(--pq-text-muted)]">
            {l('还没有索引记录。', 'No index records yet.')}
          </p>
        )}

        {errors.length > 0 ? (
          <div className="space-y-1 rounded-[var(--pq-radius-sm)] border border-[color-mix(in_srgb,var(--pq-danger)_24%,transparent)] bg-[var(--pq-error-bg)] p-2 text-xs text-[var(--pq-danger)]">
            {errors.map(({ entry, messages, coolingDown }) => {
              const info = classifyRagIndexError(messages[0]?.message);
              const hint = ragIndexErrorHint(info.kind, l);
              return (
                <div key={`${entry.documentKey}:${entry.sourceType}:error`} className="space-y-0.5">
                  <div className="flex items-center gap-1 font-medium">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    <span>{sourceLabel(entry.sourceType, l)}</span>
                    <span className="opacity-80">· {ragIndexErrorLabel(info.kind, l)}</span>
                  </div>
                  {messages.map(({ kind, message }) => (
                    <div key={kind} className="break-words opacity-90">
                      {kind === 'rebuild' ? l('重建失败：', 'Rebuild failed: ') : null}
                      {message}
                    </div>
                  ))}
                  {hint ? <div className="opacity-80">{hint}</div> : null}
                  {coolingDown ? (
                    <div className="opacity-80">
                      {l('冷却到 ', 'Cooling down until ')}
                      {formatTimestamp(entry.cooldownUntil)}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : null}

        {actionItems.length > 0 || hasStoredIndex ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {actionItems.map((item) => (
              <button
                key={item.id}
                type="button"
                className="pq-button !h-8 px-2.5 text-xs"
                disabled={item.disabled}
                title={item.hint}
                onClick={() => onAction(item.action)}
              >
                {item.label}
              </button>
            ))}
            {hasStoredIndex ? (
              <button
                type="button"
                data-rag-clear-index
                className="pq-button !h-8 border-[color-mix(in_srgb,var(--pq-danger)_32%,transparent)] px-2.5 text-xs text-[var(--pq-danger)] hover:border-[color-mix(in_srgb,var(--pq-danger)_48%,transparent)] hover:bg-[var(--pq-error-bg)] disabled:cursor-not-allowed disabled:opacity-50"
                disabled={indexing || busy}
                onClick={() => onAction('clear-index')}
              >
                {l('清除索引', 'Clear index')}
              </button>
            ) : null}
            {actionItems.length > 0 && !ragIndexAvailable ? (
              <span className="text-[11px] text-[var(--pq-text-muted)]">
                {l('请先在设置中启用本地 RAG 并配置 Embedding。', 'Enable local RAG and configure embedding in settings first.')}
              </span>
            ) : null}
          </div>
        ) : null}

        <p className="text-[11px] leading-relaxed text-[var(--pq-text-faint)]">
          {l(
            '移出知识库仅暂停参与检索并保留已有索引，重新加入即恢复；如需释放空间，可点击“清除索引”手动删除（不影响 PDF、解析结果和笔记）。PDF 文本来源会在打开文献或重建全部来源时更新。',
            'Excluding only pauses retrieval and keeps this paper’s existing index, which restores immediately on re-include. Use "Clear index" to manually delete the index and free space without affecting its PDF, parsed text, or notes. The PDF-text source refreshes when the paper is opened or all sources are rebuilt.',
          )}
        </p>
      </div>
    </details>
  );
}
