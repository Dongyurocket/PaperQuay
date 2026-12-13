import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
const { buildMineruCachePaths } = require('../src/shared/mineruCachePaths.cjs');

function cleanupDir(dir: string) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error: any) {
    console.warn(`cleanup skipped for ${dir}: ${error?.code ?? error}`);
  }
}

function setupFixture() {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'paperquay-mcp-research-'));
  const now = Date.now();

  const lib = new DatabaseSync(path.join(dataDir, 'paperquay-library.sqlite'));
  lib.exec(`
    CREATE TABLE papers (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, title_zh TEXT, year TEXT,
      publication TEXT, doi TEXT, url TEXT, abstract_text TEXT, item_type TEXT,
      publisher TEXT, institution TEXT, report_number TEXT, volume TEXT, issue TEXT,
      pages TEXT, isbn TEXT, issn TEXT, language TEXT, citation_key TEXT,
      imported_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, is_favorite INTEGER NOT NULL,
      user_note TEXT, ai_summary TEXT, citation TEXT, source TEXT NOT NULL,
      sort_order INTEGER NOT NULL, rag_enabled INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE authors (
      id TEXT NOT NULL, paper_id TEXT NOT NULL, name TEXT NOT NULL,
      given_name TEXT, family_name TEXT, sort_order INTEGER NOT NULL
    );
    CREATE TABLE tags (
      id TEXT NOT NULL, paper_id TEXT NOT NULL, name TEXT NOT NULL, color TEXT, sort_order INTEGER NOT NULL
    );
    CREATE TABLE paper_keywords (paper_id TEXT NOT NULL, keyword TEXT NOT NULL, sort_order INTEGER NOT NULL);
    CREATE TABLE paper_categories (
      paper_id TEXT NOT NULL, category_id TEXT NOT NULL, sort_order INTEGER NOT NULL,
      PRIMARY KEY (paper_id, category_id)
    );
    CREATE TABLE categories (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, parent_id TEXT, sort_order INTEGER NOT NULL,
      is_system INTEGER NOT NULL DEFAULT 0, system_key TEXT
    );
    CREATE TABLE attachments (
      id TEXT PRIMARY KEY, paper_id TEXT NOT NULL, kind TEXT NOT NULL, original_path TEXT,
      stored_path TEXT NOT NULL, relative_path TEXT, file_name TEXT NOT NULL, mime_type TEXT NOT NULL,
      file_size INTEGER NOT NULL, created_at INTEGER NOT NULL, missing INTEGER NOT NULL
    );
    CREATE TABLE paper_references (
      id TEXT PRIMARY KEY, paper_id TEXT NOT NULL, seq INTEGER NOT NULL, doi TEXT, title TEXT,
      authors TEXT, year TEXT, journal TEXT, volume TEXT, issue TEXT, pages TEXT,
      unstructured TEXT, fetched_at INTEGER NOT NULL
    );

    INSERT INTO papers VALUES
      ('p1', 'Electric Propulsion for eVTOL', NULL, '2024', 'AIAA Journal', '10.1000/a', NULL,
       'A study of electric propulsion.', 'journalArticle', NULL, NULL, NULL, '12', '3', '100-110',
       NULL, '2049-0001', 'en', NULL, ${now - 3000}, ${now - 1000}, 1, NULL, 'Short summary', NULL,
       'local', 0, 1),
      ('p2', 'Rotor Noise Prediction', NULL, '2022', 'INTER-NOISE', '10.1000/b', NULL,
       NULL, 'conferencePaper', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'en', NULL,
       ${now - 2000}, ${now - 900}, 0, NULL, NULL, NULL, 'local', 1, 0),
      ('p3', 'Tiltrotor Aerodynamics', '倾转旋翼气动', '2026', NULL, NULL, NULL,
       NULL, 'journalArticle', NULL, 'AVIC', NULL, NULL, NULL, NULL, NULL, NULL, 'zh-Hans', NULL,
       ${now - 1000}, ${now - 800}, 0, NULL, NULL, NULL, 'local', 2, 1);

    INSERT INTO authors VALUES
      ('a1', 'p1', 'Yusen Lou', 'Yusen', 'Lou', 0),
      ('a2', 'p2', 'Jane Doe', 'Jane', 'Doe', 0),
      ('a3', 'p3', 'Yusen Lou', 'Yusen', 'Lou', 0);

    INSERT INTO paper_keywords VALUES ('p1', 'eVTOL', 0), ('p1', 'propulsion', 1), ('p3', 'tiltrotor', 0);
    INSERT INTO tags VALUES ('t1', 'p1', 'propulsion', NULL, 0), ('t2', 'p2', 'noise', NULL, 0);

    INSERT INTO categories VALUES ('c1', 'eVTOL', NULL, 0, 0, NULL);
    INSERT INTO paper_categories VALUES ('p1', 'c1', 0), ('p2', 'c1', 0);

    INSERT INTO attachments VALUES
      ('at1', 'p1', 'pdf', NULL, 'C:/lib/p1.pdf', 'p1.pdf', 'p1.pdf', 'application/pdf', 1000, ${now}, 0),
      ('at2', 'p1', 'translated-pdf', NULL, 'C:/lib/p1-zh.pdf', 'p1-zh.pdf', 'p1-zh.pdf', 'application/pdf', 1000, ${now}, 0);

    INSERT INTO paper_references VALUES
      ('r1', 'p1', 1, '10.1000/b', 'Rotor Noise Prediction', 'Doe, Jane', '2022', 'INTER-NOISE', NULL, NULL, NULL, NULL, ${now}),
      ('r2', 'p1', 2, '10.9999/x', 'A Missing Reference', 'Smith, John', '1999', 'Journal', NULL, NULL, NULL, NULL, ${now});
  `);
  lib.close();

  const rag = new DatabaseSync(path.join(dataDir, 'paperquay-rag.sqlite'));
  rag.exec(`
    CREATE TABLE rag_indexes (
      document_key TEXT NOT NULL, source_type TEXT NOT NULL, title TEXT,
      source_signature TEXT NOT NULL, embedding_model_key TEXT NOT NULL, embedding_dimension INTEGER NOT NULL,
      total_chunk_count INTEGER NOT NULL, chunk_count INTEGER NOT NULL, indexed_chunk_count INTEGER NOT NULL,
      indexed_at INTEGER NOT NULL, status TEXT NOT NULL
    );
    CREATE TABLE rag_chunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT, document_key TEXT NOT NULL, source_type TEXT NOT NULL,
      chunk_id TEXT NOT NULL, chunk_index INTEGER NOT NULL, page_index INTEGER, block_id TEXT,
      text TEXT NOT NULL, generation_id TEXT NOT NULL DEFAULT '',
      section_id TEXT, section_path TEXT, start_offset INTEGER, end_offset INTEGER, text_version TEXT,
      UNIQUE (document_key, source_type, chunk_id)
    );
    INSERT INTO rag_indexes VALUES ('p1', 'pdf', 'Electric Propulsion for eVTOL', 'sig1', 'm1', 8, 4, 4, 4, ${now}, 'ready');
    INSERT INTO rag_indexes VALUES ('p3', 'pdf', 'Tiltrotor Aerodynamics', 'sig3', 'm1', 8, 3, 3, 3, ${now}, 'ready');
    INSERT INTO rag_chunks (document_key, source_type, chunk_id, chunk_index, page_index, text, section_path)
      VALUES ('p3', 'pdf', 'c1', 0, 0, 'Introduction text', '1 Introduction');
    INSERT INTO rag_chunks (document_key, source_type, chunk_id, chunk_index, page_index, text, section_path)
      VALUES ('p3', 'pdf', 'c2', 1, 1, 'Solver text', '2 Method > 2.1 Solver');
  `);
  rag.close();

  const notes = new DatabaseSync(path.join(dataDir, 'paperquay-notes.sqlite'));
  notes.exec(`
    CREATE TABLE notes (
      id TEXT PRIMARY KEY, paper_id TEXT NOT NULL, type TEXT NOT NULL, title TEXT NOT NULL,
      content TEXT NOT NULL, content_text TEXT, excerpt TEXT, pdf_page_number INTEGER,
      pdf_bbox TEXT, highlight_color TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      deleted_at INTEGER
    );
    INSERT INTO notes VALUES
      ('n1', 'p1', 'highlight', 'Highlight', 'page two note', 'page two note', 'key sentence', 2, NULL, 'yellow', ${now}, ${now}, NULL),
      ('n2', 'p1', 'area', 'Area', 'figure comment', 'figure comment', 'figure 1', 1, '{"x":1,"y":2,"w":3,"h":4}', 'blue', ${now}, ${now}, NULL),
      ('n3', 'p1', 'standalone', 'Card', 'summary', 'summary', NULL, NULL, NULL, NULL, ${now}, ${now}, NULL);
  `);
  notes.close();

  // MinerU content_list for p1: one heading + one paragraph.
  const cacheRoot = path.join(dataDir, '.mineru-cache');
  const cachePaths = buildMineruCachePaths(cacheRoot, {
    workspaceId: 'native-library:p1',
    itemKey: 'p1',
    title: 'Electric Propulsion for eVTOL',
  });
  mkdirSync(cachePaths.directory, { recursive: true });
  writeFileSync(cachePaths.contentListJsonPath, JSON.stringify([
    { type: 'title', text: '1 Introduction', text_level: 1, page_idx: 0 },
    { type: 'text', text: 'Body text', page_idx: 0 },
    { type: 'title', text: '2 Methods', text_level: 2, page_idx: 1 },
  ]));

  return dataDir;
}

test('get_library_overview summarizes library, categories, RAG and notes', () => {
  const dataDir = setupFixture();
  try {
    const service = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => false });
    const overview = service.getLibraryOverview({ includeTags: true, recentLimit: 2 });

    assert.equal(overview.available, true);
    assert.equal(overview.library.totalPapers, 3);
    assert.equal(overview.library.favorites, 1);
    assert.equal(overview.library.uncategorized, 1);
    assert.equal(overview.library.pdfCount, 1);
    assert.equal(overview.library.translatedPdfCount, 1);
    assert.equal(overview.library.ragDisabledPapers, 1);
    assert.equal(overview.recentPapers.length, 2);
    assert.equal(overview.categories[0].name, 'eVTOL');
    assert.equal(overview.categories[0].count, 2);
    assert.equal(overview.tags[0].count, 1);
    assert.equal(overview.knowledgeBase.readyIndexes, 2);
    assert.equal(overview.knowledgeBase.chunks, 2);
    assert.equal(overview.notes.total, 3);
    assert.equal(overview.notes.byType.highlight, 1);
  } finally {
    cleanupDir(dataDir);
  }
});

test('search_papers supports author, year, ragEnabled, sort and paging', () => {
  const dataDir = setupFixture();
  try {
    const service = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => false });

    const byAuthor = service.searchPapers({ author: 'yusen' });
    assert.equal(byAuthor.total, 2);
    assert.deepEqual(byAuthor.papers.map((p: any) => p.id).sort(), ['p1', 'p3']);

    const byYear = service.searchPapers({ yearFrom: 2023 });
    assert.deepEqual(byYear.papers.map((p: any) => p.id).sort(), ['p1', 'p3']);

    const notIndexed = service.searchPapers({ ragEnabled: false });
    assert.deepEqual(notIndexed.papers.map((p: any) => p.id), ['p2']);

    const byYearSort = service.searchPapers({ sort: 'year' });
    assert.equal(byYearSort.papers[0].id, 'p3');

    const page = service.searchPapers({ sort: 'year', limit: 1, offset: 1 });
    assert.equal(page.papers.length, 1);
    assert.equal(page.matchedTotal, 3);
    assert.equal(page.hasMore, true);
  } finally {
    cleanupDir(dataDir);
  }
});

test('export_citations emits matching BibTeX, RIS and CSL-JSON', () => {
  const dataDir = setupFixture();
  try {
    const service = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => false });

    const bibtex = service.exportCitations({ paperIds: ['p1', 'p2'] });
    assert.match(bibtex.text, /@article\{lou2024electric,/);
    assert.match(bibtex.text, /author = \{Lou, Yusen\}/);
    assert.match(bibtex.text, /journal = \{AIAA Journal\}/);
    assert.match(bibtex.text, /pages = \{100-110\}/);
    assert.match(bibtex.text, /@inproceedings\{doe2022rotor,/);
    assert.equal(bibtex.count, 2);

    const ris = service.exportCitations({ paperIds: ['p1', 'p2'], format: 'ris' });
    assert.match(ris.text, /TY {2}- JOUR/);
    assert.match(ris.text, /SP {2}- 100/);
    assert.match(ris.text, /TY {2}- CONF/);

    const csl = service.exportCitations({ paperIds: ['p2'], format: 'csl-json' });
    assert.equal(csl.entries?.[0]?.type ?? csl.text[0]?.type, 'paper-conference');
    assert.equal(csl.text.length, 1);

    const missing = service.exportCitations({ paperIds: ['p1', 'missing'] });
    assert.deepEqual(missing.missingPaperIds, ['missing']);
  } finally {
    cleanupDir(dataDir);
  }
});

test('list_paper_references matches DOI back to the local library', () => {
  const dataDir = setupFixture();
  try {
    const service = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => false });
    const result = service.listPaperReferences({ paperId: 'p1', limit: 1 });

    assert.equal(result.total, 2);
    assert.equal(result.references.length, 1);
    assert.equal(result.references[0].doi, '10.1000/b');
    assert.equal(result.references[0].inLibrary, true);
    assert.equal(result.references[0].paperId, 'p2');
    assert.equal(result.nextOffset, 1);

    const next = service.listPaperReferences({ paperId: 'p1', limit: 1, offset: 1 });
    assert.equal(next.references[0].inLibrary, false);
    assert.equal(next.references[0].paperId, null);
  } finally {
    cleanupDir(dataDir);
  }
});

test('list_annotations returns highlights and areas ordered by page', () => {
  const dataDir = setupFixture();
  try {
    const service = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => false });
    const all = service.listAnnotations({ paperId: 'p1' });

    assert.equal(all.total, 2);
    assert.equal(all.annotations[0].pageNumber, 1);
    assert.equal(all.annotations[0].pageIndex, 0);
    assert.equal(all.annotations[1].pageIndex, 1);
    assert.equal(all.annotations[0].type, 'area');
    assert.equal(all.annotations[1].pageNumber, 2);
    assert.equal(all.annotations[1].color, 'yellow');
    assert.deepEqual(all.annotations[0].bbox, { x: 1, y: 2, w: 3, h: 4 });

    const highlights = service.listAnnotations({ paperId: 'p1', type: 'highlight' });
    assert.equal(highlights.total, 1);
    assert.equal(highlights.annotations[0].noteId, 'n1');

    const pageTwo = service.listAnnotations({ paperId: 'p1', pageNumber: 2 });
    assert.equal(pageTwo.total, 1);
  } finally {
    cleanupDir(dataDir);
  }
});

test('get_paper_outline reads MinerU headings and falls back to RAG section paths', () => {
  const dataDir = setupFixture();
  try {
    const service = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => false });

    const mineru = service.getPaperOutline({ paperId: 'p1', maxDepth: 2 });
    assert.equal(mineru.source, 'mineru');
    assert.equal(mineru.total, 2);
    assert.equal(mineru.sections[0].title, '1 Introduction');
    assert.equal(mineru.sections[0].blockId, 'page-1-block-1');
    assert.equal(mineru.sections[1].level, 2);
    assert.equal(mineru.sections[1].pageIndex, 1);
    assert.equal(mineru.sections[1].pageNumber, 2);

    const rag = service.getPaperOutline({ paperId: 'p3' });
    assert.equal(rag.source, 'rag');
    assert.equal(rag.total, 2);
    assert.equal(rag.sections[0].title, '1 Introduction');
    assert.equal(rag.sections[1].level, 2);
    assert.equal(rag.sections[1].pageIndex, 1);
    assert.equal(rag.sections[1].pageNumber, 2);
    assert.equal(rag.sections[1].sectionPath, '2 Method > 2.1 Solver');

    const none = service.getPaperOutline({ paperId: 'p2' });
    assert.equal(none.source, 'none');
    assert.equal(none.total, 0);
  } finally {
    cleanupDir(dataDir);
  }
});

test('get_paper_brief aggregates metadata, index, outline, notes and references', () => {
  const dataDir = setupFixture();
  try {
    const service = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => false });
    const brief = service.getPaperBrief({ paperId: 'p1', annotationLimit: 2, referenceLimit: 2 });

    assert.equal(brief.paper.paperId, 'p1');
    assert.equal(brief.paper.title, 'Electric Propulsion for eVTOL');
    assert.equal(brief.attachments.length, 2);
    assert.equal(brief.knowledgeBase.indexed, true);
    assert.equal(brief.knowledgeBase.totalChunks, 4);
    assert.equal(brief.outline.source, 'mineru');
    assert.equal(brief.outline.total, 2);
    assert.equal(brief.annotations.total, 2);
    assert.equal(brief.notes.total, 3);
    assert.equal(brief.references.total, 2);
    assert.equal(brief.references.items.length, 2);
  } finally {
    cleanupDir(dataDir);
  }
});


test('paper brief and graph count the same distinct linked notes', () => {
  const dataDir = setupFixture();
  try {
    const db = new DatabaseSync(path.join(dataDir, 'paperquay-notes.sqlite'));
    db.exec(`ALTER TABLE notes ADD COLUMN linked_paper_id TEXT;
      ALTER TABLE notes ADD COLUMN page_kind TEXT;
      CREATE TABLE note_paper_links (note_id TEXT, paper_id TEXT);
      INSERT INTO notes VALUES ('global', 'global-notes', 'standalone', 'Global', 'alpha', 'alpha', NULL, NULL, NULL, NULL, 1, 1, NULL, NULL, NULL);
      INSERT INTO notes VALUES ('deleted', 'p1', 'standalone', 'Deleted', 'alpha', 'alpha', NULL, NULL, NULL, NULL, 1, 1, 1, NULL, NULL);
      INSERT INTO note_paper_links VALUES ('global', 'p1'), ('n1', 'p1');`);
    db.close();
    const service = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => false });
    const stats = service.getPaperBrief({ paperId: 'p1' }).notes;
    assert.equal(stats.total, 4);
    assert.equal(stats.directCount, 3);
    assert.equal(stats.linkedCount, 1);
    assert.equal(service.getPaperBrief({ paperId: 'p2' }).notes.total, 0);
    const graph = service.getPaperGraphNeighbors({ paperId: 'p1', includeSemantic: false, includeCitations: false, includeCoAuthors: false, includeCustomRelations: false });
    assert.ok(graph.linkedNotes.some((note: any) => note.noteId === 'global'));
  } finally { cleanupDir(dataDir); }
});


test('content supports page aliases, ranges, source fallback, pagination and heading notices', () => {
  const dataDir = setupFixture();
  try {
    const db = new DatabaseSync(path.join(dataDir, 'paperquay-rag.sqlite'));
    db.exec(`ALTER TABLE rag_chunks ADD COLUMN block_type TEXT;
      INSERT INTO rag_indexes VALUES ('p1', 'mineru-markdown', 'MinerU', 's', 'm', 8, 2, 2, 2, 1, 'ready');
      INSERT INTO rag_indexes VALUES ('p1', 'pdf-text', 'PDF', 's', 'm', 8, 3, 3, 3, 1, 'ready');
      INSERT INTO rag_chunks (document_key, source_type, chunk_id, chunk_index, page_index, text, block_type) VALUES
        ('p1', 'mineru-markdown', 'm0', 0, 0, '# Introduction', 'title'),
        ('p1', 'mineru-markdown', 'm1', 1, 1, 'MinerU body', 'text'),
        ('p1', 'pdf-text', 'p0', 0, 0, 'Duplicate introduction', 'text'),
        ('p1', 'pdf-text', 'p1', 1, 1, 'Duplicate body', 'text'),
        ('p1', 'pdf-text', 'p2', 2, 2, 'Fallback body', 'text');`);
    db.close();
    const service = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => false });
    const single = service.readPaperContent({ paperId: 'p1', pageNumber: 1 });
    assert.equal(single.chunks[0].text, '# Introduction');
    assert.equal(single.chunks[0].pageIndex, 0);
    assert.equal(single.chunks[0].pageNumber, 1);
    assert.match(single.pageNotice, /previous page.*next page/);
    assert.deepEqual(service.readPaperContent({ paperId: 'p1', pageIndex: 0 }), single);
    assert.equal(service.readPaperContent({ paperId: 'p1', pageNumber: 2 }).pageNotice, undefined);
    const range = service.readPaperContent({ paperId: 'p1', pageStart: 1, pageEnd: 3 });
    assert.deepEqual(range.chunks.map((c: any) => c.chunkId), ['m0', 'm1', 'p2']);
    assert.deepEqual(range.availableSources, ['mineru-markdown', 'pdf', 'pdf-text']);
    assert.equal(range.effectiveSource, 'mixed');
    assert.equal(range.fallbackUsed, true);
    assert.deepEqual(range.fallbackPages, [3]);
    assert.equal(range.pageNotice, undefined);
    assert.equal(range.matchedTotal, 3);
    assert.equal(range.hasMore, false);
    assert.equal(range.nextOffset, null);
    const first = service.readPaperContent({ paperId: 'p1', pageStart: 1, pageEnd: 3, limit: 2 });
    assert.equal(first.matchedTotal, 3);
    assert.equal(first.offset, 0);
    assert.equal(first.hasMore, true);
    assert.equal(first.nextOffset, 2);
    const last = service.readPaperContent({ paperId: 'p1', pageStart: 1, pageEnd: 3, offset: first.nextOffset, limit: 2 });
    assert.equal(last.chunks[0].chunkId, 'p2');
    assert.equal(last.hasMore, false);
    assert.equal(last.nextOffset, null);
    assert.equal(service.readPaperContent({ paperId: 'p1', offset: 99 }).chunks.length, 0);
    for (const sourceType of ['auto', 'all', 'mineru-markdown', 'pdf-text']) {
      const whole = service.readPaperContent({ paperId: 'p1', sourceType });
      const selected = service.readPaperContent({ paperId: 'p1', sourceType, pageStart: 1, pageEnd: 3 });
      assert.deepEqual(selected.chunks, whole.chunks);
      assert.equal(service.readPaperContent({ paperId: 'p1', sourceType, pageStart: 2 }).matchedTotal,
        service.readPaperContent({ paperId: 'p1', sourceType, pageEnd: 2 }).matchedTotal);
    }
    for (const args of [
      { pageIndex: 0, pageNumber: 1 }, { pageNumber: 1, pageStart: 1 },
      { pageIndex: 0, pageEnd: 1 }, { pageStart: 3, pageEnd: 1 },
      { pageStart: 1, pageEnd: 21 }, { pageNumber: 0 }, { offset: -1 }, { offset: 0.5 },
    ]) assert.throws(() => service.readPaperContent({ paperId: 'p1', ...args }));
    assert.equal(service.readPaperContent({ paperId: 'p1', pageStart: 1, pageEnd: 20 }).matchedTotal, 3);
    const disabled = service.readPaperContent({ paperId: 'p2', offset: 4 });
    assert.equal(disabled.matchedTotal, 0);
    assert.equal(disabled.offset, 4);
    assert.equal(disabled.hasMore, false);
    assert.equal(disabled.nextOffset, null);
  } finally { cleanupDir(dataDir); }
});

test('brief controls outline depth and truncation and labels the raw AI summary', () => {
  const dataDir = setupFixture();
  try {
    const service = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => false });
    const brief = service.getPaperBrief({ paperId: 'p1', outlineLimit: 1, includeAiSummary: false });
    assert.equal(brief.paper.aiSummary, null);
    assert.deepEqual(brief.aiSummaryMeta, {
      generatedByAi: true, charCount: 'Short summary'.length, included: false,
      notice: 'AI-derived navigation summary; verify exact numbers and claims against source pages/figures.',
    });
    assert.equal(brief.outline.total, 2);
    assert.equal(brief.outline.returned, 1);
    assert.equal(brief.outline.truncated, true);
    assert.equal(brief.outline.sections[0].pageNumber, 1);
    const shallow = service.getPaperBrief({ paperId: 'p1', outlineMaxDepth: 1 });
    assert.equal(shallow.outline.total, 1);
    assert.equal(shallow.outline.truncated, false);
    assert.equal(shallow.paper.aiSummary, 'Short summary');
    assert.equal(shallow.aiSummaryMeta.included, true);
    assert.equal(service.getPaperBrief({ paperId: 'p2' }).aiSummaryMeta.charCount, 0);
    const sections = Array.from({ length: 52 }, (_, pageIndex) => ({ type: 'title', text: `Section ${pageIndex}`, text_level: 3, page_idx: pageIndex }));
    const cache = buildMineruCachePaths(path.join(dataDir, '.mineru-cache'), {
      workspaceId: 'native-library:p1', itemKey: 'p1', title: 'Electric Propulsion for eVTOL',
    });
    writeFileSync(cache.contentListJsonPath, JSON.stringify(sections));
    const limited = service.getPaperBrief({ paperId: 'p1', outlineMaxDepth: 3 });
    assert.equal(limited.outline.returned, 30);
    assert.equal(limited.outline.truncated, true);
    const full = service.getPaperBrief({ paperId: 'p1', outlineLimit: 200, outlineMaxDepth: 3 });
    assert.equal(full.outline.returned, 52);
    assert.equal(full.outline.truncated, false);
    assert.equal(full.outline.sections[51].pageNumber, 52);
  } finally { cleanupDir(dataDir); }
});

test('excluded papers with preserved RAG rows are omitted from overview stats, pickVectorDimension, and RAG outline fallback, and surface preservedIndex in get_paper_brief', () => {
  const dataDir = setupFixture();
  try {
    const now = Date.now();
    const lib = new DatabaseSync(path.join(dataDir, 'paperquay-library.sqlite'));
    lib.exec(`
      INSERT INTO papers VALUES
        ('p4', 'Excluded Failed Paper', NULL, '2021', NULL, NULL, NULL,
         NULL, 'journalArticle', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'en', NULL,
         ${now - 500}, ${now - 400}, 0, NULL, NULL, NULL, 'local', 3, 0),
        ('p5', 'Excluded No Index Paper', NULL, '2020', NULL, NULL, NULL,
         NULL, 'journalArticle', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'en', NULL,
         ${now - 400}, ${now - 300}, 0, NULL, NULL, NULL, 'local', 4, 0);
    `);
    lib.close();

    // Give excluded papers p2 (ready via native-library: prefix) and p4 (failed) preserved RAG rows.
    const rag = new DatabaseSync(path.join(dataDir, 'paperquay-rag.sqlite'));
    rag.exec(`
      INSERT INTO rag_indexes VALUES
        ('native-library:p2', 'mineru-markdown', 'Rotor Noise Prediction', 'sig2', 'm1', 8, 5, 5, 5, ${now}, 'ready'),
        ('p4', 'pdf-text', 'Excluded Failed Paper', 'sig4', 'm1', 8, 3, 0, 0, ${now}, 'failed'),
        ('p2', 'pdf-text', 'Rotor Noise Prediction', 'sig2-pending', 'm1', 8, 2, 1, 1, ${now - 10}, 'pending');
      INSERT INTO rag_chunks (document_key, source_type, chunk_id, chunk_index, page_index, text, section_path) VALUES
        ('native-library:p2', 'mineru-markdown', 'ex-c1', 0, 0, 'Preserved excluded chunk 1', '1 Preserved Section'),
        ('p2', 'pdf-text', 'ex-c2', 1, 1, 'Preserved excluded chunk 2', '2 Second Preserved Section');
    `);
    rag.close();

    const service = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => false });

    // 1. get_library_overview / getKnowledgeBaseStats excludes p2/native-library:p2/p4 from all index & chunk counters.
    const overview = service.getLibraryOverview();
    assert.equal(overview.library.ragDisabledPapers, 3);
    assert.equal(overview.knowledgeBase.available, true);
    assert.equal(overview.knowledgeBase.readyIndexes, 2, 'only enabled p1 and p3 count as readyIndexes');
    assert.equal(overview.knowledgeBase.failedIndexes, 0, 'excluded p4 failed index must not be counted');
    assert.equal(overview.knowledgeBase.pendingIndexes, 0, 'excluded p2 pending index must not be counted');
    assert.equal(overview.knowledgeBase.chunks, 2, 'only enabled p3 chunks count');

    // 2. get_paper_brief reports status=excluded + preserved index details for excluded papers.
    const briefPreservedReady = service.getPaperBrief({ paperId: 'p2' });
    assert.deepEqual(briefPreservedReady.knowledgeBase, {
      available: true,
      indexed: false,
      status: 'excluded',
      preservedIndex: true,
      preservedStatus: 'ready',
      totalChunks: 5,
      indexedChunks: 5,
      indexedAt: now,
    });

    const briefPreservedFailed = service.getPaperBrief({ paperId: 'p4' });
    assert.deepEqual(briefPreservedFailed.knowledgeBase, {
      available: true,
      indexed: false,
      status: 'excluded',
      preservedIndex: false,
      preservedStatus: 'failed',
      totalChunks: 3,
      indexedChunks: 0,
      indexedAt: now,
    });

    const briefNoRow = service.getPaperBrief({ paperId: 'p5' });
    assert.deepEqual(briefNoRow.knowledgeBase, {
      available: true,
      indexed: false,
      status: 'excluded',
      preservedIndex: false,
    });

    // Enabled paper retains exact existing knowledgeBase shape without preservedIndex fields.
    const briefEnabled = service.getPaperBrief({ paperId: 'p1' });
    assert.equal(briefEnabled.knowledgeBase.indexed, true);
    assert.equal(briefEnabled.knowledgeBase.status, 'ready');
    assert.equal('preservedIndex' in briefEnabled.knowledgeBase, false);

    // 3. get_paper_outline skips preserved rag_chunks fallback when ragEnabled=false, while MinerU cache outline still works.
    const outlineWithoutMineru = service.getPaperOutline({ paperId: 'p2' });
    assert.equal(outlineWithoutMineru.source, 'none');
    assert.equal(outlineWithoutMineru.total, 0);

    const cachePathsP2 = buildMineruCachePaths(path.join(dataDir, '.mineru-cache'), {
      workspaceId: 'native-library:p2',
      itemKey: 'p2',
      title: 'Rotor Noise Prediction',
    });
    mkdirSync(cachePathsP2.directory, { recursive: true });
    writeFileSync(cachePathsP2.contentListJsonPath, JSON.stringify([
      { type: 'title', text: '1 MinerU Heading', text_level: 1, page_idx: 0 },
    ]));
    const outlineWithMineru = service.getPaperOutline({ paperId: 'p2' });
    assert.equal(outlineWithMineru.source, 'mineru');
    assert.equal(outlineWithMineru.total, 1);
  } finally {
    cleanupDir(dataDir);
  }
});
