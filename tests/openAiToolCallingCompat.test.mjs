import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { messagesToChatCompletionsMessages: chat, messagesToResponseInput: responses,
  mergeOpenAiStreamChunks: merge, pickToolCalls, readOpenAiStreamResponse,
  shouldDowngradeToolCalling } = require('../electron/backend/utils.cjs');

const call = { name: 'search', arguments: { q: 'test' } };
const chatChunk = (tool) => ({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, ...tool }] } }] });
const sse = (chunks) => new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join(''), { status: 200 });

test('assistant tool calls preserve reasoning and extra content only on tool messages', () => {
  const signature = { google: { thought_signature: 'abc' } };
  /** @type {any[]} */
  const result = chat([{ role: 'assistant', content: '', reasoningContent: '  reasoning  ', extraContent: signature,
    toolCalls: [{ ...call, extra_content: signature }] },
    { role: 'assistant', content: 'history', reasoning_content: 'old', extraContent: signature },
    { role: 'assistant', toolCalls: [call], reasoning_content: '' }]);
  assert.equal(result[0].reasoning_content, '  reasoning  ');
  assert.deepEqual(result[0].extra_content, signature);
  assert.deepEqual(result[0].tool_calls[0].extra_content, signature);
  assert.equal(result[0].tool_calls[0].id, 'call_synth_0');
  assert.deepEqual(result[1], { role: 'assistant', content: 'history' });
  assert.ok(!('reasoning_content' in result[2]));
  assert.equal((/** @type {any[]} */ (chat([{ role: 'assistant', reasoning_content: 'reason', toolCalls: [call] }])))[0].reasoning_content, 'reason');
});

test('chat fragments join names, ignore repeated full names, and generate unique synthetic IDs across rounds', () => {
  const merged = merge([chatChunk({ function: { name: 'sea', arguments: '{"q":' }, extra_content: { signature: 's' } }),
    chatChunk({ function: { name: 'rch', arguments: '"test"}' } }),
    chatChunk({ function: { name: 'search' } })], 'chat_completions');
  const calls = pickToolCalls(merged);
  assert.match(calls[0].id, /^call_synth_\d+_0$/);
  assert.deepEqual({ ...calls[0], id: 'checked' }, { id: 'checked', type: 'function', name: 'search',
    arguments: { q: 'test' }, rawArguments: '{"q":"test"}', extraContent: { signature: 's' } });
  /** @type {any[]} */
  const next = chat([{ role: 'assistant', toolCalls: calls }, { role: 'tool', toolCallId: calls[0].id, content: 'ok' }]);
  assert.equal(next[0].tool_calls[0].id, next[1].tool_call_id);
  assert.deepEqual(next[0].tool_calls[0].extra_content, { signature: 's' });
  const secondRoundCall = pickToolCalls({ choices: [{ message: { function_call: { name: 'x', arguments: '{}' } } }] })[0];
  assert.match(secondRoundCall.id, /^call_synth_\d+_0$/);
  assert.notEqual(secondRoundCall.id, calls[0].id, 'synthetic IDs must not collide across rounds');
  assert.equal((/** @type {any} */ (responses([{ role: 'assistant', toolCalls: [call] }]).input))[0].call_id, 'call_synth_0');
});

test('responses streams retain reasoning items and merge only function calls', () => {
  const reasoning = { type: 'reasoning', id: 'r1', summary: [], encrypted_content: 'encrypted' };
  const func = { type: 'function_call', id: 'f1', call_id: 'c1', name: 'search', arguments: '' };
  const chunks = [
    { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'r1' } },
    { type: 'response.output_item.done', output_index: 0, item: reasoning },
    { type: 'response.output_item.added', output_index: 1, item: func },
    { type: 'response.function_call_arguments.delta', output_index: 1, item_id: 'f1', delta: '{"q":1}' },
    { type: 'response.output_item.done', output_index: 1, item: { ...func, arguments: '{"q":1}' } },
    { type: 'response.output_item.done', output_index: 2, item: { type: 'message', id: 'm1' } },
  ];
  const result = merge(chunks, 'responses');
  assert.deepEqual(result.output, [reasoning, { ...func, arguments: '{"q":1}' }]);
  const input = /** @type {any[]} */ (responses([{ role: 'assistant', content: 'text', rawReasoningItems: [reasoning, { type: 'message' }], toolCalls: pickToolCalls(result) }]).input);
  assert.deepEqual(input.map((x) => x.type), ['reasoning', 'message', 'function_call']);
  assert.deepEqual(input[0], reasoning);
  const terminal = merge([...chunks, { type: 'response.completed', response: { output: [reasoning, { ...func, arguments: '{}' }] } }], 'responses');
  assert.deepEqual(terminal.output, [reasoning, { ...func, arguments: '{}' }]);
  assert.equal(merge([{ type: 'response.reasoning_summary_text.delta', delta: 'thinking' }], 'responses').output[0].summary[0].text, 'thinking');
});

test('stream callback receives tool deltas in both protocols', async () => {
  const chatEvents = [chatChunk({ function: { name: 'search' } }), chatChunk({ function: { arguments: '{}' } })];
  const seen = [];
  await readOpenAiStreamResponse(sse(chatEvents), { apiMode: 'chat_completions' }, { onToolCallDelta: (delta, chunk) => seen.push([delta, chunk]) });
  assert.equal(seen.length, 2);
  assert.equal(seen[0][0].function.name, 'search');
  assert.deepEqual(seen[0][1], chatEvents[0]);
  const responseEvents = [{ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', name: 'search', call_id: 'c' } },
    { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{}' }];
  const responseSeen = [];
  await readOpenAiStreamResponse(sse(responseEvents), { apiMode: 'responses' }, { onToolCallDelta: (delta) => responseSeen.push(delta) });
  assert.equal(responseSeen.length, 2);
  assert.equal(responseSeen[0].name, 'search');
  assert.equal(responseSeen[1].delta, '{}');
});

test('tool capability downgrade excludes unrelated failures', () => {
  for (const status of [400, 404, 422, 501]) {
    assert.equal(shouldDowngradeToolCalling(status, 'tools is not supported'), true);
    assert.equal(shouldDowngradeToolCalling(status, 'invalid tool_choice'), true);
    for (const message of ['context_length_exceeded tool', 'maximum-context tool', 'max_tokens tool', 'insufficient_quota tool', 'model_not_found tool', 'invalid-model tool', 'api_key tool', 'rate-limit tool', 'balance tool']) {
      assert.equal(shouldDowngradeToolCalling(status, message), false, message);
    }
  }
  assert.equal(shouldDowngradeToolCalling(401, 'Unauthorized tool'), false);
  assert.equal(shouldDowngradeToolCalling(429, 'rate limit tool'), false);
  assert.equal(shouldDowngradeToolCalling(400, 'bad request'), false);
});

test('openAiChat returns unsuccessful streaming response with readable body', async () => {
  const { openAiChat } = require('../electron/backend/utils.cjs');
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response('tools unsupported', { status: 400 });
    const result = await openAiChat({ baseUrl: 'https://example.invalid/v1', model: 'model' }, [], { stream: true, maxRetries: 0 });
    assert.equal(result.status, 400);
    assert.equal(await result.text(), 'tools unsupported');
  } finally {
    globalThis.fetch = original;
  }
});

test('chat streaming merges tool_calls deltas without index or id into the last active tool call', () => {
  const merged = merge([
    { choices: [{ index: 0, delta: { tool_calls: [{ id: 'c_no_idx', type: 'function', function: { name: 'search_evidence', arguments: '{"query":' } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ function: { arguments: '"rotor"}' } }] } }] },
  ], 'chat_completions');
  const calls = pickToolCalls(merged);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].id, 'c_no_idx');
  assert.equal(calls[0].name, 'search_evidence');
  assert.deepEqual(calls[0].arguments, { query: 'rotor' });

  const noIdMerged = merge([
    { choices: [{ index: 0, delta: { tool_calls: [{ function: { name: 'read_paper_pages', arguments: '{"pageStart":' } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ function: { arguments: '2}' } }] } }] },
  ], 'chat_completions');
  const noIdCalls = pickToolCalls(noIdMerged);
  assert.equal(noIdCalls.length, 1);
  assert.equal(noIdCalls[0].name, 'read_paper_pages');
  assert.deepEqual(noIdCalls[0].arguments, { pageStart: 2 });
});

test('responses streaming overwrites placeholder item_id with real call_id and preserves accumulated arguments', () => {
  const chunks = [
    { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_placeholder', delta: '{"query":' },
    { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_placeholder', delta: '"tiltrotor"}' },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', id: 'fc_placeholder', call_id: 'call_real_42', name: 'search_evidence', arguments: '' } },
  ];
  const merged = merge(chunks, 'responses');
  const calls = pickToolCalls(merged);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].id, 'call_real_42');
  assert.equal(calls[0].name, 'search_evidence');
  assert.deepEqual(calls[0].arguments, { query: 'tiltrotor' });
});

test('A3: Responses SSE delta + done + completed emits single JSON text and deduplicates reasoning summaries', async () => {
  const { parseSseJsonResponse, pickStreamThinkingDelta } = require('../electron/backend/sseStreamParser.cjs');
  const { pickChatText } = require('../electron/backend/utils.cjs');

  const payloadJson = '{"blocks":[{"blockId":"b1","translatedText":"你好世界"}]}';
  const sseChunks = [
    { type: 'response.reasoning_summary_part.added', item_id: 'rs_1', output_index: 0, summary_index: 0, part: { type: 'summary_text', text: '' } },
    { type: 'response.reasoning_summary_text.delta', item_id: 'rs_1', output_index: 0, summary_index: 0, delta: 'Step 1. ' },
    { type: 'response.reasoning_summary_text.delta', item_id: 'rs_1', output_index: 0, summary_index: 0, delta: 'Step 2.' },
    { type: 'response.reasoning_summary_text.done', item_id: 'rs_1', output_index: 0, summary_index: 0, text: 'Step 1. Step 2.' },
    { type: 'response.reasoning_summary_part.done', item_id: 'rs_1', output_index: 0, summary_index: 0, part: { type: 'summary_text', text: 'Step 1. Step 2.' } },
    { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 1, content_index: 0, delta: '{"blocks":[{"blockId":"b1",' },
    { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 1, content_index: 0, delta: '"translatedText":"你好世界"}]}' },
    { type: 'response.output_text.done', item_id: 'msg_1', output_index: 1, content_index: 0, text: payloadJson },
    {
      type: 'response.completed',
      response: {
        id: 'resp_1',
        status: 'completed',
        output: [
          { type: 'message', id: 'msg_1', content: [{ type: 'output_text', text: payloadJson }] },
        ],
      },
    },
  ];

  const sseBody = `${sseChunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`;
  const parsed = parseSseJsonResponse(sseBody, 'ResponsesTest');
  const extracted = pickChatText(parsed);
  assert.equal(extracted, payloadJson, 'output_text must not be doubled when both delta and done events arrive');
  assert.deepEqual(JSON.parse(extracted), { blocks: [{ blockId: 'b1', translatedText: '你好世界' }] });

  // Done-only fallback (no deltas received) still recovers the full text.
  const doneOnlyBody = `data: ${JSON.stringify({ type: 'response.output_text.done', item_id: 'msg_2', output_index: 0, content_index: 0, text: 'DoneOnly' })}\n\ndata: [DONE]\n\n`;
  assert.equal(pickChatText(parseSseJsonResponse(doneOnlyBody, 'DoneOnly')), 'DoneOnly');

  // Stream thinking deltas must ignore *.done and *.added events so reasoning summary is never duplicated.
  assert.equal(pickStreamThinkingDelta({ type: 'response.reasoning_summary_text.done', text: 'dup' }, 'responses'), '');
  assert.equal(pickStreamThinkingDelta({ type: 'response.reasoning_summary_part.done', part: { text: 'dup' } }, 'responses'), '');
  assert.equal(pickStreamThinkingDelta({ type: 'response.reasoning_summary_part.added', summary: { text: 'dup' } }, 'responses'), '');

  let streamedText = '';
  let streamedThinking = '';
  await readOpenAiStreamResponse(
    sse(sseChunks),
    { apiMode: 'responses' },
    {
      onTextDelta(delta) { streamedText += delta; },
      onThinkingDelta(delta) { streamedThinking += delta; },
    },
  );
  assert.equal(streamedText, payloadJson);
  assert.equal(streamedThinking, 'Step 1. Step 2.');
});
