const SHORT_SYMBOL_STOPWORDS = new Set([
  'in', 'on', 'at', 'of', 'to', 'is', 'it', 'as', 'by', 'or', 'an', 'be',
  'we', 'he', 'do', 'go', 'if', 'no', 'so', 'up', 'my', 'us', 'vs', 'am',
  'pm', 'ok', 'ai', 'qa', 'id', 'et', 'al', 'eg', 'ie', 'the', 'and', 'for',
  'not', 'are', 'was', 'has', 'had', 'can', 'use', 'via', 'per', 'all', 'its',
  'fig', 'tab', 'sec', 'ref', 'eq', 'eqs', 'tag', 'km', 'kg', 'mm', 'hz',
]);

// 常见中英文停用词：构造 FTS 查询前剔除，防止高频功能词 OR 污染词法通道并绕过相关性过滤。
const EN_STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'if', 'in', 'on', 'at', 'to', 'for', 'of',
  'with', 'by', 'from', 'as', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would', 'could', 'should',
  'may', 'might', 'must', 'can', 'this', 'that', 'these', 'those', 'it', 'its',
  'they', 'them', 'their', 'we', 'our', 'you', 'your', 'he', 'she', 'his', 'her',
  'what', 'which', 'who', 'whom', 'whose', 'where', 'when', 'why', 'how',
  'all', 'any', 'both', 'each', 'few', 'more', 'most', 'other', 'some', 'such',
  'no', 'nor', 'not', 'only', 'own', 'same', 'so', 'than', 'too', 'very', 'just',
  'about', 'into', 'through', 'during', 'before', 'after', 'above', 'below',
  'between', 'out', 'off', 'over', 'under', 'again', 'further', 'then', 'once',
  'here', 'there', 'also', 'please', 'tell', 'explain', 'describe', 'summarize',
  'paper', 'article', 'study', 'does', 'using', 'used', 'via', 'per', 'vs',
  'et', 'al', 'eg', 'ie', 'am', 'pm', 'ok',
]);

const ZH_STOPWORDS = new Set([
  '的', '了', '吗', '呢', '吧', '啊', '呀', '是', '在', '和', '与', '及', '或',
  '从', '由', '到', '为', '中', '里', '上', '下', '有', '把', '被', '将', '让', '给',
  '对', '向', '于', '以', '而', '且', '但', '并', '都', '也', '还', '就', '再',
  '很', '更', '最', '什么', '哪里', '哪儿', '哪里来', '哪儿来', '哪来的', '怎么', '如何',
  '为什么', '为啥', '哪些', '哪个', '请问', '帮我', '帮忙', '一下', '一点', '能否',
  '可以', '这个', '那个', '这些', '那些', '本文', '这篇', '论文', '文章', '作者',
  '介绍', '说明', '解释', '总结', '概括', '一下吗', '是什么', '有哪些', '怎么样',
]);

const CJK_CHAR_CLASS = '\\u4e00-\\u9fff\\u3040-\\u30ff\\uac00-\\ud7af';
const CJK_ONLY_RE = new RegExp(`^[${CJK_CHAR_CLASS}]+$`, 'u');
const CJK_STOP_BOUNDARY_RE = /(?:这篇论文|这篇文章|哪里来的|哪儿来的|是什么|有哪些|怎么样|为什么|在哪里|哪里来|哪儿来|哪来的|什么|怎么|如何|哪些|哪个|请问|帮我|帮忙|一下|一点|能否|可以|这个|那个|这些|那些|本文|这篇|关于|以及|或者|并且|而且|但是|因此|所以|如果|如何|的|了|吗|呢|吧|啊|呀|是|在|和|与|及|或|从|由|到|为|中|里|有|把|被|将|让|给|对|于|以|都|也|还|就)+/g;
const CLOSED_FDROP_PATTERN = /\b(?:diferent(?:ly|ial|ials|iate|iated|iating|iation)?|diferences?|coeficients?|eficien(?:tly|cies|cy|t)|efect(?:s|ive|ively|iveness|ed|ing)?|afect(?:s|ed|ing)?|suficien(?:tly|cies|cy|t)|takeofs?|tradeofs?|ofsets?(?:ting)?|cutofs?|liftofs?|runofs?|payofs?|dropofs?|fallofs?|rollofs?|of-design|ofline|ofshore|stifness|stifeners?|difus(?:e|ed|es|ing|ion|ivity|er|ers)|bafl(?:e|es|ed|ing)|sufix(?:es)?|ineficien(?:tly|cies|cy|t)|insuficien(?:tly|cies|cy|t)|inefective(?:ly|ness)?|unafected|indiferen(?:t|ce)|eforts?|sufers?|sufered|sufering|dificult(?:y|ies)?|cofer)\b/gi;
const QUERY_COMPOUND_PREFIXES = new Set(('multi non anti pre post sub super semi pseudo quasi cross self co re inter intra micro macro nano high low mid medium full half two three four one well long short fast slow real time free zero all bi tri poly aero hydro thermo electro magneto piezo visco turbo rotor wing blade tilt quad hex octo air ground flight hover cruise forward vertical horizontal steady unsteady single double dual open closed far near in out up down off on over under counter contra auto bio geo opt meta ultra hyper extra trans side end top tip root hub duct prop propeller pitch roll yaw wind wake slip flow lift drag noise sound cost data model physics neural deep large small fine coarse first second third state step axis span chord body fuselage tail nacelle battery hybrid electric fuel mass weight power energy force load stress strain heat grid mesh cell node wall shock vortex boundary stream mach reynolds angle speed rate scale order level phase mode band pass line point field space surface volume layer part').split(' '));
const QUERY_COMPOUND_RIGHT_BLOCKLIST = new Set(('and or nor to of in on at by for with from as vs versus via into onto over under than that this these those the a an is are was were be whether prefix suffix cited see also not but und oder bis bzw sowie mit von zu im am der die das den dem des ein eine nicht als wie').split(' '));
const QUERY_COMPOUND_DASH_SUBSTITUTES = new Set(('example aircraft note step part case model data state point line mode level order rate phase field space').split(' '));
const PROTECTED_TEXT_TOKEN = /https?:\/\/[^\s<>()]+|10\.\d{4,}\/[^\s<>"')\]]+|[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const CURRENCY_PER_UNIT = /\$\s*\d[\d,]*(?:\.\d+)?\s*\/\s*[A-Za-z][A-Za-z0-9^]*/g;

function isEscaped(value, index) {
  let count = 0;
  while (index > 0 && value[--index] === '\\') count += 1;
  return count % 2 === 1;
}

function transformQueryProse(text, transform) {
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
      } else index += environment[0].length;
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
      const wrongRun = closing[0] === '`' &&
        (text[end - 1] === '`' || text[end + closing.length] === '`');
      if (!isEscaped(text, end) && !wrongRun) break;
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

function mapOutsideLinks(text, transform) {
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

function transformQueryC7Prose(text, transform) {
  let marker = '\uE000PaperQuayCurrencyDollar\uE001';
  while (text.includes(marker)) marker += '\uE000';
  const protectedCurrency = text.replace(CURRENCY_PER_UNIT, (amount) => amount.replace(/\$/g, marker));
  return transformQueryProse(protectedCurrency, (prose) =>
    mapOutsideLinks(prose, transform)).split(marker).join('$');
}

function applyClosedFDropCorrections(text) {
  return text.replace(CLOSED_FDROP_PATTERN, (word) => {
    const corrected = `${word[0]}${word.slice(1).replace(/f/i, 'ff')}`;
    if (word === word.toUpperCase()) return corrected.toUpperCase();
    if (word[0] === word[0].toUpperCase() && word.slice(1) === word.slice(1).toLowerCase()) {
      return corrected[0].toUpperCase() + corrected.slice(1).toLowerCase();
    }
    return corrected;
  });
}

function cleanText(value) {
  if (typeof value !== 'string') return '';
  const ligatures = { 'ﬁ': 'fi', 'ﬂ': 'fl', 'ﬀ': 'ff', 'ﬃ': 'ffi', 'ﬄ': 'ffl', 'ﬅ': 'st', 'ﬆ': 'st' };
  const cleaned = value.replace(/[ﬁﬂﬀﬃﬄﬅﬆ]/g, (char) => ligatures[char])
    .replace(/[\u00A0\u2000-\u200A\u202F\u205F]/g, ' ')
    // eslint-disable-next-line no-misleading-character-class -- noncharacters and variation selectors are intentionally removed
    .replace(/[\uFDD0-\uFDEF\uFFFE\uFFFF\uFE00]/g, '')
    .replace(/[\uF020-\uF0FF\uF8EB-\uF8FE]/g, '')
    .replace(/[\uD400-\uD7A3]/g, (char) => {
      const codePoint = char.charCodeAt(0) + 0x10000;
      const restored = String.fromCodePoint(codePoint);
      return /\p{Assigned}/u.test(restored) ? restored : char;
    })
    // eslint-disable-next-line no-control-regex -- 剥离 PDF/OCR 泄漏的软连字符、零宽字符与非空白控制字符
    .replace(/[\u00AD\u200B-\u200D\uFEFF\u2060\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
    .replace(/[\u{1D400}-\u{1D7FF}\u2102\u210A-\u2113\u2115\u2119-\u211D\u2124\u2128\u212C-\u212D\u212F-\u2131\u2133-\u2134]/gu, (char) => {
      if (char === 'ℎ') return 'h';
      const folded = char.normalize('NFKC');
      return Array.from(folded).length === 1 ? folded : char;
    }).trim();
  return transformQueryC7Prose(cleaned, (segment) =>
    applyClosedFDropCorrections(segment.replace(/\b([A-Za-z]{2,})-[ \t]+([a-z]{2,})\b/g, (full, left, right, offset) => {
      const leftWord = left.toLowerCase();
      const rightWord = right.toLowerCase();
      if (!QUERY_COMPOUND_PREFIXES.has(leftWord)) return full;
      if (QUERY_COMPOUND_RIGHT_BLOCKLIST.has(rightWord)) return full;
      if (QUERY_COMPOUND_DASH_SUBSTITUTES.has(leftWord) && !(leftWord === 'space' && rightWord === 'time')) return full;
      if (/[–—][ \t]*$/.test(segment.slice(0, offset))) return full;
      if (/\b[A-Za-z]+-[ \t]+(?:and|or|nor)[ \t]+$/i.test(segment.slice(0, offset))) return full;
      return `${left}-${right}`;
    })));
}

function stripRagQueryTemplateNoise(rawQuery) {
  const trimmed = cleanText(rawQuery);
  if (!trimmed) {
    return { question: '', excerpt: '', combined: '' };
  }

  const match = trimmed.match(/^Question:\s*([\s\S]*?)(?:\n{2,}Selected excerpt:\s*([\s\S]*))?$/);
  if (!match) {
    return { question: trimmed, excerpt: '', combined: trimmed };
  }

  const question = cleanText(match[1]);
  const excerpt = cleanText(match[2]);
  const combined = [question, excerpt].filter(Boolean).join('\n');
  return { question, excerpt, combined };
}

function pushUnique(target, seen, value, maxItems = 32) {
  const normalized = cleanText(value);
  if (!normalized || seen.has(normalized) || target.length >= maxItems) {
    return;
  }
  seen.add(normalized);
  target.push(normalized);
}

function expandNumericSequence(rawSegment) {
  const cleaned = cleanText(rawSegment);
  if (!cleaned) return [];

  const rangeMatch = cleaned.match(/^[（(]?\s*(\d{1,3})\s*[)）]?\s*(?:[-–—~～至到])\s*[（(]?\s*(\d{1,3})\s*[)）]?$/);
  if (rangeMatch) {
    const start = Number(rangeMatch[1]);
    const end = Number(rangeMatch[2]);
    if (Number.isInteger(start) && Number.isInteger(end) && end >= start && end - start <= 10) {
      return Array.from({ length: end - start + 1 }, (_, index) => String(start + index));
    }
  }

  const matches = cleaned.match(/\d{1,3}(?:\.\d{1,2})?/g) ?? [];
  return matches;
}

function extractFormulaNumbers(text, { includeStandaloneParens = true } = {}) {
  const source = cleanText(text);
  if (!source) return [];

  const numbers = [];
  const seen = new Set();

  const explicitPattern =
    /(?:公式|方程|等式|式|Equations?|Eqs?\.?)\s*([（(]?\s*\d{1,3}(?:\.\d{1,2})?\s*[)）]?(?:\s*(?:[-–—~～至到,，、]|and)\s*[（(]?\s*\d{1,3}(?:\.\d{1,2})?\s*[)）]?){0,5})/gi;
  for (const match of source.matchAll(explicitPattern)) {
    const body = match[1] ?? '';
    for (const part of body.split(/[,，、]|\band\b/i)) {
      for (const number of expandNumericSequence(part)) {
        pushUnique(numbers, seen, number, 12);
      }
    }
  }

  if (includeStandaloneParens) {
    const parenPattern = /(?:^|[\s,，。：:;；])[(（](\d{1,2}(?:\.\d{1,2})?)[)）](?=$|[\s,，。：:;；的里中])/g;
    for (const match of source.matchAll(parenPattern)) {
      pushUnique(numbers, seen, match[1], 12);
    }
  }

  return numbers;
}

function extractReferenceNumbers(text) {
  const source = cleanText(text);
  if (!source) return [];

  const numbers = [];
  const seen = new Set();

  const bracketPattern = /\[(\d{1,3}(?:\s*(?:[-–—]|,|，)\s*\d{1,3})*)\]/g;
  for (const match of source.matchAll(bracketPattern)) {
    const body = match[1] ?? '';
    for (const part of body.split(/[,，]/)) {
      for (const number of expandNumericSequence(part)) {
        pushUnique(numbers, seen, number, 12);
      }
    }
  }

  const explicitRefPatterns = [
    /(?:参考文献|文献|引文|资料|Ref\.?|Refs\.?|Reference|References)\s*(?:中的)?(?:第\s*)?(\d{1,3})\s*(?:条|篇|号)?/gi,
    /第\s*(\d{1,3})\s*条(?:参考文献|文献|引文)/gi,
  ];
  for (const pattern of explicitRefPatterns) {
    for (const match of source.matchAll(pattern)) {
      pushUnique(numbers, seen, match[1], 12);
    }
  }

  return numbers;
}

function hasSourceOriginIntent(text) {
  const source = cleanText(text);
  if (!source) return false;
  return /(?:哪里来|哪儿来|出自|来源|出处|哪篇|参考文献|引用自|引自|依据|出处是|who\s+proposed|derived\s+from|where\s+does[\s\S]{0,40}come\s+from|source\s+of|reference|cite[sd]?)/i.test(source);
}

function extractShortSymbolTokens(text) {
  const source = cleanText(text);
  if (!source) return [];

  const symbols = [];
  const seen = new Set();
  const tokenPattern = new RegExp(`(^|[^A-Za-z0-9_])((?:Re|Ma|St|Nu|Pr|Kn|Cd|SPL)_[A-Za-z0-9]{1,3}|[A-Za-z](?:_[A-Za-z0-9]{1,3}|[A-Za-z0-9]{1,2}))(?=$|[^A-Za-z0-9_])`, 'g');

  for (const match of source.matchAll(tokenPattern)) {
    const token = match[2];
    if (!token) continue;
    const lower = token.toLowerCase();
    if (SHORT_SYMBOL_STOPWORDS.has(lower)) continue;
    if (/^\d+$/.test(token)) continue;
    // Skip normal 3-letter English words unless they have an underscore or typical coefficient/metric pattern.
    if (token.length === 3 && !token.includes('_') && !/^[cC][a-zA-Z0-9]{2}$/.test(token) && /^[a-z]{3}$/.test(token)) {
      continue;
    }
    pushUnique(symbols, seen, token, 8);
  }

  return symbols;
}

function buildSymbolLatexVariants(symbol) {
  const cleaned = cleanText(symbol);
  if (!cleaned) return [];

  const variants = [];
  const seen = new Set();

  const multiMatch = cleaned.match(/^((?:Re|Ma|St|Nu|Pr|Kn|Cd|SPL))_([A-Za-z0-9]{1,3})$/);
  if (multiMatch) {
    const [, base, sub] = multiMatch;
    return [cleaned, `${base}_{${sub}}`, `\\mathrm{${base}}_{${sub}}`, `${base}${sub}`];
  }

  const underscoreMatch = cleaned.match(/^([A-Za-z])_([A-Za-z0-9]{1,3})$/);
  const compactMatch = cleaned.match(/^([A-Za-z])([A-Za-z0-9]{1,2})$/);
  const base = underscoreMatch?.[1] ?? compactMatch?.[1] ?? '';
  const sub = underscoreMatch?.[2] ?? compactMatch?.[2] ?? '';

  if (base && sub) {
    const upperBase = base.toUpperCase();
    const lowerBase = base.toLowerCase();
    const lowerSub = sub.toLowerCase();
    const spacedSub = lowerSub.split('').join(' ');

    for (const candidate of [
      `${upperBase} _{${lowerSub}}`,
      `${upperBase}_{${lowerSub}}`,
      `${upperBase}_${lowerSub}`,
      `${lowerBase} _{${lowerSub}}`,
      `${lowerBase}_{${lowerSub}}`,
      ...(spacedSub !== lowerSub ? [`${upperBase} _{${spacedSub}}`, `${lowerBase} _{${spacedSub}}`] : []),
    ]) {
      pushUnique(variants, seen, candidate, 8);
    }
  }

  return variants;
}

function isStopwordToken(token) {
  const cleaned = cleanText(token);
  if (!cleaned) return true;
  if (CJK_ONLY_RE.test(cleaned)) {
    return ZH_STOPWORDS.has(cleaned);
  }
  return EN_STOPWORDS.has(cleaned.toLowerCase());
}

/** 对 4–6 字中文连续片段追加 2–3 字重叠切分，提升 FTS5 trigram 与短词召回。 */
function expandCjkSegment(segment, { includeBigrams = false } = {}) {
  const out = [];
  const seen = new Set();
  const push = (val) => {
    if (!val || val.length < 2 || ZH_STOPWORDS.has(val) || seen.has(val)) return;
    seen.add(val);
    out.push(val);
  };

  push(segment);

  if (segment.length >= 4 && segment.length <= 6) {
    // 3 字重叠切分（适配 FTS5 trigram）
    for (let i = 0; i <= segment.length - 3; i += 1) {
      push(segment.slice(i, i + 3));
    }
    if (includeBigrams) {
      // 2 字重叠切分（适配短词兜底与词法覆盖率）
      for (let i = 0; i <= segment.length - 2; i += 1) {
        push(segment.slice(i, i + 2));
      }
    }
  } else if (segment.length > 6) {
    for (let i = 0; i <= segment.length - 3; i += 2) {
      push(segment.slice(i, i + 3));
    }
  }

  return out;
}

function tokenizeMixedLanguageText(text, { includeCjkBigrams = false, keepStopwords = false } = {}) {
  const source = cleanText(text);
  if (!source) return [];

  const tokens = [];
  const seen = new Set();
  const segmentRegex = new RegExp(`([A-Za-z0-9_]+|[${CJK_CHAR_CLASS}]+|[\\p{L}\\p{N}_]+)`, 'gu');

  for (const match of source.matchAll(segmentRegex)) {
    const segment = match[1];
    if (!segment) continue;

    if (CJK_ONLY_RE.test(segment)) {
      const parts = segment
        .split(CJK_STOP_BOUNDARY_RE)
        .map((part) => part.trim())
        .filter((part) => part.length >= 2 && (keepStopwords || !ZH_STOPWORDS.has(part)));

      if (parts.length > 0) {
        for (const part of parts) {
          for (const piece of expandCjkSegment(part, { includeBigrams: includeCjkBigrams })) {
            pushUnique(tokens, seen, piece, 32);
          }
        }
      } else if (segment.length >= 2 && (keepStopwords || !ZH_STOPWORDS.has(segment))) {
        for (const piece of expandCjkSegment(segment, { includeBigrams: includeCjkBigrams })) {
          pushUnique(tokens, seen, piece, 32);
        }
      }
      continue;
    }

    if (!keepStopwords && isStopwordToken(segment)) {
      continue;
    }

    pushUnique(tokens, seen, segment, 32);
  }

  return tokens;
}

/**
 * 提取 `< 3` 字符的核心查询词（双字中文术语如“模型/误差/收敛”，双字英文缩写如 RL/KL/3D/L2），
 * 用于弥补 FTS5 `trigram` 无法命中 `< 3` 字符词条的盲区。
 */
function extractShortCoreTerms(rawQuery) {
  const { question, combined } = stripRagQueryTemplateNoise(rawQuery);
  const source = question || combined;
  if (!source) return [];

  const terms = [];
  const seen = new Set();
  const seenLower = new Set();
  const pushTerm = (value) => {
    const cleaned = cleanText(value);
    if (!cleaned || cleaned.length < 2 || cleaned.length >= 3) return;
    if (isStopwordToken(cleaned)) return;
    if (/^\d+$/.test(cleaned)) return;
    const key = CJK_ONLY_RE.test(cleaned) ? cleaned : cleaned.toLowerCase();
    if (seenLower.has(key)) return;
    seenLower.add(key);
    pushUnique(terms, seen, cleaned, 12);
  };

  for (const token of tokenizeMixedLanguageText(source, { includeCjkBigrams: false })) {
    if (token.length === 2) {
      pushTerm(token);
    }
  }

  return terms;
}

/** 提取用于相关性覆盖率评估的实词列表（已剔除停用词）。 */
function extractQueryContentTerms(rawQuery) {
  const { question, combined } = stripRagQueryTemplateNoise(rawQuery);
  const source = question || combined;
  if (!source) return [];

  const terms = [];
  const seen = new Set();
  for (const token of tokenizeMixedLanguageText(source, { includeCjkBigrams: false })) {
    if (token.length < 2) continue;
    const key = CJK_ONLY_RE.test(token) ? token : token.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(token);
    if (terms.length >= 16) break;
  }

  for (const shortTerm of extractShortCoreTerms(source)) {
    const key = CJK_ONLY_RE.test(shortTerm) ? shortTerm : shortTerm.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(shortTerm);
    if (terms.length >= 20) break;
  }

  return terms;
}

function textMatchesTerm(text, lowerText, term) {
  if (!term) return false;
  if (CJK_ONLY_RE.test(term)) {
    return text.includes(term);
  }
  if (term.length <= 2) {
    return new RegExp(`(?:^|[^A-Za-z0-9_])${escapeRegExp(term)}(?=$|[^A-Za-z0-9_])`, 'i').test(text);
  }
  return lowerText.includes(term.toLowerCase());
}

/** 计算片段对查询实词的词法覆盖率（0..1）；无实词时返回 null。 */
function computeQueryTermCoverage(chunkText, rawQuery) {
  const text = cleanText(chunkText);
  if (!text) return 0;
  const contentTerms = extractQueryContentTerms(rawQuery);
  if (contentTerms.length === 0) return null;

  const lowerText = text.toLowerCase();
  let matched = 0;
  for (const term of contentTerms) {
    if (textMatchesTerm(text, lowerText, term)) {
      matched += 1;
    }
  }
  return matched / contentTerms.length;
}

function buildFtsMatchQuery(value) {
  const { question, excerpt, combined } = stripRagQueryTemplateNoise(value);
  const effectiveText = question || combined;
  if (!effectiveText) {
    return '';
  }

  const terms = [];
  const seen = new Set();
  const formulaNumbers = extractFormulaNumbers(combined);
  const referenceNumbers = extractReferenceNumbers(combined);
  const shortSymbols = extractShortSymbolTokens(question || combined);

  // Add formula, reference, and math-subscript expansions first so query boilerplate
  // never crowds out high-signal formula identifiers within the 32-term FTS limit.
  for (const num of formulaNumbers) {
    pushUnique(terms, seen, `tag{${num}}`, 32);
    pushUnique(terms, seen, `(${num})`, 32);
    pushUnique(terms, seen, `Eq. ${num}`, 32);
    pushUnique(terms, seen, `Eqs. ${num}`, 32);
  }

  for (const refNum of referenceNumbers) {
    pushUnique(terms, seen, `[${refNum}]`, 32);
    if (refNum.length >= 2) {
      pushUnique(terms, seen, `${refNum}.`, 32);
    }
  }

  for (const symbol of shortSymbols) {
    pushUnique(terms, seen, symbol, 32);
    for (const variant of buildSymbolLatexVariants(symbol)) {
      pushUnique(terms, seen, variant, 32);
    }
  }

  // FTS5 trigram 需要至少 3 字符才能产生有效 trigram；`< 3` 核心词由 exact/LIKE 通道负责兜底。
  for (const token of tokenizeMixedLanguageText(effectiveText, { includeCjkBigrams: false })) {
    if (token.length >= 3) {
      pushUnique(terms, seen, token, 32);
    }
  }

  // If excerpt was present and question alone produced very few terms, include excerpt tokens.
  if (excerpt && terms.length < 6) {
    for (const token of tokenizeMixedLanguageText(excerpt.slice(0, 400), { includeCjkBigrams: false })) {
      if (token.length >= 3) {
        pushUnique(terms, seen, token, 32);
      }
    }
  }

  return terms
    .slice(0, 32)
    .map((term) => `"${term.replace(/"/g, '""')}"`)
    .join(' OR ');
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compactMathSpaces(text) {
  return String(text ?? '')
    .replace(/\s*_\s*\{\s*([^{}]+?)\s*\}/g, (_m, sub) => `_${sub.replace(/\s+/g, '')}`)
    .replace(/\s*\^\s*\{\s*([^{}]+?)\s*\}/g, (_m, sup) => `^${sup.replace(/\s+/g, '')}`)
    .replace(/(\d)\.\s+(\d)/g, '$1.$2');
}

function chunkMatchesFormulaNumber(text, rawNum) {
  const source = cleanText(text);
  const num = cleanText(rawNum);
  if (!source || !num) return false;

  const escaped = escapeRegExp(num);
  if (new RegExp(`\\\\tag\\{\\s*${escaped}\\s*\\}`).test(source)) {
    return true;
  }

  if (new RegExp(`\\\\label\\{(?:eq:)?\\s*${escaped}\\s*\\}`, 'i').test(source)) {
    return true;
  }

  // Standalone equation number (6) in plain-text/pdf-text formulas, avoiding prose citations like "Eq. (6)".
  const parenRegex = new RegExp(`(?:^|\\s|,|\\.)${escapeRegExp(`(${num})`)}(?=\\s*$|[.,;]|\\s+[A-Za-z0-9\\\\$])`, 'gm');
  for (const match of source.matchAll(parenRegex)) {
    const matchIndex = match.index ?? 0;
    const beforeShort = source.slice(Math.max(0, matchIndex - 32), matchIndex + 1);
    if (/(?:Eqs?|Equations?|Formula|Formulas|式|公式|方程|等式)\.?(?:\s|\(\d+(?:\.\d+)?\)|[,，、\-–—]|and|or|与|和)*$/i.test(beforeShort)) {
      continue;
    }

    const lineStart = source.lastIndexOf('\n', matchIndex) + 1;
    const nextNewline = source.indexOf('\n', matchIndex);
    const lineEnd = nextNewline === -1 ? source.length : nextNewline;
    const localWindow = source.slice(
      Math.max(lineStart, matchIndex - 120),
      Math.min(lineEnd, matchIndex + 80),
    );
    if (/[=\\]/.test(localWindow) || /\b(?:sin|cos|tan|exp|log|sqrt|frac|sum)\b/i.test(localWindow)) {
      return true;
    }
  }

  return false;
}

function chunkMatchesReferenceEntry(text, rawNum) {
  const source = cleanText(text);
  const num = cleanText(rawNum);
  if (!source || !num) return false;

  const escaped = escapeRegExp(num);
  const entryAtStart = new RegExp(`(?:^|\\n)\\s*(?:\\[\\s*${escaped}\\s*\\]|${escaped}[.)]\\s+[A-Z\\u4e00-\\u9fff])`);
  if (entryAtStart.test(source)) {
    return true;
  }

  // Merged pdf-text or grouped reference block: "... 18. Leishman JG (2000)...", "... 18. J. G. Leishman...", "[18] Smith..."
  const inlineBibEntry = new RegExp(
    `(?:^|\\s)(?:\\[\\s*${escaped}\\s*\\]\\s+[A-Z\\u4e00-\\u9fff]|${escaped}\\.\\s+(?:[A-Z][A-Za-z-]*\\.?\\s+[A-Z]|[A-Z][a-z]+,\\s+[A-Z]|[\\u4e00-\\u9fff]{2,}))`,
  );
  return inlineBibEntry.test(source);
}

function scoreChunkByExactQuerySignals(chunkText, rawQuery) {
  const text = cleanText(chunkText);
  if (!text) return 0;

  const { question, combined } = stripRagQueryTemplateNoise(rawQuery);
  const formulaNumbers = extractFormulaNumbers(combined);
  const referenceNumbers = extractReferenceNumbers(combined);
  const shortSymbols = extractShortSymbolTokens(question || combined);
  const shortCoreTerms = extractShortCoreTerms(question || combined);

  if (
    formulaNumbers.length === 0 &&
    referenceNumbers.length === 0 &&
    shortSymbols.length === 0 &&
    shortCoreTerms.length === 0
  ) {
    return 0;
  }

  let score = 0;
  const compacted = compactMathSpaces(text);
  const lowerText = text.toLowerCase();
  const citedFormulaNumbers = formulaNumbers.length > 0
    ? new Set(extractFormulaNumbers(text, { includeStandaloneParens: false }))
    : null;

  for (const num of formulaNumbers) {
    if (chunkMatchesFormulaNumber(text, num)) {
      score += 12;
    } else if (citedFormulaNumbers?.has(num) || new RegExp(`\\bEq(?:s|uation)?\\.?\\s*${escapeRegExp(num)}\\b`, 'i').test(text)) {
      score += 4;
    }
  }

  for (const refNum of referenceNumbers) {
    if (chunkMatchesReferenceEntry(text, refNum)) {
      score += 10;
    } else if (new RegExp(`\\[${escapeRegExp(refNum)}\\]`).test(text)) {
      score += 4;
    }
  }

  const scoredSymbolsLower = new Set();
  for (const symbol of shortSymbols) {
    scoredSymbolsLower.add(symbol.toLowerCase());
    const underscoreMatch = symbol.match(/^([A-Za-z])_?([A-Za-z0-9]{1,3})$/);
    if (underscoreMatch) {
      const base = escapeRegExp(underscoreMatch[1]);
      const sub = escapeRegExp(underscoreMatch[2]);
      const symbolRegex = new RegExp(`(?:^|[^A-Za-z0-9_])${base}\\s*_?\\s*${sub}(?=$|[^A-Za-z0-9_])`, 'i');
      if (symbolRegex.test(compacted)) {
        score += 5;
        continue;
      }
    }

    const plainRegex = new RegExp(`(?:^|[^A-Za-z0-9_])${escapeRegExp(symbol)}(?=$|[^A-Za-z0-9_])`, 'i');
    if (plainRegex.test(compacted)) {
      score += 3;
    }
  }

  for (const term of shortCoreTerms) {
    if (!CJK_ONLY_RE.test(term) && scoredSymbolsLower.has(term.toLowerCase())) {
      continue;
    }
    if (textMatchesTerm(text, lowerText, term)) {
      score += 4;
    }
  }

  return score;
}

function normalizePaperIdentity(row) {
  const raw = cleanText(row?.documentKey || row?.paperId);
  return raw.replace(/^native-library:/, '');
}

/**
 * 同文献同页跨源去重：同一 `(documentKey, pageIndex)` 同时存在 `mineru-markdown`
 * 与 `pdf-text` 命中时优先保留结构更干净的 `mineru-markdown`，将冗余 `pdf-text`
 * 后置作为兜底，避免同一页内容重复占用多个 Top-K 槽位。
 */
function dedupeCrossSourceByPage(rows, limit) {
  const input = Array.isArray(rows) ? rows : [];
  if (input.length <= 1) {
    return typeof limit === 'number' && limit > 0 ? input.slice(0, limit) : input.slice();
  }

  const mineruDocPages = new Set();
  for (const row of input) {
    const docId = normalizePaperIdentity(row);
    if (
      row?.sourceType === 'mineru-markdown' &&
      row?.pageIndex !== null &&
      row?.pageIndex !== undefined &&
      Number.isFinite(Number(row.pageIndex))
    ) {
      mineruDocPages.add(`${docId}::${Number(row.pageIndex)}`);
    }
  }

  const primary = [];
  const deferred = [];
  for (const row of input) {
    const docId = normalizePaperIdentity(row);
    const hasPage =
      row?.pageIndex !== null &&
      row?.pageIndex !== undefined &&
      Number.isFinite(Number(row.pageIndex));
    const hasExact = Array.isArray(row?.channels) && row.channels.includes('exact');
    if (
      row?.sourceType === 'pdf-text' &&
      !hasExact &&
      hasPage &&
      mineruDocPages.has(`${docId}::${Number(row.pageIndex)}`)
    ) {
      deferred.push(row);
      continue;
    }
    primary.push(row);
  }

  const combined = [...primary, ...deferred];
  return typeof limit === 'number' && limit > 0 ? combined.slice(0, limit) : combined;
}

/**
 * 跨文献检索的单篇多样性配额：防止单篇长论文吞掉全部 Top-K 名额。
 * 仅在满足配额后仍不足 `limit`（如单篇库或高相关论文极少）时，从溢出候选按原顺序补齐。
 */
function applyPerPaperDiversityQuota(rows, limit, options = {}) {
  const input = Array.isArray(rows) ? rows : [];
  const safeLimit = Math.max(1, Math.round(Number(limit)) || input.length || 1);
  if (input.length <= 1) {
    return input.slice(0, safeLimit);
  }

  const rawCap = Number(options?.maxChunksPerPaper);
  const maxPerPaper = Number.isFinite(rawCap) && rawCap >= 1
    ? Math.floor(rawCap)
    : Math.min(3, Math.max(2, Math.ceil(safeLimit / 2)));

  const counts = new Map();
  const picked = [];
  const overflow = [];

  for (const row of input) {
    const paperKey = normalizePaperIdentity(row) || '__unknown__';
    const current = counts.get(paperKey) ?? 0;
    if (current < maxPerPaper) {
      counts.set(paperKey, current + 1);
      picked.push(row);
      if (picked.length >= safeLimit) {
        return picked;
      }
    } else {
      overflow.push(row);
    }
  }

  if (options?.allowBackfill !== false) {
    for (const row of overflow) {
      picked.push(row);
      if (picked.length >= safeLimit) {
        break;
      }
    }
  }

  return picked;
}

module.exports = {
  EN_STOPWORDS,
  ZH_STOPWORDS,
  applyPerPaperDiversityQuota,
  buildFtsMatchQuery,
  chunkMatchesFormulaNumber,
  chunkMatchesReferenceEntry,
  compactMathSpaces,
  computeQueryTermCoverage,
  dedupeCrossSourceByPage,
  extractFormulaNumbers,
  extractQueryContentTerms,
  extractReferenceNumbers,
  extractShortCoreTerms,
  extractShortSymbolTokens,
  hasSourceOriginIntent,
  isStopwordToken,
  scoreChunkByExactQuerySignals,
  stripRagQueryTemplateNoise,
  tokenizeMixedLanguageText,
};
