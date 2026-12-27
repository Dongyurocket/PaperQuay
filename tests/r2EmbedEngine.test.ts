import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const embeddingConfig = require('../src/shared/embeddingConfig.cjs');
const appSettingsContract = require('../src/shared/appSettingsContract.cjs');
const { createAppSettingsStore } = require('../electron/backend/appSettings.cjs');
const { embedTexts } = require('../electron/backend/openAiTransport.cjs');
const { createAiCommands } = require('../electron/backend/aiCommands.cjs');

const {
  DEFAULT_EMBEDDING_BATCH_SIZE,
  DEFAULT_EMBEDDING_CONCURRENCY,
  MIN_EMBEDDING_CONCURRENCY,
  MAX_EMBEDDING_CONCURRENCY,
  normalizeEmbeddingBatchSize,
  clampEmbeddingBatchSize,
  normalizeEmbeddingConcurrency,
  resolveEmbeddingProviderProfile,
  estimateEmbeddingTokens,
  packEmbeddingBatches,
  createEmbeddingAimdController,
  runConcurrentEmbeddingBatches,
  isEmbeddingRateLimitError,
} = embeddingConfig;

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), `paperquay-${prefix}`));
}

function cleanupTempDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

test('ADR-0004: src/shared/embeddingConfig.cjs and appSettingsContract.cjs have zero require() calls', () => {
  const embeddingSrc = readFileSync(path.resolve('src/shared/embeddingConfig.cjs'), 'utf8');
  const settingsSrc = readFileSync(path.resolve('src/shared/appSettingsContract.cjs'), 'utf8');
  assert.equal(/\brequire\s*\(/.test(embeddingSrc), false, 'embeddingConfig.cjs must not call require()');
  assert.equal(/\brequire\s*\(/.test(settingsSrc), false, 'appSettingsContract.cjs must not call require()');
});

test('provider profile detection for OpenAI, SiliconFlow, DashScope, generic fallback, and clamped user overrides', () => {
  // Backward-compatible exports remain intact.
  assert.equal(DEFAULT_EMBEDDING_BATCH_SIZE, 24);
  assert.equal(normalizeEmbeddingBatchSize, clampEmbeddingBatchSize);
  assert.equal(DEFAULT_EMBEDDING_CONCURRENCY, 3);
  assert.equal(MIN_EMBEDDING_CONCURRENCY, 1);
  assert.equal(MAX_EMBEDDING_CONCURRENCY, 6);

  // OpenAI via URL and via model name
  const openaiByUrl = resolveEmbeddingProviderProfile({
    baseUrl: 'https://api.openai.com/v1',
    model: 'custom-embed',
  });
  assert.equal(openaiByUrl.provider, 'openai');
  assert.equal(openaiByUrl.batchSize, 64);
  assert.equal(openaiByUrl.maxBatchSize, 100);
  assert.equal(openaiByUrl.maxTokensPerBatch, 32_000);
  assert.equal(openaiByUrl.concurrency, 3);

  const openaiByModel = resolveEmbeddingProviderProfile({
    baseUrl: 'https://proxy.example.test/v1',
    model: 'text-embedding-3-large',
  });
  assert.equal(openaiByModel.provider, 'openai');
  assert.equal(openaiByModel.batchSize, 64);
  assert.equal(openaiByModel.maxTokensPerBatch, 32_000);

  // SiliconFlow via URL and via Qwen3 embedding model names
  const sfByUrl = resolveEmbeddingProviderProfile({
    baseUrl: 'https://api.siliconflow.cn/v1',
    model: 'BAAI/bge-m3',
  });
  assert.equal(sfByUrl.provider, 'siliconflow');
  assert.equal(sfByUrl.batchSize, 32);
  assert.equal(sfByUrl.maxBatchSize, 64);
  assert.equal(sfByUrl.maxTokensPerBatch, 16_000);

  const sfByModel = resolveEmbeddingProviderProfile({
    baseUrl: 'https://custom-gateway.example.test/v1',
    model: 'Qwen/Qwen3-Embedding-8B',
  });
  assert.equal(sfByModel.provider, 'siliconflow');
  assert.equal(sfByModel.batchSize, 32);

  const sfByVlModel = resolveEmbeddingProviderProfile({
    baseUrl: 'https://custom-gateway.example.test/v1',
    model: 'Qwen/Qwen3-VL-Embedding-2B',
  });
  assert.equal(sfByVlModel.provider, 'siliconflow');
  assert.equal(sfByVlModel.batchSize, 32);

  // DashScope via URL and via text-embedding-v* model
  const dashByUrl = resolveEmbeddingProviderProfile({
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'custom-model',
  });
  assert.equal(dashByUrl.provider, 'dashscope');
  assert.equal(dashByUrl.batchSize, 10);
  assert.equal(dashByUrl.maxBatchSize, 10);
  assert.equal(dashByUrl.maxTokensPerBatch, 8_000);

  const dashByModel = resolveEmbeddingProviderProfile({
    baseUrl: 'https://gateway.example.test/v1',
    model: 'text-embedding-v4',
  });
  assert.equal(dashByModel.provider, 'dashscope');
  assert.equal(dashByModel.batchSize, 10);
  assert.equal(dashByModel.maxBatchSize, 10);

  // Generic OpenAI-compatible fallback
  const generic = resolveEmbeddingProviderProfile({
    baseUrl: 'http://localhost:11434/v1',
    model: 'nomic-embed-text',
  });
  assert.equal(generic.provider, 'generic');
  assert.equal(generic.batchSize, 24);
  assert.equal(generic.maxBatchSize, 100);
  assert.equal(generic.maxTokensPerBatch, 16_000);
  assert.equal(generic.concurrency, 3);

  // User overrides clamped to provider-safe bounds
  const dashOverridden = resolveEmbeddingProviderProfile({
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'text-embedding-v3',
    batchSizeOverride: 50,
    concurrencyOverride: 99,
    maxTokensPerBatchOverride: 4_000,
  });
  assert.equal(dashOverridden.batchSize, 10, 'DashScope batchSize override must clamp to max 10');
  assert.equal(dashOverridden.concurrency, 6, 'concurrency override must clamp to max 6');
  assert.equal(dashOverridden.maxTokensPerBatch, 4_000);

  const sfOverridden = resolveEmbeddingProviderProfile({
    baseUrl: 'https://api.siliconflow.cn/v1',
    model: 'Qwen/Qwen3-Embedding-4B',
    batchSizeOverride: 80,
    concurrencyOverride: 0,
    maxTokensPerBatchOverride: 50,
  });
  assert.equal(sfOverridden.batchSize, 64, 'SiliconFlow batchSize override must clamp to max 64');
  assert.equal(sfOverridden.concurrency, 1, 'concurrency override 0 must clamp to min 1');
  assert.equal(sfOverridden.maxTokensPerBatch, 256, 'tiny maxTokensPerBatch override must clamp to safe floor');

  const openaiOverridden = resolveEmbeddingProviderProfile({
    baseUrl: 'https://api.openai.com/v1',
    model: 'text-embedding-3-small',
    batchSizeOverride: 48,
    concurrencyOverride: 4,
    maxTokensPerBatchOverride: 20_000,
  });
  assert.equal(openaiOverridden.batchSize, 48);
  assert.equal(openaiOverridden.concurrency, 4);
  assert.equal(openaiOverridden.maxTokensPerBatch, 20_000);

  // normalizeEmbeddingConcurrency edge cases
  assert.equal(normalizeEmbeddingConcurrency(undefined), 3);
  assert.equal(normalizeEmbeddingConcurrency(null), 3);
  assert.equal(normalizeEmbeddingConcurrency(''), 3);
  assert.equal(normalizeEmbeddingConcurrency(NaN), 3);
  assert.equal(normalizeEmbeddingConcurrency(-5), 1);
  assert.equal(normalizeEmbeddingConcurrency(0), 1);
  assert.equal(normalizeEmbeddingConcurrency(4.4), 4);
  assert.equal(normalizeEmbeddingConcurrency(12), 6);
});

test('packEmbeddingBatches enforces item and token limits with CJK-aware estimation and preserves oversized single items', () => {
  // Built-in CJK=1, non-CJK=1/3 estimator
  assert.equal(estimateEmbeddingTokens(''), 0);
  assert.equal(estimateEmbeddingTokens('abcdef'), 2); // 6 / 3 = 2
  assert.equal(estimateEmbeddingTokens('边界层湍流'), 5); // 5 CJK chars = 5
  assert.equal(estimateEmbeddingTokens('旋翼abc'), 3); // 2 CJK + 3/3 = 3

  // Empty input
  assert.deepEqual(packEmbeddingBatches([]), []);

  // Enforces maxItems
  const byItems = packEmbeddingBatches(['a', 'b', 'c', 'd', 'e'], {
    maxItems: 2,
    maxTokensPerBatch: 1000,
  });
  assert.deepEqual(byItems, [['a', 'b'], ['c', 'd'], ['e']]);

  // Enforces maxTokensPerBatch with built-in CJK estimator & object items
  const cjkItems = [
    { id: '1', text: '湍流边界层模型' }, // 7 tokens
    { id: '2', text: '旋翼气动特性' }, // 6 tokens (7+6=13 > 10 -> split)
    { id: '3', text: '阻力系数' }, // 4 tokens (6+4=10 <= 10 -> fits with id 2)
    { id: '4', text: 'abcdefghi' }, // 3 tokens (10+3=13 > 10 -> split)
  ];
  const byTokens = packEmbeddingBatches(cjkItems, {
    maxItems: 10,
    maxTokensPerBatch: 10,
  });
  assert.deepEqual(
    byTokens.map((batch: Array<{ id: string }>) => batch.map((item) => item.id)),
    [['1'], ['2', '3'], ['4']],
  );

  // Oversized single item is NEVER dropped and emitted as its own 1-item batch
  const withOversized = [
    { id: 'a', body: 'ok' },
    { id: 'giant', body: 'x'.repeat(120) }, // 40 tokens > 10
    { id: 'b', body: 'ok' },
  ];
  const packedOversized = packEmbeddingBatches(withOversized, {
    maxItems: 10,
    maxTokensPerBatch: 10,
    getText: (item: { body: string }) => item.body,
  });
  assert.deepEqual(
    packedOversized.map((batch: Array<{ id: string }>) => batch.map((item) => item.id)),
    [['a'], ['giant'], ['b']],
  );

  // Custom estimateTokens hook
  const withCustomEstimator = packEmbeddingBatches([10, 20, 30, 5], {
    maxItems: 5,
    maxTokensPerBatch: 30,
    getText: (n: number) => String(n),
    estimateTokens: (_text: string, n: number) => n,
  });
  assert.deepEqual(withCustomEstimator, [[10, 20], [30], [5]]);
});

test('AIMD controller drops concurrency 3 -> 1 on HTTP 429, tracks cooldown, and recovers additively on successes', () => {
  let clock = 10_000;
  const aimd = createEmbeddingAimdController({
    initialConcurrency: 3,
    minConcurrency: 1,
    maxConcurrency: 6,
    increaseAfterSuccesses: 3,
    now: () => clock,
  });

  assert.equal(aimd.getLimit(), 3);
  assert.equal(aimd.getCooldownRemainingMs(), 0);

  // HTTP 429 halves 3 -> floor(3/2) = 1 and records cooldown
  const after429 = aimd.recordRateLimit(2_500);
  assert.equal(after429, 1);
  assert.equal(aimd.getLimit(), 1);
  assert.equal(aimd.getCooldownRemainingMs(), 2_500);

  clock += 1_000;
  assert.equal(aimd.getCooldownRemainingMs(), 1_500);
  clock += 1_500;
  assert.equal(aimd.getCooldownRemainingMs(), 0);

  // Additive recovery: +1 after 3 consecutive successes
  assert.equal(aimd.recordSuccess(), 1);
  assert.equal(aimd.recordSuccess(), 1);
  assert.equal(aimd.recordSuccess(), 2);

  // Another 3 successes -> 3
  aimd.recordSuccess();
  aimd.recordSuccess();
  assert.equal(aimd.recordSuccess(), 3);

  // Keep recovering up to maxConcurrency = 6, never exceeding 6
  for (let i = 0; i < 15; i += 1) {
    aimd.recordSuccess();
  }
  assert.equal(aimd.getLimit(), 6);

  // Consecutive 429s without explicit retryAfterMs halve 6 -> 3 -> 1 with exponential fallback cooldown
  assert.equal(aimd.recordRateLimit(), 3);
  assert.equal(aimd.getCooldownRemainingMs(), 1_000);
  assert.equal(aimd.recordRateLimit(), 1);
  assert.equal(aimd.getCooldownRemainingMs(), 2_000);

  // reset() restores initial limit and clears cooldown
  assert.equal(aimd.reset(), 3);
  assert.equal(aimd.getLimit(), 3);
  assert.equal(aimd.getCooldownRemainingMs(), 0);
});

test('runConcurrentEmbeddingBatches respects concurrency window, slows down on 429, and halts immediately on abort', async () => {
  // 1. Respects concurrency window & preserves output ordering
  const aimd = createEmbeddingAimdController({ initialConcurrency: 3, maxConcurrency: 3 });
  let inFlight = 0;
  let peakInFlight = 0;
  const completedOrder: number[] = [];

  const batches = [[0], [1], [2], [3], [4], [5], [6]];
  const results = await runConcurrentEmbeddingBatches({
    batches,
    aimdController: aimd,
    runBatch: async (batch: number[], index: number) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, (index % 3) * 8 + 4));
      inFlight -= 1;
      return batch[0] * 10;
    },
    onBatchComplete: (_result: number, index: number) => {
      completedOrder.push(index);
    },
  });

  assert.equal(peakInFlight, 3, 'should saturate concurrency window of 3 without exceeding it');
  assert.deepEqual(results, [0, 10, 20, 30, 40, 50, 60], 'results must preserve original batch order');
  assert.equal(completedOrder.length, batches.length);

  // 2. Reacts immediately to HTTP 429 via AIMD (3 -> 1), respects cooldown, retries, and recovers
  let fakeNow = 50_000;
  const sleptMs: number[] = [];
  const rateLimitEvents: Array<{ batchIndex: number; nextLimit: number }> = [];
  const aimd429 = createEmbeddingAimdController({
    initialConcurrency: 3,
    minConcurrency: 1,
    maxConcurrency: 3,
    increaseAfterSuccesses: 3,
    now: () => fakeNow,
  });
  let hit429Once = false;
  let current429InFlight = 0;
  let maxInFlightAfter429 = 0;
  let saw429At = false;

  const rateLimitedResults = await runConcurrentEmbeddingBatches({
    batches: ['b0', 'b1', 'b2', 'b3', 'b4'],
    aimdController: aimd429,
    sleep: async (ms: number) => {
      sleptMs.push(ms);
      fakeNow += ms;
    },
    onRateLimit: ({ batchIndex, nextLimit }: { batchIndex: number; nextLimit: number }) => {
      rateLimitEvents.push({ batchIndex, nextLimit });
    },
    runBatch: async (batch: string, batchIndex: number) => {
      current429InFlight += 1;
      if (saw429At && aimd429.getLimit() === 1) {
        maxInFlightAfter429 = Math.max(maxInFlightAfter429, current429InFlight);
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (batchIndex === 1 && !hit429Once) {
        hit429Once = true;
        saw429At = true;
        current429InFlight -= 1;
        const err = new Error('Embedding HTTP 429: too many requests') as Error & {
          status?: number;
          retryAfterMs?: number;
        };
        err.status = 429;
        err.retryAfterMs = 250;
        throw err;
      }
      current429InFlight -= 1;
      return `${batch}:ok`;
    },
  });

  assert.equal(rateLimitEvents.length, 1);
  assert.equal(rateLimitEvents[0].batchIndex, 1);
  assert.equal(rateLimitEvents[0].nextLimit, 1);
  assert.ok(sleptMs.includes(250), 'must wait for Retry-After cooldown before launching post-429 batches');
  assert.equal(maxInFlightAfter429, 1, 'while AIMD limit is 1, at most 1 batch may run concurrently');
  assert.deepEqual(rateLimitedResults, ['b0:ok', 'b1:ok', 'b2:ok', 'b3:ok', 'b4:ok']);
  assert.equal(aimd429.getLimit(), 2, 'after >=3 post-429 successes, limit recovers additively 1 -> 2');

  // 3. Halts launching new batches immediately when signal aborts
  const abortController = new AbortController();
  const launchedIndices: number[] = [];

  await assert.rejects(
    () => runConcurrentEmbeddingBatches({
      batches: [0, 1, 2, 3, 4, 5],
      aimdController: createEmbeddingAimdController({ initialConcurrency: 2, maxConcurrency: 2 }),
      signal: abortController.signal,
      runBatch: async (_batch: number, batchIndex: number, { signal }: { signal?: AbortSignal }) => {
        launchedIndices.push(batchIndex);
        if (batchIndex === 0) {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return 'done-0';
        }
        return new Promise<string>((resolve, reject) => {
          const onAbort = () => {
            clearTimeout(timer);
            const err = new Error('aborted') as Error & { code?: string };
            err.name = 'AbortError';
            err.code = 'EMBEDDING_CANCELLED';
            reject(err);
          };
          const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve(`done-${batchIndex}`);
          }, 1_000);
          signal?.addEventListener('abort', onAbort, { once: true });
        });
      },
      onBatchComplete: (_res: string, batchIndex: number) => {
        if (batchIndex === 0) {
          abortController.abort();
        }
      },
    }),
    (err: any) => err?.name === 'AbortError' && err?.code === 'EMBEDDING_CANCELLED',
  );

  assert.deepEqual(launchedIndices, [0, 1], 'must never launch batch 2..5 after abort');
  assert.equal(isEmbeddingRateLimitError({ status: 429 }), true);
  assert.equal(isEmbeddingRateLimitError(new Error('Embedding HTTP 429: limit')), true);
  assert.equal(isEmbeddingRateLimitError(new Error('Embedding HTTP 500: boom')), false);
});

test('appSettingsContract ragEmbeddingConcurrency defaults to 3, clamps 1..6, and preserves legacy compatibility', () => {
  assert.equal(appSettingsContract.DEFAULT_RAG_EMBEDDING_CONCURRENCY, 3);
  assert.equal(appSettingsContract.MIN_RAG_EMBEDDING_CONCURRENCY, 1);
  assert.equal(appSettingsContract.MAX_RAG_EMBEDDING_CONCURRENCY, 6);
  assert.ok(appSettingsContract.SETTING_KEYS.includes('ragEmbeddingConcurrency'));

  assert.equal(appSettingsContract.normalizeRagEmbeddingConcurrency(undefined), 3);
  assert.equal(appSettingsContract.normalizeRagEmbeddingConcurrency(null), 3);
  assert.equal(appSettingsContract.normalizeRagEmbeddingConcurrency('invalid'), 3);
  assert.equal(appSettingsContract.normalizeRagEmbeddingConcurrency(-2), 1);
  assert.equal(appSettingsContract.normalizeRagEmbeddingConcurrency(0), 1);
  assert.equal(appSettingsContract.normalizeRagEmbeddingConcurrency(1), 1);
  assert.equal(appSettingsContract.normalizeRagEmbeddingConcurrency(4), 4);
  assert.equal(appSettingsContract.normalizeRagEmbeddingConcurrency(6), 6);
  assert.equal(appSettingsContract.normalizeRagEmbeddingConcurrency(99), 6);

  // Patch normalization clamps ragEmbeddingConcurrency without polluting unrelated patches
  assert.deepEqual(
    appSettingsContract.normalizeSettingsPatch({ ragEmbeddingConcurrency: 20 }),
    { ragEmbeddingConcurrency: 6 },
  );
  assert.deepEqual(
    appSettingsContract.normalizeSettingsPatch({ ragEmbeddingConcurrency: 0 }),
    { ragEmbeddingConcurrency: 1 },
  );
  assert.deepEqual(
    appSettingsContract.normalizeSettingsPatch({ ragEmbeddingConcurrency: undefined }),
    { ragEmbeddingConcurrency: 3 },
  );
  assert.deepEqual(
    appSettingsContract.normalizeSettingsPatch({ smoothScroll: false }),
    { smoothScroll: false },
  );

  // Legacy saved settings without ragEmbeddingConcurrency do NOT flip changed=true, yet public view defaults to 3
  const migratedLegacy = appSettingsContract.migrateAppSettingsDocument({
    version: appSettingsContract.APP_SETTINGS_VERSION,
    revision: 5,
    settings: { smoothScroll: false },
    secretsEncrypted: 'enc:v2:iv:tag:cipher',
    zoteroLocalDataDir: '',
    leftSidebarCollapsed: false,
    updatedAt: 1000,
  });
  assert.equal(migratedLegacy.changed, false);
  const pubLegacy = appSettingsContract.buildPublicAppSettings(migratedLegacy);
  assert.equal(pubLegacy.settings.ragEmbeddingConcurrency, 3);
  assert.equal(pubLegacy.settings.smoothScroll, false);

  // Persisted out-of-range values are clamped on migrate and store round-trip
  const tempDir = makeTempDir('pq-r2-settings-');
  const configPath = path.join(tempDir, '.settings', 'paperquay.config.json');
  try {
    mkdirSync(path.dirname(configPath), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({
        version: 2,
        revision: 2,
        settings: { ragEmbeddingConcurrency: 99 },
        zoteroLocalDataDir: '',
        leftSidebarCollapsed: false,
        updatedAt: 2000,
      }),
      'utf8',
    );
    const store = createAppSettingsStore({ appPaths: { dataDir: tempDir, configPath } });
    assert.equal(store.getPublic().settings.ragEmbeddingConcurrency, 6);

    const patched = store.patch({ ragEmbeddingConcurrency: 0 }, { expectedRevision: 2 });
    assert.equal(patched.ok, true);
    assert.equal(patched.settings.ragEmbeddingConcurrency, 1);

    const reloaded = createAppSettingsStore({ appPaths: { dataDir: tempDir, configPath } });
    assert.equal(reloaded.getPublic().settings.ragEmbeddingConcurrency, 1);
  } finally {
    cleanupTempDir(tempDir);
  }
});

test('embedTexts aborts in-flight fetch & retry sleep immediately with EMBEDDING_CANCELLED and tags HTTP 429 metadata', async () => {
  const originalFetch = globalThis.fetch;

  try {
    // 1. Aborting an in-flight HTTP fetch rejects immediately with AbortError + code EMBEDDING_CANCELLED
    let observedSignal: AbortSignal | null | undefined;
    globalThis.fetch = ((_url: unknown, init?: RequestInit) => {
      observedSignal = init?.signal;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('fetch aborted');
          err.name = 'AbortError';
          reject(err);
        }, { once: true });
      });
    }) as typeof fetch;

    const fetchAbortController = new AbortController();
    const fetchStartedAt = Date.now();
    const fetchPromise = embedTexts(['hello'], {
      baseUrl: 'https://embed.example.test/v1',
      apiKey: 'sk-test',
      model: 'text-embedding-3-small',
      signal: fetchAbortController.signal,
    });
    setTimeout(() => fetchAbortController.abort(), 20);

    await assert.rejects(
      () => fetchPromise,
      (err: any) => err?.name === 'AbortError' && err?.code === 'EMBEDDING_CANCELLED',
    );
    assert.ok(Date.now() - fetchStartedAt < 500, 'in-flight fetch abort must settle immediately');
    assert.equal(observedSignal?.aborted, true);

    // 2. Aborting during a long 30s Retry-After sleep timer rejects immediately with EMBEDDING_CANCELLED
    let retrySleepAttempts = 0;
    globalThis.fetch = (async () => {
      retrySleepAttempts += 1;
      return new Response('rate limit', {
        status: 429,
        headers: { 'Retry-After': '30' },
      });
    }) as typeof fetch;

    const sleepAbortController = new AbortController();
    const sleepStartedAt = Date.now();
    const sleepPromise = embedTexts(['hello'], {
      baseUrl: 'https://embed.example.test/v1',
      apiKey: 'sk-test',
      model: 'text-embedding-3-small',
      maxRetries: 3,
      signal: sleepAbortController.signal,
    });
    setTimeout(() => sleepAbortController.abort(), 30);

    await assert.rejects(
      () => sleepPromise,
      (err: any) => err?.name === 'AbortError' && err?.code === 'EMBEDDING_CANCELLED',
    );
    assert.equal(retrySleepAttempts, 1, 'must not start attempt 2 after aborting retry sleep');
    assert.ok(Date.now() - sleepStartedAt < 500, 'retry sleep timer must cancel immediately instead of waiting 30s');

    // 3. HTTP 429 error thrown after exhausting retries carries status=429 and capped retryAfterMs
    globalThis.fetch = (async () => new Response('too many requests', {
      status: 429,
      headers: { 'Retry-After': '12' },
    })) as typeof fetch;

    await assert.rejects(
      () => embedTexts(['hello'], {
        baseUrl: 'https://embed.example.test/v1',
        apiKey: 'sk-test',
        model: 'text-embedding-3-small',
        maxRetries: 0,
      }),
      (err: any) => (
        err?.status === 429
        && err?.code === 'EMBEDDING_RATE_LIMITED'
        && err?.retryAfterMs === 12_000
        && /Embedding HTTP 429/.test(String(err?.message))
      ),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('ai_embed_texts / rag_embed_chunks + ai_cancel_embedding abort in-flight fetch & retry timers and clean up on finish/destroy', async () => {
  const originalFetch = globalThis.fetch;
  const commands = createAiCommands({ ragStore: {}, store: {} });

  const makeEvent = (senderId: number) => {
    const sender = Object.assign(new EventEmitter(), {
      id: senderId,
      destroyed: false,
      isDestroyed() {
        return this.destroyed;
      },
    });
    return { sender };
  };

  try {
    // 1. ai_embed_texts in-flight fetch cancelled by ai_cancel_embedding (isolated per senderId)
    globalThis.fetch = ((_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      }, { once: true });
    })) as typeof fetch;

    const eventA = makeEvent(101);
    const eventB = makeEvent(202);
    const startedAt = Date.now();
    const inFlightPromise = commands.ai_embed_texts(
      {
        requestId: 'req-embed-1',
        texts: ['chunk one', 'chunk two'],
        embedding: {
          baseUrl: 'https://embed.example.test/v1',
          apiKey: 'sk-test',
          model: 'text-embedding-3-small',
        },
      },
      eventA,
    );

    // Different sender with same requestId must NOT cancel sender 101's request
    const wrongSenderCancel = await commands.ai_cancel_embedding({ requestId: 'req-embed-1' }, eventB);
    assert.deepEqual(wrongSenderCancel, { cancelled: false });

    // Matching sender cancels immediately
    const cancelResult = await commands.ai_cancel_embedding({ requestId: 'req-embed-1' }, eventA);
    assert.deepEqual(cancelResult, { cancelled: true });

    await assert.rejects(
      () => inFlightPromise,
      (err: any) => err?.name === 'AbortError' && err?.code === 'EMBEDDING_CANCELLED',
    );
    assert.ok(Date.now() - startedAt < 500);

    // After finally cleanup, cancelling again returns { cancelled: false }
    const secondCancel = await commands.ai_cancel_embedding({ requestId: 'req-embed-1' }, eventA);
    assert.deepEqual(secondCancel, { cancelled: false });
    assert.equal(eventA.sender.listenerCount('destroyed'), 0, 'destroyed listener must be removed in finally');

    // 2. ai_embed_texts sleeping in 30s retry backoff is aborted immediately by ai_cancel_embedding
    globalThis.fetch = (async () => new Response('rate limit', {
      status: 429,
      headers: { 'Retry-After': '30' },
    })) as typeof fetch;

    const sleepStartedAt = Date.now();
    const retryPromise = commands.ai_embed_texts(
      {
        requestId: 'req-embed-sleep',
        texts: ['chunk retry'],
        embedding: {
          baseUrl: 'https://embed.example.test/v1',
          apiKey: 'sk-test',
          model: 'text-embedding-3-small',
          maxRetries: 3,
        },
      },
      eventA,
    );
    setTimeout(() => {
      void commands.ai_cancel_embedding({ requestId: 'req-embed-sleep' }, eventA);
    }, 30);

    await assert.rejects(
      () => retryPromise,
      (err: any) => err?.name === 'AbortError' && err?.code === 'EMBEDDING_CANCELLED',
    );
    assert.ok(Date.now() - sleepStartedAt < 500, 'ai_cancel_embedding must interrupt retry sleep immediately');

    // 3. Sender destroy aborts in-flight rag_embed_chunks cleanly
    globalThis.fetch = ((_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      }, { once: true });
    })) as typeof fetch;

    const destroyEvent = makeEvent(303);
    const chunksPromise = commands.rag_embed_chunks(
      {
        request: {
          requestId: 'req-chunks-destroy',
          chunks: [{ chunkId: 'c1', chunkIndex: 0, pageIndex: 0, text: 'body' }],
          embedding: {
            baseUrl: 'https://embed.example.test/v1',
            apiKey: 'sk-test',
            model: 'text-embedding-3-small',
          },
        },
      },
      destroyEvent,
    );
    setTimeout(() => {
      destroyEvent.sender.destroyed = true;
      destroyEvent.sender.emit('destroyed');
    }, 20);

    await assert.rejects(
      () => chunksPromise,
      (err: any) => err?.name === 'AbortError' && err?.code === 'EMBEDDING_CANCELLED',
    );
    assert.deepEqual(
      await commands.ai_cancel_embedding({ requestId: 'req-chunks-destroy' }, destroyEvent),
      { cancelled: false },
    );

    // 4. Happy path ai_embed_texts returns ordered vectors and cleans up controller map
    globalThis.fetch = (async () => new Response(
      JSON.stringify({
        data: [
          { index: 1, embedding: [0, 1] },
          { index: 0, embedding: [1, 0] },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )) as typeof fetch;

    const vectors = await commands.ai_embed_texts(
      {
        requestId: 'req-ok',
        texts: ['first', 'second'],
        embedding: {
          baseUrl: 'https://embed.example.test/v1',
          apiKey: 'sk-test',
          model: 'text-embedding-3-small',
        },
      },
      eventA,
    );
    assert.deepEqual(vectors, [[1, 0], [0, 1]]);
    assert.deepEqual(
      await commands.ai_cancel_embedding({ requestId: 'req-ok' }, eventA),
      { cancelled: false },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('runConcurrentEmbeddingBatches rejects cleanly without hanging or unhandled rejections when onBatchComplete or onRateLimit throws', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);

  try {
    // 1. Async rejection in onBatchComplete must reject the outer promise instead of hanging.
    await assert.rejects(
      () =>
        runConcurrentEmbeddingBatches({
          batches: ['b0', 'b1', 'b2'],
          aimdController: createEmbeddingAimdController({ initialConcurrency: 2, maxConcurrency: 2 }),
          runBatch: async (batch: string) => `${batch}:ok`,
          onBatchComplete: async (_res: string, batchIndex: number) => {
            if (batchIndex === 0) {
              throw new Error('onBatchComplete boom');
            }
          },
        }),
      /onBatchComplete boom/,
    );

    // 2. Synchronous throw in onRateLimit must reject the outer promise cleanly.
    await assert.rejects(
      () =>
        runConcurrentEmbeddingBatches({
          batches: ['b0', 'b1'],
          aimdController: createEmbeddingAimdController({ initialConcurrency: 2, maxConcurrency: 2 }),
          runBatch: async () => {
            const err = new Error('HTTP 429') as Error & { status?: number };
            err.status = 429;
            throw err;
          },
          onRateLimit: () => {
            throw new Error('onRateLimit boom');
          },
        }),
      /onRateLimit boom/,
    );

    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(unhandled, [], 'no unhandledRejection events may be emitted');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});
