import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import AdmZip from 'adm-zip';
import { mineruApiRequiresToken } from '../src/services/mineru.ts';

const require = createRequire(import.meta.url);
const { createMineruCommands } = require('../electron/backend/mineruCommands.cjs');

/**
 * @param {Record<string, string>} files
 * @returns {Buffer}
 */
function createZipBuffer(files) {
  const archive = new AdmZip();
  for (const [name, content] of Object.entries(files)) {
    archive.addFile(name, Buffer.from(content, 'utf8'));
  }
  return archive.toBuffer();
}

test('self-hosted local MinerU uploads PDF to /file_parse without Authorization and extracts ZIP', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-mineru-local-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));

  const pdfPath = path.join(dir, 'paper.pdf');
  const cacheDir = path.join(dir, 'cache');
  const extractDir = path.join(cacheDir, 'custom-extract');
  await fsp.mkdir(cacheDir, { recursive: true });
  await fsp.writeFile(pdfPath, '%PDF-1.7\nlocal-mineru-test');

  const zipBytes = createZipBuffer({
    'paper/paper_content_list_v2.json': '[[]]',
    'paper/paper.md': 'Parsed local text',
    'paper/images/figure.png': 'figure-bytes',
  });

  /** @type {Array<{ url: string; method: string; hasAuth: boolean; redirect: string | undefined; fields: Record<string, string>; fileText: string }>} */
  const calls = [];

  /** @param {string} url @param {RequestInit} init */
  const fakeFetch = async (url, init = {}) => {
    const form = /** @type {FormData} */ (init.body);
    const fileEntry = /** @type {File} */ (form.get('files'));
    calls.push({
      url,
      method: String(init.method || ''),
      hasAuth: new Headers(init.headers).has('authorization'),
      redirect: init.redirect,
      fields: {
        backend: String(form.get('backend')),
        parse_method: String(form.get('parse_method')),
        lang_list: String(form.get('lang_list')),
        formula_enable: String(form.get('formula_enable')),
        table_enable: String(form.get('table_enable')),
        return_md: String(form.get('return_md')),
        return_middle_json: String(form.get('return_middle_json')),
        return_content_list: String(form.get('return_content_list')),
        return_images: String(form.get('return_images')),
        response_format_zip: String(form.get('response_format_zip')),
      },
      fileText: await fileEntry.text(),
    });
    return new Response(new Uint8Array(zipBytes), {
      status: 200,
      headers: {
        'content-type': 'application/zip',
        'x-mineru-task-id': 'local-task-42',
      },
    });
  };

  const commands = createMineruCommands({
    appPaths: { mineruCacheDir: cacheDir },
    pathPolicy: { assertReadAllowed() {}, isWriteAllowed: () => true },
    fetchImpl: fakeFetch,
  });

  const ocrResult = await commands.run_mineru_cloud_parse({
    options: {
      apiBaseUrl: 'http://127.0.0.1:8000/',
      pdfPath,
      extractDir,
      isOcr: true,
      language: 'en',
      enableFormula: true,
      enableTable: false,
    },
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:8000/file_parse');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].hasAuth, false);
  assert.equal(calls[0].redirect, 'error');
  assert.deepEqual(calls[0].fields, {
    backend: 'pipeline',
    parse_method: 'ocr',
    lang_list: 'en',
    formula_enable: 'true',
    table_enable: 'false',
    return_md: 'true',
    return_middle_json: 'true',
    return_content_list: 'true',
    return_images: 'true',
    response_format_zip: 'true',
  });
  assert.equal(calls[0].fileText, '%PDF-1.7\nlocal-mineru-test');

  assert.equal(ocrResult.batchId, 'local-task-42');
  assert.equal(ocrResult.state, 'done');
  assert.equal(ocrResult.fullZipUrl, '');
  assert.equal(ocrResult.contentJsonText, '[[]]');
  assert.equal(ocrResult.markdownText, 'Parsed local text');
  assert.equal(path.resolve(ocrResult.assetRootDir), path.resolve(extractDir));
  assert.equal(
    await fsp.readFile(path.join(ocrResult.assetRootDir, 'paper', 'images', 'figure.png'), 'utf8'),
    'figure-bytes',
  );

  // Also verify trailing /file_parse is normalized and isOcr=false maps to parse_method=auto.
  const autoResult = await commands.run_mineru_cloud_parse({
    options: {
      apiBaseUrl: 'http://192.168.1.50:8000/file_parse',
      pdfPath,
      isOcr: false,
    },
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, 'http://192.168.1.50:8000/file_parse');
  assert.equal(calls[1].hasAuth, false);
  assert.equal(calls[1].fields.parse_method, 'auto');
  assert.equal(autoResult.state, 'done');
});

test('official cloud and /api/v4 endpoints still reject empty API tokens without issuing fetch', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-mineru-token-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));

  const pdfPath = path.join(dir, 'paper.pdf');
  const cacheDir = path.join(dir, 'cache');
  await fsp.mkdir(cacheDir, { recursive: true });
  await fsp.writeFile(pdfPath, '%PDF-1.7');

  let fetchCalls = 0;
  const commands = createMineruCommands({
    appPaths: { mineruCacheDir: cacheDir },
    pathPolicy: { assertReadAllowed() {}, isWriteAllowed: () => true },
    fetchImpl: async () => {
      fetchCalls += 1;
      throw new Error('fetch must not be called when token is missing');
    },
  });

  for (const apiBaseUrl of [undefined, '', 'https://mineru.net/api/v4', 'http://127.0.0.1:8000/api/v4']) {
    await assert.rejects(
      commands.run_mineru_cloud_parse({
        options: {
          pdfPath,
          ...(apiBaseUrl !== undefined ? { apiBaseUrl } : {}),
        },
      }),
      /MinerU API Token cannot be empty/,
    );
  }
  assert.equal(fetchCalls, 0);
});

test('disallowed public hosts and metadata IPs are still blocked by isAllowedMineruEndpoint SSRF guard', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-mineru-ssrf-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));

  const pdfPath = path.join(dir, 'paper.pdf');
  const cacheDir = path.join(dir, 'cache');
  await fsp.mkdir(cacheDir, { recursive: true });
  await fsp.writeFile(pdfPath, '%PDF-1.7');

  let fetchCalls = 0;
  const commands = createMineruCommands({
    appPaths: { mineruCacheDir: cacheDir },
    pathPolicy: { assertReadAllowed() {}, isWriteAllowed: () => true },
    fetchImpl: async () => {
      fetchCalls += 1;
      throw new Error('fetch must not be called for blocked endpoints');
    },
  });

  for (const blockedUrl of [
    'https://evil.example.com',
    'https://evil.example.com/file_parse',
    'http://169.254.169.254/latest/meta-data/',
    'http://user:pass@127.0.0.1:8000',
  ]) {
    await assert.rejects(
      commands.run_mineru_cloud_parse({
        options: {
          apiBaseUrl: blockedUrl,
          pdfPath,
        },
      }),
      /MinerU API endpoint is not allowed/,
    );
  }
  assert.equal(fetchCalls, 0);
});

test('local MinerU rejects non-ZIP responses and ZIP responses exceeding maxZipDownloadBytes', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-mineru-zip-guard-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));

  const pdfPath = path.join(dir, 'paper.pdf');
  const cacheDir = path.join(dir, 'cache');
  await fsp.mkdir(cacheDir, { recursive: true });
  await fsp.writeFile(pdfPath, '%PDF-1.7');

  const nonZipCommands = createMineruCommands({
    appPaths: { mineruCacheDir: cacheDir },
    pathPolicy: { assertReadAllowed() {}, isWriteAllowed: () => true },
    fetchImpl: async () => new Response('{"error":"not a zip"}', { status: 200 }),
  });

  await assert.rejects(
    nonZipCommands.run_mineru_cloud_parse({
      options: { apiBaseUrl: 'http://127.0.0.1:8000', pdfPath },
    }),
    /did not return the requested ZIP archive/,
  );

  const zipBytes = createZipBuffer({ 'full.md': 'x'.repeat(256) });
  const oversizeCommands = createMineruCommands({
    appPaths: { mineruCacheDir: cacheDir },
    pathPolicy: { assertReadAllowed() {}, isWriteAllowed: () => true },
    fetchImpl: async () => new Response(new Uint8Array(zipBytes), { status: 200 }),
  });

  await assert.rejects(
    oversizeCommands.run_mineru_cloud_parse({
      options: { apiBaseUrl: 'http://127.0.0.1:8000', pdfPath, maxZipDownloadBytes: 16 },
    }),
    { code: 'HTTP_RESPONSE_TOO_LARGE' },
  );
});

test('mineruApiRequiresToken distinguishes official cloud and /api/v4 from self-hosted local/LAN URLs', () => {
  assert.equal(mineruApiRequiresToken(''), true);
  assert.equal(mineruApiRequiresToken('   '), true);
  assert.equal(mineruApiRequiresToken(undefined), true);
  assert.equal(mineruApiRequiresToken(null), true);
  assert.equal(mineruApiRequiresToken('https://mineru.net/api/v4'), true);
  assert.equal(mineruApiRequiresToken('https://mineru.net'), true);
  assert.equal(mineruApiRequiresToken('https://api.mineru.net/custom'), true);
  assert.equal(mineruApiRequiresToken('http://127.0.0.1:8000/api/v4'), true);
  assert.equal(mineruApiRequiresToken('http://127.0.0.1:8000/api/v4/'), true);
  assert.equal(mineruApiRequiresToken('not a url'), true);

  assert.equal(mineruApiRequiresToken('http://127.0.0.1:8000'), false);
  assert.equal(mineruApiRequiresToken('http://127.0.0.1:8000/'), false);
  assert.equal(mineruApiRequiresToken('http://127.0.0.1:8000/file_parse'), false);
  assert.equal(mineruApiRequiresToken('http://localhost:8000'), false);
  assert.equal(mineruApiRequiresToken('http://192.168.1.50:8000'), false);
  assert.equal(mineruApiRequiresToken('http://mineru-box.local:8000'), false);
});
