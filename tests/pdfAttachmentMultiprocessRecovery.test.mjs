import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createAppPaths, createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const {
  previewAttachmentChange,
  commitAttachmentChange,
  recoverAttachmentChanges,
  libraryIdFor,
} = require('../electron/backend/pdfAttachmentLifecycle.cjs');
const { runBackupExport } = require('../electron/backend/backupExport.cjs');
const { stageBackupImport, applyPendingBackupRestore } = require('../electron/backend/backupImport.cjs');
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { PDFDocument } = require('pdf-lib');

const WORK_ROOT = path.resolve(process.cwd(), '.tmp-work', 'lifecycle-20261229');

/**
 * Create an isolated workspace directory inside `.tmp-work/lifecycle-20261229/`
 * with LIFO-safe cleanup that always closes SQLite stores before deleting files.
 * @param {any} t
 * @param {string} prefix
 */
async function createIsolatedWorkspace(t, prefix) {
  await fs.mkdir(WORK_ROOT, { recursive: true });
  const root = await fs.mkdtemp(path.join(WORK_ROOT, `${prefix}-`));
  /** @type {Set<any>} */
  const stores = new Set();
  const trackStore = (/** @type {any} */ store) => {
    stores.add(store);
    return store;
  };
  const closeStore = (/** @type {any} */ store) => {
    if (!store) return;
    stores.delete(store);
    try { store.close(); } catch {}
  };
  t.after(async () => {
    for (const store of Array.from(stores)) {
      try { store.close(); } catch {}
    }
    stores.clear();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  });
  return { root, trackStore, closeStore };
}

/**
 * Create a valid PDF with optional padding to guarantee multi-chunk streaming.
 * @param {string} filePath
 * @param {number} [pages]
 * @param {number} [padBytes]
 */
async function writePdfFile(filePath, pages = 1, padBytes = 0) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i += 1) {
    const page = doc.addPage();
    page.drawText(`Page ${i + 1} - ${path.basename(filePath)}`);
  }
  if (padBytes > 0) {
    doc.setSubject('X'.repeat(padBytes));
  }
  const bytes = await doc.save();
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, bytes);
  return Buffer.from(bytes);
}

/**
 * Create a fresh isolated library store + appPaths under `root`.
 * @param {string} root
 * @param {(s: any) => any} trackStore
 */
function setupLibrary(root, trackStore) {
  const appPaths = createAppPaths({ getPath: () => root });
  const storageDir = path.join(root, 'managed-storage');
  mkdirSync(storageDir, { recursive: true });
  const store = trackStore(createLibraryStore(appPaths));
  const library = store.load();
  library.settings.storageDir = storageDir;
  store.save(library);
  return { appPaths, storageDir, store };
}

/**
 * @param {any} context
 * @param {Record<string, any>} request
 * @param {string} [requestId]
 */
async function prepareCommit(context, request, requestId = crypto.randomUUID()) {
  const preview = await previewAttachmentChange(context, request);
  assert.deepEqual(preview.blockedReasons, [], `Unexpected blockedReasons: ${preview.blockedReasons.join(',')}`);
  return {
    ...request,
    previewVersion: preview.previewVersion,
    expectedUpdatedAt: preview.expectedUpdatedAt,
    requestId,
  };
}

/**
 * Spawn a real child Node process that executes `commitAttachmentChange` and hard-exits
 * (`process.kill(process.pid, 'SIGKILL')`) at the specified fault injection point, or runs to completion.
 * @param {{
 *   root: string;
 *   input: Record<string, any>;
 *   faultPoint?: string | null;
 *   holdMs?: number;
 *   delayStartMs?: number;
 * }} spec
 * @returns {Promise<{ code: number | null; signal: string | null; stdout: string; stderr: string; parsed: any }>}
 */
function runLifecycleChild({ root, input, faultPoint = null, holdMs = 0, delayStartMs = 0 }) {
  const script = `
    'use strict';
    const { createAppPaths, createLibraryStore } = require(${JSON.stringify(path.resolve(process.cwd(), 'electron/backend/libraryStore.cjs'))});
    const { commitAttachmentChange } = require(${JSON.stringify(path.resolve(process.cwd(), 'electron/backend/pdfAttachmentLifecycle.cjs'))});
    const payload = JSON.parse(process.env.PQ_CHILD_PAYLOAD || '{}');
    (async () => {
      if (payload.delayStartMs > 0) {
        await new Promise((r) => setTimeout(r, payload.delayStartMs));
      }
      const appPaths = createAppPaths({ getPath: () => payload.root });
      const store = createLibraryStore(appPaths);
      const context = {
        appPaths,
        store,
        _faultHook: async (point, details) => {
          if (payload.faultPoint && point === payload.faultPoint) {
            process.stdout.write(JSON.stringify({ reached: point, details }) + '\\n');
            if (payload.holdMs > 0) {
              await new Promise((r) => setTimeout(r, payload.holdMs));
            }
            process.kill(process.pid, 'SIGKILL');
          }
        },
      };
      try {
        const result = await commitAttachmentChange(context, payload.input);
        process.stdout.write(JSON.stringify({ ok: true, result }) + '\\n');
      } catch (error) {
        process.stdout.write(JSON.stringify({ ok: false, code: (error && error.code) || null, message: (error && error.message) || String(error) }) + '\\n');
      } finally {
        try { store.close(); } catch {}
      }
      process.exit(0);
    })();
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PQ_CHILD_PAYLOAD: JSON.stringify({ root, input, faultPoint, holdMs, delayStartMs }),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
      let parsed = null;
      if (lines.length > 0) {
        try { parsed = JSON.parse(lines[lines.length - 1]); } catch {}
      }
      resolve({ code, signal, stdout, stderr, parsed });
    });
  });
}

test('real child-process SIGKILL crashes across stage/publish/commit/quarantine points recover cleanly with zero absolute paths in recovery_json v2', async (t) => {
  const { root, trackStore, closeStore } = await createIsolatedWorkspace(t, 'mp-crash-points');
  const { appPaths, storageDir, store: initialStore } = setupLibrary(root, trackStore);
  const library = initialStore.load();
  library.papers.push({ id: 'p-crash', title: 'Crash Matrix Paper', attachments: [], importedAt: 1, updatedAt: 1 });
  initialStore.save(library);
  const context = { appPaths, store: initialStore };

  // Write a >300 KiB PDF so streamCopyToHandle writes at least one full chunk before mid-stage-copy SIGKILL.
  const src1 = path.join(root, 'source-large.pdf');
  await writePdfFile(src1, 2, 320 * 1024);

  // Place an unrelated pre-existing file and an unrelated `.part` file in storageDir to prove recovery never touches them.
  const unrelatedPdf = path.join(storageDir, 'unrelated-keep.pdf');
  const unrelatedPart = path.join(storageDir, '.pq-other-op.part');
  await fs.writeFile(unrelatedPdf, '%PDF-1.7\nkeep-me\n');
  await fs.writeFile(unrelatedPart, 'concurrent-other-part');

  // Points 1-4: crashes during attach-original before DB commit.
  for (const faultPoint of [
    'before-stage-create',
    'mid-stage-copy',
    'after-stage-copy-before-publish',
    'after-publish-before-db-commit',
  ]) {
    const req = await prepareCommit(context, { paperId: 'p-crash', action: 'attach-original', sourcePath: src1 });
    closeStore(context.store);
    const crash = await runLifecycleChild({ root, input: req, faultPoint });
    assert.equal(crash.parsed?.reached, faultPoint, `Child did not reach ${faultPoint}: stdout=${crash.stdout} stderr=${crash.stderr}`);

    const reopened = trackStore(createLibraryStore(appPaths));
    const db = reopened.getDatabase();
    const row = db.prepare('SELECT status, recovery_json FROM pdf_change_operations WHERE request_id=?').get(req.requestId);
    assert.equal(row.status, 'preparing', `${faultPoint} should leave preparing row before recovery`);
    // Verify recovery_json v2 has zero raw absolute paths and has stagingIno/stagingDev when past create.
    assert.ok(!row.recovery_json.includes(root), `${faultPoint} recovery_json leaked root path: ${row.recovery_json}`);
    assert.ok(!row.recovery_json.includes(storageDir), `${faultPoint} recovery_json leaked storageDir: ${row.recovery_json}`);
    assert.ok(!/[a-zA-Z]:[\\/]/.test(row.recovery_json), `${faultPoint} recovery_json leaked Windows path: ${row.recovery_json}`);
    const parsedRecovery = JSON.parse(row.recovery_json);
    assert.equal(parsedRecovery.schemaVersion, 2);
    assert.equal(parsedRecovery.libraryId, libraryIdFor(appPaths));
    if (faultPoint === 'mid-stage-copy') {
      assert.ok(parsedRecovery.copy.stagingIno, 'mid-stage-copy must checkpoint stagingIno before writing bytes');
      assert.ok(parsedRecovery.copy.stagingDev, 'mid-stage-copy must checkpoint stagingDev before writing bytes');
      assert.equal(existsSync(path.join(storageDir, parsedRecovery.copy.tempName)), true, 'mid-stage-copy should leave orphan .part on disk before recovery');
    }

    await recoverAttachmentChanges({ appPaths, store: reopened });
    assert.equal(db.prepare('SELECT * FROM pdf_change_operations WHERE request_id=?').get(req.requestId), undefined);
    const remainingFiles = (await fs.readdir(storageDir)).sort();
    assert.deepEqual(remainingFiles, ['.pq-other-op.part', 'unrelated-keep.pdf']);
    assert.equal(reopened.getPaper('p-crash').primaryAttachmentId, null);
    context.store = reopened;
  }

  // Now commit attach-original cleanly so we can test points 5 & 6 (post-commit & post-quarantine crash on remove+deleteFile).
  const addReq = await prepareCommit(context, { paperId: 'p-crash', action: 'attach-original', sourcePath: src1 });
  const added = await commitAttachmentChange(context, addReq);
  assert.ok(added.primaryAttachmentId);
  const managedFile = added.attachments[0].storedPath;
  assert.equal(existsSync(managedFile), true);

  // Point 5: Crash after SQLite commit, before finish/quarantine.
  const delReq1 = await prepareCommit(context, {
    paperId: 'p-crash', action: 'remove', attachmentId: added.primaryAttachmentId, deleteFile: true,
  });
  closeStore(context.store);
  const crash5 = await runLifecycleChild({ root, input: delReq1, faultPoint: 'after-db-commit-before-finish' });
  assert.equal(crash5.parsed?.reached, 'after-db-commit-before-finish');

  const store5 = trackStore(createLibraryStore(appPaths));
  assert.equal(store5.getPaper('p-crash').primaryAttachmentId, null);
  assert.equal(existsSync(managedFile), true, 'File should still exist before recovery finishes post-commit cleanup');
  await recoverAttachmentChanges({ appPaths, store: store5 });
  assert.equal(existsSync(managedFile), false, 'Recovery must finish deleting file after post-commit crash');
  const replayed5 = await commitAttachmentChange({ appPaths, store: store5 }, delReq1);
  assert.equal(replayed5.deletedFile, true);
  assert.equal(
    store5.getDatabase().prepare('SELECT recovery_json FROM pdf_change_operations WHERE request_id=?').get(delReq1.requestId).recovery_json,
    '{}',
  );

  // Point 6: Re-attach, then crash AFTER quarantine before unlink.
  const src2 = path.join(root, 'source-2.pdf');
  await writePdfFile(src2, 1);
  const addReq2 = await prepareCommit({ appPaths, store: store5 }, { paperId: 'p-crash', action: 'attach-original', sourcePath: src2 });
  const added2 = await commitAttachmentChange({ appPaths, store: store5 }, addReq2);
  const managedFile2 = added2.attachments[0].storedPath;
  const delReq2 = await prepareCommit({ appPaths, store: store5 }, {
    paperId: 'p-crash', action: 'remove', attachmentId: added2.primaryAttachmentId, deleteFile: true,
  });
  closeStore(store5);
  const crash6 = await runLifecycleChild({ root, input: delReq2, faultPoint: 'after-quarantine-before-unlink' });
  assert.equal(crash6.parsed?.reached, 'after-quarantine-before-unlink');

  const store6 = trackStore(createLibraryStore(appPaths));
  await recoverAttachmentChanges({ appPaths, store: store6 });
  assert.equal(existsSync(managedFile2), false);
  const remainingAfter6 = (await fs.readdir(storageDir)).sort();
  assert.deepEqual(remainingAfter6, ['.pq-other-op.part', 'unrelated-keep.pdf']);
  const replayed6 = await commitAttachmentChange({ appPaths, store: store6 }, delReq2);
  assert.equal(replayed6.deletedFile, true);
});

test('non-hardlink fallback (EXDEV/EPERM) handles publish & quarantine, and Windows EBUSY yields CLEANUP_PENDING retried on recovery', async (t) => {
  const { root, trackStore } = await createIsolatedWorkspace(t, 'mp-nonhardlink-ebusy');
  const { appPaths, storageDir, store } = setupLibrary(root, trackStore);
  const library = store.load();
  library.papers.push({ id: 'p-fb', title: 'Fallback Paper', attachments: [], importedAt: 1, updatedAt: 1 });
  store.save(library);

  const src1 = path.join(root, 'fallback-1.pdf');
  const bytes1 = await writePdfFile(src1, 2);

  // Inject EXDEV on link to exercise exclusive `wx` copy + fsync + SHA-256 verify + unlink .part.
  let linkCalls = 0;
  const exdevCtx = {
    appPaths,
    store,
    _fs: {
      link: async () => {
        linkCalls += 1;
        throw Object.assign(new Error('cross-device link not permitted'), { code: 'EXDEV' });
      },
    },
  };
  const addReq = await prepareCommit(exdevCtx, { paperId: 'p-fb', action: 'attach-original', sourcePath: src1 });
  const added = await commitAttachmentChange(exdevCtx, addReq);
  assert.equal(linkCalls, 1);
  assert.equal(added.attachments.length, 1);
  const landedPath = added.attachments[0].storedPath;
  assert.deepEqual(await fs.readFile(landedPath), bytes1);
  assert.equal((await fs.readdir(storageDir)).some((name) => name.endsWith('.part')), false);

  // Non-hardlink quarantine (EXDEV -> rename) + Windows EBUSY on unlink -> CLEANUP_PENDING -> recovery completes deletion.
  let unlinkBlocked = true;
  const ebusyCtx = {
    appPaths,
    store,
    _fs: {
      link: async () => { throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' }); },
      unlink: async (/** @type {string} */ target) => {
        if (unlinkBlocked && target.endsWith('.removed')) {
          throw Object.assign(new Error('resource busy or locked'), { code: 'EBUSY' });
        }
        return fs.unlink(target);
      },
    },
  };
  const delReq = await prepareCommit(ebusyCtx, {
    paperId: 'p-fb', action: 'remove', attachmentId: added.primaryAttachmentId, deleteFile: true,
  });
  const pendingResult = await commitAttachmentChange(ebusyCtx, delReq);
  assert.equal(pendingResult.deletedFile, false);
  assert.ok(pendingResult.warnings.includes('CLEANUP_PENDING'));
  assert.ok(pendingResult.warnings.includes('EBUSY'));
  assert.equal(store.getPaper('p-fb').primaryAttachmentId, null, 'DB commit must remain effective even while cleanup is pending');
  assert.equal(existsSync(landedPath), false, 'Non-hardlink rename must have moved original file into quarantine');
  assert.equal((await fs.readdir(storageDir)).some((name) => name.endsWith('.removed')), true);

  // Release Windows lock and run recovery: quarantine must be unlinked and operation completed.
  unlinkBlocked = false;
  await recoverAttachmentChanges({ appPaths, store });
  assert.equal((await fs.readdir(storageDir)).length, 0);
  const completedReplay = await commitAttachmentChange({ appPaths, store }, delReq);
  assert.equal(completedReplay.deletedFile, true);
  assert.equal(
    store.getDatabase().prepare('SELECT status, recovery_json FROM pdf_change_operations WHERE request_id=?').get(delReq.requestId).status,
    'completed',
  );
});

test('two independent processes racing on same paper & shared file never throw SQLITE_CONSTRAINT_PRIMARYKEY and protect shared bytes', async (t) => {
  const { root, trackStore, closeStore } = await createIsolatedWorkspace(t, 'mp-race');
  const { appPaths, storageDir, store } = setupLibrary(root, trackStore);
  const library = store.load();
  library.papers.push(
    { id: 'p-race', title: 'Race Paper', attachments: [], importedAt: 1, updatedAt: 1 },
    { id: 'p-share-a', title: 'Shared A', attachments: [], importedAt: 1, updatedAt: 1 },
    { id: 'p-share-b', title: 'Shared B', attachments: [], importedAt: 1, updatedAt: 1 },
  );
  store.save(library);

  const srcA = path.join(root, 'race-a.pdf');
  const srcB = path.join(root, 'race-b.pdf');
  await writePdfFile(srcA, 1, 200 * 1024);
  await writePdfFile(srcB, 2, 200 * 1024);

  // Race 1: Two processes racing on SAME paper with SAME requestId + different params -> REQUEST_ID_CONFLICT (never SQLITE_CONSTRAINT_PRIMARYKEY).
  const reqSameIdA = await prepareCommit({ appPaths, store }, { paperId: 'p-race', action: 'attach-original', sourcePath: srcA }, 'shared-req-id');
  const reqSameIdB = await prepareCommit({ appPaths, store }, { paperId: 'p-race', action: 'attach-original', sourcePath: srcB }, 'shared-req-id');
  closeStore(store);

  const [r1, r2] = await Promise.all([
    runLifecycleChild({ root, input: reqSameIdA }),
    runLifecycleChild({ root, input: reqSameIdB, delayStartMs: 20 }),
  ]);
  const results1 = [r1.parsed, r2.parsed];
  for (const res of results1) {
    assert.ok(res, 'Child must output structured JSON result');
    assert.ok(!String(res.message || '').includes('SQLITE_CONSTRAINT_PRIMARYKEY'), `Unexpected raw SQLite PK error: ${JSON.stringify(res)}`);
  }
  assert.equal(results1.filter((r) => r.ok).length, 1, `Expected exactly 1 winner: ${JSON.stringify(results1)}`);
  const loser1 = results1.find((r) => !r.ok);
  assert.ok(['REQUEST_ID_CONFLICT', 'OPERATION_IN_PROGRESS', 'PAPER_CONFLICT'].includes(loser1.code), `Unexpected loser code: ${JSON.stringify(loser1)}`);

  // Race 2: Two processes racing on SAME paper with DIFFERENT requestIds while winner holds active lease -> deterministic OPERATION_IN_PROGRESS / PAPER_CONFLICT.
  const store2 = trackStore(createLibraryStore(appPaths));
  const currentPrimary = store2.getPaper('p-race').primaryAttachmentId;
  const srcC = path.join(root, 'race-c.pdf');
  const srcD = path.join(root, 'race-d.pdf');
  await writePdfFile(srcC, 3, 280 * 1024);
  await writePdfFile(srcD, 4, 280 * 1024);
  const replaceReq1 = await prepareCommit({ appPaths, store: store2 }, {
    paperId: 'p-race', action: 'replace', attachmentId: currentPrimary, sourcePath: srcC,
  });
  const replaceReq2 = await prepareCommit({ appPaths, store: store2 }, {
    paperId: 'p-race', action: 'replace', attachmentId: currentPrimary, sourcePath: srcD,
  });
  closeStore(store2);

  const [r3, r4] = await Promise.all([
    runLifecycleChild({ root, input: replaceReq1 }),
    runLifecycleChild({ root, input: replaceReq2 }),
  ]);
  const results2 = [r3.parsed, r4.parsed];
  for (const res of results2) {
    assert.ok(res);
    assert.ok(!String(res.message || '').includes('SQLITE_CONSTRAINT_PRIMARYKEY'));
  }
  assert.equal(results2.filter((r) => r.ok).length, 1, `Expected 1 winner in concurrent replace: ${JSON.stringify(results2)}`);
  const loser2 = results2.find((r) => !r.ok);
  assert.ok(['OPERATION_IN_PROGRESS', 'PAPER_CONFLICT', 'PREVIEW_CONFLICT'].includes(loser2.code), `Unexpected loser2 code: ${JSON.stringify(loser2)}`);

  // Race 3: Shared physical file between p-share-a and p-share-b -> deleteFile=true blocked, detach preserves bytes.
  const store3 = trackStore(createLibraryStore(appPaths));
  const sharedPath = path.join(storageDir, 'shared-by-two.pdf');
  const sharedBytes = await writePdfFile(sharedPath, 1);
  const sharedHash = crypto.createHash('sha256').update(sharedBytes).digest('hex');
  const lib3 = store3.load();
  const pa = lib3.papers.find((/** @type {any} */ p) => p.id === 'p-share-a');
  const pb = lib3.papers.find((/** @type {any} */ p) => p.id === 'p-share-b');
  pa.attachments.push({
    id: 'att-sa', paperId: 'p-share-a', kind: 'pdf', storedPath: sharedPath, fileName: 'shared-by-two.pdf',
    contentHash: sharedHash, fileSize: sharedBytes.length, ownership: 'managed', missing: false, createdAt: 1,
  });
  pb.attachments.push({
    id: 'att-sb', paperId: 'p-share-b', kind: 'pdf', storedPath: sharedPath, fileName: 'shared-by-two.pdf',
    contentHash: sharedHash, fileSize: sharedBytes.length, ownership: 'managed', missing: false, createdAt: 1,
  });
  store3.save(lib3);

  const previewDelA = await previewAttachmentChange({ appPaths, store: store3 }, {
    paperId: 'p-share-a', action: 'remove', attachmentId: 'att-sa', deleteFile: true,
  });
  assert.deepEqual(previewDelA.blockedReasons, ['SHARED_FILE_CANNOT_BE_DELETED']);
  const detachA = await prepareCommit({ appPaths, store: store3 }, {
    paperId: 'p-share-a', action: 'remove', attachmentId: 'att-sa', deleteFile: false,
  });
  await commitAttachmentChange({ appPaths, store: store3 }, detachA);
  assert.equal(existsSync(sharedPath), true, 'Detaching one owner must never delete shared physical file');
});

test('pending backup restore takes priority over operation-log reconciliation and blocks new commits', async (t) => {
  const { root, trackStore, closeStore } = await createIsolatedWorkspace(t, 'mp-backup-priority');
  const { appPaths, storageDir, store } = setupLibrary(root, trackStore);
  const notes = new DatabaseSync(appPaths.notesDatabasePath);
  notes.exec('CREATE TABLE notes(id TEXT); CREATE TABLE note_folders(id TEXT)');
  notes.close();

  const src1 = path.join(root, 'backup-src.pdf');
  await writePdfFile(src1, 1);
  const library = store.load();
  library.papers.push({ id: 'p-bk', title: 'Backup Priority Paper', attachments: [], importedAt: 1, updatedAt: 1 });
  store.save(library);

  const addReq = await prepareCommit({ appPaths, store }, { paperId: 'p-bk', action: 'attach-original', sourcePath: src1 });
  await commitAttachmentChange({ appPaths, store }, addReq);

  // Backdate managed PDF mtime so backupSources considers it stable.
  const stable = new Date(Date.now() - 30_000);
  const currentFile = store.getPaper('p-bk').attachments[0].storedPath;
  await fs.utimes(currentFile, stable, stable);

  const packagePath = path.join(root, 'snapshot.pqbackup');
  const password = 'backup-priority-password';
  await runBackupExport({ appPaths, store }, { destinationPath: packagePath, password, options: { includeRag: false } });

  // Simulate an interrupted preparing op + orphan .part left on disk before staging restore.
  const orphanPart = path.join(storageDir, '.pq-orphan-op.part');
  writeFileSync(orphanPart, 'partial-bytes');
  const orphanStat = await fs.lstat(orphanPart, { bigint: true });
  store.getDatabase().prepare(`INSERT INTO pdf_change_operations
    (request_id, operation_id, request_hash, status, recovery_json, created_at)
    VALUES ('stale-before-restore', 'orphan-op', 'h', 'preparing', ?, 1)`)
    .run(JSON.stringify({
      schemaVersion: 2,
      operationId: 'orphan-op',
      paperId: 'p-bk',
      libraryId: libraryIdFor(appPaths),
      pid: 0,
      copy: {
        rootKind: 'storage',
        tempName: '.pq-orphan-op.part',
        destName: 'never.pdf',
        stagingDev: String(orphanStat.dev),
        stagingIno: String(orphanStat.ino),
        phase: 'copying',
      },
    }));

  // Stage pending backup restore.
  const restoredStorageDir = path.join(root, 'restored-storage');
  await stageBackupImport(appPaths, {
    packagePath,
    password,
    targets: { libraryStorageDir: restoredStorageDir },
    authorizedTargets: [restoredStorageDir],
  });

  // While restore is pending:
  // 1) recoverAttachmentChanges MUST skip reconciliation (prioritize restore first!).
  const rec = await recoverAttachmentChanges({ appPaths, store });
  assert.deepEqual(rec, { skipped: true, reason: 'BACKUP_RESTORE_PENDING' });
  assert.equal(existsSync(orphanPart), true, 'Reconciliation must not mutate files while backup restore is pending');

  // 2) previewAttachmentChange MUST block with BACKUP_RESTORE_PENDING and commitAttachmentChange MUST reject.
  const src2 = path.join(root, 'blocked-during-restore.pdf');
  await writePdfFile(src2, 2);
  const blockedPreview = await previewAttachmentChange({ appPaths, store }, {
    paperId: 'p-bk', action: 'attach-version', sourcePath: src2,
  });
  assert.ok(blockedPreview.blockedReasons.includes('BACKUP_RESTORE_PENDING'));
  await assert.rejects(
    commitAttachmentChange({ appPaths, store }, {
      paperId: 'p-bk',
      action: 'attach-version',
      sourcePath: src2,
      previewVersion: blockedPreview.previewVersion,
      expectedUpdatedAt: blockedPreview.expectedUpdatedAt,
      requestId: crypto.randomUUID(),
    }),
    /BACKUP_RESTORE_PENDING/,
  );

  // 3) Apply pending backup restore first, then reopen store and run recovery cleanly!
  closeStore(store);
  const applied = await applyPendingBackupRestore(appPaths);
  assert.equal(applied.restored, true, applied.error);

  const restoredStore = trackStore(createLibraryStore(appPaths));
  const recAfter = await recoverAttachmentChanges({ appPaths, store: restoredStore });
  assert.deepEqual(recAfter, { skipped: false });
  assert.ok(restoredStore.getPaper('p-bk').primaryAttachmentId);
});

test('junction, hardlink, and case-alias pointing to another object allow detach only and never physically delete', async (t) => {
  const { root, trackStore } = await createIsolatedWorkspace(t, 'mp-alias-guard');
  const { appPaths, storageDir, store } = setupLibrary(root, trackStore);

  // 1. Windows NTFS junction (or POSIX symlink) inside managed storage pointing to outside directory.
  const outsideDir = path.join(root, 'outside-real');
  await fs.mkdir(outsideDir, { recursive: true });
  const realTarget = path.join(outsideDir, 'target.pdf');
  const targetBytes = await writePdfFile(realTarget, 1);
  const targetHash = crypto.createHash('sha256').update(targetBytes).digest('hex');

  const junctionDir = path.join(storageDir, 'linked-folder');
  await fs.symlink(outsideDir, junctionDir, process.platform === 'win32' ? 'junction' : 'dir');
  const junctionFilePath = path.join(junctionDir, 'target.pdf');

  // 2. Hardlink inside managed storage pointing to an external file.
  const externalKeep = path.join(root, 'external-hardlink-peer.pdf');
  const hlBytes = await writePdfFile(externalKeep, 2);
  const hlHash = crypto.createHash('sha256').update(hlBytes).digest('hex');
  const managedHardlink = path.join(storageDir, 'hardlinked.pdf');
  await fs.link(externalKeep, managedHardlink);

  // 3. Case-alias shared file on Windows (two attachments pointing to different case of same file).
  const caseFile = path.join(storageDir, 'CaseAlias.pdf');
  const caseBytes = await writePdfFile(caseFile, 3);
  const caseHash = crypto.createHash('sha256').update(caseBytes).digest('hex');
  const caseAliasPath = path.join(storageDir, 'casealias.pdf');

  const library = store.load();
  library.papers.push(
    {
      id: 'p-junc', title: 'Junction Paper', importedAt: 1, updatedAt: 1,
      attachments: [{
        id: 'att-junc', paperId: 'p-junc', kind: 'pdf', storedPath: junctionFilePath, fileName: 'target.pdf',
        contentHash: targetHash, fileSize: targetBytes.length, ownership: 'managed', missing: false, createdAt: 1,
      }],
    },
    {
      id: 'p-hl', title: 'Hardlink Paper', importedAt: 1, updatedAt: 1,
      attachments: [{
        id: 'att-hl', paperId: 'p-hl', kind: 'pdf', storedPath: managedHardlink, fileName: 'hardlinked.pdf',
        contentHash: hlHash, fileSize: hlBytes.length, ownership: 'managed', missing: false, createdAt: 1,
      }],
    },
    {
      id: 'p-case-1', title: 'Case Paper 1', importedAt: 1, updatedAt: 1,
      attachments: [{
        id: 'att-c1', paperId: 'p-case-1', kind: 'pdf', storedPath: caseFile, fileName: 'CaseAlias.pdf',
        contentHash: caseHash, fileSize: caseBytes.length, ownership: 'managed', missing: false, createdAt: 1,
      }],
    },
    {
      id: 'p-case-2', title: 'Case Paper 2', importedAt: 1, updatedAt: 1,
      attachments: [{
        id: 'att-c2', paperId: 'p-case-2', kind: 'pdf', storedPath: process.platform === 'win32' ? caseAliasPath : caseFile,
        fileName: 'casealias.pdf', contentHash: caseHash, fileSize: caseBytes.length, ownership: 'managed', missing: false, createdAt: 1,
      }],
    },
  );
  store.save(library);
  const context = { appPaths, store };

  // Junction: deleteFile=true blocked, deleteFile=false detaches and preserves real target.
  const juncDel = await previewAttachmentChange(context, { paperId: 'p-junc', action: 'remove', attachmentId: 'att-junc', deleteFile: true });
  assert.deepEqual(juncDel.blockedReasons, ['NOT_MANAGED']);
  const juncDetach = await prepareCommit(context, { paperId: 'p-junc', action: 'remove', attachmentId: 'att-junc', deleteFile: false });
  const juncRes = await commitAttachmentChange(context, juncDetach);
  assert.equal(juncRes.deletedFile, false);
  assert.equal(existsSync(realTarget), true);

  // Hardlink: deleteFile=true blocked, deleteFile=false detaches and preserves file.
  const hlDel = await previewAttachmentChange(context, { paperId: 'p-hl', action: 'remove', attachmentId: 'att-hl', deleteFile: true });
  assert.deepEqual(hlDel.blockedReasons, ['SHARED_FILE_CANNOT_BE_DELETED']);
  const hlDetach = await prepareCommit(context, { paperId: 'p-hl', action: 'remove', attachmentId: 'att-hl', deleteFile: false });
  const hlRes = await commitAttachmentChange(context, hlDetach);
  assert.equal(hlRes.deletedFile, false);
  assert.equal(existsSync(managedHardlink), true);
  assert.equal(existsSync(externalKeep), true);

  // Case-alias shared file: deleteFile=true blocked, deleteFile=false detaches and preserves file.
  const caseDel = await previewAttachmentChange(context, { paperId: 'p-case-1', action: 'remove', attachmentId: 'att-c1', deleteFile: true });
  assert.deepEqual(caseDel.blockedReasons, ['SHARED_FILE_CANNOT_BE_DELETED']);
  const caseDetach = await prepareCommit(context, { paperId: 'p-case-1', action: 'remove', attachmentId: 'att-c1', deleteFile: false });
  const caseRes = await commitAttachmentChange(context, caseDetach);
  assert.equal(caseRes.deletedFile, false);
  assert.equal(existsSync(caseFile), true);
});
