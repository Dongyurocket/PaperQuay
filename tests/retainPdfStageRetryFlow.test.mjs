import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { isolateRetainPdf } from './support/retainPdfIsolation.mjs';

await isolateRetainPdf();

const require = createRequire(import.meta.url);
const { createRetainPdfIntegration } = require('../electron/backend/retainPdfIntegration.cjs');

async function readRequestBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function sendJson(response, payload) {
  response.writeHead(200, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(payload));
}

async function createRetryScenario(t, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paperquay-retainpdf-retry-'));
  const dataDir = path.join(root, 'data');
  await fs.mkdir(dataDir);
  const sourcePath = path.join(root, 'source.pdf');
  await fs.writeFile(sourcePath, `%PDF-1.4\n${'source '.repeat(220)}\n%%EOF\n`);
  const paper = {
    id: 'p1',
    title: 'Retry Paper',
    authors: [{ name: 'Author' }],
    year: '2026',
    attachments: [{ kind: 'pdf', storedPath: sourcePath, fileName: 'source.pdf', missing: false }],
  };
  await fs.writeFile(path.join(dataDir, '.retainpdf-jobs.json'), JSON.stringify({
    version: 1,
    jobs: [{
      paperId: 'p1',
      paperTitle: paper.title,
      jobId: options.initialJobId ?? 'source-job',
      status: 'failed',
      stage: 'translation',
      stageDetail: 'failed',
      progress: null,
      error: 'unresolved items',
      failureCode: 'translation_unresolved_items',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      attachmentId: '',
      pageCountMismatch: null,
      cancelRequested: false,
      attachAttempts: 0,
    }],
  }));

  const retryRequests = [];
  const cancelRequests = [];
  const pollsByJob = new Map();
  let resolveRetryReceived;
  const retryReceived = new Promise((resolve) => {
    resolveRetryReceived = resolve;
  });
  let releaseRetry;
  const pdfBytes = Buffer.from(`%PDF-1.4\n${'translated '.repeat(300)}\n%%EOF\n`);
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname === '/health') return sendJson(response, { code: 0, data: { status: 'up' } });
    if (url.pathname === '/api/v1/capabilities') return sendJson(response, { code: 0, data: {} });
    if (request.headers['x-api-key'] !== 'retain-pdf-desktop') {
      response.writeHead(401);
      response.end('{}');
      return;
    }
    if (url.pathname.endsWith('/stage-actions') && request.method === 'GET') {
      const stages = options.stageActions ?? [
        { stage: 'translation', can_retry: true, create_new_job: true },
        { stage: 'render', can_retry: true, create_new_job: false },
        { stage: 'ocr', can_retry: true, create_new_job: true, danger: true },
      ];
      return sendJson(response, {
        code: 0,
        data: {
          job_id: options.initialJobId ?? 'source-job',
          stages,
        },
      });
    }
    if (url.pathname.endsWith('/retry-stage') && request.method === 'POST') {
      const body = JSON.parse(await readRequestBody(request));
      retryRequests.push({ body, idempotencyKey: request.headers['idempotency-key'] });
      resolveRetryReceived?.();
      if (options.blockRetry && retryRequests.length === 1) {
        await new Promise((resolve) => {
          releaseRetry = resolve;
        });
      }
      if (options.onRetry) {
        const custom = await options.onRetry(body, retryRequests.length, response);
        if (custom === true) return;
      }
      if (options.takeover && retryRequests.length === 1) {
        response.writeHead(409, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({
          error: { code: 'derived_job_active', details: { active_job_id: 'active-job' } },
        }));
        return;
      }
      const nextJobId = options.takeover
        ? 'active-job'
        : body.create_new_job ? `derived-job-${retryRequests.length}` : options.initialJobId ?? 'source-job';
      return sendJson(response, { code: 0, data: { job_id: nextJobId, status: 'queued' } });
    }
    if (url.pathname.endsWith('/cancel') && request.method === 'POST') {
      cancelRequests.push(decodeURIComponent(url.pathname.split('/').at(-2) ?? ''));
      return sendJson(response, { code: 0, data: { status: 'canceled' } });
    }
    const jobMatch = url.pathname.match(/^\/api\/v1\/jobs\/([^/]+)$/);
    if (jobMatch && request.method === 'GET') {
      const jobId = decodeURIComponent(jobMatch[1]);
      const count = (pollsByJob.get(jobId) ?? 0) + 1;
      pollsByJob.set(jobId, count);
      return sendJson(response, {
        code: 0,
        data: {
          job_id: jobId,
          status: count === 1 ? 'running' : 'succeeded',
          stage_snapshot: { stage: count === 1 ? 'rendering' : 'finished', progress: { current: count, total: 2, percent: count * 50 } },
        },
      });
    }
    if (url.pathname.endsWith('/pdf/side-by-side') && request.method === 'GET') {
      response.writeHead(200, { 'Content-Type': 'application/pdf' });
      response.end(pdfBytes);
      return;
    }
    if (url.pathname.endsWith('/pdf') && request.method === 'GET') {
      response.writeHead(200, { 'Content-Type': 'application/pdf' });
      response.end(pdfBytes);
      return;
    }
    response.writeHead(404);
    response.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('mock server did not expose an address');
  }
  const apiBase = `http://127.0.0.1:${address.port}`;
  const previousApiBase = process.env.RETAINPDF_API_BASE;
  process.env.RETAINPDF_API_BASE = apiBase;
  const settings = {
    storageDir: path.join(root, 'storage'),
    translatedPdfDir: path.join(root, 'translated'),
    fileNamingRule: '{author}_{year}_{title}',
  };
  const store = {
    getPaper: (paperId) => paperId === 'p1' ? paper : null,
    loadSettings: () => settings,
    savePaper: () => {},
    findAttachmentsByStoredPath: () => [],
  };
  const capabilities = options.capabilities ?? {};
  const commands = createRetainPdfIntegration({
    store,
    appPaths: { dataDir },
    detectFn: async () => ({ running: true, apiBase, executablePath: 'retain-pdf.exe', capabilities }),
    ensureFn: async () => ({ running: true, apiBase, executablePath: 'retain-pdf.exe', capabilities }),
    polling: { intervalMs: 1, delay: async () => {} },
  });
  t.after(async () => {
    if (previousApiBase === undefined) delete process.env.RETAINPDF_API_BASE;
    else process.env.RETAINPDF_API_BASE = previousApiBase;
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return {
    root,
    commands,
    paper,
    retryRequests,
    cancelRequests,
    pollsByJob,
    retryReceived,
    releaseRetry: () => releaseRetry?.(),
  };
}

async function waitForAttached(commands) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = await commands.retainpdf_get_translation({ paperId: 'p1' });
    if (result?.status === 'attached') return result;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('timed out waiting for RetainPDF attachment');
}

test('RetainPDF IPC stage actions, in-place/new-job retry, force reprocess, partial export, and side-by-side download', async (t) => {
  const scenario = await createRetryScenario(t);
  const actions = await scenario.commands.retainpdf_get_stage_actions({ paperId: 'p1' });
  assert.equal(actions.available, true);
  assert.equal(actions.jobId, 'source-job');
  assert.equal(actions.stages.length, 3);

  const inPlace = await scenario.commands.retainpdf_retry_stage({
    paperId: 'p1', stage: 'render', createNewJob: false,
  });
  assert.equal(inPlace.jobId, 'source-job');
  assert.equal(inPlace.status, 'running');
  assert.equal((await waitForAttached(scenario.commands)).jobId, 'source-job');

  const derived = await scenario.commands.retainpdf_retry_stage({
    paperId: 'p1', stage: 'translation', createNewJob: true, allowPartialExport: true,
  });
  assert.equal(derived.jobId, 'derived-job-2');
  assert.equal(derived.status, 'running');
  assert.equal((await waitForAttached(scenario.commands)).jobId, 'derived-job-2');

  const full = await scenario.commands.retainpdf_retry_stage({
    paperId: 'p1', stage: 'ocr', createNewJob: true, forceFullReprocess: true,
  });
  assert.equal(full.jobId, 'derived-job-3');
  assert.equal(full.status, 'running');
  assert.equal((await waitForAttached(scenario.commands)).jobId, 'derived-job-3');

  assert.deepEqual(scenario.retryRequests.map((item) => item.body), [
    { stage: 'render', mode: 'from_stage', create_new_job: false, force_full_reprocess: false, bypass_cache: false, overrides: {} },
    { stage: 'translation', mode: 'from_stage', create_new_job: true, force_full_reprocess: false, bypass_cache: true, overrides: { translation: { options: { allow_partial_export: true } } } },
    { stage: 'ocr', mode: 'from_stage', create_new_job: true, force_full_reprocess: true, bypass_cache: false, overrides: {} },
  ]);
  assert.ok(scenario.retryRequests.every((item) => item.idempotencyKey?.startsWith('paperquay-retainpdf-')));

  const sideBySide = await scenario.commands.retainpdf_download_side_by_side({ paperId: 'p1' });
  assert.equal(sideBySide.sideBySideAttachmentId.length > 0, true);
  assert.equal(scenario.paper.attachments.filter((item) => item.kind === 'translated-pdf').length >= 1, true);
});

test('RetainPDF 409 derived_job_active takes over the active derived job and resumes polling', async (t) => {
  const scenario = await createRetryScenario(t, { takeover: true });
  const result = await scenario.commands.retainpdf_retry_stage({
    paperId: 'p1', stage: 'translation', createNewJob: true,
  });
  assert.equal(result.attachedToActiveDerivedJob, true);
  assert.equal(result.jobId, 'active-job');
  assert.equal(result.status, 'running');
  assert.equal((await waitForAttached(scenario.commands)).jobId, 'active-job');
  assert.equal(scenario.retryRequests[0].body.create_new_job, true);
});

test('RetainPDF stage retry honors cancellation while retry submission is in flight', async (t) => {
  const scenario = await createRetryScenario(t, { blockRetry: true });
  const retryPromise = scenario.commands.retainpdf_retry_stage({
    paperId: 'p1', stage: 'translation', createNewJob: true,
  });
  await scenario.retryReceived;

  const canceled = await scenario.commands.retainpdf_cancel_translation({ paperId: 'p1' });
  assert.equal(canceled.status, 'canceled');
  scenario.releaseRetry();

  const result = await retryPromise;
  assert.equal(result.status, 'canceled');
  assert.ok(scenario.cancelRequests.includes('source-job'));
  assert.ok(scenario.cancelRequests.includes('derived-job-1'));
});

test('U2/U6: real RetainPDF StageRetryActionView shape and explicit bypassCache=false work cleanly', async (t) => {
  const realStageActions = [
    {
      stage: 'translation',
      label: '从翻译阶段重试',
      can_retry: true,
      reason: 'reuse OCR',
      disabled_reason: null,
      action: { method: 'POST', url: '/api/v1/jobs/source-job/retry-stage', body: { stage: 'translation' } },
      will_reuse: ['ocr'],
      will_rerun: ['translation', 'render'],
      danger: false,
    },
    {
      stage: 'render',
      label: '重新渲染 PDF',
      can_retry: true,
      reason: 'reuse OCR and translation',
      disabled_reason: null,
      action: { method: 'POST', url: '/api/v1/jobs/source-job/retry-stage', body: { stage: 'render' } },
      will_reuse: ['ocr', 'translation'],
      will_rerun: ['render'],
      danger: false,
    },
    {
      stage: 'ocr',
      label: '从 OCR 重新开始',
      can_retry: true,
      reason: 'rerun all stages',
      disabled_reason: null,
      action: { method: 'POST', url: '/api/v1/jobs/source-job/retry-stage', body: { stage: 'ocr' } },
      will_reuse: [],
      will_rerun: ['ocr', 'translation', 'render'],
      danger: true,
    },
  ];
  const scenario = await createRetryScenario(t, { stageActions: realStageActions });
  const actions = await scenario.commands.retainpdf_get_stage_actions({ paperId: 'p1' });
  assert.equal(actions.available, true);
  assert.equal(actions.stages.length, 3);
  for (const stage of actions.stages) {
    assert.equal('create_new_job' in stage, false);
    assert.equal('mode' in stage, false);
    assert.equal(stage.can_retry, true);
    assert.ok(stage.action?.body?.stage);
  }

  // In-place render retry works against real StageRetryActionView responses.
  const rerender = await scenario.commands.retainpdf_retry_stage({
    paperId: 'p1',
    stage: 'render',
    createNewJob: false,
  });
  assert.equal(rerender.jobId, 'source-job');
  await waitForAttached(scenario.commands);

  // Explicit bypassCache=false overrides translation stage default bypass_cache=true.
  await scenario.commands.retainpdf_retry_stage({
    paperId: 'p1',
    stage: 'translation',
    createNewJob: true,
    bypassCache: false,
  });
  await waitForAttached(scenario.commands);
  assert.equal(scenario.retryRequests[0].body.bypass_cache, false);
  assert.equal(scenario.retryRequests[1].body.bypass_cache, false);
});

test('U6: ocr retry with forceFullReprocess + useCurrentSettings sends current_settings overrides via credential_ref and falls back on legacy HTTP 400', async (t) => {
  const capabilities = {
    supports_desktop_credential_ref: true,
    desktop_credentials: {
      has_paddle_token: true,
      has_translation_api_key: true,
      ocr_env_refs: { paddle: 'env:RETAIN_PADDLE_API_TOKEN' },
      translation_env_ref: 'env:RETAIN_TRANSLATION_API_KEY',
    },
    defaults: {
      ocr_provider: 'paddle',
      translation_model: 'gpt-4.1-mini',
      translation_base_url: 'https://api.openai.com/v1',
      render_engine: 'rpr_fit',
    },
  };

  // 1) Modern RetainPDF v5.0.11+ accepts mode: 'current_settings' with normalized desktop-config overrides.
  const scenario = await createRetryScenario(t, { capabilities });
  const configPath = path.join(scenario.root, 'desktop-config.json');
  await fs.writeFile(configPath, JSON.stringify({
    ocrProvider: 'paddle',
    paddleToken: 'safe:v1:encrypted-ocr',
    modelApiKey: 'safe:v1:encrypted-key',
    model: 'deepseek-chat',
    baseUrl: 'https://api.deepseek.com/v1',
    translationOptions: { batchSize: 1, translationMode: 'precise', reasoningEffort: 'high' },
    renderConfig: { engine: 'rpr', rprFontWeight: 400 },
  }));
  const previousConfigFile = process.env.RETAINPDF_DESKTOP_CONFIG_FILE;
  process.env.RETAINPDF_DESKTOP_CONFIG_FILE = configPath;
  t.after(() => {
    if (previousConfigFile === undefined) delete process.env.RETAINPDF_DESKTOP_CONFIG_FILE;
    else process.env.RETAINPDF_DESKTOP_CONFIG_FILE = previousConfigFile;
  });

  await scenario.commands.retainpdf_retry_stage({
    paperId: 'p1',
    stage: 'ocr',
    createNewJob: true,
    forceFullReprocess: true,
    useCurrentSettings: true,
  });
  await waitForAttached(scenario.commands);
  assert.equal(scenario.retryRequests.length, 1);
  const currentReq = scenario.retryRequests[0].body;
  assert.equal(currentReq.mode, 'current_settings');
  assert.equal(currentReq.force_full_reprocess, true);
  assert.equal(currentReq.overrides.ocr.credential_ref, 'env:RETAIN_PADDLE_API_TOKEN');
  assert.equal(currentReq.overrides.ocr.paddle_api_url, '');
  assert.equal(currentReq.overrides.translation.credential_ref, 'env:RETAIN_TRANSLATION_API_KEY');
  assert.equal(currentReq.overrides.translation.model, 'deepseek-chat');
  assert.equal(currentReq.overrides.translation.mode, 'sci');
  assert.equal(currentReq.overrides.translation.batch_size, 1);
  assert.equal(currentReq.overrides.translation.reasoning_effort, 'high');
  assert.equal(currentReq.overrides.render.engine, 'rpr_fit');
  assert.equal(currentReq.overrides.render.rpr_font_weight, 400);
  assert.doesNotMatch(JSON.stringify(currentReq), /safe:v1:/);

  // 2) Legacy RetainPDF (< v5.0.11) returns HTTP 400 unsupported retry mode -> automatic single fallback to from_stage.
  const legacyScenario = await createRetryScenario(t, {
    capabilities,
    onRetry: async (body, attempt, response) => {
      if (attempt === 1 && body.mode === 'current_settings') {
        response.writeHead(400, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({
          error: { code: 'invalid_request', message: 'unsupported retry mode: current_settings' },
        }));
        return true;
      }
      return false;
    },
  });
  // Also test U8 fallback when desktop-config.json does not exist on disk!
  await fs.rm(configPath, { force: true });
  await legacyScenario.commands.retainpdf_retry_stage({
    paperId: 'p1',
    stage: 'ocr',
    createNewJob: true,
    forceFullReprocess: true,
    useCurrentSettings: true,
  });
  await waitForAttached(legacyScenario.commands);
  assert.equal(legacyScenario.retryRequests.length, 2);
  assert.equal(legacyScenario.retryRequests[0].body.mode, 'current_settings');
  assert.equal(legacyScenario.retryRequests[0].body.overrides.translation.model, 'gpt-4.1-mini');
  assert.equal(legacyScenario.retryRequests[1].body.mode, 'from_stage');
  assert.equal(legacyScenario.retryRequests[1].body.force_full_reprocess, true);
  assert.deepEqual(legacyScenario.retryRequests[1].body.overrides, {});
  assert.notEqual(
    legacyScenario.retryRequests[0].idempotencyKey,
    legacyScenario.retryRequests[1].idempotencyKey,
  );

  // 3) Unrelated HTTP 400 error (e.g. encrypted_credential_rejected) does NOT fall back.
  const badErrorScenario = await createRetryScenario(t, {
    capabilities,
    onRetry: async (_body, _attempt, response) => {
      response.writeHead(400, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({
        error: { code: 'encrypted_credential_rejected', message: 'encrypted credential rejected' },
      }));
      return true;
    },
  });
  await assert.rejects(
    badErrorScenario.commands.retainpdf_retry_stage({
      paperId: 'p1',
      stage: 'ocr',
      createNewJob: true,
      forceFullReprocess: true,
      useCurrentSettings: true,
    }),
    /encrypted_credential_rejected/,
  );
  assert.equal(badErrorScenario.retryRequests.length, 1);
});

