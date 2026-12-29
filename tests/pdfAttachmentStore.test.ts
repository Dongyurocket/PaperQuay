import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { createLibraryStore, createAppPaths } = require('../electron/backend/libraryStore.cjs');
const { changeRoles, resolvePrimaryPdfState } = require('../electron/backend/originalPdfAttachments.cjs');
const {
  LEGACY_SOURCE_UNCONFIRMED_LABEL,
  resolveLegacySourceLabel,
} = require('../electron/backend/pdfAttachmentStore.cjs');
const { createLibraryCommands } = require('../electron/backend/libraryCommands.cjs');
const { createMineruCacheCommands } = require('../electron/backend/mineruCacheCommands.cjs');
const { createRetainPdfIntegration } = require('../electron/backend/retainPdfIntegration.cjs');
const { createLibraryMergeAndMissingRefs } = require('../electron/backend/libraryMergeAndMissingRefs.cjs');

function file(id: string, kind = 'pdf') {
  return { id, kind, fileName: id + '.pdf', storedPath: path.join(tmpdir(), id + '.pdf'),
    contentHash: id, fileSize: 17, mimeType: 'application/pdf', createdAt: 5 };
}

function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), 'pdf-db-'));
  const paths = createAppPaths({ getPath: () => dir });
  let store = createLibraryStore(paths);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.saveImportedPaper({ id: 'p', title: 'Paper', updatedAt: 10, attachments: [
    { ...file('a'), pageCount: 29 }, file('b', 'translated-pdf'),
  ] }, { ragEnabled: false });
  function prepare(attachments: unknown[], key = 'op', extra: Record<string, unknown> = {}) {
    store.getDatabase().prepare(`INSERT INTO pdf_change_operations
      (request_id, operation_id, request_hash, status, created_at) VALUES (?, ?, 'hash', 'preparing', 10)`).run(key, key);
    return { paperId: 'p', expectedUpdatedAt: store.getPaper('p').updatedAt, attachments,
      operationId: key, requestId: key, requestHash: 'hash', rebuild: true, ...extra };
  }
  return { dir, paths, store, prepare, reopen() {
    store.close();
    store = createLibraryStore(paths);
    return store;
  } };
}

test('v2 migration marks multi-PDF papers ambiguous, preserves 0/1/unknown roles across restarts, and unlocks set-primary', (t) => {
  const { store, reopen, prepare } = fixture(t);
  store.savePaper({ id: 'empty', title: 'Empty', attachments: [file('z', 'future')] });
  store.savePaper({
    id: 'single-missing',
    title: 'Single Missing Path',
    attachments: [{ ...file('m'), storedPath: '', missing: true, contentHash: 'AB'.repeat(32) }],
  });
  const db = store.getDatabase();
  db.exec("UPDATE attachments SET kind='pdf', missing=(id='a') WHERE paper_id='p'");
  db.exec('DROP TABLE IF EXISTS paper_pdf_sources; PRAGMA user_version=2');
  for (const column of ['ownership', 'variant', 'version_date', 'source', 'label', 'page_count']) {
    db.exec('ALTER TABLE attachments DROP COLUMN ' + column);
  }
  const backup = path.join(tmpdir(), 'legacy-' + process.pid + '.sqlite');
  t.after(() => rmSync(backup, { force: true }));
  store.snapshotTo(backup);
  const snapshotPaper = store.loadFromSnapshot(backup).papers.find((paper: { id: string }) => paper.id === 'p');
  assert.equal(snapshotPaper.sourceStatus, 'ambiguous');
  assert.equal(snapshotPaper.state, 'ambiguous');
  assert.equal(snapshotPaper.primaryAttachmentId, null);
  assert.equal(snapshotPaper.sourceRevision, 0);
  assert.equal(snapshotPaper.sourcePaused, true);
  assert.deepEqual(snapshotPaper.candidateAttachmentIds, ['a', 'b']);

  let current = store;
  for (let i = 0; i < 2; i++) {
    current = reopen();
    const snapshotPath = current.getDatabase().location() + '.pre-v3.sqlite';
    const oldDb = new (require('node:sqlite').DatabaseSync)(snapshotPath, { readOnly: true });
    assert.equal(oldDb.prepare('PRAGMA user_version').get().user_version, 2);
    oldDb.close();

    const ambiguousPaper = current.getPaper('p');
    assert.equal(ambiguousPaper.sourceStatus, 'ambiguous');
    assert.equal(ambiguousPaper.state, 'ambiguous');
    assert.equal(ambiguousPaper.primaryAttachmentId, null);
    assert.equal(ambiguousPaper.sourceRevision, 0);
    assert.equal(ambiguousPaper.sourcePaused, true);
    assert.deepEqual(ambiguousPaper.candidateAttachmentIds, ['a', 'b']);
    assert.equal(ambiguousPaper.attachments.length, 2);

    const emptyPaper = current.getPaper('empty');
    assert.equal(emptyPaper.sourceStatus, 'missing');
    assert.equal(emptyPaper.primaryAttachmentId, null);
    assert.equal(emptyPaper.attachments[0].kind, 'future');

    const singlePaper = current.getPaper('single-missing');
    assert.equal(singlePaper.sourceStatus, 'single');
    assert.equal(singlePaper.primaryAttachmentId, 'm');
    assert.equal(
      current.getDatabase().prepare("SELECT content_hash FROM paper_pdf_sources WHERE paper_id='single-missing'").get().content_hash,
      'ab'.repeat(32),
    );

    // Generic writes and non-resolution attachment commits must fail with structured error.
    for (const op of [
      () => current.savePaper({ ...ambiguousPaper, title: 'Blocked' }),
      () => current.applyPaperChange({ paperId: 'p', change: (p: { title: string }) => { p.title = 'Blocked'; } }),
      () => current.applyPaperChanges({ changes: [{ paperId: 'p', change: (p: { title: string }) => { p.title = 'Blocked'; } }] }),
      () => current.save(current.load()),
      () => current.commitPdfAttachments(prepare([], 'bad-' + i)),
    ]) {
      assert.throws(op, (err: any) => {
        assert.equal(err.code, 'MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW');
        assert.equal(err.retryable, false);
        assert.match(err.recoveryHint || '', /set-primary/);
        return true;
      });
    }
  }

  // Legal resolution via set-primary / resolve-primary unlocks ambiguity atomically.
  const beforeResolve = current.getPaper('p');
  const planned = changeRoles(beforeResolve, {
    action: 'set-primary',
    attachmentId: 'b',
    originalAttachmentId: null,
  });
  assert.equal(planned.before.sourceStatus, 'ambiguous');
  assert.equal(planned.before.primaryAttachmentId, null);
  assert.equal(planned.after.sourceStatus, 'single');
  assert.equal(planned.after.primaryAttachmentId, 'b');
  assert.equal(planned.after.sourceRevision, 1);
  assert.equal(planned.after.sourcePaused, true);
  assert.equal(planned.attachments.find((item: { id: string }) => item.id === 'a')?.kind, 'version-pdf');
  assert.equal(planned.attachments.find((item: { id: string }) => item.id === 'b')?.kind, 'pdf');

  // resolve-primary alias produces equivalent transition.
  const aliasPlan = changeRoles(beforeResolve, {
    action: 'resolve-primary',
    attachmentId: 'b',
    originalAttachmentId: null,
  });
  assert.equal(aliasPlan.after.sourceStatus, 'single');
  assert.equal(aliasPlan.after.primaryAttachmentId, 'b');
  assert.equal(aliasPlan.after.sourceRevision, 1);

  const resolved = current.commitPdfAttachments(prepare(planned.attachments, 'resolve-op', { action: 'set-primary' }));
  assert.equal(resolved.sourceStatus, 'single');
  assert.equal(resolved.state, 'single');
  assert.equal(resolved.primaryAttachmentId, 'b');
  assert.equal(resolved.sourceRevision, 1);
  assert.equal(resolved.sourcePaused, true);
  assert.equal(resolved.attachments.find((item: { id: string }) => item.id === 'a')?.kind, 'version-pdf');
  assert.equal(resolved.attachments.find((item: { id: string }) => item.id === 'a')?.storedPath, beforeResolve.attachments.find((item: { id: string }) => item.id === 'a')?.storedPath);
  assert.equal(resolved.attachments.find((item: { id: string }) => item.id === 'a')?.contentHash, 'a');
  assert.equal(resolved.attachments.find((item: { id: string }) => item.id === 'b')?.kind, 'pdf');

  // Reopen after resolution remains single & revision 1 (idempotent).
  const afterReopen = reopen();
  assert.equal(afterReopen.getPaper('p').sourceStatus, 'single');
  assert.equal(afterReopen.getPaper('p').primaryAttachmentId, 'b');
  assert.equal(afterReopen.getPaper('p').sourceRevision, 1);
});

test('startup backfill self-heals existing v3 DBs, lazily hashes readable files, keeps cloud placeholders pending, and labels unconfirmed legacy citations', (t) => {
  const { dir, store, reopen } = fixture(t);
  const readablePath = path.join(dir, 'readable.pdf');
  const readableBytes = Buffer.from('%PDF-1.7\nlazy-hash-sample\n');
  writeFileSync(readablePath, readableBytes);
  const expectedHash = createHash('sha256').update(readableBytes).digest('hex');

  const cloudPath = path.join(dir, 'cloud-stub.pdf');
  writeFileSync(cloudPath, '%PDF-1.7\ncloud-placeholder\n');

  store.savePaper({
    id: 'lazy-paper',
    title: 'Lazy Hash Paper',
    attachments: [{
      id: 'att-lazy',
      kind: 'pdf',
      fileName: 'readable.pdf',
      storedPath: readablePath,
      contentHash: null,
      fileSize: readableBytes.length,
      mimeType: 'application/pdf',
      createdAt: 1,
      missing: false,
    }],
  });
  store.savePaper({
    id: 'cloud-paper',
    title: 'Cloud Placeholder Paper',
    attachments: [{
      id: 'att-cloud',
      kind: 'pdf',
      fileName: 'cloud-stub.pdf',
      storedPath: cloudPath,
      contentHash: null,
      fileSize: 24,
      mimeType: 'application/pdf',
      createdAt: 1,
      missing: false,
      source: 'cloud-placeholder',
    }],
  });
  store.savePaper({ id: 'zero-pdf', title: 'No PDF', attachments: [] });

  // Simulate an existing v3 database with stale default source_status='single' on 0-PDF and 2-PDF rows.
  const db = store.getDatabase();
  db.exec(`
    UPDATE attachments SET kind='pdf' WHERE paper_id='p';
    UPDATE paper_pdf_sources SET source_status='single', primary_attachment_id='a', source_revision=3, source_paused=0 WHERE paper_id='p';
    UPDATE paper_pdf_sources SET source_status='single', primary_attachment_id='ghost' WHERE paper_id='zero-pdf';
    UPDATE attachments SET content_hash=NULL WHERE id IN ('att-lazy', 'att-cloud');
    UPDATE paper_pdf_sources SET content_hash=NULL WHERE paper_id IN ('lazy-paper', 'cloud-paper');
    UPDATE pdf_assets SET availability='cloud-only' WHERE asset_id IN (
      SELECT asset_id FROM pdf_attachment_bindings WHERE attachment_id='att-cloud'
    );
  `);

  const healed = reopen();
  assert.equal(healed.getPaper('p').sourceStatus, 'ambiguous');
  assert.equal(healed.getPaper('p').primaryAttachmentId, null);
  assert.equal(healed.getPaper('p').sourceRevision, 0);
  assert.equal(healed.getPaper('p').sourcePaused, true);
  assert.equal(healed.getPaper('zero-pdf').sourceStatus, 'missing');
  assert.equal(healed.getPaper('zero-pdf').primaryAttachmentId, null);

  // Readable empty-hash PDF lazily recomputes lowercase SHA-256 on read without bumping revision.
  const lazyPaper = healed.getPaper('lazy-paper');
  assert.equal(lazyPaper.attachments[0].contentHash, expectedHash);
  assert.equal(lazyPaper.sourceRevision, 0);
  assert.equal(
    healed.getDatabase().prepare("SELECT content_hash FROM paper_pdf_sources WHERE paper_id='lazy-paper'").get().content_hash,
    expectedHash,
  );

  // Cloud placeholder stays pending review (not hashed).
  const cloudPaper = healed.getPaper('cloud-paper');
  assert.equal(cloudPaper.attachments[0].contentHash, null);
  assert.equal(cloudPaper.attachments[0].availability, 'cloud-only');

  // Unconfirmed legacy citation labeling.
  assert.equal(LEGACY_SOURCE_UNCONFIRMED_LABEL, '旧版来源待确认');
  assert.equal(resolveLegacySourceLabel(healed.getPaper('p')), '旧版来源待确认');
  assert.equal(resolveLegacySourceLabel(cloudPaper), '旧版来源待确认');
  assert.equal(resolveLegacySourceLabel({ sourceStatus: 'single', primaryAttachmentId: 'att-lazy', sourceRevision: 1 }), null);
  assert.equal(resolveLegacySourceLabel({ sourceStatus: 'single', primaryAttachmentId: 'att-lazy' }, { pageIndex: 2 }), '旧版来源待确认');
});

test('case-insensitive contentHash dedup and defense-in-depth persisted ambiguity in originalPdfAttachments', () => {
  const upperHash = 'A1B2C3D4'.repeat(8);
  const lowerHash = upperHash.toLowerCase();
  const paper = {
    id: 'p-hash',
    sourceRevision: 0,
    primaryAttachmentId: 'orig-1',
    attachments: [{
      id: 'orig-1',
      paperId: 'p-hash',
      kind: 'pdf',
      fileName: 'orig.pdf',
      storedPath: '/tmp/orig.pdf',
      contentHash: upperHash,
      missing: false,
    }],
  };

  assert.throws(
    () => changeRoles(paper, { action: 'attach-version', sourcePath: '/tmp/dup.pdf' }, {
      id: 'dup-1',
      storedPath: '/tmp/dup.pdf',
      fileName: 'dup.pdf',
      contentHash: lowerHash,
    }),
    (err: any) => err.code === 'DUPLICATE_CONTENT',
  );

  // Persisted sourceStatus='ambiguous' blocks non-resolution actions even if only 1 PDF is present.
  const persistedAmbiguous = resolvePrimaryPdfState({
    ...paper,
    sourceStatus: 'ambiguous',
  });
  assert.equal(persistedAmbiguous.sourceStatus, 'ambiguous');
  assert.equal(persistedAmbiguous.state, 'ambiguous');
  assert.equal(persistedAmbiguous.primaryAttachmentId, null);
  assert.equal(persistedAmbiguous.sourcePaused, true);
});

test('mergeDuplicatePapers demotes colliding original PDFs to version-pdf and rejects ambiguous papers', async (t) => {
  const { dir, paths, store } = fixture(t);
  const notesStore = require('../electron/backend/noteStore.cjs').createNoteStore(paths);
  notesStore.close?.();

  const pdf1 = path.join(dir, 'one.pdf');
  const pdf2 = path.join(dir, 'two.pdf');
  writeFileSync(pdf1, '%PDF-1.7\none\n');
  writeFileSync(pdf2, '%PDF-1.7\ntwo\n');

  store.savePaper({
    id: 'merge-primary',
    title: 'Primary',
    attachments: [{ ...file('att-1'), storedPath: pdf1, contentHash: '1'.repeat(64) }],
  });
  store.savePaper({
    id: 'merge-dup',
    title: 'Duplicate',
    attachments: [{ ...file('att-2'), storedPath: pdf2, contentHash: '2'.repeat(64) }],
  });

  const merger = createLibraryMergeAndMissingRefs({
    store,
    appPaths: paths,
    graphSnapshotCache: { invalidate() {} },
    withPaperRagLock: async (_id: string, fn: () => Promise<unknown>) => fn(),
  });

  await merger.mergeDuplicatePapers({
    primaryPaperId: 'merge-primary',
    duplicatePaperIds: ['merge-dup'],
    deleteMergedFiles: false,
  });

  const merged = store.getPaper('merge-primary');
  assert.equal(merged.sourceStatus, 'single');
  assert.equal(merged.primaryAttachmentId, 'att-1');
  assert.equal(merged.attachments.filter((a: { kind: string }) => a.kind === 'pdf').length, 1);
  const demoted = merged.attachments.find((a: { id: string }) => a.id === 'att-2');
  assert.equal(demoted?.kind, 'version-pdf');
  assert.equal(demoted?.contentHash, '2'.repeat(64));
  assert.equal(demoted?.storedPath, pdf2);
  assert.equal(existsSync(pdf2), true);

  // Ambiguous paper cannot participate in merge.
  store.getDatabase().exec("UPDATE attachments SET kind='pdf' WHERE paper_id='p'");
  await assert.rejects(
    merger.mergeDuplicatePapers({ primaryPaperId: 'merge-primary', duplicatePaperIds: ['p'] }),
    (err: any) => err.code === 'MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW',
  );
});

test('legacy attachment IPC commands block ambiguity and non-translated PDF lifecycle bypasses', async (t) => {
  const { dir, paths, store } = fixture(t);
  const extraPdf = path.join(dir, 'extra.pdf');
  writeFileSync(extraPdf, '%PDF-1.7\nextra\n');
  const commands = createLibraryCommands({ appPaths: paths, store });

  // Non-translated kind blocked in library_add_attachment.
  await assert.rejects(
    commands.library_add_attachment({
      request: { paperId: 'p', sourcePath: extraPdf, kind: 'pdf' },
    }),
    (err: any) => err.code === 'USE_ATTACHMENT_LIFECYCLE',
  );
  await assert.rejects(
    commands.library_add_attachment({
      request: { paperId: 'p', sourcePath: extraPdf, kind: 'version-pdf' },
    }),
    (err: any) => err.code === 'USE_ATTACHMENT_LIFECYCLE',
  );

  // Non-translated kind blocked in library_remove_attachment.
  await assert.rejects(
    commands.library_remove_attachment({
      request: { attachmentId: 'a', deleteFile: false },
    }),
    (err: any) => err.code === 'USE_ATTACHMENT_LIFECYCLE' && /Only translated-pdf attachments can be removed/.test(err.message),
  );

  // Ambiguous paper blocked in both library_add_attachment and library_remove_attachment.
  store.getDatabase().exec("UPDATE attachments SET kind='pdf' WHERE paper_id='p'");
  await assert.rejects(
    commands.library_add_attachment({
      request: { paperId: 'p', sourcePath: extraPdf, kind: 'translated-pdf', language: 'zh-CN' },
    }),
    (err: any) => err.code === 'MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW',
  );
  await assert.rejects(
    commands.library_remove_attachment({
      request: { attachmentId: 'b', deleteFile: false },
    }),
    (err: any) => err.code === 'MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW',
  );
});

test('aiSummary, MinerU processing status, and RetainPDF writeback fences reject stale sourceRevision after PDF replacement', async (t) => {
  const { dir, paths, store, prepare } = fixture(t);
  const commands = createLibraryCommands({ appPaths: paths, store });
  const mineruCommands = createMineruCacheCommands({
    store,
    appPaths: paths,
    appSettings: { load: () => ({}) },
  });

  // Replace primary PDF on 'p' -> sourceRevision advances from 0 to 1.
  const before = store.getPaper('p');
  assert.equal(before.sourceRevision, 0);
  const replaced = store.commitPdfAttachments(prepare([file('c'), file('b', 'translated-pdf')], 'replace-op'));
  assert.equal(replaced.sourceRevision, 1);

  // 1) aiSummary writeback with stale sourceRevision or stale expectedUpdatedAt is rejected.
  await assert.rejects(
    commands.library_update_paper({
      request: { paperId: 'p', aiSummary: 'Stale summary', sourceRevision: 0 },
    }),
    (err: any) => err.code === 'PDF_SOURCE_REVISION_CONFLICT',
  );
  assert.equal(store.getPaper('p').aiSummary, null);

  await assert.rejects(
    commands.library_update_paper({
      request: { paperId: 'p', aiSummary: 'Stale updatedAt', expectedUpdatedAt: before.updatedAt, sourceRevision: 1 },
    }),
    /PAPER_CONFLICT/,
  );
  assert.equal(store.getPaper('p').aiSummary, null);

  const freshSummary = await commands.library_update_paper({
    request: { paperId: 'p', aiSummary: 'Fresh summary', sourceRevision: 1, expectedUpdatedAt: replaced.updatedAt },
  });
  assert.equal(freshSummary.aiSummary, 'Fresh summary');

  // 2) MinerU status writeback with stale sourceRevision is skipped without mutating DB.
  const staleMineru = await mineruCommands.library_set_paper_mineru_status({
    paperId: 'p',
    mineruStatus: 'parsed',
    mineruCacheDir: '/tmp/old-cache',
    sourceRevision: 0,
  });
  assert.equal(staleMineru.stale, true);
  assert.equal(staleMineru.skipped, true);
  assert.equal(store.getPaperProcessingStatus('p').mineruStatus, 'unknown');

  const batchSkipped = store.batchUpsertPaperProcessingStatuses([
    { paperId: 'p', mineruStatus: 'parsed', mineruCacheDir: '/tmp/old-cache', sourceRevision: 0 },
  ]);
  assert.equal(batchSkipped, 0);
  assert.equal(store.getPaperProcessingStatus('p').mineruStatus, 'unknown');

  const freshMineru = await mineruCommands.library_set_paper_mineru_status({
    paperId: 'p',
    mineruStatus: 'parsed',
    mineruCacheDir: '/tmp/rev1-cache',
    sourceRevision: 1,
  });
  assert.equal(freshMineru.mineruStatus, 'parsed');
  assert.equal(store.getPaperProcessingStatus('p').mineruStatus, 'parsed');

  // 3) RetainPDF integration blocks ambiguous papers and stale sourceRevision while preserving existing translations.
  const storageDir = path.join(dir, 'storage');
  mkdirSync(storageDir, { recursive: true });
  const srcPdf = path.join(storageDir, 'orig.pdf');
  const existingTransPdf = path.join(storageDir, 'existing-trans.pdf');
  writeFileSync(srcPdf, '%PDF-1.7\norig\n');
  writeFileSync(existingTransPdf, '%PDF-1.7\nexisting-translation\n');

  store.savePaper({
    id: 'rp-paper',
    title: 'RetainPDF Paper',
    attachments: [
      { ...file('rp-orig'), storedPath: srcPdf, contentHash: '3'.repeat(64) },
      { ...file('rp-trans', 'translated-pdf'), storedPath: existingTransPdf, language: 'zh-CN', variant: 'standard', contentHash: '4'.repeat(64) },
    ],
  });

  // Seed a RetainPDF job recorded at sourceRevision=0, then advance paper to sourceRevision=1 before download finishes.
  const downloadDir = path.join(paths.dataDir, '.retainpdf-downloads');
  mkdirSync(downloadDir, { recursive: true });
  const downloadedPath = path.join(downloadDir, 'job-stale.pdf');
  writeFileSync(downloadedPath, '%PDF-1.7\nstale-download\n');
  writeFileSync(path.join(paths.dataDir, '.retainpdf-jobs.json'), JSON.stringify({
    version: 1,
    jobs: [{
      paperId: 'rp-paper',
      paperTitle: 'RetainPDF Paper',
      sourceRevision: 0,
      sourceAttachmentId: 'rp-orig',
      jobId: 'job-stale',
      status: 'attaching',
      downloadedPath,
      stage: 'finished',
      stageDetail: 'attaching',
      progress: 100,
      error: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      attachmentId: 'rp-trans',
      sideBySideAttachmentId: '',
      pageCountMismatch: null,
      cancelRequested: false,
      attachAttempts: 0,
    }],
  }));

  // Bump sourceRevision of rp-paper to 1 before RetainPDF resumes attaching.
  store.getDatabase().prepare("UPDATE paper_pdf_sources SET source_revision=1 WHERE paper_id='rp-paper'").run();

  const retainPdf = createRetainPdfIntegration({
    store,
    appPaths: paths,
    detectFn: async () => ({ running: true, apiBase: 'http://127.0.0.1:41000', executablePath: 'retain-pdf.exe', capabilities: {} }),
    ensureFn: async () => ({ running: true, apiBase: 'http://127.0.0.1:41000', executablePath: 'retain-pdf.exe', capabilities: {} }),
  });

  // Wait for resumeRecord to attempt attachDownloadedPdf and fail with PDF_SOURCE_CHANGED.
  let jobState: any = null;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    jobState = await retainPdf.retainpdf_get_translation({ paperId: 'rp-paper' });
    if (jobState?.status === 'failed') break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(jobState?.status, 'failed');
  assert.match(jobState?.error || '', /PDF_SOURCE_CHANGED/);
  // Existing translation must be preserved untouched!
  const preservedPaper = store.getPaper('rp-paper');
  assert.ok(preservedPaper.attachments.some((item: { id: string }) => item.id === 'rp-trans'));

  // RetainPDF also refuses to start translation on an ambiguous paper.
  store.getDatabase().exec("UPDATE attachments SET kind='pdf' WHERE paper_id='p'");
  await assert.rejects(
    retainPdf.retainpdf_start_translation({ paperId: 'p' }),
    (err: any) => err.code === 'MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW',
  );
});

test('atomic primary change persists roles, pause, history and guards both snapshot writers', (t) => {
  const { store, prepare, reopen } = fixture(t);
  const stale = store.load();
  const input = prepare([file('b'), { ...file('v', 'version-pdf'), label: 'Accepted',
    source: 'publisher', versionDate: '2026-12-01', pageCount: 7, ownership: 'external' },
  { ...file('s', 'supplementary-pdf'), label: 'Data' }, { ...file('t', 'translated-pdf'), variant: 'sbs' }]);
  const db = store.getDatabase();
  db.exec("CREATE TRIGGER keep_b BEFORE DELETE ON attachments WHEN old.id='b' BEGIN SELECT RAISE(ABORT,'deleted b'); END");
  const updated = store.commitPdfAttachments({ ...input, resultJson: '{"operationId":"op","updatedAt":0}' });
  const receipt = JSON.parse(db.prepare('SELECT result_json FROM pdf_change_operations').get().result_json);
  assert.deepEqual(receipt, { operationId: 'op', updatedAt: updated.updatedAt });
  assert.equal(updated.sourceRevision, 1);
  assert.equal(updated.primaryAttachmentId, 'b');
  assert.equal(updated.sourcePaused, true);
  assert.equal(updated.ragEnabled, false);
  const [snapshot] = store.listPaperProcessingStatusSnapshot();
  assert.equal(snapshot.sourcePaused, true);
  assert.equal(snapshot.primaryAttachmentId, 'b');
  assert.equal(snapshot.sourceRevision, 1);
  assert.deepEqual(snapshot.attachments.map((item: { id: string }) => item.id), ['b']);
  assert.equal(db.prepare('SELECT status FROM pdf_change_operations').get().status, 'committed');
  assert.equal(db.prepare("SELECT role FROM pdf_attachment_bindings WHERE attachment_id='b'").get().role, 'original');
  assert.equal(db.prepare("SELECT page_count FROM pdf_attachment_history WHERE attachment_id='a'").get().page_count, 29);
  assert.throws(() => store.save(stale), /PAPER_CONFLICT/);
  assert.throws(() => store.savePaper(stale.papers[0]), /PAPER_CONFLICT/);
  db.exec('DROP TRIGGER keep_b');
  store.save(store.load());
  const current = reopen();
  assert.deepEqual(current.getPaper('p'), updated);
  assert.equal(current.load().papers[0].attachments[2].variant, 'sbs');
  assert.partialDeepStrictEqual(updated.attachments[3], input.attachments[1]);
});

test('late transaction failure rolls back source, history and bindings, relocation keeps revision', (t) => {
  const { store, prepare } = fixture(t);
  const db = store.getDatabase();
  const before = store.getPaper('p');
  const request = prepare([]);
  db.exec("CREATE TRIGGER fail BEFORE UPDATE ON pdf_change_operations BEGIN SELECT RAISE(ABORT,'fault'); END");
  assert.throws(() => store.commitPdfAttachments(request), /fault/);
  assert.deepEqual(store.getPaper('p'), before);
  assert.equal(db.prepare('SELECT count(*) n FROM pdf_attachment_history').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM pdf_attachment_bindings').get().n, 2);
  db.exec('DROP TRIGGER fail');
  const moved = store.commitPdfAttachments(prepare([{ ...before.attachments[0], storedPath: file('m').storedPath },
    before.attachments[1]], 'move'));
  assert.equal(moved.sourceRevision, before.sourceRevision);
  assert.equal(moved.sourcePaused, false);
  assert.equal(db.prepare('SELECT old_locator FROM pdf_path_aliases').get().old_locator, before.attachments[0].storedPath);
  assert.throws(() => store.commitPdfAttachments(request), /PAPER_CONFLICT/);
  assert.throws(() => store.commitPdfAttachments({ ...request, expectedUpdatedAt: moved.updatedAt, requestHash: 'different' }));
  const removed = store.commitPdfAttachments({ ...request, expectedUpdatedAt: moved.updatedAt });
  assert.equal(removed.primaryAttachmentId, null);
  assert.equal(removed.sourcePaused, true);
});

test('translation edits reject stale snapshots even if an older writer refreshes updatedAt', (t) => {
  const { store, prepare } = fixture(t);
  const stale = store.getPaper('p');
  const [original, translation] = store.getPaper('p').attachments;
  const db = store.getDatabase();
  db.exec("CREATE TRIGGER keep_a BEFORE UPDATE ON attachments WHEN old.id='a' BEGIN SELECT RAISE(ABORT,'updated a'); END");
  const updated = store.commitPdfAttachments(prepare([original, { ...translation, variant: 'sbs' }]));
  assert.equal(updated.sourceRevision, 0);
  assert.equal(updated.sourcePaused, false);
  stale.updatedAt = updated.updatedAt + 2;
  assert.throws(() => store.savePaper(stale), /PAPER_CONFLICT/);
  assert.equal(store.queryPapers({}).papers[0].attachments[1].variant, 'sbs');
});

test('foreign IDs, duplicate IDs and operation mismatches cannot replace bindings', (t) => {
  const { store, prepare } = fixture(t);
  store.savePaper({ id: 'other', title: 'Other', attachments: [file('foreign')] });
  const before = store.getPaper('p');
  const request = prepare([file('foreign')]);
  assert.throws(() => store.commitPdfAttachments(request), /ATTACHMENT_PAPER_MISMATCH/);
  assert.throws(() => store.commitPdfAttachments({ ...request, attachments: [file('a'), file('a', 'version-pdf')] }), /INVALID_ATTACHMENT_ID/);
  assert.throws(() => store.commitPdfAttachments({ ...request, attachments: [], requestHash: 'other' }), /PDF_OPERATION_CONFLICT/);
  assert.deepEqual(store.getPaper('p'), before);
  assert.equal(store.getPaper('other').primaryAttachmentId, 'foreign');
});

test('switching back advances the revision and keeps supplemental ownership across restart', (t) => {
  const { store, prepare, reopen } = fixture(t);
  const a = file('a');
  const b = file('b');
  const supplement = { ...file('c', 'supplementary-pdf'), ownership: false };
  const first = store.commitPdfAttachments(prepare([{ ...a, kind: 'version-pdf' }, b, supplement]));
  assert.equal(first.sourceRevision, 1);
  const second = store.commitPdfAttachments(prepare([a, { ...b, kind: 'version-pdf' }, supplement], 'back'));
  assert.equal(second.sourceRevision, 2);
  assert.equal(second.sourcePaused, true);
  const restored = reopen().getPaperSummary('p');
  assert.equal(restored.primaryAttachmentId, 'a');
  assert.equal(restored.attachments[2].ownership, false);
});

test('verified relocation upgrades a placeholder hash without changing the source revision', (t) => {
  const { store, prepare, reopen } = fixture(t);
  const [a, b] = store.getPaper('p').attachments;
  const verified = { ...a, contentHash: 'a'.repeat(64), storedPath: file('verified').storedPath };
  const moved = store.commitPdfAttachments(prepare([verified, b]));
  assert.equal(moved.sourceRevision, 0);
  assert.equal(moved.sourcePaused, false);
  assert.equal(store.getDatabase().prepare('SELECT content_hash FROM paper_pdf_sources').get().content_hash, verified.contentHash);
  const conflict = prepare([{ ...a, contentHash: 'b'.repeat(64) }, b], 'conflict');
  assert.throws(() => store.commitPdfAttachments(conflict), /ATTACHMENT_CONTENT_CHANGED/);
  assert.deepEqual(reopen().getPaper('p'), moved);
});

test('attachment tools count detached history and pending excerpt locations without opening PDFs', async t => {
  const { store } = fixture(t);
  const db = store.getDatabase();
  db.prepare(`INSERT INTO pdf_attachment_history (paper_id,attachment_id,operation_id,source_revision,
    kind,file_name,created_at) VALUES ('p','old','removed',1,'pdf','old.pdf',1)`).run();
  const commands = require('../electron/backend/pdfLocators.cjs').createPdfLocatorCommands({
    store,
    readAnchors: () => ['a', 'b', 'old'].map(id => ({
      noteId: 'n', anchor: { id, pdfLocation: { attachmentId: id } },
    })),
    readPages: () => { throw Error('Summary must not open the PDF'); },
  });
  const command = 'library_attachment_tool_summary';
  const { validateIpcArgs, validateIpcResult } = require('../electron/ipcCommandRegistry.cjs');
  const { isRendererCommandAllowed } = require('../electron/ipcAllowlist.cjs');
  assert.equal(isRendererCommandAllowed(command), true);
  assert.equal(validateIpcArgs(command, { paperId: 'p' }), true);
  assert.throws(() => validateIpcArgs(command, { paperId: 'p', path: '/private.pdf' }), /IPC_INVALID_ARGS/);
  assert.throws(() => validateIpcResult(command, { detachedCount: -1, pendingReviewCount: 2 }), /IPC_INVALID_RESULT/);
  const getSummary = async () => {
    const summary = await commands.library_attachment_tool_summary({ paperId: 'p' });
    assert.equal(validateIpcResult(command, summary), true);
    return summary;
  };
  assert.deepEqual(await getSummary(), { detachedCount: 1, pendingReviewCount: 1 });
  db.prepare(`INSERT INTO pdf_locator_mappings
    (id,paper_id,attachment_id,note_id,anchor_id,action,content_hash) VALUES ('choice','p','a','n','old','accept','a')`).run();
  assert.deepEqual(await getSummary(), { detachedCount: 1, pendingReviewCount: 0 });
});

test('known processing counts hydrate only the primary PDF and batch calibration writes it back', t => {
  const { store } = fixture(t);
  const db = store.getDatabase();
  db.prepare("UPDATE attachments SET page_count=NULL WHERE paper_id='p'").run();
  const sourceRevision = store.getPaper('p').sourceRevision;
  store.upsertPaperProcessingStatus({ paperId: 'p', pageCount: 16, sourceRevision });
  db.prepare("UPDATE attachments SET page_count=NULL WHERE paper_id='p'").run();
  const paper = store.getPaper('p');
  assert.equal(paper.attachments.find((a: { id: string }) => a.id === 'a').pageCount, 16);
  assert.equal(paper.attachments.find((a: { id: string }) => a.id === 'b').pageCount, null);
  store.batchUpsertPaperProcessingStatuses([{ paperId: 'p', pageCount: 18, sourceRevision }]);
  assert.equal(db.prepare("SELECT page_count FROM attachments WHERE id='a'").get().page_count, 18);
  assert.equal(db.prepare("SELECT page_count FROM attachments WHERE id='b'").get().page_count, null);
  store.savePaper({ ...paper, title: 'A metadata edit from the earlier snapshot' });
  assert.equal(db.prepare("SELECT page_count FROM attachments WHERE id='a'").get().page_count, 18);
});
