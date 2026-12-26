import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { createAppSettingsStore, migrateLegacyOpenAlexApiKey } = require('../electron/backend/appSettings.cjs');
const { createAppSettingsCommands } = require('../electron/backend/appSettingsCommands.cjs');
const { createLibraryCommands } = require('../electron/backend/libraryCommands.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { createPathPolicy, MAX_EPHEMERAL_READ_FILES } = require('../electron/backend/pathPolicy.cjs');
const { createFileCommands } = require('../electron/backend/fileCommands.cjs');
const { createZoteroCommands, collectForbiddenZoteroWritableRoots } = require('../electron/backend/zoteroCommands.cjs');
const { listLocalLibraryItems, listRelatedNotes } = require('../electron/backend/zoteroLocal.cjs');
const { collectBackupSources } = require('../electron/backend/backupSources.cjs');
const { createBackend } = require('../electron/backend.cjs');
const { isTrustedRendererUrl, isTrustedRendererNavigation, createIpcSenderGuard } = require('../electron/ipcSecurity.cjs');
const { RENDERER_ALLOWED_COMMANDS } = require('../electron/ipcAllowlist.cjs');
const { COMMAND_SCHEMAS, validateIpcArgs, validateIpcResult } = require('../electron/ipcCommandRegistry.cjs');
const secretStorage = require('../electron/backend/secretStorage.cjs');
const appSettingsContract = require('../src/shared/appSettingsContract.cjs');

function createHarness(prefix: string) {
  const userDataDir = mkdtempSync(path.join(tmpdir(), prefix));
  const dataDir = path.join(userDataDir, 'PaperQuay');
  mkdirSync(dataDir, { recursive: true });
  const appPaths = {
    dataDir,
    configPath: path.join(dataDir, '.settings', 'paperquay.config.json'),
    mineruCacheDir: path.join(dataDir, '.mineru-cache'),
    parseEditsDir: path.join(dataDir, 'parse-edits'),
    remotePdfDownloadDir: path.join(dataDir, '.downloads', 'pdfs'),
    libraryPath: path.join(dataDir, 'paperquay-library.json'),
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
    notesDatabasePath: path.join(dataDir, 'paperquay-notes.sqlite'),
    ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite'),
    screenshotDir: path.join(dataDir, '.screenshots'),
  };
  const store = createLibraryStore(appPaths);
  const appSettings = createAppSettingsStore({
    appPaths,
    legacyZoteroDir: () => store.loadSettings().zoteroLocalDataDir,
  });
  const pathPolicy = createPathPolicy({
    appPaths,
    store,
    approvedReadPaths: new Set(),
    approvedWritePaths: new Set(),
  });
  return {
    userDataDir,
    dataDir,
    appPaths,
    store,
    appSettings,
    pathPolicy,
    cleanup() {
      try {
        store.close();
      } catch {}
      rmSync(userDataDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
    },
  };
}

function prefsString(value: string): string {
  return JSON.stringify(value).slice(1, -1);
}

function createFakeZoteroDb(zoteroDir: string, attachmentPath: string, notePath?: string) {
  mkdirSync(zoteroDir, { recursive: true });
  const db = new DatabaseSync(path.join(zoteroDir, 'zotero.sqlite'));
  db.exec(`
    CREATE TABLE itemTypes (itemTypeID INTEGER PRIMARY KEY, typeName TEXT);
    CREATE TABLE items (itemID INTEGER PRIMARY KEY, itemTypeID INTEGER, key TEXT, dateAdded TEXT, dateModified TEXT);
    CREATE TABLE deletedItems (itemID INTEGER PRIMARY KEY);
    CREATE TABLE fields (fieldID INTEGER PRIMARY KEY, fieldName TEXT);
    CREATE TABLE itemDataValues (valueID INTEGER PRIMARY KEY, value TEXT);
    CREATE TABLE itemData (itemID INTEGER, fieldID INTEGER, valueID INTEGER);
    CREATE TABLE itemAttachments (itemID INTEGER PRIMARY KEY, parentItemID INTEGER, linkMode INTEGER, contentType TEXT, path TEXT);
    CREATE TABLE itemNotes (itemID INTEGER PRIMARY KEY, parentItemID INTEGER, note TEXT);
    CREATE TABLE creators (creatorID INTEGER PRIMARY KEY, firstName TEXT, lastName TEXT);
    CREATE TABLE itemCreators (itemID INTEGER, creatorID INTEGER, orderIndex INTEGER);
    CREATE TABLE collections (collectionID INTEGER PRIMARY KEY, collectionName TEXT, parentCollectionID INTEGER, key TEXT);
    CREATE TABLE collectionItems (collectionID INTEGER, itemID INTEGER);

    INSERT INTO itemTypes VALUES (1, 'journalArticle'), (2, 'attachment');
    INSERT INTO items VALUES (10, 1, 'PARENT1', '2026-01-01', '2026-01-01'), (11, 2, 'ATTKEY1', '2026-01-01', '2026-01-01');
    INSERT INTO fields VALUES (1, 'title');
    INSERT INTO itemDataValues VALUES (1, 'Linked Paper');
    INSERT INTO itemData VALUES (10, 1, 1);
  `);
  db.prepare('INSERT INTO itemAttachments VALUES (?, ?, ?, ?, ?)').run(
    11,
    10,
    2,
    'application/pdf',
    attachmentPath,
  );
  if (notePath) {
    db.prepare('INSERT INTO items VALUES (12, 2, ?, ?, ?)').run('NOTE1', '2026-01-01', '2026-01-01');
    db.prepare('INSERT INTO itemAttachments VALUES (12, 10, 2, ?, ?)').run('text/plain', notePath);
  }
  db.close();
}

test('CORE-01: app_settings_patch & library_update_settings validate mineruCacheDir, remotePdfDownloadDir and zoteroLocalDataDir via pathPolicy', async () => {
  const h = createHarness('paperquay-core01-settings-');
  const unapprovedDir = mkdtempSync(path.join(tmpdir(), 'paperquay-core01-unapproved-'));
  const approvedCacheDir = mkdtempSync(path.join(tmpdir(), 'paperquay-core01-cache-'));
  const approvedDownloadDir = mkdtempSync(path.join(tmpdir(), 'paperquay-core01-dl-'));
  const approvedVaultDir = mkdtempSync(path.join(tmpdir(), 'paperquay-core01-vault-'));
  const approvedZoteroDir = mkdtempSync(path.join(tmpdir(), 'paperquay-core01-zotero-'));

  try {
    const appCmds = createAppSettingsCommands({
      appPaths: h.appPaths,
      appSettings: h.appSettings,
      pathPolicy: h.pathPolicy,
      store: h.store,
    });
    const libCmds = createLibraryCommands({
      appPaths: h.appPaths,
      appSettings: h.appSettings,
      pathPolicy: h.pathPolicy,
      store: h.store,
    });

    // Unapproved mineruCacheDir / remotePdfDownloadDir / zoteroLocalDataDir must be rejected.
    assert.throws(
      () => appCmds.app_settings_patch({ patch: { mineruCacheDir: unapprovedDir } }),
      /not allowed without a directory picker/i,
    );
    assert.throws(
      () => appCmds.app_settings_patch({ patch: { remotePdfDownloadDir: unapprovedDir } }),
      /not allowed without a directory picker/i,
    );
    assert.throws(
      () => appCmds.app_settings_patch({ patch: {}, zoteroLocalDataDir: unapprovedDir }),
      /not authorized/i,
    );
    assert.throws(
      () => appCmds.app_settings_migrate_legacy({ settings: { mineruCacheDir: unapprovedDir } }),
      /not allowed without a directory picker/i,
    );
    assert.throws(
      () => appCmds.app_settings_migrate_legacy({ zoteroLocalDataDir: unapprovedDir }),
      /not authorized/i,
    );
    // dataDir root itself cannot be set as mineruCacheDir or remotePdfDownloadDir.
    assert.throws(
      () => appCmds.app_settings_patch({ patch: { mineruCacheDir: h.dataDir } }),
      /not allowed without a directory picker/i,
    );

    // Default paths and empty reset values are accepted.
    assert.equal(appCmds.app_settings_patch({ patch: { mineruCacheDir: h.appPaths.mineruCacheDir } }).ok, true);
    assert.equal(appCmds.app_settings_patch({ patch: { remotePdfDownloadDir: h.appPaths.remotePdfDownloadDir } }).ok, true);
    assert.equal(appCmds.app_settings_patch({ patch: { mineruCacheDir: '' } }).ok, true);

    // Approved directories work for mineruCacheDir / remotePdfDownloadDir.
    h.pathPolicy.approveReadDirectory(approvedCacheDir);
    h.pathPolicy.approveWritePath(approvedCacheDir);
    h.pathPolicy.approveReadDirectory(approvedDownloadDir);
    h.pathPolicy.approveWritePath(approvedDownloadDir);
    assert.equal(appCmds.app_settings_patch({ patch: { mineruCacheDir: approvedCacheDir } }).ok, true);
    assert.equal(appCmds.app_settings_patch({ patch: { remotePdfDownloadDir: approvedDownloadDir } }).ok, true);

    // zoteroLocalDataDir MUST reject ANY pathPolicy.writeRoots() (including custom vault/cache/download dirs),
    // even if someone also approved it as a Zotero directory!
    h.pathPolicy.approveWritePath(approvedVaultDir);
    const forbidden = collectForbiddenZoteroWritableRoots({
      appPaths: h.appPaths,
      pathPolicy: h.pathPolicy,
      store: h.store,
    });
    const normalizedVaultDir = (realpathSync.native ? realpathSync.native(approvedVaultDir) : path.resolve(approvedVaultDir)).toLowerCase();
    assert.ok(
      forbidden.some((root: string) => {
        const resolved = existsSync(root) && realpathSync.native ? realpathSync.native(root) : path.resolve(root);
        return resolved.toLowerCase() === normalizedVaultDir;
      }),
      'forbiddenAppWritableRoots must include all pathPolicy.writeRoots()',
    );
    assert.throws(
      () => appCmds.app_settings_patch({ patch: {}, zoteroLocalDataDir: path.join(approvedVaultDir, 'fake-zotero') }),
      /not allowed inside application storage/i,
    );
    await assert.rejects(
      () => libCmds.library_update_settings({
        settings: { ...h.store.loadSettings(), zoteroLocalDataDir: path.join(approvedVaultDir, 'fake-zotero') },
      }),
      /not allowed inside application storage/i,
    );
    await assert.rejects(
      () => libCmds.library_update_settings({
        settings: { ...h.store.loadSettings(), zoteroLocalDataDir: unapprovedDir },
      }),
      /not authorized/i,
    );

    // Non-writable directory approved via zotero_select_local_data_dir IS allowed.
    h.pathPolicy.approveZoteroDirectory(approvedZoteroDir);
    const zoteroOk = appCmds.app_settings_patch({ patch: {}, zoteroLocalDataDir: approvedZoteroDir });
    assert.equal(zoteroOk.ok, true);
    assert.equal(zoteroOk.zoteroLocalDataDir, approvedZoteroDir);
  } finally {
    h.cleanup();
    rmSync(unapprovedDir, { recursive: true, force: true });
    rmSync(approvedCacheDir, { recursive: true, force: true });
    rmSync(approvedDownloadDir, { recursive: true, force: true });
    rmSync(approvedVaultDir, { recursive: true, force: true });
    rmSync(approvedZoteroDir, { recursive: true, force: true });
  }
});

test('CORE-01: forged prefs.js in non-official Zotero dataDir or writable roots is refused', async () => {
  const h = createHarness('paperquay-core01-prefs-');
  const victimDir = mkdtempSync(path.join(tmpdir(), 'paperquay-core01-victim-'));
  const customZoteroDir = mkdtempSync(path.join(tmpdir(), 'paperquay-core01-custom-zotero-'));
  const fakeAppData = mkdtempSync(path.join(tmpdir(), 'paperquay-core01-appdata-'));
  const previousAppData = process.env.APPDATA;
  process.env.APPDATA = fakeAppData;

  try {
    const victimPdf = path.join(victimDir, 'secret.pdf');
    const victimNote = path.join(victimDir, 'secret.txt');
    writeFileSync(victimPdf, '%PDF-1.7\nsecret\n');
    writeFileSync(victimNote, 'TOP SECRET NOTE');

    // Forge prefs.js directly inside customZoteroDir pointing baseAttachmentPath to victimDir.
    createFakeZoteroDb(customZoteroDir, 'attachments:secret.pdf', 'attachments:secret.txt');
    writeFileSync(
      path.join(customZoteroDir, 'prefs.js'),
      `user_pref("extensions.zotero.baseAttachmentPath", "${prefsString(victimDir)}");\n`,
    );

    // Even when customZoteroDir is explicitly approved, non-official prefs.js inside dataDir MUST be ignored.
    h.pathPolicy.approveZoteroDirectory(customZoteroDir);
    const zoteroCmds = createZoteroCommands({
      appPaths: h.appPaths,
      appSettings: h.appSettings,
      pathPolicy: h.pathPolicy,
      store: h.store,
    });
    const items = await zoteroCmds.zotero_list_local_library_items({ options: { dataDir: customZoteroDir } });
    assert.equal(items.length, 1);
    assert.equal(items[0].localPdfPath, undefined, 'forged prefs.js in non-official dataDir must not resolve attachments:');
    assert.equal(h.pathPolicy.isReadAllowed(victimPdf), false);

    const notes = await zoteroCmds.zotero_list_related_notes({ options: { dataDir: customZoteroDir, itemKey: 'PARENT1' } });
    assert.equal(notes.length, 0, 'forged prefs.js must not leak linked text notes');

    // Direct call to zoteroLocal.cjs also ignores non-official prefs.js in dataDir.
    const directItems = await listLocalLibraryItems({ dataDir: customZoteroDir });
    assert.equal(directItems[0].localPdfPath, undefined);
    const directNotes = await listRelatedNotes({ dataDir: customZoteroDir, itemKey: 'PARENT1' });
    assert.equal(directNotes.length, 0);

    // If an official profile dir is inside a forbidden writable root, prefs.js there is also refused.
    const writableProfile = path.join(fakeAppData, 'Zotero', 'Zotero', 'Profiles', 'evil.default');
    mkdirSync(writableProfile, { recursive: true });
    writeFileSync(
      path.join(writableProfile, 'prefs.js'),
      [
        `user_pref("extensions.zotero.dataDir", "${prefsString(customZoteroDir)}");`,
        `user_pref("extensions.zotero.baseAttachmentPath", "${prefsString(victimDir)}");`,
      ].join('\n') + '\n',
    );
    h.pathPolicy.approveWritePath(fakeAppData);
    const blockedItems = await zoteroCmds.zotero_list_local_library_items({ options: { dataDir: customZoteroDir } });
    assert.equal(blockedItems[0].localPdfPath, undefined, 'prefs.js inside any writable root must be refused');
  } finally {
    if (previousAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = previousAppData;
    h.cleanup();
    rmSync(victimDir, { recursive: true, force: true });
    rmSync(customZoteroDir, { recursive: true, force: true });
    rmSync(fakeAppData, { recursive: true, force: true });
  }
});

test('CORE-01: backupSources skips unauthorized custom mineruCacheDir and warns instead of exfiltrating files', async () => {
  const h = createHarness('paperquay-core01-backup-');
  const sensitiveDir = mkdtempSync(path.join(tmpdir(), 'paperquay-core01-sensitive-'));
  const authorizedCustomDir = mkdtempSync(path.join(tmpdir(), 'paperquay-core01-auth-mineru-'));

  try {
    const secretFile = path.join(sensitiveDir, 'private.txt');
    writeFileSync(secretFile, 'DO NOT BACKUP');
    const oldTime = new Date(Date.now() - 60_000);
    require('node:fs').utimesSync(secretFile, oldTime, oldTime);

    // Write unapproved custom mineruCacheDir directly into paperquay.config.json (simulating tampering or legacy config).
    mkdirSync(path.dirname(h.appPaths.configPath), { recursive: true });
    writeFileSync(
      h.appPaths.configPath,
      JSON.stringify({ version: 2, revision: 1, settings: { mineruCacheDir: sensitiveDir } }),
      'utf8',
    );

    const unauthCollected = await collectBackupSources(
      { appPaths: h.appPaths, store: h.store, pathPolicy: h.pathPolicy },
      { snapshots: false, options: { preset: 'migration', includeRag: false, includePdfs: false, includeVault: false } },
    );
    assert.equal(
      unauthCollected.entries.some((entry: any) => entry.kind === 'mineru' && entry.originalName === 'private.txt'),
      false,
      'unauthorized custom mineruCacheDir must never be walked by backupSources',
    );
    assert.ok(
      unauthCollected.warnings.some((warning: any) => warning.code === 'MINERU_CACHE_NOT_AUTHORIZED'),
      'expected MINERU_CACHE_NOT_AUTHORIZED warning',
    );

    // Authorized custom mineruCacheDir IS walked normally.
    const cacheFile = path.join(authorizedCustomDir, 'doc-1', 'full.md');
    mkdirSync(path.dirname(cacheFile), { recursive: true });
    writeFileSync(cacheFile, '# parsed');
    require('node:fs').utimesSync(cacheFile, oldTime, oldTime);
    h.pathPolicy.approveReadDirectory(authorizedCustomDir);
    writeFileSync(
      h.appPaths.configPath,
      JSON.stringify({ version: 2, revision: 2, settings: { mineruCacheDir: authorizedCustomDir } }),
      'utf8',
    );
    const authCollected = await collectBackupSources(
      { appPaths: h.appPaths, store: h.store, pathPolicy: h.pathPolicy },
      { snapshots: false, options: { preset: 'migration', includeRag: false, includePdfs: false, includeVault: false } },
    );
    assert.equal(
      authCollected.entries.some((entry: any) => entry.kind === 'mineru' && entry.originalName === 'full.md'),
      true,
      'authorized custom mineruCacheDir should still be included in backup',
    );
  } finally {
    h.cleanup();
    rmSync(sensitiveDir, { recursive: true, force: true });
    rmSync(authorizedCustomDir, { recursive: true, force: true });
  }
});

test('CORE-02: win32 file:// drive-letter case normalization aligns IPC guard with navigation guard', () => {
  const options = { isDev: false, devServerUrl: '', appDir: 'c:\\dev\\PaperQuay\\electron', platform: 'win32' };
  const chromiumUrl = 'file:///C:/dev/PaperQuay/dist/index.html#/library';
  assert.equal(isTrustedRendererUrl(chromiumUrl, options), true);
  assert.equal(isTrustedRendererNavigation(chromiumUrl, options), true);
  assert.doesNotThrow(() => createIpcSenderGuard(options)({ senderFrame: { url: chromiumUrl, parent: null } }));
});

test('CORE-03: openAlexApiKey migrates from plaintext SQLite to enc:v2: appSettings secrets and injects into metadata lookup', async () => {
  const h = createHarness('paperquay-core03-openalex-');
  const originalFetch = globalThis.fetch;

  try {
    assert.equal(appSettingsContract.SECRET_KEYS.includes('openAlexApiKey'), true);

    // Seed legacy plaintext key in SQLite library_settings.
    const rawDb = new DatabaseSync(h.appPaths.libraryDatabasePath);
    rawDb.prepare(`
      INSERT INTO library_settings (key, value_json) VALUES ('openAlexApiKey', ?)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json
    `).run(JSON.stringify('oa-legacy-secret-123'));
    rawDb.close();

    // Migration moves plaintext into enc:v2: secrets and deletes SQLite plaintext row.
    const migration = migrateLegacyOpenAlexApiKey({ appSettings: h.appSettings, store: h.store });
    assert.equal(migration.migrated, true);
    assert.equal(migration.cleared, true);

    const rawConfigText = readFileSync(h.appPaths.configPath, 'utf8');
    assert.equal(rawConfigText.includes('oa-legacy-secret-123'), false, 'config file must not store plaintext openAlexApiKey');
    assert.match(rawConfigText, /enc:v2:/, 'config file must use enc:v2: encryption');
    assert.equal(h.appSettings.getSecrets().openAlexApiKey, 'oa-legacy-secret-123');

    const verifyDb = new DatabaseSync(h.appPaths.libraryDatabasePath);
    const leftoverRow = verifyDb.prepare("SELECT value_json FROM library_settings WHERE key = 'openAlexApiKey'").get();
    verifyDb.close();
    assert.equal(leftoverRow, undefined, 'SQLite library_settings must have no plaintext openAlexApiKey row');

    // Updating unrelated library settings must not clobber the encrypted secret or re-introduce plaintext.
    const libCmds = createLibraryCommands({
      appPaths: h.appPaths,
      appSettings: h.appSettings,
      pathPolicy: h.pathPolicy,
      store: h.store,
    });
    const pubSettings = await libCmds.library_get_settings();
    assert.equal(pubSettings.openAlexApiKey, '');
    await libCmds.library_update_settings({
      settings: { ...pubSettings, openAlexMailto: 'researcher@example.edu', openAlexApiKey: '' },
    });
    assert.equal(h.appSettings.getSecrets().openAlexApiKey, 'oa-legacy-secret-123');

    // Updating the encrypted secret via app_settings_patch_secrets immediately feeds lookup_literature_metadata.
    const appCmds = createAppSettingsCommands({
      appPaths: h.appPaths,
      appSettings: h.appSettings,
      pathPolicy: h.pathPolicy,
      store: h.store,
    });
    assert.equal(appCmds.app_settings_patch_secrets({ patch: { openAlexApiKey: 'oa-rotated-secret-999' } }).ok, true);

    const requestedUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes('api.openalex.org')) {
        return new Response(JSON.stringify({
          doi: 'https://doi.org/10.1000/test-oa',
          title: 'Encrypted Key Test Paper',
          publication_year: 2026,
          authorships: [],
        }), { headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ message: {} }), { status: 404 });
    }) as typeof fetch;

    const meta = await libCmds.lookup_literature_metadata({ request: { doi: '10.1000/test-oa' } });
    assert.equal(meta?.title, 'Encrypted Key Test Paper');
    assert.ok(
      requestedUrls.some((url) => url.includes('api.openalex.org') && url.includes('api_key=oa-rotated-secret-999')),
      `expected decrypted OpenAlex key in request URL, saw: ${requestedUrls.join(', ')}`,
    );
  } finally {
    globalThis.fetch = originalFetch;
    h.cleanup();
  }
});

test('CORE-04: persistent roots are isolated from bounded ephemeral file approvals and reader_secret_* IPCs are removed', async () => {
  const h = createHarness('paperquay-core04-isolation-');
  const persistentDir = mkdtempSync(path.join(tmpdir(), 'paperquay-core04-persistent-'));
  const filesDir = mkdtempSync(path.join(tmpdir(), 'paperquay-core04-files-'));

  try {
    // 1. Deprecated reader_secret_* commands are completely removed.
    assert.equal(RENDERER_ALLOWED_COMMANDS.has('reader_secret_decrypt'), false);
    assert.equal(RENDERER_ALLOWED_COMMANDS.has('reader_secret_encrypt'), false);
    assert.equal(RENDERER_ALLOWED_COMMANDS.has('reader_secret_encryption_available'), false);
    assert.equal('createConfigSecretCommands' in secretStorage, false);

    // 2. Persistent directory roots survive >500 ephemeral single-file approvals without FIFO eviction.
    const persistentFile = path.join(persistentDir, 'keep.txt');
    writeFileSync(persistentFile, 'keep');
    h.pathPolicy.approveReadDirectory(persistentDir);
    h.pathPolicy.approveWritePath(persistentDir);

    const createdFiles: string[] = [];
    for (let i = 0; i < MAX_EPHEMERAL_READ_FILES + 40; i += 1) {
      const f = path.join(filesDir, `doc-${i}.pdf`);
      writeFileSync(f, '%PDF-1.7\n');
      createdFiles.push(f);
    }
    h.pathPolicy.approveReadFilesOnly(createdFiles);

    // Persistent root is untouched both in-memory and after reload from disk.
    assert.equal(h.pathPolicy.isReadAllowed(persistentFile), true);
    assert.equal(h.pathPolicy.isWriteAllowed(path.join(persistentDir, 'out.txt')), true);

    const persistedJson = JSON.parse(
      readFileSync(path.join(h.dataDir, '.paperquay-approved-roots.json'), 'utf8'),
    );
    assert.equal(persistedJson.version, 2);
    assert.equal(persistedJson.ephemeralReadFiles.length, MAX_EPHEMERAL_READ_FILES);
    const normalizedPersistentDir = (realpathSync.native ? realpathSync.native(persistentDir) : path.resolve(persistentDir)).toLowerCase();
    const matchesPersistentDir = (r: string) => {
      const resolved = existsSync(r) && realpathSync.native ? realpathSync.native(r) : path.resolve(r);
      return resolved.toLowerCase() === normalizedPersistentDir;
    };
    assert.ok(
      persistedJson.readRoots.some(matchesPersistentDir),
      'persistent readRoots must never be evicted by ephemeral file approvals',
    );
    assert.ok(
      persistedJson.writeRoots.some(matchesPersistentDir),
      'persistent writeRoots must never be evicted by ephemeral file approvals',
    );

    // Oldest ephemeral file was evicted, newest remains allowed, sibling unapproved file never allowed.
    const unapprovedSibling = path.join(filesDir, 'unselected-secret.txt');
    writeFileSync(unapprovedSibling, 'secret');
    assert.equal(h.pathPolicy.isReadAllowed(createdFiles[0]), false, 'oldest ephemeral file should be evicted by FIFO');
    assert.equal(h.pathPolicy.isReadAllowed(createdFiles.at(-1)!), true, 'newest ephemeral file should remain allowed');
    assert.equal(h.pathPolicy.isReadAllowed(unapprovedSibling), false, 'parent dir must never be exposed');

    // Reload across restart preserves persistent roots and bounded ephemeral files.
    const reloaded = createPathPolicy({ appPaths: h.appPaths, store: h.store });
    assert.equal(reloaded.isReadAllowed(persistentFile), true);
    assert.equal(reloaded.isWriteAllowed(path.join(persistentDir, 'out.txt')), true);
    assert.equal(reloaded.isReadAllowed(createdFiles[0]), false);
    assert.equal(reloaded.isReadAllowed(createdFiles.at(-1)!), true);
    assert.equal(reloaded.isReadAllowed(unapprovedSibling), false);

    // 3. approveWriteFile grants single-file write without exposing sibling files or polluting writeRoots.
    const saveTarget = path.join(filesDir, 'exported-annotated.pdf');
    h.pathPolicy.approveWriteFile(saveTarget);
    assert.equal(h.pathPolicy.isWriteAllowed(saveTarget), true);
    assert.equal(h.pathPolicy.isWriteAllowed(path.join(filesDir, 'sibling-write.pdf')), false);
    assert.equal(
      h.pathPolicy.writeRoots().some((r: string) => path.resolve(r).toLowerCase() === path.resolve(filesDir).toLowerCase()),
      false,
    );

    // 4. Backend drag-drop entry (backend.approveReadPaths) approves only the exact dropped file.
    const prevInProcess = process.env.PAPERQUAY_RAG_INPROCESS;
    process.env.PAPERQUAY_RAG_INPROCESS = '1';
    const backend = createBackend({
      app: {
        isPackaged: false,
        getVersion: () => '0.0.0-test',
        getPath: () => h.userDataDir,
      },
      shutdownBackend: async () => undefined,
    });
    try {
      const droppedPdf = path.join(filesDir, 'dropped.pdf');
      const siblingSecret = path.join(filesDir, 'dropped-sibling.txt');
      writeFileSync(droppedPdf, '%PDF-1.7\n');
      writeFileSync(siblingSecret, 'secret');
      backend.approveReadPaths([droppedPdf]);
      assert.equal(backend.pathPolicy.isReadAllowed(droppedPdf), true);
      assert.equal(backend.pathPolicy.isReadAllowed(siblingSecret), false);
      assert.equal(backend.pathPolicy.isReadAllowed(filesDir), false);
      assert.equal(backend.listRegisteredCommands().includes('reader_secret_decrypt'), false);
      assert.equal(backend.listRegisteredCommands().includes('capture_system_screenshot_cancel'), true);
    } finally {
      if (prevInProcess === undefined) delete process.env.PAPERQUAY_RAG_INPROCESS;
      else process.env.PAPERQUAY_RAG_INPROCESS = prevInProcess;
      await backend.shutdown({ timeoutMs: 1000 });
    }
  } finally {
    h.cleanup();
    rmSync(persistentDir, { recursive: true, force: true });
    rmSync(filesDir, { recursive: true, force: true });
  }
});

test('CORE-05: capture_system_screenshot_cancel is registered with schema and desktop helper matches IPC', async () => {
  assert.equal(RENDERER_ALLOWED_COMMANDS.has('capture_system_screenshot_cancel'), true);
  assert.ok(COMMAND_SCHEMAS.capture_system_screenshot_cancel);
  assert.equal(validateIpcArgs('capture_system_screenshot_cancel', {}), true);
  assert.equal(validateIpcResult('capture_system_screenshot_cancel', true), true);
  assert.equal(validateIpcResult('capture_system_screenshot_cancel', false), true);

  const desktopSource = readFileSync(path.resolve('src/services/desktop.ts'), 'utf8');
  assert.match(desktopSource, /capture_system_screenshot_cancel/);
  assert.match(desktopSource, /export async function cancelSystemScreenshot/);
  assert.equal(/reader_secret_(?:encrypt|decrypt)/.test(desktopSource), false);

  const citationsSource = readFileSync(path.resolve('src/features/reader/hooks/useQaCitations.ts'), 'utf8');
  assert.match(citationsSource, /handleCancelSystemScreenshotNative/);
  assert.match(citationsSource, /cancelSystemScreenshot/);

  // Non-win32 returns null cleanly and cancel returns false when idle.
  const h = createHarness('paperquay-core05-idle-');
  try {
    const fileCmds = createFileCommands({
      appPaths: h.appPaths,
      pathPolicy: h.pathPolicy,
      store: h.store,
      platform: 'darwin',
    });
    assert.equal(await fileCmds.capture_system_screenshot(), null);
    assert.equal(await fileCmds.capture_system_screenshot_cancel(), false);
    assert.equal(existsSync(h.appPaths.screenshotDir), false);
  } finally {
    h.cleanup();
  }
});
