'use strict';

/**
 * Tier 2: Printed Table-of-Contents (TOC) detector, parser, and PDF page-offset calibrator.
 *
 * Pure data processor (ZERO PDF.js dependency): consumes front-page visual lines
 * (or MinerU front blocks), optional `pageLabels`, and body headings, and produces
 * pure JSON `{ entries, tocPageRanges, verificationRate, chapterContinuity, maxGapRatio, pageOffset }`
 * ready for `src/shared/longDocOutline.cjs::buildDocumentOutlineTree`.
 */

const TOC_HEADER_POSITIVE_RE = /^(?:table\s+of\s+contents|brief\s+contents|detailed\s+contents|contents\s+in\s+brief|contents|summary\s+of\s+contents|目录|目\s*录|简明目录|详细目录|总目录|目次)\s*[:：]?$/i;
const TOC_HEADER_EXCLUDE_RE = /^(?:list\s+of\s+(?:figures|tables|illustrations|plates|charts|diagrams|examples|boxes|symbols|abbreviations|acronyms|notations|maps|algorithms)|figures|tables|图目录|表目录|插图目录|附表目录|插图清单|附表清单|符号表|缩略语表)\s*[:：]?$/i;
const PART_RE = /^(?:part\s+[IVX0-9A-Z]+\b|第\s*[一二三四五六七八九十百零0-9]+\s*[篇部])/i;
const CHAPTER_RE = /^(?:(?:chapter|ch\.?)\s+[0-9IVX]+\b|第\s*[一二三四五六七八九十百零0-9]+\s*章)/i;
const APPENDIX_RE = /^(?:appendix|appendices|appendixes|annex|附录|附表|附图)\b/i;
const DOTTED_RE = /^((?:[A-Z]|\d{1,3})(?:\.\d{1,3})+)(?=[\s:：.\-–—\u3400-\u9fff]|$)/;
const TOP_NUM_RE = /^(\d{1,2})(?:\s*[-–—.]\s*|\s+)(?=[A-Za-z\u3400-\u9fff])/;

/** @param {unknown} value */
function cleanText(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

/** @param {unknown} value */
function normalizeSpacedHeading(value) {
  return cleanText(value).replace(/\b[A-Z](?: [A-Z]){3,}\b/g, (run) => run.replaceAll(' ', ''));
}

/** @param {string} marker */
function parseRoman(marker) {
  const upper = cleanText(marker).toUpperCase();
  if (!/^(?=[IVXLCDM])M{0,3}(?:CM|CD|D?C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3})$/.test(upper)) {
    return 0;
  }
  const values = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
  let total = 0;
  for (let i = 0; i < upper.length; i += 1) {
    const val = values[/** @type {keyof typeof values} */ (upper[i])];
    const next = values[/** @type {keyof typeof values} */ (upper[i + 1])] || 0;
    total += val < next ? -val : val;
  }
  return total;
}

/**
 * Normalize a title for cross-script (CJK + Latin + formula-stripped) fuzzy matching.
 * @param {string} raw
 * @returns {{ full: string; stripped: string; tokens: string[] }}
 */
function normalizeFuzzyTitle(raw) {
  const noFormula = cleanText(raw)
    .replace(/\$\$[\s\S]*?\$\$/g, ' ')
    .replace(/\$[^$]*\$/g, ' ')
    .replace(/\\[a-zA-Z]+(?:\{[^}]*\})?/g, ' ');
  const lowered = normalizeSpacedHeading(noFormula)
    .normalize('NFKC')
    .toLowerCase();
  const full = lowered.replace(/[^a-z0-9\u3400-\u9fff]+/g, ' ').trim();
  const stripped = full
    .replace(/^(?:chapter|ch|part|section|sec|appendix|appendices|appendixes)\s+[a-z0-9ivx]+\s+/i, '')
    .replace(/^第\s*[0-9一二三四五六七八九十百零]+\s*[章节篇部]\s*/, '')
    .replace(/^(?:[a-z]|\d+)(?:\.\d+)*\s+/, '')
    .trim();
  const tokens = (stripped || full).split(/\s+/).filter(Boolean);
  return { full, stripped: stripped || full, tokens };
}

/**
 * Build character bigrams (handles CJK cleanly) and word tokens for similarity scoring.
 * @param {string} text
 * @returns {Set<string>}
 */
function buildFuzzyGrams(text) {
  const compact = text.replace(/\s+/g, '');
  const grams = new Set();
  if (!compact) return grams;
  if (compact.length <= 2) {
    grams.add(compact);
    return grams;
  }
  for (let i = 0; i < compact.length - 1; i += 1) {
    grams.add(compact.slice(i, i + 2));
  }
  for (const word of text.split(/\s+/)) {
    if (word.length >= 2) grams.add(`w:${word}`);
  }
  return grams;
}

/**
 * Compute fuzzy similarity [0..1] between a TOC entry title and a body heading title.
 * @param {string} aTitle
 * @param {string} bTitle
 * @returns {number}
 */
function fuzzyTitleSimilarity(aTitle, bTitle) {
  const a = normalizeFuzzyTitle(aTitle);
  const b = normalizeFuzzyTitle(bTitle);
  if (!a.stripped || !b.stripped) return 0;
  if (a.full === b.full || a.stripped === b.stripped) return 1;

  const aCompact = a.stripped.replace(/\s+/g, '');
  const bCompact = b.stripped.replace(/\s+/g, '');
  const minLen = Math.min(aCompact.length, bCompact.length);
  const maxLen = Math.max(aCompact.length, bCompact.length);
  if (minLen >= 4 && (aCompact.includes(bCompact) || bCompact.includes(aCompact))) {
    return Math.max(0.72, minLen / Math.max(1, maxLen));
  }

  const gramsA = buildFuzzyGrams(a.stripped);
  const gramsB = buildFuzzyGrams(b.stripped);
  if (gramsA.size === 0 || gramsB.size === 0) return 0;
  let overlap = 0;
  for (const g of gramsA) {
    if (gramsB.has(g)) overlap += 1;
  }
  return (2 * overlap) / (gramsA.size + gramsB.size);
}

/**
 * Parse a single front-page line into a TOC entry candidate if it carries a valid
 * right-aligned/trailing printed page token.
 *
 * @param {{ text: string; x?: number; y?: number; fontSize?: number }} line
 * @returns {{
 *   title: string;
 *   printedPageRaw: string;
 *   printedPageKind: 'arabic' | 'roman' | 'appendix';
 *   printedPageNum: number | null;
 *   hasDotLeader: boolean;
 *   x: number | null;
 * } | null}
 */
function parseTocLine(line) {
  const raw = cleanText(line?.text);
  if (!raw || raw.length < 3 || raw.length > 220) return null;
  if (TOC_HEADER_POSITIVE_RE.test(normalizeSpacedHeading(raw))) return null;
  if (TOC_HEADER_EXCLUDE_RE.test(normalizeSpacedHeading(raw))) return null;

  // Reject figure/table list lines inside TOC pages.
  if (/^(?:fig(?:ure)?\.?|tab(?:le)?\.?|图|表)\s*[A-Z]?\d+(?:[.-]\d+)*/i.test(raw)) return null;

  // Pattern 1: Dot/dash/middle-dot leaders before trailing page token.
  // e.g. `1.2 Limits and Continuity ......... 45` or `Appendix A ...... A1` or `Preface .... vii`
  const leaderMatch = raw.match(
    /^(.+?)\s*(?:[.·•…_–—-]\s*){3,}([A-Z]-?\d{1,4}|\d{1,5}|[ivxlcdm]{1,7})\s*$/i,
  );
  // Pattern 2: Spaces/gap before trailing page token (require >= 2 chars title).
  const spacedMatch = !leaderMatch
    ? raw.match(/^(.+?\S)\s+([A-Z]-?\d{1,4}|\d{1,5}|[ivxlcdm]{1,7})\s*$/i)
    : null;

  const match = leaderMatch || spacedMatch;
  if (!match) return null;

  const rawTitle = cleanText(match[1]).replace(/[\s.·•…_–—-]+$/, '').trim();
  const pageToken = cleanText(match[2]);
  if (!rawTitle || rawTitle.length < 2) return null;
  // Reject pure numbers or copyright years like `Copyright 2024` / `ISBN 978...`.
  if (/^\d+$/.test(rawTitle)) return null;
  if (/\b(?:isbn|issn|copyright|edition|printing|volume|vol\.)\b/i.test(rawTitle) && /^\d{4}$/.test(pageToken)) {
    return null;
  }
  // Avoid matching sentence ending in a year or plain measurement when no dot leader is present.
  if (!leaderMatch && /^\d{4}$/.test(pageToken) && Number(pageToken) >= 1900 && Number(pageToken) <= 2100) {
    return null;
  }
  // Reject prose sentences (multiple sentences or trailing sentence punctuation).
  if (/[。！？?!;；]$/.test(rawTitle) || (rawTitle.length > 95 && !leaderMatch)) return null;

  /** @type {'arabic' | 'roman' | 'appendix'} */
  let kind;
  /** @type {number | null} */
  let num = null;

  if (/^\d{1,5}$/.test(pageToken)) {
    const parsed = Number(pageToken);
    if (parsed < 1 || parsed > 5000) return null;
    kind = 'arabic';
    num = parsed;
  } else if (/^[A-Z]-?\d{1,4}$/i.test(pageToken)) {
    kind = 'appendix';
    const digits = pageToken.match(/\d+/)?.[0];
    num = digits ? Number(digits) : null;
  } else {
    const romanVal = parseRoman(pageToken);
    if (romanVal < 1 || romanVal > 120) return null;
    // Without dot leader, single letter `I` or `V` or `X` can easily be part of a title (e.g., `Part I`).
    if (!leaderMatch && pageToken.length === 1 && !/^(?:i|v|x)$/i.test(pageToken)) return null;
    if (!leaderMatch && /^(?:part|chapter|appendix|volume|section|book|level)\s+[ivx]+$/i.test(raw)) {
      return null;
    }
    kind = 'roman';
    num = romanVal;
  }

  return {
    title: normalizeSpacedHeading(rawTitle),
    printedPageRaw: pageToken,
    printedPageKind: kind,
    printedPageNum: num,
    hasDotLeader: Boolean(leaderMatch),
    x: Number.isFinite(Number(line?.x)) ? Number(line.x) : null,
  };
}

/**
 * Normalize front pages input into `{ pageIndex, lines: Array<{ text, x?, y?, fontSize? }> }`.
 * @param {Array<Record<string, any>>} pages
 */
function normalizeFrontPages(pages) {
  if (!Array.isArray(pages)) return [];
  const out = [];
  for (let idx = 0; idx < pages.length; idx += 1) {
    const page = pages[idx];
    if (!page || typeof page !== 'object') continue;
    const pageIndex = Number.isInteger(page.pageIndex)
      ? page.pageIndex
      : (Number.isInteger(page.pageNumber) && page.pageNumber >= 1 ? page.pageNumber - 1 : idx);
    /** @type {Array<{ text: string; x?: number; y?: number; fontSize?: number }>} */
    let lines = [];
    if (Array.isArray(page.lines)) {
      lines = page.lines
        .map((line) => {
          if (typeof line === 'string') return { text: cleanText(line) };
          if (!line || typeof line !== 'object') return null;
          const text = cleanText(line.text ?? line.str);
          if (!text) return null;
          return {
            text,
            ...(Number.isFinite(Number(line.x)) ? { x: Number(line.x) } : {}),
            ...(Number.isFinite(Number(line.y)) ? { y: Number(line.y) } : {}),
            ...(Number.isFinite(Number(line.fontSize)) ? { fontSize: Number(line.fontSize) } : {}),
          };
        })
        .filter((l) => l !== null && l.text.length > 0);
    } else if (typeof page.text === 'string') {
      lines = page.text
        .split(/\r?\n/)
        .map((line) => ({ text: cleanText(line) }))
        .filter((l) => l.text.length > 0);
    }
    out.push({ pageIndex, lines });
  }
  out.sort((a, b) => a.pageIndex - b.pageIndex);
  return out;
}

/**
 * Check if a sequence of Arabic printed page numbers on a candidate TOC page is mostly monotonic.
 * @param {Array<{ printedPageKind: string; printedPageNum: number | null }>} entries
 */
function arabicMonotonicRatio(entries) {
  const arabic = entries
    .filter((e) => e.printedPageKind === 'arabic' && e.printedPageNum !== null)
    .map((e) => /** @type {number} */ (e.printedPageNum));
  if (arabic.length < 2) return 1;
  let ok = 0;
  for (let i = 1; i < arabic.length; i += 1) {
    if (arabic[i] >= arabic[i - 1]) ok += 1;
  }
  return ok / (arabic.length - 1);
}

/**
 * Detect printed TOC page ranges (including Brief + Detailed dual TOCs) while
 * explicitly excluding `List of Figures` / `List of Tables` / `图目录` / `表目录`.
 *
 * @param {Array<Record<string, any>>} rawPages
 * @param {{ maxFrontPages?: number }} [options]
 * @returns {{
 *   tocPageRanges: Array<{ startPage: number; endPage: number }>;
 *   tocSegments: Array<{
 *     startPage: number;
 *     endPage: number;
 *     header: string | null;
 *     entries: Array<{
 *       title: string;
 *       printedPageRaw: string;
 *       printedPageKind: 'arabic' | 'roman' | 'appendix';
 *       printedPageNum: number | null;
 *       hasDotLeader: boolean;
 *       x: number | null;
 *       sourcePageIndex: number;
 *     }>;
 *   }>;
 * }}
 */
function detectTocPageRanges(rawPages, options = {}) {
  const pages = normalizeFrontPages(rawPages);
  const maxFrontPages = Number.isInteger(options?.maxFrontPages) && options.maxFrontPages > 0
    ? options.maxFrontPages
    : pages.length;
  const scanned = pages.slice(0, maxFrontPages);

  /** @type {Array<{
   *   startPage: number;
   *   endPage: number;
   *   header: string | null;
   *   entries: Array<any>;
   * }>} */
  const segments = [];
  /** @type {typeof segments[number] | null} */
  let activeSegment = null;
  let consecutiveNonToc = 0;

  for (const page of scanned) {
    const topLines = page.lines.slice(0, 6);
    let positiveHeader = null;
    let excludedHeader = false;

    for (const line of topLines) {
      const norm = normalizeSpacedHeading(line.text);
      if (TOC_HEADER_EXCLUDE_RE.test(norm)) {
        excludedHeader = true;
        break;
      }
      if (TOC_HEADER_POSITIVE_RE.test(norm)) {
        positiveHeader = norm;
        break;
      }
    }

    if (excludedHeader) {
      if (activeSegment && activeSegment.entries.length > 0) {
        segments.push(activeSegment);
      }
      activeSegment = null;
      consecutiveNonToc = 0;
      continue;
    }

    // Parse TOC candidate lines on this page (handling 2-line wrapped TOC titles).
    /** @type {Array<any>} */
    const pageEntries = [];
    for (let i = 0; i < page.lines.length; i += 1) {
      const cur = page.lines[i];
      const normCur = normalizeSpacedHeading(cur.text);
      if (TOC_HEADER_EXCLUDE_RE.test(normCur)) {
        // Mid-page transition into List of Figures / Tables -> stop parsing rest of page!
        break;
      }
      if (TOC_HEADER_POSITIVE_RE.test(normCur)) {
        if (!positiveHeader) positiveHeader = normCur;
        continue;
      }

      const parsed = parseTocLine(cur);
      if (parsed) {
        pageEntries.push({ ...parsed, sourcePageIndex: page.pageIndex });
        continue;
      }

      // Check 2-line wrapped TOC entry: cur has no trailing page number, next line has one.
      if (i + 1 < page.lines.length && cur.text.length >= 4 && cur.text.length <= 90) {
        const nextLine = page.lines[i + 1];
        const nextParsed = parseTocLine(nextLine);
        if (
          nextParsed &&
          !PART_RE.test(nextParsed.title) &&
          !CHAPTER_RE.test(nextParsed.title) &&
          !DOTTED_RE.test(nextParsed.title) &&
          !TOP_NUM_RE.test(nextParsed.title) &&
          !TOC_HEADER_EXCLUDE_RE.test(normalizeSpacedHeading(nextLine.text)) &&
          (PART_RE.test(cur.text) || CHAPTER_RE.test(cur.text) || DOTTED_RE.test(cur.text) || TOP_NUM_RE.test(cur.text) || nextParsed.hasDotLeader)
        ) {
          pageEntries.push({
            ...nextParsed,
            title: normalizeSpacedHeading(`${cur.text} ${nextParsed.title}`),
            x: Number.isFinite(Number(cur.x)) ? Number(cur.x) : nextParsed.x,
            sourcePageIndex: page.pageIndex,
          });
          i += 1;
        }
      }
    }

    const monoRatio = arabicMonotonicRatio(pageEntries);
    const strongTocPage = pageEntries.length >= 3 && monoRatio >= 0.75;
    const implicitTocPage = pageEntries.length >= 5 && monoRatio >= 0.85 &&
      pageEntries.filter((e) => e.hasDotLeader || CHAPTER_RE.test(e.title) || DOTTED_RE.test(e.title) || TOP_NUM_RE.test(e.title)).length >= 3;

    if (positiveHeader) {
      // Explicit new TOC header (e.g. Brief Contents -> Detailed Contents starts a new segment!).
      if (activeSegment && activeSegment.entries.length > 0) {
        segments.push(activeSegment);
      }
      activeSegment = {
        startPage: page.pageIndex,
        endPage: page.pageIndex,
        header: positiveHeader,
        entries: [...pageEntries],
      };
      consecutiveNonToc = 0;
    } else if (activeSegment) {
      if (strongTocPage || (pageEntries.length >= 2 && monoRatio >= 0.8 && page.lines.length <= 40)) {
        activeSegment.endPage = page.pageIndex;
        activeSegment.entries.push(...pageEntries);
        consecutiveNonToc = 0;
      } else {
        consecutiveNonToc += 1;
        // Allow at most 1 blank/spacer page inside a multi-page TOC; 2 non-TOC pages end it.
        if (consecutiveNonToc >= 2 || page.lines.length > 10) {
          if (activeSegment.entries.length > 0) {
            segments.push(activeSegment);
          }
          activeSegment = null;
          consecutiveNonToc = 0;
        }
      }
    } else if (implicitTocPage) {
      activeSegment = {
        startPage: page.pageIndex,
        endPage: page.pageIndex,
        header: null,
        entries: [...pageEntries],
      };
      consecutiveNonToc = 0;
    }
  }

  if (activeSegment && activeSegment.entries.length > 0) {
    segments.push(activeSegment);
  }

  // Merge adjacent/overlapping page ranges for exclusion list.
  const validSegments = segments.filter((seg) => seg.entries.length >= 3);
  /** @type {Array<{ startPage: number; endPage: number }>} */
  const tocPageRanges = [];
  for (const seg of validSegments) {
    const prev = tocPageRanges[tocPageRanges.length - 1];
    if (prev && seg.startPage <= prev.endPage + 1) {
      prev.endPage = Math.max(prev.endPage, seg.endPage);
    } else {
      tocPageRanges.push({ startPage: seg.startPage, endPage: seg.endPage });
    }
  }

  return { tocPageRanges, tocSegments: validSegments };
}

/**
 * Assign logical depth (`1..6`) to parsed TOC entries using numbering grammar and visual `x` indentation.
 * @param {Array<any>} rawEntries
 */
function assignTocEntryDepths(rawEntries) {
  const hasParts = rawEntries.some((e) => PART_RE.test(e.title));
  const hasChapters = rawEntries.some((e) => CHAPTER_RE.test(e.title));
  const chapterBase = hasParts ? 2 : 1;

  // Cluster visual x-indent if available across >= 50% of entries.
  const xValues = rawEntries
    .map((e) => e.x)
    .filter((x) => typeof x === 'number' && Number.isFinite(x))
    .sort((a, b) => a - b);
  /** @type {number[]} */
  const indentLevels = [];
  if (xValues.length >= Math.max(4, Math.floor(rawEntries.length * 0.5))) {
    for (const x of xValues) {
      const last = indentLevels[indentLevels.length - 1];
      if (last === undefined || x - last >= 10) {
        indentLevels.push(x);
      }
    }
  }

  let prevDepth = 1;
  return rawEntries.map((entry) => {
    const t = entry.title;
    let depth = null;
    if (PART_RE.test(t)) {
      depth = 1;
    } else if (CHAPTER_RE.test(t) || APPENDIX_RE.test(t)) {
      depth = chapterBase;
    } else {
      const dotted = t.match(DOTTED_RE);
      if (dotted) {
        const segs = dotted[1].split('.').filter(Boolean);
        depth = Math.min(6, chapterBase + segs.length - 1);
      } else if (TOP_NUM_RE.test(t)) {
        depth = hasChapters ? Math.min(6, chapterBase + 1) : chapterBase;
      } else if (indentLevels.length >= 2 && typeof entry.x === 'number') {
        let bestIdx = 0;
        let bestDist = Number.POSITIVE_INFINITY;
        for (let k = 0; k < Math.min(4, indentLevels.length); k += 1) {
          const dist = Math.abs(entry.x - indentLevels[k]);
          if (dist < bestDist) {
            bestDist = dist;
            bestIdx = k;
          }
        }
        depth = Math.min(6, bestIdx + 1);
      }
    }

    if (depth === null) {
      depth = prevDepth === 1 ? 1 : Math.min(chapterBase + 1, prevDepth);
    }
    if (depth > prevDepth + 1) depth = prevDepth + 1;
    depth = Math.max(1, Math.min(6, depth));
    prevDepth = depth;

    return {
      ...entry,
      depth,
    };
  });
}

/**
 * Parse printed TOC entries from front pages. When both Brief Contents and Detailed
 * Contents are detected, selects the richest Detailed TOC segment for tree construction
 * while preserving ALL TOC page ranges in `tocPageRanges` for Tier 3 exclusion.
 *
 * @param {Array<Record<string, any>>} rawPages
 * @param {{ maxFrontPages?: number }} [options]
 */
function parsePrintedTocEntries(rawPages, options = {}) {
  const { tocPageRanges, tocSegments } = detectTocPageRanges(rawPages, options);
  if (tocSegments.length === 0) {
    return { entries: [], tocPageRanges: [], segmentCount: 0 };
  }

  // If multiple segments exist (e.g. Brief Contents + Detailed Contents), prefer the detailed
  // segment when two segments overlap in printed page range; otherwise concatenate sequential segments.
  let chosenEntries = [];
  if (tocSegments.length === 1) {
    chosenEntries = tocSegments[0].entries;
  } else {
    const detailedSegment = tocSegments.reduce((best, seg) => (
      seg.entries.length > best.entries.length ? seg : best
    ), tocSegments[0]);

    // Check if another segment's printed pages overlap significantly with `detailedSegment`.
    const detailedArabic = detailedSegment.entries
      .filter((e) => e.printedPageKind === 'arabic' && e.printedPageNum !== null)
      .map((e) => e.printedPageNum);
    const dMin = detailedArabic.length ? Math.min(...detailedArabic) : null;
    const dMax = detailedArabic.length ? Math.max(...detailedArabic) : null;

    const overlappingDualToc = tocSegments.some((seg) => {
      if (seg === detailedSegment) return false;
      const segArabic = seg.entries
        .filter((e) => e.printedPageKind === 'arabic' && e.printedPageNum !== null)
        .map((e) => e.printedPageNum);
      if (!segArabic.length || dMin === null || dMax === null) return true;
      const sMin = Math.min(...segArabic);
      const sMax = Math.max(...segArabic);
      return sMin <= dMax && dMin <= sMax;
    });

    chosenEntries = overlappingDualToc
      ? detailedSegment.entries
      : tocSegments.flatMap((seg) => seg.entries);
  }

  const entries = assignTocEntryDepths(chosenEntries);
  return {
    entries,
    tocPageRanges,
    segmentCount: tocSegments.length,
  };
}

/**
 * Find modal offset `delta` within `±1` tolerance from an array of integer offsets.
 * @param {number[]} deltas
 * @returns {{ delta: number; supportCount: number } | null}
 */
function findModalDelta(deltas) {
  if (!Array.isArray(deltas) || deltas.length === 0) return null;
  /** @type {Map<number, number>} */
  const exactCounts = new Map();
  for (const d of deltas) {
    exactCounts.set(d, (exactCounts.get(d) ?? 0) + 1);
  }
  let bestDelta = deltas[0];
  let bestSupport = -1;
  let bestExact = -1;
  for (const [d, exact] of exactCounts.entries()) {
    const support = (exactCounts.get(d - 1) ?? 0) + exact + (exactCounts.get(d + 1) ?? 0);
    if (support > bestSupport || (support === bestSupport && exact > bestExact)) {
      bestSupport = support;
      bestExact = exact;
      bestDelta = d;
    }
  }
  return { delta: bestDelta, supportCount: bestSupport };
}

/**
 * Align parsed printed TOC entries to 0-based PDF page indices using:
 * 1. `pageLabels` exact mapping when available
 * 2. Stratified sample (`min(25, entries)`) fuzzy alignment against `bodyHeadings`
 *    with piecewise modal offset Δ (handling inserted plates/offset jumps) + `±4` page snap.
 *
 * @param {Array<any>} tocEntries
 * @param {Array<Record<string, any>>} bodyHeadings
 * @param {{
 *   pageLabels?: Array<string | null> | null;
 *   pageCount?: number | null;
 *   tocPageRanges?: Array<{ startPage: number; endPage: number }>;
 * }} [options]
 */
function alignPrintedTocToPdfPages(tocEntries, bodyHeadings, options = {}) {
  const entries = Array.isArray(tocEntries) ? tocEntries : [];
  const tocPageRanges = Array.isArray(options?.tocPageRanges) ? options.tocPageRanges : [];
  const safePageCount = Number.isInteger(options?.pageCount) && options.pageCount > 0 ? options.pageCount : 0;

  if (entries.length === 0) {
    return {
      entries: [],
      tocPageRanges,
      verificationRate: 0,
      chapterContinuity: 0,
      maxGapRatio: 1,
      pageOffset: null,
      piecewiseOffsets: [],
      method: 'none',
    };
  }

  // Filter body headings strictly outside TOC pages so fuzzy match never matches the TOC itself!
  const isTocPage = (p) => tocPageRanges.some((r) => p >= r.startPage && p <= r.endPage);
  const normalizedBody = (Array.isArray(bodyHeadings) ? bodyHeadings : [])
    .map((h) => {
      if (!h || typeof h !== 'object') return null;
      const title = cleanText(h.textOverride ?? h.title ?? h.text);
      const pageIndex = Number.isInteger(h.pageIndex)
        ? h.pageIndex
        : (Number.isInteger(h.pageStart) ? h.pageStart : (Number.isInteger(h.pageNumber) && h.pageNumber >= 1 ? h.pageNumber - 1 : null));
      if (!title || pageIndex === null || pageIndex < 0 || isTocPage(pageIndex)) return null;
      return { title, pageIndex };
    })
    .filter((h) => h !== null);

  // Build pageLabels lookup map (lowercase label -> first 0-based pageIndex).
  /** @type {Map<string, number>} */
  const labelToPageIndex = new Map();
  if (Array.isArray(options?.pageLabels)) {
    for (let p = 0; p < options.pageLabels.length; p += 1) {
      const lbl = cleanText(options.pageLabels[p]).toLowerCase();
      if (lbl && !labelToPageIndex.has(lbl)) {
        labelToPageIndex.set(lbl, p);
      }
    }
  }

  // Check if pageLabels cover >= 60% of TOC entries cleanly.
  let labelMatches = 0;
  if (labelToPageIndex.size > 0) {
    for (const entry of entries) {
      const key = cleanText(entry.printedPageRaw).toLowerCase();
      if (key && labelToPageIndex.has(key)) labelMatches += 1;
    }
  }
  const usePageLabels = labelToPageIndex.size > 0 && labelMatches / entries.length >= 0.6;

  /** @type {Array<{ minPrintedPage: number; maxPrintedPage: number; delta: number }>} */
  let piecewiseOffsets = [];
  let primaryOffset = null;
  let method = 'none';

  const arabicEntries = entries.filter(
    (e) => e.printedPageKind === 'arabic' && typeof e.printedPageNum === 'number',
  );

  if (usePageLabels) {
    method = 'page_labels';
    const labelDeltas = [];
    for (const e of arabicEntries) {
      const p = labelToPageIndex.get(String(e.printedPageNum));
      if (p !== undefined) labelDeltas.push(p - (e.printedPageNum - 1));
    }
    const mode = findModalDelta(labelDeltas);
    primaryOffset = mode ? mode.delta : 0;
    piecewiseOffsets = [{ minPrintedPage: Number.NEGATIVE_INFINITY, maxPrintedPage: Number.POSITIVE_INFINITY, delta: primaryOffset }];
  } else if (arabicEntries.length > 0 && normalizedBody.length > 0) {
    // Stratified sample of min(25, arabicEntries.length) entries across the TOC.
    const sampleTarget = Math.min(25, arabicEntries.length);
    const sampled = [];
    for (let i = 0; i < sampleTarget; i += 1) {
      const idx = Math.min(
        arabicEntries.length - 1,
        Math.floor((i * arabicEntries.length) / sampleTarget),
      );
      sampled.push(arabicEntries[idx]);
    }

    /** @type {Array<{ printedPageNum: number; delta: number; similarity: number }>} */
    const anchorMatches = [];
    for (const entry of sampled) {
      let bestHeading = null;
      let bestSim = 0;
      for (const bh of normalizedBody) {
        const sim = fuzzyTitleSimilarity(entry.title, bh.title);
        if (sim > bestSim) {
          bestSim = sim;
          bestHeading = bh;
        }
      }
      if (bestHeading && bestSim >= 0.55) {
        const delta = bestHeading.pageIndex - (entry.printedPageNum - 1);
        if (delta >= -20 && delta <= 300) {
          anchorMatches.push({
            printedPageNum: entry.printedPageNum,
            delta,
            similarity: bestSim,
          });
        }
      }
    }

    anchorMatches.sort((a, b) => a.printedPageNum - b.printedPageNum);
    const globalMode = findModalDelta(anchorMatches.map((m) => m.delta));
    if (globalMode) {
      primaryOffset = globalMode.delta;
      piecewiseOffsets = [{ minPrintedPage: Number.NEGATIVE_INFINITY, maxPrintedPage: Number.POSITIVE_INFINITY, delta: globalMode.delta }];
      method = 'fuzzy_modal_offset';

      // Check for a clean piecewise offset jump (e.g., inserted unnumbered plates shifting offset mid-book).
      if (anchorMatches.length >= 6) {
        let bestSplitGain = 0;
        let bestSplit = null;
        for (let split = 3; split <= anchorMatches.length - 3; split += 1) {
          const leftMode = findModalDelta(anchorMatches.slice(0, split).map((m) => m.delta));
          const rightMode = findModalDelta(anchorMatches.slice(split).map((m) => m.delta));
          if (!leftMode || !rightMode) continue;
          if (Math.abs(rightMode.delta - leftMode.delta) < 2 || Math.abs(rightMode.delta - leftMode.delta) > 60) {
            continue;
          }
          const combinedSupport = leftMode.supportCount + rightMode.supportCount;
          const gain = combinedSupport - globalMode.supportCount;
          if (
            leftMode.supportCount >= 3 &&
            rightMode.supportCount >= 3 &&
            gain >= 2 &&
            gain > bestSplitGain
          ) {
            bestSplitGain = gain;
            bestSplit = {
              splitPrintedPage: anchorMatches[split].printedPageNum,
              leftDelta: leftMode.delta,
              rightDelta: rightMode.delta,
            };
          }
        }
        if (bestSplit) {
          method = 'piecewise_modal_offset';
          piecewiseOffsets = [
            { minPrintedPage: Number.NEGATIVE_INFINITY, maxPrintedPage: bestSplit.splitPrintedPage - 1, delta: bestSplit.leftDelta },
            { minPrintedPage: bestSplit.splitPrintedPage, maxPrintedPage: Number.POSITIVE_INFINITY, delta: bestSplit.rightDelta },
          ];
        }
      }
    }
  }

  /** @param {number} printedPage */
  const lookupOffset = (printedPage) => {
    for (const seg of piecewiseOffsets) {
      if (printedPage >= seg.minPrintedPage && printedPage <= seg.maxPrintedPage) {
        return seg.delta;
      }
    }
    return primaryOffset ?? 0;
  };

  /**
   * Snap predicted pageIndex within `±4` pages to a matching body heading when present.
   * @param {string} title
   * @param {number} predictedPage
   */
  const snapToBodyHeading = (title, predictedPage) => {
    let bestPage = null;
    let bestSim = 0;
    let bestDist = 999;
    for (const bh of normalizedBody) {
      const dist = Math.abs(bh.pageIndex - predictedPage);
      if (dist > 4) continue;
      const sim = fuzzyTitleSimilarity(title, bh.title);
      if (sim >= 0.55 && (sim > bestSim || (sim === bestSim && dist < bestDist))) {
        bestSim = sim;
        bestPage = bh.pageIndex;
        bestDist = dist;
      }
    }
    return bestPage !== null ? { pageIndex: bestPage, verified: true, similarity: bestSim } : null;
  };

  const aligned = [];
  let verifiableCount = 0;
  let verifiedCount = 0;
  let lastArabicPdfPage = 0;

  for (const entry of entries) {
    /** @type {number | null} */
    let predictedPage = null;
    let verified = false;
    const rawKey = cleanText(entry.printedPageRaw).toLowerCase();

    if (usePageLabels && rawKey && labelToPageIndex.has(rawKey)) {
      predictedPage = /** @type {number} */ (labelToPageIndex.get(rawKey));
      if (normalizedBody.length > 0) {
        const snapped = snapToBodyHeading(entry.title, predictedPage);
        if (snapped) {
          predictedPage = snapped.pageIndex;
          verified = true;
        } else {
          // Exact PDF page label match still counts as verified when body headings are sparse/OCR'd.
          verified = true;
        }
      } else {
        verified = true;
      }
    } else if (entry.printedPageKind === 'arabic' && typeof entry.printedPageNum === 'number' && primaryOffset !== null) {
      const offset = lookupOffset(entry.printedPageNum);
      predictedPage = entry.printedPageNum - 1 + offset;
      const snapped = snapToBodyHeading(entry.title, predictedPage);
      if (snapped) {
        predictedPage = snapped.pageIndex;
        verified = true;
      }
    } else if (entry.printedPageKind === 'roman' && typeof entry.printedPageNum === 'number') {
      if (labelToPageIndex.has(rawKey)) {
        predictedPage = /** @type {number} */ (labelToPageIndex.get(rawKey));
        verified = true;
      } else if (primaryOffset !== null) {
        // Estimate Roman front-matter page conservatively inside [0, max(0, primaryOffset - 1)].
        predictedPage = Math.max(0, Math.min(Math.max(0, primaryOffset - 1), entry.printedPageNum - 1));
        const snapped = snapToBodyHeading(entry.title, predictedPage);
        if (snapped) {
          predictedPage = snapped.pageIndex;
          verified = true;
        }
      }
    } else if (entry.printedPageKind === 'appendix') {
      // Search body headings after lastArabicPdfPage for exact/fuzzy appendix title match.
      let bestMatch = null;
      let bestSim = 0;
      for (const bh of normalizedBody) {
        if (bh.pageIndex < lastArabicPdfPage) continue;
        const sim = fuzzyTitleSimilarity(entry.title, bh.title);
        if (sim >= 0.6 && sim > bestSim) {
          bestSim = sim;
          bestMatch = bh;
        }
      }
      if (bestMatch) {
        predictedPage = bestMatch.pageIndex;
        verified = true;
      }
    }

    if (predictedPage === null || predictedPage < 0) continue;
    if (safePageCount > 0 && predictedPage >= safePageCount) continue;

    if (entry.printedPageKind === 'arabic') {
      verifiableCount += 1;
      if (verified) verifiedCount += 1;
      if (predictedPage > lastArabicPdfPage) lastArabicPdfPage = predictedPage;
    } else if (usePageLabels) {
      verifiableCount += 1;
      if (verified) verifiedCount += 1;
    }

    aligned.push({
      title: entry.title,
      depth: entry.depth,
      pageIndex: predictedPage,
      pageNumber: predictedPage + 1,
      printedPage: entry.printedPageRaw,
      verified,
    });
  }

  const verificationRate = verifiableCount > 0
    ? Number((verifiedCount / verifiableCount).toFixed(4))
    : 0;

  // Compute chapter continuity & max gap ratio for arbitration diagnostics.
  const minDepth = aligned.reduce((m, e) => Math.min(m, e.depth), 6);
  const topEntries = aligned.filter((e) => e.depth === minDepth);
  const effectivePages = Math.max(
    safePageCount,
    aligned.length > 0 ? aligned[aligned.length - 1].pageIndex + 1 : 1,
    1,
  );
  let maxGap = 0;
  for (let i = 0; i < topEntries.length; i += 1) {
    const nextPage = i + 1 < topEntries.length ? topEntries[i + 1].pageIndex : effectivePages;
    const gap = Math.max(0, nextPage - topEntries[i].pageIndex);
    if (gap > maxGap) maxGap = gap;
  }
  const maxGapRatio = Number(Math.min(1, maxGap / effectivePages).toFixed(4));

  const chapterNums = [];
  for (const e of topEntries) {
    const m = e.title.match(/^(?:chapter|ch\.?)\s+(\d{1,2})\b|^第\s*(\d{1,2})\s*章|^(\d{1,2})(?:\s*[-–—.]\s*|\s+)(?=[A-Za-z\u3400-\u9fff])/i);
    if (m) {
      const n = Number(m[1] || m[2] || m[3]);
      if (n >= 1 && n <= 80) chapterNums.push(n);
    }
  }
  let chapterContinuity = 1;
  if (chapterNums.length >= 2) {
    const uniqueNums = [...new Set(chapterNums)].sort((a, b) => a - b);
    const expectedSpan = Math.max(uniqueNums[uniqueNums.length - 1], uniqueNums.length);
    let contiguous = 0;
    for (let i = 1; i < uniqueNums.length; i += 1) {
      if (uniqueNums[i] === uniqueNums[i - 1] + 1) contiguous += 1;
    }
    chapterContinuity = Number((0.6 * (uniqueNums.length / expectedSpan) + 0.4 * (contiguous / (uniqueNums.length - 1))).toFixed(4));
  }

  return {
    entries: aligned,
    tocPageRanges,
    verificationRate,
    chapterContinuity,
    maxGapRatio,
    pageOffset: primaryOffset,
    piecewiseOffsets,
    method,
  };
}

/**
 * Convenience top-level Tier 2 entry point: detect TOC pages, parse entries,
 * and align printed page numbers to 0-based PDF pages.
 *
 * @param {{
 *   frontPages: Array<Record<string, any>>;
 *   bodyHeadings?: Array<Record<string, any>> | null;
 *   pageLabels?: Array<string | null> | null;
 *   pageCount?: number | null;
 *   maxFrontPages?: number;
 * }} input
 */
function parseAndAlignPrintedToc(input) {
  const parsed = parsePrintedTocEntries(input?.frontPages ?? [], {
    maxFrontPages: input?.maxFrontPages,
  });
  if (parsed.entries.length === 0) {
    return {
      entries: [],
      tocPageRanges: parsed.tocPageRanges,
      verificationRate: 0,
      chapterContinuity: 0,
      maxGapRatio: 1,
      pageOffset: null,
      piecewiseOffsets: [],
      method: 'none',
    };
  }
  return alignPrintedTocToPdfPages(parsed.entries, input?.bodyHeadings ?? [], {
    pageLabels: input?.pageLabels ?? null,
    pageCount: input?.pageCount ?? null,
    tocPageRanges: parsed.tocPageRanges,
  });
}

module.exports = {
  alignPrintedTocToPdfPages,
  detectTocPageRanges,
  fuzzyTitleSimilarity,
  parseAndAlignPrintedToc,
  parsePrintedTocEntries,
  parseTocLine,
};
