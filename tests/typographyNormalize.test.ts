import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { joinPdfTextItems, normalizePdfPageText } from '../src/services/summarySource.ts';
import {
  PAGE_DECORATION_BLOCK_TYPES, isPageDecorationBlockType,
  normalizeDisplayTypography, foldMathAlphanumerics, normalizeTextForSearch,
  isCompoundHyphenPrefix, joinHyphenatedBreak, dehyphenateLineBreaks, sanitizeHeadingTextLite,
  repairClosedLigatureFDrop, tightenInlineCompoundHyphens,
  restoreTruncatedMathAlphanumerics,
} from '../src/shared/typographyNormalize.cjs';
import { stripRagQueryTemplateNoise } from '../src/shared/ragQueryUtils.cjs';
import { transformSharedCjsForDev } from '../vite.sharedCjs.ts';

test('display typography expands ligatures and removes format noise while preserving math glyphs and whitespace', () => {
  assert.equal(normalizeDisplayTypography('ﬁ ﬂ ﬀ ﬃ ﬄ ﬅ ﬆ'), 'fi fl ff ffi ffl st st');
  assert.equal(normalizeDisplayTypography('a\u00AD\u200B\u200C\u200D\uFEFF\u2060\x00\x08\x0B\x0C\x0E\x1Fb\t\r\n𝐶𝜌'), 'ab\t\r\n𝐶𝜌');
  assert.equal(normalizeDisplayTypography('https://doi.org/10.1/a\u200Bb'), 'https://doi.org/10.1/ab');
});

test('Symbol and Wingdings PUA characters are mapped with line and flow context', () => {
  assert.equal(normalizeDisplayTypography(' 起飞重量\n item'), '• 起飞重量\n• item');
  assert.equal(normalizeDisplayTypography('K- SST'), 'K-ω SST');
  assert.equal(normalizeDisplayTypography('shaft  thrust'), 'shaft → thrust');
  assert.equal(normalizeDisplayTypography('shaft <sup></sup> thrust'), 'shaft <sup>→</sup> thrust');
  assert.equal(normalizeDisplayTypography('\uF0D8'), '¬');
  assert.equal(normalizeDisplayTypography('\uF0D8 \uF0D9 \uF0DA \uF0DB'), '• ∧ ∨ ⇔');
  assert.equal(normalizeDisplayTypography('\uF0E0'), '◊');
  assert.equal(normalizeDisplayTypography('word \uF0E0 word'), 'word → word');
  assert.equal(normalizeDisplayTypography('\uF0BE'), '⎯');
  assert.equal(normalizeDisplayTypography('\uF0BF'), '↵');
  assert.equal(normalizeDisplayTypography('\uF0F0').includes('\uF8FF'), false);
  assert.equal(normalizeDisplayTypography('\uF0B1 \uF0A3 \uF0B3 \uF0B4 \uF0BB \uF0B6 \uF0D1 \uF0A5 \uF0E5 \uF0F2'), '± ≤ ≥ × ≈ ∂ ∇ ∞ ∑ ∫');
  assert.equal(normalizeDisplayTypography('\uF8EB\uF8FE'), '\u239B\u23AD');
  for (const [source, expected] of [['\uF8EE', '\u23A1'], ['\uF8F1', '\u23A7'], ['\uF8F6', '\u239E'], ['\uF8FE', '\u23AD']]) {
    assert.equal(normalizeDisplayTypography(source), expected);
  }
  const privatePlaceholder = '\uE000\uE102\uE103\uEFFF';
  assert.equal(normalizeDisplayTypography(privatePlaceholder), privatePlaceholder);
});

test('truncated math, unusual spacing, noncharacters and detached accents normalize idempotently', () => {
  assert.equal(normalizeDisplayTypography('휂 휎 휏 휙'), '𝜂 𝜎 𝜏 𝜙');
  assert.equal(normalizeTextForSearch('휂'), 'η');
  assert.equal(restoreTruncatedMathAlphanumerics('이융교 휂'), '이융교 휂');
  assert.equal(restoreTruncatedMathAlphanumerics('이\n휂융교'), '이\n휂융교');
  assert.equal(normalizeDisplayTypography('A\u00A0B\u2002C\u2009D\u202FE\u205FF\u3000G'), 'A B C D E F\u3000G');
  assert.equal(normalizeDisplayTypography('x\uFDD0y\uFFFEz\uFFFF'), 'xyz');
  assert.equal(normalizeDisplayTypography('x\uFE00 ❤️'), 'x ❤️');
  assert.equal(normalizeDisplayTypography(' ̃f ̂𝒓'), ' f̃ 𝒓̂');
  for (const input of ['plain\u00A0text', '$\u00A0$', '`\uFE00`', '```\uF0B7```']) {
    const once = normalizeDisplayTypography(input);
    assert.equal(normalizeDisplayTypography(once), once);
  }
  assert.equal(normalizeDisplayTypography('$\u00A0$'), '$\u00A0$');
});

test('code and math spans retain their typography including escaped dollar parity and long fences', () => {
  for (const span of ['`ﬁ\u200B`', '``ﬁ`x``', '```\nﬁ\u00AD\n```', '````\n```\nﬁ\n````', '$ﬁ\u200B$', '$$ﬁ\u00AD$$', String.raw`\(ﬁ\)`, String.raw`\[ﬁ\]`]) {
    assert.equal(normalizeDisplayTypography(`ﬁ ${span} ﬂ`), `fi ${span} fl`);
  }
  assert.equal(normalizeDisplayTypography(String.raw`\$ﬁ \$ﬂ`), String.raw`\$fi \$fl`);
  assert.equal(normalizeDisplayTypography(String.raw`\\$ﬁ$ ﬂ`), String.raw`\\$ﬁ$ fl`);
});

test('search folding is restricted to mathematical alphanumerics and cleans noise throughout', () => {
  assert.equal(foldMathAlphanumerics('𝐶𝐿 𝑅𝑒𝑐 𝜌𝛼 ℎℝℕℤℂℚℙℓℏ ²³½™'), 'CL Rec ρα hRNZCQPlħ ²³½™');
  assert.equal(normalizeTextForSearch('$𝐶ﬁ\u200B\u00AD\x01$ `ﬂ` ²½™'), '$Cfi$ `fl` ²½™');
  assert.equal(normalizeDisplayTypography('𝐶𝐿 𝜌'), '𝐶𝐿 𝜌');
});

test('closed ff-drop repairs preserve case and protect short words, links, code, and math', () => {
  for (const [input, expected] of [
    ['coeficient', 'coefficient'],
    ['Diferent', 'Different'],
    ['DIFERENT', 'DIFFERENT'],
    ['eficiency', 'efficiency'],
    ['takeof', 'takeoff'],
    ['of-design', 'off-design'],
    ['stifness', 'stiffness'],
    ['difusion', 'diffusion'],
  ]) {
    assert.equal(repairClosedLigatureFDrop(input), expected);
    assert.equal(normalizeDisplayTypography(input), expected);
  }

  const protectedText = [
    'of', 'if', 'def', 'ref', 'aerofoil', 'profit', 'fight', 'inflight', 'aforementioned',
    'afixed set', 'Oficial Website', 'Global Trafic Scorecard', 'Bufet-Onset analysis',
    '```text\ncoeficient\n```', '`coeficient`', '$coeficient$',
    'https://example.com/coeficient', '10.1016/coeficient', 'user@eficiency.org',
  ].join(' | ');
  assert.equal(repairClosedLigatureFDrop(protectedText), protectedText);
  assert.equal(normalizeDisplayTypography(protectedText), protectedText);
  for (const input of ['coeficient', 'Diferent', 'DIFERENT', 'eficiency', 'takeof', 'of-design']) {
    const once = normalizeDisplayTypography(input);
    assert.equal(normalizeDisplayTypography(once), once);
  }

  const query = 'DIFERENT efficiency and coeficient';
  assert.equal(
    stripRagQueryTemplateNoise(query).question,
    normalizeTextForSearch(query),
    'RAG query cleaning should mirror display/search ff-drop spelling repairs',
  );
});

test('inline compound spacing tightens only known compounds and preserves suspended compounds', () => {
  for (const [input, expected] of [
    ['non- dimensionalization', 'non-dimensionalization'],
    ['time- history', 'time-history'],
    ['all- electric', 'all-electric'],
    ['Space- time', 'Space-time'],
  ]) {
    assert.equal(tightenInlineCompoundHyphens(input), expected);
    assert.equal(normalizeDisplayTypography(input), expected);
  }
  for (const input of [
    'Luft- und', 'X- and Y-', 'optimiza- cited', 'example- battery',
    'aircraft- battery', 'note- that', 'part- model', 'space- field',
    'low- versus high-fidelity', 'word — non- dimensionalization',
  ]) {
    assert.equal(tightenInlineCompoundHyphens(input), input);
    assert.equal(normalizeDisplayTypography(input), input);
  }
  for (const input of ['non- dimensionalization', 'time- history', 'all- electric', 'Space- time']) {
    const once = normalizeDisplayTypography(input);
    assert.equal(normalizeDisplayTypography(once), once);
  }
});

test('LaTeX environments protect nested content and require matching environment names', () => {
  const spans = [
    String.raw`\begin{equation}ﬁ\u00AD \begin{aligned}aero-
dynamics & ﬂ\end{aligned}\end{equation}`,
    String.raw`\begin{aligned}ﬁ\begin{aligned}ﬂ\end{aligned}ﬀ\end{aligned}`,
    String.raw`\begin{equation}ﬁ\end{aligned}ﬂ\end{equation}`,
    '$a - b$', String.raw`$$\text{eff}$$`,
    '`ﬁ aero-\ndynamics`', '```latex\nﬂ eV-\nTOL\n```',
  ];
  for (const span of spans) {
    const input = `ﬁ ${span} aero-\ndynamics`;
    assert.equal(normalizeDisplayTypography(input), `fi ${span} aero-\ndynamics`);
    assert.equal(dehyphenateLineBreaks(input), `fi ${span} aerodynamics`);
  }
  assert.equal(normalizeDisplayTypography(String.raw`\begin{equation}ﬁ\end{aligned}`),
    String.raw`\begin{equation}fi\end{aligned}`);
  assert.equal(normalizeDisplayTypography(String.raw`\\begin{equation}ﬁ\end{equation}`),
    String.raw`\\begin{equation}fi\end{equation}`);
});

test('line-break normalization joins controlled acronyms and preserves compound hyphens', () => {
  for (const [input, expected] of [
    ['eV-\nTOL', 'eVTOL'], ['iP-\r\n  ADS', 'iPADS'], ['uA-\nV', 'uA-\nV'],
    ['multi-\nGPU', 'multi-GPU'], ['non-\nASCII', 'non-ASCII'],
    ['non-\nUTF', 'non-UTF'], ['sub-\nGHz', 'sub-GHz'], ['high-\nSNR', 'high-SNR'],
    ['well-\nknown', 'well-known'], ['tilt-\nrotor', 'tilt-rotor'], ['re-\nentry', 're-entry'],
    ['aero-\nstructural', 'aero-structural'], ['medium-\nsize', 'medium-size'],
    ['Multi-\nfidelity', 'Multi-fidelity'], ['aero-\ndynamics', 'aerodynamics'],
    ['slip-\nstream', 'slipstream'], ['approxi-\nmation', 'approximation'],
    ['tilt-rotor well-known eV-scale multi-GPU', 'tilt-rotor well-known eV-scale multi-GPU'],
    ['ﬁ ﬂ ﬀ ﬃ ﬄ ﬅ ﬆ a\u00AD\u200B\u200C\u200D\uFEFF\u2060\x01b', 'fi fl ff ffi ffl st st ab'],
  ]) assert.equal(dehyphenateLineBreaks(input), expected);
});

test('PDF text-item EOL boundaries survive joining until dehyphenation', () => {
  const joined = joinPdfTextItems([
    { str: 'eV-', hasEOL: true }, { str: 'TOL aero-', hasEOL: true },
    { str: 'dynamics multi-' }, { str: '', hasEOL: true },
    { type: 'beginMarkedContent' }, { str: 'GPU ﬁ\u00AD\u200B\x01' },
  ]);
  assert.equal(joined, 'eV-\nTOL aero-\ndynamics multi-\nGPU ﬁ\u00AD\u200B\x01');
  assert.equal(normalizePdfPageText(joined), 'eVTOL aerodynamics multi-GPU fi');
});

test('conservative joins preserve compound prefixes and join ordinary and soft hyphen breaks', () => {
  for (const [left, right, expected] of [
    ['Multi-', 'fidelity', 'Multi-fidelity'], ['aero-', 'structural', 'aero-structural'],
    ['medium-', 'size', 'medium-size'], ['a-', 'axis', 'a-axis'],
    ['approxi-', 'mation', 'approximation'], ['en-', 'velope', 'envelope'],
    ['multi\u00AD', 'fidelity', 'multifidelity'], ['中，', '文', '中，文'],
    ['text', 'next', 'text next'], ['word-', 'Upper', 'word- Upper'],
  ]) assert.equal(joinHyphenatedBreak(left, right), expected);
  assert.equal(isCompoundHyphenPrefix('PROPELLER'), true);
  assert.equal(isCompoundHyphenPrefix('approxi'), false);
  assert.equal(dehyphenateLineBreaks('pro-\nliﬁc propeller-\r\n  mounted en\u00AD\nvelope'), 'prolific propeller-mounted envelope');
  assert.equal(dehyphenateLineBreaks('`approxi-\nmation` $approxi-\nmation$'), '`approxi-\nmation` $approxi-\nmation$');
});

test('heading sanitizer repairs fake scripts while retaining scientific subscripts and superscripts', () => {
  for (const [input, expected] of [
    ['INTRODUCTION<sup>.</sup>', 'INTRODUCTION.'], ['1<sub>.</sub>1', '1.1'],
    ['<sub>p</sub>hase–shiftin<sub>g</sub>', 'phase–shifting'],
    ['usin<sub>g</sub> s<sub>y</sub>nchro<sub>p</sub>hasin<sub>g</sub>', 'using synchrophasing'],
    ['Fig. 2<sub>a,</sub> Overview', 'Fig. 2a, Overview'],
    ['Test <sub>short phrase</sub> here', 'Test short phrase here'],
    ['<sup>Overview</sup> <sup>Methods</sup>', 'Overview Methods'],
    ['Figure 2<sup>a</sup> and Table 3<sub>B</sub>', 'Figure 2a and Table 3B'],
    ['X<sub>a\x01b</sub>', 'Xab'],
    ['ﬁne\u200B  \n text', 'fine text'], ['X<sub>\x01</sub>', 'X'],
  ]) assert.equal(sanitizeHeadingTextLite(input), expected);
  for (const text of ['H<sub>2</sub>O', 'C<sub>L</sub>', 'CO<sub>2</sub>', '10<sup>-3</sup>', 'MATLAB<sup>®</sup>', '$x<sub>y</sub>$']) {
    assert.equal(sanitizeHeadingTextLite(text), text);
  }
});

test('page decorations and browser dev export transformation share exact public helpers', () => {
  assert.equal(Object.isFrozen(PAGE_DECORATION_BLOCK_TYPES), true);
  assert.deepEqual(PAGE_DECORATION_BLOCK_TYPES, ['page_header', 'page_footer', 'page_number', 'page_footnote', 'page_aside_text']);
  assert.equal(isPageDecorationBlockType('page_aside_text'), true);
  assert.equal(isPageDecorationBlockType(null), false);
  assert.equal(isPageDecorationBlockType('paragraph'), false);
  const code = readFileSync(new URL('../src/shared/typographyNormalize.cjs', import.meta.url), 'utf8');
  assert.doesNotMatch(code, /\brequire\s*\(/);
  const transformed = transformSharedCjsForDev(code, '/src/shared/typographyNormalize.cjs');
  assert.ok(transformed?.includes('export {'));
  assert.ok(!transformed?.includes('module.exports'));
});
