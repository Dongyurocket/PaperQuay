import { extractTextFromMineruBlock } from '../../services/mineru.ts';
import { estimateTextTokens } from '../../shared/qaTokenEstimate.cjs';
import type {
  DocumentChatCitation,
  DocumentChatQaContext,
  LockedSectionContextPrefix,
  PositionedMineruBlock,
  QaRetrievalStep,
  QaRetrievalTrace,
  QaSynthesisChapterProgress,
  RagDocumentOutlineTreeResponse,
  RagOutlineTreeNode,
  RagRetrievalRangeFilter,
  RagRetrievalResult,
  ReaderQaScopeMode,
  SelectedQaChapterScope,
} from '../../types/reader';
import { buildRangeFilterFromQaDirectives } from './readerRag.ts';
import type { QaDirectiveResolution } from './readerQaCommands.ts';

export const LOCKED_SECTION_MAX_TOKENS = 20_000;

export interface DisplayPageRange {
  /** 1-based start page */
  startPage: number;
  /** 1-based end page */
  endPage: number;
}

export interface ZeroBasedPageRange {
  /** 0-based start page index */
  pageStart: number;
  /** 0-based end page index */
  pageEnd: number;
}

export interface LockedSectionChunkInput {
  chunkId?: string | null;
  chunkIndex?: number | null;
  pageIndex?: number | null;
  nodeId?: string | null;
  sectionId?: string | null;
  text: string;
}

export interface DedupableRagChunk {
  chunkId?: string | null;
  nodeId?: string | null;
  sectionId?: string | null;
  pageIndex?: number | null;
  mergedChunkIds?: string[] | null;
}

export interface ResolvedChapterScopeSelection {
  rangeFilter?: RagRetrievalRangeFilter;
  selectedNodeIds: string[];
  selectedSectionPathPrefix?: string;
  singleChapter: SelectedQaChapterScope | null;
  chapterScopeLabels: string[];
}

function parseDisplayPageRangeString(raw: unknown): DisplayPageRange | null {
  if (typeof raw !== 'string') return null;
  const match = raw.match(/(?:pp?\.?\s*)?(\d+)(?:\s*[-–—]\s*(?:pp?\.?\s*)?(\d+))?/i);
  if (!match) return null;
  const startPage = Number.parseInt(match[1], 10);
  if (!Number.isInteger(startPage) || startPage < 1) return null;
  const parsedEnd = match[2] ? Number.parseInt(match[2], 10) : startPage;
  return {
    startPage,
    endPage: Number.isInteger(parsedEnd) && parsedEnd >= startPage ? parsedEnd : startPage,
  };
}

/**
 * Resolve 1-based display page range from an outline/chapter node.
 * Tolerates both backend `rag_nodes` rows (`pageStart`/`pageEnd` 0-based with `pageNumber = pageStart + 1`)
 * and 1-based overview chapter cards (`pageStart >= 1` with `pageNumber = pageStart` or `pageRange = "pp. 11-20"`).
 */
export function resolveOutlineNodeDisplayPageRange(
  node:
    | (Pick<RagOutlineTreeNode, 'pageStart' | 'pageEnd' | 'pageNumber'> & {
        pageRange?: string | null;
      })
    | null
    | undefined,
): DisplayPageRange | null {
  if (!node) return null;
  const rawStart =
    typeof node.pageStart === 'number' && Number.isInteger(node.pageStart) ? node.pageStart : null;
  const rawEnd =
    typeof node.pageEnd === 'number' && Number.isInteger(node.pageEnd) ? node.pageEnd : null;
  const rawPageNumber =
    typeof node.pageNumber === 'number' && Number.isInteger(node.pageNumber) && node.pageNumber >= 1
      ? node.pageNumber
      : null;

  if (rawStart !== null) {
    const isZeroBased =
      rawStart === 0 || (rawPageNumber !== null && rawPageNumber === rawStart + 1);
    const startPage = isZeroBased ? rawStart + 1 : rawStart;
    if (startPage < 1) return null;
    const endCandidate =
      rawEnd !== null ? (isZeroBased ? rawEnd + 1 : rawEnd) : startPage;
    return {
      startPage,
      endPage: Math.max(startPage, endCandidate),
    };
  }

  if (rawPageNumber !== null) {
    return { startPage: rawPageNumber, endPage: rawPageNumber };
  }

  return parseDisplayPageRangeString(node.pageRange);
}

/**
 * Resolve 0-based page range (`page_index` coordinates) for SQLite/RAG range filtering.
 */
export function resolveOutlineNodeZeroBasedPageRange(
  node: Pick<RagOutlineTreeNode, 'pageStart' | 'pageEnd' | 'pageNumber'> | null | undefined,
): ZeroBasedPageRange | null {
  const display = resolveOutlineNodeDisplayPageRange(node);
  if (!display) return null;
  return {
    pageStart: Math.max(0, display.startPage - 1),
    pageEnd: Math.max(0, display.endPage - 1),
  };
}

/**
 * Format an outline node's 1-based page span (`p. 12–28` or `p. 12`).
 */
export function formatOutlineNodePageRange(
  node: Pick<RagOutlineTreeNode, 'pageStart' | 'pageEnd' | 'pageNumber'> | null | undefined,
): string {
  const display = resolveOutlineNodeDisplayPageRange(node);
  if (!display) return '';
  if (display.endPage > display.startPage) {
    return `p. ${display.startPage}–${display.endPage}`;
  }
  return `p. ${display.startPage}`;
}

const ZH_NUMERAL_MAP: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

function parseChineseNumeral(raw: string): number | null {
  const cleaned = raw.trim();
  if (!cleaned) return null;
  if (cleaned === '十') return 10;
  if (/^[零〇一二两三四五六七八九]$/.test(cleaned)) {
    return ZH_NUMERAL_MAP[cleaned] ?? null;
  }
  const tenMatch = cleaned.match(/^([一二三四五六七八九])?十([一二三四五六七八九])?$/);
  if (tenMatch) {
    const tens = tenMatch[1] ? (ZH_NUMERAL_MAP[tenMatch[1]] ?? 0) : 1;
    const ones = tenMatch[2] ? (ZH_NUMERAL_MAP[tenMatch[2]] ?? 0) : 0;
    return tens * 10 + ones;
  }
  return null;
}

function normalizeSectionToken(raw: string): string {
  return String(raw ?? '')
    .trim()
    .replace(/^["'“”「」]+|["'“”「」]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractLeadingChapterOrSectionNumber(title: string): string | null {
  const cleaned = title.trim();
  const zhChapter = cleaned.match(/^第\s*([0-9]+|[零〇一二两三四五六七八九十]+)\s*[章节篇部分]/);
  if (zhChapter) {
    const token = zhChapter[1];
    if (/^\d+$/.test(token)) return String(Number.parseInt(token, 10));
    const parsedZh = parseChineseNumeral(token);
    if (parsedZh !== null) return String(parsedZh);
  }
  const enChapter = cleaned.match(/^(?:chapter|chap\.?|section|sec\.?|part)\s+(\d+(?:\.\d+)*)\b/i);
  if (enChapter) {
    return enChapter[1];
  }
  const numericPrefix = cleaned.match(/^(\d+(?:\.\d+)*)(?:[\s.:：、)\]-]|$)/);
  if (numericPrefix) {
    return numericPrefix[1];
  }
  return null;
}

/**
 * Match a `@chapter <query>` / `@section <query>` / `@章 <query>` argument against
 * a document's outline nodes (`RagOutlineTreeNode[]`).
 */
export function matchOutlineNodeByChapterQuery(
  nodes: readonly RagOutlineTreeNode[] | null | undefined,
  rawQuery: string,
): RagOutlineTreeNode | null {
  if (!Array.isArray(nodes) || nodes.length === 0) return null;
  const query = normalizeSectionToken(rawQuery);
  if (!query) return null;
  const lowerQuery = query.toLowerCase();

  // 1. Exact nodeId match
  const byId = nodes.find((node) => node.nodeId === query || node.nodeId.toLowerCase() === lowerQuery);
  if (byId) return byId;

  // 2. Normalized numeric / Chinese-numeral section/chapter match (e.g. "3", "3.2", "三")
  const normalizedNum = /^\d+(?:\.\d+)*$/.test(query)
    ? query
    : (() => {
        const zhMatch = query.match(/^第?\s*([0-9]+|[零〇一二两三四五六七八九十]+)\s*[章节]?$/);
        if (!zhMatch) return null;
        if (/^\d+$/.test(zhMatch[1])) return String(Number.parseInt(zhMatch[1], 10));
        const parsed = parseChineseNumeral(zhMatch[1]);
        return parsed !== null ? String(parsed) : null;
      })();

  if (normalizedNum) {
    const numberedMatches = nodes.filter(
      (node) => extractLeadingChapterOrSectionNumber(node.title) === normalizedNum,
    );
    if (numberedMatches.length > 0) {
      return numberedMatches.sort((a, b) => (a.depth - b.depth) || (a.ordinal - b.ordinal))[0];
    }

    // Fallback for plain integer like `@chapter 3`: match the Nth top-level non-front-matter chapter.
    if (/^\d+$/.test(normalizedNum)) {
      const targetIndex = Number.parseInt(normalizedNum, 10) - 1;
      const topChapters = nodes
        .filter((node) => !node.parentNodeId || node.depth <= 1)
        .filter((node) => node.role !== 'references' && node.role !== 'index');
      const bodyTop = topChapters.filter((node) => node.role !== 'front_matter');
      const pool = bodyTop.length > targetIndex ? bodyTop : topChapters;
      if (targetIndex >= 0 && targetIndex < pool.length) {
        return pool[targetIndex];
      }
    }
  }

  // 3. Exact normalized title match
  const exactTitle = nodes.find((node) => node.title.trim().toLowerCase() === lowerQuery);
  if (exactTitle) return exactTitle;

  // 4. Title substring match (preferring shallower depth and shorter title distance)
  const titleMatches = nodes.filter((node) => node.title.toLowerCase().includes(lowerQuery));
  if (titleMatches.length > 0) {
    return titleMatches.sort(
      (a, b) =>
        (a.depth - b.depth) ||
        (a.title.length - b.title.length) ||
        (a.ordinal - b.ordinal),
    )[0];
  }

  // 5. Section path match
  const pathMatches = nodes.filter((node) =>
    (node.sectionPath ?? []).some((segment: string) => segment.toLowerCase().includes(lowerQuery)),
  );
  if (pathMatches.length > 0) {
    return pathMatches.sort((a, b) => (a.depth - b.depth) || (a.ordinal - b.ordinal))[0];
  }

  return null;
}

/**
 * Build an immutable, deterministic Prompt Caching prefix for a single locked medium chapter
 * (<= `maxTokens`, default 20,000 tokens). Returns `null` when the chapter exceeds the cap
 * or has no text content so oversized chapters safely fall back to standard RAG retrieval.
 */
export function buildLockedSectionPrefix(input: {
  node: Pick<
    RagOutlineTreeNode,
    'nodeId' | 'title' | 'pageStart' | 'pageEnd' | 'pageNumber' | 'sectionPath' | 'tokenEstimate'
  >;
  chunks: ReadonlyArray<LockedSectionChunkInput>;
  maxTokens?: number;
}): LockedSectionContextPrefix | null {
  const maxTokens =
    typeof input.maxTokens === 'number' && Number.isFinite(input.maxTokens) && input.maxTokens > 0
      ? Math.trunc(input.maxTokens)
      : LOCKED_SECTION_MAX_TOKENS;

  if (!input.node || !input.node.nodeId?.trim()) {
    return null;
  }

  if (
    typeof input.node.tokenEstimate === 'number' &&
    Number.isFinite(input.node.tokenEstimate) &&
    input.node.tokenEstimate > maxTokens &&
    input.chunks.length === 0
  ) {
    return null;
  }

  const orderedChunks = [...input.chunks]
    .filter((chunk) => typeof chunk?.text === 'string' && chunk.text.trim().length > 0)
    .sort((left, right) => {
      const leftIdx =
        typeof left.chunkIndex === 'number' && Number.isFinite(left.chunkIndex)
          ? left.chunkIndex
          : Number.MAX_SAFE_INTEGER;
      const rightIdx =
        typeof right.chunkIndex === 'number' && Number.isFinite(right.chunkIndex)
          ? right.chunkIndex
          : Number.MAX_SAFE_INTEGER;
      if (leftIdx !== rightIdx) return leftIdx - rightIdx;
      const leftPage =
        typeof left.pageIndex === 'number' && Number.isFinite(left.pageIndex)
          ? left.pageIndex
          : Number.MAX_SAFE_INTEGER;
      const rightPage =
        typeof right.pageIndex === 'number' && Number.isFinite(right.pageIndex)
          ? right.pageIndex
          : Number.MAX_SAFE_INTEGER;
      if (leftPage !== rightPage) return leftPage - rightPage;
      return String(left.chunkId ?? '').localeCompare(String(right.chunkId ?? ''));
    });

  if (orderedChunks.length === 0) {
    return null;
  }

  const displayRange = resolveOutlineNodeDisplayPageRange(input.node);
  const pageRangeLabel = formatOutlineNodePageRange(input.node);
  const sectionPath = (input.node.sectionPath ?? []).map((item) => item.trim()).filter(Boolean);
  const headerLines = [
    `[Locked Chapter Context: ${input.node.title.trim()}${pageRangeLabel ? ` (${pageRangeLabel})` : ''}]`,
    ...(sectionPath.length > 0 ? [`Section Path: ${sectionPath.join(' > ')}`] : []),
    `Node ID: ${input.node.nodeId.trim()}`,
  ];

  const bodyParts = orderedChunks.map((chunk) => {
    const pageLabel =
      typeof chunk.pageIndex === 'number' && Number.isInteger(chunk.pageIndex) && chunk.pageIndex >= 0
        ? `[P${chunk.pageIndex + 1}] `
        : '';
    return `${pageLabel}${chunk.text.trim()}`;
  });

  const prefixText = `${headerLines.join('\n')}\n\n${bodyParts.join('\n\n')}\n[/Locked Chapter Context]`;
  const estimatedTokens = estimateTextTokens(prefixText);

  if (estimatedTokens > maxTokens) {
    return null;
  }

  const excludedChunkIds = new Set<string>();
  for (const chunk of orderedChunks) {
    const id = chunk.chunkId?.trim();
    if (id) excludedChunkIds.add(id);
  }

  return {
    nodeId: input.node.nodeId.trim(),
    title: input.node.title.trim(),
    sectionPath,
    pageStart: displayRange?.startPage ?? null,
    pageEnd: displayRange?.endPage ?? null,
    prefixText,
    estimatedTokens,
    cachingActive: true,
    excludedChunkIds,
    excludedPageRange: resolveOutlineNodeZeroBasedPageRange(input.node),
  };
}

/**
 * Prepend a deterministic locked-chapter prefix at the very beginning of the context payload
 * so DeepSeek / Claude / OpenAI prompt prefix caches hit across consecutive turns.
 */
export function prependLockedSectionPrefix(
  documentText: string,
  lockedSection: Pick<LockedSectionContextPrefix, 'prefixText'> | null | undefined,
): string {
  const prefix = lockedSection?.prefixText?.trim() ?? '';
  if (!prefix) return documentText;
  const body = documentText.trim();
  return body ? `${prefix}\n\n${body}` : prefix;
}

/**
 * AnythingLLM cross-chapter deduplication pattern: when cross-chapter RAG retrieval runs
 * alongside a locked single chapter prefix, remove any retrieved chunks overlapping the locked
 * chapter's `chunkIds` / `nodeId` so Top-K / rerank slots go exclusively to cross-chapter refs.
 */
export function dedupeRagChunksAgainstLockedSection<T extends DedupableRagChunk>(
  retrievedChunks: readonly T[],
  lockedSection:
    | Pick<LockedSectionContextPrefix, 'nodeId' | 'excludedChunkIds' | 'excludedPageRange'>
    | null
    | undefined,
): {
  kept: T[];
  removedCount: number;
  removedChunkIds: string[];
} {
  if (!lockedSection) {
    return { kept: [...retrievedChunks], removedCount: 0, removedChunkIds: [] };
  }

  const lockedNodeId = lockedSection.nodeId?.trim() || '';
  const excludedIds = lockedSection.excludedChunkIds;
  const excludedPageRange = lockedSection.excludedPageRange;
  const kept: T[] = [];
  const removedChunkIds: string[] = [];

  for (const chunk of retrievedChunks) {
    const chunkId = chunk?.chunkId?.trim() || '';
    const chunkNodeId = chunk?.nodeId?.trim() || '';
    const chunkSectionId = chunk?.sectionId?.trim() || '';
    const mergedIds = Array.isArray(chunk?.mergedChunkIds)
      ? chunk.mergedChunkIds.map((id) => String(id).trim()).filter(Boolean)
      : [];

    const overlapsById =
      (chunkId !== '' && excludedIds.has(chunkId)) ||
      (mergedIds.length > 0 && mergedIds.every((id) => excludedIds.has(id)));
    const overlapsByNode =
      lockedNodeId !== '' && (chunkNodeId === lockedNodeId || chunkSectionId === lockedNodeId);
    const overlapsByPageFallback =
      excludedIds.size === 0 &&
      !chunkNodeId &&
      excludedPageRange !== null &&
      typeof chunk?.pageIndex === 'number' &&
      chunk.pageIndex >= excludedPageRange.pageStart &&
      chunk.pageIndex <= excludedPageRange.pageEnd;

    if (overlapsById || overlapsByNode || overlapsByPageFallback) {
      if (chunkId) removedChunkIds.push(chunkId);
      continue;
    }
    kept.push(chunk);
  }

  return {
    kept,
    removedCount: retrievedChunks.length - kept.length,
    removedChunkIds,
  };
}

/**
 * Extract deterministic ordered local blocks within an outline node's page range so locked
 * single-chapter prefix building works seamlessly from loaded MinerU blocks.
 */
export function extractLocalChunksForOutlineNode(
  blocks: readonly PositionedMineruBlock[],
  node: Pick<RagOutlineTreeNode, 'nodeId' | 'pageStart' | 'pageEnd' | 'pageNumber'>,
): LockedSectionChunkInput[] {
  const zeroRange = resolveOutlineNodeZeroBasedPageRange(node);
  if (!zeroRange || blocks.length === 0) return [];

  const matched: LockedSectionChunkInput[] = [];
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    if (block.pageIndex < zeroRange.pageStart || block.pageIndex > zeroRange.pageEnd) {
      continue;
    }
    const text = extractTextFromMineruBlock(block).trim();
    if (!text) continue;
    matched.push({
      chunkId: block.blockId,
      chunkIndex: index,
      pageIndex: block.pageIndex,
      nodeId: node.nodeId,
      text,
    });
  }
  return matched;
}

/**
 * Resolve combined RAG range filters and adaptive metadata from selected chapters & `@chapter` directives.
 */
export function resolveSelectedChapterScopeFilter(
  selectedChapters: readonly SelectedQaChapterScope[] = [],
  baseRangeFilter?: RagRetrievalRangeFilter | null,
): ResolvedChapterScopeSelection {
  const uniqueChapters: SelectedQaChapterScope[] = [];
  const seenNodeIds = new Set<string>();
  for (const chapter of selectedChapters) {
    const nodeId = chapter?.nodeId?.trim();
    if (!nodeId || seenNodeIds.has(nodeId)) continue;
    seenNodeIds.add(nodeId);
    uniqueChapters.push(chapter);
  }

  if (uniqueChapters.length === 0) {
    return {
      rangeFilter: baseRangeFilter ?? undefined,
      selectedNodeIds: [],
      singleChapter: null,
      chapterScopeLabels: [],
    };
  }

  const selectedNodeIds = uniqueChapters.map((item) => item.nodeId);
  const singleChapter = uniqueChapters.length === 1 ? uniqueChapters[0] : null;
  const pageStarts: number[] = [];
  const pageEnds: number[] = [];

  if (typeof baseRangeFilter?.pageStart === 'number') pageStarts.push(baseRangeFilter.pageStart);
  if (typeof baseRangeFilter?.pageEnd === 'number') pageEnds.push(baseRangeFilter.pageEnd);

  for (const chapter of uniqueChapters) {
    const zeroRange = resolveOutlineNodeZeroBasedPageRange(chapter);
    if (zeroRange) {
      pageStarts.push(zeroRange.pageStart);
      pageEnds.push(zeroRange.pageEnd);
    }
  }

  const selectedSectionPathPrefix = singleChapter
    ? (singleChapter.sectionPath && singleChapter.sectionPath.length > 0
        ? singleChapter.sectionPath.join(' > ')
        : singleChapter.title)
    : undefined;

  const rangeFilter: RagRetrievalRangeFilter = {
    ...(baseRangeFilter ?? {}),
    ...(singleChapter ? { nodeId: singleChapter.nodeId } : {}),
    nodeIds: selectedNodeIds,
    ...(pageStarts.length > 0 ? { pageStart: Math.min(...pageStarts) } : {}),
    ...(pageEnds.length > 0 ? { pageEnd: Math.max(...pageEnds) } : {}),
    ...(selectedSectionPathPrefix ? { sectionPathPrefix: selectedSectionPathPrefix } : {}),
  };

  return {
    rangeFilter,
    selectedNodeIds,
    selectedSectionPathPrefix,
    singleChapter,
    chapterScopeLabels: uniqueChapters.map((chapter) => {
      const range = formatOutlineNodePageRange(chapter);
      return range ? `${chapter.title} (${range})` : chapter.title;
    }),
  };
}

/**
 * Pure reducer for streaming `synthesis_chapter_progress` events during single long-document Map-Reduce.
 */
export function upsertSynthesisChapterProgress(
  current: readonly QaSynthesisChapterProgress[],
  incoming: QaSynthesisChapterProgress,
): QaSynthesisChapterProgress[] {
  const key = incoming.nodeId || `chapter:${incoming.chapterIndex}`;
  const next = [...current];
  const existingIndex = next.findIndex(
    (entry) => (entry.nodeId || `chapter:${entry.chapterIndex}`) === key,
  );
  if (existingIndex >= 0) {
    next[existingIndex] = { ...next[existingIndex], ...incoming };
  } else {
    next.push(incoming);
  }
  return next.sort((a, b) => a.chapterIndex - b.chapterIndex);
}

/**
 * Apply a locked single-chapter Prompt Caching context and cross-chapter RAG deduplication
 * to a retrieved QA context payload.
 *
 * Returns `lockedSectionTitle` (short heading label) and `lockedSectionContent` (deterministic
 * chapter body) separately from `documentText` so the backend injects the chapter body ONCE into
 * a stable pre-history slot rather than duplicating it in system instructions or per-turn context.
 */
export function applyLockedSectionToQaPayload(params: {
  documentText: string;
  citations: DocumentChatCitation[];
  retrievals: RagRetrievalResult[];
  qaContext: DocumentChatQaContext;
  lockedSection: LockedSectionContextPrefix | null | undefined;
  chapterScopeLabels?: string[];
}): {
  documentText: string;
  lockedSectionTitle?: string;
  lockedSectionContent?: string;
  citations: DocumentChatCitation[];
  retrievals: RagRetrievalResult[];
  qaContext: DocumentChatQaContext;
  dedupedCount: number;
} {
  const { documentText, citations, retrievals, qaContext, lockedSection, chapterScopeLabels } = params;
  const labels = chapterScopeLabels && chapterScopeLabels.length > 0 ? chapterScopeLabels : undefined;
  if (!lockedSection) {
    return {
      documentText,
      citations,
      retrievals,
      qaContext: labels ? { ...qaContext, chapterScopeLabels: labels } : qaContext,
      dedupedCount: 0,
    };
  }

  const dedupedRetrievals = dedupeRagChunksAgainstLockedSection(retrievals, lockedSection);
  const removedIdSet = new Set(dedupedRetrievals.removedChunkIds);
  const dedupedCitations = citations.filter((citation) => {
    const chunkId = citation.chunkId?.trim();
    if (chunkId && (lockedSection.excludedChunkIds.has(chunkId) || removedIdSet.has(chunkId))) {
      return false;
    }
    return true;
  });

  return {
    documentText,
    lockedSectionTitle: lockedSection.title,
    lockedSectionContent: lockedSection.prefixText,
    citations: dedupedCitations,
    retrievals: dedupedRetrievals.kept,
    qaContext: {
      ...qaContext,
      lockedSectionTitle: lockedSection.title,
      lockedSectionPrefixCached: lockedSection.cachingActive,
      ...(labels ? { chapterScopeLabels: labels } : {}),
    },
    dedupedCount: dedupedRetrievals.removedCount,
  };
}

export function shouldEnableQaSynthesisMapReduce(params: {
  skillId?: string | null;
  scopeMode: ReaderQaScopeMode;
  documentTextLength: number;
  isLongDocument?: boolean;
  pageCount?: number;
}): boolean {
  if (params.skillId !== 'mece-synthesis') return false;
  if (params.scopeMode !== 'current') {
    return params.documentTextLength > 24_000;
  }
  const longDoc =
    params.isLongDocument === true ||
    (typeof params.pageCount === 'number' && params.pageCount >= 50);
  return longDoc && params.documentTextLength > 12_000;
}

export function resolveLongDocTurnScopeAndPrefix(params: {
  directiveResolution: QaDirectiveResolution;
  selectedChapters?: SelectedQaChapterScope[];
  effectiveBlocks: readonly PositionedMineruBlock[];
}): {
  chapterScope: ResolvedChapterScopeSelection;
  lockedSection: LockedSectionContextPrefix | null;
} {
  const mergedChapters: SelectedQaChapterScope[] = [
    ...(params.selectedChapters ?? []),
    ...(params.directiveResolution.resolvedChapters ?? []).map((ch) => ({
      nodeId: ch.nodeId,
      title: ch.title,
      pageStart: ch.pageStart,
      pageEnd: ch.pageEnd,
      pageNumber: ch.displayPageStart,
      sectionPath: ch.sectionPath,
      tokenEstimate: ch.tokenEstimate,
    })),
  ];
  const chapterScope = resolveSelectedChapterScopeFilter(
    mergedChapters,
    buildRangeFilterFromQaDirectives(params.directiveResolution.directives),
  );
  const lockedSection = chapterScope.singleChapter
    ? buildLockedSectionPrefix({
        node: {
          nodeId: chapterScope.singleChapter.nodeId,
          title: chapterScope.singleChapter.title,
          pageStart: chapterScope.singleChapter.pageStart,
          pageEnd: chapterScope.singleChapter.pageEnd,
          pageNumber: chapterScope.singleChapter.pageNumber,
          sectionPath: chapterScope.singleChapter.sectionPath ?? [],
          tokenEstimate: chapterScope.singleChapter.tokenEstimate ?? 0,
        },
        chunks: extractLocalChunksForOutlineNode(params.effectiveBlocks, chapterScope.singleChapter),
      })
    : null;
  return { chapterScope, lockedSection };
}

export function buildSynthesisChapterProgressTrace(params: {
  existingTrace?: QaRetrievalTrace;
  round: number;
  maxRounds: number;
  steps: QaRetrievalStep[];
  roundNotes: Array<{ round: number; text: string }>;
  evidenceCount: number;
  event: QaSynthesisChapterProgress;
  chapterProgress: QaSynthesisChapterProgress[];
}): QaRetrievalTrace {
  return {
    ...(params.existingTrace ?? {
      mode: 'adaptive',
      roundsUsed: params.round || 1,
      maxRounds: params.maxRounds || params.event.totalChapters,
      toolCallCount: params.steps.length,
      totalEvidenceCount: params.evidenceCount,
      totalDurationMs: 0,
      steps: params.steps,
      roundNotes: params.roundNotes,
    }),
    groupingMode: 'node',
    chapterCount: params.event.totalChapters,
    chapterProgress: params.chapterProgress,
  };
}

export function resolveLongDocTurnMeta(
  outlineSnapshot: RagDocumentOutlineTreeResponse | null,
  pdfPageCount?: number,
): {
  pageCount?: number;
  isLongDocument: boolean;
  docType?: RagDocumentOutlineTreeResponse['docType'];
  structureConfidence?: number;
  outlinePreferred?: boolean;
} {
  const pageCount = outlineSnapshot?.pageCount || pdfPageCount || undefined;
  const isLongDocument =
    outlineSnapshot?.isLongDocument ?? (pageCount !== undefined && pageCount >= 50);
  return {
    pageCount,
    isLongDocument,
    docType: outlineSnapshot?.docType,
    structureConfidence: outlineSnapshot?.structureConfidence,
    outlinePreferred: outlineSnapshot?.outlinePreferred,
  };
}
