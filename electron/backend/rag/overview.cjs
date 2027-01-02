'use strict';

/**
 * On-demand, resumable document overview. Estimation and execution share a pure plan.
 * Only committed summaries satisfy dependencies. The scheduler owns all model retries.
 * Export writes Tiptap JSON with paperquay:// anchors to the local note store.
 */

const { isOpenAiReasoningModel } = require('../openAiRequestBuilder.cjs');
const { computeStructureFingerprint } = require('./structureRecovery.cjs');
const {
  DOC_OVERVIEW_EXCLUDED_SUBROLES,
  buildOverviewSynthesisPlan,
  normalizeOverviewGranularity,
  resolveCrossGranularityRollup,
  DEFAULT_DOC_OVERVIEW_INPUT_TOKEN_BUDGET,
} = require('./overviewPlanner.cjs');
const {
  buildSlimOverviewChapters,
  buildSummaryCacheLookup,
  computeFirstBodyPage,
  hydrateOverviewChapterCard,
} = require('./summaryCache.cjs');
const { isCorruptedSummaryText } = require('../prompts/jsonHelpers.cjs');
const crypto = require('node:crypto');
const { openAiChat } = require('../openAiTransport.cjs');
const {
  OVERVIEW_DOC_TYPES,
  buildLongDocChapterGroupPrompt,
  buildLongDocDocumentOverviewPrompt,
  buildLongDocNodeSummaryPrompt,
  formatNodePageRange,
  normalizeOverviewDocType,
  parseAndNormalizeDocumentOverviewResponse,
  parseAndNormalizeNodeSummaryResponse,
  resolveNodeOneBasedPages,
} = require('../prompts/summaryPrompt.cjs');
const { estimateTextTokens, trimTextToTokenBudget } = require('../prompts/tokenBudget.cjs');
const { cleanString, pickChatText } = require('../utils.cjs');
const { parseMarkdownToTiptap } = require('../../../src/shared/markdownToTiptap.cjs');
const {
  appendNoteAnchorBlocks,
  normalizeAnchorPageLabel,
  noteAnchorBlockFromAnchor,
} = require('../../../src/shared/noteAnchorBlocks.cjs');
const { canonicalPaperId, paperIdCandidates } = require('../../../src/shared/paperIdentity.cjs');
const {
  OVERVIEW_CONCURRENCY_DEFAULT,
  OVERVIEW_CONCURRENCY_MAX,
  OVERVIEW_CONCURRENCY_MIN,
} = require('../../../src/shared/appSettingsContract.cjs');

const OVERVIEW_PROGRESS_EVENT = 'paperquay://overview-progress';
const DEFAULT_OVERVIEW_CONCURRENCY = OVERVIEW_CONCURRENCY_DEFAULT;
const MIN_OVERVIEW_CONCURRENCY = OVERVIEW_CONCURRENCY_MIN;
const MAX_OVERVIEW_CONCURRENCY = OVERVIEW_CONCURRENCY_MAX;
const DEFAULT_OUTLINE_PAGE_LIMIT = 500;
const MAX_OUTLINE_NODES = 5_000;
const MAX_SECTION_INPUT_TOKENS = 6_000;
const DEFAULT_OVERVIEW_TIMEOUT_MS = 120_000;
const NODE_PROMPT_OVERHEAD_TOKENS = 320;
const DOC_OVERVIEW_PROMPT_OVERHEAD_TOKENS = 420;
const ESTIMATED_LEAF_OUTPUT_TOKENS = 350;
const ESTIMATED_CHAPTER_OUTPUT_TOKENS = 450;
const ESTIMATED_DOC_OVERVIEW_OUTPUT_TOKENS = 900;
const DEFAULT_EXCLUDED_OVERVIEW_ROLES = Object.freeze(['references', 'index']);
const SYNTHESIS_MODES = Object.freeze(['full', 'executive_only', 'selected_chapters', 'repair_corrupted']);
const DEFAULT_NODE_MAX_OUTPUT_TOKENS = 4096;
const DEFAULT_DOC_MAX_OUTPUT_TOKENS = 6144;
const REASONING_NODE_MAX_OUTPUT_TOKENS = 6144;
const REASONING_DOC_MAX_OUTPUT_TOKENS = 8192;
const MAX_CORRUPTION_RETRIES = 2;
const ROLLUP_ESTIMATED_INPUT_PER_CHILD = 160;
const SLOT_B_PREFACE_MAX_TOKENS = 800;

/** @typedef {'user_pause'|'external_cancel'|'fatal_error'|'source_changed'|'flush_failed'} StopReason */
/** @typedef {{ controller: AbortController, requestId: string, documentKey: string, canonicalDocId: string, sourceType: string, stopReason?: StopReason, fatalError?: any }} ActiveRun */
/** @typedef {Record<string, any>} Row */
/** @typedef {ReturnType<typeof buildOverviewSynthesisPlan>} Plan */
/** @type {Map<string, ActiveRun>} */
const activeOverviewControllers = new Map();
/** @type {Map<string, string>} */
const activeOverviewByDocument = new Map();

function normalizeSynthesisMode(value) {
  const mode = cleanString(value).toLowerCase();
  if (SYNTHESIS_MODES.includes(/** @type {any} */ (mode))) return mode;
  return 'full';
}

function activeDocSlotKey(documentKey, sourceType) {
  const canon = canonicalPaperId(documentKey) || cleanString(documentKey);
  const src = cleanString(sourceType) || 'default';
  return `${canon}::${src}`;
}

function getActiveOverviewRequestId(documentKey, sourceType) {
  const canon = canonicalPaperId(documentKey) || cleanString(documentKey);
  if (!canon) return null;
  const src = cleanString(sourceType);
  if (src) {
    const exact = activeOverviewByDocument.get(activeDocSlotKey(canon, src));
    if (exact && activeOverviewControllers.has(exact)) return exact;
  }
  for (const active of activeOverviewControllers.values()) {
    if (active.canonicalDocId === canon && (!src || !active.sourceType || active.sourceType === src)) {
      return active.requestId;
    }
  }
  return null;
}

/**
 * Create a coded error whose message starts with `<CODE>:` so codes survive Electron IPC.
 * @param {string} code
 * @param {string} message
 * @returns {Error & { code: string }}
 */
function createOverviewError(code, message) {
  /** @type {Error & { code: string }} */
  const error = /** @type {any} */ (new Error(`${code}: ${message}`));
  error.code = code;
  return error;
}

/**
 * Normalize excludedDocumentKeys (Set or string[]) into a Set containing both raw and
 * canonical/prefixed candidate forms so ADR-0003 checks never miss `native-library:` variants.
 * @param {Iterable<string> | null | undefined} excludedDocumentKeys
 * @returns {Set<string>}
 */
function buildExcludedKeySet(excludedDocumentKeys) {
  /** @type {Set<string>} */
  const set = new Set();
  if (!excludedDocumentKeys) return set;
  for (const raw of excludedDocumentKeys) {
    const cleaned = cleanString(raw);
    if (!cleaned) continue;
    set.add(cleaned);
    for (const candidate of paperIdCandidates(cleaned)) {
      set.add(candidate);
    }
  }
  return set;
}

/**
 * Check whether `documentKey` is excluded under ADR-0003.
 * @param {unknown} documentKey
 * @param {Iterable<string> | null | undefined} excludedDocumentKeys
 * @returns {boolean}
 */
function isDocumentExcluded(documentKey, excludedDocumentKeys) {
  const key = cleanString(documentKey);
  if (!key) return false;
  const excluded = buildExcludedKeySet(excludedDocumentKeys);
  if (excluded.size === 0) return false;
  if (excluded.has(key)) return true;
  return paperIdCandidates(key).some((candidate) => excluded.has(candidate));
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function clampInteger(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(num)));
}

/**
 * Normalize excluded role set.
 * @param {unknown} excludeRoles
 * @returns {Set<string>}
 */
function normalizeExcludedRoles(excludeRoles) {
  const list = Array.isArray(excludeRoles) ? excludeRoles : DEFAULT_EXCLUDED_OVERVIEW_ROLES;
  return new Set(
    list
      .map((item) => cleanString(item).toLowerCase())
      .filter(Boolean),
  );
}

/**
 * Detect whether a collection of outline nodes uses 0-based `pageStart`/`pageEnd`
 * coordinates (as returned by `ragStore.getDocumentOutlineTree` / `rag_nodes`).
 * @param {Array<Record<string, any>> | null | undefined} nodes
 * @returns {boolean}
 */
function detectZeroBasedOutlineNodes(nodes) {
  if (!Array.isArray(nodes) || nodes.length === 0) return false;
  return nodes.some((node) => {
    if (!node || typeof node !== 'object') return false;
    if (
      (node.pageStartIndex !== null && node.pageStartIndex !== undefined && Number.isInteger(Number(node.pageStartIndex)))
      || (node.pageIndex !== null && node.pageIndex !== undefined && Number.isInteger(Number(node.pageIndex)))
      || (node.page_start !== null && node.page_start !== undefined && Number.isInteger(Number(node.page_start)))
    ) {
      return true;
    }
    if (node.pageStart !== null && node.pageStart !== undefined && node.pageStart !== '') {
      const rawStart = Number(node.pageStart);
      if (Number.isInteger(rawStart)) {
        if (rawStart === 0) return true;
        if (node.pageNumber !== null && node.pageNumber !== undefined && node.pageNumber !== '') {
          const rawPageNum = Number(node.pageNumber);
          if (Number.isInteger(rawPageNum) && rawPageNum === rawStart + 1) return true;
        }
      }
    }
    return false;
  });
}

/**
 * Safely parse JSON string or pass through object.
 * @param {unknown} value
 * @returns {Record<string, any> | null}
 */
function parseJsonSafely(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return /** @type {Record<string, any>} */ (value);
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? /** @type {Record<string, any>} */ (parsed)
      : null;
  } catch {
    return null;
  }
}

/**
 * Load all outline nodes from `ragStore.getDocumentOutlineTree` (with graceful legacy fallback
 * and pagination when `hasMore` is true).
 *
 * @param {{
 *   ragStore: any;
 *   documentKey: string;
 *   sourceType?: string;
 *   exactPhysicalKey?: boolean;
 *   excludedDocumentKeys?: string[];
 * }} params
 */
async function loadFullDocumentOutline({ ragStore, documentKey, sourceType, excludedDocumentKeys, exactPhysicalKey = false }) {
  const empty = {
    documentKey, sourceType, sourceRevision: undefined, sourceSignature: undefined,
    structureFingerprint: '', truncated: false, origin: 'persisted',
    document: null,
    nodes: /** @type {Array<Record<string, any>>} */ ([]),
    totalCount: 0,
    hasMore: false,
    nextOffset: null,
    structureSource: 'none',
    structureConfidence: 0,
    isLongDocument: false,
    outlinePreferred: false,
    pageCount: 0,
    docType: normalizeOverviewDocType('paper'),
  };

  if (!ragStore || typeof ragStore.getDocumentOutlineTree !== 'function') {
    return empty;
  }

  /** @type {Array<Record<string, any>>} */
  const allNodes = [];
  /** @type {Set<string>} */
  const seenNodeIds = new Set();
  let offset = 0;
  /** @type {Record<string, any> | null} */
  let firstResponse = null;

  let truncated = false;
  while (allNodes.length < MAX_OUTLINE_NODES) {
    const page = await Promise.resolve(ragStore.getDocumentOutlineTree({
      documentKey,
      ...(sourceType ? { sourceType } : {}),
      exactPhysicalKey,
      offset,
      limit: DEFAULT_OUTLINE_PAGE_LIMIT,
      ...(Array.isArray(excludedDocumentKeys) && excludedDocumentKeys.length
        ? { excludedDocumentKeys }
        : {}),
    }));

    if (!page || typeof page !== 'object') break;
    const key = cleanString(page.documentKey || page.document?.documentKey) || documentKey;
    const type = cleanString(page.sourceType || page.document?.sourceType) || sourceType;
    if ((exactPhysicalKey && (key !== documentKey || type !== sourceType))
        || (firstResponse && (page.sourceRevision !== firstResponse.sourceRevision
          || page.sourceSignature !== firstResponse.sourceSignature))) {
      throw sourceChanged();
    }
    if (firstResponse && page.structureFingerprint !== firstResponse.structureFingerprint) {
      throw structureChanged();
    }
    if (!firstResponse) {
      firstResponse = page;
      documentKey = key;
      sourceType = type;
      exactPhysicalKey = true;
    }
    truncated = Boolean(page.hasMore || page.truncated);

    const batchNodes = Array.isArray(page.nodes) ? page.nodes : [];
    let added = 0;
    for (const node of batchNodes) {
      if (!node || typeof node !== 'object') continue;
      const nodeId = cleanString(node.nodeId);
      if (nodeId && seenNodeIds.has(nodeId)) continue;
      if (nodeId) seenNodeIds.add(nodeId);
      allNodes.push(node);
      added += 1;
    }

    if (!page.hasMore || added === 0) break;
    const nextOffset = Number(page.nextOffset);
    if (Number.isInteger(nextOffset) && nextOffset > offset) {
      offset = nextOffset;
    } else {
      offset += batchNodes.length;
    }
  }

  let documentMeta = firstResponse?.document ?? null;
  if (!documentMeta && typeof ragStore.getDocumentStructureMeta === 'function') {
    try {
      documentMeta = await Promise.resolve(ragStore.getDocumentStructureMeta({
        documentKey, exactPhysicalKey,
        ...(sourceType ? { sourceType } : {}),
        ...(Array.isArray(excludedDocumentKeys) && excludedDocumentKeys.length
          ? { excludedDocumentKeys }
          : {}),
      }));
    } catch {
      documentMeta = null;
    }
  }

  return {
    documentKey: cleanString(firstResponse?.documentKey || documentMeta?.documentKey) || documentKey,
    sourceType: cleanString(firstResponse?.sourceType || documentMeta?.sourceType) || sourceType,
    sourceRevision: firstResponse?.sourceRevision ?? documentMeta?.sourceRevision,
    sourceSignature: firstResponse?.sourceSignature ?? documentMeta?.sourceSignature,
    structureFingerprint: cleanString(firstResponse?.structureFingerprint),
    origin: 'persisted',
    truncated: truncated || Number(firstResponse?.totalCount) > allNodes.length,
    document: documentMeta,
    nodes: allNodes,
    totalCount: Number(firstResponse?.totalCount) || allNodes.length,
    hasMore: false,
    nextOffset: null,
    structureSource: cleanString(firstResponse?.structureSource ?? documentMeta?.structureSource) || 'none',
    structureConfidence: Number(firstResponse?.structureConfidence ?? documentMeta?.structureConfidence) || 0,
    isLongDocument: Boolean(firstResponse?.isLongDocument ?? documentMeta?.isLongDocument),
    outlinePreferred: Boolean(firstResponse?.outlinePreferred ?? documentMeta?.outlinePreferred),
    pageCount: Math.max(0, Math.trunc(Number(firstResponse?.pageCount ?? documentMeta?.pageCount) || 0)),
    docType: normalizeOverviewDocType(firstResponse?.docType ?? documentMeta?.docType),
  };
}

/**
 * Legacy read fallback for documents without a persisted chapter plan.
 *
 * @param {Array<Record<string, any>>} rawNodes
 * @param {Set<string>} excludedRoles
 */
function partitionOutlineNodes(rawNodes, excludedRoles) {
  /** @type {Array<Record<string, any>>} */
  const eligible = [];

  for (const node of Array.isArray(rawNodes) ? rawNodes : []) {
    if (!node || typeof node !== 'object') continue;
    const nodeId = cleanString(node.nodeId);
    if (!nodeId) continue;
    const role = cleanString(node.role).toLowerCase() || 'body';
    if (excludedRoles.has(role)) continue;
    eligible.push({
      ...node,
      nodeId,
      parentNodeId: cleanString(node.parentNodeId) || null,
      depth: Number.isFinite(Number(node.depth)) ? Math.max(1, Math.trunc(Number(node.depth))) : 1,
      ordinal: Number.isFinite(Number(node.ordinal)) ? Math.trunc(Number(node.ordinal)) : eligible.length,
      role,
    });
  }

  eligible.sort((left, right) => {
    if (left.ordinal !== right.ordinal) return left.ordinal - right.ordinal;
    if (left.depth !== right.depth) return left.depth - right.depth;
    return left.nodeId.localeCompare(right.nodeId);
  });

  /** @type {Map<string, Record<string, any>>} */
  const byId = new Map(eligible.map((node) => [node.nodeId, node]));
  const topLevelChapters = eligible.filter(node => !node.parentNodeId || !byId.has(node.parentNodeId));
  return { eligible, byId, topLevelChapters };
}

function sourceChanged() {
  return createOverviewError('OVERVIEW_SOURCE_CHANGED', 'The indexed source changed. Estimate again.');
}

function structureChanged() {
  return createOverviewError('OVERVIEW_STRUCTURE_CHANGED', 'The document outline changed. Estimate again.');
}

function noOutline() {
  return createOverviewError('OVERVIEW_NO_OUTLINE_NODES', 'No eligible outline with readable content.');
}

function sourceMismatch(expected, actual) {
  return (expected.sourceRevision != null && expected.sourceRevision !== actual?.sourceRevision)
    || (expected.expectedSourceSignature != null
      && expected.expectedSourceSignature !== (actual?.sourceSignature ?? ''));
}

function physicalSource(outline, request) {
  const type = cleanString(outline.sourceType || outline.document?.sourceType || request.sourceType);
  return {
    documentKey: cleanString(outline.documentKey || outline.document?.documentKey) || request.documentKey,
    sourceType: type && type !== 'auto' ? type : 'mineru-markdown',
    sourceRevision: outline.sourceRevision ?? outline.document?.sourceRevision,
    sourceSignature: outline.sourceSignature ?? outline.document?.sourceSignature,
    exactPhysicalKey: true,
  };
}

// Some persisted tree readers only expose the signature through the index status.
async function resolvePhysicalSource(ragStore, outline, request) {
  const source = physicalSource(outline, request);
  if (source.sourceSignature == null && typeof ragStore?.getDocumentIndexStatus === 'function'
      && typeof ragStore?.getDocumentOverviewOutlinePreview === 'function' && outline.nodes.length) {
    const status = await ragStore.getDocumentIndexStatus(source);
    source.sourceSignature = status?.sourceSignature;
  }
  return source;
}

async function loadGenerationOutline(params, request, signal) {
  const { ragStore } = params;
  const hasPreview = typeof ragStore?.getDocumentOverviewOutlinePreview === 'function';
  const preview = hasPreview
    ? await ragStore.getDocumentOverviewOutlinePreview(request)
    : null;
  let outline = preview?.origin === 'persisted'
    ? preview
    : (preview ? { ...preview, nodes: [] } : await loadFullDocumentOutline({ ragStore, ...request }));
  const source = await resolvePhysicalSource(ragStore, preview ?? outline, request);
  if (sourceMismatch(params, source)) throw sourceChanged();
  const { sourceSignature, ...physical } = source;
  const lock = { ...physical, expectedSourceSignature: sourceSignature };
  if (isDocumentExcluded(lock.documentKey, request.excludedDocumentKeys)
      || preview?.unavailableReason === 'excluded') {
    throw createOverviewError('RAG_DOCUMENT_EXCLUDED', 'Document excluded from RAG.');
  }
  if (!outline.nodes.length && typeof ragStore?.ensureDocumentStructure === 'function') {
    signal.throwIfAborted();
    const result = await ragStore.ensureDocumentStructure({ ...lock, docType: params.docType });
    if (result?.status === 'no_chunks') throw noOutline();
    if (result?.status === 'blocked') {
      const code = {
        excluded: 'RAG_DOCUMENT_EXCLUDED', paper_missing: 'RAG_DOCUMENT_EXCLUDED',
        paused: 'rag_source_paused', ambiguous: 'MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW',
        source_missing: 'rag_source_missing',
      }[result.reason] || 'OVERVIEW_SOURCE_CHANGED';
      throw createOverviewError(code, 'Document structure recovery blocked.');
    }
    if (!['written', 'already_present'].includes(result?.status)) throw sourceChanged();
    outline = await loadFullDocumentOutline({ ragStore, ...request, ...lock });
    const current = await resolvePhysicalSource(ragStore, outline, lock);
    if (sourceMismatch(lock, current) || sourceMismatch(params, current)
        || current.documentKey !== lock.documentKey || current.sourceType !== lock.sourceType) {
      throw sourceChanged();
    }
    lock.sourceRevision = current.sourceRevision;
    lock.expectedSourceSignature = current.sourceSignature;
  }
  return { outline: { ...outline, sourceSignature: lock.expectedSourceSignature }, lock };
}

function fingerprintOf(outline) {
  const source = outline.structureSource || outline.document?.structureSource || 'none';
  return outline.structureFingerprint || computeStructureFingerprint(outline.nodes, source);
}

/**
 * Load cached node summaries safely (zero error on legacy/mock stores without `getCachedNodeSummaries`).
 * @param {any} ragStore
 * @param {{ documentKey: string; sourceType?: string; modelKey?: string; sourceSignature?: string; exactPhysicalKey?: boolean }} request
 * @returns {Promise<Array<Record<string, any>>>}
 */
async function loadCachedNodeSummariesSafe(ragStore, request) {
  if (!ragStore || typeof ragStore.getCachedNodeSummaries !== 'function') return [];
  try {
    const rows = await Promise.resolve(ragStore.getCachedNodeSummaries(request));
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

/**
 * A legacy fingerprintless summary is compatible only when its recorded `docType`
 * matches the target `plan.docType` and the entire input tree preserves original
 * single-node semantics without unread direct body text on synthesis parents.
 *
 * Also integrates `rag_node_summary_cache` for exact fingerprint reuse and
 * cross-granularity `rollup_from_cached` detection while strictly rejecting corrupted summaries.
 *
 * @param {Plan} plan
 * @param {Map<string, Row>} nodeById
 * @param {string} modelKey
 * @param {boolean} forceRegenerate
 * @param {string | null} legacyDocType
 * @param {Array<Record<string, any>>} [cacheEntries]
 * @param {string} [sourceSignature]
 */
function computePlanReuseState(
  plan,
  nodeById,
  modelKey,
  forceRegenerate,
  legacyDocType,
  cacheEntries = [],
  sourceSignature = '',
) {
  const reusable = new Set();
  /** @type {Map<string, Row>} */
  const reusableSummaryByUnitId = new Map();
  /** @type {Map<string, { reuseKind: 'rollup_from_cached'; zeroLlmProjection: boolean; sourceCacheEntries: Array<Record<string, any>> }>} */
  const rollupByUnitId = new Map();
  const legacyCompatible = new Set();
  const legacyDocTypeMatches = legacyDocType !== null && legacyDocType === plan.docType;

  // Filter cache entries to healthy entries matching modelKey, docType, and sourceSignature (when recorded).
  const healthyCacheEntries = [];
  /** @type {Map<string, Record<string, any>>} */
  const exactCacheByFp = new Map();
  for (const entry of Array.isArray(cacheEntries) ? cacheEntries : []) {
    if (!entry || typeof entry !== 'object') continue;
    if (cleanString(entry.modelKey) !== modelKey) continue;
    if (sourceSignature && cleanString(entry.sourceSignature) && cleanString(entry.sourceSignature) !== sourceSignature) {
      continue;
    }
    const parsed = entry.parsedSummary && typeof entry.parsedSummary === 'object' ? entry.parsedSummary : null;
    const summaryText = cleanString(parsed?.summary) || cleanString(entry.summaryText);
    if (!summaryText || isCorruptedSummaryText(summaryText)) continue;
    const fp = cleanString(entry.unitFingerprint);
    if (fp && !exactCacheByFp.has(fp)) {
      exactCacheByFp.set(fp, entry);
    }
    if (normalizeOverviewDocType(entry.docType) === plan.docType) {
      healthyCacheEntries.push(entry);
    }
  }

  for (const unit of [...plan.units].sort((a, b) => b.depth - a.depth)) {
    const node = nodeById.get(unit.primaryNodeId);
    const children = unit.childUnitIds;
    const hasDirectText = Boolean(unit.hasDirectText || unit.directChunkCount > 0 || unit.directTokens > 0);
    if (legacyDocTypeMatches && (
      unit.inputKind === 'leaf'
      || (unit.inputKind === 'synthesis' && !hasDirectText && children.every(id => legacyCompatible.has(id)))
    )) {
      legacyCompatible.add(unit.unitId);
    }
    if (forceRegenerate) continue;

    const fingerprint = cleanString(node?.summaryInputFingerprint);
    const nodeSummary = cleanString(node?.summaryText) || cleanString(node?.summaryPreview);
    const isLegacyFingerprintlessReadyNode = Boolean(
      node?.summaryStatus === 'ready' && nodeSummary && !fingerprint,
    );

    // 1. Exact cache hit in `rag_node_summary_cache` (preserves keyPoints / keyEquationsOrTables across granularities).
    // Skip cache override for legacy fingerprintless ready nodes so legacy docType & direct-text rules stay authoritative (D25/D26).
    const cachedExact = isLegacyFingerprintlessReadyNode ? null : exactCacheByFp.get(unit.unitFingerprint);
    if (cachedExact && children.every((id) => reusable.has(id))) {
      const parsed = cachedExact.parsedSummary && typeof cachedExact.parsedSummary === 'object'
        ? cachedExact.parsedSummary
        : null;
      reusable.add(unit.unitId);
      reusableSummaryByUnitId.set(unit.unitId, {
        summary: cleanString(parsed?.summary) || cleanString(cachedExact.summaryText),
        summaryText: cleanString(cachedExact.summaryText) || cleanString(parsed?.summary),
        keyPoints: Array.isArray(parsed?.keyPoints) ? parsed.keyPoints : [],
        keyEquationsOrTables: Array.isArray(parsed?.keyEquationsOrTables) ? parsed.keyEquationsOrTables : [],
        pageRange: cleanString(parsed?.pageRange) || unit.pageRange || '',
        formattedText: cleanString(cachedExact.summaryText) || cleanString(parsed?.summary),
      });
      continue;
    }

    // 2. Fallback to `rag_nodes` persisted summary (strictly rejecting corrupted summaries).
    if (node?.summaryStatus === 'ready'
        && nodeSummary
        && !isCorruptedSummaryText(nodeSummary)
        && cleanString(node.summaryModelKey) === modelKey
        && (fingerprint ? fingerprint === unit.unitFingerprint : legacyCompatible.has(unit.unitId))
        && children.every(id => reusable.has(id))) {
      reusable.add(unit.unitId);
      reusableSummaryByUnitId.set(unit.unitId, {
        summary: nodeSummary,
        summaryText: nodeSummary,
        keyPoints: [],
        keyEquationsOrTables: [],
        pageRange: unit.pageRange || '',
        formattedText: nodeSummary,
      });
      continue;
    }

    // 3. Cross-granularity rollup from finer-grained cached entries in `rag_node_summary_cache`.
    if (!isLegacyFingerprintlessReadyNode && healthyCacheEntries.length > 0 && unit.readMode !== 'children_synthesis') {
      const rollup = resolveCrossGranularityRollup(unit, healthyCacheEntries, nodeById);
      if (rollup.reuseKind === 'rollup_from_cached') {
        rollupByUnitId.set(unit.unitId, /** @type {any} */ (rollup));
        if (rollup.zeroLlmProjection) {
          const single = rollup.sourceCacheEntries[0];
          const parsed = single?.parsedSummary && typeof single.parsedSummary === 'object'
            ? single.parsedSummary
            : null;
          reusable.add(unit.unitId);
          reusableSummaryByUnitId.set(unit.unitId, {
            summary: cleanString(parsed?.summary) || cleanString(single?.summaryText),
            summaryText: cleanString(single?.summaryText) || cleanString(parsed?.summary),
            keyPoints: Array.isArray(parsed?.keyPoints) ? parsed.keyPoints : [],
            keyEquationsOrTables: Array.isArray(parsed?.keyEquationsOrTables) ? parsed.keyEquationsOrTables : [],
            pageRange: unit.pageRange || cleanString(parsed?.pageRange) || '',
            formattedText: cleanString(single?.summaryText) || cleanString(parsed?.summary),
            projectedFromCache: true,
          });
        }
      }
    }
  }
  return { reusable, reusableSummaryByUnitId, rollupByUnitId };
}

function hasCompletedOverviewPayload(parsed) {
  if (!parsed || typeof parsed !== 'object') return false;
  return Boolean(
    cleanString(parsed.executiveSummary)
    || (Array.isArray(parsed.chapters) && parsed.chapters.length > 0),
  );
}

function isOverviewPayloadStale(rawOverview, dbStatus, currentStructureFingerprint) {
  if (rawOverview && typeof rawOverview === 'object' && rawOverview._staleOverview === true) return true;
  if (cleanString(dbStatus).toLowerCase() === 'stale') return true;
  const savedFp = cleanString(rawOverview?.structureFingerprint);
  if (savedFp && currentStructureFingerprint && savedFp !== currentStructureFingerprint) return true;
  return false;
}

function stripInternalOverviewMeta(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  if (!hasCompletedOverviewPayload(parsed)) return null;
  if (!('_pendingDocumentGroups' in parsed) && !('_staleOverview' in parsed) && !('_legacyNodeDocType' in parsed)) {
    return parsed;
  }
  const {
    _pendingDocumentGroups: _ignoredGroups,
    _staleOverview: _ignoredStale,
    _legacyNodeDocType: _ignoredLegacyDocType,
    ...rest
  } = parsed;
  return rest;
}

function computeReusableDocumentGroups(plan, rawOverview, reusableUnits, modelKey, forceRegenerate) {
  /** @type {Map<string, Row>} */
  const reusableGroups = new Map();
  if (forceRegenerate || !plan.documentGroupUnits.length || !rawOverview || typeof rawOverview !== 'object') {
    return reusableGroups;
  }
  const saved = rawOverview._pendingDocumentGroups && typeof rawOverview._pendingDocumentGroups === 'object'
    ? rawOverview._pendingDocumentGroups
    : null;
  if (!saved) return reusableGroups;

  const sortedGroups = [...plan.documentGroupUnits].sort((a, b) => a.level - b.level || a.ordinal - b.ordinal);
  for (const group of sortedGroups) {
    const entry = saved[group.groupId];
    if (!entry || typeof entry !== 'object') continue;
    if (cleanString(entry.unitFingerprint) !== group.unitFingerprint) continue;
    if (cleanString(entry.modelKey) !== modelKey) continue;
    if (!cleanString(entry.summary)) continue;
    const inputsReady = group.level === 1
      ? group.inputUnitIds.every((id) => reusableUnits.has(id))
      : group.inputUnitIds.every((id) => reusableGroups.has(id));
    if (!inputsReady) continue;
    reusableGroups.set(group.groupId, {
      ...entry,
      ...group,
      nodeId: group.groupId,
      summary: cleanString(entry.summary),
      keyPoints: Array.isArray(entry.keyPoints) ? entry.keyPoints : [],
      keyEquationsOrTables: Array.isArray(entry.keyEquationsOrTables) ? entry.keyEquationsOrTables : [],
    });
  }
  return reusableGroups;
}

function serializeDocumentGroupCheckpoint(baseOverview, groupSummaries, modelKey, options = {}) {
  /** @type {Record<string, any>} */
  const pendingGroups = {};
  for (const [groupId, entry] of groupSummaries.entries()) {
    if (!entry || !cleanString(entry.summary) || !cleanString(entry.unitFingerprint)) continue;
    pendingGroups[groupId] = {
      groupId,
      level: entry.level,
      unitFingerprint: entry.unitFingerprint,
      modelKey,
      title: entry.title,
      pageStart: entry.pageStart ?? null,
      pageEnd: entry.pageEnd ?? null,
      pageRange: entry.pageRange || '',
      summary: entry.summary,
      keyPoints: Array.isArray(entry.keyPoints) ? entry.keyPoints : [],
      keyEquationsOrTables: Array.isArray(entry.keyEquationsOrTables) ? entry.keyEquationsOrTables : [],
    };
  }
  const cleanedBase = stripInternalOverviewMeta(baseOverview);
  const base = cleanedBase ? { ...cleanedBase } : {};
  const hasCompleted = Boolean(cleanedBase);
  if (hasCompleted && options.stale === true) {
    base._staleOverview = true;
  }
  const legacyDocType = cleanString(options.legacyNodeDocType);
  if (legacyDocType) {
    base._legacyNodeDocType = legacyDocType;
  }
  if (Object.keys(pendingGroups).length > 0) {
    base._pendingDocumentGroups = pendingGroups;
    return JSON.stringify(base);
  }
  return (hasCompleted || Boolean(legacyDocType)) ? JSON.stringify(base) : null;
}

function prepareOverview(
  params,
  outline,
  modelKey,
  structureFingerprint = fingerprintOf(outline),
  cacheEntries = [],
) {
  const doc = outline.document;
  const plan = buildOverviewSynthesisPlan({
    nodes: outline.nodes,
    granularity: normalizeOverviewGranularity(params.granularity),
    docType: normalizeOverviewDocType(params.docType || outline.docType || doc?.docType),
    excludeRoles: [...normalizeExcludedRoles(params.excludeRoles)],
    sourceSignature: outline.sourceSignature || '',
    structureFingerprint,
    pageCount: outline.pageCount ?? doc?.pageCount ?? 0,
    zeroBasedPages: detectZeroBasedOutlineNodes(outline.nodes),
    maxDocumentOverviewInputTokens: params.maxDocumentOverviewInputTokens,
  });
  const nodeById = new Map(outline.nodes.map(node => [node.nodeId, node]));
  const rawSavedOverview = parseJsonSafely(doc?.overviewJson);
  const overviewStale = isOverviewPayloadStale(rawSavedOverview, doc?.overviewStatus, structureFingerprint);
  const cleanedOverview = stripInternalOverviewMeta(rawSavedOverview);
  const parsedOverview = overviewStale ? null : cleanedOverview;
  const staleOverview = overviewStale ? cleanedOverview : null;
  const legacyReadyNodeIds = outline.nodes
    .filter(node => node?.summaryStatus === 'ready'
      && (cleanString(node.summaryText) || cleanString(node.summaryPreview))
      && !isCorruptedSummaryText(cleanString(node.summaryText) || cleanString(node.summaryPreview))
      && !cleanString(node.summaryInputFingerprint))
    .map(node => node.nodeId);
  const rawStoredDocType = cleanString(
    rawSavedOverview?._legacyNodeDocType ?? cleanedOverview?.docType ?? doc?.docType,
  );
  const legacyDocType = rawStoredDocType ? normalizeOverviewDocType(rawStoredDocType) : null;
  const { reusable, reusableSummaryByUnitId, rollupByUnitId } = computePlanReuseState(
    plan,
    nodeById,
    modelKey,
    params.forceRegenerate === true,
    legacyDocType,
    cacheEntries,
    outline.sourceSignature || '',
  );
  const reusableGroups = computeReusableDocumentGroups(
    plan, rawSavedOverview, reusable, modelKey, params.forceRegenerate === true,
  );
  const pendingNodeCount = plan.units.length - reusable.size;
  const legacyOverviewDocTypeRaw = cleanString(
    rawSavedOverview?._legacyNodeDocType ?? parsedOverview?.docType ?? doc?.docType,
  );
  const overviewPlanMatches = parsedOverview?.planFingerprint
    ? parsedOverview.planFingerprint === plan.planFingerprint
    : Boolean(legacyOverviewDocTypeRaw && normalizeOverviewDocType(legacyOverviewDocTypeRaw) === plan.docType);
  const executiveCorrupted = Boolean(
    parsedOverview?.executiveSummary && isCorruptedSummaryText(parsedOverview.executiveSummary),
  );
  const completeness = cleanString(parsedOverview?.completeness) || (parsedOverview ? 'full' : '');
  const alreadyReady = Boolean(plan.units.length && !pendingNodeCount && doc?.overviewStatus === 'ready'
    && parsedOverview && !overviewStale && !executiveCorrupted
    && completeness !== 'executive_only' && completeness !== 'partial'
    && cleanString(doc.overviewModelKey ?? parsedOverview.modelKey) === modelKey
    && overviewPlanMatches
    && (!parsedOverview.structureFingerprint || !structureFingerprint
      || parsedOverview.structureFingerprint === structureFingerprint));
  return {
    plan, structureFingerprint, reusable, reusableSummaryByUnitId, rollupByUnitId,
    reusableGroups, pendingNodeCount, parsedOverview, staleOverview, overviewStale,
    legacyDocType, legacyReadyNodeIds, executiveCorrupted, alreadyReady,
  };
}

/**
 * Compute reasoning-aware estimated output token range (`low` / `high`).
 * @param {number} baseOutputTokens
 * @param {string} modelKey
 * @param {boolean} overviewLowReasoning
 */
function computeEstimatedOutputTokenRange(baseOutputTokens, modelKey, overviewLowReasoning) {
  const base = Math.max(0, Math.trunc(Number(baseOutputTokens) || 0));
  if (base === 0) return { low: 0, high: 0 };
  if (isReasoningBudgetModel({ model: modelKey })) {
    if (overviewLowReasoning === true) {
      return { low: Math.round(base * 1.3), high: Math.round(base * 2.0) };
    }
    return { low: Math.round(base * 1.7), high: Math.round(base * 4.1) };
  }
  return { low: Math.round(base * 0.85), high: Math.round(base * 1.15) };
}

/**
 * @typedef {{
 *   ragStore: any, documentKey: string, sourceType?: string, docType?: string, modelKey?: string,
 *   excludedDocumentKeys?: string[], excludeRoles?: string[], forceRegenerate?: boolean,
 *   sourceRevision?: number, expectedSourceSignature?: string, granularity?: 'compact'|'standard'|'detailed',
 *   maxDocumentOverviewInputTokens?: number, overviewLowReasoning?: boolean,
 *   synthesisMode?: 'full'|'executive_only'|'selected_chapters'|'repair_corrupted',
 *   targetChapterIds?: string[]
 * }} OverviewRequest
 */

/** @param {OverviewRequest & { includeCompleted?: boolean }} params */
async function estimateDocumentOverview(params) {
  const documentKey = cleanString(params?.documentKey);
  if (!documentKey) throw createOverviewError('OVERVIEW_INVALID_ARGS', 'documentKey is required');
  const modelKey = cleanString(params.modelKey);
  const excluded = isDocumentExcluded(documentKey, params.excludedDocumentKeys);
  const request = {
    documentKey, sourceType: cleanString(params.sourceType) || undefined,
    excludedDocumentKeys: [...buildExcludedKeySet(params.excludedDocumentKeys)],
  };
  const { ragStore } = params;
  const outline = excluded ? { origin: 'unavailable', unavailableReason: 'excluded', nodes: [] }
    : typeof ragStore?.getDocumentOverviewOutlinePreview === 'function'
      ? await ragStore.getDocumentOverviewOutlinePreview(request)
      : await loadFullDocumentOutline({ ragStore, ...request });
  const source = physicalSource(outline, request);
  const unavailable = outline.origin === 'unavailable' ? outline.unavailableReason || 'not_indexed'
    : sourceMismatch(params, source) ? 'source_changed' : undefined;
  const cacheEntries = unavailable || excluded || !modelKey
    ? []
    : await loadCachedNodeSummariesSafe(ragStore, {
        documentKey: source.documentKey,
        sourceType: source.sourceType,
        modelKey,
        sourceSignature: source.sourceSignature || undefined,
        exactPhysicalKey: true,
      });
  const {
    plan, structureFingerprint, reusable, rollupByUnitId, reusableGroups, pendingNodeCount, alreadyReady,
  } = prepareOverview(
    params,
    { ...outline, sourceSignature: source.sourceSignature, nodes: unavailable ? [] : outline.nodes },
    modelKey,
    undefined,
    cacheEntries,
  );
  const totalNodes = plan.units.length;
  const unavailableReason = unavailable || (totalNodes ? undefined
    : plan.excludedNoiseNodeCount || plan.filteredContentCount ? 'all_nodes_filtered' : 'no_eligible_nodes');
  const nodesToEstimate = plan.units.filter(unit => params.includeCompleted || !reusable.has(unit.unitId));
  const needsDocumentCall = totalNodes > 0 && (params.includeCompleted || !alreadyReady);
  let estimatedInputTokens = 0;
  let estimatedOutputTokens = 0;
  for (const unit of nodesToEstimate) {
    const synthesis = unit.inputKind === 'synthesis';
    const rollup = !params.includeCompleted ? rollupByUnitId.get(unit.unitId) : null;
    if (rollup && !rollup.zeroLlmProjection) {
      const rollupInput = Math.min(500, Math.max(300, rollup.sourceCacheEntries.length * ROLLUP_ESTIMATED_INPUT_PER_CHILD));
      estimatedInputTokens += NODE_PROMPT_OVERHEAD_TOKENS + rollupInput;
    } else {
      estimatedInputTokens += NODE_PROMPT_OVERHEAD_TOKENS + unit.estimatedInputTokens;
    }
    estimatedOutputTokens += synthesis ? ESTIMATED_CHAPTER_OUTPUT_TOKENS : ESTIMATED_LEAF_OUTPUT_TOKENS;
  }
  const groups = plan.documentGroupUnits;
  const groupsToEstimate = needsDocumentCall
    ? groups.filter((group) => params.includeCompleted || !reusableGroups.has(group.groupId))
    : [];
  if (needsDocumentCall) {
    for (const group of groupsToEstimate) {
      estimatedInputTokens += group.estimatedInputTokens + DOC_OVERVIEW_PROMPT_OVERHEAD_TOKENS;
      estimatedOutputTokens += ESTIMATED_CHAPTER_OUTPUT_TOKENS;
    }
    const finalCount = groups.length
      ? groups.filter(group => group.level === groups.at(-1).level).length
      : (plan.narrativeBodyUnits?.length || plan.topLevelUnits.length);
    estimatedInputTokens += finalCount * 420 + DOC_OVERVIEW_PROMPT_OVERHEAD_TOKENS;
    estimatedOutputTokens += ESTIMATED_DOC_OVERVIEW_OUTPUT_TOKENS;
  }
  const remainingDocumentCalls = needsDocumentCall ? groupsToEstimate.length + 1 : 0;
  const outputRange = computeEstimatedOutputTokenRange(
    estimatedOutputTokens,
    modelKey,
    params.overviewLowReasoning === true,
  );
  const rollupFromCachedCount = rollupByUnitId.size;
  return {
    ok: !excluded, excluded, ...(excluded ? { code: 'RAG_DOCUMENT_EXCLUDED' } : {}),
    documentKey: source.documentKey, sourceType: source.sourceType, docType: plan.docType,
    sourceRevision: source.sourceRevision, sourceSignature: source.sourceSignature,
    structureFingerprint, outlineOrigin: outline.origin, truncated: Boolean(outline.truncated), unavailableReason,
    granularity: plan.granularity, planFingerprint: plan.planFingerprint, plannedChapters: plan.plannedChapters,
    filteredContentCount: plan.filteredContentCount,
    filteredNoiseCount: plan.excludedNoiseNodeCount,
    emptySkippedNodeCount: plan.emptySkippedNodeCount,
    documentGroupCount: groups.length, excludedNoiseNodeCount: plan.excludedNoiseNodeCount,
    pageCount: outline.pageCount ?? 0,
    totalNodes,
    totalSynthesisTasks: totalNodes,
    chapterCount: plan.topLevelUnits.length,
    topLevelChapterCount: plan.topLevelUnits.length,
    leafCount: plan.leaves.length,
    leafUnitCount: plan.leaves.length,
    chapterRollupCount: plan.parents.length,
    rollupFromCachedCount,
    completedNodeCount: reusable.size, pendingNodeCount, estimatedInputTokens, estimatedOutputTokens,
    estimatedOutputTokensLow: outputRange.low,
    estimatedOutputTokensHigh: outputRange.high,
    estimatedTotalTokens: estimatedInputTokens + estimatedOutputTokens,
    estimatedCalls: nodesToEstimate.length + remainingDocumentCalls,
    modelKey, alreadyReady,
  };
}

/**
 * Pause an active overview generation job by `requestId` or `{ requestId?, documentKey?, sourceType? }`.
 * @param {string | { requestId?: string; documentKey?: string; sourceType?: string }} requestIdOrOpts
 * @returns {{ paused: boolean; requestId: string; documentKey?: string }}
 */
function pauseDocumentOverview(requestIdOrOpts) {
  const isObj = Boolean(requestIdOrOpts && typeof requestIdOrOpts === 'object');
  const key = cleanString(isObj ? /** @type {any} */ (requestIdOrOpts).requestId : requestIdOrOpts);
  const documentKey = cleanString(isObj ? /** @type {any} */ (requestIdOrOpts).documentKey : '');
  const sourceType = cleanString(isObj ? /** @type {any} */ (requestIdOrOpts).sourceType : '');

  if (key) {
    const active = activeOverviewControllers.get(key);
    if (active) {
      active.stopReason ??= 'user_pause';
      active.controller.abort();
      return { paused: true, requestId: key, ...(active.documentKey ? { documentKey: active.documentKey } : {}) };
    }
  }

  if (documentKey) {
    const matchedRequestId = getActiveOverviewRequestId(documentKey, sourceType);
    if (matchedRequestId) {
      const active = activeOverviewControllers.get(matchedRequestId);
      if (active) {
        active.stopReason ??= 'user_pause';
        active.controller.abort();
        return { paused: true, requestId: matchedRequestId, documentKey: active.documentKey };
      }
    }
  }

  return { paused: false, requestId: key, ...(documentKey ? { documentKey } : {}) };
}

/**
 * Extract usage tokens from an OpenAI-compatible response, falling back to deterministic
 * estimates when a gateway or mock omits the `usage` object.
 *
 * @param {any} response
 * @param {Array<{ role: string; content: string }>} messages
 * @param {string} responseText
 * @returns {{ promptTokens: number; completionTokens: number; totalTokens: number }}
 */
function extractResponseUsage(response, messages, responseText) {
  const usage = response?.usage && typeof response.usage === 'object' ? response.usage : null;
  const rawPrompt = Number(usage?.prompt_tokens ?? usage?.input_tokens ?? usage?.promptTokens);
  const rawCompletion = Number(usage?.completion_tokens ?? usage?.output_tokens ?? usage?.completionTokens);
  const promptTokens = Number.isFinite(rawPrompt) && rawPrompt >= 0
    ? Math.trunc(rawPrompt)
    : estimateTextTokens(messages.map((m) => m.content).join('\n'));
  const completionTokens = Number.isFinite(rawCompletion) && rawCompletion >= 0
    ? Math.trunc(rawCompletion)
    : estimateTextTokens(responseText);
  const rawTotal = Number(usage?.total_tokens ?? usage?.totalTokens);
  const totalTokens = Number.isFinite(rawTotal) && rawTotal >= (promptTokens + completionTokens)
    ? Math.trunc(rawTotal)
    : promptTokens + completionTokens;
  return { promptTokens, completionTokens, totalTokens };
}

/**
 * Read a node's section text from `ragStore.readDocumentSection`, paginating if needed
 * up to `MAX_SECTION_INPUT_TOKENS` and formatting chunk/page groundings cleanly.
 *
 * @returns {Promise<string>}
 */
async function readNodeSectionText(ragStore, lock, unit, excludedDocumentKeys, signal, maxTokens = MAX_SECTION_INPUT_TOKENS) {
  if (!ragStore || typeof ragStore.readDocumentSection !== 'function') {
    return cleanString(unit.summaryText || unit.summaryPreview || unit.title);
  }

  /** @type {string[]} */
  const formattedChunks = [];
  let offsetChunks = 0;
  let accumulatedTokens = 0;
  while (accumulatedTokens < maxTokens) {
    signal.throwIfAborted();
    const remainingBudget = Math.max(256, maxTokens - accumulatedTokens);
    const result = await Promise.resolve(ragStore.readDocumentSection({
      ...lock,
      nodeId: unit.primaryNodeId,
      readMode: unit.readMode,
      nodeIds: unit.readMode === 'selected_nodes' ? unit.includedNodeIds : undefined,
      offsetChunks,
      limitChunks: 64,
      maxTokens: remainingBudget,
      ...(excludedDocumentKeys.length ? { excludedDocumentKeys } : {}),
    }));

    const chunks = Array.isArray(result?.chunks) ? result.chunks : [];
    assertCurrentSource(lock, result);

    for (const chunk of chunks) {
      const chunkText = cleanString(chunk?.text ?? chunk?.content);
      if (!chunkText) continue;
      const chunkId = cleanString(chunk?.chunkId ?? chunk?.id);
      const rawPageNum = Number(chunk?.pageNumber);
      const rawPageIdx = Number(chunk?.pageIndex ?? NaN);
      const pageNum = Number.isInteger(rawPageNum) && rawPageNum >= 1
        ? rawPageNum
        : (Number.isInteger(rawPageIdx) && rawPageIdx >= 0 ? rawPageIdx + 1 : null);
      const headerParts = [];
      if (pageNum !== null) headerParts.push(`p. ${pageNum}`);
      if (chunkId) headerParts.push(`chunk:${chunkId}`);
      const block = headerParts.length > 0 ? `[${headerParts.join(' | ')}]\n${chunkText}` : chunkText;
      const blockTokens = estimateTextTokens(block);
      if (formattedChunks.length > 0 && accumulatedTokens + blockTokens > maxTokens) {
        accumulatedTokens = maxTokens;
        break;
      }
      formattedChunks.push(block);
      accumulatedTokens += blockTokens;
    }

    const stoppedByTokenCap = typeof result?.stoppedByTokenCap === 'boolean'
      ? result.stoppedByTokenCap : result?.truncated === true && result?.hasMore !== true;
    if (!result?.hasMore || stoppedByTokenCap || accumulatedTokens >= maxTokens) break;
    const nextOffset = Number(result.nextOffsetChunks);
    if (Number.isInteger(nextOffset) && nextOffset > offsetChunks) {
      offsetChunks = nextOffset;
    } else {
      if (!chunks.length) throw new Error('Section pagination did not advance');
      offsetChunks += chunks.length;
    }
  }

  const joined = formattedChunks.join('\n\n').trim();
  return trimTextToTokenBudget(joined, maxTokens);
}

function assertCurrentSource(lock, result) {
  if (result?.status === 'blocked' || result?.status === 'stale'
      || (result?.sourceRevision != null && lock.sourceRevision != null && result.sourceRevision !== lock.sourceRevision)
      || (result && typeof result === 'object' && 'sourceSignature' in result && lock.expectedSourceSignature != null
        && result.sourceSignature !== lock.expectedSourceSignature)) {
    throw sourceChanged();
  }
  if (result?.structureFingerprint && result.structureFingerprint !== lock.expectedStructureFingerprint) {
    throw structureChanged();
  }
}

function isSourceOrStructureDriftError(error) {
  return /\b(?:rag_source_revision_mismatch|rag_source_attachment_mismatch|OVERVIEW_SOURCE_CHANGED|OVERVIEW_STRUCTURE_CHANGED|RAG_DOCUMENT_EXCLUDED|rag_index_excluded|rag_source_paused|rag_source_missing|MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW)\b/i
    .test([error?.code, error?.message ?? error].join(' '));
}

/**
 * Models that allocate internal thinking/reasoning tokens out of the completion budget
 * and therefore need higher output token caps (RT-P0-7).
 * @param {Record<string, any> | null | undefined} config
 */
function isReasoningBudgetModel(config) {
  const bare = cleanString(config?.model).split('/').pop().toLowerCase();
  if (!bare) return false;
  return isOpenAiReasoningModel(config?.model)
    || /^(?:claude-|gemini-(?:2\.5|3)|deepseek-(?:r1|reasoner|v3|v4)|qwen3|qwq|glm-4)/i.test(bare);
}

/**
 * Models/endpoints that accept the OpenAI-style `reasoning_effort` / `reasoning.effort` parameter.
 * @param {Record<string, any> | null | undefined} config
 */
function supportsReasoningEffortParam(config) {
  const bare = cleanString(config?.model).split('/').pop().toLowerCase();
  if (!bare) return false;
  return isOpenAiReasoningModel(config?.model)
    || /^(?:claude-|gemini-|deepseek-(?:r1|reasoner)|qwq)/i.test(bare);
}

/**
 * Detect whether a chat/responses completion was cut off at the output token ceiling.
 * @param {any} response
 */
function isChatOutputTruncated(response) {
  return (
    response?.choices?.[0]?.finish_reason === 'length'
    || response?.status === 'incomplete'
  );
}

function buildNodeLlmConfig(llmConfig, { overviewLowReasoning, isDocumentOverview, retryBudgetBoost = false }) {
  const clone = { ...llmConfig };
  if (overviewLowReasoning === true && supportsReasoningEffortParam(clone)) {
    clone.reasoningEffort = 'low';
  }
  const reasoningBudget = isReasoningBudgetModel(clone);
  const baseCap = isDocumentOverview
    ? (reasoningBudget ? REASONING_DOC_MAX_OUTPUT_TOKENS : DEFAULT_DOC_MAX_OUTPUT_TOKENS)
    : (reasoningBudget ? REASONING_NODE_MAX_OUTPUT_TOKENS : DEFAULT_NODE_MAX_OUTPUT_TOKENS);
  const targetCap = retryBudgetBoost ? Math.min(12288, Math.round(baseCap * 1.5)) : baseCap;
  const presetMax = Number(clone.maxOutputTokens);
  // ALWAYS respect a lower explicit user preset maxOutputTokens so we never trigger HTTP 400 max_tokens errors.
  clone.maxOutputTokens = Number.isFinite(presetMax) && presetMax > 0
    ? Math.min(Math.trunc(presetMax), targetCap)
    : targetCap;
  return clone;
}

/**
 * Execute an overview LLM call with strict truncation/corruption detection and up to 2 retries:
 * - Attempt 0: standard reasoning-aware cap + `responseFormat: { type: 'json_object' }`, strict JSON object required.
 * - Retry 1: raised cap within user preset ceiling + concise JSON reminder, `json_object` still active.
 * - Retry 2: downgrade without `responseFormat: { type: 'json_object' }` + concise reminder (still rejects
 *   truncation, empty text, `{...` / `[...]` / `[0,2]` corruption).
 */
async function invokeValidatedOverviewLlm({
  chatFn,
  llmConfig,
  messages,
  overviewLowReasoning,
  isDocumentOverview,
  signal,
  timeoutMs,
  parseFn,
  onUsage,
}) {
  const totalUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  let lastReason = 'empty_or_corrupted_output';
  let lastTurn = 0;

  for (let attempt = 0; attempt <= MAX_CORRUPTION_RETRIES; attempt += 1) {
    signal.throwIfAborted();
    const isRetry1 = attempt === 1;
    const isRetry2 = attempt === 2;
    const config = buildNodeLlmConfig(llmConfig, {
      overviewLowReasoning,
      isDocumentOverview,
      retryBudgetBoost: attempt >= 1,
    });
    const extra = {
      ...(isRetry2 ? {} : { responseFormat: { type: 'json_object' } }),
      signal,
      timeoutMs,
      maxRetries: 0,
    };
    const retryReminder = isRetry1
      ? '\n\nIMPORTANT: The previous response was truncated or invalid JSON. Return one complete, concise valid JSON object only, with no markdown fences and no truncated braces.'
      : isRetry2
        ? '\n\nIMPORTANT: Return a concise, complete summary directly without markdown code fences or truncated JSON fragments.'
        : '';
    const attemptMessages = retryReminder && messages.length > 0 && messages[0]?.role === 'system'
      ? [{ ...messages[0], content: `${messages[0].content}${retryReminder}` }, ...messages.slice(1)]
      : messages;

    const response = await chatFn(config, attemptMessages, extra);
    signal.throwIfAborted();
    const raw = pickChatText(response);
    const callUsage = extractResponseUsage(response, attemptMessages, raw);
    totalUsage.promptTokens += callUsage.promptTokens;
    totalUsage.completionTokens += callUsage.completionTokens;
    totalUsage.totalTokens += callUsage.totalTokens;
    lastTurn = onUsage(callUsage);

    const truncated = isChatOutputTruncated(response);
    const parsed = parseFn(raw, { requireJsonObject: !isRetry2 });
    if (!truncated && parsed.parseValid && !parsed.corrupted) {
      return { parsed, usage: totalUsage, turn: lastTurn };
    }
    lastReason = truncated
      ? 'output_truncated_at_token_limit'
      : (parsed.corrupted ? 'corrupted_json_or_array_leak' : 'invalid_non_object_json');
  }

  throw createOverviewError(
    'OVERVIEW_OUTPUT_CORRUPTED',
    `Overview synthesis failed validation after ${MAX_CORRUPTION_RETRIES + 1} attempts (${lastReason}).`,
  );
}

function isRateLimitError(error) {
  return [429, 503].includes(error?.httpStatus) || /\bHTTP\s+(?:429|503)\b/i.test(error?.message);
}

function isTransientNetworkOr5xxError(error) {
  return [500, 502, 504].includes(error?.httpStatus) || error?.name === 'TimeoutError'
    || error?.retryable === true || [
      'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_SOCKET', 'AGENT_MODEL_TIMEOUT', 'AGENT_MODEL_NETWORK_ERROR',
    ].includes(error?.code);
}

function longestFirst(a, b) {
  const weight = unit => unit.tokenEstimate || unit.chunkCount * 350 || 0;
  return weight(b) - weight(a);
}

function createSectionReader(limit, read) {
  let available = limit;
  const waiting = [];
  return async (unit) => {
    if (available > 0) available -= 1;
    else await new Promise(resolve => waiting.push(resolve));
    try {
      return await read(unit);
    } finally {
      if (waiting.length) waiting.shift()();
      else available += 1;
    }
  };
}

/**
 * One scheduler for the outline DAG, each reduction layer, and the final call.
 * Only the dispatch loop starts batches. Workers, timers and the single writer
 * signal changes to that loop, so no wake-up can start a second source check.
 */
async function runAdaptiveDagOverviewQueue({
  active, params, plan, activeUnits = null, skipDocumentSynthesis = false,
  reusable, reusableGroups = new Map(), targetConcurrency, checkSource, execute, persistBatch, committed,
}) {
  const { controller } = active;
  const { signal } = controller;
  const { nowImpl = Date.now, randomImpl = Math.random, launchStaggerMs = 50, flushIntervalMs = 400 } = params;
  let effectiveConcurrency = targetConcurrency;
  let slowStartWindow = launchStaggerMs > 0 ? Math.min(8, targetConcurrency) : targetConcurrency;
  let rateLimitEpoch = 0;
  let epochSuccessCount = 0;
  let cooldownUntil = 0;
  const retries = new Map();
  const inFlight = new Set();
  const writeBuffer = [];
  const pendingChildrenCount = new Map();
  const states = new Map();
  const readyQueue = [];
  const targetUnits = Array.isArray(activeUnits) ? activeUnits : plan.units;
  const targetUnitIds = new Set(targetUnits.map((u) => u.unitId));
  let remaining = targetUnits.filter((u) => !reusable.has(u.unitId)).length;
  let flushTask;
  let flushDue = false;
  let flushTimer;
  let rampTimer;
  let cooldownTimer;
  let wake;
  const notify = () => wake?.();
  const metrics = () => ({
    effectiveConcurrency, targetConcurrency, inFlight: inFlight.size,
    rateLimited: cooldownUntil > nowImpl() || effectiveConcurrency < targetConcurrency,
  });
  const batchSize = () => effectiveConcurrency <= 1 ? 1 : Math.min(8, Math.max(2, Math.ceil(effectiveConcurrency / 4)));

  for (const unit of targetUnits) {
    if (reusable.has(unit.unitId)) {
      states.set(unit, 'committed');
      continue;
    }
    const count = unit.childUnitIds.filter((id) => targetUnitIds.has(id) && !reusable.has(id)).length;
    pendingChildrenCount.set(unit.unitId, count);
    states.set(unit, 'pending');
    if (!count) readyQueue.push(unit);
  }
  readyQueue.sort(longestFirst);

  function stopTimers() {
    clearTimeout(rampTimer);
    clearTimeout(cooldownTimer);
    clearTimeout(flushTimer);
    notify();
  }
  function fail(error, reason = 'fatal_error') {
    if (isSourceOrStructureDriftError(error)) reason = 'source_changed';
    if (reason === 'source_changed' || !active.fatalError
        || (reason === 'flush_failed' && active.stopReason !== 'source_changed')) active.stopReason = reason;
    active.fatalError ??= error;
    controller.abort();
    notify();
  }
  function ramp() {
    if (signal.aborted || slowStartWindow >= targetConcurrency) return;
    rampTimer = setTimeout(() => {
      slowStartWindow += 1;
      notify();
      ramp();
    }, launchStaggerMs);
  }
  function retry(unit, error, dispatchEpoch) {
    if (isSourceOrStructureDriftError(error)) return false;
    const limited = isRateLimitError(error);
    const status = error?.httpStatus ?? Number(/\bHTTP\s+(\d{3})\b/i.exec(error?.message)?.[1]);
    if (!limited && ((status >= 400 && status < 500) || !isTransientNetworkOr5xxError(error))) return false;
    const attempts = retries.get(unit) ?? { limited: 0, transient: 0 };
    retries.set(unit, attempts);
    if (limited && dispatchEpoch === rateLimitEpoch) {
      rateLimitEpoch += 1;
      effectiveConcurrency = Math.max(1, Math.floor(effectiveConcurrency / 2));
      epochSuccessCount = 0;
      clearTimeout(rampTimer);
      slowStartWindow = targetConcurrency;
    }
    const attempt = limited ? ++attempts.limited : ++attempts.transient;
    if (attempt > (limited ? 3 : 2)) return false;
    const delay = Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0
      ? error.retryAfterMs : Math.round(Math.min(30000, 1000 * 2 ** (attempt - 1)) * (0.75 + randomImpl() * 0.5));
    cooldownUntil = Math.max(cooldownUntil, nowImpl() + delay);
    states.set(unit, 'pending');
    readyQueue.unshift(unit);
    return true;
  }

  function commit(entry) {
    const { unit } = entry;
    if (states.get(unit) !== 'buffered') return;
    states.set(unit, 'committed');
    remaining -= 1;
    committed(entry, metrics());
    if (unit.parentUnitId && pendingChildrenCount.has(unit.parentUnitId)) {
      const id = unit.parentUnitId;
      const count = pendingChildrenCount.get(id) - 1;
      pendingChildrenCount.set(id, count);
      if (count === 0) {
        readyQueue.unshift(plan.byId.get(id));
        notify();
      }
    }
  }

  function flushPendingSummaries() {
    if (flushTask || !writeBuffer.length) return flushTask;
    clearTimeout(flushTimer);
    flushTimer = undefined;
    flushDue = false;
    const batch = writeBuffer.splice(0, batchSize());
    flushTask = persistBatch(batch, commit).catch(error => {
      for (const { unit } of batch) {
        if (states.get(unit) !== 'committed') states.set(unit, 'failed');
      }
      fail(error, 'flush_failed');
    }).finally(() => {
      flushTask = undefined;
      notify();
    });
    return flushTask;
  }

  function scheduleFlush() {
    if (!writeBuffer.length || flushTask || signal.aborted) return;
    if (flushDue || writeBuffer.length >= batchSize() || (!inFlight.size && !readyQueue.length)) {
      flushPendingSummaries();
    } else if (!flushTimer) {
      flushTimer = setTimeout(() => {
        flushDue = true;
        scheduleFlush();
      }, flushIntervalMs);
    }
  }

  async function dispatch(unit, dispatchEpoch) {
    states.set(unit, 'running');
    try {
      const entry = await execute(unit, () => dispatchEpoch !== rateLimitEpoch || cooldownUntil > nowImpl());
      if (signal.aborted) return;
      if (!entry) {
        // A sibling was rate limited while this job waited for a section read.
        states.set(unit, 'pending');
        readyQueue.unshift(unit);
        return;
      }
      if (dispatchEpoch === rateLimitEpoch) {
        epochSuccessCount += 1;
        if (epochSuccessCount >= Math.min(12, Math.max(4, effectiveConcurrency))
            && effectiveConcurrency < targetConcurrency) {
          effectiveConcurrency += 1;
          epochSuccessCount = 0;
        }
      }
      states.set(unit, 'buffered');
      writeBuffer.push(entry);
    } catch (error) {
      if (!signal.aborted && retry(unit, error, dispatchEpoch)) return;
      states.set(unit, 'failed');
      if (!signal.aborted || isSourceOrStructureDriftError(error)) fail(error);
    }
  }

  // A single cancellable sleep handles an entire burst. A later 429 can extend
  // the deadline while this sleep is outstanding, never shorten it.
  let sleeping = false;
  function waitForCooldown() {
    if (sleeping) return;
    const deadline = cooldownUntil;
    const delay = Math.max(0, deadline - nowImpl());
    const resumed = () => {
      sleeping = false;
      if (cooldownUntil === deadline && (params.sleepImpl || delay <= 2147483647)) cooldownUntil = 0;
      notify();
    };
    sleeping = true;
    if (params.sleepImpl) {
      Promise.resolve(params.sleepImpl(delay, signal)).then(resumed, error => {
        if (!signal.aborted) fail(error);
      });
    } else {
      cooldownTimer = setTimeout(resumed, Math.min(delay, 2147483647));
    }
  }

  async function runLayer() {
    while (!signal.aborted && (remaining || inFlight.size || flushTask)) {
      scheduleFlush();
      const capacity = Math.min(effectiveConcurrency, slowStartWindow) - inFlight.size;
      if (readyQueue.length && capacity > 0 && cooldownUntil <= nowImpl()) {
        const count = Math.min(capacity, readyQueue.length);
        try {
          await checkSource();
        } catch (error) {
          fail(error, 'source_changed');
          break;
        }
        if (signal.aborted || cooldownUntil > nowImpl()) continue;
        for (let i = 0; i < count && !signal.aborted && inFlight.size < effectiveConcurrency; i += 1) {
          const unit = readyQueue.shift();
          const task = dispatch(unit, rateLimitEpoch).catch(error => fail(error)).finally(() => {
            inFlight.delete(task);
            scheduleFlush();
            notify();
          });
          inFlight.add(task);
        }
        continue;
      }
      if (readyQueue.length && capacity > 0) waitForCooldown();
      if (signal.aborted) break;
      if (!readyQueue.length && !inFlight.size && !flushTask && !writeBuffer.length && remaining) {
        throw new Error('Overview plan has unresolved dependencies');
      }
      await new Promise(resolve => { wake = resolve; });
    }
  }

  signal.addEventListener('abort', stopTimers, { once: true });
  try {
    ramp();
    await runLayer();
    if (!skipDocumentSynthesis) {
      const layers = new Map();
      for (const group of plan.documentGroupUnits) {
        if (reusableGroups.has(group.groupId)) continue;
        if (!layers.has(group.level)) layers.set(group.level, []);
        layers.get(group.level).push(group);
      }
      for (const layer of [...layers.values(), [{ final: true }]]) {
        if (signal.aborted) break;
        remaining = layer.length;
        for (const unit of layer) {
          states.set(unit, 'pending');
          readyQueue.push(unit);
        }
        await runLayer();
      }
    }
  } catch (error) {
    fail(error);
  } finally {
    stopTimers();
    await Promise.allSettled(inFlight);
    await flushTask;
    while (writeBuffer.length && active.stopReason !== 'source_changed' && active.stopReason !== 'flush_failed') {
      await flushPendingSummaries();
    }
    signal.removeEventListener('abort', stopTimers);
  }
  if (active.fatalError) throw active.fatalError;
  signal.throwIfAborted();
}

/**
 * Collect selected top-level chapter units and all of their planned descendant units.
 * @param {Plan} plan
 * @param {string[]} targetChapterIds
 * @returns {Array<Record<string, any>>}
 */
function collectSelectedPlanUnits(plan, targetChapterIds) {
  const requested = new Set(
    (Array.isArray(targetChapterIds) ? targetChapterIds : [])
      .map(cleanString)
      .filter(Boolean),
  );
  if (requested.size === 0) return [];
  /** @type {Set<string>} */
  const includedIds = new Set();
  /** @param {Record<string, any>} unit */
  const addSubtree = (unit) => {
    if (!unit || includedIds.has(unit.unitId)) return;
    includedIds.add(unit.unitId);
    const children = plan.childrenByParent.get(unit.unitId) ?? [];
    for (const child of children) addSubtree(child);
  };
  for (const unit of plan.units) {
    if (requested.has(unit.unitId) || requested.has(unit.primaryNodeId)) {
      addSubtree(unit);
    }
  }
  return plan.units.filter((u) => includedIds.has(u.unitId));
}

/**
 * Build the 4-slot anti-front-matter document synthesis payload (P0-2):
 * - Slot A (<= 4%): 1-line structureInventory metadata
 * - Slot B (<= 12% and <= 800 tok hard cap): preface_abstract intent anchors
 * - Slot C (~25%): all body Part/Chapter skeleton
 * - Slot D (~60%): weighted Group-and-Reduce summaries OR body chapter cards with equal-weight floor
 *
 * @param {{
 *   plan: Plan;
 *   nodeSummaryMap: Map<string, Row>;
 *   groupSummaries: Map<string, Row>;
 *   finalLayer: Array<Record<string, any>>;
 *   documentBudget: number;
 * }} ctx
 */
function buildFourSlotDocumentSynthesisPayload({
  plan,
  nodeSummaryMap,
  groupSummaries,
  finalLayer,
  documentBudget,
}) {
  const totalBudget = Math.max(840, Math.trunc(documentBudget));
  const slotBMax = Math.min(SLOT_B_PREFACE_MAX_TOKENS, Math.max(120, Math.floor(totalBudget * 0.12)));
  const slotCMax = Math.max(160, Math.floor(totalBudget * 0.25));
  const slotDMax = Math.max(400, Math.floor(totalBudget * 0.60));

  // Slot A: 1-line structural inventory metadata
  const structureInventory = cleanString(plan.structureInventory);

  // Slot B: preface_abstract intent anchor cards, strictly capped at <= 12% and <= 800 tokens
  const prefaceUnits = Array.isArray(plan.prefaceUnits) ? plan.prefaceUnits : [];
  const rawPrefaceCards = prefaceUnits
    .map((u) => unitCard(u, nodeSummaryMap))
    .filter((c) => Boolean(cleanString(c.summary)) && !isCorruptedSummaryText(c.summary));
  const prefaceContext = rawPrefaceCards.length > 0
    ? budgetCards(rawPrefaceCards, slotBMax)
    : [];

  // Slot C: all body chapter skeleton (nodeId, title, pageRange)
  const narrativeBodyUnits = Array.isArray(plan.narrativeBodyUnits) && plan.narrativeBodyUnits.length > 0
    ? plan.narrativeBodyUnits
    : plan.topLevelUnits;
  /** @type {Array<{ nodeId: string; title: string; pageRange: string }>} */
  const chapterSkeleton = [];
  let skeletonTokens = 0;
  for (const unit of narrativeBodyUnits) {
    const item = {
      nodeId: unit.primaryNodeId,
      title: cleanString(unit.title).slice(0, 120),
      pageRange: unit.pageRange || '',
    };
    const itemTokens = estimateTextTokens(JSON.stringify(item));
    if (chapterSkeleton.length > 0 && skeletonTokens + itemTokens > slotCMax) break;
    chapterSkeleton.push(item);
    skeletonTokens += itemTokens;
  }

  // Slot D: Group-and-Reduce summaries or narrative body cards with equal-weight floor per body chapter
  const slotDInputs = finalLayer.length > 0
    ? finalLayer.map((group) => groupSummaries.get(group.groupId)).filter(Boolean)
    : narrativeBodyUnits.map((unit) => unitCard(unit, nodeSummaryMap));
  const chapterSummaries = budgetCardsWithEqualFloor(slotDInputs, slotDMax);

  return {
    structureInventory,
    prefaceContext,
    chapterSkeleton,
    chapterSummaries,
  };
}

/**
 * Budget chapter/group cards with an equal-weight floor per card so short sections never starve
 * major body chapters and huge verbose cards never crowd out later chapters.
 *
 * @param {Array<Record<string, any>>} cards
 * @param {number} budget
 */
function budgetCardsWithEqualFloor(cards, budget) {
  if (!Array.isArray(cards) || cards.length === 0) return [];
  const totalBudget = Math.max(cards.length * 32, Math.trunc(budget));
  const equalFloor = Math.max(48, Math.floor((totalBudget * 0.65) / cards.length));
  const remainingPool = Math.max(0, totalBudget - equalFloor * cards.length);
  const weights = cards.map((card) => {
    const span = (card?.pageStart != null && card?.pageEnd != null)
      ? Math.max(1, Number(card.pageEnd) - Number(card.pageStart) + 1)
      : 1;
    const summaryLen = Math.max(1, estimateTextTokens(cleanString(card?.summary)));
    return Math.max(1, Math.min(summaryLen, span * 120 + summaryLen));
  });
  const totalWeight = weights.reduce((sum, w) => sum + w, 0) || 1;

  return cards.map((raw, index) => {
    const { nodeId, title, pageStart, pageEnd, pageRange, summary, keyPoints, keyEquationsOrTables } = raw;
    const perCardBudget = equalFloor + Math.floor((remainingPool * weights[index]) / totalWeight);
    const metadata = { nodeId, title, pageStart, pageEnd, pageRange };
    const card = { ...metadata, summary, keyPoints, keyEquationsOrTables };
    if (estimateTextTokens(JSON.stringify(card)) <= perCardBudget) return card;
    const available = Math.max(24, perCardBudget - estimateTextTokens(JSON.stringify(metadata)) - 8);
    return { ...metadata, summary: trimTextToTokenBudget(summary, available) };
  });
}

/**
 * Pick up to `maxSamples` evenly stratified body chapters for Stage 1 (`executive_only`) 1-call overview.
 * @param {Array<Record<string, any>>} bodyUnits
 * @param {number} maxSamples
 */
function pickStratifiedSampleUnits(bodyUnits, maxSamples = 6) {
  if (!Array.isArray(bodyUnits) || bodyUnits.length <= maxSamples) return [...(bodyUnits || [])];
  const picked = [];
  const seen = new Set();
  for (let i = 0; i < maxSamples; i += 1) {
    const idx = Math.min(bodyUnits.length - 1, Math.round((i * (bodyUnits.length - 1)) / (maxSamples - 1)));
    const unit = bodyUnits[idx];
    if (unit && !seen.has(unit.unitId)) {
      seen.add(unit.unitId);
      picked.push(unit);
    }
  }
  return picked;
}

/** @param {OverviewRequest & {
 *   expectedStructureFingerprint?: string, overviewLowReasoning?: boolean,
 *   paperTitle?: string, llmConfig?: Row, responseLanguage?: string, concurrency?: number,
 *   requestId?: string, signal?: AbortSignal, timeoutMs?: number,
 *   onProgress?: (event: any) => void,
 *   chatRequestImpl?: (options: any, messages: any, extra?: any) => Promise<any>,
 *   sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>, nowImpl?: () => number,
 *   randomImpl?: () => number, launchStaggerMs?: number, flushIntervalMs?: number,
 *   maxSectionReadConcurrency?: number
 * }} params */
async function generateDocumentOverview(params) {
  const documentKey = cleanString(params?.documentKey);
  if (!documentKey) throw createOverviewError('OVERVIEW_INVALID_ARGS', 'documentKey is required');
  const excludedDocumentKeys = [...buildExcludedKeySet(params.excludedDocumentKeys)];
  if (isDocumentExcluded(documentKey, excludedDocumentKeys)) {
    throw createOverviewError('RAG_DOCUMENT_EXCLUDED', 'Document excluded from RAG.');
  }

  const synthesisMode = normalizeSynthesisMode(params?.synthesisMode);
  const { ragStore, llmConfig = {}, signal: outerSignal } = params;
  const modelKey = cleanString(params.modelKey) || cleanString(llmConfig?.model);
  const requestId = cleanString(params.requestId) || crypto.randomUUID();
  const runId = `overview_${requestId}`;
  const canonicalDocId = canonicalPaperId(documentKey) || documentKey;
  const requestedSourceType = cleanString(params.sourceType);

  // Concurrent double-run guard for the same document (allow replacing the exact same requestId).
  const existingActiveId = getActiveOverviewRequestId(documentKey, requestedSourceType);
  if (existingActiveId && existingActiveId !== requestId) {
    const err = createOverviewError(
      'OVERVIEW_ALREADY_RUNNING',
      `An overview generation job is already active for "${documentKey}" (${existingActiveId}).`,
    );
    /** @type {any} */ (err).activeRequestId = existingActiveId;
    throw err;
  }

  const targetConcurrency = clampInteger(params.concurrency, DEFAULT_OVERVIEW_CONCURRENCY,
    MIN_OVERVIEW_CONCURRENCY, MAX_OVERVIEW_CONCURRENCY);
  const maxReads = clampInteger(params.maxSectionReadConcurrency, 6, 1, Math.min(6, targetConcurrency));
  const timeoutMs = clampInteger(params.timeoutMs, DEFAULT_OVERVIEW_TIMEOUT_MS, 1000, 300000);
  const chatFn = params.chatRequestImpl ?? openAiChat;
  const controller = new AbortController();
  const { signal } = controller;
  /** @type {ActiveRun} */
  const active = {
    controller,
    requestId,
    documentKey,
    canonicalDocId,
    sourceType: requestedSourceType,
  };
  const onOuterAbort = () => {
    active.stopReason ??= 'external_cancel';
    controller.abort();
  };
  if (outerSignal?.aborted) onOuterAbort();
  else outerSignal?.addEventListener('abort', onOuterAbort, { once: true });
  pauseDocumentOverview(requestId);
  activeOverviewControllers.set(requestId, active);
  const initialDocSlot = activeDocSlotKey(canonicalDocId, requestedSourceType || 'default');
  activeOverviewByDocument.set(initialDocSlot, requestId);
  let registeredDocSlot = initialDocSlot;

  let agentRunCreated = false;
  let runningPersisted = false;
  let llmCallsUsed = 0;
  const tokensUsed = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  const unaccounted = { promptTokens: 0, completionTokens: 0 };
  const nodeSummaryMap = new Map();
  const groupSummaries = new Map();
  let skippedNodeCount = 0;
  let pageCount = 0;
  let existingOverview = null;
  let checkpointBaseOverview = null;
  let preserveStaleOverview = false;
  let preservedLegacyNodeDocType = null;
  const remainingLegacyNodeIds = new Set();
  let previousJson = null;
  const supportsSummaryCache = typeof ragStore?.getCachedNodeSummaries === 'function';
  /** @type {Row} */
  let lock = { documentKey, sourceType: params.sourceType || 'mineru-markdown' };
  /** @type {Plan | undefined} */
  let plan;

  async function finalizeAgentRun(status) {
    if (!agentRunCreated || typeof ragStore?.finishAgentRun !== 'function') return;
    try {
      await ragStore.finishAgentRun({ runId, status, finishedAt: Date.now(), ...unaccounted, turns: llmCallsUsed });
    } catch { /* Accounting must not mask a generation error. */ }
  }

  async function appendEvent(event) {
    if (!agentRunCreated || typeof ragStore?.appendAgentRunEvent !== 'function') return;
    try {
      await ragStore.appendAgentRunEvent(event);
      accountEvent(event);
    } catch { /* finishAgentRun accounts for any missing event. */ }
  }
  function accountEvent(event) {
    unaccounted.promptTokens -= event.promptTokens;
    unaccounted.completionTokens -= event.completionTokens;
  }

  /** @returns {Promise<boolean>} */
  async function persistDocumentOverview(overviewStatus, overviewJson) {
    if (typeof ragStore?.saveDocumentOverview !== 'function') return false;
    const saved = await ragStore.saveDocumentOverview({
      ...lock, overviewStatus, overviewJson, overviewModelKey: modelKey, docType: plan.docType,
    });
    assertCurrentSource(lock, saved);
    return true;
  }

  function result(paused, overview, extraFields = {}) {
    const status = cleanString(extraFields.status) || (paused ? 'paused' : 'ready');
    const completeness = cleanString(extraFields.completeness)
      || cleanString(overview?.completeness)
      || (status === 'ready' ? 'full' : 'partial');
    return {
      ok: true, paused, status, overviewStatus: status, requestId, runId,
      synthesisMode, completeness,
      documentKey: lock.documentKey, sourceType: lock.sourceType,
      sourceRevision: lock.sourceRevision, sourceSignature: lock.expectedSourceSignature,
      structureFingerprint: lock.expectedStructureFingerprint,
      docType: plan?.docType ?? normalizeOverviewDocType(params.docType), pageCount,
      granularity: plan?.granularity, planFingerprint: plan?.planFingerprint,
      plannedChapters: plan?.plannedChapters ?? [], documentGroupCount: plan?.documentGroupUnits.length ?? 0,
      totalNodes: plan?.units.length ?? 0, completedNodeCount: nodeSummaryMap.size,
      skippedNodeCount, llmCallsUsed, tokensUsed: { ...tokensUsed }, overview,
      ...(paused && preserveStaleOverview && checkpointBaseOverview ? { staleOverview: checkpointBaseOverview } : {}),
      chapters: !paused && Array.isArray(overview?.chapters) ? overview.chapters
        : plan ? buildPlannedCards(plan, nodeSummaryMap) : [],
    };
  }

  try {
    const loaded = await loadGenerationOutline(params, {
      documentKey, sourceType: cleanString(params.sourceType) || undefined, excludedDocumentKeys,
    }, signal);
    const { outline } = loaded;
    const structureFingerprint = fingerprintOf(outline);
    lock = { ...loaded.lock, expectedStructureFingerprint: structureFingerprint };
    // Re-register active slot with resolved physical sourceType.
    const resolvedDocSlot = activeDocSlotKey(canonicalDocId, lock.sourceType);
    if (resolvedDocSlot !== registeredDocSlot) {
      const conflictId = activeOverviewByDocument.get(resolvedDocSlot);
      if (conflictId && conflictId !== requestId && activeOverviewControllers.has(conflictId)) {
        const err = createOverviewError(
          'OVERVIEW_ALREADY_RUNNING',
          `An overview generation job is already active for "${lock.documentKey}" (${conflictId}).`,
        );
        /** @type {any} */ (err).activeRequestId = conflictId;
        throw err;
      }
      if (activeOverviewByDocument.get(registeredDocSlot) === requestId) {
        activeOverviewByDocument.delete(registeredDocSlot);
      }
      active.sourceType = lock.sourceType;
      active.documentKey = lock.documentKey;
      activeOverviewByDocument.set(resolvedDocSlot, requestId);
      registeredDocSlot = resolvedDocSlot;
    }

    if (params.expectedStructureFingerprint != null && params.expectedStructureFingerprint !== structureFingerprint) {
      throw structureChanged();
    }
    const cacheEntries = modelKey
      ? await loadCachedNodeSummariesSafe(ragStore, {
          documentKey: lock.documentKey,
          sourceType: lock.sourceType,
          modelKey,
          sourceSignature: lock.expectedSourceSignature || undefined,
          exactPhysicalKey: true,
        })
      : [];
    const effectiveForceRegenerate = synthesisMode === 'repair_corrupted'
      ? false
      : params.forceRegenerate === true;
    const prepared = prepareOverview(
      { ...params, forceRegenerate: effectiveForceRegenerate },
      outline,
      modelKey,
      structureFingerprint,
      cacheEntries,
    );
    plan = prepared.plan;
    const {
      reusable, reusableSummaryByUnitId, rollupByUnitId, reusableGroups,
      parsedOverview, staleOverview, overviewStale,
      legacyDocType, legacyReadyNodeIds, executiveCorrupted, alreadyReady,
    } = prepared;
    if (!plan.units.length) throw noOutline();
    existingOverview = parsedOverview;
    checkpointBaseOverview = staleOverview ?? parsedOverview;
    preserveStaleOverview = overviewStale;
    for (const id of legacyReadyNodeIds) remainingLegacyNodeIds.add(id);
    if (remainingLegacyNodeIds.size > 0 && legacyDocType) {
      preservedLegacyNodeDocType = legacyDocType;
    }
    for (const [groupId, groupEntry] of reusableGroups.entries()) {
      groupSummaries.set(groupId, groupEntry);
    }
    previousJson = serializeDocumentGroupCheckpoint(
      checkpointBaseOverview, groupSummaries, modelKey,
      { stale: preserveStaleOverview, legacyNodeDocType: preservedLegacyNodeDocType },
    );
    pageCount = outline.pageCount;
    const paperTitle = cleanString(params.paperTitle) || cleanString(outline.document?.title) || documentKey;
    const promptOptions = {
      paperTitle, docType: plan.docType, responseLanguage: cleanString(params.responseLanguage) || 'Simplified Chinese',
    };
    const zeroLlmProjectionItems = [];
    for (const unit of plan.units) {
      if (reusable.has(unit.unitId)) {
        const cachedEntry = reusableSummaryByUnitId.get(unit.unitId);
        const entry = cachedEntry ?? {
          summary: cleanString(unit.summaryText) || cleanString(unit.summaryPreview),
          keyPoints: [], keyEquationsOrTables: [],
        };
        nodeSummaryMap.set(unit.unitId, entry);
        if (entry.projectedFromCache && supportsSummaryCache) {
          zeroLlmProjectionItems.push({
            unitFingerprint: unit.unitFingerprint,
            modelKey,
            summaryText: entry.formattedText || entry.summary,
            summaryJson: JSON.stringify({
              summary: entry.summary,
              keyPoints: entry.keyPoints ?? [],
              keyEquationsOrTables: entry.keyEquationsOrTables ?? [],
              pageRange: entry.pageRange || unit.pageRange || '',
              includedNodeIds: unit.includedNodeIds,
              absorbedTitles: unit.absorbedTitles ?? [],
            }),
            docType: plan.docType,
            granularity: plan.granularity,
            sourceSignature: lock.expectedSourceSignature || '',
            nodeId: unit.primaryNodeId,
          });
        }
      }
    }
    skippedNodeCount = reusable.size;

    const recordUsage = (callUsage) => {
      const turn = ++llmCallsUsed;
      unaccounted.promptTokens += callUsage.promptTokens;
      unaccounted.completionTokens += callUsage.completionTokens;
      return turn;
    };

    const documentBudget = Number.isFinite(params.maxDocumentOverviewInputTokens)
      ? Math.max(840, Math.trunc(params.maxDocumentOverviewInputTokens)) : DEFAULT_DOC_OVERVIEW_INPUT_TOKEN_BUDGET;

    // ---- Stage 1 (`executive_only`): 1 LLM call from skeleton + stratified body samples, ZERO node writes ----
    if (synthesisMode === 'executive_only') {
      const bodyUnits = Array.isArray(plan.narrativeBodyUnits) && plan.narrativeBodyUnits.length > 0
        ? plan.narrativeBodyUnits
        : plan.topLevelUnits;
      const sampleUnits = pickStratifiedSampleUnits(bodyUnits, 6);
      const sampleBudgetTotal = Math.min(8000, Math.max(1200, Math.floor(documentBudget * 0.6)));
      const perSampleTokens = Math.max(300, Math.floor(sampleBudgetTotal / Math.max(1, sampleUnits.length)));
      const sampleCards = [];
      for (const unit of sampleUnits) {
        signal.throwIfAborted();
        const existingSummary = nodeSummaryMap.get(unit.unitId)?.summary;
        const sampleText = existingSummary
          ? trimTextToTokenBudget(existingSummary, perSampleTokens)
          : (typeof ragStore?.readDocumentSection === 'function'
            ? await readNodeSectionText(ragStore, lock, { ...unit, readMode: 'subtree' }, excludedDocumentKeys, signal, perSampleTokens)
            : cleanString(unit.title));
        sampleCards.push({
          nodeId: unit.primaryNodeId,
          title: unit.title,
          pageStart: unit.pageStart,
          pageEnd: unit.pageEnd,
          pageRange: unit.pageRange || '',
          summary: sampleText || unit.title,
        });
      }
      const prefaceContext = [];
      if (Array.isArray(plan.prefaceUnits) && plan.prefaceUnits.length > 0) {
        const prefaceUnit = plan.prefaceUnits[0];
        const prefaceRaw = nodeSummaryMap.get(prefaceUnit.unitId)?.summary
          || (typeof ragStore?.readDocumentSection === 'function'
            ? await readNodeSectionText(ragStore, lock, { ...prefaceUnit, readMode: 'subtree' }, excludedDocumentKeys, signal, SLOT_B_PREFACE_MAX_TOKENS)
            : '');
        if (prefaceRaw) {
          prefaceContext.push({
            nodeId: prefaceUnit.primaryNodeId,
            title: prefaceUnit.title,
            pageRange: prefaceUnit.pageRange || '',
            summary: trimTextToTokenBudget(prefaceRaw, Math.min(SLOT_B_PREFACE_MAX_TOKENS, Math.floor(documentBudget * 0.12))),
          });
        }
      }
      const chapterSkeleton = bodyUnits.map((u) => ({
        nodeId: u.primaryNodeId,
        title: cleanString(u.title).slice(0, 120),
        pageRange: u.pageRange || '',
      }));
      const execPrompt = buildLongDocDocumentOverviewPrompt({
        ...promptOptions,
        pageCount,
        structureInventory: plan.structureInventory,
        prefaceContext,
        chapterSkeleton,
        chapterSummaries: sampleCards,
      });

      if (typeof ragStore?.createAgentRun === 'function') {
        try {
          await ragStore.createAgentRun({
            runId, sessionId: `overview:${canonicalDocId}`,
            startedAt: Date.now(), status: 'running', model: modelKey, presetId: cleanString(llmConfig?.presetId),
            instruction: `overview:executive_only:${plan.docType}:${lock.documentKey}`,
          });
          agentRunCreated = true;
        } catch {}
      }

      const execRes = await invokeValidatedOverviewLlm({
        chatFn,
        llmConfig,
        messages: execPrompt.messages,
        overviewLowReasoning: params.overviewLowReasoning,
        isDocumentOverview: true,
        signal,
        timeoutMs,
        parseFn: (raw, opts) => parseAndNormalizeDocumentOverviewResponse(raw, {
          ...promptOptions, pageCount, chapterSummaries: buildPlannedCards(plan, nodeSummaryMap), ...opts,
        }),
        onUsage: recordUsage,
      });
      tokensUsed.promptTokens += execRes.usage.promptTokens;
      tokensUsed.completionTokens += execRes.usage.completionTokens;
      tokensUsed.totalTokens += execRes.usage.totalTokens;

      const hydratedChapterCards = buildPlannedCards(plan, nodeSummaryMap);
      const execOverview = {
        ...execRes.parsed,
        version: 2,
        completeness: 'executive_only',
        documentKey: lock.documentKey,
        sourceType: lock.sourceType,
        paperTitle: execRes.parsed.title || paperTitle,
        modelKey,
        generatedAt: Date.now(),
        granularity: plan.granularity,
        planFingerprint: plan.planFingerprint,
        structureFingerprint,
        plannedChapters: plan.plannedChapters,
        chapters: hydratedChapterCards,
      };
      const slimPersisted = {
        ...execOverview,
        chapters: buildSlimOverviewChapters(hydratedChapterCards, { keepInlineFallback: !supportsSummaryCache }),
      };
      // Stage 1 NEVER falsely marks overview_status = 'ready' (always 'paused' until full plan completes).
      await persistDocumentOverview('paused', JSON.stringify(slimPersisted));
      params.onProgress?.({
        phase: 'document', completed: 1, total: 1,
        currentNodeId: null, currentNodeTitle: paperTitle,
        tokensUsed: { ...tokensUsed },
      });
      await finalizeAgentRun('done');
      return result(false, execOverview, { status: 'paused', completeness: 'executive_only' });
    }

    // ---- Scope resolution for `selected_chapters` and `repair_corrupted` ----
    /** @type {Array<Record<string, any>>} */
    let activeUnits = plan.units;
    let skipDocumentSynthesis = false;
    if (synthesisMode === 'selected_chapters') {
      activeUnits = collectSelectedPlanUnits(plan, params.targetChapterIds || []);
      if (activeUnits.length === 0) {
        throw createOverviewError('OVERVIEW_INVALID_ARGS', 'targetChapterIds did not match any planned chapters.');
      }
      skipDocumentSynthesis = true;
    } else if (synthesisMode === 'repair_corrupted') {
      // Only units NOT in `reusable` (corrupted, error, or dependent ancestors) need synthesis.
      // Only run document synthesis if executiveSummary is corrupted/missing while all plan units will be ready.
      const hasHealthyExecutive = Boolean(
        parsedOverview && cleanString(parsedOverview.executiveSummary) && !executiveCorrupted,
      );
      skipDocumentSynthesis = hasHealthyExecutive;
    }

    const pendingActiveUnits = activeUnits.filter((u) => !reusable.has(u.unitId));
    const activeLeaves = activeUnits.filter((u) => !plan.childrenByParent.get(u.unitId)?.length);
    const activeParents = activeUnits.filter((u) => Boolean(plan.childrenByParent.get(u.unitId)?.length));

    // Probe lazily; retain at most one non-empty body and remember empty probes.
    const prefetched = new Map();
    const readSection = createSectionReader(maxReads, unit => {
      if (!prefetched.has(unit)) {
        return readNodeSectionText(ragStore, lock, unit, excludedDocumentKeys, signal, unit.maxReadTokens);
      }
      const text = prefetched.get(unit);
      prefetched.delete(unit);
      return text;
    });
    if (typeof ragStore?.readDocumentSection === 'function') {
      const pendingLeavesNeedingRawRead = activeLeaves
        .filter((unit) => !reusable.has(unit.unitId) && !rollupByUnitId.has(unit.unitId))
        .sort(longestFirst);
      for (const unit of pendingLeavesNeedingRawRead) {
        const text = await readSection(unit);
        signal.throwIfAborted();
        prefetched.set(unit, text);
        if (text) break;
        if (unit === pendingLeavesNeedingRawRead.at(-1)) throw noOutline();
      }
    }
    if (typeof ragStore?.createAgentRun === 'function') {
      try {
        await ragStore.createAgentRun({
          runId, sessionId: `overview:${canonicalDocId}`,
          startedAt: Date.now(), status: 'running', model: modelKey, presetId: cleanString(llmConfig?.presetId),
          instruction: `overview:${synthesisMode}:${plan.docType}:${lock.documentKey}`,
        });
        agentRunCreated = true;
      } catch { /* Optional run accounting. */ }
    }
    signal.throwIfAborted();

    if (zeroLlmProjectionItems.length > 0 && typeof ragStore?.upsertNodeSummaryCacheBatch === 'function') {
      await ragStore.upsertNodeSummaryCacheBatch({
        ...lock,
        items: zeroLlmProjectionItems,
      });
    }

    if (synthesisMode === 'full' && alreadyReady) {
      await finalizeAgentRun('done');
      return result(false, parsedOverview);
    }
    if (synthesisMode === 'repair_corrupted' && pendingActiveUnits.length === 0 && skipDocumentSynthesis) {
      await finalizeAgentRun('done');
      return result(false, parsedOverview, {
        status: outline.document?.overviewStatus === 'ready' ? 'ready' : 'paused',
        completeness: parsedOverview?.completeness || 'full',
      });
    }

    runningPersisted = await persistDocumentOverview('running', previousJson);
    signal.throwIfAborted();

    async function checkSource() {
      if (typeof ragStore?.getDocumentIndexStatus !== 'function') return;
      const status = await ragStore.getDocumentIndexStatus({ ...lock, checkSource: true, requestId });
      if (status === null && (lock.expectedSourceSignature || lock.sourceRevision != null)) throw sourceChanged();
      assertCurrentSource(lock, status);
    }

    const totals = {
      leaf: activeLeaves.length,
      chapter: activeParents.length,
      document: skipDocumentSynthesis ? 0 : plan.estimatedDocumentSynthesisCalls,
    };
    const completed = {
      leaf: activeLeaves.filter(unit => reusable.has(unit.unitId)).length,
      chapter: activeParents.filter(unit => reusable.has(unit.unitId)).length,
      document: skipDocumentSynthesis ? 0 : reusableGroups.size,
    };
    /** @type {Row[] | undefined} */
    let chapterCards;
    /** @type {Row | undefined} */
    let finalEntry;
    let finalMetrics;
    const finalLayer = plan.documentGroupUnits.filter(group => group.level === plan.documentGroupUnits.at(-1).level);

    async function markNodeCorruptedError(unit) {
      if (!unit || unit.final || unit.groupId) return;
      if (typeof ragStore?.saveNodeSummary !== 'function') return;
      try {
        await ragStore.saveNodeSummary({
          ...lock,
          nodeId: unit.primaryNodeId,
          summaryText: null,
          summaryStatus: 'error',
          summaryModelKey: modelKey,
          summaryInputFingerprint: unit.unitFingerprint,
        });
      } catch { /* Preserve original corruption error. */ }
    }

    async function execute(unit, deferred) {
      let prompt;
      let phase;
      if (unit.final || unit.groupId) {
        phase = 'document';
        chapterCards ??= buildPlannedCards(plan, nodeSummaryMap);
        if (unit.final) {
          const fourSlot = buildFourSlotDocumentSynthesisPayload({
            plan,
            nodeSummaryMap,
            groupSummaries,
            finalLayer,
            documentBudget,
          });
          prompt = buildLongDocDocumentOverviewPrompt({
            ...promptOptions,
            pageCount,
            structureInventory: fourSlot.structureInventory,
            prefaceContext: fourSlot.prefaceContext,
            chapterSkeleton: fourSlot.chapterSkeleton,
            chapterSummaries: fourSlot.chapterSummaries,
          });
        } else {
          const inputs = unit.inputUnitIds.map(id => unit.level > 1
            ? groupSummaries.get(id) : unitCard(plan.byId.get(id), nodeSummaryMap));
          prompt = buildLongDocChapterGroupPrompt({
            ...promptOptions, groupId: unit.groupId, groupTitle: unit.title,
            chapterSummaries: budgetCardsWithEqualFloor(inputs, documentBudget),
          });
        }
      } else if (unit.inputKind === 'synthesis') {
        phase = 'chapter';
        const children = plan.childrenByParent.get(unit.unitId).map(child => unitCard(child, nodeSummaryMap));
        let directText = '';
        if ((unit.hasDirectText || unit.directChunkCount > 0 || unit.directTokens > 0)
            && typeof ragStore?.readDocumentSection === 'function') {
          directText = await readSection({
            ...unit,
            readMode: 'direct_only',
            maxReadTokens: 2000,
          });
        }
        prompt = buildLongDocNodeSummaryPrompt({
          ...promptOptions,
          node: unit,
          childSummaries: budgetCards(children, MAX_SECTION_INPUT_TOKENS - (directText ? 2000 : 0)),
          ...(directText ? { sectionText: directText } : {}),
        });
      } else {
        phase = 'leaf';
        const rollup = rollupByUnitId.get(unit.unitId);
        if (rollup && !rollup.zeroLlmProjection && rollup.sourceCacheEntries.length > 0) {
          // Cross-granularity rollup: compress directly from cached finer-grained summaries (~300-500 tok)
          // instead of re-reading full chapter chunks from SQLite!
          const cachedChildCards = rollup.sourceCacheEntries.map((entry) => {
            const p = entry.parsedSummary && typeof entry.parsedSummary === 'object' ? entry.parsedSummary : null;
            return {
              nodeId: entry.nodeId || '',
              title: cleanString(p?.title) || cleanString(plan.byId.get(entry.nodeId)?.title) || entry.nodeId || '',
              pageRange: cleanString(p?.pageRange) || '',
              summary: cleanString(p?.summary) || cleanString(entry.summaryText),
              keyPoints: Array.isArray(p?.keyPoints) ? p.keyPoints : [],
              keyEquationsOrTables: Array.isArray(p?.keyEquationsOrTables) ? p.keyEquationsOrTables : [],
            };
          });
          prompt = buildLongDocNodeSummaryPrompt({
            ...promptOptions,
            node: unit,
            childSummaries: budgetCards(cachedChildCards, 1200),
          });
        } else {
          const sectionText = await readSection(unit);
          if (!sectionText) {
            await checkSource();
          }
          prompt = buildLongDocNodeSummaryPrompt({ ...promptOptions, node: unit, sectionText });
        }
      }
      signal.throwIfAborted();
      if (deferred()) return null;

      const parseAttempt = (rawText, opts) => (
        unit.final
          ? parseAndNormalizeDocumentOverviewResponse(rawText, {
              ...promptOptions, pageCount, chapterSummaries: chapterCards, ...opts,
            })
          : parseAndNormalizeNodeSummaryResponse(rawText, { node: unit, docType: plan.docType, ...opts })
      );

      const totalCallUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
      let lastReason = 'empty_or_corrupted_output';
      let lastTurn = 0;

      for (let attempt = 0; attempt <= MAX_CORRUPTION_RETRIES; attempt += 1) {
        signal.throwIfAborted();
        const isRetry1 = attempt === 1;
        const isRetry2 = attempt === 2;
        const config = buildNodeLlmConfig(llmConfig, {
          overviewLowReasoning: params.overviewLowReasoning,
          isDocumentOverview: unit.final === true,
          retryBudgetBoost: attempt >= 1,
        });
        const extra = {
          ...(isRetry2 ? {} : { responseFormat: { type: 'json_object' } }),
          signal,
          timeoutMs,
          maxRetries: 0,
        };
        const retryReminder = isRetry1
          ? '\n\nIMPORTANT: The previous response was truncated or invalid JSON. Return one complete, concise valid JSON object only, with no markdown fences and no truncated braces.'
          : isRetry2
            ? '\n\nIMPORTANT: Return a concise, complete summary directly without markdown code fences or truncated JSON fragments.'
            : '';
        const attemptMessages = retryReminder && prompt.messages.length > 0 && prompt.messages[0]?.role === 'system'
          ? [{ ...prompt.messages[0], content: `${prompt.messages[0].content}${retryReminder}` }, ...prompt.messages.slice(1)]
          : prompt.messages;

        const response = await chatFn(config, attemptMessages, extra);
        signal.throwIfAborted();
        const raw = pickChatText(response);
        const callUsage = extractResponseUsage(response, attemptMessages, raw);
        totalCallUsage.promptTokens += callUsage.promptTokens;
        totalCallUsage.completionTokens += callUsage.completionTokens;
        totalCallUsage.totalTokens += callUsage.totalTokens;
        lastTurn = recordUsage(callUsage);

        const truncated = isChatOutputTruncated(response);
        const parsed = parseAttempt(raw, { requireJsonObject: !isRetry2 });
        if (!truncated && parsed.parseValid && !parsed.corrupted) {
          return {
            unit,
            phase,
            parsed,
            callUsage: totalCallUsage,
            turn: lastTurn,
            title: unit.final ? paperTitle : unit.title,
          };
        }
        lastReason = truncated
          ? 'output_truncated_at_token_limit'
          : (parsed.corrupted ? 'corrupted_json_or_array_leak' : 'invalid_non_object_json');
      }

      await markNodeCorruptedError(unit);
      throw createOverviewError(
        'OVERVIEW_OUTPUT_CORRUPTED',
        `Overview synthesis failed validation after ${MAX_CORRUPTION_RETRIES + 1} attempts (${lastReason}).`,
      );
    }

    function report(entry, metrics) {
      const { phase, unit, title } = entry;
      params.onProgress?.({
        phase, completed: completed[phase], total: totals[phase],
        currentNodeId: unit.unitId ?? unit.groupId ?? null, currentNodeTitle: title,
        tokensUsed: { ...tokensUsed }, ...metrics,
      });
    }

    function committed(entry, metrics) {
      const { phase, unit, parsed, callUsage } = entry;
      completed[phase] += 1;
      tokensUsed.promptTokens += callUsage.promptTokens;
      tokensUsed.completionTokens += callUsage.completionTokens;
      tokensUsed.totalTokens += callUsage.totalTokens;
      if (unit.final) {
        finalEntry = entry;
        finalMetrics = metrics;
        return;
      }
      if (unit.groupId) {
        groupSummaries.set(unit.groupId, { ...parsed, ...unit, nodeId: unit.groupId });
      } else {
        nodeSummaryMap.set(unit.unitId, parsed);
        remainingLegacyNodeIds.delete(unit.primaryNodeId);
      }
      report(entry, metrics);
    }

    async function persistBatch(batch, commit) {
      const counts = { ...completed };
      const events = batch.map(({ phase, unit, title, turn, callUsage }) => ({
        runId, kind: 'stage_progress', ts: Date.now(), turn,
        promptTokens: callUsage.promptTokens, completionTokens: callUsage.completionTokens,
        payload: {
          phase, nodeId: unit.unitId ?? unit.groupId ?? null, title,
          completed: ++counts[phase], total: totals[phase],
        },
      }));
      const items = batch[0].phase === 'document' ? [] : batch.map(({ unit, parsed }) => ({
        nodeId: unit.primaryNodeId,
        summaryText: parsed.formattedText,
        summaryStatus: 'ready',
        summaryModelKey: modelKey,
        summaryInputFingerprint: unit.unitFingerprint,
        docType: plan.docType,
        granularity: plan.granularity,
        sourceSignature: lock.expectedSourceSignature || '',
        summaryJson: JSON.stringify({
          summary: parsed.summary,
          keyPoints: Array.isArray(parsed.keyPoints) ? parsed.keyPoints : [],
          keyEquationsOrTables: Array.isArray(parsed.keyEquationsOrTables) ? parsed.keyEquationsOrTables : [],
          pageRange: parsed.pageRange || unit.pageRange || '',
          includedNodeIds: unit.includedNodeIds,
          absorbedTitles: unit.absorbedTitles ?? [],
        }),
      }));
      if (items.length && typeof ragStore?.saveNodeSummariesBatch === 'function') {
        const saved = await ragStore.saveNodeSummariesBatch({
          ...lock,
          docType: plan.docType,
          granularity: plan.granularity,
          items,
          runEvents: agentRunCreated ? events : [],
        });
        assertCurrentSource(lock, saved);
        if (saved?.updatedCount != null && saved.updatedCount !== items.length) {
          throw new Error('Incomplete overview summary batch');
        }
        if (agentRunCreated) events.forEach(accountEvent);
        batch.forEach(commit);
      } else {
        let groupCheckpointUpdated = false;
        const nextGroupSummaries = new Map(groupSummaries);
        for (const entry of batch) {
          if (entry.unit.groupId) {
            nextGroupSummaries.set(entry.unit.groupId, { ...entry.parsed, ...entry.unit, nodeId: entry.unit.groupId });
            groupCheckpointUpdated = true;
          }
        }
        if (groupCheckpointUpdated && runningPersisted && active.stopReason !== 'source_changed') {
          const checkpointJson = serializeDocumentGroupCheckpoint(
            checkpointBaseOverview, nextGroupSummaries, modelKey,
            {
              stale: preserveStaleOverview,
              legacyNodeDocType: remainingLegacyNodeIds.size > 0 ? preservedLegacyNodeDocType : null,
            },
          );
          await persistDocumentOverview('running', checkpointJson);
          previousJson = checkpointJson;
        }
        for (const [index, entry] of batch.entries()) {
          if (active.stopReason === 'source_changed') break;
          if (items.length && typeof ragStore?.saveNodeSummary === 'function') {
            const saved = await ragStore.saveNodeSummary({ ...lock, ...items[index] });
            assertCurrentSource(lock, saved);
          }
          await appendEvent(events[index]);
          commit(entry);
        }
      }
    }

    await runAdaptiveDagOverviewQueue({
      active,
      params,
      plan,
      activeUnits,
      skipDocumentSynthesis,
      reusable,
      reusableGroups,
      targetConcurrency,
      checkSource,
      execute,
      persistBatch,
      committed,
    });
    signal.throwIfAborted();

    const fullPlanCovered = plan.units.every((u) => {
      const s = nodeSummaryMap.get(u.unitId);
      return Boolean(s && cleanString(s.summary) && !isCorruptedSummaryText(s.summary));
    });

    if (skipDocumentSynthesis) {
      // Stage 2 (`selected_chapters`) or `repair_corrupted` with already-healthy executiveSummary.
      const hydratedChapterCards = buildPlannedCards(plan, nodeSummaryMap);
      const hasValidExecutive = Boolean(
        parsedOverview && cleanString(parsedOverview.executiveSummary) && !executiveCorrupted,
      );
      const promotedReady = fullPlanCovered && hasValidExecutive;
      const nextStatus = promotedReady ? 'ready' : 'paused';
      const nextCompleteness = promotedReady
        ? 'full'
        : (hasValidExecutive ? (cleanString(parsedOverview?.completeness) || 'partial') : 'partial');
      const nextOverview = {
        ...(parsedOverview || {}),
        version: 2,
        completeness: nextCompleteness,
        docType: plan.docType,
        title: cleanString(parsedOverview?.title) || paperTitle,
        paperTitle: cleanString(parsedOverview?.paperTitle) || paperTitle,
        pageCount,
        documentKey: lock.documentKey,
        sourceType: lock.sourceType,
        modelKey: cleanString(parsedOverview?.modelKey) || modelKey,
        generatedAt: Date.now(),
        granularity: plan.granularity,
        planFingerprint: plan.planFingerprint,
        structureFingerprint,
        plannedChapters: plan.plannedChapters,
        chapters: hydratedChapterCards,
      };
      const slimPersisted = {
        ...nextOverview,
        chapters: buildSlimOverviewChapters(hydratedChapterCards, { keepInlineFallback: !supportsSummaryCache }),
      };
      await persistDocumentOverview(nextStatus, JSON.stringify(slimPersisted));
      await finalizeAgentRun('done');
      return result(false, nextOverview, { status: nextStatus, completeness: nextCompleteness });
    }

    if (!finalEntry || !chapterCards) throw new Error('Document overview synthesis did not complete');
    const normalized = finalEntry.parsed;
    const mergedChapters = chapterCards.map((card, index) => ({ ...card, ...normalized.chapters[index] }));
    const nextCompleteness = fullPlanCovered ? 'full' : 'partial';
    const nextStatus = fullPlanCovered ? 'ready' : 'paused';
    const overview = {
      ...normalized,
      version: 2,
      completeness: nextCompleteness,
      documentKey: lock.documentKey,
      sourceType: lock.sourceType,
      paperTitle: normalized.title || paperTitle,
      modelKey,
      generatedAt: Date.now(),
      granularity: plan.granularity,
      planFingerprint: plan.planFingerprint,
      structureFingerprint,
      plannedChapters: plan.plannedChapters,
      chapters: mergedChapters,
    };
    const slimOverviewForStorage = {
      ...overview,
      chapters: buildSlimOverviewChapters(mergedChapters, { keepInlineFallback: !supportsSummaryCache }),
    };
    const persistedOverviewPayload = (remainingLegacyNodeIds.size > 0 && preservedLegacyNodeDocType)
      ? { ...slimOverviewForStorage, _legacyNodeDocType: preservedLegacyNodeDocType }
      : slimOverviewForStorage;
    await persistDocumentOverview(nextStatus, JSON.stringify(persistedOverviewPayload));
    report(finalEntry, finalMetrics);
    await finalizeAgentRun('done');
    return result(false, overview, { status: nextStatus, completeness: nextCompleteness });
  } catch (error) {
    const drift = active.stopReason === 'source_changed' || isSourceOrStructureDriftError(error);
    const paused = !drift && !active.fatalError
      && (active.stopReason === 'user_pause' || active.stopReason === 'external_cancel');
    if (runningPersisted && !drift) {
      try {
        await persistDocumentOverview(paused ? 'paused' : 'error', previousJson);
      } catch (terminalError) {
        if (paused) {
          await finalizeAgentRun('error');
          throw terminalError;
        }
      }
    }
    await finalizeAgentRun(paused ? 'aborted' : 'error');
    if (paused) return result(true, existingOverview);
    throw error;
  } finally {
    outerSignal?.removeEventListener('abort', onOuterAbort);
    if (activeOverviewControllers.get(requestId) === active) activeOverviewControllers.delete(requestId);
    if (activeOverviewByDocument.get(registeredDocSlot) === requestId) {
      activeOverviewByDocument.delete(registeredDocSlot);
    }
  }
}

// Keep identifiers and page references intact even if a gateway returns very
// verbose cards. Trim only the prompt copies, never the persisted summaries.
function budgetCards(cards, budget) {
  const perCard = Math.max(1, Math.floor(budget / Math.max(1, cards.length)));
  return cards.map(({ nodeId, title, pageStart, pageEnd, pageRange, summary, keyPoints, keyEquationsOrTables }) => {
    const metadata = { nodeId, title, pageStart, pageEnd, pageRange };
    const card = { ...metadata, summary, keyPoints, keyEquationsOrTables };
    if (estimateTextTokens(JSON.stringify(card)) <= perCard) return card;
    const available = Math.max(1, perCard - estimateTextTokens(JSON.stringify(metadata)) - 8);
    return { ...metadata, summary: trimTextToTokenBudget(summary, available) };
  });
}

function unitCard(unit, summaries) {
  const entry = summaries.get(unit.unitId);
  const { nodeId, title, depth, ordinal, role, subRole, contentKind, sectionPath, pageStart, pageEnd, pageNumber,
    pageStartIndex, pageEndIndex, pageRange, absorbedTitles, unitFingerprint } = unit;
  return {
    nodeId, title, depth, ordinal, role, subRole, contentKind, sectionPath, pageStart, pageEnd, pageNumber,
    pageStartIndex, pageEndIndex, pageRange, unitFingerprint,
    summary: entry?.summary || '', summaryStatus: entry ? 'ready' : 'pending',
    keyPoints: entry?.keyPoints ?? [], keyEquationsOrTables: entry?.keyEquationsOrTables ?? [],
    ...(absorbedTitles?.length ? { absorbedTitles } : {}),
  };
}

/** @param {Plan} plan @param {Map<string, Row>} summaries */
function buildPlannedCards(plan, summaries) {
  function build(unit) {
    const card = unitCard(unit, summaries);
    const children = plan.childrenByParent.get(unit.unitId);
    return children?.length ? { ...card, subSections: children.map(build) } : card;
  }
  return plan.topLevelUnits.map(build);
}

/**
 * Read persisted document overview and chapter cards cleanly (ZERO LLM calls, ADR-0003 compliant).
 *
 * @param {{
 *   ragStore: any;
 *   documentKey: string;
 *   sourceType?: string;
 *   excludedDocumentKeys?: string[];
 *   excludeRoles?: string[];
 * }} params
 */
async function getDocumentOverview(params) {
  const documentKey = cleanString(params?.documentKey);
  if (!documentKey) {
    throw createOverviewError('OVERVIEW_INVALID_ARGS', 'documentKey is required');
  }
  const sourceType = cleanString(params?.sourceType) || 'mineru-markdown';
  const excludedSet = buildExcludedKeySet(params?.excludedDocumentKeys);

  if (isDocumentExcluded(documentKey, excludedSet)) {
    return {
      ok: true,
      excluded: true,
      documentKey,
      sourceType,
      docType: 'paper',
      pageCount: 0,
      status: 'excluded',
      overviewStatus: 'excluded',
      overviewModelKey: '',
      overview: null,
      chapters: [],
      nodes: [],
      totalNodes: 0,
      completedNodeCount: 0,
      structureSource: 'excluded',
      structureConfidence: 0,
      isLongDocument: false,
      outlinePreferred: false,
    };
  }

  const outlineRequest = {
    documentKey,
    sourceType: cleanString(params?.sourceType) || undefined,
    excludedDocumentKeys: [...excludedSet],
  };
  let outline;
  if (typeof params?.ragStore?.getDocumentOverviewOutlinePreview === 'function') {
    const preview = await params.ragStore.getDocumentOverviewOutlinePreview(outlineRequest);
    if (preview?.origin === 'persisted' && !preview.truncated) {
      outline = preview;
    } else if (preview?.documentKey && preview?.sourceType) {
      outline = await loadFullDocumentOutline({
        ragStore: params.ragStore,
        ...outlineRequest,
        documentKey: preview.documentKey,
        sourceType: preview.sourceType,
        exactPhysicalKey: true,
      });
    } else {
      outline = {
        documentKey,
        sourceType,
        document: null,
        nodes: [],
        pageCount: 0,
        docType: 'paper',
        structureSource: 'none',
        structureConfidence: 0,
        isLongDocument: false,
        outlinePreferred: false,
      };
    }
  } else {
    outline = await loadFullDocumentOutline({
      ragStore: params?.ragStore,
      ...outlineRequest,
    });
  }

  const resolvedDocumentKey = cleanString(outline.documentKey || outline.document?.documentKey) || documentKey;
  const resolvedSourceType = cleanString(outline.sourceType)
    || cleanString(outline.document?.sourceType)
    || 'mineru-markdown';
  const excludedRoles = normalizeExcludedRoles(params?.excludeRoles);
  const outlineZeroBased = detectZeroBasedOutlineNodes(outline.nodes);
  const tree = partitionOutlineNodes(outline.nodes, excludedRoles);
  const rawSavedOverview = parseJsonSafely(outline.document?.overviewJson);
  const structureFingerprint = fingerprintOf(outline);
  const rawDbStatus = cleanString(outline.document?.overviewStatus).toLowerCase();
  const stale = isOverviewPayloadStale(rawSavedOverview, rawDbStatus, structureFingerprint);
  const cleanedOverview = stripInternalOverviewMeta(rawSavedOverview);
  const parsedOverview = stale ? null : cleanedOverview;
  const staleOverview = stale ? cleanedOverview : null;

  // The saved plan controls order, promoted titles, and merged page ranges.
  // Hydrate consistently via 3-way priority: rag_node_summary_cache -> rag_nodes.summary_text -> legacy inline fields.
  const modelKeyForHydration = cleanString(outline.document?.overviewModelKey ?? parsedOverview?.modelKey);
  const cacheRows = await loadCachedNodeSummariesSafe(params?.ragStore, {
    documentKey: resolvedDocumentKey,
    sourceType: resolvedSourceType,
    exactPhysicalKey: true,
  });
  const cacheLookup = buildSummaryCacheLookup(cacheRows, modelKeyForHydration);
  const firstBodyPage = computeFirstBodyPage(outline.nodes, { zeroBased: outlineZeroBased });
  const savedCards = Array.isArray(parsedOverview?.chapters)
    ? parsedOverview.chapters.filter(card => card && typeof card === 'object') : [];
  const planned = parsedOverview?.version >= 2 || Boolean(parsedOverview?.planFingerprint);
  const hydrationCtx = {
    nodeById: tree.byId,
    cacheLookup,
    modelKey: modelKeyForHydration,
    planned,
    fromSavedCards: savedCards.length > 0,
    outlineZeroBased,
    firstBodyPage,
    pageCount: outline.pageCount,
    includeSummaries: true,
  };
  const chapters = (savedCards.length ? savedCards : tree.topLevelChapters)
    .map((card) => hydrateOverviewChapterCard(card, hydrationCtx));
  const rawStatus = stale
    ? (['running', 'paused', 'error'].includes(rawDbStatus) ? rawDbStatus : 'idle')
    : rawDbStatus;
  let nodes = tree.eligible;
  if (planned && savedCards.length && rawStatus === 'ready') {
    const ids = new Set();
    const pending = [...savedCards];
    while (pending.length) {
      const card = pending.pop();
      if (card?.nodeId) ids.add(card.nodeId);
      if (Array.isArray(card?.subSections)) pending.push(...card.subSections);
    }
    nodes = nodes.filter(node => ids.has(node.nodeId));
  }
  const corruptedNodeIdSet = new Set();
  const collectCorruptedCards = (list) => {
    for (const c of Array.isArray(list) ? list : []) {
      if (c?.corrupted && c.nodeId) corruptedNodeIdSet.add(c.nodeId);
      if (Array.isArray(c?.subSections)) collectCorruptedCards(c.subSections);
    }
  };
  collectCorruptedCards(chapters);
  for (const node of nodes) {
    const text = cleanString(node.summaryText) || cleanString(node.summaryPreview);
    if (text && isCorruptedSummaryText(text) && node.nodeId) {
      corruptedNodeIdSet.add(node.nodeId);
    }
  }
  const corruptedNodeIds = [...corruptedNodeIdSet];
  const executiveSummaryCorrupted = Boolean(
    parsedOverview?.executiveSummary && isCorruptedSummaryText(parsedOverview.executiveSummary),
  );
  const completedNodeCount = nodes.filter((node) => {
    const text = cleanString(node.summaryText) || cleanString(node.summaryPreview);
    return node.summaryStatus === 'ready' && Boolean(text) && !isCorruptedSummaryText(text);
  }).length;
  const status = rawStatus || (parsedOverview ? 'ready' : (completedNodeCount > 0 ? 'paused' : 'idle'));
  const hydratedOverview = parsedOverview
    ? { ...parsedOverview, chapters }
    : null;
  const longDocOverride = outline.document?.longDocOverride !== undefined
    ? outline.document.longDocOverride
    : null;
  const activeRequestId = getActiveOverviewRequestId(resolvedDocumentKey, resolvedSourceType);
  const completeness = cleanString(parsedOverview?.completeness)
    || (parsedOverview ? (status === 'ready' ? 'full' : 'partial') : null);

  return {
    ok: true,
    excluded: false,
    documentKey: resolvedDocumentKey,
    sourceType: resolvedSourceType,
    docType: normalizeOverviewDocType(parsedOverview?.docType ?? outline.docType),
    pageCount: outline.pageCount,
    status,
    overviewStatus: status,
    completeness,
    overviewModelKey: modelKeyForHydration,
    overview: hydratedOverview,
    ...(staleOverview ? { staleOverview } : {}),
    structureFingerprint, planFingerprint: parsedOverview?.planFingerprint,
    plannedChapters: parsedOverview?.plannedChapters, granularity: parsedOverview?.granularity,
    chapters,
    nodes,
    totalNodes: nodes.length,
    completedNodeCount,
    corruptedSummaryCount: corruptedNodeIds.length,
    corruptedNodeIds,
    executiveSummaryCorrupted,
    longDocOverride,
    activeRequestId,
    structureSource: outline.structureSource,
    structureConfidence: outline.structureConfidence,
    isLongDocument: outline.isLongDocument,
    outlinePreferred: outline.outlinePreferred,
  };
}

/**
 * Sanitize an identifier segment for safe `paperquay://anchor/<id>` URLs.
 * @param {string} value
 * @returns {string}
 */
function sanitizeAnchorSegment(value) {
  return cleanString(value).replace(/[^A-Za-z0-9:_-]+/g, '_').replace(/^_+|_+$/g, '') || 'node';
}

/**
 * Inject `noteAnchorBlock` inline right below each chapter heading whose inline content
 * contains a `noteAnchorLink` matching an anchor, so `appendNoteAnchorBlocks` deduplicates
 * by `anchorId` and appends zero trailing duplicate blocks (P1-4).
 *
 * @param {Record<string, any>} doc
 * @param {Array<{ id: string } & Record<string, any>>} anchors
 */
function injectInlineChapterAnchorBlocks(doc, anchors) {
  if (!doc || !Array.isArray(doc.content) || !Array.isArray(anchors) || anchors.length === 0) {
    return doc;
  }
  /** @type {Map<string, { id: string } & Record<string, any>>} */
  const anchorById = new Map(anchors.filter((a) => a?.id).map((a) => [a.id, a]));
  const injectedIds = new Set();
  const nextContent = [];

  for (const node of doc.content) {
    nextContent.push(node);
    if (node?.type === 'heading' && node?.attrs?.level === 3 && Array.isArray(node.content)) {
      for (const child of node.content) {
        if (child?.type === 'noteAnchorLink' && typeof child?.attrs?.anchorId === 'string') {
          const id = child.attrs.anchorId;
          const matchedAnchor = anchorById.get(id);
          if (!injectedIds.has(id) && matchedAnchor) {
            injectedIds.add(id);
            nextContent.push(noteAnchorBlockFromAnchor(matchedAnchor));
          }
        }
      }
    }
  }

  return { ...doc, content: nextContent };
}

/**
 * Build a valid ADR-0002 Tiptap JSON Note payload + canonical `anchors[]` array
 * with inline `paperquay://anchor/<id>` links and inline deduplicated `noteAnchorBlock` cards.
 *
 * @param {{
 *   paperId?: string;
 *   paperTitle?: string;
 *   documentKey?: string;
 *   sourceType?: string;
 *   overview?: Record<string, any> | null;
 *   nodes?: Array<Record<string, any>>;
 *   locale?: string;
 *   tags?: string[];
 *   scope?: 'executive_and_body' | 'all';
 * }} params
 */
function buildOverviewNotePayload(params) {
  const documentKey = cleanString(params?.documentKey);
  const resolvedPaperId = canonicalPaperId(cleanString(params?.paperId) || documentKey);
  const overview = params?.overview && typeof params.overview === 'object' ? params.overview : null;
  const rawNodes = Array.isArray(params?.nodes) ? params.nodes : [];
  const locale = cleanString(params?.locale) || 'zh-CN';
  const isEnglish = /^en\b/i.test(locale);
  const sourceType = cleanString(params?.sourceType) || cleanString(overview?.sourceType) || 'mineru-markdown';
  const docType = normalizeOverviewDocType(overview?.docType);
  const requestedScope = cleanString(params?.scope).toLowerCase();

  const resolvedTitle = cleanString(params?.paperTitle)
    || cleanString(overview?.paperTitle)
    || cleanString(overview?.title)
    || resolvedPaperId
    || documentKey
    || (isEnglish ? 'Document Overview' : '长文档导览');

  const noteTitle = isEnglish
    ? `${resolvedTitle} — Overview Guide`
    : `${resolvedTitle} — 章节导览总览`;

  const rawNodesZeroBased = detectZeroBasedOutlineNodes(rawNodes);
  /** @type {Array<Record<string, any>>} */
  let chapterEntries = [];
  if (Array.isArray(overview?.chapters) && overview.chapters.length > 0) {
    const overviewChaptersZeroBased = detectZeroBasedOutlineNodes(overview.chapters);
    const nodeLookup = new Map(rawNodes.map((node) => [cleanString(node?.nodeId), node]));
    chapterEntries = overview.chapters.map((chapter, index) => {
      const node = nodeLookup.get(cleanString(chapter?.nodeId));
      const resolvedPages = resolveNodeOneBasedPages(chapter, { zeroBased: overviewChaptersZeroBased })
        ?? resolveNodeOneBasedPages(node, { zeroBased: rawNodesZeroBased });
      const fallbackPageRange = resolvedPages
        ? (resolvedPages.pageEnd > resolvedPages.pageStart
          ? `pp. ${resolvedPages.pageStart}-${resolvedPages.pageEnd}`
          : `p. ${resolvedPages.pageStart}`)
        : '';
      const rawSummary = cleanString(chapter?.summary) || cleanString(node?.summaryText || node?.summaryPreview);
      return {
        nodeId: cleanString(chapter?.nodeId) || `chapter_${index + 1}`,
        title: cleanString(chapter?.title) || cleanString(node?.title) || `Chapter ${index + 1}`,
        role: cleanString(chapter?.role) || cleanString(node?.role) || 'body',
        subRole: cleanString(chapter?.subRole) || cleanString(node?.subRole) || 'standard_body',
        pageStart: resolvedPages?.pageStart ?? null,
        pageEnd: resolvedPages?.pageEnd ?? null,
        pageIndex: resolvedPages?.pageIndex ?? null,
        pageEndIndex: resolvedPages?.pageEndIndex ?? null,
        pageRange: fallbackPageRange || cleanString(chapter?.pageRange),
        summary: rawSummary && !isCorruptedSummaryText(rawSummary) ? rawSummary : '',
        corrupted: Boolean(rawSummary && isCorruptedSummaryText(rawSummary)),
        subSections: chapter?.subSections,
        absorbedTitles: chapter?.absorbedTitles,
        keyPoints: Array.isArray(chapter?.keyPoints) ? chapter.keyPoints : [],
        keyEquationsOrTables: Array.isArray(chapter?.keyEquationsOrTables) ? chapter.keyEquationsOrTables : [],
      };
    });
  } else {
    chapterEntries = rawNodes
      .filter((node) => node && typeof node === 'object')
      .map((node, index) => {
        const resolvedPages = resolveNodeOneBasedPages(node, { zeroBased: rawNodesZeroBased });
        const rawSummary = cleanString(node.summaryText || node.summaryPreview);
        return {
          nodeId: cleanString(node.nodeId) || `chapter_${index + 1}`,
          title: cleanString(node.title) || `Chapter ${index + 1}`,
          role: cleanString(node.role) || 'body',
          subRole: cleanString(node.subRole) || 'standard_body',
          pageStart: resolvedPages?.pageStart ?? null,
          pageEnd: resolvedPages?.pageEnd ?? null,
          pageIndex: resolvedPages?.pageIndex ?? null,
          pageEndIndex: resolvedPages?.pageEndIndex ?? null,
          pageRange: formatNodePageRange(node, { zeroBased: rawNodesZeroBased }),
          summary: rawSummary && !isCorruptedSummaryText(rawSummary) ? rawSummary : '',
          corrupted: Boolean(rawSummary && isCorruptedSummaryText(rawSummary)),
          keyPoints: [],
          keyEquationsOrTables: [],
        };
      });
  }

  // Scope filtering: skip front-matter noise when `executive_and_body` is requested (or for large books > 20 chapters).
  let skippedNoiseChaptersCount = 0;
  const shouldFilterNoise = requestedScope === 'executive_and_body'
    || (!requestedScope && chapterEntries.length > 20 && chapterEntries.some((c) => DOC_OVERVIEW_EXCLUDED_SUBROLES.has(c.subRole)));
  if (shouldFilterNoise) {
    const filtered = chapterEntries.filter((c) => !DOC_OVERVIEW_EXCLUDED_SUBROLES.has(c.subRole));
    if (filtered.length > 0) {
      skippedNoiseChaptersCount = chapterEntries.length - filtered.length;
      chapterEntries = filtered;
    }
  }

  const createdAt = Date.now();
  /** @type {Array<{ id: string; paperId?: string; label: string; sourceTitle: string; excerpt: string; source: 'pdf' | 'blocks'; pageIndex: number; pageEndIndex?: number; pdfPage: number; pdfPageEnd?: number; pdfLocation: { pageNumber: number }; nodeId: string; createdAt: number }>} */
  const anchors = [];
  const mdLines = [];
  let skippedCorruptedCount = 0;

  mdLines.push(`# ${noteTitle}`);
  mdLines.push('');

  const pageCount = Number(overview?.pageCount);
  const metaItems = [];
  metaItems.push(isEnglish ? `Document Type: \`${docType}\`` : `文档类型：\`${docType}\``);
  if (Number.isInteger(pageCount) && pageCount > 0) {
    metaItems.push(isEnglish ? `Pages: ${pageCount}` : `总页数：${pageCount}`);
  }
  if (chapterEntries.length > 0) {
    metaItems.push(isEnglish ? `Chapters: ${chapterEntries.length}` : `章节数：${chapterEntries.length}`);
  }
  mdLines.push(metaItems.join(' · '));
  mdLines.push('');

  const rawExecutiveSummary = cleanString(overview?.executiveSummary);
  const executiveSummary = rawExecutiveSummary && !isCorruptedSummaryText(rawExecutiveSummary)
    ? rawExecutiveSummary
    : '';
  if (rawExecutiveSummary && !executiveSummary) {
    skippedCorruptedCount += 1;
  }
  if (executiveSummary) {
    mdLines.push(isEnglish ? '## Executive Summary' : '## 全文总览');
    mdLines.push('');
    mdLines.push(executiveSummary);
    mdLines.push('');
  }

  const coreThemes = Array.isArray(overview?.coreThemes)
    ? overview.coreThemes.map(cleanString).filter((t) => Boolean(t) && !isCorruptedSummaryText(t))
    : [];
  if (coreThemes.length > 0) {
    mdLines.push(isEnglish ? '## Core Themes' : '## 核心主线');
    mdLines.push('');
    for (const theme of coreThemes) {
      mdLines.push(`- ${theme}`);
    }
    mdLines.push('');
  }

  const rawReadingGuide = cleanString(overview?.readingGuide);
  const readingGuide = rawReadingGuide && !isCorruptedSummaryText(rawReadingGuide) ? rawReadingGuide : '';
  if (readingGuide) {
    mdLines.push(isEnglish ? '## Reading Guide' : '## 阅读路线');
    mdLines.push('');
    mdLines.push(readingGuide);
    mdLines.push('');
  }

  if (chapterEntries.length > 0) {
    mdLines.push(isEnglish ? '## Chapter Cards' : '## 章节卡片');
    mdLines.push('');

    for (let index = 0; index < chapterEntries.length; index += 1) {
      const chapter = chapterEntries[index];
      if (chapter.corrupted) skippedCorruptedCount += 1;
      const pageStart = Number.isInteger(chapter.pageStart) && chapter.pageStart >= 1
        ? chapter.pageStart
        : 1;
      const pageEnd = Number.isInteger(chapter.pageEnd) && chapter.pageEnd >= pageStart
        ? chapter.pageEnd
        : pageStart;
      const pageIndex = Number.isInteger(chapter.pageIndex) && chapter.pageIndex >= 0
        ? chapter.pageIndex
        : pageStart - 1;
      const pageEndIndex = Number.isInteger(chapter.pageEndIndex) && chapter.pageEndIndex >= pageIndex
        ? chapter.pageEndIndex
        : pageEnd - 1;
      const rawLabel = pageEnd > pageStart ? `P${pageStart}–P${pageEnd}` : `P${pageStart}`;
      const label = normalizeAnchorPageLabel(rawLabel);
      const anchorId = `overview:${sanitizeAnchorSegment(resolvedPaperId || 'doc')}:${sanitizeAnchorSegment(chapter.nodeId)}:${index + 1}`;
      const excerpt = [chapter.title, chapter.summary ? chapter.summary.slice(0, 200) : '']
        .filter(Boolean)
        .join(' — ');

      /** @type {'pdf' | 'blocks'} */
      const anchorSource = sourceType === 'pdf-text' ? 'pdf' : 'blocks';
      const anchor = {
        id: anchorId,
        paperId: resolvedPaperId || undefined,
        label,
        sourceTitle: resolvedTitle,
        excerpt,
        source: anchorSource,
        pageIndex,
        ...(pageEndIndex > pageIndex ? { pageEndIndex } : {}),
        pdfPage: pageStart,
        ...(pageEnd > pageStart ? { pdfPageEnd: pageEnd } : {}),
        pdfLocation: { pageNumber: pageStart },
        nodeId: chapter.nodeId,
        createdAt,
      };
      anchors.push(anchor);

      // Emit chapter heading with paperquay://anchor link; noteAnchorBlock is injected inline
      // directly beneath this heading (eliminating duplicate `> 📎` quotes and trailing blocks).
      mdLines.push(`### ${chapter.title} ([${label}](paperquay://anchor/${anchorId}))`);
      mdLines.push('');
      if (chapter.summary) {
        mdLines.push(chapter.summary);
        mdLines.push('');
      }
      if (Array.isArray(chapter.absorbedTitles) && chapter.absorbedTitles.length) {
        const labels = chapter.absorbedTitles
          .map((item) => (typeof item === 'string' ? cleanString(item) : cleanString(item?.title)))
          .filter(Boolean);
        if (labels.length) {
          mdLines.push((isEnglish ? 'Covers: ' : '涵盖章节：') + labels.join(isEnglish ? ', ' : '、'), '');
        }
      }
      if (Array.isArray(chapter.subSections)) {
        for (const section of chapter.subSections) {
          const secSummary = cleanString(section.summary);
          const safeSecSummary = secSummary && !isCorruptedSummaryText(secSummary) ? secSummary : '';
          const heading = [section.title, section.pageRange].filter(Boolean).join(' · ');
          mdLines.push(`- **${heading}** ${safeSecSummary}`.trimEnd());
        }
        mdLines.push('');
      }
      if (Array.isArray(chapter.keyPoints) && chapter.keyPoints.length > 0) {
        for (const point of chapter.keyPoints) {
          const text = cleanString(point);
          if (text && !isCorruptedSummaryText(text)) mdLines.push(`- ${text}`);
        }
        mdLines.push('');
      }
      if (Array.isArray(chapter.keyEquationsOrTables) && chapter.keyEquationsOrTables.length > 0) {
        const items = chapter.keyEquationsOrTables.map(cleanString).filter((t) => Boolean(t) && !isCorruptedSummaryText(t));
        if (items.length > 0) {
          mdLines.push(
            isEnglish
              ? `**Key equations / tables:** ${items.join('; ')}`
              : `**关键公式 / 表格：** ${items.join('；')}`,
          );
          mdLines.push('');
        }
      }
    }
  }

  const keyTakeaways = Array.isArray(overview?.keyTakeaways)
    ? overview.keyTakeaways.map(cleanString).filter((t) => Boolean(t) && !isCorruptedSummaryText(t))
    : [];
  if (keyTakeaways.length > 0) {
    mdLines.push(isEnglish ? '## Key Takeaways' : '## 核心收获');
    mdLines.push('');
    for (const takeaway of keyTakeaways) {
      mdLines.push(`- ${takeaway}`);
    }
    mdLines.push('');
  }

  const rawLimitations = cleanString(overview?.limitationsOrCaveats);
  const limitations = rawLimitations && !isCorruptedSummaryText(rawLimitations) ? rawLimitations : '';
  if (limitations) {
    mdLines.push(isEnglish ? '## Limitations & Caveats' : '## 局限与边界');
    mdLines.push('');
    mdLines.push(limitations);
    mdLines.push('');
  }

  const markdown = mdLines.join('\n').trim();
  const parsedDoc = parseMarkdownToTiptap(markdown, { anchors });
  const withInlineBlocks = injectInlineChapterAnchorBlocks(parsedDoc, anchors);
  const contentJson = appendNoteAnchorBlocks(withInlineBlocks, anchors);

  const defaultTags = ['long-doc-overview', docType];
  const customTags = Array.isArray(params?.tags) ? params.tags.map(cleanString).filter(Boolean) : [];
  const tags = [...new Set([...defaultTags, ...customTags])];

  return {
    title: noteTitle,
    paperId: resolvedPaperId || 'global-notes',
    linkedPaperId: resolvedPaperId || null,
    type: 'standalone',
    pageKind: 'overview',
    tags,
    content: markdown,
    markdown,
    contentJson,
    anchors,
    anchorCount: anchors.length,
    chapterCount: chapterEntries.length,
    skippedCorruptedCount,
    skippedNoiseChaptersCount,
  };
}

/**
 * Find existing overview note IDs for a paper in `noteStore` (best-effort, zero error on minimal mocks).
 * @param {any} noteStore
 * @param {string} resolvedPaperId
 * @returns {Promise<string[]>}
 */
async function findExistingOverviewNoteIds(noteStore, resolvedPaperId) {
  if (!noteStore || !resolvedPaperId) return [];
  try {
    const rawList = typeof noteStore.listNotes === 'function'
      ? await Promise.resolve(noteStore.listNotes({ paperId: resolvedPaperId }))
      : [];
    const items = Array.isArray(rawList) ? rawList : (Array.isArray(rawList?.notes) ? rawList.notes : []);
    return items
      .filter((note) => {
        if (!note || typeof note !== 'object') return false;
        const pid = canonicalPaperId(cleanString(note.paperId || note.linkedPaperId));
        return pid === resolvedPaperId && cleanString(note.pageKind) === 'overview';
      })
      .map((note) => cleanString(note.id))
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Export a persisted long-document overview into PaperQuay's internal SQLite note store
 * as valid Tiptap JSON with `paperquay://anchor/<id>` anchors.
 *
 * Strictly ADR-0002 & ADR-0003 compliant: NEVER writes to or triggers Obsidian Vault sync.
 *
 * @param {{
 *   ragStore: any;
 *   noteStore: any;
 *   paperId?: string;
 *   paperTitle?: string;
 *   documentKey: string;
 *   sourceType?: string;
 *   locale?: string;
 *   folderId?: string | null;
 *   tags?: string[];
 *   scope?: 'executive_and_body' | 'all';
 *   existingNoteId?: string;
 *   mode?: 'create' | 'update';
 *   excludedDocumentKeys?: string[];
 * }} params
 */
async function exportOverviewToNote(params) {
  const documentKey = cleanString(params?.documentKey);
  const paperId = cleanString(params?.paperId) || canonicalPaperId(documentKey);
  if (!documentKey && !paperId) {
    throw createOverviewError('OVERVIEW_INVALID_ARGS', 'documentKey or paperId is required');
  }

  const excludedSet = buildExcludedKeySet(params?.excludedDocumentKeys);
  if (isDocumentExcluded(documentKey || paperId, excludedSet) || isDocumentExcluded(paperId, excludedSet)) {
    throw createOverviewError(
      'RAG_DOCUMENT_EXCLUDED',
      `Document "${documentKey || paperId}" is excluded from RAG (rag_enabled = 0).`,
    );
  }

  const noteStore = params?.noteStore;
  if (!noteStore || typeof noteStore.createNote !== 'function') {
    throw createOverviewError('OVERVIEW_NOTE_STORE_UNAVAILABLE', 'noteStore.createNote is required');
  }

  const loaded = await getDocumentOverview({
    ragStore: params?.ragStore,
    documentKey: documentKey || paperId,
    sourceType: cleanString(params?.sourceType) || undefined,
    excludedDocumentKeys: [...excludedSet],
  });

  const hasChaptersWithSummary = loaded.chapters.some((chapter) => Boolean(cleanString(chapter.summary)));
  if (!loaded.overview && !hasChaptersWithSummary) {
    throw createOverviewError(
      'OVERVIEW_NOT_FOUND',
      `No persisted overview or chapter summaries found for "${documentKey || paperId}".`,
    );
  }

  const payload = buildOverviewNotePayload({
    paperId: paperId || documentKey,
    paperTitle: cleanString(params?.paperTitle) || cleanString(loaded.overview?.paperTitle),
    documentKey: documentKey || paperId,
    sourceType: loaded.sourceType,
    overview: {
      docType: loaded.docType, pageCount: loaded.pageCount,
      ...loaded.overview, chapters: loaded.chapters,
    },
    nodes: loaded.chapters.length > 0 ? loaded.chapters : loaded.nodes,
    locale: params?.locale,
    tags: params?.tags,
    scope: params?.scope,
  });

  const resolvedPaperId = canonicalPaperId(paperId || documentKey);
  const existingNoteIds = await findExistingOverviewNoteIds(noteStore, resolvedPaperId);
  const requestedMode = cleanString(params?.mode).toLowerCase();
  const requestedNoteId = cleanString(params?.existingNoteId);
  const targetUpdateId = requestedMode === 'update'
    ? (requestedNoteId || existingNoteIds[0] || '')
    : '';

  let savedNote;
  let updatedExisting = false;
  if (targetUpdateId && typeof noteStore.updateNote === 'function') {
    savedNote = await Promise.resolve(noteStore.updateNote({
      id: targetUpdateId,
      title: payload.title,
      content: payload.markdown,
      contentJson: payload.contentJson,
      anchors: payload.anchors,
      tags: payload.tags,
      ...(cleanString(params?.folderId) ? { folderId: cleanString(params?.folderId) } : {}),
    }));
    updatedExisting = true;
  } else {
    savedNote = await Promise.resolve(noteStore.createNote({
      paperId: payload.paperId,
      linkedPaperId: payload.linkedPaperId,
      type: payload.type,
      pageKind: payload.pageKind,
      title: payload.title,
      content: payload.markdown,
      contentJson: payload.contentJson,
      anchors: payload.anchors,
      tags: payload.tags,
      ...(cleanString(params?.folderId) ? { folderId: cleanString(params?.folderId) } : {}),
    }));
  }

  return {
    ok: true,
    noteId: cleanString(savedNote?.id) || targetUpdateId,
    title: cleanString(savedNote?.title) || payload.title,
    anchorCount: payload.anchorCount,
    chapterCount: payload.chapterCount,
    skippedCorruptedCount: payload.skippedCorruptedCount,
    corruptedSkippedCount: payload.skippedCorruptedCount,
    skippedNoiseChaptersCount: payload.skippedNoiseChaptersCount,
    existingNoteIds,
    updatedExisting,
    note: savedNote,
  };
}

module.exports = {
  DEFAULT_DOC_MAX_OUTPUT_TOKENS,
  DEFAULT_EXCLUDED_OVERVIEW_ROLES,
  DEFAULT_NODE_MAX_OUTPUT_TOKENS,
  DEFAULT_OVERVIEW_CONCURRENCY,
  MAX_OVERVIEW_CONCURRENCY,
  MIN_OVERVIEW_CONCURRENCY,
  OVERVIEW_DOC_TYPES,
  OVERVIEW_PROGRESS_EVENT,
  REASONING_DOC_MAX_OUTPUT_TOKENS,
  REASONING_NODE_MAX_OUTPUT_TOKENS,
  SYNTHESIS_MODES,
  buildNodeLlmConfig,
  buildOverviewNotePayload,
  estimateDocumentOverview,
  exportOverviewToNote,
  generateDocumentOverview,
  getActiveOverviewRequestId,
  getDocumentOverview,
  isChatOutputTruncated,
  isDocumentExcluded,
  isReasoningBudgetModel,
  pauseDocumentOverview,
  supportsReasoningEffortParam,
};
