'use strict';

/**
 * Phase 2 layered retrieval reranker (pure Node / Worker / test safe; zero Electron dependency).
 *
 * Layer 1 (recommended): Native `/rerank` HTTP API supporting SiliconFlow, DashScope
 *   (both native `/services/rerank/text-rerank/text-rerank` and OpenAI-compatible
 *   `/compatible-api/v1/reranks`), Cohere v2, Jina, and custom compatible endpoints.
 * Layer 2 (zero-dependency fallback): Compact LLM listwise reranking using the existing
 *   Chat LLM (`openAiTransport.cjs`), strictly capped at <=220 chars preview + section path
 *   per candidate, with strict ID validation rejecting hallucinated IDs.
 * Layer 3 (fail-safe): Seamless fallback to the original RRF order on any timeout,
 *   HTTP/network failure, malformed JSON, or empty valid result set — never crashes retrieval.
 */

const {
  DEFAULT_RERANK_TOP_N,
  normalizeRerankProvider,
  normalizeRerankTopN,
} = require('../../../src/shared/appSettingsContract.cjs');
const { openAiChat, toWellFormedText } = require('../openAiTransport.cjs');
const { parseJsonObjectTolerant } = require('../prompts/jsonHelpers.cjs');
const { cleanString, pickChatText } = require('../textUtils.cjs');

const DEFAULT_RERANK_TIMEOUT_MS = 14_000;
const MIN_RERANK_TIMEOUT_MS = 50;
const MAX_RERANK_TIMEOUT_MS = 120_000;
const DEFAULT_LLM_RERANK_PREVIEW_MAX_CHARS = 220;
const DEFAULT_LLM_RERANK_MAX_CANDIDATES = 30;
const MIN_DYNAMIC_RERANK_CANDIDATES = 10;
const MAX_DYNAMIC_RERANK_CANDIDATES = 50;
const MAX_SECTION_PATH_CHARS = 120;
const MAX_ERROR_BODY_CHARS = 320;

const RERANK_PROVIDER_PRESETS = Object.freeze({
  siliconflow: Object.freeze({
    provider: 'siliconflow',
    label: 'SiliconFlow',
    defaultBaseUrl: 'https://api.siliconflow.cn/v1/rerank',
    endpointPath: '/v1/rerank',
    defaultModel: 'Qwen/Qwen3-Reranker-4B',
    suggestedModels: Object.freeze([
      'Qwen/Qwen3-Reranker-4B',
      'Qwen/Qwen3-Reranker-8B',
      'BAAI/bge-reranker-v2-m3',
    ]),
    requestFormat: 'standard',
  }),
  dashscope: Object.freeze({
    provider: 'dashscope',
    label: 'DashScope',
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank',
    endpointPath: '/api/v1/services/rerank/text-rerank/text-rerank',
    compatibleEndpointPath: '/compatible-api/v1/reranks',
    defaultModel: 'qwen3-rerank',
    suggestedModels: Object.freeze([
      'qwen3-rerank',
      'gte-rerank-v2',
    ]),
    requestFormat: 'dashscope',
  }),
  cohere: Object.freeze({
    provider: 'cohere',
    label: 'Cohere v2',
    defaultBaseUrl: 'https://api.cohere.com/v2/rerank',
    endpointPath: '/v2/rerank',
    defaultModel: 'rerank-v3.5',
    suggestedModels: Object.freeze([
      'rerank-v3.5',
      'rerank-multilingual-v3.0',
    ]),
    requestFormat: 'standard',
  }),
  jina: Object.freeze({
    provider: 'jina',
    label: 'Jina',
    defaultBaseUrl: 'https://api.jina.ai/v1/rerank',
    endpointPath: '/v1/rerank',
    defaultModel: 'jina-reranker-v2-base-multilingual',
    suggestedModels: Object.freeze([
      'jina-reranker-v2-base-multilingual',
      'jina-reranker-v3',
    ]),
    requestFormat: 'standard',
  }),
  custom: Object.freeze({
    provider: 'custom',
    label: 'Custom / Compatible',
    defaultBaseUrl: '',
    endpointPath: '/v1/rerank',
    defaultModel: '',
    suggestedModels: Object.freeze([]),
    requestFormat: 'standard',
  }),
});

/**
 * @param {string} code
 * @param {string} message
 * @param {{ statusCode?: number; cause?: unknown }} [meta]
 * @returns {Error & { code: string; statusCode?: number }}
 */
function createRerankError(code, message, meta = {}) {
  /** @type {Error & { code: string; statusCode?: number; cause?: unknown }} */
  const error = /** @type {any} */ (new Error(`${code}: ${message}`));
  error.code = code;
  if (typeof meta.statusCode === 'number' && Number.isInteger(meta.statusCode)) {
    error.statusCode = meta.statusCode;
  }
  if (meta.cause !== undefined) {
    error.cause = meta.cause;
  }
  return error;
}

/**
 * Dynamic candidate pool size cap inspired by AnythingLLM:
 * `min(50, max(10, topN * 3, ceil(totalCandidates * 0.1)))`, bounded by `totalCandidates`.
 *
 * @param {{ totalCandidates?: number; topN?: number; maxCandidates?: number }} [options]
 * @returns {number}
 */
function computeDynamicRerankCandidateLimit(options = {}) {
  const total = Math.max(0, Math.trunc(Number(options?.totalCandidates) || 0));
  if (total === 0) return 0;

  const safeTopN = normalizeRerankTopN(options?.topN);
  const rawMax = Number(options?.maxCandidates);
  const hardMax = Number.isFinite(rawMax) && rawMax >= 1
    ? Math.min(MAX_DYNAMIC_RERANK_CANDIDATES, Math.trunc(rawMax))
    : MAX_DYNAMIC_RERANK_CANDIDATES;

  const dynamicCap = Math.min(
    hardMax,
    Math.max(
      MIN_DYNAMIC_RERANK_CANDIDATES,
      safeTopN * 3,
      Math.ceil(total * 0.1),
    ),
  );
  return Math.min(total, dynamicCap);
}

/**
 * @param {string} endpoint
 * @returns {boolean}
 */
function isLoopbackEndpoint(endpoint) {
  try {
    const parsed = new URL(endpoint);
    const host = parsed.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

/**
 * Resolve the concrete POST endpoint URL for a rerank provider and baseUrl.
 *
 * @param {unknown} provider
 * @param {unknown} baseUrl
 * @returns {string}
 */
function resolveRerankEndpoint(provider, baseUrl) {
  const normalizedProvider = normalizeRerankProvider(provider);
  const preset = RERANK_PROVIDER_PRESETS[normalizedProvider];
  const trimmed = cleanString(baseUrl).replace(/\/+$/, '');

  if (!trimmed) {
    return preset.defaultBaseUrl;
  }

  // Already specifies an explicit rerank action path.
  if (/\/(?:text-rerank|reranks?)$/i.test(trimmed)) {
    return trimmed;
  }

  if (normalizedProvider === 'dashscope') {
    if (/\/compatible-(?:api|mode)\/v\d+$/i.test(trimmed)) {
      return `${trimmed}/reranks`;
    }
    if (/\/compatible-(?:api|mode)$/i.test(trimmed)) {
      return `${trimmed}/v1/reranks`;
    }
    if (/\/api\/v1\/services\/rerank\/text-rerank$/i.test(trimmed)) {
      return `${trimmed}/text-rerank`;
    }
    if (/\/api\/v1$/i.test(trimmed)) {
      return `${trimmed}/services/rerank/text-rerank/text-rerank`;
    }
    return `${trimmed}/api/v1/services/rerank/text-rerank/text-rerank`;
  }

  if (/\/v\d+$/i.test(trimmed)) {
    return `${trimmed}/rerank`;
  }

  if (normalizedProvider === 'cohere') {
    return `${trimmed}/v2/rerank`;
  }

  return `${trimmed}/v1/rerank`;
}

/**
 * @param {string} provider
 * @param {string} endpoint
 * @returns {boolean}
 */
function usesDashScopeNativeFormat(provider, endpoint) {
  if (/\/services\/rerank\/text-rerank/i.test(endpoint)) {
    return true;
  }
  if (provider !== 'dashscope') {
    return false;
  }
  return !/\/compatible-(?:api|mode)\//i.test(endpoint);
}

/**
 * Build provider-specific HTTP request metadata and payload for `/rerank`.
 *
 * @param {{
 *   provider?: unknown;
 *   baseUrl?: unknown;
 *   apiKey?: unknown;
 *   model?: unknown;
 *   query?: unknown;
 *   documents?: unknown[];
 *   topN?: unknown;
 * }} params
 */
function buildRerankRequest(params) {
  const normalizedProvider = normalizeRerankProvider(params?.provider);
  const preset = RERANK_PROVIDER_PRESETS[normalizedProvider];
  const endpoint = resolveRerankEndpoint(normalizedProvider, params?.baseUrl);
  const model = cleanString(params?.model) || preset.defaultModel;
  const apiKey = cleanString(params?.apiKey);
  const query = toWellFormedText(cleanString(params?.query));
  const documents = (Array.isArray(params?.documents) ? params.documents : [])
    .map((doc) => toWellFormedText(typeof doc === 'string' ? doc : String(doc ?? '')));

  const requestedTopN = normalizeRerankTopN(params?.topN);
  const effectiveTopN = documents.length > 0
    ? Math.min(documents.length, requestedTopN)
    : requestedTopN;

  /** @type {Record<string, string>} */
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const isDashScopeNative = usesDashScopeNativeFormat(normalizedProvider, endpoint);
  const body = isDashScopeNative
    ? {
      model,
      input: {
        query,
        documents,
      },
      parameters: {
        top_n: effectiveTopN,
        return_documents: false,
      },
    }
    : {
      model,
      query,
      documents,
      top_n: effectiveTopN,
      return_documents: false,
    };

  return {
    provider: normalizedProvider,
    endpoint,
    method: 'POST',
    headers,
    body,
    model,
    topN: effectiveTopN,
    format: isDashScopeNative ? 'dashscope-native' : 'standard',
  };
}

/**
 * Parse and validate reranker HTTP responses across SiliconFlow, DashScope, Cohere v2,
 * Jina, and custom gateways. Validates `0 <= index < documentCount`, validates finite
 * numeric scores, deduplicates by index (keeping highest score), and sorts descending.
 *
 * @param {unknown} provider
 * @param {any} payload
 * @param {number} documentCount
 * @returns {Array<{ index: number; score: number; relevanceScore: number }>}
 */
function parseRerankResponse(provider, payload, documentCount) {
  const maxCount = Math.max(0, Math.trunc(Number(documentCount) || 0));
  if (maxCount === 0 || !payload || typeof payload !== 'object') {
    return [];
  }

  const normalizedProvider = normalizeRerankProvider(provider);
  const candidateArrays = normalizedProvider === 'dashscope'
    ? [payload.output?.results, payload.results, payload.data, payload.output?.data]
    : [payload.results, payload.output?.results, payload.data, payload.output?.data];

  const rawItems = candidateArrays.find((entry) => Array.isArray(entry));
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    return [];
  }

  /** @type {Map<number, number>} */
  const scoreByIndex = new Map();
  for (const item of rawItems) {
    if (!item || typeof item !== 'object') continue;
    const index = item.index;
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= maxCount) {
      continue;
    }

    const rawScore = item.relevance_score ?? item.score ?? item.relevanceScore;
    if (typeof rawScore !== 'number' || !Number.isFinite(rawScore)) {
      continue;
    }

    const existing = scoreByIndex.get(index);
    if (existing === undefined || rawScore > existing) {
      scoreByIndex.set(index, rawScore);
    }
  }

  return [...scoreByIndex.entries()]
    .sort((left, right) => {
      if (right[1] !== left[1]) return right[1] - left[1];
      return left[0] - right[0];
    })
    .map(([index, score]) => ({
      index,
      score,
      relevanceScore: score,
    }));
}

/**
 * Normalize sectionPath (string[], JSON array string, or plain string) into a compact label.
 *
 * @param {unknown} sectionPath
 * @returns {string}
 */
function formatSectionPath(sectionPath) {
  /** @type {string[]} */
  let parts = [];
  if (Array.isArray(sectionPath)) {
    parts = sectionPath.map((item) => cleanString(item)).filter(Boolean);
  } else if (typeof sectionPath === 'string') {
    const trimmed = sectionPath.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          parts = parsed.map((item) => cleanString(item)).filter(Boolean);
        } else {
          parts = [trimmed];
        }
      } catch {
        parts = [trimmed];
      }
    } else if (trimmed) {
      parts = [trimmed];
    }
  }

  const joined = parts.join(' > ').replace(/\s+/g, ' ').trim();
  if (joined.length <= MAX_SECTION_PATH_CHARS) return joined;
  return `${joined.slice(0, MAX_SECTION_PATH_CHARS - 1).trimEnd()}…`;
}

/**
 * Strip leading `[Paper: ... | Section: ...]` metadata header so candidate previews
 * spend their 220-character budget on semantic content rather than repeated headers.
 *
 * @param {string} text
 * @returns {string}
 */
function stripLeadingPaperMetadataHeader(text) {
  return String(text ?? '').replace(/^\s*\[Paper:[^\n\]]*(?:\|[^\n\]]*)?\]\s*/i, '');
}

/**
 * Assign unique deterministic IDs for candidates while preserving `chunkId` / `id`
 * verbatim whenever unique.
 *
 * @param {Array<Record<string, any>>} candidates
 * @returns {Array<{ id: string; index: number; item: Record<string, any> }>}
 */
function normalizeCandidateEntries(candidates) {
  const list = Array.isArray(candidates) ? candidates : [];
  /** @type {Map<string, number>} */
  const counts = new Map();
  const baseIds = list.map((item, index) => {
    const base = cleanString(item?.chunkId) || cleanString(item?.id) || `candidate_${index}`;
    counts.set(base, (counts.get(base) ?? 0) + 1);
    return base;
  });

  const used = new Set();
  return list.map((item, index) => {
    const base = baseIds[index];
    let resolvedId = base;
    if ((counts.get(base) ?? 0) > 1) {
      const docKey = cleanString(item?.documentKey || item?.paperId);
      resolvedId = docKey ? `${docKey}::${base}` : `${base}#${index}`;
    }
    if (used.has(resolvedId)) {
      resolvedId = `${resolvedId}#${index}`;
    }
    used.add(resolvedId);
    return { id: resolvedId, index, item };
  });
}

/**
 * Build the text sent to a cross-encoder `/rerank` API for one candidate.
 *
 * @param {Record<string, any>} candidate
 * @returns {string}
 */
function formatCandidateForHttpApi(candidate) {
  const rawText = cleanString(candidate?.text) || cleanString(candidate?.snippet) || cleanString(candidate?.content);
  const sectionLabel = formatSectionPath(candidate?.sectionPath);
  if (!sectionLabel) return rawText;
  if (rawText.includes(sectionLabel) || /^\s*\[(?:Paper|Section):/i.test(rawText)) {
    return rawText;
  }
  return `[Section: ${sectionLabel}]\n${rawText}`;
}

/**
 * Format a single candidate for LLM listwise reranking:
 * `[id] sectionPath + first 220 chars preview` (preview strictly capped at <=220 chars).
 *
 * @param {Record<string, any>} candidate
 * @param {{ id?: string; maxPreviewChars?: number }} [options]
 */
function formatLlmListwiseCandidatePreview(candidate, options = {}) {
  const maxPreviewChars = Math.max(
    1,
    Math.min(
      DEFAULT_LLM_RERANK_PREVIEW_MAX_CHARS,
      Math.trunc(Number(options?.maxPreviewChars) || DEFAULT_LLM_RERANK_PREVIEW_MAX_CHARS),
    ),
  );
  const id = cleanString(options?.id) || cleanString(candidate?.chunkId) || cleanString(candidate?.id) || 'candidate_0';
  const sectionPath = formatSectionPath(candidate?.sectionPath);
  const rawBody = cleanString(candidate?.text) || cleanString(candidate?.snippet) || cleanString(candidate?.content);
  const bodyWithoutHeader = stripLeadingPaperMetadataHeader(rawBody).replace(/\s+/g, ' ').trim();
  const preview = bodyWithoutHeader.length <= maxPreviewChars
    ? bodyWithoutHeader
    : (maxPreviewChars <= 1
      ? bodyWithoutHeader.slice(0, maxPreviewChars)
      : `${bodyWithoutHeader.slice(0, maxPreviewChars - 1).trimEnd()}…`);

  const line = sectionPath
    ? `[${id}] ${sectionPath} | ${preview}`
    : `[${id}] ${preview}`;

  return {
    id,
    sectionPath,
    preview,
    line,
  };
}

/**
 * Build system & user messages for LLM listwise reranking.
 *
 * @param {{
 *   query: string;
 *   entries: Array<{ id: string; index: number; item: Record<string, any> }>;
 *   topN: number;
 *   maxPreviewChars?: number;
 * }} params
 */
function buildLlmListwiseRerankPrompt({ query, entries, topN, maxPreviewChars = DEFAULT_LLM_RERANK_PREVIEW_MAX_CHARS }) {
  const previews = entries.map((entry) =>
    formatLlmListwiseCandidatePreview(entry.item, { id: entry.id, maxPreviewChars }),
  );
  const systemPrompt = [
    'You are a precision academic retrieval reranker.',
    'Rank the candidate passages from most relevant to least relevant for answering the user query.',
    'Strict rules:',
    '1. Return ONLY a JSON object of the exact form {"ordered_ids": ["id1", "id2", ...]}.',
    '2. Every ID in "ordered_ids" MUST appear verbatim in the candidate list below. Never invent or modify IDs.',
    '3. Do not repeat any ID. Prefer exact formula/table/section matches and direct evidence over tangential mentions.',
    `4. Include at least the top ${Math.min(topN, entries.length)} most relevant candidate IDs in descending order of relevance.`,
  ].join('\n');

  const userPrompt = [
    `Query: ${cleanString(query)}`,
    '',
    'Candidates:',
    ...previews.map((item) => item.line),
    '',
    'Respond with strict JSON: {"ordered_ids": [...]}',
  ].join('\n');

  return {
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    previews,
  };
}

/**
 * @param {number} timeoutMs
 * @param {AbortSignal | undefined} externalSignal
 */
function createDeadlineController(timeoutMs, externalSignal) {
  const safeTimeoutMs = Math.max(
    MIN_RERANK_TIMEOUT_MS,
    Math.min(MAX_RERANK_TIMEOUT_MS, Math.trunc(Number(timeoutMs) || DEFAULT_RERANK_TIMEOUT_MS)),
  );
  const timeoutController = new AbortController();
  let timedOut = false;
  /** @type {((error: Error) => void) | null} */
  let rejectDeadline = null;
  const deadlinePromise = new Promise((_, reject) => {
    rejectDeadline = reject;
  });
  // Attach noop catch so rejection before race settlement never causes UnhandledRejection.
  deadlinePromise.catch(() => {});

  const timer = setTimeout(() => {
    timedOut = true;
    timeoutController.abort();
    rejectDeadline?.(createRerankError('RERANK_TIMEOUT', `Rerank request timed out after ${safeTimeoutMs}ms.`));
  }, safeTimeoutMs);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  let signal = timeoutController.signal;
  /** @type {(() => void) | null} */
  let detachExternal = null;

  if (externalSignal) {
    if (externalSignal.aborted) {
      timeoutController.abort();
    } else if (typeof AbortSignal.any === 'function') {
      signal = AbortSignal.any([externalSignal, timeoutController.signal]);
    } else {
      const onExternalAbort = () => timeoutController.abort();
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      detachExternal = () => externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }

  return {
    signal,
    deadlinePromise,
    timeoutMs: safeTimeoutMs,
    isTimedOut: () => timedOut,
    cleanup() {
      clearTimeout(timer);
      detachExternal?.();
    },
  };
}

/**
 * @param {Array<{ id: string; index: number; item: Record<string, any> }>} entries
 * @param {number} topN
 * @param {string} fallbackReason
 * @param {number} startedAt
 * @param {Record<string, any>} [extra]
 */
function buildRrfFallbackResult(entries, topN, fallbackReason, startedAt, extra = {}) {
  const sliceCount = Math.min(entries.length, Math.max(0, topN));
  const selected = entries.slice(0, sliceCount);
  return {
    ok: true,
    mode: 'rrf-fallback',
    provider: 'rrf',
    model: '',
    orderedIds: selected.map((entry) => entry.id),
    items: selected.map((entry) => ({ ...entry.item })),
    scores: {},
    candidatePoolSize: entries.length,
    latencyMs: Math.max(0, Date.now() - startedAt),
    fallbackReason,
    ...extra,
  };
}

/**
 * Execute HTTP `/rerank` API call with strict AbortController timeout protection.
 * Throws coded errors on invalid config, HTTP error, network error, timeout, or invalid/empty response
 * so callers (such as `rerankCandidates`) can fall back cleanly.
 *
 * @param {{
 *   query: string;
 *   candidates: Array<Record<string, any>>;
 *   topN?: number;
 *   provider?: unknown;
 *   baseUrl?: unknown;
 *   apiKey?: unknown;
 *   model?: unknown;
 *   timeoutMs?: number;
 *   maxCandidates?: number;
 *   signal?: AbortSignal;
 *   fetchImpl?: typeof fetch;
 * }} params
 */
async function rerankWithHttpApi(params) {
  const startedAt = Date.now();
  const query = cleanString(params?.query);
  const allEntries = normalizeCandidateEntries(params?.candidates);
  const effectiveTopN = normalizeRerankTopN(params?.topN);

  if (!query) {
    throw createRerankError('RERANK_EMPTY_QUERY', 'Rerank query is empty.');
  }
  if (allEntries.length === 0) {
    throw createRerankError('RERANK_EMPTY_CANDIDATES', 'Rerank candidate list is empty.');
  }

  const poolLimit = computeDynamicRerankCandidateLimit({
    totalCandidates: allEntries.length,
    topN: effectiveTopN,
    maxCandidates: params?.maxCandidates,
  });
  const pool = allEntries.slice(0, Math.max(1, poolLimit));
  const documents = pool.map((entry) => formatCandidateForHttpApi(entry.item));

  const request = buildRerankRequest({
    provider: params?.provider,
    baseUrl: params?.baseUrl,
    apiKey: params?.apiKey,
    model: params?.model,
    query,
    documents,
    topN: effectiveTopN,
  });

  if (!request.endpoint) {
    throw createRerankError('RERANK_MISSING_ENDPOINT', `No rerank endpoint configured for provider "${request.provider}".`);
  }
  if (!request.model) {
    throw createRerankError('RERANK_MISSING_MODEL', `No rerank model configured for provider "${request.provider}".`);
  }

  const fetchFn = typeof params?.fetchImpl === 'function' ? params.fetchImpl : globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw createRerankError('RERANK_FETCH_UNAVAILABLE', 'Fetch API is not available in this runtime.');
  }

  const deadline = createDeadlineController(params?.timeoutMs ?? DEFAULT_RERANK_TIMEOUT_MS, params?.signal);
  try {
    if (params?.signal?.aborted) {
      throw createRerankError('RERANK_ABORTED', 'Rerank request was cancelled.');
    }

    /** @type {Response} */
    const response = await Promise.race([
      fetchFn(request.endpoint, {
        method: request.method,
        headers: request.headers,
        body: JSON.stringify(request.body),
        signal: deadline.signal,
      }),
      deadline.deadlinePromise,
    ]);

    const bodyText = await Promise.race([
      response.text(),
      deadline.deadlinePromise,
    ]);

    if (!response.ok) {
      const snippet = cleanString(bodyText).slice(0, MAX_ERROR_BODY_CHARS);
      throw createRerankError(
        'RERANK_HTTP_ERROR',
        `Rerank HTTP ${response.status}${snippet ? `: ${snippet}` : ''}`,
        { statusCode: response.status },
      );
    }

    let payload;
    try {
      payload = JSON.parse(bodyText);
    } catch (error) {
      throw createRerankError(
        'RERANK_INVALID_JSON',
        `Rerank endpoint returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
        { statusCode: response.status, cause: error },
      );
    }

    const parsed = parseRerankResponse(request.provider, payload, pool.length);
    if (parsed.length === 0) {
      throw createRerankError(
        'RERANK_EMPTY_RESULTS',
        'Rerank endpoint returned no valid ranked results.',
        { statusCode: response.status },
      );
    }

    const targetCount = Math.min(allEntries.length, effectiveTopN);
    const usedIds = new Set();
    /** @type {string[]} */
    const orderedIds = [];
    /** @type {Array<Record<string, any>>} */
    const items = [];
    /** @type {Record<string, number>} */
    const scores = {};

    for (const row of parsed) {
      if (orderedIds.length >= targetCount) break;
      const entry = pool[row.index];
      if (!entry || usedIds.has(entry.id)) continue;
      usedIds.add(entry.id);
      orderedIds.push(entry.id);
      scores[entry.id] = row.score;
      items.push({
        ...entry.item,
        rerankScore: row.score,
      });
    }

    // Backfill unmentioned candidates in original RRF order if gateway returned fewer than topN.
    for (const entry of allEntries) {
      if (orderedIds.length >= targetCount) break;
      if (usedIds.has(entry.id)) continue;
      usedIds.add(entry.id);
      orderedIds.push(entry.id);
      items.push({ ...entry.item });
    }

    return {
      ok: true,
      mode: 'http-api',
      provider: request.provider,
      model: request.model,
      endpoint: request.endpoint,
      orderedIds,
      items,
      scores,
      candidatePoolSize: pool.length,
      latencyMs: Math.max(0, Date.now() - startedAt),
      fallbackReason: null,
    };
  } catch (error) {
    if (error && typeof error === 'object' && typeof (/** @type {any} */ (error)).code === 'string' && String((/** @type {any} */ (error)).code).startsWith('RERANK_')) {
      throw error;
    }
    if (deadline.isTimedOut() || (/** @type {any} */ (error))?.name === 'TimeoutError') {
      throw createRerankError('RERANK_TIMEOUT', `Rerank request timed out after ${deadline.timeoutMs}ms.`, { cause: error });
    }
    if (params?.signal?.aborted || (/** @type {any} */ (error))?.name === 'AbortError') {
      throw createRerankError('RERANK_ABORTED', 'Rerank request was cancelled.', { cause: error });
    }
    throw createRerankError(
      'RERANK_NETWORK_ERROR',
      error instanceof Error ? error.message : String(error),
      { cause: error },
    );
  } finally {
    deadline.cleanup();
  }
}

/**
 * Extract candidate IDs array from parsed LLM JSON output.
 *
 * @param {any} parsed
 * @returns {string[]}
 */
function extractOrderedIdsFromLlmPayload(parsed) {
  let rawList = null;
  if (Array.isArray(parsed)) {
    rawList = parsed;
  } else if (parsed && typeof parsed === 'object') {
    rawList = parsed.ordered_ids ?? parsed.orderedIds ?? parsed.ids ?? parsed.ranking ?? parsed.results ?? null;
  }
  if (!Array.isArray(rawList)) return [];

  /** @type {string[]} */
  const ids = [];
  for (const item of rawList) {
    if (typeof item === 'string') {
      const cleaned = item.trim();
      if (cleaned) ids.push(cleaned);
    } else if (item && typeof item === 'object') {
      const cleaned = cleanString(item.id ?? item.chunkId ?? item.chunk_id);
      if (cleaned) ids.push(cleaned);
    }
  }
  return ids;
}

/**
 * Zero-dependency LLM Listwise Reranking fallback using the existing Chat LLM
 * (`openAiTransport.cjs` or an injected `chatRequestImpl`).
 *
 * - Sends ONLY compact items (`[id] sectionPath | <=220 chars preview`), capped at <=30 candidates.
 * - Rejects hallucinated IDs not in the input candidate set, deduplicates, and preserves RRF order
 *   for any unmentioned candidates up to `topN`.
 * - On timeout, network error, malformed JSON, or zero valid IDs, seamlessly falls back to original
 *   RRF order with `mode: 'rrf-fallback'`.
 *
 * @param {{
 *   query: string;
 *   candidates: Array<Record<string, any>>;
 *   topN?: number;
 *   llmConfig?: Record<string, any> | null;
 *   timeoutMs?: number;
 *   maxCandidates?: number;
 *   maxPreviewChars?: number;
 *   signal?: AbortSignal;
 *   chatRequestImpl?: (options: Record<string, any>, messages: Array<Record<string, any>>, extra?: Record<string, any>) => Promise<any>;
 * }} params
 */
async function rerankWithLlmListwise(params) {
  const startedAt = Date.now();
  const query = cleanString(params?.query);
  const allEntries = normalizeCandidateEntries(params?.candidates);
  const effectiveTopN = normalizeRerankTopN(params?.topN);

  if (allEntries.length === 0) {
    return buildRrfFallbackResult(allEntries, effectiveTopN, 'empty-candidates', startedAt);
  }
  if (!query) {
    return buildRrfFallbackResult(allEntries, effectiveTopN, 'empty-query', startedAt);
  }

  const llmConfig = params?.llmConfig && typeof params.llmConfig === 'object' ? params.llmConfig : null;
  const hasCustomChatImpl = typeof params?.chatRequestImpl === 'function';
  if (!hasCustomChatImpl && (!llmConfig || !cleanString(llmConfig.baseUrl) || !cleanString(llmConfig.model))) {
    return buildRrfFallbackResult(allEntries, effectiveTopN, 'llm-fallback-not-configured', startedAt);
  }

  const rawMaxCandidates = Number(params?.maxCandidates);
  const maxLlmCandidates = Number.isFinite(rawMaxCandidates) && rawMaxCandidates >= 1
    ? Math.min(DEFAULT_LLM_RERANK_MAX_CANDIDATES, Math.trunc(rawMaxCandidates))
    : DEFAULT_LLM_RERANK_MAX_CANDIDATES;

  const poolLimit = Math.min(
    maxLlmCandidates,
    computeDynamicRerankCandidateLimit({
      totalCandidates: allEntries.length,
      topN: effectiveTopN,
      maxCandidates: maxLlmCandidates,
    }),
  );
  const pool = allEntries.slice(0, Math.max(1, poolLimit));
  const prompt = buildLlmListwiseRerankPrompt({
    query,
    entries: pool,
    topN: effectiveTopN,
    maxPreviewChars: params?.maxPreviewChars ?? DEFAULT_LLM_RERANK_PREVIEW_MAX_CHARS,
  });

  const chatRequest = hasCustomChatImpl ? params.chatRequestImpl : openAiChat;
  const chatOptions = {
    ...(llmConfig ?? {}),
    reasoningEffort: undefined,
    temperature: 0,
    maxOutputTokens: Math.min(600, Math.max(180, pool.length * 16)),
  };

  const deadline = createDeadlineController(params?.timeoutMs ?? DEFAULT_RERANK_TIMEOUT_MS, params?.signal);
  try {
    if (params?.signal?.aborted) {
      return buildRrfFallbackResult(allEntries, effectiveTopN, 'llm-rerank-aborted', startedAt);
    }

    const rawResponse = await Promise.race([
      chatRequest(chatOptions, prompt.messages, {
        responseFormat: { type: 'json_object' },
        temperature: 0,
        maxRetries: 0,
        timeoutMs: deadline.timeoutMs,
        signal: deadline.signal,
      }),
      deadline.deadlinePromise,
    ]);

    let parsed;
    if (typeof rawResponse === 'string') {
      parsed = parseJsonObjectTolerant(rawResponse);
    } else if (Array.isArray(rawResponse)) {
      parsed = rawResponse;
    } else if (rawResponse && typeof rawResponse === 'object' && (
      Array.isArray(rawResponse.ordered_ids)
      || Array.isArray(rawResponse.orderedIds)
      || Array.isArray(rawResponse.ids)
    )) {
      parsed = rawResponse;
    } else {
      const text = pickChatText(rawResponse);
      parsed = parseJsonObjectTolerant(text);
    }

    const candidateIds = extractOrderedIdsFromLlmPayload(parsed);
    const entryById = new Map(pool.map((entry) => [entry.id, entry]));
    const seenValid = new Set();
    /** @type {string[]} */
    const validIds = [];
    /** @type {string[]} */
    const rejectedIds = [];

    for (const candidateId of candidateIds) {
      if (!entryById.has(candidateId)) {
        rejectedIds.push(candidateId);
        continue;
      }
      if (seenValid.has(candidateId)) continue;
      seenValid.add(candidateId);
      validIds.push(candidateId);
    }

    if (validIds.length === 0) {
      return buildRrfFallbackResult(
        allEntries,
        effectiveTopN,
        rejectedIds.length > 0 ? 'llm-rerank-all-ids-hallucinated' : 'llm-rerank-empty-ids',
        startedAt,
        { rejectedIds },
      );
    }

    const targetCount = Math.min(allEntries.length, effectiveTopN);
    const usedIds = new Set();
    /** @type {string[]} */
    const orderedIds = [];
    /** @type {Array<Record<string, any>>} */
    const items = [];
    /** @type {Record<string, number>} */
    const scores = {};

    for (let rank = 0; rank < validIds.length && orderedIds.length < targetCount; rank += 1) {
      const id = validIds[rank];
      const entry = entryById.get(id);
      if (!entry || usedIds.has(id)) continue;
      const rankScore = Number(((validIds.length - rank) / validIds.length).toFixed(6));
      usedIds.add(id);
      orderedIds.push(id);
      scores[id] = rankScore;
      items.push({
        ...entry.item,
        rerankScore: rankScore,
      });
    }

    // Append unmentioned original candidates in their original RRF order up to topN.
    for (const entry of allEntries) {
      if (orderedIds.length >= targetCount) break;
      if (usedIds.has(entry.id)) continue;
      usedIds.add(entry.id);
      orderedIds.push(entry.id);
      items.push({ ...entry.item });
    }

    return {
      ok: true,
      mode: 'llm-listwise',
      provider: 'llm-listwise',
      model: cleanString(llmConfig?.model),
      orderedIds,
      items,
      scores,
      rejectedIds,
      candidatePoolSize: pool.length,
      latencyMs: Math.max(0, Date.now() - startedAt),
      fallbackReason: null,
    };
  } catch (error) {
    const reason = deadline.isTimedOut() || (/** @type {any} */ (error))?.code === 'RERANK_TIMEOUT'
      ? 'llm-rerank-timeout'
      : `llm-rerank-error: ${error instanceof Error ? error.message : String(error)}`;
    return buildRrfFallbackResult(allEntries, effectiveTopN, reason, startedAt);
  } finally {
    deadline.cleanup();
  }
}

/**
 * Determine whether HTTP rerank API has enough configuration to attempt a request.
 *
 * @param {Record<string, any> | null | undefined} rerankConfig
 */
function hasConfiguredHttpRerankApi(rerankConfig) {
  if (!rerankConfig || typeof rerankConfig !== 'object') return false;
  const provider = normalizeRerankProvider(rerankConfig.provider);
  const preset = RERANK_PROVIDER_PRESETS[provider];
  const endpoint = resolveRerankEndpoint(provider, rerankConfig.baseUrl);
  const model = cleanString(rerankConfig.model) || preset.defaultModel;
  const apiKey = cleanString(rerankConfig.apiKey);

  if (!endpoint || !model) return false;
  if (apiKey) return true;
  if (rerankConfig.allowEmptyApiKey === true) return true;
  return provider === 'custom' && isLoopbackEndpoint(endpoint);
}

/**
 * Orchestrate layered reranking:
 *   1. If `rerankConfig?.enabled` and HTTP `/rerank` API is configured -> try `rerankWithHttpApi`.
 *   2. If HTTP API is not configured or failed and `rerankConfig?.llmFallbackEnabled` and
 *      `llmFallbackConfig` is available -> try `rerankWithLlmListwise`.
 *   3. Otherwise or on any error/timeout -> seamlessly return original RRF order with
 *      `{ ok: true, mode: 'rrf-fallback', fallbackReason, orderedIds, items, scores, latencyMs }`.
 *
 * Never throws; retrieval is always protected.
 *
 * @param {{
 *   query: string;
 *   candidates: Array<Record<string, any>>;
 *   topN?: number;
 *   rerankConfig?: Record<string, any> | null;
 *   llmFallbackConfig?: Record<string, any> | null;
 *   timeoutMs?: number;
 *   signal?: AbortSignal;
 *   fetchImpl?: typeof fetch;
 *   chatRequestImpl?: (options: Record<string, any>, messages: Array<Record<string, any>>, extra?: Record<string, any>) => Promise<any>;
 * }} params
 */
async function rerankCandidates(params) {
  const startedAt = Date.now();
  const safeCandidates = Array.isArray(params?.candidates) ? params.candidates : [];
  const allEntries = normalizeCandidateEntries(safeCandidates);
  const rerankConfig = params?.rerankConfig && typeof params.rerankConfig === 'object' ? params.rerankConfig : null;
  const effectiveTopN = normalizeRerankTopN(params?.topN ?? rerankConfig?.topN ?? DEFAULT_RERANK_TOP_N);
  const query = cleanString(params?.query);

  try {
    if (allEntries.length === 0) {
      return buildRrfFallbackResult(allEntries, effectiveTopN, 'empty-candidates', startedAt);
    }
    if (!query) {
      return buildRrfFallbackResult(allEntries, effectiveTopN, 'empty-query', startedAt);
    }
    if (!rerankConfig || rerankConfig.enabled !== true) {
      return buildRrfFallbackResult(allEntries, effectiveTopN, 'rerank-disabled', startedAt);
    }
    if (allEntries.length === 1) {
      return buildRrfFallbackResult(allEntries, effectiveTopN, 'single-candidate', startedAt);
    }
    if (params?.signal?.aborted) {
      return buildRrfFallbackResult(allEntries, effectiveTopN, 'rerank-aborted', startedAt);
    }

    const rawTimeoutMs = params?.timeoutMs ?? rerankConfig.timeoutMs ?? DEFAULT_RERANK_TIMEOUT_MS;
    const totalBudgetMs = Math.max(
      MIN_RERANK_TIMEOUT_MS,
      Math.min(MAX_RERANK_TIMEOUT_MS, Math.trunc(Number(rawTimeoutMs) || DEFAULT_RERANK_TIMEOUT_MS)),
    );
    const deadlineAt = startedAt + totalBudgetMs;

    /** @type {string | null} */
    let apiFailureReason = null;

    if (hasConfiguredHttpRerankApi(rerankConfig)) {
      const remainingBeforeHttp = deadlineAt - Date.now();
      if (remainingBeforeHttp < MIN_RERANK_TIMEOUT_MS) {
        apiFailureReason = `RERANK_TIMEOUT: Rerank budget (${totalBudgetMs}ms) exhausted before HTTP call.`;
      } else {
        try {
          return await rerankWithHttpApi({
            query,
            candidates: safeCandidates,
            topN: effectiveTopN,
            provider: rerankConfig.provider,
            baseUrl: rerankConfig.baseUrl,
            apiKey: rerankConfig.apiKey,
            model: rerankConfig.model,
            timeoutMs: remainingBeforeHttp,
            signal: params?.signal,
            fetchImpl: params?.fetchImpl,
          });
        } catch (error) {
          apiFailureReason = error instanceof Error ? error.message : String(error);
        }
      }
    } else {
      apiFailureReason = 'rerank-api-not-configured';
    }

    const llmFallbackAvailable = rerankConfig.llmFallbackEnabled === true && (
      typeof params?.chatRequestImpl === 'function'
      || Boolean(
        params?.llmFallbackConfig
        && cleanString(params.llmFallbackConfig.baseUrl)
        && cleanString(params.llmFallbackConfig.model),
      )
    );

    if (llmFallbackAvailable) {
      if (params?.signal?.aborted) {
        const abortReason = apiFailureReason && /RERANK_ABORTED/i.test(apiFailureReason)
          ? apiFailureReason
          : (apiFailureReason ? `${apiFailureReason}; rerank-aborted` : 'rerank-aborted');
        return buildRrfFallbackResult(allEntries, effectiveTopN, abortReason, startedAt);
      }

      const remainingBeforeLlm = deadlineAt - Date.now();
      if (remainingBeforeLlm < MIN_RERANK_TIMEOUT_MS) {
        const budgetReason = `llm-rerank-budget-exhausted (${totalBudgetMs}ms unified deadline)`;
        return buildRrfFallbackResult(
          allEntries,
          effectiveTopN,
          apiFailureReason ? `${apiFailureReason}; ${budgetReason}` : budgetReason,
          startedAt,
        );
      }

      const llmResult = await rerankWithLlmListwise({
        query,
        candidates: safeCandidates,
        topN: effectiveTopN,
        llmConfig: params?.llmFallbackConfig ?? null,
        timeoutMs: remainingBeforeLlm,
        signal: params?.signal,
        chatRequestImpl: params?.chatRequestImpl,
      });

      if (llmResult.mode === 'llm-listwise') {
        return {
          ...llmResult,
          ...(apiFailureReason ? { apiFallbackReason: apiFailureReason } : {}),
        };
      }

      const combinedReason = apiFailureReason && llmResult.fallbackReason
        ? `${apiFailureReason}; ${llmResult.fallbackReason}`
        : (llmResult.fallbackReason || apiFailureReason || 'rrf-fallback');
      return {
        ...llmResult,
        fallbackReason: combinedReason,
        latencyMs: Math.max(0, Date.now() - startedAt),
      };
    }

    return buildRrfFallbackResult(
      allEntries,
      effectiveTopN,
      apiFailureReason || 'rerank-api-not-configured',
      startedAt,
    );
  } catch (error) {
    return buildRrfFallbackResult(
      allEntries,
      effectiveTopN,
      `rerank-unexpected-error: ${error instanceof Error ? error.message : String(error)}`,
      startedAt,
    );
  }
}

/**
 * Run a minimal 2-document connectivity probe against a configured `/rerank` endpoint.
 * Never throws uncaught exceptions for connection/HTTP/parse failures — returns structured status.
 *
 * @param {{
 *   provider?: unknown;
 *   baseUrl?: unknown;
 *   apiKey?: unknown;
 *   model?: unknown;
 *   timeoutSeconds?: number;
 *   signal?: AbortSignal;
 *   fetchImpl?: typeof fetch;
 * }} [params]
 */
async function testRerankEndpoint(params = {}) {
  const startedAt = Date.now();
  const normalizedProvider = normalizeRerankProvider(params?.provider);
  const preset = RERANK_PROVIDER_PRESETS[normalizedProvider];
  const endpoint = resolveRerankEndpoint(normalizedProvider, params?.baseUrl);
  const model = cleanString(params?.model) || preset.defaultModel;
  const apiKey = cleanString(params?.apiKey);

  if (!endpoint) {
    return {
      ok: false,
      message: 'Missing rerank endpoint Base URL.',
      latencyMs: 0,
      provider: normalizedProvider,
      model,
      endpoint: '',
    };
  }
  if (!model) {
    return {
      ok: false,
      message: 'Missing rerank model name.',
      latencyMs: 0,
      provider: normalizedProvider,
      model: '',
      endpoint,
    };
  }
  if (!apiKey && normalizedProvider !== 'custom') {
    return {
      ok: false,
      message: `Missing API key for rerank provider "${normalizedProvider}".`,
      latencyMs: 0,
      provider: normalizedProvider,
      model,
      endpoint,
    };
  }

  const rawTimeoutSec = Number(params?.timeoutSeconds);
  const timeoutSeconds = Number.isFinite(rawTimeoutSec) && rawTimeoutSec > 0
    ? Math.max(1, Math.min(60, rawTimeoutSec))
    : 15;
  const timeoutMs = Math.round(timeoutSeconds * 1000);

  const probeDocuments = [
    'PaperQuay local retrieval reranker connectivity verification passage.',
    'Unrelated placeholder text used to verify descending relevance ranking.',
  ];
  const request = buildRerankRequest({
    provider: normalizedProvider,
    baseUrl: endpoint,
    apiKey,
    model,
    query: 'PaperQuay retrieval reranker connectivity test',
    documents: probeDocuments,
    topN: 2,
  });

  const fetchFn = typeof params?.fetchImpl === 'function' ? params.fetchImpl : globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    return {
      ok: false,
      message: 'Fetch API is unavailable in this runtime.',
      latencyMs: Math.max(0, Date.now() - startedAt),
      provider: normalizedProvider,
      model,
      endpoint,
    };
  }

  const deadline = createDeadlineController(timeoutMs, params?.signal);
  try {
    /** @type {Response} */
    const response = await Promise.race([
      fetchFn(request.endpoint, {
        method: request.method,
        headers: request.headers,
        body: JSON.stringify(request.body),
        signal: deadline.signal,
      }),
      deadline.deadlinePromise,
    ]);

    const bodyText = await Promise.race([
      response.text(),
      deadline.deadlinePromise,
    ]);
    const latencyMs = Math.max(0, Date.now() - startedAt);

    if (!response.ok) {
      const snippet = cleanString(bodyText).slice(0, MAX_ERROR_BODY_CHARS);
      return {
        ok: false,
        message: `Rerank HTTP ${response.status}${snippet ? `: ${snippet}` : ''}`,
        latencyMs,
        provider: normalizedProvider,
        model,
        endpoint: request.endpoint,
        statusCode: response.status,
      };
    }

    let payload;
    try {
      payload = JSON.parse(bodyText);
    } catch (error) {
      return {
        ok: false,
        message: `Rerank endpoint returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
        latencyMs,
        provider: normalizedProvider,
        model,
        endpoint: request.endpoint,
        statusCode: response.status,
      };
    }

    const parsed = parseRerankResponse(normalizedProvider, payload, probeDocuments.length);
    if (parsed.length === 0) {
      return {
        ok: false,
        message: 'Rerank endpoint responded with HTTP 200 but returned no valid ranked results.',
        latencyMs,
        provider: normalizedProvider,
        model,
        endpoint: request.endpoint,
        statusCode: response.status,
      };
    }

    return {
      ok: true,
      message: `Connected (${parsed.length}/${probeDocuments.length} results parsed).`,
      latencyMs,
      provider: normalizedProvider,
      model,
      endpoint: request.endpoint,
      statusCode: response.status,
    };
  } catch (error) {
    const latencyMs = Math.max(0, Date.now() - startedAt);
    const timedOut = deadline.isTimedOut() || (/** @type {any} */ (error))?.code === 'RERANK_TIMEOUT';
    return {
      ok: false,
      message: timedOut
        ? `Rerank endpoint probe timed out after ${timeoutSeconds}s.`
        : (error instanceof Error ? error.message : String(error)),
      latencyMs,
      provider: normalizedProvider,
      model,
      endpoint: request.endpoint,
    };
  } finally {
    deadline.cleanup();
  }
}

module.exports = {
  DEFAULT_LLM_RERANK_MAX_CANDIDATES,
  DEFAULT_LLM_RERANK_PREVIEW_MAX_CHARS,
  DEFAULT_RERANK_TIMEOUT_MS,
  MAX_DYNAMIC_RERANK_CANDIDATES,
  MIN_DYNAMIC_RERANK_CANDIDATES,
  RERANK_PROVIDER_PRESETS,
  buildLlmListwiseRerankPrompt,
  buildRerankRequest,
  computeDynamicRerankCandidateLimit,
  formatLlmListwiseCandidatePreview,
  formatSectionPath,
  parseRerankResponse,
  rerankCandidates,
  rerankWithHttpApi,
  rerankWithLlmListwise,
  resolveRerankEndpoint,
  testRerankEndpoint,
};
