import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createAiCommands } = require('../electron/backend/aiCommands.cjs');

function createContext() {
  return {
    agentMemoryStore: {},
    store: { load: () => ({ papers: [] }) },
    ragStore: {},
  };
}

function distillOptions() {
  return {
    baseUrl: 'https://example.test/v1',
    apiKey: 'chat-key',
    model: 'chat-model',
    text: 'We propose a gated KV store that improves retrieval by 12.4%.',
    paperTitle: 'KVNet: A Study',
    pageLabel: 'P3',
  };
}

function responsePayload(text: string, finishReason?: string) {
  return Response.json({
    choices: [{
      finish_reason: finishReason,
      message: { content: text },
    }],
  });
}

function distillResponse(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    title: '门控 KV 存储提升检索 12.4%',
    kind: 'result',
    suggestedTags: ['KV cache', 'retrieval'],
    text: '提出一种门控 KV 存储，使检索指标提升 **12.4%**。',
    ...overrides,
  });
}

test('note distill returns title + distilled markdown and a single-pass meta block', async (t) => {
  let capturedBody: Record<string, unknown> | null = null;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    capturedBody = JSON.parse(String(init.body));
    return responsePayload(distillResponse());
  });

  const commands = createAiCommands(createContext());
  const options = distillOptions();
  const result = await commands.notes_distill_excerpt_openai_compatible({ options });

  assert.equal(result.title, '门控 KV 存储提升检索 12.4%');
  assert.equal(result.kind, 'result');
  assert.deepEqual(result.suggestedTags, ['KV cache', 'retrieval']);
  assert.match(result.text, /12\.4%/);
  assert.equal(result.meta.chunked, false);
  assert.equal(result.meta.chunkCount, 1);
  assert.equal(result.meta.inputChars, options.text.length);
  assert.ok(result.meta.estimatedInputTokens > 0);

  const messages = (capturedBody as { messages?: { role: string; content: string }[] }).messages ?? [];
  const userMessage = messages.find((message) => message.role === 'user');
  const payload = JSON.parse(userMessage?.content ?? '{}');
  assert.equal(payload.paperTitle, 'KVNet: A Study');
  assert.equal(payload.pageLabel, 'P3');
  assert.match(payload.excerpt, /gated KV store/);
  assert.equal(payload.blocks, undefined);
});

test('note distill forwards structured blocks without duplicating excerpt or context', async (t) => {
  let capturedBody: Record<string, unknown> | null = null;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    capturedBody = JSON.parse(String(init.body));
    return responsePayload(JSON.stringify({
      title: 'Wake equation',
      kind: 'equation',
      suggestedTags: ['wake'],
      text: '$$C_T = \\frac{T}{\\rho A}$$',
    }));
  });

  const commands = createAiCommands(createContext());
  const blocks = [
    { index: 1, type: 'equation', page: 5, text: String.raw`$$C_T = \frac{T}{\rho A}$$` },
    { index: 2, type: 'paragraph', page: 5, text: 'where rho is defined in the source.' },
  ];
  const result = await commands.notes_distill_excerpt_openai_compatible({
    options: {
      ...distillOptions(),
      text: '',
      blocks,
      sectionPath: ['3. Aerodynamic Model', '3.2 Wake Interaction'],
      distillMode: 'equation',
      userFocus: 'Explain symbols and assumptions '.repeat(30),
      appendContext: { cardTitle: 'Existing card', existingSummary: 'Previously recorded background.' },
    },
  });

  assert.equal(result.kind, 'equation');
  assert.equal(result.meta.chunked, false);
  assert.equal(result.meta.chunkCount, 1);
  assert.equal(result.meta.inputChars, blocks.reduce((total, block) => total + block.text.length, 0));
  const messages = (capturedBody as { messages?: { role: string; content: string }[] }).messages ?? [];
  const systemMessage = messages.find((message) => message.role === 'system');
  const userMessage = messages.find((message) => message.role === 'user');
  const payload = JSON.parse(userMessage?.content ?? '{}');
  assert.match(systemMessage?.content ?? '', /note-distill-prompt-v4/);
  assert.match(systemMessage?.content ?? '', /Selected distill mode: equation/);
  assert.equal(payload.distillMode, 'equation');
  assert.deepEqual(payload.sectionPath, ['3. Aerodynamic Model', '3.2 Wake Interaction']);
  assert.equal(payload.blocks.length, 2);
  assert.equal(payload.excerpt, undefined);
  assert.ok(payload.userFocus.length <= 400);
  assert.deepEqual(payload.appendContext, {
    cardTitle: 'Existing card',
    existingSummary: 'Previously recorded background.',
  });
});

test('note distill automatically runs ordered map-reduce batches for a small context window', async (t) => {
  const requests: Array<{ system: string; user: Record<string, unknown> }> = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as {
      messages?: Array<{ role: string; content: string }>;
    };
    const system = body.messages?.find((message) => message.role === 'system')?.content ?? '';
    const user = JSON.parse(body.messages?.find((message) => message.role === 'user')?.content ?? '{}');
    requests.push({ system, user });

    if (/Map stage: extract/.test(system)) {
      const sourceText = Array.isArray(user.blocks)
        ? (user.blocks as Array<{ text: string }>).map((block) => block.text).join('\n\n')
        : String(user.excerpt ?? '');
      return responsePayload(`MAP DIGEST\n\n${sourceText}`);
    }

    if (/faithful consolidated Markdown digest/.test(system)) {
      const digestText = (user.digests as Array<{ text: string }>).map((digest) => digest.text).join('\n\n');
      return responsePayload(`REDUCED DIGEST\n\n${digestText}`);
    }

    if (/ONE coherent excerpt card/.test(system)) {
      const digestText = (user.digests as Array<{ text: string }>).map((digest) => digest.text).join('\n\n');
      return responsePayload(JSON.stringify({
        title: 'Long fused finding',
        kind: 'synthesis',
        suggestedTags: ['long selection'],
        text: `FINAL\n\n${digestText}`,
      }));
    }

    return responsePayload(distillResponse());
  });

  const blocks = Array.from({ length: 12 }, (_, index) => ({
    index: index + 1,
    type: 'paragraph',
    page: index + 1,
    text: `${index === 0 ? 'EARLY_FACT' : index === 11 ? 'LATE_FACT' : 'MIDDLE_FACT'} `
      + `${'distilled detail '.repeat(90)}The equation is $E_${index}=mc^2$.`,
  }));
  const commands = createAiCommands(createContext());
  const result = await commands.notes_distill_excerpt_openai_compatible({
    options: {
      ...distillOptions(),
      text: '',
      blocks,
      contextWindow: 8_000,
      maxOutputTokens: 600,
    },
  });

  assert.equal(result.meta.chunked, true);
  assert.ok(result.meta.chunkCount >= 2);
  assert.equal(result.meta.inputChars, blocks.reduce((total, block) => total + block.text.length, 0));
  assert.ok(result.meta.estimatedInputTokens > 3_444);
  assert.match(result.text, /EARLY_FACT/);
  assert.match(result.text, /LATE_FACT/);
  assert.match(result.text, /E_0=mc\^2/);
  assert.match(result.text, /E_11=mc\^2/);

  const mapRequests = requests.filter((request) => /Map stage: extract/.test(request.system));
  const reduceRequests = requests.filter((request) => /excerpt card|consolidated Markdown digest/.test(request.system));
  assert.ok(mapRequests.length >= 2);
  assert.ok(reduceRequests.length >= 1);
  assert.ok(mapRequests.every((request) =>
    Array.isArray(request.user.blocks) && request.user.excerpt === undefined));
  assert.ok(reduceRequests.some((request) => Array.isArray(request.user.digests)));
});

test('note distill stays single-pass when the full request fits despite exceeding the chunk budget', async (t) => {
  let fetchCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetchCalls += 1;
    return responsePayload(distillResponse());
  });

  const commands = createAiCommands(createContext());
  const result = await commands.notes_distill_excerpt_openai_compatible({
    options: {
      ...distillOptions(),
      text: 'budget boundary sentence '.repeat(400),
      contextWindow: 8_000,
    },
  });

  assert.equal(fetchCalls, 1);
  assert.equal(result.meta.chunked, false);
  assert.equal(result.meta.chunkCount, 1);
  assert.ok(result.meta.estimatedInputTokens > 2_479);
  assert.ok(result.meta.estimatedInputTokens <= 3_444);
});

test('note distill strips think blocks from map digests before the reduce payload', async (t) => {
  const openThink = ['<', 'think', '>'].join('');
  const closeThink = ['<', '/', 'think', '>'].join('');
  const finalPayloads: Array<Record<string, unknown>> = [];
  let mapCalls = 0;

  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as {
      messages?: Array<{ role: string; content: string }>;
    };
    const system = body.messages?.find((message) => message.role === 'system')?.content ?? '';
    const user = JSON.parse(body.messages?.find((message) => message.role === 'user')?.content ?? '{}');

    if (/Map stage: extract/.test(system)) {
      mapCalls += 1;
      return responsePayload(`${openThink}secret reasoning must not leak${closeThink}\nPUBLIC MAP DIGEST`);
    }

    if (/faithful consolidated Markdown digest/.test(system)) {
      return responsePayload(`${openThink}intermediate secret must not leak${closeThink}\nPUBLIC REDUCED DIGEST`);
    }

    if (/ONE coherent excerpt card/.test(system)) {
      finalPayloads.push(user);
      const digestText = (user.digests as Array<{ text: string }>)
        .map((digest) => digest.text)
        .join('\n\n');
      return responsePayload(JSON.stringify({
        title: 'Clean reduced card',
        kind: 'synthesis',
        suggestedTags: [],
        text: `FINAL\n\n${digestText}`,
      }));
    }

    return responsePayload(distillResponse());
  });

  const commands = createAiCommands(createContext());
  const result = await commands.notes_distill_excerpt_openai_compatible({
    options: {
      ...distillOptions(),
      text: 'think test source '.repeat(800),
      contextWindow: 8_000,
    },
  });

  assert.ok(mapCalls >= 2);
  assert.ok(finalPayloads.length >= 1);
  const digests = finalPayloads.at(-1)?.digests as Array<{ text: string }>;
  assert.ok(digests.length >= 2);
  assert.ok(digests.every((digest) => !digest.text.includes('secret reasoning must not leak')));
  assert.ok(digests.every((digest) => !digest.text.includes('intermediate secret must not leak')));
  assert.ok(digests.some((digest) => digest.text.includes('PUBLIC MAP DIGEST')));
  assert.match(result.text, /PUBLIC MAP DIGEST/);
});

test('note distill returns plain Markdown fallback when a provider ignores JSON mode', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => responsePayload('<think>hidden</think>\nDistilled plain text.'));

  const commands = createAiCommands(createContext());
  const result = await commands.notes_distill_excerpt_openai_compatible({ options: distillOptions() });

  assert.equal(result.title, '');
  assert.equal(result.text, 'Distilled plain text.');
  assert.equal(result.meta.chunked, false);
  assert.equal(result.meta.chunkCount, 1);
});

test('note distill maps chat finish_reason length to NOTE_DISTILL_OUTPUT_TRUNCATED', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => responsePayload(
    '{"title":"truncated","kind":"result","text":"incomplete',
    'length',
  ));

  const commands = createAiCommands(createContext());
  await assert.rejects(
    commands.notes_distill_excerpt_openai_compatible({ options: distillOptions() }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as Error & { code?: string }).code, 'NOTE_DISTILL_OUTPUT_TRUNCATED');
      assert.match(error.message, /^NOTE_DISTILL_OUTPUT_TRUNCATED:/);
      return true;
    },
  );
});

test('note distill maps Responses API max_output_tokens truncation to the same stable code', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    status: 'incomplete',
    incomplete_details: { reason: 'max_output_tokens' },
    output_text: '{"title":"truncated","text":"incomplete',
  }));

  const commands = createAiCommands(createContext());
  await assert.rejects(
    commands.notes_distill_excerpt_openai_compatible({
      options: { ...distillOptions(), apiMode: 'responses' },
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as Error & { code?: string }).code, 'NOTE_DISTILL_OUTPUT_TRUNCATED');
      return true;
    },
  );
});

test('note distill rejects empty excerpts without calling the model', async (t) => {
  let fetchCalled = false;
  t.mock.method(globalThis, 'fetch', async () => {
    fetchCalled = true;
    return Response.json({});
  });

  const commands = createAiCommands(createContext());
  await assert.rejects(
    commands.notes_distill_excerpt_openai_compatible({ options: { ...distillOptions(), text: '  ' } }),
    /选中需要提炼的内容/,
  );
  assert.equal(fetchCalled, false);
});
