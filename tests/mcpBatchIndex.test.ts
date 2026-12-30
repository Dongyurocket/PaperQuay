import test, { after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PDFDocument, StandardFonts } from 'pdf-lib';

const require = createRequire(import.meta.url);
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { createRagStore } = require('../electron/backend/ragStore.cjs');
const { encryptSecretValue } = require('../electron/backend/secretStorage.cjs');
const { createOperationCatalog } = require('../electron/core/operationCatalog.cjs');
const { RAG_INDEX_OPERATION_DEFINITIONS } = require('../electron/mcp/domains/ragIndexWrite.cjs');
const { SET_CATEGORY_RAG_ENABLED_OPERATION } = require('../electron/mcp/domains/papersBatchWrite.cjs');
const { APP_SETTINGS_VERSION } = require('../src/shared/appSettingsContract.cjs');
const { handleToolCall } = require('../electron/mcp/mcpTools.cjs');

const TEST_ROOT = path.resolve(process.cwd(), '.tmp-work', 'w1-c-test', 'mcp');

after(() => {
  rmSync(TEST_ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

async function writeRealPdf(filePath: string, text: string) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, 800]);
  page.drawText(text, { x: 50, y: 720, size: 12, font });
  writeFileSync(filePath, await doc.save());
}

function setupMcpFixture(t: TestContext, name: string, serviceOptions: Record<string, unknown> = {}) {
  mkdirSync(TEST_ROOT, { recursive: true });
  const root = path.join(TEST_ROOT, `${name}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
  const dataDir = path.join(root, 'PaperQuay');
  const storageDir = path.join(dataDir, 'paperquay-data');
  mkdirSync(storageDir, { recursive: true });

  const store = createLibraryStore({
    dataDir,
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
  });
  try {
    const lib = store.load();
    lib.settings.storageDir = storageDir;
    store.save(lib);
  } finally {
    store.close();
  }

  const service = new PaperQuayKnowledgeService({
    dataDir,
    isAppRunning: () => false,
    ...serviceOptions,
  });

  t.after(() => {
    service.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  return { root, dataDir, storageDir, service };
}

test('list_rag_index_statuses & preview_batch_index_papers are strictly read-only and expose sanitized 3-boolean runtime', async (t) => {
  const { dataDir, service } = setupMcpFixture(t, 'ro-status');
  const pdf1 = path.join(dataDir, 'alpha.pdf');
  const pdf2 = path.join(dataDir, 'beta.pdf');
  await writeRealPdf(pdf1, 'Hover rotor aerodynamics and acoustic noise signature analysis.');
  await writeRealPdf(pdf2, 'Transition corridor stability of tiltrotor aircraft configurations.');

  const p1 = service.importPdfs({ paths: [pdf1], metadata: { [pdf1]: { title: 'Alpha Rotor' } } }).imported[0].id;
  const p2 = service.importPdfs({ paths: [pdf2], metadata: { [pdf2]: { title: 'Beta Tiltrotor' } }, ragEnabled: false }).imported[0].id;
  service.close();

  // Strictly read-only service: any attempt to open a writable library store fails the test.
  const roService = new PaperQuayKnowledgeService({
    dataDir,
    isAppRunning: () => true,
    libraryStoreFactory: () => {
      throw new Error('READ_ONLY_VIOLATION: must not open writable store');
    },
  });
  try {
    const statuses = roService.listRagIndexStatuses({});
    assert.equal(statuses.summary.matchedPapers, 2);
    assert.equal(statuses.summary.countsByStatus.none, 1);
    assert.equal(statuses.summary.countsByStatus.excluded, 1);
    assert.equal(statuses.runtime.configured, false);
    assert.equal(statuses.runtime.supported, false);
    assert.equal(statuses.runtime.migrationRequired, false);

    const preview = roService.previewBatchIndexPapers({ indexMode: 'auto', enableBeforeIndex: true });
    assert.equal(preview.resolvedIndexMode, 'unavailable');
    assert.equal(preview.diagnostic.code, 'EMBEDDING_NOT_CONFIGURED');
    assert.equal(preview.summary.willIndexCount, 2);
    assert.equal(preview.summary.willEnableRagCount, 1);

    const lexPreview = roService.previewBatchIndexPapers({ indexMode: 'lexical', enableBeforeIndex: false });
    assert.equal(lexPreview.resolvedIndexMode, 'lexical');
    assert.equal(lexPreview.summary.willIndexCount, 1);
    assert.equal(lexPreview.summary.willSkipCount, 1);
    assert.equal(lexPreview.skipReasonCounts.RAG_DISABLED, 1);

    // Verify Operation Catalog wires all 5 Batch C operations cleanly
    const catalog = createOperationCatalog([...RAG_INDEX_OPERATION_DEFINITIONS, SET_CATEGORY_RAG_ENABLED_OPERATION]);
    assert.equal(catalog.size, 5);
    assert.ok(catalog.getByMcpName('list_rag_index_statuses'));
    assert.ok(catalog.getByCliPath(['index', 'run']));
    assert.ok(catalog.getByCliPath(['category', 'rag']));

    const viaCatalog = await catalog.execute('rag.list_index_statuses', { service: roService }, { paperIds: [p1, p2] });
    assert.equal((viaCatalog as any).matchedTotal, 2);
  } finally {
    roService.close();
  }
});

test('index_papers, search_papers (ragIndexStatus/mineruStatus), clear_paper_rag_indexes, and set_category_rag_enabled end-to-end', async (t) => {
  const { dataDir, service } = setupMcpFixture(t, 'e2e-batch');
  const pdf1 = path.join(dataDir, 'p1.pdf');
  const pdf2 = path.join(dataDir, 'p2.pdf');
  await writeRealPdf(pdf1, 'Vortex ring state boundary measurements for coaxial eVTOL propellers.');
  await writeRealPdf(pdf2, 'Battery thermal runaway mitigation in distributed electric propulsion.');

  const parentCat = service.manageCategory({ action: 'create', name: 'Propulsion' }).category.id;
  const childCat = service.manageCategory({ action: 'create', name: 'Rotors', parentId: parentCat }).category.id;
  const otherCat = service.manageCategory({ action: 'create', name: 'Safety' }).category.id;

  const p1 = service.importPdfs({ paths: [pdf1], targetCategoryId: childCat, metadata: { [pdf1]: { title: 'Coaxial eVTOL' } } }).imported[0].id;
  const p2 = service.importPdfs({ paths: [pdf2], targetCategoryId: otherCat, metadata: { [pdf2]: { title: 'Thermal Safety' } } }).imported[0].id;
  // Make p1 shared across childCat and otherCat
  service.setPaperCategories({ paperIds: [p1], add: [otherCat] });

  // Index p1 with lexical mode
  const idxRes = await service.indexPapers({ paperIds: [p1], indexMode: 'lexical' });
  assert.equal(idxRes.summary.succeeded, 1);
  assert.equal(idxRes.results[0].ragIndexStatus, 'lexical-only');

  // Mark p1 mineru_status = 'parsed' to test search_papers mineruStatus filter
  const libDb = service.getLibraryStore().getDatabase();
  libDb.prepare(`
    INSERT INTO paper_processing_status (paper_id, mineru_status, updated_at)
    VALUES (?, 'parsed', ?)
    ON CONFLICT(paper_id) DO UPDATE SET mineru_status = excluded.mineru_status
  `).run(p1, Date.now());

  // search_papers default call remains backwards-compatible (does not attach processing status fields)
  const plainSearch = service.searchPapers({ query: 'Coaxial' });
  assert.equal(plainSearch.total, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(plainSearch.papers[0], 'ragIndexStatus'), false);

  // search_papers with ragIndexStatus: 'lexical-only' & mineruStatus: 'parsed'
  const lexSearch = service.searchPapers({ ragIndexStatus: 'lexical-only', mineruStatus: 'parsed' });
  assert.equal(lexSearch.total, 1);
  assert.equal(lexSearch.papers[0].id, p1);
  assert.equal(lexSearch.papers[0].ragIndexStatus, 'lexical-only');
  assert.equal(lexSearch.papers[0].mineruStatus, 'parsed');
  assert.equal(lexSearch.papers[0].sourceStatus, 'single');

  const noneSearch = service.searchPapers({ ragIndexStatus: 'none' });
  assert.equal(noneSearch.total, 1);
  assert.equal(noneSearch.papers[0].id, p2);

  // set_category_rag_enabled on parentCat toggles childCat papers & reports sharedPaperCount === 1
  const catToggle = service.setCategoryRagEnabled({ categoryId: parentCat, ragEnabled: false });
  assert.equal(catToggle.totalPapers, 1);
  assert.equal(catToggle.updatedCount, 1);
  assert.equal(catToggle.sharedPaperCount, 1);
  assert.equal(service.getPaperDetails({ paperId: p1 }).ragEnabled, false);

  // Re-enable category
  service.setCategoryRagEnabled({ categoryId: parentCat, ragEnabled: true });
  assert.equal(service.getPaperDetails({ paperId: p1 }).ragEnabled, true);

  // clear_paper_rag_indexes removes chunks/vectors while preserving ragEnabled === true
  const cleared = service.clearPaperRagIndexes({ paperIds: [p1] });
  assert.equal(cleared.summary.cleared, 1);
  assert.equal(cleared.ragEnabledPreserved, true);
  assert.equal(service.getPaperDetails({ paperId: p1 }).ragEnabled, true);

  const afterClearStatuses = service.listRagIndexStatuses({ paperIds: [p1] });
  assert.equal(afterClearStatuses.items[0].ragIndexStatus, 'none');
});

test('import_pdfs honors preserveOriginalPath setting (false -> originalPath is null)', async (t) => {
  const { dataDir, service } = setupMcpFixture(t, 'preserve-path');
  const pdf = path.join(dataDir, 'source-privacy.pdf');
  await writeRealPdf(pdf, 'Privacy test PDF content.');

  // Disable preserveOriginalPath in library settings
  const store = service.getLibraryStore();
  const lib = store.load();
  lib.settings.preserveOriginalPath = false;
  store.save(lib);

  const imported = service.importPdfs({ paths: [pdf] });
  assert.equal(imported.summary.importedCount, 1);
  const paperId = imported.imported[0].id;
  const storedPaper = store.getPaper(paperId);
  assert.equal(storedPaper.attachments[0].originalPath, null);
});

test('ADR-0006 Amendment: strict mode blocks while running; autonomous parallel mode (env & public setting) allows Class A/B while preserving red lines', async (t) => {
  const { root, dataDir } = setupMcpFixture(t, 'adr0006');
  const pdf = path.join(dataDir, 'parallel.pdf');
  await writeRealPdf(pdf, 'Autonomous parallel write governance test document.');

  // Seed one paper with desktop closed
  const seedSvc = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => false });
  const paperId = seedSvc.importPdfs({ paths: [pdf], metadata: { [pdf]: { title: 'Initial Title' } } }).imported[0].id;
  seedSvc.close();

  // 1. Default strict mode while desktop running -> blocked without allowWhileAppRunning
  const strictSvc = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => true });
  try {
    await assert.rejects(() => strictSvc.indexPapers({ paperIds: [paperId], indexMode: 'lexical' }), {
      code: 'APP_RUNNING_WRITE_BLOCKED',
    });
    assert.throws(() => strictSvc.updatePaper({ paperId, title: 'Blocked' }), {
      code: 'APP_RUNNING_WRITE_BLOCKED',
    });

    // 2. Autonomous parallel mode via PAPERQUAY_MCP_ALLOW_PARALLEL=1
    const prevEnv = process.env.PAPERQUAY_MCP_ALLOW_PARALLEL;
    process.env.PAPERQUAY_MCP_ALLOW_PARALLEL = '1';
    try {
      // Class A: index_papers succeeds directly without allowWhileAppRunning
      const idxRes = await strictSvc.indexPapers({ paperIds: [paperId], indexMode: 'lexical' });
      assert.equal(idxRes.summary.succeeded, 1);

      // Class B: update_paper succeeds without allowWhileAppRunning or expectedUpdatedAt (in-transaction latest-row patch)
      const updated = strictSvc.updatePaper({ paperId, title: 'Autonomous Title' });
      assert.equal(updated.paper.title, 'Autonomous Title');

      // Explicit stale expectedUpdatedAt is STILL rejected with PAPER_CONFLICT!
      assert.throws(
        () => strictSvc.updatePaper({ paperId, title: 'Stale', expectedUpdatedAt: 1 }),
        { code: 'PAPER_CONFLICT' },
      );

      // Hard red line 1: PAPERQUAY_MCP_WRITE=off STILL blocks!
      process.env.PAPERQUAY_MCP_WRITE = 'off';
      try {
        await assert.rejects(() => strictSvc.indexPapers({ paperIds: [paperId], indexMode: 'lexical' }), {
          code: 'MCP_WRITE_DISABLED',
        });
      } finally {
        delete process.env.PAPERQUAY_MCP_WRITE;
      }

      // Hard red line 2: BACKUP_RESTORE_PENDING STILL blocks!
      const restoreDir = path.join(root, 'PaperQuay-restore');
      mkdirSync(restoreDir, { recursive: true });
      writeFileSync(path.join(restoreDir, 'pending.json'), '{}', 'utf8');
      try {
        await assert.rejects(() => strictSvc.indexPapers({ paperIds: [paperId], indexMode: 'lexical' }), {
          code: 'BACKUP_RESTORE_PENDING',
        });
      } finally {
        rmSync(restoreDir, { recursive: true, force: true });
      }
    } finally {
      if (prevEnv === undefined) delete process.env.PAPERQUAY_MCP_ALLOW_PARALLEL;
      else process.env.PAPERQUAY_MCP_ALLOW_PARALLEL = prevEnv;
    }

    // 3. Autonomous parallel mode via public setting `mcpAllowParallelWrite: true` in paperquay.config.json
    const configPath = path.join(dataDir, '.settings', 'paperquay.config.json');
    mkdirSync(path.dirname(configPath), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({
        version: APP_SETTINGS_VERSION,
        revision: 2,
        updatedAt: Date.now(),
        settings: { mcpAllowParallelWrite: true },
      }),
      'utf8',
    );
    const settingRes = strictSvc.updatePaper({ paperId, title: 'Updated Via Public Setting' });
    assert.equal(settingRes.paper.title, 'Updated Via Public Setting');
  } finally {
    strictSvc.close();
  }
});

test('PaperQuayKnowledgeService injects real pdfRebuildRunner so replace_original_pdf(rebuild: true) indexes new PDF and unpauses', async (t) => {
  const { dataDir, service } = setupMcpFixture(t, 'rebuild-runner');
  assert.equal(typeof service.pdfRebuildRunner, 'function');

  const v1Pdf = path.join(dataDir, 'v1.pdf');
  const v2Pdf = path.join(dataDir, 'v2.pdf');
  await writeRealPdf(v1Pdf, 'Original version one text about rotor blade stall.');
  await writeRealPdf(v2Pdf, 'Replacement version two text about harmonic acoustic shielding.');

  const paperId = service.importPdfs({ paths: [v1Pdf], metadata: { [v1Pdf]: { title: 'Rebuild Paper' } } }).imported[0].id;
  const origAttId = service.getPaperDetails({ paperId }).attachments[0].id;

  const preview = await handleToolCall(service, 'preview_attachment_change', {
    paperId,
    action: 'replace',
    attachmentId: origAttId,
    sourcePath: v2Pdf,
    oldDisposition: 'version',
    rebuild: true,
  });
  assert.deepEqual(preview.blockedReasons, []);

  const committed = await handleToolCall(service, 'replace_original_pdf', {
    paperId,
    attachmentId: origAttId,
    sourcePath: v2Pdf,
    oldDisposition: 'version',
    rebuild: true,
    previewVersion: preview.previewVersion,
    expectedUpdatedAt: preview.expectedUpdatedAt,
    requestId: 'req-rebuild-1',
  });

  assert.equal(committed.rebuild.requested, true);
  assert.equal(committed.rebuild.status, 'succeeded');
  assert.equal(committed.indexStatus, 'rebuild-succeeded');

  // Verify paper is unpaused and new text is indexed in rag.sqlite!
  const details = service.getPaperDetails({ paperId });
  assert.equal(details.sourcePaused, false);

  const searchHit = await service.searchKnowledgeBase({ query: 'harmonic acoustic shielding', mode: 'keyword' });
  assert.ok(searchHit.results.some((r: any) => r.paperId === paperId));

  // Verify enc:v2: hybrid also works through pdfRebuildRunner
  const v3Pdf = path.join(dataDir, 'v3.pdf');
  await writeRealPdf(v3Pdf, 'Version three hybrid vector embedding verification text.');
  const encrypted = encryptSecretValue(JSON.stringify({ embeddingApiKey: 'sk-rebuild-test-12345678' }), service.appPaths);
  mkdirSync(path.dirname(service.appPaths.configPath), { recursive: true });
  writeFileSync(
    service.appPaths.configPath,
    JSON.stringify({
      version: APP_SETTINGS_VERSION,
      revision: 1,
      updatedAt: Date.now(),
      settings: { embeddingBaseUrl: 'https://api.example.com/v1', embeddingModel: 'text-embedding-3-small', embeddingDimensions: 4 },
      secretsEncrypted: encrypted,
    }),
    'utf8',
  );

  const svcHybrid = new PaperQuayKnowledgeService({
    dataDir,
    isAppRunning: () => false,
    embedBatchFn: async (texts: string[]) => texts.map(() => [0.25, 0.25, 0.25, 0.25]),
  });
  try {
    const currentPrimaryId = svcHybrid.getPaperDetails({ paperId }).primaryAttachmentId;
    const preview3 = await handleToolCall(svcHybrid, 'preview_attachment_change', {
      paperId,
      action: 'replace',
      attachmentId: currentPrimaryId,
      sourcePath: v3Pdf,
      oldDisposition: 'version',
      rebuild: true,
    });
    const committed3 = await handleToolCall(svcHybrid, 'replace_original_pdf', {
      paperId,
      attachmentId: currentPrimaryId,
      sourcePath: v3Pdf,
      oldDisposition: 'version',
      rebuild: true,
      previewVersion: preview3.previewVersion,
      expectedUpdatedAt: preview3.expectedUpdatedAt,
      requestId: 'req-rebuild-2',
    });
    assert.equal(committed3.rebuild.status, 'succeeded');

    const ragDb = createRagStore(svcHybrid.appPaths, { readOnly: true });
    try {
      const st = ragDb.getDocumentIndexStatus({ documentKey: paperId, sourceType: 'pdf-text' });
      assert.equal(st.status, 'ready');
      assert.equal(st.embeddingDimension, 4);
    } finally {
      ragDb.close();
    }
  } finally {
    svcHybrid.close();
  }
});
