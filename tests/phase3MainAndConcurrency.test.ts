import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import fsp from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  MARKER_FILE,
  emptyState,
  externalWriteMarkerPath,
  readExternalWriteMarker,
  recordExternalWrite,
} = require('../electron/backend/externalWriteMarker.cjs');
const { createExternalWriteWatcher } = require('../electron/backend/externalWriteWatch.cjs');
const { detectDesktopAppRunning } = require('../electron/mcp/domains/shared.cjs');
const {
  decryptSecretValue,
  encryptSecretValue,
  secretsKeyPath,
} = require('../electron/backend/secretStorage.cjs');
const {
  previewAttachmentChange,
  commitAttachmentChange,
} = require('../electron/backend/pdfAttachmentLifecycle.cjs');
const { applyPdfAssetNamePlan } = require('../electron/backend/pdfAssetRenameExecutor.cjs');
const { buildPdfAssetNamePlan } = require('../electron/backend/pdfAssetGovernance.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { createNoteStore } = require('../electron/backend/noteStore.cjs');
const { createNoteVault } = require('../electron/backend/noteVault.cjs');
const {
  COMMAND_SCHEMAS,
  validateIpcArgs,
  validatedCommandSchemas,
} = require('../electron/ipcCommandRegistry.cjs');

const mainSource = readFileSync(new URL('../electron/main.cjs', import.meta.url), 'utf8');
const backendSource = readFileSync(new URL('../electron/backend.cjs', import.meta.url), 'utf8');
const { createBackend } = require('../electron/backend.cjs');

function cleanupDir(dir: string) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  } catch (error: any) {
    console.warn(`cleanup skipped for ${dir}: ${error?.code ?? error}`);
  }
}

function makeAppPaths(root: string) {
  const dataDir = path.join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  return {
    userDataDir: root,
    dataDir,
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
    notesDatabasePath: path.join(dataDir, 'paperquay-notes.sqlite'),
    configPath: path.join(dataDir, '.settings', 'paperquay.config.json'),
    mineruCacheDir: path.join(dataDir, '.mineru-cache'),
    remotePdfDownloadDir: path.join(dataDir, '.downloads', 'pdfs'),
  };
}

function makePdfBuffer(label = 'Phase3'): Buffer {
  // Minimal valid single-page PDF readable by pdf-lib / pdfjs
  return Buffer.from(
    `%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << >> /Contents 4 0 R >> endobj
4 0 obj << /Length 12 >> stream
% ${label}
endstream endobj
xref
0 5
0000000000 65535 f 
0000000009 00000 n 
0000000058 00000 n 
0000000115 00000 n 
0000000215 00000 n 
trailer << /Size 5 /Root 1 0 R >>
startxref
275
%%EOF`,
    'utf8',
  );
}

// ============================================================================
// A-P1-4: externalWriteMarker WAL + timeoutMs & externalWriteWatch resilience
// ============================================================================

test('A-P1-4: externalWriteMarker enables WAL mode and supports non-blocking timeoutMs option', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'paperquay-p3-ewm-'));
  try {
    const state = recordExternalWrite(dir, 'notes', { source: 'mcp', at: 1234 });
    assert.equal(state.notes.revision, 1);

    const db = new DatabaseSync(externalWriteMarkerPath(dir), { readOnly: true });
    try {
      const modeRow = db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string };
      assert.equal(String(modeRow?.journal_mode || '').toLowerCase(), 'wal');
    } finally {
      db.close();
    }

    const read = readExternalWriteMarker(dir, { timeoutMs: 250 });
    assert.equal(read.status, 'known');
    assert.equal(read.state.notes.revision, 1);
  } finally {
    cleanupDir(dir);
  }
});

test('A-P1-4: externalWriteWatch ignores status=unknown without resetting lastRevisions, handles !filename, debounces, and cleans timers on close', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'paperquay-p3-eww-'));
  try {
    let currentMarker = {
      status: 'known',
      filePath: externalWriteMarkerPath(dir),
      state: {
        ...emptyState(),
        notes: { revision: 5, updatedAt: 100, source: 'mcp' },
      },
    };
    const seenTimeouts: number[] = [];
    const changes: any[] = [];
    let emitWatchEvent: ((eventType: string, filename?: string | null) => void) | null = null;
    let watchClosed = false;

    const watcher = createExternalWriteWatcher({
      dataDir: dir,
      debounceMs: 40,
      unknownRetryMs: 5000,
      readMarker: (_d: string, opts: { timeoutMs?: number }) => {
        if (typeof opts?.timeoutMs === 'number') seenTimeouts.push(opts.timeoutMs);
        return currentMarker;
      },
      watchDir: (_d: string, _opts: any, listener: any) => {
        emitWatchEvent = listener;
        return {
          on() {},
          close() {
            watchClosed = true;
          },
        };
      },
      onChange: (payload: any) => changes.push(payload),
    });

    // Default readTimeoutMs is 250ms.
    assert.equal(seenTimeouts[0], 250);

    // Transient SQLITE_BUSY -> status === 'unknown' must NOT reset lastRevisions to 0.
    currentMarker = {
      status: 'unknown',
      filePath: externalWriteMarkerPath(dir),
      state: emptyState(),
    };
    watcher.check();
    assert.equal(changes.length, 0, 'unknown read must not emit change');

    // Subsequent known read with same revision 5 must NOT trigger an invalidation storm.
    currentMarker = {
      status: 'known',
      filePath: externalWriteMarkerPath(dir),
      state: {
        ...emptyState(),
        notes: { revision: 5, updatedAt: 100, source: 'mcp' },
      },
    };
    watcher.check();
    assert.equal(changes.length, 0, 're-reading revision 5 after unknown must not emit change');

    // Burst watch events including !filename (null) must coalesce via debounce into one check.
    const readsBeforeBurst = seenTimeouts.length;
    currentMarker = {
      status: 'known',
      filePath: externalWriteMarkerPath(dir),
      state: {
        ...emptyState(),
        notes: { revision: 6, updatedAt: 200, source: 'mcp' },
      },
    };
    emitWatchEvent?.('change', null);
    emitWatchEvent?.('change', MARKER_FILE);
    emitWatchEvent?.('change', `${MARKER_FILE}-wal`);
    assert.equal(changes.length, 0, 'debounced check must not fire synchronously');

    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.equal(changes.length, 1);
    assert.equal(changes[0].scope, 'notes');
    assert.equal(changes[0].previousRevision, 5);
    assert.equal(changes[0].revision, 6);
    assert.equal(seenTimeouts.length - readsBeforeBurst, 1, 'burst events must debounce into a single marker read');

    // Scheduling a check and closing immediately must dispose the timer and never fire onChange.
    currentMarker = {
      status: 'known',
      filePath: externalWriteMarkerPath(dir),
      state: {
        ...emptyState(),
        notes: { revision: 7, updatedAt: 300, source: 'mcp' },
      },
    };
    emitWatchEvent?.('change', null);
    watcher.close();
    assert.equal(watchClosed, true);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(changes.length, 1, 'closed watcher must not fire debounced check');
  } finally {
    cleanupDir(dir);
  }
});

// ============================================================================
// A-P1-5: detectDesktopAppRunning CLI/worker exclusion & no negative caching
// ============================================================================

test('A-P1-5: detectDesktopAppRunning excludes MCP/CLI/worker/helper processes on win32 and POSIX and never caches false', () => {
  // 1. Windows PowerShell script must contain expanded exclusion regex
  let capturedScript = '';
  let tasklistCalls = 0;
  const winExec = (cmd: string, args: string[]) => {
    if (cmd === 'tasklist') {
      tasklistCalls += 1;
      if (tasklistCalls === 1) return 'INFO: No tasks are running.\r\n';
      return '"PaperQuay.exe","2000","Console","1","100,000 K"\r\n';
    }
    if (cmd === 'powershell') {
      capturedScript = String(args[args.length - 1] || '');
      return '2000\r\n';
    }
    throw new Error(`unexpected cmd ${cmd}`);
  };
  // First call: not running -> false
  assert.equal(detectDesktopAppRunning({ platform: 'win32', selfPid: 1000, execFileSync: winExec }), false);
  // Immediate second call: desktop started -> MUST return true (never cached false!)
  assert.equal(detectDesktopAppRunning({ platform: 'win32', selfPid: 1000, execFileSync: winExec }), true);
  assert.equal(tasklistCalls, 2);
  assert.match(capturedScript, /paperquay-mcp/);
  assert.match(capturedScript, /paperquay-cli/);
  assert.match(capturedScript, /mcp-runtime\[\\\\\/\]\(\?:server\|cli\)\\\.cjs/);
  assert.match(capturedScript, /__internal-job-worker/);
  assert.match(capturedScript, /--type=\(\?:renderer\|gpu-process\|utility\)/);

  // 2. Linux/macOS ps -ax -o pid=,args= excludes sibling MCP/CLI/worker/helper processes and unrelated commands
  const siblingOnlyPs = [
    '  100 /opt/PaperQuay/paperquay /opt/PaperQuay/resources/paperquay-mcp/server.cjs',
    '  201 /opt/PaperQuay/paperquay --paperquay-cli search',
    '  202 /opt/PaperQuay/paperquay /home/user/.config/PaperQuay/mcp-runtime/cli.cjs list',
    '  203 /opt/PaperQuay/paperquay /home/user/.config/PaperQuay/mcp-runtime/server.cjs',
    '  204 /opt/PaperQuay/paperquay --__internal-job-worker',
    '  205 /opt/PaperQuay/paperquay --type=renderer',
    '  206 /opt/PaperQuay/paperquay --type=gpu-process',
    '  207 /opt/PaperQuay/paperquay --type=utility',
    '  208 vim /home/user/PaperQuay/README.md',
  ].join('\n');

  assert.equal(
    detectDesktopAppRunning({
      platform: 'linux',
      selfPid: 100,
      execFileSync: (cmd: string, args: string[]) => {
        assert.equal(cmd, 'ps');
        assert.deepEqual(args, ['-ax', '-o', 'pid=,args=']);
        return siblingOnlyPs;
      },
    }),
    false,
  );

  // Real macOS desktop bundle path (including spaces in parent path) IS detected
  assert.equal(
    detectDesktopAppRunning({
      platform: 'darwin',
      selfPid: 100,
      execFileSync: () =>
        '  305 /Users/my user/Applications/PaperQuay.app/Contents/MacOS/PaperQuay --user-data-dir=/tmp/pq\n',
    }),
    true,
  );

  // Real Linux desktop binary IS detected right after a negative call (no negative caching)
  let linuxStep = 0;
  const dynamicLinuxExec = () => {
    linuxStep += 1;
    return linuxStep === 1 ? siblingOnlyPs : `${siblingOnlyPs}\n  412 /opt/PaperQuay/paperquay --no-sandbox\n`;
  };
  assert.equal(detectDesktopAppRunning({ platform: 'linux', selfPid: 100, execFileSync: dynamicLinuxExec }), false);
  assert.equal(detectDesktopAppRunning({ platform: 'linux', selfPid: 100, execFileSync: dynamicLinuxExec }), true);
});

// ============================================================================
// A-P1-6: secretStorage atomic temp+fsync+linkSync publish & fallback
// ============================================================================

test('A-P1-6: secretStorage writes 32-byte key to temp file, fsyncs, atomically links, cleans up tmp, and falls back on EXDEV', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'paperquay-p3-secret-'));
  const appPaths = { dataDir: path.join(root, 'PaperQuay') };
  mkdirSync(appPaths.dataDir, { recursive: true });
  const keyPath = secretsKeyPath(appPaths);

  const originalLink = fs.linkSync;
  const originalFsync = fs.fsyncSync;
  let fsyncCalls = 0;
  let linkCalls = 0;
  let observedSizeAtLink = -1;

  try {
    fs.fsyncSync = function patchedFsync(fd: number) {
      fsyncCalls += 1;
      return Reflect.apply(originalFsync, fs, [fd]);
    };
    fs.linkSync = function patchedLink(src: fs.PathLike, dest: fs.PathLike) {
      if (String(dest) === keyPath) {
        linkCalls += 1;
        observedSizeAtLink = readFileSync(src).length;
        assert.equal(existsSync(keyPath), false, 'keyPath must not exist as 0-byte before atomic link');
      }
      return Reflect.apply(originalLink, fs, [src, dest]);
    };

    const encrypted = encryptSecretValue('sk-atomic-key', appPaths);
    assert.equal(fsyncCalls >= 1, true, 'temp key file must be fsynced before link');
    assert.equal(linkCalls, 1, 'key must be published via atomic linkSync');
    assert.equal(observedSizeAtLink, 32, 'temp key file must hold all 32 bytes before publish');
    assert.equal(decryptSecretValue(encrypted, appPaths), 'sk-atomic-key');
    const leftoverTmp = readdirSync(root).filter((name) => name.endsWith('.tmp'));
    assert.deepEqual(leftoverTmp, [], 'temp file must be unlinked in finally');

    // Now test EXDEV fallback on filesystems without hard links
    rmSync(keyPath, { force: true });
    fs.linkSync = function exdevLink(src: fs.PathLike, dest: fs.PathLike) {
      if (String(dest) === keyPath) {
        throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' });
      }
      return Reflect.apply(originalLink, fs, [src, dest]);
    };

    const encryptedFallback = encryptSecretValue('sk-exdev-fallback', appPaths);
    assert.equal(decryptSecretValue(encryptedFallback, appPaths), 'sk-exdev-fallback');
    assert.equal(readFileSync(keyPath).length, 32);
    assert.deepEqual(readdirSync(root).filter((name) => name.endsWith('.tmp')), []);
  } finally {
    fs.linkSync = originalLink;
    fs.fsyncSync = originalFsync;
    cleanupDir(root);
  }
});

// ============================================================================
// A-P1-7: pdfAttachmentLifecycle & pdfAssetRenameExecutor EBUSY retry + identity check
// ============================================================================

test('A-P1-7: pdfAttachmentLifecycle retries transient EBUSY on unlink and deferred CLEANUP_PENDING re-verifies identity', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'paperquay-p3-pdf-life-'));
  const appPaths = makeAppPaths(root);
  const storageDir = path.join(root, 'storage');
  mkdirSync(storageDir, { recursive: true });
  const store = createLibraryStore(appPaths);

  try {
    const library = store.load();
    library.settings = { ...library.settings, storageDir };
    library.papers.push({
      id: 'p-retry',
      title: 'Retry Paper',
      attachments: [],
      importedAt: 1,
      updatedAt: 1,
    });
    store.save(library);

    // 1. Transient EBUSY on unlink succeeds after retries without CLEANUP_PENDING
    const src1 = path.join(root, 'src1.pdf');
    writeFileSync(src1, makePdfBuffer('Retry1'));
    const attachPreview = await previewAttachmentChange(
      { appPaths, store },
      { paperId: 'p-retry', action: 'attach-original', sourcePath: src1 },
    );
    const attached = await commitAttachmentChange(
      { appPaths, store },
      {
        paperId: 'p-retry',
        action: 'attach-original',
        sourcePath: src1,
        requestId: 'req-attach-1',
        previewVersion: attachPreview.previewVersion,
        expectedUpdatedAt: store.getPaper('p-retry').updatedAt,
      },
    );
    const attId = attached.primaryAttachmentId;
    assert.ok(attId);

    let quarantineUnlinkAttempts = 0;
    const retryCtx = {
      appPaths,
      store,
      _fsRetryDelaysMs: [5, 5, 5, 5],
      _fs: {
        unlink: async (target: string) => {
          if (target.endsWith('.removed') && quarantineUnlinkAttempts < 2) {
            quarantineUnlinkAttempts += 1;
            throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
          }
          return fsp.unlink(target);
        },
      },
    };
    const delPreview = await previewAttachmentChange(retryCtx, {
      paperId: 'p-retry',
      action: 'remove',
      attachmentId: attId,
      deleteFile: true,
    });
    const delResult = await commitAttachmentChange(retryCtx, {
      paperId: 'p-retry',
      action: 'remove',
      attachmentId: attId,
      deleteFile: true,
      requestId: 'req-del-1',
      previewVersion: delPreview.previewVersion,
      expectedUpdatedAt: store.getPaper('p-retry').updatedAt,
    });
    assert.equal(quarantineUnlinkAttempts, 2);
    assert.equal(delResult.deletedFile, true);
    assert.equal(delResult.warnings.includes('CLEANUP_PENDING'), false);

    // 2. Persistent EBUSY triggers deferred CLEANUP_PENDING; if quarantine file is replaced by an unrelated file, deferred retry must refuse to delete it!
    const src2 = path.join(root, 'src2.pdf');
    writeFileSync(src2, makePdfBuffer('Retry2'));
    const attachPreview2 = await previewAttachmentChange(
      { appPaths, store },
      { paperId: 'p-retry', action: 'attach-original', sourcePath: src2 },
    );
    const attached2 = await commitAttachmentChange(
      { appPaths, store },
      {
        paperId: 'p-retry',
        action: 'attach-original',
        sourcePath: src2,
        requestId: 'req-attach-2',
        previewVersion: attachPreview2.previewVersion,
        expectedUpdatedAt: store.getPaper('p-retry').updatedAt,
      },
    );
    let blockQuarantine = true;
    const deferredCtx = {
      appPaths,
      store,
      _fsRetryDelaysMs: [2, 2],
      _deferredCleanupDelayMs: 60,
      _fs: {
        unlink: async (target: string) => {
          if (blockQuarantine && target.endsWith('.removed')) {
            throw Object.assign(new Error('EBUSY: still locked'), { code: 'EBUSY' });
          }
          return fsp.unlink(target);
        },
      },
    };
    const delPreview2 = await previewAttachmentChange(deferredCtx, {
      paperId: 'p-retry',
      action: 'remove',
      attachmentId: attached2.primaryAttachmentId,
      deleteFile: true,
    });
    const pendingRes = await commitAttachmentChange(deferredCtx, {
      paperId: 'p-retry',
      action: 'remove',
      attachmentId: attached2.primaryAttachmentId,
      deleteFile: true,
      requestId: 'req-del-2',
      previewVersion: delPreview2.previewVersion,
      expectedUpdatedAt: store.getPaper('p-retry').updatedAt,
    });
    assert.equal(pendingRes.deletedFile, false);
    assert.ok(pendingRes.warnings.includes('CLEANUP_PENDING'));

    // Replace the quarantine path with a completely unrelated file before the deferred cleanup fires
    const removedName = readdirSync(storageDir).find((name) => name.endsWith('.removed'));
    assert.ok(removedName);
    const quarantinePath = path.join(storageDir, removedName);
    rmSync(quarantinePath, { force: true });
    writeFileSync(quarantinePath, 'UNRELATED-USER-FILE-MUST-NOT-BE-DELETED', 'utf8');
    blockQuarantine = false;

    await new Promise((resolve) => setTimeout(resolve, 140));
    assert.equal(existsSync(quarantinePath), true, 'deferred cleanup must not blindly unlink an unrelated file');
    assert.equal(readFileSync(quarantinePath, 'utf8'), 'UNRELATED-USER-FILE-MUST-NOT-BE-DELETED');
  } finally {
    store.close();
    cleanupDir(root);
  }
});

test('A-P1-7: pdfAssetRenameExecutor retries transient EBUSY/EPERM on rename and succeeds', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'paperquay-p3-rename-'));
  const appPaths = makeAppPaths(root);
  const storageDir = path.join(root, 'storage');
  mkdirSync(storageDir, { recursive: true });
  const store = createLibraryStore(appPaths);

  try {
    const oldPdf = path.join(storageDir, 'original-name.pdf');
    writeFileSync(oldPdf, makePdfBuffer('RenameRetry'));

    const library = store.load();
    library.settings = {
      ...library.settings,
      storageDir,
      pdfNamingConfig: {
        enabled: true,
        template: '{title}',
        lowercase: false,
        maxLength: 80,
      },
    };
    library.papers.push({
      id: 'p-ren',
      title: 'Normalized Title',
      attachments: [
        {
          id: 'att-ren',
          kind: 'pdf',
          fileName: 'original-name.pdf',
          storedPath: oldPdf,
          relativePath: 'original-name.pdf',
          addedAt: 1,
        },
      ],
      importedAt: 1,
      updatedAt: 1,
    });
    store.save(library);

    const plan = buildPdfAssetNamePlan(store.load(), { appPaths });
    let attempts = 0;
    const applied = await applyPdfAssetNamePlan({
      store,
      appPaths,
      planHash: plan.planHash,
      attachmentIds: ['att-ren'],
      retryDelaysMs: [5, 5, 5, 5],
      renameFn: async (from: string, to: string) => {
        attempts += 1;
        if (attempts <= 2) {
          throw Object.assign(new Error('EBUSY: file locked by viewer'), { code: attempts === 1 ? 'EBUSY' : 'EPERM' });
        }
        return fsp.rename(from, to);
      },
    });

    assert.equal(attempts, 3, 'rename should succeed on 3rd attempt after 2 transient lock errors');
    assert.equal(applied.status, 'completed');
    assert.equal(applied.renamedCount, 1);
    assert.equal(applied.failedCount, 0);
  } finally {
    store.close();
    cleanupDir(root);
  }
});

// ============================================================================
// A-P1-8: noteVault avoids store.load() & ipcCommandRegistry memoizes schema check
// ============================================================================

test('A-P1-8: noteVault uses store.loadSettings() and selective getPaper() instead of store.load()', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'paperquay-p3-nv-'));
  const vaultDir = path.join(dir, 'vault');
  const noteStore = createNoteStore({
    dataDir: dir,
    notesDatabasePath: path.join(dir, 'paperquay-notes.sqlite'),
  });

  try {
    const settingsState: Record<string, any> = { notesVaultDir: vaultDir, notesVaultUpdatedAtMs: 10 };
    const paperMap = new Map<string, any>([
      ['p-ref', { id: 'p-ref', title: 'Referenced Paper', authors: [{ name: 'Alice' }], year: '2026', publication: 'Nature' }],
      ['p-unused', { id: 'p-unused', title: 'Unused Paper', authors: [{ name: 'Bob' }], year: '2025' }],
    ]);
    let loadCalls = 0;
    let loadSettingsCalls = 0;
    const fetchedPaperIds: string[] = [];

    const store = {
      load() {
        loadCalls += 1;
        throw new Error('store.load() must NOT be called when loadSettings() and getPaper() exist');
      },
      loadSettings() {
        loadSettingsCalls += 1;
        return { ...settingsState };
      },
      async saveSettings(next: Record<string, any>) {
        Object.assign(settingsState, next);
      },
      getPaper(paperId: string) {
        fetchedPaperIds.push(paperId);
        return paperMap.get(paperId) ?? null;
      },
    };

    const vault = createNoteVault({ noteStore, store } as any);
    assert.equal(vault.getSettings().dir, vaultDir);
    await vault.updateSettings({ dir: vaultDir });
    assert.equal(loadCalls, 0);
    assert.ok(loadSettingsCalls >= 2);

    noteStore.createNote({
      paperId: 'global-notes',
      type: 'standalone',
      title: 'Selective Hydrate',
      contentJson: {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'See ' },
              { type: 'paperReference', attrs: { paperId: 'p-ref', label: 'Referenced Paper' } },
            ],
          },
        ],
      },
      content: '',
    });

    const stats = await vault.syncNow();
    assert.equal(stats.exported, 1);
    assert.equal(loadCalls, 0, 'syncVaultFlow must not hydrate full library via store.load()');
    assert.deepEqual(fetchedPaperIds, ['p-ref'], 'syncVaultFlow must fetch only note-referenced paperIds');
    const md = readFileSync(path.join(vaultDir, 'Selective Hydrate.md'), 'utf8');
    assert.ok(md.includes('Referenced Paper'));
  } finally {
    noteStore.close();
    cleanupDir(dir);
  }
});

test('A-P1-8: ipcCommandRegistry memoizes assertSupportedSchema once per command', () => {
  const command = 'app_settings_get';
  const cacheKey = `${command}:args`;
  validatedCommandSchemas.delete(cacheKey);
  assert.equal(validatedCommandSchemas.has(cacheKey), false);

  assert.equal(validateIpcArgs(command, {}), true);
  assert.equal(validatedCommandSchemas.has(cacheKey), true);

  // Even if we inspect property access count on the static schema object, subsequent calls do not re-traverse schema validation
  let typeReads = 0;
  const originalSchema = COMMAND_SCHEMAS[command].args;
  const trackedSchema = new Proxy(originalSchema, {
    get(target, prop, receiver) {
      if (prop === 'additionalProperties') typeReads += 1;
      return Reflect.get(target, prop, receiver);
    },
  });
  COMMAND_SCHEMAS[command].args = trackedSchema;
  try {
    // First call after clearing cache validates schema + validates args
    validatedCommandSchemas.delete(cacheKey);
    validateIpcArgs(command, {});
    const readsOnFirstCall = typeReads;

    // Second call skips assertSupportedSchema and only runs validateValue
    typeReads = 0;
    validateIpcArgs(command, {});
    const readsOnSecondCall = typeReads;
    assert.ok(
      readsOnSecondCall < readsOnFirstCall,
      `expected memoized schema check to perform fewer schema reads (${readsOnSecondCall} vs ${readsOnFirstCall})`,
    );
  } finally {
    COMMAND_SCHEMAS[command].args = originalSchema;
    validatedCommandSchemas.delete(cacheKey);
  }
});

// ============================================================================
// A-P2-2: noteStore PRAGMAs & transactional createFolder
// ============================================================================

test('A-P2-2: noteStore sets aligned PRAGMAs and runs createFolder atomically in a transaction', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'paperquay-p3-ns-'));
  const dbPath = path.join(dir, 'paperquay-notes.sqlite');
  const executedPragmas: string[] = [];
  const originalExec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function patchedExec(sql: string) {
    if (/^\s*PRAGMA\s+/i.test(String(sql))) {
      executedPragmas.push(String(sql).trim());
    }
    return Reflect.apply(originalExec, this, [sql]);
  };
  let noteStore: any;
  try {
    noteStore = createNoteStore({ dataDir: dir, notesDatabasePath: dbPath });
  } finally {
    DatabaseSync.prototype.exec = originalExec;
  }

  try {
    assert.ok(executedPragmas.some((sql) => /PRAGMA\s+journal_mode\s*=\s*WAL/i.test(sql)));
    assert.ok(executedPragmas.some((sql) => /PRAGMA\s+synchronous\s*=\s*NORMAL/i.test(sql)));
    assert.ok(executedPragmas.some((sql) => /PRAGMA\s+temp_store\s*=\s*MEMORY/i.test(sql)));
    assert.ok(executedPragmas.some((sql) => /PRAGMA\s+cache_size\s*=\s*-32768/i.test(sql)));
    assert.ok(executedPragmas.some((sql) => /PRAGMA\s+foreign_keys\s*=\s*ON/i.test(sql)));

    const probe = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(String((probe.prepare('PRAGMA journal_mode').get() as any)?.journal_mode).toLowerCase(), 'wal');
    } finally {
      probe.close();
    }

    const rootFolder = noteStore.createFolder({ name: 'Root' });
    const child1 = noteStore.createFolder({ name: 'Child 1', parentId: rootFolder.id });
    const child2 = noteStore.createFolder({ name: 'Child 2', parentId: rootFolder.id });
    assert.equal(child1.sortOrder, 1);
    assert.equal(child2.sortOrder, 2);

    assert.throws(
      () => noteStore.createFolder({ name: 'Orphan', parentId: 'non-existent-parent' }),
      /Parent folder does not exist/,
    );
    // Verify createFolder source uses withTransaction(db, ...)
    const noteStoreSource = readFileSync(new URL('../electron/backend/noteStore.cjs', import.meta.url), 'utf8');
    const createFolderBlock = noteStoreSource.slice(
      noteStoreSource.indexOf('function createFolder(request)'),
      noteStoreSource.indexOf('function renameFolder(request)'),
    );
    assert.match(createFolderBlock, /withTransaction\(db,/);
  } finally {
    noteStore.close();
    cleanupDir(dir);
  }
});

// ============================================================================
// A-P1-8 & A-P2-3: electron/main.cjs window geometry, async post-show MCP refresh, force-quit DB close
// ============================================================================

function runMainInVm({
  dataDir,
  resourcesPath = '',
  shouldPrepare = false,
  screenWorkArea = { x: 0, y: 0, width: 1920, height: 1080 },
  backendOverrides = {},
  backendInstance,
  scheduledTimers,
}: {
  dataDir: string;
  resourcesPath?: string;
  shouldPrepare?: boolean;
  screenWorkArea?: { x: number; y: number; width: number; height: number };
  backendOverrides?: Record<string, any>;
  backendInstance?: Record<string, any>;
  scheduledTimers?: Array<{ fn: () => void; ms: number }>;
}) {
  const appListeners = new Map<string, (...args: any[]) => void>();
  const windows: any[] = [];
  const exitCalls: number[] = [];
  let resolveReady!: () => void;
  const readyPromise = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });

  class FakeWindow {
    options: any;
    onceHandlers = new Map<string, (...args: any[]) => void>();
    onHandlers = new Map<string, Array<(...args: any[]) => void>>();
    bounds: { x: number; y: number; width: number; height: number };
    maximized = false;
    shown = false;
    webContents = {
      id: 1,
      on() {},
      setWindowOpenHandler() {},
      send() {},
      loadURL: async () => {},
      loadFile: async () => {},
    };
    constructor(options: any) {
      this.options = options;
      this.bounds = {
        x: options.x ?? 100,
        y: options.y ?? 100,
        width: options.width,
        height: options.height,
      };
      windows.push(this);
    }
    static getAllWindows() {
      return windows;
    }
    static fromWebContents() {
      return windows[0] ?? null;
    }
    once(event: string, fn: (...args: any[]) => void) {
      this.onceHandlers.set(event, fn);
    }
    on(event: string, fn: (...args: any[]) => void) {
      const list = this.onHandlers.get(event) ?? [];
      list.push(fn);
      this.onHandlers.set(event, list);
    }
    emit(event: string) {
      for (const fn of this.onHandlers.get(event) ?? []) fn();
    }
    show() {
      this.shown = true;
    }
    maximize() {
      this.maximized = true;
    }
    isMaximized() {
      return this.maximized;
    }
    isMinimized() {
      return false;
    }
    isDestroyed() {
      return false;
    }
    getNormalBounds() {
      return { ...this.bounds };
    }
    getBounds() {
      return { ...this.bounds };
    }
  }

  const backend = backendInstance ?? {
    pathPolicy: { isPdfPathAllowed: () => false },
    invoke: async () => ({}),
    close() {},
    shutdown: async () => ({ drained: true }),
    ...backendOverrides,
  };

  const modules: Record<string, any> = {
    electron: {
      app: {
        isPackaged: true,
        requestSingleInstanceLock: () => true,
        whenReady: () => readyPromise,
        on(event: string, fn: (...args: any[]) => void) {
          appListeners.set(event, fn);
        },
        getPath: () => path.dirname(dataDir),
        setAppUserModelId() {},
        quit() {},
        exit(code: number) {
          exitCalls.push(code);
        },
      },
      BrowserWindow: FakeWindow,
      ipcMain: { handle() {}, on() {} },
      clipboard: { readText: () => '', writeText() {} },
      shell: { openExternal() {} },
      dialog: { showErrorBox() {}, showMessageBox: async () => ({ response: 1 }) },
      session: { defaultSession: {} },
      screen: {
        getDisplayMatching: () => ({ workArea: screenWorkArea }),
      },
    },
    'node:fs': fs,
    'node:path': path,
    './backend.cjs': { createBackend: () => backend },
    './backend/libraryStore.cjs': {
      createAppPaths: () => ({
        userDataDir: path.dirname(dataDir),
        dataDir,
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
    './backend/desktopRunMarker.cjs': { writeDesktopRunMarker() {}, removeDesktopRunMarker() {} },
    './backend/externalWriteWatch.cjs': { createExternalWriteWatcher: () => ({ close() {} }) },
    './backend/mcpClientConfig.cjs': { shouldPrepareMcpRuntime: () => shouldPrepare },
    './backend/backupImport.cjs': {
      applyPendingBackupRestore: async () => ({}),
      repairRestoredBackupPaths: async () => {},
      cleanupOrphanBackupImports: async () => {},
      getRendererRestorePayload: () => null,
    },
    './backend/backupExport.cjs': { cleanupOrphanBackupStages: async () => {} },
    './localPdfProtocol.cjs': { registerLocalPdfProtocol() {}, registerLocalPdfProtocolScheme() {} },
  };

  const sandboxProcess = Object.create(process, {
    resourcesPath: { value: resourcesPath, configurable: true },
  });

  const sandbox: Record<string, any> = {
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
    process: sandboxProcess,
    console,
    setTimeout(fn: () => void, ms: number) {
      if (scheduledTimers) {
        const handle = { cleared: false, unref() {} };
        scheduledTimers.push({
          fn: () => {
            if (!handle.cleared) fn();
          },
          ms,
        });
        return handle;
      }
      return setTimeout(fn as any, ms);
    },
    clearTimeout(handle: any) {
      if (handle && typeof handle === 'object' && 'cleared' in handle) {
        handle.cleared = true;
        return;
      }
      clearTimeout(handle);
    },
    Buffer,
    URL,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  new vm.Script(mainSource, { filename: 'electron/main.cjs' }).runInContext(sandbox);

  return {
    async ready() {
      resolveReady();
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    },
    windows,
    appListeners,
    exitCalls,
  };
}

test('A-P2-3 & A-P1-8: main.cjs restores valid window-state, rejects off-screen/corrupt state, schedules async MCP runtime copy after ready-to-show, and sync-closes DBs on force-quit', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'paperquay-p3-main-'));
  try {
    // 1. Valid saved geometry + isMaximized restored, plus post-show async MCP runtime copy
    const dataDir1 = path.join(root, 'case1', 'data');
    const resourcesDir = path.join(root, 'resources');
    mkdirSync(path.join(dataDir1, '.settings'), { recursive: true });
    mkdirSync(path.join(resourcesDir, 'paperquay-mcp'), { recursive: true });
    writeFileSync(path.join(resourcesDir, 'paperquay-mcp', 'server.cjs'), '// mcp server', 'utf8');
    writeFileSync(path.join(resourcesDir, 'paperquay-mcp', 'bundle-manifest.json'), '{"v":1}', 'utf8');
    writeFileSync(
      path.join(dataDir1, '.settings', 'window-state.json'),
      JSON.stringify({ x: 120, y: 80, width: 1280, height: 820, isMaximized: true }),
      'utf8',
    );

    const h1 = runMainInVm({ dataDir: dataDir1, resourcesPath: resourcesDir, shouldPrepare: true });
    await h1.ready();
    assert.equal(h1.windows.length, 1);
    assert.equal(h1.windows[0].options.x, 120);
    assert.equal(h1.windows[0].options.y, 80);
    assert.equal(h1.windows[0].options.width, 1280);
    assert.equal(h1.windows[0].options.height, 820);
    // MCP runtime must NOT be copied synchronously before ready-to-show
    assert.equal(existsSync(path.join(dataDir1, 'mcp-runtime', 'server.cjs')), false);

    // Trigger ready-to-show: window maximizes, shows, and schedules async copy
    h1.windows[0].onceHandlers.get('ready-to-show')?.();
    assert.equal(h1.windows[0].shown, true);
    assert.equal(h1.windows[0].maximized, true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(existsSync(path.join(dataDir1, 'mcp-runtime', 'server.cjs')), true);

    // Resize & close persists updated geometry to window-state.json
    h1.windows[0].maximized = false;
    h1.windows[0].bounds = { x: 240, y: 140, width: 1180, height: 780 };
    h1.windows[0].emit('close');
    const persisted = JSON.parse(readFileSync(path.join(dataDir1, '.settings', 'window-state.json'), 'utf8'));
    assert.deepEqual(persisted, { x: 240, y: 140, width: 1180, height: 780, isMaximized: false });

    // 2. Off-screen window-state falls back to 1440x920
    const dataDir2 = path.join(root, 'case2', 'data');
    mkdirSync(path.join(dataDir2, '.settings'), { recursive: true });
    writeFileSync(
      path.join(dataDir2, '.settings', 'window-state.json'),
      JSON.stringify({ x: 9999, y: 9999, width: 1200, height: 800, isMaximized: false }),
      'utf8',
    );
    const h2 = runMainInVm({ dataDir: dataDir2 });
    await h2.ready();
    assert.equal(h2.windows[0].options.width, 1440);
    assert.equal(h2.windows[0].options.height, 920);
    assert.equal(h2.windows[0].options.x, undefined);

    // 3. Corrupt JSON falls back to 1440x920
    const dataDir3 = path.join(root, 'case3', 'data');
    mkdirSync(path.join(dataDir3, '.settings'), { recursive: true });
    writeFileSync(path.join(dataDir3, '.settings', 'window-state.json'), '{not-valid-json', 'utf8');
    const h3 = runMainInVm({ dataDir: dataDir3 });
    await h3.ready();
    assert.equal(h3.windows[0].options.width, 1440);
    assert.equal(h3.windows[0].options.height, 920);

    // 4. Force-quit 3000ms timer invokes synchronous DB close before app.exit(0)
    const dataDir4 = path.join(root, 'case4', 'data');
    mkdirSync(dataDir4, { recursive: true });
    const events: string[] = [];
    const timers: Array<{ fn: () => void; ms: number }> = [];
    const h4 = runMainInVm({
      dataDir: dataDir4,
      scheduledTimers: timers,
      backendOverrides: {
        shutdown: () => new Promise(() => {}), // hangs indefinitely
        close: () => events.push('backend.close'),
        closeDatabasesSync: () => events.push('backend.closeDatabasesSync'),
      },
    });
    await h4.ready();
    const beforeQuit = h4.appListeners.get('before-quit');
    assert.equal(typeof beforeQuit, 'function');
    beforeQuit?.({ preventDefault() {} });

    const forceTimer = timers.find((t) => t.ms === 3000);
    assert.ok(forceTimer, '3000ms force-exit timer must be scheduled');
    forceTimer.fn();
    assert.deepEqual(events, ['backend.close', 'backend.closeDatabasesSync']);
    assert.deepEqual(h4.exitCalls, [0]);
  } finally {
    cleanupDir(root);
  }
});

test('P1-07: real createBackend() exports idempotent closeDatabasesSync() and force-quit closes SQLite DBs even when comparisonMatrixStore.close() never resolves', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'paperquay-p1-07-'));
  const prevRagInprocess = process.env.PAPERQUAY_RAG_INPROCESS;
  const prevDisableCal = process.env.PAPERQUAY_DISABLE_MINERU_CALIBRATION;
  process.env.PAPERQUAY_RAG_INPROCESS = '1';
  process.env.PAPERQUAY_DISABLE_MINERU_CALIBRATION = '1';
  let capturedRagStore: { close?: () => void } | null = null;
  let capturedFaultRagStore: { close?: () => void } | null = null;
  let realBackend2: Record<string, any> | null = null;
  let faultBackend: Record<string, any> | null = null;

  try {
    // 1. Assert real createBackend() export shape directly.
    const realRoot1 = path.join(root, 'real-shape');
    mkdirSync(realRoot1, { recursive: true });
    const realBackend1 = createBackend({
      app: {
        getPath: () => realRoot1,
        getVersion: () => '0.0.0-test',
        isPackaged: false,
        getAppPath: () => process.cwd(),
      },
    });
    assert.equal(typeof realBackend1.closeDatabasesSync, 'function');
    await realBackend1.close();
    // Idempotent second invocation must not throw.
    realBackend1.closeDatabasesSync();

    // 2. Real createBackend() loaded with hung comparisonMatrixStore.close() wired into real main.cjs force-quit timer.
    const backendRequire = createRequire(path.resolve('electron', 'backend.cjs'));
    const realMatrixMod = backendRequire('./backend/comparisonMatrixStore.cjs');
    const realLibraryStoreMod = backendRequire('./backend/libraryStore.cjs');
    const realNoteStoreMod = backendRequire('./backend/noteStore.cjs');
    const realRagStoreMod = backendRequire('./backend/ragStore.cjs');

    let libraryCloseCalls = 0;
    let noteCloseCalls = 0;
    let matrixCloseCalls = 0;

    function loadInstrumentedBackendModule(options: { throwOnNoteClose?: boolean } = {}) {
      const mod = { exports: {} as Record<string, any> };
      const sandbox: Record<string, any> = {
        require(specifier: string) {
          if (specifier === './backend/comparisonMatrixStore.cjs') {
            return {
              ...realMatrixMod,
              createComparisonMatrixStore(ctx: any) {
                const realStore = realMatrixMod.createComparisonMatrixStore(ctx);
                return {
                  ...realStore,
                  close() {
                    matrixCloseCalls += 1;
                    return new Promise(() => {}); // never resolves
                  },
                };
              },
            };
          }
          if (specifier === './backend/libraryStore.cjs') {
            return {
              ...realLibraryStoreMod,
              createLibraryStore(appPaths: any) {
                const store = realLibraryStoreMod.createLibraryStore(appPaths);
                const origClose = store.close.bind(store);
                store.close = () => {
                  libraryCloseCalls += 1;
                  return origClose();
                };
                return store;
              },
            };
          }
          if (specifier === './backend/noteStore.cjs') {
            return {
              ...realNoteStoreMod,
              createNoteStore(appPaths: any) {
                const noteStore = realNoteStoreMod.createNoteStore(appPaths);
                const origClose = noteStore.close.bind(noteStore);
                noteStore.close = () => {
                  noteCloseCalls += 1;
                  if (options.throwOnNoteClose) {
                    origClose();
                    throw new Error('simulated noteStore.close failure');
                  }
                  return origClose();
                };
                return noteStore;
              },
            };
          }
          if (specifier === './backend/ragStore.cjs') {
            return {
              ...realRagStoreMod,
              createRagStore(appPaths: any, opts: any) {
                const rag = realRagStoreMod.createRagStore(appPaths, opts);
                if (options.throwOnNoteClose) {
                  capturedFaultRagStore = rag;
                } else {
                  capturedRagStore = rag;
                }
                return rag;
              },
            };
          }
          return backendRequire(specifier);
        },
        module: mod,
        exports: mod.exports,
        __dirname: path.resolve('electron'),
        __filename: path.resolve('electron', 'backend.cjs'),
        process,
        console,
        setTimeout,
        clearTimeout,
        Buffer,
        URL,
      };
      sandbox.globalThis = sandbox;
      vm.createContext(sandbox);
      new vm.Script(backendSource, { filename: 'electron/backend.cjs' }).runInContext(sandbox);
      return mod.exports;
    }

    const instrumented = loadInstrumentedBackendModule();
    const realRoot2 = path.join(root, 'hung-matrix');
    mkdirSync(realRoot2, { recursive: true });
    realBackend2 = instrumented.createBackend({
      app: {
        getPath: () => realRoot2,
        getVersion: () => '0.0.0-test',
        isPackaged: false,
        getAppPath: () => process.cwd(),
      },
    });
    assert.equal(typeof realBackend2.closeDatabasesSync, 'function');

    const timers: Array<{ fn: () => void; ms: number }> = [];
    const mainHarness = runMainInVm({
      dataDir: realBackend2.appPaths.dataDir,
      backendInstance: realBackend2,
      scheduledTimers: timers,
    });
    await mainHarness.ready();

    // Trigger before-quit -> shutdown() -> closeBackend() -> hung comparisonMatrixStore.close().
    const beforeQuit = mainHarness.appListeners.get('before-quit');
    assert.equal(typeof beforeQuit, 'function');
    beforeQuit?.({ preventDefault() {} });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(matrixCloseCalls, 1, 'closeBackend must have called comparisonMatrixStore.close()');
    assert.equal(noteCloseCalls, 0, 'noteStore must still be open while comparisonMatrixStore.close() hangs');
    assert.equal(libraryCloseCalls, 0, 'library store must still be open while comparisonMatrixStore.close() hangs');
    // Live queries still succeed before force-quit timer fires.
    assert.ok(await realBackend2.invoke('notes_list', {}));
    assert.ok(await realBackend2.invoke('library_init', {}));

    // Fire 3000ms force-quit timer -> main.cjs invokes backend.closeDatabasesSync() before app.exit(0).
    const forceTimer = timers.find((t) => t.ms === 3000);
    assert.ok(forceTimer, '3000ms force-exit timer must be scheduled');
    forceTimer.fn();

    assert.equal(noteCloseCalls, 1, 'force-quit must synchronously close noteStore');
    assert.equal(libraryCloseCalls, 1, 'force-quit must synchronously close library store');
    assert.deepEqual(mainHarness.exitCalls, [0]);

    // Real SQLite handles are actually closed now.
    await assert.rejects(realBackend2.invoke('notes_list', {}));
    await assert.rejects(realBackend2.invoke('library_init', {}));

    // Second invocation is idempotent (no duplicate close calls).
    realBackend2.closeDatabasesSync();
    assert.equal(noteCloseCalls, 1);
    assert.equal(libraryCloseCalls, 1);

    // 3. Fault isolation: error in noteStore.close() must not prevent store.close() from running.
    libraryCloseCalls = 0;
    noteCloseCalls = 0;
    const faultInstrumented = loadInstrumentedBackendModule({ throwOnNoteClose: true });
    const realRoot3 = path.join(root, 'fault-isolation');
    mkdirSync(realRoot3, { recursive: true });
    faultBackend = faultInstrumented.createBackend({
      app: {
        getPath: () => realRoot3,
        getVersion: () => '0.0.0-test',
        isPackaged: false,
        getAppPath: () => process.cwd(),
      },
    });
    assert.doesNotThrow(() => faultBackend!.closeDatabasesSync());
    assert.equal(noteCloseCalls, 1);
    assert.equal(libraryCloseCalls, 1, 'store.close() must still execute when noteStore.close() throws');
  } finally {
    try { realBackend2?.closeDatabasesSync?.(); } catch {}
    try { faultBackend?.closeDatabasesSync?.(); } catch {}
    try { capturedRagStore?.close?.(); } catch {}
    try { capturedFaultRagStore?.close?.(); } catch {}
    if (prevRagInprocess === undefined) delete process.env.PAPERQUAY_RAG_INPROCESS;
    else process.env.PAPERQUAY_RAG_INPROCESS = prevRagInprocess;
    if (prevDisableCal === undefined) delete process.env.PAPERQUAY_DISABLE_MINERU_CALIBRATION;
    else process.env.PAPERQUAY_DISABLE_MINERU_CALIBRATION = prevDisableCal;
    cleanupDir(root);
  }
});
