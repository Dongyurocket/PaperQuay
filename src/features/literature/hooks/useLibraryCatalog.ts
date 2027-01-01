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
import {
  getLibraryPaperSummary,
  initializeLiteratureLibrary,
  listLibraryCategories,
  queryLibraryPapers,
} from '../../../services/library';
import type {
  LibrarySettings,
  LibraryTagCount,
  LiteratureCategory,
  LiteraturePaper,
} from '../../../types/library';
import type { LiteraturePaperListStatus } from '../components/LiteraturePaperList';
import type { LibraryFilterState } from '../libraryFilters';
import { buildPaperQuery, matchesDemoLibraryFilters } from '../libraryFilters';
import { flattenCategories, type FlatLiteratureCategory } from '../literatureUi';
import {
  filterDemoPapers,
  mergePaperListSummary,
  resolveSelectedPaperId,
  type LiteratureLibraryDemoState,
} from '../literatureLibraryUtils';
import type { LibraryReadingUpdatedEventDetail } from '../libraryEvents';
import { newestPaperSnapshot, reconcilePaperQuery } from '../nativePaperSnapshots';
import { useLibraryFilters } from '../useLibraryFilters';
import { useLibraryQueryRefresh } from '../useLibraryQueryRefresh';
import { loadLibraryFirstScreen } from '../libraryFirstScreen';
import { waitForPaneResizeEnd } from '../../../ui/paneResizeSession';
import { removePaperHistory } from '../../../utils/paperHistory';
import {
  createRefreshingGate,
  paperQueryConditionsKey,
  resolveRefreshedSelection,
  shouldRefreshForMineruDiscovery,
  shouldSkipDebouncedQuery,
  type DebouncedQuerySkip,
} from '../libraryQueryPolicy';
import {
  PAPER_PAGE_SIZE,
  PAPER_SORT_STORAGE_KEY,
  applyNativePaperMutation,
  fetchAllLibraryPapers,
  getNativePaperContentRevision,
  loadPaperSortState,
  type NativePaperMutation,
  type PaperSortState,
} from './libraryCatalogMutations';
import { useLibraryMineruStatus } from './useLibraryMineruStatus';
import { useLibraryNativeEvents } from './useLibraryNativeEvents';

export {
  PAPER_PAGE_SIZE,
  fetchAllLibraryPapers,
  resolveSqlMineruStatus,
  type LiteraturePaperSortBy,
  type LiteraturePaperSortDirection,
  type PaperSortState,
  type SqlMineruStatus,
} from './libraryCatalogMutations';

type LocaleText = (zh: string, en: string) => string;

export interface LibraryCatalogOptions {
  demoLibrary: LiteratureLibraryDemoState | null;
  mineruCacheDir: string;
  autoLoadSiblingJson: boolean;
  l: LocaleText;
  onPaperStatusesChange?: (statuses: Record<string, LiteraturePaperListStatus>) => void;
}

export interface LibraryCatalog {
  demoMode: boolean;
  settings: LibrarySettings | null;
  setSettings: Dispatch<SetStateAction<LibrarySettings | null>>;
  categories: LiteratureCategory[];
  setCategories: Dispatch<SetStateAction<LiteratureCategory[]>>;
  papers: LiteraturePaper[];
  setPapers: Dispatch<SetStateAction<LiteraturePaper[]>>;
  papersRef: MutableRefObject<LiteraturePaper[]>;
  papersTotal: number;
  setPapersTotal: Dispatch<SetStateAction<number>>;
  /** null=未按 RAG 状态筛选；false=RAG 库不可用。 */
  ragStatusAvailable: boolean | null;
  papersLoadingMore: boolean;
  /** 后台刷新（分类/筛选/状态联动），与首次加载的 loading 区分。 */
  papersRefreshing: boolean;
  paperStatuses: Record<string, LiteraturePaperListStatus>;
  setPaperStatuses: Dispatch<SetStateAction<Record<string, LiteraturePaperListStatus>>>;
  loading: boolean;
  statusMessage: string;
  setStatusMessage: Dispatch<SetStateAction<string>>;
  error: string;
  setError: Dispatch<SetStateAction<string>>;
  searchQuery: string;
  setSearchQuery: Dispatch<SetStateAction<string>>;
  selectedCategoryId: string | null;
  setSelectedCategoryId: Dispatch<SetStateAction<string | null>>;
  selectedPaperId: string | null;
  setSelectedPaperId: Dispatch<SetStateAction<string | null>>;
  selectedCategory: LiteratureCategory | null;
  selectedPaper: LiteraturePaper | null;
  flatCategories: FlatLiteratureCategory[];
  libraryStorageDir: string;
  paperSort: PaperSortState;
  setPaperSort: Dispatch<SetStateAction<PaperSortState>>;
  filters: LibraryFilterState;
  setFilters: Dispatch<SetStateAction<LibraryFilterState>>;
  libraryTags: LibraryTagCount[];
  mineruIdKey: string;
  mineruPaperIds: string[];
  mineruDiscoveryVersion: number;
  allPapersSnapshotRef: MutableRefObject<LiteraturePaper[]>;
  papersQueryGenerationRef: MutableRefObject<number>;
  refreshPapers: (nextCategoryId?: string | null) => Promise<LiteraturePaper[]>;
  refreshAll: () => Promise<void>;
  refreshCurrentPageAndCategories: () => Promise<void>;
  loadMorePapers: () => Promise<void>;
  refreshMineruStatusesForPapers: (
    targetPapers: LiteraturePaper[],
    shouldCancel?: () => boolean,
  ) => Promise<void>;
  resolveDemoPapers: (nextCategoryId?: string | null) => LiteraturePaper[];
  /** 分类查询已直接发出：登记条件键，让条件一致的防抖查询跳过（分类动作复用）。 */
  markCategoryQueryHandled: (categoryId: string | null) => void;
  handleSelectCategory: (categoryId: string) => void;
  reloadAfterPaperUpdate: (updatedPaper: LiteraturePaper) => Promise<void>;
  showDemoLockedMessage: () => void;
}

/**
 * 文献库目录数据：初始化、分类、筛选查询、分页、刷新、MinerU 状态与设置。
 * 门面 Hook 保持原有回调依赖、导出契约与 effect 顺序，内部委托 MinerU 探测与原生事件同步。
 */
export function useLibraryCatalog({
  demoLibrary,
  mineruCacheDir,
  autoLoadSiblingJson,
  l,
  onPaperStatusesChange,
}: LibraryCatalogOptions): LibraryCatalog {
  const demoMode = Boolean(demoLibrary);
  const [settings, setSettings] = useState<LibrarySettings | null>(null);
  const [categories, setCategories] = useState<LiteratureCategory[]>([]);
  const [papers, setPapers] = useState<LiteraturePaper[]>([]);
  // SQL 分页（P2-1）：papers 是「当前筛选结果」的已加载前缀；papersTotal 是完整匹配数。
  const [papersTotal, setPapersTotal] = useState(0);
  const [ragStatusAvailable, setRagStatusAvailable] = useState<boolean | null>(null);
  const [papersLoadingMore, setPapersLoadingMore] = useState(false);
  // 首次加载走 loading；后台刷新单独标记，避免把整页骨架屏重新打开。
  const [papersRefreshing, setPapersRefreshing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [statusMessage, setStatusMessage] = useState('');
  const [error, setError] = useState('');
  const [paperSort, setPaperSort] = useState(loadPaperSortState);
  const mineruDiscoveryHandledVersionRef = useRef(0);
  const papersRef = useRef<LiteraturePaper[]>([]);
  const papersQueryGenerationRef = useRef(0);
  const nativePaperRevisionSequenceRef = useRef(0);
  const nativePaperRevisionsRef = useRef(new Map<string, number>());
  const nativePaperMutationsRef = useRef(new Map<string, NativePaperMutation>());
  const readingUpdateRevisionRef = useRef(new Map<string, number>());
  // init/refreshAll 拉取的全量文献快照，供 MinerU 状态检查复用，避免启动时重复全库查询。
  const allPapersSnapshotRef = useRef<LiteraturePaper[]>([]);

  useEffect(() => {
    papersRef.current = papers;
  }, [papers]);

  const libraryStorageDir = settings?.storageDir ?? '';

  const {
    paperStatuses,
    setPaperStatuses,
    mineruDiscoveryVersion,
    checkedMineruPaperIdsRef,
    refreshMineruStatusesForPapers,
  } = useLibraryMineruStatus({
    demoLibrary,
    loading,
    mineruCacheDir,
    autoLoadSiblingJson,
    libraryStorageDir,
    papersRef,
    allPapersSnapshotRef,
    nativePaperRevisionsRef,
    onPaperStatusesChange,
  });

  const [selectedCategoryId, setSelectedCategoryId] = useState<string | null>(null);
  const selectedCategoryIdRef = useRef<string | null>(null);
  // 渲染期同步：处理函数（如双击分类）和初始化 effect 都能读到已提交的分类。
  selectedCategoryIdRef.current = selectedCategoryId;
  const [selectedPaperId, setSelectedPaperId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const { filters, setFilters, libraryTags, mineruIdKey, mineruPaperIds } = useLibraryFilters({
    demoPapers: demoLibrary?.papers, categories, paperStatuses,
  });

  const acceptFullQuery = useCallback((rows: LiteraturePaper[], visible: LiteraturePaper[]) => {
    const full = reconcilePaperQuery(visible, reconcilePaperQuery(allPapersSnapshotRef.current, rows));
    allPapersSnapshotRef.current = full;
    if (full.length === 0) return;
    const fullById = new Map(full.map((paper) => [paper.id, paper]));
    setPapers((current) => {
      if (current.length === 0) return current;
      let changed = false;
      const next = current.map((paper) => {
        const fresh = fullById.get(paper.id);
        if (!fresh) return paper;
        const resolved = newestPaperSnapshot(paper, fresh);
        if (resolved !== paper) changed = true;
        return resolved;
      });
      return changed ? next : current;
    });
  }, []);

  // 首屏初始化时用最新筛选状态构造第一页查询；用户若在初始化期间改筛选，
  // 后面的 180ms 防抖查询会以新条件覆盖，不会把旧条件写回状态。
  const queryStateRef = useRef({ filters, paperSort, searchQuery, mineruPaperIds, selectedCategoryId });
  queryStateRef.current = { filters, paperSort, searchQuery, mineruPaperIds, selectedCategoryId };
  // 只由用户筛选/排序/搜索/分类变化驱动查询；MinerU 后台状态发现不进入该键。
  const queryConditionsKey = useMemo(
    () => paperQueryConditionsKey(filters, paperSort, searchQuery, selectedCategoryId),
    [filters, paperSort, searchQuery, selectedCategoryId],
  );
  const skipNextDebouncedQueryRef = useRef<DebouncedQuerySkip | null>(null);
  // 并发刷新闸门：先结束的刷新不能清掉仍在运行刷新的状态提示。
  const refreshGateRef = useRef(createRefreshingGate());

  const flatCategories = useMemo(() => flattenCategories(categories), [categories]);
  const selectedCategory = useMemo(
    () => categories.find((category) => category.id === selectedCategoryId) ?? null,
    [categories, selectedCategoryId],
  );
  const selectedPaper = useMemo(
    () => papers.find((paper) => paper.id === selectedPaperId) ?? papers[0] ?? null,
    [papers, selectedPaperId],
  );

  const showDemoLockedMessage = useCallback(() => {
    setStatusMessage(
      l(
        '演示模式不允许修改真实文库。',
        'Demo mode does not allow changes to the real library.',
      ),
    );
  }, [l]);

  const resolveDemoPapers = useCallback(
    (nextCategoryId = selectedCategoryId) => {
      if (!demoLibrary) {
        return [];
      }

      return filterDemoPapers(demoLibrary, nextCategoryId, searchQuery)
        .filter((paper) => matchesDemoLibraryFilters(paper, filters, mineruPaperIds));
    },
    [demoLibrary, filters, mineruPaperIds, searchQuery, selectedCategoryId],
  );
  const resolveDemoPapersRef = useRef(resolveDemoPapers);
  resolveDemoPapersRef.current = resolveDemoPapers;

  /**
   * 查询只读取最新状态 ref，保持回调身份稳定：后台 MinerU 状态发现不会
   * 因为 `mineruPaperIds` 变化而反复触发全量重查。
   * source='status' 的刷新不推进查询代次，也不清空当前选择。
   */
  const refreshPapers = useCallback(
    async (
      nextCategoryId?: string | null,
      options: { source?: 'user' | 'status'; preserveSelection?: boolean } = {},
    ) => {
      const queryState = queryStateRef.current;
      const categoryId = nextCategoryId === undefined
        ? queryState.selectedCategoryId
        : nextCategoryId;
      if (demoLibrary) {
        const nextPapers = resolveDemoPapersRef.current(categoryId);

        setPapers(nextPapers);
        setPapersTotal(nextPapers.length);
        setSelectedPaperId((current) => resolveSelectedPaperId(current, nextPapers));
        return nextPapers;
      }

      const isUserQuery = options.source !== 'status';
      const nativeRevisionAtStart = nativePaperRevisionSequenceRef.current;
      const generation = isUserQuery
        ? papersQueryGenerationRef.current + 1
        : papersQueryGenerationRef.current;
      if (isUserQuery) {
        papersQueryGenerationRef.current = generation;
      }
      await waitForPaneResizeEnd();
      setPapersRefreshing(true);
      refreshGateRef.current.begin();
      try {
        const result = await queryLibraryPapers({
          ...buildPaperQuery(
            queryState.filters,
            queryState.paperSort,
            categoryId,
            queryState.searchQuery,
          ),
          limit: PAPER_PAGE_SIZE,
          offset: 0,
        });
        await waitForPaneResizeEnd();
        if (generation !== papersQueryGenerationRef.current) {
          return result.papers;
        }
        const nextPapers = reconcilePaperQuery(allPapersSnapshotRef.current, result.papers).map((paper) =>
          applyNativePaperMutation(
            paper,
            nativeRevisionAtStart,
            nativePaperMutationsRef.current,
          ),
        );

        setPapers((current) => reconcilePaperQuery(current, nextPapers));
        setPapersTotal(result.total);
        setRagStatusAvailable(result.ragStatusAvailable ?? null);
        setSelectedPaperId((current) => resolveRefreshedSelection(
          current,
          nextPapers,
          options.preserveSelection === true,
          resolveSelectedPaperId,
        ));
        void refreshMineruStatusesForPapers(nextPapers);
        return nextPapers;
      } finally {
        await waitForPaneResizeEnd();
        if (refreshGateRef.current.end()) setPapersRefreshing(false);
      }
    },
    [demoLibrary, refreshMineruStatusesForPapers],
  );

  useLibraryQueryRefresh({
    enabled: !demoMode,
    ready: !loading,
    ragStatusActive: filters.ragStatus !== 'all',
    refreshPapers,
    listCategories: listLibraryCategories,
    setCategories,
    handleReadingUpdated: (detail: LibraryReadingUpdatedEventDetail | null) => {
      const paperId = detail?.paperId;
      if (!paperId) return false;
      // 阅读状态筛选/最近阅读/按最近阅读排序依赖成员资格或顺序：仍走全量重查。
      if (filters.readStatus || filters.recentlyRead || paperSort.sortBy === 'lastReadAt') {
        return false;
      }

      const generation = papersQueryGenerationRef.current;
      const readingRevision = (readingUpdateRevisionRef.current.get(paperId) ?? 0) + 1;
      readingUpdateRevisionRef.current.set(paperId, readingRevision);
      const nativeContentRevisionAtStart = getNativePaperContentRevision(
        paperId,
        nativePaperMutationsRef.current,
      );
      void getLibraryPaperSummary(paperId).then(async (summary) => {
        await waitForPaneResizeEnd();
        if (
          !summary ||
          generation !== papersQueryGenerationRef.current ||
          readingUpdateRevisionRef.current.get(paperId) !== readingRevision ||
          getNativePaperContentRevision(paperId, nativePaperMutationsRef.current) !==
            nativeContentRevisionAtStart
        ) {
          return;
        }
        const mergeReadingSummary = (paper: LiteraturePaper) => paper.id === paperId
          ? newestPaperSnapshot(paper, mergePaperListSummary(paper, summary))
          : paper;
        setPapers((current) => current.map(mergeReadingSummary));
        if (allPapersSnapshotRef.current.length > 0) {
          allPapersSnapshotRef.current = allPapersSnapshotRef.current.map(mergeReadingSummary);
        }
      }).catch((nextError) => {
        console.error('Failed to refresh paper reading summary', nextError);
        if (generation === papersQueryGenerationRef.current) {
          void refreshPapers().catch(() => {});
        }
      });
      return true;
    },
  });

  // 滚动接近底部时按当前筛选追加下一页；按 id 去重防止翻页期间并发写入造成重复行。
  const loadMorePapers = useCallback(async () => {
    if (demoLibrary || papersLoadingMore) return;

    const generation = papersQueryGenerationRef.current;
    const nativeRevisionAtStart = nativePaperRevisionSequenceRef.current;
    await waitForPaneResizeEnd();
    setPapersLoadingMore(true);
    try {
      const snapshot = papersRef.current;
      const result = await queryLibraryPapers({
        ...buildPaperQuery(filters, paperSort, selectedCategoryId, searchQuery),
        limit: PAPER_PAGE_SIZE,
        offset: snapshot.length,
      });
      await waitForPaneResizeEnd();
      if (generation !== papersQueryGenerationRef.current) {
        return;
      }

      const nextPage = reconcilePaperQuery(allPapersSnapshotRef.current, result.papers).map((paper) =>
        applyNativePaperMutation(
          paper,
          nativeRevisionAtStart,
          nativePaperMutationsRef.current,
        ),
      );
      if (nextPage.length === 0) {
        setPapersTotal(result.total);
        setRagStatusAvailable(result.ragStatusAvailable ?? null);
        return;
      }

      setPapers((current) => {
        const seen = new Set(current.map((paper) => paper.id));
        return [...current, ...nextPage.filter((paper) => !seen.has(paper.id))];
      });
      setPapersTotal(result.total);
      setRagStatusAvailable(result.ragStatusAvailable ?? null);
      // 分页追加的文献同样需要 MinerU 状态；checkedMineruPaperIdsRef 保证不重复检查。
      void refreshMineruStatusesForPapers(nextPage);
    } finally {
      await waitForPaneResizeEnd();
      setPapersLoadingMore(false);
    }
  }, [
    demoLibrary,
    paperSort,
    papersLoadingMore,
    filters,
    refreshMineruStatusesForPapers,
    searchQuery,
    selectedCategoryId,
  ]);

  const refreshAll = useCallback(async () => {
    if (demoLibrary) {
      const nextPapers = resolveDemoPapers();

      setSettings(demoLibrary.settings);
      setCategories(demoLibrary.categories);
      setPapers(nextPapers);
      setPapersTotal(nextPapers.length);
      setSelectedPaperId((current) => resolveSelectedPaperId(current, nextPapers));
      setStatusMessage(demoLibrary.statusMessage);
      return;
    }

    const prevKnownPaperIds = new Set<string>([
      ...allPapersSnapshotRef.current.map((paper) => paper.id),
      ...papersRef.current.map((paper) => paper.id),
    ]);
    const nativeRevisionAtStart = nativePaperRevisionSequenceRef.current;
    const [nextCategories, visiblePapers, allPapers] = await Promise.all([
      listLibraryCategories(),
      refreshPapers(),
      fetchAllLibraryPapers(),
    ]);
    await waitForPaneResizeEnd();

    const mergedAllPapers = allPapers.map((paper) =>
      applyNativePaperMutation(
        paper,
        nativeRevisionAtStart,
        nativePaperMutationsRef.current,
      ),
    );
    const activePaperIds = new Set(mergedAllPapers.map((paper) => paper.id));
    const deletedPaperIds: string[] = [];
    for (const previousId of prevKnownPaperIds) {
      if (!activePaperIds.has(previousId)) {
        deletedPaperIds.push(previousId);
        checkedMineruPaperIdsRef.current.delete(previousId);
        removePaperHistory(`native-library:${previousId}`);
      }
    }
    if (deletedPaperIds.length > 0) {
      const deletedSet = new Set(deletedPaperIds);
      setPaperStatuses((current) => {
        let changed = false;
        const next: Record<string, LiteraturePaperListStatus> = {};
        for (const [paperId, status] of Object.entries(current)) {
          if (deletedSet.has(paperId)) {
            changed = true;
            continue;
          }
          next[paperId] = status;
        }
        return changed ? next : current;
      });
    }
    acceptFullQuery(mergedAllPapers, visiblePapers);
    setCategories(nextCategories);

    // 解析状态可见项优先：当前列表页排在前面先检查，其余条目后台分批补齐。
    const visiblePaperIds = new Set(visiblePapers.map((paper) => paper.id));
    const prioritizedPapers = [
      ...visiblePapers,
      ...mergedAllPapers.filter((paper) => !visiblePaperIds.has(paper.id)),
    ];
    void refreshMineruStatusesForPapers(prioritizedPapers);
  }, [
    acceptFullQuery,
    checkedMineruPaperIdsRef,
    demoLibrary,
    refreshMineruStatusesForPapers,
    refreshPapers,
    resolveDemoPapers,
    setPaperStatuses,
  ]);

  /**
   * 增量刷新路径（D-P1-6）：常规单篇/批量元数据更新（收藏、分档、标签、分类移动、RAG 开关、译版语言）
   * 仅刷新当前页文献与分类计数，避免 1,000–5,000 篇大库每次例行编辑都触发全库扫描；
   * 若当前启用了 MinerU 解析筛选，则回退到全量对账。
   */
  const refreshCurrentPageAndCategories = useCallback(async () => {
    if (demoLibrary || queryStateRef.current.filters.mineruParsed) {
      await refreshAll();
      return;
    }

    const [nextCategories] = await Promise.all([
      listLibraryCategories(),
      refreshPapers(),
    ]);
    await waitForPaneResizeEnd();
    setCategories(nextCategories);
  }, [demoLibrary, refreshAll, refreshPapers]);

  useLibraryNativeEvents({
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
  });

  useEffect(() => {
    try {
      localStorage.setItem(PAPER_SORT_STORAGE_KEY, JSON.stringify(paperSort));
    } catch {
    }
  }, [paperSort]);

  const lRef = useRef(l);
  lRef.current = l;
  const refreshMineruStatusesForPapersRef = useRef(refreshMineruStatusesForPapers);
  refreshMineruStatusesForPapersRef.current = refreshMineruStatusesForPapers;

  useEffect(() => {
    let cancelled = false;

    void (async () => {
      setLoading(true);
      setError('');

      try {
        if (demoLibrary) {
          const allCategory = demoLibrary.categories.find((category) => category.systemKey === 'all');
          const currentCategoryId = selectedCategoryIdRef.current;
          const nextSelectedCategoryId =
            currentCategoryId &&
            demoLibrary.categories.some((category) => category.id === currentCategoryId)
              ? currentCategoryId
              : allCategory?.id ?? demoLibrary.categories[0]?.id ?? null;
          const nextPapers = filterDemoPapers(
            demoLibrary,
            nextSelectedCategoryId,
            queryStateRef.current.searchQuery,
          );

          if (cancelled) {
            return;
          }

          setSettings(demoLibrary.settings);
          setCategories(demoLibrary.categories);
          setSelectedCategoryId(nextSelectedCategoryId);
          setPapers(nextPapers);
          setSelectedPaperId(nextPapers[0]?.id ?? null);
          setStatusMessage(demoLibrary.statusMessage);
          return;
        }

        const queryState = queryStateRef.current;
        const nativeRevisionAtStart = nativePaperRevisionSequenceRef.current;
        // 首屏只拉第一页：library_init 不再携带整库快照。
        const { snapshot, categoryId: initialCategoryId, page: initialPage } = await loadLibraryFirstScreen({
          initialize: initializeLiteratureLibrary,
          query: queryLibraryPapers,
          buildRequest: (categoryId) => buildPaperQuery(
            queryState.filters,
            queryState.paperSort,
            categoryId,
            queryState.searchQuery,
          ),
          pageSize: PAPER_PAGE_SIZE,
        });
        await waitForPaneResizeEnd();

        if (cancelled) {
          return;
        }

        // 初始化已完成第一页查询；记录这次查询真正使用的条件（分类是
        // loadLibraryFirstScreen 解析出的 initialCategoryId，不是挂载时的 null）。
        // loading=false 后的防抖查询只有条件一致时才跳过。
        skipNextDebouncedQueryRef.current = {
          kind: 'first-screen',
          conditionKey: paperQueryConditionsKey(
            queryState.filters,
            queryState.paperSort,
            queryState.searchQuery,
            initialCategoryId,
          ),
        };
        const initialPapers = initialPage.papers.map((paper) =>
          applyNativePaperMutation(
            paper,
            nativeRevisionAtStart,
            nativePaperMutationsRef.current,
          ),
        );
        setSettings(snapshot.settings);
        setCategories(snapshot.categories);
        setSelectedCategoryId(initialCategoryId);
        setPapers((current) => reconcilePaperQuery(current, initialPapers));
        setPapersTotal(initialPage.total);
        setRagStatusAvailable(initialPage.ragStatusAvailable ?? null);
        setSelectedPaperId(resolveSelectedPaperId(null, initialPapers));
        setStatusMessage(lRef.current('文献库已就绪', 'Library is ready'));
        allPapersSnapshotRef.current = [];

        if (queryState.filters.mineruParsed) {
          // 只有该筛选需要全库解析状态；延迟到首屏第一页之后按需补齐，
          // 常规首屏不承担全库水合。
          const allPapersNativeRevisionAtStart = nativePaperRevisionSequenceRef.current;
          void fetchAllLibraryPapers().then(async (allPapers) => {
            await waitForPaneResizeEnd();
            if (cancelled) return;
            const mergedAllPapers = allPapers.map((paper) =>
              applyNativePaperMutation(
                paper,
                allPapersNativeRevisionAtStart,
                nativePaperMutationsRef.current,
              ),
            );
            acceptFullQuery(mergedAllPapers, papersRef.current);
            void refreshMineruStatusesForPapersRef.current(
              mergedAllPapers,
              () => cancelled,
              snapshot.settings.storageDir ?? '',
            );
          }).catch((nextError) => {
            console.error('Failed to load papers for the MinerU filter', nextError);
          });
        }
      } catch (nextError) {
        await waitForPaneResizeEnd();
        if (!cancelled) {
          const message =
            nextError instanceof Error
              ? nextError.message
              : lRef.current('初始化文献库失败', 'Failed to initialize the library');
          setError(message);
          setStatusMessage(message);
        }
      } finally {
        await waitForPaneResizeEnd();
        if (!cancelled) {
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [acceptFullQuery, demoLibrary]);

  useEffect(() => {
    if (loading) {
      return;
    }

    if (skipNextDebouncedQueryRef.current) {
      const skip = skipNextDebouncedQueryRef.current;
      skipNextDebouncedQueryRef.current = null;
      if (shouldSkipDebouncedQuery({ skip, currentKey: queryConditionsKey })) {
        return;
      }
      // 首屏条件已变化：继续走下面的防抖查询，以用户的新条件覆盖首屏结果。
    }

    const timer = window.setTimeout(() => {
      void refreshPapers().catch((nextError) => {
        const message =
          nextError instanceof Error ? nextError.message : l('搜索文献失败', 'Failed to search papers');
        setError(message);
      });
    }, 180);

    return () => window.clearTimeout(timer);
  }, [loading, l, queryConditionsKey, refreshPapers]);

  // MinerU「已解析」筛选的用户条件（是否勾选）由上面的防抖查询处理；
  // 后台状态发现完成后只补一次尾部查询，避免每一批 stat 都重置结果集
  // 或清空当前选择。未开启该筛选时，状态发现只合并 paperStatuses。
  useEffect(() => {
    if (loading) {
      return;
    }

    if (!filters.mineruParsed) {
      mineruDiscoveryHandledVersionRef.current = mineruDiscoveryVersion;
      return;
    }

    if (!shouldRefreshForMineruDiscovery({
      loading,
      mineruParsed: filters.mineruParsed,
      discoveryVersion: mineruDiscoveryVersion,
      handledVersion: mineruDiscoveryHandledVersionRef.current,
    })) {
      return;
    }

    mineruDiscoveryHandledVersionRef.current = mineruDiscoveryVersion;
    void refreshPapers(undefined, { source: 'status', preserveSelection: true }).catch((nextError) => {
      const message =
        nextError instanceof Error ? nextError.message : l('刷新文献状态失败', 'Failed to refresh paper status');
      setError(message);
    });
  }, [filters.mineruParsed, loading, l, mineruDiscoveryVersion, refreshPapers]);

  /**
   * 分类查询已经直接发出：登记本次查询的条件键，供随后的防抖 effect 在条件一致时跳过。
   * 分类点击与分类动作（创建/删除/拖放分配）都在 setSelectedCategoryId + refreshPapers
   * 之前调用；条件键随后变化（筛选/搜索/排序）时 skip 会被丢弃并正常重查。
   */
  const markCategoryQueryHandled = useCallback((categoryId: string | null) => {
    const queryState = queryStateRef.current;
    skipNextDebouncedQueryRef.current = {
      kind: 'conditions',
      conditionKey: paperQueryConditionsKey(
        queryState.filters,
        queryState.paperSort,
        queryState.searchQuery,
        categoryId,
      ),
    };
  }, []);

  const handleSelectCategory = (categoryId: string) => {
    // 点击当前已选分类时状态与查询条件都未变化：不写 skip、不改 error、不发请求。
    // 同步 ref 保证同一事件循环内的重复调用（双击）也立即返回。
    if (selectedCategoryIdRef.current === categoryId) {
      return;
    }
    selectedCategoryIdRef.current = categoryId;
    // 分类点击已经直接查询；只跳过与本次查询条件完全一致的随后防抖查询。
    markCategoryQueryHandled(categoryId);
    setSelectedCategoryId(categoryId);
    setError('');
    void refreshPapers(categoryId).catch((nextError) => {
      const message =
        nextError instanceof Error
          ? nextError.message
          : l('读取分类文献失败', 'Failed to load category papers');
      setError(message);
      setStatusMessage(message);
    });
  };

  const reloadAfterPaperUpdate = async (updatedPaper: LiteraturePaper) => {
    const nativeRevisionAtStart = nativePaperRevisionSequenceRef.current;
    const generation = papersQueryGenerationRef.current + 1;
    papersQueryGenerationRef.current = generation;
    const [nextCategories, queryResult] = await Promise.all([
      listLibraryCategories(),
      queryLibraryPapers({
        ...buildPaperQuery(filters, paperSort, selectedCategoryId, searchQuery),
        limit: PAPER_PAGE_SIZE,
        offset: 0,
      }),
    ]);
    await waitForPaneResizeEnd();

    if (generation !== papersQueryGenerationRef.current) {
      return;
    }

    const nextPapers = reconcilePaperQuery(allPapersSnapshotRef.current, queryResult.papers).map((paper) =>
      applyNativePaperMutation(
        paper,
        nativeRevisionAtStart,
        nativePaperMutationsRef.current,
      ),
    );
    setCategories(nextCategories);
    setPapers((current) => reconcilePaperQuery(current, nextPapers));
    setPapersTotal(queryResult.total);
    setSelectedPaperId(
      nextPapers.some((paper) => paper.id === updatedPaper.id)
        ? updatedPaper.id
        : nextPapers[0]?.id ?? null,
    );
  };

  return {
    demoMode,
    settings,
    setSettings,
    categories,
    setCategories,
    papers,
    setPapers,
    papersRef,
    papersTotal,
    setPapersTotal,
    ragStatusAvailable,
    papersLoadingMore,
    papersRefreshing,
    paperStatuses,
    setPaperStatuses,
    loading,
    statusMessage,
    setStatusMessage,
    error,
    setError,
    searchQuery,
    setSearchQuery,
    selectedCategoryId,
    setSelectedCategoryId,
    selectedPaperId,
    setSelectedPaperId,
    selectedCategory,
    selectedPaper,
    flatCategories,
    libraryStorageDir,
    paperSort,
    setPaperSort,
    filters,
    setFilters,
    libraryTags,
    mineruIdKey,
    mineruPaperIds,
    mineruDiscoveryVersion,
    allPapersSnapshotRef,
    papersQueryGenerationRef,
    refreshPapers,
    refreshAll,
    refreshCurrentPageAndCategories,
    loadMorePapers,
    refreshMineruStatusesForPapers,
    resolveDemoPapers,
    markCategoryQueryHandled,
    handleSelectCategory,
    reloadAfterPaperUpdate,
    showDemoLockedMessage,
  };
}
