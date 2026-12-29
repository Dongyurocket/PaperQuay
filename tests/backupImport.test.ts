import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { writeBackupPackage } = require('../electron/backend/backupContainer.cjs');
const { createAppSettingsStore } = require('../electron/backend/appSettings.cjs');
const { createBackupCommands } = require('../electron/backend/backupCommands.cjs');
const {
  PRE_IMPORT_MARKER_FILE,
  applyPendingBackupRestore,
  getBackupStatus,
  moveDirectory,
  prepareRollback,
  stageBackupImport,
} = require('../electron/backend/backupImport.cjs');

const PASSWORD = 'correct horse battery staple';

const LIBRARY_SCHEMA_SQL = `
  CREATE TABLE library_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
  CREATE TABLE papers (id TEXT PRIMARY KEY);
  CREATE TABLE attachments (
    id TEXT PRIMARY KEY, paper_id TEXT NOT NULL, kind TEXT NOT NULL, original_path TEXT,
    stored_path TEXT NOT NULL, relative_path TEXT, file_name TEXT NOT NULL, mime_type TEXT,
    file_size INTEGER NOT NULL, content_hash TEXT, missing INTEGER NOT NULL DEFAULT 0
  );
`;

async function createTempEnv(prefix = 'paperquay-s3s4-') {
  const userDataDir = await mkdtemp(path.join(tmpdir(), prefix));
  const dataDir = path.join(userDataDir, 'PaperQuay');
  const libraryDir = path.join(userDataDir, 'Library');
  const translatedDir = path.join(userDataDir, 'Translated');
  const appPaths = {
    userDataDir,
    dataDir,
    configPath: path.join(dataDir, '.settings', 'paperquay.config.json'),
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
    notesDatabasePath: path.join(dataDir, 'paperquay-notes.sqlite'),
    ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite'),
    mineruCacheDir: path.join(dataDir, '.mineru-cache'),
    remotePdfDownloadDir: path.join(dataDir, '.downloads', 'pdfs'),
  };
  await mkdir(path.join(dataDir, '.settings'), { recursive: true });
  await mkdir(libraryDir, { recursive: true });
  await mkdir(translatedDir, { recursive: true });
  return {
    userDataDir,
    dataDir,
    libraryDir,
    translatedDir,
    appPaths,
    dispose: () => rm(userDataDir, { recursive: true, force: true }),
  };
}

function writeLibraryDb(
  dbPath: string,
  {
    storageDir,
    translatedPdfDir,
    paperId,
    pdfFilePath,
    translatedFilePath,
    pdfSize = 10,
    translatedSize = 10,
  }: {
    storageDir: string;
    translatedPdfDir: string;
    paperId: string;
    pdfFilePath: string;
    translatedFilePath: string;
    pdfSize?: number;
    translatedSize?: number;
  },
) {
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(LIBRARY_SCHEMA_SQL);
    const setSetting = db.prepare('INSERT INTO library_settings (key, value_json) VALUES (?, ?)');
    setSetting.run('storageDir', JSON.stringify(storageDir));
    setSetting.run('translatedPdfDir', JSON.stringify(translatedPdfDir));
    setSetting.run('notesVaultDir', JSON.stringify(''));
    db.prepare('INSERT INTO papers (id) VALUES (?)').run(paperId);
    const insertAtt = db.prepare(
      'INSERT INTO attachments (id, paper_id, kind, stored_path, file_name, file_size, missing) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    insertAtt.run(`att-pdf-${paperId}`, paperId, 'pdf', pdfFilePath, path.basename(pdfFilePath), pdfSize, 0);
    insertAtt.run(
      `att-zh-${paperId}`,
      paperId,
      'translated-pdf',
      translatedFilePath,
      path.basename(translatedFilePath),
      translatedSize,
      0,
    );
  } finally {
    db.close();
  }
}

function writeNotesDb(dbPath: string, noteId: string) {
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE notes (id TEXT PRIMARY KEY); CREATE TABLE note_folders (id TEXT PRIMARY KEY);');
    db.prepare('INSERT INTO notes (id) VALUES (?)').run(noteId);
  } finally {
    db.close();
  }
}

function readPaperIds(dbPath: string): string[] {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare('SELECT id FROM papers ORDER BY id').all().map((row: { id: string }) => row.id);
  } finally {
    db.close();
  }
}

async function createStatePackage(
  env: Awaited<ReturnType<typeof createTempEnv>>,
  {
    packageName,
    paperId,
    pdfContent,
    translatedContent,
    config,
    sourceLibraryDir = env.libraryDir,
    sourceTranslatedDir = env.translatedDir,
  }: {
    packageName: string;
    paperId: string;
    pdfContent: string;
    translatedContent: string;
    config: Record<string, unknown>;
    sourceLibraryDir?: string;
    sourceTranslatedDir?: string;
  },
) {
  const workDir = path.join(env.userDataDir, `pkg-build-${packageName}`);
  await mkdir(workDir, { recursive: true });
  const libraryDbPath = path.join(workDir, 'paperquay-library.sqlite');
  const notesDbPath = path.join(workDir, 'paperquay-notes.sqlite');
  const pdfBuf = Buffer.from(pdfContent, 'utf8');
  const translatedBuf = Buffer.from(translatedContent, 'utf8');
  const pdfFileName = `${paperId}.pdf`;
  const translatedFileName = `${paperId}-zh.pdf`;

  writeLibraryDb(libraryDbPath, {
    storageDir: sourceLibraryDir,
    translatedPdfDir: sourceTranslatedDir,
    paperId,
    pdfFilePath: path.join(sourceLibraryDir, pdfFileName),
    translatedFilePath: path.join(sourceTranslatedDir, translatedFileName),
    pdfSize: pdfBuf.length,
    translatedSize: translatedBuf.length,
  });
  writeNotesDb(notesDbPath, `note-${paperId}`);

  const packagePath = path.join(env.userDataDir, `${packageName}.pqbackup`);
  const manifest = {
    manifestVersion: 1,
    createdAt: '2026-12-15T00:00:00.000Z',
    app: {
      name: 'PaperQuay',
      version: '0.6.10',
      minReaderVersion: '0.6.10',
      platform: process.platform,
      arch: process.arch,
    },
    schema: { library: 1, notes: 1, rag: 0 },
    sourceRoots: {
      dataDir: env.dataDir,
      libraryStorageDir: sourceLibraryDir,
      translatedPdfDir: sourceTranslatedDir,
      mineruCacheDir: env.appPaths.mineruCacheDir,
      notesVaultDir: null,
    },
    resolvedRoots: {},
    counts: { papers: 1, attachments: 2, notes: 1, noteFolders: 0 },
    warnings: [],
  };

  const entries = [
    {
      kind: 'database',
      databaseKind: 'library',
      schemaVersion: 1,
      sourceRoot: 'dataDir',
      relativePath: 'paperquay-library.sqlite',
      packagePath: 'data/paperquay-library.sqlite',
      data: readFileSync(libraryDbPath),
    },
    {
      kind: 'database',
      databaseKind: 'notes',
      schemaVersion: 1,
      sourceRoot: 'dataDir',
      relativePath: 'paperquay-notes.sqlite',
      packagePath: 'data/paperquay-notes.sqlite',
      data: readFileSync(notesDbPath),
    },
    {
      kind: 'config',
      encoding: 'utf8',
      sourceRoot: 'dataDir',
      relativePath: '.settings/paperquay.config.json',
      packagePath: 'config/paperquay.config.json',
      data: Buffer.from(JSON.stringify(config, null, 2)),
    },
    {
      kind: 'renderer-local-storage',
      encoding: 'utf8',
      sourceRoot: 'dataDir',
      relativePath: 'renderer-local-storage.json',
      packagePath: 'renderer/local-storage.json',
      data: Buffer.from(JSON.stringify({ 'paper-reader-settings-v3': '{}' })),
    },
    {
      kind: 'library-pdf',
      paperId,
      attachmentId: `att-pdf-${paperId}`,
      fileName: pdfFileName,
      expectedContentHash: '',
      sourceRoot: 'libraryStorageDir',
      relativePath: pdfFileName,
      packagePath: `library/${paperId}-att-pdf-${paperId}.pdf`,
      data: pdfBuf,
    },
    {
      kind: 'translated-pdf',
      paperId,
      attachmentId: `att-zh-${paperId}`,
      fileName: translatedFileName,
      expectedContentHash: '',
      sourceRoot: 'translatedPdfDir',
      relativePath: translatedFileName,
      packagePath: `translated/${paperId}-att-zh-${paperId}.pdf`,
      data: translatedBuf,
    },
  ];

  await writeBackupPackage({
    outputPath: packagePath,
    password: PASSWORD,
    manifest,
    entries,
    compressionLevel: 'standard',
  });
  return packagePath;
}

async function seedInitialState(env: Awaited<ReturnType<typeof createTempEnv>>) {
  const pdfPath = path.join(env.libraryDir, 'state0.pdf');
  const zhPath = path.join(env.translatedDir, 'state0-zh.pdf');
  await writeFile(pdfPath, 'STATE-0-LIBRARY-PDF', 'utf8');
  await writeFile(zhPath, 'STATE-0-TRANSLATED-PDF', 'utf8');
  writeLibraryDb(env.appPaths.libraryDatabasePath, {
    storageDir: env.libraryDir,
    translatedPdfDir: env.translatedDir,
    paperId: 'paper-state0',
    pdfFilePath: pdfPath,
    translatedFilePath: zhPath,
  });
  writeNotesDb(env.appPaths.notesDatabasePath, 'note-state0');
  await writeFile(
    env.appPaths.configPath,
    JSON.stringify({ version: 2, revision: 1, settings: { uiLanguage: 'zh-CN' } }, null, 2),
    'utf8',
  );
}

test('S3: restoring a v2 .pqbackup immediately encrypts API secrets on disk (enc:v2:) and appSettings decrypts them intact', async () => {
  const env = await createTempEnv('paperquay-s3-restore-');
  try {
    await seedInitialState(env);
    const packagePath = await createStatePackage(env, {
      packageName: 'with-v2-secrets',
      paperId: 'paper-secrets',
      pdfContent: 'PDF-WITH-SECRETS',
      translatedContent: 'ZH-WITH-SECRETS',
      config: {
        version: 2,
        revision: 7,
        settings: { uiLanguage: 'en', mineruCacheDir: '', remotePdfDownloadDir: '' },
        secrets: {
          translationApiKey: 'sk-restored-translate-key',
          summaryApiKey: 'sk-restored-summary-key',
          embeddingApiKey: 'sk-restored-embedding-key',
          mineruApiToken: 'token-restored-mineru',
        },
        zoteroLocalDataDir: '',
      },
    });

    const staged = await stageBackupImport(env.appPaths, {
      packagePath,
      password: PASSWORD,
      targets: { libraryStorageDir: env.libraryDir, translatedPdfDir: env.translatedDir },
      authorizedTargets: [env.libraryDir, env.translatedDir],
      currentRendererState: { 'paper-reader-settings-v3': '{"uiLanguage":"zh-CN"}' },
    });
    assert.equal(staged.ok, true);

    const applied = await applyPendingBackupRestore(env.appPaths);
    assert.equal(applied.restored, true);

    // Inspect paperquay.config.json directly on disk BEFORE creating appSettingsStore.
    const rawDiskText = await readFile(env.appPaths.configPath, 'utf8');
    assert.equal(rawDiskText.includes('sk-restored-translate-key'), false, 'plaintext translation key must not be on disk');
    assert.equal(rawDiskText.includes('sk-restored-summary-key'), false, 'plaintext summary key must not be on disk');
    assert.equal(rawDiskText.includes('sk-restored-embedding-key'), false, 'plaintext embedding key must not be on disk');
    assert.equal(rawDiskText.includes('token-restored-mineru'), false, 'plaintext mineru token must not be on disk');

    const diskConfig = JSON.parse(rawDiskText);
    assert.equal('secrets' in diskConfig, false, 'restored config must not contain plaintext secrets field');
    assert.equal(typeof diskConfig.secretsEncrypted, 'string');
    assert.equal(diskConfig.secretsEncrypted.startsWith('enc:v2:'), true, 'secretsEncrypted must use enc:v2:');

    const settingsStore = createAppSettingsStore({ appPaths: env.appPaths });
    assert.deepEqual(settingsStore.getSecrets(), {
      translationApiKey: 'sk-restored-translate-key',
      summaryApiKey: 'sk-restored-summary-key',
      embeddingApiKey: 'sk-restored-embedding-key',
      mineruApiToken: 'token-restored-mineru',
    });
  } finally {
    await env.dispose();
  }
});

test('S3: failed restore scrubs plaintext secrets from archived .failed-* directory', async () => {
  const env = await createTempEnv('paperquay-s3-scrub-');
  try {
    await seedInitialState(env);
    const packagePath = await createStatePackage(env, {
      packageName: 'fail-scrub',
      paperId: 'paper-fail',
      pdfContent: 'PDF-FAIL',
      translatedContent: 'ZH-FAIL',
      config: {
        version: 2,
        revision: 2,
        settings: {},
        secrets: { translationApiKey: 'sk-must-not-leak-on-fail' },
      },
    });

    await stageBackupImport(env.appPaths, {
      packagePath,
      password: PASSWORD,
      targets: { libraryStorageDir: env.libraryDir, translatedPdfDir: env.translatedDir },
      authorizedTargets: [env.libraryDir, env.translatedDir],
      currentRendererState: {},
    });

    // Inject failure during libraryStorageDir swap after dataDir swap.
    await assert.rejects(
      applyPendingBackupRestore(env.appPaths, {
        moveDirectory: async (source: string, destination: string) => {
          if (path.resolve(source) === path.resolve(env.libraryDir)) {
            throw Object.assign(new Error('injected library swap failure'), { code: 'EIO' });
          }
          return moveDirectory(source, destination);
        },
      }),
      /injected library swap failure/,
    );

    // Original dataDir restored to State 0.
    assert.deepEqual(readPaperIds(env.appPaths.libraryDatabasePath), ['paper-state0']);
    // Archived .failed-* directory must have no plaintext secrets.
    const siblings = await readdir(env.userDataDir);
    const failedDirName = siblings.find((name) => name.startsWith('PaperQuay.failed-'));
    assert.ok(failedDirName, 'failed dataDir archive should exist');
    const failedConfigPath = path.join(env.userDataDir, failedDirName, '.settings', 'paperquay.config.json');
    if (existsSync(failedConfigPath)) {
      const failedRaw = await readFile(failedConfigPath, 'utf8');
      assert.equal(failedRaw.includes('sk-must-not-leak-on-fail'), false, 'archived failed config must not leak plaintext key');
      assert.equal('secrets' in JSON.parse(failedRaw), false);
    }
  } finally {
    await env.dispose();
  }
});

test('S4: mode=rollback throwing during translatedPdfDir swap rolls back DB and both asset dirs consistently and preserves PaperQuay.pre-import-*', async () => {
  const env = await createTempEnv('paperquay-s4-rollback-fault-');
  try {
    await seedInitialState(env);

    const pkg1 = await createStatePackage(env, {
      packageName: 'state1',
      paperId: 'paper-state1',
      pdfContent: 'STATE-1-LIBRARY-PDF',
      translatedContent: 'STATE-1-TRANSLATED-PDF',
      config: { version: 2, revision: 2, settings: { uiLanguage: 'en' }, secrets: { summaryApiKey: 'sk-state1' } },
    });

    await stageBackupImport(env.appPaths, {
      packagePath: pkg1,
      password: PASSWORD,
      targets: { libraryStorageDir: env.libraryDir, translatedPdfDir: env.translatedDir },
      authorizedTargets: [env.libraryDir, env.translatedDir],
      currentRendererState: { 'paper-reader-settings-v3': '{"uiLanguage":"zh-CN"}' },
    });
    const applied1 = await applyPendingBackupRestore(env.appPaths);
    assert.equal(applied1.restored, true);
    assert.deepEqual(readPaperIds(env.appPaths.libraryDatabasePath), ['paper-state1']);

    const statusBeforeRollback = getBackupStatus(env.appPaths);
    assert.equal(statusBeforeRollback.oldDataDirs.length, 1);
    const preImportDataDir = statusBeforeRollback.oldDataDirs[0];
    const preImportMarker = JSON.parse(await readFile(path.join(preImportDataDir, PRE_IMPORT_MARKER_FILE), 'utf8'));
    assert.ok(preImportMarker.oldLibraryDir);
    assert.ok(preImportMarker.oldTranslatedPdfDir);

    // Fault Case A: throw right when translatedPdfDir is about to move old translated back in
    // (after current translatedPdfDir was already displaced to .rolledback-*).
    await prepareRollback(env.appPaths, { oldDataDir: preImportDataDir, currentRendererState: {} });
    await assert.rejects(
      applyPendingBackupRestore(env.appPaths, {
        moveDirectory: async (source: string, destination: string) => {
          if (path.resolve(source) === path.resolve(preImportMarker.oldTranslatedPdfDir)) {
            throw Object.assign(new Error('injected translated rollback fault'), { code: 'EPERM' });
          }
          return moveDirectory(source, destination);
        },
      }),
      /injected translated rollback fault/,
    );

    // Active DB + Library + Translated must all be consistently back at State 1!
    assert.deepEqual(readPaperIds(env.appPaths.libraryDatabasePath), ['paper-state1']);
    assert.equal(
      await readFile(path.join(env.libraryDir, 'paper-state1-att-pdf-paper-state1.pdf'), 'utf8'),
      'STATE-1-LIBRARY-PDF',
    );
    assert.equal(
      await readFile(path.join(env.translatedDir, 'paper-state1-att-zh-paper-state1.pdf'), 'utf8'),
      'STATE-1-TRANSLATED-PDF',
    );

    // PaperQuay.pre-import-* and its asset backups must be preserved intact (NOT renamed to .failed-*).
    assert.equal(existsSync(preImportDataDir), true, 'PaperQuay.pre-import-* must remain at its original path');
    assert.equal(existsSync(path.join(preImportDataDir, PRE_IMPORT_MARKER_FILE)), true, 'pre-import marker must remain intact');
    assert.equal(existsSync(preImportMarker.oldLibraryDir), true, 'Library.pre-import-* must remain at its original path');
    assert.equal(existsSync(preImportMarker.oldTranslatedPdfDir), true, 'Translated.pre-import-* must remain at its original path');
    assert.deepEqual(readPaperIds(path.join(preImportDataDir, 'paperquay-library.sqlite')), ['paper-state0']);
    assert.equal(await readFile(path.join(preImportMarker.oldLibraryDir, 'state0.pdf'), 'utf8'), 'STATE-0-LIBRARY-PDF');
    assert.equal(await readFile(path.join(preImportMarker.oldTranslatedPdfDir, 'state0-zh.pdf'), 'utf8'), 'STATE-0-TRANSLATED-PDF');

    const rootEntries = await readdir(env.userDataDir);
    assert.equal(
      rootEntries.some((name) => name.includes('.failed-')),
      false,
      'failed rollback must NOT rename PaperQuay.pre-import-* to .failed-*',
    );
    assert.equal(
      rootEntries.some((name) => name.includes('.rolledback-')),
      false,
      'displaced .rolledback-* directories must be restored back cleanly',
    );

    // Retrying rollback without the fault must now succeed cleanly and restore State 0.
    await prepareRollback(env.appPaths, { oldDataDir: preImportDataDir, currentRendererState: {} });
    const retried = await applyPendingBackupRestore(env.appPaths);
    assert.equal(retried.restored, true);
    assert.deepEqual(readPaperIds(env.appPaths.libraryDatabasePath), ['paper-state0']);
    assert.equal(await readFile(path.join(env.libraryDir, 'state0.pdf'), 'utf8'), 'STATE-0-LIBRARY-PDF');
    assert.equal(await readFile(path.join(env.translatedDir, 'state0-zh.pdf'), 'utf8'), 'STATE-0-TRANSLATED-PDF');
  } finally {
    await env.dispose();
  }
});

test('S4: two consecutive imports followed by choosing the earlier pre-import pairs with the earlier import asset directories', async () => {
  const env = await createTempEnv('paperquay-s4-two-imports-');
  try {
    await seedInitialState(env);

    const pkg1 = await createStatePackage(env, {
      packageName: 'import-one',
      paperId: 'paper-state1',
      pdfContent: 'STATE-1-LIBRARY-PDF',
      translatedContent: 'STATE-1-TRANSLATED-PDF',
      config: { version: 2, revision: 2, settings: {}, secrets: { summaryApiKey: 'sk-1' } },
    });
    await stageBackupImport(env.appPaths, {
      packagePath: pkg1,
      password: PASSWORD,
      targets: { libraryStorageDir: env.libraryDir, translatedPdfDir: env.translatedDir },
      authorizedTargets: [env.libraryDir, env.translatedDir],
      currentRendererState: { step: 'state0' },
    });
    await applyPendingBackupRestore(env.appPaths);

    const afterFirstStatus = getBackupStatus(env.appPaths);
    assert.equal(afterFirstStatus.oldDataDirs.length, 1);
    const firstPreImportDataDir = afterFirstStatus.oldDataDirs[0];
    const firstMarker = JSON.parse(await readFile(path.join(firstPreImportDataDir, PRE_IMPORT_MARKER_FILE), 'utf8'));

    // Ensure distinct timestamps even on fast machines.
    await new Promise((resolve) => setTimeout(resolve, 15));

    const pkg2 = await createStatePackage(env, {
      packageName: 'import-two',
      paperId: 'paper-state2',
      pdfContent: 'STATE-2-LIBRARY-PDF',
      translatedContent: 'STATE-2-TRANSLATED-PDF',
      config: { version: 2, revision: 3, settings: {}, secrets: { summaryApiKey: 'sk-2' } },
    });
    await stageBackupImport(env.appPaths, {
      packagePath: pkg2,
      password: PASSWORD,
      targets: { libraryStorageDir: env.libraryDir, translatedPdfDir: env.translatedDir },
      authorizedTargets: [env.libraryDir, env.translatedDir],
      currentRendererState: { step: 'state1' },
    });
    await applyPendingBackupRestore(env.appPaths);

    const afterSecondStatus = getBackupStatus(env.appPaths);
    assert.equal(afterSecondStatus.oldDataDirs.length, 2);
    assert.deepEqual(readPaperIds(env.appPaths.libraryDatabasePath), ['paper-state2']);

    // Latest restore-summary.json belongs to Import 2, NOT Import 1.
    const latestSummary = JSON.parse(
      await readFile(path.join(env.dataDir, '.settings', 'restore-summary.json'), 'utf8'),
    );
    assert.notEqual(path.resolve(latestSummary.oldLibraryDir), path.resolve(firstMarker.oldLibraryDir));
    assert.notEqual(path.resolve(latestSummary.oldTranslatedPdfDir), path.resolve(firstMarker.oldTranslatedPdfDir));

    // Select the EARLIER pre-import (State 0) for rollback.
    await prepareRollback(env.appPaths, { oldDataDir: firstPreImportDataDir, currentRendererState: {} });
    const pendingPath = path.join(env.userDataDir, 'PaperQuay-restore', 'pending.json');
    const pending = JSON.parse(await readFile(pendingPath, 'utf8'));
    assert.equal(path.resolve(pending.rollbackLibraryDir), path.resolve(firstMarker.oldLibraryDir));
    assert.equal(path.resolve(pending.rollbackTranslatedPdfDir), path.resolve(firstMarker.oldTranslatedPdfDir));

    const rolledBack = await applyPendingBackupRestore(env.appPaths);
    assert.equal(rolledBack.restored, true);

    // DB, Library, and Translated must ALL match exact State 0!
    assert.deepEqual(readPaperIds(env.appPaths.libraryDatabasePath), ['paper-state0']);
    assert.equal(await readFile(path.join(env.libraryDir, 'state0.pdf'), 'utf8'), 'STATE-0-LIBRARY-PDF');
    assert.equal(await readFile(path.join(env.translatedDir, 'state0-zh.pdf'), 'utf8'), 'STATE-0-TRANSLATED-PDF');
  } finally {
    await env.dispose();
  }
});

test('S4: moveDirectory retries EPERM/EBUSY up to 5 attempts without non-atomic cp fallback, and handles EXDEV via sibling .tmp-move-*', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'paperquay-s4-move-'));
  try {
    // The Windows default has a longer backoff window for handles released after
    // backend shutdown. Verify that retries beyond the legacy five-attempt window
    // still keep the rename atomic.
    const src0 = path.join(root, 'src-long-retry');
    const dst0 = path.join(root, 'dst-long-retry');
    await mkdir(src0, { recursive: true });
    await writeFile(path.join(src0, 'hello.txt'), 'ok', 'utf8');
    let attempts0 = 0;
    await moveDirectory(src0, dst0, {
      retryDelaysMs: [1, 2, 3, 4, 5, 6],
      sleepFn: async () => {},
      renameSyncFn: (source: string, destination: string) => {
        attempts0 += 1;
        if (attempts0 <= 6) throw Object.assign(new Error('worker handle'), { code: 'EPERM' });
        require('node:fs').renameSync(source, destination);
      },
    });
    assert.equal(attempts0, 7);
    assert.equal(existsSync(src0), false);
    assert.equal(await readFile(path.join(dst0, 'hello.txt'), 'utf8'), 'ok');

    // 1. Transient EPERM/EBUSY recovers on retry without calling cpFn.
    const src1 = path.join(root, 'src-retry');
    const dst1 = path.join(root, 'dst-retry');
    await mkdir(src1, { recursive: true });
    await writeFile(path.join(src1, 'hello.txt'), 'ok', 'utf8');
    let attempts1 = 0;
    let cpCalled1 = 0;
    const sleeps1: number[] = [];
    await moveDirectory(src1, dst1, {
      retryDelaysMs: [10, 20, 30, 40],
      sleepFn: async (ms: number) => {
        sleeps1.push(ms);
      },
      cpFn: async () => {
        cpCalled1 += 1;
      },
      renameSyncFn: (s: string, d: string) => {
        attempts1 += 1;
        if (attempts1 <= 2) {
          throw Object.assign(new Error('transient lock'), { code: attempts1 === 1 ? 'EPERM' : 'EBUSY' });
        }
        require('node:fs').renameSync(s, d);
      },
    });
    assert.equal(attempts1, 3);
    assert.deepEqual(sleeps1, [10, 20]);
    assert.equal(cpCalled1, 0);
    assert.equal(existsSync(src1), false);
    assert.equal(await readFile(path.join(dst1, 'hello.txt'), 'utf8'), 'ok');

    // 2. Persistent EPERM fails after 5 attempts and NEVER falls back to cp + rm.
    const src2 = path.join(root, 'src-eperm');
    const dst2 = path.join(root, 'dst-eperm');
    await mkdir(src2, { recursive: true });
    await writeFile(path.join(src2, 'keep.txt'), 'stay-safe', 'utf8');
    let attempts2 = 0;
    let cpCalled2 = 0;
    let rmCalled2 = 0;
    await assert.rejects(
      moveDirectory(src2, dst2, {
        retryDelaysMs: [1, 2, 3, 4],
        sleepFn: async () => {},
        cpFn: async () => {
          cpCalled2 += 1;
        },
        rmFn: async () => {
          rmCalled2 += 1;
        },
        renameSyncFn: () => {
          attempts2 += 1;
          throw Object.assign(new Error('locked handle'), { code: 'EPERM' });
        },
      }),
      { code: 'EPERM' },
    );
    assert.equal(attempts2, 5, 'must attempt 5 times total before failing');
    assert.equal(cpCalled2, 0, 'must NOT fall back to cp on EPERM');
    assert.equal(rmCalled2, 0, 'must NOT delete source on EPERM');
    assert.equal(await readFile(path.join(src2, 'keep.txt'), 'utf8'), 'stay-safe');
    assert.equal(existsSync(dst2), false);

    // 3. EXDEV copies to sibling .tmp-move-*, verifies, atomically renames to destination, and removes source.
    const src3 = path.join(root, 'volA', 'src-exdev');
    const dst3 = path.join(root, 'volB', 'dst-exdev');
    await mkdir(path.join(src3, 'nested'), { recursive: true });
    await writeFile(path.join(src3, 'nested', 'data.bin'), 'cross-device-payload', 'utf8');
    const renameCalls3: Array<{ s: string; d: string }> = [];
    await moveDirectory(src3, dst3, {
      sleepFn: async () => {},
      renameSyncFn: (s: string, d: string) => {
        renameCalls3.push({ s, d });
        if (path.resolve(s) === path.resolve(src3)) {
          throw Object.assign(new Error('cross-device link not permitted'), { code: 'EXDEV' });
        }
        require('node:fs').renameSync(s, d);
      },
    });
    assert.equal(renameCalls3.length, 2);
    assert.match(path.basename(renameCalls3[1].s), /^\.tmp-move-dst-exdev-/);
    assert.equal(path.dirname(renameCalls3[1].s), path.dirname(dst3));
    assert.equal(existsSync(src3), false, 'source must be removed after atomic sibling rename');
    assert.equal(await readFile(path.join(dst3, 'nested', 'data.bin'), 'utf8'), 'cross-device-payload');
    const volBEntries = await readdir(path.dirname(dst3));
    assert.deepEqual(volBEntries, ['dst-exdev'], 'no leftover .tmp-move-* directory');

    // 4. EXDEV integrity verification failure cleans up .tmp-move-* and leaves source intact.
    const src4 = path.join(root, 'volA', 'src-exdev-bad');
    const dst4 = path.join(root, 'volC', 'dst-exdev-bad');
    await mkdir(src4, { recursive: true });
    await writeFile(path.join(src4, 'important.db'), 'intact', 'utf8');
    await assert.rejects(
      moveDirectory(src4, dst4, {
        sleepFn: async () => {},
        renameSyncFn: () => {
          throw Object.assign(new Error('cross-device'), { code: 'EXDEV' });
        },
        verifyFn: async () => {
          throw Object.assign(new Error('integrity check failed'), { code: 'RESTORE_APPLY_FAILED' });
        },
      }),
      /integrity check failed/,
    );
    assert.equal(await readFile(path.join(src4, 'important.db'), 'utf8'), 'intact');
    assert.equal(existsSync(dst4), false);
    assert.deepEqual(await readdir(path.dirname(dst4)), [], '.tmp-move-* must be cleaned up on verify failure');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('S4: restartAfterRestore awaits shutdownBackend BEFORE releaseSingleInstanceLock, relaunch, and exit(0)', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'paperquay-s4-restart-'));
  try {
    const pkgPath = path.join(root, 'sample.pqbackup');
    const libPath = path.join(root, 'Library');
    writeFileSync(pkgPath, '', 'utf8');
    mkdirSync(libPath, { recursive: true });

    const trace: string[] = [];
    let shutdownOptions: Record<string, unknown> | null = null;
    let relaunchArgs: string[] = [];
    let resolveExit!: () => void;
    const exited = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });

    const commands = createBackupCommands({
      appPaths: { dataDir: path.join(root, 'PaperQuay') },
      restartDelayMs: 5,
      restartHandleReleaseDelayMs: 15,
      shutdownBackend: async (options: Record<string, unknown>) => {
        shutdownOptions = options;
        trace.push('shutdown:start');
        await new Promise((resolve) => setTimeout(resolve, 35));
        trace.push('shutdown:end');
        return { drained: true, ragStoreClosed: true };
      },
      app: {
        getPath: () => root,
        releaseSingleInstanceLock() {
          trace.push('releaseSingleInstanceLock');
        },
        relaunch(options: { args: string[] }) {
          relaunchArgs = options?.args || [];
          trace.push('relaunch');
        },
        exit(code: number) {
          trace.push(`exit:${code}`);
          resolveExit();
        },
      },
      electron: {
        BrowserWindow: { fromWebContents: () => ({ id: 1 }) },
        dialog: {
          showSaveDialog: async () => ({ canceled: true }),
          showOpenDialog: async (_w: unknown, options: { properties: string[] }) => ({
            canceled: false,
            filePaths: [options.properties.includes('openFile') ? pkgPath : libPath],
          }),
        },
        shell: { showItemInFolder: () => undefined },
      },
      backupImport: {
        stageBackupImport: async () => ({ ok: true, restoreId: 'r-graceful', restartRequired: true }),
        prepareRollback: async () => ({ ok: true, restoreId: 'rb-graceful', restartRequired: true }),
        getBackupStatus: () => ({ history: [], oldDataDirs: [], oldDataDirDetails: [] }),
      },
    });

    const event = { sender: { send: () => undefined } };
    await commands.backup_select_package({}, event);
    await commands.backup_select_library_dir({}, event);
    const result = await commands.backup_import_stage(
      { packagePath: pkgPath, password: PASSWORD, targets: { libraryStorageDir: libPath }, currentRendererState: {} },
      event,
    );
    assert.equal(result.restartRequired, true);

    await Promise.race([
      exited,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for restartAfterRestore')), 2000)),
    ]);

    assert.deepEqual(trace, [
      'shutdown:start',
      'shutdown:end',
      'releaseSingleInstanceLock',
      'relaunch',
      'exit:0',
    ]);
    assert.deepEqual(shutdownOptions, { timeoutMs: 5000 });
    assert.equal(
      relaunchArgs.filter((arg) => arg === '--paperquay-restore-resume').length,
      1,
      'relaunch args must contain --paperquay-restore-resume exactly once',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
