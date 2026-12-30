import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);

const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { createNoteStore } = require('../electron/backend/noteStore.cjs');
const { createRagStore } = require('../electron/backend/ragStore.cjs');
const { readExternalWriteMarker } = require('../electron/backend/externalWriteMarker.cjs');
const { createOperationCatalog } = require('../electron/core/operationCatalog.cjs');
const {
  acquireJobLease,
  createProcessOwnerId,
  ensureCrossProcessLeaseSchema,
  releaseJobLease,
} = require('../electron/shared/crossProcessLease.cjs');
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
const { buildMineruCachePaths } = require('../src/shared/mineruCachePaths.cjs');

const storageGovernance = require('../electron/mcp/domains/storageGovernance.cjs');
const libraryGovernance = require('../electron/mcp/domains/libraryGovernance.cjs');
const attachmentExtras = require('../electron/mcp/domains/attachmentExtras.cjs');
const zoteroDomain = require('../electron/mcp/domains/zotero.cjs');
const ragDomain = require('../electron/mcp/domains/rag.cjs');

const WORK_ROOT = path.resolve(process.cwd(), '.tmp-work', 'w2-c-test');

function createRunDir(label: string) {
  fs.mkdirSync(WORK_ROOT, { recursive: true });
  const dir = path.join(WORK_ROOT, `${label}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function removeDirSafe(dir: string) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {}
}

/**
 * Build a minimal valid 1-page PDF containing readable ASCII text for PDF.js tests.
 */
function buildMinimalPdfBuffer(text: string): Buffer {
  const escaped = text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const stream = `BT\n/F1 12 Tf\n72 720 Td\n(${escaped}) Tj\nET\n`;
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}endstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];
  let body = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, 'utf8'));
    body += obj;
  }
  const xrefPos = Buffer.byteLength(body, 'utf8');
  body += `xref\n0 ${objects.length + 1}\n`;
  body += '0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i += 1) {
    body += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(body, 'utf8');
}

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function seedPaper(store: any, dataDir: string, options: {
  id: string;
  title: string;
  doi?: string | null;
  year?: string | null;
  ragEnabled?: boolean;
  pdfBytes?: Buffer;
  pdfFileName?: string;
}) {
  const storageDir = path.join(dataDir, 'paperquay-data');
  fs.mkdirSync(storageDir, { recursive: true });
  const fileName = options.pdfFileName || `${options.id}.pdf`;
  const storedPath = path.join(storageDir, fileName);
  const bytes = options.pdfBytes ?? buildMinimalPdfBuffer(`${options.title} ${options.doi || ''}`);
  fs.writeFileSync(storedPath, bytes);
  const contentHash = sha256Buffer(bytes);
  const nowMs = Date.now();
  const attId = `att-${options.id}`;

  const paper = {
    id: options.id,
    title: options.title,
    titleZh: '',
    authors: [{ id: `auth-${options.id}`, name: 'Alice Smith', givenName: 'Alice', familyName: 'Smith' }],
    year: options.year ?? '2025',
    publication: 'Test Journal',
    doi: options.doi ?? null,
    url: '',
    abstract: `Abstract for ${options.title}`,
    keywords: ['test'],
    tags: [],
    categoryIds: [],
    itemType: 'journalArticle',
    importedAt: nowMs,
    updatedAt: nowMs,
    readingProgress: 0,
    isFavorite: false,
    userNote: '',
    aiSummary: '',
    citation: '',
    source: 'local',
    sortOrder: 0,
    ragEnabled: options.ragEnabled !== false,
    attachments: [
      {
        id: attId,
        kind: 'pdf',
        originalPath: storedPath,
        originalFileName: fileName,
        storedPath,
        relativePath: fileName,
        fileName,
        mimeType: 'application/pdf',
        fileSize: bytes.length,
        contentHash,
        createdAt: nowMs,
        missing: false,
      },
    ],
  };

  store.savePaper(paper);
  if (options.ragEnabled === false) {
    store.setPapersRagEnabled([options.id], false);
  }
  return { paper: store.getPaper(options.id), storedPath, contentHash, attId };
}

test.after(() => {
  removeDirSafe(WORK_ROOT);
});

test('Operation Catalog and MCP tool definitions export all 11 new tools + enhanced search_knowledge_base', () => {
  const newOps = [
    ...storageGovernance.STORAGE_GOVERNANCE_OPERATION_DEFINITIONS,
    ...libraryGovernance.LIBRARY_GOVERNANCE_OPERATION_DEFINITIONS,
    ...attachmentExtras.ATTACHMENT_EXTRAS_OPERATION_DEFINITIONS,
    ...zoteroDomain.ZOTERO_OPERATION_DEFINITIONS,
  ];
  const newTools = [
    ...storageGovernance.STORAGE_GOVERNANCE_TOOL_DEFINITIONS,
    ...libraryGovernance.LIBRARY_GOVERNANCE_TOOL_DEFINITIONS,
    ...attachmentExtras.ATTACHMENT_EXTRAS_TOOL_DEFINITIONS,
    ...zoteroDomain.ZOTERO_TOOL_DEFINITIONS,
  ];

  assert.equal(newOps.length, 11);
  assert.equal(newTools.length, 11);

  const catalog = createOperationCatalog([
    ...newOps,
    ...ragDomain.RAG_OPERATION_DEFINITIONS,
  ]);
  assert.equal(catalog.size, 12);

  const expectedNames = [
    'audit_storage',
    'reclaim_storage',
    'find_duplicate_papers',
    'merge_duplicate_papers',
    'extract_paper_references',
    'list_missing_cited_papers',
    'list_saved_views',
    'manage_saved_views',
    'list_attachment_history',
    'find_pdf_candidates',
    'zotero_list_related_notes',
    'search_knowledge_base',
  ];
  for (const name of expectedNames) {
    assert.ok(catalog.getByMcpName(name), `missing MCP operation: ${name}`);
  }

  // Strictly read-only vs write separation + allowWhileAppRunning on all write schemas.
  const writeTools = newTools.filter((t: any) => t.writeClass !== 'read');
  assert.equal(writeTools.length, 4);
  for (const tool of writeTools) {
    assert.equal(tool.annotations.readOnlyHint, false, `${tool.name} must not be readOnlyHint=true`);
    assert.ok(
      tool.inputSchema?.properties?.allowWhileAppRunning,
      `${tool.name} schema must include optional allowWhileAppRunning`,
    );
  }

  const readTools = newTools.filter((t: any) => t.writeClass === 'read');
  assert.equal(readTools.length, 7);
  for (const tool of readTools) {
    assert.equal(tool.annotations.readOnlyHint, true, `${tool.name} must be readOnlyHint=true`);
  }

  // Enhanced search_knowledge_base exposes optional rerank boolean parameter.
  assert.equal(ragDomain.SEARCH_KNOWLEDGE_BASE_SCHEMA.properties.rerank.type, 'boolean');
});

test('audit_storage & reclaim_storage: reports lexicalOnlyCount, preserves lexical-only & rag_enabled=0, rejects symlinks/hardlinks & active jobs', async () => {
  const dataDir = createRunDir('storage-gov');
  const service = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => false });
  const store = service.getLibraryStore();
  try {
    const pActive = seedPaper(store, dataDir, { id: 'paper-active', title: 'Active Dual Source Paper', ragEnabled: true });
    // Seed paper-paused as enabled first so initial RAG indexes can be created, then disable rag_enabled=0.
    const pPaused = seedPaper(store, dataDir, { id: 'paper-paused', title: 'Paused Dual Source Paper', ragEnabled: true });
    const pLexical = seedPaper(store, dataDir, { id: 'paper-lexical', title: 'Lexical Only Paper', ragEnabled: true });

    // Seed RAG DB with:
    // 1) paper-active: ready mineru-markdown + superseded pdf-text
    // 2) paper-paused (rag_enabled=0 after indexing): ready mineru-markdown + superseded pdf-text
    // 3) paper-lexical: lexical-only index (embedding_model_key='lexical-only', dim=0)
    // 4) paper-orphan: orphan index not in papers table
    const ragStore = createRagStore(service.appPaths, { skipOrphanStagingCleanup: true, deferVectorBackfill: true });
    try {
      const vec = [0.25, 0.5, 0.75, 0.1];
      const seedReady = (docKey: string, sourceType: string, text: string) => {
        ragStore.indexDocument({
          documentKey: docKey,
          sourceType,
          sourceSignature: `sig:${docKey}:${sourceType}`,
          title: docKey,
          embeddingModelKey: 'test:embed-4d',
          embeddingDimension: 4,
          chunks: [{ chunkId: `${docKey}-${sourceType}-0`, chunkIndex: 0, pageIndex: 0, text, embedding: vec }],
        });
      };

      seedReady('paper-active', 'mineru-markdown', 'Active paper MinerU markdown content.');
      seedReady('paper-active', 'pdf-text', 'Active paper legacy pdf-text content.');
      seedReady('paper-paused', 'mineru-markdown', 'Paused paper MinerU markdown content.');
      seedReady('paper-paused', 'pdf-text', 'Paused paper legacy pdf-text content.');
      seedReady('paper-orphan', 'pdf-text', 'Orphan deleted paper chunks.');

      // Lexical-only index for paper-lexical
      ragStore.indexDocumentLexical({
        documentKey: 'paper-lexical',
        sourceType: 'pdf-text',
        sourceSignature: 'sig:paper-lexical:pdf-text',
        title: 'Lexical Only Paper',
        embeddingModelKey: 'lexical-only',
        embeddingDimension: 0,
        chunks: [{ chunkId: 'lex-0', chunkIndex: 0, pageIndex: 0, text: 'Lexical only searchable content.' }],
      });
    } finally {
      ragStore.close();
    }

    // Now disable rag_enabled=0 on paper-paused (preserving its existing dual-source RAG indexes)
    store.setPapersRagEnabled(['paper-paused'], false);

    // Seed MinerU cache directory with active cache artifacts, deleted cache dir, hardlink, and external junction symlink.
    const mineruRoot = path.join(dataDir, '.mineru-cache');
    const activeCacheDir = buildMineruCachePaths(mineruRoot, {
      workspaceId: 'native-library:paper-active',
      itemKey: 'paper-active',
      title: pActive.paper.title,
      localPdfPath: pActive.storedPath,
    }).directory;
    fs.mkdirSync(path.join(activeCacheDir, 'images'), { recursive: true });
    fs.writeFileSync(path.join(activeCacheDir, 'full.md'), '# Active Paper\n\n![fig1](images/fig1.png)\n', 'utf8');
    fs.writeFileSync(path.join(activeCacheDir, 'content_list_v2.json'), JSON.stringify([[{ type: 'image', content: { image_source: { path: 'images/fig1.png' } } }]]), 'utf8');
    fs.writeFileSync(path.join(activeCacheDir, 'images', 'fig1.png'), Buffer.alloc(128, 1));
    fs.writeFileSync(path.join(activeCacheDir, 'images', 'orphan.png'), Buffer.alloc(256, 2));
    fs.writeFileSync(path.join(activeCacheDir, 'doc_origin.pdf'), Buffer.alloc(512, 3));
    fs.writeFileSync(path.join(activeCacheDir, 'doc_model.json'), JSON.stringify({ model: true }));

    // Plant a hardlinked debug PDF (must be rejected with HARDLINK_REJECTED and external file preserved)
    const outsideDir = path.join(dataDir, 'outside-target');
    fs.mkdirSync(outsideDir, { recursive: true });
    const hardlinkOutside = path.join(outsideDir, 'precious.pdf');
    fs.writeFileSync(hardlinkOutside, Buffer.alloc(256, 9));
    const hardlinkInCache = path.join(activeCacheDir, 'hardlinked_spans.pdf');
    fs.linkSync(hardlinkOutside, hardlinkInCache);

    // Plant a symlinked/junctioned deleted-paper cache directory pointing outside root
    const externalSensitiveDir = path.join(outsideDir, 'do-not-delete');
    fs.mkdirSync(externalSensitiveDir, { recursive: true });
    const sensitiveFile = path.join(externalSensitiveDir, 'keep.txt');
    fs.writeFileSync(sensitiveFile, 'must survive', 'utf8');
    const symlinkCacheDir = path.join(mineruRoot, 'document-deadbeef');
    fs.symlinkSync(externalSensitiveDir, symlinkCacheDir, process.platform === 'win32' ? 'junction' : 'dir');

    // Genuine deleted-paper cache directory (should be reclaimed)
    const genuineDeletedCache = path.join(mineruRoot, 'document-11223344');
    fs.mkdirSync(genuineDeletedCache, { recursive: true });
    fs.writeFileSync(path.join(genuineDeletedCache, 'full.md'), '# Deleted paper\n', 'utf8');

    // 1. audit_storage (RO)
    const audit = await storageGovernance.auditStorage(service);
    assert.equal(audit.lexicalOnlyCount, 1);
    assert.equal(audit.rag.lexicalOnlyCount, 1);
    assert.equal(audit.rag.orphanCount, 1);
    assert.equal(audit.rag.dualSourceCount, 1); // paused paper excluded from dualSourceCount
    assert.equal(audit.pausedProtection.pausedPaperCount, 1);
    assert.ok(audit.planHash && audit.planHash.length === 64);
    assert.ok(audit.reclaimableItems.some((item: any) => item.action === 'orphanRag'));
    assert.ok(audit.reclaimableItems.some((item: any) => item.action === 'supersededPdfText'));

    // 2. dryRun preview with stale planHash fails cleanly
    await assert.rejects(
      () => storageGovernance.reclaimStorage(service, {
        dryRun: true,
        allSafe: true,
        planHash: '0'.repeat(64),
      }),
      (err: any) => err?.code === 'STORAGE_PLAN_STALE',
    );

    // 3. dryRun preview succeeds without deleting files
    const preview = await storageGovernance.reclaimStorage(service, {
      dryRun: true,
      allSafe: true,
      planHash: audit.planHash,
    });
    assert.equal(preview.dryRun, true);
    assert.equal(preview.lexicalOnlyCount, 1);
    assert.ok(preview.fileResults.some((f: any) => f.reason === 'SYMLINK_REJECTED'));
    assert.ok(preview.fileResults.some((f: any) => f.reason === 'HARDLINK_REJECTED'));
    assert.ok(fs.existsSync(path.join(activeCacheDir, 'doc_origin.pdf')));

    // 4. Active cross-process job lease blocks live reclaim
    const libDb = store.getDatabase();
    ensureCrossProcessLeaseSchema(libDb);
    const otherOwner = createProcessOwnerId();
    const blockingLease = acquireJobLease(libDb, {
      leaseKey: 'rag:index:paper-active',
      jobKind: 'rag-index',
      ownerId: otherOwner,
      ttlMs: 60_000,
    });
    assert.equal(blockingLease.acquired, true);
    await assert.rejects(
      () => storageGovernance.reclaimStorage(service, { dryRun: false, allSafe: true }),
      (err: any) => err?.code === 'ACTIVE_JOB_LEASE_HELD',
    );
    releaseJobLease(libDb, {
      leaseKey: 'rag:index:paper-active',
      ownerId: otherOwner,
      fencingToken: blockingLease.fencingToken,
    });

    // 5. Live reclaim execution (default includeDisabled: false)
    const reclaimed = await storageGovernance.reclaimStorage(service, {
      dryRun: false,
      allSafe: true,
      planHash: audit.planHash,
    });
    assert.equal(reclaimed.dryRun, false);
    assert.equal(reclaimed.actions.orphanRag.itemCount, 1);
    assert.equal(reclaimed.actions.supersededPdfText.itemCount, 1);
    assert.equal(reclaimed.pausedProtection.skippedPausedPapers, 1);
    assert.equal(reclaimed.preservedLexicalOnlyCount, 1);
    assert.ok(reclaimed.fileResults.some((f: any) => f.status === 'skipped' && f.reason === 'SYMLINK_REJECTED'));
    assert.ok(reclaimed.fileResults.some((f: any) => f.status === 'skipped' && f.reason === 'HARDLINK_REJECTED'));
    assert.ok(reclaimed.fileResults.some((f: any) => f.status === 'deleted' && f.category === 'mineruDebugPdfs'));

    // Verify safety invariants on disk:
    assert.equal(fs.existsSync(path.join(activeCacheDir, 'doc_origin.pdf')), false);
    assert.equal(fs.existsSync(path.join(activeCacheDir, 'doc_model.json')), false);
    assert.equal(fs.existsSync(path.join(activeCacheDir, 'images', 'orphan.png')), false);
    assert.equal(fs.existsSync(path.join(activeCacheDir, 'images', 'fig1.png')), true);
    assert.equal(fs.existsSync(genuineDeletedCache), false);
    // Symlink target & hardlink target MUST survive untouched!
    assert.equal(fs.existsSync(sensitiveFile), true);
    assert.equal(fs.existsSync(hardlinkOutside), true);
    assert.equal(fs.existsSync(hardlinkInCache), true);

    // Verify external 'rag' write marker recorded
    const ragMarker = readExternalWriteMarker(dataDir);
    assert.ok(ragMarker.state.rag.revision > 0, 'expected external rag write marker');

    // Verify lexical-only index & paused paper pdf-text still exist in rag.sqlite
    const ragCheckDb = service.getRagDb();
    try {
      const lexicalRow = ragCheckDb.prepare("SELECT document_key FROM rag_indexes WHERE document_key = 'paper-lexical'").get();
      assert.ok(lexicalRow, 'lexical-only index must never be reclaimed');
      const pausedPdfRow = ragCheckDb.prepare("SELECT document_key FROM rag_indexes WHERE document_key = 'paper-paused' AND source_type = 'pdf-text'").get();
      assert.ok(pausedPdfRow, 'rag_enabled=0 paper pdf-text must be skipped by default');
    } finally {
      ragCheckDb.close();
    }

    // 6. Explicit includeDisabled: true reclaims paused paper's superseded pdf-text
    const reclaimedDisabled = await storageGovernance.reclaimStorage(service, {
      dryRun: false,
      includeDisabled: true,
      actions: { supersededPdfText: true },
    });
    assert.equal(reclaimedDisabled.actions.supersededPdfText.itemCount, 1);
    assert.equal(reclaimedDisabled.pausedProtection.enforced, false);
    assert.equal(reclaimedDisabled.preservedLexicalOnlyCount, 1);
    assert.ok(pPaused.paper.id === 'paper-paused' && pLexical.paper.id === 'paper-lexical');
  } finally {
    service.close();
    removeDirSafe(dataDir);
  }
});

test('find_duplicate_papers & merge_duplicate_papers: detects duplicates, re-verifies in lock, guarantees single primary PDF', async () => {
  const dataDir = createRunDir('dup-merge');
  const service = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => false });
  const store = service.getLibraryStore();
  try {
    const sharedPdf = buildMinimalPdfBuffer('Shared Duplicate Paper Content');
    const p1 = seedPaper(store, dataDir, {
      id: 'paper-primary',
      title: 'Attention Mechanisms in Practice',
      doi: '10.1000/dup-test',
      pdfBytes: sharedPdf,
      pdfFileName: 'primary.pdf',
    });
    const p2 = seedPaper(store, dataDir, {
      id: 'paper-dup-1',
      title: 'Attention Mechanisms in Practice',
      doi: '10.1000/dup-test',
      pdfBytes: sharedPdf,
      pdfFileName: 'dup1.pdf',
    });

    // Add a note linked to the duplicate paper so we verify migration
    const noteStore = createNoteStore(service.appPaths);
    try {
      noteStore.createNote({
        paperId: 'paper-dup-1',
        title: 'Duplicate Paper Note',
        contentText: 'Important finding from duplicate',
      });
    } finally {
      noteStore.close();
    }

    // 1. find_duplicate_papers (RO)
    const found = libraryGovernance.findDuplicatePapers(service);
    assert.equal(found.clusters.length, 1);
    assert.deepEqual(found.clusters[0].paperIds, ['paper-dup-1', 'paper-primary']);

    // 2. dryRun preview
    const preview = await libraryGovernance.mergeDuplicatePapers(service, {
      targetPaperId: 'paper-primary',
      sourcePaperIds: ['paper-dup-1'],
      dryRun: true,
    });
    assert.equal(preview.dryRun, true);
    assert.equal(preview.resultingOriginalPdfCount, 1);
    assert.equal(preview.willDemoteOriginalPdfCount, 1);
    assert.ok(preview.planHash && preview.planHash.length === 64);

    // 3. Stale planHash rejected inside lock
    await assert.rejects(
      () => libraryGovernance.mergeDuplicatePapers(service, {
        targetPaperId: 'paper-primary',
        sourcePaperIds: ['paper-dup-1'],
        planHash: 'f'.repeat(64),
      }),
      (err: any) => err?.code === 'MERGE_PLAN_STALE',
    );

    // 4. Held lease blocks merge
    const libDb = store.getDatabase();
    ensureCrossProcessLeaseSchema(libDb);
    const holder = createProcessOwnerId();
    const heldLease = acquireJobLease(libDb, {
      leaseKey: 'rag:index:paper-dup-1',
      jobKind: 'rag-index',
      ownerId: holder,
      ttlMs: 60_000,
    });
    await assert.rejects(
      () => libraryGovernance.mergeDuplicatePapers(service, {
        targetPaperId: 'paper-primary',
        sourcePaperIds: ['paper-dup-1'],
      }),
      (err: any) => err?.code === 'LEASE_HELD',
    );
    releaseJobLease(libDb, { leaseKey: 'rag:index:paper-dup-1', ownerId: holder, fencingToken: heldLease.fencingToken });

    // 5. Live merge guarantees single primary original PDF & migrates note
    const merged = await libraryGovernance.mergeDuplicatePapers(service, {
      targetPaperId: 'paper-primary',
      sourcePaperIds: ['paper-dup-1'],
      planHash: preview.planHash,
      deleteMergedFiles: true,
    });
    assert.equal(merged.dryRun, false);
    assert.equal(merged.mergedPaperId, 'paper-primary');
    assert.equal(merged.mergedCount, 1);
    assert.equal(merged.originalPdfCount, 1);
    assert.equal(merged.demotedVersionPdfCount, 1);
    assert.equal(merged.preservedNotes, 1);
    assert.equal(merged.stages.singlePrimaryPdfGuaranteed, true);

    assert.equal(store.getPaper('paper-dup-1'), null);
    const targetAfter = store.getPaper('paper-primary');
    const originals = targetAfter.attachments.filter((a: any) => a.kind === 'pdf');
    assert.equal(originals.length, 1);
    assert.equal(originals[0].id, p1.attId);
    assert.ok(p2.attId);

    const libMarker = readExternalWriteMarker(dataDir);
    assert.ok(libMarker.state.library.revision > 0, 'expected external library write marker');
  } finally {
    service.close();
    removeDirSafe(dataDir);
  }
});

test('extract_paper_references (mineru + crossref + auto) & list_missing_cited_papers', async () => {
  const dataDir = createRunDir('refs-missing');
  const service = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => false });
  const store = service.getLibraryStore();
  try {
    const p1 = seedPaper(store, dataDir, { id: 'paper-ref-1', title: 'Local Citing Paper One', doi: '10.1000/local-1' });
    seedPaper(store, dataDir, { id: 'paper-ref-2', title: 'Local Citing Paper Two', doi: '10.1000/local-2' });

    // Create MinerU cache with References section for paper-ref-1
    const mineruRoot = path.join(dataDir, '.mineru-cache');
    const cacheDir = buildMineruCachePaths(mineruRoot, {
      workspaceId: 'native-library:paper-ref-1',
      itemKey: 'paper-ref-1',
      title: p1.paper.title,
      localPdfPath: p1.storedPath,
    }).directory;
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(
      path.join(cacheDir, 'full.md'),
      [
        '# Local Citing Paper One',
        '',
        '## References',
        '[1] Vaswani, A. "Foundational Missing Work." NeurIPS, 2017. doi:10.1000/shared-missing',
        '[2] Smith, B. "Only Cited Once." ICML, 2020. doi:10.1000/single-missing',
      ].join('\n'),
      'utf8',
    );

    // Inject mock Crossref fetcher for paper-ref-2
    (service as any).fetchCrossrefReferencesFn = async (doi: string) => {
      if (doi === '10.1000/local-2') {
        return [
          {
            doi: '10.1000/shared-missing',
            title: 'Foundational Missing Work',
            authors: 'Vaswani, A.',
            year: 2017,
            journal: 'NeurIPS',
            unstructured: 'Vaswani, A. Foundational Missing Work. 2017. 10.1000/shared-missing',
          },
        ];
      }
      return [];
    };

    // Extract via MinerU for paper-ref-1 and Crossref via auto fallback for paper-ref-2
    const extracted = await libraryGovernance.extractPaperReferences(service, {
      paperIds: ['paper-ref-1', 'paper-ref-2'],
      source: 'auto',
    });
    assert.equal(extracted.summary.succeeded, 2);
    assert.equal(extracted.results[0].usedSource, 'mineru');
    assert.equal(extracted.results[0].savedCount, 2);
    assert.equal(extracted.results[1].usedSource, 'crossref');
    assert.equal(extracted.results[1].savedCount, 1);

    // Verify list_missing_cited_papers ranks shared missing work with citationCount=2
    const missing = libraryGovernance.listMissingCitedPapers(service, { minCitations: 2 });
    assert.equal(missing.items.length, 1);
    assert.equal(missing.items[0].doi, '10.1000/shared-missing');
    assert.equal(missing.items[0].citationCount, 2);
    assert.deepEqual(missing.items[0].citingPaperIds.sort(), ['paper-ref-1', 'paper-ref-2']);
  } finally {
    service.close();
    removeDirSafe(dataDir);
  }
});

test('list_saved_views & manage_saved_views CRUD lifecycle', () => {
  const dataDir = createRunDir('saved-views');
  const service = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => false });
  service.getLibraryStore(); // initialize library.sqlite schema
  try {
    const empty = libraryGovernance.listSavedViews(service);
    assert.equal(empty.total, 0);

    const created = libraryGovernance.manageSavedViews(service, {
      action: 'create',
      name: 'Recent T1 Papers',
      filters: { tiers: ['T1'], yearFrom: 2023 },
      sortBy: 'year',
      sortDirection: 'desc',
      pinned: true,
    });
    assert.equal(created.action, 'create');
    assert.equal(created.view.name, 'Recent T1 Papers');
    assert.deepEqual(created.view.filters, { tiers: ['T1'], yearFrom: 2023 });
    assert.equal(created.view.pinned, true);

    const listed = libraryGovernance.listSavedViews(service);
    assert.equal(listed.total, 1);
    assert.equal(listed.views[0].id, created.view.id);

    const updated = libraryGovernance.manageSavedViews(service, {
      action: 'update',
      viewId: created.view.id,
      name: 'Top T1 Papers',
      pinned: false,
      expectedUpdatedAt: created.view.updatedAt,
    });
    assert.equal(updated.view.name, 'Top T1 Papers');
    assert.equal(updated.view.pinned, false);

    const deleted = libraryGovernance.manageSavedViews(service, {
      action: 'delete',
      viewId: created.view.id,
    });
    assert.equal(deleted.deleted, true);
    assert.equal(libraryGovernance.listSavedViews(service).total, 0);
  } finally {
    service.close();
    removeDirSafe(dataDir);
  }
});

test('list_attachment_history & find_pdf_candidates (RO, rejects path escape)', async () => {
  const dataDir = createRunDir('attachment-extras');
  const service = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => false });
  const store = service.getLibraryStore();
  try {
    const { paper, storedPath, contentHash } = seedPaper(store, dataDir, {
      id: 'paper-att-1',
      title: 'Robust Attachment Verification',
      doi: '10.1000/att-verify',
    });

    // Seed a detached historical PDF inside authorized storageDir
    const histFile = path.join(dataDir, 'paperquay-data', 'historical-v1.pdf');
    const histBytes = buildMinimalPdfBuffer('Robust Attachment Verification 10.1000/att-verify');
    fs.writeFileSync(histFile, histBytes);
    const histHash = sha256Buffer(histBytes);
    const libDb = store.getDatabase();

    libDb.prepare(`
      INSERT INTO pdf_assets (asset_id, sha256, byte_length, format, created_at, availability)
      VALUES ('asset-hist-1', ?, ?, 'application/pdf', ?, 'verified')
    `).run(histHash, histBytes.length, Date.now());
    libDb.prepare(`
      INSERT INTO pdf_asset_locations (location_id, asset_id, absolute_path, relative_path, ownership, replica_role, verified_at)
      VALUES ('loc-hist-1', 'asset-hist-1', ?, 'historical-v1.pdf', 'managed', 'primary', ?)
    `).run(histFile, Date.now());
    libDb.prepare(`
      INSERT INTO pdf_attachment_history (paper_id, attachment_id, source_revision, operation_id, kind, file_name, page_count, content_hash, created_at, asset_id)
      VALUES ('paper-att-1', 'att-detached-1', 1, 'op-1', 'pdf', 'historical-v1.pdf', 1, ?, ?, 'asset-hist-1')
    `).run(histHash, Date.now());

    // 1. list_attachment_history
    const history = await attachmentExtras.listAttachmentHistory(service, {
      paperId: 'paper-att-1',
      detachedOnly: true,
    });
    assert.equal(history.total, 1);
    assert.equal(history.entries[0].attachmentId, 'att-detached-1');
    assert.equal(history.entries[0].detached, true);
    assert.equal(history.entries[0].status, 'available');
    assert.equal(history.entries[0].contentHash, histHash);

    // 2. find_pdf_candidates inside authorized storageDir (read-only)
    const storageDir = path.join(dataDir, 'paperquay-data');
    const filesBefore = fs.readdirSync(storageDir).sort();
    const candidates = await attachmentExtras.findPdfCandidates(service, {
      paperId: paper.id,
      directory: storageDir,
      source: 'local',
      limit: 10,
    });
    assert.ok(candidates.total >= 1);
    assert.ok(candidates.candidates.length >= 1);
    assert.deepEqual(fs.readdirSync(storageDir).sort(), filesBefore, 'find_pdf_candidates must not modify disk');

    // 3. Reject unauthorized directory & path traversal escape
    const unauthorizedDir = path.resolve(dataDir, '..', 'outside-unauthorized-dir');
    fs.mkdirSync(unauthorizedDir, { recursive: true });
    try {
      await assert.rejects(
        () => attachmentExtras.findPdfCandidates(service, {
          paperId: paper.id,
          directory: unauthorizedDir,
        }),
        (err: any) => err?.code === 'PATH_NOT_AUTHORIZED',
      );

      await assert.rejects(
        () => attachmentExtras.findPdfCandidates(service, {
          paperId: paper.id,
          directory: `${storageDir}${path.sep}..${path.sep}..${path.sep}outside-unauthorized-dir`,
        }),
        (err: any) => err?.code === 'PATH_ESCAPE_REJECTED',
      );

      const escapingLink = path.join(storageDir, 'escaping-link');
      fs.symlinkSync(unauthorizedDir, escapingLink, process.platform === 'win32' ? 'junction' : 'dir');
      try {
        await assert.rejects(
          () => attachmentExtras.findPdfCandidates(service, {
            paperId: paper.id,
            directory: escapingLink,
          }),
          (err: any) => err?.code === 'PATH_ESCAPE_REJECTED' || err?.code === 'PATH_NOT_AUTHORIZED',
        );
      } finally {
        fs.rmSync(escapingLink, { recursive: true, force: true });
      }
    } finally {
      removeDirSafe(unauthorizedDir);
    }

    assert.ok(storedPath && contentHash);
  } finally {
    service.close();
    removeDirSafe(dataDir);
  }
});

test('zotero_list_related_notes reads HTML child notes and Markdown attachment notes from local Zotero SQLite', async () => {
  const dataDir = createRunDir('zotero-notes');
  const zoteroDir = path.join(dataDir, 'zotero-fixture');
  fs.mkdirSync(path.join(zoteroDir, 'storage', 'MDATTKEY'), { recursive: true });
  fs.writeFileSync(
    path.join(zoteroDir, 'storage', 'MDATTKEY', 'reading-notes.md'),
    '# Reading Notes\n\nKey takeaway from Zotero attachment.',
    'utf8',
  );

  const zDb = new DatabaseSync(path.join(zoteroDir, 'zotero.sqlite'));
  zDb.exec(`
    CREATE TABLE items (itemID INTEGER PRIMARY KEY, key TEXT NOT NULL, dateModified TEXT);
    CREATE TABLE itemNotes (itemID INTEGER PRIMARY KEY, parentItemID INTEGER, note TEXT);
    CREATE TABLE itemAttachments (itemID INTEGER PRIMARY KEY, parentItemID INTEGER, contentType TEXT, path TEXT);
    INSERT INTO items (itemID, key, dateModified) VALUES
      (1, 'PARENT01', '2026-01-01 00:00:00'),
      (2, 'NOTE0001', '2026-01-02 00:00:00'),
      (3, 'MDATTKEY', '2026-01-03 00:00:00');
    INSERT INTO itemNotes (itemID, parentItemID, note) VALUES
      (2, 1, '<p>Core insight in Zotero HTML note.</p>');
    INSERT INTO itemAttachments (itemID, parentItemID, contentType, path) VALUES
      (3, 1, 'text/markdown', 'storage:reading-notes.md');
  `);
  zDb.close();

  const service = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => false });
  try {
    const out = await zoteroDomain.zoteroListRelatedNotes(service, {
      dataDir: zoteroDir,
      itemKey: 'PARENT01',
    });
    assert.equal(out.itemKey, 'PARENT01');
    assert.equal(out.total, 2);
    const htmlNote = out.notes.find((n: any) => n.kind === 'zotero-note');
    const mdNote = out.notes.find((n: any) => n.kind === 'markdown');
    assert.ok(htmlNote && htmlNote.content.includes('Core insight'));
    assert.ok(mdNote && mdNote.content.includes('Key takeaway'));
  } finally {
    service.close();
    removeDirSafe(dataDir);
  }
});

test('search_knowledge_base rerank: applies rerank when configured and degrades cleanly without secret leak when unconfigured/failing', async () => {
  const dataDir = createRunDir('rag-rerank');
  const service = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => false });
  const store = service.getLibraryStore();
  try {
    seedPaper(store, dataDir, { id: 'paper-r1', title: 'Rerank Test Paper One' });
    seedPaper(store, dataDir, { id: 'paper-r2', title: 'Rerank Test Paper Two' });

    const ragStore = createRagStore(service.appPaths, { skipOrphanStagingCleanup: true, deferVectorBackfill: true });
    try {
      ragStore.indexDocumentLexical({
        documentKey: 'paper-r1',
        sourceType: 'pdf-text',
        sourceSignature: 'sig-r1',
        title: 'Rerank Test Paper One',
        embeddingModelKey: 'lexical-only',
        embeddingDimension: 0,
        chunks: [{
          chunkId: 'chunk-r1',
          chunkIndex: 0,
          pageIndex: 0,
          text: 'Quantum attention architecture baseline mentions quantum attention repeatedly.',
        }],
      });
      ragStore.indexDocumentLexical({
        documentKey: 'paper-r2',
        sourceType: 'pdf-text',
        sourceSignature: 'sig-r2',
        title: 'Rerank Test Paper Two',
        embeddingModelKey: 'lexical-only',
        embeddingDimension: 0,
        chunks: [{
          chunkId: 'chunk-r2',
          chunkIndex: 0,
          pageIndex: 0,
          text: 'Quantum attention exact derivation theorem and experimental proof.',
        }],
      });
    } finally {
      ragStore.close();
    }

    // 1. rerank: true with NO config file -> graceful degradation, no crash
    const degradedNoConfig = await ragDomain.searchKnowledgeBase(service, {
      query: 'quantum attention',
      mode: 'keyword',
      limit: 5,
      rerank: true,
    });
    assert.equal(degradedNoConfig.results.length, 2);
    assert.equal(degradedNoConfig.rerank.requested, true);
    assert.equal(degradedNoConfig.rerank.applied, false);
    assert.equal(degradedNoConfig.rerank.degraded, true);
    assert.ok(degradedNoConfig.warning && degradedNoConfig.warning.includes('Rerank'));

    // 2. Write config with rerank endpoint + secret key; test successful HTTP rerank reordering
    const fakeSecret = 'sk-super-secret-rerank-token-987654321';
    fs.mkdirSync(path.dirname(service.appPaths.configPath), { recursive: true });
    fs.writeFileSync(
      service.appPaths.configPath,
      JSON.stringify({
        version: 2,
        settings: {
          rerankEnabled: true,
          rerankProvider: 'siliconflow',
          rerankBaseUrl: 'https://api.siliconflow.cn/v1/rerank',
          rerankModel: 'Qwen/Qwen3-Reranker-4B',
          rerankTopN: 5,
        },
        secrets: {
          rerankApiKey: fakeSecret,
        },
      }),
      'utf8',
    );

    const baseline = await ragDomain.searchKnowledgeBase(service, {
      query: 'quantum attention',
      mode: 'keyword',
      limit: 5,
      rerank: false,
    });
    assert.equal(baseline.rerank, undefined);
    const secondChunkBefore = baseline.results[1].chunkId;

    (service as any).rerankFetchImpl = async (_url: string, init: any) => {
      assert.equal(init.headers.Authorization, `Bearer ${fakeSecret}`);
      return new Response(
        JSON.stringify({
          results: [
            { index: 1, relevance_score: 0.99 },
            { index: 0, relevance_score: 0.12 },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const reranked = await ragDomain.searchKnowledgeBase(service, {
      query: 'quantum attention',
      mode: 'keyword',
      limit: 5,
      rerank: true,
    });
    assert.equal(reranked.rerank.applied, true);
    assert.equal(reranked.rerank.mode, 'http-api');
    assert.equal(reranked.rerank.degraded, false);
    assert.equal(reranked.results[0].chunkId, secondChunkBefore);
    assert.equal(reranked.results[0].rerankScore, 0.99);
    assert.equal(JSON.stringify(reranked).includes(fakeSecret), false);

    // 3. HTTP error echoing secret token must degrade cleanly AND strip secret from warning/reason
    (service as any).rerankFetchImpl = async () =>
      new Response(`Unauthorized for Bearer ${fakeSecret} at https://api.example.com/rerank?api_key=${fakeSecret}`, {
        status: 401,
      });

    const degradedError = await ragDomain.searchKnowledgeBase(service, {
      query: 'quantum attention',
      mode: 'keyword',
      limit: 5,
      rerank: true,
    });
    assert.equal(degradedError.rerank.applied, false);
    assert.equal(degradedError.rerank.degraded, true);
    assert.equal(degradedError.results.length, 2);
    const serialized = JSON.stringify(degradedError);
    assert.equal(serialized.includes(fakeSecret), false, 'secret token must never leak in degraded rerank response');
  } finally {
    service.close();
    removeDirSafe(dataDir);
  }
});
