import type { MineruPage } from '../../types/reader';
import { isPageDecorationBlockType, normalizeDisplayTypography } from '../../shared/typographyNormalize.cjs';
import { renderAcademicKatex } from '../../utils/katexConfig.ts';

export interface MineruParseQualitySummary {
  fffdRaw: number;
  fffdRemaining: number;
  fffdBlocks: number;
  puaRaw: number;
  puaRemaining: number;
  ucs2TruncFixed: number;
  exoticCmapCount: number;
  fDropCount: number;
  katexDegradedCount: number;
  pdfjsRecoveredSlots: number;
  assessedAt: string;
}

export interface MineruParseQualityOptions {
  rawPages?: MineruPage[];
  pdfjsRecoveredSlots?: number;
  checkKatex?: boolean;
  maxKatexBlocks?: number;
}

function collectStrings(value: unknown, output: string[]): void {
  if (typeof value === 'string') {
    output.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, output);
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (key !== 'type') collectStrings(item, output);
    }
  }
}

const UNICODE_LETTER_OR_NUMBER_CHAR = /^[\p{L}\p{N}]$/u;
const F_DROP_PATTERN = /\b(?:diferent|diferently|diference|diferences|coeficient|coeficients|eficien(?:t|cy|cies)|efect(?:s|ive|ively|ed|ing)?|afect(?:s|ed|ing)?|suficien(?:t|tly|cy)|takeof|tradeof)\b/giu;

function countCharCode(text: string, targetCode: number): number {
  const target = String.fromCharCode(targetCode);
  let count = 0;
  let cursor = text.indexOf(target);
  while (cursor >= 0) {
    count += 1;
    cursor = text.indexOf(target, cursor + 1);
  }
  return count;
}

function countCodeUnitRange(text: string, minCode: number, maxCode: number): number {
  let count = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= minCode && code <= maxCode) {
      count += 1;
    }
  }
  return count;
}

function countRegexExec(text: string, expression: RegExp): number {
  expression.lastIndex = 0;
  let count = 0;
  try {
    while (expression.exec(text) !== null) {
      count += 1;
    }
  } finally {
    expression.lastIndex = 0;
  }
  return count;
}

function scanScriptAndExoticCmapCounts(text: string): {
  letterCount: number;
  latinCjkCount: number;
  exoticCmapCount: number;
} {
  let letterCount = 0;
  let latinCjkCount = 0;
  let exoticRawCount = 0;

  for (let index = 0; index < text.length;) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      if ((code >= 0x41 && code <= 0x5A) || (code >= 0x61 && code <= 0x7A)) {
        letterCount += 1;
        latinCjkCount += 1;
      } else if (code >= 0x30 && code <= 0x39) {
        letterCount += 1;
      }
      index += 1;
      continue;
    }

    if (code >= 0x4E00 && code <= 0x9FFF) {
      letterCount += 1;
      latinCjkCount += 1;
      index += 1;
      continue;
    }

    const isExotic = (code >= 0x0900 && code <= 0x0DFF) || (code >= 0x1200 && code <= 0x137F);
    if (isExotic) {
      exoticRawCount += 1;
    }

    const point = text.codePointAt(index)!;
    const width = point > 0xFFFF ? 2 : 1;
    const char = width === 2 ? text.slice(index, index + 2) : text[index];
    if (UNICODE_LETTER_OR_NUMBER_CHAR.test(char)) {
      letterCount += 1;
    }
    index += width;
  }

  return {
    letterCount,
    latinCjkCount,
    exoticCmapCount: letterCount > 0 && latinCjkCount / letterCount >= 0.7 ? exoticRawCount : 0,
  };
}

function extractNonDecorationBlockTexts(pages: MineruPage[]): string[] {
  const output: string[] = [];
  for (const page of pages) {
    for (const block of page) {
      if (!isPageDecorationBlockType(block.type)) {
        output.push(getBlockText(block));
      }
    }
  }
  return output;
}

function getBlockText(block: MineruPage[number]): string {
  const parts: string[] = [];
  collectStrings(block.content, parts);
  return parts.join('\n');
}

function countDegradedEquations(pages: MineruPage[], maxBlocks: number): number {
  let checked = 0;
  let degraded = 0;
  let totalChars = 0;
  for (const page of pages) {
    for (const block of page) {
      if (isPageDecorationBlockType(block.type)) continue;
      const equations: string[] = [];
      const visit = (value: unknown): void => {
        if (!value || typeof value !== 'object') return;
        if (Array.isArray(value)) {
          for (const item of value) visit(item);
          return;
        }
        const record = value as Record<string, unknown>;
        if ((record.type === 'equation' || record.type === 'equation_inline') &&
          typeof (record.math_content ?? record.content) === 'string') {
          equations.push(String(record.math_content ?? record.content));
          return;
        }
        for (const [key, item] of Object.entries(record)) if (key !== 'type') visit(item);
      };
      visit(block.content);
      if (block.type === 'equation') {
        const content = block.content && typeof block.content === 'object'
          ? block.content as Record<string, unknown>
          : {};
        const blockEquationText = content.math_content ?? content.content;
        const equationText = typeof blockEquationText === 'string'
          ? blockEquationText
          : getBlockText(block);
        if (equationText && !equations.includes(equationText)) equations.push(equationText);
      }
      for (const latex of equations) {
        if (checked >= maxBlocks || totalChars + latex.length > 100_000) return degraded;
        checked += 1;
        totalChars += latex.length;
        try {
          if (renderAcademicKatex(latex, { displayMode: block.type === 'equation' }).degraded) degraded += 1;
        } catch {
          degraded += 1;
        }
      }
    }
  }
  return degraded;
}

export interface BlockParseQualityMetrics {
  fffdCount: number;
  hasFffd: boolean;
  puaRaw: number;
  puaRemaining: number;
  ucs2TruncFixed: number;
  letterCount: number;
  latinCjkCount: number;
  exoticRawCount: number;
  hasExoticCmapChar: boolean;
  fDropCount: number;
}

export interface MineruParseQualityIncrementalState {
  fffdRemaining: number;
  fffdBlocks: number;
  puaRaw: number;
  puaRemaining: number;
  ucs2TruncFixed: number;
  letterCount: number;
  latinCjkCount: number;
  exoticRawCount: number;
  fDropCount: number;
  fffdBlockIds: Set<string>;
  exoticBlockIds: Set<string>;
  metricsByBlockId: Map<string, BlockParseQualityMetrics>;
}

export interface MineruParseQualityAssessment {
  summary: MineruParseQualitySummary;
  residualBlockIds: string[];
  state: MineruParseQualityIncrementalState;
}

export interface ChunkedParseQualityOptions {
  blockOverrides?: Readonly<Record<string, string>>;
  pdfjsRecoveredSlots?: number;
  chunkSize?: number;
  signal?: AbortSignal;
  scheduleChunk?: (callback: () => void) => () => void;
}

const ZERO_BLOCK_QUALITY_METRICS: BlockParseQualityMetrics = Object.freeze({
  fffdCount: 0,
  hasFffd: false,
  puaRaw: 0,
  puaRemaining: 0,
  ucs2TruncFixed: 0,
  letterCount: 0,
  latinCjkCount: 0,
  exoticRawCount: 0,
  hasExoticCmapChar: false,
  fDropCount: 0,
});

export function createEmptyParseQualitySummary(
  pdfjsRecoveredSlots = 0,
): MineruParseQualitySummary {
  return {
    fffdRaw: 0,
    fffdRemaining: 0,
    fffdBlocks: 0,
    puaRaw: 0,
    puaRemaining: 0,
    ucs2TruncFixed: 0,
    exoticCmapCount: 0,
    fDropCount: 0,
    katexDegradedCount: 0,
    pdfjsRecoveredSlots: Math.max(0, pdfjsRecoveredSlots),
    assessedAt: new Date().toISOString(),
  };
}

function scanScriptAndExoticCmapRawCounts(text: string): {
  letterCount: number;
  latinCjkCount: number;
  exoticRawCount: number;
} {
  let letterCount = 0;
  let latinCjkCount = 0;
  let exoticRawCount = 0;

  for (let index = 0; index < text.length;) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      if ((code >= 0x41 && code <= 0x5A) || (code >= 0x61 && code <= 0x7A)) {
        letterCount += 1;
        latinCjkCount += 1;
      } else if (code >= 0x30 && code <= 0x39) {
        letterCount += 1;
      }
      index += 1;
      continue;
    }

    if (code >= 0x4E00 && code <= 0x9FFF) {
      letterCount += 1;
      latinCjkCount += 1;
      index += 1;
      continue;
    }

    const isExotic = (code >= 0x0900 && code <= 0x0DFF) || (code >= 0x1200 && code <= 0x137F);
    if (isExotic) {
      exoticRawCount += 1;
    }

    const point = text.codePointAt(index)!;
    const width = point > 0xFFFF ? 2 : 1;
    const char = width === 2 ? text.slice(index, index + 2) : text[index];
    if (UNICODE_LETTER_OR_NUMBER_CHAR.test(char)) {
      letterCount += 1;
    }
    index += width;
  }

  return {
    letterCount,
    latinCjkCount,
    exoticRawCount,
  };
}

/** Lightweight single-block parse quality evaluation for chunked scans and O(1) edits. */
export function assessBlockParseQuality(
  block: MineruPage[number],
  overrideText?: string,
): BlockParseQualityMetrics {
  if (isPageDecorationBlockType(block.type)) {
    return ZERO_BLOCK_QUALITY_METRICS;
  }

  const effectiveOverride = overrideText || (block as { textOverride?: string }).textOverride;
  const text = effectiveOverride ? effectiveOverride : getBlockText(block);
  if (!text) {
    return ZERO_BLOCK_QUALITY_METRICS;
  }

  const fffdCount = countCharCode(text, 0xFFFD);
  const puaRaw = countCodeUnitRange(text, 0xE000, 0xF8FF);
  const rawUcs2Count = countCodeUnitRange(text, 0xD400, 0xD7A3);

  let puaRemaining = 0;
  let ucs2TruncFixed = 0;
  if (puaRaw > 0 || rawUcs2Count > 0) {
    const normalized = normalizeDisplayTypography(text);
    if (puaRaw > 0) {
      puaRemaining = countCodeUnitRange(normalized, 0xE000, 0xF8FF);
    }
    if (rawUcs2Count > 0) {
      ucs2TruncFixed = Math.max(0, rawUcs2Count - countCodeUnitRange(normalized, 0xD400, 0xD7A3));
    }
  }

  const { letterCount, latinCjkCount, exoticRawCount } = scanScriptAndExoticCmapRawCounts(text);
  const fDropCount = countRegexExec(text, F_DROP_PATTERN);

  return {
    fffdCount,
    hasFffd: fffdCount > 0,
    puaRaw,
    puaRemaining,
    ucs2TruncFixed,
    letterCount,
    latinCjkCount,
    exoticRawCount,
    hasExoticCmapChar: exoticRawCount > 0,
    fDropCount,
  };
}

export function createParseQualityIncrementalState(): MineruParseQualityIncrementalState {
  return {
    fffdRemaining: 0,
    fffdBlocks: 0,
    puaRaw: 0,
    puaRemaining: 0,
    ucs2TruncFixed: 0,
    letterCount: 0,
    latinCjkCount: 0,
    exoticRawCount: 0,
    fDropCount: 0,
    fffdBlockIds: new Set<string>(),
    exoticBlockIds: new Set<string>(),
    metricsByBlockId: new Map<string, BlockParseQualityMetrics>(),
  };
}

function addBlockMetricsToState(
  state: MineruParseQualityIncrementalState,
  blockId: string,
  metrics: BlockParseQualityMetrics,
): void {
  state.fffdRemaining += metrics.fffdCount;
  if (metrics.hasFffd) {
    state.fffdBlocks += 1;
    state.fffdBlockIds.add(blockId);
  }
  state.puaRaw += metrics.puaRaw;
  state.puaRemaining += metrics.puaRemaining;
  state.ucs2TruncFixed += metrics.ucs2TruncFixed;
  state.letterCount += metrics.letterCount;
  state.latinCjkCount += metrics.latinCjkCount;
  state.exoticRawCount += metrics.exoticRawCount;
  if (metrics.hasExoticCmapChar) {
    state.exoticBlockIds.add(blockId);
  }
  state.fDropCount += metrics.fDropCount;
  state.metricsByBlockId.set(blockId, metrics);
}

function removeBlockMetricsFromState(
  state: MineruParseQualityIncrementalState,
  blockId: string,
): void {
  const previous = state.metricsByBlockId.get(blockId);
  if (!previous) {
    return;
  }
  state.fffdRemaining = Math.max(0, state.fffdRemaining - previous.fffdCount);
  if (previous.hasFffd) {
    state.fffdBlocks = Math.max(0, state.fffdBlocks - 1);
    state.fffdBlockIds.delete(blockId);
  }
  state.puaRaw = Math.max(0, state.puaRaw - previous.puaRaw);
  state.puaRemaining = Math.max(0, state.puaRemaining - previous.puaRemaining);
  state.ucs2TruncFixed = Math.max(0, state.ucs2TruncFixed - previous.ucs2TruncFixed);
  state.letterCount = Math.max(0, state.letterCount - previous.letterCount);
  state.latinCjkCount = Math.max(0, state.latinCjkCount - previous.latinCjkCount);
  state.exoticRawCount = Math.max(0, state.exoticRawCount - previous.exoticRawCount);
  if (previous.hasExoticCmapChar) {
    state.exoticBlockIds.delete(blockId);
  }
  state.fDropCount = Math.max(0, state.fDropCount - previous.fDropCount);
  state.metricsByBlockId.delete(blockId);
}

/** O(1) incremental update for a single edited/restored block without rescanning the document. */
export function updateParseQualityIncrementalState<
  T extends MineruPage[number] & { blockId: string },
>(
  state: MineruParseQualityIncrementalState,
  block: T,
  overrideText?: string,
): void {
  removeBlockMetricsFromState(state, block.blockId);
  const nextMetrics = assessBlockParseQuality(block, overrideText);
  addBlockMetricsToState(state, block.blockId, nextMetrics);
}

export function finalizeParseQualityIncrementalState(
  state: MineruParseQualityIncrementalState,
  options: {
    pdfjsRecoveredSlots?: number;
    blockIndexById?: ReadonlyMap<string, number>;
  } = {},
): MineruParseQualityAssessment {
  const exoticCmapCount =
    state.letterCount > 0 && state.latinCjkCount / state.letterCount >= 0.7
      ? state.exoticRawCount
      : 0;
  const includeExotic = exoticCmapCount >= 3;

  let residualBlockIds: string[];
  if (!includeExotic || state.exoticBlockIds.size === 0) {
    residualBlockIds = Array.from(state.fffdBlockIds);
  } else if (state.fffdBlockIds.size === 0) {
    residualBlockIds = Array.from(state.exoticBlockIds);
  } else {
    const merged = new Set<string>(state.fffdBlockIds);
    for (const id of state.exoticBlockIds) {
      merged.add(id);
    }
    residualBlockIds = Array.from(merged);
  }

  if (options.blockIndexById && residualBlockIds.length > 1) {
    const indexById = options.blockIndexById;
    residualBlockIds.sort(
      (left, right) => (indexById.get(left) ?? Number.MAX_SAFE_INTEGER) - (indexById.get(right) ?? Number.MAX_SAFE_INTEGER),
    );
  }

  return {
    summary: {
      fffdRaw: state.fffdRemaining,
      fffdRemaining: state.fffdRemaining,
      fffdBlocks: state.fffdBlocks,
      puaRaw: state.puaRaw,
      puaRemaining: state.puaRemaining,
      ucs2TruncFixed: state.ucs2TruncFixed,
      exoticCmapCount,
      fDropCount: state.fDropCount,
      katexDegradedCount: 0,
      pdfjsRecoveredSlots: Math.max(0, options.pdfjsRecoveredSlots ?? 0),
      assessedAt: new Date().toISOString(),
    },
    residualBlockIds,
    state,
  };
}

export function assessMineruBlockListQuality<
  T extends MineruPage[number] & { blockId: string },
>(
  blocks: readonly T[],
  options: {
    blockOverrides?: Readonly<Record<string, string>>;
    pdfjsRecoveredSlots?: number;
    blockIndexById?: ReadonlyMap<string, number>;
  } = {},
): MineruParseQualityAssessment {
  const state = createParseQualityIncrementalState();
  const overrides = options.blockOverrides;
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    const metrics = assessBlockParseQuality(block, overrides?.[block.blockId]);
    addBlockMetricsToState(state, block.blockId, metrics);
  }
  return finalizeParseQualityIncrementalState(state, {
    pdfjsRecoveredSlots: options.pdfjsRecoveredSlots,
    blockIndexById: options.blockIndexById,
  });
}

function defaultScheduleQualityChunk(callback: () => void): () => void {
  const idleGlobal = globalThis as unknown as {
    requestIdleCallback?: (cb: () => void, opts?: { timeout?: number }) => number;
    cancelIdleCallback?: (handle: number) => void;
  };
  if (typeof idleGlobal.requestIdleCallback === 'function') {
    const handle = idleGlobal.requestIdleCallback(callback, { timeout: 120 });
    return () => {
      if (typeof idleGlobal.cancelIdleCallback === 'function') {
        idleGlobal.cancelIdleCallback(handle);
      }
    };
  }
  const timer = setTimeout(callback, 0);
  return () => clearTimeout(timer);
}

/**
 * Non-blocking chunked parse quality assessment for long documents (>500 blocks).
 * Yields between chunks via `requestIdleCallback` / `setTimeout` and supports clean cancellation.
 */
export function assessMineruParseQualityChunked<
  T extends MineruPage[number] & { blockId: string },
>(
  blocks: readonly T[],
  options: ChunkedParseQualityOptions = {},
): Promise<MineruParseQualityAssessment | null> {
  const {
    blockOverrides,
    pdfjsRecoveredSlots = 0,
    signal,
    scheduleChunk = defaultScheduleQualityChunk,
  } = options;
  const chunkSize = Math.max(1, Math.floor(options.chunkSize ?? 250));

  if (signal?.aborted) {
    return Promise.resolve(null);
  }

  return new Promise<MineruParseQualityAssessment | null>((resolve) => {
    const state = createParseQualityIncrementalState();
    let cursor = 0;
    let cancelScheduled: (() => void) | null = null;
    let settled = false;

    const finish = (result: MineruParseQualityAssessment | null) => {
      if (settled) return;
      settled = true;
      cancelScheduled?.();
      cancelScheduled = null;
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const onAbort = () => {
      finish(null);
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    const runChunk = () => {
      cancelScheduled = null;
      if (settled || signal?.aborted) {
        finish(null);
        return;
      }

      const end = Math.min(blocks.length, cursor + chunkSize);
      for (; cursor < end; cursor += 1) {
        const block = blocks[cursor];
        const metrics = assessBlockParseQuality(block, blockOverrides?.[block.blockId]);
        addBlockMetricsToState(state, block.blockId, metrics);
      }

      if (cursor >= blocks.length) {
        finish(finalizeParseQualityIncrementalState(state, { pdfjsRecoveredSlots }));
        return;
      }

      cancelScheduled = scheduleChunk(runChunk);
    };

    cancelScheduled = scheduleChunk(runChunk);
  });
}

export function assessMineruParseQuality(
  pages: MineruPage[],
  options: MineruParseQualityOptions = {},
): MineruParseQualitySummary {
  const currentPages = Array.isArray(pages) ? pages : [];
  const hasSeparateRawPages = Array.isArray(options.rawPages) && options.rawPages !== currentPages;
  const remainingTexts = extractNonDecorationBlockTexts(currentPages);
  const remainingText = remainingTexts.join('\n');
  const rawText = hasSeparateRawPages
    ? extractNonDecorationBlockTexts(options.rawPages!).join('\n')
    : remainingText;
  const sameText = rawText === remainingText;

  const fffdRemaining = countCharCode(remainingText, 0xFFFD);
  const fffdRaw = sameText ? fffdRemaining : countCharCode(rawText, 0xFFFD);

  let fffdBlocks = 0;
  for (const text of remainingTexts) {
    if (text.includes('\uFFFD')) {
      fffdBlocks += 1;
    }
  }

  const remainingPuaBeforeNorm = countCodeUnitRange(remainingText, 0xE000, 0xF8FF);
  const puaRaw = sameText ? remainingPuaBeforeNorm : countCodeUnitRange(rawText, 0xE000, 0xF8FF);
  const rawUcs2Count = countCodeUnitRange(rawText, 0xD400, 0xD7A3);

  let normalizedRemaining: string | null = null;
  let normalizedRaw: string | null = null;
  if (sameText) {
    if (remainingPuaBeforeNorm > 0 || rawUcs2Count > 0) {
      normalizedRemaining = normalizeDisplayTypography(remainingText);
      normalizedRaw = normalizedRemaining;
    }
  } else {
    if (remainingPuaBeforeNorm > 0) {
      normalizedRemaining = normalizeDisplayTypography(remainingText);
    }
    if (rawUcs2Count > 0) {
      normalizedRaw = normalizeDisplayTypography(rawText);
    }
  }

  const puaRemaining = normalizedRemaining !== null
    ? countCodeUnitRange(normalizedRemaining, 0xE000, 0xF8FF)
    : 0;
  const ucs2TruncFixed = rawUcs2Count > 0 && normalizedRaw !== null
    ? Math.max(0, rawUcs2Count - countCodeUnitRange(normalizedRaw, 0xD400, 0xD7A3))
    : 0;
  const { exoticCmapCount } = scanScriptAndExoticCmapCounts(remainingText);

  return {
    fffdRaw,
    fffdRemaining,
    fffdBlocks,
    puaRaw,
    puaRemaining,
    ucs2TruncFixed,
    exoticCmapCount,
    fDropCount: countRegexExec(remainingText, F_DROP_PATTERN),
    katexDegradedCount: options.checkKatex
      ? countDegradedEquations(currentPages, Math.max(0, options.maxKatexBlocks ?? 500))
      : 0,
    pdfjsRecoveredSlots: Math.max(0, options.pdfjsRecoveredSlots ?? 0),
    assessedAt: new Date().toISOString(),
  };
}
