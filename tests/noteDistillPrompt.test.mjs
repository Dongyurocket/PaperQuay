import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  MAX_NOTE_DISTILL_TEXT_CHARS,
  buildNoteDistillMapPrompt,
  buildNoteDistillPrompt,
  buildNoteDistillReducePrompt,
  notePolishText,
  parseNoteDistillResponse,
} = require('../electron/backend/prompts/noteDistillPrompt.cjs');
const { parseMarkdownToTiptap } = require('../src/shared/markdownToTiptap.cjs');

test('builds note-distill-prompt-v4 instructions for all five modes', () => {
  for (const mode of ['auto', 'concise', 'equation', 'method', 'result']) {
    const prompt = buildNoteDistillPrompt({
      outputLanguage: 'Simplified Chinese',
      distillMode: mode,
      hasSectionPath: true,
      isMultiBlock: true,
      isAppend: true,
    });

    assert.match(prompt, /note-distill-prompt-v4/);
    assert.match(prompt, new RegExp(`Selected distill mode: ${mode}`));
    assert.match(prompt, /section path is available/i);
    assert.match(prompt, /multiple blocks/i);
    assert.match(prompt, /append operation/i);
    assert.match(prompt, /Simplified Chinese/);
    assert.match(prompt, /suggestedTags/);
    assert.match(prompt, /structured "blocks"|plain "excerpt"/i);
  }
});

test('prompt defaults to auto and describes short-input and Tiptap contracts', () => {
  const prompt = buildNoteDistillPrompt();
  assert.match(prompt, /Selected distill mode: auto/);
  assert.match(prompt, /<150 words|<250 Chinese characters/);
  assert.match(prompt, /exceeds 2,000 characters/i);
  assert.match(prompt, /beginning, middle, and end/i);
  assert.match(prompt, /at most ###/);
  assert.match(prompt, /compact GFM table/i);
  assert.match(prompt, /paragraph 1/);
});

test('map and reduce prompts describe faithful batching and one final card contract', () => {
  const mapPrompt = buildNoteDistillMapPrompt({
    batchIndex: 2,
    totalBatches: 5,
    outputLanguage: 'English',
    distillMode: 'equation',
    hasSectionPath: true,
  });
  assert.match(mapPrompt, /note-distill-prompt-v4/);
  assert.match(mapPrompt, /batch 2 of 5/i);
  assert.match(mapPrompt, /plain Markdown only/i);
  assert.match(mapPrompt, /exact LaTeX formula/i);
  assert.match(mapPrompt, /English/);
  assert.match(mapPrompt, /Selected distill mode: equation/);

  const reducePrompt = buildNoteDistillReducePrompt({
    batchCount: 5,
    outputLanguage: 'Simplified Chinese',
    distillMode: 'result',
    hasSectionPath: true,
    isAppend: true,
  });
  assert.match(reducePrompt, /note-distill-prompt-v4/);
  assert.match(reducePrompt, /merge 5 ordered intermediate digests/i);
  assert.match(reducePrompt, /ONE coherent excerpt card/);
  assert.match(reducePrompt, /suggestedTags/);
  assert.match(reducePrompt, /JSON/);
  assert.match(reducePrompt, /appendContext/);
  assert.match(reducePrompt, /Simplified Chinese/);

  const intermediatePrompt = buildNoteDistillReducePrompt({ batchCount: 3, intermediate: true });
  assert.match(intermediatePrompt, /plain Markdown only/i);
  assert.doesNotMatch(intermediatePrompt, /Return exactly this JSON shape/);
});

test('notePolishText keeps up to the 500k defensive ceiling', () => {
  assert.equal(MAX_NOTE_DISTILL_TEXT_CHARS, 500_000);
  const source = 'x'.repeat(MAX_NOTE_DISTILL_TEXT_CHARS + 25);
  assert.equal(notePolishText(source).length, MAX_NOTE_DISTILL_TEXT_CHARS);
  assert.equal(notePolishText('  kept  '), 'kept');
});

test('parses distill kind and suggestedTags with tolerant normalization', () => {
  const result = parseNoteDistillResponse(JSON.stringify({
    title: 'A precise title that is longer than thirty characters',
    kind: 'EQUATION',
    text: 'Use $E=mc^2$.\n\n$$\nE = mc^2\n$$\n\n| Symbol | Value |\n| --- | --- |\n| $E$ | energy |',
    suggestedTags: ['#Physics', 'physics', 42, '#Formula', 'A tag that is deliberately longer than twenty characters', 'Extra'],
  }));

  assert.equal(result.title.length, 30);
  assert.equal(result.kind, 'equation');
  assert.deepEqual(result.suggestedTags, ['Physics', 'Formula', 'A tag that is delibe']);
});

test('keeps old title/text JSON and plain Markdown fallback compatible', () => {
  assert.deepEqual(
    parseNoteDistillResponse(JSON.stringify({ title: 'Legacy', text: 'Legacy body' })),
    { title: 'Legacy', text: 'Legacy body', kind: undefined, suggestedTags: [] },
  );
  assert.deepEqual(
    parseNoteDistillResponse('Plain **Markdown** body'),
    { title: '', text: 'Plain **Markdown** body', kind: undefined, suggestedTags: [] },
  );
});

test('distilled Markdown converts to inlineMath, blockMath, and table Tiptap nodes', () => {
  const parsed = parseNoteDistillResponse(JSON.stringify({
    title: 'Formula and result',
    kind: 'synthesis',
    text: [
      'The inline relation is $E=mc^2$.',
      '',
      '$$',
      '\\nabla \\cdot \\mathbf{u} = 0',
      '$$',
      '',
      '| Method | Score |',
      '| --- | --- |',
      '| Baseline | 81.2% |',
      '| Proposed | 89.6% |',
    ].join('\n'),
  }));
  const document = parseMarkdownToTiptap(parsed.text);
  const serialized = JSON.stringify(document);

  assert.match(serialized, /"type":"inlineMath"/);
  assert.match(serialized, /"type":"blockMath"/);
  assert.match(serialized, /"type":"table"/);
});

