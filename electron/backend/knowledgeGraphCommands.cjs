const fs = require('node:fs');
const {
  cleanString,
} = require('./utils.cjs');
const {
  MAX_RELATION_DESCRIPTION_LENGTH,
  MAX_RELATION_LABEL_LENGTH,
  createRelation,
  deleteRelation,
  listRelations,
  migrateRetiredAiRelations,
  normalizeCustomRelation,
  readRelationStore,
  relationStorePath,
  updateRelation,
  writeRelationStore,
} = require('./graphRelationStore.cjs');
const { buildEmbeddingModelKey, resolveEmbeddingConfigFromDocument } = require('../../src/shared/embeddingConfig.cjs');
const { DOCUMENT_GEOMETRY_VERSION } = require('./rag/retrieval.cjs');
const { aggregateRagIndexStatus, groupRagIndexStatuses } = require('../../src/shared/ragIndexStatus.cjs');
const { MINERU_RAG_EXTRACTOR_VERSION } = require('../../src/shared/ragIndexVersions.cjs');
const { computeGraphRevision, createGraphSnapshotCache } = require('./graphSnapshotCache.cjs');
const { detectGraphCommunities, extractTopicTokens } = require('../../src/shared/graphCommunities.cjs');
const {
  buildAuthorAliasMap,
  normalizeAuthorKey,
  normalizeInstitutionIdentity,
  normalizeRorId,
  resolveAuthorIdentity,
} = require('../../src/shared/authorIdentity.cjs');

const NATIVE_LIBRARY_PREFIX = 'native-library:';
const PAPER_NODE_PREFIX = 'paper:';
const MAX_CO_AUTHOR_EDGES_PER_PAPER = 5;
const GLOBAL_NOTES_PAPER_ID = 'global-notes';
const NOTE_STALE_THRESHOLD_MS = 30 * 24 * 60 * 60 * 1000;
const UNTITLED_NOTE_TITLE = '未命名笔记';
// 注释层边：标签/分类只用于浏览主题，不应抬高论文节点度数或 hubness 指标。
const ANNOTATION_EDGE_TYPES = new Set(['paper_tag', 'note_tag', 'paper_category']);
// S5-GRAPH-2 / B8：图谱规模上限。节点用 top-degree 抽样，边按每个节点保留权重最高者。
// UI 默认 3,000 节点 × 60 条边；10,000/250 作为显式“最大”档由调用方传入。
const DEFAULT_GRAPH_NODE_LIMIT = 3000;
const MAX_GRAPH_NODE_LIMIT = 50000;
const DEFAULT_GRAPH_EDGE_LIMIT_PER_NODE = 60;
const MAX_GRAPH_EDGE_LIMIT_PER_NODE = 1000;
const PAPER_CATEGORY_COLORS = [
  '#2563eb', '#0891b2', '#7c3aed', '#db2777', '#ea580c',
  '#65a30d', '#0d9488', '#4f46e5', '#b45309', '#be123c',
];

function paperCategoryColor(categoryIds) {
  const categoryId = Array.isArray(categoryIds) ? cleanString(categoryIds[0]) : '';
  if (!categoryId) return '#64748b';
  let hash = 0;
  for (let index = 0; index < categoryId.length; index += 1) {
    hash = ((hash << 5) - hash + categoryId.charCodeAt(index)) | 0;
  }
  return PAPER_CATEGORY_COLORS[Math.abs(hash) % PAPER_CATEGORY_COLORS.length];
}

function normalizeBoolean(value, fallback = true) {
  if (value === undefined || value === null) {
    return fallback;
  }

  return value !== false;
}

function normalizeLimit(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return fallback;
  }

  return Math.min(max, Math.max(min, Math.trunc(number)));
}

function resolveRagEmbeddingModelKey(appPaths, appSettings = null) {
  try {
    // KG-07: embedding model key only depends on non-secret settings (baseUrl, model, dimensions).
    // Read from in-memory appSettings when available and NEVER invoke safeStorage decrypt on unrelated secrets.
    let settings = null;
    if (appSettings && typeof appSettings.getPublic === 'function') {
      settings = appSettings.getPublic()?.settings || null;
    }
    if (!settings && appPaths?.configPath) {
      const raw = JSON.parse(fs.readFileSync(appPaths.configPath, 'utf8'));
      settings = raw?.settings || {};
    }
    const config = resolveEmbeddingConfigFromDocument({
      settings: settings || {},
      secrets: {},
    }, { requireApiKey: false });
    return config ? buildEmbeddingModelKey(config) : null;
  } catch {
    return null;
  }
}

function paperNodeId(paperId) {
  return `paper:${paperId}`;
}

function normalizePaperReferenceId(value) {
  const raw = cleanString(value);

  if (!raw) return '';

  if (raw.startsWith(NATIVE_LIBRARY_PREFIX)) {
    return raw.slice(NATIVE_LIBRARY_PREFIX.length);
  }

  if (raw.startsWith(PAPER_NODE_PREFIX)) {
    return raw.slice(PAPER_NODE_PREFIX.length);
  }

  return raw;
}

function noteNodeId(noteId) {
  return `note:${noteId}`;
}

function tagNodeId(tag) {
  return `tag:${tag.trim().toLowerCase()}`;
}

function categoryNodeId(categoryId) {
  return `category:${categoryId}`;
}

function institutionNodeId(key) {
  return `institution:${key}`;
}

function uniqueEdgeId(type, source, target) {
  return `${type}:${source}->${target}`;
}

function trimUnbalancedClosing(value) {
  let result = String(value || '').replace(/[。.,;，；\s]+$/g, '');
  const pairs = [
    ['(', ')'],
    ['[', ']'],
    ['{', '}'],
  ];
  let changed = true;
  while (changed && result.length > 0) {
    changed = false;
    const last = result[result.length - 1];
    for (const [open, close] of pairs) {
      if (last !== close) continue;
      let openCount = 0;
      let closeCount = 0;
      for (let i = 0; i < result.length; i += 1) {
        if (result[i] === open) openCount += 1;
        else if (result[i] === close) closeCount += 1;
      }
      if (closeCount > openCount) {
        result = result.slice(0, -1).replace(/[。.,;，；\s]+$/g, '');
        changed = true;
      }
    }
  }
  return result;
}

function normalizeDoi(value) {
  const stripped = trimUnbalancedClosing(
    cleanString(value)
      .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
      .replace(/^doi:\s*/i, ''),
  );
  if (!/^10\.\d{4,9}\/\S+$/i.test(stripped)) {
    return '';
  }
  return stripped.toLowerCase();
}

function extractDoiFromText(text) {
  const raw = cleanString(text);
  if (!raw) return '';
  const matches = raw.match(/10\.\d{4,9}\/[^\s"'<>]+/ig) ?? [];
  for (const match of matches) {
    const normalized = normalizeDoi(match);
    if (normalized) return normalized;
  }
  return '';
}

function extractTagName(tag) {
  if (typeof tag === 'string') return cleanString(tag);
  if (tag && typeof tag === 'object') return cleanString(tag.name ?? tag.tag ?? tag.label);
  return '';
}

function normalizeTitleKey(value) {
  return cleanString(value)
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/doi:\s*\S+/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function listCustomRelations(appPaths, options = {}) {
  return listRelations(appPaths, options);
}

function getStoreDatabase(context) {
  if (typeof context?.store?.getDatabase !== 'function') {
    return null;
  }
  try {
    const db = context.store.getDatabase();
    return db && db.isOpen ? db : null;
  } catch {
    return null;
  }
}

function textValuesFromUnknown(value, depth = 0) {
  if (value == null || depth > 4) return [];
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap((item) => textValuesFromUnknown(item, depth + 1));
  if (typeof value !== 'object') return [];

  return [
    value.title,
    value.displayName,
    value.articleTitle,
    value.doi,
    value.DOI,
    value.raw,
    value.text,
    value.unstructured,
    value.citation,
  ].flatMap((item) => textValuesFromUnknown(item, depth + 1));
}

const TITLE_INDEX_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'via', 'using', 'into', 'upon', 'over', 'under',
  'between', 'about', 'based', 'towards', 'toward', 'study', 'studies', 'paper', 'papers',
  'article', 'approach', 'method', 'methods', 'model', 'models', 'system', 'systems',
  'analysis', 'framework', 'are', 'was', 'were', 'that', 'this', 'these', 'those',
]);

const DERIVATIVE_TITLE_RE = /\b(survey|review|corrigendum|erratum|comment on|reply to|rebuttal|addendum|retraction|correction|errata)\b|综述|勘误|更正|评论/i;

function tokenizeTitleForIndex(titleKey) {
  const tokens = new Set();
  if (!titleKey) return tokens;

  const parts = titleKey.split(/\s+/);
  for (const part of parts) {
    if (!part) continue;
    if (/[\u4e00-\u9fff]/u.test(part)) {
      const cjkRuns = part.match(/[\u4e00-\u9fff]+/gu) ?? [];
      for (const run of cjkRuns) {
        if (run.length < 2) continue;
        if (run.length <= 4) tokens.add(run);
        for (let idx = 0; idx <= run.length - 2; idx += 1) {
          tokens.add(run.slice(idx, idx + 2));
        }
      }
    } else if (part.length >= 3 && !TITLE_INDEX_STOPWORDS.has(part)) {
      tokens.add(part);
    }
  }
  return tokens;
}

function extractYearNumbers(value) {
  const matches = String(value ?? '').match(/\b(1[89]\d{2}|20\d{2})\b/g) ?? [];
  const unique = [];
  const seen = new Set();
  for (const match of matches) {
    const year = Number(match);
    if (!Number.isFinite(year) || seen.has(year)) continue;
    seen.add(year);
    unique.push(year);
  }
  return unique;
}

function extractYearNumber(value) {
  const years = extractYearNumbers(value);
  return years.length > 0 ? years[0] : null;
}

function extractFirstAuthorSurname(authorsValue) {
  const firstAuthor = Array.isArray(authorsValue) && authorsValue.length > 0
    ? [authorsValue[0]]
    : (typeof authorsValue === 'string' && authorsValue.trim()
      ? authorsValue.split(/\s*(?:;| and |&)\s*/i)[0]
      : null);
  if (!firstAuthor) return '';
  const surnames = extractAuthorSurnames(firstAuthor);
  return surnames.size > 0 ? [...surnames][0] : '';
}

function extractAuthorSurnames(authorsValue) {
  const surnames = new Set();
  const pushFromName = (rawName) => {
    const cleaned = normalizeAuthorKey(rawName);
    if (!cleaned) return;
    if (String(rawName).includes(',')) {
      const firstPart = normalizeAuthorKey(String(rawName).split(',')[0]);
      const words = firstPart.split(/\s+/).filter(Boolean);
      const surname = words[words.length - 1] || '';
      if (surname.length >= 2) surnames.add(surname);
      return;
    }
    const words = cleaned.split(/\s+/).filter(Boolean);
    if (words.length === 0) return;
    if (words.length >= 2 && words[words.length - 1].length === 1 && words[0].length >= 2) {
      surnames.add(words[0]);
    } else if (words[words.length - 1].length >= 2) {
      surnames.add(words[words.length - 1]);
    } else if (words[0].length >= 2) {
      surnames.add(words[0]);
    }
  };

  if (Array.isArray(authorsValue)) {
    for (const item of authorsValue) {
      const name = typeof item === 'string' ? item : cleanString(item?.familyName || item?.name);
      if (name) pushFromName(name);
    }
    return surnames;
  }

  if (typeof authorsValue === 'string' && authorsValue.trim()) {
    const parts = authorsValue.split(/\s*(?:;| and |&)\s*/i);
    for (const part of parts) {
      if (part.includes(',')) {
        const commaSegments = part.split(',').map((seg) => seg.trim()).filter(Boolean);
        // "Smith, J." vs "Smith J, Chen L"
        if (commaSegments.length === 2 && commaSegments[1].split(/\s+/).length <= 2 && commaSegments[1].replace(/\./g, '').length <= 3) {
          pushFromName(part);
        } else {
          for (const seg of commaSegments) pushFromName(seg);
        }
      } else {
        pushFromName(part);
      }
    }
  }
  return surnames;
}

function normalizeReferenceCandidate(value) {
  if (!value) return null;
  const rawText = textValuesFromUnknown(value).join(' ').replace(/\s+/g, ' ').trim();
  const explicitDoi = typeof value === 'object'
    ? [value.doi, value.DOI, value.doiUrl, value.url].map(normalizeDoi).find(Boolean) || ''
    : '';
  const doi = explicitDoi || extractDoiFromText(rawText);
  const objectTitle = typeof value === 'object'
    ? cleanString(value.title || value.displayName || value.articleTitle || value.name)
    : '';
  const title = objectTitle || rawText
    .replace(/^\s*(\[\d+\]|\d+\.|\(\d+\))\s*/, '')
    .replace(/\bdoi:\s*\S+/ig, '')
    .replace(/https?:\/\/(?:dx\.)?doi\.org\/\S+/ig, '')
    .replace(/\b10\.\d{4,9}\/[^\s"'<>]+/ig, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!doi && !title) {
    return null;
  }

  const explicitYears = typeof value === 'object' ? extractYearNumbers(value.year) : [];
  const rawYears = extractYearNumbers(rawText);
  const years = [...new Set([...explicitYears, ...rawYears])];
  const year = years.length > 0 ? years[0] : null;
  const authors = typeof value === 'object' ? cleanString(value.authors) : '';

  return {
    doi,
    title: title.slice(0, 260),
    hasStructuredTitle: Boolean(objectTitle),
    year: year ? String(year) : '',
    years,
    authors,
    raw: rawText.slice(0, 600),
  };
}

function extractPaperReferenceCandidates(paper) {
  const sources = [
    paper.references,
    paper.referenceList,
    paper.referenceTitles,
    paper.referenceDois,
    paper.parsedReferences,
    paper.bibliography,
    paper.bibliographyText,
    paper.metadata?.references,
  ];
  const candidates = [];

  for (const source of sources) {
    if (Array.isArray(source)) {
      candidates.push(...source.map(normalizeReferenceCandidate).filter(Boolean));
      continue;
    }

    if (typeof source === 'string') {
      const parts = source
        .split(/\n(?=\s*(?:\[\d+\]|\d+\.|\(\d+\))\s+)/)
        .flatMap((part) => part.split(/\n{2,}/));
      candidates.push(...parts.map(normalizeReferenceCandidate).filter(Boolean));
    }
  }

  const seen = new Set();
  return candidates.filter((candidate) => {
    const key = candidate.doi || normalizeTitleKey(candidate.title);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function referenceCandidatesFromCache(store, papers) {
  if (!store || typeof store.loadAllReferences !== 'function') {
    return new Map();
  }

  const paperIds = new Set(papers.map((paper) => paper.id));
  const grouped = new Map();

  for (const reference of store.loadAllReferences()) {
    const paperId = cleanString(reference.paperId || reference.paper_id);
    if (!paperIds.has(paperId)) continue;

    const candidate = normalizeReferenceCandidate({
      doi: reference.doi,
      title: reference.title,
      articleTitle: reference.title,
      authors: reference.authors,
      year: reference.year,
      unstructured: reference.unstructured,
    });
    if (!candidate) continue;

    candidate.authors = cleanString(reference.authors);
    candidate.year = cleanString(reference.year) || candidate.year;
    candidate.journal = cleanString(reference.journal);
    candidate.volume = cleanString(reference.volume);
    candidate.issue = cleanString(reference.issue);
    candidate.pages = cleanString(reference.pages);

    if (!grouped.has(paperId)) grouped.set(paperId, []);
    grouped.get(paperId).push(candidate);
  }

  for (const [paperId, references] of grouped) {
    const seen = new Set();
    grouped.set(
      paperId,
      references.filter((reference) => {
        const key = reference.doi || normalizeTitleKey(reference.title);
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
      }),
    );
  }

  return grouped;
}

/**
 * 为本地文献库建立 DOI + 规范化标题倒排索引，替代 O(P^2·R) 主线程线性扫描。
 */
function buildLocalPaperReferenceIndex(papers) {
  const paperByDoi = new Map();
  const entriesByExactTitle = new Map();
  const entries = [];
  const tokenToEntries = new Map();

  for (const paper of papers ?? []) {
    if (!paper || !paper.id) continue;
    const doi = normalizeDoi(paper.doi);
    if (doi && !paperByDoi.has(doi)) {
      paperByDoi.set(doi, paper);
    }

    const titleKey = normalizeTitleKey(paper.title);
    if (!titleKey) continue;

    const tokens = tokenizeTitleForIndex(titleKey);
    const entryIndex = entries.length;
    const entry = {
      id: paper.id,
      key: titleKey,
      year: extractYearNumber(paper.year),
      authorSurnames: extractAuthorSurnames(paper.authors),
      firstAuthorSurname: extractFirstAuthorSurname(paper.authors),
      tokens,
      isDerivativeTitle: DERIVATIVE_TITLE_RE.test(titleKey),
      paper,
    };
    entries.push(entry);

    let exactList = entriesByExactTitle.get(titleKey);
    if (!exactList) {
      exactList = [];
      entriesByExactTitle.set(titleKey, exactList);
    }
    exactList.push(entry);

    for (const token of tokens) {
      let posting = tokenToEntries.get(token);
      if (!posting) {
        posting = [];
        tokenToEntries.set(token, posting);
      }
      posting.push(entryIndex);
    }
  }

  return { paperByDoi, entriesByExactTitle, entries, tokenToEntries };
}

function hasSetIntersection(left, right) {
  for (const item of left) {
    if (right.has(item)) return true;
  }
  return false;
}

function yearsCompatible(candidateYears, targetYear, { allowEditionGap = false } = {}) {
  if (!targetYear || !Array.isArray(candidateYears) || candidateYears.length === 0) {
    return true;
  }
  if (candidateYears.some((year) => Math.abs(year - targetYear) <= 1)) {
    return true;
  }
  return Boolean(allowEditionGap);
}

function candidateMatchesFirstAuthor(candidateSurnames, rawTokenSet, entry) {
  if (!entry?.firstAuthorSurname) return false;
  if (candidateSurnames.size > 0) {
    return candidateSurnames.has(entry.firstAuthorSurname);
  }
  return rawTokenSet.has(entry.firstAuthorSurname);
}

function findReferencedPaper(candidate, paper, refIndex) {
  if (!candidate || !refIndex) return null;

  if (candidate.doi) {
    const target = refIndex.paperByDoi.get(candidate.doi);
    if (target && target.id !== paper.id) return target;
  }

  const titleKey = normalizeTitleKey(candidate.title);
  if (!titleKey) return null;

  // KG-04: extract ALL 4-digit years from year + raw reference text (fixes web access-date year mismatch).
  const candidateYears = [
    ...new Set([
      ...(Array.isArray(candidate.years) ? candidate.years : []),
      ...extractYearNumbers(candidate.year),
      ...extractYearNumbers(candidate.raw),
    ]),
  ];
  const candidateSurnames = extractAuthorSurnames(candidate.authors);
  const rawTokenSet = new Set(
    normalizeTitleKey(candidate.raw || candidate.title).split(/\s+/).filter((token) => token.length >= 2),
  );

  const exactList = refIndex.entriesByExactTitle?.get(titleKey) ?? [];
  for (const exact of exactList) {
    if (exact.id === paper.id) continue;
    if (candidateSurnames.size > 0 && exact.authorSurnames.size > 0 && !hasSetIntersection(candidateSurnames, exact.authorSurnames)) {
      continue;
    }
    const allowEditionGap = titleKey.length >= 28 && candidateMatchesFirstAuthor(candidateSurnames, rawTokenSet, exact);
    if (!yearsCompatible(candidateYears, exact.year, { allowEditionGap })) continue;
    return exact.paper;
  }

  if (titleKey.length < 18) return null;

  const qTokens = tokenizeTitleForIndex(titleKey);
  if (qTokens.size < 2) return null;

  const postings = [];
  for (const token of qTokens) {
    const list = refIndex.tokenToEntries.get(token);
    if (list && list.length > 0) postings.push(list);
  }
  if (postings.length === 0) return null;

  postings.sort((left, right) => left.length - right.length);
  const hitCounts = new Map();
  for (const posting of postings.slice(0, 6)) {
    for (const entryIdx of posting) {
      hitCounts.set(entryIdx, (hitCounts.get(entryIdx) ?? 0) + 1);
    }
  }

  const candidateIsDerivative = DERIVATIVE_TITLE_RE.test(titleKey);

  let bestPaper = null;
  let bestScore = -1;

  for (const [entryIdx] of hitCounts) {
    const entry = refIndex.entries[entryIdx];
    if (!entry || entry.id === paper.id || entry.key.length < 18) continue;
    if (candidateIsDerivative !== entry.isDerivativeTitle) continue;
    if (candidateSurnames.size > 0 && entry.authorSurnames.size > 0 && !hasSetIntersection(candidateSurnames, entry.authorSurnames)) {
      continue;
    }

    const containsLongExactTitle = !candidate.hasStructuredTitle
      && entry.key.length >= 28
      && titleKey.includes(entry.key);
    const allowEditionGap = containsLongExactTitle && candidateMatchesFirstAuthor(candidateSurnames, rawTokenSet, entry);
    if (!yearsCompatible(candidateYears, entry.year, { allowEditionGap })) continue;

    let overlap = 0;
    for (const token of qTokens) {
      if (entry.tokens.has(token)) overlap += 1;
    }
    const requiredOverlap = Math.max(2, Math.ceil(Math.min(qTokens.size, entry.tokens.size) * 0.6));
    if (overlap < requiredOverlap) continue;

    const unionSize = qTokens.size + entry.tokens.size - overlap;
    const jaccard = unionSize > 0 ? overlap / unionSize : 0;
    const lenRatio = Math.min(titleKey.length, entry.key.length) / Math.max(titleKey.length, entry.key.length);

    const passed = candidate.hasStructuredTitle
      ? (lenRatio >= 0.75 && jaccard >= 0.75)
      : ((titleKey.includes(entry.key) && overlap >= Math.max(2, Math.ceil(entry.tokens.size * 0.75)))
        || (lenRatio >= 0.75 && jaccard >= 0.75));
    if (!passed) continue;

    const score = jaccard + entry.key.length / 1000;
    if (score > bestScore) {
      bestScore = score;
      bestPaper = entry.paper;
    }
  }

  return bestPaper;
}

function authorsText(paper) {
  const authors = Array.isArray(paper.authors) ? paper.authors : [];
  if (authors.length === 0) return '';
  const names = authors.map((author) => cleanString(author.name)).filter(Boolean);
  if (names.length <= 2) return names.join(', ');
  return `${names[0]} et al.`;
}

function addCoAuthorEdges({ papers, nodes, edges, aliasMap = null }) {
  const authorPapers = new Map();
  const authorLabels = new Map();

  for (const paper of papers) {
    for (const author of paper.authors ?? []) {
      const identity = resolveAuthorIdentity(author, aliasMap);
      const key = identity.key;
      if (!key || key.length < 2) continue;
      if (!authorPapers.has(key)) authorPapers.set(key, new Set());
      authorPapers.get(key).add(paper.id);
      if (!authorLabels.has(key) || identity.displayName.length > authorLabels.get(key).length) {
        authorLabels.set(key, identity.displayName || key);
      }
    }
  }

  const pairAuthors = new Map();
  for (const [authorKey, paperIds] of authorPapers) {
    const ids = Array.from(paperIds).sort();
    if (ids.length < 2 || ids.length > 80) continue;

    for (let leftIndex = 0; leftIndex < ids.length; leftIndex += 1) {
      for (let rightIndex = leftIndex + 1; rightIndex < ids.length; rightIndex += 1) {
        const key = `${ids[leftIndex]}::${ids[rightIndex]}`;
        if (!pairAuthors.has(key)) pairAuthors.set(key, []);
        pairAuthors.get(key).push(authorLabels.get(authorKey) || authorKey);
      }
    }
  }

  const edgeCountsByPaper = new Map();
  const rankedPairs = Array.from(pairAuthors.entries())
    .map(([pairKey, authors]) => {
      const [leftPaperId, rightPaperId] = pairKey.split('::');
      return { leftPaperId, rightPaperId, authors };
    })
    .sort((left, right) => right.authors.length - left.authors.length);

  for (const pair of rankedPairs) {
    const leftCount = edgeCountsByPaper.get(pair.leftPaperId) ?? 0;
    const rightCount = edgeCountsByPaper.get(pair.rightPaperId) ?? 0;
    if (leftCount >= MAX_CO_AUTHOR_EDGES_PER_PAPER || rightCount >= MAX_CO_AUTHOR_EDGES_PER_PAPER) {
      continue;
    }

    const source = paperNodeId(pair.leftPaperId);
    const target = paperNodeId(pair.rightPaperId);
    if (!nodes.has(source) || !nodes.has(target)) continue;

    const label = pair.authors.slice(0, 3).join(', ');
    const edgeId = uniqueEdgeId('co_author', source, target);
    edges.set(edgeId, {
      id: edgeId,
      source,
      target,
      type: 'co_author',
      label,
      description: pair.authors.length > 3
        ? `${label} and ${pair.authors.length - 3} more shared author(s)`
        : `Shared author(s): ${label}`,
      weight: Math.min(0.86, 0.5 + pair.authors.length * 0.08),
    });
    edgeCountsByPaper.set(pair.leftPaperId, leftCount + 1);
    edgeCountsByPaper.set(pair.rightPaperId, rightCount + 1);
  }
}

const GROUP_TAG_PREFIX_RE = /^(?:组|课题组|团队|group)\s*[:：]\s*(.+)$/i;

/**
 * Extract normalized institution / research-group entries for one paper.
 * Priority: author ROR ID -> author affiliation segments -> paper.institution -> `组:<name>` tags.
 */
function extractPaperInstitutions(paper, { includeGroupTags = true, aliasMap = null } = {}) {
  const results = new Map();
  let hasAffiliation = false;
  let hasRor = false;
  let hasGroupTag = false;

  const pushEntry = (key, label, rorId, kind, authorKey = '') => {
    if (!key) return;
    let entry = results.get(key);
    if (!entry) {
      entry = {
        key,
        label: cleanString(label) || key,
        rorId: rorId || null,
        kind,
        authorKeys: new Set(),
      };
      results.set(key, entry);
    } else if (label && label.length < entry.label.length && label.length >= 3) {
      entry.label = cleanString(label);
    }
    if (authorKey) entry.authorKeys.add(authorKey);
  };

  for (const author of Array.isArray(paper?.authors) ? paper.authors : []) {
    const rawAff = cleanString(author?.affiliation);
    const rorId = normalizeRorId(author?.rorId ?? author?.ror_id);
    const resolvedIdentity = resolveAuthorIdentity(author, aliasMap);
    const authorKey = resolvedIdentity.key || normalizeAuthorKey(author);
    if (rawAff) hasAffiliation = true;
    if (rorId) hasRor = true;

    const parts = rawAff
      ? rawAff.split(/\s*;\s*/).map(cleanString).filter(Boolean)
      : [];

    if (rorId) {
      const primary = normalizeInstitutionIdentity(parts[0] || rawAff, rorId);
      if (primary) {
        pushEntry(primary.key, primary.label, primary.rorId, 'ror', authorKey);
      }
      for (const extraPart of parts.slice(1)) {
        const secondary = normalizeInstitutionIdentity(extraPart, null);
        if (secondary) {
          pushEntry(secondary.key, secondary.label, null, 'affiliation', authorKey);
        }
      }
    } else {
      for (const part of parts) {
        const inst = normalizeInstitutionIdentity(part, null);
        if (inst) {
          pushEntry(inst.key, inst.label, null, 'affiliation', authorKey);
        }
      }
    }
  }

  if (results.size === 0 && cleanString(paper?.institution)) {
    const inst = normalizeInstitutionIdentity(paper.institution, null);
    if (inst) {
      hasAffiliation = true;
      pushEntry(inst.key, inst.label, null, 'affiliation');
    }
  }

  if (includeGroupTags) {
    for (const tag of Array.isArray(paper?.tags) ? paper.tags : []) {
      const name = extractTagName(tag);
      const match = name.match(GROUP_TAG_PREFIX_RE);
      if (!match) continue;
      const groupName = cleanString(match[1]);
      if (!groupName) continue;
      const groupKey = `group:${normalizeTitleKey(groupName) || groupName.toLowerCase()}`;
      hasGroupTag = true;
      pushEntry(groupKey, groupName, null, 'group');
    }
  }

  return {
    institutions: [...results.values()],
    hasAffiliation,
    hasRor,
    hasGroupTag,
  };
}

// KG-07: cache computed local citation edges across snapshot builds keyed by
// papers + paper_references fingerprint so filter/perspective/search changes
// do not re-run O(R) reference matching over thousands of rows.
const computedCitationEdgesCache = new Map();
const MAX_CITATION_EDGE_CACHE_ENTRIES = 4;

function computePapersCitationFingerprint(papers) {
  let h1 = 2166136261;
  let h2 = 33554467;
  const feed = (str) => {
    for (let i = 0; i < str.length; i += 1) {
      const code = str.charCodeAt(i);
      h1 ^= code;
      h1 = Math.imul(h1, 16777619);
      h2 ^= (code + i) & 0xffff;
      h2 = Math.imul(h2, 2654435761);
    }
  };
  feed(`p:${papers.length}\u0001`);
  for (const paper of papers) {
    const firstAuthor = Array.isArray(paper.authors) && paper.authors.length > 0
      ? cleanString(typeof paper.authors[0] === 'string' ? paper.authors[0] : paper.authors[0]?.name)
      : '';
    feed(`${paper.id}|${cleanString(paper.doi)}|${cleanString(paper.year)}|${cleanString(paper.title)}|${firstAuthor}\u0001`);
  }
  return `${(h1 >>> 0).toString(36)}-${(h2 >>> 0).toString(36)}`;
}

function resolveCitationEdgesCached(store, papers, referenceIndex) {
  const db = typeof store?.getDatabase === 'function' ? (() => {
    try {
      const candidate = store.getDatabase();
      return candidate && candidate.isOpen ? candidate : null;
    } catch {
      return null;
    }
  })() : null;

  let cacheKey = '';
  if (db) {
    try {
      const refStat = db.prepare(
        'SELECT COUNT(*) AS cnt, COALESCE(MAX(fetched_at), 0) AS maxFetched FROM paper_references',
      ).get();
      let dbId = '';
      try {
        dbId = typeof db.location === 'function' ? cleanString(db.location()) : '';
      } catch {}
      cacheKey = `${dbId || 'mem'}\u0000${computePapersCitationFingerprint(papers)}\u0000${Number(refStat?.cnt) || 0}:${Number(refStat?.maxFetched) || 0}`;
      const cached = computedCitationEdgesCache.get(cacheKey);
      if (cached) {
        return cached;
      }
    } catch {
      cacheKey = '';
    }
  }

  const index = referenceIndex || buildLocalPaperReferenceIndex(papers);
  const referencesByPaperId = referenceCandidatesFromCache(store, papers);
  const resolved = [];
  const seenEdges = new Set();

  for (const paper of papers) {
    const references = referencesByPaperId.get(paper.id) ?? extractPaperReferenceCandidates(paper);
    for (const reference of references) {
      const targetPaper = findReferencedPaper(reference, paper, index);
      if (!targetPaper || targetPaper.id === paper.id) continue;
      const pairKey = `${paper.id}->${targetPaper.id}`;
      if (seenEdges.has(pairKey)) continue;
      seenEdges.add(pairKey);
      resolved.push({
        sourcePaperId: paper.id,
        targetPaperId: targetPaper.id,
        description: reference.raw || reference.title || reference.doi || '',
      });
    }
  }

  if (cacheKey) {
    computedCitationEdgesCache.set(cacheKey, resolved);
    while (computedCitationEdgesCache.size > MAX_CITATION_EDGE_CACHE_ENTRIES) {
      const oldest = computedCitationEdgesCache.keys().next().value;
      if (oldest === undefined) break;
      computedCitationEdgesCache.delete(oldest);
    }
  }

  return resolved;
}

function clearComputedCitationEdgesCache() {
  computedCitationEdgesCache.clear();
}

function buildInstitutionPerspectiveSnapshot({
  library,
  store,
  search,
  localNodeId,
  localDepth,
  graphNodeLimit,
  graphEdgeLimitPerNode,
  semanticIndexed,
}) {
  const nodes = new Map();
  const edges = new Map();
  const instStats = new Map();
  const paperInstitutionIds = new Map();
  const aliasMap = typeof store?.listAuthorAliases === 'function'
    ? buildAuthorAliasMap(store.listAuthorAliases())
    : null;

  let papersWithAffiliation = 0;
  let papersWithRor = 0;
  let papersWithGroupTag = 0;
  let papersCovered = 0;

  for (const paper of library.papers) {
    const extracted = extractPaperInstitutions(paper, { includeGroupTags: true, aliasMap });
    if (extracted.hasAffiliation) papersWithAffiliation += 1;
    if (extracted.hasRor) papersWithRor += 1;
    if (extracted.hasGroupTag) papersWithGroupTag += 1;
    if (extracted.institutions.length > 0) papersCovered += 1;

    const instNodeIds = [];
    for (const inst of extracted.institutions) {
      const nodeId = institutionNodeId(inst.key);
      instNodeIds.push(nodeId);
      let stat = instStats.get(nodeId);
      if (!stat) {
        stat = {
          id: nodeId,
          key: inst.key,
          label: inst.label,
          labelCounts: new Map(),
          rorId: inst.rorId,
          kind: inst.kind,
          paperIds: new Set(),
          paperTitles: [],
          authorKeys: new Set(),
        };
        instStats.set(nodeId, stat);
      }
      stat.labelCounts.set(inst.label, (stat.labelCounts.get(inst.label) ?? 0) + 1);
      if (!stat.rorId && inst.rorId) stat.rorId = inst.rorId;
      if (!stat.paperIds.has(paper.id)) {
        stat.paperIds.add(paper.id);
        if (stat.paperTitles.length < 5) stat.paperTitles.push(paper.title);
      }
      for (const authorKey of inst.authorKeys) stat.authorKeys.add(authorKey);
    }
    paperInstitutionIds.set(paper.id, [...new Set(instNodeIds)]);
  }

  for (const stat of instStats.values()) {
    const bestLabel = [...stat.labelCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].length - b[0].length)[0]?.[0] ?? stat.label;
    const paperCount = stat.paperIds.size;
    const authorCount = stat.authorKeys.size;
    nodes.set(stat.id, {
      id: stat.id,
      type: 'institution',
      label: bestLabel,
      subtitle: authorCount > 0
        ? `${paperCount} paper${paperCount === 1 ? '' : 's'} · ${authorCount} author${authorCount === 1 ? '' : 's'}`
        : `${paperCount} paper${paperCount === 1 ? '' : 's'}`,
      rorId: stat.rorId || undefined,
      institutionKind: stat.kind,
      paperCount,
      authorCount,
      paperIds: [...stat.paperIds].slice(0, 50),
      color: paperCategoryColor([stat.id]),
      size: Math.min(54, Math.max(22, 20 + 6 * Math.sqrt(paperCount))),
    });
  }

  // Cross-institution co-authorship edges
  const coAuthorPairs = new Map();
  for (const paper of library.papers) {
    const instIds = (paperInstitutionIds.get(paper.id) ?? []).slice().sort();
    if (instIds.length < 2) continue;
    for (let i = 0; i < instIds.length; i += 1) {
      for (let j = i + 1; j < instIds.length; j += 1) {
        const pairKey = `${instIds[i]}::${instIds[j]}`;
        let entry = coAuthorPairs.get(pairKey);
        if (!entry) {
          entry = { source: instIds[i], target: instIds[j], papers: [] };
          coAuthorPairs.set(pairKey, entry);
        }
        entry.papers.push(paper.title);
      }
    }
  }
  for (const entry of coAuthorPairs.values()) {
    const edgeId = uniqueEdgeId('co_author_institution', entry.source, entry.target);
    const count = entry.papers.length;
    const sampleTitles = entry.papers.slice(0, 3).join('; ');
    edges.set(edgeId, {
      id: edgeId,
      source: entry.source,
      target: entry.target,
      type: 'co_author_institution',
      label: `${count} co-authored`,
      description: count > 3 ? `${sampleTitles} (+${count - 3} more)` : sampleTitles,
      weight: Math.min(0.95, 0.48 + count * 0.1),
    });
  }

  // Cross-institution internal citation edges (reusing cached citation resolution)
  const paperTitleById = new Map(library.papers.map((paper) => [paper.id, paper.title]));
  const citePairs = new Map();
  const localCitations = resolveCitationEdgesCached(store, library.papers, null);
  for (const citation of localCitations) {
    const sourceInsts = paperInstitutionIds.get(citation.sourcePaperId) ?? [];
    if (sourceInsts.length === 0) continue;
    const targetInsts = paperInstitutionIds.get(citation.targetPaperId) ?? [];
    if (targetInsts.length === 0) continue;
    const sourceTitle = paperTitleById.get(citation.sourcePaperId) || citation.sourcePaperId;
    const targetTitle = paperTitleById.get(citation.targetPaperId) || citation.targetPaperId;
    for (const sourceInst of sourceInsts) {
      for (const targetInst of targetInsts) {
        if (sourceInst === targetInst) continue;
        const pairKey = `${sourceInst}->${targetInst}`;
        let entry = citePairs.get(pairKey);
        if (!entry) {
          entry = { source: sourceInst, target: targetInst, pairs: new Set() };
          citePairs.set(pairKey, entry);
        }
        entry.pairs.add(`${sourceTitle} -> ${targetTitle}`);
      }
    }
  }
  for (const entry of citePairs.values()) {
    const edgeId = uniqueEdgeId('cites_institution', entry.source, entry.target);
    const count = entry.pairs.size;
    const samples = [...entry.pairs].slice(0, 3).join('; ');
    edges.set(edgeId, {
      id: edgeId,
      source: entry.source,
      target: entry.target,
      type: 'cites_institution',
      label: `cites (${count})`,
      description: count > 3 ? `${samples} (+${count - 3} more)` : samples,
      weight: Math.min(0.92, 0.42 + count * 0.08),
    });
  }

  let snapshot = {
    nodes: Array.from(nodes.values()),
    edges: Array.from(edges.values()).filter((edge) => nodes.has(edge.source) && nodes.has(edge.target)),
    generatedAt: Date.now(),
  };

  const degreeByNode = new Map();
  for (const edge of snapshot.edges) {
    degreeByNode.set(edge.source, (degreeByNode.get(edge.source) ?? 0) + 1);
    degreeByNode.set(edge.target, (degreeByNode.get(edge.target) ?? 0) + 1);
  }
  snapshot = {
    ...snapshot,
    nodes: snapshot.nodes.map((node) => ({
      ...node,
      degree: degreeByNode.get(node.id) ?? 0,
    })),
  };

  if (search) {
    const matchedNodes = new Set(snapshot.nodes.filter((node) => matchesSearch(node, search)).map((node) => node.id));
    const neighborNodes = new Set(matchedNodes);
    for (const edge of snapshot.edges) {
      if (matchedNodes.has(edge.source)) neighborNodes.add(edge.target);
      if (matchedNodes.has(edge.target)) neighborNodes.add(edge.source);
    }
    snapshot = {
      ...snapshot,
      nodes: snapshot.nodes.filter((node) => neighborNodes.has(node.id)),
      edges: snapshot.edges.filter((edge) => neighborNodes.has(edge.source) && neighborNodes.has(edge.target)),
    };
  }

  const bounded = applyGraphBounds(filterLocalGraph(snapshot, localNodeId, localDepth), {
    nodeLimit: graphNodeLimit,
    edgeLimitPerNode: graphEdgeLimitPerNode,
  });

  return {
    ...bounded,
    metadata: {
      ...(bounded.metadata ?? {}),
      institutionCoverage: {
        papersWithAffiliation,
        papersWithRor,
        papersWithGroupTag,
        papersCovered,
        totalPapers: library.papers.length,
        institutionCount: nodes.size,
      },
      graphQuality: computeGraphQuality(bounded, {
        semanticCoverage: {
          indexed: semanticIndexed,
          total: library.papers.length,
        },
        geometryVersion: DOCUMENT_GEOMETRY_VERSION,
      }),
    },
  };
}

function notePreview(note) {
  return cleanString(note.contentText || note.excerpt || note.content).slice(0, 160);
}

function matchesSearch(node, search) {
  if (!search) return true;
  return [
    node.label,
    node.subtitle,
    node.tag,
    node.paperId,
    node.noteId,
    node.categoryId,
    node.referenceId,
    node.doi,
    node.rorId,
  ].filter(Boolean).join('\n').toLowerCase().includes(search);
}

function filterLocalGraph(snapshot, localNodeId, depth) {
  if (!localNodeId || depth <= 0 || !snapshot.nodes.some((node) => node.id === localNodeId)) {
    return snapshot;
  }

  const adjacency = new Map();
  for (const edge of snapshot.edges) {
    if (!adjacency.has(edge.source)) adjacency.set(edge.source, new Set());
    if (!adjacency.has(edge.target)) adjacency.set(edge.target, new Set());
    adjacency.get(edge.source).add(edge.target);
    adjacency.get(edge.target).add(edge.source);
  }

  const included = new Set([localNodeId]);
  const queue = [{ id: localNodeId, depth: 0 }];

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || current.depth >= depth) continue;

    for (const nextId of adjacency.get(current.id) ?? []) {
      if (included.has(nextId)) continue;
      included.add(nextId);
      queue.push({ id: nextId, depth: current.depth + 1 });
    }
  }

  return {
    ...snapshot,
    nodes: snapshot.nodes.filter((node) => included.has(node.id)),
    edges: snapshot.edges.filter((edge) => included.has(edge.source) && included.has(edge.target)),
  };
}

/**
 * S5-GRAPH-2：把最终快照限制在可控规模内。
 *
 * 1. 节点超过 nodeLimit 时按度数降序（度数相同按 id 升序）抽样，只保留
 *    最高度数节点及其两端都存活的边；抽样结果确定。
 * 2. 每个节点保留权重最高的 edgeLimitPerNode 条边（权重相同按 id 升序），
 *    避免标签/分类 hub 把前端布局与交互拖垮。
 *
 * 默认上限（见文件头常量）：nodeLimit = 10,000，edgeLimitPerNode = 250。
 * 最坏输出规模是无向边 10,000 × 250 / 2 = 1.25M 条；输入边数在裁剪前没有上限，
 * 这里只保证输出的节点/边规模可控。合成 hub 夹具基准（10k 节点、单测默认档
 * 125k 边，重档需 PAPERQUAY_PERF=1）实测：125k 输入边 → 110k 输出边约 84–109ms，
 * 500k → 425k 约 652ms，1.25M → 1.06M 约 1.67s（Node 24，2026-11-24 本机，
 * 见 tests/graphSnapshotScale.test.mjs）。热点是 O(E) 的 incident/keptEdges 扫描与
 * 每个超限节点的 O(deg log deg) 排序，没有 O(E·deg) 结构，故保持现有顺序与实现。
 *
 * 没有发生裁剪时原样返回，保证普通规模文献库的输出与旧版一致。
 */
function applyGraphBounds(snapshot, { nodeLimit, edgeLimitPerNode }) {
  const totalNodes = snapshot.nodes.length;
  const totalEdges = snapshot.edges.length;
  let nodes = snapshot.nodes;
  let edges = snapshot.edges;
  let sampled = false;

  if (Number.isFinite(nodeLimit) && nodes.length > nodeLimit) {
    const degree = new Map();
    for (const edge of edges) {
      degree.set(edge.source, (degree.get(edge.source) ?? 0) + 1);
      degree.set(edge.target, (degree.get(edge.target) ?? 0) + 1);
    }

    const keptNodes = new Set(
      nodes
        .slice()
        .sort((left, right) => {
          const degreeDelta = (degree.get(right.id) ?? 0) - (degree.get(left.id) ?? 0);
          if (degreeDelta !== 0) return degreeDelta;
          return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
        })
        .slice(0, nodeLimit)
        .map((node) => node.id),
    );

    nodes = nodes.filter((node) => keptNodes.has(node.id));
    edges = edges.filter((edge) => keptNodes.has(edge.source) && keptNodes.has(edge.target));
    sampled = true;
  }

  let edgesCapped = false;
  if (Number.isFinite(edgeLimitPerNode) && edgeLimitPerNode > 0 && edges.length > 0) {
    const incident = new Map();
    const edgeById = new Map();
    for (const edge of edges) {
      edgeById.set(edge.id, edge);
      if (!incident.has(edge.source)) incident.set(edge.source, []);
      if (!incident.has(edge.target)) incident.set(edge.target, []);
      incident.get(edge.source).push(edge.id);
      incident.get(edge.target).push(edge.id);
    }

    const keptEdges = new Set(edges.map((edge) => edge.id));
    const nodeIds = nodes.map((node) => node.id).sort();
    const weightOf = (edgeId) => {
      const edge = edgeById.get(edgeId);
      const weight = Number(edge?.weight);
      const base = Number.isFinite(weight) ? weight : 0;
      return edge?.isBridge ? Math.max(base, 0.99) : base;
    };

    for (const nodeId of nodeIds) {
      const liveEdges = (incident.get(nodeId) ?? []).filter((edgeId) => keptEdges.has(edgeId));
      if (liveEdges.length <= edgeLimitPerNode) continue;

      liveEdges.sort((left, right) => {
        const weightDelta = weightOf(right) - weightOf(left);
        if (weightDelta !== 0) return weightDelta;
        return left < right ? -1 : left > right ? 1 : 0;
      });
      for (const edgeId of liveEdges.slice(edgeLimitPerNode)) {
        keptEdges.delete(edgeId);
      }
      edgesCapped = true;
    }

    if (edgesCapped) {
      edges = edges.filter((edge) => keptEdges.has(edge.id));
    }
  }

  if (!sampled && !edgesCapped) {
    return snapshot;
  }

  return {
    ...snapshot,
    nodes,
    edges,
    metadata: {
      sampled,
      truncated: true,
      nodeLimit,
      edgeLimitPerNode,
      totalNodes,
      returnedNodes: nodes.length,
      totalEdges,
      returnedEdges: edges.length,
    },
  };
}

function computeGraphQuality(snapshot, { semanticCoverage, geometryVersion }) {
  const nodes = Array.isArray(snapshot?.nodes) ? snapshot.nodes : [];
  const edges = Array.isArray(snapshot?.edges) ? snapshot.edges : [];
  // 注释层（标签/分类）不是论文之间的关系；把它们计入度数会让“最大度数”
  // 永远是分类 hub，也会让 hubness 警告失真。这里只统计内容节点与内容边。
  const contentNodes = nodes.filter((node) => node.type !== 'tag' && node.type !== 'category');
  const contentNodeIds = new Set(contentNodes.map((node) => node.id));
  const contentEdges = edges.filter((edge) => (
    !ANNOTATION_EDGE_TYPES.has(edge.type)
    && contentNodeIds.has(edge.source)
    && contentNodeIds.has(edge.target)
  ));
  const degree = new Map(contentNodes.map((node) => [node.id, 0]));
  const adjacency = new Map(contentNodes.map((node) => [node.id, []]));
  const parent = new Map(contentNodes.map((node) => [node.id, node.id]));

  const find = (value) => {
    let current = value;
    while (parent.get(current) !== current) {
      parent.set(current, parent.get(parent.get(current)));
      current = parent.get(current);
    }
    return current;
  };
  const union = (left, right) => {
    const leftRoot = find(left);
    const rightRoot = find(right);
    if (leftRoot !== rightRoot) parent.set(rightRoot, leftRoot);
  };

  for (const edge of contentEdges) {
    degree.set(edge.source, degree.get(edge.source) + 1);
    degree.set(edge.target, degree.get(edge.target) + 1);
    adjacency.get(edge.source).push({ id: edge.target, weight: Number(edge.weight) || 0 });
    adjacency.get(edge.target).push({ id: edge.source, weight: Number(edge.weight) || 0 });
    union(edge.source, edge.target);
  }

  const degrees = [...degree.values()].sort((left, right) => left - right);
  const degreeMedian = degrees.length === 0
    ? 0
    : degrees.length % 2 === 1
      ? degrees[(degrees.length - 1) / 2]
      : (degrees[degrees.length / 2 - 1] + degrees[degrees.length / 2]) / 2;
  const componentCount = new Set(contentNodes.map((node) => find(node.id))).size;
  const isolatedCount = degrees.filter((value) => value === 0).length;

  // k-occurrence 偏度：每篇的 top-10 邻居被多少其他节点选中，衡量 hub 是否过度集中。
  const occurrence = new Map(contentNodes.map((node) => [node.id, 0]));
  for (const neighbors of adjacency.values()) {
    neighbors
      .slice()
      .sort((left, right) => right.weight - left.weight)
      .slice(0, 10)
      .forEach((neighbor) => occurrence.set(neighbor.id, occurrence.get(neighbor.id) + 1));
  }
  const occurrenceValues = [...occurrence.values()];
  const mean = occurrenceValues.reduce((sum, value) => sum + value, 0) / Math.max(1, occurrenceValues.length);
  const variance = occurrenceValues.reduce((sum, value) => sum + (value - mean) ** 2, 0) / Math.max(1, occurrenceValues.length);
  const std = Math.sqrt(variance);
  const hubnessSkew = std === 0
    ? 0
    : occurrenceValues.reduce((sum, value) => sum + ((value - mean) / std) ** 3, 0) / Math.max(1, occurrenceValues.length);

  const semanticSimilarities = edges
    .filter((edge) => edge.type === 'related_by_embedding' && Number.isFinite(Number(edge.similarity)))
    .map((edge) => Number(edge.similarity));
  const similarityMin = semanticSimilarities.length > 0
    ? semanticSimilarities.reduce((min, value) => Math.min(min, value), Number.POSITIVE_INFINITY)
    : null;
  const similarityMax = semanticSimilarities.length > 0
    ? semanticSimilarities.reduce((max, value) => Math.max(max, value), Number.NEGATIVE_INFINITY)
    : null;

  return {
    nodeCount: nodes.length,
    edgeCount: edges.length,
    contentNodeCount: contentNodes.length,
    contentEdgeCount: contentEdges.length,
    similarityMin,
    similarityMax,
    degreeMin: degrees[0] ?? 0,
    degreeMedian,
    degreeMax: degrees[degrees.length - 1] ?? 0,
    componentCount,
    isolatedCount,
    hubnessSkew,
    annotationEdgesExcluded: true,
    semanticCoverage,
    geometryVersion,
  };
}

function computeNoteHealthForGraph(notes, nowMs = Date.now()) {
  const existingIds = new Set(notes.map((note) => note.id));
  const issuesByNoteId = new Map();
  const summary = {
    total: notes.length,
    orphan: 0,
    'broken-link': 0,
    untitled: 0,
    untagged: 0,
    stale: 0,
  };

  for (const note of notes) {
    const issues = [];
    const title = cleanString(note.title);
    if (!title || title === UNTITLED_NOTE_TITLE || title === 'Untitled Note') {
      issues.push('untitled');
      summary.untitled += 1;
    }
    const tags = Array.isArray(note.tags) ? note.tags : [];
    if (tags.length === 0) {
      issues.push('untagged');
      summary.untagged += 1;
    }
    const updatedAt = Number(note.updatedAt);
    if (Number.isFinite(updatedAt) && updatedAt > 0 && nowMs - updatedAt > NOTE_STALE_THRESHOLD_MS) {
      issues.push('stale');
      summary.stale += 1;
    }
    const linkedNoteIds = Array.isArray(note.linkedNoteIds) ? note.linkedNoteIds : [];
    if (linkedNoteIds.some((targetId) => targetId !== note.id && !existingIds.has(targetId))) {
      issues.push('broken-link');
      summary['broken-link'] += 1;
    }
    const linkedPaperIds = Array.isArray(note.linkedPaperIds) ? note.linkedPaperIds : [];
    const hasLinks = linkedNoteIds.length > 0 || linkedPaperIds.length > 0;
    const hasPaper = Boolean(note.paperId && note.paperId !== GLOBAL_NOTES_PAPER_ID)
      || Boolean(note.linkedPaperId)
      || linkedPaperIds.length > 0;
    const hasFolder = Boolean(note.folderId);
    if (!hasLinks && !hasPaper && !hasFolder && tags.length === 0) {
      issues.push('orphan');
      summary.orphan += 1;
    }
    issuesByNoteId.set(note.id, issues);
  }

  return { summary, issuesByNoteId };
}

function buildSemanticEdgeExplanation(sourcePaper, targetPaper, { citedTargetsByPaper, citersByPaper, paperById, topicTokensByPaper }) {
  if (!sourcePaper || !targetPaper) return undefined;

  const sourceTags = (Array.isArray(sourcePaper.tags) ? sourcePaper.tags : []).map(extractTagName).filter(Boolean);
  const targetTagSet = new Set((Array.isArray(targetPaper.tags) ? targetPaper.tags : []).map(extractTagName).filter(Boolean).map((tag) => tag.toLowerCase()));
  const sharedTags = sourceTags.filter((tag) => targetTagSet.has(tag.toLowerCase())).slice(0, 5);

  const sourceCats = Array.isArray(sourcePaper.categoryNames) ? sourcePaper.categoryNames : [];
  const targetCatSet = new Set(Array.isArray(targetPaper.categoryNames) ? targetPaper.categoryNames : []);
  const sharedCategories = sourceCats.filter((name) => targetCatSet.has(name)).slice(0, 3);

  const sharedCitations = [];
  const seenCitations = new Set();
  const sourceTargets = citedTargetsByPaper.get(sourcePaper.paperId) ?? new Set();
  const targetTargets = citedTargetsByPaper.get(targetPaper.paperId) ?? new Set();
  for (const citedId of sourceTargets) {
    if (!targetTargets.has(citedId) || seenCitations.has(citedId)) continue;
    const citedPaper = paperById.get(citedId);
    if (!citedPaper) continue;
    seenCitations.add(citedId);
    sharedCitations.push({ paperId: citedId, title: citedPaper.label, relation: 'shared-ref' });
    if (sharedCitations.length >= 4) break;
  }
  if (sharedCitations.length < 4) {
    const sourceCiters = citersByPaper.get(sourcePaper.paperId) ?? new Set();
    const targetCiters = citersByPaper.get(targetPaper.paperId) ?? new Set();
    for (const citerId of sourceCiters) {
      if (!targetCiters.has(citerId) || seenCitations.has(citerId)) continue;
      const citerPaper = paperById.get(citerId);
      if (!citerPaper) continue;
      seenCitations.add(citerId);
      sharedCitations.push({ paperId: citerId, title: citerPaper.label, relation: 'co-cited' });
      if (sharedCitations.length >= 4) break;
    }
  }

  const sourceTokens = topicTokensByPaper.get(sourcePaper.paperId) ?? [];
  const targetTokenSet = new Set(topicTokensByPaper.get(targetPaper.paperId) ?? []);
  const sharedKeywords = [];
  const seenKeywords = new Set();
  for (const token of sourceTokens) {
    if (!targetTokenSet.has(token) || seenKeywords.has(token)) continue;
    seenKeywords.add(token);
    sharedKeywords.push(token);
    if (sharedKeywords.length >= 5) break;
  }

  if (sharedTags.length === 0 && sharedCategories.length === 0 && sharedCitations.length === 0 && sharedKeywords.length === 0) {
    return undefined;
  }

  return {
    ...(sharedTags.length > 0 ? { sharedTags } : {}),
    ...(sharedCategories.length > 0 ? { sharedCategories } : {}),
    ...(sharedCitations.length > 0 ? { sharedCitations } : {}),
    ...(sharedKeywords.length > 0 ? { sharedKeywords } : {}),
  };
}

async function createKnowledgeGraphSnapshot(context, request = {}) {
  const { appPaths, appSettings, noteStore, ragStore, store } = context;
  const includePapers = normalizeBoolean(request.includePapers, true);
  const includeNotes = normalizeBoolean(request.includeNotes, true);
  const includeTags = normalizeBoolean(request.includeTags, true);
  const includeCategories = normalizeBoolean(request.includeCategories, true);
  const includeReferences = normalizeBoolean(request.includeReferences, true);
  const includeCoAuthors = normalizeBoolean(request.includeCoAuthors, false);
  const includeCustomRelations = normalizeBoolean(request.includeCustomRelations, true);
  const includeEmbeddingEdges = normalizeBoolean(request.includeEmbeddingEdges, true);
  const embeddingStrategy = request.embeddingStrategy === 'global-top' ? 'global-top' : 'mutual-knn';
  const embeddingK = normalizeLimit(request.embeddingK, 10, 3, 20);
  const embeddingComponents = normalizeLimit(request.embeddingComponents, 2, 0, 3);
  const embeddingBridge = request.embeddingBridge !== false;
  const embeddingEdgeLimit = normalizeLimit(request.embeddingEdgeLimit, 80, 0, 300);
  const embeddingMinSimilarity = Number.isFinite(Number(request.embeddingMinSimilarity))
    ? Math.max(-1, Math.min(1, Number(request.embeddingMinSimilarity)))
    : 0.82;
  const embeddingMinCenteredCosine = Number.isFinite(Number(request.embeddingMinCenteredCosine))
    ? Math.max(-1, Math.min(1, Number(request.embeddingMinCenteredCosine)))
    : undefined;
  const embeddingModelKey = resolveRagEmbeddingModelKey(appPaths, appSettings);
  const search = cleanString(request.search).toLowerCase();
  const localNodeId = cleanString(request.localNodeId);
  const localDepth = normalizeLimit(request.localDepth, 1, 0, 4);
  const graphNodeLimit = normalizeLimit(
    request.graphNodeLimit,
    DEFAULT_GRAPH_NODE_LIMIT,
    1,
    MAX_GRAPH_NODE_LIMIT,
  );
  const graphEdgeLimitPerNode = normalizeLimit(
    request.graphEdgeLimitPerNode,
    DEFAULT_GRAPH_EDGE_LIMIT_PER_NODE,
    1,
    MAX_GRAPH_EDGE_LIMIT_PER_NODE,
  );
  // KG-07: use lightweight loadGraphProjection() when available so abstracts/attachments are never hydrated.
  const library = typeof store?.loadGraphProjection === 'function'
    ? store.loadGraphProjection()
    : store.load();
  const perspective = cleanString(request.perspective);
  if (perspective === 'institution') {
    let semanticIndexed = 0;
    if (ragStore?.available !== false && typeof ragStore?.listIndexStatuses === 'function') {
      try {
        const statuses = await Promise.resolve(ragStore.listIndexStatuses());
        const grouped = groupRagIndexStatuses(Array.isArray(statuses) ? statuses : []);
        for (const paper of library.papers) {
          if (paper.ragEnabled === false) continue;
          const entries = [...(grouped[paper.id] ?? []), ...(grouped[`${NATIVE_LIBRARY_PREFIX}${paper.id}`] ?? [])];
          if (entries.some((entry) => entry.status === 'ready' && (!embeddingModelKey || cleanString(entry.embeddingModelKey) === embeddingModelKey))) {
            semanticIndexed += 1;
          }
        }
      } catch {
        semanticIndexed = 0;
      }
    }
    return buildInstitutionPerspectiveSnapshot({
      library,
      store,
      search,
      localNodeId,
      localDepth,
      graphNodeLimit,
      graphEdgeLimitPerNode,
      semanticIndexed,
    });
  }

  const notes = includeNotes
    ? (typeof noteStore?.listAllNotes === 'function'
      ? noteStore.listAllNotes()
      : (noteStore?.listNotes?.({ limit: 5000 }) ?? []))
    : [];
  const nodes = new Map();
  const edges = new Map();
  const paperIds = new Set(library.papers.map((paper) => paper.id));

  // 语义覆盖、节点角标与去重后的文档键共用同一份索引状态；只读一次，避免每篇再查 RAG 库。
  const ragStatusByPaperId = new Map();
  const canonicalDocKeyByPaperId = new Map();
  let semanticIndexed = 0;
  if (ragStore?.available !== false && typeof ragStore?.listIndexStatuses === 'function') {
    try {
      const statuses = await Promise.resolve(ragStore.listIndexStatuses());
      const grouped = groupRagIndexStatuses(Array.isArray(statuses) ? statuses : []);
      for (const paper of library.papers) {
        if (paper.ragEnabled === false) {
          ragStatusByPaperId.set(paper.id, 'excluded');
          canonicalDocKeyByPaperId.set(paper.id, paper.id);
          continue;
        }
        const bareEntries = grouped[paper.id] ?? [];
        const prefixedKey = `${NATIVE_LIBRARY_PREFIX}${paper.id}`;
        const prefixedEntries = grouped[prefixedKey] ?? [];
        const entries = [...bareEntries, ...prefixedEntries];

        ragStatusByPaperId.set(
          paper.id,
          entries.length === 0
            ? 'none'
            : aggregateRagIndexStatus(entries, {
              embeddingModelKey: embeddingModelKey || undefined,
              extractorVersion: MINERU_RAG_EXTRACTOR_VERSION,
            }),
        );

        const matchesActiveModel = (entry) => (
          entry.status === 'ready'
          && (!embeddingModelKey || cleanString(entry.embeddingModelKey) === embeddingModelKey)
        );
        if (entries.some(matchesActiveModel)) {
          semanticIndexed += 1;
        }

        const bareReady = bareEntries.some(matchesActiveModel) || bareEntries.some((entry) => entry.status === 'ready');
        const prefixedReady = prefixedEntries.some(matchesActiveModel) || prefixedEntries.some((entry) => entry.status === 'ready');
        canonicalDocKeyByPaperId.set(
          paper.id,
          !bareReady && prefixedReady ? prefixedKey : paper.id,
        );
      }
    } catch {
      semanticIndexed = 0;
    }
  }

  const categoryNameById = new Map(
    library.categories.map((category) => [category.id, category.name]),
  );
  const paperIdByReference = new Map();

  for (const paper of library.papers) {
    paperIdByReference.set(paper.id, paper.id);
    paperIdByReference.set(`${NATIVE_LIBRARY_PREFIX}${paper.id}`, paper.id);
    paperIdByReference.set(paperNodeId(paper.id), paper.id);
  }

  const resolvePaperReference = (value) => {
    const raw = cleanString(value);
    const normalized = normalizePaperReferenceId(raw);

    return paperIdByReference.get(raw) || paperIdByReference.get(normalized) || '';
  };

  if (includePapers) {
    for (const paper of library.papers) {
      const categoryIds = Array.isArray(paper.categoryIds) ? paper.categoryIds : [];
      nodes.set(paperNodeId(paper.id), {
        id: paperNodeId(paper.id),
        type: 'paper',
        label: paper.title,
        subtitle: [authorsText(paper), paper.year, paper.publication].filter(Boolean).join(' · '),
        paperId: paper.id,
        doi: normalizeDoi(paper.doi) || cleanString(paper.doi) || undefined,
        year: paper.year ?? null,
        categoryIds,
        categoryNames: categoryIds
          .map((categoryId) => categoryNameById.get(categoryId))
          .filter(Boolean),
        primaryCategoryId: cleanString(categoryIds[0]) || null,
        tags: (Array.isArray(paper.tags) ? paper.tags : [])
          .map(extractTagName)
          .filter(Boolean),
        color: paperCategoryColor(categoryIds),
        readingProgress: Number.isFinite(Number(paper.readingProgress))
          ? Math.max(0, Math.min(1, Number(paper.readingProgress)))
          : 0,
        ragStatus: paper.ragEnabled === false ? 'excluded' : (ragStatusByPaperId.get(paper.id) ?? 'none'),
        size: 26,
      });
    }
  }

  let noteHealthSummary = null;
  if (includeNotes) {
    const noteHealth = computeNoteHealthForGraph(notes);
    noteHealthSummary = noteHealth.summary;
    for (const note of notes) {
      const healthIssues = noteHealth.issuesByNoteId.get(note.id) ?? [];
      nodes.set(noteNodeId(note.id), {
        id: noteNodeId(note.id),
        type: 'note',
        // 空标题保持空串，由界面按语言显示未命名笔记；不把英文哨兵写进共享数据。
        label: note.title || '',
        subtitle: notePreview(note),
        noteId: note.id,
        paperId: resolvePaperReference(note.linkedPaperId || note.paperId) || undefined,
        tags: (Array.isArray(note.tags) ? note.tags : []).map(extractTagName).filter(Boolean),
        updatedAt: Number.isFinite(Number(note.updatedAt)) ? Number(note.updatedAt) : undefined,
        folderId: note.folderId ?? null,
        ...(healthIssues.length > 0 ? { healthIssues } : {}),
        size: note.isPinned ? 30 : 24,
      });

      const paperTargets = new Set([
        note.linkedPaperId,
        note.paperId,
        ...(Array.isArray(note.linkedPaperIds) ? note.linkedPaperIds : []),
        ...(Array.isArray(note.anchors) ? note.anchors.map((anchor) => anchor.paperId) : []),
      ].map(resolvePaperReference).filter((paperId) => paperId && paperIds.has(paperId)));

      for (const paperId of paperTargets) {
        const source = noteNodeId(note.id);
        const target = paperNodeId(paperId);
        if (nodes.has(target)) {
          edges.set(uniqueEdgeId('note_paper', source, target), {
            id: uniqueEdgeId('note_paper', source, target),
            source,
            target,
            type: 'note_paper',
            label: 'note',
            weight: 0.72,
          });
        }
      }

      for (const targetNoteId of note.linkedNoteIds ?? []) {
        const cleanTargetNoteId = cleanString(targetNoteId);
        if (!cleanTargetNoteId || cleanTargetNoteId === note.id) continue;
        const source = noteNodeId(note.id);
        const target = noteNodeId(cleanTargetNoteId);
        edges.set(uniqueEdgeId('note_link', source, target), {
          id: uniqueEdgeId('note_link', source, target),
          source,
          target,
          type: 'note_link',
          label: 'link',
          weight: 0.82,
        });
      }
    }
  }

  if (includeTags) {
    const tagCounts = new Map();
    if (includePapers) {
      for (const paper of library.papers) {
        for (const tag of paper.tags ?? []) {
          const name = extractTagName(tag);
          if (!name) continue;
          tagCounts.set(name.toLowerCase(), {
            name,
            count: (tagCounts.get(name.toLowerCase())?.count ?? 0) + 1,
          });
        }
      }
    }
    for (const note of notes) {
      for (const tag of note.tags ?? []) {
        const name = extractTagName(tag);
        if (!name) continue;
        tagCounts.set(name.toLowerCase(), {
          name,
          count: (tagCounts.get(name.toLowerCase())?.count ?? 0) + 1,
        });
      }
    }

    for (const tag of tagCounts.values()) {
      nodes.set(tagNodeId(tag.name), {
        id: tagNodeId(tag.name),
        type: 'tag',
        label: `#${tag.name}`,
        subtitle: `${tag.count} item${tag.count === 1 ? '' : 's'}`,
        tag: tag.name,
        size: 20 + Math.min(16, tag.count * 2),
      });
    }

    if (includePapers) {
      for (const paper of library.papers) {
        for (const tag of paper.tags ?? []) {
          const name = extractTagName(tag);
          if (!name) continue;
          const source = paperNodeId(paper.id);
          const target = tagNodeId(name);
          if (!nodes.has(source) || !nodes.has(target)) continue;
          edges.set(uniqueEdgeId('paper_tag', source, target), {
            id: uniqueEdgeId('paper_tag', source, target),
            source,
            target,
            type: 'paper_tag',
            label: 'tag',
            weight: 0.42,
          });
        }
      }
    }

    for (const note of notes) {
      for (const tag of note.tags ?? []) {
        const name = extractTagName(tag);
        if (!name) continue;
        const source = noteNodeId(note.id);
        const target = tagNodeId(name);
        if (!nodes.has(source) || !nodes.has(target)) continue;
        edges.set(uniqueEdgeId('note_tag', source, target), {
          id: uniqueEdgeId('note_tag', source, target),
          source,
          target,
          type: 'note_tag',
          label: 'tag',
          weight: 0.38,
        });
      }
    }
  }

  if (includeCategories) {
    const categoryById = new Map(library.categories.map((category) => [category.id, category]));
    for (const category of library.categories) {
      if (category.isSystem) continue;
      nodes.set(categoryNodeId(category.id), {
        id: categoryNodeId(category.id),
        type: 'category',
        label: category.name,
        subtitle: 'Collection',
        categoryId: category.id,
        size: 24 + Math.min(14, Number(category.paperCount) || 0),
      });
    }

    for (const paper of library.papers) {
      for (const categoryId of paper.categoryIds ?? []) {
        const category = categoryById.get(categoryId);
        if (!category || category.isSystem) continue;

        const source = paperNodeId(paper.id);
        const target = categoryNodeId(categoryId);
        if (!nodes.has(source) || !nodes.has(target)) continue;
        edges.set(uniqueEdgeId('paper_category', source, target), {
          id: uniqueEdgeId('paper_category', source, target),
          source,
          target,
          type: 'paper_category',
          label: 'category',
          weight: 0.48,
        });
      }
    }
  }

  const citedTargetsByPaper = new Map();
  const citersByPaper = new Map();
  if (includeReferences) {
    const localCitations = resolveCitationEdgesCached(store, library.papers, null);
    for (const citation of localCitations) {
      const source = paperNodeId(citation.sourcePaperId);
      const target = paperNodeId(citation.targetPaperId);
      if (!nodes.has(source) || !nodes.has(target)) continue;
      const edgeId = uniqueEdgeId('paper_cites_paper', source, target);
      edges.set(edgeId, {
        id: edgeId,
        source,
        target,
        type: 'paper_cites_paper',
        label: 'cites',
        description: citation.description,
        weight: 0.78,
      });
      if (!citedTargetsByPaper.has(citation.sourcePaperId)) citedTargetsByPaper.set(citation.sourcePaperId, new Set());
      citedTargetsByPaper.get(citation.sourcePaperId).add(citation.targetPaperId);
      if (!citersByPaper.has(citation.targetPaperId)) citersByPaper.set(citation.targetPaperId, new Set());
      citersByPaper.get(citation.targetPaperId).add(citation.sourcePaperId);
    }
  }

  if (includeCoAuthors) {
    const aliasMap = typeof store.listAuthorAliases === 'function'
      ? buildAuthorAliasMap(store.listAuthorAliases())
      : null;
    addCoAuthorEdges({ papers: library.papers, nodes, edges, aliasMap });
  }

  if (includeEmbeddingEdges && ragStore?.available !== false && typeof ragStore?.listDocumentSimilarities === 'function') {
    const ragEnabledPaperIds = new Set(
      library.papers
        .filter((paper) => paper.ragEnabled !== false)
        .map((paper) => paper.id),
    );
    const documentKeys = Array.from(new Set(
      library.papers
        .filter((paper) => paper.ragEnabled !== false)
        .map((paper) => canonicalDocKeyByPaperId.get(paper.id) || paper.id),
    ));
    const similarities = await Promise.resolve(ragStore.listDocumentSimilarities({
      documentKeys,
      strategy: embeddingStrategy,
      k: embeddingK,
      components: embeddingComponents,
      bridge: embeddingBridge,
      embeddingModelKey: embeddingModelKey || undefined,
      ...(embeddingMinCenteredCosine !== undefined ? { minCenteredCosine: embeddingMinCenteredCosine } : {}),
      // 互近邻不需要全局 top-N；旧的 120 条上限会把语义网络又变回排行榜。
      ...(embeddingStrategy === 'global-top'
        ? { limit: embeddingEdgeLimit, minSimilarity: embeddingMinSimilarity }
        : {}),
    }));

    const paperNodeByPaperId = new Map();
    const topicTokensByPaper = new Map();
    for (const node of nodes.values()) {
      if (node.type === 'paper' && node.paperId) {
        paperNodeByPaperId.set(node.paperId, node);
        topicTokensByPaper.set(node.paperId, extractTopicTokens(node.label));
      }
    }

    for (const similarity of similarities) {
      const sourcePaperId = resolvePaperReference(similarity.sourceDocumentKey);
      const targetPaperId = resolvePaperReference(similarity.targetDocumentKey);

      if (!sourcePaperId || !targetPaperId || sourcePaperId === targetPaperId) {
        continue;
      }
      if (!ragEnabledPaperIds.has(sourcePaperId) || !ragEnabledPaperIds.has(targetPaperId)) {
        continue;
      }

      const source = paperNodeId(sourcePaperId);
      const target = paperNodeId(targetPaperId);
      if (!nodes.has(source) || !nodes.has(target)) continue;

      const edgeId = uniqueEdgeId('related_by_embedding', source, target);
      if (edges.has(edgeId)) continue;
      const explanation = buildSemanticEdgeExplanation(
        paperNodeByPaperId.get(sourcePaperId),
        paperNodeByPaperId.get(targetPaperId),
        {
          citedTargetsByPaper,
          citersByPaper,
          paperById: paperNodeByPaperId,
          topicTokensByPaper,
        },
      );
      edges.set(edgeId, {
        id: edgeId,
        source,
        target,
        type: 'related_by_embedding',
        label: 'similar',
        weight: similarity.rankWeight ?? similarity.similarity,
        similarity: Number(similarity.similarity) || 0,
        ...(similarity.isBridge ? { isBridge: true } : {}),
        ...(explanation ? { explanation } : {}),
        description: `similarity ${Number(similarity.similarity).toFixed(3)}`,
      });
    }
  }

  // 语义覆盖按「当前生效 embeddingModelKey 下有 ready 索引的文献数」统计，不依赖是否显示语义边。

  if (includeCustomRelations) {
    for (const relation of listCustomRelations(appPaths, { db: getStoreDatabase(context) })) {
      if (!nodes.has(relation.source) || !nodes.has(relation.target)) continue;
      edges.set(relation.id, {
        id: relation.id,
        source: relation.source,
        target: relation.target,
        type: relation.type,
        label: relation.label,
        description: relation.description,
        confidence: relation.confidence,
        weight: relation.weight,
        createdAt: relation.createdAt,
        updatedAt: relation.updatedAt,
      });
    }
  }

  let snapshot = {
    nodes: Array.from(nodes.values()),
    edges: Array.from(edges.values()).filter((edge) => nodes.has(edge.source) && nodes.has(edge.target)),
    generatedAt: Date.now(),
  };

  // 真实 Louvain 社区发现：在搜索/局部裁剪前于完整内容图上计算，保证社区归属与颜色稳定。
  const communityResult = detectGraphCommunities(snapshot.nodes, snapshot.edges);

  // 节点大小由图内内容边（引用/语义/笔记）的度数决定；标签/分类属于注释层，
  // 不参与论文节点的大小与 hubness，否则分类 hub 会把所有论文压成同样小点。
  const degreeByNode = new Map();
  for (const edge of snapshot.edges) {
    if (ANNOTATION_EDGE_TYPES.has(edge.type)) continue;
    degreeByNode.set(edge.source, (degreeByNode.get(edge.source) ?? 0) + 1);
    degreeByNode.set(edge.target, (degreeByNode.get(edge.target) ?? 0) + 1);
  }
  snapshot = {
    ...snapshot,
    nodes: snapshot.nodes.map((node) => {
      const degree = degreeByNode.get(node.id) ?? 0;
      if (node.type !== 'paper') return { ...node, degree };
      const cluster = communityResult.assignmentByNodeId.get(node.id);
      return {
        ...node,
        degree,
        size: Math.min(56, Math.max(18, 18 + 6 * Math.sqrt(degree))),
        ...(cluster ? {
          clusterId: cluster.clusterId,
          clusterLabel: cluster.clusterLabel,
          clusterColor: cluster.clusterColor,
        } : {}),
      };
    }),
  };

  if (search) {
    const matchedNodes = new Set(snapshot.nodes.filter((node) => matchesSearch(node, search)).map((node) => node.id));
    const neighborNodes = new Set(matchedNodes);
    for (const edge of snapshot.edges) {
      if (matchedNodes.has(edge.source)) neighborNodes.add(edge.target);
      if (matchedNodes.has(edge.target)) neighborNodes.add(edge.source);
    }

    snapshot = {
      ...snapshot,
      nodes: snapshot.nodes.filter((node) => neighborNodes.has(node.id)),
      edges: snapshot.edges.filter((edge) => neighborNodes.has(edge.source) && neighborNodes.has(edge.target)),
    };
  }

  const bounded = applyGraphBounds(filterLocalGraph(snapshot, localNodeId, localDepth), {
    nodeLimit: graphNodeLimit,
    edgeLimitPerNode: graphEdgeLimitPerNode,
  });
  const boundedNodeIds = new Set(bounded.nodes.map((node) => node.id));
  const activeCommunities = communityResult.communities
    .map((community) => {
      const presentPaperIds = community.paperIds.filter((idValue) => boundedNodeIds.has(idValue));
      return presentPaperIds.length > 0
        ? { ...community, paperIds: presentPaperIds, size: presentPaperIds.length }
        : null;
    })
    .filter(Boolean);

  return {
    ...bounded,
    metadata: {
      ...(bounded.metadata ?? {}),
      ...(activeCommunities.length > 0 ? { communities: activeCommunities } : {}),
      ...(noteHealthSummary ? { noteHealth: noteHealthSummary } : {}),
      graphQuality: computeGraphQuality(bounded, {
        semanticCoverage: {
          indexed: semanticIndexed,
          total: library.papers.length,
        },
        geometryVersion: DOCUMENT_GEOMETRY_VERSION,
      }),
    },
  };
}

function assertDesktopGraphEndpointExists(context, nodeId) {
  const raw = cleanString(nodeId);
  if (!raw) return;
  if (raw.startsWith('paper:') || raw.startsWith('native-library:')) {
    const paperId = normalizePaperReferenceId(raw);
    const store = context?.store;
    if (!store) return;
    let exists = true;
    if (typeof store.getPaper === 'function') {
      exists = Boolean(store.getPaper(paperId));
    } else if (typeof store.loadGraphProjection === 'function') {
      exists = store.loadGraphProjection().papers.some((p) => p.id === paperId);
    } else if (typeof store.load === 'function') {
      exists = store.load().papers.some((p) => p.id === paperId);
    }
    if (!exists) {
      throw Object.assign(new Error(`Graph paper node does not exist: ${raw}`), {
        code: 'NODE_NOT_FOUND',
        details: { nodeId: raw, kind: 'paper', paperId },
      });
    }
    return;
  }
  if (raw.startsWith('note:')) {
    const noteId = cleanString(raw.slice('note:'.length));
    const noteStore = context?.noteStore;
    if (!noteStore) return;
    let exists = true;
    if (typeof noteStore.getNote === 'function') {
      const note = noteStore.getNote({ id: noteId });
      exists = Boolean(note && !note.deletedAt);
    } else if (typeof noteStore.listAllNotes === 'function') {
      exists = noteStore.listAllNotes().some((n) => n.id === noteId && !n.deletedAt);
    } else if (typeof noteStore.listNotes === 'function') {
      exists = noteStore.listNotes({ limit: 5000 }).some((n) => n.id === noteId && !n.deletedAt);
    }
    if (!exists) {
      throw Object.assign(new Error(`Graph note node does not exist: ${raw}`), {
        code: 'NODE_NOT_FOUND',
        details: { nodeId: raw, kind: 'note', noteId },
      });
    }
  }
}

function filterLiveDesktopRelations(context, relations) {
  if (!Array.isArray(relations) || relations.length === 0) return [];
  const store = context?.store;
  const noteStore = context?.noteStore;
  let livePaperIds = null;
  let liveNoteIds = null;

  if (store) {
    if (typeof store.loadGraphProjection === 'function') {
      livePaperIds = new Set(store.loadGraphProjection().papers.map((p) => p.id));
    } else if (typeof store.load === 'function') {
      livePaperIds = new Set(store.load().papers.map((p) => p.id));
    }
  }
  if (noteStore) {
    const list = typeof noteStore.listAllNotes === 'function'
      ? noteStore.listAllNotes()
      : (typeof noteStore.listNotes === 'function' ? noteStore.listNotes({ limit: 5000 }) : null);
    if (Array.isArray(list)) {
      liveNoteIds = new Set(list.filter((n) => !n.deletedAt).map((n) => n.id));
    }
  }

  const endpointAlive = (nodeId) => {
    const raw = cleanString(nodeId);
    if (!raw) return false;
    if (raw.startsWith('paper:') || raw.startsWith('native-library:')) {
      if (!livePaperIds) return true;
      return livePaperIds.has(normalizePaperReferenceId(raw));
    }
    if (raw.startsWith('note:')) {
      if (!liveNoteIds) return true;
      return liveNoteIds.has(cleanString(raw.slice('note:'.length)));
    }
    return true;
  };

  return relations.filter((rel) => endpointAlive(rel.source) && endpointAlive(rel.target));
}

function createKnowledgeGraphCommands(context) {
  const snapshotCache = context?.graphSnapshotCache ?? createGraphSnapshotCache();

  return {
    async knowledge_graph_get({ request = {} }) {
      const revision = computeGraphRevision(context.appPaths);
      const cached = snapshotCache.get(request, revision);
      if (cached) return cached;

      const startGen = typeof snapshotCache.stats === 'function'
        ? snapshotCache.stats().generation
        : undefined;
      const snapshot = await createKnowledgeGraphSnapshot(context, request);
      snapshotCache.set(request, revision, snapshot, startGen);
      return snapshot;
    },
    knowledge_graph_invalidate_cache() {
      snapshotCache.invalidate();
      clearComputedCitationEdgesCache();
      return { invalidated: true, ...snapshotCache.stats() };
    },
    knowledge_graph_cache_stats() {
      return snapshotCache.stats();
    },
    knowledge_graph_list_relations() {
      const relations = listCustomRelations(context.appPaths, { db: getStoreDatabase(context) });
      return filterLiveDesktopRelations(context, relations);
    },
    /** @param {{ request?: Record<string, any> }} args */
    knowledge_graph_create_relation({ request = {} }) {
      const source = cleanString(request.source || request.sourceId);
      const target = cleanString(request.target || request.targetId);
      const relation = createRelation(context.appPaths, request, {
        db: getStoreDatabase(context),
        allowUpsertById: true,
        beforeCommit: () => {
          assertDesktopGraphEndpointExists(context, source);
          assertDesktopGraphEndpointExists(context, target);
        },
      });
      snapshotCache.invalidate();
      return relation;
    },
    /** @param {{ relationId?: string; request?: Record<string, any>; expectedUpdatedAt?: number }} args */
    knowledge_graph_update_relation({ relationId = '', request = {}, expectedUpdatedAt } = {}) {
      const targetId = cleanString(relationId);
      const existing = listCustomRelations(context.appPaths, { db: getStoreDatabase(context) })
        .find((rel) => rel.id === targetId);
      if (existing) {
        assertDesktopGraphEndpointExists(context, existing.source);
        assertDesktopGraphEndpointExists(context, existing.target);
      }
      const resolvedExpectedUpdatedAt = expectedUpdatedAt !== undefined
        ? expectedUpdatedAt
        : request?.expectedUpdatedAt;
      const nextRelation = updateRelation(context.appPaths, relationId, request, {
        db: getStoreDatabase(context),
        expectedUpdatedAt: resolvedExpectedUpdatedAt,
      });
      snapshotCache.invalidate();
      return nextRelation;
    },
    /** @param {{ relationId?: string; expectedUpdatedAt?: number }} args */
    knowledge_graph_delete_relation({ relationId = '', expectedUpdatedAt } = {}) {
      const result = deleteRelation(context.appPaths, relationId, {
        db: getStoreDatabase(context),
        expectedUpdatedAt,
        throwIfNotFound: false,
      });
      snapshotCache.invalidate();
      return { deleted: result.deleted };
    },
  };
}

module.exports = {
  DEFAULT_GRAPH_EDGE_LIMIT_PER_NODE,
  DEFAULT_GRAPH_NODE_LIMIT,
  MAX_GRAPH_EDGE_LIMIT_PER_NODE,
  MAX_GRAPH_NODE_LIMIT,
  MAX_RELATION_DESCRIPTION_LENGTH,
  MAX_RELATION_LABEL_LENGTH,
  applyGraphBounds,
  buildLocalPaperReferenceIndex,
  clearComputedCitationEdgesCache,
  createKnowledgeGraphCommands,
  createKnowledgeGraphSnapshot,
  extractDoiFromText,
  extractPaperInstitutions,
  extractPaperReferenceCandidates,
  extractYearNumbers,
  findReferencedPaper,
  listCustomRelations,
  migrateRetiredAiRelations,
  normalizeCustomRelation,
  normalizeDoi,
  normalizeReferenceCandidate,
  readRelationStore,
  referenceCandidatesFromCache,
  relationStorePath,
  resolveCitationEdgesCached,
  resolveRagEmbeddingModelKey,
  writeRelationStore,
};
