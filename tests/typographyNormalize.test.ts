import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
