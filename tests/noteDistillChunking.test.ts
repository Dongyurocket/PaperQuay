import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const {
  DEFAULT_DISTILL_CONTEXT_WINDOW,
  estimateTextTokens,
  resolveDistillTokenBudget,
  trimTextToTokenBudget,
} = require('../electron/backend/prompts/tokenBudget.cjs');
const {
  chunkDistillInput,
  splitTextSafely,
} = require('../electron/backend/prompts/noteDistillChunking.cjs');

const displayFormula = '$$\nE = mc^2 + \\frac{a}{b}\n$$';
const inlineFormula = '$a_i + b_i$';
const table = '| Model | Score |\n| --- | --- |\n| Ours | 92.4% |';

test('estimateTextTokens is conservative for CJK and Latin text', () => {
  assert.equal(estimateTextTokens(''), 0);
  assert.equal(estimateTextTokens('abcd'), 2);
  assert.equal(estimateTextTokens('中文'), 3);
  assert.ok(estimateTextTokens('中文'.repeat(100)) > estimateTextTokens('a'.repeat(100)));
});

test('resolveDistillTokenBudget derives defensive default and small-window budgets', () => {
  assert.equal(DEFAULT_DISTILL_CONTEXT_WINDOW, 32_000);
  assert.deepEqual(resolveDistillTokenBudget(), {
    contextWindow: 32_000,
    reservedOutputTokens: 4_096,
    inputTokenBudget: 21_405,
    chunkTokenBudget: 15_411,
    appendSummaryMaxTokens: 2_500,
  });
  assert.deepEqual(resolveDistillTokenBudget({ contextWindow: 8_000, maxOutputTokens: 100_000 }), {
    contextWindow: 8_000,
    reservedOutputTokens: 3_200,
    inputTokenBudget: 2_500,
    chunkTokenBudget: 1_800,
    appendSummaryMaxTokens: 500,
  });
  assert.deepEqual(resolveDistillTokenBudget({ contextWindow: 8_000 }), {
    contextWindow: 8_000,
    reservedOutputTokens: 2_000,
    inputTokenBudget: 3_444,
    chunkTokenBudget: 2_479,
    appendSummaryMaxTokens: 688,
  });
  assert.equal(resolveDistillTokenBudget({ contextWindow: -1 }).contextWindow, 32_000);
});

test('trimTextToTokenBudget stays within budget and keeps whole words', () => {
  const source = 'alpha beta gamma delta epsilon zeta eta theta '.repeat(20);
  const trimmed = trimTextToTokenBudget(source, 20);
  const lastWord = trimmed.split(/\s+/).pop();
  assert.ok(estimateTextTokens(trimmed) <= 20);
  assert.ok(lastWord && source.split(/\s+/).includes(lastWord));
  assert.ok(source.startsWith(trimmed));
  assert.equal(trimTextToTokenBudget('short text', 100), 'short text');
});

test('splitTextSafely preserves display math, inline math, and GFM table rows', () => {
  const source = [
    'Opening paragraph '.repeat(80),
    displayFormula,
    `Middle ${inlineFormula} text ${'detail '.repeat(120)}`,
    table,
    'Closing paragraph '.repeat(80),
  ].join('\n\n');
  const chunks = splitTextSafely(source, 40);
  const joined = chunks.join('');

  assert.ok(chunks.length > 1);
  assert.ok(joined.includes(displayFormula));
  assert.ok(joined.includes(inlineFormula));
  assert.ok(chunks.some((chunk: string) => chunk.includes('| Ours | 92.4% |')));
  assert.equal(chunks.filter((chunk: string) => chunk.includes(displayFormula)).length, 1);
  assert.equal(
    chunks.reduce((count: number, chunk: string) => count + (chunk.match(/\$\$/g) ?? []).length, 0),
    2,
  );
  for (const chunk of chunks) {
    assert.ok(estimateTextTokens(chunk) <= 40, `chunk exceeded token budget: ${estimateTextTokens(chunk)}`);
  }
});

test('splitTextSafely keeps an oversized protected formula intact in its own chunk', () => {
  const hugeFormula = `$$\n${'a + '.repeat(900)}b\n$$`;
  const chunks = splitTextSafely(`Prefix sentence. ${hugeFormula} Suffix sentence.`, 20);

  assert.ok(chunks.length > 1);
  assert.equal(chunks.filter((chunk: string) => chunk.includes(hugeFormula)).length, 1);
  assert.ok(chunks.some((chunk: string) => estimateTextTokens(chunk) > 20));
});

test('chunkDistillInput greedily packs whole blocks in document order', () => {
  const blocks = Array.from({ length: 10 }, (_, index) => ({
    index: index + 1,
    type: 'paragraph',
    page: Math.floor(index / 3) + 1,
    text: `Block ${index} ${'content '.repeat(24)}`,
  }));
  const chunks = chunkDistillInput({ blocks, text: '', maxTokens: 100 });

  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((chunk: { kind: string }) => chunk.kind === 'blocks'));
  assert.deepEqual(
    chunks.flatMap((chunk: { blocks: Array<{ index: number }> }) => chunk.blocks.map((block) => block.index)),
    blocks.map((block) => block.index),
  );
  for (const chunk of chunks) {
    const serialized = chunk.blocks.map((block: { text: string }) => block.text).join('\n\n');
    assert.ok(estimateTextTokens(serialized) <= 100);
    assert.equal(chunk.text, '');
  }
});

test('chunkDistillInput safely splits one oversized block and preserves page metadata', () => {
  const block = {
    index: 7,
    type: 'paragraph',
    page: 4,
    text: `Intro ${'x '.repeat(300)}\n\n${displayFormula}\n\n${'ending '.repeat(300)}`,
  };
  const chunks = chunkDistillInput({ blocks: [block], text: '', maxTokens: 40 });

  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((chunk: { blocks: Array<{ index: number; type: string; page: number }> }) =>
    chunk.blocks.length === 1
    && chunk.blocks[0].index === 7
    && chunk.blocks[0].type === 'paragraph'
    && chunk.blocks[0].page === 4));
  assert.ok(chunks.some((chunk: { blocks: Array<{ text: string }> }) =>
    chunk.blocks[0].text.includes(displayFormula)));
});

test('chunkDistillInput returns one text chunk when the excerpt fits', () => {
  const chunks = chunkDistillInput({ text: 'A short excerpt.', blocks: [], maxTokens: 100 });
  assert.deepEqual(chunks, [{ kind: 'text', blocks: [], text: 'A short excerpt.' }]);
});
