import test from 'node:test';
import assert from 'node:assert/strict';

import { sanitizeClientReparsedText } from '../src/utils/markdown.ts';

test('sanitizeClientReparsedText strips thinking tags', () => {
  const input = '<think>\nHere is some reasoning about the equation...\n</think>\n\nUrban air mobility (UAM) is an emerging industry';
  assert.equal(
    sanitizeClientReparsedText(input),
    'Urban air mobility (UAM) is an emerging industry',
  );
});

test('sanitizeClientReparsedText strips markdown code block fences', () => {
  const input = '```markdown\n| 符号 (Symbol) | 说明 (Description) |\n| :--- | :--- |\n| $B$ | number of rotor blades |\n```';
  assert.equal(
    sanitizeClientReparsedText(input),
    '| 符号 (Symbol) | 说明 (Description) |\n| :--- | :--- |\n| $B$ | number of rotor blades |',
  );
});

test('sanitizeClientReparsedText strips conversational filler and prefixes', () => {
  const input1 = 'Here is the corrected markdown:\n\n| $B$ | number of rotor blades |';
  assert.equal(
    sanitizeClientReparsedText(input1),
    '| $B$ | number of rotor blades |',
  );

  const input2 = '这是重新识别整理后的内容：\n\nUrban air mobility is an emerging industry';
  assert.equal(
    sanitizeClientReparsedText(input2),
    'Urban air mobility is an emerging industry',
  );

  const input3 = '```\nUrban air mobility\n```';
  assert.equal(
    sanitizeClientReparsedText(input3),
    'Urban air mobility',
  );
});


test('reparse strips standalone result labels and scratchpad while preserving inline result prose', () => {
  for (const label of ['识别结果', '修复结果', '重新识别结果']) {
    assert.equal(sanitizeClientReparsedText(`${label}：准确率为90%`), `${label}：准确率为90%`);
    assert.equal(sanitizeClientReparsedText(`${label}：\r\n正文`), '正文');
  }
  for (const tag of ['think', 'thought', 'scratchpad']) {
    assert.equal(sanitizeClientReparsedText(`<${tag}>reasoning</${tag}>正文`), '正文');
    assert.equal(sanitizeClientReparsedText(`<${tag}>reasoning`), '');
    assert.equal(sanitizeClientReparsedText(`<${tag}>reasoning\n识别结果：\n正文`), '正文');
  }
});

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { cleanTranslationText } = require('../electron/backend/aiCommands.cjs');

test('translation preserves closed-tag paragraphs and limits final markers to line-leading positions', () => {
  for (const tag of ['think', 'thought', 'scratchpad']) {
    assert.equal(cleanTranslationText(`<${tag}>reasoning</${tag}>第一段。译文：第二段。`), '第一段。译文：第二段。');
    assert.equal(cleanTranslationText(`<${tag}>reasoning</${tag}>第一段。\n最终译文：第二段。`), '第一段。\n最终译文：第二段。');
    assert.equal(cleanTranslationText(`<${tag}>reasoning</${tag}>译文`), '译文');
    assert.equal(cleanTranslationText(`<${tag}>reasoning\n最终译文：完成`), '完成');
    assert.equal(cleanTranslationText(`<${tag}>reasoning\n最终的一行`), '最终的一行');
  }
  assert.equal(cleanTranslationText('thinking: reasoning\nFinal translation: 完成'), '完成');
  assert.equal(cleanTranslationText("let's reason\n翻译结果：完成"), '完成');
  assert.equal(cleanTranslationText('thinking: first result: scientific result'), 'thinking: first result: scientific result');
  assert.equal(cleanTranslationText('thinking: first 最终译文：scientific result'), 'thinking: first 最终译文：scientific result');
});
