import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

import { buildRenderableBlocks } from '../src/services/mineru.ts';
import { assessMineruParseQuality } from '../src/features/reader/parseQuality.ts';
import type { MineruPage, PositionedMineruBlock } from '../src/types/reader.ts';

test.after(stopEsbuild);

const require = createRequire(import.meta.url);

function makeBlock(index: number, overrides: Partial<PositionedMineruBlock> = {}): PositionedMineruBlock {
  return {
    blockId: `page-1-block-${index + 1}`,
    pageIndex: Math.floor(index / 10),
    blockIndex: index,
    type: 'paragraph',
    bbox: [100, 100 + index * 10, 500, 120 + index * 10],
    content: { text: `Paragraph number ${index + 1} with stable content.` },
    ...overrides,
  };
}

test('buildRenderableBlocks preserves object identity across sliding windows and isolates by mineruPath', () => {
  const blocks = Array.from({ length: 20 }, (_, index) => makeBlock(index, {
    type: index === 3 ? 'image' : 'paragraph',
    content: index === 3
      ? { image_source: { path: 'images/fig1.png' }, image_caption: [{ type: 'text', content: 'Figure 1' }] }
      : { text: `Block ${index + 1}` },
  }));

  const pathA = 'C:/cache/paper-a/content_list.json';
  const pathB = 'C:/cache/paper-b/content_list.json';

  const window1 = buildRenderableBlocks(blocks.slice(0, 10), pathA);
  const window2 = buildRenderableBlocks(blocks.slice(1, 11), pathA);
  const window3 = buildRenderableBlocks(blocks.slice(2, 12), pathA);

  for (let i = 0; i < 9; i += 1) {
    assert.equal(window2[i], window1[i + 1], `block ${i + 1} must retain === identity across scroll`);
  }
  for (let i = 0; i < 9; i += 1) {
    assert.equal(window3[i], window2[i + 1], `block ${i + 2} must retain === identity across second scroll`);
  }

  // Different mineruPath produces distinct asset-bound renderable objects without breaking pathA cache.
  const imgA = window1[3];
  const imgB = buildRenderableBlocks([blocks[3]], pathB)[0];
  assert.notEqual(imgA, imgB);
  assert.notEqual(imgA.assetPath, imgB.assetPath);
  assert.equal(buildRenderableBlocks([blocks[3]], pathA)[0], imgA);

  // Cloud paths normalize to the same asset-less cache key as undefined.
  const cloud1 = buildRenderableBlocks([blocks[0]], 'cloud:paper.pdf:batch-1')[0];
  const cloud2 = buildRenderableBlocks([blocks[0]], undefined)[0];
  assert.equal(cloud1, cloud2);
});

test('sliding window render count with memoized BlockItem causes 0 re-renders on unchanged items', async () => {
  const React = require('react');
  const { createRoot } = require('react-dom/client');
  const { act } = React;

  // Load real areBlockItemPropsEqual from blockViewerContent.tsx.
  const bundle = await build({
    bundle: true,
    entryPoints: ['src/features/blocks/blockViewerContent.tsx'],
    format: 'cjs',
    platform: 'node',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', 'lucide-react', 'katex'],
    plugins: [{
      name: 'stub-block-content-deps',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /\.css$|pdfBlockCrop|assets|uiLanguage/ }, (args) => ({
          path: args.path,
          namespace: 'stub',
        }));
        pluginBuild.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
          if (args.path.endsWith('.css')) {
            return { contents: '', loader: 'js' };
          }
          if (args.path.includes('uiLanguage')) {
            return { contents: 'export const useLocaleText = () => (zh) => zh;', loader: 'js' };
          }
          if (args.path.includes('assets')) {
            return { contents: 'export const loadMineruAssetDataUrl = async () => "";', loader: 'js' };
          }
          return {
            contents: 'export const usePdfBlockCrop = () => ({ dataUrl: null, loading: false, error: null });',
            loader: 'js',
          };
        });
      },
    }],
  });
  const mod = { exports: {} as { areBlockItemPropsEqual: (prev: object, next: object) => boolean } };
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, mod, mod.exports);
  const { areBlockItemPropsEqual } = mod.exports;
  assert.equal(typeof areBlockItemPropsEqual, 'function');

  const dom = new JSDOM('<!doctype html><div id="root"></div>');
  test.after(() => dom.window.close());
  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  let root: ReturnType<typeof createRoot>;
  try {
    const renderCounts = new Map<string, number>();
    const TrackedBlockItem = React.memo(function TrackedBlockItem(props: { renderable: { block: PositionedMineruBlock } }) {
      const id = props.renderable.block.blockId;
      renderCounts.set(id, (renderCounts.get(id) ?? 0) + 1);
      return React.createElement('div', { 'data-block-id': id }, id);
    }, areBlockItemPropsEqual);

    const allBlocks = Array.from({ length: 15 }, (_, index) => makeBlock(index));
    const mineruPath = 'C:/cache/test/content_list.json';
    const stableClick = () => {};
    const stableRegister = () => {};
    const stableMultiSelect = () => false;

    function WindowHarness({ start, end }: { start: number; end: number }) {
      const renderables = buildRenderableBlocks(allBlocks.slice(start, end), mineruPath);
      return React.createElement(
        'div',
        null,
        renderables.map((renderable) => React.createElement(TrackedBlockItem, {
          key: renderable.block.blockId,
          renderable,
          active: false,
          hovered: false,
          flashing: false,
          multiSelectMode: false,
          selectedOrder: null,
          onMultiSelectBlock: stableMultiSelect,
          scale: 1,
          showBlockMeta: false,
          compactMode: false,
          readerFontFamily: 'sans',
          translatedText: undefined,
          translationDisplayMode: 'original',
          customOverrideMarkdown: undefined,
          onClick: stableClick,
          registerRef: stableRegister,
        })),
      );
    }

    const container = dom.window.document.getElementById('root')!;
    root = createRoot(container);

    await act(async () => {
      root.render(React.createElement(WindowHarness, { start: 0, end: 8 }));
    });
    for (let i = 0; i < 8; i += 1) {
      assert.equal(renderCounts.get(allBlocks[i].blockId), 1);
    }

    // Slide window by 1 block (0..8 -> 1..9): blocks 1..7 must have 0 extra renders, block 8 mounts once.
    await act(async () => {
      root.render(React.createElement(WindowHarness, { start: 1, end: 9 }));
    });
    for (let i = 1; i < 8; i += 1) {
      assert.equal(
        renderCounts.get(allBlocks[i].blockId),
        1,
        `existing block ${allBlocks[i].blockId} must not re-render on window slide`,
      );
    }
    assert.equal(renderCounts.get(allBlocks[8].blockId), 1, 'newly entered block mounts exactly once');
  } finally {
    try {
      await act(async () => root?.unmount());
    } finally {
      Object.assign(globalThis, prevGlobals);
    }
  }
});

test('BlockViewer drag selection shrinks back, unlocks on pointercancel/blur, coalesces rAF, and skips original-mode translation recomputes', async () => {
  const React = require('react');
  const { createRoot } = require('react-dom/client');
  const { act } = React;

  let extractPayloadCalls = 0;
  let collectSelectedBlockIdsCalls = 0;

  const bundle = await build({
    bundle: true,
    entryPoints: ['src/features/blocks/BlockViewer.tsx'],
    format: 'cjs',
    platform: 'node',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', 'lucide-react', 'katex'],
    plugins: [{
      name: 'instrument-block-viewer',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /blockViewerContent|blockSourceExtractor|blockSelectionSerializer|uiLanguage|pdfBlockCrop|blockReparse$|confirmHost|toast|assets|MultiBlockSelectionBar|BlockReparseModal|ParseEditsDialog/ }, (args) => {
          if (args.path.endsWith('blockSourceExtractor') || args.path.endsWith('blockSelectionSerializer')) {
            return { path: path.resolve(path.dirname(args.importer), `${args.path}.ts`), namespace: 'instrumented' };
          }
          return { path: args.path, namespace: 'stub' };
        });
        pluginBuild.onLoad({ filter: /.*/, namespace: 'instrumented' }, (args) => {
          const source = readFileSync(args.path, 'utf8');
          if (args.path.endsWith('blockSourceExtractor.ts')) {
            return {
              contents: source.replace(
                'export function extractStructuredBlocksPayload(',
                'export function extractStructuredBlocksPayload(options: StructuredBlocksPayloadOptions): StructuredBlocksPayload { (globalThis as any).__pqTestCounters.extractPayloadCalls += 1; return _extractStructuredBlocksPayload(options); }\nfunction _extractStructuredBlocksPayload(',
              ),
              loader: 'ts',
              resolveDir: path.dirname(args.path),
            };
          }
          return {
            contents: source.replace(
              'export function collectSelectedBlockIds(',
              'export function collectSelectedBlockIds(range: Range, container: HTMLElement): string[] { (globalThis as any).__pqTestCounters.collectSelectedBlockIdsCalls += 1; return _collectSelectedBlockIds(range, container); }\nfunction _collectSelectedBlockIds(',
            ),
            loader: 'ts',
            resolveDir: path.dirname(args.path),
          };
        });
        pluginBuild.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
          if (args.path.includes('blockViewerContent')) {
            return {
              contents: `
                import React from 'react';
                export const BlockItem = React.memo(function BlockItem({ renderable, registerRef }) {
                  return React.createElement(
                    'div',
                    { ref: (el) => registerRef(renderable.block.blockId, el), 'data-block-id': renderable.block.blockId },
                    renderable.plainText,
                  );
                });
              `,
              loader: 'js',
            };
          }
          if (args.path.includes('uiLanguage')) return { contents: 'const l = (zh) => zh; export const useLocaleText = () => l;', loader: 'js' };
          if (args.path.includes('pdfBlockCrop')) return { contents: 'export const DEFAULT_AI_CROP_QUALITY = 0.9; export const getPdfBlockCropDataUrl = async () => null; export const getPdfPageBlockCropDataUrls = async () => new Map();', loader: 'js' };
          if (args.path.includes('blockReparse')) return { contents: 'export const getAvailableReparseModelPresets = async () => []; export const reparseBlockWithAi = async () => ({ reparsedText: "" });', loader: 'js' };
          if (args.path.includes('confirmHost')) return { contents: 'export const confirmAction = async () => true;', loader: 'js' };
          if (args.path.includes('toast')) return { contents: 'export const toast = Object.assign(() => {}, { error() {} });', loader: 'js' };
          if (args.path.includes('assets')) return { contents: 'export const loadMineruAssetDataUrl = async () => "";', loader: 'js' };
          if (args.path.includes('MultiBlockSelectionBar')) return { contents: 'export const MultiBlockSelectionBar = () => null;', loader: 'js' };
          if (args.path.includes('BlockReparseModal')) return { contents: 'export const BlockReparseModal = () => null;', loader: 'js' };
          if (args.path.includes('ParseEditsDialog')) return { contents: 'export const ParseEditsDialog = () => null;', loader: 'js' };
          return { contents: 'export default {};', loader: 'js' };
        });
      },
    }],
  });

  const mod = { exports: {} as { default: unknown } };
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, mod, mod.exports);
  const BlockViewer = mod.exports.default;

  const dom = new JSDOM('<!doctype html><div id="root"></div>', { pretendToBeVisual: true });
  test.after(() => dom.window.close());
  const rafQueue: Array<{ id: number; cb: FrameRequestCallback }> = [];
  let nextRafId = 1;
  dom.window.requestAnimationFrame = (cb: FrameRequestCallback) => {
    const id = nextRafId++;
    rafQueue.push({ id, cb });
    return id;
  };
  dom.window.cancelAnimationFrame = (id: number) => {
    const idx = rafQueue.findIndex((entry) => entry.id === id);
    if (idx >= 0) rafQueue.splice(idx, 1);
  };
  const flushRaf = async () => {
    const batch = rafQueue.splice(0, rafQueue.length);
    await act(async () => {
      for (const entry of batch) entry.cb(16);
    });
  };

  class StubResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    HTMLDivElement: globalThis.HTMLDivElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    Event: globalThis.Event,
    MouseEvent: globalThis.MouseEvent,
    ResizeObserver: globalThis.ResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
    __pqTestCounters: (globalThis as Record<string, unknown>).__pqTestCounters,
  };
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLDivElement: dom.window.HTMLDivElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    ResizeObserver: StubResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
    __pqTestCounters: {
      get extractPayloadCalls() { return extractPayloadCalls; },
      set extractPayloadCalls(v: number) { extractPayloadCalls = v; },
      get collectSelectedBlockIdsCalls() { return collectSelectedBlockIdsCalls; },
      set collectSelectedBlockIdsCalls(v: number) { collectSelectedBlockIdsCalls = v; },
    },
  });

  let root: ReturnType<typeof createRoot>;
  try {
    // Create 80 blocks so virtual window only mounts a subset around scrollTop.
    const blocks = Array.from({ length: 80 }, (_, index) => makeBlock(index, {
      content: { text: `Block ${index + 1} `.repeat(15) },
    }));
    const emptyBlockReparse = {
      edits: {},
      editCount: 0,
      staleCount: 0,
      hiddenBlockIds: new Set<string>(),
      overrides: {},
      storageReady: true,
      storageError: '',
      saveOverride: async () => {},
      restoreBlock: async () => {},
      restoreAll: async () => {},
      deleteBlock: async () => {},
    };
    const stableOnBlockClick = () => {};
    const stableOnTextSelect = () => {};

    const container = dom.window.document.getElementById('root')!;
    root = createRoot(container);

    const renderViewer = async (translations: Record<string, string> = {}) => {
      await act(async () => {
        root.render(React.createElement(BlockViewer, {
          blocks,
          mineruPath: 'C:/cache/test/content_list.json',
          translations,
          translationDisplayMode: 'original',
          translationLanguageLabel: '中文',
          activeBlockId: null,
          hoveredBlockId: null,
          scrollSignal: 0,
          compactMode: false,
          showBlockMeta: false,
          smoothScroll: false,
          active: true,
          onBlockClick: stableOnBlockClick,
          onTextSelect: stableOnTextSelect,
          blockReparse: emptyBlockReparse,
        }));
      });
    };

    await renderViewer({});
    const scroller = container.querySelector<HTMLElement>('[data-block-viewer-scroll]')!;
    Object.defineProperty(scroller, 'clientHeight', { value: 400, configurable: true });
    scroller.scrollTop = 0;
    await act(async () => {
      scroller.dispatchEvent(new dom.window.Event('scroll'));
    });
    await flushRaf();

    // 1. Streaming translations in original mode must NOT recompute multiSelectPayload!
    const callsBeforeStreaming = extractPayloadCalls;
    await renderViewer({ 'page-1-block-1': '译文 1' });
    await renderViewer({ 'page-1-block-1': '译文 1', 'page-1-block-2': '译文 2' });
    assert.equal(
      extractPayloadCalls,
      callsBeforeStreaming,
      'multiSelectPayload must not recompute during streaming translations in original mode',
    );

    // 2. Drag selection shrinking back:
    // Scroll down to block ~30 so block 1 is scrolled far above viewport when unpinned.
    const getMountedIds = () =>
      (Array.from(container.querySelectorAll('[data-block-id]')) as HTMLElement[]).map((el) => el.dataset.blockId!);

    const firstBlockEl = container.querySelector<HTMLElement>('[data-block-id="page-1-block-1"]')!;
    assert.ok(firstBlockEl, 'block 1 mounted at top');

    // Start pointer drag at block 1 (pointerdown followed by mousedown must not double-lock/reset).
    await act(async () => {
      firstBlockEl.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true, button: 0 }));
      firstBlockEl.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, button: 0 }));
    });

    // Select blocks 1..12 via Selection API, firing 5 rapid selectionchange events -> coalesced into 1 rAF!
    const block12El = container.querySelector<HTMLElement>('[data-block-id="page-1-block-12"]')!;
    assert.ok(block12El, 'block 12 mounted in initial window');
    const selection = dom.window.getSelection()!;
    const attachRangeMocks = (range: Range) => {
      range.intersectsNode = (node: Node) => {
        const startPos = range.startContainer.compareDocumentPosition(node);
        const endPos = range.endContainer.compareDocumentPosition(node);
        const afterOrContainsStart = node === range.startContainer
          || Boolean(startPos & dom.window.Node.DOCUMENT_POSITION_FOLLOWING)
          || Boolean(startPos & dom.window.Node.DOCUMENT_POSITION_CONTAINS);
        const beforeOrContainsEnd = node === range.endContainer
          || Boolean(endPos & dom.window.Node.DOCUMENT_POSITION_PRECEDING)
          || Boolean(endPos & dom.window.Node.DOCUMENT_POSITION_CONTAINS);
        return afterOrContainsStart && beforeOrContainsEnd;
      };
      range.getBoundingClientRect = () => ({
        left: 10,
        top: 20,
        width: 100,
        height: 30,
        right: 110,
        bottom: 50,
        x: 10,
        y: 20,
        toJSON() { return {}; },
      });
      const originalCloneRange = range.cloneRange.bind(range);
      range.cloneRange = () => attachRangeMocks(originalCloneRange());
      return range;
    };
    const setDomRange = (startEl: HTMLElement, endEl: HTMLElement) => {
      const range = attachRangeMocks(dom.window.document.createRange());
      range.setStart(startEl.firstChild!, 0);
      range.setEnd(endEl.firstChild!, endEl.firstChild!.textContent!.length);
      selection.removeAllRanges();
      selection.addRange(range);
    };

    setDomRange(firstBlockEl, block12El);
    collectSelectedBlockIdsCalls = 0;
    await act(async () => {
      for (let burst = 0; burst < 5; burst += 1) {
        dom.window.document.dispatchEvent(new dom.window.Event('selectionchange'));
      }
    });
    assert.equal(collectSelectedBlockIdsCalls, 0, 'selectionchange must be deferred to rAF');
    await flushRaf();
    assert.equal(collectSelectedBlockIdsCalls, 1, '5 burst selectionchange events must coalesce into 1 rAF scan');
    await flushRaf(); // flush listWindowUpdate rAF

    // Scroll far down (to around block 30) while still selecting blocks 1..12 -> block 1 stays pinned.
    scroller.scrollTop = 3000;
    await act(async () => {
      scroller.dispatchEvent(new dom.window.Event('scroll'));
    });
    await flushRaf();
    const mountedAfterScroll = getMountedIds();
    assert.ok(
      mountedAfterScroll.includes('page-1-block-1'),
      `anchor block 1 stays pinned while selected (mounted: ${mountedAfterScroll.slice(0, 5).join(',')}..${mountedAfterScroll.slice(-3).join(',')}, len=${mountedAfterScroll.length})`,
    );
    assert.ok(mountedAfterScroll.includes('page-1-block-12'), 'block 12 stays pinned while selected');

    // Scroll to 3600, then cancel previous drag cleanly via pointercancel -> verify unlock & unpin!
    scroller.scrollTop = 3600;
    await act(async () => {
      scroller.dispatchEvent(new dom.window.Event('scroll'));
    });
    await flushRaf();

    selection.removeAllRanges();
    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.Event('pointercancel', { bubbles: true }));
    });
    await flushRaf();
    assert.equal(
      getMountedIds().includes('page-1-block-1'),
      false,
      'pointercancel must unlock isPointerSelectingRef and unpin collapsed block 1',
    );

    // Pick live mounted blocks around scrollTop=3600 to test drag shrink-back and window blur unlock.
    const mountedAt3600 = getMountedIds();
    const startIdx = Number(mountedAt3600[2].split('-').at(-1)) - 1;
    const farEl = container.querySelector<HTMLElement>(`[data-block-id="${mountedAt3600[mountedAt3600.length - 1]}"]`)!;
    const startEl = container.querySelector<HTMLElement>(`[data-block-id="${mountedAt3600[2]}"]`)!;
    const nearEl = container.querySelector<HTMLElement>(`[data-block-id="${mountedAt3600[3]}"]`)!;
    const farId = farEl.dataset.blockId!;

    await act(async () => {
      startEl.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true, button: 0 }));
    });
    setDomRange(startEl, farEl);
    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.Event('selectionchange'));
    });
    await flushRaf();
    await flushRaf();

    // Now scroll UP to 0 so viewport no longer covers farId, while startEl..farEl is selected:
    scroller.scrollTop = 0;
    await act(async () => {
      scroller.dispatchEvent(new dom.window.Event('scroll'));
    });
    await flushRaf();
    assert.ok(getMountedIds().includes(farId), `far block ${farId} stays pinned while selected`);

    // Drag BACKWARD to nearEl (shrinking live selection from startEl..farEl down to startEl..nearEl)!
    setDomRange(startEl, nearEl);
    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.Event('selectionchange'));
    });
    await flushRaf();
    await flushRaf();
    assert.equal(
      getMountedIds().includes(farId),
      false,
      `shrinking selection back from ${farId} to ${nearEl.dataset.blockId} must unpin ${farId} instead of keeping monotonic max`,
    );

    // Commit selection on pointerup and verify getScopedSelectionPayload only scans collectSelectedBlockIds ONCE
    // (via serializeBlockSelectionRange, with no redundant second scan).
    collectSelectedBlockIdsCalls = 0;
    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.MouseEvent('pointerup', { bubbles: true, button: 0 }));
      await new Promise((resolve) => setTimeout(resolve, 65));
    });
    await flushRaf();
    assert.equal(
      collectSelectedBlockIdsCalls,
      1,
      'getScopedSelectionPayload must reuse serializeBlockSelectionRange blockIds without a redundant second scan',
    );

    // Start another drag, collapse selection, and trigger window blur (without mouseup/pointerup) -> must unlock and unpin!
    const currentMounted = getMountedIds();
    const blurAnchorId = currentMounted[currentMounted.length - 1];
    const blurAnchorEl = container.querySelector<HTMLElement>(`[data-block-id="${blurAnchorId}"]`)!;
    await act(async () => {
      blurAnchorEl.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true, button: 0 }));
    });
    setDomRange(startEl, blurAnchorEl);
    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.Event('selectionchange'));
    });
    await flushRaf();
    await flushRaf();
    selection.removeAllRanges();
    await act(async () => {
      dom.window.dispatchEvent(new dom.window.Event('blur'));
    });
    await flushRaf();
    assert.equal(
      getMountedIds().includes(`page-1-block-${startIdx + 1}`),
      false,
      'window blur must unlock isPointerSelectingRef and unpin collapsed anchor block',
    );
  } finally {
    try {
      await act(async () => root?.unmount());
    } finally {
      Object.assign(globalThis, prevGlobals);
    }
  }
});

test('assessMineruParseQuality uses zero matchAll allocations, stays accurate on mixed Unicode, and handles 200k chars swiftly', () => {
  const source = readFileSync(path.resolve('src/features/reader/parseQuality.ts'), 'utf8');
  assert.equal(source.includes('.matchAll('), false, 'parseQuality.ts must not use matchAll array expansion');

  // Accuracy check across ASCII, CJK, surrogate math symbols, PUA, UCS-2 Hangul truncation, exotic CMap, and f-drop.
  const mixedPages: MineruPage[] = [[
    {
      type: 'paragraph',
      content: {
        text: 'Aeroelastic rotor analysis 中文文本 𝛼𝛽 𝑥 \uFFFD \uF020 \uE123 휂 \u0D80\u0900\u1200 diferent eficiency tradeof.',
      },
    },
    {
      type: 'page_footer',
      content: { text: 'ignored decoration \uFFFD \uE123 diferent' },
    },
  ]];
  const summary = assessMineruParseQuality(mixedPages, { pdfjsRecoveredSlots: 5 });
  assert.equal(summary.fffdRaw, 1);
  assert.equal(summary.fffdRemaining, 1);
  assert.equal(summary.fffdBlocks, 1);
  assert.equal(summary.puaRaw, 2);
  assert.equal(summary.puaRemaining, 1, '\\uF020 normalizes to space while \\uE123 remains PUA');
  assert.equal(summary.ucs2TruncFixed, 1);
  assert.equal(summary.exoticCmapCount, 3);
  assert.equal(summary.fDropCount, 3);
  assert.equal(summary.pdfjsRecoveredSlots, 5);

  // When Latin/CJK ratio < 70%, exoticCmapCount must be 0.
  const nonLatinSummary = assessMineruParseQuality([[
    { type: 'paragraph', content: { text: '\u0915\u0916\u0917\u0918\u0919\u091A ab' } },
  ]]);
  assert.equal(nonLatinSummary.exoticCmapCount, 0);

  // 200k-character benchmark stays fast and exact.
  const chunk = 'High-resolution aeroelastic rotor optimization results with diferent efficiency metrics. ';
  const largeText = `${chunk.repeat(2400)}\uFFFD `;
  assert.ok(largeText.length > 200_000);
  const largePages: MineruPage[] = [[{ type: 'paragraph', content: { text: largeText } }]];
  const startedAt = performance.now();
  const largeSummary = assessMineruParseQuality(largePages);
  const elapsedMs = performance.now() - startedAt;
  assert.equal(largeSummary.fffdRemaining, 1);
  assert.equal(largeSummary.fDropCount, 2400);
  assert.ok(elapsedMs < 500, `200k-char parseQuality took ${elapsedMs.toFixed(1)}ms, expected < 500ms`);
});

test('repairMineruPagesWithPdfJs cleans up pages in finally, suppresses post-abort patches, and prevents timeout unhandled rejections', async () => {
  const bundle = await build({
    bundle: true,
    entryPoints: ['src/features/reader/pdfjsBlockRepair.ts'],
    format: 'esm',
    platform: 'node',
    write: false,
    logLevel: 'silent',
    plugins: [{
      name: 'stub-pdfjs-dist',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^pdfjs-dist$/ }, (args) => ({ path: args.path, namespace: 'stub' }));
        pluginBuild.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: 'export function getDocument() { throw new Error("not used"); }',
          loader: 'js',
        }));
      },
    }],
  });
  const mod = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text, 'utf8').toString('base64')}`) as typeof import('../src/features/reader/pdfjsBlockRepair.ts');

  // 1. page.cleanup() runs on both success and thrown getTextContent, and listener fires on completion.
  const cleanedPages: number[] = [];
  const notifiedPatches: number[] = [];
  const unsubscribe = mod.subscribePdfjsRepairPatchApplied((patch) => {
    notifiedPatches.push(patch.stats.recoveredSlots);
  });
  try {
    const pages: MineruPage[] = [
      [{ type: 'paragraph', bbox: [0, 0, 1000, 1000], content: { text: 'left \uFFFD right' } }],
      [{ type: 'paragraph', bbox: [0, 0, 1000, 1000], content: { text: 'other \uFFFD text' } }],
    ];
    const mockDoc = {
      async getPage(pageNumber: number) {
        return {
          getViewport: () => ({ width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] }),
          async getTextContent() {
            if (pageNumber === 2) throw new Error('corrupt stream');
            return { items: [{ str: 'left 𝑐 right', transform: [12, 0, 0, 12, 100, 700], width: 80, hasEOL: false }] };
          },
          cleanup() {
            cleanedPages.push(pageNumber);
          },
        };
      },
    };
    const patch = await mod.repairMineruPagesWithPdfJs({
      pages,
      pdfDocument: mockDoc as never,
      sourceSignature: 'sig-1',
      pdfFingerprint: 'fp-1',
    });
    assert.ok(patch);
    assert.equal(patch.stats.recoveredSlots, 1);
    assert.deepEqual(cleanedPages, [1, 2], 'page.cleanup() must run for every loaded page including errors');
    assert.deepEqual(notifiedPatches, [1], 'completion listener must be notified');

    // 2. Cancellation mid-run must NOT emit partial patches or invoke onPatchUpdate/listeners.
    const abortController = new AbortController();
    let patchUpdatesAfterAbort = 0;
    const abortCleaned: number[] = [];
    const abortPages: MineruPage[] = [
      [{ type: 'paragraph', bbox: [0, 0, 1000, 1000], content: { text: 'left \uFFFD right' } }],
      [{ type: 'paragraph', bbox: [0, 0, 1000, 1000], content: { text: 'second \uFFFD text' } }],
    ];
    const abortDoc = {
      async getPage(pageNumber: number) {
        return {
          getViewport: () => ({ width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] }),
          async getTextContent() {
            if (pageNumber === 2) {
              abortController.abort();
            }
            return { items: [{ str: 'left 𝑐 right', transform: [12, 0, 0, 12, 100, 700], width: 80, hasEOL: false }] };
          },
          cleanup() {
            abortCleaned.push(pageNumber);
          },
        };
      },
    };
    const abortedResult = await mod.repairMineruPagesWithPdfJs({
      pages: abortPages,
      pdfDocument: abortDoc as never,
      sourceSignature: 'sig-abort',
      pdfFingerprint: 'fp-abort',
      signal: abortController.signal,
      onPatchUpdate: () => {
        patchUpdatesAfterAbort += 1;
      },
    });
    assert.equal(abortedResult, null, 'aborted repair must return null instead of a partial patch');
    assert.equal(patchUpdatesAfterAbort, 0, 'aborted repair must not emit partial patches');
    assert.deepEqual(abortCleaned, [1, 2]);
    assert.deepEqual(notifiedPatches, [1], 'aborted repair must not notify patch listeners');

    // 3. Timed-out slow page whose losing promise later rejects must NOT cause unhandledRejection.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      let rejectSlowPage!: (err: Error) => void;
      const slowDoc = {
        async getPage() {
          return {
            getViewport: () => ({ width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] }),
            getTextContent: () => new Promise<never>((_resolve, reject) => {
              rejectSlowPage = reject;
            }),
            cleanup() {},
          };
        },
      };
      const timedOut = await mod.repairMineruPagesWithPdfJs({
        pages: [[{ type: 'paragraph', bbox: [0, 0, 1000, 1000], content: { text: 'left \uFFFD right' } }]],
        pdfDocument: slowDoc as never,
        sourceSignature: 'sig-timeout',
        pdfFingerprint: 'fp-timeout',
        perPageTimeoutMs: 15,
      });
      assert.equal(timedOut, null);
      rejectSlowPage(new Error('late failure after timeout'));
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(unhandled.length, 0, 'losing Promise.race task rejection must be safely caught');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  } finally {
    unsubscribe();
  }
});

test('getPdfBlockCropDataUrl always calls page.cleanup() and zeroes offscreen canvas dimensions on success and error', async () => {
  let renderShouldThrow = false;
  let contextShouldBeNull = false;
  let pageCleanupCalls = 0;
  const createdCanvases: Array<{ width: number; height: number }> = [];

  const bundle = await build({
    bundle: true,
    entryPoints: ['src/features/pdf/pdfBlockCrop.ts'],
    format: 'esm',
    platform: 'node',
    write: false,
    logLevel: 'silent',
    plugins: [{
      name: 'stub-pdf-crop-runtime',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^pdfjs-dist(\/.*)?$|^react$/ }, (args) => ({
          path: args.path,
          namespace: 'stub',
        }));
        pluginBuild.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
          if (args.path.includes('?url')) return { contents: 'export default "";', loader: 'js' };
          if (args.path === 'react') {
            return { contents: 'export function useEffect() {} export function useState(v) { return [v, () => {}]; }', loader: 'js' };
          }
          return {
            contents: `
              export const GlobalWorkerOptions = {};
              export function getDocument() {
                return {
                  promise: Promise.resolve({
                    numPages: 2,
                    async getPage() {
                      return {
                        getViewport: ({ scale }) => ({ width: 600 * scale, height: 800 * scale }),
                        render: () => ({
                          promise: globalThis.__pqCropTest.renderShouldThrow
                            ? Promise.reject(new Error('render aborted'))
                            : Promise.resolve(),
                        }),
                        cleanup() {
                          globalThis.__pqCropTest.pageCleanupCalls += 1;
                        },
                      };
                    },
                    destroy() {},
                  }),
                  destroy() {},
                };
              }
            `,
            loader: 'js',
          };
        });
      },
    }],
  });

  const mod = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text, 'utf8').toString('base64')}`) as typeof import('../src/features/pdf/pdfBlockCrop.ts');

  const prevDocument = globalThis.document;
  const prevHook = (globalThis as Record<string, unknown>).__pqCropTest;
  const prevConsoleError = console.error;
  console.error = () => {};
  (globalThis as Record<string, unknown>).__pqCropTest = {
    get renderShouldThrow() { return renderShouldThrow; },
    get pageCleanupCalls() { return pageCleanupCalls; },
    set pageCleanupCalls(v: number) { pageCleanupCalls = v; },
  };
  globalThis.document = {
    createElement(tag: string) {
      assert.equal(tag, 'canvas');
      const canvas = {
        width: 0,
        height: 0,
        getContext() {
          if (contextShouldBeNull) return null;
          return { fillStyle: '', fillRect() {} };
        },
        toDataURL() {
          assert.ok(canvas.width > 0 && canvas.height > 0, 'canvas dimensions must be set during render');
          return 'data:image/png;base64,QUJD';
        },
      };
      createdCanvases.push(canvas);
      return canvas;
    },
  } as unknown as Document;

  try {
    const source = { kind: 'local-path' as const, path: 'C:/docs/sample.pdf' };

    // Case 1: Success path zeroes canvas & calls page.cleanup().
    const url = await mod.getPdfBlockCropDataUrl(source, makeBlock(0));
    assert.equal(url, 'data:image/png;base64,QUJD');
    assert.equal(pageCleanupCalls, 1);
    assert.equal(createdCanvases[0].width, 0);
    assert.equal(createdCanvases[0].height, 0);

    // Case 2: Missing 2D context zeroes canvas & calls page.cleanup().
    contextShouldBeNull = true;
    const noCtxUrl = await mod.getPdfBlockCropDataUrl(source, makeBlock(1));
    assert.equal(noCtxUrl, null);
    assert.equal(pageCleanupCalls, 2);
    assert.equal(createdCanvases[1].width, 0);
    assert.equal(createdCanvases[1].height, 0);
    contextShouldBeNull = false;

    // Case 3: Render error zeroes canvas & calls page.cleanup().
    renderShouldThrow = true;
    const errorUrl = await mod.getPdfBlockCropDataUrl(source, makeBlock(2));
    assert.equal(errorUrl, null);
    assert.equal(pageCleanupCalls, 3);
    assert.equal(createdCanvases[2].width, 0);
    assert.equal(createdCanvases[2].height, 0);

    mod.clearPdfBlockCropCache();
  } finally {
    console.error = prevConsoleError;
    globalThis.document = prevDocument;
    (globalThis as Record<string, unknown>).__pqCropTest = prevHook;
  }
});

test('ReaderWorkspace refreshes pdfjsRecoveredSlots in-session when background PDF.js repair finishes', async () => {
  const React = require('react');
  const { createRoot } = require('react-dom/client');
  const { act } = React;

  let currentRepairState: unknown = {
    sourceSignature: 'sig-1',
    pdfFingerprint: 'fp-1',
    patch: null,
  };
  const observedRecoveredSlots: number[] = [];

  const bundle = await build({
    bundle: true,
    stdin: {
      contents: `
        export { default as ReaderWorkspace } from './src/features/reader/ReaderWorkspace.tsx';
        export { repairMineruPagesWithPdfJs } from './src/features/reader/pdfjsBlockRepair.ts';
      `,
      resolveDir: process.cwd(),
      loader: 'ts',
    },
    format: 'cjs',
    platform: 'node',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', 'lucide-react', 'katex'],
    plugins: [{
      name: 'stub-reader-workspace-children',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^pdfjs-dist$|BlockViewer$|PdfViewer$|TranslatedPdfPane$|readerWorkspaceOverview$|readerWorkspaceHeader$|MineruReparseDialog$|readerWorkspaceOverlays$|services\/desktop$|uiLanguage$|ui\/commands$/ }, (args) => ({
          path: args.path,
          namespace: 'stub',
        }));
        pluginBuild.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
          if (args.path === 'pdfjs-dist') return { contents: 'export function getDocument() { throw new Error("unused"); }', loader: 'js' };
          if (args.path.endsWith('BlockViewer')) {
            return {
              contents: `
                import React from 'react';
                export default function BlockViewer(props) {
                  globalThis.__pqWorkspaceTest.onRecoveredSlots(props.pdfjsRecoveredSlots ?? 0);
                  return React.createElement('div', { 'data-recovered-slots': String(props.pdfjsRecoveredSlots ?? 0) });
                }
              `,
              loader: 'js',
            };
          }
          if (args.path.endsWith('services/desktop')) {
            return {
              contents: `
                export const readLocalTextFileIfExists = async () => null;
                export const readMineruRepairPatch = async () => globalThis.__pqWorkspaceTest.getRepairState();
                export const generateRagDocumentOverview = async () => null;
                export const listenRagOverviewProgress = async () => () => {};
                export const pauseRagDocumentOverview = async () => ({ paused: false });
              `,
              loader: 'js',
            };
          }
          if (args.path.endsWith('uiLanguage')) return { contents: 'export const useLocaleText = () => (zh) => zh;', loader: 'js' };
          if (args.path.endsWith('ui/commands')) return { contents: 'export const registerCommands = () => () => {};', loader: 'js' };
          if (args.path.endsWith('readerWorkspaceOverlays')) return { contents: 'export const FloatingAssistantPanel = () => null; export const SelectionQuickActions = () => null;', loader: 'js' };
          if (args.path.endsWith('readerWorkspaceOverview')) return { contents: 'export const ReaderWorkspaceOverview = () => null;', loader: 'js' };
          if (args.path.endsWith('readerWorkspaceHeader')) return { contents: 'export const ReaderWorkspaceHeader = () => null;', loader: 'js' };
          if (args.path.endsWith('MineruReparseDialog')) return { contents: 'export const MineruReparseDialog = () => null;', loader: 'js' };
          return { contents: 'export default function Stub() { return null; }', loader: 'js' };
        });
      },
    }],
  });

  const mod = {
    exports: {} as {
      ReaderWorkspace: unknown;
      repairMineruPagesWithPdfJs: typeof import('../src/features/reader/pdfjsBlockRepair.ts').repairMineruPagesWithPdfJs;
    },
  };
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, mod, mod.exports);

  const dom = new JSDOM('<!doctype html><div id="root"></div>');
  test.after(() => dom.window.close());
  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
    __pqWorkspaceTest: (globalThis as Record<string, unknown>).__pqWorkspaceTest,
  };
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
    __pqWorkspaceTest: {
      getRepairState: () => currentRepairState,
      onRecoveredSlots: (value: number) => observedRecoveredSlots.push(value),
    },
  });

  let root: ReturnType<typeof createRoot>;
  try {
    const container = dom.window.document.getElementById('root')!;
    root = createRoot(container);
    const noop = () => {};
    const props = {
      active: true,
      currentDocument: {
        workspaceId: 'ws-1',
        itemKey: 'paper-1',
        title: 'Test Paper',
        source: 'native-library',
      },
      mineruCacheDir: 'C:/cache',
      autoLoadSiblingJson: false,
      selectedSectionTitle: '',
      currentPdfName: 'test.pdf',
      currentJsonName: 'content_list.json',
      mineruPath: 'C:/cache/paper-1/content_list.json',
      translatedCount: 0,
      translationProgressCompleted: 0,
      translationProgressTotal: 0,
      workspaceStage: 'reading',
      onStageChange: noop,
      readingViewMode: 'dual-pane',
      onReadingViewModeChange: noop,
      loading: false,
      translating: false,
      translationCancelling: false,
      error: '',
      statusMessage: '',
      activeBlockSummary: '',
      currentPdfVariantLabel: '',
      canOpenOriginalPdf: false,
      onOpenOriginalPdf: noop,
      currentPdfPath: 'C:/docs/test.pdf',
      availablePdfOptions: [],
      onCurrentPdfPathChange: noop,
      pdfAnnotationSaveDirectory: '',
      originalPdfPath: 'C:/docs/test.pdf',
      pdfSource: { kind: 'local-path', path: 'C:/docs/test.pdf' },
      pdfData: null,
      pdfScrollPosition: null,
      pdfReadingHeatmap: null,
      onPdfScrollPositionChange: noop,
      onPdfReadingHeatmapChange: noop,
      blocks: [makeBlock(0)],
      translations: {},
      blockReparse: {
        edits: {},
        editCount: 0,
        staleCount: 0,
        hiddenBlockIds: new Set<string>(),
        overrides: {},
        storageReady: true,
        storageError: '',
        saveOverride: async () => {},
        restoreBlock: async () => {},
        restoreAll: async () => {},
        deleteBlock: async () => {},
      },
      translationDisplayMode: 'original',
      translationLanguageLabel: '中文',
      activeBlockId: null,
      hoveredBlockId: null,
      activePdfHighlight: null,
      pdfHighlightSignal: 0,
      blockScrollSignal: 0,
      layoutRef: { current: null },
      leftPaneWidthRatio: 0.5,
      isDraggingSplitter: false,
      onStartSplitResize: noop,
      compactMode: false,
      showBlockMeta: false,
      readerFontFamily: 'sans',
      onReaderFontFamilyChange: noop,
      hidePageDecorations: false,
      smoothScroll: false,
      onOpenMineruJson: noop,
      onCloudParse: noop,
      onForceReparse: noop,
      onTranslateDocument: noop,
      onCancelTranslateDocument: noop,
      onOpenPreferences: noop,
      onBlockSelectFromPdf: noop,
      onBlockHoverFromPdf: noop,
      onBlockClick: noop,
      onTranslationDisplayModeChange: noop,
      onTextSelect: noop,
      annotations: [],
      selectedAnnotationId: null,
      onSelectAnnotation: noop,
      onCreateAnnotation: noop,
      onUpdateAnnotation: noop,
      onDeleteAnnotation: noop,
      onLocateAnnotation: noop,
      notes: [],
      paperNotes: [],
      activeNoteId: null,
      onOpenNote: noop,
      onCreateNote: noop,
      qaSessions: [],
      qaGlobalSessions: [],
      activeQaSession: null,
      currentPaperWorkspaceId: 'ws-1',
      selectedQaSessionId: null,
      qaMessages: [],
      qaInput: '',
      qaLoading: false,
      qaError: '',
      selectedExcerpt: null,
      qaAttachments: [],
      qaModelPresets: [],
      selectedQaPresetId: '',
      qaRagEnabled: false,
      qaRetrievalMode: 'adaptive',
      qaScopeMode: 'current',
      qaScopePaperIds: [],
      qaScopePaperOptions: [],
      qaScopeCategories: [],
      qaQuickTemplates: [],
      chatFocusSignal: 0,
      qaAnswerRenderMode: 'markdown',
      qaReasoningEffort: 'medium',
      screenshotLoading: false,
      assistantDetached: true,
      onQaInputChange: noop,
      onQaSubmit: noop,
      onQaStop: noop,
      onQaPresetChange: noop,
      onQaRagEnabledChange: noop,
      onQaRetrievalModeChange: noop,
      onQaScopeChange: noop,
      onQaAnswerRenderModeChange: noop,
      onQaReasoningEffortChange: noop,
      onQaSessionCreate: noop,
      onQaSessionSelect: noop,
      onQaSessionRename: noop,
      onQaSessionDelete: noop,
      onQaSearchSessions: async () => [],
      onQaRefreshSessions: noop,
      onQaExportSessionMarkdown: noop,
      onQaSaveSessionAsNote: noop,
      onQaRegenerateMessage: noop,
      onQaCopyMessage: noop,
      onQaCaptureScreenshot: noop,
      onQaRemoveAttachment: noop,
      onQaClearExcerpt: noop,
      onQaCitationClick: noop,
      onQaInsertQuickTemplate: noop,
      onToggleAssistantDetached: noop,
      onTranslateSelectedExcerpt: noop,
      onAskSelectedExcerptInQa: noop,
      onAddSelectedExcerptToNote: noop,
      onDistillSelectedExcerpt: noop,
      onClearSelectedExcerpt: noop,
      selectedExcerptTranslation: '',
      selectedExcerptTranslating: false,
      selectedExcerptError: '',
      summary: null,
      summaryLoading: false,
      summaryError: '',
      summaryCacheLoading: false,
      onGenerateSummary: noop,
      zoteroRelatedNotes: [],
      zoteroRelatedNotesLoading: false,
      zoteroRelatedNotesError: '',
      onRefreshZoteroNotes: noop,
      uiLanguage: 'zh-CN',
    };

    await act(async () => {
      root.render(React.createElement(mod.exports.ReaderWorkspace, props));
    });
    await act(async () => {
      await Promise.resolve();
    });
    assert.equal(
      container.querySelector('[data-recovered-slots]')?.getAttribute('data-recovered-slots'),
      '0',
      'initial banner count starts at 0 before background repair finishes',
    );

    // Simulate background PDF.js repair finishing and persisting a matching patch.
    await act(async () => {
      const mockDoc = {
        async getPage() {
          return {
            getViewport: () => ({ width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] }),
            async getTextContent() {
              return { items: [{ str: 'left 𝑐 right and also 𝛽 done', transform: [12, 0, 0, 12, 100, 700], width: 120, hasEOL: false }] };
            },
            cleanup() {},
          };
        },
      };
      await mod.exports.repairMineruPagesWithPdfJs({
        pages: [[{
          type: 'paragraph',
          bbox: [0, 0, 1000, 1000],
          content: { text: 'left \uFFFD right and also \uFFFD done' },
        }]],
        pdfDocument: mockDoc as never,
        sourceSignature: 'sig-1',
        pdfFingerprint: 'fp-1',
        onPatchUpdate: async (patch) => {
          currentRepairState = {
            sourceSignature: 'sig-1',
            pdfFingerprint: 'fp-1',
            patch,
          };
        },
      });
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    assert.equal(
      container.querySelector('[data-recovered-slots]')?.getAttribute('data-recovered-slots'),
      '2',
      'ReaderWorkspace must immediately refresh pdfjsRecoveredSlots in-session when background repair completes',
    );
    assert.ok(observedRecoveredSlots.includes(2));
  } finally {
    try {
      await act(async () => root?.unmount());
    } finally {
      Object.assign(globalThis, prevGlobals);
    }
  }
});
