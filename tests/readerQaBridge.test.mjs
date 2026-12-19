import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { build, stop as stopEsbuild } from 'esbuild';

test.after(stopEsbuild);

const require = createRequire(import.meta.url);
const { createAiCommands } = require('../electron/backend/aiCommands.cjs');
const bundle = await build({
  entryPoints: ['src/services/qa.ts'], bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent',
});
const compiled = { exports: {} };
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, compiled, compiled.exports);
const { askDocumentOpenAICompatibleStream } = compiled.exports;

test('reader QA abort travels through the bridge and ignores other request events', async () => {
  const previousWindow = globalThis.window;
  const previousFetch = globalThis.fetch;
  const commands = createAiCommands({});
  const controller = new AbortController();
  const deltas = [];
  let eventHandler;
  /** @type {AbortSignal | undefined} */
  let requestSignal;
  let requestId;
  let unlistened = false;
  const sender = { id: 42, send(_channel, event, payload) { eventHandler?.({ event, payload }); } };
  globalThis.window = /** @type {any} */ ({ paperquay: {
    async listen(_event, handler) {
      eventHandler = handler;
      return () => { unlistened = true; eventHandler = undefined; };
    },
    invoke(command, args) {
      if (command === 'ask_document_openai_compatible_stream') requestId = args.requestId;
      return commands[command](args, { sender });
    },
  } });
  globalThis.fetch = async (_url, options) => {
    requestSignal = options.signal;
    return new Promise((_resolve, reject) => {
      requestSignal.addEventListener('abort', () => reject(new DOMException('Cancelled', 'AbortError')), { once: true });
    });
  };
  try {
    const pending = askDocumentOpenAICompatibleStream({
      baseUrl: 'https://example.test/v1', apiKey: 'key', model: 'model', title: 'Paper', messages: [],
    }, { onDelta: (_delta, text) => deltas.push(text) }, controller.signal);
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(requestSignal);
    sender.send('paperquay:event', 'paperquay://qa-stream', { requestId: 'other', kind: 'delta', text: 'wrong' });
    sender.send('paperquay:event', 'paperquay://qa-stream', { requestId, kind: 'delta', text: 'right' });
    assert.deepEqual(deltas, ['right']);
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(requestSignal.aborted, true);
    assert.equal(unlistened, true);
    assert.equal(await commands.ask_document_openai_compatible_stream_cancel({ requestId }, { sender }), false);
  } finally {
    globalThis.window = previousWindow;
    globalThis.fetch = previousFetch;
  }
});

test('reader QA keeps the completed answer when stream events arrive after IPC completion', async () => {
  const previousWindow = globalThis.window;
  const previousFetch = globalThis.fetch;
  const commands = createAiCommands({});
  let listener;
  const lateEvents = [];
  const sender = { id: 43, send(_channel, event, payload) { lateEvents.push({ event, payload }); } };
  globalThis.window = /** @type {any} */ ({ paperquay: {
    async listen(_event, handler) {
      listener = handler;
      return () => { listener = undefined; };
    },
    invoke(command, args) {
      assert.equal(command, 'ask_document_openai_compatible_stream');
      return commands[command](args, { sender });
    },
  } });
  globalThis.fetch = async () => new Response(
    'data: {"choices":[{"delta":{"content":"Answer"}}]}\n\ndata: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  );
  try {
    const answer = await askDocumentOpenAICompatibleStream({
      baseUrl: 'https://example.test/v1', apiKey: 'key', model: 'model', title: 'Paper', messages: [],
    });
    assert.ok(lateEvents.some((event) => event.payload.kind === 'delta'));
    lateEvents.forEach((event) => listener?.(event));
    assert.equal(answer, 'Answer');
  } finally {
    globalThis.window = previousWindow;
    globalThis.fetch = previousFetch;
  }
});

test('reader QA reports an empty model stream instead of leaving a blank answer', async () => {
  const previousFetch = globalThis.fetch;
  const commands = createAiCommands({});
  globalThis.fetch = async () => new Response('data: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  });
  try {
    await assert.rejects(commands.ask_document_openai_compatible_stream({
      requestId: 'empty', options: { baseUrl: 'https://example.test/v1', apiKey: 'key', model: 'model', title: 'Paper', messages: [] },
    }, { sender: { id: 44, send() {} } }), /模型未返回可用的问答内容/);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('reader QA bridge forwards adaptive retrieval events and uses returned metadata before resolving', async () => {
  const previousWindow = globalThis.window;
  const previousFetch = globalThis.fetch;
  const citations = [{ id: 'e1', label: 'S1', sourceType: 'mineru-markdown', pageIndex: 0 }];
  const noteCitations = [{ id: 'n1', label: 'N1', sourceType: 'note', pageIndex: null }];
  const retrievalTrace = {
    mode: 'adaptive',
    roundsUsed: 2,
    maxRounds: 4,
    toolCallCount: 1,
    totalEvidenceCount: 1,
    totalDurationMs: 25,
    steps: [],
    roundNotes: [],
  };
  const step = {
    id: 'call-1', round: 1, tool: 'search_evidence', status: 'done',
    hitCount: 1, newCitationIds: ['S1'], durationMs: 10,
  };
  const events = [];
  const handlers = {};
  globalThis.window = /** @type {any} */ ({ paperquay: {
    async listen(_event, handler) {
      handlers.listener = handler;
      return () => { handlers.listener = undefined; };
    },
    async invoke(command, args) {
      if (command === 'ask_document_openai_compatible_stream') {
        const send = (payload) => handlers.listener?.({ event: 'paperquay://qa-stream', payload: { requestId: args.requestId, ...payload } });
        send({ kind: 'round_start', round: 1, maxRounds: 4 });
        send({ kind: 'tool_step', step });
        assert.equal(args.options.researchSkillId, 'forensic-audit');
        send({ kind: 'citations_snapshot', citations, noteCitations });
        send({ kind: 'draft_text_to_step', round: 1, text: 'provisional text' });
        send({ kind: 'delta', text: 'Final answer [S1].' });
        return { answer: 'Final answer [S1].', finalCitations: citations, noteCitations, retrievalTrace, fallbackReason: 'tools-unsupported' };
      }
      return undefined;
    },
  } });
  try {
    const answer = await askDocumentOpenAICompatibleStream({
      baseUrl: 'https://example.test/v1', apiKey: 'key', model: 'model', title: 'Paper', messages: [], researchSkillId: 'forensic-audit',
    }, {
      onRoundStart: (...values) => events.push(['round_start', ...values]),
      onToolStep: (value) => events.push(['tool_step', value]),
      onCitationsSnapshot: (value) => events.push(['citations_snapshot', value]),
      onDraftTextToStep: (...values) => events.push(['draft_text_to_step', ...values]),
      onDelta: (_delta, value) => events.push(['delta', value]),
      onRetrievalDone: (value) => events.push(['done', value]),
    });
    assert.equal(answer, 'Final answer [S1].');
    assert.deepEqual(events.map(([kind]) => kind), [
      'round_start', 'tool_step', 'citations_snapshot', 'draft_text_to_step', 'delta', 'done',
    ]);
    assert.equal(events[0][1], 1);
    assert.equal(events[1][1].tool, 'search_evidence');
    assert.equal(events[2][1][0].label, 'S1');
    assert.equal(events[2][1][1].label, 'N1');
    assert.equal(events[3][2], 'provisional text');
    assert.equal(events[5][1].fallbackReason, 'tools-unsupported');
    assert.equal(events[5][1].retrievalTrace.roundsUsed, 2);
    assert.equal(events[5][1].finalCitations[1].label, 'N1');
  } finally {
    globalThis.window = previousWindow;
    globalThis.fetch = previousFetch;
  }
});

test('B2: draft_text_to_step resets accumulated answer buffer so round 2 deltas and done have zero round-1 residue', async () => {
  const previousWindow = globalThis.window;
  const fullTexts = [];
  let doneText = '';
  const handlers = {};
  globalThis.window = /** @type {any} */ ({ paperquay: {
    async listen(_event, handler) {
      handlers.listener = handler;
      return () => { handlers.listener = undefined; };
    },
    async invoke(command, args) {
      if (command === 'ask_document_openai_compatible_stream') {
        const send = (payload) => handlers.listener?.({ event: 'paperquay://qa-stream', payload: { requestId: args.requestId, ...payload } });
        send({ kind: 'delta', text: 'Round 1 provisional draft ' });
        send({ kind: 'draft_text_to_step', round: 1, text: 'Round 1 provisional draft ' });
        send({ kind: 'delta', text: 'Round 2 clean ' });
        send({ kind: 'delta', text: 'answer.' });
        send({ kind: 'done' });
        return undefined;
      }
      return undefined;
    },
  } });
  try {
    const finalAnswer = await askDocumentOpenAICompatibleStream({
      baseUrl: 'https://example.test/v1', apiKey: 'key', model: 'model', title: 'Paper', messages: [],
    }, {
      onDelta: (_delta, fullText) => fullTexts.push(fullText),
      onDone: (text) => { doneText = text; },
    });
    assert.deepEqual(fullTexts, [
      'Round 1 provisional draft',
      'Round 2 clean',
      'Round 2 clean answer.',
    ]);
    assert.equal(doneText, 'Round 2 clean answer.');
    assert.equal(finalAnswer, 'Round 2 clean answer.');
  } finally {
    globalThis.window = previousWindow;
  }
});
