'use strict';

/**
 * Pure Zotero item -> import metadata mapping shared by the renderer Zotero
 * import and the MCP `paperquay_sync_from_zotero` flow.
 *
 * Keep this file dependency-free: it is loaded both by Vite (renderer) and by
 * the Electron/MCP main process.
 */

const CITATION_KEY_PATTERN = /^[A-Za-z0-9_:.-]+$/;
const ORCID_PATTERN = /^\d{4}-\d{4}-\d{4}-[\dX]{4}$/i;

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeDoi(value) {
  const cleaned = cleanString(value)
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
    .replace(/^doi:\s*/i, '')
    .trim();
  return cleaned || null;
}

function normalizeTags(rawTags) {
  if (!Array.isArray(rawTags)) return [];
  const seen = new Set();
  const result = [];
  for (const entry of rawTags) {
    const name = cleanString(typeof entry === 'string' ? entry : entry?.name);
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(name);
  }
  return result;
}

function splitAuthors(value) {
  return String(value ?? '')
    .split(/[;,，；]/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function normalizeItemType(rawType) {
  const type = String(rawType ?? '').trim().toLowerCase();
  if (!type) return 'journalArticle';
  if (type.includes('booksection') || type.includes('chapter')) return 'bookSection';
  if (type.includes('book') || type.includes('monograph')) return 'book';
  if (type.includes('thesis') || type.includes('dissertation')) return 'thesis';
  if (type.includes('report') || type.includes('whitepaper')) return 'report';
  if (type.includes('conference') || type.includes('proceedings') || type.includes('inproceedings')) return 'conferencePaper';
  if (type.includes('preprint') || type.includes('arxiv')) return 'preprint';
  if (type.includes('journal') || type.includes('article')) return 'journalArticle';
  return String(rawType ?? '').trim() || 'journalArticle';
}

function canonicalizeBcp47Language(value) {
  const normalized = cleanString(value);
  if (!normalized) return null;
  try {
    return Intl.getCanonicalLocales(normalized)[0] || null;
  } catch {
    return null;
  }
}

function isValidCitationKey(value) {
  const normalized = cleanString(value);
  return normalized === '' || CITATION_KEY_PATTERN.test(normalized);
}

function normalizeOrcid(value) {
  const normalized = cleanString(value)
    .replace(/^https?:\/\/(?:www\.)?orcid\.org\//i, '')
    .replace(/^orcid:/i, '')
    .trim();

  if (!ORCID_PATTERN.test(normalized)) return null;

  const compact = normalized.replace(/-/g, '');
  let total = 0;
  for (const digit of compact.slice(0, -1)) {
    total = (total + Number(digit)) * 2;
  }
  const remainder = total % 11;
  const checkValue = (12 - remainder) % 11;
  const expected = checkValue === 10 ? 'X' : String(checkValue);

  return normalized.slice(-1).toUpperCase() === expected
    ? normalized.slice(0, -1) + expected
    : null;
}

/** Stable identity used to de-duplicate Zotero items across collections. */
function zoteroItemIdentity(item) {
  return cleanString(item?.attachmentKey) || cleanString(item?.localPdfPath) || cleanString(item?.itemKey);
}

/**
 * Maps a Zotero library item (desktop local sync or MCP sync) to PaperQuay
 * import metadata, hydrating bibliographic fields and item tags consistently
 * across both paths.
 */
function normalizePaperYear(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 1000 && value <= 2199 ? String(value) : null;
  }
  const trimmed = cleanString(value);
  if (!trimmed) return null;
  const exactOrFloat = /^(\d{4})(?:\.0+)?$/.exec(trimmed);
  if (exactOrFloat) {
    const num = Number(exactOrFloat[1]);
    return num >= 1000 && num <= 2199 ? String(num) : null;
  }
  const dateOrLocalized = /^(\d{4})(?:[-/年](?:\d{1,2}(?:[-/月]\d{1,2}日?)?|.*)|年)$/.exec(trimmed);
  if (dateOrLocalized) {
    const num = Number(dateOrLocalized[1]);
    return num >= 1000 && num <= 2199 ? String(num) : null;
  }
  return null;
}

function buildZoteroItemMetadata(item) {
  const source = item && typeof item === 'object' ? item : {};
  const year = normalizePaperYear(source.year);
  const detailedAuthors = (Array.isArray(source.authors) ? source.authors : [])
    .map((author) => ({
      name: cleanString(author?.name),
      givenName: cleanString(author?.givenName) || null,
      familyName: cleanString(author?.familyName) || null,
      affiliation: cleanString(author?.affiliation) || null,
      orcid: normalizeOrcid(author?.orcid) ?? null,
    }))
    .filter((author) => author.name);
  const authors = detailedAuthors.length > 0
    ? detailedAuthors.map((author) => author.name)
    : splitAuthors(source.creators).filter((author) => author !== 'Unknown Authors');

  const publication = cleanString(source.publication ?? source.publicationTitle) || null;
  const doi = normalizeDoi(source.doi ?? source.DOI);

  const metadata = {
    title: cleanString(source.title) || cleanString(source.attachmentFilename) || cleanString(source.itemKey),
    authors,
    year,
    publication,
    doi,
  };

  const volume = cleanString(source.volume);
  if (volume) metadata.volume = volume;

  const issue = cleanString(source.issue);
  if (issue) metadata.issue = issue;

  const pages = cleanString(source.pages);
  if (pages) metadata.pages = pages;

  const issn = cleanString(source.issn ?? source.ISSN);
  if (issn) metadata.issn = issn;

  const isbn = cleanString(source.isbn ?? source.ISBN);
  if (isbn) metadata.isbn = isbn;

  const publisher = cleanString(source.publisher);
  if (publisher) metadata.publisher = publisher;

  const institution = cleanString(source.institution ?? source.university);
  if (institution) metadata.institution = institution;

  const reportNumber = cleanString(source.reportNumber);
  if (reportNumber) metadata.reportNumber = reportNumber;

  const url = cleanString(source.url);
  if (url) metadata.url = url;

  const abstractText = cleanString(source.abstractText ?? source.abstractNote ?? source.abstract);
  if (abstractText) metadata.abstractText = abstractText;

  const tags = normalizeTags(source.tags ?? source.itemTags);
  if (tags.length > 0) metadata.tags = tags;

  if (source.itemType && source.itemType !== 'journalArticle') {
    metadata.itemType = normalizeItemType(source.itemType);
  }

  if (detailedAuthors.length > 0) {
    metadata.authorDetails = detailedAuthors;
  }

  const language = canonicalizeBcp47Language(source.language);
  if (language) {
    metadata.language = language;
  }

  const citationLine = String(source.extra ?? '')
    .split(/\r?\n/)
    .find((line) => /^citation\s+key\s*:/i.test(line));
  const citationKey = citationLine?.replace(/^citation\s+key\s*:/i, '').trim() || '';
  if (citationKey && isValidCitationKey(citationKey)) {
    metadata.citationKey = citationKey;
  }

  return metadata;
}

module.exports = {
  buildZoteroItemMetadata,
  zoteroItemIdentity,
  splitAuthors,
  normalizeDoi,
  normalizeItemType,
  normalizeTags,
  canonicalizeBcp47Language,
  isValidCitationKey,
  normalizeOrcid,
  normalizePaperYear,
};
