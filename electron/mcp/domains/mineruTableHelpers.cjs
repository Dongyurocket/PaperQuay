'use strict';

const { computeBlockFingerprintFromParts } = require('../../../src/shared/parseEditFingerprint.cjs');
const { getUnpatchedMineruBlockContent } = require('../../../src/shared/pdfjsBlockRepairCore.cjs');
const { sanitizeHeadingTextLite } = require('../../../src/shared/typographyNormalize.cjs');
const { decodeHtmlEntities } = require('../../../src/shared/htmlEntities.cjs');
const { cleanString } = require('./shared.cjs');

/** @param {any} block */
function blockFootnoteText(block) {
  const content = block?.content && typeof block.content === 'object' ? block.content : {};
  for (const key of ['image_footnote', 'chart_footnote', 'table_footnote', 'footnote']) {
    const value = content[key] ?? block?.[key];
    if (Array.isArray(value)) {
      const text = value
        .map((item) => (typeof item === 'string' ? item : item?.content))
        .map((item) => (typeof item === 'string' ? item.trim() : ''))
        .filter(Boolean)
        .join(' ');
      if (text) return text;
    } else if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return '';
}

/** @param {any} block */
function blockCaptionText(block) {
  const content = block?.content && typeof block.content === 'object' ? block.content : {};
  for (const key of ['image_caption', 'chart_caption', 'table_caption', 'caption']) {
    const value = content[key] ?? block?.[key];
    if (Array.isArray(value)) {
      const text = value
        .map((item) => (typeof item === 'string' ? item : item?.content))
        .map((item) => (typeof item === 'string' ? item.trim() : ''))
        .filter(Boolean)
        .join(' ');
      if (text) return text;
    } else if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return '';
}

/** @param {any} block */
function blockHeadingLevel(block) {
  const content = block?.content && typeof block.content === 'object' ? block.content : {};
  const candidates = [content.text_level, content.level, block?.text_level, block?.level];
  for (const candidate of candidates) {
    const level = Number(candidate);
    if (Number.isFinite(level) && level > 0) return Math.min(Math.round(level), 6);
  }
  return null;
}

/** @param {any} block */
function blockHeadingText(block) {
  const content = block?.content && typeof block.content === 'object' ? block.content : {};
  // content_list_v2 的标题放在 content.title_content[]，元素可能是字符串或 {content}。
  if (Array.isArray(content.title_content)) {
    const joined = content.title_content
      .map((/** @type {any} */ item) => (typeof item === 'string' ? item : item?.content))
      .filter((/** @type {any} */ item) => typeof item === 'string' && item.trim())
      .join(' ')
      .trim();
    if (joined) return joined;
  }
  for (const candidate of [content.text, content.title, block?.text, block?.title]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return '';
}

/** @param {any} block */
function extractBlockTableHtml(block) {
  const content = block?.content && typeof block.content === 'object' ? block.content : {};
  for (const candidate of [content.html, content.table_body, block?.html, block?.table_body]) {
    if (typeof candidate === 'string' && /<table\b[^>]*>[\s\S]*<\/table\s*>/i.test(candidate)) {
      return candidate;
    }
  }
  return '';
}

/**
 * @param {string} attrs
 * @param {string} name
 */
function parsePositiveSpanAttr(attrs, name) {
  const match = String(attrs || '').match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|(\\d+))`, 'i'));
  const raw = match ? (match[1] ?? match[2] ?? match[3] ?? '') : '';
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 1) return 1;
  return Math.min(parsed, 64);
}

/** @param {unknown} value */
function stripHtmlText(value) {
  return decodeHtmlEntities(
    String(value || '')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim();
}

/** @param {unknown} value */
function normalizeTableCellForFingerprint(value) {
  const next = String(value || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<sup\b[^>]*>([\s\S]*?)<\/sup>/gi, (_m, inner) => {
      const cleaned = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
      return cleaned ? `\uE200${cleaned}\uE201` : '';
    })
    .replace(/<sub\b[^>]*>([\s\S]*?)<\/sub>/gi, (_m, inner) => {
      const cleaned = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
      return cleaned ? `\uE202${cleaned}\uE203` : '';
    })
    .replace(/<[^>]+>/g, ' ');
  return decodeHtmlEntities(next)
    .replace(/\s+/g, ' ')
    .replace(/\s+([\uE200\uE202])/g, (_m, marker) => marker)
    .replace(/\uE200([^\uE201]*)\uE201/g, '<sup>$1</sup>')
    .replace(/\uE202([^\uE203]*)\uE203/g, '<sub>$1</sub>')
    .replace(/\r?\n/g, ' ')
    .trim()
    .replace(/\|/g, '\\|');
}

/**
 * @param {string} html
 * @returns {string}
 */
function simpleHtmlTableToMarkdown(html) {
  const source = typeof html === 'string' ? html.trim() : '';
  if (!source) return '';

  /** @type {string[]} */
  const tables = [];
  /** @type {number[]} */
  const tableStack = [];
  for (const match of source.matchAll(/<\/?table\b[^>]*>/gi)) {
    const idx = match.index ?? 0;
    if (!/^<\//.test(match[0])) tableStack.push(idx);
    else if (tableStack.length) {
      const start = /** @type {number} */ (tableStack.pop());
      if (!tableStack.length) tables.push(source.slice(start, idx + match[0].length));
    }
  }
  if (tables.length > 1) return tables.map(simpleHtmlTableToMarkdown).join('\n\n');
  const tableHtml = tables[0] ?? source;

  /** @type {Array<Array<{ attrs: string; content: string }>>} */
  const rowMatches = [];
  let tableDepth = 0;
  /** @type {Array<{ attrs: string; content: string }> | null} */
  let rowCells = null;
  /** @type {{ attrs: string; content: string } | null} */
  let cell = null;
  let cellStart = 0;
  for (const match of tableHtml.matchAll(/<\/?(?:table|tr|th|td)\b[^>]*>/gi)) {
    const idx = match.index ?? 0;
    const tag = match[0].match(/^<(\/?)(\w+)/);
    if (!tag) continue;
    const closing = Boolean(tag[1]);
    const name = tag[2].toLowerCase();
    if (name === 'table') {
      tableDepth += closing ? -1 : 1;
      continue;
    }
    if (tableDepth !== (tables.length ? 1 : 0)) continue;
    if (name === 'tr') {
      if (!closing) { rowCells = []; rowMatches.push(rowCells); }
      else rowCells = null;
    } else if (!closing && rowCells) {
      cell = { attrs: match[0], content: '' };
      rowCells.push(cell);
      cellStart = idx + match[0].length;
    } else if (closing && cell) {
      cell.content = tableHtml.slice(cellStart, idx);
      cell = null;
    }
  }
  if (rowMatches.length === 0) return normalizeTableCellForFingerprint(tableHtml);

  /** @type {Array<Array<string | undefined>>} */
  const grid = [];
  let logicalRowIndex = 0;
  for (const cellMatches of rowMatches) {
    if (!grid[logicalRowIndex]) grid[logicalRowIndex] = [];
    const row = grid[logicalRowIndex];
    let colCursor = 0;

    for (const cellMatch of cellMatches) {
      let rawCell = cellMatch.content;
      /** @type {number[]} */
      const nestedStack = [];
      /** @type {Array<[number, number]>} */
      const nestedRanges = [];
      for (const nested of rawCell.matchAll(/<\/?table\b[^>]*>/gi)) {
        const idx = nested.index ?? 0;
        if (!/^<\//.test(nested[0])) nestedStack.push(idx);
        else if (nestedStack.length) {
          const start = /** @type {number} */ (nestedStack.pop());
          if (!nestedStack.length) nestedRanges.push([start, idx + nested[0].length]);
        }
      }
      for (const [start, end] of nestedRanges.reverse()) {
        const compact = simpleHtmlTableToMarkdown(rawCell.slice(start, end))
          .split('\n')
          .filter((line) => !/^\|[\s|:-]+\|$/.test(line))
          .map((line) => line.replace(/^\|\s*|\s*\|$/g, '').replace(/ \| /g, ', '))
          .join(' / ');
        rawCell = `${rawCell.slice(0, start)} ${compact} ${rawCell.slice(end)}`;
      }

      while (row[colCursor] !== undefined) colCursor += 1;
      const colspan = parsePositiveSpanAttr(cellMatch.attrs, 'colspan');
      const rowspan = parsePositiveSpanAttr(cellMatch.attrs, 'rowspan');
      const cellText = normalizeTableCellForFingerprint(rawCell);

      for (let r = 0; r < rowspan; r += 1) {
        const targetRowIndex = logicalRowIndex + r;
        if (!grid[targetRowIndex]) grid[targetRowIndex] = [];
        for (let c = 0; c < colspan; c += 1) {
          const targetCol = colCursor + c;
          if (grid[targetRowIndex][targetCol] === undefined) {
            grid[targetRowIndex][targetCol] = r === 0 && c === 0 ? cellText : '';
          }
        }
      }
      colCursor += colspan;
    }
    logicalRowIndex += 1;
  }

  const denseRows = grid.slice(0, rowMatches.length);
  if (denseRows.length === 0) return normalizeTableCellForFingerprint(tableHtml);
  const columnCount = denseRows.reduce((max, row) => Math.max(max, row.length), 1);
  if (columnCount <= 0) return normalizeTableCellForFingerprint(tableHtml);

  const normalizedRows = denseRows.map((row) =>
    Array.from({ length: columnCount }, (_, colIndex) => row[colIndex] ?? ''),
  );
  /** @param {string[]} cells */
  const formatRow = (cells) => `| ${cells.join(' | ')} |`;
  const separator = `| ${Array.from({ length: columnCount }, () => '---').join(' | ')} |`;
  const [headerRow, ...bodyRows] = normalizedRows;
  return [formatRow(headerRow), separator, ...bodyRows.map(formatRow)].join('\n');
}

/**
 * @param {any} item
 * @returns {string}
 */
function renderSpanItemWithInlineMath(item) {
  if (typeof item === 'string') return item;
  if (!item || typeof item !== 'object') return '';
  const type = typeof item.type === 'string' ? item.type.toLowerCase() : '';
  if (type === 'equation_inline' || type === 'inline_equation') {
    const rawMath = String(item.content ?? item.latex ?? item.text ?? '').trim().replace(/^\$+/, '').replace(/\$+$/, '').trim();
    return rawMath ? `$${rawMath}$` : '';
  }
  if (type.includes('equation')) {
    const rawMath = String(item.content ?? item.latex ?? item.text ?? '').trim().replace(/^\$+/, '').replace(/\$+$/, '').trim();
    return rawMath ? `$$\n${rawMath}\n$$` : '';
  }
  const inner = item.content ?? item.text ?? item.value;
  if (typeof inner === 'string') return inner;
  if (Array.isArray(inner)) return inner.map(renderSpanItemWithInlineMath).join('');
  return '';
}

/**
 * @param {any} block
 * @param {string[]} keys
 * @returns {string[]}
 */
function collectTypedFieldTextVariants(block, keys) {
  const content = block?.content && typeof block.content === 'object' ? block.content : {};
  /** @type {Set<string>} */
  const variants = new Set();
  for (const key of keys) {
    const value = content[key] ?? block?.[key];
    if (typeof value === 'string' && value.trim()) {
      variants.add(value.trim());
      variants.add(sanitizeHeadingTextLite(value.trim()));
      break;
    }
    if (Array.isArray(value)) {
      const renderedSpans = value.map(renderSpanItemWithInlineMath).filter((part) => typeof part === 'string' && part.length > 0);
      if (renderedSpans.length === 0) continue;
      for (const separator of ['', ' ']) {
        const joined = renderedSpans
          .map((part) => (separator === ' ' ? part.trim() : part))
          .filter(Boolean)
          .join(separator)
          .replace(/[ \t]+/g, ' ')
          .trim();
        if (joined) {
          variants.add(joined);
          variants.add(sanitizeHeadingTextLite(joined));
        }
      }
      break;
    }
  }
  return [...variants];
}

/**
 * @param {any} block
 * @param {any} edit
 */
function resolveMatchingFigureParseEdit(block, edit) {
  if (!edit || !block || typeof block !== 'object') return undefined;
  if (!/^[0-9a-f]{16}$/i.test(edit.hash)) {
    return edit;
  }

  const originalBlock = {
    ...block,
    content: getUnpatchedMineruBlockContent(block.content),
  };
  const rawType = cleanString(originalBlock.type) || 'text';
  const origRawType = cleanString(originalBlock.rawType || originalBlock.content?.raw_type);
  const typeCandidates = [...new Set([
    rawType,
    ...(rawType === 'chart' || origRawType === 'chart' ? ['chart', 'image'] : []),
    ...(origRawType && origRawType !== rawType ? [origRawType] : []),
  ])];
  const rawCaption = blockCaptionText(originalBlock);
  const rawFootnote = blockFootnoteText(originalBlock);
  const rawTableHtml = rawType === 'table' ? extractBlockTableHtml(originalBlock) : '';
  const captionVariants = new Set([
    rawCaption,
    sanitizeHeadingTextLite(rawCaption),
    ...collectTypedFieldTextVariants(originalBlock, ['image_caption', 'chart_caption', 'table_caption', 'caption']),
  ]);
  const footnoteVariants = new Set([
    rawFootnote,
    sanitizeHeadingTextLite(rawFootnote),
    ...collectTypedFieldTextVariants(originalBlock, ['image_footnote', 'chart_footnote', 'table_footnote', 'footnote']),
  ]);
  /** @type {Set<string>} */
  const textCandidates = new Set(['', ...captionVariants]);

  for (const cap of captionVariants) {
    for (const foot of footnoteVariants) {
      if (!foot) continue;
      const joinedSpace = [cap, foot].filter(Boolean).join(' ').replace(/[ \t]+/g, ' ').trim();
      const joinedDouble = [cap, foot].filter(Boolean).join('\n\n').trim();
      if (joinedSpace) {
        textCandidates.add(joinedSpace);
        textCandidates.add(sanitizeHeadingTextLite(joinedSpace));
      }
      if (joinedDouble) {
        textCandidates.add(joinedDouble);
        textCandidates.add(sanitizeHeadingTextLite(joinedDouble));
      }
    }
  }

  if (rawType === 'table') {
    const strippedTable = stripHtmlText(rawTableHtml);
    const tableMd = simpleHtmlTableToMarkdown(rawTableHtml);
    const rawContent = originalBlock.content && typeof originalBlock.content === 'object'
      ? originalBlock.content
      : {};
    const mdField = typeof rawContent.markdown === 'string' ? rawContent.markdown.trim() : '';
    const tableBodies = [tableMd, strippedTable, mdField].filter(Boolean);
    for (const tableBody of tableBodies) {
      textCandidates.add(tableBody);
      for (const cap of captionVariants) {
        for (const foot of footnoteVariants) {
          textCandidates.add([cap, tableBody, foot].filter(Boolean).join('\n\n'));
        }
      }
    }
  } else if (rawType !== 'image' && rawType !== 'chart') {
    const headingText = blockHeadingText(originalBlock);
    textCandidates.add(headingText);
    textCandidates.add(sanitizeHeadingTextLite(headingText));
  }

  const htmlCandidates = rawTableHtml ? [rawTableHtml, ''] : [''];
  const targetHash = edit.hash.toLowerCase();
  for (const candidateType of typeCandidates) {
    for (const candidateText of textCandidates) {
      for (const candidateHtml of htmlCandidates) {
        if (computeBlockFingerprintFromParts(candidateType, candidateText, candidateHtml) === targetHash) {
          return edit;
        }
      }
    }
  }

  return undefined;
}

module.exports = {
  blockCaptionText,
  blockFootnoteText,
  blockHeadingLevel,
  blockHeadingText,
  extractBlockTableHtml,
  resolveMatchingFigureParseEdit,
  simpleHtmlTableToMarkdown,
  stripHtmlText,
};
