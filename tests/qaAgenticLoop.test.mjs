import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { runAdaptiveQaLoop, clearToolCapabilityCache, isToolCallingUnsupported, TOOL_CAPABILITY_CACHE_TTL_MS } = require('../electron/backend/qaAgenticLoop.cjs');
const { createAiCommands } = require('../electron/backend/aiCommands.cjs');
const { createEvidenceRegistry } = require('../electron/backend/qaEvidenceRegistry.cjs');
const delta = (content) => ({ choices: [{ index: 0, delta: { content } }] });
const call = (queries) => ({ choices: [{ index: 0, delta: { reasoning_content: 'think', tool_calls: queries.map((query, i) => ({ index: i, id: `c${i}`, type: 'function', function: { name: 'search_evidence', arguments: JSON.stringify({ query }) } })) } }] });
async function server(handler) {
  const requests = [];
  const app = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    const data = JSON.parse(body); requests.push(data);
    await handler(data, res, requests.length);
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = /** @type {import('node:net').AddressInfo} */ (app.address());
  return { requests, baseUrl: `http://127.0.0.1:${addr.port}/v1`, close: () => new Promise((resolve) => { app.closeAllConnections(); app.close(resolve); }) };
}
function send(res, chunks) { res.writeHead(200, { 'content-type': 'text/event-stream' }); for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}\n\n`); res.end('data: [DONE]\n\n'); }
function fixture() {
  const registry = createEvidenceRegistry(); let count = 0;
  return { registry, toolbox: { getToolDefinitions: () => [{ type: 'function', function: { name: 'search_evidence', parameters: { type: 'object' } } }], async execute(_name, args) { count++; const item = registry.register({ documentKey: 'doc', sourceType: 'pdf-text', chunkId: args.query, text: args.query }); return { evidence: item.error ? [] : [{ citationId: item.citationId, alreadySeen: item.alreadySeen }] }; }, close() {} }, get count() { return count; } };
}
async function run(baseUrl, f, extra = {}) { const events = []; const result = await runAdaptiveQaLoop({ options: { baseUrl, model: 'test', messages: [{ role: 'user', content: 'question' }], adaptiveRetrieval: { enabled: true, ...extra } }, streamEvent: (e) => events.push(e), deps: f }); return { result, events }; }

test('one round streams a direct answer', async () => {
  const s = await server((_b, r) => send(r, [delta('answer')]));
  try { const { result } = await run(s.baseUrl, fixture()); assert.equal(result.answer, 'answer'); assert.equal(result.retrievalTrace.stopReason, 'sufficient'); assert.equal(s.requests.length, 1); } finally { await s.close(); }
});
test('parallel evidence and reasoning are returned to chat; draft is reclaimed', async () => {
  const s = await server((_b, r, n) => send(r, n === 1 ? [delta('x'.repeat(85)), call(['one', 'two'])] : [delta('<div>final [S2]</div>')])); const f = fixture();
  try { const { result, events } = await run(s.baseUrl, f); assert.equal(result.answer, '<div>final [S2]</div>'); assert.equal(result.finalCitations.length, 2); assert.equal(f.count, 2); assert.ok(events.some((e) => e.kind === 'draft_text_to_step')); assert.ok(events.some((e) => e.kind === 'citations_snapshot' && e.citations.length === 2)); assert.equal(s.requests[1].messages.find((m) => m.tool_calls).reasoning_content, 'think'); } finally { await s.close(); }
});
test('duplicates and zero-new-evidence stop after two empty rounds', async () => {
  const s = await server((b, r) => send(r, !b.tools ? [delta('final')] : [call(['same'])])); const f = fixture();
  try { const { result } = await run(s.baseUrl, f); assert.equal(f.count, 1); assert.equal(result.retrievalTrace.stopReason, 'no-new-evidence'); assert.equal(result.retrievalTrace.steps.filter((s) => s.status === 'duplicate').length, 2); assert.equal(s.requests.at(-1).tools, undefined); assert.equal(s.requests.at(-1).tool_choice, undefined); } finally { await s.close(); }
});
test('batch and total limits force a final response', async () => {
  const s = await server((b, r) => send(r, !b.tools ? [delta('final')] : [call(['1','2','3','4','5'])])); const f = fixture();
  try { const { result } = await run(s.baseUrl, f, { maxToolCalls: 4 }); assert.equal(f.count, 4); assert.equal(result.retrievalTrace.stopReason, 'max-tool-calls'); assert.ok(result.retrievalTrace.steps.some((x) => x.error === 'BATCH_LIMIT_EXCEEDED')); assert.equal(s.requests.at(-1).tools, undefined); assert.equal(s.requests.at(-1).tool_choice, undefined); } finally { await s.close(); }
});
test('unsupported tools cache fallback and unrelated errors propagate', async () => {
  clearToolCapabilityCache(); const s = await server((b, r) => b.tools ? (r.writeHead(400), r.end('tools not supported')) : send(r, [delta('fallback')]));
  try { assert.equal((await run(s.baseUrl, fixture())).result.fallbackReason, 'tools-unsupported'); assert.equal((await run(s.baseUrl, fixture())).result.retrievalTrace.stopReason, 'fallback-single'); assert.equal(s.requests.length, 3); assert.equal(s.requests[2].tools, undefined); } finally { await s.close(); }
  for (const [status, message] of [[401,'unauthorized'], [429,'rate limit'], [400,'context_length_exceeded']]) { const e = await server((_b,r) => { r.writeHead(status); r.end(message); }); try { await assert.rejects(run(e.baseUrl, fixture()), new RegExp(`HTTP ${status}`)); assert.equal(e.requests.length, 1); } finally { await e.close(); } }
});
test('responses API carries reasoning items to next round', async () => {
  const reason = { type: 'reasoning', id: 'r1', encrypted_content: 'sealed', summary: [] };
  const s = await server((_b,r,n) => send(r, n === 1 ? [{ type: 'response.output_item.done', output_index: 0, item: reason }, { type: 'response.output_item.done', output_index: 1, item: { type:'function_call', id:'f1', call_id:'c1', name:'search_evidence', arguments:'{"query":"one"}' } }] : [{ type: 'response.output_text.delta', delta: 'done' }])); const events = []; const f=fixture();
  try { const result = await runAdaptiveQaLoop({ options:{ baseUrl:s.baseUrl, model:'test', apiMode:'responses', messages:[{role:'user',content:'q'}], adaptiveRetrieval:{enabled:true} }, deps:f, streamEvent:e=>events.push(e) }); assert.equal(result.answer,'done'); assert.ok(s.requests[1].input.some((x) => x.type === 'reasoning' && x.id === 'r1')); } finally { await s.close(); }
});
test('real IPC cancellation aborts stream and clears controller', async () => {
  const s = await server((_b,r) => { r.writeHead(200, { 'content-type':'text/event-stream' }); r.write(`data: ${JSON.stringify(delta('start'))}\n\n`); });
  const commands = createAiCommands({}); const event = { sender: { id: 55, send() {}, isDestroyed: () => false } }; const options = { baseUrl: s.baseUrl, model:'test', messages:[{role:'user',content:'q'}], adaptiveRetrieval:{enabled:true} };
  try { const pending = commands.ask_document_openai_compatible_stream({ requestId:'cancel', options },event); while (!s.requests.length) await new Promise(r=>setTimeout(r,10)); assert.equal(await commands.ask_document_openai_compatible_stream_cancel({ requestId:'cancel' },event),true); await assert.rejects(pending); assert.equal(await commands.ask_document_openai_compatible_stream_cancel({ requestId:'cancel' },event),false); } finally { await s.close(); }
});
test('round and evidence budgets force plain-text synthesis without exceeding maxRounds', async () => {
  for (const budget of [false,true]) {
    const s = await server((b,r) => send(r,!b.tools ? [delta('done')] : [call([String(Math.random())])]));
    const f = fixture(); if (budget) { f.registry = createEvidenceRegistry({maxEvidenceTokens: 0}); f.toolbox.execute = /** @type {any} */ (async () => ({error:'EVIDENCE_BUDGET_EXCEEDED'})); }
    try {
      const { result, events } = await run(s.baseUrl, f, { maxRounds: 2 });
      assert.equal(result.retrievalTrace.stopReason, budget ? 'evidence-budget' : 'max-rounds');
      assert.ok(result.retrievalTrace.roundsUsed <= 2);
      assert.equal(s.requests.at(-1).tools, undefined);
      assert.equal(s.requests.at(-1).tool_choice, undefined);
      const roundStarts = events.filter((e) => e.kind === 'round_start');
      assert.ok(roundStarts.every((e) => e.round <= 2), `round_start exceeded maxRounds: ${JSON.stringify(roundStarts)}`);
      assert.equal(roundStarts.at(-1).phase, 'synthesizing');
    } finally { await s.close(); }
  }
});
test('seed citations are sent before round start and adaptive prompt is opt-in', async () => {
  const { buildMarkdownQaPrompt, buildHtmlVisualQaPrompt } = require('../electron/backend/prompts/qaPrompt.cjs');
  for (const prompt of [buildMarkdownQaPrompt,buildHtmlVisualQaPrompt]) { assert.ok(!prompt({}).includes('Adaptive retrieval rules')); assert.ok(prompt({adaptiveRetrieval:{enabled:true}}).includes('Adaptive retrieval rules')); }
  const s = await server((_b,r) => send(r,[delta('done')])); const f = fixture(); f.registry.register({documentKey:'doc',sourceType:'pdf-text',chunkId:'seed',text:'seed'});
  try { const {events} = await run(s.baseUrl,f); assert.equal(events[0].kind,'citations_snapshot'); assert.equal(events[1].kind,'round_start'); } finally { await s.close(); }
});

test('pseudo or empty tool call deltas never swallow buffered answer text', async () => {
  const s = await server((_b, r) => send(r, [
    delta('Hello '),
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: '', arguments: '' } }] } }] },
    delta('world!'),
  ]));
  try {
    const { result, events } = await run(s.baseUrl, fixture());
    assert.equal(result.answer, 'Hello world!');
    const streamed = events.filter((e) => e.kind === 'delta').map((e) => e.text).join('');
    assert.equal(streamed, 'Hello world!');
  } finally { await s.close(); }
});

test('total timeout throws QA_TOTAL_TIMEOUT while user abort preserves AbortError', async () => {
  const s = await server((_b, r) => {
    r.writeHead(200, { 'content-type': 'text/event-stream' });
    r.write(`data: ${JSON.stringify(delta('slow'))}\n\n`);
  });
  try {
    await assert.rejects(
      runAdaptiveQaLoop({
        options: { baseUrl: s.baseUrl, model: 'test', messages: [{ role: 'user', content: 'q' }], adaptiveRetrieval: { enabled: true } },
        deps: { ...fixture(), totalTimeoutMs: 40 },
      }),
      (/** @type {any} */ error) => error?.name === 'TimeoutError' && error?.code === 'QA_TOTAL_TIMEOUT',
    );

    const userAbort = new AbortController();
    setTimeout(() => userAbort.abort(), 25);
    await assert.rejects(
      runAdaptiveQaLoop({
        options: { baseUrl: s.baseUrl, model: 'test', messages: [{ role: 'user', content: 'q' }], adaptiveRetrieval: { enabled: true } },
        signal: userAbort.signal,
        deps: { ...fixture(), totalTimeoutMs: 5000 },
      }),
      (/** @type {any} */ error) => error?.name === 'AbortError' && error?.code !== 'QA_TOTAL_TIMEOUT',
    );
  } finally { await s.close(); }
});

test('unsupported endpoint cache expires after TTL and downgrade does not duplicate round_start', async () => {
  clearToolCapabilityCache();
  let clock = 1_000_000;
  let allowTools = false;
  const s = await server((b, r) => (b.tools && !allowTools) ? (r.writeHead(400), r.end('tools not supported')) : send(r, [delta('ok')]));
  const baseOptions = { baseUrl: s.baseUrl, model: 'ttl-test', messages: [{ role: 'user', content: 'q' }], adaptiveRetrieval: { enabled: true } };
  try {
    const events1 = [];
    const res1 = await runAdaptiveQaLoop({ options: baseOptions, streamEvent: (e) => events1.push(e), deps: { ...fixture(), now: () => clock } });
    assert.equal(res1.fallbackReason, 'tools-unsupported');
    assert.equal(events1.filter((e) => e.kind === 'round_start' && e.round === 1).length, 1);
    assert.equal(isToolCallingUnsupported(baseOptions, clock + 60_000), true);

    clock += TOOL_CAPABILITY_CACHE_TTL_MS + 1;
    assert.equal(isToolCallingUnsupported(baseOptions, clock), false);
    allowTools = true;
    const res2 = await runAdaptiveQaLoop({ options: baseOptions, deps: { ...fixture(), now: () => clock } });
    assert.equal(res2.fallbackReason, undefined);
    assert.ok(Array.isArray(s.requests.at(-1).tools));
  } finally {
    clearToolCapabilityCache();
    await s.close();
  }
});

test('fallbackMessages is built lazily only when fallback is active', async () => {
  clearToolCapabilityCache();
  let buildCalls = 0;
  const buildQaMessages = () => {
    buildCalls += 1;
    return [{ role: 'user', content: 'fallback prompt' }];
  };
  const s = await server((_b, r, n) => send(r, n === 1 ? [call(['q1'])] : [delta('done')]));
  try {
    const res = await runAdaptiveQaLoop({
      options: { baseUrl: s.baseUrl, model: 'lazy-test', adaptiveRetrieval: { enabled: true } },
      deps: { ...fixture(), messages: [{ role: 'user', content: 'adaptive prompt' }], buildQaMessages },
    });
    assert.equal(res.answer, 'done');
    assert.equal(buildCalls, 0);
  } finally { await s.close(); }
});

test('Batch 4 figure vision image attachment and notes citations flow through runAdaptiveQaLoop', async () => {
  clearToolCapabilityCache();
  const seenRequests = [];
  const s = await server((body, res, n) => {
    seenRequests.push(body);
    if (n === 1) {
      return send(res, [{
        choices: [{
          index: 0,
          delta: {
            tool_calls: [
              { index: 0, id: 'fig-1', type: 'function', function: { name: 'read_paper_figure', arguments: JSON.stringify({ blockId: 'page-2-block-1', includeImage: true }) } },
              { index: 1, id: 'note-1', type: 'function', function: { name: 'search_notes_and_annotations', arguments: JSON.stringify({ query: 'thrust' }) } },
            ],
          },
        }],
      }]);
    }
    return send(res, [delta('Figure [S1] and user note [N1] confirm the hover thrust gain.')]);
  });
  try {
    const result = await runAdaptiveQaLoop({
      options: {
        baseUrl: s.baseUrl,
        model: 'vision-test',
        supportsVision: true,
        documentKey: 'native-library:paper-1',
        messages: [{ role: 'user', content: 'Inspect Figure 1 and my notes' }],
        adaptiveRetrieval: {
          enabled: true,
          scopeMode: 'current',
          currentDocumentKey: 'native-library:paper-1',
          figureSnapshot: [
            { blockId: 'page-2-block-1', pageNumber: 2, type: 'image', evidenceKind: 'image', caption: 'Fig 1: Thrust curve', imageAvailable: true, mimeType: 'image/png', base64: 'iVBORw0KGgo=' },
          ],
          notesSnapshot: [
            { id: 'note-1', paperId: 'native-library:paper-1', type: 'standalone', title: 'Thrust note', content: 'Observed +12% thrust gain in hover' },
          ],
        },
      },
    });
    assert.match(result.answer, /\[S1\]/);
    assert.equal(result.finalCitations.length, 1);
    assert.equal(result.finalCitations[0].evidenceKind, 'image');
    assert.equal(result.noteCitations?.length, 1);
    assert.equal(result.noteCitations[0].citationId, 'N1');
    const secondReqMessages = seenRequests[1].messages;
    const visionUserMsg = secondReqMessages.find((m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url'));
    assert.ok(visionUserMsg, 'vision model must receive synthetic user message with image_url attachment');
  } finally { await s.close(); }
});

test('S2: renderer adaptiveRetrieval cannot override trusted main-process context or excludedRagKeys', async () => {
  clearToolCapabilityCache();
  let realExcludedCalled = 0;
  let fakeExcludedCalled = 0;
  let ragRequests = [];
  const s = await server((body, res, n) => {
    if (n === 1) {
      return send(res, [{
        choices: [{
          index: 0,
          delta: {
            tool_calls: [{
              index: 0,
              id: 'call-s2',
              type: 'function',
              function: {
                name: 'search_evidence',
                arguments: JSON.stringify({ query: 'secret-disabled-paper' }),
              },
            }],
          },
        }],
      }]);
    }
    return send(res, [delta('Final answer with no excluded paper leaked.')]);
  });

  try {
    const result = await runAdaptiveQaLoop({
      options: {
        baseUrl: s.baseUrl,
        model: 's2-test',
        messages: [{ role: 'user', content: 'Search library' }],
        adaptiveRetrieval: {
          enabled: true,
          scopeMode: 'library',
          // Malicious renderer-injected overrides attempting to bypass RAG exclusions and poison appPaths/store
          excludedRagKeys: () => {
            fakeExcludedCalled += 1;
            return new Set();
          },
          appPaths: { dataDir: '\\\\evil\\share' },
          store: null,
          ragStore: {
            retrieveKeywordChunks() {
              throw new Error('Injected fake ragStore must never be called');
            },
          },
        },
      },
      context: {
        appPaths: {},
        excludedRagKeys: () => {
          realExcludedCalled += 1;
          return new Set(['paper-disabled']);
        },
        ragStore: {
          retrieveKeywordChunks(request) {
            ragRequests.push(request);
            return [
              {
                documentKey: 'paper-disabled',
                sourceType: 'pdf-text',
                chunkId: 'c1',
                text: 'Disabled paper text that must stay hidden',
                pageIndex: 1,
                score: 0.99,
              },
              {
                documentKey: 'paper-allowed',
                sourceType: 'pdf-text',
                chunkId: 'c2',
                text: 'Allowed paper text',
                pageIndex: 2,
                score: 0.9,
              },
            ];
          },
        },
      },
    });

    assert.equal(fakeExcludedCalled, 0, 'renderer-injected excludedRagKeys must be ignored');
    assert.ok(realExcludedCalled >= 1, 'trusted main-process excludedRagKeys must be invoked');
    assert.equal(ragRequests.length, 1);
    assert.ok(
      ragRequests[0].excludedDocumentKeys?.includes('paper-disabled'),
      'trusted rag_enabled=0 exclusion must reach ragStore',
    );
    assert.equal(
      result.finalCitations.some((c) => c.documentKey === 'paper-disabled'),
      false,
      'excluded paper must never appear in final citations',
    );
    assert.equal(
      result.finalCitations.some((c) => c.documentKey === 'paper-allowed'),
      true,
    );
  } finally {
    await s.close();
  }
});

test('A6: sender destroyed aborts silent QA stream, translate_text, and translate_blocks and cleans up listeners', async () => {
  const { EventEmitter } = await import('node:events');
  const s = await server((_b, _r) => {
    // Keep HTTP connection open silently (simulating long TTFT / slow upstream).
  });
  const commands = createAiCommands({});

  const makeSender = (id) => {
    const emitter = new EventEmitter();
    let destroyed = false;
    return Object.assign(emitter, {
      id,
      send() {},
      isDestroyed: () => destroyed,
      triggerDestroy() {
        destroyed = true;
        emitter.emit('destroyed');
      },
    });
  };

  try {
    // 1. QA stream waiting silently for TTFT
    const qaSender = makeSender(901);
    const qaPending = commands.ask_document_openai_compatible_stream(
      { requestId: 'a6-qa', options: { baseUrl: s.baseUrl, model: 'test', messages: [{ role: 'user', content: 'q' }] } },
      { sender: qaSender },
    );
    while (s.requests.length < 1) await new Promise((r) => setTimeout(r, 10));
    assert.equal(qaSender.listenerCount('destroyed'), 1);
    qaSender.triggerDestroy();
    await assert.rejects(qaPending);
    assert.equal(qaSender.listenerCount('destroyed'), 0, 'QA stream must remove destroyed listener in finally');

    // 2. translate_text_openai_compatible
    const textSender = makeSender(902);
    const textPending = commands.translate_text_openai_compatible(
      { options: { baseUrl: s.baseUrl, model: 'test', text: 'Hello world', requestId: 'a6-text' } },
      { sender: textSender },
    );
    while (s.requests.length < 2) await new Promise((r) => setTimeout(r, 10));
    assert.equal(textSender.listenerCount('destroyed'), 1);
    textSender.triggerDestroy();
    await assert.rejects(textPending, /cancelled|aborted|已取消/i);
    assert.equal(textSender.listenerCount('destroyed'), 0, 'translate_text must remove destroyed listener in finally');

    // 3. translate_blocks_openai_compatible
    const blocksSender = makeSender(903);
    const blocksPending = commands.translate_blocks_openai_compatible(
      {
        options: {
          baseUrl: s.baseUrl,
          model: 'test',
          requestId: 'a6-blocks',
          blocks: [{ blockId: 'b1', text: 'Paragraph one' }],
        },
      },
      { sender: blocksSender },
    );
    while (s.requests.length < 3) await new Promise((r) => setTimeout(r, 10));
    assert.equal(blocksSender.listenerCount('destroyed'), 1);
    blocksSender.triggerDestroy();
    await assert.rejects(blocksPending, /cancelled|aborted|已取消/i);
    assert.equal(blocksSender.listenerCount('destroyed'), 0, 'translate_blocks must remove destroyed listener in finally');
  } finally {
    await s.close();
  }
});
