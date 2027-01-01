import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { isolateRetainPdf } from './support/retainPdfIsolation.mjs';

await isolateRetainPdf();

const require = createRequire(import.meta.url);
const {
  RETAINPDF_HEALTH_TIMEOUT_MS,
  RETAINPDF_CAPABILITIES_TIMEOUT_MS,
  RETAINPDF_MAX_DOWNLOAD_BYTES,
  RETAINPDF_MAX_JSON_BYTES,
  assertValidRetainPdfJobId,
  buildRetainPdfJobPayload,
  cancelRetainPdfJob,
  clearCapabilitiesCache,
  createRetainPdfIntegration,
  extractRetainPdfProgress,
  getRetainPdfJob,
  normalizeApiBase,
  normalizeRetainPdfDesktopConfig,
  syntheticDesktopConfigFromCapabilities,
  isEncryptedRetainPdfCredential,
  isValidRetainPdfJobId,
  nonNegativeInteger,
  publicRetainPdfConfig,
  detectRetainPdf,
  probeRetainPdf,
  ensureRetainPdfRunning,
  requestJson,
  resolveRetainPdfDownloadPath,
  safeJobFileToken,
  createRetainPdfJob,
  getRetainPdfStageActions,
  retryRetainPdfStage,
  downloadRetainPdf,
  downloadRetainPdfSideBySide,
} = require('../electron/backend/retainPdfIntegration.cjs');

test('RetainPDF desktop config maps Paddle and translation settings into a job payload', () => {
  const config = normalizeRetainPdfDesktopConfig({
    ocrProvider: 'paddle',
    paddleToken: 'paddle-token',
    modelApiKey: 'model-key',
    model: 'deepseek-flash',
    baseUrl: 'https://api.deepseek.com/v1',
    ocrOptions: {
      paddle: {
        paddleModel: 'PaddleOCR-VL-1.6',
        paddleApiUrl: 'https://paddleocr.aistudio-app.com',
      },
    },
    translationOptions: {
      workers: 50,
      batchSize: 6,
      classifyBatchSize: 10,
      compileWorkers: 4,
      temperature: 0.2,
      topP: 0.9,
      maxRetries: 3,
      reasoningEffort: 'high',
      translationMode: 'fast',
      mathMode: 'placeholder',
    },
  });

  assert.equal(config.ready, true);
  assert.deepEqual(config.missing, []);
  assert.equal(config.provider, 'paddle');
  assert.equal(config.ocr.paddle_token, 'paddle-token');
  assert.equal(config.ocr.paddle_api_url, '');
  assert.equal(config.ocr.paddle_model, 'PaddleOCR-VL-1.6');
  assert.equal(config.translation.mode, 'fast');
  assert.equal(config.translation.math_mode, 'placeholder');
  assert.equal(config.translation.workers, 50);
  assert.equal(config.translation.batch_size, 6);
  assert.equal(config.translation.classify_batch_size, 10);
  assert.equal(config.translation.temperature, 0.2);
  assert.equal(config.translation.top_p, 0.9);
  assert.equal(config.translation.max_retries, 3);
  assert.equal(config.translation.reasoning_effort, 'high');
  assert.equal(config.render.compile_workers, 4);

  const payload = buildRetainPdfJobPayload(config, 'upload-1');
  assert.equal(payload.workflow, 'book');
  assert.deepEqual(payload.source, { upload_id: 'upload-1' });
  assert.equal(payload.ocr.provider, 'paddle');
  assert.equal(payload.ocr.page_ranges, '');
  assert.equal(payload.translation.model, 'deepseek-flash');
  assert.equal(payload.translation.api_key, 'model-key');
  assert.equal(payload.runtime.timeout_seconds, 7200);
  assert.equal(payload.render.render_mode, 'auto');
});

test('RetainPDF desktop config maps MinerU options and reports missing credentials', () => {
  const config = normalizeRetainPdfDesktopConfig({
    ocrProvider: 'mineru',
    mineruToken: 'mineru-token',
    modelApiKey: '',
    model: 'deepseek-flash',
    baseUrl: 'https://api.deepseek.com/v1',
    ocrOptions: {
      mineru: {
        modelVersion: 'vlm',
        language: 'en',
        disableFormula: true,
        disableTable: true,
      },
    },
  });

  assert.equal(config.provider, 'mineru');
  assert.equal(config.ocr.mineru_token, 'mineru-token');
  assert.equal(config.ocr.language, 'en');
  assert.equal(config.ocr.disable_formula, true);
  assert.equal(config.ocr.disable_table, true);
  assert.equal(config.ready, false);
  assert.deepEqual(config.missing, ['模型 API Key']);
  assert.throws(() => buildRetainPdfJobPayload(config, 'upload-1'), /配置不完整/);
});

test('RetainPDF job snapshots expose stage, progress, and failure details', () => {
  assert.deepEqual(
    extractRetainPdfProgress({
      data: {
        job_id: 'job-1',
        status: 'running',
        stage_snapshot: {
          stage: 'translating',
          stage_detail: '正在翻译第 3/12 批',
          progress: { current: 3, total: 12, percent: 25 },
        },
      },
    }),
    {
      jobId: 'job-1',
      status: 'running',
      stage: 'translating',
      stageDetail: '正在翻译第 3/12 批',
      progress: { current: 3, total: 12, percent: 25 },
      error: '',
    },
  );

  const failed = extractRetainPdfProgress({
    data: {
      job_id: 'job-2',
      status: 'failed',
      failure: { summary: '模型余额不足', root_cause: '402' },
    },
  });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, '模型余额不足');
});

test('RetainPDF API bases are restricted to loopback origins', () => {
  assert.equal(normalizeApiBase('http://127.0.0.1:41000/'), 'http://127.0.0.1:41000');
  assert.equal(normalizeApiBase('http://localhost:41000/'), 'http://localhost:41000');
  assert.equal(normalizeApiBase('http://[::1]:41000/'), 'http://[::1]:41000');
  assert.equal(normalizeApiBase('https://example.com:41000'), '');
  assert.equal(normalizeApiBase('http://user:pass@127.0.0.1:41000'), '');
  assert.equal(normalizeApiBase('ftp://127.0.0.1:41000'), '');
});
const configuredDesktop = {
  paddleToken: 'desktop-ocr', modelApiKey: 'desktop-key',
};
const encryptedDesktop = {
  paddleToken: '  safe:v1:ocr-cipher  ', modelApiKey: 'safe:v1:translation-cipher',
};
const referenceCapabilities = {
  supports_desktop_credential_ref: true,
  desktop_credentials: {
    has_paddle_token: true, has_mineru_token: true, has_translation_api_key: true,
    ocr_env_refs: { paddle: 'env:RETAIN_PADDLE_API_TOKEN', mineru: 'env:RETAIN_MINERU_API_TOKEN' },
    translation_env_ref: 'env:RETAIN_TRANSLATION_API_KEY',
  },
};

test('R1: encrypted desktop credentials are never plaintext and pending launch checks stay explicit', () => {
  for (const value of ['safe:v1:abc', '  safe:v1:abc\n']) assert.equal(isEncryptedRetainPdfCredential(value), true);
  for (const value of ['', null, 'plaintext', 'prefix-safe:v1:abc']) assert.equal(isEncryptedRetainPdfCredential(value), false);
  const config = normalizeRetainPdfDesktopConfig(encryptedDesktop, { env: {} });
  assert.equal(config.ready, false);
  assert.equal(config.ocr.paddle_token, '');
  assert.equal(config.translation.api_key, '');
  assert.match(config.missing.join(' '), /升级 RetainPDF.*PaperQuay/);
  const pending = normalizeRetainPdfDesktopConfig(encryptedDesktop, { env: {}, pendingCredentialRefCheck: true });
  assert.equal(pending.pendingCredentialRefCheck, true);
  assert.equal(pending.ready, false);
  const summary = publicRetainPdfConfig(pending);
  assert.equal(summary.credentialEncryptedInRetainPdf, true);
  assert.equal(summary.pendingCredentialRefCheck, true);
  assert.doesNotMatch(JSON.stringify(summary), /safe:v1:|cipher/);
  const partial = normalizeRetainPdfDesktopConfig({ paddleToken: 'safe:v1:abc' }, { env: {}, pendingCredentialRefCheck: true });
  assert.equal(partial.pendingCredentialRefCheck, false, 'ordinary missing keys cannot be fixed by a capability check');
});

test('R1: desktop plaintext, capability references, PaperQuay secrets and env resolve independently in order', () => {
  const secrets = { retainPdfPaddleToken: 'override-ocr', retainPdfTranslationApiKey: 'override-key' };
  const env = { RETAINPDF_PADDLE_TOKEN: 'env-ocr', RETAINPDF_TRANSLATION_API_KEY: 'env-key' };
  const options = { capabilities: referenceCapabilities, secrets, env };
  const plain = normalizeRetainPdfDesktopConfig(configuredDesktop, options);
  assert.equal(plain.ocr.paddle_token, 'desktop-ocr');
  assert.equal(plain.translation.api_key, 'desktop-key');
  assert.equal(plain.ocr.credential_ref, undefined);
  const referenced = normalizeRetainPdfDesktopConfig(encryptedDesktop, options);
  assert.equal(referenced.ready, true);
  const payload = buildRetainPdfJobPayload(referenced, 'upload');
  assert.equal(payload.ocr.paddle_token, '');
  assert.equal(payload.translation.api_key, '');
  assert.equal(payload.ocr.credential_ref, 'env:RETAIN_PADDLE_API_TOKEN');
  assert.equal(payload.translation.credential_ref, 'env:RETAIN_TRANSLATION_API_KEY');
  assert.doesNotMatch(JSON.stringify(payload), /safe:v1:/);
  const missingRefs = normalizeRetainPdfDesktopConfig(encryptedDesktop, {
    ...options, capabilities: { ...referenceCapabilities, desktop_credentials: { has_paddle_token: true, has_translation_api_key: true } },
  });
  assert.equal(missingRefs.ocr.credential_ref, 'env:RETAIN_PADDLE_API_TOKEN');
  const unavailableKey = normalizeRetainPdfDesktopConfig(encryptedDesktop, {
    ...options, capabilities: { ...referenceCapabilities, desktop_credentials: { has_paddle_token: true, has_translation_api_key: false } },
  });
  assert.equal(unavailableKey.ocr.credential_ref, 'env:RETAIN_PADDLE_API_TOKEN');
  assert.equal(unavailableKey.translation.api_key, 'override-key');
  const fallback = normalizeRetainPdfDesktopConfig(encryptedDesktop, { secrets, env });
  assert.equal(fallback.ocr.paddle_token, 'override-ocr');
  assert.equal(fallback.translation.api_key, 'override-key');
  const environment = normalizeRetainPdfDesktopConfig(encryptedDesktop, { env });
  assert.equal(environment.ocr.paddle_token, 'env-ocr');
  assert.equal(environment.translation.api_key, 'env-key');
  const mineru = normalizeRetainPdfDesktopConfig({ ...encryptedDesktop, ocrProvider: 'mineru', mineruToken: 'safe:v1:mineru' }, {
    env: {}, secrets: { mineruApiToken: 'existing-mineru', retainPdfTranslationApiKey: 'key' },
  });
  assert.equal(mineru.ocr.mineru_token, 'existing-mineru');
  const mineruRef = normalizeRetainPdfDesktopConfig({ ...encryptedDesktop, ocrProvider: 'mineru' }, options);
  assert.equal(mineruRef.ocr.credential_ref, 'env:RETAIN_MINERU_API_TOKEN');
  assert.equal(mineruRef.ocr.mineru_token, '');
  const unsafeFallback = normalizeRetainPdfDesktopConfig(encryptedDesktop, {
    secrets: { retainPdfPaddleToken: 'safe:v1:bad', retainPdfTranslationApiKey: 'safe:v1:bad' },
    env: { RETAINPDF_OCR_TOKEN: 'generic-ocr', RETAINPDF_TRANSLATION_API_KEY: 'safe:v1:bad' },
  });
  assert.equal(unsafeFallback.ocr.paddle_token, 'generic-ocr');
  assert.equal(unsafeFallback.translation.api_key, '');
  assert.equal(unsafeFallback.ready, false);
});

test('R1: final payload defense rejects encrypted credentials anywhere including nested options', () => {
  for (const field of ['paddle_token', 'mineru_token', 'options']) {
    const config = normalizeRetainPdfDesktopConfig(configuredDesktop);
    config.ocr[field] = field === 'options' ? { nested: { api_key: ' safe:v1:abc ' } } : ' safe:v1:abc ';
    assert.throws(() => buildRetainPdfJobPayload(config, 'upload'), /encrypted_credential_rejected/);
  }
  const config = normalizeRetainPdfDesktopConfig(configuredDesktop);
  config.translation.api_key = 'safe:v1:abc';
  assert.throws(() => buildRetainPdfJobPayload(config, 'upload'), /encrypted_credential_rejected/);
});

test('R2: automatic worker values stay zero, explicit positive concurrency survives', () => {
  for (const input of [undefined, 0, '0']) {
    const config = normalizeRetainPdfDesktopConfig({ ...configuredDesktop, developerConfig: { workers: input, compileWorkers: input } });
    assert.equal(config.translation.workers, 0);
    assert.equal(config.render.compile_workers, 0);
  }
  assert.equal(nonNegativeInteger(-1, 7), 7);
  assert.equal(nonNegativeInteger(1.5, 7), 7);
  const config = normalizeRetainPdfDesktopConfig({ ...configuredDesktop, developerConfig: { workers: 50, compileWorkers: 4 } });
  assert.equal(config.translation.workers, 50);
  assert.equal(config.render.compile_workers, 4);
});

test('R3: all RenderInput fields map with camel/snake aliases and strict top-level whitelist', () => {
  const renderConfig = {
    engine: ' RPR ', renderMode: 'overlay', compileWorkers: 0,
    typstFontFamily: 'Noto Serif CJK SC', fontUnifyMode: 'all', sourceCleanupStrategy: 'typst_fill',
    translatedPdfName: 'translated.pdf', pdfCompressDpi: 144, bodyFontSizeFactor: 0.9, bodyLeadingFactor: 1.2,
    innerBboxShrinkX: 0.1, innerBboxShrinkY: 0.2, innerBboxDenseShrinkX: 0.3, innerBboxDenseShrinkY: 0.4,
    tocMode: 'replace', symbolReplace: false, rprFontWeight: 400, unsupported: 'do-not-send',
  };
  const expected = {
    engine: 'rpr_fit', render_mode: 'overlay', compile_workers: 0,
    typst_font_family: 'Noto Serif CJK SC', font_unify_mode: 'all', source_cleanup_strategy: 'typst_fill',
    translated_pdf_name: 'translated.pdf', pdf_compress_dpi: 144, body_font_size_factor: 0.9, body_leading_factor: 1.2,
    inner_bbox_shrink_x: 0.1, inner_bbox_shrink_y: 0.2, inner_bbox_dense_shrink_x: 0.3, inner_bbox_dense_shrink_y: 0.4,
    toc_mode: 'replace', symbol_replace: false, rpr_font_weight: 400,
  };
  for (const source of [{ renderConfig }, { developerConfig: { renderConfig } }, { renderOptions: renderConfig }]) {
    assert.deepEqual(buildRetainPdfJobPayload(normalizeRetainPdfDesktopConfig({ ...configuredDesktop, ...source }), 'upload').render, expected);
  }
  assert.deepEqual(normalizeRetainPdfDesktopConfig({ ...configuredDesktop, renderConfig: expected }).render, expected);
  const defaults = normalizeRetainPdfDesktopConfig({ ...configuredDesktop, renderConfig: { engine: 'invalid', rprFontWeight: -1 } }).render;
  assert.equal(defaults.engine, 'typst');
  for (const key of ['toc_mode', 'symbol_replace', 'rpr_font_weight']) assert.equal(key in defaults, false);
});

test('R4: OCR extension options retain false, discard server-owned keys and encrypted values', () => {
  const options = {
    restructure_pages: false, merge_tables: false, relevel_titles: false,
    use_layout_deform: false, layout_split_formula: true, scan_ocr: false,
    COMMAND: 'evil', Raw_Provider: 'evil', Credential: 'plaintext', TOKEN: 'plaintext', Api_Key: 'plaintext',
    encrypted: ' safe:v1:abc ', nested: { token: 'safe:v1:abc' },
  };
  for (const provider of ['paddle', 'mineru']) {
    const config = normalizeRetainPdfDesktopConfig({
      ...configuredDesktop, ocrProvider: provider, mineruToken: 'mineru-token',
      ocrOptions: { [provider]: {
        paddleModel: 'PaddleOCR-VL-1.8', paddleApiUrl: 'https://example.com',
        disableFormula: false, isOcr: false, noCache: false, cacheTolerance: 0,
        extraFormats: 'docx', pollInterval: 2, pollTimeout: 300, ...options, options: { nested_ok: false },
      } },
    });
    assert.deepEqual(config.ocr.options, {
      restructure_pages: false, merge_tables: false, relevel_titles: false,
      use_layout_deform: false, layout_split_formula: true, scan_ocr: false, nested_ok: false,
    });
    if (provider === 'mineru') {
      assert.equal(config.ocr.is_ocr, false);
      assert.equal(config.ocr.no_cache, false);
      assert.equal(config.ocr.cache_tolerance, 0);
      assert.equal('extra_formats' in config.ocr, false);
      assert.equal('extraFormats' in config.ocr.options, false);
      assert.equal('extra_formats' in config.ocr.options, false);
      assert.equal(config.ocr.poll_interval, 2);
      assert.equal(config.ocr.poll_timeout, 300);
    }
  }
});

test('R4: translation options, profile, modes and independent timeouts survive normalization', () => {
  const config = normalizeRetainPdfDesktopConfig({
    ...configuredDesktop, developerConfig: {
      rule_profile_name: 'custom', context_mode: 'none', glossaryMode: 'full', memory_mode: 'none',
      timeoutSeconds: 60, translationTimeoutSeconds: 90, processTimeoutSeconds: 8000,
      options: { custom_flag: false, stream: true }, engine: 'agent', read_first: false,
      review: false, tables: false, toc: false, repair_profile: 'balanced', stream: false, allowPartialExport: false,
    },
  });
  assert.equal(config.translation.rule_profile_name, 'custom');
  assert.equal(config.translation.context_mode, 'off');
  assert.equal(config.translation.glossary_mode, 'all');
  assert.equal(config.translation.memory_mode, 'off');
  assert.equal(config.translation.timeout_seconds, 90);
  assert.equal(config.runtime.timeout_seconds, 8000);
  assert.deepEqual(config.translation.options, {
    custom_flag: false, engine: 'agent', read_first: false, review: false, tables: false,
    toc: false, repair_profile: 'balanced', stream: false, allow_partial_export: false,
  });
  const old = normalizeRetainPdfDesktopConfig({ ...configuredDesktop, developerConfig: { timeoutSeconds: 61, processTimeoutSeconds: 0 } });
  assert.equal(old.translation.timeout_seconds, 61);
  assert.equal(old.runtime.timeout_seconds, 7200);
});

test('R5: degraded full API is running and never spawns another desktop instance', async (t) => {
  clearCapabilitiesCache();
  t.after(() => clearCapabilitiesCache());
  t.mock.method(globalThis, 'fetch', async (url) => new Response(JSON.stringify({ code: 0, data:
    String(url).endsWith('/health')
      ? { status: 'degraded', db: 'down', queue_depth: 2, running_jobs: 1 }
      : referenceCapabilities,
  })));
  const probe = await probeRetainPdf('http://127.0.0.1:41000');
  assert.equal(probe.reachable, true);
  assert.equal(probe.healthy, false);
  assert.equal(probe.degraded, true);
  assert.equal(probe.status, 'degraded');
  assert.equal(probe.db, 'down');
  assert.equal(probe.queueDepth, 2);
  assert.equal(probe.runningJobs, 1);
  assert.equal(probe.isFullApi, true);
  assert.deepEqual(probe.capabilities, referenceCapabilities);
  let spawns = 0;
  const running = { ...probe, running: true, apiBase: 'http://127.0.0.1:41000', executablePath: 'unused' };
  const result = await ensureRetainPdfRunning({
    detectFn: async () => running,
    spawnFn: () => { spawns++; throw new Error('must not spawn'); },
  });
  assert.equal(result.running, true);
  assert.equal(spawns, 0);
});

test('R5: 42000 simple health service and unavailable services fail Full API detection', async (t) => {
  clearCapabilitiesCache();
  t.after(() => clearCapabilitiesCache());
  t.mock.method(globalThis, 'fetch', async (url) => String(url).endsWith('/health')
    ? new Response(JSON.stringify({ code: 0, data: { status: 'up' } }))
    : new Response('{}', { status: 404 }));
  const simple = await probeRetainPdf('http://127.0.0.1:42000');
  assert.equal(simple.reachable, true);
  assert.equal(simple.isFullApi, false);
  assert.equal(simple.simpleService, true);
  assert.equal(simple.capabilitiesTimedOut, false);
  assert.equal((await detectRetainPdf()).running, false);
  globalThis.fetch = async () => { throw new TypeError('offline'); };
  assert.equal((await probeRetainPdf('http://127.0.0.1:41000')).reachable, false);
});

test('R7: request errors retain HTTP status and nested, top-level and legacy error codes', async (t) => {
  /** @type {Array<[object, number, string]>} */
  const cases = [
    [{ error: { code: 'encrypted_credential_rejected' } }, 400, 'encrypted_credential_rejected'],
    [{ code: 'unauthorized' }, 401, 'unauthorized'], [{ reason: 'missing' }, 404, 'missing'],
  ];
  for (const [payload, status, expected] of cases) {
    t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(payload), { status }));
    await assert.rejects(requestJson('http://127.0.0.1:41000/api/v1/jobs'), (error) => {
      const detail = /** @type {any} */ (error);
      assert.equal(detail.status, status);
      assert.equal(detail.errorCode, expected);
      return true;
    });
    t.mock.restoreAll();
  }
});

test('R7: failure diagnostics keep explicit non-retryable values', () => {
  const progress = extractRetainPdfProgress({ status: 'failed', failure: {
    failure_code: 'translation_unresolved_items', failed_stage: 'translation',
    failure_category: 'quality', retryable: false, suggestion: 'enable partial export',
  } });
  assert.equal(progress.failureCode, 'translation_unresolved_items');
  assert.equal(progress.failedStage, 'translation');
  assert.equal(progress.failureCategory, 'quality');
  assert.equal(progress.retryable, false);
  assert.equal(progress.suggestion, 'enable partial export');
});

test('translation options merge both desktop locations without leaking legacy flat fields', () => {
  const config = normalizeRetainPdfDesktopConfig({
    ...configuredDesktop,
    translationOptions: {
      engine: 'classic', agent_structure: 'section', toc_context: 'off',
      workers: 12, timeoutSeconds: 60, baseUrl: 'https://example.com/v1',
    },
    developerConfig: {
      translationOptions: {
        engine: 'agent', agent_structure: 'page', toc_context: 'rules', read_first: false,
        review: false, tables: 'agent', toc: 'agent', repair_profile: 'quality',
        stream: false, allow_partial_export: false,
        workers: 99, timeoutSeconds: 3600, model: 'must-not-be-an-option',
      },
      options: { custom_flag: false, stream: true },
    },
  });
  assert.deepEqual(buildRetainPdfJobPayload(config, 'upload').translation.options, {
    custom_flag: false, engine: 'agent', agent_structure: 'page', toc_context: 'off',
    read_first: false, review: false, tables: 'agent', toc: 'agent', repair_profile: 'quality',
    stream: false, allow_partial_export: false,
  });
  assert.equal(config.translation.workers, 12);
  assert.equal(config.translation.timeout_seconds, 60);
});

test('translation options retain top-level, nested and legacy camel aliases with developerConfig.translationOptions winning over legacy flat keys', () => {
  const options = { agentStructure: 'page', tocContext: 'model', readFirst: false };
  for (const source of [
    { translationOptions: options },
    { developerConfig: { translationOptions: options } },
    { developerConfig: options },
  ]) {
    assert.deepEqual(normalizeRetainPdfDesktopConfig({ ...configuredDesktop, ...source }).translation.options, {
      agent_structure: 'page', toc_context: 'model', read_first: false,
    });
  }
  const config = normalizeRetainPdfDesktopConfig({
    ...configuredDesktop,
    developerConfig: {
      translationOptions: { engine: 'agent', read_first: true },
      engine: 'classic', readFirst: false,
    },
  });
  assert.deepEqual(config.translation.options, { engine: 'agent', read_first: true });
});

test('translation options ignore non-object sources and preserve only explicitly provided extension options', () => {
  for (const value of [null, 'agent', ['agent'], 42, false]) {
    const config = normalizeRetainPdfDesktopConfig({
      ...configuredDesktop,
      translationOptions: value,
      developerConfig: { translationOptions: value, options: value },
    });
    assert.deepEqual(config.translation.options, {});
  }
});

test('render fields normalize numeric strings and trimmed text to Rust-compatible payload types', () => {
  const expected = {
    engine: 'rpr_fit', render_mode: 'overlay', compile_workers: 4,
    typst_font_family: 'Source Han Serif SC', font_unify_mode: 'role_min',
    source_cleanup_strategy: 'pikepdf_text_strip', translated_pdf_name: 'translated.pdf',
    toc_mode: 'reflow', symbol_replace: false, rpr_font_weight: 400,
    pdf_compress_dpi: 150, body_font_size_factor: 0.95, body_leading_factor: 1.08,
    inner_bbox_shrink_x: 0, inner_bbox_shrink_y: 0.25,
    inner_bbox_dense_shrink_x: 0.5, inner_bbox_dense_shrink_y: 1,
  };
  const snakeInput = Object.fromEntries(Object.entries(expected).map(([key, value]) => [
    key, typeof value === 'number' ? ` ${value} ` : typeof value === 'string' ? ` ${value} ` : value,
  ]));
  const camelInput = Object.fromEntries(Object.entries(snakeInput).map(([key, value]) => [
    key.replace(/_([a-z])/g, (_match, letter) => letter.toUpperCase()), value,
  ]));
  for (const renderConfig of [snakeInput, camelInput]) {
    const payload = buildRetainPdfJobPayload(normalizeRetainPdfDesktopConfig({
      ...configuredDesktop, renderConfig,
    }), 'upload');
    assert.deepEqual(payload.render, expected);
  }
  const integers = normalizeRetainPdfDesktopConfig({
    ...configuredDesktop, renderConfig: { pdfCompressDpi: '150.8', rprFontWeight: '400.8' },
  }).render;
  assert.equal(integers.pdf_compress_dpi, 150);
  assert.equal(integers.rpr_font_weight, 400);
});

test('render optional fields omit empty, invalid or incorrectly typed values', () => {
  const stringFields = ['typst_font_family', 'font_unify_mode', 'source_cleanup_strategy', 'toc_mode', 'translated_pdf_name'];
  const positiveFields = ['body_font_size_factor', 'body_leading_factor'];
  const nonNegativeFields = ['inner_bbox_shrink_x', 'inner_bbox_shrink_y', 'inner_bbox_dense_shrink_x', 'inner_bbox_dense_shrink_y'];
  const allFields = [...stringFields, ...positiveFields, ...nonNegativeFields, 'pdf_compress_dpi', 'rpr_font_weight', 'symbol_replace'];
  for (const value of [undefined, null, '', '   ']) {
    const renderConfig = Object.fromEntries(allFields.map((key) => [key, value]));
    assert.deepEqual(normalizeRetainPdfDesktopConfig({ ...configuredDesktop, renderConfig }).render, {
      engine: 'typst', render_mode: 'auto', compile_workers: 0,
    });
  }
  for (const key of stringFields) {
    for (const value of [42, true, [], {}]) {
      assert.equal(key in normalizeRetainPdfDesktopConfig({ ...configuredDesktop, renderConfig: { [key]: value } }).render, false);
    }
  }
  for (const key of [...positiveFields, ...nonNegativeFields, 'pdf_compress_dpi', 'rpr_font_weight']) {
    for (const value of [-1, '-1', NaN, Infinity, -Infinity, 'Infinity', 'bad', true, false, [], {}]) {
      assert.equal(key in normalizeRetainPdfDesktopConfig({ ...configuredDesktop, renderConfig: { [key]: value } }).render, false, `${key}: ${String(value)}`);
    }
  }
  for (const key of positiveFields) {
    for (const value of [0, '0']) {
      assert.equal(key in normalizeRetainPdfDesktopConfig({ ...configuredDesktop, renderConfig: { [key]: value } }).render, false);
    }
  }
  for (const key of [...nonNegativeFields, 'pdf_compress_dpi']) {
    assert.equal(normalizeRetainPdfDesktopConfig({ ...configuredDesktop, renderConfig: { [key]: '0' } }).render[key], 0);
  }
  for (const value of ['false', 'true', 0, 1, [], {}]) {
    assert.equal('symbol_replace' in normalizeRetainPdfDesktopConfig({ ...configuredDesktop, renderConfig: { symbolReplace: value } }).render, false);
  }
  for (const value of [false, true]) {
    assert.equal(normalizeRetainPdfDesktopConfig({ ...configuredDesktop, renderConfig: { symbolReplace: value } }).render.symbol_replace, value);
  }
  for (const value of [0, '0', 200, 350, 500, 600, 700, 65535, '65535', 65536, '65536', Number.MAX_SAFE_INTEGER]) {
    assert.equal('rpr_font_weight' in normalizeRetainPdfDesktopConfig({ ...configuredDesktop, renderConfig: { rprFontWeight: value } }).render, false);
  }
  assert.equal(normalizeRetainPdfDesktopConfig({ ...configuredDesktop, renderConfig: { rprFontWeight: 300 } }).render.rpr_font_weight, 300);
  assert.equal(normalizeRetainPdfDesktopConfig({ ...configuredDesktop, renderConfig: { rprFontWeight: '400' } }).render.rpr_font_weight, 400);
  assert.equal('pdf_compress_dpi' in normalizeRetainPdfDesktopConfig({ ...configuredDesktop, renderConfig: { pdfCompressDpi: 1e30 } }).render, false);
});

test('legacy timeout splits at 300 seconds and explicit timeout fields independently take precedence', () => {
  const cases = [
    { developer: {}, translation: undefined, runtime: 7200 },
    { developer: { timeoutSeconds: 60 }, translation: 60, runtime: 7200 },
    { developer: { timeoutSeconds: '300' }, translation: 300, runtime: 7200 },
    { developer: { timeoutSeconds: 301 }, translation: undefined, runtime: 301 },
    { developer: { timeoutSeconds: '3600' }, translation: undefined, runtime: 3600 },
    { developer: { timeoutSeconds: 3600, translationTimeoutSeconds: 90 }, translation: 90, runtime: 3600 },
    { developer: { timeoutSeconds: 60, processTimeoutSeconds: 8000 }, translation: 60, runtime: 8000 },
    { developer: { timeoutSeconds: 3600, processTimeoutSeconds: 8000 }, translation: undefined, runtime: 8000 },
    { developer: { timeoutSeconds: 60, translationTimeoutSeconds: 90 }, translation: 90, runtime: 7200 },
    { developer: { timeoutSeconds: 3600, translationTimeoutSeconds: 90, processTimeoutSeconds: 8000 }, translation: 90, runtime: 8000 },
    { developer: { timeoutSeconds: 3600, processTimeoutSeconds: 0 }, translation: undefined, runtime: 7200 },
  ];
  for (const { developer, translation, runtime } of cases) {
    for (const source of [{ developerConfig: developer }, { translationOptions: developer }]) {
      const payload = buildRetainPdfJobPayload(normalizeRetainPdfDesktopConfig({ ...configuredDesktop, ...source }), 'upload');
      assert.equal(payload.translation.timeout_seconds, translation, JSON.stringify(source));
      assert.equal(payload.runtime.timeout_seconds, runtime, JSON.stringify(source));
    }
  }
});

test('RetainPDF desktop launch preserves a visible GUI window', async () => {
  const stopped = { running: false, apiBase: '', executablePath: 'C:/mock/RetainPDF.exe', degraded: false, status: '', capabilities: null };
  const running = { ...stopped, running: true, apiBase: 'http://127.0.0.1:41000' };
  const launches = [];
  const result = await ensureRetainPdfRunning({
    detectFn: async () => stopped,
    waitFn: async () => running,
    spawnFn: (executable, args, options) => {
      launches.push({ executable, args, options });
      return /** @type {any} */ ({ on() {}, unref() {} });
    },
  });
  assert.equal(result.running, true);
  assert.deepEqual(launches, [{
    executable: stopped.executablePath, args: [],
    options: { detached: true, stdio: 'ignore', windowsHide: false },
  }]);
});

test('RetainPDF stage endpoints preserve idempotency headers and strict retry payloads', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    requests.push({ url: String(url), init });
    if (String(url).endsWith('/stage-actions')) {
      return new Response(JSON.stringify({ code: 0, data: { actions: [{ stage: 'render', create_new_job: false }] } }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    }
    if (String(url).endsWith('/retry-stage')) {
      return new Response(JSON.stringify({ code: 0, data: { job_id: 'derived-job' } }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ code: 0, data: { job_id: 'created-job' } }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  });

  const created = await createRetainPdfJob(
    'http://127.0.0.1:41000',
    { workflow: 'book' },
    { idempotencyKey: 'stable-create-key' },
  );
  const actions = await getRetainPdfStageActions('http://127.0.0.1:41000', 'job-1');
  const retried = await retryRetainPdfStage(
    'http://127.0.0.1:41000',
    'job-1',
    {
      stage: 'render',
      mode: 'from_stage',
      create_new_job: false,
      force_full_reprocess: false,
      overrides: { translation: { options: { allow_partial_export: true } } },
    },
    { idempotencyKey: 'stable-retry-key' },
  );

  assert.equal(created.job_id, 'created-job');
  assert.deepEqual(actions.actions, [{ stage: 'render', create_new_job: false }]);
  assert.equal(retried.job_id, 'derived-job');
  const createRequest = requests.find((item) => item.url.endsWith('/api/v1/jobs'));
  const retryRequest = requests.find((item) => item.url.endsWith('/retry-stage'));
  assert.equal(createRequest.init.headers['Idempotency-Key'], 'stable-create-key');
  assert.equal(retryRequest.init.headers['Idempotency-Key'], 'stable-retry-key');
  assert.deepEqual(JSON.parse(retryRequest.init.body), {
    stage: 'render',
    mode: 'from_stage',
    create_new_job: false,
    force_full_reprocess: false,
    bypass_cache: false,
    overrides: { translation: { options: { allow_partial_export: true } } },
  });
});

test('RetainPDF stage action 404 remains an inspectable request error for IPC fallback', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({
    error: { code: 'not_found' },
  }), { status: 404, headers: { 'Content-Type': 'application/json' } }));
  await assert.rejects(
    getRetainPdfStageActions('http://127.0.0.1:41000', 'missing-job'),
    (error) => {
      const detail = /** @type {any} */ (error);
      return detail.status === 404 && detail.errorCode === 'not_found';
    },
  );
});

test('RetainPDF side-by-side download streams atomically and removes partial output on failure', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paperquay-retainpdf-side-by-side-'));
  const destination = path.join(root, 'nested', 'comparison.pdf');
  const bytes = Buffer.from(`%PDF-1.4\n${'side-by-side '.repeat(120)}\n%%EOF\n`);
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  t.mock.method(globalThis, 'fetch', async () => new Response(bytes, {
    status: 200,
    headers: { 'Content-Type': 'application/pdf' },
  }));
  assert.equal(
    await downloadRetainPdfSideBySide('http://127.0.0.1:41000', 'job with spaces', destination),
    destination,
  );
  assert.deepEqual(await fs.readFile(destination), bytes);
  assert.deepEqual(
    (await fs.readdir(path.dirname(destination))).filter((name) => name.endsWith('.part')),
    [],
  );

  await assert.rejects(
    downloadRetainPdfSideBySide('http://127.0.0.1:41000', 'job/with unsafe chars', destination),
    /job_id/,
  );

  t.mock.method(globalThis, 'fetch', async () => new Response(Buffer.from('tiny'), {
    status: 200,
    headers: { 'Content-Type': 'application/pdf' },
  }));
  await assert.rejects(downloadRetainPdfSideBySide('http://127.0.0.1:41000', 'job-2', destination), /PDF/);
  assert.deepEqual(
    (await fs.readdir(path.dirname(destination))).filter((name) => name.endsWith('.part')),
    [],
  );
});

test('S5: safeJobFileToken and resolveRetainPdfDownloadPath confine traversal job_id inside downloadDir and reject unsafe external job IDs', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paperquay-retainpdf-s5-jobid-'));
  const dataDir = path.join(root, 'data');
  const downloadDir = path.join(dataDir, '.retainpdf-downloads');
  await fs.mkdir(dataDir, { recursive: true });
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const traversalJobId = '../../evil';
  const expectedToken = crypto.createHash('sha256').update(traversalJobId).digest('hex').slice(0, 24);
  assert.equal(safeJobFileToken(traversalJobId), expectedToken);
  assert.match(expectedToken, /^[0-9a-f]{24}$/);

  for (const maliciousId of ['../../evil', '..\\..\\evil', 'nested/../../evil', '../outside']) {
    const token = safeJobFileToken(maliciousId);
    const pdfPath = resolveRetainPdfDownloadPath(downloadDir, maliciousId);
    const sideBySidePath = resolveRetainPdfDownloadPath(downloadDir, maliciousId, 'side-by-side');

    assert.equal(path.dirname(pdfPath), path.resolve(downloadDir));
    assert.equal(path.basename(pdfPath), `retainpdf-${token}.pdf`);
    assert.equal(path.dirname(sideBySidePath), path.resolve(downloadDir));
    assert.equal(path.basename(sideBySidePath), `retainpdf-${token}-side-by-side.pdf`);
    assert.equal(path.relative(path.resolve(downloadDir), pdfPath).startsWith('..'), false);
    assert.equal(isValidRetainPdfJobId(maliciousId), false);
    assert.throws(() => assertValidRetainPdfJobId(maliciousId), /job_id/);
  }

  for (const invalidId of ['', '   ', '.', '..', 'job/1', 'job\\1', 'job\n1', 'job\x00id', 'a'.repeat(257)]) {
    assert.equal(isValidRetainPdfJobId(invalidId), false, `expected invalid: ${JSON.stringify(invalidId)}`);
    await assert.rejects(getRetainPdfJob('http://127.0.0.1:41000', invalidId), /job_id/);
    await assert.rejects(cancelRetainPdfJob('http://127.0.0.1:41000', invalidId), /job_id/);
    await assert.rejects(getRetainPdfStageActions('http://127.0.0.1:41000', invalidId), /job_id/);
    await assert.rejects(retryRetainPdfStage('http://127.0.0.1:41000', invalidId, { stage: 'render' }), /job_id/);
    await assert.rejects(
      downloadRetainPdf('http://127.0.0.1:41000', invalidId, path.join(downloadDir, 'out.pdf')),
      /job_id/,
    );
  }

  const sourcePath = path.join(root, 'source.pdf');
  const configPath = path.join(root, 'desktop-config.json');
  const pdfBytes = Buffer.from(`%PDF-1.4\n${'translated-content '.repeat(120)}\n%%EOF\n`, 'utf8');
  await fs.writeFile(sourcePath, pdfBytes);
  await fs.writeFile(configPath, JSON.stringify({
    ocrProvider: 'paddle',
    paddleToken: 'paddle-token',
    modelApiKey: 'model-key',
    model: 'deepseek-flash',
    baseUrl: 'https://api.deepseek.com/v1',
  }));
  const previousConfigFile = process.env.RETAINPDF_DESKTOP_CONFIG_FILE;
  process.env.RETAINPDF_DESKTOP_CONFIG_FILE = configPath;
  t.after(() => {
    if (previousConfigFile === undefined) delete process.env.RETAINPDF_DESKTOP_CONFIG_FILE;
    else process.env.RETAINPDF_DESKTOP_CONFIG_FILE = previousConfigFile;
  });

  const makeStore = (paperId) => {
    const paper = {
      id: paperId,
      title: 'Traversal Guard Paper',
      authors: [{ name: 'Author' }],
      year: '2026',
      attachments: [{
        id: 'a1',
        kind: 'pdf',
        storedPath: sourcePath,
        fileName: 'source.pdf',
        mimeType: 'application/pdf',
        missing: false,
      }],
      updatedAt: 1,
    };
    const settings = {
      storageDir: path.join(root, 'storage'),
      translatedPdfDir: path.join(root, 'translated'),
      fileNamingRule: '{author}_{year}_{title}',
    };
    return {
      paper,
      store: {
        getPaper: (id) => (id === paper.id ? paper : null),
        loadSettings: () => settings,
        savePaper: () => {},
        findAttachmentsByStoredPath: () => [],
      },
    };
  };

  // 1) Server returns traversal job_id '../../evil' -> rejected before download, no file escapes downloadDir.
  const fetchedUrls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const urlText = String(url);
    fetchedUrls.push(urlText);
    if (urlText.endsWith('/api/v1/uploads')) {
      return new Response(JSON.stringify({ code: 0, data: { upload_id: 'upload-1' } }));
    }
    if (urlText.endsWith('/api/v1/jobs')) {
      return new Response(JSON.stringify({ code: 0, data: { job_id: traversalJobId, status: 'queued' } }));
    }
    return new Response(pdfBytes, { status: 200, headers: { 'Content-Type': 'application/pdf' } });
  });

  const maliciousEnv = makeStore('p-evil');
  const maliciousIntegration = createRetainPdfIntegration({
    store: maliciousEnv.store,
    appPaths: { dataDir },
    detectFn: async () => ({ running: true, apiBase: 'http://127.0.0.1:41000', executablePath: 'mock.exe', capabilities: {} }),
    ensureFn: async () => ({ running: true, apiBase: 'http://127.0.0.1:41000', executablePath: 'mock.exe', capabilities: {} }),
    polling: { intervalMs: 1, delay: async () => {} },
  });
  await maliciousIntegration.retainpdf_start_translation({ paperId: 'p-evil' });
  let evilRecord = null;
  for (let i = 0; i < 100; i += 1) {
    evilRecord = await maliciousIntegration.retainpdf_get_translation({ paperId: 'p-evil' });
    if (evilRecord?.status === 'failed' || evilRecord?.status === 'attached') break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(evilRecord?.status, 'failed');
  assert.match(evilRecord?.error ?? '', /job_id/);
  assert.equal(fetchedUrls.some((item) => item.includes('/pdf')), false);
  assert.equal(await fs.access(path.join(root, 'evil.pdf')).then(() => true, () => false), false);
  assert.equal(await fs.access(path.join(dataDir, 'evil.pdf')).then(() => true, () => false), false);
  t.mock.restoreAll();

  // 2) Valid job_id downloads strictly inside downloadDir under retainpdf-<24-hex>.pdf (never raw job_id).
  const validJobId = 'job-hashed-target-1';
  const expectedHashedFile = path.join(downloadDir, `retainpdf-${safeJobFileToken(validJobId)}.pdf`);
  const seenFilesDuringAttach = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const urlText = String(url);
    if (urlText.endsWith('/api/v1/uploads')) {
      return new Response(JSON.stringify({ code: 0, data: { upload_id: 'upload-2' } }));
    }
    if (urlText.endsWith('/api/v1/jobs')) {
      return new Response(JSON.stringify({ code: 0, data: { job_id: validJobId, status: 'queued' } }));
    }
    if (urlText.endsWith(`/api/v1/jobs/${encodeURIComponent(validJobId)}`)) {
      return new Response(JSON.stringify({ code: 0, data: { job_id: validJobId, status: 'succeeded' } }));
    }
    if (urlText.endsWith(`/api/v1/jobs/${encodeURIComponent(validJobId)}/pdf`)) {
      return new Response(pdfBytes, { status: 200, headers: { 'Content-Type': 'application/pdf' } });
    }
    return new Response('{}', { status: 404 });
  });
  const validEnv = makeStore('p-valid');
  const originalLoadSettings = validEnv.store.loadSettings;
  validEnv.store.loadSettings = () => {
    seenFilesDuringAttach.push(fs.readdir(downloadDir).catch(() => []));
    return originalLoadSettings();
  };
  const validIntegration = createRetainPdfIntegration({
    store: validEnv.store,
    appPaths: { dataDir },
    detectFn: async () => ({ running: true, apiBase: 'http://127.0.0.1:41000', executablePath: 'mock.exe', capabilities: {} }),
    ensureFn: async () => ({ running: true, apiBase: 'http://127.0.0.1:41000', executablePath: 'mock.exe', capabilities: {} }),
    polling: { intervalMs: 1, delay: async () => {} },
  });
  await validIntegration.retainpdf_start_translation({ paperId: 'p-valid' });
  let validRecord = null;
  for (let i = 0; i < 100; i += 1) {
    validRecord = await validIntegration.retainpdf_get_translation({ paperId: 'p-valid' });
    if (validRecord?.status === 'attached' || validRecord?.status === 'failed') break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(validRecord?.status, 'attached');
  const observedDirEntries = (await Promise.all(seenFilesDuringAttach)).flat();
  const expectedBaseStem = path.basename(expectedHashedFile, '.pdf');
  assert.ok(
    observedDirEntries.some(
      (entry) =>
        entry === path.basename(expectedHashedFile)
        || (entry.startsWith(`${expectedBaseStem}-`) && /^-[0-9a-f]{16}\.pdf$/.test(entry.slice(expectedBaseStem.length))),
    ),
    `expected run-scoped hashed filename for ${expectedBaseStem} in ${JSON.stringify(observedDirEntries)}`,
  );
  assert.equal(observedDirEntries.includes(`retainpdf-${validJobId}.pdf`), false);

  // 3) Tampered persisted state with outside downloadedPath and traversal jobId cannot attach or delete outside files.
  const outsideFile = path.join(root, 'outside-secret.pdf');
  await fs.writeFile(outsideFile, pdfBytes);
  const tamperedDataDir = path.join(root, 'tampered-data');
  await fs.mkdir(tamperedDataDir, { recursive: true });
  await fs.writeFile(
    path.join(tamperedDataDir, '.retainpdf-jobs.json'),
    JSON.stringify({
      version: 1,
      jobs: [{
        paperId: 'p-tampered',
        paperTitle: 'Tampered',
        jobId: traversalJobId,
        status: 'downloading',
        downloadedPath: outsideFile,
        stage: '',
        stageDetail: '',
        progress: null,
        error: '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        attachmentId: '',
        pageCountMismatch: null,
        cancelRequested: false,
        attachAttempts: 0,
      }],
    }),
  );
  const tamperedEnv = makeStore('p-tampered');
  const tamperedIntegration = createRetainPdfIntegration({
    store: tamperedEnv.store,
    appPaths: { dataDir: tamperedDataDir },
    detectFn: async () => ({ running: true, apiBase: 'http://127.0.0.1:41000', executablePath: 'mock.exe', capabilities: {} }),
    ensureFn: async () => ({ running: true, apiBase: 'http://127.0.0.1:41000', executablePath: 'mock.exe', capabilities: {} }),
    polling: { intervalMs: 1, delay: async () => {} },
  });
  let tamperedRecord = null;
  for (let i = 0; i < 100; i += 1) {
    tamperedRecord = await tamperedIntegration.retainpdf_get_translation({ paperId: 'p-tampered' });
    if (tamperedRecord?.status === 'failed' || tamperedRecord?.status === 'attached') break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(tamperedRecord?.status, 'failed');
  assert.deepEqual(await fs.readFile(outsideFile), pdfBytes);
});

test('S5: downloadRetainPdfEndpoint uses unique .part temp files, aborts on oversized stream, and cleans up .part files', async (t) => {
  assert.equal(RETAINPDF_MAX_DOWNLOAD_BYTES, 512 * 1024 * 1024);
  assert.equal(RETAINPDF_MAX_JSON_BYTES, 4 * 1024 * 1024);

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paperquay-retainpdf-s5-download-limit-'));
  const targetDir = path.join(root, 'downloads');
  const destination = path.join(targetDir, 'bounded.pdf');
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  // 1) Chunked stream without Content-Length exceeding maxBytes aborts immediately and cleans up unique .part file.
  let chunksProduced = 0;
  let streamCanceled = false;
  const seenTempFiles = [];
  const oversizedStream = new ReadableStream({
    async pull(controller) {
      const entries = await fs.readdir(targetDir).catch(() => []);
      for (const entry of entries) {
        if (entry.endsWith('.part')) seenTempFiles.push(entry);
      }
      if (chunksProduced >= 10) {
        controller.close();
        return;
      }
      chunksProduced += 1;
      controller.enqueue(new Uint8Array(1024).fill(65));
    },
    cancel() {
      streamCanceled = true;
    },
  });

  t.mock.method(globalThis, 'fetch', async () => new Response(oversizedStream, {
    status: 200,
    headers: { 'Content-Type': 'application/pdf' },
  }));

  await assert.rejects(
    downloadRetainPdf('http://127.0.0.1:41000', 'job-oversized', destination, { maxBytes: 2048 }),
    (error) => {
      const detail = /** @type {any} */ (error);
      return detail.code === 'HTTP_RESPONSE_TOO_LARGE' && /2048 byte limit/.test(String(detail.message));
    },
  );
  assert.equal(streamCanceled, true);
  assert.equal(chunksProduced < 10, true, `expected early abort, produced ${chunksProduced} chunks`);
  assert.equal(
    seenTempFiles.some((name) => new RegExp(`^bounded\\.pdf\\.${process.pid}\\.[0-9a-f-]{36}\\.part$`, 'i').test(name)),
    true,
    `expected unique pid+uuid .part file, saw: ${JSON.stringify(seenTempFiles)}`,
  );
  assert.equal(seenTempFiles.includes('bounded.pdf.part'), false);
  assert.deepEqual(await fs.readdir(targetDir), []);

  // 2) Declared Content-Length exceeding maxBytes rejects upfront without creating any files.
  let declaredCanceled = false;
  const declaredStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(16));
    },
    cancel() {
      declaredCanceled = true;
    },
  });
  t.mock.method(globalThis, 'fetch', async () => new Response(declaredStream, {
    status: 200,
    headers: { 'Content-Type': 'application/pdf', 'Content-Length': '99999999' },
  }));
  await assert.rejects(
    downloadRetainPdf('http://127.0.0.1:41000', 'job-oversized-header', destination, { maxBytes: 2048 }),
    (error) => /** @type {any} */ (error).code === 'HTTP_RESPONSE_TOO_LARGE',
  );
  assert.equal(declaredCanceled, true);
  assert.deepEqual(await fs.readdir(targetDir), []);
});

test('S5: requestJson enforces bounded response size on chunked streams and declared Content-Length', async (t) => {
  // 1) Streamed JSON without Content-Length exceeding maxResponseBytes aborts early without buffering full stream.
  let chunksProduced = 0;
  let streamCanceled = false;
  const hugeJsonStream = new ReadableStream({
    pull(controller) {
      if (chunksProduced >= 20) {
        controller.close();
        return;
      }
      chunksProduced += 1;
      controller.enqueue(new Uint8Array(512).fill(120));
    },
    cancel() {
      streamCanceled = true;
    },
  });
  let receivedInit = null;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    receivedInit = init;
    return new Response(hugeJsonStream, {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });

  await assert.rejects(
    requestJson('http://127.0.0.1:41000/api/v1/jobs', { maxResponseBytes: 1024 }),
    (error) => {
      const detail = /** @type {any} */ (error);
      return detail.code === 'HTTP_RESPONSE_TOO_LARGE' && /1024 byte limit/.test(String(detail.message));
    },
  );
  assert.equal(streamCanceled, true);
  assert.equal(chunksProduced < 20, true, `expected early stream abort, produced ${chunksProduced} chunks`);
  assert.equal('maxResponseBytes' in (receivedInit ?? {}), false);

  // 2) Declared Content-Length exceeding maxResponseBytes rejects immediately and cancels body.
  let headerCanceled = false;
  const declaredJsonStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(32));
    },
    cancel() {
      headerCanceled = true;
    },
  });
  t.mock.method(globalThis, 'fetch', async () => new Response(declaredJsonStream, {
    status: 200,
    headers: { 'Content-Type': 'application/json', 'Content-Length': '10485760' },
  }));
  await assert.rejects(
    requestJson('http://127.0.0.1:41000/api/v1/jobs', { maxResponseBytes: 1024 }),
    (error) => /** @type {any} */ (error).code === 'HTTP_RESPONSE_TOO_LARGE',
  );
  assert.equal(headerCanceled, true);

  // 3) Valid JSON within maxResponseBytes still succeeds cleanly.
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ code: 0, data: { ok: true } }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  }));
  assert.deepEqual(
    await requestJson('http://127.0.0.1:41000/api/v1/jobs', { maxResponseBytes: 1024 }),
    { ok: true },
  );
});

test('U1: /capabilities uses 8s timeout, caches per apiBase for 30s, and distinguishes timeout from 404 simple service', async (t) => {
  clearCapabilitiesCache();
  t.after(() => clearCapabilitiesCache());
  assert.equal(RETAINPDF_HEALTH_TIMEOUT_MS, 1500);
  assert.equal(RETAINPDF_CAPABILITIES_TIMEOUT_MS, 8000);

  // 1) Slow cold-start /capabilities (>1.5s) still succeeds and populates 30s cache.
  let healthCalls = 0;
  let capabilitiesCalls = 0;
  t.mock.method(globalThis, 'fetch', async (url) => {
    const urlText = String(url);
    if (urlText.endsWith('/health')) {
      healthCalls += 1;
      return new Response(JSON.stringify({ code: 0, data: { status: 'up' } }));
    }
    capabilitiesCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 1650));
    return new Response(JSON.stringify({ code: 0, data: referenceCapabilities }));
  });

  const first = await probeRetainPdf('http://127.0.0.1:41001');
  assert.equal(first.reachable, true);
  assert.equal(first.isFullApi, true);
  assert.equal(first.capabilitiesTimedOut, false);
  assert.equal(first.simpleService, false);
  assert.deepEqual(first.capabilities, referenceCapabilities);
  assert.equal(healthCalls, 1);
  assert.equal(capabilitiesCalls, 1);

  // 2) Second probe within TTL reuses cached /capabilities without re-fetching it.
  const cached = await probeRetainPdf('http://127.0.0.1:41001');
  assert.equal(cached.isFullApi, true);
  assert.deepEqual(cached.capabilities, referenceCapabilities);
  assert.equal(healthCalls, 2);
  assert.equal(capabilitiesCalls, 1);

  // 3) bypassCache forces a fresh /capabilities fetch.
  const refreshed = await probeRetainPdf('http://127.0.0.1:41001', { bypassCache: true });
  assert.equal(refreshed.isFullApi, true);
  assert.equal(capabilitiesCalls, 2);

  // 4) Cold-start timeout on /capabilities sets capabilitiesTimedOut (not simpleService) and prevents duplicate spawn.
  t.mock.restoreAll();
  clearCapabilitiesCache();
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (String(url).endsWith('/health')) {
      return new Response(JSON.stringify({ code: 0, data: { status: 'up' } }));
    }
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(new DOMException('The operation was aborted', 'AbortError'));
      });
    });
  });

  const timedOut = await probeRetainPdf('http://127.0.0.1:41002', { capabilitiesTimeoutMs: 30 });
  assert.equal(timedOut.reachable, true);
  assert.equal(timedOut.isFullApi, false);
  assert.equal(timedOut.simpleService, false);
  assert.equal(timedOut.capabilitiesTimedOut, true);

  let spawns = 0;
  let waited = 0;
  const recovered = await ensureRetainPdfRunning({
    detectFn: async () => ({
      ...timedOut,
      running: false,
      apiBase: 'http://127.0.0.1:41002',
      executablePath: 'C:/mock/RetainPDF.exe',
    }),
    waitFn: async () => {
      waited += 1;
      return { running: true, apiBase: 'http://127.0.0.1:41002', isFullApi: true, capabilities: referenceCapabilities };
    },
    spawnFn: () => {
      spawns += 1;
      throw new Error('must not spawn when /capabilities merely timed out');
    },
  });
  assert.equal(recovered.running, true);
  assert.equal(waited, 1);
  assert.equal(spawns, 0);
});

test('U3 & U4: batch_size defaults to 1 and empty/official paddleApiUrl emits empty string while custom URLs survive', () => {
  const defaultConfig = normalizeRetainPdfDesktopConfig(configuredDesktop);
  assert.equal(defaultConfig.translation.batch_size, 1);
  assert.equal(defaultConfig.ocr.paddle_api_url, '');

  for (const invalidBatch of [0, -3, 'invalid', null, undefined]) {
    const cfg = normalizeRetainPdfDesktopConfig({
      ...configuredDesktop,
      translationOptions: { batchSize: invalidBatch },
    });
    assert.equal(cfg.translation.batch_size, 1);
  }
  assert.equal(
    normalizeRetainPdfDesktopConfig({ ...configuredDesktop, translationOptions: { batchSize: 6 } }).translation.batch_size,
    6,
  );

  for (const officialUrl of [
    '',
    '   ',
    'https://paddleocr.aistudio-app.com',
    'https://paddleocr.aistudio-app.com/',
    'HTTPS://PADDLEOCR.AISTUDIO-APP.COM///',
  ]) {
    const cfg = normalizeRetainPdfDesktopConfig({
      ...configuredDesktop,
      ocrOptions: { paddle: { paddleApiUrl: officialUrl } },
    });
    assert.equal(cfg.ocr.paddle_api_url, '', `expected empty for ${JSON.stringify(officialUrl)}`);
  }

  for (const customUrl of ['https://paddle.internal.local/v1', 'http://127.0.0.1:8080/ocr']) {
    const cfg = normalizeRetainPdfDesktopConfig({
      ...configuredDesktop,
      ocrOptions: { paddle: { paddleApiUrl: customUrl } },
    });
    assert.equal(cfg.ocr.paddle_api_url, customUrl);
  }
});

test('U5: dual-schema precedence, strict reasoning_effort/rpr_font_weight allowlists, and retired option normalization', () => {
  // Top-level translationOptions beats legacy developerConfig for camelCase task params;
  // developerConfig.translationOptions beats translationOptions.options and legacy keys for snake_case engine options.
  const dual = normalizeRetainPdfDesktopConfig({
    ...configuredDesktop,
    translationOptions: {
      batchSize: 1,
      workers: 0,
      translationMode: 'precise',
      reasoningEffort: ' MEDIUM ',
      model: 'gpt-5-mini',
      options: { engine: 'classic', toc_context: 'rules', custom_opt: true },
    },
    developerConfig: {
      batchSize: 8,
      workers: 16,
      translationMode: 'fast',
      reasoningEffort: 'ultra',
      model: 'stale-model',
      translationOptions: { engine: 'agent', toc_context: 'rules', read_first: false },
      options: { legacy_flag: 'keep', engine: 'legacy' },
    },
  });
  assert.equal(dual.translation.batch_size, 1);
  assert.equal(dual.translation.workers, 0);
  assert.equal(dual.translation.mode, 'sci');
  assert.equal(dual.translation.reasoning_effort, 'medium');
  assert.equal(dual.translation.model, 'gpt-5-mini');
  assert.deepEqual(dual.translation.options, {
    legacy_flag: 'keep',
    custom_opt: true,
    engine: 'agent',
    toc_context: 'off',
    read_first: false,
  });

  // reasoning_effort allowlist: only disabled, none, low, medium, high
  for (const allowed of ['disabled', 'none', 'low', 'medium', 'high', '  HIGH  ']) {
    const cfg = normalizeRetainPdfDesktopConfig({
      ...configuredDesktop,
      translationOptions: { reasoningEffort: allowed },
    });
    assert.equal(cfg.translation.reasoning_effort, allowed.trim().toLowerCase());
  }
  for (const disallowed of ['', '   ', 'auto', 'AUTO', 'off', 'minimal', 'ultra']) {
    const cfg = normalizeRetainPdfDesktopConfig({
      ...configuredDesktop,
      translationOptions: { reasoningEffort: disallowed },
    });
    assert.equal('reasoning_effort' in cfg.translation, false, `expected omitted for ${JSON.stringify(disallowed)}`);
  }

  // Retired translationMode: 'precise' -> 'sci'
  assert.equal(
    normalizeRetainPdfDesktopConfig({ ...configuredDesktop, translationOptions: { translationMode: 'PRECISE' } }).translation.mode,
    'sci',
  );
  // Retired toc_context: 'rules' -> 'off' from top-level options too
  assert.equal(
    normalizeRetainPdfDesktopConfig({
      ...configuredDesktop,
      translationOptions: { options: { toc_context: 'RULES' } },
    }).translation.options.toc_context,
    'off',
  );
});

test('U6: retryRetainPdfStage forwards current_settings mode and bypass_cache boolean', async (t) => {
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    sent.push(JSON.parse(String(init?.body ?? '{}')));
    return new Response(JSON.stringify({ code: 0, data: { job_id: 'job-next' } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });

  await retryRetainPdfStage('http://127.0.0.1:41000', 'job-1', {
    stage: 'ocr',
    mode: 'current_settings',
    create_new_job: true,
    force_full_reprocess: true,
    bypass_cache: true,
    overrides: { ocr: { provider: 'paddle' } },
  });
  await retryRetainPdfStage('http://127.0.0.1:41000', 'job-1', {
    stage: 'render',
    mode: 'unknown_mode',
  });

  assert.deepEqual(sent, [
    {
      stage: 'ocr',
      mode: 'current_settings',
      create_new_job: true,
      force_full_reprocess: true,
      bypass_cache: true,
      overrides: { ocr: { provider: 'paddle' } },
    },
    {
      stage: 'render',
      mode: 'from_stage',
      create_new_job: false,
      force_full_reprocess: false,
      bypass_cache: false,
      overrides: {},
    },
  ]);
});

test('U7: default runtime.timeout_seconds uses 1800 on credential-ref servers and 7200 on legacy servers while preserving explicit overrides', () => {
  const modernDefault = normalizeRetainPdfDesktopConfig(configuredDesktop, { capabilities: referenceCapabilities });
  assert.equal(modernDefault.runtime.timeout_seconds, 1800);

  const legacyDefault = normalizeRetainPdfDesktopConfig(configuredDesktop, { capabilities: {} });
  assert.equal(legacyDefault.runtime.timeout_seconds, 7200);

  const explicitModern = normalizeRetainPdfDesktopConfig(
    { ...configuredDesktop, translationOptions: { processTimeoutSeconds: 5400 } },
    { capabilities: referenceCapabilities },
  );
  assert.equal(explicitModern.runtime.timeout_seconds, 5400);

  const legacyTimeoutExplicit = normalizeRetainPdfDesktopConfig(
    { ...configuredDesktop, translationOptions: { timeoutSeconds: 3600 } },
    { capabilities: referenceCapabilities },
  );
  assert.equal(legacyTimeoutExplicit.runtime.timeout_seconds, 3600);
});

test('U8: detectRetainPdf reads runtime-ports metadata and syntheticDesktopConfigFromCapabilities maps defaults', async (t) => {
  clearCapabilitiesCache();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paperquay-retainpdf-u8-ports-'));
  const portsFile = path.join(root, 'runtime-ports.json');
  const previousPortsFile = process.env.RETAINPDF_RUNTIME_PORTS_FILE;
  await fs.writeFile(portsFile, JSON.stringify({
    api_base: 'http://127.0.0.1:41088',
    api_port: 41088,
    app_version: '5.2.0',
    mcp_compatible: true,
  }));
  process.env.RETAINPDF_RUNTIME_PORTS_FILE = portsFile;
  t.after(async () => {
    clearCapabilitiesCache();
    if (previousPortsFile === undefined) delete process.env.RETAINPDF_RUNTIME_PORTS_FILE;
    else process.env.RETAINPDF_RUNTIME_PORTS_FILE = previousPortsFile;
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const caps = {
    ...referenceCapabilities,
    defaults: {
      ocr_provider: 'mineru',
      translation_model: 'gpt-4.1-mini',
      translation_base_url: 'https://api.openai.com/v1',
      render_engine: 'rpr_fit',
    },
    render_engines: { rpr_fit: { available: true } },
  };
  t.mock.method(globalThis, 'fetch', async (url) => {
    const urlText = String(url);
    if (!urlText.startsWith('http://127.0.0.1:41088')) {
      throw new TypeError('not running');
    }
    if (urlText.endsWith('/health')) {
      return new Response(JSON.stringify({ code: 0, data: { status: 'up' } }));
    }
    return new Response(JSON.stringify({ code: 0, data: caps }));
  });

  const detected = await detectRetainPdf({ bypassCache: true });
  assert.equal(detected.running, true);
  assert.equal(detected.apiBase, 'http://127.0.0.1:41088');
  assert.equal(detected.appVersion, '5.2.0');
  assert.equal(detected.mcpCompatible, true);

  assert.equal(syntheticDesktopConfigFromCapabilities({}), null);
  const synthetic = syntheticDesktopConfigFromCapabilities(caps);
  assert.deepEqual(synthetic, {
    ocrProvider: 'mineru',
    model: 'gpt-4.1-mini',
    baseUrl: 'https://api.openai.com/v1',
    renderConfig: { engine: 'rpr_fit' },
  });
  const normalized = normalizeRetainPdfDesktopConfig(synthetic, { capabilities: caps });
  assert.equal(normalized.ready, true);
  assert.equal(normalized.provider, 'mineru');
  assert.equal(normalized.ocr.credential_ref, 'env:RETAIN_MINERU_API_TOKEN');
  assert.equal(normalized.translation.credential_ref, 'env:RETAIN_TRANSLATION_API_KEY');
  assert.equal(normalized.translation.model, 'gpt-4.1-mini');
  assert.equal(normalized.translation.base_url, 'https://api.openai.com/v1');
  assert.equal(normalized.render.engine, 'rpr_fit');
  assert.equal(normalized.runtime.timeout_seconds, 1800);
});

test('PQ-1: discovers RetainPDF Lite userData/executable and stays compatible with Classic', async (t) => {
  clearCapabilitiesCache();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paperquay-retainpdf-lite-'));
  const appData = path.join(root, 'AppData');
  const localAppData = path.join(root, 'LocalAppData');
  const liteDir = path.join(appData, 'retain-pdf-lite-desktop');
  const classicDir = path.join(appData, 'retain-pdf-desktop');
  const liteExe = path.join(localAppData, 'Programs', 'RetainPDF Lite', 'RetainPDF Lite.exe');
  await fs.mkdir(liteDir, { recursive: true });
  await fs.mkdir(classicDir, { recursive: true });
  await fs.mkdir(path.dirname(liteExe), { recursive: true });
  await fs.writeFile(liteExe, 'stub');
  await fs.writeFile(path.join(liteDir, 'runtime-ports.json'), JSON.stringify({
    api_base: 'http://127.0.0.1:41123',
    app_version: '1.0.0',
    mcp_compatible: true,
    edition: 'lite',
  }));
  await fs.writeFile(path.join(classicDir, 'runtime-ports.json'), JSON.stringify({
    api_base: 'http://127.0.0.1:41124',
    app_version: '5.2.0',
    mcp_compatible: true,
  }));

  const savedEnv = {
    APPDATA: process.env.APPDATA,
    LOCALAPPDATA: process.env.LOCALAPPDATA,
    RETAINPDF_API_BASE: process.env.RETAINPDF_API_BASE,
    RETAINPDF_RUNTIME_PORTS_FILE: process.env.RETAINPDF_RUNTIME_PORTS_FILE,
    RETAINPDF_USER_DATA_DIR: process.env.RETAINPDF_USER_DATA_DIR,
    RETAINPDF_EXE: process.env.RETAINPDF_EXE,
  };
  process.env.APPDATA = appData;
  process.env.LOCALAPPDATA = localAppData;
  delete process.env.RETAINPDF_API_BASE;
  delete process.env.RETAINPDF_RUNTIME_PORTS_FILE;
  delete process.env.RETAINPDF_USER_DATA_DIR;
  delete process.env.RETAINPDF_EXE;
  t.after(async () => {
    clearCapabilitiesCache();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  t.mock.method(globalThis, 'fetch', async (url) => {
    const urlText = String(url);
    if (!urlText.startsWith('http://127.0.0.1:41123')) throw new TypeError('offline');
    if (urlText.endsWith('/health')) return new Response(JSON.stringify({ code: 0, data: { status: 'up' } }));
    return new Response(JSON.stringify({ code: 0, data: { ...referenceCapabilities, edition: 'lite' } }));
  });
  const liteDetected = await detectRetainPdf({ bypassCache: true });
  assert.equal(liteDetected.running, true);
  assert.equal(liteDetected.apiBase, 'http://127.0.0.1:41123');
  assert.equal(liteDetected.appVersion, '1.0.0');
  assert.equal(liteDetected.executablePath, liteExe);

  // If Lite is not running, falls back seamlessly to Classic.
  t.mock.restoreAll();
  t.mock.method(globalThis, 'fetch', async (url) => {
    const urlText = String(url);
    if (!urlText.startsWith('http://127.0.0.1:41124')) throw new TypeError('offline');
    if (urlText.endsWith('/health')) return new Response(JSON.stringify({ code: 0, data: { status: 'up' } }));
    return new Response(JSON.stringify({ code: 0, data: referenceCapabilities }));
  });
  const classicDetected = await detectRetainPdf({ bypassCache: true });
  assert.equal(classicDetected.running, true);
  assert.equal(classicDetected.apiBase, 'http://127.0.0.1:41124');
  assert.equal(classicDetected.appVersion, '5.2.0');
});

test('PQ-1: probeRetainPdf rejects non-object capabilities, download validates PDF magic & preserves existing file, and body timeout aborts stalled stream', async (t) => {
  clearCapabilitiesCache();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paperquay-retainpdf-hardening-'));
  t.after(async () => {
    clearCapabilitiesCache();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  // 1) Invalid capabilities JSON shape must not mark isFullApi = true.
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (String(url).endsWith('/health')) return new Response(JSON.stringify({ code: 0, data: { status: 'up' } }));
    return new Response('not-json', { status: 200 });
  });
  const invalidProbe = await probeRetainPdf('http://127.0.0.1:41200', { bypassCache: true });
  assert.equal(invalidProbe.reachable, true);
  assert.equal(invalidProbe.isFullApi, false);
  assert.match(invalidProbe.capabilitiesError, /invalid JSON/i);
  t.mock.restoreAll();

  // 2) Corrupt/non-PDF download rejects and preserves existing valid destination PDF untouched.
  const destPath = path.join(root, 'existing.pdf');
  const originalContent = `%PDF-1.4\n${'existing-valid '.repeat(120)}\n%%EOF\n`;
  await fs.writeFile(destPath, originalContent, 'utf8');
  t.mock.method(globalThis, 'fetch', async () => new Response('<html>error page</html>'.repeat(80), { status: 200 }));
  await assert.rejects(
    downloadRetainPdf('http://127.0.0.1:41200', 'job-bad-pdf', destPath),
    /不完整|格式无效/,
  );
  assert.equal(await fs.readFile(destPath, 'utf8'), originalContent);
  const leftoverParts = (await fs.readdir(root)).filter((f) => f.endsWith('.part') || f.endsWith('.bak'));
  assert.deepEqual(leftoverParts, []);
  t.mock.restoreAll();

  // 3) Stalled response body triggers RETAINPDF_TIMEOUT and cleans up .part while preserving existing file.
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from('%PDF-1.4\n'));
        init?.signal?.addEventListener('abort', () => {
          controller.error(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        });
      },
    });
    return new Response(stream, { status: 200 });
  });
  await assert.rejects(
    downloadRetainPdf('http://127.0.0.1:41200', 'job-stall', destPath, { timeoutMs: 40 }),
    (err) => /** @type {any} */ (err)?.code === 'RETAINPDF_TIMEOUT',
  );
  assert.equal(await fs.readFile(destPath, 'utf8'), originalContent);
  const partsAfterTimeout = (await fs.readdir(root)).filter((f) => f.endsWith('.part') || f.endsWith('.bak'));
  assert.deepEqual(partsAfterTimeout, []);
});
