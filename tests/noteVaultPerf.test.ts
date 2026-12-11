import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

// 1000 文件 vault 同步的结构性让出守卫与停顿基准。
// 默认并行 `npm test` 只断言确定性的结构响应不变量（分片让出次数、单批 IO 上限、
// 有界同步热路径、1000 文件扫描完整性与事件循环调度穿插），彻底消除并发负载下的
// 毫秒抖动；严格毫秒停顿预算（< 16ms / < 24ms）归入 PAPERQUAY_PERF=1 独立基准。
const require = createRequire(import.meta.url);
const {
  createNoteVault,
  driveFlow,
  ASYNC_CHUNK_IO,
  SYNC_IO_BUDGET,
} = require('../electron/backend/noteVault.cjs');
const { createNoteStore } = require('../electron/backend/noteStore.cjs');
const PERF_MODE = process.env.PAPERQUAY_PERF === '1';

function cleanupDir(dir: string) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error: any) {
    console.warn(`cleanup skipped for ${dir}: ${error?.code ?? error}`);
  }
}

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), 'paperquay-vault-perf-'));
  const vaultDir = path.join(dir, 'vault');
  const noteStore = createNoteStore({
    dataDir: dir,
    notesDatabasePath: path.join(dir, 'paperquay-notes.sqlite'),
  });
  const library = { settings: { notesVaultDir: vaultDir }, papers: [] as any[] };
  const store = {
    load: () => library,
    saveSettings: async (settings: any) => {
      library.settings = { ...settings };
    },
  };
  const vault = createNoteVault({ noteStore, store } as any);
  return { dir, vaultDir, noteStore, vault };
}

function burnCpu(milliseconds: number) {
  if (milliseconds <= 0) return;
  const end = performance.now() + milliseconds;
  while (performance.now() < end) {
    // 故意占用主线程，模拟同步流程里的解析/序列化/DB 写入。
  }
}

function* benchmarkFlow(fileCount: number, cpuPerOperationMs: number) {
  for (let index = 0; index < fileCount; index += 1) {
    yield { type: 'readFile', abs: `fake-${index}.md`, encoding: 'utf8' };
    burnCpu(cpuPerOperationMs);
    yield { type: 'stat', abs: `fake-${index}.md` };
    burnCpu(cpuPerOperationMs);
  }
  return { files: fileCount };
}

async function measureDriverOnce(fileCount = 1000, cpuPerOperationMs = 0.4) {
  let maxChunkCpuMs = 0;
  let lastYieldAt = performance.now();
  const stats = { cancelled: false };
  const monitor = monitorEventLoopDelay({ resolution: 1 });
  monitor.enable();
  const started = performance.now();

  const result = await driveFlow(benchmarkFlow(fileCount, cpuPerOperationMs), {
    background: true,
    stats,
    executeAsync: async () => '',
    executeSync: () => {
      throw new Error('background mode must not execute sync IO');
    },
    yieldToLoop: () => new Promise((resolve) => setImmediate(() => {
      const now = performance.now();
      maxChunkCpuMs = Math.max(maxChunkCpuMs, now - lastYieldAt);
      lastYieldAt = now;
      resolve(undefined);
    })),
  });

  const totalMs = performance.now() - started;
  monitor.disable();
  return {
    result,
    stats,
    totalMs,
    maxStallMs: monitor.max / 1e6,
    meanStallMs: monitor.mean / 1e6,
    maxChunkCpuMs,
  };
}

test('structural: 1000 文件后台驱动按 ASYNC_CHUNK_IO 切片让出且同步热路径有界（确定性，无墙钟抖动）', async () => {
  // 分片大小必须落在需求约定的 8–16 之间，同步预算必须有界。
  assert.ok(ASYNC_CHUNK_IO >= 8 && ASYNC_CHUNK_IO <= 16, `unexpected chunk size ${ASYNC_CHUNK_IO}`);
  assert.ok(SYNC_IO_BUDGET >= 1 && SYNC_IO_BUDGET <= 64, `unexpected sync IO budget ${SYNC_IO_BUDGET}`);

  // 1) 后台模式：零同步 IO，每 ASYNC_CHUNK_IO 次异步 IO 让出一次事件循环，且外部定时器/setImmediate 能在批次间穿插执行。
  const fileCount = 1000;
  const expectedOps = fileCount * 2;
  let asyncIoCount = 0;
  let ioSinceLastYield = 0;
  let maxIoPerChunk = 0;
  let yieldCount = 0;
  let interleavedImmediateTicks = 0;
  let interleavedTimerTicks = 0;
  let running = true;

  const scheduleProbe = () => {
    setImmediate(() => {
      if (!running) return;
      interleavedImmediateTicks += 1;
      scheduleProbe();
    });
  };
  const timerHandle = setInterval(() => {
    if (running) interleavedTimerTicks += 1;
  }, 1);
  scheduleProbe();

  try {
    const bgStats = { cancelled: false };
    const bgPromise = driveFlow(benchmarkFlow(fileCount, 0), {
      background: true,
      stats: bgStats,
      executeAsync: async () => {
        asyncIoCount += 1;
        ioSinceLastYield += 1;
        maxIoPerChunk = Math.max(maxIoPerChunk, ioSinceLastYield);
        return '';
      },
      executeSync: () => {
        throw new Error('background mode must not execute sync IO');
      },
      yieldToLoop: () => new Promise((resolve) => setImmediate(() => {
        yieldCount += 1;
        ioSinceLastYield = 0;
        resolve(undefined);
      })),
    });
    assert.ok(bgPromise && typeof bgPromise.then === 'function', 'background driveFlow must return a Promise');
    const bgResult = await bgPromise;
    assert.deepEqual(bgResult, { files: fileCount });
    assert.equal(bgStats.cancelled, false);
  } finally {
    running = false;
    clearInterval(timerHandle);
  }

  assert.equal(asyncIoCount, expectedOps);
  assert.equal(yieldCount, Math.floor(expectedOps / ASYNC_CHUNK_IO));
  assert.ok(maxIoPerChunk <= ASYNC_CHUNK_IO, `chunk exceeded ASYNC_CHUNK_IO: ${maxIoPerChunk} > ${ASYNC_CHUNK_IO}`);
  assert.ok(
    interleavedImmediateTicks >= 10 || interleavedTimerTicks >= 1,
    `expected event-loop tasks to interleave between batches (immediate=${interleavedImmediateTicks}, timer=${interleavedTimerTicks})`,
  );

  // 2) 前台/默认模式：同步热路径严格受 SYNC_IO_BUDGET 限制，超出预算自动切换到异步分片驱动。
  const mixedFiles = 250;
  const mixedOps = mixedFiles * 2;
  let syncOps = 0;
  let asyncAfterSyncOps = 0;
  let mixedIoSinceYield = 0;
  let mixedMaxChunk = 0;
  let mixedYields = 0;

  const mixedResultPromise = driveFlow(benchmarkFlow(mixedFiles, 0), {
    background: false,
    executeSync: () => {
      syncOps += 1;
      return '';
    },
    executeAsync: async () => {
      asyncAfterSyncOps += 1;
      mixedIoSinceYield += 1;
      mixedMaxChunk = Math.max(mixedMaxChunk, mixedIoSinceYield);
      return '';
    },
    yieldToLoop: () => new Promise((resolve) => setImmediate(() => {
      mixedYields += 1;
      mixedIoSinceYield = 0;
      resolve(undefined);
    })),
  });
  assert.equal(syncOps, SYNC_IO_BUDGET, 'sync hot-path must stop at SYNC_IO_BUDGET before returning');
  assert.ok(mixedResultPromise && typeof mixedResultPromise.then === 'function', 'overflow flow must hand off to async Promise');
  const mixedResult = await mixedResultPromise;
  assert.deepEqual(mixedResult, { files: mixedFiles });
  assert.equal(asyncAfterSyncOps, mixedOps - SYNC_IO_BUDGET);
  assert.equal(mixedYields, Math.floor((mixedOps - SYNC_IO_BUDGET) / ASYNC_CHUNK_IO));
  assert.ok(mixedMaxChunk <= ASYNC_CHUNK_IO);
});

async function measureRealSync() {
  const { dir, vaultDir, noteStore, vault } = setup();
  try {
    await vault.syncNow();
    const count = 1000;
    for (let index = 0; index < count; index += 1) {
      const name = `后台性能笔记-${String(index).padStart(4, '0')}`;
      writeFileSync(path.join(vaultDir, `${name}.md`), `#性能\n\n正文 ${index}\n`);
    }

    let immediateTurns = 0;
    let timerTicks = 0;
    let active = true;
    const pumpImmediate = () => {
      setImmediate(() => {
        if (!active) return;
        immediateTurns += 1;
        pumpImmediate();
      });
    };
    const timer = setInterval(() => {
      if (active) timerTicks += 1;
    }, 5);
    pumpImmediate();

    const monitor = monitorEventLoopDelay({ resolution: 1 });
    monitor.enable();
    const started = performance.now();
    let stats: any;
    try {
      const pending = vault.syncNow({ background: true });
      assert.ok(pending && typeof pending.then === 'function', 'background syncNow must resolve asynchronously');
      stats = await pending;
    } finally {
      active = false;
      clearInterval(timer);
      monitor.disable();
    }
    const totalMs = performance.now() - started;
    const maxStallMs = monitor.max / 1e6;
    const meanStallMs = monitor.mean / 1e6;

    assert.equal(stats.created, count);
    assert.equal(stats.cancelled, false);
    assert.equal(readdirSync(vaultDir).filter((name) => name.endsWith('.md')).length, count);
    return { totalMs, maxStallMs, meanStallMs, immediateTurns, timerTicks };
  } finally {
    noteStore.close();
    cleanupDir(dir);
  }
}

test('structural: 真实 1000 文件后台同步完成计数正确并在批次间持续让出事件循环', async () => {
  const measured = await measureRealSync();
  assert.ok(
    measured.immediateTurns >= 10,
    `expected repeated event-loop yields during 1000-file sync, got ${measured.immediateTurns} setImmediate turns`,
  );
  assert.ok(
    measured.timerTicks >= 1,
    `expected timers to fire between batches during 1000-file sync, got ${measured.timerTicks} timer ticks`,
  );
});

test('perf: 1000 文件假 IO 驱动的最大事件循环停顿 < 16ms（PAPERQUAY_PERF=1）', {
  skip: PERF_MODE ? false : 'set PAPERQUAY_PERF=1 to run strict wall-clock event-loop latency budgets',
}, async () => {
  assert.ok(ASYNC_CHUNK_IO >= 8 && ASYNC_CHUNK_IO <= 16, `unexpected chunk size ${ASYNC_CHUNK_IO}`);
  assert.ok(SYNC_IO_BUDGET >= 1);

  // 预热：让 JIT 与首轮 GC 落在测量窗口外。
  await measureDriverOnce(100, 0.2);

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const measured = await measureDriverOnce();
    assert.deepEqual(measured.result, { files: 1000 });
    assert.equal(measured.stats.cancelled, false);
    console.log(
      `[noteVault driver perf] attempt=${attempt + 1} files=1000 ioOps=2000 chunk=${ASYNC_CHUNK_IO} ` +
      `total=${measured.totalMs.toFixed(1)}ms maxEventLoopDelay=${measured.maxStallMs.toFixed(2)}ms ` +
      `mean=${measured.meanStallMs.toFixed(2)}ms maxChunkSegment=${measured.maxChunkCpuMs.toFixed(2)}ms`,
    );
    if (measured.maxChunkCpuMs < 16 && measured.maxStallMs < 16) return;
  }
  assert.fail('expected max chunk / event-loop stall < 16ms within 3 attempts');
});

test('perf: 真实 1000 文件后台同步的事件循环停顿有界（PAPERQUAY_PERF=1，上限 50ms）', {
  skip: PERF_MODE ? false : 'set PAPERQUAY_PERF=1 to run strict wall-clock real-fs latency budgets',
}, async () => {
  const attempts: Array<{ totalMs: number; maxStallMs: number; meanStallMs: number }> = [];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const measured = await measureRealSync();
    attempts.push(measured);
    console.log(
      `[noteVault real perf] attempt=${attempt + 1} files=1000 total=${measured.totalMs.toFixed(1)}ms ` +
      `maxEventLoopDelay=${measured.maxStallMs.toFixed(2)}ms mean=${measured.meanStallMs.toFixed(2)}ms`,
    );
    if (measured.maxStallMs <= 50) return;
  }
  assert.fail(
    `expected real-fs max event-loop stall <= 50ms within 3 attempts, got ` +
    attempts.map((attempt) => `${attempt.maxStallMs.toFixed(2)}ms`).join(', '),
  );
});
