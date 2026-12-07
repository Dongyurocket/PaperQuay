import { useId, useMemo } from 'react';
import clsx from 'clsx';
import { useLocaleText } from '../../../i18n/uiLanguage';
import type { PdfReadingHeatmap } from '../../../types/reader';
import {
  buildReadingHeatGradientStops,
  formatReadingDuration,
} from '../../pdf/pdfReadingHeatmap';

const PREVIEW_POINT_COUNT = 42;

interface LiteratureReadingHeatmapPreviewProps {
  heatmap: PdfReadingHeatmap | null;
  compact?: boolean;
}

function aggregatePreviewBins(heatmap: PdfReadingHeatmap | null): number[] {
  const sourceBins = heatmap?.bins ?? [];

  if (sourceBins.length === 0) {
    return Array.from({ length: PREVIEW_POINT_COUNT }, () => 0);
  }

  return Array.from({ length: PREVIEW_POINT_COUNT }, (_, index) => {
    const start = Math.floor((index / PREVIEW_POINT_COUNT) * sourceBins.length);
    const end = Math.max(
      start + 1,
      Math.floor(((index + 1) / PREVIEW_POINT_COUNT) * sourceBins.length),
    );
    let maxValue = 0;

    for (let binIndex = start; binIndex < end; binIndex += 1) {
      const value = sourceBins[binIndex];

      if (typeof value === 'number' && Number.isFinite(value) && value > maxValue) {
        maxValue = value;
      }
    }

    return maxValue;
  });
}

function buildLinePath(points: number[], maxValue: number) {
  if (points.length === 0 || maxValue <= 0) {
    return '';
  }

  return points
    .map((value, index) => {
      const x = points.length <= 1 ? 0 : (index / (points.length - 1)) * 100;
      const intensity = Math.min(1, Math.max(0, value / maxValue));
      const y = 24 - Math.max(2, Math.pow(intensity, 0.56) * 20);

      return `${index === 0 ? 'M' : 'L'} ${x.toFixed(3)} ${y.toFixed(3)}`;
    })
    .join(' ');
}

export default function LiteratureReadingHeatmapPreview({
  heatmap,
  compact = false,
}: LiteratureReadingHeatmapPreviewProps) {
  const l = useLocaleText();
  const gradientId = useId().replace(/:/g, '');
  const points = useMemo(() => aggregatePreviewBins(heatmap), [heatmap]);
  const maxValue = useMemo(() => Math.max(0, ...points), [points]);
  const linePath = useMemo(() => buildLinePath(points, maxValue), [maxValue, points]);
  const gradientStops = useMemo(() => buildReadingHeatGradientStops(points), [points]);
  const totalMs = heatmap?.totalMs ?? 0;
  const hasHeat = totalMs > 0 && maxValue > 0 && Boolean(linePath);
  const totalLabel = formatReadingDuration(totalMs);
  const tooltip = hasHeat
    ? l(`阅读热力 · 累计 ${totalLabel}`, `Reading heat · ${totalLabel}`)
    : l('阅读热力 · 未读', 'Reading heat · Unread');

  if (!hasHeat) {
    return (
      <span
        className="block min-w-0 text-right text-[11px] leading-5 tabular-nums text-[var(--pq-text-faint)]"
        title={tooltip}
      >
        {compact ? '—' : l('未读', 'Unread')}
      </span>
    );
  }

  return (
    <span
      className={clsx(
        'flex min-w-0 items-center gap-2 overflow-hidden',
        !compact && 'flex-col items-stretch gap-1',
      )}
      title={tooltip}
    >
      <span
        className={clsx(
          'relative block min-w-0 overflow-hidden rounded-[6px] border border-[var(--pq-border-subtle)] bg-[var(--pq-hover)]',
          compact ? 'h-4 flex-1' : 'h-6 w-full',
        )}
      >
        <svg
          className="absolute inset-0.5 h-[calc(100%-4px)] w-[calc(100%-4px)] overflow-visible"
          viewBox="0 0 100 24"
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          <defs>
            <linearGradient id={gradientId} x1="0%" x2="100%" y1="0%" y2="0%">
              {gradientStops.map((stop) => (
                <stop
                  key={`${stop.offset}-${stop.color}`}
                  offset={stop.offset}
                  stopColor={stop.color}
                />
              ))}
            </linearGradient>
          </defs>
          <path
            d={`${linePath} L 100 24 L 0 24 Z`}
            fill={`url(#${gradientId})`}
            opacity="0.16"
          />
          <path
            d={linePath}
            fill="none"
            stroke={`url(#${gradientId})`}
            strokeWidth="1.6"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
        </svg>
      </span>
      <span
        className={clsx(
          'shrink-0 text-right text-[11px] leading-none tabular-nums text-[var(--pq-text-muted)]',
        )}
      >
        {totalLabel}
      </span>
    </span>
  );
}
