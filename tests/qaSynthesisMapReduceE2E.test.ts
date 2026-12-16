import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import {
  buildRagContextText,
  buildSynthesisSources,
  MAX_SYNTHESIS_SOURCE_TEXT_CHARS,
} from '../src/features/reader/readerRag.ts';

const require = createRequire(import.meta.url);
const { createAiCommands } = require('../electron/backend/aiCommands.cjs');

interface CapturedRequest {
  stream: boolean;
  messages: Array<{ role: string; content: string }>;
  raw: Record<string, unknown>;
}

async function createCapturingOpenAiServer(
  handler: (req: CapturedRequest, index: number) => {
    sseChunks?: string[];
    content?: string;
  },
) {
  const requests: CapturedRequest[] = [];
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
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
    const captured: CapturedRequest = {
      stream: Boolean(body.stream),
      messages: Array.isArray(body.messages) ? (body.messages as Array<{ role: string; content: string }>) : [],
      raw: body,
    };
    const index = requests.length;
    requests.push(captured);

    const reply = handler(captured, index);
    if (reply.sseChunks) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      for (const delta of reply.sseChunks) {
        response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: delta } }] })}\n\n`);
      }
      response.write('data: [DONE]\n\n');
      response.end();
      return;
    }

    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({
      choices: [{ message: { content: reply.content ?? '' } }],
    }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('mock server did not bind to an address');
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function makeSender(id: number) {
  const events: Array<Record<string, unknown>> = [];
  return {
    events,
    sender: {
      id,
      isDestroyed: () => false,
      send: (_channel: string, _event: string, payload: Record<string, unknown>) => events.push(payload),
    },
  };
}

test('E2E: real buildCitation ({ id: "cite:N", label: "N" }) runs full Map-Reduce without payload duplication and passes full chunk text past 480 chars', async (t) => {
  const paperATail = 'KEY_FINDING_A_AT_CHAR_750_LIFT_TO_DRAG_18_POINT_4';
  const paperBTail = 'KEY_FINDING_B_AT_CHAR_820_NOISE_DROP_4_POINT_2_DB';
  const paperAText = `${'Paper A rotor aerodynamics methodology and hover setup details. '.repeat(12)}${paperATail}`;
  const paperBText = `${'Paper B aeroacoustics wind-tunnel measurement and cruise setup. '.repeat(12)}${paperBTail} ${'Additional long appendix measurements. '.repeat(50)}`;
  assert.ok(paperAText.length > 700);
  assert.ok(paperBText.length > MAX_SYNTHESIS_SOURCE_TEXT_CHARS);

  const ragContext = buildRagContextText({
    results: [
      {
        documentKey: 'native-library:paper-a',
        chunkId: 'chunk-a-1',
        sourceType: 'mineru-markdown',
        pageIndex: 2,
        blockId: 'block-a-1',
        text: paperAText,
        score: 0.12,
      },
      {
        documentKey: 'native-library:paper-b',
        chunkId: 'chunk-b-1',
        sourceType: 'mineru-markdown',
        pageIndex: 4,
        blockId: 'block-b-1',
        text: paperBText,
        score: 0.15,
      },
    ],
    topK: 6,
    mineruBlocks: [],
    preparedSources: [],
    includePaperHeader: true,
    paperLookup: (result) =>
      result.documentKey === 'native-library:paper-a'
        ? { documentKey: result.documentKey, paperId: 'paper-a', paperTitle: 'Hover Aerodynamics Study' }
        : { documentKey: result.documentKey, paperId: 'paper-b', paperTitle: 'Cruise Noise Study' },
  });

  // Confirm buildCitation produced real cite:1 / cite:2 with 480-char previews missing the tail findings.
  assert.deepEqual(
    ragContext.citations.map((c) => ({ id: c.id, label: c.label })),
    [
      { id: 'cite:1', label: '1' },
      { id: 'cite:2', label: '2' },
    ],
  );
  assert.equal(ragContext.citations[0].previewText?.includes(paperATail), false);
  assert.equal(ragContext.citations[1].previewText?.includes(paperBTail), false);

  const synthesisSources = buildSynthesisSources({
    citations: ragContext.citations,
    retrievals: ragContext.retrievals,
    documentText: ragContext.documentText,
  });

  const mock = await createCapturingOpenAiServer((_req, index) => {
    if (index === 0) {
      return {
        content: JSON.stringify({
          papers: [
            {
              paperId: 'paper-a',
              paperTitle: 'Hover Aerodynamics Study',
              claims: [
                {
                  dimension: 'results',
                  statement: `Hover lift-to-drag reached 18.4 (${paperATail})`,
                  sourceIds: ['S1'],
                },
              ],
            },
            {
              paperId: 'paper-b',
              paperTitle: 'Cruise Noise Study',
              claims: [
                {
                  dimension: 'results',
                  statement: `Cruise noise dropped 4.2 dB (${paperBTail})`,
                  sourceIds: ['S2'],
                },
              ],
            },
          ],
        }),
      };
    }
    return {
      content: 'Hover Aerodynamics Study reports L/D = 18.4 [S1], whereas Cruise Noise Study achieves a 4.2 dB reduction [S2].',
    };
  });
  t.after(() => mock.close());

  const commands = createAiCommands({ ragStore: {}, store: {} });
  const { sender, events } = makeSender(201);

  const result = await commands.ask_document_openai_compatible_stream(
    {
      requestId: 'e2e-real-citations',
      options: {
        baseUrl: mock.baseUrl,
        apiKey: 'test-key',
        model: 'mock-model',
        apiMode: 'chat',
        synthesisMapReduce: true,
        question: 'Compare hover aerodynamics and cruise noise across both papers.',
        responseLanguage: 'English',
        synthesisSources,
        documentText: ragContext.documentText,
        timeoutMs: 2000,
      },
    },
    { sender },
  );

  // Exactly 1 Map request + 1 Reduce request (both non-streaming).
  assert.equal(mock.requests.length, 2);
  const [mapReq, reduceReq] = mock.requests;
  assert.equal(mapReq.stream, false);
  assert.equal(reduceReq.stream, false);

  // Map: system prompt contains ONLY rules/schema; user message holds JSON payload with full text past 480 chars.
  const mapSystem = mapReq.messages.find((m) => m.role === 'system')?.content ?? '';
  const mapUser = mapReq.messages.find((m) => m.role === 'user')?.content ?? '';
  assert.equal(mapSystem.includes(paperATail), false, 'Map system prompt must not duplicate source text');
  assert.equal(mapSystem.includes('Hover Aerodynamics Study'), false, 'Map system prompt must not serialize paper data');
  assert.equal(mapUser.includes(paperATail), true, 'Map user payload must include full chunk text beyond 480 chars');
  assert.equal(mapUser.includes(paperBTail), true, 'Map user payload must include Paper B full chunk text beyond 480 chars');
  const mapPayload = JSON.parse(mapUser) as Array<{
    paperId: string;
    sources: Array<{ sourceId: string; text: string; previewText?: string }>;
  }>;
  assert.deepEqual(
    mapPayload.map((p) => ({ paperId: p.paperId, ids: p.sources.map((s) => s.sourceId) })),
    [
      { paperId: 'paper-a', ids: ['S1'] },
      { paperId: 'paper-b', ids: ['S2'] },
    ],
  );
  for (const paper of mapPayload) {
    for (const source of paper.sources) {
      assert.ok(source.text.length > 480);
      assert.ok(source.text.length <= MAX_SYNTHESIS_SOURCE_TEXT_CHARS);
      assert.equal('previewText' in source, false);
    }
  }

  // Reduce: system prompt contains ONLY rules/schema; user message carries papers + sourceRegistry once.
  const reduceSystem = reduceReq.messages.find((m) => m.role === 'system')?.content ?? '';
  const reduceUser = reduceReq.messages.find((m) => m.role === 'user')?.content ?? '';
  assert.equal(reduceSystem.includes(paperATail), false, 'Reduce system prompt must not duplicate mapRecords JSON');
  assert.equal(reduceSystem.includes('Hover Aerodynamics Study'), false, 'Reduce system prompt must not serialize paper data');
  const reducePayload = JSON.parse(reduceUser) as {
    papers: Array<{ paperId: string }>;
    sourceRegistry: Array<{ paperId: string; sourceId: string }>;
  };
  assert.deepEqual(
    reducePayload.sourceRegistry.map((entry) => [entry.paperId, entry.sourceId]),
    [
      ['paper-a', 'S1'],
      ['paper-b', 'S2'],
    ],
  );

  // Result & streamed events preserve full provenance and clean finalCitations without transient text blob.
  assert.equal(result.retrievalTrace.stopReason, 'synthesis-map-reduce');
  assert.equal(result.provenanceSummary.totalMapSources, 2);
  assert.equal(result.provenanceSummary.preservedCount, 2);
  assert.equal(result.provenanceSummary.fidelityRate, 1);
  assert.deepEqual(result.provenanceSummary.droppedSources, []);
  assert.deepEqual(result.provenanceSummary.fabricatedSourceIds, []);
  assert.equal(result.finalCitations.length, 2);
  assert.equal('text' in result.finalCitations[0], false);
  const doneEvent = events.find((e) => e.kind === 'done');
  assert.ok(doneEvent);
  assert.equal((doneEvent?.provenanceSummary as { totalMapSources: number }).totalMapSources, 2);
});

test('E2E: unmatched synthesisSources returns null from Map-Reduce and falls back to standard streaming QA without fake fidelityRate', async (t) => {
  const mock = await createCapturingOpenAiServer((req) => {
    assert.equal(req.stream, true, 'Unmatched sources must fall back directly to streaming QA without calling Map or Reduce');
    return { sseChunks: ['Fallback ', 'standard answer'] };
  });
  t.after(() => mock.close());

  const commands = createAiCommands({ ragStore: {}, store: {} });
  const { sender, events } = makeSender(202);

  const answer = await commands.ask_document_openai_compatible_stream(
    {
      requestId: 'e2e-unmatched-fallback',
      options: {
        baseUrl: mock.baseUrl,
        apiKey: 'test-key',
        model: 'mock-model',
        apiMode: 'chat',
        synthesisMapReduce: true,
        question: 'Synthesize papers',
        responseLanguage: 'English',
        synthesisSources: [
          { id: 'note-cite:1', label: 'N1', sourceType: 'note', paperId: 'paper-a', previewText: 'Note A' },
          { id: 'invalid-ref', label: 'Ref', paperId: 'paper-b', previewText: 'Invalid B' },
        ],
        documentText: 'Fallback document context',
        messages: [{ role: 'user', content: 'Synthesize papers' }],
        timeoutMs: 2000,
      },
    },
    { sender },
  );

  assert.equal(mock.requests.length, 1);
  assert.equal(answer, 'Fallback standard answer');
  const doneEvent = events.find((e) => e.kind === 'done');
  assert.ok(doneEvent);
  assert.equal(doneEvent?.provenanceSummary, undefined);
  assert.equal(doneEvent?.retrievalTrace, undefined);
});

test('E2E: empty Map stage output skips Reduce and falls back to standard streaming QA instead of reporting fidelityRate 1', async (t) => {
  const mock = await createCapturingOpenAiServer((req, index) => {
    if (index === 0) {
      assert.equal(req.stream, false);
      // Map returns only invalid/fabricated IDs so validated mapRecords is empty.
      return {
        content: JSON.stringify({
          papers: [
            {
              paperId: 'paper-a',
              paperTitle: 'Paper A',
              claims: [{ dimension: 'results', statement: 'Unverified', sourceIds: ['S99'] }],
            },
          ],
        }),
      };
    }
    // Second request must be the streaming fallback, NEVER a non-streaming Reduce call.
    assert.equal(req.stream, true, 'Empty Map records must fall back to streaming QA instead of running Reduce');
    return { sseChunks: ['Recovered via fallback'] };
  });
  t.after(() => mock.close());

  const commands = createAiCommands({ ragStore: {}, store: {} });
  const { sender, events } = makeSender(203);

  const answer = await commands.ask_document_openai_compatible_stream(
    {
      requestId: 'e2e-empty-map-fallback',
      options: {
        baseUrl: mock.baseUrl,
        apiKey: 'test-key',
        model: 'mock-model',
        apiMode: 'chat',
        synthesisMapReduce: true,
        question: 'Compare papers',
        responseLanguage: 'English',
        synthesisSources: [
          { id: 'cite:1', label: '1', paperId: 'paper-a', paperTitle: 'Paper A', text: 'Paper A body' },
          { id: 'cite:2', label: '2', paperId: 'paper-b', paperTitle: 'Paper B', text: 'Paper B body' },
        ],
        documentText: 'Fallback document context',
        messages: [{ role: 'user', content: 'Compare papers' }],
        timeoutMs: 2000,
      },
    },
    { sender },
  );

  assert.equal(mock.requests.length, 2);
  assert.equal(mock.requests[0].stream, false);
  assert.equal(mock.requests[1].stream, true);
  assert.equal(answer, 'Recovered via fallback');
  const doneEvent = events.find((e) => e.kind === 'done');
  assert.ok(doneEvent);
  assert.equal(doneEvent?.provenanceSummary, undefined);
});
