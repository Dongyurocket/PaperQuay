import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { PDFDocument } = require('pdf-lib');
const { createLibraryCommands } = require('../electron/backend/libraryCommands.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
const { TOOLS, handleToolCall } = require('../electron/mcp/mcpTools.cjs');

type AttachmentResult = {
  id: string;
  kind: string;
  storedPath: string;
  language?: string | null;
};

function createAppPaths() {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'paperquay-translated-pdf-test-'));

  return {
    dataDir,
    configPath: path.join(dataDir, '.settings', 'paperquay.config.json'),
    mineruCacheDir: path.join(dataDir, '.mineru-cache'),
    remotePdfDownloadDir: path.join(dataDir, '.downloads', 'pdfs'),
    libraryPath: path.join(dataDir, 'paperquay-library.json'),
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
    ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite'),
    screenshotDir: path.join(dataDir, '.screenshots'),
  };
}

test('translated PDF attachments can be added, replaced, and removed', async () => {
  const appPaths = createAppPaths();
  let store: ReturnType<typeof createLibraryStore> | null = null;

  try {
    const storageDir = path.join(appPaths.dataDir, 'papers');
    const sourceDir = path.join(appPaths.dataDir, 'retainpdf-output');
    const primaryPdfPath = path.join(storageDir, 'primary.pdf');
    const firstSourcePath = path.join(sourceDir, 'v1', 'translated.pdf');
    const secondSourcePath = path.join(sourceDir, 'v2', 'translated.pdf');

    await mkdir(storageDir, { recursive: true });
    await mkdir(path.dirname(firstSourcePath), { recursive: true });
    await mkdir(path.dirname(secondSourcePath), { recursive: true });
    writeFileSync(primaryPdfPath, '%PDF-1.7\nprimary\n');
    writeFileSync(firstSourcePath, '%PDF-1.7\ntranslated-v1\n');
    writeFileSync(secondSourcePath, '%PDF-1.7\ntranslated-v2\n');

    store = createLibraryStore(appPaths);
    const library = store.load();
    library.settings.storageDir = storageDir;
    library.papers.push({
      id: 'paper-translated',
      title: 'Translated Attachment Paper',
      titleZh: '翻译附件论文',
      year: null,
      publication: null,
      doi: null,
      url: null,
      abstractText: null,
      keywords: [],
      importedAt: 1,
      updatedAt: 1,
      lastReadAt: null,
      readingProgress: 0,
      isFavorite: false,
      userNote: null,
      aiSummary: null,
      citation: null,
      source: 'local',
      sortOrder: 0,
      authors: [],
      tags: [],
      categoryIds: [],
      attachments: [{
        id: 'att-primary',
        paperId: 'paper-translated',
        kind: 'pdf',
        originalPath: primaryPdfPath,
        storedPath: primaryPdfPath,
        relativePath: 'primary.pdf',
        fileName: 'primary.pdf',
        mimeType: 'application/pdf',
        fileSize: readFileSync(primaryPdfPath).length,
        contentHash: null,
        createdAt: 1,
        missing: false,
      }],
    });
    await store.save(library);

    const commands = createLibraryCommands({ appPaths, store });
    const firstUpdate = await commands.library_add_attachment({
      request: {
        paperId: 'paper-translated',
        sourcePath: firstSourcePath,
        kind: 'translated-pdf',
        language: 'zh-CN',
      },
    });
    const firstAttachment = firstUpdate.attachments.find(
      (item: AttachmentResult) => item.kind === 'translated-pdf',
    ) as AttachmentResult | undefined;
    assert.ok(firstAttachment);
    assert.equal(firstAttachment.storedPath.includes('translated-pdfs'), true);
    assert.match(firstAttachment.storedPath, /_zh-CN\.pdf$/);
    assert.equal(firstAttachment.language, 'zh-CN');
    assert.equal(existsSync(firstAttachment.storedPath), true);
    assert.equal(readFileSync(firstAttachment.storedPath, 'utf8'), '%PDF-1.7\ntranslated-v1\n');
    assert.deepEqual(firstUpdate.attachmentOutcome, { status: 'added', attachmentId: firstAttachment.id });
    const sameFileRequest = {
      paperId: 'paper-translated', sourcePath: firstSourcePath, replaceAttachmentId: firstAttachment.id,
    };
    const sameFile = await commands.library_add_attachment({ request: sameFileRequest });
    assert.equal(sameFile.attachments.find((item) => item.id === firstAttachment.id)?.language, 'zh-CN');
    assert.equal(sameFile.updatedAt, firstUpdate.updatedAt);
    const duplicateUpdate = await commands.library_add_attachment({
      request: {
        paperId: 'paper-translated',
        sourcePath: firstSourcePath,
        kind: 'translated-pdf',
      },
    });
    assert.equal(duplicateUpdate.attachments.filter((item: AttachmentResult) => item.kind === 'translated-pdf').length, 1);
    assert.equal(duplicateUpdate.attachments.find((item: AttachmentResult) => item.kind === 'translated-pdf')?.id, firstAttachment.id);
    assert.deepEqual(duplicateUpdate.attachmentOutcome, { status: 'duplicate', attachmentId: firstAttachment.id });
    await assert.rejects(commands.library_remove_attachment({
      request: { attachmentId: 'att-primary', deleteFile: true },
    }), /Only translated-pdf attachments can be removed/);
    assert.equal(store.getPaper('paper-translated').attachments.some((item: AttachmentResult) => item.id === 'att-primary'), true);
    assert.equal(existsSync(primaryPdfPath), true);

    const secondUpdate = await commands.library_add_attachment({
      request: {
        paperId: 'paper-translated',
        sourcePath: secondSourcePath,
        kind: 'translated-pdf',
      },
    });
    const translatedAttachments = secondUpdate.attachments.filter(
      (item: AttachmentResult) => item.kind === 'translated-pdf',
    ) as AttachmentResult[];
    assert.equal(translatedAttachments.length, 2);
    const latestTranslation = translatedAttachments.find((item) => item.id !== firstAttachment.id);
    assert.ok(latestTranslation);
    assert.deepEqual(secondUpdate.attachmentOutcome, { status: 'added', attachmentId: latestTranslation.id });
    assert.equal(latestTranslation.language, 'und');
    await assert.rejects(commands.library_add_attachment({ request: {
      ...sameFileRequest, language: null,
    } }), { code: 'TRANSLATION_CONFLICT' });
    assert.notEqual(latestTranslation.storedPath, firstAttachment.storedPath);
    assert.equal(existsSync(firstAttachment.storedPath), true);
    assert.equal(existsSync(latestTranslation.storedPath), true);
    assert.equal(readFileSync(latestTranslation.storedPath, 'utf8'), '%PDF-1.7\ntranslated-v2\n');

    const removed = await commands.library_remove_attachment({
      request: { attachmentId: latestTranslation.id, deleteFile: true },
    });
    assert.equal(
      removed.attachments.some((item: AttachmentResult) => item.id === firstAttachment.id),
      true,
    );
    assert.equal(existsSync(latestTranslation.storedPath), false);
    assert.equal(existsSync(firstAttachment.storedPath), true);
    const future = Date.now() + 60_000;
    const db = store.getDatabase();
    db.prepare('UPDATE papers SET updated_at = ? WHERE id = ?').run(future, 'paper-translated');
    const cleared = await commands.library_add_attachment({ request: { ...sameFileRequest, language: null } });
    assert.deepEqual(cleared.attachmentOutcome, { status: 'replaced', attachmentId: firstAttachment.id });
    assert.equal(cleared.updatedAt, future + 1);
    assert.equal(cleared.sourceRevision, firstUpdate.sourceRevision);
    const readBinding = () => db.prepare('SELECT language FROM pdf_attachment_bindings WHERE attachment_id = ?')
      .get(firstAttachment.id).language;
    assert.equal(readBinding(), null);
    assert.equal(store.getPaper('paper-translated').attachments.find(item => item.id === firstAttachment.id)?.language, null);
    const revised = await commands.library_add_attachment({ request: { ...sameFileRequest, language: 'pt-br' } });
    assert.equal(revised.updatedAt, future + 2);
    assert.equal(readBinding(), 'pt-BR');
    await commands.library_remove_attachment({ request: { attachmentId: firstAttachment.id, deleteFile: true } });
    assert.equal(existsSync(firstAttachment.storedPath), false);
    assert.equal(existsSync(firstSourcePath), true);
    assert.equal(existsSync(secondSourcePath), true);
  } finally {
    store?.close();
    rmSync(appPaths.dataDir, { recursive: true, force: true });
  }
});

async function changePdf(commands: ReturnType<typeof createLibraryCommands>, request: Record<string, unknown>) {
  const preview = await commands.library_preview_attachment_change({ request });
  assert.deepEqual(preview.blockedReasons, []);
  return commands.library_commit_attachment_change({
    request: { ...request, previewVersion: preview.previewVersion, expectedUpdatedAt: preview.expectedUpdatedAt, requestId: crypto.randomUUID() },
  });
}

async function samplePdf(pages: number) {
  const { PDFDocument } = await import('pdf-lib');
  const pdf = await PDFDocument.create();
  for (let page = 0; page < pages; page++) pdf.addPage();
  return pdf.save();
}

test('replacing the original PDF preserves paper identity and demotes the old attachment to translated', async () => {
  const appPaths = createAppPaths();
  let store: ReturnType<typeof createLibraryStore> | null = null;
  try {
    const storageDir = path.join(appPaths.dataDir, 'papers');
    const sourceDir = path.join(appPaths.dataDir, 'incoming');
    const oldPath = path.join(storageDir, 'old-original.pdf');
    const nextPath = path.join(sourceDir, 'new-original.pdf');
    await mkdir(storageDir, { recursive: true });
    await mkdir(sourceDir, { recursive: true });
    const oldBytes = Buffer.from(await samplePdf(29));
    writeFileSync(oldPath, oldBytes);
    writeFileSync(nextPath, await samplePdf(7));
    store = createLibraryStore(appPaths);
    const library = store.load();
    library.settings.storageDir = storageDir;
    library.papers.push({
      id: 'paper-original-lifecycle',
      title: 'Lifecycle paper',
      titleZh: null,
      year: '1994',
      publication: 'AIAA',
      doi: '10.2514/3.23779',
      url: null,
      abstractText: null,
      keywords: ['keep-me'],
      importedAt: 1,
      updatedAt: 1,
      lastReadAt: null,
      readingProgress: 0,
      isFavorite: true,
      userNote: 'preserve this paper record',
      aiSummary: null,
      citation: null,
      source: 'local',
      sortOrder: 0,
      authors: [],
      tags: [{ id: 'tag-1', name: 'keep-me', color: null }],
      categoryIds: ['cat-1'],
      attachments: [{
        id: 'att-old-original',
        paperId: 'paper-original-lifecycle',
        kind: 'pdf',
        originalPath: oldPath,
        storedPath: oldPath,
        relativePath: 'old-original.pdf',
        fileName: 'old-original.pdf',
        mimeType: 'application/pdf',
        fileSize: readFileSync(oldPath).length,
        contentHash: null,
        createdAt: 1,
        missing: false,
      }],
    });
    await store.save(library);
    const commands = createLibraryCommands({ appPaths, store });

    const result = await changePdf(commands, {
      paperId: 'paper-original-lifecycle', action: 'replace', sourcePath: nextPath,
      attachmentId: 'att-old-original', oldDisposition: 'translated', language: 'zh-CN', variant: 'standard',
    });

    const saved = store.getPaper('paper-original-lifecycle');
    assert.equal(saved.id, 'paper-original-lifecycle');
    assert.equal(saved.doi, '10.2514/3.23779');
    assert.deepEqual(saved.categoryIds, ['cat-1']);
    assert.deepEqual(saved.keywords, ['keep-me']);
    assert.equal(saved.attachments.filter((item: any) => item.kind === 'pdf').length, 1);
    const oldAttachment = saved.attachments.find((item: any) => item.id === 'att-old-original');
    const newAttachment = saved.attachments.find((item: any) => item.kind === 'pdf');
    assert.equal(oldAttachment?.kind, 'translated-pdf');
    assert.equal(oldAttachment?.language, 'zh-CN');
    assert.equal(newAttachment?.id === 'att-old-original', false);
    assert.equal(newAttachment?.contentHash === oldAttachment?.contentHash, false);
    assert.deepEqual(readFileSync(oldPath), oldBytes);
    assert.equal(newAttachment.pageCount, 7);
    assert.equal(oldAttachment.pageCount, 29);
    assert.equal(existsSync(newAttachment!.storedPath), true);
    assert.equal(result.paperId, 'paper-original-lifecycle');
  } finally {
    store?.close();
    rmSync(appPaths.dataDir, { recursive: true, force: true });
  }
});

test('original and translated PDF roles can be swapped without changing attachment ids or files', async () => {
  const appPaths = createAppPaths();
  let store: ReturnType<typeof createLibraryStore> | null = null;
  try {
    const storageDir = path.join(appPaths.dataDir, 'papers');
    const translatedDir = path.join(storageDir, 'translated-pdfs');
    const originalPath = path.join(storageDir, 'original.pdf');
    const translatedPath = path.join(translatedDir, 'translated.pdf');
    await mkdir(translatedDir, { recursive: true });
    const originalBytes = Buffer.from(await samplePdf(7));
    writeFileSync(originalPath, originalBytes);
    const translatedBytes = Buffer.from(await samplePdf(29));
    writeFileSync(translatedPath, translatedBytes);
    store = createLibraryStore(appPaths);
    const library = store.load();
    library.settings.storageDir = storageDir;
    library.papers.push({
      id: 'paper-swap', title: 'Swap', titleZh: null, year: null, publication: null, doi: null, url: null,
      abstractText: null, keywords: [], importedAt: 1, updatedAt: 1, lastReadAt: null, readingProgress: 0,
      isFavorite: false, userNote: null, aiSummary: null, citation: null, source: 'local', sortOrder: 0,
      authors: [], tags: [], categoryIds: [], attachments: [
        { id: 'att-original', paperId: 'paper-swap', kind: 'pdf', originalPath: originalPath, storedPath: originalPath, relativePath: 'original.pdf', fileName: 'original.pdf', mimeType: 'application/pdf', fileSize: 1, contentHash: null, createdAt: 1, missing: false },
        { id: 'att-translated', paperId: 'paper-swap', kind: 'translated-pdf', originalPath: translatedPath, storedPath: translatedPath, relativePath: 'translated-pdfs/translated.pdf', fileName: 'translated.pdf', mimeType: 'application/pdf', fileSize: 1, contentHash: null, createdAt: 2, language: 'zh-CN', variant: 'standard', missing: false },
      ],
    });
    await store.save(library);
    const commands = createLibraryCommands({ appPaths, store });
    const swapped = await changePdf(commands, {
      action: 'swap', paperId: 'paper-swap', originalAttachmentId: 'att-original',
      attachmentId: 'att-translated', language: 'en', variant: 'standard',
    });
    assert.equal(swapped.paperId, 'paper-swap');
    const saved = store.getPaper('paper-swap');
    assert.equal(saved.attachments.find((item: any) => item.id === 'att-original')?.kind, 'translated-pdf');
    assert.equal(saved.attachments.find((item: any) => item.id === 'att-translated')?.kind, 'pdf');
    assert.equal(saved.attachments.find((item: any) => item.id === 'att-original')?.language, 'en');
    assert.equal(saved.attachments.find((item: any) => item.id === 'att-translated')?.language, null);
    assert.deepEqual(readFileSync(originalPath), originalBytes);
    assert.deepEqual(readFileSync(translatedPath), translatedBytes);
    await changePdf(commands, { paperId: 'paper-swap', action: 'remove', attachmentId: 'att-translated', deleteFile: false });
    assert.equal(store.getPaper('paper-swap').attachments.some((item: any) => item.id === 'att-translated'), false);
    assert.equal(existsSync(translatedPath), true);
  } finally {
    store?.close();
    rmSync(appPaths.dataDir, { recursive: true, force: true });
  }
});

test('translated PDF language updates are atomic and preserve attachment data', async () => {
  const appPaths = createAppPaths();
  const store = createLibraryStore(appPaths);
  try {
    const filePath = path.join(appPaths.dataDir, 'translation.pdf');
    writeFileSync(filePath, '%PDF-1.7\nkeep-bytes\n');
    const library = store.load();
    library.papers.push({
      id: 'language-paper', title: 'Language test', year: null, publication: null, doi: null,
      url: null, abstractText: null, keywords: [], importedAt: 11, updatedAt: 12,
      lastReadAt: null, readingProgress: 0, isFavorite: false, userNote: null,
      aiSummary: null, citation: null, source: 'local', sortOrder: 0, authors: [], tags: [],
      categoryIds: [], attachments: [{
        id: 'language-attachment', paperId: 'language-paper', kind: 'translated-pdf',
        originalPath: filePath, storedPath: filePath, relativePath: 'translation.pdf',
        language: null, fileName: 'translation.pdf', mimeType: 'application/pdf', fileSize: 22,
        contentHash: 'stable-hash', createdAt: 10, missing: true,
      }],
    } as never);
    await store.save(library);
    const commands = createLibraryCommands({ appPaths, store });

    const updated = await commands.library_update_translated_pdf_languages({ request: { changes: [{
      paperId: 'language-paper', attachmentId: 'language-attachment', expectedLanguage: null, language: 'zh-cn',
    }] } });
    assert.equal(updated.changedCount, 1);
    assert.equal(updated.papers[0].attachments[0].language, 'zh-CN');
    assert.equal(updated.papers[0].updatedAt > 12, true);
    assert.equal(updated.papers[0].attachments[0].storedPath, filePath);
    assert.equal(updated.papers[0].attachments[0].contentHash, 'stable-hash');
    assert.equal(updated.papers[0].attachments[0].missing, true);
    assert.equal(readFileSync(filePath, 'utf8'), '%PDF-1.7\nkeep-bytes\n');

    await assert.rejects(commands.library_update_translated_pdf_languages({ request: { changes: [
      { paperId: 'language-paper', attachmentId: 'language-attachment', expectedLanguage: 'zh-CN', language: 'ja' },
      { paperId: 'language-paper', attachmentId: 'missing-attachment', expectedLanguage: null, language: 'ja' },
    ] } }));
    assert.equal(store.getPaper('language-paper').attachments[0].language, 'zh-CN');
    await assert.rejects(commands.library_update_translated_pdf_languages({ request: { changes: [{
      paperId: 'language-paper', attachmentId: 'language-attachment', expectedLanguage: null, language: 'ja',
    }] } }), /语言已变化/);
    assert.equal(store.getPaper('language-paper').attachments[0].language, 'zh-CN');
    await assert.rejects(commands.library_update_translated_pdf_languages({ request: { changes: [{
      paperId: 'language-paper', attachmentId: 'language-attachment', expectedLanguage: 'zh-CN', language: 'not a tag',
    }] } }), /无效的 BCP 47/);
    assert.equal(store.getPaper('language-paper').attachments[0].language, 'zh-CN');
    const cleared = await commands.library_update_translated_pdf_languages({ request: { changes: [{
      paperId: 'language-paper', attachmentId: 'language-attachment', expectedLanguage: 'zh-CN', language: null,
    }] } });
    assert.equal(cleared.changedCount, 1);
    assert.equal(cleared.papers[0].attachments[0].language, null);
    assert.equal(readFileSync(filePath, 'utf8'), '%PDF-1.7\nkeep-bytes\n');
  } finally {
    store.close();
    rmSync(appPaths.dataDir, { recursive: true, force: true });
  }
});

test('language changes validate final editions per paper and preserve raw concurrency tokens across restart', async () => {
  const appPaths = createAppPaths();
  let store = createLibraryStore(appPaths);
  try {
    const filePath = path.join(appPaths.dataDir, 'translation.pdf');
    const bytes = Buffer.from(await samplePdf(1));
    writeFileSync(filePath, bytes);
    const future = Date.now() + 60_000;
    const library = store.load();
    function edition(paperId: string, id: string, language: string, variant: string) {
      return { id, paperId, language, variant, kind: 'translated-pdf', originalPath: filePath, storedPath: filePath,
        fileName: 'translation.pdf', mimeType: 'application/pdf', fileSize: bytes.length, createdAt: 1 };
    }
    library.papers.push(
      { id: 'one', title: 'First', updatedAt: future, attachments: [
        edition('one', 'a', 'fr', 'default'), edition('one', 'b', 'ja', 'standard'), edition('one', 'c', 'ja', 'sbs'),
      ] } as never,
      { id: 'two', title: 'Second', updatedAt: future, attachments: [edition('two', 'd', '', 'standard')] } as never,
    );
    await store.save(library);
    const commands = createLibraryCommands({ appPaths, store });
    const forA = { paperId: 'one', attachmentId: 'a', action: 'update-translation' };
    const preview = (language: string | null) => commands.library_preview_attachment_change({ request: { ...forA, language } });
    const batch = (changes: Array<{ paperId: string, attachmentId: string, language: string | null, expectedLanguage: string | null }>) =>
      commands.library_update_translated_pdf_languages({ request: { changes } });
    const readBinding = (id: string) => store.getDatabase()
      .prepare('SELECT language FROM pdf_attachment_bindings WHERE attachment_id = ?').get(id)?.language;
    const moveA = { paperId: 'one', attachmentId: 'a', expectedLanguage: 'fr', language: 'ja' };
    const moveD = { paperId: 'two', attachmentId: 'd', expectedLanguage: '', language: 'ja' };
    assert.deepEqual((await preview('ja')).blockedReasons, ['TRANSLATION_CONFLICT']);
    await assert.rejects(batch([moveD, moveA]), { code: 'TRANSLATION_CONFLICT' });
    assert.equal(readBinding('d'), '');
    assert.equal(store.getPaper('two').updatedAt, future);
    await assert.rejects(batch([{ ...moveD, expectedLanguage: null }]), /语言已变化/);

    const stale = await preview(null);
    const change = stale.affectedAttachments.find(item => item.attachmentId === 'a');
    assert.equal(change.fileName, 'translation.pdf');
    assert.deepEqual(change.beforeTranslation, { language: 'fr', variant: 'standard' });
    assert.deepEqual(change.afterTranslation, { language: null, variant: 'standard' });
    const revision = store.getPaper('one').sourceRevision;
    const swapped = await batch([moveD, moveA, { paperId: 'one', attachmentId: 'b', expectedLanguage: 'ja', language: 'fr' }]);
    assert.equal(swapped.changedCount, 3);
    assert.equal(store.getPaper('one').updatedAt, future + 1);
    assert.deepEqual(['a', 'b', 'c', 'd'].map(readBinding), ['ja', 'fr', 'ja', 'ja']);
    await assert.rejects(commands.library_commit_attachment_change({ request: { ...forA, language: null,
      previewVersion: stale.previewVersion, expectedUpdatedAt: stale.expectedUpdatedAt, requestId: crypto.randomUUID() } }));
    assert.equal(readBinding('a'), 'ja');
    await changePdf(commands, { ...forA, language: null });
    assert.equal(readBinding('a'), null);
    await changePdf(commands, { ...forA, variant: 'sbs' });
    assert.equal(store.getPaper('one').updatedAt, future + 3);
    store.close();
    store = createLibraryStore(appPaths);
    const saved = store.getPaper('one');
    assert.equal(saved.sourceRevision, revision);
    assert.equal(saved.attachments.find(item => item.id === 'a')?.language, null);
    assert.equal(saved.attachments.find(item => item.id === 'a')?.variant, 'sbs');
    assert.equal(readBinding('a'), null);
    assert.deepEqual(readFileSync(filePath), bytes);
  } finally {
    store.close();
    rmSync(appPaths.dataDir, { recursive: true, force: true });
  }
});

test('compatibility attach and replacement recognize legacy content hashes', async () => {
  const appPaths = createAppPaths();
  const store = createLibraryStore(appPaths);
  try {
    const sourcePath = path.join(appPaths.dataDir, 'candidate.pdf');
    const bytes = await samplePdf(1);
    writeFileSync(sourcePath, bytes);
    const library = store.load();
    library.papers.push({ id: 'legacy', title: 'Legacy', updatedAt: 1, attachments: [] } as never);
    await store.save(library);
    const commands = createLibraryCommands({ appPaths, store });
    const request = { paperId: 'legacy', sourcePath };
    const added = await commands.library_add_attachment({ request: { ...request, language: 'zh-CN' } });
    const [attachment] = added.attachments;
    const db = store.getDatabase();
    for (const legacyHash of [attachment.contentHash.toUpperCase(), null]) {
      db.prepare('UPDATE attachments SET content_hash = ? WHERE id = ?').run(legacyHash, attachment.id);
      for (const options of [{ language: 'de' }, { replaceAttachmentId: attachment.id }]) {
        const result = await commands.library_add_attachment({ request: { ...request, ...options } });
        assert.deepEqual(result.attachmentOutcome, { status: 'duplicate', attachmentId: attachment.id });
        assert.equal(result.updatedAt, added.updatedAt);
        assert.equal(result.attachments.length, 1);
        assert.equal(result.attachments[0].language, 'zh-CN');
      }
    }
    assert.deepEqual(readdirSync(path.dirname(attachment.storedPath)), [path.basename(attachment.storedPath)]);
    assert.deepEqual(readFileSync(attachment.storedPath), Buffer.from(bytes));
  } finally {
    store.close();
    rmSync(appPaths.dataDir, { recursive: true, force: true });
  }
});

test('translated PDF replacement preserves the previous attachment when persistence fails', async () => {
  const appPaths = createAppPaths();
  let store: ReturnType<typeof createLibraryStore> | null = null;

  try {
    const storageDir = path.join(appPaths.dataDir, 'papers');
    const sourceDir = path.join(appPaths.dataDir, 'retainpdf-output');
    const primaryPdfPath = path.join(storageDir, 'primary.pdf');
    const firstSourcePath = path.join(sourceDir, 'translated-v1.pdf');
    const secondSourcePath = path.join(sourceDir, 'translated-v2.pdf');

    await mkdir(storageDir, { recursive: true });
    await mkdir(sourceDir, { recursive: true });
    writeFileSync(primaryPdfPath, '%PDF-1.7\nprimary\n');
    writeFileSync(firstSourcePath, '%PDF-1.7\ntranslated-v1\n');
    writeFileSync(secondSourcePath, '%PDF-1.7\ntranslated-v2\n');

    store = createLibraryStore(appPaths);
    const library = store.load();
    library.settings.storageDir = storageDir;
    library.papers.push({
      id: 'paper-save-failure',
      title: 'Persistence Failure Paper',
      titleZh: null,
      year: null,
      publication: null,
      doi: null,
      url: null,
      abstractText: null,
      keywords: [],
      importedAt: 1,
      updatedAt: 1,
      lastReadAt: null,
      readingProgress: 0,
      isFavorite: false,
      userNote: null,
      aiSummary: null,
      citation: null,
      source: 'local',
      sortOrder: 0,
      authors: [],
      tags: [],
      categoryIds: [],
      attachments: [{
        id: 'att-primary',
        paperId: 'paper-save-failure',
        kind: 'pdf',
        originalPath: primaryPdfPath,
        storedPath: primaryPdfPath,
        relativePath: 'primary.pdf',
        fileName: 'primary.pdf',
        mimeType: 'application/pdf',
        fileSize: readFileSync(primaryPdfPath).length,
        contentHash: null,
        createdAt: 1,
        missing: false,
      }],
    });
    await store.save(library);

    const commands = createLibraryCommands({ appPaths, store });
    const firstUpdate = await commands.library_add_attachment({
      request: {
        paperId: 'paper-save-failure',
        sourcePath: firstSourcePath,
        kind: 'translated-pdf',
      },
    });
    const firstAttachment = firstUpdate.attachments.find(
      (item: AttachmentResult) => item.kind === 'translated-pdf',
    ) as AttachmentResult;
    const applyPaperChange = store.applyPaperChange.bind(store);
    store.applyPaperChange = () => {
      throw new Error('simulated persistence failure');
    };

    await assert.rejects(
      commands.library_add_attachment({
        request: {
          paperId: 'paper-save-failure',
          replaceAttachmentId: firstAttachment.id,
          sourcePath: secondSourcePath,
          kind: 'translated-pdf',
        },
      }),
      /simulated persistence failure/,
    );

    store.applyPaperChange = applyPaperChange;
    // The command takes its snapshot synchronously, then awaits filesystem I/O.
    const replacing = commands.library_add_attachment({ request: {
      paperId: 'paper-save-failure', sourcePath: secondSourcePath, replaceAttachmentId: firstAttachment.id,
    } });
    await commands.library_update_translated_pdf_languages({ request: { changes: [{
      paperId: 'paper-save-failure', attachmentId: firstAttachment.id, expectedLanguage: 'und', language: 'fr',
    }] } });
    await assert.rejects(replacing, { code: 'PAPER_CONFLICT' });
    const persistedPaper = store.load().papers.find((paper) => paper.id === 'paper-save-failure');
    const persistedTranslated = persistedPaper?.attachments.find(
      (item) => item.kind === 'translated-pdf',
    );
    assert.equal(persistedTranslated?.id, firstAttachment.id);
    assert.equal(persistedTranslated?.language, 'fr');
    assert.deepEqual(readdirSync(path.dirname(firstAttachment.storedPath)), [path.basename(firstAttachment.storedPath)]);
    assert.equal(existsSync(secondSourcePath), true);
    assert.equal(existsSync(firstAttachment.storedPath), true);
    assert.equal(readFileSync(firstAttachment.storedPath, 'utf8'), '%PDF-1.7\ntranslated-v1\n');

    // A failed ownership lookup after commit leaves the old file for later cleanup.
    store.findAttachmentsByStoredPath = () => { throw new Error('ownership lookup failed'); };
    const replaced = await commands.library_add_attachment({ request: {
      paperId: 'paper-save-failure', sourcePath: secondSourcePath, replaceAttachmentId: firstAttachment.id,
    } });
    const replacement = store.getPaper('paper-save-failure').attachments.find(
      item => item.id === replaced.attachmentOutcome.attachmentId,
    );
    assert.ok(replacement);
    assert.notEqual(replacement.id, firstAttachment.id);
    assert.equal(replacement.language, 'fr');
    assert.equal(readFileSync(replacement.storedPath, 'utf8'), readFileSync(secondSourcePath, 'utf8'));
    assert.equal(existsSync(firstAttachment.storedPath), true);
  } finally {
    store?.close();
    rmSync(appPaths.dataDir, { recursive: true, force: true });
  }
});

test('translated PDF removal never deletes shared or library-external files', async () => {
  const appPaths = createAppPaths();
  let store: ReturnType<typeof createLibraryStore> | null = null;

  try {
    const storageDir = path.join(appPaths.dataDir, 'papers');
    const externalDir = path.join(appPaths.dataDir, 'external');
    const primaryPdfPath = path.join(storageDir, 'primary.pdf');
    const sharedPdfPath = path.join(externalDir, 'shared.pdf');

    await mkdir(storageDir, { recursive: true });
    await mkdir(externalDir, { recursive: true });
    writeFileSync(primaryPdfPath, '%PDF-1.7\nprimary\n');
    writeFileSync(sharedPdfPath, '%PDF-1.7\nshared\n');

    store = createLibraryStore(appPaths);
    const library = store.load();
    library.settings.storageDir = storageDir;
    library.papers.push({
      id: 'paper-shared',
      title: 'Shared Path Paper',
      titleZh: null,
      year: null,
      publication: null,
      doi: null,
      url: null,
      abstractText: null,
      keywords: [],
      importedAt: 1,
      updatedAt: 1,
      lastReadAt: null,
      readingProgress: 0,
      isFavorite: false,
      userNote: null,
      aiSummary: null,
      citation: null,
      source: 'local',
      sortOrder: 0,
      authors: [],
      tags: [],
      categoryIds: [],
      attachments: [
        {
          id: 'att-primary',
          paperId: 'paper-shared',
          kind: 'pdf',
          originalPath: primaryPdfPath,
          storedPath: primaryPdfPath,
          relativePath: 'primary.pdf',
          fileName: 'primary.pdf',
          mimeType: 'application/pdf',
          fileSize: readFileSync(primaryPdfPath).length,
          contentHash: null,
          createdAt: 1,
          missing: false,
        },
        {
          id: 'att-shared',
          paperId: 'paper-shared',
          kind: 'version-pdf',
          originalPath: sharedPdfPath,
          storedPath: sharedPdfPath,
          relativePath: null,
          fileName: 'shared.pdf',
          mimeType: 'application/pdf',
          fileSize: readFileSync(sharedPdfPath).length,
          contentHash: null,
          createdAt: 1,
          missing: false,
        },
        {
          id: 'att-translated-shared',
          paperId: 'paper-shared',
          kind: 'translated-pdf',
          originalPath: sharedPdfPath,
          storedPath: sharedPdfPath,
          relativePath: null,
          fileName: 'shared.pdf',
          mimeType: 'application/pdf',
          fileSize: readFileSync(sharedPdfPath).length,
          contentHash: null,
          createdAt: 2,
          missing: false,
        },
      ],
    });
    await store.save(library);

    const commands = createLibraryCommands({ appPaths, store });
    const updated = await commands.library_remove_attachment({
      request: { attachmentId: 'att-translated-shared', deleteFile: true },
    });

    assert.equal(updated.attachments.some((item) => item.id === 'att-translated-shared'), false);
    assert.equal(existsSync(sharedPdfPath), true);
    assert.equal(readFileSync(sharedPdfPath, 'utf8'), '%PDF-1.7\nshared\n');
  } finally {
    store?.close();
    rmSync(appPaths.dataDir, { recursive: true, force: true });
  }
});

test('translated PDF directory can be configured to custom location and migrated', async () => {
  const appPaths = createAppPaths();
  let store: ReturnType<typeof createLibraryStore> | null = null;

  try {
    const storageDir = path.join(appPaths.dataDir, 'papers');
    const customTranslatedDir = path.join(appPaths.dataDir, 'custom-translations');
    const migratedTranslatedDir = path.join(appPaths.dataDir, 'migrated-translations');
    const sourceDir = path.join(appPaths.dataDir, 'source');
    const primaryPdfPath = path.join(storageDir, 'primary.pdf');
    const sourcePath = path.join(sourceDir, 'sample-translated.pdf');

    await mkdir(storageDir, { recursive: true });
    await mkdir(customTranslatedDir, { recursive: true });
    await mkdir(sourceDir, { recursive: true });
    writeFileSync(primaryPdfPath, '%PDF-1.7\nprimary\n');
    writeFileSync(sourcePath, '%PDF-1.7\ntranslated-content\n');

    store = createLibraryStore(appPaths);
    const library = store.load();
    library.settings.storageDir = storageDir;
    library.settings.translatedPdfDir = customTranslatedDir;
    library.papers.push({
      id: 'paper-custom-dir',
      title: 'Custom Dir Paper',
      titleZh: null,
      year: null,
      publication: null,
      doi: null,
      url: null,
      abstractText: null,
      keywords: [],
      importedAt: 1,
      updatedAt: 1,
      lastReadAt: null,
      readingProgress: 0,
      isFavorite: false,
      userNote: null,
      aiSummary: null,
      citation: null,
      source: 'local',
      sortOrder: 0,
      authors: [],
      tags: [],
      categoryIds: [],
      attachments: [{
        id: 'att-p1',
        paperId: 'paper-custom-dir',
        kind: 'pdf',
        originalPath: primaryPdfPath,
        storedPath: primaryPdfPath,
        relativePath: 'primary.pdf',
        fileName: 'primary.pdf',
        mimeType: 'application/pdf',
        fileSize: readFileSync(primaryPdfPath).length,
        contentHash: null,
        createdAt: 1,
        missing: false,
      }],
    });
    await store.save(library);

    const commands = createLibraryCommands({ appPaths, store });
    const added = await commands.library_add_attachment({
      request: {
        paperId: 'paper-custom-dir',
        sourcePath,
        kind: 'translated-pdf',
      },
    });

    const addedAttachment = added.attachments.find((item: AttachmentResult) => item.kind === 'translated-pdf') as AttachmentResult;
    assert.ok(addedAttachment);
    assert.equal(addedAttachment.storedPath.startsWith(customTranslatedDir), true);
    assert.equal(existsSync(addedAttachment.storedPath), true);

    // 修改设置，迁移到 migratedTranslatedDir
    await commands.library_update_settings({
      settings: {
        translatedPdfDir: migratedTranslatedDir,
      },
    });

    const reloaded = store.load().papers.find((p: { id: string }) => p.id === 'paper-custom-dir');
    const migratedAttachment = reloaded?.attachments.find((item: { kind: string }) => item.kind === 'translated-pdf');
    assert.ok(migratedAttachment);
    assert.equal(migratedAttachment.storedPath.startsWith(migratedTranslatedDir), true);
    assert.equal(existsSync(migratedAttachment.storedPath), true);
    assert.equal(readFileSync(migratedAttachment.storedPath, 'utf8'), '%PDF-1.7\ntranslated-content\n');
  } finally {
    store?.close();
    rmSync(appPaths.dataDir, { recursive: true, force: true });
  }
});

test('MCP attach_translated_pdf supports optional variant (default/sbs) and rejects invalid values', async () => {
  const appPaths = createAppPaths();
  let store: ReturnType<typeof createLibraryStore> | null = null;
  let service: InstanceType<typeof PaperQuayKnowledgeService> | null = null;

  try {
    const tool = TOOLS.find((item: { name: string }) => item.name === 'attach_translated_pdf');
    assert.ok(tool);
    assert.deepEqual(tool.inputSchema.properties.variant.enum, ['default', 'standard', 'sbs']);
    assert.equal(tool.inputSchema.required.includes('variant'), false);

    const storageDir = path.join(appPaths.dataDir, 'papers');
    const sourceDir = path.join(appPaths.dataDir, 'retainpdf-mcp');
    const primaryPdfPath = path.join(storageDir, 'primary.pdf');
    const standardZhPath = path.join(sourceDir, 'standard-zh.pdf');
    const sbsZhPath = path.join(sourceDir, 'sbs-zh.pdf');
    const defaultEnPath = path.join(sourceDir, 'default-en.pdf');
    const emptyVariantJaPath = path.join(sourceDir, 'empty-variant-ja.pdf');
    const invalidVariantPath = path.join(sourceDir, 'invalid-variant.pdf');

    const writeValidPdf = async (filePath: string, width: number) => {
      const doc = await PDFDocument.create();
      doc.addPage([width, 792]);
      writeFileSync(filePath, await doc.save());
    };
    await mkdir(storageDir, { recursive: true });
    await mkdir(sourceDir, { recursive: true });
    await writeValidPdf(primaryPdfPath, 600);
    await writeValidPdf(standardZhPath, 610);
    await writeValidPdf(sbsZhPath, 620);
    await writeValidPdf(defaultEnPath, 630);
    await writeValidPdf(emptyVariantJaPath, 640);
    await writeValidPdf(invalidVariantPath, 650);

    store = createLibraryStore(appPaths);
    const library = store.load();
    library.settings.storageDir = storageDir;
    library.papers.push({
      id: 'paper-mcp-variant',
      title: 'Variant Attachment Paper',
      titleZh: null,
      year: 2026,
      publication: null,
      doi: null,
      url: null,
      abstractText: null,
      keywords: [],
      importedAt: 1,
      updatedAt: 1,
      lastReadAt: null,
      readingProgress: 0,
      isFavorite: false,
      userNote: null,
      aiSummary: null,
      citation: null,
      source: 'local',
      sortOrder: 0,
      authors: [],
      tags: [],
      categoryIds: [],
      attachments: [{
        id: 'att-primary',
        paperId: 'paper-mcp-variant',
        kind: 'pdf',
        originalPath: primaryPdfPath,
        storedPath: primaryPdfPath,
        relativePath: 'primary.pdf',
        fileName: 'primary.pdf',
        mimeType: 'application/pdf',
        fileSize: readFileSync(primaryPdfPath).length,
        contentHash: null,
        createdAt: 1,
        missing: false,
      }],
    });
    await store.save(library);
    store.close();
    store = null;

    service = new PaperQuayKnowledgeService({
      dataDir: appPaths.dataDir,
      isAppRunning: () => false,
    });

    const previewAndAttachViaMcp = async (args: Record<string, any>, requestId: string) => {
      const preview = await handleToolCall(service, 'preview_attachment_change', {
        ...args,
        action: 'attach-translation',
      });
      assert.deepEqual(preview.blockedReasons, []);
      const result = await handleToolCall(service, 'attach_translated_pdf', {
        ...args,
        previewVersion: preview.previewVersion,
        expectedUpdatedAt: preview.expectedUpdatedAt,
        requestId,
      });
      const addedSummary = result.affectedAttachments.find((item: any) => item.disposition === 'added');
      assert.ok(addedSummary);
      const added = result.attachments.find((item: any) => item.id === addedSummary.attachmentId);
      assert.ok(added);
      return { result, added };
    };

    // Omitted variant normalizes to standard edition.
    const { added: standard } = await previewAndAttachViaMcp({
      paperId: 'paper-mcp-variant',
      sourcePath: standardZhPath,
      language: 'zh-CN',
    }, 'mcp-variant-standard');
    assert.equal(standard.kind, 'translated-pdf');
    assert.equal(standard.language, 'zh-CN');
    assert.equal(standard.variant, 'standard');
    assert.equal(existsSync(standard.storedPath), true);

    // Side-by-side variant coexists alongside standard edition for the same language.
    const { added: sbs } = await previewAndAttachViaMcp({
      paperId: 'paper-mcp-variant',
      sourcePath: sbsZhPath,
      language: 'zh-CN',
      variant: 'sbs',
    }, 'mcp-variant-sbs');
    assert.equal(sbs.kind, 'translated-pdf');
    assert.equal(sbs.language, 'zh-CN');
    assert.equal(sbs.variant, 'sbs');
    assert.notEqual(sbs.storedPath, standard.storedPath);
    assert.equal(existsSync(sbs.storedPath), true);

    // Explicit variant: 'default' behaves identically to omitting variant.
    const { added: explicitDefault } = await previewAndAttachViaMcp({
      paperId: 'paper-mcp-variant',
      sourcePath: defaultEnPath,
      language: 'en',
      variant: 'default',
    }, 'mcp-variant-default');
    assert.equal(explicitDefault.kind, 'translated-pdf');
    assert.equal(explicitDefault.language, 'en');
    assert.equal(explicitDefault.variant, 'standard');
    assert.equal(existsSync(explicitDefault.storedPath), true);

    // Direct service preview-to-commit supports explicit variant: 'standard'.
    const explicitStandardPreview = await service.previewAttachmentChange({
      paperId: 'paper-mcp-variant',
      action: 'attach-translation',
      sourcePath: emptyVariantJaPath,
      language: 'ja',
      variant: 'standard',
    });
    assert.deepEqual(explicitStandardPreview.blockedReasons, []);
    const explicitStandardResult = await service.attachTranslatedPdf({
      paperId: 'paper-mcp-variant',
      sourcePath: emptyVariantJaPath,
      language: 'ja',
      variant: 'standard',
      previewVersion: explicitStandardPreview.previewVersion,
      expectedUpdatedAt: explicitStandardPreview.expectedUpdatedAt,
      requestId: 'mcp-variant-standard-explicit',
    });
    const explicitStandardSummary = explicitStandardResult.affectedAttachments.find((item: any) => item.disposition === 'added');
    assert.ok(explicitStandardSummary);
    const explicitStandard = explicitStandardResult.attachments.find((item: any) => item.id === explicitStandardSummary.attachmentId);
    assert.ok(explicitStandard);
    assert.equal(explicitStandard.language, 'ja');
    assert.equal(explicitStandard.variant, 'standard');
    assert.equal(existsSync(explicitStandard.storedPath), true);

    // Invalid or blank variants are rejected by MCP schema and direct preview validation.
    await assert.rejects(
      () => handleToolCall(service, 'attach_translated_pdf', {
        paperId: 'paper-mcp-variant',
        sourcePath: invalidVariantPath,
        language: 'zh-CN',
        variant: 'bilingual',
      }),
      (error: any) => error?.code === 'INVALID_ARGUMENTS'
        && Array.isArray(error?.details?.issues)
        && error.details.issues.some((issue: any) => issue.path === 'variant' && issue.keyword === 'enum'),
    );
    await assert.rejects(
      () => handleToolCall(service, 'preview_attachment_change', {
        paperId: 'paper-mcp-variant',
        action: 'attach-translation',
        sourcePath: invalidVariantPath,
        language: 'zh-CN',
        variant: 'bilingual',
      }),
      (error: any) => error?.code === 'INVALID_ARGUMENTS'
        && Array.isArray(error?.details?.issues)
        && error.details.issues.some((issue: any) => issue.path === 'variant' && issue.keyword === 'enum'),
    );
    await assert.rejects(
      async () => service.previewAttachmentChange({
        paperId: 'paper-mcp-variant',
        action: 'attach-translation',
        sourcePath: invalidVariantPath,
        language: 'zh-CN',
        variant: '',
      }),
      (error: any) => error?.code === 'INVALID_ARGUMENTS',
    );
    await assert.rejects(
      async () => service.previewAttachmentChange({
        paperId: 'paper-mcp-variant',
        action: 'attach-translation',
        sourcePath: invalidVariantPath,
        language: 'zh-CN',
        variant: 'bilingual',
      }),
      (error: any) => error?.code === 'INVALID_ARGUMENTS',
    );
    await assert.rejects(
      async () => service.previewAttachmentChange({
        paperId: 'paper-mcp-variant',
        action: 'attach-translation',
        sourcePath: invalidVariantPath,
        language: 'zh-CN',
        variant: 123 as never,
      }),
      (error: any) => error?.code === 'INVALID_ARGUMENTS',
    );
    await assert.rejects(
      () => service.attachTranslatedPdf({
        paperId: 'paper-mcp-variant',
        sourcePath: invalidVariantPath,
        language: 'zh-CN',
        variant: 'standard',
      }),
      (error: any) => error?.code === 'PREVIEW_REQUIRED',
    );

    const nullAttach = await previewAndAttachViaMcp({
      paperId: 'paper-mcp-variant', sourcePath: invalidVariantPath, language: null,
    }, 'mcp-null-language');
    assert.equal(nullAttach.added.language, null);
    const clear = { paperId: 'paper-mcp-variant', attachmentId: sbs.id, language: null };
    const clearPreview = await handleToolCall(service, 'preview_attachment_change', { ...clear, action: 'update-translation' });
    assert.deepEqual(clearPreview.blockedReasons, []);
    const clearResult = await handleToolCall(service, 'update_translated_pdf', {
      ...clear, expectedUpdatedAt: clearPreview.expectedUpdatedAt, previewVersion: clearPreview.previewVersion,
      requestId: 'mcp-clear-language',
    });
    assert.equal(clearResult.attachments.find(item => item.id === sbs.id)?.language, null);

    const details = service.getPaperDetails({ paperId: 'paper-mcp-variant' });
    const translated = details.attachments.filter((item: { kind: string }) => item.kind === 'translated-pdf');
    assert.equal(translated.length, 5);
  } finally {
    service?.close();
    store?.close();
    rmSync(appPaths.dataDir, { recursive: true, force: true });
  }
});
