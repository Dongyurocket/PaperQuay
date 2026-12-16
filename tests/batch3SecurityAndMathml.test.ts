import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import katex from 'katex';

import {
  extractStructuredTableTranslationPayload,
} from '../src/utils/tableTranslation.ts';

const require = createRequire(import.meta.url);
const AdmZip = require('adm-zip');
const { createZoteroCommands } = require('../electron/backend/zoteroCommands.cjs');
const { createPathPolicy } = require('../electron/backend/pathPolicy.cjs');
const { createFileCommands } = require('../electron/backend/fileCommands.cjs');
const { readZipWithAdm } = require('../electron/backend/utils.cjs');
const { assertSafeRemoteUrl, isPrivateOrReservedIp, sanitizeDownloadHeaders } = require('../electron/backend/httpIO.cjs');
const { ensureRetainPdfRunning, createRetainPdfIntegration } = require('../electron/backend/retainPdfIntegration.cjs');
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');

test('A3: zotero_list_local_library_items and zotero_list_local_collection_items await async queries before approving PDF read paths', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'paperquay-a3-zotero-'));
  const dataDir = path.join(root, 'PaperQuay');
  const zoteroDir = path.join(root, 'Zotero');
  const storageDir = path.join(zoteroDir, 'storage', 'ATTKEY1');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(storageDir, { recursive: true });
  const pdfPath = path.join(storageDir, 'demo.pdf');
  writeFileSync(pdfPath, '%PDF-1.7\n', 'utf8');

  const dbPath = path.join(zoteroDir, 'zotero.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE itemTypes (itemTypeID INTEGER PRIMARY KEY, typeName TEXT);
    CREATE TABLE items (itemID INTEGER PRIMARY KEY, itemTypeID INTEGER, key TEXT, dateAdded TEXT, dateModified TEXT);
    CREATE TABLE deletedItems (itemID INTEGER PRIMARY KEY);
    CREATE TABLE fields (fieldID INTEGER PRIMARY KEY, fieldName TEXT);
    CREATE TABLE itemDataValues (valueID INTEGER PRIMARY KEY, value TEXT);
    CREATE TABLE itemData (itemID INTEGER, fieldID INTEGER, valueID INTEGER);
    CREATE TABLE itemAttachments (itemID INTEGER PRIMARY KEY, parentItemID INTEGER, linkMode INTEGER, contentType TEXT, path TEXT);
    CREATE TABLE creators (creatorID INTEGER PRIMARY KEY, firstName TEXT, lastName TEXT);
    CREATE TABLE itemCreators (itemID INTEGER, creatorID INTEGER, orderIndex INTEGER);
    CREATE TABLE collections (collectionID INTEGER PRIMARY KEY, collectionName TEXT, parentCollectionID INTEGER, key TEXT);
    CREATE TABLE collectionItems (collectionID INTEGER, itemID INTEGER);

    INSERT INTO itemTypes VALUES (1, 'journalArticle'), (2, 'attachment');
    INSERT INTO items VALUES (10, 1, 'PARENT1', '2025-01-01', '2025-01-01'), (11, 2, 'ATTKEY1', '2025-01-01', '2025-01-01');
    INSERT INTO fields VALUES (1, 'title');
    INSERT INTO itemDataValues VALUES (1, 'Async Auth Paper');
    INSERT INTO itemData VALUES (10, 1, 1);
    INSERT INTO itemAttachments VALUES (11, 10, 0, 'application/pdf', 'storage:demo.pdf');
    INSERT INTO collections VALUES (100, 'Aero', NULL, 'COLL1');
    INSERT INTO collectionItems VALUES (100, 10);
  `);
  db.close();

  const policy1 = createPathPolicy({
    appPaths: { dataDir, mineruCacheDir: path.join(dataDir, '.mineru-cache') },
    store: { loadSettings: () => ({}) },
  });
  const policy2 = createPathPolicy({
    appPaths: { dataDir, mineruCacheDir: path.join(dataDir, '.mineru-cache') },
    store: { loadSettings: () => ({}) },
  });

  try {
    policy1.approveZoteroDirectory(zoteroDir);
    policy2.approveZoteroDirectory(zoteroDir);
    assert.equal(policy1.isReadAllowed(pdfPath), false);
    const cmds1 = createZoteroCommands({ appPaths: { dataDir }, pathPolicy: policy1 });
    const libItems = await cmds1.zotero_list_local_library_items({ options: { dataDir: zoteroDir } });
    assert.equal(libItems.length, 1);
    assert.equal(path.basename(libItems[0].localPdfPath), path.basename(pdfPath));
    assert.equal(policy1.isReadAllowed(pdfPath), true, 'library local PDF must be approved after awaiting');
    assert.equal(policy1.isWriteAllowed(path.join(storageDir, 'sibling.pdf')), false, 'sibling PDF write must stay blocked');

    assert.equal(policy2.isReadAllowed(pdfPath), false);
    const cmds2 = createZoteroCommands({ appPaths: { dataDir }, pathPolicy: policy2 });
    const colItems = await cmds2.zotero_list_local_collection_items({
      options: { dataDir: zoteroDir, collectionKey: 'COLL1' },
    });
    assert.equal(colItems.length, 1);
    assert.equal(policy2.isReadAllowed(pdfPath), true, 'collection local PDF must be approved after awaiting');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('A4: readZipWithAdm rejects zip bombs with forged header.size=0 and cleans partial writes on failure', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'paperquay-a4-zip-'));
  try {
    // 1. Forged header.size = 0 on deflated payload (would bypass adm-zip maxOutputLength).
    const zip1 = new AdmZip();
    zip1.addFile('a.txt', Buffer.alloc(600, 65));
    for (const entry of zip1.getEntries()) {
      entry.header.method = 8;
    }
    const forgedZeroBuf = Buffer.from(zip1.toBuffer());
    for (let i = 0; i <= forgedZeroBuf.length - 30; i += 1) {
      if (forgedZeroBuf[i] === 0x50 && forgedZeroBuf[i + 1] === 0x4b && forgedZeroBuf[i + 2] === 0x03 && forgedZeroBuf[i + 3] === 0x04) {
        forgedZeroBuf.writeUInt32LE(0, i + 22);
      } else if (forgedZeroBuf[i] === 0x50 && forgedZeroBuf[i + 1] === 0x4b && forgedZeroBuf[i + 2] === 0x01 && forgedZeroBuf[i + 3] === 0x02) {
        forgedZeroBuf.writeUInt32LE(0, i + 24);
      }
    }
    await assert.rejects(
      () => readZipWithAdm(forgedZeroBuf, dir, { maxTotalBytes: 1000, maxEntryBytes: 800 }),
      /zero declared size/i,
    );
    assert.equal(existsSync(path.join(dir, 'a.txt')), false);

    // 2. First entry extracts cleanly, second entry has forged smaller header.size=10 -> fails & cleans a.txt!
    const zip2 = new AdmZip();
    zip2.addFile('a.txt', Buffer.alloc(400, 65));
    zip2.addFile('b.txt', Buffer.alloc(600, 66));
    for (const entry of zip2.getEntries()) {
      entry.header.method = 8;
    }
    const forgedSecondBuf = Buffer.from(zip2.toBuffer());
    let localSeen = 0;
    let cdSeen = 0;
    for (let i = 0; i <= forgedSecondBuf.length - 30; i += 1) {
      if (forgedSecondBuf[i] === 0x50 && forgedSecondBuf[i + 1] === 0x4b && forgedSecondBuf[i + 2] === 0x03 && forgedSecondBuf[i + 3] === 0x04) {
        localSeen += 1;
        if (localSeen === 2) forgedSecondBuf.writeUInt32LE(10, i + 22);
      } else if (forgedSecondBuf[i] === 0x50 && forgedSecondBuf[i + 1] === 0x4b && forgedSecondBuf[i + 2] === 0x01 && forgedSecondBuf[i + 3] === 0x02) {
        cdSeen += 1;
        if (cdSeen === 2) forgedSecondBuf.writeUInt32LE(10, i + 24);
      }
    }
    await assert.rejects(
      () => readZipWithAdm(forgedSecondBuf, dir, { maxTotalBytes: 1000, maxEntryBytes: 800 }),
    );
    assert.equal(existsSync(path.join(dir, 'a.txt')), false, 'partial extracted files must be cleaned up');
    assert.equal(existsSync(path.join(dir, 'b.txt')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('A4: SSRF guard blocks loopback, metadata, RFC1918, IPv6 ULA, DNS-rebound, and redirects to private IPs', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'paperquay-a4-ssrf-'));
  const target = path.join(dataDir, '.downloads', 'pdfs', 'probe.pdf');
  const previousFetch = globalThis.fetch;
  let fetchCalled = 0;

  try {
    assert.equal(isPrivateOrReservedIp('127.0.0.1'), true);
    assert.equal(isPrivateOrReservedIp('169.254.169.254'), true);
    assert.equal(isPrivateOrReservedIp('10.0.0.5'), true);
    assert.equal(isPrivateOrReservedIp('192.168.1.10'), true);
    assert.equal(isPrivateOrReservedIp('::1'), true);
    assert.equal(isPrivateOrReservedIp('0:0:0:0:0:0:0:1'), true);
    assert.equal(isPrivateOrReservedIp('fc00::1'), true);
    assert.equal(isPrivateOrReservedIp('::ffff:127.0.0.1'), true);
    assert.equal(isPrivateOrReservedIp('0:0:0:0:0:ffff:127.0.0.1'), true);
    assert.equal(isPrivateOrReservedIp('::127.0.0.1'), true);
    assert.equal(isPrivateOrReservedIp('::ffff:0:127.0.0.1'), true);
    assert.equal(isPrivateOrReservedIp('64:ff9b::127.0.0.1'), true);
    assert.equal(isPrivateOrReservedIp('2002:7f00:0001::1'), true);
    assert.equal(isPrivateOrReservedIp('93.184.216.34'), false);
    assert.equal(isPrivateOrReservedIp('2606:2800:220:1:248:1893:25c8:1946'), false);

    assert.deepEqual(
      sanitizeDownloadHeaders({
        Accept: 'application/pdf',
        'X-Forwarded-For': '127.0.0.1',
        Host: 'internal.corp',
        'User-Agent': 'PaperQuay\r\nEvil: 1',
      }),
      { Accept: 'application/pdf' },
    );

    // Trailing-dot hostnames, empty DNS results, and DNS lookup failures must fail closed.
    for (const trailingHost of [
      'http://localhost./secret.pdf',
      'http://foo.localhost./secret.pdf',
      'http://metadata.google.internal./computeMetadata/v1/',
    ]) {
      await assert.rejects(() => assertSafeRemoteUrl(trailingHost), { code: 'SSRF_BLOCKED' });
    }
    await assert.rejects(
      () => assertSafeRemoteUrl('https://empty.example/file.pdf', { lookup: async () => [] }),
      { code: 'SSRF_BLOCKED' },
    );
    await assert.rejects(
      () => assertSafeRemoteUrl('https://nxdomain.example/file.pdf', {
        lookup: async () => { throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }); },
      }),
      { code: 'SSRF_BLOCKED' },
    );
    await assert.rejects(
      () => assertSafeRemoteUrl('https://evil.example/file.pdf', {
        lookup: async () => [{ address: '169.254.169.254', family: 4 }],
      }),
      { code: 'SSRF_BLOCKED' },
    );

    const commands = createFileCommands({
      appPaths: {
        dataDir,
        configPath: path.join(dataDir, '.settings', 'paperquay.config.json'),
        mineruCacheDir: path.join(dataDir, '.mineru-cache'),
        remotePdfDownloadDir: path.join(dataDir, '.downloads', 'pdfs'),
      },
      approvedWritePaths: new Set(),
      store: { load: () => ({ settings: {}, papers: [] }) },
    });

    globalThis.fetch = async (url: string | URL | Request) => {
      fetchCalled += 1;
      if (String(url).includes('redirect.test')) {
        return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:8080/secret' } });
      }
      return new Response('ok');
    };

    for (const blockedUrl of [
      'http://127.0.0.1/secret.pdf',
      'http://169.254.169.254/latest/meta-data/',
      'http://localhost:9222/json',
      'http://10.1.2.3/internal.pdf',
      'http://[::1]/local.pdf',
    ]) {
      await assert.rejects(
        () => commands.download_remote_file_to_path({ url: blockedUrl, path: target }),
        { code: 'SSRF_BLOCKED' },
      );
    }
    assert.equal(fetchCalled, 0, 'blocked IPs must fail before calling fetch');

    await assert.rejects(
      () => commands.download_remote_file_to_path({ url: 'https://redirect.test/a.pdf', path: target }),
      { code: 'SSRF_BLOCKED' },
    );
    assert.equal(fetchCalled, 1, 'redirect target must be blocked before second fetch');
  } finally {
    globalThis.fetch = previousFetch;
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('A5: RetainPDF spawn error listener prevents unhandled crash and concurrent startTranslation deduplicates', async () => {
  // 1. spawn ENOENT does not crash with unhandled 'error' event.
  await assert.rejects(
    () => ensureRetainPdfRunning({
      detectFn: async () => ({ running: false, executablePath: 'C:\\missing\\retainpdf.exe', apiBase: '' }),
      spawnFn: () => {
        const fakeChild = Object.assign(new EventEmitter(), { unref() {} });
        setImmediate(() => fakeChild.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })));
        return fakeChild;
      },
      waitFn: async () => new Promise(() => {}),
    }),
    /启动 RetainPDF 失败.*ENOENT/,
  );

  // 2. Concurrent double-click startTranslation only starts 1 job.
  const root = mkdtempSync(path.join(tmpdir(), 'paperquay-a5-retain-'));
  const previousConfigEnv = process.env.RETAINPDF_DESKTOP_CONFIG_FILE;
  const previousExeEnv = process.env.RETAINPDF_EXE;
  const previousFetch = globalThis.fetch;
  try {
    const pdfPath = path.join(root, 'paper.pdf');
    writeFileSync(pdfPath, '%PDF-1.7\n', 'utf8');
    const cfgPath = path.join(root, 'desktop-config.json');
    writeFileSync(cfgPath, JSON.stringify({
      ocrProvider: 'paddle',
      paddleToken: 'paddle-token',
      modelApiKey: 'model-key',
      model: 'deepseek-flash',
      baseUrl: 'https://api.deepseek.com/v1',
      ocrOptions: { paddle: { paddleModel: 'PaddleOCR-VL-1.6' } },
    }), 'utf8');
    const fakeExe = path.join(root, 'fake-retain.exe');
    writeFileSync(fakeExe, '', 'utf8');
    process.env.RETAINPDF_DESKTOP_CONFIG_FILE = cfgPath;
    process.env.RETAINPDF_EXE = fakeExe;
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: false }), { status: 503 });

    const integration = createRetainPdfIntegration({
      appPaths: { dataDir: root },
      store: {
        load: () => ({
          settings: { storageDir: root },
          papers: [{ id: 'p-1', title: 'Paper 1', attachments: [{ kind: 'pdf', storedPath: pdfPath }] }],
        }),
        getPaper: () => ({ id: 'p-1', title: 'Paper 1', attachments: [{ kind: 'pdf', storedPath: pdfPath }] }),
      },
    });

    const [first, second] = await Promise.allSettled([
      integration.retainpdf_start_translation({ paperId: 'p-1' }),
      integration.retainpdf_start_translation({ paperId: 'p-1' }),
    ]);
    const fulfilled = [first, second].filter((r) => r.status === 'fulfilled');
    const rejected = [first, second].filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1, `only one concurrent startTranslation may succeed; got rejections: ${rejected.map((r) => String((r as PromiseRejectedResult).reason)).join(' | ')}`);
    assert.equal(rejected.length, 1, 'second concurrent startTranslation must be rejected');
    assert.match(String((rejected[0] as PromiseRejectedResult).reason), /已有 RetainPDF 翻译任务/);
    await integration.retainpdf_cancel_translation({ paperId: 'p-1' }).catch(() => {});
  } finally {
    globalThis.fetch = previousFetch;
    if (previousConfigEnv === undefined) delete process.env.RETAINPDF_DESKTOP_CONFIG_FILE;
    else process.env.RETAINPDF_DESKTOP_CONFIG_FILE = previousConfigEnv;
    if (previousExeEnv === undefined) delete process.env.RETAINPDF_EXE;
    else process.env.RETAINPDF_EXE = previousExeEnv;
    rmSync(root, { recursive: true, force: true });
  }
});

test('A5 & A6: main.cjs aborts whenReady on lock failure, guards approve-read-paths with assertTrustedIpcSender + batch write, and reveal_path rejects UNC & unapproved translatedPdfDir', async () => {
  const mainSource = readFileSync(new URL('../electron/main.cjs', import.meta.url), 'utf8');
  assert.match(mainSource, /let abortStartup = false;/);
  assert.match(mainSource, /app\.whenReady\(\)\.then\(async \(\) => \{\s*if \(abortStartup\) \{\s*return;\s*\}/);

  const approveBlockStart = mainSource.indexOf("ipcMain.on('paperquay:approve-read-paths'");
  const approveBlockEnd = mainSource.indexOf('app.on(\'second-instance\'', approveBlockStart);
  const approveBlock = mainSource.slice(approveBlockStart, approveBlockEnd);
  assert.match(approveBlock, /assertTrustedIpcSender\(event\)/);
  assert.match(approveBlock, /approveReadPaths\(validPaths\)/);

  const dataDir = mkdtempSync(path.join(tmpdir(), 'paperquay-a6-reveal-'));
  const unapprovedTranslatedDir = mkdtempSync(path.join(tmpdir(), 'paperquay-a6-unapproved-'));
  const unapprovedFile = path.join(unapprovedTranslatedDir, 'zh.pdf');
  writeFileSync(unapprovedFile, '%PDF-1.7', 'utf8');
  try {
    const commands = createFileCommands({
      appPaths: {
        dataDir,
        configPath: path.join(dataDir, '.settings', 'paperquay.config.json'),
        mineruCacheDir: path.join(dataDir, '.mineru-cache'),
        remotePdfDownloadDir: path.join(dataDir, '.downloads', 'pdfs'),
      },
      approvedWritePaths: new Set(),
      store: {
        loadSettings: () => ({ translatedPdfDir: unapprovedTranslatedDir }),
        load: () => ({ settings: { translatedPdfDir: unapprovedTranslatedDir }, papers: [] }),
      },
      shell: { showItemInFolder: () => {}, openPath: async () => '' },
    });

    await assert.rejects(() => commands.reveal_path({ path: '\\\\server\\share\\file.pdf' }), /not allowed/i);
    await assert.rejects(() => commands.reveal_path({ path: unapprovedFile }), /not allowed/i);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(unapprovedTranslatedDir, { recursive: true, force: true });
  }
});

test('D3: tableTranslation MathML fallback handles msup/msub/msubsup/mfrac/msqrt, self-closing tags, nested scripts, % and annotation-xml cleanly under KaTeX strict mode', () => {
  const html = `
    <table>
      <tr>
        <td>Value <math><msup><mi>x</mi><mn>2</mn></msup></math> and <math><msub><mi>C</mi><mi>T</mi></msub></math></td>
        <td>Combined <math><msubsup><mi>R</mi><mi>i</mi><mrow><mi>n</mi><mo>+</mo><mn>1</mn></mrow></msubsup></math>, <math><mfrac><mi>a</mi><mi>b</mi></mfrac></math>, and <math><msqrt><mi>x</mi></msqrt></math></td>
        <td>Edge <math><mrow><msup><mi>x</mi><mn>2</mn></msup><mspace width="1em"/><msup><mi>y</mi><mn>3</mn></msup></mrow></math>, <math><msup><msup><mi>x</mi><mn>2</mn></msup><mn>3</mn></msup></math>, <math><msub><msub><mi>x</mi><mi>i</mi></msub><mi>j</mi></msub></math>, <math><mn>50</mn><mo>%</mo><mo>+</mo><mn>1</mn></math>, and <math><semantics><msup><mi>z</mi><mn>2</mn></msup><annotation-xml encoding="MathML-Content"><apply><power/><ci>z</ci><cn>2</cn></apply></annotation-xml></semantics></math></td>
      </tr>
    </table>
  `;
  const payload = extractStructuredTableTranslationPayload({ tableHtml: html });
  assert.ok(payload);
  const cells = payload.slots.filter((slot) => slot.kind === 'cell');
  assert.equal(cells.length, 3);

  for (const cell of cells) {
    assert.equal(cell.text.includes('$2'), false, `literal $2 must never appear: ${cell.text}`);
    const mathBlocks = [...cell.text.matchAll(/\$([^$]+)\$/g)].map((m) => m[1]);
    assert.ok(mathBlocks.length >= 2, `expected extracted inline math in: ${cell.text}`);
    for (const tex of mathBlocks) {
      assert.doesNotThrow(
        () => katex.renderToString(tex, { strict: 'error', throwOnError: true }),
        `KaTeX strict parse failed for: ${tex}`,
      );
    }
  }
  assert.match(cells[0].text, /\$x\^\{2\}\$/);
  assert.match(cells[0].text, /\$C_\{T\}\$/);
  assert.match(cells[1].text, /\$R_\{i\}\^\{n \+ 1\}\$/);
  assert.match(cells[1].text, /\$a\/b\$/);
  assert.match(cells[1].text, /\$\\sqrt\{x\}\$/);
  assert.match(cells[2].text, /\$x\^\{2\} y\^\{3\}\$/);
  assert.match(cells[2].text, /\$\{x\^\{2\}\}\^\{3\}\$/);
  assert.match(cells[2].text, /\$\{x_\{i\}\}_\{j\}\$/);
  assert.match(cells[2].text, /\$50 \\% \+ 1\$/);
  assert.match(cells[2].text, /\$z\^\{2\}\$/);
  assert.equal(cells[2].text.includes('z 2'), false, 'annotation-xml content must be stripped');
});
