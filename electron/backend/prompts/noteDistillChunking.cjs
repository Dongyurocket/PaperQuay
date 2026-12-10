'use strict';

const {
  collectProtectedTextRanges,
  estimateTextTokens,
  findMaxCharIndexForTokenBudget,
} = require('./tokenBudget.cjs');

function normalizeMaxTokens(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.max(1, Math.floor(parsed)) : 1;
}

function findContainingRange(ranges, position) {
  return ranges.find((range) => range.start < position && range.end > position);
}

function resolveSafeCandidate(cut, ranges) {
  if (cut <= 0) return 0;
  const containingRange = findContainingRange(ranges, cut);
  if (!containingRange) return cut;
  return containingRange.start > 0 ? containingRange.start : containingRange.end;
}

function findSafeCut(text, maxTokens) {
  const hardCut = Math.max(1, findMaxCharIndexForTokenBudget(text, maxTokens));
  const ranges = collectProtectedTextRanges(text);

  const paragraphStart = text.lastIndexOf('\n\n', hardCut - 1);
  if (paragraphStart >= 0) {
    const candidate = resolveSafeCandidate(paragraphStart, ranges);
    if (candidate > 0) return candidate;
  }

  const lineStart = text.lastIndexOf('\n', hardCut - 1);
  if (lineStart >= 0) {
    const candidate = resolveSafeCandidate(lineStart + 1, ranges);
    if (candidate > 0) return candidate;
  }

  const prefix = text.slice(0, hardCut);
  const sentencePattern = /[.!?。！？；;](?:\s+|$)/g;
  let sentenceCut = 0;
  for (const match of prefix.matchAll(sentencePattern)) {
    if (match.index !== undefined) {
      sentenceCut = match.index + match[0].length;
    }
  }
  if (sentenceCut > 0) {
    const candidate = resolveSafeCandidate(sentenceCut, ranges);
    if (candidate > 0) return candidate;
  }

  const whitespaceCut = Math.max(
    text.lastIndexOf(' ', hardCut - 1),
    text.lastIndexOf('\t', hardCut - 1),
  );
  if (whitespaceCut >= 0) {
    const candidate = resolveSafeCandidate(whitespaceCut + 1, ranges);
    if (candidate > 0) return candidate;
  }

  return resolveSafeCandidate(hardCut, ranges) || hardCut;
}

/**
 * Split plain text into token-bounded chunks while preserving math spans and GFM table rows.
 * A single protected unit larger than maxTokens is retained intact in its own chunk.
 */
function splitTextSafely(text, maxTokens) {
  const source = typeof text === 'string' ? text : String(text ?? '');
  const limit = normalizeMaxTokens(maxTokens);
  if (!source.trim()) return [];
  if (estimateTextTokens(source) <= limit) return [source];

  const chunks = [];
  let remaining = source;
  let guard = 0;

  while (remaining.length > 0 && guard < 100_000) {
    guard += 1;
    if (estimateTextTokens(remaining) <= limit) {
      chunks.push(remaining);
      break;
    }

    const cut = findSafeCut(remaining, limit);
    if (cut <= 0 || cut >= remaining.length) {
      chunks.push(remaining);
      break;
    }

    const chunk = remaining.slice(0, cut);
    if (chunk.trim()) chunks.push(chunk);
    remaining = remaining.slice(cut);
  }

  return chunks;
}

function normalizeBlocks(blocks) {
  if (!Array.isArray(blocks)) return [];
  return blocks
    .filter((block) => block && typeof block === 'object')
    .map((block, position) => ({
      ...block,
      index: Number.isFinite(block.index) ? Math.trunc(block.index) : position + 1,
      type: typeof block.type === 'string' ? block.type.trim().slice(0, 40) : '',
      page: Number.isFinite(block.page) ? block.page : undefined,
      text: typeof block.text === 'string' ? block.text : '',
    }))
    .filter((block) => block.text.trim());
}

function chunkBlocks(blocks, maxTokens) {
  const chunks = [];
  let currentBlocks = [];
  let currentTokens = 0;

  const flush = () => {
    if (!currentBlocks.length) return;
    chunks.push({ kind: 'blocks', blocks: currentBlocks, text: '' });
    currentBlocks = [];
    currentTokens = 0;
  };

  for (const block of blocks) {
    const blockTokens = estimateTextTokens(block.text);

    if (blockTokens > maxTokens) {
      flush();
      for (const piece of splitTextSafely(block.text, maxTokens)) {
        chunks.push({
          kind: 'blocks',
          blocks: [{ ...block, text: piece }],
          text: '',
        });
      }
      continue;
    }

    const separatorTokens = currentBlocks.length ? estimateTextTokens('\n\n') : 0;
    if (currentBlocks.length && currentTokens + separatorTokens + blockTokens > maxTokens) {
      flush();
    }

    currentBlocks.push(block);
    currentTokens += (currentBlocks.length > 1 ? estimateTextTokens('\n\n') : 0) + blockTokens;
  }

  flush();
  return chunks;
}

function chunkDistillInput(options = {}) {
  const blocks = options.blocks;
  const text = options.text;
  const limit = normalizeMaxTokens(options.maxTokens);
  const normalizedBlocks = normalizeBlocks(blocks);

  if (normalizedBlocks.length > 0) {
    return chunkBlocks(normalizedBlocks, limit);
  }

  const source = typeof text === 'string' ? text : String(text ?? '');
  return splitTextSafely(source, limit).map((chunkText) => ({
    kind: 'text',
    blocks: [],
    text: chunkText,
  }));
}

module.exports = {
  chunkDistillInput,
  splitTextSafely,
};
