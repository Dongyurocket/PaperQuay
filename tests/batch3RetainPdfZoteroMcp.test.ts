import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { isolateRetainPdf } from './support/retainPdfIsolation.mjs';

await isolateRetainPdf();

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { createRetainPdfIntegration, RETAINPDF_EVENT } = require('../electron/backend/retainPdfIntegration.cjs');
const {
  addTranslatedPdfAttachment,
  inferTranslatedPdfVariant,
} = require('../electron/backend/translatedPdfAttachments.cjs');
const {
  escapeSqlLike,
  getLocalZoteroTelemetry,
  loadLocalSyncSnapshot,
  resetLocalZoteroTelemetry,
  searchLocalLibraryItems,
} = require('../electron/backend/zoteroLocal.cjs');
const { createZoteroCommands } = require('../electron/backend/zoteroCommands.cjs');
const { buildZoteroItemMetadata } = require('../src/shared/zoteroItemMetadata.cjs');
const {
  mapCrossrefWork,
  mapOpenAlexWork,
  mergeMetadataResults,
  normalizeMetadataItemType,
} = require('../electron/backend/libraryMetadata.cjs');
const { RENDERER_ALLOWED_COMMANDS } = require('../electron/ipcAllowlist.cjs');
const { validateIpcArgs, validateIpcResult } = require('../electron/ipcCommandRegistry.cjs');
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
const { readExternalWriteMarker } = require('../electron/backend/externalWriteMarker.cjs');

function cleanupDir(dir: string) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // Windows handle release fallback
  }
}

function sendJson(response: http.ServerResponse, payload: unknown) {
  response.writeHead(200, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(payload));
}

async function readBody(request: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

async function waitForAttached(commands: any, paperId: string, minUpdatedAt = 0) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const job = await commands.retainpdf_get_translation({ paperId });
    if (job?.status === 'attached' && job.updatedAt > minUpdatedAt) return job;
    if (job?.status === 'failed') {
      throw new Error(`RetainPDF job failed unexpectedly: ${job.error}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for RetainPDF job to attach');
}

// ============================================================================
// 1. LIB-03: RetainPDF v5.2.0 backend closure & translatedPdfAttachments replace
// ============================================================================

test('LIB-03: 4 consecutive in-place rerenders never hit attachAttempts cap, and sbs preserves primary slot + broadcasts update', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pq-b3-retainpdf-'));
  const dataDir = path.join(root, 'data');
  await fs.mkdir(dataDir, { recursive: true });
  const sourcePath = path.join(root, 'source.pdf');
  await fs.writeFile(sourcePath, `%PDF-1.4\n${'orig '.repeat(300)}\n%%EOF\n`);

  const paper: any = {
    id: 'p1',
    title: 'Tiltrotor Aeroacoustics',
    authors: [{ name: 'Wei Zhang' }],
    year: '2026',
    attachments: [{
      id: 'att-orig',
      paperId: 'p1',
      kind: 'pdf',
      storedPath: sourcePath,
      fileName: 'source.pdf',
      missing: false,
    }],
    updatedAt: 1,
  };

  // Seed a prior job with attachAttempts = 2 (on the verge of the old 3-attempt cap!)
  await fs.writeFile(path.join(dataDir, '.retainpdf-jobs.json'), JSON.stringify({
    version: 1,
    jobs: [{
      paperId: 'p1',
      paperTitle: paper.title,
      jobId: 'job-rerender',
      status: 'failed',
      stage: 'render',
      stageDetail: 'previous failure',
      progress: null,
      error: 'previous error',
      createdAt: 100,
      updatedAt: 100,
      attachmentId: '',
      sideBySideAttachmentId: '',
      pageCountMismatch: null,
      cancelRequested: false,
      attachAttempts: 2,
    }],
  }));

  let renderVersion = 0;
  const pollsByRender = new Map<number, number>();
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/health') return sendJson(response, { code: 0, data: { status: 'up' } });
    if (url.pathname === '/api/v1/capabilities') return sendJson(response, { code: 0, data: {} });
    if (url.pathname.endsWith('/retry-stage') && request.method === 'POST') {
      await readBody(request);
      renderVersion += 1;
      pollsByRender.set(renderVersion, 0);
      return sendJson(response, { code: 0, data: { job_id: 'job-rerender', status: 'queued' } });
    }
    if (url.pathname === '/api/v1/jobs/job-rerender' && request.method === 'GET') {
      const count = (pollsByRender.get(renderVersion) ?? 0) + 1;
      pollsByRender.set(renderVersion, count);
      return sendJson(response, {
        code: 0,
        data: {
          job_id: 'job-rerender',
          status: count === 1 ? 'running' : 'succeeded',
          stage_snapshot: { stage: count === 1 ? 'rendering' : 'finished' },
        },
      });
    }
    if (url.pathname.endsWith('/pdf/side-by-side') && request.method === 'GET') {
      response.writeHead(200, { 'Content-Type': 'application/pdf' });
      response.end(Buffer.from(`%PDF-1.4\n${`sbs-v${renderVersion} `.repeat(300)}\n%%EOF\n`));
      return;
    }
    if (url.pathname.endsWith('/pdf') && request.method === 'GET') {
      response.writeHead(200, { 'Content-Type': 'application/pdf' });
      response.end(Buffer.from(`%PDF-1.4\n${`std-v${renderVersion} `.repeat(300)}\n%%EOF\n`));
      return;
    }
    response.writeHead(404);
    response.end('{}');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const apiBase = `http://127.0.0.1:${address.port}`;
  const previousApiBase = process.env.RETAINPDF_API_BASE;
  process.env.RETAINPDF_API_BASE = apiBase;

  // Capture RETAINPDF_EVENT broadcasts by stubbing electronRuntime.getElectronModule
  const electronRuntime = require('../electron/shared/electronRuntime.cjs');
  const broadcasts: Array<{ channel: string; eventName: string; payload: any }> = [];
  const originalGetElectron = electronRuntime.getElectronModule;
  electronRuntime.getElectronModule = () => ({
    BrowserWindow: {
      getAllWindows: () => [{
        isDestroyed: () => false,
        webContents: {
          send(channel: string, eventName: string, payload: any) {
            broadcasts.push({ channel, eventName, payload });
          },
        },
      }],
    },
  });

  const settings = {
    storageDir: path.join(root, 'storage'),
    translatedPdfDir: path.join(root, 'translated'),
    autoRenameFiles: true,
  };
  const store = {
    getPaper: (id: string) => (id === 'p1' ? paper : null),
    loadSettings: () => settings,
    savePaper: () => {},
    findAttachmentsByStoredPath: (storedPath: string) =>
      paper.attachments.filter((att: any) => att.storedPath?.toLowerCase() === storedPath.toLowerCase()),
  };

  t.after(async () => {
    if (previousApiBase === undefined) delete process.env.RETAINPDF_API_BASE;
    else process.env.RETAINPDF_API_BASE = previousApiBase;
    electronRuntime.getElectronModule = originalGetElectron;
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    cleanupDir(root);
  });

  const commands = createRetainPdfIntegration({
    store,
    appPaths: { dataDir },
    detectFn: async () => ({ running: true, apiBase, executablePath: 'retain-pdf.exe', capabilities: {} }),
    ensureFn: async () => ({ running: true, apiBase, executablePath: 'retain-pdf.exe', capabilities: {} }),
    polling: { intervalMs: 1, delay: async () => {} },
  });

  // Execute 4 consecutive in-place rerenders with distinct bytes on every pass
  let lastJob: any = null;
  for (let pass = 1; pass <= 4; pass += 1) {
    const prevUpdated = lastJob?.updatedAt ?? 0;
    const retried = await commands.retainpdf_retry_stage({
      paperId: 'p1',
      stage: 'render',
      createNewJob: false,
    });
    assert.equal(retried.status, 'running');
    lastJob = await waitForAttached(commands, 'p1', prevUpdated);
    assert.equal(lastJob.status, 'attached');
    assert.ok(lastJob.attachmentId, `pass ${pass} must have primary attachmentId`);
  }

  const primaryAttachmentId = lastJob.attachmentId;
  const standardAttachmentsAfter4x = paper.attachments.filter(
    (att: any) => att.kind === 'translated-pdf' && inferTranslatedPdfVariant(att) === 'standard',
  );
  assert.equal(standardAttachmentsAfter4x.length, 1, '4 consecutive rerenders cleanly replace primary RetainPDF slot');
  assert.equal(standardAttachmentsAfter4x[0].id, primaryAttachmentId);

  // Download side-by-side variant -> primary attachmentId & status stay intact, sbs tracked & broadcast!
  broadcasts.length = 0;
  const sbsJob = await commands.retainpdf_download_side_by_side({ paperId: 'p1' });
  assert.equal(sbsJob.status, 'attached');
  assert.equal(sbsJob.attachmentId, primaryAttachmentId, 'primary attachmentId must NOT be overwritten by sbs download');
  assert.ok(sbsJob.sideBySideAttachmentId, 'sideBySideAttachmentId must be populated');
  assert.notEqual(sbsJob.sideBySideAttachmentId, primaryAttachmentId);

  const sbsAttachment = paper.attachments.find((att: any) => att.id === sbsJob.sideBySideAttachmentId);
  assert.ok(sbsAttachment);
  assert.match(sbsAttachment.fileName, /_sbs\.pdf$/i);
  assert.equal(inferTranslatedPdfVariant(sbsAttachment), 'sbs');

  const sbsBroadcast = broadcasts.find(
    (entry) => entry.eventName === RETAINPDF_EVENT && entry.payload?.phase === 'attached' && entry.payload?.variant === 'sbs',
  );
  assert.ok(sbsBroadcast, 'sbs download must broadcast RETAINPDF_EVENT with paper update');
  assert.equal(sbsBroadcast.payload.paper?.id, 'p1');
  assert.equal(sbsBroadcast.payload.job?.attachmentId, primaryAttachmentId);
  assert.equal(sbsBroadcast.payload.job?.sideBySideAttachmentId, sbsJob.sideBySideAttachmentId);

  // Restart integration -> sideBySideAttachmentId and attachmentId both persist in .retainpdf-jobs.json
  const restarted = createRetainPdfIntegration({
    store,
    appPaths: { dataDir },
    detectFn: async () => ({ running: true, apiBase, executablePath: 'retain-pdf.exe', capabilities: {} }),
    ensureFn: async () => ({ running: true, apiBase, executablePath: 'retain-pdf.exe', capabilities: {} }),
  });
  const recovered = await restarted.retainpdf_get_translation({ paperId: 'p1' });
  assert.equal(recovered.attachmentId, primaryAttachmentId);
  assert.equal(recovered.sideBySideAttachmentId, sbsJob.sideBySideAttachmentId);
});

test('LIB-03: translatedPdfAttachments explicit replaceExisting / replaceAttachmentId preserves opposite variant and rolls back on error', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pq-b3-translated-replace-'));
  try {
    const storageDir = path.join(root, 'storage');
    const translatedDir = path.join(root, 'translated');
    const srcDir = path.join(root, 'src');
    mkdirSync(storageDir, { recursive: true });
    mkdirSync(srcDir, { recursive: true });

    const origPdf = path.join(storageDir, 'orig.pdf');
    const stdV1 = path.join(srcDir, 'std-v1.pdf');
    const stdV2 = path.join(srcDir, 'std-v2.pdf');
    const sbsV1 = path.join(srcDir, 'sbs-v1.pdf');
    writeFileSync(origPdf, '%PDF-1.7\norig\n');
    writeFileSync(stdV1, '%PDF-1.7\nstd-v1\n');
    writeFileSync(stdV2, '%PDF-1.7\nstd-v2\n');
    writeFileSync(sbsV1, '%PDF-1.7\nsbs-v1\n');

    const paper: any = {
      id: 'p-replace',
      title: 'Replace Semantics',
      year: '2026',
      authors: [{ name: 'Alice Lin' }],
      attachments: [{
        id: 'att-orig',
        paperId: 'p-replace',
        kind: 'pdf',
        storedPath: origPdf,
        fileName: 'orig.pdf',
        missing: false,
      }],
      updatedAt: 1,
    };
    const settings = { storageDir, translatedPdfDir: translatedDir, autoRenameFiles: true };
    const appPaths = { dataDir: root };
    const listByPath = (storedPath: string) =>
      paper.attachments.filter((att: any) => att.storedPath?.toLowerCase() === storedPath.toLowerCase());

    // 1. Add sbs first (no standard exists yet) -> must STILL get _sbs suffix & variant='sbs'
    const sbsAdded = await addTranslatedPdfAttachment({
      paper,
      sourcePath: sbsV1,
      language: 'zh-CN',
      variant: 'sbs',
      settings,
      appPaths,
      persist: async () => {},
      listAttachmentsByStoredPath: listByPath,
    });
    assert.equal(sbsAdded.attached, true);
    assert.equal(sbsAdded.attachment.variant, 'sbs');
    assert.match(sbsAdded.attachment.fileName, /_sbs\.pdf$/i);

    // 2. Add standard v1
    const v1Added = await addTranslatedPdfAttachment({
      paper,
      sourcePath: stdV1,
      language: 'zh-CN',
      variant: 'standard',
      settings,
      appPaths,
      persist: async () => {},
      listAttachmentsByStoredPath: listByPath,
    });
    assert.equal(v1Added.attached, true);
    assert.equal(v1Added.attachment.variant, 'standard');
    assert.doesNotMatch(v1Added.attachment.fileName, /_sbs\.pdf$/i);

    // 3. Replace standard v1 with v2 using replaceExisting: true -> old v1 removed + file deleted, sbs PRESERVED!
    const v2Replaced = await addTranslatedPdfAttachment({
      paper,
      sourcePath: stdV2,
      language: 'zh-CN',
      variant: 'standard',
      replaceExisting: true,
      settings,
      appPaths,
      persist: async () => {},
      listAttachmentsByStoredPath: listByPath,
    });
    assert.equal(v2Replaced.attached, true);
    assert.equal(v2Replaced.replaced, true);
    assert.equal(v2Replaced.duplicate, false);
    assert.deepEqual(v2Replaced.replacedAttachmentIds, [v1Added.attachment.id]);
    assert.equal(existsSync(v1Added.attachment.storedPath), false, 'old replaced managed file should be removed');
    assert.equal(existsSync(sbsAdded.attachment.storedPath), true, 'sbs attachment file must stay intact');
    assert.equal(
      paper.attachments.some((att: any) => att.id === sbsAdded.attachment.id),
      true,
      'sbs attachment record must stay intact when replacing standard',
    );
    assert.equal(
      paper.attachments.some((att: any) => att.id === v1Added.attachment.id),
      false,
      'old v1 attachment record must be replaced',
    );

    // 4. Replace failure rolls back cleanly without losing v2 or its file
    const stdV3 = path.join(srcDir, 'std-v3.pdf');
    writeFileSync(stdV3, '%PDF-1.7\nstd-v3\n');
    await assert.rejects(
      addTranslatedPdfAttachment({
        paper,
        sourcePath: stdV3,
        language: 'zh-CN',
        replaceAttachmentId: v2Replaced.attachment.id,
        settings,
        appPaths,
        persist: async () => {
          throw new Error('disk full');
        },
        listAttachmentsByStoredPath: listByPath,
      }),
      /disk full/,
    );
    assert.equal(paper.attachments.some((att: any) => att.id === v2Replaced.attachment.id), true);
    assert.equal(existsSync(v2Replaced.attachment.storedPath), true);
  } finally {
    cleanupDir(root);
  }
});

// ============================================================================
// 2. LIB-05: Zotero single-snapshot sync (10 collections => snapshotsCreated===1),
//            full bibliographic/tag hydration, re-entrancy lock, LIKE escaping
// ============================================================================

function createRichZoteroFixture(collectionCount = 10) {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'pq-b3-zotero-'));
  const db = new DatabaseSync(path.join(dataDir, 'zotero.sqlite'));
  db.exec(`
    create table itemAttachments (itemID integer, parentItemID integer, contentType text, path text);
    create table items (itemID integer primary key, key text, itemTypeID integer, dateModified text);
    create table itemTypes (itemTypeID integer primary key, typeName text);
    create table fields (fieldID integer primary key, fieldName text);
    create table itemData (itemID integer, fieldID integer, valueID integer);
    create table itemDataValues (valueID integer primary key, value text);
    create table itemCreators (itemID integer, creatorID integer, orderIndex integer);
    create table creators (creatorID integer primary key, firstName text, lastName text);
    create table tags (tagID integer primary key, name text);
    create table itemTags (itemID integer, tagID integer, type integer);
    create table collections (collectionID integer primary key, key text, collectionName text, parentCollectionID integer);
    create table collectionItems (collectionID integer, itemID integer);
    create table deletedItems (itemID integer primary key, dateDeleted text);
  `);

  db.exec("insert into itemTypes values (1, 'journalArticle'), (2, 'attachment'), (3, 'conferencePaper')");
  const fieldNames = [
    'title', 'date', 'DOI', 'publicationTitle', 'volume', 'issue', 'pages',
    'ISSN', 'ISBN', 'publisher', 'institution', 'reportNumber', 'abstractNote',
    'url', 'language', 'extra',
  ];
  fieldNames.forEach((name, idx) => {
    db.prepare('insert into fields values (?, ?)').run(idx + 1, name);
  });
  db.exec("insert into creators values (1, 'Ada', 'Lovelace'), (2, 'Grace', 'Hopper')");
  db.exec("insert into tags values (1, 'Aeroacoustics'), (2, 'Rotorcraft'), (3, 'aeroacoustics')");

  for (let c = 1; c <= collectionCount; c += 1) {
    const parentCol = c > 1 && c <= 3 ? 1 : null;
    db.prepare('insert into collections values (?, ?, ?, ?)').run(c, `COL_${c}`, `Collection ${c}`, parentCol);
  }

  let valueId = 1;
  const setField = (itemId: number, fieldName: string, value: string) => {
    const fieldId = fieldNames.indexOf(fieldName) + 1;
    assert.ok(fieldId > 0, `unknown field ${fieldName}`);
    db.prepare('insert into itemDataValues values (?, ?)').run(valueId, value);
    db.prepare('insert into itemData values (?, ?, ?)').run(itemId, fieldId, valueId);
    valueId += 1;
  };

  // Item 1..10: one per collection, item 1 has full bibliographic metadata + tags
  for (let i = 1; i <= collectionCount; i += 1) {
    const parentId = i;
    const attId = 1000 + i;
    const attKey = `ATT_${i}`;
    const storageDir = path.join(dataDir, 'storage', attKey);
    mkdirSync(storageDir, { recursive: true });
    writeFileSync(path.join(storageDir, `paper-${i}.pdf`), `%PDF-1.7\npaper-${i}\n`);

    db.prepare('insert into items values (?, ?, 1, ?)').run(parentId, `ITEM_${i}`, `2026-01-${String(i).padStart(2, '0')}`);
    db.prepare('insert into items values (?, ?, 2, ?)').run(attId, attKey, `2026-01-${String(i).padStart(2, '0')}`);
    db.prepare('insert into itemAttachments values (?, ?, ?, ?)').run(attId, parentId, 'application/pdf', `storage:paper-${i}.pdf`);
    db.prepare('insert into collectionItems values (?, ?)').run(i, parentId);
    db.prepare('insert into itemCreators values (?, 1, 0)').run(parentId);
    setField(parentId, 'title', `Paper ${i}`);
    setField(parentId, 'date', '2025-06-15');
    if (i === 1) {
      setField(parentId, 'DOI', 'https://doi.org/10.1016/j.ast.2025.100001');
      setField(parentId, 'publicationTitle', 'Aerospace Science and Technology');
      setField(parentId, 'volume', '158');
      setField(parentId, 'issue', '4');
      setField(parentId, 'pages', '101-120');
      setField(parentId, 'ISSN', '1270-9638');
      setField(parentId, 'publisher', 'Elsevier');
      setField(parentId, 'abstractNote', 'Full acoustic study of coaxial rotors.');
      setField(parentId, 'url', 'https://example.org/paper-1');
      setField(parentId, 'language', 'en-US');
      setField(parentId, 'extra', 'Citation Key: lovelace2025coaxial');
      db.prepare('insert into itemTags values (?, 1, 0), (?, 2, 0), (?, 3, 1)').run(parentId, parentId, parentId);
    }
  }

  // Item 11: unfiled item outside every collection
  const unfiledId = 500;
  const unfiledAttId = 1500;
  const unfiledDir = path.join(dataDir, 'storage', 'ATT_UNFILED');
  mkdirSync(unfiledDir, { recursive: true });
  writeFileSync(path.join(unfiledDir, 'unfiled.pdf'), '%PDF-1.7\nunfiled\n');
  db.prepare('insert into items values (?, ?, 1, ?)').run(unfiledId, 'ITEM_UNFILED', '2026-01-20');
  db.prepare('insert into items values (?, ?, 2, ?)').run(unfiledAttId, 'ATT_UNFILED', '2026-01-20');
  db.prepare('insert into itemAttachments values (?, ?, ?, ?)').run(unfiledAttId, unfiledId, 'application/pdf', 'storage:unfiled.pdf');
  setField(unfiledId, 'title', 'Unfiled Study');

  db.close();
  return dataDir;
}

test('LIB-05: zotero_load_local_sync_snapshot reads 10-collection library in 1 snapshot and hydrates full bibliographic fields + tags', async () => {
  const zoteroDir = createRichZoteroFixture(10);
  try {
    assert.equal(RENDERER_ALLOWED_COMMANDS.has('zotero_load_local_sync_snapshot'), true);
    assert.equal(validateIpcArgs('zotero_load_local_sync_snapshot', { options: { dataDir: zoteroDir } }), true);

    const approvedPaths: string[] = [];
    const commands = createZoteroCommands({
      appPaths: { dataDir: path.join(os.tmpdir(), 'pq-b3-dummy-app') },
      appSettings: { getPublic: () => ({ zoteroLocalDataDir: zoteroDir }) },
      fileCommands: {},
      pathPolicy: {
        isApprovedZoteroDirectory: (dir: string) => path.resolve(dir).toLowerCase() === path.resolve(zoteroDir).toLowerCase(),
        approveReadFilesOnly: (paths: string[]) => approvedPaths.push(...paths),
        writeRoots: () => [],
      },
      store: { loadSettings: () => ({}) },
    });

    resetLocalZoteroTelemetry();
    const snapshot = await commands.zotero_load_local_sync_snapshot({ options: { dataDir: zoteroDir } });
    const telemetry = getLocalZoteroTelemetry();

    assert.equal(validateIpcResult('zotero_load_local_sync_snapshot', snapshot), true);
    assert.equal(telemetry.snapshotsCreated, 1, '10-collection full library sync must create EXACTLY 1 VACUUM INTO snapshot');
    assert.equal(snapshot.snapshotsCreated, 1);
    assert.equal(snapshot.collections.length, 10);
    assert.equal(snapshot.allItems.length, 11);
    assert.equal(snapshot.candidates.length, 11);
    assert.equal(snapshot.unfiledItems.length, 1);
    assert.equal(snapshot.unfiledItems[0].itemKey, 'ITEM_UNFILED');
    assert.equal(Object.keys(snapshot.itemsByCollectionKey).length, 10);
    assert.equal(snapshot.itemsByCollectionKey.COL_1.length, 1);
    assert.equal(snapshot.itemsByCollectionKey.COL_10.length, 1);
    assert.equal(approvedPaths.length, 11);

    const item1 = snapshot.allItems.find((item: any) => item.itemKey === 'ITEM_1');
    assert.ok(item1);
    assert.equal(item1.doi, 'https://doi.org/10.1016/j.ast.2025.100001');
    assert.equal(item1.publication, 'Aerospace Science and Technology');
    assert.equal(item1.volume, '158');
    assert.equal(item1.issue, '4');
    assert.equal(item1.pages, '101-120');
    assert.equal(item1.issn, '1270-9638');
    assert.equal(item1.publisher, 'Elsevier');
    assert.equal(item1.abstractNote, 'Full acoustic study of coaxial rotors.');
    assert.deepEqual(item1.tags, ['Aeroacoustics', 'Rotorcraft']);

    // Shared buildZoteroItemMetadata hydrates all bibliographic fields + deduplicated tags
    const metadata = buildZoteroItemMetadata(item1);
    assert.equal(metadata.doi, '10.1016/j.ast.2025.100001');
    assert.equal(metadata.publication, 'Aerospace Science and Technology');
    assert.equal(metadata.volume, '158');
    assert.equal(metadata.issue, '4');
    assert.equal(metadata.pages, '101-120');
    assert.equal(metadata.issn, '1270-9638');
    assert.equal(metadata.publisher, 'Elsevier');
    assert.equal(metadata.abstractText, 'Full acoustic study of coaxial rotors.');
    assert.equal(metadata.url, 'https://example.org/paper-1');
    assert.equal(metadata.language, 'en-US');
    assert.equal(metadata.citationKey, 'lovelace2025coaxial');
    assert.deepEqual(metadata.tags, ['Aeroacoustics', 'Rotorcraft']);
  } finally {
    cleanupDir(zoteroDir);
  }
});

test('LIB-05: loadLocalSyncSnapshot re-entrancy lock blocks overlapping syncs on same dataDir and releases afterwards', async () => {
  const zoteroDir = createRichZoteroFixture(2);
  try {
    const first = loadLocalSyncSnapshot({ dataDir: zoteroDir });
    const second = loadLocalSyncSnapshot({ dataDir: zoteroDir });
    const [firstResult, secondResult] = await Promise.allSettled([first, second]);

    assert.equal(firstResult.status, 'fulfilled');
    assert.equal(secondResult.status, 'rejected');
    assert.equal((secondResult as PromiseRejectedResult).reason?.code, 'ZOTERO_SYNC_IN_PROGRESS');

    // Once released, a subsequent sync succeeds cleanly
    const third = await loadLocalSyncSnapshot({ dataDir: zoteroDir });
    assert.equal(third.snapshotsCreated, 1);
  } finally {
    cleanupDir(zoteroDir);
  }
});

test('LIB-05: searchLocalLibraryItems escapes SQL LIKE wildcards (%, _, \\) properly', async () => {
  assert.equal(escapeSqlLike('100%_a\\b'), '100\\%\\_a\\\\b');

  const dataDir = mkdtempSync(path.join(tmpdir(), 'pq-b3-zotero-like-'));
  const db = new DatabaseSync(path.join(dataDir, 'zotero.sqlite'));
  db.exec(`
    create table itemAttachments (itemID integer, parentItemID integer, contentType text, path text);
    create table items (itemID integer primary key, key text, itemTypeID integer, dateModified text);
    create table itemTypes (itemTypeID integer primary key, typeName text);
    create table fields (fieldID integer primary key, fieldName text);
    create table itemData (itemID integer, fieldID integer, valueID integer);
    create table itemDataValues (valueID integer primary key, value text);
    create table itemCreators (itemID integer, creatorID integer, orderIndex integer);
    create table creators (creatorID integer primary key, firstName text, lastName text);
    create table collections (collectionID integer primary key, key text, collectionName text, parentCollectionID integer);
    create table collectionItems (collectionID integer, itemID integer);
    create table deletedItems (itemID integer primary key, dateDeleted text);
  `);
  db.exec("insert into itemTypes values (1, 'journalArticle'), (2, 'attachment')");
  db.exec("insert into fields values (1, 'title')");

  const titles = [
    '100% Efficiency Analysis',
    '1000 Efficiency Analysis',
    'alpha_beta Model',
    'alphaXbeta Model',
    'back\\slash Path',
    'backAslash Path',
  ];
  titles.forEach((title, idx) => {
    const id = idx + 1;
    const attId = 100 + id;
    const attKey = `A${id}`;
    const storageDir = path.join(dataDir, 'storage', attKey);
    mkdirSync(storageDir, { recursive: true });
    writeFileSync(path.join(storageDir, `${id}.pdf`), '%PDF-1.7\n');
    db.prepare('insert into items values (?, ?, 1, ?)').run(id, `K${id}`, '2026-01-01');
    db.prepare('insert into items values (?, ?, 2, ?)').run(attId, attKey, '2026-01-01');
    db.prepare('insert into itemAttachments values (?, ?, ?, ?)').run(attId, id, 'application/pdf', `storage:${id}.pdf`);
    db.prepare('insert into itemDataValues values (?, ?)').run(id, title);
    db.prepare('insert into itemData values (?, 1, ?)').run(id, id);
  });
  db.close();

  try {
    const pctHits = await searchLocalLibraryItems({ dataDir, query: '100%' });
    assert.deepEqual(pctHits.map((i: any) => i.title), ['100% Efficiency Analysis']);

    const underscoreHits = await searchLocalLibraryItems({ dataDir, query: 'alpha_beta' });
    assert.deepEqual(underscoreHits.map((i: any) => i.title), ['alpha_beta Model']);

    const slashHits = await searchLocalLibraryItems({ dataDir, query: 'back\\slash' });
    assert.deepEqual(slashHits.map((i: any) => i.title), ['back\\slash Path']);
  } finally {
    cleanupDir(dataDir);
  }
});

// ============================================================================
// 3. LIB-08: OpenAlex & Crossref volume/issue/pages/issn/itemType mapping
// ============================================================================

test('LIB-08: mapOpenAlexWork, mapCrossrefWork, and mergeMetadataResults map volume, issue, pages, issn, and normalized itemType', () => {
  assert.equal(normalizeMetadataItemType('proceedings-article'), 'conferencePaper');
  assert.equal(normalizeMetadataItemType('book-chapter'), 'bookSection');
  assert.equal(normalizeMetadataItemType('posted-content'), 'preprint');
  assert.equal(normalizeMetadataItemType('dissertation'), 'thesis');
  assert.equal(normalizeMetadataItemType('journal-article'), 'journalArticle');
  assert.equal(normalizeMetadataItemType('report'), 'report');

  const openAlex = mapOpenAlexWork({
    doi: 'https://doi.org/10.2514/1.J060001',
    title: 'Hover Aeroacoustics',
    publication_year: 2025,
    type: 'article',
    type_crossref: 'proceedings-article',
    biblio: { volume: '63', issue: '2', first_page: '410', last_page: '425' },
    primary_location: {
      source: { display_name: 'AIAA Aviation Forum', issn_l: '0001-1452', issn: ['0001-1452', '1533-385X'] },
    },
    authorships: [{ author: { display_name: 'Wei Zhang' }, institutions: [] }],
  });
  assert.equal(openAlex.volume, '63');
  assert.equal(openAlex.issue, '2');
  assert.equal(openAlex.pages, '410-425');
  assert.equal(openAlex.issn, '0001-1452');
  assert.equal(openAlex.itemType, 'conferencePaper');

  const crossref = mapCrossrefWork({
    DOI: '10.2514/1.J060002',
    title: ['Cruise Aeroacoustics'],
    type: 'journal-article',
    volume: '64',
    issue: '5',
    page: '800-812',
    ISSN: ['0001-1452'],
    'container-title': ['AIAA Journal'],
    issued: { 'date-parts': [[2026]] },
    author: [{ given: 'Lin', family: 'Chen' }],
  });
  assert.equal(crossref.volume, '64');
  assert.equal(crossref.issue, '5');
  assert.equal(crossref.pages, '800-812');
  assert.equal(crossref.issn, '0001-1452');
  assert.equal(crossref.itemType, 'journalArticle');

  // OpenAlex missing issue/issn -> filled from Crossref during merge
  const partialOpenAlex = mapOpenAlexWork({
    doi: 'https://doi.org/10.2514/1.J060002',
    title: 'Cruise Aeroacoustics',
    publication_year: 2026,
    biblio: { volume: '64', first_page: '800', last_page: '800' },
  });
  assert.equal(partialOpenAlex.pages, '800');
  const merged = mergeMetadataResults(partialOpenAlex, crossref);
  assert.equal(merged.volume, '64');
  assert.equal(merged.issue, '5');
  assert.equal(merged.pages, '800');
  assert.equal(merged.issn, '0001-1452');
  assert.equal(merged.itemType, 'journalArticle');
});

// ============================================================================
// 4. MCP-01 & CORE-08: Zotero write guards, papersWrite appPaths, batch dedup/cap
// ============================================================================

test('MCP-01: paperquaySyncFromZotero enforces ADR-0006 optimistic lock on duplicates, delays category creation, and notifies on categoriesCreated > 0', async () => {
  const zoteroDir = createRichZoteroFixture(2);
  const appDataDir = mkdtempSync(path.join(tmpdir(), 'pq-b3-mcp-zotero-'));
  let service: any = null;
  try {
    // Seed library with an existing paper matching ITEM_1 by title/DOI
    const offlineService = new PaperQuayKnowledgeService({ dataDir: appDataDir, isAppRunning: () => false });
    const seedPdf = path.join(appDataDir, 'seed.pdf');
    writeFileSync(seedPdf, '%PDF-1.7\nseed-existing\n');
    const seeded = offlineService.importPdfs({
      paths: [seedPdf],
      metadata: {
        [seedPdf]: {
          title: 'Paper 1',
          doi: '10.1016/j.ast.2025.100001',
        },
      },
    });
    const existingPaperId = seeded.imported[0].id;
    const existingDetails = offlineService.getPaperDetails({ paperId: existingPaperId });
    offlineService.close();

    // 1. Running app + allowWhileAppRunning WITHOUT expectedUpdatedAt -> skips overwriting duplicate categories & creates 0 categories!
    service = new PaperQuayKnowledgeService({ dataDir: appDataDir, isAppRunning: () => true });
    const skippedRes = await service.paperquaySyncFromZotero({
      dataDir: zoteroDir,
      itemKeys: ['ITEM_1'],
      allowWhileAppRunning: true,
    });
    assert.equal(skippedRes.summary.importedCount, 0);
    assert.equal(skippedRes.summary.duplicateCount, 1);
    assert.equal(skippedRes.summary.categoriesCreated, 0);
    assert.equal(skippedRes.duplicates[0].categoryAssignmentSkipped, true);
    assert.deepEqual(service.getPaperDetails({ paperId: existingPaperId }).categoryIds, []);
    assert.equal(service.listCategories().categories.filter((c: any) => !c.isSystem).length, 0);

    // 2. Running app + allowWhileAppRunning WITH stale expectedUpdatedAt -> rejects with PAPER_CONFLICT!
    const revBeforeStale = readExternalWriteMarker(appDataDir).state.library.revision;
    await assert.rejects(
      () => service.paperquaySyncFromZotero({
        dataDir: zoteroDir,
        itemKeys: ['ITEM_1'],
        expectedUpdatedAt: { [existingPaperId]: existingDetails.updatedAt - 1 },
        allowWhileAppRunning: true,
      }),
      (err: any) => err?.code === 'PAPER_CONFLICT',
    );
    // Even though 0 papers were imported, a category was created before the conflict -> markExternalWrite MUST fire!
    const revAfterConflict = readExternalWriteMarker(appDataDir).state.library.revision;
    assert.equal(revAfterConflict, revBeforeStale + 1, 'external write marker must increment when categoriesCreated > 0 even with 0 papers imported');

    // 3. Running app + allowWhileAppRunning WITH fresh expectedUpdatedAt -> updates category cleanly!
    const freshRes = await service.paperquaySyncFromZotero({
      dataDir: zoteroDir,
      itemKeys: ['ITEM_1'],
      expectedUpdatedAt: { [existingPaperId]: existingDetails.updatedAt },
      allowWhileAppRunning: true,
    });
    assert.equal(freshRes.summary.duplicateCount, 1);
    assert.equal(freshRes.duplicates[0].assignedCategoryIds?.length, 1);
    assert.equal(service.getPaperDetails({ paperId: existingPaperId }).categoryIds.length, 1);

    // 4. All-missing-PDF sync creates ZERO orphan categories
    const missingService = new PaperQuayKnowledgeService({
      dataDir: appDataDir,
      isAppRunning: () => false,
      zotero: {
        loadLocalSyncSnapshot: async () => ({
          candidates: [{ itemKey: 'MISSING_1', title: 'No PDF', localPdfPath: undefined }],
          collections: [{ collectionKey: 'COL_ORPHAN', name: 'ShouldNotBeCreated', parentCollectionKey: null, itemCount: 1 }],
          collectionKeysByItemKey: { MISSING_1: ['COL_ORPHAN'] },
        }),
      },
    });
    const missingRes = await missingService.paperquaySyncFromZotero({
      dataDir: zoteroDir,
      collectionKey: 'COL_ORPHAN',
    });
    assert.equal(missingRes.summary.missingPdfCount, 1);
    assert.equal(missingRes.summary.categoriesCreated, 0);
    assert.equal(
      missingService.listCategories().categories.some((c: any) => c.name === 'ShouldNotBeCreated'),
      false,
    );
    missingService.close();

    // 5. Importing ITEM_2 hydrates rich bibliographic metadata + tags in SQLite
    const importRes = await service.paperquaySyncFromZotero({
      dataDir: zoteroDir,
      itemKeys: ['ITEM_2'],
      allowWhileAppRunning: true,
    });
    assert.equal(importRes.summary.importedCount, 1);
    service.close();
    service = null;
  } finally {
    service?.close();
    cleanupDir(zoteroDir);
    cleanupDir(appDataDir);
  }
});

test('CORE-08: MCP previewDeletePapers & deletePapers pass appPaths so managed files delete under empty storageDir', () => {
  const appDataDir = mkdtempSync(path.join(tmpdir(), 'pq-b3-mcp-core08-'));
  let service: any = null;
  try {
    // Configure library with EMPTY storageDir so default <dataDir>/paperquay-data is used
    const store = createLibraryStore({
      dataDir: appDataDir,
      libraryDatabasePath: path.join(appDataDir, 'paperquay-library.sqlite'),
    });
    const lib = store.load();
    lib.settings.storageDir = '';
    store.save(lib);
    store.close();

    service = new PaperQuayKnowledgeService({ dataDir: appDataDir, isAppRunning: () => false });
    const srcPdf = path.join(appDataDir, 'source-empty-storage.pdf');
    writeFileSync(srcPdf, '%PDF-1.7\ndefault-managed-body\n');

    const imported = service.importPdfs({ paths: [srcPdf] }).imported[0];
    assert.ok(imported.storedPath.includes('paperquay-data'));
    assert.equal(existsSync(imported.storedPath), true);

    const preview = service.previewDeletePapers({ paperIds: [imported.id], deleteFiles: true });
    assert.equal(preview.summary.fileCount, 1, 'default managed file must be recognized even when storageDir is empty');
    assert.equal(preview.summary.unmanagedFileCount, 0);
    assert.equal(preview.papers[0].attachments[0].managed, true);
    assert.equal(preview.papers[0].attachments[0].willDelete, true);

    const deleted = service.deletePapers({ paperIds: [imported.id], deleteFiles: true });
    assert.equal(deleted.deletedFileCount, 1);
    assert.equal(existsSync(imported.storedPath), false, 'managed file under default storageDir must be deleted');
  } finally {
    service?.close();
    cleanupDir(appDataDir);
  }
});

test('MCP-01: set_paper_categories deduplicates duplicate paperIds (no self-conflict) and enforces 200-item cap', () => {
  const appDataDir = mkdtempSync(path.join(tmpdir(), 'pq-b3-mcp-batch-'));
  let service: any = null;
  try {
    service = new PaperQuayKnowledgeService({ dataDir: appDataDir, isAppRunning: () => true });
    const srcPdf = path.join(appDataDir, 'dup-batch.pdf');
    writeFileSync(srcPdf, '%PDF-1.7\ndup-batch-body\n');
    const paper = service.importPdfs({ paths: [srcPdf], allowWhileAppRunning: true }).imported[0];
    const cat = service.manageCategory({ action: 'create', name: 'BatchCat', allowWhileAppRunning: true }).category;

    // Duplicate paperIds in the same call must deduplicate and never self-conflict on expectedUpdatedAt!
    const updated = service.setPaperCategories({
      paperIds: [paper.id, paper.id, `native-library:${paper.id}`],
      add: [cat.id, cat.id],
      expectedUpdatedAt: { [paper.id]: paper.updatedAt },
      allowWhileAppRunning: true,
    });
    assert.equal(updated.total, 1);
    assert.deepEqual(updated.updated[0].categoryIds, [cat.id]);

    // > 200 unique paperIds must be rejected by the cap
    const overCapIds = Array.from({ length: 201 }, (_, i) => `paper_${i}`);
    assert.throws(
      () => service.setPaperCategories({
        paperIds: overCapIds,
        add: [cat.id],
        allowWhileAppRunning: true,
      }),
      /At most 200 papers can be updated per call/,
    );
  } finally {
    service?.close();
    cleanupDir(appDataDir);
  }
});
