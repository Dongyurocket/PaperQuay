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

function countMatches(text: string, expression: RegExp): number {
  return [...text.matchAll(expression)].length;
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
  const rawPages = Array.isArray(options.rawPages) ? options.rawPages : currentPages;
  const getTexts = (source: MineruPage[]) => source.flatMap((page) => page
    .filter((block) => !isPageDecorationBlockType(block.type))
    .map(getBlockText));
  const rawTexts = getTexts(rawPages);
  const remainingTexts = getTexts(currentPages);
  const rawText = rawTexts.join('\n');
  const remainingText = remainingTexts.join('\n');
  const normalizedRemaining = normalizeDisplayTypography(remainingText);
  const fffdRemaining = countMatches(remainingText, /\uFFFD/gu);
  const letterCount = countMatches(remainingText, /[\p{L}\p{N}]/gu);
  const latinCjkCount = countMatches(remainingText, /[A-Za-z\u4e00-\u9fff]/gu);
  const exoticCmapCount = letterCount > 0 && latinCjkCount / letterCount >= 0.7
    // eslint-disable-next-line no-misleading-character-class -- Indic combining marks are counted as independent corrupted PDF glyphs.
    ? countMatches(remainingText, /[\u0D80-\u0DFF\u0900-\u0D7F\u1200-\u137F]/gu)
    : 0;

  return {
    fffdRaw: countMatches(rawText, /\uFFFD/gu),
    fffdRemaining,
    fffdBlocks: remainingTexts.filter((text) => text.includes('\uFFFD')).length,
    puaRaw: countMatches(rawText, /[\uE000-\uF8FF]/gu),
    puaRemaining: countMatches(normalizedRemaining, /[\uE000-\uF8FF]/gu),
    ucs2TruncFixed: Math.max(
      0,
      countMatches(rawText, /[\uD400-\uD7A3]/gu)
        - countMatches(normalizeDisplayTypography(rawText), /[\uD400-\uD7A3]/gu),
    ),
    exoticCmapCount,
    fDropCount: countMatches(
      remainingText,
      /\b(?:diferent|diferently|diference|diferences|coeficient|coeficients|eficien(?:t|cy|cies)|efect(?:s|ive|ively|ed|ing)?|afect(?:s|ed|ing)?|suficien(?:t|tly|cy)|takeof|tradeof)\b/giu,
    ),
    katexDegradedCount: options.checkKatex
      ? countDegradedEquations(currentPages, Math.max(0, options.maxKatexBlocks ?? 500))
      : 0,
    pdfjsRecoveredSlots: Math.max(0, options.pdfjsRecoveredSlots ?? 0),
    assessedAt: new Date().toISOString(),
  };
}
