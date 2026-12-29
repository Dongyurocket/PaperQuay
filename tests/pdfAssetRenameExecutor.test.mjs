import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { rename as fsRename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const {
  applyPdfAssetNamePlan,
  listPdfAssetOperationSummaries,
  rollbackPdfAssetOperation,
} = require('../electron/backend/pdfAssetRenameExecutor.cjs');
const { buildPdfAssetNamePlan } = require('../electron/backend/pdfAssetGovernance.cjs');
const { createLibraryCommands } = require('../electron/backend/libraryCommands.cjs');
const { createRetainPdfIntegration } = require('../electron/backend/retainPdfIntegration.cjs');
const { validateIpcArgs, validateIpcResult } = require('../electron/ipcCommandRegistry.cjs');
const { RENDERER_ALLOWED_COMMANDS } = require('../electron/ipcAllowlist.cjs');
const { createDefaultPdfNamingConfig } = require('../electron/shared/pdfNamingEngine.cjs');

function createAppPaths() {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'paperquay-rename-test-'));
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

function makeTempDir(prefix) {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function cleanupDir(directory) {
  rmSync(directory, { recursive: true, force: true });
}

function namingConfig(overrides = {}) {
  return { ...createDefaultPdfNamingConfig(), regexRules: [], ...overrides };
}

function titleOnlyConfig() {
  return namingConfig({
    preset: 'custom',
    originalTemplate: '{title}',
    translatedTemplate: '{originalStem}_{language}',
  });
}

function createLibraryFixture({ config = namingConfig(), translatedPdfDir = '' } = {}) {
  const appPaths = createAppPaths();
  const storageDir = path.join(appPaths.dataDir, 'papers');
  const translatedDir = translatedPdfDir || path.join(storageDir, 'translated-pdfs');
  mkdirSync(storageDir, { recursive: true });
  mkdirSync(translatedDir, { recursive: true });
  const store = createLibraryStore(appPaths);
  const library = store.load();
  library.settings.storageDir = storageDir;
  library.settings.translatedPdfDir = translatedPdfDir;
  library.settings.pdfNamingConfig = config;
  library.settings.fileNamingRule = config.originalTemplate;
  library.settings.autoRenameFiles = true;
  return { appPaths, storageDir, translatedDir, store, library };
}

function writePdf(dir, fileName, content) {
  const filePath = path.join(dir, fileName);
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
  return {
    filePath,
    size: Buffer.byteLength(content),
    hash: createHash('sha256').update(content).digest('hex'),
  };
}

function makeAttachment({
  id,
  paperId,
  kind = 'pdf',
  storedPath,
  originalPath = storedPath,
  relativePath = null,
  fileName = path.basename(storedPath),
  language = kind === 'translated-pdf' ? 'zh-CN' : null,
  contentHash = null,
  fileSize = 0,
  createdAt = 1,
}) {
  return {
    id,
    paperId,
    kind,
    originalPath,
    storedPath,
    relativePath,
    language,
    fileName,
    mimeType: 'application/pdf',
    fileSize,
    contentHash,
    createdAt,
    missing: false,
  };
}

function addPaper(fixture, {
  id,
  title,
  titleZh = null,
  year = '2026',
  authors = [{ name: 'Wei Zhang', familyName: 'Zhang', sortOrder: 0 }],
  language = 'en',
  files = [],
}) {
  const paper = {
    id,
    title,
    titleZh,
    year,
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
    authors: authors.map((author, index) => ({
      id: author.id ?? `auth_${id}_${index}`,
      ...author,
    })),
    tags: [],
    categoryIds: [],
    language,
    citationKey: null,
    attachments: files.map((fileSpec, index) => {
      const targetDir = fileSpec.dir ?? fixture.storageDir;
      const written = writePdf(
        targetDir,
        fileSpec.fileName,
        fileSpec.content ?? `%PDF-1.7\n${id}-${index}\n`,
      );
      const kind = fileSpec.kind ?? 'pdf';
      const relative = path.relative(fixture.storageDir, written.filePath).replace(/\\/g, '/');
      return makeAttachment({
        id: fileSpec.attachmentId,
        paperId: id,
        kind,
        storedPath: written.filePath,
        originalPath: fileSpec.originalPath ?? written.filePath,
        relativePath: fileSpec.relativePath !== undefined
          ? fileSpec.relativePath
          : (relative && !relative.startsWith('..') ? relative : null),
        fileName: fileSpec.fileName,
        language: fileSpec.language ?? (kind === 'translated-pdf' ? 'zh-CN' : null),
        contentHash: fileSpec.contentHash ?? written.hash,
        fileSize: written.size,
        createdAt: fileSpec.createdAt ?? index + 1,
      });
    }),
  };
  fixture.library.papers.push(paper);
  return paper;
}

function listTempFiles(dir) {
  return readdirSync(dir).filter((name) => name.startsWith('.pq-rename-'));
}

test('batch rename updates disk, attachments, aliases, operation log and pathMap', async () => {
  const config = namingConfig();
  const fixture = createLibraryFixture({ config });
  const { appPaths, storageDir, translatedDir, store, library } = fixture;
  try {
    const originalContent = '%PDF-1.7\noriginal\n';
    const translatedContent = '%PDF-1.7\ntranslated\n';
    addPaper(fixture, {
      id: 'paper-1',
      title: 'Tiltrotor Noise',
      year: '2026',
      authors: [{ name: 'Wei Zhang', familyName: 'Zhang', sortOrder: 0 }],
      files: [
        { attachmentId: 'att-orig', fileName: 'old-original.pdf', content: originalContent },
        {
          attachmentId: 'att-zh',
          kind: 'translated-pdf',
          dir: translatedDir,
          fileName: 'old-translated.pdf',
          content: translatedContent,
          language: 'zh-CN',
        },
      ],
    });
    await store.save(library);
    store.getDatabase().prepare('UPDATE papers SET updated_at = ? WHERE id = ?').run(Date.now() + 60_000, 'paper-1');
    const paperBefore = store.load().papers.find((paper) => paper.id === 'paper-1');
    const oldOrigPath = paperBefore.attachments.find((item) => item.id === 'att-orig').storedPath;
    const oldZhPath = paperBefore.attachments.find((item) => item.id === 'att-zh').storedPath;
    const origHash = createHash('sha256').update(originalContent).digest('hex');
    const zhHash = createHash('sha256').update(translatedContent).digest('hex');

    store.upsertPdfAsset({
      asset: { assetId: 'pre-asset', sha256: zhHash, byteLength: Buffer.byteLength(translatedContent), createdAt: 1 },
      location: {
        locationId: 'pre-loc',
        assetId: 'pre-asset',
        absolutePath: oldZhPath,
        relativePath: 'translated-pdfs/old-translated.pdf',
        ownership: 'managed',
        verifiedAt: 1,
      },
      binding: {
        attachmentId: 'att-zh',
        paperId: 'paper-1',
        assetId: 'pre-asset',
        role: 'translated',
        language: 'zh-CN',
        displayName: 'old-translated.pdf',
        originalFilename: 'downloaded-source.pdf',
      },
    });

    const commands = createLibraryCommands({
      appPaths,
      store,
      getActiveRetainPdfPaperIds: () => [],
    });
    const plan = await commands.library_plan_pdf_asset_names({ request: {} });
    assert.equal(plan.namingVersion, 2);
    assert.match(plan.planHash, /^[a-f0-9]{64}$/);
    assert.equal(plan.summary.renameCount, 2);

    const expectedOrigName = '2026_Zhang_Tiltrotor_Noise.pdf';
    const expectedZhName = '2026_Zhang_Tiltrotor_Noise_zh-CN.pdf';
    const newOrigPath = path.join(storageDir, expectedOrigName);
    const newZhPath = path.join(translatedDir, expectedZhName);
    assert.equal(
      plan.operations.find((item) => item.attachmentId === 'att-orig').proposedPath,
      newOrigPath,
    );
    assert.equal(
      plan.operations.find((item) => item.attachmentId === 'att-zh').proposedPath,
      newZhPath,
    );

    const result = await commands.library_apply_pdf_asset_names({
      request: { planHash: plan.planHash, attachmentIds: ['att-orig', 'att-zh'] },
    });
    assert.equal(result.status, 'completed');
    assert.equal(result.renamedCount, 2);
    assert.equal(result.skippedCount, 0);
    assert.equal(result.failedCount, 0);
    assert.match(result.operationId, /^op_/);

    assert.equal(existsSync(oldOrigPath), false);
    assert.equal(existsSync(oldZhPath), false);
    assert.equal(readFileSync(newOrigPath, 'utf8'), originalContent);
    assert.equal(readFileSync(newZhPath, 'utf8'), translatedContent);
    assert.equal(result.pathMap[oldOrigPath], newOrigPath);
    assert.equal(result.pathMap[oldZhPath], newZhPath);

    assert.equal(result.updatedPapers.length, 1);
    const updatedOrig = result.updatedPapers[0].attachments.find((item) => item.id === 'att-orig');
    const updatedZh = result.updatedPapers[0].attachments.find((item) => item.id === 'att-zh');
    assert.equal(updatedOrig.storedPath, newOrigPath);
    assert.equal(updatedOrig.fileName, expectedOrigName);
    assert.equal(updatedOrig.originalPath, oldOrigPath);
    assert.equal(updatedOrig.relativePath, expectedOrigName);
    assert.equal(updatedOrig.missing, false);
    assert.equal(updatedZh.storedPath, newZhPath);
    assert.equal(updatedZh.relativePath, `translated-pdfs/${expectedZhName}`);
    assert.equal(updatedZh.originalPath, oldZhPath);

    const reloaded = store.load().papers.find((paper) => paper.id === 'paper-1');
    assert.equal(reloaded.updatedAt, paperBefore.updatedAt + 2);
    assert.equal(
      reloaded.attachments.find((item) => item.id === 'att-orig').storedPath,
      newOrigPath,
    );
    assert.equal(
      reloaded.attachments.find((item) => item.id === 'att-zh').storedPath,
      newZhPath,
    );

    const operation = store.getPdfAssetOperation(result.operationId);
    assert.equal(operation.status, 'completed');
    assert.equal(operation.schemaVersion, 1);
    assert.equal(operation.ruleVersion, 2);
    assert.equal(operation.planHash, plan.planHash);
    assert.equal(operation.plan.items.length, 2);
    assert.deepEqual(operation.progress.stagedTempPaths, {});
    assert.equal(operation.progress.items.every((item) => item.state === 'renamed'), true);

    const db = store.getDatabase();
    const aliases = db
      .prepare('SELECT * FROM pdf_path_aliases WHERE operation_id = ? ORDER BY old_locator')
      .all(result.operationId);
    assert.equal(aliases.length, 2);
    assert.deepEqual(
      aliases.map((row) => row.old_locator).sort(),
      [oldOrigPath, oldZhPath].sort(),
    );
    for (const alias of aliases) {
      assert.equal(alias.library_id, 'native-library');
      const location = db
        .prepare('SELECT * FROM pdf_asset_locations WHERE location_id = ?')
        .get(alias.location_id);
      assert.ok(location);
      assert.ok(location.absolute_path === newOrigPath || location.absolute_path === newZhPath);
    }

    const zhBinding = db
      .prepare('SELECT * FROM pdf_attachment_bindings WHERE attachment_id = ?')
      .get('att-zh');
    assert.equal(zhBinding.asset_id, 'pre-asset');
    assert.equal(zhBinding.display_name, expectedZhName);
    assert.equal(zhBinding.original_filename, 'downloaded-source.pdf');
    const zhLocation = db
      .prepare('SELECT * FROM pdf_asset_locations WHERE location_id = ?')
      .get('pre-loc');
    assert.equal(zhLocation.absolute_path, newZhPath);
    assert.equal(zhLocation.relative_path, `translated-pdfs/${expectedZhName}`);

    const origBinding = db
      .prepare('SELECT * FROM pdf_attachment_bindings WHERE attachment_id = ?')
      .get('att-orig');
    assert.equal(origBinding.display_name, expectedOrigName);
    assert.equal(origBinding.original_filename, 'old-original.pdf');
    const origAsset = db
      .prepare('SELECT * FROM pdf_assets WHERE asset_id = ?')
      .get(origBinding.asset_id);
    assert.equal(origAsset.sha256, origHash);

    const summaries = await commands.library_list_pdf_asset_operations({ request: { limit: 10 } });
    assert.equal(summaries[0].operationId, result.operationId);
    assert.equal(summaries[0].status, 'completed');
    assert.equal(summaries[0].plannedCount, 2);
    assert.equal(summaries[0].renamedCount, 2);
    assert.equal(summaries[0].hasPendingTempFiles, false);

    const validation = await commands.library_validate_pdf_naming_config({
      request: { config, samplePaperId: 'paper-1' },
    });
    assert.equal(validation.valid, true);
    assert.equal(validation.samples.original, expectedOrigName);
    const invalidValidation = await commands.library_validate_pdf_naming_config({
      request: { config: { originalTemplate: '{unsupported}' } },
    });
    assert.equal(invalidValidation.valid, false);
    assert.ok(invalidValidation.errors.length > 0);

    assert.deepEqual(listTempFiles(storageDir), []);
  } finally {
    store.close();
    cleanupDir(appPaths.dataDir);
  }
});

test('Windows case-only rename uses two-stage temp and updates DB', async () => {
  const fixture = createLibraryFixture({ config: titleOnlyConfig() });
  const { appPaths, storageDir, store, library } = fixture;
  try {
    addPaper(fixture, {
      id: 'paper-case',
      title: 'Paper',
      year: null,
      authors: [],
      files: [{ attachmentId: 'att-case', fileName: 'paper.pdf', content: '%PDF-1.7\ncase\n' }],
    });
    await store.save(library);

    const plan = buildPdfAssetNamePlan(store.load(), { appPaths });
    const operation = plan.operations.find((item) => item.attachmentId === 'att-case');
    assert.equal(operation.executionStatus, 'rename');
    assert.equal(operation.isCaseOnlyRename, true);
    assert.equal(path.basename(operation.proposedPath), 'Paper.pdf');

    const result = await applyPdfAssetNamePlan({
      store,
      appPaths,
      planHash: plan.planHash,
      attachmentIds: ['att-case'],
    });
    assert.equal(result.status, 'completed');
    assert.equal(result.renamedCount, 1);
    assert.equal(result.items[0].oldFileName, 'paper.pdf');
    assert.equal(result.items[0].newFileName, 'Paper.pdf');

    const oldPath = path.join(storageDir, 'paper.pdf');
    const newPath = path.join(storageDir, 'Paper.pdf');
    assert.equal(existsSync(newPath), true);
    assert.equal(readFileSync(newPath, 'utf8'), '%PDF-1.7\ncase\n');
    assert.equal(result.pathMap[oldPath], newPath);
    assert.deepEqual(listTempFiles(storageDir), []);
    if (process.platform === 'win32') {
      assert.ok(readdirSync(storageDir).includes('Paper.pdf'));
    } else {
      assert.equal(existsSync(oldPath), false);
    }
    const reloaded = store.load().papers[0].attachments[0];
    assert.equal(reloaded.storedPath, newPath);
    assert.equal(reloaded.fileName, 'Paper.pdf');
  } finally {
    store.close();
    cleanupDir(appPaths.dataDir);
  }
});

test('cycle (A <-> B) and chain (A -> B -> C) renames land safely via temp staging', async () => {
  const cycleFixture = createLibraryFixture({ config: titleOnlyConfig() });
  try {
    addPaper(cycleFixture, {
      id: 'paper-first',
      title: 'First',
      year: null,
      authors: [],
      files: [{ attachmentId: 'att-first', fileName: 'Second.pdf', content: 'first-content' }],
    });
    addPaper(cycleFixture, {
      id: 'paper-second',
      title: 'Second',
      year: null,
      authors: [],
      files: [{ attachmentId: 'att-second', fileName: 'First.pdf', content: 'second-content' }],
    });
    await cycleFixture.store.save(cycleFixture.library);

    const plan = buildPdfAssetNamePlan(cycleFixture.store.load(), { appPaths: cycleFixture.appPaths });
    assert.equal(
      plan.operations.find((item) => item.attachmentId === 'att-first').proposedPath,
      path.join(cycleFixture.storageDir, 'First.pdf'),
    );
    assert.equal(
      plan.operations.find((item) => item.attachmentId === 'att-second').proposedPath,
      path.join(cycleFixture.storageDir, 'Second.pdf'),
    );
    const result = await applyPdfAssetNamePlan({
      store: cycleFixture.store,
      appPaths: cycleFixture.appPaths,
      planHash: plan.planHash,
      attachmentIds: ['att-first', 'att-second'],
    });
    assert.equal(result.status, 'completed');
    assert.equal(result.renamedCount, 2);
    assert.deepEqual(listTempFiles(cycleFixture.storageDir), []);

    const reloaded = cycleFixture.store.load();
    const firstPaper = reloaded.papers.find((paper) => paper.id === 'paper-first');
    const secondPaper = reloaded.papers.find((paper) => paper.id === 'paper-second');
    assert.equal(
      firstPaper.attachments[0].storedPath,
      path.join(cycleFixture.storageDir, 'First.pdf'),
    );
    assert.equal(
      secondPaper.attachments[0].storedPath,
      path.join(cycleFixture.storageDir, 'Second.pdf'),
    );
    assert.equal(readFileSync(path.join(cycleFixture.storageDir, 'First.pdf'), 'utf8'), 'first-content');
    assert.equal(readFileSync(path.join(cycleFixture.storageDir, 'Second.pdf'), 'utf8'), 'second-content');

    const rolledBack = await rollbackPdfAssetOperation({
      store: cycleFixture.store,
      appPaths: cycleFixture.appPaths,
      operationId: result.operationId,
    });
    assert.equal(rolledBack.status, 'rolled-back');
    assert.equal(rolledBack.rolledBackCount, 2);
    assert.deepEqual(listTempFiles(cycleFixture.storageDir), []);
    assert.equal(readFileSync(path.join(cycleFixture.storageDir, 'First.pdf'), 'utf8'), 'second-content');
    assert.equal(readFileSync(path.join(cycleFixture.storageDir, 'Second.pdf'), 'utf8'), 'first-content');
    assert.equal(
      cycleFixture.store.load().papers.find((paper) => paper.id === 'paper-first').attachments[0].storedPath,
      path.join(cycleFixture.storageDir, 'Second.pdf'),
    );
  } finally {
    cycleFixture.store.close();
    cleanupDir(cycleFixture.appPaths.dataDir);
  }

  const chainFixture = createLibraryFixture({ config: titleOnlyConfig() });
  try {
    addPaper(chainFixture, {
      id: 'paper-a',
      title: 'Two',
      year: null,
      authors: [],
      files: [{ attachmentId: 'att-a', fileName: 'One.pdf', content: 'one-content' }],
    });
    addPaper(chainFixture, {
      id: 'paper-b',
      title: 'Three',
      year: null,
      authors: [],
      files: [{ attachmentId: 'att-b', fileName: 'Two.pdf', content: 'two-content' }],
    });
    addPaper(chainFixture, {
      id: 'paper-c',
      title: 'Four',
      year: null,
      authors: [],
      files: [{ attachmentId: 'att-c', fileName: 'Three.pdf', content: 'three-content' }],
    });
    await chainFixture.store.save(chainFixture.library);

    const plan = buildPdfAssetNamePlan(chainFixture.store.load(), { appPaths: chainFixture.appPaths });
    const result = await applyPdfAssetNamePlan({
      store: chainFixture.store,
      appPaths: chainFixture.appPaths,
      planHash: plan.planHash,
      attachmentIds: ['att-a', 'att-b', 'att-c'],
    });
    assert.equal(result.status, 'completed');
    assert.equal(result.renamedCount, 3);
    assert.deepEqual(listTempFiles(chainFixture.storageDir), []);

    assert.equal(existsSync(path.join(chainFixture.storageDir, 'One.pdf')), false);
    assert.equal(readFileSync(path.join(chainFixture.storageDir, 'Two.pdf'), 'utf8'), 'one-content');
    assert.equal(readFileSync(path.join(chainFixture.storageDir, 'Three.pdf'), 'utf8'), 'two-content');
    assert.equal(readFileSync(path.join(chainFixture.storageDir, 'Four.pdf'), 'utf8'), 'three-content');
    const reloaded = chainFixture.store.load();
    assert.equal(
      reloaded.papers.find((paper) => paper.id === 'paper-a').attachments[0].storedPath,
      path.join(chainFixture.storageDir, 'Two.pdf'),
    );
    assert.equal(
      reloaded.papers.find((paper) => paper.id === 'paper-c').attachments[0].storedPath,
      path.join(chainFixture.storageDir, 'Four.pdf'),
    );

    const rolledBack = await rollbackPdfAssetOperation({
      store: chainFixture.store,
      appPaths: chainFixture.appPaths,
      operationId: result.operationId,
    });
    assert.equal(rolledBack.status, 'rolled-back');
    assert.equal(rolledBack.rolledBackCount, 3);
    assert.deepEqual(listTempFiles(chainFixture.storageDir), []);
    assert.equal(readFileSync(path.join(chainFixture.storageDir, 'One.pdf'), 'utf8'), 'one-content');
    assert.equal(readFileSync(path.join(chainFixture.storageDir, 'Two.pdf'), 'utf8'), 'two-content');
    assert.equal(readFileSync(path.join(chainFixture.storageDir, 'Three.pdf'), 'utf8'), 'three-content');
    assert.equal(existsSync(path.join(chainFixture.storageDir, 'Four.pdf')), false);
  } finally {
    chainFixture.store.close();
    cleanupDir(chainFixture.appPaths.dataDir);
  }
});

test('EBUSY lock isolation leaves locked files untouched and rolls back conflicting chains', async () => {
  const fixture = createLibraryFixture({ config: titleOnlyConfig() });
  const { appPaths, storageDir, store, library } = fixture;
  try {
    addPaper(fixture, {
      id: 'paper-locked',
      title: 'Locked',
      year: null,
      authors: [],
      files: [{ attachmentId: 'att-locked', fileName: 'old-locked.pdf', content: 'locked-content' }],
    });
    addPaper(fixture, {
      id: 'paper-normal',
      title: 'Normal',
      year: null,
      authors: [],
      files: [{ attachmentId: 'att-normal', fileName: 'old-normal.pdf', content: 'normal-content' }],
    });
    await store.save(library);
    const lockedPath = path.join(storageDir, 'old-locked.pdf');
    const renameFn = async (from, to) => {
      if (from === lockedPath) {
        const error = /** @type {any} */ (new Error('EBUSY: resource busy or locked'));
        error.code = 'EBUSY';
        throw error;
      }
      await fsRename(from, to);
    };

    const plan = buildPdfAssetNamePlan(store.load(), { appPaths });
    const result = await applyPdfAssetNamePlan({
      store,
      appPaths,
      planHash: plan.planHash,
      attachmentIds: ['att-locked', 'att-normal'],
      renameFn,
    });
    assert.equal(result.status, 'partial');
    assert.equal(result.renamedCount, 1);
    assert.equal(result.failedCount, 1);
    const lockedItem = result.items.find((item) => item.attachmentId === 'att-locked');
    assert.equal(lockedItem.state, 'failed-locked');
    assert.equal(existsSync(lockedPath), true);
    assert.equal(readFileSync(lockedPath, 'utf8'), 'locked-content');
    assert.equal(existsSync(path.join(storageDir, 'Locked.pdf')), false);
    assert.equal(existsSync(path.join(storageDir, 'Normal.pdf')), true);
    assert.equal(readFileSync(path.join(storageDir, 'Normal.pdf'), 'utf8'), 'normal-content');
    assert.equal(existsSync(path.join(storageDir, 'old-normal.pdf')), false);
    assert.deepEqual(listTempFiles(storageDir), []);

    const reloaded = store.load();
    assert.equal(
      reloaded.papers.find((paper) => paper.id === 'paper-locked').attachments[0].storedPath,
      lockedPath,
    );
    assert.equal(
      reloaded.papers.find((paper) => paper.id === 'paper-normal').attachments[0].storedPath,
      path.join(storageDir, 'Normal.pdf'),
    );
    assert.equal(store.getPdfAssetOperation(result.operationId).status, 'partial');
  } finally {
    store.close();
    cleanupDir(appPaths.dataDir);
  }

  const cycleFixture = createLibraryFixture({ config: titleOnlyConfig() });
  try {
    addPaper(cycleFixture, {
      id: 'paper-first',
      title: 'First',
      year: null,
      authors: [],
      files: [{ attachmentId: 'att-first', fileName: 'Second.pdf', content: 'first-content' }],
    });
    addPaper(cycleFixture, {
      id: 'paper-second',
      title: 'Second',
      year: null,
      authors: [],
      files: [{ attachmentId: 'att-second', fileName: 'First.pdf', content: 'second-content' }],
    });
    addPaper(cycleFixture, {
      id: 'paper-standalone',
      title: 'Standalone',
      year: null,
      authors: [],
      files: [{ attachmentId: 'att-standalone', fileName: 'old-standalone.pdf', content: 'standalone-content' }],
    });
    await cycleFixture.store.save(cycleFixture.library);
    const lockedPath = path.join(cycleFixture.storageDir, 'First.pdf');
    const renameFn = async (from, to) => {
      if (from === lockedPath) {
        const error = /** @type {any} */ (new Error('EBUSY: resource busy or locked'));
        error.code = 'EBUSY';
        throw error;
      }
      await fsRename(from, to);
    };

    const plan = buildPdfAssetNamePlan(cycleFixture.store.load(), { appPaths: cycleFixture.appPaths });
    const result = await applyPdfAssetNamePlan({
      store: cycleFixture.store,
      appPaths: cycleFixture.appPaths,
      planHash: plan.planHash,
      attachmentIds: ['att-first', 'att-second', 'att-standalone'],
      renameFn,
    });
    assert.equal(result.status, 'partial');
    assert.equal(result.renamedCount, 1);
    assert.equal(result.failedCount, 2);
    assert.equal(
      result.items.find((item) => item.attachmentId === 'att-second').state,
      'failed-locked',
    );
    assert.equal(existsSync(path.join(cycleFixture.storageDir, 'First.pdf')), true);
    assert.equal(readFileSync(path.join(cycleFixture.storageDir, 'First.pdf'), 'utf8'), 'second-content');
    assert.equal(existsSync(path.join(cycleFixture.storageDir, 'Second.pdf')), true);
    assert.equal(readFileSync(path.join(cycleFixture.storageDir, 'Second.pdf'), 'utf8'), 'first-content');
    assert.equal(existsSync(path.join(cycleFixture.storageDir, 'Standalone.pdf')), true);
    assert.equal(readFileSync(path.join(cycleFixture.storageDir, 'Standalone.pdf'), 'utf8'), 'standalone-content');
    assert.deepEqual(listTempFiles(cycleFixture.storageDir), []);

    const reloaded = cycleFixture.store.load();
    assert.equal(
      reloaded.papers.find((paper) => paper.id === 'paper-first').attachments[0].storedPath,
      path.join(cycleFixture.storageDir, 'Second.pdf'),
    );
    assert.equal(
      reloaded.papers.find((paper) => paper.id === 'paper-second').attachments[0].storedPath,
      path.join(cycleFixture.storageDir, 'First.pdf'),
    );
    assert.equal(
      reloaded.papers.find((paper) => paper.id === 'paper-standalone').attachments[0].storedPath,
      path.join(cycleFixture.storageDir, 'Standalone.pdf'),
    );
  } finally {
    cycleFixture.store.close();
    cleanupDir(cycleFixture.appPaths.dataDir);
  }
});

test('external, symlink/junction escape, unauthorized, shared, active RetainPDF and stale planHash are blocked', async () => {
  const fixture = createLibraryFixture({ config: titleOnlyConfig() });
  const { appPaths, storageDir, store, library } = fixture;
  const outsideDir = makeTempDir('paperquay-rename-outside-');
  const linkPath = path.join(storageDir, 'escape-link');
  try {
    writePdf(outsideDir, 'outside.pdf', 'outside-content');
    writePdf(outsideDir, 'leak.pdf', 'leak-content');
    const outsidePath = path.join(outsideDir, 'outside.pdf');
    const linked = (() => {
      try {
        symlinkSync(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
        return true;
      } catch {
        return false;
      }
    })();

    addPaper(fixture, {
      id: 'paper-external',
      title: 'External',
      year: null,
      authors: [],
      files: [{ attachmentId: 'att-external', dir: outsideDir, fileName: 'outside.pdf', content: 'outside-content' }],
    });
    addPaper(fixture, {
      id: 'paper-active',
      title: 'Active',
      year: null,
      authors: [],
      files: [{ attachmentId: 'att-active', fileName: 'active-old.pdf', content: 'active-content' }],
    });
    addPaper(fixture, {
      id: 'paper-share-a',
      title: 'Share A',
      year: null,
      authors: [],
      files: [{ attachmentId: 'att-share-a', fileName: 'shared.pdf', content: 'shared-content' }],
    });
    addPaper(fixture, {
      id: 'paper-share-b',
      title: 'Share B',
      year: null,
      authors: [],
      files: [{ attachmentId: 'att-share-b', fileName: 'shared-other.pdf', content: 'unused' }],
    });
    addPaper(fixture, {
      id: 'paper-denied',
      title: 'Denied',
      year: null,
      authors: [],
      files: [{ attachmentId: 'att-denied', fileName: 'forbidden/denied.pdf', content: 'denied-content' }],
    });
    addPaper(fixture, {
      id: 'paper-normal',
      title: 'Normal',
      year: null,
      authors: [],
      files: [{ attachmentId: 'att-normal', fileName: 'normal-old.pdf', content: 'normal-content' }],
    });
    if (linked) {
      const escapePaper = addPaper(fixture, {
        id: 'paper-escape',
        title: 'Escape',
        year: null,
        authors: [],
        files: [],
      });
      const leakPath = path.join(linkPath, 'leak.pdf');
      escapePaper.attachments = [makeAttachment({
        id: 'att-escape',
        paperId: escapePaper.id,
        storedPath: leakPath,
        originalPath: leakPath,
        relativePath: 'escape-link/leak.pdf',
        fileName: 'leak.pdf',
        contentHash: createHash('sha256').update('leak-content').digest('hex'),
        fileSize: Buffer.byteLength('leak-content'),
      })];
    }
    const sharedPath = path.join(storageDir, 'shared.pdf');
    const shareB = library.papers.find((paper) => paper.id === 'paper-share-b');
    shareB.attachments[0].storedPath = sharedPath;
    shareB.attachments[0].originalPath = sharedPath;
    shareB.attachments[0].relativePath = 'shared.pdf';
    shareB.attachments[0].fileSize = 'shared-content'.length;
    await store.save(library);

    const pathPolicy = {
      isReadAllowed: () => true,
      isWriteAllowed: (target) => !String(target).split(/[\\/]/).includes('forbidden'),
    };
    const commands = createLibraryCommands({
      appPaths,
      store,
      pathPolicy,
      getActiveRetainPdfPaperIds: () => ['paper-active'],
    });
    const plan = await commands.library_plan_pdf_asset_names({ request: {} });
    const byAttachment = new Map(plan.operations.map((item) => [item.attachmentId, item]));
    assert.equal(byAttachment.get('att-external').executionStatus, 'skipped-external');
    assert.equal(byAttachment.get('att-active').executionStatus, 'blocked-active-job');
    assert.equal(byAttachment.get('att-share-a').executionStatus, 'skipped-shared');
    assert.equal(byAttachment.get('att-share-b').executionStatus, 'skipped-shared');
    assert.equal(byAttachment.get('att-denied').executionStatus, 'skipped-unauthorized');
    assert.equal(byAttachment.get('att-normal').executionStatus, 'rename');
    if (linked) {
      assert.equal(byAttachment.get('att-escape').executionStatus, 'skipped-external');
    }

    const noop = await commands.library_apply_pdf_asset_names({
      request: {
        planHash: plan.planHash,
        attachmentIds: ['att-external', 'att-active', 'att-share-a', 'att-denied'],
      },
    });
    assert.equal(noop.status, 'noop');
    assert.equal(noop.operationId, '');
    assert.equal(noop.renamedCount, 0);
    assert.deepEqual(noop.items, []);
    assert.equal(existsSync(outsidePath), true);
    assert.equal(existsSync(path.join(storageDir, 'Active.pdf')), false);
    assert.equal(existsSync(sharedPath), true);
    assert.equal(existsSync(path.join(storageDir, 'forbidden', 'denied.pdf')), true);

    await assert.rejects(
      commands.library_apply_pdf_asset_names({
        request: { planHash: 'deadbeef', attachmentIds: ['att-normal'] },
      }),
      /PLAN_STALE/,
    );
    const changedLibrary = store.load();
    const normalPaper = changedLibrary.papers.find((paper) => paper.id === 'paper-normal');
    normalPaper.title = 'Normal Changed';
    await store.save(changedLibrary);
    await assert.rejects(
      commands.library_apply_pdf_asset_names({
        request: { planHash: plan.planHash, attachmentIds: ['att-normal'] },
      }),
      /PLAN_STALE/,
    );

    assert.equal(existsSync(path.join(storageDir, 'Normal.pdf')), false);
    assert.equal(existsSync(path.join(storageDir, 'normal-old.pdf')), true);
    assert.equal(existsSync(path.join(storageDir, 'escape-link')), linked);
    assert.equal(readFileSync(outsidePath, 'utf8'), 'outside-content');
    if (linked) {
      assert.equal(existsSync(path.join(outsideDir, 'leak.pdf')), true);
    }
  } finally {
    try {
      rmSync(linkPath, { recursive: true, force: true });
    } catch {}
    store.close();
    cleanupDir(outsideDir);
    cleanupDir(appPaths.dataDir);
  }
});

test('retainPdfIntegration exposes getActiveRetainPdfPaperIds hook for library integration', () => {
  const dataDir = makeTempDir('paperquay-retain-hook-');
  try {
    const context = {
      store: { loadSettings: () => ({}) },
      appPaths: { dataDir },
      detectFn: async () => ({ running: false, apiBase: '', executablePath: '' }),
      ensureFn: async () => ({ running: false, apiBase: '', executablePath: '' }),
    };
    const integration = createRetainPdfIntegration(context);
    assert.equal(typeof context.getActiveRetainPdfPaperIds, 'function');
    assert.deepEqual(context.getActiveRetainPdfPaperIds(), []);
    assert.equal(typeof integration.retainpdf_get_status, 'function');
  } finally {
    cleanupDir(dataDir);
  }
});

test('rollback restores original filenames + DB and detects rollback conflicts without overwriting', async () => {
  const fixture = createLibraryFixture({ config: titleOnlyConfig() });
  const { appPaths, storageDir, store, library } = fixture;
  try {
    addPaper(fixture, {
      id: 'paper-rollback',
      title: 'Target',
      year: null,
      authors: [],
      files: [{ attachmentId: 'att-rollback', fileName: 'old-target.pdf', content: 'target-content' }],
    });
    await store.save(library);
    const oldPath = path.join(storageDir, 'old-target.pdf');
    const newPath = path.join(storageDir, 'Target.pdf');
    const plan = buildPdfAssetNamePlan(store.load(), { appPaths });
    const applied = await applyPdfAssetNamePlan({
      store,
      appPaths,
      planHash: plan.planHash,
      attachmentIds: ['att-rollback'],
    });
    assert.equal(applied.status, 'completed');
    assert.equal(existsSync(newPath), true);
    assert.equal(existsSync(oldPath), false);

    const rolledBack = await rollbackPdfAssetOperation({
      store,
      appPaths,
      operationId: applied.operationId,
    });
    assert.equal(rolledBack.status, 'rolled-back');
    assert.equal(rolledBack.rolledBackCount, 1);
    assert.equal(rolledBack.conflictCount, 0);
    assert.equal(rolledBack.failedCount, 0);
    assert.equal(rolledBack.pathMap[newPath], oldPath);
    assert.equal(rolledBack.items[0].state, 'rolled-back');
    assert.equal(existsSync(oldPath), true);
    assert.equal(readFileSync(oldPath, 'utf8'), 'target-content');
    assert.equal(existsSync(newPath), false);
    const restoredAttachment = store.load().papers[0].attachments[0];
    assert.equal(restoredAttachment.storedPath, oldPath);
    assert.equal(restoredAttachment.fileName, 'old-target.pdf');
    assert.equal(restoredAttachment.relativePath, 'old-target.pdf');
    assert.equal(restoredAttachment.originalPath, oldPath);
    assert.equal(store.getPdfAssetOperation(applied.operationId).status, 'rolled-back');
    await assert.rejects(
      rollbackPdfAssetOperation({ store, appPaths, operationId: applied.operationId }),
      /已回滚/,
    );
  } finally {
    store.close();
    cleanupDir(appPaths.dataDir);
  }

  const conflictFixture = createLibraryFixture({ config: titleOnlyConfig() });
  const { appPaths: conflictAppPaths, storageDir: conflictStorage, store: conflictStore, library: conflictLibrary } = conflictFixture;
  try {
    addPaper(conflictFixture, {
      id: 'paper-conflict',
      title: 'Conflict',
      year: null,
      authors: [],
      files: [{ attachmentId: 'att-conflict', fileName: 'old-conflict.pdf', content: 'conflict-content' }],
    });
    addPaper(conflictFixture, {
      id: 'paper-clean',
      title: 'Clean',
      year: null,
      authors: [],
      files: [{ attachmentId: 'att-clean', fileName: 'old-clean.pdf', content: 'clean-content' }],
    });
    await conflictStore.save(conflictLibrary);
    const conflictOld = path.join(conflictStorage, 'old-conflict.pdf');
    const conflictNew = path.join(conflictStorage, 'Conflict.pdf');
    const cleanOld = path.join(conflictStorage, 'old-clean.pdf');
    const cleanNew = path.join(conflictStorage, 'Clean.pdf');
    const plan = buildPdfAssetNamePlan(conflictStore.load(), { appPaths: conflictAppPaths });
    const applied = await applyPdfAssetNamePlan({
      store: conflictStore,
      appPaths: conflictAppPaths,
      planHash: plan.planHash,
      attachmentIds: ['att-conflict', 'att-clean'],
    });
    assert.equal(applied.status, 'completed');
    assert.equal(existsSync(conflictNew), true);
    assert.equal(existsSync(cleanNew), true);
    // Occupy the old path with an unrelated file so rollback must refuse to overwrite it.
    writeFileSync(conflictOld, 'intruder-content', 'utf8');

    const rolledBack = await rollbackPdfAssetOperation({
      store: conflictStore,
      appPaths: conflictAppPaths,
      operationId: applied.operationId,
    });
    assert.equal(rolledBack.status, 'partial');
    assert.equal(rolledBack.rolledBackCount, 1);
    assert.equal(rolledBack.conflictCount, 1);
    assert.equal(rolledBack.failedCount, 0);
    const conflictItem = rolledBack.items.find((item) => item.attachmentId === 'att-conflict');
    assert.equal(conflictItem.state, 'rollback-conflict');
    const cleanItem = rolledBack.items.find((item) => item.attachmentId === 'att-clean');
    assert.equal(cleanItem.state, 'rolled-back');
    assert.equal(readFileSync(conflictOld, 'utf8'), 'intruder-content');
    assert.equal(readFileSync(conflictNew, 'utf8'), 'conflict-content');
    assert.equal(existsSync(cleanOld), true);
    assert.equal(existsSync(cleanNew), false);
    const reloaded = conflictStore.load();
    assert.equal(
      reloaded.papers.find((paper) => paper.id === 'paper-conflict').attachments[0].storedPath,
      conflictNew,
    );
    assert.equal(
      reloaded.papers.find((paper) => paper.id === 'paper-clean').attachments[0].storedPath,
      cleanOld,
    );
    assert.equal(conflictStore.getPdfAssetOperation(applied.operationId).status, 'partial');
  } finally {
    conflictStore.close();
    cleanupDir(conflictAppPaths.dataDir);
  }
});

test('crash recovery restores lingering temp files and reverses committed running items', async () => {
  const fixture = createLibraryFixture({ config: titleOnlyConfig() });
  const { appPaths, storageDir, store, library } = fixture;
  try {
    const oldOne = path.join(storageDir, 'old-one.pdf');
    const newOne = path.join(storageDir, 'Crash_One.pdf');
    const oldTwo = path.join(storageDir, 'old-two.pdf');
    const newTwo = path.join(storageDir, 'Crash_Two.pdf');
    const tempPath = path.join(storageDir, '.pq-rename-deadbeef-0.tmp.pdf');
    writeFileSync(newOne, 'one-content', 'utf8');
    writeFileSync(tempPath, 'two-content', 'utf8');

    const paperOne = addPaper(fixture, {
      id: 'paper-crash-one',
      title: 'Crash One',
      year: null,
      authors: [],
      files: [],
    });
    paperOne.attachments = [makeAttachment({
      id: 'att-crash-one',
      paperId: paperOne.id,
      storedPath: newOne,
      relativePath: 'Crash_One.pdf',
      fileName: 'Crash_One.pdf',
      contentHash: createHash('sha256').update('one-content').digest('hex'),
      fileSize: 'one-content'.length,
    })];
    const paperTwo = addPaper(fixture, {
      id: 'paper-crash-two',
      title: 'Crash Two',
      year: null,
      authors: [],
      files: [],
    });
    paperTwo.attachments = [makeAttachment({
      id: 'att-crash-two',
      paperId: paperTwo.id,
      storedPath: oldTwo,
      relativePath: 'old-two.pdf',
      fileName: 'old-two.pdf',
      contentHash: createHash('sha256').update('two-content').digest('hex'),
      fileSize: 'two-content'.length,
    })];
    await store.save(library);

    const operationId = 'op_crash_recovery_1';
    store.savePdfAssetOperation({
      operationId,
      schemaVersion: 1,
      ruleVersion: 2,
      planHash: 'crash-plan-hash',
      status: 'running',
      plan: {
        namingVersion: 2,
        planHash: 'crash-plan-hash',
        selectedAttachmentIds: ['att-crash-one', 'att-crash-two'],
        items: [
          {
            paperId: paperOne.id,
            attachmentId: 'att-crash-one',
            role: 'original',
            currentPath: oldOne,
            proposedPath: newOne,
            currentFileName: 'old-one.pdf',
            proposedFileName: 'Crash_One.pdf',
            contentHash: paperOne.attachments[0].contentHash,
            fileSize: 'one-content'.length,
          },
          {
            paperId: paperTwo.id,
            attachmentId: 'att-crash-two',
            role: 'original',
            currentPath: oldTwo,
            proposedPath: newTwo,
            currentFileName: 'old-two.pdf',
            proposedFileName: 'Crash_Two.pdf',
            contentHash: paperTwo.attachments[0].contentHash,
            fileSize: 'two-content'.length,
          },
        ],
      },
      progress: {
        items: [
          {
            paperId: paperOne.id,
            attachmentId: 'att-crash-one',
            role: 'original',
            oldPath: oldOne,
            newPath: newOne,
            oldFileName: 'old-one.pdf',
            newFileName: 'Crash_One.pdf',
            oldRelativePath: 'old-one.pdf',
            newRelativePath: 'Crash_One.pdf',
            state: 'renamed',
            reason: '',
            error: '',
          },
        ],
        stagedTempPaths: { 'att-crash-two': tempPath },
      },
      createdAt: Date.now() - 1000,
      updatedAt: Date.now() - 500,
    });

    const activeSummaries = listPdfAssetOperationSummaries(store, { activeOnly: true });
    assert.equal(activeSummaries.length, 1);
    assert.equal(activeSummaries[0].operationId, operationId);
    assert.equal(activeSummaries[0].hasPendingTempFiles, true);
    assert.equal(activeSummaries[0].plannedCount, 2);
    assert.equal(activeSummaries[0].renamedCount, 1);

    const recovered = await rollbackPdfAssetOperation({
      store,
      appPaths,
      operationId,
    });
    assert.equal(recovered.status, 'rolled-back');
    assert.equal(recovered.rolledBackCount, 2);
    assert.equal(recovered.conflictCount, 0);
    assert.equal(recovered.failedCount, 0);
    assert.equal(recovered.pathMap[newOne], oldOne);
    assert.equal(existsSync(oldOne), true);
    assert.equal(readFileSync(oldOne, 'utf8'), 'one-content');
    assert.equal(existsSync(newOne), false);
    assert.equal(existsSync(oldTwo), true);
    assert.equal(readFileSync(oldTwo, 'utf8'), 'two-content');
    assert.equal(existsSync(tempPath), false);
    assert.equal(existsSync(newTwo), false);

    const reloaded = store.load();
    const restoredOne = reloaded.papers.find((paper) => paper.id === paperOne.id).attachments[0];
    const restoredTwo = reloaded.papers.find((paper) => paper.id === paperTwo.id).attachments[0];
    assert.equal(restoredOne.storedPath, oldOne);
    assert.equal(restoredOne.fileName, 'old-one.pdf');
    assert.equal(restoredOne.relativePath, 'old-one.pdf');
    assert.equal(restoredTwo.storedPath, oldTwo);
    const operation = store.getPdfAssetOperation(operationId);
    assert.equal(operation.status, 'rolled-back');
    assert.deepEqual(operation.progress.stagedTempPaths, {});
    await assert.rejects(
      rollbackPdfAssetOperation({ store, appPaths, operationId }),
      /已回滚/,
    );
  } finally {
    store.close();
    cleanupDir(appPaths.dataDir);
  }
});

test('IPC allowlist and schema validation cover PDF naming commands', () => {
  for (const command of [
    'library_validate_pdf_naming_config',
    'library_apply_pdf_asset_names',
    'library_rollback_pdf_asset_operation',
    'library_list_pdf_asset_operations',
  ]) {
    assert.equal(RENDERER_ALLOWED_COMMANDS.has(command), true, command);
  }

  assert.equal(validateIpcArgs('library_plan_pdf_asset_names', {}), true);
  assert.equal(
    validateIpcArgs('library_plan_pdf_asset_names', {
      request: { paperIds: ['p1'], roles: ['original'] },
    }),
    true,
  );
  assert.throws(
    () => validateIpcArgs('library_plan_pdf_asset_names', { request: 'bad' }),
    /IPC_INVALID_ARGS/,
  );

  assert.equal(
    validateIpcArgs('library_validate_pdf_naming_config', {
      request: { config: { originalTemplate: '{year}_{title}' }, samplePaperId: 'p1' },
    }),
    true,
  );
  assert.equal(validateIpcArgs('library_validate_pdf_naming_config', {}), true);
  assert.throws(
    () => validateIpcArgs('library_validate_pdf_naming_config', { request: { config: 'nope' } }),
    /IPC_INVALID_ARGS/,
  );
  assert.equal(
    validateIpcResult('library_validate_pdf_naming_config', {
      valid: true,
      errors: [],
      warnings: [],
      samples: { original: 'a.pdf', translated: 'a_zh-CN.pdf', translatedSideBySide: 'a_zh-CN_sbs.pdf' },
    }),
    true,
  );
  assert.throws(
    () => validateIpcResult('library_validate_pdf_naming_config', { valid: 'yes' }),
    /IPC_INVALID_RESULT/,
  );

  assert.equal(
    validateIpcArgs('library_apply_pdf_asset_names', {
      request: {
        planHash: 'abc',
        attachmentIds: ['att-1'],
        scope: { paperIds: ['p1'] },
        overrideConfig: { preset: 'custom' },
      },
    }),
    true,
  );
  assert.throws(
    () => validateIpcArgs('library_apply_pdf_asset_names', {}),
    /IPC_INVALID_ARGS/,
  );
  assert.throws(
    () => validateIpcArgs('library_apply_pdf_asset_names', {
      request: { attachmentIds: ['att-1'] },
    }),
    /IPC_INVALID_ARGS/,
  );
  assert.throws(
    () => validateIpcArgs('library_apply_pdf_asset_names', {
      request: { planHash: 'abc', attachmentIds: 'att-1' },
    }),
    /IPC_INVALID_ARGS/,
  );
  const applyResult = {
    operationId: 'op_1',
    status: 'completed',
    renamedCount: 1,
    skippedCount: 0,
    failedCount: 0,
    pathMap: {},
    updatedPapers: [],
    items: [],
  };
  assert.equal(validateIpcResult('library_apply_pdf_asset_names', applyResult), true);
  assert.equal(
    validateIpcResult('library_apply_pdf_asset_names', { ...applyResult, status: 'noop' }),
    true,
  );
  assert.throws(
    () => validateIpcResult('library_apply_pdf_asset_names', { ...applyResult, status: 'bogus' }),
    /IPC_INVALID_RESULT/,
  );
  assert.throws(
    () => validateIpcResult('library_apply_pdf_asset_names', { operationId: 'op_1' }),
    /IPC_INVALID_RESULT/,
  );

  assert.equal(
    validateIpcArgs('library_rollback_pdf_asset_operation', { request: { operationId: 'op_1' } }),
    true,
  );
  assert.throws(
    () => validateIpcArgs('library_rollback_pdf_asset_operation', { request: {} }),
    /IPC_INVALID_ARGS/,
  );
  const rollbackResult = {
    operationId: 'op_1',
    status: 'rolled-back',
    rolledBackCount: 1,
    conflictCount: 0,
    failedCount: 0,
    pathMap: {},
    updatedPapers: [],
    items: [],
  };
  assert.equal(validateIpcResult('library_rollback_pdf_asset_operation', rollbackResult), true);
  assert.throws(
    () => validateIpcResult('library_rollback_pdf_asset_operation', {
      ...rollbackResult,
      status: 'completed',
    }),
    /IPC_INVALID_RESULT/,
  );

  assert.equal(validateIpcArgs('library_list_pdf_asset_operations', {}), true);
  assert.equal(
    validateIpcArgs('library_list_pdf_asset_operations', {
      request: { limit: 10, activeOnly: true },
    }),
    true,
  );
  assert.throws(
    () => validateIpcArgs('library_list_pdf_asset_operations', { request: { limit: 0 } }),
    /IPC_INVALID_ARGS/,
  );
  assert.equal(validateIpcResult('library_list_pdf_asset_operations', []), true);
  assert.throws(
    () => validateIpcResult('library_list_pdf_asset_operations', {}),
    /IPC_INVALID_RESULT/,
  );
});
test('rollback refuses a PDF replaced in place after rename', async () => {
  const fixture = createLibraryFixture({ config: titleOnlyConfig() });
  const { appPaths, storageDir, store, library } = fixture;
  try {
    addPaper(fixture, { id: 'p', title: 'Target', authors: [], year: null,
      files: [{ attachmentId: 'a', fileName: 'old.pdf' }] });
    store.save(library);
    const plan = buildPdfAssetNamePlan(store.load(), { appPaths });
    const applied = await applyPdfAssetNamePlan({ store, appPaths, planHash: plan.planHash, attachmentIds: ['a'] });
    const destination = path.join(storageDir, 'Target.pdf');
    writeFileSync(destination, 'replacement');
    const result = await rollbackPdfAssetOperation({ store, appPaths, operationId: applied.operationId });
    assert.equal(result.conflictCount, 1);
    assert.equal(readFileSync(destination, 'utf8'), 'replacement');
    assert.equal(existsSync(path.join(storageDir, 'old.pdf')), false);
  } finally {
    store.close();
    cleanupDir(appPaths.dataDir);
  }
});
