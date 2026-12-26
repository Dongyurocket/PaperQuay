import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import AdmZip from 'adm-zip';
import { PDFDocument } from 'pdf-lib';

const require = createRequire(import.meta.url);
const { createMineruCommands } = require('../electron/backend/mineruCommands.cjs');
const { readZipWithAdm } = require('../electron/backend/utils.cjs');

const PUBLIC_DNS_LOOKUP = async () => [{ address: '47.117.160.189', family: 4 }];

function createZipBuffer(files: Record<string, string>): Buffer {
  const zip = new AdmZip();
  for (const [name, content] of Object.entries(files)) {
    zip.addFile(name, Buffer.from(content, 'utf8'));
  }
  return zip.toBuffer();
}

test('readZipWithAdm skips binary decoding, extracts layout metadata, falls back to layout, and can omit origin PDF', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-mineru-layout-'));
  const skippedDir = path.join(root, 'skip-origin');
  const defaultDir = path.join(root, 'keep-origin');
  const pdfBytes = Buffer.from('%PDF-1.7\0binary-pdf-data', 'binary');
  const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x81, 0x20]);
  const layout = JSON.stringify({
    pdf_info: [{ page_idx: 0, para_blocks: [{ type: 'text', content: { text: 'from layout' } }] }],
    _backend: 'hybrid',
    _ocr_enable: true,
    _version_name: '3.4.4',
  });
  const zip = new AdmZip();
  zip.addFile('content_list_v2.json', Buffer.from('{invalid json', 'utf8'));
  zip.addFile('layout.json', Buffer.from(layout, 'utf8'));
  zip.addFile('paper_origin.pdf', pdfBytes);
  zip.addFile('images/page.jpg', jpgBytes);
  const zipBytes = zip.toBuffer();
  const originalToString = Buffer.prototype.toString;
  const decodedBinaryEntries: string[] = [];
  Buffer.prototype.toString = function patchedToString(
    encoding?: BufferEncoding,
    start?: number,
    end?: number,
  ) {
    if (encoding === 'utf8' && (this.equals(pdfBytes) || this.equals(jpgBytes))) decodedBinaryEntries.push(encoding);
    return originalToString.call(this, encoding, start, end);
  };
  try {
    const skipped = await readZipWithAdm(zipBytes, skippedDir, { skipOriginPdf: true });
    assert.equal(skipped.middleJsonText, layout);
    assert.equal(skipped.layoutJsonPath, null, 'D2: layout.json is never written to disk');
    assert.equal(await fsp.stat(path.join(skippedDir, 'layout.json')).catch(() => null), null);
    assert.match(skipped.middleJsonPath, /middle\.json$/);
    assert.ok(await fsp.stat(path.join(skippedDir, 'middle.json')), 'fallback middle.json persisted when content_list is corrupt');
    assert.equal(skipped.mineruBackend, 'hybrid');
    assert.equal(skipped.mineruOcrEnable, true);
    assert.equal(skipped.mineruVersion, '3.4.4');
    assert.equal(skipped.layoutPageCount, 1);
    assert.ok(skipped.zipEntries.includes('paper_origin.pdf'));
    assert.equal(await fsp.stat(path.join(skippedDir, 'paper_origin.pdf')).catch(() => null), null);
    assert.ok(await fsp.stat(path.join(skippedDir, 'images', 'page.jpg')));
    assert.equal(decodedBinaryEntries.length, 0, 'PDF and image entries are never converted to UTF-8');

    // D2: default skips *_origin.pdf; explicit { skipOriginPdf: false } retains it when needed.
    await readZipWithAdm(zipBytes, defaultDir);
    assert.equal(await fsp.stat(path.join(defaultDir, 'paper_origin.pdf')).catch(() => null), null, 'D2 skips origin PDF by default');

    const keepOriginDir = path.join(root, 'keep-origin-explicit');
    await readZipWithAdm(zipBytes, keepOriginDir, { skipOriginPdf: false });
    assert.ok(await fsp.stat(path.join(keepOriginDir, 'paper_origin.pdf')), 'explicit skipOriginPdf:false keeps origin PDF');
  } finally {
    Buffer.prototype.toString = originalToString;
    await fsp.rm(root, { recursive: true, force: true });
  }
});

async function createSamplePdf(filePath: string, pageCount: number) {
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

test('run_mineru_cloud_parse sends MinerU v4 params in JSON body without query string and retries transient 502', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-mineru-cmd-'));
  try {
    const pdfPath = path.join(tmpDir, 'paper.pdf');
    const cacheDir = path.join(tmpDir, 'cache');
    await fsp.mkdir(cacheDir, { recursive: true });
    await createSamplePdf(pdfPath, 2);

    const zipBuffer = createZipBuffer({
      'content_list_v2.json': JSON.stringify([[{ type: 'paragraph', content: { text: 'ok' } }]]),
      'full.md': 'ok',
    });

    const recordedCalls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
    let pollAttempts = 0;

    const fakeFetch = async (url: string, init: RequestInit = {}) => {
      const method = (init.method || 'GET').toUpperCase();
      if (url.includes('/file-urls/batch')) {
        const parsedBody = JSON.parse(String(init.body || '{}')) as Record<string, unknown>;
        recordedCalls.push({ url, method, body: parsedBody });
        return makeJsonResponse(200, {
          code: 0,
          data: {
            batch_id: 'batch-123',
            file_urls: ['https://mineru.net/upload/signed-1'],
          },
        });
      }
      if (url === 'https://mineru.net/upload/signed-1') {
        recordedCalls.push({ url, method });
        return { ok: true, status: 200 };
      }
      if (url.includes('/extract-results/batch/batch-123')) {
        pollAttempts += 1;
        recordedCalls.push({ url, method });
        if (pollAttempts === 1) {
          return makeJsonResponse(502, 'Bad Gateway');
        }
        if (pollAttempts === 2) {
          throw new TypeError('transient socket reset');
        }
        return makeJsonResponse(200, {
          code: 0,
          data: {
            extract_result: [
              {
                file_name: 'paper.pdf',
                state: 'done',
                full_zip_url: 'https://mineru.net/download/result.zip',
              },
            ],
          },
        });
      }
      if (url === 'https://mineru.net/download/result.zip') {
        recordedCalls.push({ url, method });
        return makeBinaryResponse(200, zipBuffer);
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const commands = createMineruCommands({
      appPaths: { mineruCacheDir: cacheDir },
      pathPolicy: {
        assertReadAllowed() {},
        isWriteAllowed: () => true,
      },
      fetchImpl: fakeFetch,
      dnsLookup: PUBLIC_DNS_LOOKUP,
    });

    const result = await commands.run_mineru_cloud_parse({
      options: {
        pdfPath,
        apiToken: 'token-1234567890',
        enableFormula: true,
        enableTable: false,
        language: 'en',
        modelVersion: 'pipeline',
        isOcr: true,
        pollIntervalMs: 1,
        retryBaseDelayMs: 1,
      },
    });

    assert.equal(result.state, 'done');
    assert.equal(pollAttempts, 3, 'should retry transient 502 and network reset and succeed on 3rd poll');

    const batchCall = recordedCalls.find((call) => call.url.includes('/file-urls/batch'));
    assert.ok(batchCall, 'expected POST /file-urls/batch call');
    assert.equal(batchCall.method, 'POST');
    assert.equal(batchCall.url.includes('?'), false, 'POST /file-urls/batch must not put params in query string');
    assert.equal(batchCall.body?.enable_formula, true);
    assert.equal(batchCall.body?.enable_table, false);
    assert.equal(batchCall.body?.language, 'en');
    assert.equal(batchCall.body?.model_version, 'pipeline');
    const files = batchCall.body?.files as Array<Record<string, unknown>>;
    assert.equal(Array.isArray(files), true);
    assert.equal(files.length, 1);
    assert.equal(files[0].name, 'paper.pdf');
    assert.equal(files[0].is_ocr, true);
    assert.equal('is_ocr' in (batchCall.body ?? {}), false, 'is_ocr should be on files[] entry per MinerU v4 schema');
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('run_mineru_cloud_parse preserves both is_ocr values for VLM requests', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-mineru-vlm-ocr-'));
  try {
    const pdfPath = path.join(tmpDir, 'paper.pdf');
    const cacheDir = path.join(tmpDir, 'cache');
    await fsp.mkdir(cacheDir, { recursive: true });
    await createSamplePdf(pdfPath, 1);
    const zipBuffer = createZipBuffer({
      'content_list_v2.json': JSON.stringify([[{ type: 'paragraph', content: { text: 'Synthetic result' } }]]),
    });
    const batchRequests: Array<Record<string, unknown>> = [];
    let taskIndex = 0;
    const fakeFetch = async (url: string, init: RequestInit = {}) => {
      if (url.includes('/file-urls/batch')) {
        taskIndex += 1;
        batchRequests.push(JSON.parse(String(init.body || '{}')) as Record<string, unknown>);
        return makeJsonResponse(200, {
          code: 0,
          data: {
            batch_id: `vlm-${taskIndex}`,
            file_urls: [`https://mineru.net/upload/vlm-${taskIndex}`],
          },
        });
      }
      if (/https:\/\/mineru\.net\/upload\/vlm-\d+$/.test(url)) return { ok: true, status: 200 };
      if (/\/extract-results\/batch\/vlm-\d+$/.test(url)) {
        return makeJsonResponse(200, {
          code: 0,
          data: {
            extract_result: [{
              file_name: 'paper.pdf',
              state: 'done',
              full_zip_url: `https://mineru.net/download/vlm-${taskIndex}`,
            }],
          },
        });
      }
      if (/https:\/\/mineru\.net\/download\/vlm-\d+$/.test(url)) return makeBinaryResponse(200, zipBuffer);
      throw new Error(`Unexpected URL: ${url}`);
    };
    const commands = createMineruCommands({
      appPaths: { mineruCacheDir: cacheDir },
      pathPolicy: { assertReadAllowed() {}, isWriteAllowed: () => true },
      fetchImpl: fakeFetch,
      dnsLookup: PUBLIC_DNS_LOOKUP,
    });

    for (const isOcr of [true, false]) {
      await commands.run_mineru_cloud_parse({
        options: {
          pdfPath,
          apiToken: 'test-token',
          modelVersion: 'vlm',
          isOcr,
          pollIntervalMs: 1,
          retryBaseDelayMs: 1,
        },
      });
    }
    const values = batchRequests.map((body) => (body.files as Array<Record<string, unknown>>)[0].is_ocr);
    assert.deepEqual(values, [true, false]);
    assert.ok(batchRequests.every((body) => body.model_version === 'vlm'));
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('run_mineru_cloud_parse fails fast on 401/403 during polling without wasting retries', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-mineru-auth-'));
  try {
    const pdfPath = path.join(tmpDir, 'paper.pdf');
    const cacheDir = path.join(tmpDir, 'cache');
    await fsp.mkdir(cacheDir, { recursive: true });
    await createSamplePdf(pdfPath, 1);

    let pollAttempts = 0;
    const fakeFetch = async (url: string) => {
      if (url.includes('/file-urls/batch')) {
        return makeJsonResponse(200, {
          code: 0,
          data: { batch_id: 'batch-auth', file_urls: ['https://mineru.net/upload/signed-auth'] },
        });
      }
      if (url === 'https://mineru.net/upload/signed-auth') {
        return { ok: true, status: 200 };
      }
      if (url.includes('/extract-results/batch/batch-auth')) {
        pollAttempts += 1;
        return makeJsonResponse(401, 'Unauthorized');
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const commands = createMineruCommands({
      appPaths: { mineruCacheDir: cacheDir },
      pathPolicy: { assertReadAllowed() {}, isWriteAllowed: () => true },
      fetchImpl: fakeFetch,
      dnsLookup: PUBLIC_DNS_LOOKUP,
    });

    await assert.rejects(
      commands.run_mineru_cloud_parse({
        options: {
          pdfPath,
          apiToken: 'expired-token-1234',
          pollIntervalMs: 1,
          retryBaseDelayMs: 1,
        },
      }),
      /HTTP 401/,
    );
    assert.equal(pollAttempts, 1, '401 must fail immediately without retrying');
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('run_mineru_cloud_parse cleans up splitWorkDir and extracted_part_* when a split part fails', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-mineru-split-fail-'));
  try {
    const pdfPath = path.join(tmpDir, 'big.pdf');
    const cacheDir = path.join(tmpDir, 'cache');
    await fsp.mkdir(cacheDir, { recursive: true });
    await createSamplePdf(pdfPath, 5);

    const zipBuffer = createZipBuffer({
      'content_list_v2.json': JSON.stringify([[{ type: 'paragraph', content: { text: 'part1' } }]]),
    });

    let batchCount = 0;
    const fakeFetch = async (url: string) => {
      if (url.includes('/file-urls/batch')) {
        batchCount += 1;
        if (batchCount === 2) {
          return makeJsonResponse(500, 'part 2 upstream failure');
        }
        return makeJsonResponse(200, {
          code: 0,
          data: { batch_id: `batch-${batchCount}`, file_urls: [`https://mineru.net/upload/${batchCount}`] },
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
              { state: 'done', full_zip_url: 'https://mineru.net/download/part1.zip' },
            ],
          },
        });
      }
      if (url === 'https://mineru.net/download/part1.zip') {
        return makeBinaryResponse(200, zipBuffer);
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const commands = createMineruCommands({
      appPaths: { mineruCacheDir: cacheDir },
      pathPolicy: { assertReadAllowed() {}, isWriteAllowed: () => true },
      fetchImpl: fakeFetch,
      dnsLookup: PUBLIC_DNS_LOOKUP,
    });

    await assert.rejects(
      commands.run_mineru_cloud_parse({
        options: {
          pdfPath,
          apiToken: 'token-split-test-1234',
          maxPagesPerBatch: 2,
          splitChunkPages: 2,
          pollIntervalMs: 1,
          retryBaseDelayMs: 1,
        },
      }),
      /part 2 upstream failure/,
    );

    const splitTmpRoot = path.join(cacheDir, '.split-tmp');
    const remaining = await fsp.readdir(splitTmpRoot).catch(() => []);
    assert.deepEqual(remaining, [], 'splitWorkDir and extracted_part_* must be removed on failure');
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('run_mineru_cloud_parse runs split parts with controlled concurrency (max 2) when multiple API tokens are configured and preserves merged order', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-mineru-concurrent-'));
  try {
    const pdfPath = path.join(tmpDir, 'multi-part.pdf');
    const cacheDir = path.join(tmpDir, 'cache');
    await fsp.mkdir(cacheDir, { recursive: true });
    await createSamplePdf(pdfPath, 6);

    let inFlight = 0;
    let maxInFlight = 0;
    const partByBatchId = new Map<string, number>();

    const fakeFetch = async (url: string, init: RequestInit = {}) => {
      if (url.includes('/file-urls/batch')) {
        const body = JSON.parse(String(init.body || '{}')) as { files?: Array<{ name?: string }> };
        const fileName = body.files?.[0]?.name || '';
        const match = fileName.match(/part[_-]?0*(\d+)/i);
        const partNumber = match ? Number(match[1]) : 1;
        const batchId = `batch-part-${partNumber}`;
        partByBatchId.set(batchId, partNumber);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        // 让 part 1 稍慢于 part 2，验证乱序完成但最终合并顺序严格为 [part1, part2, part3]
        await new Promise((resolve) => setTimeout(resolve, partNumber === 1 ? 35 : 8));
        return makeJsonResponse(200, {
          code: 0,
          data: {
            batch_id: batchId,
            file_urls: [`https://mineru.net/upload/${batchId}`],
          },
        });
      }
      if (url.startsWith('https://mineru.net/upload/')) {
        return { ok: true, status: 200 };
      }
      if (url.includes('/extract-results/batch/')) {
        const batchId = url.split('/extract-results/batch/')[1];
        return makeJsonResponse(200, {
          code: 0,
          data: {
            extract_result: [
              {
                state: 'done',
                full_zip_url: `https://mineru.net/download/${batchId}.zip`,
              },
            ],
          },
        });
      }
      if (url.startsWith('https://mineru.net/download/')) {
        const match = url.match(/batch-part-(\d+)\.zip/);
        const partNumber = match ? Number(match[1]) : 1;
        inFlight = Math.max(0, inFlight - 1);
        const zip = createZipBuffer({
          'content_list_v2.json': JSON.stringify([
            [{ type: 'paragraph', content: { text: `part-${partNumber}-page-1` } }],
            [{ type: 'paragraph', content: { text: `part-${partNumber}-page-2` } }],
          ]),
          'full.md': `part-${partNumber}`,
        });
        return makeBinaryResponse(200, zip);
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const commands = createMineruCommands({
      appPaths: { mineruCacheDir: cacheDir },
      pathPolicy: { assertReadAllowed() {}, isWriteAllowed: () => true },
      fetchImpl: fakeFetch,
      dnsLookup: PUBLIC_DNS_LOOKUP,
    });

    const result = await commands.run_mineru_cloud_parse({
      options: {
        pdfPath,
        apiToken: 'token-alpha-1111\ntoken-beta-2222\ntoken-gamma-3333',
        maxPagesPerBatch: 2,
        splitChunkPages: 2,
        pollIntervalMs: 1,
        retryBaseDelayMs: 1,
      },
    });

    assert.equal(result.state, 'done');
    assert.equal(maxInFlight, 2, 'multi-key split should run with controlled concurrency capped at 2');
    assert.equal(partByBatchId.size, 3);

    const mergedRaw = await fsp.readFile(result.contentJsonPath, 'utf8');
    const mergedPages = JSON.parse(mergedRaw) as Array<Array<{ content?: { text?: string } }>>;
    const texts = mergedPages.map((page) => page[0]?.content?.text);
    assert.deepEqual(texts, [
      'part-1-page-1',
      'part-1-page-2',
      'part-2-page-1',
      'part-2-page-2',
      'part-3-page-1',
      'part-3-page-2',
    ]);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});


test('cloud parse distinguishes explicit page limits from unrelated errors containing 200', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-mineru-page-limit-'));
  try {
    const pdfPath = path.join(tmpDir, 'paper.pdf');
    await createSamplePdf(pdfPath, 1);
    for (const message of ['upstream status 200 invalid payload', 'error E2001', '200 pages exceeded', '超出200页', 'page count exceeds 200', 'exceeds maximum page count', 'exceeds limit']) {
      const commands = createMineruCommands({
        appPaths: { mineruCacheDir: path.join(tmpDir, 'cache') },
        pathPolicy: { assertReadAllowed() {}, isWriteAllowed: () => true },
        dnsLookup: PUBLIC_DNS_LOOKUP,
        fetchImpl: async (url: string) => {
          if (url.includes('/file-urls/batch')) return makeJsonResponse(200, {
            code: 0, data: { batch_id: 'limit-test', file_urls: ['https://mineru.net/upload/limit-test'] },
          });
          if (url.includes('/upload/')) return { ok: true, status: 200 };
          return makeJsonResponse(200, { code: 0, data: { extract_result: [{ state: 'failed', err_msg: message }] } });
        },
      });
      await assert.rejects(commands.run_mineru_cloud_parse({ options: {
        pdfPath, apiToken: 'token-page-limit-1234', pollIntervalMs: 1, retryBaseDelayMs: 1,
      } }), (error: Error) => {
        if (message.startsWith('upstream') || message.startsWith('error')) assert.equal(error.message, message);
        else assert.match(error.message, /200 页限制/);
        return true;
      });
    }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
