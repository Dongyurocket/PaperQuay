import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { isolateRetainPdf } from './support/retainPdfIsolation.mjs';

await isolateRetainPdf();

process.env.PAPERQUAY_RETAINPDF_POLL_MS = '20';

const require = createRequire(import.meta.url);
const { createRetainPdfIntegration } = require('../electron/backend/retainPdfIntegration.cjs');

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function readRequestBody(request) {
  const chunks = [];
  for await (const chunk of request) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function sendJson(response, payload) {
  response.writeHead(200, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(payload));
}

test('RetainPDF translation flow uploads, polls, downloads, and attaches the translated PDF', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paperquay-retainpdf-flow-'));
  const sourcePath = path.join(root, 'source.pdf');
  const configPath = path.join(root, 'desktop-config.json');
  const pdfBytes = Buffer.from(`%PDF-1.4\n${'x'.repeat(4096)}\n%%EOF\n`, 'utf8');
  await fs.writeFile(sourcePath, pdfBytes);
  await fs.writeFile(configPath, JSON.stringify({
    ocrProvider: 'paddle',
    paddleToken: 'paddle-token',
    modelApiKey: 'model-key',
    model: 'deepseek-flash',
    baseUrl: 'https://api.deepseek.com/v1',
    ocrOptions: { paddle: { paddleModel: 'PaddleOCR-VL-1.6' } },
  }));

  let jobDetailCalls = 0;
  /** @type {any} */
  let createdJobPayload = null;
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname === '/health') {
      sendJson(response, { code: 0, message: 'ok', data: { status: 'up' } });
      return;
    }
    if (url.pathname === '/api/v1/capabilities') {
      sendJson(response, { code: 0, data: {} });
      return;
    }
    if (request.headers['x-api-key'] !== 'retain-pdf-desktop') {
      response.writeHead(401, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ code: 401, message: 'missing or invalid X-API-Key' }));
      return;
    }
    if (url.pathname === '/api/v1/uploads' && request.method === 'POST') {
      await readRequestBody(request);
      sendJson(response, { code: 0, message: 'ok', data: { upload_id: 'upload-1' } });
      return;
    }
    if (url.pathname === '/api/v1/jobs' && request.method === 'POST') {
      createdJobPayload = JSON.parse(await readRequestBody(request));
      sendJson(response, { code: 0, message: 'ok', data: { job_id: 'job-1', status: 'queued' } });
      return;
    }
    if (url.pathname === '/api/v1/jobs/job-1' && request.method === 'GET') {
      jobDetailCalls += 1;
      sendJson(response, {
        code: 0,
        message: 'ok',
        data: jobDetailCalls < 2
          ? {
              job_id: 'job-1',
              status: 'running',
              stage_snapshot: {
                stage: 'translating',
                stage_detail: '正在翻译',
                progress: { current: 1, total: 1, percent: 50 },
              },
            }
          : {
              job_id: 'job-1',
              status: 'succeeded',
              stage_snapshot: {
                stage: 'finished',
                stage_detail: '完成',
                progress: { current: 1, total: 1, percent: 100 },
              },
            },
      });
      return;
    }
    if (url.pathname === '/api/v1/jobs/job-1/pdf' && request.method === 'GET') {
      response.writeHead(200, { 'Content-Type': 'application/pdf' });
      response.end(pdfBytes);
      return;
    }
    response.writeHead(404, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ code: 404, message: 'not found' }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  process.env.RETAINPDF_API_BASE = `http://127.0.0.1:${address.port}`;
  process.env.RETAINPDF_DESKTOP_CONFIG_FILE = configPath;

  const paper = {
    id: 'p1',
    title: 'Test Paper',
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
  const store = {
    getPaper: (paperId) => (paperId === paper.id ? structuredClone(paper) : null),
    loadSettings: () => settings,
    applyPaperChange({ paperId, expectedUpdatedAt, change }) {
      assert.equal(paperId, paper.id);
      assert.equal(expectedUpdatedAt, paper.updatedAt);
      change(paper);
      paper.updatedAt += 1;
    },
    findAttachmentsByStoredPath: () => [],
  };

  try {
    const commands = createRetainPdfIntegration({
      store,
      appPaths: { dataDir: root },
    });
    const started = await commands.retainpdf_start_translation({ paperId: 'p1' });
    assert.equal(started.paperId, 'p1');

    const deadline = Date.now() + 5000;
    let job = null;
    while (Date.now() < deadline) {
      job = await commands.retainpdf_get_translation({ paperId: 'p1' });
      if (job?.status === 'attached' || job?.status === 'failed') {
        break;
      }
      await delay(25);
    }

    assert.equal(job?.status, 'attached');
    assert.ok(createdJobPayload);
    assert.equal(createdJobPayload.workflow, 'book');
    assert.equal(createdJobPayload.ocr.paddle_token, 'paddle-token');
    assert.equal(createdJobPayload.translation.api_key, 'model-key');
    assert.equal(createdJobPayload.source.upload_id, 'upload-1');

    const attachment = paper.attachments.find((item) => item.kind === 'translated-pdf');
    assert.ok(attachment);
    assert.equal(attachment.language, 'zh-CN');
    assert.equal(await fs.readFile(attachment.storedPath, 'utf8'), pdfBytes.toString('utf8'));
    assert.equal(job.jobId, 'job-1');
    assert.equal(job.attachmentId, attachment.id);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    delete process.env.RETAINPDF_API_BASE;
    delete process.env.RETAINPDF_DESKTOP_CONFIG_FILE;
  }
});

const { createAppSettingsStore } = require('../electron/backend/appSettings.cjs');
const { detectRetainPdf } = require('../electron/backend/retainPdfIntegration.cjs');

function deferred() {
  /** @type {(value?: any) => void} */
  let resolve = () => {};
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function waitFor(check, message = 'condition') {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(2);
  }
  throw new Error(`Timed out waiting for ${message}`);
}

async function fixture(t, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paperquay-retainpdf-scenario-'));
  const dataDir = path.join(root, 'data');
  await fs.mkdir(dataDir);
  const sourcePath = path.join(root, 'source.pdf');
  const configPath = path.join(root, 'desktop-config.json');
  await fs.writeFile(sourcePath, '%PDF-1.4\nfixture\n%%EOF\n');
  await fs.writeFile(configPath, JSON.stringify(options.desktop ?? {
    paddleToken: 'ocr', modelApiKey: 'key',
  }));
  const appSettings = createAppSettingsStore({ appPaths: { dataDir, configPath: path.join(root, 'settings.json') } });
  if (options.secrets) appSettings.patchSecrets(options.secrets);
  const created = [];
  const canceled = [];
  const retryDelays = [];
  let uploads = 0;
  let polls = 0;
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname === '/health') return sendJson(response, { code: 0, data: { status: options.health ?? 'up' } });
    if (url.pathname === '/api/v1/capabilities') return sendJson(response, { code: 0, data: options.capabilities ?? {} });
    if (url.pathname === '/api/v1/uploads') {
      uploads++;
      await readRequestBody(request);
      await options.onUpload?.();
      return sendJson(response, { code: 0, data: { upload_id: 'upload' } });
    }
    if (url.pathname === '/api/v1/jobs') {
      created.push(JSON.parse(await readRequestBody(request)));
      await options.onCreate?.();
      return sendJson(response, { code: 0, data: { job_id: 'job', status: 'queued' } });
    }
    if (url.pathname === '/api/v1/jobs/job/cancel') {
      canceled.push('job');
      return sendJson(response, { code: 0, data: { status: 'canceled' } });
    }
    if (url.pathname === '/api/v1/jobs/job') {
      const action = options.polls?.[polls] ?? { status: 'canceled' };
      polls++;
      if (action === 'network') { request.destroy(); return; }
      if (typeof action === 'number') {
        response.writeHead(action, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: { code: `http_${action}` } }));
        return;
      }
      return sendJson(response, { code: 0, data: { job_id: 'job', ...action } });
    }
    response.writeHead(404);
    response.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  process.env.RETAINPDF_API_BASE = `http://127.0.0.1:${address.port}`;
  process.env.RETAINPDF_DESKTOP_CONFIG_FILE = configPath;
  const commands = createRetainPdfIntegration({
    store: { getPaper: () => ({ id: 'p1', title: 'Paper', attachments: [{ kind: 'pdf', storedPath: sourcePath }] }) },
    appPaths: { dataDir }, appSettings,
    polling: { intervalMs: 1, delay: async (ms) => { retryDelays.push(ms); } },
    ...(options.dependencies ?? {}),
  });
  t.after(async () => {
    const job = await commands.retainpdf_get_translation({ paperId: 'p1' });
    if (job && !['failed', 'canceled', 'attached'].includes(job.status)) {
      await commands.retainpdf_cancel_translation({ paperId: 'p1' });
    }
    await delay(20);
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const getJob = () => commands.retainpdf_get_translation({ paperId: 'p1' });
  const terminal = () => waitFor(async () => {
    const job = await getJob();
    return ['failed', 'canceled', 'attached'].includes(job?.status) ? job : null;
  }, 'terminal job');
  return { root, commands, created, canceled, retryDelays, getJob, terminal, uploads: () => uploads, polls: () => polls };
}

const desktopRefs = {
  supports_desktop_credential_ref: true,
  desktop_credentials: { has_paddle_token: true, has_translation_api_key: true },
};
const encryptedConfig = { paddleToken: 'safe:v1:ocr', modelApiKey: 'safe:v1:key' };

test('R1/R5: live degraded capabilities resolve encrypted desktop credentials end to end', async (t) => {
  const f = await fixture(t, { desktop: encryptedConfig, capabilities: desktopRefs, health: 'degraded' });
  const status = await f.commands.retainpdf_get_status();
  assert.equal(status.running, true);
  assert.equal(status.degraded, true);
  assert.equal(status.healthStatus, 'degraded');
  assert.equal(status.supportsDesktopCredentialRef, true);
  assert.equal(status.config.ready, true);
  await f.commands.retainpdf_start_translation({ paperId: 'p1' });
  await f.terminal();
  assert.equal(f.created[0].ocr.credential_ref, 'env:RETAIN_PADDLE_API_TOKEN');
  assert.equal(f.created[0].translation.credential_ref, 'env:RETAIN_TRANSLATION_API_KEY');
  assert.equal(f.created[0].ocr.paddle_token, '');
  assert.equal(f.created[0].ocr.paddle_api_url, '');
  assert.equal(f.created[0].translation.api_key, '');
  assert.equal(f.created[0].translation.batch_size, 1);
  assert.equal(f.created[0].runtime.timeout_seconds, 1800);
  assert.doesNotMatch(JSON.stringify(f.created), /safe:v1:/);
});

test('R1: launch is allowed while references are pending, then live capabilities re-normalize the job', async (t) => {
  let launched = false;
  const f = await fixture(t, {
    desktop: encryptedConfig, capabilities: desktopRefs,
    dependencies: {
      detectFn: async () => launched ? detectRetainPdf() : { running: false, executablePath: 'mock-installed.exe' },
      ensureFn: async () => { launched = true; return detectRetainPdf(); },
    },
  });
  const before = await f.commands.retainpdf_get_status();
  assert.equal(before.config.ready, false);
  assert.equal(before.config.pendingCredentialRefCheck, true);
  await f.commands.retainpdf_start_translation({ paperId: 'p1' });
  await f.terminal();
  assert.equal(launched, true);
  assert.equal(f.created.length, 1);
  assert.equal(f.created[0].ocr.credential_ref, 'env:RETAIN_PADDLE_API_TOKEN');
});

test('R1: old full API with encrypted credentials never uploads or submits', async (t) => {
  const f = await fixture(t, { desktop: encryptedConfig });
  const status = await f.commands.retainpdf_get_status();
  assert.equal(status.config.ready, false);
  assert.equal(status.config.credentialEncryptedInRetainPdf, true);
  assert.equal(status.config.pendingCredentialRefCheck, false);
  await assert.rejects(f.commands.retainpdf_start_translation({ paperId: 'p1' }), /凭证已加密/);
  assert.equal(f.uploads(), 0);
  assert.equal(f.created.length, 0);
});

test('R1: PaperQuay overrides decrypt from the single appSettings store without plaintext persistence', async (t) => {
  const f = await fixture(t, {
    desktop: encryptedConfig,
    secrets: { retainPdfPaddleToken: 'override-ocr-test', retainPdfTranslationApiKey: 'override-key-test', retainPdfMineruToken: 'override-mineru-test' },
  });
  await f.commands.retainpdf_start_translation({ paperId: 'p1' });
  await f.terminal();
  assert.equal(f.created[0].ocr.paddle_token, 'override-ocr-test');
  assert.equal(f.created[0].translation.api_key, 'override-key-test');
  const persisted = await fs.readFile(path.join(f.root, 'settings.json'), 'utf8');
  assert.doesNotMatch(persisted, /override-ocr-test|override-key-test|override-mineru-test/);
  assert.match(persisted, /secretsEncrypted/);
});

test('R6: cancel while creation is in flight immediately cancels the newly returned remote job', async (t) => {
  const entered = deferred();
  const release = deferred();
  const f = await fixture(t, { onCreate: async () => { entered.resolve(); await release.promise; } });
  await f.commands.retainpdf_start_translation({ paperId: 'p1' });
  await entered.promise;
  await f.commands.retainpdf_cancel_translation({ paperId: 'p1' });
  release.resolve();
  await waitFor(() => f.canceled.length === 1, 'remote cancel');
  const job = await f.getJob();
  assert.equal(job.status, 'canceled');
  assert.equal(job.jobId, 'job');
  assert.equal(f.polls(), 0);
});

test('R6: cancel while uploading prevents job creation', async (t) => {
  const entered = deferred();
  const release = deferred();
  const f = await fixture(t, { onUpload: async () => { entered.resolve(); await release.promise; } });
  await f.commands.retainpdf_start_translation({ paperId: 'p1' });
  await entered.promise;
  await f.commands.retainpdf_cancel_translation({ paperId: 'p1' });
  release.resolve();
  await delay(20);
  assert.equal((await f.getJob()).status, 'canceled');
  assert.equal(f.created.length, 0);
});

test('R6: cancel during service launch prevents upload and submission', async (t) => {
  const entered = deferred();
  const release = deferred();
  const f = await fixture(t, { dependencies: {
    ensureFn: async () => { entered.resolve(); await release.promise; return detectRetainPdf(); },
  } });
  await f.commands.retainpdf_start_translation({ paperId: 'p1' });
  await entered.promise;
  await f.commands.retainpdf_cancel_translation({ paperId: 'p1' });
  release.resolve();
  await delay(20);
  assert.equal((await f.getJob()).status, 'canceled');
  assert.equal(f.uploads(), 0);
  assert.equal(f.created.length, 0);
});

test('R7: network/5xx/429 retry backoff recovers and successful snapshots reset consecutive failures', async (t) => {
  const f = await fixture(t, { polls: [
    'network', 500, 429, 503, 502, { status: 'running' }, 503, { status: 'canceled' },
  ] });
  await f.commands.retainpdf_start_translation({ paperId: 'p1' });
  assert.equal((await f.terminal()).status, 'canceled');
  assert.deepEqual(f.retryDelays, [2500, 5000, 10000, 15000, 15000, 1, 2500]);
  assert.equal(f.polls(), 8);
});

test('R7: a sixth consecutive transient failure terminates instead of retrying forever', async (t) => {
  const f = await fixture(t, { polls: [503, 503, 503, 503, 503, 503] });
  await f.commands.retainpdf_start_translation({ paperId: 'p1' });
  const job = await f.terminal();
  assert.equal(job.status, 'failed');
  assert.equal(f.polls(), 6);
  assert.deepEqual(f.retryDelays, [2500, 5000, 10000, 15000, 15000]);
});

for (const status of [400, 401, 403, 404]) {
  test(`R7: HTTP ${status} fails immediately without retry delays`, async (t) => {
    const f = await fixture(t, { polls: [status] });
    await f.commands.retainpdf_start_translation({ paperId: 'p1' });
    const job = await f.terminal();
    assert.equal(job.status, 'failed');
    assert.equal(job.failureCode, `http_${status}`);
    assert.equal(f.polls(), 1);
    assert.deepEqual(f.retryDelays, []);
  });
}

test('R7: structured failure fields reach individual and aggregate public job records', async (t) => {
  const f = await fixture(t, { polls: [{ status: 'failed', failure: {
    summary: 'Unresolved items', failure_code: 'translation_unresolved_items', failed_stage: 'translation',
    failure_category: 'quality', retryable: false, suggestion: 'Enable partial export',
  } }] });
  await f.commands.retainpdf_start_translation({ paperId: 'p1' });
  const job = await f.terminal();
  assert.equal(job.failureCode, 'translation_unresolved_items');
  assert.equal(job.failedStage, 'translation');
  assert.equal(job.failureCategory, 'quality');
  assert.equal(job.retryable, false);
  assert.equal(job.suggestion, 'Enable partial export');
  const status = await f.commands.retainpdf_get_status();
  assert.equal(status.jobs[0].failureCode, job.failureCode);
  assert.equal(status.jobs[0].retryable, false);
});

test('R1: pending launch against an older server fails before any upload or submission', async (t) => {
  let launched = false;
  const f = await fixture(t, {
    desktop: encryptedConfig,
    dependencies: {
      detectFn: async () => launched ? detectRetainPdf() : { running: false, executablePath: 'mock-installed.exe' },
      ensureFn: async () => { launched = true; return detectRetainPdf(); },
    },
  });
  await f.commands.retainpdf_start_translation({ paperId: 'p1' });
  assert.equal((await f.terminal()).status, 'failed');
  assert.equal(f.uploads(), 0);
  assert.equal(f.created.length, 0);
});

test('R7: request timeouts enter transient backoff and recover on the next response', async (t) => {
  const f = await fixture(t);
  const originalFetch = globalThis.fetch;
  let timeoutCount = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (String(url).endsWith('/api/v1/jobs/job') && timeoutCount++ === 0) {
      throw new DOMException('Timed out', 'AbortError');
    }
    return originalFetch(url, init);
  });
  await f.commands.retainpdf_start_translation({ paperId: 'p1' });
  assert.equal((await f.terminal()).status, 'canceled');
  assert.deepEqual(f.retryDelays, [2500]);
  assert.equal(f.polls(), 1);
});

test('U8: zero-config fallback works without desktop-config.json using capabilities.defaults and runtime-ports metadata', async (t) => {
  const f = await fixture(t, {
    capabilities: {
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
      render_engines: {
        rpr_fit: { available: true },
      },
    },
  });
  // Remove desktop-config.json so the fallback must come from capabilities.defaults.
  await fs.rm(path.join(f.root, 'desktop-config.json'), { force: true });
  const portsFile = path.join(f.root, 'runtime-ports.json');
  const previousPortsFile = process.env.RETAINPDF_RUNTIME_PORTS_FILE;
  await fs.writeFile(portsFile, JSON.stringify({
    api_base: process.env.RETAINPDF_API_BASE,
    app_version: '5.2.0',
    mcp_compatible: true,
  }));
  process.env.RETAINPDF_RUNTIME_PORTS_FILE = portsFile;
  t.after(() => {
    if (previousPortsFile === undefined) delete process.env.RETAINPDF_RUNTIME_PORTS_FILE;
    else process.env.RETAINPDF_RUNTIME_PORTS_FILE = previousPortsFile;
  });

  const status = await f.commands.retainpdf_get_status();
  assert.equal(status.running, true);
  assert.equal(status.appVersion, '5.2.0');
  assert.equal(status.mcpCompatible, true);
  assert.equal(status.rprFitAvailable, true);
  assert.equal(status.config?.ready, true);
  assert.equal(status.config?.configPath, '');
  assert.equal(status.config?.model, 'gpt-4.1-mini');
  assert.equal(status.config?.baseUrl, 'https://api.openai.com/v1');

  await f.commands.retainpdf_start_translation({ paperId: 'p1' });
  await f.terminal();
  assert.equal(f.created.length, 1);
  assert.equal(f.created[0].ocr.credential_ref, 'env:RETAIN_PADDLE_API_TOKEN');
  assert.equal(f.created[0].ocr.paddle_api_url, '');
  assert.equal(f.created[0].translation.credential_ref, 'env:RETAIN_TRANSLATION_API_KEY');
  assert.equal(f.created[0].translation.model, 'gpt-4.1-mini');
  assert.equal(f.created[0].translation.base_url, 'https://api.openai.com/v1');
  assert.equal(f.created[0].translation.batch_size, 1);
  assert.equal(f.created[0].render.engine, 'rpr_fit');
  assert.equal(f.created[0].runtime.timeout_seconds, 1800);
});

test('PQ-1: regenerating over existing zh-CN standard and sbs translated PDFs replaces cleanly without TRANSLATION_CONFLICT', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paperquay-retainpdf-regen-'));
  const sourcePath = path.join(root, 'source.pdf');
  const existingStdPath = path.join(root, 'translated', 'prior-zh-std.pdf');
  const existingSbsPath = path.join(root, 'translated', 'prior-zh-sbs.pdf');
  const configPath = path.join(root, 'desktop-config.json');
  const pdfBytes = Buffer.from(`%PDF-1.4\n${'translated-new '.repeat(200)}\n%%EOF\n`, 'utf8');
  const sbsBytes = Buffer.from(`%PDF-1.4\n${'translated-sbs-new '.repeat(200)}\n%%EOF\n`, 'utf8');
  await fs.mkdir(path.dirname(existingStdPath), { recursive: true });
  await fs.writeFile(sourcePath, pdfBytes);
  await fs.writeFile(existingStdPath, Buffer.from(`%PDF-1.4\n${'old-std '.repeat(200)}\n%%EOF\n`, 'utf8'));
  await fs.writeFile(existingSbsPath, Buffer.from(`%PDF-1.4\n${'old-sbs '.repeat(200)}\n%%EOF\n`, 'utf8'));
  await fs.writeFile(configPath, JSON.stringify({
    ocrProvider: 'paddle',
    paddleToken: 'paddle-token',
    modelApiKey: 'model-key',
    model: 'deepseek-flash',
    baseUrl: 'https://api.deepseek.com/v1',
  }));

  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/health') return sendJson(response, { code: 0, data: { status: 'up' } });
    if (url.pathname === '/api/v1/capabilities') return sendJson(response, { code: 0, data: {} });
    if (url.pathname === '/api/v1/uploads') {
      await readRequestBody(request);
      return sendJson(response, { code: 0, data: { upload_id: 'u-regen' } });
    }
    if (url.pathname === '/api/v1/jobs') {
      await readRequestBody(request);
      return sendJson(response, { code: 0, data: { job_id: 'job-regen-1', status: 'queued' } });
    }
    if (url.pathname === '/api/v1/jobs/job-regen-1') {
      return sendJson(response, { code: 0, data: { job_id: 'job-regen-1', status: 'succeeded' } });
    }
    if (url.pathname === '/api/v1/jobs/job-regen-1/pdf') {
      response.writeHead(200, { 'Content-Type': 'application/pdf' });
      response.end(pdfBytes);
      return;
    }
    if (url.pathname === '/api/v1/jobs/job-regen-1/pdf/side-by-side') {
      response.writeHead(200, { 'Content-Type': 'application/pdf' });
      response.end(sbsBytes);
      return;
    }
    response.writeHead(404);
    response.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const previousBase = process.env.RETAINPDF_API_BASE;
  const previousConfig = process.env.RETAINPDF_DESKTOP_CONFIG_FILE;
  process.env.RETAINPDF_API_BASE = `http://127.0.0.1:${address.port}`;
  process.env.RETAINPDF_DESKTOP_CONFIG_FILE = configPath;
  t.after(async () => {
    try {
      if (previousBase === undefined) delete process.env.RETAINPDF_API_BASE;
      else process.env.RETAINPDF_API_BASE = previousBase;
      if (previousConfig === undefined) delete process.env.RETAINPDF_DESKTOP_CONFIG_FILE;
      else process.env.RETAINPDF_DESKTOP_CONFIG_FILE = previousConfig;
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  const paper = {
    id: 'p-regen',
    title: 'Regen Conflict Test',
    authors: [{ name: 'Author' }],
    year: '2026',
    attachments: [
      { id: 'orig-1', kind: 'pdf', storedPath: sourcePath, fileName: 'source.pdf', mimeType: 'application/pdf', missing: false },
      { id: 'manual-zh-std', kind: 'translated-pdf', language: 'zh-CN', variant: 'standard', storedPath: existingStdPath, fileName: 'prior-zh-std.pdf', mimeType: 'application/pdf', missing: false },
      { id: 'manual-zh-sbs', kind: 'translated-pdf', language: 'zh-CN', variant: 'sbs', storedPath: existingSbsPath, fileName: 'prior-zh-sbs.pdf', mimeType: 'application/pdf', missing: false },
    ],
    updatedAt: 1,
  };
  const settings = {
    storageDir: path.join(root, 'storage'),
    translatedPdfDir: path.join(root, 'translated'),
    fileNamingRule: '{author}_{year}_{title}',
  };
  const store = {
    getPaper: (paperId) => (paperId === paper.id ? structuredClone(paper) : null),
    loadSettings: () => settings,
    applyPaperChange({ paperId, expectedUpdatedAt, change }) {
      assert.equal(paperId, paper.id);
      assert.equal(expectedUpdatedAt, paper.updatedAt);
      change(paper);
      paper.updatedAt += 1;
    },
    findAttachmentsByStoredPath: () => [],
  };

  const commands = createRetainPdfIntegration({
    store,
    appPaths: { dataDir: root },
    polling: { intervalMs: 1, delay: async () => {} },
  });
  await commands.retainpdf_start_translation({ paperId: 'p-regen' });
  const done = await waitFor(async () => {
    const job = await commands.retainpdf_get_translation({ paperId: 'p-regen' });
    return ['attached', 'failed'].includes(job?.status) ? job : null;
  }, 'regen standard done');
  assert.equal(done.status, 'attached', done.error || 'expected attached without TRANSLATION_CONFLICT');

  const stdTranslations = paper.attachments.filter((item) => item.kind === 'translated-pdf' && item.variant !== 'sbs');
  assert.equal(stdTranslations.length, 1);
  assert.equal(stdTranslations[0].language, 'zh-CN');

  const sbsDone = await commands.retainpdf_download_side_by_side({ paperId: 'p-regen' });
  assert.ok(sbsDone.sideBySideAttachmentId);
  const sbsTranslations = paper.attachments.filter((item) => item.kind === 'translated-pdf' && item.variant === 'sbs');
  assert.equal(sbsTranslations.length, 1);
  assert.equal(sbsTranslations[0].language, 'zh-CN');
});
