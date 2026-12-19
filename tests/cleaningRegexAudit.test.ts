import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { JSDOM } from 'jsdom';

import { enhanceHtmlFragmentForSandbox } from '../src/features/reader/readerQaCitations.ts';
import {
  buildRenderableBlocks,
  extractCaptionFromMineruBlock,
  extractTableFootnoteFromMineruBlock,
  extractTextFromMineruBlock,
  flattenMineruPages,
  parseMineruMarkdownPages,
  parseMineruPages,
  renderListMarkdownContent,
} from '../src/services/mineru.ts';
import { preprocessLatexForKatex, renderAcademicKatex } from '../src/utils/katexConfig.ts';
import {
  normalizeGluedLatex,
  normalizeMarkdownMath,
  normalizeRawLatexExpression,
  remarkSuperscriptPlugin,
  sanitizeDropCapArtifacts,
  sanitizeFakeSuperscripts,
  separateCollidingDollarMath,
} from '../src/utils/markdown.ts';
import { sanitizeAndRenderMineruTableHtml } from '../src/utils/safeHtml.ts';
import { normalizeSelectionText } from '../src/utils/text.ts';

const require = createRequire(import.meta.url);
const { cleanTranslationText } = require('../electron/backend/aiCommands.cjs') as {
  cleanTranslationText: (text: string) => string;
};
const { sanitizeReparsedOutput } = require('../src/shared/blockReparseSanitizer.cjs') as {
  sanitizeReparsedOutput: (text: string) => string;
};

// ---------------------------------------------------------------------------
// 1. Fake <sub> / <sup> sanitization (SUAVE screenshots & real MinerU noise)
// ---------------------------------------------------------------------------

test('sanitizeFakeSuperscripts cleans MinerU fake <sub>/<sup> baseline-jitter noise from SUAVE paragraphs and nomenclature', () => {
  // Screenshot 1: SUAVE P2-5 paragraph
  const suavePara =
    'SUAVE’s initial aerod<sub>y</sub>namics models were built of of a version of Weissin<sub>g</sub>er’s Liftin<sub>g</sub> Line model [4]. ' +
    'Althou<sub>g</sub>h thi<sub>s me</sub>th<sub>o</sub>d i<sub>s very compu</sub>t<sub>a</sub>ti<sub>ona</sub>ll<sub>y e</sub>fi<sub>c</sub>i<sub>en</sub>t<sub>,</sub> ' +
    'it h<sub>a</sub>d <sub>many</sub> d<sub>raw</sub>b<sub>ac</sub>k<sub>s.</sub> ' +
    'Thus, SUAVE’<sub>s</sub> W<sub>e</sub>i<sub>ss</sub>in<sub>ge</sub>r m<sub>o</sub>d<sub>e</sub>l was replaced. ' +
    'W<sub>e</sub> highlight build<sub>-up</sub> drag and twist<sub>s, a</sub>nd Figure 2<sub>a,</sub> shown below.';

  const cleanedPara = sanitizeFakeSuperscripts(suavePara);
  assert.equal(cleanedPara.includes('<sub'), false, `unexpected remaining <sub>: ${cleanedPara}`);
  assert.ok(cleanedPara.includes('aerodynamics'));
  assert.ok(cleanedPara.includes('Weissinger’s Lifting Line model [4].'));
  assert.ok(cleanedPara.includes('Although this method is very computationally eficient, it had many drawbacks.'));
  assert.ok(cleanedPara.includes('Thus, SUAVE’s Weissinger model was replaced.'));
  assert.ok(cleanedPara.includes('We highlight build-up drag and twists, and Figure 2a, shown below.'));

  // Screenshot 2: Authors & Nomenclature
  assert.equal(
    sanitizeFakeSuperscripts('A<sub>a</sub>r<sub>o</sub>n Bl<sub>au</sub>f<sub>o</sub>x<sup>§</sup>'),
    'Aaron Blaufox<sup>§</sup>',
  );
  assert.equal(
    sanitizeFakeSuperscripts(
      '<sub>Emilio Botero</sub>∗<sub>, Matthew Clarke</sub>†<sub>, Racheal Erhard</sub>†',
    ),
    'Emilio Botero∗, Matthew Clarke†, Racheal Erhard†',
  );
  assert.equal(
    sanitizeFakeSuperscripts(
      '𝐴<sub>𝑜</sub>𝐴 <sub>=</sub> <sub>a</sub>i<sub>rcra</sub>ft <sub>ang</sub>l<sub>e</sub> <sub>o</sub>f <sub>a</sub>tt<sub>ac</sub>k $b$ <sup>=</sup> w<sup>in</sup>g spa<sup>n</sup>',
    ),
    '𝐴𝑜𝐴 = aircraft angle of attack $b$ = wing span',
  );
  assert.equal(
    sanitizeFakeSuperscripts('$C_{R}$<sub>= coe</sub>fi<sub>c</sub>i<sub>en</sub>t <sub>o</sub>f <sub>ro</sub>lli<sub>ng momen</sub>t'),
    '$C_{R}$= coeficient of rolling moment',
  );
  assert.equal(
    sanitizeFakeSuperscripts('𝑆 = w<sup>i</sup>n<sub>g</sub> area'),
    '𝑆 = wing area',
  );

  // Overlapping <sup>, word-head <sup>, multi-word runs and control-char tags
  assert.equal(
    sanitizeFakeSuperscripts('as oppose<sup>d t</sup>o sepa<sup>r</sup>a<sup>t</sup>e <sup>B</sup>est ran<sub>g</sub>e'),
    'as opposed to separate Best range',
  );
  assert.equal(
    sanitizeFakeSuperscripts('<sup>Figure</sup> <sup>3.</sup> <sup>The</sup> <sup>E-Hang</sup> <sup>184,</sup>'),
    'Figure 3. The E-Hang 184,',
  );
  assert.equal(
    sanitizeFakeSuperscripts('this class are <sub>already</sub> <sub>in</sub> <sub>the</sub> <sub>certification</sub> <sub>phase:</sub>'),
    'this class are already in the certification phase:',
  );
  assert.equal(
    sanitizeFakeSuperscripts('The <sup>\x01</sup>overall flow is allowed to var<sub>y</sub>.'),
    'The  overall flow is allowed to vary.',
  );
});

test('sanitizeFakeSuperscripts preserves legitimate chemistry, physics, math, unit, citation and author <sub>/<sup> tags', () => {
  const validCases = [
    'Both LH<sub>2</sub> and GH<sub>2</sub> tanks store H<sub>2</sub>O and CO<sub>2</sub>.',
    'The NACA 64<sub>2</sub>𝐴015 airfoil has lift coefficient C<sub>l</sub> and drag C<sub>D</sub>.',
    'Profile power P<sub>0</sub>, gas constant R<sub>v</sub>, and degree of hybridisation H<sub>P,PH</sub>.',
    'Peak SPL<sub>max</sub> with λ<sub>fuselage</sub>, v<sub>x</sub>, T<sup>vtol</sup><sub>II</sub>, and 20,000lb<sub>f</sub>.',
    'Grid height y<sup>+</sup>=1, hydrogen ions (H<sup>+</sup>), and 10<sup>-3</sup> kg/m<sup>2</sup>.',
    'MATLAB<sup>®</sup> and Moore’s law<sup>1</sup> with citation<sup>[1-3]</sup> and 1<sup>st</sup> order.',
    'Francesco Sessini <sup>a</sup>, Aaron Blaufox<sup>§</sup>, Emilio Botero<sup>∗</sup>.',
  ];

  for (const sample of validCases) {
    assert.equal(sanitizeFakeSuperscripts(sample), sample, `legitimate script tag was altered: ${sample}`);
  }
});

test('remarkSuperscriptPlugin handles uppercase/attributed tags and nested tags cleanly', () => {
  const tree = {
    type: 'root',
    children: [
      {
        type: 'paragraph',
        children: [
          { type: 'text', value: 'H<SUB class="chem">2</SUB>O and m<SUP>2</SUP>' },
        ],
      },
    ],
  };

  remarkSuperscriptPlugin()(tree);
  const nodes = (tree.children[0] as { children: Array<{ type: string; children?: Array<{ value: string }> }> }).children;
  assert.equal(nodes.filter((n) => n.type === 'sub').length, 1);
  assert.equal(nodes.filter((n) => n.type === 'sup').length, 1);
});

test('MinerU caption, footnote and RAG text extractors sanitize fake <sub>/<sup> tags', () => {
  const [imgBlock, tblBlock] = flattenMineruPages(
    parseMineruPages([
      [
        {
          type: 'image',
          content: {
            image_source: { path: 'images/fig1.jpg' },
            image_caption: [{ type: 'text', content: 'Fig. 1 Aerod<sub>y</sub>namic liftin<sub>g</sub> line.' }],
          },
        },
        {
          type: 'table',
          content: {
            table_caption: [{ type: 'text', content: 'Table <sup>2</sup>,summary of Wei<sub>ss</sub>inger.' }],
            table_footnote: [{ type: 'text', content: 'Note: H<sub>2</sub>O and d<sub>rag</sub>.' }],
            html: '<table><tr><td>A</td></tr></table>',
          },
        },
      ],
    ]),
  );

  assert.equal(extractCaptionFromMineruBlock(imgBlock), 'Fig. 1 Aerodynamic lifting line.');
  assert.equal(extractTextFromMineruBlock(imgBlock), 'Fig. 1 Aerodynamic lifting line.');
  assert.equal(extractCaptionFromMineruBlock(tblBlock), 'Table 2, summary of Weissinger.');
  assert.equal(extractTableFootnoteFromMineruBlock(tblBlock), 'Note: H<sub>2</sub>O and d<sub>rag</sub>.');
});

// ---------------------------------------------------------------------------
// 2. wrapInlineLatexSegments precision (no URL/prose/punctuation corruption)
// ---------------------------------------------------------------------------

test('normalizeMarkdownMath inline scanner preserves URLs, DOIs, snake_case, prose prefixes and balanced formulas', () => {
  // URLs, DOIs and snake_case identifiers must never be wrapped in $...$
  for (const text of [
    'Available online: https://en.wikipedia.org/wiki/Harrier_Jump_Jet (accessed on 28 January 2019).',
    'See https://doi.org/10.1007/978-3-642-91487-4_3. for details.',
    'Archive: https://ntrs.nasa.gov/search.jsp?R=20160006950.',
    'Funded by CONTRACT_GRANT: 80HQTR17F0127 and max_iter settings.',
    'W = Wingless and σ = Nbc and F = Fl + Fnl',
    'N=0....95',
  ]) {
    assert.equal(normalizeMarkdownMath(text), text, `unexpected inline wrap: ${text}`);
  }

  // Surrounding prose words & sentence punctuation must remain outside $...$
  assert.equal(
    normalizeMarkdownMath('Testing random rotor configurations, d = 2.25. Next sentence.'),
    'Testing random rotor configurations, $d = 2.25$. Next sentence.',
  );
  assert.equal(
    normalizeMarkdownMath('Coordinate is represented by ξ=r/R, and When d>212mm, flow changes.'),
    'Coordinate is represented by $ξ=r/R$, and When $d>212mm$, flow changes.',
  );
  assert.equal(
    normalizeMarkdownMath('Configurations with 8 blades (σ = 0.4), and 10 blades (σ = 0.5) were examined.'),
    'Configurations with 8 blades ($σ = 0.4$), and 10 blades ($σ = 0.5$) were examined.',
  );

  // Misordered parentheses like `ξ) = p1(1` must never be wrapped
  const bezier = 'θ(ξ) = p1(1 −ξ)3 + 3p2ξ(1 −ξ)2';
  assert.equal(normalizeMarkdownMath(bezier).includes('$ξ) = p1(1$'), false);
});

// ---------------------------------------------------------------------------
// 3. sanitizeDropCapArtifacts precision
// ---------------------------------------------------------------------------

test('sanitizeDropCapArtifacts preserves acronyms, all-caps titles, nomenclature, multiline labels and math superscripts', () => {
  const untouched = [
    'A VTOL aircraft with supersonic capabilities is challenging.',
    'A HEPS generally comprises thrusters and motors.',
    'A HEPS-powered VTOL aircraft consists of mechanical powertrains.',
    'A CFD Convergence Characterization 172',
    'A SURVEY OF NONUNIFORM INFLOWMODELS FOR ROTORCRAFT',
    'A DISSERTATION\nSUBMITTED TO THE DEPARTMENT OF AERONAUTICS',
    'W SR = wing loading',
    'D TO\nL TO\nLOF',
    'T\nS\nEMP\nB\nPL',
    'C INPUT DATA SET FOR WOBBLE',
    'U DC：631.3',
    'A<sup>T</sup> is the transpose of A.',
    'R<sup>max</sup> denotes the maximum radius.',
    'X<sup>n</sup> is the n-th power.',
    '```\nU RBAN air mobility\n```',
  ];

  for (const sample of untouched) {
    assert.equal(sanitizeDropCapArtifacts(sample), sample, `false-positive drop cap rewrite: ${sample}`);
  }

  // Genuine drop caps still work cleanly
  assert.equal(sanitizeDropCapArtifacts('U RBAN air mobility is emerging'), 'Urban air mobility is emerging');
  assert.equal(sanitizeDropCapArtifacts('A CCORDING to recent studies'), 'According to recent studies');
  assert.equal(sanitizeDropCapArtifacts('W <sup>ITH</sup> the development of'), 'With the development of');
  assert.equal(sanitizeDropCapArtifacts('D <sup>ISTRIBUTED</sup> electric propulsion'), 'Distributed electric propulsion');
});

// ---------------------------------------------------------------------------
// 4. normalizeGluedLatex precision & KaTeX command preservation
// ---------------------------------------------------------------------------

test('normalizeGluedLatex preserves all valid KaTeX and academic macros without splitting', () => {
  const mustStayIntact = [
    String.raw`\mathbbm{1}_{x>0}`,
    String.raw`\argmax_{x} f(x) + \argmin_{y} g(y)`,
    String.raw`\textcolor{red}{x}`,
    String.raw`\textregistered`,
    String.raw`25\textdegree`,
    String.raw`\textcircled{1}`,
    String.raw`\textmu`,
    String.raw`\mathbfit{i}`,
    String.raw`\mathsfit{\Omega}`,
    String.raw`\overrightharpoon{B}`,
    String.raw`\bigtriangledown`,
    String.raw`\bigcirc`,
    String.raw`a \coloneqq b`,
    String.raw`\llbracket x \rrbracket`,
    String.raw`\newcommand{\foo}{1}`,
    String.raw`\intertext{and}`,
    String.raw`(\cosine)^{-1}`,
  ];

  for (const formula of mustStayIntact) {
    assert.equal(normalizeGluedLatex(formula), formula, `valid LaTeX command was broken: ${formula}`);
  }

  // Real glued commands still split cleanly
  assert.equal(normalizeGluedLatex(String.raw`\DeltaX + \DeltaZ + \nabla\cdotu`), String.raw`\Delta X + \Delta Z + \nabla\cdot u`);
});

// ---------------------------------------------------------------------------
// 5. Raw LaTeX, colliding $$, separated $ $, temperatures, fences & images
// ---------------------------------------------------------------------------

test('normalizeRawLatexExpression preserves spaces in \\text{} and line breaks before r / \\tag / \\end{array}', () => {
  assert.equal(
    normalizeRawLatexExpression(String.raw`b = 319.3 \text{ in} = 26.6 \text{ ft}`),
    String.raw`b = 319.3 \text{ in} = 26.6 \text{ ft}`,
  );
  assert.equal(
    normalizeRawLatexExpression(String.raw`(V, V + v, \text{and } V + 2v \text{ all positive})`),
    String.raw`(V, V + v, \text{and } V + 2v \text{ all positive})`,
  );
  assert.equal(
    normalizeRawLatexExpression(String.raw`a = 1 \\r \leq 5`),
    String.raw`a = 1 \\r \leq 5`,
  );
  assert.equal(
    normalizeRawLatexExpression(String.raw`a & b \\\end{array}`),
    String.raw`a & b \\\end{array}`,
  );
  assert.equal(
    normalizeRawLatexExpression(String.raw`a = 1 \\ \tag{1}`),
    String.raw`a = 1 \\ \tag{1}`,
  );
});

test('separateCollidingDollarMath and normalizeMarkdownMath preserve inline display math, code fences, temperatures and images', () => {
  // Inline display math surrounded by CJK/text must NOT be torn into `$ $`
  assert.equal(separateCollidingDollarMath('根据$$E=mc^2$$可知'), '根据$$E=mc^2$$可知');
  assert.equal(separateCollidingDollarMath('如下：$$a+b=c$$。'), '如下：$$a+b=c$$。');
  assert.equal(separateCollidingDollarMath('`echo $$foo` and $a$$b$'), '`echo $$foo` and $a$ $b$');

  // Existing $0.1^{\circ}\mathrm{C}.$ must NOT be double-wrapped into $$0.1^{\circ}\mathrm{C}$.$
  assert.equal(
    normalizeMarkdownMath('$0.1^{\\circ}\\mathrm{C}.$、1%RH。'),
    '$0.1^{\\circ}\\mathrm{C}.$、1%RH。',
  );

  // Multiline decimals + percentages or numbered labels must NOT fuse
  assert.equal(normalizeMarkdownMath('85.1 \n7% '), '85.1 \n7%');
  assert.equal(normalizeMarkdownMath('Table 1 5% error'), 'Table 1 5% error');

  // Single-line $$ with \text{...} spaces and trailing text must not lose spaces or trailing text
  assert.equal(
    normalizeMarkdownMath(String.raw`$$10\ \text{kg} + \text{hello world} = 20$$`),
    '$$\n' + String.raw`10\ \text{kg} + \text{hello world} = 20` + '\n$$',
  );
  assert.equal(
    normalizeMarkdownMath('$$x = 1$$ where x > 0'),
    '$$\nx = 1\n$$\nwhere $x > 0$',
  );
  assert.equal(
    normalizeMarkdownMath('$ $ x = 1 + y $ $'),
    '$$\nx = 1 + y\n$$',
  );

  // Code fences must be completely untouched
  const codeBlock = '```bash\necho $$foo\n![](images/fig.png)\n```';
  assert.equal(normalizeMarkdownMath(codeBlock), codeBlock);

  // parseMineruMarkdownPages must retain standalone image blocks
  const mdPages = parseMineruMarkdownPages('# Heading\n\n![](images/fig1.jpg)\n\nParagraph text.');
  assert.equal(mdPages.length, 1);
  assert.equal(mdPages[0].some((b) => b.type === 'image'), true);
});

// ---------------------------------------------------------------------------
// 6. List splitting fidelity (no year / article ID / degree / citation chopping)
// ---------------------------------------------------------------------------

test('renderListMarkdownContent preserves references with years, IDs, degree symbols and inline citations while splitting packed sequential lists', () => {
  const structuredRefs = renderListMarkdownContent({
    list_items: [
      { item_content: [{ type: 'text', content: '3. Hirschberg, M. Stand on the Shoulders of Giants. Vertiflite. 2019. Available online: https://evtol.news' }] },
      { item_content: [{ type: 'text', content: '15. E-Hang 184. Available online: http://ehang.com' }] },
      { item_content: [{ type: 'text', content: '50. Montgomerie, B.: Extending angle of attack range to ±180 <sup>◦</sup>, FOI-R-1305.' }] },
      { item_content: [{ type: 'text', content: '[4] Yu, X., et al., 115169. doi: 10.1016/j.apenergy.2020.115169' }] },
      { item_content: [{ type: 'text', content: '[218] Truong, V. K., airfoil over the entire 360◦ angle of attack range [5] in 2020.' }] },
    ],
  });

  const nonEmptyLines = structuredRefs.split('\n').filter(Boolean);
  assert.equal(nonEmptyLines.length, 5, `structured reference items must not split mid-item:\n${structuredRefs}`);
  assert.ok(structuredRefs.includes('Vertiflite. 2019. Available'));
  assert.ok(structuredRefs.includes('15. E-Hang 184. Available'));
  assert.ok(structuredRefs.includes('±180 <sup>◦</sup>'));
  assert.ok(structuredRefs.includes('360◦ angle of attack range [5]'));

  // Packed single-string sequential list still splits cleanly
  assert.equal(
    renderListMarkdownContent('1. First step 2. Second step 3. Third step'),
    '1. First step\n2. Second step\n3. Third step',
  );
  assert.equal(
    renderListMarkdownContent('[1] Smith 2020. [2] Doe 2021.'),
    '[1] Smith 2020.\n\n[2] Doe 2021.',
  );

  // Build renderables on a block with fake <sub> in list item
  const [listBlock] = flattenMineruPages(
    parseMineruPages([
      [
        {
          type: 'list',
          content: {
            list_items: [
              { item_content: [{ type: 'text', content: '[1] Aerod<sub>y</sub>namic model by Wei<sub>ss</sub>inger.' }] },
            ],
          },
        },
      ],
    ]),
  );
  const [renderedList] = buildRenderableBlocks([listBlock]);
  assert.equal(renderedList.markdown, '[1] Aerodynamic model by Weissinger.');
});

// ---------------------------------------------------------------------------
// 7. Other modules: KaTeX delimiters, currency spans, selection text, AI sanitizers
// ---------------------------------------------------------------------------

test('preprocessLatexForKatex handles \\\\\\left( and angle/arrow delimiters without injecting spurious \\left./\\right.', () => {
  const afterLineBreak = String.raw`\begin{aligned} a &= 1 \\\left( x + y \right) &= 2 \end{aligned}`;
  const pre1 = preprocessLatexForKatex(afterLineBreak, { displayMode: true });
  assert.equal(pre1.includes('\\left.'), false, `unexpected \\left. injected: ${pre1}`);
  assert.equal(pre1.includes('\\right.'), false, `unexpected \\right. injected: ${pre1}`);
  assert.equal(renderAcademicKatex(afterLineBreak, { displayMode: true }).degraded, false);

  const anglePair = String.raw`\left\langle x, y \right>`;
  const pre2 = preprocessLatexForKatex(anglePair, { displayMode: true });
  assert.equal(pre2.includes('\\right.'), false, `unexpected \\right. injected: ${pre2}`);
  assert.equal(renderAcademicKatex(anglePair, { displayMode: true }).degraded, false);
});

test('table HTML and sandbox HTML do not render multi-word currency ranges as KaTeX math', () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  test.after(() => dom.window.close());
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevDOMParser = (globalThis as Record<string, unknown>).DOMParser;
  const prevNode = (globalThis as Record<string, unknown>).Node;
  Object.defineProperty(globalThis, 'window', { configurable: true, value: dom.window });
  Object.defineProperty(globalThis, 'DOMParser', { configurable: true, value: dom.window.DOMParser });
  Object.defineProperty(globalThis, 'Node', { configurable: true, value: dom.window.Node });

  try {
    const html = '<table><tr><td>Cost rose from $5.00 in Q1 and $10.00 in Q2.</td><td>$C_L = 0.5$</td></tr></table>';
    const rendered = sanitizeAndRenderMineruTableHtml(html);
    assert.ok(rendered.includes('$5.00 in Q1 and $10.00'), `currency span should remain literal: ${rendered}`);
    assert.ok(rendered.includes('class="katex"'), 'real formula cell should still render with KaTeX');
  } finally {
    if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWindow });
    if (prevDOMParser === undefined) delete (globalThis as Record<string, unknown>).DOMParser;
    else Object.defineProperty(globalThis, 'DOMParser', { configurable: true, value: prevDOMParser });
    if (prevNode === undefined) delete (globalThis as Record<string, unknown>).Node;
    else Object.defineProperty(globalThis, 'Node', { configurable: true, value: prevNode });
  }

  const sandbox = enhanceHtmlFragmentForSandbox(
    '<p>Budget ranged from $5 million to $10 million with $C_D = 0.03$.</p>',
    { renderMath: (latex) => `<math>${latex}</math>` },
  );
  assert.ok(sandbox.includes('$5 million to $10 million'), `sandbox currency span altered: ${sandbox}`);
  assert.ok(sandbox.includes('<math>C_D = 0.03</math>'));
});

test('normalizeSelectionText merges spaced letters without gluing numbers or mixed phrases', () => {
  assert.equal(normalizeSelectionText('S U A V E'), 'SUAVE');
  assert.equal(normalizeSelectionText('1 2 3 4'), '1 2 3 4');
  assert.equal(normalizeSelectionText('for a 1 m wing'), 'for a 1 m wing');
});

test('cleanTranslationText and sanitizeReparsedOutput preserve academic lead-in phrases while stripping LLM preambles', () => {
  assert.equal(
    cleanTranslationText('Model: We formulate the aerodynamic model as follows.'),
    'Model: We formulate the aerodynamic model as follows.',
  );
  assert.equal(
    cleanTranslationText('模型：本文采用涡格法进行气动建模。'),
    '模型：本文采用涡格法进行气动建模。',
  );
  assert.equal(
    cleanTranslationText('<think>thinking</think>\n模型：最终翻译内容。'),
    '最终翻译内容。',
  );
  assert.equal(
    cleanTranslationText('最终译文：这是正确的译文。'),
    '这是正确的译文。',
  );

  assert.equal(
    sanitizeReparsedOutput('以下假设成立：流动为无粘不可压流。'),
    '以下假设成立：流动为无粘不可压流。',
  );
  assert.equal(
    sanitizeReparsedOutput('如下表所示：各工况升力系数汇总。'),
    '如下表所示：各工况升力系数汇总。',
  );
  assert.equal(
    sanitizeReparsedOutput('这是重新识别整理后的内容：\n\nUrban air mobility'),
    'Urban air mobility',
  );
});

test('2026-12-07 optimization: preserves valid control spaces, trailing \\ }, decimal units, currency, 3-seg snake_case, and idempotency', () => {
  // O1: single-letter macros & common subscript words after control space must NOT merge
  assert.equal(normalizeRawLatexExpression(String.raw`V_{c}=0.7\ v_{h}`), String.raw`V_{c}=0.7\ v_{h}`);
  assert.equal(normalizeRawLatexExpression(String.raw`d^{-} = - 0.2 m, \ d^{+} = 0.2 m`), String.raw`d^{-} = - 0.2 m, \ d^{+} = 0.2 m`);
  assert.equal(normalizeRawLatexExpression(String.raw`x_{MAC\ ref}`), String.raw`x_{MAC\ ref}`);
  assert.equal(normalizeRawLatexExpression(String.raw`\ alpha + \ Omega`), String.raw`\alpha + \Omega`);

  // O3: trailing control space before closing brace must NOT turn into \}
  assert.equal(normalizeRawLatexExpression(String.raw`x _ { w , \ }`), String.raw`x_{w, \ }`);

  // O6: compactOcrMathSpaces must NOT glue unit "1 / s" into decimal literal
  assert.equal(
    normalizeRawLatexExpression(String.raw`u^{*} = - 0.00276 1 / s`).includes('0.002761'),
    false,
  );

  // O4 & O5: 3+ segment snake_case code not wrapped; multi-char scripts braced; Chinese ~ range preserved visibly
  const codeLine = 'call(F, with_respect_to=eta, derivative_init_guess=np.zeros(N))';
  assert.equal(normalizeMarkdownMath(codeLine).includes('$derivative_init_guess'), false);
  const braced = normalizeMarkdownMath('limit is 10^-3 and C_Lmax = 1.6');
  assert.ok(!/\$[^$]*10\^-3[^$]*\$/.test(braced), braced);
  const range = normalizeMarkdownMath('马赫数 M=0.7~0.8 区间');
  assert.equal(/\$[^$]*0\.7~0\.8[^$]*\$/.test(range), false, range);

  // O7: multi-line closing $$ with trailing text must NOT swallow following lines
  const multiLine = normalizeMarkdownMath('$$\nx = 1\n$$ tail text\nnext line');
  assert.ok(multiLine.includes('$$\nx = 1\n$$'), multiLine);
  assert.ok(multiLine.includes('tail text'), multiLine);
  assert.ok(multiLine.includes('next line'), multiLine);

  // O12: Drop Cap glossary protection & low-density scientific subscript protection
  assert.equal(
    sanitizeDropCapArtifacts('J ESDU empirical sideforce correction factor'),
    'J ESDU empirical sideforce correction factor',
  );
  assert.equal(
    sanitizeDropCapArtifacts('A ALGORITHM improves convergence'),
    'A ALGORITHM improves convergence',
  );
  assert.equal(
    sanitizeFakeSuperscripts('with the thrust<sub>fraction</sub> variable'),
    'with the thrust<sub>fraction</sub> variable',
  );
  assert.equal(
    sanitizeFakeSuperscripts('objective is: mint<sub>f</sub>.'),
    'objective is: mint<sub>f</sub>.',
  );

  // D4: skipOcrHeuristics preserves user-confirmed override markup
  assert.equal(
    normalizeMarkdownMath('V<sub>mean value</sub>', { skipOcrHeuristics: true }),
    'V<sub>mean value</sub>',
  );

  // D1: idempotency on Figure cross-ref inside jittered paragraph
  const jitter = 'Th<sub>e</sub> slope in F<sub>ig</sub>ure 2<sub>a,</sub> is linear.';
  const once = normalizeMarkdownMath(jitter);
  assert.equal(normalizeMarkdownMath(once), once);
  assert.ok(once.includes('Figure 2a,'), once);
});

test('normalizeMarkdownMath preserves list indentation, expands nested list $$ blocks idempotently, and keeps indented code blocks intact', () => {
  const nestedSingleLine = [
    '1. 单旋翼的噪声分量',
    '   - 宽频噪声：用 Gill–Lee 半经验模型，其 1/3 倍频程声压级为 [8]',
    String.raw`     $$\mathrm{SPL}_{1/3}=\frac{f_1\Delta^{0.6}}{(\Delta+f_2)^{f_3}+(C_T\Delta)^{f_4}}\tag{1}$$`,
    '     其中 $f_1, f_2$ 为系数',
  ].join('\n');

  const expectedNested = [
    '1. 单旋翼的噪声分量',
    '   - 宽频噪声：用 Gill–Lee 半经验模型，其 1/3 倍频程声压级为 [8]',
    '     $$',
    String.raw`     \mathrm{SPL}_{1/3}=\frac{f_1\Delta^{0.6}}{(\Delta+f_2)^{f_3}+(C_T\Delta)^{f_4}}\tag{1}`,
    '     $$',
    '     其中 $f_1, f_2$ 为系数',
  ].join('\n');

  const onceNested = normalizeMarkdownMath(nestedSingleLine);
  assert.equal(onceNested, expectedNested);
  assert.equal(normalizeMarkdownMath(onceNested), onceNested, 'nested list single-line $$ normalization must be idempotent');

  // 多行公式块在嵌套列表内保持缩进且幂等
  const nestedMultiLine = [
    '1. 外层',
    '   - 内层推导',
    '     $$',
    String.raw`     \begin{aligned}`,
    String.raw`     a &= 1 \\`,
    String.raw`     b &= 2`,
    String.raw`     \end{aligned}`,
    '     $$',
    '     后续说明',
  ].join('\n');
  const onceMulti = normalizeMarkdownMath(nestedMultiLine);
  assert.equal(onceMulti, nestedMultiLine);
  assert.equal(normalizeMarkdownMath(onceMulti), onceMulti, 'nested list multi-line $$ normalization must be idempotent');

  // 2 空格、3 空格、10. 四空格与制表符嵌套列表均保留前导缩进且幂等
  for (const sample of [
    '- 第一项\n  $$x = 1\\tag{1}$$\n  续行',
    '1. 第一项\n   $$x = 1\\tag{1}$$\n   续行',
    '10. 第十项\n    $$x = 1\\tag{1}$$\n    续行',
    '1. 外层\n\t- 内层\n\t  $$x = 1\\tag{1}$$\n\t  续行',
  ]) {
    const first = normalizeMarkdownMath(sample);
    assert.ok(first.includes('$$\n'), `expected display fence expansion:\n${first}`);
    assert.equal(normalizeMarkdownMath(first), first, `not idempotent:\n${first}`);
  }

  // 顶层空行后 4 空格缩进代码块与列表内 6 空格缩进代码块保持原样
  const topCode = '普通段落。\n\n    $$x = 1$$';
  assert.equal(normalizeMarkdownMath(topCode), topCode);
  const listCode = '- 代码示例：\n\n      $$x = 1$$';
  assert.equal(normalizeMarkdownMath(listCode), listCode);

  // 嵌套列表内 5 空格围栏代码块不被误展开
  const nestedFence = [
    '1. 外层',
    '   - 代码示例：',
    '     ```python',
    '     $$not_math$$',
    '     ```',
  ].join('\n');
  assert.equal(normalizeMarkdownMath(nestedFence), nestedFence);
});
