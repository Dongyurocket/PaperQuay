import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

import {
  DEFAULT_AI_REPAIR_CONCURRENCY,
  MAX_AI_REPAIR_CONCURRENCY,
  MAX_AI_REPAIR_RATE_LIMIT_RETRIES,
  MIN_AI_REPAIR_CONCURRENCY,
  clampAiRepairConcurrency,
  extractAiRepairRetryAfterMs,
  isCancelledAiRepairError,
  isFatalAiRepairError,
  isRateLimitAiRepairError,
  orderAiRepairTargets,
  runAiRepairBatch,
  type AiRepairBatchProgress,
  type AiRepairBatchTarget,
  type AiRepairSuccessEntry,
} from '../src/features/blocks/aiRepairBatchRunner.ts';
import type { BlockReparseOverrideApi } from '../src/services/blockReparseOverrides.ts';
import type { PositionedMineruBlock } from '../src/types/reader.ts';

test.after(stopEsbuild);

interface TestBlock extends AiRepairBatchTarget {
  label?: string;
}

function makeBlock(pageIndex: number, blockIndex: number, id?: string): TestBlock {
  return {
    blockId: id ?? `p${pageIndex}-b${blockIndex}`,
    pageIndex,
    blockIndex,
  };
}

function createDeferred<T = string>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flushTurns(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

test('clampAiRepairConcurrency clamps valid values into [1, 16] and preserves default 3', () => {
  assert.equal(DEFAULT_AI_REPAIR_CONCURRENCY, 3);
  assert.equal(MIN_AI_REPAIR_CONCURRENCY, 1);
  assert.equal(MAX_AI_REPAIR_CONCURRENCY, 16);

  assert.equal(clampAiRepairConcurrency(undefined), 3);
  assert.equal(clampAiRepairConcurrency(null), 3);
  assert.equal(clampAiRepairConcurrency(''), 3);
  assert.equal(clampAiRepairConcurrency('   '), 3);
  assert.equal(clampAiRepairConcurrency('abc', 2), 2);
  assert.equal(clampAiRepairConcurrency(Number.NaN, 2), 2);
  assert.equal(clampAiRepairConcurrency(Number.POSITIVE_INFINITY, 2), 2);
  assert.equal(clampAiRepairConcurrency(false, 2), 2);

  assert.equal(clampAiRepairConcurrency(0), 1);
  assert.equal(clampAiRepairConcurrency(-5), 1);
  assert.equal(clampAiRepairConcurrency(1), 1);
  assert.equal(clampAiRepairConcurrency(2.6), 3);
  assert.equal(clampAiRepairConcurrency('4'), 4);
  assert.equal(clampAiRepairConcurrency('12'), 12);
  assert.equal(clampAiRepairConcurrency(16), 16);
  assert.equal(clampAiRepairConcurrency(99), 16);
});

test('orderAiRepairTargets sorts by pageIndex then blockIndex and preserves tie order', () => {
  const input: TestBlock[] = [
    { blockId: 'p2-b1', pageIndex: 2, blockIndex: 1 },
    { blockId: 'p0-b2-first', pageIndex: 0, blockIndex: 2, label: 'first' },
    { blockId: 'p1-b0', pageIndex: 1, blockIndex: 0 },
    { blockId: 'p0-b2-second', pageIndex: 0, blockIndex: 2, label: 'second' },
    { blockId: 'p0-b0', pageIndex: 0, blockIndex: 0 },
  ];

  const ordered = orderAiRepairTargets(input);
  assert.notEqual(ordered, input);
  assert.deepEqual(
    ordered.map((b) => b.blockId),
    ['p0-b0', 'p0-b2-first', 'p0-b2-second', 'p1-b0', 'p2-b1'],
  );
  // Original array must stay unchanged.
  assert.equal(input[0].blockId, 'p2-b1');
});

test('error classifiers distinguish cancelled, rate-limit, fatal, and ordinary block errors', () => {
  const abortDom = new DOMException('The operation was aborted', 'AbortError');
  const cancelledCode = Object.assign(new Error('stopped'), { code: 'BLOCK_REPARSE_CANCELLED' });
  const abortCode = Object.assign(new Error('cancelled'), { code: 'ABORT_ERR' });

  assert.equal(isCancelledAiRepairError(abortDom), true);
  assert.equal(isCancelledAiRepairError(cancelledCode), true);
  assert.equal(isCancelledAiRepairError(abortCode), true);
  assert.equal(isCancelledAiRepairError(new Error('AGENT_MODEL_ABORTED')), true);
  assert.equal(isCancelledAiRepairError(new Error('Request aborted by user')), true);
  assert.equal(isCancelledAiRepairError(new Error('HTTP 500: internal error')), false);

  assert.equal(isRateLimitAiRepairError(new Error('HTTP 429: too many requests')), true);
  assert.equal(isRateLimitAiRepairError(new Error('Error 429: quota exceeded')), true);
  assert.equal(isRateLimitAiRepairError(new Error('Rate-limit reached')), true);
  assert.equal(isRateLimitAiRepairError(new Error('Rate limit exceeded')), true);
  assert.equal(isRateLimitAiRepairError(new Error('Block 429 parse error')), false);
  assert.equal(isRateLimitAiRepairError(abortDom), false);

  const fatalSamples = [
    new Error('HTTP 401: Unauthorized'),
    new Error('HTTP 403: Forbidden'),
    new Error('Invalid API key provided'),
    new Error('HTTP 400: {"error":{"message":"image input not supported"}}'),
    new Error('This model does not support vision'),
    new Error('vision not supported by endpoint'),
    new Error('unsupported image payload'),
    new Error('当前模型未启用视觉能力，本次未发送图片。'),
    new Error('请先在设置中配置 AI 模型'),
    new Error('解析版本已变化或存储尚未就绪，请重新打开此文献。'),
  ];
  for (const err of fatalSamples) {
    assert.equal(isFatalAiRepairError(err), true, `expected fatal: ${err.message}`);
  }

  const nonFatalSamples = [
    abortDom,
    new Error('HTTP 429: Too Many Requests'),
    new Error('HTTP 500: Internal Server Error'),
    new Error('TimeoutError: request timed out'),
    new Error('AI 返回内容为空'),
    new Error('HTTP 400: malformed prompt'),
  ];
  for (const err of nonFatalSamples) {
    assert.equal(isFatalAiRepairError(err), false, `expected non-fatal: ${err.message}`);
  }
});

test('empty targets and pre-aborted signal return immediately without side effects', async () => {
  let repairCalls = 0;
  let flushCalls = 0;

  const emptyResult = await runAiRepairBatch({
    targets: [],
    repairBlock: async () => {
      repairCalls += 1;
      return 'ok';
    },
    flushOverrides: async () => {
      flushCalls += 1;
    },
  });
  assert.deepEqual(emptyResult, {
    total: 0,
    succeeded: [],
    failed: [],
    cancelled: false,
    abortedFatalReason: '',
    rateLimited: false,
  });

  const controller = new AbortController();
  controller.abort();
  const abortedResult = await runAiRepairBatch({
    targets: [makeBlock(0, 0), makeBlock(0, 1)],
    signal: controller.signal,
    repairBlock: async () => {
      repairCalls += 1;
      return 'ok';
    },
    flushOverrides: async () => {
      flushCalls += 1;
    },
  });
  assert.equal(abortedResult.total, 2);
  assert.equal(abortedResult.cancelled, true);
  assert.equal(abortedResult.succeeded.length, 0);
  assert.equal(abortedResult.failed.length, 0);
  assert.equal(repairCalls, 0);
  assert.equal(flushCalls, 0);
});

test('enforces concurrency cap (6 blocks with concurrency 3 reaches and never exceeds 3)', async () => {
  const targets = Array.from({ length: 6 }, (_, i) => makeBlock(0, i));
  const deferreds = new Map<string, ReturnType<typeof createDeferred<string>>>();
  let currentInFlight = 0;
  let maxObservedInFlight = 0;
  const startedOrder: string[] = [];

  const runPromise = runAiRepairBatch({
    targets,
    concurrency: 3,
    repairBlock: (block) => {
      startedOrder.push(block.blockId);
      currentInFlight += 1;
      maxObservedInFlight = Math.max(maxObservedInFlight, currentInFlight);
      const d = createDeferred<string>();
      deferreds.set(block.blockId, d);
      return d.promise.finally(() => {
        currentInFlight -= 1;
      });
    },
    flushOverrides: async () => undefined,
  });

  await flushTurns();
  assert.equal(currentInFlight, 3);
  assert.deepEqual(startedOrder, ['p0-b0', 'p0-b1', 'p0-b2']);

  deferreds.get('p0-b0')!.resolve('ok-0');
  await flushTurns();
  assert.equal(currentInFlight, 3);
  assert.deepEqual(startedOrder, ['p0-b0', 'p0-b1', 'p0-b2', 'p0-b3']);

  deferreds.get('p0-b1')!.resolve('ok-1');
  deferreds.get('p0-b2')!.resolve('ok-2');
  await flushTurns();
  assert.equal(currentInFlight, 3);
  assert.deepEqual(startedOrder, ['p0-b0', 'p0-b1', 'p0-b2', 'p0-b3', 'p0-b4', 'p0-b5']);

  deferreds.get('p0-b3')!.resolve('ok-3');
  deferreds.get('p0-b4')!.resolve('ok-4');
  deferreds.get('p0-b5')!.resolve('ok-5');

  const result = await runPromise;
  assert.equal(maxObservedInFlight, 3);
  assert.equal(result.total, 6);
  assert.equal(result.succeeded.length, 6);
  assert.equal(result.failed.length, 0);
  assert.equal(result.cancelled, false);
  assert.equal(result.abortedFatalReason, '');
});

test('dispatches blocks in ascending pageIndex and blockIndex order', async () => {
  const targets = [
    makeBlock(2, 1),
    makeBlock(0, 3),
    makeBlock(1, 0),
    makeBlock(0, 1),
    makeBlock(2, 0),
  ];
  const dispatched: string[] = [];

  const result = await runAiRepairBatch({
    targets,
    concurrency: 1,
    repairBlock: async (block) => {
      dispatched.push(block.blockId);
      return `fixed:${block.blockId}`;
    },
    flushOverrides: async () => undefined,
  });

  assert.deepEqual(dispatched, ['p0-b1', 'p0-b3', 'p1-b0', 'p2-b0', 'p2-b1']);
  assert.deepEqual(
    result.succeeded.map((entry) => entry.block.blockId),
    ['p0-b1', 'p0-b3', 'p1-b0', 'p2-b0', 'p2-b1'],
  );
});

test('incremental flush and final flush write all 5 blocks across 3 serialized flushes', async () => {
  const targets = Array.from({ length: 5 }, (_, i) => makeBlock(0, i));
  const flushBatches: string[][] = [];
  const writtenAll: string[] = [];
  const progressEvents: AiRepairBatchProgress[] = [];
  let activeFlushCount = 0;
  let maxActiveFlushCount = 0;

  const result = await runAiRepairBatch({
    targets,
    concurrency: 1,
    flushBatchSize: 2,
    flushIntervalMs: 60_000,
    repairBlock: async (block) => `repaired:${block.blockId}`,
    flushOverrides: async (entries: Array<AiRepairSuccessEntry<TestBlock>>) => {
      activeFlushCount += 1;
      maxActiveFlushCount = Math.max(maxActiveFlushCount, activeFlushCount);
      await flushTurns();
      const ids = entries.map((e) => e.block.blockId);
      flushBatches.push(ids);
      writtenAll.push(...ids);
      activeFlushCount -= 1;
    },
    onProgress: (progress) => {
      progressEvents.push({ ...progress });
    },
  });

  assert.equal(maxActiveFlushCount, 1);
  assert.equal(flushBatches.length, 3);
  assert.deepEqual(flushBatches, [
    ['p0-b0', 'p0-b1'],
    ['p0-b2', 'p0-b3'],
    ['p0-b4'],
  ]);
  assert.deepEqual(writtenAll, ['p0-b0', 'p0-b1', 'p0-b2', 'p0-b3', 'p0-b4']);
  assert.equal(result.succeeded.length, 5);
  assert.equal(result.failed.length, 0);

  // Verify progress monotonicity and savedCount lagging until flush resolves.
  for (let i = 0; i < progressEvents.length; i += 1) {
    const p = progressEvents[i];
    assert.ok(p.completed <= p.total, 'completed must never exceed total');
    assert.equal(p.savedCount, p.succeeded);
    if (i > 0) {
      assert.ok(p.completed >= progressEvents[i - 1].completed, 'completed must not dip');
      assert.ok(p.savedCount >= progressEvents[i - 1].savedCount, 'savedCount must not dip');
    }
  }
  const lastProgress = progressEvents[progressEvents.length - 1];
  assert.equal(lastProgress.completed, 5);
  assert.equal(lastProgress.savedCount, 5);
  assert.equal(lastProgress.inFlight, 0);
});

test('user cancellation preserves completed blocks, flushes them, and skips remaining unstarted blocks', async () => {
  const targets = Array.from({ length: 5 }, (_, i) => makeBlock(0, i));
  const controller = new AbortController();
  const started: string[] = [];
  const flushed: string[] = [];
  const deferreds = new Map<string, ReturnType<typeof createDeferred<string>>>();

  const runPromise = runAiRepairBatch({
    targets,
    concurrency: 2,
    flushBatchSize: 4,
    signal: controller.signal,
    repairBlock: (block, signal) => {
      started.push(block.blockId);
      const d = createDeferred<string>();
      deferreds.set(block.blockId, d);
      signal.addEventListener(
        'abort',
        () => {
          d.reject(new DOMException('The operation was aborted', 'AbortError'));
        },
        { once: true },
      );
      return d.promise;
    },
    flushOverrides: async (entries) => {
      flushed.push(...entries.map((e) => e.block.blockId));
    },
  });

  await flushTurns();
  assert.deepEqual(started, ['p0-b0', 'p0-b1']);

  // Complete b0 -> b2 starts.
  deferreds.get('p0-b0')!.resolve('fixed-0');
  await flushTurns();
  assert.deepEqual(started, ['p0-b0', 'p0-b1', 'p0-b2']);

  // User cancels while b1 and b2 are in flight.
  controller.abort();
  const result = await runPromise;

  assert.equal(result.cancelled, true);
  assert.equal(result.abortedFatalReason, '');
  assert.deepEqual(
    result.succeeded.map((e) => e.block.blockId),
    ['p0-b0'],
  );
  assert.deepEqual(flushed, ['p0-b0']);
  assert.equal(result.failed.length, 0);
  // b3 and b4 were never started.
  assert.deepEqual(started, ['p0-b0', 'p0-b1', 'p0-b2']);
});

test('HTTP 429 degrades concurrency to 1, cools down via sleep, and retries once to recover', async () => {
  const targets = Array.from({ length: 5 }, (_, i) => makeBlock(0, i));
  const deferreds = new Map<string, ReturnType<typeof createDeferred<string>>>();
  const attempts = new Map<string, number>();
  const sleepCalls: number[] = [];
  let inFlightNow = 0;
  let maxInFlightBefore429 = 0;
  let maxInFlightAfterDegrade = 0;
  let hit429 = false;
  let peersFinishedAfter429 = false;

  const runPromise = runAiRepairBatch({
    targets,
    concurrency: 3,
    rateLimitBackoffMs: 2000,
    sleep: async (ms) => {
      sleepCalls.push(ms);
    },
    repairBlock: (block) => {
      const count = (attempts.get(block.blockId) ?? 0) + 1;
      attempts.set(block.blockId, count);
      inFlightNow += 1;
      if (!hit429) {
        maxInFlightBefore429 = Math.max(maxInFlightBefore429, inFlightNow);
      } else if (peersFinishedAfter429) {
        maxInFlightAfterDegrade = Math.max(maxInFlightAfterDegrade, inFlightNow);
      }

      const key = `${block.blockId}#${count}`;
      const d = createDeferred<string>();
      deferreds.set(key, d);
      return d.promise.finally(() => {
        inFlightNow -= 1;
      });
    },
    flushOverrides: async () => undefined,
  });

  await flushTurns();
  assert.equal(maxInFlightBefore429, 3);
  assert.equal(inFlightNow, 3);

  // b0 hits 429 on first attempt while b1 and b2 are still in flight.
  hit429 = true;
  deferreds.get('p0-b0#1')!.reject(new Error('HTTP 429: Too Many Requests'));
  await flushTurns();

  // b1 and b2 remain in flight, and no new block (b3) or retry (b0#2) starts yet.
  assert.equal(inFlightNow, 2);
  assert.equal(attempts.get('p0-b3') ?? 0, 0);
  assert.equal(attempts.get('p0-b0'), 1);

  // Let b1 finish -> b2 still in flight (1 >= 1), still no new block starts.
  deferreds.get('p0-b1#1')!.resolve('ok-1');
  await flushTurns();
  assert.equal(inFlightNow, 1);
  assert.equal(attempts.get('p0-b3') ?? 0, 0);
  assert.equal(attempts.get('p0-b0'), 1);

  // Let b2 finish -> inFlight drops to 0 -> cooldown sleep runs -> b0 retries alone!
  peersFinishedAfter429 = true;
  deferreds.get('p0-b2#1')!.resolve('ok-2');
  await flushTurns();

  assert.equal(sleepCalls.length, 1);
  assert.ok(sleepCalls[0] > 0 && sleepCalls[0] <= 2000);
  assert.equal(attempts.get('p0-b0'), 2);
  assert.equal(inFlightNow, 1);

  // Resolve b0 retry, then b3, then b4 sequentially (concurrency 1).
  deferreds.get('p0-b0#2')!.resolve('ok-0-retried');
  await flushTurns();
  assert.equal(inFlightNow, 1);
  assert.equal(attempts.get('p0-b3'), 1);
  assert.equal(attempts.get('p0-b4') ?? 0, 0);

  deferreds.get('p0-b3#1')!.resolve('ok-3');
  await flushTurns();
  assert.equal(inFlightNow, 1);
  assert.equal(attempts.get('p0-b4'), 1);

  deferreds.get('p0-b4#1')!.resolve('ok-4');

  const result = await runPromise;
  assert.equal(result.rateLimited, true);
  assert.equal(maxInFlightAfterDegrade, 1);
  assert.equal(result.succeeded.length, 5);
  assert.equal(result.failed.length, 0);
});

test('HTTP 429 fails block after 3 exponential backoff retries without infinite loop; non-fatal errors do not abort batch', async () => {
  assert.equal(MAX_AI_REPAIR_RATE_LIMIT_RETRIES, 3);
  const targets = [makeBlock(0, 0), makeBlock(0, 1), makeBlock(0, 2), makeBlock(0, 3)];
  const attempts = new Map<string, number>();
  const sleepCalls: number[] = [];

  const result = await runAiRepairBatch({
    targets,
    concurrency: 1,
    rateLimitBackoffMs: 2000,
    sleep: async (ms) => {
      sleepCalls.push(ms);
    },
    repairBlock: async (block) => {
      const count = (attempts.get(block.blockId) ?? 0) + 1;
      attempts.set(block.blockId, count);

      if (block.blockId === 'p0-b0') {
        throw new Error('HTTP 429: rate limit exceeded');
      }
      if (block.blockId === 'p0-b1') {
        throw new Error('HTTP 500: temporary upstream error');
      }
      if (block.blockId === 'p0-b2') {
        return '   ';
      }
      return 'repaired-b3';
    },
    flushOverrides: async () => undefined,
  });

  // 1 initial attempt + 3 retries = 4 total attempts with 2000 -> 4000 -> 8000 exponential backoff
  assert.equal(attempts.get('p0-b0'), 4);
  assert.equal(attempts.get('p0-b1'), 1);
  assert.equal(attempts.get('p0-b2'), 1);
  assert.equal(attempts.get('p0-b3'), 1);
  assert.equal(sleepCalls.length, 4);
  assert.ok(sleepCalls[0] >= 1800 && sleepCalls[0] <= 2000, `1st backoff ~2000ms, got ${sleepCalls[0]}`);
  assert.ok(sleepCalls[1] >= 3800 && sleepCalls[1] <= 4000, `2nd backoff ~4000ms, got ${sleepCalls[1]}`);
  assert.ok(sleepCalls[2] >= 7800 && sleepCalls[2] <= 8000, `3rd backoff ~8000ms, got ${sleepCalls[2]}`);
  assert.equal(result.rateLimited, true);
  assert.equal(result.abortedFatalReason, '');
  assert.equal(result.cancelled, false);
  assert.deepEqual(
    result.succeeded.map((e) => e.block.blockId),
    ['p0-b3'],
  );
  assert.deepEqual(
    result.failed.map((e) => e.block.blockId),
    ['p0-b0', 'p0-b1', 'p0-b2'],
  );
  assert.equal(result.failed.some((e) => e.fatal), false);
});

test('AIMD halves concurrency on structured 429, honors clamped Retry-After, and recovers +1 after effectiveConcurrency*2 successes', async () => {
  assert.equal(extractAiRepairRetryAfterMs({ retryAfterMs: 100 }), 500);
  assert.equal(extractAiRepairRetryAfterMs({ retryAfterMs: 4200 }), 4200);
  assert.equal(extractAiRepairRetryAfterMs({ retryAfterMs: 99_000 }), 30_000);
  assert.equal(extractAiRepairRetryAfterMs({ retryAfterMs: 0 }), null);

  // Start at concurrency 4: one 429 halves 4 -> 2, honors retryAfterMs=3500,
  // then 2*2=4 consecutive non-429 successes recover 2 -> 3, then 3*2=6 recover 3 -> 4.
  const targets = Array.from({ length: 14 }, (_, i) => makeBlock(0, i));
  const sleepCalls: number[] = [];
  const observedEffective: number[] = [];
  let hit429 = false;

  const result = await runAiRepairBatch({
    targets,
    concurrency: 4,
    sleep: async (ms) => {
      sleepCalls.push(ms);
    },
    repairBlock: async (block) => {
      if (block.blockId === 'p0-b0' && !hit429) {
        hit429 = true;
        const err = new Error('gateway throttled') as Error & {
          httpStatus?: number;
          retryable?: boolean;
          retryAfterMs?: number;
        };
        err.httpStatus = 429;
        err.retryable = true;
        err.retryAfterMs = 3500;
        throw err;
      }
      return `fixed:${block.blockId}`;
    },
    flushOverrides: async () => undefined,
    onProgress: (progress) => {
      if (typeof progress.effectiveConcurrency === 'number') {
        observedEffective.push(progress.effectiveConcurrency);
      }
    },
  });

  assert.equal(result.rateLimited, true);
  assert.equal(result.succeeded.length, 14);
  assert.equal(result.failed.length, 0);
  assert.equal(sleepCalls.length, 1);
  assert.ok(sleepCalls[0] >= 3300 && sleepCalls[0] <= 3500, `expected Retry-After ~3500ms, got ${sleepCalls[0]}`);
  // Verify AIMD trajectory: dropped from 4 -> 2, recovered to 3, then back to 4 (never exceeding 4).
  assert.ok(observedEffective.includes(2), `expected halving to 2 in ${JSON.stringify(observedEffective)}`);
  assert.ok(observedEffective.includes(3), `expected additive recovery to 3 in ${JSON.stringify(observedEffective)}`);
  assert.equal(observedEffective[observedEffective.length - 1], 4, 'should recover back to target 4');
  assert.ok(observedEffective.every((c) => c >= 1 && c <= 4), 'must never exceed target concurrency');
});

test('exhausted final 429 honors Retry-After before dispatching the next block', async () => {
  const sleepCalls: number[] = [];
  const starts: string[] = [];
  const result = await runAiRepairBatch({
    targets: [makeBlock(0, 0), makeBlock(0, 1)],
    concurrency: 1,
    maxRateLimitRetries: 0,
    sleep: async (ms) => { sleepCalls.push(ms); },
    repairBlock: async (block) => {
      starts.push(block.blockId);
      if (block.blockIndex === 0) {
        throw Object.assign(new Error('throttled'), { httpStatus: 429, retryAfterMs: 4200 });
      }
      assert.equal(sleepCalls.length, 1);
      assert.ok(sleepCalls[0] >= 4000 && sleepCalls[0] <= 4200);
      return 'fixed';
    },
    flushOverrides: async () => undefined,
  });
  assert.deepEqual(starts, ['p0-b0', 'p0-b1']);
  assert.equal(result.failed.length, 1);
  assert.equal(result.succeeded.length, 1);
});

test('concurrent exhausted 429 responses preserve the longest shared cooldown', async (t) => {
  let now = 100_000;
  t.mock.method(Date, 'now', () => now);
  const pending = [createDeferred<string>(), createDeferred<string>()];
  const sleeps: number[] = [];
  const run = runAiRepairBatch({
    targets: [makeBlock(0, 0), makeBlock(0, 1), makeBlock(0, 2)],
    concurrency: 2,
    maxRateLimitRetries: 0,
    sleep: async (ms) => { sleeps.push(ms); now += ms; },
    repairBlock: async (block) => {
      if (block.blockIndex < 2) return pending[block.blockIndex].promise;
      assert.equal(now, 109_000);
      return 'fixed';
    },
    flushOverrides: async () => undefined,
  });
  pending[0].reject(Object.assign(new Error('throttled'), { httpStatus: 429, retryAfterMs: 9000 }));
  await flushTurns();
  now += 1000;
  pending[1].reject(Object.assign(new Error('throttled'), { httpStatus: 429, retryAfterMs: 2000 }));
  const result = await run;
  assert.deepEqual(sleeps, [8000]);
  assert.equal(result.failed.length, 2);
  assert.equal(result.succeeded.length, 1);
});

test('independent flush timer persists buffered completed block even while sibling request stalls', async () => {
  const targets = [makeBlock(0, 0), makeBlock(0, 1)];
  const b1Deferred = createDeferred<string>();
  const flushedBatches: string[][] = [];
  let flushResolved!: () => void;
  const firstFlushDone = new Promise<void>((resolve) => {
    flushResolved = resolve;
  });

  const runPromise = runAiRepairBatch({
    targets,
    concurrency: 2,
    flushBatchSize: 10,
    flushIntervalMs: 35,
    repairBlock: (block) => {
      if (block.blockId === 'p0-b0') {
        return Promise.resolve('fixed-0');
      }
      return b1Deferred.promise;
    },
    flushOverrides: async (entries) => {
      flushedBatches.push(entries.map((e) => e.block.blockId));
      if (flushedBatches.length === 1) {
        flushResolved();
      }
    },
  });

  // b0 finishes immediately while b1 stays stalled; the independent timer must still flush b0!
  await Promise.race([
    firstFlushDone,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('independent flush timer did not fire while sibling stalled')), 1000),
    ),
  ]);
  assert.deepEqual(flushedBatches, [['p0-b0']]);

  // Now let b1 complete and verify final flush writes b1.
  b1Deferred.resolve('fixed-1');
  const result = await runPromise;
  assert.equal(result.succeeded.length, 2);
  assert.deepEqual(flushedBatches, [['p0-b0'], ['p0-b1']]);
});

test('fatal auth (HTTP 401) and vision-unsupported errors trigger immediate circuit breaker', async () => {
  for (const fatalMessage of [
    'HTTP 401: Unauthorized',
    'HTTP 400: {"error":{"message":"image input not supported"}}',
  ]) {
    const targets = Array.from({ length: 4 }, (_, i) => makeBlock(0, i));
    const started: string[] = [];
    const flushed: string[] = [];

    const result = await runAiRepairBatch({
      targets,
      concurrency: 1,
      flushBatchSize: 3,
      repairBlock: async (block) => {
        started.push(block.blockId);
        if (block.blockId === 'p0-b0') {
          return 'ok-0';
        }
        if (block.blockId === 'p0-b1') {
          throw new Error(fatalMessage);
        }
        return `unexpected-${block.blockId}`;
      },
      flushOverrides: async (entries) => {
        flushed.push(...entries.map((e) => e.block.blockId));
      },
    });

    // b0 succeeded and must still be flushed; b1 failed fatally without retry; b2 & b3 never ran.
    assert.deepEqual(started, ['p0-b0', 'p0-b1']);
    assert.deepEqual(flushed, ['p0-b0']);
    assert.equal(result.cancelled, false);
    assert.equal(result.abortedFatalReason, fatalMessage);
    assert.deepEqual(
      result.succeeded.map((e) => e.block.blockId),
      ['p0-b0'],
    );
    assert.equal(result.failed.length, 1);
    assert.equal(result.failed[0].block.blockId, 'p0-b1');
    assert.equal(result.failed[0].fatal, true);
  }
});

test('flushOverrides failure marks unsaved entries as fatal failed and aborts remaining blocks', async () => {
  const targets = Array.from({ length: 4 }, (_, i) => makeBlock(0, i));
  const started: string[] = [];
  const progressEvents: AiRepairBatchProgress[] = [];

  const result = await runAiRepairBatch({
    targets,
    concurrency: 1,
    flushBatchSize: 2,
    repairBlock: async (block) => {
      started.push(block.blockId);
      return `repaired:${block.blockId}`;
    },
    flushOverrides: async () => {
      throw new Error('磁盘写入失败');
    },
    onProgress: (progress) => {
      progressEvents.push({ ...progress });
    },
  });

  // b0 and b1 triggered flush which threw -> b2 and b3 must never run.
  assert.deepEqual(started, ['p0-b0', 'p0-b1']);
  assert.equal(result.succeeded.length, 0);
  assert.equal(result.failed.length, 2);
  assert.deepEqual(
    result.failed.map((f) => ({ id: f.block.blockId, fatal: f.fatal, message: f.message })),
    [
      { id: 'p0-b0', fatal: true, message: '磁盘写入失败' },
      { id: 'p0-b1', fatal: true, message: '磁盘写入失败' },
    ],
  );
  assert.equal(result.abortedFatalReason, '磁盘写入失败');
  assert.equal(result.cancelled, false);

  // Never report unsaved items as succeeded or savedCount.
  for (const progress of progressEvents) {
    assert.equal(progress.succeeded, 0);
    assert.equal(progress.savedCount, 0);
  }
  const finalProgress = progressEvents[progressEvents.length - 1];
  assert.equal(finalProgress.completed, 2);
  assert.equal(finalProgress.failed, 2);
  assert.equal(finalProgress.inFlight, 0);
});

test('overlapping concurrent flush triggers remain strictly serialized and keep completed monotonic', async () => {
  const targets = Array.from({ length: 4 }, (_, i) => makeBlock(0, i));
  const flushGates = [createDeferred<void>(), createDeferred<void>()];
  const progressEvents: AiRepairBatchProgress[] = [];
  let flushIndex = 0;
  let activeFlushes = 0;
  let maxActiveFlushes = 0;
  const startedFlushes: string[][] = [];

  const runPromise = runAiRepairBatch({
    targets,
    concurrency: 4,
    flushBatchSize: 2,
    flushIntervalMs: 60_000,
    repairBlock: async (block) => `fixed:${block.blockId}`,
    flushOverrides: async (entries) => {
      const gate = flushGates[flushIndex];
      flushIndex += 1;
      activeFlushes += 1;
      maxActiveFlushes = Math.max(maxActiveFlushes, activeFlushes);
      startedFlushes.push(entries.map((e) => e.block.blockId));
      await gate.promise;
      activeFlushes -= 1;
    },
    onProgress: (progress) => {
      progressEvents.push({ ...progress });
    },
  });

  await flushTurns();
  // First flush started while all 4 repairs already completed; second flush must wait in chain.
  assert.equal(activeFlushes, 1);
  assert.equal(startedFlushes.length, 1);

  flushGates[0].resolve();
  await flushTurns();
  assert.equal(activeFlushes, 1);
  assert.equal(startedFlushes.length, 2);

  flushGates[1].resolve();
  const result = await runPromise;

  assert.equal(maxActiveFlushes, 1);
  assert.equal(result.succeeded.length, 4);
  assert.equal(result.failed.length, 0);
  for (let i = 1; i < progressEvents.length; i += 1) {
    assert.ok(progressEvents[i].completed >= progressEvents[i - 1].completed);
    assert.ok(progressEvents[i].completed <= 4);
  }
});

test('flushIntervalMs triggers incremental flush before flushBatchSize is reached', async () => {
  const targets = [makeBlock(0, 0), makeBlock(0, 1)];
  const flushBatches: string[][] = [];

  const result = await runAiRepairBatch({
    targets,
    concurrency: 1,
    flushBatchSize: 10,
    flushIntervalMs: 15,
    repairBlock: async (block) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return `fixed:${block.blockId}`;
    },
    flushOverrides: async (entries) => {
      flushBatches.push(entries.map((e) => e.block.blockId));
    },
  });

  assert.equal(result.succeeded.length, 2);
  assert.deepEqual(flushBatches, [['p0-b0'], ['p0-b1']]);
});

test('fatal error aborts in-flight peers cleanly without misreporting user cancellation', async () => {
  const targets = Array.from({ length: 5 }, (_, i) => makeBlock(0, i));
  const deferreds = new Map<string, ReturnType<typeof createDeferred<string>>>();
  const started: string[] = [];
  let peerSignalAborted = false;

  const runPromise = runAiRepairBatch({
    targets,
    concurrency: 3,
    repairBlock: (block, signal) => {
      started.push(block.blockId);
      const d = createDeferred<string>();
      deferreds.set(block.blockId, d);
      signal.addEventListener(
        'abort',
        () => {
          if (block.blockId === 'p0-b2') {
            peerSignalAborted = true;
          }
          d.reject(new DOMException('Aborted', 'AbortError'));
        },
        { once: true },
      );
      return d.promise;
    },
    flushOverrides: async () => undefined,
  });

  await flushTurns();
  assert.deepEqual(started, ['p0-b0', 'p0-b1', 'p0-b2']);

  deferreds.get('p0-b0')!.resolve('fixed-0');
  await flushTurns();

  // Trigger fatal error on b1 while b2 and b3 are in flight.
  deferreds.get('p0-b1')!.reject(new Error('HTTP 403: Forbidden'));
  const result = await runPromise;

  assert.equal(peerSignalAborted, true);
  assert.equal(result.cancelled, false);
  assert.equal(result.abortedFatalReason, 'HTTP 403: Forbidden');
  assert.deepEqual(
    result.succeeded.map((e) => e.block.blockId),
    ['p0-b0'],
  );
  assert.deepEqual(
    result.failed.map((f) => ({ id: f.block.blockId, fatal: f.fatal })),
    [{ id: 'p0-b1', fatal: true }],
  );
  // b4 was never dispatched.
  assert.equal(started.includes('p0-b4'), false);
});

type StubGetDocument = (init: unknown) => {
  promise: Promise<unknown>;
  destroy?: () => Promise<void>;
};

let pdfCropBundleCounter = 0;

async function loadPdfBlockCropForAbortTest() {
  const bundle = await build({
    bundle: true,
    entryPoints: ['src/features/pdf/pdfBlockCrop.ts'],
    format: 'esm',
    platform: 'node',
    sourcemap: false,
    write: false,
    logLevel: 'silent',
    plugins: [
      {
        name: 'stub-pdf-crop-browser-deps',
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /^pdfjs-dist(\/.*)?$/ }, (args) => ({
            path: args.path,
            namespace: 'stub',
          }));
          pluginBuild.onResolve({ filter: /^react$/ }, (args) => ({
            path: args.path,
            namespace: 'stub',
          }));
          pluginBuild.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
            if (args.path.includes('?url')) {
              return { contents: 'export default "";', loader: 'js' };
            }
            if (args.path === 'react') {
              return {
                contents: 'export function useEffect() {} export function useState(v) { return [v, () => {}]; }',
                loader: 'js',
              };
            }
            return {
              contents: `
                export function getDocument(init) {
                  if (typeof globalThis.__aiRepairCropGetDocument === 'function') {
                    return globalThis.__aiRepairCropGetDocument(init);
                  }
                  throw new Error('stub getDocument not configured');
                }
                export const GlobalWorkerOptions = {};
              `,
              loader: 'js',
            };
          });
        },
      },
    ],
  });

  pdfCropBundleCounter += 1;
  const code = `${bundle.outputFiles[0].text}\n// abort-test-instance-${pdfCropBundleCounter}`;
  const mod = await import(
    `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`
  );
  return mod as typeof import('../src/features/pdf/pdfBlockCrop.ts');
}

test('getPdfPageBlockCropDataUrls exits immediately when signal is pre-aborted or aborted mid-loop', async () => {
  const { getPdfPageBlockCropDataUrls, clearPdfBlockCropCache } = await loadPdfBlockCropForAbortTest();
  const globalScope = globalThis as typeof globalThis & {
    __aiRepairCropGetDocument?: StubGetDocument;
  };
  const originalDocumentDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const originalGetDocument = globalScope.__aiRepairCropGetDocument;

  let getDocumentCalls = 0;
  let getPageCalls = 0;
  let cleanupCalls = 0;
  let renderCalls = 0;
  let cancelCalls = 0;
  let abortControllerForLoop: AbortController | null = null;
  const canvases: Array<{ width: number; height: number }> = [];

  const makePositionedBlock = (blockId: string, top: number): PositionedMineruBlock => ({
    blockId,
    pageIndex: 0,
    blockIndex: 0,
    type: 'paragraph',
    content: blockId,
    bbox: [50, top, 450, top + 80],
    bboxCoordinateSystem: 'normalized-1000',
  });

  try {
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: {
        createElement() {
          const record = { width: 0, height: 0 };
          canvases.push(record);
          return {
            get width() {
              return record.width;
            },
            set width(v: number) {
              record.width = v;
            },
            get height() {
              return record.height;
            },
            set height(v: number) {
              record.height = v;
            },
            getContext() {
              return { fillStyle: '', fillRect() {} };
            },
            toDataURL() {
              return `data:image/webp;base64,crop-${renderCalls}`;
            },
          };
        },
      },
    });

    globalScope.__aiRepairCropGetDocument = () => {
      getDocumentCalls += 1;
      return {
        promise: Promise.resolve({
          numPages: 2,
          async getPage() {
            getPageCalls += 1;
            return {
              getViewport({ scale }: { scale: number }) {
                return { width: 612 * scale, height: 792 * scale };
              },
              render() {
                renderCalls += 1;
                const callNum = renderCalls;
                return {
                  cancel() {
                    cancelCalls += 1;
                  },
                  promise: Promise.resolve().then(() => {
                    if (callNum === 1 && abortControllerForLoop) {
                      abortControllerForLoop.abort();
                    }
                  }),
                };
              },
              cleanup() {
                cleanupCalls += 1;
              },
            };
          },
          cleanup() {},
          destroy() {},
        }),
        destroy: async () => {},
      };
    };

    const source = { kind: 'local-path' as const, path: 'C:/docs/abort-test.pdf' };
    const blocks = [
      makePositionedBlock('page-1-block-1', 50),
      makePositionedBlock('page-1-block-2', 160),
      makePositionedBlock('page-1-block-3', 270),
      makePositionedBlock('page-1-block-4', 380),
    ];

    // 1) 预先中止的 signal 不应加载文档、借用页面或创建任何 canvas。
    const preAborted = new AbortController();
    preAborted.abort();
    const preResult = await getPdfPageBlockCropDataUrls(source, 0, blocks, {
      mode: 'ai',
      format: 'webp',
      signal: preAborted.signal,
    });
    assert.equal(preResult.size, 0);
    assert.equal(getDocumentCalls, 0);
    assert.equal(getPageCalls, 0);
    assert.equal(renderCalls, 0);
    assert.equal(canvases.length, 0);

    // 2) 循环第 1 块渲染期间中止 signal：立即停止后续 3 块的 canvas 渲染并回收 page 与 canvas。
    abortControllerForLoop = new AbortController();
    const midLoopResult = await getPdfPageBlockCropDataUrls(source, 0, blocks, {
      mode: 'ai',
      format: 'webp',
      signal: abortControllerForLoop.signal,
    });
    assert.equal(renderCalls, 1, 'remaining blocks must not be rendered after abort');
    assert.equal(canvases.length, 1, 'must not allocate canvases for remaining blocks');
    assert.equal(cleanupCalls, 1, 'borrowed page must still be cleaned up');
    assert.equal(cancelCalls, 1, 'active renderTask should receive cancel on abort');
    assert.equal(midLoopResult.size, 0, 'aborted block must not be encoded or cached');
    for (const canvas of canvases) {
      assert.equal(canvas.width, 0);
      assert.equal(canvas.height, 0);
    }
  } finally {
    clearPdfBlockCropCache();
    globalScope.__aiRepairCropGetDocument = originalGetDocument;
    if (originalDocumentDescriptor) {
      Object.defineProperty(globalThis, 'document', originalDocumentDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'document');
    }
  }
});

test('BlockViewer AI repair uses latest blockReparseRef across blocks updates and aborts on mineruPath/parsePath switch', async () => {
  const require = createRequire(import.meta.url);
  const React = require('react') as typeof import('react');
  const { act } = React;
  const { createRoot } = require('react-dom/client') as typeof import('react-dom/client');

  interface CropInvocation {
    pageIndex: number;
    signal?: AbortSignal;
  }

  interface ReparseInvocation {
    signal?: AbortSignal;
    deferred: ReturnType<typeof createDeferred<{ reparsedText: string }>>;
  }

  const viewerHooks = {
    cropCalls: [] as CropInvocation[],
    reparseCalls: [] as ReparseInvocation[],
  };
  (globalThis as unknown as { __pqAiRepairViewerTest?: typeof viewerHooks }).__pqAiRepairViewerTest = viewerHooks;

  const bundle = await build({
    bundle: true,
    entryPoints: ['src/features/blocks/BlockViewer.tsx'],
    format: 'cjs',
    platform: 'node',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', 'lucide-react', 'katex'],
    plugins: [
      {
        name: 'stub-block-viewer-for-ai-repair',
        setup(pluginBuild) {
          pluginBuild.onResolve(
            {
              filter:
                /blockViewerContent|uiLanguage|pdfBlockCrop|blockReparse$|confirmHost|toast|assets|MultiBlockSelectionBar|BlockReparseModal|ParseEditsDialog/,
            },
            (args) => ({ path: args.path, namespace: 'stub' }),
          );
          pluginBuild.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
            if (args.path.includes('blockViewerContent')) {
              return {
                contents: `
                  import React from 'react';
                  export const BlockItem = React.memo(function BlockItem({ renderable, registerRef }) {
                    return React.createElement(
                      'div',
                      { ref: (el) => registerRef(renderable.block.blockId, el), 'data-block-id': renderable.block.blockId },
                      renderable.plainText,
                    );
                  });
                `,
                loader: 'js',
              };
            }
            if (args.path.includes('uiLanguage')) {
              return { contents: 'const l = (zh) => zh; export const useLocaleText = () => l;', loader: 'js' };
            }
            if (args.path.includes('pdfBlockCrop')) {
              return {
                contents: `
                  export const DEFAULT_AI_CROP_QUALITY = 0.9;
                  export const getPdfBlockCropDataUrl = async () => 'data:image/webp;base64,fallback';
                  export const getPdfPageBlockCropDataUrls = async (_source, pageIndex, blocks, options) => {
                    globalThis.__pqAiRepairViewerTest.cropCalls.push({ pageIndex, signal: options?.signal });
                    const map = new Map();
                    for (const block of blocks) {
                      map.set(block.blockId, 'data:image/webp;base64,' + block.blockId);
                    }
                    return map;
                  };
                `,
                loader: 'js',
              };
            }
            if (args.path.includes('blockReparse')) {
              return {
                contents: `
                  export const getAvailableReparseModelPresets = async () => ([{
                    id: 'vision-1',
                    name: 'Vision Test',
                    supportsVision: true,
                    apiKey: 'test-key',
                    baseUrl: 'https://vision.example.test',
                    model: 'vision-model',
                  }]);
                  export const reparseBlockWithAi = ({ signal }) => {
                    let resolve;
                    let reject;
                    const promise = new Promise((res, rej) => {
                      resolve = res;
                      reject = rej;
                    });
                    if (signal) {
                      const onAbort = () => {
                        const err = new Error('BLOCK_REPARSE_CANCELLED');
                        err.name = 'AbortError';
                        reject(err);
                      };
                      if (signal.aborted) onAbort();
                      else signal.addEventListener('abort', onAbort, { once: true });
                    }
                    globalThis.__pqAiRepairViewerTest.reparseCalls.push({ signal, deferred: { promise, resolve, reject } });
                    return promise;
                  };
                `,
                loader: 'js',
              };
            }
            if (args.path.includes('confirmHost')) {
              return { contents: 'export const confirmAction = async () => true;', loader: 'js' };
            }
            if (args.path.includes('toast')) {
              return { contents: 'export const toast = Object.assign(() => {}, { error() {} });', loader: 'js' };
            }
            if (args.path.includes('assets')) {
              return { contents: 'export const loadMineruAssetDataUrl = async () => "";', loader: 'js' };
            }
            if (args.path.includes('MultiBlockSelectionBar')) {
              return { contents: 'export const MultiBlockSelectionBar = () => null;', loader: 'js' };
            }
            if (args.path.includes('BlockReparseModal')) {
              return { contents: 'export const BlockReparseModal = () => null;', loader: 'js' };
            }
            if (args.path.includes('ParseEditsDialog')) {
              return { contents: 'export const ParseEditsDialog = () => null;', loader: 'js' };
            }
            return { contents: 'export default {};', loader: 'js' };
          });
        },
      },
    ],
  });

  const mod = { exports: {} as { default: React.ComponentType<Record<string, unknown>> } };
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, mod, mod.exports);
  const BlockViewer = mod.exports.default;

  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  });
  test.after(() => dom.window.close());

  class StubResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  const savedGlobals: Record<string, PropertyDescriptor | undefined> = {};
  const patchedGlobals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    HTMLDivElement: dom.window.HTMLDivElement,
    HTMLDialogElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    localStorage: dom.window.localStorage,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(16), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    ResizeObserver: StubResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [key, value] of Object.entries(patchedGlobals)) {
    savedGlobals[key] = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }

  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);

  const waitForCondition = async (predicate: () => boolean, timeoutMs = 4000) => {
    const start = Date.now();
    while (!predicate()) {
      if (Date.now() - start > timeoutMs) {
        throw new Error('timed out waiting for BlockViewer AI repair condition');
      }
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }
  };

  const findButtonByText = (label: string): HTMLButtonElement | undefined =>
    (Array.from(dom.window.document.querySelectorAll('button')) as HTMLButtonElement[]).find((btn) =>
      btn.textContent?.includes(label),
    );

  const makeViewerBlocks = (prefix: string): PositionedMineruBlock[] => [
    {
      blockId: 'page-1-block-1',
      pageIndex: 0,
      blockIndex: 0,
      type: 'paragraph',
      content: { text: `${prefix} garbled \uFFFD one` },
      bbox: [50, 80, 450, 150],
      bboxCoordinateSystem: 'normalized-1000',
    },
    {
      blockId: 'page-1-block-2',
      pageIndex: 0,
      blockIndex: 1,
      type: 'paragraph',
      content: { text: `${prefix} garbled \uFFFD two` },
      bbox: [50, 180, 450, 250],
      bboxCoordinateSystem: 'normalized-1000',
    },
  ];

  const makeReparseStub = (
    versionTag: string,
    onSave: (version: string, entries: ReadonlyArray<{ blockId: string; markdown: string }>) => Promise<void>,
  ): BlockReparseOverrideApi => ({
    overrides: {},
    hiddenBlockIds: new Set<string>(),
    edits: {},
    editCount: 0,
    staleCount: 0,
    effectiveBlocks: [],
    storageReady: true,
    storageError: '',
    getOverrideMarkdown: () => undefined,
    saveOverride: async (blockId, markdown) => {
      await onSave(versionTag, [{ blockId, markdown }]);
    },
    saveOverridesBatch: async (entries) => {
      await onSave(versionTag, entries);
    },
    deleteBlock: async () => undefined,
    restoreBlock: async () => undefined,
    restoreAll: async () => undefined,
  });

  const savedBatches: Array<{ version: string; ids: string[] }> = [];
  const doc1Blocks = makeViewerBlocks('doc1');
  const baseProps = {
    pdfSource: { kind: 'local-path' as const, path: 'C:/docs/paper1.pdf' },
    translations: {},
    translationDisplayMode: 'original' as const,
    translationLanguageLabel: '中文',
    activeBlockId: null,
    hoveredBlockId: null,
    scrollSignal: 0,
    compactMode: false,
    showBlockMeta: false,
    smoothScroll: false,
    onBlockClick: () => undefined,
  };

  try {
    dom.window.localStorage.setItem('paperquay:ai-repair:concurrency', '2');

    // 场景 1：AI 修复进行期间 blockReparse 与 blocks 引用刷新，落盘必须走最新 blockReparseRef。
    const reparseV1 = makeReparseStub('v1', async (version, entries) => {
      savedBatches.push({ version, ids: entries.map((e) => e.blockId) });
    });
    const reparseV2 = makeReparseStub('v2', async (version, entries) => {
      savedBatches.push({ version, ids: entries.map((e) => e.blockId) });
    });

    await act(async () => {
      root.render(React.createElement(BlockViewer, {
        ...baseProps,
        blocks: doc1Blocks,
        mineruPath: 'C:/cache/doc1/content_list.json',
        parsePath: 'C:/cache/doc1',
        blockReparse: reparseV1,
      }));
    });
    await waitForCondition(() => Boolean(findButtonByText('逐块 AI 视觉重析')));

    await act(async () => {
      findButtonByText('逐块 AI 视觉重析')!.click();
    });
    await waitForCondition(() => {
      const startBtn = findButtonByText('开始修复');
      return Boolean(startBtn && !startBtn.disabled);
    });

    await act(async () => {
      findButtonByText('开始修复')!.click();
    });
    await waitForCondition(() => viewerHooks.reparseCalls.length === 2);

    assert.equal(viewerHooks.cropCalls.length, 1);
    assert.ok(viewerHooks.cropCalls[0].signal instanceof AbortSignal, 'getPdfPageBlockCropDataUrls must receive AbortSignal');
    assert.equal(viewerHooks.cropCalls[0].signal?.aborted, false);

    // 运行中途以新的 blocks 和新的 blockReparse 实例重渲染，模拟后台刷新。
    await act(async () => {
      root.render(React.createElement(BlockViewer, {
        ...baseProps,
        blocks: doc1Blocks.map((b) => ({ ...b })),
        mineruPath: 'C:/cache/doc1/content_list.json',
        parsePath: 'C:/cache/doc1',
        blockReparse: reparseV2,
      }));
    });
    assert.equal(viewerHooks.cropCalls[0].signal?.aborted, false, 'same mineruPath/parsePath must not abort');

    await act(async () => {
      viewerHooks.reparseCalls[0].deferred.resolve({ reparsedText: 'Fixed 1' });
      viewerHooks.reparseCalls[1].deferred.resolve({ reparsedText: 'Fixed 2' });
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    await waitForCondition(() => savedBatches.length === 1);
    assert.deepEqual(savedBatches, [{ version: 'v2', ids: ['page-1-block-1', 'page-1-block-2'] }]);

    // 场景 2：再次启动批量修复后立即切换 mineruPath -> 必须立即中止在途 signal 且不得写入新文档。
    viewerHooks.cropCalls = [];
    viewerHooks.reparseCalls = [];
    const doc2Saves: string[] = [];
    const reparseDoc2 = makeReparseStub('doc2', async (_version, entries) => {
      doc2Saves.push(...entries.map((e) => e.blockId));
    });

    await waitForCondition(() => {
      const startBtn = findButtonByText('开始修复');
      return Boolean(startBtn && !startBtn.disabled);
    });
    await act(async () => {
      findButtonByText('开始修复')!.click();
    });
    await waitForCondition(() => viewerHooks.reparseCalls.length === 2);

    const activeCropSignal = viewerHooks.cropCalls[0]?.signal;
    const activeReparseSignal = viewerHooks.reparseCalls[0]?.signal;
    assert.ok(activeCropSignal && activeReparseSignal);
    assert.equal(activeCropSignal.aborted, false);
    assert.equal(activeReparseSignal.aborted, false);

    await act(async () => {
      root.render(React.createElement(BlockViewer, {
        ...baseProps,
        blocks: makeViewerBlocks('doc2'),
        mineruPath: 'C:/cache/doc2/content_list.json',
        parsePath: 'C:/cache/doc2',
        blockReparse: reparseDoc2,
      }));
    });

    assert.equal(activeCropSignal.aborted, true, 'switching mineruPath must abort crop signal');
    assert.equal(activeReparseSignal.aborted, true, 'switching mineruPath must abort in-flight AI repair');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    assert.deepEqual(doc2Saves, [], 'aborted repair from previous document must never write into new document');

    // 场景 3：仅切换 parsePath（mineruPath 不变）也必须立即中止在途 AI 修复。
    viewerHooks.cropCalls = [];
    viewerHooks.reparseCalls = [];
    await waitForCondition(() => {
      const startBtn = findButtonByText('开始修复');
      return Boolean(startBtn && !startBtn.disabled);
    });
    await act(async () => {
      findButtonByText('开始修复')!.click();
    });
    await waitForCondition(() => viewerHooks.reparseCalls.length === 2);

    const parsePathCropSignal = viewerHooks.cropCalls[0]?.signal;
    const parsePathReparseSignal = viewerHooks.reparseCalls[0]?.signal;
    assert.ok(parsePathCropSignal && parsePathReparseSignal);
    assert.equal(parsePathCropSignal.aborted, false);
    assert.equal(parsePathReparseSignal.aborted, false);

    await act(async () => {
      root.render(React.createElement(BlockViewer, {
        ...baseProps,
        blocks: makeViewerBlocks('doc2'),
        mineruPath: 'C:/cache/doc2/content_list.json',
        parsePath: 'C:/cache/doc2-reparse',
        blockReparse: reparseDoc2,
      }));
    });
    assert.equal(parsePathCropSignal.aborted, true, 'switching parsePath must abort crop signal');
    assert.equal(parsePathReparseSignal.aborted, true, 'switching parsePath must abort in-flight AI repair');
  } finally {
    await act(async () => {
      root.unmount();
    });
    delete (globalThis as unknown as { __pqAiRepairViewerTest?: unknown }).__pqAiRepairViewerTest;
    for (const [key, desc] of Object.entries(savedGlobals)) {
      if (desc) {
        Object.defineProperty(globalThis, key, desc);
      } else {
        Reflect.deleteProperty(globalThis, key);
      }
    }
  }
});
