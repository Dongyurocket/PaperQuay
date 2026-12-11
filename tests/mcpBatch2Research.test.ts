import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
const { buildMineruCachePathCandidates, getMineruJsonPathCandidates } = require('../src/shared/mineruCachePaths.cjs');
const { computeLocatorState, aggregateLocatorState } = require('../src/shared/locatorState.cjs');

function cleanup(dir: string) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
}

function seedLibrary(dir: string) {
  const store = createLibraryStore({ dataDir: dir, libraryDatabasePath: path.join(dir, 'paperquay-library.sqlite') });
  store.savePaper({
    id: 'p1',
    title: 'Paper One',
    year: '2025',
    authors: [],
    tags: [],
    keywords: [],
    categoryIds: [],
    attachments: [],
    importedAt: 1,
    updatedAt: 1,
  });
  store.savePaper({
    id: 'p2',
    title: 'Paper Two',
    year: '2024',
    authors: [],
    tags: [],
    keywords: [],
    categoryIds: [],
    attachments: [],
    importedAt: 2,
    updatedAt: 2,
  });
  store.close();
}

function seedRag(dir: string) {
  const db = new DatabaseSync(path.join(dir, 'paperquay-rag.sqlite'));
  db.exec(`
    CREATE TABLE rag_chunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      document_key TEXT NOT NULL,
      source_type TEXT NOT NULL,
      chunk_id TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      page_index INTEGER,
      block_id TEXT,
      text TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE rag_chunks_fts USING fts5(
      text, content='rag_chunks', content_rowid='id', tokenize='unicode61'
    );
    CREATE TRIGGER rag_chunks_ai AFTER INSERT ON rag_chunks BEGIN
      INSERT INTO rag_chunks_fts(rowid, text) VALUES (new.id, new.text);
    END;
    CREATE TABLE rag_indexes (
      document_key TEXT NOT NULL,
      source_type TEXT NOT NULL,
      status TEXT NOT NULL,
      indexed_at INTEGER NOT NULL
    );
  `);
  db.exec(`
    INSERT INTO rag_chunks (document_key, source_type, chunk_id, chunk_index, page_index, block_id, text)
    VALUES
      ('p1', 'mineru-markdown', 'c1', 0, 0, 'b1', 'alpha evidence'),
      ('p1', 'mineru-markdown', 'c2', 1, 1, 'b2', '${'anchor evidence '.repeat(60)}'),
      ('p1', 'mineru-markdown', 'c3', 2, 2, 'b3', 'neighbor evidence'),
      ('p1', 'pdf-text', 'pdf-anchor', 1, 1, 'pdf-b2', 'pdf anchor evidence'),
      ('p2', 'mineru-markdown', 'c4', 0, 0, 'b4', 'alpha second paper');
    INSERT INTO rag_indexes (document_key, source_type, status, indexed_at)
    VALUES
      ('p1', 'mineru-markdown', 'ready', 1),
      ('p1', 'pdf-text', 'ready', 1),
      ('p2', 'mineru-markdown', 'ready', 1);
  `);
  db.close();
}

function seedQa(dir: string) {
  const db = new DatabaseSync(path.join(dir, 'paperquay-library.sqlite'));
  db.exec(`
    INSERT INTO qa_sessions (
      id, scope_type, workspace_id, title, rag_scope_mode,
      scope_paper_ids_json, preset_id, created_at, updated_at
    ) VALUES
      ('s1', 'paper', 'p1', 'Alpha discussion', 'selected', '["p1","p2"]', 'preset-a', 1, 3),
      ('s2', 'global', NULL, 'Global discussion', 'library', '[]', NULL, 2, 2);
    INSERT INTO qa_messages (
      id, session_id, seq, role, content, thinking, thinking_duration_ms,
      model_id, model_label, render_mode, qa_context_json, retrieval_trace_json,
      citations_json, attachments_meta_json, created_at
    ) VALUES
      ('m1', 's1', 0, 'user', 'What is alpha?', NULL, NULL, NULL, NULL, NULL, '{"paperId":"p1"}', '{"round":1}', '[{"pageNumber":1}]', '[{"id":"a1","name":"x"}]', 1),
      ('m2', 's1', 1, 'assistant', 'Alpha is evidence.', 'private thinking', 12, 'model-1', 'Model', 'markdown', NULL, '{"round":2}', '[]', '[]', 3);
  `);
  db.close();
}

test('locator state computes and aggregates deterministic evidence location levels', () => {
  assert.equal(computeLocatorState({ paperId: 'p1', pageNumber: 2 }), 'page-grounded');
  assert.equal(computeLocatorState({ paperId: 'p1', pageIndex: 0, fallbackOnly: true, blockId: 'b1' }), 'structure-grounded');
  assert.equal(computeLocatorState({ blockId: 'b1' }), 'structure-grounded');
  assert.equal(computeLocatorState({}), 'source-limited');
  assert.equal(aggregateLocatorState([{ locatorState: 'source-limited' }, { locatorState: 'structure-grounded' }]), 'structure-grounded');
  assert.equal(aggregateLocatorState([{ locatorState: 'page-grounded' }]), 'page-grounded');
});

test('Batch 2 retrieval, anchored reading, paper briefs, MinerU catalog, and QA sessions stay read-only', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'paperquay-mcp-batch2-'));
  try {
    seedLibrary(dir);
    seedRag(dir);
    seedQa(dir);

    const service = new PaperQuayKnowledgeService({ dataDir: dir, isAppRunning: () => false });
    const search = await service.searchKnowledgeBase({ query: 'alpha', paperIds: ['p1', 'p2'], mode: 'keyword' });
    assert.deepEqual(search.scopePaperIds, ['p1', 'p2']);
    assert.ok(search.results.every((item: any) => item.locatorState === 'page-grounded'));

    const anchored = service.readPaperContent({
      paperId: 'p1',
      blockId: 'b2',
      around: 1,
      maxChars: 500,
    });
    assert.equal(anchored.anchorBlockId, 'b2');
    assert.equal(anchored.chunks.length, 2);
    assert.equal(anchored.chunks[0].isAnchor, false);
    assert.equal(anchored.chunks[1].isAnchor, true);
    assert.equal(anchored.truncated, true);
    assert.ok(anchored.returnedChars <= 500);
    assert.equal(anchored.locatorState, 'page-grounded');

    const pdfAnchored = service.readPaperContent({
      paperId: 'p1',
      blockId: 'pdf-b2',
      sourceType: 'auto',
      around: 0,
      maxChars: 500,
    });
    assert.equal(pdfAnchored.chunks.length, 1);
    assert.equal(pdfAnchored.chunks[0].sourceType, 'pdf-text');
    assert.equal(pdfAnchored.chunks[0].isAnchor, true);

    const missingAnchor = service.readPaperContent({ paperId: 'p1', chunkId: 'missing', around: 2 });
    assert.equal(missingAnchor.chunks.length, 0);
    assert.match(missingAnchor.message, /No matching/);

    const briefs = service.getPapersBrief({ paperIds: ['p1', 'p1', 'missing'], includeAiSummary: false });
    assert.equal(briefs.count, 1);
    assert.deepEqual(briefs.missingPaperIds, ['missing']);
    assert.equal(briefs.papers[0].paper.paperId, 'p1');

    const sessions = service.listQaSessions({ paperId: 'p1', query: 'alpha' });
    assert.equal(sessions.total, 1);
    assert.equal(sessions.matchedTotal, 1);
    assert.equal(sessions.sessions[0].sessionId, 's1');
    assert.deepEqual(sessions.sessions[0].scopePaperIds, ['p1', 'p2']);
    const session = service.getQaSession({ sessionId: 's1', includeThinking: false });
    assert.equal(session.messages.length, 2);
    assert.deepEqual(session.messages[0].qaContext, { paperId: 'p1' });
    assert.equal(session.messages[1].thinking, undefined);
    assert.deepEqual(session.messages[0].attachmentsMeta, [{ id: 'a1', name: 'x' }]);

    service.close();
  } finally {
    cleanup(dir);
  }
});

test('list_paper_figures_and_tables uses normalized blocks, repairs, and explicit chart filtering', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'paperquay-mcp-batch2-figures-'));
  try {
    seedLibrary(dir);
    const service = new PaperQuayKnowledgeService({ dataDir: dir, isAppRunning: () => false });
    const cache = buildMineruCachePathCandidates(service.resolveMineruCacheDir(), {
      workspaceId: 'native-library:p1', itemKey: 'p1', title: 'Paper One',
    })[0];
    mkdirSync(path.join(cache.directory, 'images'), { recursive: true });
    writeFileSync(path.join(cache.directory, 'images', 'chart.png'), Buffer.from([1, 2, 3]));
    const jsonPath = getMineruJsonPathCandidates(cache)[0];
    writeFileSync(jsonPath, JSON.stringify([[
      { type: 'image', content: { image_source: { path: 'images/chart.png' }, image_caption: [{ content: 'Figure 1' }] } },
      { type: 'image', content: { image_source: { path: 'images/chart.png' }, image_caption: [{ content: 'Chart 1' }] } },
      { type: 'table', content: { table_caption: [{ content: 'Table 1' }], table_body: '<table><tr><td>A</td></tr></table>' } },
      { type: 'equation', content: { latex: 'x = y' } },
      { type: 'text', content: { math_content: '\\alpha + \\beta' } },
    ]]));
    const all = service.listPaperFiguresAndTables({ paperId: 'p1' });
    assert.equal(all.matchedTotal, 5);
    assert.equal(all.countsByKind.image, 1);
    assert.equal(all.countsByKind.chart, 1);
    assert.equal(all.countsByKind.table, 1);
    assert.equal(all.countsByKind.equation, 2);
    assert.equal(all.items.find((item: any) => item.previewText === '\\alpha + \\beta')?.kind, 'equation');
    const images = service.listPaperFiguresAndTables({ paperId: 'p1', kinds: ['image'] });
    assert.equal(images.items.length, 1);
    assert.equal(images.items[0].hasImageAsset, true);
    service.close();
  } finally {
    cleanup(dir);
  }
});
