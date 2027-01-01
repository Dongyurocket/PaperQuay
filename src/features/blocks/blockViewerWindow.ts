import type { VirtualSizeIndex, VirtualWindow } from '../../utils/virtualWindow';

export const BLOCK_ITEM_GAP_PX = 4;
export const BLOCK_WINDOW_OVERSCAN = 8;
export const BLOCK_WINDOW_VIEWPORT_FALLBACK_PX = 900;
export const DEFAULT_MAX_PINNED_SELECTION_SPAN = 120;

function clampWindowIndex(value: number, itemCount: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }

  return Math.min(itemCount, Math.max(0, Math.floor(value)));
}

function sumItemSizes(
  startIndex: number,
  endIndex: number,
  getItemSize: (index: number) => number,
): number {
  let total = 0;

  for (let index = startIndex; index < endIndex; index += 1) {
    total += Math.max(0, getItemSize(index));
  }

  return total;
}

/**
 * Expands the virtual window so a long drag selection can keep its anchor blocks mounted.
 * The viewport window is preserved whenever possible; when the requested span exceeds the
 * defensive cap, the far side away from the viewport is trimmed.
 */
export function expandVirtualWindowForSelection(options: {
  window: VirtualWindow;
  itemCount: number;
  getItemSize: (index: number) => number;
  sizeIndex?: Pick<VirtualSizeIndex, 'getOffset'>;
  anchorRange: { minIndex: number; maxIndex: number } | null;
  buffer?: number;
  maxPinnedSpan?: number;
}): { window: VirtualWindow; spanCapped: boolean } {
  const { window, getItemSize, sizeIndex, anchorRange } = options;
  const itemCount = Math.max(0, Math.floor(options.itemCount));

  if (!anchorRange || itemCount <= 0) {
    return { window, spanCapped: false };
  }

  const buffer = Math.max(0, Math.floor(options.buffer ?? 2));
  const maxPinnedSpan = Math.max(
    0,
    Math.floor(options.maxPinnedSpan ?? DEFAULT_MAX_PINNED_SELECTION_SPAN),
  );
  const viewportStart = clampWindowIndex(window.startIndex, itemCount);
  const viewportEnd = Math.max(
    viewportStart,
    clampWindowIndex(Math.max(window.startIndex, window.endIndex), itemCount),
  );
  const rangeStart = clampWindowIndex(
    Math.min(anchorRange.minIndex, anchorRange.maxIndex),
    itemCount,
  );
  const rangeEnd = clampWindowIndex(
    Math.max(anchorRange.minIndex, anchorRange.maxIndex) + 1,
    itemCount,
  );

  let nextStart = Math.min(viewportStart, Math.max(0, rangeStart - buffer));
  let nextEnd = Math.max(viewportEnd, Math.min(itemCount, rangeEnd + buffer));

  if (nextEnd < nextStart) {
    nextEnd = nextStart;
  }

  let spanCapped = false;

  if (nextEnd - nextStart > maxPinnedSpan) {
    spanCapped = true;
    const viewportSpan = viewportEnd - viewportStart;

    if (viewportSpan >= maxPinnedSpan) {
      // A viewport larger than the cap cannot be preserved in full; retain its leading edge.
      nextStart = viewportStart;
      nextEnd = Math.min(itemCount, viewportStart + maxPinnedSpan);
    } else {
      let overflow = nextEnd - nextStart - maxPinnedSpan;
      const topExtension = viewportStart - nextStart;
      const bottomExtension = nextEnd - viewportEnd;

      if (topExtension >= bottomExtension) {
        const trimTop = Math.min(topExtension, overflow);
        nextStart += trimTop;
        overflow -= trimTop;

        if (overflow > 0) {
          nextEnd -= Math.min(bottomExtension, overflow);
        }
      } else {
        const trimBottom = Math.min(bottomExtension, overflow);
        nextEnd -= trimBottom;
        overflow -= trimBottom;

        if (overflow > 0) {
          nextStart += Math.min(topExtension, overflow);
        }
      }

      if (nextEnd - nextStart > maxPinnedSpan) {
        nextEnd = Math.min(nextEnd, nextStart + maxPinnedSpan);
      }
    }
  }

  const paddingStart = sizeIndex
    ? sizeIndex.getOffset(nextStart)
    : sumItemSizes(0, nextStart, getItemSize);
  const paddingEnd = sizeIndex
    ? Math.max(0, window.totalSize - sizeIndex.getOffset(nextEnd))
    : Math.max(0, window.totalSize - paddingStart - sumItemSizes(nextStart, nextEnd, getItemSize));

  return {
    window: {
      startIndex: nextStart,
      endIndex: nextEnd,
      paddingStart,
      paddingEnd,
      totalSize: window.totalSize,
    },
    spanCapped,
  };
}

/** Resolve a heading and everything beneath it until the next sibling or higher heading. */
export function resolveSectionBlockIds<T extends { blockId: string; type: string }>(
  visibleBlocks: readonly T[],
  headingBlockId: string,
  getHeadingLevel: (block: T) => number | null | undefined,
): string[] {
  const headingIndex = visibleBlocks.findIndex((block) => block.blockId === headingBlockId);
  const headingBlock = visibleBlocks[headingIndex];

  if (!headingBlock || headingBlock.type !== 'title') {
    return [];
  }

  const rawHeadingLevel = getHeadingLevel(headingBlock);
  const headingLevel =
    typeof rawHeadingLevel === 'number' && Number.isFinite(rawHeadingLevel)
      ? rawHeadingLevel
      : 1;
  const blockIds = [headingBlock.blockId];

  for (let index = headingIndex + 1; index < visibleBlocks.length; index += 1) {
    const block = visibleBlocks[index];

    if (block.type === 'title') {
      const level = getHeadingLevel(block);

      if (typeof level === 'number' && Number.isFinite(level) && level <= headingLevel) {
        break;
      }
    }

    blockIds.push(block.blockId);
  }

  return blockIds;
}

/** Resolve all visible blocks on one 0-based page, preserving document order. */
export function resolvePageBlockIds<T extends { blockId: string; pageIndex: number }>(
  visibleBlocks: readonly T[],
  pageIndex: number,
): string[] {
  return visibleBlocks
    .filter((block) => block.pageIndex === pageIndex)
    .map((block) => block.blockId);
}

const BASE_HEIGHTS: Record<string, number> = {
  title: 72,
  heading: 48,
  image: 280,
  table: 240,
  equation: 88,
  list: 96,
  caption: 44,
  code: 140,
  algorithm: 180,
  page_header: 36,
  page_footer: 36,
  page_number: 32,
  page_footnote: 40,
  page_aside_text: 40,
};

const VISUAL_BLOCK_TYPES = new Set(['image', 'table', 'equation']);

export interface BlockTextMetrics {
  trimmedLength: number;
  effectiveChars: number;
  explicitLineBreaks: number;
}

const EMPTY_TEXT_METRICS: BlockTextMetrics = Object.freeze({
  trimmedLength: 0,
  effectiveChars: 0,
  explicitLineBreaks: 0,
});

interface CachedBlockTextMetrics {
  plainText: string;
  metrics: BlockTextMetrics;
}

const blockTextMetricsCache = new WeakMap<object, CachedBlockTextMetrics>();

function isTrimWhitespace(code: number): boolean {
  if (code <= 0x20) {
    return code === 0x20 || (code >= 0x09 && code <= 0x0d);
  }
  if (code < 0xa0) {
    return false;
  }
  return (
    code === 0xa0 ||
    code === 0xfeff ||
    code === 0x3000 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f
  );
}

/**
 * Single-pass charCodeAt scanner computing trimmed length, CJK/wide-aware effective
 * character count, and explicit newline count with zero regex or substring allocations.
 */
export function extractBlockTextMetrics(plainText: string): BlockTextMetrics {
  const length = plainText.length;
  let start = 0;
  while (start < length && isTrimWhitespace(plainText.charCodeAt(start))) {
    start += 1;
  }
  if (start >= length) {
    return EMPTY_TEXT_METRICS;
  }

  let end = length - 1;
  while (end > start && isTrimWhitespace(plainText.charCodeAt(end))) {
    end -= 1;
  }

  let wideCount = 0;
  let explicitLineBreaks = 0;
  for (let index = start; index <= end; index += 1) {
    const code = plainText.charCodeAt(index);
    if (code >= 0x3000) {
      if (
        code <= 0x9fff ||
        (code >= 0xf900 && code <= 0xfaff) ||
        (code >= 0xff00 && code <= 0xffef)
      ) {
        wideCount += 1;
      }
    } else if (code === 0x0a) {
      explicitLineBreaks += 1;
    }
  }

  const trimmedLength = end - start + 1;
  return {
    trimmedLength,
    effectiveChars: trimmedLength + wideCount * 0.85,
    explicitLineBreaks,
  };
}

export interface BlockHeightEstimateInput {
  type: string;
  plainText?: string;
  textLength?: number;
  effectiveChars?: number;
  explicitLineBreaks?: number;
}

export interface BlockHeightEstimateOptions {
  scale: number;
  compactMode: boolean;
  bilingual: boolean;
}

/**
 * Returns cached text metrics for a block object when `plainText` is present,
 * invalidating automatically if `plainText` reference changes on the same object.
 */
export function getBlockTextMetrics(block: BlockHeightEstimateInput): BlockTextMetrics | null {
  if (typeof block.effectiveChars === 'number' && Number.isFinite(block.effectiveChars)) {
    const effectiveChars = Math.max(0, block.effectiveChars);
    if (effectiveChars === 0) {
      return EMPTY_TEXT_METRICS;
    }
    const explicitLineBreaks =
      typeof block.explicitLineBreaks === 'number' && Number.isFinite(block.explicitLineBreaks)
        ? Math.max(0, Math.floor(block.explicitLineBreaks))
        : 0;
    return {
      trimmedLength: effectiveChars,
      effectiveChars,
      explicitLineBreaks,
    };
  }

  if (typeof block.plainText === 'string') {
    const cached = blockTextMetricsCache.get(block);
    if (cached && cached.plainText === block.plainText) {
      return cached.metrics;
    }
    const metrics = extractBlockTextMetrics(block.plainText);
    blockTextMetricsCache.set(block, { plainText: block.plainText, metrics });
    return metrics;
  }

  if (typeof block.textLength === 'number' && Number.isFinite(block.textLength)) {
    const len = Math.max(0, block.textLength);
    if (len === 0) {
      return EMPTY_TEXT_METRICS;
    }
    return {
      trimmedLength: len,
      effectiveChars: len,
      explicitLineBreaks: 0,
    };
  }

  return null;
}

function estimateTextBaseHeight(block: BlockHeightEstimateInput): number | null {
  const { type } = block;
  if (
    type !== 'paragraph' &&
    type !== 'list' &&
    type !== 'caption' &&
    type !== 'code' &&
    type !== 'algorithm' &&
    type !== 'title' &&
    type !== 'heading'
  ) {
    return null;
  }

  const metrics = getBlockTextMetrics(block);
  if (!metrics || metrics.effectiveChars <= 0) {
    return null;
  }

  const { effectiveChars, explicitLineBreaks } = metrics;

  switch (type) {
    case 'paragraph':
    case 'list':
    case 'caption': {
      const charsPerLine = type === 'list' ? 56 : 64;
      const lineHeight = 26.25;
      const verticalPadding = 24;
      const wrappedLines = Math.max(1, Math.ceil(effectiveChars / charsPerLine));
      const totalLines = Math.max(wrappedLines, explicitLineBreaks + 1);
      return Math.min(1200, Math.max(48, verticalPadding + totalLines * lineHeight));
    }
    case 'code':
    case 'algorithm': {
      const wrappedLines = Math.max(3, Math.ceil(effectiveChars / 66), explicitLineBreaks + 1);
      return Math.min(900, 44 + wrappedLines * 22);
    }
    case 'title':
    case 'heading': {
      const wrappedLines = Math.max(1, Math.ceil(effectiveChars / 42));
      return Math.min(240, 36 + wrappedLines * 32);
    }
    default:
      return null;
  }
}

export function estimateBlockHeight(
  block: BlockHeightEstimateInput,
  options: BlockHeightEstimateOptions,
): number {
  const scale = Number.isFinite(options.scale) && options.scale > 0 ? options.scale : 1;
  const compact = options.compactMode ? 0.86 : 1;
  const bilingual = options.bilingual && !VISUAL_BLOCK_TYPES.has(block.type) ? 1.65 : 1;
  const textAwareBase = estimateTextBaseHeight(block);
  const base = textAwareBase ?? BASE_HEIGHTS[block.type] ?? 80;

  return Math.max(36, Math.round(base * scale * compact * bilingual));
}

export interface BlockScrollAnchorItem {
  blockId: string;
}

export interface BlockListScrollTransitionInput<T extends BlockScrollAnchorItem> {
  previousDocumentKey: string;
  nextDocumentKey: string;
  previousBlocks: readonly T[];
  nextBlocks: readonly T[];
  currentScrollTop: number;
  heightMap: Record<string, number>;
  estimateHeight: (block: T) => number;
  itemGapPx?: number;
}

export interface BlockListScrollTransitionResult {
  reset: boolean;
  nextHeightMap: Record<string, number>;
  nextScrollTop: number;
}

/**
 * 在 `visibleBlocks` 列表变更时决定是否重置滚动条与高度缓存：
 * - 文档身份（`mineruPath`）切换时：清空 `heightMap` 并回到顶部（`scrollTop = 0`）；
 * - 同文档内隐藏/删除单块、切换页眉页脚或增量追加分片时：保留剩余块的已测高度，
 *   并根据当前视口顶部锚点块的新偏移维持阅读位置不动。
 */
export function resolveBlockListScrollTransition<T extends BlockScrollAnchorItem>({
  previousDocumentKey,
  nextDocumentKey,
  previousBlocks,
  nextBlocks,
  currentScrollTop,
  heightMap,
  estimateHeight,
  itemGapPx = BLOCK_ITEM_GAP_PX,
}: BlockListScrollTransitionInput<T>): BlockListScrollTransitionResult {
  if (previousDocumentKey !== nextDocumentKey) {
    return {
      reset: true,
      nextHeightMap: {},
      nextScrollTop: 0,
    };
  }

  const nextIdSet = new Set(nextBlocks.map((block) => block.blockId));
  const nextHeightMap: Record<string, number> = {};
  for (const [blockId, measured] of Object.entries(heightMap)) {
    if (nextIdSet.has(blockId)) {
      nextHeightMap[blockId] = measured;
    }
  }

  const safeScrollTop = Number.isFinite(currentScrollTop) && currentScrollTop > 0 ? currentScrollTop : 0;
  if (safeScrollTop === 0 || previousBlocks.length === 0 || nextBlocks.length === 0) {
    return {
      reset: false,
      nextHeightMap,
      nextScrollTop: safeScrollTop === 0 ? 0 : 0,
    };
  }

  const itemSizeOf = (block: T, index: number, total: number, map: Record<string, number>) => {
    const content = map[block.blockId] ?? estimateHeight(block);
    return content + (index < total - 1 ? itemGapPx : 0);
  };

  // 找到当前视口最顶部的锚点块及块内滚动偏移
  let cursor = 0;
  let anchorIndex = previousBlocks.length - 1;
  let anchorOffsetWithinBlock = 0;
  for (let index = 0; index < previousBlocks.length; index += 1) {
    const size = itemSizeOf(previousBlocks[index], index, previousBlocks.length, heightMap);
    if (cursor + size > safeScrollTop) {
      anchorIndex = index;
      anchorOffsetWithinBlock = Math.max(0, safeScrollTop - cursor);
      break;
    }
    cursor += size;
  }

  let targetAnchorBlockId: string | null = null;
  let preserveIntraBlockOffset = true;

  if (nextIdSet.has(previousBlocks[anchorIndex].blockId)) {
    targetAnchorBlockId = previousBlocks[anchorIndex].blockId;
  } else {
    // 若锚点块自身被隐藏/删除，依次向后、向前寻找最近的存活兄弟块
    preserveIntraBlockOffset = false;
    for (let forward = anchorIndex + 1; forward < previousBlocks.length; forward += 1) {
      if (nextIdSet.has(previousBlocks[forward].blockId)) {
        targetAnchorBlockId = previousBlocks[forward].blockId;
        break;
      }
    }
    if (!targetAnchorBlockId) {
      for (let backward = anchorIndex - 1; backward >= 0; backward -= 1) {
        if (nextIdSet.has(previousBlocks[backward].blockId)) {
          targetAnchorBlockId = previousBlocks[backward].blockId;
          break;
        }
      }
    }
  }

  if (!targetAnchorBlockId) {
    return {
      reset: false,
      nextHeightMap,
      nextScrollTop: safeScrollTop,
    };
  }

  let nextOffset = 0;
  for (let index = 0; index < nextBlocks.length; index += 1) {
    if (nextBlocks[index].blockId === targetAnchorBlockId) {
      break;
    }
    nextOffset += itemSizeOf(nextBlocks[index], index, nextBlocks.length, nextHeightMap);
  }

  return {
    reset: false,
    nextHeightMap,
    nextScrollTop: Math.max(
      0,
      Math.round(nextOffset + (preserveIntraBlockOffset ? anchorOffsetWithinBlock : 0)),
    ),
  };
}
