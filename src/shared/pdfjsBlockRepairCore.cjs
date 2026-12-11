'use strict';

const PDFJS_REPAIR_PATCH_FILENAME = 'pdfjs_repair_patch.json';
const PDFJS_REPAIR_PATCH_SCHEMA_VERSION = 1;
const rawContentByPatchedContent = new WeakMap();

function getUnpatchedMineruBlockContent(content) {
  return content && typeof content === 'object' ? rawContentByPatchedContent.get(content) ?? content : content;
}

function computeRepairBlockOrigHash(block) {
  const source = JSON.stringify(block?.content ?? null);
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let index = 0; index < source.length; index += 1) {
    const code = source.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193);
    second = Math.imul(second ^ (code + index), 0x85ebca6b);
  }
  return `${(first >>> 0).toString(16).padStart(8, '0')}${(second >>> 0).toString(16).padStart(8, '0')}`;
}

const GREEK = Object.freeze({ 'Α':'Alpha','Β':'Beta','Γ':'Gamma','Δ':'Delta','Ε':'Epsilon','Ζ':'Zeta','Η':'Eta','Θ':'Theta','Ι':'Iota','Κ':'Kappa','Λ':'Lambda','Μ':'Mu','Ν':'Nu','Ξ':'Xi','Ο':'Omicron','Π':'Pi','Ρ':'Rho','Σ':'Sigma','Τ':'Tau','Υ':'Upsilon','Φ':'Phi','Χ':'Chi','Ψ':'Psi','Ω':'Omega', 'α':'alpha','β':'beta','γ':'gamma','δ':'delta','ε':'epsilon','ζ':'zeta','η':'eta','θ':'theta','ι':'iota','κ':'kappa','λ':'lambda','μ':'mu','ν':'nu','ξ':'xi','ο':'omicron','π':'pi','ρ':'rho','ς':'varsigma','σ':'sigma','τ':'tau','υ':'upsilon','φ':'phi','χ':'chi','ψ':'psi','ω':'omega' });

const ACCENT_COMMANDS = Object.freeze({ '\u0304':'bar','\u0303':'tilde','\u0307':'dot','\u0308':'ddot','\u0302':'hat','\u0301':'acute','\u0300':'grave','\u030C':'check','\u20D7':'vec' });
const GREEK_VARIANTS = Object.freeze({ '∂':'partial','ϵ':'varepsilon','ϑ':'vartheta','ϰ':'varkappa','φ':'phi','ϕ':'varphi','ϱ':'varrho','ϖ':'varpi','ϝ':'digamma','∇':'nabla' });

function mathStyleForPoint(point) {
  const ranges = [
    [0x1d400,0x1d433,'bold'],[0x1d434,0x1d467,'italic'],[0x1d468,0x1d49b,'boldItalic'],
    [0x1d49c,0x1d4cf,'script'],[0x1d4d0,0x1d503,'boldScript'],[0x1d504,0x1d537,'fraktur'],
    [0x1d538,0x1d56b,'doubleStruck'],[0x1d56c,0x1d59f,'boldFraktur'],[0x1d5a0,0x1d5d3,'sans'],
    [0x1d5d4,0x1d607,'sansBold'],[0x1d608,0x1d63b,'sansItalic'],[0x1d63c,0x1d66f,'sansBoldItalic'],
    [0x1d670,0x1d6a3,'monospace'],[0x1d6a8,0x1d6e1,'bold'],[0x1d6e2,0x1d71b,'italic'],
    [0x1d71c,0x1d755,'boldItalic'],[0x1d756,0x1d78f,'sansBold'],[0x1d790,0x1d7c9,'sansBoldItalic'],
    [0x1d7ce,0x1d7d7,'bold'],[0x1d7d8,0x1d7e1,'doubleStruck'],[0x1d7e2,0x1d7eb,'sans'],
    [0x1d7ec,0x1d7f5,'sansBold'],[0x1d7f6,0x1d7ff,'monospace'],
  ];
  return ranges.find(([first, last]) => point >= first && point <= last)?.[2] || 'italic';
}

function latexForMathChar(char) {
  const point = char.codePointAt(0);
  if (/\p{Cn}/u.test(char)) return { value: char, style: 'unknown', greek: false };
  if (point === 0x1d7ca) return { value: '\\boldsymbol{\\digamma}', style: 'bold', greek: true };
  if (point === 0x210e) return { value: 'h', style: 'italic', greek: false };
  const style = point >= 0x1d400 && point <= 0x1d7ff ? mathStyleForPoint(point) : 'italic';
  const normalized = point >= 0x1d400 && point <= 0x1d7ff ? char.normalize('NFKC') : char;
  let value = '';
  for (const base of normalized) value += GREEK_VARIANTS[base] ? `\\${GREEK_VARIANTS[base]}` : GREEK[base] ? `\\${GREEK[base]}` : base;
  const greek = /\\(?:Alpha|Beta|Gamma|Delta|Epsilon|Zeta|Eta|Theta|Iota|Kappa|Lambda|Mu|Nu|Xi|Omicron|Pi|Rho|Sigma|Tau|Upsilon|Phi|Chi|Psi|Omega|alpha|beta|gamma|delta|epsilon|zeta|eta|theta|iota|kappa|lambda|mu|nu|xi|omicron|pi|rho|varsigma|sigma|tau|upsilon|phi|chi|psi|omega|partial|nabla|varepsilon|vartheta|varkappa|varphi|varrho|varpi|digamma)/.test(value);
  if (greek && (style === 'bold' || style === 'sansBold')) value = `\\boldsymbol{${value}}`;
  else if (greek && style === 'boldItalic') value = `\\boldsymbol{${value}}`;
  else if (style === 'bold') value = `\\mathbf{${value}}`;
  else if (style === 'boldItalic' || style === 'sansBoldItalic') value = `\\boldsymbol{${value}}`;
  else if (style === 'script') value = `\\mathcal{${value}}`;
  else if (style === 'boldScript') value = `\\boldsymbol{\\mathcal{${value}}}`;
  else if (style === 'fraktur') value = `\\mathfrak{${value}}`;
  else if (style === 'boldFraktur') value = `\\boldsymbol{\\mathfrak{${value}}}`;
  else if (style === 'doubleStruck') value = `\\mathbb{${value}}`;
  else if (style === 'sans') value = `\\mathsf{${value}}`;
  else if (style === 'sansBold') value = `\\boldsymbol{\\mathsf{${value}}}`;
  else if (style === 'sansItalic') value = `\\mathsf{${value}}`;
  else if (style === 'monospace') value = `\\mathtt{${value}}`;
  return { value, style, greek };
}

function mathAlphanumericToLatex(cluster, options = {}) {
  const chars = Array.from(cluster);
  const tokens = [];
  let leadingAccent = '';
  for (const char of chars) {
    const accent = ACCENT_COMMANDS[char];
    if (accent && tokens.length) tokens[tokens.length - 1] = `\\${accent}{${tokens.at(-1)}}`;
    else if (accent) leadingAccent = accent;
    else {
      const value = latexForMathChar(char).value;
      tokens.push(leadingAccent ? `\\${leadingAccent}{${value}}` : value);
      leadingAccent = '';
    }
  }
  let body = '';
  tokens.forEach((token, index) => {
    const previous = tokens[index - 1] || '';
    if (/\\[A-Za-z]+$/.test(previous) && /^[A-Za-z]/.test(token)) body += ' ';
    body += token;
  });
  return options.inlineWrap === false || !body ? body : `$${body}$`;
}

function normalizeWithRawRanges(value) {
  let text = '';
  const ranges = [];
  let rawIndex = 0;
  const ligatures = { 'ﬁ': 'fi', 'ﬂ': 'fl', 'ﬀ': 'ff', 'ﬃ': 'ffi', 'ﬄ': 'ffl', 'ﬅ': 'st', 'ﬆ': 'st' };
  while (rawIndex < value.length) {
    const tag = value.slice(rawIndex).match(/^<\/?(?:sub|sup)\b[^>]*>/i);
    if (tag) { rawIndex += tag[0].length; continue; }
    const start = rawIndex;
    const sourceChar = String.fromCodePoint(value.codePointAt(rawIndex));
    rawIndex += sourceChar.length;
    // eslint-disable-next-line no-misleading-character-class -- combining marks are discarded for anchor matching
    if (/[\u00AD\u200B-\u200D\uFEFF\u2060\u0300-\u036F]/u.test(sourceChar)) continue;
    const normalized = (ligatures[sourceChar] || sourceChar.normalize('NFKC')).toLowerCase().replace(/[-–—]/g, ' ');
    for (const char of normalized) {
      if (char === 'f' && text.endsWith('f')) {
        ranges[ranges.length - 1][1] = rawIndex;
        continue;
      }
      if (/\s/u.test(char)) {
        if (text.endsWith(' ')) { ranges[ranges.length - 1][1] = rawIndex; continue; }
        text += ' ';
      } else {
        text += char;
      }
      for (let unit = 0; unit < char.length; unit += 1) ranges.push([start, rawIndex]);
    }
  }
  return { text, ranges };
}

function takeFirstCodePoints(value, count) { return Array.from(value).slice(0, count).join(''); }
function takeLastCodePoints(value, count) { return Array.from(value).slice(-count).join(''); }

function hasOnlyMathCodepoints(value) {
  const bases = [...value].filter((char) => !ACCENT_COMMANDS[char]);
  return bases.length > 0 && bases.every((char) => {
    const point = char.codePointAt(0);
    return (point >= 0x1d400 && point <= 0x1d7ff) || point === 0x210e ||
      (point >= 0x0370 && point <= 0x03ff) || (point >= 0x2100 && point <= 0x22ff);
  });
}

function adjacentMathCandidate(box, anchorPosition, side, slotLength, pdfText) {
  const selected = [];
  let position = side === 'left' ? anchorPosition : anchorPosition - 1;
  let passedFormatting = false;
  while (position >= 0 && position < box.text.length && selected.length < slotLength) {
    const char = String.fromCodePoint(box.text.codePointAt(position));
    const range = box.ranges[position];
    const raw = range ? pdfText.slice(range[0], range[1]) : '';
    if (hasOnlyMathCodepoints(raw)) {
      selected.push({ range });
      passedFormatting = true;
    } else if (/^[\s()[\],.;:=]$/u.test(char) && !passedFormatting) {
      // PDF.js often emits a small gap around a missing math token.
    } else {
      break;
    }
    position += side === 'left' ? char.length : -char.length;
  }
  if (selected.length !== slotLength) return '';
  if (side === 'right') selected.reverse();
  const candidate = pdfText.slice(selected[0].range[0], selected[selected.length - 1].range[1]).replace(/\s+/g, '');
  return hasOnlyMathCodepoints(candidate) ? candidate : '';
}

function recoverSingleSideAnchor(original, start, end, slotLength, pdfText, box, compactBox) {
  const prefix = original.slice(0, start);
  const suffix = original.slice(end);
  const nearOtherReplacement = prefix.slice(-8).includes('�') || suffix.slice(0, 8).includes('�');
  const atStart = !prefix.trim() || /<\/?(?:sub|sup)\b[^>]*>$/.test(prefix);
  const atEnd = !suffix.trim() || /^<\/?(?:sub|sup)\b/.test(suffix);
  if (!atStart && !atEnd && !nearOtherReplacement) return '';
  const lengths = [10, 8, 6, 5];
  for (const side of ['left', 'right']) {
    if ((side === 'left' && !prefix.trim() && !nearOtherReplacement) || (side === 'right' && !suffix.trim() && !nearOtherReplacement)) continue;
    for (const length of lengths) {
      const rawAnchor = side === 'left'
        ? takeLastCodePoints(normalizeWithRawRanges(prefix.slice(-length * 4)).text, length)
        : takeFirstCodePoints(normalizeWithRawRanges(suffix.slice(0, length * 4)).text, length);
      if (Array.from(rawAnchor).length < 5 || rawAnchor.includes('�')) continue;
      const activeBox = compactBox;
      const anchor = rawAnchor.replace(/\s/g, '');
      const hits = [];
      let position = activeBox.text.indexOf(anchor);
      while (position >= 0) { hits.push(position); position = activeBox.text.indexOf(anchor, position + 1); }
      if (hits.length !== 1) continue;
      let candidate = adjacentMathCandidate(activeBox, side === 'left' ? hits[0] + anchor.length : hits[0], side, slotLength, pdfText);
      if (!candidate || /[\uE000-\uF8FF�<>]/.test(candidate)) continue;
      return candidate;
    }
  }
  return '';
}

function normalizePdfJsTextItems(items, viewportTransform, pageWidth, pageHeight) {
  if (!Number.isFinite(pageWidth) || !Number.isFinite(pageHeight) || pageWidth <= 0 || pageHeight <= 0) {
    return [];
  }
  const [a, b, c, d, e, f] = Array.isArray(viewportTransform) && viewportTransform.length >= 6
    ? viewportTransform
    : [1, 0, 0, 1, 0, 0];
  const viewportScale = Math.hypot(a, b) || Math.hypot(c, d) || 1;
  return (Array.isArray(items) ? items : []).flatMap((item) => {
    if (!item || typeof item.str !== 'string' || !item.str) return [];
    const transform = Array.isArray(item.transform) && item.transform.length >= 6
      ? item.transform
      : [1, 0, 0, 1, 0, 0];
    // Compose viewportTransform * item.transform (PDF.js Util.transform):
    // (tx0, tx1) is the text advance vector; (tx2, tx3) is the baseline-to-ascent vector.
    const tx0 = a * transform[0] + c * transform[1];
    const tx1 = b * transform[0] + d * transform[1];
    const tx2 = a * transform[2] + c * transform[3];
    const tx3 = b * transform[2] + d * transform[3];
    const px = a * transform[4] + c * transform[5] + e;
    const py = b * transform[4] + d * transform[5] + f;
    const advanceScale = Math.hypot(tx0, tx1);
    const ascentScale = Math.hypot(tx2, tx3);
    const fontHeight = ascentScale || advanceScale || Math.abs(Number(item.height) || 0) || 1;
    const rawWidth = typeof item.width === 'number' && Number.isFinite(item.width) && item.width !== 0
      ? Math.abs(item.width) * viewportScale
      : fontHeight * item.str.length;
    const advanceLength = Math.max(fontHeight * 0.25, rawWidth);
    const ux = advanceScale > 0 ? tx0 / advanceScale : 1;
    const uy = advanceScale > 0 ? tx1 / advanceScale : 0;
    const wx = ux * advanceLength;
    const wy = uy * advanceLength;
    const ax = ascentScale > 0 ? tx2 : 0;
    const ay = ascentScale > 0 ? tx3 : -fontHeight;
    const minX = Math.min(px, px + wx, px + ax, px + wx + ax);
    const maxX = Math.max(px, px + wx, px + ax, px + wx + ax);
    const minY = Math.min(py, py + wy, py + ay, py + wy + ay);
    const maxY = Math.max(py, py + wy, py + ay, py + wy + ay);
    return [{
      str: item.str,
      x0: Math.max(0, Math.min(1000, (minX / pageWidth) * 1000)),
      y0: Math.max(0, Math.min(1000, (minY / pageHeight) * 1000)),
      x1: Math.max(0, Math.min(1000, (maxX / pageWidth) * 1000)),
      y1: Math.max(0, Math.min(1000, (maxY / pageHeight) * 1000)),
      hasEOL: Boolean(item.hasEOL),
    }];
  });
}

function pdfTextForBlock(block, items, expansion, pageSize) {
  const bbox = block?.bbox;
  if (!Array.isArray(bbox) || bbox.length !== 4) return '';
  let [x0, y0, x1, y1] = bbox;
  const bboxSize = block.bboxPageSize || pageSize;
  if (block.bboxCoordinateSystem === 'pdf' && bboxSize?.[0] > 0 && bboxSize?.[1] > 0) {
    const pdfTop = (y0 / bboxSize[1]) * 1000;
    const pdfBottom = (y1 / bboxSize[1]) * 1000;
    x0 = (x0 / bboxSize[0]) * 1000;
    x1 = (x1 / bboxSize[0]) * 1000;
    y0 = 1000 - pdfBottom;
    y1 = 1000 - pdfTop;
  }
  const selected = items.filter((item) => item.x1 >= x0 - expansion.dx && item.x0 <= x1 + expansion.dx &&
    item.y1 >= y0 - expansion.dy && item.y0 <= y1 + expansion.dy)
    .sort((left, right) => Math.round(left.y0 / 4) - Math.round(right.y0 / 4) || left.x0 - right.x0);
  return selected.map((item) => `${item.str}${item.hasEOL ? '\n' : ' '}`).join('').replace(/\s+/g, ' ').trim();
}

function recoverUniqueAnchors(original, pdfText) {
  const matches = [...original.matchAll(/�+/g)];
  let output = original;
  let recovered = 0;
  const edits = [];
  const box = normalizeWithRawRanges(pdfText);
  const compactBox = { text: '', ranges: [] };
  for (let cursor = 0; cursor < box.text.length;) {
    const char = String.fromCodePoint(box.text.codePointAt(cursor));
    if (!/\s/u.test(char)) {
      compactBox.text += char;
      for (let unit = 0; unit < char.length; unit += 1) compactBox.ranges.push(box.ranges[cursor + unit]);
    }
    cursor += char.length;
  }
  const anchorPairs = [[10,10],[8,8],[6,6],[5,5],[8,3],[3,8],[4,3],[3,4],[3,2],[2,3],[2,2]];
  for (let slot = matches.length - 1; slot >= 0; slot -= 1) {
    const match = matches[slot];
    const slotStart = match.index;
    const slotEnd = slotStart + match[0].length;
    let precedingAccent = '';
    for (let offset = slotStart - 1; offset >= 0;) {
      const mark = String.fromCodePoint(original.codePointAt(offset));
      if (!ACCENT_COMMANDS[mark]) break;
      precedingAccent = mark + precedingAccent;
      offset -= mark.length;
    }
    let followingAccent = '';
    for (let offset = slotEnd; offset < original.length;) {
      const mark = String.fromCodePoint(original.codePointAt(offset));
      if (!ACCENT_COMMANDS[mark]) break;
      followingAccent += mark;
      offset += mark.length;
    }
    const hasLeadingAccent = Boolean(precedingAccent);
    const hasTrailingAccent = Boolean(followingAccent);
    const start = hasLeadingAccent ? slotStart - precedingAccent.length : slotStart;
    const end = hasTrailingAccent ? slotEnd + followingAccent.length : slotEnd;
    let replacement = '';
    for (const [leftLength, rightLength] of anchorPairs) {
      const leftRaw = normalizeWithRawRanges(original.slice(Math.max(0, start - leftLength * 4), start));
      const rightRaw = normalizeWithRawRanges(original.slice(end, end + rightLength * 4));
      const left = takeLastCodePoints(leftRaw.text, leftLength);
      const right = takeFirstCodePoints(rightRaw.text, rightLength);
      if (!left || !right || left.includes('�') || right.includes('�')) continue;
      const matchBoxes = [
        { box, left, right },
        { box: compactBox, left: left.replace(/\s/g, ''), right: right.replace(/\s/g, '') },
      ];
      for (const { box: activeBox, left: activeLeft, right: activeRight } of matchBoxes) {
        if (!activeLeft || !activeRight) continue;
        const hits = [];
        let position = activeBox.text.indexOf(activeLeft);
        while (position >= 0) {
          const candidateStart = position + activeLeft.length;
          let candidateEnd = activeBox.text.indexOf(activeRight, candidateStart);
          while (candidateEnd >= candidateStart && candidateEnd - candidateStart > 32) candidateEnd = activeBox.text.indexOf(activeRight, candidateEnd + 1);
          if (candidateEnd >= candidateStart) hits.push([candidateStart, candidateEnd]);
          position = activeBox.text.indexOf(activeLeft, position + 1);
        }
        if (hits.length !== 1 || hits[0][0] === hits[0][1]) continue;
        const firstRaw = activeBox.ranges[hits[0][0]]?.[0];
        const lastRaw = activeBox.ranges[hits[0][1] - 1]?.[1];
        if (typeof firstRaw !== 'number' || typeof lastRaw !== 'number') continue;
        const candidate = pdfText.slice(firstRaw, lastRaw).trim();
        if (!candidate || candidate.includes('�') || /[\uE000-\uF8FF]/.test(candidate) || /[<>&]/.test(candidate) || Array.from(candidate).length > Math.max(8, match[0].length * 3)) continue;
        replacement = candidate;
        break;
      }
      if (replacement) break;
    }
    if (!replacement) replacement = recoverSingleSideAnchor(original, start, end, Array.from(match[0]).length, pdfText, box, compactBox);
    if (replacement) {
      const formatted = formatRecoveredCandidate(original, start, end, replacement,
        hasLeadingAccent ? precedingAccent : hasTrailingAccent ? followingAccent : '');
      output = `${output.slice(0, start)}${formatted}${output.slice(end)}`;
      recovered += 1;
      edits.push({ start, end, replacement: formatted });
    }
  }
  return { text: output, recovered, edits: edits.reverse() };
}

function isInsideLatexMath(text, offset) {
  let count = 0;
  for (let index = 0; index < offset; index += 1) {
    if (text[index] !== '$') continue;
    let slashes = 0;
    for (let before = index - 1; before >= 0 && text[before] === '\\'; before -= 1) slashes += 1;
    if (slashes % 2 === 0) count += 1;
  }
  return count % 2 === 1;
}

function isInsideHtmlScript(text, offset) {
  const prefix = text.slice(0, offset);
  return ['sub', 'sup'].some((tag) => prefix.toLowerCase().lastIndexOf(`<${tag}`) > prefix.toLowerCase().lastIndexOf(`</${tag}`));
}

function formatRecoveredCandidate(original, start, end, candidate, accent = '') {
  if (accent) candidate = original.startsWith(accent, start) ? `${accent}${candidate}` : `${candidate}${accent}`;
  candidate = candidate.replace(/([A-Za-z\u0370-\u03FF\u{1D400}-\u{1D7FF}\u210E])\s+([\u0300-\u0308\u030A\u030C\u20D7])/gu, '$1$2');
  const mathGlyphPattern = /[\u{1D400}-\u{1D7FF}\u210E\u0370-\u03FF]|[A-Za-z][\u0300-\u0308\u030A\u030C\u20D7]/u;
  if (!mathGlyphPattern.test(candidate) && !accent) return candidate;
  const prefix = original.slice(0, start);
  if (isInsideHtmlScript(original, start)) return candidate.normalize('NFKC');
  const inMath = isInsideLatexMath(original, start);
  const mathPattern = /(?:[\u0300-\u0308\u030A\u030C\u20D7]+)?(?:[\u{1D400}-\u{1D7FF}\u210E\u0370-\u03FF](?:[\u0300-\u0308\u030A\u030C\u20D7])*)+|(?:[A-Za-z][\u0300-\u0308\u030A\u030C\u20D7]+)/gu;
  const converted = candidate.replace(mathPattern, (cluster, offset) => {
    const latex = mathAlphanumericToLatex(cluster, { inlineWrap: false });
    if (inMath) return latex;
    const before = candidate.slice(0, offset).slice(-1);
    const after = candidate.slice(offset + cluster.length, offset + cluster.length + 1);
    const opening = /[A-Za-z0-9]/.test(before) ? ' ' : '';
    const closing = /[A-Za-z0-9]/.test(after) ? ' ' : '';
    return `${opening}$${latex}$${closing}`;
  });
  if (inMath) return converted;
  const before = prefix.slice(-1);
  const after = original.slice(end, end + 1);
  return `${/[A-Za-z0-9]/.test(before) ? ' ' : ''}${converted}${/[A-Za-z0-9]/.test(after) ? ' ' : ''}`;
}

const HYPHENATED_COMPOUNDS = new Set(['non dimensionalization','time history','all electric','high fidelity','multi fidelity','propulsion airframe','space time','well known']);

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

const NON_MERGE_LEFT_WORDS = new Set((
  'real two three four five six seven eight nine ten one zero half full high low mid medium large small fine coarse '
  + 'long short fast slow wide narrow deep shallow hard soft hot cold dry wet open closed free all well best worst '
  + 'top bottom front rear side end first second third fourth single double dual triple steady unsteady static dynamic '
  + 'active passive linear nonlinear local global near far cross self time space state data model physics neural machine '
  + 'wind air ground flight hover cruise forward backward vertical horizontal wing blade rotor tilt prop duct tip root '
  + 'hub span chord body tail flow lift drag noise sound cost mass weight power energy force load stress strain heat '
  + 'grid mesh cell node wall shock vortex boundary stream mach reynolds angle speed rate scale order level phase mode '
  + 'band pass line point field surface volume layer part step axis multi non anti post semi pseudo quasi auto '
  + 'counter contra over under out off up down back on by for of to at as or and not no built fixed rotary fluid '
  + 'propulsion airframe frequency battery hybrid electric fuel pitch roll yaw wake slip cut take trade run pay drop '
  + 'fall set light dark heavy thick thin strong weak clean raw pure true false new old early late next last main core '
  + 'base direct mixed coupled aligned curved flat round sharp smooth rough dense sparse stiff rigid smart safe fault '
  + 'error mean peak left right inner outer upper lower human user ultra meta hyper extra trans bi tri poly few many '
  + 'hand case peer black white carbon acid benefit study box the with from that this into onto than then when where '
  + 'while which their there these those such each every some more most very also only just even both much other '
  + 'another between through during before after above below about against within without'
).split(' '));

const NON_MERGE_RIGHT_WORDS = new Set((
  'time dimensional dimensions dimension resolution scale scaled scaling speed order fidelity frequency level pressure '
  + 'temperature altitude aspect ratio density velocity energy power cost noise drag lift load force stress strain mass '
  + 'weight rate angle range term span chord field stream flow wave state space domain loop form source world model '
  + 'based driven informed guided aided aware free like wise proof safe ready only wide long short high low deep step '
  + 'stage phase mode band pass line point grid mesh cell node wall layer surface volume section plane axis rotor wing '
  + 'blade tip root hub duct prop tunnel effect test flight hover cruise control system method solver scheme filter '
  + 'network design board place situ vivo vitro house core chip bit way side end edge peak mean value error fault known '
  + 'electric linear uniform zero steady static dynamic active passive local global direct coupled averaged accurate '
  + 'marching stepping varying dependent independent invariant sensitive specific oriented centered aligned matched '
  + 'balanced weighted limited bounded constrained optimized assisted enhanced enabled compatible compliant efficient '
  + 'effective intensive critical grade class type style sized shaped bodied walled bladed winged engined powered '
  + 'cooled heated filled coated plated bonded welded printed cast cut off out in up down on over under back history '
  + 'airframe structure objective physics disciplinary processing computing learning training testing tracking sensing '
  + 'imaging mapping planning routing matching fitting tuning sampling filtering coding decoding working making saving '
  + 'sharing loading running acting moving rotating spinning lifting tilting flying hovering cruising reviewed trained '
  + 'tuned validation descent consistent ended defined specified derived resolved computed measured observed predicted '
  + 'estimated simulated evaluated generated extracted detected selected linked paired nested stacked layered graded '
  + 'rated spaced timed phased locked looped fed led fit built made born bred rich poor less full bound ward wards '
  + 'fold study box shot crafted fiber base benefit entry'
).split(' '));

const BOUND_SUFFIX_FRAGMENT = /^(?:i?[sz]ations?|i?[sz]ing|i?[sz]ed|tations?|tational|tions?|sions?|ments?|nesses?|ities|ity|ally|ably|ibly|ative|itive|eous|ious|ances?|ences?|icular|ular|ically|icals?|ing|ed|er|est)$/;

function shouldMergeHyphenSplitPair(left, right) {
  const merged = `${left}${right}`;
  if (CLOSED_COMPOUND_STEM_PATTERNS.some((pattern) => pattern.test(merged))) {
    return true;
  }
  if (NON_MERGE_RIGHT_WORDS.has(right)) {
    return false;
  }
  if (NON_MERGE_LEFT_WORDS.has(left)) {
    return BOUND_SUFFIX_FRAGMENT.test(right);
  }
  return true;
}

function repairCoRepairText(text, pdfText) {
  const edits = [];
  const splitPattern = /(?=\b([a-z]{2,}) ([a-z]{2,})\b)/g;
  for (const match of text.matchAll(splitPattern)) {
    const start = match.index;
    const left = match[1];
    const right = match[2];
    const end = start + left.length + 1 + right.length;
    const pdfMatches = [...pdfText.matchAll(/\b([a-z]{2,})[-\u00AD]\s*([a-z]{2,})\b/gi)]
      .filter((pdfMatch) => pdfMatch[1].toLowerCase() === left && pdfMatch[2].toLowerCase() === right);
    if (pdfMatches.length !== 1) continue;
    const pdfMatch = pdfMatches[0];
    const leftAnchor = normalizeWithRawRanges(text.slice(Math.max(0, start - 8), start)).text.slice(-4);
    const rightAnchor = normalizeWithRawRanges(text.slice(end, end + 8)).text.slice(0, 4);
    const pdfBefore = normalizeWithRawRanges(pdfText.slice(0, pdfMatch.index)).text;
    const pdfAfter = normalizeWithRawRanges(pdfText.slice(pdfMatch.index + pdfMatch[0].length)).text;
    if ((leftAnchor && !pdfBefore.endsWith(leftAnchor)) || (rightAnchor && !pdfAfter.startsWith(rightAnchor))) continue;
    const merged = `${left}${right}`;
    const compoundPair = `${left} ${right}`.toLowerCase();
    if (HYPHENATED_COMPOUNDS.has(compoundPair)) {
      edits.push({ start, end, replacement: `${left}-${right}`, kind: 'split' });
      continue;
    }
    if (!shouldMergeHyphenSplitPair(left, right)) continue;
    edits.push({ start, end, replacement: merged, kind: 'split' });
  }
  const mathRanges = [...text.matchAll(/\$[^$]*\$/g)].map((match) => [match.index, match.index + match[0].length]);
  for (const match of text.matchAll(/\b[A-Za-z]*f[A-Za-z]*\b/g)) {
    const start = match.index;
    const end = start + match[0].length;
    if (mathRanges.some(([from, to]) => start >= from && end <= to) || (match[0].match(/f/gi) || []).length !== 1) continue;
    const alternatives = [];
    for (let index = 0; index < match[0].length; index += 1) {
      if (match[0][index].toLowerCase() === 'f') alternatives.push(`${match[0].slice(0, index)}${match[0][index]}${match[0][index]}${match[0].slice(index + 1)}`);
    }
    const leftAnchor = normalizeWithRawRanges(text.slice(Math.max(0, start - 12), start)).text.slice(-6);
    const rightAnchor = normalizeWithRawRanges(text.slice(end, end + 12)).text.slice(0, 6);
    const found = alternatives.filter((candidate) => {
      const occurrences = [];
      const exactWord = new RegExp(`\\b${candidate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'gi');
      for (const hit of pdfText.matchAll(exactWord)) {
        const before = normalizeWithRawRanges(pdfText.slice(Math.max(0, hit.index - 32), hit.index)).text;
        const after = normalizeWithRawRanges(pdfText.slice(hit.index + hit[0].length, hit.index + hit[0].length + 32)).text;
        if ((!leftAnchor || before.endsWith(leftAnchor)) && (!rightAnchor || after.startsWith(rightAnchor))) occurrences.push(hit[0]);
      }
      return occurrences.length === 1 && occurrences[0].toLowerCase() === candidate.toLowerCase();
    });
    if (found.length !== 1) continue;
    edits.push({ start, end, replacement: found[0], kind: 'fdrop' });
  }
  let output = text;
  let lastStart = Infinity;
  const appliedEdits = [];
  for (const edit of edits.slice().sort((left, right) => right.start - left.start)) {
    if (edit.end > lastStart) continue;
    lastStart = edit.start;
    appliedEdits.push(edit);
    output = `${output.slice(0, edit.start)}${edit.replacement}${output.slice(edit.end)}`;
  }
  return {
    text: output,
    edits: appliedEdits.reverse(),
    splitWordsFixed: appliedEdits.filter((edit) => edit.kind === 'split').length,
    fDropFixed: appliedEdits.filter((edit) => edit.kind === 'fdrop').length,
  };
}

function repairPageBlocksWithPdfItems(blocks, pdfItems, options = {}) {
  const patchBlocks = {};
  let totalSlots = 0;
  let recoveredSlots = 0;
  let splitWordsFixed = 0;
  let fDropFixed = 0;
  const eligible = new Set(['paragraph_content', 'title_content', 'chart_caption', 'chart_footnote', 'image_caption', 'image_footnote', 'table_caption', 'table_footnote', 'item_content', 'text', 'content']);
  const pageIndex = options.pageIndex ?? 0;
  for (const [blockIndex, block] of (Array.isArray(blocks) ? blocks : []).entries()) {
    if (!options.includeDecorations && ['page_header', 'page_footer', 'page_number', 'page_footnote', 'page_aside_text'].includes(block.type)) continue;
    function countTargetSlots(value, path = '') {
      if (value && typeof value === 'object' && !Array.isArray(value) && ['equation_inline', 'equation'].includes(value.type)) return 0;
      if (typeof value === 'string') return eligible.has(path.split('.').at(-1)) ? (value.match(/�+/g) || []).length : 0;
      if (Array.isArray(value)) return value.reduce((sum, nested, index) => sum + countTargetSlots(nested, `${path}.${index}`), 0);
      if (value && typeof value === 'object') return Object.entries(value).reduce((sum, [key, nested]) => sum + countTargetSlots(nested, path ? `${path}.${key}` : key), 0);
      return 0;
    }
    totalSlots += countTargetSlots(block.content);
    if (block.type === 'table' && typeof block.content?.html === 'string') {
      let inScript = false;
      for (const segment of block.content.html.split(/(<[^>]*>)/g)) {
        if (segment.startsWith('<')) {
          if (/^<\s*script\b|^<\s*style\b/i.test(segment)) inScript = true;
          if (/^<\s*\/\s*(?:script|style)\b/i.test(segment)) inScript = false;
        } else if (!inScript) totalSlots += (segment.match(/�+/g) || []).length;
      }
    }
    const pageSize = options.pageSize;
    let tightPdfText = pdfTextForBlock(block, pdfItems || [], { dx: 22, dy: 20 }, pageSize);
    if (!tightPdfText) {
      tightPdfText = pdfTextForBlock(block, pdfItems || [], { dx: 45, dy: 38 }, pageSize);
    }
    if (!tightPdfText) continue;
    const blockId = block.blockId || `page-${pageIndex + 1}-block-${blockIndex + 1}`;
    const spans = {};
    function repairTextSequence(sequence, sequencePath) {
      let index = 0;
      while (index < sequence.length) {
        const isTextEntry = (entry) => typeof entry === 'string' || Boolean(entry && entry.type === 'text' && typeof entry.content === 'string');
        if (!isTextEntry(sequence[index])) { visit(sequence[index], `${sequencePath}.${index}`); index += 1; continue; }
        const first = index;
        while (index < sequence.length && isTextEntry(sequence[index])) index += 1;
        const entries = sequence.slice(first, index);
        const values = entries.map((entry) => typeof entry === 'string' ? entry : entry.content);
        const offsets = [];
        const rebuildOffsets = () => {
          offsets.length = 0;
          let total = 0;
          values.forEach((value) => { offsets.push([total, total + value.length]); total += value.length; });
        };
        rebuildOffsets();
        const originalValues = values.slice();
        let joined = values.join('');
        if (options.coRepair !== false) {
          const coRepair = repairCoRepairText(joined, tightPdfText);
          for (const edit of coRepair.edits.slice().reverse()) {
            const owner = offsets.findIndex(([from, to]) => edit.start >= from && edit.end <= to);
            if (owner < 0) continue;
            const from = offsets[owner][0];
            const localStart = edit.start - from;
            const localEnd = edit.end - from;
            values[owner] = `${values[owner].slice(0, localStart)}${edit.replacement}${values[owner].slice(localEnd)}`;
            if (edit.kind === 'split') splitWordsFixed += 1;
            else if (edit.kind === 'fdrop') fDropFixed += 1;
          }
          rebuildOffsets();
          joined = values.join('');
        }
        const slotCount = (joined.match(/�+/g) || []).length;
        if (slotCount) {
          const firstPass = recoverUniqueAnchors(joined, tightPdfText);
          for (const edit of firstPass.edits.slice().sort((left, right) => right.start - left.start)) {
            const owner = offsets.findIndex(([from, to]) => edit.start >= from && edit.end <= to);
            if (owner < 0) continue;
            const [from] = offsets[owner];
            const localStart = edit.start - from;
            const localEnd = edit.end - from;
            values[owner] = `${values[owner].slice(0, localStart)}${edit.replacement}${values[owner].slice(localEnd)}`;
            recoveredSlots += 1;
          }
          rebuildOffsets();
          joined = values.join('');
          if (joined.includes('�')) {
            const widerText = pdfTextForBlock(block, pdfItems || [], { dx: 45, dy: 38 }, pageSize);
            if (widerText) {
              const secondPass = recoverUniqueAnchors(joined, widerText);
              for (const edit of secondPass.edits.slice().sort((left, right) => right.start - left.start)) {
                const owner = offsets.findIndex(([from, to]) => edit.start >= from && edit.end <= to);
                if (owner < 0) continue;
                const [from] = offsets[owner];
                const localStart = edit.start - from;
                const localEnd = edit.end - from;
                values[owner] = `${values[owner].slice(0, localStart)}${edit.replacement}${values[owner].slice(localEnd)}`;
                recoveredSlots += 1;
              }
            }
          }
        }
        values.forEach((value, offset) => {
          if (value !== originalValues[offset]) {
            spans[typeof entries[offset] === 'string' ? `${sequencePath}.${first + offset}` : `${sequencePath}.${first + offset}.content`] = value;
          }
        });
      }
    }
    function visit(value, path) {
      if (value && typeof value === 'object' && !Array.isArray(value) &&
          ['equation_inline', 'equation'].includes(value.type)) return;
      if (typeof value === 'string' && eligible.has(path.split('.').at(-1)) &&
          (value.includes('�') || options.coRepair !== false)) {
        const coRepair = options.coRepair === false ? { text: value, splitWordsFixed: 0, fDropFixed: 0 } : repairCoRepairText(value, tightPdfText);
        splitWordsFixed += coRepair.splitWordsFixed;
        fDropFixed += coRepair.fDropFixed;
        let repairedText = coRepair.text;
        const slotCount = (repairedText.match(/�+/g) || []).length;
        if (slotCount) {
          const first = recoverUniqueAnchors(repairedText, tightPdfText);
          recoveredSlots += first.recovered;
          repairedText = first.text;
          if (repairedText.includes('�')) {
          const widePdfText = pdfTextForBlock(block, pdfItems || [], { dx: 45, dy: 38 }, pageSize);
            if (widePdfText) {
              const second = recoverUniqueAnchors(repairedText, widePdfText);
              recoveredSlots += second.recovered;
              repairedText = second.text;
            }
          }
        }
        if (repairedText !== value) spans[path] = repairedText;
      } else if (Array.isArray(value) && eligible.has(path.split('.').at(-1))) repairTextSequence(value, path);
      else if (Array.isArray(value)) value.forEach((nested, index) => visit(nested, `${path}.${index}`));
      else if (value && typeof value === 'object') Object.entries(value).forEach(([key, nested]) => visit(nested, path ? `${path}.${key}` : key));
    }
    visit(block.content, '');
    if (block.type === 'table' && typeof block.content?.html === 'string') {
      const html = block.content.html;
      let insideUnsafeElement = false;
      const patchedHtml = html.split(/(<[^>]*>)/g).map((segment) => {
        if (segment.startsWith('<')) {
          if (/^<\s*script\b|^<\s*style\b/i.test(segment)) insideUnsafeElement = true;
          if (/^<\s*\/\s*(?:script|style)\b/i.test(segment)) insideUnsafeElement = false;
          return segment;
        }
        if (insideUnsafeElement || !segment.includes('�')) return segment;
        const first = recoverUniqueAnchors(segment, tightPdfText);
        recoveredSlots += first.recovered;
        let repaired = first.text;
        if (repaired.includes('�')) {
          const wideText = pdfTextForBlock(block, pdfItems || [], { dx: 45, dy: 38 }, pageSize);
          if (wideText) {
            const second = recoverUniqueAnchors(repaired, wideText);
            recoveredSlots += second.recovered;
            repaired = second.text;
          }
        }
        return repaired;
      }).join('');
      if (patchedHtml !== html) spans.html = patchedHtml;
    }
    if (Object.keys(spans).length) patchBlocks[blockId] = { origHash: computeRepairBlockOrigHash(block), spans };
  }
  return {
    blocks: patchBlocks,
    stats: {
      totalSlots,
      recoveredSlots,
      unrecoveredSlots: Math.max(0, totalSlots - recoveredSlots),
      splitWordsFixed,
      fDropFixed,
    },
  };
}

function patchBlock(block, entry) {
  if (!entry || typeof entry !== 'object' || entry.origHash !== computeRepairBlockOrigHash(block) || !entry.spans || typeof entry.spans !== 'object') return block;
  const original = block.content;
  if (!original || typeof original !== 'object') return block;
  let changed = false;
  const content = cloneValue(original);
  for (const [key, value] of Object.entries(entry.spans)) {
    if (typeof value !== 'string') continue;
    const parts = key.replace(/^content\./, '').split('.');
    let parent = content;
    for (const part of parts.slice(0, -1)) {
      if (!parent || typeof parent !== 'object' || !(part in parent)) { parent = null; break; }
      parent = parent[part];
    }
    const finalKey = parts.at(-1);
    if (parent && typeof parent === 'object' && typeof parent[finalKey] === 'string') {
      parent[finalKey] = value;
      changed = true;
    }
  }
  if (!changed) return block;
  rawContentByPatchedContent.set(content, original);
  return { ...block, content };
}

function cloneValue(value) {
  if (Array.isArray(value)) return value.map(cloneValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, nested]) => [key, cloneValue(nested)]));
  }
  return value;
}

function applyPdfjsRepairPatchToBlocks(blocks, patchJson, options = {}) {
  if (!Array.isArray(blocks) || patchJson?.schemaVersion !== PDFJS_REPAIR_PATCH_SCHEMA_VERSION || !patchJson.blocks) return blocks;
  const pageIndex = options.pageIndex ?? 0;
  return blocks.map((block, blockIndex) => {
    const blockId = block.blockId || `page-${pageIndex + 1}-block-${blockIndex + 1}`;
    return patchBlock(block, patchJson.blocks[blockId]);
  });
}

function applyPdfjsRepairPatchToPages(pages, patchJson) {
  if (!Array.isArray(pages) || patchJson?.schemaVersion !== PDFJS_REPAIR_PATCH_SCHEMA_VERSION) return pages;
  return pages.map((blocks, pageIndex) => applyPdfjsRepairPatchToBlocks(blocks, patchJson, { pageIndex }));
}

module.exports = {
  PDFJS_REPAIR_PATCH_FILENAME,
  PDFJS_REPAIR_PATCH_SCHEMA_VERSION,
  mathAlphanumericToLatex,
  normalizePdfJsTextItems,
  repairPageBlocksWithPdfItems,
  computeRepairBlockOrigHash,
  repairCoRepairText,
  applyPdfjsRepairPatchToPages,
  applyPdfjsRepairPatchToBlocks,
  getUnpatchedMineruBlockContent,
};
