import type {
  ListPapersRequest,
  LiteratureCategory,
  LiteraturePaper,
  PaperTier,
  SavedLibraryView,
} from '../../types/library.ts';
import {
  buildPaperQuery,
  DEFAULT_LIBRARY_FILTERS,
  matchesDemoLibraryFilters,
  PAPER_TIERS,
  paperTierLabel,
  parseLibraryFilters,
  type LibraryFilterState,
} from './libraryFilters.ts';
import { filterDemoPapers, type LiteratureLibraryDemoState } from './literatureLibraryUtils.ts';

type LocaleText = (zh: string, en: string) => string;

export interface SmartViewStateSnapshot {
  filters: LibraryFilterState;
  categoryId: string | null;
  searchQuery: string;
}

export interface ParsedSavedViewState {
  filters: LibraryFilterState;
  /** undefined 表示旧视图未记录分类，调用方默认回落至「所有文献」；null/string 表示显式记录的分类。 */
  categoryId: string | null | undefined;
  searchQuery: string;
  sortBy: ListPapersRequest['sortBy'] | null;
  sortDirection: 'asc' | 'desc' | null;
}

export interface BuiltInSmartView extends SavedLibraryView {
  isPreset: true;
  presetKey: 'unread' | 'parsed' | 'high-priority';
}

export function serializeSavedViewFilterJson(state: SmartViewStateSnapshot): string {
  return JSON.stringify({
    ...state.filters,
    categoryId: state.categoryId ?? null,
    searchQuery: state.searchQuery ?? '',
  });
}

export function parseSavedViewState(
  view: Pick<SavedLibraryView, 'filterJson' | 'sortBy' | 'sortDirection'>,
): ParsedSavedViewState {
  const filters = parseLibraryFilters(view.filterJson);
  let categoryId: string | null | undefined;
  let searchQuery = '';

  try {
    const raw = JSON.parse(view.filterJson) as Record<string, unknown>;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      if ('categoryId' in raw) {
        categoryId = typeof raw.categoryId === 'string' && raw.categoryId.trim()
          ? raw.categoryId.trim()
          : null;
      }
      if (typeof raw.searchQuery === 'string') {
        searchQuery = raw.searchQuery;
      }
    }
  } catch {
    // 保留 parseLibraryFilters 的默认兜底。
  }

  return {
    filters,
    categoryId,
    searchQuery,
    sortBy: view.sortBy ?? null,
    sortDirection: view.sortDirection ?? null,
  };
}

export function resolveSavedViewCategoryId(
  savedCategoryId: string | null | undefined,
  categories: readonly Pick<LiteratureCategory, 'id' | 'systemKey'>[],
): string | null {
  if (savedCategoryId && categories.some((category) => category.id === savedCategoryId)) {
    return savedCategoryId;
  }
  const allCategory = categories.find((category) => category.systemKey === 'all');
  return allCategory?.id ?? null;
}

export function createDefaultSmartViewPresets(l: LocaleText): BuiltInSmartView[] {
  const makePreset = (
    presetKey: BuiltInSmartView['presetKey'],
    name: string,
    filterPatch: Partial<LibraryFilterState>,
    sortBy: ListPapersRequest['sortBy'] | null = null,
    sortDirection: 'asc' | 'desc' | null = null,
    sortOrder = 0,
  ): BuiltInSmartView => {
    const filters: LibraryFilterState = {
      ...DEFAULT_LIBRARY_FILTERS,
      tagIds: [],
      excludeTagIds: [],
      tiers: [],
      itemTypes: [],
      ...filterPatch,
    };
    return {
      id: `preset:${presetKey}`,
      name,
      filterJson: serializeSavedViewFilterJson({ filters, categoryId: null, searchQuery: '' }),
      filters: filters as unknown as Record<string, unknown>,
      sortBy,
      sortDirection,
      pinned: true,
      sortOrder,
      createdAt: 0,
      updatedAt: 0,
      isPreset: true,
      presetKey,
    };
  };

  return [
    makePreset('unread', l('未读文献', 'Unread'), { readStatus: 'unread' }, null, null, 0),
    makePreset('parsed', l('MinerU 已解析', 'MinerU Parsed'), { mineruParsed: true }, null, null, 1),
    makePreset(
      'high-priority',
      l('高优先级（T1/T2）', 'High Priority (T1/T2)'),
      { tiers: ['T1', 'T2'] },
      'tier',
      'asc',
      2,
    ),
  ];
}

export function buildSavedViewCountQuery(
  view: Pick<SavedLibraryView, 'filterJson' | 'sortBy' | 'sortDirection'>,
  categories: readonly Pick<LiteratureCategory, 'id' | 'systemKey'>[],
  _mineruPaperIds?: string[],
): ListPapersRequest {
  const state = parseSavedViewState(view);
  const categoryId = resolveSavedViewCategoryId(state.categoryId, categories);
  // SQLite paper_processing_status 是全库权威真源；未启用 mineruParsed 筛选时
  // 渲染层不会构造全量 mineruPaperIds，直接走 SQL mineruParsed: true 避免侧边栏误报 0。
  return buildPaperQuery(
    state.filters,
    {
      sortBy: state.sortBy ?? 'manual',
      sortDirection: state.sortDirection ?? 'asc',
    },
    categoryId,
    state.searchQuery,
    undefined,
  );
}

export function computeDemoSmartViewCounts(
  views: readonly SavedLibraryView[],
  demoLibrary: LiteratureLibraryDemoState,
  mineruPaperIds: string[] = [],
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const view of views) {
    const state = parseSavedViewState(view);
    const categoryId = resolveSavedViewCategoryId(state.categoryId, demoLibrary.categories);
    const matched = filterDemoPapers(demoLibrary, categoryId, state.searchQuery)
      .filter((paper) => matchesDemoLibraryFilters(paper, state.filters, mineruPaperIds));
    counts[view.id] = matched.length;
  }
  return counts;
}

export async function fetchSmartViewCounts(
  views: readonly SavedLibraryView[],
  categories: readonly Pick<LiteratureCategory, 'id' | 'systemKey'>[],
  mineruPaperIds: string[],
  countPapers: (request: ListPapersRequest) => Promise<number>,
): Promise<Record<string, number>> {
  const entries = await Promise.all(
    views.map(async (view): Promise<[string, number] | null> => {
      try {
        const count = await countPapers(buildSavedViewCountQuery(view, categories, mineruPaperIds));
        return [view.id, count];
      } catch {
        return null;
      }
    }),
  );
  return Object.fromEntries(entries.filter((entry): entry is [string, number] => entry !== null));
}

export function getPaperTierOptions(l: LocaleText): Array<{ tier: PaperTier; label: string }> {
  return PAPER_TIERS.map((tier) => ({
    tier,
    label: paperTierLabel(tier, l),
  }));
}

export function isPaperTierMatch(paper: Pick<LiteraturePaper, 'tier'>, tier: PaperTier): boolean {
  return (paper.tier ?? null) === tier;
}
