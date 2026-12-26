import type {
  LibraryTagCount,
  ListPapersRequest,
  LiteraturePaper,
  PaperTier,
  PaperTierFilterValue,
} from '../../types/library.ts';

export const LIBRARY_FILTERS_STORAGE_KEY = 'paperquay-literature-filters-v1';
export type LibraryReadStatus = 'unread' | 'reading' | 'finished';
export type LibraryMembership = 'all' | 'included' | 'excluded';
export type LibraryRagStatusFilter = 'all' | 'ready' | 'stale' | 'pending' | 'failed' | 'none';
export type LibraryTagMatchMode = 'any' | 'all';

export const PAPER_TIERS: readonly PaperTier[] = ['T1', 'T2', 'T3', 'ref', 'archive'];
export const PAPER_TIER_FILTER_VALUES: readonly PaperTierFilterValue[] = ['T1', 'T2', 'T3', 'ref', 'archive', 'unassigned'];

export interface LibraryFilterState {
  favorite: boolean;
  recentlyRead: boolean;
  tagIds: string[];
  tagMatchMode: LibraryTagMatchMode;
  excludeTagIds: string[];
  tiers: PaperTierFilterValue[];
  yearFrom: number | null;
  yearTo: number | null;
  itemTypes: string[];
  readStatus: LibraryReadStatus | null;
  hasPdf: boolean;
  hasTranslatedPdf: boolean;
  missingFile: boolean;
  hasSummary: boolean;
  mineruParsed: boolean;
  source: '' | 'local' | 'zotero';
  ragMembership: LibraryMembership;
  ragStatus: LibraryRagStatusFilter;
}

export const DEFAULT_LIBRARY_FILTERS: LibraryFilterState = {
  favorite: false, recentlyRead: false, tagIds: [], tagMatchMode: 'any', excludeTagIds: [], tiers: [],
  yearFrom: null, yearTo: null, itemTypes: [], readStatus: null, hasPdf: false, hasTranslatedPdf: false,
  missingFile: false, hasSummary: false, mineruParsed: false, source: '', ragMembership: 'all',
  ragStatus: 'all',
};

export function serializeLibraryFilters(filters: LibraryFilterState): string {
  return JSON.stringify(filters);
}

export function parseLibraryFilters(value: string | null): LibraryFilterState {
  const fallback = (): LibraryFilterState => ({
    ...DEFAULT_LIBRARY_FILTERS,
    tagIds: [],
    excludeTagIds: [],
    tiers: [],
    itemTypes: [],
  });
  try {
    if (!value) return fallback();
    const item = JSON.parse(value) as Record<string, unknown>;
    if (!item || typeof item !== 'object' || Array.isArray(item)) return fallback();
    const booleans = ['favorite', 'recentlyRead', 'hasPdf', 'hasTranslatedPdf', 'missingFile', 'hasSummary', 'mineruParsed'];
    const strings = (candidate: unknown) => Array.isArray(candidate) && candidate.every((entry) => typeof entry === 'string' && entry.trim().length > 0);
    const year = (candidate: unknown) => candidate === null || (typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= 1000 && candidate <= 9999);
    // 旧版本没有 ragStatus / tagMatchMode / excludeTagIds / tiers：缺省回落默认值，保留用户已有筛选。
    const ragStatus = item.ragStatus ?? 'all';
    const tagMatchMode = item.tagMatchMode ?? 'any';
    const excludeTagIds = item.excludeTagIds ?? [];
    const tiers = item.tiers ?? [];
    if (booleans.some((key) => typeof item[key] !== 'boolean') || !strings(item.tagIds) || !strings(item.itemTypes)
      || !strings(excludeTagIds)
      || !Array.isArray(tiers) || !tiers.every((entry) => typeof entry === 'string' && (PAPER_TIER_FILTER_VALUES as readonly string[]).includes(entry))
      || !['any', 'all'].includes(tagMatchMode as string)
      || !year(item.yearFrom) || !year(item.yearTo)
      || (typeof item.yearFrom === 'number' && typeof item.yearTo === 'number' && item.yearFrom > item.yearTo)
      || ![null, 'unread', 'reading', 'finished'].includes(item.readStatus as LibraryReadStatus | null)
      || !['', 'local', 'zotero'].includes(item.source as string)
      || !['all', 'included', 'excluded'].includes(item.ragMembership as string)
      || !['all', 'ready', 'stale', 'pending', 'failed', 'none'].includes(ragStatus as string)) return fallback();
    return {
      favorite: item.favorite as boolean,
      recentlyRead: item.recentlyRead as boolean,
      tagIds: [...new Set(item.tagIds as string[])],
      tagMatchMode: tagMatchMode as LibraryTagMatchMode,
      excludeTagIds: [...new Set(excludeTagIds as string[])],
      tiers: [...new Set(tiers as PaperTierFilterValue[])],
      yearFrom: item.yearFrom as number | null,
      yearTo: item.yearTo as number | null,
      itemTypes: [...new Set(item.itemTypes as string[])],
      readStatus: item.readStatus as LibraryReadStatus | null,
      hasPdf: item.hasPdf as boolean,
      hasTranslatedPdf: item.hasTranslatedPdf as boolean,
      missingFile: item.missingFile as boolean,
      hasSummary: item.hasSummary as boolean,
      mineruParsed: item.mineruParsed as boolean,
      source: item.source as '' | 'local' | 'zotero',
      ragMembership: item.ragMembership as LibraryMembership,
      ragStatus: ragStatus as LibraryRagStatusFilter,
    };
  } catch { return fallback(); }
}

export function loadLibraryFilters(): LibraryFilterState {
  try { return parseLibraryFilters(localStorage.getItem(LIBRARY_FILTERS_STORAGE_KEY)); }
  catch { return parseLibraryFilters(null); }
}

export function persistLibraryFilters(filters: LibraryFilterState): void {
  try { localStorage.setItem(LIBRARY_FILTERS_STORAGE_KEY, serializeLibraryFilters(filters)); } catch { /* storage is optional */ }
}

export function buildPaperQuery(
  filters: LibraryFilterState,
  sort: Pick<ListPapersRequest, 'sortBy' | 'sortDirection'>,
  category: string | null,
  search: string,
  mineruPaperIds?: string[],
): ListPapersRequest {
  return {
    categoryId: category, search, ...sort,
    favorite: filters.favorite || null,
    tagIds: filters.tagIds,
    ...(filters.tagIds.length > 0 && filters.tagMatchMode === 'all' ? { tagMatchMode: 'all' as const } : {}),
    ...(filters.excludeTagIds?.length ? { excludeTagIds: filters.excludeTagIds } : {}),
    ...(filters.tiers?.length ? { tiers: filters.tiers } : {}),
    yearFrom: filters.yearFrom, yearTo: filters.yearTo,
    itemTypes: filters.itemTypes, readStatus: filters.readStatus,
    hasPdf: filters.hasPdf || null, hasTranslatedPdf: filters.hasTranslatedPdf || null,
    missingFile: filters.missingFile || null, hasSummary: filters.hasSummary || null,
    source: filters.source || null,
    ragEnabled: filters.ragMembership === 'all' ? null : filters.ragMembership === 'included',
    ragStatus: filters.ragStatus === 'all' ? null : filters.ragStatus,
    ...(filters.mineruParsed
      ? (mineruPaperIds !== undefined ? { paperIds: mineruPaperIds } : { mineruParsed: true })
      : {}),
    ...(filters.recentlyRead ? { readAfter: Date.now() - 30 * 24 * 60 * 60 * 1000 } : {}),
  };
}

type LocaleText = (zh: string, en: string) => string;
export interface ActiveLibraryFilter { id: string; label: string }

export function describeActiveFilters(filters: LibraryFilterState, l: LocaleText, tags: LibraryTagCount[] = []): ActiveLibraryFilter[] {
  const result: ActiveLibraryFilter[] = [];
  const add = (active: boolean, id: string, zh: string, en: string) => { if (active) result.push({ id, label: l(zh, en) }); };
  add(filters.favorite, 'favorite', '收藏', 'Favorites');
  add(filters.recentlyRead, 'recentlyRead', '最近 30 天阅读', 'Read in the last 30 days');
  if (filters.readStatus) result.push({ id: 'readStatus', label: ({ unread: l('未读', 'Unread'), reading: l('在读', 'Reading'), finished: l('已读完', 'Finished') })[filters.readStatus] });
  if (filters.yearFrom !== null || filters.yearTo !== null) result.push({ id: 'year', label: `${filters.yearFrom ?? '…'}–${filters.yearTo ?? '…'}` });
  for (const tier of filters.tiers ?? []) result.push({ id: `tier:${tier}`, label: paperTierLabel(tier, l) });
  if (filters.tagIds.length > 1 && filters.tagMatchMode === 'all') {
    result.push({ id: 'tagMatchMode', label: l('标签：全部匹配', 'Tags: match all') });
  }
  for (const id of filters.tagIds) result.push({ id: `tag:${id}`, label: tags.find((tag) => tag.id === id)?.name ?? id });
  for (const id of filters.excludeTagIds ?? []) {
    const name = tags.find((tag) => tag.id === id)?.name ?? id;
    result.push({ id: `excludeTag:${id}`, label: l(`排除：${name}`, `Exclude: ${name}`) });
  }
  for (const id of filters.itemTypes) result.push({ id: `type:${id}`, label: itemTypeLabel(id, l) });
  add(filters.hasPdf, 'hasPdf', '有 PDF', 'Has PDF');
  add(filters.hasTranslatedPdf, 'hasTranslatedPdf', '有译版 PDF', 'Has translated PDF');
  add(filters.missingFile, 'missingFile', '文件缺失', 'Missing file');
  add(filters.hasSummary, 'hasSummary', '已生成概览', 'Has overview');
  add(filters.mineruParsed, 'mineruParsed', 'MinerU 已解析', 'MinerU parsed');
  if (filters.source) result.push({ id: 'source', label: filters.source === 'local' ? l('本地', 'Local') : l('Zotero', 'Zotero') });
  if (filters.ragMembership !== 'all') result.push({ id: 'ragMembership', label: filters.ragMembership === 'included' ? l('已加入知识库', 'In knowledge base') : l('已排除知识库', 'Excluded from knowledge base') });
  if (filters.ragStatus !== 'all') result.push({
    id: 'ragStatus',
    label: ({
      ready: l('RAG 已索引', 'RAG indexed'),
      stale: l('RAG 待更新', 'RAG update needed'),
      pending: l('RAG 待索引', 'RAG pending'),
      failed: l('RAG 索引失败', 'RAG index failed'),
      none: l('RAG 未建立', 'RAG not built'),
    })[filters.ragStatus],
  });
  return result;
}

export const LIBRARY_ITEM_TYPES = ['journalArticle', 'conferencePaper', 'thesis', 'report', 'book', 'preprint', 'misc'] as const;
export function itemTypeLabel(value: string, l: LocaleText): string {
  const labels: Record<string, [string, string]> = {
    journalArticle: ['期刊', 'Journal'], conferencePaper: ['会议', 'Conference'], thesis: ['学位论文', 'Thesis'],
    report: ['报告', 'Report'], book: ['图书', 'Book'], bookSection: ['书籍章节', 'Book Section'], preprint: ['预印本', 'Preprint'], misc: ['其他', 'Other'],
  };
  const label = labels[value];
  return label ? l(...label) : value;
}

export function paperTierLabel(value: PaperTierFilterValue, l: LocaleText): string {
  switch (value) {
    case 'T1': return l('T1 核心精读', 'T1 Core');
    case 'T2': return l('T2 重点参考', 'T2 Important');
    case 'T3': return l('T3 一般了解', 'T3 Background');
    case 'ref': return l('ref 工具参考', 'ref Reference');
    case 'archive': return l('archive 仅存档', 'archive Archive');
    case 'unassigned': return l('未分档', 'Untiered');
    default: return value;
  }
}

export function removeLibraryFilter(filters: LibraryFilterState, id: string): LibraryFilterState {
  if (id.startsWith('tier:')) return { ...filters, tiers: (filters.tiers ?? []).filter((item) => item !== id.slice(5)) };
  if (id.startsWith('tag:')) return { ...filters, tagIds: filters.tagIds.filter((item) => item !== id.slice(4)) };
  if (id.startsWith('excludeTag:')) return { ...filters, excludeTagIds: (filters.excludeTagIds ?? []).filter((item) => item !== id.slice(11)) };
  if (id === 'tagMatchMode') return { ...filters, tagMatchMode: 'any' };
  if (id.startsWith('type:')) return { ...filters, itemTypes: filters.itemTypes.filter((item) => item !== id.slice(5)) };
  if (id === 'year') return { ...filters, yearFrom: null, yearTo: null };
  if (id in DEFAULT_LIBRARY_FILTERS) return { ...filters, [id]: DEFAULT_LIBRARY_FILTERS[id as keyof LibraryFilterState] };
  return filters;
}

/** 演示文库沿用与持久化查询相同的筛选口径。 */
export function matchesDemoLibraryFilters(paper: LiteraturePaper, filters: LibraryFilterState, mineruIds: string[]): boolean {
  const year = /^\d{4}$/.test(paper.year ?? '') ? Number(paper.year) : null;
  const progress = paper.readingProgress || 0;
  const status = progress >= 1 ? 'finished' : paper.lastReadAt != null || progress > 0 ? 'reading' : 'unread';
  const paperTagIds = new Set(paper.tags.map((tag) => tag.id));
  const paperTier: PaperTierFilterValue = paper.tier ?? 'unassigned';
  const tagsOk = !filters.tagIds.length || (
    filters.tagMatchMode === 'all'
      ? filters.tagIds.every((id) => paperTagIds.has(id))
      : filters.tagIds.some((id) => paperTagIds.has(id))
  );
  const excludeTagsOk = !(filters.excludeTagIds?.length) || !filters.excludeTagIds.some((id) => paperTagIds.has(id));
  const tiersOk = !(filters.tiers?.length) || filters.tiers.includes(paperTier);
  return (!filters.favorite || paper.isFavorite)
    && (!filters.recentlyRead || (paper.lastReadAt != null && paper.lastReadAt >= Date.now() - 30 * 24 * 60 * 60 * 1000))
    && tagsOk
    && excludeTagsOk
    && tiersOk
    && ((filters.yearFrom === null && filters.yearTo === null) || (year !== null && (filters.yearFrom === null || year >= filters.yearFrom) && (filters.yearTo === null || year <= filters.yearTo)))
    && (!filters.itemTypes.length || filters.itemTypes.includes(paper.itemType ?? ''))
    && (!filters.readStatus || filters.readStatus === status)
    && (!filters.hasPdf || paper.attachments.some((a) => a.kind === 'pdf' && !a.missing))
    && (!filters.hasTranslatedPdf || paper.attachments.some((a) => a.kind === 'translated-pdf' && !a.missing))
    && (!filters.missingFile || paper.attachments.some((a) => a.missing))
    && (!filters.hasSummary || Boolean(paper.aiSummary?.trim()))
    && (!filters.mineruParsed || mineruIds.includes(paper.id))
    && (!filters.source || paper.source === filters.source)
    && (filters.ragMembership === 'all' || (paper.ragEnabled !== false) === (filters.ragMembership === 'included'))
    // 演示库没有真实 RAG 索引，状态筛选不应伪装成有结果。
    && filters.ragStatus === 'all';
}
