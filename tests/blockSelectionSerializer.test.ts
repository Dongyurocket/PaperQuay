import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import katex from 'katex';
import ts from 'typescript';

import {
  buildMathAwareCopyText,
  collectSelectedBlockIds,
  expandMathSelectionRange,
  handleMathAwareCopy,
  serializeBlockSelectionFragment,
  serializeBlockSelectionRange,
} from '../src/features/blocks/blockSelectionSerializer.ts';
import {
  normalizeSelectionText,
  normalizeStructuredSelectionText,
} from '../src/utils/text.ts';
import { isValidBBox } from '../src/utils/bbox.ts';
import type { PositionedMineruBlock, SelectedExcerpt, TextSelectionPayload, TextSelectionSource } from '../src/types/reader.ts';

/** Exercise private integration functions directly, without loading the Electron UI. */
function loadFunctions<T>(url: URL, names: string[], dependencies: Record<string, unknown>): T {
  const source = ts.createSourceFile(url.pathname, readFileSync(url, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const declarations = source.statements.filter((statement) =>
    ts.isFunctionDeclaration(statement) && statement.name && names.includes(statement.name.text),
  );
  assert.equal(declarations.length, names.length);
  const code = ts.transpileModule(
    declarations.map((statement) => statement.getText(source)).join('\n') + `\nexport { ${names.join(', ')} };`,
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const exports = {};
  new Function('exports', ...Object.keys(dependencies), code)(exports, ...Object.values(dependencies));
  return exports as T;
}

function loadExportedConstants<T>(url: URL, names: string[]): T {
  const source = ts.createSourceFile(url.pathname, readFileSync(url, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const values: string[] = [];
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) {
      continue;
    }
    const isExported = statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
    if (!isExported) {
      continue;
    }
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || !names.includes(declaration.name.text)) {
        continue;
      }
      assert.ok(declaration.initializer, `${declaration.name.text} has an initializer`);
      values.push(`${JSON.stringify(declaration.name.text)}: (${declaration.initializer.getText(source)})`);
    }
  }
  assert.equal(values.length, names.length);
  const code = ts.transpileModule(`return ({ ${values.join(', ')} });`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return new Function(code)() as T;
}

function fixture(html: string) {
  const dom = new JSDOM(`<!doctype html><article data-block-viewer-content>${html}</article>`);
  test.after(() => dom.window.close());
  const document = dom.window.document;
  const container = document.querySelector<HTMLElement>('article')!;
  const range = document.createRange();
  range.selectNodeContents(container);
  return { dom, document, container, range };
}

function math(latex: string, displayMode = false) {
  return katex.renderToString(latex, { displayMode, output: 'htmlAndMathml' });
}

function select(dom: JSDOM, range: Range): Selection {
  const selection = dom.window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  return selection;
}

const inlineLatex = String.raw`f( x ) = \alpha + 1`;
const displayLatex = String.raw`\begin{aligned}
A &= ( x + y ) \\
B &= \frac{1}{2}
\end{aligned}`;
const tableMarkdown = '| Symbol | Value |\n| --- | --- |\n| $x$ | 2 |';

function threeBlocks() {
  return fixture(
    `<div data-block-id="b1">
      <div data-block-action-bar data-pq-selection-ignore="true">编辑 AI 重析 原 PDF 切片</div>
      <div data-block-meta-badge data-pq-selection-ignore="true">paragraph P3 · #5 已编辑</div>
      <p>First ${math(inlineLatex)} paragraph.</p>
      <div data-pq-selection-ignore="true">译文</div><p>Translated paragraph.</p>
    </div>
    <div data-block-id="b2">
      <div data-pq-math="display" data-pq-latex="${displayLatex}">${math(displayLatex, true)}</div>
      <button data-pq-selection-ignore="true">复制 LaTeX</button>
      <div data-pq-selection-ignore="true">公式解析失败 部分符号未能完整渲染</div>
      <div data-pq-selection-ignore="true">译文（基于原始识别）</div>
      <p>Equation explanation.</p>
    </div>
    <div data-block-id="b3">
      <span data-pq-selection-ignore="true">表格</span>
      <div role="toolbar">渲染表格 原表截图 上下对照</div>
      <table><thead><tr><th>Symbol</th><th>Value</th></tr></thead>
        <tbody><tr><td>${math('x')}</td><td>2</td></tr></tbody></table>
      <div data-pq-selection-ignore="true">含未还原符号 放大 正在加载资源… 原版 PDF 切片 返回排版</div>
    </div>`,
  );
}

test('three blocks produce clean Markdown, complete math, GFM and ordered block IDs', (t) => {
  const { range, container } = threeBlocks();
  const result = serializeBlockSelectionRange(range, container);
  const dirtyWords = [
    '编辑', 'AI 重析', '原 PDF 切片', 'paragraph P3', '已编辑', '复制 LaTeX', '译文',
    '公式解析失败', '部分符号', '表格', '渲染表格', '原表截图', '上下对照',
    '含未还原符号', '放大', '正在加载资源', '原版 PDF 切片', '返回排版',
  ];
  assert.deepEqual(dirtyWords.filter((word) => result.text.includes(word)), []);
  assert.ok(result.text.includes(`First $${inlineLatex}$ paragraph.`));
  assert.ok(result.text.includes(`$$\n${displayLatex}\n$$`));
  assert.ok(result.text.includes(tableMarkdown));
  assert.ok(result.text.includes('Translated paragraph.'));
  assert.doesNotMatch(result.text, /MathML|annotation|katex/);
  assert.deepEqual(result.blockIds, ['b1', 'b2', 'b3']);
  assert.equal(result.hasFormula, true);
  assert.equal(result.hasTable, true);
  assert.equal(result.containsIgnoredControls, true);
  t.diagnostic(`dirtyWords=0; blockIds=${JSON.stringify(result.blockIds)}\n${result.text}`);
});

test('inline KaTeX contributes its LaTeX exactly once without MathML or visual text', () => {
  const { container, range } = fixture(`<p>Before ${math(inlineLatex)} after</p>`);
  assert.equal(serializeBlockSelectionRange(range, container).text, `Before $${inlineLatex}$ after`);
});

test('standalone katex-display contributes one fenced display equation', () => {
  const { container, range } = fixture(math(displayLatex, true));
  assert.equal(serializeBlockSelectionRange(range, container).text, `$$\n${displayLatex}\n$$`);
});

test('data-pq-latex takes priority over nested annotations and supports render failure', () => {
  for (const content of [math('wrong', true), '<pre>fallback visual text</pre>']) {
    const { container, range } = fixture(
      `<div data-pq-math="display" data-pq-latex="  x = ( a + b )  ">${content}</div>`,
    );
    assert.equal(serializeBlockSelectionRange(range, container).text, '$$\nx = ( a + b )\n$$');
  }
});

test('MathML fallback excludes the visual layer when no TeX annotation exists', () => {
  const { container, range } = fixture(
    '<span class="katex"><span class="katex-mathml">x+y</span><span class="katex-html">BAD VISUAL</span></span>',
  );
  assert.equal(serializeBlockSelectionRange(range, container).text, '$x+y$');
});

test('both boundaries inside inline math expand to a complete formula without touching Selection', () => {
  const { container, range, dom } = fixture(`<div data-block-id="eq">${math(inlineLatex)}</div>`);
  const start = container.querySelector('.katex-html .mord')!.firstChild!;
  const end = container.querySelector('annotation')!.firstChild!;
  // MathML precedes the HTML layer in the DOM.
  range.setStart(end, 2);
  range.setEnd(start, 1);
  const selection = select(dom, range);
  const original = {
    start: range.startContainer, startOffset: range.startOffset,
    end: range.endContainer, endOffset: range.endOffset,
    text: selection.toString(),
  };
  assert.equal(serializeBlockSelectionRange(range, container).text, `$${inlineLatex}$`);
  assert.equal(range.startContainer, original.start);
  assert.equal(range.startOffset, original.startOffset);
  assert.equal(range.endContainer, original.end);
  assert.equal(range.endOffset, original.endOffset);
  assert.equal(selection.toString(), original.text);
  assert.notEqual(expandMathSelectionRange(range, container), range);
});

test('start and end inside different formulas expand the outer display and inline nodes', () => {
  const { container, range } = fixture(
    `<div data-block-id="a"><div data-pq-math="display" data-pq-latex="x + y">${math('x+y', true)}</div></div>`
    + `<div data-block-id="b"><p>Between ${math('z+1')} end</p></div>`,
  );
  const annotations = container.querySelectorAll('annotation');
  range.setStart(annotations[0].firstChild!, 1);
  range.setEnd(annotations[1].firstChild!, 1);
  const result = serializeBlockSelectionRange(range, container);
  assert.equal(result.text, '$$\nx + y\n$$\n\nBetween $z+1$');
  assert.deepEqual(result.blockIds, ['a', 'b']);
});

test('table conversion retains cell math as GFM without duplicate text', () => {
  const { container, range } = fixture(
    `<table><tr><th>Symbol</th><th>Value</th></tr><tr><td>${math('x')}</td><td>2</td></tr></table>`,
  );
  assert.equal(serializeBlockSelectionRange(range, container).text, tableMarkdown);
});

test('a range entirely inside table cells still gets GFM wrappers', () => {
  const { container, range } = fixture(
    '<table><tr><td>Alpha</td><td>Beta</td></tr><tr><td>Gamma</td><td>Delta</td></tr></table>',
  );
  const cells = container.querySelectorAll('td');
  range.setStart(cells[0].firstChild!, 0);
  range.setEnd(cells[1].firstChild!, 4);
  const result = serializeBlockSelectionRange(range, container);
  assert.equal(result.text, '| Alpha | Beta |\n| --- | --- |');
  assert.equal(result.hasTable, true);
});

test('block IDs are DOM ordered and deduplicated, with untouched blocks excluded', () => {
  const { container, range } = fixture(
    '<div data-block-id="z">zero</div><div data-block-id="a">one</div>'
    + '<div data-block-id="z">two</div><div data-block-id="unused">three</div>',
  );
  range.setEnd(container.children[2].firstChild!, 3);
  assert.deepEqual(collectSelectedBlockIds(range, container), ['z', 'a']);
  const collapsed = range.cloneRange();
  collapsed.collapse(true);
  assert.deepEqual(collectSelectedBlockIds(collapsed, container), []);
});

test('single-block IDs resolve without an explicit root container', () => {
  const { container, range } = fixture('<div data-block-id="single"><p>text</p></div>');
  range.selectNodeContents(container.querySelector('p')!);
  assert.deepEqual(serializeBlockSelectionRange(range).blockIds, ['single']);
});

test('brushing only a neighboring block floating header does not include that block in blockIds', () => {
  const { container, range } = fixture(
    `<div data-block-id="b1">
      <p>First block content.</p>
      <div data-pq-selection-ignore="true">Trailing ignored note</div>
    </div>
    <div data-block-id="b2">
      <div class="accent-bar"></div>
      <div data-block-meta-badge data-pq-selection-ignore="true"><span>PARAGRAPH</span><span>P17 · #4</span></div>
      <div data-block-action-bar data-pq-selection-ignore="true"><button type="button">编辑</button></div>
      <p>Second block content.</p>
    </div>
    <div data-block-id="b3">
      <div role="toolbar">渲染表格</div>
      <button type="button">放大</button>
      <figure><img src="fig.png" alt="Figure 1" /></figure>
    </div>
    <div data-block-id="b4">
      <div data-block-meta-badge data-pq-selection-ignore="true">EQUATION P17 · #6</div>
      <div data-pq-math="display" data-pq-latex="a + b">${math('a + b', true)}</div>
    </div>`,
  );

  const b1Text = container.querySelector('[data-block-id="b1"] p')!.firstChild!;
  const b1Trailing = container.querySelector('[data-block-id="b1"] [data-pq-selection-ignore="true"]')!.firstChild!;
  const b2BadgeText = container.querySelector('[data-block-id="b2"] [data-block-meta-badge] span')!.firstChild!;
  const b2ActionText = container.querySelector('[data-block-id="b2"] [data-block-action-bar] button')!.firstChild!;
  const b2BodyText = container.querySelector('[data-block-id="b2"] p')!.firstChild!;
  const b3ToolbarText = container.querySelector('[data-block-id="b3"] [role="toolbar"]')!.firstChild!;
  const b3ButtonText = container.querySelector('[data-block-id="b3"] button')!.firstChild!;
  const b3Figure = container.querySelector('[data-block-id="b3"] figure')!;
  const b4BadgeText = container.querySelector('[data-block-id="b4"] [data-block-meta-badge]')!.firstChild!;
  const b4Annotation = container.querySelector('[data-block-id="b4"] annotation')!.firstChild!;

  range.setStart(b1Text, 0);
  range.setEnd(b2BadgeText, 4);
  assert.deepEqual(collectSelectedBlockIds(range, container), ['b1']);
  const brushedMeta = serializeBlockSelectionRange(range, container);
  assert.equal(brushedMeta.text, 'First block content.');
  assert.deepEqual(brushedMeta.blockIds, ['b1']);
  assert.equal(brushedMeta.containsIgnoredControls, true);

  range.setEnd(b2ActionText, 1);
  assert.deepEqual(collectSelectedBlockIds(range, container), ['b1']);
  assert.deepEqual(serializeBlockSelectionRange(range, container).blockIds, ['b1']);

  range.setStart(b2BodyText, 0);
  range.setEnd(b3ToolbarText, 2);
  assert.deepEqual(collectSelectedBlockIds(range, container), ['b2']);

  range.setEnd(b3ButtonText, 1);
  assert.deepEqual(collectSelectedBlockIds(range, container), ['b2']);

  range.setEndAfter(b3Figure);
  assert.deepEqual(collectSelectedBlockIds(range, container), ['b2', 'b3']);

  range.setEnd(b4BadgeText, 8);
  assert.deepEqual(collectSelectedBlockIds(range, container), ['b2', 'b3']);

  range.setEnd(b4Annotation, 2);
  assert.deepEqual(collectSelectedBlockIds(range, container), ['b2', 'b3', 'b4']);

  range.setStart(b1Trailing, 2);
  range.setEnd(b2BodyText, 6);
  assert.deepEqual(collectSelectedBlockIds(range, container), ['b2']);

  range.setStart(b2BadgeText, 0);
  range.setEnd(b2ActionText, 2);
  assert.deepEqual(collectSelectedBlockIds(range, container), []);
});

test('block boundaries, list items, line breaks and preformatted indentation survive', () => {
  const { container, range } = fixture(
    '<h2>Heading</h2><p>First<br>second</p><ul><li>Item 1</li><li>Item 2</li></ul>'
    + '<blockquote>Quote</blockquote><pre>  line 1\n    line 2</pre>',
  );
  const text = serializeBlockSelectionRange(range, container).text;
  assert.ok(text.startsWith('Heading\n\nFirst\nsecond\n\n'));
  assert.ok(text.includes('Item 1\n\nItem 2'));
  assert.ok(text.includes('Quote\n\n  line 1\n    line 2'));
});

test('a selected ignored ancestor is stripped even when cloneContents omits its wrapper', () => {
  for (const html of [
    '<div data-pq-selection-ignore="true">译文</div>',
    '<button>复制 LaTeX</button>',
    '<div role="toolbar">编辑</div>',
  ]) {
    const { container, range } = fixture(html);
    range.selectNodeContents(container.firstElementChild!);
    const result = serializeBlockSelectionRange(range, container);
    assert.equal(result.text, '');
    assert.equal(result.containsIgnoredControls, true);
  }
});

test('fragment helper uses its owning Document without browser globals', () => {
  const { document } = fixture('');
  const fragment = document.createDocumentFragment();
  const wrapper = document.createElement('div');
  wrapper.innerHTML = `<p>A ${math('x')} B</p><button>dirty</button>`;
  fragment.append(wrapper);
  assert.equal(serializeBlockSelectionFragment(fragment).text, 'A $x$ B');
});

test('copy helper intercepts formula, ignored-control, table and multi-block selections', () => {
  for (const html of [
    `<p>A ${math('x')} B</p>`,
    '<p>A<button>dirty</button>B</p>',
    '<table><tr><td>x</td></tr></table>',
    '<div data-block-id="1">A</div><div data-block-id="2">B</div>',
  ]) {
    const { dom, container, range } = fixture(html);
    const text = buildMathAwareCopyText(select(dom, range), container);
    assert.equal(typeof text, 'string');
    assert.ok(text);
    assert.doesNotMatch(text!, /dirty/);
  }
});

test('copy helper leaves ordinary text, outside selections, collapsed and editable selections native', () => {
  const { dom, document, container, range } = fixture(
    `<p>plain text</p><input value="native"><textarea>native</textarea>`
    + `<div contenteditable="true">${math('x')}</div>`,
  );
  range.selectNodeContents(container.querySelector('p')!);
  assert.equal(buildMathAwareCopyText(select(dom, range), container), null);
  range.collapse(true);
  assert.equal(buildMathAwareCopyText(select(dom, range), container), null);
  const editable = container.querySelector('[contenteditable]')!;
  range.selectNodeContents(editable);
  assert.equal(buildMathAwareCopyText(select(dom, range), container), null);
  for (const element of container.querySelectorAll('input, textarea')) {
    range.selectNodeContents(container);
    (element as HTMLElement).focus();
    assert.equal(buildMathAwareCopyText(select(dom, range), container), null);
    (element as HTMLElement).blur();
  }
  const outside = document.createElement('p');
  outside.textContent = 'outside';
  document.body.append(outside);
  range.selectNodeContents(outside);
  assert.equal(buildMathAwareCopyText(select(dom, range), container), null);
  range.setStart(container.querySelector('p')!.firstChild!, 0);
  range.setEnd(outside.firstChild!, 3);
  assert.equal(buildMathAwareCopyText(select(dom, range), container), null);
});

test('shared onCopy handler writes text/plain only and respects handled or input events', () => {
  const { dom, container, range } = fixture(`<p>${math('x+1')}</p><input>`);
  range.selectNodeContents(container.querySelector('p')!);
  select(dom, range);
  const writes: Array<[string, string]> = [];
  let prevented = 0;
  const event = {
    currentTarget: container,
    target: container as EventTarget,
    defaultPrevented: false,
    clipboardData: { setData: (type: string, text: string) => { writes.push([type, text]); } },
    preventDefault: () => { prevented += 1; },
  };
  handleMathAwareCopy(event);
  assert.deepEqual(writes, [['text/plain', '$x+1$']]);
  assert.equal(prevented, 1);
  handleMathAwareCopy({ ...event, defaultPrevented: true });
  handleMathAwareCopy({ ...event, target: container.querySelector('input')! });
  assert.equal(writes.length, 1);
  assert.equal(prevented, 1);
});

test('a non-editable note snapshot inside Tiptap can copy math while the editor stays native', () => {
  const { dom, container, range } = fixture(
    `<div contenteditable="true" tabindex="0"><p>${math('editable')}</p>`
    + `<blockquote contenteditable="false"><span>${math('snapshot')}</span></blockquote></div>`,
  );
  const editor = container.querySelector<HTMLElement>('[contenteditable="true"]')!;
  const quote = container.querySelector<HTMLElement>('blockquote')!;
  editor.focus();
  range.selectNodeContents(quote);
  assert.equal(buildMathAwareCopyText(select(dom, range), quote), '$snapshot$');
  const writes: string[] = [];
  handleMathAwareCopy({
    currentTarget: quote,
    target: editor,
    defaultPrevented: false,
    clipboardData: { setData: (_type: string, text: string) => { writes.push(text); } },
    preventDefault() {},
  });
  assert.deepEqual(writes, ['$snapshot$']);
  range.selectNodeContents(editor.querySelector('p')!);
  assert.equal(buildMathAwareCopyText(select(dom, range), container), null);
});

test('selection length limits are exported with defensive capture and auto-translation thresholds', () => {
  const limits = loadExportedConstants<{
    AUTO_TRANSLATE_SELECTION_MAX_CHARS: number;
    DEFAULT_SELECTION_MAX_CHARS: number;
  }>(new URL('../src/features/reader/documentReaderShared.ts', import.meta.url), [
    'AUTO_TRANSLATE_SELECTION_MAX_CHARS',
    'DEFAULT_SELECTION_MAX_CHARS',
  ]);
  assert.equal(limits.AUTO_TRANSLATE_SELECTION_MAX_CHARS, 3_000);
  assert.equal(limits.DEFAULT_SELECTION_MAX_CHARS, 500_000);
});

test('default selection normalization preserves 5,000 PDF and 20,000 structured characters', () => {
  const limits = loadExportedConstants<{
    AUTO_TRANSLATE_SELECTION_MAX_CHARS: number;
    DEFAULT_SELECTION_MAX_CHARS: number;
  }>(new URL('../src/features/reader/documentReaderShared.ts', import.meta.url), [
    'AUTO_TRANSLATE_SELECTION_MAX_CHARS',
    'DEFAULT_SELECTION_MAX_CHARS',
  ]);
  const normalizers = loadFunctions<{
    normalizeSelectedText: (text: string, maxLength?: number) => string;
    normalizeStructuredSelectedText: (text: string, maxLength?: number) => string;
  }>(new URL('../src/features/reader/documentReaderShared.ts', import.meta.url), [
    'normalizeSelectedText', 'normalizeStructuredSelectedText',
  ], { normalizeTextSelection: normalizeSelectionText, normalizeStructuredSelectionText, ...limits });
  const pdfText = 'p'.repeat(5_000);
  const structuredText = 's'.repeat(20_000);
  assert.equal(normalizers.normalizeSelectedText(pdfText), pdfText);
  assert.equal(normalizers.normalizeStructuredSelectedText(structuredText), structuredText);
  assert.equal(normalizers.normalizeSelectedText('x'.repeat(5_000), 2_000).length, 2_000);
  assert.equal(normalizers.normalizeStructuredSelectedText('x'.repeat(20_000), 12_000).length, 12_000);
  assert.equal(normalizers.normalizeStructuredSelectedText('A $$\nx+y\n$$ B', 7), 'A');
});

test('structured normalization removes controls and collapses blank lines outside math only', () => {
  const formula = '$$\n' + String.raw`\begin{aligned}
f( x ) &= \left( a + b \right) \\


g( y ) &= [ c , d ]
\end{aligned}` + '\n$$';
  const input = `\u0000Intro\r\n\r\n\r\n${formula}\r\n\r\n\r\nTail $f( x ) + [ y , z ]$\u200B`;
  assert.equal(
    normalizeStructuredSelectionText(input),
    `Intro\n\n${formula}\n\nTail $f( x ) + [ y , z ]$`,
  );
  assert.equal(normalizeStructuredSelectionText('a'.repeat(2_500)).length, 2_500);
  assert.equal(normalizeStructuredSelectionText('abcdef', { maxLength: 4 }), 'abcd');
  assert.equal(normalizeStructuredSelectionText('A $$\nx+y\n$$ B', { maxLength: 7 }), 'A');
  assert.equal(normalizeSelectionText('a\n\nb'), 'a b');
});

test('BlockViewer payload restores first-block anchoring, first valid bbox and page range', (t) => {
  const { dom, container, range } = threeBlocks();
  Object.defineProperty(range, 'getBoundingClientRect', {
    value: () => ({ left: 10, top: 20, width: 100, height: 40, bottom: 60 }),
  });
  select(dom, range);
  const { getScopedSelectionPayload } = loadFunctions<{
    getScopedSelectionPayload: (
      container: HTMLElement | null,
      refs: Record<string, HTMLDivElement | null>,
      blocks: PositionedMineruBlock[],
    ) => TextSelectionPayload | null;
  }>(new URL('../src/features/blocks/BlockViewer.tsx', import.meta.url), ['getScopedSelectionPayload'], {
    window: dom.window, serializeBlockSelectionRange, collectSelectedBlockIds, isValidBBox,
  });
  const blocks: PositionedMineruBlock[] = [2, 3, 5].map((pageIndex, index) => ({
    blockId: `b${index + 1}`, blockIndex: index, pageIndex, type: 'paragraph', content: '',
    bbox: [0, 0, 100, 50], bboxCoordinateSystem: 'pdf', bboxPageSize: [600, 800],
  }));
  const refs = Object.fromEntries(blocks.map(({ blockId }) =>
    [blockId, container.querySelector<HTMLDivElement>(`[data-block-id="${blockId}"]`)],
  ));
  const payload = getScopedSelectionPayload(container, refs, blocks)!;
  assert.equal(payload.blockId, 'b1');
  assert.deepEqual(payload.blockIds, ['b1', 'b2', 'b3']);
  assert.deepEqual(payload.pageRange, { startPage: 3, endPage: 6 });
  assert.deepEqual(payload.pdfLocation, {
    pageNumber: 3, bbox: [0, 0, 100, 50], bboxCoordinateSystem: 'pdf', bboxPageSize: [600, 800],
  });
  assert.equal(payload.anchorClientX, 60);
  assert.equal(payload.anchorClientY, 60);
  blocks[0].bbox = [0, 0, 0, 0];
  assert.equal(getScopedSelectionPayload(container, refs, blocks)!.pdfLocation!.pageNumber, 4);
  t.diagnostic(`blockId=${payload.blockId}; pageRange=${JSON.stringify(payload.pageRange)}; pdfPage=${payload.pdfLocation!.pageNumber}`);
});

test('annotation capture preserves long structured excerpts and QA includes their page range', () => {
  const limits = loadExportedConstants<{
    AUTO_TRANSLATE_SELECTION_MAX_CHARS: number;
    DEFAULT_SELECTION_MAX_CHARS: number;
  }>(new URL('../src/features/reader/documentReaderShared.ts', import.meta.url), [
    'AUTO_TRANSLATE_SELECTION_MAX_CHARS',
    'DEFAULT_SELECTION_MAX_CHARS',
  ]);
  const normalizers = loadFunctions<{
    normalizeSelectedText: (text: string) => string;
    normalizeStructuredSelectedText: (text: string, maxLength?: number) => string;
  }>(new URL('../src/features/reader/documentReaderShared.ts', import.meta.url), [
    'normalizeSelectedText', 'normalizeStructuredSelectedText',
  ], { normalizeTextSelection: normalizeSelectionText, normalizeStructuredSelectionText, ...limits });
  type AnnotationHandlers = {
    handleTextSelect: (payload: TextSelectionPayload, source: TextSelectionSource) => void;
    handleAppendSelectedExcerptToQa: () => void;
  };
  const { useReaderAnnotations } = loadFunctions<{
    useReaderAnnotations: (state: object, documentApi: object, notesApi: object) => AnnotationHandlers;
  }>(new URL('../src/features/reader/hooks/useReaderAnnotations.ts', import.meta.url), ['useReaderAnnotations'], {
    useCallback: (callback: unknown) => callback,
    useEffect: () => {},
    ...normalizers,
    window: { innerWidth: 1000, innerHeight: 800 },
  });
  const captured: { excerpt: SelectedExcerpt | null; qaInput: string } = { excerpt: null, qaInput: '' };
  const noop = () => {};
  const state = {
    settings: { enableSelectionTranslation: true },
    lastCapturedSelectionRef: { current: null },
    lRef: { current: (zh: string) => zh },
    setSelectedExcerpt: (excerpt: SelectedExcerpt) => { captured.excerpt = excerpt; },
    setStatusMessage: noop,
    bumpChatFocusSignal: noop,
    setAssistantActivePanel: noop,
    setQaInput: (update: (value: string) => string) => { captured.qaInput = update(captured.qaInput); },
  };
  const documentApi = { resetSelectedExcerptTranslationState: noop, blockById: new Map() };
  const text = `${'Long excerpt. '.repeat(220)}\n\n$$\n${displayLatex}\n$$`;
  const payload: TextSelectionPayload = {
    text, blockId: 'b1', blockIds: ['b1', 'b2', 'b3'],
    pageRange: { startPage: 3, endPage: 6 }, sectionPath: ['Methods', 'Model'],
    structuredBlocks: [{ blockId: 'b2', blockType: 'equation', pageIndex: 3, text: displayLatex }],
    anchorClientX: 1, anchorClientY: 2, placement: 'bottom',
  };
  useReaderAnnotations(state, documentApi, {}).handleTextSelect(payload, 'blocks');
  assert.equal(captured.excerpt!.text, text);
  assert.ok(captured.excerpt!.text.length > 2_000);
  for (const key of ['blockIds', 'pageRange', 'structuredBlocks', 'sectionPath'] as const) {
    assert.deepEqual(captured.excerpt![key], payload[key]);
  }
  useReaderAnnotations({ ...state, selectedExcerpt: captured.excerpt }, documentApi, {})
    .handleAppendSelectedExcerptToQa();
  assert.ok(captured.qaInput.includes('第 3–6 页'));
  assert.ok(captured.qaInput.includes('b1, b2, b3'));
  assert.ok(captured.qaInput.includes(`$$\n${displayLatex}\n$$`));
  useReaderAnnotations(state, documentApi, {}).handleTextSelect(payload, 'pdf');
  assert.ok(captured.excerpt!.text.length > 3_000);
  assert.ok(captured.excerpt!.text.length < text.length);
  assert.equal(normalizers.normalizeStructuredSelectedText('x'.repeat(12_100)).length, 12_100);
});
