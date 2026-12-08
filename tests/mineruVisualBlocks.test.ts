import assert from "node:assert/strict";
import test from "node:test";

import { normalizeTranslationMap } from "../src/features/reader/readerTranslation.ts";
import {
  buildRenderableBlocks,
  extractCaptionFromMineruBlock,
  extractMineruAssetPathFromBlock,
  extractMineruHeadingText,
  extractPlainCaptionFromMineruBlock,
  extractTableHtmlFromMineruBlock,
  extractTextFromMineruBlock,
  extractTranslatableMarkdownFromMineruBlock,
  flattenMineruPages,
  parseMineruPages,
  renderListMarkdownContent,
  stripMathDelimitersForPlainText,
} from "../src/services/mineru.ts";

const MINERU_JSON_PATH = "C:/cache/document-demo/content_list_v2.json";

function parseBlocks(...rawBlocks: Record<string, unknown>[]) {
  return flattenMineruPages(parseMineruPages([rawBlocks]));
}

function normalizeAssetPath(path: string | undefined): string {
  return (path ?? "").replace(/\\/g, "/");
}

test('list metadata filtering preserves legitimate English and mixed-language items', () => {
  for (const text of ['- text', '- list', '2. text 中文']) {
    assert.equal(renderListMarkdownContent(text), text);
  }
  assert.equal(renderListMarkdownContent('text_list\ntext list text\ntext ist text\n\u200b\u0001'), '');
  assert.equal(renderListMarkdownContent('1. Alpha\n  continuation\n2. Beta'), '1. Alpha\n  continuation\n2. Beta');
});

test('inline math boundaries follow D4 spacing and preserve text currency', () => {
  const cases: Array<[unknown[], string]> = [
    [[{ type: 'equation_inline', content: 'x' }, { type: 'text', content: 'ranging' }], '$x$ ranging'],
    [[{ type: 'equation_inline', content: 'x' }, { type: 'text', content: '2' }], '$x$ 2'],
    [[{ type: 'equation_inline', content: 'x' }, { type: 'text', content: '[26]' }], '$x$ [26]'],
    [[{ type: 'equation_inline', content: 'x' }, { type: 'text', content: '(for' }], '$x$ (for'],
    [[{ type: 'equation_inline', content: 'L/D' }, { type: 'text', content: '(越大越好)' }], '$L/D$(越大越好)'],
    [[{ type: 'text', content: '中文' }, { type: 'equation_inline', content: 'x' }, { type: 'text', content: '中文' }], '中文$x$中文'],
    [[{ type: 'text', content: 'word' }, { type: 'equation_inline', content: '^{a}' }], 'word$^{a}$'],
    [[{ type: 'text', content: 'word' }, { type: 'equation_inline', content: 'x' }], 'word $x$'],
    [[{ type: 'equation_inline', content: 'x' }, { type: 'equation_inline', content: 'y' }], '$x$ $y$'],
    [[[{ type: 'equation_inline', content: 'x' }, { type: 'text', content: 'nested' }]], '$x$ nested'],
    [[{ type: 'paragraph_content', content: [{ type: 'equation_inline', content: 'x' }] }, { type: 'text', content: 'container' }], '$x$ container'],
    [[{ type: 'equation' , content: 'x' }, { type: 'text', content: 'then' }], '$$\nx\n$$\n\nthen'],
    [[{ type: 'text', content: 'Cost $5' }, { type: 'equation_inline', content: 'x' }], 'Cost $5 $x$'],
  ];
  for (const [content, expected] of cases) {
    const [block] = parseBlocks({ type: 'paragraph', content });
    assert.equal(buildRenderableBlocks([block])[0].markdown, expected);
  }
  for (const operator of ['=', '<', '>', '+', '±', '×', '≤', '≥', '≈']) {
    const [block] = parseBlocks({ type: 'paragraph', content: [{ type: 'equation_inline', content: 'x' }, { type: 'text', content: operator }] });
    assert.equal(buildRenderableBlocks([block])[0].markdown, `$x$ ${operator}`);
  }
  for (const tail of [',', '.', ';', ':', '!', '?', ')', ']', '}', "'s", '-axis', '/', '%', '°', '，', '。']) {
    const [block] = parseBlocks({ type: 'paragraph', content: [{ type: 'equation_inline', content: 'x' }, { type: 'text', content: tail }] });
    assert.equal(buildRenderableBlocks([block])[0].markdown, `$x$${tail}`);
  }
});

test('nested inline parts retain their actual edge kinds and plain captions preserve currency', () => {
  const [block] = parseBlocks({
    type: 'paragraph',
    content: [[{ type: 'text', content: 'see ' }, { type: 'equation_inline', content: 'x' }], { type: 'text', content: 'ranging' }],
  });
  assert.equal(buildRenderableBlocks([block])[0].markdown, 'see $x$ ranging');
  assert.equal(stripMathDelimitersForPlainText('Value $C_L$ and $$x+y$$'), 'Value C_L and x+y');
  assert.equal(stripMathDelimitersForPlainText('Cost from $5 to $10'), 'Cost from $5 to $10');
  assert.equal(stripMathDelimitersForPlainText(String.raw`Price \$100`), String.raw`Price \$100`);
});

test('fallback content ignores trailing empty fields when carrying inline math edge kind', () => {
  const [block] = parseBlocks({
    type: 'paragraph',
    content: [
      { type: 'custom', content: { first: { type: 'equation_inline', content: 'x' }, trailing: '' } },
      { type: 'text', content: 'ranging' },
    ],
  });
  assert.equal(buildRenderableBlocks([block])[0].markdown, '$x$ ranging');
});

test('visual captions and footnotes preserve inline math in markdown and expose plain alt text', () => {
  const [image, table] = parseBlocks(
    { type: 'image', content: { image_source: { path: 'images/demo.jpg' }, image_caption: [{ type: 'text', content: 'Coefficient ' }, { type: 'equation_inline', content: 'C_L' }, { type: 'text', content: ' lift' }], image_footnote: [{ type: 'text', content: 'Value ' }, { type: 'equation_inline', content: 'x' }, { type: 'text', content: ' varies' }] } },
    { type: 'table', content: { table_caption: [{ type: 'text', content: 'Table ' }, { type: 'equation_inline', content: 'x' }], table_footnote: [{ type: 'text', content: 'At ' }, { type: 'equation_inline', content: 'y' }] } },
  );
  assert.equal(extractCaptionFromMineruBlock(image), 'Coefficient $C_L$ lift');
  assert.equal(extractPlainCaptionFromMineruBlock(image), 'Coefficient C_L lift');
  assert.equal(extractTranslatableMarkdownFromMineruBlock(image), 'Coefficient $C_L$ lift\n\nValue $x$ varies');
  assert.equal(extractCaptionFromMineruBlock(table), 'Table $x$');
  assert.match(extractTranslatableMarkdownFromMineruBlock(table), /At \$y\$/);
  const [chart] = parseBlocks({ type: 'chart', content: { chart_caption: [{ type: 'text', content: 'Chart ' }, { type: 'equation_inline', content: 'R^2' }] } });
  assert.equal(extractCaptionFromMineruBlock(chart), 'Chart $R^2$');
  assert.match(extractTranslatableMarkdownFromMineruBlock(chart), /Chart \$R\^2\$/);
  const [emptyImage] = parseBlocks({ type: 'image', content: { image_source: { path: 'images/demo.jpg' } } });
  assert.equal(extractCaptionFromMineruBlock(emptyImage), '');
});

test('packed list markers respect scholarly references and require item boundaries', () => {
  for (const prefix of ['Eq.', 'Fig.', 'Tab.', 'Sec.', 'Ref.', 'No.', 'Part', 'Step', 'Case', 'Chapter', 'Appendix', 'Vol.', 'pp.']) {
    const text = `1. See ${prefix} 2. for proof`;
    assert.equal(renderListMarkdownContent(text), text);
  }
  assert.equal(renderListMarkdownContent('1. A 2. B'), '1. A 2. B');
  assert.equal(renderListMarkdownContent('1. Alpha. 2. Beta'), '1. Alpha.\n2. Beta');
  assert.equal(renderListMarkdownContent('1. First step 2. Second step 3. Third step'),
    '1. First step\n2. Second step\n3. Third step');
});

test('image and chart markdown retain captions together with footnotes', () => {
  for (const type of ['image', 'chart']) {
    const [block] = parseBlocks({ type, content: {
      [`${type}_caption`]: 'Fig. 1 Caption', [`${type}_footnote`]: 'Footnote text',
      img_path: 'images/fig.png',
    } });
    assert.equal(extractTranslatableMarkdownFromMineruBlock(block), 'Fig. 1 Caption\n\nFootnote text');
  }
});

test('flat and page containers preserve nested content and fill missing v1 aliases', () => {
  const table = { type: 'table', page_idx: 0, content: { html: '<table><tr><td>A</td></tr></table>' } };
  for (const payload of [[table], [[table]]]) {
    const [block] = flattenMineruPages(parseMineruPages(payload));
    assert.equal(extractTableHtmlFromMineruBlock(block), table.content.html);
  }
  const blocks = flattenMineruPages(parseMineruPages([
    { type: 'text', text_level: 0, content: { text: 'body' } },
    { type: 'text', text_level: 2, text: 'heading', content: {} },
  ]));
  assert.deepEqual(blocks.map((block) => block.type), ['paragraph', 'title']);
  assert.deepEqual(blocks.map(extractTextFromMineruBlock), ['body', 'heading']);
  const pages = parseMineruPages([{}, { '0': { type: 'paragraph', content: { text: 'hello' } } }]);
  assert.equal(pages[0].length, 0);
  assert.equal(extractTextFromMineruBlock(flattenMineruPages(pages)[0]), 'hello');
});

test('middle JSON traverses nested blocks and excludes structural and image spans from text', () => {
  const blocks = flattenMineruPages(parseMineruPages({ pdf_info: [{ page_idx: 0, para_blocks: [
    { type: 'text', blocks: [{ blocks: [{ lines: [{ spans: [
      { type: 'text', content: 'co' }, { type: 'text', content: 'operate ' },
      { type: 'inline_equation', content: 'x+1' },
      { type: 'image', img_path: 'images/nested.png' },
    ] }] }] }] },
    { type: 'table', blocks: [{ html: '<table><tr><td>A</td></tr></table>' }] },
    { type: 'algorithm', lines: [{ spans: [{ type: 'text', content: 'ﬁ = 1' }] }] },
    { type: 'figure', blocks: [{ lines: [{ spans: [{ type: 'image', img_path: 'images/fig.png' }] }] }] },
    { type: 'chart', lines: [] },
  ] }] }));
  assert.equal(extractTextFromMineruBlock(blocks[0]), 'cooperate $x+1$');
  assert.equal(extractTableHtmlFromMineruBlock(blocks[1]), '<table><tr><td>A</td></tr></table>');
  assert.equal(blocks[2].type, 'algorithm');
  assert.equal(extractTextFromMineruBlock(blocks[2]), 'ﬁ = 1');
  assert.equal(extractMineruAssetPathFromBlock(blocks[3]), 'images/fig.png');
  assert.equal(blocks[4].type, 'image');
  assert.equal(extractTextFromMineruBlock(blocks[4]), '');
});

test('text spans preserve boundaries and heading aliases choose the first nonempty text', () => {
  const [latin, chinese, heading, table, image] = parseBlocks(
    { type: 'paragraph', content: { paragraph_content: [{ type: 'text', content: 'co' }, { type: 'text', content: 'operate' }] } },
    { type: 'paragraph', content: { paragraph_content: ['你', '好'] } },
    { type: 'title', content: { title_content: 'Intro', text: 'Intro' } },
    { type: 'table', content: { html: '', table_body: '<table><tr><td>A</td></tr></table>' } },
    { type: 'image', content: { image_source: { path: 'images/' }, img_path: 'images/valid.png' } },
  );
  assert.equal(extractTextFromMineruBlock(latin), 'cooperate');
  assert.equal(extractTextFromMineruBlock(chinese), '你好');
  assert.equal(extractMineruHeadingText(heading), 'Intro');
  assert.ok(extractTableHtmlFromMineruBlock(table));
  assert.equal(extractMineruAssetPathFromBlock(image), 'images/valid.png');
});

test('display typography and line-break dehyphenation preserve mathematical letters and code', () => {
  const prose = 'ﬁeld ﬂow 𝐀 aero-\ndynamics propeller-\nmounted';
  const [paragraph, code, equation] = parseBlocks(
    { type: 'paragraph', content: { text: prose } },
    { type: 'code', content: { code_body: 'ﬁeld\naero-\ndynamics' } },
    { type: 'equation', content: { math_content: '𝐀+ﬁ' } },
  );
  assert.equal(extractTextFromMineruBlock(paragraph), 'field flow 𝐀 aerodynamics propeller-mounted');
  assert.equal(extractTranslatableMarkdownFromMineruBlock(paragraph), 'field flow 𝐀 aerodynamics propeller-mounted');
  assert.equal(extractTextFromMineruBlock(code), 'ﬁeld\naero-\ndynamics');
  assert.equal(extractTextFromMineruBlock(equation), '𝐀+ﬁ');
  assert.equal(extractTextFromMineruBlock({ ...paragraph, textOverride: prose }), prose);
});

test("chart block with chart_caption is normalized to image with a resolved asset", () => {
  const [block] = parseBlocks({
    type: "chart",
    content: {
      image_source: { path: "images/chart-captioned.jpg" },
      content: "",
      chart_caption: [{ type: "text", content: "Fig. 8 Payload-range characteristics." }],
      chart_footnote: [],
    },
    bbox: [100, 120, 400, 360],
  });

  assert.equal(block.type, "image");

  const [renderable] = buildRenderableBlocks([block], MINERU_JSON_PATH);

  assert.equal(renderable.block.type, "image");
  assert.equal(
    normalizeAssetPath(renderable.assetPath),
    "C:/cache/document-demo/images/chart-captioned.jpg",
  );
  assert.equal(renderable.captionText, "Fig. 8 Payload-range characteristics.");
});

test("chart caption becomes clean translation input without asset paths", () => {
  const [block] = parseBlocks({
    type: "chart",
    content: {
      image_source: { path: "images/79b492dac9f66.jpg" },
      content: "",
      chart_caption: [{ type: "text", content: "Fig. 8 Simplified mission profile." }],
      chart_footnote: [],
    },
    bbox: [100, 120, 400, 360],
  });

  const input = extractTranslatableMarkdownFromMineruBlock(block);

  assert.match(input, /Fig\. 8 Simplified mission profile\./);
  assert.doesNotMatch(input, /images\//);
});

test("captionless chart is not a translation unit and produces no caption text", () => {
  const [block] = parseBlocks({
    type: "chart",
    content: {
      image_source: { path: "images/chart-plain.jpg" },
      content: "",
      chart_caption: [],
      chart_footnote: [],
    },
    bbox: [100, 120, 400, 360],
  });

  assert.equal(block.type, "image");
  assert.equal(extractTranslatableMarkdownFromMineruBlock(block), "");

  const [renderable] = buildRenderableBlocks([block], MINERU_JSON_PATH);

  assert.equal(renderable.captionText, "");
  assert.equal(renderable.markdown, "");
  assert.ok(renderable.assetPath, "asset path is still resolved for image rendering");
});

test("figure blocks are normalized to image and keep image_caption", () => {
  const [block] = parseBlocks({
    type: "figure",
    content: {
      image_source: { path: "images/figure.jpg" },
      image_caption: [{ type: "text", content: "Fig. 1 System overview." }],
      image_footnote: [],
    },
    bbox: [10, 20, 300, 220],
  });

  assert.equal(block.type, "image");
  assert.equal(extractCaptionFromMineruBlock(block), "Fig. 1 System overview.");
  assert.doesNotMatch(extractTranslatableMarkdownFromMineruBlock(block), /images\//);
});

test("image block with OCR content keeps its text as translatable input", () => {
  const [block] = parseBlocks({
    type: "image",
    content: {
      image_source: { path: "images/ocr-image.jpg" },
      content: "OCR text inside figure",
      image_caption: [],
      image_footnote: [],
    },
    bbox: [10, 20, 300, 220],
  });

  const input = extractTranslatableMarkdownFromMineruBlock(block);

  assert.match(input, /OCR text inside figure/);
  assert.doesNotMatch(input, /images\//);
});

test("table with empty table_caption keeps HTML for rendering but never leaks it as caption", () => {
  const tableHtml =
    "<table><tr><td>MTOW</td><td>1,013 kg</td><td>964 kg</td></tr></table>";
  const [block] = parseBlocks({
    type: "table",
    content: {
      image_source: { path: "images/table-body.jpg" },
      table_caption: [],
      table_footnote: [],
      html: tableHtml,
      table_type: "simple_table",
      table_nest_level: 1,
    },
    bbox: [78, 191, 917, 453],
  });

  assert.equal(extractCaptionFromMineruBlock(block), "");
  assert.equal(extractTableHtmlFromMineruBlock(block), tableHtml);
  assert.equal(
    extractTextFromMineruBlock(block),
    "| MTOW | 1,013 kg | 964 kg |\n| --- | --- | --- |",
  );

  const input = extractTranslatableMarkdownFromMineruBlock(block);

  assert.doesNotMatch(input, /<table/i);
  assert.doesNotMatch(input, /images\//);
  assert.match(input, /MTOW/);

  const [renderable] = buildRenderableBlocks([block], MINERU_JSON_PATH);

  assert.equal(renderable.captionText, "");
  assert.equal(renderable.tableHtml, tableHtml);
  assert.doesNotMatch(renderable.markdown, /<table/i);
  assert.doesNotMatch(renderable.markdown, /images\//);
});

test("table with a real caption uses it for display and translation input", () => {
  const tableHtml = "<table><tr><td>Category</td><td>Requirement</td></tr></table>";
  const [block] = parseBlocks({
    type: "table",
    content: {
      image_source: { path: "images/table-1.jpg" },
      table_caption: [{ type: "text", content: "TABLE 1 Mission requirements." }],
      table_footnote: [],
      html: tableHtml,
      table_type: "simple_table",
      table_nest_level: 1,
    },
    bbox: [78, 336, 487, 499],
  });

  assert.equal(extractCaptionFromMineruBlock(block), "TABLE 1 Mission requirements.");

  const input = extractTranslatableMarkdownFromMineruBlock(block);

  assert.match(input, /TABLE 1 Mission requirements\./);
  assert.doesNotMatch(input, /<table/i);
  assert.doesNotMatch(input, /images\//);
});

test("flat content_list chart blocks are normalized to image without img_path noise", () => {
  const pages = parseMineruPages([
    {
      type: "chart",
      page_idx: 0,
      img_path: "images/flat-chart.jpg",
      chart_caption: [{ type: "text", content: "Fig. 1 Overview." }],
      chart_footnote: [],
      bbox: [0, 0, 10, 10],
    },
  ]);

  assert.equal(pages[0][0].type, "image");

  const [block] = flattenMineruPages(pages);

  assert.equal(extractCaptionFromMineruBlock(block), "Fig. 1 Overview.");
  assert.doesNotMatch(extractTranslatableMarkdownFromMineruBlock(block), /images\//);
});

test("normalizeTranslationMap drops asset-path polluted cache entries", () => {
  const normalized = normalizeTranslationMap({
    "chart-with-caption": "images/79b492dac9f66.jpg图8 Uber Elevate简化任务剖面。",
    "wrapped-pollution": "**图片说明** images/abcd1234.pngFig. 3 System overview.",
    "normal": "这是一段正常译文。",
    "mentions-assets-later": "详情请参见 images/ 目录中的资源。",
  });

  assert.deepEqual(normalized, {
    "normal": "这是一段正常译文。",
    "mentions-assets-later": "详情请参见 images/ 目录中的资源。",
  });
});

test("parseMineruPages unwraps page-dictionary objects generated by multi-part merge", () => {
  const pageDictionaryJson = [
    {
      "0": {
        type: "title",
        content: { title_content: [{ type: "text", content: "Architecture Optimization" }], level: 1 },
        bbox: [100, 80, 500, 120],
      },
      "1": {
        type: "paragraph",
        content: { paragraph_content: [{ type: "text", content: "This thesis presents an optimization methodology." }] },
        bbox: [100, 130, 500, 200],
      },
    },
    {
      "0": {
        type: "paragraph",
        content: { paragraph_content: [{ type: "text", content: "Second page body text." }] },
        bbox: [100, 80, 500, 150],
      },
    },
  ];

  const pages = parseMineruPages(pageDictionaryJson);
  assert.equal(pages.length, 2);
  assert.equal(pages[0].length, 2);
  assert.equal(pages[1].length, 1);

  const flat = flattenMineruPages(pages);
  assert.equal(flat.length, 3);
  assert.equal(extractTextFromMineruBlock(flat[0]), "Architecture Optimization");
  assert.equal(extractTextFromMineruBlock(flat[1]), "This thesis presents an optimization methodology.");
  assert.equal(extractTextFromMineruBlock(flat[2]), "Second page body text.");
});

test("extractTextFromMineruBlock cleans OCR spaces inside inline equation spans", () => {
  const [block] = parseBlocks({
    type: "paragraph",
    content: {
      paragraph_content: [
        { type: "text", content: "The drag coefficient " },
        { type: "equation_inline", content: "c _ { d o }" },
        { type: "text", content: " and solidity " },
        { type: "equation_inline", content: "( \\sigma _ { t w } )" },
        { type: "text", content: " are obtained." },
      ],
    },
    bbox: [10, 20, 400, 100],
  });

  const text = extractTextFromMineruBlock(block);
  assert.match(text, /c_\{do\}/);
  assert.match(text, /\\sigma_\{tw\}/);
});

test("adjacent equation_inline nodes stay in the same paragraph separated by a single space", () => {
  const [block] = parseBlocks({
    type: "paragraph",
    content: {
      paragraph_content: [
        { type: "text", content: "For variables " },
        { type: "equation_inline", content: "x_1" },
        { type: "equation_inline", content: "x_2" },
        { type: "text", content: " we evaluate the bound." },
      ],
    },
    bbox: [10, 20, 400, 100],
  });

  const [renderable] = buildRenderableBlocks([block], MINERU_JSON_PATH);
  assert.equal(renderable.markdown, "For variables $x_1$ $x_2$ we evaluate the bound.");
  assert.equal(renderable.markdown.includes("\n\n"), false);
});

test("H1-H4 headings map explicit levels and infer numbering hierarchy without forcing ##", () => {
  const blocks = parseBlocks(
    { type: "title", content: { title_content: [{ type: "text", content: "Paper Title" }], level: 1 } },
    { type: "title", content: { title_content: [{ type: "text", content: "1 Introduction" }], level: 2 } },
    { type: "title", content: { title_content: [{ type: "text", content: "1.1 Problem Setup" }], level: 3 } },
    { type: "title", content: { title_content: [{ type: "text", content: "1.1.1 Assumptions" }], level: 4 } },
    { type: "title", content: { title_content: [{ type: "text", content: "2.3 Heuristic Level 3" }] } },
    { type: "title", content: { title_content: [{ type: "text", content: "2.3.1 Heuristic Level 4" }] } },
  );

  const rendered = buildRenderableBlocks(blocks, MINERU_JSON_PATH);
  assert.equal(rendered[0].markdown, "# Paper Title");
  assert.equal(rendered[1].markdown, "## 1 Introduction");
  assert.equal(rendered[2].markdown, "### 1.1 Problem Setup");
  assert.equal(rendered[3].markdown, "#### 1.1.1 Assumptions");
  assert.equal(rendered[4].markdown, "### 2.3 Heuristic Level 3");
  assert.equal(rendered[5].markdown, "#### 2.3.1 Heuristic Level 4");
});

test("code and algorithm blocks preserve indentation, language fences and line structure", () => {
  const [codeBlock, algoBlock] = parseBlocks(
    {
      type: "code",
      content: {
        sub_type: "python",
        code_caption: [{ type: "text", content: "Listing 1: Solver loop" }],
        code_body: "def solve(x):\n    if x > 0:\n        return x\n    return 0",
      },
    },
    {
      type: "algorithm",
      content: {
        algorithm_caption: [{ type: "text", content: "Algorithm 1: Gradient Descent" }],
        algorithm_content: "Input: learning rate $\\eta$\n  for t = 1 to T do\n    update $\\theta_t$\nOutput: $\\theta_T$",
      },
    },
  );

  assert.equal(codeBlock.type, "code");
  assert.equal(algoBlock.type, "algorithm");

  const [renderedCode, renderedAlgo] = buildRenderableBlocks([codeBlock, algoBlock], MINERU_JSON_PATH);
  assert.equal(
    renderedCode.markdown,
    "Listing 1: Solver loop\n\n```python\ndef solve(x):\n    if x > 0:\n        return x\n    return 0\n```",
  );
  assert.ok(renderedAlgo.algorithmData);
  assert.equal(renderedAlgo.algorithmData.caption, "Algorithm 1: Gradient Descent");
  assert.deepEqual(renderedAlgo.algorithmData.lines, [
    "Input: learning rate $\\eta$",
    "  for t = 1 to T do",
    "    update $\\theta_t$",
    "Output: $\\theta_T$",
  ]);
  assert.equal(renderedAlgo.markdown.includes("\n\n"), false);
});

test("lists preserve ordered numbering, references and sentences containing 'text 中文', and overrides stay intact", () => {
  const [orderedBlock, refBlock, proseTextBlock, overrideBlock] = parseBlocks(
    {
      type: "list",
      content: {
        list_items: [
          { item_content: [{ type: "text", content: "1. First step" }] },
          { item_content: [{ type: "text", content: "2. Second step" }] },
        ],
      },
    },
    {
      type: "list",
      content: {
        list_items: [
          { item_content: [{ type: "text", content: "[1] Smith et al., 2024." }] },
          { item_content: [{ type: "text", content: "[2] Doe et al., 2025." }] },
        ],
      },
    },
    {
      type: "list",
      content: {
        list_items: [
          { item_content: [{ type: "text", content: "The text 中文描述保持完整。" }] },
        ],
      },
    },
    {
      type: "list",
      content: { list_items: [{ item_content: [{ type: "text", content: "old" }] }] },
    },
  );
  overrideBlock.textOverride = "1. Custom item A\n2. Custom item B";

  const rendered = buildRenderableBlocks([orderedBlock, refBlock, proseTextBlock, overrideBlock], MINERU_JSON_PATH);
  assert.equal(rendered[0].markdown, "1. First step\n2. Second step");
  assert.equal(rendered[1].markdown, "[1] Smith et al., 2024.\n\n[2] Doe et al., 2025.");
  assert.equal(rendered[2].markdown, "- The text 中文描述保持完整。");
  assert.equal(rendered[3].markdown, "1. Custom item A\n2. Custom item B");
});

test("English figure and table captions omit hardcoded Chinese prefixes and table translation includes body and footnote", () => {
  const [imgBlock, tblBlock] = parseBlocks(
    {
      type: "image",
      content: {
        image_source: { path: "images/fig-en.jpg" },
        image_caption: [{ type: "text", content: "Fig. 2 System architecture." }],
      },
    },
    {
      type: "table",
      content: {
        image_source: { path: "images/tbl-en.jpg" },
        table_caption: [{ type: "text", content: "Table 1 Performance comparison." }],
        html: "<table><tr><th>Model</th><th>Score</th></tr><tr><td>Ours</td><td>98.5</td></tr></table>",
        table_footnote: [{ type: "text", content: "* Best result in bold." }],
      },
    },
  );

  const [renderedImg, renderedTbl] = buildRenderableBlocks([imgBlock, tblBlock], MINERU_JSON_PATH);
  assert.equal(renderedImg.markdown, "Fig. 2 System architecture.");
  assert.equal(renderedImg.markdown.includes("图片说明"), false);
  assert.equal(renderedTbl.tableFootnote, "* Best result in bold.");
  assert.equal(renderedTbl.markdown.includes("表格说明"), false);

  const tableTranslationInput = extractTranslatableMarkdownFromMineruBlock(tblBlock);
  assert.ok(tableTranslationInput.includes("Table 1 Performance comparison."));
  assert.ok(tableTranslationInput.includes("| Model | Score |"));
  assert.ok(tableTranslationInput.includes("| Ours | 98.5 |"));
  assert.ok(tableTranslationInput.includes("* Best result in bold."));
  assert.equal(tableTranslationInput.includes("表格说明"), false);
});
