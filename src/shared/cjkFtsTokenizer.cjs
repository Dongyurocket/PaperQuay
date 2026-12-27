'use strict';

/**
 * Pure-JS `app_bigram_edge` CJK FTS5 tokenizer, body/section normalizers, and
 * deterministic regex cross-reference extractors.
 *
 * Shared across Electron main, WAL Worker, Renderer (via Vite CJS->ESM transform),
 * and standalone MCP server. Intentionally has ZERO external imports.
 */

const CJK_FTS_NORM_VERSION = 'v3-dual-bigram-edge-1';
const XREF_KINDS = Object.freeze(['equation', 'table', 'figure', 'section']);

// Unified Ideographs, CJK Extension A, CJK Compatibility Ideographs, and Extensions B-G.
const CJK_IDEOGRAPH_CLASS = '\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff\\u{20000}-\\u{2fa1f}';
const CJK_IDEOGRAPH_RUN_RE = new RegExp(`[${CJK_IDEOGRAPH_CLASS}]+`, 'gu');
const CJK_ONLY_IDEOGRAPH_RE = new RegExp(`^[${CJK_IDEOGRAPH_CLASS}]+$`, 'u');

/** @type {Record<string, string>} */
const LIGATURE_MAP = Object.freeze({
  'ﬁ': 'fi',
  'ﬂ': 'fl',
  'ﬀ': 'ff',
  'ﬃ': 'ffi',
  'ﬄ': 'ffl',
  'ﬅ': 'st',
  'ﬆ': 'st',
});

const METADATA_HEADER_RE = /^[ \t]*\[Paper:[^\r\n]*\][ \t]*(?:\r?\n|$)/;
const HEADER_SECTION_RE = /^[ \t]*\[[^\r\n]*?\bSection:\s*([^\]\r\n]+)\]/i;

/**
 * Strip the leading `[Paper: ...]` / `[Paper: ... | Section: ...]` chunk header.
 *
 * @param {unknown} value
 * @returns {string}
 */
function stripFtsMetadataHeader(value) {
  if (typeof value !== 'string') return '';
  return value.replace(METADATA_HEADER_RE, '');
}

/**
 * Extract the `Section: ...` portion from a leading `[Paper: ... | Section: ...]`
 * header when `rag_chunks.section_path` is absent.
 *
 * @param {unknown} value
 * @returns {string}
 */
function extractSectionFromMetadataHeader(value) {
  if (typeof value !== 'string') return '';
  const match = value.match(HEADER_SECTION_RE);
  return match ? match[1].trim() : '';
}

/**
 * Self-contained lightweight search-text normalization (zero external imports).
 *
 * @param {string} text
 * @returns {string}
 */
function normalizeSearchTextLight(text) {
  if (typeof text !== 'string' || !text) return '';
  let out = text
    .replace(/[ﬁﬂﬀﬃﬄﬅﬆ]/g, (ch) => LIGATURE_MAP[ch] || ch)
    .replace(/[\u00A0\u2000-\u200A\u202F\u205F]/g, ' ')
    // eslint-disable-next-line no-misleading-character-class -- noncharacters and variation selectors are intentionally removed
    .replace(/[\uFDD0-\uFDEF\uFFFE\uFFFF\uFE00]/g, '')
    .replace(/[\uF020-\uF0FF\uF8EB-\uF8FE]/g, '');

  // Restore BMP-truncated Mathematical Alphanumeric Symbols (U+D400..U+D7A3) outside Korean runs.
  if ((out.match(/[\uAC00-\uD3FF]/g)?.length ?? 0) < 2) {
    out = out.replace(/[\uD400-\uD7A3]/g, (ch, offset) => {
      if (/[\uAC00-\uD3FF]/.test(out.slice(Math.max(0, offset - 3), offset + 4))) {
        return ch;
      }
      const candidate = String.fromCodePoint(ch.charCodeAt(0) + 0x10000);
      return /\P{Cn}/u.test(candidate) ? candidate : ch;
    });
  }

  out = out
    // eslint-disable-next-line no-control-regex -- strip soft hyphens, zero-width chars, and non-whitespace controls
    .replace(/[\u00AD\u200B-\u200D\uFEFF\u2060\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
    .replace(/[\u{1D400}-\u{1D7FF}\u2102\u210A-\u2113\u2115\u2119-\u211D\u2124\u2128\u212C-\u212D\u212F-\u2131\u2133-\u2134]/gu, (ch) => {
      if (ch === 'ℎ') return 'h';
      const folded = ch.normalize('NFKC');
      return Array.from(folded).length === 1 ? folded : ch;
    });

  return out;
}

/**
 * Expand a continuous CJK ideograph run with `app_bigram_edge`:
 * - length 1: `["熵"]` -> `"熵"`
 * - length >= 2: leading unigram + adjacent bigrams + trailing unigram
 *   e.g. `"湍流"` -> `"湍 湍流 流"`, `"边界层"` -> `"边 边界 界层 层"`.
 *
 * @param {string} run
 * @returns {string}
 */
function expandCjkRunBigramEdge(run) {
  const chars = Array.from(run);
  if (chars.length <= 1) {
    return run;
  }
  const tokens = [chars[0]];
  for (let i = 0; i < chars.length - 1; i += 1) {
    tokens.push(chars[i] + chars[i + 1]);
  }
  tokens.push(chars[chars.length - 1]);
  return tokens.join(' ');
}

/**
 * Apply `app_bigram_edge` tokenization to text for SQLite FTS5
 * `unicode61 remove_diacritics 2`.
 *
 * Inserts spaces around expanded CJK runs so adjacent ASCII/digits never glue
 * onto CJK tokens (e.g. `"第3章"` -> `"第 3 章"`, `"cm的计算"` -> `"cm 的 计 计算 算"`),
 * while keeping ASCII/Latin words, digits, formula identifiers, and punctuation intact.
 *
 * @param {unknown} text
 * @returns {string}
 */
function tokenizeCjkBigramEdge(text) {
  if (typeof text !== 'string') return '';
  if (!text) return '';

  const expanded = text.replace(CJK_IDEOGRAPH_RUN_RE, (run) => ` ${expandCjkRunBigramEdge(run)} `);
  return expanded
    .replace(/[ \t]+/g, ' ')
    .replace(/[ \t]*\r?\n[ \t]*/g, '\n')
    .trim();
}

/**
 * Normalize a chunk body for the `body` column of `rag_chunks_fts`.
 * Strips `[Paper: ... | Section: ...]` metadata headers so paper titles never
 * pollute body terms, normalizes search typography, and applies `app_bigram_edge`.
 *
 * @param {unknown} text
 * @param {{ normalizeText?: (value: string) => string }} [options]
 * @returns {string}
 */
function normalizeBodyForFts(text, options = {}) {
  const stripped = stripFtsMetadataHeader(text);
  if (!stripped) return '';
  const normalized = typeof options?.normalizeText === 'function'
    ? String(options.normalizeText(stripped) ?? '')
    : normalizeSearchTextLight(stripped);
  return tokenizeCjkBigramEdge(normalized);
}

/**
 * Parse a section path from a string array, JSON array string, or plain string
 * delimited by `>` or `/`.
 *
 * @param {unknown} sectionPath
 * @returns {string[]}
 */
function parseSectionPathSegments(sectionPath) {
  if (Array.isArray(sectionPath)) {
    return sectionPath
      .filter((part) => typeof part === 'string')
      .map((part) => part.trim())
      .filter(Boolean);
  }
  if (typeof sectionPath !== 'string') {
    return [];
  }
  const trimmed = sectionPath.trim();
  if (!trimmed) {
    return [];
  }
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed
          .filter((part) => typeof part === 'string')
          .map((part) => part.trim())
          .filter(Boolean);
      }
    } catch {
      // Fall through to plain-string splitting for malformed JSON-like strings.
    }
  }
  return trimmed
    .split(/\s*[>/]\s*/)
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * Normalize a chunk's section path for the `section_path` column of `rag_chunks_fts`.
 *
 * @param {unknown} sectionPath
 * @param {{ normalizeText?: (value: string) => string }} [options]
 * @returns {string}
 */
function normalizeSectionPathForFts(sectionPath, options = {}) {
  const segments = parseSectionPathSegments(sectionPath);
  if (segments.length === 0) return '';
  const joined = segments.join(' ');
  const normalized = typeof options?.normalizeText === 'function'
    ? String(options.normalizeText(joined) ?? '')
    : normalizeSearchTextLight(joined);
  return tokenizeCjkBigramEdge(normalized);
}

/**
 * Convert a single query term into the exact token sequence expected by an
 * `app_bigram_edge`-indexed SQLite FTS5 `unicode61 remove_diacritics 2` table.
 *
 * Note: For 2+ char CJK runs, emits ONLY adjacent bigrams (no edge unigrams)
 * so an FTS5 phrase like `"边界 界层"` matches both standalone `"边界层"` and
 * longer runs containing it such as `"湍流边界层厚度"`.
 *
 * @param {unknown} term
 * @returns {string[]}
 */
function buildBigramEdgeFtsQueryTokens(term) {
  if (typeof term !== 'string') return [];
  const cleaned = normalizeSearchTextLight(term).trim();
  if (!cleaned) return [];

  if (CJK_ONLY_IDEOGRAPH_RE.test(cleaned)) {
    const chars = Array.from(cleaned);
    if (chars.length === 1) return [chars[0]];
    const bigrams = [];
    for (let i = 0; i < chars.length - 1; i += 1) {
      bigrams.push(chars[i] + chars[i + 1]);
    }
    return bigrams;
  }

  // Check if the term mixes CJK runs with ASCII/digits (e.g. "第3章", "边界层Re_c").
  CJK_IDEOGRAPH_RUN_RE.lastIndex = 0;
  if (!CJK_IDEOGRAPH_RUN_RE.test(cleaned)) {
    return [cleaned];
  }
  CJK_IDEOGRAPH_RUN_RE.lastIndex = 0;

  /** @type {string[]} */
  const tokens = [];
  let cursor = 0;
  for (const match of cleaned.matchAll(CJK_IDEOGRAPH_RUN_RE)) {
    const start = match.index ?? 0;
    if (start > cursor) {
      const between = cleaned.slice(cursor, start).trim();
      if (between) {
        for (const piece of between.split(/\s+/)) {
          if (piece) tokens.push(piece);
        }
      }
    }
    const chars = Array.from(match[0]);
    if (chars.length === 1) {
      tokens.push(chars[0]);
    } else {
      for (let i = 0; i < chars.length - 1; i += 1) {
        tokens.push(chars[i] + chars[i + 1]);
      }
    }
    cursor = start + match[0].length;
  }
  if (cursor < cleaned.length) {
    const tail = cleaned.slice(cursor).trim();
    if (tail) {
      for (const piece of tail.split(/\s+/)) {
        if (piece) tokens.push(piece);
      }
    }
  }
  return tokens;
}

/**
 * Format a single query term as an unquoted `app_bigram_edge` FTS5 phrase body.
 *
 * @param {unknown} term
 * @returns {string}
 */
function formatBigramEdgeFtsPhrase(term) {
  return buildBigramEdgeFtsQueryTokens(term).join(' ');
}

// ---------------------------------------------------------------------------
// Deterministic Phase 1 Cross-Reference Extraction (equation / table / figure / section)
// ---------------------------------------------------------------------------

// Label patterns:
// - Equations: 3.2.1, 12.104, A.12, B-4, C.1.2, S1, 6
// - Tables / Figures: 7.4, 2.1, 7-4, 12.2, 3-1, A.2, B-1, S1, S2.1, 3.2.1, 4
// - Sections: 3.2, 3.2.1, 12.4, A.2, A.2.1, 3
const XREF_EQ_ID_PATTERN = '(?:[A-Z](?:[.-]\\d{1,3}){1,2}|[Ss]\\d{1,3}(?:[.-]\\d{1,3})?|\\d{1,3}(?:[.-]\\d{1,3}){0,2})';
const XREF_OBJ_ID_PATTERN = '(?:[A-Z](?:[.-]\\d{1,3}){1,2}|[A-Z]\\d{1,3}(?:[.-]\\d{1,3})?|\\d{1,3}(?:[.-]\\d{1,3}){0,2})';
const XREF_SEC_ID_PATTERN = '(?:[A-Z](?:\\.\\d{1,3}){1,2}|\\d{1,3}(?:\\.\\d{1,3}){0,3})';

const XREF_EQ_ITEM_RE = new RegExp(
  `(?<![A-Za-z0-9.])(?:[A-Z](?:[.-]\\d{1,3}){1,2}|[Ss]\\d{1,3}(?:[.-]\\d{1,3})?|\\d{1,3}(?:[.-]\\d{1,3}){0,2})(?![\\dA-Za-z])(?!\\.\\d)`,
  'g',
);

const ENGLISH_REF_TAIL_VERBS_RE = /^(?:shows?|lists?|presents?|summarizes?|compares?|gives?|reports?|indicates?|provides?|contains?|displays?|depicts?|illustrates?|plots?|demonstrates?|describes?|explains?|discusses?|derives?|introduces?|defines?|reviews?|is|was|are|were|can|could|may|might|will|would|has|have|had|above|below|also|further|in|of|and|or|to|for|with|from|on|at)\b/i;
const CHINESE_REF_TAIL_RE = /^(?:所示|中|内|里|给出|列出|显示|展示|描绘|绘制|表明|可见|对比|比较|总结|汇总|可知|得出|结果|数据|分析|讨论|推导|介绍|说明|描述|提出|的|与|和|及|或|至|到|分别)/;
const CHINESE_REF_PREFIX_RE = /(?:见|如|由|在|从|按|据|参考|参见|根据|对比|比较|结合|详见|参阅|按照|基于|依据)\s*$/;
const ENGLISH_REF_PREFIX_RE = /\b(?:see|in|from|by|per|as|shown\s+in|listed\s+in|given\s+in|compare|compared\s+with|refer\s+to|of|and|or)\s+$/i;

/**
 * Canonicalize an xref target label (strip outer parens, normalize dashes/case).
 *
 * @param {unknown} rawLabel
 * @returns {string}
 */
function normalizeXrefLabel(rawLabel) {
  if (typeof rawLabel !== 'string') return '';
  let label = rawLabel
    .trim()
    .replace(/^[（([\s]+/, '')
    .replace(/[)）\]\s.,:;：；]+$/, '')
    .replace(/[–—−]/g, '-')
    .replace(/\s+/g, '');
  if (!label) return '';
  // Reject 4-digit year-like standalone numbers (e.g. 1999, 2024).
  if (/^\d{4,}$/.test(label)) return '';
  // Uppercase leading appendix/supplementary letter prefix (e.g. a.12 -> A.12, s1 -> S1).
  if (/^[a-z](?:[.-]?\d)/.test(label)) {
    label = label[0].toUpperCase() + label.slice(1);
  }
  return label;
}

/**
 * Expand a short integer range like `5-7` or `(5)-(7)` into `['5', '6', '7']`,
 * while preserving compound labels like `B-4` or `7-4` when clearly an ID.
 *
 * @param {string} rawSegment
 * @param {boolean} allowNumericRange
 * @returns {string[]}
 */
function expandXrefSegment(rawSegment, allowNumericRange = true) {
  const cleaned = rawSegment.trim();
  if (!cleaned) return [];

  if (allowNumericRange) {
    // Explicit parenthesized range `(5)-(7)` or `(5)–(7)` or `5–7` / `5~7` / `5至7`.
    const explicitRange = cleaned.match(
      /^(?:[（(]\s*(\d{1,3})\s*[)）]\s*[-–—~～至到]\s*[（(]\s*(\d{1,3})\s*[)）]|(\d{1,3})\s*[–—~～至到]\s*(\d{1,3}))$/,
    );
    if (explicitRange) {
      const start = Number(explicitRange[1] ?? explicitRange[3]);
      const end = Number(explicitRange[2] ?? explicitRange[4]);
      if (Number.isInteger(start) && Number.isInteger(end) && end >= start && end - start <= 10) {
        return Array.from({ length: end - start + 1 }, (_, i) => String(start + i));
      }
    }
    // Unparenthesized ASCII hyphen range like `Eqs. 5-7` (must NOT have outer parens like `(3-4)`).
    const plainDashRange = cleaned.match(/^(\d{1,2})\s*-\s*(\d{1,2})$/);
    if (plainDashRange) {
      const start = Number(plainDashRange[1]);
      const end = Number(plainDashRange[2]);
      if (Number.isInteger(start) && Number.isInteger(end) && end > start && end - start <= 8) {
        return Array.from({ length: end - start + 1 }, (_, i) => String(start + i));
      }
    }
  }

  const out = [];
  for (const match of cleaned.matchAll(XREF_EQ_ITEM_RE)) {
    const label = normalizeXrefLabel(match[0]);
    if (label) out.push(label);
  }
  return out;
}

/**
 * Push a deduplicated `{ kind, label, ... }` xref record.
 *
 * @param {Array<{ kind: 'equation' | 'table' | 'figure' | 'section'; label: string; explicit?: boolean }>} target
 * @param {Map<string, number>} indexByKey
 * @param {'equation' | 'table' | 'figure' | 'section'} kind
 * @param {string} rawLabel
 * @param {boolean} [explicit]
 */
function pushXrefRecord(target, indexByKey, kind, rawLabel, explicit) {
  const label = normalizeXrefLabel(rawLabel);
  if (!label) return;
  const key = `${kind}\0${label}`;
  const existingIdx = indexByKey.get(key);
  if (existingIdx !== undefined) {
    if (explicit === true && target[existingIdx].explicit !== true) {
      target[existingIdx] = { kind, label, explicit: true };
    }
    return;
  }
  indexByKey.set(key, target.length);
  target.push(explicit === undefined ? { kind, label } : { kind, label, explicit });
}

/**
 * Extract deterministic target definitions (`equation`, `table`, `figure`, `section`)
 * present in a chunk.
 *
 * @param {unknown} text
 * @param {{ sectionPath?: unknown }} [options]
 * @returns {Array<{ kind: 'equation' | 'table' | 'figure' | 'section'; label: string; explicit?: boolean }>}
 */
function extractXrefDefinitions(text, options = {}) {
  const body = normalizeSearchTextLight(stripFtsMetadataHeader(text));
  /** @type {Array<{ kind: 'equation' | 'table' | 'figure' | 'section'; label: string; explicit?: boolean }>} */
  const defs = [];
  /** @type {Map<string, number>} */
  const seen = new Map();

  if (body) {
    // 1. Equations: \tag{...} and \label{eq:...}
    const tagRe = new RegExp(`\\\\tag\\*?\\{\\s*[（(]?\\s*(${XREF_EQ_ID_PATTERN})\\s*[)）]?\\s*\\}`, 'g');
    for (const match of body.matchAll(tagRe)) {
      pushXrefRecord(defs, seen, 'equation', match[1], true);
    }

    const labelRe = new RegExp(`\\\\label\\{\\s*(?:eq(?:uation)?[:_-]\\s*)?(${XREF_EQ_ID_PATTERN})\\s*\\}`, 'gi');
    for (const match of body.matchAll(labelRe)) {
      pushXrefRecord(defs, seen, 'equation', match[1], true);
    }

    // Displayed / plain-text equation number `(3.2.1)` / `(12.104)` / `(A.12)` / `(B-4)` on a math line.
    const eqParenRe = new RegExp(
      `(?:^|[\\s,，.])[(（]\\s*(${XREF_EQ_ID_PATTERN})\\s*[)）](?=\\s*(?:$|\\r?\\n|[.,;]|\\s+[A-Za-z0-9\\\\$]))`,
      'gm',
    );
    for (const match of body.matchAll(eqParenRe)) {
      const label = normalizeXrefLabel(match[1]);
      if (!label) continue;
      const idx = match.index ?? 0;
      const beforeShort = body.slice(Math.max(0, idx - 36), idx + 1);
      if (/(?:Eqs?|Equations?|Formula|Formulas|式|公式|方程|等式)\.?(?:\s|[（(](?:[A-Z](?:[.-]\d{1,3}){1,2}|\d+(?:[.-]\d+){0,2})[)）]|[,，、\-–—]|and|or|与|和)*$/i.test(beforeShort)) {
        continue;
      }
      const lineStart = body.lastIndexOf('\n', idx) + 1;
      const nextNl = body.indexOf('\n', idx);
      const lineEnd = nextNl === -1 ? body.length : nextNl;
      const lineBefore = body.slice(Math.max(lineStart, idx - 160), idx);
      const lineWindow = body.slice(Math.max(lineStart, idx - 160), Math.min(lineEnd, idx + 80));
      const hasMathOperator = /[=\\≤≥≈∝∑∫∂∇]/.test(lineWindow)
        || /\b(?:sin|cos|tan|exp|log|ln|sqrt|frac|sum|int|lim|max|min)\b/i.test(lineWindow);
      if (hasMathOperator && lineBefore.trim().length > 0) {
        pushXrefRecord(defs, seen, 'equation', label, true);
      }
    }

    // 2. Tables & Figures: line-leading captions (strictly filtering prose reference sentences).
    const hasTableMarkup = /\|\s*[-:]{3,}\s*\|/.test(body) || /<table\b/i.test(body);
    const hasFigureMarkup = /!\[[^\]]*\]\([^)]+\)/.test(body) || /<img\b/i.test(body);
    const lines = body.split(/\r?\n/);

    const tableLineRe = new RegExp(
      `^\\s*(?:#{1,6}\\s*|\\*{1,2})?(?:Table|Tab\\.?|表)\\s*(${XREF_OBJ_ID_PATTERN})(?:\\*{1,2})?(.*)$`,
      'i',
    );
    const figureLineRe = new RegExp(
      `^\\s*(?:#{1,6}\\s*|\\*{1,2})?(?:Figure|Fig\\.?|图)\\s*(${XREF_OBJ_ID_PATTERN})(?:\\*{1,2})?(.*)$`,
      'i',
    );
    const headingSectionRe = new RegExp(
      `^\\s*#{1,6}\\s*(?:(?:Sec(?:tion)?\\.?\\s*)?(${XREF_SEC_ID_PATTERN})(?=[\\s:：.\\-\\u4e00-\\u9fff]|$)|第\\s*(${XREF_SEC_ID_PATTERN})\\s*节)`,
      'i',
    );
    const plainSectionLineRe = new RegExp(
      `^\\s*(?:(?:Sec(?:tion)?\\.?\\s*)(${XREF_SEC_ID_PATTERN})|第\\s*(${XREF_SEC_ID_PATTERN})\\s*节|(${XREF_SEC_ID_PATTERN}))(?:[\\s:：]+|\\s+)(.{1,100})$`,
      'i',
    );

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;

      // Table caption check
      const tMatch = line.match(tableLineRe);
      if (tMatch) {
        const label = normalizeXrefLabel(tMatch[1]);
        const rest = (tMatch[2] ?? '').trim();
        const hasCaptionDelimiter = /^[:：—–\-|]/.test(rest)
          || (/^\.\s+\S/.test(rest) && !ENGLISH_REF_TAIL_VERBS_RE.test(rest.replace(/^\.\s+/, '')));
        const looksLikeProse =
          ENGLISH_REF_TAIL_VERBS_RE.test(rest) ||
          CHINESE_REF_TAIL_RE.test(rest) ||
          /^(?:and|or|,|&|与|和|及)\s*(?:Table|Tab\.?|表|\d|[A-Z])/i.test(rest);
        if (label && !looksLikeProse && (hasCaptionDelimiter || hasTableMarkup || rest.length === 0 || (line.length <= 160 && !/[。!?]$/.test(line)))) {
          pushXrefRecord(defs, seen, 'table', label, true);
        }
      }

      // Figure caption check
      const fMatch = line.match(figureLineRe);
      if (fMatch) {
        const label = normalizeXrefLabel(fMatch[1]);
        const rest = (fMatch[2] ?? '').trim();
        const hasCaptionDelimiter = /^[:：—–\-|]/.test(rest)
          || (/^\.\s+\S/.test(rest) && !ENGLISH_REF_TAIL_VERBS_RE.test(rest.replace(/^\.\s+/, '')));
        const looksLikeProse =
          ENGLISH_REF_TAIL_VERBS_RE.test(rest) ||
          CHINESE_REF_TAIL_RE.test(rest) ||
          /^(?:and|or|,|&|与|和|及)\s*(?:Figure|Fig\.?|图|\d|[A-Z])/i.test(rest);
        if (label && !looksLikeProse && (hasCaptionDelimiter || hasFigureMarkup || rest.length === 0 || (line.length <= 160 && !/[。!?]$/.test(line)))) {
          pushXrefRecord(defs, seen, 'figure', label, true);
        }
      }

      // Section heading check (Markdown `# 3.2 ...` or explicit standalone section title line).
      const hSec = line.match(headingSectionRe);
      if (hSec) {
        const secLabel = normalizeXrefLabel(hSec[1] || hSec[2] || '');
        if (secLabel) {
          pushXrefRecord(defs, seen, 'section', secLabel, true);
        }
        continue;
      }

      if (line.length <= 120 && !/[=]/.test(line)) {
        const pSec = line.match(plainSectionLineRe);
        if (pSec) {
          const explicitKeyword = Boolean(pSec[1] || pSec[2]);
          const secLabel = normalizeXrefLabel(pSec[1] || pSec[2] || pSec[3] || '');
          const tail = (pSec[4] ?? '').trim();
          const isMultiLevel = secLabel.includes('.');
          const tailLooksLikeProse =
            ENGLISH_REF_TAIL_VERBS_RE.test(tail) ||
            CHINESE_REF_TAIL_RE.test(tail) ||
            /[。?!]$/.test(tail);
          if (
            secLabel &&
            !tailLooksLikeProse &&
            (explicitKeyword || (isMultiLevel && /^[A-Z\u3400-\u9fff]/.test(tail) && !/\.$/.test(tail)))
          ) {
            pushXrefRecord(defs, seen, 'section', secLabel, true);
          }
        }
      }
    }
  }

  // 3. Section definitions inferred from chunk sectionPath (or header fallback).
  const rawSectionPath = options?.sectionPath || extractSectionFromMetadataHeader(text);
  const segments = parseSectionPathSegments(rawSectionPath);
  if (segments.length > 0) {
    const leaf = normalizeSearchTextLight(segments[segments.length - 1]);
    const leafSectionMatch = leaf.match(
      new RegExp(
        `^(?:(?:Sec(?:tion)?\\.?\\s*)?(${XREF_SEC_ID_PATTERN})(?=[\\s:：.\\-\\u4e00-\\u9fff]|$)|第\\s*(${XREF_SEC_ID_PATTERN})\\s*节)`,
        'i',
      ),
    );
    if (leafSectionMatch) {
      const label = normalizeXrefLabel(leafSectionMatch[1] || leafSectionMatch[2] || '');
      if (label) {
        pushXrefRecord(defs, seen, 'section', label, false);
      }
    }
  }

  return defs;
}

/**
 * Extract deterministic cross-reference mentions (`equation`, `table`, `figure`, `section`)
 * cited in a chunk's body text.
 *
 * @param {unknown} text
 * @returns {Array<{ kind: 'equation' | 'table' | 'figure' | 'section'; label: string }>}
 */
function extractXrefMentions(text) {
  const body = normalizeSearchTextLight(stripFtsMetadataHeader(text));
  if (!body) return [];

  /** @type {Array<{ kind: 'equation' | 'table' | 'figure' | 'section'; label: string }>} */
  const mentions = [];
  /** @type {Map<string, number>} */
  const seen = new Map();

  // 1. Equation mentions: Eq. (3.2.1), Eqs. 5-7, Equation (12.104), 式(B-4), 公式(A.12), 方程 (3.2.1)
  const eqItemPattern = `(?:[（(]\\s*${XREF_EQ_ID_PATTERN}\\s*[)）]|${XREF_EQ_ID_PATTERN}(?![\\dA-Za-z])(?!\\.\\d))`;
  const eqMentionRe = new RegExp(
    `(?:方程式|公式|方程|等式|(?<![形方模格程通图])式|\\b(?:Equations?|Eqs?\\.?))\\s*(${eqItemPattern}(?:\\s*(?:[-–—~～至到,，、]|[Aa][Nn][Dd]|与|和|及)\\s*${eqItemPattern}){0,5})`,
    'g',
  );
  for (const match of body.matchAll(eqMentionRe)) {
    const group = match[1] ?? '';
    for (const part of group.split(/[,，、]|\band\b|[与和及]/i)) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const isParenthesizedSingle = /^[（(]\s*[A-Za-z0-9.-]+\s*[)）]$/.test(trimmed);
      for (const label of expandXrefSegment(trimmed, !isParenthesizedSingle)) {
        pushXrefRecord(mentions, seen, 'equation', label);
      }
    }
  }

  // 2. Table mentions: Table 7.4, Tab. A.2, Tables 2.1 and 2.2, 表 2.1, 表7-4
  const objItemPattern = `${XREF_OBJ_ID_PATTERN}(?![\\dA-Za-z])(?!\\.\\d)`;
  const tableMentionRe = new RegExp(
    `(?:\\b(?:Tables?|Tabs?\\.?)|表)\\s*(${objItemPattern}(?:\\s*(?:[,，、&]|[Aa][Nn][Dd]|与|和|及)\\s*(?:(?:Tables?|Tabs?\\.?|表)\\s*)?${objItemPattern}){0,4})`,
    'gi',
  );
  for (const match of body.matchAll(tableMentionRe)) {
    const group = match[1] ?? '';
    for (const part of group.split(/[,，、&]|\band\b|[与和及]/i)) {
      const cleaned = part.trim().replace(/^(?:Tables?|Tabs?\.?|表)\s*/i, '').trim();
      const label = normalizeXrefLabel(cleaned);
      if (label) {
        pushXrefRecord(mentions, seen, 'table', label);
      }
    }
  }

  // 3. Figure mentions: Fig. 12.2, Figs. 3-1 and 3-2, Figure S1, 图 12.2, 图3-1
  const figureMentionRe = new RegExp(
    `(?:\\b(?:Figures?|Figs?\\.?)|图)\\s*(${objItemPattern}(?:\\s*(?:[,，、&]|[Aa][Nn][Dd]|与|和|及)\\s*(?:(?:Figures?|Figs?\\.?|图)\\s*)?${objItemPattern}){0,4})`,
    'gi',
  );
  for (const match of body.matchAll(figureMentionRe)) {
    const group = match[1] ?? '';
    for (const part of group.split(/[,，、&]|\band\b|[与和及]/i)) {
      const cleaned = part.trim().replace(/^(?:Figures?|Figs?\.?|图)\s*/i, '').trim();
      const label = normalizeXrefLabel(cleaned);
      if (label) {
        pushXrefRecord(mentions, seen, 'figure', label);
      }
    }
  }

  // 4. Section mentions: Sec. 3.2, Section 3.2.1, Sections 3.2 and 3.3, § 3.2, 第3.2节, 3.2节
  const secItemPattern = `${XREF_SEC_ID_PATTERN}(?![\\dA-Za-z])(?!\\.\\d)`;
  const secEnMentionRe = new RegExp(
    `(?:\\b(?:Sections?|Secs?\\.?)|§)\\s*(${secItemPattern}(?:\\s*(?:[,，、&]|[Aa][Nn][Dd]|与|和|及)\\s*(?:(?:Sections?|Secs?\\.?|§)\\s*)?${secItemPattern}){0,4})`,
    'gi',
  );
  for (const match of body.matchAll(secEnMentionRe)) {
    const start = match.index ?? 0;
    // Skip pure markdown headings like `## Section 3.2 Title` where there is no preceding ref cue.
    const lineStart = body.lastIndexOf('\n', start) + 1;
    const linePrefix = body.slice(lineStart, start);
    if (/^\s*#{1,6}\s*$/.test(linePrefix)) continue;

    const group = match[1] ?? '';
    for (const part of group.split(/[,，、&]|\band\b|[与和及]/i)) {
      const cleaned = part.trim().replace(/^(?:Sections?|Secs?\.?|§)\s*/i, '').trim();
      const label = normalizeXrefLabel(cleaned);
      if (label) {
        pushXrefRecord(mentions, seen, 'section', label);
      }
    }
  }

  const secZhMentionRe = new RegExp(
    `(?:第\\s*(${XREF_SEC_ID_PATTERN})\\s*节|(?<![\\d.A-Za-z])(${XREF_SEC_ID_PATTERN})\\s*节)`,
    'g',
  );
  for (const match of body.matchAll(secZhMentionRe)) {
    const start = match.index ?? 0;
    const lineStart = body.lastIndexOf('\n', start) + 1;
    const linePrefix = body.slice(lineStart, start);
    if (/^\s*#{1,6}\s*$/.test(linePrefix)) continue;

    const raw = match[1] || match[2] || '';
    const before = body.slice(Math.max(0, start - 16), start);
    const hasMultiLevel = raw.includes('.');
    const hasExplicitPrefix = Boolean(match[1]) || CHINESE_REF_PREFIX_RE.test(before) || ENGLISH_REF_PREFIX_RE.test(before);
    if (!hasMultiLevel && !hasExplicitPrefix) continue;

    const label = normalizeXrefLabel(raw);
    if (label) {
      pushXrefRecord(mentions, seen, 'section', label);
    }
  }

  return mentions;
}

module.exports = {
  CJK_FTS_NORM_VERSION,
  XREF_KINDS,
  buildBigramEdgeFtsQueryTokens,
  extractSectionFromMetadataHeader,
  extractXrefDefinitions,
  extractXrefMentions,
  formatBigramEdgeFtsPhrase,
  normalizeBodyForFts,
  normalizeSectionPathForFts,
  normalizeXrefLabel,
  parseSectionPathSegments,
  stripFtsMetadataHeader,
  tokenizeCjkBigramEdge,
};
