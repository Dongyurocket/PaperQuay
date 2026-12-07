import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
const { handleMessage } = require('../electron/mcp/mcpTools.cjs');
const { buildMineruCachePaths } = require('../src/shared/mineruCachePaths.cjs');

function setupFixture(dataDir: string) {
  const lib = new DatabaseSync(path.join(dataDir, 'paperquay-library.sqlite'));
  lib.exec(`    CREATE TABLE papers (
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


    INSERT INTO papers (id, title, imported_at, updated_at, is_favorite, source, sort_order, rag_enabled, ai_summary) VALUES
      ('a', 'Synthetic thesis', 1, 1, 0, 'local', 0, 1, 'Navigation summary'),
      ('b', 'Synthetic paper', 1, 1, 0, 'local', 1, 1, NULL);
  `);
  lib.close();
  const rag = new DatabaseSync(path.join(dataDir, 'paperquay-rag.sqlite'));
  rag.exec(`    CREATE TABLE rag_indexes (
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

    ALTER TABLE rag_chunks ADD COLUMN block_type TEXT;
    INSERT INTO rag_indexes VALUES ('a', 'mineru-markdown', 'thesis', 's', 'm', 8, 119, 119, 119, 1, 'ready');
    INSERT INTO rag_indexes VALUES ('a', 'pdf-text', 'thesis', 's', 'm', 8, 120, 120, 120, 1, 'ready');
  `);
  const insertChunk = rag.prepare('INSERT INTO rag_chunks (document_key, source_type, chunk_id, chunk_index, page_index, text, block_type) VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (let page = 0; page < 120; page += 1) {
    if (page !== 116) insertChunk.run('a', 'mineru-markdown', `m${page}`, page, page, page === 18 ? '# Heading' : `MinerU ${page}`, page === 18 ? 'title' : 'text');
    insertChunk.run('a', 'pdf-text', `p${page}`, page, page, `PDF ${page}`, 'text');
  }
  rag.close();
  const notes = new DatabaseSync(path.join(dataDir, 'paperquay-notes.sqlite'));
  notes.exec(`
    CREATE TABLE notes (id TEXT PRIMARY KEY, paper_id TEXT, linked_paper_id TEXT, type TEXT, title TEXT, content TEXT, content_text TEXT, excerpt TEXT, pdf_page_number INTEGER, pdf_bbox TEXT, highlight_color TEXT, created_at INTEGER, updated_at INTEGER, deleted_at INTEGER, is_pinned INTEGER DEFAULT 0);
    CREATE TABLE note_paper_links (note_id TEXT, paper_id TEXT);
    CREATE VIRTUAL TABLE notes_fts USING fts5(note_id UNINDEXED, title, content_text, excerpt);
    INSERT INTO notes (id, paper_id, type, title, content, content_text, created_at, updated_at, deleted_at) VALUES
      ('direct', 'b', 'standalone', 'alpha direct', 'alpha', 'alpha', 1, 1, NULL),
      ('linked', 'global-notes', 'standalone', 'alpha linked', 'alpha', 'alpha', 1, 1, NULL),
      ('deleted', 'b', 'standalone', 'alpha deleted', 'alpha', 'alpha', 1, 1, 1);
    INSERT INTO note_paper_links VALUES ('linked', 'b');
  `);
  const insertNote = notes.prepare("INSERT INTO notes (id, paper_id, type, title, content, content_text, created_at, updated_at) VALUES (?, 'global-notes', 'standalone', 'global', 'other', 'other', 1, 1)");
  for (let index = 0; index < 5; index += 1) insertNote.run(`global-${index}`);
  notes.exec("INSERT INTO notes_fts SELECT id, title, content_text, excerpt FROM notes WHERE deleted_at IS NULL; DELETE FROM notes_fts WHERE note_id = 'linked';");
  notes.close();
  const cache = buildMineruCachePaths(path.join(dataDir, '.mineru-cache'), { workspaceId: 'native-library:a', itemKey: 'a', title: 'Synthetic thesis' });
  mkdirSync(cache.directory, { recursive: true });
  const sections = Array.from({ length: 52 }, (_, index) => ({ type: 'title', text: `Section ${index + 1}`, text_level: index < 31 ? 1 + index % 2 : 3, page_idx: index * 2 }));
  writeFileSync(cache.contentListJsonPath, JSON.stringify(sections));
}

test('long document retrieval, note isolation and MCP parameter defense', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'paperquay-mcp-longdoc-'));
  try {
    setupFixture(dataDir);
    const service = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => false });
    const brief = service.getPaperBrief({ paperId: 'a' });
    assert.equal(brief.outline.returned, 30);
    assert.equal(brief.outline.truncated, true);
    assert.equal(brief.aiSummaryMeta.generatedByAi, true);
    const full = service.getPaperBrief({ paperId: 'a', outlineLimit: 200, outlineMaxDepth: 3, includeAiSummary: false });
    assert.equal(full.outline.returned, 52);
    assert.equal(full.outline.truncated, false);
    assert.equal(full.paper.aiSummary, null);
    for (const section of full.outline.sections) assert.equal(section.pageNumber, section.pageIndex + 1);

    const chunks: any[] = [];
    let offset: number | null = 0;
    do {
      const result = service.readPaperContent({ paperId: 'a', sourceType: 'auto', limit: 100, offset });
      chunks.push(...result.chunks);
      offset = result.nextOffset;
    } while (offset !== null);
    assert.equal(chunks.length, 120);
    assert.equal(new Set(chunks.map((chunk: any) => chunk.pageNumber)).size, 120);
    assert.ok(service.readPaperContent({ paperId: 'a', pageNumber: 19 }).pageNotice);
    const fallback = service.readPaperContent({ paperId: 'a', pageNumber: 117 });
    assert.equal(fallback.fallbackUsed, true);
    assert.equal(fallback.chunks[0].sourceType, 'pdf-text');
    const first = service.readPaperContent({ paperId: 'a', pageStart: 116, pageEnd: 118, limit: 2 });
    assert.deepEqual(first.chunks.map((chunk: any) => chunk.pageNumber), [116, 117]);
    assert.equal(first.matchedTotal, 3);
    assert.equal(first.offset, 0);
    assert.equal(first.hasMore, true);
    assert.equal(first.nextOffset, 2);
    const last = service.readPaperContent({ paperId: 'a', pageStart: 116, pageEnd: 118, limit: 2, offset: first.nextOffset });
    assert.deepEqual(last.chunks.map((chunk: any) => chunk.pageNumber), [118]);
    assert.equal(last.hasMore, false);
    assert.equal(last.nextOffset, null);

    assert.equal(brief.notes.total, 0);
    const stats = service.getPaperBrief({ paperId: 'b' }).notes;
    assert.equal(stats.total, 2);
    assert.equal(stats.directCount, 1);
    assert.equal(stats.linkedCount, 1);
    const found = await service.searchNotes({ paperId: 'b', query: 'alpha', mode: 'keyword' });
    assert.deepEqual(found.notes.map((note: any) => note.id).sort(), ['direct', 'linked']);
    assert.ok(found.warning);

    async function call(name: string, args: Record<string, unknown>) {
      let result: any;
      await handleMessage({ service, message: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, sendResult: (_id: unknown, value: any) => { result = value; }, sendError: (_id: unknown, _code: number, message: string) => { throw new Error(message); } });
      return result;
    }
    const outline = await call('get_paper_outline', { paperId: 'a', outlineLimit: 200 });
    assert.equal(outline.isError, false);
    const payload = JSON.parse(outline.content[0].text);
    assert.deepEqual(payload.ignoredParameters, ['outlineLimit']);
    assert.ok(payload.warning);
    const invalid = await call('update_paper', { paperId: 'a', unknownField: true });
    assert.equal(invalid.isError, true);
  } finally {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
