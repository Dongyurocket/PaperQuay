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
const MAX_OUTLINE_NODES = 5000;
const RUNNING_HEADER_PARITY_WINDOW = 8;

const LONG_DOC_ITEM_TYPES = Object.freeze(['book', 'thesis', 'report']);
const DOC_TYPES = Object.freeze(['paper', 'thesis', 'textbook', 'report', 'manual']);
const NODE_ROLES = Object.freeze(['front_matter', 'body', 'appendix', 'references', 'index']);
const NODE_SUB_ROLES = Object.freeze([
  'cover_copyright',
  'marketing_front',
  'formula_sheet',
  'preface_abstract',
  'toc_echo',
  'exercises',
  'standard_body',
]);

const LONG_DOC_QUALIFYING_TYPES = new Set(['book', 'thesis', 'report', 'textbook', 'manual']);

const GENERIC_TITLE_RE = /^(?:page\s*\d+|p\.?\s*\d+|第\s*\d+\s*页|untitled|document|section|chapter|\d+|[-–—_=*#.\s]+)$/i;
const PAGE_NUMBER_ONLY_RE = /^(?:[-–—]\s*\d{1,5}\s*[-–—]|\d{1,5}|page\s*\d{1,5}(?:\s*(?:of|\/)\s*\d{1,5})?|第\s*\d{1,5}\s*页)$/i;
const CAPTION_EN_RE = /^(?:fig(?:ure)?\.?|tab(?:le)?\.?)\s*(?:[A-Z]?[.-]?\d+(?:[.-]\d+)*)\b/i;
const CAPTION_ZH_RE = /^(?:图|表|附图|附表)\s*(?:[A-Z]?[.-]?\d+(?:[.-]\d+)*|[一二三四五六七八九十]+)(?:[\s:：.\-–—\u3400-\u9fff]|$)/;
const CAPTION_OTHER_RE = /^(?:listing|plate|scheme|diagram)\s+\d+(?:[.-]\d+)*/i;

const PART_RE = /^(?:part\s+[IVX0-9A-Z]+\b|第\s*[一二三四五六七八九十百零0-9]+\s*[篇部])/i;
const CHAPTER_RE = /^(?:(?:chapter|ch\.?)\s+[0-9IVX]+\b|第\s*[一二三四五六七八九十百零0-9]+\s*章)/i;
const APPENDIX_PREFIX_RE = /^(?:appendix|appendices|appendixes|annex)\b/i;
const APPENDIX_ZH_PREFIX_RE = /^(?:附录|附表|附图|补充材料|补充说明)/;
const ZH_SECTION_RE = /^第\s*[一二三四五六七八九十百零0-9]+\s*节/;
const DOTTED_NUMBER_RE = /^((?:[A-Z]|\d{1,3})(?:\.\d{1,3})+)(?=[\s:：.\-–—\u3400-\u9fff]|$)/;
const GLUED_TRAILING_SECTION_RE = /^([A-Za-z][A-Za-z0-9\s,&/'()-]{2,80}?)(\d{1,2}\.\d{1,2}(?:\.\d{1,2})?)$/;
const HYPHEN_TOP_NUMBER_RE = /^(\d{1,3})\s*[-–—]\s*(?=[A-Za-z\u3400-\u9fff])/;
const TOP_NUMBER_RE = /^(?:\d{1,3}|[IVX]{2,6})(?:[\s.、:：]+)(?!\d)/;
const TOP_ZH_NUMBER_RE = /^[一二三四五六七八九十]+[、.．]/;
const ZH_PAREN_RE = /^[（(][一二三四五六七八九十百零]+[）)]/;
const INTEGER_HEADING_RE = /^(\d{1,3})[.．](?!\d)/;
const PAREN_INTEGER_RE = /^[（(]\d+[）)]/;
const EXAMPLE_HEADING_RE = /^(?:(?:example|problem|exercise|theorem|lemma|corollary|proposition|definition|remark|box)\s+|(?:例题?|习题|定理)\s*)\d/i;
const BARE_PEDAGOGICAL_NOISE_RE = /^(?:solutions?|proof|concept\s+check|true[-–—\s]?false\s+quiz|problems?\s+plus|checkpoint|quick\s+check|self[- ]?check|discovery\s+project|applied\s+project|laboratory\s+project|writing\s+project)\s*[:：.]?$|^(?:examples?)\s*\d*(?:\.\d+)?\s*[:：.]?$|^(?:解|证明|思考题|习题解答)\s*[:：.]?$/i;
const BULLET_SYMBOL_HEADING_RE = /^(?:[■□▪▫●○◆◇►▸•‣⁃]\s*|n\s+(?=[A-Z]))/;
const WATERMARK_HEADING_RE = /^(?:draft|confidential|for\s+review\s+only|do\s+not\s+distribute|downloaded\s+from\b|all\s+rights\s+reserved|www\.cnki\.net|中国知网|仅供内部参考|仅供学习)\b/i;
const LOCAL_CHAPTER_TAIL_RE = /^(?:bibliography|references|works\s+cited|exercises|review\s+exercises|problems|practice\s+problems|chapter\s+summary|chapter\s+review|review|summary|习题|本章小结|本章习题|参考文献)\s*[:：.]?$/i;

const REFERENCES_ROLE_RE = /\b(?:references|bibliography|works\s+cited|literature\s+cited|cited\s+literature|reference\s+list)\b|参考文献|引用文献|参考书目|书目/i;
const INDEX_EN_ROLE_RE = /^(?:[A-Z]?\d{1,4}\s+)?(?:(?:subject|author|name|general|keyword|concept|term|analytical|cumulative|main)\s+)?index(?:\s+of\s+[\w\s]+)?$/i;
const INDEX_ZH_ROLE_RE = /^(?:(?:主题|名词|作者|人名|术语|综合|总|关键词)?索引)$/;
const APPENDIX_ROLE_RE = /^(?:appendix|appendices|appendixes|annex|supplementary\s+(?:material|information|data|notes?)|supporting\s+information)\b|\b(?:appendix|appendices|appendixes)\s+[a-z0-9]\b|^(?:附录|附表|附图|补充材料|补充说明)|^附\s*[A-Z0-9一二三四五六七八九十]/i;
const FRONT_MATTER_ROLE_RE = /^(?:front\s*matter|title\s*page|cover|copyright|dedication|epigraph|preface|foreword|prologue|abstract|executive\s+summary|acknowledg(?:e)?ments?|table\s+of\s+contents|brief\s+contents|detailed\s+contents|contents|list\s+of\s+(?:figures|tables|illustrations|abbreviations|acronyms|symbols|notations)|nomenclature|notation|glossary|about\s+the\s+authors?|contributors|editorial\s+note|declaration|statement\s+of\s+originality)\b|^(?:封面|扉页|版权页|版权声明|独创性声明|授权声明|摘要|中文摘要|英文摘要|内容提要|前言|序言|序|自序|导读|译者序|编者按|致谢|鸣谢|目录|目\s*录|简明目录|详细目录|插图清单|附表清单|图目录|表目录|符号表|符号说明|主要符号表|缩略语表|缩略词表)/i;
const NAMED_TOP_HEADING_RE = /^(?:abstract|preface|foreword|introduction|background|conclusion|conclusions|discussion|references|bibliography|acknowledg(?:e)?ments?|index|glossary|contents|table\s+of\s+contents|summary|executive\s+summary|摘要|前言|序言|目录|绪论|引言|结论|总结|讨论|参考文献|致谢|鸣谢|索引|附录)$/i;

const FILE_PATH_BOOKMARK_RE = /(?:^[A-Za-z]:\\|(?:^|[\\/\s])[^\\/\s]+\.(?:tif|tiff|jpg|jpeg|png|bmp|gif|pdf|psd|eps|ps|djvu)\b|[\\/][^\\/]+\.[a-z0-9]{2,4}$)/i;
const SCAN_CODE_BOOKMARK_RE = /^(?:(?:hw|img|scan|page|pg|p|pic|fig|file|doc|slide|frame|sheet|raw|tif|bmp|jpg)[-_.\s]*0*\d{1,6}(?:[-_.\s]*[a-z0-9]{1,3})?|0*\d{2,6})$/i;
const STRUCTURAL_UNIT_WORD_RE = /\b(?:chapter|ch|section|sec|part|appendix|appendices|appendixes|unit|lesson|lecture|module|week|day|book|volume|vol|introduction|preface|foreword|references|bibliography|index|summary|conclusion)\b|第\s*#+\s*[章节篇部]|附录|参考文献|索引|目录|前言|绪论/i;
const WRAPPER_FILENAME_ROOT_RE = /(?:\.(?:pdf|tif|tiff|doc|docx|ps|eps|djvu)$|^\d{3,}$|^[a-z0-9_-]{1,12}$)/i;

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
 * Infer document type from structural and bibliographic evidence when itemType/docType
 * is absent or ambiguous (e.g., ISBN, >=150p multi-chapter books, theses, manuals, NASA reports).
 *
 * @param {{
 *   title?: unknown;
 *   isbn?: unknown;
 *   publisher?: unknown;
 *   institution?: unknown;
 *   reportNumber?: unknown;
 *   pageCount?: number | null;
 *   chapterCount?: number | null;
 * } | null | undefined} context
 * @returns {'paper' | 'thesis' | 'textbook' | 'report' | 'manual' | null}
 */
function inferDocTypeFromEvidence(context) {
  if (!context || typeof context !== 'object') return null;
  const title = cleanText(context.title);
  const isbn = cleanText(context.isbn);
  const publisher = cleanText(context.publisher);
  const institution = cleanText(context.institution);
  const reportNumber = cleanText(context.reportNumber);
  const pageCount = toNonNegativeInt(context.pageCount) ?? 0;
  const chapterCount = toNonNegativeInt(context.chapterCount) ?? 0;

  const combinedMeta = `${title} ${publisher} ${institution}`.trim();
  if (/(?:\b(?:dissertation|thesis|phd\s+thesis|master'?s?\s+thesis)\b|学位论文|硕士(?:学位)?论文|博士(?:学位)?论文)/i.test(combinedMeta)) {
    return 'thesis';
  }
  if (/(?:\b(?:manual|handbook|user\s+guide|reference\s+manual)\b|设计手册|技术手册|使用手册|操作手册|手册)/i.test(title)) {
    return 'manual';
  }
  if (
    reportNumber ||
    /(?:\b(?:NASA|NACA|AIAA[-\s]?TR|TR-\d+|TM-\d+|TP-\d+|CR-\d+|technical\s+report|tech\.?\s*report|technical\s+memorandum)\b|技术报告|研究报告)/i.test(
      `${title} ${publisher} ${reportNumber}`,
    )
  ) {
    return 'report';
  }
  if (isbn || (pageCount >= 150 && chapterCount >= 3)) {
    return 'textbook';
  }
  return null;
}

/**
 * Map itemType / docType strings (and optional bibliographic/structural context)
 * into one of the locked `DOC_TYPES`.
 *
 * @param {unknown} itemType
 * @param {unknown} [docType]
 * @param {{
 *   title?: unknown;
 *   isbn?: unknown;
 *   publisher?: unknown;
 *   institution?: unknown;
 *   reportNumber?: unknown;
 *   pageCount?: number | null;
 *   chapterCount?: number | null;
 * } | null} [context]
 * @returns {'paper' | 'thesis' | 'textbook' | 'report' | 'manual'}
 */
function normalizeDocType(itemType, docType, context = null) {
  const rawDocType = cleanText(docType).toLowerCase();
  const rawItemType = cleanText(itemType).toLowerCase();
  const candidates = [rawDocType, rawItemType];
  let matchedExplicitPaper = false;
  for (const raw of candidates) {
    if (!raw) continue;
    if (
      raw === 'thesis' ||
      raw === 'dissertation' ||
      raw === 'phdthesis' ||
      raw === 'mastersthesis' ||
      /(?:dissertation|thesis|学位论文|硕士|博士)/i.test(raw)
    ) {
      return 'thesis';
    }
    if (
      raw === 'textbook' ||
      raw === 'book' ||
      raw === 'booksection' ||
      raw === 'monograph' ||
      /(?:textbook|专著|教材|图书)/i.test(raw)
    ) {
      return 'textbook';
    }
    if (
      raw === 'report' ||
      raw === 'technicalreport' ||
      raw === 'techreport' ||
      raw === 'whitepaper' ||
      /(?:technical\s*report|技术报告|研究报告)/i.test(raw)
    ) {
      return 'report';
    }
    if (
      raw === 'manual' ||
      raw === 'handbook' ||
      raw === 'guide' ||
      raw === 'specification' ||
      raw === 'standard' ||
      /(?:manual|handbook|手册|指南|规范)/i.test(raw)
    ) {
      return 'manual';
    }
    if (
      raw === 'paper' ||
      raw === 'journalarticle' ||
      raw === 'conferencepaper' ||
      raw === 'article' ||
      raw === 'preprint'
    ) {
      if (raw !== 'paper' || rawDocType === 'paper') {
        matchedExplicitPaper = matchedExplicitPaper || raw !== 'paper';
      }
    }
  }

  // Only allow structural/metadata fallback when itemType wasn't explicitly a journal/conference article.
  if (!matchedExplicitPaper && context) {
    const inferred = inferDocTypeFromEvidence(context);
    if (inferred) return inferred;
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
 *   title?: string | null;
 *   isbn?: string | null;
 *   publisher?: string | null;
 *   institution?: string | null;
 *   reportNumber?: string | null;
 *   chapterCount?: number | null;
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
  const resolvedDocType = normalizeDocType(input?.itemType, input?.docType, {
    title: input?.title,
    isbn: input?.isbn,
    publisher: input?.publisher,
    institution: input?.institution,
    reportNumber: input?.reportNumber,
    pageCount,
    chapterCount: input?.chapterCount,
  });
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
 * Normalize a heading for exact running-header/footer matching (preserving distinct
 * trailing numbers like `Methods area 1` vs `Methods area 2`, while stripping explicit
 * `Page N` / `第N页` markers).
 *
 * @param {string} title
 * @returns {string}
 */
function normalizeExactRepeatKey(title) {
  return cleanText(title)
    .toLowerCase()
    .replace(/\bpage\s*\d+\b/g, '')
    .replace(/第\s*\d+\s*页/g, '')
    .replace(/[^a-z0-9\u3400-\u9fff]+/g, ' ')
    .trim();
}

/**
 * Normalize a heading stripping a leading or trailing standalone number (for page-numbered
 * running headers like `"124 STEWART CALCULUS"` / `"STEWART CALCULUS 126"`).
 * Returns `{ key, edgeNumber }` so sequential sibling counters (`1, 2, 3, ...`) are never
 * mistaken for page-numbered running headers.
 *
 * @param {string} title
 * @returns {{ key: string; edgeNumber: number | null }}
 */
function extractPageNumberedHeaderKey(title) {
  if (CHAPTER_RE.test(title) || EXAMPLE_HEADING_RE.test(title) || PART_RE.test(title)) {
    return { key: normalizeExactRepeatKey(title), edgeNumber: null };
  }
  const lowered = cleanText(title)
    .toLowerCase()
    .replace(/\bpage\s*\d+\b/g, '')
    .replace(/第\s*\d+\s*页/g, '')
    .trim();
  let edgeNumber = null;
  const leadMatch = lowered.match(/^(\d{1,5})\s+(.+)$/);
  const trailMatch = !leadMatch ? lowered.match(/^(.+?)\s+(\d{1,5})$/) : null;
  let core = lowered;
  if (leadMatch) {
    edgeNumber = Number(leadMatch[1]);
    core = leadMatch[2];
  } else if (trailMatch) {
    edgeNumber = Number(trailMatch[2]);
    core = trailMatch[1];
  }
  const key = core.replace(/[^a-z0-9\u3400-\u9fff]+/g, ' ').trim();
  return { key, edgeNumber };
}

/**
 * Normalize a heading for repeated page header/footer detection.
 *
 * @param {string} title
 * @returns {string}
 */
function normalizeRepeatKey(title) {
  return normalizeExactRepeatKey(title);
}

/**
 * Extract a standalone or trailing printed page number (Arabic or Roman) from a header/footer line.
 *
 * @param {unknown} text
 * @returns {{ raw: string; kind: 'arabic' | 'roman'; value: number } | null}
 */
function extractPrintedPageNumber(text) {
  const cleaned = cleanText(text);
  if (!cleaned) return null;
  const arabicOnly = cleaned.match(/^(?:[-–—]\s*)?(\d{1,5})(?:\s*[-–—])?$/);
  if (arabicOnly) {
    const val = Number(arabicOnly[1]);
    if (val >= 1 && val <= 9999) return { raw: arabicOnly[1], kind: 'arabic', value: val };
  }
  const pagePrefix = cleaned.match(/^(?:page|p\.?|第)\s*(\d{1,5})\s*(?:页|of\s*\d+|\/\s*\d+)?$/i);
  if (pagePrefix) {
    const val = Number(pagePrefix[1]);
    if (val >= 1 && val <= 9999) return { raw: pagePrefix[1], kind: 'arabic', value: val };
  }
  const romanOnly = cleaned.match(/^(?:[-–—]\s*)?([ivxlcdm]{1,7})(?:\s*[-–—])?$/i);
  if (romanOnly) {
    const val = romanOrdinal(romanOnly[1].toUpperCase());
    if (val >= 1 && val <= 200) return { raw: romanOnly[1].toLowerCase(), kind: 'roman', value: val };
  }
  return null;
}

/**
 * Detect table-row false headings by numeric/unit/symbol token ratio (> 45%).
 * Preserves legitimate numbered section headings like `2.1 Aerodynamic Results`.
 *
 * @param {string} title
 * @returns {boolean}
 */
function isTableRowNumericNoise(title) {
  const cleaned = cleanText(title);
  if (!cleaned) return false;
  // Legitimate numbered section heading with substantive prose words
  if (/^(?:chapter|ch\.?|part|section|appendix|第\s*[0-9一二三四五六七八九十]+)\b/i.test(cleaned)) {
    return false;
  }
  if (/^\d{1,2}(?:\.\d{1,2}){0,3}\s+[A-Za-z\u3400-\u9fff]{3,}/.test(cleaned) && !/\d+(?:\.\d+)?\s+\d+(?:\.\d+)?\s+\d+/.test(cleaned)) {
    return false;
  }
  const tokens = cleaned.split(/[\s,;|/]+/).filter(Boolean);
  if (tokens.length < 3) return false;
  const numericOrUnitRe = /^(?:[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?%?|[<>≤≥±≈~]\d+(?:\.\d+)?|(?:mm|cm|m|km|kg|g|N|kN|MPa|GPa|Pa|kPa|Hz|kHz|MHz|dB|dBA|rad|deg|rpm|m\/s|km\/h|ft|lb|kt|kts|s|ms|min|h|K|°C|W|kW|MW|V|A|Ω|Re|Ma|Cl|Cd|Cm|FM|CT|CP))$/i;
  let numericUnits = 0;
  for (const token of tokens) {
    if (numericOrUnitRe.test(token)) numericUnits += 1;
  }
  return numericUnits / tokens.length > 0.45;
}

/**
 * Detect false headings in MinerU output: page numbers, figure/table captions,
 * bare pedagogical boilerplate (SOLUTION / EXAMPLE 1 / CONCEPT CHECK / PROOF),
 * bullet-symbol items (■ / Wingdings `n `), watermarks, table numeric rows,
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
  if (WATERMARK_HEADING_RE.test(cleaned)) return true;
  if (BARE_PEDAGOGICAL_NOISE_RE.test(cleaned)) return true;
  if (BULLET_SYMBOL_HEADING_RE.test(cleaned)) return true;
  if (cleaned.length > 140) return true;
  if (CAPTION_EN_RE.test(cleaned) || CAPTION_ZH_RE.test(cleaned) || CAPTION_OTHER_RE.test(cleaned)) {
    return true;
  }
  if (isTableRowNumericNoise(cleaned)) return true;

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
 * Stage 0: Filter repeated running headers/footers (including HP Labs WIN=8
 * odd/even running-band detection and top/bottom 8% margin band repeats)
 * and watermarks across all heading items.
 *
 * @template {{ title: string; pageStart: number | null; bbox?: [number, number, number, number] | null }} T
 * @param {T[]} items
 * @param {{ parityWindow?: number }} [options]
 * @returns {{ kept: T[]; removedKeys: string[] }}
 */
function filterRunningHeadersAndWatermarks(items, options = {}) {
  const win = Math.max(4, toNonNegativeInt(options?.parityWindow) ?? RUNNING_HEADER_PARITY_WINDOW);
  if (!Array.isArray(items) || items.length === 0) {
    return { kept: [], removedKeys: [] };
  }

  /** @type {Map<string, Set<number>>} */
  const distinctPagesByKey = new Map();
  /** @type {Map<string, number>} */
  const countByKey = new Map();
  /** @type {Map<string, number[]>} */
  const parityPagesByKey = new Map();
  /** @type {Map<string, Set<number>>} */
  const marginBandPagesByKey = new Map();
  /** @type {Map<string, Array<{ page: number; edgeNumber: number; inMargin: boolean }>>} */
  const numberedHeaderSamples = new Map();

  for (const item of items) {
    const title = normalizeHeading(item.title);
    const key = normalizeExactRepeatKey(title);
    if (!key) continue;
    // Never treat per-chapter local tail headings (e.g., per-chapter Bibliography/Exercises)
    // as running page headers; they are nested under chapters in Tier 3.
    if (LOCAL_CHAPTER_TAIL_RE.test(title)) continue;

    const inMargin = Boolean(
      Array.isArray(item.bbox) &&
      item.bbox.length === 4 &&
      Number.isFinite(Number(item.bbox[1])) &&
      Number.isFinite(Number(item.bbox[3])) &&
      (Number(item.bbox[3]) <= 85 || Number(item.bbox[1]) >= 915),
    );

    countByKey.set(key, (countByKey.get(key) ?? 0) + 1);
    if (item.pageStart !== null && item.pageStart >= 0) {
      const pageSet = distinctPagesByKey.get(key) ?? new Set();
      pageSet.add(item.pageStart);
      distinctPagesByKey.set(key, pageSet);

      const parityKey = `${key}::${item.pageStart % 2}`;
      const list = parityPagesByKey.get(parityKey) ?? [];
      list.push(item.pageStart);
      parityPagesByKey.set(parityKey, list);

      if (inMargin) {
        const bandSet = marginBandPagesByKey.get(key) ?? new Set();
        bandSet.add(item.pageStart);
        marginBandPagesByKey.set(key, bandSet);
      }

      // Track page-numbered running header candidates (e.g. "124 AERODYNAMICS", "126 AERODYNAMICS").
      const numbered = extractPageNumberedHeaderKey(title);
      if (numbered.edgeNumber !== null && numbered.key && numbered.key !== key) {
        const samples = numberedHeaderSamples.get(numbered.key) ?? [];
        samples.push({ page: item.pageStart, edgeNumber: numbered.edgeNumber, inMargin });
        numberedHeaderSamples.set(numbered.key, samples);
      }
    }
  }

  const repeatedKeys = new Set();
  const repeatedNumberedCoreKeys = new Set();
  for (const [key, pages] of distinctPagesByKey.entries()) {
    const occurrences = countByKey.get(key) ?? 0;
    if (pages.size >= 3 || (occurrences >= 3 && pages.size >= 2)) {
      repeatedKeys.add(key);
    }
  }
  for (const [key, bandPages] of marginBandPagesByKey.entries()) {
    if (bandPages.size >= 2) repeatedKeys.add(key);
  }
  // HP Labs WIN=8 odd/even running-band check: >= 3 distinct same-parity pages within a sliding window of `win` pages.
  for (const [parityKey, rawPages] of parityPagesByKey.entries()) {
    const key = parityKey.slice(0, parityKey.lastIndexOf('::'));
    if (repeatedKeys.has(key)) continue;
    const uniqueSorted = [...new Set(rawPages)].sort((a, b) => a - b);
    if (uniqueSorted.length < 3) continue;
    for (let left = 0; left < uniqueSorted.length; left += 1) {
      let count = 1;
      for (let right = left + 1; right < uniqueSorted.length; right += 1) {
        if (uniqueSorted[right] - uniqueSorted[left] <= win) {
          count += 1;
          if (count >= 3) {
            repeatedKeys.add(key);
            break;
          }
        } else {
          break;
        }
      }
      if (repeatedKeys.has(key)) break;
    }
  }

  // Page-numbered running headers: only flag when NOT a 1-based sequential sibling counter (1, 2, 3, ...),
  // e.g. margin-band repeats OR even/odd stepping page numbers (12, 14, 16) / large page numbers.
  for (const [coreKey, samples] of numberedHeaderSamples.entries()) {
    const distinctPages = new Set(samples.map((s) => s.page));
    const marginPages = new Set(samples.filter((s) => s.inMargin).map((s) => s.page));
    if (marginPages.size >= 2) {
      repeatedNumberedCoreKeys.add(coreKey);
      continue;
    }
    if (distinctPages.size < 3) continue;
    const sortedNums = [...new Set(samples.map((s) => s.edgeNumber))].sort((a, b) => a - b);
    // Reject sequential sibling headings starting at 1 (`1, 2, 3, ...` with step 1).
    const isSequentialFromOne =
      sortedNums.length >= 2 &&
      sortedNums[0] === 1 &&
      sortedNums.every((val, idx) => idx === 0 || val === sortedNums[idx - 1] + 1);
    if (isSequentialFromOne) continue;
    // Accept as running header if numbers are same-parity page numbers (step >= 2) or large offsets.
    const sameParityStep =
      sortedNums.length >= 3 &&
      sortedNums.every((val) => val % 2 === sortedNums[0] % 2);
    if (sameParityStep || sortedNums[0] >= 10) {
      repeatedNumberedCoreKeys.add(coreKey);
    }
  }

  // For real chapter titles echoed as running headers on subsequent pages, preserve the FIRST
  // occurrence and drop subsequent running-header echoes.
  const seenRepeatedChapterKeys = new Set();
  const kept = items.filter((item) => {
    const normalized = normalizeHeading(item.title);
    if (WATERMARK_HEADING_RE.test(normalized)) return false;
    const key = normalizeExactRepeatKey(normalized);
    if (key && repeatedKeys.has(key)) {
      if (CHAPTER_RE.test(normalized) && !seenRepeatedChapterKeys.has(key)) {
        seenRepeatedChapterKeys.add(key);
        return true;
      }
      return false;
    }
    const numbered = extractPageNumberedHeaderKey(normalized);
    if (numbered.edgeNumber !== null && numbered.key && repeatedNumberedCoreKeys.has(numbered.key)) {
      return false;
    }
    return true;
  });

  return { kept, removedKeys: [...repeatedKeys, ...repeatedNumberedCoreKeys] };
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
  // Stop penalizing large-appendix reports (e.g. Felker NASA report where Appendix A spans the last 55%):
  // when the last entry is an appendix/references section, it legitimately covers through the end of the document.
  const lastEntry = validEntries[validEntries.length - 1];
  const lastRole = classifySectionRole(lastEntry.title, lastEntry.pageStart, effectivePages);
  const coveredEndPage =
    (lastRole === 'appendix' || lastRole === 'references' || lastRole === 'index') && validEntries.length >= 3
      ? effectivePages - 1
      : maxPage;
  const rawSpan = (coveredEndPage - minPage + 1) / effectivePages;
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
 * Tier 1: Garbage bookmark gate and three-level trust classifier (`FULL | SKELETON | IGNORE`).
 *
 * Blocks scanner-code bookmarks (`hw000..hw999`), file-path/image bookmarks (`*.tif`),
 * filename-like wrapper roots holding >50 nodes, flat per-page bookmarks, low-diversity
 * templates, and severely out-of-order bookmarks.
 *
 * @param {unknown} pdfOutline
 * @param {number | null} [pageCount]
 * @returns {{
 *   trust: 'FULL' | 'SKELETON' | 'IGNORE';
 *   rejectionReason: string | null;
 *   flatEntries: Array<{ title: string; depth: number; pageStart: number | null }>;
 *   metrics: {
 *     totalEntries: number;
 *     validEntries: number;
 *     rootCount: number;
 *     maxDepth: number;
 *     filePathRatio: number;
 *     scanCodeRatio: number;
 *     templateConvergenceRatio: number;
 *     uniqueTitleRatio: number;
 *     outOfOrderRate: number;
 *     maxTopLevelSpanRatio: number;
 *   };
 * }}
 */
function evaluatePdfOutlineTrust(pdfOutline, pageCount = null) {
  const flatEntries = flattenPdfOutline(pdfOutline);
  const totalEntries = flatEntries.length;

  let maxPageSeen = 0;
  let maxDepth = 0;
  let rootCount = 0;
  let filePathHits = 0;
  let scanCodeHits = 0;
  /** @type {Map<string, number>} */
  const templateCounts = new Map();
  const uniqueNormalizedTitles = new Set();
  /** @type {Array<{ title: string; depth: number; pageStart: number }>} */
  const validPageEntries = [];
  /** @type {Array<{ title: string; pageStart: number | null }>} */
  const topLevelEntries = [];

  for (const entry of flatEntries) {
    if (entry.depth > maxDepth) maxDepth = entry.depth;
    if (entry.depth === 1) {
      rootCount += 1;
      topLevelEntries.push({ title: entry.title, pageStart: entry.pageStart });
    }
    const title = cleanText(entry.title);
    if (FILE_PATH_BOOKMARK_RE.test(title)) filePathHits += 1;
    if (SCAN_CODE_BOOKMARK_RE.test(title)) scanCodeHits += 1;

    const template = title
      .toLowerCase()
      .replace(/\d+/g, '#')
      .replace(/\s+/g, ' ')
      .trim();
    if (template) {
      templateCounts.set(template, (templateCounts.get(template) ?? 0) + 1);
    }
    const normTitle = title.toLowerCase();
    if (normTitle) uniqueNormalizedTitles.add(normTitle);

    if (entry.pageStart !== null && entry.pageStart >= 0) {
      if (entry.pageStart > maxPageSeen) maxPageSeen = entry.pageStart;
      validPageEntries.push({ title: entry.title, depth: entry.depth, pageStart: entry.pageStart });
    }
  }

  const safePageCount = toNonNegativeInt(pageCount) ?? 0;
  const effectivePageCount = Math.max(safePageCount, maxPageSeen + 1, 1);
  const validEntries = validPageEntries.length;
  const filePathRatio = totalEntries > 0 ? filePathHits / totalEntries : 0;
  const scanCodeRatio = totalEntries > 0 ? scanCodeHits / totalEntries : 0;
  const uniqueTitleRatio = totalEntries > 0 ? uniqueNormalizedTitles.size / totalEntries : 0;

  let topTemplate = '';
  let topTemplateCount = 0;
  for (const [tpl, count] of templateCounts.entries()) {
    if (count > topTemplateCount) {
      topTemplateCount = count;
      topTemplate = tpl;
    }
  }
  const templateConvergenceRatio = totalEntries > 0 ? topTemplateCount / totalEntries : 0;

  let outOfOrderPairs = 0;
  for (let i = 1; i < validPageEntries.length; i += 1) {
    if (validPageEntries[i].pageStart < validPageEntries[i - 1].pageStart) {
      outOfOrderPairs += 1;
    }
  }
  const outOfOrderRate = validPageEntries.length > 1
    ? outOfOrderPairs / (validPageEntries.length - 1)
    : 0;

  // Compute maximum top-level chapter page span ratio.
  const validTopLevels = topLevelEntries.filter((e) => e.pageStart !== null);
  let maxTopLevelSpan = 0;
  for (let i = 0; i < validTopLevels.length; i += 1) {
    const start = /** @type {number} */ (validTopLevels[i].pageStart);
    const nextStart = i + 1 < validTopLevels.length
      ? /** @type {number} */ (validTopLevels[i + 1].pageStart)
      : effectivePageCount;
    const span = Math.max(1, nextStart - start);
    if (span > maxTopLevelSpan) maxTopLevelSpan = span;
  }
  const maxTopLevelSpanRatio = validTopLevels.length > 0
    ? Math.min(1, maxTopLevelSpan / effectivePageCount)
    : 1;

  const metrics = {
    totalEntries,
    validEntries,
    rootCount,
    maxDepth,
    filePathRatio: Number(filePathRatio.toFixed(4)),
    scanCodeRatio: Number(scanCodeRatio.toFixed(4)),
    templateConvergenceRatio: Number(templateConvergenceRatio.toFixed(4)),
    uniqueTitleRatio: Number(uniqueTitleRatio.toFixed(4)),
    outOfOrderRate: Number(outOfOrderRate.toFixed(4)),
    maxTopLevelSpanRatio: Number(maxTopLevelSpanRatio.toFixed(4)),
  };

  /** @param {string} rejectionReason */
  const reject = (rejectionReason) => ({
    trust: /** @type {'IGNORE'} */ ('IGNORE'),
    rejectionReason,
    flatEntries,
    metrics,
  });

  if (totalEntries < 3) return reject('too_few_entries');
  if (validEntries < 2) return reject('insufficient_valid_pages');
  if (filePathRatio > 0.25) return reject('file_path_bookmarks');
  if (scanCodeRatio > 0.35) return reject('scan_code_bookmarks');
  if (
    rootCount >= 1 &&
    rootCount <= 2 &&
    totalEntries > 50 &&
    topLevelEntries.some((root) => WRAPPER_FILENAME_ROOT_RE.test(cleanText(root.title)))
  ) {
    return reject('filename_wrapper_roots');
  }
  if (
    totalEntries >= 6 &&
    templateConvergenceRatio >= 0.5 &&
    !STRUCTURAL_UNIT_WORD_RE.test(topTemplate)
  ) {
    return reject('single_template_convergence');
  }
  if (maxDepth === 1 && effectivePageCount >= 20 && totalEntries >= 0.85 * effectivePageCount) {
    return reject('flat_per_page_bookmarks');
  }
  if (totalEntries >= 6 && uniqueTitleRatio <= 0.25) {
    return reject('low_unique_title_ratio');
  }
  if (outOfOrderRate > 0.2) {
    return reject('out_of_order_pages');
  }

  const minFullEntries = effectivePageCount >= 40
    ? Math.max(6, Math.floor(effectivePageCount / 20))
    : 3;
  const maxFullSpan = effectivePageCount >= 40 ? 0.65 : 0.85;

  if (maxDepth >= 2 && validEntries >= minFullEntries && maxTopLevelSpanRatio <= maxFullSpan) {
    return {
      trust: 'FULL',
      rejectionReason: null,
      flatEntries,
      metrics,
    };
  }

  return {
    trust: 'SKELETON',
    rejectionReason: null,
    flatEntries,
    metrics,
  };
}

/**
 * Graft Tier 2/3 subsections inside locked Tier 1 `SKELETON` chapter bounds.
 *
 * @param {Array<{ title: string; depth: number; pageStart: number; chunkIndex?: number | null }>} skeletonEntries
 * @param {Array<{ title: string; depth: number; pageStart: number; chunkIndex?: number | null }>} subEntries
 * @param {number} resolvedPageCount
 * @returns {Array<{ title: string; depth: number; pageStart: number; chunkIndex?: number | null }>}
 */
function graftSkeletonSubsections(skeletonEntries, subEntries, resolvedPageCount) {
  if (!Array.isArray(subEntries) || subEntries.length === 0) {
    return skeletonEntries;
  }
  // Only graft subsections strictly finer than top-level skeleton chapters (avoid duplicating chapter titles).
  const topIndices = [];
  for (let i = 0; i < skeletonEntries.length; i += 1) {
    if (skeletonEntries[i].depth === 1) topIndices.push(i);
  }
  if (topIndices.length === 0) return skeletonEntries;

  const skeletonTitleKeys = new Set(skeletonEntries.map((e) => normalizeRepeatKey(e.title)));
  /** @type {Array<{ title: string; depth: number; pageStart: number; chunkIndex?: number | null }>} */
  const merged = [];

  for (let idx = 0; idx < skeletonEntries.length; idx += 1) {
    const entry = skeletonEntries[idx];
    merged.push(entry);
    if (entry.depth !== 1) continue;

    // Only graft into chapters that don't already have children in the skeleton.
    const nextEntry = skeletonEntries[idx + 1];
    if (nextEntry && nextEntry.depth > 1) continue;

    const chapterStart = entry.pageStart;
    const chapterEnd = nextEntry
      ? Math.max(chapterStart, nextEntry.pageStart - 1)
      : Math.max(chapterStart, resolvedPageCount - 1);

    // Collect candidate subsections falling strictly within this chapter's page bounds.
    const candidates = subEntries.filter((sub) => {
      if (sub.pageStart < chapterStart || sub.pageStart > chapterEnd) return false;
      const subKey = normalizeRepeatKey(sub.title);
      if (!subKey || skeletonTitleKeys.has(subKey)) return false;
      // Avoid grafting another top-level chapter heading (like Chapter N) unless it's a subsection or deeper.
      if (CHAPTER_RE.test(sub.title) || PART_RE.test(sub.title)) return false;
      return true;
    });

    if (candidates.length === 0) continue;
    const minSubDepth = candidates.reduce((m, c) => Math.min(m, c.depth), 6);
    for (const sub of candidates) {
      const shiftedDepth = Math.max(2, Math.min(6, 2 + (sub.depth - minSubDepth)));
      merged.push({
        title: sub.title,
        depth: shiftedDepth,
        pageStart: sub.pageStart,
        chunkIndex: sub.chunkIndex ?? null,
      });
    }
  }

  return merged;
}

/**
 * Extract integer chapter ordinal from a top-level chapter heading when present.
 * @param {string} title
 * @returns {number | null}
 */
function extractChapterOrdinal(title) {
  const cleaned = cleanText(title);
  const enMatch = cleaned.match(/^(?:chapter|ch\.?)\s+(\d{1,3}|[IVX]{1,6})\b/i);
  if (enMatch) {
    const raw = enMatch[1];
    const num = /^\d+$/.test(raw) ? Number(raw) : romanOrdinal(raw.toUpperCase());
    return num > 0 ? num : null;
  }
  const zhMatch = cleaned.match(/^第\s*(\d{1,3}|[一二三四五六七八九十百零]+)\s*章/);
  if (zhMatch) {
    const raw = zhMatch[1];
    if (/^\d+$/.test(raw)) return Number(raw);
    const digits = { 零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
    let val = 0;
    let cur = 0;
    for (const ch of raw) {
      if (ch === '十') {
        val += (cur || 1) * 10;
        cur = 0;
      } else if (ch === '百') {
        val += (cur || 1) * 100;
        cur = 0;
      } else if (ch in digits) {
        cur = digits[/** @type {keyof typeof digits} */ (ch)];
      }
    }
    val += cur;
    return val > 0 ? val : null;
  }
  const numStart = cleaned.match(/^(\d{1,2})(?:\s*[-–—.]\s*|\s+)(?=[A-Za-z\u3400-\u9fff])/);
  if (numStart && !/^\d+\.\d+/.test(cleaned)) {
    return Number(numStart[1]);
  }
  return null;
}

/**
 * Compute chapter numbering continuity and maximum blind page gap for an outline candidate.
 * Used for unified quality-score arbitration between Tier 2 (`printedToc`) and Tier 3 (`mineruHeadings`).
 *
 * @param {Array<{ title: string; depth: number; pageStart: number }>} entries
 * @param {number} resolvedPageCount
 * @param {{ verificationRate?: number | null }} [extra]
 */
function scoreOutlineCandidate(entries, resolvedPageCount, extra = {}) {
  const scored = scoreAndSanitizeEntries(entries, resolvedPageCount, {
    totalRawEntries: entries.length,
  });
  const mono = scored.monotonicEntries;
  if (mono.length === 0) {
    return {
      qualityScore: 0,
      confidence: 0,
      chapterContinuity: 0,
      maxGapRatio: 1,
      verificationRate: extra?.verificationRate ?? null,
      topLevelCount: 0,
      monotonicEntries: [],
      meaningfulCount: 0,
    };
  }

  const minDepth = mono.reduce((m, e) => Math.min(m, e.depth), 6);
  const topEntries = mono.filter((e) => e.depth === minDepth);
  const effectivePages = Math.max(resolvedPageCount, mono[mono.length - 1].pageStart + 1, 1);

  // Chapter numbering continuity across numbered body chapters.
  const chapterNums = [];
  for (const e of topEntries) {
    const num = extractChapterOrdinal(e.title);
    if (num !== null && num >= 1 && num <= 80) {
      chapterNums.push(num);
    }
  }
  let chapterContinuity = 1;
  if (chapterNums.length >= 2) {
    const uniqueNums = [...new Set(chapterNums)].sort((a, b) => a - b);
    const expectedSpan = Math.max(uniqueNums[uniqueNums.length - 1], uniqueNums.length);
    let contiguousSteps = 0;
    for (let i = 1; i < uniqueNums.length; i += 1) {
      if (uniqueNums[i] === uniqueNums[i - 1] + 1) contiguousSteps += 1;
    }
    const coverageRatio = uniqueNums.length / Math.max(1, expectedSpan);
    const stepRatio = contiguousSteps / Math.max(1, uniqueNums.length - 1);
    chapterContinuity = Number((0.6 * coverageRatio + 0.4 * stepRatio).toFixed(4));
  }

  // Maximum blind page gap between consecutive top-level entries (excluding appendix/references tail).
  let maxGap = 0;
  for (let i = 0; i < topEntries.length; i += 1) {
    const cur = topEntries[i];
    const nextPage = i + 1 < topEntries.length ? topEntries[i + 1].pageStart : effectivePages;
    const role = classifySectionRole(cur.title, cur.pageStart, effectivePages);
    const gap = Math.max(0, nextPage - cur.pageStart);
    // Large appendix at end of report is legitimate; do not count tail appendix as a blind gap.
    if (i === topEntries.length - 1 && (role === 'appendix' || role === 'references' || role === 'index')) {
      continue;
    }
    if (gap > maxGap) maxGap = gap;
  }
  const maxGapRatio = Number(Math.min(1, maxGap / effectivePages).toFixed(4));

  // Penalize pathological fragmentation on long books (e.g., 438 floating chapters in a 1350p book).
  let fragmentationPenalty = 0;
  if (effectivePages >= 80 && topEntries.length > Math.max(60, effectivePages * 0.25)) {
    fragmentationPenalty = Math.min(0.35, (topEntries.length / effectivePages) * 0.5);
  }

  const verificationFactor =
    typeof extra?.verificationRate === 'number' && Number.isFinite(extra.verificationRate)
      ? Math.max(0, Math.min(1, extra.verificationRate))
      : 0.85;
  const gapBonus = maxGapRatio <= 0.45 ? (1 - maxGapRatio * 0.5) : Math.max(0.2, 1 - maxGapRatio);
  const depthRichness = mono.some((e) => e.depth > minDepth) ? 0.05 : 0;

  const qualityScore = Math.max(
    0,
    Math.min(
      1,
      Number(
        (
          0.35 * scored.confidence +
          0.25 * chapterContinuity +
          0.20 * verificationFactor +
          0.20 * gapBonus +
          depthRichness -
          fragmentationPenalty
        ).toFixed(4),
      ),
    ),
  );

  return {
    qualityScore,
    confidence: scored.confidence,
    chapterContinuity,
    maxGapRatio,
    verificationRate: extra?.verificationRate ?? null,
    topLevelCount: topEntries.length,
    monotonicEntries: mono,
    meaningfulCount: scored.meaningfulCount,
  };
}

/**
 * Infer logical hierarchy depth from chapter/section numbering patterns so flat
 * all-level-1 MinerU heading lists become genuine nested trees.
 *
 * @param {string} title
 * @param {boolean} hasParts
 * @param {boolean} [hasChapters]
 * @returns {number | null}
 */
function inferDepthFromNumbering(title, hasParts, hasChapters = false) {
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

  // Glued trailing section numbers like `Functions1.4` or `Limits and Derivatives2.1`.
  const gluedMatch = cleaned.match(GLUED_TRAILING_SECTION_RE);
  if (gluedMatch) {
    const segments = gluedMatch[2].split('.').filter(Boolean);
    return Math.min(6, chapterBase + segments.length - 1);
  }

  // Hyphenated top numbering like `2- Title` (Farassat NASA report).
  if (HYPHEN_TOP_NUMBER_RE.test(cleaned)) {
    return hasChapters ? Math.min(6, chapterBase + 1) : chapterBase;
  }

  if (ZH_SECTION_RE.test(cleaned)) return Math.min(6, chapterBase + 1);
  if (TOP_NUMBER_RE.test(cleaned)) {
    // When explicit `Chapter N` / `第X章` exist, `1. xxx` MUST stay deeper than chapter level!
    return hasChapters ? Math.min(6, chapterBase + 1) : chapterBase;
  }
  if (TOP_ZH_NUMBER_RE.test(cleaned)) {
    return hasChapters ? Math.min(6, chapterBase + 1) : chapterBase;
  }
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
 * Scan once before assigning depths. Includes the degenerate MinerU level
 * circuit breaker (>90% single level, or L1 < 2% while Chapter/第X章/N.1 sits at L2).
 *
 * @param {Array<{title: string; rawDepth: number | null}>} headings
 */
function detectHeadingGrammar(headings) {
  const rawDepths = new Set();
  /** @type {Map<number, number>} */
  const depthCounts = new Map();
  let totalWithDepth = 0;
  let chapterOrDottedAtL2Plus = 0;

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
    if (rawDepth !== null) {
      rawDepths.add(rawDepth);
      depthCounts.set(rawDepth, (depthCounts.get(rawDepth) ?? 0) + 1);
      totalWithDepth += 1;
    }
    const isPart = PART_RE.test(title);
    const isChapter = CHAPTER_RE.test(title);
    if (isPart) hasParts = true;
    if (isChapter) hasChapters = true;
    const integer = title.match(INTEGER_HEADING_RE);
    if (integer) lastInteger = integer[1];
    const dotted = title.match(DOTTED_NUMBER_RE);
    if (dotted && lastInteger && dotted[1].startsWith(lastInteger + '.')) hasDecimal = true;

    if (
      rawDepth !== null &&
      rawDepth >= 2 &&
      (isChapter || (dotted && /^\d+\.1(?:\s|$)/.test(title)))
    ) {
      chapterOrDottedAtL2Plus += 1;
    }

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
    } else if (roman || isChapter || dotted) {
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

  // Degenerate MinerU level circuit breaker (fixes Stewart {L1:13, L2:1247}, Goodfellow {L1:1, L2:391}, etc.)
  let maxDepthShare = 0;
  for (const count of depthCounts.values()) {
    const share = totalWithDepth > 0 ? count / totalWithDepth : 0;
    if (share > maxDepthShare) maxDepthShare = share;
  }
  const l1Share = totalWithDepth > 0 ? (depthCounts.get(1) ?? 0) / totalWithDepth : 0;
  const isDegenerateLevelDistribution =
    totalWithDepth >= 8 &&
    (
      maxDepthShare > 0.9 ||
      (maxDepthShare >= 0.88 && chapterOrDottedAtL2Plus >= 2) ||
      (l1Share < 0.02 && chapterOrDottedAtL2Plus >= 1)
    );

  return {
    hasParts,
    hasChapters,
    hasHierarchy: rawDepths.size > 1 && !isSingleRootFlatWrapper && !isDegenerateLevelDistribution,
    isDegenerateLevelDistribution,
    ieee: !hasChapters && !hasDecimal && romanRoots.size >= 2 && hasLetters,
    romanRoots,
    letterRunStarts,
  };
}

/**
 * Pure-JS 1D clustering on wrap-corrected single-line heading heights (`lineHeight`),
 * excluding cover page 0 when multi-page. Maps prominent visual height tiers to depths 1..3.
 *
 * @param {Array<{ lineHeight?: number | null; pageStart: number | null }>} items
 * @param {number} pageCount
 * @returns {{ clusterDepthByIndex: Map<number, number>; chapterThreshold: number | null }}
 */
function clusterLineHeights1D(items, pageCount) {
  /** @type {Array<{ idx: number; h: number }>} */
  const samples = [];
  for (let i = 0; i < items.length; i += 1) {
    const h = Number(items[i].lineHeight);
    if (!Number.isFinite(h) || h <= 0) continue;
    // Exclude cover page 0 on multi-page docs so giant cover title doesn't skew tier 1.
    if (pageCount > 3 && items[i].pageStart === 0) continue;
    samples.push({ idx: i, h });
  }
  if (samples.length < 4) {
    return { clusterDepthByIndex: new Map(), chapterThreshold: null };
  }

  // Sort ascending and detect natural relative jumps (>= 22% gap between adjacent sorted clusters).
  const sortedHeights = samples.map((s) => s.h).sort((a, b) => a - b);
  /** @type {Array<{ min: number; max: number; sum: number; count: number }>} */
  const clusters = [];
  for (const h of sortedHeights) {
    const last = clusters[clusters.length - 1];
    if (!last) {
      clusters.push({ min: h, max: h, sum: h, count: 1 });
      continue;
    }
    const mean = last.sum / last.count;
    if ((h - mean) / Math.max(1, mean) <= 0.22) {
      last.max = h;
      last.sum += h;
      last.count += 1;
    } else {
      clusters.push({ min: h, max: h, sum: h, count: 1 });
    }
  }

  // Keep clusters with >= 2 members (or single largest only if >= 1.5x next tier); sort descending by mean height.
  const significant = clusters
    .filter((c) => c.count >= 2)
    .sort((a, b) => (b.sum / b.count) - (a.sum / a.count));
  if (significant.length < 2) {
    return { clusterDepthByIndex: new Map(), chapterThreshold: null };
  }

  // Require meaningful visual separation (>= 25% between top tier and second tier).
  const topMean = significant[0].sum / significant[0].count;
  const secondMean = significant[1].sum / significant[1].count;
  if (topMean < secondMean * 1.25) {
    return { clusterDepthByIndex: new Map(), chapterThreshold: null };
  }

  const topTiers = significant.slice(0, 3);
  const chapterThreshold = (topMean + secondMean) / 2;
  /** @type {Map<number, number>} */
  const clusterDepthByIndex = new Map();

  for (let i = 0; i < items.length; i += 1) {
    const h = Number(items[i].lineHeight);
    if (!Number.isFinite(h) || h <= 0) continue;
    let bestTier = 0;
    let bestDist = Number.POSITIVE_INFINITY;
    for (let t = 0; t < topTiers.length; t += 1) {
      const mean = topTiers[t].sum / topTiers[t].count;
      const dist = Math.abs(h - mean);
      if (dist < bestDist) {
        bestDist = dist;
        bestTier = t;
      }
    }
    clusterDepthByIndex.set(i, bestTier + 1);
  }

  return { clusterDepthByIndex, chapterThreshold };
}

/**
 * Check if a 0-based page index lies inside any detected printed TOC page range.
 * @param {number | null} pageStart
 * @param {Array<{ startPage: number; endPage: number }> | null | undefined} tocPageRanges
 * @returns {boolean}
 */
function isInsideTocPageRanges(pageStart, tocPageRanges) {
  if (pageStart === null || !Array.isArray(tocPageRanges) || tocPageRanges.length === 0) return false;
  for (const range of tocPageRanges) {
    if (!range || typeof range !== 'object') continue;
    const start = toNonNegativeInt(range.startPage);
    const end = toNonNegativeInt(range.endPage);
    if (start !== null && end !== null && pageStart >= start && pageStart <= end) {
      return true;
    }
  }
  return false;
}

/**
 * Check if a heading bbox significantly overlaps (>= 40% of heading area) any table bbox on the same page.
 * @param {number | null} pageStart
 * @param {[number, number, number, number] | null | undefined} bbox
 * @param {Array<{ pageIndex: number; bbox: [number, number, number, number] }> | null | undefined} tableBboxes
 * @returns {boolean}
 */
function isOverlappingTableBbox(pageStart, bbox, tableBboxes) {
  if (pageStart === null || !Array.isArray(bbox) || bbox.length !== 4) return false;
  if (!Array.isArray(tableBboxes) || tableBboxes.length === 0) return false;
  const [hx0, hy0, hx1, hy1] = bbox;
  const hArea = Math.max(1, (hx1 - hx0) * (hy1 - hy0));
  for (const table of tableBboxes) {
    if (!table || table.pageIndex !== pageStart || !Array.isArray(table.bbox) || table.bbox.length !== 4) {
      continue;
    }
    const [tx0, ty0, tx1, ty1] = table.bbox;
    const ix0 = Math.max(hx0, tx0);
    const iy0 = Math.max(hy0, ty0);
    const ix1 = Math.min(hx1, tx1);
    const iy1 = Math.min(hy1, ty1);
    if (ix1 > ix0 && iy1 > iy0) {
      const overlapArea = (ix1 - ix0) * (iy1 - iy0);
      if (overlapArea / hArea >= 0.4) return true;
    }
  }
  return false;
}

/**
 * Extract denoised MinerU heading entries either from explicit `mineruHeadings`
 * or from chunk `sectionPath` transitions (or markdown `#` headings fallback).
 *
 * Applies all 6 Tier 3 deterministic fixes:
 * 1. Degenerate MinerU level circuit breaker
 * 2. 1D single-line-height visual clustering + `k.1` chapter-start backward pairing (1-3p)
 * 3. Full-path Stage 0 running-header/odd-even WIN=8 denoising + boilerplate/bullet filtering + per-chapter local tail nesting
 * 4. `tocPageRanges` and `tableBboxes`/numeric-table-row exclusion
 * 5. `hasChapters` sub-numbering lock, hyphenated `2- Title`, glued trailing `Functions1.4`
 * 6. `Appendixes` & `A144 INDEX` role coverage
 *
 * @param {{
 *   mineruHeadings?: Array<Record<string, any>> | null;
 *   chunks: Array<Record<string, any>>;
 *   tocPageRanges?: Array<{ startPage: number; endPage: number }> | null;
 *   tableBboxes?: Array<{ pageIndex: number; bbox: [number, number, number, number] }> | null;
 *   pageCount?: number;
 * }} input
 * @returns {{ entries: Array<{ title: string; depth: number; pageStart: number | null; chunkIndex: number | null }>; rawCount: number }}
 */
function extractDenoisedMineruHeadings({
  mineruHeadings,
  chunks,
  tocPageRanges = null,
  tableBboxes = null,
  pageCount = 0,
}) {
  /** @type {Array<{
   *   title: string;
   *   rawDepth: number | null;
   *   pageStart: number | null;
   *   chunkIndex: number | null;
   *   fromExplicitHeadings: boolean;
   *   bbox: [number, number, number, number] | null;
   *   lineHeight: number | null;
   * }>} */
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
      /** @type {[number, number, number, number] | null} */
      const bbox = Array.isArray(item.bbox) && item.bbox.length === 4
        ? [Number(item.bbox[0]), Number(item.bbox[1]), Number(item.bbox[2]), Number(item.bbox[3])]
        : null;
      let lineHeight = Number.isFinite(Number(item.lineHeight)) && Number(item.lineHeight) > 0
        ? Number(item.lineHeight)
        : null;
      if (lineHeight === null && bbox) {
        const bh = Number(bbox[3]) - Number(bbox[1]);
        if (Number.isFinite(bh) && bh > 0) lineHeight = bh;
      }
      raw.push({
        title,
        rawDepth: rawLevel !== null && rawLevel >= 1 ? Math.min(6, rawLevel) : null,
        pageStart,
        chunkIndex,
        fromExplicitHeadings: true,
        bbox,
        lineHeight,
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
          bbox: null,
          lineHeight: null,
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
            bbox: null,
            lineHeight: null,
          });
        }
      }
    }
  }

  if (raw.length === 0) {
    return { entries: [], rawCount: 0 };
  }

  for (const item of raw) {
    item.title = normalizeHeading(item.title);
  }

  // Stage 0: Apply repeated running-header / odd-even WIN=8 / watermark filtering to ALL headings
  // (removed the legacy `if (!item.fromExplicitHeadings) continue;` bypass!).
  const { kept: afterStage0 } = filterRunningHeadersAndWatermarks(raw);

  // Exclude noisy headings, candidates inside printed TOC page ranges, and headings overlapping table bboxes.
  const denoised = afterStage0.filter((item) => {
    if (isNoisyHeading(item.title)) return false;
    if (isInsideTocPageRanges(item.pageStart, tocPageRanges)) return false;
    if (isOverlappingTableBbox(item.pageStart, item.bbox, tableBboxes)) return false;
    return true;
  });

  if (denoised.length === 0) {
    return { entries: [], rawCount: raw.length };
  }

  const grammar = detectHeadingGrammar(denoised);
  const chapterBase = grammar.hasParts ? 2 : 1;

  // Tier 3 Fix 2a: 1D single-line-height visual clustering when MinerU hierarchy is flat or degenerate.
  const visualClusters = !grammar.hasHierarchy
    ? clusterLineHeights1D(denoised, pageCount)
    : { clusterDepthByIndex: new Map(), chapterThreshold: null };

  // Tier 3 Fix 2b: `k.1` chapter-start backward pairing (1..3 pages before `k.1`).
  /** @type {Set<number>} */
  const pairedChapterIndices = new Set();
  if (!grammar.hasHierarchy) {
    for (let i = 0; i < denoised.length; i += 1) {
      const m = denoised[i].title.match(/^(\d{1,2})\.1(?:\s|$|[\u3400-\u9fff])/);
      if (!m || denoised[i].pageStart === null) continue;
      const kNum = Number(m[1]);
      const secPage = denoised[i].pageStart;
      // Search backward within 1..3 pages for an unnumbered or chapter-k large heading.
      for (let back = i - 1; back >= Math.max(0, i - 6); back -= 1) {
        const cand = denoised[back];
        if (cand.pageStart === null) continue;
        const pageDist = secPage - cand.pageStart;
        if (pageDist < 0 || pageDist > 3) break;
        if (DOTTED_NUMBER_RE.test(cand.title) || GLUED_TRAILING_SECTION_RE.test(cand.title)) continue;
        const candChapNum = extractChapterOrdinal(cand.title);
        if (candChapNum !== null && candChapNum !== kNum) continue;
        const isLargeVisual =
          visualClusters.chapterThreshold !== null &&
          cand.lineHeight !== null &&
          cand.lineHeight >= visualClusters.chapterThreshold;
        const isMatchingNumOrUnnumbered =
          candChapNum === kNum ||
          (!TOP_NUMBER_RE.test(cand.title) && !EXAMPLE_HEADING_RE.test(cand.title));
        if (isLargeVisual || (candChapNum === kNum) || (isMatchingNumOrUnnumbered && back === i - 1 && pageDist >= 1)) {
          pairedChapterIndices.add(back);
          break;
        }
      }
    }
  }

  // Precompute whether a real body chapter appears AFTER index `i` (for per-chapter local Bibliography/Exercises nesting).
  /** @type {boolean[]} */
  const hasLaterChapter = new Array(denoised.length).fill(false);
  let seenChapterAfter = false;
  for (let i = denoised.length - 1; i >= 0; i -= 1) {
    hasLaterChapter[i] = seenChapterAfter;
    const t = denoised[i].title;
    const visualDepth = visualClusters.clusterDepthByIndex.get(i);
    if (
      CHAPTER_RE.test(t) ||
      PART_RE.test(t) ||
      pairedChapterIndices.has(i) ||
      (!grammar.hasChapters && visualDepth === 1 && !LOCAL_CHAPTER_TAIL_RE.test(t) && classifySectionRole(t) === 'body')
    ) {
      seenChapterAfter = true;
    }
  }

  /** @type {Array<{ title: string; depth: number; pageStart: number | null; chunkIndex: number | null }>} */
  const entries = [];
  let prevDepth = 1;
  let sectionDepth = 1;
  let inChineseList = false;
  let inRomanSection = false;
  let lastPage = 0;

  // Valid PDF outlines bypass this path. Prefer explicit nesting (unless degenerate),
  // then document grammar, visual line-height clustering, local context, and conservative inference.
  for (const [i, item] of denoised.entries()) {
    const { title, rawDepth } = item;
    const example = EXAMPLE_HEADING_RE.test(title);
    const parenSubItem = PAREN_INTEGER_RE.test(title) || /^(?:[a-z][)）]|[（(][a-z][)）])/.test(title);
    const letter = /^[A-Z]\.(?!\d)/.test(title);
    const letterRunStart = grammar.letterRunStarts.get(i);
    const romanRoot = grammar.romanRoots.has(i) && letterRunStart === undefined;
    const inferred = inferDepthFromNumbering(title, grammar.hasParts, grammar.hasChapters);
    const visualClusterDepth = visualClusters.clusterDepthByIndex.get(i) ?? null;
    const isLocalChapterTail = LOCAL_CHAPTER_TAIL_RE.test(title) && hasLaterChapter[i] && entries.length > 0;

    if (romanRoot || CHAPTER_RE.test(title) || PART_RE.test(title) || DOTTED_NUMBER_RE.test(title) ||
        GLUED_TRAILING_SECTION_RE.test(title) || APPENDIX_PREFIX_RE.test(title) ||
        APPENDIX_ZH_PREFIX_RE.test(title) || ZH_SECTION_RE.test(title) || NAMED_TOP_HEADING_RE.test(title)) {
      inRomanSection = romanRoot;
      inChineseList = false;
    }
    // A local A. under II. is still a subsection in a mixed document, but
    // extending that hierarchy to 1. needs full document-level evidence.
    if (!grammar.ieee && INTEGER_HEADING_RE.test(title)) inRomanSection = false;
    if (!grammar.hasChapters && (TOP_ZH_NUMBER_RE.test(title) || ZH_PAREN_RE.test(title))) {
      inChineseList = true;
    }

    let depth;
    if (isLocalChapterTail) {
      // Nest per-chapter Bibliography/References/Exercises cleanly under the current chapter.
      depth = chapterBase + 1;
    } else if (pairedChapterIndices.has(i)) {
      depth = chapterBase;
    } else if (grammar.hasHierarchy && rawDepth !== null) {
      depth = rawDepth;
    } else if (romanRoot) {
      depth = chapterBase;
    } else if (grammar.hasChapters && (INTEGER_HEADING_RE.test(title) || TOP_NUMBER_RE.test(title)) && !CHAPTER_RE.test(title) && !PART_RE.test(title)) {
      // In chaptered books (e.g. 程不时), `1. xxx` / `2. xxx` MUST stay deeper than chapter level.
      depth = Math.max(chapterBase + 1, Math.min(sectionDepth + 1, chapterBase + 2));
    } else if (grammar.hasChapters && PAREN_INTEGER_RE.test(title)) {
      depth = Math.max(chapterBase + 2, sectionDepth + 1);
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
    } else if (inferred !== null) {
      depth = inferred;
    } else if (visualClusterDepth !== null) {
      depth = Math.min(6, (grammar.hasParts ? 1 : 0) + visualClusterDepth);
    } else {
      depth = rawDepth ?? prevDepth;
    }

    if (entries.length === 0) {
      depth = 1;
    } else if (depth > prevDepth + 1) {
      depth = prevDepth + 1;
    }
    depth = Math.max(1, Math.min(6, depth));
    prevDepth = depth;
    if (!example && !parenSubItem && !isLocalChapterTail) sectionDepth = depth;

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

// ===========================================================================
// Tier 4 Helper Protocol (Optional Low-Cost LLM TOC Arbiter)
// ===========================================================================

/**
 * Format candidate headings into compact `idx|p|h|f|title` lines for Tier 4 LLM arbitration.
 *
 * @param {Array<{ title?: string; pageIndex?: number | null; pageStart?: number | null; pageNumber?: number | null; lineHeight?: number | null; fontSize?: number | null }>} candidates
 * @param {number} [startIndexOffset]
 * @returns {string}
 */
function formatCompactTitleList(candidates, startIndexOffset = 0) {
  if (!Array.isArray(candidates) || candidates.length === 0) return '';
  const lines = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const item = candidates[i] || {};
    const idx = startIndexOffset + i;
    const pageIdx = resolveItemPageIndex(item);
    const p = pageIdx !== null ? pageIdx + 1 : 0;
    const h = Number.isFinite(Number(item.lineHeight)) && Number(item.lineHeight) > 0
      ? Math.round(Number(item.lineHeight))
      : 0;
    const f = Number.isFinite(Number(item.fontSize)) && Number(item.fontSize) > 0
      ? Number(Number(item.fontSize).toFixed(1))
      : 0;
    const title = cleanText(item.title).replace(/\|/g, '/').slice(0, 140);
    lines.push(`${idx}|${p}|${h}|${f}|${title}`);
  }
  return lines.join('\n');
}

/**
 * Split large candidate title lists (> 150 items) into overlapping sliding windows
 * (~120 titles per window, 15-20 overlap) using MinerU-Popo density-anchor boundary selection.
 *
 * @param {Array<Record<string, any>>} candidates
 * @param {{ threshold?: number; windowSize?: number; overlap?: number }} [options]
 */
function chunkTitlesForTier4Arbitration(candidates, options = {}) {
  const list = Array.isArray(candidates) ? candidates : [];
  const threshold = Math.max(20, toNonNegativeInt(options?.threshold) ?? 150);
  const windowSize = Math.max(20, toNonNegativeInt(options?.windowSize) ?? 120);
  const overlap = Math.max(5, Math.min(Math.floor(windowSize / 3), toNonNegativeInt(options?.overlap) ?? 18));

  if (list.length === 0) {
    return { chunked: false, windows: [] };
  }
  if (list.length <= threshold) {
    return {
      chunked: false,
      windows: [
        {
          windowIndex: 0,
          startIdx: 0,
          endIdx: list.length - 1,
          overlapStartIdx: null,
          overlapEndIdx: null,
          items: list,
          compactText: formatCompactTitleList(list, 0),
        },
      ],
    };
  }

  /** @type {Array<{ windowIndex: number; startIdx: number; endIdx: number; overlapStartIdx: number | null; overlapEndIdx: number | null; items: Array<Record<string, any>>; compactText: string }>} */
  const windows = [];
  let start = 0;
  let windowIndex = 0;

  while (start < list.length) {
    let end = Math.min(list.length - 1, start + windowSize - 1);
    if (end < list.length - 1) {
      // Prefer ending near a major chapter/part transition anchor within ±8 items of target end.
      const searchLo = Math.max(start + overlap + 4, end - 8);
      const searchHi = Math.min(list.length - 1, end + 8);
      for (let probe = searchHi; probe >= searchLo; probe -= 1) {
        const t = cleanText(list[probe]?.title);
        if (CHAPTER_RE.test(t) || PART_RE.test(t)) {
          end = Math.max(start + overlap + 1, probe - 1);
          break;
        }
      }
    }

    const prevWindow = windows[windows.length - 1] ?? null;
    const overlapStartIdx = prevWindow ? start : null;
    const overlapEndIdx = prevWindow ? Math.min(prevWindow.endIdx, end) : null;
    const slice = list.slice(start, end + 1);
    windows.push({
      windowIndex,
      startIdx: start,
      endIdx: end,
      overlapStartIdx,
      overlapEndIdx,
      items: slice,
      compactText: formatCompactTitleList(slice, start),
    });

    if (end >= list.length - 1) break;
    const nextStart = Math.max(start + 1, end - overlap + 1);
    start = nextStart;
    windowIndex += 1;
  }

  return { chunked: windows.length > 1, windows };
}

/**
 * Merge overlapping Tier 4 window outputs using MinerU-Popo cross-window average
 * level offset synchronization (`ΔL`), strictly validating candidate indices and
 * preserving original candidate titles (zero LLM text hallucination/injection).
 *
 * @param {Array<Array<{ idx: number; level: number; keep?: boolean }>>} windowOutputs
 * @param {Array<Record<string, any>>} candidates
 * @returns {{
 *   entries: Array<{ idx: number; title: string; depth: number; pageStart: number | null }>;
 *   windowDeltas: number[];
 *   rejectedInvalidIndices: number;
 * }}
 */
function mergeTier4WindowResults(windowOutputs, candidates) {
  const list = Array.isArray(candidates) ? candidates : [];
  /** @type {Map<number, number>} */
  const mergedDepthByIdx = new Map();
  /** @type {number[]} */
  const windowDeltas = [];
  let rejectedInvalidIndices = 0;

  for (let w = 0; w < (Array.isArray(windowOutputs) ? windowOutputs.length : 0); w += 1) {
    const rawItems = Array.isArray(windowOutputs[w]) ? windowOutputs[w] : [];
    /** @type {Array<{ idx: number; level: number }>} */
    const valid = [];
    for (const item of rawItems) {
      if (!item || typeof item !== 'object') continue;
      if (item.keep === false) continue;
      const idx = toNonNegativeInt(item.idx);
      const lvl = toNonNegativeInt(item.level);
      if (idx === null || idx < 0 || idx >= list.length || lvl === null || lvl < 1 || lvl > 6) {
        rejectedInvalidIndices += 1;
        continue;
      }
      valid.push({ idx, level: lvl });
    }

    // Compute ΔL across indices already assigned by previous window(s).
    let deltaL = 0;
    if (w > 0) {
      const diffs = [];
      for (const item of valid) {
        const prevLevel = mergedDepthByIdx.get(item.idx);
        if (prevLevel !== undefined) {
          diffs.push(prevLevel - item.level);
        }
      }
      if (diffs.length > 0) {
        const mean = diffs.reduce((acc, d) => acc + d, 0) / diffs.length;
        deltaL = Math.round(mean);
      }
    }
    windowDeltas.push(deltaL);

    for (const item of valid) {
      if (mergedDepthByIdx.has(item.idx)) continue;
      const syncedLevel = Math.max(1, Math.min(6, item.level + deltaL));
      mergedDepthByIdx.set(item.idx, syncedLevel);
    }
  }

  const sortedIndices = [...mergedDepthByIdx.keys()].sort((a, b) => a - b);
  const entries = sortedIndices.map((idx) => ({
    idx,
    title: normalizeHeading(list[idx]?.title),
    depth: /** @type {number} */ (mergedDepthByIdx.get(idx)),
    pageStart: resolveItemPageIndex(list[idx]),
  }));

  return { entries, windowDeltas, rejectedInvalidIndices };
}

/**
 * PageIndex `verify_toc` deterministic verification gate for Tier 4 arbitrated entries.
 * Ensures strict index validity, original title fidelity, monotonic pages (<= 10% inversions),
 * and minimum verification rate (>= 0.80).
 *
 * @param {Array<{ idx: number; title?: string; depth: number; pageStart?: number | null }>} arbitratedEntries
 * @param {Array<Record<string, any>>} candidates
 * @param {number | null} [pageCount]
 */
function verifyTier4TocEntries(arbitratedEntries, candidates, pageCount = null) {
  const list = Array.isArray(candidates) ? candidates : [];
  const raw = Array.isArray(arbitratedEntries) ? arbitratedEntries : [];
  const safePageCount = toNonNegativeInt(pageCount) ?? 0;

  if (raw.length === 0) {
    return {
      ok: false,
      entries: [],
      verificationRate: 0,
      rejectedCount: 0,
      reason: 'empty_arbitrated_entries',
    };
  }

  /** @type {Array<{ idx: number; title: string; depth: number; pageStart: number }>} */
  const verified = [];
  let rejectedCount = 0;

  for (const item of raw) {
    const idx = toNonNegativeInt(item?.idx);
    if (idx === null || idx < 0 || idx >= list.length) {
      rejectedCount += 1;
      continue;
    }
    const source = list[idx];
    const sourceTitle = normalizeHeading(source?.title);
    if (!sourceTitle || !isMeaningfulTitle(sourceTitle)) {
      rejectedCount += 1;
      continue;
    }
    const pageStart = resolveItemPageIndex(source);
    if (pageStart === null || (safePageCount > 0 && pageStart >= safePageCount)) {
      rejectedCount += 1;
      continue;
    }
    verified.push({
      idx,
      title: sourceTitle,
      depth: Math.max(1, Math.min(6, toNonNegativeInt(item?.depth) ?? 1)),
      pageStart,
    });
  }

  const verificationRate = Number((verified.length / raw.length).toFixed(4));
  let inversions = 0;
  for (let i = 1; i < verified.length; i += 1) {
    if (verified[i].pageStart < verified[i - 1].pageStart) inversions += 1;
  }
  const inversionRate = verified.length > 1 ? inversions / (verified.length - 1) : 0;

  const ok = verified.length >= 2 && verificationRate >= 0.8 && inversionRate <= 0.1;
  return {
    ok,
    entries: verified,
    verificationRate,
    inversionRate: Number(inversionRate.toFixed(4)),
    rejectedCount,
    reason: ok
      ? null
      : (verified.length < 2
        ? 'too_few_verified_entries'
        : verificationRate < 0.8
          ? 'low_verification_rate'
          : 'excessive_page_inversions'),
  };
}

// ===========================================================================
// Tier 5: Deterministic `subRole` Classification (Zero DB Schema Migration)
// ===========================================================================

const SUBROLE_COVER_COPYRIGHT_RE = /^(?:title\s*page|half\s*title|cover|copyright|imprint|colophon|dedication|epigraph|about\s+the\s+authors?|contributors|declaration|statement\s+of\s+originality|isbn|library\s+of\s+congress|printed\s+in|封面|扉页|版权页|版权声明|出版说明|作者简介|独创性声明|授权声明)\b/i;
const SUBROLE_MARKETING_FRONT_RE = /\b(?:webassign|mastering\w*|wileyplus|mcgraw[-\s]?hill\s+connect|cengage|mindtap|pearson\s+mylab|digital\s+resources?|supplements?|ancillar(?:y|ies)|features?\s+of\s+this\s+edition|new\s+to\s+this\s+edition|about\s+this\s+book|enhanced\s+edition|student\s+resources?|instructor\s+resources?|companion\s+website)\b|配套资源|教学资源|数字资源|广告|出版推介/i;
const SUBROLE_FORMULA_SHEET_RE = /^(?:reference\s+pages?|formula\s+sheet|formulas?|table\s+of\s+(?:integrals|derivatives|transforms|laplace)|algebra|geometry|trigonometry|differentiation\s+rules|integration\s+table|nomenclature|notation|list\s+of\s+(?:symbols|notations|abbreviations|acronyms)|glossary|常用公式|公式速查|数学公式|符号表|主要符号表|符号说明|缩略语表|缩略词表)\b/i;
const SUBROLE_PREFACE_ABSTRACT_RE = /^(?:preface|foreword|prologue|abstract|executive\s+summary|acknowledg(?:e)?ments?|to\s+the\s+(?:student|instructor|reader)|editorial\s+note|about\s+this\s+(?:edition|guide|handbook)|前言|序言|序|自序|译者序|编者按|导读|摘要|中文摘要|英文摘要|内容提要|致谢|鸣谢)\b/i;
const SUBROLE_TOC_ECHO_RE = /^(?:table\s+of\s+contents|brief\s+contents|detailed\s+contents|contents\s+in\s+brief|contents|list\s+of\s+(?:figures|tables|illustrations|plates|boxes|examples)|outline|目录|目\s*录|简明目录|详细目录|总目录|图目录|表目录|插图清单|附表清单)\b/i;
const SUBROLE_EXERCISES_RE = /^(?:exercises?|problems?|review\s+exercises?|practice\s+problems?|chapter\s+review|concept\s+check|true[-–—\s]?false\s+quiz|problems?\s+plus|answers?\s+to\s+(?:odd|selected|even)?[-\s]*(?:numbered\s+)?(?:exercises?|problems?)|solutions?|selected\s+answers|homework|self[- ]?test|习题|练习题|思考题|思考与练习|复习题|本章习题|参考答案|习题答案|习题解答)\b/i;

/**
 * Tier 5: Deterministically compute fine-grained `subRole` from existing node & document
 * context fields with zero DB schema migration (100% compatible with pre-v0.11 databases).
 *
 * @param {{
 *   role?: string | null;
 *   title?: string | null;
 *   sectionPath?: string[] | string | null;
 *   pageStart?: number | null;
 *   pageEnd?: number | null;
 *   chunkCount?: number | null;
 *   tokenEstimate?: number | null;
 * }} node
 * @param {{
 *   firstBodyPage?: number | null;
 *   pageCount?: number | null;
 *   tocPageRanges?: Array<{ startPage: number; endPage: number }> | null;
 * } | null} [context]
 * @returns {'cover_copyright' | 'marketing_front' | 'formula_sheet' | 'preface_abstract' | 'toc_echo' | 'exercises' | 'standard_body'}
 */
function classifySectionSubRole(node, context = null) {
  if (!node || typeof node !== 'object') return 'standard_body';
  const title = normalizeHeading(node.title);
  const pathSegments = parseSectionPath(node.sectionPath);
  const leafOrTitle = title || pathSegments[pathSegments.length - 1] || '';
  const role = cleanText(node.role) || classifySectionRole(leafOrTitle, node.pageStart ?? null, context?.pageCount ?? null);
  const pageStart = toNonNegativeInt(node.pageStart);
  const firstBodyPage = toNonNegativeInt(context?.firstBodyPage);
  const pageCount = toNonNegativeInt(context?.pageCount);

  if (SUBROLE_TOC_ECHO_RE.test(leafOrTitle) || isInsideTocPageRanges(pageStart, context?.tocPageRanges)) {
    return 'toc_echo';
  }
  if (SUBROLE_MARKETING_FRONT_RE.test(leafOrTitle)) {
    return 'marketing_front';
  }
  if (SUBROLE_FORMULA_SHEET_RE.test(leafOrTitle)) {
    return 'formula_sheet';
  }
  if (SUBROLE_EXERCISES_RE.test(leafOrTitle)) {
    return 'exercises';
  }
  if (SUBROLE_COVER_COPYRIGHT_RE.test(leafOrTitle)) {
    return 'cover_copyright';
  }
  if (SUBROLE_PREFACE_ABSTRACT_RE.test(leafOrTitle)) {
    return 'preface_abstract';
  }

  // Front-matter positional fallback for untitled/publisher front pages before first real body chapter.
  if (role === 'front_matter') {
    if (pageStart !== null && pageStart <= 2 && (pageCount === null || pageCount >= 20)) {
      return 'cover_copyright';
    }
    return 'preface_abstract';
  }

  if (
    firstBodyPage !== null &&
    pageStart !== null &&
    pageStart < firstBodyPage &&
    pageStart <= 2 &&
    (toNonNegativeInt(node.tokenEstimate) ?? 0) < 600
  ) {
    return 'cover_copyright';
  }

  return 'standard_body';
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
 * Build a deterministic, navigable hierarchical outline tree for any document
 * using the Five-Tier Hybrid Cascade engine:
 * - Stage 0: running header/footer (WIN=8 odd/even), watermark denoising
 * - Tier 1: PDF native outline trust gate (`FULL / SKELETON / IGNORE`)
 * - Tier 2: Pre-parsed printed TOC (`printedToc`) with strict verification & quality arbitration
 * - Tier 3: Denoised MinerU/layout heading tree (degenerate level circuit breaker, 1D lineHeight
 *           clustering, k.1 chapter pairing, TOC/table exclusion, grammar/role fixes)
 * - Tier 5: Synthetic 12-page segment fallback + deterministic `subRole` classification
 *
 * Oversized leaves (> `maxLeafPages` or > `maxLeafTokens`) are recursively subdivided.
 *
 * @param {{
 *   pdfOutline?: Array<Record<string, any>> | null;
 *   printedToc?: Array<Record<string, any>> | {
 *     entries?: Array<Record<string, any>>;
 *     tocPageRanges?: Array<{ startPage: number; endPage: number }>;
 *     verificationRate?: number | null;
 *     chapterContinuity?: number | null;
 *     maxGapRatio?: number | null;
 *     pageOffset?: number | null;
 *   } | null;
 *   tocPageRanges?: Array<{ startPage: number; endPage: number }> | null;
 *   mineruHeadings?: Array<Record<string, any>> | null;
 *   tableBboxes?: Array<{ pageIndex: number; bbox: [number, number, number, number] }> | null;
 *   chunks?: Array<Record<string, any>> | null;
 *   pageCount?: number | null;
 *   itemType?: string | null;
 *   docType?: string | null;
 *   isbn?: string | null;
 *   publisher?: string | null;
 *   institution?: string | null;
 *   reportNumber?: string | null;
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

  // Normalize printedToc + tocPageRanges pure JSON inputs.
  const rawPrintedTocObj =
    input?.printedToc && !Array.isArray(input.printedToc) && typeof input.printedToc === 'object'
      ? input.printedToc
      : null;
  const rawPrintedTocEntries = Array.isArray(input?.printedToc)
    ? input.printedToc
    : (Array.isArray(rawPrintedTocObj?.entries) ? rawPrintedTocObj.entries : []);
  const effectiveTocPageRanges = Array.isArray(input?.tocPageRanges) && input.tocPageRanges.length > 0
    ? input.tocPageRanges
    : (Array.isArray(rawPrintedTocObj?.tocPageRanges) ? rawPrintedTocObj.tocPageRanges : []);

  const normalizedPrintedTocEntries = rawPrintedTocEntries
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const title = normalizeHeading(item.title ?? item.text);
      if (!title) return null;
      const depth = Math.max(1, Math.min(6, toNonNegativeInt(item.depth ?? item.level) ?? 1));
      const pageStart = resolveItemPageIndex(item);
      if (pageStart === null) return null;
      return {
        title,
        depth,
        pageStart,
        verified: item.verified === true,
      };
    })
    .filter((item) => item !== null);

  // Infer resolved pageCount across explicit pageCount, chunks, pdfOutline, printedToc, and mineruHeadings.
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
  for (const item of normalizedPrintedTocEntries) {
    if (item.pageStart + 1 > resolvedPageCount) {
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
  /** @type {'tier1_pdf_outline_full' | 'tier1_pdf_outline_skeleton' | 'tier2_printed_toc' | 'tier3_layout_headings' | 'tier5_synthetic'} */
  let structureTier = 'tier5_synthetic';
  /** @type {TreeNodeInternal[]} */
  let roots = [];

  // Tier 1: Evaluate PDF native outline trust (`FULL / SKELETON / IGNORE`).
  const pdfTrust = flatPdfOutline.length > 0
    ? evaluatePdfOutlineTrust(input?.pdfOutline, resolvedPageCount)
    : null;
  const pdfScored = flatPdfOutline.length > 0
    ? scoreAndSanitizeEntries(flatPdfOutline, resolvedPageCount, {
      totalRawEntries: flatPdfOutline.length,
    })
    : null;

  if (
    pdfTrust &&
    pdfTrust.trust === 'FULL' &&
    pdfScored &&
    pdfScored.meaningfulCount >= 2 &&
    pdfScored.confidence >= PDF_OUTLINE_MIN_CONFIDENCE
  ) {
    structureSource = 'pdf_outline';
    structureConfidence = pdfScored.confidence;
    structureTier = 'tier1_pdf_outline_full';
    roots = buildNestedTree(pdfScored.monotonicEntries, resolvedPageCount);
  }

  // Prepare Tier 2 (`printedToc`) and Tier 3 (`mineruHeadings` / chunk paths) when needed
  // (either Tier 1 was absent/`IGNORE`, or Tier 1 was `SKELETON` needing subsection grafting).
  let tier2Candidate = null;
  let tier3Candidate = null;

  if (roots.length === 0) {
    // Tier 2: Printed TOC candidate
    if (normalizedPrintedTocEntries.length >= 3) {
      const explicitRate = typeof rawPrintedTocObj?.verificationRate === 'number'
        ? rawPrintedTocObj.verificationRate
        : (normalizedPrintedTocEntries.some((e) => e.verified)
          ? normalizedPrintedTocEntries.filter((e) => e.verified).length / normalizedPrintedTocEntries.length
          : 0);
      const t2Score = scoreOutlineCandidate(normalizedPrintedTocEntries, resolvedPageCount, {
        verificationRate: explicitRate,
      });
      const effectiveContinuity = typeof rawPrintedTocObj?.chapterContinuity === 'number'
        ? Math.min(t2Score.chapterContinuity, rawPrintedTocObj.chapterContinuity)
        : t2Score.chapterContinuity;
      const effectiveMaxGap = typeof rawPrintedTocObj?.maxGapRatio === 'number'
        ? Math.max(t2Score.maxGapRatio, rawPrintedTocObj.maxGapRatio)
        : t2Score.maxGapRatio;
      const eligible =
        t2Score.meaningfulCount >= 3 &&
        explicitRate >= 0.8 &&
        effectiveContinuity >= 0.75 &&
        effectiveMaxGap <= 0.45;
      tier2Candidate = {
        ...t2Score,
        verificationRate: explicitRate,
        chapterContinuity: effectiveContinuity,
        maxGapRatio: effectiveMaxGap,
        eligible,
      };
    }

    // Tier 3: Denoised MinerU/layout heading tree
    const { entries: mineruEntries, rawCount } = extractDenoisedMineruHeadings({
      mineruHeadings: input?.mineruHeadings,
      chunks: normalizedChunks,
      tocPageRanges: effectiveTocPageRanges,
      tableBboxes: input?.tableBboxes ?? null,
      pageCount: resolvedPageCount,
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
        const t3Quality = scoreOutlineCandidate(mineruScored.monotonicEntries, resolvedPageCount);
        tier3Candidate = {
          ...t3Quality,
          confidence: Math.max(MINERU_HEADING_MIN_CONFIDENCE, mineruScored.confidence),
          eligible: true,
        };
      }
    }

    // Tier 1 SKELETON: lock top-level chapter bounds and graft Tier 2/3 subsections inside each chapter.
    if (
      pdfTrust &&
      pdfTrust.trust === 'SKELETON' &&
      pdfScored &&
      pdfScored.meaningfulCount >= 2 &&
      pdfScored.confidence >= PDF_OUTLINE_MIN_CONFIDENCE
    ) {
      const graftSource =
        (tier2Candidate?.eligible && (!tier3Candidate || tier2Candidate.qualityScore >= tier3Candidate.qualityScore))
          ? tier2Candidate.monotonicEntries
          : (tier3Candidate?.monotonicEntries ?? []);
      const grafted = graftSkeletonSubsections(pdfScored.monotonicEntries, graftSource, resolvedPageCount);
      structureSource = 'pdf_outline';
      structureConfidence = pdfScored.confidence;
      structureTier = 'tier1_pdf_outline_skeleton';
      roots = buildNestedTree(grafted, resolvedPageCount);
    }
  }

  // Arbitrate Tier 2 (`printedToc`) vs Tier 3 (`mineruHeadings`) by unified quality score.
  if (roots.length === 0) {
    const t2Wins = Boolean(
      tier2Candidate?.eligible &&
      (
        !tier3Candidate ||
        tier2Candidate.qualityScore > tier3Candidate.qualityScore ||
        (tier2Candidate.qualityScore === tier3Candidate.qualityScore && (tier2Candidate.verificationRate ?? 0) >= 0.9)
      ),
    );

    if (t2Wins && tier2Candidate) {
      structureSource = 'mineru_headings';
      structureConfidence = Math.max(MINERU_HEADING_MIN_CONFIDENCE, tier2Candidate.qualityScore);
      structureTier = 'tier2_printed_toc';
      roots = buildNestedTree(tier2Candidate.monotonicEntries, resolvedPageCount);
    } else if (tier3Candidate) {
      // Preserve minimal 2-entry legitimate PDF outline fixtures when Tier 3 has no richer outline (< 3 entries).
      if (
        pdfTrust?.rejectionReason === 'too_few_entries' &&
        pdfScored &&
        pdfScored.meaningfulCount === 2 &&
        pdfScored.confidence >= PDF_OUTLINE_MIN_CONFIDENCE &&
        tier3Candidate.meaningfulCount < 3
      ) {
        structureSource = 'pdf_outline';
        structureConfidence = pdfScored.confidence;
        structureTier = 'tier1_pdf_outline_skeleton';
        roots = buildNestedTree(pdfScored.monotonicEntries, resolvedPageCount);
      } else {
        structureSource = 'mineru_headings';
        structureConfidence = tier3Candidate.confidence;
        structureTier = 'tier3_layout_headings';
        roots = buildNestedTree(tier3Candidate.monotonicEntries, resolvedPageCount);
      }
    } else if (
      pdfTrust?.rejectionReason === 'too_few_entries' &&
      pdfScored &&
      pdfScored.meaningfulCount === 2 &&
      pdfScored.confidence >= PDF_OUTLINE_MIN_CONFIDENCE
    ) {
      // Backward compatibility for minimal 2-chapter PDF outline fixtures with no MinerU headings.
      structureSource = 'pdf_outline';
      structureConfidence = pdfScored.confidence;
      structureTier = 'tier1_pdf_outline_skeleton';
      roots = buildNestedTree(pdfScored.monotonicEntries, resolvedPageCount);
    }
  }

  // Tier 5: Synthetic 12-page segment fallback
  if (roots.length === 0) {
    structureSource = 'synthetic';
    structureTier = 'tier5_synthetic';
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
  const topChapterCount = nodes.filter(
    (node) => node.depth === 1 && (CHAPTER_RE.test(node.title) || PART_RE.test(node.title) || node.role === 'body'),
  ).length;
  const flags = evaluateLongDocumentFlags({
    pageCount: resolvedPageCount,
    totalChunkCount: normalizedChunks.length,
    itemType: input?.itemType,
    docType: input?.docType,
    longDocOverride: input?.longDocOverride,
    title: input?.title,
    isbn: input?.isbn,
    publisher: input?.publisher,
    institution: input?.institution,
    reportNumber: input?.reportNumber,
    chapterCount: topChapterCount,
  });

  return {
    structureSource,
    structureConfidence,
    structureTier,
    docType: flags.docType,
    pageCount: resolvedPageCount,
    headingCount: nodes.length,
    totalChunkCount: normalizedChunks.length,
    isLongDocument: flags.isLongDocument,
    outlinePreferred: flags.outlinePreferred,
    nodes,
    chunkNodeMap,
    outlineDiagnostics: {
      pdfOutlineTrust: pdfTrust?.trust ?? null,
      pdfOutlineRejectionReason: pdfTrust?.rejectionReason ?? null,
      winningTier: structureTier,
      tier2QualityScore: tier2Candidate?.qualityScore ?? null,
      tier2Eligible: tier2Candidate?.eligible ?? false,
      tier3QualityScore: tier3Candidate?.qualityScore ?? null,
      tocPageRanges: effectiveTocPageRanges,
    },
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
  MAX_OUTLINE_NODES,
  MINERU_HEADING_MIN_CONFIDENCE,
  NODE_ROLES,
  NODE_SUB_ROLES,
  OUTLINE_PREFERRED_PAGE_THRESHOLD,
  PDF_OUTLINE_MIN_CONFIDENCE,
  SYNTHETIC_SEGMENT_PAGES,
  buildDocumentOutlineTree,
  chunkTitlesForTier4Arbitration,
  classifySectionRole,
  classifySectionSubRole,
  estimateOutlineTokens,
  evaluateLongDocumentFlags,
  evaluatePdfOutlineTrust,
  extractPrintedPageNumber,
  filterRunningHeadersAndWatermarks,
  formatCompactTitleList,
  inferDocTypeFromEvidence,
  mergeTier4WindowResults,
  normalizeDocType,
  scoreOutlineCandidate,
  verifyTier4TocEntries,
};
