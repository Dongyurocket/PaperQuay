import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { localPathsExist } from '../../../services/desktop';
import type { LiteraturePaper } from '../../../types/library';
import type { LiteraturePaperListStatus } from '../components/LiteraturePaperList';
import {
  buildInitialPaperStatuses,
  markPaperStatusesCheckingMineru,
  mineruOutputPathCandidatesForPaper,
  type LiteratureLibraryDemoState,
} from '../literatureLibraryUtils';
import {
  isPaneResizeActive,
  RESIZE_END_EVENT,
  waitForPaneResizeEnd,
} from '../../../ui/paneResizeSession';
import {
  resolveSqlMineruStatus,
  type PaperWithSqlMineruStatus,
} from './libraryCatalogMutations';

export interface UseLibraryMineruStatusOptions {
  demoLibrary: LiteratureLibraryDemoState | null;
  loading: boolean;
  mineruCacheDir: string;
  autoLoadSiblingJson: boolean;
  libraryStorageDir: string;
  papersRef: MutableRefObject<LiteraturePaper[]>;
  allPapersSnapshotRef: MutableRefObject<LiteraturePaper[]>;
  nativePaperRevisionsRef: MutableRefObject<Map<string, number>>;
  onPaperStatusesChange?: (statuses: Record<string, LiteraturePaperListStatus>) => void;
}

export interface LibraryMineruStatusState {
  paperStatuses: Record<string, LiteraturePaperListStatus>;
  setPaperStatuses: Dispatch<SetStateAction<Record<string, LiteraturePaperListStatus>>>;
  mineruDiscoveryVersion: number;
  checkedMineruPaperIdsRef: MutableRefObject<Set<string>>;
  refreshMineruStatusesForPapers: (
    targetPapers: LiteraturePaper[],
    shouldCancel?: () => boolean,
    storageDirOverride?: string,
  ) => Promise<void>;
}

const MINERU_STATUS_BATCH_SIZE = 400;

/**
 * 文献库 MinerU 解析状态探测与同步：
 * - 优先消费 SQL 已知状态，仅对 unknown/遗留文献按 400 篇/批走本地路径存在性探测；
 * - 拖拽分栏期间门控状态上报与写入，避免挤占交互帧率。
 */
export function useLibraryMineruStatus({
  demoLibrary,
  loading,
  mineruCacheDir,
  autoLoadSiblingJson,
  libraryStorageDir,
  papersRef,
  allPapersSnapshotRef,
  nativePaperRevisionsRef,
  onPaperStatusesChange,
}: UseLibraryMineruStatusOptions): LibraryMineruStatusState {
  const [paperStatuses, setPaperStatuses] = useState<Record<string, LiteraturePaperListStatus>>({});
  const [mineruDiscoveryVersion, setMineruDiscoveryVersion] = useState(0);
  const mineruDiscoveryInFlightRef = useRef(0);
  const checkedMineruPaperIdsRef = useRef<Set<string>>(new Set());

  const mineruStatusConfigKey = useMemo(
    () => `${mineruCacheDir.trim()}::${autoLoadSiblingJson ? 'auto-sibling' : 'cache-only'}`,
    [autoLoadSiblingJson, mineruCacheDir],
  );
  const mineruStatusConfigKeyRef = useRef(mineruStatusConfigKey);

  useEffect(() => {
    let cancelled = false;
    const propagate = () => {
      if (!cancelled) {
        onPaperStatusesChange?.(paperStatuses);
      }
    };
    if (!isPaneResizeActive()) {
      propagate();
      return () => {
        cancelled = true;
      };
    }
    const finishPaneResize = () => {
      window.removeEventListener(RESIZE_END_EVENT, finishPaneResize);
      propagate();
    };
    window.addEventListener(RESIZE_END_EVENT, finishPaneResize);
    return () => {
      cancelled = true;
      window.removeEventListener(RESIZE_END_EVENT, finishPaneResize);
    };
  }, [onPaperStatusesChange, paperStatuses]);

  const refreshMineruStatusesForPapers = useCallback(
    async (
      targetPapers: LiteraturePaper[],
      shouldCancel: () => boolean = () => false,
      storageDirOverride?: string,
    ) => {
      if (demoLibrary || targetPapers.length === 0) {
        return;
      }
      await waitForPaneResizeEnd();
      if (shouldCancel()) {
        return;
      }
      const effectiveStorageDir = storageDirOverride ?? libraryStorageDir;

      const uniquePapers = Array.from(
        new Map(targetPapers.map((paper) => [paper.id, paper])).values(),
      );
      const uncheckedPapers = uniquePapers.filter(
        (paper) => !checkedMineruPaperIdsRef.current.has(paper.id),
      );
      const nativeRevisionsAtStart = new Map(
        uncheckedPapers.map((paper) => [
          paper.id,
          nativePaperRevisionsRef.current.get(paper.id) ?? 0,
        ]),
      );

      const sqlKnownEntries: Array<[string, LiteraturePaperListStatus, boolean]> = [];
      const probePapers: LiteraturePaper[] = [];

      for (const paper of uncheckedPapers) {
        const sqlStatus = resolveSqlMineruStatus(paper as PaperWithSqlMineruStatus);
        if (sqlStatus === 'parsed' || sqlStatus === 'missing') {
          checkedMineruPaperIdsRef.current.add(paper.id);
          const stale =
            (nativePaperRevisionsRef.current.get(paper.id) ?? 0) !==
            nativeRevisionsAtStart.get(paper.id);
          sqlKnownEntries.push([
            paper.id,
            {
              mineruParsed: sqlStatus === 'parsed',
              overviewGenerated: Boolean(paper.aiSummary?.trim()),
              checkingMineru: false,
            },
            stale,
          ]);
        } else {
          probePapers.push(paper);
        }
      }

      const probePaperIds = new Set(probePapers.map((paper) => paper.id));

      setPaperStatuses((current) => {
        let next = markPaperStatusesCheckingMineru(current, uniquePapers, probePaperIds);
        if (sqlKnownEntries.length > 0) {
          let changed = false;
          const updated = { ...next };
          for (const [paperId, status, stale] of sqlKnownEntries) {
            const existing = updated[paperId];
            const resolved = stale
              ? existing
                ? { ...existing, checkingMineru: false }
                : status
              : status;
            if (
              !existing
              || existing.mineruParsed !== resolved.mineruParsed
              || existing.overviewGenerated !== resolved.overviewGenerated
              || existing.checkingMineru !== resolved.checkingMineru
            ) {
              updated[paperId] = resolved;
              changed = true;
            }
          }
          if (changed) {
            next = updated;
          }
        }
        return next;
      });

      if (probePapers.length === 0) {
        if (sqlKnownEntries.length > 0 && mineruDiscoveryInFlightRef.current === 0) {
          setMineruDiscoveryVersion((value) => value + 1);
        }
        return;
      }

      mineruDiscoveryInFlightRef.current += 1;
      let discovered = sqlKnownEntries.length > 0;
      try {
        // 提前标记，避免并发重入时重复检查同一批文献。
        for (const paper of probePapers) {
          checkedMineruPaperIdsRef.current.add(paper.id);
        }

        // 大库分批检查：每批一次批量 IPC，批次间让出主线程；
        // 调用方将当前可见文献排在前面，保证可见项状态优先就绪，
        // 其余条目在后台分批补齐（limit-concurrency backfill）。
        let processedCount = 0;

        const rollbackUncheckedMarks = (papersToRollback: LiteraturePaper[]) => {
          for (const paper of papersToRollback) {
            checkedMineruPaperIdsRef.current.delete(paper.id);
          }
        };

        for (let start = 0; start < probePapers.length; start += MINERU_STATUS_BATCH_SIZE) {
          if (shouldCancel()) {
            // 取消时回滚未处理批次的标记，让下一次运行重新检查；同时清除已写入的
            // checking 状态，避免没有后续运行时界面永久停在“检测中”。
            rollbackUncheckedMarks(probePapers.slice(processedCount));
            const remainingPaperIds = new Set(
              probePapers.slice(processedCount).map((paper) => paper.id),
            );
            await waitForPaneResizeEnd();
            setPaperStatuses((current) =>
              Object.fromEntries(
                Object.entries(current).map(([paperId, status]) => [
                  paperId,
                  remainingPaperIds.has(paperId) && status.checkingMineru
                    ? { ...status, checkingMineru: false }
                    : status,
                ]),
              ),
            );
            return;
          }

          // 汇总本批候选路径，单次 IPC 批量检查，避免每篇文献多次 IPC 往返。
          const batch = probePapers.slice(start, start + MINERU_STATUS_BATCH_SIZE);

          try {
            const candidatesByPaper = batch.map((paper) => ({
              paper,
              candidates: mineruOutputPathCandidatesForPaper(
                paper,
                mineruCacheDir,
                autoLoadSiblingJson,
                effectiveStorageDir,
              ),
            }));
            const uniquePaths = Array.from(
              new Set(candidatesByPaper.flatMap((item) => item.candidates)),
            );
            const existence = await localPathsExist(uniquePaths);
            await waitForPaneResizeEnd();

            if (shouldCancel()) {
              rollbackUncheckedMarks(probePapers.slice(processedCount));
              const remainingPaperIds = new Set(
                probePapers.slice(processedCount).map((paper) => paper.id),
              );
              setPaperStatuses((current) =>
                Object.fromEntries(
                  Object.entries(current).map(([paperId, status]) => [
                    paperId,
                    remainingPaperIds.has(paperId) && status.checkingMineru
                      ? { ...status, checkingMineru: false }
                      : status,
                  ]),
                ),
              );
              return;
            }

            const existsByPath = new Map(
              uniquePaths.map((candidate, index) => [candidate, existence[index] === true]),
            );
            const batchEntries: Array<[string, LiteraturePaperListStatus, boolean]> = [];

            for (const { paper, candidates } of candidatesByPaper) {
              const stale =
                (nativePaperRevisionsRef.current.get(paper.id) ?? 0) !==
                nativeRevisionsAtStart.get(paper.id);
              batchEntries.push([
                paper.id,
                {
                  mineruParsed: candidates.some((candidate) => existsByPath.get(candidate) === true),
                  overviewGenerated: Boolean(paper.aiSummary?.trim()),
                  checkingMineru: false,
                },
                stale,
              ]);
            }

            setPaperStatuses((current) => {
              const next = { ...current };
              for (const [paperId, status, stale] of batchEntries) {
                const existing = current[paperId];
                next[paperId] = stale
                  ? existing
                    ? { ...existing, checkingMineru: false }
                    : status
                  : status;
              }
              return next;
            });
            discovered = true;
            processedCount = start + batch.length;
          } catch {
            // 本批检查失败时回滚标记并清除 checking 状态，允许后续重试；其余批次继续。
            rollbackUncheckedMarks(batch);
            const failedBatchIds = new Set(batch.map((paper) => paper.id));

            await waitForPaneResizeEnd();
            setPaperStatuses((current) =>
              Object.fromEntries(
                Object.entries(current).map(([paperId, status]) => [
                  paperId,
                  failedBatchIds.has(paperId) ? { ...status, checkingMineru: false } : status,
                ]),
              ),
            );
            processedCount = start + batch.length;
          }

          // 批次间让出事件循环，避免大库状态检查挤占交互。
          if (start + MINERU_STATUS_BATCH_SIZE < probePapers.length) {
            await new Promise((resolve) => setTimeout(resolve, 0));
          }
        }
      } finally {
        mineruDiscoveryInFlightRef.current = Math.max(0, mineruDiscoveryInFlightRef.current - 1);
        // 一轮发现结束后只通知一次；筛选联动刷新在目录 Hook 中单独去抖，避免每个批次都重查。
        if (discovered && mineruDiscoveryInFlightRef.current === 0) {
          await waitForPaneResizeEnd();
          setMineruDiscoveryVersion((value) => value + 1);
        }
      }
    },
    [autoLoadSiblingJson, demoLibrary, libraryStorageDir, mineruCacheDir, nativePaperRevisionsRef],
  );

  useEffect(() => {
    if (demoLibrary) {
      setPaperStatuses(
        demoLibrary.paperStatuses ??
          buildInitialPaperStatuses(demoLibrary.papers),
      );
      return undefined;
    }

    if (loading) {
      return undefined;
    }

    if (mineruStatusConfigKeyRef.current !== mineruStatusConfigKey) {
      mineruStatusConfigKeyRef.current = mineruStatusConfigKey;
      checkedMineruPaperIdsRef.current = new Set();
    }

    let cancelled = false;

    // 复用 init/refreshAll 已拉取的全量文献快照；首屏没有全量快照时，
    // 先检查当前已加载页，其余条目在后续刷新/筛选时补齐。
    void refreshMineruStatusesForPapers(
      allPapersSnapshotRef.current.length > 0 ? allPapersSnapshotRef.current : papersRef.current,
      () => cancelled,
    );

    return () => {
      cancelled = true;
    };
  }, [
    allPapersSnapshotRef,
    demoLibrary,
    loading,
    mineruStatusConfigKey,
    papersRef,
    refreshMineruStatusesForPapers,
  ]);

  return {
    paperStatuses,
    setPaperStatuses,
    mineruDiscoveryVersion,
    checkedMineruPaperIdsRef,
    refreshMineruStatusesForPapers,
  };
}
