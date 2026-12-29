import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { createAppPaths, createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { runBackupExport } = require('../electron/backend/backupExport.cjs');
const { inspectBackupPackage } = require('../electron/backend/backupContainer.cjs');
const { stageBackupImport, applyPendingBackupRestore, prepareRollback, handleRendererRestoreAck, getRendererRestorePayload } = require('../electron/backend/backupImport.cjs');
const { recoverAttachmentChanges } = require('../electron/backend/pdfAttachmentLifecycle.cjs');
const { createPdfLocatorCommands } = require('../electron/backend/pdfLocators.cjs');

test('encrypted backup restores version bindings and locators without reviving stale cleanup or missing links', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'pq-backup-versions-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const appPaths = createAppPaths({ getPath: () => root });
  const store = createLibraryStore(appPaths);
  t.after(() => store.close());
  const notes = new DatabaseSync(appPaths.notesDatabasePath);
  notes.exec('CREATE TABLE notes(id TEXT); CREATE TABLE note_folders(id TEXT)');
  notes.close();
  const storageDir = path.join(root, 'old');
  mkdirSync(storageDir);
  const library = store.load();
  library.settings.storageDir = storageDir;
  store.save(library);

  function pdf(id: string, kind: string, ownership = 'managed') {
    const fileName = id + '.pdf';
    const storedPath = path.join(ownership === 'external' ? root : storageDir, fileName);
    const bytes = Buffer.from('%PDF-1.7\n' + id + '\n%%EOF');
    const contentHash = createHash('sha256').update(bytes).digest('hex');
    if (id !== 'offline') {
      writeFileSync(storedPath, bytes);
      const stable = new Date(Date.now() - 30000);
      utimesSync(storedPath, stable, stable);
    }
    return { id, kind, ownership, fileName, storedPath, contentHash, fileSize: bytes.length,
      missing: id === 'offline', mimeType: 'application/pdf', pageCount: 7, createdAt: 1 };
  }
  const offline = pdf('offline', 'version-pdf', 'external');
  const original = { ...pdf('old', 'pdf'), originalPath: offline.storedPath };
  const version = { ...pdf('published', 'version-pdf'), versionDate: '2026-11-20', source: 'journal', label: 'Published' };
  const extra = pdf('extra', 'supplementary-pdf', 'external');
  const other = [
    { ...pdf('plain', 'translated-pdf'), language: 'zh', variant: 'standard' },
    { ...pdf('side', 'translated-pdf'), language: 'zh', variant: 'sbs', pageCount: 29 },
    extra, offline,
  ];
  store.saveImportedPaper({
    id: 'paper', title: 'Version test', updatedAt: 20,
    readingProgress: 0.72, aiSummary: 'Summary for v1 original',
    attachments: [original, ...other],
  }, { ragEnabled: false });
  store.savePaper({ id: 'shared', title: 'Shared', attachments: [{ ...extra, id: 'second' }] });
  const different = { ...extra, id: 'different', contentHash: 'f'.repeat(64), fileSize: 123 };
  store.savePaper({ id: 'conflict', title: 'Different expected content', attachments: [different] });
  const stale = store.load();
  const withVersion = store.getPaper('paper');
  withVersion.attachments.push(version);
  store.savePaper(withVersion);
  const db = store.getDatabase();
  db.exec(`INSERT INTO pdf_change_operations (request_id, operation_id, request_hash, status, result_json, recovery_json, created_at)
    VALUES ('switch','op','hash','preparing',NULL,'{}',1);
    CREATE TABLE IF NOT EXISTS pdf_locator_mappings (id TEXT PRIMARY KEY, paper_id TEXT, attachment_id TEXT, note_id TEXT,
      anchor_id TEXT, content_hash TEXT, page_number INTEGER, exact INTEGER, action TEXT, created_at INTEGER)`);
  const changed = store.commitPdfAttachments({ paperId: 'paper', expectedUpdatedAt: 20,
    attachments: [{ ...original, kind: 'version-pdf' }, { ...version, kind: 'pdf' }, ...other],
    operationId: 'op', requestId: 'switch', requestHash: 'hash', resultJson: '{"warnings":[]}' });
  // Advance reading progress on the new primary attachment while v1's 0.72 + aiSummary lives in pdf_reading_history.
  db.prepare('UPDATE papers SET reading_progress = ? WHERE id = ?').run(0.35, 'paper');
  const sideAttachment = other.find((item: { id: string }) => item.id === 'side')!;
  const rendererState = {
    'paper-reader-paper-history-v2:native-library:paper': JSON.stringify({
      workspaceId: 'native-library:paper',
      lastOpenedAt: 5000,
      document: {
        source: 'native-library',
        workspaceId: 'native-library:paper',
        itemKey: 'paper',
        localPdfPath: version.storedPath,
        translatedPdfPath: sideAttachment.storedPath,
      },
      pdfScrollPositions: {
        [`local:${version.storedPath}`]: {
          sourceKey: `local:${version.storedPath}`,
          top: 1200,
          left: 0,
          page: 7,
          pageOffsetTop: 120,
          updatedAt: 5100,
        },
        [`local:${sideAttachment.storedPath}`]: {
          sourceKey: `local:${sideAttachment.storedPath}`,
          top: 9800,
          left: 0,
          page: 29,
          pageOffsetTop: 240,
          updatedAt: 5200,
        },
      },
      pdfReadingHeatmaps: {},
    }),
  };
  db.prepare("INSERT INTO pdf_change_operations (request_id, operation_id, request_hash, status, result_json, recovery_json, created_at) VALUES ('pending','op2','h','preparing',NULL,?,2)")
    .run(JSON.stringify({ library: appPaths.libraryDatabasePath, pid: 0, copy: { temp: path.join(storageDir, '.pq-op2.part'), destination: path.join(storageDir, 'old.pdf') } }));
  db.prepare(`INSERT INTO pdf_change_operations (request_id, operation_id, request_hash, status, result_json, recovery_json, created_at)
    VALUES ('done','done','h','completed',?,?,3)`)
    .run(
      JSON.stringify({
        operationId: 'done',
        paperId: 'paper',
        warnings: [],
        attachments: [{ id: 'old', storedPath: original.storedPath, originalPath: offline.storedPath }],
        storedPath: original.storedPath,
      }),
      JSON.stringify({ library: appPaths.libraryDatabasePath, pid: 0 }),
    );
  db.exec(`INSERT INTO pdf_path_aliases
    SELECT 'alias','native-library','old-locator',asset_id,location_id,'rename',1
    FROM pdf_asset_locations WHERE asset_id='pdf_asset_old'`);
  db.prepare("INSERT INTO pdf_locator_mappings (id, paper_id, attachment_id, note_id, anchor_id, content_hash, page_number, exact, action, created_at) VALUES ('m','paper','published','note','anchor',?,4,0,'accept',3)")
    .run(version.contentHash);
  const password = 'version backup synthetic test';
  const packagePath = path.join(root, 'versions.pqbackup');
  // Model a concurrent switch between the initial scan and the worker's SQLite snapshot.
  const exporter = { ...store, load: () => stale };
  await runBackupExport({ appPaths, store: exporter }, {
    destinationPath: packagePath,
    password,
    rendererState,
    options: { includeRag: false, includeRendererState: true },
  });
  const { manifest } = await inspectBackupPackage({ packagePath, password });
  assert.equal(manifest.counts.attachments, 8);
  assert.ok(manifest.entries.some((item: { attachmentId: string }) => item.attachmentId === 'published'));
  assert.equal(manifest.schema.library, 3);
  assert.equal(db.prepare("SELECT count(*) n FROM pdf_change_operations WHERE status IN ('preparing','committed')").get().n, 2);
  store.close();
  const libraryStorageDir = path.join(root, 'restored');
  const staged = await stageBackupImport(appPaths, { packagePath, password, targets: { libraryStorageDir }, authorizedTargets: [libraryStorageDir] });
  // Inspect the raw SQLite snapshot extracted from `.pqbackup` BEFORE import scrubbing runs,
  // proving backupDatabaseWorker.cjs scrubbed all absolute paths at export time.
  const pendingMeta = JSON.parse(readFileSync(path.join(root, 'PaperQuay-restore', 'pending.json'), 'utf8'));
  const snapshotDbPath = path.join(pendingMeta.stagingDataDir, 'paperquay-library.sqlite');
  const snapshotSql = new DatabaseSync(snapshotDbPath, { readOnly: true });
  try {
    const snapRows = snapshotSql.prepare('SELECT request_id, status, result_json, recovery_json, lease_owner, lease_expires_at FROM pdf_change_operations').all();
    assert.ok(snapRows.length >= 2);
    for (const row of snapRows) {
      const combined = `${row.result_json ?? ''} ${row.recovery_json ?? ''}`;
      assert.ok(!combined.includes(root), `Exported snapshot ${row.request_id} leaked root path`);
      assert.ok(!combined.includes(storageDir), `Exported snapshot ${row.request_id} leaked storageDir`);
      assert.ok(!/[a-zA-Z]:[\\/]/.test(combined), `Exported snapshot ${row.request_id} leaked Windows path: ${combined}`);
      assert.ok(!/"storedPath"|"originalPath"|"library"|"temp"|"destination"|"attachments"/.test(combined),
        `Exported snapshot ${row.request_id} leaked forbidden path keys: ${combined}`);
      if (row.status === 'completed') assert.equal(row.recovery_json, '{}');
      assert.equal(row.lease_owner, null);
      assert.equal(row.lease_expires_at, null);
    }
  } finally {
    snapshotSql.close();
  }
  assert.ok(staged);
  const result = await applyPendingBackupRestore(appPaths);
  assert.equal(result.restored, true, result.error);
  const summary = JSON.parse(readFileSync(path.join(appPaths.dataDir, '.settings', 'restore-summary.json'), 'utf8'));
  const restored = createLibraryStore(appPaths);
  try {
    const paper = restored.getPaper('paper');
    assert.equal(paper.primaryAttachmentId, 'published');
    assert.equal(paper.sourceRevision, changed.sourceRevision);
    assert.equal(paper.sourcePaused, true);
    assert.equal(paper.ragEnabled, false);
    assert.equal(paper.readingProgress, 0.35);
    const sql = restored.getDatabase();
    const readingHistory = sql.prepare('SELECT attachment_id, progress, summary FROM pdf_reading_history WHERE paper_id=?')
      .all('paper')
      .map((row: Record<string, unknown>) => ({ ...row }));
    assert.deepEqual(readingHistory, [
      { attachment_id: 'old', progress: 0.72, summary: 'Summary for v1 original' },
    ]);
    assert.equal(sql.prepare('SELECT content_hash FROM paper_pdf_sources WHERE paper_id=?').get('paper').content_hash, version.contentHash);
    const locators = createPdfLocatorCommands({ store: restored });
    const resolvedLocator = locators.library_resolve_pdf_locator({ request: { paperId: 'paper', noteId: 'note', anchorId: 'anchor' } });
    assert.equal(resolvedLocator?.attachmentId, version.id);
    assert.equal(resolvedLocator?.contentHash, version.contentHash);
    assert.equal(resolvedLocator?.pageNumber, 4);
    assert.equal(resolvedLocator?.exact, false);
    assert.equal(sql.prepare('SELECT count(*) n FROM pdf_attachment_history').get().n, 2);
    const byId = (id: string) => paper.attachments.find((item: { id: string }) => item.id === id);
    for (const before of changed.attachments) {
      const after = byId(before.id);
      for (const key of ['kind', 'variant', 'label', 'versionDate', 'source', 'pageCount', 'ownership', 'contentHash', 'fileSize', 'missing']) {
        assert.equal(after[key], before[key], before.id + ' ' + key);
      }
      if (!before.missing) {
        assert.ok(after.storedPath.startsWith(libraryStorageDir + path.sep));
        assert.deepEqual(readFileSync(after.storedPath), readFileSync(before.storedPath));
      }
    }
    assert.equal(byId('offline').storedPath, offline.storedPath);
    assert.equal(restored.getPaper('shared').attachments[0].storedPath, byId('extra').storedPath);
    const location = sql.prepare(`SELECT l.ownership FROM pdf_asset_locations l JOIN pdf_attachment_bindings b
      ON b.asset_id=l.asset_id WHERE b.attachment_id='extra'`).get();
    assert.equal(location.ownership, 'external');
    assert.equal(sql.prepare("SELECT count(*) n FROM pdf_change_operations WHERE status IN ('preparing','committed')").get().n, 0);
    assert.equal(sql.prepare('SELECT count(*) n FROM pdf_change_operations_archive').get().n, 2);
    // P0-2 / Contract 3: zero absolute machine paths in live or archived operation rows, cleared recovery_json on completed rows.
    for (const table of ['pdf_change_operations', 'pdf_change_operations_archive']) {
      const opRows = sql.prepare(`SELECT request_id, status, result_json, recovery_json, lease_owner, lease_expires_at FROM ${table}`).all();
      for (const row of opRows) {
        const combined = `${row.result_json ?? ''} ${row.recovery_json ?? ''}`;
        assert.ok(!combined.includes(root), `${table}:${row.request_id} leaked temp root path`);
        assert.ok(!combined.includes(storageDir), `${table}:${row.request_id} leaked storageDir`);
        assert.ok(!/[a-zA-Z]:[\\/]/.test(combined), `${table}:${row.request_id} leaked Windows absolute path: ${combined}`);
        assert.ok(!/"storedPath"|"originalPath"|"library"|"temp"|"destination"|"attachments"/.test(combined),
          `${table}:${row.request_id} leaked forbidden path keys: ${combined}`);
        if (row.status === 'completed') {
          assert.equal(row.recovery_json, '{}');
        }
        assert.equal(row.lease_owner, null);
        assert.equal(row.lease_expires_at, null);
      }
    }
    await recoverAttachmentChanges({ store: restored, appPaths });
    assert.deepEqual(restored.getPaper('paper'), paper);
    assert.deepEqual(sql.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(sql.prepare('SELECT old_locator FROM pdf_path_aliases').get().old_locator, 'old-locator');
    assert.equal(sql.prepare("SELECT status FROM pdf_change_operations WHERE request_id='done'").get().status, 'completed');
    const conflict = restored.getPaper('conflict').attachments[0];
    assert.equal(conflict.missing, true);
    assert.equal(conflict.fileSize, 123);
    assert.equal(conflict.contentHash, different.contentHash);
    assert.equal(summary.attachmentCounts.attachmentsNotInPackage, 1);
    assert.ok(summary.warnings.some((warning: { code?: string; detail?: string }) =>
      warning.code === 'NOT_IN_PACKAGE' && warning.detail === 'offline'));
    // Multi-version renderer pdfScrollPositions (7p primary vs 29p translated) survive backup/restore independently remapped.
    const rendererPayload = getRendererRestorePayload(appPaths);
    assert.ok(rendererPayload?.state, 'renderer restore payload must be present');
    const restoredHistory = JSON.parse(String(rendererPayload.state['paper-reader-paper-history-v2:native-library:paper']));
    const restoredPublishedPath = byId('published').storedPath;
    const restoredSidePath = byId('side').storedPath;
    assert.equal(restoredHistory.pdfScrollPositions[`local:${restoredPublishedPath}`]?.page, 7);
    assert.equal(restoredHistory.pdfScrollPositions[`local:${restoredSidePath}`]?.page, 29);
    assert.notEqual(restoredPublishedPath, restoredSidePath);
  } finally {
    restored.close();
  }
  await handleRendererRestoreAck(appPaths, { restoreId: result.restoreId });
  await prepareRollback(appPaths, { oldDataDir: summary.oldDataDir });
  const rollback = await applyPendingBackupRestore(appPaths);
  assert.equal(rollback.restored, true, rollback.error);
  const previous = createLibraryStore(appPaths);
  try {
    const rolledBack = previous.getPaper('paper');
    assert.equal(rolledBack.primaryAttachmentId, changed.primaryAttachmentId);
    assert.equal(rolledBack.readingProgress, 0.35);
    assert.equal(previous.getDatabase().prepare('SELECT count(*) n FROM pdf_change_operations_archive').get().n, 2);
  } finally {
    previous.close();
  }
});
