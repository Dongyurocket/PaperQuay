'use strict';

/**
 * On-demand resumable two-layer long-document chapter overview engine (Release 4 / v0.11.0).
 *
 * Pure Node / Worker / test safe — zero `electron` imports.
 *
 * Guarantees:
 * - NEVER auto-triggers on ingest; explicit on-demand API only.
 * - Deterministic pre-flight cost estimation (`estimateDocumentOverview`) makes ZERO LLM calls.
 * - Strict ADR-0003 guard (`excludedDocumentKeys`) blocks generation/export with coded error
 *   `RAG_DOCUMENT_EXCLUDED` before making any LLM call or writing any accounting record.
 * - Bottom-up two-layer execution (leaves -> parent chapters -> top-level document guide)
 *   with bounded concurrency (`1..6`, default `3`), immediate per-node persistence to `rag_nodes`,
 *   `agent_runs` token accounting, and clean pause/resume with zero duplicate billing.
 * - One-click export (`exportOverviewToNote`) writes valid Tiptap JSON with `paperquay://anchor/<id>`
 *   strictly to PaperQuay's SQLite `noteStore` (ADR-0002) and NEVER mutates or syncs Obsidian Vault.
 */

const crypto = require('node:crypto');
const { openAiChat } = require('../openAiTransport.cjs');
const {
  OVERVIEW_DOC_TYPES,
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

/** @type {Map<string, AbortController>} */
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
  const excluded = excludedDocumentKeys instanceof Set
    ? buildExcludedKeySet(excludedDocumentKeys)
    : buildExcludedKeySet(excludedDocumentKeys);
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
 * Convert an outline node into a 1-based page descriptor suitable for prompts and cards.
 * @param {Record<string, any>} node
 * @param {{ zeroBased?: boolean }} [options]
 * @returns {Record<string, any>}
 */
function normalizePromptNodePages(node, options = {}) {
  const resolved = resolveNodeOneBasedPages(node, options);
  if (!resolved) return node;
  return {
    ...node,
    pageStart: resolved.pageStart,
    pageEnd: resolved.pageEnd,
    pageNumber: resolved.pageNumber,
    pageStartIndex: resolved.pageIndex,
    pageEndIndex: resolved.pageEndIndex,
  };
}

/**
 * Determine whether an outline node already has a reusable persisted summary for `modelKey`.
 * @param {Record<string, any> | null | undefined} node
 * @param {string} modelKey
 * @param {boolean} [forceRegenerate]
 * @returns {boolean}
 */
function isNodeSummaryReusable(node, modelKey, forceRegenerate = false) {
  if (forceRegenerate) return false;
  if (!node || typeof node !== 'object') return false;
  if (cleanString(node.summaryStatus).toLowerCase() !== 'ready') return false;
  const hasSummaryText = Boolean(cleanString(node.summaryText) || cleanString(node.summaryPreview));
  if (!hasSummaryText) return false;
  const wantedModel = cleanString(modelKey);
  const existingModel = cleanString(node.summaryModelKey);
  if (wantedModel && existingModel && existingModel !== wantedModel) {
    return false;
  }
  return true;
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
 *   excludedDocumentKeys?: string[];
 * }} params
 */
async function loadFullDocumentOutline({ ragStore, documentKey, sourceType, excludedDocumentKeys }) {
  const empty = {
    sourceRevision: undefined,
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

  while (allNodes.length < MAX_OUTLINE_NODES) {
    const page = await Promise.resolve(ragStore.getDocumentOutlineTree({
      documentKey,
      ...(sourceType ? { sourceType } : {}),
      offset,
      limit: DEFAULT_OUTLINE_PAGE_LIMIT,
      ...(Array.isArray(excludedDocumentKeys) && excludedDocumentKeys.length
        ? { excludedDocumentKeys }
        : {}),
    }));

    if (!page || typeof page !== 'object') break;
    if (firstResponse && page.sourceRevision !== firstResponse.sourceRevision) {
      throw new Error('rag_source_revision_mismatch');
    }
    if (!firstResponse) firstResponse = page;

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
        documentKey,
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
    sourceRevision: firstResponse?.sourceRevision,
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
 * Partition outline nodes into eligible nodes, excluded noise nodes, leaves (Layer 1),
 * parent nodes (Layer 2), and top-level chapters.
 *
 * @param {Array<Record<string, any>>} rawNodes
 * @param {Set<string>} excludedRoles
 */
function partitionOutlineNodes(rawNodes, excludedRoles) {
  /** @type {Array<Record<string, any>>} */
  const eligible = [];
  let excludedNoiseNodeCount = 0;

  for (const node of Array.isArray(rawNodes) ? rawNodes : []) {
    if (!node || typeof node !== 'object') continue;
    const nodeId = cleanString(node.nodeId);
    if (!nodeId) continue;
    const role = cleanString(node.role).toLowerCase() || 'body';
    if (excludedRoles.has(role)) {
      excludedNoiseNodeCount += 1;
      continue;
    }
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
  /** @type {Map<string, Array<Record<string, any>>>} */
  const childrenByParent = new Map();

  for (const node of eligible) {
    if (node.parentNodeId && byId.has(node.parentNodeId)) {
      const list = childrenByParent.get(node.parentNodeId) ?? [];
      list.push(node);
      childrenByParent.set(node.parentNodeId, list);
    }
  }

  /** @type {Array<Record<string, any>>} */
  const leaves = [];
  /** @type {Array<Record<string, any>>} */
  const parents = [];
  /** @type {Array<Record<string, any>>} */
  const topLevelChapters = [];

  for (const node of eligible) {
    const children = childrenByParent.get(node.nodeId) ?? [];
    if (children.length === 0) {
      leaves.push(node);
    } else {
      parents.push(node);
    }
    if (!node.parentNodeId || !byId.has(node.parentNodeId)) {
      topLevelChapters.push(node);
    }
  }

  return {
    eligible,
    excludedNoiseNodeCount,
    byId,
    childrenByParent,
    leaves,
    parents,
    topLevelChapters,
  };
}

/**
 * Deterministic pre-flight cost estimate for generating a long-document overview.
 * Makes ZERO LLM calls.
 *
 * @param {{
 *   ragStore: any;
 *   documentKey: string;
 *   sourceType?: string;
 *   docType?: string;
 *   modelKey?: string;
 *   excludedDocumentKeys?: string[];
 *   includeCompleted?: boolean;
 *   excludeRoles?: string[];
 * }} params
 */
async function estimateDocumentOverview(params) {
  const documentKey = cleanString(params?.documentKey);
  if (!documentKey) {
    throw createOverviewError('OVERVIEW_INVALID_ARGS', 'documentKey is required');
  }
  const sourceType = cleanString(params?.sourceType) || 'mineru-markdown';
  const modelKey = cleanString(params?.modelKey);
  const includeCompleted = params?.includeCompleted === true;
  const excludedSet = buildExcludedKeySet(params?.excludedDocumentKeys);

  if (isDocumentExcluded(documentKey, excludedSet)) {
    return {
      ok: false,
      excluded: true,
      code: 'RAG_DOCUMENT_EXCLUDED',
      documentKey,
      sourceType,
      docType: normalizeOverviewDocType(params?.docType),
      pageCount: 0,
      totalNodes: 0,
      chapterCount: 0,
      leafCount: 0,
      completedNodeCount: 0,
      pendingNodeCount: 0,
      estimatedInputTokens: 0,
      estimatedOutputTokens: 0,
      estimatedTotalTokens: 0,
      estimatedCalls: 0,
      modelKey,
      alreadyReady: false,
      excludedNoiseNodeCount: 0,
    };
  }

  const outline = await loadFullDocumentOutline({
    ragStore: params?.ragStore,
    documentKey,
    sourceType: cleanString(params?.sourceType) || undefined,
    excludedDocumentKeys: [...excludedSet],
  });

  const resolvedSourceType = cleanString(params?.sourceType)
    || cleanString(outline.document?.sourceType)
    || 'mineru-markdown';
  const resolvedDocType = params?.docType
    ? normalizeOverviewDocType(params.docType)
    : outline.docType;
  const excludedRoles = normalizeExcludedRoles(params?.excludeRoles);
  const tree = partitionOutlineNodes(outline.nodes, excludedRoles);

  const totalNodes = tree.eligible.length;
  const chapterCount = tree.topLevelChapters.length;
  const leafCount = tree.leaves.length;

  let completedNodeCount = 0;
  /** @type {Array<Record<string, any>>} */
  const nodesToEstimate = [];
  for (const node of tree.eligible) {
    const reusable = isNodeSummaryReusable(node, modelKey, false);
    if (reusable) {
      completedNodeCount += 1;
      if (includeCompleted) nodesToEstimate.push(node);
    } else {
      nodesToEstimate.push(node);
    }
  }

  const pendingNodeCount = totalNodes - completedNodeCount;

  const doc = outline.document;
  const docOverviewReusable = Boolean(
    doc
    && cleanString(doc.overviewStatus).toLowerCase() === 'ready'
    && parseJsonSafely(doc.overviewJson)
    && (!modelKey || !cleanString(doc.overviewModelKey) || cleanString(doc.overviewModelKey) === modelKey),
  );
  const alreadyReady = totalNodes > 0 && pendingNodeCount === 0 && docOverviewReusable;

  let estimatedInputTokens = 0;
  let estimatedOutputTokens = 0;

  for (const node of nodesToEstimate) {
    const children = tree.childrenByParent.get(node.nodeId) ?? [];
    if (children.length === 0) {
      const rawNodeTokens = Number(node.tokenEstimate);
      const fallbackChunkTokens = Math.max(1, Math.trunc(Number(node.chunkCount) || 1)) * 350;
      const sectionInput = Number.isFinite(rawNodeTokens) && rawNodeTokens > 0
        ? Math.min(MAX_SECTION_INPUT_TOKENS, Math.max(150, Math.trunc(rawNodeTokens)))
        : Math.min(MAX_SECTION_INPUT_TOKENS, fallbackChunkTokens);
      estimatedInputTokens += sectionInput + NODE_PROMPT_OVERHEAD_TOKENS;
      estimatedOutputTokens += ESTIMATED_LEAF_OUTPUT_TOKENS;
    } else {
      const childSummaryTokens = Math.min(MAX_SECTION_INPUT_TOKENS, children.length * 380);
      estimatedInputTokens += childSummaryTokens + NODE_PROMPT_OVERHEAD_TOKENS;
      estimatedOutputTokens += ESTIMATED_CHAPTER_OUTPUT_TOKENS;
    }
  }

  const needsDocumentCall = totalNodes > 0 && (includeCompleted || pendingNodeCount > 0 || !docOverviewReusable);
  if (needsDocumentCall) {
    estimatedInputTokens += Math.min(MAX_SECTION_INPUT_TOKENS * 2, Math.max(1, chapterCount) * 420)
      + DOC_OVERVIEW_PROMPT_OVERHEAD_TOKENS;
    estimatedOutputTokens += ESTIMATED_DOC_OVERVIEW_OUTPUT_TOKENS;
  }

  const estimatedCalls = nodesToEstimate.length + (needsDocumentCall ? 1 : 0);
  const estimatedTotalTokens = estimatedInputTokens + estimatedOutputTokens;

  return {
    ok: true,
    documentKey,
    sourceType: resolvedSourceType,
    docType: resolvedDocType,
    pageCount: outline.pageCount,
    totalNodes,
    chapterCount,
    leafCount,
    completedNodeCount,
    pendingNodeCount,
    estimatedInputTokens,
    estimatedOutputTokens,
    estimatedTotalTokens,
    estimatedCalls,
    modelKey,
    alreadyReady,
    excludedNoiseNodeCount: tree.excludedNoiseNodeCount,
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
  const controller = activeOverviewControllers.get(key);
  if (!controller) return { paused: false, requestId: key };
  controller.abort();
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
 * @param {{
 *   ragStore: any;
 *   documentKey: string;
 *   sourceType: string;
 *   node: Record<string, any>;
 *   excludedDocumentKeys: string[];
 *   maxTokens?: number;
 * }} params
 * @returns {Promise<string>}
 */
async function readNodeSectionText({
  ragStore,
  documentKey,
  sourceType,
  node,
  excludedDocumentKeys,
  maxTokens = MAX_SECTION_INPUT_TOKENS,
}) {
  if (!ragStore || typeof ragStore.readDocumentSection !== 'function') {
    return cleanString(node.summaryText || node.summaryPreview || node.title);
  }

  /** @type {string[]} */
  const formattedChunks = [];
  let offsetChunks = 0;
  let accumulatedTokens = 0;
  const maxPagesToRead = 6;

  for (let page = 0; page < maxPagesToRead && accumulatedTokens < maxTokens; page += 1) {
    const remainingBudget = Math.max(256, maxTokens - accumulatedTokens);
    const result = await Promise.resolve(ragStore.readDocumentSection({
      documentKey,
      sourceType,
      nodeId: node.nodeId,
      offsetChunks,
      limitChunks: 24,
      maxTokens: remainingBudget,
      ...(excludedDocumentKeys.length ? { excludedDocumentKeys } : {}),
    }));

    const chunks = Array.isArray(result?.chunks) ? result.chunks : [];
    if (chunks.length === 0) break;

    for (const chunk of chunks) {
      const chunkText = cleanString(chunk?.text ?? chunk?.content);
      if (!chunkText) continue;
      const chunkId = cleanString(chunk?.chunkId ?? chunk?.id);
      const rawPageNum = Number(chunk?.pageNumber);
      const rawPageIdx = Number(chunk?.pageIndex);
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

    if (!result?.hasMore || result?.truncated || accumulatedTokens >= maxTokens) break;
    const nextOffset = Number(result.nextOffsetChunks);
    if (Number.isInteger(nextOffset) && nextOffset > offsetChunks) {
      offsetChunks = nextOffset;
    } else {
      offsetChunks += chunks.length;
    }
  }

  const joined = formattedChunks.join('\n\n').trim();
  if (!joined) {
    return cleanString(node.title);
  }
  return trimTextToTokenBudget(joined, maxTokens);
}

/**
 * Bounded-concurrency worker loop that stops scheduling new work on abort.
 *
 * @template T
 * @param {T[]} items
 * @param {number} concurrency
 * @param {AbortSignal} signal
 * @param {(item: T, index: number) => Promise<void>} worker
 */
async function runBoundedQueue(items, concurrency, signal, worker) {
  if (!items.length) return;
  let cursor = 0;
  /** @type {unknown} */
  let fatalError = null;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));

  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (true) {
      if (signal.aborted || fatalError) return;
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      try {
        await worker(items[index], index);
      } catch (error) {
        if (signal.aborted || isAbortLikeError(error)) {
          return;
        }
        if (!fatalError) fatalError = error;
        return;
      }
    }
  }));

  if (fatalError && !signal.aborted) {
    throw fatalError;
  }
}

/**
 * @param {any} error
 * @returns {boolean}
 */
function isAbortLikeError(error) {
  if (!error) return false;
  if (error.name === 'AbortError' || error.code === 'OVERVIEW_PAUSED') return true;
  return /aborted|cancelled|canceled/i.test(String(error.message ?? ''));
}

/**
 * Generate (or resume) a two-layer chapter overview and document guide on demand.
 *
 * @param {{
 *   ragStore: any;
 *   documentKey: string;
 *   sourceType?: string;
 *   docType?: string;
 *   paperTitle?: string;
 *   llmConfig?: Record<string, any>;
 *   modelKey?: string;
 *   responseLanguage?: string;
 *   concurrency?: number;
 *   forceRegenerate?: boolean;
 *   requestId?: string;
 *   signal?: AbortSignal;
 *   onProgress?: (progress: {
 *     phase: 'leaf' | 'chapter' | 'document';
 *     completed: number;
 *     total: number;
 *     currentNodeId: string | null;
 *     currentNodeTitle: string;
 *     tokensUsed: { promptTokens: number; completionTokens: number; totalTokens: number };
 *   }) => void;
 *   excludedDocumentKeys?: string[];
 *   excludeRoles?: string[];
 *   timeoutMs?: number;
 *   chatRequestImpl?: (options: any, messages: any, extra?: any) => Promise<any>;
 * }} params
 */
async function generateDocumentOverview(params) {
  const documentKey = cleanString(params?.documentKey);
  if (!documentKey) {
    throw createOverviewError('OVERVIEW_INVALID_ARGS', 'documentKey is required');
  }

  const excludedSet = buildExcludedKeySet(params?.excludedDocumentKeys);
  // Strict ADR-0003 guard: reject excluded papers BEFORE any LLM calls or DB writes!
  if (isDocumentExcluded(documentKey, excludedSet)) {
    throw createOverviewError(
      'RAG_DOCUMENT_EXCLUDED',
      `Document "${documentKey}" is excluded from RAG (rag_enabled = 0).`,
    );
  }

  const ragStore = params?.ragStore;
  const llmConfig = params?.llmConfig && typeof params.llmConfig === 'object' ? params.llmConfig : {};
  const resolvedModelKey = cleanString(params?.modelKey) || cleanString(llmConfig.model);
  const responseLanguage = cleanString(params?.responseLanguage) || 'Simplified Chinese';
  const concurrency = clampInteger(
    params?.concurrency,
    DEFAULT_OVERVIEW_CONCURRENCY,
    MIN_OVERVIEW_CONCURRENCY,
    MAX_OVERVIEW_CONCURRENCY,
  );
  const forceRegenerate = params?.forceRegenerate === true;
  const resolvedRequestId = cleanString(params?.requestId) || crypto.randomUUID();
  const onProgress = typeof params?.onProgress === 'function' ? params.onProgress : () => {};
  const chatFn = typeof params?.chatRequestImpl === 'function' ? params.chatRequestImpl : openAiChat;
  const timeoutMs = clampInteger(params?.timeoutMs, DEFAULT_OVERVIEW_TIMEOUT_MS, 1_000, 300_000);

  const controller = new AbortController();
  const outerSignal = params?.signal;
  const onOuterAbort = () => controller.abort();
  if (outerSignal) {
    if (outerSignal.aborted) {
      controller.abort();
    } else {
      outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    }
  }
  activeOverviewControllers.get(resolvedRequestId)?.abort();
  activeOverviewControllers.set(resolvedRequestId, controller);

  const excludedList = [...excludedSet];
  const runId = `overview_${resolvedRequestId}`;
  const sessionId = `overview:${canonicalPaperId(documentKey) || documentKey}`;
  let agentRunCreated = false;
  let llmCallsUsed = 0;
  let unaccountedPromptTokens = 0;
  let unaccountedCompletionTokens = 0;
  const tokensUsed = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };

  /**
   * @param {string} phase
   * @param {string | null} nodeId
   * @param {string} title
   * @param {number} completed
   * @param {number} total
   * @param {{ promptTokens: number; completionTokens: number; totalTokens: number }} callUsage
   */
  async function recordRunUsage(phase, nodeId, title, completed, total, callUsage) {
    tokensUsed.promptTokens += callUsage.promptTokens;
    tokensUsed.completionTokens += callUsage.completionTokens;
    tokensUsed.totalTokens += callUsage.totalTokens;

    if (agentRunCreated && typeof ragStore?.appendAgentRunEvent === 'function') {
      try {
        await Promise.resolve(ragStore.appendAgentRunEvent({
          runId,
          kind: 'stage_progress',
          ts: Date.now(),
          promptTokens: callUsage.promptTokens,
          completionTokens: callUsage.completionTokens,
          turn: llmCallsUsed,
          payload: { phase, nodeId, title, completed, total },
        }));
        return;
      } catch {
        // Fall through to finishAgentRun accumulation if event append fails.
      }
    }
    unaccountedPromptTokens += callUsage.promptTokens;
    unaccountedCompletionTokens += callUsage.completionTokens;
  }

  /**
   * @param {'done' | 'aborted' | 'error'} status
   */
  async function finalizeAgentRun(status) {
    if (!agentRunCreated || typeof ragStore?.finishAgentRun !== 'function') return;
    try {
      await Promise.resolve(ragStore.finishAgentRun({
        runId,
        status,
        finishedAt: Date.now(),
        promptTokens: unaccountedPromptTokens,
        completionTokens: unaccountedCompletionTokens,
        turns: llmCallsUsed,
      }));
    } catch {}
  }

  /** @param {string} status @param {string | null} overviewJson @param {string} sourceType @param {string} docType */
  async function persistDocumentOverview(status, overviewJson, sourceType, docType) {
    if (typeof ragStore?.saveDocumentOverview !== 'function') return;
    await Promise.resolve(ragStore.saveDocumentOverview({
      documentKey,
      sourceRevision,
      sourceType,
      overviewStatus: status,
      overviewJson,
      overviewModelKey: resolvedModelKey,
      docType,
    }));
  }

  async function checkSource() {
    if (sourceRevision == null) return;
    await ragStore.getDocumentIndexStatus({
      documentKey, sourceType: resolvedSourceType, sourceRevision, checkSource: true,
    });
  }

  /** @type {number | undefined} */
  let sourceRevision;
  let resolvedSourceType = cleanString(params?.sourceType) || 'mineru-markdown';
  let resolvedDocType = normalizeOverviewDocType(params?.docType);
  /** @type {string | null} */
  let existingOverviewJsonStr = null;
  let trackedPageCount = 0;
  let trackedTotalNodes = 0;
  let trackedCompletedNodes = 0;
  let trackedSkippedNodes = 0;
  /** @type {Array<Record<string, any>>} */
  let trackedChapters = [];

  try {
    const outline = await loadFullDocumentOutline({
      ragStore,
      documentKey,
      sourceType: cleanString(params?.sourceType) || undefined,
      excludedDocumentKeys: excludedList,
    });

    sourceRevision = outline.sourceRevision;
    resolvedSourceType = cleanString(params?.sourceType)
      || cleanString(outline.document?.sourceType)
      || 'mineru-markdown';
    resolvedDocType = params?.docType
      ? normalizeOverviewDocType(params.docType)
      : outline.docType;
    trackedPageCount = outline.pageCount;
    const resolvedTitle = cleanString(params?.paperTitle)
      || cleanString(outline.document?.title)
      || documentKey;
    const existingOverviewObj = parseJsonSafely(outline.document?.overviewJson);
    existingOverviewJsonStr = existingOverviewObj
      ? JSON.stringify(existingOverviewObj)
      : (typeof outline.document?.overviewJson === 'string' ? outline.document.overviewJson : null);

    const excludedRoles = normalizeExcludedRoles(params?.excludeRoles);
    const outlineZeroBased = detectZeroBasedOutlineNodes(outline.nodes);
    const tree = partitionOutlineNodes(outline.nodes, excludedRoles);
    trackedTotalNodes = tree.eligible.length;

    if (tree.eligible.length === 0) {
      throw createOverviewError(
        'OVERVIEW_NO_OUTLINE_NODES',
        `No eligible outline nodes available for document "${documentKey}".`,
      );
    }

    if (typeof ragStore?.createAgentRun === 'function') {
      try {
        await Promise.resolve(ragStore.createAgentRun({
          runId,
          sessionId,
          startedAt: Date.now(),
          status: 'running',
          model: resolvedModelKey || cleanString(llmConfig.model),
          presetId: cleanString(llmConfig.presetId),
          instruction: `overview:${resolvedDocType}:${documentKey}`,
        }));
        agentRunCreated = true;
      } catch {
        agentRunCreated = false;
      }
    }

    if (controller.signal.aborted) {
      await persistDocumentOverview('paused', existingOverviewJsonStr, resolvedSourceType, resolvedDocType);
      await finalizeAgentRun('aborted');
      return {
        ok: true,
        paused: true,
        status: 'paused',
        overviewStatus: 'paused',
        requestId: resolvedRequestId,
        documentKey,
        sourceType: resolvedSourceType,
        docType: resolvedDocType,
        pageCount: outline.pageCount,
        totalNodes: tree.eligible.length,
        completedNodeCount: 0,
        skippedNodeCount: 0,
        llmCallsUsed,
        tokensUsed: { ...tokensUsed },
        runId,
        overview: existingOverviewObj,
        chapters: [],
      };
    }

    await persistDocumentOverview('running', existingOverviewJsonStr, resolvedSourceType, resolvedDocType);

    /** @type {Map<string, { summary: string; keyPoints: string[]; keyEquationsOrTables: string[]; pageRange: string; formattedText: string }>} */
    const nodeSummaryMap = new Map();
    let skippedNodeCount = 0;

    // Seed reusable summaries from persisted rag_nodes (enabling zero-duplicate-billing resume).
    for (const node of tree.eligible) {
      if (isNodeSummaryReusable(node, resolvedModelKey, forceRegenerate)) {
        const text = cleanString(node.summaryText) || cleanString(node.summaryPreview);
        nodeSummaryMap.set(node.nodeId, {
          summary: text,
          keyPoints: [],
          keyEquationsOrTables: [],
          pageRange: formatNodePageRange(node, { zeroBased: outlineZeroBased }),
          formattedText: text,
        });
        skippedNodeCount += 1;
      }
    }
    trackedSkippedNodes = skippedNodeCount;
    trackedCompletedNodes = nodeSummaryMap.size;

    // ---- Layer 1: Leaf nodes (sections / flat chapters) ----
    const pendingLeaves = tree.leaves.filter((node) => !nodeSummaryMap.has(node.nodeId));
    let completedLeaves = tree.leaves.length - pendingLeaves.length;

    await runBoundedQueue(pendingLeaves, concurrency, controller.signal, async (node) => {
      if (controller.signal.aborted) return;
      const sectionText = await readNodeSectionText({
        ragStore,
        documentKey,
        sourceType: resolvedSourceType,
        node,
        excludedDocumentKeys: excludedList,
      });
      if (controller.signal.aborted) return;

      const promptNode = normalizePromptNodePages(node, { zeroBased: outlineZeroBased });
      const prompt = buildLongDocNodeSummaryPrompt({
        docType: resolvedDocType,
        node: promptNode,
        sectionText,
        responseLanguage,
        paperTitle: resolvedTitle,
      });
      await checkSource();
      const response = await chatFn(llmConfig, prompt.messages, {
        responseFormat: { type: 'json_object' },
        signal: controller.signal,
        timeoutMs,
        maxRetries: 1,
      });
      if (controller.signal.aborted) return;

      const rawText = pickChatText(response);
      llmCallsUsed += 1;
      const parsed = parseAndNormalizeNodeSummaryResponse(rawText, { node: promptNode, docType: resolvedDocType });
      const callUsage = extractResponseUsage(response, prompt.messages, rawText);

      if (typeof ragStore?.saveNodeSummary === 'function') {
        await Promise.resolve(ragStore.saveNodeSummary({
          documentKey,
          sourceRevision,
          sourceType: resolvedSourceType,
          nodeId: node.nodeId,
          summaryText: parsed.formattedText,
          summaryStatus: 'ready',
          summaryModelKey: resolvedModelKey,
        }));
      }

      nodeSummaryMap.set(node.nodeId, parsed);
      trackedCompletedNodes = nodeSummaryMap.size;
      completedLeaves += 1;
      await recordRunUsage('leaf', node.nodeId, cleanString(node.title), completedLeaves, tree.leaves.length, callUsage);
      onProgress({
        phase: 'leaf',
        completed: completedLeaves,
        total: tree.leaves.length,
        currentNodeId: node.nodeId,
        currentNodeTitle: cleanString(node.title),
        tokensUsed: { ...tokensUsed },
      });
    });

    if (controller.signal.aborted) {
      await persistDocumentOverview('paused', existingOverviewJsonStr, resolvedSourceType, resolvedDocType);
      await finalizeAgentRun('aborted');
      return {
        ok: true,
        paused: true,
        status: 'paused',
        overviewStatus: 'paused',
        requestId: resolvedRequestId,
        documentKey,
        sourceType: resolvedSourceType,
        docType: resolvedDocType,
        pageCount: outline.pageCount,
        totalNodes: tree.eligible.length,
        completedNodeCount: nodeSummaryMap.size,
        skippedNodeCount,
        llmCallsUsed,
        tokensUsed: { ...tokensUsed },
        runId,
        overview: existingOverviewObj,
        chapters: buildChapterCardsFromMap(tree.topLevelChapters, nodeSummaryMap, { zeroBased: outlineZeroBased }),
      };
    }

    // ---- Layer 2: Parent nodes / chapters bottom-up (deepest depth -> top depth) ----
    const pendingParentsAll = tree.parents.filter((node) => !nodeSummaryMap.has(node.nodeId));
    let completedParents = tree.parents.length - pendingParentsAll.length;
    const depthLevels = [...new Set(pendingParentsAll.map((node) => node.depth))].sort((a, b) => b - a);

    for (const depth of depthLevels) {
      if (controller.signal.aborted) break;
      const levelNodes = pendingParentsAll.filter((node) => node.depth === depth);

      await runBoundedQueue(levelNodes, concurrency, controller.signal, async (node) => {
        if (controller.signal.aborted) return;
        const children = tree.childrenByParent.get(node.nodeId) ?? [];
        const childSummaries = children.map((child) => {
          const cached = nodeSummaryMap.get(child.nodeId);
          const childPages = resolveNodeOneBasedPages(child, { zeroBased: outlineZeroBased });
          return {
            nodeId: child.nodeId,
            title: cleanString(child.title),
            ...(childPages
              ? {
                  pageStart: childPages.pageStart,
                  pageEnd: childPages.pageEnd,
                  pageNumber: childPages.pageNumber,
                  pageStartIndex: childPages.pageIndex,
                  pageEndIndex: childPages.pageEndIndex,
                }
              : {}),
            pageRange: cached?.pageRange || formatNodePageRange(child, { zeroBased: outlineZeroBased }),
            summary: cached?.summary || cleanString(child.summaryText || child.summaryPreview),
            keyPoints: cached?.keyPoints ?? [],
            keyEquationsOrTables: cached?.keyEquationsOrTables ?? [],
          };
        });

        const promptNode = normalizePromptNodePages(node, { zeroBased: outlineZeroBased });
        const prompt = buildLongDocNodeSummaryPrompt({
          docType: resolvedDocType,
          node: promptNode,
          childSummaries,
          responseLanguage,
          paperTitle: resolvedTitle,
        });
        await checkSource();
        const response = await chatFn(llmConfig, prompt.messages, {
          responseFormat: { type: 'json_object' },
          signal: controller.signal,
          timeoutMs,
          maxRetries: 1,
        });
        if (controller.signal.aborted) return;

        const rawText = pickChatText(response);
        llmCallsUsed += 1;
        const parsed = parseAndNormalizeNodeSummaryResponse(rawText, { node: promptNode, docType: resolvedDocType });
        const callUsage = extractResponseUsage(response, prompt.messages, rawText);

        if (typeof ragStore?.saveNodeSummary === 'function') {
          await Promise.resolve(ragStore.saveNodeSummary({
            documentKey,
            sourceRevision,
            sourceType: resolvedSourceType,
            nodeId: node.nodeId,
            summaryText: parsed.formattedText,
            summaryStatus: 'ready',
            summaryModelKey: resolvedModelKey,
          }));
        }

        nodeSummaryMap.set(node.nodeId, parsed);
        trackedCompletedNodes = nodeSummaryMap.size;
        completedParents += 1;
        await recordRunUsage(
          'chapter',
          node.nodeId,
          cleanString(node.title),
          completedParents,
          tree.parents.length,
          callUsage,
        );
        onProgress({
          phase: 'chapter',
          completed: completedParents,
          total: tree.parents.length,
          currentNodeId: node.nodeId,
          currentNodeTitle: cleanString(node.title),
          tokensUsed: { ...tokensUsed },
        });
      });
    }

    if (controller.signal.aborted) {
      await persistDocumentOverview('paused', existingOverviewJsonStr, resolvedSourceType, resolvedDocType);
      await finalizeAgentRun('aborted');
      return {
        ok: true,
        paused: true,
        status: 'paused',
        overviewStatus: 'paused',
        requestId: resolvedRequestId,
        documentKey,
        sourceType: resolvedSourceType,
        docType: resolvedDocType,
        pageCount: outline.pageCount,
        totalNodes: tree.eligible.length,
        completedNodeCount: nodeSummaryMap.size,
        skippedNodeCount,
        llmCallsUsed,
        tokensUsed: { ...tokensUsed },
        runId,
        overview: existingOverviewObj,
        chapters: buildChapterCardsFromMap(tree.topLevelChapters, nodeSummaryMap, { zeroBased: outlineZeroBased }),
      };
    }

    // ---- Document Overview Synthesis ----
    const chapterCards = buildChapterCardsFromMap(tree.topLevelChapters, nodeSummaryMap, { zeroBased: outlineZeroBased });
    trackedChapters = chapterCards;
    const existingDocOverviewReusable = Boolean(
      !forceRegenerate
      && llmCallsUsed === 0
      && outline.document
      && cleanString(outline.document.overviewStatus).toLowerCase() === 'ready'
      && existingOverviewObj
      && (!resolvedModelKey || !cleanString(outline.document.overviewModelKey) || cleanString(outline.document.overviewModelKey) === resolvedModelKey),
    );

    let overviewObj;
    if (existingDocOverviewReusable && existingOverviewObj) {
      overviewObj = existingOverviewObj;
    } else {
      const docPrompt = buildLongDocDocumentOverviewPrompt({
        docType: resolvedDocType,
        paperTitle: resolvedTitle,
        pageCount: outline.pageCount,
        chapterSummaries: chapterCards,
        responseLanguage,
      });
      await checkSource();
      const docResponse = await chatFn(llmConfig, docPrompt.messages, {
        responseFormat: { type: 'json_object' },
        signal: controller.signal,
        timeoutMs,
        maxRetries: 1,
      });

      if (controller.signal.aborted) {
        await persistDocumentOverview('paused', existingOverviewJsonStr, resolvedSourceType, resolvedDocType);
        await finalizeAgentRun('aborted');
        return {
          ok: true,
          paused: true,
          status: 'paused',
          overviewStatus: 'paused',
          requestId: resolvedRequestId,
          documentKey,
          sourceType: resolvedSourceType,
          docType: resolvedDocType,
          pageCount: outline.pageCount,
          totalNodes: tree.eligible.length,
          completedNodeCount: nodeSummaryMap.size,
          skippedNodeCount,
          llmCallsUsed,
          tokensUsed: { ...tokensUsed },
          runId,
          overview: existingOverviewObj,
          chapters: chapterCards,
        };
      }

      const docRawText = pickChatText(docResponse);
      llmCallsUsed += 1;
      const normalizedDoc = parseAndNormalizeDocumentOverviewResponse(docRawText, {
        docType: resolvedDocType,
        paperTitle: resolvedTitle,
        pageCount: outline.pageCount,
        chapterSummaries: chapterCards,
      });
      const docUsage = extractResponseUsage(docResponse, docPrompt.messages, docRawText);

      overviewObj = {
        version: 1,
        docType: resolvedDocType,
        documentKey,
        sourceType: resolvedSourceType,
        paperTitle: normalizedDoc.title || resolvedTitle,
        pageCount: outline.pageCount,
        modelKey: resolvedModelKey,
        generatedAt: Date.now(),
        executiveSummary: normalizedDoc.executiveSummary,
        coreThemes: normalizedDoc.coreThemes,
        readingGuide: normalizedDoc.readingGuide,
        keyTakeaways: normalizedDoc.keyTakeaways,
        limitationsOrCaveats: normalizedDoc.limitationsOrCaveats,
        chapters: normalizedDoc.chapters,
      };

      await persistDocumentOverview('ready', JSON.stringify(overviewObj), resolvedSourceType, resolvedDocType);
      await recordRunUsage('document', null, resolvedTitle, 1, 1, docUsage);
      onProgress({
        phase: 'document',
        completed: 1,
        total: 1,
        currentNodeId: null,
        currentNodeTitle: resolvedTitle,
        tokensUsed: { ...tokensUsed },
      });
    }

    await finalizeAgentRun('done');
    return {
      ok: true,
      paused: false,
      status: 'ready',
      overviewStatus: 'ready',
      requestId: resolvedRequestId,
      documentKey,
      sourceType: resolvedSourceType,
      docType: resolvedDocType,
      pageCount: outline.pageCount,
      totalNodes: tree.eligible.length,
      completedNodeCount: nodeSummaryMap.size,
      skippedNodeCount,
      llmCallsUsed,
      tokensUsed: { ...tokensUsed },
      runId,
      overview: overviewObj,
      chapters: Array.isArray(overviewObj.chapters) ? overviewObj.chapters : chapterCards,
    };
  } catch (error) {
    if (controller.signal.aborted || isAbortLikeError(error)) {
      await persistDocumentOverview('paused', existingOverviewJsonStr, resolvedSourceType, resolvedDocType).catch(() => {});
      await finalizeAgentRun('aborted');
      return {
        ok: true,
        paused: true,
        status: 'paused',
        overviewStatus: 'paused',
        requestId: resolvedRequestId,
        documentKey,
        sourceType: resolvedSourceType,
        docType: resolvedDocType,
        pageCount: trackedPageCount,
        totalNodes: trackedTotalNodes,
        completedNodeCount: trackedCompletedNodes,
        skippedNodeCount: trackedSkippedNodes,
        llmCallsUsed,
        tokensUsed: { ...tokensUsed },
        runId,
        overview: parseJsonSafely(existingOverviewJsonStr),
        chapters: trackedChapters,
      };
    }
    await persistDocumentOverview('error', existingOverviewJsonStr, resolvedSourceType, resolvedDocType).catch(() => {});
    await finalizeAgentRun('error');
    throw error;
  } finally {
    if (outerSignal) {
      outerSignal.removeEventListener('abort', onOuterAbort);
    }
    if (activeOverviewControllers.get(resolvedRequestId) === controller) {
      activeOverviewControllers.delete(resolvedRequestId);
    }
  }
}

/**
 * @param {Array<Record<string, any>>} topLevelChapters
 * @param {Map<string, { summary: string; keyPoints: string[]; keyEquationsOrTables: string[]; pageRange: string; formattedText: string }>} nodeSummaryMap
 * @param {{ zeroBased?: boolean }} [options]
 */
function buildChapterCardsFromMap(topLevelChapters, nodeSummaryMap, options = {}) {
  return topLevelChapters.map((node) => {
    const entry = nodeSummaryMap.get(node.nodeId);
    const resolvedPages = resolveNodeOneBasedPages(node, options);
    return {
      nodeId: node.nodeId,
      title: cleanString(node.title),
      depth: node.depth,
      ordinal: node.ordinal,
      sectionPath: node.sectionPath,
      pageStart: resolvedPages?.pageStart ?? null,
      pageEnd: resolvedPages?.pageEnd ?? null,
      pageNumber: resolvedPages?.pageNumber ?? null,
      ...(resolvedPages
        ? {
            pageStartIndex: resolvedPages.pageIndex,
            pageEndIndex: resolvedPages.pageEndIndex,
          }
        : {}),
      pageRange: entry?.pageRange || formatNodePageRange(node, options),
      summary: entry?.summary || cleanString(node.summaryText || node.summaryPreview),
      keyPoints: entry?.keyPoints ?? [],
      keyEquationsOrTables: entry?.keyEquationsOrTables ?? [],
      summaryStatus: entry ? 'ready' : (cleanString(node.summaryStatus) || 'pending'),
    };
  });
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

  const outline = await loadFullDocumentOutline({
    ragStore: params?.ragStore,
    documentKey,
    sourceType: cleanString(params?.sourceType) || undefined,
    excludedDocumentKeys: [...excludedSet],
  });

  const resolvedSourceType = cleanString(params?.sourceType)
    || cleanString(outline.document?.sourceType)
    || 'mineru-markdown';
  const excludedRoles = normalizeExcludedRoles(params?.excludeRoles);
  const outlineZeroBased = detectZeroBasedOutlineNodes(outline.nodes);
  const tree = partitionOutlineNodes(outline.nodes, excludedRoles);
  const parsedOverview = parseJsonSafely(outline.document?.overviewJson);

  /** @type {Map<string, Record<string, any>>} */
  const overviewChaptersById = new Map();
  if (Array.isArray(parsedOverview?.chapters)) {
    for (const item of parsedOverview.chapters) {
      const nodeId = cleanString(item?.nodeId);
      if (nodeId) overviewChaptersById.set(nodeId, item);
    }
  }

  let completedNodeCount = 0;
  for (const node of tree.eligible) {
    if (cleanString(node.summaryStatus).toLowerCase() === 'ready' && cleanString(node.summaryText || node.summaryPreview)) {
      completedNodeCount += 1;
    }
  }

  const chapters = tree.topLevelChapters.map((node) => {
    const saved = overviewChaptersById.get(node.nodeId);
    const summaryText = cleanString(node.summaryText || node.summaryPreview);
    const resolvedPages = resolveNodeOneBasedPages(node, { zeroBased: outlineZeroBased })
      ?? resolveNodeOneBasedPages(saved);
    const canonicalPageRange = resolvedPages
      ? (resolvedPages.pageEnd > resolvedPages.pageStart
        ? `pp. ${resolvedPages.pageStart}-${resolvedPages.pageEnd}`
        : `p. ${resolvedPages.pageStart}`)
      : '';
    return {
      nodeId: node.nodeId,
      title: cleanString(node.title) || cleanString(saved?.title),
      depth: node.depth,
      ordinal: node.ordinal,
      sectionPath: node.sectionPath,
      pageStart: resolvedPages?.pageStart ?? null,
      pageEnd: resolvedPages?.pageEnd ?? null,
      pageNumber: resolvedPages?.pageNumber ?? null,
      ...(resolvedPages
        ? {
            pageStartIndex: resolvedPages.pageIndex,
            pageEndIndex: resolvedPages.pageEndIndex,
          }
        : {}),
      pageRange: canonicalPageRange || cleanString(saved?.pageRange),
      summary: cleanString(saved?.summary) || summaryText,
      summaryText,
      summaryStatus: cleanString(node.summaryStatus) || (summaryText ? 'ready' : 'pending'),
      summaryModelKey: cleanString(node.summaryModelKey),
      keyPoints: Array.isArray(saved?.keyPoints) ? saved.keyPoints : [],
      keyEquationsOrTables: Array.isArray(saved?.keyEquationsOrTables) ? saved.keyEquationsOrTables : [],
    };
  });

  const rawStatus = cleanString(outline.document?.overviewStatus).toLowerCase();
  const status = rawStatus || (parsedOverview ? 'ready' : (completedNodeCount > 0 ? 'paused' : 'idle'));

  return {
    ok: true,
    excluded: false,
    documentKey,
    sourceType: resolvedSourceType,
    docType: normalizeOverviewDocType(parsedOverview?.docType ?? outline.docType),
    pageCount: outline.pageCount,
    status,
    overviewStatus: status,
    overviewModelKey: cleanString(outline.document?.overviewModelKey ?? parsedOverview?.modelKey),
    overview: parsedOverview,
    chapters,
    nodes: tree.eligible,
    totalNodes: tree.eligible.length,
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
    overview: loaded.overview ?? {
      docType: loaded.docType,
      pageCount: loaded.pageCount,
      chapters: loaded.chapters,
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
