import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { build, stop as stopEsbuild } from 'esbuild';

import {
  createAiRepairPageCropScheduler,
  DEFAULT_AI_REPAIR_CROP_MAX_BYTES,
  isCancelledAiRepairError,
  isRateLimitAiRepairError,
  type AiRepairBatchTarget,
} from '../src/features/blocks/aiRepairBatchRunner.ts';

test.after(stopEsbuild);

const require = createRequire(import.meta.url);
const appSettingsContract = require('../src/shared/appSettingsContract.cjs');
const { createAppSettingsStore } = require('../electron/backend/appSettings.cjs');
const { openAiChat, createOpenAiHttpError } = require('../electron/backend/openAiTransport.cjs');
const { createAiCommands } = require('../electron/backend/aiCommands.cjs');
const overviewModule = require('../electron/backend/rag/overview.cjs');

async function loadBundledTs<T>(entryPoint: string, bridgeMock?: string): Promise<T> {
  const bundle = await build({
    bundle: true,
    entryPoints: [entryPoint],
    format: 'cjs',
    platform: 'node',
    sourcemap: false,
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom'],
    plugins: bridgeMock
      ? [
          {
            name: 'mock-electron-core',
            setup(pluginBuild) {
              pluginBuild.onResolve({ filter: /platform\/electron\/core(\.ts)?$/ }, () => ({
                path: 'mock-core',
                namespace: 'stub',
              }));
              pluginBuild.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
                loader: 'js',
                contents: bridgeMock,
              }));
            },
          },
        ]
      : [],
  });

  const mod = { exports: {} as T };
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(
    require,
    mod,
    mod.exports,
  );
  return mod.exports;
}

test('aiRepairBatchSize = 0 ("all") survives contract, readerShared, disk persistence, and appSettingsCache reload', async () => {
  assert.equal(appSettingsContract.AI_REPAIR_CONCURRENCY_MIN, 1);
  assert.equal(appSettingsContract.AI_REPAIR_CONCURRENCY_DEFAULT, 3);
  assert.equal(appSettingsContract.AI_REPAIR_CONCURRENCY_MAX, 16);
  assert.equal(appSettingsContract.AI_REPAIR_BATCH_SIZE_DEFAULT, 20);
  assert.deepEqual([...appSettingsContract.AI_REPAIR_BATCH_SIZE_PRESETS], [20, 50, 100, 200, 0]);
  assert.equal(appSettingsContract.OVERVIEW_CONCURRENCY_MIN, 1);
  assert.equal(appSettingsContract.OVERVIEW_CONCURRENCY_DEFAULT, 3);
  assert.equal(appSettingsContract.OVERVIEW_CONCURRENCY_MAX, 32);
  assert.equal(appSettingsContract.OVERVIEW_LOW_REASONING_DEFAULT, false);
  assert.ok(appSettingsContract.SETTING_KEYS.includes('aiRepairBatchSize'));
  assert.ok(appSettingsContract.SETTING_KEYS.includes('overviewConcurrency'));
  assert.ok(appSettingsContract.SETTING_KEYS.includes('overviewLowReasoning'));

  // Direct normalizer checks: 0 must NEVER be swallowed by || default.
  assert.equal(appSettingsContract.normalizeAiRepairBatchSize(0), 0);
  assert.equal(appSettingsContract.normalizeAiRepairBatchSize('0'), 0);
  assert.equal(appSettingsContract.normalizeAiRepairBatchSize(undefined), 20);
  assert.equal(appSettingsContract.normalizeAiRepairBatchSize(null), 20);
  assert.equal(appSettingsContract.normalizeAiRepairBatchSize(''), 20);
  assert.equal(appSettingsContract.normalizeAiRepairBatchSize(-5), 20);
  assert.equal(appSettingsContract.normalizeAiRepairBatchSize(50), 50);
  assert.equal(appSettingsContract.normalizeAiRepairBatchSize(25_000), 10_000);
  assert.equal(appSettingsContract.normalizeAiRepairConcurrency(12), 12);
  assert.equal(appSettingsContract.normalizeAiRepairConcurrency(99), 16);
  assert.equal(appSettingsContract.normalizeAiRepairConcurrency(undefined), 3);
  assert.equal(appSettingsContract.normalizeOverviewConcurrency(undefined), 3);
  assert.equal(appSettingsContract.normalizeOverviewConcurrency(6), 6);
  assert.equal(appSettingsContract.normalizeOverviewConcurrency(9), 9);
  assert.equal(appSettingsContract.normalizeOverviewConcurrency(16), 16);
  assert.equal(appSettingsContract.normalizeOverviewConcurrency(32), 32);
  assert.equal(appSettingsContract.normalizeOverviewConcurrency(33), 32);
  assert.equal(appSettingsContract.normalizeOverviewConcurrency(99), 32);
  assert.equal(appSettingsContract.normalizeOverviewConcurrency(0), 1);
  assert.equal(appSettingsContract.normalizeOverviewLowReasoning(undefined), false);
  assert.equal(appSettingsContract.normalizeOverviewLowReasoning(false), false);
  assert.equal(appSettingsContract.normalizeOverviewLowReasoning('true'), false);
  assert.equal(appSettingsContract.normalizeOverviewLowReasoning(true), true);

  // Disk persistence + reload through createAppSettingsStore
  const tempDir = mkdtempSync(path.join(tmpdir(), 'pq-phase1-settings-'));
  const configPath = path.join(tempDir, '.settings', 'paperquay.config.json');
  try {
    const store = createAppSettingsStore({ appPaths: { dataDir: tempDir, configPath } });
    const initial = store.getPublic();
    assert.equal(initial.settings.aiRepairBatchSize, 20);
    assert.equal(initial.settings.overviewConcurrency, 3);
    assert.equal(initial.settings.overviewLowReasoning, false);

    const patched = store.patch(
      { aiRepairBatchSize: 0, aiRepairConcurrency: 12, overviewConcurrency: 32, overviewLowReasoning: true },
      { expectedRevision: initial.revision },
    );
    assert.equal(patched.ok, true);
    assert.equal(patched.settings.aiRepairBatchSize, 0);
    assert.equal(patched.settings.aiRepairConcurrency, 12);
    assert.equal(patched.settings.overviewConcurrency, 32);
    assert.equal(patched.settings.overviewLowReasoning, true);

    const clampedPatch = store.patch(
      { overviewConcurrency: 99 },
      { expectedRevision: patched.revision },
    );
    assert.equal(clampedPatch.ok, true);
    assert.equal(clampedPatch.settings.overviewConcurrency, 32);

    const reloaded = createAppSettingsStore({ appPaths: { dataDir: tempDir, configPath } }).getPublic();
    assert.equal(reloaded.settings.aiRepairBatchSize, 0, '0 must survive persistence and reload');
    assert.equal(reloaded.settings.aiRepairConcurrency, 12);
    assert.equal(reloaded.settings.overviewConcurrency, 32);
    assert.equal(reloaded.settings.overviewLowReasoning, true);
  } finally {
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // readerShared.normalizeReaderSettings must preserve 0 and clamp ranges
  const readerShared = await loadBundledTs<typeof import('../src/features/reader/readerShared.ts')>(
    'src/features/reader/readerShared.ts',
  );
  assert.equal(readerShared.DEFAULT_SETTINGS.aiRepairConcurrency, 3);
  assert.equal(readerShared.DEFAULT_SETTINGS.aiRepairBatchSize, 20);
  assert.equal(readerShared.DEFAULT_SETTINGS.aiRepairLowReasoning, false);
  assert.equal(readerShared.DEFAULT_SETTINGS.overviewConcurrency, 3);
  assert.equal(readerShared.DEFAULT_SETTINGS.overviewLowReasoning, false);
  const normalizedAll = readerShared.normalizeReaderSettings({
    aiRepairBatchSize: 0,
    aiRepairConcurrency: 16,
    overviewConcurrency: 32,
    overviewLowReasoning: true,
  });
  assert.equal(normalizedAll.aiRepairBatchSize, 0);
  assert.equal(normalizedAll.aiRepairConcurrency, 16);
  assert.equal(normalizedAll.overviewConcurrency, 32);
  assert.equal(normalizedAll.overviewLowReasoning, true);
  const normalizedClamped = readerShared.normalizeReaderSettings({
    overviewConcurrency: 99,
  });
  assert.equal(normalizedClamped.overviewConcurrency, 32);
  assert.equal(normalizedClamped.overviewLowReasoning, false);

  // appSettingsCache round-trip for aiRepairBatchSize = 0
  const state = {
    version: 2,
    revision: 1,
    settings: {} as Record<string, unknown>,
    zoteroLocalDataDir: '',
    leftSidebarCollapsed: false,
    updatedAt: 1,
  };
  (globalThis as unknown as Record<string, unknown>).__pqPhase1SettingsBridge = async (
    cmd: string,
    args: { patch?: Record<string, unknown> } = {},
  ) => {
    if (cmd === 'app_settings_get') return { ...state, settings: { ...state.settings } };
    if (cmd === 'app_settings_get_secrets') return {};
    if (cmd === 'app_settings_patch') {
      state.settings = { ...state.settings, ...(args.patch ?? {}) };
      state.revision += 1;
      return { ok: true, ...state, settings: { ...state.settings } };
    }
    throw new Error(`unexpected ipc: ${cmd}`);
  };

  try {
    const cache = await loadBundledTs<typeof import('../src/app/settings/appSettingsCache.ts')>(
      'src/app/settings/appSettingsCache.ts',
      `export async function invoke(cmd, args) { return globalThis.__pqPhase1SettingsBridge(cmd, args); }`,
    );
    cache.resetAppSettingsCache();
    await cache.hydrateAppSettings();
    assert.equal(cache.getAiRepairBatchSizePreference(), 20);
    assert.equal(cache.getOverviewConcurrencyPreference(), 3);
    assert.equal(cache.getOverviewLowReasoningPreference(), false);

    const outcome = await cache.saveAiRepairBatchSizePreference(0);
    assert.equal(outcome.ok, true);
    assert.equal(state.settings.aiRepairBatchSize, 0);
    assert.equal(cache.getAiRepairBatchSizePreference(), 0);

    const overviewConcOutcome = await cache.saveOverviewConcurrencyPreference(24);
    assert.equal(overviewConcOutcome.ok, true);
    assert.equal(state.settings.overviewConcurrency, 24);
    assert.equal(cache.getOverviewConcurrencyPreference(), 24);

    const overviewLowOutcome = await cache.saveOverviewLowReasoningPreference(true);
    assert.equal(overviewLowOutcome.ok, true);
    assert.equal(state.settings.overviewLowReasoning, true);
    assert.equal(cache.getOverviewLowReasoningPreference(), true);

    // Reload cache from persisted state
    cache.resetAppSettingsCache();
    await cache.hydrateAppSettings();
    assert.equal(cache.getAiRepairBatchSizePreference(), 0, '0 must survive appSettingsCache reload');
    assert.equal(cache.getOverviewConcurrencyPreference(), 24);
    assert.equal(cache.getOverviewLowReasoningPreference(), true);
  } finally {
    delete (globalThis as unknown as Record<string, unknown>).__pqPhase1SettingsBridge;
  }
});

test('structured HTTP 429 and Retry-After (seconds and HTTP-date) propagate from openAiTransport -> aiCommands -> blockReparse', async (t) => {
  // 1. Direct helper supports both numeric seconds and HTTP-date headers
  const secondsResp = new Response('rate limited', {
    status: 429,
    headers: { 'Retry-After': '4' },
  });
  const secondsErr = createOpenAiHttpError(secondsResp, 'OpenAI-compatible chat', 'rate limited');
  assert.equal(secondsErr.httpStatus, 429);
  assert.equal(secondsErr.retryable, true);
  assert.equal(secondsErr.retryAfterMs, 4000);

  const futureDate = new Date(Date.now() + 7_000).toUTCString();
  const dateResp = new Response('rate limited', {
    status: 429,
    headers: { 'Retry-After': futureDate },
  });
  const dateErr = createOpenAiHttpError(dateResp, 'OpenAI-compatible chat', 'rate limited');
  assert.equal(dateErr.httpStatus, 429);
  assert.equal(dateErr.retryable, true);
  assert.ok(dateErr.retryAfterMs >= 4_000 && dateErr.retryAfterMs <= 8_000, `got ${dateErr.retryAfterMs}`);

  // 2. End-to-end through aiCommands.reparse_block_openai_compatible -> Electron IPC string -> blockReparse.parseStructuredReparseError
  t.mock.method(globalThis, 'fetch', async () =>
    new Response(JSON.stringify({ error: { message: 'quota throttled' } }), {
      status: 429,
      headers: { 'Retry-After': '6' },
    }),
  );

  const commands = createAiCommands({});
  let caughtFromMain: any;
  try {
    await commands.reparse_block_openai_compatible({
      options: {
        baseUrl: 'https://example.invalid/v1',
        apiKey: 'sk-test',
        model: 'vision-test',
        supportsVision: true,
        text: 'OCR',
        maxRetries: 0,
      },
    });
  } catch (error) {
    caughtFromMain = error;
  }

  assert.ok(caughtFromMain instanceof Error);
  const mainErr = caughtFromMain as Error & {
    httpStatus?: number;
    retryable?: boolean;
    retryAfterMs?: number;
  };
  assert.equal(mainErr.httpStatus, 429);
  assert.equal(mainErr.retryable, true);
  assert.equal(mainErr.retryAfterMs, 6000);
  assert.match(mainErr.message, /\[PQ_HTTP_META:/);

  // Simulate Electron IPC stripping custom Error properties and prepending IPC wrapper text
  const ipcSerializedError = new Error(
    `Error invoking remote method 'reparse_block_openai_compatible': Error: ${caughtFromMain.message}`,
  );
  const blockReparse = await loadBundledTs<typeof import('../src/services/blockReparse.ts')>(
    'src/services/blockReparse.ts',
    `export async function invoke() { throw new Error('unused'); }`,
  );
  const parsed = blockReparse.parseStructuredReparseError(ipcSerializedError);
  assert.equal(parsed.httpStatus, 429);
  assert.equal(parsed.retryable, true);
  assert.equal(parsed.retryAfterMs, 6000);
  assert.equal(parsed.message.includes('[PQ_HTTP_META:'), false, 'display message must strip raw meta token');
  assert.equal(isRateLimitAiRepairError(parsed), true);
  assert.equal(isCancelledAiRepairError(parsed), false);
});

test('B-P1-4: openAiChat non-streaming body-read timeout converts raw AbortError into TimeoutError, never AbortError', async (t) => {
  // Case A: 200 OK headers arrive immediately, then response.text() hangs until timeoutMs aborts signal
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    const signal = init?.signal;
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: () =>
        new Promise<string>((_resolve, reject) => {
          const onAbort = () => {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            reject(err);
          };
          if (signal?.aborted) onAbort();
          else signal?.addEventListener('abort', onAbort, { once: true });
        }),
    } as unknown as Response;
  });

  await assert.rejects(
    openAiChat(
      { baseUrl: 'https://example.invalid/v1', apiKey: 'sk-test', model: 'gpt-4o-mini' },
      [{ role: 'user', content: 'hi' }],
      { timeoutMs: 25, maxRetries: 0 },
    ),
    (err: any) => {
      assert.equal(err?.name, 'TimeoutError', `expected TimeoutError, got ${err?.name}`);
      assert.match(String(err?.message), /AGENT_MODEL_TIMEOUT/);
      assert.equal(isCancelledAiRepairError(err), false, 'body timeout must NEVER be classified as user cancel');
      return true;
    },
  );

  // Case B: 500 error response whose error body response.text() also stalls until timeoutMs
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    const signal = init?.signal;
    return {
      ok: false,
      status: 500,
      headers: new Headers(),
      text: () =>
        new Promise<string>((_resolve, reject) => {
          const onAbort = () => {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            reject(err);
          };
          if (signal?.aborted) onAbort();
          else signal?.addEventListener('abort', onAbort, { once: true });
        }),
    } as unknown as Response;
  });

  await assert.rejects(
    openAiChat(
      { baseUrl: 'https://example.invalid/v1', apiKey: 'sk-test', model: 'gpt-4o-mini' },
      [{ role: 'user', content: 'hi' }],
      { timeoutMs: 25, maxRetries: 0 },
    ),
    (err: any) => {
      assert.equal(err?.name, 'TimeoutError');
      assert.match(String(err?.message), /AGENT_MODEL_TIMEOUT/);
      return true;
    },
  );
});

test('reparse_block_openai_compatible shares a single destroyed listener per senderId across concurrent requests and cleans up', async (t) => {
  const resolvers: Array<() => void> = [];
  const signals: AbortSignal[] = [];

  t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    if (init?.signal) signals.push(init.signal);
    return await new Promise<Response>((resolve, reject) => {
      const onAbort = () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      };
      init?.signal?.addEventListener('abort', onAbort, { once: true });
      resolvers.push(() => {
        init?.signal?.removeEventListener('abort', onAbort);
        resolve(new Response(JSON.stringify({ choices: [{ message: { content: 'fixed' } }] }), { status: 200 }));
      });
    });
  });

  const commands = createAiCommands({});
  const sender = Object.assign(new EventEmitter(), { id: 777, isDestroyed: () => false });
  const event = { sender };
  const baseOptions = {
    baseUrl: 'https://example.invalid/v1',
    apiKey: 'sk-test',
    model: 'vision-test',
    supportsVision: true,
    text: 'OCR',
    maxRetries: 0,
  };

  // Launch 10 concurrent block reparses for the same sender
  const batch1 = Array.from({ length: 10 }, (_, idx) =>
    commands.reparse_block_openai_compatible(
      { requestId: `req-shared-${idx}`, options: baseOptions },
      event,
    ),
  );
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(
    sender.listenerCount('destroyed'),
    1,
    '10 concurrent requests must share exactly ONE destroyed listener per sender',
  );

  // Resolve all 10 -> listener must be removed cleanly
  while (resolvers.length > 0) {
    resolvers.shift()!();
  }
  const results = await Promise.all(batch1);
  assert.equal(results.length, 10);
  assert.equal(sender.listenerCount('destroyed'), 0, 'destroyed listener must be cleaned up once idle');

  // Launch 6 concurrent requests then emit destroyed -> all 6 abort cleanly and listener count returns to 0
  signals.length = 0;
  const batch2 = Array.from({ length: 6 }, (_, idx) =>
    commands.reparse_block_openai_compatible(
      { requestId: `req-destroy-${idx}`, options: baseOptions },
      event,
    ),
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sender.listenerCount('destroyed'), 1);

  sender.emit('destroyed');
  const settled = await Promise.allSettled(batch2);
  assert.equal(settled.every((item) => item.status === 'rejected'), true);
  assert.equal(signals.every((sig) => sig.aborted), true);
  assert.equal(sender.listenerCount('destroyed'), 0);
});

test('overview concurrency expands to 32 while preserving default 3', () => {
  assert.equal(overviewModule.DEFAULT_OVERVIEW_CONCURRENCY, 3);
  assert.equal(overviewModule.MIN_OVERVIEW_CONCURRENCY, 1);
  assert.equal(overviewModule.MAX_OVERVIEW_CONCURRENCY, 32);
});

test('createAiRepairPageCropScheduler enforces byte budget, page window, per-page eviction, and retry fallback', async () => {
  const targets: AiRepairBatchTarget[] = [
    { blockId: 'p0-b0', pageIndex: 0, blockIndex: 0 },
    { blockId: 'p0-b1', pageIndex: 0, blockIndex: 1 },
    { blockId: 'p1-b0', pageIndex: 1, blockIndex: 0 },
    { blockId: 'p2-b0', pageIndex: 2, blockIndex: 0 },
  ];

  const pageLoadCounts = new Map<number, number>();
  const fallbackCalls: string[] = [];
  const controller = new AbortController();
  const payload500 = 'x'.repeat(500);

  const scheduler = createAiRepairPageCropScheduler({
    targets,
    maxBytes: 1200,
    estimatedBytesPerBlock: 550,
    maxActivePages: 2,
    signal: controller.signal,
    loadPageCrops: async (pageIndex, pageBlocks) => {
      pageLoadCounts.set(pageIndex, (pageLoadCounts.get(pageIndex) ?? 0) + 1);
      const map = new Map<string, string>();
      for (const block of pageBlocks) {
        map.set(block.blockId, `${block.blockId}:${payload500}`);
      }
      return map;
    },
    loadFallbackCrop: async (block) => {
      fallbackCalls.push(block.blockId);
      return `fallback:${block.blockId}`;
    },
  });

  // Consume p0-b0: page 0 loads once (both blocks), p0-b0 is consumed immediately leaving only p0-b1 (~506 bytes)
  const crop00 = await scheduler.resolveCrop(targets[0], controller.signal);
  assert.ok(crop00?.startsWith('p0-b0:'));
  assert.equal(pageLoadCounts.get(0), 1);
  assert.equal(scheduler.getStats().activePages, 1);

  // Start p1-b0 while p0-b1 is still unconsumed; page 1 loads and consumes p1-b0 immediately -> page 1 evicted
  const crop10 = await scheduler.resolveCrop(targets[2], controller.signal);
  assert.ok(crop10?.startsWith('p1-b0:'));
  assert.equal(scheduler.getStats().evictedPages, 1);

  // Consume p0-b1: page 0 is NOT re-decoded (shared!), and page 0 is evicted immediately on last block
  const crop01 = await scheduler.resolveCrop(targets[1], controller.signal);
  assert.ok(crop01?.startsWith('p0-b1:'));
  assert.equal(pageLoadCounts.get(0), 1, 'same-page blocks must share a single page decode');
  assert.equal(scheduler.getStats().activePages, 0);
  assert.equal(scheduler.getStats().retainedBytes, 0);
  assert.equal(scheduler.getStats().evictedPages, 2);

  // Consume p2-b0 -> loaded and immediately evicted
  const crop20 = await scheduler.resolveCrop(targets[3], controller.signal);
  assert.ok(crop20?.startsWith('p2-b0:'));
  assert.equal(scheduler.getStats().activePages, 0);
  assert.equal(scheduler.getStats().retainedBytes, 0);
  assert.equal(scheduler.getStats().evictedPages, 3);
  assert.ok(scheduler.getStats().peakActivePages <= 2);

  // Retry of an already-consumed/evicted block uses single-block fallback without pinning the page
  const retryCrop = await scheduler.resolveCrop(targets[0], controller.signal);
  assert.equal(retryCrop, 'fallback:p0-b0');
  assert.deepEqual(fallbackCalls, ['p0-b0']);
  assert.equal(scheduler.getStats().activePages, 0);
  scheduler.dispose();
});

test('single-page 40 MiB crops decode in chunks within the 24 MiB budget', async () => {
  const mib = 1024 * 1024;
  const targets = Array.from({ length: 40 }, (_, blockIndex) => ({
    blockId: String(blockIndex), pageIndex: 0, blockIndex,
  }));
  const controller = new AbortController();
  const chunkSizes: number[] = [];
  const scheduler = createAiRepairPageCropScheduler({
    targets, signal: controller.signal,
    loadPageCrops: async (_pageIndex, chunk) => {
      chunkSizes.push(chunk.length);
      assert.ok(scheduler.getStats().reservedInFlightBytes + scheduler.getStats().retainedBytes <= DEFAULT_AI_REPAIR_CROP_MAX_BYTES);
      await new Promise((resolve) => setImmediate(resolve));
      return new Map(chunk.map((block) => [block.blockId, 'x'.repeat(mib)]));
    },
  });
  try {
    for (let index = 0; index < targets.length; index += 16) {
      const crops = await Promise.all(targets.slice(index, index + 16).map((block) =>
        scheduler.resolveCrop(block, controller.signal)));
      assert.ok(crops.every((crop) => crop?.length === mib));
    }
    const stats = scheduler.getStats();
    assert.ok(chunkSizes.length >= 2);
    assert.ok(chunkSizes.every((size) => size <= 24));
    assert.ok(stats.peakRetainedBytes <= DEFAULT_AI_REPAIR_CROP_MAX_BYTES);
    assert.ok(stats.peakInFlightPlusRetained <= DEFAULT_AI_REPAIR_CROP_MAX_BYTES);
    assert.equal(stats.retainedBytes, 0);
    assert.equal(stats.reservedInFlightBytes, 0);
    assert.equal(stats.activePages, 0);
  } finally { scheduler.dispose(); }
});

test('sixteen concurrent page decodes synchronously reserve the shared crop budget', async () => {
  const mib = 1024 * 1024;
  const targets = Array.from({ length: 16 }, (_, pageIndex) => ({
    blockId: String(pageIndex), pageIndex, blockIndex: 0,
  }));
  const controller = new AbortController();
  let active = 0;
  let peakActive = 0;
  const scheduler = createAiRepairPageCropScheduler({
    targets, signal: controller.signal, estimatedBytesPerBlock: 4 * mib,
    maxActivePages: 16,
    loadPageCrops: async (_pageIndex, chunk) => {
      active += 1;
      peakActive = Math.max(peakActive, active);
      assert.ok(scheduler.getStats().reservedInFlightBytes + scheduler.getStats().retainedBytes <= DEFAULT_AI_REPAIR_CROP_MAX_BYTES);
      await new Promise((resolve) => setImmediate(resolve));
      active -= 1;
      return new Map(chunk.map((block) => [block.blockId, 'x'.repeat(4 * mib)]));
    },
  });
  try {
    const crops = await Promise.all(targets.map((block) => scheduler.resolveCrop(block, controller.signal)));
    assert.equal(crops.length, 16);
    assert.equal(peakActive, 6);
    assert.ok(scheduler.getStats().peakRetainedBytes <= DEFAULT_AI_REPAIR_CROP_MAX_BYTES);
    assert.ok(scheduler.getStats().peakInFlightPlusRetained <= DEFAULT_AI_REPAIR_CROP_MAX_BYTES);
    assert.equal(scheduler.getStats().reservedInFlightBytes, 0);
    assert.equal(scheduler.getStats().retainedBytes, 0);
  } finally { scheduler.dispose(); }
});

test('mid-flight abort releases reservations and all waiters even when a loader ignores abort', async () => {
  const targets = Array.from({ length: 16 }, (_, pageIndex) => ({
    blockId: String(pageIndex), pageIndex, blockIndex: 0,
  }));
  const controller = new AbortController();
  const finish: Array<() => void> = [];
  const returnedMaps: Array<Map<string, string>> = [];
  const scheduler = createAiRepairPageCropScheduler({
    targets, signal: controller.signal, maxBytes: 1200, estimatedBytesPerBlock: 600,
    maxActivePages: 16,
    loadPageCrops: async (_pageIndex, chunk) => {
      await new Promise<void>((resolve) => { finish.push(resolve); });
      const crops = new Map(chunk.map((block) => [block.blockId, 'x'.repeat(600)]));
      returnedMaps.push(crops);
      return crops;
    },
  });
  const results = Promise.allSettled(targets.map((block) => scheduler.resolveCrop(block, controller.signal)));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(finish.length, 2);
  controller.abort();
  assert.ok((await results).every((result) => result.status === 'rejected'));
  assert.equal(scheduler.getStats().reservedInFlightBytes, 0);
  assert.equal(scheduler.getStats().retainedBytes, 0);
  assert.equal(scheduler.getStats().activePages, 0);
  finish.forEach((resolve) => resolve());
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(returnedMaps.every((crops) => crops.size === 0));
  assert.ok(scheduler.getStats().peakRetainedBytes <= 1200);
  assert.ok(scheduler.getStats().peakInFlightPlusRetained <= 1200);
});

test('underestimated crops evict unclaimed siblings and raise the next chunk estimate', async () => {
  const targets = Array.from({ length: 6 }, (_, blockIndex) => ({
    blockId: String(blockIndex), pageIndex: 0, blockIndex,
  }));
  const controller = new AbortController();
  const chunks: number[] = [];
  const scheduler = createAiRepairPageCropScheduler({
    targets, signal: controller.signal, maxBytes: 1200, estimatedBytesPerBlock: 200,
    loadPageCrops: async (_pageIndex, chunk) => {
      chunks.push(chunk.length);
      return new Map(chunk.map((block) => [block.blockId, 'x'.repeat(600)]));
    },
  });
  try {
    for (const block of targets) {
      assert.equal((await scheduler.resolveCrop(block, controller.signal))?.length, 600);
      assert.ok(scheduler.getStats().retainedBytes <= 1200);
    }
    assert.equal(chunks[0], 6);
    assert.ok(chunks.slice(1).every((size) => size <= 2));
    assert.ok(scheduler.getStats().peakRetainedBytes <= 1200);
    assert.ok(scheduler.getStats().peakInFlightPlusRetained <= 1200);
  } finally { scheduler.dispose(); }
});

test('a single crop exceeding the budget still makes progress and releases its page', async () => {
  const targets = [{ blockId: 'oversize', pageIndex: 0, blockIndex: 0 }];
  const controller = new AbortController();
  const scheduler = createAiRepairPageCropScheduler({
    targets, signal: controller.signal, maxBytes: 100, estimatedBytesPerBlock: 600,
    loadPageCrops: async (_pageIndex, chunk) => {
      assert.equal(chunk.length, 1);
      return new Map([[chunk[0].blockId, 'x'.repeat(600)]]);
    },
  });
  try {
    assert.equal((await scheduler.resolveCrop(targets[0], controller.signal))?.length, 600);
    assert.equal(scheduler.getStats().retainedBytes, 0);
    assert.equal(scheduler.getStats().reservedInFlightBytes, 0);
    assert.equal(scheduler.getStats().activePages, 0);
  } finally { scheduler.dispose(); }
});

test('R3-P1-02: empty crop results cannot evict a replacement decode on the same page', async () => {
  const prime = { blockId: 'prime', pageIndex: 0, blockIndex: 0 };
  const blocks = Array.from({ length: 16 }, (_, blockIndex) => ({
    blockId: `crop-${blockIndex}`, pageIndex: 1, blockIndex,
  }));
  const crop = 'x'.repeat(4 * 1024 * 1024);
  const { signal } = new AbortController();
  const chunks: number[] = [];
  const fallbacks: string[] = [];
  const scheduler = createAiRepairPageCropScheduler({
    targets: [prime, ...blocks], signal,
    loadPageCrops: async (page, chunk) => {
      if (page === 0) return new Map([[prime.blockId, crop]]);
      chunks.push(chunk.length);
      if (chunks.length === 1) return new Map();
      await new Promise((resolve) => setImmediate(resolve));
      return new Map(chunk.map(({ blockId }) => [blockId, crop]));
    },
    loadFallbackCrop: async ({ blockId }) => {
      fallbacks.push(blockId);
      return blockId;
    },
  });
  try {
    assert.equal(await scheduler.resolveCrop(prime, signal), crop);
    const results = await Promise.all(blocks.map((block) => scheduler.resolveCrop(block, signal)));
    const stats = scheduler.getStats();
    assert.equal(chunks[0], 6);
    assert.ok(stats.peakInFlightPlusRetained <= DEFAULT_AI_REPAIR_CROP_MAX_BYTES,
      `peak bytes ${stats.peakInFlightPlusRetained}, fallbacks ${fallbacks.length}`);
    assert.ok(stats.peakRetainedBytes <= DEFAULT_AI_REPAIR_CROP_MAX_BYTES);
    assert.deepEqual(fallbacks.sort(), blocks.slice(0, 6).map(({ blockId }) => blockId));
    assert.equal(results.length, 16);
    assert.ok(results.every((value, i) => value === (i < 6 ? blocks[i].blockId : crop)));
    assert.equal(stats.retainedBytes, 0);
    assert.equal(stats.reservedInFlightBytes, 0);
    assert.equal(stats.activePages, 0);
  } finally { scheduler.dispose(); }
});

test('P1-03: 16 concurrent same-page 2 MiB crops with default settings stay strictly within 24 MiB budget', async () => {
  const mib = 1024 * 1024;
  const targets = Array.from({ length: 16 }, (_, blockIndex) => ({
    blockId: `p0-2mib-${blockIndex}`,
    pageIndex: 0,
    blockIndex,
  }));
  const controller = new AbortController();
  const rawBatchBytes: number[] = [];
  const scheduler = createAiRepairPageCropScheduler({
    targets,
    signal: controller.signal,
    loadPageCrops: async (_pageIndex, chunk) => {
      rawBatchBytes.push(chunk.length * 2 * mib);
      await new Promise((resolve) => setImmediate(resolve));
      return new Map(chunk.map((block) => [block.blockId, 'x'.repeat(2 * mib)]));
    },
  });
  try {
    const crops = await Promise.all(targets.map((block) => scheduler.resolveCrop(block, controller.signal)));
    assert.equal(crops.length, 16);
    assert.ok(crops.every((crop) => crop?.length === 2 * mib));
    assert.ok(rawBatchBytes.every((bytes) => bytes <= DEFAULT_AI_REPAIR_CROP_MAX_BYTES), `raw batch exceeded 24 MiB: ${JSON.stringify(rawBatchBytes)}`);
    const stats = scheduler.getStats();
    assert.ok(stats.peakRetainedBytes <= DEFAULT_AI_REPAIR_CROP_MAX_BYTES, `peakRetainedBytes ${stats.peakRetainedBytes} > 24 MiB`);
    assert.ok(stats.peakInFlightPlusRetained <= DEFAULT_AI_REPAIR_CROP_MAX_BYTES, `peakInFlightPlusRetained ${stats.peakInFlightPlusRetained} > 24 MiB`);
    assert.equal(stats.retainedBytes, 0);
    assert.equal(stats.reservedInFlightBytes, 0);
    assert.equal(stats.activePages, 0);
  } finally { scheduler.dispose(); }
});

test('P1-03: concurrent underestimated same-page claimed siblings evict excess crops and re-queue cleanly within budget', async () => {
  const targets = Array.from({ length: 6 }, (_, blockIndex) => ({
    blockId: `under-${blockIndex}`,
    pageIndex: 0,
    blockIndex,
  }));
  const controller = new AbortController();
  const scheduler = createAiRepairPageCropScheduler({
    targets,
    signal: controller.signal,
    maxBytes: 1200,
    estimatedBytesPerBlock: 200,
    loadPageCrops: async (_pageIndex, chunk) => {
      await new Promise((resolve) => setImmediate(resolve));
      return new Map(chunk.map((block) => [block.blockId, 'x'.repeat(600)]));
    },
  });
  try {
    const crops = await Promise.all(targets.map((block) => scheduler.resolveCrop(block, controller.signal)));
    assert.equal(crops.length, 6);
    assert.ok(crops.every((crop) => crop?.length === 600));
    const stats = scheduler.getStats();
    assert.ok(stats.peakRetainedBytes <= 1200, `peakRetainedBytes ${stats.peakRetainedBytes} > 1200`);
    assert.ok(stats.peakInFlightPlusRetained <= 1200, `peakInFlightPlusRetained ${stats.peakInFlightPlusRetained} > 1200`);
    assert.equal(stats.retainedBytes, 0);
    assert.equal(stats.reservedInFlightBytes, 0);
    assert.equal(stats.activePages, 0);
  } finally { scheduler.dispose(); }
});

test('P1-03: aborting retained claimed requests does not deadlock re-queued evicted siblings', async () => {
  const targets = Array.from({ length: 6 }, (_, blockIndex) => ({
    blockId: `abort-requeue-${blockIndex}`,
    pageIndex: 0,
    blockIndex,
  }));
  const batchController = new AbortController();
  const req0Controller = new AbortController();
  const req1Controller = new AbortController();
  let resolveFirstLoad: (() => void) | null = null;
  let loadCount = 0;

  const scheduler = createAiRepairPageCropScheduler({
    targets,
    signal: batchController.signal,
    maxBytes: 1200,
    estimatedBytesPerBlock: 200,
    loadPageCrops: async (_pageIndex, chunk) => {
      loadCount += 1;
      if (loadCount === 1) {
        await new Promise<void>((resolve) => { resolveFirstLoad = resolve; });
      }
      return new Map(chunk.map((block) => [block.blockId, 'x'.repeat(600)]));
    },
  });

  try {
    const promises = [
      scheduler.resolveCrop(targets[0], req0Controller.signal),
      scheduler.resolveCrop(targets[1], req1Controller.signal),
      ...targets.slice(2).map((block) => scheduler.resolveCrop(block, batchController.signal)),
    ];
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(resolveFirstLoad, 'first page load should be in flight');
    resolveFirstLoad!();

    // Abort the two retained claimed callers at the exact moment retainedBytes reaches 1200.
    for (let ticks = 0; ticks < 20 && scheduler.getStats().retainedBytes < 1200; ticks += 1) {
      await Promise.resolve();
    }
    assert.equal(scheduler.getStats().retainedBytes, 1200, 'should hit retainedBytes === 1200 before aborting');
    req0Controller.abort();
    req1Controller.abort();

    const settled = await Promise.race([
      Promise.allSettled(promises),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('DEADLOCK_REPRODUCED')), 1000)),
    ]);

    assert.equal(settled[0].status, 'rejected');
    assert.equal(settled[1].status, 'rejected');
    for (let i = 2; i < 6; i += 1) {
      assert.equal(settled[i].status, 'fulfilled');
      assert.equal((settled[i] as PromiseFulfilledResult<string | null>).value?.length, 600);
    }
    const stats = scheduler.getStats();
    assert.ok(stats.peakRetainedBytes <= 1200);
    assert.ok(stats.peakInFlightPlusRetained <= 1200);
    assert.equal(stats.retainedBytes, 0);
    assert.equal(stats.reservedInFlightBytes, 0);
    assert.equal(stats.activePages, 0);
  } finally { scheduler.dispose(); }
});
