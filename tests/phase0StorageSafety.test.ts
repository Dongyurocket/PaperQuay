import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { buildCorruptPdfBuffer, buildEncryptedPdfBuffer, buildSimplePdfBuffer } from './support/pdfFixtures.mjs';

const require = createRequire(import.meta.url);
const {
  applyPendingBackupRestore,
  cleanupOrphanBackupImports,
  hasPendingBackupRestore,
  moveDirectory,
  prepareRollback,
  stageBackupImport,
} = require('../electron/backend/backupImport.cjs');
const { runBackupExport } = require('../electron/backend/backupExport.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { createNoteStore } = require('../electron/backend/noteStore.cjs');
const { createRagStore } = require('../electron/backend/ragStore.cjs');
const { createNoteVault, decodeFrontmatter } = require('../electron/backend/noteVault.cjs');
const {
  MARKER_FILE,
  isDesktopRunMarkerOnlyDir,
  writeDesktopRunMarker,
} = require('../electron/backend/desktopRunMarker.cjs');
const {
  createAttachmentAvailabilityCache,
  isWindowsCloudPlaceholderAttributes,
  probeAttachmentAvailability,
  probeAttachments,
  resolveAttachmentFilters,
} = require('../electron/backend/libraryAttachmentAvailability.cjs');
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');

const PASSWORD = 'phase0-test-password-2027!';

function sortedJson(value: any): any {
  if (Array.isArray(value)) return value.map(sortedJson);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortedJson(value[key])]));
}

function sealPendingForTest(pending: Record<string, any>) {
  const { checksum: _ignored, ...fields } = pending;
  const checksum = crypto.createHash('sha256').update(JSON.stringify(sortedJson(fields))).digest('hex');
  return { ...fields, checksum };
}

function makeAppPaths(userDataDir: string) {
  const dataDir = path.join(userDataDir, 'PaperQuay');
  return {
    userDataDir,
    dataDir,
    configPath: path.join(dataDir, '.settings', 'paperquay.config.json'),
    libraryPath: path.join(dataDir, 'paperquay-library.json'),
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
    notesDatabasePath: path.join(dataDir, 'paperquay-notes.sqlite'),
    ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite'),
    mineruCacheDir: path.join(dataDir, '.mineru-cache'),
    remotePdfDownloadDir: path.join(dataDir, '.downloads', 'pdfs'),
    parseEditsDir: path.join(dataDir, 'parse-edits'),
    screenshotDir: path.join(dataDir, '.screenshots'),
  };
}

function makeMinimalPaper(id: string, title = `Title ${id}`) {
  return {
    id,
    title,
    year: '2026',
    keywords: [],
    importedAt: 1000,
    updatedAt: 1000,
    lastReadAt: null,
    readingProgress: 0,
    isFavorite: false,
    source: 'local',
    sortOrder: 0,
    authors: [],
    tags: [],
    categoryIds: [],
    attachments: [],
  };
}

async function createSeededBackupPackage(root: string, name: string, paperId: string) {
  const srcRoot = path.join(root, `src-${name}`);
  const appPaths = makeAppPaths(srcRoot);
  const libDir = path.join(srcRoot, 'Library');
  await fsp.mkdir(path.join(appPaths.dataDir, '.settings'), { recursive: true });
  await fsp.mkdir(libDir, { recursive: true });
  await fsp.writeFile(
    appPaths.configPath,
    JSON.stringify({ version: 2, revision: 1, settings: { uiLanguage: 'zh-CN' } }),
    'utf8',
  );
  const libStore = createLibraryStore(appPaths);
  const noteStore = createNoteStore(appPaths);
  const ragStore = createRagStore(appPaths, { deferFtsRebuild: true, deferVectorBackfill: true });
  try {
    const library = libStore.load();
    library.settings.storageDir = libDir;
    library.papers.push(makeMinimalPaper(paperId));
    libStore.save(library);
    noteStore.createNote({ title: `Note ${paperId}`, content: `Content ${paperId}` });
    const packagePath = path.join(root, `${name}.pqbackup`);
    await runBackupExport(
      { appPaths, store: libStore, noteStore, ragStore },
      { destinationPath: packagePath, password: PASSWORD, options: { includeDerived: false, includeVault: false } },
    );
    return packagePath;
  } finally {
    libStore.close();
    noteStore.close();
    ragStore.close();
  }
}

function readPaperIds(dbPath: string): string[] {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare('SELECT id FROM papers ORDER BY id').all().map((row: any) => String(row.id));
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// (a) A-P0-0: Startup marker ordering, backgroundColor, and marker-only dataDir
// ---------------------------------------------------------------------------

test('A-P0-0: main.cjs runs applyStartupRestore BEFORE writeDesktopRunMarker and sets Scheme A backgroundColor', async () => {
  const mainSource = fs.readFileSync(path.resolve('electron', 'main.cjs'), 'utf8');
  const events: string[] = [];
  const windows: any[] = [];
  const exitCalls: number[] = [];

  async function runMainScenario({ restoreResult = {} as any, restoreThrows = false } = {}) {
    events.length = 0;
    windows.length = 0;
    exitCalls.length = 0;
    let resolveReady!: () => void;
    const readyPromise = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });

    class FakeBrowserWindow {
      options: any;
      webContents: any;
      constructor(options: any) {
        this.options = options;
        this.webContents = {
          id: 1,
          on() {},
          setWindowOpenHandler() {},
          send() {},
          loadURL: async () => {},
          loadFile: async () => {},
        };
        windows.push(this);
      }
      static getAllWindows() { return windows; }
      static fromWebContents() { return windows[0] ?? null; }
      once() {}
      show() {}
      isDestroyed() { return false; }
      destroy() {}
    }

    const modules: Record<string, any> = {
      electron: {
        app: {
          isPackaged: false,
          requestSingleInstanceLock: () => true,
          whenReady: () => readyPromise,
          on() {},
          getPath: () => path.join(os.tmpdir(), 'pq-main-order-test'),
          setAppUserModelId() {},
          quit() {},
          exit(code: number) { exitCalls.push(code); },
        },
        BrowserWindow: FakeBrowserWindow,
        ipcMain: { handle() {}, on() {} },
        clipboard: { readText: () => '', writeText() {} },
        shell: { openExternal() {} },
        dialog: { showErrorBox() {}, showMessageBox: async () => ({ response: 1 }) },
        session: { defaultSession: {} },
      },
      'node:fs': fs,
      'node:path': path,
      './backend.cjs': {
        createBackend: () => {
          events.push('createBackend');
          return { close() {}, shutdown: async () => ({ drained: true }), pathPolicy: { isPdfPathAllowed: () => false } };
        },
      },
      './backend/libraryStore.cjs': {
        createAppPaths: () => ({
          userDataDir: path.join(os.tmpdir(), 'pq-main-order-test'),
          dataDir: path.join(os.tmpdir(), 'pq-main-order-test', 'PaperQuay'),
          configPath: path.join(os.tmpdir(), 'pq-main-order-test', 'PaperQuay', '.settings', 'paperquay.config.json'),
          mineruCacheDir: path.join(os.tmpdir(), 'pq-main-order-test', 'PaperQuay', '.mineru-cache'),
          remotePdfDownloadDir: path.join(os.tmpdir(), 'pq-main-order-test', 'PaperQuay', '.downloads', 'pdfs'),
        }),
      },
      './ipcAllowlist.cjs': require('../electron/ipcAllowlist.cjs'),
      './ipcSecurity.cjs': require('../electron/ipcSecurity.cjs'),
      './appSecurity.cjs': { installContentSecurityPolicy() {}, installPermissionHandlers() {} },
      './appLifecycle.cjs': {
        createRendererFailureController: () => ({
          handleRenderProcessGone() {},
          handleDidFailLoad() {},
          handleLoadRejection() {},
        }),
        createStartupFailureHandler: () => () => true,
        loadRendererEntry: async () => {},
        showPendingRestoreError: () => true,
      },
      './perfTrace.cjs': { perfMark() {}, perfMeasure() {} },
      './backend/desktopRunMarker.cjs': {
        writeDesktopRunMarker(dir: string) { events.push(`writeDesktopRunMarker:${dir}`); },
        removeDesktopRunMarker() { events.push('removeDesktopRunMarker'); },
      },
      './backend/externalWriteWatch.cjs': { createExternalWriteWatcher: () => ({ close() {} }) },
      './backend/mcpClientConfig.cjs': {
        shouldPrepareMcpRuntime: () => false,
        prepareMcpRuntimeDirectory: () => ({ prepared: false }),
      },
      './backend/backupImport.cjs': {
        applyPendingBackupRestore: async () => {
          events.push('applyPendingBackupRestore');
          if (restoreThrows) {
            throw Object.assign(new Error('restore failed'), { code: 'RESTORE_APPLY_FAILED' });
          }
          return restoreResult;
        },
        repairRestoredBackupPaths: async () => { events.push('repairRestoredBackupPaths'); },
        cleanupOrphanBackupImports: async () => { events.push('cleanupOrphanBackupImports'); },
        getRendererRestorePayload: () => null,
      },
      './backend/backupExport.cjs': { cleanupOrphanBackupStages: async () => {} },
      './localPdfProtocol.cjs': { registerLocalPdfProtocol() {}, registerLocalPdfProtocolScheme() {} },
    };

    const sandbox: any = {
      require(name: string) {
        if (!Object.prototype.hasOwnProperty.call(modules, name)) {
          throw new Error(`Unexpected require: ${name}`);
        }
        return modules[name];
      },
      module: { exports: {} },
      exports: {},
      __dirname: path.resolve('electron'),
      __filename: path.resolve('electron', 'main.cjs'),
      process,
      console,
      setTimeout,
      clearTimeout,
      Buffer,
      URL,
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    new vm.Script(mainSource, { filename: 'electron/main.cjs' }).runInContext(sandbox);

    resolveReady();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  }

  // 1. Normal startup: applyPendingBackupRestore MUST precede writeDesktopRunMarker, and backgroundColor is #f8f9fb.
  await runMainScenario({ restoreResult: { restored: false } });
  const restoreIdx = events.indexOf('applyPendingBackupRestore');
  const markerIdx = events.findIndex((entry) => entry.startsWith('writeDesktopRunMarker:'));
  assert.ok(restoreIdx >= 0, 'applyPendingBackupRestore should be invoked');
  assert.ok(markerIdx > restoreIdx, `writeDesktopRunMarker must run AFTER applyPendingBackupRestore (${JSON.stringify(events)})`);
  assert.equal(windows[0]?.options?.backgroundColor, '#f8f9fb');

  // 2. Failed/corrupted pending.json: writeDesktopRunMarker must NEVER run (so dataDir is not pre-created).
  await runMainScenario({ restoreResult: { error: 'PENDING_CHECKSUM_INVALID' } });
  assert.deepEqual(events.filter((event) => ['cleanupOrphanBackupImports', 'createBackend'].includes(event)), []);
  assert.equal(events.some((entry) => entry.startsWith('writeDesktopRunMarker:')), false);
  assert.deepEqual(exitCalls, [1]);

  await runMainScenario({ restoreThrows: true });
  assert.deepEqual(events.filter((event) => ['cleanupOrphanBackupImports', 'createBackend'].includes(event)), []);
  assert.equal(events.some((entry) => entry.startsWith('writeDesktopRunMarker:')), false);
  assert.deepEqual(exitCalls, [1]);
});

test('A-P0-0: interrupted directory swap recovers when a spurious marker-only dataDir was created before resume', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-a-p0-0-'));
  try {
    const pkgPath = await createSeededBackupPackage(root, 'new-state', 'paper-restored');
    const targetUserData = path.join(root, 'target');
    const appPaths = makeAppPaths(targetUserData);
    const libDir = path.join(targetUserData, 'Library');
    await fsp.mkdir(libDir, { recursive: true });

    // Seed original live dataDir with paper-original.
    const liveStore = createLibraryStore(appPaths);
    const lib = liveStore.load();
    lib.settings.storageDir = libDir;
    lib.papers.push(makeMinimalPaper('paper-original'));
    liveStore.save(lib);
    liveStore.close();

    await stageBackupImport(appPaths, {
      packagePath: pkgPath,
      password: PASSWORD,
      targets: { libraryStorageDir: libDir },
      authorizedTargets: [libDir],
      currentRendererState: {},
    });

    // Simulate crash right after moving dataDir -> oldDataDir, BEFORE moving stagingDataDir -> dataDir,
    // and then a stray process pre-creating dataDir with ONLY `.paperquay-desktop-running.json`.
    const pendingPath = path.join(targetUserData, 'PaperQuay-restore', 'pending.json');
    const pending = JSON.parse(await fsp.readFile(pendingPath, 'utf8'));
    await moveDirectory(appPaths.dataDir, pending.oldDataDir);
    writeDesktopRunMarker(appPaths.dataDir);
    assert.equal(isDesktopRunMarkerOnlyDir(appPaths.dataDir), true);
    assert.equal(fs.existsSync(path.join(appPaths.dataDir, MARKER_FILE)), true);

    pending.step = 'swapping';
    await fsp.writeFile(pendingPath, JSON.stringify(sealPendingForTest(pending), null, 2));

    const resumed = await applyPendingBackupRestore(appPaths);
    assert.equal(resumed.restored, true);
    assert.deepEqual(readPaperIds(appPaths.libraryDatabasePath), ['paper-restored']);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// (b) A-P1-1: Unknown step fail-closed & rollback failure preserving pending.json
// ---------------------------------------------------------------------------

test('A-P1-1: unknown pending step fails closed and preserves pending.json without mutating dataDir', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-a-p1-1-unknown-'));
  try {
    const appPaths = makeAppPaths(path.join(root, 'target'));
    const liveStore = createLibraryStore(appPaths);
    const lib = liveStore.load();
    lib.papers.push(makeMinimalPaper('paper-live'));
    liveStore.save(lib);
    liveStore.close();

    const restoreRoot = path.join(appPaths.userDataDir, 'PaperQuay-restore');
    const pendingPath = path.join(restoreRoot, 'pending.json');
    await fsp.mkdir(restoreRoot, { recursive: true });
    const bogusPending = sealPendingForTest({
      version: 1,
      restoreId: 'unknown-step-test',
      createdAt: new Date().toISOString(),
      mode: 'import',
      step: 'mystery-unrecognized-step',
      stagingDir: path.join(restoreRoot, 'unknown-step-test'),
      stagingDataDir: path.join(restoreRoot, 'unknown-step-test', 'data'),
      oldDataDir: `${appPaths.dataDir}.pre-import-1`,
      targets: { dataDir: appPaths.dataDir },
    });
    await fsp.writeFile(pendingPath, JSON.stringify(bogusPending, null, 2));

    await assert.rejects(
      applyPendingBackupRestore(appPaths),
      (error: any) => error?.code === 'INVALID_RESTORE_STEP',
    );

    assert.equal(fs.existsSync(pendingPath), true, 'pending.json must be preserved on unknown step');
    assert.deepEqual(readPaperIds(appPaths.libraryDatabasePath), ['paper-live']);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('A-P1-1: rollback failure seals step=rollback-failed and preserves pending.json so next launch retries rollback cleanly', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-a-p1-1-rollback-'));
  try {
    const pkgPath = await createSeededBackupPackage(root, 'incoming', 'paper-incoming');
    const targetUserData = path.join(root, 'target');
    const appPaths = makeAppPaths(targetUserData);
    const libDir = path.join(targetUserData, 'Library');
    await fsp.mkdir(libDir, { recursive: true });
    await fsp.writeFile(path.join(libDir, 'orig.pdf'), '%PDF-1.4\n%%EOF', 'utf8');

    const liveStore = createLibraryStore(appPaths);
    const lib = liveStore.load();
    lib.settings.storageDir = libDir;
    lib.papers.push(makeMinimalPaper('paper-original'));
    liveStore.save(lib);
    liveStore.close();

    await stageBackupImport(appPaths, {
      packagePath: pkgPath,
      password: PASSWORD,
      targets: { libraryStorageDir: libDir },
      authorizedTargets: [libDir],
      currentRendererState: {},
    });

    const pendingPath = path.join(targetUserData, 'PaperQuay-restore', 'pending.json');
    const initialPending = JSON.parse(await fsp.readFile(pendingPath, 'utf8'));

    // Launch 1: fail forward swap right when displacing libraryDir (after dataDir already swapped),
    // AND fail rollbackMoveDirectory when trying to restore oldDataDir back to dataDir.
    await assert.rejects(
      applyPendingBackupRestore(appPaths, {
        moveDirectory: async (source: string, destination: string) => {
          if (path.resolve(source) === path.resolve(libDir)) {
            throw Object.assign(new Error('injected forward library fault'), { code: 'EPERM' });
          }
          return moveDirectory(source, destination);
        },
        rollbackMoveDirectory: async (source: string, destination: string) => {
          if (path.resolve(source) === path.resolve(initialPending.oldDataDir)) {
            throw Object.assign(new Error('injected rollback EPERM'), { code: 'EPERM' });
          }
          return moveDirectory(source, destination);
        },
      }),
      /injected forward library fault/,
    );

    // pending.json MUST still exist, be checksum-valid, and record step='rollback-failed'.
    assert.equal(fs.existsSync(pendingPath), true, 'pending.json must be preserved when rollback fails');
    const failedPending = JSON.parse(await fsp.readFile(pendingPath, 'utf8'));
    assert.equal(failedPending.step, 'rollback-failed');
    assert.equal(failedPending.rollbackProgress?.dataDir, false);
    assert.equal(fs.existsSync(initialPending.stagingDir), true, 'stagingDir must remain preserved for retry');

    // Launch 2: retry without the rollback fault -> automatically resumes rollback and restores original data!
    const retryResult = await applyPendingBackupRestore(appPaths);
    assert.equal(retryResult.restored, false);
    assert.equal(retryResult.rolledBack, true);
    assert.equal(fs.existsSync(pendingPath), false, 'pending.json must be cleaned once rollback succeeds');
    assert.equal(fs.existsSync(initialPending.stagingDir), false, 'stagingDir must be cleaned once rollback succeeds');
    assert.deepEqual(readPaperIds(appPaths.libraryDatabasePath), ['paper-original']);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// (c) A-P0-1: 2-tier shallow/deep cache isolation & zero-byte cloud-only probing
// ---------------------------------------------------------------------------

test('A-P0-1: shallow/deep cache isolation, batched Windows attributes, safe string check, and zero-byte cloud-only probing', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-a-p0-1-'));
  try {
    // 1. Pathnames containing O / U (e.g. OneDrive, Users) must NEVER trigger false cloud-only match.
    assert.equal(isWindowsCloudPlaceholderAttributes('A            C:\\Users\\OneDrive\\paper.pdf'), false);
    assert.equal(isWindowsCloudPlaceholderAttributes('A   O        C:\\Users\\OneDrive\\paper.pdf'), true);
    assert.equal(isWindowsCloudPlaceholderAttributes('A O'), true);
    assert.equal(isWindowsCloudPlaceholderAttributes('Archive, Offline'), true);
    assert.equal(isWindowsCloudPlaceholderAttributes('Archive, ReparsePoint, Unpinned'), true);
    assert.equal(isWindowsCloudPlaceholderAttributes('Archive'), false);

    const encryptedPath = path.join(root, 'encrypted.pdf');
    const corruptPath = path.join(root, 'corrupt.pdf');
    const healthyPath = path.join(root, 'healthy.pdf');
    const cloudPath = path.join(root, 'cloud.pdf');
    await fsp.writeFile(encryptedPath, Buffer.from(buildEncryptedPdfBuffer(), 'latin1'));
    await fsp.writeFile(corruptPath, buildCorruptPdfBuffer());
    await fsp.writeFile(healthyPath, await buildSimplePdfBuffer());
    await fsp.writeFile(cloudPath, await buildSimplePdfBuffer());

    // 2. Shallow result NEVER satisfies deep query; deep result DOES satisfy shallow query.
    let openCount = 0;
    const countingOpen: typeof fsp.open = async (...args) => {
      openCount += 1;
      return fsp.open(...args);
    };
    const cache = createAttachmentAvailabilityCache({
      ttlMs: 10_000,
      negativeTtlMs: 10_000,
      open: countingOpen,
      readWindowsAttributesBatch: async (paths: string[]) => new Map(paths.map((p) => [p, 0x20])),
    });

    assert.equal(await cache.readState(encryptedPath, { depth: 'shallow' }), 'available');
    assert.equal(openCount, 0, 'shallow probe must not open PDF bytes');

    // Deep probe MUST NOT reuse shallow cache entry.
    assert.equal(await cache.readState(encryptedPath, { depth: 'deep' }), 'encrypted');
    assert.equal(openCount, 1, 'deep probe must run PDF inspection even after shallow cache hit');

    // Subsequent shallow probe IS satisfied by the deep cache entry without extra I/O.
    assert.equal(await cache.readState(encryptedPath, { depth: 'shallow' }), 'encrypted');
    assert.equal(openCount, 1, 'deep cache entry must satisfy subsequent shallow query');

    // 3. In-flight isolation: deep request must NOT reuse an in-flight shallow request.
    let releaseShallowStat!: () => void;
    let statCalls = 0;
    const inflightCache = createAttachmentAvailabilityCache({
      ttlMs: 10_000,
      stat: async (target: string) => {
        statCalls += 1;
        if (statCalls === 1) {
          await new Promise<void>((resolve) => { releaseShallowStat = resolve; });
        }
        return fsp.stat(target);
      },
      readWindowsAttributes: async () => 0x20,
    });
    const shallowInflight = inflightCache.readState(corruptPath, { depth: 'shallow' });
    const deepConcurrent = inflightCache.readState(corruptPath, { depth: 'deep' });
    assert.equal(await deepConcurrent, 'corrupt', 'concurrent deep probe must not be downgraded by in-flight shallow probe');
    releaseShallowStat();
    assert.equal(await shallowInflight, 'available');
    // Slower shallow completion must NOT overwrite the fresher deep entry!
    assert.equal(inflightCache.peekState(corruptPath, { depth: 'deep' }), 'corrupt');

    // 4. Batched Windows attribute provider: 1 batch call for multiple paths + zero-byte read on cloud-only.
    let batchCalls = 0;
    let cloudOpenCalls = 0;
    const batchedCache = createAttachmentAvailabilityCache({
      ttlMs: 10_000,
      open: async (filePath: any, flags: any) => {
        if (path.resolve(String(filePath)) === path.resolve(cloudPath)) {
          cloudOpenCalls += 1;
          throw new Error('cloud-only file must never be opened');
        }
        return fsp.open(filePath, flags);
      },
      readWindowsAttributesBatch: async (paths: string[]) => {
        batchCalls += 1;
        return new Map(paths.map((p) => [p, path.resolve(p) === path.resolve(cloudPath) ? 0x00400400 : 0x20]));
      },
    });
    const filtered = await resolveAttachmentFilters(
      { hasPdf: true },
      {
        settings: { storageDir: root },
        papers: [
          { id: 'p1', attachments: [{ id: 'a1', kind: 'pdf', storedPath: healthyPath, missing: false }] },
          { id: 'p2', attachments: [{ id: 'a2', kind: 'pdf', storedPath: encryptedPath, missing: false }] },
          { id: 'p3', attachments: [{ id: 'a3', kind: 'pdf', storedPath: cloudPath, missing: false }] },
        ],
      },
      { cache: batchedCache },
    );
    assert.equal(batchCalls, 1, 'bulk probe must batch unique paths into a single attribute query');
    assert.equal(cloudOpenCalls, 0, 'cloud-only stub must experience zero byte reads');
    const applied = filtered.applyToPapers([
      { id: 'p1', attachments: [{ id: 'a1', kind: 'pdf', storedPath: healthyPath, missing: false }] },
      { id: 'p2', attachments: [{ id: 'a2', kind: 'pdf', storedPath: encryptedPath, missing: false }] },
      { id: 'p3', attachments: [{ id: 'a3', kind: 'pdf', storedPath: cloudPath, missing: false }] },
    ]);
    assert.equal(applied[0].attachments[0].availability, 'available');
    assert.equal(applied[1].attachments[0].availability, 'encrypted');
    assert.equal(applied[2].attachments[0].availability, 'cloud-only');

    // 5. Graceful degradation on Windows attribute provider timeout/error without hydrating stubs.
    let timeoutOpenCalls = 0;
    const timeoutCache = createAttachmentAvailabilityCache({
      ttlMs: 0,
      open: async () => {
        timeoutOpenCalls += 1;
        throw new Error('must not open/hydrate when attribute check timed out');
      },
      readWindowsAttributesBatch: async () => {
        throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
      },
    });
    const probed = await probeAttachments(
      [{ id: 'a-cloud', kind: 'pdf', storedPath: cloudPath, missing: false }],
      root,
      { cache: timeoutCache },
    );
    assert.equal(probed[0].availability, 'checking');
    assert.equal(probed[0].missing, false);
    assert.equal(timeoutOpenCalls, 0, 'timeout degradation must never open or hydrate file');
    assert.equal(
      await probeAttachmentAvailability(cloudPath, {
        readWindowsAttributes: async () => { throw new Error('boom'); },
        open: async () => { timeoutOpenCalls += 1; throw new Error('no hydrate'); },
      }),
      'checking',
    );
    assert.equal(timeoutOpenCalls, 0);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// (d) A-P1-2: Vault Stage 2 concurrent edit divergence & cancel zero-write
// ---------------------------------------------------------------------------

test('A-P1-2: Vault Stage 2 preserves external Obsidian edits on overwrite & rename via conflict copy without violating cancel zero-write', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-a-p1-2-vault-'));
  const vaultDir = path.join(dir, 'vault');
  const noteStore = createNoteStore({
    dataDir: dir,
    notesDatabasePath: path.join(dir, 'paperquay-notes.sqlite'),
  });
  const library = { settings: { notesVaultDir: vaultDir }, papers: [] as any[] };
  const store = {
    load: () => library,
    saveSettings: async (settings: any) => { library.settings = { ...settings }; },
  };
  try {
    // --- Subtest 1: Stage 2 overwrite divergence ---
    const note1 = noteStore.createNote({ title: '并发覆写', content: '初始正文' });
    const vault1 = createNoteVault({ noteStore, store } as any);
    await vault1.syncNow();
    const file1 = path.join(vaultDir, '并发覆写.md');
    const baselineContent1 = await fsp.readFile(file1, 'utf8');

    // Update note in DB so Stage 2 wants to write new DB content to file1.
    noteStore.updateNote({
      id: note1.id,
      patch: { content: '数据库新正文', contentText: '数据库新正文' },
    });

    // Inject an external Obsidian edit AFTER Stage 1 reads listAllNotes (right at Stage 2 entry!).
    let listAllCalls1 = 0;
    const hookedNoteStore1 = Object.create(noteStore);
    hookedNoteStore1.listAllNotes = (...args: any[]) => {
      listAllCalls1 += 1;
      if (listAllCalls1 === 2) {
        // Stage 2 just started: simulate Obsidian writing an external edit after Stage 1 finished.
        fs.writeFileSync(file1, baselineContent1.replace('初始正文', 'Obsidian 竞态编辑-保留'), 'utf8');
      }
      return noteStore.listAllNotes(...args);
    };
    const vaultHooked1 = createNoteVault({ noteStore: hookedNoteStore1, store } as any);
    const stats1 = await vaultHooked1.syncNow();

    assert.equal(stats1.conflicts, 1, 'Stage 2 divergence must record a conflict');
    const conflictFiles1 = (await fsp.readdir(vaultDir)).filter((name) => name.startsWith('并发覆写--conflict-'));
    assert.equal(conflictFiles1.length, 1, 'Stage 2 divergence must write a conflict copy');
    const conflictParsed1 = decodeFrontmatter(await fsp.readFile(path.join(vaultDir, conflictFiles1[0]), 'utf8'));
    assert.equal(conflictParsed1.fields.id, undefined);
    assert.equal(conflictParsed1.fields.conflictOf, note1.id);
    assert.equal(conflictParsed1.fields.conflictReason, 'STAGE2_CONCURRENT_EDIT');
    assert.match(conflictParsed1.body, /Obsidian 竞态编辑-保留/);
    assert.match(await fsp.readFile(file1, 'utf8'), /数据库新正文/);

    // --- Subtest 2: Stage 2 rename deletion divergence ---
    const note2 = noteStore.createNote({ title: '旧标题', content: '原始段落' });
    await vault1.syncNow();
    const oldFile2 = path.join(vaultDir, '旧标题.md');
    const baselineContent2 = await fsp.readFile(oldFile2, 'utf8');

    noteStore.updateNote({
      id: note2.id,
      patch: { title: '新标题', content: '改名后正文', contentText: '改名后正文' },
    });

    let listAllCalls2 = 0;
    const hookedNoteStore2 = Object.create(noteStore);
    hookedNoteStore2.listAllNotes = (...args: any[]) => {
      listAllCalls2 += 1;
      if (listAllCalls2 === 2) {
        fs.writeFileSync(oldFile2, baselineContent2.replace('原始段落', 'Obsidian 改名前抢写内容'), 'utf8');
      }
      return noteStore.listAllNotes(...args);
    };
    const vaultHooked2 = createNoteVault({ noteStore: hookedNoteStore2, store } as any);
    const stats2 = await vaultHooked2.syncNow();

    assert.equal(stats2.conflicts, 1, 'Stage 2 rename divergence must record a conflict');
    const renameConflictFiles = (await fsp.readdir(vaultDir)).filter((name) => name.startsWith('旧标题--conflict-'));
    assert.equal(renameConflictFiles.length, 1, 'Stage 2 rename divergence must preserve old file edits in a conflict copy');
    const renameConflictParsed = decodeFrontmatter(
      await fsp.readFile(path.join(vaultDir, renameConflictFiles[0]), 'utf8'),
    );
    assert.equal(renameConflictParsed.fields.id, undefined);
    assert.equal(renameConflictParsed.fields.conflictOf, note2.id);
    assert.equal(renameConflictParsed.fields.conflictReason, 'STAGE2_RENAME_CONCURRENT_EDIT');
    assert.match(renameConflictParsed.body, /Obsidian 改名前抢写内容/);
    assert.equal(fs.existsSync(path.join(vaultDir, '新标题.md')), true);

    // --- Subtest 3: Cancel signal produces zero disk/manifest writes ---
    const cancelVaultDir = path.join(dir, 'cancel-vault');
    library.settings = { notesVaultDir: cancelVaultDir };
    const controller = new AbortController();
    controller.abort();
    const cancelled = await vault1.syncNow({ background: true, signal: controller.signal });
    assert.equal(cancelled.cancelled, true);
    assert.equal(fs.existsSync(cancelVaultDir), false);
    assert.equal(fs.existsSync(path.join(cancelVaultDir, '.paperquay-vault.json')), false);
  } finally {
    noteStore.close();
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// (e) A-P1-3: Safe replaceWithSnapshot across library, notes, and RAG stores
// ---------------------------------------------------------------------------

test('A-P1-3: replaceWithSnapshot validates candidate, retries transient EBUSY, and preserves live DB on rename failure across all 3 stores', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'paperquay-a-p1-3-snapshot-'));
  try {
    const corruptSnapshot = path.join(root, 'corrupt.sqlite');
    await fsp.writeFile(corruptSnapshot, 'not a valid sqlite database', 'utf8');

    // 1. LibraryDatabaseStore
    const libPaths = makeAppPaths(path.join(root, 'lib-live'));
    const libStore = createLibraryStore(libPaths);
    const libCandidatePaths = makeAppPaths(path.join(root, 'lib-cand'));
    const libCandStore = createLibraryStore(libCandidatePaths);
    try {
      const liveLib = libStore.load();
      liveLib.papers.push(makeMinimalPaper('live-paper'));
      libStore.save(liveLib);

      const candLib = libCandStore.load();
      candLib.papers.push(makeMinimalPaper('cand-paper'));
      libCandStore.save(candLib);
      const validLibSnap = path.join(root, 'valid-lib.sqlite');
      libCandStore.snapshotTo(validLibSnap);

      // Corrupt candidate rejected BEFORE closing live DB
      await assert.rejects(libStore.replaceWithSnapshot(corruptSnapshot));
      assert.deepEqual(libStore.load().papers.map((p: any) => p.id), ['live-paper']);

      // Persistent rename failure installing candidate MUST restore live DB (never blank DB!)
      await assert.rejects(
        libStore.replaceWithSnapshot(validLibSnap, {
          retryDelaysMs: [1, 1],
          sleepFn: async () => {},
          renameFn: async (src: string, dst: string) => {
            if (path.resolve(dst) === path.resolve(libPaths.libraryDatabasePath)) {
              throw Object.assign(new Error('injected install EPERM'), { code: 'EPERM' });
            }
            return fsp.rename(src, dst);
          },
        }),
        /injected install EPERM/,
      );
      assert.deepEqual(libStore.load().papers.map((p: any) => p.id), ['live-paper']);

      // Transient EBUSY recovers via retry and installs candidate cleanly
      let libBusyAttempts = 0;
      await libStore.replaceWithSnapshot(validLibSnap, {
        retryDelaysMs: [1, 1, 1],
        sleepFn: async () => {},
        renameFn: async (src: string, dst: string) => {
          if (path.resolve(dst) === path.resolve(libPaths.libraryDatabasePath) && libBusyAttempts < 2) {
            libBusyAttempts += 1;
            throw Object.assign(new Error('transient EBUSY'), { code: 'EBUSY' });
          }
          return fsp.rename(src, dst);
        },
      });
      assert.equal(libBusyAttempts, 2);
      assert.deepEqual(libStore.load().papers.map((p: any) => p.id), ['cand-paper']);
    } finally {
      libStore.close();
      libCandStore.close();
    }

    // 2. NoteStore
    const notePaths = makeAppPaths(path.join(root, 'note-live'));
    const noteStore = createNoteStore(notePaths);
    const noteCandPaths = makeAppPaths(path.join(root, 'note-cand'));
    const noteCandStore = createNoteStore(noteCandPaths);
    try {
      noteStore.createNote({ title: 'Live Note', content: 'live-body' });
      noteCandStore.createNote({ title: 'Candidate Note', content: 'cand-body' });
      const validNoteSnap = path.join(root, 'valid-notes.sqlite');
      noteCandStore.snapshotTo(validNoteSnap);

      await assert.rejects(noteStore.replaceWithSnapshot(corruptSnapshot));
      assert.deepEqual(noteStore.listAllNotes({ includeDeleted: false }).map((n: any) => n.title), ['Live Note']);

      await assert.rejects(
        noteStore.replaceWithSnapshot(validNoteSnap, {
          retryDelaysMs: [1, 1],
          sleepFn: async () => {},
          renameFn: async (src: string, dst: string) => {
            if (path.resolve(dst) === path.resolve(notePaths.notesDatabasePath)) {
              throw Object.assign(new Error('injected note install EPERM'), { code: 'EPERM' });
            }
            return fsp.rename(src, dst);
          },
        }),
        /injected note install EPERM/,
      );
      assert.deepEqual(noteStore.listAllNotes({ includeDeleted: false }).map((n: any) => n.title), ['Live Note']);

      let noteBusyAttempts = 0;
      await noteStore.replaceWithSnapshot(validNoteSnap, {
        retryDelaysMs: [1, 1, 1],
        sleepFn: async () => {},
        renameFn: async (src: string, dst: string) => {
          if (path.resolve(dst) === path.resolve(notePaths.notesDatabasePath) && noteBusyAttempts < 2) {
            noteBusyAttempts += 1;
            throw Object.assign(new Error('transient note EBUSY'), { code: 'EBUSY' });
          }
          return fsp.rename(src, dst);
        },
      });
      assert.equal(noteBusyAttempts, 2);
      assert.deepEqual(noteStore.listAllNotes({ includeDeleted: false }).map((n: any) => n.title), ['Candidate Note']);
    } finally {
      noteStore.close();
      noteCandStore.close();
    }

    // 3. RagStore
    const ragPaths = makeAppPaths(path.join(root, 'rag-live'));
    const ragStore = createRagStore(ragPaths, { deferFtsRebuild: true, deferVectorBackfill: true });
    const ragCandPaths = makeAppPaths(path.join(root, 'rag-cand'));
    const ragCandStore = createRagStore(ragCandPaths, { deferFtsRebuild: true, deferVectorBackfill: true });
    try {
      ragStore.indexDocument({
        documentKey: 'live-doc',
        title: 'Live Doc',
        sourceType: 'pdf-text',
        sourceSignature: 'sig-live',
        embeddingModelKey: 'test-model',
        totalChunkCount: 1,
        chunks: [{
          chunkId: 'live-c1',
          chunkIndex: 0,
          text: 'live rag content',
          pageIndex: 0,
          embedding: [1, 0, 0],
        }],
      });
      ragCandStore.indexDocument({
        documentKey: 'cand-doc',
        title: 'Candidate Doc',
        sourceType: 'pdf-text',
        sourceSignature: 'sig-cand',
        embeddingModelKey: 'test-model',
        totalChunkCount: 1,
        chunks: [{
          chunkId: 'cand-c1',
          chunkIndex: 0,
          text: 'candidate rag content',
          pageIndex: 0,
          embedding: [0, 1, 0],
        }],
      });
      const validRagSnap = path.join(root, 'valid-rag.sqlite');
      ragCandStore.snapshotTo(validRagSnap);

      await assert.rejects(ragStore.replaceWithSnapshot(corruptSnapshot));
      assert.equal(ragStore.getDocumentIndexStatus({ documentKey: 'live-doc', sourceType: 'pdf-text' })?.status, 'ready');

      await assert.rejects(
        ragStore.replaceWithSnapshot(validRagSnap, {
          retryDelaysMs: [1, 1],
          sleepFn: async () => {},
          renameFn: async (src: string, dst: string) => {
            if (path.resolve(dst) === path.resolve(ragPaths.ragDatabasePath)) {
              throw Object.assign(new Error('injected rag install EPERM'), { code: 'EPERM' });
            }
            return fsp.rename(src, dst);
          },
        }),
        /injected rag install EPERM/,
      );
      assert.equal(
        ragStore.getDocumentIndexStatus({ documentKey: 'live-doc', sourceType: 'pdf-text' })?.status,
        'ready',
        'live RAG DB must be restored intact',
      );
      assert.equal(ragStore.getDocumentIndexStatus({ documentKey: 'cand-doc', sourceType: 'pdf-text' }), null);

      let ragBusyAttempts = 0;
      await ragStore.replaceWithSnapshot(validRagSnap, {
        retryDelaysMs: [1, 1, 1],
        sleepFn: async () => {},
        renameFn: async (src: string, dst: string) => {
          if (path.resolve(dst) === path.resolve(ragPaths.ragDatabasePath) && ragBusyAttempts < 2) {
            ragBusyAttempts += 1;
            throw Object.assign(new Error('transient rag EBUSY'), { code: 'EBUSY' });
          }
          return fsp.rename(src, dst);
        },
      });
      assert.equal(ragBusyAttempts, 2);
      assert.equal(ragStore.getDocumentIndexStatus({ documentKey: 'cand-doc', sourceType: 'pdf-text' })?.status, 'ready');
    } finally {
      ragStore.close();
      ragCandStore.close();
    }
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});


// Wave R1-A regressions. All new fixtures stay under the repository scratch root.
async function makeR1Scratch(prefix: string) {
  const scratch = path.resolve('.tmp-work');
  await fsp.mkdir(scratch, { recursive: true });
  return fsp.mkdtemp(path.join(scratch, 'r1-a-' + prefix + '-'));
}

async function prepareR1RollbackFixture(root: string) {
  const packagePath = await createSeededBackupPackage(root, 'r1-incoming', 'incoming');
  const appPaths = makeAppPaths(path.join(root, 'target'));
  await fsp.mkdir(path.dirname(appPaths.configPath), { recursive: true });
  const originalConfig = JSON.stringify({ version: 2, secrets: { token: 'original-secret' } });
  await fsp.writeFile(appPaths.configPath, originalConfig);
  const libraryStorageDir = path.join(root, 'library');
  await fsp.mkdir(libraryStorageDir, { recursive: true });
  await stageBackupImport(appPaths, {
    packagePath, password: PASSWORD, targets: { libraryStorageDir },
    authorizedTargets: [libraryStorageDir], currentRendererState: {},
  });
  const pendingPath = path.join(appPaths.userDataDir, 'PaperQuay-restore', 'pending.json');
  const pending = JSON.parse(await fsp.readFile(pendingPath, 'utf8'));
  return { appPaths, pendingPath, pending, originalConfig };
}

test('R1 P0-01: second interruption after original-directory move preserves original secrets on restart', async () => {
  const root = await makeR1Scratch('second-crash');
  try {
    const { appPaths, pendingPath, pending, originalConfig } = await prepareR1RollbackFixture(root);
    await moveDirectory(appPaths.dataDir, pending.oldDataDir);
    await moveDirectory(pending.stagingDataDir, appPaths.dataDir);
    pending.step = 'rolling-back';
    pending.completedSwaps = { dataDir: true, libraryStorageDir: false, translatedPdfDir: false };
    await fsp.writeFile(pendingPath, JSON.stringify(sealPendingForTest(pending)));
    let interrupted = false;
    await assert.rejects(applyPendingBackupRestore(appPaths, {
      rollbackMoveDirectory: async (src: string, dst: string) => {
        await moveDirectory(src, dst);
        if (src === pending.oldDataDir) {
          interrupted = true;
          throw Object.assign(new Error('interrupted before rollback progress persistence'), { code: 'ROLLBACK_FAILED' });
        }
      },
    }), /interrupted before rollback progress/);
    assert.equal(interrupted, true);
    assert.equal(JSON.parse(await fsp.readFile(pendingPath, 'utf8')).rollbackProgress.dataDir, false);
    const failedDirsBefore = (await fsp.readdir(appPaths.userDataDir)).filter((name) => name.includes('.failed-'));
    const result = await applyPendingBackupRestore(appPaths);
    assert.equal(result.rolledBack, true);
    assert.equal(await fsp.readFile(appPaths.configPath, 'utf8'), originalConfig);
    assert.equal(fs.existsSync(pendingPath), false);
    assert.deepEqual((await fsp.readdir(appPaths.userDataDir)).filter((name) => name.includes('.failed-')), failedDirsBefore);
  } finally { await fsp.rm(root, { recursive: true, force: true }); }
});

for (const retainStaging of [false, true]) {
  test('R1 P0-02: unknown live identity fails closed with unpersisted swap, staging=' + retainStaging, async () => {
    const root = await makeR1Scratch('unknown-live');
    try {
      const { appPaths, pendingPath, pending, originalConfig } = await prepareR1RollbackFixture(root);
      await moveDirectory(appPaths.dataDir, pending.oldDataDir);
      await fsp.mkdir(path.dirname(appPaths.configPath), { recursive: true });
      const unknownConfig = JSON.stringify({ secrets: { token: 'unknown-live-secret' } });
      await fsp.writeFile(appPaths.configPath, unknownConfig);
      await fsp.writeFile(path.join(appPaths.dataDir, '.settings', '.paperquay-restore-stage.json'), JSON.stringify({ restoreId: 'different-import' }));
      if (!retainStaging) await fsp.rm(pending.stagingDataDir, { recursive: true, force: true });
      pending.step = 'swapping';
      pending.completedSwaps = { dataDir: false, libraryStorageDir: false, translatedPdfDir: false };
      await fsp.writeFile(pendingPath, JSON.stringify(sealPendingForTest(pending)));
      // The first launch reports the original apply error. Startup retries report ROLLBACK_FAILED.
      await assert.rejects(applyPendingBackupRestore(appPaths));
      const failed = JSON.parse(await fsp.readFile(pendingPath, 'utf8'));
      assert.equal(failed.step, 'rollback-failed');
      assert.equal(failed.lastRollbackError.code, 'ROLLBACK_FAILED');
      await assert.rejects(applyPendingBackupRestore(appPaths), { code: 'ROLLBACK_FAILED' });
      assert.equal(await fsp.readFile(appPaths.configPath, 'utf8'), unknownConfig);
      assert.equal(await fsp.readFile(path.join(pending.oldDataDir, '.settings', 'paperquay.config.json'), 'utf8'), originalConfig);
      assert.equal(fs.existsSync(pendingPath), true);
      assert.equal((await fsp.readdir(appPaths.userDataDir)).some((name) => name.includes('.failed-')), false);
    } finally { await fsp.rm(root, { recursive: true, force: true }); }
  });
}

function loadR1StoreWithOpenFault(kind: string, failOpen: () => boolean) {
  const nodeSqlite = require('../electron/backend/nodeSqlite.cjs');
  const wrappedSqlite = {
    ...nodeSqlite,
    DatabaseSync: function (...args: any[]) {
      if (failOpen()) throw new Error('injected candidate reopen failure');
      return Reflect.construct(nodeSqlite.DatabaseSync, args);
    },
  };
  const localModules = new Set([
    path.resolve('electron/backend/libraryStore.cjs'),
    path.resolve('electron/backend/libraryDatabaseStore.cjs'),
    path.resolve('electron/backend/noteStore.cjs'),
    path.resolve('electron/backend/ragStore.cjs'),
    path.resolve('electron/backend/rag/schema.cjs'),
  ]);
  const load = (filename: string): any => {
    const moduleRequire = createRequire(filename);
    const loaded = { exports: {} as any };
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
      require: (id: string) => {
        const resolved = moduleRequire.resolve(id);
        if (resolved === path.resolve('electron/backend/nodeSqlite.cjs')) return wrappedSqlite;
        return localModules.has(resolved) ? load(resolved) : moduleRequire(id);
      },
      module: loaded, exports: loaded.exports, process, Buffer, console,
      setImmediate, clearImmediate, setTimeout, clearTimeout, URL, TextDecoder,
      __dirname: path.dirname(filename), __filename: filename,
    }, { filename });
    return loaded.exports;
  };
  return load(path.resolve('electron/backend/' + (kind === 'library' ? 'libraryStore' : kind === 'notes' ? 'noteStore' : 'ragStore') + '.cjs'));
}

for (const kind of ['library', 'notes', 'rag']) {
  for (const removal of ['throws', 'noop', 'succeeds']) {
    test('R1 P1-02: ' + kind + ' rollback with candidate removal=' + removal, async () => {
      const root = await makeR1Scratch('candidate-removal');
      const appPaths = makeAppPaths(root);
      let installed = false;
      let reopenAttempts = 0;
      const constructors = loadR1StoreWithOpenFault(kind, () => {
        if (!installed) return false;
        reopenAttempts += 1;
        return removal === 'succeeds' ? reopenAttempts === 1 : true;
      });
      const store = kind === 'library' ? constructors.createLibraryStore(appPaths)
        : kind === 'notes' ? constructors.createNoteStore(appPaths)
          : constructors.createRagStore(appPaths, { deferFtsRebuild: true, deferVectorBackfill: true });
      try {
        if (kind === 'library') store.load();
        if (kind === 'notes') store.createNote({ title: 'Original', content: 'Keep original' });
        const dbPath = kind === 'library' ? appPaths.libraryDatabasePath
          : kind === 'notes' ? appPaths.notesDatabasePath : appPaths.ragDatabasePath;
        const snapshotPath = path.join(root, 'candidate.sqlite');
        store.snapshotTo(snapshotPath);
        let removeAttempts = 0;
        await assert.rejects(store.replaceWithSnapshot(snapshotPath, {
          retryDelaysMs: [0, 0],
          sleepFn: async () => {},
          renameFn: async (source: string, destination: string) => {
            await fsp.rename(source, destination);
            if (source.includes('.restore-') && destination === dbPath) {
              installed = true;
              // The module-scoped DatabaseSync fault triggers on the next store reopen.
            }
          },
          rmFn: async (filename: string, options: any) => {
            if (installed && filename === dbPath) {
              removeAttempts += 1;
              if (removal === 'throws') throw Object.assign(new Error('candidate removal denied'), { code: 'EACCES' });
              if (removal === 'noop') return;
            }
            return fsp.rm(filename, options);
          },
        }), (error: any) => {
          if (removal === 'succeeds') {
            assert.match(error.message, /injected candidate reopen failure/);
            assert.equal(error.code, undefined);
            return true;
          }
          assert.equal(error.code, 'SNAPSHOT_ROLLBACK_FAILED');
          assert.equal(error.liveRestored, false);
          assert.equal(error.candidateCleared, false);
          assert.match(error.message, removal === 'throws' ? /candidate removal denied/ : /Failed to remove candidate file/);
          assert.match(error.cause.message, /injected candidate reopen failure/);
          for (const originalPath of [error.backupPath, error.displacedPath]) {
            assert.equal(fs.existsSync(originalPath), true);
            const probe = new DatabaseSync(originalPath, { readOnly: true });
            try { assert.equal(probe.prepare('PRAGMA quick_check').get().quick_check, 'ok'); }
            finally { probe.close(); }
          }
          return true;
        });
        assert.equal(removeAttempts, removal === 'throws' ? 3 : 1);
        assert.equal(reopenAttempts, removal === 'succeeds' ? 2 : 1);
        assert.equal(fs.existsSync(dbPath), true);
        if (removal === 'succeeds') {
          assert.equal((await fsp.readdir(path.dirname(dbPath))).some((name) => /pre-replace|displaced/.test(name)), false);
          store.snapshotTo(path.join(root, 'recovered.sqlite'));
        }
      } finally {
        store.close();
        await fsp.rm(root, { recursive: true, force: true });
      }
    });
  }
}

function loadVaultWithReadHook(hook: (filename: string, read: () => any) => any) {
  const filename = path.resolve('electron/backend/noteVault.cjs');
  const moduleRequire = createRequire(filename);
  const wrappedFs = Object.create(fs);
  wrappedFs.readFileSync = (target: any, ...args: any[]) =>
    hook(String(target), () => (fs.readFileSync as any)(target, ...args));
  const promises = Object.create(fs.promises);
  promises.readFile = async (target: any, ...args: any[]) =>
    hook(String(target), () => (fsp.readFile as any)(target, ...args));
  Object.defineProperty(wrappedFs, 'promises', { value: promises });
  const loaded = { exports: {} as any };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    require: (id: string) => id === 'fs' ? wrappedFs : moduleRequire(id),
    module: loaded, exports: loaded.exports, process, Buffer, console, setImmediate, setTimeout, clearTimeout,
  }, { filename });
  return loaded.exports.createNoteVault;
}

for (const errorCode of ['EBUSY', 'EACCES']) {
  for (const readLocation of ['target', 'suffix', 'previous', 'final']) {
    test('R1 P1-01: ' + errorCode + ' reading ' + readLocation + ' never overwrites or deletes unreadable file', async () => {
      const root = await makeR1Scratch('vault-read');
      const vaultDir = path.join(root, 'vault');
      const noteStore = createNoteStore(makeAppPaths(root));
      const library = { settings: { notesVaultDir: vaultDir }, papers: [] };
      const store = { load: () => library };
      try {
        const note = noteStore.createNote({ title: 'Original', content: 'baseline body' });
        await createNoteVault({ noteStore, store }).syncNow();
        const originalPath = path.join(vaultDir, 'Original.md');
        let targetPath = originalPath;
        const baseline = await fsp.readFile(originalPath, 'utf8');
        if (readLocation === 'previous') {
          noteStore.updateNote({ id: note.id, patch: { title: 'Renamed', content: 'new DB body' } });
        } else {
          noteStore.updateNote({ id: note.id, patch: { content: 'new DB body' } });
        }
        if (readLocation === 'suffix') {
          const manifestPath = path.join(vaultDir, '.paperquay-vault.json');
          const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
          manifest.files[note.id] = 'Previous.md';
          await fsp.writeFile(manifestPath, JSON.stringify(manifest));
          await fsp.writeFile(originalPath, 'unrelated file');
          targetPath = path.join(vaultDir, 'Original--' + note.id.slice(-6) + '.md');
          await fsp.writeFile(targetPath, baseline);
        }
        let stage = 0;
        let readCount = 0;
        const hookedStore = Object.create(noteStore);
        hookedStore.listAllNotes = (...args: any[]) => {
          stage += 1;
          return noteStore.listAllNotes(...args);
        };
        const before = await fsp.readFile(targetPath, 'utf8');
        const hookedCreateVault = loadVaultWithReadHook((filename, read) => {
          if (stage >= 2 && path.resolve(filename) === path.resolve(targetPath)) {
            readCount += 1;
            if (readLocation !== 'final' || readCount >= 2) {
              throw Object.assign(new Error('injected read failure'), { code: errorCode });
            }
          }
          return read();
        });
        await hookedCreateVault({ noteStore: hookedStore, store }).syncNow();
        assert.ok(readCount >= (readLocation === 'final' ? 2 : 1));
        assert.equal(await fsp.readFile(targetPath, 'utf8'), before);
      } finally { noteStore.close(); await fsp.rm(root, { recursive: true, force: true }); }
    });
  }
}

test('R1 P1-01: external edit between initial read and final write gets a concurrent-edit conflict copy', async () => {
  const root = await makeR1Scratch('vault-final-read');
  const vaultDir = path.join(root, 'vault');
  const noteStore = createNoteStore(makeAppPaths(root));
  const store = { load: () => ({ settings: { notesVaultDir: vaultDir }, papers: [] }) };
  try {
    const note = noteStore.createNote({ title: 'Concurrent', content: 'baseline body' });
    await createNoteVault({ noteStore, store }).syncNow();
    const target = path.join(vaultDir, 'Concurrent.md');
    const baseline = await fsp.readFile(target, 'utf8');
    noteStore.updateNote({ id: note.id, patch: { content: 'DB update' } });
    let stage = 0;
    let reads = 0;
    const hookedStore = Object.create(noteStore);
    hookedStore.listAllNotes = (...args: any[]) => { stage += 1; return noteStore.listAllNotes(...args); };
    const hookedCreateVault = loadVaultWithReadHook((filename, read) => {
      if (stage >= 2 && path.resolve(filename) === path.resolve(target) && ++reads === 2) {
        fs.writeFileSync(target, baseline.replace('baseline body', 'external latest edit'));
      }
      return read();
    });
    const stats = await hookedCreateVault({ noteStore: hookedStore, store }).syncNow();
    assert.equal(stats.conflicts, 1);
    const conflict = (await fsp.readdir(vaultDir)).find((name) => name.includes('--conflict-'));
    assert.ok(conflict);
    const parsed = decodeFrontmatter(await fsp.readFile(path.join(vaultDir, conflict), 'utf8'));
    assert.match(parsed.body, /external latest edit/);
    assert.equal(parsed.fields.conflictReason, 'STAGE2_CONCURRENT_EDIT');
    assert.match(await fsp.readFile(target, 'utf8'), /DB update/);
  } finally { noteStore.close(); await fsp.rm(root, { recursive: true, force: true }); }
});

test('R1 P1-01: Windows case-only note rename keeps the physical Markdown file', { skip: process.platform !== 'win32' }, async () => {
  const root = await makeR1Scratch('vault-case');
  const vaultDir = path.join(root, 'vault');
  const noteStore = createNoteStore(makeAppPaths(root));
  const store = { load: () => ({ settings: { notesVaultDir: vaultDir }, papers: [] }) };
  try {
    const note = noteStore.createNote({ title: 'CaseTitle', content: 'retained body' });
    const vault = createNoteVault({ noteStore, store });
    await vault.syncNow();
    noteStore.updateNote({ id: note.id, patch: { title: 'casetitle' } });
    const stats = await vault.syncNow();
    assert.equal(stats.conflicts, 0);
    assert.match(await fsp.readFile(path.join(vaultDir, 'casetitle.md'), 'utf8'), /retained body/);
    const manifest = JSON.parse(await fsp.readFile(path.join(vaultDir, '.paperquay-vault.json'), 'utf8'));
    assert.equal(manifest.files[note.id], 'casetitle.md');
  } finally { noteStore.close(); await fsp.rm(root, { recursive: true, force: true }); }
});

for (const fault of ['truncated', 'EPERM', 'invalid', 'checksum']) {
  test('R3 P0-01: preserve pending and all recovery directories on ' + fault, async (t) => {
    const root = await makeR1Scratch('pending');
    try {
      const appPaths = makeAppPaths(root);
      const restoreRoot = path.join(root, 'PaperQuay-restore');
      const pendingPath = path.join(restoreRoot, 'pending.json');
      const recovery = path.join(restoreRoot, 'recovery');
      await fsp.mkdir(recovery, { recursive: true });
      const raw = fault === 'truncated' ? '{' : fault === 'checksum' ? '{}' :
        JSON.stringify(sealPendingForTest({ step: 'prepared' }));
      await fsp.writeFile(pendingPath, raw);
      if (fault === 'EPERM') {
        const original = fs.readFileSync;
        t.mock.method(fs, 'readFileSync', (file: string, ...args: any[]) => {
          if (file === pendingPath) throw Object.assign(new Error('read denied'), { code: 'EPERM' });
          return (original as any)(file, ...args);
        });
      }
      assert.equal(hasPendingBackupRestore(appPaths), true);
      if (fault === 'checksum') {
        assert.equal((await applyPendingBackupRestore(appPaths)).error, 'PENDING_CHECKSUM_INVALID');
      } else {
        await assert.rejects(applyPendingBackupRestore(appPaths), {
          code: fault === 'EPERM' ? 'RESTORE_PENDING_UNREADABLE' : 'RESTORE_PENDING_CORRUPT',
        });
      }
      assert.deepEqual(await cleanupOrphanBackupImports(appPaths, { maxAgeMs: 0 }), []);
      assert.equal(await fsp.readFile(pendingPath, 'utf8'), raw);
      assert.equal(fs.existsSync(recovery), true);
      assert.equal(fs.existsSync(appPaths.dataDir), false);
    } finally { await fsp.rm(root, { recursive: true, force: true }); }
  });
}

for (const step of ['swapping', 'rebinding', 'done']) {
  test('R3 P0-02: persisted swap cannot authorize missing or unrelated live data at ' + step, async () => {
    const root = await makeR1Scratch('identity');
    try {
      const { appPaths, pendingPath, pending, originalConfig } = await prepareR1RollbackFixture(root);
      await moveDirectory(appPaths.dataDir, pending.oldDataDir);
      await fsp.rm(pending.stagingDataDir, { recursive: true });
      pending.step = step;
      pending.completedSwaps.dataDir = true;
      await fsp.writeFile(pendingPath, JSON.stringify(sealPendingForTest({ ...pending, mode: 'rollback' })));
      await assert.rejects(applyPendingBackupRestore(appPaths), { code: 'RESTORE_IDENTITY_MISMATCH' });
      assert.equal(fs.existsSync(appPaths.dataDir), false);
      await fsp.mkdir(appPaths.dataDir);
      await assert.rejects(applyPendingBackupRestore(appPaths), { code: 'RESTORE_IDENTITY_MISMATCH' });
      await fsp.rmdir(appPaths.dataDir);
      const raw = JSON.stringify(sealPendingForTest(pending));
      await fsp.writeFile(pendingPath, raw);
      await assert.rejects(applyPendingBackupRestore(appPaths), { code: 'RESTORE_IDENTITY_MISMATCH' });
      assert.equal(fs.existsSync(appPaths.dataDir), false);
      await fsp.mkdir(path.dirname(appPaths.configPath), { recursive: true });
      await fsp.writeFile(appPaths.configPath, 'unrelated');
      await assert.rejects(applyPendingBackupRestore(appPaths), { code: 'RESTORE_IDENTITY_MISMATCH' });
      assert.deepEqual(await fsp.readdir(path.dirname(appPaths.configPath)), ['paperquay.config.json']);
      assert.equal(await fsp.readFile(pendingPath, 'utf8'), raw);
      assert.equal(await fsp.readFile(path.join(pending.oldDataDir, '.settings', 'paperquay.config.json'), 'utf8'), originalConfig);
    } finally { await fsp.rm(root, { recursive: true, force: true }); }
  });
}

for (const interrupted of [true, false]) {
  test('R3 P1-01: empty original with installed staging, resume forward=' + interrupted, async () => {
    const root = await makeR1Scratch('empty');
    try {
      const { appPaths, pendingPath, pending } = await prepareR1RollbackFixture(root);
      await fsp.rm(path.dirname(appPaths.configPath), { recursive: true });
      const secret = 'plaintext-test-secret';
      const config = path.join(pending.stagingDataDir, '.settings', 'paperquay.config.json');
      await fsp.writeFile(config, JSON.stringify({ secrets: { token: secret } }));
      let crashRecord = '';
      await assert.rejects(applyPendingBackupRestore(appPaths, {
        moveDirectory: async (src: string, dst: string) => {
          assert.equal(src, pending.stagingDataDir);
          crashRecord = await fsp.readFile(pendingPath, 'utf8');
          await moveDirectory(src, dst);
          throw new Error('simulated interruption');
        },
        rollbackMoveDirectory: interrupted ? async () => { throw new Error('stop rollback'); } : undefined,
      }), /simulated interruption/);
      const snapshot = JSON.parse(crashRecord);
      assert.equal(snapshot.originalDataDirWasEmpty, true);
      assert.equal(snapshot.completedSwaps.dataDir, false);
      assert.equal(fs.existsSync(pending.oldDataDir), false);
      if (interrupted) {
        // Recreate the exact crash boundary before exception handling scrubbed the live secrets.
        await fsp.writeFile(pendingPath, crashRecord);
        await fsp.writeFile(appPaths.configPath, JSON.stringify({ secrets: { token: secret } }));
        assert.equal((await applyPendingBackupRestore(appPaths)).restored, true);
        assert.deepEqual(readPaperIds(appPaths.libraryDatabasePath), ['incoming']);
        const installed = JSON.parse(await fsp.readFile(appPaths.configPath, 'utf8'));
        assert.ok(installed.secretsEncrypted);
        assert.equal(installed.secrets, undefined);
        assert.equal(fs.existsSync(path.join(path.dirname(appPaths.configPath), '.paperquay-restore-stage.json')), false);
      } else {
        const failedConfig = path.join(appPaths.dataDir + '.failed-' + pending.restoreId, '.settings', 'paperquay.config.json');
        assert.equal((await fsp.readFile(failedConfig, 'utf8')).includes(secret), false);
        assert.equal(fs.existsSync(appPaths.libraryDatabasePath), false);
      }
      assert.equal(fs.existsSync(pendingPath), false);
    } finally { await fsp.rm(root, { recursive: true, force: true }); }
  });
}

for (const kind of ['regular-file', 'mock-ENOTDIR']) {
  test('R4 F1: ENOTDIR/non-directory PaperQuay-restore fails closed (' + kind + ')', async (t) => {
    const root = await makeR1Scratch('pending-enotdir');
    try {
      const appPaths = makeAppPaths(root);
      const restoreRoot = path.join(root, 'PaperQuay-restore');
      const pendingPath = path.join(restoreRoot, 'pending.json');
      if (kind === 'regular-file') {
        await fsp.writeFile(restoreRoot, 'not-a-directory');
      } else {
        const origRead = fs.readFileSync;
        const origLstat = fs.lstatSync;
        t.mock.method(fs, 'readFileSync', (file: string, ...args: any[]) => {
          if (file === pendingPath) throw Object.assign(new Error('not a directory'), { code: 'ENOTDIR' });
          return (origRead as any)(file, ...args);
        });
        t.mock.method(fs, 'lstatSync', (file: string, ...args: any[]) => {
          if (file === pendingPath) throw Object.assign(new Error('not a directory'), { code: 'ENOTDIR' });
          return (origLstat as any)(file, ...args);
        });
      }
      assert.equal(hasPendingBackupRestore(appPaths), true);
      await assert.rejects(applyPendingBackupRestore(appPaths), { code: 'RESTORE_PENDING_UNREADABLE' });
      assert.deepEqual(await cleanupOrphanBackupImports(appPaths, { maxAgeMs: 0 }), []);
      if (kind === 'regular-file') assert.equal(await fsp.readFile(restoreRoot, 'utf8'), 'not-a-directory');
      assert.equal(fs.existsSync(appPaths.dataDir), false);
    } finally { await fsp.rm(root, { recursive: true, force: true }); }
  });
}

for (const step of ['swapping', 'rebinding', 'done']) {
  test('R4 F2: rollback mode rejects unrelated non-empty live dataDir at ' + step, async () => {
    const root = await makeR1Scratch('rollback-identity');
    try {
      const { appPaths, pendingPath, pending, originalConfig } = await prepareR1RollbackFixture(root);
      await moveDirectory(appPaths.dataDir, pending.oldDataDir);
      await fsp.rm(pending.stagingDataDir, { recursive: true });
      await fsp.mkdir(path.dirname(appPaths.configPath), { recursive: true });
      await fsp.writeFile(appPaths.configPath, JSON.stringify({ unrelated: true }));
      await fsp.writeFile(path.join(appPaths.dataDir, 'random.txt'), 'unrelated');
      for (const variant of ['staged', 'legacy']) {
        const record: Record<string, any> = {
          ...pending,
          mode: 'rollback',
          step,
          completedSwaps: { ...pending.completedSwaps, dataDir: true },
          restoreDir: pending.stagingDataDir,
        };
        if (variant === 'staged') record.restoreStageMarker = true;
        else delete record.restoreStageMarker;
        const raw = JSON.stringify(sealPendingForTest(record));
        await fsp.writeFile(pendingPath, raw);
        await assert.rejects(applyPendingBackupRestore(appPaths), { code: 'RESTORE_IDENTITY_MISMATCH' });
        assert.equal(fs.existsSync(path.join(appPaths.dataDir, '.settings', 'restore-summary.json')), false);
        assert.equal(fs.existsSync(path.join(appPaths.dataDir, '.settings', 'renderer-restore.json')), false);
        assert.equal(await fsp.readFile(pendingPath, 'utf8'), raw);
      }
      assert.equal(await fsp.readFile(path.join(pending.oldDataDir, '.settings', 'paperquay.config.json'), 'utf8'), originalConfig);
    } finally { await fsp.rm(root, { recursive: true, force: true }); }
  });
}

test('R4 F2: prepareRollback writes rollback stage marker and cleans it up on completion', async () => {
  const root = await makeR1Scratch('rollback-marker-e2e');
  try {
    const { appPaths, pending } = await prepareR1RollbackFixture(root);
    const applied = await applyPendingBackupRestore(appPaths);
    assert.equal(applied.restored, true);
    const prepared = await prepareRollback(appPaths, { oldDataDir: pending.oldDataDir, currentRendererState: {} });
    const stageMarkerPath = path.join(pending.oldDataDir, '.settings', '.paperquay-restore-stage.json');
    const stageMarker = JSON.parse(await fsp.readFile(stageMarkerPath, 'utf8'));
    assert.equal(stageMarker.restoreId, prepared.restoreId);
    assert.equal(stageMarker.mode, 'rollback');
    const rolledBack = await applyPendingBackupRestore(appPaths);
    assert.equal(rolledBack.restored, true);
    assert.equal(fs.existsSync(path.join(appPaths.dataDir, '.settings', '.paperquay-restore-stage.json')), false);
    assert.equal(fs.existsSync(path.join(appPaths.dataDir, '.paperquay-pre-import.json')), false);
    const restoredConfig = JSON.parse(await fsp.readFile(appPaths.configPath, 'utf8'));
    assert.equal(restoredConfig.version, 2);
    assert.equal(restoredConfig.secrets, undefined);
    assert.match(String(restoredConfig.secretsEncrypted || ''), /^enc:v2:/);
    const summary = JSON.parse(await fsp.readFile(path.join(appPaths.dataDir, '.settings', 'restore-summary.json'), 'utf8'));
    assert.equal(summary.restoreId, prepared.restoreId);
  } finally { await fsp.rm(root, { recursive: true, force: true }); }
});

for (const fault of ['external edit', 'EPERM', 'ENOTDIR']) {
  test('R3 P0-04: Stage 3 preserves deleted note file and manifest on ' + fault, async () => {
    const root = await makeR1Scratch('vault-delete');
    const vaultDir = path.join(root, 'vault');
    const noteStore = createNoteStore(makeAppPaths(root));
    const store = { load: () => ({ settings: { notesVaultDir: vaultDir }, papers: [] }) };
    try {
      const notes = Array.from({ length: 21 }, (_, i) => noteStore.createNote({ title: 'Entry' + i, content: 'baseline' }));
      await createNoteVault({ noteStore, store }).syncNow();
      const manifestPath = path.join(vaultDir, '.paperquay-vault.json');
      const before = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
      const id = notes[0].id;
      noteStore.deleteNote({ id });
      const file = path.join(vaultDir, before.files[id]);
      if (fault === 'external edit') await fsp.appendFile(file, '\nexternal text');
      const expected = await fsp.readFile(file, 'utf8');
      let reads = 0;
      let stage = 0;
      const hookedStore = Object.create(noteStore);
      hookedStore.listAllNotes = (...args: any[]) => {
        stage += 1;
        return noteStore.listAllNotes(...args);
      };
      const createVault = loadVaultWithReadHook((filename, read) => {
        if (stage >= 2 && path.basename(filename) === path.basename(file)) {
          reads += 1;
          if (fault === 'EPERM' || fault === 'ENOTDIR') {
            throw Object.assign(new Error('Stage 3 ' + fault), { code: fault });
          }
        }
        return read();
      });
      const stats = await createVault({ noteStore: hookedStore, store }).syncNow();
      assert.equal(stats.removalConfirmationRequired, false);
      assert.equal(stats.removed, 0);
      assert.ok(reads >= 1);
      if (fault === 'external edit') assert.ok(stats.conflicts >= 1);
      else assert.ok(stats.skipped >= 1);
      assert.equal(await fsp.readFile(file, 'utf8'), expected);
      const after = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
      assert.equal(after.files[id], before.files[id]);
      assert.deepEqual(after.metadata[id], before.metadata[id]);
    } finally { noteStore.close(); await fsp.rm(root, { recursive: true, force: true }); }
  });
}

test('R5-1: dangling symlink at pending.json fails closed and protects orphan recovery dirs', async (t) => {
  const root = await makeR1Scratch('pending-dangling-symlink');
  try {
    const appPaths = makeAppPaths(root);
    const restoreRoot = path.join(root, 'PaperQuay-restore');
    const pendingPath = path.join(restoreRoot, 'pending.json');
    const recovery = path.join(restoreRoot, 'recovery');
    await fsp.mkdir(recovery, { recursive: true });
    const origRead = fs.readFileSync;
    const origLstat = fs.lstatSync;
    t.mock.method(fs, 'readFileSync', (file: string, ...args: any[]) => {
      if (path.resolve(String(file)) === path.resolve(pendingPath)) {
        throw Object.assign(new Error('ENOENT dangling symlink'), { code: 'ENOENT' });
      }
      return (origRead as any)(file, ...args);
    });
    t.mock.method(fs, 'lstatSync', (file: string, ...args: any[]) => {
      if (path.resolve(String(file)) === path.resolve(pendingPath)) {
        return { isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false };
      }
      return (origLstat as any)(file, ...args);
    });
    assert.equal(hasPendingBackupRestore(appPaths), true);
    await assert.rejects(applyPendingBackupRestore(appPaths), { code: 'RESTORE_PENDING_UNREADABLE' });
    assert.deepEqual(await cleanupOrphanBackupImports(appPaths, { maxAgeMs: 0 }), []);
    assert.equal(fs.existsSync(recovery), true);
    assert.equal(fs.existsSync(appPaths.dataDir), false);
  } finally { await fsp.rm(root, { recursive: true, force: true }); }
});

for (const background of [false, true]) {
  test('R5-2: Stage 3 symlink replacement before removal retains manifest and skips (background=' + background + ')', async () => {
    const root = await makeR1Scratch('vault-stage3-symlink');
    const vaultDir = path.join(root, 'vault');
    const noteStore = createNoteStore(makeAppPaths(root));
    const store = { load: () => ({ settings: { notesVaultDir: vaultDir }, papers: [] }) };
    try {
      const note = noteStore.createNote({ title: 'SymlinkEntry', content: 'baseline' });
      await createNoteVault({ noteStore, store }).syncNow();
      const manifestPath = path.join(vaultDir, '.paperquay-vault.json');
      const before = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
      const id = note.id;
      noteStore.deleteNote({ id });
      const file = path.join(vaultDir, before.files[id]);
      let stage = 0;
      let readDone = false;
      let syncLstatHit = false;
      let asyncLstatHit = false;
      let unlinkCalled = false;
      const hookedStore = Object.create(noteStore);
      hookedStore.listAllNotes = (...args: any[]) => {
        stage += 1;
        return noteStore.listAllNotes(...args);
      };
      const vaultFilename = path.resolve('electron/backend/noteVault.cjs');
      const moduleRequire = createRequire(vaultFilename);
      const wrappedFs = Object.create(fs);
      const symlinkStat = { isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false };
      wrappedFs.readFileSync = (target: any, ...args: any[]) => {
        if (stage >= 2 && path.resolve(String(target)) === path.resolve(file)) readDone = true;
        return (fs.readFileSync as any)(target, ...args);
      };
      wrappedFs.lstatSync = (target: any, ...args: any[]) => {
        if (readDone && path.resolve(String(target)) === path.resolve(file)) {
          syncLstatHit = true;
          return symlinkStat;
        }
        return (fs.lstatSync as any)(target, ...args);
      };
      wrappedFs.unlinkSync = (target: any, ...args: any[]) => {
        if (path.resolve(String(target)) === path.resolve(file)) unlinkCalled = true;
        return (fs.unlinkSync as any)(target, ...args);
      };
      const promises = Object.create(fs.promises);
      promises.readFile = async (target: any, ...args: any[]) => {
        if (stage >= 2 && path.resolve(String(target)) === path.resolve(file)) readDone = true;
        return (fsp.readFile as any)(target, ...args);
      };
      promises.lstat = async (target: any, ...args: any[]) => {
        if (readDone && path.resolve(String(target)) === path.resolve(file)) {
          asyncLstatHit = true;
          return symlinkStat;
        }
        return (fsp.lstat as any)(target, ...args);
      };
      promises.unlink = async (target: any, ...args: any[]) => {
        if (path.resolve(String(target)) === path.resolve(file)) unlinkCalled = true;
        return (fsp.unlink as any)(target, ...args);
      };
      Object.defineProperty(wrappedFs, 'promises', { value: promises });
      const loaded = { exports: {} as any };
      vm.runInNewContext(fs.readFileSync(vaultFilename, 'utf8'), {
        require: (mod: string) => mod === 'fs' ? wrappedFs : moduleRequire(mod),
        module: loaded, exports: loaded.exports, process, Buffer, console, setImmediate, setTimeout, clearTimeout,
      }, { filename: vaultFilename });
      const stats = await loaded.exports.createNoteVault({ noteStore: hookedStore, store }).syncNow({ background, confirmRemoval: true });
      assert.equal(readDone, true);
      assert.equal(syncLstatHit, !background);
      assert.equal(asyncLstatHit, background);
      assert.equal(unlinkCalled, false);
      assert.equal(stats.removed, 0);
      // 1 skip from Stage 1 (deleted in DB) + 1 skip from Stage 3 (symlink refusal) = 2.
      assert.equal(stats.skipped, 2);
      assert.equal(stats.conflicts, 0);
      const after = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
      assert.equal(after.files[id], before.files[id]);
      assert.deepEqual(after.metadata[id], before.metadata[id]);
    } finally { noteStore.close(); await fsp.rm(root, { recursive: true, force: true }); }
  });
}

for (const background of [false, true]) {
  test('R6-P1-2: Stage 3 regular-file replacement before removal preserves new content and manifest (background=' + background + ')', async () => {
    const root = await makeR1Scratch('vault-stage3-replace');
    const vaultDir = path.join(root, 'vault');
    const noteStore = createNoteStore(makeAppPaths(root));
    const store = { load: () => ({ settings: { notesVaultDir: vaultDir }, papers: [] }) };
    try {
      const note = noteStore.createNote({ title: 'ReplaceEntry', content: 'baseline' });
      await createNoteVault({ noteStore, store }).syncNow();
      const manifestPath = path.join(vaultDir, '.paperquay-vault.json');
      const before = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
      const id = note.id;
      noteStore.deleteNote({ id });
      const file = path.join(vaultDir, before.files[id]);
      const baselineRaw = await fsp.readFile(file, 'utf8');
      const replacedRaw = baselineRaw.replace('baseline', 'fresh external replacement');
      let stage = 0;
      let stage3ReadDone = false;
      let replaced = false;
      let syncRevalidateHit = false;
      let asyncRevalidateHit = false;
      let unlinkCalled = false;
      const hookedStore = Object.create(noteStore);
      hookedStore.listAllNotes = (...args: any[]) => {
        stage += 1;
        return noteStore.listAllNotes(...args);
      };
      const vaultFilename = path.resolve('electron/backend/noteVault.cjs');
      const moduleRequire = createRequire(vaultFilename);
      const wrappedFs = Object.create(fs);
      wrappedFs.readFileSync = (target: any, ...args: any[]) => {
        if (stage >= 2 && path.resolve(String(target)) === path.resolve(file)) {
          if (!stage3ReadDone) stage3ReadDone = true;
          else syncRevalidateHit = true;
        }
        return (fs.readFileSync as any)(target, ...args);
      };
      wrappedFs.lstatSync = (target: any, ...args: any[]) => {
        if (stage3ReadDone && !replaced && path.resolve(String(target)) === path.resolve(file)) {
          replaced = true;
          fs.writeFileSync(file, replacedRaw, 'utf8');
        }
        return (fs.lstatSync as any)(target, ...args);
      };
      wrappedFs.unlinkSync = (target: any, ...args: any[]) => {
        if (path.resolve(String(target)) === path.resolve(file)) unlinkCalled = true;
        return (fs.unlinkSync as any)(target, ...args);
      };
      const promises = Object.create(fs.promises);
      promises.readFile = async (target: any, ...args: any[]) => {
        if (stage >= 2 && path.resolve(String(target)) === path.resolve(file)) {
          if (!stage3ReadDone) stage3ReadDone = true;
          else asyncRevalidateHit = true;
        }
        return (fsp.readFile as any)(target, ...args);
      };
      promises.lstat = async (target: any, ...args: any[]) => {
        if (stage3ReadDone && !replaced && path.resolve(String(target)) === path.resolve(file)) {
          replaced = true;
          fs.writeFileSync(file, replacedRaw, 'utf8');
        }
        return (fsp.lstat as any)(target, ...args);
      };
      promises.unlink = async (target: any, ...args: any[]) => {
        if (path.resolve(String(target)) === path.resolve(file)) unlinkCalled = true;
        return (fsp.unlink as any)(target, ...args);
      };
      Object.defineProperty(wrappedFs, 'promises', { value: promises });
      const loaded = { exports: {} as any };
      vm.runInNewContext(fs.readFileSync(vaultFilename, 'utf8'), {
        require: (mod: string) => mod === 'fs' ? wrappedFs : moduleRequire(mod),
        module: loaded, exports: loaded.exports, process, Buffer, console, setImmediate, setTimeout, clearTimeout,
      }, { filename: vaultFilename });
      const stats = await loaded.exports.createNoteVault({ noteStore: hookedStore, store }).syncNow({ background, confirmRemoval: true });
      assert.equal(replaced, true);
      assert.equal(syncRevalidateHit, !background);
      assert.equal(asyncRevalidateHit, background);
      assert.equal(unlinkCalled, false);
      assert.equal(stats.removed, 0);
      assert.equal(stats.skipped, 1);
      assert.equal(stats.conflicts, 1);
      assert.equal(await fsp.readFile(file, 'utf8'), replacedRaw);
      const after = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
      assert.equal(after.files[id], before.files[id]);
      assert.deepEqual(after.metadata[id], before.metadata[id]);
    } finally { noteStore.close(); await fsp.rm(root, { recursive: true, force: true }); }
  });
}

test('R5-3 & R6-P2-1: prepareRollback cleans stage marker and stagingDir on .settings sync failure, and protects foreign marker', async (t) => {
  const root = await makeR1Scratch('rollback-dir-sync-fail');
  try {
    const { appPaths, pending } = await prepareR1RollbackFixture(root);
    const applied = await applyPendingBackupRestore(appPaths);
    assert.equal(applied.restored, true);
    const restoreRoot = path.join(appPaths.userDataDir, 'PaperQuay-restore');
    const settingsDir = path.join(pending.oldDataDir, '.settings');
    const stageMarkerPath = path.join(settingsDir, '.paperquay-restore-stage.json');
    const origOpen = fsp.open;
    let injected = false;
    t.mock.method(fsp, 'open', async (target: any, flags: any, ...rest: any[]) => {
      if (flags === 'r' && path.resolve(String(target)) === path.resolve(settingsDir) && fs.existsSync(stageMarkerPath)) {
        injected = true;
        return {
          sync: async () => { throw Object.assign(new Error('injected dir sync EIO'), { code: 'EIO' }); },
          close: async () => {},
        } as any;
      }
      return (origOpen as any)(target, flags, ...rest);
    });
    await assert.rejects(prepareRollback(appPaths, { oldDataDir: pending.oldDataDir, currentRendererState: {} }), { code: 'EIO' });
    assert.equal(injected, true);
    assert.equal(fs.existsSync(stageMarkerPath), false);
    assert.equal(hasPendingBackupRestore(appPaths), false);
    const remainingStages = fs.existsSync(restoreRoot) ? (await fsp.readdir(restoreRoot)).filter((n) => n.startsWith('rollback-')) : [];
    assert.deepEqual(remainingStages, []);
    // Pre-existing foreign stage marker must never be overwritten or deleted.
    const foreignRaw = JSON.stringify({ restoreId: 'other', mode: 'rollback' });
    await fsp.writeFile(stageMarkerPath, foreignRaw);
    await assert.rejects(prepareRollback(appPaths, { oldDataDir: pending.oldDataDir, currentRendererState: {} }), { code: 'RESTORE_LOCK_CONFLICT' });
    assert.equal(await fsp.readFile(stageMarkerPath, 'utf8'), foreignRaw);
  } finally { await fsp.rm(root, { recursive: true, force: true }); }
});

for (const retractMode of ['succeeds', 'rm-fails', 'read-fails']) {
  test('R6-P1-1: prepareRollback post-rename pending.json dir sync EIO stays consistent (retract=' + retractMode + ')', async (t) => {
    const root = await makeR1Scratch('rollback-pending-sync-eio');
    try {
      const { appPaths, pending } = await prepareR1RollbackFixture(root);
      const applied = await applyPendingBackupRestore(appPaths);
      assert.equal(applied.restored, true);
      const restoreRoot = path.join(appPaths.userDataDir, 'PaperQuay-restore');
      const pendingPath = path.join(restoreRoot, 'pending.json');
      const stageMarkerPath = path.join(pending.oldDataDir, '.settings', '.paperquay-restore-stage.json');
      const origOpen = fsp.open;
      const origRm = fsp.rm;
      const origReadSync = fs.readFileSync;
      let injected = false;
      let readFaulted = false;
      t.mock.method(fsp, 'open', async (target: any, flags: any, ...rest: any[]) => {
        if (flags === 'r' && path.resolve(String(target)) === path.resolve(restoreRoot) && fs.existsSync(pendingPath)) {
          injected = true;
          return {
            sync: async () => { throw Object.assign(new Error('injected restoreRoot sync EIO'), { code: 'EIO' }); },
            close: async () => {},
          } as any;
        }
        return (origOpen as any)(target, flags, ...rest);
      });
      if (retractMode === 'rm-fails') {
        t.mock.method(fsp, 'rm', async (target: any, ...rest: any[]) => {
          if (path.resolve(String(target)) === path.resolve(pendingPath)) {
            throw Object.assign(new Error('pending retract denied'), { code: 'EPERM' });
          }
          return (origRm as any)(target, ...rest);
        });
      } else if (retractMode === 'read-fails') {
        t.mock.method(fs, 'readFileSync', (target: any, ...rest: any[]) => {
          if (injected && !readFaulted && path.resolve(String(target)) === path.resolve(pendingPath)) {
            readFaulted = true;
            throw Object.assign(new Error('pending read EIO'), { code: 'EIO' });
          }
          return (origReadSync as any)(target, ...rest);
        });
      }
      await assert.rejects(prepareRollback(appPaths, { oldDataDir: pending.oldDataDir, currentRendererState: {} }), { code: 'EIO' });
      assert.equal(injected, true);
      if (retractMode === 'read-fails') assert.equal(readFaulted, true);
      t.mock.restoreAll();
      if (retractMode === 'succeeds') {
        assert.equal(fs.existsSync(pendingPath), false);
        assert.equal(fs.existsSync(stageMarkerPath), false);
        const stages = (await fsp.readdir(restoreRoot)).filter((n) => n.startsWith('rollback-'));
        assert.deepEqual(stages, []);
      } else {
        assert.equal(fs.existsSync(pendingPath), true);
        assert.equal(fs.existsSync(stageMarkerPath), true);
        const stages = (await fsp.readdir(restoreRoot)).filter((n) => n.startsWith('rollback-'));
        assert.equal(stages.length, 1);
        const recovered = await applyPendingBackupRestore(appPaths);
        assert.equal(recovered.restored, true);
        assert.equal(fs.existsSync(pendingPath), false);
      }
    } finally { await fsp.rm(root, { recursive: true, force: true }); }
  });
}

test('R7-P1: stageBackupImport preserves staging when pending.json ownership read throws EIO during retraction', async (t) => {
  const root = await makeR1Scratch('import-pending-read-eio');
  try {
    const packagePath = await createSeededBackupPackage(root, 'r7-incoming', 'incoming');
    const targetPaths = makeAppPaths(path.join(root, 'target'));
    await fsp.mkdir(path.dirname(targetPaths.configPath), { recursive: true });
    await fsp.writeFile(targetPaths.configPath, JSON.stringify({ version: 2 }));
    const libraryStorageDir = path.join(root, 'library');
    await fsp.mkdir(libraryStorageDir, { recursive: true });
    const restoreRoot = path.join(targetPaths.userDataDir, 'PaperQuay-restore');
    const pendingPath = path.join(restoreRoot, 'pending.json');
    const origOpen = fsp.open;
    const origReadSync = fs.readFileSync;
    let injected = false;
    let readFaulted = false;
    t.mock.method(fsp, 'open', async (target: any, flags: any, ...rest: any[]) => {
      if (flags === 'r' && path.resolve(String(target)) === path.resolve(restoreRoot) && fs.existsSync(pendingPath)) {
        injected = true;
        return {
          sync: async () => { throw Object.assign(new Error('injected restoreRoot sync EIO'), { code: 'EIO' }); },
          close: async () => {},
        } as any;
      }
      return (origOpen as any)(target, flags, ...rest);
    });
    t.mock.method(fs, 'readFileSync', (target: any, ...rest: any[]) => {
      if (injected && !readFaulted && path.resolve(String(target)) === path.resolve(pendingPath)) {
        readFaulted = true;
        throw Object.assign(new Error('pending read EIO'), { code: 'EIO' });
      }
      return (origReadSync as any)(target, ...rest);
    });
    await assert.rejects(stageBackupImport(targetPaths, {
      packagePath, password: PASSWORD, targets: { libraryStorageDir },
      authorizedTargets: [libraryStorageDir], currentRendererState: {},
    }), { code: 'EIO' });
    assert.equal(injected, true);
    assert.equal(readFaulted, true);
    t.mock.restoreAll();
    assert.equal(fs.existsSync(pendingPath), true);
    const staged = JSON.parse(await fsp.readFile(pendingPath, 'utf8'));
    assert.equal(fs.existsSync(staged.stagingDataDir), true);
    const applied = await applyPendingBackupRestore(targetPaths);
    assert.equal(applied.restored, true);
    assert.equal(fs.existsSync(pendingPath), false);
    assert.deepEqual(readPaperIds(targetPaths.libraryDatabasePath), ['incoming']);
  } finally { await fsp.rm(root, { recursive: true, force: true }); }
});
