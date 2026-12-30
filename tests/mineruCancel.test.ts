import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import AdmZip from 'adm-zip';
import { PDFDocument } from 'pdf-lib';

const require = createRequire(import.meta.url);
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workRoot = path.join(rootDir, '.tmp-work', 'w1-a-test');

const {
  activeMineruControllers,
  cancelMineruCloudParse,
  createMineruCommands,
} = require('../electron/backend/mineruCommands.cjs');

const PUBLIC_DNS_LOOKUP = async () => [{ address: '47.117.160.189', family: 4 }];
const LOCAL_DNS_LOOKUP = async () => [{ address: '127.0.0.1', family: 4 }];

function createZipBuffer(files: Record<string, string>): Buffer {
  const zip = new AdmZip();
  for (const [name, content] of Object.entries(files)) {
    zip.addFile(name, Buffer.from(content, 'utf8'));
  }
  return zip.toBuffer();
}

async function createSamplePdf(filePath: string, pageCount = 2) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pageCount; i += 1) {
    doc.addPage([200, 200]);
  }
  await fsp.writeFile(filePath, await doc.save());
}

function makeJsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    async text() {
      return typeof body === 'string' ? body : JSON.stringify(body);
    },
  };
}

function makeBinaryResponse(status: number, buffer: Buffer) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': 'application/zip' }),
    async arrayBuffer() {
      return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
    },
  };
}

test.after(async () => {
  await fsp.rm(workRoot, { recursive: true, force: true }).catch(() => {});
});

test('cancelMineruCloudParse handles empty and unknown requestIds safely', () => {
  assert.deepEqual(cancelMineruCloudParse({ requestId: '' }), {
    ok: false,
    cancelled: false,
    requestId: '',
  });
  assert.deepEqual(cancelMineruCloudParse({ requestId: 'non-existent-req' }), {
    ok: true,
    cancelled: false,
    requestId: 'non-existent-req',
  });
});

test('run_mineru_cloud_parse aborts in-flight single-volume cloud parse via cancelMineruCloudParse(requestId) and cleans up activeMineruControllers', async () => {
  await fsp.mkdir(workRoot, { recursive: true });
  const testDir = await fsp.mkdtemp(path.join(workRoot, 'cancel-cloud-'));
  try {
    const pdfPath = path.join(testDir, 'sample.pdf');
    const cacheDir = path.join(testDir, 'cache');
    await fsp.mkdir(cacheDir, { recursive: true });
    await createSamplePdf(pdfPath, 2);

    let pollReached!: () => void;
    const pollReachedPromise = new Promise<void>((resolve) => {
      pollReached = resolve;
    });
    let observedAbortInFetch = false;

    const fakeFetch = async (url: string, init: RequestInit = {}) => {
      if (url.includes('/file-urls/batch')) {
        return makeJsonResponse(200, {
          code: 0,
          data: {
            batch_id: 'batch-cancel-1',
            file_urls: ['https://mineru.net/upload/batch-cancel-1'],
          },
        });
      }
      if (url.startsWith('https://mineru.net/upload/')) {
        return { ok: true, status: 200 };
      }
      if (url.includes('/extract-results/batch/')) {
        pollReached();
        return await new Promise<Response>((_, reject) => {
          const sig = init.signal;
          const onAbort = () => {
            observedAbortInFetch = true;
            const err = new Error('aborted by signal');
            err.name = 'AbortError';
            reject(err);
          };
          if (sig?.aborted) {
            onAbort();
            return;
          }
          sig?.addEventListener('abort', onAbort, { once: true });
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const commands = createMineruCommands({
      appPaths: { mineruCacheDir: cacheDir },
      pathPolicy: { assertReadAllowed() {}, isWriteAllowed: () => true },
      fetchImpl: fakeFetch,
      dnsLookup: PUBLIC_DNS_LOOKUP,
    });

    const requestId = 'req-cloud-cancel-1';
    const parsePromise = commands.run_mineru_cloud_parse({
      options: {
        requestId,
        pdfPath,
        apiToken: 'sk-secret-token-1234567890',
        pollIntervalMs: 1,
        retryBaseDelayMs: 1,
      },
    });

    await pollReachedPromise;
    assert.equal(activeMineruControllers.has(requestId), true);

    const cancelRes = commands.cancel_mineru_cloud_parse({ requestId });
    assert.deepEqual(cancelRes, { ok: true, cancelled: true, requestId });

    await assert.rejects(parsePromise, (err: Error) => err.name === 'AbortError');
    assert.equal(observedAbortInFetch, true);
    assert.equal(activeMineruControllers.has(requestId), false, 'controller must be cleaned up in finally');
  } finally {
    await fsp.rm(testDir, { recursive: true, force: true });
  }
});

test('run_mineru_cloud_parse aborts in-flight local self-hosted MinerU parse via cancelMineruCloudParse(requestId)', async () => {
  await fsp.mkdir(workRoot, { recursive: true });
  const testDir = await fsp.mkdtemp(path.join(workRoot, 'cancel-local-'));
  try {
    const pdfPath = path.join(testDir, 'local.pdf');
    const cacheDir = path.join(testDir, 'cache');
    await fsp.mkdir(cacheDir, { recursive: true });
    await createSamplePdf(pdfPath, 1);

    let localFetchStarted!: () => void;
    const localFetchStartedPromise = new Promise<void>((resolve) => {
      localFetchStarted = resolve;
    });
    let signalAborted = false;

    const fakeFetch = async (_url: string, init: RequestInit = {}) => {
      localFetchStarted();
      return await new Promise<Response>((_, reject) => {
        const sig = init.signal;
        const onAbort = () => {
          signalAborted = true;
          const err = new Error('local MinerU aborted');
          err.name = 'AbortError';
          reject(err);
        };
        if (sig?.aborted) {
          onAbort();
          return;
        }
        sig?.addEventListener('abort', onAbort, { once: true });
      });
    };

    const commands = createMineruCommands({
      appPaths: { mineruCacheDir: cacheDir },
      pathPolicy: { assertReadAllowed() {}, isWriteAllowed: () => true },
      fetchImpl: fakeFetch,
      dnsLookup: LOCAL_DNS_LOOKUP,
    });

    const requestId = 'req-local-cancel-1';
    const parsePromise = commands.run_mineru_cloud_parse({
      options: {
        requestId,
        pdfPath,
        apiBaseUrl: 'http://127.0.0.1:8000',
      },
    });

    await localFetchStartedPromise;
    assert.equal(activeMineruControllers.has(requestId), true);
    assert.deepEqual(cancelMineruCloudParse({ requestId }), {
      ok: true,
      cancelled: true,
      requestId,
    });

    await assert.rejects(parsePromise, (err: Error) => err.name === 'AbortError');
    assert.equal(signalAborted, true);
    assert.equal(activeMineruControllers.has(requestId), false);
  } finally {
    await fsp.rm(testDir, { recursive: true, force: true });
  }
});

test('single-volume cloud and local self-hosted MinerU apply IPC delivery policy (>threshold) and strip usedToken / URL secrets', async () => {
  await fsp.mkdir(workRoot, { recursive: true });
  const testDir = await fsp.mkdtemp(path.join(workRoot, 'policy-strip-'));
  try {
    const pdfPath = path.join(testDir, 'paper.pdf');
    const cacheDir = path.join(testDir, 'cache');
    await fsp.mkdir(cacheDir, { recursive: true });
    await createSamplePdf(pdfPath, 2);

    const largeZip = createZipBuffer({
      'content_list_v2.json': JSON.stringify([
        [{ type: 'paragraph', content: { text: `Large payload ${'A'.repeat(2048)}` } }],
      ]),
      'full.md': `# Large Doc\n\n${'B'.repeat(1024)}`,
    });

    // 1. Single-volume cloud parse with inlineIpcMaxBytes = 512 -> deliveredByPath: true, no usedToken, sanitized fullZipUrl.
    const cloudFetch = async (url: string) => {
      if (url.includes('/file-urls/batch')) {
        return makeJsonResponse(200, {
          code: 0,
          data: {
            batch_id: 'single-cloud-1',
            file_urls: ['https://mineru.net/upload/single-cloud-1'],
          },
        });
      }
      if (url.startsWith('https://mineru.net/upload/')) {
        return { ok: true, status: 200 };
      }
      if (url.includes('/extract-results/batch/')) {
        return makeJsonResponse(200, {
          code: 0,
          data: {
            extract_result: [
              {
                state: 'done',
                full_zip_url: 'https://mineru.net/download/single.zip?token=supersecret123&safe=1',
              },
            ],
          },
        });
      }
      if (url.startsWith('https://mineru.net/download/')) {
        return makeBinaryResponse(200, largeZip);
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const cloudCommands = createMineruCommands({
      appPaths: { mineruCacheDir: cacheDir },
      pathPolicy: { assertReadAllowed() {}, isWriteAllowed: () => true },
      fetchImpl: cloudFetch,
      dnsLookup: PUBLIC_DNS_LOOKUP,
    });

    const cloudResult = await cloudCommands.run_mineru_cloud_parse({
      options: {
        requestId: 'req-cloud-policy-1',
        pdfPath,
        apiToken: 'eyJhbGciOiJIUzI1NiJ9.payload.signature123',
        inlineIpcMaxBytes: 512,
        pollIntervalMs: 1,
      },
    });

    assert.equal(cloudResult.requestId, 'req-cloud-policy-1');
    assert.equal('usedToken' in cloudResult, false, 'usedToken must be completely removed');
    assert.equal(cloudResult.deliveredByPath, true);
    assert.equal(cloudResult.contentJsonText, null);
    assert.equal(cloudResult.markdownText, null);
    assert.ok(cloudResult.contentJsonPath && cloudResult.contentJsonPath.endsWith('content_list_v2.json'));
    assert.ok(cloudResult.mergedContentBytes > 512);
    assert.equal(cloudResult.fullZipUrl.includes('supersecret123'), false, 'token query param must be stripped');
    assert.equal(cloudResult.fullZipUrl.includes('safe=1'), true);

    // 2. Local self-hosted MinerU with inlineIpcMaxBytes = 512 -> deliveredByPath: true and no usedToken.
    const localFetch = async () => makeBinaryResponse(200, largeZip);
    const localCommands = createMineruCommands({
      appPaths: { mineruCacheDir: cacheDir },
      pathPolicy: { assertReadAllowed() {}, isWriteAllowed: () => true },
      fetchImpl: localFetch,
      dnsLookup: LOCAL_DNS_LOOKUP,
    });

    const localResult = await localCommands.run_mineru_cloud_parse({
      options: {
        requestId: 'req-local-policy-1',
        pdfPath,
        apiBaseUrl: 'http://127.0.0.1:8000',
        inlineIpcMaxBytes: 512,
      },
    });

    assert.equal(localResult.requestId, 'req-local-policy-1');
    assert.equal('usedToken' in localResult, false);
    assert.equal(localResult.deliveredByPath, true);
    assert.equal(localResult.contentJsonText, null);
    assert.equal(localResult.markdownText, null);
    assert.ok(localResult.contentJsonPath);
    assert.ok(localResult.mergedContentBytes > 512);
  } finally {
    await fsp.rm(testDir, { recursive: true, force: true });
  }
});
