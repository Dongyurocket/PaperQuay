import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

import { buildRenderableBlocks } from '../src/services/mineru.ts';

test.after(stopEsbuild);

const require = createRequire(import.meta.url);

async function loadBlockViewer() {
  const bundle = await build({
    bundle: true,
    entryPoints: ['src/features/blocks/BlockViewer.tsx'],
    format: 'cjs',
    platform: 'node',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', 'lucide-react', 'katex'],
    plugins: [{
      name: 'block-pane-resize-fixtures',
      setup(pluginBuild) {
        const stubs = new Set([
          'blockViewerContent',
          'blockSourceExtractor',
          'blockSelectionSerializer',
          'uiLanguage',
          'pdfBlockCrop',
          'blockReparse',
          'confirmHost',
          'toast',
          'assets',
          'MultiBlockSelectionBar',
          'BlockReparseModal',
          'ParseEditsDialog',
        ]);
        pluginBuild.onResolve({ filter: /.*/ }, (args) => {
          if (!args.importer) return undefined;
          const name = args.path.replace(/\.(?:tsx?|jsx?)$/, '').split('/').at(-1) ?? '';
          return stubs.has(name) ? { path: name, namespace: 'stub' } : undefined;
        });
        pluginBuild.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
          if (args.path === 'blockViewerContent') {
            return {
              loader: 'js',
              contents: `
                import React from 'react';
                export const BlockItem = React.memo(function BlockItem({ renderable, registerRef }) {
                  const id = renderable.block.blockId;
                  const setRef = React.useCallback((element) => registerRef(id, element), [id, registerRef]);
                  return React.createElement(
                    'div',
                    { ref: setRef, 'data-block-id': id },
                    renderable.plainText,
                  );
                });
              `,
            };
          }
          if (args.path === 'blockSelectionSerializer') {
            return {
              loader: 'js',
              contents: `
                export function collectSelectedBlockIds(range, container) {
                  return Array.from(container.querySelectorAll('[data-block-id]'))
                    .filter((element) => {
                      try { return range.intersectsNode(element); } catch { return false; }
                    })
                    .map((element) => element.dataset.blockId)
                    .filter(Boolean);
                }
                export function handleMathAwareCopy() {}
                export function serializeBlockSelectionRange() { return null; }
              `,
            };
          }
          if (args.path === 'blockSourceExtractor') {
            return {
              loader: 'js',
              contents: 'export function extractStructuredBlocksPayload() { return null; }',
            };
          }
          if (args.path === 'uiLanguage') {
            return {
              loader: 'js',
              contents: 'const l = (zh) => zh; export const useLocaleText = () => l;',
            };
          }
          if (args.path === 'pdfBlockCrop') {
            return {
              loader: 'js',
              contents: `
                export const DEFAULT_AI_CROP_QUALITY = 0.9;
                export const getPdfBlockCropDataUrl = async () => null;
                export const getPdfPageBlockCropDataUrls = async () => new Map();
              `,
            };
          }
          if (args.path === 'blockReparse') {
            return {
              loader: 'js',
              contents: `
                export const getAvailableReparseModelPresets = async () => [];
                export const reparseBlockWithAi = async () => ({ reparsedText: '' });
              `,
            };
          }
          if (args.path === 'confirmHost') {
            return { loader: 'js', contents: 'export const confirmAction = async () => true;' };
          }
          if (args.path === 'toast') {
            return {
              loader: 'js',
              contents: 'export const toast = Object.assign(() => {}, { error() {} });',
            };
          }
          if (args.path === 'assets') {
            return {
              loader: 'js',
              contents: 'export const loadMineruAssetDataUrl = async () => "";',
            };
          }
          const exportName = args.path === 'MultiBlockSelectionBar'
            ? 'MultiBlockSelectionBar'
            : args.path === 'BlockReparseModal'
              ? 'BlockReparseModal'
              : 'ParseEditsDialog';
          return {
            loader: 'js',
            contents: `export const ${exportName} = () => null;`,
          };
        });
      },
    }],
  });
  const module = { exports: {} as { default: unknown } };
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(
    require,
    module,
    module.exports,
  );
  return module.exports.default;
}

async function loadBlockItemContent() {
  const bundle = await build({
    bundle: true,
    entryPoints: ['src/features/blocks/blockViewerContent.tsx'],
    format: 'cjs',
    platform: 'node',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', 'lucide-react', 'katex'],
    loader: { '.css': 'empty' },
    plugins: [{
      name: 'block-content-resize-fixtures',
      setup(pluginBuild) {
        const stubs = new Set(['uiLanguage', 'pdfBlockCrop', 'assets']);
        pluginBuild.onResolve({ filter: /\.css$/ }, () => ({
          path: 'empty.css',
          namespace: 'empty-css',
        }));
        pluginBuild.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({
          contents: '',
          loader: 'js',
        }));
        pluginBuild.onResolve({ filter: /.*/ }, (args) => {
          if (!args.importer) return undefined;
          const name = args.path.replace(/\.(?:tsx?|jsx?)$/, '').split('/').at(-1) ?? '';
          return stubs.has(name) ? { path: name, namespace: 'stub' } : undefined;
        });
        pluginBuild.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
          if (args.path === 'uiLanguage') {
            return {
              loader: 'js',
              contents: 'const l = (zh) => zh; export const useLocaleText = () => l;',
            };
          }
          if (args.path === 'pdfBlockCrop') {
            return {
              loader: 'js',
              contents: `
                export const usePdfBlockCrop = () => ({
                  dataUrl: '', loading: false, error: '',
                });
              `,
            };
          }
          return {
            loader: 'js',
            contents: 'export const loadMineruAssetDataUrl = async () => "";',
          };
        });
      },
    }],
  });
  const module = { exports: {} as { BlockItem: unknown } };
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(
    require,
    module,
    module.exports,
  );
  return module.exports.BlockItem;
}

function makeBlock(index: number) {
  return {
    blockId: `page-1-block-${index + 1}`,
    pageIndex: Math.floor(index / 10),
    blockIndex: index,
    type: 'paragraph',
    bbox: [100, 100 + index * 10, 500, 120 + index * 10],
    content: { text: `Block ${index + 1} `.repeat(10) },
  };
}

test('BlockViewer freezes measurements and selection expansion during pane resize, then restores once', async () => {
  const React = require('react');
  const { createRoot } = require('react-dom/client');
  const { act } = React;
  const BlockViewer = await loadBlockViewer();

  const dom = new JSDOM('<!doctype html><div id="root"></div>', { pretendToBeVisual: true });
  test.after(() => dom.window.close());

  const rafQueue: Array<{ id: number; callback: FrameRequestCallback }> = [];
  let nextRafId = 1;
  dom.window.requestAnimationFrame = (callback: FrameRequestCallback) => {
    const id = nextRafId++;
    rafQueue.push({ id, callback });
    return id;
  };
  dom.window.cancelAnimationFrame = (id: number) => {
    const index = rafQueue.findIndex((entry) => entry.id === id);
    if (index >= 0) rafQueue.splice(index, 1);
  };
  const flushRaf = async () => {
    const batch = rafQueue.splice(0, rafQueue.length);
    await act(async () => {
      for (const entry of batch) entry.callback(16);
    });
  };
  const flushAllRaf = async () => {
    for (let pass = 0; pass < 8 && rafQueue.length > 0; pass += 1) {
      await flushRaf();
    }
  };

  let articleWidth = 800;
  let blockMeasureReads = 0;
  const originalGetBoundingClientRect = dom.window.Element.prototype.getBoundingClientRect;
  Object.defineProperty(dom.window.HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get(this: HTMLElement) {
      return this.hasAttribute('data-block-viewer-content') ? articleWidth : 800;
    },
  });
  Object.defineProperty(dom.window.HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return this.hasAttribute('data-block-viewer-scroll') ? 400 : 800;
    },
  });
  dom.window.Element.prototype.getBoundingClientRect = function getBoundingClientRect() {
    if (this.hasAttribute?.('data-block-id')) {
      blockMeasureReads += 1;
      return {
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: 600,
        bottom: 80,
        width: 600,
        height: 80,
        toJSON() { return {}; },
      };
    }
    return originalGetBoundingClientRect.call(this);
  };

  class StubResizeObserver {
    callback: ResizeObserverCallback;
    targets = new Set<Element>();
    constructor(callback: ResizeObserverCallback) {
      this.callback = callback;
    }
    observe(target: Element) { this.targets.add(target); }
    unobserve(target: Element) { this.targets.delete(target); }
    disconnect() { this.targets.clear(); }
    trigger() {
      this.callback([], this as unknown as ResizeObserver);
    }
  }
  const observers: StubResizeObserver[] = [];
  const TrackedResizeObserver = class extends StubResizeObserver {
    constructor(callback: ResizeObserverCallback) {
      super(callback);
      observers.push(this);
    }
  };

  const previousGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    HTMLDivElement: globalThis.HTMLDivElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    NodeFilter: globalThis.NodeFilter,
    Event: globalThis.Event,
    MouseEvent: globalThis.MouseEvent,
    Selection: globalThis.Selection,
    Range: globalThis.Range,
    getComputedStyle: globalThis.getComputedStyle,
    ResizeObserver: globalThis.ResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLDivElement: dom.window.HTMLDivElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    NodeFilter: dom.window.NodeFilter,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    Selection: dom.window.Selection,
    Range: dom.window.Range,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    ResizeObserver: TrackedResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  let root: ReturnType<typeof createRoot> | null = null;
  try {
    const blocks = Array.from({ length: 80 }, (_, index) => makeBlock(index));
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
    const container = dom.window.document.getElementById('root')!;
    root = createRoot(container);
    await act(async () => {
      root!.render(React.createElement(BlockViewer, {
        blocks,
        mineruPath: 'C:/cache/test/content_list.json',
        translations: {},
        translationDisplayMode: 'original',
        translationLanguageLabel: '中文',
        activeBlockId: null,
        hoveredBlockId: null,
        scrollSignal: 0,
        compactMode: false,
        showBlockMeta: false,
        smoothScroll: false,
        active: true,
        onBlockClick() {},
        onTextSelect() {},
        blockReparse: emptyBlockReparse,
      }));
    });
    await flushAllRaf();

    const scroller = container.querySelector<HTMLElement>('[data-block-viewer-scroll]')!;
    assert.ok(scroller);
    const viewerObserver = observers.find((observer) => observer.targets.has(scroller));
    assert.ok(viewerObserver, 'BlockViewer must observe its scroll container');
    assert.equal(blockMeasureReads, 0);

    dom.window.document.body.classList.add('pq-resizing');
    articleWidth = 600;
    viewerObserver.trigger();
    viewerObserver.trigger();
    await flushAllRaf();
    assert.equal(blockMeasureReads, 0, 'height measurements stay frozen during resize preview');

    dom.window.document.body.classList.remove('pq-resizing');
    dom.window.dispatchEvent(new dom.window.Event('pq-resize-end'));
    await flushAllRaf();
    assert.ok(blockMeasureReads > 0, 'release reconciles mounted block heights once');
    const readsAfterRelease = blockMeasureReads;
    viewerObserver.trigger();
    await flushAllRaf();
    assert.equal(blockMeasureReads, readsAfterRelease, 'unchanged size does not measure twice');

    // Build and pin a cross-block DOM selection, then scroll the anchor far offscreen.
    scroller.scrollTop = 0;
    await act(async () => {
      scroller.dispatchEvent(new dom.window.Event('scroll'));
    });
    await flushAllRaf();
    const block1 = container.querySelector<HTMLElement>('[data-block-id="page-1-block-1"]')!;
    const block12 = container.querySelector<HTMLElement>('[data-block-id="page-1-block-12"]')!;
    assert.ok(block1 && block12);
    const range = dom.window.document.createRange();
    range.intersectsNode = (node: Node) => node === block1 || node === block12
      || (
        block1.compareDocumentPosition(node) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING &&
        block12.compareDocumentPosition(node) & dom.window.Node.DOCUMENT_POSITION_PRECEDING
      );
    range.setStart(block1.firstChild!, 0);
    range.setEnd(block12.firstChild!, block12.firstChild!.textContent!.length);
    const selection = dom.window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.Event('selectionchange'));
    });
    await flushAllRaf();

    scroller.scrollTop = 3000;
    await act(async () => {
      scroller.dispatchEvent(new dom.window.Event('scroll'));
    });
    await flushAllRaf();
    assert.ok(
      container.querySelector('[data-block-id="page-1-block-1"]'),
      'a pinned selection anchor remains mounted before resizing',
    );

    const readsBeforeSelectionDrag = blockMeasureReads;
    dom.window.document.body.classList.add('pq-resizing');
    articleWidth = 560;
    viewerObserver.trigger();
    await flushAllRaf();
    assert.equal(blockMeasureReads, readsBeforeSelectionDrag, 'selection drag does not remeasure blocks');
    assert.equal(
      container.querySelector('[data-block-id="page-1-block-1"]'),
      null,
      'drag preview trims the remotely pinned selection anchor',
    );
    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.Event('selectionchange'));
    });
    await flushAllRaf();

    dom.window.document.body.classList.remove('pq-resizing');
    dom.window.dispatchEvent(new dom.window.Event('pq-resize-end'));
    await flushAllRaf();
    assert.ok(blockMeasureReads > readsBeforeSelectionDrag, 'release measures the final width');
    assert.ok(
      container.querySelector('[data-block-id="page-1-block-1"]')
        && container.querySelector('[data-block-id="page-1-block-12"]'),
      'release restores the frozen selection window',
    );
    const restoredText = dom.window.getSelection()?.toString() ?? '';
    assert.match(restoredText, /Block 1 /, 'restored text selection keeps its start');
    assert.match(restoredText, /Block 12 /, 'restored text selection keeps its end');

    // A scroll during resize can trim the selection window without any
    // ResizeObserver callback; release must still restore the frozen selection.
    dom.window.document.body.classList.add('pq-resizing');
    scroller.scrollTop = 3600;
    await act(async () => {
      scroller.dispatchEvent(new dom.window.Event('scroll'));
    });
    await flushAllRaf();
    assert.equal(
      container.querySelector('[data-block-id="page-1-block-1"]'),
      null,
      'scroll during resize trims the remote selection anchor',
    );
    dom.window.document.body.classList.remove('pq-resizing');
    dom.window.dispatchEvent(new dom.window.Event('pq-resize-end'));
    await flushAllRaf();
    assert.ok(
      container.querySelector('[data-block-id="page-1-block-1"]')
        && container.querySelector('[data-block-id="page-1-block-12"]'),
      'release without a resize-observer callback still restores the selection window',
    );
    const scrollRestoredText = dom.window.getSelection()?.toString() ?? '';
    assert.match(scrollRestoredText, /Block 1 /, 'scroll-frozen selection keeps its start');
    assert.match(scrollRestoredText, /Block 12 /, 'scroll-frozen selection keeps its end');
  } finally {
    if (root) {
      await act(async () => root?.unmount());
    }
    Object.assign(globalThis, previousGlobals);
  }
});

test('equation overflow and tag-width observers pause during pane resize and remeasure on release', async () => {
  const React = require('react');
  const { createRoot } = require('react-dom/client');
  const { act } = React;
  const BlockItem = await loadBlockItemContent();

  const dom = new JSDOM('<!doctype html><div id="root"></div>', { pretendToBeVisual: true });
  test.after(() => dom.window.close());

  const rafQueue: Array<{ id: number; callback: FrameRequestCallback }> = [];
  let nextRafId = 1;
  dom.window.requestAnimationFrame = (callback: FrameRequestCallback) => {
    const id = nextRafId++;
    rafQueue.push({ id, callback });
    return id;
  };
  dom.window.cancelAnimationFrame = (id: number) => {
    const index = rafQueue.findIndex((entry) => entry.id === id);
    if (index >= 0) rafQueue.splice(index, 1);
  };
  const flushAllRaf = async () => {
    for (let pass = 0; pass < 8 && rafQueue.length > 0; pass += 1) {
      const batch = rafQueue.splice(0, rafQueue.length);
      await act(async () => {
        for (const entry of batch) entry.callback(16);
      });
    }
  };

  let overflowReads = 0;
  let tagRectReads = 0;
  Object.defineProperty(dom.window.HTMLElement.prototype, 'scrollWidth', {
    configurable: true,
    get(this: HTMLElement) {
      if (this.hasAttribute('data-pq-math')) {
        overflowReads += 1;
        return 700;
      }
      return 0;
    },
  });
  Object.defineProperty(dom.window.HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get(this: HTMLElement) {
      if (this.hasAttribute('data-pq-math')) {
        overflowReads += 1;
        return 500;
      }
      return 0;
    },
  });
  Object.defineProperty(dom.window.HTMLElement.prototype, 'scrollLeft', {
    configurable: true,
    get(this: HTMLElement) {
      if (this.hasAttribute('data-pq-math')) {
        overflowReads += 1;
      }
      return 0;
    },
    set() {},
  });
  const originalGetBoundingClientRect = dom.window.Element.prototype.getBoundingClientRect;
  dom.window.Element.prototype.getBoundingClientRect = function getBoundingClientRect() {
    if (
      this.classList?.contains('tag') &&
      this.closest?.('.katex-display')
    ) {
      tagRectReads += 1;
    }
    return originalGetBoundingClientRect.call(this);
  };

  class StubResizeObserver {
    callback: ResizeObserverCallback;
    targets = new Set<Element>();
    constructor(callback: ResizeObserverCallback) {
      this.callback = callback;
    }
    observe(target: Element) { this.targets.add(target); }
    unobserve(target: Element) { this.targets.delete(target); }
    disconnect() { this.targets.clear(); }
    trigger() {
      this.callback([], this as unknown as ResizeObserver);
    }
  }
  const observers: StubResizeObserver[] = [];
  const TrackedResizeObserver = class extends StubResizeObserver {
    constructor(callback: ResizeObserverCallback) {
      super(callback);
      observers.push(this);
    }
  };

  const previousGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    HTMLDivElement: globalThis.HTMLDivElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    NodeFilter: globalThis.NodeFilter,
    Event: globalThis.Event,
    ResizeObserver: globalThis.ResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLDivElement: dom.window.HTMLDivElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    NodeFilter: dom.window.NodeFilter,
    Event: dom.window.Event,
    ResizeObserver: TrackedResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  let root: ReturnType<typeof createRoot> | null = null;
  try {
    const equationBlock = {
      blockId: 'eq-1',
      pageIndex: 0,
      blockIndex: 0,
      type: 'equation',
      bbox: [0, 0, 20, 20],
      content: 'x=y\\tag{2.1}',
    };
    const [renderable] = buildRenderableBlocks([equationBlock as never], 'cloud:resize-fixture');
    const stableNoop = () => {};
    const stableRegister = () => {};
    const container = dom.window.document.getElementById('root')!;
    root = createRoot(container);
    await act(async () => {
      root!.render(React.createElement(BlockItem, {
        renderable,
        active: false,
        hovered: false,
        flashing: false,
        multiSelectMode: false,
        selectedOrder: null,
        onMultiSelectBlock: () => false,
        scale: 1,
        showBlockMeta: false,
        compactMode: false,
        readerFontFamily: 'sans',
        translationDisplayMode: 'original',
        onClick: stableNoop,
        registerRef: stableRegister,
      }));
    });
    await flushAllRaf();

    const overflowElement = container.querySelector<HTMLElement>('[data-pq-math="display"]');
    const katexHtml = overflowElement?.querySelector<HTMLElement>('.katex-html');
    const tag = katexHtml?.querySelector<HTMLElement>('.tag');
    assert.ok(overflowElement && katexHtml && tag, 'equation with a numbered tag should render');
    const overflowObserver = observers.find((observer) => observer.targets.has(overflowElement));
    const tagObserver = observers.find((observer) => observer.targets.has(tag));
    assert.ok(overflowObserver && tagObserver, 'both equation layout observers should be installed');
    assert.ok(overflowReads > 0 && tagRectReads > 0, 'initial layout should measure once');

    const overflowBefore = overflowReads;
    const tagBefore = tagRectReads;
    dom.window.document.body.classList.add('pq-resizing');
    overflowObserver.trigger();
    overflowObserver.trigger();
    tagObserver.trigger();
    tagObserver.trigger();
    await flushAllRaf();
    assert.equal(overflowReads, overflowBefore, 'overflow observer stays idle during resize preview');
    assert.equal(tagRectReads, tagBefore, 'tag width observer stays idle during resize preview');

    dom.window.document.body.classList.remove('pq-resizing');
    dom.window.dispatchEvent(new dom.window.Event('pq-resize-end'));
    await flushAllRaf();
    assert.ok(overflowReads > overflowBefore, 'overflow remeasures after release');
    assert.ok(tagRectReads > tagBefore, 'tag widths remeasure after release');
  } finally {
    if (root) {
      await act(async () => root?.unmount());
    }
    Object.assign(globalThis, previousGlobals);
  }
});
