import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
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
const { createLibraryCommands } = require('../electron/backend/libraryCommands.cjs');
const {
  buildPdfAssetNamePlan,
  inspectPdfAssets,
} = require('../electron/backend/pdfAssetGovernance.cjs');
const {
  applyPdfAssetNamePlan,
  listPdfAssetOperationSummaries,
  rollbackPdfAssetOperation,
} = require('../electron/backend/pdfAssetRenameExecutor.cjs');
const {
  createUpdateCommands,
  isSafeExternalHttpUrl,
  normalizeRelease,
} = require('../electron/backend/updateCommands.cjs');
const { createDefaultPdfNamingConfig } = require('../electron/shared/pdfNamingEngine.cjs');

function createAppPaths(prefix = 'paperquay-b3-core-') {
  const dataDir = mkdtempSync(path.join(tmpdir(), prefix));
  return {
    dataDir,
    configPath: path.join(dataDir, '.settings', 'paperquay.config.json'),
    mineruCacheDir: path.join(dataDir, '.mineru-cache'),
    parseEditsDir: path.join(dataDir, 'parse-edits'),
    remotePdfDownloadDir: path.join(dataDir, '.downloads', 'pdfs'),
    libraryPath: path.join(dataDir, 'paperquay-library.json'),
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
    notesDatabasePath: path.join(dataDir, 'paperquay-notes.sqlite'),
    ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite'),
    screenshotDir: path.join(dataDir, '.screenshots'),
  };
}

function cleanupDir(dir: string) {
  rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
}

function makePaper(id: string, overrides: Record<string, any> = {}) {
  return {
    id,
    title: `Paper ${id}`,
    titleZh: null,
    year: '2025',
    publication: 'Journal of Tests',
    doi: null,
    url: null,
    abstractText: null,
    itemType: 'journalArticle',
    tier: null,
    publisher: null,
    institution: null,
    reportNumber: null,
    volume: null,
    issue: null,
    pages: null,
    isbn: null,
    issn: null,
    language: 'en',
    citationKey: null,
    keywords: [],
    importedAt: 1000,
    updatedAt: 1000,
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
    attachments: [],
    ...overrides,
  };
}

function countAssetsTables(db: any) {
  const attachments = Number(db.prepare('SELECT COUNT(*) AS n FROM attachments').get().n);
  const bindings = Number(db.prepare('SELECT COUNT(*) AS n FROM pdf_attachment_bindings').get().n);
  const assets = Number(db.prepare('SELECT COUNT(*) AS n FROM pdf_assets').get().n);
  const locations = Number(db.prepare('SELECT COUNT(*) AS n FROM pdf_asset_locations').get().n);
  return { attachments, bindings, assets, locations };
}

function assertAttachmentBindingConservation(db: any, expectedCount?: number) {
  const counts = countAssetsTables(db);
  assert.equal(
    counts.attachments,
    counts.bindings,
    `COUNT(attachments) (${counts.attachments}) must equal COUNT(pdf_attachment_bindings) (${counts.bindings})`,
  );
  assert.equal(
    counts.assets,
    counts.bindings,
    `orphan pdf_assets detected: assets=${counts.assets} vs bindings=${counts.bindings}`,
  );
  assert.equal(
    counts.locations,
    counts.assets,
    `pdf_asset_locations (${counts.locations}) must stay aligned with pdf_assets (${counts.assets})`,
  );
  if (expectedCount !== undefined) {
    assert.equal(counts.attachments, expectedCount);
  }
  return counts;
}

// ---------------------------------------------------------------------------
// 1. CORE-08: PDF Assets Lifecycle Synchronization & Idempotent Reconciliation
// ---------------------------------------------------------------------------

test('CORE-08: startup reconciliation backfills missing bindings, prunes orphans, and is idempotent', () => {
  const appPaths = createAppPaths('pq-b3-reconcile-');
  const storageDir = path.join(appPaths.dataDir, 'paperquay-data');
  mkdirSync(storageDir, { recursive: true });
  const pdf1 = path.join(storageDir, 'legacy-1.pdf');
  const pdf2 = path.join(storageDir, 'translated-pdfs', 'legacy-1_zh-CN.pdf');
  mkdirSync(path.dirname(pdf2), { recursive: true });
  writeFileSync(pdf1, '%PDF-1.7\nlegacy-1\n');
  writeFileSync(pdf2, '%PDF-1.7\nlegacy-2\n');

  // Seed DB with pre-CORE-08 state: attachments exist, pdf_attachment_bindings is empty + has stale orphan.
  let store = createLibraryStore(appPaths);
  try {
    const db = store.getDatabase();
    store.savePaper(makePaper('p-legacy', {
      attachments: [
        {
          id: 'att-legacy-1',
          paperId: 'p-legacy',
          kind: 'pdf',
          originalPath: pdf1,
          storedPath: pdf1,
          relativePath: 'legacy-1.pdf',
          language: null,
          fileName: 'legacy-1.pdf',
          mimeType: 'application/pdf',
          fileSize: 18,
          contentHash: 'hash-1',
          createdAt: 100,
          missing: false,
        },
        {
          id: 'att-legacy-2',
          paperId: 'p-legacy',
          kind: 'translated-pdf',
          originalPath: pdf2,
          storedPath: pdf2,
          relativePath: 'translated-pdfs/legacy-1_zh-CN.pdf',
          language: 'zh-CN',
          fileName: 'legacy-1_zh-CN.pdf',
          mimeType: 'application/pdf',
          fileSize: 18,
          contentHash: 'hash-2',
          createdAt: 101,
          missing: false,
        },
      ],
    }));

    // Simulate legacy drift: wipe bindings/locations/assets and inject an orphan binding + orphan asset.
    db.exec(`
      DELETE FROM pdf_path_aliases;
      DELETE FROM pdf_attachment_bindings;
      DELETE FROM pdf_asset_locations;
      DELETE FROM pdf_assets;
      INSERT INTO pdf_assets (asset_id, sha256, byte_length, format, created_at, availability)
      VALUES ('orphan-asset', 'dead', 10, 'application/pdf', 1, 'verified');
      INSERT INTO pdf_asset_locations (location_id, asset_id, root_id, relative_path, absolute_path, ownership, replica_role, verified_at)
      VALUES ('orphan-loc', 'orphan-asset', NULL, NULL, '${pdf1.replace(/'/g, "''")}', 'managed', 'primary', 1);
      INSERT INTO pdf_attachment_bindings (attachment_id, paper_id, asset_id, role, language, derived_from_asset_id, display_name, original_filename)
      VALUES ('att-deleted-orphan', 'p-deleted', 'orphan-asset', 'original', NULL, NULL, 'gone.pdf', 'gone.pdf');
    `);
    store.close();

    // Reopen: startup reconciliation MUST repair everything automatically!
    store = createLibraryStore(appPaths);
    const db2 = store.getDatabase();
    assertAttachmentBindingConservation(db2, 2);

    const summary = store.getPdfAssetsAuditSummary();
    assert.equal(summary.attachmentsCount, 2);
    assert.equal(summary.boundAssetsCount, 2);
    assert.equal(summary.unboundAttachmentsCount, 0);

    const origBinding = db2.prepare('SELECT * FROM pdf_attachment_bindings WHERE attachment_id = ?').get('att-legacy-1');
    const transBinding = db2.prepare('SELECT * FROM pdf_attachment_bindings WHERE attachment_id = ?').get('att-legacy-2');
    assert.equal(origBinding.role, 'original');
    assert.equal(transBinding.role, 'translated');
    assert.equal(transBinding.language, 'zh-CN');
    assert.equal(transBinding.derived_from_asset_id, origBinding.asset_id);

    // Re-running reconcilePdfAssets must be completely idempotent (0 writes).
    const secondRun = store.reconcilePdfAssets();
    assert.deepEqual(secondRun, {
      attachmentsCount: 2,
      bindingsCount: 2,
      backfilledCount: 0,
      updatedCount: 0,
      removedBindingsCount: 0,
      removedOrphanAssetsCount: 0,
    });
  } finally {
    store.close();
    cleanupDir(appPaths.dataDir);
  }
});

test('CORE-08: COUNT(attachments) === COUNT(pdf_attachment_bindings) holds across import, translate, relocate, migrate, rename, remove, and delete', async () => {
  const appPaths = createAppPaths('pq-b3-lifecycle-');
  const sourceDir = path.join(appPaths.dataDir, 'incoming');
  const storageDir1 = path.join(appPaths.dataDir, 'lib-v1');
  const storageDir2 = path.join(appPaths.dataDir, 'lib-v2');
  const translatedDir2 = path.join(appPaths.dataDir, 'translated-v2');
  mkdirSync(sourceDir, { recursive: true });
  mkdirSync(storageDir1, { recursive: true });
  mkdirSync(storageDir2, { recursive: true });
  mkdirSync(translatedDir2, { recursive: true });

  const pdfA = path.join(sourceDir, 'alpha.pdf');
  const pdfB = path.join(sourceDir, 'beta.pdf');
  const pdfReloc = path.join(sourceDir, 'relocated.pdf');
  const pdfTrans = path.join(sourceDir, 'alpha-zh.pdf');
  writeFileSync(pdfA, '%PDF-1.7\nalpha\n');
  writeFileSync(pdfB, '%PDF-1.7\nbeta\n');
  writeFileSync(pdfReloc, '%PDF-1.7\nrelocated-body\n');
  writeFileSync(pdfTrans, '%PDF-1.7\nalpha-zh\n');

  const store = createLibraryStore(appPaths);
  try {
    const db = store.getDatabase();
    const commands = createLibraryCommands({ appPaths, store });
    await commands.library_update_settings({ settings: { storageDir: storageDir1 } });

    // 1. Import 2 PDFs
    const imported = await commands.library_import_pdfs({
      request: { paths: [pdfA, pdfB], importMode: 'copy', source: 'local' },
    });
    assert.equal(imported.filter((r: any) => r.status === 'imported').length, 2);
    assertAttachmentBindingConservation(db, 2);

    const paperAId = imported[0].paper.id;
    const paperBId = imported[1].paper.id;
    const attAId = imported[0].paper.attachments[0].id;

    // Preserve ADR-0001 child references & rag_enabled on subsequent attachment updates
    store.saveReferences(paperAId, [{ id: 'ref-a', title: 'Ref A', doi: '10.1000/ref-a' }]);
    store.setPapersRagEnabled([paperAId], false);

    // 2. Attach translated PDF
    const afterTrans = await commands.library_add_attachment({
      request: { paperId: paperAId, sourcePath: pdfTrans, kind: 'translated-pdf', language: 'zh-CN' },
    });
    assertAttachmentBindingConservation(db, 3);
    const transAtt = afterTrans.attachments.find((a: any) => a.kind === 'translated-pdf');
    assert.ok(transAtt);
    assert.equal(store.loadReferences(paperAId).length, 1, 'ADR-0001: paper_references must survive');
    assert.equal(store.getPaper(paperAId).ragEnabled, false, 'ADR-0001: rag_enabled must survive');

    // 3. Relocate attachment
    await assert.rejects(commands.library_relocate_attachment({
      request: { attachmentId: attAId, newPath: pdfReloc },
    }), /CONTENT_CHANGED_REQUIRES_REPLACE/);
    writeFileSync(pdfReloc, '%PDF-1.7\nalpha\n');
    const relocated = await commands.library_relocate_attachment({
      request: { attachmentId: attAId, newPath: pdfReloc },
    });
    assertAttachmentBindingConservation(db, 3);
    const relocBinding = db.prepare('SELECT * FROM pdf_attachment_bindings WHERE attachment_id = ?').get(attAId);
    const relocLoc = db.prepare('SELECT * FROM pdf_asset_locations WHERE asset_id = ?').get(relocBinding.asset_id);
    const relocAsset = db.prepare('SELECT * FROM pdf_assets WHERE asset_id = ?').get(relocBinding.asset_id);
    assert.equal(relocLoc.absolute_path, path.resolve(pdfReloc));
    assert.equal(relocLoc.ownership, 'external');
    assert.equal(relocAsset.sha256, relocated.contentHash);
    assert.equal(relocBinding.display_name, 'relocated.pdf');

    // 4. Storage + translated directory migration
    await commands.library_update_settings({
      settings: { storageDir: storageDir2, translatedPdfDir: translatedDir2 },
    });
    assertAttachmentBindingConservation(db, 3);
    const migratedTrans = store.getPaper(paperAId).attachments.find((a: any) => a.id === transAtt.id);
    const transBinding = db.prepare('SELECT * FROM pdf_attachment_bindings WHERE attachment_id = ?').get(transAtt.id);
    const transLoc = db.prepare('SELECT * FROM pdf_asset_locations WHERE asset_id = ?').get(transBinding.asset_id);
    assert.equal(transLoc.absolute_path, path.resolve(migratedTrans.storedPath));
    assert.equal(transLoc.ownership, 'managed');

    // 5. Rename migrated paper B attachment (creates pdf_path_aliases), then delete paper B
    const plan = await commands.library_plan_pdf_asset_names({ request: { paperIds: [paperBId] } });
    if (plan.renameCount > 0) {
      await commands.library_apply_pdf_asset_names({
        request: { planHash: plan.planHash, attachmentIds: [imported[1].paper.attachments[0].id] },
      });
    }
    assertAttachmentBindingConservation(db, 3);

    // 6. Remove translated attachment
    await commands.library_remove_attachment({ request: { attachmentId: transAtt.id, deleteFile: true } });
    assertAttachmentBindingConservation(db, 2);

    // 7. Delete paper B (which may have pdf_path_aliases referencing its asset/location!)
    await commands.library_delete_paper({ request: { paperId: paperBId, deleteFiles: true } });
    assertAttachmentBindingConservation(db, 1);

    // 8. Delete via deletePapersWithPreview (MCP atomic delete path) also conserves bindings
    store.deletePapersWithPreview({
      paperIds: [paperAId],
      describe: () => ({ previewVersion: 'v1' }),
      expectedPreviewVersion: 'v1',
      requirePreview: true,
    });
    assertAttachmentBindingConservation(db, 0);
  } finally {
    store.close();
    cleanupDir(appPaths.dataDir);
  }
});

test('CORE-08: updateTranslatedPdfLanguages advances updated_at monotonically via MAX(updated_at + 1, ?)', async () => {
  const appPaths = createAppPaths('pq-b3-monotonic-');
  const store = createLibraryStore(appPaths);
  try {
    const futureTs = Date.now() + 60_000;
    const pdfPath = path.join(appPaths.dataDir, 'tr.pdf');
    writeFileSync(pdfPath, '%PDF-1.7\ntr\n');
    store.savePaper(makePaper('p-mono', {
      updatedAt: futureTs,
      attachments: [{
        id: 'att-mono',
        paperId: 'p-mono',
        kind: 'translated-pdf',
        originalPath: pdfPath,
        storedPath: pdfPath,
        relativePath: null,
        language: null,
        fileName: 'tr.pdf',
        mimeType: 'application/pdf',
        fileSize: 12,
        contentHash: 'h1',
        createdAt: 1,
        missing: false,
      }],
    }));

    const first = store.updateTranslatedPdfLanguages([{
      paperId: 'p-mono',
      attachmentId: 'att-mono',
      expectedLanguage: null,
      language: 'zh-CN',
    }]);
    const t1 = first.papers[0].updatedAt;
    assert.ok(t1 > futureTs, `expected updated_at (${t1}) > futureTs (${futureTs})`);

    const second = store.updateTranslatedPdfLanguages([{
      paperId: 'p-mono',
      attachmentId: 'att-mono',
      expectedLanguage: 'zh-CN',
      language: 'ja',
    }]);
    const t2 = second.papers[0].updatedAt;
    assert.ok(t2 > t1, `expected updated_at (${t2}) > previous (${t1}) even within same ms`);
    const binding = store.getDatabase().prepare('SELECT language FROM pdf_attachment_bindings WHERE attachment_id = ?').get('att-mono');
    assert.equal(binding.language, 'ja');
  } finally {
    store.close();
    cleanupDir(appPaths.dataDir);
  }
});

// ---------------------------------------------------------------------------
// 2. CORE-08: Rename/Rollback Mutex, Swap-Cycle Staging Persistence & Compensation, Symlink Check, Empty storageDir Delete
// ---------------------------------------------------------------------------

test('CORE-08: pdfAssetRenameExecutor enforces single-flight mutex across concurrent rename and rollback', async () => {
  const appPaths = createAppPaths('pq-b3-mutex-');
  const storageDir = path.join(appPaths.dataDir, 'papers');
  mkdirSync(storageDir, { recursive: true });
  const filePath = path.join(storageDir, 'raw.pdf');
  writeFileSync(filePath, '%PDF-1.7\nmutex\n');

  const store = createLibraryStore(appPaths);
  try {
    const config = { ...createDefaultPdfNamingConfig(), preset: 'custom', originalTemplate: '{title}', regexRules: [] };
    store.saveSettings({ ...store.loadSettings(), storageDir, pdfNamingConfig: config, fileNamingRule: '{title}' });
    store.savePaper(makePaper('p-mutex', {
      title: 'Normalized',
      year: null,
      attachments: [{
        id: 'att-mutex',
        paperId: 'p-mutex',
        kind: 'pdf',
        originalPath: filePath,
        storedPath: filePath,
        relativePath: 'raw.pdf',
        language: null,
        fileName: 'raw.pdf',
        mimeType: 'application/pdf',
        fileSize: 15,
        contentHash: createHash('sha256').update('%PDF-1.7\nmutex\n').digest('hex'),
        createdAt: 1,
        missing: false,
      }],
    }));

    const plan = buildPdfAssetNamePlan(store.load(), { appPaths });
    let releaseFirst!: () => void;
    let enteredFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => { enteredFirst = resolve; });
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });

    const firstPromise = applyPdfAssetNamePlan({
      store,
      appPaths,
      planHash: plan.planHash,
      attachmentIds: ['att-mutex'],
      renameFn: async (from: string, to: string) => {
        enteredFirst();
        await firstGate;
        await fsRename(from, to);
      },
    });

    await firstEntered;

    // Concurrent apply must fail fast with RENAME_BUSY
    await assert.rejects(
      () => applyPdfAssetNamePlan({
        store,
        appPaths,
        planHash: plan.planHash,
        attachmentIds: ['att-mutex'],
      }),
      (err: any) => err?.code === 'RENAME_BUSY' && /RENAME_BUSY/.test(err?.message ?? ''),
    );

    // Concurrent rollback must ALSO fail fast with RENAME_BUSY
    await assert.rejects(
      () => rollbackPdfAssetOperation({
        store,
        appPaths,
        operationId: 'op_dummy',
      }),
      (err: any) => err?.code === 'RENAME_BUSY',
    );

    releaseFirst();
    const applied = await firstPromise;
    assert.equal(applied.status, 'completed');

    // Lock is released: rollback now succeeds, and concurrent second rollback is blocked
    let releaseRb!: () => void;
    let enteredRb!: () => void;
    const rbEntered = new Promise<void>((resolve) => { enteredRb = resolve; });
    const rbGate = new Promise<void>((resolve) => { releaseRb = resolve; });

    const rbPromise = rollbackPdfAssetOperation({
      store,
      appPaths,
      operationId: applied.operationId,
      renameFn: async (from: string, to: string) => {
        enteredRb();
        await rbGate;
        await fsRename(from, to);
      },
    });

    await rbEntered;
    await assert.rejects(
      () => rollbackPdfAssetOperation({ store, appPaths, operationId: applied.operationId }),
      (err: any) => err?.code === 'RENAME_BUSY',
    );

    releaseRb();
    const rbResult = await rbPromise;
    assert.equal(rbResult.status, 'rolled-back');
  } finally {
    store.close();
    cleanupDir(appPaths.dataDir);
  }
});

test('CORE-08: A <-> B swap-cycle rollback persists staging temp paths and compensates full connected component on single-point failure', async () => {
  const appPaths = createAppPaths('pq-b3-swap-rb-');
  const storageDir = path.join(appPaths.dataDir, 'papers');
  mkdirSync(storageDir, { recursive: true });
  const pathFirst = path.join(storageDir, 'First.pdf');
  const pathSecond = path.join(storageDir, 'Second.pdf');
  const pathSoloOld = path.join(storageDir, 'old-solo.pdf');
  const pathSoloNew = path.join(storageDir, 'Solo.pdf');
  writeFileSync(pathSecond, 'first-content', 'utf8');
  writeFileSync(pathFirst, 'second-content', 'utf8');
  writeFileSync(pathSoloOld, 'solo-content', 'utf8');

  const store = createLibraryStore(appPaths);
  try {
    const config = { ...createDefaultPdfNamingConfig(), preset: 'custom', originalTemplate: '{title}', regexRules: [] };
    store.saveSettings({ ...store.loadSettings(), storageDir, pdfNamingConfig: config, fileNamingRule: '{title}' });
    store.savePaper(makePaper('p-first', {
      title: 'First',
      year: null,
      attachments: [{
        id: 'att-first', paperId: 'p-first', kind: 'pdf', originalPath: pathSecond, storedPath: pathSecond,
        relativePath: 'Second.pdf', language: null, fileName: 'Second.pdf', mimeType: 'application/pdf',
        fileSize: 13, contentHash: createHash('sha256').update('first-content').digest('hex'), createdAt: 1, missing: false,
      }],
    }));
    store.savePaper(makePaper('p-second', {
      title: 'Second',
      year: null,
      attachments: [{
        id: 'att-second', paperId: 'p-second', kind: 'pdf', originalPath: pathFirst, storedPath: pathFirst,
        relativePath: 'First.pdf', language: null, fileName: 'First.pdf', mimeType: 'application/pdf',
        fileSize: 14, contentHash: createHash('sha256').update('second-content').digest('hex'), createdAt: 2, missing: false,
      }],
    }));
    store.savePaper(makePaper('p-solo', {
      title: 'Solo',
      year: null,
      attachments: [{
        id: 'att-solo', paperId: 'p-solo', kind: 'pdf', originalPath: pathSoloOld, storedPath: pathSoloOld,
        relativePath: 'old-solo.pdf', language: null, fileName: 'old-solo.pdf', mimeType: 'application/pdf',
        fileSize: 12, contentHash: createHash('sha256').update('solo-content').digest('hex'), createdAt: 3, missing: false,
      }],
    }));

    const plan = buildPdfAssetNamePlan(store.load(), { appPaths });
    const applied = await applyPdfAssetNamePlan({
      store,
      appPaths,
      planHash: plan.planHash,
      attachmentIds: ['att-first', 'att-second', 'att-solo'],
    });
    assert.equal(applied.status, 'completed');
    assert.equal(readFileSync(pathFirst, 'utf8'), 'first-content');
    assert.equal(readFileSync(pathSecond, 'utf8'), 'second-content');
    assert.equal(readFileSync(pathSoloNew, 'utf8'), 'solo-content');

    // Now roll back: observe persisted stagedTempPaths during Stage A, then fail B's Stage B landing (tmpB -> First.pdf)
    // AFTER A has already landed at Second.pdf and committed SQLite!
    let sawPersistedRollbackTemp = false;
    let sawPendingSummaryDuringStage = false;
    let failedSecondLanding = false;

    const rb = await rollbackPdfAssetOperation({
      store,
      appPaths,
      operationId: applied.operationId,
      renameFn: async (from: string, to: string) => {
        if (!failedSecondLanding && path.basename(from).includes('-rb') && to === pathFirst) {
          const persisted = store.getPdfAssetOperation(applied.operationId);
          if (persisted?.progress?.stagedTempPaths?.['att-second']?.tempPath === from) {
            sawPersistedRollbackTemp = true;
          }
          const summaries = listPdfAssetOperationSummaries(store);
          if (summaries.some((s: any) => s.operationId === applied.operationId && s.hasPendingTempFiles === true)) {
            sawPendingSummaryDuringStage = true;
          }
          failedSecondLanding = true;
          throw Object.assign(new Error('EBUSY: target locked during swap rollback'), { code: 'EBUSY' });
        }
        await fsRename(from, to);
      },
    });

    assert.equal(sawPersistedRollbackTemp, true, 'rollback staging temp path must be persisted to SQLite ledger');
    assert.equal(sawPendingSummaryDuringStage, true, 'operation summary must report hasPendingTempFiles for rollback temp entries');
    assert.equal(rb.status, 'partial');
    assert.equal(rb.rolledBackCount, 1, 'independent Solo item must still roll back');
    assert.equal(rb.failedCount, 2, 'entire A <-> B connected component must be compensated on single-point failure');

    // Disk & DB for A and B MUST be compensated completely back to pre-rollback state (First.pdf = first-content, Second.pdf = second-content)
    assert.equal(readFileSync(pathFirst, 'utf8'), 'first-content');
    assert.equal(readFileSync(pathSecond, 'utf8'), 'second-content');
    assert.equal(store.getPaper('p-first').attachments[0].storedPath, pathFirst);
    assert.equal(store.getPaper('p-second').attachments[0].storedPath, pathSecond);
    // Solo rolled back cleanly
    assert.equal(existsSync(pathSoloOld), true);
    assert.equal(readFileSync(pathSoloOld, 'utf8'), 'solo-content');
    assert.equal(existsSync(pathSoloNew), false);
    assert.equal(store.getPaper('p-solo').attachments[0].storedPath, pathSoloOld);
    // Zero leftover temp files
    assert.deepEqual(readdirSync(storageDir).filter((n) => n.startsWith('.pq-rename-')), []);
    assert.deepEqual(store.getPdfAssetOperation(applied.operationId).progress.stagedTempPaths, {});

    // Simulate crash mid-rollback: A was staged to a rollback temp file while B was still at Second.pdf.
    const crashTempA = path.join(storageDir, '.pq-rename-crash-rb-a.tmp.pdf');
    await fsRename(pathFirst, crashTempA);
    const interruptedOp = store.getPdfAssetOperation(applied.operationId);
    interruptedOp.status = 'running';
    interruptedOp.progress.items = interruptedOp.progress.items.map((item: any) => (
      item.attachmentId === 'att-first' || item.attachmentId === 'att-second'
        ? { ...item, state: 'renamed', reason: '', error: '' }
        : item
    ));
    interruptedOp.progress.stagedTempPaths = {
      'att-first': {
        tempPath: crashTempA,
        oldPath: pathSecond,
        newPath: pathFirst,
        attachmentId: 'att-first',
        paperId: 'p-first',
        phase: 'rollback',
      },
    };
    store.savePdfAssetOperation(interruptedOp);

    // Crash recovery rollback restores A from temp and cleanly completes the full A <-> B swap rollback!
    const recovered = await rollbackPdfAssetOperation({
      store,
      appPaths,
      operationId: applied.operationId,
    });
    assert.equal(recovered.status, 'rolled-back');
    assert.equal(readFileSync(pathSecond, 'utf8'), 'first-content');
    assert.equal(readFileSync(pathFirst, 'utf8'), 'second-content');
    assert.equal(store.getPaper('p-first').attachments[0].storedPath, pathSecond);
    assert.equal(store.getPaper('p-second').attachments[0].storedPath, pathFirst);
    assert.deepEqual(readdirSync(storageDir).filter((n) => n.startsWith('.pq-rename-')), []);
    assert.deepEqual(store.getPdfAssetOperation(applied.operationId).progress.stagedTempPaths, {});
  } finally {
    store.close();
    cleanupDir(appPaths.dataDir);
  }
});

test('CORE-08: inspectPdfAssets uses isRealManagedFilePath to block symlink/junction traversal', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pq-b3-symlink-inspect-'));
  const managedDir = path.join(root, 'managed');
  const outsideDir = path.join(root, 'outside');
  mkdirSync(managedDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  const realInside = path.join(managedDir, 'inside.pdf');
  const secretOutside = path.join(outsideDir, 'secret.pdf');
  writeFileSync(realInside, '%PDF-1.7\ninside\n');
  writeFileSync(secretOutside, '%PDF-1.7\noutside\n');

  const escapeLink = path.join(managedDir, 'escape-dir');
  let linked = false;
  try {
    symlinkSync(outsideDir, escapeLink, process.platform === 'win32' ? 'junction' : 'dir');
    linked = true;
  } catch {
    linked = false;
  }

  try {
    const library = {
      settings: { storageDir: managedDir },
      papers: [{
        id: 'p-sym',
        title: 'Symlink Inspect',
        attachments: [
          { id: 'a-inside', kind: 'pdf', storedPath: realInside, contentHash: null },
          ...(linked ? [{ id: 'a-escape', kind: 'pdf', storedPath: path.join(escapeLink, 'secret.pdf'), contentHash: null }] : []),
        ],
      }],
    };
    const report = await inspectPdfAssets(library);
    const insideEntry = report.entries.find((e: any) => e.attachmentId === 'a-inside');
    assert.equal(insideEntry.ownership, true);
    if (linked) {
      const escapeEntry = report.entries.find((e: any) => e.attachmentId === 'a-escape');
      assert.equal(escapeEntry.status, 'verified');
      assert.equal(escapeEntry.ownership, false, 'symlink/junction pointing outside managed root must report ownership: false');
    }
  } finally {
    try { rmSync(escapeLink, { recursive: true, force: true }); } catch {}
    cleanupDir(root);
  }
});

test('CORE-08: library_delete_paper and library_batch_delete_papers pass appPaths when storageDir is empty', async () => {
  const appPaths = createAppPaths('pq-b3-empty-storagedir-');
  const defaultManagedDir = path.join(appPaths.dataDir, 'paperquay-data');
  const defaultTranslatedDir = path.join(defaultManagedDir, 'translated-pdfs');
  mkdirSync(defaultTranslatedDir, { recursive: true });

  const file1 = path.join(defaultManagedDir, 'single-delete.pdf');
  const file2 = path.join(defaultTranslatedDir, 'batch-delete_zh-CN.pdf');
  writeFileSync(file1, '%PDF-1.7\n1\n');
  writeFileSync(file2, '%PDF-1.7\n2\n');

  const store = createLibraryStore(appPaths);
  try {
    // Empty storageDir: managed roots MUST fall back to appPaths.dataDir/paperquay-data!
    store.saveSettings({ ...store.loadSettings(), storageDir: '', translatedPdfDir: '' });
    store.savePaper(makePaper('p-del-1', {
      attachments: [{
        id: 'att-del-1', paperId: 'p-del-1', kind: 'pdf', originalPath: file1, storedPath: file1,
        relativePath: 'single-delete.pdf', language: null, fileName: 'single-delete.pdf',
        mimeType: 'application/pdf', fileSize: 11, contentHash: 'h1', createdAt: 1, missing: false,
      }],
    }));
    store.savePaper(makePaper('p-del-2', {
      attachments: [{
        id: 'att-del-2', paperId: 'p-del-2', kind: 'translated-pdf', originalPath: file2, storedPath: file2,
        relativePath: 'translated-pdfs/batch-delete_zh-CN.pdf', language: 'zh-CN', fileName: 'batch-delete_zh-CN.pdf',
        mimeType: 'application/pdf', fileSize: 11, contentHash: 'h2', createdAt: 2, missing: false,
      }],
    }));

    const commands = createLibraryCommands({ appPaths, store });
    assertAttachmentBindingConservation(store.getDatabase(), 2);
    await commands.library_delete_paper({ request: { paperId: 'p-del-1', deleteFiles: true } });
    assert.equal(existsSync(file1), false, 'library_delete_paper must delete managed file under empty storageDir');
    assertAttachmentBindingConservation(store.getDatabase(), 1);

    const batchRes = await commands.library_batch_delete_papers({ request: { paperIds: ['p-del-2'], deleteFiles: true } });
    assert.equal(batchRes.deleted, 1);
    assert.equal(existsSync(file2), false, 'library_batch_delete_papers must delete managed file under empty storageDir');
    assertAttachmentBindingConservation(store.getDatabase(), 0);
  } finally {
    store.close();
    cleanupDir(appPaths.dataDir);
  }
});

// ---------------------------------------------------------------------------
// 3. CORE-09: Auto-Updater Shutdown Ordering, Single-Flight Locks, Re-Check Preservation & URL Guard
// ---------------------------------------------------------------------------

class DeferredUpdater extends EventEmitter {
  channel = '';
  autoDownload = true;
  autoInstallOnAppQuit = true;
  allowPrerelease = true;
  allowDowngrade = true;
  logger: any = null;
  checkCalls = 0;
  downloadCalls = 0;
  quitAndInstallCalls: Array<[boolean, boolean]> = [];
  onCheck: (u: DeferredUpdater) => Promise<any>;
  onDownload: (u: DeferredUpdater) => Promise<any>;
  onQuitAndInstall: (isSilent: boolean, isForceRunAfter: boolean) => void;

  constructor(opts: {
    onCheck?: (u: DeferredUpdater) => Promise<any>;
    onDownload?: (u: DeferredUpdater) => Promise<any>;
    onQuitAndInstall?: (isSilent: boolean, isForceRunAfter: boolean) => void;
  } = {}) {
    super();
    this.onCheck = opts.onCheck ?? (async () => ({ isUpdateAvailable: true }));
    this.onDownload = opts.onDownload ?? (async (u) => {
      u.emit('update-downloaded', { version: '0.6.27' });
    });
    this.onQuitAndInstall = opts.onQuitAndInstall ?? (() => {});
  }

  async checkForUpdates() {
    this.checkCalls += 1;
    return this.onCheck(this);
  }

  async downloadUpdate() {
    this.downloadCalls += 1;
    return this.onDownload(this);
  }

  quitAndInstall(isSilent: boolean, isForceRunAfter: boolean) {
    this.quitAndInstallCalls.push([isSilent, isForceRunAfter]);
    this.onQuitAndInstall(isSilent, isForceRunAfter);
  }
}

test('CORE-09: app_update_install awaits shutdownBackend({ timeoutMs: 5000 }) BEFORE quitAndInstall', async () => {
  const trace: string[] = [];
  let shutdownArgs: any = null;
  const updater = new DeferredUpdater({
    onQuitAndInstall: () => {
      trace.push('quitAndInstall');
    },
  });

  const commands = createUpdateCommands({
    app: { isPackaged: true, getVersion: () => '0.6.26' },
    platform: 'win32',
    autoUpdater: updater,
    shell: { openExternal: async () => {} },
    fetchLatestRelease: async () => ({
      version: '0.6.27',
      tagName: 'app-v0.6.27',
      name: 'PaperQuay v0.6.27',
      url: 'https://github.com/Dongyurocket/PaperQuay/releases/tag/app-v0.6.27',
      publishedAt: '2026-12-26T00:00:00Z',
      notes: 'notes',
      assets: [],
    }),
    shutdownBackend: async (opts: any) => {
      shutdownArgs = opts;
      trace.push('shutdown:start');
      await new Promise((resolve) => setTimeout(resolve, 25));
      trace.push('shutdown:end');
      return { drained: true, ragStoreClosed: true };
    },
  });

  await commands.app_update_check();
  await commands.app_update_download();

  // Concurrent install calls must also be single-flight!
  const [res1, res2] = await Promise.all([
    commands.app_update_install(),
    commands.app_update_install(),
  ]);

  assert.equal(res1.installing, true);
  assert.equal(res2.installing, true);
  assert.deepEqual(shutdownArgs, { timeoutMs: 5000 });
  assert.deepEqual(trace, ['shutdown:start', 'shutdown:end', 'quitAndInstall']);
  assert.deepEqual(updater.quitAndInstallCalls, [[false, true]]);
});

test('CORE-09: single-flight locks on check/download and preserve downloaded state on same-version re-check', async () => {
  let fetchCount = 0;
  let releaseVersion = '0.6.27';
  const updater = new DeferredUpdater({
    onCheck: async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      return { isUpdateAvailable: true };
    },
    onDownload: async (u) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      u.emit('download-progress', { percent: 50, transferred: 500, total: 1000, bytesPerSecond: 100 });
      u.emit('update-downloaded', { version: releaseVersion });
    },
  });

  const commands = createUpdateCommands({
    app: { isPackaged: true, getVersion: () => '0.6.26' },
    platform: 'win32',
    autoUpdater: updater,
    shell: { openExternal: async () => {} },
    fetchLatestRelease: async () => {
      fetchCount += 1;
      await new Promise((resolve) => setTimeout(resolve, 15));
      return {
        version: releaseVersion,
        tagName: `app-v${releaseVersion}`,
        name: `PaperQuay v${releaseVersion}`,
        url: `https://github.com/Dongyurocket/PaperQuay/releases/tag/app-v${releaseVersion}`,
        publishedAt: '2026-12-26T00:00:00Z',
        notes: '',
        assets: [],
      };
    },
  });

  // Concurrent check -> single-flight
  const [c1, c2] = await Promise.all([commands.app_update_check(), commands.app_update_check()]);
  assert.equal(fetchCount, 1);
  assert.equal(updater.checkCalls, 1);
  assert.equal(c1.canDownload, true);
  assert.equal(c2.canDownload, true);

  // Concurrent download -> single-flight
  const [d1, d2] = await Promise.all([commands.app_update_download(), commands.app_update_download()]);
  assert.equal(updater.downloadCalls, 1);
  assert.equal(d1.downloaded, true);
  assert.equal(d2.downloaded, true);
  assert.equal(d1.canInstall, true);

  // Same-version re-check MUST preserve downloaded status & progress!
  const rechecked = await commands.app_update_check();
  assert.equal(rechecked.downloaded, true, 'same-version re-check must preserve downloaded=true');
  assert.equal(rechecked.canInstall, true, 'same-version re-check must preserve canInstall=true');
  assert.equal(rechecked.canDownload, false);
  assert.equal(rechecked.downloadProgress?.percent, 100);

  // Re-downloading an already-downloaded version must be a no-op
  const redownload = await commands.app_update_download();
  assert.equal(updater.downloadCalls, 1);
  assert.equal(redownload.downloaded, true);

  // Newer version re-check resets downloaded state cleanly
  releaseVersion = '0.6.28';
  const newer = await commands.app_update_check();
  assert.equal(newer.latestVersion, '0.6.28');
  assert.equal(newer.downloaded, false);
  assert.equal(newer.canInstall, false);
  assert.equal(newer.canDownload, true);
});

test('CORE-09: updater strictly validates external release & download URLs against ^https?://', async () => {
  assert.equal(isSafeExternalHttpUrl('https://github.com/Dongyurocket/PaperQuay/releases'), true);
  assert.equal(isSafeExternalHttpUrl('http://example.org/file.exe'), true);
  for (const bad of [
    'file:///C:/Windows/System32/cmd.exe',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'smb://evil.local/share/payload.exe',
    'ms-msdt:/id',
    'ftp://example.org/app.exe',
    '',
  ]) {
    assert.equal(isSafeExternalHttpUrl(bad), false, `must reject unsafe URL: ${bad}`);
  }

  const normalized = normalizeRelease({
    tag_name: 'app-v0.6.27',
    name: 'v0.6.27',
    html_url: 'javascript:alert(1)',
    published_at: '2026-12-26T00:00:00Z',
    body: 'notes',
    assets: [
      { name: 'evil.exe', browser_download_url: 'file:///C:/evil.exe', size: 100 },
      { name: 'good.exe', browser_download_url: 'https://github.com/Dongyurocket/PaperQuay/releases/download/app-v0.6.27/good.exe', size: 200 },
    ],
  });
  assert.equal(normalized.url, '');
  assert.equal(normalized.assets.length, 1);
  assert.equal(normalized.assets[0].name, 'good.exe');

  const opened: string[] = [];
  const commands = createUpdateCommands({
    app: { isPackaged: true, getVersion: () => '0.6.26' },
    platform: 'win32',
    autoUpdater: new DeferredUpdater(),
    shell: { openExternal: async (url: string) => { opened.push(url); } },
    fetchLatestRelease: async () => ({
      version: '0.6.27',
      tagName: 'app-v0.6.27',
      name: 'PaperQuay v0.6.27',
      url: 'file:///C:/Windows/System32/calc.exe',
      publishedAt: '2026-12-26T00:00:00Z',
      notes: '',
      assets: [
        { name: 'bad.exe', url: 'javascript:evil()', size: 1 },
        { name: 'ok.exe', url: 'https://github.com/Dongyurocket/PaperQuay/releases/download/app-v0.6.27/ok.exe', size: 2 },
      ],
    }),
  });

  const status = await commands.app_update_check();
  assert.match(status.releaseUrl, /^https:\/\//);
  assert.equal(status.assets.length, 1);
  assert.equal(status.assets[0].name, 'ok.exe');

  await assert.rejects(
    () => commands.app_update_open_release_page({ url: 'file:///C:/Windows/System32/calc.exe' }),
    /unsafe external update URL/i,
  );
  assert.deepEqual(opened, []);

  await commands.app_update_open_release_page();
  assert.deepEqual(opened, ['https://github.com/Dongyurocket/PaperQuay/releases']);
});

// ---------------------------------------------------------------------------
// 4. LIB-04 (DB): author.rorId persistence & round-trip without loss
// ---------------------------------------------------------------------------

test('LIB-04 DB: libraryDatabaseStore persists and returns author.rorId across updates, queries, and snapshots', async () => {
  const appPaths = createAppPaths('pq-b3-rorid-');
  const snapshotPath = path.join(appPaths.dataDir, 'snap.sqlite');
  const store = createLibraryStore(appPaths);
  try {
    const commands = createLibraryCommands({ appPaths, store });
    store.savePaper(makePaper('p-ror', {
      title: 'Rotor Aerodynamics',
      authors: [
        {
          id: 'auth-1',
          name: 'Ada Lovelace',
          givenName: 'Ada',
          familyName: 'Lovelace',
          affiliation: 'MIT',
          orcid: '0000-0002-1825-0097',
          rorId: '042nb2s44',
          sortOrder: 0,
        },
      ],
    }));

    assert.equal(store.getPaper('p-ror').authors[0].rorId, 'https://ror.org/042nb2s44');
    assert.equal(store.getPaperSummary('p-ror').authors[0].rorId, 'https://ror.org/042nb2s44');
    assert.equal(store.queryPapers({ limit: 10 }).papers[0].authors[0].rorId, 'https://ror.org/042nb2s44');
    assert.equal(store.load().papers[0].authors[0].rorId, 'https://ror.org/042nb2s44');

    // Unrelated update via library_update_paper must preserve rorId
    const afterTitleEdit = await commands.library_update_paper({
      request: { paperId: 'p-ror', title: 'Updated Rotor Aerodynamics' },
    });
    assert.equal(afterTitleEdit.authors[0].rorId, 'https://ror.org/042nb2s44');

    // Explicit authorDetails update carrying rorId persists new/updated rorId faithfully
    const afterAuthorEdit = await commands.library_update_paper({
      request: {
        paperId: 'p-ror',
        expectedUpdatedAt: afterTitleEdit.updatedAt,
        authorDetails: [
          {
            id: 'auth-1',
            name: 'Ada Lovelace',
            affiliation: 'MIT',
            orcid: '0000-0002-1825-0097',
            rorId: 'https://ror.org/042nb2s44',
          },
          {
            name: 'Grace Hopper',
            affiliation: 'Yale University',
            rorId: 'ror:03v76x132',
          },
        ],
      },
    });
    assert.equal(afterAuthorEdit.authors.length, 2);
    assert.equal(afterAuthorEdit.authors[0].rorId, 'https://ror.org/042nb2s44');
    assert.equal(afterAuthorEdit.authors[1].rorId, 'https://ror.org/03v76x132');

    // Snapshot round-trip preserves rorId
    store.snapshotTo(snapshotPath);
    const snap = store.loadFromSnapshot(snapshotPath);
    assert.deepEqual(
      snap.papers.find((p: any) => p.id === 'p-ror').authors.map((a: any) => a.rorId),
      ['https://ror.org/042nb2s44', 'https://ror.org/03v76x132'],
    );
  } finally {
    store.close();
    cleanupDir(appPaths.dataDir);
  }
});

// ---------------------------------------------------------------------------
// 5. LIB-07 & LIB-08: Tier Sort, citation_key/user_note Search, NULL/Empty Last, Subset Reorder, Safe Move Import
// ---------------------------------------------------------------------------

test('LIB-07 & LIB-08 SQL: sortBy tier, citation_key/user_note search, and NULL/empty last on ascending sorts', () => {
  const appPaths = createAppPaths('pq-b3-query-');
  const store = createLibraryStore(appPaths);
  try {
    store.savePaper(makePaper('p-t3', { title: 'Bravo', year: '2022', tier: 'T3', citationKey: 'smith2022rotor', userNote: 'baseline wake model', authors: [{ id: 'a1', name: 'Bob', sortOrder: 0 }] }));
    store.savePaper(makePaper('p-t1', { title: 'Alpha', year: '2020', tier: 'T1', citationKey: 'leishman2020hover', userNote: 'key acoustic formula', authors: [{ id: 'a2', name: 'Alice', sortOrder: 0 }] }));
    store.savePaper(makePaper('p-null', { title: '', year: null, tier: null, citationKey: null, userNote: null, authors: [] }));
    store.savePaper(makePaper('p-empty', { title: '   ', year: '', tier: '', citationKey: 'empty_case', userNote: '100% check', authors: [] }));
    store.savePaper(makePaper('p-arch', { title: 'Charlie', year: '2024', tier: 'archive', authors: [{ id: 'a3', name: 'Carol', sortOrder: 0 }] }));
    store.savePaper(makePaper('p-t2', { title: 'Delta', year: '2021', tier: 'T2', authors: [{ id: 'a4', name: 'Dave', sortOrder: 0 }] }));
    store.savePaper(makePaper('p-ref', { title: 'Echo', year: '2023', tier: 'ref', authors: [{ id: 'a5', name: 'Eve', sortOrder: 0 }] }));

    // Tier sort ASC: T1 -> T2 -> T3 -> ref -> archive -> NULL/empty last
    assert.deepEqual(
      store.queryPapers({ sortBy: 'tier', sortDirection: 'asc', limit: 50 }).papers.map((p: any) => p.id),
      ['p-t1', 'p-t2', 'p-t3', 'p-ref', 'p-arch', 'p-empty', 'p-null'],
    );
    // Tier sort DESC: archive -> ref -> T3 -> T2 -> T1 -> NULL/empty last
    assert.deepEqual(
      store.queryPapers({ sortBy: 'tier', sortDirection: 'desc', limit: 50 }).papers.map((p: any) => p.id),
      ['p-arch', 'p-ref', 'p-t3', 'p-t2', 'p-t1', 'p-empty', 'p-null'],
    );

    // Ascending sorts push NULL/empty/whitespace values LAST
    assert.deepEqual(
      store.queryPapers({ sortBy: 'year', sortDirection: 'asc', limit: 50 }).papers.map((p: any) => p.id),
      ['p-t1', 'p-t2', 'p-t3', 'p-ref', 'p-arch', 'p-empty', 'p-null'],
    );
    assert.deepEqual(
      store.queryPapers({ sortBy: 'title', sortDirection: 'asc', limit: 50 }).papers.map((p: any) => p.id),
      ['p-t1', 'p-t3', 'p-arch', 'p-t2', 'p-ref', 'p-empty', 'p-null'],
    );
    assert.deepEqual(
      store.queryPapers({ sortBy: 'author', sortDirection: 'asc', limit: 50 }).papers.map((p: any) => p.id),
      ['p-t1', 'p-t3', 'p-arch', 'p-t2', 'p-ref', 'p-empty', 'p-null'],
    );

    // Keyword search matches citation_key and user_note (with LIKE escape)
    assert.deepEqual(
      store.queryPapers({ search: 'leishman2020hover', limit: 50 }).papers.map((p: any) => p.id),
      ['p-t1'],
    );
    assert.deepEqual(
      store.queryPapers({ search: 'baseline wake', limit: 50 }).papers.map((p: any) => p.id),
      ['p-t3'],
    );
    assert.deepEqual(
      store.queryPapers({ search: '100% check', limit: 50 }).papers.map((p: any) => p.id),
      ['p-empty'],
    );
  } finally {
    store.close();
    cleanupDir(appPaths.dataDir);
  }
});

test('LIB-08: manual subset reorder reuses existing sort_order slots without disturbing other categories', async () => {
  const appPaths = createAppPaths('pq-b3-reorder-');
  const store = createLibraryStore(appPaths);
  try {
    const commands = createLibraryCommands({ appPaths, store });
    const catA = await commands.library_create_category({ request: { name: 'Cat A' } });
    const catB = await commands.library_create_category({ request: { name: 'Cat B' } });

    store.savePaper(makePaper('A1', { sortOrder: 0, categoryIds: [catA.id] }));
    store.savePaper(makePaper('B1', { sortOrder: 1, categoryIds: [catB.id] }));
    store.savePaper(makePaper('A2', { sortOrder: 2, categoryIds: [catA.id] }));
    store.savePaper(makePaper('B2', { sortOrder: 3, categoryIds: [catB.id] }));
    store.savePaper(makePaper('B3', { sortOrder: 4, categoryIds: [catB.id] }));
    store.savePaper(makePaper('A3', { sortOrder: 5, categoryIds: [catA.id] }));

    // Reorder ONLY Category A subset: A3, A1, A2 -> must reuse slots [0, 2, 5]!
    await commands.library_reorder_papers({ request: { paperIds: ['A3', 'A1', 'A2'] } });

    assert.equal(store.getPaper('A3').sortOrder, 0);
    assert.equal(store.getPaper('A1').sortOrder, 2);
    assert.equal(store.getPaper('A2').sortOrder, 5);
    // Category B sort orders are completely untouched!
    assert.equal(store.getPaper('B1').sortOrder, 1);
    assert.equal(store.getPaper('B2').sortOrder, 3);
    assert.equal(store.getPaper('B3').sortOrder, 4);

    assert.deepEqual(
      store.queryPapers({ categoryId: catA.id, sortBy: 'manual', limit: 20 }).papers.map((p: any) => p.id),
      ['A3', 'A1', 'A2'],
    );
    assert.deepEqual(
      store.queryPapers({ categoryId: catB.id, sortBy: 'manual', limit: 20 }).papers.map((p: any) => p.id),
      ['B1', 'B2', 'B3'],
    );

    // Duplicate sort_order tie fallback: all tied at 0 still reorders cleanly while preserving outside papers
    store.savePaperSortOrders([
      { paperId: 'A1', sortOrder: 0 },
      { paperId: 'A2', sortOrder: 0 },
      { paperId: 'A3', sortOrder: 0 },
    ]);
    await commands.library_reorder_papers({ request: { paperIds: ['A2', 'A3', 'A1'] } });
    assert.deepEqual(
      store.queryPapers({ categoryId: catA.id, sortBy: 'manual', limit: 20 }).papers.map((p: any) => p.id),
      ['A2', 'A3', 'A1'],
    );
    assert.deepEqual(
      store.queryPapers({ categoryId: catB.id, sortBy: 'manual', limit: 20 }).papers.map((p: any) => p.id),
      ['B1', 'B2', 'B3'],
    );
  } finally {
    store.close();
    cleanupDir(appPaths.dataDir);
  }
});

test('LIB-08: move import mode queues source PDF deletion ONLY after DB persistence succeeds', async () => {
  const appPaths = createAppPaths('pq-b3-move-import-');
  const sourceDir = path.join(appPaths.dataDir, 'drop');
  const storageDir = path.join(appPaths.dataDir, 'storage');
  mkdirSync(sourceDir, { recursive: true });
  mkdirSync(storageDir, { recursive: true });

  const badMetaPdf = path.join(sourceDir, 'bad-meta.pdf');
  const dbFailPdf = path.join(sourceDir, 'db-fail.pdf');
  const okPdf = path.join(sourceDir, 'ok.pdf');
  writeFileSync(badMetaPdf, '%PDF-1.7\nbad-meta\n');
  writeFileSync(dbFailPdf, '%PDF-1.7\ndb-fail\n');
  writeFileSync(okPdf, '%PDF-1.7\nok\n');

  const store = createLibraryStore(appPaths);
  try {
    store.saveSettings({ ...store.loadSettings(), storageDir });
    const commands = createLibraryCommands({ appPaths, store });

    // Case 1: buildImportedPaperRecord fails AFTER copyFile (invalid tier) -> source preserved, copy cleaned up!
    const badRes = await commands.library_import_pdfs({
      request: {
        paths: [badMetaPdf],
        importMode: 'move',
        source: 'local',
        metadata: { [badMetaPdf]: { title: 'Bad Tier', tier: 'INVALID_TIER' } },
      },
    });
    assert.equal(badRes[0].status, 'failed');
    assert.equal(existsSync(badMetaPdf), true, 'source PDF must NOT be deleted when record creation fails');
    assert.deepEqual(readdirSync(storageDir), [], 'copied destination must be cleaned up on failure');

    // Case 2: DB persistence fails (SQLITE_BUSY) -> source preserved, copy cleaned up!
    const origSaveImported = store.saveImportedPaper.bind(store);
    store.saveImportedPaper = () => {
      throw Object.assign(new Error('SQLITE_BUSY: database is locked'), { code: 'SQLITE_BUSY' });
    };
    const dbFailRes = await commands.library_import_pdfs({
      request: { paths: [dbFailPdf], importMode: 'move', source: 'local' },
    });
    store.saveImportedPaper = origSaveImported;

    assert.equal(dbFailRes[0].status, 'failed');
    assert.match(dbFailRes[0].message, /SQLITE_BUSY/);
    assert.equal(existsSync(dbFailPdf), true, 'source PDF must NOT be deleted when DB persistence fails');
    assert.deepEqual(readdirSync(storageDir), [], 'copied destination must be cleaned up when DB save fails');

    // Case 3: DB persistence succeeds -> source PDF IS deleted and asset binding exists!
    const okRes = await commands.library_import_pdfs({
      request: { paths: [okPdf], importMode: 'move', source: 'local' },
    });
    assert.equal(okRes[0].status, 'imported');
    assert.equal(existsSync(okPdf), false, 'source PDF should be moved after DB persistence succeeds');
    assert.equal(existsSync(okRes[0].paper.attachments[0].storedPath), true);
    assertAttachmentBindingConservation(store.getDatabase(), 1);
  } finally {
    store.close();
    cleanupDir(appPaths.dataDir);
  }
});
