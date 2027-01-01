import { EXTERNAL_LIBRARY_WRITE_EVENT } from '../../../services/externalWrite';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getLibraryPaper, listAllLibraryPapers, listLibraryCategories } from '../../../services/library';
import { type ReaderTab, useTabsStore } from '../../../stores/useTabsStore';
import type { LiteratureCategory, LiteraturePaper } from '../../../types/library';
import { remapPaperHistoryPaths } from '../../../utils/paperHistory';
import type { WorkspaceItem } from '../../../types/reader';
import { createPaperSnapshotReads, newestPaperSnapshot, subscribeNativePaperSnapshots } from '../../literature/nativePaperSnapshots';
import {
  emitNativePaperUpdated,
  LIBRARY_CATEGORIES_UPDATED_EVENT,
  LIBRARY_PAPERS_DELETED_EVENT,
  LIBRARY_PAPERS_IMPORTED_EVENT,
  LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT,
  type LibraryPapersDeletedDetail,
  type LibraryRagMembershipUpdatedDetail,
} from '../../literature/libraryEvents';
import { createNativeLibraryWorkspaceItem } from '../readerShared';
import type { useReaderRagCatalog } from './useReaderRagCatalog';
import type { useReaderLibraryPreview } from '../useReaderLibraryPreview';
import type { LibrarySettings } from '../../../types/library';

type LibrarySyncOptions = {
  showReaderAssistantSidebar: boolean;
  configHydrated: boolean;
  readerTabs: ReaderTab[];
  workspaceItemMap: Map<string, WorkspaceItem>;
  librarySettings: LibrarySettings | null;
  setNativeLibraryItems: React.Dispatch<React.SetStateAction<WorkspaceItem[]>>;
  setLibraryPreviewStates: ReturnType<typeof useReaderLibraryPreview>['setLibraryPreviewStates'];
  setLibraryTranslationSnapshots: ReturnType<typeof useReaderLibraryPreview>['setLibraryTranslationSnapshots'];
  setSelectedLibraryItemId: React.Dispatch<React.SetStateAction<string | null>>;
} & Pick<ReturnType<typeof useReaderRagCatalog>, 'setRagLibraryItems' | 'ragLibraryDirtyRef'>;

export function useReaderLibrarySync(options: LibrarySyncOptions) {
  const {
    showReaderAssistantSidebar, configHydrated, readerTabs, workspaceItemMap, librarySettings,
    setNativeLibraryItems, setLibraryPreviewStates, setLibraryTranslationSnapshots,
    setRagLibraryItems, ragLibraryDirtyRef, setSelectedLibraryItemId,
  } = options;
  const [notePaperCandidates, setNotePaperCandidates] = useState<LiteraturePaper[]>([]);
  const [libraryCategories, setLibraryCategories] = useState<LiteratureCategory[]>([]);
  const [resolvedLibraryPapers, setResolvedLibraryPapers] = useState<Record<string, LiteraturePaper>>({});
  const latestPapers = useRef<Record<string, LiteraturePaper>>({});
  const paperReads = useMemo(() => createPaperSnapshotReads(getLibraryPaper), []);
  // Events and IPC completions can run before React commits the previous state update.
  const rememberPaper = useCallback((incoming: LiteraturePaper) => {
    const current = latestPapers.current[incoming.id];
    const paper = newestPaperSnapshot(current, incoming);
    if (paper !== current) {
      latestPapers.current = { ...latestPapers.current, [paper.id]: paper };
      setResolvedLibraryPapers(latestPapers.current);
    }
    return paper;
  }, []);
  const readPaperById = useCallback(async (id: string) => {
    const fresh = await paperReads.read(id);
    if (fresh === undefined) return latestPapers.current[id] ?? null;
    return fresh && rememberPaper(fresh);
  }, [paperReads, rememberPaper]);
  // 全库 RAG 候选：每次打开设置弹窗或收到导入/文库/MinerU/外部写事件时刷新，
  // 优先读取 SQLite paper_processing_status（paper.mineruStatus），避免一次性冻结与全库逐篇磁盘探针。
  const notePaperCandidatesDirtyRef = useRef(true);
  const notePaperCandidatesDirtyEpochRef = useRef(0);
  const notePaperCandidatesGenerationRef = useRef(0);
  const [notePaperCandidatesRefreshVersion, setNotePaperCandidatesRefreshVersion] = useState(0);
  const showReaderAssistantSidebarRef = useRef(false);
  const resolvedLibraryPaperIdsRef = useRef<Set<string>>(new Set());
  showReaderAssistantSidebarRef.current = showReaderAssistantSidebar;
  useEffect(() => {
    if (!configHydrated) {
      return;
    }

    for (const tab of readerTabs) {
      const workspaceId = tab.documentId;
      if (!workspaceId.startsWith('native-library:')) continue;
      if (workspaceItemMap.has(workspaceId) || resolvedLibraryPaperIdsRef.current.has(workspaceId)) continue;

      resolvedLibraryPaperIdsRef.current.add(workspaceId);
      const paperId = workspaceId.slice('native-library:'.length);
      void readPaperById(paperId)
        .then((paper) => {
          if (!paper) return;
          const item = createNativeLibraryWorkspaceItem(rememberPaper(paper), librarySettings?.storageDir);
          if (!item) return;
          setNativeLibraryItems((current) => (
            current.some((entry) => entry.workspaceId === item.workspaceId)
              ? current
              : [item, ...current]
          ));
        })
        .catch(() => {
          // 下次依赖变化时允许重试。
          resolvedLibraryPaperIdsRef.current.delete(workspaceId);
        });
    }
  }, [configHydrated, librarySettings?.storageDir, readPaperById, readerTabs, rememberPaper, setNativeLibraryItems, workspaceItemMap]);

  // 问答范围/笔记引用候选按需加载与变更置脏刷新：不以浮窗脱离为门控，右侧栏打开或浮窗脱离时均可拉取。
  useEffect(() => {
    let debounceTimer: number | undefined;
    const markNoteCandidatesDirty = () => {
      notePaperCandidatesDirtyEpochRef.current += 1;
      notePaperCandidatesDirtyRef.current = true;
      if (!showReaderAssistantSidebarRef.current) {
        return;
      }
      window.clearTimeout(debounceTimer);
      debounceTimer = window.setTimeout(() => {
        setNotePaperCandidatesRefreshVersion((version) => version + 1);
      }, 200);
    };

    window.addEventListener(LIBRARY_PAPERS_IMPORTED_EVENT, markNoteCandidatesDirty);
    window.addEventListener(LIBRARY_PAPERS_DELETED_EVENT, markNoteCandidatesDirty);
    window.addEventListener(LIBRARY_CATEGORIES_UPDATED_EVENT, markNoteCandidatesDirty);
    window.addEventListener(EXTERNAL_LIBRARY_WRITE_EVENT, markNoteCandidatesDirty);
    window.addEventListener(LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT, markNoteCandidatesDirty);

    return () => {
      window.clearTimeout(debounceTimer);
      window.removeEventListener(LIBRARY_PAPERS_IMPORTED_EVENT, markNoteCandidatesDirty);
      window.removeEventListener(LIBRARY_PAPERS_DELETED_EVENT, markNoteCandidatesDirty);
      window.removeEventListener(LIBRARY_CATEGORIES_UPDATED_EVENT, markNoteCandidatesDirty);
      window.removeEventListener(EXTERNAL_LIBRARY_WRITE_EVENT, markNoteCandidatesDirty);
      window.removeEventListener(LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT, markNoteCandidatesDirty);
    };
  }, []);

  useEffect(() => {
    if (!showReaderAssistantSidebar || !notePaperCandidatesDirtyRef.current) {
      return undefined;
    }

    const generation = ++notePaperCandidatesGenerationRef.current;
    const dirtyEpoch = notePaperCandidatesDirtyEpochRef.current;
    let cancelled = false;
    let committed = false;
    void Promise.all([
      listAllLibraryPapers({ sortBy: 'updatedAt', sortDirection: 'desc' }),
      listLibraryCategories().catch(() => [] as LiteratureCategory[]),
    ])
      .then(([papers, categories]) => {
        if (cancelled || generation !== notePaperCandidatesGenerationRef.current) return;
        committed = true;
        if (notePaperCandidatesDirtyEpochRef.current === dirtyEpoch) {
          notePaperCandidatesDirtyRef.current = false;
        }
        setNotePaperCandidates(papers.map(paper => newestPaperSnapshot(latestPapers.current[paper.id], paper)));
        setLibraryCategories(categories);
      })
      .catch(() => {
        if (!cancelled && generation === notePaperCandidatesGenerationRef.current) {
          notePaperCandidatesDirtyRef.current = true;
        }
      });

    return () => {
      cancelled = true;
      if (!committed) {
        notePaperCandidatesDirtyRef.current = true;
      }
    };
  }, [notePaperCandidatesRefreshVersion, showReaderAssistantSidebar]);

  // 文献库视图中附加/移除/改名 PDF 后，同步重映射阅读历史并热更新已打开的阅读标签页文档
  useEffect(() => {
    const unsubscribePapers = subscribeNativePaperSnapshots(paperReads, paper => {
      const previous = latestPapers.current[paper.id];
      if (rememberPaper(paper) !== paper) return false;
      const workspaceId = `native-library:${paper.id}`;
      setNotePaperCandidates((current) => (
        current.some(row => row.id === paper.id)
          ? current.map(row => row.id === paper.id ? newestPaperSnapshot(row, paper) : row)
          : current
      ));

      const refreshedItem = createNativeLibraryWorkspaceItem(paper, librarySettings?.storageDir);

      if (previous?.sourceRevision !== paper.sourceRevision ||
          previous?.sourcePaused !== paper.sourcePaused ||
          previous?.primaryAttachmentId !== paper.primaryAttachmentId || !refreshedItem) {
        setLibraryPreviewStates(current => {
          const next = { ...current };
          delete next[workspaceId];
          return next;
        });
        setLibraryTranslationSnapshots(current => {
          const next = { ...current };
          delete next[workspaceId];
          return next;
        });
      }
      const isOpen = useTabsStore.getState().tabs.some(tab => tab.type === 'reader' && tab.documentId === workspaceId);
      if (isOpen && paper.title) {
        useTabsStore.getState().updateReaderTabTitle(workspaceId, paper.title);
      }
      setNativeLibraryItems(current => {
        if (!isOpen && !current.some(item => item.workspaceId === workspaceId)) return current;
        const others = current.filter(item => item.workspaceId !== workspaceId);
        return refreshedItem ? [refreshedItem, ...others] : others;
      });
      setRagLibraryItems(current => {
        if (!current.some(item => item.workspaceId === workspaceId)) return current;
        if (!refreshedItem) {
          return current.filter(item => item.workspaceId !== workspaceId);
        }
        return current.map(item => (item.workspaceId === workspaceId ? refreshedItem : item));
      });
      return true;
    }, (id, paths) => remapPaperHistoryPaths(paths, [`native-library:${id}`]));

    const handleRagMembershipUpdated = (event: Event) => {
      const updates = (event as CustomEvent<LibraryRagMembershipUpdatedDetail>).detail?.updates;
      if (!Array.isArray(updates) || updates.length === 0) return;

      const byPaperId = new Map<string, { enabled: boolean; updatedAt?: number }>();
      for (const update of updates) {
        const paperId = typeof update?.paperId === 'string' ? update.paperId.trim() : '';
        if (!paperId || typeof update.enabled !== 'boolean') continue;
        byPaperId.set(paperId, {
          enabled: update.enabled,
          updatedAt: typeof update.updatedAt === 'number' && Number.isFinite(update.updatedAt)
            ? update.updatedAt
            : undefined,
        });
      }
      if (byPaperId.size === 0) return;

      ragLibraryDirtyRef.current = true;

      let resolvedChanged = false;
      const nextResolved = { ...latestPapers.current };
      for (const [paperId, update] of byPaperId) {
        const existing = nextResolved[paperId];
        if (!existing) continue;
        const nextUpdatedAt = update.updatedAt !== undefined
          ? Math.max(existing.updatedAt, update.updatedAt)
          : existing.updatedAt;
        if (existing.ragEnabled === update.enabled && existing.updatedAt === nextUpdatedAt) continue;
        nextResolved[paperId] = {
          ...existing,
          ragEnabled: update.enabled,
          updatedAt: nextUpdatedAt,
        };
        resolvedChanged = true;
      }
      if (resolvedChanged) {
        latestPapers.current = nextResolved;
        setResolvedLibraryPapers(nextResolved);
      }

      const patchWorkspaceItems = (current: WorkspaceItem[]) => {
        let changed = false;
        const next = current.map((item) => {
          if (item.source !== 'native-library') return item;
          const update = byPaperId.get(item.itemKey);
          if (!update || item.ragEnabled === update.enabled) return item;
          changed = true;
          return { ...item, ragEnabled: update.enabled };
        });
        return changed ? next : current;
      };

      setNativeLibraryItems(patchWorkspaceItems);
      setRagLibraryItems(patchWorkspaceItems);
      setNotePaperCandidates((current) => {
        let changed = false;
        const next = current.map((row) => {
          const update = byPaperId.get(row.id);
          if (!update) return row;
          const nextUpdatedAt = update.updatedAt !== undefined
            ? Math.max(row.updatedAt, update.updatedAt)
            : row.updatedAt;
          if (row.ragEnabled === update.enabled && row.updatedAt === nextUpdatedAt) return row;
          changed = true;
          return { ...row, ragEnabled: update.enabled, updatedAt: nextUpdatedAt };
        });
        return changed ? next : current;
      });
    };

    const handleLibraryPapersDeleted = (event: Event) => {
      const rawIds = (event as CustomEvent<LibraryPapersDeletedDetail>).detail?.paperIds;
      if (!Array.isArray(rawIds) || rawIds.length === 0) return;

      const deletedIds = new Set<string>();
      for (const rawId of rawIds) {
        const id = typeof rawId === 'string' ? rawId.trim().replace(/^native-library:/, '') : '';
        if (id) deletedIds.add(id);
      }
      if (deletedIds.size === 0) return;

      const deletedWorkspaceIds = Array.from(deletedIds, (id) => `native-library:${id}`);
      const deletedWorkspaceIdSet = new Set(deletedWorkspaceIds);

      ragLibraryDirtyRef.current = true;
      for (const workspaceId of deletedWorkspaceIds) {
        resolvedLibraryPaperIdsRef.current.delete(workspaceId);
      }

      let resolvedChanged = false;
      const nextResolved = { ...latestPapers.current };
      for (const id of deletedIds) {
        if (id in nextResolved) {
          delete nextResolved[id];
          resolvedChanged = true;
        }
      }
      if (resolvedChanged) {
        latestPapers.current = nextResolved;
        setResolvedLibraryPapers(nextResolved);
      }

      setNativeLibraryItems((current) => {
        const next = current.filter((item) => !deletedWorkspaceIdSet.has(item.workspaceId));
        return next.length === current.length ? current : next;
      });
      setRagLibraryItems((current) => {
        const next = current.filter((item) => !deletedWorkspaceIdSet.has(item.workspaceId));
        return next.length === current.length ? current : next;
      });
      setNotePaperCandidates((current) => {
        const next = current.filter((row) => !deletedIds.has(row.id));
        return next.length === current.length ? current : next;
      });
      setLibraryPreviewStates((current) => {
        let changed = false;
        const next = { ...current };
        for (const workspaceId of deletedWorkspaceIds) {
          if (workspaceId in next) {
            delete next[workspaceId];
            changed = true;
          }
        }
        return changed ? next : current;
      });
      setLibraryTranslationSnapshots((current) => {
        let changed = false;
        const next = { ...current };
        for (const workspaceId of deletedWorkspaceIds) {
          if (workspaceId in next) {
            delete next[workspaceId];
            changed = true;
          }
        }
        return changed ? next : current;
      });
      setSelectedLibraryItemId((current) =>
        current && deletedWorkspaceIdSet.has(current) ? null : current,
      );
      useTabsStore.getState().closeReaderTabsByDocumentIds(deletedWorkspaceIds);
    };

    const refreshOpenPapers = () => {
      const ids = new Set(useTabsStore.getState().tabs.flatMap(tab =>
        tab.type === 'reader' && tab.documentId.startsWith('native-library:') ? [tab.documentId] : []));
      for (const id of ids) {
        void paperReads.read(id.slice('native-library:'.length)).then(paper => {
          if (paper) emitNativePaperUpdated(paper);
        }).catch(() => undefined);
      }
    };
    window.addEventListener(LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT, handleRagMembershipUpdated);
    window.addEventListener(LIBRARY_PAPERS_DELETED_EVENT, handleLibraryPapersDeleted);
    window.addEventListener(EXTERNAL_LIBRARY_WRITE_EVENT, refreshOpenPapers);
    return () => {
      window.removeEventListener(LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT, handleRagMembershipUpdated);
      window.removeEventListener(LIBRARY_PAPERS_DELETED_EVENT, handleLibraryPapersDeleted);
      window.removeEventListener(EXTERNAL_LIBRARY_WRITE_EVENT, refreshOpenPapers);
      unsubscribePapers();
    };
  }, [
    librarySettings?.storageDir,
    paperReads,
    ragLibraryDirtyRef,
    rememberPaper,
    setLibraryPreviewStates,
    setLibraryTranslationSnapshots,
    setNativeLibraryItems,
    setRagLibraryItems,
    setSelectedLibraryItemId,
  ]);

  return {
    readPaperById, rememberPaper, notePaperCandidates, latestPapers, resolvedLibraryPapers,
    libraryCategories,
  };
}
