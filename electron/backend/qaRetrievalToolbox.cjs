const { blockedSince, readSourceBarrier } = require('./rag/sourceBarrier.cjs');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { embedTexts: defaultEmbedTexts } = require('./utils.cjs');
const { buildEmbeddingModelKey } = require('../../src/shared/embeddingConfig.cjs');
const { canonicalPaperId, paperIdCandidates } = require('../../src/shared/paperIdentity.cjs');
const { dedupeCrossSourceByPage } = require('../../src/shared/ragQueryUtils.cjs');
const {
  buildMineruCachePathCandidates,
  getMineruJsonPathCandidates,
} = require('../../src/shared/mineruCachePaths.cjs');
const {
  flattenNormalizedMineruPages,
  normalizeMineruJsonPages,
} = require('../../src/shared/mineruBlockAdapter.cjs');
const {
  applyPdfjsRepairPatchToBlocks,
  getUnpatchedMineruBlockContent,
  PDFJS_REPAIR_PATCH_FILENAME,
  PDFJS_REPAIR_PATCH_SCHEMA_VERSION,
} = require('../../src/shared/pdfjsBlockRepairCore.cjs');
const { computeBlockFingerprintFromParts } = require('../../src/shared/parseEditFingerprint.cjs');
const { sanitizeHeadingTextLite } = require('../../src/shared/typographyNormalize.cjs');
const { resolveMineruAssetPath } = require('./mineruAssetPaths.cjs');
const {
  blockCaptionText,
  blockHeadingLevel,
  blockHeadingText,
  extractBlockTableHtml,
  resolveMatchingFigureParseEdit,
  stripHtmlText,
} = require('../mcp/domains/mineruTableHelpers.cjs');
const {
  createEvidenceRegistry, canonicalDocumentKey, cleanQuery, estimateTokens, trimToTokens,
} = require('./qaEvidenceRegistry.cjs');

const MAX_ASYNC_MINERU_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_ASYNC_REPAIR_PATCH_BYTES = 10 * 1024 * 1024;

const scopeDenied = () => ({ error: 'SCOPE_DENIED', message: '该文献不在本次问答允许的范围内，或已移出知识库。' });
const invalid = (message) => ({ error: 'INVALID_ARGUMENT', message });
const integer = (value, fallback, min, max) => Number.isFinite(value)
  ? Math.max(min, Math.min(max, Math.trunc(value))) : fallback;
const text = (value) => typeof value === 'string' ? value.trim() : '';
const authorNames = (paper) => Array.isArray(paper.authors)
  ? paper.authors.map((author) => text(typeof author === 'string' ? author : author?.name)).filter(Boolean)
  : text(paper.authors || paper.creators).split(/[;,]/).map(text).filter(Boolean);
const aliases = (key) => paperIdCandidates(key);

function abortError() {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

// Worker methods cannot receive a structured-cloned AbortSignal. Stop waiting
// immediately and discard late responses; HTTP embedding also receives signal.
function withSignal(operation, signal) {
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => { cleanup(); reject(abortError()); };
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    signal?.addEventListener('abort', onAbort, { once: true });
    Promise.resolve().then(() => {
      if (signal?.aborted) throw abortError();
      return operation();
    }).then((value) => {
      cleanup();
      if (signal?.aborted) reject(abortError());
      else resolve(value);
    }, (error) => { cleanup(); reject(error); });
  });
}

const MAX_FIGURE_IMAGES_PER_TURN = 2;
const { getToolDefinitions, isQaRetrievalToolName } = require('../../src/shared/qaToolDefinitions.cjs');

const ALLOWED_FIGURE_KINDS = new Set(['figure', 'table', 'chart', 'image']);
const FIGURE_LABEL_RE = /^((?:Fig(?:ure|\.)?|Table|Tab\.?|Chart|图|表)\s*[A-Za-z]?\d+(?:[.-]\d+)*)/i;

function toPositiveIntOrNull(value) {
  const num = Number(value);
  return Number.isSafeInteger(num) && num >= 1 ? num : null;
}

function inferHeadingRole(title) {
  const normalized = text(title).toLowerCase();
  if (!normalized) return 'body';
  if (/^(?:references|bibliography|works\s+cited)$|参考文献/.test(normalized)) return 'references';
  if (/^appendix\b|附录/.test(normalized)) return 'appendix';
  if (/^(?:abstract|preface|foreword|acknowledg(?:e)?ments?|table\s+of\s+contents|contents)$|^(?:摘要|前言|序言|致谢|目录)/.test(normalized)) {
    return 'front_matter';
  }
  if (/^(?:index|subject\s+index)$|^索引$/.test(normalized)) return 'index';
  return 'body';
}

function toNonNegativeIntOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isSafeInteger(num) && num >= 0 ? num : null;
}

function resolveOutlineNodeOneBasedPages(raw, options = {}) {
  if (!raw || typeof raw !== 'object') {
    return { pageStart: null, pageEnd: null, pageNumber: null };
  }

  // 1. Raw SQLite `rag_nodes` snake_case columns (`page_start`/`page_end`) are strictly 0-based.
  const dbPageStart = toNonNegativeIntOrNull(raw.page_start);
  const dbPageEnd = toNonNegativeIntOrNull(raw.page_end);
  if (dbPageStart !== null) {
    const start1 = dbPageStart + 1;
    const end1 = dbPageEnd !== null && dbPageEnd >= dbPageStart ? dbPageEnd + 1 : start1;
    return { pageStart: start1, pageEnd: end1, pageNumber: start1 };
  }

  // 2. Explicit 0-based index fields (`pageStartIndex`, `pageIndex`, `page_index`).
  const zeroStart = toNonNegativeIntOrNull(raw.pageStartIndex ?? raw.pageIndex ?? raw.page_index);
  const zeroEnd = toNonNegativeIntOrNull(raw.pageEndIndex ?? raw.page_end_index);
  if (zeroStart !== null && raw.pageStart === undefined && raw.pageNumber === undefined) {
    const start1 = zeroStart + 1;
    const end1 = zeroEnd !== null && zeroEnd >= zeroStart ? zeroEnd + 1 : start1;
    return { pageStart: start1, pageEnd: end1, pageNumber: start1 };
  }

  // 3. CamelCase `pageStart`/`pageEnd` from `ragStore.getDocumentOutlineTree` (0-based with `pageNumber = pageStart + 1`)
  //    or already 1-based snapshots/mocks.
  const rawStart = toNonNegativeIntOrNull(raw.pageStart);
  const rawEnd = toNonNegativeIntOrNull(raw.pageEnd);
  const validPageNumber = toPositiveIntOrNull(raw.pageNumber);

  if (rawStart !== null) {
    const isZeroBased = options?.zeroBased === true
      || rawStart === 0
      || (validPageNumber !== null && validPageNumber === rawStart + 1);
    const start1 = isZeroBased ? rawStart + 1 : rawStart;
    if (start1 >= 1) {
      const endCandidate = rawEnd !== null
        ? (isZeroBased ? rawEnd + 1 : rawEnd)
        : start1;
      const end1 = Math.max(start1, endCandidate);
      return { pageStart: start1, pageEnd: end1, pageNumber: start1 };
    }
  }

  if (validPageNumber !== null) {
    const endCandidate = rawEnd !== null && rawEnd >= validPageNumber ? rawEnd : validPageNumber;
    return { pageStart: validPageNumber, pageEnd: endCandidate, pageNumber: validPageNumber };
  }

  if (zeroStart !== null) {
    const start1 = zeroStart + 1;
    const end1 = zeroEnd !== null && zeroEnd >= zeroStart ? zeroEnd + 1 : start1;
    return { pageStart: start1, pageEnd: end1, pageNumber: start1 };
  }

  return { pageStart: null, pageEnd: null, pageNumber: null };
}

function normalizeOutlineNode(raw, index, fallbackParentId = null, options = {}) {
  const depth = integer(raw?.depth ?? raw?.level, 1, 1, 6);
  const level = integer(raw?.level ?? raw?.depth, depth, 1, 6);
  const { pageStart, pageEnd, pageNumber } = resolveOutlineNodeOneBasedPages(raw, options);
  const chunkStart = Number.isInteger(raw?.chunkStart ?? raw?.chunk_start) ? Number(raw.chunkStart ?? raw.chunk_start) : null;
  const chunkEnd = Number.isInteger(raw?.chunkEnd ?? raw?.chunk_end) ? Number(raw.chunkEnd ?? raw.chunk_end) : null;
  const rawChunkCount = raw?.chunkCount ?? raw?.chunk_count;
  const chunkCount = Number.isFinite(Number(rawChunkCount))
    ? Math.max(0, Math.trunc(Number(rawChunkCount)))
    : (chunkStart !== null && chunkEnd !== null && chunkEnd >= chunkStart ? chunkEnd - chunkStart + 1 : 0);
  const rawTokenEstimate = raw?.tokenEstimate ?? raw?.token_estimate;
  const tokenEstimate = Number.isFinite(Number(rawTokenEstimate))
    ? Math.max(0, Math.trunc(Number(rawTokenEstimate)))
    : 0;
  const summaryText = text(raw?.summaryPreview ?? raw?.summaryText ?? raw?.summary_text);
  const hasSummary = raw?.hasSummary === true || summaryText.length > 0;
  const summaryPreview = hasSummary && summaryText ? trimToTokens(summaryText, 80) : null;
  const title = text(raw?.title);
  const nodeId = text(raw?.nodeId ?? raw?.node_id ?? raw?.sectionId ?? raw?.section_id) || `sec-${index + 1}`;
  const parentNodeId = text(raw?.parentNodeId ?? raw?.parent_node_id) || fallbackParentId || null;
  const role = text(raw?.role) || inferHeadingRole(title);
  return {
    nodeId,
    parentNodeId,
    depth,
    level,
    title,
    role,
    pageStart,
    pageEnd,
    pageNumber,
    chunkCount,
    tokenEstimate,
    hasSummary,
    summaryPreview,
  };
}

function synthesizeOutlineNodes(rawSections, fallbackPageCount = null) {
  /** @type {Array<{ depth: number; nodeId: string }>} */
  const stack = [];
  const nodes = [];
  for (let i = 0; i < rawSections.length; i += 1) {
    const raw = rawSections[i];
    if (!raw || typeof raw !== 'object') continue;
    const depth = integer(raw.depth ?? raw.level, 1, 1, 6);
    while (stack.length > 0 && stack[stack.length - 1].depth >= depth) {
      stack.pop();
    }
    const inferredParent = stack.length > 0 ? stack[stack.length - 1].nodeId : null;
    const node = normalizeOutlineNode(raw, i, inferredParent);
    stack.push({ depth: node.depth, nodeId: node.nodeId });
    nodes.push(node);
  }
  const maxPage = toPositiveIntOrNull(fallbackPageCount);
  for (let i = 0; i < nodes.length; i += 1) {
    const current = nodes[i];
    if (current.pageStart !== null && (current.pageEnd === null || current.pageEnd === current.pageStart)) {
      let inferredEnd = null;
      for (let j = i + 1; j < nodes.length; j += 1) {
        if (nodes[j].depth <= current.depth && nodes[j].pageStart !== null) {
          inferredEnd = nodes[j].pageStart > current.pageStart ? nodes[j].pageStart - 1 : current.pageStart;
          break;
        }
      }
      if (inferredEnd === null && maxPage !== null && maxPage >= current.pageStart) {
        inferredEnd = maxPage;
      }
      if (inferredEnd !== null) {
        current.pageEnd = Math.max(current.pageStart, inferredEnd);
      }
    }
  }
  return nodes;
}

function extractFigureLabel(caption) {
  const match = FIGURE_LABEL_RE.exec(text(caption));
  return match ? match[1].replace(/\s+/g, ' ').trim() : null;
}

function normalizeFigureKind(rawType, caption = '') {
  const lower = text(rawType).toLowerCase();
  if (lower === 'table') return 'table';
  if (lower === 'chart' || (lower === 'image' && /\b(?:chart|plot|graph)\b/i.test(caption))) return 'chart';
  if (lower === 'figure') return 'figure';
  if (lower === 'image') {
    return /^(?:fig(?:ure|\.)?|图)\s*/i.test(text(caption)) ? 'figure' : 'image';
  }
  return null;
}

function matchesRequestedFigureKind(itemKind, requestedSet) {
  if (!requestedSet || requestedSet.size === 0) return true;
  if (requestedSet.has(itemKind)) return true;
  if (itemKind === 'image' && requestedSet.has('figure')) return true;
  if (itemKind === 'figure' && requestedSet.has('image')) return true;
  return false;
}

function boundedMetadata(response, field) {
  const rows = response[field];
  const kept = [];
  const truncated = { ...response, [field]: kept, truncated: true, message: '元数据已截断；请缩小查询范围。' };
  for (const row of rows) {
    kept.push(row);
    if (estimateTokens(JSON.stringify(truncated)) > 2500) { kept.pop(); break; }
  }
  return kept.length < rows.length ? truncated : response;
}

function boundedOutlineMetadata(response, isLegacyCompatCall) {
  const sections = Array.isArray(response.sections) ? response.sections : [];
  const nodes = Array.isArray(response.nodes) ? response.nodes : [];
  const count = Math.min(sections.length, nodes.length);
  const keptSections = [];
  const keptNodes = [];
  const maxUniqueTokens = isLegacyCompatCall
    ? 2500
    : Math.min(8000, Math.max(2500, (response.limit || 40) * 100));
  const shellTokens = estimateTokens(JSON.stringify({
    ...response,
    sections: [],
    nodes: [],
    truncated: true,
    message: '目录元数据已截断；请使用 nextOffset 继续分页或用 parentNodeId/query 缩小范围。',
  }));
  let accTokens = shellTokens;
  for (let i = 0; i < count; i += 1) {
    const secCost = estimateTokens(JSON.stringify(sections[i]));
    const nodeCost = estimateTokens(JSON.stringify(nodes[i]));
    if (isLegacyCompatCall) {
      if (nodeCost > 2500 || accTokens + secCost > 2500) break;
      accTokens += secCost;
    } else {
      if (accTokens + nodeCost > maxUniqueTokens) break;
      accTokens += nodeCost;
    }
    keptSections.push(sections[i]);
    keptNodes.push(nodes[i]);
  }
  if (keptNodes.length < count) {
    const baseOffset = Number.isInteger(response.offset) ? response.offset : 0;
    return {
      ...response,
      sections: keptSections,
      nodes: keptNodes,
      hasMore: true,
      nextOffset: baseOffset + keptNodes.length,
      truncated: true,
      message: '目录元数据已截断；请使用 nextOffset 继续分页或用 parentNodeId/query 缩小范围。',
    };
  }
  return response;
}

/**
 * Per-turn, read-only toolbox.
 * deps: { ragStore, scopeMode, currentDocumentKey, allowedPaperIds, papers,
 *   registry?, seedCitations?, embedding?, signal?, excludedRagKeys?,
 *   store?, knowledgeService?, appPaths?, outlineSnapshot?, referencesSnapshot?,
 *   embedTexts?, contextWindow?, usedContextTokens?, reservedOutputTokens?,
 *   maxEvidenceTokens? }.
 *
 * appPaths databases are opened read-only, closed after each metadata read.
 * Snapshots must already contain the renderer's effective repaired/edited text.
 */
/**
 * @param {any} [deps]
 */
function createQaRetrievalToolbox(deps = {}) {
  const scopeMode = deps.scopeMode ?? 'current';
  if (!['current', 'selected', 'library'].includes(scopeMode)) throw new Error('Invalid QA scopeMode');
  const currentDocumentKey = text(deps.currentDocumentKey);
  const selected = new Set(Array.from(deps.allowedPaperIds ?? [], canonicalPaperId).filter(Boolean));
  const registry = deps.registry ?? createEvidenceRegistry(deps);
  const initialPapers = deps.papers ?? deps.scopePapers ?? [];
  const knownPapers = new Map();
  for (const paper of initialPapers) {
    const entry = registry.registerPaper(paper);
    if (entry) knownPapers.set(canonicalDocumentKey(entry.documentKey), paper);
  }
  if (currentDocumentKey && !registry.resolvePaperRef(currentDocumentKey)) {
    registry.registerPaper({ documentKey: currentDocumentKey, paperId: canonicalDocumentKey(currentDocumentKey) });
  }
  for (const id of selected) {
    if (!registry.resolvePaperRef(id)) registry.registerPaper({ paperId: id, documentKey: id });
  }
  const embeddingCache = new Map();
  const embeddingModelKey = text(deps.embeddingModelKey) || (deps.embedding?.model ? buildEmbeddingModelKey(deps.embedding) : '');
  const trusted = deps.trustedContext && typeof deps.trustedContext === 'object' ? deps.trustedContext : deps;
  const appPaths = trusted.appPaths ?? {};
  const store = trusted.store;
  const noteStore = trusted.noteStore;
  const ragStore = trusted.ragStore;
  const excludedRagKeysFn = typeof trusted.excludedRagKeys === 'function' ? trusted.excludedRagKeys : null;
  const embedTextsFn = typeof trusted.embedTexts === 'function' ? trusted.embedTexts : defaultEmbedTexts;
  const readPaperFigureFn = typeof trusted.readPaperFigure === 'function' ? trusted.readPaperFigure : null;
  const listPaperFiguresAndTablesFn = typeof trusted.listPaperFiguresAndTables === 'function'
    ? trusted.listPaperFiguresAndTables
    : null;
  const searchNotesAndAnnotationsFn = typeof trusted.searchNotesAndAnnotations === 'function'
    ? trusted.searchNotesAndAnnotations
    : null;
  const getPaperGraphNeighborsFn = typeof trusted.getPaperGraphNeighbors === 'function'
    ? trusted.getPaperGraphNeighbors
    : null;
  const includeNotesTool = deps.includeNotes !== false;
  const includeFigureTool = deps.includeFigure !== false;
  const includeGraphTool = deps.includeGraph !== false;
  const includeLongDocToolsOption = deps.includeLongDocTools;
  const turnPageCount = toPositiveIntOrNull(deps.pageCount);
  const turnIsLongDocument = deps.isLongDocument === true || (turnPageCount !== null && turnPageCount >= 50);
  const turnOutlinePreferred = deps.outlinePreferred === true || turnIsLongDocument || (turnPageCount !== null && turnPageCount >= 25);
  const supportsVision = deps.supportsVision === true;
  let attachedFigureImages = 0;
  const pendingImages = [];
  let knowledgeService = trusted.knowledgeService;
  const hasInjectedKnowledgeService = Boolean(trusted.knowledgeService);
  let ownsKnowledgeService = false;
  let closed = false;
  // RAG-09: Per-turn caches (cleared on close) for exclusion set & async MinerU JSON payloads.
  /** @type {{ stamp: string | null; set: Set<string> | null }} */
  const exclusionCache = { stamp: null, set: null };
  /** @type {Map<string, Promise<any>>} */
  const mineruDocCache = new Map();
  /** @type {Map<string, Promise<Array<Record<string, any>>>>} */
  const figureIndexCache = new Map();
  /** @type {Map<string, { isLongDocument: boolean; pageCount: number | null; docType: string | null; structureSource: string | null; structureConfidence: number | null }>} */
  const paperMetaCache = new Map();
  /** @type {Promise<string> | null} */
  let resolvedMineruCacheRootPromise = null;

  function service() {
    if (closed) return undefined;
    if (!knowledgeService && appPaths.dataDir) {
      const { PaperQuayKnowledgeService } = require('../mcp/knowledgeMcpService.cjs');
      knowledgeService = new PaperQuayKnowledgeService({ dataDir: appPaths.dataDir });
      ownsKnowledgeService = true;
    }
    return knowledgeService;
  }
  function close() {
    if (closed) return;
    closed = true;
    embeddingCache.clear();
    mineruDocCache.clear();
    figureIndexCache.clear();
    paperMetaCache.clear();
    exclusionCache.stamp = null;
    exclusionCache.set = null;
    resolvedMineruCacheRootPromise = null;
    pendingImages.length = 0;
    if (ownsKnowledgeService) {
      ownsKnowledgeService = false;
      return knowledgeService.close();
    }
  }
  function drainPendingImages() {
    if (!pendingImages.length) return [];
    return pendingImages.splice(0, pendingImages.length);
  }

  function sharedStoreDb(kind) {
    if (kind === 'library' && typeof store?.getDatabase === 'function') {
      try {
        const shared = store.getDatabase();
        if (shared && shared.isOpen !== false) return shared;
      } catch {}
    }
    if (kind === 'notes' && typeof noteStore?.getDatabase === 'function') {
      try {
        const shared = noteStore.getDatabase();
        if (shared && shared.isOpen !== false) return shared;
      } catch {}
    }
    return null;
  }

  function readDb(kind, callback, fallback) {
    // RAG-09: Reuse the shared in-process Store SQLite handle when available
    // instead of opening and closing a fresh DatabaseSync on every tool call.
    const shared = sharedStoreDb(kind);
    if (shared) {
      return callback(shared);
    }
    const filename = appPaths[`${kind}DatabasePath`] || (appPaths.dataDir
      ? path.join(appPaths.dataDir, `paperquay-${kind}.sqlite`) : '');
    if (!filename || !fs.existsSync(filename)) return fallback;
    const { DatabaseSync } = require('./nodeSqlite.cjs');
    const db = new DatabaseSync(filename, { readOnly: true, timeout: 5000 });
    try { return callback(db); } finally { db.close(); }
  }
  function hasTable(db, table) {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
  }
  function libraryVersionStamp() {
    const shared = sharedStoreDb('library');
    if (!shared) return null;
    try {
      const dv = shared.prepare('PRAGMA data_version').get()?.data_version ?? '';
      const tc = shared.prepare('SELECT total_changes() AS c').get()?.c ?? '';
      return `${dv}:${tc}`;
    } catch {
      return null;
    }
  }
  function hasLiveLibraryDb() {
    if (sharedStoreDb('library')) return true;
    const filename = appPaths.libraryDatabasePath || (appPaths.dataDir
      ? path.join(appPaths.dataDir, 'paperquay-library.sqlite') : '');
    return Boolean(filename && fs.existsSync(filename));
  }
  function hasAuthoritativeRagExclusions() {
    return Boolean(excludedRagKeysFn || typeof store?.listRagDisabledPaperIds === 'function' || hasLiveLibraryDb());
  }
  function hasAuthoritativePdfSources() {
    if (!hasLiveLibraryDb()) return false;
    return readDb('library', (db) => hasTable(db, 'paper_pdf_sources') || hasTable(db, 'attachments'), false);
  }
  function allowedKey(key) {
    const canonical = canonicalDocumentKey(key);
    return Boolean(canonical) && (scopeMode === 'library'
      || (scopeMode === 'current' && canonical === canonicalDocumentKey(currentDocumentKey))
      || (scopeMode === 'selected' && selected.has(canonical)));
  }
  async function exclusions(signal) {
    // RAG-09: Cache the exclusion set per turn when backed by the shared library store,
    // keyed on SQLite (data_version, total_changes) so any mid-turn toggle of rag_enabled
    // immediately invalidates the cache (preserving ADR-0003 permission freshness).
    const authoritative = hasAuthoritativeRagExclusions();
    const stamp = libraryVersionStamp();
    if (stamp !== null && exclusionCache.stamp === stamp && exclusionCache.set) {
      const merged = new Set(exclusionCache.set);
      if (!authoritative) {
        for (const [key, paper] of knownPapers) {
          if (paper.ragEnabled === false || paper.ragEnabled === 0) merged.add(key);
        }
      }
      return merged;
    }
    const values = excludedRagKeysFn
      ? await withSignal(() => excludedRagKeysFn(), signal)
      : store?.listRagDisabledPaperIds
        ? await withSignal(() => store.listRagDisabledPaperIds(), signal)
        : readDb('library', (db) => {
          if (!hasTable(db, 'papers')) return [];
          const columns = db.prepare('PRAGMA table_info(papers)').all();
          return columns.some((column) => column.name === 'rag_enabled')
            ? db.prepare('SELECT id FROM papers WHERE rag_enabled = 0').all().map((row) => row.id) : [];
        }, []);
    const result = new Set(Array.from(values ?? [], canonicalDocumentKey));
    if (stamp !== null) {
      exclusionCache.stamp = stamp;
      exclusionCache.set = new Set(result);
    }
    if (!authoritative) {
      for (const [key, paper] of knownPapers) {
        if (paper.ragEnabled === false || paper.ragEnabled === 0) result.add(key);
      }
    }
    return result;
  }
  const visible = (key, excluded) => {
    const allowed = allowedKey(key) && !excluded.has(canonicalDocumentKey(key));
    if (!allowed) return false;
    if (hasAuthoritativeRagExclusions()) return true;
    const paper = registry.resolvePaperRef(key);
    return paper?.ragEnabled !== false && paper?.ragEnabled !== 0;
  };
  function resolve(ref) {
    const input = text(ref) || (scopeMode === 'current' ? currentDocumentKey : '');
    if (!input) return null;
    const known = registry.resolvePaperRef(input);
    if (known) return known;
    // Unknown short handles are never interpreted as real paper IDs.
    if (/^P\d+$/.test(input)) return null;
    return { paperId: canonicalDocumentKey(input), documentKey: input };
  }
  function assertPaperAllowed(ref) {
    const paper = resolve(ref);
    if (!paper || !allowedKey(paper.documentKey)) return null;
    return paper;
  }
  function snapshot(value, paper, field) {
    const current = canonicalDocumentKey(paper.documentKey) === canonicalDocumentKey(currentDocumentKey);
    if (Array.isArray(value)) return current ? value : [];
    if (Array.isArray(value?.[field])) return current ? value[field] : [];
    const entry = value?.[paper.documentKey] ?? value?.[paper.paperId] ?? value?.[paper.paperRef];
    return Array.isArray(entry) ? entry : Array.isArray(entry?.[field]) ? entry[field] : [];
  }
  function paperExists(paper) {
    if (/^(standalone|zotero-local):/.test(paper.documentKey) || ['standalone', 'zotero-local'].includes(paper.source)) return false;
    if (typeof store?.getPaper === 'function') {
      return Boolean(store.getPaper(paper.paperId));
    }
    return readDb('library', (db) => hasTable(db, 'papers')
      && Boolean(db.prepare('SELECT id FROM papers WHERE id = ?').get(paper.paperId)), Boolean(knownPapers.get(canonicalDocumentKey(paper.documentKey))));
  }

  async function resolveMineruCacheRootAsync() {
    if (!resolvedMineruCacheRootPromise) {
      resolvedMineruCacheRootPromise = (async () => {
        if (appPaths.configPath) {
          try {
            const raw = JSON.parse(await fsp.readFile(appPaths.configPath, 'utf8'));
            const configured = text(raw?.settings?.mineruCacheDir);
            if (configured) return configured;
          } catch {}
        }
        if (text(appPaths.mineruCacheDir)) return text(appPaths.mineruCacheDir);
        if (text(appPaths.dataDir)) return path.join(appPaths.dataDir, '.mineru-cache');
        return '';
      })();
    }
    return resolvedMineruCacheRootPromise;
  }

  async function readMatchingPdfjsRepairPatchAsync(jsonPath) {
    try {
      const stat = await fsp.stat(jsonPath);
      if (!stat.isFile()) return null;
      const sourceSignature = `${path.basename(jsonPath)}:${stat.mtimeMs}:${stat.size}`;
      const patchPath = path.join(path.dirname(jsonPath), PDFJS_REPAIR_PATCH_FILENAME);
      const patchStat = await fsp.stat(patchPath);
      if (!patchStat.isFile() || patchStat.size > MAX_ASYNC_REPAIR_PATCH_BYTES) return null;
      const patch = JSON.parse(await fsp.readFile(patchPath, 'utf8'));
      return patch?.schemaVersion === PDFJS_REPAIR_PATCH_SCHEMA_VERSION
        && patch.sourceSignature === sourceSignature
        ? patch
        : null;
    } catch {
      return null;
    }
  }

  async function loadMineruParseEditsAsync(dataDir, jsonPath) {
    if (!dataDir || !jsonPath) return {};
    const { parseEditFilePath, sanitizeParseEdits } = require('./parseEditCommands.cjs');
    const cacheDir = path.dirname(jsonPath);
    const parseKeys = cacheDir && cacheDir !== jsonPath ? [cacheDir, jsonPath] : [jsonPath];
    for (const parseKey of parseKeys) {
      let editPath;
      try {
        editPath = parseEditFilePath({ dataDir }, parseKey);
      } catch {
        continue;
      }
      try {
        const editFile = JSON.parse(await fsp.readFile(editPath, 'utf8'));
        return sanitizeParseEdits(editFile?.blocks).blocks;
      } catch {
        continue;
      }
    }
    return {};
  }

  function resolvePaperTitle(paper) {
    const known = knownPapers.get(canonicalDocumentKey(paper.documentKey));
    const fromKnown = text(known?.title || paper.title);
    if (fromKnown) return fromKnown;
    if (typeof store?.getPaper === 'function') {
      const record = store.getPaper(paper.paperId);
      if (record?.title) return text(record.title);
    }
    return readDb('library', (db) => {
      if (!hasTable(db, 'papers')) return '';
      const row = db.prepare('SELECT title FROM papers WHERE id = ?').get(paper.paperId);
      return text(row?.title);
    }, '');
  }

  /**
   * RAG-09: Load normalized MinerU blocks + repair patch + parse edits asynchronously
   * via `fsp.readFile`, memoized per paper for the duration of the QA turn.
   */
  async function loadMineruDocumentAsync(paper) {
    const canonicalId = canonicalPaperId(paper.paperId || paper.documentKey);
    if (!canonicalId) return null;
    const sourceRevision = turnSources?.revisions.get(canonicalId)
      ?? knownPapers.get(canonicalId)?.sourceRevision
      ?? paper.sourceRevision
      ?? store?.getPaper?.(canonicalId)?.sourceRevision;
    const cacheKey = `${canonicalId}@${sourceRevision ?? ''}`;
    const cached = mineruDocCache.get(cacheKey);
    if (cached) return cached;

    const task = (async () => {
      const cacheRoot = await resolveMineruCacheRootAsync();
      if (!cacheRoot) return null;
      const paperTitle = resolvePaperTitle(paper);
      const candidateCaches = [];
      const seenDirectories = new Set();
      for (const item of [
        { workspaceId: `native-library:${canonicalId}`, itemKey: canonicalId, title: paperTitle, sourceRevision },
        { workspaceId: canonicalId, itemKey: canonicalId, title: paperTitle, sourceRevision },
      ]) {
        for (const cachePaths of buildMineruCachePathCandidates(cacheRoot, item)) {
          if (seenDirectories.has(cachePaths.directory)) continue;
          seenDirectories.add(cachePaths.directory);
          candidateCaches.push(cachePaths);
        }
      }

      for (const cachePaths of candidateCaches) {
        for (const jsonPath of getMineruJsonPathCandidates(cachePaths)) {
          let rawJson;
          try {
            rawJson = await fsp.readFile(jsonPath, 'utf8');
          } catch {
            continue;
          }
          let parsed;
          try {
            parsed = JSON.parse(rawJson);
          } catch {
            continue;
          }
          const blocks = flattenNormalizedMineruPages(normalizeMineruJsonPages(parsed));
          const patch = await readMatchingPdfjsRepairPatchAsync(jsonPath);
          if (patch) {
            for (const entry of blocks) {
              /** @type {any} */
              const candidate = {
                ...entry.block,
                blockId: entry.blockId,
                pageIndex: entry.pageIndex,
                blockIndex: entry.blockIndex,
              };
              const patched = applyPdfjsRepairPatchToBlocks([candidate], patch, { pageIndex: entry.pageIndex })[0];
              if (patched !== candidate) {
                entry.block.content = /** @type {Record<string, unknown>} */ (patched.content);
              }
            }
          }
          const edits = await loadMineruParseEditsAsync(appPaths.dataDir || '', jsonPath);
          return {
            cacheDir: cachePaths.directory,
            jsonPath,
            paperTitle,
            blocks,
            edits,
          };
        }
      }
      return null;
    })();

    mineruDocCache.set(cacheKey, task);
    task.catch(() => {
      if (mineruDocCache.get(cacheKey) === task) mineruDocCache.delete(cacheKey);
    });
    return task;
  }

  function extractBlockAssetPath(block) {
    const content = block?.content && typeof block.content === 'object' ? block.content : {};
    for (const candidate of [
      content.image_source?.path,
      content.img_path,
      content.image_path,
      content.path,
      block?.image_source?.path,
      block?.img_path,
      block?.image_path,
      block?.path,
    ]) {
      if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
    }
    return '';
  }

  function figureMimeType(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    if (ext === '.png') return 'image/png';
    if (ext === '.webp') return 'image/webp';
    if (ext === '.gif') return 'image/gif';
    if (ext === '.bmp') return 'image/bmp';
    if (ext === '.tif' || ext === '.tiff') return 'image/tiff';
    return 'image/jpeg';
  }

  async function readMineruOutlineAsync(paper, maxDepth) {
    const doc = await loadMineruDocumentAsync(paper);
    if (!doc) return [];
    const sections = [];
    for (const entry of doc.blocks) {
      const { block, pageIndex, blockId } = entry;
      if (!block || typeof block !== 'object') continue;
      const level = blockHeadingLevel(block);
      const isHeading = block.type === 'title' || (block.type === 'text' && level !== null);
      if (!isHeading) continue;
      const repairedHeadingText = blockHeadingText(block);
      const originalBlock = { ...block, content: getUnpatchedMineruBlockContent(block) };
      const originalHeadingText = blockHeadingText(originalBlock);
      const rawEdit = doc.edits[blockId];
      let matchedEdit = null;
      if (rawEdit) {
        const repairedHash = computeBlockFingerprintFromParts(block.type || 'title', repairedHeadingText);
        const originalHash = computeBlockFingerprintFromParts(block.type || 'title', originalHeadingText);
        if (!rawEdit.hash || rawEdit.hash === repairedHash || rawEdit.hash === originalHash) {
          matchedEdit = rawEdit;
        }
      }
      if (matchedEdit?.deleted) continue;
      const rawTitle = matchedEdit && typeof matchedEdit.text === 'string' && matchedEdit.text.trim()
        ? matchedEdit.text.trim().replace(/^#+\s*/, '')
        : repairedHeadingText;
      const title = sanitizeHeadingTextLite(rawTitle);
      if (!title) continue;
      const effectiveLevel = level ?? 1;
      if (effectiveLevel <= maxDepth) {
        sections.push({
          title,
          level: effectiveLevel,
          pageNumber: Number.isInteger(pageIndex) ? pageIndex + 1 : null,
        });
      }
    }
    return sections;
  }

  async function readMineruFigureAsync(paper, { blockId, pageNumber }) {
    const doc = await loadMineruDocumentAsync(paper);
    if (!doc) return null;
    const wantedPage = pageNumber != null ? pageNumber - 1 : null;
    let deletedCandidateCount = 0;
    /** @type {any} */
    let matchedEdit = null;
    const located = doc.blocks.find((entry) => {
      const isCandidate = blockId
        ? entry.blockId === blockId
        : (entry.pageIndex === wantedPage
          && (entry.block.type === 'image' || entry.block.type === 'chart' || entry.block.type === 'table'));
      if (!isCandidate) return false;
      const edit = resolveMatchingFigureParseEdit(entry.block, doc.edits[entry.blockId]);
      if (edit?.deleted) {
        deletedCandidateCount += 1;
        return false;
      }
      matchedEdit = edit;
      return true;
    });

    if (!located) {
      return {
        found: false,
        paperId: paper.paperId,
        blockId: blockId || null,
        pageIndex: wantedPage,
        pageNumber,
        reason: deletedCandidateCount > 0
          ? 'This MinerU block was deleted by user parse edits.'
          : 'No matching MinerU block was found in the cached content list.',
      };
    }

    const type = text(located.block.type) || 'text';
    const evidenceKind = type === 'table' ? 'table' : type === 'image' || type === 'chart' ? 'image' : 'text';
    const computedBlockId = `page-${located.pageIndex + 1}-block-${located.blockIndex + 1}`;
    const editedText = typeof matchedEdit?.text === 'string' ? matchedEdit.text.trim() : '';
    let caption = blockCaptionText(located.block);
    if (editedText) {
      if (type === 'table') {
        const firstLine = editedText.split(/\r?\n/).map((line) => line.trim()).find(Boolean) || '';
        if (firstLine && !firstLine.startsWith('|')) caption = firstLine;
      } else {
        caption = editedText;
      }
    }
    const base = {
      paperId: paper.paperId,
      paperTitle: doc.paperTitle,
      blockId: computedBlockId,
      pageIndex: located.pageIndex,
      pageNumber: located.pageIndex == null ? null : located.pageIndex + 1,
      type,
      evidenceKind,
      caption,
      found: true,
    };

    if (type === 'table') {
      const content = located.block.content && typeof located.block.content === 'object' ? located.block.content : {};
      const tableHtml = extractBlockTableHtml(located.block) || text(content.html) || text(content.table_body) || '';
      const tableText = editedText || stripHtmlText(tableHtml);
      return {
        ...base,
        imageAvailable: false,
        tableText: tableText.slice(0, 20_000),
        note: 'Table evidence is returned as structured text; no image binary is attached.',
      };
    }

    const assetPath = extractBlockAssetPath(located.block);
    if (!assetPath) {
      return { ...base, imageAvailable: false };
    }
    const resolvedAsset = resolveMineruAssetPath(doc.cacheDir, assetPath);
    if (!resolvedAsset.path) {
      return { ...base, imageAvailable: false };
    }
    try {
      const stat = await fsp.stat(resolvedAsset.path);
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_ASYNC_MINERU_IMAGE_BYTES) {
        return { ...base, imageAvailable: false, imageBytes: stat.size };
      }
      const bytes = await fsp.readFile(resolvedAsset.path);
      return {
        ...base,
        imageAvailable: true,
        mimeType: figureMimeType(resolvedAsset.path),
        imageBytes: stat.size,
        base64: bytes.toString('base64'),
      };
    } catch {
      return { ...base, imageAvailable: false };
    }
  }
  function ragKeys(paper) {
    // Preserve the real key for inverse lookup. Try both native-library aliases
    // for reads, since older indexes used bare IDs.
    return [...new Set([paper.documentKey, ...aliases(paper.documentKey)])];
  }
  function sourceSnapshot() {
    return readDb('library', (library) => {
      if (!hasTable(library, 'paper_pdf_sources') && !hasTable(library, 'attachments')) {
        return readSourceBarrier(null, null);
      }
      return readDb('rag', (rag) => readSourceBarrier(library, rag), null)
        ?? readSourceBarrier(library, null);
    }, readSourceBarrier(null, null));
  }

  // Snapshot-backed fallbacks and registered citations belong to this QA turn.
  let turnSources;
  async function guarded(operation, signal) {
    const before = sourceSnapshot();
    turnSources ??= before;
    const excluded = await exclusions(signal);
    for (const id of blockedSince(turnSources, before)) excluded.add(id);
    if (!hasAuthoritativePdfSources()) {
      for (const [id, paper] of knownPapers) {
        if (paper.sourcePaused || paper.primaryAttachmentId === null
            || paper.sourceStatus === 'ambiguous' || paper.state === 'ambiguous'
            || (paper.sourceRevision != null && before.revisions.has(id) && before.revisions.get(id) !== paper.sourceRevision)) {
          excluded.add(id);
        }
      }
    }
    let response;
    // aiCommands-style bounded recheck: exclusions accumulate across retries.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      response = await withSignal(() => operation(excluded), signal);
      const current = await exclusions(signal);
      for (const id of blockedSince(before, sourceSnapshot())) current.add(id);
      const changed = [...current].some((key) => !excluded.has(key));
      for (const key of current) excluded.add(key);
      if (!changed) break;
    }
    // Third checkpoint even on the stable path; never publish from a stale
    // permission snapshot. A final change is filtered without another fetch.
    for (const key of await exclusions(signal)) excluded.add(key);
    for (const id of blockedSince(before, sourceSnapshot())) excluded.add(id);
    if (signal?.aborted) throw abortError();
    return { response, excluded };
  }
  function excludedKeys(excluded) { return [...excluded].flatMap(aliases); }

  function evidenceResponse(rows, cap, excluded, extra = {}) {
    const evidence = [];
    let remaining = cap;
    let truncated = Boolean(extra.truncated);
    for (const row of rows) {
      if (!visible(row.documentKey, excluded) || !['mineru-markdown', 'pdf-text'].includes(row.sourceType)) continue;
      const previous = registry.listCitations().find((citation) =>
        canonicalDocumentKey(citation.documentKey) === canonicalDocumentKey(row.documentKey)
        && citation.sourceType === row.sourceType && citation.chunkId === row.chunkId);
      const base = {
        documentKey: row.documentKey, sourceType: row.sourceType, chunkId: row.chunkId,
        pageNumber: Number.isInteger(row.pageIndex) ? row.pageIndex + 1 : null,
        sectionPath: row.sectionPath ?? null, channels: row.channels ?? [],
      };
      if (previous) {
        const entry = { ...base, citationId: `S${previous.label.replace(/^[sS]/, '')}`, alreadySeen: true, snippetPreview: previous.previewText };
        const cost = estimateTokens(JSON.stringify(entry));
        if (cost > remaining) { truncated = true; break; }
        remaining -= cost;
        evidence.push(entry);
        continue;
      }
      // Include JSON metadata/escaping in the per-call budget as well as text.
      const overhead = estimateTokens(JSON.stringify({ ...base, citationId: 'S999999', alreadySeen: false, text: '' })) + 16;
      const budget = Math.min(registry.getBudget().remainingEvidenceTokens, remaining - overhead);
      if (budget <= 0) { truncated = true; break; }
      const rawText = row.text ?? '';
      let content = trimToTokens(rawText, budget);
      while (content && estimateTokens(JSON.stringify({ text: content })) > budget + 4) {
        content = trimToTokens(content, Math.max(0, estimateTokens(content) - 16));
      }
      if (!content) {
        if (rawText.length > 0) truncated = true;
        continue;
      }
      truncated ||= content.length < rawText.length;
      const registered = registry.registerEvidence({ ...row, text: content });
      if (registered.error) { truncated = true; break; }
      const entry = { ...base, citationId: registered.citationId, alreadySeen: false, text: content };
      remaining -= estimateTokens(JSON.stringify(entry));
      evidence.push(entry);
    }
    return {
      ...extra, evidence, truncated,
      ...(truncated ? { message: '结果已截断；请缩小范围、继续读页或基于已有证据作答。' } : {}),
    };
  }

  function getKnownPaperLongDocMeta(paper) {
    const canonicalId = canonicalDocumentKey(paper.documentKey);
    const cached = paperMetaCache.get(canonicalId);
    if (cached) return cached;
    const isCurrentPaper = canonicalId && canonicalId === canonicalDocumentKey(currentDocumentKey);
    const known = knownPapers.get(canonicalId);
    const knownPageCount = toPositiveIntOrNull(
      known?.pageCount ?? known?.page_count ?? paper?.pageCount ?? (isCurrentPaper ? turnPageCount : null),
    );
    const isLongDocument = Boolean(
      known?.isLongDocument === true
      || known?.is_long_document === 1
      || paper?.isLongDocument === true
      || (isCurrentPaper && turnIsLongDocument)
      || (knownPageCount !== null && knownPageCount >= 50),
    );
    const docType = text(known?.docType ?? known?.doc_type ?? paper?.docType ?? (isCurrentPaper ? deps.docType : '')) || null;
    const rawConf = isCurrentPaper ? deps.structureConfidence : known?.structureConfidence;
    const structureConfidence = Number.isFinite(Number(rawConf)) ? Number(rawConf) : null;
    return {
      isLongDocument,
      pageCount: knownPageCount,
      docType,
      structureSource: null,
      structureConfidence,
    };
  }

  function lookupRagDocumentMetaSync(paper, blocked) {
    const canonicalId = canonicalDocumentKey(paper.documentKey);
    if (!canonicalId || blocked?.has(canonicalId)) return null;
    return readDb('rag', (db) => {
      if (!hasTable(db, 'rag_documents')) return null;
      const row = db.prepare(`
        SELECT page_count AS pageCount, doc_type AS docType, is_long_document AS isLongDocument,
          structure_source AS structureSource, structure_confidence AS structureConfidence
        FROM rag_documents
        WHERE document_key IN (SELECT value FROM json_each(?))
        ORDER BY updated_at DESC
        LIMIT 1
      `).get(JSON.stringify(ragKeys(paper)));
      if (!row) return null;
      const pageCount = toPositiveIntOrNull(row.pageCount);
      const meta = {
        isLongDocument: Number(row.isLongDocument) === 1 || (pageCount !== null && pageCount >= 50),
        pageCount,
        docType: text(row.docType) || null,
        structureSource: text(row.structureSource) || null,
        structureConfidence: Number.isFinite(Number(row.structureConfidence)) ? Number(row.structureConfidence) : null,
      };
      paperMetaCache.set(canonicalId, meta);
      return meta;
    }, null);
  }

  async function resolvePaperIsLongDocument(paper, blocked, signal, { allowOutlineProbe = false } = {}) {
    const canonicalId = canonicalDocumentKey(paper.documentKey);
    const base = getKnownPaperLongDocMeta(paper);
    if (base.isLongDocument) return true;
    const fromDb = lookupRagDocumentMetaSync(paper, blocked);
    if (fromDb) return fromDb.isLongDocument;
    if (allowOutlineProbe && typeof ragStore?.getDocumentOutlineTree === 'function' && !paperMetaCache.has(canonicalId)) {
      for (const documentKey of ragKeys(paper)) {
        const tree = await withSignal(() => ragStore.getDocumentOutlineTree({
          documentKey,
          ...(deps.sourceType ? { sourceType: deps.sourceType } : {}),
          maxDepth: 1,
          offset: 0,
          limit: 1,
          excludedDocumentKeys: excludedKeys(blocked),
        }), signal);
        if (tree && (tree.document || Number(tree.totalCount) > 0 || (Array.isArray(tree.nodes) && tree.nodes.length > 0))) {
          const pageCount = toPositiveIntOrNull(tree.pageCount ?? tree.document?.pageCount ?? tree.document?.page_count);
          const isLongDocument = tree.isLongDocument === true
            || tree.document?.isLongDocument === true
            || Number(tree.document?.is_long_document) === 1
            || (pageCount !== null && pageCount >= 50);
          paperMetaCache.set(canonicalId, {
            isLongDocument,
            pageCount,
            docType: text(tree.docType ?? tree.document?.docType ?? tree.document?.doc_type) || null,
            structureSource: text(tree.structureSource ?? tree.document?.structureSource) || null,
            structureConfidence: Number.isFinite(Number(tree.structureConfidence)) ? Number(tree.structureConfidence) : null,
          });
          return isLongDocument;
        }
      }
    }
    return false;
  }

  async function search(args, signal) {
    const query = cleanQuery(args.query);
    if (!query || query.length > 2000) return invalid('query 必须为 1..2000 字符。');
    if (args.mode !== undefined && !['hybrid', 'keyword'].includes(args.mode)) return invalid('mode 必须为 hybrid 或 keyword。');
    if (args.paperRefs !== undefined && (!Array.isArray(args.paperRefs) || !args.paperRefs.length)) return invalid('paperRefs 必须为非空数组。');
    const hasPageStart = args.pageStart !== undefined && args.pageStart !== null;
    const hasPageEnd = args.pageEnd !== undefined && args.pageEnd !== null;
    if (hasPageStart && (!Number.isInteger(args.pageStart) || args.pageStart < 1)) {
      return invalid('pageStart 必须为正整数。');
    }
    if (hasPageEnd && (!Number.isInteger(args.pageEnd) || args.pageEnd < 1)) {
      return invalid('pageEnd 必须为正整数。');
    }
    if (hasPageStart && hasPageEnd && args.pageEnd < args.pageStart) {
      return invalid('pageEnd 不能小于 pageStart。');
    }
    const zeroBasedPageStart = hasPageStart ? args.pageStart - 1 : undefined;
    const zeroBasedPageEnd = hasPageEnd ? args.pageEnd - 1 : undefined;
    const nodeId = text(args.nodeId);
    const sectionPathPrefix = text(args.sectionPathPrefix);
    const targets = args.paperRefs?.map(resolve);
    if (targets?.some((paper) => !paper || !allowedKey(paper.documentKey))) return scopeDenied();
    const limit = integer(args.limit, 5, 1, 10);
    const mode = args.mode === 'keyword' || !text(deps.embedding?.model) ? 'keyword' : 'hybrid';
    const { response, excluded } = await guarded(async (blocked) => {
      if (targets?.some((paper) => !visible(paper.documentKey, blocked))) return scopeDenied();
      const keys = targets ? targets.flatMap(ragKeys)
        : scopeMode === 'current' ? aliases(currentDocumentKey)
          : scopeMode === 'selected' ? [...selected].flatMap(aliases) : null;
      if (keys && !keys.some((key) => visible(key, blocked))) return [];
      let queryEmbedding;
      if (mode === 'hybrid') {
        if (!embeddingCache.has(query)) {
          const promise = withSignal(() => embedTextsFn([query], { ...deps.embedding, signal }), signal)
            .then((vectors) => vectors[0]);
          embeddingCache.set(query, promise);
          promise.catch(() => { if (embeddingCache.get(query) === promise) embeddingCache.delete(query); });
        }
        queryEmbedding = await withSignal(() => embeddingCache.get(query), signal);
      }
      if (signal?.aborted) throw abortError();
      const request = {
        queryText: query, topK: limit, ...(keys ? { documentKeys: keys } : {}),
        excludedDocumentKeys: excludedKeys(blocked),
        ...(embeddingModelKey ? { embeddingModelKey } : {}),
        ...(deps.sourceType ? { sourceType: deps.sourceType } : {}),
        ...(deps.sourceSignature ? { sourceSignature: deps.sourceSignature } : {}),
        ...(zeroBasedPageStart !== undefined ? { pageStart: zeroBasedPageStart } : {}),
        ...(zeroBasedPageEnd !== undefined ? { pageEnd: zeroBasedPageEnd } : {}),
        ...(nodeId ? { nodeId } : {}),
        ...(sectionPathPrefix ? { sectionPathPrefix } : {}),
      };
      return mode === 'keyword'
        ? ragStore.retrieveKeywordChunks(request)
        : ragStore.retrieveDocumentChunks({ ...request, queryEmbedding });
    }, signal);
    if (response?.error) return response;
    const rows = Array.isArray(response) ? response : response?.results ?? [];
    const targetKeys = targets && new Set(targets.map((paper) => canonicalDocumentKey(paper.documentKey)));
    const scopedRows = rows.filter((row) => !targetKeys || targetKeys.has(canonicalDocumentKey(row.documentKey)));
    // RAG-02: Run cross-source page deduplication BEFORE slicing to limit and drop
    // twin pdf-text rows when mineru-markdown already covers the same (paper, page)
    // so adaptive QA never allocates duplicate [S1]/[S2] handles for identical pages.
    const mineruPages = new Set();
    for (const row of scopedRows) {
      if (row?.sourceType === 'mineru-markdown' && Number.isInteger(row?.pageIndex)) {
        mineruPages.add(`${canonicalDocumentKey(row.documentKey)}::${row.pageIndex}`);
      }
    }
    const withoutTwins = scopedRows.filter((row) => {
      if (row?.sourceType !== 'pdf-text' || !Number.isInteger(row?.pageIndex)) return true;
      const hasExact = Array.isArray(row?.channels) && row.channels.includes('exact');
      if (hasExact) return true;
      return !mineruPages.has(`${canonicalDocumentKey(row.documentKey)}::${row.pageIndex}`);
    });
    const dedupedRows = dedupeCrossSourceByPage(withoutTwins, limit);
    return evidenceResponse(dedupedRows, 2400, excluded, { retrievalMode: mode });
  }

  async function readPages(args, paper, blocked, signal) {
    const pageStart = args.pageStart;
    const requestedEnd = args.pageEnd ?? pageStart;
    if (!Number.isInteger(pageStart) || pageStart < 1 || !Number.isInteger(requestedEnd) || requestedEnd < pageStart) {
      return invalid('pageStart/pageEnd 必须为正整数，且 pageEnd >= pageStart。');
    }
    const sourceType = args.sourceType ?? 'auto';
    if (!['auto', 'mineru-markdown', 'pdf-text'].includes(sourceType)) return invalid('无效的 sourceType。');
    const isLongDoc = await resolvePaperIsLongDocument(paper, blocked, signal, {
      allowOutlineProbe: requestedEnd > pageStart + 2,
    });
    const maxSpanPages = isLongDoc ? 5 : 3;
    const tokenCap = isLongDoc ? 4000 : 2700;
    const pageEnd = Math.min(requestedEnd, pageStart + maxSpanPages - 1);
    const slices = [];
    for (const documentKey of ragKeys(paper)) {
      let cursor = pageStart;
      while (cursor <= pageEnd) {
        const currentCursor = cursor;
        const result = await withSignal(() => ragStore.readDocumentPages({
          documentKey,
          pageStart: currentCursor,
          pageEnd,
          ...(isLongDoc ? { maxPages: maxSpanPages } : {}),
          sourceType,
          excludedDocumentKeys: excludedKeys(blocked),
        }), signal);
        slices.push(...(result?.slices ?? []));
        // Legacy readDocumentPages clamps each call to 3 pages; advance cursor when
        // long-doc span is 4–5 pages and the underlying store returned an earlier pageEnd.
        if (isLongDoc && Number.isInteger(result?.pageEnd) && result.pageEnd >= currentCursor && result.pageEnd < pageEnd) {
          cursor = result.pageEnd + 1;
        } else {
          break;
        }
      }
    }
    // The two native-library aliases may have independent old/new indexes.
    // Select one identity/source per page before allocating citation handles.
    const mineruPages = new Set(slices.filter((slice) => slice.sourceType === 'mineru-markdown').map((slice) => slice.pageIndex));
    const seen = new Set();
    const preferred = slices.filter((slice) => {
      if (sourceType !== 'auto' && slice.sourceType !== sourceType) return false;
      if (sourceType === 'auto' && slice.sourceType === 'pdf-text' && mineruPages.has(slice.pageIndex)) return false;
      const key = `${slice.sourceType}::${slice.chunkId}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).sort((a, b) => a.pageIndex - b.pageIndex || (a.chunkIndex ?? 0) - (b.chunkIndex ?? 0));
    return { slices: preferred, pageStart, pageEnd, truncated: requestedEnd > pageEnd, tokenCap, isLongDocument: isLongDoc };
  }

  async function collectFallbackOutlineNodes(paper, blocked, signal) {
    let rawSections = [];
    let structureSource = 'none';
    let structureConfidence = 0;

    if (paperExists(paper)) {
      if (hasInjectedKnowledgeService && typeof trusted.knowledgeService.getPaperOutline === 'function') {
        const result = await withSignal(() => trusted.knowledgeService.getPaperOutline({ paperId: paper.paperId, maxDepth: 6 }), signal);
        rawSections = result?.sections ?? [];
        if (rawSections.length) {
          structureSource = text(result?.source) || 'mineru_headings';
          structureConfidence = 0.78;
        }
      } else if (appPaths.dataDir || appPaths.mineruCacheDir) {
        // RAG-09: Read MinerU JSON asynchronously via fsp.readFile instead of sync MCP readFileSync.
        rawSections = await withSignal(() => readMineruOutlineAsync(paper, 6), signal);
        if (rawSections.length) {
          structureSource = 'mineru_headings';
          structureConfidence = 0.78;
        }
      } else if (service()?.getPaperOutline) {
        const result = await withSignal(() => service().getPaperOutline({ paperId: paper.paperId, maxDepth: 6 }), signal);
        rawSections = result?.sections ?? [];
        if (rawSections.length) {
          structureSource = text(result?.source) || 'mineru_headings';
          structureConfidence = 0.78;
        }
      }
    }
    if (!rawSections.length) {
      rawSections = snapshot(deps.outlineSnapshot, paper, 'sections');
      if (rawSections.length) {
        structureSource = 'outline_snapshot';
        structureConfidence = 0.75;
      }
    }
    if (!rawSections.length && !blocked?.has(canonicalDocumentKey(paper.documentKey))) {
      rawSections = readDb('rag', (db) => {
        if (!hasTable(db, 'rag_chunks')) return [];
        const indexCols = new Set(db.prepare('PRAGMA table_info(rag_indexes)').all().map((col) => col.name));
        const chunkCols = new Set(db.prepare('PRAGMA table_info(rag_chunks)').all().map((col) => col.name));
        const readyClause = indexCols.has('lexical_ready_at')
          ? "(i.status = 'ready' OR i.lexical_ready_at IS NOT NULL)"
          : "i.status = 'ready'";
        const selectSectionId = chunkCols.has('section_id') ? 'MIN(c.section_id) AS sectionId,' : '';
        const rows = db.prepare(`
          SELECT c.section_path AS sectionPath,
            ${selectSectionId}
            MIN(c.page_index) AS pageIndex,
            MAX(c.page_index) AS maxPageIndex,
            MIN(c.chunk_index) AS firstChunk,
            COUNT(*) AS chunkCount,
            SUM(length(c.text)) AS totalChars
          FROM rag_chunks c JOIN rag_indexes i ON i.document_key = c.document_key AND i.source_type = c.source_type
          WHERE c.document_key IN (SELECT value FROM json_each(?)) AND ${readyClause}
            AND c.source_type IN ('mineru-markdown', 'pdf-text') AND c.section_path IS NOT NULL
          GROUP BY c.section_path ORDER BY firstChunk LIMIT 2000
        `).all(JSON.stringify(ragKeys(paper)));
        return rows.map((row) => {
          let parts;
          try { parts = JSON.parse(row.sectionPath); } catch { parts = row.sectionPath.split('>').map(text).filter(Boolean); }
          if (!Array.isArray(parts)) parts = [row.sectionPath];
          const minPage = row.pageIndex == null ? null : Number(row.pageIndex) + 1;
          const maxPage = row.maxPageIndex == null ? minPage : Number(row.maxPageIndex) + 1;
          return {
            ...(text(row.sectionId) ? { sectionId: text(row.sectionId) } : {}),
            title: parts.at(-1),
            level: parts.length,
            pageNumber: minPage,
            pageStart: minPage,
            pageEnd: maxPage,
            chunkCount: Number(row.chunkCount) || 0,
            tokenEstimate: Math.ceil((Number(row.totalChars) || 0) / 3),
          };
        });
      }, []);
      if (rawSections.length) {
        structureSource = 'rag_chunks';
        structureConfidence = 0.55;
      }
    }

    const baseMeta = getKnownPaperLongDocMeta(paper);
    const dbMeta = lookupRagDocumentMetaSync(paper, blocked);
    const fallbackPageCount = dbMeta?.pageCount ?? baseMeta.pageCount;
    return {
      nodes: synthesizeOutlineNodes(rawSections, fallbackPageCount),
      structureSource: dbMeta?.structureSource ?? structureSource,
      structureConfidence: dbMeta?.structureConfidence ?? baseMeta.structureConfidence ?? structureConfidence,
      isLongDocument: dbMeta?.isLongDocument ?? baseMeta.isLongDocument,
    };
  }

  async function outline(args, paper, blocked, signal) {
    const parentNodeId = text(args.parentNodeId);
    const query = text(args.query);
    if (args.offset !== undefined && (!Number.isInteger(args.offset) || args.offset < 0)) {
      return invalid('offset 必须为非负整数。');
    }
    if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1)) {
      return invalid('limit 必须为正整数。');
    }
    const offset = integer(args.offset, 0, 0, 1_000_000);
    const hasExplicitMaxDepth = args.maxDepth !== undefined && args.maxDepth !== null;
    const hasR4Args = args.offset !== undefined || args.limit !== undefined || Boolean(parentNodeId) || Boolean(query);
    const isCurrentDoc = canonicalDocumentKey(paper.documentKey) === canonicalDocumentKey(currentDocumentKey);
    const knownMeta = lookupRagDocumentMetaSync(paper, blocked) ?? getKnownPaperLongDocMeta(paper);

    // 1. Primary path: ragStore.getDocumentOutlineTree (Release 4 Wave 4-A contract).
    if (typeof ragStore?.getDocumentOutlineTree === 'function' && !blocked?.has(canonicalDocumentKey(paper.documentKey))) {
      const requestedLimit = integer(args.limit, 40, 1, 100);
      const initialMaxDepth = hasExplicitMaxDepth
        ? integer(args.maxDepth, 3, 1, 6)
        : (parentNodeId ? undefined : (knownMeta.isLongDocument ? 2 : undefined));
      for (const documentKey of ragKeys(paper)) {
        let tree = await withSignal(() => ragStore.getDocumentOutlineTree({
          documentKey,
          ...(deps.sourceType ? { sourceType: deps.sourceType } : {}),
          ...(initialMaxDepth !== undefined ? { maxDepth: initialMaxDepth } : {}),
          ...(parentNodeId ? { parentNodeId } : {}),
          offset,
          limit: requestedLimit,
          ...(query ? { query } : {}),
          excludedDocumentKeys: excludedKeys(blocked),
        }), signal);
        if (!tree || (!tree.document && !Number(tree.totalCount) && !(Array.isArray(tree.nodes) && tree.nodes.length > 0))) {
          continue;
        }
        const treePageCount = toPositiveIntOrNull(tree.pageCount ?? tree.document?.pageCount ?? tree.document?.page_count);
        const isLongDoc = tree.isLongDocument === true
          || tree.document?.isLongDocument === true
          || Number(tree.document?.is_long_document) === 1
          || knownMeta.isLongDocument
          || (treePageCount !== null && treePageCount >= 50);
        const isOutlinePreferred = isLongDoc
          || tree.outlinePreferred === true
          || tree.document?.outlinePreferred === true
          || Number(tree.document?.outline_preferred) === 1
          || (treePageCount !== null && treePageCount >= 25)
          || (isCurrentDoc && turnOutlinePreferred);
        const isLegacyCompatCall = !hasR4Args && !isLongDoc && !isOutlinePreferred;

        // Enforce default maxDepth=2 on long documents when caller omitted maxDepth and parentNodeId.
        if (!hasExplicitMaxDepth && !parentNodeId && isLongDoc
          && Array.isArray(tree.nodes) && tree.nodes.some((n) => integer(n?.depth ?? n?.level, 1, 1, 6) > 2)) {
          const depthLimited = await withSignal(() => ragStore.getDocumentOutlineTree({
            documentKey,
            ...(deps.sourceType ? { sourceType: deps.sourceType } : {}),
            maxDepth: 2,
            offset,
            limit: requestedLimit,
            ...(query ? { query } : {}),
            excludedDocumentKeys: excludedKeys(blocked),
          }), signal);
          if (depthLimited && Array.isArray(depthLimited.nodes)) {
            tree = depthLimited;
          }
        }

        const canonicalId = canonicalDocumentKey(paper.documentKey);
        const structureSource = text(tree.structureSource ?? tree.document?.structureSource ?? tree.document?.structure_source) || 'rag_nodes';
        const rawConfidence = tree.structureConfidence ?? tree.document?.structureConfidence ?? tree.document?.structure_confidence;
        const structureConfidence = Number.isFinite(Number(rawConfidence)) ? Number(rawConfidence) : null;
        paperMetaCache.set(canonicalId, {
          isLongDocument: isLongDoc,
          pageCount: treePageCount,
          docType: text(tree.docType ?? tree.document?.docType ?? tree.document?.doc_type) || knownMeta.docType,
          structureSource,
          structureConfidence,
        });

        // On legacy short-paper calls without a PDF native outline, defer non-library documents
        // (and synthetic-only short docs) to collectFallbackOutlineNodes so effective snapshots
        // and `rag_chunks.section_path` preserve exact pre-R4 section shape.
        if (isLegacyCompatCall && ((!paperExists(paper) && structureSource !== 'pdf_outline') || structureSource === 'synthetic')) {
          break;
        }

        const rawNodes = Array.isArray(tree.nodes) ? tree.nodes : [];
        const treeUsesZeroBased = rawNodes.some((n) => (
          n && typeof n === 'object' && (
            n.pageStart === 0
            || toNonNegativeIntOrNull(n.page_start) !== null
            || (toNonNegativeIntOrNull(n.pageStart) !== null
              && toPositiveIntOrNull(n.pageNumber) === toNonNegativeIntOrNull(n.pageStart) + 1)
          )
        ));
        const normalizedNodes = rawNodes.map((node, idx) => normalizeOutlineNode(
          node,
          offset + idx,
          null,
          { zeroBased: treeUsesZeroBased },
        ));
        const totalCount = Number.isInteger(tree.totalCount) && tree.totalCount >= normalizedNodes.length
          ? tree.totalCount
          : offset + normalizedNodes.length;
        const hasMore = typeof tree.hasMore === 'boolean'
          ? tree.hasMore
          : offset + normalizedNodes.length < totalCount;
        const nextOffset = hasMore
          ? (Number.isInteger(tree.nextOffset) ? tree.nextOffset : offset + normalizedNodes.length)
          : null;
        const sections = isLegacyCompatCall
          ? normalizedNodes.map((node) => ({ title: node.title, level: node.level, pageNumber: node.pageNumber }))
          : normalizedNodes;
        return {
          sections,
          nodes: normalizedNodes,
          totalCount,
          offset,
          limit: requestedLimit,
          hasMore,
          nextOffset,
          truncated: hasMore,
          structureSource,
          structureConfidence,
          isLongDocument: isLongDoc,
          _isLegacyCompatCall: isLegacyCompatCall,
        };
      }
    }

    // 2. Fallback path: async MinerU outline / outlineSnapshot / rag_chunks.
    const fallback = await collectFallbackOutlineNodes(paper, blocked, signal);
    const isLongDoc = fallback.isLongDocument;
    const isLegacyCompatCall = !hasR4Args && !isLongDoc && !(isCurrentDoc && turnOutlinePreferred);
    const defaultMaxDepth = isLongDoc ? 2 : 3;
    const maxDepth = integer(args.maxDepth, defaultMaxDepth, 1, 6);
    const defaultLimit = isLegacyCompatCall ? 80 : 40;
    const limit = integer(args.limit, defaultLimit, 1, 100);
    const queryLower = query.toLowerCase();

    const filtered = fallback.nodes.filter((node) => {
      if (parentNodeId) {
        if (node.parentNodeId !== parentNodeId) return false;
        if (hasExplicitMaxDepth && node.depth > maxDepth) return false;
      } else if (node.depth > maxDepth) {
        return false;
      }
      if (queryLower) {
        const haystack = `${node.title} ${node.summaryPreview ?? ''}`.toLowerCase();
        if (!haystack.includes(queryLower)) return false;
      }
      return true;
    });

    const totalCount = filtered.length;
    const pageNodes = filtered.slice(offset, offset + limit);
    const hasMore = offset + pageNodes.length < totalCount;
    const nextOffset = hasMore ? offset + pageNodes.length : null;
    const sections = isLegacyCompatCall
      ? pageNodes.map((node) => ({ title: node.title, level: node.level, pageNumber: node.pageNumber }))
      : pageNodes;

    return {
      sections,
      nodes: pageNodes,
      totalCount,
      offset,
      limit,
      hasMore,
      nextOffset,
      truncated: hasMore,
      structureSource: fallback.structureSource,
      structureConfidence: fallback.structureConfidence,
      isLongDocument: isLongDoc,
      _isLegacyCompatCall: isLegacyCompatCall,
    };
  }

  async function readSection(args, paper, blocked, signal) {
    const nodeId = text(args.nodeId);
    if (!nodeId) return invalid('read_section 必须提供有效的 nodeId。');
    if (args.offsetChunks !== undefined && (!Number.isInteger(args.offsetChunks) || args.offsetChunks < 0)) {
      return invalid('offsetChunks 必须为非负整数。');
    }
    const offsetChunks = integer(args.offsetChunks, 0, 0, 1_000_000);
    const maxTokens = integer(args.maxTokens, 3600, 500, 8000);

    // 1. Primary path: ragStore.readDocumentSection (Release 4 Wave 4-A contract).
    if (typeof ragStore?.readDocumentSection === 'function') {
      for (const documentKey of ragKeys(paper)) {
        const result = await withSignal(() => ragStore.readDocumentSection({
          documentKey,
          ...(deps.sourceType ? { sourceType: deps.sourceType } : {}),
          nodeId,
          offsetChunks,
          maxTokens,
          excludedDocumentKeys: excludedKeys(blocked),
        }), signal);
        if (result && (result.node || (Array.isArray(result.chunks) && result.chunks.length > 0))) {
          const chunks = (Array.isArray(result.chunks) ? result.chunks : []).map((row) => ({
            ...row,
            documentKey: row.documentKey ?? documentKey,
            sourceType: row.sourceType ?? deps.sourceType ?? 'mineru-markdown',
          }));
          return {
            found: true,
            node: result.node ? normalizeOutlineNode(result.node, 0) : null,
            chunks,
            totalChunks: Number.isInteger(result.totalChunks) ? result.totalChunks : offsetChunks + chunks.length,
            offsetChunks: Number.isInteger(result.offsetChunks) ? result.offsetChunks : offsetChunks,
            nextOffsetChunks: Number.isInteger(result.nextOffsetChunks) ? result.nextOffsetChunks : null,
            hasMore: Boolean(result.hasMore),
            truncated: Boolean(result.truncated),
            maxTokens,
          };
        }
      }
    }

    // 2. Fallback path: read matching rag_chunks via SQLite (rag_nodes / section_id / synthesized outline page range)
    // or via ragStore.readDocumentPages for snapshot-only unit tests.
    let targetNode = null;
    let allMatchingChunks = [];

    if (!blocked?.has(canonicalDocumentKey(paper.documentKey))) {
      const fromDb = readDb('rag', (db) => {
        if (!hasTable(db, 'rag_chunks')) return null;
        const indexCols = new Set(db.prepare('PRAGMA table_info(rag_indexes)').all().map((col) => col.name));
        const chunkCols = new Set(db.prepare('PRAGMA table_info(rag_chunks)').all().map((col) => col.name));
        const readyClause = indexCols.has('lexical_ready_at')
          ? "(i.status = 'ready' OR i.lexical_ready_at IS NOT NULL)"
          : "i.status = 'ready'";
        const keysJson = JSON.stringify(ragKeys(paper));

        let dbNode = null;
        if (hasTable(db, 'rag_nodes')) {
          dbNode = db.prepare(`
            SELECT * FROM rag_nodes
            WHERE document_key IN (SELECT value FROM json_each(?)) AND node_id = ?
            LIMIT 1
          `).get(keysJson, nodeId);
        }

        const selectCols = `
          c.document_key AS documentKey, c.source_type AS sourceType,
          c.chunk_id AS chunkId, c.chunk_index AS chunkIndex,
          c.page_index AS pageIndex, c.block_id AS blockId,
          c.text, ${chunkCols.has('section_path') ? 'c.section_path' : 'NULL'} AS sectionPath
        `;

        let rows = [];
        if (dbNode && chunkCols.has('node_id')) {
          rows = db.prepare(`
            SELECT ${selectCols}
            FROM rag_chunks c JOIN rag_indexes i ON i.document_key = c.document_key AND i.source_type = c.source_type
            WHERE c.document_key IN (SELECT value FROM json_each(?)) AND ${readyClause}
              AND c.source_type IN ('mineru-markdown', 'pdf-text')
              AND c.node_id = ?
            ORDER BY c.page_index, c.chunk_index, c.chunk_id
          `).all(keysJson, nodeId);
        }
        if (!rows.length && dbNode && Number.isInteger(dbNode.chunk_start) && Number.isInteger(dbNode.chunk_end)) {
          rows = db.prepare(`
            SELECT ${selectCols}
            FROM rag_chunks c JOIN rag_indexes i ON i.document_key = c.document_key AND i.source_type = c.source_type
            WHERE c.document_key IN (SELECT value FROM json_each(?)) AND ${readyClause}
              AND c.source_type IN ('mineru-markdown', 'pdf-text')
              AND c.chunk_index BETWEEN ? AND ?
            ORDER BY c.page_index, c.chunk_index, c.chunk_id
          `).all(keysJson, dbNode.chunk_start, dbNode.chunk_end);
        }
        if (!rows.length && chunkCols.has('section_id')) {
          rows = db.prepare(`
            SELECT ${selectCols}
            FROM rag_chunks c JOIN rag_indexes i ON i.document_key = c.document_key AND i.source_type = c.source_type
            WHERE c.document_key IN (SELECT value FROM json_each(?)) AND ${readyClause}
              AND c.source_type IN ('mineru-markdown', 'pdf-text')
              AND c.section_id = ?
            ORDER BY c.page_index, c.chunk_index, c.chunk_id
          `).all(keysJson, nodeId);
        }
        if (!rows.length && dbNode && Number.isInteger(dbNode.page_start) && Number.isInteger(dbNode.page_end)) {
          rows = db.prepare(`
            SELECT ${selectCols}
            FROM rag_chunks c JOIN rag_indexes i ON i.document_key = c.document_key AND i.source_type = c.source_type
            WHERE c.document_key IN (SELECT value FROM json_each(?)) AND ${readyClause}
              AND c.source_type IN ('mineru-markdown', 'pdf-text')
              AND c.page_index BETWEEN ? AND ?
            ORDER BY c.page_index, c.chunk_index, c.chunk_id
          `).all(keysJson, Math.max(0, dbNode.page_start), Math.max(0, dbNode.page_end));
        }

        return {
          node: dbNode ? normalizeOutlineNode(dbNode, 0) : null,
          rows: rows.map((row) => {
            let sectionPath = row.sectionPath;
            if (typeof sectionPath === 'string' && sectionPath.startsWith('[')) {
              try { sectionPath = JSON.parse(sectionPath); } catch {}
            }
            return { ...row, sectionPath };
          }),
        };
      }, null);

      if (fromDb) {
        targetNode = fromDb.node;
        allMatchingChunks = fromDb.rows ?? [];
      }
    }

    if (!allMatchingChunks.length) {
      const fallbackOutline = await collectFallbackOutlineNodes(paper, blocked, signal);
      const matched = fallbackOutline.nodes.find((n) => n.nodeId === nodeId) ?? null;
      if (matched) {
        targetNode = matched;
        if (matched.pageStart !== null && typeof ragStore?.readDocumentPages === 'function') {
          const endPage = Math.min((matched.pageEnd ?? matched.pageStart), matched.pageStart + 19);
          for (const documentKey of ragKeys(paper)) {
            let cursor = matched.pageStart;
            while (cursor <= endPage) {
              const stepEnd = Math.min(endPage, cursor + 2);
              const pageRes = await withSignal(() => ragStore.readDocumentPages({
                documentKey,
                pageStart: cursor,
                pageEnd: stepEnd,
                sourceType: 'auto',
                excludedDocumentKeys: excludedKeys(blocked),
              }), signal);
              allMatchingChunks.push(...(pageRes?.slices ?? []));
              cursor = stepEnd + 1;
            }
          }
        }
      }
    }

    if (!targetNode && !allMatchingChunks.length) {
      return {
        found: false,
        node: null,
        chunks: [],
        totalChunks: 0,
        offsetChunks,
        nextOffsetChunks: null,
        hasMore: false,
        truncated: false,
        maxTokens,
      };
    }

    // Deduplicate cross-source MinerU vs pdf-text per page before paginating.
    const mineruPages = new Set(allMatchingChunks.filter((c) => c.sourceType === 'mineru-markdown').map((c) => c.pageIndex));
    const seenChunkKeys = new Set();
    const deduped = allMatchingChunks.filter((c) => {
      if (c.sourceType === 'pdf-text' && mineruPages.has(c.pageIndex)) return false;
      const key = `${c.sourceType}::${c.chunkId}`;
      if (seenChunkKeys.has(key)) return false;
      seenChunkKeys.add(key);
      return true;
    }).sort((a, b) => (a.pageIndex ?? 0) - (b.pageIndex ?? 0) || (a.chunkIndex ?? 0) - (b.chunkIndex ?? 0));

    const totalChunks = deduped.length;
    const sliced = [];
    let used = 0;
    for (let i = offsetChunks; i < totalChunks; i += 1) {
      const row = deduped[i];
      const cost = estimateTokens(String(row.text ?? '')) + 32;
      if (sliced.length > 0 && used + cost > maxTokens) break;
      sliced.push(row);
      used += cost;
    }
    const hasMore = offsetChunks + sliced.length < totalChunks;
    return {
      found: true,
      node: targetNode,
      chunks: sliced,
      totalChunks,
      offsetChunks,
      nextOffsetChunks: hasMore ? offsetChunks + sliced.length : null,
      hasMore,
      truncated: hasMore,
      maxTokens,
    };
  }

  async function loadPaperFiguresIndexAsync(paper, signal) {
    const canonicalId = canonicalDocumentKey(paper.documentKey);
    const cached = figureIndexCache.get(canonicalId);
    if (cached) return cached;

    const task = (async () => {
      /** @type {Array<Record<string, any>>} */
      const items = [];
      const pushNormalized = (raw, fallbackIdx) => {
        if (!raw || typeof raw !== 'object') return;
        const caption = text(raw.caption);
        const kind = normalizeFigureKind(raw.kind ?? raw.type ?? raw.evidenceKind, caption);
        if (!kind) return;
        const pageNumber = toPositiveIntOrNull(
          raw.pageNumber ?? (Number.isInteger(raw.pageIndex) && raw.pageIndex >= 0 ? raw.pageIndex + 1 : null),
        );
        const blockId = text(raw.blockId) || (pageNumber ? `page-${pageNumber}-block-${fallbackIdx + 1}` : `figure-${fallbackIdx + 1}`);
        const label = text(raw.label) || extractFigureLabel(caption);
        const previewText = text(raw.previewText ?? raw.tableText);
        items.push({
          blockId,
          pageNumber,
          kind,
          caption: caption || '',
          label: label || null,
          ...(previewText ? { _searchText: previewText } : {}),
        });
      };

      // 1. figureSnapshot (array or object)
      const snapItems = snapshot(deps.figureSnapshot, paper, 'figures');
      if (snapItems.length > 0) {
        snapItems.forEach((item, idx) => pushNormalized(item, idx));
        return items;
      }
      const snapObj = snapshotObject(deps.figureSnapshot, paper);
      if (snapObj && (snapObj.blockId || snapObj.caption || snapObj.type)) {
        pushNormalized(snapObj, 0);
        return items;
      }

      // 2. mineruSnapshot (pre-loaded normalized pages/blocks)
      const mineruSnap = snapshot(deps.mineruSnapshot, paper, 'blocks');
      if (mineruSnap.length > 0) {
        const blocks = mineruSnap[0]?.block
          ? mineruSnap
          : flattenNormalizedMineruPages(normalizeMineruJsonPages(mineruSnap));
        for (let i = 0; i < blocks.length; i += 1) {
          const entry = blocks[i];
          const block = entry.block ?? entry;
          const caption = blockCaptionText(block) || text(block?.caption);
          const kind = normalizeFigureKind(block?.type ?? block?.kind, caption);
          if (!kind) continue;
          const pageIndex = Number.isInteger(entry.pageIndex) ? entry.pageIndex : block?.pageIndex;
          const pageNumber = Number.isInteger(pageIndex) && pageIndex >= 0 ? pageIndex + 1 : toPositiveIntOrNull(block?.pageNumber);
          const blockId = text(entry.blockId ?? block?.blockId) || `page-${pageNumber ?? 1}-block-${(entry.blockIndex ?? i) + 1}`;
          const tableHtml = kind === 'table' ? extractBlockTableHtml(block) : '';
          pushNormalized({
            blockId,
            pageNumber,
            kind,
            caption,
            previewText: tableHtml ? stripHtmlText(tableHtml).slice(0, 400) : '',
          }, i);
        }
        return items;
      }

      // 3. Optional injected async listPaperFiguresAndTables hook / knowledgeService
      if (listPaperFiguresAndTablesFn) {
        const res = await withSignal(() => listPaperFiguresAndTablesFn({
          paperId: paper.paperId,
          documentKey: paper.documentKey,
        }), signal);
        const rawList = Array.isArray(res) ? res : (Array.isArray(res?.items) ? res.items : []);
        rawList.forEach((item, idx) => pushNormalized(item, idx));
        return items;
      }
      if (paperExists(paper) && hasInjectedKnowledgeService && typeof trusted.knowledgeService.listPaperFiguresAndTables === 'function') {
        const res = await withSignal(() => trusted.knowledgeService.listPaperFiguresAndTables({
          paperId: paper.paperId,
          limit: 200,
          offset: 0,
        }), signal);
        const rawList = Array.isArray(res?.items) ? res.items : [];
        rawList.forEach((item, idx) => pushNormalized(item, idx));
        return items;
      }

      // 4. Async MinerU JSON reader via fsp.readFile (NEVER sync readFileSync).
      if (paperExists(paper) && (appPaths.dataDir || appPaths.mineruCacheDir)) {
        const doc = await withSignal(() => loadMineruDocumentAsync(paper), signal);
        if (doc) {
          for (let i = 0; i < doc.blocks.length; i += 1) {
            const { block, pageIndex, blockId } = doc.blocks[i];
            if (!block || typeof block !== 'object') continue;
            const edit = resolveMatchingFigureParseEdit(block, doc.edits[blockId]);
            if (edit?.deleted) continue;
            const editedText = typeof edit?.text === 'string' ? edit.text.trim() : '';
            let caption = blockCaptionText(block);
            if (editedText) {
              if (block.type === 'table') {
                const firstLine = editedText.split(/\r?\n/).map((line) => line.trim()).find(Boolean) || '';
                if (firstLine && !firstLine.startsWith('|')) caption = firstLine;
              } else {
                caption = editedText;
              }
            }
            const kind = normalizeFigureKind(block.type, caption);
            if (!kind) continue;
            const pageNumber = Number.isInteger(pageIndex) && pageIndex >= 0 ? pageIndex + 1 : null;
            const tableHtml = kind === 'table' ? extractBlockTableHtml(block) : '';
            pushNormalized({
              blockId,
              pageNumber,
              kind,
              caption,
              previewText: kind === 'table' ? (editedText || stripHtmlText(tableHtml)).slice(0, 400) : '',
            }, i);
          }
        }
      }
      return items;
    })();

    figureIndexCache.set(canonicalId, task);
    task.catch(() => {
      if (figureIndexCache.get(canonicalId) === task) figureIndexCache.delete(canonicalId);
    });
    return task;
  }

  async function listFiguresAndTables(args, paper, signal) {
    const keyword = text(args.keyword).toLowerCase();
    const hasPageStart = args.pageStart !== undefined && args.pageStart !== null;
    const hasPageEnd = args.pageEnd !== undefined && args.pageEnd !== null;
    if (hasPageStart && (!Number.isInteger(args.pageStart) || args.pageStart < 1)) {
      return invalid('pageStart 必须为正整数。');
    }
    if (hasPageEnd && (!Number.isInteger(args.pageEnd) || args.pageEnd < 1)) {
      return invalid('pageEnd 必须为正整数。');
    }
    if (hasPageStart && hasPageEnd && args.pageEnd < args.pageStart) {
      return invalid('pageEnd 不能小于 pageStart。');
    }
    /** @type {Set<string> | null} */
    let requestedKinds = null;
    if (args.kinds !== undefined) {
      if (!Array.isArray(args.kinds) || args.kinds.some((k) => typeof k !== 'string' || !ALLOWED_FIGURE_KINDS.has(k))) {
        return invalid('kinds 必须为 figure/table/chart/image 数组。');
      }
      requestedKinds = new Set(args.kinds);
    }
    const limit = integer(args.limit, 20, 1, 50);

    const allItems = await loadPaperFiguresIndexAsync(paper, signal);
    const filtered = allItems.filter((item) => {
      if (requestedKinds && !matchesRequestedFigureKind(item.kind, requestedKinds)) return false;
      if (hasPageStart && (item.pageNumber === null || item.pageNumber < args.pageStart)) return false;
      if (hasPageEnd && (item.pageNumber === null || item.pageNumber > args.pageEnd)) return false;
      if (keyword) {
        const haystack = `${item.caption} ${item.label ?? ''} ${item.blockId} ${item._searchText ?? ''}`.toLowerCase();
        if (!haystack.includes(keyword)) return false;
      }
      return true;
    });

    const items = filtered.slice(0, limit).map(({ _searchText: _drop, ...cleanItem }) => cleanItem);
    return {
      items,
      totalCount: filtered.length,
      truncated: filtered.length > items.length,
    };
  }

  async function references(args, paper, signal) {
    const limit = integer(args.limit, 8, 1, 15);
    const query = text(args.query).toLowerCase().replace(/^\[(\d+)\]$/, '$1');
    const matches = (ref) => !query || String(ref.seq) === query
      || [ref.title, ref.authors, ref.unstructured, ref.doi].some((value) => String(value ?? '').toLowerCase().includes(query));
    let rows = snapshot(deps.referencesSnapshot, paper, 'references');
    const inLibrary = paperExists(paper);
    if (inLibrary && service()?.listPaperReferences) {
      rows = [];
      let offset = 0;
      do {
        const page = await withSignal(() => service().listPaperReferences({ paperId: paper.paperId, limit: 200, offset, resolveInLibrary: true }), signal);
        rows.push(...(page?.references ?? []).filter(matches));
        if (!page?.nextOffset || page.nextOffset <= offset) break;
        offset = page.nextOffset;
      } while (rows.length < limit);
    } else if (inLibrary) {
      rows = readDb('library', (db) => {
        if (!hasTable(db, 'paper_references')) return [];
        const refs = db.prepare('SELECT * FROM paper_references WHERE paper_id = ? ORDER BY seq').all(paper.paperId);
        return refs.filter(matches).slice(0, limit).map((ref) => {
          const match = db.prepare(`SELECT id FROM papers
            WHERE (? != '' AND lower(doi) = ?) OR (? != '' AND lower(title) = ?) LIMIT 1`)
            .get(text(ref.doi).toLowerCase(), text(ref.doi).toLowerCase(), text(ref.title).toLowerCase(), text(ref.title).toLowerCase());
          const { paper_id: _owner, ...fields } = ref;
          return { ...fields, inLibrary: Boolean(match), paperId: match?.id ?? null };
        });
      }, rows);
    }
    return !inLibrary && !rows.length
      ? { available: false, reason: 'non-library-document', references: [] }
      : { available: true, references: rows.filter(matches).slice(0, limit) };
  }

  async function listPapers(args, blocked, signal) {
    const limit = integer(args.limit, 8, 1, 15);
    let papers = initialPapers;
    const searched = scopeMode === 'library' && typeof service()?.searchPapers === 'function';
    if (searched) {
      papers = [];
      let offset = 0;
      do {
        const page = await withSignal(() => service().searchPapers({ ...args, ragEnabled: true, limit: 50, offset }), signal);
        papers.push(...(page?.papers ?? []).filter((paper) =>
          visible(paper.documentKey || paper.paperId || paper.id, blocked) && paper.ragEnabled !== false && paper.ragEnabled !== 0));
        if (!page?.papers?.length || page.hasMore === false
          || (page.hasMore !== true && offset + page.papers.length >= (page.matchedTotal ?? page.total ?? 0))) break;
        offset += page.papers.length;
      } while (papers.length < limit);
    } else if (scopeMode === 'selected') {
      papers = [...initialPapers];
      for (const id of selected) {
        if (blocked.has(id) || papers.some((paper) => canonicalDocumentKey(paper.documentKey || paper.paperId || paper.id) === id)) continue;
        const details = store?.getPaper ? await withSignal(() => store.getPaper(id), signal)
          : service()?.getPaperDetails ? await withSignal(() => service().getPaperDetails({ paperId: id }), signal) : null;
        if (details) papers.push(details);
      }
    }
    if (!searched && !store?.getPaper && !service()?.getPaperDetails) {
      const stored = readDb('library', (db) => {
        if (!hasTable(db, 'papers')) return [];
        const columns = db.prepare('PRAGMA table_info(papers)').all();
        const ragEnabled = columns.some((column) => column.name === 'rag_enabled') ? 'rag_enabled AS ragEnabled' : '1 AS ragEnabled';
        const rows = db.prepare(`SELECT id AS paperId, title, year, ${ragEnabled} FROM papers
          ${scopeMode === 'selected' ? 'WHERE id IN (SELECT value FROM json_each(?))' : ''} ORDER BY id`)
          .all(...(scopeMode === 'selected' ? [JSON.stringify([...selected])] : []));
        return rows.map((paper) => ({
          ...paper,
          authors: hasTable(db, 'authors') ? db.prepare('SELECT name FROM authors WHERE paper_id = ? ORDER BY sort_order').all(paper.paperId).map((row) => row.name) : [],
          categoryIds: hasTable(db, 'paper_categories') ? db.prepare('SELECT category_id FROM paper_categories WHERE paper_id = ?').all(paper.paperId).map((row) => row.category_id) : [],
        }));
      }, []);
      const known = new Set(papers.map((paper) => canonicalDocumentKey(paper.documentKey || paper.paperId || paper.id)));
      papers = [...papers, ...stored.filter((paper) => !known.has(canonicalDocumentKey(paper.paperId)))];
    }
    const authoritative = hasAuthoritativeRagExclusions();
    return papers.filter((paper) => {
      const id = paper.documentKey || paper.paperId || paper.id;
      const author = authorNames(paper).join(', ');
      if (!visible(id, blocked) || (!authoritative && (paper.ragEnabled === false || paper.ragEnabled === 0))) return false;
      if (searched) return true; // searchPapers also searches keywords/translated titles.
      return (!args.query || `${paper.title ?? ''} ${author}`.toLowerCase().includes(text(args.query).toLowerCase()))
        && (!args.author || author.toLowerCase().includes(text(args.author).toLowerCase()))
        && (args.yearFrom == null || Number(paper.year) >= args.yearFrom)
        && (args.yearTo == null || Number(paper.year) <= args.yearTo)
        && (!args.categoryId
          || (paper.categoryIds ?? paper.categories?.map((category) => typeof category === 'string' ? category : category.id) ?? []).includes(args.categoryId));
    }).slice(0, limit);
  }

  function snapshotObject(value, paper) {
    if (!value || typeof value !== 'object') return null;
    const direct = value[paper.documentKey] ?? value[paper.paperId] ?? value[paper.paperRef];
    if (direct && typeof direct === 'object') return direct;
    const isCurrent = canonicalDocumentKey(paper.documentKey) === canonicalDocumentKey(currentDocumentKey);
    return isCurrent && !Array.isArray(value) && (value.paper || value.citations || value.semanticNeighbors || value.customRelations || value.coAuthors || value.found !== undefined)
      ? value
      : null;
  }

  async function readFigure(args, paper, signal) {
    const blockId = text(args.blockId);
    const hasPageNumber = args.pageNumber !== undefined && args.pageNumber !== null;
    const pageNumber = hasPageNumber ? args.pageNumber : null;
    if (hasPageNumber && (!Number.isInteger(pageNumber) || pageNumber < 1)) {
      return invalid('pageNumber 必须为正整数。');
    }
    if (!blockId && pageNumber === null) {
      return invalid('read_paper_figure 必须提供 blockId 或 pageNumber。');
    }
    if (args.includeImage !== undefined && typeof args.includeImage !== 'boolean') {
      return invalid('includeImage 必须为布尔值。');
    }

    let raw = null;
    const snapItems = snapshot(deps.figureSnapshot, paper, 'figures');
    if (snapItems.length > 0) {
      raw = blockId
        ? snapItems.find((item) => text(item?.blockId) === blockId) ?? null
        : snapItems.find((item) =>
          (Number.isInteger(item?.pageNumber) && item.pageNumber === pageNumber)
          || (Number.isInteger(item?.pageIndex) && item.pageIndex === pageNumber - 1),
        ) ?? null;
      if (raw) raw = { found: true, ...raw };
    } else {
      const snapObj = snapshotObject(deps.figureSnapshot, paper);
      if (snapObj) {
        const matchesBlock = !blockId || text(snapObj.blockId) === blockId;
        const matchesPage = pageNumber === null
          || snapObj.pageNumber === pageNumber
          || (Number.isInteger(snapObj.pageIndex) && snapObj.pageIndex === pageNumber - 1);
        if (matchesBlock && matchesPage) raw = { found: true, ...snapObj };
      }
    }

    if (!raw && readPaperFigureFn) {
      raw = await withSignal(() => readPaperFigureFn({
        paperId: paper.paperId,
        documentKey: paper.documentKey,
        blockId,
        pageNumber,
      }), signal);
    } else if (!raw && paperExists(paper) && hasInjectedKnowledgeService && typeof trusted.knowledgeService.readPaperFigure === 'function') {
      raw = await withSignal(() => trusted.knowledgeService.readPaperFigure({
        paperId: paper.paperId,
        blockId,
        pageNumber,
      }), signal);
    } else if (!raw && paperExists(paper) && (appPaths.dataDir || appPaths.mineruCacheDir)) {
      // RAG-09: Async fsp.readFile MinerU JSON & figure reader avoids sync main-thread I/O.
      raw = await withSignal(() => readMineruFigureAsync(paper, { blockId, pageNumber }), signal);
    } else if (!raw && paperExists(paper) && typeof service()?.readPaperFigure === 'function') {
      raw = await withSignal(() => service().readPaperFigure({
        paperId: paper.paperId,
        blockId,
        pageNumber,
      }), signal);
    }

    if (!raw || raw.found === false) {
      return {
        available: Boolean(raw),
        found: false,
        paperId: paper.paperId,
        blockId: blockId || null,
        pageNumber,
        reason: raw?.reason || '未找到对应的图表或表格解析缓存。',
        evidence: [],
        truncated: false,
      };
    }

    return { available: true, raw, blockId, pageNumber };
  }

  function noteRowPaperIds(row) {
    return [...new Set([
      row?.paperId,
      row?.paper_id,
      row?.linkedPaperId,
      row?.linked_paper_id,
    ].map(canonicalDocumentKey).filter(Boolean))];
  }

  function isNoteAllowedInScope(row, targetPaper, blocked) {
    const ids = noteRowPaperIds(row);
    if (targetPaper) {
      const targetId = canonicalDocumentKey(targetPaper.documentKey);
      return Boolean(targetId) && visible(targetPaper.documentKey, blocked) && ids.includes(targetId);
    }
    if (scopeMode === 'current') {
      const currentId = canonicalDocumentKey(currentDocumentKey);
      return Boolean(currentId) && visible(currentDocumentKey, blocked) && ids.includes(currentId);
    }
    if (scopeMode === 'selected') {
      if (ids.length === 0) return false;
      const primary = canonicalDocumentKey(row?.paperId ?? row?.paper_id ?? '');
      if (primary && (!selected.has(primary) || !visible(primary, blocked))) return false;
      return ids.some((pid) => selected.has(pid) && visible(pid, blocked))
        && !ids.some((pid) => blocked.has(pid));
    }
    // library scope: allow standalone notes (no paperId) and notes linked to non-excluded papers.
    if (ids.length === 0) return true;
    return !ids.some((pid) => blocked.has(pid));
  }

  function normalizeSourceRevision(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  }

  function samePageAnchorSource(raw, pageNumber, paperId) {
    if (typeof pageNumber !== 'number' || !Number.isInteger(pageNumber) || pageNumber < 1 || !raw) return null;
    let anchors = raw;
    if (typeof raw === 'string') {
      try { anchors = JSON.parse(raw); } catch { return null; }
    }
    if (!Array.isArray(anchors)) return null;
    let source = null;
    for (const anchor of anchors) {
      if (paperId && anchor?.paperId && canonicalDocumentKey(anchor.paperId) !== paperId) continue;
      const location = anchor?.pdfLocation;
      const locationPage = typeof location?.pageNumber === 'number'
        && Number.isInteger(location.pageNumber)
        && location.pageNumber >= 1
        ? location.pageNumber
        : null;
      const indexPage = typeof anchor?.pageIndex === 'number'
        && Number.isInteger(anchor.pageIndex)
        && anchor.pageIndex >= 0
        ? anchor.pageIndex + 1
        : null;
      const anchorPage = locationPage ?? indexPage;
      if (anchorPage !== pageNumber) continue;
      const locAttachmentId = text(location?.attachmentId);
      const ancAttachmentId = text(anchor?.attachmentId);
      if (locAttachmentId && ancAttachmentId && locAttachmentId !== ancAttachmentId) continue;
      const locContentHash = text(location?.contentHash);
      const ancContentHash = text(anchor?.contentHash);
      if (locContentHash && ancContentHash && locContentHash !== ancContentHash) continue;
      const locSourceRevision = normalizeSourceRevision(location?.sourceRevision);
      const ancSourceRevision = normalizeSourceRevision(anchor?.sourceRevision);
      if (locSourceRevision !== undefined && ancSourceRevision !== undefined && locSourceRevision !== ancSourceRevision) continue;
      const candidateAttachmentId = locAttachmentId || ancAttachmentId;
      if (!candidateAttachmentId) continue;
      const candidate = {
        attachmentId: candidateAttachmentId,
        contentHash: (locContentHash || ancContentHash) || undefined,
        sourceRevision: locSourceRevision ?? ancSourceRevision,
      };
      // A shared page number cannot disambiguate two versions of the PDF.
      if (
        source
        && (
          source.attachmentId !== candidate.attachmentId
          || source.contentHash !== candidate.contentHash
          || source.sourceRevision !== candidate.sourceRevision
        )
      ) {
        return null;
      }
      source = candidate;
    }
    return source;
  }

  function normalizeNoteCandidate(row) {
    const type = text(row?.type).toLowerCase() || (row?.kind === 'annotation' ? 'highlight' : 'standalone');
    const isAnnotation = row?.kind === 'annotation' || type === 'highlight' || type === 'area';
    const noteId = text(row?.noteId || row?.id);
    if (!noteId) return null;
    const paperId = canonicalDocumentKey(row?.paperId ?? row?.paper_id ?? '');
    const linkedPaperId = canonicalDocumentKey(row?.linkedPaperId ?? row?.linked_paper_id ?? '');
    const rawPage = row?.pageNumber ?? row?.pdf_page_number ?? row?.pdfLocation?.pageNumber;
    const pageNumber = rawPage != null && rawPage !== '' && typeof rawPage !== 'boolean'
      && Number.isInteger(Number(rawPage)) && Number(rawPage) >= 1
      ? Number(rawPage)
      : typeof row?.pageIndex === 'number' && Number.isInteger(row.pageIndex) && row.pageIndex >= 0
        ? row.pageIndex + 1
        : null;
    const title = text(row?.title);
    const excerpt = text(row?.excerpt);
    const attachmentId = text(row.attachmentId) || text(row.pdf_attachment_id) || text(row.pdfLocation?.attachmentId);
    const contentHash = text(row.contentHash ?? row.pdf_content_hash ?? row.pdfLocation?.contentHash) || undefined;
    const sourceRevision = normalizeSourceRevision(
      row.sourceRevision ?? row.pdf_source_revision ?? row.pdfLocation?.sourceRevision,
    );
    const candidate = !attachmentId || !contentHash || sourceRevision == null
      ? samePageAnchorSource(row.anchors, pageNumber, paperId || linkedPaperId)
      : null;
    const anchor = candidate
      && (!attachmentId || !candidate.attachmentId || candidate.attachmentId === attachmentId)
      && (!contentHash || !candidate.contentHash || candidate.contentHash === contentHash)
      && (sourceRevision == null || candidate.sourceRevision == null || candidate.sourceRevision === sourceRevision)
      ? candidate : null;
    const body = text(row?.comment ?? row?.contentText ?? row?.content_text ?? row?.content ?? row?.text);
    return {
      noteId,
      attachmentId: attachmentId || anchor?.attachmentId,
      contentHash: contentHash ?? anchor?.contentHash,
      sourceRevision: sourceRevision ?? anchor?.sourceRevision,
      kind: isAnnotation ? 'annotation' : 'note',
      type,
      paperId: paperId || null,
      linkedPaperId: linkedPaperId || null,
      title: title || null,
      pageNumber,
      pageIndex: pageNumber != null ? pageNumber - 1 : null,
      excerpt: excerpt || null,
      text: body,
      color: text(row?.color ?? row?.highlightColor ?? row?.highlight_color) || null,
      updatedAt: Number(row?.updatedAt ?? row?.updated_at ?? 0) || 0,
    };
  }

  async function queryNotesAndAnnotations(args, targetPaper, blocked, signal) {
    const query = cleanQuery(args.query);
    if (args.query !== undefined && query.length > 2000) return invalid('query 不能超过 2000 字符。');
    const kind = text(args.kind) || 'all';
    if (!['all', 'notes', 'annotations'].includes(kind)) return invalid('kind 必须为 all、notes 或 annotations。');
    const limit = integer(args.limit, 8, 1, 15);
    const queryLower = query.toLowerCase();

    const matchesKindAndQuery = (item) => {
      if (kind === 'notes' && item.kind !== 'note') return false;
      if (kind === 'annotations' && item.kind !== 'annotation') return false;
      if (!queryLower) return true;
      const haystack = `${item.title ?? ''} ${item.excerpt ?? ''} ${item.text ?? ''}`.toLowerCase();
      return haystack.includes(queryLower)
        || queryLower.split(/\s+/).filter((t) => t.length >= 2).some((token) => haystack.includes(token));
    };

    let available = false;
    let rawRows = [];

    if (deps.notesSnapshot !== undefined) {
      available = true;
      const list = Array.isArray(deps.notesSnapshot)
        ? deps.notesSnapshot
        : [
          ...(Array.isArray(deps.notesSnapshot?.notes) ? deps.notesSnapshot.notes : []),
          ...(Array.isArray(deps.notesSnapshot?.annotations)
            ? deps.notesSnapshot.annotations.map((ann) => ({ ...ann, kind: 'annotation' }))
            : []),
        ];
      rawRows = list;
    } else if (searchNotesAndAnnotationsFn) {
      available = true;
      const res = await withSignal(() => searchNotesAndAnnotationsFn({
        query,
        kind,
        paperId: targetPaper?.paperId ?? null,
        allowedPaperIds: scopeMode === 'selected' ? [...selected] : scopeMode === 'current' ? [canonicalDocumentKey(currentDocumentKey)] : null,
        limit,
      }), signal);
      rawRows = Array.isArray(res)
        ? res
        : [
          ...(Array.isArray(res?.notes) ? res.notes : []),
          ...(Array.isArray(res?.annotations) ? res.annotations.map((ann) => ({ ...ann, kind: 'annotation' })) : []),
        ];
    } else if (noteStore && typeof noteStore.searchNotes === 'function') {
      available = true;
      const scopedPaperIds = targetPaper
        ? [targetPaper.paperId]
        : scopeMode === 'current'
          ? [canonicalDocumentKey(currentDocumentKey)].filter(Boolean)
          : scopeMode === 'selected'
            ? [...selected].filter((id) => !blocked.has(id))
            : [];
      const rows = [];
      const seenIds = new Set();
      const pushRows = (items) => {
        for (const row of items) {
          if (!row?.id || seenIds.has(row.id)) continue;
          seenIds.add(row.id);
          rows.push(row);
        }
      };
      if (scopedPaperIds.length > 0 && scopedPaperIds.length <= 15) {
        for (const pid of scopedPaperIds) {
          const kw = await withSignal(() => noteStore.searchNotes({ query, paperId: pid, limit: Math.min(50, limit * 3) }), signal);
          pushRows(kw?.rows ?? []);
        }
      } else {
        const kw = await withSignal(() => noteStore.searchNotes({
          query,
          paperId: targetPaper?.paperId || undefined,
          limit: Math.min(80, Math.max(limit * 4, 24)),
        }), signal);
        pushRows(kw?.rows ?? []);
      }
      rawRows = rows;
    } else {
      const dbResult = readDb('notes', (db) => {
        if (!hasTable(db, 'notes')) return { available: false, rows: [] };
        const { keywordNotes } = require('./noteSearch.cjs');
        const rows = [];
        const seenIds = new Set();
        const pushRows = (items) => {
          for (const row of items) {
            if (!row?.id || seenIds.has(row.id)) continue;
            seenIds.add(row.id);
            rows.push(row);
          }
        };
        const scopedPaperIds = targetPaper
          ? [targetPaper.paperId]
          : scopeMode === 'current'
            ? [canonicalDocumentKey(currentDocumentKey)].filter(Boolean)
            : scopeMode === 'selected'
              ? [...selected].filter((id) => !blocked.has(id))
              : [];

        if (scopedPaperIds.length > 0 && scopedPaperIds.length <= 15) {
          for (const pid of scopedPaperIds) {
            if (kind !== 'notes' && !query) {
              const candidates = aliases(pid);
              const ph = candidates.map(() => '?').join(', ');
              const anns = db.prepare(`
                SELECT * FROM notes
                WHERE deleted_at IS NULL AND type IN ('highlight', 'area') AND paper_id IN (${ph})
                ORDER BY COALESCE(pdf_page_number, 0), created_at
                LIMIT ?
              `).all(...candidates, limit * 2);
              pushRows(anns);
            }
            const kw = keywordNotes(db, { query, paperId: pid, limit: Math.min(50, limit * 3) });
            pushRows(kw.rows ?? []);
          }
        } else {
          const kw = keywordNotes(db, {
            query,
            paperId: targetPaper?.paperId || undefined,
            limit: Math.min(80, Math.max(limit * 4, 24)),
          });
          pushRows(kw.rows ?? []);
        }
        return { available: true, rows };
      }, null);

      if (dbResult) {
        available = dbResult.available;
        rawRows = dbResult.rows;
      } else if (knowledgeService && (typeof knowledgeService.searchNotes === 'function' || typeof knowledgeService.listAnnotations === 'function')) {
        available = true;
        const rows = [];
        if (kind !== 'annotations' && typeof knowledgeService.searchNotes === 'function') {
          const res = await withSignal(() => knowledgeService.searchNotes({
            query,
            paperId: targetPaper?.paperId || (scopeMode === 'current' ? canonicalDocumentKey(currentDocumentKey) : undefined),
            mode: 'keyword',
            limit: Math.min(50, limit * 2),
          }), signal);
          rows.push(...(res?.notes ?? []));
        }
        if (kind !== 'notes' && typeof knowledgeService.listAnnotations === 'function') {
          const annTargets = targetPaper
            ? [targetPaper.paperId]
            : scopeMode === 'current'
              ? [canonicalDocumentKey(currentDocumentKey)].filter(Boolean)
              : scopeMode === 'selected'
                ? [...selected].filter((id) => !blocked.has(id)).slice(0, 10)
                : [];
          for (const pid of annTargets) {
            const res = await withSignal(() => knowledgeService.listAnnotations({
              paperId: pid,
              limit: Math.min(50, limit * 2),
            }), signal);
            rows.push(...(res?.annotations ?? []).map((ann) => ({ ...ann, paperId: ann.paperId ?? pid, kind: 'annotation' })));
          }
        }
        rawRows = rows;
      }
    }

    if (!available) {
      return { available: false, candidates: [], limit, query };
    }

    const seen = new Set();
    const candidates = [];
    for (const raw of rawRows) {
      const normalized = normalizeNoteCandidate(raw);
      if (!normalized || seen.has(`${normalized.kind}:${normalized.noteId}`)) continue;
      if (!isNoteAllowedInScope(raw, targetPaper, blocked)) continue;
      if (!matchesKindAndQuery(normalized)) continue;
      seen.add(`${normalized.kind}:${normalized.noteId}`);
      candidates.push(normalized);
    }
    return { available: true, candidates, limit, query };
  }

  async function readGraphNeighborsDirect(paper, options, blocked, signal) {
    const limit = options.limit;
    const libraryData = readDb('library', (db) => {
      if (!hasTable(db, 'papers')) return null;
      const paperCols = new Set(db.prepare('PRAGMA table_info(papers)').all().map((c) => c.name));
      const paperRows = db.prepare(`
        SELECT id, title,
          ${paperCols.has('doi') ? 'doi' : 'NULL AS doi'},
          ${paperCols.has('year') ? 'year' : 'NULL AS year'},
          ${paperCols.has('rag_enabled') ? 'rag_enabled AS ragEnabled' : '1 AS ragEnabled'}
        FROM papers
      `).all();
      const authorsByPaper = new Map();
      if (hasTable(db, 'authors')) {
        for (const row of db.prepare('SELECT paper_id AS paperId, name FROM authors ORDER BY paper_id, sort_order').all()) {
          const name = text(row.name);
          if (!name) continue;
          const list = authorsByPaper.get(row.paperId) ?? [];
          list.push(name);
          authorsByPaper.set(row.paperId, list);
        }
      }
      const paperById = new Map();
      for (const row of paperRows) {
        paperById.set(row.id, {
          paperId: row.id,
          title: row.title || row.id,
          doi: text(row.doi) || null,
          year: row.year ?? null,
          ragEnabled: row.ragEnabled === undefined || row.ragEnabled === null ? true : Number(row.ragEnabled) !== 0,
          authors: authorsByPaper.get(row.id) ?? [],
        });
      }
      const target = paperById.get(paper.paperId);
      if (!target) return null;

      const cites = [];
      const citedBy = [];
      if (options.includeCitations && hasTable(db, 'paper_references')) {
        const byDoi = new Map();
        const byTitle = new Map();
        for (const item of paperById.values()) {
          if (item.doi) byDoi.set(item.doi.toLowerCase(), item);
          if (item.title) byTitle.set(item.title.toLowerCase(), item);
        }
        const matchRef = (ref) => {
          const doiKey = text(ref.doi).toLowerCase();
          if (doiKey && byDoi.has(doiKey)) return { matched: byDoi.get(doiKey), matchedByDoi: true };
          const titleKey = text(ref.title).toLowerCase();
          if (titleKey && byTitle.has(titleKey)) return { matched: byTitle.get(titleKey), matchedByDoi: false };
          return null;
        };
        const targetRefs = db.prepare('SELECT doi, title FROM paper_references WHERE paper_id = ? ORDER BY seq').all(paper.paperId);
        const citesSeen = new Set();
        for (const ref of targetRefs) {
          const hit = matchRef(ref);
          if (!hit || hit.matched.paperId === paper.paperId || citesSeen.has(hit.matched.paperId)) continue;
          citesSeen.add(hit.matched.paperId);
          cites.push({ ...hit.matched, matchedByDoi: hit.matchedByDoi });
          if (cites.length >= limit) break;
        }
        const citedByClauses = [];
        const citedByParams = [paper.paperId];
        if (target.doi) {
          citedByClauses.push('LOWER(TRIM(doi)) = ?');
          citedByParams.push(target.doi.toLowerCase());
        }
        if (target.title) {
          citedByClauses.push('LOWER(TRIM(title)) = ?');
          citedByParams.push(target.title.toLowerCase());
        }
        const candidateRefs = citedByClauses.length > 0
          ? db.prepare(`
            SELECT paper_id AS paperId, doi, title
            FROM paper_references
            WHERE paper_id != ? AND (${citedByClauses.join(' OR ')})
            ORDER BY paper_id, seq
          `).all(...citedByParams)
          : [];
        const citedBySeen = new Set();
        for (const ref of candidateRefs) {
          if (citedBySeen.has(ref.paperId)) continue;
          const hit = matchRef(ref);
          if (!hit || hit.matched.paperId !== paper.paperId) continue;
          const sourcePaper = paperById.get(ref.paperId);
          if (!sourcePaper) continue;
          citedBySeen.add(ref.paperId);
          citedBy.push({ ...sourcePaper, matchedByDoi: hit.matchedByDoi });
          if (citedBy.length >= limit) break;
        }
      }

      const coAuthors = [];
      if (options.includeCoAuthors && target.authors.length > 0) {
        const targetAuthors = new Set(target.authors.map((name) => name.toLowerCase()));
        for (const other of paperById.values()) {
          if (other.paperId === target.paperId) continue;
          const sharedAuthors = other.authors.filter((name) => targetAuthors.has(name.toLowerCase()));
          if (sharedAuthors.length > 0) {
            coAuthors.push({ ...other, sharedAuthors: [...new Set(sharedAuthors)] });
            if (coAuthors.length >= limit) break;
          }
        }
      }

      return { target, paperById, cites, citedBy, coAuthors };
    }, null);

    if (!libraryData) return null;

    const semanticNeighbors = [];
    if (options.includeSemantic) {
      const beforeSim = sourceSnapshot();
      const preBlocked = new Set([...blocked, ...beforeSim.blocked]);
      const buildActiveKeys = (blockedIds) => [...new Set(
        [...libraryData.paperById.values()]
          .filter((item) => item.ragEnabled !== false && !blockedIds.has(item.paperId))
          .flatMap((item) => aliases(item.paperId)),
      )];
      const activeKeys = buildActiveKeys(preBlocked);
      if (activeKeys.length >= 2) {
        const modelKey = readDb('rag', (ragDb) => {
          if (!hasTable(ragDb, 'rag_document_vectors')) return '';
          const modelRow = ragDb.prepare(`
            SELECT embedding_model_key AS modelKey, COUNT(*) AS n
            FROM rag_document_vectors
            WHERE document_key IN (SELECT value FROM json_each(?))
            GROUP BY embedding_model_key
            ORDER BY n DESC
            LIMIT 1
          `).get(JSON.stringify(activeKeys));
          return text(modelRow?.modelKey);
        }, '');
        if (modelKey) {
          const computeEdges = async (docKeys, blockedIds) => {
            if (docKeys.length < 2) return [];
            const similarityRequest = {
              documentKeys: docKeys,
              excludedDocumentKeys: [...blockedIds].flatMap((pid) => aliases(pid)),
              embeddingModelKey: modelKey,
              strategy: 'mutual-knn',
              k: Math.min(20, Math.max(8, limit)),
              minCenteredCosine: 0.15,
              bridge: true,
            };
            if (ragStore && ragStore.available !== false && typeof ragStore.listDocumentSimilarities === 'function') {
              // 优先通过 ragWorkerHost 在 worker 线程异步计算互近邻，避免阻塞 Electron 主线程事件循环。
              return (await withSignal(() => ragStore.listDocumentSimilarities(similarityRequest), signal)) ?? [];
            }
            return readDb('rag', (ragDb) => {
              if (!hasTable(ragDb, 'rag_document_vectors')) return [];
              const { listDocumentSimilarities } = require('./rag/retrieval.cjs');
              return listDocumentSimilarities(ragDb, similarityRequest);
            }, []);
          };
          let edges = await computeEdges(activeKeys, preBlocked);
          const postBlocked = new Set([...preBlocked, ...blockedSince(beforeSim, sourceSnapshot())]);
          if (postBlocked.size > preBlocked.size) {
            edges = await computeEdges(buildActiveKeys(postBlocked), postBlocked);
            const finalBlocked = new Set([...postBlocked, ...blockedSince(beforeSim, sourceSnapshot())]);
            edges = edges.filter((edge) =>
              !finalBlocked.has(canonicalDocumentKey(edge.sourceDocumentKey))
              && !finalBlocked.has(canonicalDocumentKey(edge.targetDocumentKey)),
            );
          }
          const targetKeys = new Set(aliases(paper.paperId));
          for (const edge of [...edges].sort((a, b) => (Number(b.similarity) || 0) - (Number(a.similarity) || 0))) {
            if (!targetKeys.has(edge.sourceDocumentKey) && !targetKeys.has(edge.targetDocumentKey)) continue;
            const otherKey = targetKeys.has(edge.sourceDocumentKey) ? edge.targetDocumentKey : edge.sourceDocumentKey;
            const neighbor = libraryData.paperById.get(canonicalDocumentKey(otherKey));
            if (!neighbor || neighbor.paperId === paper.paperId) continue;
            semanticNeighbors.push({
              ...neighbor,
              similarity: Number(edge.similarity) || 0,
              isBridge: Boolean(edge.isBridge),
            });
            if (semanticNeighbors.length >= limit) break;
          }
        }
      }
    }

    const customRelations = [];
    if (options.includeCustomRelations && appPaths.dataDir) {
      try {
        const { listCustomRelations } = require('./knowledgeGraphCommands.cjs');
        const relations = listCustomRelations(appPaths, { readOnly: true });
        const targetNodeId = `paper:${paper.paperId}`;
        for (const rel of relations) {
          const isSource = rel.source === targetNodeId || rel.source === paper.paperId;
          const isTarget = rel.target === targetNodeId || rel.target === paper.paperId;
          if (!isSource && !isTarget) continue;
          const otherNodeId = isSource ? rel.target : rel.source;
          const neighborPaper = otherNodeId.startsWith('paper:')
            ? libraryData.paperById.get(otherNodeId.slice('paper:'.length))
            : null;
          customRelations.push({
            id: rel.id,
            direction: isSource ? 'outgoing' : 'incoming',
            label: rel.label,
            description: rel.description || null,
            weight: rel.weight ?? null,
            targetNodeId: otherNodeId,
            ...(neighborPaper ? { neighborPaper } : {}),
          });
          if (customRelations.length >= limit) break;
        }
      } catch {
        // Custom relations file is optional in read-only fallback mode.
      }
    }

    const linkedNotes = [];
    if (options.includeNotes && includeNotesTool) {
      readDb('notes', (notesDb) => {
        if (!hasTable(notesDb, 'notes')) return;
        const { buildPaperNotesPredicate } = require('./noteSearch.cjs');
        const pred = buildPaperNotesPredicate(notesDb, paper.paperId);
        const rows = notesDb.prepare(`
          SELECT id, title, type, page_kind AS pageKind, updated_at AS updatedAt
          FROM notes
          WHERE deleted_at IS NULL AND ${pred.sql}
          ORDER BY updated_at DESC
          LIMIT ?
        `).all(...pred.params, limit);
        for (const row of rows) {
          linkedNotes.push({
            noteId: row.id,
            title: row.title || '',
            type: row.type || 'standalone',
            pageKind: row.pageKind || null,
            updatedAt: Number(row.updatedAt) || 0,
          });
        }
      }, null);
    }

    return {
      paper: libraryData.target,
      citations: { cites: libraryData.cites, citedBy: libraryData.citedBy },
      semanticNeighbors,
      customRelations,
      coAuthors: libraryData.coAuthors,
      linkedNotes,
    };
  }

  async function graphNeighbors(args, paper, blocked, signal) {
    const limit = integer(args.limit, 10, 1, 20);
    const options = {
      includeCitations: args.includeCitations !== false,
      includeSemantic: args.includeSemantic !== false,
      includeCustomRelations: args.includeCustomRelations !== false,
      includeCoAuthors: args.includeCoAuthors !== false,
      includeNotes: Boolean(args.includeNotes === true && includeNotesTool),
      limit,
    };

    const snap = snapshotObject(deps.graphSnapshot, paper);
    if (snap) return { available: true, raw: snap, limit };
    if (getPaperGraphNeighborsFn) {
      const raw = await withSignal(() => getPaperGraphNeighborsFn({ paperId: paper.paperId, ...options }), signal);
      return raw ? { available: true, raw, limit } : { available: false, raw: null, limit };
    }
    if (paperExists(paper)) {
      const hasInjectedService = Boolean(
        trusted.knowledgeService && typeof trusted.knowledgeService.getPaperGraphNeighbors === 'function',
      );
      const canOffloadSemanticToWorker = Boolean(
        ragStore && ragStore.available !== false && typeof ragStore.listDocumentSimilarities === 'function',
      );
      if (hasInjectedService) {
        const raw = await withSignal(
          () => trusted.knowledgeService.getPaperGraphNeighbors({ paperId: paper.paperId, ...options }),
          signal,
        );
        return raw ? { available: true, raw, limit } : { available: false, raw: null, limit };
      }
      if (canOffloadSemanticToWorker) {
        // 桌面端主进程具备 ragWorkerHost 时，优先经 readGraphNeighborsDirect 走 worker 线程计算互近邻，
        // 避免懒创建同步 PaperQuayKnowledgeService 阻塞 Electron 主线程事件循环。
        const direct = await readGraphNeighborsDirect(paper, options, blocked, signal);
        return direct ? { available: true, raw: direct, limit } : { available: false, raw: null, limit };
      }
      if (typeof service()?.getPaperGraphNeighbors === 'function') {
        const raw = await withSignal(() => service().getPaperGraphNeighbors({ paperId: paper.paperId, ...options }), signal);
        return raw ? { available: true, raw, limit } : { available: false, raw: null, limit };
      }
      const direct = await readGraphNeighborsDirect(paper, options, blocked, signal);
      return direct ? { available: true, raw: direct, limit } : { available: false, raw: null, limit };
    }
    return { available: false, raw: null, limit };
  }

  /**
   * @param {string} name
   * @param {any} [args]
   * @param {any} [options]
   */
  async function execute(name, args = {}, options = {}) {
    const signal = options.signal && deps.signal
      ? AbortSignal.any([options.signal, deps.signal]) : options.signal ?? deps.signal;
    if (signal?.aborted) throw abortError();
    if (closed) return { error: 'TOOLBOX_CLOSED', message: '只读检索工具箱已关闭。' };
    if (!args || typeof args !== 'object' || Array.isArray(args)) return invalid('工具参数必须为对象。');
    if (!isQaRetrievalToolName(name)) return { error: 'UNKNOWN_TOOL', message: '未知的只读检索工具。' };
    if (name === 'list_scope_papers' && scopeMode === 'current') return scopeDenied();
    if (name === 'get_paper_graph_neighbors' && (scopeMode !== 'library' || !includeGraphTool)) return scopeDenied();
    if (name === 'search_notes_and_annotations' && !includeNotesTool) {
      return { error: 'TOOL_DISABLED', message: '当前问答未启用用户笔记与批注检索工具。' };
    }
    if ((name === 'read_paper_figure' || name === 'list_paper_figures_and_tables') && !includeFigureTool) {
      return { error: 'TOOL_DISABLED', message: '当前问答未启用图表读取工具。' };
    }
    for (const field of ['query', 'paperRef', 'citationId', 'author', 'categoryId', 'blockId', 'kind', 'nodeId', 'parentNodeId', 'sectionPathPrefix', 'keyword']) {
      if (args[field] !== undefined && typeof args[field] !== 'string') return invalid(`${field} 必须为字符串。`);
    }
    if (args.paperRefs !== undefined && (!Array.isArray(args.paperRefs)
      || args.paperRefs.some((ref) => typeof ref !== 'string' || !ref.trim()))) return invalid('paperRefs 必须为文献编号数组。');
    try {
      if (name === 'search_evidence') return await search(args, signal);
      if (name === 'search_notes_and_annotations') {
        const targetPaper = args.paperRef !== undefined && text(args.paperRef)
          ? assertPaperAllowed(args.paperRef)
          : (scopeMode === 'current' ? assertPaperAllowed(currentDocumentKey) : null);
        if (args.paperRef !== undefined && text(args.paperRef) && !targetPaper) return scopeDenied();
        if (scopeMode === 'current' && !targetPaper) return scopeDenied();
        const { response, excluded } = await guarded(async (blocked) => {
          if (targetPaper && !visible(targetPaper.documentKey, blocked)) return scopeDenied();
          return queryNotesAndAnnotations(args, targetPaper, blocked, signal);
        }, signal);
        if (targetPaper && !visible(targetPaper.documentKey, excluded)) return scopeDenied();
        if (response?.error) return response;
        if (!response?.available) {
          return {
            available: false,
            notes: [],
            annotations: [],
            evidence: [],
            truncated: false,
            message: '笔记库不可用或暂无匹配的笔记与批注。',
          };
        }
        const notes = [];
        const annotations = [];
        const evidence = [];
        let remaining = 2200;
        let truncated = false;
        const limit = response.limit;
        for (const item of response.candidates) {
          if (evidence.length >= limit) {
            truncated = true;
            break;
          }
          if (!isNoteAllowedInScope(item, targetPaper, excluded)) continue;
          const combined = [item.title, item.excerpt, item.text].filter(Boolean).join('\n');
          const overhead = 48;
          const budget = Math.min(registry.getBudget().remainingEvidenceTokens, remaining - overhead);
          if (budget <= 0) { truncated = true; break; }
          let trimmedText = trimToTokens(combined, budget);
          if (!trimmedText && combined.length > 0) { truncated = true; break; }
          const previewEntry = {
            citationId: item.kind === 'annotation' ? 'ANN999' : 'N999',
            alreadySeen: false,
            kind: item.kind,
            noteId: item.noteId,
            paperId: item.paperId,
            title: item.title,
            type: item.type,
            pageNumber: item.pageNumber,
            ...(item.color ? { color: item.color } : {}),
            text: trimmedText,
          };
          let estimatedCost = estimateTokens(JSON.stringify(previewEntry));
          if (estimatedCost > remaining) {
            const shellCost = estimateTokens(JSON.stringify({ ...previewEntry, text: '' }));
            const maxBodyTokens = Math.min(budget, remaining - shellCost);
            if (maxBodyTokens <= 0) { truncated = true; break; }
            trimmedText = trimToTokens(combined, maxBodyTokens);
            if (!trimmedText && combined.length > 0) { truncated = true; break; }
            estimatedCost = estimateTokens(JSON.stringify({ ...previewEntry, text: trimmedText }));
            if (estimatedCost > remaining) { truncated = true; break; }
          }
          truncated ||= trimmedText.length < combined.length;
          const registered = registry.registerNoteEvidence({
            ...item,
            text: trimmedText,
          });
          if (registered.error) { truncated = true; break; }
          const entry = {
            citationId: registered.citationId,
            alreadySeen: registered.alreadySeen,
            kind: item.kind,
            noteId: item.noteId,
            paperId: item.paperId,
            title: item.title,
            type: item.type,
            pageNumber: item.pageNumber,
            ...(item.color ? { color: item.color } : {}),
            ...(registered.alreadySeen
              ? { snippetPreview: registered.citation.previewText }
              : { text: trimmedText }),
          };
          const cost = estimateTokens(JSON.stringify(entry));
          remaining = Math.max(0, remaining - cost);
          evidence.push(entry);
          if (item.kind === 'annotation') annotations.push(entry);
          else notes.push(entry);
        }
        return {
          available: true,
          notes,
          annotations,
          evidence,
          truncated,
          sourceNotice: '以上 [N*]/[ANN*] 条目为用户笔记或批注，不等同于论文原文实验结论，引用时请与论文证据 [S*] 明确区分。',
          ...(truncated ? { message: '笔记与批注结果已截断；请缩小查询范围或指定文献。' } : {}),
        };
      }
      if (name === 'list_scope_papers') {
        const { response, excluded } = await guarded((blocked) => listPapers(args, blocked, signal), signal);
        const authoritative = hasAuthoritativeRagExclusions();
        const papers = response.filter((paper) => visible(paper.documentKey || paper.paperId || paper.id, excluded)
          && (authoritative || (paper.ragEnabled !== false && paper.ragEnabled !== 0)));
        const statuses = ragStore?.listIndexStatuses
          ? await withSignal(() => ragStore.listIndexStatuses(), signal) : [];
        // Status reads can yield too: recheck before publishing paper metadata.
        const finalExcluded = await exclusions(signal);
        for (const key of finalExcluded) excluded.add(key);
        return boundedMetadata({ papers: papers.filter((paper) => visible(paper.documentKey || paper.paperId || paper.id, excluded)).map((paper) => {
          const mapped = registry.registerPaper(paper);
          const author = authorNames(paper)[0];
          return {
            paperRef: mapped.paperRef, paperId: mapped.paperId, title: paper.title ?? '',
            year: paper.year ?? null, firstAuthor: paper.firstAuthor || author || '',
            ragReady: paper.ragReady ?? (Array.isArray(statuses) && statuses.some((status) =>
              canonicalDocumentKey(status.documentKey) === canonicalDocumentKey(mapped.documentKey)
              && status.status === 'ready' && status.sourceType !== 'note')),
          };
        }) }, 'papers');
      }
      const anchor = name === 'expand_chunk_context' ? registry.getByCitationId(args.citationId) : null;
      if (name === 'expand_chunk_context' && !anchor) return invalid('citationId 未定位到已登记证据。');
      const paper = anchor ? assertPaperAllowed(anchor.documentKey) : assertPaperAllowed(args.paperRef);
      if (!paper) return scopeDenied();
      const { response, excluded } = await guarded(async (blocked) => {
        if (!visible(paper.documentKey, blocked)) return scopeDenied();
        if (name === 'get_paper_outline') return outline(args, paper, blocked, signal);
        if (name === 'lookup_references') return references(args, paper, signal);
        if (name === 'read_paper_pages') return readPages(args, paper, blocked, signal);
        if (name === 'read_section') return readSection(args, paper, blocked, signal);
        if (name === 'list_paper_figures_and_tables') return listFiguresAndTables(args, paper, signal);
        if (name === 'read_paper_figure') return readFigure(args, paper, signal);
        if (name === 'get_paper_graph_neighbors') return graphNeighbors(args, paper, blocked, signal);
        return ragStore.getChunkContext({
          documentKey: anchor.documentKey, sourceType: anchor.sourceType, chunkId: anchor.chunkId,
          before: integer(args.before, 2, 0, 4), after: integer(args.after, 2, 0, 4),
          excludedDocumentKeys: excludedKeys(blocked),
        });
      }, signal);
      if (!visible(paper.documentKey, excluded)) return scopeDenied();
      if (response?.error) return response;
      if (name === 'get_paper_outline') {
        const { _isLegacyCompatCall, ...cleanOutline } = response;
        return boundedOutlineMetadata(cleanOutline, Boolean(_isLegacyCompatCall));
      }
      if (name === 'list_paper_figures_and_tables') {
        return boundedMetadata(response, 'items');
      }
      if (name === 'read_section') {
        const sectionChunks = (response?.chunks ?? []).map((chunkRow) => ({
          ...chunkRow,
          documentKey: chunkRow.documentKey ?? paper.documentKey,
          sourceType: chunkRow.sourceType ?? deps.sourceType ?? 'mineru-markdown',
        })).filter((chunkRow) => canonicalDocumentKey(chunkRow.documentKey) === canonicalDocumentKey(paper.documentKey));
        const ev = evidenceResponse(sectionChunks, response.maxTokens ?? 3600, excluded, {
          truncated: Boolean(response.truncated),
        });
        const offsetChunks = Number.isInteger(response.offsetChunks) ? response.offsetChunks : 0;
        const totalChunks = Number.isInteger(response.totalChunks) ? response.totalChunks : offsetChunks + sectionChunks.length;
        const returnedCount = ev.evidence.length;
        const truncated = Boolean(response.truncated || ev.truncated);
        const hasMore = Boolean(response.hasMore || (offsetChunks + returnedCount < totalChunks) || (ev.truncated && returnedCount < sectionChunks.length));
        const nextOffsetChunks = hasMore
          ? ((ev.truncated && returnedCount < sectionChunks.length)
            ? offsetChunks + returnedCount
            : (Number.isInteger(response.nextOffsetChunks) ? response.nextOffsetChunks : offsetChunks + returnedCount))
          : null;
        return {
          found: Boolean(response.found),
          node: response.node ?? null,
          evidence: ev.evidence,
          totalChunks,
          offsetChunks,
          nextOffsetChunks,
          hasMore,
          truncated,
          ...(ev.message ? { message: ev.message } : {}),
        };
      }
      if (name === 'read_paper_figure') {
        if (!response.raw) return response;
        const raw = response.raw;
        const caption = text(raw.caption);
        const tableText = text(raw.tableText);
        const type = text(raw.type) || 'image';
        const evidenceKind = raw.evidenceKind || (type === 'table' ? 'table' : 'image');
        const resolvedPageIndex = Number.isInteger(raw.pageIndex) && raw.pageIndex >= 0
          ? raw.pageIndex
          : Number.isInteger(raw.pageNumber) && raw.pageNumber >= 1
            ? raw.pageNumber - 1
            : response.pageNumber != null
              ? response.pageNumber - 1
              : null;
        const resolvedPageNumber = resolvedPageIndex != null ? resolvedPageIndex + 1 : response.pageNumber;
        const computedBlockId = text(raw.blockId) || response.blockId || (resolvedPageNumber ? `page-${resolvedPageNumber}-figure` : 'figure');
        const textParts = [];
        if (caption) textParts.push(`Caption: ${caption}`);
        if (tableText && tableText !== caption) textParts.push(`Table:\n${tableText}`);
        const combinedText = textParts.join('\n\n') || text(raw.note) || `${type} (${computedBlockId})`;
        const ev = evidenceResponse([{
          documentKey: paper.documentKey,
          paperId: paper.paperId,
          paperTitle: raw.paperTitle || paper.title,
          sourceType: 'mineru-markdown',
          chunkId: `figure:${computedBlockId}`,
          blockId: computedBlockId,
          pageIndex: resolvedPageIndex,
          evidenceKind,
          text: combinedText,
          channels: ['figure'],
        }], 2000, excluded);

        let imageAttached = false;
        let imageNote = text(raw.note);
        if (args.includeImage === true && raw.imageAvailable && typeof raw.base64 === 'string' && raw.base64) {
          if (supportsVision && attachedFigureImages < MAX_FIGURE_IMAGES_PER_TURN) {
            attachedFigureImages += 1;
            const mimeType = text(raw.mimeType) || 'image/png';
            pendingImages.push({
              mimeType,
              dataUrl: `data:${mimeType};base64,${raw.base64}`,
              paperId: paper.paperId,
              blockId: computedBlockId,
              pageNumber: resolvedPageNumber,
              caption: trimToTokens(caption, 120),
            });
            imageAttached = true;
            imageNote = '图像已附带至下一轮视觉输入。';
          } else if (!supportsVision) {
            imageNote = '当前模型未启用视觉能力，仅返回图注与解析文本。';
          } else {
            imageNote = `单次问答最多附带 ${MAX_FIGURE_IMAGES_PER_TURN} 张图表图像，已仅返回图注与解析文本。`;
          }
        }
        const mappedPaper = registry.registerPaper(paper);
        return {
          available: true,
          found: true,
          paperId: paper.paperId,
          paperRef: mappedPaper?.paperRef ?? null,
          blockId: computedBlockId,
          pageNumber: resolvedPageNumber,
          type,
          evidenceKind,
          caption: trimToTokens(caption, 280),
          hasTableText: Boolean(tableText),
          imageAvailable: Boolean(raw.imageAvailable),
          imageAttached,
          ...(imageNote ? { note: imageNote } : {}),
          ...ev,
        };
      }
      if (name === 'get_paper_graph_neighbors') {
        if (!response.available || !response.raw) {
          return {
            available: false,
            reason: 'graph-unavailable',
            paperId: paper.paperId,
            citations: { cites: [], citedBy: [] },
            semanticNeighbors: [],
            customRelations: [],
            coAuthors: [],
            linkedNotes: [],
            neighbors: [],
            truncated: false,
          };
        }
        const raw = response.raw;
        const limit = response.limit;
        const mapNeighborPaper = (item) => {
          if (!item || typeof item !== 'object') return null;
          const id = canonicalDocumentKey(item.paperId || item.id || item.documentKey || '');
          if (!id || !visible(id, excluded)) return null;
          const mapped = registry.registerPaper({
            paperId: id,
            documentKey: item.documentKey || `native-library:${id}`,
            title: item.title,
          });
          return {
            paperRef: mapped?.paperRef ?? null,
            paperId: id,
            title: item.title ?? '',
            year: item.year ?? null,
            ...(item.matchedByDoi !== undefined ? { matchedByDoi: Boolean(item.matchedByDoi) } : {}),
            ...(item.similarity !== undefined ? { similarity: Number(item.similarity) || 0 } : {}),
            ...(item.isBridge !== undefined ? { isBridge: Boolean(item.isBridge) } : {}),
            ...(Array.isArray(item.sharedAuthors) ? { sharedAuthors: item.sharedAuthors } : {}),
          };
        };
        const cites = (raw.citations?.cites ?? []).map(mapNeighborPaper).filter(Boolean).slice(0, limit);
        const citedBy = (raw.citations?.citedBy ?? []).map(mapNeighborPaper).filter(Boolean).slice(0, limit);
        const semanticNeighbors = (raw.semanticNeighbors ?? []).map(mapNeighborPaper).filter(Boolean).slice(0, limit);
        const coAuthors = (raw.coAuthors ?? []).map(mapNeighborPaper).filter(Boolean).slice(0, limit);
        const customRelations = (raw.customRelations ?? []).filter((rel) => {
          if (!rel || typeof rel !== 'object') return false;
          if (rel.neighborPaper) {
            return Boolean(mapNeighborPaper(rel.neighborPaper));
          }
          const targetNode = text(rel.targetNodeId);
          if (targetNode.startsWith('paper:')) {
            return visible(targetNode.slice('paper:'.length), excluded);
          }
          return true;
        }).slice(0, limit).map((rel) => ({
          id: rel.id,
          direction: rel.direction,
          label: rel.label,
          description: rel.description ?? null,
          targetNodeId: rel.targetNodeId,
          ...(rel.neighborPaper ? { neighborPaper: mapNeighborPaper(rel.neighborPaper) } : {}),
        }));
        const linkedNotes = args.includeNotes === true && includeNotesTool
          ? (raw.linkedNotes ?? []).slice(0, limit)
          : [];
        const flatNeighbors = [
          ...cites.map((item) => ({ relation: 'cites', ...item })),
          ...citedBy.map((item) => ({ relation: 'citedBy', ...item })),
          ...semanticNeighbors.map((item) => ({ relation: 'semantic', ...item })),
          ...coAuthors.map((item) => ({ relation: 'coAuthor', ...item })),
          ...customRelations.map((rel) => ({
            relation: 'custom',
            label: rel.label,
            direction: rel.direction,
            paperId: rel.neighborPaper?.paperId ?? null,
            paperRef: rel.neighborPaper?.paperRef ?? null,
            title: rel.neighborPaper?.title ?? rel.targetNodeId,
          })),
        ];
        const targetMapped = registry.registerPaper(paper);
        const payload = {
          available: true,
          paper: {
            paperRef: targetMapped?.paperRef ?? null,
            paperId: paper.paperId,
            title: raw.paper?.title ?? paper.title ?? '',
            year: raw.paper?.year ?? null,
          },
          citations: { cites, citedBy },
          semanticNeighbors,
          customRelations,
          coAuthors,
          linkedNotes,
          neighbors: flatNeighbors,
        };
        if (estimateTokens(JSON.stringify(payload)) <= 2500) {
          return payload;
        }
        const trimBuckets = [
          () => payload.neighbors,
          () => payload.citations.cites,
          () => payload.citations.citedBy,
          () => payload.semanticNeighbors,
          () => payload.coAuthors,
          () => payload.customRelations,
          () => payload.linkedNotes,
        ];
        let trimmed = false;
        while (estimateTokens(JSON.stringify(payload)) > 2500) {
          let removedAny = false;
          for (const getList of trimBuckets) {
            const list = getList();
            if (list.length > 0) {
              list.pop();
              removedAny = true;
              trimmed = true;
              if (estimateTokens(JSON.stringify(payload)) <= 2500) break;
            }
          }
          if (!removedAny) break;
        }
        return trimmed
          ? { ...payload, truncated: true, message: '图谱邻域结果已截断；请缩小查询范围或降低 limit。' }
          : payload;
      }
      if (name === 'lookup_references') {
        return boundedMetadata({ ...response, references: response.references.map((ref) => {
          const matched = ref.paperId && resolve(ref.paperId);
          const inScope = matched && visible(matched.documentKey, excluded);
          const mapped = inScope && registry.registerPaper(matched);
          return { ...ref, inLibrary: Boolean(ref.inLibrary || ref.paperId), inScopePaperRef: mapped?.paperRef ?? null };
        }) }, 'references');
      }
      const rows = (response?.slices ?? []).map((slice) => ({
        ...slice, documentKey: slice.documentKey ?? anchor?.documentKey ?? paper.documentKey,
        sourceType: slice.sourceType ?? anchor?.sourceType,
        sectionPath: slice.sectionPath ?? response.sectionPath,
      })).filter((slice) => canonicalDocumentKey(slice.documentKey) === canonicalDocumentKey(paper.documentKey)
        && (name !== 'read_paper_pages' || (Number.isInteger(slice.pageIndex)
          && slice.pageIndex >= response.pageStart - 1 && slice.pageIndex <= response.pageEnd - 1)));
      const pageTokenCap = name === 'read_paper_pages' ? (response?.tokenCap ?? 2700) : 1700;
      return evidenceResponse(rows, pageTokenCap, excluded, {
        truncated: response?.truncated ?? false,
        ...(name === 'read_paper_pages' ? { pageStart: response.pageStart, pageEnd: response.pageEnd } : {}),
      });
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') throw abortError();
      return { error: 'TOOL_FAILED', message: '只读检索失败，请换用其他检索方式。' };
    }
  }

  return {
    registry, execute, executeTool: execute,
    close, dispose: close,
    drainPendingImages,
    getToolDefinitions: () => getToolDefinitions({
      scopeMode,
      includeNotes: includeNotesTool,
      includeFigure: includeFigureTool,
      includeGraph: includeGraphTool,
      includeLongDocTools: includeLongDocToolsOption,
      isLongDocument: turnIsLongDocument,
      outlinePreferred: turnOutlinePreferred,
      pageCount: turnPageCount,
    }),
  };
}

module.exports = { createQaRetrievalToolbox, getToolDefinitions };
