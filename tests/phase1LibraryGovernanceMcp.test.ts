import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { paperToBibtexEntry } from '../src/utils/bibtex.ts';
import type { LiteraturePaper } from '../src/types/library.ts';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { createLibraryCommands } = require('../electron/backend/libraryCommands.cjs');
const { createNoteStore } = require('../electron/backend/noteStore.cjs');
const { createPaperRagLock, setCategoryRagMembership } = require('../electron/backend/ragMembership.cjs');
const { normalizePaperYear } = require('../electron/backend/metadataValidation.cjs');
const { buildImportedPaperRecord } = require('../electron/shared/libraryDomain.cjs');
const { buildZoteroItemMetadata } = require('../src/shared/zoteroItemMetadata.cjs');
const { formatBibtex } = require('../electron/mcp/citationFormat.cjs');
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');

function makeAppPaths(dataDir: string) {
  return {
    dataDir,
    configPath: path.join(dataDir, '.settings', 'paperquay.config.json'),
    libraryPath: path.join(dataDir, 'paperquay-library.json'),
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
    notesDatabasePath: path.join(dataDir, 'paperquay-notes.sqlite'),
    ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite'),
    mineruCacheDir: path.join(dataDir, '.mineru-cache'),
    remotePdfDownloadDir: path.join(dataDir, '.downloads', 'pdfs'),
    screenshotDir: path.join(dataDir, '.screenshots'),
  };
}

function makePaper(id: string, overrides: Partial<LiteraturePaper> = {}): LiteraturePaper {
  return {
    id,
    title: `Paper ${id}`,
    titleZh: null,
    year: '2024',
    publication: 'Journal of Aerodynamics',
    doi: `10.1000/${id}`,
    url: null,
    abstractText: 'Abstract text.',
    itemType: 'journalArticle',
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
    authors: [{ id: `auth-${id}`, name: 'Alice Smith', givenName: 'Alice', familyName: 'Smith', affiliation: 'MIT', orcid: null, sortOrder: 0 }],
    tags: [],
    categoryIds: [],
    attachments: [],
    ragEnabled: true,
    ...overrides,
  };
}

function cleanup(dir: string) {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

test('A5: normalizePaperYear cleans float/date/Chinese formats and DB startup normalizes legacy .0 rows', () => {
  assert.equal(normalizePaperYear(2024), '2024');
  assert.equal(normalizePaperYear(2024.0), '2024');
  assert.equal(normalizePaperYear(' 2024.0 '), '2024');
  assert.equal(normalizePaperYear('2024-05-01'), '2024');
  assert.equal(normalizePaperYear('2024年'), '2024');
  assert.equal(normalizePaperYear('2024年5月'), '2024');
  assert.equal(normalizePaperYear('2024.5'), null);
  assert.equal(normalizePaperYear('999'), null);
  assert.equal(normalizePaperYear('2200'), null);
  assert.equal(normalizePaperYear('未知年份'), null);
  assert.equal(normalizePaperYear(''), null);

  assert.equal(buildZoteroItemMetadata({ title: 'T', year: '2023.0' }).year, '2023');
  assert.equal(buildZoteroItemMetadata({ title: 'T', year: '2023-08-12' }).year, '2023');

  const dir = mkdtempSync(path.join(tmpdir(), 'pq-p1-year-'));
  const appPaths = makeAppPaths(dir);
  let store: any = null;
  try {
    store = createLibraryStore(appPaths);
    store.savePaper(makePaper('p-float', { year: '2024.0' }));
    store.close();
    store = null;

    // Reopen triggers idempotent startup year cleanup.
    store = createLibraryStore(appPaths);
    const fixed = store.getPaper('p-float');
    assert.equal(fixed.year, '2024');

    const queried = store.queryPapers({ yearFrom: 2024, yearTo: 2024 });
    assert.deepEqual(queried.papers.map((p: any) => p.id), ['p-float']);
  } finally {
    store?.close();
    cleanup(dir);
  }
});

test('A5: Chinese title mirrors titleZh on import and BibTeX avoids duplicating identical titleZh', () => {
  const imported = buildImportedPaperRecord({
    paperId: 'paper-zh',
    attachmentId: 'att-zh',
    metadata: { title: '倾转旋翼气动噪声优化方法研究', year: '2025.0' },
    source: 'local',
    sortOrder: 0,
    categoryIds: [],
    attachment: { fileName: 'rotor.pdf', storedPath: '/tmp/rotor.pdf', fileSize: 10, contentHash: 'h' },
  });
  assert.equal(imported.titleZh, '倾转旋翼气动噪声优化方法研究');
  assert.equal(imported.year, '2025');

  const importedEn = buildImportedPaperRecord({
    paperId: 'paper-en',
    attachmentId: 'att-en',
    metadata: { title: 'Tiltrotor Aeroacoustics', year: 2024 },
    source: 'local',
    sortOrder: 1,
    categoryIds: [],
    attachment: { fileName: 'en.pdf', storedPath: '/tmp/en.pdf', fileSize: 10, contentHash: 'h2' },
  });
  assert.equal(importedEn.titleZh, null);

  const bibDesktopSame = paperToBibtexEntry(makePaper('zh', { title: '倾转旋翼气动噪声', titleZh: '倾转旋翼气动噪声' }));
  assert.doesNotMatch(bibDesktopSame, /\bnote\s*=/);
  const bibDesktopDiff = paperToBibtexEntry(makePaper('en', { title: 'Tiltrotor Noise', titleZh: '倾转旋翼噪声' }));
  assert.match(bibDesktopDiff, /note = \{倾转旋翼噪声\}/);

  const bibMcpSame = formatBibtex([{ id: 'zh', title: '倾转旋翼气动噪声', titleZh: '倾转旋翼气动噪声', authors: [] }]);
  assert.doesNotMatch(bibMcpSame, /\bnote\s*=/);
  const bibMcpDiff = formatBibtex([{ id: 'en', title: 'Tiltrotor Noise', titleZh: '倾转旋翼噪声', authors: [] }]);
  assert.match(bibMcpDiff, /note = \{倾转旋翼噪声\}/);
});

test('A5: noteStore strips native-library: prefix on write and migrates legacy rows idempotently', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pq-p1-notes-'));
  const notesDatabasePath = path.join(dir, 'paperquay-notes.sqlite');
  let store: any = null;
  try {
    store = createNoteStore({ dataDir: dir, notesDatabasePath });
    const created = store.createNote({
      paperId: 'native-library:paper-a',
      linkedPaperId: 'native-library:paper-b',
      linkedPaperIds: ['native-library:paper-c', 'standalone:C:/a.pdf'],
      title: 'Normalized note',
      content: 'Body',
      anchors: [{ id: 'anc-1', paperId: 'native-library:paper-a', excerpt: 'quote', createdAt: 1 }],
    });
    assert.equal(created.paperId, 'paper-a');
    assert.equal(created.linkedPaperId, 'paper-b');
    assert.deepEqual(created.linkedPaperIds, ['paper-c', 'standalone:C:/a.pdf']);
    assert.equal(created.anchors[0].paperId, 'paper-a');

    // Inject legacy prefixed rows directly to verify idempotent startup migration.
    store.close();
    store = null;
    const rawDb = new DatabaseSync(notesDatabasePath);
    rawDb.prepare(`
      UPDATE notes SET paper_id = 'native-library:paper-a', linked_paper_id = 'native-library:paper-b',
        anchors = '[{"id":"anc-1","paperId":"native-library:paper-a","excerpt":"quote","createdAt":1}]'
      WHERE id = ?
    `).run(created.id);
    rawDb.prepare(`INSERT OR IGNORE INTO note_paper_links (note_id, paper_id) VALUES (?, 'native-library:paper-c')`).run(created.id);
    rawDb.close();

    store = createNoteStore({ dataDir: dir, notesDatabasePath });
    const migrated = store.getNote({ id: created.id });
    assert.equal(migrated.paperId, 'paper-a');
    assert.equal(migrated.linkedPaperId, 'paper-b');
    assert.equal(migrated.anchors[0].paperId, 'paper-a');
    assert.ok(migrated.linkedPaperIds.includes('paper-c'));
    assert.ok(!migrated.linkedPaperIds.includes('native-library:paper-c'));
  } finally {
    store?.close();
    cleanup(dir);
  }
});

test('A1: category defaultRagEnabled inherits on create, governs new imports, and subtree toggle reports shared papers', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pq-p1-cat-rag-'));
  const appPaths = makeAppPaths(dir);
  const pdfPath = path.join(dir, 'sample.pdf');
  writeFileSync(pdfPath, '%PDF-1.4\n%sample\n');
  let store: any = null;
  try {
    store = createLibraryStore(appPaths);
    const commands = createLibraryCommands({ appPaths, store });
    const archiveCat = await commands.library_create_category({
      request: { name: 'Archive', defaultRagEnabled: false },
    });
    assert.equal(archiveCat.defaultRagEnabled, false);

    // Child inherits parent's defaultRagEnabled = false.
    const childCat = await commands.library_create_category({
      request: { name: 'Manuals', parentId: archiveCat.id },
    });
    assert.equal(childCat.defaultRagEnabled, false);

    const activeCat = await commands.library_create_category({
      request: { name: 'Core' },
    });
    assert.equal(activeCat.defaultRagEnabled, true);

    // Importing into archive subcategory defaults ragEnabled to false.
    const importResults = await commands.library_import_pdfs({
      request: { paths: [pdfPath], targetCategoryId: childCat.id },
    });
    assert.equal(importResults[0].status, 'imported');
    assert.equal(importResults[0].paper.ragEnabled, false);
    assert.equal(store.getPaper(importResults[0].paper.id).ragEnabled, false);

    // Add a shared paper belonging to both childCat and activeCat.
    const shared = makePaper('p-shared', { categoryIds: [childCat.id, activeCat.id] });
    store.savePaper(shared);
    assert.equal(store.getPaper('p-shared').ragEnabled, true);

    // Recursive category RAG exclude covers childCat papers and reports sharedPaperCount = 1.
    const lock = createPaperRagLock();
    const excludeResult = await setCategoryRagMembership(
      { store, withPaperRagLock: lock.withPaperRagLock },
      { request: { categoryId: archiveCat.id, enabled: false } },
    );
    assert.equal(excludeResult.totalPapers, 2);
    assert.equal(excludeResult.updatedCount, 2);
    assert.equal(excludeResult.sharedPaperCount, 1);
    assert.equal(store.getPaper('p-shared').ragEnabled, false);

    // Re-include restores membership losslessly.
    const includeResult = await setCategoryRagMembership(
      { store, withPaperRagLock: lock.withPaperRagLock },
      { request: { categoryId: archiveCat.id, enabled: true } },
    );
    assert.equal(includeResult.updatedCount, 2);
    assert.equal(store.getPaper(importResults[0].paper.id).ragEnabled, true);
    assert.equal(store.getPaper('p-shared').ragEnabled, true);

    // System category is rejected.
    await assert.rejects(
      setCategoryRagMembership(
        { store, withPaperRagLock: lock.withPaperRagLock },
        { request: { categoryId: 'system-all', enabled: false } },
      ),
      /System categories/,
    );
  } finally {
    store?.close();
    cleanup(dir);
  }
});

test('B1 + B2 + B3: MCP set_papers_rag_enabled, batch_update_papers, incremental tags, and enhanced search_papers', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pq-p1-mcp-'));
  const appPaths = makeAppPaths(dir);
  mkdirSync(dir, { recursive: true });
  const store = createLibraryStore(appPaths);
  const cat = store.saveCategory({
    id: 'cat-aero',
    name: 'Aero',
    parentId: null,
    sortOrder: 0,
    isSystem: false,
    systemKey: null,
    defaultRagEnabled: false,
    createdAt: 100,
    updatedAt: 100,
  });
  store.savePaper(makePaper('p1', {
    title: 'Rotor Noise A',
    itemType: 'journalArticle',
    categoryIds: [cat.id],
    tags: [{ id: 't1', name: 'Core', color: null }, { id: 't2', name: 'Noise', color: null }],
    authors: [
      { id: 'a1', name: 'Alice', givenName: 'Alice', familyName: 'A', affiliation: 'Stanford', orcid: null, sortOrder: 0 },
      { id: 'a2', name: 'Bob', givenName: 'Bob', familyName: 'B', affiliation: 'NASA', orcid: null, sortOrder: 1 },
    ],
    attachments: [{
      id: 'att-tr-1',
      paperId: 'p1',
      kind: 'translated-pdf',
      originalPath: null,
      storedPath: path.join(dir, 'p1-zh.pdf'),
      relativePath: null,
      language: 'zh-CN',
      fileName: 'p1-zh.pdf',
      mimeType: 'application/pdf',
      fileSize: 100,
      contentHash: 'h-tr',
      createdAt: 100,
      missing: false,
    }],
  }));
  store.saveReferences('p1', [{ title: 'Ref 1', year: '2020' }, { title: 'Ref 2', year: '2021' }]);
  store.savePaper(makePaper('p2', {
    title: 'Textbook Manual',
    itemType: 'book',
    doi: null,
    abstractText: null,
    authors: [{ id: 'a3', name: 'Carol', givenName: 'Carol', familyName: 'C', affiliation: null, orcid: null, sortOrder: 0 }],
    tags: [{ id: 't1', name: 'Core', color: null }],
    categoryIds: [],
  }));
  store.close();

  const service = new PaperQuayKnowledgeService({ dataDir: dir, isAppRunning: () => false });
  try {
    // B3: enhanced search_papers fields & filters
    const full = service.searchPapers({ limit: 200 });
    assert.equal(full.matchedTotal, 2);
    assert.equal(full.nextOffset, null);
    const p1Row = full.papers.find((p: any) => p.id === 'p1');
    assert.deepEqual(p1Row.categoryIds, [cat.id]);
    assert.deepEqual(p1Row.affiliations, ['Stanford', 'NASA']);
    assert.equal(p1Row.referenceCount, 2);
    assert.equal(p1Row.hasTranslatedPdf, true);

    const books = service.searchPapers({ itemType: 'book' });
    assert.deepEqual(books.papers.map((p: any) => p.id), ['p2']);

    const andTags = service.searchPapers({ tags: ['core', 'noise'], tagMatchMode: 'all' });
    assert.deepEqual(andTags.papers.map((p: any) => p.id), ['p1']);

    const excludeTags = service.searchPapers({ tags: ['core'], excludeTags: ['noise'] });
    assert.deepEqual(excludeTags.papers.map((p: any) => p.id), ['p2']);

    const missingAffAndCat = service.searchPapers({ missingFields: ['affiliation', 'category'], missingMode: 'all' });
    assert.deepEqual(missingAffAndCat.papers.map((p: any) => p.id), ['p2']);

    const paged = service.searchPapers({ limit: 1, offset: 0, sort: 'title' });
    assert.equal(paged.hasMore, true);
    assert.equal(paged.nextOffset, 1);

    // A1 MCP: list_categories exposes defaultRagEnabled & manage_category action=update toggles it
    const cats = service.listCategories();
    const aeroCat = cats.categories.find((c: any) => c.id === cat.id);
    assert.equal(aeroCat.defaultRagEnabled, false);
    const updatedCat = service.manageCategory({ action: 'update', categoryId: cat.id, defaultRagEnabled: true });
    assert.equal(updatedCat.category.defaultRagEnabled, true);

    // B1: set_papers_rag_enabled lossless batch toggle
    const ragOff = service.setPapersRagEnabled({ paperIds: ['p1', 'p2'], ragEnabled: false });
    assert.equal(ragOff.total, 2);
    assert.equal(ragOff.updated.every((p: any) => p.ragEnabled === false), true);
    assert.equal(service.searchPapers({ ragEnabled: false }).matchedTotal, 2);

    // B2: batch_update_papers with incremental tags + patch.ragEnabled + year normalization
    const batchRes = service.batchUpdatePapers({
      items: [
        {
          paperId: 'p1',
          addTags: ['core', '组:PennState'],
          removeTags: ['NOISE'],
          patch: { year: '2025.0', ragEnabled: true },
        },
        {
          paperId: 'p2',
          addTags: ['存档'],
          patch: { itemType: 'report' },
        },
      ],
    });
    assert.equal(batchRes.total, 2);
    const updatedP1 = service.getPaperDetails({ paperId: 'p1' });
    // Preserves original casing 'Core', skips duplicate 'core', removes 'Noise', adds '组:PennState'
    assert.deepEqual(updatedP1.tags, ['Core', '组:PennState']);
    assert.equal(updatedP1.year, '2025');
    assert.equal(updatedP1.ragEnabled, true);

    const updatedP2 = service.getPaperDetails({ paperId: 'p2' });
    assert.deepEqual(updatedP2.tags, ['Core', '存档']);
    assert.equal(updatedP2.itemType, 'report');
    assert.equal(updatedP2.ragEnabled, false);

    // B2 atomic rollback on version conflict
    assert.throws(
      () => service.batchUpdatePapers({
        items: [
          { paperId: 'p1', expectedUpdatedAt: updatedP1.updatedAt, addTags: ['should-rollback'] },
          { paperId: 'p2', expectedUpdatedAt: 1, addTags: ['conflict'] },
        ],
      }),
      (error: any) => error.code === 'PAPER_CONFLICT',
    );
    assert.ok(!service.getPaperDetails({ paperId: 'p1' }).tags.includes('should-rollback'));

    // B2 validation: tags + addTags rejected, duplicate paperId rejected
    assert.throws(
      () => service.updatePaper({ paperId: 'p1', tags: ['x'], addTags: ['y'] }),
      /cannot be combined/,
    );
    assert.throws(
      () => service.batchUpdatePapers({
        items: [
          { paperId: 'p1', addTags: ['a'] },
          { paperId: 'native-library:p1', addTags: ['b'] },
        ],
      }),
      /Duplicate paperId/,
    );
  } finally {
    service.close();
    cleanup(dir);
  }
});
