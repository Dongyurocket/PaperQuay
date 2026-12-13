const { cleanString } = require('./utils.cjs');
const { fetchJsonLimited } = require('./httpIO.cjs');
const {
  canonicalizeBcp47Language,
  normalizeOrcid,
} = require('./metadataValidation.cjs');
const {
  normalizeDoi,
  normalizeTitleForDuplicate,
} = require('../shared/libraryDomain.cjs');
const {
  buildAuthorAliasMap,
  findAuthorVariantCandidates,
  normalizeAuthorKey,
  normalizeRorId,
} = require('../../src/shared/authorIdentity.cjs');
const { normalizeAuthor } = require('./libraryStore.cjs');

const OPENALEX_API_BASE = 'https://api.openalex.org';
const LIBRARY_REFERENCE_PROGRESS_EVENT = 'paperquay://library-reference-progress';
const LIBRARY_AFFILIATION_PROGRESS_EVENT = 'paperquay://library-affiliation-progress';
const MAX_CROSSREF_REFERENCES_PER_PAPER = 200;
const CROSSREF_CONCURRENCY = 3;

async function runWithConcurrency(items, concurrency, worker) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return [];
  const limit = Math.max(1, Math.min(Math.trunc(Number(concurrency) || 1), list.length));
  const results = new Array(list.length);
  let nextIndex = 0;

  async function runWorker() {
    for (;;) {
      const current = nextIndex;
      if (current >= list.length) break;
      nextIndex += 1;
      results[current] = await worker(list[current], current);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

function createConcurrencyLimiter(concurrency = CROSSREF_CONCURRENCY) {
  const limit = Math.max(1, Math.trunc(Number(concurrency) || CROSSREF_CONCURRENCY));
  let active = 0;
  const queue = [];

  const pump = () => {
    while (active < limit && queue.length > 0) {
      const entry = queue.shift();
      active += 1;
      Promise.resolve()
        .then(() => entry.task())
        .then(entry.resolve, entry.reject)
        .finally(() => {
          active -= 1;
          pump();
        });
    }
  };

  return function schedule(task) {
    return new Promise((resolve, reject) => {
      queue.push({ task, resolve, reject });
      pump();
    });
  };
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }

    if (Array.isArray(value)) {
      const nextValue = value.find((item) => typeof item === 'string' && item.trim());
      if (nextValue) return nextValue.trim();
    }
  }

  return null;
}

function normalizeYear(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }

  const text = cleanString(value);
  const match = text.match(/\b(18|19|20|21)\d{2}\b/);
  return match?.[0] ?? null;
}

function doiUrl(doi) {
  const normalized = normalizeDoi(doi);
  return normalized ? `https://doi.org/${normalized}` : '';
}

function normalizeTitleForMatching(value) {
  return normalizeTitleForDuplicate(value);
}

function titleTokens(value) {
  return normalizeTitleForMatching(value)
    .split(' ')
    .filter((token) => token.length > 1);
}

function diceCoefficient(left, right) {
  const leftTokens = titleTokens(left);
  const rightTokens = titleTokens(right);

  if (leftTokens.length === 0 || rightTokens.length === 0) {
    return 0;
  }

  const rightCounts = new Map();
  for (const token of rightTokens) {
    rightCounts.set(token, (rightCounts.get(token) ?? 0) + 1);
  }

  let matches = 0;
  for (const token of leftTokens) {
    const count = rightCounts.get(token) ?? 0;
    if (count <= 0) continue;
    matches += 1;
    rightCounts.set(token, count - 1);
  }

  return (2 * matches) / (leftTokens.length + rightTokens.length);
}

function titleSimilarity(left, right) {
  const normalizedLeft = normalizeTitleForMatching(left);
  const normalizedRight = normalizeTitleForMatching(right);

  if (!normalizedLeft || !normalizedRight) {
    return 0;
  }

  if (normalizedLeft === normalizedRight) {
    return 1;
  }

  const shorter = normalizedLeft.length < normalizedRight.length ? normalizedLeft : normalizedRight;
  const longer = normalizedLeft.length < normalizedRight.length ? normalizedRight : normalizedLeft;
  const containmentScore = shorter.length >= 16 && longer.includes(shorter)
    ? Math.min(0.92, shorter.length / Math.max(longer.length, 1) + 0.18)
    : 0;

  return Math.max(diceCoefficient(normalizedLeft, normalizedRight), containmentScore);
}

function bestOpenAlexTitleMatch(results, requestedTitle) {
  const candidates = (Array.isArray(results) ? results : [])
    .map((item) => ({
      item,
      score: titleSimilarity(requestedTitle, firstString(item?.title, item?.display_name)),
    }))
    .filter((candidate) => candidate.score >= 0.78)
    .sort((left, right) => right.score - left.score);

  return candidates[0]?.item ?? null;
}

function buildUrl(base, params) {
  const url = new URL(base);

  for (const [key, value] of Object.entries(params ?? {})) {
    const normalized = cleanString(value);
    if (normalized) {
      url.searchParams.set(key, normalized);
    }
  }

  return url.toString();
}

function hasMetadataValue(metadata) {
  return Boolean(
    metadata &&
    (
      cleanString(metadata.doi) ||
      cleanString(metadata.title) ||
      cleanString(metadata.year) ||
      cleanString(metadata.publication) ||
      cleanString(metadata.url) ||
      cleanString(metadata.abstractText) ||
      cleanString(metadata.language) ||
      (Array.isArray(metadata.authors) && metadata.authors.length > 0) ||
      (Array.isArray(metadata.authorDetails) && metadata.authorDetails.length > 0)
    ),
  );
}

function safeNormalizeOrcid(value) {
  try {
    return normalizeOrcid(value);
  } catch {
    return null;
  }
}

function abstractFromOpenAlexInvertedIndex(invertedIndex) {
  if (!invertedIndex || typeof invertedIndex !== 'object') {
    return null;
  }

  const positionedWords = [];

  for (const [word, positions] of Object.entries(invertedIndex)) {
    if (!Array.isArray(positions)) continue;

    for (const position of positions) {
      if (Number.isInteger(position) && position >= 0) {
        positionedWords[position] = word;
      }
    }
  }

  const abstract = positionedWords.filter(Boolean).join(' ').trim();
  return abstract || null;
}

function mapOpenAlexWork(item) {
  if (!item || typeof item !== 'object') {
    return null;
  }

  const publication =
    item.primary_location?.source?.display_name ||
    item.host_venue?.display_name ||
    item.locations?.find((location) => location?.source?.display_name)?.source?.display_name ||
    null;
  const doi = normalizeDoi(item.doi);
  const authorDetails = (Array.isArray(item.authorships) ? item.authorships : [])
    .map((authorship) => {
      const name = cleanString(authorship?.author?.display_name || authorship?.raw_author_name);
      if (!name) return null;
      const institutions = Array.isArray(authorship?.institutions) ? authorship.institutions : [];
      const institutionNames = [...new Set(
        institutions.map((institution) => cleanString(institution?.display_name)).filter(Boolean),
      )];
      const rawAffiliations = [...new Set(
        (Array.isArray(authorship?.raw_affiliation_strings) ? authorship.raw_affiliation_strings : [])
          .map(cleanString)
          .filter(Boolean),
      )];
      const affiliation = institutionNames.join('; ') || rawAffiliations.join('; ') || null;
      const rorId = institutions.map((institution) => normalizeRorId(institution?.ror)).find(Boolean) ?? null;
      const orcid = safeNormalizeOrcid(authorship?.author?.orcid);
      return {
        name,
        givenName: null,
        familyName: null,
        affiliation,
        ...(rorId ? { rorId } : {}),
        orcid,
      };
    })
    .filter(Boolean);
  const language = canonicalizeBcp47Language(item.language);

  return {
    source: 'openalex',
    doi: doi || null,
    title: firstString(item.title, item.display_name),
    authors: authorDetails.map((author) => author.name),
    ...(authorDetails.length > 0 ? { authorDetails } : {}),
    ...(language ? { language } : {}),
    year: normalizeYear(item.publication_year ?? item.publication_date),
    publication: cleanString(publication) || null,
    url: firstString(item.primary_location?.landing_page_url, item.doi, item.id),
    abstractText: abstractFromOpenAlexInvertedIndex(item.abstract_inverted_index),
  };
}

function mapCrossrefWork(item) {
  if (!item || typeof item !== 'object') {
    return null;
  }

  return {
    source: 'crossref',
    doi: normalizeDoi(item.DOI) || null,
    title: firstString(item.title),
    authors: (item.author ?? [])
      .map((author) => [author.given, author.family].filter(Boolean).join(' ') || author.name)
      .map(cleanString)
      .filter(Boolean),
    authorDetails: (item.author ?? [])
      .map((author) => {
        const givenName = cleanString(author.given) || null;
        const familyName = cleanString(author.family) || null;
        const name = cleanString([givenName, familyName].filter(Boolean).join(' ') || author.name);
        const affiliation = Array.isArray(author.affiliation)
          ? author.affiliation.map((item) => cleanString(item?.name)).filter(Boolean).join('; ')
          : '';
        return {
          name,
          givenName,
          familyName,
          affiliation: affiliation || null,
          orcid: safeNormalizeOrcid(author.ORCID),
        };
      })
      .filter((author) => author.name),
    language: canonicalizeBcp47Language(item.language),
    year: normalizeYear(item.issued?.['date-parts']?.[0]?.[0] ?? item.published?.['date-parts']?.[0]?.[0]),
    publication: firstString(item['container-title']),
    url: firstString(item.URL, doiUrl(item.DOI)),
    abstractText: firstString(item.abstract),
  };
}

function normalizeAuthorDetailInput(author) {
  const name = cleanString(author?.name);
  if (!name) return null;
  const rorId = normalizeRorId(author?.rorId ?? author?.ror_id);
  return {
    name,
    givenName: cleanString(author?.givenName) || null,
    familyName: cleanString(author?.familyName) || null,
    affiliation: cleanString(author?.affiliation) || null,
    ...(rorId ? { rorId } : {}),
    orcid: safeNormalizeOrcid(author?.orcid),
  };
}

function authorSurnameToken(author) {
  const familyKey = normalizeAuthorKey(author?.familyName);
  if (familyKey) {
    const parts = familyKey.split(' ').filter(Boolean);
    return parts[parts.length - 1] || '';
  }
  const key = normalizeAuthorKey(author?.name);
  const parts = key.split(' ').filter(Boolean);
  return parts.length >= 2 ? parts[parts.length - 1] : (parts[0] || '');
}

function alignAuthorIndex(targetList, incomingAuthor, incomingIndex, incomingLength, matchedIndices) {
  const incomingOrcid = safeNormalizeOrcid(incomingAuthor?.orcid);
  if (incomingOrcid) {
    const byOrcid = targetList.findIndex(
      (candidate, idx) => !matchedIndices.has(idx) && safeNormalizeOrcid(candidate?.orcid) === incomingOrcid,
    );
    if (byOrcid >= 0) return byOrcid;
  }

  const incomingKey = normalizeAuthorKey(incomingAuthor);
  if (incomingKey) {
    const byName = targetList.findIndex(
      (candidate, idx) => !matchedIndices.has(idx) && normalizeAuthorKey(candidate) === incomingKey,
    );
    if (byName >= 0) return byName;
  }

  if (
    targetList.length === incomingLength
    && incomingIndex >= 0
    && incomingIndex < targetList.length
    && !matchedIndices.has(incomingIndex)
  ) {
    const targetSurname = authorSurnameToken(targetList[incomingIndex]);
    const incomingSurname = authorSurnameToken(incomingAuthor);
    if (targetSurname && incomingSurname && targetSurname.length >= 2 && targetSurname === incomingSurname) {
      return incomingIndex;
    }
  }

  return -1;
}

function mergeAuthorDetailEntry(base, incoming) {
  const rorId = normalizeRorId(base.rorId ?? base.ror_id) || normalizeRorId(incoming.rorId ?? incoming.ror_id);
  return {
    name: base.name || incoming.name,
    givenName: base.givenName || incoming.givenName || null,
    familyName: base.familyName || incoming.familyName || null,
    affiliation: base.affiliation || incoming.affiliation || null,
    ...(rorId ? { rorId } : {}),
    orcid: base.orcid || incoming.orcid || null,
  };
}

function mergeAuthorDetailsLists(baseList, incomingList) {
  const normalizedIncoming = (Array.isArray(incomingList) ? incomingList : [])
    .map(normalizeAuthorDetailInput)
    .filter(Boolean);
  if (normalizedIncoming.length === 0) return baseList;
  if (!Array.isArray(baseList) || baseList.length === 0) {
    return normalizedIncoming;
  }

  const next = baseList.map((entry) => ({ ...entry }));
  const matchedIndices = new Set();
  normalizedIncoming.forEach((incoming, incomingIndex) => {
    const matchIndex = alignAuthorIndex(next, incoming, incomingIndex, normalizedIncoming.length, matchedIndices);
    if (matchIndex >= 0) {
      matchedIndices.add(matchIndex);
      next[matchIndex] = mergeAuthorDetailEntry(next[matchIndex], incoming);
    }
  });
  return next;
}

function mergePaperAuthorAffiliations(existingAuthors, lookedUpDetails, { force = false } = {}) {
  const existing = Array.isArray(existingAuthors) ? existingAuthors : [];
  const incoming = (Array.isArray(lookedUpDetails) ? lookedUpDetails : [])
    .map(normalizeAuthorDetailInput)
    .filter(Boolean);
  if (incoming.length === 0) {
    return { authors: existing, changed: false };
  }

  if (existing.length === 0) {
    return {
      authors: incoming.map((detail, index) => normalizeAuthor(detail, index)),
      changed: true,
    };
  }

  let changed = false;
  const matchedIndices = new Set();
  const next = existing.map((author, index) => ({ ...author, sortOrder: Number(author.sortOrder ?? index) || index }));

  incoming.forEach((detail, incomingIndex) => {
    const matchIndex = alignAuthorIndex(next, detail, incomingIndex, incoming.length, matchedIndices);
    if (matchIndex < 0) return;
    matchedIndices.add(matchIndex);
    const target = next[matchIndex];
    const nextAffiliation = detail.affiliation && (force || !cleanString(target.affiliation))
      ? detail.affiliation
      : (target.affiliation ?? null);
    const incomingRor = normalizeRorId(detail.rorId);
    const existingRor = normalizeRorId(target.rorId ?? target.ror_id);
    const nextRorId = incomingRor && (force || !existingRor) ? incomingRor : existingRor;
    const nextOrcid = detail.orcid && (force || !safeNormalizeOrcid(target.orcid))
      ? detail.orcid
      : (target.orcid ?? null);
    const nextGivenName = detail.givenName && !cleanString(target.givenName)
      ? detail.givenName
      : (target.givenName ?? null);
    const nextFamilyName = detail.familyName && !cleanString(target.familyName)
      ? detail.familyName
      : (target.familyName ?? null);

    if (
      nextAffiliation !== (target.affiliation ?? null)
      || nextRorId !== existingRor
      || nextOrcid !== (target.orcid ?? null)
      || nextGivenName !== (target.givenName ?? null)
      || nextFamilyName !== (target.familyName ?? null)
    ) {
      changed = true;
      next[matchIndex] = {
        ...target,
        givenName: nextGivenName,
        familyName: nextFamilyName,
        affiliation: nextAffiliation,
        orcid: nextOrcid,
        ...(nextRorId ? { rorId: nextRorId } : {}),
      };
      if (!nextRorId) {
        delete next[matchIndex].rorId;
      }
    }
  });

  return { authors: next, changed };
}

function mergeMetadataResults(...results) {
  const usefulResults = results.filter(hasMetadataValue);
  if (usefulResults.length === 0) {
    return null;
  }

  const merged = {
    source: usefulResults.map((result) => result.source).join('+'),
    doi: null,
    title: null,
    authors: [],
    authorDetails: [],
    language: null,
    year: null,
    publication: null,
    url: null,
    abstractText: null,
  };

  for (const result of usefulResults) {
    merged.doi ||= cleanString(result.doi) || null;
    merged.title ||= cleanString(result.title) || null;
    merged.year ||= cleanString(result.year) || null;
    merged.publication ||= cleanString(result.publication) || null;
    merged.url ||= cleanString(result.url) || null;
    merged.abstractText ||= cleanString(result.abstractText) || null;
    merged.language ||= canonicalizeBcp47Language(result.language) || null;

    if (merged.authors.length === 0 && Array.isArray(result.authors) && result.authors.length > 0) {
      merged.authors = result.authors.map(cleanString).filter(Boolean);
    }
    if (Array.isArray(result.authorDetails) && result.authorDetails.length > 0) {
      merged.authorDetails = mergeAuthorDetailsLists(merged.authorDetails, result.authorDetails);
    }
  }

  if (merged.authors.length === 0 && merged.authorDetails.length > 0) {
    merged.authors = merged.authorDetails.map((author) => author.name);
  }
  if (merged.authorDetails.length === 0) delete merged.authorDetails;
  if (!merged.language) delete merged.language;

  return merged;
}

async function lookupOpenAlexMetadata({ doi, title, settings, limits }) {
  if (settings?.openAlexEnabled === false) {
    return null;
  }

  const params = {
    api_key: settings?.openAlexApiKey,
    mailto: settings?.openAlexMailto,
  };
  let endpoint = '';

  if (doi) {
    endpoint = buildUrl(`${OPENALEX_API_BASE}/works/${encodeURIComponent(doiUrl(doi))}`, params);
  } else if (title) {
    endpoint = buildUrl(`${OPENALEX_API_BASE}/works`, {
      ...params,
      filter: `title.search:${title}`,
      'per-page': '10',
    });
  }

  if (!endpoint) {
    return null;
  }

  const data = await fetchJsonLimited(endpoint, 'OpenAlex metadata', limits);
  const item = doi ? data : bestOpenAlexTitleMatch(data?.results, title);
  return mapOpenAlexWork(item);
}

async function lookupCrossrefMetadata({ doi, title, limits }) {
  const endpoint = doi
    ? `https://api.crossref.org/works/${encodeURIComponent(doi)}`
    : title
      ? `https://api.crossref.org/works?rows=1&query.title=${encodeURIComponent(title)}`
      : '';

  if (!endpoint) {
    return null;
  }

  const data = await fetchJsonLimited(endpoint, 'Crossref metadata', limits);
  const item = doi ? data.message : data.message?.items?.[0];
  return mapCrossrefWork(item);
}

function emitLibraryReferenceProgress(sender, payload) {
  if (!sender || typeof sender.send !== 'function') {
    return;
  }

  sender.send('paperquay:event', LIBRARY_REFERENCE_PROGRESS_EVENT, {
    updatedAt: Date.now(),
    ...payload,
  });
}

function emitLibraryAffiliationProgress(sender, payload) {
  if (!sender || typeof sender.send !== 'function') {
    return;
  }

  sender.send('paperquay:event', LIBRARY_AFFILIATION_PROGRESS_EVENT, {
    updatedAt: Date.now(),
    ...payload,
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function crossrefReferenceTitle(reference) {
  return firstString(
    reference?.['article-title'],
    reference?.articleTitle,
    reference?.title,
    reference?.['series-title'],
  );
}

function crossrefReferenceJournal(reference) {
  return firstString(
    reference?.['journal-title'],
    reference?.journalTitle,
    reference?.['volume-title'],
    reference?.['container-title'],
  );
}

function mapCrossrefReference(reference, index, paperId) {
  const doi = normalizeDoi(reference?.DOI || reference?.doi);
  const title = crossrefReferenceTitle(reference);
  const unstructured = firstString(reference?.unstructured, reference?.key);

  return {
    id: `ref:${paperId}:${index + 1}`,
    paperId,
    seq: index + 1,
    doi,
    title: title || '',
    authors: firstString(reference?.author) || '',
    year: normalizeYear(reference?.year),
    journal: crossrefReferenceJournal(reference) || '',
    volume: cleanString(reference?.volume),
    issue: cleanString(reference?.issue),
    pages: firstString(reference?.['first-page'], reference?.page, reference?.pages) || '',
    unstructured: unstructured || '',
  };
}

async function fetchCrossrefReferences(doi, paperId = '', limits) {
  const normalizedDoi = normalizeDoi(doi);
  if (!normalizedDoi) {
    return [];
  }

  const endpoint = `https://api.crossref.org/works/${encodeURIComponent(normalizedDoi)}`;
  const data = await fetchJsonLimited(endpoint, 'Crossref references', limits);
  const references = Array.isArray(data?.message?.reference) ? data.message.reference : [];

  return references
    .slice(0, MAX_CROSSREF_REFERENCES_PER_PAPER)
    .map((reference, index) => mapCrossrefReference(reference, index, paperId))
    .filter((reference) => reference.doi || reference.title || reference.unstructured);
}

function createLibraryMetadataCommands({ store, httpLimits, graphSnapshotCache }) {
  return {
    async library_list_tags() {
      return store.listTags();
    },

    /** 详情表单的 citationKey 查重索引（只返回 id + key，不水合整库）。 */
    async library_list_citation_keys() {
      return store.listCitationKeys();
    },

    async library_get_paper_references({ paperId }) {
      return store.loadReferences(cleanString(paperId));
    },

    async library_fetch_paper_references({ paperId, force = false }) {
      const targetPaperId = cleanString(paperId);
      if (!targetPaperId) {
        throw new Error('Paper id is required');
      }

      const paper = typeof store.getPaper === 'function'
        ? store.getPaper(targetPaperId)
        : store.load().papers.find((item) => item.id === targetPaperId);
      if (!paper) {
        throw new Error('Paper does not exist');
      }

      if (!paper.doi) {
        return { paperId: targetPaperId, fetched: 0, skipped: true, references: [] };
      }

      const cached = store.loadReferences(targetPaperId);
      if (!force && cached.length > 0) {
        return { paperId: targetPaperId, fetched: cached.length, skipped: true, references: cached };
      }

      const refs = await fetchCrossrefReferences(paper.doi, targetPaperId, httpLimits);
      const saved = store.saveReferences(targetPaperId, refs);
      graphSnapshotCache?.invalidate?.();
      return { paperId: targetPaperId, fetched: saved.length, skipped: false, references: saved };
    },

    async library_fetch_all_references({ force = false } = {}, event) {
      const papers = store.load().papers.filter((paper) => normalizeDoi(paper.doi));
      let completed = 0;
      let fetched = 0;
      let skipped = 0;
      let failed = 0;

      emitLibraryReferenceProgress(event?.sender, {
        status: 'running',
        current: 0,
        total: papers.length,
        fetched,
        skipped,
        failed,
      });

      await runWithConcurrency(papers, CROSSREF_CONCURRENCY, async (paper) => {
        const cached = store.loadReferences(paper.id);
        if (!force && cached.length > 0) {
          skipped += 1;
          completed += 1;
          emitLibraryReferenceProgress(event?.sender, {
            status: 'running',
            current: completed,
            total: papers.length,
            paperId: paper.id,
            title: paper.title,
            fetched,
            skipped,
            failed,
          });
          return;
        }

        try {
          const refs = await fetchCrossrefReferences(paper.doi, paper.id, httpLimits);
          store.saveReferences(paper.id, refs);
          graphSnapshotCache?.invalidate?.();
          fetched += 1;
        } catch (error) {
          failed += 1;
          console.warn(`[PaperQuay] Failed to fetch Crossref references for ${paper.id}: ${error instanceof Error ? error.message : String(error)}`);
        }

        completed += 1;
        emitLibraryReferenceProgress(event?.sender, {
          status: 'running',
          current: completed,
          total: papers.length,
          paperId: paper.id,
          title: paper.title,
          fetched,
          skipped,
          failed,
        });
        await delay(50);
      });

      const result = { fetched, skipped, failed };
      emitLibraryReferenceProgress(event?.sender, {
        status: failed > 0 ? 'error' : 'done',
        current: papers.length,
        total: papers.length,
        ...result,
      });
      return result;
    },

    async lookup_literature_metadata({ request }) {
      const settings = typeof store.loadSettings === 'function'
        ? store.loadSettings()
        : store.load().settings;
      const doi = normalizeDoi(request?.doi);
      const title = cleanString(request?.title);
      if (!doi && !title) return null;

      const [openAlexResult, crossrefResult] = await Promise.all([
        lookupOpenAlexMetadata({ doi, title, settings, limits: httpLimits }).catch(() => null),
        lookupCrossrefMetadata({ doi, title, limits: httpLimits }).catch(() => null),
      ]);

      return mergeMetadataResults(openAlexResult, crossrefResult);
    },

    /**
     * @param {{ paperIds?: string[]; force?: boolean }} [args]
     * @param {any} [event]
     */
    async library_backfill_author_affiliations({ paperIds, force = false } = {}, event) {
      const settings = typeof store.loadSettings === 'function'
        ? store.loadSettings()
        : store.load().settings;
      if (settings?.openAlexEnabled === false) {
        throw new Error('OpenAlex metadata lookup is disabled in settings.');
      }

      const requestedIds = Array.isArray(paperIds)
        ? [...new Set(paperIds.map(cleanString).filter(Boolean))]
        : [];
      const candidatePapers = requestedIds.length > 0
        ? requestedIds
          .map((paperId) => (typeof store.getPaper === 'function'
            ? store.getPaper(paperId)
            : store.load().papers.find((item) => item.id === paperId)))
          .filter(Boolean)
        : store.load().papers;

      const targets = candidatePapers.filter((paper) => {
        if (!normalizeDoi(paper.doi) && !cleanString(paper.title)) return false;
        if (force) return true;
        const authors = Array.isArray(paper.authors) ? paper.authors : [];
        if (authors.length === 0) return true;
        return authors.some((author) => !cleanString(author?.affiliation) || !normalizeRorId(author?.rorId ?? author?.ror_id));
      });

      let completed = 0;
      let updated = 0;
      let skipped = candidatePapers.length - targets.length;
      let failed = 0;
      /** @type {string[]} */
      const updatedPaperIds = [];

      emitLibraryAffiliationProgress(event?.sender, {
        status: 'running',
        current: 0,
        total: targets.length,
        updated,
        skipped,
        failed,
      });

      await runWithConcurrency(targets, CROSSREF_CONCURRENCY, async (paper) => {
        try {
          const doi = normalizeDoi(paper.doi);
          const title = cleanString(paper.title);
          const lookedUp = await lookupOpenAlexMetadata({ doi, title, settings, limits: httpLimits });
          const authorDetails = lookedUp?.authorDetails ?? [];
          if (authorDetails.length === 0) {
            skipped += 1;
          } else {
            let didChange = false;
            if (typeof store.applyPaperChange === 'function') {
              store.applyPaperChange({
                paperId: paper.id,
                change(current) {
                  const merged = mergePaperAuthorAffiliations(current.authors, authorDetails, { force: Boolean(force) });
                  if (!merged.changed) return false;
                  current.authors = merged.authors;
                  didChange = true;
                  return true;
                },
              });
            } else {
              const merged = mergePaperAuthorAffiliations(paper.authors, authorDetails, { force: Boolean(force) });
              if (merged.changed) {
                store.savePaper({ ...paper, authors: merged.authors, updatedAt: Date.now() });
                didChange = true;
              }
            }
            if (didChange) {
              updated += 1;
              updatedPaperIds.push(paper.id);
              graphSnapshotCache?.invalidate?.();
            } else {
              skipped += 1;
            }
          }
        } catch (error) {
          failed += 1;
          console.warn(
            `[PaperQuay] Failed to backfill OpenAlex affiliations for ${paper.id}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }

        completed += 1;
        emitLibraryAffiliationProgress(event?.sender, {
          status: 'running',
          current: completed,
          total: targets.length,
          paperId: paper.id,
          title: paper.title,
          updated,
          skipped,
          failed,
        });
        await delay(50);
      });

      const result = {
        total: targets.length,
        updated,
        skipped,
        failed,
        updatedPaperIds,
      };
      emitLibraryAffiliationProgress(event?.sender, {
        status: failed > 0 && updated === 0 ? 'error' : 'done',
        current: targets.length,
        total: targets.length,
        ...result,
      });
      return result;
    },

    library_list_author_aliases() {
      return typeof store.listAuthorAliases === 'function' ? store.listAuthorAliases() : [];
    },

    library_upsert_author_alias({ request }) {
      if (typeof store.upsertAuthorAlias !== 'function') {
        throw new Error('Author aliases store is unavailable');
      }
      const saved = store.upsertAuthorAlias(request);
      graphSnapshotCache?.invalidate?.();
      return saved;
    },

    library_delete_author_alias({ aliasKey }) {
      if (typeof store.deleteAuthorAlias !== 'function') {
        throw new Error('Author aliases store is unavailable');
      }
      const deleted = store.deleteAuthorAlias(aliasKey);
      if (deleted) graphSnapshotCache?.invalidate?.();
      return { deleted };
    },

    library_find_author_variant_candidates({ limit = 30 } = {}) {
      const papers = store.load().papers;
      const aliases = typeof store.listAuthorAliases === 'function' ? store.listAuthorAliases() : [];
      return findAuthorVariantCandidates(papers, buildAuthorAliasMap(aliases), {
        limit: Math.max(1, Math.min(100, Math.trunc(Number(limit) || 30))),
      });
    },
  };
}

module.exports = {
  CROSSREF_CONCURRENCY,
  LIBRARY_AFFILIATION_PROGRESS_EVENT,
  createConcurrencyLimiter,
  createLibraryMetadataCommands,
  fetchCrossrefReferences,
  lookupOpenAlexMetadata,
  mapCrossrefWork,
  mapOpenAlexWork,
  mergeAuthorDetailsLists,
  mergeMetadataResults,
  mergePaperAuthorAffiliations,
  runWithConcurrency,
};
