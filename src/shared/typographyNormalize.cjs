'use strict';

const PAGE_DECORATION_BLOCK_TYPES = Object.freeze([
  'page_header', 'page_footer', 'page_number', 'page_footnote', 'page_aside_text',
]);

/** @param {unknown} type @returns {boolean} */
function isPageDecorationBlockType(type) {
  return typeof type === 'string' && PAGE_DECORATION_BLOCK_TYPES.includes(type);
}

/** @param {string} text @param {number} index @returns {boolean} */
function isEscaped(text, index) {
  let count = 0;
  while (index > 0 && text[--index] === '\\') count += 1;
  return count % 2 === 1;
}

const PROSE_DELIMITER_TEST = /[`$\\]/;
const CLEAN_TYPOGRAPHY_NEEDED_TEST = /[^\t\n\r\x20-\x7E]/;
const SYMBOL_PUA_TEST = /[\uF020-\uF0FF]/;
const ADOBE_BRACKET_TEST = /[\uF8EB-\uF8FE]/;
const LIGATURE_TEST = /[ﬁﬂﬀﬃﬄﬅﬆ]/;
const LIGATURE_PATTERN = /[ﬁﬂﬀﬃﬄﬅﬆ]/g;
const TRUNCATED_MATH_TEST = /[\uD400-\uD7A3]/;
const DETACHED_ACCENT_TEST = /[\u0300-\u0308\u030A\u030C]/;

/** Apply a transform only outside matched code and math delimiters.
 * @param {string} text @param {(value: string) => string} transform @returns {string}
 */
function transformProse(text, transform) {
  if (!text || !PROSE_DELIMITER_TEST.test(text)) {
    return transform(text);
  }
  let output = '';
  let start = 0;
  let index = 0;
  while (index < text.length) {
    const environment = !isEscaped(text, index) && text[index] === '\\'
      ? text.slice(index).match(/^\\begin\{([^{}]+)\}/)
      : null;
    if (environment) {
      const tokens = /\\(begin|end)\{([^{}]+)\}/g;
      tokens.lastIndex = index + environment[0].length;
      let depth = 1;
      let token;
      while ((token = tokens.exec(text)) !== null) {
        if (token[2] !== environment[1] || isEscaped(text, token.index)) continue;
        depth += token[1] === 'begin' ? 1 : -1;
        if (depth === 0) break;
      }
      if (depth === 0) {
        output += transform(text.slice(start, index));
        output += text.slice(index, tokens.lastIndex);
        index = tokens.lastIndex;
        start = index;
      } else {
        index += environment[0].length;
      }
      continue;
    }
    let delimiter = '';
    let closing = '';
    if (!isEscaped(text, index)) {
      if (text[index] === '`') {
        delimiter = text.slice(index).match(/^`+/)[0];
        closing = delimiter;
      } else if (text[index] === '$') {
        delimiter = text.startsWith('$$', index) ? '$$' : '$';
        closing = delimiter;
      } else if (text.startsWith('\\(', index) || text.startsWith('\\[', index)) {
        delimiter = text.slice(index, index + 2);
        closing = delimiter === '\\(' ? '\\)' : '\\]';
      }
    }
    if (!delimiter) {
      index += 1;
      continue;
    }
    let end = index + delimiter.length;
    while (end < text.length) {
      end = text.indexOf(closing, end);
      if (end < 0) break;
      const escaped = isEscaped(text, end);
      const wrongRun = closing[0] === '`' &&
        (text[end - 1] === '`' || text[end + closing.length] === '`');
      if (!escaped && !wrongRun) break;
      end += closing.length;
    }
    if (end < 0 || end >= text.length) {
      index += delimiter.length;
      continue;
    }
    output += transform(text.slice(start, index));
    output += text.slice(index, end + closing.length);
    index = end + closing.length;
    start = index;
  }
  return output + transform(text.slice(start));
}

/** @type {Record<string, string>} */
const LIGATURES = { 'ﬁ': 'fi', 'ﬂ': 'fl', 'ﬀ': 'ff', 'ﬃ': 'ffi', 'ﬄ': 'ffl', 'ﬅ': 'st', 'ﬆ': 'st' };

// Microsoft Symbol encoding, with Wingdings-specific ambiguities handled before this map.
const SYMBOL_GLYPHS = Object.freeze({
  '\uF020': ' ', '\uF021': '!', '\uF022': '∀', '\uF023': '#', '\uF024': '∃', '\uF025': '%',
  '\uF026': '&', '\uF027': '∋', '\uF028': '(', '\uF029': ')', '\uF02A': '*', '\uF02B': '+',
  '\uF02C': ',', '\uF02D': '−', '\uF02E': '.', '\uF02F': '/',
  '\uF030': '0', '\uF031': '1', '\uF032': '2', '\uF033': '3', '\uF034': '4', '\uF035': '5',
  '\uF036': '6', '\uF037': '7', '\uF038': '8', '\uF039': '9', '\uF03A': ':', '\uF03B': ';',
  '\uF03C': '<', '\uF03D': '=', '\uF03E': '>', '\uF03F': '?', '\uF040': '≅', '\uF041': 'Α',
  '\uF042': 'Β', '\uF043': 'Χ', '\uF044': 'Δ', '\uF045': 'Ε', '\uF046': 'Φ', '\uF047': 'Γ',
  '\uF048': 'Η', '\uF049': 'Ι', '\uF04A': 'ϑ', '\uF04B': 'Κ', '\uF04C': 'Λ', '\uF04D': 'Μ',
  '\uF04E': 'Ν', '\uF04F': 'Ο', '\uF050': 'Π', '\uF051': 'Θ', '\uF052': 'Ρ', '\uF053': 'Σ',
  '\uF054': 'Τ', '\uF055': 'Υ', '\uF056': 'ς', '\uF057': 'Ω', '\uF058': 'Ξ', '\uF059': 'Ψ',
  '\uF05A': 'Ζ', '\uF05B': '[', '\uF05C': '∴', '\uF05D': ']', '\uF05E': '⊥', '\uF05F': '_',
  '\uF060': '‾', '\uF061': 'α', '\uF062': 'β', '\uF063': 'χ', '\uF064': 'δ', '\uF065': 'ε',
  '\uF066': 'φ', '\uF067': 'γ', '\uF068': 'η', '\uF069': 'ι', '\uF06A': 'ϕ', '\uF06B': 'κ',
  '\uF06C': 'λ', '\uF06D': 'μ', '\uF06E': 'ν', '\uF06F': 'ο', '\uF070': 'π', '\uF071': 'θ',
  '\uF072': 'ρ', '\uF073': 'σ', '\uF074': 'τ', '\uF075': 'υ', '\uF076': 'ϖ', '\uF077': 'ω',
  '\uF078': 'ξ', '\uF079': 'ψ', '\uF07A': 'ζ', '\uF07B': '{', '\uF07C': '|', '\uF07D': '}',
  '\uF07E': '~', '\uF0A1': 'ϒ', '\uF0A2': '′', '\uF0A3': '≤', '\uF0A4': '⁄', '\uF0A5': '∞',
  '\uF0A6': 'ƒ', '\uF0A7': '♣', '\uF0A8': '♦', '\uF0A9': '♥', '\uF0AA': '♠', '\uF0AB': '↔',
  '\uF0AC': '←', '\uF0AD': '↑', '\uF0AE': '→', '\uF0AF': '↓', '\uF0B0': '°', '\uF0B1': '±',
  '\uF0B2': '″', '\uF0B3': '≥', '\uF0B4': '×', '\uF0B5': '∝', '\uF0B6': '∂', '\uF0B7': '•',
  '\uF0B8': '÷', '\uF0B9': '≠', '\uF0BA': '≡', '\uF0BB': '≈', '\uF0BC': '…', '\uF0BD': '⏐',
  '\uF0BE': '⎯', '\uF0BF': '↵', '\uF0C0': 'ℵ', '\uF0C1': 'ℑ', '\uF0C2': 'ℜ', '\uF0C3': '℘',
  '\uF0C4': '⊗', '\uF0C5': '⊕', '\uF0C6': '∅', '\uF0C7': '∩', '\uF0C8': '∪', '\uF0C9': '⊃',
  '\uF0CA': '⊇', '\uF0CB': '⊄', '\uF0CC': '⊂', '\uF0CD': '⊆', '\uF0CE': '∈', '\uF0CF': '∉',
  '\uF0D0': '∠', '\uF0D1': '∇', '\uF0D2': '®', '\uF0D3': '©', '\uF0D4': '™', '\uF0D5': '∏',
  '\uF0D6': '√', '\uF0D7': '⋅', '\uF0D8': '¬', '\uF0D9': '∧', '\uF0DA': '∨', '\uF0DB': '⇔',
  '\uF0DC': '⇐', '\uF0DD': '⇑', '\uF0DE': '⇒', '\uF0DF': '⇓', '\uF0E0': '◊', '\uF0E1': '⟨',
  '\uF0E2': '®', '\uF0E3': '©', '\uF0E4': '™', '\uF0E5': '∑', '\uF0E6': '⎛', '\uF0E7': '⎜',
  '\uF0E8': '⎝', '\uF0E9': '⎡', '\uF0EA': '⎢', '\uF0EB': '⎣', '\uF0EC': '⎧', '\uF0ED': '⎨',
  '\uF0EE': '⎩', '\uF0EF': '⎪', '\uF0F1': '⟩', '\uF0F2': '∫', '\uF0F3': '⌠',
  '\uF0F4': '⎮', '\uF0F5': '⌡', '\uF0F6': '⎞', '\uF0F7': '⎟', '\uF0F8': '⎠', '\uF0F9': '⎤',
  '\uF0FA': '⎥', '\uF0FB': '⎦', '\uF0FC': '⎫', '\uF0FD': '⎬', '\uF0FE': '⎭',
  '\uF095': '·',
});
const ADOBE_BRACKETS = Object.freeze({
  '\uF8EB': '⎛', '\uF8EC': '⎜', '\uF8ED': '⎝', '\uF8EE': '⎡', '\uF8EF': '⎢',
  '\uF8F0': '⎣', '\uF8F1': '⎧', '\uF8F2': '⎨', '\uF8F3': '⎩', '\uF8F4': '⎪',
  '\uF8F5': '⎮', '\uF8F6': '⎞', '\uF8F7': '⎟', '\uF8F8': '⎠', '\uF8F9': '⎤',
  '\uF8FA': '⎥', '\uF8FB': '⎦', '\uF8FC': '⎫', '\uF8FD': '⎬', '\uF8FE': '⎭',
});

function restoreTruncatedMathAlphanumerics(text) {
  if (!TRUNCATED_MATH_TEST.test(text)) return text;
  if ((text.match(/[\uAC00-\uD3FF]/g)?.length ?? 0) >= 2) return text;
  return text.replace(/[\uD400-\uD7A3]/g, (ch, offset) => {
    if (/[\uAC00-\uD3FF]/.test(text.slice(Math.max(0, offset - 3), offset + 4))) return ch;
    const point = ch.charCodeAt(0) + 0x10000;
    const candidate = String.fromCodePoint(point);
    return /\P{Cn}/u.test(candidate) ? candidate : ch;
  });
}

/** Core glyph/noise cleanup without C7 prose re-scanning.
 * @param {string} text @returns {string}
 */
function cleanTypographyCore(text) {
  if (!text || !CLEAN_TYPOGRAPHY_NEEDED_TEST.test(text)) {
    return text;
  }

  let current = text;
  if (SYMBOL_PUA_TEST.test(current)) {
    current = current
      .replace(/(^|\n)([ \t]*)[\uF06C\uF075\uF076\uF0A7\uF0A8\uF0B7\uF0D8\uF0FC][ \t]+(?=\S)/g, '$1$2• ')
      .replace(/([\p{L}\p{N}])([ \t]*)<sup>[\uF0E0\uF0DE\uF0DF\uF0E8]<\/sup>([ \t]*)(?=[\p{L}\p{N}])/gu, '$1$2<sup>→</sup>$3')
      .replace(/([\p{L}\p{N}])([ \t]*)[\uF0E0\uF0DE\uF0DF\uF0E8]([ \t]*)(?=[\p{L}\p{N}])/gu, '$1$2→$3')
      .replace(/[\uF020-\uF0FF]/g, (ch) => SYMBOL_GLYPHS[ch] || ch);
  }
  if (ADOBE_BRACKET_TEST.test(current)) {
    current = current.replace(/[\uF8EB-\uF8FE]/g, (ch) => ADOBE_BRACKETS[ch] || ch);
  }
  if (LIGATURE_TEST.test(current)) {
    current = current.replace(LIGATURE_PATTERN, (ch) => LIGATURES[ch]);
  }
  current = current
    .replace(/[\u00A0\u2000-\u200A\u202F\u205F]/g, ' ')
    // eslint-disable-next-line no-misleading-character-class -- noncharacters and variation selectors are intentionally removed
    .replace(/[\uFDD0-\uFDEF\uFFFE\uFFFF\uFE00]/g, '');
  if (TRUNCATED_MATH_TEST.test(current)) {
    current = restoreTruncatedMathAlphanumerics(current);
  }
  if (DETACHED_ACCENT_TEST.test(current)) {
    current = current.replace(/(\s)([\u0300-\u0308\u030A\u030C])([A-Za-z\u0370-\u03FF\u{1D400}-\u{1D7FF}])/gu, '$1$3$2');
  }
  // eslint-disable-next-line no-control-regex -- 剥离 PDF/OCR 泄漏的软连字符、零宽字符与非空白控制字符
  return current.replace(/[\u00AD\u200B-\u200D\uFEFF\u2060\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
}

/** @param {string} text @returns {string} */
function cleanTypography(text) {
  return applyClosedC7Prose(cleanTypographyCore(text));
}

function cleanAndApplyClosedC7ProseSegment(prose) {
  return mapOutsideLinks(cleanTypographyCore(prose), applyClosedC7Values);
}

/** @param {string} text @returns {string} */
function normalizeDisplayTypography(text) {
  if (!text) return text;
  if (text.indexOf('$') >= 0 && CURRENCY_PER_UNIT_TEST.test(text)) {
    return applyClosedC7Prose(transformProse(text, cleanTypographyCore));
  }
  return transformProse(text, cleanAndApplyClosedC7ProseSegment);
}

/** @param {string} text @returns {string} */
function foldMathAlphanumerics(text) {
  return text.replace(/[\u{1D400}-\u{1D7FF}\u2102\u210A-\u2113\u2115\u2119-\u211D\u2124\u2128\u212C-\u212D\u212F-\u2131\u2133-\u2134]/gu, (ch) => {
    if (ch === 'ℎ') return 'h';
    const folded = ch.normalize('NFKC');
    return Array.from(folded).length === 1 ? folded : ch;
  });
}

/** @param {string} text @returns {string} */
function normalizeTextForSearch(text) {
  return foldMathAlphanumerics(applyClosedC7Prose(cleanTypographyCore(text)));
}

const COMPOUND_PREFIXES = new Set(('multi non anti pre post sub super semi pseudo quasi cross self co re inter intra micro macro nano high low mid medium full half two three four one well long short fast slow real time free zero all bi tri poly aero hydro thermo electro magneto piezo visco turbo rotor wing blade tilt quad hex octo air ground flight hover cruise forward vertical horizontal steady unsteady single double dual open closed far near in out up down off on over under counter contra auto bio geo opt meta ultra hyper extra trans side end top tip root hub duct prop propeller pitch roll yaw wind wake slip flow lift drag noise sound cost data model physics neural deep large small fine coarse first second third state step axis span chord body fuselage tail nacelle battery hybrid electric fuel mass weight power energy force load stress strain heat grid mesh cell node wall shock vortex boundary stream mach reynolds angle speed rate scale order level phase mode band pass line point field space surface volume layer part').split(' '));

/** @param {string} word @returns {boolean} */
function isCompoundHyphenPrefix(word) {
  return COMPOUND_PREFIXES.has(word.toLowerCase());
}

const CLOSED_FDROP_PATTERN = /\b(?:diferent(?:ly|ial|ials|iate|iated|iating|iation)?|diferences?|coeficients?|eficien(?:tly|cies|cy|t)|efect(?:s|ive|ively|iveness|ed|ing)?|afect(?:s|ed|ing)?|suficien(?:tly|cies|cy|t)|takeofs?|tradeofs?|ofsets?(?:ting)?|cutofs?|liftofs?|runofs?|payofs?|dropofs?|fallofs?|rollofs?|of-design|ofline|ofshore|stifness|stifeners?|difus(?:e|ed|es|ing|ion|ivity|er|ers)|bafl(?:e|es|ed|ing)|sufix(?:es)?|ineficien(?:tly|cies|cy|t)|insuficien(?:tly|cies|cy|t)|inefective(?:ly|ness)?|unafected|indiferen(?:t|ce)|eforts?|sufers?|sufered|sufering|dificult(?:y|ies)?|cofer)\b/gi;
const INLINE_COMPOUND_RIGHT_BLOCKLIST = new Set((
  'and or nor to of in on at by for with from as vs versus via into onto over under than that this these those the a an is are was were be whether prefix suffix cited see also not but und oder bis bzw sowie mit von zu im am der die das den dem des ein eine nicht als wie'
).split(' '));
const INLINE_COMPOUND_DASH_SUBSTITUTES = new Set((
  'example aircraft note step part case model data state point line mode level order rate phase field space'
).split(' '));
const PROTECTED_TEXT_TOKEN = /https?:\/\/[^\s<>()]+|10\.\d{4,}\/[^\s<>"')\]]+|[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const PROTECTED_TEXT_TOKEN_TEST = /https?:\/\/[^\s<>()]+|10\.\d{4,}\/[^\s<>"')\]]+|[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const CURRENCY_PER_UNIT = /\$\s*\d[\d,]*(?:\.\d+)?\s*\/\s*[A-Za-z][A-Za-z0-9^]*/g;
const CURRENCY_PER_UNIT_TEST = /\$\s*\d[\d,]*(?:\.\d+)?\s*\/\s*[A-Za-z][A-Za-z0-9^]*/;
const INLINE_COMPOUND_HYPHEN_PATTERN = /\b([A-Za-z]{2,})-[ \t]+([a-z]{2,})\b/g;

function mapOutsideLinks(text, transform) {
  if (!text || !PROTECTED_TEXT_TOKEN_TEST.test(text)) {
    return transform(text);
  }
  let output = '';
  let cursor = 0;
  for (const match of text.matchAll(PROTECTED_TEXT_TOKEN)) {
    const start = match.index;
    output += transform(text.slice(cursor, start));
    output += match[0];
    cursor = start + match[0].length;
  }
  return output + transform(text.slice(cursor));
}

function transformClosedC7Prose(text, transform) {
  if (!text) return text;
  if (text.indexOf('$') < 0 || !CURRENCY_PER_UNIT_TEST.test(text)) {
    return transformProse(text, (prose) => mapOutsideLinks(prose, transform));
  }
  let marker = '\uE000PaperQuayCurrencyDollar\uE001';
  while (text.includes(marker)) marker += '\uE000';
  const protectedCurrency = text.replace(CURRENCY_PER_UNIT, (amount) => amount.replace(/\$/g, marker));
  return transformProse(protectedCurrency, (prose) =>
    mapOutsideLinks(prose, transform)).split(marker).join('$');
}

function preserveWordCase(source, target) {
  if (source === source.toUpperCase()) return target.toUpperCase();
  if (source[0] === source[0].toUpperCase() && source.slice(1) === source.slice(1).toLowerCase()) {
    return target[0].toUpperCase() + target.slice(1).toLowerCase();
  }
  return target;
}

function repairClosedLigatureFDropValue(value) {
  if (!value || (value.indexOf('f') < 0 && value.indexOf('F') < 0)) {
    return value;
  }
  return value.replace(CLOSED_FDROP_PATTERN, (word) =>
    preserveWordCase(word, `${word[0]}${word.slice(1).replace(/f/i, 'ff')}`));
}

function tightenInlineCompoundHyphensValue(value) {
  if (!value || value.indexOf('-') < 0) {
    return value;
  }
  return value.replace(INLINE_COMPOUND_HYPHEN_PATTERN, (full, left, right, offset) => {
    const leftWord = left.toLowerCase();
    const rightWord = right.toLowerCase();
    if (!isCompoundHyphenPrefix(left)) return full;
    if (INLINE_COMPOUND_RIGHT_BLOCKLIST.has(rightWord)) return full;
    if (INLINE_COMPOUND_DASH_SUBSTITUTES.has(leftWord) && !(leftWord === 'space' && rightWord === 'time')) return full;
    if (/[–—][ \t]*$/.test(value.slice(0, offset))) return full;
    if (/\b[A-Za-z]+-[ \t]+(?:and|or|nor)[ \t]+$/i.test(value.slice(0, offset))) return full;
    return `${left}-${right}`;
  });
}

function applyClosedC7Values(value) {
  return tightenInlineCompoundHyphensValue(repairClosedLigatureFDropValue(value));
}

function applyClosedC7Prose(text) {
  return transformClosedC7Prose(text, applyClosedC7Values);
}

/** Repair only closed, corpus-audited single-f typos; ambiguous short words stay unchanged.
 * @param {string} text @returns {string}
 */
function repairClosedLigatureFDrop(text) {
  return transformClosedC7Prose(text, repairClosedLigatureFDropValue);
}

/** Tighten known inline compounds without merging suspended compounds or dash punctuation.
 * @param {string} text @returns {string}
 */
function tightenInlineCompoundHyphens(text) {
  return transformClosedC7Prose(text, tightenInlineCompoundHyphensValue);
}

const CLOSED_COMPOUND_STEM_PATTERNS = [
  /^aero(?:dynamics?|dynamically|space|foils?|nautics?|nautical|acoustics?|elastic(?:ity)?|sols?|planes?|stats?)$/i,
  /^thermo(?:dynamics?|dynamic|plastics?|couples?|stats?)$/i,
  /^hydro(?:dynamics?|dynamic|foils?|statics?)$/i,
  /^electro(?:magnetics?|nics?|static|chemical)$/i,
  /^inter(?:actions?|active|play|faces?|polat(?:e|ed|es|ing|ion)|nal|fer(?:e|ence)|sect(?:ion)?)$/i,
  /^slipstreams?$/i,
  /^cooperat(?:e|ed|es|ing|ion|ive)$/i,
  /^coefficients?$/i,
  /^coordinates?$/i,
];

/** @param {string} left @param {string} right @returns {string} */
function joinHyphenatedBreak(left, right) {
  if (/\u00AD$/.test(left) && /^\p{L}/u.test(right)) return left.slice(0, -1) + right;
  const match = left.match(/([A-Za-z]+)-$/);
  if (match && /^[a-z]/.test(right)) {
    const stem = match[1];
    const rightWord = right.match(/^[a-z]+/)?.[0] || '';
    const mergedWord = stem + rightWord;
    if (rightWord && CLOSED_COMPOUND_STEM_PATTERNS.some((pattern) => pattern.test(mergedWord))) {
      return left.slice(0, -1) + right;
    }
    return (stem.length <= 1 || isCompoundHyphenPrefix(stem) ? left : left.slice(0, -1)) + right;
  }
  if (/[\p{Script=Han}，、]$/u.test(left) && /^[\p{Script=Han}，、]/u.test(right)) return left + right;
  return `${left} ${right}`;
}

function dehyphenateProseSegment(prose) {
  let current = prose;
  if (LIGATURE_TEST.test(current)) {
    current = current.replace(LIGATURE_PATTERN, (ch) => LIGATURES[ch]);
  }
  if (current.indexOf('\n') >= 0) {
    current = current.replace(
      /\b([A-Za-z]{2,})(-\u00AD?|\u00AD)[ \t]*\r?\n[ \t]*([a-z]{2,})\b/g,
      (_full, left, hyphen, right) => joinHyphenatedBreak(left + hyphen, right),
    );
    current = current.replace(
      /\b([A-Za-z]{2,})-[ \t]*\r?\n[ \t]*([A-Z][A-Za-z]*)\b/g,
      (full, left, right) => {
        if (isCompoundHyphenPrefix(left)) return `${left}-${right}`;
        return /^[a-z]{1,2}[A-Z]+$/.test(left) && /^[A-Z]{2,}/.test(right)
          ? left + right : full;
      },
    );
  }
  return cleanTypographyCore(current);
}

function dehyphenateAndCleanProseSegment(prose) {
  return mapOutsideLinks(dehyphenateProseSegment(prose), applyClosedC7Values);
}

/** @param {string} text @returns {string} */
function dehyphenateLineBreaks(text) {
  if (!text) return text;
  if (text.indexOf('$') >= 0 && CURRENCY_PER_UNIT_TEST.test(text)) {
    return applyClosedC7Prose(transformProse(text, dehyphenateProseSegment));
  }
  return transformProse(text, dehyphenateAndCleanProseSegment);
}

/** Single-pass equivalent of `normalizeDisplayTypography(dehyphenateLineBreaks(text))`.
 * @param {string} text @returns {string}
 */
function dehyphenateAndNormalizeTypography(text) {
  return dehyphenateLineBreaks(text);
}

/** @param {string} text @returns {string} */
function sanitizeHeadingTextLite(text) {
  return transformProse(text, (prose) => {
    let heading = prose.replace(/<(sub|sup)\b[^>]*>([\s\S]*?)<\/\1>/gi,
      // eslint-disable-next-line no-control-regex -- 清理标题伪标签内泄漏的不可见控制字符
      (full, _tag, inner) => /[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(inner) ? cleanTypography(inner) : full);
    heading = normalizeDisplayTypography(heading).replace(
      /(?:<(sub|sup)\b[^>]*>[A-Za-z0-9][A-Za-z0-9.,-]*<\/\1>(?:[ \t]+|\+)?){2,}/gi,
      (run) => (/[A-Za-z]{2,}/.test(run.replace(/<[^>]+>/g, '')) ? run.replace(/<\/?(?:sub|sup)\b[^>]*>/gi, '') : run));
    const tagCount = (heading.match(/<(?:sub|sup)\b/gi) || []).length;
    heading = heading.replace(/<(sub|sup)\b[^>]*>([\s\S]*?)<\/\1>/gi,
      (full, tag, inner, offset) => {
        const before = heading.slice(0, offset);
        const after = heading.slice(offset + full.length);
        const stem = before.match(/[A-Za-z]+$/)?.[0] || '';
        const value = inner.trim();
        if (!value || /^[\s.,:;!?，。、：；]+$/.test(value)) return inner;
        // eslint-disable-next-line no-control-regex -- 清理标题伪标签内泄漏的不可见控制字符
        if (/[\x00-\x1F]/.test(inner)) return cleanTypography(inner);
        if (/(?:Fig(?:ure)?|Table|Eq(?:uation)?|Sec(?:tion)?|Ref(?:erence)?)\.?\s*\d+$/i.test(before)) return inner;
        if (tag.toLowerCase() === 'sup' && /^(?:[®©™]|[-+−]?\d+)$/.test(value)) return full;
        if (tag.toLowerCase() === 'sub' && /^(?:\d+|[A-Z])$/.test(value) && /[A-Za-z]$/.test(before)) return full;
        if (/(?:Fig(?:ure)?|Table|Eq(?:uation)?|Sec(?:tion)?|Ref(?:erence)?)\.?\s*\d*$/i.test(before)) return inner;
        if (/\s/.test(value) || tagCount >= 3 ||
            (/^[a-z]+$/.test(value) && (/^[a-z]/.test(after) || stem.length >= 3))) return inner;
        return full;
      });
    return heading;
  }).replace(/\s+/g, ' ').trim();
}

module.exports = {
  LIGATURES,
  PAGE_DECORATION_BLOCK_TYPES,
  isPageDecorationBlockType,
  normalizeDisplayTypography,
  cleanTypography,
  restoreTruncatedMathAlphanumerics,
  foldMathAlphanumerics,
  normalizeTextForSearch,
  repairClosedLigatureFDrop,
  tightenInlineCompoundHyphens,
  isCompoundHyphenPrefix,
  joinHyphenatedBreak,
  dehyphenateLineBreaks,
  dehyphenateAndNormalizeTypography,
  sanitizeHeadingTextLite,
};
