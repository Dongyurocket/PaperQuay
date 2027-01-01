import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import {
  countLibraryPapers,
  createSavedLibraryView,
  deleteSavedLibraryView,
  listSavedLibraryViews,
  updateSavedLibraryView,
} from '../../../services/library';
import type { SavedLibraryView } from '../../../types/library';
import { EXTERNAL_LIBRARY_WRITE_EVENT } from '../../../services/externalWrite';
import { RAG_INDEX_STATUS_UPDATED_EVENT } from '../../../services/ragIndexStatus';
import {
  LIBRARY_CATEGORIES_UPDATED_EVENT,
  LIBRARY_PAPERS_DELETED_EVENT,
  LIBRARY_PAPERS_IMPORTED_EVENT,
  LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT,
  LIBRARY_READING_UPDATED_EVENT,
  NATIVE_PAPER_UPDATED_EVENT,
} from '../libraryEvents';
import { toast } from '../../../ui/toast';
import { isPaneResizeActive, RESIZE_END_EVENT } from '../../../ui/paneResizeSession';
import type { LiteratureLibraryDemoState } from '../literatureLibraryUtils';
import {
  computeDemoSmartViewCounts,
  createDefaultSmartViewPresets,
  fetchSmartViewCounts,
  parseSavedViewState,
  resolveSavedViewCategoryId,
  serializeSavedViewFilterJson,
  type BuiltInSmartView,
} from '../savedViewUtils';
import type { LibraryCatalog } from './useLibraryCatalog';

type LocaleText = (zh: string, en: string) => string;

export type SavedViewDialogState =
  | { mode: 'create' }
  | { mode: 'rename'; view: SavedLibraryView }
  | null;

export interface UseSavedLibraryViewsOptions {
  active: boolean;
  demoLibrary: LiteratureLibraryDemoState | null;
  demoMode: boolean;
  catalog: LibraryCatalog;
  l: LocaleText;
  setDialogBusy: Dispatch<SetStateAction<boolean>>;
}

export interface UseSavedLibraryViewsState {
  builtInSmartViews: BuiltInSmartView[];
  savedViews: SavedLibraryView[];
  smartViewCounts: Record<string, number>;
  activeSavedViewId: string | null;
  savedViewDialog: SavedViewDialogState;
  setSavedViewDialog: Dispatch<SetStateAction<SavedViewDialogState>>;
  clearActiveSavedView: () => void;
  handleSelectSavedView: (view: SavedLibraryView) => void;
  handleOpenCreateSavedView: () => void;
  handleSubmitSavedViewName: (name: string) => Promise<void>;
  handleUpdateSavedViewRules: (view: SavedLibraryView) => Promise<void>;
  handleDeleteSavedView: (view: SavedLibraryView) => Promise<void>;
}

/** 智能视图：内置预设、自定义保存视图、实时条目计数、完整条件保存/恢复与偏移清空高亮。 */
export function useSavedLibraryViews({
  active,
  demoLibrary,
  demoMode,
  catalog,
  l,
  setDialogBusy,
}: UseSavedLibraryViewsOptions): UseSavedLibraryViewsState {
  const {
    categories,
    papersTotal,
    selectedCategoryId,
    selectedPaper,
    searchQuery,
    setSearchQuery,
    paperSort,
    setPaperSort,
    filters,
    setFilters,
    mineruIdKey,
    mineruPaperIds,
    mineruDiscoveryVersion,
    handleSelectCategory,
    showDemoLockedMessage,
    setStatusMessage,
    setError,
  } = catalog;

  const [savedViews, setSavedViews] = useState<SavedLibraryView[]>([]);
  const [smartViewCounts, setSmartViewCounts] = useState<Record<string, number>>({});
  const [activeSavedViewId, setActiveSavedViewId] = useState<string | null>(null);
  const [savedViewDialog, setSavedViewDialog] = useState<SavedViewDialogState>(null);
  const [mutationVersion, setMutationVersion] = useState(0);

  useEffect(() => {
    if (demoMode || typeof window === 'undefined') return undefined;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const events = [
      LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT,
      NATIVE_PAPER_UPDATED_EVENT,
      LIBRARY_READING_UPDATED_EVENT,
      LIBRARY_PAPERS_IMPORTED_EVENT,
      LIBRARY_PAPERS_DELETED_EVENT,
      LIBRARY_CATEGORIES_UPDATED_EVENT,
      EXTERNAL_LIBRARY_WRITE_EVENT,
      RAG_INDEX_STATUS_UPDATED_EVENT,
    ];
    let pendingDuringResize = false;
    const schedule = () => {
      if (isPaneResizeActive()) {
        pendingDuringResize = true;
        return;
      }
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        if (isPaneResizeActive()) {
          pendingDuringResize = true;
          return;
        }
        setMutationVersion((value) => value + 1);
      }, 120);
    };
    const handleResizeEnd = () => {
      if (!pendingDuringResize || isPaneResizeActive()) return;
      pendingDuringResize = false;
      schedule();
    };
    for (const eventName of events) {
      window.addEventListener(eventName, schedule);
    }
    window.addEventListener(RESIZE_END_EVENT, handleResizeEnd);
    return () => {
      if (timer !== null) clearTimeout(timer);
      for (const eventName of events) {
        window.removeEventListener(eventName, schedule);
      }
      window.removeEventListener(RESIZE_END_EVENT, handleResizeEnd);
    };
  }, [demoMode]);

  const builtInSmartViews = useMemo(() => createDefaultSmartViewPresets(l), [l]);
  const allSmartViews = useMemo(
    () => [...builtInSmartViews, ...savedViews],
    [builtInSmartViews, savedViews],
  );
  const categoriesRef = useRef(categories);
  categoriesRef.current = categories;
  const mineruPaperIdsRef = useRef(mineruPaperIds);
  mineruPaperIdsRef.current = mineruPaperIds;
  const categoriesSignature = useMemo(
    () => categories.map((category) => `${category.id}:${category.paperCount}`).join('|'),
    [categories],
  );
  const smartViewsSignature = useMemo(
    () => allSmartViews.map((view) => `${view.id}:${view.filterJson}:${view.sortBy ?? ''}:${view.sortDirection ?? ''}`).join('|'),
    [allSmartViews],
  );
  const allSmartViewsRef = useRef(allSmartViews);
  allSmartViewsRef.current = allSmartViews;

  const mergeCountsIfChanged = useCallback((next: Record<string, number>) => {
    setSmartViewCounts((current) => {
      const currentKeys = Object.keys(current);
      const nextKeys = Object.keys(next);
      if (
        currentKeys.length === nextKeys.length
        && nextKeys.every((key) => current[key] === next[key])
      ) {
        return current;
      }
      return next;
    });
  }, []);

  useEffect(() => {
    if (!active) return undefined;
    if (demoLibrary) {
      setSavedViews([]);
      return undefined;
    }
    let cancelled = false;
    void listSavedLibraryViews()
      .then((views) => { if (!cancelled) setSavedViews(views); })
      .catch(() => { if (!cancelled) setSavedViews([]); });
    return () => { cancelled = true; };
  }, [active, demoLibrary]);

  useEffect(() => {
    if (!active) return undefined;
    if (demoLibrary) {
      mergeCountsIfChanged(
        computeDemoSmartViewCounts(allSmartViewsRef.current, demoLibrary, mineruPaperIdsRef.current),
      );
      return undefined;
    }
    let cancelled = false;
    void fetchSmartViewCounts(
      allSmartViewsRef.current,
      categoriesRef.current,
      mineruPaperIdsRef.current,
      countLibraryPapers,
    )
      .then((counts) => { if (!cancelled) mergeCountsIfChanged(counts); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [
    active,
    categoriesSignature,
    demoLibrary,
    mergeCountsIfChanged,
    mineruDiscoveryVersion,
    mineruIdKey,
    mutationVersion,
    papersTotal,
    selectedPaper?.updatedAt,
    smartViewsSignature,
  ]);

  const clearActiveSavedView = useCallback(() => {
    setActiveSavedViewId(null);
  }, []);

  const handleSelectSavedView = useCallback((view: SavedLibraryView) => {
    const parsed = parseSavedViewState(view);
    setFilters(parsed.filters);
    setSearchQuery(parsed.searchQuery);
    if (parsed.sortBy) {
      setPaperSort({
        sortBy: parsed.sortBy,
        sortDirection: parsed.sortDirection === 'asc' ? 'asc' : 'desc',
      });
    }
    const targetCategoryId = resolveSavedViewCategoryId(parsed.categoryId, categories);
    if (targetCategoryId && selectedCategoryId !== targetCategoryId) {
      handleSelectCategory(targetCategoryId);
    }
    setActiveSavedViewId(view.id);
    setStatusMessage(l(`已应用智能视图：${view.name}`, `Applied Smart View: ${view.name}`));
  }, [categories, handleSelectCategory, l, selectedCategoryId, setFilters, setPaperSort, setSearchQuery, setStatusMessage]);

  const handleOpenCreateSavedView = useCallback(() => {
    if (demoMode) {
      showDemoLockedMessage();
      return;
    }
    setSavedViewDialog({ mode: 'create' });
  }, [demoMode, showDemoLockedMessage]);

  const handleSubmitSavedViewName = useCallback(async (name: string) => {
    if (!savedViewDialog) return;
    setDialogBusy(true);
    setError('');
    try {
      if (savedViewDialog.mode === 'create') {
        const created = await createSavedLibraryView({
          name,
          filterJson: serializeSavedViewFilterJson({ filters, categoryId: selectedCategoryId, searchQuery }),
          sortBy: paperSort.sortBy,
          sortDirection: paperSort.sortDirection,
        });
        setSavedViews(await listSavedLibraryViews());
        setActiveSavedViewId(created.id);
        const msg = l(`已保存智能视图：${created.name}`, `Saved Smart View: ${created.name}`);
        setStatusMessage(msg);
        toast.success(msg);
      } else {
        await updateSavedLibraryView({ id: savedViewDialog.view.id, name });
        setSavedViews(await listSavedLibraryViews());
        const msg = l(`已重命名视图：${name}`, `Renamed Smart View: ${name}`);
        setStatusMessage(msg);
        toast.success(msg);
      }
      setSavedViewDialog(null);
    } catch (nextError) {
      const msg = nextError instanceof Error ? nextError.message : l('保存视图失败', 'Failed to save view');
      setError(msg);
      toast.error(msg);
    } finally {
      setDialogBusy(false);
    }
  }, [filters, l, paperSort.sortBy, paperSort.sortDirection, savedViewDialog, searchQuery, selectedCategoryId, setDialogBusy, setError, setStatusMessage]);

  const handleUpdateSavedViewRules = useCallback(async (view: SavedLibraryView) => {
    if (demoMode) {
      showDemoLockedMessage();
      return;
    }
    try {
      await updateSavedLibraryView({
        id: view.id,
        filterJson: serializeSavedViewFilterJson({ filters, categoryId: selectedCategoryId, searchQuery }),
        sortBy: paperSort.sortBy,
        sortDirection: paperSort.sortDirection,
      });
      setSavedViews(await listSavedLibraryViews());
      setActiveSavedViewId(view.id);
      const msg = l(`已更新视图「${view.name}」的筛选规则`, `Updated rules for Smart View "${view.name}"`);
      setStatusMessage(msg);
      toast.success(msg);
    } catch (nextError) {
      const msg = nextError instanceof Error ? nextError.message : l('更新视图失败', 'Failed to update view');
      setError(msg);
      toast.error(msg);
    }
  }, [demoMode, filters, l, paperSort.sortBy, paperSort.sortDirection, searchQuery, selectedCategoryId, setError, setStatusMessage, showDemoLockedMessage]);

  const handleDeleteSavedView = useCallback(async (view: SavedLibraryView) => {
    if (demoMode) {
      showDemoLockedMessage();
      return;
    }
    try {
      await deleteSavedLibraryView(view.id);
      setSavedViews(await listSavedLibraryViews());
      setActiveSavedViewId((current) => (current === view.id ? null : current));
      const msg = l(`已删除智能视图：${view.name}`, `Deleted Smart View: ${view.name}`);
      setStatusMessage(msg);
      toast.success(msg);
    } catch (nextError) {
      const msg = nextError instanceof Error ? nextError.message : l('删除视图失败', 'Failed to delete view');
      setError(msg);
      toast.error(msg);
    }
  }, [demoMode, l, setError, setStatusMessage, showDemoLockedMessage]);

  return {
    builtInSmartViews,
    savedViews,
    smartViewCounts,
    activeSavedViewId,
    savedViewDialog,
    setSavedViewDialog,
    clearActiveSavedView,
    handleSelectSavedView,
    handleOpenCreateSavedView,
    handleSubmitSavedViewName,
    handleUpdateSavedViewRules,
    handleDeleteSavedView,
  };
}
