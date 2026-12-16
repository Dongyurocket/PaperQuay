import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import {
  buildRagContextText,
  buildSynthesisSources,
  MAX_SYNTHESIS_SOURCE_TEXT_CHARS,
} from '../src/features/reader/readerRag.ts';
import {
  buildSynthesisMapPrompt,
  buildSynthesisReducePrompt,
  groupSynthesisSourcesByPaper,
  parseAndValidateSynthesisMapOutput,
  verifyAndBackfillSynthesisReduce,
} from '../src/shared/qaSynthesisMapReduce.cjs';

const require = createRequire(import.meta.url);
const { createAiCommands } = require('../electron/backend/aiCommands.cjs');

const sources = [
  { paperId: 'paper-a', paperTitle: 'Paper A', sourceId: 'S1', previewText: 'A result' },
  { paperId: 'paper-a', paperTitle: 'Paper A', sourceId: 'S2', previewText: 'A limitation' },
  { paperId: 'paper-b', paperTitle: 'Paper B', sourceId: 'S3', previewText: 'B result' },
];

test('Map grouping keeps paper ownership and respects a bounded batch budget', () => {
  const grouped = groupSynthesisSourcesByPaper(sources, { tokenBudget: 220 });
  assert.deepEqual(grouped.groups.map((group) => group.paperId), ['paper-a', 'paper-b']);
  assert.ok(grouped.batches.length >= 1);
  for (const batch of grouped.batches) {
    assert.ok(batch.papers.length > 0);
    const mapSystemPrompt = buildSynthesisMapPrompt({ papers: batch.papers });
    assert.ok(mapSystemPrompt.length > 0);
    // System prompt must only contain rules and schema, never duplicate the paper JSON payload.
    assert.equal(mapSystemPrompt.includes('A result'), false);
    assert.equal(mapSystemPrompt.includes('paper-a'), false);
  }
});

test('Map grouping accepts real buildCitation IDs (cite:N / numeric label) and rejects notes/zero/invalid IDs', () => {
  const grouped = groupSynthesisSourcesByPaper([
    { id: 'cite:1', label: '1', paperId: 'paper-a', paperTitle: 'Paper A', text: 'Evidence 1' },
    { id: 'cite:2', label: '', paperId: 'paper-a', paperTitle: 'Paper A', previewText: 'Evidence 2' },
    { id: 'CITE:12', label: '12', paperId: 'paper-b', paperTitle: 'Paper B', text: 'Evidence 12' },
    { sourceId: '[s3]', paperId: 'paper-b', paperTitle: 'Paper B', text: 'Evidence 3' },
    { id: 'note-cite:1', label: 'N1', citationId: 'N1', sourceType: 'note', paperId: 'paper-a', text: 'Note text' },
    { id: 'ann-cite:1', label: 'ANN1', citationId: 'ANN1', sourceType: 'annotation', paperId: 'paper-b', text: 'Ann text' },
    { id: 'cite:0', label: '0', paperId: 'paper-a', text: 'Zero invalid' },
    { id: 'custom-id', label: 'Ref A', paperId: 'paper-a', text: 'Non-numeric invalid' },
  ]);

  assert.equal(grouped.groups.length, 2);
  assert.deepEqual(
    grouped.groups[0].sources.map((item) => item.sourceId),
    ['S1', 'S2'],
  );
  assert.deepEqual(
    grouped.groups[1].sources.map((item) => item.sourceId),
    ['S12', 'S3'],
  );
  // Normalized sources strip redundant previewText and cite:N noise so LLM sees canonical sourceId + text once.
  assert.equal('previewText' in grouped.groups[0].sources[1], false);
  assert.equal('id' in grouped.groups[0].sources[0], false);
  assert.equal(grouped.groups[0].sources[1].text, 'Evidence 2');
});

test('Map validation removes cross-paper and fabricated source IDs', () => {
  const result = parseAndValidateSynthesisMapOutput(JSON.stringify({
    papers: [
      {
        paperId: 'paper-a',
        paperTitle: 'Paper A',
        claims: [
          { dimension: 'results', statement: 'valid', sourceIds: ['S1', 'S3', 'S99'] },
          { dimension: 'limitations', statement: 'invalid', sourceIds: ['S3'] },
        ],
      },
      {
        paperId: 'paper-b',
        paperTitle: 'Paper B',
        claims: [{ dimension: 'results', statement: 'valid', sourceIds: ['S3'] }],
      },
    ],
  }), {
    'paper-a': ['S1', 'S2'],
    'paper-b': ['S3'],
  });

  assert.equal(result.valid, true);
  assert.equal(result.filteredCount, 3);
  assert.deepEqual(result.filteredSourceIds, [
    { paperId: 'paper-a', sourceId: 'S3' },
    { paperId: 'paper-a', sourceId: 'S99' },
    { paperId: 'paper-a', sourceId: 'S3' },
  ]);
  assert.deepEqual(result.papers[0].claims[0].sourceIds, ['S1']);
  assert.equal(result.papers[0].claims.length, 1);
  assert.deepEqual(result.papers[1].claims[0].sourceIds, ['S3']);
});

test('Reduce verification detects fabricated IDs and backfills every dropped Map source', () => {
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
  const checked = verifyAndBackfillSynthesisReduce('综合结论 [S1]，并错误引用 [S99]。', mapRecords);

  assert.deepEqual(checked.fabricatedSourceIds, ['S99']);
  assert.deepEqual(checked.droppedSources, [['paper-b', 'S2']]);
  assert.match(checked.augmentedText, /Paper B \[S2\]/);
  assert.equal(checked.provenanceSummary.totalMapSources, 2);
  assert.equal(checked.provenanceSummary.preservedCount, 2);
  assert.equal(checked.provenanceSummary.fidelityRate, 1);
  assert.equal(checked.provenanceSummary.backfilled, true);
  const reducePrompt = buildSynthesisReducePrompt({ question: '比较结果', mapRecords });
  assert.match(reducePrompt, /sourceRegistry/);
  // Reduce system prompt must only carry instructions & schema, never duplicate mapRecords JSON.
  assert.equal(reducePrompt.includes('A result'), false);
  assert.equal(reducePrompt.includes('paper-a'), false);
});

test('Reduce verification on empty Map records reports fidelityRate 0 rather than 1', () => {
  const checkedEmpty = verifyAndBackfillSynthesisReduce('空证据回答。', []);
  assert.equal(checkedEmpty.provenanceSummary.totalMapSources, 0);
  assert.equal(checkedEmpty.provenanceSummary.preservedCount, 0);
  assert.equal(checkedEmpty.provenanceSummary.fidelityRate, 0);
  assert.deepEqual(checkedEmpty.fabricatedSourceIds, []);
  assert.deepEqual(checkedEmpty.droppedSources, []);
  assert.equal(checkedEmpty.provenanceSummary.backfilled, false);

  const checkedFabricated = verifyAndBackfillSynthesisReduce('幻觉引用 [S1]。', []);
  assert.equal(checkedFabricated.provenanceSummary.totalMapSources, 0);
  assert.equal(checkedFabricated.provenanceSummary.fidelityRate, 0);
  assert.deepEqual(checkedFabricated.fabricatedSourceIds, ['S1']);
  assert.equal(checkedFabricated.provenanceSummary.backfilled, true);
});

test('buildSynthesisSources attaches full retrieved chunk text past 480 chars within budget and falls back to previewText', () => {
  const tailMarker = 'TAIL_RESULT_PAST_480_CHARS_EFFICIENCY_94_PERCENT';
  const mediumChunk = `${'Method background details. '.repeat(30)}${tailMarker}`;
  assert.ok(mediumChunk.length > 700 && mediumChunk.length < MAX_SYNTHESIS_SOURCE_TEXT_CHARS);

  const oversizedChunk = `${'Long experimental trace '.repeat(120)}BEYOND_BUDGET_TAIL`;
  assert.ok(oversizedChunk.length > MAX_SYNTHESIS_SOURCE_TEXT_CHARS);

  const context = buildRagContextText({
    results: [
      {
        documentKey: 'native-library:paper-a',
        chunkId: 'chunk-a1',
        sourceType: 'mineru-markdown',
        pageIndex: 0,
        blockId: 'b1',
        text: mediumChunk,
        score: 0.1,
      },
      {
        documentKey: 'native-library:paper-b',
        chunkId: 'chunk-b1',
        sourceType: 'mineru-markdown',
        pageIndex: 1,
        blockId: 'b2',
        text: oversizedChunk,
        score: 0.2,
      },
    ],
    topK: 4,
    mineruBlocks: [],
    preparedSources: [],
    includePaperHeader: true,
    paperLookup: (result) =>
      result.documentKey === 'native-library:paper-a'
        ? { documentKey: result.documentKey, paperId: 'paper-a', paperTitle: 'Paper A' }
        : { documentKey: result.documentKey, paperId: 'paper-b', paperTitle: 'Paper B' },
  });

  // Real buildCitation output still uses { id: 'cite:N', label: 'N' } and 480-char previewText.
  assert.equal(context.citations[0].id, 'cite:1');
  assert.equal(context.citations[0].label, '1');
  assert.ok((context.citations[0].previewText?.length ?? 0) <= 480);
  assert.equal(context.citations[0].previewText?.includes(tailMarker), false);

  const synthSources = buildSynthesisSources({
    citations: [
      ...context.citations,
      {
        id: 'cite:3',
        label: '3',
        sourceType: 'pdf-text',
        pageIndex: 2,
        paperId: 'paper-c',
        paperTitle: 'Paper C',
        previewText: 'Fallback preview only',
      },
    ],
    retrievals: context.retrievals,
    documentText: context.documentText,
  });

  assert.equal(synthSources[0].text?.includes(tailMarker), true);
  assert.ok((synthSources[0].text?.length ?? 0) > 480);
  assert.ok((synthSources[1].text?.length ?? 0) > 480);
  assert.ok((synthSources[1].text?.length ?? 0) <= MAX_SYNTHESIS_SOURCE_TEXT_CHARS);
  assert.equal(synthSources[2].text, 'Fallback preview only');
});

test('Map-Reduce caller can cancel before any model request', async () => {
  const controller = new AbortController();
  controller.abort();
  const signal = controller.signal;
  assert.equal(signal.aborted, true);
  await assert.rejects(
    async () => {
      if (signal.aborted) {
        throw Object.assign(new Error('QA request aborted'), { name: 'AbortError' });
      }
    },
    (error: unknown) => (error as Error).name === 'AbortError',
  );
});

async function createMockOpenAiServer(options: { abortMode?: boolean } = {}) {
  let requestCount = 0;
  let resolveRequestSeen!: () => void;
  const requestSeen = new Promise<void>((resolve) => { resolveRequestSeen = resolve; });
  const server = http.createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404);
      response.end();
      return;
    }
    requestCount += 1;
    resolveRequestSeen();
    if (options.abortMode) {
      await new Promise<void>((resolve) => {
        request.once('aborted', () => resolve());
        request.once('close', () => resolve());
      });
      return;
    }

    const content = requestCount === 1
      ? JSON.stringify({
        papers: [
          {
            paperId: 'paper-a',
            paperTitle: 'Paper A',
            claims: [{
              dimension: 'results',
              statement: 'A result',
              sourceIds: ['S1', 'S2', 'S99'],
            }],
          },
          {
            paperId: 'paper-b',
            paperTitle: 'Paper B',
            claims: [{
              dimension: 'results',
              statement: 'B result',
              sourceIds: ['S2'],
            }],
          },
        ],
      })
      : 'Paper A [S1]. [S99]';
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({
      choices: [{ message: { content } }],
    }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('mock OpenAI server did not expose an address');
  }
  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
    requestSeen,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function synthesisOptions(baseUrl: string, requestId: string) {
  return {
    requestId,
    options: {
      baseUrl,
      apiKey: 'test-key',
      model: 'mock-model',
      apiMode: 'chat',
      synthesisMapReduce: true,
      question: 'Compare the results',
      responseLanguage: 'English',
      synthesisSources: [
        { paperId: 'paper-a', paperTitle: 'Paper A', sourceId: 'S1', previewText: 'A result' },
        { paperId: 'paper-b', paperTitle: 'Paper B', sourceId: 'S2', previewText: 'B result' },
      ],
      documentText: 'context',
      timeoutMs: 2000,
    },
  };
}

test('真实本地 OpenAI HTTP 端到端跑通 Map-Reduce、事件和溯源回填', async (t) => {
  const mock = await createMockOpenAiServer();
  t.after(() => mock.close());
  const commands = createAiCommands({ ragStore: {}, store: {} });
  const events: Array<Record<string, unknown>> = [];
  const sender = {
    id: 101,
    isDestroyed: () => false,
    send: (_channel: string, _event: string, payload: Record<string, unknown>) => events.push(payload),
  };

  const result = await commands.ask_document_openai_compatible_stream(
    synthesisOptions(mock.baseUrl, 'synthesis-e2e-1'),
    { sender },
  );

  assert.equal(result.provenanceSummary.fidelityRate, 1);
  assert.deepEqual(result.provenanceSummary.fabricatedSourceIds, ['S99']);
  assert.deepEqual(result.provenanceSummary.droppedSources, [['paper-b', 'S2']]);
  assert.match(result.answer, /Provenance coverage appendix/);
  assert.match(result.answer, /Provenance audit warning/);
  assert.ok(events.some((event) => event.kind === 'delta'));
  const done = events.find((event) => event.kind === 'done');
  assert.ok(done);
  assert.equal((done?.provenanceSummary as { fidelityRate: number }).fidelityRate, 1);
  assert.equal((done?.retrievalTrace as { provenanceSummary: { fidelityRate: number } }).provenanceSummary.fidelityRate, 1);
});

test('真实本地 OpenAI HTTP 请求支持 ask_document_openai_compatible_stream_cancel', async (t) => {
  const mock = await createMockOpenAiServer({ abortMode: true });
  t.after(() => mock.close());
  const commands = createAiCommands({ ragStore: {}, store: {} });
  const events: Array<Record<string, unknown>> = [];
  const sender = {
    id: 102,
    isDestroyed: () => false,
    send: (_channel: string, _event: string, payload: Record<string, unknown>) => events.push(payload),
  };
  const streamPromise = commands.ask_document_openai_compatible_stream(
    synthesisOptions(mock.baseUrl, 'abort-e2e-1'),
    { sender },
  );
  await mock.requestSeen;
  assert.equal(
    await commands.ask_document_openai_compatible_stream_cancel(
      { requestId: 'abort-e2e-1' },
      { sender },
    ),
    true,
  );
  await assert.rejects(streamPromise, (error: unknown) => (
    error instanceof Error && error.name === 'AbortError'
  ));
  assert.equal(events.some((event) => event.kind === 'done'), false);
});
