import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { runAdaptiveQaLoop, clearToolCapabilityCache } = require('../electron/backend/qaAgenticLoop.cjs');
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
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  return { requests, baseUrl: `http://127.0.0.1:${app.address().port}/v1`, close: () => new Promise((resolve) => { app.closeAllConnections(); app.close(resolve); }) };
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
  const s = await server((b, r) => send(r, b.tool_choice === 'none' ? [delta('final')] : [call(['same'])])); const f = fixture();
  try { const { result } = await run(s.baseUrl, f); assert.equal(f.count, 1); assert.equal(result.retrievalTrace.stopReason, 'no-new-evidence'); assert.equal(result.retrievalTrace.steps.filter((s) => s.status === 'duplicate').length, 2); } finally { await s.close(); }
});
test('batch and total limits force a final response', async () => {
  const s = await server((b, r) => send(r, b.tool_choice === 'none' ? [delta('final')] : [call(['1','2','3','4','5'])])); const f = fixture();
  try { const { result } = await run(s.baseUrl, f, { maxToolCalls: 4 }); assert.equal(f.count, 4); assert.equal(result.retrievalTrace.stopReason, 'max-tool-calls'); assert.ok(result.retrievalTrace.steps.some((x) => x.error === 'BATCH_LIMIT_EXCEEDED')); } finally { await s.close(); }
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
test('round and evidence budgets force a tools-none answer', async () => {
  for (const budget of [false,true]) {
    const s = await server((b,r) => send(r,b.tool_choice === 'none' ? [delta('done')] : [call([String(Math.random())])]));
    const f = fixture(); if (budget) { f.registry = createEvidenceRegistry({maxEvidenceTokens: 0}); f.toolbox.execute = async () => ({error:'EVIDENCE_BUDGET_EXCEEDED'}); }
    try { const {result} = await run(s.baseUrl,f,{maxRounds:2}); assert.equal(result.retrievalTrace.stopReason,budget ? 'evidence-budget' : 'max-rounds'); assert.equal(s.requests.at(-1).tool_choice,'none'); } finally { await s.close(); }
  }
});
test('seed citations are sent before round start and adaptive prompt is opt-in', async () => {
  const { buildMarkdownQaPrompt, buildHtmlVisualQaPrompt } = require('../electron/backend/prompts/qaPrompt.cjs');
  for (const prompt of [buildMarkdownQaPrompt,buildHtmlVisualQaPrompt]) { assert.ok(!prompt({}).includes('Adaptive retrieval rules')); assert.ok(prompt({adaptiveRetrieval:{enabled:true}}).includes('Adaptive retrieval rules')); }
  const s = await server((_b,r) => send(r,[delta('done')])); const f = fixture(); f.registry.register({documentKey:'doc',sourceType:'pdf-text',chunkId:'seed',text:'seed'});
  try { const {events} = await run(s.baseUrl,f); assert.equal(events[0].kind,'citations_snapshot'); assert.equal(events[1].kind,'round_start'); } finally { await s.close(); }
});
