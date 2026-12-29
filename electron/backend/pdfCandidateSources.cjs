'use strict';

/**
 * Structured external PDF candidate source adapters (Stage D · B10).
 *
 * Privacy & safety invariants:
 * - Queries ONLY the sources explicitly selected by the user (`doi`, `crossref`, `core`).
 * - Transmits ONLY public bibliographic identifiers (normalized DOI or paper title).
 *   Never transmits local paths, notes, tags, annotations, or private user fields.
 * - Never auto-downloads PDFs and never auto-replaces attachments.
 */

const { fetchJsonLimited } = require('./httpIO.cjs');

/** @typedef {'doi' | 'crossref' | 'core'} ExternalPdfSourceId */
/** @typedef {'permission-denied' | 'not-found' | 'service-error'} ExternalSourceErrorCode */

/**
 * @typedef {{
 *   field: string;
 *   page: number | null;
 *   expected: string;
 *   actual: string;
 *   conflict: boolean;
 * }} ExternalCandidateEvidence
 */

/**
 * @typedef {{
 *   source: ExternalPdfSourceId;
 *   versionDescription: string;
 *   publicUrl: string;
 *   fileSize: number | null;
 *   pageCount: number | null;
 *   evidence: ExternalCandidateEvidence[];
 *   conflicts: string[];
 *   doi: string | null;
 *   title: string | null;
 * }} ExternalPdfCandidate
 */

/**
 * @typedef {{
 *   source: ExternalPdfSourceId;
 *   code: ExternalSourceErrorCode;
 *   statusCode: number | null;
 *   message: string;
 * }} ExternalSourceError
 */

/**
 * @typedef {{
 *   url: string;
 *   source: ExternalPdfSourceId;
 *   label: string;
 *   headers?: Record<string, string>;
 *   timeoutMs?: number;
 *   signal?: AbortSignal;
 * }} ExternalFetchRequest
 */

/** @typedef {(url: string, options?: Omit<ExternalFetchRequest, 'url'>) => Promise<any>} ExternalFetchJson */

/** @type {readonly ExternalPdfSourceId[]} */
const SUPPORTED_EXTERNAL_SOURCES = Object.freeze(['doi', 'crossref', 'core']);
const VALID_SOURCE_SET = new Set(SUPPORTED_EXTERNAL_SOURCES);
const DEFAULT_TIMEOUT_MS = 12_000;

/** @param {unknown} value */
const normalizeText = (value) => String(value ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/**
 * Normalize a DOI string (strip URL/prefix, validate syntax, reject query/fragment/backslash).
 * @param {unknown} raw
 * @returns {string | null}
 */
function normalizeDoi(raw) {
  let value = String(raw ?? '').trim();
  if (!value) return null;
  value = value
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
    .replace(/^doi\s*:\s*/i, '')
    .trim()
    .replace(/[.,;]+$/, '');
  if (!value || /[?#\\\s\p{Cc}]/u.test(value)) return null;
  if (!/^10\.\d{4,9}\/[-._;()/:a-z0-9]+$/i.test(value)) return null;
  return value.toLowerCase();
}

/**
 * Sanitize a public title for query transmission.
 * @param {unknown} raw
 * @returns {string | null}
 */
function sanitizePublicTitle(raw) {
  const value = String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
  return value || null;
}

/**
 * Validate and normalize an external `http:` / `https:` URL.
 * @param {unknown} raw
 * @returns {string | null}
 */
function sanitizePublicUrl(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  try {
    const parsed = new URL(text);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Canonicalize a URL for deduplication.
 * @param {string} rawUrl
 * @returns {string}
 */
function canonicalUrlKey(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    parsed.hash = '';
    const pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${pathname}${parsed.search}`;
  } catch {
    return rawUrl.trim().toLowerCase();
  }
}

/** @param {unknown} value @returns {number | null} */
function toPositiveInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null;
}

/**
 * Compute page count from explicit integer or `start-end` string.
 * @param {unknown} explicitCount
 * @param {unknown} pagesRange
 * @returns {number | null}
 */
function resolvePageCount(explicitCount, pagesRange) {
  const direct = toPositiveInt(explicitCount);
  if (direct !== null) return direct;
  const match = typeof pagesRange === 'string' ? pagesRange.match(/^\s*(\d+)\s*[-–—‑]\s*(\d+)\s*$/) : null;
  if (!match) return null;
  const count = Number(match[2]) - Number(match[1]) + 1;
  return Number.isInteger(count) && count > 0 ? count : null;
}

/**
 * Extract year from CSL/Crossref date parts or scalar year fields.
 * @param {any} record
 * @returns {string | null}
 */
function extractYear(record) {
  const direct = record?.yearPublished ?? record?.year ?? record?.publishedYear;
  if (direct !== undefined && direct !== null && /^\d{4}$/.test(String(direct).trim())) {
    return String(direct).trim();
  }
  const dateFields = [record?.issued, record?.published, record?.['published-print'], record?.['published-online'], record?.created];
  for (const field of dateFields) {
    const part = field?.['date-parts']?.[0]?.[0];
    if (part !== undefined && part !== null && /^\d{4}$/.test(String(part).trim())) {
      return String(part).trim();
    }
  }
  if (typeof record?.publishedDate === 'string') {
    const match = record.publishedDate.match(/\b((?:19|20)\d{2})\b/);
    if (match?.[1]) return match[1];
  }
  return null;
}

/**
 * Extract author names from DOI/Crossref/CORE author arrays.
 * @param {any} rawAuthors
 * @returns {string[]}
 */
function extractAuthorNames(rawAuthors) {
  if (!Array.isArray(rawAuthors)) return [];
  /** @type {string[]} */
  const names = [];
  for (const author of rawAuthors) {
    if (typeof author === 'string' && author.trim()) {
      names.push(author.trim());
    } else if (author && typeof author === 'object') {
      const combined = author.name
        || [author.given, author.family].filter(Boolean).join(' ')
        || [author.givenName, author.familyName].filter(Boolean).join(' ')
        || author.family
        || author.familyName;
      if (typeof combined === 'string' && combined.trim()) {
        names.push(combined.trim());
      }
    }
  }
  return names;
}

/**
 * Describe content version from publisher/repository metadata.
 * @param {ExternalPdfSourceId} source
 * @param {string | null | undefined} rawVersion
 * @param {boolean} isDirectPdf
 * @returns {string}
 */
function formatVersionDescription(source, rawVersion, isDirectPdf) {
  const token = String(rawVersion ?? '').trim().toLowerCase();
  if (token === 'vor' || token === 'version-of-record' || token === 'published') {
    return isDirectPdf ? 'Version of Record (PDF)' : 'Version of Record';
  }
  if (token === 'am' || token === 'accepted' || token === 'accepted-manuscript') {
    return isDirectPdf ? 'Accepted Manuscript (PDF)' : 'Accepted Manuscript';
  }
  if (token === 'preprint' || token === 'posted-content') {
    return isDirectPdf ? 'Preprint (PDF)' : 'Preprint';
  }
  if (token === 'tdm') return 'Text Mining Full Text';
  if (rawVersion && String(rawVersion).trim()) return String(rawVersion).trim();
  if (source === 'core') return isDirectPdf ? 'Open-Access Repository PDF' : 'Open-Access Repository Record';
  if (source === 'crossref') return isDirectPdf ? 'Publisher Full Text (Crossref)' : 'Publisher Record (Crossref)';
  return isDirectPdf ? 'Publisher Full Text (DOI)' : 'Publisher Record (DOI)';
}

/**
 * Compare a candidate record against local paper metadata (strictly local comparison).
 * @param {{
 *   doi: string | null;
 *   title: string | null;
 *   year: string | null;
 *   authors: string[];
 *   pageCount: number | null;
 * }} expected
 * @param {{
 *   doi: string | null;
 *   title: string | null;
 *   year: string | null;
 *   authors: string[];
 *   pageCount: number | null;
 * }} actual
 * @returns {{ evidence: ExternalCandidateEvidence[]; conflicts: string[] }}
 */
function compareWithLocalPaper(expected, actual) {
  /** @type {ExternalCandidateEvidence[]} */
  const evidence = [];
  /** @type {string[]} */
  const conflicts = [];

  /** @param {string} field @param {string} exp @param {string} act @param {boolean} conflict */
  function push(field, exp, act, conflict) {
    evidence.push({ field, page: null, expected: exp, actual: act, conflict });
    if (conflict && !conflicts.includes(field)) conflicts.push(field);
  }

  if (actual.doi) {
    const conflict = Boolean(expected.doi && actual.doi !== expected.doi);
    push('doi', expected.doi ?? '', actual.doi, conflict);
  }
  if (actual.title) {
    const expNorm = normalizeText(expected.title);
    const actNorm = normalizeText(actual.title);
    const match = !expNorm || expNorm === actNorm || actNorm.includes(expNorm) || expNorm.includes(actNorm);
    push('title', expected.title ?? '', actual.title, !match);
  }
  if (actual.year) {
    const conflict = Boolean(expected.year && actual.year !== expected.year);
    push('year', expected.year ?? '', actual.year, conflict);
  }
  if (actual.authors.length > 0 && expected.authors.length > 0) {
    const actualNorm = actual.authors.map(normalizeText).filter(Boolean);
    const anyMatch = expected.authors.some((expectedAuthor) => {
      const parts = expectedAuthor.trim().split(/\s+/).filter(Boolean);
      const surname = normalizeText(parts.at(-1) ?? expectedAuthor);
      const full = normalizeText(expectedAuthor);
      return actualNorm.some((candidateAuthor) =>
        (surname && candidateAuthor.includes(surname)) || (full && candidateAuthor.includes(full)),
      );
    });
    push('author', expected.authors.join(', '), actual.authors.join(', '), !anyMatch);
  }
  if (actual.pageCount !== null && expected.pageCount !== null) {
    const conflict = actual.pageCount !== expected.pageCount;
    push('pages', String(expected.pageCount), String(actual.pageCount), conflict);
  }

  return { evidence, conflicts };
}

/**
 * Classify a transport/HTTP error into structured per-source error codes.
 * @param {ExternalPdfSourceId} source
 * @param {any} error
 * @returns {ExternalSourceError}
 */
function classifySourceError(source, error) {
  const message = error instanceof Error ? error.message : String(error ?? 'External source request failed');
  let statusCode = toPositiveInt(error?.status ?? error?.statusCode);
  if (statusCode === null) {
    const match = message.match(/\bHTTP\s+(\d{3})\b/i);
    if (match?.[1]) statusCode = Number(match[1]);
  }

  const rawCode = String(error?.code ?? '').toUpperCase();
  /** @type {ExternalSourceErrorCode} */
  let code = 'service-error';
  if (statusCode === 401 || statusCode === 403 || rawCode === 'PERMISSION_DENIED' || rawCode === 'UNAUTHORIZED' || rawCode === 'FORBIDDEN') {
    code = 'permission-denied';
  } else if (statusCode === 404 || rawCode === 'NOT_FOUND') {
    code = 'not-found';
  }

  return { source, code, statusCode, message };
}

/**
 * Build candidate(s) from a DOI CSL-JSON response.
 * @param {any} data
 * @param {{ doi: string | null; title: string | null; year: string | null; authors: string[]; pageCount: number | null }} expected
 * @returns {ExternalPdfCandidate[]}
 */
function parseDoiPayload(data, expected) {
  if (!data || typeof data !== 'object') return [];
  const doi = normalizeDoi(data.DOI ?? data.doi) ?? expected.doi;
  const rawTitle = Array.isArray(data.title) ? data.title[0] : data.title;
  const title = sanitizePublicTitle(rawTitle);
  const year = extractYear(data);
  const authors = extractAuthorNames(data.author ?? data.authors);
  const pageCount = resolvePageCount(data.pageCount, data.page ?? data.pages);
  const fileSize = toPositiveInt(data.fileSize ?? data.size);
  const links = Array.isArray(data.link) ? data.link : [];
  const pdfLink = links.find((/** @type {any} */ l) => /pdf/i.test(String(l?.['content-type'] ?? '')) && sanitizePublicUrl(l?.URL));
  const bestLink = pdfLink ?? links.find((/** @type {any} */ l) => sanitizePublicUrl(l?.URL));
  const publicUrl = sanitizePublicUrl(bestLink?.URL)
    ?? sanitizePublicUrl(data.URL ?? data.url)
    ?? (doi ? `https://doi.org/${doi.split('/').map(encodeURIComponent).join('/')}` : null);
  if (!publicUrl) return [];

  const isPdf = Boolean(pdfLink || /\.pdf(?:$|\?)/i.test(publicUrl));
  const versionDescription = formatVersionDescription(
    'doi',
    data.versionDescription ?? bestLink?.['content-version'] ?? data.version ?? data.type,
    isPdf,
  );
  const { evidence, conflicts } = compareWithLocalPaper(expected, { doi, title, year, authors, pageCount });
  return [{
    source: 'doi',
    versionDescription,
    publicUrl,
    fileSize: toPositiveInt(bestLink?.fileSize ?? bestLink?.size) ?? fileSize,
    pageCount,
    evidence,
    conflicts,
    doi,
    title,
  }];
}

/**
 * Build candidate(s) from a Crossref works response.
 * @param {any} data
 * @param {{ doi: string | null; title: string | null; year: string | null; authors: string[]; pageCount: number | null }} expected
 * @returns {ExternalPdfCandidate[]}
 */
function parseCrossrefPayload(data, expected) {
  const message = data?.message ?? data;
  if (!message || typeof message !== 'object') return [];
  const works = Array.isArray(message.items) ? message.items : [message];
  /** @type {ExternalPdfCandidate[]} */
  const candidates = [];

  for (const work of works) {
    if (!work || typeof work !== 'object') continue;
    const doi = normalizeDoi(work.DOI ?? work.doi);
    const rawTitle = Array.isArray(work.title) ? work.title[0] : work.title;
    const title = sanitizePublicTitle(rawTitle);
    const year = extractYear(work);
    const authors = extractAuthorNames(work.author ?? work.authors);
    const pageCount = resolvePageCount(work.pageCount, work.page ?? work.pages);
    const links = Array.isArray(work.link) ? work.link : [];
    const pdfLink = links.find((/** @type {any} */ l) => /pdf/i.test(String(l?.['content-type'] ?? '')) && sanitizePublicUrl(l?.URL));
    const bestLink = pdfLink ?? links.find((/** @type {any} */ l) => sanitizePublicUrl(l?.URL));
    const publicUrl = sanitizePublicUrl(bestLink?.URL)
      ?? sanitizePublicUrl(work.URL ?? work.url)
      ?? (doi ? `https://doi.org/${doi.split('/').map(encodeURIComponent).join('/')}` : null);
    if (!publicUrl) continue;

    const isPdf = Boolean(pdfLink || /\.pdf(?:$|\?)/i.test(publicUrl));
    const versionDescription = formatVersionDescription(
      'crossref',
      work.versionDescription ?? bestLink?.['content-version'] ?? work.subtype ?? work.type,
      isPdf,
    );
    const fileSize = toPositiveInt(bestLink?.fileSize ?? bestLink?.size ?? work.fileSize ?? work.size);
    const { evidence, conflicts } = compareWithLocalPaper(expected, { doi, title, year, authors, pageCount });
    candidates.push({
      source: 'crossref',
      versionDescription,
      publicUrl,
      fileSize,
      pageCount,
      evidence,
      conflicts,
      doi,
      title,
    });
  }
  return candidates;
}

/**
 * Build candidate(s) from a CORE v3 works search response.
 * @param {any} data
 * @param {{ doi: string | null; title: string | null; year: string | null; authors: string[]; pageCount: number | null }} expected
 * @returns {ExternalPdfCandidate[]}
 */
function parseCorePayload(data, expected) {
  const items = Array.isArray(data)
    ? data
    : Array.isArray(data?.results)
      ? data.results
      : Array.isArray(data?.data)
        ? data.data
        : [];
  /** @type {ExternalPdfCandidate[]} */
  const candidates = [];

  for (const work of items) {
    if (!work || typeof work !== 'object') continue;
    const doi = normalizeDoi(work.doi ?? work.DOI);
    const title = sanitizePublicTitle(work.title);
    const year = extractYear(work);
    const authors = extractAuthorNames(work.authors ?? work.author);
    const pageCount = resolvePageCount(work.pageCount, work.pages);
    const fileSize = toPositiveInt(work.fileSize ?? work.size ?? work.pdfSize);
    const downloadLink = Array.isArray(work.links)
      ? work.links.find((/** @type {any} */ l) => String(l?.type ?? '').toLowerCase() === 'download' && sanitizePublicUrl(l?.url))
      : null;
    const sourceFulltextUrl = Array.isArray(work.sourceFulltextUrls)
      ? work.sourceFulltextUrls.map(sanitizePublicUrl).find(Boolean)
      : null;
    const publicUrl = sanitizePublicUrl(work.downloadUrl)
      ?? sanitizePublicUrl(downloadLink?.url)
      ?? sourceFulltextUrl
      ?? (Array.isArray(work.urls) ? work.urls.map(sanitizePublicUrl).find(Boolean) : null)
      ?? (doi ? `https://doi.org/${doi.split('/').map(encodeURIComponent).join('/')}` : null);
    if (!publicUrl) continue;

    const isPdf = Boolean(work.downloadUrl || downloadLink || /\.pdf(?:$|\?)/i.test(publicUrl));
    const versionDescription = formatVersionDescription(
      'core',
      work.versionDescription ?? work.documentType,
      isPdf,
    );
    const { evidence, conflicts } = compareWithLocalPaper(expected, { doi, title, year, authors, pageCount });
    candidates.push({
      source: 'core',
      versionDescription,
      publicUrl,
      fileSize,
      pageCount,
      evidence,
      conflicts,
      doi,
      title,
    });
  }
  return candidates;
}

/**
 * Deduplicate candidates sharing the same normalized DOI or normalized public URL.
 * Prefers candidates with fewer conflicts, direct PDF URLs, and richer file metadata.
 * @param {ExternalPdfCandidate[]} rawCandidates
 * @returns {{ candidates: ExternalPdfCandidate[]; deduplicatedCount: number }}
 */
function deduplicateCandidates(rawCandidates) {
  /** @type {ExternalPdfCandidate[]} */
  const kept = [];
  /** @type {Map<string, number>} */
  const byUrl = new Map();
  /** @type {Map<string, number>} */
  const byDoi = new Map();
  let deduplicatedCount = 0;

  /** @param {ExternalPdfCandidate} item */
  const richnessScore = (item) => (
    (item.conflicts.length === 0 ? 10 : 0)
    + (/\.pdf(?:$|\?)/i.test(item.publicUrl) ? 4 : 0)
    + (item.fileSize !== null ? 2 : 0)
    + (item.pageCount !== null ? 2 : 0)
  );

  /** @param {ExternalPdfCandidate} base @param {ExternalPdfCandidate} incoming */
  function mergeInto(base, incoming) {
    const preferIncoming = richnessScore(incoming) > richnessScore(base);
    const primary = preferIncoming ? incoming : base;
    const secondary = preferIncoming ? base : incoming;
    /** @type {ExternalCandidateEvidence[]} */
    const evidence = [...primary.evidence];
    for (const item of secondary.evidence) {
      const exists = evidence.some((e) => e.field === item.field && e.actual === item.actual && e.conflict === item.conflict);
      if (!exists) evidence.push(item);
    }
    const conflicts = [...new Set([...primary.conflicts, ...secondary.conflicts])];
    return {
      source: primary.source,
      versionDescription: primary.versionDescription,
      publicUrl: primary.publicUrl,
      fileSize: primary.fileSize ?? secondary.fileSize,
      pageCount: primary.pageCount ?? secondary.pageCount,
      evidence,
      conflicts,
      doi: primary.doi ?? secondary.doi,
      title: primary.title ?? secondary.title,
    };
  }

  for (const candidate of rawCandidates) {
    const urlKey = canonicalUrlKey(candidate.publicUrl);
    const doiKey = candidate.doi ? normalizeDoi(candidate.doi) : null;
    const existingIndex = byUrl.get(urlKey) ?? (doiKey ? byDoi.get(doiKey) : undefined);

    if (existingIndex !== undefined) {
      deduplicatedCount += 1;
      const merged = mergeInto(kept[existingIndex], candidate);
      kept[existingIndex] = merged;
      byUrl.set(canonicalUrlKey(merged.publicUrl), existingIndex);
      if (merged.doi) {
        const mergedDoi = normalizeDoi(merged.doi);
        if (mergedDoi) byDoi.set(mergedDoi, existingIndex);
      }
      continue;
    }

    const index = kept.length;
    kept.push(candidate);
    byUrl.set(urlKey, index);
    if (doiKey) byDoi.set(doiKey, index);
  }

  kept.sort((a, b) => a.conflicts.length - b.conflicts.length || richnessScore(b) - richnessScore(a));
  return { candidates: kept, deduplicatedCount };
}

/**
 * Default production JSON fetcher backed by `electron/backend/httpIO.cjs`.
 * @type {ExternalFetchJson}
 */
function defaultFetchJson(url, options) {
  return fetchJsonLimited(url, options?.label ?? 'External PDF source', {
    headers: options?.headers,
    timeoutMs: options?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    signal: options?.signal,
  });
}

/**
 * Query ONLY user-selected external sources (`doi`, `crossref`, `core`) using ONLY public
 * DOI or title identifiers. Never downloads files or mutates local library state.
 *
 * @param {{
 *   doi?: string | null;
 *   title?: string | null;
 *   year?: string | number | null;
 *   authors?: Array<{ name?: string; familyName?: string } | string>;
 *   pages?: string | null;
 *   sources: ExternalPdfSourceId[];
 * }} request
 * @param {{ fetchJson?: ExternalFetchJson; timeoutMs?: number; signal?: AbortSignal }} [options]
 * @returns {Promise<{
 *   candidates: ExternalPdfCandidate[];
 *   errors: ExternalSourceError[];
 *   queriedSources: ExternalPdfSourceId[];
 *   deduplicatedCount: number;
 * }>}
 */
async function queryExternalPdfCandidates(request, options = {}) {
  if (!request || typeof request !== 'object') {
    throw new Error('Invalid external PDF candidate request');
  }
  if (!Array.isArray(request.sources) || request.sources.length === 0) {
    throw new Error('Select at least one external PDF source');
  }
  /** @type {ExternalPdfSourceId[]} */
  const selectedSources = [];
  for (const source of request.sources) {
    if (!VALID_SOURCE_SET.has(source)) {
      throw new Error(`Unsupported external PDF source: ${String(source)}`);
    }
    if (!selectedSources.includes(source)) selectedSources.push(source);
  }

  const publicDoi = normalizeDoi(request.doi);
  const publicTitle = sanitizePublicTitle(request.title);
  if (!publicDoi && !publicTitle) {
    throw new Error('At least a public DOI or title is required to query external sources');
  }

  const expected = {
    doi: publicDoi,
    title: publicTitle,
    year: request.year !== undefined && request.year !== null && String(request.year).trim()
      ? String(request.year).trim()
      : null,
    authors: extractAuthorNames(request.authors),
    pageCount: resolvePageCount(null, request.pages),
  };

  const fetchJson = options.fetchJson ?? defaultFetchJson;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const signal = options.signal;

  /** @type {ExternalPdfCandidate[]} */
  const collected = [];
  /** @type {ExternalSourceError[]} */
  const errors = [];
  /** @type {ExternalPdfSourceId[]} */
  const queriedSources = [];

  for (const source of selectedSources) {
    if (source === 'doi') {
      if (!publicDoi) {
        errors.push({
          source: 'doi',
          code: 'not-found',
          statusCode: null,
          message: 'A valid DOI is required to query the DOI resolver.',
        });
        continue;
      }
      queriedSources.push('doi');
      const url = `https://doi.org/${publicDoi.split('/').map(encodeURIComponent).join('/')}`;
      try {
        const data = await fetchJson(url, {
          source: 'doi',
          label: 'DOI resolver',
          headers: { Accept: 'application/vnd.citationstyles.csl+json, application/json' },
          timeoutMs,
          signal,
        });
        collected.push(...parseDoiPayload(data, expected));
      } catch (error) {
        errors.push(classifySourceError('doi', error));
      }
      continue;
    }

    if (source === 'crossref') {
      queriedSources.push('crossref');
      const url = publicDoi
        ? `https://api.crossref.org/works/${encodeURIComponent(publicDoi)}`
        : `https://api.crossref.org/works?query.title=${encodeURIComponent(/** @type {string} */ (publicTitle))}&rows=5`;
      try {
        const data = await fetchJson(url, {
          source: 'crossref',
          label: 'Crossref API',
          headers: { Accept: 'application/json' },
          timeoutMs,
          signal,
        });
        collected.push(...parseCrossrefPayload(data, expected));
      } catch (error) {
        errors.push(classifySourceError('crossref', error));
      }
      continue;
    }

    if (source === 'core') {
      queriedSources.push('core');
      const query = publicDoi ? `doi:"${publicDoi}"` : /** @type {string} */ (publicTitle);
      const url = `https://api.core.ac.uk/v3/search/works?q=${encodeURIComponent(query)}&limit=5`;
      try {
        const data = await fetchJson(url, {
          source: 'core',
          label: 'CORE API',
          headers: { Accept: 'application/json' },
          timeoutMs,
          signal,
        });
        collected.push(...parseCorePayload(data, expected));
      } catch (error) {
        errors.push(classifySourceError('core', error));
      }
    }
  }

  const { candidates, deduplicatedCount } = deduplicateCandidates(collected);
  return { candidates, errors, queriedSources, deduplicatedCount };
}

/**
 * Pure IPC command handler factory for Integrator wiring (`library_query_external_pdf_candidates`).
 * @param {{ store?: { getPaper?: (id: string) => any }; fetchJson?: ExternalFetchJson; timeoutMs?: number }} [context]
 */
function createPdfCandidateSourceCommands(context = {}) {
  return {
    /**
     * @param {{
     *   request?: {
     *     paperId?: string;
     *     doi?: string | null;
     *     title?: string | null;
     *     sources?: ExternalPdfSourceId[];
     *   };
     * }} [input]
     */
    async library_query_external_pdf_candidates(input = {}) {
      const request = input?.request;
      if (!request || typeof request !== 'object') {
        throw new Error('Invalid external PDF candidate request');
      }
      const allowedKeys = new Set(['paperId', 'doi', 'title', 'sources']);
      if (Object.keys(request).some((key) => !allowedKeys.has(key))) {
        throw new Error('Unexpected field in external PDF candidate request');
      }

      let paper = null;
      if (request.paperId !== undefined) {
        if (typeof request.paperId !== 'string' || !request.paperId.trim() || request.paperId.length > 256) {
          throw new Error('Invalid paperId in external PDF candidate request');
        }
        paper = context.store?.getPaper?.(request.paperId) ?? null;
        if (!paper) {
          throw new Error('unknown-paper');
        }
      }

      return queryExternalPdfCandidates(
        {
          doi: request.doi ?? paper?.doi ?? null,
          title: request.title ?? paper?.title ?? null,
          year: paper?.year ?? null,
          authors: Array.isArray(paper?.authors) ? paper.authors : [],
          pages: paper?.pages ?? null,
          sources: /** @type {ExternalPdfSourceId[]} */ (request.sources),
        },
        {
          fetchJson: context.fetchJson,
          timeoutMs: context.timeoutMs,
        },
      );
    },
  };
}

module.exports = {
  SUPPORTED_EXTERNAL_SOURCES,
  queryExternalPdfCandidates,
  createPdfCandidateSourceCommands,
  normalizeDoi,
  deduplicateCandidates,
};
