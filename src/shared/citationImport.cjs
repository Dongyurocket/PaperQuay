'use strict';

/**
 * Pure BibTeX (.bib), RIS (.ris), and DOI-list parser + library duplicate/match
 * helpers shared across Desktop import UI and tests.
 *
 * Dependency-free CommonJS so it runs identically in Node tests and renderer.
 */

const DOI_PREFIX_PATTERN = /^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi\s*:\s*)/i;
const DOI_TOKEN_PATTERN = /(?:https?:\/\/(?:dx\.)?doi\.org\/|doi\s*:\s*)?(10\.\d{4,9}\/[^\s,;]+)/gi;
const RIS_LINE_PATTERN = /^([A-Z0-9]{2})\s{1,2}-\s?(.*)$/;
const CJK_CHAR_PATTERN = /[\u3400-\u9fff\uf900-\ufaff]/;

/** @param {unknown} value */
function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * 规范化 DOI（去 URL/前缀、尾部标点，保留主体大小写或用于匹配时转小写）。
 * @param {unknown} value
 * @returns {string}
 */
function normalizeDoiValue(value) {
  let raw = cleanString(value);
  if (!raw) return '';
  raw = raw.replace(DOI_PREFIX_PATTERN, '').trim();
  // 去掉行尾句号/分号/逗号/引号/多余右括号（保留平衡括号如 SICI DOI）
  while (raw.length > 0) {
    const last = raw[raw.length - 1];
    if (last === '.' || last === ',' || last === ';' || last === '"' || last === "'" || last === '>') {
      raw = raw.slice(0, -1);
      continue;
    }
    if (last === ')') {
      const openCount = (raw.match(/\(/g) || []).length;
      const closeCount = (raw.match(/\)/g) || []).length;
      if (closeCount > openCount) {
        raw = raw.slice(0, -1);
        continue;
      }
    }
    if (last === ']') {
      const openCount = (raw.match(/\[/g) || []).length;
      const closeCount = (raw.match(/\]/g) || []).length;
      if (closeCount > openCount) {
        raw = raw.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return /^10\.\d{4,9}\/\S+$/.test(raw) ? raw : '';
}

/**
 * 规范化标题以进行去重与库内匹配（去标点、空白折叠、小写化）。
 * @param {unknown} value
 * @returns {string}
 */
function normalizeTitleForMatch(value) {
  return cleanString(value)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 解析单名作者字符串为 `{ name, givenName, familyName }`。
 * @param {string} raw
 */
function parseAuthorRecord(raw) {
  const trimmed = cleanString(raw).replace(/\s+/g, ' ');
  if (!trimmed) return null;

  if (trimmed.includes(',')) {
    const parts = trimmed.split(',').map((part) => part.trim()).filter(Boolean);
    const familyName = parts[0] || '';
    const givenName = parts.slice(1).join(' ');
    const name = givenName
      ? (CJK_CHAR_PATTERN.test(familyName) && CJK_CHAR_PATTERN.test(givenName)
        ? `${familyName}${givenName}`
        : `${givenName} ${familyName}`)
      : familyName;
    return {
      name,
      givenName: givenName || null,
      familyName: familyName || null,
    };
  }

  if (CJK_CHAR_PATTERN.test(trimmed) && !/\s/.test(trimmed)) {
    return {
      name: trimmed,
      givenName: null,
      familyName: null,
    };
  }

  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 1) {
    return { name: tokens[0], givenName: null, familyName: tokens[0] };
  }
  const familyName = tokens[tokens.length - 1];
  const givenName = tokens.slice(0, -1).join(' ');
  return {
    name: trimmed,
    givenName: givenName || null,
    familyName: familyName || null,
  };
}

/**
 * 反转义 BibTeX 字段文本并剥离保护性花括号。
 * @param {string} raw
 */
function unescapeBibtexValue(raw) {
  let value = String(raw || '').trim();
  if (!value) return '';

  // 折叠换行与多空白
  value = value.replace(/\r?\n\s*/g, ' ');
  // 反转义常见 BibTeX 特殊字符
  value = value.replace(/\\([&%$#_{}])/g, '$1');
  // 去掉保护大小写/词组的花括号，如 {{eVTOL}} -> eVTOL
  value = value.replace(/[{}]/g, '');
  return value.replace(/\s+/g, ' ').trim();
}

/**
 * 按顶层 `and` 拆分 BibTeX 作者字符串（尊重花括号嵌套）。
 * @param {string} raw
 * @returns {Array<{ name: string; givenName: string | null; familyName: string | null }>}
 */
function splitBibtexAuthors(raw) {
  const input = String(raw || '').trim();
  if (!input) return [];

  /** @type {string[]} */
  const segments = [];
  let depth = 0;
  let start = 0;

  for (let index = 0; index < input.length; index += 1) {
    const ch = input[index];
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0) {
      const slice = input.slice(index);
      const match = slice.match(/^\s+and\s+/i);
      if (match) {
        segments.push(input.slice(start, index));
        index += match[0].length - 1;
        start = index + 1;
      }
    }
  }
  segments.push(input.slice(start));

  /** @type {Array<{ name: string; givenName: string | null; familyName: string | null }>} */
  const authors = [];
  for (const segment of segments) {
    const cleaned = unescapeBibtexValue(segment);
    if (!cleaned || cleaned.toLowerCase() === 'others') continue;
    const parsed = parseAuthorRecord(cleaned);
    if (parsed) authors.push(parsed);
  }
  return authors;
}

/** @param {string} raw */
function extractFourDigitYear(raw) {
  const match = String(raw || '').match(/\b(1[89]\d{2}|20\d{2}|21\d{2})\b/);
  return match ? match[1] : '';
}

/** @param {string} raw */
function normalizePagesValue(raw) {
  return cleanString(raw).replace(/\s*--+\s*/g, '-').replace(/\s*[–—]\s*/g, '-');
}

/** @param {string} raw */
function splitKeywordsValue(raw) {
  return String(raw || '')
    .split(/[,;，；\r\n]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * 映射 BibTeX 条目类型到 PaperQuay `itemType`。
 * @param {string} entryType
 * @param {string} publication
 */
function mapBibtexEntryType(entryType, publication) {
  const normalized = entryType.toLowerCase();
  if (normalized === 'article') return 'journalArticle';
  if (normalized === 'inproceedings' || normalized === 'conference' || normalized === 'proceedings') {
    return 'conferencePaper';
  }
  if (normalized === 'book') return 'book';
  if (normalized === 'incollection' || normalized === 'inbook') return 'bookSection';
  if (normalized === 'phdthesis' || normalized === 'mastersthesis') return 'thesis';
  if (normalized === 'techreport') return 'report';
  if (normalized === 'misc' || normalized === 'unpublished') {
    return /arxiv|preprint|biorxiv|medrxiv|ssrn/i.test(publication) ? 'preprint' : 'misc';
  }
  return 'journalArticle';
}

/**
 * 解析 BibTeX `.bib` 文本（支持嵌套花括号、引号、`#` 拼接、`@string` 宏）。
 * @param {string} rawText
 */
function parseBibtexEntries(rawText) {
  const input = String(rawText || '').replace(/^\uFEFF/, '');
  const length = input.length;
  /** @type {Record<string, string>} */
  const macros = {
    jan: 'January', feb: 'February', mar: 'March', apr: 'April',
    may: 'May', jun: 'June', jul: 'July', aug: 'August',
    sep: 'September', oct: 'October', nov: 'November', dec: 'December',
  };
  /** @type {Array<Record<string, any>>} */
  const entries = [];
  /** @type {string[]} */
  const errors = [];

  let cursor = 0;

  const skipWhitespaceAndComments = () => {
    while (cursor < length) {
      const ch = input[cursor];
      if (/\s/.test(ch)) {
        cursor += 1;
      } else if (ch === '%') {
        while (cursor < length && input[cursor] !== '\n') cursor += 1;
      } else {
        break;
      }
    }
  };

  /** @returns {string} */
  const readBracedValue = () => {
    cursor += 1; // skip '{'
    let depth = 1;
    let out = '';
    while (cursor < length && depth > 0) {
      const ch = input[cursor];
      if (ch === '\\' && cursor + 1 < length) {
        out += ch + input[cursor + 1];
        cursor += 2;
        continue;
      }
      if (ch === '{') {
        depth += 1;
        out += ch;
      } else if (ch === '}') {
        depth -= 1;
        if (depth > 0) out += ch;
      } else {
        out += ch;
      }
      cursor += 1;
    }
    return out;
  };

  /** @returns {string} */
  const readQuotedValue = () => {
    cursor += 1; // skip '"'
    let depth = 0;
    let out = '';
    while (cursor < length) {
      const ch = input[cursor];
      if (ch === '\\' && cursor + 1 < length) {
        out += ch + input[cursor + 1];
        cursor += 2;
        continue;
      }
      if (ch === '{') depth += 1;
      else if (ch === '}') depth = Math.max(0, depth - 1);
      else if (ch === '"' && depth === 0) {
        cursor += 1;
        break;
      }
      out += ch;
      cursor += 1;
    }
    return out;
  };

  /** @returns {string} */
  const readValueExpression = () => {
    /** @type {string[]} */
    const parts = [];
    while (cursor < length) {
      skipWhitespaceAndComments();
      if (cursor >= length) break;
      const ch = input[cursor];
      if (ch === '{') {
        parts.push(readBracedValue());
      } else if (ch === '"') {
        parts.push(readQuotedValue());
      } else {
        const start = cursor;
        while (cursor < length && !/[\s,})#]/.test(input[cursor])) cursor += 1;
        const token = input.slice(start, cursor).trim();
        if (token) {
          const macroKey = token.toLowerCase();
          parts.push(Object.prototype.hasOwnProperty.call(macros, macroKey) ? macros[macroKey] : token);
        }
      }
      skipWhitespaceAndComments();
      if (cursor < length && input[cursor] === '#') {
        cursor += 1;
        continue;
      }
      break;
    }
    return parts.join('');
  };

  while (cursor < length) {
    const atIndex = input.indexOf('@', cursor);
    if (atIndex === -1) break;
    cursor = atIndex + 1;

    const typeStart = cursor;
    while (cursor < length && /[a-zA-Z]/.test(input[cursor])) cursor += 1;
    const entryType = input.slice(typeStart, cursor).trim();
    skipWhitespaceAndComments();
    if (!entryType || cursor >= length) continue;

    const openDelimiter = input[cursor];
    if (openDelimiter !== '{' && openDelimiter !== '(') {
      continue;
    }
    const closeDelimiter = openDelimiter === '{' ? '}' : ')';
    cursor += 1;
    skipWhitespaceAndComments();

    const lowerType = entryType.toLowerCase();
    if (lowerType === 'comment' || lowerType === 'preamble') {
      let depth = 1;
      while (cursor < length && depth > 0) {
        const ch = input[cursor];
        if (ch === openDelimiter) depth += 1;
        else if (ch === closeDelimiter) depth -= 1;
        cursor += 1;
      }
      continue;
    }

    if (lowerType === 'string') {
      const nameStart = cursor;
      while (cursor < length && /[^\s=})]/.test(input[cursor])) cursor += 1;
      const macroName = input.slice(nameStart, cursor).trim().toLowerCase();
      skipWhitespaceAndComments();
      if (input[cursor] === '=') {
        cursor += 1;
        const macroValue = readValueExpression();
        if (macroName) macros[macroName] = macroValue;
      }
      skipWhitespaceAndComments();
      if (input[cursor] === closeDelimiter) cursor += 1;
      continue;
    }

    const keyStart = cursor;
    while (cursor < length && input[cursor] !== ',' && input[cursor] !== closeDelimiter) {
      cursor += 1;
    }
    const citationKey = input.slice(keyStart, cursor).trim();
    if (cursor < length && input[cursor] === ',') {
      cursor += 1;
    }

    /** @type {Record<string, string>} */
    const rawFields = {};
    while (cursor < length) {
      skipWhitespaceAndComments();
      if (cursor >= length) break;
      if (input[cursor] === closeDelimiter) {
        cursor += 1;
        break;
      }
      if (input[cursor] === ',') {
        cursor += 1;
        continue;
      }

      const fieldStart = cursor;
      while (cursor < length && !/[\s=,})]/.test(input[cursor])) cursor += 1;
      const fieldName = input.slice(fieldStart, cursor).trim().toLowerCase();
      skipWhitespaceAndComments();
      if (input[cursor] !== '=') {
        // 跳过无法识别的残余片段直到逗号或闭合分隔符
        while (cursor < length && input[cursor] !== ',' && input[cursor] !== closeDelimiter) cursor += 1;
        continue;
      }
      cursor += 1; // skip '='
      const rawValue = readValueExpression();
      if (fieldName) {
        rawFields[fieldName] = rawValue;
      }
      skipWhitespaceAndComments();
      if (input[cursor] === ',') {
        cursor += 1;
      }
    }

    const title = unescapeBibtexValue(rawFields.title || '');
    const doi = normalizeDoiValue(rawFields.doi || '');
    if (!title && !doi) {
      errors.push(`Skipped @${entryType}{${citationKey || '?'}}: missing title and DOI`);
      continue;
    }

    const publication = unescapeBibtexValue(
      rawFields.journal || rawFields.journaltitle || rawFields.booktitle || rawFields.howpublished || '',
    );
    const itemType = mapBibtexEntryType(entryType, publication);
    const authors = splitBibtexAuthors(rawFields.author || '');
    const year = extractFourDigitYear(rawFields.year || rawFields.date || '');
    const titleAddon = unescapeBibtexValue(rawFields.titleaddon || '');
    const noteText = unescapeBibtexValue(rawFields.note || '');
    const titleZh = titleAddon || (noteText && CJK_CHAR_PATTERN.test(noteText) && !CJK_CHAR_PATTERN.test(title) ? noteText : '');
    const isTechReport = itemType === 'report';
    const rawNumber = unescapeBibtexValue(rawFields.number || '');
    const rawIssue = unescapeBibtexValue(rawFields.issue || '');

    entries.push({
      id: `imp-bib-${entries.length + 1}`,
      sourceFormat: 'bibtex',
      citationKey: citationKey || null,
      itemType,
      title: title || doi,
      titleZh: titleZh || null,
      authors,
      year: year || null,
      publication: publication || null,
      publisher: unescapeBibtexValue(rawFields.publisher || '') || null,
      institution: unescapeBibtexValue(rawFields.institution || rawFields.school || rawFields.organization || '') || null,
      reportNumber: isTechReport && rawNumber ? rawNumber : null,
      volume: unescapeBibtexValue(rawFields.volume || '') || null,
      issue: (rawIssue || (!isTechReport ? rawNumber : '')) || null,
      pages: normalizePagesValue(unescapeBibtexValue(rawFields.pages || '')) || null,
      doi: doi || null,
      url: cleanString(rawFields.url || '') || null,
      isbn: unescapeBibtexValue(rawFields.isbn || '') || null,
      issn: unescapeBibtexValue(rawFields.issn || '') || null,
      language: unescapeBibtexValue(rawFields.language || '') || null,
      abstractText: unescapeBibtexValue(rawFields.abstract || '') || null,
      keywords: splitKeywordsValue(unescapeBibtexValue(rawFields.keywords || '')),
      needsMetadataLookup: !title && Boolean(doi),
    });
  }

  return { format: 'bibtex', entries, errors };
}

/** @type {Record<string, string>} */
const ITEM_TYPE_BY_RIS_TYPE = {
  JOUR: 'journalArticle',
  EJOUR: 'journalArticle',
  JFULL: 'journalArticle',
  CONF: 'conferencePaper',
  CPAPER: 'conferencePaper',
  BOOK: 'book',
  EBOOK: 'book',
  CHAP: 'bookSection',
  ECHAP: 'bookSection',
  THES: 'thesis',
  RPRT: 'report',
  GEN: 'misc',
  ELEC: 'preprint',
};

/**
 * 解析 RIS `.ris` 文本（支持 TY/TI/AU/PY/DO/JO/VL/IS/SP/EP/PB/UR/SN/AB/KW/ER）。
 * @param {string} rawText
 */
function parseRisEntries(rawText) {
  const lines = String(rawText || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  /** @type {Array<Record<string, any>>} */
  const entries = [];
  /** @type {string[]} */
  const errors = [];

  /** @type {Record<string, string[]> | null} */
  let current = null;
  let lastTag = '';

  const flushRecord = () => {
    if (!current) return;
    const first = (/** @type {string[]} */ tags) => {
      for (const tag of tags) {
        const values = current?.[tag];
        if (values && values.length > 0 && values[0].trim()) {
          return values[0].trim();
        }
      }
      return '';
    };
    const all = (/** @type {string[]} */ tags) => {
      /** @type {string[]} */
      const out = [];
      for (const tag of tags) {
        for (const value of current?.[tag] || []) {
          const trimmed = value.trim();
          if (trimmed) out.push(trimmed);
        }
      }
      return out;
    };

    const ty = first(['TY']).toUpperCase();
    const title = first(['TI', 'T1', 'ST']);
    const doi = normalizeDoiValue(first(['DO', 'DI']));
    if (!title && !doi) {
      errors.push(`Skipped RIS record (${ty || 'UNKNOWN'}): missing TI and DO`);
      current = null;
      lastTag = '';
      return;
    }

    const authors = all(['AU', 'A1'])
      .map((raw) => parseAuthorRecord(raw))
      .filter(Boolean);
    const year = extractFourDigitYear(first(['PY', 'Y1', 'DA']));
    const publication = first(['JO', 'JF', 'T2', 'JA']);
    const startPage = first(['SP']);
    const endPage = first(['EP']);
    const pages = startPage && endPage
      ? `${startPage}-${endPage}`
      : normalizePagesValue(startPage || endPage);
    const sn = first(['SN']);
    const digitsOnly = sn.replace(/[^0-9Xx]/g, '');
    const isbn = digitsOnly.length === 10 || digitsOnly.length === 13 ? sn : '';
    const issn = !isbn && sn ? sn : '';
    const keywords = [...new Set(all(['KW']).flatMap((item) => splitKeywordsValue(item)))];
    const abstractParts = all(['AB', 'N2']);

    entries.push({
      id: `imp-ris-${entries.length + 1}`,
      sourceFormat: 'ris',
      citationKey: first(['ID']) || null,
      itemType: ITEM_TYPE_BY_RIS_TYPE[ty] || 'journalArticle',
      title: title || doi,
      titleZh: null,
      authors,
      year: year || null,
      publication: publication || null,
      publisher: first(['PB']) || null,
      institution: null,
      reportNumber: null,
      volume: first(['VL']) || null,
      issue: first(['IS']) || null,
      pages: pages || null,
      doi: doi || null,
      url: first(['UR', 'L2']) || null,
      isbn: isbn || null,
      issn: issn || null,
      language: first(['LA']) || null,
      abstractText: abstractParts.length > 0 ? abstractParts.join('\n') : null,
      keywords,
      needsMetadataLookup: !title && Boolean(doi),
    });

    current = null;
    lastTag = '';
  };

  for (const rawLine of lines) {
    const match = rawLine.match(RIS_LINE_PATTERN);
    if (match) {
      const tag = match[1].toUpperCase();
      const value = match[2].trim();
      if (tag === 'TY') {
        if (current) flushRecord();
        current = { TY: [value] };
        lastTag = 'TY';
      } else if (tag === 'ER') {
        flushRecord();
      } else {
        if (!current) current = {};
        if (!current[tag]) current[tag] = [];
        current[tag].push(value);
        lastTag = tag;
      }
    } else if (current && lastTag && rawLine.trim()) {
      const bucket = current[lastTag];
      if (bucket && bucket.length > 0) {
        bucket[bucket.length - 1] = `${bucket[bucket.length - 1]} ${rawLine.trim()}`.trim();
      }
    }
  }

  if (current) flushRecord();
  return { format: 'ris', entries, errors };
}

/**
 * 解析换行/逗号/分号分隔的 DOI 列表。
 * @param {string} rawText
 */
function parseDoiList(rawText) {
  const input = String(rawText || '').replace(/^\uFEFF/, '');
  /** @type {Array<Record<string, any>>} */
  const entries = [];
  /** @type {string[]} */
  const errors = [];
  const seen = new Set();

  for (const match of input.matchAll(DOI_TOKEN_PATTERN)) {
    const normalized = normalizeDoiValue(match[1] || match[0]);
    if (!normalized) continue;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({
      id: `imp-doi-${entries.length + 1}`,
      sourceFormat: 'doi-list',
      citationKey: null,
      itemType: 'journalArticle',
      title: '',
      titleZh: null,
      authors: [],
      year: null,
      publication: null,
      publisher: null,
      institution: null,
      reportNumber: null,
      volume: null,
      issue: null,
      pages: null,
      doi: normalized,
      url: `https://doi.org/${normalized}`,
      isbn: null,
      issn: null,
      language: null,
      abstractText: null,
      keywords: [],
      needsMetadataLookup: true,
    });
  }

  return { format: 'doi-list', entries, errors };
}

/**
 * 自动识别输入文本格式。
 * @param {string} rawText
 * @returns {'bibtex' | 'ris' | 'doi-list' | 'unknown'}
 */
function detectCitationImportFormat(rawText) {
  const input = String(rawText || '').trim();
  if (!input) return 'unknown';
  if (/^TY\s{1,2}-\s+\S/m.test(input)) return 'ris';
  if (/@[a-zA-Z]+\s*[{(]/.test(input)) return 'bibtex';
  if (/10\.\d{4,9}\/\S+/.test(input)) return 'doi-list';
  return 'unknown';
}

/**
 * 统一解析入口：支持 auto / bibtex / ris / doi-list。
 * @param {string} rawText
 * @param {'auto' | 'bibtex' | 'ris' | 'doi-list'} [preferredFormat]
 */
function parseCitationImportText(rawText, preferredFormat = 'auto') {
  const format = preferredFormat && preferredFormat !== 'auto'
    ? preferredFormat
    : detectCitationImportFormat(rawText);

  if (format === 'bibtex') return parseBibtexEntries(rawText);
  if (format === 'ris') return parseRisEntries(rawText);
  if (format === 'doi-list') return parseDoiList(rawText);
  return { format: 'unknown', entries: [], errors: [] };
}

/**
 * 将解析后的条目与现有文库做去重与匹配（按规范化 DOI 或标题）。
 * @param {Array<Record<string, any>>} entries
 * @param {Array<Record<string, any>>} existingPapers
 */
function matchImportedCitationsWithLibrary(entries, existingPapers) {
  /** @type {Map<string, Record<string, any>>} */
  const paperByDoi = new Map();
  /** @type {Map<string, Record<string, any>>} */
  const paperByTitle = new Map();

  for (const paper of Array.isArray(existingPapers) ? existingPapers : []) {
    const doi = normalizeDoiValue(paper?.doi);
    if (doi && !paperByDoi.has(doi.toLowerCase())) {
      paperByDoi.set(doi.toLowerCase(), paper);
    }
    const titleKey = normalizeTitleForMatch(paper?.title);
    if (titleKey && !paperByTitle.has(titleKey)) {
      paperByTitle.set(titleKey, paper);
    }
    const titleZhKey = normalizeTitleForMatch(paper?.titleZh);
    if (titleZhKey && !paperByTitle.has(titleZhKey)) {
      paperByTitle.set(titleZhKey, paper);
    }
  }

  const seenBatchDois = new Set();
  const seenBatchTitles = new Set();

  return (Array.isArray(entries) ? entries : []).map((entry) => {
    const doi = normalizeDoiValue(entry?.doi);
    const doiKey = doi ? doi.toLowerCase() : '';
    const titleKey = normalizeTitleForMatch(entry?.title);

    const duplicateInBatch = Boolean(
      (doiKey && seenBatchDois.has(doiKey))
      || (titleKey && seenBatchTitles.has(titleKey)),
    );
    if (doiKey) seenBatchDois.add(doiKey);
    if (titleKey) seenBatchTitles.add(titleKey);

    let matchedPaper = null;
    /** @type {'doi' | 'title' | null} */
    let matchReason = null;

    if (doiKey && paperByDoi.has(doiKey)) {
      matchedPaper = paperByDoi.get(doiKey) || null;
      matchReason = 'doi';
    } else if (titleKey && paperByTitle.has(titleKey)) {
      matchedPaper = paperByTitle.get(titleKey) || null;
      matchReason = 'title';
    }

    const status = duplicateInBatch
      ? 'duplicate-in-batch'
      : matchedPaper
        ? 'matched'
        : 'new';

    const enrichment = matchedPaper
      ? buildEnrichmentUpdateRequest(matchedPaper, entry, 'fill-missing')
      : null;

    return {
      entry,
      status,
      matchReason,
      matchedPaper,
      fillableFields: enrichment ? enrichment.changedFields : [],
    };
  });
}

/**
 * 构建用于 `updateLibraryPaper` 的元数据补全请求（支持仅补全空字段或覆盖）。
 * @param {Record<string, any>} existingPaper
 * @param {Record<string, any>} importedEntry
 * @param {'fill-missing' | 'overwrite'} [mode]
 */
function buildEnrichmentUpdateRequest(existingPaper, importedEntry, mode = 'fill-missing') {
  /** @type {Record<string, any>} */
  const request = {
    paperId: existingPaper.id,
    ...(typeof existingPaper.updatedAt === 'number' ? { expectedUpdatedAt: existingPaper.updatedAt } : {}),
  };
  /** @type {string[]} */
  const changedFields = [];
  const overwrite = mode === 'overwrite';

  const maybeSetScalar = (/** @type {string} */ field, /** @type {unknown} */ incomingValue) => {
    const next = cleanString(incomingValue);
    if (!next) return;
    const current = cleanString(existingPaper[field]);
    if (overwrite ? next !== current : !current) {
      request[field] = next;
      changedFields.push(field);
    }
  };

  if (cleanString(importedEntry.title) && cleanString(importedEntry.title) !== cleanString(importedEntry.doi)) {
    maybeSetScalar('title', importedEntry.title);
  }
  maybeSetScalar('titleZh', importedEntry.titleZh);
  maybeSetScalar('year', importedEntry.year);
  maybeSetScalar('publication', importedEntry.publication);
  maybeSetScalar('doi', normalizeDoiValue(importedEntry.doi));
  maybeSetScalar('url', importedEntry.url);
  maybeSetScalar('abstractText', importedEntry.abstractText);
  maybeSetScalar('publisher', importedEntry.publisher);
  maybeSetScalar('institution', importedEntry.institution);
  maybeSetScalar('reportNumber', importedEntry.reportNumber);
  maybeSetScalar('volume', importedEntry.volume);
  maybeSetScalar('issue', importedEntry.issue);
  maybeSetScalar('pages', importedEntry.pages);
  maybeSetScalar('isbn', importedEntry.isbn);
  maybeSetScalar('issn', importedEntry.issn);
  maybeSetScalar('language', importedEntry.language);
  maybeSetScalar('citationKey', importedEntry.citationKey);

  const incomingItemType = cleanString(importedEntry.itemType);
  if (incomingItemType) {
    const currentItemType = cleanString(existingPaper.itemType);
    if (overwrite ? incomingItemType !== currentItemType : (!currentItemType || currentItemType === 'misc')) {
      request.itemType = incomingItemType;
      changedFields.push('itemType');
    }
  }

  const incomingAuthors = Array.isArray(importedEntry.authors)
    ? importedEntry.authors.filter((/** @type {any} */ a) => Boolean(cleanString(a?.name)))
    : [];
  const existingAuthors = Array.isArray(existingPaper.authors) ? existingPaper.authors : [];
  if (incomingAuthors.length > 0 && (overwrite || existingAuthors.length === 0)) {
    request.authors = incomingAuthors.map((/** @type {any} */ a) => cleanString(a.name));
    request.authorDetails = incomingAuthors.map((/** @type {any} */ a) => ({
      name: cleanString(a.name),
      givenName: cleanString(a.givenName) || null,
      familyName: cleanString(a.familyName) || null,
    }));
    changedFields.push('authors');
  }

  const incomingKeywords = Array.isArray(importedEntry.keywords)
    ? importedEntry.keywords.map(cleanString).filter(Boolean)
    : [];
  const existingKeywords = Array.isArray(existingPaper.keywords) ? existingPaper.keywords : [];
  if (incomingKeywords.length > 0) {
    if (overwrite) {
      request.keywords = incomingKeywords;
      changedFields.push('keywords');
    } else {
      const merged = [...existingKeywords];
      const existingLower = new Set(existingKeywords.map((/** @type {string} */ k) => k.toLowerCase()));
      let added = false;
      for (const keyword of incomingKeywords) {
        if (!existingLower.has(keyword.toLowerCase())) {
          existingLower.add(keyword.toLowerCase());
          merged.push(keyword);
          added = true;
        }
      }
      if (added) {
        request.keywords = merged;
        changedFields.push('keywords');
      }
    }
  }

  return { request, changedFields };
}

const PENDING_CITATION_IMPORTS_STORAGE_KEY = 'paperquay-citation-import-queue-v1';
const OPEN_CITATION_IMPORT_MODAL_EVENT = 'paperquay:open-citation-import-modal';

/** @returns {Array<Record<string, any>>} */
function loadPendingCitationImports() {
  if (typeof globalThis === 'undefined' || !globalThis.localStorage) return [];
  try {
    const raw = globalThis.localStorage.getItem(PENDING_CITATION_IMPORTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** @param {Array<Record<string, any>>} entries */
function savePendingCitationImports(entries) {
  if (typeof globalThis === 'undefined' || !globalThis.localStorage) return;
  try {
    globalThis.localStorage.setItem(PENDING_CITATION_IMPORTS_STORAGE_KEY, JSON.stringify(entries));
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

/**
 * 将联网 DOI/标题检索到的元数据合并进已解析引文条目。
 * @param {Record<string, any>} entry
 * @param {Record<string, any>} metadata
 */
function mergeResolvedMetadataIntoCitationEntry(entry, metadata) {
  const authorDetails = Array.isArray(metadata?.authorDetails) && metadata.authorDetails.length > 0
    ? metadata.authorDetails.map((/** @type {any} */ author) => ({
      name: cleanString(author?.name),
      givenName: cleanString(author?.givenName) || null,
      familyName: cleanString(author?.familyName) || null,
    })).filter((/** @type {any} */ author) => Boolean(author.name))
    : (Array.isArray(metadata?.authors) ? metadata.authors : [])
      .map((/** @type {unknown} */ name) => ({ name: cleanString(name), givenName: null, familyName: null }))
      .filter((/** @type {any} */ author) => Boolean(author.name));

  return {
    ...entry,
    title: cleanString(metadata?.title) || entry.title,
    year: cleanString(metadata?.year) || entry.year,
    publication: cleanString(metadata?.publication) || entry.publication,
    doi: normalizeDoiValue(metadata?.doi) || entry.doi,
    url: cleanString(metadata?.url) || entry.url,
    abstractText: cleanString(metadata?.abstractText) || entry.abstractText,
    itemType: cleanString(metadata?.itemType) || entry.itemType,
    publisher: cleanString(metadata?.publisher) || entry.publisher,
    volume: cleanString(metadata?.volume) || entry.volume,
    issue: cleanString(metadata?.issue) || entry.issue,
    pages: cleanString(metadata?.pages) || entry.pages,
    issn: cleanString(metadata?.issn) || entry.issn,
    isbn: cleanString(metadata?.isbn) || entry.isbn,
    authors: authorDetails.length > 0 ? authorDetails : entry.authors,
    keywords: Array.isArray(metadata?.keywords) && metadata.keywords.length > 0 ? metadata.keywords : entry.keywords,
    needsMetadataLookup: false,
  };
}

/**
 * 将解析后的引文条目转为 `importPdfsToLibrary` 可用的 `ImportPdfMetadata`。
 * @param {Record<string, any>} entry
 */
function importMetadataFromCitationEntry(entry) {
  const authors = Array.isArray(entry?.authors) ? entry.authors : [];
  return {
    title: cleanString(entry?.title) || cleanString(entry?.doi) || null,
    year: entry?.year ?? null,
    publication: entry?.publication ?? null,
    doi: entry?.doi ?? null,
    url: entry?.url ?? null,
    abstractText: entry?.abstractText ?? null,
    itemType: entry?.itemType ?? null,
    publisher: entry?.publisher ?? null,
    institution: entry?.institution ?? null,
    reportNumber: entry?.reportNumber ?? null,
    volume: entry?.volume ?? null,
    issue: entry?.issue ?? null,
    pages: entry?.pages ?? null,
    isbn: entry?.isbn ?? null,
    issn: entry?.issn ?? null,
    language: entry?.language ?? null,
    citationKey: entry?.citationKey ?? null,
    keywords: Array.isArray(entry?.keywords) ? entry.keywords : [],
    authors: authors.map((/** @type {any} */ author) => cleanString(author?.name)).filter(Boolean),
    authorDetails: authors.map((/** @type {any} */ author) => ({
      name: cleanString(author?.name),
      givenName: cleanString(author?.givenName) || null,
      familyName: cleanString(author?.familyName) || null,
    })).filter((/** @type {any} */ author) => Boolean(author.name)),
  };
}

/**
 * 执行 BibTeX / RIS / DOI 列表批处理：
 * - 已匹配文库文献：通过 `updatePaper` 补全元数据（并可选加入目标分类）；
 * - 未匹配但已关联本地 PDF：通过 `importPdfs` 携带完整解析元数据导入；
 * - 未匹配且无 PDF：支持可选纯元数据创建器，否则返回 `queuedEntries` 存入待关联清单。
 * @param {Record<string, any>} deps
 */
async function applyCitationImportBatch(deps) {
  const {
    matches = [],
    selectedEntryIds = new Set(),
    enrichMode = 'fill-missing',
    targetCategoryId = null,
    attachedPdfPathsByEntryId = {},
    updatePaper,
    assignPaperToCategory,
    importPdfs,
    createMetadataOnlyPaper,
  } = deps || {};

  let enrichedCount = 0;
  let unchangedCount = 0;
  let importedWithPdfCount = 0;
  let createdMetadataOnlyCount = 0;
  /** @type {Array<Record<string, any>>} */
  const queuedEntries = [];
  /** @type {Array<{ entryId: string; title: string; message: string }>} */
  const failures = [];

  for (const item of matches) {
    if (!selectedEntryIds.has(item.entry.id)) continue;
    if (item.status === 'duplicate-in-batch') continue;

    if (item.status === 'matched' && item.matchedPaper) {
      try {
        const plan = buildEnrichmentUpdateRequest(item.matchedPaper, item.entry, enrichMode);
        let didUpdate = false;
        if (plan.changedFields.length > 0 && typeof updatePaper === 'function') {
          await updatePaper(plan.request);
          didUpdate = true;
        }
        const existingCategoryIds = Array.isArray(item.matchedPaper.categoryIds) ? item.matchedPaper.categoryIds : [];
        if (
          targetCategoryId
          && typeof assignPaperToCategory === 'function'
          && !existingCategoryIds.includes(targetCategoryId)
        ) {
          await assignPaperToCategory({
            paperId: item.matchedPaper.id,
            categoryId: targetCategoryId,
          });
          didUpdate = true;
        }
        if (didUpdate) enrichedCount += 1;
        else unchangedCount += 1;
      } catch (error) {
        failures.push({
          entryId: item.entry.id,
          title: item.entry.title || item.entry.doi || item.entry.id,
          message: error instanceof Error ? error.message : String(error ?? 'Update failed'),
        });
      }
      continue;
    }

    const pdfPath = cleanString(attachedPdfPathsByEntryId[item.entry.id]);
    if (pdfPath && typeof importPdfs === 'function') {
      try {
        const results = await importPdfs({
          paths: [pdfPath],
          targetCategoryId: targetCategoryId || null,
          metadata: {
            [pdfPath]: importMetadataFromCitationEntry(item.entry),
          },
        });
        const first = Array.isArray(results) ? results[0] : null;
        if (first && (first.status === 'imported' || first.status === 'duplicate')) {
          importedWithPdfCount += 1;
        } else {
          failures.push({
            entryId: item.entry.id,
            title: item.entry.title || item.entry.doi || item.entry.id,
            message: first?.message || 'PDF import failed',
          });
        }
      } catch (error) {
        failures.push({
          entryId: item.entry.id,
          title: item.entry.title || item.entry.doi || item.entry.id,
          message: error instanceof Error ? error.message : String(error ?? 'PDF import failed'),
        });
      }
      continue;
    }

    if (typeof createMetadataOnlyPaper === 'function') {
      try {
        await createMetadataOnlyPaper(item.entry, targetCategoryId || null);
        createdMetadataOnlyCount += 1;
      } catch (error) {
        failures.push({
          entryId: item.entry.id,
          title: item.entry.title || item.entry.doi || item.entry.id,
          message: error instanceof Error ? error.message : String(error ?? 'Create failed'),
        });
      }
    } else {
      queuedEntries.push(item.entry);
    }
  }

  return {
    enrichedCount,
    unchangedCount,
    importedWithPdfCount,
    createdMetadataOnlyCount,
    queuedEntries,
    failures,
  };
}

module.exports = {
  OPEN_CITATION_IMPORT_MODAL_EVENT,
  PENDING_CITATION_IMPORTS_STORAGE_KEY,
  normalizeDoiValue,
  normalizeTitleForMatch,
  parseAuthorRecord,
  detectCitationImportFormat,
  parseBibtexEntries,
  parseRisEntries,
  parseDoiList,
  parseCitationImportText,
  matchImportedCitationsWithLibrary,
  buildEnrichmentUpdateRequest,
  loadPendingCitationImports,
  savePendingCitationImports,
  mergeResolvedMetadataIntoCitationEntry,
  importMetadataFromCitationEntry,
  applyCitationImportBatch,
};
