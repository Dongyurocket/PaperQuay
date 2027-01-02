import {
  ChevronDown,
  ChevronRight,
  Loader2,
  Play,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import { Button } from '../../../ui/button';
import {
  OVERVIEW_CONCURRENCY_DEFAULT,
  normalizeOverviewConcurrency,
} from '../../../shared/appSettingsContract.cjs';
import type { RagOverviewEstimateV2 } from '../../../services/desktop';
import type {
  RagLongDocType,
  RagOverviewGranularity,
  RagOverviewPlannedChapter,
} from '../../../types/reader';
import { cn } from '../../../utils/cn';
import { formatOutlineNodePageRange } from '../longDocQaHelpers';
import { getOverviewUnavailableMessage } from '../overviewErrorHelpers';

const GRANULARITY_OPTIONS: ReadonlyArray<{
  value: RagOverviewGranularity;
  zh: string;
  en: string;
}> = [
  { value: 'compact', zh: '精简', en: 'Compact' },
  { value: 'standard', zh: '标准', en: 'Standard' },
  { value: 'detailed', zh: '详尽', en: 'Detailed' },
];

export interface LongDocConfirmCardProps {
  estimate: RagOverviewEstimateV2;
  docType: RagLongDocType;
  granularity: RagOverviewGranularity;
  selectedConcurrency: number;
  concurrencyOptions: number[];
  selectedLowReasoning: boolean;
  aiConfigured: boolean;
  estimating: boolean;
  generating: boolean;
  refreshingStructure: boolean;
  documentKey: string;
  estimateUnavailable: boolean;
  unavailableReason: string | null;
  hasPersistedOverview: boolean;
  hasMainChapterTree: boolean;
  plannedChapters: RagOverviewPlannedChapter[];
  plannedChaptersExpanded: boolean;
  onTogglePlannedChapters: () => void;
  onGranularityChange: (next: RagOverviewGranularity) => void;
  onConcurrencyChange: (next: number) => void;
  onLowReasoningChange: (next: boolean) => void;
  onRefreshStructure: () => void;
  onRequestAiCalibrate: () => void;
  onConfirm: () => void;
  onForceRegenerate: () => void;
  onReestimate: () => void;
  onCancel: () => void;
  formatTokenCount: (count: number | undefined) => string;
  l: (zh: string, en: string) => string;
}

export function LongDocConfirmCard({
  estimate,
  granularity,
  selectedConcurrency,
  concurrencyOptions,
  selectedLowReasoning,
  aiConfigured,
  estimating,
  generating,
  refreshingStructure,
  documentKey,
  estimateUnavailable,
  unavailableReason,
  hasPersistedOverview,
  hasMainChapterTree,
  plannedChapters,
  plannedChaptersExpanded,
  onTogglePlannedChapters,
  onGranularityChange,
  onConcurrencyChange,
  onLowReasoningChange,
  onRefreshStructure,
  onRequestAiCalibrate,
  onConfirm,
  onForceRegenerate,
  onReestimate,
  onCancel,
  formatTokenCount,
  l,
}: LongDocConfirmCardProps) {
  const filteredContentCount = Math.max(0, Number(estimate.filteredContentCount) || 0);
  const filteredNoiseCount = Math.max(
    0,
    Number(estimate.filteredNoiseCount ?? estimate.excludedNoiseNodeCount) || 0,
  );
  const showFilteredBadge =
    estimate.excluded !== true &&
    ((granularity !== 'detailed' && filteredContentCount > 0) || filteredNoiseCount > 0);

  const hasV2Counts =
    typeof estimate.topLevelChapterCount === 'number' ||
    typeof estimate.totalSynthesisTasks === 'number';
  const topLevelChapters = estimate.topLevelChapterCount ?? estimate.chapterCount;
  const totalTasks = estimate.totalSynthesisTasks ?? estimate.totalNodes;
  const leafUnits = estimate.leafUnitCount ?? estimate.leafCount;
  const chapterRollups =
    estimate.chapterRollupCount ?? Math.max(0, totalTasks - leafUnits);
  const rollupFromCached = Math.max(0, Number(estimate.rollupFromCachedCount) || 0);

  const hasTokenRange =
    typeof estimate.estimatedOutputTokensLow === 'number' &&
    typeof estimate.estimatedOutputTokensHigh === 'number' &&
    estimate.estimatedOutputTokensHigh > estimate.estimatedOutputTokensLow;
  const lowTotalTokens = hasTokenRange
    ? Math.max(0, Number(estimate.estimatedInputTokens) || 0) +
      Math.max(0, Number(estimate.estimatedOutputTokensLow) || 0)
    : estimate.estimatedTotalTokens;
  const highTotalTokens = hasTokenRange
    ? Math.max(0, Number(estimate.estimatedInputTokens) || 0) +
      Math.max(0, Number(estimate.estimatedOutputTokensHigh) || 0)
    : estimate.estimatedTotalTokens;

  return (
    <div
      data-testid="long-doc-overview-confirm-card"
      role="region"
      aria-label={l('生成开销确认', 'Overview cost confirmation')}
      className="space-y-3 rounded-xl border border-[var(--pq-accent-border)] bg-[var(--pq-surface-2)] p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-semibold text-[var(--pq-text)]">
          {l('生成前费用与规模确认', 'Confirm Scope & Estimated Cost')}
        </span>

        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            data-testid="long-doc-refresh-structure-btn"
            size="sm"
            disabled={generating || estimating || refreshingStructure || !documentKey}
            onClick={onRefreshStructure}
            className="inline-flex items-center rounded-lg font-medium text-[var(--pq-text-muted)] disabled:opacity-50"
          >
            {refreshingStructure ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" />
            )}
            <span>
              {l('刷新章节划分（零 Embedding）', 'Refresh Chapter Structure (Zero Embedding)')}
            </span>
          </Button>
          <Button
            data-testid="long-doc-ai-calibrate-structure-btn"
            size="sm"
            disabled={!aiConfigured || generating || estimating || refreshingStructure || !documentKey}
            onClick={onRequestAiCalibrate}
            className="inline-flex items-center rounded-lg font-medium text-[var(--pq-accent)] disabled:opacity-50"
          >
            <Sparkles className="h-3.5 w-3.5" />
            <span>{l('AI 校准目录', 'AI Calibrate TOC')}</span>
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] text-[var(--pq-text-muted)]">
            {l('章节粒度', 'Granularity')}
          </span>
          <div
            data-testid="long-doc-granularity-select"
            role="radiogroup"
            aria-label={l('章节划分粒度', 'Chapter granularity')}
            className="inline-flex items-center gap-0.5 rounded-lg border border-[var(--pq-border)] bg-[var(--pq-surface-1)] p-0.5"
          >
            {GRANULARITY_OPTIONS.map((option) => {
              const checked = granularity === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={checked}
                  data-testid={`long-doc-granularity-${option.value}`}
                  disabled={generating || refreshingStructure}
                  onClick={() => onGranularityChange(option.value)}
                  className={cn(
                    'rounded-md px-2 py-0.5 text-[11px] font-medium transition disabled:opacity-50',
                    checked
                      ? 'bg-[var(--pq-accent-soft)] text-[var(--pq-accent)]'
                      : 'text-[var(--pq-text-muted)] hover:text-[var(--pq-text)]',
                  )}
                >
                  {l(option.zh, option.en)}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {estimateUnavailable ? (
        <div
          role="status"
          data-testid="long-doc-overview-unavailable-notice"
          className="rounded-lg bg-[var(--pq-warning-bg)] px-2.5 py-2 text-xs leading-5 text-[var(--pq-warning)]"
        >
          {getOverviewUnavailableMessage(
            unavailableReason,
            filteredNoiseCount,
            l,
          )}
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-2 text-[11px] sm:grid-cols-4">
          <div className="rounded-lg border border-[var(--pq-border-soft)] bg-[var(--pq-surface-1)] p-2">
            <div className="text-[var(--pq-text-faint)]">
              {hasV2Counts
                ? l('顶层章节 / 汇总任务', 'Top Chapters / Tasks')
                : l('顶层章节 / 小节单元', 'Chapters / Sections')}
            </div>
            <div className="mt-0.5 text-xs font-semibold tabular-nums text-[var(--pq-text)]">
              {hasV2Counts
                ? `${topLevelChapters} / ${totalTasks}`
                : `${estimate.chapterCount} / ${estimate.leafCount}`}
            </div>
            {hasV2Counts ? (
              <div className="mt-0.5 text-[11px] tabular-nums text-[var(--pq-text-faint)]">
                {l(
                  `${leafUnits} 单元 + ${chapterRollups} 章汇总`,
                  `${leafUnits} units + ${chapterRollups} rollups`,
                )}
              </div>
            ) : null}
          </div>

          <div className="rounded-lg border border-[var(--pq-border-soft)] bg-[var(--pq-surface-1)] p-2">
            <div className="text-[var(--pq-text-faint)]">
              {l('待生成 / 可复用', 'Pending / Reusable')}
            </div>
            <div className="mt-0.5 text-xs font-semibold tabular-nums text-[var(--pq-text)]">
              {estimate.pendingNodeCount} / {estimate.completedNodeCount}
            </div>
            {rollupFromCached > 0 ? (
              <div className="mt-0.5 text-[11px] tabular-nums text-[var(--pq-success)]">
                {l(
                  `含 ${rollupFromCached} 项缓存压缩归并`,
                  `incl. ${rollupFromCached} cached rollups`,
                )}
              </div>
            ) : null}
          </div>

          <div className="rounded-lg border border-[var(--pq-border-soft)] bg-[var(--pq-surface-1)] p-2">
            <div className="text-[var(--pq-text-faint)]">
              {l('预估总 Token', 'Est. Tokens')}
            </div>
            <div className="mt-0.5 text-xs font-semibold tabular-nums text-[var(--pq-accent)]">
              {hasTokenRange
                ? `~${formatTokenCount(lowTotalTokens)}–${formatTokenCount(highTotalTokens)}`
                : `~${formatTokenCount(estimate.estimatedTotalTokens)}`}
            </div>
          </div>

          <div className="rounded-lg border border-[var(--pq-border-soft)] bg-[var(--pq-surface-1)] p-2">
            <div className="text-[var(--pq-text-faint)]">
              {l('预估调用次数', 'Est. Calls')}
            </div>
            <div className="mt-0.5 text-xs font-semibold tabular-nums text-[var(--pq-text)]">
              {estimate.estimatedCalls}
            </div>
          </div>
        </div>
      )}

      {estimate.truncated === true ? (
        <div
          data-testid="long-doc-overview-truncated-notice"
          className="rounded-lg bg-[var(--pq-info-bg)] px-2.5 py-1.5 text-[11px] leading-4 text-[var(--pq-info)]"
        >
          {l(
            '目录大纲节点已达 5,000 上限，当前费用与章节预估仅覆盖已纳入节点。',
            'Outline nodes reached the 5,000 cap; cost and chapter estimates cover only included nodes.',
          )}
        </div>
      ) : null}

      {showFilteredBadge ? (
        <div
          data-testid="long-doc-overview-filtered-badge"
          className="rounded-lg border border-[var(--pq-border-soft)] bg-[var(--pq-surface-1)] px-2.5 py-1.5 text-[11px] leading-4 text-[var(--pq-text-muted)]"
        >
          {granularity !== 'detailed' && filteredContentCount > 0 && filteredNoiseCount > 0
            ? l(
                `已自动跳过 ${filteredContentCount} 个非核心节与 ${filteredNoiseCount} 个参考文献/索引节点；切换至「详尽」可保留非核心节。`,
                `Skipped ${filteredContentCount} non-core sections and ${filteredNoiseCount} reference/index nodes; switch to "Detailed" to keep non-core sections.`,
              )
            : granularity !== 'detailed' && filteredContentCount > 0
              ? l(
                  `已自动跳过 ${filteredContentCount} 个非核心节；切换至「详尽」可保留非核心节。`,
                  `Skipped ${filteredContentCount} non-core sections; switch to "Detailed" to keep non-core sections.`,
                )
              : l(
                  `已自动过滤 ${filteredNoiseCount} 个参考文献/索引节点。`,
                  `Automatically filtered ${filteredNoiseCount} reference/index nodes.`,
                )}
        </div>
      ) : null}

      {!estimateUnavailable && estimate.alreadyReady ? (
        <div className="text-[11px] text-[var(--pq-success)]">
          {l(
            '所有节点摘要与导览均已就绪；无需重复调用，或可选择强制重新生成。',
            'All node summaries and the document guide are already up to date.',
          )}
        </div>
      ) : null}

      {/* When persisted chapter tree is already visible below, plan/reuse badges render inline on the main tree to avoid duplicating the chapter list. */}
      {!hasMainChapterTree && plannedChapters.length > 0 ? (
        <div className="overflow-hidden rounded-lg border border-[var(--pq-border-soft)] bg-[var(--pq-surface-1)]">
          <button
            type="button"
            data-testid="long-doc-planned-chapters-toggle"
            aria-expanded={plannedChaptersExpanded}
            onClick={onTogglePlannedChapters}
            className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-[11px] font-medium text-[var(--pq-text)] transition hover:bg-[var(--pq-hover)]"
          >
            {plannedChaptersExpanded ? (
              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--pq-text-faint)]" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--pq-text-faint)]" />
            )}
            <span>
              {l(
                `查看将生成的章节划分（${plannedChapters.length} 章）`,
                `Preview planned chapters (${plannedChapters.length})`,
              )}
            </span>
          </button>
          {plannedChaptersExpanded ? (
            <ul
              data-testid="long-doc-planned-chapters-list"
              className="max-h-56 space-y-1 overflow-y-auto border-t border-[var(--pq-border-soft)] px-2.5 py-2 text-[11px]"
            >
              {plannedChapters.map((chapter, index) => {
                const chapterPageRange =
                  chapter.pageRange ||
                  formatOutlineNodePageRange({
                    pageStart: chapter.pageStart ?? null,
                    pageEnd: chapter.pageEnd ?? null,
                    pageNumber: chapter.pageNumber ?? null,
                  });
                const subCount = Math.max(0, Number(chapter.subSectionCount) || 0);
                const mergedCount = Math.max(0, Number(chapter.absorbedCount) || 0);
                return (
                  <li
                    key={`${index}-${chapter.nodeId}`}
                    className="flex flex-wrap items-center justify-between gap-1.5 rounded-md bg-[var(--pq-surface-2)] px-2 py-1"
                  >
                    <span className="min-w-0 flex-1 truncate font-medium text-[var(--pq-text)]">
                      {chapter.title}
                    </span>
                    <div className="flex shrink-0 flex-wrap items-center gap-1 text-[11px] tabular-nums text-[var(--pq-text-muted)]">
                      {chapterPageRange ? (
                        <span className="rounded-full border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-1.5 py-0.5">
                          {chapterPageRange}
                        </span>
                      ) : null}
                      {typeof chapter.tokenEstimate === 'number' ? (
                        <span className="text-[var(--pq-text-faint)]">
                          ~{formatTokenCount(chapter.tokenEstimate)} tok
                        </span>
                      ) : null}
                      {subCount > 0 ? (
                        <span className="rounded-full bg-[var(--pq-accent-soft)] px-1.5 py-0.5 text-[var(--pq-accent)]">
                          {l(`${subCount} 子节`, `${subCount} sub`)}
                        </span>
                      ) : null}
                      {mergedCount > 0 ? (
                        <span className="rounded-full bg-[var(--pq-surface-3)] px-1.5 py-0.5 text-[var(--pq-text-muted)]">
                          {l(`合并 ${mergedCount}`, `merged ${mergedCount}`)}
                        </span>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--pq-border-soft)] bg-[var(--pq-surface-1)] px-2.5 py-1.5">
        <label className="inline-flex items-center gap-1.5 text-[11px] text-[var(--pq-text-muted)]">
          <span>{l('本次并发', 'Concurrency')}</span>
          <select
            data-testid="long-doc-concurrency-select"
            aria-label={l('本次生成并发数', 'Per-run concurrency')}
            value={String(selectedConcurrency)}
            disabled={generating || refreshingStructure}
            onChange={(event) =>
              onConcurrencyChange(normalizeOverviewConcurrency(Number(event.target.value)))
            }
            className="pq-input h-7 rounded-lg px-2 text-xs text-[var(--pq-text)]"
          >
            {concurrencyOptions.map((count) => (
              <option key={count} value={count}>
                {count === 1
                  ? l('1（串行）', '1 (Serial)')
                  : count === OVERVIEW_CONCURRENCY_DEFAULT
                    ? l(`${count}（默认）`, `${count} (Default)`)
                    : String(count)}
              </option>
            ))}
          </select>
        </label>

        <label
          title={l(
            '仅对已知支持的推理模型降低思考强度以加快章节摘要，不影响非推理网关。',
            'Lowers reasoning effort only on supported reasoning models without affecting non-reasoning gateways.',
          )}
          className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--pq-text-muted)]"
        >
          <input
            type="checkbox"
            data-testid="long-doc-low-reasoning-toggle"
            checked={selectedLowReasoning}
            disabled={generating || refreshingStructure}
            onChange={(event) => onLowReasoningChange(event.target.checked)}
            className="h-3.5 w-3.5 rounded border-[var(--pq-border-strong)] accent-[var(--pq-accent)]"
          />
          <span className="text-[var(--pq-text)]">{l('低推理提速', 'Low reasoning')}</span>
        </label>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          data-testid="long-doc-overview-confirm-btn"
          disabled={!aiConfigured || estimateUnavailable || estimating || refreshingStructure}
          onClick={onConfirm}
          variant="primary"
          className="inline-flex items-center rounded-lg font-medium disabled:opacity-50"
        >
          <Play className="h-3.5 w-3.5" />
          <span>
            {!estimateUnavailable && estimate.alreadyReady
              ? l('已是最新（关闭）', 'Up to date (Close)')
              : estimate.completedNodeCount > 0 && estimate.pendingNodeCount > 0
                ? l('确认并继续生成', 'Confirm & Resume')
                : l('确认并开始生成', 'Confirm & Generate')}
          </span>
        </Button>

        {estimate.alreadyReady || hasPersistedOverview ? (
          <Button
            data-testid="long-doc-overview-force-regenerate-btn"
            disabled={!aiConfigured || estimateUnavailable || estimating || refreshingStructure}
            onClick={onForceRegenerate}
            className="inline-flex items-center rounded-lg font-medium text-[var(--pq-text-muted)] disabled:opacity-50"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            <span>{l('强制重新生成', 'Force regenerate')}</span>
          </Button>
        ) : null}

        {estimateUnavailable ? (
          <Button
            data-testid="long-doc-overview-reestimate-btn"
            disabled={estimating || refreshingStructure || !documentKey}
            onClick={onReestimate}
            className="inline-flex items-center rounded-lg font-medium text-[var(--pq-accent)] disabled:opacity-50"
          >
            {estimating ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" />
            )}
            <span>{l('重新估算', 'Re-estimate')}</span>
          </Button>
        ) : null}

        <Button
          data-testid="long-doc-overview-cancel-btn"
          onClick={onCancel}
          className="rounded-lg font-medium text-[var(--pq-text-muted)]"
        >
          {l('取消', 'Cancel')}
        </Button>
      </div>
    </div>
  );
}
