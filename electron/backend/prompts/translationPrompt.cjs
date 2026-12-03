'use strict';

const { PROMPT_VERSIONS } = require('../../../src/shared/promptVersions.cjs');
const { parseJsonObjectTolerant } = require('./jsonHelpers.cjs');

const TRANSLATION_PROMPT_VERSION = PROMPT_VERSIONS.translation;

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeTargetLanguage(value, fallback = 'Simplified Chinese') {
  const cleaned = cleanString(value);
  if (!cleaned) return fallback;
  if (/^(?:chinese|zh|zh-cn|简体中文|中文)$/i.test(cleaned)) {
    return 'Simplified Chinese';
  }
  return cleaned;
}

function formatGlossaryInstructions(glossary, styleRules) {
  const parts = [];

  if (Array.isArray(glossary) && glossary.length > 0) {
    const lines = glossary
      .map((entry) => {
        if (!entry || typeof entry !== 'object') return '';
        const source = cleanString(entry.source);
        const target = cleanString(entry.target);
        return source && target ? `- ${source} => ${target}` : '';
      })
      .filter(Boolean)
      .slice(0, 100);
    if (lines.length > 0) {
      parts.push(`Preferred terminology glossary (follow consistently):\n${lines.join('\n')}`);
    }
  } else if (typeof glossary === 'string' && glossary.trim()) {
    parts.push(`Preferred terminology glossary (follow consistently):\n${glossary.trim().slice(0, 3000)}`);
  }

  const rules = cleanString(styleRules);
  if (rules) {
    parts.push(`Domain style & translation preferences:\n${rules.slice(0, 1500)}`);
  }

  return parts.join('\n\n');
}

function buildCoreTranslationLines(options = {}) {
  const sourceLanguage = cleanString(options.sourceLanguage) || 'auto';
  const targetLanguage = normalizeTargetLanguage(options.targetLanguage, 'Simplified Chinese');
  const paperTitle = cleanString(options.paperTitle).slice(0, 300);
  const tableContext = cleanString(options.tableContext).slice(0, 600);
  const glossaryBlock = formatGlossaryInstructions(options.glossary, options.styleRules);

  return [
    'You are a professional academic paper translator.',
    `Translate from ${sourceLanguage} to ${targetLanguage}.`,
    paperTitle ? `Paper context title (for domain terminology disambiguation only; do not prepend to output): "${paperTitle}".` : '',
    tableContext ? `Table context (for disambiguating short table headers/cells only; do not prepend or repeat in output): ${tableContext}` : '',
    'Core academic translation rules:',
    '- Use precise, fluent academic prose suitable for scholarly publications.',
    '- Preserve the original meaning, technical terminology, citations (e.g., [1], (Smith, 2023)), inline/display LaTeX equations ($...$, $$...$$), variable names, units, numbers, URLs, and Markdown structure (including GFM table pipes `| ... |` and separator rows `| --- |`) exactly.',
    tableContext
      ? '- For table headers and cell labels: use concise scholarly table phrasing (do not expand short labels into full sentences), preserve inline HTML formatting tags (<sup>, <sub>, <strong>, <em>, <br>) and line breaks exactly, and never alter numbers, units, or formulas.'
      : '',
    '- Keep established acronyms, model/dataset names, and code identifiers intact unless a standard translation is specified in the glossary.',
    '- Do not add explanations, comments, summaries, role labels, or <think> content.',
    glossaryBlock,
  ].filter(Boolean);
}

function buildAcademicTranslationPrompt(options = {}) {
  if (options.translationKind === 'title') {
    return buildTitleTranslationPrompt(options);
  }
  return [
    ...buildCoreTranslationLines(options),
    'Output constraints: Return ONLY the final translated text without code fences or extra wrappers.',
  ].join('\n');
}

function buildTitleTranslationPrompt(options = {}) {
  const sourceLanguage = cleanString(options.sourceLanguage) || 'auto';
  const targetLanguage = normalizeTargetLanguage(options.targetLanguage, 'Simplified Chinese');
  const glossaryBlock = formatGlossaryInstructions(options.glossary, options.styleRules);

  return [
    'You are a professional academic paper title translator.',
    `Translate the paper title from ${sourceLanguage} to ${targetLanguage}.`,
    'Title translation rules:',
    '- Produce a single concise, publication-grade scholarly title.',
    '- Preserve model names, dataset names, acronyms, chemical/math symbols, and proper nouns accurately.',
    '- Do NOT add trailing periods, quotes, explanations, subtitles, Markdown wrappers, or <think> blocks.',
    glossaryBlock,
    'Return ONLY the translated title line.',
  ].filter(Boolean).join('\n');
}

function buildBatchTranslationPrompt(options = {}) {
  return [
    ...buildCoreTranslationLines(options),
    'Batch JSON output contract:',
    '- Return ONLY a valid JSON object: {"blocks":[{"blockId":"<input blockId>","translatedText":"<translation>"}]}.',
    '- Return exactly one entry per input block, preserving every blockId and input order.',
    '- CRITICAL: Properly escape all backslashes inside JSON strings (especially LaTeX commands like "\\\\alpha", "\\\\frac{a}{b}", "\\\\sum") and escape double quotes as \\".',
    '- Do not wrap the JSON in Markdown code fences or add any commentary.',
  ].join('\n');
}

/**
 * Parses batch translation output accepting {blocks:[...]}, bare array, or {translations:{id:text}}.
 * Tolerates unescaped LaTeX backslashes via parseJsonObjectTolerant.
 */
function parseTranslationBatchOutput(text, blocks) {
  let parsed;
  try {
    parsed = parseJsonObjectTolerant(text);
  } catch {
    throw new Error('Translation output was not valid JSON');
  }

  let entries = [];
  if (Array.isArray(parsed)) {
    entries = parsed;
  } else if (parsed && Array.isArray(parsed.blocks)) {
    entries = parsed.blocks;
  } else if (parsed && parsed.translations && typeof parsed.translations === 'object') {
    entries = Object.entries(parsed.translations).map(([blockId, translatedText]) => ({
      blockId,
      translatedText,
    }));
  }

  const byId = new Map();
  entries.forEach((entry, index) => {
    if (!entry || typeof entry !== 'object') return;
    const blockId = cleanString(entry.blockId ?? entry.block_id ?? entry.id);
    const translatedText = typeof entry.translatedText === 'string'
      ? entry.translatedText
      : typeof entry.translated_text === 'string'
        ? entry.translated_text
        : typeof entry.text === 'string'
          ? entry.text
          : '';
    if (!translatedText.trim()) return;
    if (blockId) {
      byId.set(blockId, translatedText);
    } else if (blocks[index]) {
      byId.set(blocks[index].blockId, translatedText);
    }
  });

  if (byId.size > 0) {
    return blocks.map((block) => ({
      blockId: block.blockId,
      translatedText: byId.get(block.blockId) ?? '',
    }));
  }

  throw new Error('Translation output was not valid JSON');
}

module.exports = {
  TRANSLATION_PROMPT_VERSION,
  buildAcademicTranslationPrompt,
  buildBatchTranslationPrompt,
  buildTitleTranslationPrompt,
  formatGlossaryInstructions,
  parseTranslationBatchOutput,
};
