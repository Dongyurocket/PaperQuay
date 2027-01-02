'use strict';

/**
 * On-demand, resumable document overview. Estimation and execution share a pure plan.
 * Only committed summaries satisfy dependencies. The scheduler owns all model retries.
 * Export writes Tiptap JSON with paperquay:// anchors to the local note store.
 */

const { isOpenAiReasoningModel } = require('../openAiRequestBuilder.cjs');
const { computeStructureFingerprint } = require('./structureRecovery.cjs');
const {
  buildOverviewSynthesisPlan, normalizeOverviewGranularity, DEFAULT_DOC_OVERVIEW_INPUT_TOKEN_BUDGET,
} = require('./overviewPlanner.cjs');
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
const { appendNoteAnchorBlocks, normalizeAnchorPageLabel } = require('../../../src/shared/noteAnchorBlocks.cjs');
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

/** @typedef {'user_pause'|'external_cancel'|'fatal_error'|'source_changed'|'flush_failed'} StopReason */
/** @typedef {{ controller: AbortController, stopReason?: StopReason, fatalError?: any }} ActiveRun */
/** @typedef {Record<string, any>} Row */
/** @typedef {ReturnType<typeof buildOverviewSynthesisPlan>} Plan */
/** @type {Map<string, ActiveRun>} */
const activeOverviewControllers = new Map();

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
 * A legacy fingerprintless summary is compatible only when its recorded `docType`
 * matches the target `plan.docType` and the entire input tree preserves original
 * single-node semantics without unread direct body text on synthesis parents.
 * @param {Plan} plan
 * @param {Map<string, Row>} nodeById
 * @param {string} modelKey
 * @param {boolean} forceRegenerate
 * @param {string | null} legacyDocType
 */
function computePlanReuseState(plan, nodeById, modelKey, forceRegenerate, legacyDocType) {
  const reusable = new Set();
  const legacyCompatible = new Set();
  const legacyDocTypeMatches = legacyDocType !== null && legacyDocType === plan.docType;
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
    const fingerprint = cleanString(node?.summaryInputFingerprint);
    if (!forceRegenerate && node?.summaryStatus === 'ready'
        && (cleanString(node.summaryText) || cleanString(node.summaryPreview))
        && cleanString(node.summaryModelKey) === modelKey
        && (fingerprint ? fingerprint === unit.unitFingerprint : legacyCompatible.has(unit.unitId))
        && children.every(id => reusable.has(id))) {
      reusable.add(unit.unitId);
    }
  }
  return reusable;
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

function prepareOverview(params, outline, modelKey, structureFingerprint = fingerprintOf(outline)) {
  const doc = outline.document;
  const plan = buildOverviewSynthesisPlan({
    nodes: outline.nodes,
    granularity: normalizeOverviewGranularity(params.granularity),
    docType: normalizeOverviewDocType(params.docType || outline.docType || doc?.docType),
    excludeRoles: [...normalizeExcludedRoles(params.excludeRoles)],
    sourceSignature: outline.sourceSignature || '',
    structureFingerprint,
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
      && !cleanString(node.summaryInputFingerprint))
    .map(node => node.nodeId);
  const rawStoredDocType = cleanString(
    rawSavedOverview?._legacyNodeDocType ?? cleanedOverview?.docType ?? doc?.docType,
  );
  const legacyDocType = rawStoredDocType ? normalizeOverviewDocType(rawStoredDocType) : null;
  const reusable = computePlanReuseState(
    plan, nodeById, modelKey, params.forceRegenerate === true, legacyDocType,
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
  const alreadyReady = Boolean(plan.units.length && !pendingNodeCount && doc?.overviewStatus === 'ready'
    && parsedOverview && !overviewStale
    && cleanString(doc.overviewModelKey ?? parsedOverview.modelKey) === modelKey
    && overviewPlanMatches
    && (!parsedOverview.structureFingerprint || !structureFingerprint
      || parsedOverview.structureFingerprint === structureFingerprint));
  return {
    plan, structureFingerprint, reusable, reusableGroups, pendingNodeCount,
    parsedOverview, staleOverview, overviewStale, legacyDocType, legacyReadyNodeIds, alreadyReady,
  };
}

/**
 * @typedef {{
 *   ragStore: any, documentKey: string, sourceType?: string, docType?: string, modelKey?: string,
 *   excludedDocumentKeys?: string[], excludeRoles?: string[], forceRegenerate?: boolean,
 *   sourceRevision?: number, expectedSourceSignature?: string, granularity?: 'compact'|'standard'|'detailed',
 *   maxDocumentOverviewInputTokens?: number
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
  const { plan, structureFingerprint, reusable, reusableGroups, pendingNodeCount, alreadyReady } = prepareOverview(
    params, { ...outline, sourceSignature: source.sourceSignature, nodes: unavailable ? [] : outline.nodes }, modelKey,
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
    estimatedInputTokens += NODE_PROMPT_OVERHEAD_TOKENS + unit.estimatedInputTokens;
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
      ? groups.filter(group => group.level === groups.at(-1).level).length : plan.topLevelUnits.length;
    estimatedInputTokens += finalCount * 420 + DOC_OVERVIEW_PROMPT_OVERHEAD_TOKENS;
    estimatedOutputTokens += ESTIMATED_DOC_OVERVIEW_OUTPUT_TOKENS;
  }
  const remainingDocumentCalls = needsDocumentCall ? groupsToEstimate.length + 1 : 0;
  return {
    ok: !excluded, excluded, ...(excluded ? { code: 'RAG_DOCUMENT_EXCLUDED' } : {}),
    documentKey: source.documentKey, sourceType: source.sourceType, docType: plan.docType,
    sourceRevision: source.sourceRevision, sourceSignature: source.sourceSignature,
    structureFingerprint, outlineOrigin: outline.origin, truncated: Boolean(outline.truncated), unavailableReason,
    granularity: plan.granularity, planFingerprint: plan.planFingerprint, plannedChapters: plan.plannedChapters,
    filteredContentCount: plan.filteredContentCount, emptySkippedNodeCount: plan.emptySkippedNodeCount,
    documentGroupCount: groups.length, excludedNoiseNodeCount: plan.excludedNoiseNodeCount,
    pageCount: outline.pageCount ?? 0, totalNodes, chapterCount: plan.topLevelUnits.length, leafCount: plan.leaves.length,
    completedNodeCount: reusable.size, pendingNodeCount, estimatedInputTokens, estimatedOutputTokens,
    estimatedTotalTokens: estimatedInputTokens + estimatedOutputTokens,
    estimatedCalls: nodesToEstimate.length + remainingDocumentCalls,
    modelKey, alreadyReady,
  };
}

/**
 * Pause an active overview generation job by `requestId`.
 * @param {string} requestId
 * @returns {{ paused: boolean; requestId: string }}
 */
function pauseDocumentOverview(requestId) {
  const key = cleanString(requestId);
  if (!key) return { paused: false, requestId: '' };
  const active = activeOverviewControllers.get(key);
  if (!active) return { paused: false, requestId: key };
  active.stopReason ??= 'user_pause';
  active.controller.abort();
  return { paused: true, requestId: key };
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

function isReasoningEffortCapableModel(config) {
  const bare = cleanString(config?.model).split('/').pop();
  return isOpenAiReasoningModel(config?.model) || /^(?:claude-|gemini-|deepseek-(?:r1|reasoner)|qwq)/i.test(bare);
}

function buildNodeLlmConfig(llmConfig, { overviewLowReasoning, isDocumentOverview }) {
  const clone = { ...llmConfig };
  if (overviewLowReasoning === true && isReasoningEffortCapableModel(clone)) clone.reasoningEffort = 'low';
  const cap = isDocumentOverview ? 2800 : 1600;
  const presetMax = Number(clone.maxOutputTokens);
  clone.maxOutputTokens = Number.isFinite(presetMax) && presetMax > 0 ? Math.min(Math.trunc(presetMax), cap) : cap;
  return clone;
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
  active, params, plan, reusable, reusableGroups = new Map(), targetConcurrency, checkSource, execute, persistBatch, committed,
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
  let remaining = plan.units.length - reusable.size;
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

  for (const unit of plan.units) {
    if (reusable.has(unit.unitId)) {
      states.set(unit, 'committed');
      continue;
    }
    const count = unit.childUnitIds.filter(id => !reusable.has(id)).length;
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
    if (unit.parentUnitId) {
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

  const { ragStore, llmConfig = {}, signal: outerSignal } = params;
  const modelKey = cleanString(params.modelKey) || cleanString(llmConfig?.model);
  const requestId = cleanString(params.requestId) || crypto.randomUUID();
  const runId = `overview_${requestId}`;
  const targetConcurrency = clampInteger(params.concurrency, DEFAULT_OVERVIEW_CONCURRENCY,
    MIN_OVERVIEW_CONCURRENCY, MAX_OVERVIEW_CONCURRENCY);
  const maxReads = clampInteger(params.maxSectionReadConcurrency, 6, 1, Math.min(6, targetConcurrency));
  const timeoutMs = clampInteger(params.timeoutMs, DEFAULT_OVERVIEW_TIMEOUT_MS, 1000, 300000);
  const chatFn = params.chatRequestImpl ?? openAiChat;
  const controller = new AbortController();
  const { signal } = controller;
  /** @type {ActiveRun} */
  const active = { controller };
  const onOuterAbort = () => {
    active.stopReason ??= 'external_cancel';
    controller.abort();
  };
  if (outerSignal?.aborted) onOuterAbort();
  else outerSignal?.addEventListener('abort', onOuterAbort, { once: true });
  pauseDocumentOverview(requestId);
  activeOverviewControllers.set(requestId, active);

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

  function result(paused, overview) {
    const status = paused ? 'paused' : 'ready';
    return {
      ok: true, paused, status, overviewStatus: status, requestId, runId,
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
    if (params.expectedStructureFingerprint != null && params.expectedStructureFingerprint !== structureFingerprint) {
      throw structureChanged();
    }
    const prepared = prepareOverview(params, outline, modelKey, structureFingerprint);
    plan = prepared.plan;
    const {
      reusable, reusableGroups, parsedOverview, staleOverview, overviewStale,
      legacyDocType, legacyReadyNodeIds, alreadyReady,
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
    for (const unit of plan.units) {
      if (reusable.has(unit.unitId)) {
        nodeSummaryMap.set(unit.unitId, {
          summary: cleanString(unit.summaryText) || cleanString(unit.summaryPreview),
          keyPoints: [], keyEquationsOrTables: [],
        });
      }
    }
    skippedNodeCount = reusable.size;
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
      const pending = plan.leaves.filter(unit => !reusable.has(unit.unitId)).sort(longestFirst);
      for (const unit of pending) {
        const text = await readSection(unit);
        signal.throwIfAborted();
        prefetched.set(unit, text);
        if (text) break;
        if (unit === pending.at(-1)) throw noOutline();
      }
    }
    if (typeof ragStore?.createAgentRun === 'function') {
      try {
        await ragStore.createAgentRun({
          runId, sessionId: `overview:${canonicalPaperId(documentKey) || documentKey}`,
          startedAt: Date.now(), status: 'running', model: modelKey, presetId: cleanString(llmConfig?.presetId),
          instruction: `overview:${plan.docType}:${lock.documentKey}`,
        });
        agentRunCreated = true;
      } catch { /* Optional run accounting. */ }
    }
    signal.throwIfAborted();
    if (alreadyReady) {
      await finalizeAgentRun('done');
      return result(false, parsedOverview);
    }
    runningPersisted = await persistDocumentOverview('running', previousJson);
    signal.throwIfAborted();

    async function checkSource() {
      if (typeof ragStore?.getDocumentIndexStatus !== 'function') return;
      const status = await ragStore.getDocumentIndexStatus({ ...lock, checkSource: true, requestId });
      if (status === null && (lock.expectedSourceSignature || lock.sourceRevision != null)) throw sourceChanged();
      assertCurrentSource(lock, status);
    }

    const totals = { leaf: plan.leaves.length, chapter: plan.parents.length, document: plan.estimatedDocumentSynthesisCalls };
    const completed = {
      leaf: plan.leaves.filter(unit => reusable.has(unit.unitId)).length,
      chapter: plan.parents.filter(unit => reusable.has(unit.unitId)).length,
      document: reusableGroups.size,
    };
    const documentBudget = Number.isFinite(params.maxDocumentOverviewInputTokens)
      ? Math.max(840, Math.trunc(params.maxDocumentOverviewInputTokens)) : DEFAULT_DOC_OVERVIEW_INPUT_TOKEN_BUDGET;
    /** @type {Row[] | undefined} */
    let chapterCards;
    /** @type {Row | undefined} */
    let finalEntry;
    let finalMetrics;
    const finalLayer = plan.documentGroupUnits.filter(group => group.level === plan.documentGroupUnits.at(-1).level);

    async function execute(unit, deferred) {
      let prompt;
      let phase;
      if (unit.final || unit.groupId) {
        phase = 'document';
        chapterCards ??= buildPlannedCards(plan, nodeSummaryMap);
        if (unit.final) {
          const inputs = finalLayer.length ? finalLayer.map(group => groupSummaries.get(group.groupId)) : chapterCards;
          prompt = buildLongDocDocumentOverviewPrompt({
            ...promptOptions, pageCount, chapterSummaries: budgetCards(inputs, documentBudget),
          });
        } else {
          const inputs = unit.inputUnitIds.map(id => unit.level > 1
            ? groupSummaries.get(id) : unitCard(plan.byId.get(id), nodeSummaryMap));
          prompt = buildLongDocChapterGroupPrompt({
            ...promptOptions, groupId: unit.groupId, groupTitle: unit.title,
            chapterSummaries: budgetCards(inputs, documentBudget),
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
        const sectionText = await readSection(unit);
        if (!sectionText) {
          await checkSource();
        }
        prompt = buildLongDocNodeSummaryPrompt({ ...promptOptions, node: unit, sectionText });
      }
      signal.throwIfAborted();
      if (deferred()) return null;
      const config = buildNodeLlmConfig(llmConfig, {
        overviewLowReasoning: params.overviewLowReasoning, isDocumentOverview: unit.final === true,
      });
      const response = await chatFn(config, prompt.messages, {
        responseFormat: { type: 'json_object' }, signal, timeoutMs, maxRetries: 0,
      });
      signal.throwIfAborted();
      const raw = pickChatText(response);
      const callUsage = extractResponseUsage(response, prompt.messages, raw);
      const turn = ++llmCallsUsed;
      unaccounted.promptTokens += callUsage.promptTokens;
      unaccounted.completionTokens += callUsage.completionTokens;
      const parsed = unit.final ? parseAndNormalizeDocumentOverviewResponse(raw, {
        ...promptOptions, pageCount, chapterSummaries: chapterCards,
      }) : parseAndNormalizeNodeSummaryResponse(raw, { node: unit, docType: plan.docType });
      return { unit, phase, parsed, callUsage, turn, title: unit.final ? paperTitle : unit.title };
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
        nodeId: unit.primaryNodeId, summaryText: parsed.formattedText, summaryStatus: 'ready',
        summaryModelKey: modelKey, summaryInputFingerprint: unit.unitFingerprint,
      }));
      if (items.length && typeof ragStore?.saveNodeSummariesBatch === 'function') {
        const saved = await ragStore.saveNodeSummariesBatch({ ...lock, items, runEvents: agentRunCreated ? events : [] });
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
      active, params, plan, reusable, reusableGroups, targetConcurrency, checkSource, execute, persistBatch, committed,
    });
    signal.throwIfAborted();
    if (!finalEntry || !chapterCards) throw new Error('Document overview synthesis did not complete');
    const normalized = finalEntry.parsed;
    const overview = {
      ...normalized, version: 2, documentKey: lock.documentKey, sourceType: lock.sourceType,
      paperTitle: normalized.title || paperTitle, modelKey, generatedAt: Date.now(),
      granularity: plan.granularity, planFingerprint: plan.planFingerprint, structureFingerprint,
      plannedChapters: plan.plannedChapters,
      chapters: chapterCards.map((card, index) => ({ ...card, ...normalized.chapters[index] })),
    };
    const persistedOverviewPayload = (remainingLegacyNodeIds.size > 0 && preservedLegacyNodeDocType)
      ? { ...overview, _legacyNodeDocType: preservedLegacyNodeDocType }
      : overview;
    await persistDocumentOverview('ready', JSON.stringify(persistedOverviewPayload));
    report(finalEntry, finalMetrics);
    await finalizeAgentRun('done');
    return result(false, overview);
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
  const { nodeId, title, depth, ordinal, sectionPath, pageStart, pageEnd, pageNumber,
    pageStartIndex, pageEndIndex, pageRange, absorbedTitles } = unit;
  return {
    nodeId, title, depth, ordinal, sectionPath, pageStart, pageEnd, pageNumber, pageStartIndex, pageEndIndex,
    pageRange, summary: entry?.summary || '', summaryStatus: entry ? 'ready' : 'pending',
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
  // A version 1 card can still use its node to fill missing page metadata.
  const savedCards = Array.isArray(parsedOverview?.chapters)
    ? parsedOverview.chapters.filter(card => card && typeof card === 'object') : [];
  const planned = parsedOverview?.version >= 2 || Boolean(parsedOverview?.planFingerprint);
  const chapters = (savedCards.length ? savedCards : tree.topLevelChapters).map(card => {
    const node = tree.byId.get(card.nodeId);
    const summaryText = cleanString(node?.summaryText) || cleanString(node?.summaryPreview);
    const rawPages = resolveNodeOneBasedPages(node, { zeroBased: outlineZeroBased });
    const savedPages = savedCards.length ? resolveNodeOneBasedPages(card) : null;
    const pages = planned ? savedPages ?? rawPages : rawPages ?? savedPages;
    return {
      ...(savedCards.length ? card : {}),
      nodeId: card.nodeId, title: cleanString(card.title) || cleanString(node?.title),
      depth: card.depth ?? node?.depth, ordinal: card.ordinal ?? node?.ordinal,
      sectionPath: card.sectionPath ?? node?.sectionPath,
      pageStart: pages?.pageStart ?? null, pageEnd: pages?.pageEnd ?? null,
      pageNumber: pages?.pageNumber ?? null,
      ...(pages ? { pageStartIndex: pages.pageIndex, pageEndIndex: pages.pageEndIndex } : {}),
      pageRange: formatNodePageRange(pages) || cleanString(card.pageRange),
      summary: cleanString(card.summary) || summaryText, summaryText,
      summaryStatus: card.summaryStatus || node?.summaryStatus || (summaryText || card.summary ? 'ready' : 'pending'),
      summaryModelKey: cleanString(node?.summaryModelKey ?? parsedOverview?.modelKey),
      keyPoints: Array.isArray(card.keyPoints) ? card.keyPoints : [],
      keyEquationsOrTables: Array.isArray(card.keyEquationsOrTables) ? card.keyEquationsOrTables : [],
    };
  });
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
  const completedNodeCount = nodes.filter(node => node.summaryStatus === 'ready'
    && (cleanString(node.summaryText) || cleanString(node.summaryPreview))).length;
  const status = rawStatus || (parsedOverview ? 'ready' : (completedNodeCount > 0 ? 'paused' : 'idle'));

  return {
    ok: true,
    excluded: false,
    documentKey: resolvedDocumentKey,
    sourceType: resolvedSourceType,
    docType: normalizeOverviewDocType(parsedOverview?.docType ?? outline.docType),
    pageCount: outline.pageCount,
    status,
    overviewStatus: status,
    overviewModelKey: cleanString(outline.document?.overviewModelKey ?? parsedOverview?.modelKey),
    overview: parsedOverview,
    ...(staleOverview ? { staleOverview } : {}),
    structureFingerprint, planFingerprint: parsedOverview?.planFingerprint,
    plannedChapters: parsedOverview?.plannedChapters, granularity: parsedOverview?.granularity,
    chapters,
    nodes,
    totalNodes: nodes.length,
    completedNodeCount,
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
 * Build a valid ADR-0002 Tiptap JSON Note payload + canonical `anchors[]` array
 * with `paperquay://anchor/<id>` links and `noteAnchorBlock` cards pointing to each chapter.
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
      return {
        nodeId: cleanString(chapter?.nodeId) || `chapter_${index + 1}`,
        title: cleanString(chapter?.title) || cleanString(node?.title) || `Chapter ${index + 1}`,
        pageStart: resolvedPages?.pageStart ?? null,
        pageEnd: resolvedPages?.pageEnd ?? null,
        pageIndex: resolvedPages?.pageIndex ?? null,
        pageEndIndex: resolvedPages?.pageEndIndex ?? null,
        pageRange: fallbackPageRange || cleanString(chapter?.pageRange),
        summary: cleanString(chapter?.summary) || cleanString(node?.summaryText || node?.summaryPreview),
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
        return {
          nodeId: cleanString(node.nodeId) || `chapter_${index + 1}`,
          title: cleanString(node.title) || `Chapter ${index + 1}`,
          pageStart: resolvedPages?.pageStart ?? null,
          pageEnd: resolvedPages?.pageEnd ?? null,
          pageIndex: resolvedPages?.pageIndex ?? null,
          pageEndIndex: resolvedPages?.pageEndIndex ?? null,
          pageRange: formatNodePageRange(node, { zeroBased: rawNodesZeroBased }),
          summary: cleanString(node.summaryText || node.summaryPreview),
          keyPoints: [],
          keyEquationsOrTables: [],
        };
      });
  }

  const createdAt = Date.now();
  /** @type {Array<{ id: string; paperId?: string; label: string; sourceTitle: string; excerpt: string; source: 'pdf' | 'blocks'; pageIndex: number; pageEndIndex?: number; pdfPage: number; pdfPageEnd?: number; pdfLocation: { pageNumber: number }; nodeId: string; createdAt: number }>} */
  const anchors = [];
  const mdLines = [];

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

  const executiveSummary = cleanString(overview?.executiveSummary);
  if (executiveSummary) {
    mdLines.push(isEnglish ? '## Executive Summary' : '## 全文总览');
    mdLines.push('');
    mdLines.push(executiveSummary);
    mdLines.push('');
  }

  const coreThemes = Array.isArray(overview?.coreThemes)
    ? overview.coreThemes.map(cleanString).filter(Boolean)
    : [];
  if (coreThemes.length > 0) {
    mdLines.push(isEnglish ? '## Core Themes' : '## 核心主线');
    mdLines.push('');
    for (const theme of coreThemes) {
      mdLines.push(`- ${theme}`);
    }
    mdLines.push('');
  }

  const readingGuide = cleanString(overview?.readingGuide);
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

      mdLines.push(`### ${chapter.title} ([${label}](paperquay://anchor/${anchorId}))`);
      mdLines.push('');
      mdLines.push(`> 📎 [${label}](paperquay://anchor/${anchorId})`);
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
          const heading = [section.title, section.pageRange].filter(Boolean).join(' · ');
          mdLines.push(`- **${heading}** ${cleanString(section.summary)}`);
        }
        mdLines.push('');
      }
      if (Array.isArray(chapter.keyPoints) && chapter.keyPoints.length > 0) {
        for (const point of chapter.keyPoints) {
          const text = cleanString(point);
          if (text) mdLines.push(`- ${text}`);
        }
        mdLines.push('');
      }
      if (Array.isArray(chapter.keyEquationsOrTables) && chapter.keyEquationsOrTables.length > 0) {
        const items = chapter.keyEquationsOrTables.map(cleanString).filter(Boolean);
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
    ? overview.keyTakeaways.map(cleanString).filter(Boolean)
    : [];
  if (keyTakeaways.length > 0) {
    mdLines.push(isEnglish ? '## Key Takeaways' : '## 核心收获');
    mdLines.push('');
    for (const takeaway of keyTakeaways) {
      mdLines.push(`- ${takeaway}`);
    }
    mdLines.push('');
  }

  const limitations = cleanString(overview?.limitationsOrCaveats);
  if (limitations) {
    mdLines.push(isEnglish ? '## Limitations & Caveats' : '## 局限与边界');
    mdLines.push('');
    mdLines.push(limitations);
    mdLines.push('');
  }

  const markdown = mdLines.join('\n').trim();
  const parsedDoc = parseMarkdownToTiptap(markdown, { anchors });
  const contentJson = appendNoteAnchorBlocks(parsedDoc, anchors);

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
  };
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
  });

  const created = await Promise.resolve(noteStore.createNote({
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

  return {
    ok: true,
    noteId: cleanString(created?.id),
    title: cleanString(created?.title) || payload.title,
    anchorCount: payload.anchorCount,
    chapterCount: payload.chapterCount,
    note: created,
  };
}

module.exports = {
  DEFAULT_EXCLUDED_OVERVIEW_ROLES,
  DEFAULT_OVERVIEW_CONCURRENCY,
  MAX_OVERVIEW_CONCURRENCY,
  MIN_OVERVIEW_CONCURRENCY,
  OVERVIEW_DOC_TYPES,
  OVERVIEW_PROGRESS_EVENT,
  buildOverviewNotePayload,
  estimateDocumentOverview,
  exportOverviewToNote,
  generateDocumentOverview,
  getDocumentOverview,
  isDocumentExcluded,
  pauseDocumentOverview,
};
