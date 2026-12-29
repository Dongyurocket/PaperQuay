import { useMemo } from 'react';
import { useLocaleText } from '../../../i18n/uiLanguage';
import type { PdfReadingHeatmap } from '../../../types/reader';
import {
  formatReadingDuration,
  getReadingHeatColor,
  getReadingHeatStrength,
} from '../../pdf/pdfReadingHeatmap';
import {
  aggregateReadingTimeChartBins,
  READING_TIME_CHART_BAR_COUNT,
} from '../readingTimeChartUtils';

interface LiteratureReadingTimeChartProps {
  heatmap: PdfReadingHeatmap | null;
}

function formatLastReadTime(value: number, l: <T>(zh: T, en: T) => T) {
  if (!Number.isFinite(value) || value <= 0) {
    return l('暂无记录', 'No record');
  }

  return new Date(value).toLocaleString();
}

export default function LiteratureReadingTimeChart({
  heatmap,
}: LiteratureReadingTimeChartProps) {
  const l = useLocaleText();
  const bars = useMemo(() => aggregateReadingTimeChartBins(heatmap), [heatmap]);
  const maxBarMs = useMemo(() => Math.max(0, ...bars), [bars]);
  const totalMs = heatmap?.totalMs ?? 0;
  const activeBarCount = bars.filter((value) => value > 0).length;
  const hasReadingTime = totalMs > 0 && maxBarMs > 0;

  return (
    <section className="space-y-2">
      <p className="text-xl font-semibold tabular-nums">{formatReadingDuration(totalMs)}</p>
      <div className="flex gap-2 text-[11px] text-[var(--pq-text-muted)]">
        <div className="flex flex-col justify-between tabular-nums">
          <span>{formatReadingDuration(maxBarMs)}</span><span>0</span>
        </div>
        <div className="flex h-24 min-w-0 flex-1 items-end gap-px border-b border-[var(--pq-border)]">
          {bars.map((value, index) => {
            const ratio = maxBarMs > 0 ? value / maxBarMs : 0;
            const height = ratio * 100;
            const color = getReadingHeatColor(value);
            const opacity = value > 0 ? 0.82 + getReadingHeatStrength(value) * 0.18 : 0.22;

            return (
              <span
                key={`${index}-${value}`}
                className="min-w-0 flex-1 rounded-t-md transition"
                style={{
                  height: `${height}%`,
                  backgroundColor: color,
                  opacity,
                }}
                title={l(
                  `文档位置 ${index + 1}/${READING_TIME_CHART_BAR_COUNT}：${formatReadingDuration(value)}`,
                  `Document position ${index + 1}/${READING_TIME_CHART_BAR_COUNT}: ${formatReadingDuration(value)}`,
                )}
              />
            );
          })}
        </div>
      </div>
      <div className="flex justify-between text-[11px] text-[var(--pq-text-muted)]"><span>0%</span><span>{l('文档位置', 'Document position')}</span><span>100%</span></div>
      <div className="mt-3 grid [@container(min-width:400px)]:grid-cols-2 gap-2 text-xs">
        <div className="rounded-lg border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2">
          <div className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[var(--pq-text-faint)] dark:text-[var(--pq-text-faint)]">
            {l('活跃区段', 'Active Segments')}
          </div>
          <div className="mt-1 font-semibold tabular-nums text-[var(--pq-text-muted)] dark:text-[var(--pq-text-muted)]">
            {activeBarCount}/{READING_TIME_CHART_BAR_COUNT}
          </div>
        </div>
        <div className="rounded-lg border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2">
          <div className="text-[11px] font-semibold uppercase tracking-[0.12em] text-[var(--pq-text-faint)] dark:text-[var(--pq-text-faint)]">
            {l('最后阅读', 'Last Read')}
          </div>
          <div title={formatLastReadTime(heatmap?.updatedAt ?? 0, l)} className="mt-1 font-semibold text-[var(--pq-text-muted)] dark:text-[var(--pq-text-muted)]">
            {formatLastReadTime(heatmap?.updatedAt ?? 0, l)}
          </div>
        </div>
      </div>

      {!hasReadingTime ? (
        <div className="mt-3 rounded-xl border border-dashed border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2 text-xs leading-5 text-[var(--pq-text-muted)]">
          {l(
            '打开阅读器并停留阅读后，这里会显示各位置累计阅读时间。',
            'Open the reader and spend time on the PDF to populate this chart.',
          )}
        </div>
      ) : null}
    </section>
  );
}
