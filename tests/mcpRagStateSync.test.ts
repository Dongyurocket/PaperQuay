import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { createRagStore } = require('../electron/backend/ragStore.cjs');
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
const { MINERU_RAG_EXTRACTOR_VERSION } = require('../src/shared/ragIndexVersions.cjs');

function makeTempFixture(t: TestContext, prefix: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `pq-mcp-sync-${prefix}-`));
  const dataDir = path.join(root, 'PaperQuay');
  fs.mkdirSync(dataDir, { recursive: true });
  const appPaths = {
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
  const service = new PaperQuayKnowledgeService({
    dataDir,
    isAppRunning: () => false,
  });
  t.after(() => {
    try { service.close(); } catch {}
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch {}
  });
  return { root, dataDir, appPaths, service };
}

function makePaper(
  id: string,
  title: string,
  { attachments = [], ragEnabled = true }: { attachments?: Record<string, unknown>[]; ragEnabled?: boolean } = {},
) {
  const ts = Date.now();
  return {
    id,
    title,
    titleZh: null,
    year: '2025',
    publication: 'Test Venue',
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
    attachments,
    ragEnabled,
  };
}

function makePdfAttachment(id: string, filePath: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    kind: 'pdf',
    originalPath: filePath,
    storedPath: filePath,
    relativePath: null,
    language: null,
    fileName: path.basename(filePath),
    mimeType: 'application/pdf',
    fileSize: 128,
    contentHash: null,
    createdAt: Date.now(),
    missing: false,
    ownership: 'managed',
    ...overrides,
  };
}

function seedReadyRagIndex(
  ragDb: { prepare: (sql: string) => { run: (...args: unknown[]) => unknown }; exec: (sql: string) => void },
  documentKey: string,
  { sourceType = 'mineru-markdown', sourceRevision = 0 }: { sourceType?: string; sourceRevision?: number } = {},
) {
  const now = Date.now();
  ragDb.prepare(`
    INSERT INTO rag_indexes (
      document_key, source_type, title, source_signature, embedding_model_key,
      embedding_dimension, total_chunk_count, chunk_count, indexed_chunk_count,
      indexed_at, status, extractor_version
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?)
    ON CONFLICT(document_key, source_type) DO UPDATE SET status = 'ready'
  `).run(
    documentKey,
    sourceType,
    `Title ${documentKey}`,
    `sig-${documentKey}`,
    'openai:text-embedding-3-small',
    4,
    1,
    1,
    1,
    now,
    MINERU_RAG_EXTRACTOR_VERSION,
  );
  ragDb.prepare(`
    INSERT INTO rag_chunks (document_key, source_type, chunk_id, chunk_index, text)
    VALUES (?, ?, ?, 0, ?)
  `).run(documentKey, sourceType, `${documentKey}-c0`, `Committed evidence for ${documentKey}`);
  ragDb.exec('CREATE TABLE IF NOT EXISTS rag_pdf_sources(paper_id TEXT PRIMARY KEY, source_revision INTEGER NOT NULL)');
  ragDb.prepare(`
    INSERT INTO rag_pdf_sources (paper_id, source_revision) VALUES (?, ?)
    ON CONFLICT(paper_id) DO UPDATE SET source_revision = excluded.source_revision
  `).run(documentKey.replace(/^native-library:/, ''), sourceRevision);
}

function seedStagedRebuild(
  ragDb: { prepare: (sql: string) => { run: (...args: unknown[]) => unknown } },
  documentKey: string,
  sourceType = 'mineru-markdown',
) {
  const now = Date.now();
  ragDb.prepare(`
    INSERT INTO rag_index_staging_meta (
      document_key, source_type, source_signature, embedding_model_key,
      extractor_version, total_chunk_count, started_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(document_key, source_type) DO UPDATE SET started_at = excluded.started_at
  `).run(
    documentKey,
    sourceType,
    `next-sig-${documentKey}`,
    'openai:text-embedding-3-small',
    MINERU_RAG_EXTRACTOR_VERSION,
    2,
    now,
  );
  ragDb.prepare(`
    INSERT INTO rag_index_staging (
      document_key, source_type, chunk_id, chunk_index, page_index, text, embedding, updated_at
    ) VALUES (?, ?, ?, 0, 0, ?, ?, ?)
  `).run(
    documentKey,
    sourceType,
    `${documentKey}-staged-0`,
    `Staged text for ${documentKey}`,
    Buffer.from(new Float32Array([1, 0, 0, 0]).buffer),
    now,
  );
}

function countStagingRows(
  ragDb: { prepare: (sql: string) => { get: (...args: unknown[]) => { n: number } } },
  documentKey: string,
) {
  const bare = documentKey.replace(/^native-library:/, '');
  const keys = [bare, `native-library:${bare}`];
  const staging = ragDb.prepare(
    'SELECT COUNT(*) AS n FROM rag_index_staging WHERE document_key IN (?, ?)',
  ).get(...keys).n;
  const meta = ragDb.prepare(
    'SELECT COUNT(*) AS n FROM rag_index_staging_meta WHERE document_key IN (?, ?)',
  ).get(...keys).n;
  return { staging: Number(staging) || 0, meta: Number(meta) || 0 };
}

test('BE-M3: search_papers({ ragIndexStatus }) excludes paused, ambiguous, multi-PDF, excluded, and revision-mismatched papers', (t) => {
  const { dataDir, appPaths, service } = makeTempFixture(t, 'search-barrier');
  const store = createLibraryStore(appPaths);
  t.after(() => { try { store.close(); } catch {} });

  const pdfPath = (name: string) => {
    const file = path.join(dataDir, name);
    fs.writeFileSync(file, '%PDF-1.4\n%%EOF\n');
    return file;
  };

  store.saveImportedPaper(makePaper('p-ready', 'Ready Paper', {
    attachments: [makePdfAttachment('att-ready', pdfPath('ready.pdf'))],
  }), { ragEnabled: true });

  store.saveImportedPaper(makePaper('p-paused', 'Paused Paper', {
    attachments: [makePdfAttachment('att-paused', pdfPath('paused.pdf'))],
  }), { ragEnabled: true });

  store.saveImportedPaper(makePaper('p-ambig-status', 'Ambiguous Status Paper', {
    attachments: [makePdfAttachment('att-ambig-1', pdfPath('ambig1.pdf'))],
  }), { ragEnabled: true });

  store.saveImportedPaper(makePaper('p-ambig-multi', 'Multi Original PDF Paper', {
    attachments: [makePdfAttachment('att-multi-1', pdfPath('multi1.pdf'))],
  }), { ragEnabled: true });

  store.saveImportedPaper(makePaper('p-excluded', 'Excluded Paper', {
    attachments: [makePdfAttachment('att-excl', pdfPath('excl.pdf'))],
  }), { ragEnabled: false });

  store.saveImportedPaper(makePaper('p-rev-mismatch', 'Revision Mismatch Paper', {
    attachments: [makePdfAttachment('att-rev', pdfPath('rev.pdf'))],
  }), { ragEnabled: true });

  store.saveImportedPaper(makePaper('p-missing-primary', 'Removed Primary Paper', {
    attachments: [],
  }), { ragEnabled: true });

  const libDb = store.getDatabase();
  // p-paused: source_paused = 1 (e.g. PDF replaced, awaiting rebuild)
  libDb.prepare('UPDATE paper_pdf_sources SET source_revision = 1, source_paused = 1 WHERE paper_id = ?')
    .run('p-paused');
  // p-ambig-status: persisted ambiguous source_status
  libDb.prepare("UPDATE paper_pdf_sources SET source_status = 'ambiguous', primary_attachment_id = NULL, source_paused = 1 WHERE paper_id = ?")
    .run('p-ambig-status');
  // p-ambig-multi: >1 original PDF attachments in attachments table (even if source_status stayed 'single')
  libDb.prepare(`
    INSERT INTO attachments (id, paper_id, kind, original_path, stored_path, relative_path, language, file_name, mime_type, file_size, content_hash, created_at, missing)
    VALUES ('att-multi-2', 'p-ambig-multi', 'pdf', ?, ?, NULL, NULL, 'multi2.pdf', 'application/pdf', 128, NULL, ?, 0)
  `).run(pdfPath('multi2.pdf'), pdfPath('multi2.pdf'), Date.now());
  // p-rev-mismatch: unpaused, single primary, but source_revision advanced past rag_pdf_sources (0 -> 2)
  libDb.prepare('UPDATE paper_pdf_sources SET source_revision = 2, source_paused = 0 WHERE paper_id = ?')
    .run('p-rev-mismatch');
  // p-missing-primary: source_revision > 0 and primary_attachment_id IS NULL
  libDb.prepare("UPDATE paper_pdf_sources SET source_revision = 1, primary_attachment_id = NULL, source_paused = 0, source_status = 'missing' WHERE paper_id = ?")
    .run('p-missing-primary');

  // Seed 'ready' rag_indexes rows for EVERY paper so only source-barrier filtering can differentiate them.
  createRagStore(appPaths).close();
  const ragDb = new DatabaseSync(appPaths.ragDatabasePath);
  try {
    for (const id of [
      'p-ready',
      'p-paused',
      'p-ambig-status',
      'p-ambig-multi',
      'p-excluded',
      'p-rev-mismatch',
      'p-missing-primary',
    ]) {
      seedReadyRagIndex(ragDb, id, { sourceRevision: 0 });
    }
  } finally {
    ragDb.close();
  }

  // Only p-ready should match ragIndexStatus: 'ready'
  const readyRes = service.searchPapers({ ragIndexStatus: 'ready', limit: 50 });
  assert.deepEqual(
    readyRes.papers.map((p: { id: string }) => p.id),
    ['p-ready'],
    'paused, ambiguous, multi-PDF, excluded, missing-primary, and revision-mismatched papers must NOT appear as ready',
  );
  assert.equal(readyRes.papers[0].ragIndexStatus, 'ready');

  // Paused, ambiguous, multi-PDF, excluded, missing-primary must NOT match 'none' either;
  // only the unpaused revision-mismatched paper (whose stale index is hidden by barrier) resolves to 'none'.
  const noneRes = service.searchPapers({ ragIndexStatus: 'none', limit: 50 });
  assert.deepEqual(
    noneRes.papers.map((p: { id: string }) => p.id),
    ['p-rev-mismatch'],
    'only unpaused revision-mismatched paper should resolve to none; paused/ambiguous/excluded remain blocked',
  );

  // includeProcessingStatus: true reports accurate effective ragIndexStatus aligned with listRagIndexStatuses
  const allRes = service.searchPapers({ includeProcessingStatus: true, limit: 50 });
  const statusById = new Map(allRes.papers.map((p: { id: string; ragIndexStatus: string }) => [p.id, p.ragIndexStatus]));
  assert.equal(statusById.get('p-ready'), 'ready');
  assert.equal(statusById.get('p-paused'), 'paused');
  assert.equal(statusById.get('p-ambig-status'), 'ambiguous');
  assert.equal(statusById.get('p-ambig-multi'), 'ambiguous');
  assert.equal(statusById.get('p-excluded'), 'excluded');
  assert.equal(statusById.get('p-rev-mismatch'), 'none');
  assert.equal(statusById.get('p-missing-primary'), 'none');
});

test('BE-L3: set_papers_rag_enabled, update_paper, and batch_update_papers discard staged rebuilds on ragEnabled: false while preserving committed indexes', (t) => {
  const { appPaths, service } = makeTempFixture(t, 'staged-cleanup');
  const store = createLibraryStore(appPaths);
  t.after(() => { try { store.close(); } catch {} });

  for (const id of ['p-set', 'p-update', 'p-batch-off', 'p-batch-keep', 'p-enable']) {
    store.saveImportedPaper(makePaper(id, `Paper ${id}`), { ragEnabled: id !== 'p-enable' });
  }

  createRagStore(appPaths).close();
  const ragDb = new DatabaseSync(appPaths.ragDatabasePath);
  try {
    seedReadyRagIndex(ragDb, 'p-set');
    seedStagedRebuild(ragDb, 'p-set');
    seedStagedRebuild(ragDb, 'native-library:p-set', 'pdf-text');

    seedReadyRagIndex(ragDb, 'p-update');
    seedStagedRebuild(ragDb, 'p-update');

    seedReadyRagIndex(ragDb, 'p-batch-off');
    seedStagedRebuild(ragDb, 'p-batch-off');

    seedReadyRagIndex(ragDb, 'p-batch-keep');
    seedStagedRebuild(ragDb, 'p-batch-keep');

    seedReadyRagIndex(ragDb, 'p-enable');
    seedStagedRebuild(ragDb, 'p-enable');
  } finally {
    ragDb.close();
  }

  // 1. set_papers_rag_enabled(false) discards staged rebuild (bare + native-library:) and preserves committed index
  const setRes = service.setPapersRagEnabled({ paperIds: ['p-set'], ragEnabled: false });
  assert.equal(setRes.total, 1);
  assert.equal(setRes.updated[0].ragEnabled, false);

  // 2. update_paper({ ragEnabled: false }) discards staged rebuild and preserves committed index
  const updRes = service.updatePaper({ paperId: 'p-update', ragEnabled: false });
  assert.equal(updRes.paper.ragEnabled, false);

  // 3. batch_update_papers({ patch: { ragEnabled: false } }) discards ONLY for p-batch-off, not p-batch-keep
  const batchRes = service.batchUpdatePapers({
    items: [
      { paperId: 'p-batch-off', patch: { ragEnabled: false } },
      { paperId: 'p-batch-keep', patch: { title: 'Kept Paper Title' } },
    ],
  });
  assert.equal(batchRes.total, 2);

  // 4. set_papers_rag_enabled(true) does NOT discard staged rebuild
  const enableRes = service.setPapersRagEnabled({ paperIds: ['p-enable'], ragEnabled: true });
  assert.equal(enableRes.updated[0].ragEnabled, true);

  const verifyDb = new DatabaseSync(appPaths.ragDatabasePath, { readOnly: true });
  try {
    // All three newly excluded papers had their staged rebuilds cleared
    assert.deepEqual(countStagingRows(verifyDb, 'p-set'), { staging: 0, meta: 0 });
    assert.deepEqual(countStagingRows(verifyDb, 'p-update'), { staging: 0, meta: 0 });
    assert.deepEqual(countStagingRows(verifyDb, 'p-batch-off'), { staging: 0, meta: 0 });

    // Unaffected & newly enabled papers retain their staged rebuilds
    assert.deepEqual(countStagingRows(verifyDb, 'p-batch-keep'), { staging: 1, meta: 1 });
    assert.deepEqual(countStagingRows(verifyDb, 'p-enable'), { staging: 1, meta: 1 });

    // ADR-0003: committed rag_indexes & rag_chunks are strictly preserved for all excluded papers
    for (const id of ['p-set', 'p-update', 'p-batch-off']) {
      const idxCount = verifyDb.prepare('SELECT COUNT(*) AS n FROM rag_indexes WHERE document_key = ?').get(id).n;
      const chunkCount = verifyDb.prepare('SELECT COUNT(*) AS n FROM rag_chunks WHERE document_key = ?').get(id).n;
      assert.equal(Number(idxCount), 1, `committed rag_indexes must be preserved for ${id}`);
      assert.equal(Number(chunkCount), 1, `committed rag_chunks must be preserved for ${id}`);
    }
  } finally {
    verifyDb.close();
  }
});
