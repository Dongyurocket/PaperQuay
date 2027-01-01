import { listAllLibraryPapers } from '../../../services/library';
import type { LiteraturePaper, ListPapersRequest } from '../../../types/library';
import { DEFAULT_LIBRARY_FILTERS, buildPaperQuery } from '../libraryFilters';
import { newestPaperSnapshot } from '../nativePaperSnapshots';

export type LiteraturePaperSortBy = NonNullable<ListPapersRequest['sortBy']>;
export type LiteraturePaperSortDirection = NonNullable<ListPapersRequest['sortDirection']>;

export interface PaperSortState {
  sortBy: LiteraturePaperSortBy;
  sortDirection: LiteraturePaperSortDirection;
}

export type SqlMineruStatus = 'parsed' | 'missing' | 'unknown';

export type PaperWithSqlMineruStatus = LiteraturePaper & {
  mineruStatus?: SqlMineruStatus | null;
};

export interface NativePaperMutation {
  paper: LiteraturePaper | null;
  paperRevision: number;
  summary: string | null;
  summaryRevision: number;
}

export function resolveSqlMineruStatus(paper: PaperWithSqlMineruStatus): SqlMineruStatus | null {
  const status = paper.mineruStatus;
  if (status === 'parsed' || status === 'missing' || status === 'unknown') {
    return status;
  }
  return null;
}

export function patchPaperSqlMineruStatus(
  paper: LiteraturePaper,
  mineruParsed: boolean,
): LiteraturePaper {
  const withStatus = paper as PaperWithSqlMineruStatus;
  const nextStatus: SqlMineruStatus = mineruParsed ? 'parsed' : 'missing';
  if (withStatus.mineruStatus === nextStatus) {
    return paper;
  }
  return { ...withStatus, mineruStatus: nextStatus } as LiteraturePaper;
}

export function applyNativePaperMutation(
  paper: LiteraturePaper,
  afterRevision: number,
  mutations: Map<string, NativePaperMutation>,
): LiteraturePaper {
  const mutation = mutations.get(paper.id);
  if (!mutation) {
    return paper;
  }
  let next = paper;
  if (mutation.paper) {
    next = mutation.paperRevision > afterRevision
      ? newestPaperSnapshot(paper, mutation.paper)
      : newestPaperSnapshot(mutation.paper, paper);
  }
  if (
    mutation.summaryRevision > afterRevision &&
    mutation.summaryRevision > mutation.paperRevision
  ) {
    next = { ...next, aiSummary: mutation.summary };
  }
  return next;
}

export function getNativePaperContentRevision(
  paperId: string,
  mutations: Map<string, NativePaperMutation>,
): number {
  const mutation = mutations.get(paperId);
  return mutation ? Math.max(mutation.paperRevision, mutation.summaryRevision) : 0;
}

export const PAPER_SORT_STORAGE_KEY = 'paperquay-literature-paper-sort-v1';

/** SQL 分页每页条数（P2-1）：首屏只取一页，滚动接近底部再追加。 */
export const PAPER_PAGE_SIZE = 500;

/** 需要「全库文献」的后台任务（MinerU 状态/批量元数据）按页取齐，不再受 1000 条硬上限截断。 */
export async function fetchAllLibraryPapers(): Promise<LiteraturePaper[]> {
  return listAllLibraryPapers(
    buildPaperQuery(DEFAULT_LIBRARY_FILTERS, { sortBy: 'manual', sortDirection: 'asc' }, null, ''),
  );
}

const PAPER_SORT_FIELDS: LiteraturePaperSortBy[] = [
  'manual',
  'title',
  'year',
  'author',
  'tier',
  'importedAt',
  'updatedAt',
  'lastReadAt',
];

export function loadPaperSortState(): PaperSortState {
  try {
    const parsed = JSON.parse(localStorage.getItem(PAPER_SORT_STORAGE_KEY) ?? '{}') as Partial<PaperSortState>;

    return {
      sortBy: parsed.sortBy && PAPER_SORT_FIELDS.includes(parsed.sortBy) ? parsed.sortBy : 'manual',
      sortDirection: parsed.sortDirection === 'desc' ? 'desc' : 'asc',
    };
  } catch {
    return { sortBy: 'manual', sortDirection: 'asc' };
  }
}
