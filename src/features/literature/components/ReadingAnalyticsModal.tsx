import { Button } from '../../../ui/button';
import { formatReadingDuration } from '../../pdf/pdfReadingHeatmap';
import { useEffect, useId, useState } from 'react';
import { useLocaleText } from '../../../i18n/uiLanguage';
import { Dialog } from '../../../ui/dialog';
import { listAllLibraryPapers } from '../../../services/library';
import type { LiteraturePaper } from '../../../types/library';
import { loadPaperHistory } from '../../../utils/paperHistory';
import { readPdfPageCount } from '../pdfPageCount';
import { paperTierLabel } from '../libraryFilters';

export function readingSummary(papers: Pick<LiteraturePaper,'tier'|'lastReadAt'|'readingProgress'>[]) {
  const tiers = { T1:0, T2:0, T3:0, ref:0, archive:0, unassigned:0 };
  let read = 0;
  let reading = 0;
  for (const paper of papers) {
    tiers[paper.tier ?? 'unassigned']++;
    if (paper.readingProgress >= 1) read++;
    else if (paper.lastReadAt != null || paper.readingProgress > 0) reading++;
  }
  const total = papers.length;
  return { total, read, reading, unread:total-read-reading, tiers };
}

export function estimatedPages(bins: number[], count: number) {
  const pages = new Set<number>();
  bins.forEach((ms,i) => {
    if (ms > 0) pages.add(Math.floor((i + 0.5) * count / bins.length));
  });
  return pages.size;
}

export function ReadingAnalyticsModal({ onClose }: { onClose: () => void }) {
  const l = useLocaleText();
  const heading = useId();
  const [summary,setSummary] = useState<ReturnType<typeof readingSummary>>();
  const [duration,setDuration] = useState(0);
  const [pages,setPages] = useState<number>();
  const [missing,setMissing] = useState(0);
  const [error,setError] = useState(false);
  useEffect(() => {
    let stale = false;
    async function load() {
      const papers = await listAllLibraryPapers();
      if (stale) return;
      setSummary(readingSummary(papers));
      const maps = papers.flatMap(paper => Object.values(loadPaperHistory('native-library:' + paper.id)?.pdfReadingHeatmaps ?? {}))
        .filter(map => map.totalMs > 0);
      setDuration(maps.reduce((sum,map) => sum + map.totalMs,0));
      let total = 0;
      let unavailable = 0;
      for (const map of maps) {
        if (stale) return;
        const count = map.sourceKey.startsWith('local:') ? await readPdfPageCount(map.sourceKey.slice(6)) : null;
        if (count) total += estimatedPages(map.bins,count);
        else unavailable++;
      }
      if (!stale) {
        setPages(total);
        setMissing(unavailable);
      }
    }
    void load().catch(() => { if (!stale) setError(true); });
    return () => { stale = true; };
  }, []);
  const percent = (n:number) => Math.round(100*n/(summary?.total || 1)) + '%';
  return <Dialog open size="lg" labelledBy={heading} onClose={onClose}
    className="max-h-[85vh] space-y-4 overflow-auto p-5 text-sm text-[var(--pq-text)]">
    <header className="flex items-center justify-between">
      <h2 id={heading} className="font-semibold">{l('全库阅读分析', 'Library reading analytics')}</h2>
      <Button size="sm" onClick={onClose}>{l('关闭', 'Close')}</Button>
    </header>
    {error ? l('读取失败', 'Loading failed') : !summary ? l('正在加载…', 'Loading…') : <>
      <p>{l('全部文献', 'Total papers')} {summary.total} · {l('累计阅读', 'Reading time')} {formatReadingDuration(duration)}</p>
      <div className="grid grid-cols-3 gap-3">
        {([[l('已读完','Read'),summary.read],[l('在读','In progress'),summary.reading],[l('未读','Unread'),summary.unread]] as const)
          .map(([label,n]) => <div key={label} className="rounded-[var(--pq-radius-sm)] bg-[var(--pq-surface-2)] p-3">
            {label}<p className="text-lg font-medium">{n} · {percent(n)}</p>
          </div>)}
      </div>
      <h3 className="font-semibold">{l('分档分布', 'Tier distribution')}</h3>
      {(Object.keys(summary.tiers) as (keyof typeof summary.tiers)[]).map(key =>
        <div key={key} className="flex items-center gap-3 text-xs">
          <span className="w-36">{paperTierLabel(key,l)}</span>
          <div className="h-2 flex-1 overflow-hidden rounded-full bg-[var(--pq-surface-3)]">
            <div className="h-full bg-[var(--pq-accent)]" style={{width:percent(summary.tiers[key])}}/>
          </div>
          <span>{summary.tiers[key]}</span>
        </div>)}
      <p role="status">{l('已读页数（按热力区间中点估算）', 'Pages read (estimated from heatmap bin centers)')} {pages ?? '…'}
        {missing > 0 && l(`，缺少 ${missing} 份 PDF 页数`, ` · page counts unavailable for ${missing} PDFs`)}</p>
    </>}
  </Dialog>;
}
