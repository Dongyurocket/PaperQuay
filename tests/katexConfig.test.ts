import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import katex from 'katex';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import rehypeKatex from 'rehype-katex';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';

import {
  ACADEMIC_KATEX_MACROS,
  createAcademicKatexOptions,
  createRehypeKatexOptions,
  preprocessLatexForKatex,
  remarkPreprocessKatex,
  renderAcademicKatex,
  syncRemarkMathNodeValue,
} from '../src/utils/katexConfig.ts';
import {
  normalizeMarkdownMath,
  remarkFixGluedLatex,
} from '../src/utils/markdown.ts';

test('ACADEMIC_KATEX_MACROS renders common academic LaTeX macros cleanly without error', () => {
  const cases = [
    String.raw`\bm{x} + \bm{\theta}`,
    String.raw`E = mc^2 \label{eq:1}\nonumber`,
    String.raw`a + b = c \notag`,
    String.raw`25\degree, 30\celsius`,
    String.raw`\mbox{and } \mathbbm{1}_{x>0} \in \RR \cup \NN \cup \ZZ`,
    String.raw`\EE[X] = \argmax_{x} f(x)`,
    String.raw`\mathbfit{x} + 90\textdegree + \textmu + \framebox{a} + \eqref{1} + \ref{x}`,
  ];

  for (const expr of cases) {
    const result = renderAcademicKatex(expr, { displayMode: true });
    assert.equal(result.degraded, false, `expected clean render for: ${expr}, err: ${result.error}`);
    assert.equal(result.error, '');
    assert.ok(result.html.includes('katex'), `expected KaTeX markup for: ${expr}`);
    assert.equal(result.html.includes('katex-error'), false, `unexpected katex-error for: ${expr}`);
  }

  // \label{eq:1} 不得把 "eq:1" 泄露到可见 .katex-html 中
  const htmlOnly = katex.renderToString(
    String.raw`x + y \label{eq:1}\nonumber`,
    createAcademicKatexOptions({ displayMode: true, output: 'html', throwOnError: true }),
  );
  assert.equal(htmlOnly.includes('eq:1'), false, `\\label argument leaked into HTML: ${htmlOnly}`);
});

test('targeted KaTeX recovery repairs observed syntax while preserving already-valid source', () => {
  const valid = [String.raw`\text{normal text}`, String.raw`a \\ b`, String.raw`\begin{aligned}a & = b\end{aligned}`];
  for (const formula of valid) {
    const output = preprocessLatexForKatex(formula, { displayMode: true });
    assert.equal(output, formula);
    assert.doesNotThrow(() => katex.renderToString(output, createAcademicKatexOptions({ throwOnError: true })));
  }
  const repairCases = [
    [String.raw`x = 1 \ `, String.raw`x = 1`],
    [String.raw`\text{if k_{x}=0}`, String.raw`\text{if $k_{x}=0$}`],
    [String.raw`\mathrm{L&P}`, String.raw`\mathrm{L\&P}`],
    [String.raw`W_0_{\text{calculated}}`, String.raw`{W_0}_{\text{calculated}}`],
    [String.raw`^{\prime\prime}^{\prime\prime}`, String.raw`^{\prime\prime\prime\prime}`],
    [String.raw`\text{for 0\leq\psi_w\leq 2\pi / N_{b}}`, String.raw`\text{for $0\leq\psi_w\leq 2\pi / N_{b}$}`],
    [String.raw`(u_{i})_`, String.raw`(u_{i})`],
    [String.raw`(\2.50/\text{gal})`, String.raw`(\$2.50/\text{gal})`],
    [String.raw`x\sp{2}`, String.raw`x^{2}`],
  ];
  for (const [source, expected] of repairCases) {
    const prepared = preprocessLatexForKatex(source, { displayMode: false });
    assert.equal(prepared, expected);
    assert.doesNotThrow(() => katex.renderToString(prepared, createAcademicKatexOptions({ displayMode: false, throwOnError: true })));
  }
  assert.doesNotThrow(() => katex.renderToString(preprocessLatexForKatex(String.raw`E_{\mathrm{A\ & P}}`, { displayMode: false }), createAcademicKatexOptions({ displayMode: false, throwOnError: true })));
  assert.equal(preprocessLatexForKatex(String.raw`\mathrm{A \& B}`, { displayMode: false }), String.raw`\mathrm{A \& B}`);
  assert.equal(preprocessLatexForKatex(String.raw`\mathrm{A & B & C}`, { displayMode: false }), String.raw`\mathrm{A \& B \& C}`);
  const proseCases = [
    [String.raw`\text{Area, ft^2, estimated using Eq. 1}`, String.raw`\text{Area, $ft^2$, estimated using Eq. 1}`],
    [String.raw`\text{scale by \sqrt{\frac{A}{B}} or with Eq. 2.}`, String.raw`\text{scale by $\sqrt{\frac{A}{B}}$ or with Eq. 2.}`],
    [String.raw`\text{for all j\neq i}`, String.raw`\text{for all $j\neq i$}`],
    [String.raw`\text{if W\leq 6000 lb_{f}}`, String.raw`\text{if $W\leq 6000 lb_{f}$}`],
    [String.raw`\text{for NENG\leq 4}`, String.raw`\text{for $NENG\leq 4$}`],
    [String.raw`\text{Acceleration due to gravity (ft/ s ^ {2} or m/ s ^ {2})}`, String.raw`\text{Acceleration due to gravity (ft/ $s ^ {2}$ or m/ $s ^ {2}$)}`],
  ];
  for (const [source, expected] of proseCases) {
    const prepared = preprocessLatexForKatex(source, { displayMode: false });
    assert.equal(prepared, expected);
  }
  for (const macro of [String.raw`\cosine`, String.raw`\Breve{V}`, String.raw`\astrosun`, String.raw`\itOmega`, String.raw`\dprime`, String.raw`\sp`, String.raw`\space`]) {
    const prepared = preprocessLatexForKatex(macro, { displayMode: false });
    assert.doesNotThrow(() => katex.renderToString(prepared, createAcademicKatexOptions({ displayMode: false, throwOnError: true })), macro);
  }
  assert.equal(preprocessLatexForKatex(String.raw`\space`, { displayMode: false }), String.raw`\space`);
});

test('preprocessLatexForKatex normalizes eqnarray, legacy TeX fonts, unbalanced left/right and tag placement', () => {
  const eqnarray = String.raw`\begin{eqnarray*} a & = & b + c \\ d & = & e \end{eqnarray*}`;
  const eqResult = renderAcademicKatex(eqnarray, { displayMode: true });
  assert.equal(eqResult.degraded, false, eqResult.error);
  assert.ok(eqResult.html.includes('katex'));

  const legacyFont = String.raw`{\rm Re} + {\bf v} + {\cal L}`;
  const fontResult = renderAcademicKatex(legacyFont, { displayMode: true });
  assert.equal(fontResult.degraded, false, fontResult.error);

  const unbalancedLeft = String.raw`\left( a + \frac{b}{c} \tag{3}`;
  const unbalancedResult = renderAcademicKatex(unbalancedLeft, { displayMode: true });
  assert.equal(unbalancedResult.degraded, false, unbalancedResult.error);
  assert.ok(preprocessLatexForKatex(unbalancedLeft, { displayMode: true }).includes('\\right.'));

  const innerTag = String.raw`\begin{aligned} x &= 1 \\ y &= 2 \tag{4} \end{aligned}`;
  const tagResult = renderAcademicKatex(innerTag, { displayMode: true });
  assert.equal(tagResult.degraded, false, tagResult.error);

  const inlineTag = preprocessLatexForKatex(String.raw`x = 1 \tag{5}`, { displayMode: false });
  assert.equal(inlineTag.includes('\\tag'), false);
});

test('renderAcademicKatex applies D4 graceful fallback when encountering an unknown macro or syntax error', () => {
  // 未定义宏：保留可渲染部分并用红字标记未知命令，同时 degraded=true 提示用户查看切片/重析
  const macroResult = renderAcademicKatex(String.raw`\unknownmacro{a} + x^2`, { displayMode: true });
  assert.equal(macroResult.degraded, true);
  assert.ok(macroResult.error.length > 0);
  assert.ok(macroResult.html.includes('katex'), 'fallback should still return partial rendered KaTeX');
  assert.ok(
    macroResult.html.includes('#cc0000') || macroResult.html.includes('katex-error'),
    'fallback should highlight the failing macro',
  );

  // 语法结构不完整：throwOnError=false 产出 katex-error 节点并标记 degraded=true
  const syntaxResult = renderAcademicKatex(String.raw`\frac{a`, { displayMode: true });
  assert.equal(syntaxResult.degraded, true);
  assert.ok(syntaxResult.error.length > 0);
  assert.ok(syntaxResult.html.includes('katex-error'), 'syntax failure should emit katex-error');
});

test('legacy font normalization preserves grouping in macro and script arguments', () => {
  const expressions = [
    String.raw`\bar{\bf f}`,
    String.raw`\dot{\bf \Phi}`,
    String.raw`\tilde{\bf A}`,
    String.raw`\hat{\bf n}_j \hat{\bf r}_i`,
    String.raw`\vec{\cal T}`,
    String.raw`\widehat{\sf E}`,
    String.raw`{\bf \Phi} + {\cal D}`,
  ];
  for (const expr of expressions) {
    const result = renderAcademicKatex(expr, { displayMode: true });
    assert.equal(result.degraded, false, `${expr}: ${result.error}`);
  }
  assert.equal(preprocessLatexForKatex(String.raw`{\bf f}`), String.raw`\mathbf{f}`);
  assert.equal(preprocessLatexForKatex(String.raw`\bar{\bf f}`), String.raw`\bar{{\mathbf{f}}}`);
});

test('multiple display tags degrade to inline row labels and render strictly', () => {
  const tagged = [
    String.raw`\begin{array}{r l} a &= 1 \tag{1} \\ b &= 2 \tag{2} \end{array}`,
    String.raw`a = 1 \tag{1} \\ b = 2 \tag{2}`,
    String.raw`\begin{array}{r l} a &= 1 \tag{\mathrm{A}} \\ b &= 2 \tag{\text{1a}} \end{array}`,
  ];
  for (const expr of tagged) {
    const prepared = preprocessLatexForKatex(expr, { displayMode: true });
    assert.equal(prepared.includes('\\tag'), false, prepared);
    assert.doesNotThrow(() => katex.renderToString(prepared, createAcademicKatexOptions({ displayMode: true, throwOnError: true })));
  }
});

test('delimiter balancing is local to environment rows and array cells', () => {
  const sources = [
    String.raw`\begin{aligned}\left( x\end{aligned}`,
    String.raw`\begin{array}{r l}\left( x & y \right)\end{array}`,
    String.raw`\begin{cases}x & \left(y\\z & t\end{cases}`,
    String.raw`\left\{\begin{array}{c}\ddot{\beta}_{c}\\\ddot{\beta}_{s}\end{array}\right\}`,
    String.raw`\begin{array}{l}\left[\begin{array}{c c}a & b\\c & d\end{array}\right]\end{array}`,
    String.raw`\left\{\begin{array}{l l}\left[\begin{array}{c}d\\C_{T}\end{array}\right] & x\end{array}\right.`,
  ];
  for (const source of sources) {
    const prepared = preprocessLatexForKatex(source, { displayMode: true });
    assert.doesNotThrow(() => katex.renderToString(prepared, createAcademicKatexOptions({ displayMode: true, throwOnError: true })));
  }
  const nested = String.raw`\left\{\begin{array}{c}\ddot{\beta}_{c}\\\ddot{\beta}_{s}\end{array}\right\}`;
  assert.equal(preprocessLatexForKatex(nested, { displayMode: true }), nested);
});

test('repeated same-direction scripts are grouped while ordinary mixed scripts remain intact', () => {
  const sources = [
    [String.raw`W_{0}_{calc.}`, String.raw`{W_{0}}_{calc.}`],
    [String.raw`C_L_{\alpha_h}`, String.raw`{C_L}_{\alpha_h}`],
    [String.raw`\hat{f}_{\mathrm{LW}}_{1+1/2}`, String.raw`{\hat{f}_{\mathrm{LW}}}_{1+1/2}`],
    [String.raw`x^{2}^{3}`, String.raw`{x^{2}}^{3}`],
  ];
  for (const [source, expected] of sources) assert.equal(preprocessLatexForKatex(source), expected);
  assert.equal(preprocessLatexForKatex(String.raw`x_i^2 + x'_i + f''(x)`), String.raw`x_i^2 + x'_i + f''(x)`);
  assert.doesNotThrow(() => katex.renderToString(preprocessLatexForKatex(String.raw`W_{0}_{calc.}`), createAcademicKatexOptions({ throwOnError: true })));
});

test('decimal values stay in the same wrapped inline math expression', () => {
  const source = String.raw`\text{for S_c = 1.5 ft^2}`;
  const prepared = preprocessLatexForKatex(source);
  assert.ok(prepared.includes('$S_c = 1.5 ft^2$'), prepared);
  assert.ok(!prepared.includes('$S_c = 1$.5'), prepared);
});

test('createAcademicKatexOptions clones macros so \\def in one formula does not leak into another', () => {
  const first = createAcademicKatexOptions({ displayMode: true });
  katex.renderToString(String.raw`\gdef\mytemp{42}\mytemp`, first);
  assert.equal('\\mytemp' in ACADEMIC_KATEX_MACROS, false);

  const second = renderAcademicKatex(String.raw`\mytemp`, { displayMode: true });
  assert.equal(second.degraded, true, 'temporary \\gdef from earlier render must not pollute shared macros');
});

test('remarkPreprocessKatex preprocesses math and inlineMath AST nodes and syncs data.hChildren', () => {
  const tree = {
    type: 'root',
    children: [
      {
        type: 'math',
        value: String.raw`\begin{eqnarray} a & = & b \end{eqnarray}`,
        data: {
          hName: 'pre',
          hChildren: [
            {
              type: 'element',
              tagName: 'code',
              properties: { className: ['language-math', 'math-display'] },
              children: [{ type: 'text', value: String.raw`\begin{eqnarray} a & = & b \end{eqnarray}` }],
            },
          ],
        },
      },
      {
        type: 'inlineMath',
        value: String.raw`{\rm Re} \tag{2}`,
        data: {
          hName: 'code',
          hProperties: { className: ['language-math', 'math-inline'] },
          hChildren: [{ type: 'text', value: String.raw`{\rm Re} \tag{2}` }],
        },
      },
      { type: 'inlineMath', value: String.raw`x = 1 \tag{3}` },
      { type: 'code', value: String.raw`\begin{eqnarray} untouched \end{eqnarray}` },
    ],
  };

  remarkPreprocessKatex()(tree);
  assert.ok(tree.children[0].value.includes('\\begin{aligned}'));
  const mathCodeChild = (tree.children[0] as any).data.hChildren[0];
  assert.equal(mathCodeChild.tagName, 'code');
  assert.deepEqual(mathCodeChild.properties.className, ['language-math', 'math-display']);
  assert.equal(mathCodeChild.children[0].value, tree.children[0].value);

  assert.equal(tree.children[1].value.includes('\\mathrm{Re}'), true);
  assert.equal(tree.children[1].value.includes('\\tag'), false);
  assert.equal((tree.children[1] as any).data.hChildren[0].value, tree.children[1].value);

  // 无 data.hChildren 的手写 mock 节点仅同步 value，不伪造 data
  assert.equal(tree.children[2].value.includes('\\tag'), false);
  assert.equal('data' in tree.children[2], false);

  assert.ok(tree.children[3].value.includes('\\begin{eqnarray}'));

  // 直接验证 syncRemarkMathNodeValue 兼容直接文本节点的 math mock
  const directTextMath = {
    type: 'math',
    value: 'old',
    data: { hChildren: [{ type: 'text', value: 'old' }] },
  };
  syncRemarkMathNodeValue(directTextMath, 'new');
  assert.equal(directTextMath.value, 'new');
  assert.deepEqual(directTextMath.data.hChildren, [{ type: 'text', value: 'new' }]);
});

function renderProductionMarkdown(markdown: string): { html: string; document: Document } {
  const normalized = normalizeMarkdownMath(markdown);
  const html = renderToStaticMarkup(
    React.createElement(
      ReactMarkdown,
      {
        remarkPlugins: [
          [remarkGfm, { singleTilde: false }],
          remarkMath,
          remarkFixGluedLatex,
          remarkPreprocessKatex,
        ],
        rehypePlugins: [[rehypeKatex, createRehypeKatexOptions()]],
      },
      normalized,
    ),
  );
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`);
  test.after(() => dom.window.close());
  return { html, document: dom.window.document };
}

test('real ReactMarkdown + remark-math + rehype-katex renders nested list 5-space $$...\\tag{1}$$ as display math inside nested <li>', () => {
  const markdown = [
    '1. 单旋翼的噪声分量',
    '   - 宽频噪声：用 Gill–Lee 半经验模型，其 1/3 倍频程声压级为 [8]',
    String.raw`     $$\mathrm{SPL}_{1/3}=\frac{f_1\Delta^{0.6}}{(\Delta+f_2)^{f_3}+(C_T\Delta)^{f_4}}\tag{1}$$`,
    '     其中 $f_1, f_2$ 为经验系数。',
  ].join('\n');

  const { html, document } = renderProductionMarkdown(markdown);
  assert.equal(document.querySelectorAll('.katex-error').length, 0, `unexpected katex-error:\n${html}`);
  assert.equal(html.includes('katex-error'), false, `unexpected katex-error markup:\n${html}`);

  const topLists = document.querySelectorAll('body > ol');
  assert.equal(topLists.length, 1, `expected single top-level <ol>, got:\n${html}`);
  const nestedItems = topLists[0].querySelectorAll(':scope > li > ul > li');
  assert.equal(nestedItems.length, 1, `expected single nested <li>, got:\n${html}`);

  const nestedLi = nestedItems[0];
  const displayBlocks = nestedLi.querySelectorAll('.katex-display');
  assert.equal(displayBlocks.length, 1, `display equation must stay inside nested <li>:\n${html}`);
  assert.ok(nestedLi.textContent?.includes('(1)'), `expected equation tag (1) inside nested <li>:\n${nestedLi.textContent}`);
  assert.ok(nestedLi.textContent?.includes('为经验系数'), `continuation paragraph must stay inside nested <li>:\n${nestedLi.textContent}`);
});

test('real ReactMarkdown pipeline preserves 2-space and 3-space list-indented $$...\\tag{1}$$ inside <li> without splitting lists', () => {
  const unorderedList = [
    '- 第一项说明',
    String.raw`  $$E = mc^2\tag{1}$$`,
    '  后续解释',
    '- 第二项说明',
  ].join('\n');

  const unordered = renderProductionMarkdown(unorderedList);
  assert.equal(unordered.document.querySelectorAll('.katex-error').length, 0, unordered.html);
  assert.equal(unordered.document.querySelectorAll('body > ul').length, 1, `unordered list was split:\n${unordered.html}`);
  const ulItems = unordered.document.querySelectorAll('body > ul > li');
  assert.equal(ulItems.length, 2);
  assert.equal(ulItems[0].querySelectorAll('.katex-display').length, 1, unordered.html);
  assert.ok(ulItems[0].textContent?.includes('(1)'));
  assert.ok(ulItems[0].textContent?.includes('后续解释'));

  const orderedList = [
    '1. 第一步推导',
    String.raw`   $$a^2 + b^2 = c^2\tag{2}$$`,
    '   推导续行',
    '2. 第二步结论',
  ].join('\n');

  const ordered = renderProductionMarkdown(orderedList);
  assert.equal(ordered.document.querySelectorAll('.katex-error').length, 0, ordered.html);
  assert.equal(ordered.document.querySelectorAll('body > ol').length, 1, `ordered list was split:\n${ordered.html}`);
  const olItems = ordered.document.querySelectorAll('body > ol > li');
  assert.equal(olItems.length, 2);
  assert.equal(olItems[0].querySelectorAll('.katex-display').length, 1, ordered.html);
  assert.ok(olItems[0].textContent?.includes('(2)'));
  assert.ok(olItems[0].textContent?.includes('推导续行'));
});

test('real ReactMarkdown pipeline safely downgrades inline $...\\tag{1}$ and same-line prose $$...\\tag{1}$$ without katex-error', () => {
  const markdown = [
    '正文同行块定界符 $$E = mc^2\\tag{1}$$ 与行内公式 $a + b = c\\tag{2}$ 以及旧字体 ${\\rm Re} + {\\bf v}$ 均应正常渲染。',
    '',
    '$$',
    String.raw`\begin{eqnarray} x & = & y + 1 \end{eqnarray}`,
    '$$',
  ].join('\n');

  const { html, document } = renderProductionMarkdown(markdown);
  assert.equal(document.querySelectorAll('.katex-error').length, 0, `unexpected katex-error:\n${html}`);
  assert.equal(html.includes('katex-error'), false, html);
  assert.ok(document.querySelectorAll('.katex').length >= 4, html);
  assert.equal(document.querySelectorAll('.katex-display').length, 1, html);
  const paragraphText = document.querySelector('p')?.textContent ?? '';
  assert.ok(paragraphText.includes('(1)'), `expected downgraded tag (1) in paragraph: ${paragraphText}`);
  assert.ok(paragraphText.includes('(2)'), `expected downgraded tag (2) in paragraph: ${paragraphText}`);
});

test('real ReactMarkdown pipeline keeps top-level and list-level indented code blocks as <pre><code>', () => {
  const topLevelCode = '普通段落。\n\n    $$x = 1$$';
  const top = renderProductionMarkdown(topLevelCode);
  assert.equal(top.document.querySelectorAll('.katex').length, 0, top.html);
  const topCode = top.document.querySelector('pre > code');
  assert.ok(topCode, `expected <pre><code> for top-level 4-space block:\n${top.html}`);
  assert.equal(topCode.textContent?.trim(), '$$x = 1$$');

  const listCode = '- 代码示例：\n\n      $$x = 1$$';
  const insideList = renderProductionMarkdown(listCode);
  assert.equal(insideList.document.querySelectorAll('.katex').length, 0, insideList.html);
  const listCodeEl = insideList.document.querySelector('ul > li > pre > code');
  assert.ok(listCodeEl, `expected <pre><code> inside <li> for 6-space indented block:\n${insideList.html}`);
  assert.equal(listCodeEl.textContent?.trim(), '$$x = 1$$');
});

test('A4: normalizeLegacyTexFonts handles unclosed and deeply nested legacy fonts in linear time without ReDoS', () => {
  // Contextual & standalone equivalence
  assert.equal(preprocessLatexForKatex(String.raw`x_{\rm max} + y^{\bf T}`), String.raw`x_{{\mathrm{max}}} + y^{{\mathbf{T}}}`);
  assert.equal(preprocessLatexForKatex(String.raw`{\rm A + {\bf B}}`), String.raw`\mathrm{A + \mathbf{B}}`);

  // Adversarial unclosed input with 250 control sequences (previously exponential O(2^n))
  const unclosedControlWords = `{\\rm ${'\\a'.repeat(250)}`;
  const t0 = performance.now();
  const out1 = preprocessLatexForKatex(unclosedControlWords);
  const elapsed1 = performance.now() - t0;
  assert.ok(elapsed1 < 10, `unclosed legacy font took ${elapsed1.toFixed(2)}ms (expected < 10ms)`);
  assert.equal(out1, unclosedControlWords);

  // Adversarial nested unclosed braces
  const nestedUnclosed = '{\\rm '.repeat(250) + 'x';
  const t1 = performance.now();
  const out2 = preprocessLatexForKatex(nestedUnclosed);
  const elapsed2 = performance.now() - t1;
  assert.ok(elapsed2 < 10, `nested unclosed legacy font took ${elapsed2.toFixed(2)}ms (expected < 10ms)`);
  assert.equal(out2, nestedUnclosed);
});
