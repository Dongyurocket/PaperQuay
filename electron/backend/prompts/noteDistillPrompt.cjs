'use strict';

const { PROMPT_VERSIONS } = require('../../../src/shared/promptVersions.cjs');
const { stripUnclosedThinkTags } = require('../../../src/shared/blockReparseSanitizer.cjs');
const { parseJsonObjectTolerant } = require('./jsonHelpers.cjs');

const NOTE_DISTILL_PROMPT_VERSION = PROMPT_VERSIONS.noteDistill;
const MAX_NOTE_DISTILL_TEXT_CHARS = 500_000;
const DISTILL_MODES = ['auto', 'concise', 'equation', 'method', 'result'];
const NOTE_DISTILL_KINDS = ['definition', 'method', 'equation', 'result', 'background', 'synthesis'];

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function resolveDistillLanguageInstruction(outputLanguage, options = {}) {
  const lang = cleanString(outputLanguage);
  const includeTitle = options.includeTitle !== false;
  if (!lang || lang === 'follow-excerpt') {
    return includeTitle
      ? 'Keep the excerpt language: Chinese excerpt → Simplified Chinese note; English excerpt → English note.'
      : 'Keep the excerpt language: Chinese excerpt → Simplified Chinese Markdown; English excerpt → English Markdown.';
  }
  const normalized = /^(?:chinese|zh|zh-cn|简体中文|中文)$/i.test(lang) ? 'Simplified Chinese' : lang;
  return includeTitle
    ? `Write both "title" and "text" in ${normalized} (even if the source excerpt is in another language, translate/paraphrase faithfully while keeping key original technical terms in parentheses when helpful).`
    : `Write the Markdown digest in ${normalized} (even if the source excerpt is in another language, translate/paraphrase faithfully while keeping key original technical terms in parentheses when helpful).`;
}

function normalizeDistillMode(value) {
  return DISTILL_MODES.includes(value) ? value : 'auto';
}

function buildNoteDistillPrompt(options = {}) {
  const mode = normalizeDistillMode(options.distillMode);
  const languageRule = resolveDistillLanguageInstruction(options.outputLanguage);
  const hasSectionPath = options.hasSectionPath === true;
  const isMultiBlock = options.isMultiBlock === true;
  const isAppend = options.isAppend === true;

  return [
    `You are an academic note assistant. Prompt version: ${NOTE_DISTILL_PROMPT_VERSION}.`,
    'Distill the supplied PDF excerpt into one structured excerpt card.',
    'The input may arrive either as structured "blocks" or as a plain "excerpt"; treat whichever field is present as the complete source selection.',
    'Work silently, then output ONLY one valid JSON object. Do not output code fences, comments, <think> blocks, or explanatory text outside JSON.',
    `Output language rule: ${languageRule}`,
    `Selected distill mode: ${mode}.`,
    '- If userFocus is provided in the input, prioritize it while following all evidence and output-format rules.',
    'Mode skeletons:',
    '- auto: adapt to the content type. For formulas, preserve every core formula in its original LaTeX, with standalone $$...$$ blocks, source-defined symbol meanings, assumptions, and derivation logic. For tables or quantitative comparisons, preserve exact numbers, baseline names, operating conditions, and use a compact GFM table with consistent columns when useful. For multiple blocks, fuse them into one coherent knowledge unit; never mechanically write “paragraph 1”, “paragraph 2”, or repeat each block separately.',
    '- concise: write one sentence with the core conclusion, followed by at most 4 dense short bullet points.',
    '- equation: preserve every core formula exactly in standalone $$...$$ blocks, then provide a symbol table with symbol, physical meaning, and unit, followed by assumptions and derivation logic.',
    '- method: state the core mechanism, then give numbered process steps and the key inputs, outputs, and boundary conditions.',
    '- result: state the core finding, retain quantitative metrics including value, baseline, improvement, and operating condition, then state limitations.',
    'Length and evidence rules:',
    '- If the input is short (<150 words or <250 Chinese characters), stay brief and direct in 2–4 lines; never expand it with generic explanation.',
    '- If the input spans multiple blocks or exceeds 2,000 characters, organize the result with logical ### subheadings or grouped bullets and cover all key points, formulas, tables, and quantitative findings from the beginning, middle, and end without dropping the later portion.',
    '- State the object, mechanism, conditions, and conclusion directly. Do not use empty academic boilerplate such as “this paragraph points out” or “the authors innovatively propose”.',
    '- Never invent facts, symbols, symbol meanings, units, assumptions, formulas, references, or external conclusions. If a symbol is undefined, keep the original symbol or say that the source does not explain it.',
    '- Clean OCR and layout artifacts only when the meaning is clear. Preserve exact technical terms, numerical values, baselines, conditions, and conclusions.',
    'Tiptap Markdown contract:',
    '- Use $...$ only for inline math.',
    '- Put every standalone formula in its own paragraph with blank lines around it: $$\n...\n$$. Never put $$...$$ on the same line as a list item.',
    '- Use standard GFM tables with the same number of cells in every row.',
    '- Do not emit a top-level # heading. Use at most ### headings or bold lead-ins because the card has a separate title.',
    hasSectionPath
      ? '- A section path is available; use it only to disambiguate the excerpt’s local context and terminology.'
      : '- No section path is available; do not infer one.',
    isMultiBlock
      ? '- The input contains multiple blocks. Integrate adjacent prose, formulas, and tables naturally while preserving their evidence relationships.'
      : '- The input is a single excerpt or block; keep the result focused on that unit.',
    isAppend
      ? '- This is an append operation. Use appendContext.cardTitle and appendContext.existingSummary as context; focus on incremental viewpoints, derivations, or data from the new excerpt, avoid repeating background already in the existing card, and keep terminology consistent with the existing summary.'
      : '- This creates a new card. Include the minimum context needed to make the distilled point understandable.',
    'Return exactly this JSON shape:',
    '{"title":"<=30 character precise title","kind":"definition|method|equation|result|background|synthesis","text":"Markdown body","suggestedTags":["tag 1","tag 2"]}',
    'The title must identify the core object plus mechanism or conclusion. suggestedTags may contain at most 3 concise tags.',
    'Escape LaTeX backslashes inside JSON strings (for example, "\\\\alpha" and "\\\\frac{a}{b}").',
  ].join('\n');
}

function normalizeBatchNumber(value, fallback) {
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback;
}

function buildNoteDistillMapPrompt(options = {}) {
  const mode = normalizeDistillMode(options.distillMode);
  const languageRule = resolveDistillLanguageInstruction(options.outputLanguage, {
    includeTitle: false,
  });
  const batchIndex = normalizeBatchNumber(options.batchIndex, 1);
  const totalBatches = Math.max(batchIndex, normalizeBatchNumber(options.totalBatches, 1));
  const isReduceStage = options.stage === 'reduce';

  return [
    `You are an academic note assistant. Prompt version: ${NOTE_DISTILL_PROMPT_VERSION}.`,
    isReduceStage
      ? `Reduce stage: merge ${totalBatches} ordered intermediate digests into one faithful consolidated Markdown digest.`
      : `Map stage: extract a faithful intermediate digest for batch ${batchIndex} of ${totalBatches}.`,
    `Output language rule: ${languageRule}`,
    `Selected distill mode: ${mode}.`,
    '- If userFocus is provided in the input, prioritize it while preserving all source evidence.',
    'This is an intermediate step. Output plain Markdown only; do not output JSON, code fences, or explanatory commentary.',
    'Preserve every core point, exact LaTeX formula, symbol definition, unit, numerical value, baseline, operating condition, table finding, limitation, and conclusion in this input.',
    'Deduplicate only genuine repetition. Never invent facts, formulas, symbols, units, or conclusions.',
    'Cover the input from beginning to end; do not drop later details.',
    options.hasSectionPath === true
      ? 'A section path is available in the input; use it only for local terminology and context.'
      : 'Do not infer a section path that is not present in the input.',
    '- Use $...$ for inline math and standalone $$...$$ paragraphs for display math.',
    '- Use standard GFM tables with consistent columns when preserving tabular evidence.',
  ].join('\n');
}

function buildNoteDistillReducePrompt(options = {}) {
  const mode = normalizeDistillMode(options.distillMode);
  const languageRule = resolveDistillLanguageInstruction(options.outputLanguage);
  const batchCount = normalizeBatchNumber(options.batchCount, 1);
  const isAppend = options.isAppend === true;

  if (options.intermediate === true) {
    return buildNoteDistillMapPrompt({
      ...options,
      stage: 'reduce',
      batchIndex: 1,
      totalBatches: batchCount,
    });
  }

  return [
    `You are an academic note assistant. Prompt version: ${NOTE_DISTILL_PROMPT_VERSION}.`,
    `Reduce stage: merge ${batchCount} ordered intermediate digests into ONE coherent excerpt card.`,
    `Output language rule: ${languageRule}`,
    `Selected distill mode: ${mode}.`,
    '- If userFocus is provided in the input, prioritize it while preserving all source evidence.',
    'Remove duplication while preserving every major point, exact LaTeX formula, symbol/unit, quantitative finding, baseline, condition, and conclusion from all digests.',
    'If digests conflict, keep both values and note the source context instead of silently reconciling them.',
    'Never invent facts, formulas, symbols, units, assumptions, references, or external conclusions.',
    options.hasSectionPath === true
      ? 'A section path is available; use it only to disambiguate local terminology.'
      : 'Do not infer a section path that is not present in the input.',
    isAppend
      ? 'Use appendContext.cardTitle and appendContext.existingSummary as context, focus on incremental content, avoid repeating existing background, and keep terminology consistent.'
      : 'Create a new card with only the minimum context required for clarity.',
    'Tiptap Markdown contract:',
    '- Use $...$ only for inline math.',
    '- Put standalone formulas in their own paragraphs with blank lines around them: $$\n...\n$$.',
    '- Use standard GFM tables with the same number of cells in every row.',
    '- Do not emit a top-level # heading; use at most ### headings or bold lead-ins.',
    'Work silently, then output ONLY one valid JSON object. Do not output code fences, comments, <think> blocks, or explanatory text outside JSON.',
    'Return exactly this JSON shape:',
    '{"title":"<=30 character precise title","kind":"definition|method|equation|result|background|synthesis","text":"Markdown body","suggestedTags":["tag 1","tag 2"]}',
    'The title must identify the core object plus mechanism or conclusion. suggestedTags may contain at most 3 concise tags.',
    'Escape LaTeX backslashes inside JSON strings (for example, "\\\\alpha" and "\\\\frac{a}{b}").',
  ].join('\n');
}

function notePolishText(value) {
  return typeof value === 'string'
    ? value.trim().slice(0, MAX_NOTE_DISTILL_TEXT_CHARS)
    : '';
}

function looksLikeMalformedJsonPayload(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (/^[[{]/.test(trimmed)) return true;
  if (/"(?:title|text)"\s*:/.test(trimmed)) return true;
  if (/^```json\b/i.test(trimmed)) return true;
  return false;
}

function createDistillError(code, message) {
  /** @type {Error & { code?: string }} */
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  return err;
}

function normalizeNoteDistillKind(value) {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  return NOTE_DISTILL_KINDS.includes(normalized) ? normalized : undefined;
}

function normalizeSuggestedTags(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const tags = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const tag = item.replace(/^#+/, '').trim().slice(0, 20);
    if (!tag) continue;
    const key = tag.toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
    if (tags.length >= 3) break;
  }
  return tags;
}

/**
 * Parses distilled note output safely.
 * Never writes broken/raw JSON strings into a user's note; throws a clean error when JSON is malformed.
 */
function parseNoteDistillResponse(value) {
  const raw = notePolishText(value);
  if (!raw) {
    throw createDistillError('NOTE_DISTILL_EMPTY', '模型没有返回可用的提炼内容，请重试。');
  }

  try {
    const parsed = parseJsonObjectTolerant(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw createDistillError('NOTE_DISTILL_INVALID_JSON', '模型返回格式异常，请重试。');
    }
    const text = notePolishText(parsed.text);
    const title = typeof parsed.title === 'string'
      ? parsed.title.replace(/\s+/g, ' ').trim().slice(0, 30)
      : '';
    if (!text) {
      throw createDistillError('NOTE_DISTILL_INVALID_JSON', '模型返回的提炼正文为空，请重试。');
    }
    return {
      title,
      text,
      kind: normalizeNoteDistillKind(parsed.kind),
      suggestedTags: normalizeSuggestedTags(parsed.suggestedTags),
    };
  } catch (error) {
    if (error instanceof Error && /^NOTE_DISTILL_/.test(error.message)) {
      throw error;
    }

    const stripped = stripUnclosedThinkTags(raw)
      .replace(/^```(?:markdown|md)?\s*/i, '')
      .replace(/```\s*$/i, '')
      .trim();

    if (!stripped || looksLikeMalformedJsonPayload(stripped)) {
      throw createDistillError('NOTE_DISTILL_INVALID_JSON', '模型返回的提炼结果格式异常（非有效 JSON），未写入笔记，请重试。');
    }

    // Only accept clean non-JSON Markdown when a provider ignored response_format completely.
    return {
      title: '',
      text: stripped,
      kind: undefined,
      suggestedTags: [],
    };
  }
}

module.exports = {
  NOTE_DISTILL_PROMPT_VERSION,
  MAX_NOTE_DISTILL_TEXT_CHARS,
  buildNoteDistillMapPrompt,
  buildNoteDistillPrompt,
  buildNoteDistillReducePrompt,
  notePolishText,
  parseNoteDistillResponse,
};
