import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';

import {
  DEFAULT_MAX_PINNED_SELECTION_SPAN,
  expandVirtualWindowForSelection,
  resolvePageBlockIds,
  resolveSectionBlockIds,
} from '../src/features/blocks/blockViewerWindow.ts';
import { getScopedSelectionPayload } from '../src/features/pdf/pdfPageDomUtils.ts';
import type { VirtualWindow } from '../src/utils/virtualWindow.ts';

function sizedFixture(itemCount: number, startIndex: number, endIndex: number) {
  const sizes = Array.from({ length: itemCount }, (_, index) => 10 + (index % 5));
  const totalSize = sizes.reduce((total, size) => total + size, 0);
  const getItemSize = (index: number) => sizes[index] ?? 0;
  const paddingStart = sizes.slice(0, startIndex).reduce((total, size) => total + size, 0);
  const renderedSize = sizes.slice(startIndex, endIndex).reduce((total, size) => total + size, 0);
  const window: VirtualWindow = {
    startIndex,
    endIndex,
    paddingStart,
    paddingEnd: totalSize - paddingStart - renderedSize,
    totalSize,
  };

  return { window, getItemSize, itemCount, totalSize, sizes };
}

function assertWindowConservesTotal(
  window: VirtualWindow,
  getItemSize: (index: number) => number,
  totalSize: number,
) {
  const paddingStart = Array.from(
    { length: window.startIndex },
    (_, index) => getItemSize(index),
  ).reduce((total, size) => total + size, 0);
  const renderedSize = Array.from(
    { length: window.endIndex - window.startIndex },
    (_, offset) => getItemSize(window.startIndex + offset),
  ).reduce((total, size) => total + size, 0);

  assert.equal(window.totalSize, totalSize);
  assert.equal(window.paddingStart, paddingStart);
  assert.equal(window.paddingEnd, totalSize - paddingStart - renderedSize);
  assert.equal(window.paddingStart + renderedSize + window.paddingEnd, totalSize);
}

test('selection expansion pins an anchor more than 30 blocks away without moving the viewport', () => {
  const fixture = sizedFixture(100, 45, 55);
  const result = expandVirtualWindowForSelection({
    window: fixture.window,
    itemCount: fixture.itemCount,
    getItemSize: fixture.getItemSize,
    anchorRange: { minIndex: 5, maxIndex: 6 },
  });

  assert.equal(result.spanCapped, false);
  assert.equal(result.window.startIndex, 3);
  assert.equal(result.window.endIndex, 55);
  assert.equal(result.window.paddingStart, fixture.sizes.slice(0, 3).reduce((a, b) => a + b, 0));
  assertWindowConservesTotal(result.window, fixture.getItemSize, fixture.totalSize);
  assert.equal(DEFAULT_MAX_PINNED_SELECTION_SPAN, 120);
});

test('selection expansion caps the far side while keeping the viewport and exact padding', () => {
  const fixture = sizedFixture(100, 45, 55);
  const result = expandVirtualWindowForSelection({
    window: fixture.window,
    itemCount: fixture.itemCount,
    getItemSize: fixture.getItemSize,
    anchorRange: { minIndex: 5, maxIndex: 6 },
    maxPinnedSpan: 30,
  });

  assert.equal(result.spanCapped, true);
  assert.equal(result.window.endIndex - result.window.startIndex, 30);
  assert.equal(result.window.startIndex, 25);
  assert.equal(result.window.endIndex, 55);
  assert.ok(result.window.startIndex <= 45 && result.window.endIndex >= 55);
  assertWindowConservesTotal(result.window, fixture.getItemSize, fixture.totalSize);
});

test('selection expansion trims the lower far side when the anchor is below the viewport', () => {
  const fixture = sizedFixture(100, 10, 20);
  const result = expandVirtualWindowForSelection({
    window: fixture.window,
    itemCount: fixture.itemCount,
    getItemSize: fixture.getItemSize,
    anchorRange: { minIndex: 60, maxIndex: 61 },
    maxPinnedSpan: 30,
  });

  assert.equal(result.spanCapped, true);
  assert.equal(result.window.startIndex, 10);
  assert.equal(result.window.endIndex, 40);
  assert.ok(result.window.startIndex <= 10 && result.window.endIndex >= 20);
  assertWindowConservesTotal(result.window, fixture.getItemSize, fixture.totalSize);
});

test('a null anchor range returns the original window unchanged', () => {
  const fixture = sizedFixture(100, 20, 30);
  const result = expandVirtualWindowForSelection({
    window: fixture.window,
    itemCount: fixture.itemCount,
    getItemSize: fixture.getItemSize,
    anchorRange: null,
  });

  assert.equal(result.window, fixture.window);
  assert.equal(result.spanCapped, false);
});

test('section selection includes nested headings and stops at the next sibling or higher heading', () => {
  const levels = new Map([
    ['h1', 1],
    ['h2', 2],
    ['h3', 3],
    ['h2b', 2],
    ['h1b', 1],
  ]);
  const blocks = [
    { blockId: 'h1', type: 'title' },
    { blockId: 'p1', type: 'paragraph' },
    { blockId: 'h2', type: 'title' },
    { blockId: 'p2', type: 'paragraph' },
    { blockId: 'h3', type: 'title' },
    { blockId: 'p3', type: 'paragraph' },
    { blockId: 'h2b', type: 'title' },
    { blockId: 'p4', type: 'paragraph' },
    { blockId: 'h1b', type: 'title' },
    { blockId: 'end', type: 'paragraph' },
  ];
  const getHeadingLevel = (block: { blockId: string }) => levels.get(block.blockId) ?? 2;

  assert.deepEqual(
    resolveSectionBlockIds(blocks, 'h1', getHeadingLevel),
    ['h1', 'p1', 'h2', 'p2', 'h3', 'p3', 'h2b', 'p4'],
  );
  assert.deepEqual(
    resolveSectionBlockIds(blocks, 'h2', getHeadingLevel),
    ['h2', 'p2', 'h3', 'p3'],
  );
  assert.deepEqual(
    resolveSectionBlockIds(blocks, 'h1b', getHeadingLevel),
    ['h1b', 'end'],
  );
  assert.deepEqual(resolveSectionBlockIds(blocks, 'p1', getHeadingLevel), []);
  assert.deepEqual(resolveSectionBlockIds(blocks, 'missing', getHeadingLevel), []);
});

test('page selection returns only matching blocks in document order', () => {
  const blocks = [
    { blockId: 'a', pageIndex: 0 },
    { blockId: 'b', pageIndex: 1 },
    { blockId: 'c', pageIndex: 0 },
    { blockId: 'd', pageIndex: 2 },
    { blockId: 'e', pageIndex: 1 },
  ];

  assert.deepEqual(resolvePageBlockIds(blocks, 0), ['a', 'c']);
  assert.deepEqual(resolvePageBlockIds(blocks, 1), ['b', 'e']);
  assert.deepEqual(resolvePageBlockIds(blocks, 3), []);
});

type BrowserGlobals = {
  window?: Window & typeof globalThis;
  document?: Document;
  HTMLElement?: typeof HTMLElement;
  HTMLDivElement?: typeof HTMLDivElement;
  Element?: typeof Element;
  Node?: typeof Node;
  DOMRect?: typeof DOMRect;
};

function getSelectionPayloadForPages(html: string) {
  const dom = new JSDOM(`<!doctype html><div id="pdf-container">${html}</div>`);
  test.after(() => dom.window.close());
  const previous: BrowserGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    HTMLDivElement: globalThis.HTMLDivElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    DOMRect: globalThis.DOMRect,
  };

  Object.assign(globalThis, {
    window: dom.window as unknown as Window & typeof globalThis,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLDivElement: dom.window.HTMLDivElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    DOMRect: dom.window.DOMRect,
  });

  try {
    const container = dom.window.document.querySelector<HTMLElement>('#pdf-container')!;
    const textLayers = Array.from(container.querySelectorAll('.textLayer')) as HTMLElement[];
    const pageTexts = textLayers
      .filter((layer) => layer.textContent?.trim())
      .map((layer) => layer.firstChild!);
    const range = dom.window.document.createRange();
    range.setStart(pageTexts[0], 1);
    range.setEnd(pageTexts[pageTexts.length - 1], Math.max(1, pageTexts[pageTexts.length - 1].textContent?.length ?? 1));
    Object.defineProperty(range, 'getBoundingClientRect', {
      value: () => ({ left: 10, top: 20, width: 100, height: 40, right: 110, bottom: 60 }),
    });
    Object.defineProperty(range, 'getClientRects', { value: () => [] });
    const selection = dom.window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);

    return getScopedSelectionPayload(container);
  } finally {
    Object.assign(globalThis, previous);
  }
}

test('cross-page PDF selection flags a spanned page with no rendered text layer', () => {
  const emptyLayerPayload = getSelectionPayloadForPages(
    '<div class="page" data-page-number="1"><div class="textLayer">Page one text</div></div>'
    + '<div class="page" data-page-number="2"><div class="textLayer"></div></div>'
    + '<div class="page" data-page-number="3"><div class="textLayer">Page three text</div></div>',
  );
  const missingPagePayload = getSelectionPayloadForPages(
    '<div class="page" data-page-number="1"><div class="textLayer">Page one text</div></div>'
    + '<div class="page" data-page-number="3"><div class="textLayer">Page three text</div></div>',
  );

  assert.ok(emptyLayerPayload);
  assert.equal(emptyLayerPayload!.incompleteCrossPageTextLayer, true);
  assert.ok(missingPagePayload);
  assert.equal(missingPagePayload!.incompleteCrossPageTextLayer, true);
});

test('cross-page PDF selection does not flag pages whose text layers are all rendered', () => {
  const payload = getSelectionPayloadForPages(
    '<div class="page" data-page-number="1"><div class="textLayer">Page one text</div></div>'
    + '<div class="page" data-page-number="2"><div class="textLayer">Page two text</div></div>'
    + '<div class="page" data-page-number="3"><div class="textLayer">Page three text</div></div>',
  );

  assert.ok(payload);
  assert.equal(payload!.incompleteCrossPageTextLayer, undefined);
});
