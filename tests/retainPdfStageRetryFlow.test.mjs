import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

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
      return sendJson(response, {
        code: 0,
        data: {
          job_id: options.initialJobId ?? 'source-job',
          stages: [
            { stage: 'translation', can_retry: true, create_new_job: true },
            { stage: 'render', can_retry: true, create_new_job: false },
            { stage: 'ocr', can_retry: true, create_new_job: true, danger: true },
          ],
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
  const commands = createRetainPdfIntegration({
    store,
    appPaths: { dataDir },
    detectFn: async () => ({ running: true, apiBase, executablePath: 'retain-pdf.exe', capabilities: {} }),
    ensureFn: async () => ({ running: true, apiBase, executablePath: 'retain-pdf.exe', capabilities: {} }),
    polling: { intervalMs: 1, delay: async () => {} },
  });
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return {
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
    { stage: 'render', mode: 'from_stage', create_new_job: false, force_full_reprocess: false, overrides: {} },
    { stage: 'translation', mode: 'from_stage', create_new_job: true, force_full_reprocess: false, overrides: { translation: { options: { allow_partial_export: true } } } },
    { stage: 'ocr', mode: 'from_stage', create_new_job: true, force_full_reprocess: true, overrides: {} },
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

