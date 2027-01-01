import type { MineruBlockBase, MineruPage, PositionedMineruBlock } from '../../types/reader.ts';
import {
  extractMineruHeadingLevel,
  extractMineruHeadingText,
  flattenMineruPages,
  type FlattenMineruPagesState,
} from '../../services/mineru.ts';

export { extractMineruHeadingLevel };

export const MINERU_PARSE_PAGE_BATCH = 25;

export interface MineruDocumentMetadata {
  pageCount: number;
  blockCount: number;
  sourcePath?: string;
  title?: string;
  hasReplacementChar?: boolean;
}

export interface MineruOutlineIndexItem {
  blockId: string;
  pageIndex: number;
  level: number | null;
  title: string;
}

export interface MineruPageSegment {
  segmentIndex: number;
  totalSegments: number;
  startPageIndex: number;
  pageCount: number;
  pages: MineruPage[];
  blocks: PositionedMineruBlock[];
  hasReplacementChar: boolean;
  done: boolean;
}

export interface MineruDocumentParts {
  metadata: MineruDocumentMetadata;
  outlineIndex: MineruOutlineIndexItem[];
  segments: MineruPageSegment[];
}

/**
 * 递归扫描字符串字段是否包含 Unicode 替换字符（U+FFFD），严禁使用 JSON.stringify，
 * 避免在 20,000+ 块超长书籍上产生数十 MB 临时序列化字符串与主线程阻塞。
 */
export function containsReplacementCharDeep(value: unknown, depth = 0): boolean {
  if (value == null || depth > 12) return false;
  if (typeof value === 'string') {
    return value.includes('\uFFFD');
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      if (containsReplacementCharDeep(value[i], depth + 1)) {
        return true;
      }
    }
    return false;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    for (const key in record) {
      if (
        Object.prototype.hasOwnProperty.call(record, key)
        && containsReplacementCharDeep(record[key], depth + 1)
      ) {
        return true;
      }
    }
  }
  return false;
}

export function blockHasReplacementChar(
  block: (Pick<MineruBlockBase, 'content'> & { text?: unknown }) | null | undefined,
): boolean {
  if (!block) return false;
  if (typeof block.text === 'string' && block.text.includes('\uFFFD')) {
    return true;
  }
  return containsReplacementCharDeep(block.content);
}

export function sliceMineruPages<T>(pages: readonly T[], start: number, count: number): T[] {
  const from = Number.isFinite(start) ? Math.max(0, Math.floor(start)) : 0;
  const size = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  return pages.slice(from, from + size);
}

export function extractMineruBlockText(block: MineruBlockBase): string {
  if (block.type === 'title') {
    return extractMineruHeadingText(block);
  }
  const content = block.content;
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (typeof content === 'object') {
    const raw = content as Record<string, unknown>;
    if (typeof raw.text === 'string') return raw.text;
    if (typeof raw.title === 'string') return raw.title;
  }
  return extractMineruHeadingText(block);
}

/**
 * 从解析页面提取轻量章节索引（仅包含标题块的 blockId、pageIndex、层级和标题文字）。
 * 体积极小，主线程可优先获取并在正文渲染前构建完整目录。
 */
export function extractMineruOutlineIndex(pages: readonly MineruPage[]): MineruOutlineIndexItem[] {
  const items: MineruOutlineIndexItem[] = [];
  for (let pageIndex = 0; pageIndex < pages.length; pageIndex++) {
    const page = pages[pageIndex];
    if (!Array.isArray(page)) continue;
    for (let blockIndex = 0; blockIndex < page.length; blockIndex++) {
      const block = page[blockIndex];
      if (!block || block.type !== 'title') continue;
      const text = extractMineruHeadingText(block);
      if (!text) continue;
      const level = extractMineruHeadingLevel(block);
      items.push({
        blockId: `page-${pageIndex + 1}-block-${blockIndex + 1}`,
        pageIndex,
        level,
        title: text,
      });
    }
  }
  return items;
}

/**
 * 将整篇 MinerU 结果拆分为元数据、章节索引和正文分段。
 * 传输大结果时按页分段传输，避免整篇长任务或大体积结构化克隆开销。
 */
export function splitMineruPagesIntoParts(
  pages: readonly MineruPage[],
  batchSize = MINERU_PARSE_PAGE_BATCH,
  sourcePath?: string,
): MineruDocumentParts {
  const safeBatch = Math.max(1, Math.floor(batchSize));
  const pageCount = pages.length;
  let totalBlocks = 0;
  for (const page of pages) {
    if (Array.isArray(page)) totalBlocks += page.length;
  }

  const metadata: MineruDocumentMetadata = {
    pageCount,
    blockCount: totalBlocks,
    sourcePath,
    hasReplacementChar: false,
  };

  const outlineIndex = extractMineruOutlineIndex(pages);

  const segments: MineruPageSegment[] = [];
  const totalSegments = Math.max(1, Math.ceil(pageCount / safeBatch));

  if (pageCount === 0) {
    segments.push({
      segmentIndex: 0,
      totalSegments: 1,
      startPageIndex: 0,
      pageCount: 0,
      pages: [],
      blocks: [],
      hasReplacementChar: false,
      done: true,
    });
  } else {
    let anyReplacementChar = false;
    const carryState: FlattenMineruPagesState = {
      lastTextParagraph: null,
      lastContentfulTable: null,
      lastLogicalContinuationAnchor: null,
    };
    for (let i = 0; i < totalSegments; i++) {
      const startPageIndex = i * safeBatch;
      const pageSlice = pages.slice(startPageIndex, startPageIndex + safeBatch);
      const flattenedSlice = flattenMineruPages(pageSlice as MineruPage[], {
        pageIndexOffset: startPageIndex,
        state: carryState,
      });

      let segmentHasReplacementChar = false;
      for (let b = 0; b < flattenedSlice.length; b += 1) {
        if (blockHasReplacementChar(flattenedSlice[b])) {
          segmentHasReplacementChar = true;
          break;
        }
      }
      if (segmentHasReplacementChar) {
        anyReplacementChar = true;
      }

      segments.push({
        segmentIndex: i,
        totalSegments,
        startPageIndex,
        pageCount: pageSlice.length,
        pages: pageSlice as MineruPage[],
        blocks: flattenedSlice,
        hasReplacementChar: segmentHasReplacementChar,
        done: i === totalSegments - 1,
      });
    }
    metadata.hasReplacementChar = anyReplacementChar;
  }

  return {
    metadata,
    outlineIndex,
    segments,
  };
}
