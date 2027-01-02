const fs = require('node:fs');
const path = require('node:path');
const { runAdaptiveQaLoop } = require('./qaAgenticLoop.cjs');
const { extractStructureInputsForDocument } = require('./pdfStructureExtractor.cjs');
const { isInsidePaperRagLock, ragIndexDocumentKey } = require('./ragMembership.cjs');
const { canonicalPaperId } = require('../../src/shared/paperIdentity.cjs');
const {
  buildMineruCachePathCandidates,
  getMineruJsonPathCandidates,
} = require('../../src/shared/mineruCachePaths.cjs');
const { resolveRerankSettings } = require('./appSettings.cjs');
const { rerankCandidates, testRerankEndpoint } = require('./rag/rerank.cjs');
const {
  OVERVIEW_PROGRESS_EVENT,
  estimateDocumentOverview,
  exportOverviewToNote,
  generateDocumentOverview,
  getDocumentOverview,
  isDocumentExcluded,
  pauseDocumentOverview,
} = require('./rag/overview.cjs');
const {
  chunkTitlesForTier4Arbitration,
  formatCompactTitleList,
  mergeTier4WindowResults,
  verifyTier4TocEntries,
} = require('../../src/shared/longDocOutline.cjs');
const { parseStrictJsonObject } = require('./prompts/jsonHelpers.cjs');
const { stripUnclosedThinkTags } = require('../../src/shared/blockReparseSanitizer.cjs');
const { normalizeOverviewConcurrency } = require('../../src/shared/appSettingsContract.cjs');
const {
  translateBlocksMicrosoftFree,
  translateTextMicrosoftFree,
} = require('./microsoftTranslate.cjs');
const crypto = require('node:crypto');
const {
  QA_STREAM_EVENT,
  cleanString,
  completionEndpoint,
  embedTexts,
  embeddingsEndpoint,
  listOpenAiModels,
  openAiChat,
  pickChatText,
  pickToolCalls,
  readOpenAiStreamResponse,
} = require('./utils.cjs');
const {
  PROMPT_REGISTRY,
  SUMMARY_PROMPT_VERSION,
  buildAcademicTranslationPrompt,
  buildBatchTranslationPrompt,
  buildBlockReparseSystemPrompt,
  buildBlockReparseUserContent,
  buildHtmlVisualQaPrompt,
  buildMarkdownQaPrompt,
  buildMetadataExtractionPrompt,
  buildNoteDistillMapPrompt,
  buildNoteDistillPrompt,
  buildNoteDistillReducePrompt,
  buildPaperSummaryPrompt,
  buildQaMessages,
  buildQueryRewriteSystemPrompt,
  buildTitleTranslationPrompt,
  chunkDistillInput,
  estimateTextTokens,
  normalizeExtractedMetadata,
  notePolishText,
  parseAndNormalizeSummaryResponse,
  parseJsonObjectTolerant,
  parseNoteDistillResponse,
  parseTranslationBatchOutput,
  resolveDistillTokenBudget,
  sanitizeAiReparsedOutput,
  trimSummaryDocumentForContextWindow,
  trimTextToTokenBudget,
} = require('./prompts/index.cjs');

const TEST_MODEL_TIMEOUT_MS = 20_000;
const QA_STREAM_TIMEOUT_MS = 90_000;
const MAX_AGENT_TURN_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_METADATA_EXCERPT_CHARS = 6_000;
const TRANSLATION_REQUEST_TIMEOUT_MS = 120_000;
const TRANSLATION_MAX_ATTEMPTS = 3;
const TRANSLATION_MAX_BLOCKS_PER_REQUEST = 20;
const TRANSLATION_MAX_CHARS_PER_REQUEST = 8_000;
const NOTE_DISTILL_REQUEST_TIMEOUT_MS = 120_000;
const NOTE_DISTILL_MAP_CONCURRENCY = 2;
const NOTE_DISTILL_MAX_REDUCE_ROUNDS = 3;
const activeQaControllers = new Map();
const activeDistillControllers = new Map();
const activeTranslationControllers = new Map();
/**
 * Per-sender registry of active block-reparse AbortControllers so concurrent
 * visual reparse calls share a single `destroyed` listener per senderId.
 * @type {Map<number, {
 *   sender: any;
 *   controllers: Map<string, AbortController>;
 *   onDestroyed: () => void;
 * }>}
 */
const activeReparseSenders = new Map();
const activeEmbeddingControllers = new Map();
const translationRateLimitState = new Map();

/** @param {string} requestId @param {any} event */
function embeddingControllerKey(requestId, event) {
  const senderId = event?.sender?.id ?? 0;
  return `${senderId}:${requestId}`;
}

/** @returns {Error & { code: string }} */
function createEmbeddingCancelledError() {
  /** @type {Error & { code: string }} */
  const cancelled = /** @type {any} */ (new Error('EMBEDDING_CANCELLED: Embedding request was cancelled.'));
  cancelled.name = 'AbortError';
  cancelled.code = 'EMBEDDING_CANCELLED';
  return cancelled;
}

/** @param {any} error */
function isEmbeddingCancelError(error) {
  return error?.code === 'EMBEDDING_CANCELLED'
    || (error?.name === 'AbortError' && /EMBEDDING_CANCELLED/.test(String(error?.message ?? '')));
}

/**
 * Attach an AbortController (keyed by `${senderId}:${requestId}` when `requestId`
 * is provided) plus sender-destroy cancellation to an in-flight embedding call.
 *
 * @template T
 * @param {{
 *   requestId?: string;
 *   embedding?: Record<string, any>;
 *   event?: any;
 *   run: (embeddingWithSignal: Record<string, any>) => Promise<T>;
 * }} params
 * @returns {Promise<T>}
 */
async function runCancellableEmbedding({ requestId, embedding, event, run }) {
  const resolvedRequestId = cleanString(requestId);
  const controller = new AbortController();
  const controllerKey = resolvedRequestId ? embeddingControllerKey(resolvedRequestId, event) : '';
  const sender = event?.sender;
  const onSenderDestroyed = () => controller.abort();

  if (typeof sender?.isDestroyed === 'function' && sender.isDestroyed()) {
    controller.abort();
  } else if (typeof sender?.once === 'function') {
    sender.once('destroyed', onSenderDestroyed);
  }

  if (controllerKey) {
    activeEmbeddingControllers.get(controllerKey)?.abort();
    activeEmbeddingControllers.set(controllerKey, controller);
  }

  const baseEmbedding = embedding && typeof embedding === 'object' ? embedding : {};
  const signal = baseEmbedding.signal && typeof AbortSignal.any === 'function'
    ? AbortSignal.any([controller.signal, baseEmbedding.signal])
    : controller.signal;

  try {
    if (signal.aborted) {
      throw createEmbeddingCancelledError();
    }
    return await run({ ...baseEmbedding, signal });
  } catch (error) {
    if (controller.signal.aborted || isEmbeddingCancelError(error)) {
      throw createEmbeddingCancelledError();
    }
    throw error;
  } finally {
    if (typeof sender?.removeListener === 'function') {
      sender.removeListener('destroyed', onSenderDestroyed);
    } else if (typeof sender?.off === 'function') {
      sender.off('destroyed', onSenderDestroyed);
    }
    if (controllerKey && activeEmbeddingControllers.get(controllerKey) === controller) {
      activeEmbeddingControllers.delete(controllerKey);
    }
  }
}

function createBlockReparseCancelledError() {
  /** @type {Error & { code?: string }} */
  const cancelled = new Error('BLOCK_REPARSE_CANCELLED: Block reparse request was cancelled.');
  cancelled.name = 'AbortError';
  cancelled.code = 'BLOCK_REPARSE_CANCELLED';
  return cancelled;
}

/** @param {any} error */
function isBlockReparseCancelError(error) {
  return error?.code === 'BLOCK_REPARSE_CANCELLED'
    || (error?.name === 'AbortError' && /BLOCK_REPARSE_CANCELLED|AGENT_MODEL_ABORTED/.test(String(error?.message ?? '')));
}

/** @param {any} event */
function getReparseSenderId(event) {
  return event?.sender?.id ?? 0;
}

/**
 * @param {any} sender
 * @param {() => void} listener
 */
function detachSenderDestroyedListener(sender, listener) {
  if (typeof sender?.removeListener === 'function') {
    sender.removeListener('destroyed', listener);
  } else if (typeof sender?.off === 'function') {
    sender.off('destroyed', listener);
  }
}

/**
 * Register a block-reparse AbortController under a shared per-sender `destroyed` listener.
 * @param {string} requestId
 * @param {AbortController} controller
 * @param {any} event
 */
function registerReparseController(requestId, controller, event) {
  const senderId = getReparseSenderId(event);
  const sender = event?.sender;
  if (typeof sender?.isDestroyed === 'function' && sender.isDestroyed()) {
    controller.abort();
    return senderId;
  }

  let entry = activeReparseSenders.get(senderId);
  if (!entry) {
    /** @type {Map<string, AbortController>} */
    const controllers = new Map();
    const onDestroyed = () => {
      const current = activeReparseSenders.get(senderId);
      if (!current) return;
      activeReparseSenders.delete(senderId);
      for (const ctrl of current.controllers.values()) {
        ctrl.abort();
      }
      current.controllers.clear();
    };
    entry = { sender, controllers, onDestroyed };
    activeReparseSenders.set(senderId, entry);
    if (typeof sender?.once === 'function') {
      sender.once('destroyed', onDestroyed);
    }
  } else if (sender && entry.sender !== sender) {
    detachSenderDestroyedListener(entry.sender, entry.onDestroyed);
    entry.sender = sender;
    if (typeof sender.once === 'function') {
      sender.once('destroyed', entry.onDestroyed);
    }
  }

  entry.controllers.set(requestId, controller);
  return senderId;
}

/**
 * Unregister a block-reparse AbortController and detach the shared listener once idle.
 * @param {number} senderId
 * @param {string} requestId
 * @param {AbortController} controller
 */
function unregisterReparseController(senderId, requestId, controller) {
  const entry = activeReparseSenders.get(senderId);
  if (!entry) return;
  if (entry.controllers.get(requestId) === controller) {
    entry.controllers.delete(requestId);
  }
  if (entry.controllers.size === 0) {
    activeReparseSenders.delete(senderId);
    detachSenderDestroyedListener(entry.sender, entry.onDestroyed);
  }
}

/**
 * Preserve structured HTTP transport metadata across both direct calls and Electron IPC.
 * @param {any} error
 */
function decorateReparseTransportError(error) {
  if (!error || typeof error !== 'object') {
    return error;
  }
  const rawStatus = error.httpStatus ?? error.status;
  const httpStatus = Number.isInteger(rawStatus) && rawStatus > 0 ? rawStatus : undefined;
  const retryable = typeof error.retryable === 'boolean'
    ? error.retryable
    : (httpStatus === 429 || httpStatus === 500 || httpStatus === 502 || httpStatus === 503 || httpStatus === 504 || error.name === 'TimeoutError'
      ? true
      : undefined);
  const retryAfterMs = Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0
    ? Math.trunc(error.retryAfterMs)
    : undefined;

  if (httpStatus === undefined && retryable === undefined && retryAfterMs === undefined) {
    return error;
  }

  /** @type {Record<string, any>} */
  const meta = {};
  if (httpStatus !== undefined) meta.httpStatus = httpStatus;
  if (retryable !== undefined) meta.retryable = retryable;
  if (retryAfterMs !== undefined) meta.retryAfterMs = retryAfterMs;

  const baseMessage = typeof error.message === 'string' ? error.message : String(error);
  const message = baseMessage.includes('[PQ_HTTP_META:')
    ? baseMessage
    : `${baseMessage} [PQ_HTTP_META:${JSON.stringify(meta)}]`;

  /** @type {Error & { httpStatus?: number; status?: number; retryable?: boolean; retryAfterMs?: number; code?: string }} */
  const decorated = new Error(message);
  if (typeof error.name === 'string' && error.name) {
    decorated.name = error.name;
  }
  if (typeof error.code === 'string' && error.code) {
    decorated.code = error.code;
  }
  if (httpStatus !== undefined) {
    decorated.httpStatus = httpStatus;
    decorated.status = httpStatus;
  }
  if (retryable !== undefined) {
    decorated.retryable = retryable;
  }
  if (retryAfterMs !== undefined) {
    decorated.retryAfterMs = retryAfterMs;
  }
  return decorated;
}

/** @param {unknown} value */
function normalizeReparseReasoningEffort(value) {
  const raw = cleanString(value).toLowerCase();
  if (raw === 'minimal' || raw === 'low' || raw === 'medium' || raw === 'high') {
    return raw;
  }
  return undefined;
}

function createDistillCancelledError() {
  /** @type {Error & { code?: string }} */
  const cancelled = new Error('NOTE_DISTILL_CANCELLED: Distillation request was cancelled.');
  cancelled.name = 'AbortError';
  cancelled.code = 'NOTE_DISTILL_CANCELLED';
  return cancelled;
}

function isDistillCancelError(error) {
  return error?.code === 'NOTE_DISTILL_CANCELLED';
}

function trimDigestToTokenBudget(digest, maxTokens) {
  if (maxTokens <= 0) return '';
  if (estimateTextTokens(digest) <= maxTokens) return digest;
  if (maxTokens < 120) {
    return trimTextToTokenBudget(digest, maxTokens);
  }
  const marker = '\n...\n';
  const markerTokens = estimateTextTokens(marker);
  const usable = Math.max(16, maxTokens - markerTokens);
  const headBudget = Math.floor(usable * 0.6);
  const tailBudget = Math.max(8, usable - headBudget);
  const head = trimTextToTokenBudget(digest, headBudget);
  const remainder = digest.slice(head.length);
  if (!remainder.trim()) return head;
  let low = 0;
  let high = remainder.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (estimateTextTokens(remainder.slice(mid)) <= tailBudget) {
      high = mid;
    } else {
      low = mid + 1;
    }
  }
  const tail = remainder.slice(low).trimStart();
  const combined = tail ? `${head}${marker}${tail}` : head;
  return estimateTextTokens(combined) <= maxTokens
    ? combined
    : trimTextToTokenBudget(digest, maxTokens);
}

function distillControllerKey(requestId, event) {
  const senderId = event?.sender?.id ?? 0;
  return `${senderId}:${requestId}`;
}

function delay(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(createTranslationCancelledError());
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createTranslationCancelledError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isTranslationCancelError(error) {
  return error?.code === 'TRANSLATION_CANCELLED' || error?.name === 'AbortError';
}

function createTranslationCancelledError() {
  /** @type {Error & { code?: string }} */
  const cancelled = new Error('TRANSLATION_CANCELLED: Translation request was cancelled.');
  cancelled.name = 'AbortError';
  cancelled.code = 'TRANSLATION_CANCELLED';
  return cancelled;
}

/**
 * 给单次模型请求加 deadline。用独立的 AbortController 合并用户取消信号，
 * 这样「用户取消」与「请求超时」在错误分类上不会混淆。
 */
async function chatWithTranslationDeadline({
  options,
  messages,
  extra,
  signal,
  timeoutMs,
}) {
  const timeoutController = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    timeoutController.abort();
  }, timeoutMs);
  const mergedSignal = typeof AbortSignal.any === 'function'
    ? AbortSignal.any([signal, timeoutController.signal])
    : timeoutController.signal;

  try {
    return await openAiChat(options, messages, { maxRetries: 0, ...extra, signal: mergedSignal });
  } catch (error) {
    if (timedOut) {
      const timeoutError = new Error('AGENT_MODEL_TIMEOUT: Translation request timed out.');
      timeoutError.name = 'TimeoutError';
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function isRetryableTranslationError(error) {
  const message = String(error?.message ?? error ?? '');
  if (/HTTP (429|5\d\d)\b/.test(message)) return true;
  if (/AGENT_MODEL_TIMEOUT|AGENT_MODEL_NETWORK_ERROR|TimeoutError|ETIMEDOUT|ECONNRESET|EAI_AGAIN/.test(message)) {
    return true;
  }
  return false;
}

function createCodedAiError(code, message) {
  /** @type {Error & { code?: string }} */
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  return error;
}

function isChatOutputTruncated(data) {
  return (
    data?.choices?.[0]?.finish_reason === 'length'
    || (
      data?.status === 'incomplete'
      && data?.incomplete_details?.reason === 'max_output_tokens'
    )
  );
}

function parseNoteDistillResponseWithTruncation(data) {
  try {
    return parseNoteDistillResponse(pickChatText(data));
  } catch (error) {
    if (isChatOutputTruncated(data)) {
      throw createCodedAiError(
        'NOTE_DISTILL_OUTPUT_TRUNCATED',
        '模型输出达到长度上限，提炼结果 JSON 未完整返回。',
      );
    }
    throw error;
  }
}

/** @param {any[]} items @param {number} concurrency @param {(item: any, index: number, signal: AbortSignal) => Promise<any>} worker @param {{ signal?: AbortSignal }} [options] */
async function mapWithConcurrency(items, concurrency, worker, { signal } = {}) {
  if (!items.length) return [];
  const batchController = new AbortController();
  const onOuterAbort = () => batchController.abort();
  if (signal) {
    if (signal.aborted) {
      batchController.abort();
      throw createDistillCancelledError();
    }
    signal.addEventListener('abort', onOuterAbort, { once: true });
  }

  const results = new Array(items.length);
  let cursor = 0;
  let firstError = null;
  const workerCount = Math.max(1, Math.min(Math.floor(concurrency), items.length));

  try {
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (true) {
        if (batchController.signal.aborted || firstError) return;
        const index = cursor;
        cursor += 1;
        if (index >= items.length) return;
        try {
          results[index] = await worker(items[index], index, batchController.signal);
        } catch (error) {
          if (!firstError) {
            firstError = error;
          }
          batchController.abort();
          return;
        }
      }
    }));

    if (firstError) {
      throw firstError;
    }
    if (signal?.aborted) {
      throw createDistillCancelledError();
    }
    return results;
  } finally {
    signal?.removeEventListener('abort', onOuterAbort);
  }
}

/**
 * 每分钟请求数限流。批量翻译把 N 个块压成 1 次请求后，这个设置才真正有意义；
 * 同一端点+模型共享一个时间槽，跨批次的请求按最小间隔排队，并支持 AbortSignal 立即中止等待。
 */
async function waitForTranslationRateLimit(key, requestsPerMinute, signal) {
  if (signal?.aborted) {
    throw createTranslationCancelledError();
  }
  const rpm = Number(requestsPerMinute);
  if (!Number.isFinite(rpm) || rpm <= 0) return;

  const interval = Math.ceil(60_000 / rpm);
  const now = Date.now();
  const previous = translationRateLimitState.get(key) ?? 0;
  const scheduled = Math.max(now, previous + interval);
  translationRateLimitState.set(key, scheduled);

  const wait = scheduled - now;
  if (wait > 0) {
    try {
      await delay(wait, signal);
    } catch (error) {
      if (translationRateLimitState.get(key) === scheduled) {
        if (previous > 0) translationRateLimitState.set(key, previous);
        else translationRateLimitState.delete(key);
      }
      throw error;
    }
  }
}

function resetTranslationRateLimitState() {
  translationRateLimitState.clear();
}

/** 再按块数与字符数细分。渲染层已按 batchSize 分过一次，这里是后端的硬上限。 */
function chunkTranslationBlocks(blocks) {
  const chunks = [];
  let current = [];
  let currentChars = 0;

  for (const block of blocks) {
    const textLength = String(block.text ?? '').length;
    const wouldExceedBlocks = current.length >= TRANSLATION_MAX_BLOCKS_PER_REQUEST;
    const wouldExceedChars =
      current.length > 0 && currentChars + textLength > TRANSLATION_MAX_CHARS_PER_REQUEST;

    if (wouldExceedBlocks || wouldExceedChars) {
      chunks.push(current);
      current = [];
      currentChars = 0;
    }

    current.push(block);
    currentChars += textLength;
  }

  if (current.length > 0) chunks.push(current);
  return chunks;
}

function stripThinkBlocks(text) {
  const source = String(text ?? '').trim();
  const result = stripUnclosedThinkTags(source);
  const unclosed = source.replace(/<(think|thought|scratchpad)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  const openThinkMatch = unclosed.match(/<(?:think|thought|scratchpad)\b[^>]*>/i);
  if (result || !openThinkMatch || openThinkMatch.index === undefined) return result;

  const beforeThink = unclosed.slice(0, openThinkMatch.index).trim();
  const afterThink = unclosed.slice(openThinkMatch.index + openThinkMatch[0].length).trim();
  const finalMarker = findLastFinalTranslationMarker(afterThink);

  if (finalMarker) {
    return [beforeThink, afterThink.slice(finalMarker.index + finalMarker.text.length).trim()]
      .filter(Boolean)
      .join('\n\n')
      .trim();
  }

  const roleMarker = findLastRoleMarker(afterThink);
  if (roleMarker) {
    return [beforeThink, afterThink.slice(roleMarker.index + roleMarker.text.length).trim()]
      .filter(Boolean)
      .join('\n\n')
      .trim();
  }

  const lines = afterThink
    .split(/\r?\n/)
    .map((item) => item.trim())
    .filter(Boolean);
  const lastLine = lines.at(-1) ?? '';

  return beforeThink || lastLine;
}

function findLastFinalTranslationMarker(text) {
  const markerPattern = /(?:^|[\r\n])[ \t]*(?:最终译文|最终翻译|翻译结果|final translation)\s*[:：]\s*/gi;
  let match;
  let lastMatch = null;

  while ((match = markerPattern.exec(text)) !== null) {
    lastMatch = {
      index: match.index,
      text: match[0],
    };
  }

  return lastMatch;
}

function findLastRoleMarker(text) {
  const markerPattern = /(?:^|[\r\n])\s*(用户|user|助手|assistant|模型|model)\s*[:：]\s*/gi;
  let match;
  let lastMatch = null;

  while ((match = markerPattern.exec(text)) !== null) {
    lastMatch = {
      index: match.index,
      text: match[0],
    };
  }

  return lastMatch;
}

function hasTranslationThinkOrMetaPrefix(text) {
  const source = String(text ?? '');
  const unclosed = source.replace(/<(think|thought|scratchpad)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  if (/<(?:think|thought|scratchpad)\b[^>]*>/i.test(unclosed)) {
    return true;
  }
  return /^\s*(?:(?:thinking|reasoning|thought|analysis|思考过程|思考|推理过程)\s*[:：]|(?:let'?s|i need to|i should|we need to|first,?\s+let'?s)\s+)/i.test(
    source,
  );
}

function stripTranslationPrefixes(text, allowMetaPrefixes = false) {
  let result = String(text ?? '').trim();

  for (let index = 0; index < 8; index += 1) {
    let next = result
      .replace(/^\s*[-*#>\s]*(助手|assistant)\s*[:：]\s*/i, '')
      .replace(/^\s*[-*#>\s]*(最终译文|最终翻译|翻译结果|final translation)\s*[:：]\s*/i, '')
      .replace(/^\s*(助手|assistant)\s*[\r\n]+\s*/i, '')
      .trim();

    // "Model:"、"模型："、"User:"、"Translation:"、"Result:" 等词可能就是论文本身的正文/标题首词，
    // 仅在已检测到思考块或对话元前缀时剥离，避免误删正常译文开头的语义主词。
    if (allowMetaPrefixes) {
      next = next
        .replace(/^\s*[-*#>\s]*(用户|user|模型|model|译文|translation|最终结果|result)\s*[:：]\s*/i, '')
        .replace(/^\s*(用户|user)\s*[\r\n]+\s*/i, '')
        .trim();
    }

    if (next === result) {
      break;
    }

    result = next;
  }

  return result;
}

function cleanTranslationText(text) {
  const raw = String(text ?? '');
  const hasThinkOrPrefix = hasTranslationThinkOrMetaPrefix(raw);
  let result = stripThinkBlocks(raw);

  if (hasThinkOrPrefix) {
    const finalMarker = findLastFinalTranslationMarker(result);
    if (finalMarker && finalMarker.index > 0) {
      result = result.slice(finalMarker.index + finalMarker.text.length);
    }
  }

  result = result.replace(/<\/?(?:think|thought|scratchpad)\b[^>]*>/gi, '').trim();
  return stripTranslationPrefixes(result, hasThinkOrPrefix || /<(?:think|thought|scratchpad)\b/i.test(raw));
}

const METADATA_EXTRACTION_TIMEOUT_MS = 60_000;

function documentContext(options) {
  return options.documentText || (options.blocks ?? []).map((block) => block.text).join('\n\n');
}

const qaMessages = buildQaMessages;
const {
  groupSynthesisSourcesByPaper,
  groupSynthesisSourcesByNode,
  shouldUseSynthesisMapReduce,
  buildSynthesisMapPrompt,
  buildSingleDocSynthesisMapPrompt,
  parseAndValidateSynthesisMapOutput,
  parseAndValidateSingleDocMapOutput,
  buildSynthesisReducePrompt,
  verifyAndBackfillSynthesisReduce,
} = require('../../src/shared/qaSynthesisMapReduce.cjs');

/**
 * Run provenance-preserving synthesis Map-Reduce for either multi-paper comparison
 * (`groupingMode === 'paper'`) or single long-document chapter-grouped synthesis
 * (`groupingMode === 'node'`), emitting per-chapter progress events for long documents.
 *
 * @param {Record<string, any>} options
 * @param {AbortSignal | undefined} signal
 * @param {(payload: Record<string, any>) => void} streamEvent
 */
async function runSynthesisMapReduce(options, signal, streamEvent) {
  const sources = Array.isArray(options.synthesisSources) ? options.synthesisSources : [];
  if (sources.length === 0) return null;

  const paperIds = new Set(sources.map((source) => String(source?.paperId ?? '').trim()).filter(Boolean));
  const explicitScope = cleanString(
    options.qaScopeMode ?? options.scopeMode ?? options.adaptiveRetrieval?.scopeMode,
  ).toLowerCase();
  const effectiveScope = explicitScope || (paperIds.size >= 2 ? 'selected' : 'current');
  const decision = shouldUseSynthesisMapReduce({
    scopeMode: effectiveScope,
    paperIds: [...paperIds],
    isLongDocument: Boolean(options.isLongDocument || options.longDocument?.isLongDocument),
    pageCount: options.pageCount ?? options.longDocument?.pageCount,
    totalChunkCount: options.totalChunkCount ?? options.longDocument?.totalChunkCount,
    sources,
    command: options.researchSkillId ?? options.command,
  });

  if (!decision.enabled || decision.groupingMode === 'none') return null;

  if (decision.groupingMode === 'node') {
    const grouped = groupSynthesisSourcesByNode(sources, {
      tokenBudget: options.synthesisTokenBudget,
      paperId: cleanString(options.paperId) || [...paperIds][0] || 'current-document',
      paperTitle: cleanString(options.title || options.paperTitle),
    });
    if (grouped.groups.length === 0 || (grouped.groups.length < 2 && grouped.batches.length < 2)) {
      return null;
    }

    const totalChapters = grouped.groups.length;
    const chapterIndexByGroupId = new Map(
      grouped.groups.map((group, idx) => [group.groupId, idx + 1]),
    );
    /** @type {Map<string, { groupId: string; nodeId: string; chapterTitle: string; pageStart: number | null; pageEnd: number | null; paperId: string; paperTitle: string; claims: Array<{ dimension: string; statement: string; sourceIds: string[]; condition?: string; limit?: string }> }>} */
    const mergedRecordsByGroupId = new Map();

    for (const batch of grouped.batches) {
      if (signal?.aborted) throw Object.assign(new Error('QA request aborted'), { name: 'AbortError' });

      for (const group of batch.groups) {
        streamEvent({
          kind: 'synthesis_chapter_progress',
          type: 'synthesis_chapter_progress',
          chapterIndex: chapterIndexByGroupId.get(group.groupId) ?? 1,
          totalChapters,
          nodeId: group.nodeId,
          chapterTitle: group.chapterTitle,
          status: 'running',
          claimCount: 0,
        });
      }

      const allowedByGroup = Object.fromEntries(batch.groups.map((group) => [
        group.groupId,
        group.sources.map((source) => source.sourceId),
      ]));

      let response;
      try {
        response = await openAiChat(options, [
          {
            role: 'system',
            content: buildSingleDocSynthesisMapPrompt({
              question: options.question,
              responseLanguage: options.responseLanguage,
              paperTitle: options.title || options.paperTitle,
            }),
          },
          { role: 'user', content: JSON.stringify(batch.groups) },
        ], {
          responseFormat: { type: 'json_object' },
          signal,
          timeoutMs: options.timeoutMs ?? QA_STREAM_TIMEOUT_MS,
          maxRetries: 0,
        });
      } catch (error) {
        if (!signal?.aborted) {
          for (const group of batch.groups) {
            streamEvent({
              kind: 'synthesis_chapter_progress',
              type: 'synthesis_chapter_progress',
              chapterIndex: chapterIndexByGroupId.get(group.groupId) ?? 1,
              totalChapters,
              nodeId: group.nodeId,
              chapterTitle: group.chapterTitle,
              status: 'failed',
              claimCount: 0,
            });
          }
        }
        throw error;
      }

      const parsed = parseAndValidateSingleDocMapOutput(pickChatText(response), allowedByGroup);
      const parsedByGroupId = new Map();
      for (const record of parsed.groups) {
        parsedByGroupId.set(record.groupId, record);
      }

      for (const group of batch.groups) {
        const record = parsedByGroupId.get(group.groupId);
        if (record && record.claims.length > 0) {
          const existing = mergedRecordsByGroupId.get(group.groupId);
          if (existing) {
            existing.claims.push(...record.claims);
          } else {
            mergedRecordsByGroupId.set(group.groupId, {
              ...record,
              chapterTitle: record.chapterTitle || group.chapterTitle,
              pageStart: record.pageStart ?? group.pageStart,
              pageEnd: record.pageEnd ?? group.pageEnd,
              paperId: record.paperId || group.paperId,
              paperTitle: record.paperTitle || group.paperTitle,
              claims: [...record.claims],
            });
          }
        }
        streamEvent({
          kind: 'synthesis_chapter_progress',
          type: 'synthesis_chapter_progress',
          chapterIndex: chapterIndexByGroupId.get(group.groupId) ?? 1,
          totalChapters,
          nodeId: group.nodeId,
          chapterTitle: group.chapterTitle,
          status: 'done',
          claimCount: record?.claims?.length ?? 0,
        });
      }
    }

    if (signal?.aborted) throw Object.assign(new Error('QA request aborted'), { name: 'AbortError' });
    const mapRecords = [...mergedRecordsByGroupId.values()];
    if (mapRecords.length === 0) return null;

    const sourceRegistry = [];
    const seenRegistryKeys = new Set();
    for (const record of mapRecords) {
      for (const claim of Array.isArray(record?.claims) ? record.claims : []) {
        for (const sourceId of Array.isArray(claim?.sourceIds) ? claim.sourceIds : []) {
          const key = `${record.groupId}/${sourceId}`;
          if (seenRegistryKeys.has(key)) continue;
          seenRegistryKeys.add(key);
          sourceRegistry.push({
            groupId: record.groupId,
            nodeId: record.nodeId,
            chapterTitle: record.chapterTitle,
            pageStart: record.pageStart,
            pageEnd: record.pageEnd,
            paperId: record.paperId,
            paperTitle: record.paperTitle,
            sourceId,
          });
        }
      }
    }

    const reduceResponse = await openAiChat(options, [
      {
        role: 'system',
        content: buildSynthesisReducePrompt({
          question: options.question,
          mapRecords,
          responseLanguage: options.responseLanguage,
          groupingMode: 'node',
        }),
      },
      { role: 'user', content: JSON.stringify({ groups: mapRecords, sourceRegistry }) },
    ], { signal, timeoutMs: options.timeoutMs ?? QA_STREAM_TIMEOUT_MS, maxRetries: 0 });

    const checked = verifyAndBackfillSynthesisReduce(pickChatText(reduceResponse), mapRecords);
    const finalCitations = sources.map((source) => {
      if (!source || typeof source !== 'object' || !Object.prototype.hasOwnProperty.call(source, 'text')) {
        return source;
      }
      const { text: _synthesisText, ...citation } = source;
      return citation;
    });
    const retrievalTrace = {
      mode: 'adaptive',
      groupingMode: 'node',
      chapterCount: grouped.groups.length,
      roundsUsed: grouped.batches.length + 1,
      maxRounds: grouped.batches.length + 1,
      toolCallCount: 0,
      totalEvidenceCount: grouped.groups.reduce((sum, group) => sum + group.sources.length, 0),
      totalDurationMs: 0,
      stopReason: 'synthesis-map-reduce',
      steps: [],
      roundNotes: [],
      provenanceSummary: checked.provenanceSummary,
    };
    streamEvent({ kind: 'citations_snapshot', citations: finalCitations });
    streamEvent({ kind: 'delta', text: checked.augmentedText });
    streamEvent({ kind: 'done', finalCitations, retrievalTrace, provenanceSummary: checked.provenanceSummary });
    return { answer: checked.augmentedText, finalCitations, retrievalTrace, provenanceSummary: checked.provenanceSummary };
  }

  // Multi-paper Map-Reduce (existing behavior preserved verbatim).
  if (paperIds.size < 2) return null;
  const grouped = groupSynthesisSourcesByPaper(sources, {
    tokenBudget: options.synthesisTokenBudget,
  });
  if (grouped.groups.length < 2 || grouped.batches.length === 0) return null;
  const mapRecords = [];
  for (const batch of grouped.batches) {
    if (signal?.aborted) throw Object.assign(new Error('QA request aborted'), { name: 'AbortError' });
    const allowedByPaper = Object.fromEntries(batch.papers.map((paper) => [
      paper.paperId,
      paper.sources.map((source) => source.sourceId),
    ]));
    const response = await openAiChat(options, [
      { role: 'system', content: buildSynthesisMapPrompt({ question: options.question, responseLanguage: options.responseLanguage }) },
      { role: 'user', content: JSON.stringify(batch.papers) },
    ], { responseFormat: { type: 'json_object' }, signal, timeoutMs: options.timeoutMs ?? QA_STREAM_TIMEOUT_MS, maxRetries: 0 });
    const parsed = parseAndValidateSynthesisMapOutput(pickChatText(response), allowedByPaper);
    mapRecords.push(...parsed.papers);
  }
  if (signal?.aborted) throw Object.assign(new Error('QA request aborted'), { name: 'AbortError' });
  if (mapRecords.length === 0) return null;
  const sourceRegistry = [];
  const seenRegistryKeys = new Set();
  for (const paper of mapRecords) {
    for (const claim of Array.isArray(paper?.claims) ? paper.claims : []) {
      for (const sourceId of Array.isArray(claim?.sourceIds) ? claim.sourceIds : []) {
        const key = `${paper.paperId}/${sourceId}`;
        if (seenRegistryKeys.has(key)) continue;
        seenRegistryKeys.add(key);
        sourceRegistry.push({
          paperId: paper.paperId,
          paperTitle: paper.paperTitle,
          sourceId,
        });
      }
    }
  }
  const reduceResponse = await openAiChat(options, [
    { role: 'system', content: buildSynthesisReducePrompt({ question: options.question, mapRecords, responseLanguage: options.responseLanguage }) },
    { role: 'user', content: JSON.stringify({ papers: mapRecords, sourceRegistry }) },
  ], { signal, timeoutMs: options.timeoutMs ?? QA_STREAM_TIMEOUT_MS, maxRetries: 0 });
  const checked = verifyAndBackfillSynthesisReduce(pickChatText(reduceResponse), mapRecords);
  const finalCitations = sources.map((source) => {
    if (!source || typeof source !== 'object' || !Object.prototype.hasOwnProperty.call(source, 'text')) {
      return source;
    }
    const { text: _synthesisText, ...citation } = source;
    return citation;
  });
  const retrievalTrace = {
    mode: 'adaptive',
    roundsUsed: grouped.batches.length + 1,
    maxRounds: grouped.batches.length + 1,
    toolCallCount: 0,
    totalEvidenceCount: grouped.groups.reduce((sum, group) => sum + group.sources.length, 0),
    totalDurationMs: 0,
    stopReason: 'synthesis-map-reduce',
    steps: [],
    roundNotes: [],
    provenanceSummary: checked.provenanceSummary,
  };
  streamEvent({ kind: 'citations_snapshot', citations: finalCitations });
  streamEvent({ kind: 'delta', text: checked.augmentedText });
  streamEvent({ kind: 'done', finalCitations, retrievalTrace, provenanceSummary: checked.provenanceSummary });
  return { answer: checked.augmentedText, finalCitations, retrievalTrace, provenanceSummary: checked.provenanceSummary };
}

function createAiCommands(context) {
  const { appSettings, noteStore, ragStore, store } = context;

  function resolveLlmFallbackConfig(rawConfig) {
    if (!rawConfig || typeof rawConfig !== 'object') return null;
    const presetId = cleanString(rawConfig.presetId);
    let preset = null;
    if (presetId && appSettings && typeof appSettings.getSecrets === 'function') {
      try {
        const presets = appSettings.getSecrets()?.qaModelPresets;
        if (Array.isArray(presets)) {
          preset = presets.find((item) => item && item.id === presetId) ?? null;
        }
      } catch {}
    }
    const baseUrl = cleanString(rawConfig.baseUrl) || cleanString(preset?.baseUrl);
    const model = cleanString(rawConfig.model) || cleanString(preset?.model);
    const apiKey = cleanString(rawConfig.apiKey) || cleanString(preset?.apiKey);
    const apiMode = cleanString(rawConfig.apiMode) || cleanString(preset?.apiMode) || undefined;
    if (!baseUrl && !model) return null;
    return {
      ...rawConfig,
      baseUrl,
      model,
      apiKey,
      ...(apiMode ? { apiMode } : {}),
    };
  }

  function excludedRagKeys() {
    const ids = typeof store?.listRagDisabledPaperIds === 'function'
      ? store.listRagDisabledPaperIds()
      : [];
    return new Set((Array.isArray(ids) ? ids : []).flatMap((id) => [id, `native-library:${id}`]));
  }

  function resolvePrimaryPdfPathForPaper(paper) {
    if (!paper || typeof paper !== 'object') return null;
    const attachments = Array.isArray(paper.attachments) ? paper.attachments : [];
    const pdfs = attachments.filter(
      (att) => att && (!att.kind || att.kind === 'pdf' || String(att.kind).trim() === ''),
    );
    if (paper.sourceStatus === 'ambiguous' || pdfs.length > 1) return null;
    const primaryId = cleanString(paper.primaryAttachmentId);
    const primary = (primaryId ? pdfs.find((att) => att.id === primaryId) : null)
      || (pdfs.length === 1 ? pdfs[0] : null);
    if (!primary) return null;

    const storageDir = cleanString(store?.loadSettings?.()?.storageDir);
    const candidates = [];
    if (cleanString(primary.storedPath)) candidates.push(cleanString(primary.storedPath));
    if (storageDir && cleanString(primary.relativePath)) {
      candidates.push(path.join(storageDir, cleanString(primary.relativePath)));
    }
    for (const candidate of candidates) {
      try {
        const stat = fs.statSync(candidate);
        if (stat.isFile() && stat.size > 0) return candidate;
      } catch {
        // try next candidate
      }
    }
    return null;
  }

  function resolveMineruCacheDirForPaper(paperId, paper) {
    const settings = store?.loadSettings?.() || {};
    const mineruCacheDir = cleanString(settings.mineruCacheDir)
      || cleanString(context?.appPaths?.mineruCacheDir)
      || (cleanString(context?.appPaths?.dataDir)
        ? path.join(cleanString(context.appPaths.dataDir), '.mineru-cache')
        : '');
    if (!mineruCacheDir) return null;
    const itemKey = canonicalPaperId(paperId);
    const title = cleanString(paper?.title);
    const sourceRevision = Number.isInteger(paper?.sourceRevision) ? Number(paper.sourceRevision) : 0;
    for (const workspaceId of [`native-library:${itemKey}`, itemKey]) {
      const candidates = buildMineruCachePathCandidates(mineruCacheDir, {
        workspaceId,
        itemKey,
        title,
        sourceRevision,
      });
      for (const cache of candidates) {
        for (const jsonPath of getMineruJsonPathCandidates(cache)) {
          try {
            if (fs.existsSync(jsonPath) && fs.statSync(jsonPath).isFile()) {
              return cache.directory;
            }
          } catch {
            // continue
          }
        }
      }
    }
    return null;
  }

  function shouldSkipFinalizeStructureExtraction(req) {
    if (req?.structurePolicy !== 'reuse-if-current' || req?.structureInputsChanged === true) {
      return false;
    }
    if (typeof ragStore?.getDocumentOverviewOutlinePreview !== 'function') {
      return false;
    }
    try {
      const preview = ragStore.getDocumentOverviewOutlinePreview({
        documentKey: req.documentKey,
        sourceType: req.sourceType,
      });
      if (preview?.origin !== 'persisted' || !Array.isArray(preview?.nodes) || preview.nodes.length === 0) {
        return false;
      }
      if (
        Number.isInteger(req?.totalChunkCount) &&
        preview?.document?.totalChunkCount !== req.totalChunkCount
      ) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  function stripInternalPreLockFields(req) {
    if (!req || typeof req !== 'object') return req;
    const {
      _structurePreExtracted: _ignoredExtracted,
      _preLockSourceRevision: _ignoredRev,
      ...rest
    } = req;
    return rest;
  }

  function verifyPreLockRevisionInLock(paperId, req) {
    if (
      !paperId ||
      !req ||
      !Number.isInteger(req._preLockSourceRevision) ||
      typeof store?.getPaper !== 'function'
    ) {
      return;
    }
    const freshPaper = store.getPaper(paperId);
    if (!freshPaper) return;
    const freshRevision = Number.isInteger(freshPaper.sourceRevision)
      ? Number(freshPaper.sourceRevision)
      : 0;
    if (freshRevision !== req._preLockSourceRevision) {
      throw new Error('rag_source_revision_mismatch');
    }
  }

  /**
   * RT-P0-3: Pre-lock structure extraction executed strictly OUTSIDE `withPaperRagLock`
   * and SQLite transactions. Captures `sourceRevision` before extraction so the
   * lock-protected write can verify no source mutation occurred in between.
   */
  async function prepareStructureRequestBeforeLock(commandName, payload) {
    const wrapped = Boolean(payload?.request && typeof payload.request === 'object');
    const req = wrapped ? payload.request : (payload && typeof payload === 'object' ? payload : {});
    if (req._structurePreExtracted === true || req.sourceType === 'note') {
      return payload;
    }
    const paperId = ragIndexDocumentKey(req);
    if (!paperId || typeof store?.getPaper !== 'function') {
      return payload;
    }
    const paper = store.getPaper(paperId);
    if (!paper || paper.ragEnabled === false) {
      return payload;
    }

    const capturedRevision = Number.isInteger(paper.sourceRevision) ? Number(paper.sourceRevision) : 0;
    const enriched = {
      ...req,
      ...(req.itemType == null && cleanString(paper.itemType) ? { itemType: cleanString(paper.itemType) } : {}),
      ...(req.isbn == null && cleanString(paper.isbn) ? { isbn: cleanString(paper.isbn) } : {}),
      ...(req.publisher == null && cleanString(paper.publisher) ? { publisher: cleanString(paper.publisher) } : {}),
      ...(req.institution == null && cleanString(paper.institution) ? { institution: cleanString(paper.institution) } : {}),
      ...(req.reportNumber == null && cleanString(paper.reportNumber) ? { reportNumber: cleanString(paper.reportNumber) } : {}),
      ...(req.title == null && cleanString(paper.title) ? { title: cleanString(paper.title) } : {}),
      _structurePreExtracted: true,
      _preLockSourceRevision: capturedRevision,
    };

    const wrapResult = (nextReq) => (wrapped ? { ...payload, request: nextReq } : nextReq);

    // Phase 2 `rag_finalize_document_index` with `structurePolicy: 'reuse-if-current'`
    // skips PDF.js I/O completely when persisted `rag_nodes` are already current.
    if (commandName === 'rag_finalize_document_index' && shouldSkipFinalizeStructureExtraction(enriched)) {
      return wrapResult(enriched);
    }

    const callerSuppliedOutline = Array.isArray(req.pdfOutline);
    const pdfPath = resolvePrimaryPdfPathForPaper(paper);
    const mineruDir = !Array.isArray(req.mineruHeadings)
      ? resolveMineruCacheDirForPaper(paperId, paper)
      : null;

    const extractFn = typeof context?.extractStructureInputsFn === 'function'
      ? context.extractStructureInputsFn
      : extractStructureInputsForDocument;

    if ((!callerSuppliedOutline && pdfPath) || mineruDir) {
      try {
        const extracted = await extractFn({
          pdfPath: !callerSuppliedOutline ? pdfPath : null,
          mineruDir,
          mineruHeadings: Array.isArray(req.mineruHeadings) ? req.mineruHeadings : undefined,
          tableBboxes: Array.isArray(req.tableBboxes) ? req.tableBboxes : undefined,
          pageCount: req.pageCount ?? null,
          appPaths: context?.appPaths ?? null,
        });
        if (extracted && typeof extracted === 'object') {
          // D21 contract: pass raw extracted `pdfOutline` when non-empty (including garbage
          // bookmarks so Tier 1 IGNORE upgrades safely); leave undefined when PDF has no outline.
          if (!callerSuppliedOutline && Array.isArray(extracted.pdfOutline) && extracted.pdfOutline.length > 0) {
            enriched.pdfOutline = extracted.pdfOutline;
          }
          if (!enriched.mineruHeadings && Array.isArray(extracted.mineruHeadings) && extracted.mineruHeadings.length > 0) {
            enriched.mineruHeadings = extracted.mineruHeadings;
          }
          if (!enriched.tableBboxes && Array.isArray(extracted.tableBboxes) && extracted.tableBboxes.length > 0) {
            enriched.tableBboxes = extracted.tableBboxes;
          }
          if (!enriched.printedToc && extracted.printedToc) {
            enriched.printedToc = extracted.printedToc;
          }
          if (!enriched.tocPageRanges && Array.isArray(extracted.tocPageRanges) && extracted.tocPageRanges.length > 0) {
            enriched.tocPageRanges = extracted.tocPageRanges;
          }
          if (enriched.pageCount == null && Number.isInteger(extracted.pageCount) && extracted.pageCount > 0) {
            enriched.pageCount = extracted.pageCount;
          }
        }
      } catch {
        // Non-fatal: continue with available chunks/metadata if PDF/MinerU structure probe fails.
      }
    }

    return wrapResult(enriched);
  }

  async function runStructureWriteCommand(commandName, payload, executeInLock) {
    const wrapped = Boolean(payload?.request && typeof payload.request === 'object');
    const rawReq = wrapped ? payload.request : (payload && typeof payload === 'object' ? payload : {});
    const paperId = ragIndexDocumentKey(rawReq);

    if (
      rawReq._structurePreExtracted !== true &&
      paperId &&
      typeof context?.withPaperRagLock === 'function' &&
      !isInsidePaperRagLock(paperId)
    ) {
      const preparedPayload = await prepareStructureRequestBeforeLock(commandName, payload);
      const preparedReq = wrapped ? preparedPayload.request : preparedPayload;
      return context.withPaperRagLock(paperId, async () => {
        verifyPreLockRevisionInLock(paperId, preparedReq);
        return executeInLock(stripInternalPreLockFields(preparedReq));
      });
    }

    const effectivePayload = rawReq._structurePreExtracted === true
      ? payload
      : await prepareStructureRequestBeforeLock(commandName, payload);
    const effectiveReq = wrapped ? effectivePayload.request : effectivePayload;
    verifyPreLockRevisionInLock(paperId, effectiveReq);
    return executeInLock(stripInternalPreLockFields(effectiveReq));
  }

  function isExcludedRagChunk(chunk, excluded) {
    return chunk?.sourceType !== 'note' && excluded.has(chunk?.documentKey);
  }

  async function retrieveAllowedChunks(request) {
    const excluded = excludedRagKeys();
    for (const key of Array.isArray(request?.excludedDocumentKeys) ? request.excludedDocumentKeys : []) excluded.add(key);
    let response;
    let changed = false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      response = await Promise.resolve(ragStore.retrieveDocumentChunks({ ...request, excludedDocumentKeys: [...excluded] }));
      const current = excludedRagKeys();
      changed = [...current].some((key) => !excluded.has(key));
      for (const key of current) excluded.add(key);
      if (!changed) break;
    }
    const rows = Array.isArray(response) ? response : response?.results;
    const allowed = (Array.isArray(rows) ? rows : []).filter((chunk) => !isExcludedRagChunk(chunk, excluded));
    return Array.isArray(response) ? allowed : { ...response, results: allowed, ...(changed ? { indexCoverage: null } : {}) };
  }

  async function getAllowedChunkContext(request) {
    const empty = { status: 'not-ready', sectionPath: null, slices: [], hasMoreBefore: false, hasMoreAfter: false, truncated: false, truncationReason: null };
    if (isExcludedRagChunk(request, excludedRagKeys())) return empty;
    const result = await Promise.resolve(ragStore.getChunkContext(request));
    return isExcludedRagChunk(request, excludedRagKeys()) ? empty : result;
  }

function isQwenMtModel(model) {
  return /^qwen-mt(?:-|$)/i.test(String(model ?? '').trim());
}

function normalizeQwenMtLanguage(language, fallback) {
  const value = String(language ?? '').trim();
  if (!value) return fallback;
  if (/^simplified chinese$/i.test(value)) return 'Chinese';
  return value;
}

function buildQwenMtRequest(options, text) {
  return {
    options: {
      ...options,
      apiMode: 'chat_completions',
      temperature: undefined,
      reasoningEffort: undefined,
    },
    messages: [{ role: 'user', content: text }],
    translationOptions: {
      source_lang: normalizeQwenMtLanguage(options.sourceLanguage, 'auto'),
      target_lang: normalizeQwenMtLanguage(options.targetLanguage, 'Chinese'),
    },
  };
}

  const commands = {
    async test_openai_compatible_chat({ options }) {
      const startedAt = Date.now();
      const qwenMt = isQwenMtModel(options.model);
      let data;

      try {
        if (qwenMt) {
          const request = buildQwenMtRequest(options, 'Hello.');
          data = await openAiChat(request.options, request.messages, {
            timeoutMs: TEST_MODEL_TIMEOUT_MS,
            translationOptions: request.translationOptions,
          });
        } else {
          data = await openAiChat(
            options,
            [{ role: 'user', content: 'Reply with OK.' }],
            { timeoutMs: TEST_MODEL_TIMEOUT_MS },
          );
        }
      } catch (error) {
        if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
          throw new Error('模型测试超时：20 秒内没有收到响应。');
        }

        throw error;
      }

      return {
        ok: true,
        endpoint: completionEndpoint(qwenMt ? { ...options, apiMode: 'chat_completions' } : options),
        model: options.model,
        responseModel: data.model,
        latencyMs: Date.now() - startedAt,
        message: pickChatText(data) || 'OK',
      };
    },

    async list_openai_compatible_models({ options }) {
      return listOpenAiModels(options);
    },

    async translate_text_openai_compatible({ options }, event) {
      const requestId = cleanString(options.requestId);
      const sender = event?.sender;
      const controller = new AbortController();
      const onSenderDestroyed = () => controller.abort();
      if (typeof sender?.isDestroyed === 'function' && sender.isDestroyed()) {
        controller.abort();
      } else if (typeof sender?.once === 'function') {
        sender.once('destroyed', onSenderDestroyed);
      }
      if (requestId) {
        activeTranslationControllers.set(requestId, controller);
      }
      const signal = options.signal
        ? AbortSignal.any([controller.signal, options.signal])
        : controller.signal;
      const rateLimitKey = `${cleanString(options.baseUrl)}::${cleanString(options.model)}`;
      try {
        await waitForTranslationRateLimit(rateLimitKey, options.requestsPerMinute, signal);
        let data;
        if (isQwenMtModel(options.model)) {
          const request = buildQwenMtRequest(options, options.text);
          data = await openAiChat(request.options, request.messages, {
            timeoutMs: TRANSLATION_REQUEST_TIMEOUT_MS,
            translationOptions: request.translationOptions,
            ...(signal ? { signal } : {}),
          });
        } else {
          const systemPrompt = options.translationKind === 'title'
            ? buildTitleTranslationPrompt(options)
            : buildAcademicTranslationPrompt(options);
          data = await openAiChat(options, [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: options.text },
          ], {
            temperature: options.temperature,
            timeoutMs: TRANSLATION_REQUEST_TIMEOUT_MS,
            ...(signal ? { signal } : {}),
          });
        }
        return cleanTranslationText(pickChatText(data));
      } catch (error) {
        if (signal?.aborted || isTranslationCancelError(error)) {
          throw createTranslationCancelledError();
        }
        throw error;
      } finally {
        if (typeof sender?.removeListener === 'function') {
          sender.removeListener('destroyed', onSenderDestroyed);
        }
        if (requestId && activeTranslationControllers.get(requestId) === controller) {
          activeTranslationControllers.delete(requestId);
        }
      }
    },

    async translate_blocks_openai_compatible({ options }, event) {
      const blocks = (Array.isArray(options.blocks) ? options.blocks : [])
        .filter((block) => block && cleanString(block.blockId) && String(block.text ?? '').trim());
      if (blocks.length === 0) return [];

      const requestId = cleanString(options.requestId) || crypto.randomUUID();
      const sender = event?.sender;
      const controller = new AbortController();
      const onSenderDestroyed = () => controller.abort();
      if (typeof sender?.isDestroyed === 'function' && sender.isDestroyed()) {
        controller.abort();
      } else if (typeof sender?.once === 'function') {
        sender.once('destroyed', onSenderDestroyed);
      }
      activeTranslationControllers.set(requestId, controller);

      const rateLimitKey = `${cleanString(options.baseUrl)}::${cleanString(options.model)}`;
      const requestTimeoutMs = Math.min(
        600_000,
        Math.max(200, Number(options.requestTimeoutMs) || TRANSLATION_REQUEST_TIMEOUT_MS),
      );
      const batchSystemPrompt = buildBatchTranslationPrompt(options);
      const results = new Map();

      try {
        if (isQwenMtModel(options.model)) {
          for (const block of blocks) {
            if (controller.signal.aborted) break;
            await waitForTranslationRateLimit(rateLimitKey, options.requestsPerMinute, controller.signal);
            const request = buildQwenMtRequest(options, block.text);
            const data = await chatWithTranslationDeadline({
              options: request.options,
              messages: request.messages,
              extra: { translationOptions: request.translationOptions },
              signal: controller.signal,
              timeoutMs: requestTimeoutMs,
            });
            const translatedText = cleanTranslationText(pickChatText(data));
            if (translatedText.trim()) {
              results.set(block.blockId, translatedText);
            }
          }

          if (controller.signal.aborted) {
            throw createTranslationCancelledError();
          }

          return blocks.map((block) => ({
            blockId: block.blockId,
            translatedText: results.get(block.blockId) ?? '',
          }));
        }

        for (const chunk of chunkTranslationBlocks(blocks)) {
          if (controller.signal.aborted) break;

          await waitForTranslationRateLimit(rateLimitKey, options.requestsPerMinute, controller.signal);
          let batchOutputs = null;
          let lastError = null;

          for (let attempt = 0; attempt < TRANSLATION_MAX_ATTEMPTS; attempt += 1) {
            if (controller.signal.aborted) break;
            try {
              const data = await chatWithTranslationDeadline({
                options,
                messages: [
                  { role: 'system', content: batchSystemPrompt },
                  {
                    role: 'user',
                    content: JSON.stringify({
                      blocks: chunk.map((block) => ({ blockId: block.blockId, text: block.text })),
                    }),
                  },
                ],
                extra: {
                  temperature: options.temperature,
                  responseFormat: { type: 'json_object' },
                },
                signal: controller.signal,
                timeoutMs: requestTimeoutMs,
              });

              batchOutputs = parseTranslationBatchOutput(pickChatText(data), chunk);
              break;
            } catch (error) {
              if (controller.signal.aborted) break;
              lastError = error;
              if (!isRetryableTranslationError(error) || attempt === TRANSLATION_MAX_ATTEMPTS - 1) {
                break;
              }
              await delay(500 * 2 ** attempt, controller.signal);
            }
          }

          if (controller.signal.aborted) break;

          let blocksNeedingFallback = chunk;
          if (batchOutputs) {
            for (const output of batchOutputs) {
              if (output.translatedText.trim()) {
                results.set(output.blockId, output.translatedText);
              }
            }
            blocksNeedingFallback = chunk.filter((block) => !results.get(block.blockId)?.trim());
            if (blocksNeedingFallback.length === 0) {
              continue;
            }
          }

          // 批量 JSON 失败或漏块时仅对缺失块回退逐块补翻，避免整批译文丢失或静默留空；错误保留给调用方。
          if (
            !batchOutputs &&
            lastError &&
            !isRetryableTranslationError(lastError) &&
            !/not valid JSON/.test(String(lastError.message))
          ) {
            throw lastError;
          }

          for (const block of blocksNeedingFallback) {
            if (controller.signal.aborted) break;
            await waitForTranslationRateLimit(rateLimitKey, options.requestsPerMinute, controller.signal);
            const data = await chatWithTranslationDeadline({
              options,
              messages: [
                { role: 'system', content: buildAcademicTranslationPrompt(options) },
                { role: 'user', content: block.text },
              ],
              extra: { temperature: options.temperature },
              signal: controller.signal,
              timeoutMs: requestTimeoutMs,
            });
            const translatedText = cleanTranslationText(pickChatText(data));
            if (translatedText.trim()) {
              results.set(block.blockId, translatedText);
            }
          }
        }

        // 取消必须表现为 rejection；不能把已取消的批次当作「部分译文」返回，
        // 否则渲染层的停止按钮会被当成成功。
        if (controller.signal.aborted) {
          throw createTranslationCancelledError();
        }

        return blocks.map((block) => ({
          blockId: block.blockId,
          translatedText: results.get(block.blockId) ?? '',
        }));
      } catch (error) {
        if (controller.signal.aborted || isTranslationCancelError(error)) {
          throw createTranslationCancelledError();
        }
        throw error;
      } finally {
        if (typeof sender?.removeListener === 'function') {
          sender.removeListener('destroyed', onSenderDestroyed);
        }
        if (activeTranslationControllers.get(requestId) === controller) {
          activeTranslationControllers.delete(requestId);
        }
      }
    },

    async translate_text_microsoft_free({ options }, event) {
      const requestId = cleanString(options?.requestId);
      const sender = event?.sender;
      const controller = new AbortController();
      const onSenderDestroyed = () => controller.abort();
      if (typeof sender?.isDestroyed === 'function' && sender.isDestroyed()) {
        controller.abort();
      } else if (typeof sender?.once === 'function') {
        sender.once('destroyed', onSenderDestroyed);
      }
      if (requestId) {
        activeTranslationControllers.set(requestId, controller);
      }
      const signal = options?.signal
        ? AbortSignal.any([controller.signal, options.signal])
        : controller.signal;

      try {
        return await translateTextMicrosoftFree({
          text: options?.text ?? '',
          sourceLanguage: options?.sourceLanguage ?? 'auto',
          targetLanguage: options?.targetLanguage ?? 'Chinese',
          signal,
        });
      } catch (error) {
        if (signal?.aborted || isTranslationCancelError(error)) {
          throw createTranslationCancelledError();
        }
        throw error;
      } finally {
        if (typeof sender?.removeListener === 'function') {
          sender.removeListener('destroyed', onSenderDestroyed);
        }
        if (requestId && activeTranslationControllers.get(requestId) === controller) {
          activeTranslationControllers.delete(requestId);
        }
      }
    },

    async translate_blocks_microsoft_free({ options }, event) {
      const blocks = Array.isArray(options?.blocks) ? options.blocks : [];
      if (blocks.length === 0) return [];

      const requestId = cleanString(options?.requestId) || crypto.randomUUID();
      const sender = event?.sender;
      const controller = new AbortController();
      const onSenderDestroyed = () => controller.abort();
      if (typeof sender?.isDestroyed === 'function' && sender.isDestroyed()) {
        controller.abort();
      } else if (typeof sender?.once === 'function') {
        sender.once('destroyed', onSenderDestroyed);
      }
      activeTranslationControllers.set(requestId, controller);
      const signal = options?.signal
        ? AbortSignal.any([controller.signal, options.signal])
        : controller.signal;

      try {
        return await translateBlocksMicrosoftFree({
          blocks,
          sourceLanguage: options?.sourceLanguage ?? 'auto',
          targetLanguage: options?.targetLanguage ?? 'Chinese',
          signal,
        });
      } catch (error) {
        if (signal?.aborted || isTranslationCancelError(error)) {
          throw createTranslationCancelledError();
        }
        throw error;
      } finally {
        if (typeof sender?.removeListener === 'function') {
          sender.removeListener('destroyed', onSenderDestroyed);
        }
        if (activeTranslationControllers.get(requestId) === controller) {
          activeTranslationControllers.delete(requestId);
        }
      }
    },

    async translate_cancel({ requestId }) {
      const key = cleanString(requestId);
      const controller = key ? activeTranslationControllers.get(key) : null;
      if (!controller) return { cancelled: false };
      controller.abort();
      return { cancelled: true };
    },

    async reparse_block_openai_compatible({ requestId, options }, event) {
      const text = typeof options?.text === 'string' ? options.text.trim() : '';
      const imageDataUrl = typeof options?.imageDataUrl === 'string' ? options.imageDataUrl : '';
      if (!text && !imageDataUrl) throw new Error('未提供需要修复的文本或 PDF 切片。');
      if (text.length > 100_000) throw new Error('区块文字过长，请缩小识别范围。');
      if (imageDataUrl) {
        if (options.supportsVision !== true) throw new Error('当前模型未启用视觉能力，本次未发送图片。');
        if (!/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(imageDataUrl)) {
          throw new Error('PDF 切片必须是有效的 PNG、JPEG 或 WebP 图片数据。');
        }
        if (Buffer.byteLength(imageDataUrl.split(',')[1], 'base64') > MAX_AGENT_TURN_IMAGE_BYTES) {
          throw new Error('PDF 切片超过 8 MB，请缩小识别范围。');
        }
      }
      const resolvedRequestId = cleanString(requestId) || cleanString(options?.requestId);
      const controller = resolvedRequestId ? new AbortController() : null;
      const senderId = controller && resolvedRequestId
        ? registerReparseController(resolvedRequestId, controller, event)
        : 0;

      const userContent = buildBlockReparseUserContent({
        text,
        blockType: options?.blockType,
        customPrompt: options?.customPrompt,
      });
      // The shared API adapter translates attachments into image_url / input_image for both protocols.
      const attachments = imageDataUrl ? [{ kind: 'image', dataUrl: imageDataUrl }] : [];
      const reasoningEffort = normalizeReparseReasoningEffort(options?.reasoningEffort);
      const chatOptions = {
        ...options,
        reasoningEffort,
      };
      const extraOptions = {
        temperature: 0.1,
        timeoutMs: 120_000,
        ...(controller ? { signal: controller.signal } : {}),
        ...(Number.isInteger(options?.maxRetries) && options.maxRetries >= 0
          ? { maxRetries: options.maxRetries }
          : {}),
      };

      try {
        if (controller?.signal.aborted) {
          throw createBlockReparseCancelledError();
        }
        // A failed vision request is surfaced directly; never spend a second request on silent fallback.
        const data = await openAiChat(chatOptions, [
          { role: 'system', content: buildBlockReparseSystemPrompt({ blockType: options?.blockType, imageDataUrl }) },
          { role: 'user', content: userContent, attachments },
        ], extraOptions);
        if (controller?.signal.aborted) {
          throw createBlockReparseCancelledError();
        }
        const result = sanitizeAiReparsedOutput(pickChatText(data));
        if (!result) throw new Error('模型未返回可用的重析内容，请检查模型响应。');
        return result;
      } catch (error) {
        if (controller?.signal.aborted || isBlockReparseCancelError(error)) {
          throw createBlockReparseCancelledError();
        }
        throw decorateReparseTransportError(error);
      } finally {
        if (controller && resolvedRequestId) {
          unregisterReparseController(senderId, resolvedRequestId, controller);
        }
      }
    },

    async reparse_block_cancel({ requestId }, event) {
      const normalizedId = cleanString(requestId);
      if (!normalizedId) return false;
      const senderId = getReparseSenderId(event);
      const controller = activeReparseSenders.get(senderId)?.controllers.get(normalizedId);
      if (!controller) return false;
      controller.abort();
      return true;
    },

    async extract_literature_metadata_openai_compatible({ options }) {
      const excerptText =
        typeof options?.excerptText === 'string'
          ? options.excerptText.slice(0, MAX_METADATA_EXCERPT_CHARS).trim()
          : '';

      if (!excerptText) {
        throw new Error('Missing document excerpt text for metadata extraction');
      }

      const data = await openAiChat(options, [
        { role: 'system', content: buildMetadataExtractionPrompt() },
        {
          role: 'user',
          content: JSON.stringify({
            knownTitle: typeof options?.title === 'string' ? options.title : '',
            excerptText,
          }),
        },
      ], {
        temperature: 0.1,
        responseFormat: { type: 'json_object' },
        timeoutMs: METADATA_EXTRACTION_TIMEOUT_MS,
      });

      return normalizeExtractedMetadata(parseJsonObjectTolerant(pickChatText(data)));
    },

    async summarize_document_openai_compatible({ options }) {
      const rawText = documentContext(options);
      const trimmed = trimSummaryDocumentForContextWindow(rawText, {
        contextWindow: options?.contextWindow,
        maxOutputTokens: options?.maxOutputTokens,
      });
      const data = await openAiChat(options, [
        { role: 'system', content: buildPaperSummaryPrompt(options) },
        {
          role: 'user',
          content: JSON.stringify({
            title: options.title,
            authors: options.authors,
            year: options.year,
            outputLanguage: options.outputLanguage,
            truncatedForContextWindow: trimmed.truncated,
            text: trimmed.text,
          }),
        },
      ], { responseFormat: { type: 'json_object' }, timeoutMs: 120_000 });

      return parseAndNormalizeSummaryResponse(pickChatText(data), options);
    },

    async ask_document_openai_compatible({ options }) {
      return pickChatText(await openAiChat(options, qaMessages(options)));
    },

    async qa_rewrite_query_openai_compatible({ options }) {
      const question = cleanString(options?.question);
      if (!question) {
        return '';
      }
      const recentTurns = Array.isArray(options?.recentTurns) ? options.recentTurns.slice(-4) : [];
      if (recentTurns.length < 2) {
        return question;
      }
      const historyText = recentTurns
        .map((turn) => `${turn?.role === 'assistant' ? 'Assistant' : 'User'}: ${cleanString(turn?.content).slice(0, 360)}`)
        .join('\n');
      const paperTitle = cleanString(options?.paperTitle).slice(0, 200);
      const userPrompt = [
        paperTitle ? `Paper: ${paperTitle}` : '',
        'Recent conversation:',
        historyText,
        '',
        `Follow-up question: ${question}`,
        'Rewritten standalone search query:',
      ].filter(Boolean).join('\n');

      const timeoutMs = Number.isFinite(options?.timeoutMs) && options.timeoutMs > 0
        ? Math.min(8_000, Math.trunc(options.timeoutMs))
        : 4_000;
      const maxOutputTokens = Number.isFinite(options?.maxOutputTokens) && options.maxOutputTokens > 0
        ? Math.min(200, Math.trunc(options.maxOutputTokens))
        : 120;

      const rewriteOptions = {
        ...options,
        reasoningEffort: undefined,
        maxOutputTokens,
        temperature: 0,
      };
      const data = await openAiChat(
        rewriteOptions,
        [
          { role: 'system', content: buildQueryRewriteSystemPrompt() },
          { role: 'user', content: userPrompt },
        ],
        {
          temperature: 0,
          maxOutputTokens,
          timeoutMs,
          maxRetries: 0,
        },
      );
      return cleanString(pickChatText(data)) || question;
    },

    async notes_distill_excerpt_openai_compatible({ requestId, options }, event) {
      const text = notePolishText(options?.text);
      const blocks = Array.isArray(options?.blocks)
        ? options.blocks
          .filter((block) => block && typeof block === 'object')
          .map((block, position) => ({
            index: Number.isFinite(block.index) ? Math.trunc(block.index) : position + 1,
            type: typeof block.type === 'string' ? block.type.trim().slice(0, 40) : '',
            page: Number.isFinite(block.page) ? block.page : undefined,
            text: notePolishText(block.text),
          }))
          .filter((block) => block.text)
        : [];
      if (!text && blocks.length === 0) {
        throw new Error('请先在 PDF 中选中需要提炼的内容。');
      }
      const resolvedRequestId = cleanString(requestId) || cleanString(options?.requestId) || crypto.randomUUID();
      const sender = event?.sender;
      const controller = new AbortController();
      const controllerKey = distillControllerKey(resolvedRequestId, event);
      const onSenderDestroyed = () => controller.abort();
      if (typeof sender?.isDestroyed === 'function' && sender.isDestroyed()) {
        controller.abort();
      } else if (typeof sender?.once === 'function') {
        sender.once('destroyed', onSenderDestroyed);
      }
      const assertNotAborted = (activeSignal = controller.signal) => {
        if (typeof sender?.isDestroyed === 'function' && sender.isDestroyed()) {
          controller.abort();
        }
        if (controller.signal.aborted || activeSignal?.aborted) {
          throw createDistillCancelledError();
        }
      };
      activeDistillControllers.get(controllerKey)?.abort();
      activeDistillControllers.set(controllerKey, controller);

      try {
        assertNotAborted();
        const sectionPath = Array.isArray(options?.sectionPath)
          ? options.sectionPath
            .filter((item) => typeof item === 'string')
            .map((item) => item.trim().slice(0, 160))
            .filter(Boolean)
            .slice(0, 12)
          : [];
        const distillMode = ['auto', 'concise', 'equation', 'method', 'result'].includes(options?.distillMode)
          ? options.distillMode
          : 'auto';
        const userFocus = typeof options?.userFocus === 'string'
          ? options.userFocus.trim().slice(0, 400)
          : '';
        const budget = resolveDistillTokenBudget(options);
        const appendContext = options?.appendContext && typeof options.appendContext === 'object'
          ? {
            cardTitle: typeof options.appendContext.cardTitle === 'string'
              ? options.appendContext.cardTitle.trim().slice(0, 200)
              : '',
            existingSummary: typeof options.appendContext.existingSummary === 'string'
              ? trimTextToTokenBudget(
                options.appendContext.existingSummary.trim(),
                budget.appendSummaryMaxTokens,
              )
              : '',
          }
          : null;
        const mapBasePayload = {
          paperTitle: typeof options?.paperTitle === 'string'
            ? options.paperTitle.trim().slice(0, 300)
            : '',
          pageLabel: typeof options?.pageLabel === 'string'
            ? options.pageLabel.trim().slice(0, 30)
            : '',
          sectionPath,
          distillMode,
          userFocus,
        };
        const finalBasePayload = {
          ...mapBasePayload,
          appendContext,
        };
        /** @param {any} chunk @param {Record<string, any>} [payloadBase] */
        const buildSourcePayload = (chunk, payloadBase = finalBasePayload) => (
          chunk.kind === 'blocks' && chunk.blocks.length
            ? { ...payloadBase, blocks: chunk.blocks }
            : { ...payloadBase, excerpt: chunk.text }
        );
        const buildSourcePayloadOptions = (chunk, { includeAppend = true } = {}) => ({
          outputLanguage: options?.outputLanguage,
          distillMode,
          hasSectionPath: sectionPath.length > 0,
          isMultiBlock: chunk.blocks.length > 1,
          isAppend: includeAppend && Boolean(appendContext),
        });
        const fullSourceChunk = blocks.length
          ? { kind: 'blocks', blocks, text: '' }
          : { kind: 'text', blocks: [], text };
        const fullPayload = buildSourcePayload(fullSourceChunk, finalBasePayload);
        const inputChars = blocks.length
          ? blocks.reduce((total, block) => total + block.text.length, 0)
          : text.length;
        const estimatedInputTokens = estimateTextTokens(JSON.stringify(fullPayload));
        const singlePassMeta = {
          chunked: false,
          chunkCount: 1,
          inputChars,
          estimatedInputTokens,
        };
        const runSinglePass = async () => {
          assertNotAborted();
          const data = await openAiChat(options, [
            {
              role: 'system',
              content: buildNoteDistillPrompt(buildSourcePayloadOptions(fullSourceChunk)),
            },
            {
              role: 'user',
              content: JSON.stringify(fullPayload),
            },
          ], {
            responseFormat: { type: 'json_object' },
            temperature: 0.2,
            timeoutMs: NOTE_DISTILL_REQUEST_TIMEOUT_MS,
            signal: controller.signal,
          });
          assertNotAborted();
          const result = parseNoteDistillResponseWithTruncation(data);
          if (!result.text) {
            throw new Error('模型没有返回可用的提炼内容，请重试。');
          }
          return { ...result, meta: singlePassMeta };
        };

        // Never split a payload that already fits the request budget; the smaller
        // chunk budget is only a target once Map-Reduce is actually required.
        if (estimatedInputTokens <= budget.inputTokenBudget) {
          return await runSinglePass();
        }

        const chunks = chunkDistillInput({
          blocks,
          text,
          maxTokens: budget.chunkTokenBudget,
        });
        if (!chunks.length) {
          throw new Error('请先在 PDF 中选中需要提炼的内容。');
        }
        if (chunks.length <= 1) {
          return await runSinglePass();
        }
        const meta = {
          chunked: true,
          chunkCount: chunks.length,
          inputChars,
          estimatedInputTokens,
        };

        const mapDigests = await mapWithConcurrency(
          chunks,
          NOTE_DISTILL_MAP_CONCURRENCY,
          async (chunk, chunkIndex, workerSignal) => {
            assertNotAborted(workerSignal);
            const data = await openAiChat(options, [
              {
                role: 'system',
                content: buildNoteDistillMapPrompt({
                  ...buildSourcePayloadOptions(chunk, { includeAppend: false }),
                  batchIndex: chunkIndex + 1,
                  totalBatches: chunks.length,
                }),
              },
              {
                role: 'user',
                content: JSON.stringify(buildSourcePayload(chunk, mapBasePayload)),
              },
            ], {
              temperature: 0.2,
              timeoutMs: NOTE_DISTILL_REQUEST_TIMEOUT_MS,
              signal: workerSignal,
            });
            assertNotAborted(workerSignal);
            if (isChatOutputTruncated(data)) {
              throw createCodedAiError(
                'NOTE_DISTILL_OUTPUT_TRUNCATED',
                `Map batch ${chunkIndex + 1} output was truncated.`,
              );
            }
            const digest = stripThinkBlocks(pickChatText(data)).trim();
            if (!digest) {
              throw createCodedAiError(
                'NOTE_DISTILL_EMPTY',
                `Map batch ${chunkIndex + 1} returned no usable digest.`,
              );
            }
            return digest;
          },
          { signal: controller.signal },
        );

        const buildReducePayload = (digests, payloadBase) => {
          const ordered = digests.map((digest, index) => ({
            batchIndex: index + 1,
            text: digest,
          }));
          return {
            ...payloadBase,
            batchCount: ordered.length,
            digests: ordered,
          };
        };
        const estimateFinalReduceTokens = (digests) => (
          estimateTextTokens(JSON.stringify(buildReducePayload(digests, finalBasePayload)))
        );

        let reducedDigests = mapDigests;
        let reduceRound = 0;
        while (
          reduceRound < NOTE_DISTILL_MAX_REDUCE_ROUNDS
          && reducedDigests.length > 1
          && estimateFinalReduceTokens(reducedDigests) > budget.inputTokenBudget
        ) {
          reduceRound += 1;
          assertNotAborted();
          const finalOverheadTokens = estimateTextTokens(JSON.stringify({
            ...finalBasePayload,
            batchCount: reducedDigests.length,
            digests: [],
          }));
          const groupTokenBudget = Math.max(
            500,
            Math.min(budget.chunkTokenBudget, budget.inputTokenBudget - finalOverheadTokens - 128),
          );
          let digestGroups = chunkDistillInput({
            blocks: reducedDigests.map((digest, index) => ({
              index: index + 1,
              type: 'digest',
              text: digest,
            })),
            text: '',
            maxTokens: groupTokenBudget,
          });
          if (digestGroups.length >= reducedDigests.length) {
            digestGroups = [];
            for (let i = 0; i < reducedDigests.length; i += 2) {
              const pair = reducedDigests.slice(i, i + 2).map((digest, offset) => ({
                index: i + offset + 1,
                type: 'digest',
                text: digest,
              }));
              digestGroups.push({ kind: 'blocks', blocks: pair, text: '' });
            }
          }
          reducedDigests = await mapWithConcurrency(
            digestGroups,
            NOTE_DISTILL_MAP_CONCURRENCY,
            async (group, groupIndex, workerSignal) => {
              assertNotAborted(workerSignal);
              const groupDigests = group.blocks.map((block) => ({
                batchIndex: block.index,
                text: block.text,
              }));
              const data = await openAiChat(options, [
                {
                  role: 'system',
                  content: buildNoteDistillReducePrompt({
                    ...buildSourcePayloadOptions({ kind: 'blocks', blocks: group.blocks, text: '' }, { includeAppend: false }),
                    batchCount: groupDigests.length,
                    intermediate: true,
                  }),
                },
                {
                  role: 'user',
                  content: JSON.stringify({
                    ...mapBasePayload,
                    batchCount: groupDigests.length,
                    digests: groupDigests,
                  }),
                },
              ], {
                temperature: 0.2,
                timeoutMs: NOTE_DISTILL_REQUEST_TIMEOUT_MS,
                signal: workerSignal,
              });
              assertNotAborted(workerSignal);
              if (isChatOutputTruncated(data)) {
                throw createCodedAiError(
                  'NOTE_DISTILL_OUTPUT_TRUNCATED',
                  `Intermediate reduce round ${reduceRound} group ${groupIndex + 1} output was truncated.`,
                );
              }
              const digest = stripThinkBlocks(pickChatText(data)).trim();
              if (!digest) {
                throw createCodedAiError(
                  'NOTE_DISTILL_EMPTY',
                  `Intermediate reduce round ${reduceRound} group ${groupIndex + 1} returned no usable digest.`,
                );
              }
              return digest;
            },
            { signal: controller.signal },
          );
        }

        assertNotAborted();
        let finalReducePayload = buildReducePayload(reducedDigests, finalBasePayload);
        if (estimateTextTokens(JSON.stringify(finalReducePayload)) > budget.inputTokenBudget) {
          const emptyPayloadTokens = estimateTextTokens(JSON.stringify(
            buildReducePayload(reducedDigests.map(() => ''), finalBasePayload),
          ));
          let targetDigestTokens = Math.max(64, budget.inputTokenBudget - emptyPayloadTokens - 16);
          let workingDigests = reducedDigests;
          for (let pass = 0; pass < 4; pass += 1) {
            const counts = workingDigests.map((digest) => Math.max(1, estimateTextTokens(digest)));
            const totalCounts = counts.reduce((sum, count) => sum + count, 0);
            const perItemMin = Math.max(1, Math.floor(targetDigestTokens / workingDigests.length));
            workingDigests = workingDigests.map((digest, index) => {
              const proportional = Math.floor((counts[index] / totalCounts) * targetDigestTokens);
              const itemBudget = Math.max(1, Math.min(targetDigestTokens, proportional || perItemMin));
              return trimDigestToTokenBudget(digest, itemBudget);
            });
            finalReducePayload = buildReducePayload(workingDigests, finalBasePayload);
            const actualTokens = estimateTextTokens(JSON.stringify(finalReducePayload));
            if (actualTokens <= budget.inputTokenBudget) break;
            const excess = actualTokens - budget.inputTokenBudget;
            targetDigestTokens = Math.max(16, Math.floor(targetDigestTokens - excess - 32));
          }
          reducedDigests = workingDigests;
        }
        const finalData = await openAiChat(options, [
          {
            role: 'system',
            content: buildNoteDistillReducePrompt({
              ...buildSourcePayloadOptions({
                kind: 'blocks',
                blocks: reducedDigests.map((digest) => ({ text: digest })),
                text: '',
              }),
              batchCount: finalReducePayload.batchCount,
            }),
          },
          {
            role: 'user',
            content: JSON.stringify(finalReducePayload),
          },
        ], {
          responseFormat: { type: 'json_object' },
          temperature: 0.2,
          timeoutMs: NOTE_DISTILL_REQUEST_TIMEOUT_MS,
          signal: controller.signal,
        });
        assertNotAborted();
        const result = parseNoteDistillResponseWithTruncation(finalData);
        if (!result.text) {
          throw new Error('模型没有返回可用的提炼内容，请重试。');
        }
        return { ...result, meta };
      } catch (error) {
        if (controller.signal.aborted || isDistillCancelError(error)) {
          throw createDistillCancelledError();
        }
        throw error;
      } finally {
        if (typeof sender?.removeListener === 'function') {
          sender.removeListener('destroyed', onSenderDestroyed);
        } else if (typeof sender?.off === 'function') {
          sender.off('destroyed', onSenderDestroyed);
        }
        if (activeDistillControllers.get(controllerKey) === controller) {
          activeDistillControllers.delete(controllerKey);
        }
      }
    },

    async notes_distill_cancel({ requestId }, event) {
      const normalizedId = cleanString(requestId);
      if (!normalizedId) return false;
      const key = distillControllerKey(normalizedId, event);
      const controller = activeDistillControllers.get(key);
      if (!controller) return false;
      controller.abort();
      return true;
    },

    async ask_document_openai_compatible_stream({ requestId, options }, event) {
      const sender = event.sender;
      const controller = new AbortController();
      const key = `${sender.id}:${requestId}`;
      const onSenderDestroyed = () => controller.abort();
      if (typeof sender?.isDestroyed === 'function' && sender.isDestroyed()) {
        controller.abort();
      } else if (typeof sender?.once === 'function') {
        sender.once('destroyed', onSenderDestroyed);
      }
      const streamTimeoutMs = Number.isFinite(options?.timeoutMs) && options.timeoutMs > 0
        ? Math.trunc(options.timeoutMs)
        : QA_STREAM_TIMEOUT_MS;
      const safeSend = (payload) => {
        if (typeof sender?.isDestroyed === 'function' && sender.isDestroyed()) {
          controller.abort();
          return false;
        }
        sender?.send?.('paperquay:event', QA_STREAM_EVENT, payload);
        return true;
      };

      activeQaControllers.get(key)?.abort();
      activeQaControllers.set(key, controller);
      try {
        if (options?.synthesisMapReduce === true) {
          const synthesisResult = await runSynthesisMapReduce(
            options,
            controller.signal,
            (payload) => safeSend({ requestId, ...payload }),
          );
          if (synthesisResult) return synthesisResult;
        }
        if (options?.adaptiveRetrieval?.enabled === true) {
          const adaptiveContext = {
            ...(context?.appPaths ? { appPaths: context.appPaths } : {}),
            ...(context?.store ? { store: context.store } : {}),
            ...(context?.noteStore ? { noteStore: context.noteStore } : {}),
            ...(context?.ragStore ? { ragStore: context.ragStore } : {}),
            ...(context?.knowledgeService ? { knowledgeService: context.knowledgeService } : {}),
            ...(typeof store?.listRagDisabledPaperIds === 'function' ? { excludedRagKeys: () => excludedRagKeys() } : {}),
          };
          const result = await runAdaptiveQaLoop({
            options,
            context: adaptiveContext,
            signal: controller.signal,
            streamEvent: (payload) => safeSend({ requestId, ...payload }),
          });
          return result;
        }
        const response = await openAiChat(options, qaMessages(options), {
          stream: true,
          signal: controller.signal,
          timeoutMs: streamTimeoutMs,
        });

        if (!response.ok || !response.body) {
          const text = await response.text().catch(() => '');
          throw new Error(`HTTP ${response.status}: ${text}`);
        }

        let answer = '';
        const streamData = await readOpenAiStreamResponse(
          response,
          {
            apiMode: options?.apiMode,
            idleTimeoutMs: streamTimeoutMs,
            signal: controller.signal,
            allowEmpty: true,
          },
          {
            onTextDelta(delta) {
              answer += delta;
              safeSend({ requestId, kind: 'delta', text: delta });
            },
            onThinkingDelta(thinkingDelta) {
              options?.onThinkingDelta?.(thinkingDelta);
              safeSend({ requestId, kind: 'thinking_delta', text: thinkingDelta });
            },
          },
        );

        const streamToolCalls = typeof pickToolCalls === 'function' ? pickToolCalls(streamData) : [];
        if (!answer && streamToolCalls.length === 0) {
          const fallbackText = typeof pickChatText === 'function' ? pickChatText(streamData) : '';
          if (fallbackText) {
            answer = fallbackText;
            safeSend({ requestId, kind: 'delta', text: fallbackText });
          }
        }

        if (!answer.trim()) {
          throw new Error('模型未返回可用的问答内容。');
        }
        safeSend({ requestId, kind: 'done' });
        return answer;
      } catch (error) {
        if (!controller.signal.aborted) {
          const message = error instanceof Error ? error.message : String(error);
          safeSend({ requestId, kind: 'error', error: message });
        }
        throw error;
      } finally {
        if (typeof sender?.removeListener === 'function') {
          sender.removeListener('destroyed', onSenderDestroyed);
        }
        if (activeQaControllers.get(key) === controller) activeQaControllers.delete(key);
      }
    },

    async ask_document_openai_compatible_stream_cancel({ requestId }, event) {
      const key = `${event.sender.id}:${requestId}`;
      const controller = activeQaControllers.get(key);
      if (!controller) return false;
      controller.abort();
      return true;
    },

    /** @param {Record<string, any>} [payload] @param {any} [event] */
    async ai_embed_texts(payload, event) {
      const req = payload?.request && typeof payload.request === 'object' ? payload.request : (payload ?? {});
      const texts = Array.isArray(req?.texts)
        ? req.texts
        : (typeof req?.texts === 'string' ? [req.texts] : []);
      const embedding = req?.embedding ?? {};
      const requestId = cleanString(payload?.requestId)
        || cleanString(req?.requestId)
        || cleanString(embedding?.requestId);
      return runCancellableEmbedding({
        requestId,
        embedding,
        event,
        run: (embeddingWithSignal) => embedTexts(texts, embeddingWithSignal),
      });
    },

    /** @param {{ requestId?: string }} [payload] @param {any} [event] */
    async ai_cancel_embedding(payload, event) {
      const normalizedId = cleanString(payload?.requestId);
      if (!normalizedId) return { cancelled: false };
      const key = embeddingControllerKey(normalizedId, event);
      const controller = activeEmbeddingControllers.get(key);
      if (!controller) return { cancelled: false };
      controller.abort();
      return { cancelled: true };
    },

    async rag_embed_text({ request, requestId }, event) {
      const resolvedRequestId = cleanString(requestId)
        || cleanString(request?.requestId)
        || cleanString(request?.embedding?.requestId);
      const [embedding] = await runCancellableEmbedding({
        requestId: resolvedRequestId,
        embedding: request?.embedding,
        event,
        run: (embeddingWithSignal) => embedTexts([request.text], embeddingWithSignal),
      });
      return embedding ?? [];
    },

    async rag_embed_chunks({ request, requestId }, event) {
      const resolvedRequestId = cleanString(requestId)
        || cleanString(request?.requestId)
        || cleanString(request?.embedding?.requestId);
      const vectors = await runCancellableEmbedding({
        requestId: resolvedRequestId,
        embedding: request?.embedding,
        event,
        run: (embeddingWithSignal) => embedTexts(
          (request.chunks ?? []).map((chunk) => chunk.text),
          embeddingWithSignal,
        ),
      });
      return (request.chunks ?? []).map((chunk, index) => ({ ...chunk, embedding: vectors[index] ?? [] }));
    },

    async rag_test_embedding({ request }) {
      const embedding = request?.embedding ?? {};
      const startedAt = Date.now();
      const [vector] = await embedTexts(['PaperQuay embedding connectivity test'], {
        ...embedding,
        timeoutSeconds: Math.min(Math.max(Number(embedding.timeoutSeconds) || 30, 10), 60),
      });

      return {
        ok: Array.isArray(vector) && vector.length > 0,
        endpoint: embeddingsEndpoint(embedding.baseUrl ?? ''),
        model: typeof embedding.model === 'string' ? embedding.model : '',
        dimensions: Array.isArray(vector) ? vector.length : 0,
        latencyMs: Date.now() - startedAt,
      };
    },

    /** @param {Record<string, any>} [payload] */
    async rag_test_rerank_endpoint(payload) {
      const raw = payload?.options && typeof payload.options === 'object'
        ? payload.options
        : (payload?.request?.rerank && typeof payload.request.rerank === 'object'
          ? payload.request.rerank
          : (payload?.request && typeof payload.request === 'object'
            ? payload.request
            : (payload ?? {})));
      const resolved = resolveRerankSettings(appSettings, raw);
      return testRerankEndpoint({
        provider: resolved.provider,
        baseUrl: resolved.baseUrl,
        apiKey: resolved.apiKey,
        model: resolved.model,
        timeoutSeconds: raw?.timeoutSeconds,
        fetchImpl: context?.rerankFetchImpl ?? context?.fetchImpl,
      });
    },

    /** @param {Record<string, any>} [payload] */
    async rag_rerank_chunks(payload) {
      const req = payload?.request && typeof payload.request === 'object'
        ? payload.request
        : (payload?.options && typeof payload.options === 'object'
          ? payload.options
          : (payload ?? {}));
      const rawRerankConfig = req?.rerankConfig && typeof req.rerankConfig === 'object'
        ? req.rerankConfig
        : (req?.rerank && typeof req.rerank === 'object' ? req.rerank : {});
      const resolvedRerank = resolveRerankSettings(appSettings, rawRerankConfig);
      const llmFallbackConfig = resolveLlmFallbackConfig(
        req?.llmFallbackConfig ?? req?.llmFallback ?? null,
      );
      return rerankCandidates({
        query: typeof req?.query === 'string' ? req.query : '',
        candidates: Array.isArray(req?.candidates) ? req.candidates : [],
        topN: req?.topN ?? resolvedRerank.topN,
        rerankConfig: {
          ...rawRerankConfig,
          ...resolvedRerank,
        },
        llmFallbackConfig,
        timeoutMs: req?.timeoutMs,
        fetchImpl: context?.rerankFetchImpl ?? context?.fetchImpl,
        chatRequestImpl: context?.rerankChatRequestImpl ?? context?.chatRequestImpl,
      });
    },

    async rag_index_document({ request }) {
      await Promise.resolve(ragStore.indexDocument(request));
    },

    async rag_index_document_lexical(payload) {
      return runStructureWriteCommand('rag_index_document_lexical', payload, (request) =>
        Promise.resolve(ragStore.indexDocumentLexical(request)),
      );
    },

    async rag_attach_chunk_vectors({ request }) {
      return Promise.resolve(ragStore.attachChunkVectors(request));
    },

    async rag_report_document_index_failure({ request }) {
      await Promise.resolve(ragStore.reportFailure(request));
    },

    async rag_get_document_index_status({ request }) {
      return Promise.resolve(ragStore.getDocumentIndexStatus(request));
    },

    async rag_list_indexed_chunk_ids({ request }) {
      return Promise.resolve(ragStore.listIndexedChunkIds(request));
    },

    async rag_finalize_document_index(payload) {
      return runStructureWriteCommand('rag_finalize_document_index', payload, (request) =>
        Promise.resolve(ragStore.finalizeDocumentIndex(request)),
      );
    },

    async rag_list_index_statuses() {
      return Promise.resolve(ragStore.listIndexStatuses());
    },

    async rag_prepare_staged_rebuild({ request }) {
      return Promise.resolve(ragStore.prepareStagedRebuild(request));
    },

    async rag_stage_reused_chunks({ request }) {
      return Promise.resolve(ragStore.stageReusedChunks(request));
    },

    async rag_stage_embedded_chunks({ request }) {
      return Promise.resolve(ragStore.stageEmbeddedChunks(request));
    },

    async rag_commit_staged_rebuild(payload) {
      return runStructureWriteCommand('rag_commit_staged_rebuild', payload, (request) =>
        Promise.resolve(ragStore.commitStagedRebuild(request)),
      );
    },

    async rag_fail_staged_rebuild({ request }) {
      return Promise.resolve(ragStore.failStagedRebuild(request));
    },

    async rag_discard_staged_rebuild({ request }) {
      return Promise.resolve(ragStore.discardStagedRebuild(request));
    },

    async rag_stamp_extractor_version({ request }) {
      return Promise.resolve(ragStore.stampIndexExtractorVersion(request));
    },

    async rag_storage_stats() {
      return Promise.resolve(ragStore.storageStats());
    },

    async rag_compact_storage() {
      return Promise.resolve(ragStore.compactStorage());
    },

    async rag_retrieve_document_chunks({ request }) {
      return retrieveAllowedChunks(request);
    },

    async rag_get_chunk_context({ request }) {
      return getAllowedChunkContext(request);
    },

    /** @param {Record<string, any>} [payload] */
    async rag_estimate_document_overview(payload) {
      const req = payload?.request && typeof payload.request === 'object'
        ? payload.request
        : (payload?.options && typeof payload.options === 'object' ? payload.options : (payload ?? {}));
      const excluded = excludedRagKeys();
      for (const key of Array.isArray(req?.excludedDocumentKeys) ? req.excludedDocumentKeys : []) {
        excluded.add(key);
      }
      const resolvedLowReasoning = typeof req.overviewLowReasoning === 'boolean'
        ? req.overviewLowReasoning
        : appSettings?.getPublic?.()?.settings?.overviewLowReasoning === true;
      const estimateRequest = {
        ragStore,
        documentKey: req.documentKey,
        sourceType: req.sourceType,
        sourceRevision: req.sourceRevision !== undefined && req.sourceRevision !== null ? req.sourceRevision : undefined,
        expectedSourceSignature: req.expectedSourceSignature,
        granularity: req.granularity,
        docType: req.docType,
        modelKey: req.modelKey,
        overviewLowReasoning: resolvedLowReasoning,
        includeCompleted: req.includeCompleted === true,
        excludeRoles: req.excludeRoles,
        excludedDocumentKeys: [...excluded],
      };
      return estimateDocumentOverview(estimateRequest);
    },

    /** @param {Record<string, any>} [payload] */
    async rag_refresh_document_structure(payload) {
      const wrapped = Boolean(payload?.request && typeof payload.request === 'object');
      const rawReq = wrapped ? payload.request : (payload ?? {});
      if (isDocumentExcluded(rawReq.documentKey, excludedRagKeys())) {
        throw createCodedAiError(
          'RAG_DOCUMENT_EXCLUDED',
          `Document "${cleanString(rawReq.documentKey)}" is excluded from RAG (rag_enabled = 0).`,
        );
      }

      // Optional Tier 4 low-cost LLM TOC arbitration: ONLY when explicitly requested (`useAiArbitration: true`),
      // executed strictly outside `withPaperRagLock`.
      let effectivePayload = payload;
      let aiArbitrationMeta = null;
      if (rawReq.useAiArbitration === true) {
        const prepared = rawReq._structurePreExtracted === true
          ? payload
          : await prepareStructureRequestBeforeLock('rag_refresh_document_structure', payload);
        const preparedReq = wrapped ? prepared.request : prepared;
        const rawLlm = preparedReq?.llmConfig && typeof preparedReq.llmConfig === 'object'
          ? preparedReq.llmConfig
          : null;
        const resolvedLlm = resolveLlmFallbackConfig(rawLlm) ?? rawLlm;
        const chatFn = context?.overviewChatRequestImpl ?? context?.chatRequestImpl ?? openAiChat;
        const hasLlm = Boolean(
          (resolvedLlm && cleanString(resolvedLlm.baseUrl) && cleanString(resolvedLlm.model))
          || typeof context?.overviewChatRequestImpl === 'function'
          || typeof context?.chatRequestImpl === 'function',
        );
        if (hasLlm) {
          let candidates = Array.isArray(preparedReq.mineruHeadings) && preparedReq.mineruHeadings.length > 0
            ? preparedReq.mineruHeadings
            : [];
          if (candidates.length === 0 && typeof ragStore?.getDocumentOutlineTree === 'function') {
            try {
              const existingTree = await Promise.resolve(ragStore.getDocumentOutlineTree({
                documentKey: preparedReq.documentKey,
                ...(preparedReq.sourceType ? { sourceType: preparedReq.sourceType } : {}),
                limit: 500,
              }));
              if (Array.isArray(existingTree?.nodes) && existingTree.nodes.length > 0) {
                candidates = existingTree.nodes.map((n) => ({
                  title: n.title,
                  pageIndex: n.pageStart,
                  level: n.depth,
                }));
              }
            } catch {}
          }
          if (candidates.length >= 2) {
            const { windows } = chunkTitlesForTier4Arbitration(candidates);
            const windowOutputs = [];
            for (const win of windows) {
              const compactList = win.compactText || formatCompactTitleList(win.items, win.startIdx);
              const messages = [
                {
                  role: 'system',
                  content: [
                    'You are a document TOC structure arbiter. Given numbered heading candidates formatted as `idx|page|lineHeight|fontSize|title`, classify which candidates are real structural headings and assign their hierarchy depth `level` (1=Part/Chapter, 2=Section, 3=Subsection, up to 6).',
                    'Return compact JSON ONLY: {"entries":[{"idx":0,"level":1,"keep":true}, ...]}. Preserve exact `idx` values; do NOT invent new indices or rewrite titles.',
                  ].join('\n'),
                },
                { role: 'user', content: compactList },
              ];
              try {
                const resp = await chatFn(resolvedLlm || {}, messages, {
                  responseFormat: { type: 'json_object' },
                  timeoutMs: 60_000,
                  maxRetries: 0,
                });
                const rawText = pickChatText(resp);
                const parsedObj = parseStrictJsonObject(rawText);
                const arr = Array.isArray(parsedObj?.entries) ? parsedObj.entries : [];
                windowOutputs.push(arr);
              } catch {
                windowOutputs.push([]);
              }
            }
            const merged = mergeTier4WindowResults(windowOutputs, candidates);
            const verified = verifyTier4TocEntries(merged.entries, candidates, preparedReq.pageCount ?? null);
            aiArbitrationMeta = {
              aiArbitrationUsed: true,
              aiArbitrationAccepted: verified.ok,
              aiArbitrationVerifiedCount: verified.entries.length,
              aiArbitrationVerificationRate: verified.verificationRate,
              aiArbitrationReason: verified.reason,
            };
            if (verified.ok && verified.entries.length >= 2) {
              const arbitratedHeadings = verified.entries.map((entry) => ({
                ...(candidates[entry.idx] && typeof candidates[entry.idx] === 'object' ? candidates[entry.idx] : {}),
                title: entry.title,
                level: entry.depth,
                pageIndex: entry.pageStart,
              }));
              const nextReq = {
                ...preparedReq,
                mineruHeadings: arbitratedHeadings,
                printedToc: {
                  entries: verified.entries.map((entry) => ({
                    title: entry.title,
                    depth: entry.depth,
                    pageStart: entry.pageStart,
                    pageNumber: entry.pageStart + 1,
                    verified: true,
                  })),
                  verificationRate: verified.verificationRate,
                  source: 'tier4_ai_arbitration',
                },
              };
              effectivePayload = wrapped ? { ...prepared, request: nextReq } : nextReq;
            } else {
              effectivePayload = prepared;
            }
          } else {
            effectivePayload = prepared;
          }
        }
      }

      const refreshed = await runStructureWriteCommand('rag_refresh_document_structure', effectivePayload, (req) =>
        Promise.resolve(ragStore.refreshDocumentStructure({
          documentKey: req.documentKey,
          sourceType: req.sourceType,
          ...(req.sourceRevision !== undefined && req.sourceRevision !== null ? { sourceRevision: req.sourceRevision } : {}),
          ...(req.expectedSourceSignature ? { expectedSourceSignature: req.expectedSourceSignature } : {}),
          ...(req.expectedStructureFingerprint ? { expectedStructureFingerprint: req.expectedStructureFingerprint } : {}),
          ...(req.docType ? { docType: req.docType } : {}),
          ...(req.pdfOutline !== undefined ? { pdfOutline: req.pdfOutline } : {}),
          ...(req.mineruHeadings !== undefined ? { mineruHeadings: req.mineruHeadings } : {}),
          ...(req.tableBboxes !== undefined ? { tableBboxes: req.tableBboxes } : {}),
          ...(req.printedToc !== undefined ? { printedToc: req.printedToc } : {}),
          ...(req.tocPageRanges !== undefined ? { tocPageRanges: req.tocPageRanges } : {}),
          ...(req.pageCount !== undefined && req.pageCount !== null ? { pageCount: req.pageCount } : {}),
          ...(req.itemType ? { itemType: req.itemType } : {}),
          ...(req.isbn ? { isbn: req.isbn } : {}),
          ...(req.publisher ? { publisher: req.publisher } : {}),
          ...(req.institution ? { institution: req.institution } : {}),
          ...(req.reportNumber ? { reportNumber: req.reportNumber } : {}),
          ...(req.title ? { title: req.title } : {}),
        })),
      );
      return aiArbitrationMeta && refreshed && typeof refreshed === 'object'
        ? { ...refreshed, ...aiArbitrationMeta }
        : refreshed;
    },

    /** @param {Record<string, any>} [payload] @param {any} [event] */
    async rag_generate_document_overview(payload, event) {
      const req = payload?.request && typeof payload.request === 'object'
        ? payload.request
        : (payload?.options && typeof payload.options === 'object' ? payload.options : (payload ?? {}));
      const requestId = cleanString(payload?.requestId) || cleanString(req?.requestId) || crypto.randomUUID();
      const rawLlm = req?.llmConfig && typeof req.llmConfig === 'object'
        ? req.llmConfig
        : (req?.options && typeof req.options === 'object' ? req.options : {});
      const llmConfig = resolveLlmFallbackConfig(rawLlm) ?? rawLlm;
      const excluded = excludedRagKeys();
      for (const key of Array.isArray(req?.excludedDocumentKeys) ? req.excludedDocumentKeys : []) {
        excluded.add(key);
      }

      const sender = event?.sender;
      const controller = new AbortController();
      const onSenderDestroyed = () => controller.abort();
      if (typeof sender?.isDestroyed === 'function' && sender.isDestroyed()) {
        controller.abort();
      } else if (typeof sender?.once === 'function') {
        sender.once('destroyed', onSenderDestroyed);
      }

      const safeEmitProgress = (progress) => {
        if (!sender) return;
        if (typeof sender.isDestroyed === 'function' && sender.isDestroyed()) {
          controller.abort();
          return;
        }
        sender.send?.('paperquay:event', OVERVIEW_PROGRESS_EVENT, {
          requestId,
          documentKey: cleanString(req.documentKey),
          ...progress,
        });
      };

      const rawConcurrency = req.concurrency !== undefined && req.concurrency !== null
        ? req.concurrency
        : appSettings?.getPublic?.()?.settings?.overviewConcurrency;
      const resolvedConcurrency = normalizeOverviewConcurrency(rawConcurrency);
      const resolvedLowReasoning = typeof req.overviewLowReasoning === 'boolean'
        ? req.overviewLowReasoning
        : appSettings?.getPublic?.()?.settings?.overviewLowReasoning === true;

      try {
        const generationRequest = {
          ragStore,
          documentKey: req.documentKey,
          sourceType: req.sourceType,
          sourceRevision: req.sourceRevision !== undefined && req.sourceRevision !== null ? req.sourceRevision : undefined,
          expectedSourceSignature: req.expectedSourceSignature,
          expectedStructureFingerprint: req.expectedStructureFingerprint,
          granularity: req.granularity,
          docType: req.docType,
          synthesisMode: req.synthesisMode,
          targetChapterIds: Array.isArray(req.targetChapterIds) ? req.targetChapterIds : undefined,
          paperTitle: req.paperTitle,
          llmConfig,
          modelKey: req.modelKey ?? llmConfig?.model,
          responseLanguage: req.responseLanguage,
          concurrency: resolvedConcurrency,
          overviewLowReasoning: resolvedLowReasoning,
          forceRegenerate: req.forceRegenerate === true,
          requestId,
          signal: controller.signal,
          onProgress: safeEmitProgress,
          excludedDocumentKeys: [...excluded],
          excludeRoles: req.excludeRoles,
          timeoutMs: req.timeoutMs,
          chatRequestImpl: context?.overviewChatRequestImpl ?? context?.chatRequestImpl,
        };
        return await generateDocumentOverview(generationRequest);
      } finally {
        if (typeof sender?.removeListener === 'function') {
          sender.removeListener('destroyed', onSenderDestroyed);
        } else if (typeof sender?.off === 'function') {
          sender.off('destroyed', onSenderDestroyed);
        }
      }
    },

    /** @param {Record<string, any>} [payload] */
    async rag_pause_document_overview(payload) {
      const req = payload?.request && typeof payload.request === 'object' ? payload.request : (payload ?? {});
      const requestId = cleanString(payload?.requestId) || cleanString(req?.requestId);
      const documentKey = cleanString(payload?.documentKey) || cleanString(req?.documentKey);
      const sourceType = cleanString(payload?.sourceType) || cleanString(req?.sourceType);
      return pauseDocumentOverview({
        ...(requestId ? { requestId } : {}),
        ...(documentKey ? { documentKey } : {}),
        ...(sourceType ? { sourceType } : {}),
      });
    },

    /** @param {Record<string, any>} [payload] */
    async rag_get_document_overview(payload) {
      const req = payload?.request && typeof payload.request === 'object' ? payload.request : (payload ?? {});
      const excluded = excludedRagKeys();
      for (const key of Array.isArray(req?.excludedDocumentKeys) ? req.excludedDocumentKeys : []) {
        excluded.add(key);
      }
      return getDocumentOverview({
        ragStore,
        documentKey: req.documentKey,
        sourceType: req.sourceType,
        excludeRoles: req.excludeRoles,
        excludedDocumentKeys: [...excluded],
      });
    },

    /** @param {Record<string, any>} [payload] */
    async rag_export_overview_to_note(payload) {
      const req = payload?.request && typeof payload.request === 'object' ? payload.request : (payload ?? {});
      const excluded = excludedRagKeys();
      for (const key of Array.isArray(req?.excludedDocumentKeys) ? req.excludedDocumentKeys : []) {
        excluded.add(key);
      }
      // Strictly writes to PaperQuay SQLite noteStore ONLY (ADR-0002) — never touches noteVault.
      return exportOverviewToNote({
        ragStore,
        noteStore,
        paperId: req.paperId,
        paperTitle: req.paperTitle,
        documentKey: req.documentKey,
        sourceType: req.sourceType,
        locale: req.locale,
        folderId: req.folderId,
        tags: req.tags,
        scope: req.scope,
        existingNoteId: req.existingNoteId,
        mode: req.mode,
        excludedDocumentKeys: [...excluded],
      });
    },

    /** @param {Record<string, any>} [payload] */
    async rag_get_document_outline_tree(payload) {
      const req = payload?.request && typeof payload.request === 'object' ? payload.request : (payload ?? {});
      const excluded = excludedRagKeys();
      for (const key of Array.isArray(req?.excludedDocumentKeys) ? req.excludedDocumentKeys : []) {
        excluded.add(key);
      }
      const emptyOutline = {
        document: null,
        nodes: [],
        totalCount: 0,
        hasMore: false,
        nextOffset: null,
        structureSource: 'none',
        structureConfidence: 0,
        isLongDocument: false,
        outlinePreferred: false,
        pageCount: 0,
        docType: 'paper',
      };
      if (isDocumentExcluded(req?.documentKey, excluded)) {
        return { ...emptyOutline, structureSource: 'excluded', excluded: true };
      }
      if (!ragStore || typeof ragStore.getDocumentOutlineTree !== 'function') {
        return { ...emptyOutline, structureSource: 'unavailable' };
      }
      const result = await Promise.resolve(ragStore.getDocumentOutlineTree({
        ...req,
        excludedDocumentKeys: [...excluded],
      }));
      if (isDocumentExcluded(req?.documentKey, excludedRagKeys())) {
        return { ...emptyOutline, structureSource: 'excluded', excluded: true };
      }
      return result ?? emptyOutline;
    },

    /** @param {Record<string, any>} [payload] */
    async rag_set_long_doc_override(payload) {
      const req = payload?.request && typeof payload.request === 'object' ? payload.request : (payload ?? {});
      const excluded = excludedRagKeys();
      if (isDocumentExcluded(req?.documentKey, excluded)) {
        throw createCodedAiError(
          'RAG_DOCUMENT_EXCLUDED',
          `Document "${cleanString(req?.documentKey)}" is excluded from RAG (rag_enabled = 0).`,
        );
      }
      if (!ragStore || typeof ragStore.setDocumentLongDocOverride !== 'function') {
        return {
          ok: false,
          supported: false,
          documentKey: cleanString(req?.documentKey),
          sourceType: cleanString(req?.sourceType) || 'mineru-markdown',
          override: req?.override ?? null,
        };
      }
      return Promise.resolve(ragStore.setDocumentLongDocOverride({
        documentKey: req.documentKey,
        ...(req.sourceType ? { sourceType: req.sourceType } : {}),
        override: req.override,
      }));
    },

  };

  for (const structureCmd of [
    'rag_index_document_lexical',
    'rag_finalize_document_index',
    'rag_commit_staged_rebuild',
    'rag_refresh_document_structure',
  ]) {
    if (typeof commands[structureCmd] === 'function') {
      commands[structureCmd].prepareBeforeLock = (payload) =>
        prepareStructureRequestBeforeLock(structureCmd, payload);
    }
  }

  return commands;
}

module.exports = {
  OVERVIEW_PROGRESS_EVENT,
  PROMPT_REGISTRY,
  SUMMARY_PROMPT_VERSION,
  createAiCommands,
  runSynthesisMapReduce,
  buildAcademicTranslationPrompt,
  buildBatchTranslationPrompt,
  buildBlockReparseSystemPrompt,
  buildBlockReparseUserContent,
  buildHtmlVisualQaPrompt,
  buildMarkdownQaPrompt,
  buildMetadataExtractionPrompt,
  buildNoteDistillMapPrompt,
  buildNoteDistillPrompt,
  buildNoteDistillReducePrompt,
  buildPaperSummaryPrompt,
  buildTitleTranslationPrompt,
  cleanTranslationText,
  isChatOutputTruncated,
  mapWithConcurrency,
  normalizeExtractedMetadata,
  parseAndNormalizeSummaryResponse,
  parseNoteDistillResponse,
  parseTranslationBatchOutput,
  qaMessages,
  resetTranslationRateLimitState,
  sanitizeAiReparsedOutput,
  trimSummaryDocumentForContextWindow,
  waitForTranslationRateLimit,
};
