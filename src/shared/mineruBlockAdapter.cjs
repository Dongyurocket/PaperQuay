'use strict';

// Pure shared MinerU v1 / v2 / middle.json block normalization and page-block
// addressing adapter. Zero require() calls so both browser/Vite bundles and
// Node/Electron/MCP runtimes share identical block normalization and blockId rules.

const FLAT_CONTENT_KEYS = [
  'text',
  'text_level',
  'level',
  'table_body',
  'table_caption',
  'table_footnote',
  'image_caption',
  'image_footnote',
  'chart_caption',
  'chart_footnote',
  'algorithm_content',
  'algorithm_caption',
  'img_path',
  'code_body',
  'code_content',
  'code_caption',
  'code_footnote',
  'language',
  'lang',
  'sub_type',
  'html',
  'image_source',
  'path',
  'image_path',
  'caption',
  'footnote',
  'paragraph_content',
  'title_content',
  'list_content',
  'list_items',
  'math_content',
  'latex',
];

const MIDDLE_ASSET_KEYS = ['html', 'table_body', 'img_path', 'image_path', 'image_source'];

/** @param {unknown} input @returns {Record<string, unknown> | null} */
function asRecord(input) {
  return input && typeof input === 'object' && !Array.isArray(input)
    ? /** @type {Record<string, unknown>} */ (input)
    : null;
}

/** @param {unknown} value @returns {number | null} */
function toFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** @param {unknown} value @returns {[number, number, number, number] | undefined} */
function readBBox(value) {
  if (!Array.isArray(value) || value.length !== 4) return undefined;
  const x0 = toFiniteNumber(value[0]);
  const y0 = toFiniteNumber(value[1]);
  const x1 = toFiniteNumber(value[2]);
  const y1 = toFiniteNumber(value[3]);
  if (x0 == null || y0 == null || x1 == null || y1 == null) return undefined;
  if (x1 <= x0 || y1 <= y0) return undefined;
  return [x0, y0, x1, y1];
}

/** @param {unknown} value @returns {[number, number] | undefined} */
function readPageSize(value) {
  if (!Array.isArray(value) || value.length < 2) return undefined;
  const width = toFiniteNumber(value[0]);
  const height = toFiniteNumber(value[1]);
  if (!width || !height || width <= 0 || height <= 0) return undefined;
  return [width, height];
}

/**
 * Normalize raw MinerU block type strings across v1, v2, and middle.json.
 * @param {unknown} rawType
 * @param {unknown} [textLevel]
 * @returns {string}
 */
function normalizeRawBlockType(rawType, textLevel) {
  const type = typeof rawType === 'string' && rawType.trim() ? rawType.trim() : 'paragraph';
  const lowerType = type.toLowerCase();

  if (lowerType === 'text') {
    return Number(textLevel) > 0 ? 'title' : 'paragraph';
  }
  if (lowerType.includes('title')) return 'title';
  if (lowerType.includes('table')) return 'table';
  if (lowerType.includes('image')) return 'image';
  if (lowerType.includes('chart') || lowerType.includes('figure')) return 'image';
  if (lowerType.includes('equation')) return 'equation';
  if (lowerType.includes('algorithm')) return 'algorithm';
  if (lowerType.includes('code')) return 'code';
  if (lowerType.includes('list')) return 'list';
  return type;
}

/**
 * Lift v1 flat block fields into a normalized `content` record without losing
 * nested v2 `block.content` properties.
 * @param {Record<string, unknown>} rawBlock
 * @returns {Record<string, unknown>}
 */
function pickFlatContent(rawBlock) {
  const nestedContent = asRecord(rawBlock.content);
  /** @type {Record<string, unknown>} */
  const content = nestedContent
    ? { ...nestedContent }
    : rawBlock.content != null
      ? { value: rawBlock.content }
      : {};

  for (const key of FLAT_CONTENT_KEYS) {
    if (!(key in content) && key in rawBlock) {
      content[key] = rawBlock[key];
    }
  }

  return Object.keys(content).length > 0 ? content : { value: rawBlock.content ?? null };
}

/**
 * Default span math extractor for pure Node/MCP callers (Desktop may pass a
 * richer formatter hook).
 * @param {Record<string, unknown>} rawSpan
 * @returns {string}
 */
function defaultSpanMathText(rawSpan) {
  for (const candidate of [rawSpan.math_content, rawSpan.content, rawSpan.latex, rawSpan.text, rawSpan.value]) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim().replace(/^\$\$?|\$\$?$/g, '').trim();
    }
  }
  return '';
}

/**
 * Default span text extractor for pure Node/MCP callers.
 * @param {unknown} rawValue
 * @returns {string}
 */
function defaultSpanText(rawValue) {
  const str = typeof rawValue === 'string' ? rawValue : rawValue == null ? '' : String(rawValue);
  return str.replace(/\r\n?/g, '\n');
}

/**
 * Extract normalized `content` from a MinerU `middle.json` `para_blocks[]` entry
 * by recursively walking `lines[].spans[]` and nested `blocks[]`.
 * @param {Record<string, unknown>} rawBlock
 * @param {{ formatSpanMath?: (span: Record<string, unknown>) => string, formatSpanText?: (value: unknown) => string }} [hooks]
 * @returns {Record<string, unknown>}
 */
function extractMiddleBlockContent(rawBlock, hooks = {}) {
  const formatSpanMath = typeof hooks.formatSpanMath === 'function' ? hooks.formatSpanMath : defaultSpanMathText;
  const formatSpanText = typeof hooks.formatSpanText === 'function' ? hooks.formatSpanText : defaultSpanText;
  const content = pickFlatContent(rawBlock);
  /** @type {string[]} */
  const textLines = [];
  /** @type {string[]} */
  const imageCaptionLines = [];
  /** @type {string[]} */
  const tableCaptionLines = [];
  /** @type {string[]} */
  const imageFootnoteLines = [];
  /** @type {string[]} */
  const tableFootnoteLines = [];

  /** @param {Record<string, unknown>} block */
  const visit = (block) => {
    const nestedContent = pickFlatContent(block);
    for (const key of MIDDLE_ASSET_KEYS) {
      if (nestedContent[key] && !content[key]) content[key] = nestedContent[key];
    }
    const blockTypeLower = typeof block.type === 'string' ? block.type.toLowerCase() : '';
    /** @type {string[]} */
    const localLines = [];

    for (const line of Array.isArray(block.lines) ? block.lines : []) {
      const lineRecord = asRecord(line);
      const spans = lineRecord?.spans;
      if (!Array.isArray(spans)) continue;
      const text = spans.map((span) => {
        const rawSpan = asRecord(span);
        if (!rawSpan) return '';
        const spanType = rawSpan.type;
        if (spanType === 'inline_equation' || spanType === 'interline_equation') {
          const math = formatSpanMath(rawSpan);
          return spanType === 'inline_equation' ? `$${math}$` : `$$\n${math}\n$$`;
        }
        if (spanType === 'text' || spanType == null) {
          return formatSpanText(rawSpan.content ?? rawSpan.text ?? '');
        }
        for (const key of MIDDLE_ASSET_KEYS) {
          if (rawSpan[key] && !content[key]) content[key] = rawSpan[key];
        }
        return '';
      }).join('');
      if (text) {
        textLines.push(text);
        localLines.push(text);
      }
    }

    if (localLines.length > 0) {
      if (blockTypeLower === 'image_caption' || blockTypeLower === 'chart_caption') {
        imageCaptionLines.push(...localLines);
      } else if (blockTypeLower === 'table_caption') {
        tableCaptionLines.push(...localLines);
      } else if (blockTypeLower === 'image_footnote' || blockTypeLower === 'chart_footnote') {
        imageFootnoteLines.push(...localLines);
      } else if (blockTypeLower === 'table_footnote') {
        tableFootnoteLines.push(...localLines);
      }
    }

    for (const child of Array.isArray(block.blocks) ? block.blocks : []) {
      const nested = asRecord(child);
      if (nested) visit(nested);
    }
  };

  visit(rawBlock);
  if (textLines.length > 0) content.text = textLines.join('\n');
  if (imageCaptionLines.length > 0 && !content.image_caption) {
    content.image_caption = imageCaptionLines.join(' ').trim();
  }
  if (tableCaptionLines.length > 0 && !content.table_caption) {
    content.table_caption = tableCaptionLines.join(' ').trim();
  }
  if (imageFootnoteLines.length > 0 && !content.image_footnote) {
    content.image_footnote = imageFootnoteLines.join(' ').trim();
  }
  if (tableFootnoteLines.length > 0 && !content.table_footnote) {
    content.table_footnote = tableFootnoteLines.join(' ').trim();
  }
  content.raw_type = rawBlock.type;
  return content;
}

/**
 * Normalize parsed MinerU JSON (`content_list_v2`, `content_list` v1, or `middle.json`)
 * into a page-grouped array of normalized blocks matching Desktop's `parseMineruPages`
 * ordering and `blockId` scheme.
 *
 * @param {unknown} parsed
 * @param {{ formatSpanMath?: (span: Record<string, unknown>) => string, formatSpanText?: (value: unknown) => string }} [hooks]
 * @returns {Array<Array<{
 *   type: string,
 *   rawType: string,
 *   content: Record<string, unknown>,
 *   bbox: [number, number, number, number] | undefined,
 *   bboxCoordinateSystem: 'pdf' | 'normalized-1000',
 *   bboxPageSize: [number, number] | undefined,
 * }>>}
 */
function normalizeMineruJsonPages(parsed, hooks = {}) {
  if (Array.isArray(parsed)) {
    // Detect v2 page-array or page-dict structure (matching src/services/mineru.ts:parseMineruPages).
    const normalizedPageArrays = parsed.map((pageCandidate) => {
      if (Array.isArray(pageCandidate)) return pageCandidate;
      const record = asRecord(pageCandidate);
      if (record && !('type' in record)) {
        const values = Object.values(record);
        if (values.every((v) => v && typeof v === 'object' && 'type' in /** @type {Record<string, unknown>} */ (v))) {
          return values;
        }
      }
      return null;
    });

    if (normalizedPageArrays.length > 0 && normalizedPageArrays.every((page) => Array.isArray(page))) {
      return normalizedPageArrays.map((page) =>
        (page || [])
          .filter((item) => item && typeof item === 'object')
          .map((item) => {
            const rawBlock = /** @type {Record<string, unknown>} */ (item);
            const nested = asRecord(rawBlock.content);
            const rawType = typeof rawBlock.type === 'string' && rawBlock.type.trim()
              ? rawBlock.type.trim()
              : 'paragraph';
            return {
              type: normalizeRawBlockType(rawType, nested?.text_level ?? rawBlock.text_level),
              rawType,
              content: pickFlatContent(rawBlock),
              bbox: readBBox(rawBlock.bbox),
              bboxCoordinateSystem: rawBlock.bboxCoordinateSystem === 'pdf' ? 'pdf' : 'normalized-1000',
              bboxPageSize: readPageSize(rawBlock.bboxPageSize),
            };
          }),
      );
    }

    // Flat v1 content_list.json grouped by page_idx.
    /** @type {Array<Array<{
     *   type: string,
     *   rawType: string,
     *   content: Record<string, unknown>,
     *   bbox: [number, number, number, number] | undefined,
     *   bboxCoordinateSystem: 'pdf' | 'normalized-1000',
     *   bboxPageSize: [number, number] | undefined,
     * }>>} */
    const pages = [];
    for (const item of parsed) {
      const rawBlock = asRecord(item);
      if (!rawBlock) continue;
      const rawPageIndex = toFiniteNumber(rawBlock.page_idx);
      const pageIndex = rawPageIndex != null && rawPageIndex >= 0 ? Math.floor(rawPageIndex) : 0;
      const page = pages[pageIndex] ?? [];
      const nested = asRecord(rawBlock.content);
      const rawType = typeof rawBlock.type === 'string' && rawBlock.type.trim()
        ? rawBlock.type.trim()
        : 'paragraph';
      page.push({
        type: normalizeRawBlockType(rawType, nested?.text_level ?? rawBlock.text_level),
        rawType,
        content: pickFlatContent(rawBlock),
        bbox: readBBox(rawBlock.bbox),
        bboxCoordinateSystem: 'normalized-1000',
        bboxPageSize: undefined,
      });
      pages[pageIndex] = page;
    }
    for (let i = 0; i < pages.length; i += 1) {
      if (!pages[i]) pages[i] = [];
    }
    return pages;
  }

  const root = asRecord(parsed);
  if (root && Array.isArray(root.pdf_info)) {
    /** @type {Array<Array<{
     *   type: string,
     *   rawType: string,
     *   content: Record<string, unknown>,
     *   bbox: [number, number, number, number] | undefined,
     *   bboxCoordinateSystem: 'pdf' | 'normalized-1000',
     *   bboxPageSize: [number, number] | undefined,
     * }>>} */
    const pages = [];
    for (const pageInfo of root.pdf_info) {
      const rawPage = asRecord(pageInfo);
      if (!rawPage) continue;
      const rawPageIndex = toFiniteNumber(rawPage.page_idx);
      const pageIndex = rawPageIndex != null && rawPageIndex >= 0 ? Math.floor(rawPageIndex) : pages.length;
      const pageSize = readPageSize(rawPage.page_size);
      const paraBlocks = Array.isArray(rawPage.para_blocks) ? rawPage.para_blocks : [];
      pages[pageIndex] = paraBlocks
        .filter((block) => block && typeof block === 'object')
        .map((block) => {
          const rawBlock = /** @type {Record<string, unknown>} */ (block);
          const rawType = typeof rawBlock.type === 'string' && rawBlock.type.trim()
            ? rawBlock.type.trim()
            : 'paragraph';
          return {
            type: normalizeRawBlockType(rawType),
            rawType,
            content: extractMiddleBlockContent(rawBlock, hooks),
            bbox: readBBox(rawBlock.bbox),
            bboxCoordinateSystem: 'pdf',
            bboxPageSize: pageSize,
          };
        });
    }
    for (let i = 0; i < pages.length; i += 1) {
      if (!pages[i]) pages[i] = [];
    }
    return pages;
  }

  return [];
}

/**
 * Flatten normalized MinerU pages with the exact `page-<n>-block-<m>` IDs shared
 * by Desktop `flattenMineruPages` and MCP outline/figure/repair tools.
 * @template T
 * @param {Array<Array<T>>} pages
 * @returns {Array<{ block: T, pageIndex: number, blockIndex: number, blockId: string }>}
 */
function flattenNormalizedMineruPages(pages) {
  /** @type {Array<{ block: T, pageIndex: number, blockIndex: number, blockId: string }>} */
  const output = [];
  if (!Array.isArray(pages)) return output;
  for (let pageIndex = 0; pageIndex < pages.length; pageIndex += 1) {
    const page = Array.isArray(pages[pageIndex]) ? pages[pageIndex] : [];
    for (let blockIndex = 0; blockIndex < page.length; blockIndex += 1) {
      output.push({
        block: page[blockIndex],
        pageIndex,
        blockIndex,
        blockId: `page-${pageIndex + 1}-block-${blockIndex + 1}`,
      });
    }
  }
  return output;
}

module.exports = {
  extractMiddleBlockContent,
  flattenNormalizedMineruPages,
  normalizeMineruJsonPages,
  normalizeRawBlockType,
  pickFlatContent,
};
