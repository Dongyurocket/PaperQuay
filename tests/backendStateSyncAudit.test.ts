import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { createLibraryCommands } = require('../electron/backend/libraryCommands.cjs');
const { createRagStore } = require('../electron/backend/ragStore.cjs');
const { createNoteStore } = require('../electron/backend/noteStore.cjs');
const { createQaRetrievalToolbox } = require('../electron/backend/qaRetrievalToolbox.cjs');
const { createLibraryMergeAndMissingRefs } = require('../electron/backend/libraryMergeAndMissingRefs.cjs');
const { createPaperRagLock, setLibraryRagMembership } = require('../electron/backend/ragMembership.cjs');
const { applyRagStatusFilter } = require('../electron/backend/libraryRagStatusFilter.cjs');
const { indexPapersBatch } = require('../electron/backend/rag/indexPipeline.cjs');
const { GRAPH_INVALIDATING_COMMANDS } = require('../electron/backend/graphSnapshotCache.cjs');
const { createCommandInvoker, RAG_STATUS_INVALIDATING_COMMANDS } = require('../electron/backend.cjs');
const { createLibraryAttachmentCommands } = require('../electron/backend/libraryAttachments.cjs');
const { defaultAttachmentAvailabilityCache } = require('../electron/backend/libraryAttachmentAvailability.cjs');
const { createRetainPdfIntegration } = require('../electron/backend/retainPdfIntegration.cjs');
const { MINERU_RAG_EXTRACTOR_VERSION } = require('../src/shared/ragIndexVersions.cjs');

function createTempAppPaths(prefix = 'paperquay-be-audit-') {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    dataDir,
    configPath: path.join(dataDir, '.settings', 'paperquay.config.json'),
    mineruCacheDir: path.join(dataDir, '.mineru-cache'),
    remotePdfDownloadDir: path.join(dataDir, '.downloads', 'pdfs'),
    libraryPath: path.join(dataDir, 'paperquay-library.json'),
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
    notesDatabasePath: path.join(dataDir, 'paperquay-notes.sqlite'),
    ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite'),
    screenshotDir: path.join(dataDir, '.screenshots'),
  };
}

function makePaper(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    title: `Paper ${id}`,
    titleZh: null,
    year: '2024',
    publication: 'Test Journal',
    doi: null,
    url: null,
    abstractText: null,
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

test('BE-H1: qaRetrievalToolbox trusts live SQLite over stale renderer knownPapers flags', async () => {
  const appPaths = createTempAppPaths('pq-be-h1-');
  const store = createLibraryStore(appPaths);
  const ragStore = createRagStore(appPaths, { deferVectorBackfill: true, deferFtsRebuild: true });
  let toolbox: ReturnType<typeof createQaRetrievalToolbox> | null = null;

  try {
    const pdfPath = path.join(appPaths.dataDir, 'paper-h1.pdf');
    fs.writeFileSync(pdfPath, '%PDF-1.4\n%%EOF\n');
    store.savePaper(makePaper('paper_h1', {
      attachments: [{
        id: 'att_h1',
        kind: 'pdf',
        storedPath: pdfPath,
        fileName: 'paper-h1.pdf',
        mimeType: 'application/pdf',
        fileSize: 16,
        contentHash: 'a'.repeat(64),
        createdAt: 1000,
        missing: false,
        ownership: 'managed',
      }],
    }));

    ragStore.indexDocument({
      documentKey: 'paper_h1',
      sourceType: 'pdf-text',
      title: 'Paper H1',
      sourceRevision: 0,
      sourceSignature: 'sig-h1',
      embeddingModelKey: 'model-test',
      totalChunkCount: 1,
      chunks: [{
        chunkId: 'c-1',
        chunkIndex: 0,
        pageIndex: 0,
        text: 'UniqueRotorAcousticsToken live sqlite evidence',
        embedding: [1, 0, 0, 0],
      }],
    });

    const staleRendererPaper = {
      paperId: 'paper_h1',
      documentKey: 'native-library:paper_h1',
      title: 'Paper H1',
      ragEnabled: false,
      sourcePaused: true,
      primaryAttachmentId: null,
      sourceStatus: 'ambiguous',
    };

    toolbox = createQaRetrievalToolbox({
      appPaths,
      store,
      ragStore,
      scopeMode: 'selected',
      allowedPaperIds: ['paper_h1'],
      papers: [staleRendererPaper],
    });

    const listed = await toolbox.execute('list_scope_papers', {});
    assert.deepEqual(listed.papers.map((p: { paperId: string }) => p.paperId), ['paper_h1']);

    const search = await toolbox.execute('search_evidence', {
      query: 'UniqueRotorAcousticsToken',
      mode: 'keyword',
    });
    assert.equal(search.error, undefined);
    assert.equal(search.evidence.length, 1);
    assert.equal(search.evidence[0].documentKey, 'paper_h1');

    // Mid-turn SQLite exclusion still immediately blocks the paper.
    store.setPapersRagEnabled(['paper_h1'], false);
    const denied = await toolbox.execute('read_paper_pages', { paperRef: 'P1', pageStart: 1 });
    assert.equal(denied.error, 'SCOPE_DENIED');
  } finally {
    await toolbox?.close?.();
    ragStore.close();
    store.close();
    fs.rmSync(appPaths.dataDir, { recursive: true, force: true });
  }
});

test('BE-H2: removeDocumentIndex respects sourceType and preserves sibling source chunks, docs, nodes, and vectors', () => {
  const appPaths = createTempAppPaths('pq-be-h2-');
  const ragStore = createRagStore(appPaths, { deferVectorBackfill: true, deferFtsRebuild: true });

  try {
    ragStore.indexDocument({
      documentKey: 'paper_h2',
      sourceType: 'mineru-markdown',
      title: 'Paper H2',
      sourceSignature: 'sig-mineru',
      embeddingModelKey: 'model-test',
      totalChunkCount: 1,
      chunks: [{
        chunkId: 'm-1',
        chunkIndex: 0,
        pageIndex: 0,
        text: 'MineruMarkdownToken preserved content',
        embedding: [1, 0, 0, 0],
      }],
    });
    ragStore.upsertDocumentStructure({
      documentKey: 'paper_h2',
      sourceType: 'mineru-markdown',
      pageCount: 10,
      totalChunkCount: 1,
      nodes: [{ nodeId: 'n-m1', title: 'Intro', level: 1, ordinal: 0, pageStart: 1, pageEnd: 2 }],
    });

    ragStore.indexDocument({
      documentKey: 'paper_h2',
      sourceType: 'pdf-text',
      title: 'Paper H2',
      sourceSignature: 'sig-pdf',
      embeddingModelKey: 'model-test',
      totalChunkCount: 1,
      chunks: [{
        chunkId: 'p-1',
        chunkIndex: 0,
        pageIndex: 0,
        text: 'PdfTextOnlyToken to remove',
        embedding: [0, 1, 0, 0],
      }],
    });
    ragStore.upsertDocumentStructure({
      documentKey: 'paper_h2',
      sourceType: 'pdf-text',
      pageCount: 10,
      totalChunkCount: 1,
      nodes: [{ nodeId: 'n-p1', title: 'Pdf Intro', level: 1, ordinal: 0, pageStart: 1, pageEnd: 2 }],
    });

    const partial = ragStore.removeDocumentIndex({ documentKey: 'paper_h2', sourceType: 'pdf-text' });
    assert.equal(partial.removed, true);
    assert.equal(ragStore.getDocumentIndexStatus({ documentKey: 'paper_h2', sourceType: 'pdf-text' }), null);
    assert.equal(ragStore.getDocumentIndexStatus({ documentKey: 'paper_h2', sourceType: 'mineru-markdown' })?.status, 'ready');
    assert.equal(ragStore.getDocumentStructureMeta({ documentKey: 'paper_h2', sourceType: 'pdf-text' }), null);
    assert.ok(ragStore.getDocumentStructureMeta({ documentKey: 'paper_h2', sourceType: 'mineru-markdown' }));

    const mineruHits = ragStore.retrieveKeywordChunks({ queryText: 'MineruMarkdownToken', topK: 5 });
    assert.equal(mineruHits.length, 1);
    const pdfHits = ragStore.retrieveKeywordChunks({ queryText: 'PdfTextOnlyToken', topK: 5 });
    assert.equal(pdfHits.length, 0);

    assert.equal(ragStore.removeDocumentIndex({ documentKey: 'paper_h2', sourceType: 'pdf-text' }).removed, false);
    assert.equal(ragStore.removeDocumentIndex({ documentKey: 'paper_h2' }).removed, true);
    assert.equal(ragStore.getDocumentIndexStatus({ documentKey: 'paper_h2', sourceType: 'mineru-markdown' }), null);
  } finally {
    ragStore.close();
    fs.rmSync(appPaths.dataDir, { recursive: true, force: true });
  }
});

test('BE-H3 & BE-L1: ragStatusCache invalidates immediately on membership/RAG mutations and storage_reclaim invalidates graph & ragStatus caches', async () => {
  assert.equal(GRAPH_INVALIDATING_COMMANDS.has('storage_reclaim'), true);
  assert.equal(RAG_STATUS_INVALIDATING_COMMANDS.has('storage_reclaim'), true);
  assert.equal(RAG_STATUS_INVALIDATING_COMMANDS.has('library_set_rag_membership'), true);

  const appPaths = createTempAppPaths('pq-be-h3-');
  const store = createLibraryStore(appPaths);
  const ragStore = createRagStore(appPaths, { deferVectorBackfill: true, deferFtsRebuild: true });

  try {
    store.savePaper(makePaper('paper_h3'));
    ragStore.indexDocument({
      documentKey: 'paper_h3',
      sourceType: 'mineru-markdown',
      title: 'Paper H3',
      sourceSignature: 'sig-h3',
      embeddingModelKey: 'model-test',
      extractorVersion: MINERU_RAG_EXTRACTOR_VERSION,
      totalChunkCount: 1,
      chunks: [{ chunkId: 'c-1', chunkIndex: 0, text: 'hello', embedding: [1, 0, 0, 0] }],
    });

    store.setPapersRagEnabled(['paper_h3'], false);
    const ragStatusCache: { at: number; statuses: unknown[] | null } = { at: 0, statuses: null };
    const invalidateRagStatusCache = () => {
      ragStatusCache.at = 0;
      ragStatusCache.statuses = null;
    };
    let graphInvalidated = 0;
    const lock = createPaperRagLock();
    const context = {
      appPaths,
      store,
      ragStore,
      ragStatusCache,
      invalidateRagStatusCache,
      graphSnapshotCache: { invalidate: () => { graphInvalidated += 1; } },
      withPaperRagLock: lock.withPaperRagLock,
    };
    const libCommands = createLibraryCommands(context);
    const commands = {
      ...libCommands,
      library_set_rag_membership: (args: unknown) => setLibraryRagMembership({
        store,
        ragStore,
        withPaperRagLock: lock.withPaperRagLock,
      }, args),
    };
    const invoke = createCommandInvoker(commands, context);

    const beforeToggle = await invoke('library_query_papers', { request: { ragStatus: 'ready' } });
    assert.deepEqual(beforeToggle.papers.map((p: { id: string }) => p.id), []);
    assert.ok(ragStatusCache.at > 0, 'ragStatusCache should be populated');

    const toggleRes = await invoke('library_set_rag_membership', {
      request: { paperIds: ['paper_h3'], enabled: true },
    });
    assert.equal(toggleRes.papers[0].enabled, true);
    assert.equal(ragStatusCache.statuses, null);
    assert.ok(graphInvalidated >= 1);

    const afterToggle = await invoke('library_query_papers', { request: { ragStatus: 'ready' } });
    assert.deepEqual(afterToggle.papers.map((p: { id: string }) => p.id), ['paper_h3']);
  } finally {
    ragStore.close();
    store.close();
    fs.rmSync(appPaths.dataDir, { recursive: true, force: true });
  }
});

test('BE-H4: mergeDuplicatePapers cleans duplicate RAG indexes and enqueues migrated notes for re-indexing', async () => {
  const appPaths = createTempAppPaths('pq-be-h4-');
  const store = createLibraryStore(appPaths);
  const noteStore = createNoteStore(appPaths);
  const ragStore = createRagStore(appPaths, { deferVectorBackfill: true, deferFtsRebuild: true });

  try {
    store.savePaper(makePaper('paper_primary', { title: 'Primary Paper' }));
    store.savePaper(makePaper('paper_dup', { title: 'Duplicate Paper' }));

    const note = noteStore.createNote({
      title: 'Note on Dup',
      paperId: 'paper_dup',
      linkedPaperId: 'paper_dup',
      content: 'Some content',
    });

    ragStore.indexDocument({
      documentKey: 'native-library:paper_dup',
      sourceType: 'pdf-text',
      title: 'Duplicate Paper',
      sourceSignature: 'sig-dup',
      embeddingModelKey: 'model-test',
      totalChunkCount: 1,
      chunks: [{ chunkId: 'd-1', chunkIndex: 0, text: 'DuplicateOrphanToken', embedding: [1, 0, 0, 0] }],
    });

    const enqueuedNoteIds: string[] = [];
    let graphInvalidations = 0;
    let ragStatusInvalidations = 0;
    const lock = createPaperRagLock();
    const merge = createLibraryMergeAndMissingRefs({
      store,
      appPaths,
      ragStore,
      graphSnapshotCache: { invalidate: () => { graphInvalidations += 1; } },
      invalidateRagStatusCache: () => { ragStatusInvalidations += 1; },
      noteIndexer: { enqueue: (entry: { id: string }) => enqueuedNoteIds.push(entry.id) },
      withPaperRagLock: lock.withPaperRagLock,
    });

    const result = await merge.mergeDuplicatePapers({
      primaryPaperId: 'paper_primary',
      duplicatePaperIds: ['paper_dup'],
    });

    assert.equal(result.mergedPaperId, 'paper_primary');
    assert.equal(result.preservedNotes, 1);
    assert.equal('migratedNoteIds' in result, false, 'result schema must remain exact');
    assert.deepEqual(enqueuedNoteIds, [note.id]);
    assert.equal(graphInvalidations, 1);
    assert.equal(ragStatusInvalidations, 1);
    assert.equal(ragStore.getDocumentIndexStatus({ documentKey: 'native-library:paper_dup', sourceType: 'pdf-text' }), null);
    assert.deepEqual(ragStore.retrieveKeywordChunks({ queryText: 'DuplicateOrphanToken', topK: 5 }), []);
  } finally {
    ragStore.close();
    noteStore.close();
    store.close();
    fs.rmSync(appPaths.dataDir, { recursive: true, force: true });
  }
});

test('BE-M1: setPapersRagEnabled bumps updated_at on actual change, preserves on no-op, and setLibraryRagMembership returns updatedAt', async () => {
  const appPaths = createTempAppPaths('pq-be-m1-');
  const store = createLibraryStore(appPaths);

  try {
    store.savePaper(makePaper('paper_m1', { updatedAt: 5000 }));
    const initial = store.getPaper('paper_m1');
    assert.equal(initial.ragEnabled, true);
    assert.equal(initial.updatedAt, 5000);

    // Idempotent no-op (true -> true) must not churn updatedAt.
    store.setPapersRagEnabled(['paper_m1'], true);
    assert.equal(store.getPaper('paper_m1').updatedAt, 5000);

    const lock = createPaperRagLock();
    const excluded = await setLibraryRagMembership({
      store,
      withPaperRagLock: lock.withPaperRagLock,
    }, { request: { paperIds: ['paper_m1'], enabled: false } });
    const afterDisable = store.getPaper('paper_m1');
    assert.equal(afterDisable.ragEnabled, false);
    assert.ok(afterDisable.updatedAt > 5000);
    assert.equal(excluded.papers[0].updatedAt, afterDisable.updatedAt);

    // Stale expectedUpdatedAt (5000) must now be rejected with PAPER_CONFLICT.
    assert.throws(
      () => store.applyPaperChange({
        paperId: 'paper_m1',
        expectedUpdatedAt: 5000,
        requireVersion: true,
        ragEnabled: true,
      }),
      (error: { code?: string }) => error?.code === 'PAPER_CONFLICT',
    );
  } finally {
    store.close();
    fs.rmSync(appPaths.dataDir, { recursive: true, force: true });
  }
});

test('BE-M2: applyRagStatusFilter canonicalizes native-library: keys and ignores note rows', () => {
  const result = applyRagStatusFilter(
    { ragStatus: 'ready' },
    {
      papers: [
        { id: 'paper_prefixed', ragEnabled: true },
        { id: 'paper_note_only', ragEnabled: true },
      ],
      statuses: [
        {
          documentKey: 'native-library:paper_prefixed',
          sourceType: 'mineru-markdown',
          status: 'ready',
          embeddingModelKey: 'model-a',
          extractorVersion: MINERU_RAG_EXTRACTOR_VERSION,
        },
        {
          documentKey: 'paper_note_only',
          sourceType: 'note',
          status: 'ready',
          embeddingModelKey: 'model-a',
        },
      ],
      ragAvailable: true,
      embeddingModelKey: 'model-a',
    },
  );
  assert.deepEqual(result.paperIds, ['paper_prefixed']);
});

test('BE-M4: indexPapersBatch with enableBeforeIndex=true does not flip rag_enabled=1 when preflight skips', async () => {
  const appPaths = createTempAppPaths('pq-be-m4-');
  const store = createLibraryStore(appPaths);

  try {
    store.savePaper(makePaper('paper_m4_rev'));
    store.savePaper(makePaper('paper_m4_nopdf'));
    store.setPapersRagEnabled(['paper_m4_rev', 'paper_m4_nopdf'], false);

    const revSkip = await indexPapersBatch({
      appPaths,
      libraryStore: store,
      paperIds: ['paper_m4_rev'],
      indexMode: 'lexical',
      enableBeforeIndex: true,
      expectedSourceRevision: 99,
    });
    assert.equal(revSkip.results[0].status, 'skipped');
    assert.equal(revSkip.results[0].reason, 'SOURCE_REVISION_MISMATCH');
    assert.equal(revSkip.results[0].ragEnabledChanged, false);
    assert.equal(store.getPaper('paper_m4_rev').ragEnabled, false);

    const noPdfSkip = await indexPapersBatch({
      appPaths,
      libraryStore: store,
      paperIds: ['paper_m4_nopdf'],
      indexMode: 'lexical',
      enableBeforeIndex: true,
    });
    assert.equal(noPdfSkip.results[0].status, 'skipped');
    assert.equal(noPdfSkip.results[0].reason, 'NO_PRIMARY_PDF');
    assert.equal(noPdfSkip.results[0].ragEnabledChanged, false);
    assert.equal(store.getPaper('paper_m4_nopdf').ragEnabled, false);
  } finally {
    store.close();
    fs.rmSync(appPaths.dataDir, { recursive: true, force: true });
  }
});

test('BE-M5: retainPdfIntegration invalidates attachment availability cache after persisting translated PDF', async () => {
  const appPaths = createTempAppPaths('pq-be-m5-');
  const store = createLibraryStore(appPaths);
  const sbsPdf = Buffer.from(`%PDF-1.4\n%${'a'.repeat(1200)}\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n`);
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': String(sbsPdf.length) });
    res.end(sbsPdf);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const apiBase = `http://127.0.0.1:${address.port}`;

  try {
    const storageDir = path.join(appPaths.dataDir, 'paperquay-data');
    fs.mkdirSync(storageDir, { recursive: true });
    const origPath = path.join(storageDir, 'orig.pdf');
    fs.writeFileSync(origPath, '%PDF-1.4\n%%EOF\n');

    store.savePaper(makePaper('paper_m5', {
      attachments: [{
        id: 'att_orig_m5',
        kind: 'pdf',
        storedPath: origPath,
        relativePath: 'orig.pdf',
        fileName: 'orig.pdf',
        mimeType: 'application/pdf',
        fileSize: 16,
        contentHash: 'c'.repeat(64),
        createdAt: 1000,
        missing: false,
        ownership: 'managed',
      }],
    }));

    const probeTarget = path.join(storageDir, 'probe-target-m5.pdf');
    assert.equal(await defaultAttachmentAvailabilityCache.readState(probeTarget), 'missing');
    assert.equal(defaultAttachmentAvailabilityCache.peekState(probeTarget), 'missing');

    const jobsFile = path.join(appPaths.dataDir, '.retainpdf-jobs.json');
    fs.writeFileSync(jobsFile, JSON.stringify({
      version: 1,
      jobs: [{
        paperId: 'paper_m5',
        jobId: 'job-m5-001',
        status: 'attached',
        stage: 'finished',
        sourceRevision: 0,
        sourceAttachmentId: 'att_orig_m5',
        apiBase,
        updatedAt: Date.now(),
      }],
    }));

    const commands = createRetainPdfIntegration({
      appPaths,
      store,
      ensureFn: async () => ({ running: true, apiBase }),
    });

    await commands.retainpdf_download_side_by_side({ paperId: 'paper_m5' });
    assert.equal(
      defaultAttachmentAvailabilityCache.peekState(probeTarget),
      null,
      'attachment availability cache must be invalidated after RetainPDF persists attachment',
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    fs.rmSync(appPaths.dataDir, { recursive: true, force: true });
  }
});

test('BE-L2: library_remove_attachment persists via applyPaperChange and returns fresh DB paper snapshot', async () => {
  const appPaths = createTempAppPaths('pq-be-l2-');
  const store = createLibraryStore(appPaths);

  try {
    const storageDir = path.join(appPaths.dataDir, 'paperquay-data');
    fs.mkdirSync(storageDir, { recursive: true });
    const trPath = path.join(storageDir, 'paper-l2-zh.pdf');
    fs.writeFileSync(trPath, '%PDF-1.4\n%%EOF\n');

    store.savePaper(makePaper('paper_l2', {
      attachments: [{
        id: 'att_tr',
        kind: 'translated-pdf',
        storedPath: trPath,
        relativePath: 'paper-l2-zh.pdf',
        language: 'zh-CN',
        fileName: 'paper-l2-zh.pdf',
        mimeType: 'application/pdf',
        fileSize: 16,
        contentHash: 'b'.repeat(64),
        createdAt: 1000,
        missing: false,
        ownership: 'managed',
      }],
    }));

    assert.equal(await defaultAttachmentAvailabilityCache.readState(trPath), 'available');

    const commands = createLibraryAttachmentCommands({ appPaths, store });
    const beforeUpdatedAt = store.getPaper('paper_l2').updatedAt;
    const returned = await commands.library_remove_attachment({
      request: { attachmentId: 'att_tr', deleteFile: true },
    });

    assert.equal(returned.attachments.length, 0);
    assert.ok(returned.updatedAt > beforeUpdatedAt);
    assert.equal(returned.updatedAt, store.getPaper('paper_l2').updatedAt);
    assert.equal(defaultAttachmentAvailabilityCache.peekState(trPath), null);
  } finally {
    store.close();
    fs.rmSync(appPaths.dataDir, { recursive: true, force: true });
  }
});
