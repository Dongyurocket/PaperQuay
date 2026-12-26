import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import AdmZip from 'adm-zip';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { readZipWithAdm } = require('../electron/backend/zipExtractor.cjs');
const {
  auditMineruCache,
  calibrateMineruProcessingStatuses,
  createMineruCacheCommands,
  reclaimMineruCache,
} = require('../electron/backend/mineruCacheCommands.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { createLibraryCommands } = require('../electron/backend/libraryCommands.cjs');
const { createStorageGovernanceCommands } = require('../electron/backend/storageGovernanceCommands.cjs');
const { createPaperRagLock } = require('../electron/backend/ragMembership.cjs');
const { handleRendererRestoreAck } = require('../electron/backend/backupImport.cjs');
const { createBackend } = require('../electron/backend.cjs');
const { validateIpcArgs, validateIpcResult } = require('../electron/ipcCommandRegistry.cjs');
const { RENDERER_ALLOWED_COMMANDS } = require('../electron/ipcAllowlist.cjs');
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
const { buildMineruCachePaths } = require('../src/shared/mineruCachePaths.cjs');

function createTempAppPaths(rootDir: string) {
  const dataDir = path.join(rootDir, 'PaperQuay');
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

function makePaperRecord(id: string, title: string, overrides: Record<string, any> = {}) {
  const ts = Date.now();
  return {
    id,
    title,
    titleZh: null,
    year: '2025',
    publication: 'Test Journal',
    doi: null,
    url: null,
    abstractText: null,
    itemType: 'journalArticle',
    tier: null,
    keywords: [],
    importedAt: ts,
    updatedAt: ts,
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
    ragEnabled: true,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. RAG-07 (D2): zipExtractor skips debug artifacts, keeps layout in memory, conditional middle.json
// ---------------------------------------------------------------------------

test('RAG-07 D2: readZipWithAdm skips debug/origin artifacts, keeps layout.json in memory, and omits middle.json when content_list_v2 is valid', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pq-b1-zip-d2-'));
  try {
    const validContentListV2 = JSON.stringify([[{ type: 'paragraph', content: { text: 'Hello' } }]]);
    const layoutJson = JSON.stringify({
      pdf_info: [
        { page_idx: 0, page_size: [595, 842], para_blocks: [] },
        { page_idx: 1, page_size: [595, 842], para_blocks: [] },
      ],
      _backend: 'vlm',
      _ocr_enable: false,
      _version_name: '3.5.0',
    });
    const middleJson = JSON.stringify({ pdf_info: [{ page_idx: 0, para_blocks: [] }] });

    const zipWithValidV2 = new AdmZip();
    zipWithValidV2.addFile('content_list_v2.json', Buffer.from(validContentListV2, 'utf8'));
    zipWithValidV2.addFile('middle.json', Buffer.from(middleJson, 'utf8'));
    zipWithValidV2.addFile('layout.json', Buffer.from(layoutJson, 'utf8'));
    zipWithValidV2.addFile('full.md', Buffer.from('# Title\n\n![](images/fig1.jpg)\n', 'utf8'));
    zipWithValidV2.addFile('images/fig1.jpg', Buffer.from([0xff, 0xd8, 0xff]));
    zipWithValidV2.addFile('abc_origin.pdf', Buffer.from('%PDF-1.7 origin'));
    zipWithValidV2.addFile('abc_layout.pdf', Buffer.from('%PDF-1.7 layout'));
    zipWithValidV2.addFile('abc_spans.pdf', Buffer.from('%PDF-1.7 spans'));
    zipWithValidV2.addFile('abc_model.json', Buffer.from('{"model":true}'));

    const extractValidDir = path.join(root, 'valid');
    const extracted = await readZipWithAdm(zipWithValidV2.toBuffer(), extractValidDir);

    assert.equal(extracted.contentJsonText, validContentListV2);
    assert.equal(extracted.middleJsonPath, null, 'middle.json must not be written when content_list_v2.json is valid');
    assert.equal(extracted.layoutJsonPath, null, 'layout.json must not be written to disk');
    assert.equal(extracted.mineruBackend, 'vlm');
    assert.equal(extracted.mineruOcrEnable, false);
    assert.equal(extracted.mineruVersion, '3.5.0');
    assert.equal(extracted.layoutPageCount, 2);
    assert.deepEqual(extracted.layoutPageSizes, [[595, 842], [595, 842]]);

    for (const omitted of ['abc_origin.pdf', 'abc_layout.pdf', 'abc_spans.pdf', 'abc_model.json', 'layout.json', 'middle.json']) {
      assert.equal(
        await fsp.stat(path.join(extractValidDir, omitted)).catch(() => null),
        null,
        `${omitted} must not be persisted on disk`,
      );
    }
    assert.ok(await fsp.stat(path.join(extractValidDir, 'content_list_v2.json')));
    assert.ok(await fsp.stat(path.join(extractValidDir, 'full.md')));
    assert.ok(await fsp.stat(path.join(extractValidDir, 'images', 'fig1.jpg')));

    // When BOTH content_list_v2.json and content_list.json are missing/corrupt, middle.json IS persisted.
    const zipCorruptV2 = new AdmZip();
    zipCorruptV2.addFile('content_list_v2.json', Buffer.from('{bad', 'utf8'));
    zipCorruptV2.addFile('middle.json', Buffer.from(middleJson, 'utf8'));
    zipCorruptV2.addFile('layout.json', Buffer.from(layoutJson, 'utf8'));

    const extractFallbackDir = path.join(root, 'fallback');
    const fallback = await readZipWithAdm(zipCorruptV2.toBuffer(), extractFallbackDir);
    assert.equal(fallback.middleJsonText, middleJson);
    assert.equal(fallback.middleJsonPath, path.join(extractFallbackDir, 'middle.json'));
    assert.equal(fallback.layoutJsonPath, null);
    assert.ok(await fsp.stat(path.join(extractFallbackDir, 'middle.json')));
    assert.equal(await fsp.stat(path.join(extractFallbackDir, 'layout.json')).catch(() => null), null);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. RAG-07 (D2): MinerU cache audit & reclaim strictly preserves active assets
// ---------------------------------------------------------------------------

test('RAG-07 D2: auditMineruCache & reclaimMineruCache reclaim redundant files & deleted caches while preserving active figures/translations/summaries/parse-edits', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pq-b1-mineru-reclaim-'));
  try {
    const cacheRoot = path.join(root, '.mineru-cache');
    const activePaper = makePaperRecord('paper-active', 'Active Rotor Paper');
    const activeDir = buildMineruCachePaths(cacheRoot, {
      workspaceId: 'native-library:paper-active',
      itemKey: 'paper-active',
      title: activePaper.title,
    }).directory;

    await fsp.mkdir(path.join(activeDir, 'images'), { recursive: true });
    await fsp.mkdir(path.join(activeDir, 'translations'), { recursive: true });
    await fsp.mkdir(path.join(activeDir, 'summaries'), { recursive: true });
    await fsp.mkdir(path.join(activeDir, 'parse-edits'), { recursive: true });

    await fsp.writeFile(
      path.join(activeDir, 'content_list_v2.json'),
      JSON.stringify([
        [{ type: 'image', content: { image_source: { path: 'images/active_v2.jpg' } } }],
        [{ type: 'table', content: { html: '<img src="images/table_img.png" />' } }],
      ]),
      'utf8',
    );
    await fsp.writeFile(path.join(activeDir, 'full.md'), 'See ![fig](images/md_only.jpg) and images/part_target.webp', 'utf8');
    await fsp.writeFile(path.join(activeDir, 'paper_reader_manifest.json'), JSON.stringify({ documentKey: 'paper-active' }), 'utf8');
    await fsp.writeFile(path.join(activeDir, 'translations', 'zh.json'), '{"ok":true}', 'utf8');
    await fsp.writeFile(path.join(activeDir, 'summaries', 'overview.json'), '{"summary":"keep"}', 'utf8');
    await fsp.writeFile(path.join(activeDir, 'parse-edits', 'edit.json'), '{"kept":true}', 'utf8');

    // Referenced images (MUST be preserved)
    await fsp.writeFile(path.join(activeDir, 'images', 'active_v2.jpg'), 'ref-v2');
    await fsp.writeFile(path.join(activeDir, 'images', 'table_img.png'), 'ref-table');
    await fsp.writeFile(path.join(activeDir, 'images', 'md_only.jpg'), 'ref-md');
    await fsp.writeFile(path.join(activeDir, 'images', 'part_1_part_target.webp'), 'ref-part');
    // Unreferenced image (SHOULD be reclaimed)
    await fsp.writeFile(path.join(activeDir, 'images', 'orphan_unused.jpg'), 'x'.repeat(2048));

    // Redundant debug PDFs & JSONs (SHOULD be reclaimed because content_list_v2.json is valid)
    await fsp.writeFile(path.join(activeDir, 'u1_origin.pdf'), 'o'.repeat(4096));
    await fsp.writeFile(path.join(activeDir, 'u1_layout.pdf'), 'l'.repeat(3000));
    await fsp.writeFile(path.join(activeDir, 'u1_spans.pdf'), 's'.repeat(2000));
    await fsp.writeFile(path.join(activeDir, 'u1_model.json'), 'm'.repeat(1500));
    await fsp.writeFile(path.join(activeDir, 'layout.json'), '{"pdf_info":[]}');
    await fsp.writeFile(path.join(activeDir, 'middle.json'), '{"pdf_info":[]}');

    // Deleted paper cache directory (SHOULD be reclaimed)
    const deletedDir = buildMineruCachePaths(cacheRoot, {
      workspaceId: 'native-library:paper-deleted',
      itemKey: 'paper-deleted',
      title: 'Deleted Paper',
    }).directory;
    await fsp.mkdir(deletedDir, { recursive: true });
    await fsp.writeFile(path.join(deletedDir, 'paper_reader_manifest.json'), JSON.stringify({ documentKey: 'paper-deleted' }), 'utf8');
    await fsp.writeFile(path.join(deletedDir, 'full.md'), '# deleted'.repeat(200), 'utf8');

    const audit = await auditMineruCache({ rootDir: cacheRoot, activePapers: [activePaper] });
    assert.equal(audit.scannedDirs, 2);
    assert.equal(audit.debugPdfs.count, 3);
    assert.equal(audit.debugPdfs.bytes, 4096 + 3000 + 2000);
    assert.equal(audit.redundantJson.count, 3); // u1_model.json + layout.json + middle.json
    assert.equal(audit.unreferencedImages.count, 1);
    assert.equal(audit.unreferencedImages.bytes, 2048);
    assert.equal(audit.deletedPaperCaches.count, 1);
    assert.ok(audit.activeKeptBytes > 0);
    assert.equal(audit.bytesByPaperId.get('paper-active')! > 0, true);

    // Dry-run leaves every file intact
    const dryRun = await reclaimMineruCache({
      rootDir: cacheRoot,
      activePapers: [activePaper],
      dryRun: true,
      actions: { debugPdfs: true, redundantJson: true, unreferencedImages: true, deletedPaperCaches: true },
    });
    assert.equal(dryRun.dryRun, true);
    assert.equal(dryRun.actions.mineruDebugPdfs.freedBytes, 0);
    assert.equal(dryRun.actions.mineruDebugPdfs.reclaimableBytes, 4096 + 3000 + 2000);
    assert.ok(await fsp.stat(path.join(activeDir, 'u1_origin.pdf')));
    assert.ok(await fsp.stat(deletedDir));

    // Real reclaim removes ONLY reclaimable artifacts & deleted paper dir
    const execRes = await reclaimMineruCache({
      rootDir: cacheRoot,
      activePapers: [activePaper],
      dryRun: false,
      actions: { debugPdfs: true, redundantJson: true, unreferencedImages: true, deletedPaperCaches: true },
    });
    assert.deepEqual(execRes.errors, []);
    assert.equal(execRes.actions.mineruDebugPdfs.freedBytes, 4096 + 3000 + 2000);
    assert.equal(execRes.actions.mineruUnreferencedImages.freedBytes, 2048);
    assert.equal(execRes.actions.mineruDeletedPaperCaches.itemCount, 1);

    // Verify deleted artifacts are gone
    for (const removed of ['u1_origin.pdf', 'u1_layout.pdf', 'u1_spans.pdf', 'u1_model.json', 'layout.json', 'middle.json', path.join('images', 'orphan_unused.jpg')]) {
      assert.equal(await fsp.stat(path.join(activeDir, removed)).catch(() => null), null, `${removed} should be removed`);
    }
    assert.equal(await fsp.stat(deletedDir).catch(() => null), null, 'deleted paper cache dir should be removed');

    // Verify active assets are strictly preserved
    for (const kept of [
      'content_list_v2.json',
      'full.md',
      'paper_reader_manifest.json',
      path.join('images', 'active_v2.jpg'),
      path.join('images', 'table_img.png'),
      path.join('images', 'md_only.jpg'),
      path.join('images', 'part_1_part_target.webp'),
      path.join('translations', 'zh.json'),
      path.join('summaries', 'overview.json'),
      path.join('parse-edits', 'edit.json'),
    ]) {
      assert.ok(await fsp.stat(path.join(activeDir, kept)), `${kept} must be strictly preserved`);
    }
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. RAG-08 (D3 paper_processing_status) + RAG-09 library PRAGMAs + RAG-04/07 delete lock
// ---------------------------------------------------------------------------

test('RAG-08/09/04/07: library PRAGMAs, paper_processing_status UPSERT/SQL filter/calibration, reparse sync, delete lock & cache cleanup', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pq-b1-status-db-'));
  const appPaths = createTempAppPaths(root);
  const store = createLibraryStore(appPaths);
  try {
    const db = store.getDatabase();

    // RAG-09 PRAGMAs
    assert.equal(Number(db.prepare('PRAGMA synchronous').get().synchronous), 1, 'synchronous=NORMAL (1)');
    assert.equal(Number(db.prepare('PRAGMA temp_store').get().temp_store), 2, 'temp_store=MEMORY (2)');
    assert.equal(Number(db.prepare('PRAGMA cache_size').get().cache_size), -32768, 'cache_size=-32768');

    // Insert 2 papers + child references (verify ADR-0001 UPSERT never cascades deletes)
    const p1 = makePaperRecord('paper-1', 'Parsed Paper');
    const p2 = makePaperRecord('paper-2', 'Missing Paper');
    store.savePaper(p1);
    store.savePaper(p2);
    store.saveReferences('paper-1', [{ title: 'Ref A', doi: '10.1000/a' }]);

    // Legacy 'available' normalization & UPSERT
    store.upsertPaperProcessingStatus({ paperId: 'paper-1', mineruStatus: 'available', mineruCacheDir: path.join(appPaths.mineruCacheDir, 'd1') });
    assert.equal(store.getPaper('paper-1').mineruStatus, 'parsed');
    assert.equal(store.getPaper('paper-2').mineruStatus, 'unknown');
    assert.equal(store.loadReferences('paper-1').length, 1, 'ADR-0001: UPSERT must preserve paper_references');

    // Put real MinerU cache on disk for paper-1 only, leave paper-2 absent, then calibrate
    const p1CacheDir = buildMineruCachePaths(appPaths.mineruCacheDir, {
      workspaceId: 'native-library:paper-1',
      itemKey: 'paper-1',
      title: p1.title,
    }).directory;
    await fsp.mkdir(p1CacheDir, { recursive: true });
    await fsp.writeFile(path.join(p1CacheDir, 'content_list_v2.json'), '[]', 'utf8');

    const cal = await calibrateMineruProcessingStatuses({ store, appPaths, force: true });
    assert.equal(cal.checked, 2);
    assert.equal(cal.parsed, 1);
    assert.equal(cal.missing, 1);
    assert.equal(cal.remainingUnknown, 0);

    // SQL query filtering by mineruStatus & mineruParsed
    const parsedQuery = store.queryPapers({ mineruStatus: 'parsed' });
    assert.deepEqual(parsedQuery.papers.map((p: any) => p.id), ['paper-1']);
    assert.equal(parsedQuery.papers[0].mineruStatus, 'parsed');

    const missingQuery = store.queryPapers({ mineruStatus: 'missing' });
    assert.deepEqual(missingQuery.papers.map((p: any) => p.id), ['paper-2']);

    const parsedBoolQuery = store.queryPapers({ mineruParsed: true });
    assert.deepEqual(parsedBoolQuery.papers.map((p: any) => p.id), ['paper-1']);

    // prepare_mineru_reparse & finish_mineru_cache_reparse sync paper_processing_status
    const mineruCmds = createMineruCacheCommands({
      appPaths,
      store,
      pathPolicy: {
        isReadAllowed: () => true,
        isWriteAllowed: () => true,
        isApprovedPath: () => true,
      },
    });
    await mineruCmds.prepare_mineru_reparse({ directory: p1CacheDir });
    assert.equal(store.getPaper('paper-1').mineruStatus, 'missing', 'prepare_mineru_reparse marks paper missing');
    await mineruCmds.finish_mineru_cache_reparse({ directory: p1CacheDir, success: false });
    assert.equal(store.getPaper('paper-1').mineruStatus, 'parsed', 'failed reparse restores outputs and marks paper parsed');

    // RAG-04 delete lock + RAG-07 cache dir cleanup
    const lock = createPaperRagLock();
    const events: string[] = [];
    const ragStoreMock = {
      available: true,
      async removeDocumentIndex({ documentKey }: { documentKey: string }) {
        events.push(`rag-remove-start:${documentKey}`);
        await new Promise((r) => setTimeout(r, 25));
        events.push(`rag-remove-end:${documentKey}`);
        return { removed: true };
      },
    };
    const libCmds = createLibraryCommands({
      appPaths,
      store,
      ragStore: ragStoreMock,
      withPaperRagLock: lock.withPaperRagLock,
    });

    // Start delete and concurrently queue a locked RAG write for paper-1 -> lock must serialize them!
    const deletePromise = libCmds.library_delete_paper({ request: { paperId: 'paper-1', deleteFiles: false } });
    const concurrentWritePromise = lock.withPaperRagLock('paper-1', async () => {
      events.push('concurrent-rag-write');
    });
    await Promise.all([deletePromise, concurrentWritePromise]);

    assert.deepEqual(events, [
      'rag-remove-start:paper-1',
      'rag-remove-end:paper-1',
      'concurrent-rag-write',
    ], 'delete + removeDocumentIndex must hold withPaperRagLock until both complete');

    // MinerU cache dir and paper_processing_status row must be cleaned up
    assert.equal(await fsp.stat(p1CacheDir).catch(() => null), null, 'deleted paper MinerU cache dir must be cleaned up');
    assert.equal(
      db.prepare('SELECT 1 FROM paper_processing_status WHERE paper_id = ?').get('paper-1'),
      undefined,
      'paper_processing_status row must be deleted with paper',
    );
  } finally {
    store.close();
    await fsp.rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. RAG-10: backupImport cleans up .settings/renderer-local-storage.json only after confirmed ack
// ---------------------------------------------------------------------------

test('RAG-10: handleRendererRestoreAck deletes .settings/renderer-local-storage.json after confirmed hydration and keeps fallback on mismatch', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pq-b1-backup-ack-'));
  const appPaths = createTempAppPaths(root);
  const settingsDir = path.join(appPaths.dataDir, '.settings');
  await fsp.mkdir(settingsDir, { recursive: true });
  const restorePath = path.join(settingsDir, 'renderer-restore.json');
  const localStorageFile = path.join(settingsDir, 'renderer-local-storage.json');
  await fsp.writeFile(restorePath, JSON.stringify({ restoreId: 'restore-ok-1', mode: 'import', state: {} }), 'utf8');
  await fsp.writeFile(localStorageFile, JSON.stringify({ 'paper-reader-settings-v3': '{}' }), 'utf8');

  try {
    // Mismatched restoreId must leave fallback intact
    const ignored = await handleRendererRestoreAck(appPaths, { restoreId: 'wrong-id' });
    assert.equal(ignored.ignored, true);
    assert.ok(await fsp.stat(localStorageFile), 'fallback must remain when ack is ignored');
    assert.ok(await fsp.stat(restorePath));

    // Confirmed restoreId removes both renderer-restore.json and renderer-local-storage.json
    const acked = await handleRendererRestoreAck(appPaths, { restoreId: 'restore-ok-1', failedKeys: [] });
    assert.equal(acked.ok, true);
    assert.equal(acked.ignored, false);
    assert.equal(await fsp.stat(restorePath).catch(() => null), null);
    assert.equal(
      await fsp.stat(localStorageFile).catch(() => null),
      null,
      '.settings/renderer-local-storage.json must be removed after confirmed restore hydration',
    );
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. RAG-04 & MCP-01: orphan RAG filter in searchKnowledgeBase & getLibraryOverview health metrics
// ---------------------------------------------------------------------------

test('RAG-04 & MCP-01: MCP searchKnowledgeBase filters deleted-paper orphans and getLibraryOverview reports orphanIndexes & storageHealth', async () => {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pq-b1-mcp-orphan-'));
  try {
    const libDb = new DatabaseSync(path.join(dataDir, 'paperquay-library.sqlite'));
    libDb.exec(`
      CREATE TABLE papers (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, title_zh TEXT, year TEXT, publication TEXT, doi TEXT,
        url TEXT, abstract_text TEXT, item_type TEXT, imported_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        last_read_at INTEGER, reading_progress REAL NOT NULL, is_favorite INTEGER NOT NULL, user_note TEXT,
        ai_summary TEXT, citation TEXT, source TEXT NOT NULL, sort_order INTEGER NOT NULL, rag_enabled INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE paper_categories (paper_id TEXT NOT NULL, category_id TEXT NOT NULL, sort_order INTEGER NOT NULL, PRIMARY KEY (paper_id, category_id));
      CREATE TABLE attachments (
        id TEXT PRIMARY KEY, paper_id TEXT NOT NULL, kind TEXT NOT NULL, original_path TEXT, stored_path TEXT NOT NULL,
        relative_path TEXT, file_name TEXT NOT NULL, mime_type TEXT NOT NULL, file_size INTEGER NOT NULL,
        content_hash TEXT, created_at INTEGER NOT NULL, missing INTEGER NOT NULL
      );
      CREATE TABLE pdf_attachment_bindings (attachment_id TEXT PRIMARY KEY, paper_id TEXT NOT NULL, asset_id TEXT NOT NULL, role TEXT NOT NULL);
      CREATE TABLE paper_processing_status (paper_id TEXT PRIMARY KEY, mineru_status TEXT NOT NULL DEFAULT 'unknown', mineru_cache_dir TEXT, updated_at INTEGER NOT NULL DEFAULT 0);
      INSERT INTO papers (id, title, imported_at, updated_at, reading_progress, is_favorite, source, sort_order, rag_enabled)
      VALUES
        ('paper-live', 'Active Rotor Aerodynamics', 1, 1, 0, 0, 'local', 0, 1),
        ('paper-paused', 'Paused Acoustic Study', 2, 2, 0, 0, 'local', 1, 0);
      INSERT INTO attachments (id, paper_id, kind, stored_path, file_name, mime_type, file_size, created_at, missing)
      VALUES
        ('att-1', 'paper-live', 'pdf', '/tmp/a.pdf', 'a.pdf', 'application/pdf', 100, 1, 0),
        ('att-2', 'paper-paused', 'pdf', '/tmp/b.pdf', 'b.pdf', 'application/pdf', 100, 1, 0);
      INSERT INTO pdf_attachment_bindings VALUES ('att-1', 'paper-live', 'asset-1', 'primary');
      INSERT INTO paper_processing_status VALUES ('paper-live', 'parsed', '/cache/live', 10);
    `);
    libDb.close();

    const ragDb = new DatabaseSync(path.join(dataDir, 'paperquay-rag.sqlite'));
    ragDb.exec(`
      CREATE TABLE rag_indexes (document_key TEXT NOT NULL, source_type TEXT NOT NULL, status TEXT NOT NULL, indexed_at INTEGER NOT NULL DEFAULT 1);
      CREATE TABLE rag_chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT, document_key TEXT NOT NULL, source_type TEXT NOT NULL,
        chunk_id TEXT NOT NULL, chunk_index INTEGER NOT NULL, page_index INTEGER, block_id TEXT, text TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE rag_chunks_fts USING fts5(text, content='rag_chunks', content_rowid='id', tokenize='unicode61');
      CREATE TRIGGER rag_chunks_ai AFTER INSERT ON rag_chunks BEGIN
        INSERT INTO rag_chunks_fts(rowid, text) VALUES (new.id, new.text);
      END;
      INSERT INTO rag_indexes VALUES
        ('paper-live', 'mineru-markdown', 'ready', 1),
        ('paper-live', 'pdf-text', 'ready', 1),
        ('paper-paused', 'mineru-markdown', 'ready', 1),
        ('paper-deleted-orphan', 'mineru-markdown', 'ready', 1),
        ('native-library:paper-deleted-orphan-2', 'pdf-text', 'failed', 1);
      INSERT INTO rag_chunks (document_key, source_type, chunk_id, chunk_index, page_index, block_id, text) VALUES
        ('paper-live', 'mineru-markdown', 'c-live', 0, 0, 'b-1', 'Rotor tip vortex aeroacoustics benchmark.'),
        ('paper-deleted-orphan', 'mineru-markdown', 'c-orphan', 0, 0, 'b-2', 'Rotor tip vortex orphan ghost evidence xyz987.');
    `);
    ragDb.close();

    const service = new PaperQuayKnowledgeService({ dataDir });

    // Orphan chunks must never leak in FTS, LIKE, or direct readPaperContent
    const searchAll = await service.searchKnowledgeBase({ query: 'Rotor tip vortex', mode: 'keyword' });
    assert.equal(searchAll.total, 1);
    assert.equal(searchAll.results[0].paperId, 'paper-live');

    const searchOrphanOnly = await service.searchKnowledgeBase({ query: 'xyz987', mode: 'keyword' });
    assert.equal(searchOrphanOnly.total, 0, 'orphan paper text must never appear in search results');

    const searchScopedOrphan = await service.searchKnowledgeBase({
      query: 'Rotor',
      paperId: 'paper-deleted-orphan',
      mode: 'keyword',
    });
    assert.equal(searchScopedOrphan.total, 0);

    const readOrphan = service.readPaperContent({ paperId: 'paper-deleted-orphan' });
    assert.equal(readOrphan.total, 0);

    // Overview counts exclude orphans and expose orphanIndexes + storageHealth
    const overview = service.getLibraryOverview();
    assert.equal(overview.knowledgeBase.available, true);
    assert.equal(overview.knowledgeBase.readyIndexes, 1, 'only active enabled paper-live counts');
    assert.equal(overview.knowledgeBase.failedIndexes, 0, 'orphan failed index must not inflate failedIndexes');
    assert.equal(overview.knowledgeBase.chunks, 1, 'orphan chunk must not inflate chunks');
    assert.equal(overview.knowledgeBase.orphanIndexes, 2, '2 distinct deleted-paper orphan indexes reported');
    assert.equal(overview.knowledgeBase.dualSourcePapers, 1);
    assert.ok(overview.knowledgeBase.databaseBytes > 0);

    assert.equal(overview.storageHealth.orphanRagIndexes, 2);
    assert.equal(overview.storageHealth.dualSourceRagPapers, 1);
    assert.equal(overview.storageHealth.pausedRagPapers, 1);
    assert.equal(overview.storageHealth.attachmentsCount, 2);
    assert.equal(overview.storageHealth.boundPdfAssetsCount, 1);
    assert.equal(overview.storageHealth.unboundAttachmentsCount, 1);
    assert.deepEqual(overview.storageHealth.mineruStatusSummary, { parsed: 1, missing: 0, unknown: 1 });
    assert.ok(overview.storageHealth.libraryDatabaseBytes > 0);
    assert.ok(overview.storageHealth.ragDatabaseBytes > 0);
  } finally {
    await fsp.rm(dataDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. FEAT-01: storage_audit_summary & storage_reclaim (ADR-0003 + IPC schema validation)
// ---------------------------------------------------------------------------

test('FEAT-01: storage_audit_summary & storage_reclaim honor ADR-0003 paused protection and validate via IPC registry', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pq-b1-storage-gov-'));
  const appPaths = createTempAppPaths(root);
  const store = createLibraryStore(appPaths);
  try {
    const pActive = makePaperRecord('paper-active', 'Active Paper');
    const pPaused = makePaperRecord('paper-paused', 'Paused Paper', { ragEnabled: false });
    store.saveImportedPaper(pActive, { ragEnabled: true });
    store.saveImportedPaper(pPaused, { ragEnabled: false });

    const activeCacheDir = buildMineruCachePaths(appPaths.mineruCacheDir, {
      workspaceId: 'native-library:paper-active',
      itemKey: 'paper-active',
      title: pActive.title,
    }).directory;
    await fsp.mkdir(activeCacheDir, { recursive: true });
    await fsp.writeFile(path.join(activeCacheDir, 'content_list_v2.json'), '[]', 'utf8');
    await fsp.writeFile(path.join(activeCacheDir, 'debug_origin.pdf'), 'p'.repeat(5000));

    const calls: Array<{ method: string; args: any }> = [];
    const mockRagStore = {
      available: true,
      storageStats(opts: any) {
        calls.push({ method: 'storageStats', args: opts });
        return {
          fileBytes: 100_000,
          walBytes: 4_000,
          totalBytes: 104_000,
          freelistBytes: 2_000,
          reclaimableBytes: 32_000,
          activeBytes: 40_000,
          pausedBytes: 30_000,
          pausedPaperCount: opts.pausedPaperIds.length,
          dualSourceBytes: 15_000,
          dualSourceCount: 1,
          orphanBytes: 10_000,
          orphanCount: 2,
          orphanPaperCount: 2,
          sparseHoleBytes: 5_000,
          sparseHoleRatio: 0.25,
          needsCompaction: true,
          vectorInfo: {
            dimensions: [4096],
            primaryDimension: 4096,
            quantization: 'float32',
            int8Supported: true,
            estimatedInt8SavingsBytes: 50_000,
            tables: [],
          },
          topPapers: [
            { paperId: 'paper-active', documentKey: 'paper-active', title: 'Active Paper', bytes: 40_000, ragBytes: 40_000, chunkCount: 20, sourceTypes: ['mineru-markdown', 'pdf-text'], hasDualSource: true, paused: false, orphan: false },
            { paperId: 'paper-paused', documentKey: 'paper-paused', title: 'Paused Paper', bytes: 30_000, ragBytes: 30_000, chunkCount: 10, sourceTypes: ['mineru-markdown', 'pdf-text'], hasDualSource: true, paused: true, orphan: false },
            { paperId: 'paper-orphan', documentKey: 'paper-orphan', title: 'Orphan', bytes: 10_000, ragBytes: 10_000, chunkCount: 5, sourceTypes: ['pdf-text'], hasDualSource: false, paused: false, orphan: true },
          ],
        };
      },
      pruneOrphanRagIndexes(opts: any) {
        calls.push({ method: 'pruneOrphanRagIndexes', args: opts });
        return {
          dryRun: opts.dryRun,
          orphanPaperIds: ['paper-orphan'],
          orphanDocumentKeys: ['paper-orphan'],
          prunedIndexCount: 2,
          prunedChunkCount: 5,
          estimatedReclaimableBytes: 10_000,
          freedBytes: opts.dryRun ? 0 : 10_000,
        };
      },
      reclaimSupersededPdfText(opts: any) {
        calls.push({ method: 'reclaimSupersededPdfText', args: opts });
        // Must receive pausedPaperIds so paused papers are strictly protected per ADR-0003!
        assert.deepEqual(opts.pausedPaperIds, ['paper-paused']);
        return {
          dryRun: opts.dryRun,
          reclaimedPapers: ['paper-active'],
          reclaimedCount: 1,
          reclaimedChunks: 8,
          estimatedReclaimableBytes: 15_000,
          freedBytes: opts.dryRun ? 0 : 15_000,
          skippedPausedPapers: ['paper-paused'],
          skippedPausedCount: 1,
        };
      },
      compactStorage(opts: any) {
        calls.push({ method: 'compactStorage', args: opts });
        return {
          dryRun: opts.dryRun,
          beforeBytes: 100_000,
          afterBytes: opts.dryRun ? 100_000 : 90_000,
          freedBytes: opts.dryRun ? 0 : 10_000,
          skipped: false,
          tables: [{ dimension: 4096, quantization: 'float32', skipped: false, rows: 30 }],
        };
      },
      migrateVectorQuantization(opts: any) {
        calls.push({ method: 'migrateVectorQuantization', args: opts });
        return {
          dryRun: opts.dryRun,
          targetQuantization: 'int8',
          migratedDimensions: [4096],
          skippedDimensions: [],
          migratedRows: 30,
          beforeBytes: 100_000,
          afterBytes: opts.dryRun ? 100_000 : 50_000,
          estimatedSavingsBytes: 50_000,
          freedBytes: opts.dryRun ? 0 : 50_000,
          tables: [],
        };
      },
    };

    const govCmds = createStorageGovernanceCommands({
      appPaths,
      store,
      ragStore: mockRagStore,
      pathPolicy: { isReadAllowed: () => true, isWriteAllowed: () => true, isApprovedPath: () => true },
    });

    // IPC allowlist & schema registration checks
    for (const cmd of ['storage_audit_summary', 'storage_reclaim', 'library_set_paper_mineru_status', 'library_calibrate_mineru_status']) {
      assert.equal(RENDERER_ALLOWED_COMMANDS.has(cmd), true, `${cmd} must be allowlisted`);
    }
    assert.equal(validateIpcArgs('storage_audit_summary', { topN: 10, includeTopPapers: true }), true);
    assert.throws(() => validateIpcArgs('storage_reclaim', {}), /args\.actions: required/);

    const audit = await govCmds.storage_audit_summary({ topN: 10, includeTopPapers: true });
    assert.equal(validateIpcResult('storage_audit_summary', audit), true);
    assert.equal(audit.pausedProtection.enforced, true);
    assert.equal(audit.pausedProtection.pausedPaperCount, 1);
    assert.equal(audit.pausedProtection.pausedRagBytes, 30_000);
    assert.equal(audit.rag.orphanCount, 2);
    assert.equal(audit.rag.dualSourceCount, 1);
    assert.equal(audit.rag.vectorInfo.primaryDimension, 4096);
    assert.equal(audit.mineru.debugPdfs.count, 1);
    assert.equal(audit.mineru.debugPdfs.bytes, 5000);
    assert.equal(audit.topPapers.length, 2, 'topPapers combines active papers (excludes orphan)');
    assert.equal(audit.topPapers[0].paperId, 'paper-active');
    assert.equal(audit.topPapers[0].ragBytes, 40_000);
    assert.ok(audit.topPapers[0].mineruBytes >= 5000);
    assert.equal(audit.topPapers[0].totalBytes, audit.topPapers[0].ragBytes + audit.topPapers[0].mineruBytes);

    // Dry-run reclaim
    const dryArgs = {
      dryRun: true,
      actions: {
        orphanRag: true,
        supersededPdfText: true,
        mineruDebugPdfs: true,
        compactRag: true,
      },
    };
    assert.equal(validateIpcArgs('storage_reclaim', dryArgs), true);
    const dryRes = await govCmds.storage_reclaim(dryArgs);
    assert.equal(validateIpcResult('storage_reclaim', dryRes), true);
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.totalFreedBytes, 0);
    assert.equal(dryRes.pausedProtection.skippedPausedPapers, 1);
    assert.equal(dryRes.actions.orphanRag.reclaimableBytes, 10_000);
    assert.equal(dryRes.actions.supersededPdfText.reclaimableBytes, 15_000);
    assert.equal(dryRes.actions.mineruDebugPdfs.reclaimableBytes, 5000);
    assert.ok(await fsp.stat(path.join(activeCacheDir, 'debug_origin.pdf')), 'dryRun must not delete debug PDF');

    // Execute reclaim
    const execRes = await govCmds.storage_reclaim({
      dryRun: false,
      actions: {
        orphanRag: true,
        supersededPdfText: true,
        mineruDebugPdfs: true,
        compactRag: true,
        quantizeInt8: true,
      },
    });
    assert.equal(validateIpcResult('storage_reclaim', execRes), true);
    assert.equal(execRes.dryRun, false);
    assert.deepEqual(execRes.errors, []);
    assert.equal(execRes.pausedProtection.skippedPausedPapers, 1);
    assert.equal(execRes.actions.mineruDebugPdfs.freedBytes, 5000);
    assert.equal(execRes.actions.quantizeInt8.freedBytes, 50_000);
    assert.equal(execRes.actions.compactRag.freedBytes, 10_000);
    assert.ok(execRes.auditAfter, 'real reclaim returns refreshed auditAfter');
    assert.equal(await fsp.stat(path.join(activeCacheDir, 'debug_origin.pdf')).catch(() => null), null);
  } finally {
    store.close();
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('createBackend wires storage_audit_summary, storage_reclaim, and paper_processing_status IPCs end-to-end', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pq-b1-backend-e2e-'));
  const prevInProcess = process.env.PAPERQUAY_RAG_INPROCESS;
  const prevDisableCal = process.env.PAPERQUAY_DISABLE_MINERU_CALIBRATION;
  process.env.PAPERQUAY_RAG_INPROCESS = '1';
  process.env.PAPERQUAY_DISABLE_MINERU_CALIBRATION = '1';
  const backend = createBackend({
    app: {
      isPackaged: false,
      getVersion: () => '0.0.0-test',
      getPath: () => root,
    },
    shutdownBackend: async () => undefined,
  });
  try {
    const summary = await backend.invoke('storage_audit_summary', { topN: 5 });
    assert.equal(summary.pausedProtection.enforced, true);
    assert.equal(Array.isArray(summary.topPapers), true);

    const dry = await backend.invoke('storage_reclaim', {
      dryRun: true,
      actions: { mineruDebugPdfs: true },
    });
    assert.equal(dry.dryRun, true);
    assert.deepEqual(dry.errors, []);

    const cal = await backend.invoke('library_calibrate_mineru_status', { limit: 10 });
    assert.equal(cal.checked, 0);
  } finally {
    if (prevInProcess === undefined) delete process.env.PAPERQUAY_RAG_INPROCESS;
    else process.env.PAPERQUAY_RAG_INPROCESS = prevInProcess;
    if (prevDisableCal === undefined) delete process.env.PAPERQUAY_DISABLE_MINERU_CALIBRATION;
    else process.env.PAPERQUAY_DISABLE_MINERU_CALIBRATION = prevDisableCal;
    await backend.shutdown({ timeoutMs: 1000 });
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});

test('RAG-08 migration: upgrades legacy paper_processing_status CHECK constraint so parsed status writes succeed', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'pq-b1-legacy-status-check-'));
  const appPaths = createTempAppPaths(root);
  const initStore = createLibraryStore(appPaths);
  initStore.saveImportedPaper(makePaperRecord('p-legacy', 'Legacy Check Paper'));
  initStore.close();

  const seedDb = new DatabaseSync(appPaths.libraryDatabasePath);
  seedDb.exec(`
    DROP TABLE paper_processing_status;
    CREATE TABLE paper_processing_status (
      paper_id TEXT PRIMARY KEY,
      mineru_status TEXT NOT NULL DEFAULT 'unknown'
        CHECK (mineru_status IN ('unknown', 'available', 'missing', 'error')),
      mineru_source_version TEXT NOT NULL DEFAULT '',
      mineru_checked_at INTEGER,
      updated_at INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (paper_id) REFERENCES papers(id) ON DELETE CASCADE
    );
    INSERT INTO paper_processing_status (paper_id, mineru_status, updated_at)
    VALUES ('p-legacy', 'available', 100);
    CREATE TRIGGER invalidate_mineru_status_after_attachment_update
    AFTER UPDATE OF kind, stored_path, relative_path, content_hash, missing ON attachments BEGIN
      INSERT INTO paper_processing_status (paper_id, mineru_status, mineru_source_version, updated_at)
      VALUES (NEW.paper_id, 'unknown', '', 0)
      ON CONFLICT(paper_id) DO UPDATE SET mineru_status='unknown', mineru_source_version='', mineru_checked_at=NULL;
    END;
  `);
  seedDb.close();

  const store = createLibraryStore(appPaths);
  try {
    assert.equal(store.getPaperProcessingStatus('p-legacy')?.mineruStatus, 'parsed');
    const updated = store.batchUpsertPaperProcessingStatuses([
      { paperId: 'p-legacy', mineruStatus: 'parsed', mineruCacheDir: '/cache/p-legacy', updatedAt: 200 },
    ]);
    assert.equal(updated, 1);
    assert.equal(store.getPaperProcessingStatus('p-legacy')?.mineruStatus, 'parsed');
    assert.equal(store.getPaperProcessingStatus('p-legacy')?.mineruCacheDir, '/cache/p-legacy');
  } finally {
    store.close();
    await fsp.rm(root, { recursive: true, force: true });
  }
});
