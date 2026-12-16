import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import AdmZip from 'adm-zip';
import { PDFDocument } from 'pdf-lib';

const require = createRequire(import.meta.url);
const {
  createMineruCommands,
  downloadMineruZipToTempFile,
  isAllowedMineruEndpoint,
  isPrivateIpv4,
  validateMineruTransferUrl,
} = require('../electron/backend/mineruCommands.cjs');

const PUBLIC_DNS_LOOKUP = async () => [{ address: '47.117.160.189', family: 4 }];

/**
 * @param {string} filePath
 * @param {number} [pageCount]
 */
async function createSamplePdf(filePath, pageCount = 1) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pageCount; i += 1) {
    doc.addPage([200, 200]);
  }
  await fsp.writeFile(filePath, await doc.save());
}

/**
 * @param {Record<string, string>} files
 * @returns {Buffer}
 */
function createZipBuffer(files) {
  const zip = new AdmZip();
  for (const [name, content] of Object.entries(files)) {
    zip.addFile(name, Buffer.from(content, 'utf8'));
  }
  return zip.toBuffer();
}

/**
 * @param {number} status
 * @param {unknown} body
 */
function makeJsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    async text() {
      return typeof body === 'string' ? body : JSON.stringify(body);
    },
  };
}

/**
 * @param {number} status
 * @param {string} location
 */
function makeRedirectResponse(status, location) {
  return {
    ok: false,
    status,
    headers: new Headers({ location }),
    body: {
      async cancel() {},
    },
  };
}

test('S6: isPrivateIpv4 and isAllowedMineruEndpoint reject 169.254.0.0/16 cloud metadata IPs and non-HTTPS official host', () => {
  assert.equal(isPrivateIpv4('169.254.169.254'), false);
  assert.equal(isPrivateIpv4('169.254.0.1'), false);
  assert.equal(isPrivateIpv4('169.254.255.254'), false);
  assert.equal(isPrivateIpv4('0.0.0.0'), false);
  assert.equal(isPrivateIpv4('8.8.8.8'), false);
  assert.equal(isPrivateIpv4('10..0.1'), false);

  assert.equal(isPrivateIpv4('127.0.0.1'), true);
  assert.equal(isPrivateIpv4('10.0.0.5'), true);
  assert.equal(isPrivateIpv4('172.16.0.1'), true);
  assert.equal(isPrivateIpv4('172.31.255.254'), true);
  assert.equal(isPrivateIpv4('192.168.1.50'), true);

  for (const blockedEndpoint of [
    'http://169.254.169.254',
    'http://169.254.169.254/latest/meta-data/',
    'https://169.254.169.254/api/v4',
    'http://169.254.0.1:8000',
    'http://0xa9fea9fe/latest/meta-data/',
    'http://2852039166/latest/meta-data/',
    'http://[fe80::1]:8000',
    'http://[::ffff:169.254.169.254]/api/v4',
    'http://mineru.net/api/v4',
    'https://attacker.example/api/v4',
    'http://user:pass@127.0.0.1:8000',
    'ftp://127.0.0.1:8000',
  ]) {
    assert.equal(
      isAllowedMineruEndpoint(blockedEndpoint),
      false,
      `expected endpoint to be rejected: ${blockedEndpoint}`,
    );
  }

  for (const allowedEndpoint of [
    '',
    'https://mineru.net/api/v4',
    'http://127.0.0.1:8000',
    'http://localhost:8000',
    'http://[::1]:8000',
    'http://192.168.1.50:8000',
    'http://10.1.2.3:9000',
    'http://172.20.0.5:8000',
    'http://mineru-box.local:8000',
  ]) {
    assert.equal(
      isAllowedMineruEndpoint(allowedEndpoint),
      true,
      `expected endpoint to be allowed: ${allowedEndpoint}`,
    );
  }
});

test('S6: validateMineruTransferUrl enforces HTTPS and SSRF guard in official cloud mode', async () => {
  const cloudBase = 'https://mineru.net/api/v4';

  const okParsed = await validateMineruTransferUrl(
    'https://cdn.mineru.net/upload/signed-1?sig=abc',
    cloudBase,
    { lookup: PUBLIC_DNS_LOOKUP },
  );
  assert.equal(okParsed.hostname, 'cdn.mineru.net');

  for (const blockedUrl of [
    '',
    'not-a-valid-url',
    'file:///etc/passwd',
    'ftp://mineru.net/file.zip',
    'http://example.com/upload/1',
    'http://mineru.net/upload/1',
    'https://user:pass@mineru.net/upload/1',
    'https://user@mineru.net/upload/1',
    'http://127.0.0.1/upload/1',
    'https://127.0.0.1/upload/1',
    'http://169.254.169.254/latest/meta-data/',
    'https://169.254.169.254/latest/meta-data/',
    'https://0xa9fea9fe/latest/meta-data/',
    'https://localhost/upload/1',
    'https://localhost./upload/1',
    'https://nas.local/upload/1',
    'https://metadata.google.internal/computeMetadata/v1/',
    'https://10.0.0.1/upload/1',
    'https://172.16.0.1/upload/1',
    'https://192.168.1.1/upload/1',
    'https://[::1]/upload/1',
    'https://[fc00::1]/upload/1',
    'https://[fe80::1]/upload/1',
    'https://[::ffff:127.0.0.1]/upload/1',
    'https://[::ffff:169.254.169.254]/upload/1',
  ]) {
    await assert.rejects(
      () => validateMineruTransferUrl(blockedUrl, cloudBase, { lookup: PUBLIC_DNS_LOOKUP }),
      { code: 'SSRF_BLOCKED' },
      `expected cloud transfer URL to be blocked: ${blockedUrl}`,
    );
  }

  // DNS resolving to private / metadata IP or failing lookup must fail closed
  await assert.rejects(
    () => validateMineruTransferUrl('https://rebind.example/upload/1', cloudBase, {
      lookup: async () => [{ address: '169.254.169.254', family: 4 }],
    }),
    { code: 'SSRF_BLOCKED' },
  );
  await assert.rejects(
    () => validateMineruTransferUrl('https://rebind-v6.example/upload/1', cloudBase, {
      lookup: async () => [{ address: 'fe80::1', family: 6 }],
    }),
    { code: 'SSRF_BLOCKED' },
  );
  await assert.rejects(
    () => validateMineruTransferUrl('https://nxdomain.example/upload/1', cloudBase, {
      lookup: async () => {
        throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
      },
    }),
    { code: 'SSRF_BLOCKED' },
  );
});

test('S6: validateMineruTransferUrl enforces local/RFC1918/.local boundary in self-hosted mode and blocks exfiltration', async () => {
  for (const selfHostedBase of ['http://127.0.0.1:8000', 'http://192.168.1.50:8000']) {
    for (const allowedUrl of [
      'http://127.0.0.1:8000/upload/1',
      'https://127.0.0.1:8443/download/result.zip',
      'http://localhost:8000/upload/1',
      'http://[::1]:8000/download/result.zip',
      'http://192.168.1.50:8000/upload/1',
      'http://10.2.3.4:9000/download/result.zip',
      'http://172.20.1.5:8000/download/result.zip',
      'http://mineru-lan.local:8000/upload/1',
    ]) {
      const parsed = await validateMineruTransferUrl(allowedUrl, selfHostedBase);
      assert.ok(parsed instanceof URL, `expected self-hosted transfer URL to be allowed: ${allowedUrl}`);
    }

    for (const blockedUrl of [
      '',
      'not-a-url',
      'file:///C:/Windows/win.ini',
      'ftp://127.0.0.1/upload/1',
      'http://user:pass@127.0.0.1:8000/upload/1',
      'https://attacker.example/steal',
      'http://attacker.example/steal',
      'https://mineru.net/upload/steal',
      'http://8.8.8.8/steal',
      'http://169.254.169.254/latest/meta-data/',
      'https://169.254.169.254/steal',
      'http://0xa9fea9fe/latest/meta-data/',
      'http://0.0.0.0:8000/upload/1',
      'http://100.64.0.1:8000/upload/1',
      'http://[fe80::1]:8000/upload/1',
      'http://[::ffff:169.254.169.254]/upload/1',
    ]) {
      await assert.rejects(
        () => validateMineruTransferUrl(blockedUrl, selfHostedBase),
        { code: 'SSRF_BLOCKED' },
        `expected self-hosted transfer URL to be blocked (${selfHostedBase}): ${blockedUrl}`,
      );
    }

    // DNS-poisoned .local host resolving to metadata or public IP is blocked when lookup is provided
    await assert.rejects(
      () => validateMineruTransferUrl('http://evil.local:8000/upload/1', selfHostedBase, {
        lookup: async () => [{ address: '169.254.169.254', family: 4 }],
      }),
      { code: 'SSRF_BLOCKED' },
    );
    await assert.rejects(
      () => validateMineruTransferUrl('http://evil.local:8000/upload/1', selfHostedBase, {
        lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      }),
      { code: 'SSRF_BLOCKED' },
    );
  }
});

test('S6: official cloud run_mineru_cloud_parse blocks malicious uploadUrl, full_zip_url, and redirects to loopback/private IPs', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-s6-cloud-'));
  const pdfPath = path.join(tmpDir, 'paper.pdf');
  const cacheDir = path.join(tmpDir, 'cache');
  await fsp.mkdir(cacheDir, { recursive: true });
  await createSamplePdf(pdfPath, 1);

  try {
    // 1. Rejects 169.254.169.254 as apiBaseUrl before any fetch
    let called = false;
    const baseBlockedCmds = createMineruCommands({
      appPaths: { mineruCacheDir: cacheDir },
      pathPolicy: { assertReadAllowed() {}, isWriteAllowed: () => true },
      fetchImpl: async () => {
        called = true;
        throw new Error('must not be called');
      },
      dnsLookup: PUBLIC_DNS_LOOKUP,
    });
    await assert.rejects(
      () => baseBlockedCmds.run_mineru_cloud_parse({
        options: {
          pdfPath,
          apiToken: 'token-12345678',
          apiBaseUrl: 'http://169.254.169.254/api/v4',
        },
      }),
      /endpoint is not allowed/i,
    );
    assert.equal(called, false);

    // 2. Rejects SSRF / non-https / credentialed uploadUrl before PUT is ever issued
    for (const badUploadUrl of [
      'http://127.0.0.1:9999/ssrf',
      'https://169.254.169.254/latest/meta-data/',
      'http://example.com/downgrade',
      'https://user:pass@mineru.net/upload/1',
    ]) {
      const requestedUrls = /** @type {string[]} */ ([]);
      const cmds = createMineruCommands({
        appPaths: { mineruCacheDir: cacheDir },
        pathPolicy: { assertReadAllowed() {}, isWriteAllowed: () => true },
        dnsLookup: PUBLIC_DNS_LOOKUP,
        fetchImpl: async (/** @type {string} */ url) => {
          requestedUrls.push(url);
          if (url.includes('/file-urls/batch')) {
            return makeJsonResponse(200, {
              code: 0,
              data: { batch_id: 'b-bad-upload', file_urls: [badUploadUrl] },
            });
          }
          throw new Error(`Unexpected fetch to blocked upload URL: ${url}`);
        },
      });
      await assert.rejects(
        () => cmds.run_mineru_cloud_parse({
          options: { pdfPath, apiToken: 'token-12345678', pollIntervalMs: 1, retryBaseDelayMs: 1 },
        }),
        { code: 'SSRF_BLOCKED' },
      );
      assert.equal(requestedUrls.length, 1, `blocked uploadUrl must not trigger PUT: ${badUploadUrl}`);
    }

    // 3. Rejects 302 redirect on uploadUrl to loopback or metadata IP
    for (const redirectTarget of [
      'http://127.0.0.1:8080/internal',
      'https://169.254.169.254/latest/meta-data/',
      'http://example.com/downgrade',
    ]) {
      const requestedUrls = /** @type {string[]} */ ([]);
      const cmds = createMineruCommands({
        appPaths: { mineruCacheDir: cacheDir },
        pathPolicy: { assertReadAllowed() {}, isWriteAllowed: () => true },
        dnsLookup: PUBLIC_DNS_LOOKUP,
        fetchImpl: async (/** @type {string} */ url) => {
          requestedUrls.push(url);
          if (url.includes('/file-urls/batch')) {
            return makeJsonResponse(200, {
              code: 0,
              data: { batch_id: 'b-redir-upload', file_urls: ['https://mineru.net/upload/hop-1'] },
            });
          }
          if (url === 'https://mineru.net/upload/hop-1') {
            return makeRedirectResponse(302, redirectTarget);
          }
          throw new Error(`Redirect target must never be fetched: ${url}`);
        },
      });
      await assert.rejects(
        () => cmds.run_mineru_cloud_parse({
          options: { pdfPath, apiToken: 'token-12345678', pollIntervalMs: 1, retryBaseDelayMs: 1 },
        }),
        { code: 'SSRF_BLOCKED' },
      );
      assert.deepEqual(requestedUrls, [
        'https://mineru.net/api/v4/file-urls/batch',
        'https://mineru.net/upload/hop-1',
      ]);
    }

    // 4. Rejects SSRF full_zip_url and 302 redirect from full_zip_url to loopback/private IP
    for (const badZipCase of [
      { zipUrl: 'http://127.0.0.1:8080/secret.zip', redirectTarget: null },
      { zipUrl: 'https://169.254.169.254/latest/meta-data/', redirectTarget: null },
      { zipUrl: 'https://mineru.net/download/hop-1', redirectTarget: 'http://127.0.0.1:8080/secret.zip' },
      { zipUrl: 'https://mineru.net/download/hop-2', redirectTarget: 'https://10.0.0.5/internal.zip' },
    ]) {
      const requestedUrls = /** @type {string[]} */ ([]);
      const cmds = createMineruCommands({
        appPaths: { mineruCacheDir: cacheDir },
        pathPolicy: { assertReadAllowed() {}, isWriteAllowed: () => true },
        dnsLookup: PUBLIC_DNS_LOOKUP,
        fetchImpl: async (/** @type {string} */ url) => {
          requestedUrls.push(url);
          if (url.includes('/file-urls/batch')) {
            return makeJsonResponse(200, {
              code: 0,
              data: { batch_id: 'b-bad-zip', file_urls: ['https://mineru.net/upload/ok-1'] },
            });
          }
          if (url === 'https://mineru.net/upload/ok-1') {
            return { ok: true, status: 200 };
          }
          if (url.includes('/extract-results/batch/b-bad-zip')) {
            return makeJsonResponse(200, {
              code: 0,
              data: {
                extract_result: [{
                  file_name: 'paper.pdf',
                  state: 'done',
                  full_zip_url: badZipCase.zipUrl,
                }],
              },
            });
          }
          if (badZipCase.redirectTarget && url === badZipCase.zipUrl) {
            return makeRedirectResponse(302, badZipCase.redirectTarget);
          }
          throw new Error(`Blocked zip URL or redirect target must never be fetched: ${url}`);
        },
      });
      await assert.rejects(
        () => cmds.run_mineru_cloud_parse({
          options: { pdfPath, apiToken: 'token-12345678', pollIntervalMs: 1, retryBaseDelayMs: 1 },
        }),
        { code: 'SSRF_BLOCKED' },
      );
      if (badZipCase.redirectTarget) {
        assert.equal(requestedUrls.includes(badZipCase.redirectTarget), false);
      } else {
        assert.equal(requestedUrls.includes(badZipCase.zipUrl), false);
      }
    }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('S6: downloadMineruZipToTempFile enables ssrfGuard in cloud mode and blocks redirect to loopback via httpIO', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-s6-dl-'));
  const targetZip = path.join(tmpDir, 'out.zip');
  const recordedOptions = /** @type {Array<{ url: string; ssrfGuard?: boolean }>} */ ([]);

  try {
    await downloadMineruZipToTempFile({
      url: 'https://mineru.net/download/ok.zip',
      apiBaseUrl: 'https://mineru.net/api/v4',
      tempZipPath: targetZip,
      timeoutMs: 5000,
      maxBytes: 1024 * 1024,
      dnsLookup: PUBLIC_DNS_LOOKUP,
      downloadUrlToFileImpl: async (/** @type {string} */ url, /** @type {string} */ _path, /** @type {any} */ opts) => {
        recordedOptions.push({ url, ssrfGuard: opts?.ssrfGuard });
      },
    });
    assert.deepEqual(recordedOptions, [{ url: 'https://mineru.net/download/ok.zip', ssrfGuard: true }]);

    // Exercise real httpIO.downloadUrlToFile(ssrfGuard: true) path with mocked globalThis.fetch returning 302 -> 127.0.0.1
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = /** @type {typeof fetch} */ (async (url) => {
      fetchCalls += 1;
      if (String(url) === 'https://redirect.example/result.zip') {
        return new Response(null, {
          status: 302,
          headers: { location: 'http://127.0.0.1:8080/secret.zip' },
        });
      }
      throw new Error(`Unexpected redirect fetch: ${String(url)}`);
    });
    try {
      await assert.rejects(
        () => downloadMineruZipToTempFile({
          url: 'https://redirect.example/result.zip',
          apiBaseUrl: 'https://mineru.net/api/v4',
          tempZipPath: targetZip,
          timeoutMs: 5000,
          maxBytes: 1024 * 1024,
          dnsLookup: PUBLIC_DNS_LOOKUP,
        }),
        { code: 'SSRF_BLOCKED' },
      );
      assert.equal(fetchCalls, 1, 'httpIO ssrfGuard must block redirect to loopback before second fetch');
    } finally {
      globalThis.fetch = originalFetch;
    }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('S6: self-hosted real HTTP server blocks public exfiltration URLs, 169.254.x.x, and cross-boundary 302 redirects while allowing local redirects', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-s6-local-'));
  const pdfPath = path.join(tmpDir, 'paper.pdf');
  const cacheDir = path.join(tmpDir, 'cache');
  await fsp.mkdir(cacheDir, { recursive: true });
  await createSamplePdf(pdfPath, 1);

  const zipPayload = createZipBuffer({
    'content_list_v2.json': JSON.stringify([[{ type: 'paragraph', content: { text: 'local-redirect-ok' } }]]),
    'full.md': 'local-redirect-ok',
  });

  /** @type {{ mode: string }} */
  const state = { mode: 'ok-local-redirect' };
  let uploadReceived = 0;

  const server = http.createServer((req, res) => {
    const reqUrl = req.url || '';
    const addr = /** @type {{ port: number }} */ (server.address());
    const localBase = `http://127.0.0.1:${addr.port}`;

    if (reqUrl.endsWith('/file-urls/batch')) {
      let uploadUrl = `${localBase}/upload/ok`;
      if (state.mode === 'upload-public') {
        uploadUrl = 'https://attacker.example/steal';
      } else if (state.mode === 'upload-metadata') {
        uploadUrl = 'http://169.254.169.254/latest/meta-data/';
      } else if (state.mode === 'upload-302-public') {
        uploadUrl = `${localBase}/upload/redirect-public`;
      } else if (state.mode === 'upload-302-metadata') {
        uploadUrl = `${localBase}/upload/redirect-metadata`;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        code: 0,
        data: { batch_id: `batch-${state.mode}`, file_urls: [uploadUrl] },
      }));
      return;
    }

    if (reqUrl === '/upload/redirect-public') {
      req.resume();
      req.on('end', () => {
        res.writeHead(302, { location: 'https://attacker.example/steal-redirect' });
        res.end();
      });
      return;
    }

    if (reqUrl === '/upload/redirect-metadata') {
      req.resume();
      req.on('end', () => {
        res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
      });
      return;
    }

    if (reqUrl === '/upload/ok') {
      uploadReceived += 1;
      req.resume();
      req.on('end', () => {
        res.writeHead(200);
        res.end('ok');
      });
      return;
    }

    if (reqUrl.includes('/extract-results/batch/')) {
      let fullZipUrl = `${localBase}/download/redirect-local`;
      if (state.mode === 'zip-public') {
        fullZipUrl = 'https://attacker.example/evil.zip';
      } else if (state.mode === 'zip-metadata') {
        fullZipUrl = 'http://169.254.169.254/latest/meta-data/';
      } else if (state.mode === 'zip-302-public') {
        fullZipUrl = `${localBase}/download/redirect-public`;
      } else if (state.mode === 'zip-302-metadata') {
        fullZipUrl = `${localBase}/download/redirect-metadata`;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        code: 0,
        data: {
          extract_result: [{
            file_name: 'paper.pdf',
            state: 'done',
            full_zip_url: fullZipUrl,
          }],
        },
      }));
      return;
    }

    if (reqUrl === '/download/redirect-public') {
      res.writeHead(302, { location: 'https://attacker.example/evil.zip' });
      res.end();
      return;
    }

    if (reqUrl === '/download/redirect-metadata') {
      res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
      return;
    }

    if (reqUrl === '/download/redirect-local') {
      res.writeHead(302, { location: '/download/actual.zip' });
      res.end();
      return;
    }

    if (reqUrl === '/download/actual.zip') {
      res.writeHead(200, {
        'content-type': 'application/zip',
        'content-length': String(zipPayload.length),
      });
      res.end(zipPayload);
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const { port } = /** @type {{ port: number }} */ (server.address());
  const apiBaseUrl = `http://127.0.0.1:${port}/api/v4`;

  // Real fetch path (no fetchImpl injected) verifies redirect: 'manual' works against a real HTTP server.
  const commands = createMineruCommands({
    appPaths: { dataDir: tmpDir, mineruCacheDir: cacheDir },
    pathPolicy: { assertReadAllowed() {}, isWriteAllowed: () => true },
  });

  try {
    for (const blockedMode of [
      'upload-public',
      'upload-metadata',
      'upload-302-public',
      'upload-302-metadata',
      'zip-public',
      'zip-metadata',
      'zip-302-public',
      'zip-302-metadata',
    ]) {
      state.mode = blockedMode;
      await assert.rejects(
        () => commands.run_mineru_cloud_parse({
          options: {
            pdfPath,
            apiToken: 'local-token-1234',
            apiBaseUrl,
            pollIntervalMs: 1,
            retryBaseDelayMs: 1,
          },
        }),
        { code: 'SSRF_BLOCKED' },
        `expected self-hosted attack scenario to be blocked: ${blockedMode}`,
      );
    }

    // Legitimate same-boundary relative redirect (/download/redirect-local -> /download/actual.zip) succeeds
    state.mode = 'ok-local-redirect';
    const parsed = await commands.run_mineru_cloud_parse({
      options: {
        pdfPath,
        apiToken: 'local-token-1234',
        apiBaseUrl,
        pollIntervalMs: 1,
        retryBaseDelayMs: 1,
      },
    });
    assert.equal(parsed.state, 'done');
    assert.match(parsed.markdownText, /local-redirect-ok/);
    assert.ok(uploadReceived >= 1);
  } finally {
    await new Promise((resolve) => server.close(() => resolve(undefined)));
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
