import {
  useEffect,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { getLibraryPaper } from '../../../services/library';
import { EXTERNAL_LIBRARY_WRITE_EVENT } from '../../../services/externalWrite';
import type { LiteraturePaper } from '../../../types/library';
import type { LiteraturePaperListStatus } from '../components/LiteraturePaperList';
import {
  applyPaperMineruStatusUpdate,
  applyPaperSummaryStatusUpdate,
} from '../literatureLibraryUtils';
import {
  createPaperSnapshotReads,
  newestPaperSnapshot,
  subscribeNativePaperSnapshots,
} from '../nativePaperSnapshots';
import { isPaneResizeActive, RESIZE_END_EVENT } from '../../../ui/paneResizeSession';
import {
  patchPaperSqlMineruStatus,
  type NativePaperMutation,
} from './libraryCatalogMutations';

interface NativeSummaryUpdatedEventDetail {
  paperId: string;
  aiSummary: string | null;
}

interface NativeMineruStatusUpdatedEventDetail {
  paperId: string;
  mineruParsed: boolean;
}

interface PendingPaperUpdate {
  paper: LiteraturePaper;
  revision: number;
}

interface PendingSummaryUpdate {
  aiSummary: string | null;
  revision: number;
}

export interface UseLibraryNativeEventsOptions {
  demoMode: boolean;
  papersRef: MutableRefObject<LiteraturePaper[]>;
  allPapersSnapshotRef: MutableRefObject<LiteraturePaper[]>;
  nativePaperRevisionSequenceRef: MutableRefObject<number>;
  nativePaperRevisionsRef: MutableRefObject<Map<string, number>>;
  nativePaperMutationsRef: MutableRefObject<Map<string, NativePaperMutation>>;
  checkedMineruPaperIdsRef: MutableRefObject<Set<string>>;
  setPapers: Dispatch<SetStateAction<LiteraturePaper[]>>;
  setPaperStatuses: Dispatch<SetStateAction<Record<string, LiteraturePaperListStatus>>>;
  refreshAll: () => Promise<void>;
}

/**
 * 文献库跨模块原生事件订阅与外部写入同步：
 * - 监听原生摘要更新、MinerU 状态更新及文献快照更新，在拖拽分栏期间暂存并在结束时冲刷；
 * - 监听 MCP/外部进程写入事件，清空已检缓存并触发全量对账刷新。
 */
export function useLibraryNativeEvents({
  demoMode,
  papersRef,
  allPapersSnapshotRef,
  nativePaperRevisionSequenceRef,
  nativePaperRevisionsRef,
  nativePaperMutationsRef,
  checkedMineruPaperIdsRef,
  setPapers,
  setPaperStatuses,
  refreshAll,
}: UseLibraryNativeEventsOptions): void {
  // MCP/外部进程写入文库：重新加载列表、分类与整个快照；
  // 详情表单在数据变化时自行保留未保存编辑并显示“外部更新”提示。
  useEffect(() => {
    const handleExternalWrite = () => {
      if (demoMode) return;
      checkedMineruPaperIdsRef.current.clear();
      void refreshAll().catch((error) => console.error('Failed to refresh library after external write', error));
    };
    window.addEventListener(EXTERNAL_LIBRARY_WRITE_EVENT, handleExternalWrite);
    return () => window.removeEventListener(EXTERNAL_LIBRARY_WRITE_EVENT, handleExternalWrite);
  }, [checkedMineruPaperIdsRef, demoMode, refreshAll]);

  useEffect(() => {
    const pendingSummaryUpdates = new Map<string, PendingSummaryUpdate>();
    const pendingMineruUpdates = new Map<string, boolean>();
    const pendingPaperUpdates = new Map<string, PendingPaperUpdate>();

    const applyPaperUpdates = (updates: Map<string, LiteraturePaper>) => {
      if (updates.size === 0) return;
      const apply = (current: LiteraturePaper[]) =>
        current.some((paper) => updates.has(paper.id))
          ? current.map((paper) => newestPaperSnapshot(paper, updates.get(paper.id) ?? paper))
          : current;
      setPapers(apply);
      allPapersSnapshotRef.current = apply(allPapersSnapshotRef.current);
    };

    const applySummaryUpdates = (updates: Map<string, string | null>) => {
      if (updates.size === 0) return;
      setPapers((current) =>
        current.some((paper) => updates.has(paper.id))
          ? current.map((paper) => (
              updates.has(paper.id)
                ? { ...paper, aiSummary: updates.get(paper.id) ?? null }
                : paper
            ))
          : current,
      );
      setPaperStatuses((current) => {
        let next = current;
        for (const [paperId, aiSummary] of updates) {
          next = applyPaperSummaryStatusUpdate(next, paperId, aiSummary);
        }
        return next;
      });
    };

    const applyMineruUpdates = (updates: Map<string, boolean>) => {
      if (updates.size === 0) return;
      setPapers((current) =>
        current.some((paper) => updates.has(paper.id))
          ? current.map((paper) => {
              const parsed = updates.get(paper.id);
              return parsed === undefined ? paper : patchPaperSqlMineruStatus(paper, parsed);
            })
          : current,
      );
      if (allPapersSnapshotRef.current.length > 0) {
        allPapersSnapshotRef.current = allPapersSnapshotRef.current.map((paper) => {
          const parsed = updates.get(paper.id);
          return parsed === undefined ? paper : patchPaperSqlMineruStatus(paper, parsed);
        });
      }
      setPaperStatuses((current) => {
        let next = current;
        for (const [paperId, mineruParsed] of updates) {
          next = applyPaperMineruStatusUpdate(next, paperId, mineruParsed);
        }
        return next;
      });
    };

    const flushPendingUpdates = () => {
      if (isPaneResizeActive()) return;
      const paperUpdates = new Map(pendingPaperUpdates);
      const summaryUpdates = new Map(pendingSummaryUpdates);
      const mineruUpdates = new Map(pendingMineruUpdates);
      pendingPaperUpdates.clear();
      pendingSummaryUpdates.clear();
      pendingMineruUpdates.clear();

      if (paperUpdates.size > 0) {
        applyPaperUpdates(new Map(
          [...paperUpdates.entries()].map(([paperId, update]) => [paperId, update.paper]),
        ));
      }
      if (summaryUpdates.size > 0) {
        const resolvedSummaries = new Map<string, string | null>();
        for (const [paperId, summary] of summaryUpdates) {
          const paperUpdate = paperUpdates.get(paperId);
          if (!paperUpdate || summary.revision > paperUpdate.revision) {
            resolvedSummaries.set(paperId, summary.aiSummary);
          }
        }
        applySummaryUpdates(resolvedSummaries);
      }
      if (mineruUpdates.size > 0) {
        applyMineruUpdates(mineruUpdates);
      }
    };

    const handleNativeSummaryUpdated = (event: Event) => {
      const detail = (event as CustomEvent<NativeSummaryUpdatedEventDetail>).detail;

      if (!detail?.paperId) {
        return;
      }

      const revision = ++nativePaperRevisionSequenceRef.current;
      nativePaperRevisionsRef.current.set(detail.paperId, revision);
      const current = nativePaperMutationsRef.current.get(detail.paperId);
      nativePaperMutationsRef.current.set(detail.paperId, {
        paper: current?.paper ?? null,
        paperRevision: current?.paperRevision ?? 0,
        summary: detail.aiSummary,
        summaryRevision: revision,
      });

      if (isPaneResizeActive()) {
        pendingSummaryUpdates.set(detail.paperId, {
          aiSummary: detail.aiSummary,
          revision,
        });
        return;
      }
      applySummaryUpdates(new Map([[detail.paperId, detail.aiSummary]]));
    };

    const handleNativeMineruStatusUpdated = (event: Event) => {
      const detail = (event as CustomEvent<NativeMineruStatusUpdatedEventDetail>).detail;

      if (!detail?.paperId) {
        return;
      }

      const revision = ++nativePaperRevisionSequenceRef.current;
      nativePaperRevisionsRef.current.set(detail.paperId, revision);
      checkedMineruPaperIdsRef.current.add(detail.paperId);
      if (isPaneResizeActive()) {
        pendingMineruUpdates.set(detail.paperId, detail.mineruParsed);
        return;
      }
      applyMineruUpdates(new Map([[detail.paperId, detail.mineruParsed]]));
    };

    const unsubscribePapers = subscribeNativePaperSnapshots(createPaperSnapshotReads(getLibraryPaper), (paper) => {
      const current = nativePaperMutationsRef.current.get(paper.id);
      if (
        [
          current?.paper,
          papersRef.current.find((row) => row.id === paper.id),
          allPapersSnapshotRef.current.find((row) => row.id === paper.id),
        ].some((previous) => newestPaperSnapshot(previous, paper) !== paper)
      ) {
        return false;
      }
      const revision = ++nativePaperRevisionSequenceRef.current;
      nativePaperRevisionsRef.current.set(paper.id, revision);
      nativePaperMutationsRef.current.set(paper.id, {
        paper,
        paperRevision: revision,
        summary: current?.summary ?? null,
        summaryRevision: current?.summaryRevision ?? 0,
      });

      if (isPaneResizeActive()) {
        pendingPaperUpdates.set(paper.id, { paper, revision });
      } else {
        applyPaperUpdates(new Map([[paper.id, paper]]));
      }
      return true;
    });

    window.addEventListener('paperquay:native-summary-updated', handleNativeSummaryUpdated);
    window.addEventListener('paperquay:native-mineru-status-updated', handleNativeMineruStatusUpdated);
    window.addEventListener(RESIZE_END_EVENT, flushPendingUpdates);

    return () => {
      window.removeEventListener('paperquay:native-summary-updated', handleNativeSummaryUpdated);
      window.removeEventListener('paperquay:native-mineru-status-updated', handleNativeMineruStatusUpdated);
      unsubscribePapers();
      window.removeEventListener(RESIZE_END_EVENT, flushPendingUpdates);
    };
  }, [
    allPapersSnapshotRef,
    checkedMineruPaperIdsRef,
    nativePaperMutationsRef,
    nativePaperRevisionSequenceRef,
    nativePaperRevisionsRef,
    papersRef,
    setPaperStatuses,
    setPapers,
  ]);
}
