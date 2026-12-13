'use strict';

/**
 * Citation formatters shared by the MCP server.
 *
 * Mirrors `src/utils/bibtex.ts` closely enough that an agent exporting a
 * citation gets the same key, entry type, and field mapping the app's export
 * uses. Kept dependency-free so the bundled MCP server can require it.
 */

const BIBTEX_SPECIAL_CHAR_PATTERN = /[&%$#_{}]/g;
const CITATION_KEY_STOP_WORDS = new Set([
  'a', 'an', 'the', 'on', 'of', 'for', 'and', 'with', 'in', 'to', 'by', 'from', 'at', 'as',
]);
const CONFERENCE_PATTERN =
  /conference|proceedings|workshop|symposium|congress|meeting|sig[a-z]+|ieee|acm|cvpr|iccv|eccv|neurips|icml|iclr|acl|emnlp|naacl|aaai|ijcai|kdd|www|chi|uist|interspeech|icassp/i;
const BOOK_PATTERN = /book|monograph|handbook|springer|press\b/i;
const PREPRINT_PATTERN = /arxiv|preprint|biorxiv|medrxiv|ssrn|chemrxiv/i;

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function escapeBibtexValue(value) {
  return String(value || '').replace(BIBTEX_SPECIAL_CHAR_PATTERN, (char) => `\\${char}`);
}

function normalizeAscii(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .trim();
}

function firstSignificantTitleWord(title) {
  const words = normalizeAscii(title).toLowerCase().split(/\s+/).filter(Boolean);
  for (const word of words) {
    if (!CITATION_KEY_STOP_WORDS.has(word)) return word;
  }
  return words[0] ?? '';
}

function authorFamilyName(author) {
  const family = text(author?.familyName);
  if (family) return family;
  const name = text(author?.name);
  if (!name) return '';
  const parts = name.split(/\s+/);
  return parts[parts.length - 1] ?? '';
}

/** 将 1-based 序号映射为 b, c, ..., z, aa, ab, ...，避免超出 z 后溢出非字母字符。 */
function alphaKeySuffix(index) {
  let n = index;
  let suffix = '';
  while (n >= 0) {
    suffix = String.fromCharCode(97 + (n % 26)) + suffix;
    n = Math.floor(n / 26) - 1;
  }
  return suffix;
}

function claimUniqueCitationKey(base, usedKeys) {
  if (!usedKeys) return base;
  if (!usedKeys.has(base)) {
    usedKeys.add(base);
    return base;
  }
  let index = 1;
  let candidate = `${base}${alphaKeySuffix(index)}`;
  while (usedKeys.has(candidate)) {
    index += 1;
    candidate = `${base}${alphaKeySuffix(index)}`;
  }
  usedKeys.add(candidate);
  return candidate;
}

function buildCitationKey(paper, usedKeys) {
  const family = normalizeAscii(authorFamilyName(paper?.authors?.[0])).toLowerCase().replace(/\s+/g, '');
  const year = text(paper?.year).replace(/[^0-9]/g, '').slice(0, 4);
  const titleWord = firstSignificantTitleWord(paper?.title);
  let base = `${family || 'paper'}${year || ''}${titleWord || 'untitled'}`;
  if (!base) base = `paper${String(paper?.id || '').replace(/[^a-zA-Z0-9]/g, '')}`;
  return claimUniqueCitationKey(base, usedKeys);
}

function inferBibtexEntryType(paper) {
  const itemType = text(paper?.itemType).toLowerCase();
  if (itemType === 'book') return 'book';
  if (itemType === 'booksection' || itemType === 'chapter') return 'incollection';
  if (itemType === 'thesis' || itemType === 'dissertation') {
    const haystack = `${text(paper?.title)} ${text(paper?.publication)}`.toLowerCase();
    return haystack.includes('master') || haystack.includes('硕士') ? 'mastersthesis' : 'phdthesis';
  }
  if (itemType === 'report' || itemType === 'techreport') return 'techreport';
  if (itemType === 'conferencepaper' || itemType === 'conference') return 'inproceedings';
  if (itemType === 'journalarticle') return 'article';
  if (itemType === 'preprint' || itemType === 'misc') return 'misc';

  const publication = text(paper?.publication);
  if (publication) {
    if (PREPRINT_PATTERN.test(publication)) return 'misc';
    if (CONFERENCE_PATTERN.test(publication)) return 'inproceedings';
    if (BOOK_PATTERN.test(publication)) return 'book';
    return 'article';
  }
  return text(paper?.doi) ? 'article' : 'misc';
}

function formatBibtexAuthors(authors) {
  return (Array.isArray(authors) ? authors : [])
    .map((author) => {
      const name = text(author?.name);
      if (!name) return '';
      const family = text(author?.familyName);
      const given = text(author?.givenName);
      if (family) return given ? `${family}, ${given}` : family;
      const parts = name.split(/\s+/);
      if (parts.length === 1) return name;
      return `${parts[parts.length - 1]}, ${parts.slice(0, -1).join(' ')}`;
    })
    .filter(Boolean)
    .join(' and ');
}

function paperToBibtexEntry(paper, options, usedKeys) {
  const dialect = options.dialect === 'biblatex' ? 'biblatex' : 'bibtex';
  const entryType = inferBibtexEntryType(paper);
  const explicitKey = text(paper.citationKey);
  const citationKey = explicitKey
    ? claimUniqueCitationKey(explicitKey, usedKeys)
    : buildCitationKey(paper, usedKeys);
  const fields = [];
  const hasField = (key) => fields.some(([name]) => name === key);

  fields.push(['title', escapeBibtexValue(text(paper.title))]);
  const authors = formatBibtexAuthors(paper.authors);
  if (authors) fields.push(['author', escapeBibtexValue(authors)]);

  const year = text(paper.year).replace(/[^0-9]/g, '').slice(0, 4);
  if (year) fields.push(['year', year]);

  const publication = text(paper.publication);
  if (publication) {
    if (entryType === 'inproceedings' || entryType === 'incollection') {
      fields.push(['booktitle', escapeBibtexValue(publication)]);
    } else if (entryType === 'article') {
      fields.push(['journal', escapeBibtexValue(publication)]);
    } else if (entryType === 'book') {
      fields.push(['publisher', escapeBibtexValue(text(paper.publisher) || publication)]);
    } else if (entryType === 'techreport') {
      fields.push(['institution', escapeBibtexValue(text(paper.institution) || publication)]);
    } else if (entryType === 'phdthesis' || entryType === 'mastersthesis') {
      fields.push(['school', escapeBibtexValue(text(paper.institution) || publication)]);
    } else {
      fields.push(['howpublished', escapeBibtexValue(publication)]);
    }
  }

  const publisher = text(paper.publisher);
  if (publisher && ['book', 'incollection', 'misc'].includes(entryType) && !hasField('publisher')) {
    fields.push(['publisher', escapeBibtexValue(publisher)]);
  }

  const institution = text(paper.institution);
  if (institution) {
    if (entryType === 'techreport' && !hasField('institution')) {
      fields.push(['institution', escapeBibtexValue(institution)]);
    } else if ((entryType === 'phdthesis' || entryType === 'mastersthesis') && !hasField('school')) {
      fields.push(['school', escapeBibtexValue(institution)]);
    }
  }

  const reportNumber = text(paper.reportNumber);
  if (reportNumber) fields.push(['number', escapeBibtexValue(reportNumber)]);
  const volume = text(paper.volume);
  if (volume) fields.push(['volume', escapeBibtexValue(volume)]);
  const issue = text(paper.issue);
  if (issue && !hasField('number')) fields.push(['number', escapeBibtexValue(issue)]);
  const pages = text(paper.pages);
  if (pages) fields.push(['pages', escapeBibtexValue(pages)]);
  const isbn = text(paper.isbn);
  if (isbn) fields.push(['isbn', escapeBibtexValue(isbn)]);
  const issn = text(paper.issn);
  if (issn) fields.push(['issn', escapeBibtexValue(issn)]);
  const language = text(paper.language);
  if (language) fields.push(['language', escapeBibtexValue(language)]);
  const doi = text(paper.doi);
  if (doi) fields.push(['doi', doi]);
  const url = text(paper.url);
  if (url) fields.push(['url', url]);

  if (options.includeAbstract !== false && text(paper.abstractText)) {
    fields.push(['abstract', escapeBibtexValue(text(paper.abstractText))]);
  }
  if (options.includeKeywords !== false && Array.isArray(paper.keywords) && paper.keywords.length > 0) {
    const keywords = paper.keywords.map((keyword) => escapeBibtexValue(text(keyword))).filter(Boolean);
    if (keywords.length > 0) fields.push(['keywords', keywords.join(', ')]);
  }

  const titleZh = text(paper.titleZh);
  if (titleZh && titleZh !== text(paper.title)) {
    fields.push([dialect === 'biblatex' ? 'titleaddon' : 'note', escapeBibtexValue(titleZh)]);
  }

  const body = fields.map(([key, value]) => `  ${key} = {${value}}`).join(',\n');
  return `@${entryType}{${citationKey},\n${body}\n}`;
}

function formatBibtex(papers, options = {}) {
  const usedKeys = new Set();
  const entries = (Array.isArray(papers) ? papers : [])
    .filter((paper) => text(paper?.title))
    .map((paper) => paperToBibtexEntry(paper, options, usedKeys));
  return `${entries.join('\n\n')}\n`;
}

const RIS_TYPE_BY_ITEM_TYPE = {
  journalarticle: 'JOUR',
  conferencepaper: 'CONF',
  conference: 'CONF',
  book: 'BOOK',
  booksection: 'CHAP',
  chapter: 'CHAP',
  thesis: 'THES',
  dissertation: 'THES',
  report: 'RPRT',
  techreport: 'RPRT',
  preprint: 'GEN',
  misc: 'GEN',
};

function risType(paper) {
  const itemType = text(paper?.itemType).toLowerCase();
  if (RIS_TYPE_BY_ITEM_TYPE[itemType]) return RIS_TYPE_BY_ITEM_TYPE[itemType];
  const entry = inferBibtexEntryType(paper);
  if (entry === 'article') return 'JOUR';
  if (entry === 'inproceedings') return 'CONF';
  if (entry === 'book') return 'BOOK';
  if (entry === 'incollection') return 'CHAP';
  if (entry === 'phdthesis' || entry === 'mastersthesis') return 'THES';
  if (entry === 'techreport') return 'RPRT';
  return 'GEN';
}

function splitPages(pages) {
  const value = text(pages);
  const match = value.match(/^\s*([A-Za-z]?\d+)\s*[-–—]\s*([A-Za-z]?\d+)\s*$/);
  if (!match) return { start: value, end: '' };
  return { start: match[1], end: match[2] };
}

function risAuthors(authors) {
  return (Array.isArray(authors) ? authors : [])
    .map((author) => {
      const name = text(author?.name);
      if (!name) return '';
      const family = text(author?.familyName);
      const given = text(author?.givenName);
      if (family) return given ? `${family}, ${given}` : family;
      return name;
    })
    .filter(Boolean);
}

function formatRis(papers) {
  const blocks = [];
  for (const paper of Array.isArray(papers) ? papers : []) {
    if (!text(paper?.title)) continue;
    const lines = [`TY  - ${risType(paper)}`, `TI  - ${text(paper.title)}`];
    for (const author of risAuthors(paper.authors)) lines.push(`AU  - ${author}`);
    const year = text(paper.year).replace(/[^0-9]/g, '').slice(0, 4);
    if (year) lines.push(`PY  - ${year}`);
    if (text(paper.publication)) lines.push(`JO  - ${text(paper.publication)}`);
    if (text(paper.volume)) lines.push(`VL  - ${text(paper.volume)}`);
    if (text(paper.issue)) lines.push(`IS  - ${text(paper.issue)}`);
    const { start, end } = splitPages(paper.pages);
    if (start) lines.push(`SP  - ${start}`);
    if (end) lines.push(`EP  - ${end}`);
    if (text(paper.publisher)) lines.push(`PB  - ${text(paper.publisher)}`);
    if (text(paper.institution)) lines.push(`PB  - ${text(paper.institution)}`);
    if (text(paper.doi)) lines.push(`DO  - ${text(paper.doi)}`);
    if (text(paper.url)) lines.push(`UR  - ${text(paper.url)}`);
    if (text(paper.isbn)) lines.push(`SN  - ${text(paper.isbn)}`);
    else if (text(paper.issn)) lines.push(`SN  - ${text(paper.issn)}`);
    if (text(paper.abstractText)) lines.push(`AB  - ${text(paper.abstractText)}`);
    for (const keyword of Array.isArray(paper.keywords) ? paper.keywords : []) {
      if (text(keyword)) lines.push(`KW  - ${text(keyword)}`);
    }
    lines.push('ER  - ');
    blocks.push(lines.join('\n'));
  }
  return blocks.length > 0 ? `${blocks.join('\n\n')}\n` : '';
}

const CSL_TYPE_BY_ITEM_TYPE = {
  journalarticle: 'article-journal',
  conferencepaper: 'paper-conference',
  conference: 'paper-conference',
  book: 'book',
  booksection: 'chapter',
  chapter: 'chapter',
  thesis: 'thesis',
  dissertation: 'thesis',
  report: 'report',
  techreport: 'report',
  preprint: 'article',
  misc: 'document',
};

function cslType(paper) {
  const itemType = text(paper?.itemType).toLowerCase();
  if (CSL_TYPE_BY_ITEM_TYPE[itemType]) return CSL_TYPE_BY_ITEM_TYPE[itemType];
  const entry = inferBibtexEntryType(paper);
  if (entry === 'article') return 'article-journal';
  if (entry === 'inproceedings') return 'paper-conference';
  if (entry === 'book') return 'book';
  if (entry === 'incollection') return 'chapter';
  if (entry === 'phdthesis' || entry === 'mastersthesis') return 'thesis';
  if (entry === 'techreport') return 'report';
  return 'document';
}

function cslAuthors(authors) {
  return (Array.isArray(authors) ? authors : [])
    .map((author) => {
      const family = text(author?.familyName);
      const given = text(author?.givenName);
      const name = text(author?.name);
      if (family || given) {
        return { ...(family ? { family } : {}), ...(given ? { given } : {}), ...(name ? { literal: name } : {}) };
      }
      if (!name) return null;
      return { literal: name };
    })
    .filter(Boolean);
}

function formatCslJson(papers) {
  return (Array.isArray(papers) ? papers : [])
    .filter((paper) => text(paper?.title))
    .map((paper) => {
      const year = text(paper.year).replace(/[^0-9]/g, '').slice(0, 4);
      const entry = {
        id: text(paper.citationKey) || text(paper.id) || buildCitationKey(paper),
        type: cslType(paper),
        title: text(paper.title),
      };
      const authors = cslAuthors(paper.authors);
      if (authors.length > 0) entry.author = authors;
      if (year) entry.issued = { 'date-parts': [[Number(year)]] };
      if (text(paper.publication)) entry['container-title'] = text(paper.publication);
      if (text(paper.publisher)) {
        entry.publisher = text(paper.publisher);
      } else if (text(paper.institution)) {
        entry.publisher = text(paper.institution);
      }
      if (text(paper.institution)) {
        entry.authority = text(paper.institution);
      }
      if (text(paper.volume)) entry.volume = text(paper.volume);
      if (text(paper.issue)) entry.issue = text(paper.issue);
      if (text(paper.pages)) entry.page = text(paper.pages);
      if (text(paper.doi)) entry.DOI = text(paper.doi);
      if (text(paper.url)) entry.URL = text(paper.url);
      if (text(paper.isbn)) entry.ISBN = text(paper.isbn);
      if (text(paper.issn)) entry.ISSN = text(paper.issn);
      if (text(paper.language)) entry.language = text(paper.language);
      if (text(paper.abstractText)) entry.abstract = text(paper.abstractText);
      if (Array.isArray(paper.keywords) && paper.keywords.length > 0) {
        entry.keyword = paper.keywords.map((keyword) => text(keyword)).filter(Boolean).join(', ');
      }
      if (text(paper.titleZh)) entry['title-zh'] = text(paper.titleZh);
      return entry;
    });
}

module.exports = {
  buildCitationKey,
  escapeBibtexValue,
  formatBibtex,
  formatCslJson,
  formatRis,
  inferBibtexEntryType,
};
