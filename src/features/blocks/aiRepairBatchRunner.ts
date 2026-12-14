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
  signal?: AbortSignal;
  repairBlock: (block: T, signal: AbortSignal) => Promise<string>;
  flushOverrides: (entries: Array<AiRepairSuccessEntry<T>>) => Promise<void>;
  onProgress?: (progress: AiRepairBatchProgress) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export const DEFAULT_AI_REPAIR_CONCURRENCY = 3;
export const MIN_AI_REPAIR_CONCURRENCY = 1;
export const MAX_AI_REPAIR_CONCURRENCY = 4;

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
  retried: boolean;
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
  if (name === 'AbortError') {
    return true;
  }

  const code = extractErrorCode(error);
  if (code === 'BLOCK_REPARSE_CANCELLED' || code === 'ABORT_ERR') {
    return true;
  }

  const message = extractErrorMessage(error);
  return CANCELLED_MESSAGE_PATTERN.test(message);
}

export function isRateLimitAiRepairError(error: unknown): boolean {
  if (isCancelledAiRepairError(error)) {
    return false;
  }
  return RATE_LIMIT_MESSAGE_PATTERN.test(extractErrorMessage(error));
}

export function isFatalAiRepairError(error: unknown): boolean {
  if (isCancelledAiRepairError(error) || isRateLimitAiRepairError(error)) {
    return false;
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
  const sleepFn = sleep ?? defaultSleep;

  let effectiveConcurrency = clampAiRepairConcurrency(concurrency);
  let rateLimited = false;
  let cancelled = false;
  let abortedFatalReason = '';
  let inFlight = 0;
  let flushingCount = 0;
  let cooldownUntil = 0;
  let lastFlushAt = Date.now();
  let nextTargetIndex = 0;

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
    });
  };

  const triggerFatalAbort = (reason: string) => {
    if (!abortedFatalReason) {
      abortedFatalReason = reason || '批量修复发生致命错误';
    }
    batchController.abort();
  };

  const enqueueFlushBatch = (batch: Array<AiRepairSuccessEntry<T>>): Promise<void> => {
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

  const maybeEnqueueFlush = (): Promise<void> | null => {
    if (pendingFlush.length === 0) {
      return null;
    }
    const elapsedMs = Date.now() - lastFlushAt;
    if (pendingFlush.length < effectiveFlushBatchSize && elapsedMs < effectiveFlushIntervalMs) {
      return null;
    }
    const batch = pendingFlush.splice(0, pendingFlush.length);
    return enqueueFlushBatch(batch);
  };

  const flushRemaining = async (): Promise<void> => {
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
      return { block, retried: false };
    }
    return null;
  };

  const enqueueRetry = (block: T) => {
    retryQueue.push({ block, retried: true });
    retryQueue.sort((left, right) => compareTargets(left.block, right.block));
  };

  const runSingleBlock = async (item: QueuedTarget<T>): Promise<void> => {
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
          batchController.abort();
        }
        emitProgress();
        return;
      }

      if (isRateLimitAiRepairError(error) && !item.retried) {
        rateLimited = true;
        effectiveConcurrency = MIN_AI_REPAIR_CONCURRENCY;
        cooldownUntil = Math.max(cooldownUntil, Date.now() + effectiveRateLimitBackoffMs);
        enqueueRetry(item.block);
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
    batchController.abort();
  };

  const onBatchAbort = () => {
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
          emitProgress();

          const task = runSingleBlock(item).finally(() => {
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
