import {
  AI_REPAIR_CONCURRENCY_DEFAULT,
  AI_REPAIR_CONCURRENCY_MAX,
  AI_REPAIR_CONCURRENCY_MIN,
} from '../../shared/appSettingsContract.cjs';

export interface AiRepairBatchTarget {
  blockId: string;
  pageIndex: number;
  blockIndex: number;
}

export interface AiRepairSuccessEntry<T extends AiRepairBatchTarget> {
  block: T;
  reparsedText: string;
}

export interface AiRepairFailureEntry<T extends AiRepairBatchTarget> {
  block: T;
  message: string;
  fatal?: boolean;
}

export interface AiRepairBatchProgress {
  completed: number;
  succeeded: number;
  failed: number;
  inFlight: number;
  total: number;
  savedCount: number;
  rateLimited: boolean;
  effectiveConcurrency?: number;
}

export interface AiRepairBatchResult<T extends AiRepairBatchTarget> {
  total: number;
  succeeded: Array<AiRepairSuccessEntry<T>>;
  failed: Array<AiRepairFailureEntry<T>>;
  cancelled: boolean;
  abortedFatalReason: string;
  rateLimited: boolean;
}

export interface RunAiRepairBatchOptions<T extends AiRepairBatchTarget> {
  targets: readonly T[];
  concurrency?: number;
  flushBatchSize?: number;
  flushIntervalMs?: number;
  rateLimitBackoffMs?: number;
  maxRateLimitRetries?: number;
  signal?: AbortSignal;
  repairBlock: (block: T, signal: AbortSignal) => Promise<string>;
  flushOverrides: (entries: Array<AiRepairSuccessEntry<T>>) => Promise<void>;
  onProgress?: (progress: AiRepairBatchProgress) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export const DEFAULT_AI_REPAIR_CONCURRENCY = AI_REPAIR_CONCURRENCY_DEFAULT;
export const MIN_AI_REPAIR_CONCURRENCY = AI_REPAIR_CONCURRENCY_MIN;
export const MAX_AI_REPAIR_CONCURRENCY = AI_REPAIR_CONCURRENCY_MAX;
export const MAX_AI_REPAIR_RATE_LIMIT_RETRIES = 3;
export const MIN_AI_REPAIR_RETRY_AFTER_MS = 500;
export const MAX_AI_REPAIR_RETRY_AFTER_MS = 30_000;
export const DEFAULT_AI_REPAIR_CROP_MAX_BYTES = 24 * 1024 * 1024;
export const DEFAULT_AI_REPAIR_CROP_PAGE_WINDOW = 4;

const DEFAULT_FLUSH_BATCH_SIZE = 3;
const DEFAULT_FLUSH_INTERVAL_MS = 1500;
const DEFAULT_RATE_LIMIT_BACKOFF_MS = 2000;

const CANCELLED_MESSAGE_PATTERN = /BLOCK_REPARSE_CANCELLED|AGENT_MODEL_ABORTED|aborted/i;
const RATE_LIMIT_MESSAGE_PATTERN =
  /\bHTTP\s*429\b|\b429\b.*(?:rate|limit|quota|too many)|too many requests|rate[- ]?limit/i;

const FATAL_ERROR_PATTERNS: readonly RegExp[] = [
  /\bHTTP\s*(?:401|403)\b/i,
  /\b(?:401|403)\b.*(?:unauthorized|forbidden|invalid[\s_-]*api[\s_-]*key|auth|permission|denied|token|credential)/i,
  /\binvalid[\s_-]*api[\s_-]*key\b/i,
  /\bunauthorized\b/i,
  /\bforbidden\b/i,
  /image\s+input\s+not\s+supported/i,
  /does\s+not\s+support\s+vision/i,
  /vision\s+(?:is\s+)?not\s+supported/i,
  /unsupported\s+image/i,
  /未启用视觉/,
  /请先在设置中配置/,
  /解析版本已变化或存储尚未就绪/,
];

interface QueuedTarget<T extends AiRepairBatchTarget> {
  block: T;
  retryCount: number;
}

function extractErrorHttpStatus(error: unknown): number | null {
  if (!error || typeof error !== 'object') {
    return null;
  }
  const record = error as { httpStatus?: unknown; status?: unknown };
  const raw = typeof record.httpStatus === 'number'
    ? record.httpStatus
    : typeof record.status === 'number'
      ? record.status
      : Number.NaN;
  return Number.isInteger(raw) && raw > 0 ? raw : null;
}

export function extractAiRepairRetryAfterMs(error: unknown): number | null {
  if (!error || typeof error !== 'object') {
    return null;
  }
  const raw = (error as { retryAfterMs?: unknown }).retryAfterMs;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return null;
  }
  return Math.min(
    MAX_AI_REPAIR_RETRY_AFTER_MS,
    Math.max(MIN_AI_REPAIR_RETRY_AFTER_MS, Math.round(raw)),
  );
}

function extractErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message || error.name || '未知错误';
  }
  if (typeof error === 'string') {
    return error;
  }
  if (error && typeof error === 'object' && 'message' in error) {
    const maybeMessage = (error as { message?: unknown }).message;
    if (typeof maybeMessage === 'string' && maybeMessage) {
      return maybeMessage;
    }
  }
  return String(error ?? '');
}

function extractErrorName(error: unknown): string {
  if (error instanceof Error) {
    return error.name || '';
  }
  if (error && typeof error === 'object' && 'name' in error) {
    const maybeName = (error as { name?: unknown }).name;
    return typeof maybeName === 'string' ? maybeName : '';
  }
  return '';
}

function extractErrorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) {
    const maybeCode = (error as { code?: unknown }).code;
    return typeof maybeCode === 'string' ? maybeCode : '';
  }
  return '';
}

function createAbortError(message = 'BLOCK_REPARSE_CANCELLED'): Error {
  const error = new Error(message) as Error & { code?: string };
  error.name = 'AbortError';
  error.code = 'BLOCK_REPARSE_CANCELLED';
  return error;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function normalizePositiveInt(value: unknown, fallback: number): number {
  const numeric = typeof value === 'number' ? value : Number.NaN;
  if (!Number.isFinite(numeric) || numeric < 1) {
    return fallback;
  }
  return Math.floor(numeric);
}

function normalizeNonNegativeMs(value: unknown, fallback: number): number {
  const numeric = typeof value === 'number' ? value : Number.NaN;
  if (!Number.isFinite(numeric) || numeric < 0) {
    return fallback;
  }
  return numeric;
}

export function clampAiRepairConcurrency(
  value: unknown,
  fallback = DEFAULT_AI_REPAIR_CONCURRENCY,
): number {
  const numeric =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value.trim())
        : Number.NaN;

  if (!Number.isFinite(numeric)) {
    return fallback;
  }

  return Math.min(
    MAX_AI_REPAIR_CONCURRENCY,
    Math.max(MIN_AI_REPAIR_CONCURRENCY, Math.round(numeric)),
  );
}

export function orderAiRepairTargets<T extends AiRepairBatchTarget>(
  targets: readonly T[],
): T[] {
  return targets
    .map((target, originalIndex) => ({ target, originalIndex }))
    .sort((left, right) => {
      if (left.target.pageIndex !== right.target.pageIndex) {
        return left.target.pageIndex - right.target.pageIndex;
      }
      if (left.target.blockIndex !== right.target.blockIndex) {
        return left.target.blockIndex - right.target.blockIndex;
      }
      return left.originalIndex - right.originalIndex;
    })
    .map(({ target }) => target);
}

export function isCancelledAiRepairError(error: unknown): boolean {
  const name = extractErrorName(error);
  if (name === 'TimeoutError') {
    return false;
  }
  if (name === 'AbortError') {
    return true;
  }

  const code = extractErrorCode(error);
  if (code === 'BLOCK_REPARSE_CANCELLED' || code === 'ABORT_ERR') {
    return true;
  }

  const message = extractErrorMessage(error);
  if (/AGENT_MODEL_TIMEOUT/.test(message)) {
    return false;
  }
  return CANCELLED_MESSAGE_PATTERN.test(message);
}

export function isRateLimitAiRepairError(error: unknown): boolean {
  if (isCancelledAiRepairError(error)) {
    return false;
  }
  if (extractErrorHttpStatus(error) === 429) {
    return true;
  }
  return RATE_LIMIT_MESSAGE_PATTERN.test(extractErrorMessage(error));
}

export function isFatalAiRepairError(error: unknown): boolean {
  if (isCancelledAiRepairError(error) || isRateLimitAiRepairError(error)) {
    return false;
  }
  const status = extractErrorHttpStatus(error);
  if (status === 401 || status === 403) {
    return true;
  }
  const message = extractErrorMessage(error);
  return FATAL_ERROR_PATTERNS.some((pattern) => pattern.test(message));
}

function compareTargets(left: AiRepairBatchTarget, right: AiRepairBatchTarget): number {
  if (left.pageIndex !== right.pageIndex) {
    return left.pageIndex - right.pageIndex;
  }
  return left.blockIndex - right.blockIndex;
}

export async function runAiRepairBatch<T extends AiRepairBatchTarget>(
  options: RunAiRepairBatchOptions<T>,
): Promise<AiRepairBatchResult<T>> {
  const {
    targets,
    concurrency,
    flushBatchSize,
    flushIntervalMs,
    rateLimitBackoffMs,
    maxRateLimitRetries,
    signal,
    repairBlock,
    flushOverrides,
    onProgress,
    sleep,
  } = options;

  if (targets.length === 0) {
    return {
      total: 0,
      succeeded: [],
      failed: [],
      cancelled: false,
      abortedFatalReason: '',
      rateLimited: false,
    };
  }

  const orderedTargets = orderAiRepairTargets(targets);
  const total = orderedTargets.length;

  if (signal?.aborted) {
    return {
      total,
      succeeded: [],
      failed: [],
      cancelled: true,
      abortedFatalReason: '',
      rateLimited: false,
    };
  }

  const effectiveFlushBatchSize = normalizePositiveInt(flushBatchSize, DEFAULT_FLUSH_BATCH_SIZE);
  const effectiveFlushIntervalMs = normalizeNonNegativeMs(
    flushIntervalMs,
    DEFAULT_FLUSH_INTERVAL_MS,
  );
  const effectiveRateLimitBackoffMs = normalizeNonNegativeMs(
    rateLimitBackoffMs,
    DEFAULT_RATE_LIMIT_BACKOFF_MS,
  );
  const effectiveMaxRateLimitRetries =
    typeof maxRateLimitRetries === 'number' && Number.isFinite(maxRateLimitRetries) && maxRateLimitRetries >= 0
      ? Math.floor(maxRateLimitRetries)
      : MAX_AI_REPAIR_RATE_LIMIT_RETRIES;
  const sleepFn = sleep ?? defaultSleep;

  const targetConcurrency = clampAiRepairConcurrency(concurrency);
  let effectiveConcurrency = targetConcurrency;
  let rateLimited = false;
  let rateLimitEpoch = 0;
  let consecutiveSuccesses = 0;
  let cancelled = false;
  let abortedFatalReason = '';
  let inFlight = 0;
  let flushingCount = 0;
  let cooldownUntil = 0;
  let lastFlushAt = Date.now();
  let nextTargetIndex = 0;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;

  const retryQueue: Array<QueuedTarget<T>> = [];
  const pendingFlush: Array<AiRepairSuccessEntry<T>> = [];
  const succeeded: Array<AiRepairSuccessEntry<T>> = [];
  const failed: Array<AiRepairFailureEntry<T>> = [];

  const batchController = new AbortController();
  const activeTasks = new Set<Promise<void>>();
  let flushChain: Promise<void> = Promise.resolve();

  let wakeResolver: (() => void) | null = null;
  const notifyWake = () => {
    if (wakeResolver) {
      const resolve = wakeResolver;
      wakeResolver = null;
      resolve();
    }
  };
  const waitForWake = (): Promise<void> =>
    new Promise<void>((resolve) => {
      wakeResolver = resolve;
    });

  const clearFlushTimer = () => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  };

  const emitProgress = () => {
    if (!onProgress) {
      return;
    }
    onProgress({
      completed: succeeded.length + pendingFlush.length + flushingCount + failed.length,
      succeeded: succeeded.length,
      failed: failed.length,
      inFlight,
      total,
      savedCount: succeeded.length,
      rateLimited,
      effectiveConcurrency,
    });
  };

  const triggerFatalAbort = (reason: string) => {
    clearFlushTimer();
    if (!abortedFatalReason) {
      abortedFatalReason = reason || '批量修复发生致命错误';
    }
    batchController.abort();
  };

  const enqueueFlushBatch = (batch: Array<AiRepairSuccessEntry<T>>): Promise<void> => {
    clearFlushTimer();
    flushingCount += batch.length;
    lastFlushAt = Date.now();

    const task = flushChain.then(async () => {
      try {
        await flushOverrides([...batch]);
        flushingCount -= batch.length;
        succeeded.push(...batch);
        lastFlushAt = Date.now();
        emitProgress();
      } catch (error) {
        const message = extractErrorMessage(error) || '保存修复结果失败';
        flushingCount -= batch.length;
        for (const entry of batch) {
          failed.push({
            block: entry.block,
            message,
            fatal: true,
          });
        }
        triggerFatalAbort(message);
        emitProgress();
      }
    });

    flushChain = task;
    return task;
  };

  const scheduleFlushTimer = () => {
    if (
      flushTimer !== null ||
      pendingFlush.length === 0 ||
      batchController.signal.aborted ||
      effectiveFlushIntervalMs <= 0
    ) {
      return;
    }
    flushTimer = setTimeout(() => {
      flushTimer = null;
      if (pendingFlush.length === 0 || batchController.signal.aborted) {
        return;
      }
      const batch = pendingFlush.splice(0, pendingFlush.length);
      void enqueueFlushBatch(batch);
    }, effectiveFlushIntervalMs);
  };

  const maybeEnqueueFlush = (): Promise<void> | null => {
    if (pendingFlush.length === 0) {
      clearFlushTimer();
      return null;
    }
    const elapsedMs = Date.now() - lastFlushAt;
    if (pendingFlush.length < effectiveFlushBatchSize && elapsedMs < effectiveFlushIntervalMs) {
      scheduleFlushTimer();
      return null;
    }
    const batch = pendingFlush.splice(0, pendingFlush.length);
    return enqueueFlushBatch(batch);
  };

  const flushRemaining = async (): Promise<void> => {
    clearFlushTimer();
    if (pendingFlush.length > 0) {
      const batch = pendingFlush.splice(0, pendingFlush.length);
      await enqueueFlushBatch(batch);
      return;
    }
    await flushChain;
  };

  const hasPendingWork = (): boolean =>
    retryQueue.length > 0 || nextTargetIndex < orderedTargets.length;

  const dequeueNext = (): QueuedTarget<T> | null => {
    if (retryQueue.length > 0) {
      return retryQueue.shift() ?? null;
    }
    if (nextTargetIndex < orderedTargets.length) {
      const block = orderedTargets[nextTargetIndex];
      nextTargetIndex += 1;
      return { block, retryCount: 0 };
    }
    return null;
  };

  const enqueueRetry = (block: T, retryCount: number) => {
    retryQueue.push({ block, retryCount });
    retryQueue.sort((left, right) => compareTargets(left.block, right.block));
  };

  const runSingleBlock = async (item: QueuedTarget<T>, launchEpoch: number): Promise<void> => {
    let flushPromise: Promise<void> | null = null;
    try {
      const rawText = await repairBlock(item.block, batchController.signal);
      inFlight -= 1;

      const trimmedText = typeof rawText === 'string' ? rawText.trim() : '';
      if (!trimmedText) {
        if (!batchController.signal.aborted) {
          failed.push({
            block: item.block,
            message: 'AI 返回内容为空',
          });
        }
        emitProgress();
        return;
      }

      // AIMD additive increase: only count non-429 successes dispatched in the current epoch.
      if (launchEpoch === rateLimitEpoch && effectiveConcurrency < targetConcurrency) {
        consecutiveSuccesses += 1;
        if (consecutiveSuccesses >= effectiveConcurrency * 2) {
          effectiveConcurrency = Math.min(targetConcurrency, effectiveConcurrency + 1);
          consecutiveSuccesses = 0;
        }
      }

      pendingFlush.push({
        block: item.block,
        reparsedText: trimmedText,
      });
      emitProgress();
      flushPromise = maybeEnqueueFlush();
    } catch (error) {
      inFlight -= 1;

      if (isCancelledAiRepairError(error)) {
        if (!abortedFatalReason) {
          cancelled = true;
          clearFlushTimer();
          batchController.abort();
        }
        emitProgress();
        return;
      }

      if (isRateLimitAiRepairError(error)) {
        rateLimited = true;
        rateLimitEpoch += 1;
        consecutiveSuccesses = 0;
        effectiveConcurrency = Math.max(
          MIN_AI_REPAIR_CONCURRENCY,
          Math.floor(effectiveConcurrency / 2),
        );

        const structuredRetryAfterMs = extractAiRepairRetryAfterMs(error);
        const delayMs = structuredRetryAfterMs !== null
          ? structuredRetryAfterMs
          : effectiveRateLimitBackoffMs * (2 ** item.retryCount);
        cooldownUntil = Math.max(cooldownUntil, Date.now() + delayMs);
        if (item.retryCount < effectiveMaxRateLimitRetries) {
          enqueueRetry(item.block, item.retryCount + 1);
          emitProgress();
          return;
        }

        failed.push({
          block: item.block,
          message: extractErrorMessage(error) || '接口限流（429）',
        });
        emitProgress();
        return;
      }

      const message = extractErrorMessage(error) || '修复失败';
      if (isFatalAiRepairError(error)) {
        failed.push({
          block: item.block,
          message,
          fatal: true,
        });
        triggerFatalAbort(message);
        emitProgress();
        return;
      }

      failed.push({
        block: item.block,
        message,
      });
      emitProgress();
      return;
    }

    if (flushPromise) {
      await flushPromise;
    }
  };

  const onExternalAbort = () => {
    cancelled = true;
    clearFlushTimer();
    batchController.abort();
  };

  const onBatchAbort = () => {
    clearFlushTimer();
    notifyWake();
  };

  signal?.addEventListener('abort', onExternalAbort, { once: true });
  batchController.signal.addEventListener('abort', onBatchAbort, { once: true });

  try {
    while (!batchController.signal.aborted && (hasPendingWork() || activeTasks.size > 0)) {
      if (hasPendingWork() && inFlight < effectiveConcurrency) {
        if (cooldownUntil > 0) {
          const targetUntil = cooldownUntil;
          const waitMs = targetUntil - Date.now();
          if (waitMs > 0) {
            try {
              await sleepFn(waitMs, batchController.signal);
            } catch (error) {
              if (batchController.signal.aborted || isCancelledAiRepairError(error)) {
                if (!abortedFatalReason) {
                  cancelled = true;
                }
                batchController.abort();
                break;
              }
              throw error;
            }
          }
          if (cooldownUntil === targetUntil) {
            cooldownUntil = 0;
          }
          continue;
        }

        const item = dequeueNext();
        if (item) {
          inFlight += 1;
          const launchEpoch = rateLimitEpoch;
          emitProgress();

          const task = runSingleBlock(item, launchEpoch).finally(() => {
            activeTasks.delete(task);
            notifyWake();
          });
          activeTasks.add(task);
          continue;
        }
      }

      if (activeTasks.size > 0) {
        await waitForWake();
      } else {
        break;
      }
    }

    if (activeTasks.size > 0) {
      await Promise.allSettled(activeTasks);
    }

    await flushRemaining();
  } finally {
    clearFlushTimer();
    signal?.removeEventListener('abort', onExternalAbort);
    batchController.signal.removeEventListener('abort', onBatchAbort);
  }

  return {
    total,
    succeeded,
    failed,
    cancelled,
    abortedFatalReason,
    rateLimited,
  };
}

export interface AiRepairPageCropSchedulerOptions<T extends AiRepairBatchTarget> {
  targets: readonly T[];
  loadPageCrops: (
    pageIndex: number,
    pageBlocks: readonly T[],
    signal: AbortSignal,
  ) => Promise<Map<string, string>>;
  loadFallbackCrop?: (block: T, signal: AbortSignal) => Promise<string | null>;
  maxBytes?: number;
  estimatedBytesPerBlock?: number;
  maxActivePages?: number;
  signal: AbortSignal;
}

export interface AiRepairPageCropSchedulerStats {
  activePages: number;
  retainedBytes: number;
  reservedInFlightBytes: number;
  peakInFlightPlusRetained: number;
  evictedPages: number;
  peakActivePages: number;
  peakRetainedBytes: number;
}

export interface AiRepairPageCropScheduler<T extends AiRepairBatchTarget> {
  resolveCrop: (block: T, signal: AbortSignal) => Promise<string | null>;
  dispose: () => void;
  getStats: () => AiRepairPageCropSchedulerStats;
}

interface PageCropCacheEntry {
  promise: Promise<Map<string, string>>;
  crops: Map<string, string> | null;
  bytes: number;
  loadingIds: Set<string>;
  claimedIds: Set<string>;
  evictedForBudgetIds: Set<string>;
}

const UNOBSERVED_INITIAL_CHUNK_CAP = 4;

function estimateCropBytes(dataUrl: string): number {
  return typeof dataUrl === 'string' ? dataUrl.length : 0;
}

/**
 * Page-window + byte-budget crop scheduler with per-page reference-count eviction.
 *
 * Ensures multi-hundred-block AI visual repair runs share a single PDF page decode
 * across blocks on the same page while bounding retained base64 memory (default 24MB
 * across up to 4 active pages) and evicting each block/page immediately once consumed.
 */
export function createAiRepairPageCropScheduler<T extends AiRepairBatchTarget>(
  options: AiRepairPageCropSchedulerOptions<T>,
): AiRepairPageCropScheduler<T> {
  const {
    targets,
    loadPageCrops,
    loadFallbackCrop,
    signal: batchSignal,
  } = options;

  const maxBytes =
    typeof options.maxBytes === 'number' && Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? Math.floor(options.maxBytes)
      : DEFAULT_AI_REPAIR_CROP_MAX_BYTES;
  const maxActivePages =
    typeof options.maxActivePages === 'number' && Number.isFinite(options.maxActivePages) && options.maxActivePages >= 1
      ? Math.floor(options.maxActivePages)
      : DEFAULT_AI_REPAIR_CROP_PAGE_WINDOW;

  const blocksByPage = new Map<number, T[]>();
  const remainingByPage = new Map<number, number>();
  for (const block of targets) {
    const group = blocksByPage.get(block.pageIndex);
    if (group) {
      group.push(block);
    } else {
      blocksByPage.set(block.pageIndex, [block]);
    }
    remainingByPage.set(block.pageIndex, (remainingByPage.get(block.pageIndex) ?? 0) + 1);
  }

  const pageEntries = new Map<number, PageCropCacheEntry>();
  let estimatedBlockBytes = normalizePositiveInt(options.estimatedBytesPerBlock, 512 * 1024);
  let hasObservedCropSize = typeof options.estimatedBytesPerBlock === 'number' &&
    Number.isFinite(options.estimatedBytesPerBlock) && options.estimatedBytesPerBlock >= 1;
  const getEffectiveEstimate = () => (
    hasObservedCropSize
      ? estimatedBlockBytes
      : Math.max(estimatedBlockBytes, Math.min(1024 * 1024, maxBytes))
  );
  let reservedInFlightBytes = 0;
  let peakInFlightPlusRetained = 0;
  const consumedBlockIds = new Set<string>();
  const waiters = new Set<() => void>();
  let totalRetainedBytes = 0;
  let evictedPages = 0;
  let peakActivePages = 0;
  let peakRetainedBytes = 0;
  let disposed = false;

  const notifyWaiters = () => {
    for (const wake of [...waiters]) {
      waiters.delete(wake);
      wake();
    }
  };

  const waitForBudgetRelease = (requestSignal: AbortSignal): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (disposed || batchSignal.aborted || requestSignal.aborted) {
        reject(createAbortError());
        return;
      }
      const onWake = () => {
        cleanup();
        resolve();
      };
      const onAbort = () => {
        cleanup();
        reject(createAbortError());
      };
      const cleanup = () => {
        waiters.delete(onWake);
        batchSignal.removeEventListener('abort', onAbort);
        requestSignal.removeEventListener('abort', onAbort);
      };
      waiters.add(onWake);
      batchSignal.addEventListener('abort', onAbort, { once: true });
      requestSignal.addEventListener('abort', onAbort, { once: true });
    });

  const canStartChunk = () => {
    if (pageEntries.size === 0 && reservedInFlightBytes === 0 && totalRetainedBytes === 0) return true;
    return pageEntries.size < maxActivePages &&
      maxBytes - totalRetainedBytes - reservedInFlightBytes >= getEffectiveEstimate();
  };

  const evictPage = (pageIndex: number, expectedEntry?: PageCropCacheEntry) => {
    const entry = pageEntries.get(pageIndex);
    if (!entry || (expectedEntry && entry !== expectedEntry)) {
      return;
    }
    pageEntries.delete(pageIndex);
    totalRetainedBytes = Math.max(0, totalRetainedBytes - entry.bytes);
    entry.bytes = 0;
    entry.crops?.clear();
    entry.crops = null;
    evictedPages += 1;
    notifyWaiters();
  };

  const dispose = () => {
    if (disposed) {
      return;
    }
    disposed = true;
    for (const entry of pageEntries.values()) {
      entry.crops?.clear();
      entry.crops = null;
      entry.bytes = 0;
    }
    pageEntries.clear();
    blocksByPage.clear();
    remainingByPage.clear();
    consumedBlockIds.clear();
    reservedInFlightBytes = 0;
    totalRetainedBytes = 0;
    batchSignal.removeEventListener('abort', dispose);
    notifyWaiters();
  };

  batchSignal.addEventListener('abort', dispose, { once: true });
  if (batchSignal.aborted) dispose();

  const evictUnclaimedCrops = () => {
    for (const [pageIndex, entry] of pageEntries) {
      for (const [id, crop] of entry.crops ?? []) {
        if (entry.claimedIds.has(id)) continue;
        entry.crops?.delete(id);
        const bytes = estimateCropBytes(crop);
        entry.bytes -= bytes;
        totalRetainedBytes -= bytes;
      }
      if (entry.loadingIds.size === 0 && entry.claimedIds.size === 0 && !entry.crops?.size) {
        evictPage(pageIndex, entry);
      }
    }
  };

  const markAbortedBlock = (block: T, requestSignal: AbortSignal) => {
    if (!requestSignal.aborted || disposed || batchSignal.aborted || consumedBlockIds.has(block.blockId)) {
      return;
    }
    consumedBlockIds.add(block.blockId);
    const remaining = Math.max(0, (remainingByPage.get(block.pageIndex) ?? 1) - 1);
    remainingByPage.set(block.pageIndex, remaining);
  };

  const resolveCrop = async (block: T, requestSignal: AbortSignal): Promise<string | null> => {
    if (disposed || batchSignal.aborted || requestSignal.aborted) {
      markAbortedBlock(block, requestSignal);
      throw createAbortError();
    }

    const retry = consumedBlockIds.has(block.blockId);

    const pageIndex = block.pageIndex;
    let entry = pageEntries.get(pageIndex);

    while (!entry && !canStartChunk()) {
      evictUnclaimedCrops();
      if (canStartChunk()) break;
      await waitForBudgetRelease(requestSignal);
      if (disposed || batchSignal.aborted || requestSignal.aborted) {
        throw createAbortError();
      }
      entry = pageEntries.get(pageIndex);
    }
    entry = pageEntries.get(pageIndex);

    if (!entry) {
      const unloadedPageBlocks = retry ? [block] : [block,
        ...(blocksByPage.get(pageIndex) ?? []).filter((candidate) =>
          candidate.blockId !== block.blockId && !consumedBlockIds.has(candidate.blockId))];
      const available = Math.max(0, maxBytes - totalRetainedBytes - reservedInFlightBytes);
      const effectiveEstimate = getEffectiveEstimate();
      const budgetChunkCap = Math.max(1, Math.floor(available / effectiveEstimate));
      const chunkCap = hasObservedCropSize
        ? budgetChunkCap
        : Math.min(UNOBSERVED_INITIAL_CHUNK_CAP, budgetChunkCap);
      const chunkSize = Math.max(1, Math.min(unloadedPageBlocks.length, chunkCap));
      const pageBlocks = unloadedPageBlocks.slice(0, chunkSize);
      const reservation = pageBlocks.length * effectiveEstimate;
      const nextEntry: PageCropCacheEntry = {
        promise: Promise.resolve(new Map<string, string>()),
        crops: null,
        bytes: 0,
        loadingIds: new Set(pageBlocks.map((candidate) => candidate.blockId)),
        claimedIds: new Set([block.blockId]),
        evictedForBudgetIds: new Set<string>(),
      };
      reservedInFlightBytes += reservation;
      peakInFlightPlusRetained = Math.max(peakInFlightPlusRetained, totalRetainedBytes + reservedInFlightBytes);
      pageEntries.set(pageIndex, nextEntry);
      let reservationReleased = false;
      const releaseReservation = () => {
        if (!reservationReleased) {
          reservationReleased = true;
          if (!disposed) reservedInFlightBytes -= reservation;
        }
      };
      nextEntry.promise = Promise.resolve().then(async () => {
        if (disposed || batchSignal.aborted) throw createAbortError();
        if (retry && loadFallbackCrop) {
          const crop = await loadFallbackCrop(block, batchSignal);
          return crop ? new Map([[block.blockId, crop]]) : new Map<string, string>();
        }
        return loadPageCrops(pageIndex, pageBlocks, batchSignal);
      }).then(
        (crops) => {
          releaseReservation();
          if (disposed || pageEntries.get(pageIndex) !== nextEntry) {
            crops.clear();
            return new Map<string, string>();
          }
          let pageBytes = 0;
          for (const dataUrl of crops.values()) {
            const cropBytes = estimateCropBytes(dataUrl);
            pageBytes += cropBytes;
            estimatedBlockBytes = Math.max(estimatedBlockBytes, cropBytes);
            hasObservedCropSize = true;
          }
          const availableBudget = Math.max(0, maxBytes - totalRetainedBytes - reservedInFlightBytes);
          // The completing entry itself is still registered here.
          const allowSingleOversizedFloor = pageEntries.size === 1 &&
            totalRetainedBytes === 0 && reservedInFlightBytes === 0;
          // 1) Evict unclaimed siblings first when actual sizes exceed the remaining budget.
          if (pageBytes > availableBudget) {
            for (const [id, crop] of crops) {
              if (pageBytes <= availableBudget) break;
              if (!nextEntry.claimedIds.has(id)) {
                crops.delete(id);
                pageBytes -= estimateCropBytes(crop);
              }
            }
          }
          // 2) If still over budget, evict excess claimed siblings (re-queued via evictedForBudgetIds)
          //    while preserving at least 1 claimed block when empty so single oversized crops still progress.
          if (pageBytes > availableBudget) {
            const minKept = allowSingleOversizedFloor ? 1 : 0;
            const remainingIds = [...crops.keys()].reverse();
            for (const id of remainingIds) {
              if (pageBytes <= availableBudget || crops.size <= minKept) break;
              const crop = crops.get(id);
              if (crop === undefined) continue;
              crops.delete(id);
              pageBytes -= estimateCropBytes(crop);
              nextEntry.claimedIds.delete(id);
              nextEntry.evictedForBudgetIds.add(id);
            }
          }
          nextEntry.crops = crops;
          nextEntry.bytes = pageBytes;
          totalRetainedBytes += pageBytes;
          peakRetainedBytes = Math.max(peakRetainedBytes, totalRetainedBytes);
          peakInFlightPlusRetained = Math.max(peakInFlightPlusRetained, totalRetainedBytes + reservedInFlightBytes);
          if (crops.size === 0 && pageEntries.get(pageIndex) === nextEntry) {
            pageEntries.delete(pageIndex);
            notifyWaiters();
          }
          return crops;
        },
        (error) => {
          if (pageEntries.get(pageIndex) === nextEntry) {
            pageEntries.delete(pageIndex);
            totalRetainedBytes = Math.max(0, totalRetainedBytes - nextEntry.bytes);
            nextEntry.bytes = 0;
            notifyWaiters();
          }
          throw error;
        },
      ).finally(() => {
        releaseReservation();
        nextEntry.loadingIds.clear();
        notifyWaiters();
      });
      peakActivePages = Math.max(peakActivePages, pageEntries.size);
      entry = nextEntry;
    }

    if (entry.loadingIds.has(block.blockId)) entry.claimedIds.add(block.blockId);
    else if (entry.loadingIds.size > 0) {
      await waitForBudgetRelease(requestSignal);
      return resolveCrop(block, requestSignal);
    } else if (!entry.crops?.has(block.blockId)) {
      if (entry.claimedIds.size > 0) {
        await waitForBudgetRelease(requestSignal);
        return resolveCrop(block, requestSignal);
      }
      evictPage(pageIndex, entry);
      return resolveCrop(block, requestSignal);
    }
    entry.claimedIds.add(block.blockId);
    const releaseClaimOnAbort = () => {
      entry!.claimedIds.delete(block.blockId);
      markAbortedBlock(block, requestSignal);
      if (
        pageEntries.get(pageIndex) === entry &&
        entry!.loadingIds.size === 0 &&
        entry!.claimedIds.size === 0
      ) {
        evictPage(pageIndex, entry);
      } else {
        notifyWaiters();
      }
    };
    const pageCrops = await new Promise<Map<string, string>>((resolve, reject) => {
      const onAbort = () => {
        cleanup();
        releaseClaimOnAbort();
        reject(createAbortError());
      };
      const onDispose = () => {
        if (disposed || batchSignal.aborted) onAbort();
        else waiters.add(onDispose);
      };
      const cleanup = () => {
        requestSignal.removeEventListener('abort', onAbort);
        waiters.delete(onDispose);
      };
      requestSignal.addEventListener('abort', onAbort, { once: true });
      waiters.add(onDispose);
      entry!.promise.then((crops) => { cleanup(); resolve(crops); }, (error: unknown) => {
        cleanup(); reject(error);
      });
      if (disposed || batchSignal.aborted || requestSignal.aborted) onAbort();
    });
    if (disposed || batchSignal.aborted || requestSignal.aborted) {
      releaseClaimOnAbort();
      throw createAbortError();
    }

    if (entry.evictedForBudgetIds.has(block.blockId)) {
      if (pageEntries.get(pageIndex) === entry) {
        if (entry.claimedIds.size > 0 || entry.loadingIds.size > 0) {
          await waitForBudgetRelease(requestSignal);
        } else {
          evictPage(pageIndex, entry);
        }
      }
      return resolveCrop(block, requestSignal);
    }

    consumedBlockIds.add(block.blockId);
    const cached = pageCrops.get(block.blockId);
    if (cached !== undefined) {
      pageCrops.delete(block.blockId);
      const freedBytes = estimateCropBytes(cached);
      if (pageEntries.get(pageIndex) === entry) {
        entry.bytes = Math.max(0, entry.bytes - freedBytes);
        totalRetainedBytes = Math.max(0, totalRetainedBytes - freedBytes);
      }
    }

    entry.claimedIds.delete(block.blockId);
    const remaining = retry ? (remainingByPage.get(pageIndex) ?? 0)
      : Math.max(0, (remainingByPage.get(pageIndex) ?? 1) - 1);
    remainingByPage.set(pageIndex, remaining);
    if (remaining === 0 || pageCrops.size === 0) {
      evictPage(pageIndex, entry);
    } else {
      notifyWaiters();
    }

    if (cached) {
      return cached;
    }
    if (loadFallbackCrop) {
      return await loadFallbackCrop(block, requestSignal);
    }
    return null;
  };

  return {
    resolveCrop,
    dispose,
    getStats: () => ({
      activePages: pageEntries.size,
      retainedBytes: totalRetainedBytes,
      reservedInFlightBytes,
      peakInFlightPlusRetained,
      evictedPages,
      peakActivePages,
      peakRetainedBytes,
    }),
  };
}
