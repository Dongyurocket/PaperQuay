export const BLOCK_ITEM_GAP_PX = 4;
export const BLOCK_WINDOW_OVERSCAN = 8;
export const BLOCK_WINDOW_VIEWPORT_FALLBACK_PX = 900;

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
const WIDE_CHAR_PATTERN = /[\u3000-\u9fff\uf900-\ufaff\uff00-\uffef]/g;

export interface BlockHeightEstimateInput {
  type: string;
  plainText?: string;
  textLength?: number;
}

export interface BlockHeightEstimateOptions {
  scale: number;
  compactMode: boolean;
  bilingual: boolean;
}

function estimateTextBaseHeight(block: BlockHeightEstimateInput): number | null {
  const hasPlainText = typeof block.plainText === 'string';
  const hasTextLength = typeof block.textLength === 'number' && Number.isFinite(block.textLength);
  if (!hasPlainText && !hasTextLength) {
    return null;
  }

  let effectiveChars = 0;
  let explicitLineBreaks = 0;
  if (hasPlainText) {
    const trimmed = block.plainText!.trim();
    if (!trimmed) {
      return null;
    }
    const wideMatches = trimmed.match(WIDE_CHAR_PATTERN);
    const wideCount = wideMatches ? wideMatches.length : 0;
    effectiveChars = trimmed.length + wideCount * 0.85;
    explicitLineBreaks = (trimmed.match(/\n/g) ?? []).length;
  } else {
    const len = Math.max(0, block.textLength!);
    if (len === 0) {
      return null;
    }
    effectiveChars = len;
  }

  switch (block.type) {
    case 'paragraph':
    case 'list':
    case 'caption': {
      const charsPerLine = block.type === 'list' ? 56 : 64;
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
