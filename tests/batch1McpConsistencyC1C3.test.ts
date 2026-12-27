import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { createNoteStore } = require('../electron/backend/noteStore.cjs');
const { createRagStore } = require('../electron/backend/ragStore.cjs');
const { cleanupOrphanStaging, DEFAULT_ORPHAN_STAGING_MAX_AGE_MS } = require('../electron/backend/rag/indexing.cjs');
const { enqueueExternalNote, drainExternalQueues } = require('../electron/backend/noteEmbedding.cjs');
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { isSamePaperId } = require('../src/shared/paperIdentity.cjs');
const { TOOL_ANNOTATIONS } = require('../electron/mcp/mcpTools.cjs');
const { createMessageDispatcher, isWriteMessage } = require('../bin/paperquay-mcp.cjs');
const { buildEmbeddingModelKey } = require('../src/shared/embeddingConfig.cjs');

function makeTempDir(prefix: string) {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function cleanupDir(dir: string) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error: any) {
    console.warn(`cleanup skipped for ${dir}: ${error?.code ?? error}`);
  }
}

function createAppPaths(dataDir: string) {
  return {
    dataDir,
    configPath: path.join(dataDir, '.settings', 'paperquay.config.json'),
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
    notesDatabasePath: path.join(dataDir, 'paperquay-notes.sqlite'),
    ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite'),
  };
}

test('C1: native-library: prefixed notes, annotations, tags, and legacy RAG indexes interoperate with bare paperId across Desktop and MCP', async () => {
  const dataDir = makeTempDir('paperquay-c1-prefix-');
  const appPaths = createAppPaths(dataDir);

  try {
    // 1. Seed a library paper with bare id "paper-c1".
    const libraryStore = createLibraryStore(appPaths);
    const now = Date.now();
    libraryStore.savePaper({
      id: 'paper-c1',
      title: 'Tiltrotor Aeroacoustics Study',
      titleZh: '倾转旋翼气动声学研究',
      authors: [{ id: 'a1', name: 'Jane Doe' }],
      year: '2025',
      publication: 'Journal of Aircraft',
      itemType: 'journalArticle',
      keywords: ['tiltrotor', 'aeroacoustics'],
      categoryIds: [],
      tags: [],
      attachments: [],
      references: [],
      createdAt: now,
      updatedAt: now,
    });
    libraryStore.savePaper({
      id: 'paper-keep',
      title: 'Keep Paper',
      authors: [],
      itemType: 'journalArticle',
      keywords: [],
      categoryIds: [],
      tags: [],
      attachments: [],
      references: [],
      createdAt: now,
      updatedAt: now,
    });
    libraryStore.close();

    // 2. Desktop reader writes highlight, area annotation, standalone note, and linked note with `native-library:paper-c1`.
    const noteStore = createNoteStore(appPaths);
    noteStore.createNote({
      id: 'n-hl',
      paperId: 'native-library:paper-c1',
      type: 'highlight',
      title: 'Blade vortex highlight',
      content: 'Peak BVI noise occurs in descent.',
      excerpt: 'Peak BVI noise',
      tags: ['bvi', 'acoustics'],
      pdfLocation: { pageNumber: 2, bbox: [10, 20, 30, 40], highlightColor: 'yellow' },
    });
    noteStore.createNote({
      id: 'n-area',
      paperId: 'native-library:paper-c1',
      type: 'area',
      title: 'Rotor polar figure',
      content: 'Directivity lobes around 60 deg.',
      tags: ['acoustics'],
      pdfLocation: { pageNumber: 1, bbox: [5, 5, 50, 50] },
    });
    noteStore.createNote({
      id: 'n-standalone',
      paperId: 'native-library:paper-c1',
      type: 'standalone',
      title: 'Desktop Reading Summary',
      content: 'Hover figure of merit reaches 0.78 for the tiltrotor.',
      tags: ['hover'],
    });
    noteStore.createNote({
      id: 'n-linked',
      paperId: 'global-notes',
      linkedPaperId: 'native-library:paper-c1',
      type: 'standalone',
      title: 'Cross-paper synthesis',
      content: 'Compares tiltrotor hover efficiency with coaxial rotors.',
    });

    // Desktop noteStore queries also dual-match bare vs prefixed paperId,
    // and malformed empty-id prefix `native-library:` returns empty instead of all rows.
    assert.equal(noteStore.listNotes({ paperId: 'paper-c1' }).length, 3);
    assert.equal(noteStore.listNotes({ paperId: 'native-library:paper-c1' }).length, 3);
    assert.equal(noteStore.listNotes({ paperId: 'native-library:' }).length, 0);
    assert.equal(noteStore.listNotes({ linkedPaperId: 'paper-c1' }).length, 1);
    assert.equal(noteStore.listNotes({ linkedPaperId: 'native-library:' }).length, 0);
    assert.deepEqual(
      noteStore.listTags({ paperId: 'paper-c1' }).map((t: any) => [t.tag, t.count]),
      [['acoustics', 2], ['bvi', 1], ['hover', 1]],
    );
    assert.deepEqual(noteStore.listTags({ paperId: 'native-library:' }), []);
    noteStore.close();

    // 3. Seed legacy RAG index with `native-library:paper-c1` plus a separate paper and note index.
    mkdirSync(path.dirname(appPaths.configPath), { recursive: true });
    writeFileSync(
      appPaths.configPath,
      JSON.stringify({
        version: 1,
        settings: {
          embeddingBaseUrl: 'http://127.0.0.1:1/v1',
          embeddingModel: 'text-embedding-test',
          embeddingDimensions: 4,
        },
        secrets: {
          embeddingApiKey: 'sk-test-dummy',
        },
      }),
    );
    const embeddingModelKey = buildEmbeddingModelKey({
      baseUrl: 'http://127.0.0.1:1/v1',
      model: 'text-embedding-test',
      dimensions: 4,
    });
    const ragStore = createRagStore(appPaths);
    ragStore.indexDocument({
      documentKey: 'native-library:paper-c1',
      title: 'Tiltrotor Aeroacoustics Study',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-c1',
      embeddingModelKey,
      totalChunkCount: 2,
      chunks: [
        {
          chunkId: 'c1',
          chunkIndex: 0,
          pageIndex: 0,
          text: 'Tiltrotor blade-vortex interaction causes impulsive tonal noise.',
          sectionPath: ['1 Introduction'],
          embedding: [1, 0, 0, 0],
        },
        {
          chunkId: 'c2',
          chunkIndex: 1,
          pageIndex: 1,
          text: 'Equation (7) defines the acoustic pressure spectrum for rotor hover. abvqcd',
          sectionPath: ['2 Method', '2.1 Acoustic Model'],
          embedding: [0, 1, 0, 0],
        },
      ],
    });
    ragStore.indexDocument({
      documentKey: 'paper-keep',
      title: 'Keep Paper',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-keep',
      embeddingModelKey,
      totalChunkCount: 1,
      chunks: [
        { chunkId: 'k1', chunkIndex: 0, pageIndex: 0, text: 'Unrelated keep paper content.', embedding: [0, 0, 1, 0] },
      ],
    });
    ragStore.indexDocument({
      documentKey: 'note:n-standalone',
      title: 'Desktop Reading Summary',
      sourceType: 'note',
      sourceSignature: 'sig-note',
      embeddingModelKey,
      totalChunkCount: 1,
      chunks: [
        { chunkId: 'note:n-standalone:0', chunkIndex: 0, pageIndex: null, text: 'Note vector chunk', embedding: [0, 0, 0, 1] },
      ],
    });
    ragStore.close();

    const service = new PaperQuayKnowledgeService({
      dataDir,
      isAppRunning: () => false,
      embedFn: async () => [0, 1, 0, 0],
    });
    try {
      // paperExists accepts both bare and prefixed IDs, and rejects malformed empty prefix.
      assert.equal(service.paperExists('paper-c1'), true);
      assert.equal(service.paperExists('native-library:paper-c1'), true);
      assert.equal(service.paperExists('native-library:'), false);
      assert.equal(service.paperExists('missing-paper'), false);

      // list_annotations with bare paperId finds Desktop `native-library:` annotations.
      const annotations = service.listAnnotations({ paperId: 'paper-c1' });
      assert.equal(annotations.total, 2);
      assert.deepEqual(
        annotations.annotations.map((a: any) => a.noteId),
        ['n-area', 'n-hl'],
      );
      assert.equal(service.listAnnotations({ paperId: 'native-library:paper-c1' }).total, 2);

      // search_notes with bare paperId finds Desktop `native-library:` direct + linked notes;
      // malformed `native-library:` returns 0 rows.
      const searchedNotes = service.searchNotes({ paperId: 'paper-c1', query: 'tiltrotor', mode: 'keyword' });
      assert.equal(searchedNotes.total, 2);
      assert.deepEqual(
        new Set(searchedNotes.notes.map((n: any) => n.id)),
        new Set(['n-standalone', 'n-linked']),
      );
      assert.equal(service.searchNotes({ paperId: 'native-library:', mode: 'keyword' }).total, 0);
      assert.equal(service.getNotesStats({ paperId: 'native-library:' }).notes.total, 0);

      // list_note_tags with bare paperId finds Desktop `native-library:` tags; malformed returns empty.
      const tags = service.listNoteTags({ paperId: 'paper-c1' });
      assert.deepEqual(
        tags.tags.map((t: any) => [t.tag, t.count]),
        [['acoustics', 2], ['bvi', 1], ['hover', 1]],
      );
      assert.deepEqual(service.listNoteTags({ paperId: 'native-library:' }), { tags: [], total: 0 });

      // get_paper_outline reads hierarchical rag_nodes stored under `native-library:paper-c1`
      // (`1 Introduction`, `2 Method`, `2.1 Acoustic Model`).
      const outline = service.getPaperOutline({ paperId: 'paper-c1' });
      assert.equal(outline.source, 'rag');
      assert.equal(outline.total, 3);
      assert.deepEqual(
        outline.sections.map((section: any) => section.title),
        ['1 Introduction', '2 Method', '2.1 Acoustic Model'],
      );

      // get_paper_brief aggregates legacy RAG + Desktop notes + Desktop annotations.
      const brief = service.getPaperBrief({ paperId: 'paper-c1' });
      assert.equal(brief.knowledgeBase.indexed, true);
      assert.equal(brief.knowledgeBase.totalChunks, 2);
      assert.equal(brief.annotations.total, 2);
      assert.equal(brief.notes.total, 4);
      assert.equal(brief.notes.directCount, 3);
      assert.equal(brief.notes.linkedCount, 1);
      assert.equal(brief.outline.source, 'rag');

      // read_paper_content with bare paperId returns legacy `native-library:paper-c1` chunks.
      const content = service.readPaperContent({ paperId: 'paper-c1' });
      assert.equal(content.total, 2);
      assert.match(content.chunks[0].text, /blade-vortex/i);

      // search_knowledge_base scoped to bare paperId hits legacy `native-library:paper-c1` via FTS, exact, LIKE, and vector,
      // and canonicalizes output `paperId` to bare `paper-c1`.
      const kbFts = await service.searchKnowledgeBase({ query: 'blade-vortex', paperId: 'paper-c1', mode: 'keyword' });
      assert.equal(kbFts.total, 1);
      assert.equal(kbFts.results[0].chunkId, 'c1');
      assert.equal(kbFts.results[0].paperId, 'paper-c1');

      const kbExact = await service.searchKnowledgeBase({ query: 'Equation (7)', paperId: 'paper-c1', mode: 'keyword' });
      assert.ok(kbExact.results.some((r: any) => r.chunkId === 'c2' && r.paperId === 'paper-c1'));

      // 2-char lowercase substring inside a word bypasses FTS trigram & exact-signal to exercise LIKE fallback on legacy `native-library:paper-c1`.
      const kbLike = await service.searchKnowledgeBase({ query: 'vq', paperId: 'paper-c1', mode: 'keyword' });
      assert.equal(kbLike.total, 1);
      assert.equal(kbLike.results[0].chunkId, 'c2');
      assert.equal(kbLike.results[0].paperId, 'paper-c1');
      assert.deepEqual(kbLike.results[0].channels, ['like']);

      // Vector/hybrid path on legacy `native-library:paper-c1`.
      const kbHybrid = await service.searchKnowledgeBase({ query: 'hover acoustics', paperId: 'paper-c1', mode: 'hybrid' });
      assert.equal(kbHybrid.retrievalMode, 'hybrid');
      assert.ok(kbHybrid.results.length > 0);
      assert.equal(kbHybrid.results[0].paperId, 'paper-c1');
      assert.ok(kbHybrid.results.some((r: any) => r.channels.includes('vector')));

      // Malformed `native-library:` paperId filter returns empty (never leaks global chunks).
      const kbMalformed = await service.searchKnowledgeBase({ query: 'blade-vortex', paperId: 'native-library:', mode: 'keyword' });
      assert.equal(kbMalformed.total, 0);

      // Coexisting canonical `paper-c1` + legacy `native-library:paper-c1` for same source_type must deduplicate in read_paper_content.
      const ragStoreDup = createRagStore(appPaths, { skipOrphanStagingCleanup: true });
      ragStoreDup.indexDocument({
        documentKey: 'paper-c1',
        title: 'Tiltrotor Aeroacoustics Study',
        sourceType: 'mineru-markdown',
        sourceSignature: 'sig-c1-canonical',
        embeddingModelKey,
        totalChunkCount: 1,
        chunks: [
          {
            chunkId: 'c-canonical',
            chunkIndex: 0,
            pageIndex: 0,
            text: 'Canonical v2 chunk takes precedence without duplicate pages.',
            embedding: [1, 0, 0, 0],
          },
        ],
      });
      ragStoreDup.close();

      const dedupedContent = service.readPaperContent({ paperId: 'paper-c1' });
      assert.equal(dedupedContent.total, 1, 'read_paper_content must deduplicate canonical vs legacy indexes for the same source_type');
      assert.equal(dedupedContent.chunks[0].chunkId, 'c-canonical');

      // MCP create_note/update_note fail loudly on malformed `native-library:` instead of silently saving as `global-notes`.
      assert.throws(
        () => service.createNote({ title: 'Bad prefix', content: 'x', paperId: 'native-library:' }),
        (error: any) => error?.code === 'PAPER_NOT_FOUND',
      );

      // MCP create_note normalizes `native-library:paper-c1` to canonical `paper-c1`,
      // and Desktop reader ownership comparison (`isSamePaperId`) recognizes it as the open paper.
      const created = service.createNote({
        title: 'MCP Paper Card',
        content: 'Created via MCP with prefixed paperId.',
        paperId: 'native-library:paper-c1',
      });
      assert.equal(created.note.paperId, 'paper-c1');
      assert.throws(
        () => service.updateNote({ noteId: created.noteId, paperId: 'native-library:' }),
        (error: any) => error?.code === 'PAPER_NOT_FOUND',
      );
      assert.equal(isSamePaperId(created.note.paperId, 'native-library:paper-c1'), true);
      assert.equal(isSamePaperId('paper-keep', 'native-library:paper-c1'), false);
      assert.equal(isSamePaperId('global-notes', 'native-library:paper-c1'), false);

      // Verify useReaderNotes.ts uses isSamePaperId for note & anchor ownership checks.
      const hookSource = readFileSync(
        path.resolve('src/features/reader/hooks/useReaderNotes.ts'),
        'utf8',
      );
      assert.match(hookSource, /isSamePaperId\(note\.paperId,\s*currentDocument\.workspaceId\)/);
      assert.match(hookSource, /isSamePaperId\(targetWorkspaceId,\s*currentDocument\.workspaceId\)/);

      // delete_papers with bare paperId deletes legacy `native-library:paper-c1` RAG rows while keeping others.
      const deleted = service.deletePapers({ paperIds: ['paper-c1'] });
      assert.equal(deleted.total, 1);

      const ragDb = new DatabaseSync(appPaths.ragDatabasePath, { readOnly: true });
      try {
        const remainingC1 = Number(
          (ragDb.prepare("SELECT COUNT(*) AS n FROM rag_indexes WHERE document_key IN ('paper-c1', 'native-library:paper-c1')").get() as any).n,
        );
        const remainingChunksC1 = Number(
          (ragDb.prepare("SELECT COUNT(*) AS n FROM rag_chunks WHERE document_key IN ('paper-c1', 'native-library:paper-c1')").get() as any).n,
        );
        const remainingKeep = Number(
          (ragDb.prepare("SELECT COUNT(*) AS n FROM rag_indexes WHERE document_key = 'paper-keep'").get() as any).n,
        );
        const remainingNote = Number(
          (ragDb.prepare("SELECT COUNT(*) AS n FROM rag_indexes WHERE document_key = 'note:n-standalone'").get() as any).n,
        );
        assert.equal(remainingC1, 0, 'legacy native-library:paper-c1 index must be deleted');
        assert.equal(remainingChunksC1, 0, 'legacy native-library:paper-c1 chunks must be deleted');
        assert.equal(remainingKeep, 1, 'unrelated paper index must stay intact');
        assert.equal(remainingNote, 1, 'note index must stay intact');
      } finally {
        ragDb.close();
      }
    } finally {
      service.close();
    }
  } finally {
    cleanupDir(dataDir);
  }
});

test('C3: createRagStore(skipOrphanStagingCleanup) and cleanupOrphanStaging 1h time-window protect active Desktop staging', () => {
  const dataDir = makeTempDir('paperquay-c3-staging-');
  const appPaths = createAppPaths(dataDir);

  try {
    // 1. Seed a library paper to delete later, plus a fresh RAG store with active staging (no rag_indexes row yet).
    const libraryStore = createLibraryStore(appPaths);
    const now = Date.now();
    libraryStore.savePaper({
      id: 'paper-delete-me',
      title: 'Paper To Delete',
      authors: [],
      itemType: 'journalArticle',
      keywords: [],
      categoryIds: [],
      tags: [],
      attachments: [],
      references: [],
      createdAt: now,
      updatedAt: now,
    });
    libraryStore.close();

    const desktopRag = createRagStore(appPaths);
    desktopRag.prepareStagedRebuild({
      documentKey: 'paper-active-first-build',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-1',
      embeddingModelKey: 'model-a',
      extractorVersion: 'mineru-chunks-v6',
      totalChunkCount: 3,
    });
    desktopRag.stageEmbeddedChunks({
      documentKey: 'paper-active-first-build',
      sourceType: 'mineru-markdown',
      chunks: [
        { chunkId: 'c1', chunkIndex: 0, pageIndex: 0, text: 'chunk 1', embedding: [1, 0, 0, 0] },
      ],
    });
    desktopRag.close();

    // 2. MCP delete_papers opens createRagStore with skipOrphanStagingCleanup: true; active staging must survive.
    const service = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => false });
    try {
      service.deletePapers({ paperIds: ['paper-delete-me'] });
    } finally {
      service.close();
    }

    // 3. Even a regular createRagStore(appPaths) (default skipOrphanStagingCleanup: false) must preserve recent staging (< 1h).
    const reopenedDefault = createRagStore(appPaths);
    reopenedDefault.close();

    const db = new DatabaseSync(appPaths.ragDatabasePath);
    try {
      const countRows = (table: string, key: string) =>
        Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE document_key = ?`).get(key) as any).n);

      assert.equal(countRows('rag_index_staging', 'paper-active-first-build'), 1);
      assert.equal(countRows('rag_index_staging_meta', 'paper-active-first-build'), 1);

      // 4. Long-running build: started 70 minutes ago, but last chunk updated 10 seconds ago -> MUST STILL BE PRESERVED.
      const baseNow = Date.now();
      db.prepare(
        "UPDATE rag_index_staging_meta SET started_at = ? WHERE document_key = 'paper-active-first-build'",
      ).run(baseNow - DEFAULT_ORPHAN_STAGING_MAX_AGE_MS - 600_000);
      db.prepare(
        "UPDATE rag_index_staging SET updated_at = ? WHERE document_key = 'paper-active-first-build'",
      ).run(baseNow - 10_000);

      cleanupOrphanStaging(db, { nowMs: baseNow });
      assert.equal(countRows('rag_index_staging', 'paper-active-first-build'), 1, 'recently updated chunk must protect staging rows');
      assert.equal(countRows('rag_index_staging_meta', 'paper-active-first-build'), 1, 'recently updated chunk must protect staging meta');

      // 5. Truly stale orphan (both started_at and updated_at older than 1 hour) -> MUST BE CLEANED UP.
      db.prepare(
        "UPDATE rag_index_staging SET updated_at = ? WHERE document_key = 'paper-active-first-build'",
      ).run(baseNow - DEFAULT_ORPHAN_STAGING_MAX_AGE_MS - 60_000);

      cleanupOrphanStaging(db, { nowMs: baseNow });
      assert.equal(countRows('rag_index_staging', 'paper-active-first-build'), 0, 'stale orphan staging rows must be deleted');
      assert.equal(countRows('rag_index_staging_meta', 'paper-active-first-build'), 0, 'stale orphan staging meta must be deleted');
    } finally {
      db.close();
    }
  } finally {
    cleanupDir(dataDir);
  }
});

test('C3: drainExternalQueues and PaperQuayKnowledgeService.drainBackgroundWork await external note workers and enforce timeout', async () => {
  const dataDir = makeTempDir('paperquay-c3-drain-');
  const appPaths = createAppPaths(dataDir);

  try {
    // Configure dummy embedding settings so enqueueExternalNote accepts non-deleted notes.
    mkdirSync(path.dirname(appPaths.configPath), { recursive: true });
    writeFileSync(
      appPaths.configPath,
      JSON.stringify({
        settings: {
          embeddingBaseUrl: 'http://127.0.0.1:1/v1',
          embeddingModel: 'text-embedding-test',
        },
        secrets: {
          embeddingApiKey: 'sk-test-dummy',
        },
      }),
    );

    const noteStore = createNoteStore(appPaths);
    const note = noteStore.createNote({
      id: 'note-drain-1',
      title: 'Drain test',
      content: 'External note content',
    });
    noteStore.close();

    let receivedWorkerOptions: any = null;
    let indexedNoteId = '';
    let workerClosed = false;

    enqueueExternalNote(appPaths, note, {
      createWorkerStore: (_paths: any, opts: any) => {
        receivedWorkerOptions = opts;
        return {
          async indexNote(req: any) {
            await new Promise((resolve) => setTimeout(resolve, 60));
            indexedNoteId = req.note.id;
          },
          async removeNoteIndex() {},
          async close() {
            workerClosed = true;
          },
        };
      },
    });

    const service = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => false });
    try {
      const summary = await service.drainBackgroundWork({ timeoutMs: 2000 });
      assert.equal(summary.drained, true);
      assert.equal(summary.timedOut, false);
      assert.equal(summary.remaining, 0);
      assert.equal(receivedWorkerOptions?.skipOrphanStagingCleanup, true);
      assert.equal(indexedNoteId, 'note-drain-1');
      assert.equal(workerClosed, true);
    } finally {
      service.close();
    }

    // Timeout path: hung worker triggers timedOut=true and zero-budget close.
    let closeTimeoutArg: any = null;
    let releaseHungWorker!: () => void;
    const hungPromise = new Promise<void>((resolve) => {
      releaseHungWorker = resolve;
    });

    enqueueExternalNote(appPaths, note, {
      createWorkerStore: () => ({
        async indexNote() {
          await hungPromise;
        },
        async removeNoteIndex() {},
        async close(opts?: any) {
          closeTimeoutArg = opts;
          releaseHungWorker();
        },
      }),
    });

    const timedOutSummary = await drainExternalQueues({
      timeoutMs: 40,
      ragDatabasePath: appPaths.ragDatabasePath,
    });
    assert.equal(timedOutSummary.timedOut, true);
    assert.deepEqual(closeTimeoutArg, { timeoutMs: 0 });

    // Post-timeout recovery: immediately enqueuing another note on the same ragDatabasePath
    // must create a fresh queue and worker instead of attaching to the cancelled entry.
    let recoveredIndexedId = '';
    enqueueExternalNote(appPaths, note, {
      createWorkerStore: () => ({
        async indexNote(req: any) {
          recoveredIndexedId = req.note.id;
        },
        async removeNoteIndex() {},
        async close() {},
      }),
    });
    const recoveredSummary = await drainExternalQueues({
      timeoutMs: 2000,
      ragDatabasePath: appPaths.ragDatabasePath,
    });
    assert.equal(recoveredSummary.drained, true);
    assert.equal(recoveredSummary.timedOut, false);
    assert.equal(recoveredIndexedId, 'note-drain-1');
  } finally {
    cleanupDir(dataDir);
  }
});

test('C3: paperquay-mcp message dispatcher serializes writes while allowing concurrent reads and bounds hung drains', async () => {
  assert.equal(isWriteMessage({ method: 'tools/call', params: { name: 'create_note' } }, TOOL_ANNOTATIONS), true);
  assert.equal(isWriteMessage({ method: 'tools/call', params: { name: 'update_note' } }, TOOL_ANNOTATIONS), true);
  assert.equal(isWriteMessage({ method: 'tools/call', params: { name: 'search_papers' } }, TOOL_ANNOTATIONS), false);
  assert.equal(isWriteMessage({ method: 'initialize', params: {} }, TOOL_ANNOTATIONS), false);

  const events: string[] = [];
  let releaseWrite1!: () => void;
  const write1Gate = new Promise<void>((resolve) => { releaseWrite1 = resolve; });

  const dispatcher = createMessageDispatcher({
    service: {},
    sendResult: () => {},
    sendError: () => {},
    toolAnnotations: TOOL_ANNOTATIONS,
    handleMessage: async ({ message }: any) => {
      const label = `${message.params?.name}:${message.id}`;
      events.push(`start:${label}`);
      if (message.id === 1) {
        await write1Gate;
      } else if (message.id === 2) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      } else if (message.id === 3) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      events.push(`end:${label}`);
    },
  });

  const w1 = dispatcher.dispatch({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_note' } });
  const w2 = dispatcher.dispatch({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'update_note' } });
  const r3 = dispatcher.dispatch({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search_papers' } });

  // Read call completes concurrently even while write 1 is blocked; write 2 must not start yet.
  await r3;
  assert.ok(events.includes('start:create_note:1'));
  assert.ok(events.includes('end:search_papers:3'));
  assert.equal(events.includes('start:update_note:2'), false, 'second write must wait until first write finishes');

  // Bounded drain times out cleanly if a call is hung.
  const timedOutDrain = await dispatcher.drain({ timeoutMs: 30 });
  assert.equal(timedOutDrain.drained, false);
  assert.equal(timedOutDrain.timedOut, true);
  assert.equal(timedOutDrain.remaining, 2);

  releaseWrite1();
  await Promise.all([w1, w2]);
  const cleanDrain = await dispatcher.drain({ timeoutMs: 1000 });
  assert.equal(cleanDrain.drained, true);
  assert.equal(cleanDrain.timedOut, false);
  assert.equal(cleanDrain.remaining, 0);

  assert.ok(
    events.indexOf('end:create_note:1') < events.indexOf('start:update_note:2'),
    `writes must strictly serialize: ${JSON.stringify(events)}`,
  );
});

test('C3: paperquay-mcp stdio server flushes in-flight async JSON-RPC responses when stdin closes immediately', async () => {
  const dataDir = makeTempDir('paperquay-c3-stdio-');
  const appPaths = createAppPaths(dataDir);
  const scriptPath = path.resolve('bin/paperquay-mcp.cjs');

  try {
    const libraryStore = createLibraryStore(appPaths);
    const now = Date.now();
    libraryStore.savePaper({
      id: 'p-stdio',
      title: 'Stdio Shutdown Paper',
      authors: [],
      itemType: 'journalArticle',
      keywords: [],
      categoryIds: [],
      tags: [],
      attachments: [],
      references: [],
      createdAt: now,
      updatedAt: now,
    });
    libraryStore.close();

    const ragStore = createRagStore(appPaths);
    ragStore.indexDocument({
      documentKey: 'p-stdio',
      title: 'Stdio Shutdown Paper',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-stdio',
      embeddingModelKey: 'model-test',
      totalChunkCount: 1,
      chunks: [
        { chunkId: 's1', chunkIndex: 0, pageIndex: 0, text: 'Graceful shutdown prevents truncated replies.', embedding: [1, 0, 0, 0] },
      ],
    });
    ragStore.close();

    const child = spawn(process.execPath, [scriptPath, `--data-dir=${dataDir}`], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PAPERQUAY_MCP_EMBEDDING: 'off' },
    });

    let stdout = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });

    // Send both initialize and an async tools/call (search_knowledge_base) back-to-back,
    // then immediately close stdin (simulating a one-shot piped MCP client).
    const payload = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'search_knowledge_base',
          arguments: { query: 'Graceful shutdown', paperId: 'p-stdio', mode: 'keyword' },
        },
      }),
    ].join('\n') + '\n';

    child.stdin.end(payload);

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('paperquay-mcp did not exit within 10 seconds'));
      }, 10_000);
      child.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });

    assert.equal(exitCode, 0);
    const messages = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line));

    const initReply = messages.find((msg) => msg.id === 1);
    const searchReply = messages.find((msg) => msg.id === 2);
    assert.ok(initReply?.result?.serverInfo?.name, 'initialize response must be flushed before exit');
    assert.ok(searchReply?.result, 'async search_knowledge_base response must be flushed before exit');
    assert.equal(searchReply.result.isError, false);
    const parsedSearch = JSON.parse(searchReply.result.content[0].text);
    assert.equal(parsedSearch.total, 1);
    assert.equal(parsedSearch.results[0].chunkId, 's1');
  } finally {
    cleanupDir(dataDir);
  }
});
