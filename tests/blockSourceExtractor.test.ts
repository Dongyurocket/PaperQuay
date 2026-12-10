import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import {
  DEFAULT_STRUCTURED_BLOCKS_MAX_CHARS,
  extractStructuredBlocksPayload,
} from '../src/features/blocks/blockSourceExtractor.ts';
import { encodeTranslatedTablePayload } from '../src/utils/tableTranslation.ts';
import type { PositionedMineruBlock } from '../src/types/reader.ts';

/** Execute the actual private callbacks without mounting the Electron reader. */
function loadBlockCallback<T>(fileName: string, name: string, dependencies: Record<string, unknown>): T {
  const url = new URL(`../src/features/blocks/${fileName}`, import.meta.url);
  const source = ts.createSourceFile(url.pathname, readFileSync(url, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let initializer = '';
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === name) {
      initializer = node.initializer!.getText(source);
    } else if (ts.isFunctionDeclaration(node) && node.name?.text === name) {
      initializer = node.getText(source);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  assert.ok(initializer, `${name} exists`);
  const code = ts.transpileModule(`return (${initializer});`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(...Object.keys(dependencies), code)(...Object.values(dependencies)) as T;
}

function block(id: string, type = 'paragraph', content: unknown = id, pageIndex = 2): PositionedMineruBlock {
  return { blockId: id, type, content, pageIndex, blockIndex: 0 };
}

test('unordered selections follow visible document order, ignoring duplicate and missing IDs', () => {
  const visibleBlocks = [block('a'), block('b'), block('c', 'paragraph', 'third', 3)];
  const payload = extractStructuredBlocksPayload({
    visibleBlocks, selectedBlockIds: ['c', 'a', 'c', 'not-visible'],
  });
  assert.deepEqual(payload.blockIds, ['a', 'c']);
  assert.equal(payload.text, 'a\n\nthird');
  assert.deepEqual(payload.pageRange, { startPage: 3, endPage: 4 });
  assert.equal(payload.selectedBlockCount, 2);
  assert.equal(payload.truncated, false);
  assert.equal(payload.totalChars, payload.text.length);
  const excerpt = payload.toSelectedExcerpt();
  assert.equal(excerpt.blockId, 'a');
  assert.equal(excerpt.source, 'blocks');
  assert.deepEqual(excerpt.structuredBlocks, payload.structuredBlocks);
  assert.deepEqual(excerpt.pageRange, payload.pageRange);
  assert.ok(excerpt.createdAt > 0);
});

test('explicit overrides and persisted text overrides take priority over raw block types', () => {
  const visibleBlocks = [
    block('eq', 'equation', 'x=1'),
    { ...block('persisted', 'table', { html: '<table></table>' }), textOverride: '**corrected**' },
  ];
  const payload = extractStructuredBlocksPayload({
    visibleBlocks, selectedBlockIds: ['eq', 'persisted'], blockOverrides: { eq: '$x=2$' },
  });
  assert.equal(payload.text, '$x=2$\n\n**corrected**');
});

test('equation, table, list, title, image and algorithm use their structured source', () => {
  const visibleBlocks = [
    block('eq', 'equation', { latex: '\\theta = \\frac{a}{b}' }),
    block('table', 'table', {
      table_caption: [{ type: 'text', content: 'Table 1' }],
      html: '<table><tr><th>Method</th><th>Score</th></tr><tr><td>Ours</td><td>12.4</td></tr></table>',
      table_footnote: [{ type: 'text', content: 'Measured at 300 K.' }],
    }),
    block('list', 'list', { list_items: [
      { item_content: [{ type: 'text', content: 'First step' }] },
      { item_content: [{ type: 'text', content: 'Second step' }] },
    ] }),
    block('title', 'title', { text: 'Method', level: 3 }),
    block('image', 'image', {
      image_source: { path: 'images/asset.png' },
      image_caption: [{ type: 'text', content: 'Figure 1: Model' }],
    }),
    block('algorithm', 'algorithm', {
      algorithm_caption: [{ type: 'text', content: 'Algorithm 1' }],
      algorithm_content: 'Input: $x$\n  for t = 1 to T\n    update $x_t$',
    }),
  ];
  const payload = extractStructuredBlocksPayload({
    visibleBlocks, selectedBlockIds: visibleBlocks.map((item) => item.blockId),
  });
  const texts = payload.structuredBlocks.map((item) => item.text);
  assert.equal(texts[0], '$$\n\\theta = \\frac{a}{b}\n$$');
  assert.match(texts[1], /^Table 1\n\n\| Method \| Score \|/);
  assert.match(texts[1], /\| Ours \| 12\.4 \|/);
  assert.match(texts[1], /Measured at 300 K\.$/);
  assert.match(texts[2], /[-*] First step\n[-*] Second step/);
  assert.equal(texts[3], '### Method');
  assert.equal(texts[4], 'Figure 1: Model');
  assert.doesNotMatch(payload.text, /images\/asset/);
  assert.equal(texts[5], 'Algorithm 1\n\n    Input: $x$\n      for t = 1 to T\n        update $x_t$');
  assert.equal(payload.formulaCount, 1);
  assert.equal(payload.tableCount, 1);
});

test('source extraction preserves paragraph Markdown and caps heading depth at four', () => {
  const payload = extractStructuredBlocksPayload({
    visibleBlocks: [block('title', 'title', { text: 'Deep heading', level: 6 }), block('p', 'paragraph', '**bold** with $x$')],
    selectedBlockIds: ['title', 'p'],
  });
  assert.equal(payload.text, '#### Deep heading\n\n**bold** with $x$');
});

test('empty source has no generated placeholder and uncaptioned algorithms preserve first-line indentation', () => {
  const payload = extractStructuredBlocksPayload({
    visibleBlocks: [block('empty', 'paragraph', {}), block('algorithm', 'algorithm', { algorithm_content: 'Input: x\n  update x' })],
    selectedBlockIds: ['empty', 'algorithm'],
  });
  assert.equal(payload.structuredBlocks[0].text, '');
  assert.equal(payload.text, '    Input: x\n      update x');
});

test('sectionPath contains current ordered ancestors and drops stale sibling headings', () => {
  const visibleBlocks = [
    block('h1', 'title', { text: '1. Introduction', level: 1 }),
    block('old', 'title', { text: '1.1 Earlier', level: 2 }),
    block('h2', 'title', { text: '2. Methods', level: 1 }),
    block('h3', 'title', { text: '2.1 Model', level: 2 }),
    block('p'),
    block('later', 'title', { text: '2.2 Later', level: 2 }),
  ];
  assert.deepEqual(extractStructuredBlocksPayload({
    visibleBlocks, selectedBlockIds: ['p'], blockOverrides: { h3: '## 2.1 Corrected model' },
  }).sectionPath, ['2. Methods', '2.1 Corrected model']);
  assert.deepEqual(extractStructuredBlocksPayload({
    visibleBlocks, selectedBlockIds: ['h2', 'p'],
  }).sectionPath, ['1. Introduction', '1.1 Earlier']);
});

test('original is default; translations win only on request, with original fallback for untranslated blocks', () => {
  const visibleBlocks = [block('a', 'paragraph', 'original'), block('b', 'equation', 'x=1')];
  const options = {
    visibleBlocks, selectedBlockIds: ['a', 'b'],
    blockOverrides: { a: 'edited', b: '$x=2$' }, translations: { a: '译文' },
  };
  assert.equal(extractStructuredBlocksPayload(options).text, 'edited\n\n$x=2$');
  assert.equal(extractStructuredBlocksPayload({ ...options, preferredSource: 'translated' }).text, '译文\n\n$x=2$');
});

test('structured table translation is formatted as Markdown rather than a JSON envelope', () => {
  const payload = extractStructuredBlocksPayload({
    visibleBlocks: [block('t', 'table', 'raw')],
    selectedBlockIds: ['t'],
    preferredSource: 'translated',
    blockOverrides: { t: 'edited original' },
    translations: { t: encodeTranslatedTablePayload({
      caption: '译文表格',
      tableHtml: '<table><tr><th>方法</th></tr><tr><td>本文</td></tr></table>',
      footnote: '译文表注',
    }) },
  });
  assert.match(payload.text, /^译文表格\n\n\| 方法 \|/);
  assert.match(payload.text, /译文表注$/);
  assert.doesNotMatch(payload.text, /tableHtml/);
});

test('page range is 1-based and location uses the first valid selected bbox with coordinate metadata', () => {
  const visibleBlocks = [
    { ...block('a'), bbox: [0, 0, 0, 0] as [number, number, number, number] },
    { ...block('b', 'paragraph', 'located', 3),
      bbox: [10, 20, 30, 40] as [number, number, number, number],
      bboxCoordinateSystem: 'pdf' as const, bboxPageSize: [600, 800] as [number, number] },
  ];
  const payload = extractStructuredBlocksPayload({ visibleBlocks, selectedBlockIds: ['b', 'a'] });
  assert.deepEqual(payload.pageRange, { startPage: 3, endPage: 4 });
  assert.deepEqual(payload.pdfLocation, { pageNumber: 4, bbox: [10, 20, 30, 40], bboxCoordinateSystem: 'pdf', bboxPageSize: [600, 800] });
  assert.deepEqual(payload.structuredBlocks.map((item) => item.hasBBox), [false, true]);
});

test('default extraction keeps 30 blocks and more than 25,000 characters intact', () => {
  const visibleBlocks = Array.from({ length: 30 }, (_, index) =>
    block(`b${index}`, 'paragraph', `block-${String(index).padStart(2, '0')}-${'x'.repeat(991)}`));
  const payload = extractStructuredBlocksPayload({
    visibleBlocks, selectedBlockIds: visibleBlocks.map((item) => item.blockId),
  });
  assert.equal(DEFAULT_STRUCTURED_BLOCKS_MAX_CHARS, 500_000);
  assert.equal(payload.selectedBlockCount, 30);
  assert.equal(payload.structuredBlocks.length, 30);
  assert.equal(payload.text.length, 30_000 + 29 * 2);
  assert.ok(payload.totalChars > 25_000);
  assert.equal(payload.totalChars, payload.text.length);
  assert.equal(payload.truncated, false);
  assert.equal(payload.truncatedReason, undefined);
  assert.deepEqual(payload.blockIds, visibleBlocks.map((item) => item.blockId));
});

test('explicit maxBlocks retains a truthful prefix and explicitly flags truncation', () => {
  const visibleBlocks = Array.from({ length: 16 }, (_, index) => block(`b${index}`));
  const payload = extractStructuredBlocksPayload({
    visibleBlocks,
    selectedBlockIds: visibleBlocks.map((item) => item.blockId),
    maxBlocks: 15,
  });
  assert.equal(payload.selectedBlockCount, 16);
  assert.equal(payload.structuredBlocks.length, 15);
  assert.equal(payload.truncatedReason, 'maxBlocks');
  assert.equal(payload.truncated, true);
  assert.equal(payload.totalChars, payload.text.length);
  assert.deepEqual(payload.toSelectedExcerpt().blockIds, visibleBlocks.slice(0, 15).map((item) => item.blockId));
});

test('explicit character limit includes separators and never slices a formula or table', () => {
  const first = block('a', 'paragraph', 'a'.repeat(11_990));
  const visibleBlocks = [first, block('b', 'equation', '\\theta=123456789')];
  const payload = extractStructuredBlocksPayload({
    visibleBlocks, selectedBlockIds: ['a', 'b'], maxChars: 12_000,
  });
  assert.equal(payload.text.length, 11_990);
  assert.equal(payload.totalChars, 11_990);
  assert.deepEqual(payload.blockIds, ['a']);
  assert.equal(payload.truncatedReason, 'maxChars');
  assert.equal(extractStructuredBlocksPayload({
    visibleBlocks: [block('exact', 'paragraph', 'a'.repeat(12_000))],
    selectedBlockIds: ['exact'],
    maxChars: 12_000,
  }).truncated, false);
  const oversized = extractStructuredBlocksPayload({
    visibleBlocks: [block('huge', 'paragraph', 'a'.repeat(12_001))],
    selectedBlockIds: ['huge'],
    maxChars: 12_000,
  });
  assert.equal(oversized.truncated, true);
  assert.equal(oversized.truncatedReason, 'maxChars');
  assert.equal(oversized.text, 'a'.repeat(12_000));
  assert.equal(oversized.totalChars, 12_000);
  assert.deepEqual(oversized.blockIds, ['huge']);
});

test('a single oversized first block keeps a formula-safe non-empty prefix', () => {
  const formulaText = `${'a'.repeat(100)}\n\n$$\nx+y\n$$\n\n${'b'.repeat(200)}`;
  const payload = extractStructuredBlocksPayload({
    visibleBlocks: [block('huge', 'paragraph', '')],
    selectedBlockIds: ['huge'],
    blockOverrides: { huge: formulaText },
    maxChars: 105,
  });
  assert.equal(payload.truncated, true);
  assert.equal(payload.truncatedReason, 'maxChars');
  assert.equal(payload.text, 'a'.repeat(100));
  assert.equal(payload.totalChars, 100);
  assert.deepEqual(payload.blockIds, ['huge']);
  assert.doesNotMatch(payload.text, /\$/);
});

test('custom limits, simultaneous limits, and empty selection are explicit', () => {
  const visibleBlocks = [block('a'), block('b'), block('c')];
  const payload = extractStructuredBlocksPayload({
    visibleBlocks, selectedBlockIds: ['a', 'b', 'c'], maxBlocks: 2, maxChars: 1,
  });
  assert.equal(payload.text, 'a');
  assert.equal(payload.totalChars, 1);
  assert.equal(payload.truncatedReason, 'maxBlocksAndChars');
  const blockLimited = extractStructuredBlocksPayload({
    visibleBlocks, selectedBlockIds: ['a', 'b', 'c'], maxBlocks: 2,
  });
  assert.equal(blockLimited.text, 'a\n\nb');
  assert.equal(blockLimited.truncatedReason, 'maxBlocks');
  const empty = extractStructuredBlocksPayload({ visibleBlocks, selectedBlockIds: [] });
  assert.equal(empty.text, '');
  assert.equal(empty.totalChars, 0);
  assert.equal(empty.pageRange, undefined);
  assert.equal(empty.pdfLocation, undefined);
  assert.equal(empty.truncated, false);
});

test('actual selection callback preserves normal clicks and selects Ctrl/Cmd, toggles and Shift ranges beyond a viewport', () => {
  const visibleBlocks = Array.from({ length: 30 }, (_, index) => block(`b${index}`, 'paragraph', `${index}`, Math.floor(index / 5)));
  const selectionStateRef = { current: { multiSelectMode: false, lastSelectedAnchorId: null as string | null, visibleBlocks } };
  let ids = new Set<string>();
  const dependencies = {
    selectionStateRef,
    useCallback: (callback: unknown) => callback,
    setMultiSelectMode: (value: boolean) => { selectionStateRef.current.multiSelectMode = value; },
    setSelectedBlockIds: (update: (current: Set<string>) => Set<string>) => { ids = update(ids); },
    setLastSelectedAnchorId: (value: string) => { selectionStateRef.current.lastSelectedAnchorId = value; },
  };
  const select = loadBlockCallback<(
    selected: PositionedMineruBlock, event: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; preventDefault(): void },
  ) => boolean>('BlockViewer.tsx', 'handleMultiSelectBlock', dependencies);
  const event = (keys: object = {}) => ({ ctrlKey: false, metaKey: false, shiftKey: false, preventDefault() {}, ...keys });
  assert.equal(select(visibleBlocks[0], event()), false);
  assert.equal(ids.size, 0);
  assert.equal(select(visibleBlocks[1], event({ ctrlKey: true })), true);
  assert.equal(selectionStateRef.current.multiSelectMode, true);
  assert.deepEqual([...ids], ['b1']);
  select(visibleBlocks[3], event({ metaKey: true }));
  assert.equal(selectionStateRef.current.lastSelectedAnchorId, 'b3');
  select(visibleBlocks[25], event({ shiftKey: true }));
  assert.equal(ids.size, 24);
  assert.ok(ids.has('b25'));
  assert.ok(ids.has('b15'), 'range includes unmounted middle blocks using visibleBlocks');
  select(visibleBlocks[15], event());
  assert.equal(ids.has('b15'), false);
  assert.equal(selectionStateRef.current.lastSelectedAnchorId, 'b15');
  select(visibleBlocks[1], event({ shiftKey: true }));
  assert.equal(ids.has('b15'), true);
  assert.equal(ids.has('b2'), true);
  assert.equal(ids.has('b0'), false);
  const payload = extractStructuredBlocksPayload({ visibleBlocks, selectedBlockIds: ids, maxBlocks: 30 });
  assert.deepEqual(payload.blockIds, visibleBlocks.slice(1, 26).map((item) => item.blockId));
});

test('block capture selects image bodies before previews and leaves controls and dragged content untouched', () => {
  let selected = 0;
  let stopped = 0;
  let selecting = true;
  const select = loadBlockCallback<(event: object) => void>('blockViewerContent.tsx', 'handleMultiSelectClick', {
    block: block('image', 'image'),
    pointerStartRef: { current: { x: 1, y: 1 } },
    clickTimerRef: { current: null },
    onMultiSelectBlock: () => { selected += 1; return selecting; },
    window: { clearTimeout() {} },
  });
  const event = {
    target: { closest: () => null }, clientX: 1, clientY: 1,
    stopPropagation: () => { stopped += 1; },
  };
  select({ ...event, clientX: 30 });
  assert.equal(selected, 0);
  select({ ...event, target: { closest: () => ({ tagName: 'BUTTON' }) } });
  assert.equal(selected, 0);
  select(event);
  assert.equal(selected, 1);
  assert.equal(stopped, 1);
  selecting = false;
  select(event);
  assert.equal(stopped, 1, 'normal body/image click still reaches its existing handler');
});

test('BlockItem memo compares selection scalars and stable callbacks without invalidating unchanged items', () => {
  const equals = loadBlockCallback<(previous: object, next: object) => boolean>('blockViewerContent.tsx', 'areBlockItemPropsEqual', {});
  const previous = { renderable: {}, multiSelectMode: true, selectedOrder: null, onMultiSelectBlock: () => true };
  assert.equal(equals(previous, { ...previous }), true);
  assert.equal(equals(previous, { ...previous, selectedOrder: 1 }), false);
  assert.equal(equals(previous, { ...previous, multiSelectMode: false }), false);
  assert.equal(equals(previous, { ...previous, onMultiSelectBlock: () => true }), false);
});
