'use strict';

/**
 * Single source of truth for OpenAI-compatible embedding settings.
 *
 * Shared by the notes indexer (main process), the MCP service, and the
 * renderer RAG client so the embedding model key used to compare an index
 * with the configured model is identical everywhere.
 */

const DEFAULT_EMBEDDING_TIMEOUT_SECONDS = 60;
const MIN_EMBEDDING_TIMEOUT_SECONDS = 5;
const MAX_EMBEDDING_TIMEOUT_SECONDS = 600;
const DEFAULT_EMBEDDING_BATCH_SIZE = 24;
const MIN_EMBEDDING_BATCH_SIZE = 1;
const MAX_EMBEDDING_BATCH_SIZE = 100;
const DEFAULT_EMBEDDING_CONCURRENCY = 3;
const MIN_EMBEDDING_CONCURRENCY = 1;
const MAX_EMBEDDING_CONCURRENCY = 6;
const MIN_EMBEDDING_TOKENS_PER_BATCH = 256;
const DEFAULT_EMBEDDING_MAX_TOKENS_PER_BATCH = 16_000;
const DEFAULT_AIMD_INCREASE_AFTER_SUCCESSES = 3;
const DEFAULT_AIMD_BASE_COOLDOWN_MS = 1_000;
const DEFAULT_AIMD_MAX_COOLDOWN_MS = 30_000;

/** @type {Readonly<Record<'openai' | 'siliconflow' | 'dashscope' | 'generic', { provider: 'openai' | 'siliconflow' | 'dashscope' | 'generic'; defaultBatchSize: number; maxBatchSize: number; defaultMaxTokensPerBatch: number; maxTokensPerBatchLimit: number }>>} */
const EMBEDDING_PROVIDER_PROFILES = Object.freeze({
  openai: Object.freeze({
    provider: 'openai',
    defaultBatchSize: 64,
    maxBatchSize: 100,
    defaultMaxTokensPerBatch: 32_000,
    maxTokensPerBatchLimit: 250_000,
  }),
  siliconflow: Object.freeze({
    provider: 'siliconflow',
    defaultBatchSize: 32,
    maxBatchSize: 64,
    defaultMaxTokensPerBatch: 16_000,
    maxTokensPerBatchLimit: 64_000,
  }),
  dashscope: Object.freeze({
    provider: 'dashscope',
    defaultBatchSize: 10,
    maxBatchSize: 10,
    defaultMaxTokensPerBatch: 8_000,
    maxTokensPerBatchLimit: 32_000,
  }),
  generic: Object.freeze({
    provider: 'generic',
    defaultBatchSize: 24,
    maxBatchSize: 100,
    defaultMaxTokensPerBatch: 16_000,
    maxTokensPerBatchLimit: 128_000,
  }),
});

/** @param {unknown} value */
function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** Normalize a user-entered base URL to the `<origin>/<version>` form.
 * @param {string | null | undefined} baseUrl
 */
function normalizeEmbeddingBaseUrl(baseUrl) {
  const trimmed = cleanString(baseUrl);

  if (!trimmed) {
    return '';
  }

  const normalized = trimmed
    .replace(/\/embeddings\/?$/i, '')
    .replace(/\/+$/, '');

  if (/\/v\d+$/i.test(normalized)) {
    return normalized;
  }

  return `${normalized}/v1`;
}

/** @param {unknown} value */
function clampEmbeddingDimensions(value) {
  const numeric = Number(value);
  return Number.isInteger(numeric) && numeric > 0 ? numeric : null;
}

/**
 * @param {unknown} value
 * @param {number} [fallback]
 */
function clampEmbeddingTimeoutSeconds(value, fallback = DEFAULT_EMBEDDING_TIMEOUT_SECONDS) {
  const numeric = Number(value);
  const fallbackNumber = Number(fallback);
  const resolved = Number.isFinite(numeric) && numeric > 0
    ? numeric
    : (Number.isFinite(fallbackNumber) && fallbackNumber > 0
      ? fallbackNumber
      : DEFAULT_EMBEDDING_TIMEOUT_SECONDS);
  return Math.max(MIN_EMBEDDING_TIMEOUT_SECONDS, Math.min(MAX_EMBEDDING_TIMEOUT_SECONDS, Math.round(resolved)));
}

/**
 * @param {unknown} value
 * @param {number} [fallback]
 */
function clampEmbeddingBatchSize(value, fallback = DEFAULT_EMBEDDING_BATCH_SIZE) {
  const numeric = Number(value);
  const fallbackNumber = Number(fallback);
  const resolved = Number.isFinite(numeric) && numeric > 0
    ? numeric
    : (Number.isFinite(fallbackNumber) && fallbackNumber > 0
      ? fallbackNumber
      : DEFAULT_EMBEDDING_BATCH_SIZE);
  return Math.max(MIN_EMBEDDING_BATCH_SIZE, Math.min(MAX_EMBEDDING_BATCH_SIZE, Math.round(resolved)));
}

/**
 * @param {unknown} value
 * @param {number} [fallback]
 */
function normalizeEmbeddingConcurrency(value, fallback = DEFAULT_EMBEDDING_CONCURRENCY) {
  const fallbackNum = Number(fallback);
  const safeFallback = Number.isFinite(fallbackNum)
    ? Math.max(MIN_EMBEDDING_CONCURRENCY, Math.min(MAX_EMBEDDING_CONCURRENCY, Math.round(fallbackNum)))
    : DEFAULT_EMBEDDING_CONCURRENCY;

  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    return safeFallback;
  }
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return safeFallback;
  }
  return Math.max(MIN_EMBEDDING_CONCURRENCY, Math.min(MAX_EMBEDDING_CONCURRENCY, Math.round(numeric)));
}

/**
 * Detect provider profile from base URL and model identifier.
 * @param {string} baseUrl
 * @param {string} model
 * @returns {'openai' | 'siliconflow' | 'dashscope' | 'generic'}
 */
function detectEmbeddingProvider(baseUrl, model) {
  const normalizedUrl = cleanString(baseUrl).toLowerCase();
  const normalizedModel = cleanString(model).toLowerCase();

  if (normalizedUrl.includes('dashscope')) {
    return 'dashscope';
  }
  if (normalizedUrl.includes('siliconflow')) {
    return 'siliconflow';
  }
  if (/api\.openai\.com/i.test(normalizedUrl)) {
    return 'openai';
  }

  if (/\btext-embedding-v\w*/i.test(normalizedModel) || normalizedModel.includes('text-embedding-v')) {
    return 'dashscope';
  }
  if (/qwen3-(?:vl-)?embedding/i.test(normalizedModel)) {
    return 'siliconflow';
  }
  if (/text-embedding-3-/i.test(normalizedModel)) {
    return 'openai';
  }

  return 'generic';
}

/**
 * Resolve provider-aware embedding batching and concurrency limits, honoring
 * user overrides clamped to provider-safe bounds.
 *
 * @param {{
 *   baseUrl?: string | null;
 *   model?: string | null;
 *   batchSizeOverride?: number | string | null;
 *   concurrencyOverride?: number | string | null;
 *   maxTokensPerBatchOverride?: number | string | null;
 * }} [options]
 */
function resolveEmbeddingProviderProfile(options = {}) {
  const providerKey = detectEmbeddingProvider(options?.baseUrl ?? '', options?.model ?? '');
  const baseProfile = EMBEDDING_PROVIDER_PROFILES[providerKey];

  let batchSize = baseProfile.defaultBatchSize;
  const rawBatch = options?.batchSizeOverride;
  if (rawBatch !== null && rawBatch !== undefined && rawBatch !== '' && typeof rawBatch !== 'boolean') {
    const parsedBatch = Number(rawBatch);
    if (Number.isFinite(parsedBatch) && parsedBatch > 0) {
      batchSize = Math.max(MIN_EMBEDDING_BATCH_SIZE, Math.min(baseProfile.maxBatchSize, Math.round(parsedBatch)));
    }
  }

  let maxTokensPerBatch = baseProfile.defaultMaxTokensPerBatch;
  const rawTokens = options?.maxTokensPerBatchOverride;
  if (rawTokens !== null && rawTokens !== undefined && rawTokens !== '' && typeof rawTokens !== 'boolean') {
    const parsedTokens = Number(rawTokens);
    if (Number.isFinite(parsedTokens) && parsedTokens > 0) {
      maxTokensPerBatch = Math.max(
        MIN_EMBEDDING_TOKENS_PER_BATCH,
        Math.min(baseProfile.maxTokensPerBatchLimit, Math.round(parsedTokens)),
      );
    }
  }

  const concurrency = normalizeEmbeddingConcurrency(
    options?.concurrencyOverride,
    DEFAULT_EMBEDDING_CONCURRENCY,
  );

  return {
    provider: baseProfile.provider,
    batchSize,
    defaultBatchSize: baseProfile.defaultBatchSize,
    maxBatchSize: baseProfile.maxBatchSize,
    maxTokensPerBatch,
    defaultMaxTokensPerBatch: baseProfile.defaultMaxTokensPerBatch,
    concurrency,
    defaultConcurrency: DEFAULT_EMBEDDING_CONCURRENCY,
    maxConcurrency: MAX_EMBEDDING_CONCURRENCY,
  };
}

/**
 * Built-in CJK-aware token estimator (CJK/Kana/Hangul = 1 token, non-CJK = 1/3 token).
 * @param {unknown} text
 * @returns {number}
 */
function estimateEmbeddingTokens(text) {
  if (typeof text !== 'string' || !text) return 0;
  let wideCount = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (
      (code >= 0x3400 && code <= 0x9fff)
      || (code >= 0xf900 && code <= 0xfaff)
      || (code >= 0x3040 && code <= 0x30ff)
      || (code >= 0xac00 && code <= 0xd7af)
    ) {
      wideCount += 1;
    }
  }
  return Math.ceil(wideCount + (text.length - wideCount) / 3);
}

/**
 * Dynamic token-aware batch packer. Preserves item order, enforces both
 * `maxItems` and `maxTokensPerBatch`, and never drops an oversized single item
 * (emits it as a dedicated 1-item batch).
 *
 * @template T
 * @param {readonly T[]} items
 * @param {{
 *   maxItems?: number;
 *   maxTokensPerBatch?: number;
 *   getText?: (item: T) => string;
 *   estimateTokens?: (text: string, item: T) => number;
 * }} [options]
 * @returns {T[][]}
 */
function packEmbeddingBatches(items, options = {}) {
  if (!Array.isArray(items) || items.length === 0) {
    return [];
  }

  const rawMaxItems = Number(options?.maxItems);
  const maxItems = Number.isFinite(rawMaxItems) && rawMaxItems >= 1
    ? Math.floor(rawMaxItems)
    : DEFAULT_EMBEDDING_BATCH_SIZE;

  const rawMaxTokens = options?.maxTokensPerBatch;
  const maxTokensPerBatch = rawMaxTokens === Infinity
    ? Infinity
    : (Number.isFinite(Number(rawMaxTokens)) && Number(rawMaxTokens) >= 1
      ? Math.floor(Number(rawMaxTokens))
      : DEFAULT_EMBEDDING_MAX_TOKENS_PER_BATCH);

  const getText = typeof options?.getText === 'function'
    ? options.getText
    : (/** @type {any} */ item) => (typeof item === 'string' ? item : String(item?.text ?? ''));

  const estimateTokens = typeof options?.estimateTokens === 'function'
    ? options.estimateTokens
    : (/** @type {string} */ text) => estimateEmbeddingTokens(text);

  /** @type {T[][]} */
  const batches = [];
  /** @type {T[]} */
  let currentBatch = [];
  let currentTokens = 0;

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    const text = getText(item);
    const rawEstimate = Number(estimateTokens(text, item));
    const itemTokens = Number.isFinite(rawEstimate) && rawEstimate > 0
      ? Math.ceil(rawEstimate)
      : 0;

    const exceedsItems = currentBatch.length >= maxItems;
    const exceedsTokens = currentBatch.length > 0 && currentTokens + itemTokens > maxTokensPerBatch;

    if (exceedsItems || exceedsTokens) {
      batches.push(currentBatch);
      currentBatch = [];
      currentTokens = 0;
    }

    currentBatch.push(item);
    currentTokens += itemTokens;
  }

  if (currentBatch.length > 0) {
    batches.push(currentBatch);
  }

  return batches;
}

/**
 * AIMD adaptive concurrency controller for embedding batch execution.
 * Halves concurrency down to `minConcurrency` on HTTP 429 and recovers
 * additively (+1) after `increaseAfterSuccesses` consecutive successes.
 *
 * @param {{
 *   initialConcurrency?: number;
 *   minConcurrency?: number;
 *   maxConcurrency?: number;
 *   increaseAfterSuccesses?: number;
 *   baseCooldownMs?: number;
 *   maxCooldownMs?: number;
 *   now?: () => number;
 * }} [options]
 */
function createEmbeddingAimdController(options = {}) {
  const minConcurrency = Math.max(
    MIN_EMBEDDING_CONCURRENCY,
    Number.isFinite(Number(options?.minConcurrency))
      ? Math.floor(Number(options.minConcurrency))
      : MIN_EMBEDDING_CONCURRENCY,
  );
  const maxConcurrency = Math.max(
    minConcurrency,
    Number.isFinite(Number(options?.maxConcurrency))
      ? Math.floor(Number(options.maxConcurrency))
      : MAX_EMBEDDING_CONCURRENCY,
  );
  const rawInitial = options?.initialConcurrency !== undefined
    ? Number(options.initialConcurrency)
    : DEFAULT_EMBEDDING_CONCURRENCY;
  const initialConcurrency = Math.max(
    minConcurrency,
    Math.min(
      maxConcurrency,
      Number.isFinite(rawInitial) ? Math.round(rawInitial) : DEFAULT_EMBEDDING_CONCURRENCY,
    ),
  );
  const increaseAfterSuccesses = Math.max(
    1,
    Number.isFinite(Number(options?.increaseAfterSuccesses))
      ? Math.floor(Number(options.increaseAfterSuccesses))
      : DEFAULT_AIMD_INCREASE_AFTER_SUCCESSES,
  );
  const baseCooldownMs = Number.isFinite(Number(options?.baseCooldownMs)) && Number(options.baseCooldownMs) >= 0
    ? Math.trunc(Number(options.baseCooldownMs))
    : DEFAULT_AIMD_BASE_COOLDOWN_MS;
  const maxCooldownMs = Number.isFinite(Number(options?.maxCooldownMs)) && Number(options.maxCooldownMs) >= 0
    ? Math.trunc(Number(options.maxCooldownMs))
    : DEFAULT_AIMD_MAX_COOLDOWN_MS;
  const nowFn = typeof options?.now === 'function' ? options.now : () => Date.now();

  let limit = initialConcurrency;
  let consecutiveSuccesses = 0;
  let consecutiveRateLimits = 0;
  let cooldownUntil = 0;

  return {
    getLimit() {
      return limit;
    },
    getCooldownUntil() {
      return cooldownUntil;
    },
    getCooldownRemainingMs() {
      return Math.max(0, cooldownUntil - nowFn());
    },
    getState() {
      return {
        limit,
        initialConcurrency,
        minConcurrency,
        maxConcurrency,
        consecutiveSuccesses,
        consecutiveRateLimits,
        cooldownUntil,
      };
    },
    recordSuccess() {
      consecutiveRateLimits = 0;
      consecutiveSuccesses += 1;
      if (limit < maxConcurrency && consecutiveSuccesses >= increaseAfterSuccesses) {
        limit = Math.min(maxConcurrency, limit + 1);
        consecutiveSuccesses = 0;
      }
      return limit;
    },
    /** @param {number | null | undefined} [retryAfterMs] */
    recordRateLimit(retryAfterMs) {
      consecutiveSuccesses = 0;
      consecutiveRateLimits += 1;
      limit = Math.max(minConcurrency, Math.floor(limit / 2));

      let backoffMs;
      if (retryAfterMs !== undefined && retryAfterMs !== null && Number.isFinite(Number(retryAfterMs))) {
        backoffMs = Math.max(0, Math.min(maxCooldownMs, Math.ceil(Number(retryAfterMs))));
      } else {
        backoffMs = Math.min(
          maxCooldownMs,
          baseCooldownMs * (2 ** Math.max(0, consecutiveRateLimits - 1)),
        );
      }

      if (backoffMs > 0) {
        const target = nowFn() + backoffMs;
        if (target > cooldownUntil) {
          cooldownUntil = target;
        }
      }

      return limit;
    },
    reset() {
      limit = initialConcurrency;
      consecutiveSuccesses = 0;
      consecutiveRateLimits = 0;
      cooldownUntil = 0;
      return limit;
    },
  };
}

/** @returns {Error & { code: string }} */
function createEmbeddingCancelledError() {
  /** @type {Error & { code: string }} */
  const error = /** @type {any} */ (new Error('EMBEDDING_CANCELLED: Embedding request was cancelled.'));
  error.name = 'AbortError';
  error.code = 'EMBEDDING_CANCELLED';
  return error;
}

/** @param {any} error */
function isEmbeddingRateLimitError(error) {
  if (!error) return false;
  if (error.status === 429 || error.statusCode === 429) return true;
  if (error.code === 'EMBEDDING_RATE_LIMITED' || error.code === 'RATE_LIMITED') return true;
  const message = typeof error === 'string' ? error : String(error.message ?? '');
  return /\bHTTP\s*429\b|\bstatus\s*429\b|rate.?limit/i.test(message);
}

/** @param {any} error */
function extractRetryAfterMs(error) {
  if (!error || typeof error !== 'object') return undefined;
  if (Number.isFinite(Number(error.retryAfterMs)) && Number(error.retryAfterMs) >= 0) {
    return Number(error.retryAfterMs);
  }
  return undefined;
}

/**
 * @param {number} ms
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<void>}
 */
function sleepWithAbort(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(createEmbeddingCancelledError());
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createEmbeddingCancelledError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Sliding-window concurrent batch runner backed by an AIMD controller.
 * Pure JS (zero CommonJS imports), usable in both main and renderer processes.
 *
 * @template TBatch
 * @template TResult
 * @param {{
 *   batches: readonly TBatch[];
 *   aimdController?: ReturnType<typeof createEmbeddingAimdController>;
 *   signal?: AbortSignal;
 *   runBatch: (batch: TBatch, batchIndex: number, context: { signal?: AbortSignal; attempt: number }) => Promise<TResult>;
 *   onBatchComplete?: (result: TResult, batchIndex: number, batch: TBatch) => void | Promise<void>;
 *   onRateLimit?: (info: { batchIndex: number; error: unknown; retryAfterMs?: number; nextLimit: number }) => void;
 *   maxRateLimitRetries?: number;
 *   sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
 * }} options
 * @returns {Promise<TResult[]>}
 */
async function runConcurrentEmbeddingBatches(options) {
  const batches = Array.isArray(options?.batches) ? options.batches : [];
  const signal = options?.signal;

  if (signal?.aborted) {
    throw createEmbeddingCancelledError();
  }
  if (batches.length === 0) {
    return [];
  }

  const runBatch = options.runBatch;
  const onBatchComplete = options.onBatchComplete;
  const onRateLimit = options.onRateLimit;
  const aimd = options.aimdController ?? createEmbeddingAimdController();
  const maxRateLimitRetries = Number.isInteger(options?.maxRateLimitRetries) && Number(options.maxRateLimitRetries) >= 0
    ? Number(options.maxRateLimitRetries)
    : 2;
  const sleepFn = typeof options?.sleep === 'function' ? options.sleep : sleepWithAbort;

  /** @type {TResult[]} */
  const results = new Array(batches.length);
  /** @type {Array<{ batchIndex: number; attempt: number }>} */
  const queue = batches.map((_, batchIndex) => ({ batchIndex, attempt: 0 }));

  let inFlight = 0;
  let completed = 0;
  let settled = false;
  /** @type {Promise<void> | null} */
  let cooldownWait = null;

  return new Promise((resolve, reject) => {
    /** @param {unknown} error */
    const failOnce = (error) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      reject(error);
    };

    const succeedOnce = () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve(results);
    };

    const onAbort = () => {
      failOnce(createEmbeddingCancelledError());
    };

    if (signal) {
      if (signal.aborted) {
        failOnce(createEmbeddingCancelledError());
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const schedule = () => {
      if (settled) return;
      if (signal?.aborted) {
        failOnce(createEmbeddingCancelledError());
        return;
      }
      if (completed === batches.length && inFlight === 0) {
        succeedOnce();
        return;
      }

      const cooldownMs = typeof aimd.getCooldownRemainingMs === 'function'
        ? aimd.getCooldownRemainingMs()
        : 0;
      if (cooldownMs > 0 && queue.length > 0) {
        if (!cooldownWait) {
          cooldownWait = Promise.resolve()
            .then(() => sleepFn(cooldownMs, signal))
            .then(
              () => {
                cooldownWait = null;
                schedule();
              },
              (error) => {
                cooldownWait = null;
                failOnce(signal?.aborted ? createEmbeddingCancelledError() : error);
              },
            );
        }
        return;
      }

      while (!settled && !signal?.aborted && queue.length > 0 && inFlight < Math.max(1, aimd.getLimit())) {
        const entry = queue.shift();
        if (!entry) break;
        const { batchIndex, attempt } = entry;
        inFlight += 1;

        Promise.resolve()
          .then(() => runBatch(batches[batchIndex], batchIndex, { signal, attempt }))
          .then(
            async (result) => {
              if (settled || signal?.aborted) {
                inFlight -= 1;
                return;
              }
              aimd.recordSuccess();
              results[batchIndex] = result;
              if (typeof onBatchComplete === 'function') {
                try {
                  await onBatchComplete(result, batchIndex, batches[batchIndex]);
                } catch (callbackError) {
                  inFlight -= 1;
                  failOnce(signal?.aborted ? createEmbeddingCancelledError() : callbackError);
                  return;
                }
              }
              inFlight -= 1;
              if (settled || signal?.aborted) {
                if (!settled && signal?.aborted) {
                  failOnce(createEmbeddingCancelledError());
                }
                return;
              }
              completed += 1;
              schedule();
            },
            (error) => {
              inFlight -= 1;
              if (settled) return;
              if (signal?.aborted || error?.code === 'EMBEDDING_CANCELLED' || error?.name === 'AbortError') {
                failOnce(createEmbeddingCancelledError());
                return;
              }
              if (isEmbeddingRateLimitError(error)) {
                const retryAfterMs = extractRetryAfterMs(error);
                const nextLimit = aimd.recordRateLimit(retryAfterMs);
                if (typeof onRateLimit === 'function') {
                  try {
                    onRateLimit({ batchIndex, error, retryAfterMs, nextLimit });
                  } catch (callbackError) {
                    failOnce(callbackError);
                    return;
                  }
                }
                if (attempt < maxRateLimitRetries) {
                  queue.unshift({ batchIndex, attempt: attempt + 1 });
                  schedule();
                  return;
                }
              }
              failOnce(error);
            },
          );
      }
    };

    schedule();
  });
}

/**
 * Stable key stored in `rag_indexes.embedding_model_key`; changing any part of
 * the effective embedding configuration must invalidate previous vectors.
 *
 * @param {{ baseUrl?: string | null; model?: string | null; dimensions?: number | string | null } | null | undefined} config
 */
function buildEmbeddingModelKey(config) {
  const baseUrl = normalizeEmbeddingBaseUrl(config?.baseUrl);
  const model = cleanString(config?.model);
  const dimensions = clampEmbeddingDimensions(config?.dimensions);
  return `${baseUrl}::${model}::${dimensions ?? 'default'}`;
}

/**
 * Resolve the effective embedding configuration from a reader config document
 * (`{ settings, secrets }`). `secrets` must already be decrypted by the caller.
 *
 * - `requireApiKey` defaults to true (notes/renderer behavior).
 * - `timeoutSeconds` overrides settings when provided; otherwise
 *   `settings.embeddingRequestTimeoutSeconds` is used with `defaultTimeoutSeconds`.
 *
 * @param {any} document
 * @param {{ timeoutSeconds?: number; requireApiKey?: boolean; defaultTimeoutSeconds?: number }} [options]
 */
function resolveEmbeddingConfigFromDocument(document, options = {}) {
  const settings = document?.settings && typeof document.settings === 'object' ? document.settings : {};
  const secrets = document?.secrets && typeof document.secrets === 'object' ? document.secrets : {};

  const baseUrl = normalizeEmbeddingBaseUrl(settings.embeddingBaseUrl);
  const model = cleanString(settings.embeddingModel);
  const apiKey = cleanString(secrets.embeddingApiKey);

  if (!baseUrl || !model) {
    return null;
  }

  const requireApiKey = options.requireApiKey !== false;
  if (requireApiKey && !apiKey) {
    return null;
  }

  const defaultTimeoutSeconds = options.defaultTimeoutSeconds ?? DEFAULT_EMBEDDING_TIMEOUT_SECONDS;
  const timeoutSeconds = options.timeoutSeconds !== undefined
    ? clampEmbeddingTimeoutSeconds(options.timeoutSeconds, defaultTimeoutSeconds)
    : clampEmbeddingTimeoutSeconds(settings.embeddingRequestTimeoutSeconds, defaultTimeoutSeconds);

  return {
    baseUrl,
    model,
    dimensions: clampEmbeddingDimensions(settings.embeddingDimensions),
    apiKey,
    timeoutSeconds,
  };
}

const normalizeEmbeddingBatchSize = clampEmbeddingBatchSize;

module.exports = {
  DEFAULT_EMBEDDING_TIMEOUT_SECONDS,
  MIN_EMBEDDING_TIMEOUT_SECONDS,
  MAX_EMBEDDING_TIMEOUT_SECONDS,
  DEFAULT_EMBEDDING_BATCH_SIZE,
  MIN_EMBEDDING_BATCH_SIZE,
  MAX_EMBEDDING_BATCH_SIZE,
  DEFAULT_EMBEDDING_CONCURRENCY,
  MIN_EMBEDDING_CONCURRENCY,
  MAX_EMBEDDING_CONCURRENCY,
  MIN_EMBEDDING_TOKENS_PER_BATCH,
  DEFAULT_EMBEDDING_MAX_TOKENS_PER_BATCH,
  EMBEDDING_PROVIDER_PROFILES,
  normalizeEmbeddingBaseUrl,
  buildEmbeddingModelKey,
  resolveEmbeddingConfigFromDocument,
  resolveEmbeddingProviderProfile,
  estimateEmbeddingTokens,
  packEmbeddingBatches,
  createEmbeddingAimdController,
  runConcurrentEmbeddingBatches,
  isEmbeddingRateLimitError,
  clampEmbeddingDimensions,
  clampEmbeddingTimeoutSeconds,
  clampEmbeddingBatchSize,
  normalizeEmbeddingBatchSize,
  normalizeEmbeddingConcurrency,
};
