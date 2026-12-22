import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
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
    const duplicateUpdate = await commands.library_add_attachment({
      request: {
        paperId: 'paper-translated',
        sourcePath: firstSourcePath,
        kind: 'translated-pdf',
      },
    });
    assert.equal(duplicateUpdate.attachments.filter((item: AttachmentResult) => item.kind === 'translated-pdf').length, 1);
    assert.equal(duplicateUpdate.attachments.find((item: AttachmentResult) => item.kind === 'translated-pdf')?.id, firstAttachment.id);
    await assert.rejects(
      commands.library_remove_attachment({
        request: { attachmentId: 'att-primary', deleteFile: true },
      }),
      /Only translated-pdf attachments can be removed/,
    );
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
    await commands.library_remove_attachment({ request: { attachmentId: firstAttachment.id, deleteFile: true } });
    assert.equal(existsSync(firstAttachment.storedPath), false);
    assert.equal(existsSync(firstSourcePath), true);
    assert.equal(existsSync(secondSourcePath), true);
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
    const originalSavePaper = store.savePaper.bind(store);
    store.savePaper = () => {
      throw new Error('simulated persistence failure');
    };

    await assert.rejects(
      commands.library_add_attachment({
        request: {
          paperId: 'paper-save-failure',
          sourcePath: secondSourcePath,
          kind: 'translated-pdf',
        },
      }),
      /simulated persistence failure/,
    );

    store.savePaper = originalSavePaper;
    const persistedPaper = store.load().papers.find((paper) => paper.id === 'paper-save-failure');
    const persistedTranslated = persistedPaper?.attachments.find(
      (item) => item.kind === 'translated-pdf',
    );
    assert.equal(persistedTranslated?.id, firstAttachment.id);
    assert.equal(existsSync(firstAttachment.storedPath), true);
    assert.equal(readFileSync(firstAttachment.storedPath, 'utf8'), '%PDF-1.7\ntranslated-v1\n');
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
          kind: 'pdf',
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
    assert.deepEqual(tool.inputSchema.properties.variant.enum, ['default', 'sbs']);
    assert.equal(tool.inputSchema.required.includes('variant'), false);

    const storageDir = path.join(appPaths.dataDir, 'papers');
    const sourceDir = path.join(appPaths.dataDir, 'retainpdf-mcp');
    const primaryPdfPath = path.join(storageDir, 'primary.pdf');
    const standardZhPath = path.join(sourceDir, 'standard-zh.pdf');
    const sbsZhPath = path.join(sourceDir, 'sbs-zh.pdf');
    const defaultEnPath = path.join(sourceDir, 'default-en.pdf');
    const emptyVariantJaPath = path.join(sourceDir, 'empty-variant-ja.pdf');
    const invalidVariantPath = path.join(sourceDir, 'invalid-variant.pdf');

    await mkdir(storageDir, { recursive: true });
    await mkdir(sourceDir, { recursive: true });
    writeFileSync(primaryPdfPath, '%PDF-1.7\nprimary\n');
    writeFileSync(standardZhPath, '%PDF-1.7\nstandard-zh\n');
    writeFileSync(sbsZhPath, '%PDF-1.7\nsbs-zh\n');
    writeFileSync(defaultEnPath, '%PDF-1.7\ndefault-en\n');
    writeFileSync(emptyVariantJaPath, '%PDF-1.7\nempty-variant-ja\n');
    writeFileSync(invalidVariantPath, '%PDF-1.7\ninvalid-variant\n');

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

    // Omitted variant keeps standard backward-compatible naming.
    const standard = await handleToolCall(service, 'attach_translated_pdf', {
      paperId: 'paper-mcp-variant',
      sourcePath: standardZhPath,
      language: 'zh-CN',
    });
    assert.equal(standard.attached, true);
    assert.equal(standard.duplicate, false);
    assert.match(standard.fileName, /_zh-CN\.pdf$/);
    assert.doesNotMatch(standard.fileName, /_sbs\.pdf$/);
    assert.equal(existsSync(standard.storedPath), true);

    // Side-by-side variant uses desktop-consistent _sbs naming alongside standard edition.
    const sbs = await handleToolCall(service, 'attach_translated_pdf', {
      paperId: 'paper-mcp-variant',
      sourcePath: sbsZhPath,
      language: 'zh-CN',
      variant: 'sbs',
    });
    assert.equal(sbs.attached, true);
    assert.equal(sbs.duplicate, false);
    assert.match(sbs.fileName, /_zh-CN_sbs\.pdf$/);
    assert.notEqual(sbs.storedPath, standard.storedPath);
    assert.equal(existsSync(sbs.storedPath), true);

    // Explicit variant: 'default' behaves identically to omitting variant.
    const explicitDefault = await handleToolCall(service, 'attach_translated_pdf', {
      paperId: 'paper-mcp-variant',
      sourcePath: defaultEnPath,
      language: 'en',
      variant: 'default',
    });
    assert.equal(explicitDefault.attached, true);
    assert.match(explicitDefault.fileName, /_en\.pdf$/);
    assert.doesNotMatch(explicitDefault.fileName, /_sbs\.pdf$/);

    // Direct service call treats empty string variant as omitted.
    const emptyVariant = await service.attachTranslatedPdf({
      paperId: 'paper-mcp-variant',
      sourcePath: emptyVariantJaPath,
      language: 'ja',
      variant: '',
    });
    assert.equal(emptyVariant.attached, true);
    assert.match(emptyVariant.fileName, /_ja\.pdf$/);

    // Invalid variant is rejected by MCP schema validation and direct service validation.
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
      () => service.attachTranslatedPdf({
        paperId: 'paper-mcp-variant',
        sourcePath: invalidVariantPath,
        language: 'zh-CN',
        variant: 'bilingual',
      }),
      /Invalid translated PDF variant/,
    );
    await assert.rejects(
      () => service.attachTranslatedPdf({
        paperId: 'paper-mcp-variant',
        sourcePath: invalidVariantPath,
        language: 'zh-CN',
        variant: 123 as never,
      }),
      /Invalid translated PDF variant/,
    );

    const details = service.getPaperDetails({ paperId: 'paper-mcp-variant' });
    const translated = details.attachments.filter((item: { kind: string }) => item.kind === 'translated-pdf');
    assert.equal(translated.length, 4);
  } finally {
    service?.close();
    store?.close();
    rmSync(appPaths.dataDir, { recursive: true, force: true });
  }
});
