'use strict';

const DEFAULT_DISTILL_CONTEXT_WINDOW = 32_000;
const MIN_DISTILL_INPUT_TOKENS = 2_500;
const DISTILL_SYSTEM_OVERHEAD_TOKENS = 1_800;

function estimateTextTokens(text) {
  if (!text) return 0;
  const str = String(text);
  let cjk = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0x2e80 && code <= 0x9fff) cjk += 1;
  }
  const nonCjk = str.length - cjk;
  // Conservative estimate: CJK ~1.2 tokens/char, Latin ~1 token / 3.5 chars
  return Math.ceil(cjk * 1.2 + nonCjk / 3.5);
}

function resolveDistillTokenBudget(options = {}) {
  const rawContextWindow = Number(options.contextWindow);
  const contextWindow = Number.isFinite(rawContextWindow) && rawContextWindow > 0
    ? Math.trunc(rawContextWindow)
    : DEFAULT_DISTILL_CONTEXT_WINDOW;
  const rawMaxOutputTokens = Number(options.maxOutputTokens);
  const reservedOutputTokens = Number.isFinite(rawMaxOutputTokens) && rawMaxOutputTokens > 0
    ? Math.min(Math.trunc(rawMaxOutputTokens), Math.floor(contextWindow * 0.4))
    : Math.min(4_096, Math.floor(contextWindow * 0.25));
  const inputTokenBudget = Math.max(
    MIN_DISTILL_INPUT_TOKENS,
    Math.floor((contextWindow - reservedOutputTokens - DISTILL_SYSTEM_OVERHEAD_TOKENS) * 0.82),
  );

  return {
    contextWindow,
    reservedOutputTokens,
    inputTokenBudget,
    chunkTokenBudget: Math.max(1_500, Math.floor(inputTokenBudget * 0.72)),
    appendSummaryMaxTokens: Math.min(2_500, Math.max(400, Math.floor(inputTokenBudget * 0.2))),
  };
}

/** Protected math/table ranges used to avoid cutting semantic units in half. */
function collectProtectedTextRanges(text) {
  const source = String(text ?? '');
  const ranges = [];
  const mathPattern = /(?<!\\)\$\$[\s\S]*?(?<!\\)\$\$|(?<!\\)\$[^$\n]*?(?<!\\)\$/g;

  for (const match of source.matchAll(mathPattern)) {
    if (match.index === undefined) continue;
    ranges.push({ start: match.index, end: match.index + match[0].length });
  }

  let lineStart = 0;
  for (const line of source.split('\n')) {
    if (/^\s*\|/.test(line)) {
      ranges.push({ start: lineStart, end: lineStart + line.length });
    }
    lineStart += line.length + 1;
  }

  ranges.sort((left, right) => left.start - right.start || left.end - right.end);
  const merged = [];
  for (const range of ranges) {
    const previous = merged[merged.length - 1];
    if (previous && range.start <= previous.end) {
      previous.end = Math.max(previous.end, range.end);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

function findMaxCharIndexForTokenBudget(text, maxTokens) {
  if (maxTokens <= 0) return 0;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateTextTokens(text.slice(0, mid)) <= maxTokens) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return low;
}

/**
 * Trim text to a token budget, preferring word/line/math boundaries over arbitrary cuts.
 * The returned string is estimated to stay within maxTokens.
 */
function trimTextToTokenBudget(text, maxTokens) {
  const source = typeof text === 'string' ? text : String(text ?? '');
  const limit = Math.max(0, Math.floor(Number(maxTokens) || 0));
  if (!source || limit <= 0) return '';
  if (estimateTextTokens(source) <= limit) return source;

  let cut = findMaxCharIndexForTokenBudget(source, limit);
  if (cut <= 0) return '';

  const protectedRanges = collectProtectedTextRanges(source);
  const containingRange = protectedRanges.find((range) => range.start < cut && range.end > cut);
  if (containingRange) {
    cut = containingRange.start;
  }

  if (cut <= 0) return '';

  const boundaryWindowStart = Math.max(0, cut - 160);
  const lineBreak = source.lastIndexOf('\n', cut - 1);
  const spaceBreak = Math.max(
    source.lastIndexOf(' ', cut - 1),
    source.lastIndexOf('\t', cut - 1),
  );
  const bestBreak = Math.max(lineBreak, spaceBreak);
  if (bestBreak > boundaryWindowStart) {
    cut = bestBreak;
  }

  return source.slice(0, cut).trimEnd();
}

module.exports = {
  DEFAULT_DISTILL_CONTEXT_WINDOW,
  MIN_DISTILL_INPUT_TOKENS,
  DISTILL_SYSTEM_OVERHEAD_TOKENS,
  collectProtectedTextRanges,
  estimateTextTokens,
  findMaxCharIndexForTokenBudget,
  resolveDistillTokenBudget,
  trimTextToTokenBudget,
};
