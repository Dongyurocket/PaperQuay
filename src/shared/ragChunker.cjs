'use strict';

/**
 * Zero-I/O pure CJS RAG chunking & deterministic signature core.
 *
 * Shared across Electron main, pure-Node MCP/CLI (`indexPipeline.cjs`), and
 * renderer callers so desktop and headless indexing produce identical
 * `chunkId`, `chunkIndex`, `sectionId`, `sectionPath`, and `sourceSignature`
 * values with zero browser/DOM/IPC/filesystem dependencies.
 */

const {
  dehyphenateLineBreaks,
  isPageDecorationBlockType,
  joinHyphenatedBreak,
  normalizeDisplayTypography,
} = require('./typographyNormalize.cjs');
const { MINERU_RAG_EXTRACTOR_VERSION } = require('./ragIndexVersions.cjs');
const { decodeHtmlEntities } = require('./htmlEntities.cjs');
const {
  flattenNormalizedMineruPages,
  normalizeMineruJsonPages,
} = require('./mineruBlockAdapter.cjs');

const DEFAULT_CHUNK_SIZE = 900;
/** Chinese embedding models commonly cap at 512 tokens; keep room for header & margin. */
const DEFAULT_CHUNK_MAX_TOKENS = 420;
const DEFAULT_CHUNK_OVERLAP = 120;
const SOFT_MERGE_CHUNK_TARGET = 650;
const SOFT_MERGE_MAX_TOKENS = 320;
const MAX_LEAD_IN_MERGE_CHARS = 450;
const MIN_SOFT_BREAK_RATIO = 0.52;
const MAX_HEADER_TITLE_CHARS = 120;
const MAX_HEADER_SECTION_CHARS = 140;

const STRUCTURAL_CONTENT_KEYS = new Set([
  'type',
  'raw_type',
  'bbox',
  'path',
  'img_path',
  'image_path',
  'image_source',
  'table_type',
  'table_nest_level',
  'level',
  'text_level',
  'math_type',
  'list_type',
  'item_type',
  'bboxCoordinateSystem',
  'bboxPageSize',
]);

/**
 * @typedef {{
 *   chunkId: string;
 *   chunkIndex: number;
 *   pageIndex: number | null;
 *   blockId?: string | null;
 *   text: string;
 *   sectionId?: string | null;
 *   sectionPath?: string[] | null;
 *   startOffset?: number;
 *   endOffset?: number;
 * }} RagChunkInput
 */

/**
 * @typedef {{
 *   sourceType: 'mineru-markdown' | 'pdf-text';
 *   sourceSignature: string;
 *   sha256Signature: string;
 *   extractorVersion: string | null;
 *   chunks: RagChunkInput[];
 * }} PreparedRagSource
 */

/**
 * @typedef {{
 *   documentKey: string;
 *   title: string;
 *   sources: PreparedRagSource[];
 * }} PreparedRagDocument
 */

/**
 * @typedef {{
 *   blockId: string;
 *   pageIndex: number;
 *   blockIndex?: number;
 *   type: string;
 *   rawType?: string;
 *   content?: unknown;
 *   text?: string;
 *   title?: string;
 *   text_level?: number | string;
 *   level?: number | string;
 *   textOverride?: string;
 *   continuationOfBlockId?: string;
 * }} MineruBlockLike
 */

/**
 * @typedef {{ start: number; end: number }} TextSpan
 */

/**
 * @param {unknown} input
 * @returns {Record<string, unknown> | null}
 */
function asRecord(input) {
  return input && typeof input === 'object' && !Array.isArray(input)
    ? /** @type {Record<string, unknown>} */ (input)
    : null;
}

/**
 * Conservative CJK-aware token estimator matching `readerRag.ts`.
 * CJK/Kana/Hangul = 1 token; other characters = 1/3 token.
 * @param {string} text
 * @returns {number}
 */
function estimateRagTokens(text) {
  const source = typeof text === 'string' ? text : String(text ?? '');
  if (!source) return 0;
  const wideMatches = source.match(/[㐀-鿿豈-﫿぀-ヿ가-힯]/g);
  const wideCount = wideMatches ? wideMatches.length : 0;
  return Math.ceil(wideCount + (source.length - wideCount) / 3);
}

/**
 * Deterministic text normalization matching `readerRag.ts`.
 * @param {unknown} value
 * @returns {string}
 */
function normalizeChunkText(value) {
  const source = typeof value === 'string' ? value : String(value ?? '');
  return normalizeDisplayTypography(source)
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Desktop-identical fast deterministic text signature (`<length>:<base36-hash>`).
 * Matches `src/features/reader/readerShared.ts:textSignature`.
 * @param {string} value
 * @returns {string}
 */
function textSignature(value) {
  const source = typeof value === 'string' ? value : String(value ?? '');
  let hash = 0;

  for (let index = 0; index < source.length; index += 1) {
    hash = Math.imul(31, hash) + source.charCodeAt(index);
    hash |= 0;
  }

  return `${source.length}:${(hash >>> 0).toString(36)}`;
}

// Pure-JS UTF-8 encoder + SHA-256 (FIPS 180-4) so this module has zero Node/DOM imports.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/**
 * Encode a JS string to UTF-8 bytes without relying on Buffer/TextEncoder.
 * @param {string} input
 * @returns {Uint8Array}
 */
function encodeUtf8Bytes(input) {
  /** @type {number[]} */
  const bytes = [];
  for (let i = 0; i < input.length; i += 1) {
    let codePoint = input.charCodeAt(i);
    if (codePoint >= 0xd800 && codePoint <= 0xdbff && i + 1 < input.length) {
      const next = input.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        codePoint = ((codePoint - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        i += 1;
      } else {
        codePoint = 0xfffd;
      }
    } else if (codePoint >= 0xdc00 && codePoint <= 0xdfff) {
      codePoint = 0xfffd;
    }

    if (codePoint <= 0x7f) {
      bytes.push(codePoint);
    } else if (codePoint <= 0x7ff) {
      bytes.push(0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f));
    } else if (codePoint <= 0xffff) {
      bytes.push(
        0xe0 | (codePoint >> 12),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    } else {
      bytes.push(
        0xf0 | (codePoint >> 18),
        0x80 | ((codePoint >> 12) & 0x3f),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    }
  }
  return new Uint8Array(bytes);
}

/**
 * Pure-JS SHA-256 hex digest over UTF-8 text (zero external dependencies).
 * @param {string} value
 * @returns {string}
 */
function computeSha256Hex(value) {
  const bytes = encodeUtf8Bytes(typeof value === 'string' ? value : String(value ?? ''));
  const bitLen = bytes.length * 8;
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;

  const view = new DataView(padded.buffer);
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  view.setUint32(paddedLength - 8, highBits, false);
  view.setUint32(paddedLength - 4, lowBits, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15];
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const w2 = w[i - 2];
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, '0'))
    .join('');
}

/**
 * Compute a deterministic source signature matching Desktop (`textSignature`)
 * by default, or SHA-256 hex when `{ algorithm: 'sha256' }` is passed.
 *
 * @param {string} sourceText
 * @param {{ extractorVersion?: string; algorithm?: 'desktop' | 'sha256'; alreadyNormalized?: boolean }} [options]
 * @returns {string}
 */
function computeSourceSignature(sourceText, options = {}) {
  const version = typeof options.extractorVersion === 'string' && options.extractorVersion.trim()
    ? options.extractorVersion.trim()
    : MINERU_RAG_EXTRACTOR_VERSION;
  const normalized = options.alreadyNormalized === true
    ? String(sourceText ?? '')
    : normalizeChunkText(sourceText);
  const payload = `${version}\n${normalized}`;
  if (options.algorithm === 'sha256') {
    return computeSha256Hex(payload);
  }
  return textSignature(payload);
}

/**
 * @param {string} value
 * @returns {string}
 */
function normalizeRawLatexExpression(value) {
  let trimmed = String(value ?? '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('$$') && trimmed.endsWith('$$') && trimmed.length >= 4) {
    trimmed = trimmed.slice(2, -2).trim();
  } else if (trimmed.startsWith('$') && trimmed.endsWith('$') && trimmed.length >= 2) {
    trimmed = trimmed.slice(1, -1).trim();
  } else if (trimmed.startsWith('\\[') && trimmed.endsWith('\\]') && trimmed.length >= 4) {
    trimmed = trimmed.slice(2, -2).trim();
  } else if (trimmed.startsWith('\\(') && trimmed.endsWith('\\)') && trimmed.length >= 4) {
    trimmed = trimmed.slice(2, -2).trim();
  }
  return trimmed;
}

/**
 * @param {string[]} parts
 * @returns {string}
 */
function joinReadableText(parts) {
  return parts
    .map((part) => dehyphenateLineBreaks(part).replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' ')
    .trim();
}

/**
 * @param {unknown} input
 * @returns {string[]}
 */
function collectTextParts(input) {
  if (input == null) return [];
  if (typeof input === 'string') return [input];
  if (typeof input === 'number' || typeof input === 'boolean') return [String(input)];

  if (Array.isArray(input)) {
    const inline = input.every(
      (item) => typeof item === 'string'
        || /^(?:text|equation_inline|inline_equation|interline_equation|equation)$/.test(
          String(asRecord(item)?.type ?? ''),
        ),
    );
    if (!inline) {
      return input.flatMap(collectTextParts);
    }
    let text = '';
    let previousMath = false;
    for (const item of input) {
      const part = collectTextParts(item).join(' ');
      const math = String(asRecord(item)?.type ?? '').includes('equation');
      if (text && part && (previousMath || math) && !/\s$/.test(text) && !/^\s/.test(part)) {
        text += ' ';
      }
      text += part;
      if (part) {
        previousMath = math;
      }
    }
    return [text];
  }

  const record = asRecord(input);
  if (record) {
    const nodeType = typeof record.type === 'string' ? record.type.toLowerCase() : '';
    if (nodeType === 'equation_inline' || nodeType.includes('equation')) {
      const mathRaw = record.math_content ?? record.content ?? record.latex ?? record.text ?? record.value;
      if (typeof mathRaw === 'string' && mathRaw.trim()) {
        return [normalizeRawLatexExpression(mathRaw)];
      }
    }

    /** @type {string[]} */
    const out = [];
    for (const [key, value] of Object.entries(record)) {
      if (STRUCTURAL_CONTENT_KEYS.has(key)) continue;
      out.push(...collectTextParts(value));
    }
    return out;
  }

  return [];
}

/**
 * @param {MineruBlockLike | Record<string, unknown>} block
 * @param {string[]} preferredKeys
 * @param {{ allowFallback?: boolean; mode?: 'first' | 'concat' }} [options]
 * @returns {string}
 */
function extractTypedContentText(block, preferredKeys, options = {}) {
  const content = asRecord(block?.content);
  if (!content) {
    return options.allowFallback === false
      ? ''
      : normalizeDisplayTypography(joinReadableText(collectTextParts(block?.content)));
  }

  const preferredParts = preferredKeys
    .map((key) => joinReadableText(collectTextParts(content[key])))
    .filter((text) => text.trim().length > 0);

  if (preferredParts.length > 0) {
    return normalizeDisplayTypography(
      options.mode === 'first' ? preferredParts[0] : joinReadableText(preferredParts),
    );
  }

  if (options.allowFallback === false) {
    return '';
  }

  return normalizeDisplayTypography(joinReadableText(collectTextParts(block?.content)));
}

/**
 * @param {unknown} input
 * @returns {string}
 */
function extractMathText(input) {
  const record = asRecord(input);
  const candidates = [
    record?.math_content,
    record?.content,
    record?.latex,
    record?.text,
    record?.value,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return normalizeRawLatexExpression(candidate);
    }
  }
  return normalizeRawLatexExpression(joinReadableText(collectTextParts(input)));
}

/**
 * @param {unknown} input
 * @returns {string}
 */
function extractRawPreservedText(input) {
  if (input == null) return '';
  if (typeof input === 'string') return input.replace(/\r\n?/g, '\n');
  if (Array.isArray(input)) {
    return input
      .map((item) => (typeof item === 'string' ? item.replace(/\r\n?/g, '\n') : extractRawPreservedText(item)))
      .join('');
  }
  const record = asRecord(input);
  if (!record) return String(input);
  return extractRawPreservedText(record.content ?? record.text ?? record.value ?? '');
}

/**
 * @param {string} attrs
 * @param {string} name
 * @returns {number}
 */
function parseSpanAttr(attrs, name) {
  const match = String(attrs || '').match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|(\\d+))`, 'i'));
  const raw = match ? (match[1] ?? match[2] ?? match[3] ?? '') : '';
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 1) return 1;
  return Math.min(parsed, 64);
}

/**
 * @param {string} raw
 * @returns {string}
 */
function normalizeTableCell(raw) {
  return decodeHtmlEntities(
    String(raw || '')
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\|/g, '\\|');
}

/**
 * Convert an HTML table snippet into pipe-delimited Markdown for RAG chunking.
 * @param {string} html
 * @returns {string}
 */
function htmlTableToMarkdown(html) {
  const source = typeof html === 'string' ? html.trim() : '';
  if (!source) return '';

  /** @type {Array<Array<{ attrs: string; content: string }>>} */
  const rowMatches = [];
  let tableDepth = 0;
  /** @type {Array<{ attrs: string; content: string }> | null} */
  let rowCells = null;
  /** @type {{ attrs: string; content: string } | null} */
  let cell = null;
  let cellStart = 0;
  const hasTableTag = /<table\b/i.test(source);

  for (const match of source.matchAll(/<\/?(?:table|tr|th|td)\b[^>]*>/gi)) {
    const idx = match.index ?? 0;
    const tag = match[0].match(/^<(\/?)(\w+)/);
    if (!tag) continue;
    const closing = Boolean(tag[1]);
    const name = tag[2].toLowerCase();
    if (name === 'table') {
      tableDepth += closing ? -1 : 1;
      continue;
    }
    if (hasTableTag && tableDepth !== 1) continue;
    if (name === 'tr') {
      if (!closing) {
        rowCells = [];
        rowMatches.push(rowCells);
      } else {
        rowCells = null;
      }
    } else if (!closing && rowCells) {
      cell = { attrs: match[0], content: '' };
      rowCells.push(cell);
      cellStart = idx + match[0].length;
    } else if (closing && cell) {
      cell.content = source.slice(cellStart, idx);
      cell = null;
    }
  }

  if (rowMatches.length === 0) {
    return normalizeTableCell(source);
  }

  /** @type {Array<Array<string | undefined>>} */
  const grid = [];
  let rowIndex = 0;
  for (const cells of rowMatches) {
    if (!grid[rowIndex]) grid[rowIndex] = [];
    const row = grid[rowIndex];
    let colCursor = 0;

    for (const entry of cells) {
      while (row[colCursor] !== undefined) colCursor += 1;
      const colSpan = parseSpanAttr(entry.attrs, 'colspan');
      const rowSpan = parseSpanAttr(entry.attrs, 'rowspan');
      const cellText = normalizeTableCell(entry.content);

      for (let r = 0; r < rowSpan; r += 1) {
        const targetRow = (grid[rowIndex + r] ??= []);
        for (let c = 0; c < colSpan; c += 1) {
          targetRow[colCursor + c] = r === 0 && c === 0 ? cellText : '';
        }
      }
      colCursor += colSpan;
    }
    rowIndex += 1;
  }

  const colCount = grid.reduce((max, row) => Math.max(max, row.length), 0);
  if (colCount === 0) return '';

  const normalizedRows = grid.map((row) => {
    /** @type {string[]} */
    const cols = [];
    for (let c = 0; c < colCount; c += 1) {
      cols.push(row[c] ?? '');
    }
    return cols;
  });

  const header = `| ${normalizedRows[0].join(' | ')} |`;
  const separator = `| ${normalizedRows[0].map(() => '---').join(' | ')} |`;
  const body = normalizedRows.slice(1).map((row) => `| ${row.join(' | ')} |`);
  return [header, separator, ...body].join('\n');
}

/**
 * @param {string} value
 * @returns {boolean}
 */
function isMarkdownTableBlock(value) {
  const lines = value.split('\n').map((line) => line.trim()).filter(Boolean);
  return (
    lines.length >= 2 &&
    lines.every((line) => line.startsWith('|') && line.endsWith('|')) &&
    lines.some((line) => /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?$/.test(line))
  );
}

/**
 * Extract MinerU heading level (1-6), matching `src/services/mineru.ts`.
 * @param {MineruBlockLike | Record<string, unknown>} block
 * @returns {number | null}
 */
function extractMineruHeadingLevel(block) {
  if (!block || typeof block !== 'object') return null;
  const content = asRecord(block.content);
  const rawBlock = /** @type {Record<string, unknown>} */ (block);
  const candidates = [content?.text_level, content?.level, rawBlock.text_level, rawBlock.level];

  for (const raw of candidates) {
    if (raw == null || raw === '') continue;
    const level = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : NaN;
    if (Number.isFinite(level) && level > 0) {
      return Math.min(Math.round(level), 6);
    }
  }
  return null;
}

/**
 * Extract MinerU heading text, matching `src/services/mineru.ts`.
 * @param {MineruBlockLike | Record<string, unknown>} block
 * @returns {string}
 */
function extractMineruHeadingText(block) {
  if (!block || typeof block !== 'object') return '';
  const rawBlock = /** @type {Record<string, unknown>} */ (block);
  const textOverride = typeof rawBlock.textOverride === 'string' ? rawBlock.textOverride.trim() : '';
  if (textOverride) {
    return textOverride.replace(/^#{1,6}\s+/, '').replace(/\s+/g, ' ').trim();
  }

  const preferred = extractTypedContentText(block, ['title_content', 'text', 'title'], {
    allowFallback: false,
    mode: 'first',
  });
  if (preferred.trim()) {
    return preferred.replace(/\s+/g, ' ').trim();
  }

  for (const fallback of [rawBlock.text, rawBlock.title]) {
    if (typeof fallback === 'string' && fallback.trim()) {
      return normalizeDisplayTypography(dehyphenateLineBreaks(fallback)).replace(/\s+/g, ' ').trim();
    }
  }

  const loose = extractTypedContentText(block, ['title_content', 'text', 'title']);
  return loose.replace(/\s+/g, ' ').trim();
}

/**
 * Extract plain/Markdown text from a normalized MinerU block for RAG chunking.
 * Matches `src/services/mineru.ts:extractTextFromMineruBlock`.
 * @param {MineruBlockLike} block
 * @returns {string}
 */
function extractTextFromMineruBlock(block) {
  if (!block || typeof block !== 'object') return '';
  if (typeof block.textOverride === 'string' && block.textOverride.trim()) {
    return block.textOverride;
  }

  const content = asRecord(block.content);

  if (block.type === 'table') {
    const caption = extractTypedContentText(block, ['table_caption', 'caption'], { allowFallback: false });
    const rawHtml = [content?.html, content?.table_body].find(
      (value) => typeof value === 'string' && /<table\b[^>]*>[\s\S]*<\/table\s*>/i.test(value),
    );
    const rawMarkdown = content?.markdown;
    const tableText = typeof rawHtml === 'string'
      ? htmlTableToMarkdown(rawHtml)
      : (typeof rawMarkdown === 'string' && isMarkdownTableBlock(rawMarkdown)
        ? normalizeDisplayTypography(rawMarkdown)
        : '');
    const footnote = extractTypedContentText(block, ['table_footnote', 'footnote'], { allowFallback: false });
    const parts = [caption, tableText, footnote].map((value) => value.trim()).filter(Boolean);
    if (parts.length > 0) {
      return parts.join('\n\n');
    }
    return normalizeDisplayTypography(joinReadableText(collectTextParts(block.content)));
  }

  if (block.type === 'image') {
    return extractTypedContentText(block, [
      'image_caption',
      'chart_caption',
      'image_footnote',
      'chart_footnote',
      'caption',
      'footnote',
    ], { allowFallback: false });
  }

  if (block.type === 'title') {
    return extractMineruHeadingText(block);
  }

  if (block.type === 'equation') {
    return extractMathText(block.content);
  }

  if (block.type === 'code') {
    const caption = extractTypedContentText(block, ['code_caption', 'caption'], { allowFallback: false });
    const rawCodeSource = content?.code_body ?? content?.code_content ?? content?.text ?? content?.content ?? block.content;
    const code = extractRawPreservedText(rawCodeSource).replace(/^\n+|\n+$/g, '');
    return [caption, code].filter(Boolean).join('\n\n');
  }

  if (block.type === 'algorithm') {
    const caption = extractTypedContentText(block, ['algorithm_caption', 'code_caption', 'caption'], { allowFallback: false });
    const rawBodySource = content?.algorithm_content ?? content?.code_body ?? content?.text ?? content?.content ?? block.content;
    const body = extractRawPreservedText(rawBodySource).trim();
    return [caption, body].filter(Boolean).join('\n');
  }

  return normalizeDisplayTypography(joinReadableText(collectTextParts(block.content)));
}

/**
 * Identify protected math display spans (`$$...$$`, `\[...\]`, `\begin{...}...\end{...}`).
 * @param {string} text
 * @returns {TextSpan[]}
 */
function findProtectedMathSpans(text) {
  /** @type {TextSpan[]} */
  const spans = [];
  const pattern = /\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]|\\begin\{([^}]+)\}[\s\S]*?\\end\{\1\}/g;

  for (const match of text.matchAll(pattern)) {
    if (match.index === undefined) continue;
    const start = match.index;
    const end = start + match[0].length;
    if (spans.length > 0 && start < spans[spans.length - 1].end) {
      if (end > spans[spans.length - 1].end) {
        spans[spans.length - 1].end = end;
      }
      continue;
    }
    spans.push({ start, end });
  }

  return spans;
}

/**
 * @param {number} pos
 * @param {TextSpan[]} spans
 * @returns {TextSpan | null}
 */
function findEnclosingSpan(pos, spans) {
  for (const span of spans) {
    if (pos > span.start && pos < span.end) return span;
    if (span.start >= pos) break;
  }
  return null;
}

/**
 * @param {string} text
 * @param {number} [maxChars]
 * @param {number} [maxTokens]
 * @returns {boolean}
 */
function fitsChunkLimit(text, maxChars = DEFAULT_CHUNK_SIZE, maxTokens = DEFAULT_CHUNK_MAX_TOKENS) {
  return text.length <= maxChars && estimateRagTokens(text) <= maxTokens;
}

/**
 * @param {string} text
 * @param {number} start
 * @param {number} [maxChars]
 * @param {number} [maxTokens]
 * @returns {number}
 */
function computeHardChunkEnd(text, start, maxChars = DEFAULT_CHUNK_SIZE, maxTokens = DEFAULT_CHUNK_MAX_TOKENS) {
  const charEnd = Math.min(text.length, start + maxChars);
  if (estimateRagTokens(text.slice(start, charEnd)) <= maxTokens) {
    return charEnd;
  }

  let low = start + 1;
  let high = charEnd;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateRagTokens(text.slice(start, mid)) <= maxTokens) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }

  return Math.max(start + 1, low);
}

/**
 * @param {string} windowText
 * @param {RegExp} pattern
 * @param {number} startOffset
 * @param {number} minEnd
 * @param {TextSpan[]} protectedSpans
 * @returns {number | null}
 */
function findLastMatchEnd(windowText, pattern, startOffset, minEnd, protectedSpans) {
  /** @type {number | null} */
  let bestEnd = null;
  for (const match of windowText.matchAll(pattern)) {
    if (match.index === undefined) continue;
    const candidateEnd = startOffset + match.index + match[0].length;
    if (candidateEnd < minEnd) continue;
    if (findEnclosingSpan(candidateEnd, protectedSpans)) continue;
    bestEnd = candidateEnd;
  }
  return bestEnd;
}

/**
 * @param {string} text
 * @param {number} start
 * @param {number} hardEnd
 * @param {TextSpan[]} protectedSpans
 * @returns {number}
 */
function findChunkEnd(text, start, hardEnd, protectedSpans) {
  if (hardEnd >= text.length) return text.length;

  const enclosing = findEnclosingSpan(hardEnd, protectedSpans);
  if (enclosing) {
    const spanLen = enclosing.end - enclosing.start;
    if (enclosing.start > start + 60) {
      return enclosing.start;
    }
    if (enclosing.end - start <= DEFAULT_CHUNK_SIZE * 1.6 && spanLen <= DEFAULT_CHUNK_SIZE * 1.5) {
      return enclosing.end;
    }
  }

  const windowLen = hardEnd - start;
  const minEnd = start + Math.floor(windowLen * MIN_SOFT_BREAK_RATIO);
  const windowText = text.slice(start, hardEnd);
  const breakPatterns = [
    /\n{2,}/g,
    /(?:[。！？][”’」』）)]*|[.!?](?:\s+|$))/g,
    /(?:[；][”’」』）)]*|;(?:\s+|$))/g,
    /\n/g,
    /\s+/g,
  ];

  for (const pattern of breakPatterns) {
    const matchedEnd = findLastMatchEnd(windowText, pattern, start, minEnd, protectedSpans);
    if (matchedEnd !== null) return matchedEnd;
  }

  return hardEnd;
}

/**
 * @param {string} text
 * @param {number} previousStart
 * @param {number} previousEnd
 * @param {TextSpan[]} protectedSpans
 * @returns {number}
 */
function findNextChunkStart(text, previousStart, previousEnd, protectedSpans) {
  const prevLen = previousEnd - previousStart;
  const overlapChars = Math.min(DEFAULT_CHUNK_OVERLAP, Math.max(24, Math.floor(prevLen * 0.2)));
  let overlapStart = Math.max(previousStart + 1, previousEnd - overlapChars);

  const enclosing = findEnclosingSpan(overlapStart, protectedSpans);
  if (enclosing) {
    overlapStart = enclosing.start > previousStart ? enclosing.start : enclosing.end;
  }

  if (overlapStart >= previousEnd) {
    return previousEnd;
  }

  const overlapText = text.slice(overlapStart, previousEnd);
  const sentenceBoundary = /(?:[。！？；][”’」』）)]*\s*|[.!?][”’」』）)]*\s+|\n+\s*)/g;
  for (const match of overlapText.matchAll(sentenceBoundary)) {
    if (match.index === undefined) continue;
    const candidate = overlapStart + match.index + match[0].length;
    if (
      candidate > previousStart &&
      candidate < previousEnd &&
      previousEnd - candidate >= 24 &&
      !findEnclosingSpan(candidate, protectedSpans)
    ) {
      return candidate;
    }
  }

  let candidate = overlapStart;
  if (
    overlapStart > previousStart &&
    (
      (/[A-Za-z0-9_]/.test(text[overlapStart - 1]) && /[A-Za-z0-9_]/.test(text[overlapStart])) ||
      /(?:[A-Za-z0-9_][.-]|[.-][A-Za-z0-9_])/.test(text.slice(overlapStart - 1, overlapStart + 1))
    )
  ) {
    const separator = overlapText.match(/\s+\S/) ?? overlapText.match(/[^A-Za-z0-9_.-]\s*\S/);
    candidate = separator && separator.index !== undefined
      ? overlapStart + separator.index + separator[0].length - 1
      : previousEnd;
  } else if (/\s/.test(text[overlapStart])) {
    const nextNonWhitespace = overlapText.search(/\S/);
    candidate = nextNonWhitespace < 0 ? previousEnd : overlapStart + nextNonWhitespace;
  }

  const candidateSpan = findEnclosingSpan(candidate, protectedSpans);
  if (candidateSpan) {
    candidate = candidateSpan.start > previousStart && candidateSpan.start >= overlapStart
      ? candidateSpan.start
      : candidateSpan.end;
  }

  return candidate >= previousEnd || candidate <= previousStart ? previousEnd : candidate;
}

/**
 * @param {string} text
 * @param {number} [maxChars]
 * @param {number} [maxTokens]
 * @returns {Array<{ text: string; startOffset: number; endOffset: number }>}
 */
function splitTextWithOverlap(text, maxChars = DEFAULT_CHUNK_SIZE, maxTokens = DEFAULT_CHUNK_MAX_TOKENS) {
  /** @type {Array<{ text: string; startOffset: number; endOffset: number }>} */
  const chunks = [];
  const protectedSpans = findProtectedMathSpans(text);
  let start = 0;

  while (start < text.length) {
    const hardEnd = computeHardChunkEnd(text, start, maxChars, maxTokens);
    const end = findChunkEnd(text, start, hardEnd, protectedSpans);
    const chunk = normalizeChunkText(text.slice(start, end));

    if (chunk) {
      chunks.push({ text: chunk, startOffset: start, endOffset: end });
    }

    if (end >= text.length) break;

    const nextStart = findNextChunkStart(text, start, end, protectedSpans);
    start = nextStart > start ? nextStart : end;
  }

  return chunks;
}

/**
 * @param {string} prefix
 * @param {string} text
 * @param {number | null} pageIndex
 * @param {string | null} [blockId]
 * @returns {RagChunkInput | null}
 */
function buildBlockScopedChunk(prefix, text, pageIndex, blockId = null) {
  const normalized = normalizeChunkText(text);
  if (!normalized) return null;

  return {
    chunkId: `${prefix}:0`,
    chunkIndex: 0,
    pageIndex,
    blockId,
    text: normalized,
    startOffset: 0,
    endOffset: normalized.length,
  };
}

/**
 * @param {string} prefix
 * @param {string} text
 * @param {number | null} pageIndex
 * @param {string | null} [blockId]
 * @param {number} [maxChars]
 * @param {number} [maxTokens]
 * @returns {RagChunkInput[]}
 */
function splitTextIntoChunks(
  prefix,
  text,
  pageIndex,
  blockId = null,
  maxChars = DEFAULT_CHUNK_SIZE,
  maxTokens = DEFAULT_CHUNK_MAX_TOKENS,
) {
  const normalized = normalizeChunkText(text);
  if (!normalized) return [];

  return splitTextWithOverlap(normalized, maxChars, maxTokens)
    .map((piece, index) => ({
      chunkId: `${prefix}:${index}`,
      chunkIndex: index,
      pageIndex,
      blockId,
      text: piece.text,
      startOffset: piece.startOffset,
      endOffset: piece.endOffset,
    }))
    .filter((chunk) => Boolean(chunk.text));
}

/**
 * Split oversized Markdown tables by row while repeating caption + header + separator on every chunk.
 * @param {string} prefix
 * @param {string} text
 * @param {number | null} pageIndex
 * @param {string | null} [blockId]
 * @returns {RagChunkInput[]}
 */
function splitTableTextIntoChunks(prefix, text, pageIndex, blockId = null) {
  const normalized = normalizeChunkText(text);
  if (!normalized) return [];

  if (fitsChunkLimit(normalized)) {
    const single = buildBlockScopedChunk(prefix, normalized, pageIndex, blockId);
    return single ? [single] : [];
  }

  const lines = normalized.split('\n');
  const separatorIndex = lines.findIndex(
    (line, index) =>
      index > 0 &&
      lines[index - 1]?.trim().startsWith('|') &&
      /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?$/.test(line.trim()),
  );

  if (separatorIndex < 1) {
    return splitTextIntoChunks(prefix, normalized, pageIndex, blockId);
  }

  const captionLines = lines.slice(0, separatorIndex - 1).filter((line) => line.trim().length > 0);
  const headerLines = [lines[separatorIndex - 1], lines[separatorIndex]];
  const bodyLines = lines.slice(separatorIndex + 1).filter((line) => line.trim().length > 0);

  if (bodyLines.length === 0) {
    return splitTextIntoChunks(prefix, normalized, pageIndex, blockId);
  }

  const repeatedHeader = [
    ...(captionLines.length > 0 ? [captionLines.join('\n')] : []),
    headerLines.join('\n'),
  ].join('\n\n');

  if (
    repeatedHeader.length >= DEFAULT_CHUNK_SIZE * 0.85 ||
    estimateRagTokens(repeatedHeader) >= DEFAULT_CHUNK_MAX_TOKENS * 0.85
  ) {
    return splitTextIntoChunks(prefix, normalized, pageIndex, blockId);
  }

  /** @type {string[]} */
  const pieces = [];
  /** @type {string[]} */
  let currentRows = [];

  for (const rowLine of bodyLines) {
    const candidateRows = [...currentRows, rowLine];
    const candidateText = `${repeatedHeader}\n${candidateRows.join('\n')}`;
    if (currentRows.length > 0 && !fitsChunkLimit(candidateText)) {
      pieces.push(`${repeatedHeader}\n${currentRows.join('\n')}`);
      currentRows = [rowLine];
    } else {
      currentRows = candidateRows;
    }
  }

  if (currentRows.length > 0) {
    pieces.push(`${repeatedHeader}\n${currentRows.join('\n')}`);
  }

  return pieces.map((pieceText, index) => ({
    chunkId: `${prefix}:${index}`,
    chunkIndex: index,
    pageIndex,
    blockId,
    text: pieceText,
    startOffset: 0,
    endOffset: pieceText.length,
  }));
}

/**
 * @param {{ paperTitle?: string | null; sectionPath?: string[] | null }} options
 * @returns {string}
 */
function formatChunkMetadataHeader(options) {
  const title = String(options?.paperTitle ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_HEADER_TITLE_CHARS);
  const section = (Array.isArray(options?.sectionPath) ? options.sectionPath : [])
    .map((part) => String(part ?? '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' > ')
    .slice(0, MAX_HEADER_SECTION_CHARS);
  /** @type {string[]} */
  const parts = [];
  if (title) parts.push(`Paper: ${title}`);
  if (section) parts.push(`Section: ${section}`);
  return parts.length > 0 ? `[${parts.join(' | ')}]` : '';
}

/**
 * @param {RagChunkInput} chunk
 * @param {string | null} [paperTitle]
 * @returns {RagChunkInput}
 */
function attachChunkMetadataHeader(chunk, paperTitle = '') {
  const trimmedTitle = String(paperTitle ?? '').trim();
  if (!trimmedTitle) return chunk;
  const text = chunk.text.trim();
  if (!text || /^\[(?:Paper|Section):/.test(text)) return chunk;
  const header = formatChunkMetadataHeader({
    paperTitle: trimmedTitle,
    sectionPath: chunk.sectionPath,
  });
  if (!header) return chunk;
  return {
    ...chunk,
    text: `${header}\n${text}`,
  };
}

/** @param {string} text */
function ragChunkBody(text) {
  return text.replace(/^\[(?:Paper|Section):[^\n]*\]\s*/u, '').trim();
}

/** @param {string} line */
function isMarkdownTableSeparatorLine(line) {
  return /^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$/u.test(line);
}

/** @param {string} text */
function isDiscardableRagFragment(text) {
  const body = ragChunkBody(text);
  if (
    body.length >= 24 ||
    isMarkdownTableSeparatorLine(body) ||
    /\\(?:\(|\[|begin\{)/u.test(body) ||
    /\$\$?|\\[A-Za-z]/u.test(body)
  ) {
    return false;
  }
  return /^[\d\s.,;:!?()[\]{}+\-*/=<>%°′″'"|]+$/u.test(body);
}

/** @param {string} text */
function stripDiscardableRagLines(text) {
  const header = text.match(/^\[(?:Paper|Section):[^\n]*\]/u)?.[0] ?? '';
  const body = ragChunkBody(text);
  const cleaned = body
    .split(/\n+/u)
    .filter((line) => !isDiscardableRagFragment(line))
    .join('\n')
    .trim();
  return header && cleaned ? `${header}\n${cleaned}` : cleaned;
}

/**
 * @param {RagChunkInput} left
 * @param {RagChunkInput} right
 * @returns {RagChunkInput | null}
 */
function mergeRagChunks(left, right) {
  const leftPath = Array.isArray(left.sectionPath) ? left.sectionPath.join('\u001f') : '';
  const rightPath = Array.isArray(right.sectionPath) ? right.sectionPath.join('\u001f') : '';
  if (left.sectionId !== right.sectionId || leftPath !== rightPath) {
    return null;
  }
  const body = `${ragChunkBody(left.text)}\n\n${ragChunkBody(right.text)}`.trim();
  if (!fitsChunkLimit(body)) return null;
  const header = left.text.match(/^\[(?:Paper|Section):[^\n]*\]/u)?.[0];
  return {
    ...left,
    text: header ? `${header}\n${body}` : body,
    endOffset: right.endOffset,
  };
}

/**
 * @param {RagChunkInput[]} chunks
 * @param {ReadonlySet<string>} [titleBlockIds]
 * @returns {RagChunkInput[]}
 */
function postProcessRagChunks(chunks, titleBlockIds = new Set()) {
  const kept = chunks
    .map((chunk) => ({ ...chunk, text: stripDiscardableRagLines(chunk.text) }))
    .filter((chunk) => chunk.text.length > 0 && !isDiscardableRagFragment(chunk.text));
  /** @type {RagChunkInput[]} */
  const folded = [];

  for (let index = 0; index < kept.length; index += 1) {
    const current = kept[index];
    const isOrphanTitle = current.blockId !== undefined && current.blockId !== null && titleBlockIds.has(current.blockId);
    const next = kept[index + 1];
    if (isOrphanTitle && next) {
      const merged = mergeRagChunks(current, next);
      if (merged) {
        folded.push({
          ...merged,
          chunkId: next.chunkId,
          blockId: next.blockId,
          startOffset: next.startOffset,
        });
        index += 1;
        continue;
      }
    }
    folded.push(current);
  }

  /** @type {RagChunkInput[]} */
  const merged = [];
  for (const chunk of folded) {
    const previous = merged[merged.length - 1];
    if (previous && ragChunkBody(chunk.text).length < 120) {
      const combined = mergeRagChunks(previous, chunk);
      if (combined) {
        merged[merged.length - 1] = combined;
        continue;
      }
    }
    merged.push(chunk);
  }

  return merged.map((chunk, index) => ({ ...chunk, chunkIndex: index }));
}

/**
 * @param {string} text
 * @returns {string}
 */
function wrapEquationMarkdown(text) {
  const trimmed = normalizeChunkText(text);
  if (!trimmed) return '';
  if (/^\$\$[\s\S]*\$\$$/.test(trimmed) || /^\\\[[\s\S]*\\\]$/.test(trimmed)) {
    return trimmed;
  }
  return `$$\n${trimmed}\n$$`;
}

/** @param {string} text */
function isVariableExplanationText(text) {
  return /^(?:where|in which|here,|with\b|式中|其中)/i.test(text.trim());
}

/**
 * @param {string} prevText
 * @param {string} nextText
 * @returns {string}
 */
function joinContinuationPair(prevText, nextText) {
  const left = prevText.trimEnd();
  const right = nextText.trimStart();
  if (!left) return right;
  if (!right) return left;
  return joinHyphenatedBreak(left, right);
}

/**
 * @typedef {{
 *   block: MineruBlockLike;
 *   text: string;
 *   pageIndex: number | null;
 *   sectionId: string | null;
 *   sectionPath: string[] | null;
 *   kind: 'title' | 'table' | 'equation' | 'caption' | 'prose';
 * }} MineruChunkCandidate
 */

/**
 * @param {MineruChunkCandidate[]} items
 * @returns {string}
 */
function joinRagBufferTexts(items) {
  if (items.length === 0) return '';
  let combined = items[0].text;
  for (let index = 1; index < items.length; index += 1) {
    const prev = items[index - 1];
    const current = items[index];
    if (
      current.kind === 'prose' &&
      prev.kind === 'prose' &&
      current.block.continuationOfBlockId &&
      current.block.continuationOfBlockId === prev.block.blockId
    ) {
      combined = joinContinuationPair(combined, current.text);
    } else {
      combined = `${combined}\n\n${current.text}`;
    }
  }
  return combined;
}

/**
 * Build MinerU RAG chunks matching `src/features/reader/readerRag.ts:buildMineruRagChunks`.
 *
 * @param {MineruBlockLike[]} blocks
 * @param {{ paperTitle?: string }} [options]
 * @returns {RagChunkInput[]}
 */
function buildMineruRagChunks(blocks, options = {}) {
  const paperTitle = typeof options?.paperTitle === 'string' ? options.paperTitle.trim() : '';
  /** @type {Array<{ level: number; title: string }>} */
  const headingStack = [];
  /** @type {string | null} */
  let sectionId = null;

  /** @type {MineruChunkCandidate[]} */
  const entries = [];

  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (!block || isPageDecorationBlockType(block.type)) {
      continue;
    }

    const level = block.type === 'title' ? (extractMineruHeadingLevel(block) ?? 1) : null;
    if (level !== null) {
      while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= level) {
        headingStack.pop();
      }
      const title = normalizeChunkText(extractMineruHeadingText(block)) || block.blockId;
      headingStack.push({ level, title });
      sectionId = block.blockId;
    }

    const sectionPath = headingStack.length > 0 ? headingStack.map((entry) => entry.title) : null;
    const pageIndex = Number.isFinite(block.pageIndex) ? block.pageIndex : null;
    const rawText = extractTextFromMineruBlock(block);
    const normalized = normalizeChunkText(rawText);

    if (!normalized) continue;

    /** @type {MineruChunkCandidate['kind']} */
    const kind =
      level !== null || block.type === 'title'
        ? 'title'
        : block.type === 'table'
          ? 'table'
          : block.type === 'equation'
            ? 'equation'
            : block.type === 'image' || block.type === 'caption'
              ? 'caption'
              : 'prose';

    entries.push({
      block,
      text: kind === 'equation' ? wrapEquationMarkdown(normalized) : normalized,
      pageIndex,
      sectionId,
      sectionPath,
      kind,
    });
  }

  /** @type {RagChunkInput[]} */
  const output = [];
  /** @type {MineruChunkCandidate[]} */
  let buffer = [];

  /**
   * @param {RagChunkInput} chunk
   * @param {string | null} targetSectionId
   * @param {string[] | null} targetSectionPath
   */
  const pushWithSection = (chunk, targetSectionId, targetSectionPath) => {
    output.push(
      attachChunkMetadataHeader(
        { ...chunk, sectionId: targetSectionId, sectionPath: targetSectionPath },
        paperTitle,
      ),
    );
  };

  const flushBuffer = () => {
    if (buffer.length === 0) return;

    const first = buffer[0];
    const hasEquation = buffer.some((item) => item.kind === 'equation');
    const hasProse = buffer.some((item) => item.kind === 'prose');
    const primaryEquation = buffer.find((item) => item.kind === 'equation');
    const anchor = primaryEquation ?? first;
    const sectionPrefix =
      !paperTitle && hasEquation && !hasProse && anchor.sectionPath && anchor.sectionPath.length > 0
        ? `[Section: ${anchor.sectionPath[anchor.sectionPath.length - 1]}]\n`
        : '';
    const combinedText = `${sectionPrefix}${joinRagBufferTexts(buffer)}`;
    const prefix = `mineru:${anchor.block.blockId}`;

    if (fitsChunkLimit(combinedText)) {
      const chunk = buildBlockScopedChunk(prefix, combinedText, anchor.pageIndex, anchor.block.blockId);
      if (chunk) {
        pushWithSection(chunk, anchor.sectionId, anchor.sectionPath);
      }
    } else {
      splitTextIntoChunks(prefix, combinedText, anchor.pageIndex, anchor.block.blockId).forEach((chunk) => {
        pushWithSection(chunk, anchor.sectionId, anchor.sectionPath);
      });
    }

    buffer = [];
  };

  for (const entry of entries) {
    if (entry.kind === 'title' || entry.kind === 'table') {
      flushBuffer();
      const prefix = `mineru:${entry.block.blockId}`;
      if (entry.kind === 'table') {
        splitTableTextIntoChunks(prefix, entry.text, entry.pageIndex, entry.block.blockId).forEach((chunk) => {
          pushWithSection(chunk, entry.sectionId, entry.sectionPath);
        });
      } else if (fitsChunkLimit(entry.text)) {
        const chunk = buildBlockScopedChunk(prefix, entry.text, entry.pageIndex, entry.block.blockId);
        if (chunk) {
          pushWithSection(chunk, entry.sectionId, entry.sectionPath);
        }
      } else {
        splitTextIntoChunks(prefix, entry.text, entry.pageIndex, entry.block.blockId).forEach((chunk) => {
          pushWithSection(chunk, entry.sectionId, entry.sectionPath);
        });
      }
      continue;
    }

    if (buffer.length === 0) {
      buffer.push(entry);
      continue;
    }

    const prev = buffer[buffer.length - 1];
    const sameSection = prev.sectionId === entry.sectionId;
    let lastEquationIndex = -1;
    for (let idx = buffer.length - 1; idx >= 0; idx -= 1) {
      if (buffer[idx].kind === 'equation') {
        lastEquationIndex = idx;
        break;
      }
    }
    const bufferHasEquation = lastEquationIndex >= 0;
    const hasTrailingProseAfterEq =
      bufferHasEquation && buffer.slice(lastEquationIndex + 1).some((item) => item.kind === 'prose');
    const bufferHasCaptionOnly = buffer.every((item) => item.kind === 'caption');
    const isDirectContinuation =
      entry.kind === 'prose' &&
      prev.kind === 'prose' &&
      Boolean(
        entry.block.continuationOfBlockId &&
          entry.block.continuationOfBlockId === prev.block.blockId,
      );
    const currentText = joinRagBufferTexts(buffer);
    const currentLen = currentText.length;
    const combinedPreview = joinRagBufferTexts([...buffer, entry]);
    const combinedLen = combinedPreview.length;
    const combinedTokens = estimateRagTokens(combinedPreview);

    let canMerge = false;
    if (sameSection && combinedLen <= DEFAULT_CHUNK_SIZE && combinedTokens <= DEFAULT_CHUNK_MAX_TOKENS) {
      if (isDirectContinuation) {
        canMerge = true;
      } else if (entry.kind === 'caption' && bufferHasCaptionOnly) {
        canMerge = true;
      } else if (entry.kind === 'equation' && !bufferHasCaptionOnly) {
        canMerge = (bufferHasEquation && !hasTrailingProseAfterEq) || currentLen <= MAX_LEAD_IN_MERGE_CHARS;
      } else if (entry.kind === 'prose') {
        if (bufferHasEquation) {
          canMerge =
            !hasTrailingProseAfterEq &&
            (isVariableExplanationText(entry.text) || entry.text.length <= MAX_LEAD_IN_MERGE_CHARS);
        } else if (!bufferHasCaptionOnly) {
          canMerge =
            (currentLen < 260 || entry.text.length < 220) &&
            combinedLen <= SOFT_MERGE_CHUNK_TARGET &&
            combinedTokens <= SOFT_MERGE_MAX_TOKENS;
        }
      }
    }

    if (canMerge) {
      buffer.push(entry);
    } else {
      flushBuffer();
      buffer.push(entry);
    }
  }

  flushBuffer();

  const titleBlockIds = new Set(entries.filter((entry) => entry.kind === 'title').map((entry) => entry.block.blockId));
  return postProcessRagChunks(output, titleBlockIds);
}

/**
 * Build PDF text RAG chunks matching `src/features/reader/readerRag.ts:buildPdfRagChunks`.
 *
 * @param {string} documentText
 * @param {{ paperTitle?: string }} [options]
 * @returns {RagChunkInput[]}
 */
function buildPdfRagChunks(documentText, options = {}) {
  const paperTitle = typeof options?.paperTitle === 'string' ? options.paperTitle.trim() : '';
  const source = typeof documentText === 'string' ? documentText : '';
  const sections = source
    .split(/(?=^# Page[ \t]+[1-9]\d*[ \t]*\r?$)/m)
    .map((section) => {
      const match = section.match(/^# Page[ \t]+([1-9]\d*)[ \t]*(?:\r?\n|$)([\s\S]*)$/);
      return {
        pageIndex: match ? Number(match[1]) - 1 : null,
        text: match ? match[2] : section,
      };
    })
    .filter((section) => section.text.trim().length > 0);

  const chunks = sections.flatMap((section, index) =>
    splitTextIntoChunks(`pdf:${index}`, section.text, section.pageIndex).map((chunk) =>
      attachChunkMetadataHeader(
        {
          ...chunk,
          sectionId: section.pageIndex === null ? null : `page:${section.pageIndex}`,
          sectionPath: section.pageIndex === null ? null : [`Page ${section.pageIndex + 1}`],
        },
        paperTitle,
      ),
    ),
  );
  return postProcessRagChunks(chunks);
}

/**
 * Format extracted PDF pages (`[{ pageNumber, text }]`) into the exact
 * `# Page N\n<text>` document text consumed by `buildPdfRagChunks`.
 * @param {Array<{ pageNumber: number; text: string }>} pages
 * @returns {string}
 */
function formatPdfPagesAsDocumentText(pages) {
  /** @type {string[]} */
  const formatted = [];
  for (const page of Array.isArray(pages) ? pages : []) {
    const cleaned = typeof page?.text === 'string' ? page.text.trim() : '';
    const pageNumber = Number(page?.pageNumber);
    if (cleaned && Number.isInteger(pageNumber) && pageNumber >= 1) {
      formatted.push(`# Page ${pageNumber}\n${cleaned}`);
    }
  }
  return formatted.join('\n\n');
}

/**
 * Deduplicate chunks by `(pageIndex, blockId, textSignature)` and re-index `chunkIndex`.
 * Matches `src/features/reader/readerRag.ts:uniqueChunks`.
 * @param {RagChunkInput[]} chunks
 * @returns {RagChunkInput[]}
 */
function uniqueChunks(chunks) {
  const seen = new Set();
  return chunks
    .filter((chunk) => {
      const signature = `${chunk.pageIndex ?? 'na'}::${chunk.blockId ?? 'na'}::${textSignature(chunk.text)}`;
      if (seen.has(signature)) return false;
      seen.add(signature);
      return true;
    })
    .map((chunk, index) => ({
      ...chunk,
      chunkIndex: index,
    }));
}

/**
 * Synthesize `mineruDocumentText` from normalized MinerU blocks when `full.md` is absent.
 * @param {MineruBlockLike[]} blocks
 * @returns {string}
 */
function buildMineruDocumentText(blocks) {
  /** @type {string[]} */
  const parts = [];
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (!block || isPageDecorationBlockType(block.type)) continue;
    const text = normalizeChunkText(extractTextFromMineruBlock(block));
    if (text) parts.push(text);
  }
  return parts.join('\n\n');
}

/**
 * Normalize a MinerU block bbox `[x0, y0, x1, y1]` onto the canonical 1000x1000
 * page scale (converting PDF-point coordinates when `bboxCoordinateSystem === 'pdf'`
 * and `bboxPageSize` is available).
 *
 * @param {unknown} rawBbox
 * @param {unknown} [bboxCoordinateSystem]
 * @param {unknown} [bboxPageSize]
 * @returns {[number, number, number, number] | null}
 */
function normalizeHeadingBbox(rawBbox, bboxCoordinateSystem, bboxPageSize) {
  if (!Array.isArray(rawBbox) || rawBbox.length !== 4) return null;
  const x0 = Number(rawBbox[0]);
  const y0 = Number(rawBbox[1]);
  const x1 = Number(rawBbox[2]);
  const y1 = Number(rawBbox[3]);
  if (![x0, y0, x1, y1].every(Number.isFinite) || x1 <= x0 || y1 <= y0) return null;

  if (
    bboxCoordinateSystem === 'pdf' &&
    Array.isArray(bboxPageSize) &&
    bboxPageSize.length >= 2 &&
    Number(bboxPageSize[0]) > 0 &&
    Number(bboxPageSize[1]) > 0
  ) {
    const pw = Number(bboxPageSize[0]);
    const ph = Number(bboxPageSize[1]);
    return [
      Number(((x0 / pw) * 1000).toFixed(2)),
      Number(((y0 / ph) * 1000).toFixed(2)),
      Number(((x1 / pw) * 1000).toFixed(2)),
      Number(((y1 / ph) * 1000).toFixed(2)),
    ];
  }
  return [x0, y0, x1, y1];
}

/**
 * Compute wrap-corrected single-line height from a MinerU heading bbox and text.
 * Multi-line wrapped titles (e.g., 2-line Stewart Calculus chapters with bboxH=86
 * vs 1-line chapters with bboxH=42) collapse into the same single-line height cluster.
 *
 * @param {[number, number, number, number] | null | undefined} bbox
 * @param {string} title
 * @returns {{ lineHeight: number | null; bboxHeight: number | null; estimatedLines: number }}
 */
function estimateHeadingLineHeight(bbox, title) {
  if (!Array.isArray(bbox) || bbox.length !== 4) {
    return { lineHeight: null, bboxHeight: null, estimatedLines: 1 };
  }
  const bw = Number(bbox[2]) - Number(bbox[0]);
  const bh = Number(bbox[3]) - Number(bbox[1]);
  if (!Number.isFinite(bw) || !Number.isFinite(bh) || bw <= 0 || bh <= 0) {
    return { lineHeight: null, bboxHeight: null, estimatedLines: 1 };
  }

  const rawText = typeof title === 'string' ? title : String(title ?? '');
  const explicitLines = rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean).length;
  const cleaned = rawText.replace(/\s+/g, ' ').trim();

  let cjkCount = 0;
  for (let i = 0; i < cleaned.length; i += 1) {
    const code = cleaned.charCodeAt(i);
    if (code >= 0x2e80 && code <= 0x9fff) cjkCount += 1;
  }
  const nonCjkCount = cleaned.length - cjkCount;
  const charUnits = cjkCount + nonCjkCount * 0.55;

  let estimatedLines = Math.max(1, explicitLines);
  if (estimatedLines === 1 && bh > 26 && charUnits > 6) {
    // Check whether a single line at height `bh` would overflow `bw`, or if `bh` is abnormally tall (>58).
    const singleLineNeed = charUnits * bh * 0.52;
    if (singleLineNeed > bw * 1.35 || bh >= 58) {
      let bestK = 1;
      let bestScore = Number.POSITIVE_INFINITY;
      for (let k = 1; k <= 5; k += 1) {
        const candidateH = bh / k;
        if (candidateH < 10) break;
        const neededPerLine = (charUnits / k) * candidateH * 0.52;
        const overflowPenalty = neededPerLine > bw * 1.25 ? (neededPerLine / bw) * 40 : 0;
        const heightPenalty = candidateH > 54 ? (candidateH - 54) * 2.2 : 0;
        const underfillPenalty = k > 1 && neededPerLine < bw * 0.22 ? 25 : 0;
        const score = overflowPenalty + heightPenalty + underfillPenalty + (k - 1) * 4;
        if (score < bestScore) {
          bestScore = score;
          bestK = k;
        }
      }
      estimatedLines = bestK;
    }
  }

  return {
    lineHeight: Number((bh / estimatedLines).toFixed(2)),
    bboxHeight: Number(bh.toFixed(2)),
    estimatedLines,
  };
}

/**
 * Extract MinerU heading descriptors for `upsertDocumentStructure` / `longDocOutline.cjs`,
 * preserving normalized `bbox` and wrap-corrected `lineHeight`.
 * @param {MineruBlockLike[]} blocks
 * @returns {Array<{
 *   title: string;
 *   level: number;
 *   pageIndex: number | null;
 *   pageNumber: number | null;
 *   blockId: string;
 *   bbox?: [number, number, number, number];
 *   lineHeight?: number;
 *   bboxHeight?: number;
 *   estimatedLines?: number;
 * }>}
 */
function buildMineruHeadings(blocks) {
  /** @type {Array<{
   *   title: string;
   *   level: number;
   *   pageIndex: number | null;
   *   pageNumber: number | null;
   *   blockId: string;
   *   bbox?: [number, number, number, number];
   *   lineHeight?: number;
   *   bboxHeight?: number;
   *   estimatedLines?: number;
   * }>} */
  const headings = [];
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (!block || isPageDecorationBlockType(block.type)) continue;
    const level = block.type === 'title' ? (extractMineruHeadingLevel(block) ?? 1) : null;
    if (level === null) continue;
    const rawHeadingText = extractMineruHeadingText(block);
    const title = normalizeChunkText(rawHeadingText);
    if (!title) continue;
    const pageIndex = Number.isInteger(block.pageIndex) && block.pageIndex >= 0 ? block.pageIndex : null;
    const rawBbox = /** @type {any} */ (block).bbox ?? /** @type {any} */ (block)?.content?.bbox;
    const normalizedBbox = normalizeHeadingBbox(
      rawBbox,
      /** @type {any} */ (block).bboxCoordinateSystem,
      /** @type {any} */ (block).bboxPageSize,
    );
    const geom = estimateHeadingLineHeight(normalizedBbox, rawHeadingText || title);
    headings.push({
      title,
      level,
      pageIndex,
      pageNumber: pageIndex === null ? null : pageIndex + 1,
      blockId: block.blockId,
      ...(normalizedBbox ? { bbox: normalizedBbox } : {}),
      ...(geom.lineHeight !== null ? { lineHeight: geom.lineHeight } : {}),
      ...(geom.bboxHeight !== null ? { bboxHeight: geom.bboxHeight } : {}),
      ...(geom.estimatedLines > 1 ? { estimatedLines: geom.estimatedLines } : {}),
    });
  }
  return headings;
}

/**
 * Extract normalized MinerU table bounding boxes per page so Tier 3 heading
 * extraction can exclude false headings inside two-column/dense tables.
 *
 * @param {MineruBlockLike[]} blocks
 * @returns {Array<{ pageIndex: number; bbox: [number, number, number, number]; blockId?: string }>}
 */
function buildMineruTableBboxes(blocks) {
  /** @type {Array<{ pageIndex: number; bbox: [number, number, number, number]; blockId?: string }>} */
  const tables = [];
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (!block || block.type !== 'table') continue;
    const pageIndex = Number.isInteger(block.pageIndex) && block.pageIndex >= 0 ? block.pageIndex : null;
    if (pageIndex === null) continue;
    const rawBbox = /** @type {any} */ (block).bbox ?? /** @type {any} */ (block)?.content?.bbox;
    const normalizedBbox = normalizeHeadingBbox(
      rawBbox,
      /** @type {any} */ (block).bboxCoordinateSystem,
      /** @type {any} */ (block).bboxPageSize,
    );
    if (!normalizedBbox) continue;
    tables.push({
      pageIndex,
      bbox: normalizedBbox,
      ...(block.blockId ? { blockId: block.blockId } : {}),
    });
  }
  return tables;
}

/**
 * Flatten raw MinerU JSON payload (`content_list_v2`, `content_list`, or `middle.json`)
 * into positioned blocks suitable for `buildMineruRagChunks`.
 * @param {unknown} parsedJson
 * @returns {Array<MineruBlockLike & { blockIndex: number }>}
 */
function flattenRawMineruJsonToBlocks(parsedJson) {
  const flattened = flattenNormalizedMineruPages(normalizeMineruJsonPages(parsedJson));
  return flattened.map((entry) => ({
    ...entry.block,
    blockId: entry.blockId,
    pageIndex: entry.pageIndex,
    blockIndex: entry.blockIndex,
  }));
}

/**
 * Prepare deterministic RAG sources (`mineru-markdown` and/or `pdf-text`) for a document,
 * producing desktop-identical `chunkId` and `sourceSignature` values.
 *
 * @param {{
 *   documentKey: string;
 *   title?: string;
 *   ragSourceMode?: string;
 *   mineruBlocks?: MineruBlockLike[];
 *   mineruDocumentText?: string;
 *   pdfDocumentText?: string;
 * }} input
 * @returns {PreparedRagDocument}
 */
function prepareRagDocument(input) {
  const documentKey = typeof input?.documentKey === 'string' ? input.documentKey.trim() : '';
  const title = typeof input?.title === 'string' ? input.title.trim() : '';
  const sourceMode = typeof input?.ragSourceMode === 'string' && input.ragSourceMode.trim()
    ? input.ragSourceMode.trim()
    : 'mineru-preferred';
  const wantMineru = sourceMode === 'mineru-markdown' || sourceMode === 'hybrid' || sourceMode === 'mineru-preferred';
  const wantPdf = sourceMode === 'pdf-text' || sourceMode === 'hybrid' || sourceMode === 'mineru-preferred';

  /** @type {PreparedRagSource[]} */
  const sources = [];
  let mineruReady = false;

  if (wantMineru) {
    const blocks = Array.isArray(input?.mineruBlocks) ? input.mineruBlocks : [];
    const rawMineruText = typeof input?.mineruDocumentText === 'string' && input.mineruDocumentText.trim()
      ? input.mineruDocumentText
      : buildMineruDocumentText(blocks);
    const mineruSourceText = normalizeChunkText(rawMineruText);
    const mineruChunks = uniqueChunks(
      buildMineruRagChunks(blocks, { paperTitle: title }),
    );

    if (mineruSourceText && mineruChunks.length > 0) {
      mineruReady = true;
      sources.push({
        sourceType: 'mineru-markdown',
        sourceSignature: computeSourceSignature(mineruSourceText, {
          extractorVersion: MINERU_RAG_EXTRACTOR_VERSION,
          alreadyNormalized: true,
        }),
        sha256Signature: computeSourceSignature(mineruSourceText, {
          extractorVersion: MINERU_RAG_EXTRACTOR_VERSION,
          algorithm: 'sha256',
          alreadyNormalized: true,
        }),
        extractorVersion: MINERU_RAG_EXTRACTOR_VERSION,
        chunks: mineruChunks,
      });
    }
  }

  if (wantPdf && (sourceMode !== 'mineru-preferred' || !mineruReady)) {
    const rawPdfText = typeof input?.pdfDocumentText === 'string' ? input.pdfDocumentText : '';
    const pdfSourceText = normalizeChunkText(rawPdfText);
    const pdfChunks = uniqueChunks(
      buildPdfRagChunks(rawPdfText, { paperTitle: title }),
    );

    if (pdfSourceText && pdfChunks.length > 0) {
      sources.push({
        sourceType: 'pdf-text',
        sourceSignature: computeSourceSignature(pdfSourceText, {
          extractorVersion: MINERU_RAG_EXTRACTOR_VERSION,
          alreadyNormalized: true,
        }),
        sha256Signature: computeSourceSignature(pdfSourceText, {
          extractorVersion: MINERU_RAG_EXTRACTOR_VERSION,
          algorithm: 'sha256',
          alreadyNormalized: true,
        }),
        extractorVersion: null,
        chunks: pdfChunks,
      });
    }
  }

  return {
    documentKey,
    title,
    sources,
  };
}

module.exports = {
  DEFAULT_CHUNK_MAX_TOKENS,
  DEFAULT_CHUNK_OVERLAP,
  DEFAULT_CHUNK_SIZE,
  MAX_HEADER_SECTION_CHARS,
  MAX_HEADER_TITLE_CHARS,
  MAX_LEAD_IN_MERGE_CHARS,
  MINERU_RAG_EXTRACTOR_VERSION,
  MIN_SOFT_BREAK_RATIO,
  SOFT_MERGE_CHUNK_TARGET,
  SOFT_MERGE_MAX_TOKENS,
  attachChunkMetadataHeader,
  buildBlockScopedChunk,
  buildMineruDocumentText,
  buildMineruHeadings,
  buildMineruRagChunks,
  buildMineruTableBboxes,
  buildPdfRagChunks,
  computeSha256Hex,
  computeSourceSignature,
  estimateHeadingLineHeight,
  estimateRagTokens,
  extractMineruHeadingLevel,
  extractMineruHeadingText,
  extractTextFromMineruBlock,
  findProtectedMathSpans,
  fitsChunkLimit,
  flattenRawMineruJsonToBlocks,
  formatChunkMetadataHeader,
  formatPdfPagesAsDocumentText,
  htmlTableToMarkdown,
  normalizeChunkText,
  normalizeHeadingBbox,
  postProcessRagChunks,
  prepareRagDocument,
  splitTableTextIntoChunks,
  splitTextIntoChunks,
  splitTextWithOverlap,
  textSignature,
  uniqueChunks,
};
