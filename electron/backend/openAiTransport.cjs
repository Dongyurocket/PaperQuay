const {
  DEFAULT_STREAM_TIMEOUT_MS,
  isLikelySseResponse,
  normalizeApiMode,
  parseSseJsonResponse,
} = require('./sseStreamParser.cjs');
const {
  buildChatRequestBody,
  buildResponsesRequestBody,
  isOpenAiReasoningModel,
  messagesToChatCompletionsMessages,
  messagesToResponseInput,
} = require('./openAiRequestBuilder.cjs');

const DEFAULT_CHAT_TIMEOUT_MS = 120_000;
const DEFAULT_OPENAI_MAX_RETRIES = 2;
const DEFAULT_OPENAI_RETRY_DELAY_MS = 400;
const MAX_RETRY_AFTER_MS = 5_000;
const MAX_STRUCTURED_RETRY_AFTER_MS = 30_000;
const DEFAULT_EMBEDDING_MAX_RETRIES = 5;
const DEFAULT_EMBEDDING_RETRY_BASE_DELAY_MS = 1_000;
const DEFAULT_EMBEDDING_RETRY_MAX_DELAY_MS = 16_000;
const MAX_EMBEDDING_RETRY_AFTER_MS = 30_000;

/** @param {unknown} value */
function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** @param {unknown} error */
function toError(error) {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string') return error;
  return String(error ?? 'Unknown error');
}

/** @returns {any} */
function loadHttpIO() {
  return require('./httpIO.cjs');
}

// MinerU 从 PDF 数学符号/公式里可能解析出**落单的 UTF-16 代理字符**（例如 "\udc45"）。
// JSON.stringify 会把它原样转义成 "\udc45"，OpenAI 兼容网关（如 SiliconFlow）会判定
// 参数非法并整批返回 400 {"code":20015}，导致该文档的 RAG 索引永远建不完
// （且报错信息看不出是文本问题）。这里只修复落单的代理码位——成对代理是正常字符
// （emoji、扩展汉字），必须原样保留。
/**
 * @template T
 * @param {T} value
 * @returns {T}
 */
function toWellFormedText(value) {
  if (typeof value !== 'string' || !/[\uD800-\uDFFF]/.test(value)) {
    return value;
  }

  if (typeof (/** @type {any} */ (value)).toWellFormed === 'function') {
    return /** @type {any} */ ((/** @type {any} */ (value)).toWellFormed());
  }

  let output = '';
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);

    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        output += value[index] + value[index + 1];
        index += 1;
        continue;
      }
      output += '\uFFFD';
      continue;
    }

    if (code >= 0xdc00 && code <= 0xdfff) {
      output += '\uFFFD';
      continue;
    }

    output += value[index];
  }

  return /** @type {any} */ (output);
}

/**
 * @param {any} value
 * @returns {any}
 */
function sanitizeDeepStrings(value) {
  if (typeof value === 'string') {
    return toWellFormedText(value);
  }
  if (Array.isArray(value)) {
    return value.map(sanitizeDeepStrings);
  }
  if (value && typeof value === 'object') {
    /** @type {Record<string, any>} */
    const result = {};
    for (const [key, item] of Object.entries(value)) {
      result[key] = sanitizeDeepStrings(item);
    }
    return result;
  }
  return value;
}

/** @param {unknown} baseUrl */
function normalizeBaseUrl(baseUrl) {
  const trimmed = cleanString(baseUrl).replace(/\/+$/, '');
  if (!trimmed) return '';
  if (/\/v\d+$/i.test(trimmed)) return trimmed;
  if (/\/(chat\/completions|embeddings|models|responses?)$/i.test(trimmed)) {
    return trimmed.replace(/\/(chat\/completions|embeddings|models|responses?)$/i, '');
  }
  return `${trimmed}/v1`;
}

/** @param {unknown} baseUrl */
function chatEndpoint(baseUrl) {
  const trimmed = cleanString(baseUrl).replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(trimmed)) return trimmed;
  return `${normalizeBaseUrl(trimmed)}/chat/completions`;
}

/** @param {unknown} baseUrl */
function responsesEndpoint(baseUrl) {
  const trimmed = cleanString(baseUrl).replace(/\/+$/, '');
  if (/\/responses?$/i.test(trimmed)) {
    return trimmed.replace(/\/response$/i, '/responses');
  }
  return `${normalizeBaseUrl(trimmed)}/responses`;
}

/** @param {Record<string, any> | null | undefined} options */
function completionEndpoint(options) {
  return normalizeApiMode(options?.apiMode) === 'responses'
    ? responsesEndpoint(options?.baseUrl)
    : chatEndpoint(options?.baseUrl);
}

/** @param {string} endpoint */
function safeEndpointOrigin(endpoint) {
  try {
    return new URL(endpoint).origin;
  } catch {
    return 'configured model endpoint';
  }
}

/**
 * @param {any} error
 * @param {string} endpoint
 * @param {AbortSignal | undefined} [signal]
 */
function modelRequestError(error, endpoint, signal) {
  if (signal?.aborted || error?.name === 'AbortError') {
    const aborted = new Error('AGENT_MODEL_ABORTED: Model request was cancelled.');
    aborted.name = 'AbortError';
    return aborted;
  }

  const code = cleanString(error?.cause?.code || error?.code).toUpperCase();
  const timeout = error?.name === 'TimeoutError' || code === 'ETIMEDOUT';
  const kind = timeout ? 'AGENT_MODEL_TIMEOUT' : 'AGENT_MODEL_NETWORK_ERROR';
  const codeSuffix = code ? ` (${code})` : '';
  /** @type {Error & { retryable?: boolean }} */
  const wrapped = new Error(`${kind}${codeSuffix}: Unable to reach ${safeEndpointOrigin(endpoint)}.`);
  if (timeout) {
    wrapped.name = 'TimeoutError';
    wrapped.retryable = true;
  }
  return wrapped;
}

/** @param {unknown} baseUrl */
function embeddingsEndpoint(baseUrl) {
  const trimmed = cleanString(baseUrl).replace(/\/+$/, '');
  if (/\/embeddings$/i.test(trimmed)) return trimmed;
  return `${normalizeBaseUrl(trimmed)}/embeddings`;
}

/** @param {unknown} baseUrl */
function modelsEndpoint(baseUrl) {
  const trimmed = cleanString(baseUrl).replace(/\/+$/, '');
  if (/\/models$/i.test(trimmed)) return trimmed;
  return `${normalizeBaseUrl(trimmed)}/models`;
}

/**
 * Build a structured HTTP transport error carrying `httpStatus`, `retryable`,
 * and parsed `retryAfterMs` metadata for downstream schedulers (e.g. AIMD).
 *
 * @param {Response} response
 * @param {string} label
 * @param {string} errorText
 * @param {number} [maxRetryAfterMs]
 * @returns {Error & { httpStatus?: number; status?: number; retryable?: boolean; retryAfterMs?: number }}
 */
function createOpenAiHttpError(
  response,
  label,
  errorText,
  maxRetryAfterMs = MAX_STRUCTURED_RETRY_AFTER_MS,
) {
  const status = Number(response?.status) || 0;
  const retryable = isRetryableHttpStatus(status);
  const retryAfterMs = (status === 429 || status === 503)
    ? parseRetryAfterMs(response, maxRetryAfterMs)
    : 0;
  /** @type {Error & { httpStatus?: number; status?: number; retryable?: boolean; retryAfterMs?: number }} */
  const error = new Error(`${label} HTTP ${status}: ${errorText}`);
  error.httpStatus = status;
  error.status = status;
  error.retryable = retryable;
  if (retryAfterMs > 0) {
    error.retryAfterMs = retryAfterMs;
  }
  return error;
}

/**
 * @param {Response} response
 * @param {string} label
 */
async function readRequestJson(response, label) {
  const text = await response.text();
  if (!response.ok) {
    throw createOpenAiHttpError(response, label, text);
  }

  try {
    return JSON.parse(text);
  } catch (error) {
    if (isLikelySseResponse(response, text)) {
      return parseSseJsonResponse(text, label);
    }

    throw new Error(`${label} returned invalid JSON: ${toError(error)}`);
  }
}

/** @param {number} status */
function isRetryableHttpStatus(status) {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

/**
 * @param {any} error
 * @param {AbortSignal | undefined} externalSignal
 */
function isRetryableNetworkError(error, externalSignal) {
  if (externalSignal?.aborted || error?.name === 'AbortError' || error?.name === 'TimeoutError') {
    return false;
  }
  const code = cleanString(error?.cause?.code || error?.code).toUpperCase();
  if (['ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)) {
    return true;
  }
  const msg = cleanString(error?.message).toLowerCase();
  return msg.includes('fetch failed') || msg.includes('network') || msg.includes('socket');
}

/**
 * @param {Response} response
 * @param {number} [maxRetryAfterMs]
 */
function parseRetryAfterMs(response, maxRetryAfterMs = MAX_RETRY_AFTER_MS) {
  const capMs = Number.isFinite(maxRetryAfterMs) && maxRetryAfterMs >= 0
    ? Math.trunc(maxRetryAfterMs)
    : MAX_RETRY_AFTER_MS;
  const raw = cleanString(response?.headers?.get?.('retry-after'));
  if (!raw) return 0;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(capMs, Math.ceil(seconds * 1000));
  }
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs) && dateMs > Date.now()) {
    return Math.min(capMs, dateMs - Date.now());
  }
  return 0;
}

/**
 * Compute exponential backoff delay for embedding retries (default: 1s -> 2s -> 4s -> 8s -> 16s).
 *
 * @param {number} attempt Zero-based failed attempt index.
 * @param {number} [baseDelayMs]
 * @param {number} [maxDelayMs]
 * @returns {number}
 */
function computeEmbeddingRetryDelayMs(
  attempt,
  baseDelayMs = DEFAULT_EMBEDDING_RETRY_BASE_DELAY_MS,
  maxDelayMs = DEFAULT_EMBEDDING_RETRY_MAX_DELAY_MS,
) {
  const safeAttempt = Math.max(0, Math.trunc(Number(attempt) || 0));
  const safeBase = Number.isFinite(baseDelayMs) && baseDelayMs >= 0
    ? Math.trunc(baseDelayMs)
    : DEFAULT_EMBEDDING_RETRY_BASE_DELAY_MS;
  const safeMax = Number.isFinite(maxDelayMs) && maxDelayMs >= 0
    ? Math.trunc(maxDelayMs)
    : DEFAULT_EMBEDDING_RETRY_MAX_DELAY_MS;
  return Math.min(safeMax, safeBase * (2 ** safeAttempt));
}

/**
 * @param {number} status
 * @param {string} errorText
 */
function shouldDowngradeJsonObjectFormat(status, errorText) {
  if (status !== 400) return false;
  if (/context.?length|maximum context|max.?tokens|quota|balance|insufficient|api.?key|unauthorized|invalid.?model|model.?not.?found/i.test(errorText)) {
    return false;
  }
  return true;
}

/**
 * Determine whether an HTTP 400 error should trigger a one-shot retry without `reasoningEffort`.
 * Mirrors `shouldDowngradeJsonObjectFormat` so OpenAI-compatible gateways that reject
 * `reasoning_effort` / `reasoning.effort` degrade cleanly instead of failing the batch.
 *
 * @param {number} status
 * @param {string} errorText
 */
function shouldDowngradeReasoningEffort(status, errorText) {
  if (status !== 400) return false;
  if (/context.?length|maximum context|max.?tokens|quota|balance|insufficient|api.?key|unauthorized|invalid.?model|model.?not.?found/i.test(errorText)) {
    return false;
  }
  return true;
}

/** @returns {Error & { code: string }} */
function createEmbeddingCancelledError() {
  /** @type {Error & { code: string }} */
  const aborted = /** @type {any} */ (new Error('EMBEDDING_CANCELLED: Embedding request was cancelled.'));
  aborted.name = 'AbortError';
  aborted.code = 'EMBEDDING_CANCELLED';
  return aborted;
}

/**
 * @param {number} ms
 * @param {AbortSignal | undefined} signal
 * @param {() => Error} [createAbortError]
 * @returns {Promise<void>}
 */
function waitWithSignal(ms, signal, createAbortError) {
  const buildAbortError = () => {
    if (typeof createAbortError === 'function') return createAbortError();
    const err = new Error('AGENT_MODEL_ABORTED: Model request was cancelled.');
    err.name = 'AbortError';
    return err;
  };
  if (signal?.aborted) {
    return Promise.reject(buildAbortError());
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(buildAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * @param {Record<string, any>} options
 * @param {Array<Record<string, any>>} messages
 * @param {Record<string, any>} [extra]
 */
async function openAiChat(options, messages, extra = {}) {
  const apiMode = normalizeApiMode(options?.apiMode);
  const label = apiMode === 'responses' ? 'OpenAI-compatible responses' : 'OpenAI-compatible chat';
  let currentOptions = options;
  let currentExtra = extra;
  let downgradedJsonFormat = false;
  let downgradedReasoningEffort = false;
  const hasJsonObjectFormat = extra.responseFormat?.type === 'json_object';
  const hasReasoningEffort = Boolean(
    cleanString(options?.reasoningEffort) && cleanString(options?.reasoningEffort).toLowerCase() !== 'auto',
  );
  const timeoutMs = Number.isFinite(extra.timeoutMs) && extra.timeoutMs > 0
    ? Math.trunc(extra.timeoutMs)
    : extra.stream
      ? DEFAULT_STREAM_TIMEOUT_MS
      : DEFAULT_CHAT_TIMEOUT_MS;
  const maxRetries = Number.isFinite(extra.maxRetries) && extra.maxRetries >= 0
    ? Math.trunc(extra.maxRetries)
    : DEFAULT_OPENAI_MAX_RETRIES;
  const retryDelayMs = Number.isFinite(extra.retryDelayMs) && extra.retryDelayMs >= 0
    ? Math.trunc(extra.retryDelayMs)
    : DEFAULT_OPENAI_RETRY_DELAY_MS;

  const endpoint = completionEndpoint(options);
  /** @type {Record<string, string>} */
  const headers = { 'Content-Type': 'application/json' };
  const apiKey = cleanString(options?.apiKey);
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  let attempt = 0;
  while (true) {
    const rawBody = apiMode === 'responses'
      ? buildResponsesRequestBody(currentOptions, messages, currentExtra)
      : buildChatRequestBody(currentOptions, messages, currentExtra);
    const body = sanitizeDeepStrings(rawBody);

    const timeoutController = new AbortController();
    let timedOut = false;
    const timeoutTimer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          timeoutController.abort();
        }, timeoutMs)
      : null;
    const signal = extra.signal && timeoutTimer && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([extra.signal, timeoutController.signal])
      : extra.signal ?? (timeoutTimer ? timeoutController.signal : undefined);

    /** @type {Response} */
    let response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (timedOut) {
        const timeoutErr = new Error('Timeout');
        timeoutErr.name = 'TimeoutError';
        throw modelRequestError(timeoutErr, endpoint, extra.signal);
      }
      if (attempt < maxRetries && isRetryableNetworkError(error, extra.signal)) {
        attempt += 1;
        await waitWithSignal(retryDelayMs * 2 ** (attempt - 1), extra.signal);
        continue;
      }
      throw modelRequestError(error, endpoint, extra.signal);
    }

    if (extra.stream) {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (!response.ok && isRetryableHttpStatus(response.status) && attempt < maxRetries) {
        const retryAfterMs = parseRetryAfterMs(response);
        await response.body?.cancel?.().catch(() => {});
        attempt += 1;
        await waitWithSignal(retryAfterMs || retryDelayMs * 2 ** (attempt - 1), extra.signal);
        continue;
      }
      return response;
    }

    try {
      if (!response.ok) {
        let errorText = '';
        try {
          errorText = await response.text();
        } catch (readError) {
          if (timedOut || extra.signal?.aborted) {
            throw readError;
          }
          errorText = '';
        }
        const mentionsReasoningError = /reasoning|effort/i.test(errorText);
        const mentionsJsonFormatError = /response_format|json_object|text\.format/i.test(errorText);
        if (
          hasReasoningEffort
          && !downgradedReasoningEffort
          && shouldDowngradeReasoningEffort(response.status, errorText)
          && (mentionsReasoningError || !hasJsonObjectFormat || downgradedJsonFormat || !mentionsJsonFormatError)
        ) {
          downgradedReasoningEffort = true;
          const { reasoningEffort: _droppedEffort, ...restOptions } = currentOptions || {};
          currentOptions = restOptions;
          continue;
        }
        if (hasJsonObjectFormat && !downgradedJsonFormat && shouldDowngradeJsonObjectFormat(response.status, errorText)) {
          downgradedJsonFormat = true;
          const { responseFormat: _dropped, ...restExtra } = currentExtra;
          currentExtra = restExtra;
          continue;
        }
        if (isRetryableHttpStatus(response.status) && attempt < maxRetries) {
          const retryAfterMs = parseRetryAfterMs(response);
          if (timeoutTimer) clearTimeout(timeoutTimer);
          attempt += 1;
          await waitWithSignal(retryAfterMs || retryDelayMs * 2 ** (attempt - 1), extra.signal);
          continue;
        }
        throw createOpenAiHttpError(response, label, errorText);
      }

      return await readRequestJson(response, label);
    } catch (error) {
      if (extra.signal?.aborted) {
        throw modelRequestError(error, endpoint, extra.signal);
      }
      if (timedOut) {
        const timeoutErr = new Error('Timeout');
        timeoutErr.name = 'TimeoutError';
        throw modelRequestError(timeoutErr, endpoint, extra.signal);
      }
      throw error;
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
    }
  }
}

/** @param {Record<string, any>} options */
async function listOpenAiModels(options) {
  const {
    DEFAULT_JSON_MAX_BYTES,
    DEFAULT_JSON_TIMEOUT_MS,
    fetchJsonLimited,
    resolveLimit,
  } = loadHttpIO();
  const endpoint = modelsEndpoint(options.baseUrl);
  /** @type {Record<string, string>} */
  const headers = {};
  const apiKey = cleanString(options.apiKey);

  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const data = await fetchJsonLimited(endpoint, 'OpenAI-compatible models', {
    headers,
    timeoutMs: resolveLimit(options?.timeoutMs, DEFAULT_JSON_TIMEOUT_MS),
    maxBytes: resolveLimit(options?.maxBytes, DEFAULT_JSON_MAX_BYTES),
    signal: options?.signal,
  });
  const models = (Array.isArray(data?.data) ? data.data : [])
    .map((/** @type {any} */ item) => ({
      id: cleanString(typeof item === 'string' ? item : item?.id),
      ownedBy: cleanString(item?.owned_by || item?.ownedBy) || undefined,
      created: typeof item?.created === 'number' && Number.isFinite(item.created)
        ? item.created
        : undefined,
    }))
    .filter((/** @type {{ id: string }} */ item) => item.id)
    .sort((/** @type {{ id: string }} */ left, /** @type {{ id: string }} */ right) => left.id.localeCompare(right.id));

  return {
    endpoint,
    models,
  };
}

/**
 * @param {string | string[]} texts
 * @param {Record<string, any>} embedding
 * @param {{ signal?: AbortSignal }} [extra]
 */
async function embedTexts(texts, embedding, extra = {}) {
  /** @type {Record<string, any>} */
  const body = {
    model: embedding.model,
    input: Array.isArray(texts)
      ? texts.map((text) => toWellFormedText(text))
      : toWellFormedText(texts),
  };

  if (embedding.dimensions) {
    body.dimensions = embedding.dimensions;
  }

  /** @type {Record<string, string>} */
  const headers = {
    'Content-Type': 'application/json',
  };
  const apiKey = cleanString(embedding?.apiKey);
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const endpoint = embeddingsEndpoint(embedding.baseUrl);
  const serializedBody = JSON.stringify(body);
  const externalSignal = extra?.signal ?? embedding?.signal;
  const timeoutMs = Math.max(5, (embedding.timeoutSeconds ?? 30)) * 1000;
  const maxRetries = Number.isInteger(embedding?.maxRetries) && embedding.maxRetries >= 0
    ? embedding.maxRetries
    : DEFAULT_EMBEDDING_MAX_RETRIES;
  const retryBaseDelayMs = Number.isFinite(embedding?.retryDelayMs) && embedding.retryDelayMs >= 0
    ? Math.trunc(embedding.retryDelayMs)
    : DEFAULT_EMBEDDING_RETRY_BASE_DELAY_MS;
  const retryMaxDelayMs = Number.isFinite(embedding?.maxRetryDelayMs) && embedding.maxRetryDelayMs >= 0
    ? Math.trunc(embedding.maxRetryDelayMs)
    : DEFAULT_EMBEDDING_RETRY_MAX_DELAY_MS;
  const maxRetryAfterMs = Number.isFinite(embedding?.maxRetryAfterMs) && embedding.maxRetryAfterMs >= 0
    ? Math.trunc(embedding.maxRetryAfterMs)
    : MAX_EMBEDDING_RETRY_AFTER_MS;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (externalSignal?.aborted) {
      throw createEmbeddingCancelledError();
    }

    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = externalSignal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([externalSignal, timeoutSignal])
      : (externalSignal ?? timeoutSignal);

    /** @type {Response} */
    let response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: serializedBody,
        signal,
      });
    } catch (error) {
      if (externalSignal?.aborted) {
        throw createEmbeddingCancelledError();
      }
      if (attempt < maxRetries && isRetryableNetworkError(error, externalSignal)) {
        const delayMs = computeEmbeddingRetryDelayMs(attempt, retryBaseDelayMs, retryMaxDelayMs);
        await waitWithSignal(delayMs, externalSignal, createEmbeddingCancelledError);
        continue;
      }
      throw error;
    }

    if (!response.ok && attempt < maxRetries && isRetryableHttpStatus(response.status)) {
      const retryAfterMs = parseRetryAfterMs(response, maxRetryAfterMs);
      const delayMs = retryAfterMs > 0
        ? retryAfterMs
        : computeEmbeddingRetryDelayMs(attempt, retryBaseDelayMs, retryMaxDelayMs);
      await response.text().catch(() => '');
      if (externalSignal?.aborted) {
        throw createEmbeddingCancelledError();
      }
      await waitWithSignal(delayMs, externalSignal, createEmbeddingCancelledError);
      continue;
    }

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      if (externalSignal?.aborted) {
        throw createEmbeddingCancelledError();
      }
      /** @type {Error & { httpStatus?: number; status?: number; retryable?: boolean; retryAfterMs?: number; code?: string }} */
      const httpError = createOpenAiHttpError(response, 'Embedding', errorText, maxRetryAfterMs);
      if (response.status === 429) {
        httpError.code = 'EMBEDDING_RATE_LIMITED';
      }
      throw httpError;
    }

    let data;
    try {
      data = await readRequestJson(response, 'Embedding');
    } catch (error) {
      if (externalSignal?.aborted) {
        throw createEmbeddingCancelledError();
      }
      throw error;
    }
    return (data.data ?? [])
      .sort((/** @type {any} */ left, /** @type {any} */ right) => (left.index ?? 0) - (right.index ?? 0))
      .map((/** @type {any} */ item) => item.embedding);
  }

  return [];
}

module.exports = {
  DEFAULT_EMBEDDING_MAX_RETRIES,
  DEFAULT_EMBEDDING_RETRY_BASE_DELAY_MS,
  DEFAULT_EMBEDDING_RETRY_MAX_DELAY_MS,
  MAX_EMBEDDING_RETRY_AFTER_MS,
  MAX_RETRY_AFTER_MS,
  MAX_STRUCTURED_RETRY_AFTER_MS,
  buildChatRequestBody,
  buildResponsesRequestBody,
  chatEndpoint,
  completionEndpoint,
  computeEmbeddingRetryDelayMs,
  createEmbeddingCancelledError,
  createOpenAiHttpError,
  embedTexts,
  embeddingsEndpoint,
  isOpenAiReasoningModel,
  isRetryableHttpStatus,
  listOpenAiModels,
  messagesToChatCompletionsMessages,
  messagesToResponseInput,
  modelRequestError,
  modelsEndpoint,
  normalizeBaseUrl,
  openAiChat,
  parseRetryAfterMs,
  readRequestJson,
  responsesEndpoint,
  shouldDowngradeJsonObjectFormat,
  shouldDowngradeReasoningEffort,
  toWellFormedText,
};
