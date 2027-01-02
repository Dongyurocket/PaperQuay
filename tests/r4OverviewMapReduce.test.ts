import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import {
  buildSingleDocSynthesisMapPrompt,
  buildSynthesisReducePrompt,
  groupSynthesisSourcesByNode,
  parseAndValidateSingleDocMapOutput,
  parseAndValidateSynthesisMapOutput,
  shouldUseSynthesisMapReduce,
  verifyAndBackfillSynthesisReduce,
} from '../src/shared/qaSynthesisMapReduce.cjs';

const require = createRequire(import.meta.url);
const {
  OVERVIEW_DOC_TYPES,
  buildLongDocDocumentOverviewPrompt,
  buildLongDocNodeSummaryPrompt,
  buildPaperSummaryPrompt,
  parseAndNormalizeNodeSummaryResponse,
} = require('../electron/backend/prompts/summaryPrompt.cjs');
const {
  OVERVIEW_PROGRESS_EVENT,
  buildOverviewNotePayload,
  estimateDocumentOverview,
  exportOverviewToNote,
  generateDocumentOverview,
  getDocumentOverview,
  pauseDocumentOverview,
} = require('../electron/backend/rag/overview.cjs');
const { createAiCommands } = require('../electron/backend/aiCommands.cjs');
const { createNoteStore, extractNoteAnchorIds } = require('../electron/backend/noteStore.cjs');
const {
  COMMAND_SCHEMAS,
  validateIpcArgs,
  validateIpcResult,
} = require('../electron/ipcCommandRegistry.cjs');
const { RENDERER_ALLOWED_COMMANDS } = require('../electron/ipcAllowlist.cjs');

interface MockNode {
  nodeId: string;
  parentNodeId: string | null;
  depth: number;
  ordinal: number;
  title: string;
  sectionPath: string[];
  role: string;
  pageStart: number;
  pageEnd: number;
  pageNumber: number;
  chunkStart: number;
  chunkEnd: number;
  chunkCount: number;
  tokenEstimate: number;
  hasSummary: boolean;
  summaryStatus: string;
  summaryPreview: string;
  summaryText: string;
  summaryModelKey?: string;
}

function createMockRagStore(options: {
  documentKey?: string;
  sourceType?: string;
  docType?: string;
  pageCount?: number;
  nodes?: MockNode[];
  chunksByNode?: Record<string, Array<{ chunkId: string; pageIndex: number; text: string }>>;
} = {}) {
  const documentKey = options.documentKey ?? 'native-library:thesis-1';
  const sourceType = options.sourceType ?? 'mineru-markdown';
  const docState: Record<string, any> = {
    documentKey,
    sourceType,
    docType: options.docType ?? 'thesis',
    pageCount: options.pageCount ?? 180,
    structureSource: 'pdf_outline',
    structureConfidence: 0.92,
    isLongDocument: true,
    outlinePreferred: true,
    overviewStatus: 'idle',
    overviewJson: null,
    overviewModelKey: '',
    longDocOverride: null,
  };

  const nodes: MockNode[] = (options.nodes ?? [
    {
      nodeId: 'ch1',
      parentNodeId: null,
      depth: 1,
      ordinal: 1,
      title: 'Chapter 1: Introduction & Research Problem',
      sectionPath: ['Chapter 1: Introduction & Research Problem'],
      role: 'body',
      pageStart: 0,
      pageEnd: 29,
      pageNumber: 1,
      chunkStart: 0,
      chunkEnd: 29,
      chunkCount: 30,
      tokenEstimate: 3000,
      hasSummary: false,
      summaryStatus: 'pending',
      summaryPreview: '',
      summaryText: '',
    },
    {
      nodeId: 'ch1-1',
      parentNodeId: 'ch1',
      depth: 2,
      ordinal: 2,
      title: '1.1 Rotor Aerodynamics Problem Statement',
      sectionPath: ['Chapter 1: Introduction & Research Problem', '1.1 Rotor Aerodynamics Problem Statement'],
      role: 'body',
      pageStart: 0,
      pageEnd: 14,
      pageNumber: 1,
      chunkStart: 0,
      chunkEnd: 14,
      chunkCount: 15,
      tokenEstimate: 1500,
      hasSummary: false,
      summaryStatus: 'pending',
      summaryPreview: '',
      summaryText: '',
    },
    {
      nodeId: 'ch1-2',
      parentNodeId: 'ch1',
      depth: 2,
      ordinal: 3,
      title: '1.2 Thesis Contributions and Scope',
      sectionPath: ['Chapter 1: Introduction & Research Problem', '1.2 Thesis Contributions and Scope'],
      role: 'body',
      pageStart: 15,
      pageEnd: 29,
      pageNumber: 16,
      chunkStart: 15,
      chunkEnd: 29,
      chunkCount: 15,
      tokenEstimate: 1500,
      hasSummary: false,
      summaryStatus: 'pending',
      summaryPreview: '',
      summaryText: '',
    },
    {
      nodeId: 'ch2',
      parentNodeId: null,
      depth: 1,
      ordinal: 4,
      title: 'Chapter 2: Vortex Lattice Modeling',
      sectionPath: ['Chapter 2: Vortex Lattice Modeling'],
      role: 'body',
      pageStart: 30,
      pageEnd: 89,
      pageNumber: 31,
      chunkStart: 30,
      chunkEnd: 89,
      chunkCount: 60,
      tokenEstimate: 4200,
      hasSummary: false,
      summaryStatus: 'pending',
      summaryPreview: '',
      summaryText: '',
    },
    {
      nodeId: 'refs',
      parentNodeId: null,
      depth: 1,
      ordinal: 5,
      title: 'References',
      sectionPath: ['References'],
      role: 'references',
      pageStart: 159,
      pageEnd: 174,
      pageNumber: 160,
      chunkStart: 150,
      chunkEnd: 170,
      chunkCount: 21,
      tokenEstimate: 2100,
      hasSummary: false,
      summaryStatus: 'pending',
      summaryPreview: '',
      summaryText: '',
    },
    {
      nodeId: 'idx',
      parentNodeId: null,
      depth: 1,
      ordinal: 6,
      title: 'Subject Index',
      sectionPath: ['Subject Index'],
      role: 'index',
      pageStart: 175,
      pageEnd: 179,
      pageNumber: 176,
      chunkStart: 171,
      chunkEnd: 175,
      chunkCount: 5,
      tokenEstimate: 500,
      hasSummary: false,
      summaryStatus: 'pending',
      summaryPreview: '',
      summaryText: '',
    },
  ]).map((n) => ({ ...n }));

  const chunksByNode: Record<string, Array<{ chunkId: string; pageIndex: number; text: string }>> =
    options.chunksByNode ?? {
      'ch1-1': [
        { chunkId: 'c1', pageIndex: 0, text: 'Eq. (1.1) formulates unsteady hover blade-element momentum.' },
        { chunkId: 'c2', pageIndex: 4, text: 'Hover figure of merit improves by 6.4% under tip relief.' },
      ],
      'ch1-2': [
        { chunkId: 'c3', pageIndex: 15, text: 'Three core contributions cover wake modeling, acoustics, and validation.' },
      ],
      ch2: [
        { chunkId: 'c4', pageIndex: 30, text: 'Table 2.1 summarizes vortex core radius sensitivity across Re = 1e5..5e5.' },
      ],
    };

  const agentRuns = new Map<string, Record<string, any>>();
  const agentRunEvents: Array<Record<string, any>> = [];
  const savedNodeCalls: Array<Record<string, any>> = [];
  const savedOverviewCalls: Array<Record<string, any>> = [];

  const ragStore = {
    docState,
    nodes,
    agentRuns,
    agentRunEvents,
    savedNodeCalls,
    savedOverviewCalls,

    getDocumentOutlineTree(req: Record<string, any>) {
      const offset = Math.max(0, Number(req?.offset) || 0);
      const limit = Math.max(1, Number(req?.limit) || 500);
      const slice = nodes.slice(offset, offset + limit).map((n) => ({ ...n }));
      return {
        document: { ...docState },
        nodes: slice,
        totalCount: nodes.length,
        hasMore: offset + slice.length < nodes.length,
        nextOffset: offset + slice.length < nodes.length ? offset + slice.length : null,
        structureSource: docState.structureSource,
        structureConfidence: docState.structureConfidence,
        isLongDocument: docState.isLongDocument,
        outlinePreferred: docState.outlinePreferred,
        pageCount: docState.pageCount,
        docType: docState.docType,
      };
    },

    getDocumentStructureMeta() {
      return { ...docState };
    },

    setDocumentLongDocOverride(req: Record<string, any>) {
      docState.longDocOverride = req?.override ?? null;
      if (typeof req?.override === 'boolean') {
        docState.isLongDocument = req.override;
      }
      return {
        ok: true,
        documentKey: req?.documentKey ?? documentKey,
        sourceType: req?.sourceType ?? sourceType,
        override: docState.longDocOverride,
        isLongDocument: docState.isLongDocument,
      };
    },

    readDocumentSection(req: Record<string, any>) {
      const node = nodes.find((n) => n.nodeId === req?.nodeId) ?? null;
      const chunks = chunksByNode[req?.nodeId] ?? [
        { chunkId: `${req?.nodeId}_c1`, pageIndex: Math.max(0, node?.pageStart ?? 0), text: `Content for ${node?.title ?? req?.nodeId}` },
      ];
      return {
        node,
        chunks,
        totalChunks: chunks.length,
        offsetChunks: 0,
        nextOffsetChunks: null,
        hasMore: false,
        truncated: false,
        estimatedTokens: 320,
      };
    },

    saveNodeSummary(req: Record<string, any>) {
      savedNodeCalls.push({ ...req });
      const target = nodes.find((n) => n.nodeId === req?.nodeId);
      if (target) {
        target.summaryText = req.summaryText;
        target.summaryPreview = String(req.summaryText ?? '').slice(0, 160);
        target.summaryStatus = req.summaryStatus;
        target.summaryModelKey = req.summaryModelKey;
        target.hasSummary = Boolean(req.summaryText);
      }
      return { ok: true, nodeId: req?.nodeId };
    },

    saveDocumentOverview(req: Record<string, any>) {
      savedOverviewCalls.push({ ...req });
      docState.overviewStatus = req.overviewStatus;
      docState.overviewJson = req.overviewJson;
      docState.overviewModelKey = req.overviewModelKey;
      if (req.docType) docState.docType = req.docType;
      return { ok: true };
    },

    createAgentRun(req: Record<string, any>) {
      const run = {
        runId: req.runId,
        sessionId: req.sessionId,
        status: req.status ?? 'running',
        model: req.model ?? '',
        promptTokens: Number(req.promptTokens) || 0,
        completionTokens: Number(req.completionTokens) || 0,
        turns: Number(req.turns) || 0,
      };
      agentRuns.set(req.runId, run);
      return { ...run };
    },

    appendAgentRunEvent(req: Record<string, any>) {
      const run = agentRuns.get(req.runId);
      if (run) {
        run.promptTokens += Number(req.promptTokens) || 0;
        run.completionTokens += Number(req.completionTokens) || 0;
        run.turns = Math.max(run.turns, Number(req.turn) || 0);
      }
      agentRunEvents.push({ ...req });
      return { id: agentRunEvents.length, ...req };
    },

    finishAgentRun(req: Record<string, any>) {
      const run = agentRuns.get(req.runId);
      if (run) {
        run.status = req.status;
        run.promptTokens += Number(req.promptTokens) || 0;
        run.completionTokens += Number(req.completionTokens) || 0;
        run.turns = Math.max(run.turns, Number(req.turns) || 0);
      }
      return run ? { ...run } : null;
    },
  };

  return ragStore;
}

// ---------------------------------------------------------------------------
// 1. summaryPrompt.cjs doc_type templates & backward compatibility
// ---------------------------------------------------------------------------

test('summaryPrompt exports OVERVIEW_DOC_TYPES and builds tailored prompts for all 5 doc_types without breaking buildPaperSummaryPrompt', () => {
  assert.deepEqual([...OVERVIEW_DOC_TYPES], ['thesis', 'textbook', 'report', 'manual', 'paper']);

  const expectations: Record<string, RegExp> = {
    thesis: /research question.*chapter contributions.*modeling assumptions.*validation.*limitations/is,
    textbook: /core concepts.*theorems.*equations.*dependencies.*exercise methods/is,
    report: /executive findings.*metrics.*methodology.*recommendations.*caveats/is,
    manual: /procedures.*workflows.*parameters.*constraints.*error handling.*safety boundaries/is,
    paper: /section claims.*method details.*quantitative findings.*caveats/is,
  };

  for (const docType of OVERVIEW_DOC_TYPES) {
    const nodePrompt = buildLongDocNodeSummaryPrompt({
      docType,
      node: { nodeId: 'n1', title: 'Chapter 3', pageStart: 40, pageEnd: 65, depth: 1 },
      sectionText: '[p. 40 | chunk:c1] Section body text.',
      responseLanguage: 'English',
      paperTitle: 'Sample Long Document',
    });
    assert.equal(nodePrompt.docType, docType);
    assert.match(nodePrompt.systemPrompt, expectations[docType]);
    assert.match(nodePrompt.systemPrompt, /keyEquationsOrTables/);
    assert.match(nodePrompt.systemPrompt, /pageRange/);
    assert.equal(nodePrompt.messages.length, 2);
    assert.equal(nodePrompt.messages[0].role, 'system');
    assert.equal(nodePrompt.messages[1].role, 'user');
    assert.ok(nodePrompt.userPrompt.includes('Section body text.'));

    const docPrompt = buildLongDocDocumentOverviewPrompt({
      docType,
      paperTitle: 'Sample Long Document',
      pageCount: 220,
      chapterSummaries: [{ nodeId: 'n1', title: 'Chapter 3', pageRange: 'pp. 40-65', summary: 'Grounded summary.' }],
      responseLanguage: 'English',
    });
    assert.equal(docPrompt.docType, docType);
    assert.match(docPrompt.systemPrompt, /ZERO FABRICATION/i);
    assert.ok(docPrompt.userPrompt.includes('Grounded summary.'));
  }

  // Legacy paper summary prompt remains unchanged.
  const legacyPrompt = buildPaperSummaryPrompt({ outputLanguage: 'English' });
  assert.match(legacyPrompt, /originalTitle, title, overview, background, researchProblem/);

  // Tolerant parser handles JSON with LaTeX and returns formatted card text.
  const parsedCard = parseAndNormalizeNodeSummaryResponse(
    JSON.stringify({
      summary: 'Derives rotor thrust via $\\alpha$ scaling (pp. 1-15).',
      keyPoints: ['Momentum balance (p. 3)'],
      keyEquationsOrTables: ['Eq. (1.1)'],
      pageRange: 'pp. 1-15',
    }),
    { node: { pageStart: 1, pageEnd: 15 }, docType: 'thesis' },
  );
  assert.equal(parsedCard.pageRange, 'pp. 1-15');
  assert.deepEqual(parsedCard.keyEquationsOrTables, ['Eq. (1.1)']);
  assert.ok(parsedCard.formattedText.includes('Eq. (1.1)'));
});

// ---------------------------------------------------------------------------
// 2. estimateDocumentOverview (ZERO LLM calls, skips noise roles, accurate counts)
// ---------------------------------------------------------------------------

test('estimateDocumentOverview performs deterministic pre-flight cost estimation with ZERO LLM calls and excludes references/index', async () => {
  const ragStore = createMockRagStore();

  const estimate = await estimateDocumentOverview({
    ragStore,
    documentKey: 'native-library:thesis-1',
    docType: 'thesis',
    modelKey: 'gpt-4o-mini',
  });

  assert.equal(estimate.ok, true);
  assert.equal(estimate.docType, 'thesis');
  assert.equal(estimate.pageCount, 180);
  // 4 eligible nodes (ch1, ch1-1, ch1-2, ch2); refs + idx excluded.
  assert.equal(estimate.totalNodes, 4);
  assert.equal(estimate.excludedNoiseNodeCount, 2);
  assert.equal(estimate.chapterCount, 2); // ch1, ch2
  assert.equal(estimate.leafCount, 3); // ch1-1, ch1-2, ch2
  assert.equal(estimate.completedNodeCount, 0);
  assert.equal(estimate.pendingNodeCount, 4);
  // 4 node summaries + 1 top-level document overview = 5 calls.
  assert.equal(estimate.estimatedCalls, 5);
  assert.ok(estimate.estimatedInputTokens > 0);
  assert.ok(estimate.estimatedOutputTokens > 0);
  assert.equal(estimate.estimatedTotalTokens, estimate.estimatedInputTokens + estimate.estimatedOutputTokens);
  assert.equal(estimate.alreadyReady, false);

  // Mark 2 leaves as already completed for the same modelKey -> pending drops by 2.
  ragStore.saveNodeSummary({
    documentKey: 'native-library:thesis-1',
    sourceType: 'mineru-markdown',
    nodeId: 'ch1-1',
    summaryText: 'Done 1.1',
    summaryStatus: 'ready',
    summaryModelKey: 'gpt-4o-mini',
  });
  ragStore.saveNodeSummary({
    documentKey: 'native-library:thesis-1',
    sourceType: 'mineru-markdown',
    nodeId: 'ch1-2',
    summaryText: 'Done 1.2',
    summaryStatus: 'ready',
    summaryModelKey: 'gpt-4o-mini',
  });

  const partialEstimate = await estimateDocumentOverview({
    ragStore,
    documentKey: 'native-library:thesis-1',
    modelKey: 'gpt-4o-mini',
  });
  assert.equal(partialEstimate.completedNodeCount, 2);
  assert.equal(partialEstimate.pendingNodeCount, 2);
  assert.equal(partialEstimate.estimatedCalls, 3); // ch1 + ch2 + doc

  // Switching modelKey invalidates prior completions.
  const newModelEstimate = await estimateDocumentOverview({
    ragStore,
    documentKey: 'native-library:thesis-1',
    modelKey: 'deepseek-chat',
  });
  assert.equal(newModelEstimate.completedNodeCount, 0);
  assert.equal(newModelEstimate.pendingNodeCount, 4);
  assert.equal(newModelEstimate.estimatedCalls, 5);

  // ADR-0003 exclusion check.
  const excludedEstimate = await estimateDocumentOverview({
    ragStore,
    documentKey: 'native-library:thesis-1',
    excludedDocumentKeys: ['thesis-1'],
  });
  assert.equal(excludedEstimate.ok, false);
  assert.equal(excludedEstimate.excluded, true);
  assert.equal(excludedEstimate.estimatedCalls, 0);
});

// ---------------------------------------------------------------------------
// 3. generateDocumentOverview: two-layer order, doc_type templates, agent_runs,
//    ADR-0003 exclusion, pause mid-run & zero-duplicate-billing resume
// ---------------------------------------------------------------------------

test('generateDocumentOverview executes bottom-up two-layer synthesis, persists every node immediately, logs agent_runs, and honors templates', async () => {
  for (const docType of ['thesis', 'textbook', 'report', 'manual'] as const) {
    const ragStore = createMockRagStore({ docType });
    const callOrder: string[] = [];
    const progressEvents: Array<Record<string, any>> = [];

    const result = await generateDocumentOverview({
      ragStore,
      documentKey: 'native-library:thesis-1',
      docType,
      paperTitle: `Sample ${docType}`,
      llmConfig: { model: 'mock-fast-model' },
      modelKey: 'mock-fast-model',
      responseLanguage: 'English',
      concurrency: 2,
      onProgress: (event: Record<string, any>) => progressEvents.push(event),
      chatRequestImpl: async (_cfg: any, messages: Array<{ role: string; content: string }>) => {
        const sys = messages[0].content;
        const user = JSON.parse(messages[1].content);
        assert.ok(sys.includes(`doc_type: ${docType}`), `expected doc_type ${docType} in system prompt`);

        if (user.chapterSummaries) {
          callOrder.push('document');
          return {
            usage: { prompt_tokens: 400, completion_tokens: 180, total_tokens: 580 },
            choices: [{
              message: {
                content: JSON.stringify({
                  title: `Sample ${docType}`,
                  executiveSummary: `Executive synthesis for ${docType}.`,
                  coreThemes: ['Aerodynamics', 'Validation'],
                  readingGuide: 'Read Ch. 1 then Ch. 2.',
                  keyTakeaways: ['6.4% hover FM gain'],
                  limitationsOrCaveats: 'Validated up to Re = 5e5.',
                  chapters: user.chapterSummaries.map((c: any) => ({
                    nodeId: c.nodeId,
                    title: c.title,
                    pageRange: c.pageRange,
                    summary: c.summary,
                  })),
                }),
              },
            }],
          };
        }

        const nodeId = user.node.nodeId as string;
        callOrder.push(nodeId);
        // Layer 2 parent (`ch1`) MUST receive both child summaries (from Layer 1).
        if (nodeId === 'ch1') {
          assert.ok(Array.isArray(user.childSummaries));
          assert.deepEqual(
            user.childSummaries.map((c: any) => c.nodeId).sort(),
            ['ch1-1', 'ch1-2'],
          );
        }
        return {
          usage: { prompt_tokens: 200, completion_tokens: 90, total_tokens: 290 },
          choices: [{
            message: {
              content: JSON.stringify({
                summary: `Summary for ${nodeId} (${docType}).`,
                keyPoints: [`Key finding from ${nodeId}`],
                keyEquationsOrTables: nodeId === 'ch1-1' ? ['Eq. (1.1)'] : [],
                pageRange: user.node.pageRange,
              }),
            },
          }],
        };
      },
    });

    assert.equal(result.ok, true);
    assert.equal(result.paused, false);
    assert.equal(result.status, 'ready');
    assert.equal(result.docType, docType);
    assert.equal(result.totalNodes, 4);
    assert.equal(result.completedNodeCount, 4);
    assert.equal(result.llmCallsUsed, 5); // 3 leaves + 1 parent + 1 doc

    // Verify bottom-up ordering: ch1-1 and ch1-2 completed before ch1; document was last.
    assert.ok(callOrder.indexOf('ch1-1') < callOrder.indexOf('ch1'));
    assert.ok(callOrder.indexOf('ch1-2') < callOrder.indexOf('ch1'));
    assert.equal(callOrder[callOrder.length - 1], 'document');

    // Every eligible node persisted immediately via saveNodeSummary; noise nodes untouched.
    assert.deepEqual(
      ragStore.savedNodeCalls.map((c) => c.nodeId).sort(),
      ['ch1', 'ch1-1', 'ch1-2', 'ch2'],
    );
    assert.equal(ragStore.docState.overviewStatus, 'ready');

    // agent_runs accounting tracked accurately.
    const run = ragStore.agentRuns.get(result.runId);
    assert.ok(run);
    assert.equal(run.status, 'done');
    assert.equal(run.promptTokens, 4 * 200 + 400);
    assert.equal(run.completionTokens, 4 * 90 + 180);
    assert.equal(run.turns, 5);
    assert.equal(result.tokensUsed.totalTokens, run.promptTokens + run.completionTokens);

    // Progress events emitted across all 3 phases.
    assert.ok(progressEvents.some((e) => e.phase === 'leaf'));
    assert.ok(progressEvents.some((e) => e.phase === 'chapter'));
    assert.ok(progressEvents.some((e) => e.phase === 'document'));

    // Reading persisted overview requires ZERO LLM calls.
    const loaded = await getDocumentOverview({
      ragStore,
      documentKey: 'native-library:thesis-1',
    });
    assert.equal(loaded.ok, true);
    assert.equal(loaded.status, 'ready');
    assert.equal(loaded.chapters.length, 2);
    assert.equal(loaded.completedNodeCount, 4);
  }
});

test('overview granularity collapses micro-leaf subtrees in standard mode while preserving full expansion in detailed mode', async () => {
  const buildMicroLeafNodes = (): MockNode[] => [
    {
      nodeId: 'ch1',
      parentNodeId: null,
      depth: 1,
      ordinal: 1,
      title: 'Chapter 1: Short Overview',
      sectionPath: ['Chapter 1: Short Overview'],
      role: 'body',
      pageStart: 0,
      pageEnd: 3,
      pageNumber: 1,
      chunkStart: 0,
      chunkEnd: 3,
      chunkCount: 4,
      tokenEstimate: 300,
      hasSummary: false,
      summaryStatus: 'pending',
      summaryPreview: '',
      summaryText: '',
    },
    {
      nodeId: 'ch1-1',
      parentNodeId: 'ch1',
      depth: 2,
      ordinal: 2,
      title: '1.1 Micro Motivation',
      sectionPath: ['Chapter 1: Short Overview', '1.1 Micro Motivation'],
      role: 'body',
      pageStart: 0,
      pageEnd: 1,
      pageNumber: 1,
      chunkStart: 0,
      chunkEnd: 1,
      chunkCount: 2,
      tokenEstimate: 100,
      hasSummary: false,
      summaryStatus: 'pending',
      summaryPreview: '',
      summaryText: '',
    },
    {
      nodeId: 'ch1-2',
      parentNodeId: 'ch1',
      depth: 2,
      ordinal: 3,
      title: '1.2 Micro Objectives',
      sectionPath: ['Chapter 1: Short Overview', '1.2 Micro Objectives'],
      role: 'body',
      pageStart: 2,
      pageEnd: 3,
      pageNumber: 3,
      chunkStart: 2,
      chunkEnd: 3,
      chunkCount: 2,
      tokenEstimate: 120,
      hasSummary: false,
      summaryStatus: 'pending',
      summaryPreview: '',
      summaryText: '',
    },
    {
      nodeId: 'ch2',
      parentNodeId: null,
      depth: 1,
      ordinal: 4,
      title: 'Chapter 2: Main Theory',
      sectionPath: ['Chapter 2: Main Theory'],
      role: 'body',
      pageStart: 4,
      pageEnd: 29,
      pageNumber: 5,
      chunkStart: 4,
      chunkEnd: 27,
      chunkCount: 24,
      tokenEstimate: 2400,
      hasSummary: false,
      summaryStatus: 'pending',
      summaryPreview: '',
      summaryText: '',
    },
  ];

  const mockChat = (called: string[]) => async (_cfg: any, messages: Array<{ role: string; content: string }>) => {
    const user = JSON.parse(messages[1].content);
    if (user.chapterSummaries) {
      called.push('document');
      return {
        usage: { prompt_tokens: 200, completion_tokens: 80, total_tokens: 280 },
        choices: [{
          message: {
            content: JSON.stringify({
              title: 'Micro Leaf Study',
              executiveSummary: 'Document guide.',
              coreThemes: ['Structure'],
              readingGuide: 'Read Ch. 1 then Ch. 2.',
              keyTakeaways: ['Compact cards'],
              limitationsOrCaveats: 'None.',
              chapters: user.chapterSummaries,
            }),
          },
        }],
      };
    }
    const nodeId = user.node.nodeId as string;
    called.push(nodeId);
    return {
      usage: { prompt_tokens: 120, completion_tokens: 60, total_tokens: 180 },
      choices: [{
        message: {
          content: JSON.stringify({
            summary: `Summary for ${nodeId}`,
            keyPoints: [`Point ${nodeId}`],
            keyEquationsOrTables: [],
            pageRange: user.node.pageRange,
          }),
        },
      }],
    };
  };

  // Standard granularity collapses the micro-leaf subtree into ch1.
  const stdStore = createMockRagStore({ nodes: buildMicroLeafNodes() });
  const stdEstimate = await estimateDocumentOverview({
    ragStore: stdStore,
    documentKey: 'native-library:thesis-1',
    granularity: 'standard',
    modelKey: 'mock-granularity-model',
  });
  assert.equal(stdEstimate.ok, true);
  assert.equal(stdEstimate.granularity, 'standard');
  assert.equal(stdEstimate.totalNodes, 2);
  assert.equal(stdEstimate.estimatedCalls, 3); // ch1 (collapsed) + ch2 + document

  const stdCalled: string[] = [];
  const stdResult = await generateDocumentOverview({
    ragStore: stdStore,
    documentKey: 'native-library:thesis-1',
    granularity: 'standard',
    llmConfig: { model: 'mock-granularity-model' },
    modelKey: 'mock-granularity-model',
    chatRequestImpl: mockChat(stdCalled),
  });
  assert.equal(stdResult.ok, true);
  assert.equal(stdResult.llmCallsUsed, 3);
  assert.equal(stdCalled.includes('ch1-1'), false);
  assert.equal(stdCalled.includes('ch1-2'), false);
  assert.equal(stdCalled.includes('ch1'), true);
  assert.equal(stdCalled.includes('ch2'), true);

  // Detailed granularity preserves full bottom-up expansion of both micro-leaves and parent.
  const detStore = createMockRagStore({ nodes: buildMicroLeafNodes() });
  const detEstimate = await estimateDocumentOverview({
    ragStore: detStore,
    documentKey: 'native-library:thesis-1',
    granularity: 'detailed',
    modelKey: 'mock-granularity-model',
  });
  assert.equal(detEstimate.ok, true);
  assert.equal(detEstimate.granularity, 'detailed');
  assert.equal(detEstimate.totalNodes, 4);
  assert.equal(detEstimate.estimatedCalls, 5); // ch1-1 + ch1-2 + ch1 + ch2 + document

  const detCalled: string[] = [];
  const detResult = await generateDocumentOverview({
    ragStore: detStore,
    documentKey: 'native-library:thesis-1',
    granularity: 'detailed',
    llmConfig: { model: 'mock-granularity-model' },
    modelKey: 'mock-granularity-model',
    chatRequestImpl: mockChat(detCalled),
  });
  assert.equal(detResult.ok, true);
  assert.equal(detResult.llmCallsUsed, 5);
  assert.ok(detCalled.indexOf('ch1-1') >= 0 && detCalled.indexOf('ch1-1') < detCalled.indexOf('ch1'));
  assert.ok(detCalled.indexOf('ch1-2') >= 0 && detCalled.indexOf('ch1-2') < detCalled.indexOf('ch1'));
  assert.equal(detCalled[detCalled.length - 1], 'document');
});

test('generateDocumentOverview enforces ADR-0003 excludedDocumentKeys before any LLM call', async () => {
  const ragStore = createMockRagStore();
  let llmCalled = false;

  await assert.rejects(
    generateDocumentOverview({
      ragStore,
      documentKey: 'native-library:thesis-1',
      excludedDocumentKeys: ['thesis-1'], // bare id matches native-library:thesis-1
      chatRequestImpl: async () => {
        llmCalled = true;
        throw new Error('should never invoke LLM');
      },
    }),
    (error: any) => error?.code === 'RAG_DOCUMENT_EXCLUDED' && /RAG_DOCUMENT_EXCLUDED/.test(error.message),
  );

  assert.equal(llmCalled, false);
  assert.equal(ragStore.agentRuns.size, 0);
  assert.equal(ragStore.savedNodeCalls.length, 0);

  const loaded = await getDocumentOverview({
    ragStore,
    documentKey: 'native-library:thesis-1',
    excludedDocumentKeys: ['thesis-1'],
  });
  assert.equal(loaded.excluded, true);
  assert.equal(loaded.status, 'excluded');
  assert.equal(loaded.overview, null);
  assert.deepEqual(loaded.chapters, []);
});

test('generateDocumentOverview pauses cleanly mid-run and resumes with ZERO duplicate LLM billing', async () => {
  const ragStore = createMockRagStore();
  const requestId = 'req-pause-resume-1';
  const firstRunCalls: string[] = [];

  const pausedResult = await generateDocumentOverview({
    ragStore,
    documentKey: 'native-library:thesis-1',
    docType: 'thesis',
    llmConfig: { model: 'mock-resume-model' },
    modelKey: 'mock-resume-model',
    concurrency: 1, // deterministic sequential order so pause hits cleanly after node 1
    requestId,
    chatRequestImpl: async (_cfg: any, messages: Array<{ role: string; content: string }>, extra: any) => {
      const user = JSON.parse(messages[1].content);
      const nodeId = user.node?.nodeId ?? 'document';
      firstRunCalls.push(nodeId);

      // Pause after 2nd leaf begins, or trigger pause right after 1st leaf returns.
      if (firstRunCalls.length === 1) {
        return {
          usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
          choices: [{
            message: {
              content: JSON.stringify({
                summary: `Persisted leaf summary for ${nodeId}.`,
                keyPoints: ['Point 1'],
                keyEquationsOrTables: [],
                pageRange: user.node.pageRange,
              }),
            },
          }],
        };
      }

      // On the 2nd leaf call, pause the active overview job.
      const pauseAck = pauseDocumentOverview(requestId);
      assert.equal(pauseAck.paused, true);
      assert.equal(extra.signal.aborted, true);
      const abortErr = new Error('aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    },
  });

  assert.equal(pausedResult.ok, true);
  assert.equal(pausedResult.paused, true);
  assert.equal(pausedResult.status, 'paused');
  assert.equal(ragStore.docState.overviewStatus, 'paused');
  // First leaf summary is intact in rag_nodes!
  assert.equal(ragStore.savedNodeCalls.length, 1);
  const completedLeafId = ragStore.savedNodeCalls[0].nodeId;
  assert.equal(ragStore.agentRuns.get(pausedResult.runId)?.status, 'aborted');

  // Now resume with the same modelKey: completedLeafId MUST NOT be called again!
  const resumedCalls: string[] = [];
  const resumedResult = await generateDocumentOverview({
    ragStore,
    documentKey: 'native-library:thesis-1',
    docType: 'thesis',
    llmConfig: { model: 'mock-resume-model' },
    modelKey: 'mock-resume-model',
    concurrency: 2,
    chatRequestImpl: async (_cfg: any, messages: Array<{ role: string; content: string }>) => {
      const user = JSON.parse(messages[1].content);
      const id = user.chapterSummaries ? 'document' : user.node.nodeId;
      resumedCalls.push(id);
      if (id === 'document') {
        return {
          usage: { prompt_tokens: 300, completion_tokens: 120, total_tokens: 420 },
          choices: [{
            message: {
              content: JSON.stringify({
                title: 'Resumed Thesis',
                executiveSummary: 'Full resumed guide.',
                coreThemes: ['Theme A'],
                readingGuide: 'Ch1 -> Ch2',
                keyTakeaways: ['Takeaway 1'],
                limitationsOrCaveats: 'None noted.',
                chapters: user.chapterSummaries,
              }),
            },
          }],
        };
      }
      return {
        usage: { prompt_tokens: 120, completion_tokens: 60, total_tokens: 180 },
        choices: [{
          message: {
            content: JSON.stringify({
              summary: `Resumed summary for ${id}.`,
              keyPoints: [`Point for ${id}`],
              keyEquationsOrTables: [],
              pageRange: user.node.pageRange,
            }),
          },
        }],
      };
    },
  });

  assert.equal(resumedResult.ok, true);
  assert.equal(resumedResult.paused, false);
  assert.equal(resumedResult.status, 'ready');
  assert.equal(resumedResult.skippedNodeCount, 1);
  assert.equal(resumedCalls.includes(completedLeafId), false, 'Already-completed node must NEVER be billed twice on resume');
  assert.equal(resumedCalls.length, 4); // remaining 2 leaves + 1 parent + 1 document
});

// ---------------------------------------------------------------------------
// 4. ADR-0002 exportOverviewToNote: valid Tiptap JSON + paperquay://anchor + ZERO Vault writes
// ---------------------------------------------------------------------------

test('exportOverviewToNote creates valid Tiptap JSON note with paperquay://anchor links and NEVER writes to Obsidian Vault', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pq-r4-overview-note-'));
  const fakeVaultDir = path.join(tmpDir, 'obsidian-vault');
  fs.mkdirSync(fakeVaultDir, { recursive: true });

  const noteStore = createNoteStore({
    notesDatabasePath: path.join(tmpDir, 'paperquay-notes.sqlite'),
  });
  t.after(() => {
    noteStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  });

  const ragStore = createMockRagStore({ docType: 'textbook', pageCount: 320 });
  await generateDocumentOverview({
    ragStore,
    documentKey: 'native-library:book-42',
    docType: 'textbook',
    paperTitle: 'Principles of Helicopter Aerodynamics',
    llmConfig: { model: 'mock-model' },
    modelKey: 'mock-model',
    chatRequestImpl: async (_cfg: any, messages: Array<{ role: string; content: string }>) => {
      const user = JSON.parse(messages[1].content);
      if (user.chapterSummaries) {
        return {
          choices: [{
            message: {
              content: JSON.stringify({
                title: 'Principles of Helicopter Aerodynamics',
                executiveSummary: 'Comprehensive rotorcraft textbook guide.',
                coreThemes: ['Momentum theory', 'Vortex wake modeling'],
                readingGuide: 'Study Ch. 1 before Ch. 2.',
                keyTakeaways: ['Tip loss factor B governs hover efficiency'],
                limitationsOrCaveats: 'Assumes incompressible flow in early chapters.',
                chapters: user.chapterSummaries,
              }),
            },
          }],
        };
      }
      return {
        choices: [{
          message: {
            content: JSON.stringify({
              summary: `Grounded chapter summary for ${user.node.title}.`,
              keyPoints: ['Core theorem derived on p. 12'],
              keyEquationsOrTables: ['Eq. (2.4)'],
              pageRange: user.node.pageRange,
            }),
          },
        }],
      };
    },
  });

  const exported = await exportOverviewToNote({
    ragStore,
    noteStore,
    paperId: 'native-library:book-42',
    paperTitle: 'Principles of Helicopter Aerodynamics',
    documentKey: 'native-library:book-42',
    locale: 'en-US',
  });

  assert.equal(exported.ok, true);
  assert.ok(exported.noteId);
  assert.equal(exported.chapterCount, 2);
  assert.equal(exported.anchorCount, 2);

  const savedNote = noteStore.getNote({ id: exported.noteId });
  assert.ok(savedNote);
  assert.equal(savedNote.paperId, 'book-42');
  assert.equal(savedNote.pageKind, 'overview');
  assert.equal(savedNote.type, 'standalone');
  assert.equal(savedNote.contentJson?.type, 'doc');
  assert.ok(Array.isArray(savedNote.contentJson?.content) && savedNote.contentJson.content.length > 0);
  assert.match(savedNote.content, /paperquay:\/\/anchor\/overview:book-42:/);

  // Every canonical anchor is preserved inside Tiptap JSON (ADR-0002).
  assert.equal(savedNote.anchors.length, 2);
  const embeddedAnchorIds = extractNoteAnchorIds(savedNote.contentJson);
  for (const anchor of savedNote.anchors) {
    assert.equal(embeddedAnchorIds.has(anchor.id), true, `Missing anchor ${anchor.id} in Tiptap contentJson`);
    assert.equal(anchor.paperId, 'book-42');
    assert.ok(anchor.pdfLocation?.pageNumber >= 1);
  }

  // Verify Tiptap JSON contains both noteAnchorLink and noteAnchorBlock nodes.
  const jsonStr = JSON.stringify(savedNote.contentJson);
  assert.ok(jsonStr.includes('"type":"noteAnchorLink"'));
  assert.ok(jsonStr.includes('"type":"noteAnchorBlock"'));

  // Strictly zero files written to Obsidian Vault directory!
  assert.deepEqual(fs.readdirSync(fakeVaultDir), []);

  // Direct buildOverviewNotePayload sanity check.
  const payload = buildOverviewNotePayload({
    paperId: 'book-42',
    paperTitle: 'Principles of Helicopter Aerodynamics',
    documentKey: 'native-library:book-42',
    sourceType: 'mineru-markdown',
    overview: { docType: 'textbook', executiveSummary: 'Guide', chapters: [] },
    nodes: ragStore.nodes.filter((n) => n.depth === 1 && n.role === 'body'),
    locale: 'zh-CN',
  });
  assert.equal(payload.contentJson.type, 'doc');
  assert.equal(payload.anchorCount, 2);

  // ADR-0003 guard on export.
  await assert.rejects(
    exportOverviewToNote({
      ragStore,
      noteStore,
      documentKey: 'native-library:book-42',
      excludedDocumentKeys: ['book-42'],
    }),
    (error: any) => error?.code === 'RAG_DOCUMENT_EXCLUDED',
  );
});

test('real SQLite createRagStore 30-page integration: exact 1-based pp. 1-10, pp. 11-20, pp. 21-30 across prompts, getDocumentOverview, and note anchors', async (t) => {
  const { createRagStore } = require('../electron/backend/ragStore.cjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pq-r4-overview-real-sqlite-'));
  const ragStore = createRagStore(
    { ragDatabasePath: path.join(tmpDir, 'paperquay-rag.sqlite') },
    { deferVectorBackfill: true },
  );
  const noteStore = createNoteStore({
    notesDatabasePath: path.join(tmpDir, 'paperquay-notes.sqlite'),
  });
  t.after(() => {
    ragStore.close();
    noteStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  });

  const documentKey = 'native-library:book-30p';
  const chunks = Array.from({ length: 30 }, (_, pageIndex) => {
    const chapterTitle = pageIndex < 10
      ? 'Chapter 1 Introduction'
      : pageIndex < 20
        ? 'Chapter 2 Methods'
        : 'Chapter 3 Results';
    return {
      chunkId: `c${pageIndex}`,
      chunkIndex: pageIndex,
      pageIndex,
      sectionPath: [chapterTitle],
      text: `${chapterTitle} content on PDF page ${pageIndex + 1}.`,
      embedding: [1, 0, 0, 0],
    };
  });

  ragStore.indexDocument({
    documentKey,
    title: '30-Page Rotorcraft Guide',
    sourceType: 'mineru-markdown',
    sourceSignature: 'sig-30p',
    embeddingModelKey: 'embed-v1',
    totalChunkCount: 30,
    pageCount: 30,
    itemType: 'book',
    pdfOutline: [
      { title: 'Chapter 1 Introduction', pageNumber: 1, items: [] },
      { title: 'Chapter 2 Methods', pageNumber: 11, items: [] },
      { title: 'Chapter 3 Results', pageNumber: 21, items: [] },
    ],
    chunks,
  });

  // Confirm real SQLite outline tree returns 0-based pageStart/pageEnd + 1-based pageNumber.
  const rawTree = ragStore.getDocumentOutlineTree({ documentKey });
  assert.deepEqual(
    rawTree.nodes.map((n: any) => ({
      title: n.title,
      pageStart: n.pageStart,
      pageEnd: n.pageEnd,
      pageNumber: n.pageNumber,
    })),
    [
      { title: 'Chapter 1 Introduction', pageStart: 0, pageEnd: 9, pageNumber: 1 },
      { title: 'Chapter 2 Methods', pageStart: 10, pageEnd: 19, pageNumber: 11 },
      { title: 'Chapter 3 Results', pageStart: 20, pageEnd: 29, pageNumber: 21 },
    ],
  );

  const seenNodePrompts: Array<{ title: string; pageRange: string; pageStart: number; pageEnd: number }> = [];
  let seenDocPromptChapters: Array<{ title: string; pageRange: string }> = [];

  const genRes = await generateDocumentOverview({
    ragStore,
    documentKey,
    docType: 'textbook',
    paperTitle: '30-Page Rotorcraft Guide',
    llmConfig: { model: 'mock-30p' },
    modelKey: 'mock-30p',
    responseLanguage: 'English',
    concurrency: 1,
    chatRequestImpl: async (_cfg: any, messages: Array<{ role: string; content: string }>) => {
      const user = JSON.parse(messages[1].content);
      if (user.chapterSummaries) {
        seenDocPromptChapters = user.chapterSummaries.map((c: any) => ({
          title: c.title,
          pageRange: c.pageRange,
        }));
        return {
          choices: [{
            message: {
              content: JSON.stringify({
                title: '30-Page Rotorcraft Guide',
                executiveSummary: 'Covers intro, methods, and results across 30 pages.',
                coreThemes: ['Intro', 'Methods', 'Results'],
                readingGuide: 'Read sequentially pp. 1-30.',
                keyTakeaways: ['Exact page alignment verified'],
                limitationsOrCaveats: 'None.',
                chapters: user.chapterSummaries,
              }),
            },
          }],
        };
      }
      seenNodePrompts.push({
        title: user.node.title,
        pageRange: user.node.pageRange,
        pageStart: user.node.pageStart,
        pageEnd: user.node.pageEnd,
      });
      return {
        choices: [{
          message: {
            content: JSON.stringify({
              summary: `Summary for ${user.node.title} (${user.node.pageRange}).`,
              keyPoints: [`Grounded in ${user.node.pageRange}`],
              keyEquationsOrTables: [],
              pageRange: user.node.pageRange,
            }),
          },
        }],
      };
    },
  });

  assert.equal(genRes.ok, true);
  // 1) Node prompts received exact 1-based pageRange and pageStart/pageEnd (NEVER "" or "pp. 10-19").
  assert.deepEqual(seenNodePrompts, [
    { title: 'Chapter 1 Introduction', pageRange: 'pp. 1-10', pageStart: 1, pageEnd: 10 },
    { title: 'Chapter 2 Methods', pageRange: 'pp. 11-20', pageStart: 11, pageEnd: 20 },
    { title: 'Chapter 3 Results', pageRange: 'pp. 21-30', pageStart: 21, pageEnd: 30 },
  ]);
  assert.deepEqual(seenDocPromptChapters, [
    { title: 'Chapter 1 Introduction', pageRange: 'pp. 1-10' },
    { title: 'Chapter 2 Methods', pageRange: 'pp. 11-20' },
    { title: 'Chapter 3 Results', pageRange: 'pp. 21-30' },
  ]);

  // 2) getDocumentOverview returns exact 1-based pageStart/pageEnd/pageNumber/pageRange + 0-based indices.
  const loaded = await getDocumentOverview({ ragStore, documentKey });
  assert.deepEqual(
    loaded.chapters.map((c: any) => ({
      title: c.title,
      pageStart: c.pageStart,
      pageEnd: c.pageEnd,
      pageNumber: c.pageNumber,
      pageStartIndex: c.pageStartIndex,
      pageEndIndex: c.pageEndIndex,
      pageRange: c.pageRange,
    })),
    [
      { title: 'Chapter 1 Introduction', pageStart: 1, pageEnd: 10, pageNumber: 1, pageStartIndex: 0, pageEndIndex: 9, pageRange: 'pp. 1-10' },
      { title: 'Chapter 2 Methods', pageStart: 11, pageEnd: 20, pageNumber: 11, pageStartIndex: 10, pageEndIndex: 19, pageRange: 'pp. 11-20' },
      { title: 'Chapter 3 Results', pageStart: 21, pageEnd: 30, pageNumber: 21, pageStartIndex: 20, pageEndIndex: 29, pageRange: 'pp. 21-30' },
    ],
  );

  // 3) Direct buildOverviewNotePayload (both from loaded overview and raw 0-based nodes) produces zero double -1 shift.
  const directPayload = buildOverviewNotePayload({
    paperId: 'book-30p',
    paperTitle: '30-Page Rotorcraft Guide',
    documentKey,
    sourceType: 'mineru-markdown',
    overview: loaded.overview,
    nodes: rawTree.nodes,
    locale: 'en-US',
  });
  assert.deepEqual(
    directPayload.anchors.map((a: any) => ({
      label: a.label,
      pageIndex: a.pageIndex,
      pageEndIndex: a.pageEndIndex,
      pdfPage: a.pdfPage,
      pdfPageEnd: a.pdfPageEnd,
      pdfLocationPage: a.pdfLocation.pageNumber,
    })),
    [
      { label: 'P1–P10', pageIndex: 0, pageEndIndex: 9, pdfPage: 1, pdfPageEnd: 10, pdfLocationPage: 1 },
      { label: 'P11–P20', pageIndex: 10, pageEndIndex: 19, pdfPage: 11, pdfPageEnd: 20, pdfLocationPage: 11 },
      { label: 'P21–P30', pageIndex: 20, pageEndIndex: 29, pdfPage: 21, pdfPageEnd: 30, pdfLocationPage: 21 },
    ],
  );

  // 4) exportOverviewToNote persists exact anchors in SQLite noteStore.
  const exported = await exportOverviewToNote({
    ragStore,
    noteStore,
    paperId: documentKey,
    paperTitle: '30-Page Rotorcraft Guide',
    documentKey,
    locale: 'en-US',
  });
  const note = noteStore.getNote({ id: exported.noteId });
  assert.deepEqual(
    note.anchors.map((a: any) => ({
      label: a.label,
      pageIndex: a.pageIndex,
      pageEndIndex: a.pageEndIndex,
      pdfLocationPage: a.pdfLocation?.pageNumber,
    })),
    [
      { label: 'P1–P10', pageIndex: 0, pageEndIndex: 9, pdfLocationPage: 1 },
      { label: 'P11–P20', pageIndex: 10, pageEndIndex: 19, pdfLocationPage: 11 },
      { label: 'P21–P30', pageIndex: 20, pageEndIndex: 29, pdfLocationPage: 21 },
    ],
  );
});

// ---------------------------------------------------------------------------
// 5. Generalized qaSynthesisMapReduce.cjs (groupSynthesisSourcesByNode,
//    shouldUseSynthesisMapReduce, single-doc Map-Reduce + per-chapter progress)
// ---------------------------------------------------------------------------

test('groupSynthesisSourcesByNode groups by nodeId, sectionPath, or page bands and splits oversized chapters by tokenBudget', () => {
  const byNode = groupSynthesisSourcesByNode([
    { paperId: 'doc-1', paperTitle: 'Long Thesis', sourceId: 'S1', nodeId: 'ch1', chapterTitle: 'Ch 1 Intro', pageIndex: 2, text: 'A'.repeat(200) },
    { paperId: 'doc-1', paperTitle: 'Long Thesis', sourceId: 'S2', nodeId: 'ch1', chapterTitle: 'Ch 1 Intro', pageIndex: 8, text: 'B'.repeat(200) },
    { paperId: 'doc-1', paperTitle: 'Long Thesis', sourceId: 'S3', sectionPath: ['Ch 2 Method', '2.1 Setup'], pageIndex: 25, text: 'Method details' },
    { paperId: 'doc-1', paperTitle: 'Long Thesis', sourceId: 'S4', pageIndex: 49, text: 'Page 50 finding without nodeId or sectionPath' },
  ], { tokenBudget: 260 });

  assert.equal(byNode.groupingMode, 'node');
  assert.equal(byNode.groups.length, 3);
  assert.equal(byNode.groups[0].nodeId, 'ch1');
  assert.equal(byNode.groups[0].pageStart, 3);
  assert.equal(byNode.groups[0].pageEnd, 9);
  assert.equal(byNode.groups[1].chapterTitle, 'Ch 2 Method');
  assert.equal(byNode.groups[2].groupId, 'pages-46-60');
  assert.equal(byNode.groups[2].chapterTitle, 'Pages 46-60');
  // Tight token budget splits oversized batches cleanly.
  assert.ok(byNode.batches.length >= 2);
});

test('shouldUseSynthesisMapReduce routes multi-paper vs single long-doc vs short paper cleanly', () => {
  assert.deepEqual(
    shouldUseSynthesisMapReduce({ scopeMode: 'selected', paperIds: ['p1', 'p2'] }),
    { enabled: true, groupingMode: 'paper', reason: 'multi-paper' },
  );

  assert.equal(
    shouldUseSynthesisMapReduce({ scopeMode: 'current', isLongDocument: true }).groupingMode,
    'node',
  );
  assert.equal(
    shouldUseSynthesisMapReduce({ scopeMode: 'current', pageCount: 50 }).groupingMode,
    'node',
  );
  assert.equal(
    shouldUseSynthesisMapReduce({ scopeMode: 'current', totalChunkCount: 180 }).groupingMode,
    'node',
  );
  assert.equal(
    shouldUseSynthesisMapReduce({
      scopeMode: 'current',
      pageCount: 25,
      sources: [
        { sourceId: 'S1', nodeId: 'ch1', pageIndex: 1, text: 'a' },
        { sourceId: 'S2', nodeId: 'ch2', pageIndex: 10, text: 'b' },
        { sourceId: 'S3', nodeId: 'ch3', pageIndex: 20, text: 'c' },
      ],
    }).groupingMode,
    'node',
  );
  assert.deepEqual(
    shouldUseSynthesisMapReduce({
      scopeMode: 'current',
      isLongDocument: false,
      pageCount: 12,
      totalChunkCount: 40,
      sources: [
        { sourceId: 'S1', nodeId: 'ch1', pageIndex: 1, text: 'a' },
        { sourceId: 'S2', nodeId: 'ch2', pageIndex: 6, text: 'b' },
      ],
    }),
    { enabled: false, groupingMode: 'none', reason: 'short-single-document' },
  );
});

test('parseAndValidateSingleDocMapOutput and parseAndValidateSynthesisMapOutput reject cross-chapter and fabricated [Sn] IDs', () => {
  const prompt = buildSingleDocSynthesisMapPrompt({
    question: 'Compare assumptions across chapters',
    paperTitle: 'Aero Thesis',
    responseLanguage: 'English',
  });
  assert.match(prompt, /EXACT SAME chapter group/i);

  const rawOutput = JSON.stringify({
    groups: [
      {
        groupId: 'ch1',
        nodeId: 'ch1',
        chapterTitle: 'Chapter 1',
        pageStart: 1,
        pageEnd: 20,
        paperId: 'doc-1',
        claims: [
          { dimension: 'assumptions', statement: 'Quasi-steady inflow', sourceIds: ['S1', 'S3', 'S99'] },
          { dimension: 'other', statement: 'Cross-chapter leak only', sourceIds: ['S3'] },
        ],
      },
      {
        groupId: 'ch2',
        nodeId: 'ch2',
        chapterTitle: 'Chapter 2',
        pageStart: 21,
        pageEnd: 50,
        paperId: 'doc-1',
        claims: [
          { dimension: 'results', statement: 'CFD drag drop 8%', sourceIds: ['S3'] },
        ],
      },
    ],
  });

  const allowed = { ch1: ['S1', 'S2'], ch2: ['S3'] };
  const validated = parseAndValidateSingleDocMapOutput(rawOutput, allowed);
  assert.equal(validated.valid, true);
  assert.equal(validated.filteredCount, 3);
  assert.deepEqual(validated.groups[0].claims[0].sourceIds, ['S1']);
  assert.equal(validated.groups[0].claims.length, 1);
  assert.deepEqual(validated.groups[1].claims[0].sourceIds, ['S3']);

  // Unified parseAndValidateSynthesisMapOutput also handles node-grouped JSON cleanly.
  const unified = parseAndValidateSynthesisMapOutput(rawOutput, allowed);
  assert.equal(unified.valid, true);
  assert.equal(unified.groups?.length, 2);

  // Reduce prompt & provenance verification backfill chapter label for dropped Map sources.
  const reducePrompt = buildSynthesisReducePrompt({
    question: 'Compare assumptions',
    mapRecords: validated.groups,
    groupingMode: 'node',
    responseLanguage: 'English',
  });
  assert.match(reducePrompt, /owning chapter/i);

  const checked = verifyAndBackfillSynthesisReduce('Chapter 1 assumes quasi-steady inflow [S1]. Bad [S88].', validated.groups);
  assert.deepEqual(checked.fabricatedSourceIds, ['S88']);
  assert.deepEqual(checked.droppedSources, [['ch2', 'S3']]);
  assert.match(checked.augmentedText, /Chapter 2 \(pp\. 21-50\) \[S3\]/);
  assert.match(checked.augmentedText, /Provenance audit warning/);
});

test('E2E: single long-document chapter Map-Reduce runs in current scope and emits per-chapter synthesis_chapter_progress events', async (t) => {
  let reqCount = 0;
  const server = http.createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404);
      response.end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      messages: Array<{ role: string; content: string }>;
    };
    reqCount += 1;
    const userMsg = JSON.parse(body.messages[1].content);

    let content: string;
    if (Array.isArray(userMsg)) {
      // Map stage batch of chapter groups.
      content = JSON.stringify({
        groups: userMsg.map((g: any) => ({
          groupId: g.groupId,
          nodeId: g.nodeId,
          chapterTitle: g.chapterTitle,
          pageStart: g.pageStart,
          pageEnd: g.pageEnd,
          paperId: g.paperId,
          paperTitle: g.paperTitle,
          claims: [
            {
              dimension: 'results',
              statement: `Finding from ${g.chapterTitle}`,
              sourceIds: [g.sources[0].sourceId, 'S999'], // include fabricated ID to test stripping
            },
          ],
        })),
      });
    } else {
      // Reduce stage: intentionally omit [S3] to exercise backfill.
      content = 'Chapter 1 establishes baseline [S1] and Chapter 2 refines the wake model [S2].';
    }

    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing server address');
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const commands = createAiCommands({ ragStore: {}, store: {} });
  const events: Array<Record<string, any>> = [];
  const sender = {
    id: 505,
    isDestroyed: () => false,
    send: (_channel: string, _event: string, payload: Record<string, any>) => events.push(payload),
  };

  const result = await commands.ask_document_openai_compatible_stream(
    {
      requestId: 'single-doc-mr-1',
      options: {
        baseUrl: `http://127.0.0.1:${address.port}`,
        apiKey: 'test-key',
        model: 'mock-model',
        apiMode: 'chat',
        qaScopeMode: 'current',
        isLongDocument: true,
        pageCount: 240,
        title: 'Aeroacoustics PhD Thesis',
        synthesisMapReduce: true,
        question: 'Compare experimental setups across Chapters 1-3',
        responseLanguage: 'English',
        synthesisSources: [
          { id: 'cite:1', label: '1', paperId: 'thesis-1', paperTitle: 'Aeroacoustics PhD Thesis', nodeId: 'ch1', chapterTitle: 'Ch 1 Setup', pageIndex: 10, text: 'Ch 1 wind tunnel setup.' },
          { id: 'cite:2', label: '2', paperId: 'thesis-1', paperTitle: 'Aeroacoustics PhD Thesis', nodeId: 'ch2', chapterTitle: 'Ch 2 Wake', pageIndex: 80, text: 'Ch 2 PIV wake measurements.' },
          { id: 'cite:3', label: '3', paperId: 'thesis-1', paperTitle: 'Aeroacoustics PhD Thesis', nodeId: 'ch3', chapterTitle: 'Ch 3 Acoustics', pageIndex: 160, text: 'Ch 3 FWH microphone array.' },
        ],
        documentText: 'context',
        timeoutMs: 3000,
      },
    },
    { sender },
  );

  assert.ok(reqCount >= 2);
  assert.equal(result.retrievalTrace.groupingMode, 'node');
  assert.equal(result.retrievalTrace.chapterCount, 3);
  assert.equal(result.provenanceSummary.totalMapSources, 3);
  assert.deepEqual(result.provenanceSummary.droppedSources, [['ch3', 'S3']]);
  assert.match(result.answer, /Ch 3 Acoustics \(p\. 161\) \[S3\]/);

  const chapterEvents = events.filter((e) => e.type === 'synthesis_chapter_progress');
  assert.equal(chapterEvents.length, 6); // 3 chapters * (running + done)
  assert.deepEqual(
    chapterEvents.filter((e) => e.status === 'running').map((e) => [e.chapterIndex, e.totalChapters, e.nodeId]),
    [
      [1, 3, 'ch1'],
      [2, 3, 'ch2'],
      [3, 3, 'ch3'],
    ],
  );
  assert.deepEqual(
    chapterEvents.filter((e) => e.status === 'done').map((e) => [e.nodeId, e.claimCount]),
    [
      ['ch1', 1],
      ['ch2', 1],
      ['ch3', 1],
    ],
  );
});

// ---------------------------------------------------------------------------
// 6. IPC Manifest validation & aiCommands handlers for all 7 new IPC commands
// ---------------------------------------------------------------------------

test('IPC manifest validates all 7 new Release 4 overview & outline commands and rejects invalid payloads', async (t) => {
  const newCommands = [
    'rag_estimate_document_overview',
    'rag_generate_document_overview',
    'rag_pause_document_overview',
    'rag_get_document_overview',
    'rag_export_overview_to_note',
    'rag_get_document_outline_tree',
    'rag_set_long_doc_override',
  ];

  for (const cmd of newCommands) {
    assert.ok(COMMAND_SCHEMAS[cmd], `Missing schema for ${cmd}`);
    assert.equal(RENDERER_ALLOWED_COMMANDS.has(cmd), true, `${cmd} missing from RENDERER_ALLOWED_COMMANDS`);
    assert.equal(COMMAND_SCHEMAS[cmd].ragLock, undefined, `${cmd} must not mutate RAG_INDEX_WRITE_COMMANDS ratchet`);
  }

  // Valid args pass validation (including expanded 1-32 concurrency in both top-level and nested request).
  assert.equal(validateIpcArgs('rag_estimate_document_overview', { documentKey: 'doc-1', docType: 'thesis' }), true);
  assert.equal(validateIpcArgs('rag_estimate_document_overview', { request: { documentKey: 'doc-1' } }), true);
  assert.equal(validateIpcArgs('rag_generate_document_overview', { requestId: 'r1', documentKey: 'doc-1', concurrency: 3 }), true);
  assert.equal(validateIpcArgs('rag_generate_document_overview', { requestId: 'r1', documentKey: 'doc-1', concurrency: 9 }), true);
  assert.equal(validateIpcArgs('rag_generate_document_overview', { requestId: 'r1', documentKey: 'doc-1', concurrency: 16 }), true);
  assert.equal(validateIpcArgs('rag_generate_document_overview', { requestId: 'r1', documentKey: 'doc-1', concurrency: 32 }), true);
  assert.equal(validateIpcArgs('rag_generate_document_overview', { request: { documentKey: 'doc-1', concurrency: 9 } }), true);
  assert.equal(validateIpcArgs('rag_generate_document_overview', { request: { documentKey: 'doc-1', concurrency: 16 } }), true);
  assert.equal(validateIpcArgs('rag_generate_document_overview', { request: { documentKey: 'doc-1', concurrency: 32 } }), true);
  assert.equal(validateIpcArgs('rag_pause_document_overview', { requestId: 'r1' }), true);
  assert.equal(validateIpcArgs('rag_pause_document_overview', { documentKey: 'doc-1' }), true);
  assert.equal(validateIpcArgs('rag_get_document_overview', { documentKey: 'doc-1' }), true);
  assert.equal(validateIpcArgs('rag_export_overview_to_note', { documentKey: 'doc-1', paperId: 'doc-1', locale: 'en-US' }), true);
  assert.equal(validateIpcArgs('rag_get_document_outline_tree', { documentKey: 'doc-1', maxDepth: 2, limit: 40 }), true);
  assert.equal(validateIpcArgs('rag_set_long_doc_override', { documentKey: 'doc-1', override: true }), true);

  // Invalid args rejected with IPC_INVALID_ARGS (including concurrency > 32 in both top-level and nested request).
  assert.throws(() => validateIpcArgs('rag_pause_document_overview', { requestId: 123 as any }), /IPC_INVALID_ARGS/);
  assert.throws(() => validateIpcArgs('rag_generate_document_overview', { documentKey: 'doc-1', concurrency: 33 }), /IPC_INVALID_ARGS/);
  assert.throws(() => validateIpcArgs('rag_generate_document_overview', { request: { documentKey: 'doc-1', concurrency: 33 } }), /IPC_INVALID_ARGS/);
  assert.throws(() => validateIpcArgs('rag_generate_document_overview', { documentKey: 'doc-1', concurrency: 0 }), /IPC_INVALID_ARGS/);
  assert.throws(() => validateIpcArgs('rag_generate_document_overview', { request: { documentKey: 'doc-1', concurrency: 0 } }), /IPC_INVALID_ARGS/);
  assert.throws(() => validateIpcArgs('rag_estimate_document_overview', { documentKey: 'doc-1', docType: 'invalid-type' }), /IPC_INVALID_ARGS/);
  assert.throws(() => validateIpcArgs('rag_get_document_outline_tree', { documentKey: 'doc-1', limit: 9999 }), /IPC_INVALID_ARGS/);

  // Exercise all 7 handlers via createAiCommands.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pq-r4-ipc-'));
  const noteStore = createNoteStore({ notesDatabasePath: path.join(tmpDir, 'notes.sqlite') });
  t.after(() => {
    noteStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  });

  const ragStore = createMockRagStore({ docType: 'report', pageCount: 95 });
  const disabledIds: string[] = [];
  const sentEvents: Array<{ channel: string; payload: Record<string, any> }> = [];
  const sender = {
    id: 901,
    isDestroyed: () => false,
    send: (_ipc: string, channel: string, payload: Record<string, any>) => sentEvents.push({ channel, payload }),
  };

  const commands = createAiCommands({
    ragStore,
    noteStore,
    store: { listRagDisabledPaperIds: () => disabledIds },
    overviewChatRequestImpl: async (_cfg: any, messages: Array<{ role: string; content: string }>) => {
      const user = JSON.parse(messages[1].content);
      if (user.chapterSummaries) {
        return {
          choices: [{
            message: {
              content: JSON.stringify({
                title: 'Annual Tech Report',
                executiveSummary: 'Report guide.',
                coreThemes: ['Efficiency'],
                readingGuide: 'Ch 1 -> Ch 2',
                keyTakeaways: ['Metric up 12%'],
                limitationsOrCaveats: 'Single benchmark.',
                chapters: user.chapterSummaries,
              }),
            },
          }],
        };
      }
      return {
        choices: [{
          message: {
            content: JSON.stringify({
              summary: `Report section ${user.node.nodeId}`,
              keyPoints: ['Metric 12%'],
              keyEquationsOrTables: [],
              pageRange: user.node.pageRange,
            }),
          },
        }],
      };
    },
  });

  const treeRes = await commands.rag_get_document_outline_tree({ documentKey: 'native-library:thesis-1' });
  assert.equal(validateIpcResult('rag_get_document_outline_tree', treeRes), true);
  assert.equal(treeRes.nodes.length, 6);

  const overrideRes = await commands.rag_set_long_doc_override({ documentKey: 'native-library:thesis-1', override: true });
  assert.equal(overrideRes.ok, true);
  assert.equal(overrideRes.override, true);

  const estRes = await commands.rag_estimate_document_overview({ documentKey: 'native-library:thesis-1', docType: 'report' });
  assert.equal(validateIpcResult('rag_estimate_document_overview', estRes), true);

  const genRes = await commands.rag_generate_document_overview(
    { requestId: 'ipc-gen-1', documentKey: 'native-library:thesis-1', docType: 'report', llmConfig: { model: 'm1' } },
    { sender },
  );
  assert.equal(validateIpcResult('rag_generate_document_overview', genRes), true);
  assert.ok(sentEvents.some((e) => e.channel === OVERVIEW_PROGRESS_EVENT && e.payload.requestId === 'ipc-gen-1'));

  const getRes = await commands.rag_get_document_overview({ documentKey: 'native-library:thesis-1' });
  assert.equal(validateIpcResult('rag_get_document_overview', getRes), true);
  assert.equal(getRes.status, 'ready');

  const exportRes = await commands.rag_export_overview_to_note({
    documentKey: 'native-library:thesis-1',
    paperId: 'thesis-1',
    paperTitle: 'Annual Tech Report',
  });
  assert.equal(validateIpcResult('rag_export_overview_to_note', exportRes), true);
  assert.equal(exportRes.anchorCount, 2);

  const pauseRes = await commands.rag_pause_document_overview({ requestId: 'not-running' });
  assert.equal(validateIpcResult('rag_pause_document_overview', pauseRes), true);
  assert.equal(pauseRes.paused, false);

  // ADR-0003 exclusion enforced by store.listRagDisabledPaperIds().
  disabledIds.push('thesis-1');
  const excludedTree = await commands.rag_get_document_outline_tree({ documentKey: 'native-library:thesis-1' });
  assert.equal(excludedTree.excluded, true);
  assert.deepEqual(excludedTree.nodes, []);

  await assert.rejects(
    commands.rag_set_long_doc_override({ documentKey: 'native-library:thesis-1', override: false }),
    /RAG_DOCUMENT_EXCLUDED/,
  );
});
