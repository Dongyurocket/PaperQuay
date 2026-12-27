import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);

const contract = require('../src/shared/appSettingsContract.cjs');
const { createAppSettingsStore, resolveRerankSettings } = require('../electron/backend/appSettings.cjs');
const rerank = require('../electron/backend/rag/rerank.cjs');
const { createAiCommands } = require('../electron/backend/aiCommands.cjs');
const { COMMAND_SCHEMAS, validateIpcArgs, validateIpcResult } = require('../electron/ipcCommandRegistry.cjs');
const { RENDERER_ALLOWED_COMMANDS } = require('../electron/ipcAllowlist.cjs');

function makeIsolatedAppPaths() {
  const userDataDir = mkdtempSync(path.join(tmpdir(), 'paperquay-r3-rerank-'));
  const dataDir = path.join(userDataDir, 'PaperQuay');
  const configPath = path.join(dataDir, '.settings', 'paperquay.config.json');
  return {
    userDataDir,
    dataDir,
    configPath,
    cleanup() {
      rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

function createJsonResponse(body: unknown, status = 200) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return text;
    },
    async json() {
      return JSON.parse(text);
    },
  } as unknown as Response;
}

test('appSettingsContract exposes reranker keys with zero require() calls and clean normalizers', () => {
  const contractSource = readFileSync(
    path.resolve(import.meta.dirname, '..', 'src', 'shared', 'appSettingsContract.cjs'),
    'utf8',
  );
  assert.equal(/\brequire\s*\(/.test(contractSource), false, 'src/shared/appSettingsContract.cjs must have zero require() calls');

  for (const key of [
    'rerankEnabled',
    'rerankProvider',
    'rerankBaseUrl',
    'rerankModel',
    'rerankLlmFallbackEnabled',
    'rerankTopN',
  ]) {
    assert.equal(contract.SETTING_KEYS.includes(key), true, `SETTING_KEYS missing ${key}`);
  }
  assert.equal(contract.SECRET_KEYS.includes('rerankApiKey'), true, 'SECRET_KEYS missing rerankApiKey');
  assert.equal(contract.SETTING_KEYS.includes('rerankApiKey'), false, 'rerankApiKey must never be in SETTING_KEYS');

  assert.deepEqual([...contract.RERANK_PROVIDERS], ['siliconflow', 'dashscope', 'cohere', 'jina', 'custom']);
  assert.equal(contract.DEFAULT_RERANK_TOP_N, 8);
  assert.equal(contract.MIN_RERANK_TOP_N, 1);
  assert.equal(contract.MAX_RERANK_TOP_N, 30);

  assert.equal(contract.normalizeRerankProvider('siliconflow'), 'siliconflow');
  assert.equal(contract.normalizeRerankProvider('DashScope'), 'dashscope');
  assert.equal(contract.normalizeRerankProvider('cohere'), 'cohere');
  assert.equal(contract.normalizeRerankProvider('jina'), 'jina');
  assert.equal(contract.normalizeRerankProvider('custom'), 'custom');
  assert.equal(contract.normalizeRerankProvider('openai-compatible'), 'custom');
  assert.equal(contract.normalizeRerankProvider('unknown-vendor'), 'siliconflow');
  assert.equal(contract.normalizeRerankProvider(null), 'siliconflow');

  assert.equal(contract.normalizeRerankTopN(undefined), 8);
  assert.equal(contract.normalizeRerankTopN(''), 8);
  assert.equal(contract.normalizeRerankTopN(0), 1);
  assert.equal(contract.normalizeRerankTopN(-5), 1);
  assert.equal(contract.normalizeRerankTopN(99), 30);
  assert.equal(contract.normalizeRerankTopN(12.4), 12);
  assert.equal(contract.normalizeRerankTopN(false), 8);

  const normalizedPatch = contract.normalizeSettingsPatch({
    rerankEnabled: true,
    rerankProvider: 'openai-compatible',
    rerankBaseUrl: '  http://127.0.0.1:8000/v1/rerank  ',
    rerankModel: '  bge-reranker  ',
    rerankLlmFallbackEnabled: true,
    rerankTopN: 45,
  });
  assert.deepEqual(normalizedPatch, {
    rerankEnabled: true,
    rerankProvider: 'custom',
    rerankBaseUrl: 'http://127.0.0.1:8000/v1/rerank',
    rerankModel: 'bge-reranker',
    rerankLlmFallbackEnabled: true,
    rerankTopN: 30,
  });
});

test('appSettings persists rerankApiKey encrypted via enc:v2: and loads legacy configs with safe defaults', () => {
  const paths = makeIsolatedAppPaths();
  try {
    // 1. Legacy v2 config omitting all rerank keys loads cleanly with defaults and no rewrite.
    mkdirSync(path.dirname(paths.configPath), { recursive: true });
    const legacyConfig = {
      version: 2,
      revision: 3,
      settings: { smoothScroll: true, noteCitationStyle: 'apa7' },
      zoteroLocalDataDir: '',
      leftSidebarCollapsed: false,
      updatedAt: 1000,
    };
    writeFileSync(paths.configPath, `${JSON.stringify(legacyConfig, null, 2)}\n`, 'utf8');
    const beforeRead = readFileSync(paths.configPath, 'utf8');

    const store = createAppSettingsStore({ appPaths: paths, now: () => 2000 });
    const pub = store.getPublic();
    assert.equal(pub.settings.rerankEnabled, false);
    assert.equal(pub.settings.rerankProvider, 'siliconflow');
    assert.equal(pub.settings.rerankBaseUrl, '');
    assert.equal(pub.settings.rerankModel, '');
    assert.equal(pub.settings.rerankLlmFallbackEnabled, false);
    assert.equal(pub.settings.rerankTopN, 8);
    assert.equal('rerankApiKey' in pub.settings, false);
    assert.equal(readFileSync(paths.configPath, 'utf8'), beforeRead, 'legacy config without rerank keys should not rewrite on read');

    // 2. Passing rerankApiKey into settings patch is strictly rejected.
    assert.throws(
      () => store.patch({ rerankApiKey: 'sk-should-reject' }, { expectedRevision: pub.revision }),
      /SETTINGS_UNKNOWN_KEY/,
    );

    // 3. Patching rerank settings + rerankApiKey secret encrypts secret with enc:v2: and never leaks plaintext.
    const settingsRes = store.patch(
      {
        rerankEnabled: true,
        rerankProvider: 'dashscope',
        rerankBaseUrl: 'https://dashscope.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank',
        rerankModel: 'qwen3-rerank',
        rerankLlmFallbackEnabled: true,
        rerankTopN: 12,
      },
      { expectedRevision: pub.revision },
    );
    assert.equal(settingsRes.ok, true);

    const secretRes = store.patchSecrets(
      { rerankApiKey: 'sk-rerank-super-secret-999' },
      { expectedRevision: settingsRes.revision },
    );
    assert.equal(secretRes.ok, true);
    assert.equal('rerankApiKey' in secretRes.settings, false);

    const rawDisk = readFileSync(paths.configPath, 'utf8');
    assert.equal(rawDisk.includes('sk-rerank-super-secret-999'), false, 'rerankApiKey must never appear in plaintext config.json');
    const persisted = JSON.parse(rawDisk);
    assert.equal('secrets' in persisted, false);
    assert.equal(typeof persisted.secretsEncrypted, 'string');
    assert.match(persisted.secretsEncrypted, /^enc:v2:/, 'rerankApiKey must be encrypted with enc:v2: AES-256-GCM');
    assert.equal('rerankApiKey' in persisted.settings, false);

    const reloaded = createAppSettingsStore({ appPaths: paths });
    assert.equal(reloaded.getSecrets().rerankApiKey, 'sk-rerank-super-secret-999');
    assert.equal('rerankApiKey' in reloaded.getPublic().settings, false);

    const resolved = resolveRerankSettings(reloaded, {});
    assert.deepEqual(resolved, {
      enabled: true,
      provider: 'dashscope',
      baseUrl: 'https://dashscope.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank',
      model: 'qwen3-rerank',
      apiKey: 'sk-rerank-super-secret-999',
      llmFallbackEnabled: true,
      topN: 12,
    });

    // 4. Stray plaintext rerankApiKey hand-placed inside settings is stripped and rescued to enc:v2:.
    const tampered = JSON.parse(readFileSync(paths.configPath, 'utf8'));
    tampered.settings.rerankApiKey = 'sk-leaked-in-settings';
    delete tampered.secretsEncrypted;
    writeFileSync(paths.configPath, `${JSON.stringify(tampered, null, 2)}\n`, 'utf8');

    const cleanedStore = createAppSettingsStore({ appPaths: paths });
    const cleanedPub = cleanedStore.getPublic();
    assert.equal('rerankApiKey' in cleanedPub.settings, false);
    const cleanedDisk = readFileSync(paths.configPath, 'utf8');
    assert.equal(cleanedDisk.includes('sk-leaked-in-settings'), false);
    assert.match(JSON.parse(cleanedDisk).secretsEncrypted, /^enc:v2:/);
    assert.equal(cleanedStore.getSecrets().rerankApiKey, 'sk-leaked-in-settings');
  } finally {
    paths.cleanup();
  }
});

test('computeDynamicRerankCandidateLimit respects AnythingLLM formula and bounds', () => {
  assert.equal(rerank.computeDynamicRerankCandidateLimit({ totalCandidates: 0, topN: 8 }), 0);
  assert.equal(rerank.computeDynamicRerankCandidateLimit({ totalCandidates: 5, topN: 8 }), 5);
  assert.equal(rerank.computeDynamicRerankCandidateLimit({ totalCandidates: 15, topN: 2 }), 10);
  assert.equal(rerank.computeDynamicRerankCandidateLimit({ totalCandidates: 40, topN: 8 }), 24);
  assert.equal(rerank.computeDynamicRerankCandidateLimit({ totalCandidates: 40, topN: 12 }), 36);
  assert.equal(rerank.computeDynamicRerankCandidateLimit({ totalCandidates: 400, topN: 8 }), 40);
  assert.equal(rerank.computeDynamicRerankCandidateLimit({ totalCandidates: 900, topN: 8 }), 50);
  assert.equal(rerank.computeDynamicRerankCandidateLimit({ totalCandidates: 120, topN: 25 }), 50);
});

test('buildRerankRequest and parseRerankResponse support SiliconFlow, DashScope (native & compatible), Cohere v2, Jina, and Custom', () => {
  const docs = ['Doc zero', 'Doc one', 'Doc two'];

  // SiliconFlow
  const sfReq = rerank.buildRerankRequest({
    provider: 'siliconflow',
    baseUrl: '',
    apiKey: 'sk-sf',
    model: '',
    query: 'rotor vortex ring state',
    documents: docs,
    topN: 2,
  });
  assert.equal(sfReq.endpoint, 'https://api.siliconflow.cn/v1/rerank');
  assert.equal(sfReq.model, 'Qwen/Qwen3-Reranker-4B');
  assert.equal(sfReq.headers.Authorization, 'Bearer sk-sf');
  assert.deepEqual(sfReq.body, {
    model: 'Qwen/Qwen3-Reranker-4B',
    query: 'rotor vortex ring state',
    documents: docs,
    top_n: 2,
    return_documents: false,
  });
  assert.deepEqual(
    rerank.parseRerankResponse('siliconflow', {
      results: [
        { index: 2, relevance_score: 0.91 },
        { index: 0, relevance_score: 0.42 },
      ],
    }, 3),
    [
      { index: 2, score: 0.91, relevanceScore: 0.91 },
      { index: 0, score: 0.42, relevanceScore: 0.42 },
    ],
  );

  // DashScope native
  const dsNativeReq = rerank.buildRerankRequest({
    provider: 'dashscope',
    baseUrl: '',
    apiKey: 'sk-ds',
    model: '',
    query: '边界层湍流模型',
    documents: docs,
    topN: 2,
  });
  assert.equal(dsNativeReq.endpoint, 'https://dashscope.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank');
  assert.equal(dsNativeReq.model, 'qwen3-rerank');
  assert.equal(dsNativeReq.format, 'dashscope-native');
  assert.deepEqual(dsNativeReq.body, {
    model: 'qwen3-rerank',
    input: {
      query: '边界层湍流模型',
      documents: docs,
    },
    parameters: {
      top_n: 2,
      return_documents: false,
    },
  });
  assert.deepEqual(
    rerank.parseRerankResponse('dashscope', {
      output: {
        results: [
          { index: 1, relevance_score: 0.88 },
          { index: 2, relevance_score: 0.95 },
        ],
      },
    }, 3),
    [
      { index: 2, score: 0.95, relevanceScore: 0.95 },
      { index: 1, score: 0.88, relevanceScore: 0.88 },
    ],
  );

  // DashScope OpenAI-compatible
  const dsCompatReq = rerank.buildRerankRequest({
    provider: 'dashscope',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-api/v1/reranks',
    apiKey: 'sk-ds-compat',
    model: 'qwen3-rerank',
    query: 'q',
    documents: docs,
    topN: 2,
  });
  assert.equal(dsCompatReq.endpoint, 'https://dashscope.aliyuncs.com/compatible-api/v1/reranks');
  assert.equal(dsCompatReq.format, 'standard');
  assert.deepEqual(dsCompatReq.body, {
    model: 'qwen3-rerank',
    query: 'q',
    documents: docs,
    top_n: 2,
    return_documents: false,
  });

  // Cohere v2
  const cohereReq = rerank.buildRerankRequest({
    provider: 'cohere',
    baseUrl: 'https://api.cohere.com',
    apiKey: 'sk-cohere',
    model: '',
    query: 'aerodynamic hover figure of merit',
    documents: docs,
    topN: 3,
  });
  assert.equal(cohereReq.endpoint, 'https://api.cohere.com/v2/rerank');
  assert.equal(cohereReq.model, 'rerank-v3.5');
  assert.equal(cohereReq.body.top_n, 3);

  // Jina
  const jinaReq = rerank.buildRerankRequest({
    provider: 'jina',
    baseUrl: 'https://api.jina.ai/v1',
    apiKey: 'sk-jina',
    model: '',
    query: 'multilingual query',
    documents: docs,
    topN: 2,
  });
  assert.equal(jinaReq.endpoint, 'https://api.jina.ai/v1/rerank');
  assert.equal(jinaReq.model, 'jina-reranker-v2-base-multilingual');

  // Custom + openai-compatible normalization + `data` payload with `score` + validation/dedup
  const customReq = rerank.buildRerankRequest({
    provider: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:8080/v1',
    apiKey: '',
    model: 'bge-reranker-v2-m3',
    query: 'local test',
    documents: docs,
    topN: 2,
  });
  assert.equal(customReq.provider, 'custom');
  assert.equal(customReq.endpoint, 'http://127.0.0.1:8080/v1/rerank');
  assert.equal('Authorization' in customReq.headers, false);

  const parsedValidated = rerank.parseRerankResponse('custom', {
    data: [
      { index: -1, score: 0.99 },
      { index: 3, score: 0.98 },
      { index: 1.5, score: 0.97 },
      { index: 1, score: Number.NaN },
      { index: 2, score: 0.55 },
      { index: 2, score: 0.87 },
      { index: 0, score: 0.61 },
    ],
  }, 3);
  assert.deepEqual(parsedValidated, [
    { index: 2, score: 0.87, relevanceScore: 0.87 },
    { index: 0, score: 0.61, relevanceScore: 0.61 },
  ]);
});

test('rerankCandidates reorders via HTTP API and seamlessly falls back to RRF on timeout, HTTP 500, or malformed JSON', async () => {
  const candidates = [
    { chunkId: 'c1', text: 'First RRF passage', sectionPath: ['Ch 1'] },
    { chunkId: 'c2', text: 'Second RRF passage (most relevant)', sectionPath: ['Ch 3', '3.2'] },
    { chunkId: 'c3', text: 'Third RRF passage', sectionPath: ['Ch 4'] },
  ];

  // 1. Happy path HTTP API
  const okResult = await rerank.rerankCandidates({
    query: 'most relevant passage',
    candidates,
    topN: 2,
    rerankConfig: {
      enabled: true,
      provider: 'siliconflow',
      baseUrl: 'https://api.siliconflow.cn/v1/rerank',
      apiKey: 'sk-test',
      model: 'Qwen/Qwen3-Reranker-4B',
    },
    fetchImpl: async () => createJsonResponse({
      results: [
        { index: 1, relevance_score: 0.96 },
        { index: 2, relevance_score: 0.72 },
      ],
    }),
  });
  assert.equal(okResult.ok, true);
  assert.equal(okResult.mode, 'http-api');
  assert.deepEqual(okResult.orderedIds, ['c2', 'c3']);
  assert.equal(okResult.items[0].chunkId, 'c2');
  assert.equal(okResult.items[0].rerankScore, 0.96);
  assert.equal(okResult.scores.c2, 0.96);

  // 2. HTTP 500 -> seamless RRF fallback
  const http500Result = await rerank.rerankCandidates({
    query: 'test',
    candidates,
    topN: 2,
    rerankConfig: {
      enabled: true,
      provider: 'siliconflow',
      apiKey: 'sk-test',
      model: 'Qwen/Qwen3-Reranker-4B',
    },
    fetchImpl: async () => createJsonResponse('Internal Server Error', 500),
  });
  assert.equal(http500Result.ok, true);
  assert.equal(http500Result.mode, 'rrf-fallback');
  assert.match(String(http500Result.fallbackReason), /HTTP 500/);
  assert.deepEqual(http500Result.orderedIds, ['c1', 'c2']);

  // 3. Malformed JSON -> seamless RRF fallback
  const badJsonResult = await rerank.rerankCandidates({
    query: 'test',
    candidates,
    topN: 3,
    rerankConfig: {
      enabled: true,
      provider: 'cohere',
      apiKey: 'sk-test',
    },
    fetchImpl: async () => createJsonResponse('{not-valid-json', 200),
  });
  assert.equal(badJsonResult.ok, true);
  assert.equal(badJsonResult.mode, 'rrf-fallback');
  assert.match(String(badJsonResult.fallbackReason), /RERANK_INVALID_JSON/);
  assert.deepEqual(badJsonResult.orderedIds, ['c1', 'c2', 'c3']);

  // 4. Timeout -> AbortController fires & seamless RRF fallback
  let observedSignalAborted = false;
  const timeoutResult = await rerank.rerankCandidates({
    query: 'test',
    candidates,
    topN: 2,
    timeoutMs: 60,
    rerankConfig: {
      enabled: true,
      provider: 'jina',
      apiKey: 'sk-test',
    },
    fetchImpl: (_url: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        observedSignalAborted = true;
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
    }),
  });
  assert.equal(observedSignalAborted, true, 'AbortController must abort timed-out HTTP rerank request');
  assert.equal(timeoutResult.ok, true);
  assert.equal(timeoutResult.mode, 'rrf-fallback');
  assert.match(String(timeoutResult.fallbackReason), /RERANK_TIMEOUT/);
  assert.deepEqual(timeoutResult.orderedIds, ['c1', 'c2']);
});

test('rerankWithLlmListwise enforces <=220 char previews + sectionPath, rejects hallucinated IDs, and falls back on errors/timeouts', async () => {
  const longText = `[Paper: Rotorcraft Aerodynamics | Section: Ch 3 > 3.2] ${'A'.repeat(450)} boundary layer separation`;
  const candidates = [
    { chunkId: 'c1', sectionPath: ['Ch 3', '3.2 Boundary Layer'], text: longText },
    { chunkId: 'c2', sectionPath: '["Ch 7","7.4 Hover"]', text: 'Direct equation (7.4.1) for figure of merit in hover.' },
    { chunkId: 'c3', sectionPath: 'Appendix B', text: 'Appendix table of airfoil polars.' },
  ];

  // Preview helper strictly <= 220 chars and includes sectionPath
  const formatted = rerank.formatLlmListwiseCandidatePreview(candidates[0]);
  assert.equal(formatted.sectionPath, 'Ch 3 > 3.2 Boundary Layer');
  assert.ok(formatted.preview.length <= 220, `expected preview <= 220 chars, got ${formatted.preview.length}`);
  assert.equal(formatted.preview.includes('[Paper:'), false, 'header prefix should be stripped before 220-char budget');
  assert.ok(formatted.line.startsWith('[c1] Ch 3 > 3.2 Boundary Layer | '));

  // Valid LLM ordering with hallucinated + duplicate IDs filtered and unmentioned appended in RRF order
  let capturedUserPrompt = '';
  const llmResult = await rerank.rerankWithLlmListwise({
    query: 'hover figure of merit equation',
    candidates,
    topN: 3,
    llmConfig: { baseUrl: 'https://api.example.com/v1', model: 'fast-model', apiKey: 'sk-chat' },
    chatRequestImpl: async (_opts: any, messages: Array<{ role: string; content: string }>) => {
      capturedUserPrompt = messages.find((m) => m.role === 'user')?.content ?? '';
      return {
        choices: [
          {
            message: {
              content: '<think>checking candidates</think>\n```json\n{"ordered_ids": ["hallucinated-99", "c2", "c2", "c3", "ghost-id"]}\n```',
            },
          },
        ],
      };
    },
  });

  // Verify every candidate line in prompt has preview <= 220 chars
  const candidateLines = capturedUserPrompt.split('\n').filter((line) => /^\[c\d+\]/.test(line));
  assert.equal(candidateLines.length, 3);
  for (const line of candidateLines) {
    const parts = line.split(' | ');
    const previewPart = parts.length > 1 ? parts.slice(1).join(' | ') : line.replace(/^\[[^\]]+\]\s*/, '');
    assert.ok(previewPart.length <= 220, `prompt preview exceeded 220 chars: ${previewPart.length}`);
  }
  assert.ok(capturedUserPrompt.includes('Ch 3 > 3.2 Boundary Layer'));
  assert.ok(capturedUserPrompt.includes('Ch 7 > 7.4 Hover'));

  assert.equal(llmResult.ok, true);
  assert.equal(llmResult.mode, 'llm-listwise');
  assert.deepEqual(llmResult.orderedIds, ['c2', 'c3', 'c1']);
  assert.deepEqual(llmResult.rejectedIds, ['hallucinated-99', 'ghost-id']);

  // Candidate count sent to LLM is strictly capped at <= 30
  const manyCandidates = Array.from({ length: 45 }, (_, i) => ({
    chunkId: `m${i}`,
    text: `Candidate passage number ${i}`,
  }));
  let sentCount = 0;
  await rerank.rerankWithLlmListwise({
    query: 'passage',
    candidates: manyCandidates,
    topN: 10,
    llmConfig: { baseUrl: 'https://api.example.com/v1', model: 'fast-model', apiKey: 'sk-chat' },
    chatRequestImpl: async (_opts: any, messages: Array<{ role: string; content: string }>) => {
      const userText = messages.find((m) => m.role === 'user')?.content ?? '';
      sentCount = userText.split('\n').filter((line) => /^\[m\d+\]/.test(line)).length;
      return JSON.stringify({ ordered_ids: ['m5', 'm0'] });
    },
  });
  assert.ok(sentCount <= 30 && sentCount > 0, `expected LLM candidate cap <= 30, got ${sentCount}`);

  // All hallucinated IDs -> RRF fallback
  const allHallucinated = await rerank.rerankWithLlmListwise({
    query: 'test',
    candidates,
    topN: 2,
    llmConfig: { baseUrl: 'https://api.example.com/v1', model: 'fast-model', apiKey: 'sk-chat' },
    chatRequestImpl: async () => '{"ordered_ids": ["nope-1", "nope-2"]}',
  });
  assert.equal(allHallucinated.ok, true);
  assert.equal(allHallucinated.mode, 'rrf-fallback');
  assert.equal(allHallucinated.fallbackReason, 'llm-rerank-all-ids-hallucinated');
  assert.deepEqual(allHallucinated.orderedIds, ['c1', 'c2']);

  // Malformed JSON -> RRF fallback
  const badJson = await rerank.rerankWithLlmListwise({
    query: 'test',
    candidates,
    topN: 2,
    llmConfig: { baseUrl: 'https://api.example.com/v1', model: 'fast-model', apiKey: 'sk-chat' },
    chatRequestImpl: async () => 'Sorry, I cannot comply.',
  });
  assert.equal(badJson.ok, true);
  assert.equal(badJson.mode, 'rrf-fallback');
  assert.deepEqual(badJson.orderedIds, ['c1', 'c2']);

  // Timeout -> RRF fallback
  const timedOut = await rerank.rerankWithLlmListwise({
    query: 'test',
    candidates,
    topN: 2,
    timeoutMs: 60,
    llmConfig: { baseUrl: 'https://api.example.com/v1', model: 'fast-model', apiKey: 'sk-chat' },
    chatRequestImpl: () => new Promise(() => {}),
  });
  assert.equal(timedOut.ok, true);
  assert.equal(timedOut.mode, 'rrf-fallback');
  assert.equal(timedOut.fallbackReason, 'llm-rerank-timeout');
  assert.deepEqual(timedOut.orderedIds, ['c1', 'c2']);

  // Cascading orchestration: HTTP API fails -> cascades seamlessly to LLM Listwise
  const cascaded = await rerank.rerankCandidates({
    query: 'hover equation',
    candidates,
    topN: 2,
    rerankConfig: {
      enabled: true,
      provider: 'siliconflow',
      apiKey: 'sk-broken',
      llmFallbackEnabled: true,
    },
    llmFallbackConfig: {
      baseUrl: 'https://api.example.com/v1',
      model: 'fast-model',
      apiKey: 'sk-chat',
    },
    fetchImpl: async () => createJsonResponse('upstream down', 503),
    chatRequestImpl: async () => JSON.stringify({ ordered_ids: ['c2', 'c1'] }),
  });
  assert.equal(cascaded.ok, true);
  assert.equal(cascaded.mode, 'llm-listwise');
  assert.deepEqual(cascaded.orderedIds, ['c2', 'c1']);
  assert.match(String(cascaded.apiFallbackReason), /HTTP 503/);
});

test('IPC commands rag_test_rerank_endpoint and rag_rerank_chunks are manifest-registered and resolve stored secrets safely', async () => {
  // Manifest & allowlist verification
  for (const cmd of ['rag_test_rerank_endpoint', 'rag_rerank_chunks']) {
    assert.ok(COMMAND_SCHEMAS[cmd], `${cmd} missing from COMMAND_SCHEMAS`);
    assert.equal(RENDERER_ALLOWED_COMMANDS.has(cmd), true, `${cmd} missing from RENDERER_ALLOWED_COMMANDS`);
  }

  // Validate all supported payload envelopes
  assert.equal(validateIpcArgs('rag_test_rerank_endpoint', {
    options: { provider: 'siliconflow', baseUrl: '', apiKey: 'sk-unsaved', model: 'Qwen/Qwen3-Reranker-4B', timeoutSeconds: 10 },
  }), true);
  assert.equal(validateIpcArgs('rag_test_rerank_endpoint', {
    request: { provider: 'dashscope', baseUrl: '', apiKey: '', model: 'qwen3-rerank' },
  }), true);
  assert.equal(validateIpcArgs('rag_test_rerank_endpoint', {
    provider: 'cohere', baseUrl: 'https://api.cohere.com/v2/rerank', apiKey: '', model: 'rerank-v3.5',
  }), true);
  assert.equal(validateIpcArgs('rag_rerank_chunks', {
    request: { query: 'test', candidates: [{ chunkId: 'c1', text: 'a' }], topN: 5 },
  }), true);

  const paths = makeIsolatedAppPaths();
  try {
    const appSettings = createAppSettingsStore({ appPaths: paths });
    appSettings.patch({
      rerankEnabled: true,
      rerankProvider: 'siliconflow',
      rerankBaseUrl: 'https://api.siliconflow.cn/v1/rerank',
      rerankModel: 'Qwen/Qwen3-Reranker-4B',
      rerankTopN: 2,
    });
    appSettings.patchSecrets({ rerankApiKey: 'sk-stored-encrypted-key' });

    const seenAuthHeaders: string[] = [];
    const commands = createAiCommands({
      appSettings,
      ragStore: {},
      store: {},
      fetchImpl: async (_url: unknown, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        seenAuthHeaders.push(headers.Authorization ?? '');
        const parsedBody = JSON.parse(String(init?.body ?? '{}'));
        const docCount = Array.isArray(parsedBody.documents) ? parsedBody.documents.length : 0;
        return createJsonResponse({
          results: Array.from({ length: docCount }, (_, idx) => ({
            index: docCount - 1 - idx,
            relevance_score: Number((0.95 - idx * 0.1).toFixed(2)),
          })),
        }, 200);
      },
    });

    // 1. Test endpoint with unsaved apiKey overrides stored secret
    const testUnsaved = await commands.rag_test_rerank_endpoint({
      options: {
        provider: 'siliconflow',
        baseUrl: 'https://api.siliconflow.cn/v1/rerank',
        apiKey: 'sk-unsaved-from-ui',
        model: 'Qwen/Qwen3-Reranker-4B',
        timeoutSeconds: 10,
      },
    });
    assert.equal(validateIpcResult('rag_test_rerank_endpoint', testUnsaved), true);
    assert.equal(testUnsaved.ok, true);
    assert.equal(testUnsaved.statusCode, 200);
    assert.equal(testUnsaved.provider, 'siliconflow');
    assert.equal(testUnsaved.model, 'Qwen/Qwen3-Reranker-4B');
    assert.equal(seenAuthHeaders.at(-1), 'Bearer sk-unsaved-from-ui');

    // 2. Test endpoint with omitted/empty apiKey falls back to stored encrypted rerankApiKey
    const testFallback = await commands.rag_test_rerank_endpoint({
      options: {
        provider: 'siliconflow',
        baseUrl: '',
        apiKey: '',
        model: '',
      },
    });
    assert.equal(validateIpcResult('rag_test_rerank_endpoint', testFallback), true);
    assert.equal(testFallback.ok, true);
    assert.equal(seenAuthHeaders.at(-1), 'Bearer sk-stored-encrypted-key');

    // 3. rag_rerank_chunks resolves stored encrypted rerankApiKey securely in main process
    const reranked = await commands.rag_rerank_chunks({
      request: {
        query: 'boundary condition',
        candidates: [
          { chunkId: 'c1', text: 'first' },
          { chunkId: 'c2', text: 'second' },
          { chunkId: 'c3', text: 'third' },
        ],
        topN: 2,
      },
    });
    assert.equal(validateIpcResult('rag_rerank_chunks', reranked), true);
    assert.equal(reranked.ok, true);
    assert.equal(reranked.mode, 'http-api');
    assert.deepEqual(reranked.orderedIds, ['c3', 'c2']);
    assert.equal(seenAuthHeaders.at(-1), 'Bearer sk-stored-encrypted-key');

    // 4. Switching provider in resolveRerankSettings does not bleed old provider's baseUrl/model
    const switched = resolveRerankSettings(appSettings, { provider: 'cohere' });
    assert.equal(switched.provider, 'cohere');
    assert.equal(switched.baseUrl, '');
    assert.equal(switched.model, '');

    // 5. rag_rerank_chunks resolves presetId secret for LLM fallback when HTTP API is unconfigured
    appSettings.patch({ rerankEnabled: true, rerankProvider: 'siliconflow', rerankLlmFallbackEnabled: true });
    appSettings.patchSecrets({
      rerankApiKey: '',
      qaModelPresets: [
        {
          id: 'fast-fallback',
          name: 'Fast Fallback',
          baseUrl: 'https://chat.example.com/v1',
          model: 'fast-mini',
          apiKey: 'sk-preset-secret',
          apiMode: 'chat_completions',
        },
      ],
    });
    let observedLlmOptions: Record<string, any> | null = null;
    const llmFallbackCommands = createAiCommands({
      appSettings,
      ragStore: {},
      store: {},
      chatRequestImpl: async (opts: Record<string, any>) => {
        observedLlmOptions = opts;
        return JSON.stringify({ ordered_ids: ['c2', 'c1'] });
      },
    });
    const llmViaIpc = await llmFallbackCommands.rag_rerank_chunks({
      request: {
        query: 'test preset fallback',
        candidates: [
          { chunkId: 'c1', text: 'alpha' },
          { chunkId: 'c2', text: 'beta' },
        ],
        topN: 2,
        llmFallbackConfig: { presetId: 'fast-fallback' },
      },
    });
    assert.equal(validateIpcResult('rag_rerank_chunks', llmViaIpc), true);
    assert.equal(llmViaIpc.mode, 'llm-listwise');
    assert.deepEqual(llmViaIpc.orderedIds, ['c2', 'c1']);
    assert.equal(observedLlmOptions?.apiKey, 'sk-preset-secret');
    assert.equal(observedLlmOptions?.model, 'fast-mini');
  } finally {
    paths.cleanup();
  }
});

test('testRerankEndpoint covers error statuses, timeouts, DashScope native probe, and pure-Node safety', async () => {
  const rerankSource = readFileSync(
    path.resolve(import.meta.dirname, '..', 'electron', 'backend', 'rag', 'rerank.cjs'),
    'utf8',
  );
  assert.equal(/require\s*\(\s*['"]electron['"]\s*\)/.test(rerankSource), false, 'rerank.cjs must not depend on electron');

  // Missing API key for cloud provider returns clean failure without invoking fetch
  let fetchCalled = false;
  const missingKey = await rerank.testRerankEndpoint({
    provider: 'siliconflow',
    apiKey: '',
    fetchImpl: async () => {
      fetchCalled = true;
      return createJsonResponse({});
    },
  });
  assert.equal(fetchCalled, false);
  assert.equal(missingKey.ok, false);
  assert.match(missingKey.message, /Missing API key/);

  // HTTP 401 reports statusCode cleanly
  const unauthorized = await rerank.testRerankEndpoint({
    provider: 'cohere',
    apiKey: 'sk-bad',
    fetchImpl: async () => createJsonResponse({ message: 'Invalid API token' }, 401),
  });
  assert.equal(unauthorized.ok, false);
  assert.equal(unauthorized.statusCode, 401);
  assert.match(unauthorized.message, /HTTP 401/);

  // DashScope native probe sends input/parameters and parses output.results
  let dsRequestBody: Record<string, any> | null = null;
  const dsOk = await rerank.testRerankEndpoint({
    provider: 'dashscope',
    apiKey: 'sk-ds',
    fetchImpl: async (_url: unknown, init?: RequestInit) => {
      dsRequestBody = JSON.parse(String(init?.body ?? '{}'));
      return createJsonResponse({
        output: {
          results: [
            { index: 0, relevance_score: 0.92 },
            { index: 1, relevance_score: 0.11 },
          ],
        },
      }, 200);
    },
  });
  assert.equal(dsOk.ok, true);
  assert.equal(dsOk.provider, 'dashscope');
  assert.equal(dsOk.model, 'qwen3-rerank');
  assert.equal(dsOk.statusCode, 200);
  assert.ok(dsRequestBody?.input?.query);
  assert.equal(dsRequestBody?.input?.documents?.length, 2);

  // Disabled rerankCandidates returns RRF order without calling HTTP or LLM
  let disabledCalled = false;
  const disabledRes = await rerank.rerankCandidates({
    query: 'test',
    candidates: [
      { chunkId: 'c1', text: 'first' },
      { chunkId: 'c2', text: 'second' },
    ],
    topN: 2,
    rerankConfig: { enabled: false, provider: 'siliconflow', apiKey: 'sk-ok', llmFallbackEnabled: true },
    fetchImpl: async () => {
      disabledCalled = true;
      return createJsonResponse({});
    },
    chatRequestImpl: async () => {
      disabledCalled = true;
      return '{}';
    },
  });
  assert.equal(disabledCalled, false);
  assert.equal(disabledRes.ok, true);
  assert.equal(disabledRes.mode, 'rrf-fallback');
  assert.equal(disabledRes.fallbackReason, 'rerank-disabled');
  assert.deepEqual(disabledRes.orderedIds, ['c1', 'c2']);
});
