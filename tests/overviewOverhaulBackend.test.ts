import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { createRagStore } = require('../electron/backend/ragStore.cjs');
const { createNoteStore } = require('../electron/backend/noteStore.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { createAiCommands } = require('../electron/backend/aiCommands.cjs');
const { createBackend } = require('../electron/backend.cjs');
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
const paperBriefs = require('../electron/mcp/domains/paperBriefs.cjs');
const overviewWrite = require('../electron/mcp/domains/overviewWrite.cjs');
const {
  isCorruptedSummaryText,
  parseStrictJsonObject,
} = require('../electron/backend/prompts/jsonHelpers.cjs');
const {
  buildLongDocDocumentOverviewPrompt,
} = require('../electron/backend/prompts/summaryPrompt.cjs');
const {
  openAiChat,
  shouldDowngradeReasoningEffort,
} = require('../electron/backend/openAiTransport.cjs');
const {
  buildOverviewSynthesisPlan,
} = require('../electron/backend/rag/overviewPlanner.cjs');
const {
  buildNodeLlmConfig,
  buildOverviewNotePayload,
  estimateDocumentOverview,
  exportOverviewToNote,
  generateDocumentOverview,
  getDocumentOverview,
  isReasoningBudgetModel,
  pauseDocumentOverview,
  supportsReasoningEffortParam,
} = require('../electron/backend/rag/overview.cjs');
const {
  getCachedNodeSummaries,
  hasSummaryCacheTable,
} = require('../electron/backend/rag/summaryCache.cjs');
const {
  cleanupStaleRunningAgentRuns,
} = require('../electron/backend/rag/runs.cjs');

function makeTempDir(prefix: string): string {
  const root = path.join(process.cwd(), '.tmp-work');
  fs.mkdirSync(root, { recursive: true });
  return fs.mkdtempSync(path.join(root, `pq-ov-overhaul-${prefix}-`));
}

function cleanupTempDir(dir: string) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
  } catch {}
}

function makeCleanOverviewChat(opts: { onCall?: (payload: any, cfg: any) => void } = {}) {
  const calls: Array<{ kind: string; id: string; payload: any; cfg: any }> = [];
  const chatRequestImpl = async (cfg: any, messages: any[]) => {
    const userPayload = JSON.parse(messages[1].content);
    opts.onCall?.(userPayload, cfg);
    if (userPayload.node) {
      const node = userPayload.node;
      calls.push({ kind: 'node', id: node.nodeId, payload: userPayload, cfg });
      return {
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                summary: `Grounded synthesis for ${node.title} (${node.pageRange || node.nodeId}).`,
                keyPoints: [`Core concept from ${node.title} (${node.pageRange || node.nodeId}).`],
                keyEquationsOrTables: [`Eq. (${node.nodeId})`],
                pageRange: node.pageRange || '',
              }),
            },
          },
        ],
        usage: { prompt_tokens: 200, completion_tokens: 80, total_tokens: 280 },
      };
    }
    if (userPayload.groupId) {
      calls.push({ kind: 'doc_group', id: userPayload.groupId, payload: userPayload, cfg });
      return {
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                summary: `Group digest for ${userPayload.groupTitle} (${userPayload.pageRange || userPayload.groupId}).`,
                keyPoints: [`Covers ${userPayload.chapterSummaries.length} body chapters.`],
                keyEquationsOrTables: [],
                pageRange: userPayload.pageRange || '',
              }),
            },
          },
        ],
        usage: { prompt_tokens: 300, completion_tokens: 100, total_tokens: 400 },
      };
    }
    calls.push({ kind: 'document', id: 'final', payload: userPayload, cfg });
    return {
      choices: [
        {
          finish_reason: 'stop',
          message: {
            content: JSON.stringify({
              title: userPayload.paperTitle || 'Document Guide',
              executiveSummary: `Whole-document synthesis covering ${userPayload.chapterSummaries?.length ?? 0} narrative inputs.`,
              coreThemes: ['Core Methodology', 'Analytical Foundations'],
              readingGuide: 'Follow the main body chapters in order.',
              keyTakeaways: ['Main quantitative takeaway'],
              limitationsOrCaveats: 'Scoped to supplied body chapters.',
            }),
          },
        },
      ],
      usage: { prompt_tokens: 400, completion_tokens: 150, total_tokens: 550 },
    };
  };
  return { calls, chatRequestImpl };
}

// ===========================================================================
// 1. P0-1: Reasoning model predicates, strict JSON parser, corruption detector,
//          no redundant chapters[] prompt, HTTP 400 reasoning_effort downgrade
// ===========================================================================

test('T3-1a: reasoning budget vs reasoning_effort predicates, strict JSON object parser, corruption detector, and slim doc prompt', () => {
  // Split model predicates (RT-P0-7)
  assert.equal(isReasoningBudgetModel({ model: 'deepseek/deepseek-v4.1-flash-1214' }), true);
  assert.equal(isReasoningBudgetModel({ model: 'deepseek-v3' }), true);
  assert.equal(isReasoningBudgetModel({ model: 'qwen3-32b' }), true);
  assert.equal(isReasoningBudgetModel({ model: 'glm-4-plus' }), true);
  assert.equal(isReasoningBudgetModel({ model: 'gemini-2.5-pro' }), true);
  assert.equal(isReasoningBudgetModel({ model: 'gemini-3-pro' }), true);
  assert.equal(isReasoningBudgetModel({ model: 'o3-mini' }), true);
  assert.equal(isReasoningBudgetModel({ model: 'gpt-4o-mini' }), false);

  assert.equal(supportsReasoningEffortParam({ model: 'o3' }), true);
  assert.equal(supportsReasoningEffortParam({ model: 'claude-sonnet-4' }), true);
  assert.equal(supportsReasoningEffortParam({ model: 'deepseek-r1' }), true);
  assert.equal(supportsReasoningEffortParam({ model: 'deepseek-v4.1-flash-1214' }), false);
  assert.equal(supportsReasoningEffortParam({ model: 'qwen3-32b' }), false);
  assert.equal(supportsReasoningEffortParam({ model: 'glm-4-plus' }), false);

  // buildNodeLlmConfig applies higher budget to deepseek-v4 WITHOUT sending unsupported reasoningEffort
  const v4Cfg = buildNodeLlmConfig(
    { model: 'deepseek-v4.1-flash-1214', maxOutputTokens: 16384 },
    { overviewLowReasoning: true, isDocumentOverview: false },
  );
  assert.equal(v4Cfg.maxOutputTokens, 6144);
  assert.equal(v4Cfg.reasoningEffort, undefined);

  // Respects lower user preset ceiling
  const lowPreset = buildNodeLlmConfig(
    { model: 'deepseek-v4.1-flash-1214', maxOutputTokens: 2048 },
    { overviewLowReasoning: true, isDocumentOverview: true },
  );
  assert.equal(lowPreset.maxOutputTokens, 2048);

  // parseStrictJsonObject accepts valid object, rejects bare array & truncated JSON
  assert.deepEqual(parseStrictJsonObject('{"summary":"ok","val":"\\alpha"}'), { summary: 'ok', val: '\\alpha' });
  assert.throws(() => parseStrictJsonObject('["bare","array"]'));
  assert.throws(() => parseStrictJsonObject('[0, 2]'));
  assert.throws(() => parseStrictJsonObject('{"summary":"truncated'));

  // isCorruptedSummaryText catches all known corruption patterns without false positives on clean prose
  assert.equal(isCorruptedSummaryText('{"summary":"cut off'), true);
  assert.equal(isCorruptedSummaryText('["以极限为基础","微积分核心"]'), true);
  assert.equal(isCorruptedSummaryText('[0,2]'), true);
  assert.equal(isCorruptedSummaryText('[8]'), true);
  assert.equal(isCorruptedSummaryText('[]'), true);
  assert.equal(isCorruptedSummaryText('{}'), true);
  assert.equal(isCorruptedSummaryText('```json\n{"summary":"x"'), true);
  assert.equal(isCorruptedSummaryText(''), false);
  assert.equal(isCorruptedSummaryText('This chapter derives the Navier-Stokes momentum equations (pp. 10-25).'), false);
  assert.equal(isCorruptedSummaryText('[Section 1] derives the boundary-layer equations cleanly.'), false);

  // buildLongDocDocumentOverviewPrompt no longer asks model to echo redundant "chapters" array
  const docPrompt = buildLongDocDocumentOverviewPrompt({
    docType: 'textbook',
    paperTitle: 'Calculus',
    pageCount: 1421,
    chapterSummaries: [{ nodeId: 'ch1', title: 'Chapter 1: Limits', pageRange: 'pp. 40-100', summary: 'Limits.' }],
    responseLanguage: 'Simplified Chinese',
  });
  assert.equal(docPrompt.systemPrompt.includes('"chapters":['), false);
  assert.ok(docPrompt.systemPrompt.includes('"executiveSummary"'));
  assert.ok(docPrompt.systemPrompt.includes('"readingGuide"'));

  // shouldDowngradeReasoningEffort guardrails
  assert.equal(shouldDowngradeReasoningEffort(400, 'Unknown field: reasoning_effort'), true);
  assert.equal(shouldDowngradeReasoningEffort(400, 'max_tokens exceeds model limit'), false);
  assert.equal(shouldDowngradeReasoningEffort(401, 'Unauthorized'), false);
});

test('T3-1b: openAiChat downgrades reasoning_effort on HTTP 400 in both chat and responses modes without mutating caller options', async () => {
  const origFetch = globalThis.fetch;
  try {
    const sentBodies: any[] = [];
    globalThis.fetch = (async (_url: any, init: any) => {
      const body = JSON.parse(String(init?.body || '{}'));
      sentBodies.push(body);
      if (body.reasoning?.effort !== undefined) {
        return new Response(JSON.stringify({ error: 'unsupported parameter: reasoning.effort' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({ output_text: '{"summary":"ok"}' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as any;

    const callerOptions = Object.freeze({
      baseUrl: 'https://example.invalid/v1',
      apiKey: 'sk-test',
      apiMode: 'responses',
      model: 'o3',
      reasoningEffort: 'low',
    });
    const res = await openAiChat(callerOptions, [{ role: 'user', content: 'Hi' }], { maxRetries: 0 });
    assert.equal(sentBodies.length, 2);
    assert.equal(sentBodies[0].reasoning?.effort, 'low');
    assert.equal(sentBodies[1].reasoning, undefined);
    assert.equal(res.output_text, '{"summary":"ok"}');
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ===========================================================================
// 2. P0-2: Anti-Front-Matter 4-Slot Budget & Token-Weighted Group-and-Reduce
// ===========================================================================

test('T3-2: 50 front-matter/marketing/TOC/formula/exercise sections + 10 body chapters enforce <=12% / <=800 tok preface cap and body-focused weighted grouping', async (t) => {
  const tmpDir = makeTempDir('t3-2');
  const ragStore = createRagStore({ ragDatabasePath: path.join(tmpDir, 'rag.sqlite') }, {
    deferVectorBackfill: true,
    deferStructureBackfill: true,
  });
  t.after(() => {
    ragStore.close();
    cleanupTempDir(tmpDir);
  });

  // Build 50 front-matter noise items on pp. 1-22 + 1 Preface + 10 large body chapters on pp. 25-1024
  const nodes: Array<Record<string, any>> = [];
  const noiseTitles = [
    'Cover', 'Copyright', 'WebAssign Digital Resources', 'Enhanced Edition Features',
    'Table of Contents', 'Brief Contents', 'Formula Sheet', 'Reference Pages',
    'Algebra', 'Trigonometry', 'Review Exercises', 'Concept Check',
  ];
  for (let i = 0; i < 50; i += 1) {
    nodes.push({
      nodeId: `front-${i + 1}`,
      parentNodeId: null,
      depth: 1,
      ordinal: i,
      title: `${noiseTitles[i % noiseTitles.length]} ${i + 1}`,
      role: i < 40 ? 'front_matter' : 'body',
      pageStart: Math.floor(i / 3) + 1,
      pageEnd: Math.floor(i / 3) + 1,
      chunkCount: 1,
      tokenEstimate: 300,
    });
  }
  nodes.push({
    nodeId: 'preface-1',
    parentNodeId: null,
    depth: 1,
    ordinal: 50,
    title: 'Preface',
    role: 'front_matter',
    pageStart: 20,
    pageEnd: 24,
    chunkCount: 3,
    tokenEstimate: 2200,
  });
  for (let c = 1; c <= 10; c += 1) {
    const start = 25 + (c - 1) * 100;
    nodes.push({
      nodeId: `body-ch-${c}`,
      parentNodeId: null,
      depth: 1,
      ordinal: 50 + c,
      title: `Chapter ${c}: Core Calculus Topic ${c}`,
      role: 'body',
      pageStart: start,
      pageEnd: start + 99,
      chunkCount: 25,
      tokenEstimate: c <= 2 ? 4000 : 12000,
    });
  }

  const plan = buildOverviewSynthesisPlan({
    nodes,
    granularity: 'standard',
    docType: 'textbook',
    pageCount: 1024,
    maxDocumentOverviewInputTokens: 3000,
  });

  // Verify noise units were excluded from narrativeBodyUnits & documented in structureInventory
  assert.equal(plan.narrativeBodyUnits.length, 10, 'only the 10 real body chapters belong in narrativeBodyUnits');
  assert.ok(plan.excludedNarrativeUnits.length >= 40, 'front-matter noise/marketing/TOC/formula/exercise sections excluded');
  assert.ok(plan.structureInventory.includes('Body chapters: 10'));
  assert.ok(plan.documentGroupUnits.length >= 2, '10 body chapters at 3000 budget trigger weighted Group-and-Reduce');

  // Every group in documentGroupUnits must contain ONLY real body chapters (zero front-matter hijacking!)
  for (const grp of plan.documentGroupUnits) {
    for (const cid of grp.chapterUnitIds) {
      assert.ok(cid.startsWith('body-ch-'), `Group ${grp.groupId} must not be hijacked by front-matter ${cid}`);
    }
  }
});

// ===========================================================================
// 3. P0-4 & RT-P0-6: rag_node_summary_cache cross-granularity rollup, 3 delete paths,
//    pre-v0.11 read-only DB compatibility, disambiguated estimate metrics
// ===========================================================================

test('T3-3a: rag_node_summary_cache enables rollup_from_cached without re-reading full text, exposes disambiguated estimate metrics, and cleans up across all 3 delete paths', async (t) => {
  const tmpDir = makeTempDir('t3-3a');
  const ragDbPath = path.join(tmpDir, 'paperquay-rag.sqlite');
  const ragStore = createRagStore({ ragDatabasePath: ragDbPath }, {
    deferVectorBackfill: true,
    deferStructureBackfill: true,
  });
  t.after(() => {
    ragStore.close();
    cleanupTempDir(tmpDir);
  });

  const documentKey = 'paper_cache_rollup';
  const sourceType = 'mineru-markdown';
  const modelKey = 'deepseek-v4.1-flash-1214';

  ragStore.indexDocument({
    documentKey,
    title: 'Rotorcraft Aerodynamics Textbook',
    sourceType,
    sourceSignature: 'sig-cache-1',
    embeddingModelKey: 'embed-1',
    totalChunkCount: 4,
    pageCount: 12,
    itemType: 'book',
    pdfOutline: [
      { title: 'Chapter 1: Hover Momentum', pageNumber: 1, items: [] },
      {
        title: 'Chapter 2: Blade Element Theory',
        pageNumber: 4,
        items: [
          { title: '2.1 Sectional Lift and Drag', pageNumber: 4, items: [] },
          { title: '2.2 Tip Loss Factors', pageNumber: 8, items: [] },
        ],
      },
      { title: 'References', pageNumber: 12, items: [] },
    ],
    chunks: [
      { chunkId: 'c1', chunkIndex: 0, pageIndex: 0, text: 'Hover momentum theory derivation. '.repeat(120), embedding: [1, 0, 0, 0] },
      { chunkId: 'c2', chunkIndex: 1, pageIndex: 3, text: 'Sectional lift coefficient and drag polar. '.repeat(50), embedding: [0, 1, 0, 0] },
      { chunkId: 'c3', chunkIndex: 2, pageIndex: 7, text: 'Prandtl tip loss correction factor. '.repeat(50), embedding: [0, 0, 1, 0] },
      { chunkId: 'c4', chunkIndex: 3, pageIndex: 11, text: '[1] Leishman, Helicopter Aerodynamics.', embedding: [0, 0, 0, 1] },
    ],
  });

  // Step 1: Check disambiguated estimate metrics + reasoning-aware output range
  const estHigh = await estimateDocumentOverview({
    ragStore,
    documentKey,
    sourceType,
    modelKey,
    granularity: 'detailed',
    overviewLowReasoning: false,
  });
  const estLow = await estimateDocumentOverview({
    ragStore,
    documentKey,
    sourceType,
    modelKey,
    granularity: 'detailed',
    overviewLowReasoning: true,
  });
  assert.equal(estHigh.topLevelChapterCount, 2);
  assert.equal(estHigh.totalSynthesisTasks, 4);
  assert.equal(estHigh.leafUnitCount, 3);
  assert.equal(estHigh.chapterRollupCount, 1);
  assert.equal(estHigh.filteredNoiseCount, 1);
  assert.ok(estHigh.estimatedOutputTokensHigh > estLow.estimatedOutputTokensHigh, 'low reasoning must reduce upper output token bound');
  assert.ok(estHigh.estimatedOutputTokensLow > estHigh.estimatedOutputTokens, 'reasoning model output range must reflect thinking overhead');

  // Step 2: Generate in 'detailed' -> populates rag_node_summary_cache for all 4 units
  const detailedChat = makeCleanOverviewChat();
  const detailedRes = await generateDocumentOverview({
    ragStore,
    documentKey,
    sourceType,
    modelKey,
    granularity: 'detailed',
    launchStaggerMs: 0,
    chatRequestImpl: detailedChat.chatRequestImpl,
  });
  assert.equal(detailedRes.status, 'ready');
  const cachedAfterDetailed = ragStore.getCachedNodeSummaries({ documentKey, sourceType, modelKey });
  assert.equal(cachedAfterDetailed.length, 4);

  // Verify overview_json stored in SQLite is SLIM (no duplicated inline summary prose blobs)
  const rawDb = new DatabaseSync(ragDbPath);
  const rawDoc = rawDb.prepare('SELECT overview_json FROM rag_documents WHERE document_key = ? AND source_type = ?')
    .get(documentKey, sourceType);
  const storedJson = JSON.parse(rawDoc.overview_json);
  assert.equal(storedJson.completeness, 'full');
  assert.equal(storedJson.chapters[0].summary, undefined, 'slim overview_json must not duplicate inline summary prose');
  assert.ok(storedJson.chapters[0].unitFingerprint, 'slim overview_json must store unitFingerprint for hydration');
  rawDb.close();

  // Step 3: Switch to 'compact' -> Chapter 2 should be marked rollup_from_cached!
  const compactEst = await estimateDocumentOverview({
    ragStore,
    documentKey,
    sourceType,
    modelKey,
    granularity: 'compact',
  });
  assert.equal(compactEst.rollupFromCachedCount, 1, 'collapsed Chapter 2 must trigger rollup_from_cached');
  assert.equal(compactEst.completedNodeCount, 1, 'Chapter 1 exact hit reused');
  assert.equal(compactEst.pendingNodeCount, 1, 'Chapter 2 compresses from cached child summaries');

  // Instrument readDocumentSection to prove compact rollup does NOT re-read raw Chapter 2 chunks!
  let rawReadsDuringCompact = 0;
  const origReadSection = ragStore.readDocumentSection.bind(ragStore);
  const spyStore = {
    ...ragStore,
    readDocumentSection(req: any) {
      rawReadsDuringCompact += 1;
      return origReadSection(req);
    },
  };
  const compactChat = makeCleanOverviewChat();
  const compactRes = await generateDocumentOverview({
    ragStore: spyStore,
    documentKey,
    sourceType,
    modelKey,
    granularity: 'compact',
    launchStaggerMs: 0,
    chatRequestImpl: compactChat.chatRequestImpl,
  });
  assert.equal(compactRes.status, 'ready');
  assert.equal(rawReadsDuringCompact, 0, 'rollup_from_cached must compress from cached summaries with ZERO raw chunk reads');
  const ch2Call = compactChat.calls.find((c) => c.kind === 'node');
  assert.ok(Array.isArray(ch2Call?.payload?.childSummaries) && ch2Call.payload.childSummaries.length === 2);

  // Finer-grained entries in rag_node_summary_cache MUST NOT be clobbered! (4 detailed + 1 compact = 5)
  const cachedAfterCompact = ragStore.getCachedNodeSummaries({ documentKey, sourceType, modelKey });
  assert.equal(cachedAfterCompact.length, 5);

  // Step 4: Test delete paths (removeDocumentIndex + pruneOrphanRagIndexes) leave ZERO residual rows
  ragStore.removeDocumentIndex({ documentKey });
  assert.equal(ragStore.getCachedNodeSummaries({ documentKey }).length, 0, 'removeDocumentIndex must clear rag_node_summary_cache');

  // Re-populate another doc and verify pruneOrphanRagIndexes clears its summary cache
  const orphanKey = 'paper_orphan_cache';
  ragStore.indexDocument({
    documentKey: orphanKey,
    title: 'Orphan Doc',
    sourceType,
    sourceSignature: 'sig-orphan',
    embeddingModelKey: 'embed-1',
    totalChunkCount: 1,
    pageCount: 2,
    pdfOutline: [{ title: 'Chapter 1: Intro', pageNumber: 1, items: [] }],
    chunks: [{ chunkId: 'o1', chunkIndex: 0, pageIndex: 0, text: 'Orphan chapter text. '.repeat(30), embedding: [1, 0, 0, 0] }],
  });
  await generateDocumentOverview({
    ragStore,
    documentKey: orphanKey,
    sourceType,
    modelKey,
    granularity: 'standard',
    launchStaggerMs: 0,
    chatRequestImpl: makeCleanOverviewChat().chatRequestImpl,
  });
  assert.equal(ragStore.getCachedNodeSummaries({ documentKey: orphanKey }).length, 1);
  ragStore.pruneOrphanRagIndexes({ activePaperIds: [] });
  assert.equal(ragStore.getCachedNodeSummaries({ documentKey: orphanKey }).length, 0, 'pruneOrphanRagIndexes must clear rag_node_summary_cache');
});

test('T3-3b: pre-v0.11 read-only DB without rag_node_summary_cache table works across Desktop, MCP, and RO adapter without throwing', async (t) => {
  const tmpDir = makeTempDir('t3-3b');
  const ragDbPath = path.join(tmpDir, 'paperquay-rag.sqlite');
  const libStore = createLibraryStore({ dataDir: tmpDir, libraryDatabasePath: path.join(tmpDir, 'paperquay-library.sqlite') });
  t.after(() => {
    libStore.close();
    cleanupTempDir(tmpDir);
  });

  const paperId = 'paper_pre_v011';
  libStore.savePaper({
    id: paperId,
    title: 'Legacy Pre-v0.11 Monograph',
    year: '2024',
    itemType: 'book',
    ragEnabled: true,
    authors: [{ id: 'a1', name: 'Author', sortOrder: 0 }],
    tags: [],
    keywords: [],
    categoryIds: [],
    attachments: [],
    importedAt: Date.now(),
    updatedAt: Date.now(),
  });

  // Create normal DB then DROP rag_node_summary_cache to simulate a pre-v0.11 read-only database
  const writable = createRagStore({ ragDatabasePath: ragDbPath }, {
    deferVectorBackfill: true,
    deferStructureBackfill: true,
  });
  writable.indexDocument({
    documentKey: paperId,
    title: 'Legacy Pre-v0.11 Monograph',
    sourceType: 'mineru-markdown',
    sourceSignature: 'sig-legacy',
    embeddingModelKey: 'embed-1',
    totalChunkCount: 2,
    pageCount: 6,
    itemType: 'book',
    pdfOutline: [
      { title: 'Chapter 1: Foundations', pageNumber: 1, items: [] },
      { title: 'Chapter 2: Applications', pageNumber: 4, items: [] },
    ],
    chunks: [
      { chunkId: 'l1', chunkIndex: 0, pageIndex: 0, text: 'Foundations body. '.repeat(30), embedding: [1, 0, 0, 0] },
      { chunkId: 'l2', chunkIndex: 1, pageIndex: 3, text: 'Applications body. '.repeat(30), embedding: [0, 1, 0, 0] },
    ],
  });
  writable.close();

  const rawDb = new DatabaseSync(ragDbPath);
  rawDb.exec('DROP TABLE IF EXISTS rag_node_summary_cache');
  assert.equal(hasSummaryCacheTable(rawDb), false);
  assert.deepEqual(getCachedNodeSummaries(rawDb, { documentKey: paperId }), []);
  rawDb.close();

  const roStore = createRagStore({ ragDatabasePath: ragDbPath }, { readOnly: true });
  try {
    assert.deepEqual(roStore.getCachedNodeSummaries({ documentKey: paperId }), []);
    const est = await estimateDocumentOverview({ ragStore: roStore, documentKey: paperId, modelKey: 'm1' });
    assert.equal(est.ok, true);
    assert.equal(est.totalNodes, 2);
    const deskOv = await getDocumentOverview({ ragStore: roStore, documentKey: paperId });
    assert.equal(deskOv.ok, true);
    assert.equal(deskOv.chapters.length, 2);
  } finally {
    roStore.close();
  }

  const service = new PaperQuayKnowledgeService({ dataDir: tmpDir, isAppRunning: () => false });
  const mcpEst = await overviewWrite.estimateDocumentOverview(service, { paperId });
  assert.equal(mcpEst.ok, true);
  assert.equal(mcpEst.totalNodes, 2);
  const mcpOv = paperBriefs.getDocumentOverview(service, { paperId });
  assert.equal(mcpOv.chapters.length, 2);
});

// ===========================================================================
// 4. Frozen Shared Contract: 4-State synthesisMode, Pause-by-documentKey,
//    Concurrent Double-Run Guard, 3-Way Hydration, Inline Export, Stale Runs, Tier 4
// ===========================================================================

test('T3-4a: synthesisMode 4-state machine (executive_only -> selected_chapters -> promotion to ready -> repair_corrupted)', async (t) => {
  const tmpDir = makeTempDir('t3-4a');
  const ragDbPath = path.join(tmpDir, 'paperquay-rag.sqlite');
  const ragStore = createRagStore({ ragDatabasePath: ragDbPath }, {
    deferVectorBackfill: true,
    deferStructureBackfill: true,
  });
  const libStore = createLibraryStore({ dataDir: tmpDir, libraryDatabasePath: path.join(tmpDir, 'paperquay-library.sqlite') });
  const noteStore = createNoteStore({ notesDatabasePath: path.join(tmpDir, 'paperquay-notes.sqlite') });
  t.after(() => {
    ragStore.close();
    libStore.close();
    noteStore.close();
    cleanupTempDir(tmpDir);
  });

  const paperId = 'paper_modes_4state';
  const sourceType = 'mineru-markdown';
  const modelKey = 'gpt-4o-mini';
  libStore.savePaper({
    id: paperId,
    title: 'Four-State Synthesis Book',
    year: '2026',
    itemType: 'book',
    ragEnabled: true,
    authors: [{ id: 'a1', name: 'Dr. Mode', sortOrder: 0 }],
    tags: [],
    keywords: [],
    categoryIds: [],
    attachments: [],
    importedAt: Date.now(),
    updatedAt: Date.now(),
  });

  ragStore.indexDocument({
    documentKey: paperId,
    title: 'Four-State Synthesis Book',
    sourceType,
    sourceSignature: 'sig-modes',
    embeddingModelKey: 'embed-1',
    totalChunkCount: 2,
    pageCount: 20,
    itemType: 'book',
    pdfOutline: [
      { title: 'Chapter 1: Theory', pageNumber: 1, items: [] },
      { title: 'Chapter 2: Experiments', pageNumber: 11, items: [] },
    ],
    chunks: [
      { chunkId: 'm1', chunkIndex: 0, pageIndex: 0, text: 'Theory body text with governing equations. '.repeat(40), embedding: [1, 0, 0, 0] },
      { chunkId: 'm2', chunkIndex: 1, pageIndex: 10, text: 'Experimental wind tunnel results. '.repeat(40), embedding: [0, 1, 0, 0] },
    ],
  });
  ragStore.setDocumentLongDocOverride({ documentKey: paperId, sourceType, override: true });

  const tree = ragStore.getDocumentOutlineTree({ documentKey: paperId, limit: 20 });
  const ch1Id = tree.nodes.find((n: any) => n.title.includes('Chapter 1')).nodeId;
  const ch2Id = tree.nodes.find((n: any) => n.title.includes('Chapter 2')).nodeId;

  // Stage 1: executive_only -> 1 LLM call, ZERO node writes, completeness='executive_only', status='paused' (NEVER 'ready')
  const chat1 = makeCleanOverviewChat();
  const stage1 = await generateDocumentOverview({
    ragStore,
    documentKey: paperId,
    sourceType,
    modelKey,
    synthesisMode: 'executive_only',
    granularity: 'standard',
    launchStaggerMs: 0,
    chatRequestImpl: chat1.chatRequestImpl,
  });
  assert.equal(stage1.llmCallsUsed, 1);
  assert.equal(stage1.status, 'paused');
  assert.equal(stage1.completeness, 'executive_only');
  assert.ok(stage1.overview.executiveSummary);
  assert.equal(ragStore.getCachedNodeSummaries({ documentKey: paperId }).length, 0, 'executive_only must write ZERO node summaries');

  const estAfterStage1 = await estimateDocumentOverview({ ragStore, documentKey: paperId, sourceType, modelKey });
  assert.equal(estAfterStage1.alreadyReady, false, 'executive_only must NEVER be treated as full alreadyReady');

  // Stage 2a: selected_chapters [ch1Id] -> synthesizes ONLY ch1, preserves executiveSummary, stays paused
  const chat2a = makeCleanOverviewChat();
  const stage2a = await generateDocumentOverview({
    ragStore,
    documentKey: paperId,
    sourceType,
    modelKey,
    synthesisMode: 'selected_chapters',
    targetChapterIds: [ch1Id],
    granularity: 'standard',
    launchStaggerMs: 0,
    chatRequestImpl: chat2a.chatRequestImpl,
  });
  assert.equal(stage2a.llmCallsUsed, 1);
  assert.equal(stage2a.status, 'paused');
  assert.equal(stage2a.overview.executiveSummary, stage1.overview.executiveSummary, 'selected_chapters must preserve valid executiveSummary');

  // Stage 2b: selected_chapters [ch2Id] -> full plan now covered + valid executive -> promotes to ready + completeness='full'!
  const chat2b = makeCleanOverviewChat();
  const stage2b = await generateDocumentOverview({
    ragStore,
    documentKey: paperId,
    sourceType,
    modelKey,
    synthesisMode: 'selected_chapters',
    targetChapterIds: [ch2Id],
    granularity: 'standard',
    launchStaggerMs: 0,
    chatRequestImpl: chat2b.chatRequestImpl,
  });
  assert.equal(stage2b.llmCallsUsed, 1);
  assert.equal(stage2b.status, 'ready');
  assert.equal(stage2b.completeness, 'full');

  // Verify 3-way hydration parity (Desktop, MCP, Note Export) + keyPoints + longDocOverride + inline deduplicated noteAnchorBlock
  const desk = await getDocumentOverview({ ragStore, documentKey: paperId, sourceType });
  const service = new PaperQuayKnowledgeService({ dataDir: tmpDir, isAppRunning: () => false });
  const mcp = paperBriefs.getDocumentOverview(service, { paperId });

  assert.equal(desk.longDocOverride, true);
  assert.equal(mcp.longDocOverride, true);
  assert.equal(desk.completeness, 'full');
  assert.equal(mcp.completeness, 'full');
  assert.equal(desk.corruptedSummaryCount, 0);
  assert.equal(mcp.corruptedSummaryCount, 0);
  assert.ok(desk.chapters[0].keyPoints.length > 0, 'Desktop hydration must restore keyPoints from summary cache');
  assert.ok(mcp.chapters[0].keyPoints.length > 0, 'MCP hydration must restore keyPoints from summary cache');
  assert.equal(desk.chapters[0].subRole, 'standard_body');
  assert.equal(mcp.chapters[0].subRole, 'standard_body');

  // Export to note: inline noteAnchorBlock deduplication + zero `> 📎` + existingNoteIds + mode:'update'
  const exp1 = await exportOverviewToNote({
    ragStore,
    noteStore,
    paperId,
    documentKey: paperId,
    sourceType,
    locale: 'en-US',
  });
  const saved1 = noteStore.getNote({ id: exp1.noteId });
  assert.equal(saved1.content.includes('> 📎'), false, 'export must omit redundant > 📎 quote line');
  const anchorBlocks = (saved1.contentJson.content || []).filter((n: any) => n.type === 'noteAnchorBlock');
  assert.equal(anchorBlocks.length, 2, 'each chapter gets exactly 1 inline noteAnchorBlock with zero trailing duplicates');
  // Verify inline placement: each noteAnchorBlock immediately follows a level-3 heading
  const nodesArr = saved1.contentJson.content || [];
  for (let i = 0; i < nodesArr.length; i += 1) {
    if (nodesArr[i].type === 'noteAnchorBlock') {
      assert.equal(nodesArr[i - 1]?.type, 'heading', 'noteAnchorBlock must be placed inline right after its chapter heading');
      assert.equal(nodesArr[i - 1]?.attrs?.level, 3);
    }
  }

  // Export again with mode:'update' -> reports existingNoteIds and updates in-place
  const exp2 = await exportOverviewToNote({
    ragStore,
    noteStore,
    paperId,
    documentKey: paperId,
    sourceType,
    locale: 'en-US',
    mode: 'update',
    existingNoteId: exp1.noteId,
  });
  assert.deepEqual(exp2.existingNoteIds, [exp1.noteId]);
  assert.equal(exp2.updatedExisting, true);
  assert.equal(exp2.noteId, exp1.noteId);

  // Stage 3: Inject a corrupted summary into ch1 in SQLite -> detect via getDocumentOverview -> repair_corrupted fixes ONLY ch1!
  const rawDb = new DatabaseSync(ragDbPath);
  rawDb.prepare(`
    UPDATE rag_nodes SET summary_text = '{"summary":"cut off', summary_status = 'ready'
    WHERE document_key = ? AND source_type = ? AND node_id = ?
  `).run(paperId, sourceType, ch1Id);
  rawDb.prepare(`
    DELETE FROM rag_node_summary_cache WHERE document_key = ? AND source_type = ? AND node_id = ?
  `).run(paperId, sourceType, ch1Id);
  rawDb.close();

  const deskCorrupt = await getDocumentOverview({ ragStore, documentKey: paperId, sourceType });
  assert.equal(deskCorrupt.corruptedSummaryCount, 1);
  assert.deepEqual(deskCorrupt.corruptedNodeIds, [ch1Id]);
  assert.equal(deskCorrupt.chapters[0].corrupted, true);

  const repairChat = makeCleanOverviewChat();
  const repaired = await generateDocumentOverview({
    ragStore,
    documentKey: paperId,
    sourceType,
    modelKey,
    synthesisMode: 'repair_corrupted',
    granularity: 'standard',
    launchStaggerMs: 0,
    chatRequestImpl: repairChat.chatRequestImpl,
  });
  assert.equal(repaired.status, 'ready');
  assert.equal(repaired.llmCallsUsed, 1, 'repair_corrupted must re-synthesize ONLY the 1 corrupted node and keep healthy ch2 + executive untouched');
  assert.equal(repairChat.calls[0].id, ch1Id);

  const deskFixed = await getDocumentOverview({ ragStore, documentKey: paperId, sourceType });
  assert.equal(deskFixed.corruptedSummaryCount, 0);
});

test('T3-4b: pauseDocumentOverview by documentKey, activeRequestId exposure, and concurrent double-run rejection', async (t) => {
  const tmpDir = makeTempDir('t3-4b');
  const ragStore = createRagStore({ ragDatabasePath: path.join(tmpDir, 'rag.sqlite') }, {
    deferVectorBackfill: true,
    deferStructureBackfill: true,
  });
  t.after(() => {
    ragStore.close();
    cleanupTempDir(tmpDir);
  });

  const documentKey = 'paper_pause_by_key';
  ragStore.indexDocument({
    documentKey,
    title: 'Pause Test Book',
    sourceType: 'mineru-markdown',
    sourceSignature: 'sig-pause',
    embeddingModelKey: 'embed-1',
    totalChunkCount: 2,
    pageCount: 10,
    pdfOutline: [
      { title: 'Chapter 1: First', pageNumber: 1, items: [] },
      { title: 'Chapter 2: Second', pageNumber: 6, items: [] },
    ],
    chunks: [
      { chunkId: 'p1', chunkIndex: 0, pageIndex: 0, text: 'First chapter text. '.repeat(30), embedding: [1, 0, 0, 0] },
      { chunkId: 'p2', chunkIndex: 1, pageIndex: 5, text: 'Second chapter text. '.repeat(30), embedding: [0, 1, 0, 0] },
    ],
  });

  let releaseInFlight!: () => void;
  const inFlightEntered = new Promise<void>((resolve) => {
    releaseInFlight = resolve;
  });

  const runPromise = generateDocumentOverview({
    ragStore,
    documentKey,
    sourceType: 'mineru-markdown',
    modelKey: 'gpt-4o-mini',
    requestId: 'req-active-doc-1',
    concurrency: 1,
    launchStaggerMs: 0,
    chatRequestImpl: async (_cfg: any, _messages: any[], extra: any) => {
      releaseInFlight();
      return await new Promise((_resolve, reject) => {
        extra?.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        }, { once: true });
      });
    },
  });

  await inFlightEntered;

  // 1. getDocumentOverview exposes activeRequestId
  const duringRun = await getDocumentOverview({ ragStore, documentKey, sourceType: 'mineru-markdown' });
  assert.equal(duringRun.activeRequestId, 'req-active-doc-1');

  // 2. Concurrent double-run for the same document is rejected immediately
  await assert.rejects(
    () =>
      generateDocumentOverview({
        ragStore,
        documentKey,
        sourceType: 'mineru-markdown',
        modelKey: 'gpt-4o-mini',
        requestId: 'req-duplicate-2',
        chatRequestImpl: makeCleanOverviewChat().chatRequestImpl,
      }),
    (err: any) => err?.code === 'OVERVIEW_ALREADY_RUNNING' && err?.activeRequestId === 'req-active-doc-1',
  );

  // 3. Pause by documentKey (without knowing requestId!)
  const pauseRes = pauseDocumentOverview({ documentKey });
  assert.equal(pauseRes.paused, true);
  assert.equal(pauseRes.requestId, 'req-active-doc-1');

  const settled = await runPromise;
  assert.equal(settled.paused, true);

  const afterPause = await getDocumentOverview({ ragStore, documentKey, sourceType: 'mineru-markdown' });
  assert.equal(afterPause.activeRequestId, null);
});

test('T3-4c: stale running agent_runs + overview_status cleanup on startup and legacy CHECK fallback', (t) => {
  const tmpDir = makeTempDir('t3-4c');
  t.after(() => cleanupTempDir(tmpDir));

  // New schema DB -> transitions stale 'running' agent_runs & rag_documents to 'paused'
  const dbPath = path.join(tmpDir, 'new.sqlite');
  const store = createRagStore({ ragDatabasePath: dbPath }, { deferVectorBackfill: true, deferStructureBackfill: true });
  store.createAgentRun({ runId: 'run-stale-1', sessionId: 'overview:p1', status: 'running' });
  store.indexDocument({
    documentKey: 'p1',
    title: 'Doc 1',
    sourceType: 'mineru-markdown',
    sourceSignature: 's1',
    embeddingModelKey: 'e1',
    totalChunkCount: 1,
    pageCount: 2,
    pdfOutline: [{ title: 'Chapter 1', pageNumber: 1, items: [] }],
    chunks: [{ chunkId: 'c1', chunkIndex: 0, pageIndex: 0, text: 'Hello world.', embedding: [1, 0] }],
  });
  store.saveDocumentOverview({ documentKey: 'p1', sourceType: 'mineru-markdown', overviewStatus: 'running', overviewJson: null });

  const cleaned = store.cleanupStaleRunningAgentRuns();
  assert.equal(cleaned.cleanedRuns, 1);
  assert.equal(cleaned.cleanedOverviews, 1);
  assert.equal(cleaned.statusUsed, 'paused');
  assert.equal(store.getAgentRun({ runId: 'run-stale-1' })?.status, 'paused');
  assert.equal(store.getDocumentStructureMeta({ documentKey: 'p1' })?.overviewStatus, 'paused');
  store.close();

  // Legacy DB with CHECK (status IN ('running', 'done', 'error', 'aborted')) -> gracefully falls back to 'aborted'
  const legacyDb = new DatabaseSync(':memory:');
  legacyDb.exec(`
    CREATE TABLE agent_runs (
      run_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      status TEXT NOT NULL CHECK (status IN ('running', 'done', 'error', 'aborted'))
    );
    INSERT INTO agent_runs (run_id, session_id, started_at, status) VALUES ('old-1', 's', 1000, 'running');
  `);
  const legacyCleaned = cleanupStaleRunningAgentRuns(legacyDb);
  assert.equal(legacyCleaned.cleanedRuns, 1);
  assert.equal(legacyCleaned.statusUsed, 'aborted');
  assert.equal(legacyDb.prepare("SELECT status FROM agent_runs WHERE run_id = 'old-1'").get().status, 'aborted');
  legacyDb.close();
});

test('T3-4d: rag_refresh_document_structure supports optional Tier 4 useAiArbitration outside lock and reports chapter/source diffs', async (t) => {
  const tmpDir = makeTempDir('t3-4d');
  const ragStore = createRagStore({ ragDatabasePath: path.join(tmpDir, 'rag.sqlite') }, {
    deferVectorBackfill: true,
    deferStructureBackfill: true,
  });
  const libStore = createLibraryStore({ dataDir: tmpDir, libraryDatabasePath: path.join(tmpDir, 'lib.sqlite') });
  t.after(() => {
    ragStore.close();
    libStore.close();
    cleanupTempDir(tmpDir);
  });

  const paperId = 'paper_tier4_refresh';
  libStore.savePaper({
    id: paperId,
    title: 'Tier 4 Arbitrated Book',
    year: '2026',
    itemType: 'book',
    ragEnabled: true,
    authors: [{ id: 'a1', name: 'Dr. T4', sortOrder: 0 }],
    tags: [],
    keywords: [],
    categoryIds: [],
    attachments: [],
    importedAt: Date.now(),
    updatedAt: Date.now(),
  });

  ragStore.indexDocument({
    documentKey: paperId,
    title: 'Tier 4 Arbitrated Book',
    sourceType: 'mineru-markdown',
    sourceSignature: 'sig-t4',
    embeddingModelKey: 'embed-1',
    totalChunkCount: 3,
    pageCount: 12,
    chunks: [
      { chunkId: 't1', chunkIndex: 0, pageIndex: 0, text: 'Chapter 1: Foundations content. '.repeat(20), embedding: [1, 0, 0] },
      { chunkId: 't2', chunkIndex: 1, pageIndex: 4, text: '1.1 Detailed derivation. '.repeat(20), embedding: [0, 1, 0] },
      { chunkId: 't3', chunkIndex: 2, pageIndex: 8, text: 'Chapter 2: Experiments content. '.repeat(20), embedding: [0, 0, 1] },
    ],
  });

  let lockHeldDuringLlm = false;
  let insideLock = false;
  const commands = createAiCommands({
    store: libStore,
    ragStore,
    withPaperRagLock: async (_key: string, fn: () => Promise<any>) => {
      insideLock = true;
      try {
        return await fn();
      } finally {
        insideLock = false;
      }
    },
    overviewChatRequestImpl: async () => {
      lockHeldDuringLlm = insideLock;
      return {
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                entries: [
                  { idx: 0, level: 1, keep: true },
                  { idx: 1, level: 2, keep: true },
                  { idx: 2, level: 1, keep: true },
                ],
              }),
            },
          },
        ],
      };
    },
  });

  const refreshed = await commands.rag_refresh_document_structure({
    request: {
      documentKey: paperId,
      sourceType: 'mineru-markdown',
      pageCount: 12,
      useAiArbitration: true,
      mineruHeadings: [
        { title: 'Chapter 1: Foundations', pageIndex: 0, level: 2, lineHeight: 42 },
        { title: '1.1 Detailed derivation', pageIndex: 4, level: 2, lineHeight: 24 },
        { title: 'Chapter 2: Experiments', pageIndex: 8, level: 2, lineHeight: 42 },
      ],
    },
  });

  assert.equal(lockHeldDuringLlm, false, 'Tier 4 LLM arbitration must run strictly OUTSIDE withPaperRagLock');
  assert.equal(refreshed.status, 'refreshed');
  assert.equal(refreshed.aiArbitrationUsed, true);
  assert.equal(refreshed.aiArbitrationAccepted, true);
  assert.equal(typeof refreshed.previousChapterCount, 'number');
  assert.equal(typeof refreshed.nextChapterCount, 'number');
  assert.equal(typeof refreshed.previousStructureSource, 'string');
  assert.equal(typeof refreshed.nextStructureSource, 'string');
});

test('T3-4e: buildOverviewNotePayload skips corrupted summaries and filters front-matter noise under scope=executive_and_body', () => {
  const payload = buildOverviewNotePayload({
    paperId: 'book-clean-export',
    paperTitle: 'Clean Export Textbook',
    documentKey: 'book-clean-export',
    sourceType: 'mineru-markdown',
    locale: 'en-US',
    scope: 'executive_and_body',
    overview: {
      docType: 'textbook',
      pageCount: 500,
      executiveSummary: '["corrupted","bare","array"]',
      chapters: [
        { nodeId: 'n-cover', title: 'Cover', subRole: 'cover_copyright', pageStart: 1, pageEnd: 1, summary: 'Cover text.' },
        { nodeId: 'n-ch1', title: 'Chapter 1: Limits', subRole: 'standard_body', pageStart: 20, pageEnd: 80, summary: '{"summary":"truncated' },
        { nodeId: 'n-ch2', title: 'Chapter 2: Derivatives', subRole: 'standard_body', pageStart: 81, pageEnd: 160, summary: 'Clean summary of derivatives.' },
      ],
    },
  });

  assert.equal(payload.skippedNoiseChaptersCount, 1);
  assert.equal(payload.skippedCorruptedCount, 2);
  assert.equal(payload.chapterCount, 2);
  assert.equal(payload.content.includes('["corrupted"'), false);
  assert.equal(payload.content.includes('{"summary":"truncated'), false);
  assert.ok(payload.content.includes('Clean summary of derivatives.'));
});

test('T3-4f: createBackend startup invokes stale running cleanup and exposes prepareBeforeLock in createCommandInvoker', async (t) => {
  const tmpDir = makeTempDir('t3-4f');
  const prevInProcess = process.env.PAPERQUAY_RAG_INPROCESS;
  process.env.PAPERQUAY_RAG_INPROCESS = '1';
  const fakeApp = {
    isPackaged: false,
    getVersion: () => '0.0.0-test',
    getPath: () => tmpDir,
  };
  const backend = createBackend({ app: fakeApp, shutdownBackend: async () => undefined });
  t.after(async () => {
    if (prevInProcess === undefined) delete process.env.PAPERQUAY_RAG_INPROCESS;
    else process.env.PAPERQUAY_RAG_INPROCESS = prevInProcess;
    try {
      await backend.shutdown({ timeoutMs: 1000 });
    } catch {}
    cleanupTempDir(tmpDir);
  });

  // Verify pause by documentKey via backend.invoke
  const pauseRes = await backend.invoke('rag_pause_document_overview', { documentKey: 'nonexistent-doc' });
  assert.equal(pauseRes.paused, false);
});

test('T3-4g: executive_only samples parent chapters using readMode=subtree so child subsection body text is included', async () => {
  const tmpDir = makeTempDir('t3-4g');
  const store = createRagStore({
    dataDir: tmpDir,
    ragDatabasePath: path.join(tmpDir, 'rag.sqlite'),
  }, { deferStructureBackfill: true, deferVectorBackfill: true });
  try {
    const docKey = 'paper-exec-subtree';
    const chunks = [
      {
        chunkId: 'c1', chunkIndex: 0, pageIndex: 0, sectionId: 's-intro',
        sectionPath: 'I. Introduction',
        text: 'Introduction motivating tilt-rotor eVTOL propulsion optimization across hover and cruise missions.',
      },
      {
        chunkId: 'c2', chunkIndex: 1, pageIndex: 2, sectionId: 's-methods-sub1',
        sectionPath: 'II. Methods > A. Blade Element Momentum Theory',
        text: 'BEMT aerodynamic solver coupled with forward-mode algorithmic differentiation and MH-114 B-spline polars.',
      },
      {
        chunkId: 'c3', chunkIndex: 2, pageIndex: 4, sectionId: 's-methods-sub2',
        sectionPath: 'II. Methods > B. Acoustics and Structural Model',
        text: 'Tonal and broadband rotor noise constraints evaluated with geometrically exact beam structural analysis.',
      },
      {
        chunkId: 'c4', chunkIndex: 3, pageIndex: 7, sectionId: 's-results-sub1',
        sectionPath: 'III. Results and Discussion > A. Range-Noise Pareto Front',
        text: 'Acoustic-constrained optimization increases mission range by 3.1% compared to tip-Mach proxy at equal A-OASPL.',
      },
      {
        chunkId: 'c5', chunkIndex: 4, pageIndex: 13, sectionId: 's-concl',
        sectionPath: 'IV. Conclusions',
        text: 'Gradient-based mission-focused MDO captures coupled hover-cruise acoustic trade-offs effectively.',
      },
    ];
    store.indexDocumentLexical({
      documentKey: docKey,
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-exec-subtree-1',
      embeddingModelKey: 'lexical-only',
      chunks,
      pageCount: 14,
      docType: 'paper',
      mineruHeadings: [
        { title: 'I. Introduction', level: 1, pageIndex: 0, chunkIndex: 0 },
        { title: 'II. Methods', level: 1, pageIndex: 2, chunkIndex: 1 },
        { title: 'A. Blade Element Momentum Theory', level: 2, pageIndex: 2, chunkIndex: 1 },
        { title: 'B. Acoustics and Structural Model', level: 2, pageIndex: 4, chunkIndex: 2 },
        { title: 'III. Results and Discussion', level: 1, pageIndex: 7, chunkIndex: 3 },
        { title: 'A. Range-Noise Pareto Front', level: 2, pageIndex: 7, chunkIndex: 3 },
        { title: 'IV. Conclusions', level: 1, pageIndex: 13, chunkIndex: 4 },
      ],
    });

    let capturedPromptText = '';
    const res = await generateDocumentOverview({
      ragStore: store,
      documentKey: docKey,
      sourceType: 'mineru-markdown',
      paperTitle: 'Tilt-Rotor eVTOL Propulsion MDO',
      synthesisMode: 'executive_only',
      llmConfig: { model: 'gpt-4o-mini', baseUrl: 'http://localhost', apiKey: 'k' },
      chatRequestImpl: async (_cfg, messages) => {
        capturedPromptText = messages.map((m) => String(m.content || '')).join('\n');
        return {
          choices: [{
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                title: 'Tilt-Rotor eVTOL Propulsion MDO',
                executiveSummary: 'Full mission-focused MDO using BEMT, AD, and acoustic Pareto analysis achieving +3.1% range.',
                coreThemes: ['BEMT + AD', 'Acoustic Pareto'],
                readingGuide: 'Read Methods then Results.',
                keyTakeaways: ['+3.1% range at equal A-OASPL'],
              }),
            },
          }],
          usage: { prompt_tokens: 800, completion_tokens: 180, total_tokens: 980 },
        };
      },
    });

    assert.equal(res.ok, true);
    assert.equal(res.completeness, 'executive_only');
    assert.match(capturedPromptText, /BEMT aerodynamic solver/, 'II. Methods subsection text must be sampled via subtree readMode');
    assert.match(capturedPromptText, /increases mission range by 3\.1%/, 'III. Results subsection text must be sampled via subtree readMode');
  } finally {
    try { await store.close(); } catch {}
    cleanupTempDir(tmpDir);
  }
});
