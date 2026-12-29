import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { previewAttachmentChange, commitAttachmentChange, resolvePrimaryPdfState } = require('../electron/backend/pdfAttachmentLifecycle.cjs');

test('primary PDF state distinguishes missing, single, and ambiguous originals', () => {
  assert.equal(resolvePrimaryPdfState({ id: 'p', attachments: [] }).state, 'missing');
  assert.deepEqual(resolvePrimaryPdfState({ id: 'p', attachments: [{ id: 'a', kind: 'translated-pdf' }] }).candidateAttachmentIds, []);
  assert.equal(resolvePrimaryPdfState({ id: 'p', attachments: [{ id: 'a', kind: 'pdf', storedPath: 'a.pdf' }] }).state, 'single');
  assert.equal(resolvePrimaryPdfState({ id: 'p', attachments: [{ id: 'a', kind: 'pdf' }, { id: 'b', kind: 'pdf' }] }).state, 'ambiguous');
});

test('relocate preview permits same content and blocks changed content without touching files', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paperquay-pdf-lifecycle-'));
  try {
    const current = path.join(root, 'current.pdf');
    const same = path.join(root, 'same.pdf');
    const changed = path.join(root, 'changed.pdf');
    await fs.writeFile(current, '%PDF-1.7\nsame\n');
    await fs.copyFile(current, same);
    await fs.writeFile(changed, '%PDF-1.7\nchanged\n');
    const hash = require('../electron/backend/utils.cjs').hashFile;
    const paper = { id: 'p', updatedAt: 7, attachments: [{ id: 'a', paperId: 'p', kind: 'pdf', storedPath: current, contentHash: await hash(current), missing: false }] };
    const samePreview = await previewAttachmentChange({ store: { getPaper: () => paper, loadSettings: () => ({}) }, appPaths: {} }, { paperId: paper.id, action: 'relocate', attachmentId: 'a', newPath: same });
    assert.deepEqual(samePreview.blockedReasons, []);
    assert.equal(samePreview.affectedFiles[1].sameContent, true);
    const changedPreview = await previewAttachmentChange({ store: { getPaper: () => paper, loadSettings: () => ({}) }, appPaths: {} }, { paperId: paper.id, action: 'relocate', attachmentId: 'a', newPath: changed });
    assert.deepEqual(changedPreview.blockedReasons, ['CONTENT_CHANGED_REQUIRES_REPLACE']);
    assert.equal(paper.attachments[0].storedPath, current);
    assert.equal(await fs.readFile(current, 'utf8'), '%PDF-1.7\nsame\n');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a changed candidate, shared storage, replay, and failed persistence protect existing files', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pq-change-'));
  const appPaths = { dataDir, libraryPath: path.join(dataDir, 'library.json'),
    libraryDatabasePath: path.join(dataDir, 'library.sqlite'), configPath: path.join(dataDir, 'settings.json') };
  const store = require('../electron/backend/libraryStore.cjs').createLibraryStore(appPaths);
  t.after(async () => { store.close(); await fs.rm(dataDir, { recursive: true, force: true }); });
  const library = store.load();
  const storageDir = path.join(dataDir, 'managed');
  library.settings.storageDir = storageDir;
  library.papers.push({ id: 'p', title: 'Example', attachments: [], importedAt: 1, updatedAt: 1, pages: '676–682' });
  store.save(library);
  const context = { appPaths, store };
  const sourcePath = path.join(dataDir, 'source.pdf');
  const pdf = await require('pdf-lib').PDFDocument.create();
  pdf.addPage();
  await fs.writeFile(sourcePath, await pdf.save());
  const add = { paperId: 'p', action: 'attach-original', sourcePath };
  const denied = await previewAttachmentChange({ ...context, pathPolicy: { isReadAllowed: () => false } }, add);
  assert.deepEqual(denied.blockedReasons, ['PATH_NOT_AUTHORIZED']);
  assert.equal(denied.affectedFiles.length, 0);
  async function prepare(request) {
    const { previewVersion, expectedUpdatedAt, blockedReasons } = await previewAttachmentChange(context, request);
    assert.deepEqual(blockedReasons, []);
    return { ...request, previewVersion, expectedUpdatedAt, requestId: crypto.randomUUID() };
  }
  const stale = await prepare(add);
  pdf.addPage();
  await fs.writeFile(sourcePath, await pdf.save());
  await assert.rejects(commitAttachmentChange(context, stale), /PREVIEW_CONFLICT/);
  const request = await prepare(add);
  const fail = { ...context, store: { ...store, commitPdfAttachments() { throw new Error('injected'); } } };
  await assert.rejects(commitAttachmentChange(fail, request), /injected/);
  assert.deepEqual(await fs.readdir(storageDir), []);
  const added = await commitAttachmentChange(context, request);
  assert.deepEqual(await commitAttachmentChange(context, request), added);
  await assert.rejects(commitAttachmentChange(context, { ...request, importMode: 'keep' }), /REQUEST_ID_CONFLICT/);
  assert.deepEqual((await previewAttachmentChange(context, add)).blockedReasons, ['PRIMARY_ALREADY_EXISTS']);
  const file = added.attachments[0].storedPath;
  const { createLibraryCommands } = require('../electron/backend/libraryCommands.cjs');
  const commands = createLibraryCommands({ ...context, pathPolicy: {
    isReadAllowed: () => true, isWriteAllowed: () => true,
  } });
  const destination = path.join(dataDir, 'export.pdf');
  const exportArgs = { request: { paperId: 'p', attachmentId: added.primaryAttachmentId, destination } };
  await commands.library_export_pdf_copy(exportArgs);
  assert.deepEqual(await fs.readFile(destination), await fs.readFile(file));
  await assert.rejects(commands.library_export_pdf_copy(exportArgs), /EEXIST/);
  const alias = path.join(dataDir, 'alias.pdf');
  await fs.link(file, alias);
  const remove = { paperId: 'p', action: 'remove', attachmentId: added.primaryAttachmentId, deleteFile: true };
  const shared = await previewAttachmentChange(context, remove);
  assert.deepEqual(shared.blockedReasons, ['SHARED_FILE_CANNOT_BE_DELETED']);
  assert.equal(shared.after.primaryAttachmentId, null);
  assert.equal(store.getPaper('p').attachments.length, 1);
  await fs.unlink(alias);
  const deletion = await prepare(remove);
  const crash = { ...context, store: { ...store, commitPdfAttachments(args) {
    store.commitPdfAttachments(args);
    throw new Error('simulated exit after database commit');
  } } };
  await assert.rejects(commitAttachmentChange(crash, deletion), /simulated exit/);
  assert.equal(store.getPaper('p').primaryAttachmentId, null);
  await fs.access(file);
  await require('../electron/backend/pdfAttachmentLifecycle.cjs').recoverAttachmentChanges(context);
  const deleted = await commitAttachmentChange(context, deletion);
  assert.equal(deleted.deletedFile, true);
  assert.deepEqual(await fs.readdir(storageDir), []);
  assert.deepEqual(await fs.readFile(sourcePath), Buffer.from(await pdf.save()));
});
test('changed source never probes legacy MinerU cache or another revision', () => {
  const { buildMineruCachePathCandidates } = require('../src/shared/mineruCachePaths.cjs');
  const item = { workspaceId: 'native-library:p', itemKey: 'p', title: 'Example' };
  const paths = revision => buildMineruCachePathCandidates('root', { ...item, sourceRevision: revision })
    .map(row => row.directory);
  assert.equal(paths(1).length, 1);
  assert.ok(!paths(0).includes(paths(1)[0]));
  assert.notEqual(paths(1)[0], paths(2)[0]);
});

function assertNoAbsolutePaths(serialized, forbiddenSubstrings = []) {
  for (const needle of forbiddenSubstrings) {
    if (!needle) continue;
    assert.ok(!serialized.includes(needle), `Found forbidden path fragment "${needle}" in ${serialized}`);
  }
  assert.ok(!/[a-zA-Z]:[\\/]/.test(serialized), `Found Windows drive path in ${serialized}`);
  assert.ok(!/"storedPath"|"originalPath"|"real"|"library"|"temp"|"destination"/.test(serialized),
    `Found forbidden path field in ${serialized}`);
  assert.ok(!/"attachments"\s*:/.test(serialized), `Found raw attachments array in persisted result_json: ${serialized}`);
}

async function createSamplePdf(filePath, pageCount = 1) {
  const pdf = await require('pdf-lib').PDFDocument.create();
  for (let i = 0; i < pageCount; i += 1) pdf.addPage();
  const bytes = await pdf.save();
  await fs.writeFile(filePath, bytes);
  return bytes;
}

test('duplicate translation preview identifies a unique edition using stored or probed hashes', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pq-duplicate-translation-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const sourcePath = path.join(root, 'candidate.pdf');
  const different = path.join(root, 'other.pdf');
  await createSamplePdf(sourcePath, 1);
  await createSamplePdf(different, 2);
  const historical = path.join(root, 'legacy.pdf');
  await fs.copyFile(sourcePath, historical);
  const hash = (await require('../electron/backend/utils.cjs').hashFile(sourcePath)).toUpperCase();
  const legacy = { id: 'legacy', paperId: 'p', kind: 'translated-pdf', storedPath: historical, contentHash: '' };
  const paper = { id: 'p', updatedAt: 7, attachments: [
    { ...legacy, id: 'other', storedPath: different }, legacy,
  ] };
  const context = { store: { getPaper: () => paper, loadSettings: () => ({}) }, appPaths: { dataDir: root } };
  async function duplicate(action = 'attach-translation') {
    const before = structuredClone(paper);
    const preview = await previewAttachmentChange(context, { paperId: 'p', action, sourcePath, importMode: 'keep' });
    assert.deepEqual(preview.blockedReasons, ['DUPLICATE_CONTENT']);
    assert.deepEqual(paper, before);
    return preview.duplicateAttachmentId;
  }
  assert.equal(await duplicate(), 'legacy');
  assert.equal(await duplicate('attach-version'), undefined);
  paper.attachments.push({ ...legacy, id: 'second', contentHash: hash });
  assert.equal(await duplicate(), undefined);
  legacy.kind = 'supplementary-pdf';
  assert.equal(await duplicate(), 'second');
  paper.attachments.pop();
  assert.equal(await duplicate(), undefined);
});

test('previewVersion includes sourcePaused & sourceStatus, preserves unknown-not-zero, and checks uppercase duplicate hashes', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pq-preview-token-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const pdfA = path.join(root, 'a.pdf');
  const pdfB = path.join(root, 'b.pdf');
  await createSamplePdf(pdfA, 1);
  await createSamplePdf(pdfB, 2);
  const { hashFile } = require('../electron/backend/utils.cjs');
  const hashA = (await hashFile(pdfA)).toUpperCase();

  let currentPaper = {
    id: 'p1',
    updatedAt: 10,
    sourceRevision: 1,
    sourcePaused: false,
    sourceStatus: 'single',
    primaryAttachmentId: 'att-a',
    ragEnabled: true,
    attachments: [{
      id: 'att-a', paperId: 'p1', kind: 'pdf', storedPath: pdfA, fileName: 'a.pdf',
      contentHash: hashA, ownership: 'managed', missing: false, pageCount: 1,
    }],
  };
  const context = {
    appPaths: {},
    store: {
      getPaper: () => currentPaper,
      loadSettings: () => ({ storageDir: path.join(root, 'managed') }),
    },
  };

  // Unknown impacts must be null, never coerced to 0.
  const preview1 = await previewAttachmentChange(context, {
    paperId: 'p1', action: 'replace', attachmentId: 'att-a', sourcePath: pdfB,
  });
  assert.deepEqual(preview1.blockedReasons, []);
  for (const key of ['qaSessions', 'bookmarks', 'references', 'notes', 'anchors', 'readingProgress']) {
    const entry = preview1.affectedLocators.find(item => item.type === key);
    assert.equal(entry?.count, null, `Expected unknown locator ${key} to be null, not 0`);
  }
  for (const key of ['parseCache', 'index', 'RetainPDF', 'RAG', 'MinerU']) {
    const entry = preview1.affectedJobs.find(item => item.type === key);
    assert.equal(entry?.count, null, `Expected unknown job/cache ${key} to be null, not 0`);
  }

  // Flipping sourcePaused must change previewVersion digest (P0-10).
  currentPaper = { ...currentPaper, sourcePaused: true };
  const previewPaused = await previewAttachmentChange(context, {
    paperId: 'p1', action: 'replace', attachmentId: 'att-a', sourcePath: pdfB,
  });
  assert.notEqual(preview1.previewVersion.split('.')[1], previewPaused.previewVersion.split('.')[1]);

  // Case-insensitive duplicate contentHash check (uppercase stored hash vs lowercase incoming hash).
  const dupPreview = await previewAttachmentChange(context, {
    paperId: 'p1', action: 'attach-version', sourcePath: pdfA,
  });
  assert.deepEqual(dupPreview.blockedReasons, ['DUPLICATE_CONTENT']);

  // Ambiguous paper blocks generic replace, exposes sourceStatus/primaryAttachmentId=null, and allows set-primary / resolve-primary.
  currentPaper = {
    ...currentPaper,
    sourceStatus: 'ambiguous',
    primaryAttachmentId: null,
    attachments: [
      { id: 'att-a', paperId: 'p1', kind: 'pdf', storedPath: pdfA, fileName: 'a.pdf', contentHash: hashA.toLowerCase(), ownership: 'managed', missing: false, pageCount: 1 },
      { id: 'att-b', paperId: 'p1', kind: 'pdf', storedPath: pdfB, fileName: 'b.pdf', contentHash: await hashFile(pdfB), ownership: 'managed', missing: false, pageCount: 2 },
    ],
  };
  const state = resolvePrimaryPdfState(currentPaper);
  assert.equal(state.sourceStatus, 'ambiguous');
  assert.equal(state.state, 'ambiguous');
  assert.equal(state.primaryAttachmentId, null);
  assert.deepEqual(state.candidateAttachmentIds, ['att-a', 'att-b']);

  const blockedGeneric = await previewAttachmentChange(context, {
    paperId: 'p1', action: 'remove', attachmentId: 'att-a',
  });
  assert.deepEqual(blockedGeneric.blockedReasons, ['MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW']);

  for (const resolveAction of ['set-primary', 'resolve-primary']) {
    const resolvedPreview = await previewAttachmentChange(context, {
      paperId: 'p1', action: resolveAction, attachmentId: 'att-b', originalAttachmentId: null,
    });
    assert.deepEqual(resolvedPreview.blockedReasons, []);
    assert.equal(resolvedPreview.before.sourceStatus, 'ambiguous');
    assert.equal(resolvedPreview.after.sourceStatus, 'single');
    assert.equal(resolvedPreview.after.primaryAttachmentId, 'att-b');
    assert.equal(resolvedPreview.after.sourceRevision, 2);
  }
});

test('sanitized result_json persists zero paths, replay re-hydrates live attachments without overwriting newer versions, and dispatchRebuild follows Contract 5', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pq-contract35-'));
  const appPaths = {
    dataDir,
    libraryPath: path.join(dataDir, 'library.json'),
    libraryDatabasePath: path.join(dataDir, 'library.sqlite'),
    configPath: path.join(dataDir, 'settings.json'),
  };
  const store = require('../electron/backend/libraryStore.cjs').createLibraryStore(appPaths);
  t.after(async () => { store.close(); await fs.rm(dataDir, { recursive: true, force: true }); });
  const storageDir = path.join(dataDir, 'managed');
  const library = store.load();
  library.settings.storageDir = storageDir;
  library.papers.push({ id: 'p', title: 'Contract Test', attachments: [], importedAt: 1, updatedAt: 1, ragEnabled: true });
  store.save(library);

  const src1 = path.join(dataDir, 'v1.pdf');
  const src2 = path.join(dataDir, 'v2.pdf');
  const src3 = path.join(dataDir, 'v3.pdf');
  await createSamplePdf(src1, 1);
  await createSamplePdf(src2, 2);
  await createSamplePdf(src3, 3);

  const baseCtx = { appPaths, store };
  async function commitWith(ctx, request) {
    const preview = await previewAttachmentChange(ctx, request);
    assert.deepEqual(preview.blockedReasons, []);
    const req = { ...request, previewVersion: preview.previewVersion, expectedUpdatedAt: preview.expectedUpdatedAt, requestId: crypto.randomUUID() };
    const result = await commitAttachmentChange(ctx, req);
    return { req, result };
  }

  // 1. Headless rebuild=true without dispatchRebuild MUST return rebuild-not-started (never rebuild-requested) and keep source_paused=1.
  const first = await commitWith(baseCtx, { paperId: 'p', action: 'attach-original', sourcePath: src1, rebuild: true });
  assert.equal(first.result.indexStatus, 'rebuild-not-started');
  assert.notEqual(first.result.indexStatus, 'rebuild-requested');
  assert.deepEqual(first.result.rebuild, {
    requested: true, status: 'not-started', taskId: null, reason: 'REBUILD_RUNNER_UNAVAILABLE',
  });
  assert.equal(store.getPaper('p').sourcePaused, true);
  assert.equal(first.result.sourceStatus, 'single');
  assert.equal(first.result.attachments.length, 1);

  // Verify persisted result_json & recovery_json contain ZERO paths.
  const db = store.getDatabase();
  const row1 = db.prepare('SELECT status, result_json, recovery_json, lease_owner, lease_expires_at FROM pdf_change_operations WHERE request_id=?').get(first.req.requestId);
  assert.equal(row1.status, 'completed');
  assert.equal(row1.recovery_json, '{}');
  assert.equal(row1.lease_owner, null);
  assert.equal(row1.lease_expires_at, null);
  assertNoAbsolutePaths(row1.result_json, [dataDir, storageDir, src1]);
  const parsedRow1 = JSON.parse(row1.result_json);
  assert.equal(parsedRow1.action, 'attach-original');
  assert.equal(parsedRow1.affectedAttachments.length, 1);
  assert.equal(parsedRow1.affectedAttachments[0].disposition, 'added');
  assert.equal(parsedRow1.affectedAttachments[0].ownership, 'managed');

  // 2. Replace with dispatchRebuild returning queued unpauses source_paused=0 and invokes hook only after SQLite commit.
  const dispatchCalls = [];
  const queuedCtx = {
    ...baseCtx,
    dispatchRebuild: async (payload) => {
      // Confirm SQLite commit has ALREADY landed before dispatchRebuild runs.
      const live = store.getPaper(payload.paperId);
      assert.equal(live.primaryAttachmentId, payload.primaryAttachmentId);
      assert.equal(live.sourceRevision, payload.sourceRevision);
      dispatchCalls.push(payload);
      return { status: 'queued', taskId: 'rebuild-job-1' };
    },
  };
  const second = await commitWith(queuedCtx, {
    paperId: 'p', action: 'replace', attachmentId: first.result.primaryAttachmentId, sourcePath: src2, rebuild: true,
  });
  assert.equal(dispatchCalls.length, 1);
  assert.equal(second.result.indexStatus, 'rebuild-queued');
  assert.deepEqual(second.result.rebuild, { requested: true, status: 'queued', taskId: 'rebuild-job-1', reason: null });
  assert.equal(store.getPaper('p').sourcePaused, false);

  // Replay of FIRST requestId must NOT overwrite v2 or re-run anything, and must re-hydrate live v2 attachments!
  const replayedFirst = await commitAttachmentChange(baseCtx, first.req);
  assert.equal(replayedFirst.operationId, first.result.operationId);
  assert.equal(replayedFirst.primaryAttachmentId, first.result.primaryAttachmentId);
  assert.equal(replayedFirst.attachments[0].id, second.result.primaryAttachmentId);
  assert.equal(store.getPaper('p').primaryAttachmentId, second.result.primaryAttachmentId);

  // 3. Replace with dispatchRebuild throwing keeps DB commit valid, returns rebuild-failed, and keeps source_paused=1.
  const failingCtx = {
    ...baseCtx,
    dispatchRebuild: async () => { throw Object.assign(new Error('runner down'), { code: 'RUNNER_DOWN' }); },
  };
  const third = await commitWith(failingCtx, {
    paperId: 'p', action: 'replace', attachmentId: second.result.primaryAttachmentId, sourcePath: src3, rebuild: true,
  });
  assert.equal(third.result.indexStatus, 'rebuild-failed');
  assert.deepEqual(third.result.rebuild, { requested: true, status: 'failed', taskId: null, reason: 'RUNNER_DOWN' });
  assert.equal(store.getPaper('p').sourcePaused, true);
  assert.equal(store.getPaper('p').primaryAttachmentId, third.result.primaryAttachmentId);

  // Verify rename-vs-replace interop: stale rename plan & rollback after replace cannot overwrite replaced PDF.
  const { buildPdfAssetNamePlan } = require('../electron/backend/pdfAssetGovernance.cjs');
  const { applyPdfAssetNamePlan, rollbackPdfAssetOperation } = require('../electron/backend/pdfAssetRenameExecutor.cjs');
  // Update paper title so the current attachment requires filename normalization (renameCount >= 1).
  const libBeforeRename = store.load();
  libBeforeRename.papers[0].title = 'Renamed Contract Title';
  store.save(libBeforeRename);
  const planBeforeReplace = buildPdfAssetNamePlan(store.load(), { appPaths });
  assert.ok(planBeforeReplace.renameCount >= 1, 'Expected at least 1 pending rename before replace');
  const src4 = path.join(dataDir, 'v4.pdf');
  await createSamplePdf(src4, 4);
  const replaced = await commitWith(baseCtx, {
    paperId: 'p', action: 'replace', attachmentId: third.result.primaryAttachmentId, sourcePath: src4, oldDisposition: 'version',
  });
  await assert.rejects(
    applyPdfAssetNamePlan({ store, appPaths, planHash: planBeforeReplace.planHash }),
    /PLAN_STALE/,
  );

  // Rename current PDF, then replace with oldDisposition='version' (demoting renamed attachment): undo must conflict, not overwrite.
  const libForUndo = store.load();
  libForUndo.papers[0].title = 'Undo Target Title';
  store.save(libForUndo);
  const latestPlan = buildPdfAssetNamePlan(store.load(), { appPaths });
  const renameOp = latestPlan.operations.find(op => op.executionStatus === 'rename' && op.attachmentId === replaced.result.primaryAttachmentId);
  assert.ok(renameOp, 'Expected rename operation for replaced primary PDF');
  const applied = await applyPdfAssetNamePlan({ store, appPaths, planHash: latestPlan.planHash, attachmentIds: [renameOp.attachmentId] });
  assert.equal(applied.renamedCount, 1);
  const src5 = path.join(dataDir, 'v5.pdf');
  await createSamplePdf(src5, 5);
  await commitWith(baseCtx, {
    paperId: 'p', action: 'replace', attachmentId: replaced.result.primaryAttachmentId, sourcePath: src5, oldDisposition: 'version',
  });
  const undo = await rollbackPdfAssetOperation({ store, appPaths, operationId: applied.operationId });
  assert.equal(undo.conflictCount, 1);
  assert.equal(undo.rolledBackCount, 0);
});
