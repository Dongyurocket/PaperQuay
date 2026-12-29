import { Button } from '../../../ui/button';
import { useEffect, useId, useState } from 'react';
import { useLocaleText } from '../../../i18n/uiLanguage';
import { Dialog } from '../../../ui/dialog';
import { confirmAction } from '../../../ui/confirmHost';
import { toast } from '../../../ui/toast';
import { listAllLibraryPapers } from '../../../services/library';
import { findDuplicatePapers, mergeDuplicatePapers, type DuplicateCluster } from '../../../services/libraryResearch';

export function DuplicateMergeModal({ onClose, onMerged }: { onClose: () => void; onMerged: () => void }) {
  const l = useLocaleText();
  const heading = useId();
  const [clusters, setClusters] = useState<DuplicateCluster[] | null>(null);
  const [labels, setLabels] = useState(new Map<string,string>());
  const [choices, setChoices] = useState<Record<string,string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let stale = false;
    setError(false);
    void Promise.all([findDuplicatePapers(), listAllLibraryPapers()]).then(([groups, papers]) => {
      if (stale) return;
      setLabels(new Map(papers.map(paper => [paper.id, [paper.title, paper.year, paper.doi, paper.attachments[0]?.fileName].filter(Boolean).join(' · ')])));
      setClusters(groups);
    }).catch(() => { if (!stale) setError(true); });
    return () => { stale = true; };
  }, [revision]);

  const guarantee = l('保留附件、译版、笔记、锚点、问答、分类、标签及关系。', 'Keeps attachments, translations, notes, anchors, Q&A, categories, tags and relations.');
  async function merge(group: DuplicateCluster, primaryPaperId: string) {
    const duplicatePaperIds = group.paperIds.filter(id => id !== primaryPaperId);
    const confirmed = await confirmAction({
      title: l('确认合并重复文献', 'Confirm duplicate merge'),
      description: l(`将 ${duplicatePaperIds.length} 篇合并至 `, `Merge ${duplicatePaperIds.length} papers into `) + labels.get(primaryPaperId) + ' · ' + guarantee,
      confirmLabel: l('合并', 'Merge'), danger: true,
    });
    if (!confirmed) return;
    setBusy(true);
    try {
      const result = await mergeDuplicatePapers({ primaryPaperId, duplicatePaperIds, deleteMergedFiles: false });
      setClusters(null);
      setChoices({});
      setRevision(value => value + 1);
      onMerged();
      toast.success(l(`已合并 ${result.mergedCount} 篇`, `Merged ${result.mergedCount} papers`));
    } catch {
      toast.error(l('合并失败，请重新检查重复项', 'Merge failed. Review duplicates again.'));
    } finally {
      setBusy(false);
    }
  }

  return <Dialog open labelledBy={heading} size="lg" onClose={() => { if (!busy) onClose(); }}
    className="flex max-h-[85vh] flex-col gap-3 p-5 text-sm text-[var(--pq-text)]">
    <header className="flex items-center justify-between">
      <h2 id={heading} className="font-semibold">{l('合并重复文献', 'Merge duplicates')}</h2>
      <Button size="sm" disabled={busy} onClick={onClose}>{l('关闭', 'Close')}</Button>
    </header>
    <p>{guarantee}</p>
    <div className="overflow-auto">
      {error ? l('检测失败', 'Scan failed') : clusters === null ? l('检测中…', 'Scanning…') : !clusters.length && l('未发现重复项', 'No duplicates')}
      {clusters?.map(group => {
        const primary = choices[group.id] ?? group.suggestedPrimaryId;
        const reason = { sha256: l('文件内容相同', 'Identical files'), doi: 'DOI', title: l('标题相似度', 'Title similarity') }[group.reason];
        return <fieldset key={group.id} disabled={busy} className="my-3 min-w-0 space-y-2 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] p-3">
          <legend>{l('选择主文献', 'Choose primary')} <span className="pq-chip px-2 py-0.5">{reason} {Math.round(group.confidence * 100)}%</span></legend>
          {group.paperIds.map(id => <label key={id} className="flex items-start gap-2 break-all text-xs">
            <input type="radio" name={group.id} checked={id === primary} onChange={() => setChoices({...choices, [group.id]: id})}/>
            {labels.get(id) || l('无题名文献', 'Untitled paper')}
          </label>)}
          <Button size="sm" disabled={!group.paperIds.includes(primary) || group.paperIds.some(id => !labels.has(id))}
            onClick={() => merge(group, primary)}>{l('检查并合并…', 'Review and merge…')}</Button>
        </fieldset>;
      })}
    </div>
  </Dialog>;
}
