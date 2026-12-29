import { Button } from '../../../ui/button';
import { useEffect, useId, useRef, useState } from 'react';
import { useLocaleText } from '../../../i18n/uiLanguage';
import { Dialog } from '../../../ui/dialog';
import { toast } from '../../../ui/toast';
import { openExternalUrl } from '../../../services/desktop';
import { listAllLibraryPaperIds } from '../../../services/library';
import { extractMineruReferences, listMissingCitedPapers, type MissingCitedPaper } from '../../../services/libraryResearch';

export function MissingCitedPapersButton() {
  const l = useLocaleText();
  const [open, setOpen] = useState(false);
  return <>
    <Button size="sm" type="button" className="mt-2 w-full text-xs" onClick={() => setOpen(true)}>
      {l('高频缺失文献', 'Missing cited papers')}
    </Button>
    {open && <MissingCitedPapersModal onClose={() => setOpen(false)} />}
  </>;
}

export function MissingCitedPapersModal({ onClose }: { onClose: () => void }) {
  const l = useLocaleText();
  const heading = useId();
  const [minimum, setMinimum] = useState(2);
  const [revision, setRevision] = useState(0);
  const [items, setItems] = useState<MissingCitedPaper[] | null>(null);
  const [error, setError] = useState('');
  const stopped = useRef(false);
  useEffect(() => () => { stopped.current = true; }, []);
  const [progress, setProgress] = useState('');
  useEffect(() => {
    let stale = false;
    setItems(null);
    setError('');
    void listMissingCitedPapers({ minCitations: minimum, limit: 500 }).then(rows => {
      if (!stale) setItems(rows);
    }).catch(() => {
      if (!stale) setError(l('缺失文献加载失败', 'Could not load missing references'));
    });
    return () => { stale = true; };
  }, [minimum, revision, l]);

  async function mine() {
    stopped.current = false;
    setProgress(l('正在读取文库…', 'Loading library…'));
    try {
      const ids = await listAllLibraryPaperIds({});
      let saved = 0;
      let failed = 0;
      for (const [i, id] of ids.entries()) {
        if (stopped.current) break;
        setProgress(l('提取中', 'Extracting') + ' ' + (i + 1) + '/' + ids.length);
        try {
          saved += (await extractMineruReferences(id)).savedCount;
        } catch {
          failed++;
        }
      }
      toast.info(l(`已保存 ${saved} 条，失败 ${failed} 篇`, `Saved ${saved} references, ${failed} papers failed`));
      setRevision(value => value + 1);
    } catch {
      toast.error(l('读取文库失败', 'Could not load library'));
    } finally {
      setProgress('');
    }
  }

  return <Dialog open size="lg" labelledBy={heading} onClose={onClose}
    className="flex max-h-[85vh] flex-col gap-4 p-5 text-sm text-[var(--pq-text)]">
    <header className="flex items-center justify-between">
      <h2 className="font-semibold" id={heading}>{l('高频缺失文献', 'Missing cited papers')}</h2>
      <Button size="sm" onClick={onClose}>{progress ? l('停止并关闭','Stop and close') : l('关闭', 'Close')}</Button>
    </header>
    <div className="flex flex-wrap items-center gap-3">
      <label>{l('本地引用篇数 ≥ ', 'Citing papers ≥ ')}
        <select className="pq-input" value={minimum} onChange={e => setMinimum(Number(e.target.value))}>
          {[1,2,3,4,5,10,20].map(n => <option key={n}>{n}</option>)}
        </select>
      </label>
      <Button size="sm" disabled={!!progress} onClick={mine}>
        {progress || l('提取全库 MinerU 参考文献', 'Extract local MinerU references')}
      </Button>
    </div>
    <div className="overflow-auto" aria-live="polite">
      {error || (items === null ? l('正在加载…', 'Loading…') : !items.length && l('无匹配文献', 'No matches'))}
      {items?.map(item => <article key={item.key} className="space-y-2 border-t border-[var(--pq-border)] py-3">
        <h3 className="break-words font-medium">{item.title || item.doi || item.arxivId}</h3>
        <p className="text-xs text-[var(--pq-text-muted)]">{[item.authors.join(', '), item.year, item.doi, item.arxivId].filter(Boolean).join(' · ')}</p>
        <details className="text-xs">
          <summary className="cursor-pointer text-[var(--pq-accent)]">{l(`${item.citationCount} 篇本地文献引用`, `Cited by ${item.citationCount} local papers`)}</summary>
          <ul className="list-disc pl-5">{item.citingPaperIds.map((id,i) => <li key={id}>{item.citingPaperTitles[i] || l('无题名文献', 'Untitled paper')}</li>)}</ul>
        </details>
        <div className="flex gap-2">
          <Button size="sm" onClick={() => void openExternalUrl(item.doi
            ? 'https://doi.org/' + encodeURI(item.doi)
            : 'https://search.crossref.org/?q=' + encodeURIComponent(item.title))
            .catch(() => toast.error(l('无法打开链接', 'Could not open link')))}>{l('查 DOI', 'Lookup DOI')}</Button>
          <Button size="sm" onClick={() => void navigator.clipboard.writeText(item.doi || item.arxivId || item.title)
            .then(() => toast.success(l('已复制', 'Copied'))).catch(() => toast.error(l('复制失败', 'Copy failed')))}>
            {item.doi ? l('复制 DOI', 'Copy DOI') : l('复制', 'Copy')}
          </Button>
        </div>
      </article>)}
    </div>
  </Dialog>;
}
