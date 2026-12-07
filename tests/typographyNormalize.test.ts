import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { joinPdfTextItems, normalizePdfPageText } from '../src/services/summarySource.ts';
import {
  PAGE_DECORATION_BLOCK_TYPES, isPageDecorationBlockType,
  normalizeDisplayTypography, foldMathAlphanumerics, normalizeTextForSearch,
  isCompoundHyphenPrefix, joinHyphenatedBreak, dehyphenateLineBreaks, sanitizeHeadingTextLite,
} from '../src/shared/typographyNormalize.cjs';
import { transformSharedCjsForDev } from '../vite.sharedCjs.ts';

test('display typography expands ligatures and removes format noise while preserving math glyphs and whitespace', () => {
  assert.equal(normalizeDisplayTypography('ﬁ ﬂ ﬀ ﬃ ﬄ ﬅ ﬆ'), 'fi fl ff ffi ffl st st');
  assert.equal(normalizeDisplayTypography('a\u00AD\u200B\u200C\u200D\uFEFF\u2060\x00\x08\x0B\x0C\x0E\x1Fb\t\r\n𝐶𝜌'), 'ab\t\r\n𝐶𝜌');
  assert.equal(normalizeDisplayTypography('https://doi.org/10.1/a\u200Bb'), 'https://doi.org/10.1/ab');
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
