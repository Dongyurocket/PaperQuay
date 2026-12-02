'use strict';

const { PROMPT_VERSIONS } = require('../../../src/shared/promptVersions.cjs');
const { stripUnclosedThinkTags } = require('../../../src/shared/blockReparseSanitizer.cjs');
const { parseJsonObjectTolerant } = require('./jsonHelpers.cjs');

const NOTE_DISTILL_PROMPT_VERSION = PROMPT_VERSIONS.noteDistill;

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function resolveDistillLanguageInstruction(outputLanguage) {
  const lang = cleanString(outputLanguage);
  if (!lang || lang === 'follow-excerpt') {
    return 'Keep the excerpt language: Chinese excerpt → Simplified Chinese note; English excerpt → English note.';
  }
  const normalized = /^(?:chinese|zh|zh-cn|简体中文|中文)$/i.test(lang) ? 'Simplified Chinese' : lang;
  return `Write both "title" and "text" in ${normalized} (even if the source excerpt is in another language, translate/paraphrase faithfully while keeping key original technical terms in parentheses when helpful).`;
}

function buildNoteDistillPrompt(options = {}) {
  const languageRule = resolveDistillLanguageInstruction(options.outputLanguage);

  return [
    'You are an academic note assistant distilling a PDF excerpt into a structured excerpt card.',
    'Work in two steps silently, then output ONLY the final JSON object:',
    'Step 1 (recognize): identify what the excerpt is (definition / method / result / claim / dataset / equation / background) and clean up OCR or layout artifacts (broken line wraps, hyphenation, split words) without altering meaning.',
    'Step 2 (distill): rewrite the excerpt as a self-contained distilled note.',
    'Rules:',
    '- Paraphrase in your own words; do NOT copy sentences verbatim. Keep technical terms, numbers, equations, and conclusions exact.',
    '- Never add facts, interpretations, or references beyond the excerpt itself.',
    `- ${languageRule}`,
    '- title: a specific short title (≤ 30 characters) naming the distilled point; never use generic words like "摘录" or "Note".',
    '- text: rich, concise Markdown — may use **bold**, *italic*, inline/display LaTeX ($...$, $$...$$), blockquotes (> ...), bullets, or compact tables when the excerpt is tabular.',
    '- Escape backslashes in LaTeX expressions inside JSON strings (e.g. "\\\\alpha", "\\\\frac{a}{b}").',
    'Return a JSON object only: {"title":"...", "text":"distilled Markdown"}. No code fences, comments, or <think> output.',
  ].join('\n');
}

function notePolishText(value) {
  return typeof value === 'string' ? value.trim().slice(0, 60_000) : '';
}

function looksLikeMalformedJsonPayload(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (/^[\[{]/.test(trimmed)) return true;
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
      ? parsed.title.replace(/\s+/g, ' ').trim().slice(0, 60)
      : '';
    if (!text) {
      throw createDistillError('NOTE_DISTILL_INVALID_JSON', '模型返回的提炼正文为空，请重试。');
    }
    return { title, text };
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
    };
  }
}

module.exports = {
  NOTE_DISTILL_PROMPT_VERSION,
  buildNoteDistillPrompt,
  notePolishText,
  parseNoteDistillResponse,
};
