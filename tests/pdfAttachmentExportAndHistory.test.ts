import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { createAdkinsLifecycleTrio } from './support/lifecycleFixtures.mjs';

const require = createRequire(import.meta.url);
const { createAppPaths, createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { createPathPolicy } = require('../electron/backend/pathPolicy.cjs');
const { createLibraryAttachmentCommands } = require('../electron/backend/libraryAttachments.cjs');
const { createPdfAttachmentHistoryCommands } = require('../electron/backend/pdfAttachmentHistory.cjs');
const { previewAttachmentChange, commitAttachmentChange } = require('../electron/backend/pdfAttachmentLifecycle.cjs');
const { safeRealpathSync } = require('../electron/shared/pathUtils.cjs');

function createIsolatedWorkDir(prefix: string): { dir: string; junctions: string[]; cleanup: (store?: { close: () => void }) => void } {
  const base = path.resolve('.tmp-work', 'lifecycle-20261229');
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, `${prefix}-`));
  const junctions: string[] = [];
  return {
    dir,
    junctions,
    cleanup(store) {
      try { store?.close(); } catch { /* ignore */ }
      for (const link of junctions) {
        try {
          if (process.platform === 'win32') fs.rmdirSync(link);
          else fs.unlinkSync(link);
        } catch { /* ignore */ }
      }
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

test('real filesystem export copies exact bytes for supplementary, version, and translated PDFs, rejects EEXIST and unauthorized/symlink escapes', async t => {
  const work = createIsolatedWorkDir('export-real');
  const root = work.dir;
  const fixtureDir = path.join(root, 'fixtures');
  const trio = await createAdkinsLifecycleTrio(fixtureDir);

  const appPaths = createAppPaths({ getPath: () => path.join(root, 'user-data') });
  const storageDir = path.join(root, 'library-storage');
  const exportDir = path.join(root, 'authorized-exports');
  const forbiddenDir = path.join(root, 'forbidden-zone');
  fs.mkdirSync(storageDir, { recursive: true });
  fs.mkdirSync(exportDir, { recursive: true });
  fs.mkdirSync(forbiddenDir, { recursive: true });

  const store = createLibraryStore(appPaths);
  t.after(() => work.cleanup(store));
  const lib = store.load();
  lib.settings.storageDir = storageDir;
  store.save(lib);

  const primaryPath = path.join(storageDir, 'primary-7p.pdf');
  const versionPath = path.join(storageDir, 'version-8p.pdf');
  const translatedPath = path.join(storageDir, 'translated-29p.pdf');
  const suppPath = path.join(storageDir, 'supplement-extra.pdf');

  fs.copyFileSync(trio.original7p.path, primaryPath);
  fs.copyFileSync(trio.extraPage8p.path, versionPath);
  fs.copyFileSync(trio.bilingual29p.path, translatedPath);
  fs.writeFileSync(suppPath, Buffer.from('%PDF-1.7\nSupplementary appendix bytes 123456\n%%EOF'));

  const suppBytes = fs.readFileSync(suppPath);
  const versionBytes = fs.readFileSync(versionPath);
  const translatedBytes = fs.readFileSync(translatedPath);

  store.saveImportedPaper({
    id: 'paper-export',
    title: 'Design of Optimum Propellers',
    updatedAt: 10,
    attachments: [
      { id: 'att-primary', paperId: 'paper-export', kind: 'pdf', ownership: 'managed', fileName: 'primary-7p.pdf', storedPath: primaryPath, contentHash: trio.original7p.sha256, fileSize: trio.original7p.byteLength, pageCount: 7, mimeType: 'application/pdf', createdAt: 1, missing: false },
      { id: 'att-version', paperId: 'paper-export', kind: 'version-pdf', ownership: 'managed', label: 'revised', fileName: 'version-8p.pdf', storedPath: versionPath, contentHash: trio.extraPage8p.sha256, fileSize: trio.extraPage8p.byteLength, pageCount: 8, mimeType: 'application/pdf', createdAt: 2, missing: false },
      { id: 'att-trans', paperId: 'paper-export', kind: 'translated-pdf', ownership: 'managed', language: 'zh-CN', variant: 'standard', fileName: 'translated-29p.pdf', storedPath: translatedPath, contentHash: trio.bilingual29p.sha256, fileSize: trio.bilingual29p.byteLength, pageCount: 29, mimeType: 'application/pdf', createdAt: 3, missing: false },
      { id: 'att-supp', paperId: 'paper-export', kind: 'supplementary-pdf', ownership: 'managed', label: 'appendix', fileName: 'supplement-extra.pdf', storedPath: suppPath, contentHash: null, fileSize: suppBytes.length, pageCount: 1, mimeType: 'application/pdf', createdAt: 4, missing: false },
    ],
  }, { ragEnabled: false });

  const pathPolicy = createPathPolicy({
    appPaths,
    store,
    approvedReadPaths: new Set([storageDir]),
    approvedWritePaths: new Set([exportDir]),
  });

  const commands = createLibraryAttachmentCommands({ appPaths, pathPolicy, store });

  // 1. Export supplementary-pdf, version-pdf, translated-pdf and assert exact bytes.
  const suppDest = path.join(exportDir, 'out-supp.pdf');
  const versionDest = path.join(exportDir, 'out-version.pdf');
  const transDest = path.join(exportDir, 'out-translated.pdf');

  assert.equal(await commands.library_export_pdf_copy({ request: { paperId: 'paper-export', attachmentId: 'att-supp', destination: suppDest } }), true);
  assert.equal(await commands.library_export_pdf_copy({ request: { paperId: 'paper-export', attachmentId: 'att-version', destination: versionDest } }), true);
  assert.equal(await commands.library_export_pdf_copy({ request: { paperId: 'paper-export', attachmentId: 'att-trans', destination: transDest } }), true);

  assert.deepEqual(fs.readFileSync(suppDest), suppBytes);
  assert.deepEqual(fs.readFileSync(versionDest), versionBytes);
  assert.deepEqual(fs.readFileSync(transDest), translatedBytes);

  // 2. EEXIST collision handling must fail without overwriting existing bytes.
  const sentinelBytes = Buffer.from('%PDF-1.7\nDO NOT OVERWRITE\n%%EOF');
  const existingDest = path.join(exportDir, 'already-exists.pdf');
  fs.writeFileSync(existingDest, sentinelBytes);
  await assert.rejects(
    commands.library_export_pdf_copy({ request: { paperId: 'paper-export', attachmentId: 'att-version', destination: existingDest } }),
    (err: Error & { code?: string }) => err.code === 'EEXIST' || /EEXIST/.test(err.message),
  );
  assert.deepEqual(fs.readFileSync(existingDest), sentinelBytes);

  // 3. PATH_NOT_AUTHORIZED for destination outside write roots.
  const unauthorizedDest = path.join(forbiddenDir, 'leak.pdf');
  await assert.rejects(
    commands.library_export_pdf_copy({ request: { paperId: 'paper-export', attachmentId: 'att-version', destination: unauthorizedDest } }),
    /PATH_NOT_AUTHORIZED/,
  );
  assert.equal(fs.existsSync(unauthorizedDest), false);

  // 4. PATH_NOT_AUTHORIZED via directory junction/symlink escape caught by safeRealpathSync.
  const escapedExportLink = path.join(exportDir, 'junction-to-forbidden');
  fs.symlinkSync(forbiddenDir, escapedExportLink, process.platform === 'win32' ? 'junction' : 'dir');
  work.junctions.push(escapedExportLink);
  const escapedDest = path.join(escapedExportLink, 'escaped.pdf');
  await assert.rejects(
    commands.library_export_pdf_copy({ request: { paperId: 'paper-export', attachmentId: 'att-version', destination: escapedDest } }),
    /PATH_NOT_AUTHORIZED/,
  );
  assert.equal(fs.existsSync(path.join(forbiddenDir, 'escaped.pdf')), false);

  // 4b. PATH_NOT_AUTHORIZED when source path resolves outside read roots via junction/safeRealpathSync.
  const deniedCommands = createLibraryAttachmentCommands({
    appPaths,
    pathPolicy: {
      isReadAllowed: () => false,
      isWriteAllowed: () => true,
    },
    store,
  });
  await assert.rejects(
    deniedCommands.library_export_pdf_copy({ request: { paperId: 'paper-export', attachmentId: 'att-version', destination: path.join(exportDir, 'denied-src.pdf') } }),
    /PATH_NOT_AUTHORIZED/,
  );

  // 5. Reject non-PDF or relative destinations.
  await assert.rejects(
    commands.library_export_pdf_copy({ request: { paperId: 'paper-export', attachmentId: 'att-version', destination: path.join(exportDir, 'not-pdf.txt') } }),
    /INVALID_PDF_EXPORT/,
  );
});

test('detached history lists and reopens via pdf_asset_locations only, verifying pathPolicy, safeRealpathSync, SHA-256, and zero result_json path reads', async t => {
  const work = createIsolatedWorkDir('history-reopen');
  const root = work.dir;
  const fixtureDir = path.join(root, 'fixtures');
  const trio = await createAdkinsLifecycleTrio(fixtureDir);

  const appPaths = createAppPaths({ getPath: () => path.join(root, 'user-data') });
  const storageDir = path.join(root, 'library-storage');
  const archiveDir = path.join(root, 'retained-archive');
  const forbiddenDir = path.join(root, 'forbidden-zone');
  fs.mkdirSync(storageDir, { recursive: true });
  fs.mkdirSync(archiveDir, { recursive: true });
  fs.mkdirSync(forbiddenDir, { recursive: true });

  const store = createLibraryStore(appPaths);
  t.after(() => work.cleanup(store));
  const lib = store.load();
  lib.settings.storageDir = storageDir;
  store.save(lib);

  const initialOldPath = path.join(archiveDir, 'adkins-29p-initial.pdf');
  const incomingNewPath = path.join(fixtureDir, 'adkins-7p-incoming.pdf');
  fs.copyFileSync(trio.bilingual29p.path, initialOldPath);
  fs.copyFileSync(trio.original7p.path, incomingNewPath);

  store.saveImportedPaper({
    id: 'paper-hist',
    title: 'Design of Optimum Propellers',
    updatedAt: 50,
    attachments: [
      {
        id: 'att-old-29p',
        paperId: 'paper-hist',
        kind: 'pdf',
        ownership: 'external',
        fileName: 'adkins-29p-initial.pdf',
        storedPath: initialOldPath,
        contentHash: trio.bilingual29p.sha256,
        fileSize: trio.bilingual29p.byteLength,
        pageCount: 29,
        mimeType: 'application/pdf',
        createdAt: 10,
        missing: false,
      },
    ],
  }, { ragEnabled: false });

  const pathPolicy = createPathPolicy({
    appPaths,
    store,
    approvedReadPaths: new Set([storageDir, archiveDir, fixtureDir]),
    approvedWritePaths: new Set([storageDir]),
  });

  const context = { appPaths, pathPolicy, store };
  const preview = await previewAttachmentChange(context, {
    paperId: 'paper-hist',
    action: 'replace',
    attachmentId: 'att-old-29p',
    sourcePath: incomingNewPath,
    importMode: 'copy',
    oldDisposition: 'detach',
  });
  assert.deepEqual(preview.blockedReasons, []);
  const committed = await commitAttachmentChange(context, {
    paperId: 'paper-hist',
    action: 'replace',
    attachmentId: 'att-old-29p',
    sourcePath: incomingNewPath,
    importMode: 'copy',
    oldDisposition: 'detach',
    previewVersion: preview.previewVersion,
    expectedUpdatedAt: preview.expectedUpdatedAt,
    requestId: 'req-detach-29p',
  });

  const db = store.getDatabase();
  // Seed pending locator evidence for the detached attachment.
  db.prepare(`
    INSERT INTO pdf_locator_mappings
      (id, paper_id, attachment_id, note_id, anchor_id, content_hash, page_number, exact, action, created_at, excerpt, original_attachment_id, original_page, original_content_hash)
    VALUES ('loc-1', 'paper-hist', 'att-old-29p', 'note-1', 'anc-1', ?, 14, 0, 'pending', 100, 'Betz optimum circulation excerpt', 'att-old-29p', 14, ?)
  `).run(trio.bilingual29p.sha256, trio.bilingual29p.sha256);

  const historyRow = db.prepare('SELECT asset_id, content_hash, operation_id FROM pdf_attachment_history WHERE paper_id=? AND attachment_id=?')
    .get('paper-hist', 'att-old-29p');
  assert.ok(historyRow, 'detach must record pdf_attachment_history row');
  assert.ok(historyRow.asset_id, 'pdf_attachment_history must record asset_id');
  assert.equal(historyRow.content_hash, trio.bilingual29p.sha256);

  // Poison pdf_change_operations.result_json with a decoy valid path to prove it is NEVER read.
  db.prepare('UPDATE pdf_change_operations SET result_json = ? WHERE operation_id = ?').run(
    JSON.stringify({
      operationId: committed.operationId,
      paperId: 'paper-hist',
      storedPath: initialOldPath,
      attachments: [{ id: 'att-old-29p', storedPath: initialOldPath }],
    }),
    committed.operationId,
  );

  const historyCommands = createPdfAttachmentHistoryCommands(context);

  // Case 1: No pdf_asset_locations row exists (detached asset pruned) -> MUST be unlocatable even though result_json has the path!
  const unlocatableList = await historyCommands.library_list_attachment_history({
    request: { paperId: 'paper-hist', detachedOnly: true },
  });
  assert.equal(unlocatableList.length, 1);
  assert.equal(unlocatableList[0].status, 'unlocatable');
  assert.equal(unlocatableList[0].reason, 'NO_KNOWN_LOCATION');
  assert.equal(unlocatableList[0].storedPath, null);
  assert.equal(unlocatableList[0].detached, true);
  assert.equal(unlocatableList[0].pendingReviewCount, 1);
  assert.deepEqual(unlocatableList[0].excerpts, ['Betz optimum circulation excerpt']);

  const unlocatableReopen = await historyCommands.library_reopen_historical_attachment({
    request: { paperId: 'paper-hist', attachmentId: 'att-old-29p' },
  });
  assert.equal(unlocatableReopen.status, 'unlocatable');
  assert.equal(unlocatableReopen.storedPath, null);
  assert.deepEqual(unlocatableReopen.suggestedActions, ['relocate', 'reattach']);
  assert.deepEqual(unlocatableReopen.excerpts, ['Betz optimum circulation excerpt']);

  // Case 2: Register the retained asset in pdf_assets + pdf_asset_locations -> available & verified!
  db.prepare(`
    INSERT INTO pdf_assets (asset_id, sha256, byte_length, format, created_at, availability)
    VALUES (?, ?, ?, 'application/pdf', 10, 'verified')
    ON CONFLICT(asset_id) DO UPDATE SET sha256 = excluded.sha256
  `).run(historyRow.asset_id, trio.bilingual29p.sha256, trio.bilingual29p.byteLength);
  db.prepare(`
    INSERT INTO pdf_asset_locations (location_id, asset_id, root_id, relative_path, absolute_path, ownership, replica_role, verified_at)
    VALUES ('loc-hist-1', ?, NULL, NULL, ?, 'external', 'primary', 100)
  `).run(historyRow.asset_id, initialOldPath);

  const availableList = await historyCommands.library_list_attachment_history({
    request: { paperId: 'paper-hist', detachedOnly: true },
  });
  assert.equal(availableList[0].status, 'available');
  assert.equal(availableList[0].storedPath, safeRealpathSync(initialOldPath));

  const availableReopen = await historyCommands.library_reopen_historical_attachment({
    request: { paperId: 'paper-hist', attachmentId: 'att-old-29p', operationId: historyRow.operation_id },
  });
  assert.equal(availableReopen.status, 'available');
  assert.equal(availableReopen.storedPath, safeRealpathSync(initialOldPath));
  assert.equal(availableReopen.actualHash, trio.bilingual29p.sha256);
  assert.deepEqual(availableReopen.suggestedActions, []);

  // Case 3: Hash mismatch when bytes on disk are tampered with -> never return storedPath!
  fs.writeFileSync(initialOldPath, Buffer.from('%PDF-1.7\nTampered bytes\n%%EOF'));
  const mismatchReopen = await historyCommands.library_reopen_historical_attachment({
    request: { paperId: 'paper-hist', attachmentId: 'att-old-29p' },
  });
  assert.equal(mismatchReopen.status, 'hash-mismatch');
  assert.equal(mismatchReopen.reason, 'HASH_MISMATCH');
  assert.equal(mismatchReopen.storedPath, null);
  assert.ok(mismatchReopen.actualHash && mismatchReopen.actualHash !== trio.bilingual29p.sha256);
  assert.deepEqual(mismatchReopen.suggestedActions, ['relocate', 'reattach']);

  // Case 4: Deleted file -> unlocatable (FILE_NOT_FOUND)
  fs.rmSync(initialOldPath);
  const missingReopen = await historyCommands.library_reopen_historical_attachment({
    request: { paperId: 'paper-hist', attachmentId: 'att-old-29p' },
  });
  assert.equal(missingReopen.status, 'unlocatable');
  assert.equal(missingReopen.reason, 'FILE_NOT_FOUND');
  assert.equal(missingReopen.storedPath, null);

  // Case 5: Unauthorized location (and junction escape) -> unlocatable (PATH_NOT_AUTHORIZED)
  const forbiddenCopy = path.join(forbiddenDir, 'forbidden-29p.pdf');
  fs.copyFileSync(trio.bilingual29p.path, forbiddenCopy);
  const junctionDir = path.join(archiveDir, 'junction-escape');
  fs.symlinkSync(forbiddenDir, junctionDir, process.platform === 'win32' ? 'junction' : 'dir');
  work.junctions.push(junctionDir);
  db.prepare('UPDATE pdf_asset_locations SET absolute_path = ? WHERE location_id = ?')
    .run(path.join(junctionDir, 'forbidden-29p.pdf'), 'loc-hist-1');

  const unauthorizedReopen = await historyCommands.library_reopen_historical_attachment({
    request: { paperId: 'paper-hist', attachmentId: 'att-old-29p' },
  });
  assert.equal(unauthorizedReopen.status, 'unlocatable');
  assert.equal(unauthorizedReopen.reason, 'PATH_NOT_AUTHORIZED');
  assert.equal(unauthorizedReopen.storedPath, null);
});
