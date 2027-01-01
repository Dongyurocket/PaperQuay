import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

import { MINERU_RAG_EXTRACTOR_VERSION } from '../src/shared/ragIndexVersions.ts';
import {
  buildLockedSectionPrefix,
  applyLockedSectionToQaPayload,
} from '../src/features/reader/longDocQaHelpers.ts';
import { resolveCommittedQaSessionBase } from '../src/features/reader/readerAssistantSidebarProps.ts';
import type {
  DocumentChatCitation,
  DocumentChatQaContext,
  DocumentChatSession,
  QaSynthesisChapterProgress,
  RagDocumentIndexStatus,
  RagOverviewEstimate,
  SelectedQaChapterScope,
  WorkspaceItem,
} from '../src/types/reader';

test.after(stopEsbuild);

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);
const { buildMarkdownQaPrompt, buildLongDocumentPromptGuidance } = require('../src/shared/qaPromptSystem.cjs');
const { buildQaMessages } = require('../electron/backend/prompts/qaPrompt.cjs');
const { verifyAndBackfillSynthesisReduce } = require('../src/shared/qaSynthesisMapReduce.cjs');
const {
  readOpenAiStreamResponse,
  parseSseJsonResponse,
} = require('../electron/backend/sseStreamParser.cjs');
const { createAiCommands } = require('../electron/backend/aiCommands.cjs');
const { runAdaptiveQaLoop } = require('../electron/backend/qaAgenticLoop.cjs');
const { createEvidenceRegistry } = require('../electron/backend/qaEvidenceRegistry.cjs');

// Compile extensionless TS frontend modules once in-memory for Node test execution.
const frontendServicesBundle = await build({
  stdin: {
    contents: `
      export { extractRangeFilterParams, probeLocalRagReadySources } from './src/services/localRag';
      export { buildRangeFilterPayload, buildRagEmbeddingModelKey } from './src/services/rag';
      export { askDocumentOpenAICompatibleStream } from './src/services/qa';
      export {
        createReaderQaTabActions,
        getReaderQaTabSnapshot,
        removeReaderQaTab,
      } from './src/stores/useReaderQaStore';
    `,
    resolveDir: repoRoot,
    loader: 'ts',
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
});
const frontendServicesMod = { exports: {} as Record<string, any> };
new Function('require', 'module', 'exports', frontendServicesBundle.outputFiles[0].text)(
  require,
  frontendServicesMod,
  frontendServicesMod.exports,
);
const {
  extractRangeFilterParams,
  probeLocalRagReadySources,
  buildRangeFilterPayload,
  buildRagEmbeddingModelKey,
  askDocumentOpenAICompatibleStream,
  createReaderQaTabActions,
  getReaderQaTabSnapshot,
  removeReaderQaTab,
} = frontendServicesMod.exports;

function makeWorkspaceItem(overrides: Partial<WorkspaceItem> = {}): WorkspaceItem {
  return {
    source: 'native-library',
    workspaceId: 'native-library:paper-1',
    groupKey: 'paper-1',
    itemKey: 'paper-1',
    title: 'Long-Document Aerodynamics',
    creators: 'Author A',
    year: '2026',
    itemType: 'journalArticle',
    localPdfPath: 'C:/library/paper-1.pdf',
    sourceRevision: 1,
    ragEnabled: true,
    ...overrides,
  };
}

function makeReadyStatus(
  sourceType: 'mineru-markdown' | 'pdf-text',
  embeddingModelKey: string,
  overrides: Partial<RagDocumentIndexStatus> = {},
): RagDocumentIndexStatus {
  return {
    documentKey: 'native-library:paper-1',
    sourceType,
    sourceSignature: 'sig-1',
    embeddingModelKey,
    embeddingDimension: 1536,
    totalChunkCount: 40,
    chunkCount: 40,
    indexedChunkCount: 40,
    indexedAt: Date.now(),
    status: 'ready',
    extractorVersion: sourceType === 'mineru-markdown' ? MINERU_RAG_EXTRACTOR_VERSION : null,
    ...overrides,
  };
}

function sseResponse(lines: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) {
        controller.enqueue(encoder.encode(line));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  });
}

// ===========================================================================
// 1. B-P1-1: nodeId / nodeIds forwarding in localRag.ts & rag.ts
// ===========================================================================

test('B-P1-1: extractRangeFilterParams and buildRangeFilterPayload forward nodeId and deduplicated nodeIds for non-contiguous multi-chapter queries', () => {
  const rawFilter = {
    pageStart: 10.9,
    pageEnd: 85.2,
    nodeId: '  ch-2  ',
    nodeIds: [' ch-2 ', 'ch-5', 'ch-2', '', '  ch-9  '],
    sectionIds: ['sec-a', 'sec-a'],
    sectionPathPrefix: '  Chapter 2  ',
  };

  const extracted = extractRangeFilterParams(rawFilter);
  assert.deepEqual(extracted, {
    pageStart: 10,
    pageEnd: 85,
    nodeId: 'ch-2',
    nodeIds: ['ch-2', 'ch-5', 'ch-9'],
    sectionIds: ['sec-a'],
    sectionPathPrefix: 'Chapter 2',
  });

  const payload = buildRangeFilterPayload(rawFilter);
  assert.deepEqual(payload, {
    pageStart: 10,
    pageEnd: 85,
    nodeId: 'ch-2',
    nodeIds: ['ch-2', 'ch-5', 'ch-9'],
    sectionIds: ['sec-a'],
    sectionPathPrefix: 'Chapter 2',
  });

  // Empty/whitespace nodeId & nodeIds are omitted cleanly
  assert.deepEqual(extractRangeFilterParams({ nodeId: '   ', nodeIds: [' ', ''] }), {});
  assert.deepEqual(buildRangeFilterPayload({ nodeId: '   ', nodeIds: [' ', ''] }), {});
});

// ===========================================================================
// 2. B-P1-5: Locked-section single pre-history slot & short system-prompt title
// ===========================================================================

test('B-P1-5: qaPromptSystem caps section title <= 160 chars and never interpolates 20k-token chapter body; buildQaMessages places lockedSectionContent ONCE before historyMessages', () => {
  const hugeBody = 'Rotor blade boundary-layer transition equation and experimental sweep. '.repeat(200);
  const prefix = buildLockedSectionPrefix({
    node: {
      nodeId: 'ch-3',
      title: 'Chapter 3 Boundary Layer Analysis',
      pageStart: 20,
      pageEnd: 34,
      pageNumber: 21,
      sectionPath: ['Chapter 3 Boundary Layer Analysis'],
      tokenEstimate: 3000,
    },
    chunks: [{ chunkId: 'c1', chunkIndex: 0, pageIndex: 20, nodeId: 'ch-3', text: hugeBody }],
  });
  assert.ok(prefix);

  // Even if a legacy caller passes the entire 20k-token prefixText into lockedSectionPrefix,
  // qaPromptSystem must extract only the short header title (<= 160 chars).
  const legacyGuidance = buildLongDocumentPromptGuidance({
    isLongDocument: true,
    pageCount: 140,
    lockedSectionPrefix: prefix.prefixText,
    selectedNodeIds: ['ch-3'],
  });
  assert.equal(legacyGuidance.includes('experimental sweep'), false);
  assert.match(legacyGuidance, /section="Chapter 3 Boundary Layer Analysis \(p\. 21–35\)"/);

  // Very long lockedSectionTitle is capped at <= 160 chars on a single line.
  const longTitle = `${'Extremely Long Chapter Title '.repeat(12)}\nHidden second line body`;
  const sysPrompt = buildMarkdownQaPrompt({
    isLongDocument: true,
    pageCount: 140,
    lockedSectionTitle: longTitle,
    lockedSectionContent: prefix.prefixText,
  });
  assert.equal(sysPrompt.includes('Hidden second line body'), false);
  assert.equal(sysPrompt.includes('experimental sweep'), false);
  const sectionMatch = sysPrompt.match(/section="([^"]+)"/);
  assert.ok(sectionMatch);
  assert.ok(sectionMatch[1].length <= 160);

  // applyLockedSectionToQaPayload keeps lockedSectionContent separate from documentText
  const applied = applyLockedSectionToQaPayload({
    documentText: '[S2] Cross-chapter summary in Chapter 7.',
    citations: [{ id: 's2', label: '2', sourceType: 'mineru-markdown', pageIndex: 88, chunkId: 'c-ch-7' } as DocumentChatCitation],
    retrievals: [],
    qaContext: { origin: 'local-rag', retrievalState: 'retrieved' } as DocumentChatQaContext,
    lockedSection: prefix,
  });
  assert.equal(applied.lockedSectionTitle, 'Chapter 3 Boundary Layer Analysis');
  assert.equal(applied.lockedSectionContent, prefix.prefixText);
  assert.equal(applied.documentText.includes('[Locked Chapter Context:'), false);

  // buildQaMessages places lockedSectionContent in a fixed pre-history slot identical across turns
  const turn1 = buildQaMessages({
    isLongDocument: true,
    pageCount: 140,
    lockedSectionTitle: applied.lockedSectionTitle,
    lockedSectionContent: applied.lockedSectionContent,
    documentText: applied.documentText,
    messages: [{ role: 'user', content: 'Question 1' }],
  });
  const turn2 = buildQaMessages({
    isLongDocument: true,
    pageCount: 140,
    lockedSectionTitle: applied.lockedSectionTitle,
    lockedSectionContent: applied.lockedSectionContent,
    documentText: applied.documentText,
    messages: [
      { role: 'user', content: 'Question 1' },
      { role: 'assistant', content: 'Answer 1' },
      { role: 'user', content: 'Question 2' },
    ],
  });

  // Prefix [system, locked-user, locked-assistant] is byte-identical across turns for prompt caching
  assert.deepEqual(turn1.slice(0, 3), turn2.slice(0, 3));
  assert.equal(turn2[0].role, 'system');
  assert.equal(turn2[0].content.includes(prefix.prefixText), false);
  assert.equal(turn2[1].role, 'user');
  assert.equal(turn2[1].content, prefix.prefixText);
  assert.equal(turn2[2].role, 'assistant');
  assert.equal(turn2[3].role, 'user');
  assert.equal(turn2[3].content, 'Question 1');
  assert.equal(turn2[turn2.length - 1].content.includes('[Locked Chapter Context:'), false);
  assert.equal(
    turn2.filter((m: { content: string }) => m.content.includes('[Locked Chapter Context:')).length,
    1,
  );

  // Defense-in-depth: even if documentText also starts with lockedSectionContent, do not duplicate it
  const dedupedMessages = buildQaMessages({
    lockedSectionTitle: prefix.title,
    lockedSectionContent: prefix.prefixText,
    documentText: `${prefix.prefixText}\n\n[S2] Cross-chapter evidence.`,
    messages: [{ role: 'user', content: 'Explain' }],
  });
  assert.equal(
    dedupedMessages.filter((m: { content: string }) => m.content.includes('[Locked Chapter Context:')).length,
    1,
  );
  assert.equal(dedupedMessages[dedupedMessages.length - 1].content.includes('[S2] Cross-chapter evidence.'), true);
});

// ===========================================================================
// 3. B-P1-2: probeLocalRagReadySources MinerU upgrade & extractorVersion check
// ===========================================================================

test('B-P1-2: probeLocalRagReadySources rejects pdf-text in mineru-preferred when MinerU blocks exist and checks extractorVersion', async () => {
  const item = makeWorkspaceItem();
  const embedding = {
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'k',
    model: 'text-embedding-3-small',
  };
  const modelKey = buildRagEmbeddingModelKey(embedding);

  // Case 1: Only pdf-text is indexed, but hasMineruBlocks is true -> must NOT settle for pdf-text
  const probeUpgrade = await probeLocalRagReadySources({
    item,
    settings: { localRagEnabled: true, ragSourceMode: 'mineru-preferred' },
    embedding,
    hasMineruBlocks: true,
    getStatus: async (_key: string, sourceType: 'mineru-markdown' | 'pdf-text') =>
      sourceType === 'pdf-text' ? makeReadyStatus('pdf-text', modelKey) : null,
  });
  assert.equal(probeUpgrade.ready, false);
  assert.deepEqual(probeUpgrade.sources, []);

  // Case 2: Only pdf-text is indexed, and hasMineruBlocks is false -> pdf-text is acceptable
  const probePdfOnly = await probeLocalRagReadySources({
    item,
    settings: { localRagEnabled: true, ragSourceMode: 'mineru-preferred' },
    embedding,
    hasMineruBlocks: false,
    getStatus: async (_key: string, sourceType: 'mineru-markdown' | 'pdf-text') =>
      sourceType === 'pdf-text' ? makeReadyStatus('pdf-text', modelKey) : null,
  });
  assert.equal(probePdfOnly.ready, true);
  assert.equal(probePdfOnly.sources[0]?.sourceType, 'pdf-text');

  // Case 3: mineru-markdown has stale extractorVersion -> treated as stale, does not settle for pdf-text
  const probeStale = await probeLocalRagReadySources({
    item,
    settings: { localRagEnabled: true, ragSourceMode: 'mineru-preferred' },
    embedding,
    hasMineruBlocks: true,
    getStatus: async (_key: string, sourceType: 'mineru-markdown' | 'pdf-text') =>
      sourceType === 'mineru-markdown'
        ? makeReadyStatus('mineru-markdown', modelKey, { extractorVersion: 'mineru-legacy-v0' })
        : makeReadyStatus('pdf-text', modelKey),
  });
  assert.equal(probeStale.ready, false);

  // Case 4: mineru-markdown has current MINERU_RAG_EXTRACTOR_VERSION -> fast ready hit
  const probeFresh = await probeLocalRagReadySources({
    item,
    settings: { localRagEnabled: true, ragSourceMode: 'mineru-preferred' },
    embedding,
    hasMineruBlocks: true,
    getStatus: async (_key: string, sourceType: 'mineru-markdown' | 'pdf-text') =>
      sourceType === 'mineru-markdown'
        ? makeReadyStatus('mineru-markdown', modelKey, { extractorVersion: MINERU_RAG_EXTRACTOR_VERSION })
        : makeReadyStatus('pdf-text', modelKey),
  });
  assert.equal(probeFresh.ready, true);
  assert.equal(probeFresh.sources.length, 1);
  assert.equal(probeFresh.sources[0]?.sourceType, 'mineru-markdown');
});

// ===========================================================================
// 4. B-P1-3: Synthesis Map-Reduce truthful provenance metrics & ChatMessageRow warning
// ===========================================================================

test('B-P1-3: verifyAndBackfillSynthesisReduce reports directFidelityRate, backfilledCoverageRate, droppedCount, fabricatedCount while preserving fidelityRate', () => {
  const mapRecords = [
    {
      paperId: 'paper-a',
      paperTitle: 'Paper A',
      claims: [{ dimension: 'results', statement: 'A result', sourceIds: ['S1'] }],
    },
    {
      paperId: 'paper-b',
      paperTitle: 'Paper B',
      claims: [{ dimension: 'results', statement: 'B result', sourceIds: ['S2'] }],
    },
  ];

  const partial = verifyAndBackfillSynthesisReduce('Only cites [S1] and invents [S99].', mapRecords);
  assert.equal(partial.provenanceSummary.fidelityRate, 1);
  assert.equal(partial.provenanceSummary.backfilledCoverageRate, 1);
  assert.equal(partial.provenanceSummary.directFidelityRate, 0.5);
  assert.equal(partial.provenanceSummary.droppedCount, 1);
  assert.equal(partial.provenanceSummary.fabricatedCount, 1);

  const clean = verifyAndBackfillSynthesisReduce('Cites [S1] and [S2].', mapRecords);
  assert.equal(clean.provenanceSummary.fidelityRate, 1);
  assert.equal(clean.provenanceSummary.directFidelityRate, 1);
  assert.equal(clean.provenanceSummary.backfilledCoverageRate, 1);
  assert.equal(clean.provenanceSummary.droppedCount, 0);
  assert.equal(clean.provenanceSummary.fabricatedCount, 0);
});

// ===========================================================================
// 5. B-P1-4 & B-P2-3: Responses API non-delta fallback & SSE keepalive tolerance
// ===========================================================================

test('B-P2-3: SSE parser tolerates [KEEPALIVE], ping, keepalive, and heartbeat comment frames without throwing while rejecting malformed JSON', async () => {
  const deltas: string[] = [];
  const merged = await readOpenAiStreamResponse(
    sseResponse([
      'data: [KEEPALIVE]\n\n',
      'data: ping\n\n',
      'data: keepalive\n\n',
      'event: ping\ndata: ok\n\n',
      'data: : heartbeat\n\n',
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Hello ' } }] })}\n\n`,
      'data: [KEEPALIVE]\n\n',
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'world' } }] })}\n\n`,
      'data: [DONE]\n\n',
    ]),
    { apiMode: 'chat_completions' },
    { onTextDelta: (d: string) => deltas.push(d) },
  );

  assert.equal(deltas.join(''), 'Hello world');
  assert.equal(merged.choices[0].message.content, 'Hello world');

  // Non-streaming SSE fallback also ignores keepalive frames
  const parsed = parseSseJsonResponse(
    [
      'data: [KEEPALIVE]',
      '',
      'data: ping',
      '',
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Parsed OK' } }] })}`,
      '',
      'data: [DONE]',
      '',
    ].join('\n'),
    'test',
  );
  assert.equal(parsed.choices[0].message.content, 'Parsed OK');

  // Genuine malformed JSON still fails loudly
  await assert.rejects(
    readOpenAiStreamResponse(sseResponse(['data: {broken json\n\n']), { apiMode: 'chat_completions' }),
    /invalid SSE JSON/,
  );

  // event: error is never swallowed as keepalive
  await assert.rejects(
    readOpenAiStreamResponse(sseResponse(['event: error\ndata: ping\n\n']), { apiMode: 'chat_completions' }),
    /ping/,
  );

  // P2-02: combined event: ping / heartbeat + data: [KEEPALIVE] frames must be ignored,
  // while event: error + data: [KEEPALIVE] and event: ping + data: {broken must still throw.
  const combinedStreamDeltas: string[] = [];
  const combinedStream = await readOpenAiStreamResponse(
    sseResponse([
      'event: ping\ndata: [KEEPALIVE]\n\n',
      'event: heartbeat\ndata: [KEEPALIVE]\n\n',
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Combined OK' } }] })}\n\n`,
      'data: [DONE]\n\n',
    ]),
    { apiMode: 'chat_completions' },
    { onTextDelta: (d: string) => combinedStreamDeltas.push(d) },
  );
  assert.equal(combinedStreamDeltas.join(''), 'Combined OK');
  assert.equal(combinedStream.choices[0].message.content, 'Combined OK');

  const combinedParsed = parseSseJsonResponse(
    [
      'event: ping',
      'data: [KEEPALIVE]',
      '',
      'event: heartbeat',
      'data: [KEEPALIVE]',
      '',
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Parsed Combined OK' } }] })}`,
      '',
      'data: [DONE]',
      '',
    ].join('\n'),
    'test',
  );
  assert.equal(combinedParsed.choices[0].message.content, 'Parsed Combined OK');

  await assert.rejects(
    readOpenAiStreamResponse(sseResponse(['event: error\ndata: [KEEPALIVE]\n\n']), { apiMode: 'chat_completions' }),
    /KEEPALIVE/,
  );
  assert.throws(
    () => parseSseJsonResponse('event: error\ndata: [KEEPALIVE]\n\n', 'test'),
    /invalid SSE JSON/,
  );

  await assert.rejects(
    readOpenAiStreamResponse(sseResponse(['event: ping\ndata: {broken\n\n']), { apiMode: 'chat_completions' }),
    /invalid SSE JSON/,
  );
  assert.throws(
    () => parseSseJsonResponse('event: ping\ndata: {broken\n\n', 'test'),
    /invalid SSE JSON/,
  );
});

test('B-P1-4: Responses API non-delta completion emits one fallback delta in aiCommands and qaAgenticLoop without duplicating streamed deltas', async (t) => {
  let mode: 'done-only' | 'delta-and-done' | 'completed-only' = 'done-only';
  const server = http.createServer(async (req, res) => {
    for await (const _chunk of req) {
      // consume body
    }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    if (mode === 'done-only') {
      res.write(`data: ${JSON.stringify({ type: 'response.output_text.done', item_id: 'm1', output_index: 0, content_index: 0, text: 'Fallback from done' })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp-1', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Fallback from done' }] }] } })}\n\n`);
    } else if (mode === 'delta-and-done') {
      res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', item_id: 'm1', output_index: 0, content_index: 0, delta: 'Streamed ' })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', item_id: 'm1', output_index: 0, content_index: 0, delta: 'once' })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'response.output_text.done', item_id: 'm1', output_index: 0, content_index: 0, text: 'Streamed once' })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp-2', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Streamed once' }] }] } })}\n\n`);
    } else {
      res.write(`data: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp-3', status: 'completed', output_text: 'Adaptive completed-only answer', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Adaptive completed-only answer' }] }] } })}\n\n`);
    }
    res.end('data: [DONE]\n\n');
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;
  const commands = createAiCommands({});

  // 1) Plain stream: non-delta Responses API -> exactly 1 fallback delta before done
  mode = 'done-only';
  const events1: Array<Record<string, unknown>> = [];
  const answer1 = await commands.ask_document_openai_compatible_stream(
    {
      requestId: 'resp-done-only',
      options: {
        baseUrl,
        apiKey: 'k',
        model: 'gpt-5',
        apiMode: 'responses',
        messages: [{ role: 'user', content: 'Hi' }],
      },
    },
    {
      sender: {
        id: 11,
        isDestroyed: () => false,
        send: (_ch: string, _evt: string, payload: Record<string, unknown>) => events1.push(payload),
      },
    },
  );
  assert.equal(answer1, 'Fallback from done');
  assert.deepEqual(
    events1.filter((e) => e.kind === 'delta').map((e) => e.text),
    ['Fallback from done'],
  );
  assert.equal(events1[events1.length - 1]?.kind, 'done');

  // 2) Plain stream: incremental deltas + done -> NO duplicate delta
  mode = 'delta-and-done';
  const events2: Array<Record<string, unknown>> = [];
  const answer2 = await commands.ask_document_openai_compatible_stream(
    {
      requestId: 'resp-delta-done',
      options: {
        baseUrl,
        apiKey: 'k',
        model: 'gpt-5',
        apiMode: 'responses',
        messages: [{ role: 'user', content: 'Hi' }],
      },
    },
    {
      sender: {
        id: 12,
        isDestroyed: () => false,
        send: (_ch: string, _evt: string, payload: Record<string, unknown>) => events2.push(payload),
      },
    },
  );
  assert.equal(answer2, 'Streamed once');
  assert.equal(
    events2.filter((e) => e.kind === 'delta').map((e) => e.text).join(''),
    'Streamed once',
  );

  // 3) Adaptive QA loop: response.completed-only -> emits 1 fallback delta and returns text
  mode = 'completed-only';
  const adaptiveEvents: Array<Record<string, unknown>> = [];
  const registry = createEvidenceRegistry();
  const adaptiveResult = await runAdaptiveQaLoop({
    options: {
      baseUrl,
      apiKey: 'k',
      model: 'gpt-5',
      apiMode: 'responses',
      messages: [{ role: 'user', content: 'Summarize' }],
      adaptiveRetrieval: { enabled: true },
    },
    streamEvent: (e: Record<string, unknown>) => adaptiveEvents.push(e),
    deps: {
      registry,
      toolbox: {
        getToolDefinitions: () => [],
        async execute() { return { evidence: [] }; },
        close() {},
      },
    },
  });
  assert.equal(adaptiveResult.answer, 'Adaptive completed-only answer');
  assert.deepEqual(
    adaptiveEvents.filter((e) => e.kind === 'delta').map((e) => e.text),
    ['Adaptive completed-only answer'],
  );
});

// ===========================================================================
// 6. B-P1-7: requestId filtering for synthesis_chapter_progress & session guard
// ===========================================================================

test('B-P1-7: qa.ts filters synthesis_chapter_progress by requestId and useQaStreaming no longer uses unfiltered global listener', async (t) => {
  const streamingSrc = readFileSync(
    path.join(repoRoot, 'src/features/reader/hooks/useQaStreaming.ts'),
    'utf8',
  );
  assert.equal(
    streamingSrc.includes('listenQaSynthesisChapterProgress'),
    false,
    'useQaStreaming.ts must route synthesis_chapter_progress through qa.ts with requestId filtering',
  );

  // Simulate Electron preload bridge to test qa.ts requestId filtering end-to-end
  const listeners = new Map<string, Set<(event: { event: string; payload: unknown }) => void>>();
  let capturedRequestId = '';
  const prevWindow = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = {
    paperquay: {
      async listen(eventName: string, cb: (event: { event: string; payload: unknown }) => void) {
        let set = listeners.get(eventName);
        if (!set) {
          set = new Set();
          listeners.set(eventName, set);
        }
        set.add(cb);
        return () => set?.delete(cb);
      },
      async invoke(command: string, args: Record<string, unknown>) {
        if (command === 'ask_document_openai_compatible_stream') {
          capturedRequestId = String(args.requestId ?? '');
          const emit = (payload: unknown) => {
            for (const cb of listeners.get('paperquay://qa-stream') ?? []) {
              cb({ event: 'paperquay://qa-stream', payload });
            }
          };
          // Cross-tab event from another requestId -> MUST be ignored
          emit({
            requestId: 'other-tab-request-id',
            kind: 'synthesis_chapter_progress',
            chapterIndex: 1,
            totalChapters: 4,
            nodeId: 'other-ch-1',
            chapterTitle: 'Other Tab Chapter',
            status: 'running',
            claimCount: 0,
          });
          // Matching requestId event -> MUST be delivered
          emit({
            requestId: capturedRequestId,
            kind: 'synthesis_chapter_progress',
            chapterIndex: 2,
            totalChapters: 3,
            nodeId: 'my-ch-2',
            chapterTitle: 'My Chapter 2',
            status: 'done',
            claimCount: 5,
          });
          emit({ requestId: capturedRequestId, kind: 'delta', text: 'Synthesized answer' });
          emit({ requestId: capturedRequestId, kind: 'done' });
          return 'Synthesized answer';
        }
        return undefined;
      },
    },
  };
  t.after(() => {
    if (prevWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
  });

  const receivedProgress: QaSynthesisChapterProgress[] = [];
  const answer = await askDocumentOpenAICompatibleStream(
    {
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'k',
      model: 'm',
      title: 'T',
      blocks: [],
      messages: [{ role: 'user', content: 'Q' }],
    },
    {
      onSynthesisChapterProgress: (evt) => receivedProgress.push(evt),
    },
  );

  assert.equal(answer, 'Synthesized answer');
  assert.equal(receivedProgress.length, 1);
  assert.deepEqual(receivedProgress[0], {
    chapterIndex: 2,
    totalChapters: 3,
    nodeId: 'my-ch-2',
    chapterTitle: 'My Chapter 2',
    status: 'done',
    claimCount: 5,
  });
});

test('B-P1-7: resolveCommittedQaSessionBase blocks deleted-session resurrection and preserves mid-stream rename/rescope metadata', () => {
  const pending: DocumentChatSession = {
    id: 'sess-1',
    title: 'Original Title',
    createdAt: 1000,
    updatedAt: 1000,
    messages: [],
    ragScopeMode: 'current',
    ragScopePaperIds: [],
  };

  // Deleted while streaming -> returns null (never resurrects)
  assert.equal(resolveCommittedQaSessionBase(pending, null), null);
  assert.equal(resolveCommittedQaSessionBase(pending, undefined), null);

  // Renamed and rescoped while streaming -> latest metadata preserved
  const latest: DocumentChatSession = {
    ...pending,
    title: 'Renamed By User Mid-Stream',
    ragScopeMode: 'selected',
    ragScopePaperIds: ['p-1', 'p-2'],
  };
  const merged = resolveCommittedQaSessionBase(pending, latest);
  assert.ok(merged);
  assert.equal(merged.title, 'Renamed By User Mid-Stream');
  assert.equal(merged.ragScopeMode, 'selected');
  assert.deepEqual(merged.ragScopePaperIds, ['p-1', 'p-2']);
});

// ===========================================================================
// 7. B-P0-2: Per-tab selectedChapters store + LongDocOverviewPanel reset & force-regenerate + ChatMessageRow UI
// ===========================================================================

test('B-P0-2: useReaderQaStore isolates selectedChapters per tab with add/remove/clear actions', () => {
  const tabA = 'test-tab-a';
  const tabB = 'test-tab-b';
  try {
    const actionsA = createReaderQaTabActions(tabA);
    const actionsB = createReaderQaTabActions(tabB);

    actionsA.addSelectedChapter({ nodeId: 'ch-1', title: 'Ch 1', pageStart: 0, pageEnd: 9 });
    actionsA.addSelectedChapter({ nodeId: 'ch-3', title: 'Ch 3', pageStart: 20, pageEnd: 29 });
    actionsA.addSelectedChapter({ nodeId: 'ch-1', title: 'Ch 1 Updated', pageStart: 0, pageEnd: 10 });
    actionsB.addSelectedChapter({ nodeId: 'ch-9', title: 'Ch 9', pageStart: 80, pageEnd: 89 });

    assert.deepEqual(
      getReaderQaTabSnapshot(tabA)?.selectedChapters.map((c: SelectedQaChapterScope) => [c.nodeId, c.title]),
      [['ch-1', 'Ch 1 Updated'], ['ch-3', 'Ch 3']],
    );
    assert.deepEqual(
      getReaderQaTabSnapshot(tabB)?.selectedChapters.map((c: SelectedQaChapterScope) => c.nodeId),
      ['ch-9'],
    );

    actionsA.removeSelectedChapter('ch-1');
    assert.deepEqual(
      getReaderQaTabSnapshot(tabA)?.selectedChapters.map((c: SelectedQaChapterScope) => c.nodeId),
      ['ch-3'],
    );

    actionsA.clearSelectedChapters();
    assert.deepEqual(getReaderQaTabSnapshot(tabA)?.selectedChapters, []);
    assert.deepEqual(getReaderQaTabSnapshot(tabB)?.selectedChapters.map((c: SelectedQaChapterScope) => c.nodeId), ['ch-9']);
  } finally {
    removeReaderQaTab(tabA);
    removeReaderQaTab(tabB);
  }
});

test('B-P0-2 + B-P1-3 UI: LongDocOverviewPanel resets on documentKey/sourceRevision change, exposes Force regenerate (forceRegenerate: true), and ChatMessageRow shows warning tone on dropped/fabricated citations', async () => {
  const bundleResult = await build({
    stdin: {
      contents: `
        export { LongDocOverviewPanel } from './src/features/reader/LongDocOverviewPanel.tsx';
        export { ChatMessageRow } from './src/features/reader/chat/ChatMessageRow.tsx';
      `,
      resolveDir: repoRoot,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    jsx: 'automatic',
    external: ['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime', 'lucide-react'],
    loader: {
      '.css': 'empty',
      '.woff': 'empty',
      '.woff2': 'empty',
      '.ttf': 'empty',
    },
  });

  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  });
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    DOMParser: globalThis.DOMParser,
    MutationObserver: globalThis.MutationObserver,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    DOMParser: dom.window.DOMParser,
    MutationObserver: dom.window.MutationObserver,
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  const uiMod = { exports: {} as Record<string, any> };
  new Function('require', 'module', 'exports', bundleResult.outputFiles[0].text)(
    require,
    uiMod,
    uiMod.exports,
  );
  const { LongDocOverviewPanel, ChatMessageRow } = uiMod.exports;
  const React = require('react');
  const { act } = React;
  const { createRoot } = require('react-dom/client');
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);

  try {
    let lastGenerateOpts: Record<string, unknown> | null = null;
    const readyEstimate: RagOverviewEstimate = {
      ok: true,
      documentKey: 'doc-a',
      sourceType: 'mineru-markdown',
      docType: 'paper',
      pageCount: 60,
      totalNodes: 8,
      chapterCount: 4,
      leafCount: 4,
      completedNodeCount: 8,
      pendingNodeCount: 0,
      estimatedInputTokens: 12000,
      estimatedOutputTokens: 3000,
      estimatedTotalTokens: 15000,
      estimatedCalls: 5,
      modelKey: 'gpt-4o',
      alreadyReady: true,
    };

    const api = {
      estimateOverview: async () => readyEstimate,
      generateOverview: async (opts: Record<string, unknown>) => {
        lastGenerateOpts = opts;
        return {
          ok: true,
          paused: false,
          status: 'ready',
          overviewStatus: 'ready',
          documentKey: String(opts.documentKey),
          sourceType: 'mineru-markdown',
          docType: 'paper',
          pageCount: 60,
          overview: { executiveSummary: `Overview for ${opts.documentKey}`, coreThemes: [], readingGuide: '' },
          chapters: [],
          nodes: [],
          totalNodes: 8,
          completedNodeCount: 8,
        };
      },
      pauseOverview: async () => ({ ok: true }),
      getOverview: async () => null,
      exportOverviewToNote: async () => ({ ok: true, noteId: 'n1', title: 'T', anchorCount: 1, chapterCount: 1 }),
      setLongDocOverride: async () => ({ ok: true, documentKey: 'doc-a', longDocOverride: null }),
      listenProgress: async () => () => {},
    };

    await act(async () => {
      root.render(
        React.createElement(LongDocOverviewPanel, {
          documentKey: 'doc-a',
          sourceRevision: 1,
          aiConfigured: true,
          l: (_zh: string, en: string) => en,
          api,
        }),
      );
    });

    // Click start -> confirm card shows alreadyReady + dedicated Force regenerate button
    const startBtn = container.querySelector('[data-testid="long-doc-overview-start-btn"]') as HTMLButtonElement;
    await act(async () => startBtn.click());
    const forceBtn = container.querySelector('[data-testid="long-doc-overview-force-regenerate-btn"]') as HTMLButtonElement;
    assert.ok(forceBtn, 'Force regenerate button must appear when estimate.alreadyReady is true');
    assert.match(forceBtn.textContent ?? '', /Force regenerate/);

    // Clicking Force regenerate calls generateOverview with forceRegenerate: true
    await act(async () => forceBtn.click());
    assert.equal(lastGenerateOpts?.forceRegenerate, true);
    assert.match(container.textContent ?? '', /Overview for doc-a/);

    // Switching sourceRevision resets stale overview state without unmounting
    await act(async () => {
      root.render(
        React.createElement(LongDocOverviewPanel, {
          documentKey: 'doc-a',
          sourceRevision: 2,
          aiConfigured: true,
          l: (_zh: string, en: string) => en,
          api,
        }),
      );
    });
    assert.equal(container.querySelector('[data-testid="long-doc-overview-content"]'), null);
    assert.equal(container.textContent?.includes('Overview for doc-a'), false);

    // ChatMessageRow provenance warning vs success tone
    await act(async () => {
      root.render(
        React.createElement(ChatMessageRow, {
          l: (_zh: string, en: string) => en,
          message: {
            id: 'm-warn',
            role: 'assistant',
            content: 'Answer [S1]',
            createdAt: Date.now(),
            evidenceAudit: {
              danglingCitations: [],
              noteAsPaperWarnings: [],
              unanchoredQuantCount: 0,
              locatorState: 'page-grounded',
              singleRoundFallback: false,
              provenanceSummary: {
                totalMapSources: 2,
                preservedCount: 2,
                fidelityRate: 1,
                directFidelityRate: 0.5,
                backfilledCoverageRate: 1,
                droppedCount: 1,
                fabricatedCount: 1,
                fabricatedSourceIds: ['S99'],
                droppedSources: [['paper-b', 'S2']],
                backfilled: true,
              },
            },
          },
          sessionId: 's1',
          loading: false,
          isStreaming: false,
          retrievalMode: 'single',
          retrievalRound: 0,
          retrievalMaxRounds: 0,
          retrievalSteps: [],
          retrievalCitations: [],
          retrievalTrace: null,
          copiedMessageId: null,
          onCopyMessage: () => {},
          onCitationClick: () => {},
          onSaveAssistantMessageAsNote: () => {},
        }),
      );
    });
    const warnEl = container.querySelector('[data-testid="qa-provenance-summary"]') as HTMLElement;
    assert.ok(warnEl);
    assert.equal(warnEl.dataset.provenanceTone, 'warning');
    assert.match(warnEl.className, /var\(--pq-warning\)/);
    assert.match(warnEl.textContent ?? '', /50%/);
    assert.match(warnEl.textContent ?? '', /1 dropped/);
    assert.match(warnEl.textContent ?? '', /1 unregistered/);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    Object.assign(globalThis, saved);
  }
});
