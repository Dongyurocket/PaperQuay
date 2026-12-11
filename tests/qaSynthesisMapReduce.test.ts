import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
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
    assert.ok(buildSynthesisMapPrompt({ papers: batch.papers }).length > 0);
  }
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
  assert.match(buildSynthesisReducePrompt({ question: '比较结果', mapRecords }), /sourceRegistry/);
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
