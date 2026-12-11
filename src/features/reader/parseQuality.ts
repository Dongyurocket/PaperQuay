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
