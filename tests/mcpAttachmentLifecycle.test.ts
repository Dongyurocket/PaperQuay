import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { handleToolCall } = require('../electron/mcp/mcpTools.cjs');
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const lifecycle = require('../electron/backend/pdfAttachmentLifecycle.cjs');
const { dispatchRebuild } = require('../electron/backend/pdfRebuildDispatcher.cjs');
const tokens = { previewVersion: 'preview', expectedUpdatedAt: 10, requestId: 'r1' };

function fixture(t: import('node:test').TestContext) {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'mcp-pdf-'));
  const service = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => false });
  t.after(() => {
    service.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const sourcePath = path.join(dataDir, 'original.pdf');
  writeFileSync(sourcePath, '%PDF-1.4 original');
  const paperId = service.importPdfs({ paths: [sourcePath] }).imported[0].id;
  const attachments = service.getLibraryStore().getPaper(paperId).attachments;
  const attachmentId = attachments[0].id;
  service.close();
  return { service, paperId, attachmentId, sourcePath, attachments };
}

test('invalid attachment and identity requests fail before opening the library', async () => {
  const target = { paperId: 'p', attachmentId: 'a' };
  const cases: [string, object][] = [
    ['remove_original_pdf', target],
    ['remove_translated_pdf', { paperId: 'p', ...tokens }],
    ['remove_original_pdf', { ...target, ...tokens, requestId: '  ' }],
    ['swap_pdf_roles', { ...target, ...tokens }],
    ['preview_attachment_change', { ...target, action: 'remove', sourcePath: 'x' }],
    ['preview_attachment_change', { ...target, action: 'replace', sourcePath: 'x', language: 'en' }],
    ['preview_attachment_change', { ...target, action: 'relocate', newPath: 'x', deleteFile: true }],
    ['inspect_pdf_identity', {}],
    ['inspect_pdf_identity', { paperIds: [] }],
    ['inspect_pdf_identity', { paperIds: Array(501).fill('p') }],
    ['inspect_pdf_identity', { paperId: 'p', paperIds: ['p'] }],
    ['inspect_pdf_identity', { paperId: 'p', cursor: -1 }],
  ];
  for (const [name, args] of cases) {
    await assert.rejects(handleToolCall({}, name, args), { code: 'INVALID_ARGUMENTS' });
  }
});

test('preview uses read-only SQLite through async completion and rejects unauthorised paths', async (t) => {
  const { service, paperId, attachmentId, sourcePath, attachments } = fixture(t);
  service.libraryStoreFactory = () => assert.fail('opened writable store');
  const original = lifecycle.previewAttachmentChange;
  t.after(() => { lifecycle.previewAttachmentChange = original; });
  lifecycle.previewAttachmentChange = async ({ store, pathPolicy }: any, request: any) => {
    await Promise.resolve();
    assert.equal(store.getPaper(paperId).id, paperId);
    assert.equal(store.applyPaperChange, undefined);
    assert.throws(() => store.getDatabase().exec('UPDATE papers SET title = title WHERE 0'), /readonly/i);
    assert.deepEqual(store.getPaper(paperId).attachments, attachments);
    assert.ok(store.findAttachmentsByStoredPath(attachments[0].storedPath).length);
    assert.ok(pathPolicy.isReadAllowed(sourcePath));
    return request;
  };
  const args = { paperId, attachmentId, action: 'replace', sourcePath };
  const preview = await handleToolCall(service, 'preview_attachment_change', args);
  assert.deepEqual(preview, { ...args, importMode: 'copy', oldDisposition: 'detach', rebuild: false });
  await assert.rejects(handleToolCall(service, 'preview_attachment_change', {
    ...args, sourcePath: path.join(tmpdir(), 'outside.pdf'),
  }), { code: 'PATH_NOT_AUTHORIZED' });
});

test('commit keeps explicit null and false, checks role and honors the desktop guard', async (t) => {
  const { service, paperId, attachmentId } = fixture(t);
  const original = lifecycle.commitAttachmentChange;
  t.after(() => { lifecycle.commitAttachmentChange = original; });
  lifecycle.commitAttachmentChange = async ({ pathPolicy }: any, request: any) => {
    assert.ok(pathPolicy.assertReadAllowed);
    return request;
  };
  const args = { paperId, attachmentId, ...tokens };
  service.isAppRunning = () => true;
  await assert.rejects(handleToolCall(service, 'remove_original_pdf', args), { code: 'APP_RUNNING_WRITE_BLOCKED' });
  service.isAppRunning = () => false;
  await assert.rejects(handleToolCall(service, 'remove_supplementary_pdf', args), { code: 'ATTACHMENT_ROLE_CONFLICT' });
  assert.deepEqual(await handleToolCall(service, 'remove_original_pdf', { ...args, deleteFile: false }),
    { ...args, action: 'remove', deleteFile: false, rebuild: false });
  const attach = { ...tokens, paperId, sourcePath: path.join(service.appPaths.dataDir, 'test.pdf') };
  assert.deepEqual(await handleToolCall(service, 'attach_translated_pdf', attach),
    { ...attach, action: 'attach-translation', rebuild: false, importMode: 'copy' });
  const swap = { ...args, originalAttachmentId: null };
  assert.deepEqual(await handleToolCall(service, 'swap_pdf_roles', swap), { ...swap, action: 'swap', rebuild: false });
});

test('rebuild dispatcher normalizes unavailable, declined, and accepted runners', async () => {
  const request = { paperId: 'p1', primaryAttachmentId: 'a1', sourceRevision: 7, operationId: 'op1' };
  assert.deepEqual(await dispatchRebuild(request), {
    rebuild: { requested: true, status: 'not-started', taskId: null, reason: 'REBUILD_RUNNER_UNAVAILABLE' },
    indexStatus: 'rebuild-not-started',
  });
  assert.deepEqual(await dispatchRebuild({ ...request, runner: async () => ({ accepted: false }) }), {
    rebuild: { requested: true, status: 'not-started', taskId: null, reason: 'REBUILD_RUNNER_UNAVAILABLE' },
    indexStatus: 'rebuild-not-started',
  });
  assert.deepEqual(await dispatchRebuild({ ...request, runner: async (received: any) => {
    assert.deepEqual(received, request);
    return { status: 'queued', taskId: 'task-7' };
  } }), {
    rebuild: { requested: true, status: 'queued', taskId: 'task-7', reason: null },
    indexStatus: 'rebuild-queued',
  });
});

test('MCP lifecycle commit context exposes the shared rebuild dispatcher', async (t) => {
  const { service, paperId, attachmentId } = fixture(t);
  const original = lifecycle.commitAttachmentChange;
  t.after(() => { lifecycle.commitAttachmentChange = original; });
  service.pdfRebuildRunner = async () => ({ status: 'running', taskId: 'runner-task' });
  lifecycle.commitAttachmentChange = async (context: any, request: any) => {
    assert.equal(request.rebuild, true);
    return context.dispatchRebuild({
      paperId, primaryAttachmentId: attachmentId, sourceRevision: 4, operationId: 'op-mcp',
    });
  };
  const result = await handleToolCall(service, 'remove_original_pdf', {
    paperId, attachmentId, ...tokens, rebuild: true,
  });
  assert.deepEqual(result, {
    rebuild: { requested: true, status: 'running', taskId: 'runner-task', reason: null },
    indexStatus: 'rebuild-running',
  });
});

test('paused papers retain role metadata in details and both briefs but hide source reads', async (t) => {
  const { service, paperId, attachmentId } = fixture(t);
  const db = new DatabaseSync(service.appPaths.libraryDatabasePath);
  try {
    db.prepare('UPDATE paper_pdf_sources SET source_paused = 1, source_revision = 5 WHERE paper_id = ?').run(paperId);
  } finally {
    db.close();
  }
  const details = await handleToolCall(service, 'get_paper_details', { paperId });
  const brief = await handleToolCall(service, 'get_paper_brief', { paperId });
  const batch = await handleToolCall(service, 'get_papers_brief', { paperIds: [paperId] });
  for (const item of [details, brief.paper, batch.papers[0].paper]) {
    assert.equal(item.primaryAttachmentId, attachmentId);
    assert.equal(item.sourcePaused, true);
    assert.equal(item.sourceRevision, 5);
    assert.equal(item.sourceStatus, 'single');
  }
  assert.equal(details.attachments.filter((item: any) => item.kind === 'pdf').length, 1);
  assert.equal(details.attachments[0].role, 'original');
  assert.equal(details.attachments[0].available, true);
  assert.equal(brief.attachments[0].role, 'original');
  assert.equal(batch.papers[0].attachments[0].role, 'original');
  assert.ok(service.getExcludedPaperIds().has(paperId));
  for (const method of ['getPaperOutline', 'listPaperFiguresAndTables', 'readPaperFigure', 'readPaperContent']) {
    assert.throws(() => service[method]({ paperId }), { code: 'SOURCE_PAUSED' });
  }
  assert.equal(service.getDocumentOverview({ paperId }).sourcePaused, true);
});

test('identity inspection accepts one ID and pages a list without opening a writer', async (t) => {
  const { service, paperId, attachments } = fixture(t);
  const document = await require('pdf-lib').PDFDocument.create();
  document.addPage();
  writeFileSync(attachments[0].storedPath, await document.save());
  service.libraryStoreFactory = () => assert.fail('opened writable store');
  const result = await handleToolCall(service, 'inspect_pdf_identity', { paperId });
  assert.equal(result.items[0].pageCount, 1);
  const batch = await handleToolCall(service, 'inspect_pdf_identity', {
    paperIds: [paperId, 'missing'], limit: 1, cursor: 1, depth: 'deep',
  });
  assert.equal(batch.items[0].reason, 'unknown-paper');
  assert.equal(batch.nextCursor, null);
});

test('real preview, commit, replay and readback preserve one paper across version changes', async (t) => {
  const { service, paperId, attachmentId } = fixture(t);
  const { PDFDocument } = require('pdf-lib');
  async function sample(name: string, pages: number) {
    const pdf = await PDFDocument.create();
    for (let i = 0; i < pages; i++) pdf.addPage();
    const sourcePath = path.join(service.appPaths.dataDir, name + '.pdf');
    writeFileSync(sourcePath, await pdf.save());
    return sourcePath;
  }
  async function change(tool: string, action: string, options: Record<string, unknown>) {
    const args = { paperId, ...options };
    const preview = await handleToolCall(service, 'preview_attachment_change', { ...args, action });
    assert.deepEqual(preview.blockedReasons, []);
    assert.match(preview.previewVersion, /^\d+\.[a-f0-9]{64}$/);
    const request = {
      ...args, previewVersion: preview.previewVersion,
      expectedUpdatedAt: preview.expectedUpdatedAt, requestId: tool,
    };
    if (action === 'replace') {
      await assert.rejects(handleToolCall(service, tool, { ...request, oldDisposition: 'detach' }),
        { code: 'PREVIEW_CONFLICT' });
    }
    const result = await handleToolCall(service, tool, request);
    assert.equal(result.paperId, paperId);
    service.close();
    const replay = await handleToolCall(service, tool, request);
    assert.equal(result.operationId, replay.operationId);
    const details = service.getPaperDetails({ paperId });
    assert.equal(details.sourceRevision, result.sourceRevision);
    assert.equal(details.primaryAttachmentId, result.primaryAttachmentId);
    return details;
  }
  const replaced = await change('replace_original_pdf', 'replace', {
    attachmentId, sourcePath: await sample('replacement', 7), oldDisposition: 'version',
  });
  assert.equal(replaced.sourcePaused, true);
  assert.equal(replaced.attachments.find((item: any) => item.id === attachmentId).kind, 'version-pdf');
  const added = await change('attach_version_pdf', 'attach-version', {
    sourcePath: await sample('version', 8), label: 'accepted', versionDate: '2026-12-28', source: 'local',
  });
  const version = added.attachments.find((item: any) => item.label === 'accepted');
  assert.equal(version.pageCount, 8);
  const selected = await change('set_primary_pdf', 'set-primary', {
    attachmentId: version.id, originalAttachmentId: replaced.primaryAttachmentId,
  });
  assert.equal(selected.primaryAttachmentId, version.id);
  const supplement = await change('attach_supplementary_pdf', 'attach-supplementary', {
    sourcePath: await sample('supplement', 2), importMode: 'keep',
  });
  const extra = supplement.attachments.find((item: any) => item.kind === 'supplementary-pdf');
  const removed = await change('remove_supplementary_pdf', 'remove', { attachmentId: extra.id, deleteFile: false });
  assert.equal(removed.sourceRevision, selected.sourceRevision);
  assert.equal(removed.attachments.length, selected.attachments.length);
  const edited = await change('update_version_pdf', 'update-version', { attachmentId, label: 'preprint' });
  assert.equal(edited.attachments.find((item: any) => item.id === attachmentId).label, 'preprint');
  await change('remove_version_pdf', 'remove', { attachmentId });
  const translated = await change('attach_translated_pdf', 'attach-translation', {
    sourcePath: await sample('translated', 29), variant: 'standard',
  });
  const translation = translated.attachments.find((item: any) => item.kind === 'translated-pdf');
  assert.equal(translation.language, 'zh-CN');
  await change('update_translated_pdf', 'update-translation', { attachmentId: translation.id, variant: 'sbs' });
  const revised = await change('replace_translated_pdf', 'replace-translation', {
    attachmentId: translation.id, sourcePath: await sample('revised', 14),
  });
  const revisedId = revised.attachments.find((item: any) => item.kind === 'translated-pdf').id;
  assert.equal(revised.attachments.find((item: any) => item.id === revisedId).language, 'zh-CN');
  const swapped = await change('swap_pdf_roles', 'swap', {
    originalAttachmentId: version.id, attachmentId: revisedId, language: 'fr',
  });
  assert.equal(swapped.primaryAttachmentId, revisedId);
  const detached = await change('remove_translated_pdf', 'remove', { attachmentId: version.id });
  assert.equal(existsSync(version.storedPath), true);
  assert.ok(!detached.attachments.some((item: any) => item.id === version.id));
  const demoted = await change('demote_original_pdf', 'demote', { attachmentId: revisedId });
  assert.equal(demoted.primaryAttachmentId, null);
  assert.equal(demoted.attachments.find((item: any) => item.id === revisedId).language, 'zh-CN');
  const sourcePath = await sample('new', 3);
  const original = await change('attach_original_pdf', 'attach-original', { sourcePath });
  const relocated = await change('relocate_attachment', 'relocate', {
    attachmentId: original.primaryAttachmentId, newPath: sourcePath,
  });
  assert.equal(relocated.sourceRevision, original.sourceRevision);
  const empty = await change('remove_original_pdf', 'remove', { attachmentId: original.primaryAttachmentId });
  assert.equal(empty.primaryAttachmentId, null);
});

test('MCP imports persist ownership even for keep inside managed storage', (t) => {
  const { service, attachments } = fixture(t);
  const storage = path.dirname(attachments[0].storedPath);
  for (const importMode of ['keep', 'copy', 'move']) {
    const file = path.join(storage, importMode + '.pdf');
    writeFileSync(file, '%PDF-1.4 ' + importMode);
    const paperId = service.importPdfs({ paths: [file], importMode }).imported[0].id;
    const expected = importMode === 'keep' ? 'external' : 'managed';
    assert.equal(service.getPaperDetails({ paperId }).attachments[0].ownership, expected);
    const preview = service.previewDeletePapers({ paperIds: [paperId], deleteFiles: true });
    assert.equal(preview.papers[0].attachments[0].willDelete, importMode !== 'keep');
  }
});

test('managed deletion requires an unchanged preview and leaves the import source intact', async (t) => {
  const { service, paperId } = fixture(t);
  const file = path.join(service.appPaths.dataDir, 'delete.pdf');
  const pdf = await require('pdf-lib').PDFDocument.create();
  pdf.addPage();
  writeFileSync(file, await pdf.save());
  const targetId = service.importPdfs({ paths: [file], importMode: 'copy' }).imported[0].id;
  const target = service.getPaperDetails({ paperId: targetId }).attachments[0];
  const args = { paperId: targetId, attachmentId: target.id, deleteFile: true };
  const preview = await service.previewAttachmentChange({ ...args, action: 'remove' });
  assert.deepEqual(preview.blockedReasons, []);
  const request = { ...args, previewVersion: preview.previewVersion, expectedUpdatedAt: preview.expectedUpdatedAt, requestId: 'delete' };
  await assert.rejects(service.removeOriginalPdf({ ...request, expectedUpdatedAt: 0 }), { code: 'PAPER_CONFLICT' });
  assert.ok(existsSync(target.storedPath));
  assert.equal((await service.removeOriginalPdf(request)).deletedFile, true);
  assert.equal(existsSync(target.storedPath), false);
  assert.ok(existsSync(file));
  assert.ok(service.getPaperDetails({ paperId }).primaryAttachmentId);
});
