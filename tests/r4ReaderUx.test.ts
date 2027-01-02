import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

import { buildAdaptiveRetrievalOptions } from '../src/features/reader/adaptiveQaPayload.ts';
import {
  parseQaDirectives,
  resolveMaxPageDirectiveSpan,
  resolveQaDirectives,
} from '../src/features/reader/readerQaCommands.ts';
import {
  applyLockedSectionToQaPayload,
  buildLockedSectionPrefix,
  dedupeRagChunksAgainstLockedSection,
  formatOutlineNodePageRange,
  LOCKED_SECTION_MAX_TOKENS,
  matchOutlineNodeByChapterQuery,
  prependLockedSectionPrefix,
  resolveOutlineNodeDisplayPageRange,
  resolveOutlineNodeZeroBasedPageRange,
  resolveSelectedChapterScopeFilter,
  shouldEnableQaSynthesisMapReduce,
  upsertSynthesisChapterProgress,
} from '../src/features/reader/longDocQaHelpers.ts';
import {
  estimateRagDocumentOverview,
  exportRagOverviewToNote,
  generateRagDocumentOverview,
  getRagDocumentOutlineTree,
  getRagDocumentOverview,
  listenQaSynthesisChapterProgress,
  listenRagOverviewProgress,
  pauseRagDocumentOverview,
  QA_STREAM_PROGRESS_EVENT,
  RAG_OVERVIEW_PROGRESS_EVENT,
  setRagLongDocOverride,
} from '../src/services/desktop.ts';
import type { LiteraturePaper } from '../src/types/library';
import type {
  DocumentChatCitation,
  DocumentChatQaContext,
  PositionedMineruBlock,
  RagDocumentOverviewPayload,
  RagOutlineTreeNode,
  RagOverviewEstimate,
  RagOverviewProgressEvent,
  RagRetrievalResult,
} from '../src/types/reader';

test.after(stopEsbuild);

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);
const { pickAdaptiveRequestOptions } = require('../electron/backend/qaAgenticLoop.cjs');
const ipcManifest = require('../electron/ipcCommandManifest.cjs');

function makeOutlineNode(overrides: Partial<RagOutlineTreeNode> = {}): RagOutlineTreeNode {
  return {
    nodeId: overrides.nodeId ?? 'ch-1',
    parentNodeId: overrides.parentNodeId ?? null,
    depth: overrides.depth ?? 1,
    ordinal: overrides.ordinal ?? 0,
    title: overrides.title ?? 'Chapter 1 Introduction',
    sectionPath: overrides.sectionPath ?? ['Chapter 1 Introduction'],
    role: overrides.role ?? 'body',
    pageStart: overrides.pageStart ?? 0,
    pageEnd: overrides.pageEnd ?? 11,
    pageNumber: overrides.pageNumber ?? 1,
    chunkCount: overrides.chunkCount ?? 18,
    tokenEstimate: overrides.tokenEstimate ?? 4500,
    hasSummary: overrides.hasSummary ?? false,
    summaryStatus: overrides.summaryStatus ?? 'none',
    summaryPreview: overrides.summaryPreview ?? null,
    summaryText: overrides.summaryText ?? null,
    summaryModelKey: overrides.summaryModelKey ?? null,
  };
}

function makeBlock(pageIndex: number, blockIndex: number, text: string): PositionedMineruBlock {
  return {
    blockId: `p${pageIndex + 1}-b${blockIndex}`,
    pageIndex,
    blockIndex,
    type: 'paragraph',
    content: text,
    bbox: [0, 0, 100, 100],
  };
}

// ===========================================================================
// 1. adaptiveQaPayload.ts dynamic long-doc scaling & Wave 4-A contract match
// ===========================================================================

test('adaptiveQaPayload scales rounds/toolCalls/evidenceTokens for long docs (>=64k window) with 32K hard cap and preserves short-paper bounds', () => {
  const papers = [{ id: 'p-long', title: 'Rotor Aerodynamics Thesis' }] as unknown as LiteraturePaper[];

  // Long doc with 128k contextWindow and large tokenBudget -> capped at 32K evidence, rounds >= 5, toolCalls = rounds * 3
  const longDocDefault = buildAdaptiveRetrievalOptions({
    maxRounds: 4,
    scopeMode: 'current',
    currentDocumentKey: 'p-long',
    selectedPaperIds: [],
    notePaperCandidates: papers,
    embedding: { model: 'embed' },
    seedCitations: [],
    isLongDocument: true,
    pageCount: 140,
    docType: 'thesis',
    structureConfidence: 0.91,
    outlinePreferred: true,
    contextWindow: 128_000,
    tokenBudget: 90_000,
    selectedNodeIds: ['ch-3', 'ch-3', 'ch-4'],
    selectedSectionPathPrefix: 'Chapter 3 Boundary Layer',
    lockedSectionPrefix: '[Locked Chapter Context: Chapter 3]',
    rewrittenQuery: 'Explain turbulent boundary layer transition in Chapter 3',
    includeLongDocTools: true,
  });

  assert.equal(longDocDefault.maxRounds, 5);
  assert.equal(longDocDefault.maxToolCalls, 15);
  assert.equal(longDocDefault.maxEvidenceTokens, 32_000, 'must enforce strict 32K hard cap against Context Rot');
  assert.equal(longDocDefault.isLongDocument, true);
  assert.equal(longDocDefault.pageCount, 140);
  assert.equal(longDocDefault.docType, 'thesis');
  assert.equal(longDocDefault.structureConfidence, 0.91);
  assert.equal(longDocDefault.outlinePreferred, true);
  assert.equal(longDocDefault.contextWindow, 128_000);
  assert.deepEqual(longDocDefault.selectedNodeIds, ['ch-3', 'ch-4']);
  assert.equal(longDocDefault.selectedSectionPathPrefix, 'Chapter 3 Boundary Layer');
  assert.equal(longDocDefault.lockedSectionPrefix, '[Locked Chapter Context: Chapter 3]');
  assert.equal(longDocDefault.rewrittenQuery, 'Explain turbulent boundary layer transition in Chapter 3');
  assert.equal(longDocDefault.includeLongDocTools, true);

  // Every forwarded field must pass qaAgenticLoop.cjs pickAdaptiveRequestOptions whitelist verbatim!
  const picked = pickAdaptiveRequestOptions(longDocDefault);
  assert.deepEqual(picked, longDocDefault);

  // Long doc with maxRounds=6 -> 6 rounds, 18 tool calls, still <= 32K evidence
  const longDocMax = buildAdaptiveRetrievalOptions({
    maxRounds: 6,
    scopeMode: 'current',
    currentDocumentKey: 'p-long',
    selectedPaperIds: [],
    notePaperCandidates: papers,
    embedding: {},
    seedCitations: [],
    isLongDocument: true,
    contextWindow: 64_000,
  });
  assert.equal(longDocMax.maxRounds, 6);
  assert.equal(longDocMax.maxToolCalls, 18);
  assert.equal(longDocMax.maxEvidenceTokens, 32_000);

  // Long doc with tiny <64k contextWindow stays in short-paper bounds
  const longDocSmallWindow = buildAdaptiveRetrievalOptions({
    maxRounds: 4,
    scopeMode: 'current',
    currentDocumentKey: 'p-long',
    selectedPaperIds: [],
    notePaperCandidates: papers,
    embedding: {},
    seedCitations: [],
    isLongDocument: true,
    contextWindow: 32_000,
    tokenBudget: 20_000,
  });
  assert.equal(longDocSmallWindow.maxRounds, 4);
  assert.equal(longDocSmallWindow.maxToolCalls, 10);
  assert.equal(longDocSmallWindow.maxEvidenceTokens, 12_000);

  // Short paper preserves existing bounds (10 tool calls at 4 rounds, <= 16K evidence)
  const shortPaper = buildAdaptiveRetrievalOptions({
    maxRounds: 4,
    scopeMode: 'current',
    currentDocumentKey: 'p-short',
    selectedPaperIds: [],
    notePaperCandidates: papers,
    embedding: {},
    seedCitations: [],
    isLongDocument: false,
    pageCount: 12,
    tokenBudget: 80_000,
  });
  assert.equal(shortPaper.maxRounds, 4);
  assert.equal(shortPaper.maxToolCalls, 10);
  assert.equal(shortPaper.maxEvidenceTokens, 16_000);
});

// ===========================================================================
// 2. readerQaCommands.ts: @chapter directive & elastic @page range
// ===========================================================================

test('readerQaCommands resolves @chapter/@section/@章 directives and relaxes @page elastically by contextWindow/tokenBudget', () => {
  // Elastic @page caps
  assert.equal(resolveMaxPageDirectiveSpan(), 5);
  assert.equal(resolveMaxPageDirectiveSpan({ contextWindow: 32_000 }), 5);
  assert.equal(resolveMaxPageDirectiveSpan({ contextWindow: 64_000 }), 12);
  assert.equal(resolveMaxPageDirectiveSpan({ contextWindow: 128_000 }), 20);
  assert.equal(resolveMaxPageDirectiveSpan({ contextWindow: 128_000, tokenBudget: 6_000 }), 4);

  assert.equal(parseQaDirectives('@page 1-30').directives[0]?.pageNumbers?.length, 5);
  assert.equal(parseQaDirectives('@page 1-30', { contextWindow: 64_000 }).directives[0]?.pageNumbers?.length, 12);
  assert.equal(parseQaDirectives('@page 1-30', { contextWindow: 128_000 }).directives[0]?.pageNumbers?.length, 20);

  const outlineNodes: RagOutlineTreeNode[] = [
    makeOutlineNode({
      nodeId: 'n-1',
      ordinal: 0,
      title: '第1章 绪论',
      sectionPath: ['第1章 绪论'],
      pageStart: 0,
      pageEnd: 9,
      pageNumber: 1,
    }),
    makeOutlineNode({
      nodeId: 'n-2',
      ordinal: 1,
      title: '第2章 旋翼空气动力学基础',
      sectionPath: ['第2章 旋翼空气动力学基础'],
      pageStart: 10,
      pageEnd: 24,
      pageNumber: 11,
    }),
    makeOutlineNode({
      nodeId: 'n-3',
      ordinal: 2,
      title: '第3章 边界层转捩机理',
      sectionPath: ['第3章 边界层转捩机理'],
      pageStart: 25,
      pageEnd: 41,
      pageNumber: 26,
      hasSummary: true,
      summaryPreview: '本章推导了三维边界层转捩判据并对比风洞实验结果。',
      summaryText: '本章推导了三维边界层转捩判据并对比风洞实验结果。',
    }),
    makeOutlineNode({
      nodeId: 'n-3-2',
      parentNodeId: 'n-3',
      depth: 2,
      ordinal: 3,
      title: '3.2 Related Work on Transition',
      sectionPath: ['第3章 边界层转捩机理', '3.2 Related Work on Transition'],
      pageStart: 30,
      pageEnd: 35,
      pageNumber: 31,
    }),
  ];

  // Number, Chinese keyword, quoted section, and @章 matching
  assert.equal(matchOutlineNodeByChapterQuery(outlineNodes, '3')?.nodeId, 'n-3');
  assert.equal(matchOutlineNodeByChapterQuery(outlineNodes, '边界层')?.nodeId, 'n-3');
  assert.equal(matchOutlineNodeByChapterQuery(outlineNodes, '3.2')?.nodeId, 'n-3-2');
  assert.equal(matchOutlineNodeByChapterQuery(outlineNodes, 'Related Work')?.nodeId, 'n-3-2');

  const blocks = [
    makeBlock(25, 0, 'Page 26 discusses boundary layer transition Reynolds number Re_theta = 450.'),
    makeBlock(10, 0, 'Page 11 covers blade element momentum theory.'),
  ];

  const resolved = resolveQaDirectives({
    input: '请总结 @chapter 边界层 与 @章 2 并结合 @section "Related Work"',
    blocks,
    outlineNodes,
    paperWorkspaceId: 'native-library:p-long',
    paperItemKey: 'p-long',
  });

  assert.equal(resolved.resolvedChapters?.length, 3);
  assert.equal(resolved.resolvedChapters?.[0].nodeId, 'n-3');
  assert.equal(resolved.resolvedChapters?.[0].pageStart, 25);
  assert.equal(resolved.resolvedChapters?.[0].pageEnd, 41);
  assert.equal(resolved.resolvedChapters?.[0].displayPageStart, 26);
  assert.equal(resolved.resolvedChapters?.[0].displayPageEnd, 42);
  assert.equal(resolved.resolvedChapters?.[1].nodeId, 'n-2');
  assert.equal(resolved.resolvedChapters?.[2].nodeId, 'n-3-2');
  assert.match(resolved.injectedContext, /边界层转捩判据/);
  assert.match(resolved.injectedContext, /Re_theta = 450/);
  assert.ok(resolved.summaryLabels.some((label) => label.includes('@chapter 第3章 边界层转捩机理')));
});

// ===========================================================================
// 3. longDocQaHelpers.ts: locked-chapter <=20K prefix & cross-chapter dedup
// ===========================================================================

test('longDocQaHelpers builds deterministic <=20K locked-chapter prefix, rejects >20K, and deduplicates cross-chapter RAG chunks', () => {
  const chapterNode = makeOutlineNode({
    nodeId: 'ch-3',
    title: 'Chapter 3 Rotor Acoustics',
    sectionPath: ['Part I', 'Chapter 3 Rotor Acoustics'],
    pageStart: 20,
    pageEnd: 34,
    pageNumber: 21,
    tokenEstimate: 2400,
  });

  assert.deepEqual(resolveOutlineNodeDisplayPageRange(chapterNode), { startPage: 21, endPage: 35 });
  assert.deepEqual(resolveOutlineNodeZeroBasedPageRange(chapterNode), { pageStart: 20, pageEnd: 34 });
  assert.equal(formatOutlineNodePageRange(chapterNode), 'p. 21–35');

  // Verify Defect #4 alignment across BOTH 0-based rag_nodes and 1-based getDocumentOverview chapters:
  assert.deepEqual(
    resolveOutlineNodeDisplayPageRange({ pageStart: 0, pageEnd: 9, pageNumber: 1 }),
    { startPage: 1, endPage: 10 },
  );
  assert.deepEqual(
    resolveOutlineNodeDisplayPageRange({ pageStart: 10, pageEnd: 19, pageNumber: 11 }),
    { startPage: 11, endPage: 20 },
  );
  assert.deepEqual(
    resolveOutlineNodeDisplayPageRange({ pageStart: 1, pageEnd: 10, pageNumber: 1, pageRange: 'pp. 1-10' }),
    { startPage: 1, endPage: 10 },
  );
  assert.deepEqual(
    resolveOutlineNodeDisplayPageRange({ pageStart: 11, pageEnd: 20, pageNumber: 11, pageRange: 'pp. 11-20' }),
    { startPage: 11, endPage: 20 },
  );
  assert.deepEqual(
    resolveOutlineNodeDisplayPageRange({ pageStart: null, pageEnd: null, pageRange: 'pp. 11-20' }),
    { startPage: 11, endPage: 20 },
  );

  const chunksA = [
    { chunkId: 'c-2', chunkIndex: 2, pageIndex: 21, nodeId: 'ch-3', text: 'Second paragraph on FWH integral.' },
    { chunkId: 'c-1', chunkIndex: 1, pageIndex: 20, nodeId: 'ch-3', text: 'First paragraph introducing dipole loading noise.' },
  ];
  const chunksB = [chunksA[1], chunksA[0]];

  const prefixA = buildLockedSectionPrefix({ node: chapterNode, chunks: chunksA });
  const prefixB = buildLockedSectionPrefix({ node: chapterNode, chunks: chunksB });

  assert.ok(prefixA && prefixB);
  assert.equal(prefixA.cachingActive, true);
  assert.equal(prefixA.prefixText, prefixB.prefixText, 'locked section prefix must be deterministic for Prompt Caching hits');
  assert.match(prefixA.prefixText, /^\[Locked Chapter Context: Chapter 3 Rotor Acoustics \(p\. 21–35\)\]/);
  assert.ok(prefixA.estimatedTokens > 0 && prefixA.estimatedTokens <= LOCKED_SECTION_MAX_TOKENS);
  assert.deepEqual([...prefixA.excludedChunkIds].sort(), ['c-1', 'c-2']);
  assert.deepEqual(prefixA.excludedPageRange, { pageStart: 20, pageEnd: 34 });

  // Oversized chapter (>20,000 tokens) returns null cleanly
  const hugeChunk = {
    chunkId: 'c-huge',
    chunkIndex: 0,
    pageIndex: 20,
    nodeId: 'ch-3',
    text: '边界层湍流噪声推导公式与实验数据测量结果'.repeat(1500),
  };
  const oversized = buildLockedSectionPrefix({ node: chapterNode, chunks: [hugeChunk] });
  assert.equal(oversized, null, 'chapters exceeding 20,000 estimated tokens must NOT be locked into prefix');

  // Cross-chapter RAG deduplication strips overlapping chunks by chunkId, mergedChunkIds, and nodeId/sectionId
  const retrieved: RagRetrievalResult[] = [
    {
      chunkId: 'c-1',
      sourceType: 'mineru-markdown',
      pageIndex: 20,
      text: 'Locked duplicate by chunkId',
      score: 0.1,
    },
    {
      chunkId: 'c-merged',
      sourceType: 'mineru-markdown',
      pageIndex: 21,
      text: 'Locked duplicate by mergedChunkIds',
      mergedChunkIds: ['c-1', 'c-2'],
      score: 0.15,
    },
    {
      chunkId: 'c-same-node',
      sourceType: 'mineru-markdown',
      pageIndex: 22,
      sectionId: 'ch-3',
      text: 'Locked duplicate by sectionId/nodeId',
      score: 0.2,
    },
    {
      chunkId: 'c-ch-7',
      sourceType: 'mineru-markdown',
      pageIndex: 88,
      sectionId: 'ch-7',
      text: 'Cross-chapter wind tunnel validation in Chapter 7.',
      score: 0.25,
    },
  ];
  const deduped = dedupeRagChunksAgainstLockedSection(retrieved, prefixA);
  assert.equal(deduped.removedCount, 3);
  assert.deepEqual(deduped.kept.map((item) => item.chunkId), ['c-ch-7']);

  // applyLockedSectionToQaPayload separates lockedSectionTitle/lockedSectionContent from documentText
  // (so backend injects lockedSectionContent ONCE in a fixed pre-history slot) and strips duplicate citations.
  const citations: DocumentChatCitation[] = [
    { id: 's1', label: '1', sourceType: 'mineru-markdown', pageIndex: 20, chunkId: 'c-1' },
    { id: 's2', label: '2', sourceType: 'mineru-markdown', pageIndex: 88, chunkId: 'c-ch-7' },
  ];
  const qaContext: DocumentChatQaContext = { origin: 'local-rag', retrievalState: 'retrieved' };
  const applied = applyLockedSectionToQaPayload({
    documentText: '[S2] Cross-chapter wind tunnel validation in Chapter 7.',
    citations,
    retrievals: retrieved,
    qaContext,
    lockedSection: prefixA,
    chapterScopeLabels: ['Chapter 3 Rotor Acoustics (p. 21–35)'],
  });
  assert.equal(applied.documentText, '[S2] Cross-chapter wind tunnel validation in Chapter 7.');
  assert.equal(applied.documentText.includes('[Locked Chapter Context:'), false);
  assert.equal(applied.lockedSectionTitle, 'Chapter 3 Rotor Acoustics');
  assert.ok(applied.lockedSectionContent?.startsWith('[Locked Chapter Context:'));
  assert.equal(
    prependLockedSectionPrefix('Body', prefixA).startsWith(prefixA.prefixText),
    true,
  );
  assert.deepEqual(applied.citations.map((c) => c.chunkId), ['c-ch-7']);
  assert.equal(applied.qaContext.lockedSectionPrefixCached, true);
  assert.equal(applied.qaContext.lockedSectionTitle, 'Chapter 3 Rotor Acoustics');

  // Verify backend buildQaMessages places lockedSectionContent ONCE in a fixed pre-history slot,
  // never inside system prompt and never duplicated in historyMessages[lastUserIndex].
  const { buildQaMessages } = require('../electron/backend/prompts/qaPrompt.cjs');
  const qaMsgs = buildQaMessages({
    isLongDocument: true,
    pageCount: 120,
    lockedSectionTitle: applied.lockedSectionTitle,
    lockedSectionContent: applied.lockedSectionContent,
    documentText: applied.documentText,
    messages: [
      { role: 'user', content: 'Turn 1 question' },
      { role: 'assistant', content: 'Turn 1 answer' },
      { role: 'user', content: 'Turn 2 follow-up' },
    ],
  });
  assert.equal(qaMsgs[0].role, 'system');
  assert.equal(qaMsgs[0].content.includes(prefixA.prefixText), false);
  assert.equal(qaMsgs[0].content.includes('section="Chapter 3 Rotor Acoustics"'), true);
  assert.equal(qaMsgs[1].role, 'user');
  assert.equal(qaMsgs[1].content, prefixA.prefixText);
  const occurrences = qaMsgs.filter((m: { content: string }) => m.content.includes('[Locked Chapter Context:')).length;
  assert.equal(occurrences, 1, 'lockedSectionContent must appear in exactly one message slot');
  assert.equal(qaMsgs[qaMsgs.length - 1].content.includes('[Locked Chapter Context:'), false);

  // Chapter scope filter + single long-doc Map-Reduce helper + chapter progress reducer
  const scopeResolved = resolveSelectedChapterScopeFilter([
    { nodeId: 'ch-3', title: 'Chapter 3', pageStart: 20, pageEnd: 34, pageNumber: 21, sectionPath: ['Chapter 3'] },
  ]);
  assert.equal(scopeResolved.rangeFilter?.nodeId, 'ch-3');
  assert.deepEqual(scopeResolved.selectedNodeIds, ['ch-3']);
  assert.equal(scopeResolved.rangeFilter?.pageStart, 20);
  assert.equal(scopeResolved.rangeFilter?.pageEnd, 34);

  assert.equal(
    shouldEnableQaSynthesisMapReduce({
      skillId: 'mece-synthesis',
      scopeMode: 'current',
      documentTextLength: 18_000,
      isLongDocument: true,
      pageCount: 120,
    }),
    true,
  );
  assert.equal(
    shouldEnableQaSynthesisMapReduce({
      skillId: 'mece-synthesis',
      scopeMode: 'current',
      documentTextLength: 18_000,
      isLongDocument: false,
      pageCount: 12,
    }),
    false,
  );

  const prog1 = upsertSynthesisChapterProgress([], {
    chapterIndex: 2,
    totalChapters: 3,
    nodeId: 'ch-2',
    chapterTitle: 'Chapter 2',
    status: 'running',
    claimCount: 0,
  });
  const prog2 = upsertSynthesisChapterProgress(prog1, {
    chapterIndex: 1,
    totalChapters: 3,
    nodeId: 'ch-1',
    chapterTitle: 'Chapter 1',
    status: 'done',
    claimCount: 4,
  });
  const prog3 = upsertSynthesisChapterProgress(prog2, {
    chapterIndex: 2,
    totalChapters: 3,
    nodeId: 'ch-2',
    chapterTitle: 'Chapter 2',
    status: 'done',
    claimCount: 6,
  });
  assert.deepEqual(
    prog3.map((p) => [p.chapterIndex, p.status, p.claimCount]),
    [
      [1, 'done', 4],
      [2, 'done', 6],
    ],
  );
});

// ===========================================================================
// 4. desktop.ts: all 7 Release 4 IPC wrappers + event listeners
// ===========================================================================

test('desktop.ts wraps all 7 Release 4 IPC commands with manifest-compatible payloads and event subscriptions', async () => {
  const manifestCommands = ipcManifest.COMMAND_SCHEMAS ?? ipcManifest;
  for (const cmd of [
    'rag_get_document_outline_tree',
    'rag_set_long_doc_override',
    'rag_estimate_document_overview',
    'rag_generate_document_overview',
    'rag_pause_document_overview',
    'rag_get_document_overview',
    'rag_export_overview_to_note',
  ]) {
    assert.ok(manifestCommands[cmd], `IPC manifest must register ${cmd}`);
  }

  const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
  const listeners = new Map<string, Set<(event: { event: string; payload: unknown }) => void>>();
  const prevWindow = (globalThis as Record<string, unknown>).window;

  (globalThis as Record<string, unknown>).window = {
    paperquay: {
      invoke: async (command: string, args: Record<string, unknown>) => {
        calls.push({ command, args });
        if (command === 'rag_get_document_outline_tree') {
          return { document: null, nodes: [], totalCount: 0, hasMore: false, nextOffset: null, structureSource: 'pdf_outline', structureConfidence: 0.9, isLongDocument: true, outlinePreferred: true, pageCount: 120, docType: 'thesis' };
        }
        if (command === 'rag_set_long_doc_override') {
          return { ok: true, documentKey: args.documentKey, override: args.override };
        }
        if (command === 'rag_estimate_document_overview') {
          return { ok: true, documentKey: args.documentKey, sourceType: 'mineru-markdown', docType: 'thesis', pageCount: 120, totalNodes: 10, chapterCount: 4, leafCount: 6, completedNodeCount: 0, pendingNodeCount: 10, estimatedInputTokens: 12000, estimatedOutputTokens: 4000, estimatedTotalTokens: 16000, estimatedCalls: 11, modelKey: 'm', alreadyReady: false };
        }
        if (command === 'rag_generate_document_overview') {
          return { ok: true, paused: false, status: 'ready', overviewStatus: 'ready', requestId: args.requestId ?? 'req-1', documentKey: args.documentKey, sourceType: 'mineru-markdown', docType: 'thesis', pageCount: 120, overview: null, chapters: [], nodes: [], totalNodes: 10, completedNodeCount: 10 };
        }
        if (command === 'rag_pause_document_overview') {
          return { paused: true, requestId: args.requestId };
        }
        if (command === 'rag_get_document_overview') {
          return { ok: true, excluded: false, documentKey: args.documentKey, sourceType: 'mineru-markdown', docType: 'thesis', pageCount: 120, status: 'idle', overviewStatus: 'idle', overview: null, chapters: [], nodes: [], totalNodes: 0, completedNodeCount: 0 };
        }
        if (command === 'rag_export_overview_to_note') {
          return { ok: true, noteId: 'note-1', title: 'Thesis — Overview Guide', anchorCount: 4, chapterCount: 4 };
        }
        throw new Error(`Unexpected command: ${command}`);
      },
      listen: async (eventName: string, handler: (event: { event: string; payload: unknown }) => void) => {
        const set = listeners.get(eventName) ?? new Set();
        set.add(handler);
        listeners.set(eventName, set);
        return () => {
          set.delete(handler);
        };
      },
    },
  };

  try {
    const outline = await getRagDocumentOutlineTree({ documentKey: 'doc-1', maxDepth: 2, limit: 40 });
    assert.equal(outline.isLongDocument, true);

    const override = await setRagLongDocOverride({ documentKey: 'doc-1', override: true });
    assert.equal(override.override, true);

    const est = await estimateRagDocumentOverview({ documentKey: 'doc-1', docType: 'thesis' });
    assert.equal(est.estimatedTotalTokens, 16000);

    const gen = await generateRagDocumentOverview({ requestId: 'req-42', documentKey: 'doc-1', docType: 'thesis' });
    assert.equal(gen.status, 'ready');

    const paused = await pauseRagDocumentOverview('req-42');
    assert.equal(paused.paused, true);

    const got = await getRagDocumentOverview({ documentKey: 'doc-1' });
    assert.equal(got.ok, true);

    const exported = await exportRagOverviewToNote({ documentKey: 'doc-1', paperId: 'doc-1', locale: 'zh-CN' });
    assert.equal(exported.noteId, 'note-1');

    assert.deepEqual(
      calls.map((c) => c.command),
      [
        'rag_get_document_outline_tree',
        'rag_set_long_doc_override',
        'rag_estimate_document_overview',
        'rag_generate_document_overview',
        'rag_pause_document_overview',
        'rag_get_document_overview',
        'rag_export_overview_to_note',
      ],
    );

    const receivedProgress: RagOverviewProgressEvent[] = [];
    const unlistenOverview = await listenRagOverviewProgress((evt) => receivedProgress.push(evt));
    for (const fn of listeners.get(RAG_OVERVIEW_PROGRESS_EVENT) ?? []) {
      fn({
        event: RAG_OVERVIEW_PROGRESS_EVENT,
        payload: {
          requestId: 'req-42',
          documentKey: 'doc-1',
          phase: 'leaf',
          completed: 2,
          total: 6,
          currentNodeId: 'n-2',
          currentNodeTitle: 'Chapter 2',
          tokensUsed: { totalTokens: 1200 },
        },
      });
    }
    unlistenOverview();
    assert.equal(receivedProgress.length, 1);
    assert.equal(receivedProgress[0].currentNodeTitle, 'Chapter 2');

    const receivedChapters: Array<{ nodeId: string; status: string; claimCount: number }> = [];
    const unlistenQa = await listenQaSynthesisChapterProgress((evt) => receivedChapters.push(evt));
    for (const fn of listeners.get(QA_STREAM_PROGRESS_EVENT) ?? []) {
      fn({ event: QA_STREAM_PROGRESS_EVENT, payload: { kind: 'delta', text: 'ignore me' } });
      fn({
        event: QA_STREAM_PROGRESS_EVENT,
        payload: {
          kind: 'synthesis_chapter_progress',
          chapterIndex: 1,
          totalChapters: 3,
          nodeId: 'ch-1',
          chapterTitle: 'Intro',
          status: 'done',
          claimCount: 5,
        },
      });
    }
    unlistenQa();
    assert.equal(receivedChapters.length, 1);
    assert.equal(receivedChapters[0].claimCount, 5);
  } finally {
    (globalThis as Record<string, unknown>).window = prevWindow;
  }
});

// ===========================================================================
// 5. React UI Bundle: PdfOutlinePanel, QaComposerBar, RetrievalTraceBlock, LongDocOverviewPanel
// ===========================================================================

let cachedUiComponents: Record<string, any> | null = null;

async function loadUiComponents() {
  if (cachedUiComponents) return cachedUiComponents;
  const uiBundle = await build({
    stdin: {
      contents: `
        export { PdfOutlinePanel } from './src/features/pdf/PdfOutlinePanel';
        export { QaComposerBar } from './src/features/reader/chat/QaComposerBar';
        export { RetrievalTraceBlock } from './src/features/reader/chat/RetrievalTraceBlock';
        export { LongDocOverviewPanel } from './src/features/reader/LongDocOverviewPanel';
      `,
      resolveDir: repoRoot,
      loader: 'tsx',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    external: ['react', 'react/*', 'react-dom', 'react-dom/*'],
    loader: { '.css': 'empty' },
    write: false,
    logLevel: 'silent',
  });

  const uiExports = { exports: {} as Record<string, any> };
  new Function('require', 'module', 'exports', uiBundle.outputFiles[0].text)(
    require,
    uiExports,
    uiExports.exports,
  );
  cachedUiComponents = uiExports.exports;
  return cachedUiComponents;
}

function setupJsdom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  });
  const saved: Record<string, unknown> = {};
  const keys = ['window', 'document', 'HTMLElement', 'Element', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'IS_REACT_ACT_ENVIRONMENT', 'requestAnimationFrame', 'cancelAnimationFrame'];
  for (const key of keys) saved[key] = (globalThis as Record<string, unknown>)[key];
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const React = require('react');
  const { act } = React;
  const { createRoot } = require('react-dom/client');
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  return {
    dom,
    React,
    act,
    container,
    root,
    async cleanup() {
      await act(async () => root.unmount());
      dom.window.close();
      Object.assign(globalThis, saved);
    },
  };
}

test('PdfOutlinePanel renders page ranges, summary popover, and Ask/Scope quick actions while keeping legacy compatibility', async () => {
  const { PdfOutlinePanel } = await loadUiComponents();
  const env = setupJsdom();
  const { React, act, container, root } = env;
  const zh = (z: string) => z;
  const asked: RagOutlineTreeNode[] = [];
  const toggled: RagOutlineTreeNode[] = [];

  const nodes: RagOutlineTreeNode[] = [
    makeOutlineNode({
      nodeId: 'n-1',
      ordinal: 0,
      title: '1. Introduction',
      pageStart: 0,
      pageEnd: 11,
      pageNumber: 1,
      hasSummary: true,
      summaryPreview: 'Introduces the rotor wake problem and research contributions.',
    }),
    makeOutlineNode({
      nodeId: 'n-2',
      ordinal: 1,
      title: '2. Boundary Layer Model',
      pageStart: 12,
      pageEnd: 27,
      pageNumber: 13,
      hasSummary: false,
    }),
  ];

  try {
    // Legacy call (no nodeTree) still renders cleanly
    await act(async () => {
      root.render(
        React.createElement(PdfOutlinePanel, {
          items: [{ id: 'n-1', title: '1. Introduction', depth: 1, source: 'mineru-heading', children: [], pageIndex: 0 }],
          loading: false,
          currentPage: 1,
          collapsedIds: new Set<string>(),
          onToggleCollapsed: () => {},
          onNavigate: () => {},
          canGoBack: false,
          onGoBack: () => {},
          l: zh,
        }),
      );
    });
    assert.match(container.textContent ?? '', /1\. Introduction/);
    assert.equal(container.querySelector('[data-outline-action="ask"]'), null);

    // Enhanced call with nodeTree, summary badge, and quick actions
    await act(async () => {
      root.render(
        React.createElement(PdfOutlinePanel, {
          items: [],
          nodeTree: nodes,
          selectedNodeIds: ['n-2'],
          loading: false,
          currentPage: 1,
          collapsedIds: new Set<string>(),
          onToggleCollapsed: () => {},
          onNavigate: () => {},
          canGoBack: false,
          onGoBack: () => {},
          onAskAboutSection: (node: RagOutlineTreeNode) => asked.push(node),
          onToggleSectionScope: (node: RagOutlineTreeNode) => toggled.push(node),
          l: zh,
        }),
      );
    });

    const pageRanges = [...container.querySelectorAll('[data-testid="outline-page-range"]')].map((el) => el.textContent);
    assert.deepEqual(pageRanges, ['p. 1–12', 'p. 13–28']);

    // Toggle summary badge popover
    const summaryBtn = container.querySelector('[data-outline-action="summary"]') as HTMLButtonElement;
    assert.ok(summaryBtn);
    assert.equal(summaryBtn.getAttribute('aria-expanded'), 'false');
    await act(async () => summaryBtn.click());
    assert.equal(summaryBtn.getAttribute('aria-expanded'), 'true');
    assert.match(container.querySelector('[data-testid="outline-summary-popover"]')?.textContent ?? '', /rotor wake problem/);

    // Ask about section button
    const askButtons = [...container.querySelectorAll('[data-outline-action="ask"]')] as HTMLButtonElement[];
    assert.equal(askButtons.length, 2);
    await act(async () => askButtons[0].click());
    assert.equal(asked[0]?.nodeId, 'n-1');

    // Toggle section scope button reflects aria-pressed
    const scopeButtons = [...container.querySelectorAll('[data-outline-action="scope"]')] as HTMLButtonElement[];
    assert.equal(scopeButtons[0].getAttribute('aria-pressed'), 'false');
    assert.equal(scopeButtons[1].getAttribute('aria-pressed'), 'true');
    await act(async () => scopeButtons[0].click());
    assert.equal(toggled[0]?.nodeId, 'n-1');
  } finally {
    await env.cleanup();
  }
});

test('QaComposerBar renders removable chapter scope pills, clear button, and prefix-cached indicator without disturbing main row', async () => {
  const { QaComposerBar } = await loadUiComponents();
  const env = setupJsdom();
  const { React, act, container, root } = env;
  const removed: string[] = [];
  let cleared = 0;

  function ComposerHarness({ locale }: { locale: 'zh' | 'en' }) {
    const [value, setValue] = React.useState('');
    const textareaRef = React.useRef(null);
    const isComposingRef = React.useRef(false);
    const l = locale === 'en' ? (_z: string, e: string) => e : (z: string) => z;
    return React.createElement(QaComposerBar, {
      l,
      textareaRef,
      composerInput: {
        value,
        setValue,
        clear: () => setValue(''),
        isComposingRef,
        onChange: (e: any) => setValue(e.target.value),
        onCompositionStart: () => {},
        onCompositionEnd: () => {},
        onBlur: () => {},
      },
      hasBlocks: true,
      selectedExcerpt: null,
      attachments: [],
      qaRagEnabled: true,
      qaRetrievalMode: 'adaptive',
      qaScopeMode: 'current',
      qaScopePaperIds: [],
      qaScopePaperOptions: [],
      qaAnswerRenderMode: 'markdown',
      qaReasoningEffort: 'auto',
      screenshotLoading: false,
      selectedSessionRunning: false,
      selectedChapters: [
        { nodeId: 'ch-3', title: 'Chapter 3 Turbulence', pageStart: 20, pageEnd: 34, pageNumber: 21 },
      ],
      onRemoveChapterScope: (id: string) => removed.push(id),
      onClearChapterScope: () => { cleared += 1; },
      lockedSectionInfo: {
        nodeId: 'ch-3',
        title: 'Chapter 3 Turbulence',
        tokenEstimate: 8400,
        cachingActive: true,
      },
      onSubmit: () => {},
      onQaRagEnabledChange: () => {},
      onQaRetrievalModeChange: () => {},
      onQaScopeChange: () => {},
      onQaAnswerRenderModeChange: () => {},
      onQaReasoningEffortChange: () => {},
      onAppendSelectedExcerpt: () => {},
      onSelectImageAttachments: () => {},
      onSelectFileAttachments: () => {},
      onCaptureScreenshot: () => {},
      onRemoveAttachment: () => {},
    });
  }

  try {
    await act(async () => root.render(React.createElement(ComposerHarness, { locale: 'zh' })));
    const strip = container.querySelector('[data-testid="qa-chapter-scope-strip"]');
    assert.ok(strip);
    assert.match(strip.textContent ?? '', /Chapter 3 Turbulence/);
    assert.match(strip.textContent ?? '', /p\. 21–35/);
    assert.match(container.querySelector('[data-testid="qa-prefix-cache-badge"]')?.textContent ?? '', /前缀缓存精读/);

    const removeBtn = container.querySelector('button[aria-label*="移除章节范围"]') as HTMLButtonElement;
    assert.ok(removeBtn);
    await act(async () => removeBtn.click());
    assert.deepEqual(removed, ['ch-3']);

    const clearBtn = container.querySelector('[data-testid="qa-chapter-scope-clear"]') as HTMLButtonElement;
    assert.ok(clearBtn);
    await act(async () => clearBtn.click());
    assert.equal(cleared, 1);

    // English copy check
    await act(async () => root.render(React.createElement(ComposerHarness, { locale: 'en' })));
    assert.match(container.querySelector('[data-testid="qa-prefix-cache-badge"]')?.textContent ?? '', /Prefix-Cached Deep Read/);
  } finally {
    await env.cleanup();
  }
});

test('RetrievalTraceBlock renders per-chapter Map-Reduce synthesis progress', async () => {
  const { RetrievalTraceBlock } = await loadUiComponents();
  const env = setupJsdom();
  const { React, act, container, root } = env;
  const en = (_z: string, e: string) => e;

  try {
    await act(async () => {
      root.render(
        React.createElement(RetrievalTraceBlock, {
          mode: 'adaptive',
          round: 2,
          maxRounds: 3,
          steps: [],
          citations: [],
          loading: true,
          l: en,
          trace: {
            mode: 'adaptive',
            groupingMode: 'node',
            chapterCount: 3,
            roundsUsed: 2,
            maxRounds: 3,
            toolCallCount: 0,
            totalEvidenceCount: 12,
            totalDurationMs: 1200,
            steps: [],
            roundNotes: [],
            chapterProgress: [
              { chapterIndex: 1, totalChapters: 3, nodeId: 'ch-1', chapterTitle: 'Introduction', status: 'done', claimCount: 4 },
              { chapterIndex: 2, totalChapters: 3, nodeId: 'ch-2', chapterTitle: 'Method', status: 'running', claimCount: 0 },
            ],
          },
        }),
      );
    });
    assert.match(container.textContent ?? '', /Long-doc chapter synthesis · 1\/3 chapters done/);
    const expandBtn = container.querySelector('button[aria-expanded]') as HTMLButtonElement;
    await act(async () => expandBtn.click());
    const listText = container.querySelector('[data-testid="synthesis-chapter-progress-list"]')?.textContent ?? '';
    assert.match(listText, /Introduction/);
    assert.match(listText, /4 claims/);
    assert.match(listText, /Analyzing/);
  } finally {
    await env.cleanup();
  }
});

test('LongDocOverviewPanel enforces zero auto-trigger, pre-flight cost confirmation, progress/pause/resume, export-to-note, and per-doc override', async () => {
  const { LongDocOverviewPanel } = await loadUiComponents();
  const env = setupJsdom();
  const { React, act, container, root } = env;
  const en = (_z: string, e: string) => e;

  let getOverviewCalls = 0;
  let estimateCalls = 0;
  let generateCalls = 0;
  let lastGenerateOpts: Record<string, unknown> | null = null;
  const pausedRequestIds: string[] = [];
  const exportedCalls: Array<Record<string, unknown>> = [];
  const overrideCalls: Array<Record<string, unknown>> = [];
  const jumpedPages: Array<{ pageNumber: number; nodeId?: string }> = [];
  let progressCb: ((evt: RagOverviewProgressEvent) => void) | null = null;
  let resolveGeneration: ((payload: RagDocumentOverviewPayload) => void) | null = null;

  const mockEstimate = (docType: 'thesis' | 'textbook' | 'report' | 'manual' | 'paper'): RagOverviewEstimate => ({
    ok: true,
    documentKey: 'doc-long-1',
    sourceType: 'mineru-markdown',
    docType,
    pageCount: 160,
    totalNodes: 14,
    chapterCount: 5,
    leafCount: 9,
    completedNodeCount: 2,
    pendingNodeCount: 12,
    estimatedInputTokens: 28_000,
    estimatedOutputTokens: 6_500,
    estimatedTotalTokens: 34_500,
    estimatedCalls: 13,
    modelKey: 'gpt-4o-mini',
    alreadyReady: false,
  });

  const api = {
    getOverview: async () => {
      getOverviewCalls += 1;
      return {
        ok: true,
        documentKey: 'doc-long-1',
        sourceType: 'mineru-markdown',
        docType: 'thesis' as const,
        pageCount: 160,
        status: 'idle',
        overviewStatus: 'idle',
        overview: null,
        chapters: [],
        nodes: [],
        totalNodes: 14,
        completedNodeCount: 0,
      };
    },
    estimateOverview: async (opts: { docType?: any }) => {
      estimateCalls += 1;
      return mockEstimate(opts.docType ?? 'thesis');
    },
    generateOverview: async (opts: Record<string, unknown>) => {
      generateCalls += 1;
      lastGenerateOpts = opts;
      return new Promise<RagDocumentOverviewPayload>((resolve) => {
        resolveGeneration = resolve;
      });
    },
    pauseOverview: async (requestId: string) => {
      pausedRequestIds.push(requestId);
      resolveGeneration?.({
        ok: true,
        paused: true,
        status: 'paused',
        overviewStatus: 'paused',
        requestId,
        documentKey: 'doc-long-1',
        sourceType: 'mineru-markdown',
        docType: 'textbook',
        pageCount: 160,
        overview: null,
        chapters: [
          {
            nodeId: 'ch-1',
            title: 'Chapter 1 Foundations',
            pageStart: 1,
            pageEnd: 10,
            pageNumber: 1,
            pageRange: 'pp. 1-10',
            summary: 'Covers governing Navier-Stokes equations.',
            keyPoints: ['Momentum conservation'],
            keyEquationsOrTables: ['Eq. (1.4)'],
          },
          {
            nodeId: 'ch-2',
            title: 'Chapter 2 Methods',
            pageStart: 11,
            pageEnd: 20,
            pageNumber: 11,
            pageRange: 'pp. 11-20',
            summary: 'Details vortex lattice discretization.',
            keyPoints: ['Free-wake panel solver'],
            keyEquationsOrTables: ['Table 2.1'],
          },
        ],
        nodes: [],
        totalNodes: 14,
        completedNodeCount: 4,
      });
      return { paused: true, requestId };
    },
    exportOverviewToNote: async (opts: Record<string, unknown>) => {
      exportedCalls.push(opts);
      return { ok: true, noteId: 'note-exported-1', title: 'Aero Thesis — Overview Guide', anchorCount: 5, chapterCount: 5 };
    },
    setLongDocOverride: async (opts: Record<string, unknown>) => {
      overrideCalls.push(opts);
      return { ok: true, documentKey: 'doc-long-1', override: opts.override as boolean | null };
    },
    listenProgress: async (handler: (evt: RagOverviewProgressEvent) => void) => {
      progressCb = handler;
      return () => {
        if (progressCb === handler) progressCb = null;
      };
    },
  };

  try {
    await act(async () => {
      root.render(
        React.createElement(LongDocOverviewPanel, {
          documentKey: 'doc-long-1',
          paperId: 'doc-long-1',
          paperTitle: 'Aero Thesis',
          defaultDocType: 'thesis',
          aiConfigured: true,
          onJumpToPage: (pageNumber: number, nodeId?: string) => jumpedPages.push({ pageNumber, nodeId }),
          l: en,
          api,
        }),
      );
    });

    // Zero auto-trigger guarantee (ZERO automatic IPC calls of any kind on mount!)
    assert.equal(getOverviewCalls, 0, 'mounting LongDocOverviewPanel must perform ZERO automatic IPC fetches');
    assert.equal(estimateCalls, 0, 'mounting LongDocOverviewPanel must NEVER auto-trigger estimate');
    assert.equal(generateCalls, 0, 'mounting LongDocOverviewPanel must NEVER auto-trigger LLM generation');

    // Per-document long-doc override toggle: On -> Off -> Auto
    const onRadio = container.querySelector('[data-testid="long-doc-override-on"]') as HTMLButtonElement;
    assert.ok(onRadio);
    await act(async () => onRadio.click());
    assert.equal(onRadio.getAttribute('aria-checked'), 'true');
    assert.equal(overrideCalls[0]?.override, true);

    // Step 1: Explicit click -> calls estimateOverview & shows confirmation card
    const startBtn = container.querySelector('[data-testid="long-doc-overview-start-btn"]') as HTMLButtonElement;
    assert.ok(startBtn);
    await act(async () => startBtn.click());
    assert.equal(estimateCalls, 1);
    assert.equal(generateCalls, 0, 'clicking start must wait for explicit cost confirmation');
    const confirmCard = container.querySelector('[data-testid="long-doc-overview-confirm-card"]');
    assert.ok(confirmCard);
    assert.match(confirmCard.textContent ?? '', /5 \/ 9/);
    assert.match(confirmCard.textContent ?? '', /12 \/ 2/);
    assert.match(confirmCard.textContent ?? '', /34\.5k/);

    // Changing docType re-estimates cleanly
    const typeSelect = container.querySelector('[data-testid="long-doc-type-select"]') as HTMLSelectElement;
    await act(async () => {
      typeSelect.value = 'textbook';
      typeSelect.dispatchEvent(new env.dom.window.Event('change', { bubbles: true }));
    });
    assert.equal(estimateCalls, 2);

    // Step 2: Confirm -> calls generateOverview & renders live progress
    const confirmBtn = container.querySelector('[data-testid="long-doc-overview-confirm-btn"]') as HTMLButtonElement;
    await act(async () => confirmBtn.click());
    assert.equal(generateCalls, 1);
    assert.equal(lastGenerateOpts?.docType, 'textbook');
    assert.equal(lastGenerateOpts?.forceRegenerate, false);

    // Emit live progress event
    await act(async () => {
      progressCb?.({
        requestId: String(lastGenerateOpts?.requestId ?? ''),
        documentKey: 'doc-long-1',
        phase: 'leaf',
        completed: 4,
        total: 14,
        currentNodeId: 'n-4',
        currentNodeTitle: 'Section 2.1 Wake Models',
        tokensUsed: { totalTokens: 8200 },
      });
    });
    const progressEl = container.querySelector('[data-testid="long-doc-overview-progress"]');
    assert.ok(progressEl);
    assert.match(progressEl.textContent ?? '', /Section 2\.1 Wake Models/);
    assert.match(progressEl.textContent ?? '', /4\/14/);

    // Pause -> calls pauseOverview & exposes Resume button
    const pauseBtn = container.querySelector('[data-testid="long-doc-overview-pause-btn"]') as HTMLButtonElement;
    await act(async () => pauseBtn.click());
    assert.equal(pausedRequestIds.length, 1);

    const resumeBtn = container.querySelector('[data-testid="long-doc-overview-resume-btn"]') as HTMLButtonElement;
    assert.ok(resumeBtn, 'paused state must render Resume button');

    // Resume skips completed nodes (forceRegenerate: false) and resolves full overview
    await act(async () => resumeBtn.click());
    assert.equal(generateCalls, 2);
    assert.equal(lastGenerateOpts?.forceRegenerate, false);
    await act(async () => {
      resolveGeneration?.({
        ok: true,
        paused: false,
        status: 'ready',
        overviewStatus: 'ready',
        requestId: String(lastGenerateOpts?.requestId ?? ''),
        documentKey: 'doc-long-1',
        sourceType: 'mineru-markdown',
        docType: 'textbook',
        pageCount: 160,
        overview: {
          executiveSummary: 'Comprehensive aerodynamic synthesis across five chapters.',
          coreThemes: ['Vortex wake', 'Acoustic radiation'],
          readingGuide: 'Read Chapters 1 and 3 first.',
        },
        chapters: [
          {
            nodeId: 'ch-1',
            title: 'Chapter 1 Foundations',
            pageStart: 1,
            pageEnd: 10,
            pageNumber: 1,
            pageRange: 'pp. 1-10',
            summary: 'Covers governing Navier-Stokes equations.',
            keyPoints: ['Momentum conservation'],
            keyEquationsOrTables: ['Eq. (1.4)'],
          },
          {
            nodeId: 'ch-2',
            title: 'Chapter 2 Methods',
            pageStart: 11,
            pageEnd: 20,
            pageNumber: 11,
            pageRange: 'pp. 11-20',
            summary: 'Details vortex lattice discretization.',
            keyPoints: ['Free-wake panel solver'],
            keyEquationsOrTables: ['Table 2.1'],
          },
        ],
        nodes: [],
        totalNodes: 14,
        completedNodeCount: 14,
      });
    });

    // Step 3: Persisted overview + collapsible chapter cards (1-based pages!) + export-to-note with ADR-0002 disclosure
    assert.match(container.textContent ?? '', /Comprehensive aerodynamic synthesis/);
    const cards = [...container.querySelectorAll('[data-testid="long-doc-chapter-card"]')];
    assert.equal(cards.length, 2);
    assert.match(cards[0].textContent ?? '', /pp\. 1-10/);
    assert.match(cards[1].textContent ?? '', /pp\. 11-20/);
    const cardBtn = cards[0].querySelector('button') as HTMLButtonElement;
    assert.equal(cardBtn.getAttribute('aria-expanded'), 'false');
    await act(async () => cardBtn.click());
    assert.equal(cardBtn.getAttribute('aria-expanded'), 'true');
    assert.match(container.textContent ?? '', /Navier-Stokes equations/);

    // Expand Chapter 2 (1-based pp. 11-20) and verify jump goes to exact 1-based page 11 (never 10 or 12!)
    const card2Btn = cards[1].querySelector('button') as HTMLButtonElement;
    await act(async () => card2Btn.click());
    const jump2Btn = [...cards[1].querySelectorAll('button')].find((b) =>
      (b.textContent ?? '').includes('Jump to p. 11'),
    ) as HTMLButtonElement | undefined;
    assert.ok(jump2Btn, 'Chapter 2 (pp. 11-20) must offer Jump to p. 11');
    await act(async () => jump2Btn.click());
    assert.deepEqual(jumpedPages, [{ pageNumber: 11, nodeId: 'ch-2' }]);
    assert.match(container.textContent ?? '', /never auto-modifies or syncs your Obsidian Vault/i);

    const exportBtn = container.querySelector('[data-testid="long-doc-overview-export-btn"]') as HTMLButtonElement;
    await act(async () => exportBtn.click());
    assert.equal(exportedCalls.length, 1);
    assert.match(container.querySelector('[data-testid="long-doc-overview-export-status"]')?.textContent ?? '', /5 anchors/);

    // Verify loadPersistedOnMount={true} with inline api objects executes at most ONE guarded fetch per documentKey (zero loops!)
    let inlineGetCalls = 0;
    for (let renderIdx = 0; renderIdx < 3; renderIdx += 1) {
      await act(async () => {
        root.render(
          React.createElement(LongDocOverviewPanel, {
            documentKey: 'doc-inline-guard',
            loadPersistedOnMount: true,
            l: en,
            api: {
              getOverview: async () => {
                inlineGetCalls += 1;
                return {
                  ok: true,
                  documentKey: 'doc-inline-guard',
                  sourceType: 'mineru-markdown',
                  docType: 'paper',
                  pageCount: 10,
                  status: 'idle',
                  overviewStatus: 'idle',
                  overview: null,
                  chapters: [],
                  nodes: [],
                  totalNodes: 0,
                  completedNodeCount: 0,
                };
              },
            },
          }),
        );
      });
    }
    assert.equal(inlineGetCalls, 1, 'loadPersistedOnMount must run at most once per documentKey even with inline api objects');
  } finally {
    await env.cleanup();
  }
});

test('LongDocOverviewPanel guards empty/unavailable estimates, keeps alreadyReady enabled, strips IPC errors bilingually, and blocks stale estimate races', async () => {
  const { LongDocOverviewPanel } = await loadUiComponents();
  const env = setupJsdom();
  const { React, act, container, root } = env;
  const en = (_z: string, e: string) => e;
  const zh = (z: string) => z;

  const persistedSeed: RagDocumentOverviewPayload = {
    ok: true,
    documentKey: 'doc-guard-1',
    sourceType: 'mineru-markdown',
    docType: 'thesis',
    pageCount: 120,
    status: 'ready',
    overviewStatus: 'ready',
    overview: {
      executiveSummary: 'Previously generated summary.',
    },
    chapters: [
      {
        nodeId: 'ch-1',
        title: 'Chapter 1',
        pageStart: 1,
        pageEnd: 10,
        pageNumber: 1,
        pageRange: 'pp. 1-10',
        summary: 'Existing summary.',
      },
    ],
    nodes: [],
    totalNodes: 1,
    completedNodeCount: 1,
  };

  let estimateCalls = 0;
  let generateCalls = 0;
  let lastGenerateOpts: Record<string, unknown> | null = null;
  let estimateImpl: (opts: Record<string, unknown>) => Promise<RagOverviewEstimate> = async () => ({
    ok: true,
    documentKey: 'doc-guard-1',
    sourceType: 'mineru-markdown',
    docType: 'thesis',
    pageCount: 120,
    totalNodes: 0,
    chapterCount: 0,
    leafCount: 0,
    completedNodeCount: 0,
    pendingNodeCount: 0,
    estimatedInputTokens: 0,
    estimatedOutputTokens: 0,
    estimatedTotalTokens: 0,
    estimatedCalls: 0,
    modelKey: 'gpt-4o-mini',
    alreadyReady: false,
    unavailableReason: 'not_indexed',
  });

  const api = {
    estimateOverview: async (opts: Record<string, unknown>) => {
      estimateCalls += 1;
      return estimateImpl(opts);
    },
    generateOverview: async (opts: Record<string, unknown>) => {
      generateCalls += 1;
      lastGenerateOpts = opts;
      return persistedSeed;
    },
    listenProgress: async () => () => {},
  };

  try {
    // 1. Empty-node unavailable ('not_indexed') disables Confirm & all Force Regenerate buttons and shows Re-estimate button.
    await act(async () => {
      root.render(
        React.createElement(LongDocOverviewPanel, {
          documentKey: 'doc-guard-1',
          paperTitle: 'Guarded Paper',
          defaultDocType: 'thesis',
          initialOverview: persistedSeed,
          aiConfigured: true,
          l: en,
          api,
        }),
      );
    });

    // Zero direct-fire force-regenerate buttons may bypass the cost confirmation card before estimating.
    assert.equal(
      container.querySelectorAll('[data-testid="long-doc-overview-force-regenerate-btn"]').length,
      0,
      'force regenerate must not bypass pre-flight cost confirmation',
    );

    const startBtn = container.querySelector('[data-testid="long-doc-overview-start-btn"]') as HTMLButtonElement;
    assert.ok(startBtn);
    await act(async () => startBtn.click());
    assert.equal(estimateCalls, 1);

    const notice1 = container.querySelector('[data-testid="long-doc-overview-unavailable-notice"]');
    assert.ok(notice1);
    assert.match(notice1.textContent ?? '', /not been indexed locally/i);

    const confirmBtn1 = container.querySelector('[data-testid="long-doc-overview-confirm-btn"]') as HTMLButtonElement;
    const forceBtns1 = [...container.querySelectorAll('[data-testid="long-doc-overview-force-regenerate-btn"]')] as HTMLButtonElement[];
    const reestimateBtn1 = container.querySelector('[data-testid="long-doc-overview-reestimate-btn"]') as HTMLButtonElement;
    assert.equal(confirmBtn1.disabled, true, 'Confirm button must be disabled when totalNodes === 0');
    assert.equal(
      forceBtns1.length,
      1,
      'Exactly one deduplicated Force regenerate button must render inside confirmation card',
    );
    assert.equal(forceBtns1[0].disabled, true, 'Force regenerate button must be disabled when estimate is unavailable');
    assert.ok(reestimateBtn1, 'Unavailable confirm card must offer Re-estimate button');
    await act(async () => confirmBtn1.click());
    assert.equal(generateCalls, 0);

    // 2. Re-estimate returning 'all_nodes_filtered' displays tiered noise warning and keeps Confirm/Force disabled.
    estimateImpl = async () => ({
      ok: true,
      documentKey: 'doc-guard-1',
      sourceType: 'mineru-markdown',
      docType: 'thesis',
      pageCount: 120,
      totalNodes: 0,
      excludedNoiseNodeCount: 5,
      chapterCount: 0,
      leafCount: 0,
      completedNodeCount: 0,
      pendingNodeCount: 0,
      estimatedInputTokens: 0,
      estimatedOutputTokens: 0,
      estimatedTotalTokens: 0,
      estimatedCalls: 0,
      modelKey: 'gpt-4o-mini',
      alreadyReady: false,
      unavailableReason: 'all_nodes_filtered',
    });
    await act(async () => reestimateBtn1.click());
    assert.equal(estimateCalls, 2);

    const notice2 = container.querySelector('[data-testid="long-doc-overview-unavailable-notice"]');
    assert.ok(notice2);
    assert.match(notice2.textContent ?? '', /5 detected outline nodes/i);
    assert.equal((container.querySelector('[data-testid="long-doc-overview-confirm-btn"]') as HTMLButtonElement).disabled, true);
    const forceBtns2 = [...container.querySelectorAll('[data-testid="long-doc-overview-force-regenerate-btn"]')] as HTMLButtonElement[];
    assert.equal(forceBtns2.length, 1);
    assert.equal(forceBtns2[0].disabled, true);

    // 3. alreadyReady: true && estimatedCalls === 0 && totalNodes > 0 stays ENABLED (not treated as unavailable) with neutral close label.
    estimateImpl = async () => ({
      ok: true,
      documentKey: 'doc-guard-1',
      sourceType: 'mineru-markdown',
      docType: 'thesis',
      pageCount: 120,
      totalNodes: 6,
      chapterCount: 2,
      leafCount: 4,
      completedNodeCount: 6,
      pendingNodeCount: 0,
      estimatedInputTokens: 0,
      estimatedOutputTokens: 0,
      estimatedTotalTokens: 0,
      estimatedCalls: 0,
      modelKey: 'gpt-4o-mini',
      alreadyReady: true,
    });
    const reestimateBtn2 = container.querySelector('[data-testid="long-doc-overview-reestimate-btn"]') as HTMLButtonElement;
    await act(async () => reestimateBtn2.click());
    assert.equal(estimateCalls, 3);
    assert.equal(container.querySelector('[data-testid="long-doc-overview-unavailable-notice"]'), null);
    const confirmReadyBtn = container.querySelector('[data-testid="long-doc-overview-confirm-btn"]') as HTMLButtonElement;
    const forceReadyBtns = [...container.querySelectorAll('[data-testid="long-doc-overview-force-regenerate-btn"]')] as HTMLButtonElement[];
    assert.equal(confirmReadyBtn.disabled, false, 'alreadyReady with totalNodes > 0 must remain enabled');
    assert.match(confirmReadyBtn.textContent ?? '', /Up to date \(Close\)/i);
    assert.equal(forceReadyBtns.length, 1, 'Exactly one deduplicated Force regenerate button must render');
    assert.equal(forceReadyBtns[0].disabled, false, 'Force regenerate must remain enabled when alreadyReady with totalNodes > 0');

    // 4. Rapid estimate race (out-of-order responses): older response must NOT overwrite newer response, and errors clear stale estimate.
    let resolveSlowOlder!: (value: RagOverviewEstimate) => void;
    let resolveFastNewer!: (value: RagOverviewEstimate) => void;
    let rejectErrorReq!: (err: Error) => void;
    let raceStep = 0;
    estimateImpl = async (opts) => {
      raceStep += 1;
      if (raceStep === 1) {
        assert.equal(opts.docType, 'textbook');
        return new Promise<RagOverviewEstimate>((resolve) => {
          resolveSlowOlder = resolve;
        });
      }
      if (raceStep === 2) {
        assert.equal(opts.docType, 'report');
        return new Promise<RagOverviewEstimate>((resolve) => {
          resolveFastNewer = resolve;
        });
      }
      return new Promise<RagOverviewEstimate>((_resolve, reject) => {
        rejectErrorReq = reject;
      });
    };

    const typeSelect = container.querySelector('[data-testid="long-doc-type-select"]') as HTMLSelectElement;
    await act(async () => {
      typeSelect.value = 'textbook';
      typeSelect.dispatchEvent(new env.dom.window.Event('change', { bubbles: true }));
    });
    await act(async () => {
      typeSelect.value = 'report';
      typeSelect.dispatchEvent(new env.dom.window.Event('change', { bubbles: true }));
    });

    // Resolve newer ('report') first.
    await act(async () => {
      resolveFastNewer({
        ok: true,
        documentKey: 'doc-guard-1',
        sourceType: 'mineru-markdown',
        docType: 'report',
        pageCount: 120,
        totalNodes: 18,
        chapterCount: 7,
        leafCount: 11,
        completedNodeCount: 0,
        pendingNodeCount: 18,
        estimatedInputTokens: 20_000,
        estimatedOutputTokens: 5_000,
        estimatedTotalTokens: 25_000,
        estimatedCalls: 19,
        modelKey: 'gpt-4o-mini',
        alreadyReady: false,
      });
    });
    const confirmCardAfterNewer = container.querySelector('[data-testid="long-doc-overview-confirm-card"]');
    assert.ok(confirmCardAfterNewer);
    assert.match(confirmCardAfterNewer.textContent ?? '', /7 \/ 11/);

    // Now resolve stale older ('textbook') -> must be ignored!
    await act(async () => {
      resolveSlowOlder({
        ok: true,
        documentKey: 'doc-guard-1',
        sourceType: 'mineru-markdown',
        docType: 'textbook',
        pageCount: 120,
        totalNodes: 2,
        chapterCount: 1,
        leafCount: 1,
        completedNodeCount: 0,
        pendingNodeCount: 2,
        estimatedInputTokens: 1_000,
        estimatedOutputTokens: 500,
        estimatedTotalTokens: 1_500,
        estimatedCalls: 3,
        modelKey: 'gpt-4o-mini',
        alreadyReady: false,
      });
    });
    assert.match(
      container.querySelector('[data-testid="long-doc-overview-confirm-card"]')?.textContent ?? '',
      /7 \/ 11/,
      'stale out-of-order estimate must NOT overwrite newer estimate',
    );

    // Next estimate rejects with IPC-wrapped OVERVIEW_NO_OUTLINE_NODES -> clears stale estimate and strips IPC wrapper cleanly (EN).
    await act(async () => {
      typeSelect.value = 'manual';
      typeSelect.dispatchEvent(new env.dom.window.Event('change', { bubbles: true }));
    });
    await act(async () => {
      rejectErrorReq(
        new Error(
          "Error invoking remote method 'paperquay:invoke': Error: OVERVIEW_NO_OUTLINE_NODES: No outline nodes available",
        ),
      );
    });
    assert.equal(
      container.querySelector('[data-testid="long-doc-overview-confirm-card"]'),
      null,
      'estimate failure must clear stale confirmation card',
    );
    const errEn = container.querySelector('[data-testid="long-doc-overview-error"]')?.textContent ?? '';
    assert.equal(errEn.includes('Error invoking remote method'), false);
    assert.equal(errEn.includes('OVERVIEW_NO_OUTLINE_NODES'), false);
    assert.match(errEn, /No usable chapter structure/i);

    // 5. Same IPC-wrapped error renders clean Chinese copy under zh locale.
    estimateImpl = async () => {
      throw new Error(
        "Error invoking remote method 'paperquay:invoke': Error: OVERVIEW_NO_OUTLINE_NODES: No outline nodes available",
      );
    };
    await act(async () => {
      root.render(
        React.createElement(LongDocOverviewPanel, {
          documentKey: 'doc-guard-zh',
          paperTitle: '中文测试论文',
          defaultDocType: 'paper',
          aiConfigured: true,
          l: zh,
          api,
        }),
      );
    });
    await act(async () => (container.querySelector('[data-testid="long-doc-overview-start-btn"]') as HTMLButtonElement).click());
    const errZh = container.querySelector('[data-testid="long-doc-overview-error"]')?.textContent ?? '';
    assert.equal(errZh.includes('Error invoking remote method'), false);
    assert.equal(errZh.includes('OVERVIEW_NO_OUTLINE_NODES'), false);
    assert.match(errZh, /当前文献暂无可用的章节结构/);

    // Verify confirm on alreadyReady works when invoked cleanly.
    estimateImpl = async () => ({
      ok: true,
      documentKey: 'doc-guard-zh',
      sourceType: 'mineru-markdown',
      docType: 'paper',
      pageCount: 20,
      totalNodes: 3,
      chapterCount: 3,
      leafCount: 3,
      completedNodeCount: 3,
      pendingNodeCount: 0,
      estimatedInputTokens: 0,
      estimatedOutputTokens: 0,
      estimatedTotalTokens: 0,
      estimatedCalls: 0,
      modelKey: 'gpt-4o-mini',
      alreadyReady: true,
    });
    await act(async () => (container.querySelector('[data-testid="long-doc-overview-start-btn"]') as HTMLButtonElement).click());
    await act(async () => (container.querySelector('[data-testid="long-doc-overview-confirm-btn"]') as HTMLButtonElement).click());
    assert.equal(generateCalls, 1);
    assert.equal(lastGenerateOpts?.forceRegenerate, false);
  } finally {
    await env.cleanup();
  }
});

test('LongDocOverviewPanel confirmation card controls concurrency up to 32, low-reasoning toggle, granularity switcher, planned chapters preview, and refresh structure', async () => {
  const { LongDocOverviewPanel } = await loadUiComponents();
  const env = setupJsdom();
  const { React, act, container, root } = env;
  const en = (_z: string, e: string) => e;

  const estimateRequests: Array<Record<string, unknown>> = [];
  const refreshRequests: Array<Record<string, unknown>> = [];
  let lastGenerateOpts: Record<string, unknown> | null = null;
  let refreshed = false;

  const api = {
    estimateOverview: async (opts: Record<string, unknown>): Promise<RagOverviewEstimate> => {
      estimateRequests.push({ ...opts });
      const gran = (opts.granularity as 'compact' | 'standard' | 'detailed' | undefined) ?? 'standard';
      return {
        ok: true,
        documentKey: 'doc-m67-1',
        sourceType: 'mineru-markdown',
        docType: 'thesis',
        granularity: gran,
        pageCount: 180,
        totalNodes: gran === 'detailed' ? 12 : 6,
        chapterCount: 2,
        leafCount: gran === 'detailed' ? 10 : 4,
        completedNodeCount: 0,
        pendingNodeCount: gran === 'detailed' ? 12 : 6,
        estimatedInputTokens: 15_000,
        estimatedOutputTokens: 3_000,
        estimatedTotalTokens: 18_000,
        estimatedCalls: gran === 'detailed' ? 13 : 7,
        modelKey: 'o4-mini',
        alreadyReady: false,
        sourceRevision: 4,
        sourceSignature: 'sig-m67',
        structureFingerprint: refreshed ? 'fp-v2' : 'fp-v1',
        filteredContentCount: gran === 'detailed' ? 0 : 1,
        plannedChapters: [
          {
            nodeId: 'ch-1',
            title: 'Chapter 1 Aeroacoustics',
            pageStart: 1,
            pageEnd: 30,
            pageNumber: 1,
            pageRange: 'pp. 1-30',
            tokenEstimate: 6400,
            subSectionCount: gran === 'detailed' ? 4 : 2,
            absorbedCount: gran === 'detailed' ? 0 : 2,
            role: 'body',
            contentKind: 'normal',
          },
          {
            nodeId: 'ch-2',
            title: 'Chapter 2 Hover Validation',
            pageStart: 31,
            pageEnd: 80,
            pageNumber: 31,
            pageRange: 'pp. 31-80',
            tokenEstimate: 8200,
            subSectionCount: 2,
            absorbedCount: 0,
            role: 'body',
            contentKind: 'normal',
          },
        ],
      };
    },
    refreshStructure: async (opts: Record<string, unknown>) => {
      refreshRequests.push({ ...opts });
      refreshed = true;
      return {
        status: 'refreshed' as const,
        documentKey: 'doc-m67-1',
        sourceType: 'mineru-markdown',
        nodeCount: 12,
        preservedSummaryCount: 3,
      };
    },
    generateOverview: async (opts: Record<string, unknown>): Promise<RagDocumentOverviewPayload> => {
      lastGenerateOpts = { ...opts };
      return {
        ok: true,
        paused: false,
        status: 'ready',
        overviewStatus: 'ready',
        documentKey: 'doc-m67-1',
        sourceType: 'mineru-markdown',
        docType: 'thesis',
        granularity: (opts.granularity as 'compact' | 'standard' | 'detailed') ?? 'standard',
        pageCount: 180,
        overview: { executiveSummary: 'Done.' },
        chapters: [],
        nodes: [],
        totalNodes: 12,
        completedNodeCount: 12,
      };
    },
    listenProgress: async () => () => {},
  };

  try {
    await act(async () => {
      root.render(
        React.createElement(LongDocOverviewPanel, {
          documentKey: 'doc-m67-1',
          paperTitle: 'High Concurrency Thesis',
          defaultDocType: 'thesis',
          sourceRevision: 4,
          expectedSourceSignature: 'sig-m67',
          modelKey: 'o4-mini',
          aiConfigured: true,
          l: en,
          api,
        }),
      );
    });

    await act(async () => (container.querySelector('[data-testid="long-doc-overview-start-btn"]') as HTMLButtonElement).click());
    assert.equal(estimateRequests.length, 1);
    assert.equal(estimateRequests[0].granularity, 'standard');

    // Concurrency selector exposes tiers up to 32 and accepts 32.
    const concSelect = container.querySelector('[data-testid="long-doc-concurrency-select"]') as HTMLSelectElement;
    assert.ok(concSelect);
    const optionValues = [...concSelect.options].map((o) => Number(o.value));
    assert.ok(optionValues.includes(32), 'concurrency selector must expose 32');
    assert.equal(Math.max(...optionValues), 32);
    await act(async () => {
      concSelect.value = '32';
      concSelect.dispatchEvent(new env.dom.window.Event('change', { bubbles: true }));
    });
    assert.equal(concSelect.value, '32');

    // Low-reasoning toggle starts false and toggles cleanly to true.
    const lowReasoningToggle = container.querySelector('[data-testid="long-doc-low-reasoning-toggle"]') as HTMLInputElement;
    assert.ok(lowReasoningToggle);
    assert.equal(lowReasoningToggle.checked, false);
    await act(async () => lowReasoningToggle.click());
    assert.equal(lowReasoningToggle.checked, true);

    // Planned chapters collapsible preview renders chapters, page ranges, and merged counts.
    const previewToggle = container.querySelector('[data-testid="long-doc-planned-chapters-toggle"]') as HTMLButtonElement;
    assert.ok(previewToggle);
    assert.equal(previewToggle.getAttribute('aria-expanded'), 'false');
    await act(async () => previewToggle.click());
    assert.equal(previewToggle.getAttribute('aria-expanded'), 'true');
    const previewList = container.querySelector('[data-testid="long-doc-planned-chapters-list"]');
    assert.ok(previewList);
    assert.match(previewList.textContent ?? '', /Chapter 1 Aeroacoustics/);
    assert.match(previewList.textContent ?? '', /pp\. 1-30/);
    assert.match(previewList.textContent ?? '', /merged 2/i);

    // Granularity switcher triggers re-estimate with 'detailed' and updates radio checked state.
    const detailedBtn = container.querySelector('[data-testid="long-doc-granularity-detailed"]') as HTMLButtonElement;
    assert.ok(detailedBtn);
    await act(async () => detailedBtn.click());
    assert.equal(estimateRequests.length, 2);
    assert.equal(estimateRequests[1].granularity, 'detailed');
    assert.equal(detailedBtn.getAttribute('aria-checked'), 'true');

    // Refresh structure button invokes refreshStructure with expected revision/signature/fingerprint, shows status, and re-estimates!
    const refreshBtn = container.querySelector('[data-testid="long-doc-refresh-structure-btn"]') as HTMLButtonElement;
    assert.ok(refreshBtn);
    await act(async () => refreshBtn.click());
    assert.equal(refreshRequests.length, 1);
    assert.equal(refreshRequests[0].sourceRevision, 4);
    assert.equal(refreshRequests[0].expectedSourceSignature, 'sig-m67');
    assert.equal(refreshRequests[0].expectedStructureFingerprint, 'fp-v1');
    assert.equal(estimateRequests.length, 3, 'refresh structure must trigger fresh re-estimate');
    assert.match(
      container.querySelector('[data-testid="long-doc-structure-refresh-status"]')?.textContent ?? '',
      /12 nodes.*preserved 3 unchanged summaries/i,
    );

    // Confirm forwards concurrency=32, overviewLowReasoning=true, granularity='detailed', and post-refresh fingerprint 'fp-v2'.
    const confirmBtn = container.querySelector('[data-testid="long-doc-overview-confirm-btn"]') as HTMLButtonElement;
    await act(async () => confirmBtn.click());
    assert.ok(lastGenerateOpts);
    assert.equal(lastGenerateOpts.concurrency, 32);
    assert.equal(lastGenerateOpts.overviewLowReasoning, true);
    assert.equal(lastGenerateOpts.granularity, 'detailed');
    assert.equal(lastGenerateOpts.expectedStructureFingerprint, 'fp-v2');
  } finally {
    await env.cleanup();
  }
});

// ===========================================================================
// 6. Structural guardrails: adaptive coreference rewrite + token compliance + <=800 lines
// ===========================================================================

test('Release 4 frontend files enforce design-token compliance, <=800 line budgets, and adaptive coreference rewrite', () => {
  const uiFiles = [
    'src/features/reader/LongDocOverviewPanel.tsx',
    'src/features/pdf/PdfOutlinePanel.tsx',
    'src/features/reader/chat/QaComposerBar.tsx',
    'src/features/reader/chat/RetrievalTraceBlock.tsx',
  ];
  const palettePattern =
    /(?:bg|text|border|ring|divide|from|to|via|fill|stroke|placeholder)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-[0-9]{2,3}/;
  const hexPattern = /(?:bg|text|border|ring|fill|stroke|from|to|via)-\[#[0-9a-fA-F]{3,8}\]/;
  const tinyFontPattern = /\btext-\[(?:[0-9]|10)px\]/;

  for (const rel of uiFiles) {
    const src = readFileSync(path.join(repoRoot, rel), 'utf8');
    assert.equal(palettePattern.test(src), false, `${rel} must not use hardcoded Tailwind palette classes`);
    assert.equal(hexPattern.test(src), false, `${rel} must not use arbitrary hex colors`);
    assert.equal(/\btext-white\b/.test(src), false, `${rel} must not use raw text-white`);
    assert.equal(/\bwindow\.(confirm|alert|prompt)\s*\(/.test(src), false, `${rel} must not use native browser dialogs`);
    assert.equal(/fixed inset-0/.test(src), false, `${rel} must not hand-roll fixed overlays`);
    assert.equal(tinyFontPattern.test(src), false, `${rel} must enforce >=11px minimum font size`);
  }

  for (const bounded of [
    'src/features/reader/hooks/useQaStreaming.ts',
    'src/features/reader/hooks/qaHookHelpers.ts',
    'src/features/reader/chat/QaComposerBar.tsx',
    'src/features/reader/chat/RetrievalTraceBlock.tsx',
    'src/features/reader/assistantSidebarChat.tsx',
  ]) {
    const lines = readFileSync(path.join(repoRoot, bounded), 'utf8').split(/\r?\n/).length;
    assert.ok(lines <= 800, `${bounded} must stay <= 800 lines (got ${lines})`);
  }

  // Verify adaptive mode coreference rewrite is restored in useQaStreaming.ts (no `effectiveRetrievalMode !== 'adaptive'` gate)
  const streamingSrc = readFileSync(
    path.join(repoRoot, 'src/features/reader/hooks/useQaStreaming.ts'),
    'utf8',
  );
  assert.equal(
    /effectiveRetrievalMode\s*!==\s*'adaptive'/.test(streamingSrc),
    false,
    'useQaStreaming.ts must enable multi-turn coreference rewrite in adaptive mode too',
  );
  assert.match(streamingSrc, /resolveQaQueryWithShortCircuit/);
  assert.match(streamingSrc, /rewrittenQuery:\s*qaRequest\.qaContext\.rewrittenQuery/);
});
