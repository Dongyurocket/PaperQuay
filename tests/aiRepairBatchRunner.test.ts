import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_AI_REPAIR_CONCURRENCY,
  MAX_AI_REPAIR_CONCURRENCY,
  MIN_AI_REPAIR_CONCURRENCY,
  clampAiRepairConcurrency,
  isCancelledAiRepairError,
  isFatalAiRepairError,
  isRateLimitAiRepairError,
  orderAiRepairTargets,
  runAiRepairBatch,
  type AiRepairBatchProgress,
  type AiRepairBatchTarget,
  type AiRepairSuccessEntry,
} from '../src/features/blocks/aiRepairBatchRunner.ts';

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

test('clampAiRepairConcurrency clamps valid values into [1, 4] and falls back for invalid values', () => {
  assert.equal(DEFAULT_AI_REPAIR_CONCURRENCY, 3);
  assert.equal(MIN_AI_REPAIR_CONCURRENCY, 1);
  assert.equal(MAX_AI_REPAIR_CONCURRENCY, 4);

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
  assert.equal(clampAiRepairConcurrency(99), 4);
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

test('HTTP 429 fails block after single retry without infinite loop; non-fatal errors do not abort batch', async () => {
  const targets = [makeBlock(0, 0), makeBlock(0, 1), makeBlock(0, 2), makeBlock(0, 3)];
  const attempts = new Map<string, number>();
  const sleepCalls: number[] = [];

  const result = await runAiRepairBatch({
    targets,
    concurrency: 1,
    rateLimitBackoffMs: 1500,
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

  assert.equal(attempts.get('p0-b0'), 2);
  assert.equal(attempts.get('p0-b1'), 1);
  assert.equal(attempts.get('p0-b2'), 1);
  assert.equal(attempts.get('p0-b3'), 1);
  assert.equal(sleepCalls.length, 1);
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
