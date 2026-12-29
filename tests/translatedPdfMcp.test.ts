import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { PDFDocument } = require('pdf-lib');
const { handleToolCall } = require('../electron/mcp/mcpTools.cjs');
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');

function cleanupDir(dir: string) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error: any) {
    console.warn(`cleanup skipped for ${dir}: ${error?.code ?? error}`);
  }
}

function setupFixture(isAppRunning: () => boolean = () => false) {
  const dir = mkdtempSync(path.join(tmpdir(), 'paperquay-translated-pdf-mcp-'));
  const storageDir = path.join(dir, 'storage');
  mkdirSync(storageDir, { recursive: true });
  const store = createLibraryStore({
    dataDir: dir,
    libraryDatabasePath: path.join(dir, 'paperquay-library.sqlite'),
  });
  const library = store.load();
  library.settings.storageDir = storageDir;
  store.save(library);
  store.close();
  return { dir, storageDir, service: new PaperQuayKnowledgeService({ dataDir: dir, isAppRunning }) };
}

function writeFakePdf(dir: string, name: string, marker = name) {
  const filePath = path.join(dir, name);
  writeFileSync(filePath, `%PDF-1.4 fake test bytes ${marker}`);
  return filePath;
}

async function writePdf(dir: string, name: string) {
  const document = await PDFDocument.create();
  const width = 600 + [...name].reduce((sum, character) => sum + character.charCodeAt(0), 0) % 100;
  document.addPage([width, 720]);
  const filePath = path.join(dir, name);
  writeFileSync(filePath, await document.save());
  return filePath;
}

async function previewAndCommit(service: any, tool: string, action: string, args: Record<string, any>) {
  const preview = await handleToolCall(service, 'preview_attachment_change', { ...args, action });
  assert.deepEqual(preview.blockedReasons, []);
  return handleToolCall(service, tool, {
    ...args,
    previewVersion: preview.previewVersion,
    expectedUpdatedAt: preview.expectedUpdatedAt,
    requestId: `translated-${tool}-${Date.now()}`,
  });
}

test('legacy translated PDF writes return PREVIEW_REQUIRED without changing files or attachments', async (t) => {
  const { dir, service } = setupFixture();
  t.after(() => { service.close(); cleanupDir(dir); });
  const original = writeFakePdf(dir, 'original.pdf');
  const paperId = service.importPdfs({ paths: [original] }).imported[0].id as string;
  const sourcePath = writeFakePdf(dir, 'translation.pdf');
  const before = service.getPaperDetails({ paperId });

  await assert.rejects(
    handleToolCall(service, 'attach_translated_pdf', { paperId, sourcePath }),
    (error: any) => error.code === 'PREVIEW_REQUIRED'
      && error.details.previewTool === 'preview_attachment_change'
      && error.details.action === 'attach-translation',
  );
  await assert.rejects(
    handleToolCall(service, 'remove_translated_pdf', { paperId }),
    (error: any) => error.code === 'PREVIEW_REQUIRED' && error.details.action === 'remove',
  );
  assert.deepEqual(service.getPaperDetails({ paperId }).attachments, before.attachments);
  assert.equal(existsSync(sourcePath), true);
});

test('translated PDF add and removal use a complete preview-to-commit flow', async (t) => {
  const { dir, storageDir, service } = setupFixture();
  t.after(() => { service.close(); cleanupDir(dir); });
  const original = await writePdf(storageDir, 'original.pdf');
  const paperId = service.importPdfs({ paths: [original] }).imported[0].id as string;
  const sourcePath = await writePdf(storageDir, 'translation.pdf');

  const attached = await previewAndCommit(service, 'attach_translated_pdf', 'attach-translation', {
    paperId, sourcePath, language: 'zh-CN', variant: 'standard', rebuild: false,
  });
  assert.equal(attached.action, 'attach-translation');
  assert.equal(attached.indexStatus, 'unchanged');
  const attachment = service.getPaperDetails({ paperId }).attachments
    .find((item: any) => item.kind === 'translated-pdf');
  assert.ok(attachment);
  assert.equal(attachment.language, 'zh-CN');
  assert.equal(existsSync(attachment.storedPath), true);

  const removed = await previewAndCommit(service, 'remove_translated_pdf', 'remove', {
    paperId, attachmentId: attachment.id,
  });
  assert.equal(removed.deletedFile, false);
  assert.equal(existsSync(attachment.storedPath), true);
  assert.equal(service.getPaperDetails({ paperId }).attachments.some((item: any) => item.id === attachment.id), false);
});

test('deleteFile true is honored only after preview binds the specific managed translation', async (t) => {
  const { dir, storageDir, service } = setupFixture();
  t.after(() => { service.close(); cleanupDir(dir); });
  const original = await writePdf(storageDir, 'original.pdf');
  const paperId = service.importPdfs({ paths: [original] }).imported[0].id as string;
  const sourcePath = await writePdf(storageDir, 'translation.pdf');
  await previewAndCommit(service, 'attach_translated_pdf', 'attach-translation', { paperId, sourcePath });
  const attachment = service.getPaperDetails({ paperId }).attachments
    .find((item: any) => item.kind === 'translated-pdf');
  const removed = await previewAndCommit(service, 'remove_translated_pdf', 'remove', {
    paperId, attachmentId: attachment.id, deleteFile: true,
  });
  assert.equal(removed.deletedFile, true);
  assert.equal(existsSync(attachment.storedPath), false);
  assert.equal(existsSync(sourcePath), true);
});

test('protocol validation rejects unknown translated PDF fields and preserves explicit false', async (t) => {
  const { dir, storageDir, service } = setupFixture();
  t.after(() => { service.close(); cleanupDir(dir); });
  await assert.rejects(
    handleToolCall(service, 'attach_translated_pdf', { paperId: 'p', sourcePath: 'x', unexpected: true }),
    { code: 'INVALID_ARGUMENTS' },
  );
  const original = await writePdf(storageDir, 'original.pdf');
  const paperId = service.importPdfs({ paths: [original] }).imported[0].id as string;
  const sourcePath = await writePdf(storageDir, 'translation.pdf');
  const preview = await handleToolCall(service, 'preview_attachment_change', {
    paperId, action: 'attach-translation', sourcePath, rebuild: false,
  });
  const result = await handleToolCall(service, 'attach_translated_pdf', {
    paperId, sourcePath, rebuild: false, previewVersion: preview.previewVersion,
    expectedUpdatedAt: preview.expectedUpdatedAt, requestId: 'explicit-false',
  });
  assert.equal(result.indexStatus, 'unchanged');
});
