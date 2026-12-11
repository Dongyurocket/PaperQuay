import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { buildRagRetrievalQuery } from '../src/features/reader/readerRag.ts';
import {
  MAX_ANNOTATION_QUOTE_CHARS,
  MAX_RAG_QUERY_TOTAL_CHARS,
  MAX_SELECTION_PREVIEW_CHARS,
  MAX_SELECTION_TRANSLATE_CHUNK_CHARS,
  buildExcerptPreview,
  capAnnotationQuote,
  splitSelectionForTranslation,
} from '../src/features/reader/selectionGuards.ts';

const require = createRequire(import.meta.url);
const {
  DEFAULT_QA_EXCERPT_MAX_TOKENS,
  budgetQaExcerptText,
  buildQaMessages,
} = require('../electron/backend/prompts/qaPrompt.cjs');
const { estimateTextTokens } = require('../electron/backend/prompts/tokenBudget.cjs');

test('B4: 100k-char selection compresses RAG query to <= 1,500 chars while keeping head and tail', () => {
  const headMarker = 'HEAD_AERODYNAMIC_HYPOTHESIS_BEGIN.';
  const tailMarker = 'TAIL_ACOUSTIC_CONCLUSION_END.';
  const hugeExcerpt = `${headMarker}\n${'Rotor blade inflow velocity increases monotonically across hover thrust regimes. '.repeat(1_300)}\n${tailMarker}`;
  assert.ok(hugeExcerpt.length > 100_000);

  const query = buildRagRetrievalQuery('Explain the main aerodynamic and acoustic findings.', hugeExcerpt);
  assert.ok(query.length <= MAX_RAG_QUERY_TOTAL_CHARS, `expected query length <= 1500, got ${query.length}`);
  assert.match(query, /HEAD_AERODYNAMIC_HYPOTHESIS_BEGIN/);
  assert.match(query, /TAIL_ACOUSTIC_CONCLUSION_END/);

  // Even when selectedExcerpt is cleared after pasting a 100k excerpt into qaInput, question-only query is capped <= 1,500 chars.
  const questionOnly = buildRagRetrievalQuery(hugeExcerpt, null);
  assert.ok(questionOnly.length <= MAX_RAG_QUERY_TOTAL_CHARS, `expected question-only query <= 1500, got ${questionOnly.length}`);
  assert.match(questionOnly, /HEAD_AERODYNAMIC_HYPOTHESIS_BEGIN/);
  assert.match(questionOnly, /TAIL_ACOUSTIC_CONCLUSION_END/);
});

test('B4: 100k-char selection excerptText in QA prompt is capped to token budget with head+tail and tool notice', () => {
  const hugeExcerpt = `FIRST_EQUATION: T = 2 rho A v_i^2.\n\n${'Detailed derivation step discussing blade element momentum theory and tip loss correction factors. '.repeat(1_200)}\n\nFINAL_RESULT: Figure of Merit = 0.78.`;
  assert.ok(hugeExcerpt.length > 100_000);

  const budgeted = budgetQaExcerptText(hugeExcerpt, DEFAULT_QA_EXCERPT_MAX_TOKENS);
  assert.ok(
    estimateTextTokens(budgeted) <= DEFAULT_QA_EXCERPT_MAX_TOKENS + 50,
    `expected budgeted excerpt within ~4000 tokens, got ${estimateTextTokens(budgeted)}`,
  );
  assert.match(budgeted, /FIRST_EQUATION/);
  assert.match(budgeted, /FINAL_RESULT/);
  assert.match(budgeted, /truncated to fit context budget/i);

  const messages = buildQaMessages({
    title: 'Tiltrotor Study',
    excerptText: hugeExcerpt,
    documentText: 'Context summary',
    blocks: [],
    messages: [{ role: 'user', content: 'Summarize the excerpt.' }],
  });
  const userMessage = messages[messages.length - 1].content;
  assert.ok(estimateTextTokens(userMessage) <= DEFAULT_QA_EXCERPT_MAX_TOKENS + 200);
});

test('B4: oversized selection translation splits into paragraph-aligned chunks <= 6,000 chars', () => {
  const paragraphs = Array.from({ length: 50 }, (_, i) =>
    `Paragraph ${i + 1}: ${'This aerodynamic boundary layer discussion remains intact within a paragraph. '.repeat(28)}`,
  );
  const fullText = paragraphs.join('\n\n');
  assert.ok(fullText.length > 100_000);

  const chunks = splitSelectionForTranslation(fullText);
  assert.ok(chunks.length >= 16);
  for (const chunk of chunks) {
    assert.ok(chunk.length > 0 && chunk.length <= MAX_SELECTION_TRANSLATE_CHUNK_CHARS);
  }
  // All paragraph headers preserved in order.
  assert.match(chunks[0], /Paragraph 1:/);
  assert.match(chunks[chunks.length - 1], /Paragraph 50:/);

  // A single >6,000-char paragraph snaps to sentence/word boundaries instead of mid-word hard cuts.
  const singleHugeParagraph = 'Sentence with intact aerodynamic word boundary. '.repeat(200);
  const paraChunks = splitSelectionForTranslation(singleHugeParagraph);
  assert.ok(paraChunks.length >= 2);
  assert.ok(paraChunks[0].endsWith('.'), `expected first chunk to snap to sentence boundary, ended with: ${paraChunks[0].slice(-20)}`);
  assert.ok(paraChunks.every((c) => c.length > 0 && c.length <= MAX_SELECTION_TRANSLATE_CHUNK_CHARS));
});

test('B4: selection previews truncate at <= 1,200 chars and annotation quotes cap at <= 2,000 chars', () => {
  const hugeText = 'Alpha beta gamma delta. '.repeat(5_000);
  const preview = buildExcerptPreview(hugeText);
  assert.equal(preview.truncated, true);
  assert.equal(preview.totalChars, hugeText.length);
  assert.ok(preview.previewText.length <= MAX_SELECTION_PREVIEW_CHARS + 1);
  assert.ok(preview.omittedChars > 100_000);

  const quote = capAnnotationQuote(hugeText);
  assert.ok(quote.length <= MAX_ANNOTATION_QUOTE_CHARS);
});

test('B4: NoteDistillPreviewPanel uses Set lookup, collapses >8 blocks, and memoizes block rows', () => {
  const source = readFileSync(new URL('../src/features/notes/NoteDistillPreviewPanel.tsx', import.meta.url), 'utf8');
  assert.match(source, /INITIAL_VISIBLE_DISTILL_BLOCKS\s*=\s*8/);
  assert.match(source, /activeBlockIdSet\s*=\s*useMemo\(\(\)\s*=>\s*new Set\(state\.activeBlockIds\)/);
  assert.match(source, /reidentifiableBlockIdSet\s*=\s*useMemo\(\(\)\s*=>\s*new Set\(reidentifiableBlockIds\)/);
  assert.match(source, /const DistillSourceBlockRow\s*=\s*memo\(/);
  assert.equal(source.includes('state.activeBlockIds.includes('), false, 'O(N^2) includes scan must be removed');
  assert.equal(source.includes('reidentifiableBlockIds.includes('), false, 'O(N^2) includes scan must be removed');
});
