import test, { after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PDFDocument, StandardFonts } from 'pdf-lib';

const require = createRequire(import.meta.url);
const ragChunker = require('../src/shared/ragChunker.cjs');
const {
  indexPapersBatch,
  inspectIndexingRuntime,
  LEXICAL_ONLY_MODEL_KEY,
} = require('../electron/backend/rag/indexPipeline.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { createRagStore } = require('../electron/backend/ragStore.cjs');
const { encryptSecretValue } = require('../electron/backend/secretStorage.cjs');
const { readExternalWriteMarker } = require('../electron/backend/externalWriteMarker.cjs');
const {
  acquireJobLease,
  ensureCrossProcessLeaseSchema,
} = require('../electron/shared/crossProcessLease.cjs');
const { buildMineruCachePaths } = require('../src/shared/mineruCachePaths.cjs');
const { APP_SETTINGS_VERSION } = require('../src/shared/appSettingsContract.cjs');
const {
  buildMineruRagChunks: desktopBuildMineruRagChunks,
  buildPdfRagChunks: desktopBuildPdfRagChunks,
  prepareReaderRagDocument: desktopPrepareReaderRagDocument,
  MINERU_RAG_EXTRACTOR_VERSION: DESKTOP_EXTRACTOR_VERSION,
} = await import('../src/features/reader/readerRag.ts');

const TEST_ROOT = path.resolve(process.cwd(), '.tmp-work', 'w1-c-test', 'pipeline');

after(() => {
  rmSync(TEST_ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function createIsolatedAppPaths(t: TestContext, prefix: string) {
  mkdirSync(TEST_ROOT, { recursive: true });
  const root = path.join(TEST_ROOT, `${prefix}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
  const dataDir = path.join(root, 'PaperQuay');
  const storageDir = path.join(dataDir, 'paperquay-data');
  const mineruCacheDir = path.join(dataDir, '.mineru-cache');
  mkdirSync(storageDir, { recursive: true });
  mkdirSync(mineruCacheDir, { recursive: true });

  t.after(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const appPaths = {
    dataDir,
    configPath: path.join(dataDir, '.settings', 'paperquay.config.json'),
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
    notesDatabasePath: path.join(dataDir, 'paperquay-notes.sqlite'),
    ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite'),
  };

  const store = createLibraryStore(appPaths);
  try {
    const lib = store.load();
    lib.settings.storageDir = storageDir;
    store.save(lib);
  } finally {
    store.close();
  }

  return { root, dataDir, storageDir, mineruCacheDir, appPaths };
}

async function createRealTextPdf(filePath: string, pages: string[]) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const text of pages) {
    const page = doc.addPage([600, 800]);
    page.drawText(text, { x: 50, y: 720, size: 12, font });
  }
  const bytes = await doc.save();
  writeFileSync(filePath, bytes);
}

function addPaperWithPdf(
  appPaths: { dataDir: string; libraryDatabasePath: string },
  storageDir: string,
  opts: {
    id: string;
    title: string;
    pdfPath: string;
    ragEnabled?: boolean;
    sourcePaused?: boolean;
    sourceRevision?: number;
    ambiguous?: boolean;
  },
) {
  const store = createLibraryStore(appPaths);
  try {
    const nowMs = Date.now();
    const attId = `att_${opts.id}_1`;
    const storedPath = path.join(storageDir, `${opts.id}.pdf`);
    if (opts.pdfPath !== storedPath) {
      writeFileSync(storedPath, require('node:fs').readFileSync(opts.pdfPath));
    }
    const attachments: any[] = [
      {
        id: attId,
        paperId: opts.id,
        kind: 'pdf',
        ownership: 'managed',
        originalPath: opts.pdfPath,
        originalFileName: path.basename(opts.pdfPath),
        storedPath,
        relativePath: path.relative(storageDir, storedPath),
        fileName: path.basename(storedPath),
        fileSize: require('node:fs').statSync(storedPath).size,
        contentHash: crypto.createHash('sha256').update(require('node:fs').readFileSync(storedPath)).digest('hex'),
        missing: false,
        addedAt: nowMs,
      },
    ];

    store.saveImportedPaper(
      {
        id: opts.id,
        title: opts.title,
        authors: [{ id: 'a1', name: 'Alice Smith', sortOrder: 0 }],
        year: '2025',
        publication: 'Journal of Aeroacoustics',
        itemType: 'journalArticle',
        abstractText: '',
        keywords: [],
        tags: [],
        categoryIds: [],
        attachments,
        primaryAttachmentId: attId,
        sourceRevision: opts.sourceRevision ?? 1,
        sourcePaused: opts.sourcePaused ?? false,
        sourceStatus: 'single',
        isFavorite: false,
        sortOrder: 0,
        importedAt: nowMs,
        updatedAt: nowMs,
      },
      { ragEnabled: opts.ragEnabled !== false },
    );

    const db = store.getDatabase();
    if (opts.ambiguous) {
      db.prepare(`
        INSERT INTO attachments (
          id, paper_id, kind, ownership, original_path,
          stored_path, relative_path, file_name, mime_type, file_size,
          content_hash, missing, created_at
        ) VALUES (?, ?, 'pdf', 'managed', ?, ?, ?, ?, 'application/pdf', ?, ?, 0, ?)
      `).run(
        `att_${opts.id}_2`,
        opts.id,
        opts.pdfPath,
        storedPath,
        path.relative(storageDir, storedPath),
        path.basename(storedPath),
        attachments[0].fileSize,
        attachments[0].contentHash,
        nowMs,
      );
    }
    db.prepare(`
      INSERT INTO paper_pdf_sources (paper_id, primary_attachment_id, source_revision, source_paused, source_status)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(paper_id) DO UPDATE SET
        primary_attachment_id = excluded.primary_attachment_id,
        source_revision = excluded.source_revision,
        source_paused = excluded.source_paused,
        source_status = excluded.source_status
    `).run(
      opts.id,
      opts.ambiguous ? null : attId,
      opts.sourceRevision ?? 1,
      opts.sourcePaused ? 1 : 0,
      opts.ambiguous ? 'ambiguous' : 'single',
    );

    return { paperId: opts.id, attachmentId: attId, storedPath };
  } finally {
    store.close();
  }
}

function writeConfig(
  appPaths: { configPath: string; dataDir: string },
  settings: Record<string, unknown>,
  secretsEncrypted?: string,
) {
  mkdirSync(path.dirname(appPaths.configPath), { recursive: true });
  writeFileSync(
    appPaths.configPath,
    JSON.stringify(
      {
        version: APP_SETTINGS_VERSION,
        revision: 1,
        updatedAt: Date.now(),
        settings,
        ...(secretsEncrypted ? { secretsEncrypted } : {}),
      },
      null,
      2,
    ),
    'utf8',
  );
}

test('ragChunker.cjs: pure CJS core matches desktop readerRag.ts chunkId, sourceSignature, and SHA-256', () => {
  assert.equal(ragChunker.MINERU_RAG_EXTRACTOR_VERSION, DESKTOP_EXTRACTOR_VERSION);

  // Pure-JS SHA-256 matches Node crypto SHA-256 across ASCII, CJK, and emoji.
  for (const sample of ['', 'hello world', '倾转旋翼气动声学分析 🚀', 'a'.repeat(500)]) {
    const expected = crypto.createHash('sha256').update(sample, 'utf8').digest('hex');
    assert.equal(ragChunker.computeSha256Hex(sample), expected);
  }

  const blocks = [
    {
      blockId: 'page-1-block-1',
      pageIndex: 0,
      blockIndex: 0,
      type: 'title',
      content: { title_content: [{ type: 'text', content: '1 Introduction' }], level: 1 },
    },
    {
      blockId: 'page-1-block-2',
      pageIndex: 0,
      blockIndex: 1,
      type: 'paragraph',
      content: { text: 'Tiltrotor hover acoustics depend strongly on blade-vortex interaction geometry and tip Mach number.' },
    },
    {
      blockId: 'page-1-block-3',
      pageIndex: 0,
      blockIndex: 2,
      type: 'equation',
      content: { math_content: 'C_T = \\frac{T}{\\rho A (\\Omega R)^2}' },
    },
    {
      blockId: 'page-1-block-4',
      pageIndex: 0,
      blockIndex: 3,
      type: 'page_number',
      content: { text: '1' },
    },
  ];
  const mineruDocText = '1 Introduction\n\nTiltrotor hover acoustics depend strongly on blade-vortex interaction geometry and tip Mach number.\n\nC_T = \\frac{T}{\\rho A (\\Omega R)^2}';
  const pdfDocText = '# Page 1\nTiltrotor hover acoustics benchmark page one content with sufficient length for indexing.\n\n# Page 2\nSecond page discusses acoustic propagation and hover rotor wake dynamics in detail.';

  const cjsMineru = ragChunker.buildMineruRagChunks(blocks, { paperTitle: 'Tiltrotor Study' });
  const tsMineru = desktopBuildMineruRagChunks(blocks as any, { paperTitle: 'Tiltrotor Study' });
  assert.deepEqual(cjsMineru.map((c: any) => c.chunkId), tsMineru.map((c) => c.chunkId));
  assert.deepEqual(cjsMineru.map((c: any) => c.text), tsMineru.map((c) => c.text));

  const cjsPdf = ragChunker.buildPdfRagChunks(pdfDocText, { paperTitle: 'Tiltrotor Study' });
  const tsPdf = desktopBuildPdfRagChunks(pdfDocText, { paperTitle: 'Tiltrotor Study' });
  assert.deepEqual(cjsPdf.map((c: any) => c.chunkId), tsPdf.map((c) => c.chunkId));
  assert.deepEqual(cjsPdf.map((c: any) => c.text), tsPdf.map((c) => c.text));

  const cjsPrepared = ragChunker.prepareRagDocument({
    documentKey: 'paper_1',
    title: 'Tiltrotor Study',
    ragSourceMode: 'hybrid',
    mineruBlocks: blocks,
    mineruDocumentText: mineruDocText,
    pdfDocumentText: pdfDocText,
  });
  const tsPrepared = desktopPrepareReaderRagDocument({
    item: {
      source: 'native-library',
      itemKey: 'paper_1',
      workspaceId: 'native-library:paper_1',
      title: 'Tiltrotor Study',
    } as any,
    settings: { ragSourceMode: 'hybrid' },
    mineruBlocks: blocks as any,
    mineruDocumentText: mineruDocText,
    pdfDocumentText: pdfDocText,
  });

  assert.equal(cjsPrepared.sources.length, tsPrepared.sources.length);
  for (let i = 0; i < cjsPrepared.sources.length; i += 1) {
    assert.equal(cjsPrepared.sources[i].sourceType, tsPrepared.sources[i].sourceType);
    assert.equal(cjsPrepared.sources[i].sourceSignature, tsPrepared.sources[i].sourceSignature);
    assert.equal(cjsPrepared.sources[i].extractorVersion, tsPrepared.sources[i].extractorVersion);
    assert.deepEqual(
      cjsPrepared.sources[i].chunks.map((c: any) => c.chunkId),
      tsPrepared.sources[i].chunks.map((c) => c.chunkId),
    );
  }
});

test('indexPapersBatch: lexical mode indexes real PDF & MinerU cache with zero network, writes FTS5 + outline + external rag marker', async (t) => {
  const { appPaths, storageDir, mineruCacheDir } = createIsolatedAppPaths(t, 'lexical');

  const pdfA = path.join(storageDir, 'src_a.pdf');
  await createRealTextPdf(pdfA, [
    'Tiltrotor hover aerodynamics and coaxial rotor downwash interaction study.',
    'Acoustic measurements show significant reduction in tonal noise during transition.',
  ]);
  const paperA = addPaperWithPdf(appPaths, storageDir, {
    id: 'paper_pdf_only',
    title: 'Coaxial Rotor Aerodynamics',
    pdfPath: pdfA,
  });

  const pdfB = path.join(storageDir, 'src_b.pdf');
  await createRealTextPdf(pdfB, ['Placeholder PDF text overridden by MinerU cache.']);
  const paperB = addPaperWithPdf(appPaths, storageDir, {
    id: 'paper_mineru',
    title: 'MinerU Structured Paper',
    pdfPath: pdfB,
    sourceRevision: 1,
  });

  // Populate MinerU cache for paperB
  const cachePaths = buildMineruCachePaths(mineruCacheDir, {
    workspaceId: `native-library:${paperB.paperId}`,
    itemKey: paperB.paperId,
    title: 'MinerU Structured Paper',
    sourceRevision: 1,
  });
  mkdirSync(cachePaths.directory, { recursive: true });
  writeFileSync(
    cachePaths.contentJsonPath,
    JSON.stringify([
      [
        { type: 'title', content: { title_content: [{ type: 'text', content: '1 Acoustic Methodology' }], level: 1 } },
        { type: 'paragraph', content: { text: 'Farassat 1A formulation computes thickness and loading noise accurately.' } },
      ],
    ]),
    'utf8',
  );

  const progressEvents: any[] = [];
  const res = await indexPapersBatch({
    appPaths,
    paperIds: [paperA.paperId, paperB.paperId],
    indexMode: 'lexical',
    onProgress: (ev: any) => progressEvents.push(ev),
  });

  assert.equal(res.resolvedIndexMode, 'lexical');
  assert.equal(res.summary.succeeded, 2);
  assert.equal(res.summary.failed, 0);
  assert.ok(progressEvents.some((e) => e.type === 'started'));
  assert.ok(progressEvents.some((e) => e.type === 'result'));

  const resA = res.results.find((r: any) => r.paperId === paperA.paperId);
  const resB = res.results.find((r: any) => r.paperId === paperB.paperId);
  assert.equal(resA.sourceType, 'pdf-text');
  assert.equal(resA.ragIndexStatus, 'lexical-only');
  assert.equal(resB.sourceType, 'mineru-markdown');
  assert.equal(resB.ragIndexStatus, 'lexical-only');

  const ragStore = createRagStore(appPaths, { readOnly: true });
  try {
    const statuses = ragStore.listIndexStatuses();
    const stA = statuses.find((s: any) => s.documentKey === paperA.paperId);
    const stB = statuses.find((s: any) => s.documentKey === paperB.paperId);
    assert.equal(stA.embeddingModelKey, LEXICAL_ONLY_MODEL_KEY);
    assert.equal(stA.embeddingDimension, 0);
    assert.ok(stA.lexicalReadyAt > 0);
    assert.equal(stB.embeddingModelKey, LEXICAL_ONLY_MODEL_KEY);

    const kwHit = ragStore.retrieveKeywordChunks({
      documentKey: paperB.paperId,
      queryText: 'Farassat formulation',
      topK: 5,
    });
    assert.ok(kwHit.some((row: any) => row.documentKey === paperB.paperId));

    const outlineB = ragStore.getDocumentOutlineTree({ documentKey: paperB.paperId });
    assert.ok(outlineB && outlineB.nodes && outlineB.nodes.length > 0);
  } finally {
    ragStore.close();
  }

  const marker = readExternalWriteMarker(appPaths.dataDir);
  assert.equal(marker.status, 'known');
  assert.ok(marker.state.rag.revision >= 1);
});

test('indexPapersBatch: auto mode without embedding fails clearly with lexical hint; enc:v1: returns SECRET_MIGRATION_REQUIRED', async (t) => {
  const { appPaths, storageDir } = createIsolatedAppPaths(t, 'auto-diag');
  const pdf = path.join(storageDir, 'p1.pdf');
  await createRealTextPdf(pdf, ['Rotorcraft hover wake aerodynamics paper content.']);
  const { paperId } = addPaperWithPdf(appPaths, storageDir, { id: 'paper_diag', title: 'Diag Paper', pdfPath: pdf });

  // 1. Unconfigured embedding -> clear EMBEDDING_NOT_CONFIGURED diagnostic (no silent downgrade!)
  await assert.rejects(
    indexPapersBatch({ appPaths, paperIds: [paperId], indexMode: 'auto' }),
    (err: any) => {
      assert.equal(err.code, 'EMBEDDING_NOT_CONFIGURED');
      assert.match(err.message, /lexical/i);
      return true;
    },
  );

  // 2. Legacy enc:v1: encrypted secrets -> SECRET_MIGRATION_REQUIRED
  writeConfig(
    appPaths,
    {
      embeddingBaseUrl: 'https://api.example.com/v1',
      embeddingModel: 'text-embedding-3-small',
    },
    'enc:v1:ZmFrZS1zYWZlLXN0b3JhZ2UtYmxvYg==',
  );

  const inspected = inspectIndexingRuntime(appPaths);
  assert.equal(inspected.runtime.configured, true);
  assert.equal(inspected.runtime.supported, false);
  assert.equal(inspected.runtime.migrationRequired, true);
  // Zero plaintext/secret leakage
  assert.equal(JSON.stringify(inspected.runtime).includes('ZmFrZS'), false);

  await assert.rejects(
    indexPapersBatch({ appPaths, paperIds: [paperId], indexMode: 'auto' }),
    (err: any) => {
      assert.equal(err.code, 'SECRET_MIGRATION_REQUIRED');
      return true;
    },
  );
});

test('indexPapersBatch: auto/hybrid mode with enc:v2: secrets runs Phase 1 + Phase 2 AIMD vectors to ready and upgrades lexical-only', async (t) => {
  const { appPaths, storageDir } = createIsolatedAppPaths(t, 'hybrid-v2');
  const pdf = path.join(storageDir, 'p_vec.pdf');
  await createRealTextPdf(pdf, ['Blade vortex interaction produces impulsive acoustic pressure pulses in descent flight.']);
  const { paperId } = addPaperWithPdf(appPaths, storageDir, { id: 'paper_vec', title: 'BVI Acoustics', pdfPath: pdf });

  // Encrypt real enc:v2: secrets using secretStorage.cjs
  const encrypted = encryptSecretValue(JSON.stringify({ embeddingApiKey: 'sk-test-secret-key-99999999' }), appPaths);
  assert.ok(encrypted.startsWith('enc:v2:'));
  writeConfig(
    appPaths,
    {
      embeddingBaseUrl: 'https://api.example.com/v1',
      embeddingModel: 'text-embedding-3-small',
      embeddingDimensions: 4,
    },
    encrypted,
  );

  // First build lexical-only
  const lexRes = await indexPapersBatch({ appPaths, paperIds: [paperId], indexMode: 'lexical' });
  assert.equal(lexRes.results[0].ragIndexStatus, 'lexical-only');

  // Now run 'auto' -> should upgrade lexical-only to full 'ready' with vectors
  let embedCalls = 0;
  const hybRes = await indexPapersBatch({
    appPaths,
    paperIds: [paperId],
    indexMode: 'auto',
    embedBatchFn: async (texts: string[], cfg: any) => {
      embedCalls += 1;
      assert.equal(cfg.model, 'text-embedding-3-small');
      assert.equal(cfg.apiKey, 'sk-test-secret-key-99999999');
      return texts.map(() => [0.5, 0.5, 0.5, 0.5]);
    },
  });

  assert.equal(hybRes.resolvedIndexMode, 'hybrid');
  assert.equal(hybRes.summary.succeeded, 1);
  assert.ok(embedCalls >= 1);
  assert.equal(hybRes.results[0].ragIndexStatus, 'ready');
  assert.ok(hybRes.results[0].indexedChunkCount > 0);
  // Sanitized runtime must never expose the secret key
  assert.equal(JSON.stringify(hybRes).includes('sk-test-secret'), false);

  // Verify status in rag.sqlite
  const ragStore = createRagStore(appPaths, { readOnly: true });
  try {
    const status = ragStore.getDocumentIndexStatus({ documentKey: paperId, sourceType: 'pdf-text' });
    assert.equal(status.status, 'ready');
    assert.equal(status.embeddingDimension, 4);
    assert.equal(status.indexedChunkCount, status.totalChunkCount);
  } finally {
    ragStore.close();
  }
});

test('indexPapersBatch: HTTP 401/402/403 triggers immediate auth/billing stop-loss without processing remaining papers', async (t) => {
  const { appPaths, storageDir } = createIsolatedAppPaths(t, 'auth-stop');
  const encrypted = encryptSecretValue(JSON.stringify({ embeddingApiKey: 'sk-invalid-key-1234567890' }), appPaths);
  writeConfig(
    appPaths,
    { embeddingBaseUrl: 'https://api.example.com/v1', embeddingModel: 'text-embedding-3-small' },
    encrypted,
  );

  const ids: string[] = [];
  for (let i = 1; i <= 3; i += 1) {
    const p = path.join(storageDir, `auth_${i}.pdf`);
    await createRealTextPdf(p, [`Paper ${i} text content for embedding auth stop-loss test.`]);
    ids.push(addPaperWithPdf(appPaths, storageDir, { id: `paper_auth_${i}`, title: `Auth ${i}`, pdfPath: p }).paperId);
  }

  let calls = 0;
  const res = await indexPapersBatch({
    appPaths,
    paperIds: ids,
    indexMode: 'hybrid',
    embedBatchFn: async () => {
      calls += 1;
      const err: any = new Error('Embedding HTTP 401: Unauthorized Bearer sk-invalid-key-1234567890');
      err.status = 401;
      throw err;
    },
  });

  assert.equal(calls, 1);
  assert.equal(res.stoppedReason, 'AUTH_OR_BILLING_ERROR');
  assert.equal(res.summary.processed, 1);
  assert.equal(res.summary.failed, 1);
  assert.equal(res.results.length, 1);
  assert.equal(res.results[0].errorCode, 'EMBEDDING_AUTH_ERROR');
  assert.equal(JSON.stringify(res).includes('sk-invalid-key'), false);
});

test('indexPapersBatch: enableBeforeIndex, resumePaused vs force isolation, ambiguous skip, and fencingCheck rejection', async (t) => {
  const { appPaths, storageDir } = createIsolatedAppPaths(t, 'guards');

  const pdfDisabled = path.join(storageDir, 'disabled.pdf');
  const pdfPaused = path.join(storageDir, 'paused.pdf');
  const pdfAmbig = path.join(storageDir, 'ambig.pdf');
  const pdfFence = path.join(storageDir, 'fence.pdf');
  await createRealTextPdf(pdfDisabled, ['Disabled paper aeroelasticity content.']);
  await createRealTextPdf(pdfPaused, ['Paused paper rotor wake content.']);
  await createRealTextPdf(pdfAmbig, ['Ambiguous paper content.']);
  await createRealTextPdf(pdfFence, ['Fenced paper content.']);

  const pDisabled = addPaperWithPdf(appPaths, storageDir, { id: 'paper_disabled', title: 'Disabled', pdfPath: pdfDisabled, ragEnabled: false });
  const pPaused = addPaperWithPdf(appPaths, storageDir, { id: 'paper_paused', title: 'Paused', pdfPath: pdfPaused, sourcePaused: true });
  const pAmbig = addPaperWithPdf(appPaths, storageDir, { id: 'paper_ambig', title: 'Ambiguous', pdfPath: pdfAmbig, ambiguous: true });
  const pFence = addPaperWithPdf(appPaths, storageDir, { id: 'paper_fence', title: 'Fenced', pdfPath: pdfFence });

  // 1. Default flags + force: true -> disabled skipped, paused STILL skipped (force NEVER unpauses!), ambiguous skipped
  const pass1 = await indexPapersBatch({
    appPaths,
    paperIds: [pDisabled.paperId, pPaused.paperId, pAmbig.paperId],
    indexMode: 'lexical',
    force: true,
  });
  assert.equal(pass1.summary.succeeded, 0);
  assert.equal(pass1.summary.skipped, 3);
  assert.equal(pass1.results[0].reason, 'RAG_DISABLED');
  assert.equal(pass1.results[1].reason, 'SOURCE_PAUSED');
  assert.equal(pass1.results[2].reason, 'MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW');

  // Verify paused paper is STILL paused in DB!
  const storeCheck1 = createLibraryStore(appPaths);
  try {
    assert.equal(storeCheck1.getPaper(pPaused.paperId).sourcePaused, true);
    assert.equal(storeCheck1.getPaper(pDisabled.paperId).ragEnabled, false);
  } finally {
    storeCheck1.close();
  }

  // 2. enableBeforeIndex: true & resumePaused: true -> enables disabled, unpauses verified paused, still skips ambiguous
  const pass2 = await indexPapersBatch({
    appPaths,
    paperIds: [pDisabled.paperId, pPaused.paperId, pAmbig.paperId],
    indexMode: 'lexical',
    enableBeforeIndex: true,
    resumePaused: true,
  });
  assert.equal(pass2.summary.succeeded, 2);
  assert.equal(pass2.summary.enabledRagCount, 1);
  assert.equal(pass2.summary.resumedPausedCount, 1);
  assert.equal(pass2.results[0].ragEnabledChanged, true);
  assert.equal(pass2.results[1].resumedPaused, true);
  assert.equal(pass2.results[2].reason, 'MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW');

  const storeCheck2 = createLibraryStore(appPaths);
  try {
    assert.equal(storeCheck2.getPaper(pPaused.paperId).sourcePaused, false);
    assert.equal(storeCheck2.getPaper(pDisabled.paperId).ragEnabled, true);
  } finally {
    storeCheck2.close();
  }

  // 3. Cross-process fencing interception inside rag.sqlite write transaction:
  // Rival process steals the lease during Phase 2 HTTP embedding (outside SQLite transaction),
  // then in-transaction `fencingCheck` inside `attachChunkVectors` rejects with `FENCING_TOKEN_STALE`.
  const encrypted = encryptSecretValue(JSON.stringify({ embeddingApiKey: 'sk-fence-test-12345678' }), appPaths);
  writeConfig(
    appPaths,
    {
      embeddingBaseUrl: 'https://api.example.com/v1',
      embeddingModel: 'text-embedding-3-small',
      embeddingDimensions: 4,
    },
    encrypted,
  );
  const fenceRes = await indexPapersBatch({
    appPaths,
    paperIds: [pFence.paperId],
    indexMode: 'hybrid',
    embedBatchFn: async (texts: string[]) => {
      // Simulate another process superseding the lease (incrementing fencing_token) while we are in HTTP embedding
      const rivalStore = createLibraryStore(appPaths);
      try {
        const db = rivalStore.getDatabase();
        ensureCrossProcessLeaseSchema(db);
        const leaseKey = `rag:index:${pFence.paperId}`;
        db.prepare('UPDATE cross_process_job_leases SET expires_at = 1 WHERE lease_key = ?').run(leaseKey);
        const stolen = acquireJobLease(db, {
          leaseKey,
          jobKind: 'rag-index',
          ownerId: 'rival:999:boot',
          ttlMs: 60_000,
        });
        assert.equal(stolen.acquired, true);
      } finally {
        rivalStore.close();
      }
      return texts.map(() => [0.5, 0.5, 0.5, 0.5]);
    },
  });

  assert.equal(fenceRes.summary.failed, 1);
  assert.equal(fenceRes.summary.succeeded, 0);
  assert.equal(fenceRes.results[0].errorCode, 'FENCING_TOKEN_STALE');

  // Verify the stale vector write was rolled back and never reached 'ready'
  const ragVerify = createRagStore(appPaths, { readOnly: true });
  try {
    const st = ragVerify.getDocumentIndexStatus({ documentKey: pFence.paperId, sourceType: 'pdf-text' });
    assert.ok(!st || (st.status !== 'ready' && st.indexedChunkCount === 0));
  } finally {
    ragVerify.close();
  }
});

test('indexPapersBatch: single-paper failure isolation and AbortSignal cancellation', async (t) => {
  const { appPaths, storageDir } = createIsolatedAppPaths(t, 'isolation-abort');
  const pdfOk = path.join(storageDir, 'ok.pdf');
  await createRealTextPdf(pdfOk, ['Valid rotorcraft dynamics paper for failure isolation check.']);
  const pOk = addPaperWithPdf(appPaths, storageDir, { id: 'paper_ok', title: 'Valid Paper', pdfPath: pdfOk });

  // Paper 1 does not exist -> fails cleanly; Paper 2 still succeeds!
  const isoRes = await indexPapersBatch({
    appPaths,
    paperIds: ['paper_nonexistent', pOk.paperId],
    indexMode: 'lexical',
  });
  assert.equal(isoRes.summary.failed, 1);
  assert.equal(isoRes.summary.succeeded, 1);
  assert.equal(isoRes.results[0].errorCode, 'PAPER_NOT_FOUND');
  assert.equal(isoRes.results[1].status, 'indexed');

  // Pre-aborted signal cancels without indexing
  const ac = new AbortController();
  ac.abort();
  const abortRes = await indexPapersBatch({
    appPaths,
    paperIds: [pOk.paperId],
    indexMode: 'lexical',
    force: true,
    signal: ac.signal,
  });
  assert.equal(abortRes.stoppedReason, 'ABORTED');
  assert.equal(abortRes.summary.cancelled, 1);
  assert.equal(abortRes.summary.succeeded, 0);
});

test('indexPapersBatch (Module 5): Phase 2 finalizeDocumentIndex with reuse-if-current preserves Phase 1 mineru_headings structure and node summaries', async (t) => {
  const { appPaths, storageDir, mineruCacheDir } = createIsolatedAppPaths(t, 'module5-preserve');

  const pdfPath = path.join(storageDir, 'mineru_m5.pdf');
  await createRealTextPdf(pdfPath, [
    'Placeholder PDF page 1.',
    'Placeholder PDF page 2.',
  ]);
  const { paperId } = addPaperWithPdf(appPaths, storageDir, {
    id: 'paper_m5_preserve',
    title: 'Tiltrotor Aeroacoustics Structured Paper',
    pdfPath,
    sourceRevision: 1,
  });

  // Populate MinerU cache with structured headings so Phase 1 builds a high-precision mineru_headings tree.
  const cachePaths = buildMineruCachePaths(mineruCacheDir, {
    workspaceId: `native-library:${paperId}`,
    itemKey: paperId,
    title: 'Tiltrotor Aeroacoustics Structured Paper',
    sourceRevision: 1,
  });
  mkdirSync(cachePaths.directory, { recursive: true });
  writeFileSync(
    cachePaths.contentJsonPath,
    JSON.stringify([
      [
        { type: 'title', content: { title_content: [{ type: 'text', content: '1. Governing Equations' }], level: 1 } },
        { type: 'paragraph', content: { text: 'Farassat 1A integral formulation resolves thickness and loading aeroacoustic noise.' } },
      ],
      [
        { type: 'title', content: { title_content: [{ type: 'text', content: '2. Acoustic Wind Tunnel Results' }], level: 1 } },
        { type: 'paragraph', content: { text: 'Measured rotor hover sound pressure levels agree within 1.2 dB across azimuth angles.' } },
      ],
    ]),
    'utf8',
  );

  const encrypted = encryptSecretValue(JSON.stringify({ embeddingApiKey: 'sk-m5-test-secret-key-1234' }), appPaths);
  writeConfig(
    appPaths,
    {
      embeddingBaseUrl: 'https://api.example.com/v1',
      embeddingModel: 'text-embedding-3-small',
      embeddingDimensions: 4,
    },
    encrypted,
  );

  let phase1NodeIds: string[] = [];
  let savedNodeId = '';

  const res = await indexPapersBatch({
    appPaths,
    paperIds: [paperId],
    indexMode: 'hybrid',
    embedBatchFn: async (texts: string[]) => {
      // Between Phase 1 lexical indexing and Phase 2 finalizeDocumentIndex, inspect the Phase 1 tree
      // and attach a node summary to verify Phase 2 reuse-if-current preserves both tree and summary.
      if (phase1NodeIds.length === 0) {
        const midStore = createRagStore(appPaths, { deferVectorBackfill: true, deferFtsRebuild: true });
        try {
          const midTree = midStore.getDocumentOutlineTree({ documentKey: paperId, sourceType: 'mineru-markdown' });
          assert.equal(midTree.structureSource, 'mineru_headings');
          assert.ok(midTree.nodes.length >= 2);
          phase1NodeIds = midTree.nodes.map((n: any) => n.nodeId);
          savedNodeId = phase1NodeIds[0];
          midStore.saveNodeSummary({
            documentKey: paperId,
            sourceType: 'mineru-markdown',
            sourceRevision: 1,
            nodeId: savedNodeId,
            summaryText: 'Phase 1 preserved governing equations summary.',
            summaryStatus: 'ready',
            summaryModelKey: 'summary-m5',
          });
        } finally {
          midStore.close();
        }
      }
      return texts.map((_, i) => [i === 0 ? 1 : 0, i === 1 ? 1 : 0, 0.5, 0.25]);
    },
  });

  assert.equal(res.resolvedIndexMode, 'hybrid');
  assert.equal(res.summary.succeeded, 1, `expected succeeded=1, got ${JSON.stringify(res.results)}`);
  assert.equal(res.results[0].ragIndexStatus, 'ready');
  assert.ok(savedNodeId.length > 0);

  const verifyStore = createRagStore(appPaths, { readOnly: true });
  try {
    const finalTree = verifyStore.getDocumentOutlineTree({ documentKey: paperId, sourceType: 'mineru-markdown' });
    assert.equal(finalTree.structureSource, 'mineru_headings', 'Phase 2 finalize must preserve Phase 1 mineru_headings');
    assert.deepEqual(finalTree.nodes.map((n: any) => n.nodeId), phase1NodeIds);
    const savedNode = finalTree.nodes.find((n: any) => n.nodeId === savedNodeId);
    assert.equal(savedNode?.summaryText, 'Phase 1 preserved governing equations summary.');
    assert.equal(savedNode?.summaryStatus, 'ready');
  } finally {
    verifyStore.close();
  }
});
