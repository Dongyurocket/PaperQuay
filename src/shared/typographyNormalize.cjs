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

/** Apply a transform only outside matched code and math delimiters.
 * @param {string} text @param {(value: string) => string} transform @returns {string}
 */
function transformProse(text, transform) {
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

/** @param {string} text @returns {string} */
function cleanTypography(text) {
  return text.replace(/[ﬁﬂﬀﬃﬄﬅﬆ]/g, (ch) => LIGATURES[ch])
    // eslint-disable-next-line no-control-regex -- 剥离 PDF/OCR 泄漏的软连字符、零宽字符与非空白控制字符
    .replace(/[\u00AD\u200B-\u200D\uFEFF\u2060\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
}

/** @param {string} text @returns {string} */
function normalizeDisplayTypography(text) {
  return transformProse(text, cleanTypography);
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
  return foldMathAlphanumerics(cleanTypography(normalizeDisplayTypography(text)));
}

const COMPOUND_PREFIXES = new Set(('multi non anti pre post sub super semi pseudo quasi cross self co re inter intra micro macro nano high low mid medium full half two three four one well long short fast slow real time free zero all bi tri poly aero hydro thermo electro magneto piezo visco turbo rotor wing blade tilt quad hex octo air ground flight hover cruise forward vertical horizontal steady unsteady single double dual open closed far near in out up down off on over under counter contra auto bio geo opt meta ultra hyper extra trans side end top tip root hub duct prop propeller pitch roll yaw wind wake slip flow lift drag noise sound cost data model physics neural deep large small fine coarse first second third state step axis span chord body fuselage tail nacelle battery hybrid electric fuel mass weight power energy force load stress strain heat grid mesh cell node wall shock vortex boundary stream mach reynolds angle speed rate scale order level phase mode band pass line point field space surface volume layer part').split(' '));

/** @param {string} word @returns {boolean} */
function isCompoundHyphenPrefix(word) {
  return COMPOUND_PREFIXES.has(word.toLowerCase());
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

/** @param {string} text @returns {string} */
function dehyphenateLineBreaks(text) {
  return transformProse(text, (prose) => {
    const expanded = prose.replace(/[ﬁﬂﬀﬃﬄﬅﬆ]/g, (ch) => LIGATURES[ch]);
    const joined = expanded.replace(/\b([A-Za-z]{2,})(-\u00AD?|\u00AD)[ \t]*\r?\n[ \t]*([a-z]{2,})\b/g,
      (_full, left, hyphen, right) => joinHyphenatedBreak(left + hyphen, right));
    return cleanTypography(joined.replace(/\b([A-Za-z]{2,})-[ \t]*\r?\n[ \t]*([A-Z][A-Za-z]*)\b/g,
      (full, left, right) => {
        if (isCompoundHyphenPrefix(left)) return `${left}-${right}`;
        return /^[a-z]{1,2}[A-Z]+$/.test(left) && /^[A-Z]{2,}/.test(right)
          ? left + right : full;
      }));
  });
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
  PAGE_DECORATION_BLOCK_TYPES,
  isPageDecorationBlockType,
  normalizeDisplayTypography,
  foldMathAlphanumerics,
  normalizeTextForSearch,
  isCompoundHyphenPrefix,
  joinHyphenatedBreak,
  dehyphenateLineBreaks,
  sanitizeHeadingTextLite,
};
