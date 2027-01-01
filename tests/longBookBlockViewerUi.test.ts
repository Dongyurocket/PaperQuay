import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

import { extractStructuredBlocksPayload } from '../src/features/blocks/blockSourceExtractor.ts';
import {
  assessMineruBlockListQuality,
  assessMineruParseQuality,
  assessMineruParseQualityChunked,
  finalizeParseQualityIncrementalState,
  updateParseQualityIncrementalState,
} from '../src/features/reader/parseQuality.ts';
import { LEGACY_MIGRATION_DONE_KEY } from '../src/services/blockReparseOverrides.ts';
import { EMPTY_MINERU_BLOCK_EDITS } from '../src/services/parseEdits.ts';
import { buildRenderableBlocks, extractTextFromMineruBlock } from '../src/services/mineru.ts';
import {
  clearTabHover,
  useReaderHoverStore,
} from '../src/stores/useReaderHoverStore.ts';
import type { PositionedMineruBlock } from '../src/types/reader.ts';

test.after(stopEsbuild);

const require = createRequire(import.meta.url);

function makeParagraphBlock(
  index: number,
  text?: string,
  pageSize = 20,
): PositionedMineruBlock {
  const pageIndex = Math.floor(index / pageSize);
  const blockIndex = index % pageSize;
  return {
    blockId: `page-${pageIndex + 1}-block-${blockIndex + 1}`,
    pageIndex,
    blockIndex,
    type: 'paragraph',
    bbox: [50, 80 + (blockIndex % 10) * 80, 950, 140 + (blockIndex % 10) * 80],
    bboxCoordinateSystem: 'normalized-1000',
    content: {
      text:
        text ??
        `Section ${pageIndex + 1}.${blockIndex + 1}: Compressible flow analysis across subsonic and transonic aerodynamic regimes.`,
    },
  };
}

test('useBlockReparseOverrides skips SHA-256 legacy hashing when no legacy keys exist, marks done, reuses EMPTY_MINERU_BLOCK_EDITS and external blockById', async () => {
  const React = require('react');
  const { createRoot } = require('react-dom/client');
  const { act } = React;

  let digestCalls = 0;
  const bundle = await build({
    stdin: {
      contents: `
        import React from 'react';
        import { useBlockReparseOverrides } from './src/features/blocks/useBlockReparseOverrides.ts';
        export function Harness({ blocks, mineruPath, parsePath, blockById }) {
          const api = useBlockReparseOverrides({ blocks, mineruPath, parsePath, blockById });
          globalThis.__wave2ReparseApi = api;
          return null;
        }
      `,
      resolveDir: process.cwd(),
      loader: 'tsx',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/*'],
    write: false,
    logLevel: 'silent',
    plugins: [{
      name: 'stub-desktop-empty',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /services\/desktop(?:\.ts)?$/ }, () => ({
          path: 'desktop-stub',
          namespace: 'stub',
        }));
        pluginBuild.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          loader: 'js',
          contents: `
            export async function readMineruParseEdits() {
              return { version: 1, updatedAt: '', blocks: {} };
            }
            export async function writeMineruParseEdits(_parsePath, blocks) {
              return { saved: true, count: Object.keys(blocks).length, filePath: '' };
            }
          `,
        }));
      },
    }],
  });

  const mod = { exports: {} as { Harness: React.ComponentType<Record<string, unknown>> } };
  new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(mod, mod.exports, require);

  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/' });
  const prevGlobals: Record<string, PropertyDescriptor | undefined> = {};
  const keys = ['window', 'document', 'HTMLElement', 'Node', 'localStorage', 'IS_REACT_ACT_ENVIRONMENT'];
  for (const key of keys) {
    prevGlobals[key] = Object.getOwnPropertyDescriptor(globalThis, key);
  }
  const origDigest = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle);
  Object.defineProperty(globalThis.crypto.subtle, 'digest', {
    configurable: true,
    value: async (algorithm: AlgorithmIdentifier, data: BufferSource) => {
      digestCalls += 1;
      return origDigest(algorithm, data);
    },
  });

  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    localStorage: dom.window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);

  try {
    const blocks = Array.from({ length: 1_000 }, (_, i) => makeParagraphBlock(i));
    const externalMap = new Map(blocks.map((block) => [block.blockId, block]));
    dom.window.localStorage.clear();
    dom.window.localStorage.setItem('unrelated:setting', 'ok');

    await act(async () => {
      root.render(React.createElement(mod.exports.Harness, {
        blocks,
        blockById: externalMap,
        mineruPath: 'C:/cache/longbook/content_list.json',
        parsePath: 'C:/cache/longbook',
      }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    const api = (globalThis as Record<string, unknown>).__wave2ReparseApi as {
      storageReady: boolean;
      edits: Record<string, unknown>;
      editCount: number;
    };
    assert.equal(api.storageReady, true);
    assert.equal(api.editCount, 0);
    assert.equal(
      Object.isFrozen(api.edits),
      true,
      'empty disk edits should preserve frozen EMPTY_MINERU_BLOCK_EDITS reference',
    );
    assert.deepEqual(api.edits, EMPTY_MINERU_BLOCK_EDITS);
    assert.equal(
      digestCalls,
      0,
      'SHA-256 legacy storage key computation must be skipped when no legacy keys exist',
    );
    assert.equal(
      dom.window.localStorage.getItem(LEGACY_MIGRATION_DONE_KEY),
      '1',
      'done marker must be persisted after confirming no legacy keys exist',
    );
  } finally {
    await act(async () => root.unmount());
    delete (globalThis as Record<string, unknown>).__wave2ReparseApi;
    Object.defineProperty(globalThis.crypto.subtle, 'digest', {
      configurable: true,
      value: origDigest,
    });
    for (const key of keys) {
      if (prevGlobals[key]) Object.defineProperty(globalThis, key, prevGlobals[key]!);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  }
});

test('BlockViewer on 20,000 blocks: window-only buildRenderableBlocks, O(log N) scroll/jump, translatedCount prop, hover isolation, and stable ResizeObserver', async () => {
  const React = require('react');
  const { createRoot } = require('react-dom/client');
  const { act } = React;

  let buildRenderableTotalInputBlocks = 0;
  let buildRenderableCallCount = 0;
  let extractPayloadCalls = 0;
  let blockViewerRenderCount = 0;

  const bundle = await build({
    bundle: true,
    entryPoints: ['src/features/blocks/BlockViewer.tsx'],
    format: 'cjs',
    platform: 'node',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', 'lucide-react', 'katex', 'zustand'],
    plugins: [{
      name: 'instrument-wave2-block-viewer',
      setup(pluginBuild) {
        const stubNames = new Set([
          'blockViewerContent',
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
          const base = args.path.replace(/\.(?:tsx?|jsx?)$/, '').split('/').at(-1) ?? '';
          if (base === 'mineru' && args.importer.endsWith('BlockViewer.tsx')) {
            return { path: path.resolve(path.dirname(args.importer), `${args.path}.ts`), namespace: 'instrument-mineru' };
          }
          if (base === 'blockSourceExtractor' && args.importer.endsWith('BlockViewer.tsx')) {
            return { path: path.resolve(path.dirname(args.importer), `${args.path}.ts`), namespace: 'instrument-extractor' };
          }
          return stubNames.has(base) ? { path: base, namespace: 'stub' } : undefined;
        });
        pluginBuild.onLoad({ filter: /.*/, namespace: 'instrument-mineru' }, (args) => {
          const source = readFileSync(args.path, 'utf8');
          return {
            contents: source.replace(
              'export function buildRenderableBlocks(',
              'export function buildRenderableBlocks(blocks: PositionedMineruBlock[], mineruPath?: string): RenderableMineruBlock[] { (globalThis as any).__wave2Counters.buildRenderableCallCount += 1; (globalThis as any).__wave2Counters.buildRenderableTotalInputBlocks += blocks.length; return _buildRenderableBlocks(blocks, mineruPath); }\nfunction _buildRenderableBlocks(',
            ),
            loader: 'ts',
            resolveDir: path.dirname(args.path),
          };
        });
        pluginBuild.onLoad({ filter: /.*/, namespace: 'instrument-extractor' }, (args) => {
          const source = readFileSync(args.path, 'utf8');
          return {
            contents: source.replace(
              'export function extractStructuredBlocksPayload(',
              'export function extractStructuredBlocksPayload(options: StructuredBlocksPayloadOptions): StructuredBlocksPayload { (globalThis as any).__wave2Counters.extractPayloadCalls += 1; return _extractStructuredBlocksPayload(options); }\nfunction _extractStructuredBlocksPayload(',
            ),
            loader: 'ts',
            resolveDir: path.dirname(args.path),
          };
        });
        pluginBuild.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
          if (args.path === 'blockViewerContent') {
            return {
              loader: 'js',
              contents: `
                import React from 'react';
                import { useIsTabBlockHovered, setHoveredBlock, getHoveredBlockId, clearTabHover } from './src/stores/useReaderHoverStore.ts';
                globalThis.__wave2HoverStore = { setHoveredBlock, getHoveredBlockId, clearTabHover };
                export const BlockItem = React.memo(function BlockItem({ renderable, tabId, registerRef }) {
                  const id = renderable.block.blockId;
                  const isHovered = useIsTabBlockHovered(tabId || '', tabId ? id : '');
                  globalThis.__wave2ItemRenders.set(id, (globalThis.__wave2ItemRenders.get(id) || 0) + 1);
                  const setRef = React.useCallback((el) => registerRef(id, el), [id, registerRef]);
                  return React.createElement(
                    'div',
                    {
                      ref: setRef,
                      'data-block-id': id,
                      'data-hovered': String(isHovered),
                      onMouseEnter: () => tabId && setHoveredBlock(tabId, id),
                      onMouseLeave: () => tabId && getHoveredBlockId(tabId) === id && setHoveredBlock(tabId, null),
                    },
                    renderable.plainText,
                  );
                });
              `,
              resolveDir: process.cwd(),
            };
          }
          if (args.path === 'blockSelectionSerializer') {
            return { loader: 'js', contents: 'export function collectSelectedBlockIds() { return []; } export function handleMathAwareCopy() {} export function serializeBlockSelectionRange() { return null; }' };
          }
          if (args.path === 'uiLanguage') {
            return { loader: 'js', contents: 'const l = (zh) => zh; export const useLocaleText = () => l;' };
          }
          if (args.path === 'pdfBlockCrop') {
            return { loader: 'js', contents: 'export const DEFAULT_AI_CROP_QUALITY = 0.9; export const getPdfBlockCropDataUrl = async () => null; export const getPdfPageBlockCropDataUrls = async () => new Map();' };
          }
          if (args.path === 'blockReparse') {
            return { loader: 'js', contents: 'export const getAvailableReparseModelPresets = async () => []; export const reparseBlockWithAi = async () => ({ reparsedText: "" });' };
          }
          if (args.path === 'confirmHost') {
            return { loader: 'js', contents: 'export const confirmAction = async () => true;' };
          }
          if (args.path === 'toast') {
            return { loader: 'js', contents: 'export const toast = Object.assign(() => {}, { error() {} });' };
          }
          if (args.path === 'assets') {
            return { loader: 'js', contents: 'export const loadMineruAssetDataUrl = async () => ""; export const resolveAssetUrlToDataUrl = async (u) => u;' };
          }
          const name = args.path === 'MultiBlockSelectionBar' ? 'MultiBlockSelectionBar'
            : args.path === 'BlockReparseModal' ? 'BlockReparseModal' : 'ParseEditsDialog';
          return { loader: 'js', contents: `export const ${name} = () => null;` };
        });
      },
    }],
  });

  const mod = { exports: {} as { default: React.ComponentType<Record<string, unknown>> } };
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, mod, mod.exports);
  const BlockViewer = mod.exports.default;

  const dom = new JSDOM('<!doctype html><div id="root"></div>', { pretendToBeVisual: true });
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
    for (let pass = 0; pass < 6 && rafQueue.length > 0; pass += 1) {
      const batch = rafQueue.splice(0, rafQueue.length);
      await act(async () => {
        for (const entry of batch) entry.cb(16);
      });
    }
  };

  dom.window.Element.prototype.scrollIntoView = () => {};
  Object.defineProperty(dom.window.HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get() { return 800; },
  });
  Object.defineProperty(dom.window.HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return this.hasAttribute('data-block-viewer-scroll') ? 600 : 800;
    },
  });

  let mainResizeObserverCreations = 0;
  class CountingResizeObserver {
    callback: ResizeObserverCallback;
    targets = new Set<Element>();
    constructor(callback: ResizeObserverCallback) {
      this.callback = callback;
    }
    observe(target: Element) {
      if (target.hasAttribute('data-block-viewer-scroll')) {
        mainResizeObserverCreations += 1;
      }
      this.targets.add(target);
    }
    unobserve(target: Element) { this.targets.delete(target); }
    disconnect() { this.targets.clear(); }
  }

  const prevGlobals: Record<string, PropertyDescriptor | undefined> = {};
  const keys = [
    'window', 'document', 'HTMLElement', 'HTMLDivElement', 'Element', 'Node',
    'Event', 'MouseEvent', 'getComputedStyle', 'ResizeObserver', 'IS_REACT_ACT_ENVIRONMENT',
    '__wave2Counters', '__wave2ItemRenders',
  ];
  for (const key of keys) {
    prevGlobals[key] = Object.getOwnPropertyDescriptor(globalThis, key);
  }
  const itemRenders = new Map<string, number>();
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLDivElement: dom.window.HTMLDivElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    ResizeObserver: CountingResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
    __wave2ItemRenders: itemRenders,
    __wave2Counters: {
      get buildRenderableTotalInputBlocks() { return buildRenderableTotalInputBlocks; },
      set buildRenderableTotalInputBlocks(v: number) { buildRenderableTotalInputBlocks = v; },
      get buildRenderableCallCount() { return buildRenderableCallCount; },
      set buildRenderableCallCount(v: number) { buildRenderableCallCount = v; },
      get extractPayloadCalls() { return extractPayloadCalls; },
      set extractPayloadCalls(v: number) { extractPayloadCalls = v; },
    },
  });

  useReaderHoverStore.setState({ hoveredBlockByTab: {} });
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);

  try {
    const blocks = Array.from({ length: 20_000 }, (_, i) => makeParagraphBlock(i));
    const blockById = new Map(blocks.map((block) => [block.blockId, block]));
    const emptyBlockReparse = {
      edits: {},
      editCount: 0,
      staleCount: 0,
      hiddenBlockIds: new Set<string>(),
      overrides: {},
      effectiveBlocks: blocks,
      storageReady: true,
      storageError: '',
      getOverrideMarkdown: () => undefined,
      saveOverride: async () => {},
      restoreBlock: async () => {},
      restoreAll: async () => {},
      deleteBlock: async () => {},
    };
    const stableClick = () => {};

    function ParentWrapper(props: Record<string, unknown>) {
      blockViewerRenderCount += 1;
      return React.createElement(BlockViewer, props);
    }

    const baseProps = {
      tabId: 'tab-20k',
      blocks,
      blockById,
      mineruPath: 'C:/cache/book-20k/content_list.json',
      translations: {},
      translatedCount: 42,
      translationDisplayMode: 'original',
      translationLanguageLabel: '中文',
      activeBlockId: null as string | null,
      scrollSignal: 0,
      compactMode: false,
      showBlockMeta: false,
      smoothScroll: false,
      active: true,
      onBlockClick: stableClick,
      blockReparse: emptyBlockReparse,
    };

    const mountStart = performance.now();
    await act(async () => {
      root.render(React.createElement(ParentWrapper, baseProps));
    });
    await flushRaf();
    const mountMs = performance.now() - mountStart;

    assert.ok(mountMs < 3000, `20k BlockViewer initial mount took ${mountMs.toFixed(1)}ms`);
    assert.ok(
      buildRenderableTotalInputBlocks < 200,
      `buildRenderableBlocks must only process the visible window, got ${buildRenderableTotalInputBlocks} blocks across ${buildRenderableCallCount} calls`,
    );
    assert.equal(
      extractPayloadCalls,
      0,
      'selectedBlockIds.size === 0 must short-circuit extractStructuredBlocksPayload',
    );

    // translatedCount prop should be surfaced in toolbar info title without scanning translations.
    const infoBtn = container.querySelector<HTMLButtonElement>('button[aria-label="结构化阅读信息"]');
    assert.ok(infoBtn?.title.includes('42'), `expected translatedCount=42 in info title, got "${infoBtn?.title}"`);

    // Hovering via store with tabId must NOT re-render ParentWrapper/BlockViewer and only re-renders 1-2 items.
    const mountedEls = Array.from(container.querySelectorAll('[data-block-id]')) as HTMLElement[];
    assert.ok(mountedEls.length >= 5 && mountedEls.length < 60);
    const idA = mountedEls[0].dataset.blockId!;
    const idB = mountedEls[1].dataset.blockId!;
    const idC = mountedEls[2].dataset.blockId!;
    const parentBeforeHover = blockViewerRenderCount;
    const rendersBefore = {
      a: itemRenders.get(idA) ?? 0,
      b: itemRenders.get(idB) ?? 0,
      c: itemRenders.get(idC) ?? 0,
    };

    const bundledHoverStore = (globalThis as Record<string, unknown>).__wave2HoverStore as {
      setHoveredBlock: (tabId: string, blockId: string | null) => void;
      clearTabHover: (tabId: string) => void;
    };

    await act(async () => {
      bundledHoverStore.setHoveredBlock('tab-20k', idA);
    });
    assert.equal(blockViewerRenderCount, parentBeforeHover, 'hover must not re-render parent');
    assert.equal(itemRenders.get(idA), rendersBefore.a + 1);
    assert.equal(itemRenders.get(idB), rendersBefore.b);
    assert.equal(itemRenders.get(idC), rendersBefore.c);

    await act(async () => {
      bundledHoverStore.setHoveredBlock('tab-20k', idB);
    });
    assert.equal(blockViewerRenderCount, parentBeforeHover);
    assert.equal(itemRenders.get(idA), rendersBefore.a + 2);
    assert.equal(itemRenders.get(idB), rendersBefore.b + 1);
    assert.equal(itemRenders.get(idC), rendersBefore.c, 'uninvolved block C must never re-render');

    // Jump to block #15,000 via activeBlockId -> O(1) index + O(log N) VirtualSizeIndex offset.
    const targetBlockId = blocks[15_000].blockId;
    await act(async () => {
      root.render(React.createElement(ParentWrapper, {
        ...baseProps,
        activeBlockId: targetBlockId,
        scrollSignal: 1,
      }));
    });
    await flushRaf();
    assert.ok(
      container.querySelector(`[data-block-id="${targetBlockId}"]`),
      `jumping to block 15,000 (${targetBlockId}) must mount it in the virtual window`,
    );

    // Changing visibleBlocks.length (e.g. hiding 1 block) must NOT rebuild main ResizeObserver!
    const observerCountBeforeLengthChange = mainResizeObserverCreations;
    assert.equal(observerCountBeforeLengthChange, 1);
    await act(async () => {
      root.render(React.createElement(ParentWrapper, {
        ...baseProps,
        blocks: blocks.slice(1),
        activeBlockId: targetBlockId,
        scrollSignal: 1,
      }));
    });
    await flushRaf();
    assert.equal(
      mainResizeObserverCreations,
      observerCountBeforeLengthChange,
      'main ResizeObserver must not rebuild when visibleBlocks.length changes while staying non-empty',
    );
  } finally {
    await act(async () => root.unmount());
    clearTabHover('tab-20k');
    for (const key of keys) {
      if (prevGlobals[key]) Object.defineProperty(globalThis, key, prevGlobals[key]!);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  }
});

test('MarkdownContent CSS-var scaling causes 0 AST reparses, isolates KaTeX macros, and Equation/Tag share 1 ResizeObserver', async () => {
  const React = require('react');
  const { createRoot } = require('react-dom/client');
  const { act } = React;

  const bundle = await build({
    bundle: true,
    entryPoints: ['src/features/blocks/blockViewerContent.tsx'],
    format: 'cjs',
    platform: 'node',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', 'lucide-react', 'katex', 'zustand'],
    plugins: [{
      name: 'instrument-block-viewer-content',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /\.css$|uiLanguage|pdfBlockCrop|assets/ }, (args) => ({
          path: args.path,
          namespace: 'stub',
        }));
        pluginBuild.onLoad({ filter: /blockViewerContent\.tsx$/ }, (args) => {
          const source = readFileSync(args.path, 'utf8');
          const instrumented = source
            .replace(
              /return \(\r?\n\s*<ReactMarkdown/,
              '(globalThis as any).__wave2MdRenders += 1;\n  return (\n    <ReactMarkdown',
            )
            .replace(
              'export { areBlockItemPropsEqual };',
              'export { areBlockItemPropsEqual };\nexport { getHoveredBlockId as __testGetHoveredBlockId, setHoveredBlock as __testSetHoveredBlock };',
            );
          return {
            contents: instrumented,
            loader: 'tsx',
            resolveDir: path.dirname(args.path),
          };
        });
        pluginBuild.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
          if (args.path.endsWith('.css')) return { contents: '', loader: 'js' };
          if (args.path.includes('uiLanguage')) return { contents: 'const l = (zh) => zh; export const useLocaleText = () => l;', loader: 'js' };
          if (args.path.includes('pdfBlockCrop')) return { contents: 'export const usePdfBlockCrop = () => ({ dataUrl: "", loading: false, error: "" });', loader: 'js' };
          return {
            contents: `
              export const loadMineruAssetDataUrl = async () => 'blob:mock-figure-1';
              export const resolveAssetUrlToDataUrl = async (url) => {
                globalThis.__wave2ResolvedBlobUrls.push(url);
                return 'data:image/png;base64,iVBORw0KGgo=';
              };
            `,
            loader: 'js',
          };
        });
      },
    }],
  });

  const mod = {
    exports: {} as {
      BlockItem: React.ComponentType<Record<string, unknown>>;
      MarkdownContent: React.ComponentType<Record<string, unknown>>;
      getSharedContentResizeObserverStats: () => { observerCount: number; observedTargetCount: number };
      __testGetHoveredBlockId: (tabId: string) => string | null;
      __testSetHoveredBlock: (tabId: string, blockId: string | null) => void;
    },
  };
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, mod, mod.exports);

  const dom = new JSDOM('<!doctype html><div id="root"></div>', { pretendToBeVisual: true });
  let resizeObserverConstructCount = 0;
  class TrackedResizeObserver {
    targets = new Set<Element>();
    constructor() {
      resizeObserverConstructCount += 1;
    }
    observe(target: Element) { this.targets.add(target); }
    unobserve(target: Element) { this.targets.delete(target); }
    disconnect() { this.targets.clear(); }
  }

  const resolvedBlobUrls: string[] = [];
  const prevGlobals: Record<string, PropertyDescriptor | undefined> = {};
  const keys = [
    'window', 'document', 'HTMLElement', 'HTMLDivElement', 'Element', 'Node',
    'Event', 'MouseEvent', 'ResizeObserver', 'IS_REACT_ACT_ENVIRONMENT',
    '__wave2MdRenders', '__wave2ResolvedBlobUrls',
  ];
  for (const key of keys) {
    prevGlobals[key] = Object.getOwnPropertyDescriptor(globalThis, key);
  }
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLDivElement: dom.window.HTMLDivElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    ResizeObserver: TrackedResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
    __wave2ResolvedBlobUrls: resolvedBlobUrls,
    __wave2MdRenders: 0,
  });
  const getMdRenders = () => Number((globalThis as Record<string, unknown>).__wave2MdRenders ?? 0);

  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);

  try {
    // 1. MarkdownContent CSS-variable zoom/compact/font switching: 0 ReactMarkdown re-renders!
    await act(async () => {
      root.render(React.createElement(mod.exports.MarkdownContent, {
        markdown: 'Aerodynamic lift $C_L = \\frac{L}{q S}$ across regimes.',
        scale: 1,
        compactMode: false,
        readerFontFamily: 'sans',
      }));
    });
    assert.equal(getMdRenders(), 1);
    const wrapper = container.firstElementChild as HTMLElement;
    assert.equal(wrapper.style.getPropertyValue('--reader-block-scale'), '1');
    assert.equal(wrapper.style.getPropertyValue('--reader-line-height-base'), '26.25px');
    assert.equal(wrapper.classList.contains('pq-reader-serif'), false);

    await act(async () => {
      root.render(React.createElement(mod.exports.MarkdownContent, {
        markdown: 'Aerodynamic lift $C_L = \\frac{L}{q S}$ across regimes.',
        scale: 1.3,
        compactMode: true,
        readerFontFamily: 'serif',
      }));
    });
    assert.equal(
      getMdRenders(),
      1,
      'changing scale, compactMode, and readerFontFamily must cause 0 ReactMarkdown AST reparses',
    );
    assert.equal(wrapper.style.getPropertyValue('--reader-block-scale'), '1.3');
    assert.equal(wrapper.style.getPropertyValue('--reader-line-height-base'), '24.75px');
    assert.equal(wrapper.classList.contains('pq-reader-serif'), true);

    // 2. KaTeX macro isolation across separate MarkdownContent instances:
    await act(async () => {
      root.render(React.createElement(
        React.Fragment,
        null,
        React.createElement(mod.exports.MarkdownContent, {
          markdown: String.raw`$\gdef\waveTwoIsolatedMacro{99}\waveTwoIsolatedMacro$`,
          scale: 1,
        }),
        React.createElement(mod.exports.MarkdownContent, {
          markdown: String.raw`$\waveTwoIsolatedMacro$`,
          scale: 1,
        }),
      ));
    });
    const katexBlocks = container.querySelectorAll('.katex');
    assert.ok(katexBlocks.length >= 2);
    assert.equal(
      katexBlocks[1].textContent?.includes('99') ?? false,
      false,
      'macro defined in block 1 must never leak into block 2',
    );

    // 3. Shared module-level ResizeObserver across 10 equation blocks with numbered tags:
    const eqBlocks = Array.from({ length: 10 }, (_, idx) => ({
      blockId: `eq-${idx + 1}`,
      pageIndex: 0,
      blockIndex: idx,
      type: 'equation',
      bbox: [0, idx * 40, 500, idx * 40 + 30],
      content: `E_${idx} = m c^2 \\tag{${idx + 1}}`,
    }));
    const renderables = buildRenderableBlocks(eqBlocks as never, 'cloud:shared-ro');
    const noop = () => {};
    resizeObserverConstructCount = 0;

    await act(async () => {
      root.render(React.createElement(
        'div',
        null,
        renderables.map((renderable) => React.createElement(mod.exports.BlockItem, {
          key: renderable.block.blockId,
          tabId: 'tab-ro',
          renderable,
          active: false,
          flashing: false,
          multiSelectMode: false,
          selectedOrder: null,
          onMultiSelectBlock: () => false,
          scale: 1,
          showBlockMeta: false,
          compactMode: false,
          readerFontFamily: 'sans',
          translationDisplayMode: 'original',
          onClick: noop,
          registerRef: noop,
        })),
      ));
    });
    assert.equal(
      resizeObserverConstructCount,
      1,
      `10 equation blocks with tags must share 1 ResizeObserver, got ${resizeObserverConstructCount}`,
    );
    const roStats = mod.exports.getSharedContentResizeObserverStats();
    assert.equal(roStats.observerCount, 1);
    assert.ok(roStats.observedTargetCount >= 20, 'should observe equation containers, .katex-html, and .tag elements');

    // 4. BlockItem with tabId dispatches mouseenter/mouseleave directly to hover store:
    const firstEq = container.querySelector<HTMLElement>('[data-block-id="eq-1"]')!;
    await act(async () => {
      firstEq.dispatchEvent(new dom.window.MouseEvent('mouseover', { bubbles: true }));
    });
    assert.equal(mod.exports.__testGetHoveredBlockId('tab-ro'), 'eq-1');
    await act(async () => {
      firstEq.dispatchEvent(new dom.window.MouseEvent('mouseout', { bubbles: true }));
    });
    assert.equal(mod.exports.__testGetHoveredBlockId('tab-ro'), null);

    // 5. Image block drag converts blob: URL via resolveAssetUrlToDataUrl on pointerdown before dragstart:
    const imgBlock: PositionedMineruBlock = {
      blockId: 'img-1',
      pageIndex: 0,
      blockIndex: 0,
      type: 'image',
      bbox: [10, 10, 400, 300],
      content: {
        image_source: { path: 'images/fig1.png' },
        image_caption: [{ type: 'text', content: 'Figure 1: Rotor wake' }],
      },
    };
    const [imgRenderable] = buildRenderableBlocks([imgBlock], 'C:/cache/doc/content_list.json');
    await act(async () => {
      root.render(React.createElement(mod.exports.BlockItem, {
        tabId: 'tab-ro',
        renderable: imgRenderable,
        active: false,
        flashing: false,
        multiSelectMode: false,
        selectedOrder: null,
        onMultiSelectBlock: () => false,
        scale: 1,
        showBlockMeta: false,
        compactMode: false,
        readerFontFamily: 'sans',
        translationDisplayMode: 'original',
        onClick: noop,
        registerRef: noop,
      }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    const draggableEl = container.querySelector<HTMLElement>('[draggable="true"]');
    assert.ok(draggableEl, 'loaded AssetFigure should render draggable container');
    // Trigger pointerdown to warm blob->data URL conversion, wait microtask, then dragstart.
    await act(async () => {
      draggableEl.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    assert.deepEqual(resolvedBlobUrls, ['blob:mock-figure-1']);

    const dragStore: Record<string, string> = {};
    const dragEvent = new dom.window.Event('dragstart', { bubbles: true }) as Event & { dataTransfer: unknown };
    Object.defineProperty(dragEvent, 'dataTransfer', {
      value: {
        setData: (type: string, value: string) => { dragStore[type] = value; },
        getData: (type: string) => dragStore[type] ?? '',
        effectAllowed: '',
      },
    });
    await act(async () => {
      draggableEl.dispatchEvent(dragEvent);
    });
    const payload = JSON.parse(dragStore['application/x-paperquay-figure']);
    assert.equal(payload.src, 'data:image/png;base64,iVBORw0KGgo=');

    // Unmount everything -> shared ResizeObserver disconnects cleanly.
    await act(async () => {
      root.unmount();
    });
    assert.deepEqual(mod.exports.getSharedContentResizeObserverStats(), {
      observerCount: 0,
      observedTargetCount: 0,
    });
  } finally {
    mod.exports.__testSetHoveredBlock('tab-ro', null);
    for (const key of keys) {
      if (prevGlobals[key]) Object.defineProperty(globalThis, key, prevGlobals[key]!);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  }
});

test('assessMineruParseQualityChunked yields across chunks, supports abort, and updates incrementally in O(1) per block edit', async () => {
  const blocks: PositionedMineruBlock[] = Array.from({ length: 1_200 }, (_, i) => {
    if (i === 10) return makeParagraphBlock(i, 'Corrupted glyph \uFFFD and diferent metric.');
    if (i === 750) return makeParagraphBlock(i, 'Another \uFFFD\uFFFD broken symbol \uF020.');
    if (i === 900) return makeParagraphBlock(i, 'Exotic CMap \u0D80\u0900\u1200 inside Latin prose.');
    return makeParagraphBlock(i);
  });

  let scheduledChunks = 0;
  const chunked = await assessMineruParseQualityChunked(blocks, {
    chunkSize: 250,
    pdfjsRecoveredSlots: 3,
    scheduleChunk: (cb) => {
      scheduledChunks += 1;
      const timer = setTimeout(cb, 0);
      return () => clearTimeout(timer);
    },
  });

  assert.ok(chunked);
  assert.equal(scheduledChunks, 5, '1,200 blocks at chunkSize=250 should run across 5 scheduled chunks');

  const syncSummary = assessMineruParseQuality([blocks], { pdfjsRecoveredSlots: 3 });
  assert.equal(chunked.summary.fffdRemaining, syncSummary.fffdRemaining);
  assert.equal(chunked.summary.fffdBlocks, syncSummary.fffdBlocks);
  assert.equal(chunked.summary.puaRaw, syncSummary.puaRaw);
  assert.equal(chunked.summary.puaRemaining, syncSummary.puaRemaining);
  assert.equal(chunked.summary.exoticCmapCount, syncSummary.exoticCmapCount);
  assert.equal(chunked.summary.fDropCount, syncSummary.fDropCount);
  assert.equal(chunked.summary.pdfjsRecoveredSlots, 3);
  assert.deepEqual(chunked.residualBlockIds, [
    blocks[10].blockId,
    blocks[750].blockId,
    blocks[900].blockId,
  ]);

  // Incremental O(1) update: repair block 10 with clean override text -> residual count drops immediately.
  const indexById = new Map(blocks.map((block, index) => [block.blockId, index]));
  updateParseQualityIncrementalState(chunked.state, blocks[10], 'Clean repaired metric.');
  const afterRepair = finalizeParseQualityIncrementalState(chunked.state, {
    pdfjsRecoveredSlots: 3,
    blockIndexById: indexById,
  });
  assert.equal(afterRepair.summary.fffdRemaining, 2);
  assert.equal(afterRepair.summary.fffdBlocks, 1);
  assert.equal(afterRepair.summary.fDropCount, 0);
  assert.deepEqual(afterRepair.residualBlockIds, [blocks[750].blockId, blocks[900].blockId]);

  // Restore block 10 (undefined override) -> matches synchronous list assessment again.
  updateParseQualityIncrementalState(chunked.state, blocks[10], undefined);
  const afterRestore = finalizeParseQualityIncrementalState(chunked.state, {
    pdfjsRecoveredSlots: 3,
    blockIndexById: indexById,
  });
  const syncList = assessMineruBlockListQuality(blocks, {
    pdfjsRecoveredSlots: 3,
    blockIndexById: indexById,
  });
  assert.equal(afterRestore.summary.fffdRemaining, syncList.summary.fffdRemaining);
  assert.deepEqual(afterRestore.residualBlockIds, syncList.residualBlockIds);

  // Abort mid-scan returns null cleanly without throwing.
  const controller = new AbortController();
  let abortedChunks = 0;
  const aborted = await assessMineruParseQualityChunked(blocks, {
    chunkSize: 100,
    signal: controller.signal,
    scheduleChunk: (cb) => {
      abortedChunks += 1;
      if (abortedChunks === 2) {
        controller.abort();
      }
      const timer = setTimeout(cb, 0);
      return () => clearTimeout(timer);
    },
  });
  assert.equal(aborted, null);
  assert.ok(abortedChunks <= 2);
});

test('extractStructuredBlocksPayload handles huge selections without Math.min/max stack overflow and mineru single-pass normalization stays exact', () => {
  // 150,000 blocks exceeds V8 spread argument limit (~125k) if Math.min(...pages) were used.
  const count = 150_000;
  const hugeBlocks: PositionedMineruBlock[] = Array.from({ length: count }, (_, i) => ({
    blockId: `b-${i}`,
    pageIndex: Math.floor(i / 100),
    blockIndex: i % 100,
    type: 'paragraph',
    content: { text: 'x' },
  }));
  const payload = extractStructuredBlocksPayload({
    visibleBlocks: hugeBlocks,
    selectedBlockIds: hugeBlocks.map((b) => b.blockId),
    maxChars: 600_000,
  });
  assert.equal(payload.selectedBlockCount, count);
  assert.equal(payload.pageRange?.startPage, 1);
  assert.equal(payload.pageRange?.endPage, 1500);

  // Single-pass dehyphenateAndNormalizeTypography in extractTextFromMineruBlock:
  const hyphenBlock = makeParagraphBlock(
    0,
    'The aero-\ndynamics coeficient and non- dimensionalization with ﬁ ﬂ remain clean.',
  );
  assert.equal(
    extractTextFromMineruBlock(hyphenBlock),
    'The aerodynamics coefficient and non-dimensionalization with fi fl remain clean.',
  );
});
