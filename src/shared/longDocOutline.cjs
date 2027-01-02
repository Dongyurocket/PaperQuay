'use strict';

/**
 * Pure-JS deterministic long-document classifier and outline tree builder.
 *
 * Shared across Electron main, WAL Worker, Renderer (via Vite CJS->ESM transform),
 * and standalone MCP server. Intentionally has ZERO external imports.
 */

const LONG_DOC_PAGE_THRESHOLD = 50;
const LONG_DOC_CHUNK_THRESHOLD = 180;
const LONG_DOC_TYPE_PAGE_THRESHOLD = 30;
const OUTLINE_PREFERRED_PAGE_THRESHOLD = 25;
const DEFAULT_MAX_LEAF_PAGES = 12;
const DEFAULT_MAX_LEAF_TOKENS = 15000;
const PDF_OUTLINE_MIN_CONFIDENCE = 0.55;
const MINERU_HEADING_MIN_CONFIDENCE = 0.35;
const SYNTHETIC_SEGMENT_PAGES = 12;
const MAX_SUBDIVISION_DEPTH = 8;

const LONG_DOC_ITEM_TYPES = Object.freeze(['book', 'thesis', 'report']);
const DOC_TYPES = Object.freeze(['paper', 'thesis', 'textbook', 'report', 'manual']);
const NODE_ROLES = Object.freeze(['front_matter', 'body', 'appendix', 'references', 'index']);

const LONG_DOC_QUALIFYING_TYPES = new Set(['book', 'thesis', 'report', 'textbook', 'manual']);

const GENERIC_TITLE_RE = /^(?:page\s*\d+|p\.?\s*\d+|第\s*\d+\s*页|untitled|document|section|chapter|\d+|[-–—_=*#.\s]+)$/i;
const PAGE_NUMBER_ONLY_RE = /^(?:[-–—]\s*\d{1,5}\s*[-–—]|\d{1,5}|page\s*\d{1,5}(?:\s*(?:of|\/)\s*\d{1,5})?|第\s*\d{1,5}\s*页)$/i;
const CAPTION_EN_RE = /^(?:fig(?:ure)?\.?|tab(?:le)?\.?)\s*(?:[A-Z]?[.-]?\d+(?:[.-]\d+)*)\b/i;
const CAPTION_ZH_RE = /^(?:图|表|附图|附表)\s*(?:[A-Z]?[.-]?\d+(?:[.-]\d+)*|[一二三四五六七八九十]+)(?:[\s:：.\-–—\u3400-\u9fff]|$)/;
const CAPTION_OTHER_RE = /^(?:listing|plate|scheme|diagram)\s+\d+(?:[.-]\d+)*/i;

const PART_RE = /^(?:part\s+[IVX0-9A-Z]+\b|第\s*[一二三四五六七八九十百零0-9]+\s*[篇部])/i;
const CHAPTER_RE = /^(?:(?:chapter|ch\.?)\s+[0-9IVX]+\b|第\s*[一二三四五六七八九十百零0-9]+\s*章)/i;
const APPENDIX_PREFIX_RE = /^(?:appendix|appendices|annex)\b/i;
const APPENDIX_ZH_PREFIX_RE = /^(?:附录|附表|附图|补充材料|补充说明)/;
const ZH_SECTION_RE = /^第\s*[一二三四五六七八九十百零0-9]+\s*节/;
const DOTTED_NUMBER_RE = /^((?:[A-Z]|\d{1,3})(?:\.\d{1,3})+)(?=[\s:：.\-–—\u3400-\u9fff]|$)/;
const TOP_NUMBER_RE = /^(?:\d{1,3}|[IVX]{2,6})(?:[\s.、:：]+)(?!\d)/;
const TOP_ZH_NUMBER_RE = /^[一二三四五六七八九十]+[、.．]/;
const ZH_PAREN_RE = /^[（(][一二三四五六七八九十百零]+[）)]/;
const INTEGER_HEADING_RE = /^(\d{1,3})[.．](?!\d)/;
const PAREN_INTEGER_RE = /^[（(]\d+[）)]/;
const EXAMPLE_HEADING_RE = /^(?:(?:example|problem|exercise|theorem|lemma|corollary|proposition|definition|remark|box)\s+|(?:例题?|习题|定理)\s*)\d/i;

const REFERENCES_ROLE_RE = /\b(?:references|bibliography|works\s+cited|literature\s+cited|cited\s+literature|reference\s+list)\b|参考文献|引用文献|参考书目|书目/i;
const INDEX_EN_ROLE_RE = /^(?:(?:subject|author|name|general|keyword|concept|term|analytical|cumulative|main)\s+)?index(?:\s+of\s+[\w\s]+)?$/i;
const INDEX_ZH_ROLE_RE = /^(?:(?:主题|名词|作者|人名|术语|综合|总|关键词)?索引)$/;
const APPENDIX_ROLE_RE = /^(?:appendix|appendices|annex|supplementary\s+(?:material|information|data|notes?)|supporting\s+information)\b|\b(?:appendix|appendices)\s+[a-z0-9]\b|^(?:附录|附表|附图|补充材料|补充说明)|^附\s*[A-Z0-9一二三四五六七八九十]/i;
const FRONT_MATTER_ROLE_RE = /^(?:front\s*matter|title\s*page|cover|copyright|dedication|epigraph|preface|foreword|prologue|abstract|executive\s+summary|acknowledg(?:e)?ments?|table\s+of\s+contents|contents|list\s+of\s+(?:figures|tables|illustrations|abbreviations|acronyms|symbols|notations)|nomenclature|notation|glossary|about\s+the\s+authors?|contributors|editorial\s+note|declaration|statement\s+of\s+originality)\b|^(?:封面|扉页|版权页|版权声明|独创性声明|授权声明|摘要|中文摘要|英文摘要|内容提要|前言|序言|序|自序|导读|译者序|编者按|致谢|鸣谢|目录|目\s*录|插图清单|附表清单|图目录|表目录|符号表|符号说明|主要符号表|缩略语表|缩略词表)/i;
const NAMED_TOP_HEADING_RE = /^(?:abstract|preface|foreword|introduction|background|conclusion|conclusions|discussion|references|bibliography|acknowledg(?:e)?ments?|index|glossary|contents|table\s+of\s+contents|summary|executive\s+summary|摘要|前言|序言|目录|绪论|引言|结论|总结|讨论|参考文献|致谢|鸣谢|索引|附录)$/i;

/**
 * @param {unknown} value
 * @returns {string}
 */
function cleanText(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

/** @param {unknown} value */
function normalizeHeading(value) {
  return cleanText(value).replace(/\b[A-Z](?: [A-Z]){3,}\b/g, (run) => run.replaceAll(' ', ''));
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function toNonNegativeInt(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.trunc(num);
}

/**
 * Conservative token estimator matching `src/shared/qaTokenEstimate.cjs`
 * (kept self-contained so this module has zero imports).
 *
 * @param {unknown} text
 * @returns {number}
 */
function estimateOutlineTokens(text) {
  if (!text) return 0;
  const str = String(text);
  let cjk = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0x2e80 && code <= 0x9fff) cjk += 1;
  }
  const nonCjk = str.length - cjk;
  return Math.ceil(cjk * 1.2 + nonCjk / 3.5);
}

/**
 * Map itemType / docType strings into one of the locked `DOC_TYPES`.
 *
 * @param {unknown} itemType
 * @param {unknown} [docType]
 * @returns {'paper' | 'thesis' | 'textbook' | 'report' | 'manual'}
 */
function normalizeDocType(itemType, docType) {
  const candidates = [cleanText(docType).toLowerCase(), cleanText(itemType).toLowerCase()];
  for (const raw of candidates) {
    if (!raw) continue;
    if (raw === 'paper' || raw === 'journalarticle' || raw === 'conferencepaper' || raw === 'article' || raw === 'preprint') {
      return 'paper';
    }
    if (raw === 'thesis' || raw === 'dissertation' || raw === 'phdthesis' || raw === 'mastersthesis') {
      return 'thesis';
    }
    if (raw === 'textbook' || raw === 'book' || raw === 'booksection' || raw === 'monograph') {
      return 'textbook';
    }
    if (raw === 'report' || raw === 'technicalreport' || raw === 'techreport' || raw === 'whitepaper') {
      return 'report';
    }
    if (raw === 'manual' || raw === 'handbook' || raw === 'guide' || raw === 'specification' || raw === 'standard') {
      return 'manual';
    }
  }
  return 'paper';
}

/**
 * Evaluate automatic long-document flags with optional per-paper manual override.
 *
 * @param {{
 *   pageCount?: number | null;
 *   totalChunkCount?: number | null;
 *   itemType?: string | null;
 *   docType?: string | null;
 *   longDocOverride?: boolean | number | null;
 * }} [input]
 * @returns {{
 *   isLongDocument: boolean;
 *   outlinePreferred: boolean;
 *   docType: 'paper' | 'thesis' | 'textbook' | 'report' | 'manual';
 *   reason: string;
 * }}
 */
function evaluateLongDocumentFlags(input = {}) {
  const pageCount = toNonNegativeInt(input?.pageCount) ?? 0;
  const totalChunkCount = toNonNegativeInt(input?.totalChunkCount) ?? 0;
  const resolvedDocType = normalizeDocType(input?.itemType, input?.docType);
  const normItemType = cleanText(input?.itemType).toLowerCase();
  const normDocType = cleanText(input?.docType).toLowerCase();
  const override = input?.longDocOverride;

  let isLongDocument = false;
  let reason = 'below-threshold';

  if (override === true || override === 1) {
    isLongDocument = true;
    reason = 'manual-override-on';
  } else if (override === false || override === 0) {
    isLongDocument = false;
    reason = 'manual-override-off';
  } else if (pageCount >= LONG_DOC_PAGE_THRESHOLD) {
    isLongDocument = true;
    reason = 'page-threshold';
  } else if (totalChunkCount >= LONG_DOC_CHUNK_THRESHOLD) {
    isLongDocument = true;
    reason = 'chunk-threshold';
  } else if (
    (LONG_DOC_QUALIFYING_TYPES.has(normItemType) ||
      LONG_DOC_QUALIFYING_TYPES.has(normDocType) ||
      LONG_DOC_QUALIFYING_TYPES.has(resolvedDocType)) &&
    pageCount >= LONG_DOC_TYPE_PAGE_THRESHOLD
  ) {
    isLongDocument = true;
    reason = 'type-page-threshold';
  }

  const outlinePreferred = pageCount >= OUTLINE_PREFERRED_PAGE_THRESHOLD || isLongDocument;

  return {
    isLongDocument,
    outlinePreferred,
    docType: resolvedDocType,
    reason,
  };
}

/**
 * Classify a section heading into one of `NODE_ROLES`.
 *
 * @param {unknown} title
 * @param {number | null} [pageStart]
 * @param {number | null} [totalPages]
 * @returns {'front_matter' | 'body' | 'appendix' | 'references' | 'index'}
 */
function classifySectionRole(title, pageStart = null, totalPages = null) {
  const cleaned = normalizeHeading(title);
  if (!cleaned) return 'body';

  const stripped = cleaned
    .replace(/^(?:chapter|ch\.?)\s+[0-9IVX]+[\s.:：\-–—]*/i, '')
    .replace(/^第\s*[一二三四五六七八九十百零0-9]+\s*[章节篇部][\s.:：\-–—]*/, '')
    .replace(/^(?:\d+(?:\.\d+)*|[IVX]+)[\s.、:：\-–—]+/, '')
    .trim();

  if (REFERENCES_ROLE_RE.test(cleaned) || REFERENCES_ROLE_RE.test(stripped)) {
    return 'references';
  }

  if (
    INDEX_EN_ROLE_RE.test(cleaned) ||
    INDEX_EN_ROLE_RE.test(stripped) ||
    INDEX_ZH_ROLE_RE.test(cleaned) ||
    INDEX_ZH_ROLE_RE.test(stripped)
  ) {
    return 'index';
  }

  if (APPENDIX_ROLE_RE.test(cleaned) || APPENDIX_ROLE_RE.test(stripped)) {
    return 'appendix';
  }

  if (/^[A-Z](?:\.\d+)+(?:\s|$)/.test(cleaned)) {
    const safePageStart = toNonNegativeInt(pageStart);
    const safeTotalPages = toNonNegativeInt(totalPages);
    if (safePageStart === null || safeTotalPages === null || safeTotalPages === 0 || safePageStart >= Math.floor(safeTotalPages * 0.45)) {
      return 'appendix';
    }
  }

  if (/^contents\s+of\b/i.test(stripped)) return 'body';
  if (FRONT_MATTER_ROLE_RE.test(cleaned) || FRONT_MATTER_ROLE_RE.test(stripped)) {
    return 'front_matter';
  }

  return 'body';
}

/**
 * Parse a sectionPath from an array, JSON array string, or `>` / `/` delimited string.
 *
 * @param {unknown} value
 * @returns {string[]}
 */
function parseSectionPath(value) {
  if (Array.isArray(value)) {
    return value.map((item) => cleanText(item)).filter(Boolean);
  }
  if (typeof value !== 'string') return [];
  const trimmed = value.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.map((item) => cleanText(item)).filter(Boolean);
      }
    } catch {
      // Fall through to plain splitting.
    }
  }
  return trimmed
    .split(/\s*[>/]\s*/)
    .map((item) => cleanText(item))
    .filter(Boolean);
}

/**
 * @param {string} title
 * @returns {boolean}
 */
function isMeaningfulTitle(title) {
  const cleaned = cleanText(title);
  if (!cleaned) return false;
  if (GENERIC_TITLE_RE.test(cleaned)) return false;
  return /[\p{L}\p{N}]/u.test(cleaned);
}

/**
 * Normalize a heading for repeated page header/footer detection.
 *
 * @param {string} title
 * @returns {string}
 */
function normalizeRepeatKey(title) {
  // A trailing counter distinguishes sibling chapters and textbook exercises.
  if (CHAPTER_RE.test(title) || EXAMPLE_HEADING_RE.test(title)) return cleanText(title).toLowerCase();
  return cleanText(title)
    .toLowerCase()
    .replace(/\bpage\s*\d+\b/g, '')
    .replace(/第\s*\d+\s*页/g, '')
    .replace(/^\d+\s+|\s+\d+$/g, '')
    .replace(/[^a-z0-9\u3400-\u9fff]+/g, ' ')
    .trim();
}

/**
 * Detect false headings in MinerU output: page numbers, figure/table captions,
 * and long prose sentences.
 *
 * @param {string} title
 * @returns {boolean}
 */
function isNoisyHeading(title) {
  const cleaned = cleanText(title);
  if (!cleaned) return true;
  if (/^outline$/i.test(cleaned)) return true;
  if (PAGE_NUMBER_ONLY_RE.test(cleaned)) return true;
  if (cleaned.length > 140) return true;
  if (CAPTION_EN_RE.test(cleaned) || CAPTION_ZH_RE.test(cleaned) || CAPTION_OTHER_RE.test(cleaned)) {
    return true;
  }

  // Long sentence false-headings ending with sentence punctuation or containing multiple sentences.
  const endsWithSentencePunct = /[.。!！?？;；]$/.test(cleaned);
  const words = cleaned.split(/\s+/).filter(Boolean);
  let cjkChars = 0;
  for (let i = 0; i < cleaned.length; i += 1) {
    const code = cleaned.charCodeAt(i);
    if (code >= 0x3400 && code <= 0x9fff) cjkChars += 1;
  }
  const hasMultipleSentences = /[.。!！?？]\s+\S/.test(cleaned.replace(/^(?:\d+(?:\.\d+)*|[A-Z]|[IVX]+)\.\s+/, ''));

  if (endsWithSentencePunct && (words.length >= 8 || cjkChars >= 22 || cleaned.length >= 65)) {
    return true;
  }
  if (hasMultipleSentences && (words.length >= 10 || cjkChars >= 24 || cleaned.length >= 75)) {
    return true;
  }
  return false;
}

/**
 * Extract 0-based page index from a heading/outline object accepting either
 * `pageIndex` (0-based) or `pageNumber` (1-based).
 *
 * @param {Record<string, any> | null | undefined} item
 * @returns {number | null}
 */
function resolveItemPageIndex(item) {
  if (!item || typeof item !== 'object') return null;
  const zeroBased = toNonNegativeInt(item.pageIndex ?? item.page_index ?? item.pageStart ?? item.page_start);
  if (zeroBased !== null) return zeroBased;
  const oneBased = toNonNegativeInt(item.pageNumber ?? item.page_number ?? item.page);
  if (oneBased !== null && oneBased >= 1) return oneBased - 1;
  return null;
}

/**
 * @param {Array<{ title: string; depth: number; pageStart: number | null; chunkIndex?: number | null }>} entries
 * @param {number} resolvedPageCount
 * @param {{ totalRawEntries?: number }} [options]
 * @returns {{ confidence: number; meaningfulCount: number; validCount: number; monotonicEntries: Array<{ title: string; depth: number; pageStart: number; chunkIndex?: number | null }> }}
 */
function scoreAndSanitizeEntries(entries, resolvedPageCount, options = {}) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return { confidence: 0, meaningfulCount: 0, validCount: 0, monotonicEntries: [] };
  }

  const totalRaw = Math.max(entries.length, Number(options?.totalRawEntries) || entries.length);
  const validEntries = [];
  let meaningfulCount = 0;

  for (const entry of entries) {
    const title = cleanText(entry.title);
    if (!title) continue;
    const meaningful = isMeaningfulTitle(title);
    if (meaningful) meaningfulCount += 1;

    const pageStart = entry.pageStart;
    const pageValid =
      pageStart !== null &&
      pageStart >= 0 &&
      (resolvedPageCount <= 0 || pageStart < resolvedPageCount);
    if (pageValid) {
      validEntries.push({
        title,
        depth: Math.max(1, Math.min(6, Math.trunc(Number(entry.depth) || 1))),
        pageStart,
        chunkIndex: entry.chunkIndex ?? null,
        meaningful,
      });
    }
  }

  if (validEntries.length === 0) {
    return { confidence: 0, meaningfulCount, validCount: 0, monotonicEntries: [] };
  }

  const validPageRatio = validEntries.length / totalRaw;
  const meaningfulRatio = validEntries.filter((item) => item.meaningful).length / validEntries.length;

  let monotonicPairs = 0;
  let totalPairs = 0;
  let minPage = validEntries[0].pageStart;
  let maxPage = validEntries[0].pageStart;
  const distinctPages = new Set([validEntries[0].pageStart]);

  for (let i = 1; i < validEntries.length; i += 1) {
    const prev = validEntries[i - 1].pageStart;
    const curr = validEntries[i].pageStart;
    totalPairs += 1;
    if (curr >= prev) monotonicPairs += 1;
    if (curr < minPage) minPage = curr;
    if (curr > maxPage) maxPage = curr;
    distinctPages.add(curr);
  }

  const monotonicityRatio = totalPairs > 0 ? monotonicPairs / totalPairs : 1;
  const effectivePages = Math.max(resolvedPageCount, maxPage + 1, 1);
  const rawSpan = (maxPage - minPage + 1) / effectivePages;
  const tailAllowance = Math.min(0.35, 1 / Math.max(2, validEntries.length));
  const effectiveCoverage = effectivePages <= 1
    ? 1
    : rawSpan >= 0.2
      ? Math.min(1, rawSpan + tailAllowance)
      : Math.min(1, rawSpan * 1.5);

  let confidence = validPageRatio * monotonicityRatio * (0.75 * effectiveCoverage + 0.25 * meaningfulRatio);
  if (distinctPages.size <= 1 && effectivePages >= 4) {
    confidence *= 0.25;
  }
  confidence = Math.max(0, Math.min(1, Number(confidence.toFixed(4))));

  // Clamp minor out-of-order blips monotonically while preserving document sequence.
  let runningMaxPage = 0;
  const monotonicEntries = validEntries.map((item) => {
    const clampedPage = item.pageStart >= runningMaxPage ? item.pageStart : runningMaxPage;
    runningMaxPage = clampedPage;
    return {
      title: item.title,
      depth: item.depth,
      pageStart: clampedPage,
      chunkIndex: item.chunkIndex,
    };
  });

  return {
    confidence,
    meaningfulCount: validEntries.filter((item) => item.meaningful).length,
    validCount: validEntries.length,
    monotonicEntries,
  };
}

/**
 * Flatten a PDF native outline (either nested via `children`/`items` or flat with `level`/`depth`).
 *
 * @param {unknown} rawOutline
 * @returns {Array<{ title: string; depth: number; pageStart: number | null }>}
 */
function flattenPdfOutline(rawOutline) {
  if (!Array.isArray(rawOutline) || rawOutline.length === 0) return [];
  /** @type {Array<{ title: string; depth: number; pageStart: number | null }>} */
  const flat = [];

  /**
   * @param {any[]} list
   * @param {number} fallbackDepth
   */
  const walk = (list, fallbackDepth) => {
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const title = normalizeHeading(item.title ?? item.text);
      const children = Array.isArray(item.children)
        ? item.children
        : (Array.isArray(item.items) ? item.items : []);
      const explicitDepth = toNonNegativeInt(item.depth ?? item.level);
      const depth = explicitDepth !== null && explicitDepth >= 1
        ? Math.min(6, explicitDepth)
        : Math.min(6, fallbackDepth);
      let pageStart = resolveItemPageIndex(item);

      const startIdx = flat.length;
      if (title) {
        flat.push({ title, depth, pageStart });
      }
      if (children.length > 0 && fallbackDepth < 8) {
        walk(children, depth + 1);
      }
      // If a parent bookmark had no explicit destination, inherit its first valid child's page.
      if (title && pageStart === null && flat.length > startIdx + 1) {
        for (let i = startIdx + 1; i < flat.length; i += 1) {
          if (flat[i].pageStart !== null) {
            pageStart = flat[i].pageStart;
            flat[startIdx].pageStart = pageStart;
            break;
          }
        }
      }
    }
  };

  walk(rawOutline, 1);
  return flat;
}

/**
 * Infer logical hierarchy depth from chapter/section numbering patterns so flat
 * all-level-1 MinerU heading lists become genuine nested trees.
 *
 * @param {string} title
 * @param {boolean} hasParts
 * @returns {number | null}
 */
function inferDepthFromNumbering(title, hasParts) {
  const cleaned = cleanText(title);
  if (!cleaned) return null;
  const chapterBase = hasParts ? 2 : 1;

  if (PART_RE.test(cleaned)) return 1;
  if (CHAPTER_RE.test(cleaned)) return chapterBase;
  if (APPENDIX_PREFIX_RE.test(cleaned) || APPENDIX_ZH_PREFIX_RE.test(cleaned)) return chapterBase;

  const dottedMatch = cleaned.match(DOTTED_NUMBER_RE);
  if (dottedMatch) {
    const segments = dottedMatch[1].split('.').filter(Boolean);
    return Math.min(6, chapterBase + segments.length - 1);
  }

  if (ZH_SECTION_RE.test(cleaned)) return Math.min(6, chapterBase + 1);
  if (TOP_NUMBER_RE.test(cleaned) || TOP_ZH_NUMBER_RE.test(cleaned)) return chapterBase;
  if (NAMED_TOP_HEADING_RE.test(cleaned)) return chapterBase;

  return null;
}

/**
 * A Roman marker is only a candidate until a consecutive ordinal confirms it.
 * @param {string} marker
 */
function romanOrdinal(marker) {
  if (!/^(?=[IVXLCDM])M{0,3}(?:CM|CD|D?C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3})$/.test(marker)) return 0;
  const values = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
  let total = 0;
  for (let i = 0; i < marker.length; i += 1) {
    const value = values[marker[i]];
    total += value < values[marker[i + 1]] ? -value : value;
  }
  return total;
}

/**
 * Scan once before assigning depths. Roman siblings can be separated by a whole
 * subtree, as can B. and C. when B. contains numbered subsections.
 * @param {Array<{title: string; rawDepth: number | null}>} headings
 */
function detectHeadingGrammar(headings) {
  const rawDepths = new Set();
  const romanCandidates = new Map();
  const romanRoots = new Set();
  const letterRunStarts = new Map();
  let lastLetter = '';
  let lastLetterIndex = -1;
  let hasParts = false;
  let hasChapters = false;
  let hasDecimal = false;
  let hasLetters = false;
  let lastInteger = '';

  for (const [i, { title, rawDepth }] of headings.entries()) {
    if (rawDepth !== null) rawDepths.add(rawDepth);
    if (PART_RE.test(title)) hasParts = true;
    if (CHAPTER_RE.test(title)) hasChapters = true;
    const integer = title.match(INTEGER_HEADING_RE);
    if (integer) lastInteger = integer[1];
    const dotted = title.match(DOTTED_NUMBER_RE);
    if (dotted && lastInteger && dotted[1].startsWith(lastInteger + '.')) hasDecimal = true;

    const marker = title.match(/^([A-Z]+)\.(?!\d)/)?.[1] ?? '';
    const roman = romanOrdinal(marker);
    if (marker.length === 1) {
      if (!roman) hasLetters = true;
      if (lastLetter && marker.charCodeAt(0) === lastLetter.charCodeAt(0) + 1) {
        const start = letterRunStarts.get(lastLetterIndex) ?? lastLetterIndex;
        letterRunStarts.set(lastLetterIndex, start);
        letterRunStarts.set(i, start);
        hasLetters = true;
      }
      lastLetter = marker;
      lastLetterIndex = i;
    } else if (roman || CHAPTER_RE.test(title) || dotted) {
      lastLetter = '';
    }
    if (roman && !letterRunStarts.has(i)) {
      const previous = romanCandidates.get(roman - 1);
      if (previous !== undefined) {
        romanRoots.add(previous);
        romanRoots.add(i);
      }
      romanCandidates.set(roman, i);
    }
  }
  const isSingleRootFlatWrapper =
    headings.length >= 3
    && headings[0].rawDepth === 1
    && headings.slice(1).every((item) => item.rawDepth === 2);
  return {
    hasParts,
    hasHierarchy: rawDepths.size > 1 && !isSingleRootFlatWrapper,
    ieee: !hasChapters && !hasDecimal && romanRoots.size >= 2 && hasLetters,
    romanRoots,
    letterRunStarts,
  };
}

/**
 * Extract denoised MinerU heading entries either from explicit `mineruHeadings`
 * or from chunk `sectionPath` transitions (or markdown `#` headings fallback).
 *
 * @param {{
 *   mineruHeadings?: Array<Record<string, any>> | null;
 *   chunks: Array<Record<string, any>>;
 * }} input
 * @returns {{ entries: Array<{ title: string; depth: number; pageStart: number | null; chunkIndex: number | null }>; rawCount: number }}
 */
function extractDenoisedMineruHeadings({ mineruHeadings, chunks }) {
  /** @type {Array<{ title: string; rawDepth: number | null; pageStart: number | null; chunkIndex: number | null; fromExplicitHeadings: boolean }>} */
  const raw = [];

  if (Array.isArray(mineruHeadings) && mineruHeadings.length > 0) {
    for (const item of mineruHeadings) {
      if (!item || typeof item !== 'object') continue;
      // Respect parse-edits `textOverride` before raw title/text.
      const title = cleanText(item.textOverride ?? item.title ?? item.text);
      if (!title) continue;
      const rawLevel = toNonNegativeInt(item.level ?? item.depth ?? item.text_level);
      const pageStart = resolveItemPageIndex(item);
      const chunkIndex = toNonNegativeInt(item.chunkIndex ?? item.chunk_index);
      raw.push({
        title,
        rawDepth: rawLevel !== null && rawLevel >= 1 ? Math.min(6, rawLevel) : null,
        pageStart,
        chunkIndex,
        fromExplicitHeadings: true,
      });
    }
  } else if (chunks.length > 0) {
    // Derive heading transitions from chunk `sectionPath` (ignoring pure `Page N` placeholders).
    /** @type {string[]} */
    let activePath = [];
    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i];
      const segments = parseSectionPath(chunk.sectionPath).filter((seg) => !PAGE_NUMBER_ONLY_RE.test(seg));
      if (segments.length === 0) continue;

      let divergeAt = 0;
      while (
        divergeAt < segments.length &&
        divergeAt < activePath.length &&
        segments[divergeAt] === activePath[divergeAt]
      ) {
        divergeAt += 1;
      }

      for (let level = divergeAt; level < segments.length; level += 1) {
        raw.push({
          title: segments[level],
          rawDepth: Math.min(6, level + 1),
          pageStart: chunk.pageIndex,
          chunkIndex: chunk.chunkIndex,
          fromExplicitHeadings: false,
        });
      }
      activePath = segments;
    }

    // Secondary fallback: Markdown `#` headings inside chunk text when sectionPath was absent.
    if (raw.length === 0) {
      for (let i = 0; i < chunks.length; i += 1) {
        const chunk = chunks[i];
        const lines = String(chunk.text ?? '').split(/\r?\n/);
        for (const line of lines) {
          const match = line.match(/^\s*(#{1,6})\s+(.+?)\s*#*$/);
          if (!match) continue;
          const title = cleanText(match[2]);
          if (!title) continue;
          raw.push({
            title,
            rawDepth: match[1].length,
            pageStart: chunk.pageIndex,
            chunkIndex: chunk.chunkIndex,
            fromExplicitHeadings: true,
          });
        }
      }
    }
  }

  if (raw.length === 0) {
    return { entries: [], rawCount: 0 };
  }

  // Repeated running header/footer detection across distinct pages (for explicit heading blocks).
  /** @type {Map<string, Set<number>>} */
  const distinctPagesByKey = new Map();
  /** @type {Map<string, number>} */
  const countByKey = new Map();
  for (const item of raw) {
    item.title = normalizeHeading(item.title);
    if (!item.fromExplicitHeadings) continue;
    const key = normalizeRepeatKey(item.title);
    if (!key) continue;
    countByKey.set(key, (countByKey.get(key) ?? 0) + 1);
    const pageSet = distinctPagesByKey.get(key) ?? new Set();
    if (item.pageStart !== null) pageSet.add(item.pageStart);
    distinctPagesByKey.set(key, pageSet);
  }

  const repeatedHeaderKeys = new Set();
  for (const [key, pages] of distinctPagesByKey.entries()) {
    const occurrences = countByKey.get(key) ?? 0;
    if (pages.size >= 3 || (occurrences >= 3 && pages.size >= 2)) {
      repeatedHeaderKeys.add(key);
    }
  }

  const denoised = raw.filter((item) => {
    if (isNoisyHeading(item.title)) return false;
    if (item.fromExplicitHeadings) {
      const key = normalizeRepeatKey(item.title);
      if (key && repeatedHeaderKeys.has(key)) return false;
    }
    return true;
  });

  if (denoised.length === 0) {
    return { entries: [], rawCount: raw.length };
  }

  const grammar = detectHeadingGrammar(denoised);
  const chapterBase = grammar.hasParts ? 2 : 1;

  /** @type {Array<{ title: string; depth: number; pageStart: number | null; chunkIndex: number | null }>} */
  const entries = [];
  let prevDepth = 1;
  let sectionDepth = 1;
  let inChineseList = false;
  let inRomanSection = false;
  let lastPage = 0;

  // Valid PDF outlines bypass this path. Prefer explicit nesting, then document
  // grammar, local parent/sibling context, and finally conservative inference.
  for (const [i, item] of denoised.entries()) {
    const { title, rawDepth } = item;
    const example = EXAMPLE_HEADING_RE.test(title);
    const parenSubItem = PAREN_INTEGER_RE.test(title) || /^(?:[a-z][)）]|[（(][a-z][)）])/.test(title);
    const letter = /^[A-Z]\.(?!\d)/.test(title);
    const letterRunStart = grammar.letterRunStarts.get(i);
    const romanRoot = grammar.romanRoots.has(i) && letterRunStart === undefined;
    const inferred = inferDepthFromNumbering(title, grammar.hasParts);
    if (romanRoot || CHAPTER_RE.test(title) || PART_RE.test(title) || DOTTED_NUMBER_RE.test(title) ||
        APPENDIX_PREFIX_RE.test(title) || APPENDIX_ZH_PREFIX_RE.test(title) ||
        ZH_SECTION_RE.test(title) || NAMED_TOP_HEADING_RE.test(title)) {
      inRomanSection = romanRoot;
      inChineseList = false;
    }
    // A local A. under II. is still a subsection in a mixed document, but
    // extending that hierarchy to 1. needs full document-level evidence.
    if (!grammar.ieee && INTEGER_HEADING_RE.test(title)) inRomanSection = false;
    if (TOP_ZH_NUMBER_RE.test(title) || ZH_PAREN_RE.test(title)) inChineseList = true;

    let depth;
    if (grammar.hasHierarchy && rawDepth !== null) {
      depth = rawDepth;
    } else if (romanRoot) {
      depth = chapterBase;
    } else if (inChineseList && ZH_PAREN_RE.test(title)) {
      depth = chapterBase + 1;
    } else if (inChineseList && INTEGER_HEADING_RE.test(title)) {
      depth = chapterBase + 2;
    } else if (inChineseList && PAREN_INTEGER_RE.test(title)) {
      depth = chapterBase + 3;
    } else if (inRomanSection && letter) {
      depth = chapterBase + 1;
    } else if (inRomanSection && INTEGER_HEADING_RE.test(title)) {
      depth = chapterBase + 2;
    } else if (inRomanSection && grammar.ieee && parenSubItem) {
      depth = chapterBase + 3;
    } else if (example || (parenSubItem && entries.length > 0)) {
      depth = sectionDepth + 1;
    } else if (letterRunStart !== undefined) {
      depth = letterRunStart === 0 ? 1 : chapterBase + 1;
    } else if (letter && prevDepth > chapterBase) {
      depth = prevDepth;
    } else {
      depth = inferred ?? rawDepth ?? prevDepth;
    }
    if (entries.length === 0) {
      depth = 1;
    } else if (depth > prevDepth + 1) {
      depth = prevDepth + 1;
    }
    depth = Math.max(1, Math.min(6, depth));
    prevDepth = depth;
    if (!example && !parenSubItem) sectionDepth = depth;

    const pageStart = item.pageStart !== null ? item.pageStart : lastPage;
    lastPage = pageStart;

    // Deduplicate consecutive identical headings on the same page.
    const prevEntry = entries[entries.length - 1];
    if (
      prevEntry &&
      prevEntry.title.toLowerCase() === item.title.toLowerCase() &&
      prevEntry.pageStart === pageStart &&
      prevEntry.depth === depth
    ) {
      continue;
    }

    entries.push({
      title: item.title,
      depth,
      pageStart,
      chunkIndex: item.chunkIndex,
    });
  }

  return { entries, rawCount: raw.length };
}

/**
 * Build synthetic 12-page segment fallback entries for unstructured / scanned documents.
 *
 * @param {number} pageCount
 * @param {Array<Record<string, any>>} chunks
 * @param {number} maxLeafPages
 * @returns {Array<{ title: string; depth: number; pageStart: number; pageEnd: number; chunkStartIdx?: number; chunkEndIdx?: number }>}
 */
function buildSyntheticEntries(pageCount, chunks, maxLeafPages) {
  if (pageCount > 0) {
    const step = Math.max(1, Math.min(maxLeafPages, SYNTHETIC_SEGMENT_PAGES));
    /** @type {Array<{ title: string; depth: number; pageStart: number; pageEnd: number }>} */
    const out = [];
    for (let start = 0; start < pageCount; start += step) {
      const end = Math.min(pageCount - 1, start + step - 1);
      const label = start === end
        ? `Page ${start + 1}`
        : `Pages ${start + 1}–${end + 1}`;
      out.push({
        title: label,
        depth: 1,
        pageStart: start,
        pageEnd: end,
      });
    }
    return out;
  }

  if (chunks.length > 0) {
    const bandSize = 20;
    const out = [];
    for (let start = 0; start < chunks.length; start += bandSize) {
      const end = Math.min(chunks.length - 1, start + bandSize - 1);
      out.push({
        title: `Chunks ${start + 1}–${end + 1}`,
        depth: 1,
        pageStart: 0,
        pageEnd: 0,
        chunkIndex: chunks[start].chunkIndex,
      });
    }
    return out;
  }

  return [];
}

/**
 * @typedef {{
 *   title: string;
 *   depth: number;
 *   pageStart: number | null;
 *   pageEnd: number | null;
 *   startChunkIndex: number | null;
 *   isSyntheticSubdivision: boolean;
 *   children: TreeNodeInternal[];
 *   directChunks: Array<Record<string, any>>;
 *   nodeId: string;
 *   parentNodeId: string | null;
 *   ordinal: number;
 *   sectionPath: string[];
 *   role: 'front_matter' | 'body' | 'appendix' | 'references' | 'index';
 *   chunkStart: number | null;
 *   chunkEnd: number | null;
 *   chunkCount: number;
 *   tokenEstimate: number;
 * }} TreeNodeInternal
 */

/**
 * Convert flat ordered heading entries into a nested tree and compute disjoint page spans.
 *
 * @param {Array<{ title: string; depth: number; pageStart: number; pageEnd?: number | null; chunkIndex?: number | null }>} entries
 * @param {number} resolvedPageCount
 * @returns {TreeNodeInternal[]}
 */
function buildNestedTree(entries, resolvedPageCount) {
  /** @type {TreeNodeInternal[]} */
  const roots = [];
  /** @type {TreeNodeInternal[]} */
  const stack = [];
  /** @type {TreeNodeInternal[]} */
  const preorder = [];

  for (const entry of entries) {
    /** @type {TreeNodeInternal} */
    const node = {
      title: entry.title,
      depth: Math.max(1, Math.min(6, entry.depth)),
      pageStart: entry.pageStart,
      pageEnd: entry.pageEnd ?? null,
      startChunkIndex: entry.chunkIndex ?? null,
      isSyntheticSubdivision: false,
      children: [],
      directChunks: [],
      nodeId: '',
      parentNodeId: null,
      ordinal: 0,
      sectionPath: [],
      role: 'body',
      chunkStart: null,
      chunkEnd: null,
      chunkCount: 0,
      tokenEstimate: 0,
    };

    while (stack.length > 0 && stack[stack.length - 1].depth >= node.depth) {
      stack.pop();
    }

    if (stack.length === 0) {
      node.depth = 1;
      roots.push(node);
    } else {
      const parent = stack[stack.length - 1];
      node.depth = parent.depth + 1;
      parent.children.push(node);
    }

    stack.push(node);
    preorder.push(node);
  }

  // Assign pageEnd for every node based on the next non-descendant node's pageStart.
  const maxPage = resolvedPageCount > 0 ? resolvedPageCount - 1 : 0;
  for (let i = 0; i < preorder.length; i += 1) {
    const node = preorder[i];
    if (node.pageEnd !== null) continue;

    let nextBoundaryPage = null;
    for (let j = i + 1; j < preorder.length; j += 1) {
      if (preorder[j].depth <= node.depth) {
        nextBoundaryPage = preorder[j].pageStart;
        break;
      }
    }

    const start = node.pageStart ?? 0;
    if (nextBoundaryPage === null) {
      node.pageEnd = Math.max(start, maxPage);
    } else if (nextBoundaryPage > start) {
      node.pageEnd = nextBoundaryPage - 1;
    } else {
      node.pageEnd = start;
    }
  }

  // Propagate parent spans so every parent fully encloses its descendants.
  /** @param {TreeNodeInternal} node */
  const propagateSpans = (node) => {
    for (const child of node.children) {
      propagateSpans(child);
      if (child.pageStart !== null && (node.pageStart === null || child.pageStart < node.pageStart)) {
        node.pageStart = child.pageStart;
      }
      if (child.pageEnd !== null && (node.pageEnd === null || child.pageEnd > node.pageEnd)) {
        node.pageEnd = child.pageEnd;
      }
    }
  };
  for (const root of roots) {
    propagateSpans(root);
  }

  return roots;
}

/**
 * Collect all nodes in pre-order.
 *
 * @param {TreeNodeInternal[]} roots
 * @returns {TreeNodeInternal[]}
 */
function flattenTreePreorder(roots) {
  /** @type {TreeNodeInternal[]} */
  const list = [];
  /** @param {TreeNodeInternal} node */
  const visit = (node) => {
    list.push(node);
    for (const child of node.children) {
      visit(child);
    }
  };
  for (const root of roots) {
    visit(root);
  }
  return list;
}

/**
 * Assign each chunk to its deepest containing node in the tree.
 *
 * @param {TreeNodeInternal[]} roots
 * @param {Array<Record<string, any>>} chunks
 * @param {'pdf_outline' | 'mineru_headings' | 'synthetic'} structureSource
 */
function assignChunksToTree(roots, chunks, structureSource) {
  if (roots.length === 0 || chunks.length === 0) return;

  const preorder = flattenTreePreorder(roots);
  const hasExplicitChunkStarts =
    (structureSource === 'mineru_headings' || structureSource === 'synthetic') &&
    preorder.some((node) => node.startChunkIndex !== null);

  if (hasExplicitChunkStarts) {
    // Map chunks cleanly by heading startChunkIndex order (choosing deepest active heading).
    const indexedHeadings = preorder
      .map((node, order) => ({ node, order, start: node.startChunkIndex }))
      .filter((item) => item.start !== null)
      .sort((a, b) => /** @type {number} */ (a.start) - /** @type {number} */ (b.start) || a.order - b.order);

    for (const chunk of chunks) {
      const idx = chunk.chunkIndex;
      let chosen = indexedHeadings[0].node;
      for (const item of indexedHeadings) {
        if (/** @type {number} */ (item.start) <= idx) {
          chosen = item.node;
        } else {
          break;
        }
      }
      chosen.directChunks.push(chunk);
    }
    return;
  }

  // Page-span + sectionPath title matching (deepest containing node).
  for (const chunk of chunks) {
    const page = chunk.pageIndex;
    const chunkPath = parseSectionPath(chunk.sectionPath);
    const chunkLeafLower = chunkPath.length > 0 ? normalizeHeading(chunkPath[chunkPath.length - 1]).toLowerCase() : '';

    /** @type {TreeNodeInternal | null} */
    let bestNode = null;
    let bestScore = -1;

    for (let i = 0; i < preorder.length; i += 1) {
      const node = preorder[i];
      const pStart = node.pageStart;
      const pEnd = node.pageEnd;
      const inPageRange =
        page !== null &&
        pStart !== null &&
        pEnd !== null &&
        page >= pStart &&
        page <= pEnd;

      if (!inPageRange) continue;

      const isLeaf = node.children.length === 0;
      const titleMatch = chunkLeafLower && node.title.toLowerCase() === chunkLeafLower;
      // Prefer title match > deeper depth > leaf over container > narrowest page span.
      const span = Math.max(1, (pEnd ?? 0) - (pStart ?? 0) + 1);
      const score =
        (titleMatch ? 10000 : 0) +
        node.depth * 100 +
        (isLeaf ? 50 : 0) +
        (1 / span);

      if (score > bestScore) {
        bestScore = score;
        bestNode = node;
      }
    }

    // If a chunk falls before the first heading or after the last heading, attach to nearest boundary leaf.
    if (!bestNode) {
      if (page !== null && preorder[0].pageStart !== null && page < preorder[0].pageStart) {
        let cursor = preorder[0];
        while (cursor.children.length > 0) cursor = cursor.children[0];
        bestNode = cursor;
      } else {
        let cursor = preorder[preorder.length - 1];
        while (cursor.children.length > 0) cursor = cursor.children[cursor.children.length - 1];
        bestNode = cursor;
      }
    }

    bestNode.directChunks.push(chunk);
  }
}

/**
 * Recursively subdivide any oversized leaf spanning `> maxLeafPages` pages OR
 * `> maxLeafTokens` estimated tokens (PageIndex-inspired), guarding strictly
 * against infinite recursion on single giant pages/chunks.
 *
 * @param {TreeNodeInternal} node
 * @param {number} maxLeafPages
 * @param {number} maxLeafTokens
 * @param {boolean} outlineOnly True only when the entire document has no chunks.
 */
function subdivideOversizedLeaves(node, maxLeafPages, maxLeafTokens, outlineOnly) {
  if (node.children.length > 0) {
    for (const child of node.children) {
      subdivideOversizedLeaves(child, maxLeafPages, maxLeafTokens, outlineOnly);
    }
    return;
  }

  const assignedChunks = node.directChunks;
  if (node.depth >= MAX_SUBDIVISION_DEPTH || (!outlineOnly && assignedChunks.length < 2)) return;

  const { pageStart, pageEnd } = node;
  const pageSpan = pageStart !== null && pageEnd !== null && pageEnd >= pageStart
    ? pageEnd - pageStart + 1
    : 0;
  const chunkTokens = assignedChunks.reduce((sum, chunk) => sum + chunk.tokenEstimate, 0);
  if (pageSpan <= maxLeafPages && chunkTokens <= maxLeafTokens) return;

  // Remove exactly the last generated label, preserving any original "(Part 1)".
  const baseTitle = node.isSyntheticSubdivision
    ? node.title.replace(/ \((?:Pages \d+–\d+|Page \d+|Part \d+)\)$/, '')
    : node.title;

  /**
   * Never clear the parent's mapping on a failed split. Outline-only navigation
   * is the only case in which page intervals alone establish progress.
   * @param {Array<{title: string; chunks: Array<Record<string, any>>; pageStart: number | null; pageEnd: number | null; synthetic: boolean}>} candidates
   */
  const commitBands = (candidates) => {
    const bands = outlineOnly ? candidates : candidates.filter((band) => band.chunks.length > 0);
    if (bands.length < 2 || (!outlineOnly && bands.some((band) => band.chunks.length >= assignedChunks.length))) {
      return false;
    }
    node.directChunks = [];
    for (const band of bands) {
      node.children.push({
        title: band.title,
        depth: node.depth + 1,
        pageStart: band.pageStart,
        pageEnd: band.pageEnd,
        startChunkIndex: band.chunks[0]?.chunkIndex ?? null,
        isSyntheticSubdivision: band.synthetic,
        children: [],
        directChunks: band.chunks,
        nodeId: '',
        parentNodeId: null,
        ordinal: 0,
        sectionPath: [],
        role: 'body',
        chunkStart: null,
        chunkEnd: null,
        chunkCount: 0,
        tokenEstimate: 0,
      });
    }
    for (const child of node.children) {
      subdivideOversizedLeaves(child, maxLeafPages, maxLeafTokens, outlineOnly);
    }
    return true;
  };

  // Strategy 1: Group by distinct deeper subheadings in the chunks' sectionPath.
  if (assignedChunks.length >= 2) {
    /** @type {Array<{ title: string; chunks: Array<Record<string, any>> }>} */
    const groups = [];
    const nodeTitleLower = baseTitle.toLowerCase();
    for (const chunk of assignedChunks) {
      const segs = parseSectionPath(chunk.sectionPath).filter((seg) => !PAGE_NUMBER_ONLY_RE.test(seg));
      const leafSeg = normalizeHeading(segs.at(-1));
      const subTitle = leafSeg.toLowerCase() !== nodeTitleLower ? leafSeg : '';
      const lastGroup = groups.at(-1);
      if (lastGroup && lastGroup.title.toLowerCase() === subTitle.toLowerCase()) {
        lastGroup.chunks.push(chunk);
      } else {
        groups.push({ title: subTitle, chunks: [chunk] });
      }
    }
    if (groups.length >= 2 && groups.some((group) => group.title)) {
      const bands = groups.map((group, i) => {
        const pages = group.chunks.map((c) => c.pageIndex).filter((p) => p !== null);
        return {
          title: group.title || `${baseTitle} (Part ${i + 1})`,
          chunks: group.chunks,
          pageStart: pages.length > 0 ? Math.min(...pages) : pageStart,
          pageEnd: pages.length > 0 ? Math.max(...pages) : pageEnd,
          synthetic: !group.title,
        };
      });
      if (commitBands(bands)) return;
    }
  }

  // Strategy 2: Page bands. Sparse leaves may have only one occupied interval.
  if (pageSpan > 1 && pageStart !== null && pageEnd !== null) {
    const kPages = Math.ceil(pageSpan / maxLeafPages);
    const kTokens = Math.ceil(chunkTokens / maxLeafTokens);
    const bandCount = Math.max(2, Math.min(pageSpan, Math.max(kPages, kTokens)));
    const bands = [];
    for (let i = 0; i < bandCount; i += 1) {
      const bStart = pageStart + Math.floor((i * pageSpan) / bandCount);
      const bEnd = pageStart + Math.floor(((i + 1) * pageSpan) / bandCount) - 1;
      const bandLabel = bStart === bEnd ? `Page ${bStart + 1}` : `Pages ${bStart + 1}–${bEnd + 1}`;
      const bandChunks = assignedChunks.filter((chunk) => {
        if (chunk.pageIndex === null) return i === 0;
        if (i === 0 && chunk.pageIndex < bStart) return true;
        if (i === bandCount - 1 && chunk.pageIndex > bEnd) return true;
        return chunk.pageIndex >= bStart && chunk.pageIndex <= bEnd;
      });
      bands.push({
        title: /^Pages?\s+\d+(?:–\d+)?$/i.test(baseTitle) ? bandLabel : `${baseTitle} (${bandLabel})`,
        chunks: bandChunks,
        pageStart: bStart,
        pageEnd: bEnd,
        synthetic: true,
      });
    }
    if (commitBands(bands)) return;
  }

  // Strategy 3: Token bands, also when all content was in one page band.
  if (chunkTokens > maxLeafTokens) {
    /** @type {Array<Array<Record<string, any>>>} */
    const bands = [];
    let currentTokens = 0;
    for (const chunk of assignedChunks) {
      if (!bands.length || currentTokens + chunk.tokenEstimate > maxLeafTokens) {
        bands.push([]);
        currentTokens = 0;
      }
      bands[bands.length - 1].push(chunk);
      currentTokens += chunk.tokenEstimate;
    }
    commitBands(bands.map((chunks, i) => ({
      title: `${baseTitle} (Part ${i + 1})`,
      chunks,
      pageStart,
      pageEnd,
      synthetic: true,
    })));
  }
}

/**
 * @param {string} heading
 * @param {string | null | undefined} title
 */
function matchesDocumentTitle(heading, title) {
  if (!title) return false;
  /** @param {string} value */
  const words = (value) => normalizeHeading(value).normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const left = words(heading);
  const right = words(title);
  const a = left.join('');
  const b = right.join('');
  if (!a || !b) return false;
  if (a === b) return true;
  const shorter = Math.min(a.length, b.length);
  if (shorter < 18) return false;
  if (a.includes(b) || b.includes(a)) return shorter / Math.max(a.length, b.length) >= 0.8;
  const headingWords = new Set(left);
  const titleWords = new Set(right);
  const common = [...headingWords].filter((word) => titleWords.has(word)).length;
  return common / Math.max(headingWords.size, titleWords.size) >= 0.8;
}

/**
 * Assign deterministic IDs (`n-1`, `n-1-1`, `n-1-1-p1`), `ordinal`, `sectionPath`,
 * `role`, rollup counts, and `chunkNodeMap`.
 *
 * @param {TreeNodeInternal[]} roots
 * @param {number} resolvedPageCount
 * @param {string | null | undefined} title
 */
function finalizeTreeNodes(roots, resolvedPageCount, title) {
  /** @type {Array<{
   *   nodeId: string;
   *   parentNodeId: string | null;
   *   depth: number;
   *   ordinal: number;
   *   title: string;
   *   sectionPath: string[];
   *   role: 'front_matter' | 'body' | 'appendix' | 'references' | 'index';
   *   pageStart: number | null;
   *   pageEnd: number | null;
   *   chunkStart: number | null;
   *   chunkEnd: number | null;
   *   chunkCount: number;
   *   tokenEstimate: number;
   * }>} */
  const flatNodes = [];
  /** @type {Record<string, string>} */
  const chunkNodeMap = {};
  let ordinalCounter = 0;

  /**
   * @param {TreeNodeInternal} node
   * @param {string | null} parentId
   * @param {string} nodeId
   * @param {string[]} ancestorPath
   * @param {'front_matter' | 'body' | 'appendix' | 'references' | 'index' | null} inheritedRole
   * @param {number} depth
   */
  const visit = (node, parentId, nodeId, ancestorPath, inheritedRole, depth) => {
    node.nodeId = nodeId;
    node.parentNodeId = parentId;
    node.depth = depth;
    node.ordinal = ordinalCounter;
    ordinalCounter += 1;
    node.sectionPath = [...ancestorPath, node.title];

    const ownRole = classifySectionRole(node.title, node.pageStart, resolvedPageCount);
    node.role = ownRole !== 'body' ? ownRole : (inheritedRole && inheritedRole !== 'body' ? inheritedRole : 'body');

    const outputIndex = flatNodes.length;
    flatNodes.push({
      nodeId: node.nodeId,
      parentNodeId: node.parentNodeId,
      depth: node.depth,
      ordinal: node.ordinal,
      title: node.title,
      sectionPath: node.sectionPath,
      role: node.role,
      pageStart: node.pageStart,
      pageEnd: node.pageEnd,
      chunkStart: null,
      chunkEnd: null,
      chunkCount: 0,
      tokenEstimate: 0,
    });

    let minChunk = null;
    let maxChunk = null;
    let chunkCount = 0;
    let tokenEstimate = 0;
    let minPage = node.pageStart;
    let maxPage = node.pageEnd;

    for (const chunk of node.directChunks) {
      chunkNodeMap[chunk.chunkId] = nodeId;
      chunkCount += 1;
      tokenEstimate += chunk.tokenEstimate;
      if (minChunk === null || chunk.chunkIndex < minChunk) minChunk = chunk.chunkIndex;
      if (maxChunk === null || chunk.chunkIndex > maxChunk) maxChunk = chunk.chunkIndex;
      if (chunk.pageIndex !== null) {
        if (minPage === null || chunk.pageIndex < minPage) minPage = chunk.pageIndex;
        if (maxPage === null || chunk.pageIndex > maxPage) maxPage = chunk.pageIndex;
      }
    }

    let headingChildIdx = 0;
    let synthChildIdx = 0;
    for (const child of node.children) {
      let childId;
      if (child.isSyntheticSubdivision) {
        synthChildIdx += 1;
        childId = `${nodeId}-p${synthChildIdx}`;
      } else {
        headingChildIdx += 1;
        childId = `${nodeId}-${headingChildIdx}`;
      }
      const childStats = visit(child, nodeId, childId, node.sectionPath, node.role, depth + 1);
      chunkCount += childStats.chunkCount;
      tokenEstimate += childStats.tokenEstimate;
      if (childStats.chunkStart !== null && (minChunk === null || childStats.chunkStart < minChunk)) {
        minChunk = childStats.chunkStart;
      }
      if (childStats.chunkEnd !== null && (maxChunk === null || childStats.chunkEnd > maxChunk)) {
        maxChunk = childStats.chunkEnd;
      }
      if (childStats.pageStart !== null && (minPage === null || childStats.pageStart < minPage)) {
        minPage = childStats.pageStart;
      }
      if (childStats.pageEnd !== null && (maxPage === null || childStats.pageEnd > maxPage)) {
        maxPage = childStats.pageEnd;
      }
    }

    node.chunkStart = minChunk;
    node.chunkEnd = maxChunk;
    node.chunkCount = chunkCount;
    node.tokenEstimate = tokenEstimate;
    node.pageStart = minPage;
    node.pageEnd = maxPage;

    flatNodes[outputIndex].pageStart = minPage;
    flatNodes[outputIndex].pageEnd = maxPage;
    flatNodes[outputIndex].chunkStart = minChunk;
    flatNodes[outputIndex].chunkEnd = maxChunk;
    flatNodes[outputIndex].chunkCount = chunkCount;
    flatNodes[outputIndex].tokenEstimate = tokenEstimate;

    return {
      chunkStart: minChunk,
      chunkEnd: maxChunk,
      chunkCount,
      tokenEstimate,
      pageStart: minPage,
      pageEnd: maxPage,
    };
  };

  // Check unmodified roles before inheritance can hide a real body subtree.
  /** @param {TreeNodeInternal} node */
  const isBody = (node) => classifySectionRole(node.title, node.pageStart, resolvedPageCount) === 'body';
  for (let i = 0; i < roots.length; i += 1) {
    const root = roots[i];
    const titlePage = i === 0 && matchesDocumentTitle(root.title, title) &&
      roots.slice(1).some(isBody) && !flattenTreePreorder(root.children).some(isBody);
    visit(root, null, `n-${i + 1}`, [], titlePage ? 'front_matter' : null, 1);
  }

  return { nodes: flatNodes, chunkNodeMap };
}

/**
 * Build a deterministic, navigable hierarchical outline tree for any document.
 *
 * Priority:
 * 1. PDF native outline (`pdf_outline`) when confidence >= 0.55 and >= 2 meaningful entries.
 * 2. Denoised MinerU heading tree (`mineru_headings`) with numbering-based depth correction.
 * 3. Synthetic 12-page segment fallback (`synthetic`).
 *
 * Oversized leaves (> `maxLeafPages` or > `maxLeafTokens`) are recursively subdivided.
 *
 * @param {{
 *   pdfOutline?: Array<Record<string, any>> | null;
 *   mineruHeadings?: Array<Record<string, any>> | null;
 *   chunks?: Array<Record<string, any>> | null;
 *   pageCount?: number | null;
 *   itemType?: string | null;
 *   docType?: string | null;
 *   longDocOverride?: boolean | number | null;
 *   title?: string | null;
 *   maxLeafPages?: number;
 *   maxLeafTokens?: number;
 * }} [input]
 */
function buildDocumentOutlineTree(input = {}) {
  const maxLeafPages = Math.max(1, Math.trunc(Number(input?.maxLeafPages) || DEFAULT_MAX_LEAF_PAGES));
  const maxLeafTokens = Math.max(200, Math.trunc(Number(input?.maxLeafTokens) || DEFAULT_MAX_LEAF_TOKENS));

  const rawChunks = Array.isArray(input?.chunks) ? input.chunks : [];
  const normalizedChunks = rawChunks
    .map((chunk, idx) => {
      const chunkId = cleanText(chunk?.chunkId ?? chunk?.chunk_id) || `chunk-${idx}`;
      const chunkIndex = toNonNegativeInt(chunk?.chunkIndex ?? chunk?.chunk_index) ?? idx;
      const pageIndex = toNonNegativeInt(chunk?.pageIndex ?? chunk?.page_index);
      const text = typeof chunk?.text === 'string' ? chunk.text : String(chunk?.text ?? '');
      const explicitTokens = toNonNegativeInt(chunk?.tokenEstimate ?? chunk?.token_estimate);
      return {
        chunkId,
        chunkIndex,
        pageIndex,
        text,
        sectionPath: chunk?.sectionPath ?? chunk?.section_path ?? null,
        tokenEstimate: explicitTokens !== null && explicitTokens > 0 ? explicitTokens : estimateOutlineTokens(text),
      };
    })
    .sort((a, b) => a.chunkIndex - b.chunkIndex || a.chunkId.localeCompare(b.chunkId));

  const flatPdfOutline = flattenPdfOutline(input?.pdfOutline);

  // Infer resolved pageCount across explicit pageCount, chunks, pdfOutline, and mineruHeadings.
  let resolvedPageCount = toNonNegativeInt(input?.pageCount) ?? 0;
  for (const chunk of normalizedChunks) {
    if (chunk.pageIndex !== null && chunk.pageIndex + 1 > resolvedPageCount) {
      resolvedPageCount = chunk.pageIndex + 1;
    }
  }
  for (const item of flatPdfOutline) {
    if (item.pageStart !== null && item.pageStart + 1 > resolvedPageCount) {
      resolvedPageCount = item.pageStart + 1;
    }
  }
  if (Array.isArray(input?.mineruHeadings)) {
    for (const item of input.mineruHeadings) {
      const pageIdx = resolveItemPageIndex(item);
      if (pageIdx !== null && pageIdx + 1 > resolvedPageCount) {
        resolvedPageCount = pageIdx + 1;
      }
    }
  }

  /** @type {'pdf_outline' | 'mineru_headings' | 'synthetic'} */
  let structureSource = 'synthetic';
  let structureConfidence = 0.35;
  /** @type {TreeNodeInternal[]} */
  let roots = [];

  // Priority 1: PDF native outline
  if (flatPdfOutline.length > 0) {
    const pdfScored = scoreAndSanitizeEntries(flatPdfOutline, resolvedPageCount, {
      totalRawEntries: flatPdfOutline.length,
    });
    if (pdfScored.meaningfulCount >= 2 && pdfScored.confidence >= PDF_OUTLINE_MIN_CONFIDENCE) {
      structureSource = 'pdf_outline';
      structureConfidence = pdfScored.confidence;
      roots = buildNestedTree(pdfScored.monotonicEntries, resolvedPageCount);
    }
  }

  // Priority 2: Denoised MinerU heading tree
  if (roots.length === 0) {
    const { entries: mineruEntries, rawCount } = extractDenoisedMineruHeadings({
      mineruHeadings: input?.mineruHeadings,
      chunks: normalizedChunks,
    });
    if (mineruEntries.length > 0) {
      const mineruScored = scoreAndSanitizeEntries(mineruEntries, resolvedPageCount, {
        totalRawEntries: Math.max(mineruEntries.length, Math.min(rawCount, mineruEntries.length * 2)),
      });
      const uniqueHeadings = new Set(
        mineruScored.monotonicEntries
          .filter((entry) => isMeaningfulTitle(entry.title))
          .map((entry) => entry.title.toLowerCase()),
      ).size;
      const chunkDistinctPages = new Set(
        normalizedChunks.map((chunk) => chunk.pageIndex).filter((page) => page !== null),
      ).size;
      const minRequired = uniqueHeadings >= 1 ? 1 : (resolvedPageCount >= 4 ? 2 : 1);
      const allowStructuredShortDoc =
        uniqueHeadings >= 1 &&
        (
          (normalizedChunks.length > 0 && chunkDistinctPages <= 1) ||
          resolvedPageCount < OUTLINE_PREFERRED_PAGE_THRESHOLD
        );
      if (
        mineruScored.meaningfulCount >= minRequired &&
        (
          mineruScored.confidence >= MINERU_HEADING_MIN_CONFIDENCE ||
          resolvedPageCount <= 3 ||
          allowStructuredShortDoc
        )
      ) {
        structureSource = 'mineru_headings';
        structureConfidence = Math.max(MINERU_HEADING_MIN_CONFIDENCE, mineruScored.confidence);
        roots = buildNestedTree(mineruScored.monotonicEntries, resolvedPageCount);
      }
    }
  }

  // Priority 3: Synthetic 12-page segment fallback
  if (roots.length === 0) {
    structureSource = 'synthetic';
    const syntheticEntries = buildSyntheticEntries(resolvedPageCount, normalizedChunks, maxLeafPages);
    structureConfidence = syntheticEntries.length > 0 ? 0.35 : 0.2;
    roots = buildNestedTree(syntheticEntries, resolvedPageCount);
  }

  // Map chunks to deepest containing node before oversized leaf subdivision.
  assignChunksToTree(roots, normalizedChunks, structureSource);

  // Oversized leaf recursive subdivision (PageIndex-inspired).
  for (const root of roots) {
    subdivideOversizedLeaves(root, maxLeafPages, maxLeafTokens, normalizedChunks.length === 0);
  }

  const { nodes, chunkNodeMap } = finalizeTreeNodes(roots, resolvedPageCount, input?.title);
  const flags = evaluateLongDocumentFlags({
    pageCount: resolvedPageCount,
    totalChunkCount: normalizedChunks.length,
    itemType: input?.itemType,
    docType: input?.docType,
    longDocOverride: input?.longDocOverride,
  });

  return {
    structureSource,
    structureConfidence,
    docType: flags.docType,
    pageCount: resolvedPageCount,
    headingCount: nodes.length,
    totalChunkCount: normalizedChunks.length,
    isLongDocument: flags.isLongDocument,
    outlinePreferred: flags.outlinePreferred,
    nodes,
    chunkNodeMap,
  };
}

module.exports = {
  DEFAULT_MAX_LEAF_PAGES,
  DEFAULT_MAX_LEAF_TOKENS,
  DOC_TYPES,
  LONG_DOC_CHUNK_THRESHOLD,
  LONG_DOC_ITEM_TYPES,
  LONG_DOC_PAGE_THRESHOLD,
  LONG_DOC_TYPE_PAGE_THRESHOLD,
  MINERU_HEADING_MIN_CONFIDENCE,
  NODE_ROLES,
  OUTLINE_PREFERRED_PAGE_THRESHOLD,
  PDF_OUTLINE_MIN_CONFIDENCE,
  SYNTHETIC_SEGMENT_PAGES,
  buildDocumentOutlineTree,
  classifySectionRole,
  estimateOutlineTokens,
  evaluateLongDocumentFlags,
  normalizeDocType,
};
