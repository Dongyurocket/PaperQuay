import {
  buildRenderableBlocks,
  extractAlgorithmFromMineruBlock,
  extractCaptionFromMineruBlock,
  extractMineruHeadingLevel,
  extractTableFootnoteFromMineruBlock,
  extractTableHtmlFromMineruBlock,
  extractTextFromMineruBlock,
  renderListMarkdownContent,
} from '../../services/mineru.ts';
import type { PositionedMineruBlock, SelectedExcerpt, StructuredExcerptBlock } from '../../types/reader.ts';
import { isValidBBox } from '../../utils/bbox.ts';
import { htmlTableToMarkdown, normalizeRawLatexExpression } from '../../utils/markdown.ts';
import {
  formatTranslatedTableContentAsMarkdown,
  parseTranslatedTablePayload,
} from '../../utils/tableTranslation.ts';
import { normalizeStructuredSelectionText } from '../../utils/text.ts';

export const DEFAULT_STRUCTURED_BLOCKS_MAX_CHARS = 500_000;

export interface StructuredBlocksPayloadOptions {
  visibleBlocks: PositionedMineruBlock[];
  selectedBlockIds: Iterable<string>;
  blockOverrides?: Record<string, string>;
  translations?: Record<string, string>;
  preferredSource?: 'original' | 'translated';
  maxChars?: number;
  maxBlocks?: number;
}

export interface StructuredBlocksPayload {
  text: string;
  totalChars: number;
  blockIds: string[];
  structuredBlocks: StructuredExcerptBlock[];
  sectionPath: string[];
  pageRange?: SelectedExcerpt['pageRange'];
  pdfLocation?: SelectedExcerpt['pdfLocation'];
  selectedBlockCount: number;
  formulaCount: number;
  tableCount: number;
  truncated: boolean;
  truncatedReason?: 'maxBlocks' | 'maxChars' | 'maxBlocksAndChars';
  toSelectedExcerpt(): SelectedExcerpt;
}

function headingLevel(block: PositionedMineruBlock, text: string): number {
  return extractMineruHeadingLevel(block) ?? text.match(/^(#{1,6})\s/)?.[1].length ?? 2;
}

function originalBlockText(block: PositionedMineruBlock): string {
  if (block.textOverride?.trim()) return block.textOverride.trim();
  switch (block.type) {
    case 'equation': {
      const raw = extractTextFromMineruBlock(block).trim()
        .replace(/^\$\$([\s\S]*)\$\$$/, '$1')
        .replace(/^\\\[([\s\S]*)\\\]$/, '$1');
      const latex = normalizeRawLatexExpression(raw).trim();
      return latex ? `$$\n${latex}\n$$` : '';
    }
    case 'table': {
      const table = htmlTableToMarkdown(extractTableHtmlFromMineruBlock(block) ?? '').trim();
      return table
        ? [extractCaptionFromMineruBlock(block), table, extractTableFootnoteFromMineruBlock(block)]
          .map((part) => part.trim()).filter(Boolean).join('\n\n')
        : extractTextFromMineruBlock(block);
    }
    case 'list':
      return renderListMarkdownContent(block.content).trim() || extractTextFromMineruBlock(block);
    case 'title': {
      const title = extractTextFromMineruBlock(block).trim();
      const level = Math.max(1, Math.min(4, headingLevel(block, title)));
      return title ? `${'#'.repeat(level)} ${title.replace(/^#{1,6}\s+/, '')}` : '';
    }
    case 'image':
      return extractCaptionFromMineruBlock(block).trim();
    case 'algorithm': {
      const { caption, lines } = extractAlgorithmFromMineruBlock(block);
      return [caption.trim(), lines.map((line) => `    ${line}`).join('\n')]
        .filter(Boolean).join('\n\n');
    }
    default: {
      const renderable = buildRenderableBlocks([block])[0];
      return renderable.plainText.trim() ? renderable.markdown || renderable.plainText : '';
    }
  }
}

/** Pure source extraction: selection and section ancestry follow document order, never click order. */
export function extractStructuredBlocksPayload(options: StructuredBlocksPayloadOptions): StructuredBlocksPayload {
  const {
    visibleBlocks, blockOverrides = {}, translations = {}, preferredSource = 'original',
  } = options;
  const maxChars = Math.max(0, Math.floor(options.maxChars ?? DEFAULT_STRUCTURED_BLOCKS_MAX_CHARS));
  const maxBlocks = Math.max(0, Math.floor(options.maxBlocks ?? Number.POSITIVE_INFINITY));
  const selectedIds = new Set(options.selectedBlockIds);
  if (selectedIds.size === 0) {
    const emptyPayload: StructuredBlocksPayload = {
      text: '',
      totalChars: 0,
      blockIds: [],
      structuredBlocks: [],
      sectionPath: [],
      pageRange: undefined,
      pdfLocation: undefined,
      selectedBlockCount: 0,
      formulaCount: 0,
      tableCount: 0,
      truncated: false,
      truncatedReason: undefined,
      toSelectedExcerpt: () => ({
        text: '',
        source: 'blocks',
        origin: 'pdf-block',
        blockId: undefined,
        blockIds: [],
        structuredBlocks: [],
        sectionPath: [],
        pageRange: undefined,
        pdfLocation: undefined,
        createdAt: Date.now(),
      }),
    };
    return emptyPayload;
  }
  const selected = visibleBlocks.filter((block) => selectedIds.has(block.blockId));
  const firstIndex = selected.length ? visibleBlocks.indexOf(selected[0]) : 0;
  const headings: Array<{ level: number; text: string }> = [];
  for (let index = 0; index < firstIndex; index += 1) {
    const block = visibleBlocks[index];
    if (block.type !== 'title') continue;
    const text = (blockOverrides[block.blockId] ?? block.textOverride
      ?? extractTextFromMineruBlock(block)).trim();
    const level = headingLevel(block, text);
    while (headings.length && headings[headings.length - 1].level >= level) headings.pop();
    if (text) headings.push({ level, text: text.replace(/^#{1,6}\s+/, '') });
  }

  const structuredBlocks: StructuredExcerptBlock[] = [];
  let chars = 0;
  let charsExceeded = false;
  for (const block of selected.slice(0, maxBlocks)) {
    const translation = preferredSource === 'translated' ? translations[block.blockId] : undefined;
    const translatedTable = block.type === 'table' && translation
      ? parseTranslatedTablePayload(translation) : null;
    const text = translation?.trim()
      ? translatedTable ? formatTranslatedTableContentAsMarkdown(translatedTable) : translation.trim()
      : blockOverrides[block.blockId] !== undefined
        ? blockOverrides[block.blockId].trim()
        : originalBlockText(block).trimEnd();
    const separator = structuredBlocks.length ? 2 : 0;
    // Keep whole source blocks, including complete formula/table syntax. A block that does
    // not fit is omitted, and the action bar explicitly reports the retained prefix.
    if (chars + separator + text.length > maxChars) {
      charsExceeded = true;
      if (structuredBlocks.length === 0 && maxChars > 0) {
        // A single oversized first block must never collapse the entire payload to empty.
        // Retain a formula-safe prefix so local copy/note actions remain usable.
        const prefix = normalizeStructuredSelectionText(text, { maxLength: maxChars });
        if (prefix) {
          structuredBlocks.push({
            blockId: block.blockId,
            blockType: block.type,
            pageIndex: block.pageIndex,
            text: prefix,
            hasBBox: isValidBBox(block.bbox),
          });
        }
      }
      break;
    }
    chars += separator + text.length;
    structuredBlocks.push({
      blockId: block.blockId,
      blockType: block.type,
      pageIndex: block.pageIndex,
      text,
      hasBBox: isValidBBox(block.bbox),
    });
  }
  const blockIds = structuredBlocks.map((block) => block.blockId);
  const includedIds = new Set(blockIds);
  const included = selected.filter((block) => includedIds.has(block.blockId));
  const located = included.find((block) => isValidBBox(block.bbox));
  let startPage = Infinity;
  let endPage = -Infinity;
  for (let index = 0; index < included.length; index += 1) {
    const page = included[index].pageIndex + 1;
    if (page < startPage) startPage = page;
    if (page > endPage) endPage = page;
  }
  const blocksExceeded = selected.length > maxBlocks;
  const text = structuredBlocks.map((block) => block.text).filter(Boolean).join('\n\n');
  const payload: StructuredBlocksPayload = {
    text,
    totalChars: text.length,
    blockIds,
    structuredBlocks,
    sectionPath: headings.map((heading) => heading.text),
    pageRange: included.length ? { startPage, endPage } : undefined,
    pdfLocation: located ? {
      pageNumber: located.pageIndex + 1,
      bbox: located.bbox,
      bboxCoordinateSystem: located.bboxCoordinateSystem,
      bboxPageSize: located.bboxPageSize,
    } : undefined,
    selectedBlockCount: selected.length,
    formulaCount: selected.filter((block) => block.type === 'equation').length,
    tableCount: selected.filter((block) => block.type === 'table').length,
    truncated: blocksExceeded || charsExceeded,
    truncatedReason: blocksExceeded && charsExceeded ? 'maxBlocksAndChars'
      : blocksExceeded ? 'maxBlocks' : charsExceeded ? 'maxChars' : undefined,
    toSelectedExcerpt: () => ({
      text: payload.text,
      source: 'blocks',
      origin: 'pdf-block',
      blockId: payload.blockIds[0],
      blockIds: [...payload.blockIds],
      structuredBlocks: payload.structuredBlocks.map((block) => ({ ...block })),
      sectionPath: [...payload.sectionPath],
      pageRange: payload.pageRange ? { ...payload.pageRange } : undefined,
      pdfLocation: payload.pdfLocation,
      createdAt: Date.now(),
    }),
  };
  return payload;
}
