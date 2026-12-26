import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const { createAppPaths } = require('../electron/backend/libraryStore.cjs');
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { normalizeOptions } = require('../electron/backend/backupSources.cjs');
const { inspectBackupPackage } = require('../electron/backend/backupContainer.cjs');
const { runBackupExport } = require('../electron/backend/backupExport.cjs');
const { stageBackupImport, applyPendingBackupRestore } = require('../electron/backend/backupImport.cjs');
const { parseEditFilePath } = require('../electron/backend/parseEditCommands.cjs');
const { createFileCommands } = require('../electron/backend/fileCommands.cjs');
const { createPathPolicy } = require('../electron/backend/pathPolicy.cjs');
const { createCommandInvoker } = require('../electron/backend.cjs');
const { TOOL_DESCRIPTORS } = require('../electron/mcp/mcpTools.cjs');

function temporaryRoot(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pq-batch6-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

function fixture(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  const stable = new Date(Date.now() - 60000);
  fs.utimesSync(file, stable, stable);
}

test('Batch 6 real snapshot compression and selective encrypted restore', async (t) => {
  const root = temporaryRoot(t);
  const appPaths = createAppPaths({ getPath: () => path.join(root, 'source') });
  const target = createAppPaths({ getPath: () => path.join(root, 'target') });
  fs.mkdirSync(appPaths.dataDir, { recursive: true });
  fs.mkdirSync(target.dataDir, { recursive: true });
  const rows = Array.from({ length: 6000 }, (_, id) => ({
    id, text: 'MinerU OCR synthetic section on acoustic measurement and analysis ' + id,
  }));
  const db = new DatabaseSync(appPaths.libraryDatabasePath);
  db.exec(`CREATE TABLE library_settings(key TEXT PRIMARY KEY, value_json TEXT);
    CREATE TABLE papers(id TEXT PRIMARY KEY, title TEXT);
    CREATE TABLE attachments(id TEXT PRIMARY KEY, paper_id TEXT, kind TEXT, stored_path TEXT,
      original_path TEXT, relative_path TEXT, file_size INTEGER, missing INTEGER, content_hash TEXT);
    BEGIN`);
  const insert = db.prepare('INSERT INTO papers VALUES (?, ?)');
  for (const row of rows) insert.run(row.id, row.text);
  const storedPath = path.join(root, 'source-library', 'original.pdf');
  fixture(storedPath, '%PDF-1.4 fixture');
  db.prepare("INSERT INTO attachments(id, paper_id, kind, stored_path) VALUES ('pdf', '1', 'pdf', ?)").run(storedPath);
  db.exec('COMMIT');
  db.close();
  const notes = new DatabaseSync(appPaths.notesDatabasePath);
  notes.exec('CREATE TABLE notes(id TEXT); CREATE TABLE note_folders(id TEXT)');
  notes.close();
  const rag = new DatabaseSync(appPaths.ragDatabasePath);
  rag.exec('CREATE TABLE rag_indexes(id TEXT); CREATE TABLE rag_chunks(document_key TEXT)');
  rag.close();
  const parseFile = path.join(appPaths.mineruCacheDir, 'paper', 'content_list.json');
  fixture(parseFile, JSON.stringify(rows));
  fixture(path.join(appPaths.mineruCacheDir, 'paper', 'full.md'), rows.map((row) => row.text).join('\n'));
  fixture(path.join(appPaths.mineruCacheDir, 'paper', 'images', 'figure.png'), 'bitmap');
  fixture(path.join(appPaths.mineruCacheDir, 'paper', 'origin.pdf'), '%PDF-1.4');
  fixture(parseEditFilePath(appPaths, parseFile), '{"blocks":{}}');
  fixture(path.join(appPaths.screenshotDir, 'shot.png'), 'screenshot');

  const password = 'synthetic benchmark password';
  const packagePath = path.join(root, 'synthetic.pqbackup');
  await runBackupExport({
    appPaths, store: { load: () => ({ settings: {}, papers: [{ id: '1', attachments: [{ id: 'pdf', storedPath }] }] }) },
    ragStore: { available: true, snapshotTo() {} },
  }, { password, destinationPath: packagePath, options: { includeMineruImages: true } });
  const { manifest } = await inspectBackupPackage({ packagePath, password });
  for (const suffix of ['content_list.json', 'full.md', 'paperquay-library.sqlite']) {
    const entry = manifest.entries.find((item: { packagePath: string }) => item.packagePath.endsWith(suffix));
    assert.equal(entry.compression, 'deflate-raw');
    const reduction = 1 - entry.dataLength / entry.size;
    t.diagnostic(`${suffix} ${entry.size} -> ${entry.dataLength} bytes, ${(100 * reduction).toFixed(1)}% smaller`);
    assert.ok(reduction > 0.65);
  }
  for (const suffix of ['figure.png', 'origin.pdf', 'shot.png']) {
    assert.equal(manifest.entries.find((item: { packagePath: string }) => item.packagePath.endsWith(suffix)).compression, 'none');
  }
  assert.ok(manifest.entries.some((entry: { databaseKind?: string }) => entry.databaseKind === 'rag'));
  const libraryStorageDir = path.join(root, 'restored-library');
  fs.mkdirSync(libraryStorageDir);
  await stageBackupImport({ appPaths: target }, {
    packagePath, password, targets: { libraryStorageDir }, authorizedTargets: [libraryStorageDir],
    options: { skipRag: true, skipMineruImages: true },
  });
  const pending = JSON.parse(fs.readFileSync(path.join(root, 'target', 'PaperQuay-restore', 'pending.json'), 'utf8'));
  assert.equal((await applyPendingBackupRestore(target)).restored, true);
  const pdf = path.join(libraryStorageDir, '1-pdf.pdf');
  assert.equal(fs.statSync(pdf).ino, pending.verifiedPdfs.pdf.ino);
  assert.equal(fs.readFileSync(pdf, 'utf8'), '%PDF-1.4 fixture');
  const restored = path.join(target.mineruCacheDir, 'paper');
  assert.deepEqual(fs.readdirSync(restored).sort(), ['content_list.json', 'full.md']);
  assert.equal(fs.existsSync(target.ragDatabasePath), false);
  assert.equal(fs.readFileSync(parseEditFilePath(target, path.join(restored, 'content_list.json')), 'utf8'), '{"blocks":{}}');
  assert.equal(fs.readFileSync(path.join(target.screenshotDir, 'shot.png'), 'utf8'), 'screenshot');
});

test('MinerU defaults, legacy cache switch and independent overrides', () => {
  assert.equal(normalizeOptions().includeMineruText, true);
  assert.equal(normalizeOptions().includeMineruImages, false);
  assert.equal(normalizeOptions({ includeMineruCache: false }).includeMineruText, false);
  assert.equal(normalizeOptions({ includeMineruCache: true }).includeMineruImages, true);
  assert.equal(normalizeOptions({ includeMineruCache: true, includeMineruImages: false }).includeMineruImages, false);
});

test('folder list and revoke persist across policy reload and reject malformed arguments', async (t) => {
  const root = temporaryRoot(t);
  const appPaths = createAppPaths({ getPath: () => root });
  const folder = path.join(root, 'approved');
  fs.mkdirSync(folder);
  const pathPolicy = createPathPolicy({ appPaths });
  pathPolicy.approveReadDirectory(folder);
  pathPolicy.approveWritePath(folder);
  const invoke = createCommandInvoker(createFileCommands({ appPaths, pathPolicy }));
  const { roots } = await invoke('path_list_approved_roots', {});
  assert.equal(roots[0].access, 'readwrite');
  await assert.rejects(invoke('path_revoke_approved_root', { path: 23 }), /IPC_INVALID_ARGS/);
  assert.deepEqual(await invoke('path_revoke_approved_root', { path: folder }), { revoked: true, roots: [] });
  assert.equal(pathPolicy.isApprovedPath(folder, 'read'), false);
  assert.deepEqual(createPathPolicy({ appPaths }).listApprovedRoots(), []);
});

test('startup restore opens an isolated non-blocking window only for pending work and closes on failure', async () => {
  const source = fs.readFileSync(path.resolve('electron/main.cjs'), 'utf8');
  const body = source.slice(source.indexOf('let restoringAtStartup'), source.indexOf('let restoreResumeLockFile'));
  const events: string[] = [];
  let pending = false;
  class Window {
    constructor(options: { webPreferences: { sandbox: boolean } }) {
      assert.equal(options.webPreferences.sandbox, true);
    }
    loadURL(url: string) {
      assert.match(decodeURIComponent(url), /<progress>/);
      events.push('open');
      return new Promise(() => {});
    }
    isDestroyed() { return false; }
    destroy() { events.push('close'); }
  }
  const run = vm.runInNewContext(body + '\napplyStartupRestore', {
    fs: { existsSync: () => pending }, path, BrowserWindow: Window, app: {}, dialog: {},
  });
  const importer = { applyPendingBackupRestore() { events.push('apply'); if (pending) throw new Error('failed'); } };
  await run(importer, { dataDir: 'temp' });
  pending = true;
  await run({ applyPendingBackupRestore() { events.push('success'); } }, { dataDir: 'temp' });
  await assert.rejects(run(importer, { dataDir: 'temp' }), /failed/);
  assert.deepEqual(events, ['apply', 'open', 'success', 'close', 'open', 'apply', 'close']);
});

test('every mutating MCP descriptor checks the guard before the handler', () => {
  for (const descriptor of TOOL_DESCRIPTORS) {
    if (!descriptor.mutating) continue;
    assert.throws(() => descriptor.handler({
      assertWritable() { throw new Error('guard denied'); },
      [descriptor.method]() { assert.fail('unguarded write'); },
    }, {}), /guard denied/);
  }
});

test('orphan cleanup follows registered external stages only with matching owner metadata', async (t) => {
  const root = temporaryRoot(t);
  const { cleanupOrphanBackupImports } = require('../electron/backend/backupImport.cjs');
  const appPaths = createAppPaths({ getPath: () => path.join(root, 'profile') });
  const restoreId = '20261226000000-abcd1234';
  const local = path.join(root, 'profile', 'PaperQuay-restore', restoreId);
  const stages = ['other-drive', 'unrelated'].map((folder) => path.join(root, folder, '.pq-import-' + restoreId));
  const owner = { restoreId, pid: 0, assetStages: stages };
  fixture(path.join(local, 'owner.json'), JSON.stringify(owner));
  fixture(path.join(stages[0], 'owner.json'), JSON.stringify(owner));
  fixture(path.join(stages[1], 'owner.json'), JSON.stringify({ ...owner, restoreId: 'different' }));
  await cleanupOrphanBackupImports(appPaths, { maxAgeMs: 0 });
  assert.equal(fs.existsSync(stages[0]), false);
  assert.equal(fs.existsSync(stages[1]), true);
});

test('specific backup errors survive serialization through the IPC message', () => {
  const { publicError } = require('../electron/backend/backupCommands.cjs');
  for (const code of ['DB_SNAPSHOT_TIMEOUT', 'FAT32_LIMIT', 'DB_SNAPSHOT_FAILED', 'ENOSPC']) {
    const error = publicError({ code });
    assert.equal(error.code, code);
    assert.ok(error.message.includes(code));
  }
});

test('staged RAG writes validate before locking and reject excluded papers inside the lock', async () => {
  const events: string[] = [];
  const invoke = createCommandInvoker({ rag_stage_embedded_chunks() { events.push('write'); } }, {
    withPaperRagLock(id: string, work: () => void) { events.push(id); return work(); },
    store: { getPaper() { return { ragEnabled: false }; } },
  });
  await assert.rejects(invoke('rag_stage_embedded_chunks', { request: {} }), /IPC_INVALID_ARGS/);
  assert.deepEqual(events, []);
  const request = { documentKey: 'native-library:paper_1', sourceType: 'pdf', chunks: [] };
  await assert.rejects(invoke('rag_stage_embedded_chunks', { request }), /rag_index_excluded/);
  assert.deepEqual(events, ['paper_1']);
});

test('space preflight charges MinerU and vault bytes to their respective devices', async (t) => {
  const root = temporaryRoot(t);
  const appPaths = createAppPaths({ getPath: () => path.join(root, 'profile') });
  const libraryStorageDir = path.join(root, 'library');
  const notesVaultDir = path.join(root, 'vault');
  const devices = [appPaths.dataDir, libraryStorageDir, notesVaultDir];
  for (const directory of devices) fs.mkdirSync(directory, { recursive: true });
  const stat = fsp.stat;
  t.mock.method(fsp, 'stat', async (file: string) => {
    const result = await stat(file);
    const device = devices.indexOf(file);
    if (device !== -1) result.dev = device + 1;
    return result;
  });
  const gib = 1024 ** 3;
  let limited = appPaths.dataDir;
  t.mock.method(fsp, 'statfs', async (file: string) => ({
    bavail: file === limited ? 2 : 20, bsize: gib,
  }));
  const manifest = {
    app: { version: '0.6.0', minReaderVersion: '0.6.0' },
    entries: [{ kind: 'mineru', size: 3 * gib }, { kind: 'notes-vault', size: 2 * gib }],
  };
  const context = { appPaths, container: { inspectBackupPackage: async () => ({ manifest }) } };
  for (limited of [appPaths.dataDir, notesVaultDir]) {
    await assert.rejects(stageBackupImport(context, {
      packagePath: path.join(root, 'synthetic.pqbackup'), authorizedTargets: [libraryStorageDir, notesVaultDir],
      targets: { libraryStorageDir, notesVaultDir },
    }), (error: Error & { code?: string }) => error.code === 'DISK_FULL' && error.message.includes(limited));
  }
});
