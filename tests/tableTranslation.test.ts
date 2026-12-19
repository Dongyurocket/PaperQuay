import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

import {
  chunkTranslationBlocks,
  translateBlocksBestEffort,
} from '../src/features/reader/readerTranslation.ts';
import {
  buildBlockTranslationInput,
  computeBlockTranslationSourceHash,
  hashTranslationSourceText,
  reconcileTranslations,
} from '../src/features/reader/translationSource.ts';
import {
  buildRenderableBlocks,
  extractTranslatableMarkdownFromMineruBlock,
  flattenMineruPages,
  parseMineruPages,
} from '../src/services/mineru.ts';
import { sanitizeAndRenderMineruTableHtml } from '../src/utils/safeHtml.ts';
import {
  extractStructuredTableTranslationPayload,
  formatTranslationForMarkdownDisplay,
  isTranslatableTableCellText,
  parseTranslatedTablePayload,
  reconstructTranslatedTablePayload,
  serializeTranslatedTableCellHtml,
} from '../src/utils/tableTranslation.ts';

test.after(stopEsbuild);

const require = createRequire(import.meta.url);
const translationPrompt = require('../electron/backend/prompts/translationPrompt.cjs');

const dom = new JSDOM('<!doctype html><html><body></body></html>');
test.after(() => dom.window.close());
Object.defineProperty(globalThis, 'window', { configurable: true, value: dom.window });
Object.defineProperty(globalThis, 'document', { configurable: true, value: dom.window.document });
Object.defineProperty(globalThis, 'DOMParser', { configurable: true, value: dom.window.DOMParser });
Object.defineProperty(globalThis, 'Node', { configurable: true, value: dom.window.Node });
Object.defineProperty(globalThis, 'Element', { configurable: true, value: dom.window.Element });
Object.defineProperty(globalThis, 'HTMLElement', { configurable: true, value: dom.window.HTMLElement });

const blockRendererBundle = (async () => {
  const result = await build({
    stdin: {
      contents: `
        import React from 'react';
        import { renderToStaticMarkup } from 'react-dom/server';
        import { BlockItem } from './src/features/blocks/blockViewerContent.tsx';
        export const renderBlock = (props) => renderToStaticMarkup(React.createElement(BlockItem, props));
      `,
      resolveDir: process.cwd(),
      loader: 'tsx',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    write: false,
    loader: { '.css': 'empty' },
    external: ['react', 'react-dom/server', 'react/jsx-runtime'],
    logLevel: 'silent',
    plugins: [
      {
        name: 'table-render-fixtures',
        setup(builder) {
          const fixtures: Record<string, string> = {
            uiLanguage: `export const useLocaleText = () => (zh) => zh;`,
            pdfBlockCrop: `export const usePdfBlockCrop = () => ({ dataUrl: '', loading: false, error: '' });`,
            assets: `export const loadMineruAssetDataUrl = async () => '';`,
          };
          builder.onResolve({ filter: /.*/ }, (args) => {
            const name = args.path.replace(/\.(?:tsx?|jsx?)$/, '').split('/').at(-1)!;
            return fixtures[name]
              ? { path: name, namespace: 'table-render-fixture' }
              : undefined;
          });
          builder.onLoad({ filter: /.*/, namespace: 'table-render-fixture' }, (args) => ({
            contents: fixtures[args.path],
            loader: 'js',
          }));
        },
      },
    ],
  });
  const mod = { exports: {} as { renderBlock: (props: Record<string, unknown>) => string } };
  new Function('require', 'module', 'exports', result.outputFiles[0].text)(
    require,
    mod,
    mod.exports,
  );
  return mod.exports;
})();

function parseBlocks(...rawBlocks: Record<string, unknown>[]) {
  return flattenMineruPages(parseMineruPages([rawBlocks]));
}

test('isTranslatableTableCellText skips pure numbers, SI units, math and variable symbols while translating prose', () => {
  const skipped = [
    '',
    '—',
    'N/A',
    '98.5',
    '-0.23 ± 0.01',
    '1,013 kg',
    '12.5 m/s',
    '30 min',
    '45 deg',
    '20 °C',
    'kg',
    'm/s',
    'N·m',
    '$C_L = 0.45$',
    'C<sub>L</sub>',
    '10<sup>-3</sup>',
    'H<sub>2</sub>O',
    'A',
    'III',
    '[12]',
    '98.5*',
  ];
  for (const sample of skipped) {
    assert.equal(isTranslatableTableCellText(sample), false, `expected skip for: ${sample}`);
  }

  const translated = [
    'Method',
    'Yes',
    'No',
    'Min',
    'Max',
    'Ours',
    'Baseline model',
    'Error (10<sup>-3</sup>)',
    'Drag coefficient $C_D$',
    'CO<sub>2</sub> emission',
    '100 kg (estimated)',
    '悬停效率',
    '是',
  ];
  for (const sample of translated) {
    assert.equal(isTranslatableTableCellText(sample), true, `expected translate for: ${sample}`);
  }
});

test('structured table extraction deduplicates cells, peels formatting wrappers, and reconstructs full rowspan/colspan layout', () => {
  const rawHtml = `
    <table>
      <thead>
        <tr>
          <th rowspan="2">Method</th>
          <th colspan="2">Error (10<sup>-3</sup>)</th>
          <th rowspan="2">Status</th>
        </tr>
        <tr>
          <th>C<sub>L</sub></th>
          <th>$\\alpha_{max}$</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td><strong>Baseline</strong></td>
          <td>2.45</td>
          <td>0.12</td>
          <td>No</td>
        </tr>
        <tr>
          <td>Baseline</td>
          <td>1.95</td>
          <td>0.09</td>
          <td>Yes</td>
        </tr>
        <tr>
          <td><em>Proposed</em></td>
          <td>1.18</td>
          <td>0.05</td>
          <td>Yes</td>
        </tr>
      </tbody>
      <tfoot>
        <tr>
          <td colspan="4">Summary row</td>
        </tr>
      </tfoot>
    </table>
  `;

  const payload = extractStructuredTableTranslationPayload({
    tableHtml: rawHtml,
    caption: 'Table 1. Performance comparison.',
    footnote: '* Best values in bold.',
  });
  assert.ok(payload);

  // Caption + Method + Error (10<sup>-3</sup>) + Status + Baseline (deduped) + No + Yes (deduped) + Proposed + Summary row + Footnote
  const slotTexts = payload.slots.map((slot) => slot.text);
  assert.deepEqual(slotTexts, [
    'Table 1. Performance comparison.',
    'Method',
    'Error (10<sup>-3</sup>)',
    'Status',
    'Baseline',
    'No',
    'Yes',
    'Proposed',
    'Summary row',
    '* Best values in bold.',
  ]);
  assert.match(payload.tableContext, /Table 1\. Performance comparison\./);
  assert.match(payload.tableContext, /Method/);

  const dict: Record<string, string> = {
    'Table 1. Performance comparison.': '表 1. 性能对比。',
    Method: '方法',
    'Error (10<sup>-3</sup>)': '误差 (10<sup>-3</sup>)',
    Status: '状态',
    Baseline: '基线方法',
    No: '否',
    Yes: '是',
    Proposed: '本文方法',
    'Summary row': '汇总行',
    '* Best values in bold.': '* 最佳值加粗显示。',
  };
  const slotTranslations = new Map(
    payload.slots.map((slot) => [slot.slotId, dict[slot.text] ?? slot.text]),
  );

  const encoded = reconstructTranslatedTablePayload(payload, slotTranslations);
  const parsed = parseTranslatedTablePayload(encoded);
  assert.ok(parsed);
  assert.equal(parsed.caption, '表 1. 性能对比。');
  assert.equal(parsed.footnote, '* 最佳值加粗显示。');
  assert.match(parsed.tableHtml, /<th rowspan="2">方法<\/th>/);
  assert.match(parsed.tableHtml, /<th colspan="2">误差 \(10<sup>-3<\/sup>\)<\/th>/);
  assert.match(parsed.tableHtml, /<th>C<sub>L<\/sub><\/th>/);
  assert.match(parsed.tableHtml, /<th>\$\\alpha_\{max\}\$<\/th>/);
  assert.match(parsed.tableHtml, /<td><strong>基线方法<\/strong><\/td>/);
  assert.match(parsed.tableHtml, /<td>基线方法<\/td>/);
  assert.match(parsed.tableHtml, /<td><em>本文方法<\/em><\/td>/);
  assert.match(parsed.tableHtml, /<td>2\.45<\/td>/);
  assert.match(parsed.tableHtml, /<td colspan="4">汇总行<\/td>/);

  // Markdown preview adapter works cleanly for PDF click popover
  const markdownView = formatTranslationForMarkdownDisplay(encoded);
  assert.match(markdownView, /表 1\. 性能对比。/);
  assert.match(markdownView, /\| 方法 \| 误差 \(10<sup>-3<\/sup>\) \| {2}\| 状态 \|/);
  assert.match(markdownView, /\* 最佳值加粗显示。/);
  assert.equal(formatTranslationForMarkdownDisplay('普通段落译文'), '普通段落译文');
});

test('serializeTranslatedTableCellHtml safely escapes math comparisons, balances inline tags, preserves <br>, and blocks XSS', () => {
  const mathCell = serializeTranslatedTableCellHtml('当 $a<b>c$ 且 $x<y$ 时');
  assert.equal(mathCell, '当 $a&lt;b&gt;c$ 且 $x&lt;y$ 时');
  const renderedMath = sanitizeAndRenderMineruTableHtml(`<table><tr><td>${mathCell}</td></tr></table>`);
  assert.ok(renderedMath.includes('class="katex"'));
  assert.equal(renderedMath.includes('<b>'), false);

  const unclosedTag = serializeTranslatedTableCellHtml('误差 (10<sup>-3) & **高** 精度\n第二行');
  assert.equal(unclosedTag, '误差 (10<sup>-3) &amp; <strong>高</strong> 精度<br>第二行</sup>');

  const xssCell = serializeTranslatedTableCellHtml('<script>alert(1)</script><img src=x onerror=alert(2)>安全文本');
  assert.equal(xssCell.includes('<script>'), false);
  assert.equal(xssCell.includes('<img'), false);
  assert.ok(xssCell.includes('安全文本'));
});

test('HTML cell scanner handles nested tables, <math> annotations, and malformed unclosed <td> cells', () => {
  const nestedHtml = `
    <table>
      <tr>
        <td>Outer header<td>Malformed sibling</tr>
      <tr>
        <td><table><tr><td>Inner label</td><td>12.3</td></tr></table></td>
        <td><math><semantics><mi>β</mi><annotation encoding="application/x-tex">\\beta^2</annotation></semantics></math> coefficient</td>
      </tr>
    </table>
  `;

  const payload = extractStructuredTableTranslationPayload({ tableHtml: nestedHtml });
  assert.ok(payload);
  assert.deepEqual(
    payload.slots.map((slot) => slot.text),
    ['Outer header', 'Malformed sibling', 'Inner label', '$\\beta^2$ coefficient'],
  );

  const translated = reconstructTranslatedTablePayload(
    payload,
    new Map([
      ['c0', '外层表头'],
      ['c1', '相邻单元格'],
      ['c2', '内层标签'],
      ['c3', '$\\beta^2$ 系数'],
    ]),
  );
  const parsed = parseTranslatedTablePayload(translated);
  assert.ok(parsed);
  assert.match(parsed.tableHtml, /<td>外层表头<td>相邻单元格<\/tr>/);
  assert.match(parsed.tableHtml, /<table><tr><td>内层标签<\/td><td>12\.3<\/td><\/tr><\/table>/);
  assert.match(parsed.tableHtml, /\$\\beta\^2\$ 系数/);
});

test('table scanner preserves comparison formulas, adjacent cells, and nested-table surrounding text', () => {
  const tableHtml = `<table><tr><td> $V_{flutter} < 1.15 * V_D$ based on FAR § 25.629[4]</td><td>Streamlined strut ( $1/6 < t/c < 1/3$ )</td><td>Extremely improbable $< 10^{-9}$ </td><td>$a<b$ mass</td><td>$C_d < C_{d0}$ $C_1 > C_{l0}$</td><td>$C_d < C_{d0}$ $C_1 > C_{l0}$ margin</td></tr><tr><td>Outer <table><tr><td>Inner</td></tr></table> After</td></tr></table>`;
  const payload = extractStructuredTableTranslationPayload({ tableHtml });
  assert.ok(payload);

  assert.deepEqual(payload.slots.map((slot) => slot.text), [
    '$V_{flutter} < 1.15 * V_D$ based on FAR § 25.629[4]',
    'Streamlined strut ( $1/6 < t/c < 1/3$ )',
    'Extremely improbable $< 10^{-9}$',
    '$a<b$ mass',
    '$C_d < C_{d0}$ $C_1 > C_{l0}$ margin',
    'Outer',
    'Inner',
    'After',
  ]);

  const translated = reconstructTranslatedTablePayload(
    payload,
    new Map(payload.slots.filter((slot) => slot.kind === 'cell').map((slot) => [slot.slotId, `译:${slot.text}`])),
  );
  const parsed = parseTranslatedTablePayload(translated);
  assert.ok(parsed);
  assert.match(parsed.tableHtml, /\$V_\{flutter\} &lt; 1\.15 \* V_D\$ based on FAR/);
  assert.match(parsed.tableHtml, /\$1\/6 &lt; t\/c &lt; 1\/3\$/);
  assert.match(parsed.tableHtml, /Extremely improbable \$&lt; 10\^{-9\}\$/);
  assert.match(parsed.tableHtml, /\$a&lt;b\$ mass/);
  assert.match(parsed.tableHtml, /<td>\$C_d < C_\{d0\}\$ \$C_1 > C_\{l0\}\$<\/td>/);
  assert.match(parsed.tableHtml, /\$C_d &lt; C_\{d0\}\$ \$C_1 &gt; C_\{l0\}\$ margin/);
  assert.match(parsed.tableHtml, /<td>译:Outer\s*<table><tr><td>译:Inner<\/td><\/tr><\/table>\s*译:After<\/td>/);
});

test('MathML without TeX annotation keeps a simple fraction separator', () => {
  const payload = extractStructuredTableTranslationPayload({
    tableHtml: '<table><tr><td><math><mfrac><mn>1</mn><mn>2</mn></mfrac></math> ratio</td></tr></table>',
  });
  assert.ok(payload);
  assert.equal(payload.slots[0]?.text, '$1/2$ ratio');
});

test('oversized 45-row table translates completely across sub-batches without 32-row truncation', async () => {
  const rows = Array.from(
    { length: 45 },
    (_, i) => `<tr><td>Parameter description ${i + 1}</td><td>${(i + 1) * 1.5}</td></tr>`,
  ).join('\n');
  const largeHtml = `<table><thead><tr><th>Parameter</th><th>Value</th></tr></thead><tbody>${rows}</tbody></table>`;

  const [tableBlock] = parseBlocks({
    type: 'table',
    content: {
      table_caption: [{ type: 'text', content: 'Table 2. Full 45-row design parameters.' }],
      html: largeHtml,
      table_footnote: [{ type: 'text', content: 'All values measured at sea level.' }],
    },
    bbox: [50, 50, 950, 900],
  });

  // No 32-line truncation even in Markdown export
  const markdownText = extractTranslatableMarkdownFromMineruBlock(tableBlock);
  assert.ok(markdownText.includes('Parameter description 45'));

  const input = buildBlockTranslationInput(tableBlock);
  assert.ok(input?.tablePayload);
  // 1 caption + 2 headers + 45 row labels + 1 footnote = 49 slots
  assert.equal(input.tablePayload.slots.length, 49);

  const batchSizes: number[] = [];
  const seenContexts: string[] = [];

  const result = await translateBlocksBestEffort({
    apiKey: 'test-key',
    baseUrl: 'https://api.example.test/v1',
    batchSize: 5,
    blocks: [input],
    concurrency: 1,
    model: 'demo-model',
    sourceLanguage: 'English',
    targetLanguage: 'Simplified Chinese',
    translateBatch: async (options) => {
      batchSizes.push(options.blocks.length);
      if (options.tableContext) {
        seenContexts.push(options.tableContext);
      }
      return options.blocks.map((slotBlock) => ({
        blockId: slotBlock.blockId,
        translatedText: `译:${slotBlock.text}`,
      }));
    },
  });

  assert.equal(result.failedBlocks.length, 0);
  assert.equal(result.translatedCount, 1);
  assert.deepEqual(batchSizes, [20, 20, 9]);
  assert.equal(seenContexts.length, 3);
  assert.ok(seenContexts.every((ctx) => ctx.includes('Table 2. Full 45-row design parameters.')));

  const parsed = parseTranslatedTablePayload(result.translations[tableBlock.blockId]);
  assert.ok(parsed);
  assert.equal(parsed.caption, '译:Table 2. Full 45-row design parameters.');
  assert.equal(parsed.footnote, '译:All values measured at sea level.');
  assert.ok(parsed.tableHtml.includes('<td>译:Parameter description 1</td><td>1.5</td>'));
  assert.ok(parsed.tableHtml.includes('<td>译:Parameter description 45</td><td>67.5</td>'));
});

test('chunkTranslationBlocks isolates structured tables and pure-numeric tables skip LLM calls', async () => {
  const [para1, htmlTable, pureNumericTable, para2] = parseBlocks(
    { type: 'paragraph', content: { paragraph_content: [{ type: 'text', content: 'First paragraph.' }] } },
    {
      type: 'table',
      content: {
        html: '<table><tr><th>Metric</th><th>Value</th></tr><tr><td>Accuracy</td><td>95.2%</td></tr></table>',
      },
    },
    {
      type: 'table',
      content: {
        html: '<table><tr><td>1.0</td><td>2.0</td></tr><tr><td>3.0</td><td>4.0</td></tr></table>',
      },
    },
    { type: 'paragraph', content: { paragraph_content: [{ type: 'text', content: 'Second paragraph.' }] } },
  );

  const inputs = [para1, htmlTable, pureNumericTable, para2]
    .map((block) => buildBlockTranslationInput(block))
    .filter((item): item is NonNullable<typeof item> => Boolean(item));

  const chunks = chunkTranslationBlocks(inputs, 5);
  assert.equal(chunks.length, 4);
  assert.equal(chunks[1].length, 1);
  assert.equal(chunks[1][0].blockId, htmlTable.blockId);
  assert.equal(chunks[2].length, 1);
  assert.equal(chunks[2][0].blockId, pureNumericTable.blockId);

  const calledIds: string[][] = [];
  const result = await translateBlocksBestEffort({
    apiKey: 'test-key',
    baseUrl: 'https://api.example.test/v1',
    batchSize: 5,
    blocks: inputs,
    concurrency: 1,
    model: 'demo-model',
    sourceLanguage: 'English',
    targetLanguage: 'Simplified Chinese',
    translateBatch: async (options) => {
      calledIds.push(options.blocks.map((b) => b.blockId));
      return options.blocks.map((b) => ({
        blockId: b.blockId,
        translatedText: `中:${b.text}`,
      }));
    },
  });

  assert.equal(result.failedBlocks.length, 0);
  assert.equal(result.translatedCount, 4);
  // Pure numeric table triggers 0 API calls
  assert.equal(calledIds.length, 3);
  const numericTranslated = parseTranslatedTablePayload(result.translations[pureNumericTable.blockId]);
  assert.ok(numericTranslated);
  assert.match(numericTranslated.tableHtml, /<td>1\.0<\/td><td>2\.0<\/td>/);
});

test('sourceHash invalidates legacy flattened table caches while preserving paragraph caches and new structured table caches', () => {
  const [paraBlock, tableBlock] = parseBlocks(
    { type: 'paragraph', content: { paragraph_content: [{ type: 'text', content: 'Unchanged prose.' }] } },
    {
      type: 'table',
      content: {
        table_caption: [{ type: 'text', content: 'Table 1. Results.' }],
        html: '<table><tr><th>Model</th><th>Score</th></tr><tr><td>Ours</td><td>99.1</td></tr></table>',
      },
    },
  );

  const oldFlattenedTableHash = hashTranslationSourceText(
    extractTranslatableMarkdownFromMineruBlock(tableBlock),
  );
  const currentParaHash = computeBlockTranslationSourceHash(paraBlock);
  const currentTableHash = computeBlockTranslationSourceHash(tableBlock);

  assert.notEqual(currentTableHash, oldFlattenedTableHash);

  const afterUpgrade = reconcileTranslations({
    translations: {
      [paraBlock.blockId]: '未变更正文。',
      [tableBlock.blockId]: '表 1. 结果。\n\n| 模型 | 分数 |\n| --- | --- |',
    },
    storedHashes: {
      [paraBlock.blockId]: currentParaHash,
      [tableBlock.blockId]: oldFlattenedTableHash,
    },
    currentHashes: {
      [paraBlock.blockId]: currentParaHash,
      [tableBlock.blockId]: currentTableHash,
    },
    knownBlockIds: new Set([paraBlock.blockId, tableBlock.blockId]),
  });

  assert.equal(afterUpgrade.translations[paraBlock.blockId], '未变更正文。');
  assert.equal(afterUpgrade.translations[tableBlock.blockId], undefined);

  // After retranslating with structured format, input.sourceHash === computeBlockTranslationSourceHash
  const tableInput = buildBlockTranslationInput(tableBlock);
  assert.ok(tableInput);
  assert.equal(tableInput.sourceHash, currentTableHash);
});

test('translationPrompt includes tableContext and concise table-cell preservation rules when provided', () => {
  const prompt = translationPrompt.buildBatchTranslationPrompt({
    sourceLanguage: 'English',
    targetLanguage: 'Simplified Chinese',
    paperTitle: 'Tiltrotor Aerodynamics',
    tableContext: 'Caption: Table 1. Hover performance ; Columns/headers: Method | Efficiency',
  });

  assert.match(prompt, /Table context/);
  assert.match(prompt, /Hover performance/);
  assert.match(prompt, /<sup>, <sub>, <strong>, <em>, <br>/);
});

test('TableContentComponent and MarkdownContentComponent render layout-preserving translated HTML and styled GFM tables', async () => {
  const { renderBlock } = await blockRendererBundle;
  const tableHtml = `
    <table>
      <thead>
        <tr>
          <th rowspan="2">Method</th>
          <th colspan="2">Error (10<sup>-3</sup>)</th>
        </tr>
        <tr>
          <th>C<sub>L</sub></th>
          <th>$\\alpha_{max}$</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td><strong>Ours</strong></td>
          <td>1.18</td>
          <td>0.05</td>
        </tr>
      </tbody>
    </table>
  `;

  const [tableBlock] = parseBlocks({
    type: 'table',
    content: {
      image_source: { path: 'images/table-1.jpg' },
      table_caption: [{ type: 'text', content: 'Table 1. Performance.' }],
      html: tableHtml,
      table_footnote: [{ type: 'text', content: '* Lower is better.' }],
    },
    bbox: [50, 50, 900, 400],
  });

  const payload = extractStructuredTableTranslationPayload({
    tableHtml,
    caption: 'Table 1. Performance.',
    footnote: '* Lower is better.',
  })!;
  const translatedString = reconstructTranslatedTablePayload(
    payload,
    new Map([
      ['caption', '表 1. 性能表现。'],
      ['c0', '方法'],
      ['c1', '误差 (10<sup>-3</sup>)'],
      ['c2', '本文方法'],
      ['footnote', '* 数值越低越好。'],
    ]),
  );

  const [renderable] = buildRenderableBlocks([tableBlock], 'C:/cache/paper/content_list_v2.json');
  const baseProps = {
    renderable,
    active: false,
    hovered: false,
    flashing: false,
    scale: 1,
    showBlockMeta: false,
    compactMode: false,
    onClick() {},
    registerRef() {},
  };

  // Pure translated mode preserves rowspan/colspan, KaTeX, .mineru-table-scroll, caption, footnote, and view toggle
  const translatedOnlyMarkup = renderBlock({
    ...baseProps,
    translatedText: translatedString,
    translationDisplayMode: 'translated',
  });
  assert.ok(translatedOnlyMarkup.includes('mineru-table-scroll'));
  assert.ok(translatedOnlyMarkup.includes('rowspan="2"'));
  assert.ok(translatedOnlyMarkup.includes('colspan="2"'));
  assert.ok(translatedOnlyMarkup.includes('表 1. 性能表现。'));
  assert.ok(translatedOnlyMarkup.includes('方法'));
  assert.ok(translatedOnlyMarkup.includes('<strong>本文方法</strong>'));
  assert.ok(translatedOnlyMarkup.includes('1.18'));
  assert.ok(translatedOnlyMarkup.includes('class="katex"'));
  assert.ok(translatedOnlyMarkup.includes('数值越低越好'));
  assert.ok(translatedOnlyMarkup.includes('原表截图'));
  assert.equal(translatedOnlyMarkup.includes('__paperquayTableTranslation'), false);

  // Bilingual mode renders both original and translated .mineru-table containers
  const bilingualMarkup = renderBlock({
    ...baseProps,
    translatedText: translatedString,
    translationDisplayMode: 'bilingual',
  });
  assert.equal((bilingualMarkup.match(/class="mineru-table-scroll/g) ?? []).length, 2);
  assert.ok(bilingualMarkup.includes('Table 1. Performance.'));
  assert.ok(bilingualMarkup.includes('表 1. 性能表现。'));
  assert.ok(bilingualMarkup.includes('<strong>Ours</strong>'));
  assert.ok(bilingualMarkup.includes('<strong>本文方法</strong>'));

  // GFM Markdown table override also renders inside .mineru-table-scroll + .mineru-table
  const markdownTableOverride = '| 模型 | 分数 |\n| --- | --- |\n| 本文 | 98.5 |';
  const markdownTableMarkup = renderBlock({
    ...baseProps,
    customOverrideMarkdown: markdownTableOverride,
    translationDisplayMode: 'original',
  });
  assert.ok(markdownTableMarkup.includes('mineru-table-scroll'));
  assert.ok(markdownTableMarkup.includes('<table>'));
  assert.ok(markdownTableMarkup.includes('98.5'));
});

test('structured table failure marks block failed for retry and abort stops remaining sub-batches', async () => {
  const rows = Array.from(
    { length: 30 },
    (_, i) => `<tr><td>Metric label ${i + 1}</td><td>${i}</td></tr>`,
  ).join('');
  const [tableBlock] = parseBlocks({
    type: 'table',
    content: { html: `<table><tbody>${rows}</tbody></table>` },
  });
  const input = buildBlockTranslationInput(tableBlock)!;

  // 1) Sub-batch 2 throws -> table block must be recorded in failedBlocks (never saved partially untranslated)
  let failAttempt = 0;
  const failedResult = await translateBlocksBestEffort({
    apiKey: 'test-key',
    baseUrl: 'https://api.example.test/v1',
    batchSize: 5,
    blocks: [input],
    concurrency: 1,
    model: 'demo-model',
    sourceLanguage: 'English',
    targetLanguage: 'Simplified Chinese',
    translateBatch: async (options) => {
      failAttempt += 1;
      if (failAttempt === 2) {
        throw new Error('HTTP 502 Bad Gateway');
      }
      return options.blocks.map((slot) => ({
        blockId: slot.blockId,
        translatedText: `译:${slot.text}`,
      }));
    },
  });
  assert.equal(failedResult.translatedCount, 0);
  assert.equal(failedResult.failedBlocks.length, 1);
  assert.equal(failedResult.failedBlocks[0]?.blockId, tableBlock.blockId);
  assert.match(failedResult.failureMessages[0] ?? '', /502/);

  // 2) Cancellation after first sub-batch stops before second sub-batch
  const abortController = new AbortController();
  let cancelCalls = 0;
  const cancelledResult = await translateBlocksBestEffort({
    apiKey: 'test-key',
    baseUrl: 'https://api.example.test/v1',
    batchSize: 5,
    blocks: [input],
    concurrency: 1,
    model: 'demo-model',
    signal: abortController.signal,
    sourceLanguage: 'English',
    targetLanguage: 'Simplified Chinese',
    translateBatch: async (options) => {
      cancelCalls += 1;
      abortController.abort();
      return options.blocks.map((slot) => ({
        blockId: slot.blockId,
        translatedText: `译:${slot.text}`,
      }));
    },
  });
  assert.equal(cancelledResult.cancelled, true);
  assert.equal(cancelCalls, 1);
  assert.equal(cancelledResult.translatedCount, 0);

  // 3) GFM Markdown table blocks (e.g. edited overrides) are also isolated from sibling prose blocks
  const gfmChunks = chunkTranslationBlocks(
    [
      { blockId: 'p1', text: 'Lead paragraph.' },
      { blockId: 't1', text: '| A | B |\n| --- | --- |\n| 1 | 2 |' },
      { blockId: 'p2', text: 'Trailing paragraph.' },
    ],
    5,
  );
  assert.deepEqual(
    gfmChunks.map((chunk) => chunk.map((b) => b.blockId)),
    [['p1'], ['t1'], ['p2']],
  );
});
