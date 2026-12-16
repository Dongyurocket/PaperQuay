import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { createAiCommands } = require('../electron/backend/aiCommands.cjs');

test('Qwen-MT sends single user message with translation_options for test, text, and block translation', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions');
    const body = JSON.parse(init.body);
    requests.push(body);
    return Response.json({
      model: 'qwen-mt-plus',
      choices: [{ message: { content: `译:${body.messages[0].content}` } }],
    });
  });

  const commands = createAiCommands({});
  const baseOptions = {
    model: 'qwen-mt-plus',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKey: 'test-key',
    apiMode: 'responses',
    temperature: 0.2,
    reasoningEffort: 'low',
    sourceLanguage: 'English',
    targetLanguage: 'Simplified Chinese',
  };

  const testResult = await commands.test_openai_compatible_chat({ options: baseOptions });
  assert.equal(testResult.ok, true);
  assert.equal(testResult.endpoint, 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions');

  const singleText = await commands.translate_text_openai_compatible({
    options: { ...baseOptions, text: 'Selected sentence' },
  });
  assert.equal(singleText, '译:Selected sentence');

  const blockResults = await commands.translate_blocks_openai_compatible({
    options: {
      ...baseOptions,
      blocks: [
        { blockId: 'a', text: 'First block' },
        { blockId: 'b', text: 'Second block' },
      ],
    },
  });
  assert.deepEqual(blockResults, [
    { blockId: 'a', translatedText: '译:First block' },
    { blockId: 'b', translatedText: '译:Second block' },
  ]);

  assert.equal(requests.length, 4);
  for (const request of requests) {
    assert.equal(request.model, 'qwen-mt-plus');
    assert.equal(request.messages.length, 1);
    assert.equal(request.messages[0].role, 'user');
    assert.equal('temperature' in request, false);
    assert.equal('reasoning_effort' in request, false);
    assert.deepEqual(request.translation_options, {
      source_lang: 'English',
      target_lang: 'Chinese',
    });
  }
  assert.deepEqual(
    requests.map((r) => r.messages[0].content),
    ['Hello.', 'Selected sentence', 'First block', 'Second block'],
  );
});
