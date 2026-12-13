import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { createQaSessionStore } = require('../electron/backend/qaSessionStore.cjs');
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { buildMineruCachePathCandidates } = require('../src/shared/mineruCachePaths.cjs');
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
const { handleMessage, parseStructuredErrorText } = require('../electron/mcp/mcpTools.cjs');

function createFixture(prefix: string) {
  const dataDir = mkdtempSync(path.join(tmpdir(), prefix));
  const appPaths = {
    dataDir,
    configPath: path.join(dataDir, '.settings', 'paperquay.config.json'),
    mineruCacheDir: path.join(dataDir, '.mineru-cache'),
    libraryPath: path.join(dataDir, 'paperquay-library.json'),
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
    notesDatabasePath: path.join(dataDir, 'paperquay-notes.sqlite'),
    ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite'),
  };
  return {
    dataDir,
    appPaths,
    cleanup() {
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

function makePaper(id: string, title: string) {
  return {
    id,
    title,
    titleZh: null,
    year: '2024',
    publication: 'AIAA Journal',
    doi: `10.1000/${id}`,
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
    authors: [{ id: `auth_${id}`, name: 'Alice Chen', givenName: 'Alice', familyName: 'Chen', affiliation: null, orcid: null, sortOrder: 0 }],
    tags: [],
    categoryIds: [],
    attachments: [],
    tier: 'T1',
    ragEnabled: true,
  };
}

test('B5: create_note verifies MinerU blockId, rejects hallucinated blockId with INVALID_ANCHOR_BLOCK, and supports non-MinerU page fallback', async () => {
  const fx = createFixture('paperquay-phase4-anchors-');
  const store = createLibraryStore(fx.appPaths);
  let service: any = null;
  try {
    store.savePaper(makePaper('paper_mineru', 'Hover Acoustics Benchmark'));
    store.savePaper(makePaper('paper_pdf_only', 'Unparsed Handbook'));
    store.close();

    // Seed a real MinerU middle.json for paper_mineru
    const cacheCandidate = buildMineruCachePathCandidates(fx.appPaths.mineruCacheDir, {
      workspaceId: 'native-library:paper_mineru',
      itemKey: 'paper_mineru',
      title: 'Hover Acoustics Benchmark',
    })[0];
    mkdirSync(cacheCandidate.directory, { recursive: true });
    writeFileSync(
      path.join(cacheCandidate.directory, 'content_list_v2.json'),
      JSON.stringify([
        [
          {
            type: 'paragraph',
            content: {
              paragraph_content: [{ type: 'text', content: 'Measured broadband noise drops by 4.2 dB at 1800 RPM.' }],
            },
          },
        ],
      ]),
      'utf8',
    );

    // Also seed a rag_chunks fallback entry for another block
    const ragDb = new DatabaseSync(fx.appPaths.ragDatabasePath);
    ragDb.exec(`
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
    `);
    ragDb.prepare(`
      INSERT INTO rag_chunks (document_key, source_type, chunk_id, chunk_index, page_index, block_id, text)
      VALUES (?, 'mineru', 'c1', 0, 2, 'rag-block-p3-0', 'Rotor wake contraction ratio equals 0.78.')
    `).run('paper_mineru');
    ragDb.close();

    service = new PaperQuayKnowledgeService({ dataDir: fx.dataDir, isAppRunning: () => false });

    // 1. Real MinerU blockId + rag_chunks blockId + inline paperquay://anchor link
    const created = service.createNote({
      title: 'Verified Acoustics Card',
      paperId: 'paper_mineru',
      pageKind: 'paper-card',
      content: 'Key result at [P1](paperquay://anchor/anc-1) and wake result at [P3](paperquay://anchor/anc-2).',
      anchors: [
        { id: 'anc-1', paperId: 'paper_mineru', blockId: 'page-1-block-1' },
        { id: 'anc-2', paperId: 'paper_mineru', blockId: 'rag-block-p3-0' },
      ],
    });
    assert.equal(created.note.anchors.length, 2);
    assert.equal(created.note.anchors[0].blockId, 'page-1-block-1');
    assert.equal(created.note.anchors[0].pageIndex, 0);
    assert.match(created.note.anchors[0].excerpt, /4\.2 dB/);
    assert.equal(created.note.anchors[1].blockId, 'rag-block-p3-0');
    assert.equal(created.note.anchors[1].pageIndex, 2);

    const fullNote = service.getNote({ noteId: created.noteId });
    const anchorBlocks = fullNote.note.contentJson.content.filter((node: any) => node.type === 'noteAnchorBlock');
    assert.equal(anchorBlocks.length, 2);
    assert.equal(anchorBlocks[0].attrs.anchorId, 'anc-1');
    assert.equal(anchorBlocks[1].attrs.anchorId, 'anc-2');
    assert.match(JSON.stringify(fullNote.note.contentJson), /"type":"noteAnchorLink","attrs":\{"anchorId":"anc-1"/);

    // 2. Hallucinated blockId -> rejected with INVALID_ANCHOR_BLOCK via MCP envelope
    const responses: any[] = [];
    await handleMessage({
      service,
      message: {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'create_note',
          arguments: {
            title: 'Hallucinated Anchor',
            paperId: 'paper_mineru',
            content: 'Fake block reference',
            anchors: [{ paperId: 'paper_mineru', blockId: 'p99-b999-fake' }],
          },
        },
      },
      sendResult: (_id: unknown, res: any) => responses.push(res),
      sendError: () => {},
    });
    assert.equal(responses[0].isError, true);
    const errEnv = parseStructuredErrorText(responses[0].content[0].text);
    assert.equal(errEnv.errorCode, 'INVALID_ANCHOR_BLOCK');

    // Confirm no stray note was created
    assert.equal(service.searchNotes({ query: 'Hallucinated Anchor' }).notes.length, 0);

    // 3. Non-MinerU paper fallback (pageNumber + excerpt, no blockId) succeeds
    const pdfFallback = service.createNote({
      title: 'Handbook Excerpt',
      paperId: 'paper_pdf_only',
      pageKind: 'excerpt',
      content: 'Boundary layer correction summary.',
      anchors: [
        { paperId: 'paper_pdf_only', pageNumber: 7, excerpt: 'Section 3.2 empirical tip-loss correction.' },
      ],
    });
    assert.equal(pdfFallback.note.anchors.length, 1);
    assert.equal(pdfFallback.note.anchors[0].source, 'pdf');
    assert.equal(pdfFallback.note.anchors[0].pageIndex, 6);
    assert.equal(pdfFallback.note.anchors[0].pdfLocation?.pageNumber, 7);

    // Non-MinerU anchor without excerpt must fail
    assert.throws(
      () => service.createNote({
        title: 'Missing Excerpt',
        paperId: 'paper_pdf_only',
        content: 'Body',
        anchors: [{ paperId: 'paper_pdf_only', pageNumber: 2 }],
      }),
      /non-empty excerpt/i,
    );
  } finally {
    service?.close();
    fx.cleanup();
  }
});

test('B5: fromQaSessionId distills QA session with citations & updates list_qa_sessions undistilledOnly tracking', () => {
  const fx = createFixture('paperquay-phase4-qa-distill-');
  const store = createLibraryStore(fx.appPaths);
  let service: any = null;
  let qaDb: any = null;
  try {
    store.savePaper(makePaper('paper_1', 'Tiltrotor Acoustics Study'));
    store.savePaper(makePaper('paper_2', 'Brief Side Note Paper'));
    store.close();

    qaDb = new DatabaseSync(fx.appPaths.libraryDatabasePath);
    const qaStore = createQaSessionStore(qaDb);

    // Dense session (4 messages, with located citations) on paper_1
    qaStore.upsertSession({
      id: 'sess-dense',
      title: 'Deep Dive on Blade-Vortex Interaction',
      scopeType: 'paper',
      workspaceId: 'native-library:paper_1',
      ragScopeMode: 'current',
      scopePaperIds: ['paper_1'],
      createdAt: 1000,
      updatedAt: 4000,
      messages: [
        { id: 'm1', seq: 0, role: 'user', content: 'What drives BVI noise?', createdAt: 1000 },
        {
          id: 'm2',
          seq: 1,
          role: 'assistant',
          content: 'BVI peaks during descent [1].',
          createdAt: 2000,
          citations: [
            {
              id: 'c1',
              label: '1',
              paperId: 'paper_1',
              paperTitle: 'Tiltrotor Acoustics Study',
              sourceType: 'mineru-markdown',
              pageIndex: 3,
              blockId: 'p3-b2',
              previewText: 'BVI noise peaks at descent angles between 6 and 9 degrees.',
            },
          ],
        },
        { id: 'm3', seq: 2, role: 'user', content: 'How is it mitigated?', createdAt: 3000 },
        {
          id: 'm4',
          seq: 3,
          role: 'assistant',
          content: 'Higher-harmonic pitch control reduces impulsive spikes [2].',
          createdAt: 4000,
          citations: [
            {
              id: 'c2',
              label: '2',
              paperId: 'paper_1',
              paperTitle: 'Tiltrotor Acoustics Study',
              sourceType: 'pdf-text',
              pageIndex: 5,
              previewText: 'HHC reduces peak-to-peak pressure by 3.5 dB.',
            },
          ],
        },
      ],
    });

    // Short session (2 messages) on paper_2
    qaStore.upsertSession({
      id: 'sess-short',
      title: 'Quick Check',
      scopeType: 'paper',
      workspaceId: 'paper_2',
      ragScopeMode: 'current',
      scopePaperIds: ['paper_2'],
      createdAt: 1000,
      updatedAt: 2000,
      messages: [
        { id: 's1', seq: 0, role: 'user', content: 'Summary?', createdAt: 1000 },
        { id: 's2', seq: 1, role: 'assistant', content: 'Short reply.', createdAt: 2000 },
      ],
    });
    qaDb.close();
    qaDb = null;

    service = new PaperQuayKnowledgeService({ dataDir: fx.dataDir, isAppRunning: () => false });

    // Before distillation: dense undistilled scan returns only sess-dense
    const beforeScan = service.listQaSessions({ minMessageCount: 4, undistilledOnly: true });
    assert.equal(beforeScan.sessions.length, 1);
    assert.equal(beforeScan.sessions[0].sessionId, 'sess-dense');
    assert.deepEqual(beforeScan.sessions[0].distilledNoteIds, []);
    assert.equal(beforeScan.sessions[0].paperHasCardNote, false);

    // Distill sess-dense into a paper-card note via fromQaSessionId
    const distilled = service.createNote({
      title: 'BVI 噪声与抑制机制精读卡',
      content: '## 核心结论\n\n下降角 6–9° 触发 BVI 峰值，可通过 HHC 降低 3.5 dB。',
      pageKind: 'paper-card',
      fromQaSessionId: 'sess-dense',
      qaMessageIds: ['m2', 'm4'],
    });
    assert.equal(distilled.note.paperId, 'paper_1');
    assert.equal(distilled.note.pageKind, 'paper-card');
    assert.equal(distilled.note.aiChatId, 'sess-dense');
    assert.deepEqual(distilled.note.aiChatMessageIds, ['m2', 'm4']);
    assert.equal(distilled.note.anchors.length, 2);

    const savedNote = service.getNote({ noteId: distilled.noteId });
    const blocks = savedNote.note.contentJson.content.filter((node: any) => node.type === 'noteAnchorBlock');
    assert.equal(blocks.length, 2);

    // Immediately after distillation: undistilledOnly scan drops sess-dense
    const afterUndistilled = service.listQaSessions({ minMessageCount: 4, undistilledOnly: true });
    assert.equal(afterUndistilled.sessions.length, 0);

    // Full list shows distilledNoteIds & paperHasCardNote = true
    const afterAll = service.listQaSessions({ minMessageCount: 4, undistilledOnly: false });
    assert.equal(afterAll.sessions.length, 1);
    assert.deepEqual(afterAll.sessions[0].distilledNoteIds, [distilled.noteId]);
    assert.equal(afterAll.sessions[0].paperHasCardNote, true);
  } finally {
    qaDb?.close();
    service?.close();
    fx.cleanup();
  }
});
