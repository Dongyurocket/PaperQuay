import type {
  ImportPdfMetadata,
  LibrarySettings,
  LiteratureCategory,
  LiteratureItemType,
  LiteraturePaper,
  PaperListSummary,
  UpdatePaperRequest,
} from '../../types/library';
import type { MetadataLookupResult } from '../../types/metadata';
import type { WorkspaceItem, ZoteroLibraryItem } from '../../types/reader';
import {
  buildMineruCachePathCandidates,
  getMineruJsonPathCandidates,
  guessSiblingJsonPaths,
  guessSiblingMarkdownPath,
} from '../../utils/mineruCache.ts';
import { paperPdfPath, resolvePaperPdfAttachment } from '../../utils/libraryPaper.ts';
import { canAutoReplaceTitle, titleFromPdfPath } from './importMetadata.ts';
import type { ImportDraftItem } from './importTypes';
import type { LiteraturePaperListStatus } from './components/LiteraturePaperList';
import { canonicalizeBcp47Language, normalizeOrcid } from './metadataValidation.ts';
import { normalizeAuthorKey, normalizeRorId, safeNormalizeOrcid } from '../../shared/authorIdentity.cjs';
import { buildZoteroItemMetadata } from '../../shared/zoteroItemMetadata.cjs';

export interface LiteratureLibraryDemoState {
  settings: LibrarySettings;
  categories: LiteratureCategory[];
  papers: LiteraturePaper[];
  statusMessage: string;
  paperStatuses?: Record<string, LiteraturePaperListStatus>;
}

export type PathExists = (path: string) => Promise<boolean>;

export const DETAILS_PANEL_WIDTH_STORAGE_KEY = 'paperquay-literature-details-width-v1';
export const DETAILS_PANEL_DEFAULT_WIDTH = 420;
const DETAILS_PANEL_MIN_WIDTH = 320;
const DETAILS_PANEL_MAX_WIDTH = 760;
export const CATEGORY_SIDEBAR_WIDTH_STORAGE_KEY = 'paperquay-literature-category-sidebar-width-v1';
export const CATEGORY_SIDEBAR_DEFAULT_WIDTH = 248;
const CATEGORY_SIDEBAR_MIN_WIDTH = 200;
const CATEGORY_SIDEBAR_MAX_WIDTH = 420;

export const LIBRARY_DETAILS_DRAWER_BREAKPOINT = 1040;
const LIBRARY_CENTER_MIN_WIDTH = 360;
const LIBRARY_CATEGORY_NARROW_MIN_WIDTH = 180;

export interface LibraryResponsiveLayout {
  detailsAsDrawer: boolean;
  categoryWidth: number;
  detailsWidth: number;
  drawerWidth: number;
  maxCategoryWidth: number;
  maxDetailsWidth: number;
}

/**
 * 按容器实测宽度计算三栏/抽屉布局：
 * - `containerWidth <= 0`（如 JSDOM 未布局态）保持桌面默认宽；
 * - `< 1040px` 隐藏第三栏并改为右侧滑出抽屉，避免 960–1091px 窄屏裁切详情按钮；
 * - `>= 1040px` 动态钳制左右栏宽度，保证三栏总宽永不超过容器宽度。
 */
export function resolveLibraryResponsiveLayout(
  containerWidth: number,
  preferredCategoryWidth: number,
  preferredDetailsWidth: number,
): LibraryResponsiveLayout {
  const safeCategory = clampCategorySidebarWidth(preferredCategoryWidth);
  const safeDetails = clampDetailsPanelWidth(preferredDetailsWidth);
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) {
    return {
      detailsAsDrawer: false,
      categoryWidth: safeCategory,
      detailsWidth: safeDetails,
      drawerWidth: safeDetails,
      maxCategoryWidth: CATEGORY_SIDEBAR_MAX_WIDTH,
      maxDetailsWidth: DETAILS_PANEL_MAX_WIDTH,
    };
  }
  if (containerWidth < LIBRARY_DETAILS_DRAWER_BREAKPOINT) {
    const maxCategoryWidth = Math.max(
      LIBRARY_CATEGORY_NARROW_MIN_WIDTH,
      Math.min(CATEGORY_SIDEBAR_MAX_WIDTH, Math.floor(containerWidth - LIBRARY_CENTER_MIN_WIDTH)),
    );
    const categoryWidth = Math.max(LIBRARY_CATEGORY_NARROW_MIN_WIDTH, Math.min(safeCategory, maxCategoryWidth));
    const drawerWidth = Math.max(
      DETAILS_PANEL_MIN_WIDTH,
      Math.min(safeDetails, Math.max(DETAILS_PANEL_MIN_WIDTH, Math.floor(containerWidth - 48))),
    );
    return {
      detailsAsDrawer: true,
      categoryWidth,
      detailsWidth: drawerWidth,
      drawerWidth,
      maxCategoryWidth,
      maxDetailsWidth: drawerWidth,
    };
  }
  const maxDetailsWidth = Math.max(
    DETAILS_PANEL_MIN_WIDTH,
    Math.min(DETAILS_PANEL_MAX_WIDTH, Math.floor(containerWidth - LIBRARY_CENTER_MIN_WIDTH - LIBRARY_CATEGORY_NARROW_MIN_WIDTH)),
  );
  const detailsWidth = Math.max(DETAILS_PANEL_MIN_WIDTH, Math.min(safeDetails, maxDetailsWidth));
  const maxCategoryWidth = Math.max(
    LIBRARY_CATEGORY_NARROW_MIN_WIDTH,
    Math.min(CATEGORY_SIDEBAR_MAX_WIDTH, Math.floor(containerWidth - LIBRARY_CENTER_MIN_WIDTH - detailsWidth)),
  );
  const categoryWidth = Math.max(LIBRARY_CATEGORY_NARROW_MIN_WIDTH, Math.min(safeCategory, maxCategoryWidth));
  return {
    detailsAsDrawer: false,
    categoryWidth,
    detailsWidth,
    drawerWidth: detailsWidth,
    maxCategoryWidth,
    maxDetailsWidth,
  };
}

export function filterDemoPapers(
  demoLibrary: LiteratureLibraryDemoState,
  categoryId: string | null,
  searchQuery: string,
): LiteraturePaper[] {
  const category = demoLibrary.categories.find((item) => item.id === categoryId);
  const query = searchQuery.trim().toLocaleLowerCase();

  return demoLibrary.papers.filter((paper) => {
    if (category?.systemKey === 'favorites' && !paper.isFavorite) {
      return false;
    }

    if (category?.systemKey === 'uncategorized' && paper.categoryIds.length > 0) {
      return false;
    }

    if (category && !category.isSystem && !paper.categoryIds.includes(category.id)) {
      return false;
    }

    if (!query) {
      return true;
    }

    return [
      paper.title,
      paper.titleZh ?? '',
      paper.publication ?? '',
      paper.abstractText ?? '',
      paper.authors.map((author) => author.name).join(' '),
      paper.keywords.join(' '),
      paper.tags.map((tag) => tag.name).join(' '),
    ].some((value) => value.toLocaleLowerCase().includes(query));
  });
}

export function resolveSelectedPaperId(
  currentPaperId: string | null,
  papers: LiteraturePaper[],
): string | null {
  return currentPaperId && papers.some((paper) => paper.id === currentPaperId)
    ? currentPaperId
    : papers[0]?.id ?? null;
}

export function clampDetailsPanelWidth(width: number): number {
  return Math.max(DETAILS_PANEL_MIN_WIDTH, Math.min(DETAILS_PANEL_MAX_WIDTH, Math.round(width)));
}

export function loadDetailsPanelWidth(): number {
  try {
    const storedValue = localStorage.getItem(DETAILS_PANEL_WIDTH_STORAGE_KEY);
    if (storedValue === null || storedValue.trim() === '') {
      return DETAILS_PANEL_DEFAULT_WIDTH;
    }
    const rawValue = Number(storedValue);

    return Number.isFinite(rawValue)
      ? clampDetailsPanelWidth(rawValue)
      : DETAILS_PANEL_DEFAULT_WIDTH;
  } catch {
    return DETAILS_PANEL_DEFAULT_WIDTH;
  }
}

export function clampCategorySidebarWidth(width: number): number {
  return Math.max(
    CATEGORY_SIDEBAR_MIN_WIDTH,
    Math.min(CATEGORY_SIDEBAR_MAX_WIDTH, Math.round(width)),
  );
}

export function loadCategorySidebarWidth(): number {
  try {
    const storedValue = localStorage.getItem(CATEGORY_SIDEBAR_WIDTH_STORAGE_KEY);
    if (storedValue === null || storedValue.trim() === '') {
      return CATEGORY_SIDEBAR_DEFAULT_WIDTH;
    }
    const rawValue = Number(storedValue);

    return Number.isFinite(rawValue)
      ? clampCategorySidebarWidth(rawValue)
      : CATEGORY_SIDEBAR_DEFAULT_WIDTH;
  } catch {
    return CATEGORY_SIDEBAR_DEFAULT_WIDTH;
  }
}

export function splitAuthors(value: string): string[] {
  return value
    .split(/[;,，；]/)
    .map((part) => part.trim())
    .filter(Boolean);
}

export function normalizeItemType(rawType?: string | null): LiteratureItemType {
  const type = (rawType || '').trim().toLowerCase();
  if (!type) return 'journalArticle';
  if (type.includes('booksection') || type.includes('chapter')) return 'bookSection';
  if (type.includes('book') || type.includes('monograph')) return 'book';
  if (type.includes('thesis') || type.includes('dissertation')) return 'thesis';
  if (type.includes('report') || type.includes('whitepaper')) return 'report';
  if (type.includes('conference') || type.includes('proceedings') || type.includes('inproceedings')) return 'conferencePaper';
  if (type.includes('preprint') || type.includes('arxiv')) return 'preprint';
  if (type.includes('journal') || type.includes('article')) return 'journalArticle';
  return rawType?.trim() || 'journalArticle';
}

export function metadataFromDraft(draft: ImportDraftItem): ImportPdfMetadata {
  const metadata: ImportPdfMetadata = {
    ...(draft.pageCount ? { pageCount: draft.pageCount } : {}),
    title: draft.title.trim() || titleFromPdfPath(draft.path),
    authors: splitAuthors(draft.authors),
    year: draft.year.trim() || null,
    publication: draft.publication.trim() || null,
    doi: draft.doi.trim() || null,
    url: draft.url.trim() || null,
    abstractText: draft.abstractText.trim() || null,
  };

  if (draft.itemType) metadata.itemType = normalizeItemType(draft.itemType);
  if (draft.publisher?.trim()) metadata.publisher = draft.publisher.trim();
  if (draft.institution?.trim()) metadata.institution = draft.institution.trim();
  if (draft.reportNumber?.trim()) metadata.reportNumber = draft.reportNumber.trim();
  if (draft.volume?.trim()) metadata.volume = draft.volume.trim();
  if (draft.issue?.trim()) metadata.issue = draft.issue.trim();
  if (draft.pages?.trim()) metadata.pages = draft.pages.trim();
  if (draft.isbn?.trim()) metadata.isbn = draft.isbn.trim();
  if (draft.issn?.trim()) metadata.issn = draft.issn.trim();

  return metadata;
}

export function metadataFromZoteroItem(item: ZoteroLibraryItem): ImportPdfMetadata {
  return buildZoteroItemMetadata(item) as ImportPdfMetadata;
}

export function categorySignature(name: string, parentId: string | null): string {
  return `${parentId ?? 'root'}::${name.trim().toLocaleLowerCase()}`;
}

export function resolveDefaultImportCategoryId(
  categories: LiteratureCategory[],
  selectedCategoryId: string | null,
): string {
  const targetCategory = categories.find((category) => category.id === selectedCategoryId);

  return targetCategory && !targetCategory.isSystem ? targetCategory.id : '';
}

export function normalizeImportPdfPaths(paths: string[]): string[] {
  const seenPaths = new Set<string>();
  const pdfPaths: string[] = [];

  for (const path of paths) {
    const trimmedPath = path.trim();

    if (!trimmedPath.toLowerCase().endsWith('.pdf') || seenPaths.has(trimmedPath)) {
      continue;
    }

    seenPaths.add(trimmedPath);
    pdfPaths.push(trimmedPath);
  }

  return pdfPaths;
}

export function buildImportDraftsFromPdfPaths(options: {
  paths: string[];
  existingDrafts: ImportDraftItem[];
  categories: LiteratureCategory[];
  selectedCategoryId: string | null;
}): {
  pdfPaths: string[];
  drafts: ImportDraftItem[];
} {
  const pdfPaths = normalizeImportPdfPaths(options.paths);
  const defaultCategoryId = resolveDefaultImportCategoryId(
    options.categories,
    options.selectedCategoryId,
  );
  const existingPaths = new Set(options.existingDrafts.map((draft) => draft.path));
  const drafts = pdfPaths
    .filter((path) => !existingPaths.has(path))
    .map((path): ImportDraftItem => ({
      path,
      title: titleFromPdfPath(path),
      authors: '',
      year: '',
      publication: '',
      doi: '',
      url: '',
      abstractText: '',
      categoryId: defaultCategoryId,
    }));

  return {
    pdfPaths,
    drafts,
  };
}

export function defaultPaperListStatus(paper: LiteraturePaper): LiteraturePaperListStatus {
  return {
    mineruParsed: false,
    overviewGenerated: Boolean(paper.aiSummary?.trim()),
    checkingMineru: false,
  };
}

export function buildInitialPaperStatuses(
  papers: LiteraturePaper[],
): Record<string, LiteraturePaperListStatus> {
  return Object.fromEntries(
    papers.map((paper) => [paper.id, defaultPaperListStatus(paper)]),
  );
}

export function markPaperStatusesCheckingMineru(
  current: Record<string, LiteraturePaperListStatus>,
  papers: LiteraturePaper[],
  checkingPaperIds: Set<string>,
): Record<string, LiteraturePaperListStatus> {
  const nextStatuses: Record<string, LiteraturePaperListStatus> = { ...current };
  let changed = false;

  for (const paper of papers) {
    const previous = current[paper.id];
    const nextStatus: LiteraturePaperListStatus = {
      mineruParsed: previous?.mineruParsed ?? false,
      overviewGenerated: Boolean(paper.aiSummary?.trim()),
      checkingMineru: checkingPaperIds.has(paper.id),
    };

    if (
      !previous ||
      previous.mineruParsed !== nextStatus.mineruParsed ||
      previous.overviewGenerated !== nextStatus.overviewGenerated ||
      previous.checkingMineru !== nextStatus.checkingMineru
    ) {
      nextStatuses[paper.id] = nextStatus;
      changed = true;
    }
  }

  return changed ? nextStatuses : current;
}

function getExistingPaperStatus(
  current: Record<string, LiteraturePaperListStatus>,
  paperId: string,
): LiteraturePaperListStatus {
  return current[paperId] ?? {
    mineruParsed: false,
    overviewGenerated: false,
    checkingMineru: false,
  };
}

export function applyPaperSummaryStatusUpdate(
  current: Record<string, LiteraturePaperListStatus>,
  paperId: string,
  aiSummary: string | null,
): Record<string, LiteraturePaperListStatus> {
  return {
    ...current,
    [paperId]: {
      ...getExistingPaperStatus(current, paperId),
      overviewGenerated: Boolean(aiSummary?.trim()),
    },
  };
}

export function applyPaperMineruStatusUpdate(
  current: Record<string, LiteraturePaperListStatus>,
  paperId: string,
  mineruParsed: boolean,
): Record<string, LiteraturePaperListStatus> {
  return {
    ...current,
    [paperId]: {
      ...getExistingPaperStatus(current, paperId),
      mineruParsed,
      checkingMineru: false,
    },
  };
}

export function reorderPaperList(
  papers: LiteraturePaper[],
  draggedPaperId: string,
  targetPaperId: string,
  placement: 'before' | 'after',
): LiteraturePaper[] {
  if (draggedPaperId === targetPaperId) {
    return papers;
  }

  const draggedPaper = papers.find((paper) => paper.id === draggedPaperId);

  if (!draggedPaper) {
    return papers;
  }

  const withoutDragged = papers.filter((paper) => paper.id !== draggedPaperId);
  const targetIndex = withoutDragged.findIndex((paper) => paper.id === targetPaperId);

  if (targetIndex < 0) {
    return papers;
  }

  const insertIndex = placement === 'after' ? targetIndex + 1 : targetIndex;
  const nextPapers = [...withoutDragged];
  nextPapers.splice(insertIndex, 0, draggedPaper);

  return nextPapers;
}

export function metadataUpdateForPaper(
  paper: LiteraturePaper,
  metadata: MetadataLookupResult,
): UpdatePaperRequest | null {
  const request: UpdatePaperRequest = {
    paperId: paper.id,
  };
  let changed = false;
  const pdfPath = paperPdfPath(paper);
  const assignString = <Key extends keyof UpdatePaperRequest>(
    key: Key,
    currentValue: string | null,
    nextValue: string | null | undefined,
  ) => {
    const normalized = nextValue?.trim();

    if (!normalized || normalized === currentValue?.trim()) {
      return;
    }

    if (
      key === 'title' &&
      currentValue?.trim() &&
      (!pdfPath || !canAutoReplaceTitle(currentValue, pdfPath))
    ) {
      return;
    }

    (request[key] as string | null | undefined) = normalized;
    changed = true;
  };

  assignString('title', paper.title, metadata.title);
  assignString('year', paper.year, metadata.year);
  assignString('publication', paper.publication, metadata.publication);
  assignString('doi', paper.doi, metadata.doi);
  assignString('url', paper.url, metadata.url);
  assignString('abstractText', paper.abstractText, metadata.abstractText);
  assignString('publisher', paper.publisher ?? null, metadata.publisher);
  assignString('volume', paper.volume ?? null, metadata.volume);
  assignString('issue', paper.issue ?? null, metadata.issue);
  assignString('pages', paper.pages ?? null, metadata.pages);
  assignString('issn', paper.issn ?? null, metadata.issn);

  if (!paper.language?.trim()) {
    const language = canonicalizeBcp47Language(metadata.language);
    if (language) {
      request.language = language;
      changed = true;
    }
  }

  if (metadata.authorDetails?.length) {
    const incomingDetails = metadata.authorDetails;
    const currentAuthors = paper.authors;
    const authorSurnameToken = (author: { name?: string | null; familyName?: string | null } | null | undefined) => {
      const familyKey = normalizeAuthorKey(author?.familyName);
      if (familyKey) {
        const parts = familyKey.split(' ').filter(Boolean);
        return parts[parts.length - 1] ?? '';
      }
      const key = normalizeAuthorKey(author?.name);
      const parts = key.split(' ').filter(Boolean);
      return parts.length >= 2 ? parts[parts.length - 1] ?? '' : (parts[0] ?? '');
    };

    const nextAuthors = currentAuthors.length === 0
      ? incomingDetails.map((author) => {
        const rorId = normalizeRorId(author.rorId);
        return {
          name: author.name.trim(),
          givenName: author.givenName?.trim() || null,
          familyName: author.familyName?.trim() || null,
          affiliation: author.affiliation?.trim() || null,
          ...(rorId ? { rorId } : {}),
          orcid: normalizeOrcid(author.orcid) ?? null,
        };
      })
      : (() => {
        // 与 libraryMetadata.cjs:337-363 对齐：优先 ORCID -> 归一化全名 -> 等长同下标姓氏一致；
        // 绝不盲按下标串位合并不同作者的 ORCID / 机构 / ROR。
        const matchedIncomingIndices = new Set<number>();
        const matchedCandidateByCurrent = new Array<typeof incomingDetails[number] | undefined>(currentAuthors.length);

        // Pass 1: strong ORCID match
        for (let i = 0; i < currentAuthors.length; i += 1) {
          const currentOrcid = safeNormalizeOrcid(currentAuthors[i].orcid);
          if (!currentOrcid) continue;
          const idx = incomingDetails.findIndex(
            (candidate, candidateIdx) =>
              !matchedIncomingIndices.has(candidateIdx) && safeNormalizeOrcid(candidate.orcid) === currentOrcid,
          );
          if (idx >= 0) {
            matchedIncomingIndices.add(idx);
            matchedCandidateByCurrent[i] = incomingDetails[idx];
          }
        }

        // Pass 2: deterministic normalized name key match
        for (let i = 0; i < currentAuthors.length; i += 1) {
          if (matchedCandidateByCurrent[i]) continue;
          const currentKey = normalizeAuthorKey(currentAuthors[i]);
          if (!currentKey) continue;
          const idx = incomingDetails.findIndex(
            (candidate, candidateIdx) =>
              !matchedIncomingIndices.has(candidateIdx) && normalizeAuthorKey(candidate) === currentKey,
          );
          if (idx >= 0) {
            matchedIncomingIndices.add(idx);
            matchedCandidateByCurrent[i] = incomingDetails[idx];
          }
        }

        // Pass 3: same-length & same-index normalized surname token fallback
        if (currentAuthors.length === incomingDetails.length) {
          for (let i = 0; i < currentAuthors.length; i += 1) {
            if (matchedCandidateByCurrent[i] || matchedIncomingIndices.has(i)) continue;
            const currentSurname = authorSurnameToken(currentAuthors[i]);
            const incomingSurname = authorSurnameToken(incomingDetails[i]);
            if (currentSurname && incomingSurname && currentSurname.length >= 2 && currentSurname === incomingSurname) {
              matchedIncomingIndices.add(i);
              matchedCandidateByCurrent[i] = incomingDetails[i];
            }
          }
        }

        return currentAuthors.map((currentAuthor, index) => {
          const candidate = matchedCandidateByCurrent[index];
          const currentRorId = normalizeRorId(currentAuthor.rorId);
          if (!candidate) {
            return {
              id: currentAuthor.id,
              name: currentAuthor.name,
              givenName: currentAuthor.givenName,
              familyName: currentAuthor.familyName,
              affiliation: currentAuthor.affiliation ?? null,
              ...(currentRorId ? { rorId: currentRorId } : {}),
              orcid: currentAuthor.orcid ?? null,
            };
          }

          const mergedRorId = currentRorId || normalizeRorId(candidate.rorId);
          return {
            id: currentAuthor.id,
            name: currentAuthor.name,
            givenName: currentAuthor.givenName || candidate.givenName?.trim() || null,
            familyName: currentAuthor.familyName || candidate.familyName?.trim() || null,
            affiliation: currentAuthor.affiliation || candidate.affiliation?.trim() || null,
            ...(mergedRorId ? { rorId: mergedRorId } : {}),
            orcid: currentAuthor.orcid || normalizeOrcid(candidate.orcid) || null,
          };
        });
      })();
    const hasNewAuthorValues = nextAuthors.some((author, index) => {
      const current = currentAuthors[index];
      return !current ||
        current.name !== author.name ||
        (current.givenName ?? null) !== (author.givenName ?? null) ||
        (current.familyName ?? null) !== (author.familyName ?? null) ||
        (current.affiliation ?? null) !== (author.affiliation ?? null) ||
        (normalizeRorId(current.rorId) ?? null) !== (normalizeRorId(author.rorId) ?? null) ||
        (current.orcid ?? null) !== (author.orcid ?? null);
    });
    if (hasNewAuthorValues) {
      request.authorDetails = nextAuthors;
      changed = true;
    }
  } else if (metadata.authors.length > 0) {
    const currentAuthors = paper.authors.map((author) => author.name.trim()).filter(Boolean);
    const nextAuthors = metadata.authors.map((author) => author.trim()).filter(Boolean);

    if (
      nextAuthors.length > 0 &&
      nextAuthors.join('\n').toLocaleLowerCase() !== currentAuthors.join('\n').toLocaleLowerCase()
    ) {
      request.authors = nextAuthors;
      changed = true;
    }
  }

  // 关键词只在论文当前没有关键词时填充，避免覆盖用户手工维护的内容。
  const nextKeywords = (metadata.keywords ?? []).map((keyword) => keyword.trim()).filter(Boolean);

  if (nextKeywords.length > 0 && paper.keywords.filter((keyword) => keyword.trim()).length === 0) {
    request.keywords = nextKeywords;
    changed = true;
  }

  const nextItemType = metadata.itemType?.trim();

  if (nextItemType && !paper.itemType?.trim()) {
    request.itemType = nextItemType;
    changed = true;
  }

  return changed ? request : null;
}

export function createNativeWorkspaceItemForPaper(
  paper: LiteraturePaper,
  storageDir?: string | null,
): WorkspaceItem | null {
  const resolvedAttachment = resolvePaperPdfAttachment(paper, { storageDir });

  if (!resolvedAttachment) {
    return null;
  }

  const { attachment, path } = resolvedAttachment;
  const workspaceId = `native-library:${paper.id}`;

  return {
    itemKey: paper.id,
    title: paper.title,
    creators: paper.authors.length > 0
      ? paper.authors.map((author) => author.name).join(', ')
      : 'Unknown Authors',
    year: paper.year ?? '',
    itemType: 'pdf',
    attachmentFilename: attachment.fileName,
    localPdfPath: path,
    source: 'native-library',
    workspaceId,
    groupKey: workspaceId,
    ragEnabled: paper.ragEnabled,
    sourceRevision: paper.sourceRevision,
    sourcePaused: paper.sourcePaused,
  };
}

export function mineruOutputPathCandidatesForPaper(
  paper: LiteraturePaper,
  mineruCacheDir: string,
  autoLoadSiblingJson: boolean,
  storageDir?: string | null,
): string[] {
  const candidates = new Set<string>();
  const workspaceItem = createNativeWorkspaceItemForPaper(paper, storageDir);
  const cacheRoot = mineruCacheDir.trim();

  if (workspaceItem && cacheRoot) {
    for (const cachePaths of buildMineruCachePathCandidates(cacheRoot, workspaceItem)) {
      for (const candidatePath of getMineruJsonPathCandidates(cachePaths)) {
        candidates.add(candidatePath);
      }
      candidates.add(cachePaths.markdownPath);
    }
  }

  const pdfPath = paperPdfPath(paper, { storageDir });

  if (!paper.sourceRevision && pdfPath && autoLoadSiblingJson) {
    for (const candidatePath of guessSiblingJsonPaths(pdfPath)) {
      candidates.add(candidatePath);
    }
    candidates.add(guessSiblingMarkdownPath(pdfPath));
  }

  return [...candidates];
}

export async function hasMineruOutputForPaper(
  paper: LiteraturePaper,
  mineruCacheDir: string,
  autoLoadSiblingJson: boolean,
  pathExists: PathExists,
  storageDir?: string | null,
): Promise<boolean> {
  for (const candidate of mineruOutputPathCandidatesForPaper(
    paper,
    mineruCacheDir,
    autoLoadSiblingJson,
    storageDir,
  )) {
    if (await pathExists(candidate)) {
      return true;
    }
  }

  return false;
}

const PAPER_LIST_SUMMARY_KEYS: Array<keyof PaperListSummary> = [
  'id',
  'title',
  'titleZh',
  'year',
  'publication',
  'itemType',
  'tier',
  'primaryAttachmentId',
  'sourceRevision',
  'sourcePaused',
  'sourceStatus',
  'candidateAttachmentIds',
  'importedAt',
  'updatedAt',
  'lastReadAt',
  'readingProgress',
  'isFavorite',
  'aiSummary',
  'source',
  'sortOrder',
  'ragEnabled',
  'authors',
  'tags',
  'categoryIds',
  'attachments',
];

/**
 * 把主进程返回的列表摘要合并进已有行：只覆盖摘要包含的字段，
 * 保留 abstract/doi/keywords 等详情字段，避免详情面板被摘要清空。
 */
export function mergePaperListSummary(
  paper: LiteraturePaper,
  summary: PaperListSummary,
): LiteraturePaper {
  let changed = false;
  const next: LiteraturePaper = { ...paper };

  for (const key of PAPER_LIST_SUMMARY_KEYS) {
    if (!(key in summary)) continue;
    const nextValue = summary[key];
    if (Object.is(next[key], nextValue)) continue;
    (next as unknown as Record<string, unknown>)[key] = nextValue;
    changed = true;
  }

  return changed ? next : paper;
}
