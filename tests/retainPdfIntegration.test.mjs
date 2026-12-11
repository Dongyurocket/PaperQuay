import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { isolateRetainPdf } from './support/retainPdfIsolation.mjs';

await isolateRetainPdf();

const require = createRequire(import.meta.url);
const {
  buildRetainPdfJobPayload,
  extractRetainPdfProgress,
  normalizeApiBase,
  normalizeRetainPdfDesktopConfig,
  isEncryptedRetainPdfCredential,
  nonNegativeInteger,
  publicRetainPdfConfig,
  detectRetainPdf,
  probeRetainPdf,
  ensureRetainPdfRunning,
  requestJson,
  createRetainPdfJob,
  getRetainPdfStageActions,
  retryRetainPdfStage,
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
      assert.equal(config.ocr.extra_formats, 'docx');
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
  t.mock.method(globalThis, 'fetch', async (url) => String(url).endsWith('/health')
    ? new Response(JSON.stringify({ code: 0, data: { status: 'up' } }))
    : new Response('{}', { status: 404 }));
  const simple = await probeRetainPdf('http://127.0.0.1:42000');
  assert.equal(simple.reachable, true);
  assert.equal(simple.isFullApi, false);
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
    custom_flag: false, engine: 'agent', agent_structure: 'page', toc_context: 'rules',
    read_first: false, review: false, tables: 'agent', toc: 'agent', repair_profile: 'quality',
    stream: false, allow_partial_export: false,
  });
  assert.equal(config.translation.workers, 12);
  assert.equal(config.translation.timeout_seconds, 60);
});

test('translation options retain top-level, nested and legacy camel aliases with explicit flat overrides', () => {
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
  assert.deepEqual(config.translation.options, { engine: 'classic', read_first: false });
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
  for (const value of [0, '0', 65536, '65536', Number.MAX_SAFE_INTEGER]) {
    assert.equal('rpr_font_weight' in normalizeRetainPdfDesktopConfig({ ...configuredDesktop, renderConfig: { rprFontWeight: value } }).render, false);
  }
  assert.equal(normalizeRetainPdfDesktopConfig({ ...configuredDesktop, renderConfig: { rprFontWeight: '65535' } }).render.rpr_font_weight, 65535);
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
    await downloadRetainPdfSideBySide('http://127.0.0.1:41000', 'job/with unsafe chars', destination),
    destination,
  );
  assert.deepEqual(await fs.readFile(destination), bytes);
  assert.equal(await fs.access(`${destination}.part`).then(() => true, () => false), false);

  t.mock.method(globalThis, 'fetch', async () => new Response(Buffer.from('tiny'), {
    status: 200,
    headers: { 'Content-Type': 'application/pdf' },
  }));
  await assert.rejects(downloadRetainPdfSideBySide('http://127.0.0.1:41000', 'job-2', destination), /PDF/);
  assert.equal(await fs.access(`${destination}.part`).then(() => true, () => false), false);
});
