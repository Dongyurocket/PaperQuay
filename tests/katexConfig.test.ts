import assert from 'node:assert/strict';
import test from 'node:test';
import katex from 'katex';

import {
  ACADEMIC_KATEX_MACROS,
  createAcademicKatexOptions,
  preprocessLatexForKatex,
  remarkPreprocessKatex,
  renderAcademicKatex,
} from '../src/utils/katexConfig.ts';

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

test('createAcademicKatexOptions clones macros so \\def in one formula does not leak into another', () => {
  const first = createAcademicKatexOptions({ displayMode: true });
  katex.renderToString(String.raw`\gdef\mytemp{42}\mytemp`, first);
  assert.equal('\\mytemp' in ACADEMIC_KATEX_MACROS, false);

  const second = renderAcademicKatex(String.raw`\mytemp`, { displayMode: true });
  assert.equal(second.degraded, true, 'temporary \\gdef from earlier render must not pollute shared macros');
});

test('remarkPreprocessKatex preprocesses math and inlineMath AST nodes', () => {
  const tree = {
    type: 'root',
    children: [
      { type: 'math', value: String.raw`\begin{eqnarray} a & = & b \end{eqnarray}` },
      { type: 'inlineMath', value: String.raw`{\rm Re} \tag{2}` },
      { type: 'code', value: String.raw`\begin{eqnarray} untouched \end{eqnarray}` },
    ],
  };

  remarkPreprocessKatex()(tree);
  assert.ok(tree.children[0].value.includes('\\begin{aligned}'));
  assert.equal(tree.children[1].value.includes('\\mathrm{Re}'), true);
  assert.equal(tree.children[1].value.includes('\\tag'), false);
  assert.ok(tree.children[2].value.includes('\\begin{eqnarray}'));
});
