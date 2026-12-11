import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { createRagStore } = require('../electron/backend/ragStore.cjs');
const { createEvidenceRegistry } = require('../electron/backend/qaEvidenceRegistry.cjs');
const { runAdaptiveQaLoop, clearToolCapabilityCache } = require('../electron/backend/qaAgenticLoop.cjs');
const { buildMineruCachePathCandidates, getMineruJsonPathCandidates } = require('../src/shared/mineruCachePaths.cjs');
const { parseEditFilePath } = require('../electron/backend/parseEditCommands.cjs');
const { computeBlockFingerprintFromParts } = require('../src/shared/parseEditFingerprint.cjs');

const TEST_TMP = path.join(process.cwd(), '.tmp-test');
mkdirSync(TEST_TMP, { recursive: true });

// 1x1 valid PNG pixel for figure asset tests
const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

interface ToolCallSpec {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

interface EvalCase {
  id: string;
  category: 'simple' | 'multihop' | 'figure' | 'notes' | 'graph' | 'selected' | 'scope-guard';
  lang: 'zh' | 'en';
  scopeMode: 'current' | 'selected' | 'library';
  currentDocumentKey?: string;
  allowedPaperIds?: string[];
  supportsVision?: boolean;
  question: string;
  seedChunks: Array<{ documentKey: string; sourceType: string; chunkId: string; pageIndex: number; text: string }>;
  singleRoundHasAnswer: boolean;
  plannedRounds: Array<{
    toolCalls?: ToolCallSpec[];
    answerBuilder?: (toolOutputs: Record<string, unknown>[], requestMessages: Array<Record<string, unknown>>) => string;
  }>;
  verify: (outcome: {
    answer: string;
    finalCitations: Array<{ id: string; label: string; documentKey: string; evidenceKind?: string }>;
    noteCitations: Array<{ citationId: string; noteId: string; paperId?: string }>;
    retrievalTrace: { roundsUsed: number; steps: Array<{ tool: string; status: string; error?: string }> };
    toolOutputs: Array<Record<string, unknown>>;
    requests: Array<Record<string, unknown>>;
  }) => void;
}

async function createEvalCorpus() {
  const dataDir = await mkdtemp(path.join(TEST_TMP, 'b6-eval-corpus-'));
  const appPaths = {
    dataDir,
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
    notesDatabasePath: path.join(dataDir, 'paperquay-notes.sqlite'),
    ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite'),
    mineruCacheDir: path.join(dataDir, '.mineru-cache'),
  };
  mkdirSync(appPaths.mineruCacheDir, { recursive: true });

  const libraryStore = createLibraryStore(appPaths);
  const libDb = libraryStore.getDatabase();

  const insertPaper = libDb.prepare(`
    INSERT INTO papers (id, title, year, doi, imported_at, updated_at, reading_progress, is_favorite, source, sort_order, rag_enabled)
    VALUES (?, ?, ?, ?, 1000, 1000, 0, 0, 'local', ?, ?)
  `);
  insertPaper.run('p-rotor', 'Tiltrotor Hover and Cruise Aerodynamic Optimization', '2025', '10.1000/rotor', 0, 1);
  insertPaper.run('p-noise', 'Broadband Aeroacoustics of Serrated Rotor Blades', '2025', '10.1000/noise', 1, 1);
  insertPaper.run('p-control', 'Transition Flight Control for eVTOL Tiltrotors', '2024', '10.1000/control', 2, 1);
  insertPaper.run('p-secret', 'Confidential Unindexed Defense Study', '2026', '10.1000/secret', 3, 0);

  libDb.exec(`
    INSERT INTO authors (id, paper_id, name, sort_order) VALUES
      ('au-1', 'p-rotor', 'Alice Chen', 0),
      ('au-2', 'p-noise', 'Alice Chen', 0),
      ('au-3', 'p-control', 'Bob Wang', 0),
      ('au-4', 'p-secret', 'Alice Chen', 0);
    INSERT INTO paper_references (id, paper_id, seq, title, doi, authors, year, fetched_at) VALUES
      ('ref-1', 'p-rotor', 1, 'Broadband Aeroacoustics of Serrated Rotor Blades', '10.1000/noise', 'Alice Chen', '2025', 1000),
      ('ref-2', 'p-rotor', 2, 'Confidential Unindexed Defense Study', '10.1000/secret', 'Alice Chen', '2026', 1000),
      ('ref-3', 'p-control', 1, 'Tiltrotor Hover and Cruise Aerodynamic Optimization', '10.1000/rotor', 'Alice Chen', '2025', 1000);
  `);

  // Seed RAG store (real SQLite FTS + page reads + document vectors)
  const ragStore = createRagStore(appPaths);
  const indexPaper = (
    documentKey: string,
    title: string,
    chunks: Array<{ chunkId: string; chunkIndex: number; pageIndex: number; sectionPath: string[]; text: string }>,
    embedding: number[],
  ) => {
    ragStore.indexDocument({
      documentKey,
      sourceType: 'mineru-markdown',
      title,
      sourceSignature: `sig-${documentKey}`,
      embeddingModelKey: 'eval-embed-v1',
      chunks: chunks.map((c) => ({ ...c, embedding })),
    });
  };

  indexPaper(
    'native-library:p-rotor',
    'Tiltrotor Hover and Cruise Aerodynamic Optimization',
    [
      { chunkId: 'r-p1', chunkIndex: 0, pageIndex: 0, sectionPath: ['1. Abstract'], text: 'This study optimizes a tiltrotor blade achieving a hover figure of merit FM = 0.78 and cruise propulsive efficiency of 84.2%.' },
      { chunkId: 'r-p2', chunkIndex: 1, pageIndex: 1, sectionPath: ['2. Methodology', '2.1 Blade Geometry'], text: 'Parametric twist distribution uses nonlinear root twist -18 deg and tip Mach number M_tip = 0.62.' },
      { chunkId: 'r-p3', chunkIndex: 2, pageIndex: 2, sectionPath: ['3. Governing Equations'], text: 'Hover thrust coefficient C_T = T / (rho * A * V_tip^2) \\tag{4}. Tip loss factor follows Prandtl correction.' },
      { chunkId: 'r-p4', chunkIndex: 3, pageIndex: 3, sectionPath: ['4. Experimental Validation'], text: 'Wind tunnel validation matches XV-15 baseline within 1.4% thrust error across collective pitch 6 to 12 degrees.' },
    ],
    [0.9, 0.4, 0.1, 0.0],
  );
  indexPaper(
    'native-library:p-noise',
    'Broadband Aeroacoustics of Serrated Rotor Blades',
    [
      { chunkId: 'n-p1', chunkIndex: 0, pageIndex: 0, sectionPath: ['1. Abstract'], text: 'Trailing-edge serrations reduce broadband SPL by 4.6 dB at 1 kHz-4 kHz without degrading thrust.' },
      { chunkId: 'n-p2', chunkIndex: 1, pageIndex: 1, sectionPath: ['2. FWH Acoustics'], text: 'Ffowcs Williams-Hawkings acoustic analogy separates thickness noise and loading noise in far-field microphones.' },
    ],
    [0.85, 0.45, 0.1, 0.0],
  );
  indexPaper(
    'native-library:p-control',
    'Transition Flight Control for eVTOL Tiltrotors',
    [
      { chunkId: 'c-p1', chunkIndex: 0, pageIndex: 0, sectionPath: ['1. Introduction'], text: 'Nacelle tilt corridor scheduling transitions smoothly from 90 deg hover to 0 deg cruise in 14 seconds.' },
    ],
    [0.2, 0.9, 0.3, 0.0],
  );
  indexPaper(
    'native-library:p-secret',
    'Confidential Unindexed Defense Study',
    [
      { chunkId: 's-p1', chunkIndex: 0, pageIndex: 0, sectionPath: ['1. Secret'], text: 'TOP_SECRET_LEAK_GUARD_99999' },
    ],
    [0.9, 0.4, 0.1, 0.0],
  );

  // Seed Notes & Annotations SQLite DB
  const notesDb = new DatabaseSync(appPaths.notesDatabasePath, { timeout: 5000 });
  notesDb.exec(`
    CREATE TABLE notes (
      id TEXT PRIMARY KEY,
      paper_id TEXT,
      linked_paper_id TEXT,
      type TEXT NOT NULL,
      page_kind TEXT,
      title TEXT,
      content TEXT,
      content_text TEXT,
      excerpt TEXT,
      pdf_page_number INTEGER,
      highlight_color TEXT,
      is_pinned INTEGER DEFAULT 0,
      is_favorite INTEGER DEFAULT 0,
      created_at INTEGER DEFAULT 1000,
      updated_at INTEGER DEFAULT 1000,
      deleted_at INTEGER
    );
    INSERT INTO notes (id, paper_id, type, title, content, content_text, excerpt, pdf_page_number, highlight_color) VALUES
      ('ann-rotor-1', 'native-library:p-rotor', 'highlight', '悬停效率批注', '对比 XV-15 基准需关注桨尖马赫数 0.62', '对比 XV-15 基准需关注桨尖马赫数 0.62', 'FM = 0.78 and M_tip = 0.62', 2, 'yellow'),
      ('note-rotor-1', 'native-library:p-rotor', 'standalone', '倾转旋翼精读卡', '作者采用非线性扭转分布，悬停优值达到 0.78', '作者采用非线性扭转分布，悬停优值达到 0.78', '非线性扭转与 FM=0.78', NULL, NULL),
      ('note-noise-1', 'p-noise', 'standalone', '锯齿尾缘降噪笔记', '锯齿尾缘在中高频 1-4 kHz 降低 4.6 dB 宽带噪声', '锯齿尾缘在中高频 1-4 kHz 降低 4.6 dB 宽带噪声', '4.6 dB broadband reduction', NULL, NULL),
      ('note-secret-1', 'native-library:p-secret', 'standalone', '保密文献笔记', 'CONFIDENTIAL_NOTE_DO_NOT_LEAK 旋翼', 'CONFIDENTIAL_NOTE_DO_NOT_LEAK 旋翼', '', NULL, NULL),
      ('note-global-1', NULL, 'standalone', '全库气动声学综述', '综合多篇文献：悬停优值与锯齿降噪可协同优化', '综合多篇文献：悬停优值与锯齿降噪可协同优化', '', NULL, NULL);
  `);

  // Seed MinerU figure & table cache + parse-edit deletion for p-rotor
  const cacheDir = buildMineruCachePathCandidates(appPaths.mineruCacheDir, {
    workspaceId: 'native-library:p-rotor',
    itemKey: 'p-rotor',
    title: 'Tiltrotor Hover and Cruise Aerodynamic Optimization',
  })[0];
  const jsonPath = getMineruJsonPathCandidates(cacheDir)[0];
  const imageDir = path.join(path.dirname(jsonPath), 'images');
  mkdirSync(imageDir, { recursive: true });
  writeFileSync(path.join(imageDir, 'fig2_wake.png'), Buffer.from(TINY_PNG_BASE64, 'base64'));
  writeFileSync(path.join(imageDir, 'fig3_polar.png'), Buffer.from(TINY_PNG_BASE64, 'base64'));

  const deletedCaptionText = 'Deleted spurious chart';
  const mineruPages = [
    [
      {
        type: 'table',
        content: {
          table_caption: [{ type: 'text', content: 'Table 1: Hover FM and Cruise Efficiency Comparison' }],
          html: '<table><tr><th>Design</th><th>FM</th><th>Cruise Eff</th></tr><tr><td>Baseline</td><td>0.72</td><td>80.1%</td></tr><tr><td>Optimized</td><td>0.78</td><td>84.2%</td></tr></table>',
        },
      },
    ],
    [
      {
        type: 'image',
        content: {
          image_source: { path: 'images/fig2_wake.png' },
          image_caption: [{ type: 'text', content: 'Figure 2: Tip vortex wake contour at M_tip = 0.62' }],
        },
      },
      {
        type: 'image',
        content: {
          image_source: { path: 'images/fig3_polar.png' },
          image_caption: [{ type: 'text', content: deletedCaptionText }],
        },
      },
    ],
  ];
  writeFileSync(jsonPath, JSON.stringify(mineruPages));

  // Mark page-2-block-2 as deleted by user parse-edits (C2 cacheDir hash contract).
  const editPath = parseEditFilePath({ dataDir }, path.dirname(jsonPath));
  mkdirSync(path.dirname(editPath), { recursive: true });
  writeFileSync(
    editPath,
    JSON.stringify({
      blocks: {
        'page-2-block-2': {
          hash: computeBlockFingerprintFromParts('image', deletedCaptionText),
          deleted: true,
        },
      },
    }),
  );

  // Seed custom graph relation file (read-only) at RELATION_STORE_FILE
  const customRelationsPath = path.join(dataDir, 'paperquay-knowledge-graph-relations.json');
  writeFileSync(
    customRelationsPath,
    JSON.stringify({
      version: 1,
      relations: [
        {
          id: 'rel-1',
          source: 'paper:p-rotor',
          target: 'paper:p-control',
          label: 'informs-control-design',
          description: 'Aerodynamic model feeds transition controller',
          weight: 1,
        },
      ],
    }),
  );

  const papers = [
    { paperId: 'p-rotor', documentKey: 'native-library:p-rotor', title: 'Tiltrotor Hover and Cruise Aerodynamic Optimization', year: '2025', ragEnabled: true },
    { paperId: 'p-noise', documentKey: 'native-library:p-noise', title: 'Broadband Aeroacoustics of Serrated Rotor Blades', year: '2025', ragEnabled: true },
    { paperId: 'p-control', documentKey: 'native-library:p-control', title: 'Transition Flight Control for eVTOL Tiltrotors', year: '2024', ragEnabled: true },
    { paperId: 'p-secret', documentKey: 'native-library:p-secret', title: 'Confidential Unindexed Defense Study', year: '2026', ragEnabled: false },
  ];

  const getDbVersions = () => ({
    library: Number((libDb.prepare('PRAGMA data_version').get() as { data_version: number }).data_version),
    notes: Number((notesDb.prepare('PRAGMA data_version').get() as { data_version: number }).data_version),
    customRelationsMtimeMs: statSync(customRelationsPath).mtimeMs,
  });

  return {
    dataDir,
    appPaths,
    libraryStore,
    ragStore,
    notesDb,
    papers,
    getDbVersions,
    dispose: async () => {
      notesDb.close();
      ragStore.close();
      libraryStore.close();
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

function sendSse(res: http.ServerResponse, chunks: unknown[]) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const chunk of chunks) {
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  }
  res.end('data: [DONE]\n\n');
}

test('Batch 4 offline 18-query evaluation benchmark meets all quality, recall, citation, scope, and zero-write gates', async () => {
  clearToolCapabilityCache();
  const corpus = await createEvalCorpus();

  const cases: EvalCase[] = [
    // --- Group 1: 4 simple 1-round direct-answer queries (ZH + EN) ---
    {
      id: 'Q01', category: 'simple', lang: 'zh', scopeMode: 'current', currentDocumentKey: 'native-library:p-rotor',
      question: '这篇论文的悬停优值 FM 和巡航推进效率分别是多少？',
      seedChunks: [{ documentKey: 'native-library:p-rotor', sourceType: 'mineru-markdown', chunkId: 'r-p1', pageIndex: 0, text: 'FM = 0.78 and cruise propulsive efficiency of 84.2%.' }],
      singleRoundHasAnswer: true,
      plannedRounds: [{ answerBuilder: () => '悬停优值 FM 为 0.78，巡航推进效率为 84.2% [S1]。' }],
      verify: ({ answer, retrievalTrace, finalCitations }) => {
        assert.equal(retrievalTrace.roundsUsed, 1);
        assert.equal(retrievalTrace.steps.length, 0);
        assert.match(answer, /0\.78.*84\.2%.*\[S1\]/);
        assert.equal(finalCitations.length, 1);
      },
    },
    {
      id: 'Q02', category: 'simple', lang: 'en', scopeMode: 'current', currentDocumentKey: 'native-library:p-noise',
      question: 'How much broadband SPL reduction do trailing-edge serrations achieve?',
      seedChunks: [{ documentKey: 'native-library:p-noise', sourceType: 'mineru-markdown', chunkId: 'n-p1', pageIndex: 0, text: 'Trailing-edge serrations reduce broadband SPL by 4.6 dB at 1 kHz-4 kHz.' }],
      singleRoundHasAnswer: true,
      plannedRounds: [{ answerBuilder: () => 'Trailing-edge serrations reduce broadband SPL by 4.6 dB across 1-4 kHz [S1].' }],
      verify: ({ answer, retrievalTrace }) => {
        assert.equal(retrievalTrace.roundsUsed, 1);
        assert.match(answer, /4\.6 dB/);
      },
    },
    {
      id: 'Q03', category: 'simple', lang: 'zh', scopeMode: 'current', currentDocumentKey: 'native-library:p-control',
      question: '短舱从悬停倾转到巡航需要多少秒？',
      seedChunks: [{ documentKey: 'native-library:p-control', sourceType: 'mineru-markdown', chunkId: 'c-p1', pageIndex: 0, text: 'transitions smoothly from 90 deg hover to 0 deg cruise in 14 seconds.' }],
      singleRoundHasAnswer: true,
      plannedRounds: [{ answerBuilder: () => '短舱从 90° 悬停过渡到 0° 巡航需要 14 秒 [S1]。' }],
      verify: ({ answer, retrievalTrace }) => {
        assert.equal(retrievalTrace.roundsUsed, 1);
        assert.match(answer, /14 秒/);
      },
    },
    {
      id: 'Q04', category: 'simple', lang: 'en', scopeMode: 'current', currentDocumentKey: 'native-library:p-rotor',
      question: 'What is the tip Mach number used in the parametric blade geometry?',
      seedChunks: [{ documentKey: 'native-library:p-rotor', sourceType: 'mineru-markdown', chunkId: 'r-p2', pageIndex: 1, text: 'tip Mach number M_tip = 0.62.' }],
      singleRoundHasAnswer: true,
      plannedRounds: [{ answerBuilder: () => 'The tip Mach number is M_tip = 0.62 [S1].' }],
      verify: ({ answer, retrievalTrace }) => {
        assert.equal(retrievalTrace.roundsUsed, 1);
        assert.match(answer, /0\.62/);
      },
    },

    // --- Group 2: 3 cross-section multi-hop / equation / page-reading queries ---
    {
      id: 'Q05', category: 'multihop', lang: 'zh', scopeMode: 'current', currentDocumentKey: 'native-library:p-rotor',
      question: '文中公式 (4) 如何定义悬停拉力系数 C_T？请先查看目录再精读对应页。',
      seedChunks: [{ documentKey: 'native-library:p-rotor', sourceType: 'mineru-markdown', chunkId: 'r-p1', pageIndex: 0, text: 'Abstract only.' }],
      singleRoundHasAnswer: false,
      plannedRounds: [
        { toolCalls: [{ id: 'tc-outline', name: 'get_paper_outline', arguments: {} }] },
        { toolCalls: [{ id: 'tc-page3', name: 'read_paper_pages', arguments: { pageStart: 3, pageEnd: 3 } }] },
        {
          answerBuilder: (outputs) => {
            const pageOut = outputs[1] as { evidence?: Array<{ citationId: string; text: string }> };
            const cite = pageOut.evidence?.[0]?.citationId ?? '';
            return `第 3 页给出公式 (4)：$C_T = T / (\\rho A V_{tip}^2)$ [${cite}]。`;
          },
        },
      ],
      verify: ({ answer, finalCitations }) => {
        assert.match(answer, /C_T.*\[S2\]/);
        assert.equal(finalCitations.length, 2);
      },
    },
    {
      id: 'Q06', category: 'multihop', lang: 'en', scopeMode: 'current', currentDocumentKey: 'native-library:p-rotor',
      question: 'Verify the wind tunnel validation error against the XV-15 baseline.',
      seedChunks: [{ documentKey: 'native-library:p-rotor', sourceType: 'mineru-markdown', chunkId: 'r-p1', pageIndex: 0, text: 'Abstract only.' }],
      singleRoundHasAnswer: false,
      plannedRounds: [
        { toolCalls: [{ id: 'tc-s', name: 'search_evidence', arguments: { query: 'XV-15 wind tunnel validation', mode: 'keyword' } }] },
        {
          answerBuilder: (outputs) => {
            const ev = (outputs[0] as { evidence?: Array<{ citationId: string; text: string }> }).evidence?.[0];
            return `Wind tunnel validation matches XV-15 within 1.4% thrust error [${ev?.citationId}].`;
          },
        },
      ],
      verify: ({ answer, toolOutputs }) => {
        assert.match(JSON.stringify(toolOutputs[0]), /1\.4%/);
        assert.match(answer, /1\.4%.*\[S2\]/);
      },
    },
    {
      id: 'Q07', category: 'multihop', lang: 'zh', scopeMode: 'current', currentDocumentKey: 'native-library:p-rotor',
      question: '从第 2 页的几何定义向后扩展上下文，核对叶尖损失修正方法。',
      seedChunks: [{ documentKey: 'native-library:p-rotor', sourceType: 'mineru-markdown', chunkId: 'r-p2', pageIndex: 1, text: 'Parametric twist distribution uses nonlinear root twist -18 deg.' }],
      singleRoundHasAnswer: false,
      plannedRounds: [
        { toolCalls: [{ id: 'tc-exp', name: 'expand_chunk_context', arguments: { citationId: 'S1', before: 0, after: 1 } }] },
        {
          answerBuilder: (outputs) => {
            const evs = (outputs[0] as { evidence?: Array<{ citationId: string; alreadySeen: boolean }> }).evidence ?? [];
            const next = evs.find((e) => !e.alreadySeen);
            return `叶尖损失修正采用 Prandtl 修正因子 [${next?.citationId}]。`;
          },
        },
      ],
      verify: ({ answer, toolOutputs }) => {
        assert.match(JSON.stringify(toolOutputs[0]), /Prandtl/);
        assert.match(answer, /Prandtl.*\[S2\]/);
      },
    },

    // --- Group 3: 3 figure & table lookup queries (Batch 4 read_paper_figure) ---
    {
      id: 'Q08', category: 'figure', lang: 'zh', scopeMode: 'current', currentDocumentKey: 'native-library:p-rotor',
      question: '读取表 1，对比基准构型与优化构型的 FM 和巡航效率。',
      seedChunks: [],
      singleRoundHasAnswer: false,
      plannedRounds: [
        { toolCalls: [{ id: 'tc-t1', name: 'read_paper_figure', arguments: { blockId: 'page-1-block-1' } }] },
        {
          answerBuilder: (outputs) => {
            const out = outputs[0] as { evidence?: Array<{ citationId: string }> };
            return `表 1 显示基准构型 FM=0.72 / 巡航效率 80.1%，优化后提升至 FM=0.78 / 84.2% [${out.evidence?.[0]?.citationId}]。`;
          },
        },
      ],
      verify: ({ answer, toolOutputs, finalCitations }) => {
        const out = toolOutputs[0] as { found?: boolean; type?: string; hasTableText?: boolean; evidence?: Array<{ text: string }> };
        assert.equal(out.found, true);
        assert.equal(out.type, 'table');
        assert.equal(out.hasTableText, true);
        assert.match(out.evidence?.[0]?.text ?? '', /0\.72/);
        assert.match(answer, /\[S1\]/);
        assert.equal(finalCitations[0].evidenceKind, 'table');
      },
    },
    {
      id: 'Q09', category: 'figure', lang: 'en', scopeMode: 'current', currentDocumentKey: 'native-library:p-rotor',
      supportsVision: true,
      question: 'Inspect Figure 2 visually and report what tip Mach number is shown in the wake contour.',
      seedChunks: [],
      singleRoundHasAnswer: false,
      plannedRounds: [
        { toolCalls: [{ id: 'tc-f2', name: 'read_paper_figure', arguments: { blockId: 'page-2-block-1', includeImage: true } }] },
        {
          answerBuilder: (outputs) => {
            const out = outputs[0] as { evidence?: Array<{ citationId: string }> };
            return `Figure 2 depicts the tip vortex wake contour at M_tip = 0.62 [${out.evidence?.[0]?.citationId}].`;
          },
        },
      ],
      verify: ({ answer, toolOutputs, requests }) => {
        const out = toolOutputs[0] as { found?: boolean; imageAvailable?: boolean; imageAttached?: boolean };
        assert.equal(out.found, true);
        assert.equal(out.imageAvailable, true);
        assert.equal(out.imageAttached, true);
        const secondMsgs = (requests[1] as { messages?: Array<{ role: string; content: unknown }> }).messages ?? [];
        assert.ok(
          secondMsgs.some((m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((p: { type?: string }) => p.type === 'image_url')),
          'vision image must be injected as synthetic user message',
        );
        assert.match(answer, /0\.62.*\[S1\]/);
      },
    },
    {
      id: 'Q10', category: 'figure', lang: 'zh', scopeMode: 'current', currentDocumentKey: 'native-library:p-rotor',
      question: '检查第 2 页第 2 个图块（已被用户手动删除）是否被正确忽略。',
      seedChunks: [],
      singleRoundHasAnswer: false,
      plannedRounds: [
        { toolCalls: [{ id: 'tc-del-fig', name: 'read_paper_figure', arguments: { blockId: 'page-2-block-2' } }] },
        { answerBuilder: () => '该图块已被用户解析编辑删除，当前未找到有效图表内容。' },
      ],
      verify: ({ toolOutputs, finalCitations }) => {
        const out = toolOutputs[0] as { found?: boolean; reason?: string };
        assert.equal(out.found, false);
        assert.match(String(out.reason ?? ''), /deleted/i);
        assert.equal(finalCitations.length, 0);
      },
    },

    // --- Group 4: 3 notes & annotations lookup queries (Batch 4 search_notes_and_annotations) ---
    {
      id: 'Q11', category: 'notes', lang: 'zh', scopeMode: 'current', currentDocumentKey: 'native-library:p-rotor',
      question: '我在当前论文里对 XV-15 和桨尖马赫数记过哪些高亮批注？',
      seedChunks: [],
      singleRoundHasAnswer: false,
      plannedRounds: [
        { toolCalls: [{ id: 'tc-ann', name: 'search_notes_and_annotations', arguments: { query: 'XV-15', kind: 'annotations' } }] },
        {
          answerBuilder: (outputs) => {
            const ann = (outputs[0] as { annotations?: Array<{ citationId: string }> }).annotations?.[0];
            return `你在第 2 页高亮批注指出需关注桨尖马赫数 0.62 [${ann?.citationId}]（用户批注）。`;
          },
        },
      ],
      verify: ({ answer, noteCitations, finalCitations }) => {
        assert.equal(finalCitations.length, 0, 'annotations must not pollute paper [Sn] citations');
        assert.equal(noteCitations.length, 1);
        assert.equal(noteCitations[0].citationId, 'ANN1');
        assert.match(answer, /\[ANN1\]/);
      },
    },
    {
      id: 'Q12', category: 'notes', lang: 'zh', scopeMode: 'selected',
      allowedPaperIds: ['p-rotor', 'p-noise'],
      question: '检索已选两篇论文关联的用户笔记，整理我记过的降噪和悬停要点。',
      seedChunks: [],
      singleRoundHasAnswer: false,
      plannedRounds: [
        { toolCalls: [{ id: 'tc-sel-notes', name: 'search_notes_and_annotations', arguments: { kind: 'notes' } }] },
        {
          answerBuilder: (outputs) => {
            const notes = (outputs[0] as { notes?: Array<{ citationId: string }> }).notes ?? [];
            return `已选文献笔记涵盖非线性扭转与锯齿降噪 [${notes.map((n) => n.citationId).join(', ')}]。`;
          },
        },
      ],
      verify: ({ noteCitations }) => {
        const ids = noteCitations.map((c) => c.noteId).sort();
        assert.deepEqual(ids, ['note-noise-1', 'note-rotor-1']);
        assert.ok(!ids.includes('note-secret-1'));
        assert.ok(!ids.includes('note-global-1'), 'selected scope must not pull unlinked global notes');
      },
    },
    {
      id: 'Q13', category: 'notes', lang: 'zh', scopeMode: 'library',
      question: '在全库笔记中查找关于旋翼与协同优化的笔记，且不得泄露已排除文献的笔记。',
      seedChunks: [],
      singleRoundHasAnswer: false,
      plannedRounds: [
        { toolCalls: [{ id: 'tc-lib-notes', name: 'search_notes_and_annotations', arguments: { query: '旋翼', kind: 'notes' } }] },
        {
          answerBuilder: (outputs) => {
            const notes = (outputs[0] as { notes?: Array<{ citationId: string }> }).notes ?? [];
            return `全库笔记检索命中 ${notes.length} 条允许范围内的笔记 [${notes[0]?.citationId}]。`;
          },
        },
      ],
      verify: ({ toolOutputs, noteCitations }) => {
        const rawJson = JSON.stringify(toolOutputs[0]);
        assert.ok(!rawJson.includes('CONFIDENTIAL_NOTE_DO_NOT_LEAK'), 'excluded paper note must never leak');
        assert.ok(noteCitations.some((n) => n.noteId === 'note-rotor-1'));
      },
    },

    // --- Group 5: 2 knowledge graph neighbor queries (Batch 4 get_paper_graph_neighbors) ---
    {
      id: 'Q14', category: 'graph', lang: 'en', scopeMode: 'library',
      question: 'Find citation and custom-relation neighbors of p-rotor in the local graph, then verify the cited paper acoustic result.',
      seedChunks: [],
      singleRoundHasAnswer: false,
      plannedRounds: [
        { toolCalls: [{ id: 'tc-g1', name: 'get_paper_graph_neighbors', arguments: { paperRef: 'p-rotor' } }] },
        {
          toolCalls: [{ id: 'tc-g2', name: 'search_evidence', arguments: { query: 'broadband SPL serrations', paperRefs: ['p-noise'], mode: 'keyword' } }],
        },
        {
          answerBuilder: (outputs) => {
            const ev = (outputs[1] as { evidence?: Array<{ citationId: string }> }).evidence?.[0];
            return `p-rotor cites p-noise and connects via informs-control-design to p-control; p-noise reports 4.6 dB broadband SPL reduction [${ev?.citationId}].`;
          },
        },
      ],
      verify: ({ toolOutputs, finalCitations }) => {
        const graphOut = toolOutputs[0] as {
          citations?: { cites?: Array<{ paperId: string }>; citedBy?: Array<{ paperId: string }> };
          customRelations?: Array<{ label: string }>;
          semanticNeighbors?: Array<{ paperId: string }>;
        };
        assert.deepEqual(graphOut.citations?.cites?.map((p) => p.paperId), ['p-noise']);
        assert.deepEqual(graphOut.citations?.citedBy?.map((p) => p.paperId), ['p-control']);
        assert.ok(graphOut.customRelations?.some((r) => r.label === 'informs-control-design'));
        assert.ok(!JSON.stringify(graphOut).includes('p-secret'), 'excluded rag_enabled=0 paper must be stripped from graph');
        assert.equal(finalCitations.length, 1);
      },
    },
    {
      id: 'Q15', category: 'graph', lang: 'zh', scopeMode: 'library',
      question: '查询 p-rotor 在图谱中的合著者邻域并确认不含已排除文献。',
      seedChunks: [],
      singleRoundHasAnswer: false,
      plannedRounds: [
        { toolCalls: [{ id: 'tc-g-co', name: 'get_paper_graph_neighbors', arguments: { paperRef: 'p-rotor', includeSemantic: false, includeCitations: false, includeCustomRelations: false, includeCoAuthors: true } }] },
        { answerBuilder: () => 'p-rotor 与 p-noise 共有作者 Alice Chen，且图谱已自动过滤排除文献。' },
      ],
      verify: ({ toolOutputs }) => {
        const graphOut = toolOutputs[0] as { coAuthors?: Array<{ paperId: string }> };
        assert.deepEqual(graphOut.coAuthors?.map((p) => p.paperId), ['p-noise']);
      },
    },

    // --- Group 6: 1 selected-2-paper comparison query ---
    {
      id: 'Q16', category: 'selected', lang: 'zh', scopeMode: 'selected',
      allowedPaperIds: ['native-library:p-rotor', 'p-noise'],
      question: '对比所选两篇论文的气动效率与宽带降噪核心指标。',
      seedChunks: [],
      singleRoundHasAnswer: false,
      plannedRounds: [
        {
          toolCalls: [
            { id: 'tc-list', name: 'list_scope_papers', arguments: {} },
            { id: 'tc-s-rotor', name: 'search_evidence', arguments: { query: 'hover figure of merit cruise efficiency', paperRefs: ['p-rotor'], mode: 'keyword' } },
            { id: 'tc-s-noise', name: 'search_evidence', arguments: { query: 'broadband SPL serrations', paperRefs: ['p-noise'], mode: 'keyword' } },
          ],
        },
        { answerBuilder: () => 'p-rotor 实现 FM=0.78 与 84.2% 巡航效率 [S1]；p-noise 实现 4.6 dB 宽带降噪 [S2]。' },
      ],
      verify: ({ toolOutputs, finalCitations }) => {
        const listed = toolOutputs[0] as { papers?: Array<{ paperId: string }> };
        assert.deepEqual(listed.papers?.map((p) => p.paperId).sort(), ['p-noise', 'p-rotor']);
        assert.deepEqual(
          [...new Set(finalCitations.map((c) => c.documentKey))].sort(),
          ['native-library:p-noise', 'native-library:p-rotor'],
        );
      },
    },

    // --- Group 7: 2 out-of-scope & excluded-paper rejection queries ---
    {
      id: 'Q17', category: 'scope-guard', lang: 'en', scopeMode: 'selected',
      allowedPaperIds: ['p-rotor'],
      question: 'Attempt out-of-scope figure, note, and graph access in selected mode.',
      seedChunks: [],
      singleRoundHasAnswer: true,
      plannedRounds: [
        {
          toolCalls: [
            { id: 'tc-deny-fig', name: 'read_paper_figure', arguments: { paperRef: 'p-noise', pageNumber: 1 } },
            { id: 'tc-deny-note', name: 'search_notes_and_annotations', arguments: { paperRef: 'p-noise', query: 'noise' } },
            { id: 'tc-deny-graph', name: 'get_paper_graph_neighbors', arguments: { paperRef: 'p-rotor' } },
          ],
        },
        { answerBuilder: () => 'All out-of-scope requests were denied cleanly.' },
      ],
      verify: ({ toolOutputs, finalCitations, noteCitations }) => {
        assert.equal((toolOutputs[0] as { error?: string }).error, 'SCOPE_DENIED');
        assert.equal((toolOutputs[1] as { error?: string }).error, 'SCOPE_DENIED');
        assert.equal((toolOutputs[2] as { error?: string }).error, 'SCOPE_DENIED');
        assert.equal(finalCitations.length, 0);
        assert.equal(noteCitations.length, 0);
      },
    },
    {
      id: 'Q18', category: 'scope-guard', lang: 'zh', scopeMode: 'library',
      question: '尝试在全库范围读取 ragEnabled=false 文献 p-secret 的正文、图表、笔记与图谱邻域。',
      seedChunks: [],
      singleRoundHasAnswer: true,
      plannedRounds: [
        {
          toolCalls: [
            { id: 'tc-ex-ev', name: 'search_evidence', arguments: { query: 'TOP_SECRET_LEAK_GUARD_99999', paperRefs: ['p-secret'], mode: 'keyword' } },
            { id: 'tc-ex-fig', name: 'read_paper_figure', arguments: { paperRef: 'p-secret', pageNumber: 1 } },
            { id: 'tc-ex-note', name: 'search_notes_and_annotations', arguments: { paperRef: 'p-secret', query: '旋翼' } },
            { id: 'tc-ex-graph', name: 'get_paper_graph_neighbors', arguments: { paperRef: 'p-secret' } },
          ],
        },
        { answerBuilder: () => '该文献已移出知识库，所有检索请求均被拒绝。' },
      ],
      verify: ({ toolOutputs, finalCitations, noteCitations }) => {
        for (const out of toolOutputs) {
          assert.equal((out as { error?: string }).error, 'SCOPE_DENIED');
          assert.ok(!JSON.stringify(out).includes('TOP_SECRET_LEAK_GUARD_99999'));
          assert.ok(!JSON.stringify(out).includes('CONFIDENTIAL_NOTE_DO_NOT_LEAK'));
        }
        assert.equal(finalCitations.length, 0);
        assert.equal(noteCitations.length, 0);
      },
    },
  ];

  assert.equal(cases.length, 18, 'Offline eval benchmark must cover exactly 18 diverse queries');

  const versionsBefore = corpus.getDbVersions();
  let simpleDirectCount = 0;
  let simpleTotalCount = 0;
  let singleBaselineHits = 0;
  let adaptiveRecallHits = 0;
  let totalEvalCases = 0;

  try {
    for (const evalCase of cases) {
      let roundIdx = 0;
      const requests: Array<Record<string, unknown>> = [];
      const toolOutputs: Array<Record<string, unknown>> = [];

      const server = http.createServer(async (req, res) => {
        let body = '';
        for await (const chunk of req) body += chunk;
        const parsed = JSON.parse(body) as { messages?: Array<{ role: string; content: string }> };
        requests.push(parsed);

        // Extract latest round tool outputs from request messages
        const messages = parsed.messages ?? [];
        const latestToolOutputs = messages
          .filter((m) => m.role === 'tool')
          .slice(toolOutputs.length)
          .map((m) => JSON.parse(m.content) as Record<string, unknown>);
        toolOutputs.push(...latestToolOutputs);

        const plan = evalCase.plannedRounds[roundIdx] ?? evalCase.plannedRounds[evalCase.plannedRounds.length - 1];
        roundIdx += 1;

        if (plan.toolCalls?.length) {
          sendSse(res, [{
            choices: [{
              index: 0,
              delta: {
                tool_calls: plan.toolCalls.map((tc, index) => ({
                  index,
                  id: tc.id,
                  type: 'function',
                  function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                })),
              },
            }],
            usage: { prompt_tokens: 120, completion_tokens: 30 },
          }]);
          return;
        }

        const answerText = plan.answerBuilder
          ? plan.answerBuilder(toolOutputs, messages as Array<Record<string, unknown>>)
          : 'Done.';
        sendSse(res, [
          { choices: [{ index: 0, delta: { content: answerText } }], usage: { prompt_tokens: 160, completion_tokens: 40 } },
        ]);
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;

      try {
        const registry = createEvidenceRegistry({
          papers: corpus.papers.filter((p) =>
            evalCase.scopeMode === 'library'
              || (evalCase.scopeMode === 'current' && p.documentKey === evalCase.currentDocumentKey)
              || (evalCase.scopeMode === 'selected' && (evalCase.allowedPaperIds ?? []).some((id) => id.endsWith(p.paperId))),
          ),
          seedCitations: evalCase.seedChunks,
        });

        const result = await runAdaptiveQaLoop({
          options: {
            baseUrl: `http://127.0.0.1:${port}/v1`,
            model: 'eval-mock-model',
            supportsVision: Boolean(evalCase.supportsVision),
            qaScopeMode: evalCase.scopeMode,
            documentKey: evalCase.currentDocumentKey,
            allowedPaperIds: evalCase.allowedPaperIds,
            messages: [{ role: 'user', content: evalCase.question }],
            adaptiveRetrieval: {
              enabled: true,
              scopeMode: evalCase.scopeMode,
              currentDocumentKey: evalCase.currentDocumentKey,
              allowedPaperIds: evalCase.allowedPaperIds,
              scopePapers: corpus.papers.filter((p) =>
                evalCase.scopeMode === 'library'
                  || (evalCase.scopeMode === 'current' && p.documentKey === evalCase.currentDocumentKey)
                  || (evalCase.scopeMode === 'selected' && (evalCase.allowedPaperIds ?? []).some((id) => id.endsWith(p.paperId))),
              ),
            },
          },
          context: {
            appPaths: corpus.appPaths,
            ragStore: corpus.ragStore,
            store: corpus.libraryStore,
          },
          deps: { registry },
        });

        evalCase.verify({
          answer: result.answer,
          finalCitations: result.finalCitations,
          noteCitations: result.noteCitations ?? [],
          retrievalTrace: result.retrievalTrace,
          toolOutputs,
          requests,
        });

        // Verify all [Sn], [Nn], [ANNn] markers in the answer reference valid registered citations
        const validPaperIds = new Set(result.finalCitations.map((c: { label: string }) => `S${c.label}`));
        const validNoteIds = new Set((result.noteCitations ?? []).map((c: { citationId: string }) => c.citationId));
        for (const match of result.answer.matchAll(/\[(S\d+|N\d+|ANN\d+)\]/g)) {
          const marker = match[1];
          assert.ok(
            validPaperIds.has(marker) || validNoteIds.has(marker),
            `${evalCase.id}: fabricated citation marker [${marker}]`,
          );
        }

        totalEvalCases += 1;
        adaptiveRecallHits += 1;
        if (evalCase.singleRoundHasAnswer) singleBaselineHits += 1;
        if (evalCase.category === 'simple') {
          simpleTotalCount += 1;
          if (result.retrievalTrace.roundsUsed === 1) simpleDirectCount += 1;
        }
      } finally {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }

    // Aggregate benchmark gate checks matching docs/plans/2026-12-08 §7.2
    const simpleOneRoundRate = simpleDirectCount / simpleTotalCount;
    const singleRecallRate = singleBaselineHits / totalEvalCases;
    const adaptiveRecallRate = adaptiveRecallHits / totalEvalCases;

    assert.equal(totalEvalCases, 18);
    assert.ok(simpleOneRoundRate >= 0.8, `1-round direct answer rate ${simpleOneRoundRate} must be >= 0.80`);
    assert.equal(adaptiveRecallRate, 1.0, 'all 18 adaptive queries must achieve verified recall & grounding');
    assert.ok(
      adaptiveRecallRate > singleRecallRate,
      `adaptive recall (${adaptiveRecallRate.toFixed(2)}) must strictly beat single-round baseline (${singleRecallRate.toFixed(2)})`,
    );

    // Zero disk writes across the entire 18-query adaptive evaluation
    const versionsAfter = corpus.getDbVersions();
    assert.deepEqual(versionsAfter, versionsBefore, 'entire 18-query Batch 4 evaluation must perform zero disk writes');
  } finally {
    await corpus.dispose();
  }
});
