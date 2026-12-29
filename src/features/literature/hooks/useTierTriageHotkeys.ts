import { useEffect, useRef, useState } from 'react';
import { hasOpenDialog } from '../../../ui/dialog';
import { toast } from '../../../ui/toast';
import { useLocaleText } from '../../../i18n/uiLanguage';
import { updateLibraryPaper } from '../../../services/library';
import type { PaperTier } from '../../../types/library';
import { emitNativePaperUpdated } from '../libraryEvents';
import type { useLibraryCatalog } from './useLibraryCatalog';

const tiers: Record<string, PaperTier | null> = { '1':'T1', '2':'T2', '3':'T3', '4':'ref', '5':'archive', '0':null };

export function tierShortcut(event: KeyboardEvent) {
  if (event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229 ||
    event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || !Object.prototype.hasOwnProperty.call(tiers,event.key)) return;
  if (hasOpenDialog() || document.querySelector('[data-library-filter-popover],[role="menu"],[role="dialog"][aria-modal="true"]')) return;
  for (const target of [event.target,document.activeElement]) {
    if (target instanceof HTMLElement && (target.isContentEditable ||
      target.closest('input,textarea,select,[contenteditable],[role="textbox"]'))) return;
  }
  return tiers[event.key];
}

export function useTierTriageHotkeys(catalog: ReturnType<typeof useLibraryCatalog>, enabled: boolean, rapid: boolean) {
  const l = useLocaleText();
  const busy = useRef(false);
  const [advance, setAdvance] = useState<{ from: string; next?: string } | null>(null);
  const { selectedPaper, papers, papersTotal, papersLoadingMore, loadMorePapers, setSelectedPaperId } = catalog;

  useEffect(() => {
    if (!advance) return;
    if (!enabled || !rapid) {
      setAdvance(null);
      return;
    }
    if (papersLoadingMore) return;
    const start = papers.findIndex(paper => paper.id === advance.from);
    const preferred = papers.find(paper => paper.id === advance.next && !paper.tier);
    const next = preferred ?? (advance.next && papers.length < papersTotal
      ? undefined : papers.slice(start + 1).find(paper => !paper.tier));
    if (!next && papers.length < papersTotal) {
      void loadMorePapers().catch(() => {
        setAdvance(null);
        toast.error(l('加载失败', 'Loading failed'));
      });
      return;
    }
    const target = next ?? papers.find(paper => !paper.tier && paper.id !== advance.from);
    setAdvance(null);
    if (target) {
      setSelectedPaperId(target.id);
      requestAnimationFrame(() => {
        const row = document.querySelector<HTMLElement>('[data-paper-row-id="' + CSS.escape(target.id) + '"]');
        row?.scrollIntoView?.({ block:'nearest' });
        row?.focus({ preventScroll:true });
      });
    } else toast.info(l('当前视图已分拣完成', 'Triage complete for this view'));
  }, [advance, enabled, rapid, papers, papersTotal, papersLoadingMore, loadMorePapers, setSelectedPaperId, l]);

  useEffect(() => {
    if (!enabled || !selectedPaper || advance) return;
    async function assign(event: KeyboardEvent) {
      if (busy.current || !selectedPaper) return;
      const tier = tierShortcut(event);
      if (tier === undefined) return;
      const generation = catalog.papersQueryGenerationRef.current;
      event.preventDefault();
      busy.current = true;
      const start = papers.findIndex(paper => paper.id === selectedPaper.id);
      const next = papers.slice(start + 1).find(paper => !paper.tier);
      try {
        const updated = await updateLibraryPaper({ paperId:selectedPaper.id, expectedUpdatedAt:selectedPaper.updatedAt, tier });
        emitNativePaperUpdated(updated);
        if (generation !== catalog.papersQueryGenerationRef.current) return;
        // The native update patches loaded rows. Only a changed filter/order needs a fresh page.
        if (catalog.filters.tiers?.length || ['tier','updatedAt'].includes(catalog.paperSort.sortBy)) {
          await catalog.reloadAfterPaperUpdate(updated);
        }
        if (rapid && tier) setAdvance({ from:selectedPaper.id, next:next?.id });
        else toast.success(tier ? l('分档已更新', 'Tier updated') : l('分档已清除', 'Tier cleared'));
      } catch {
        toast.error(l('更新分档失败，请刷新后重试', 'Tier update failed. Refresh and retry.'));
      } finally {
        busy.current = false;
      }
    }
    document.addEventListener('keydown',assign);
    return () => document.removeEventListener('keydown',assign);
  }, [enabled, selectedPaper, advance, papers, catalog, rapid, l]);
}
