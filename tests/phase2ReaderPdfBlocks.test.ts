import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import katex from 'katex';
import React from 'react';

import { getScopedSelectionPayload } from '../src/features/pdf/pdfPageDomUtils.ts';
import {
  parseMineruPayloadOffThread,
  resetMineruParseWorkerForTests,
} from '../src/features/reader/mineruParseWorker.ts';
import {
  buildMathAwareCopyText,
  serializeBlockSelectionRange,
} from '../src/features/blocks/blockSelectionSerializer.ts';
import type { PdfScrollPosition, PositionedMineruBlock, WorkspaceItem } from '../src/types/reader.ts';

const require = createRequire(import.meta.url);

function readRepoFile(relativePath: string): string {
  return readFileSync(new URL(`../${relativePath}`, import.meta.url), 'utf8');
}

async function bundleCjsModule<T>(
  entryPoint: string,
  stubModules: Record<string, string> = {},
): Promise<T> {
  const bundle = await build({
    entryPoints: [entryPoint],
    platform: 'node',
    format: 'cjs',
    bundle: true,
    write: false,
    external: ['react', 'react/*', 'lucide-react'],
    plugins: Object.keys(stubModules).length
      ? [{
          name: 'test-stubs',
          setup(builder) {
            builder.onResolve({ filter: /.*/ }, (args) => {
              const name = args.path.split('/').at(-1) ?? '';
              if (Object.hasOwn(stubModules, name)) {
                return { path: name, namespace: 'stub' };
              }
              return undefined;
            });
            builder.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
              contents: stubModules[args.path],
            }));
          },
        }]
      : [],
  });
  const mod: { exports: T } = { exports: {} as T };
  new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(
    mod,
    mod.exports,
    require,
  );
  return mod.exports;
}

function makeParagraphBlock(
  blockId: string,
  text: string,
  pageIndex = 0,
  bbox: [number, number, number, number] = [10, 20, 200, 80],
): PositionedMineruBlock {
  return {
    blockId,
    pageIndex,
    blockIndex: 0,
    type: 'paragraph',
    content: {
      paragraph_content: [{ type: 'text', content: text }],
    },
    bbox,
    bboxCoordinateSystem: 'normalized-1000',
    bboxPageSize: [1000, 1000],
  };
}

// ---------------------------------------------------------------------------
// C-P1-1: usePdfScrollRestore self-echoed scroll loop prevention
// ---------------------------------------------------------------------------

test('C-P1-1: self-echoed scrollPosition is skipped without skipping equal-timestamp external jumps', async () => {
  const scrollMod = await bundleCjsModule<{
    buildEmittedScrollPositionKey: (position: PdfScrollPosition) => string;
    shouldSkipIncomingScrollPosition: (options: {
      incoming: PdfScrollPosition | null;
      sourceSignature: string;
      currentPosition: PdfScrollPosition | null;
      lastEmittedKey: string;
      externalScrollRestoreKey: string;
      restoredScrollKey: string;
    }) => boolean;
  }>('src/features/pdf/hooks/usePdfScrollRestore.ts');

  const emitted: PdfScrollPosition = {
    sourceKey: 'local:C:/papers/a.pdf',
    top: 1200,
    left: 0,
    page: 4,
    pageOffsetTop: 220,
    pageOffsetRatio: 0.25,
    pageHeight: 880,
    updatedAt: 5000,
  };
  const lastEmittedKey = scrollMod.buildEmittedScrollPositionKey(emitted);

  // 1. Self-echo of the exact emitted scrollPosition must be skipped.
  assert.equal(
    scrollMod.shouldSkipIncomingScrollPosition({
      incoming: { ...emitted },
      sourceSignature: emitted.sourceKey,
      currentPosition: emitted,
      lastEmittedKey,
      externalScrollRestoreKey: '',
      restoredScrollKey: '',
    }),
    true,
  );

  // 2. Genuine external jump sharing the EXACT SAME updatedAt timestamp MUST NOT be skipped!
  const externalJumpSameTimestamp: PdfScrollPosition = {
    sourceKey: 'local:C:/papers/a.pdf',
    top: 4800,
    left: 0,
    page: 12,
    pageOffsetTop: 100,
    pageOffsetRatio: 0.1,
    pageHeight: 1000,
    updatedAt: 5000,
  };
  assert.equal(
    scrollMod.shouldSkipIncomingScrollPosition({
      incoming: externalJumpSameTimestamp,
      sourceSignature: emitted.sourceKey,
      // Even when render-phase ref sync already set currentPosition = externalJumpSameTimestamp:
      currentPosition: externalJumpSameTimestamp,
      lastEmittedKey,
      externalScrollRestoreKey: '',
      restoredScrollKey: '',
    }),
    false,
  );

  // 3. Stale older incoming scrollPosition is still skipped.
  assert.equal(
    scrollMod.shouldSkipIncomingScrollPosition({
      incoming: { ...externalJumpSameTimestamp, updatedAt: 4999 },
      sourceSignature: emitted.sourceKey,
      currentPosition: emitted,
      lastEmittedKey,
      externalScrollRestoreKey: '',
      restoredScrollKey: '',
    }),
    true,
  );
});

// ---------------------------------------------------------------------------
// C-P1-4: Dual-pane compare sync preserves pageOffsetRatio and retries/releases stuck tokens
// ---------------------------------------------------------------------------

test('C-P1-4: usePdfScrollRestore preserves pageOffsetRatio on pageSyncSignal and retries until geometry is ready', async (t) => {
  const scrollMod = await bundleCjsModule<{
    usePdfScrollRestore: (opts: Record<string, unknown>) => Record<string, unknown>;
  }>('src/features/pdf/hooks/usePdfScrollRestore.ts');

  const dom = new JSDOM(`<!doctype html>
    <div id="root"></div>
    <div id="container">
      <div id="viewer" class="pdfViewer">
        <div class="page" data-page-number="1"></div>
        <div class="page" data-page-number="2"></div>
      </div>
    </div>`);
  dom.window.requestAnimationFrame = ((cb: FrameRequestCallback) =>
    dom.window.setTimeout(() => cb(Date.now()), 0)) as typeof dom.window.requestAnimationFrame;
  dom.window.cancelAnimationFrame = ((id: number) =>
    dom.window.clearTimeout(id)) as typeof dom.window.cancelAnimationFrame;
  const globals = {
    window: dom.window,
    document: dom.window.document,
    Node: dom.window.Node,
    Element: dom.window.Element,
    HTMLDivElement: dom.window.HTMLDivElement,
    HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  const root = require('react-dom/client').createRoot(dom.window.document.getElementById('root')!);

  t.after(() => {
    React.act(() => root.unmount());
    dom.window.close();
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  });

  const container = dom.window.document.getElementById('container') as HTMLDivElement;
  const viewer = dom.window.document.getElementById('viewer') as HTMLDivElement;
  const page2 = viewer.querySelector<HTMLDivElement>('.page[data-page-number="2"]')!;

  // Start with unready geometry (0 height), then materialize geometry during bounded retry!
  let geometryReady = false;
  Object.defineProperty(container, 'clientHeight', { get: () => (geometryReady ? 600 : 0), configurable: true });
  Object.defineProperty(container, 'scrollHeight', { get: () => (geometryReady ? 2400 : 0), configurable: true });
  Object.defineProperty(page2, 'clientHeight', { get: () => (geometryReady ? 1000 : 0), configurable: true });
  Object.defineProperty(page2, 'offsetTop', { get: () => (geometryReady ? 1000 : 0), configurable: true });
  page2.getBoundingClientRect = () =>
    ({ width: geometryReady ? 700 : 0, height: geometryReady ? 1000 : 0, top: 0, left: 0, right: 0, bottom: 0 } as DOMRect);

  const scrollCalls: Array<{ top?: number }> = [];
  container.scrollTo = ((opts: ScrollToOptions | number, y?: number) => {
    const top = typeof opts === 'number' ? y : opts.top;
    scrollCalls.push({ top });
    container.scrollTop = top ?? 0;
  }) as typeof container.scrollTo;

  const applied: Array<{ page: number; token: number }> = [];
  let syncCalls = 0;

  function Harness({ signal }: { signal: { context: string; page: number; pageOffsetRatio?: number; token: number } | null }) {
    const [currentPage, setCurrentPage] = React.useState(1);
    const currentPageRef = React.useRef(1);
    const containerRef = React.useRef<HTMLDivElement | null>(container);
    const viewerRef = React.useRef<HTMLDivElement | null>(viewer);
    const lastPageSyncTokenRef = React.useRef(0);
    const pageCountRef = React.useRef(2);
    const pdfDocumentRef = React.useRef({ numPages: 2 });
    const pdfViewerRef = React.useRef({ pdfDocument: { numPages: 2 }, currentPageNumber: 1 });
    const restoredScrollKeyRef = React.useRef('');
    const sourceSignatureRef = React.useRef('local:tr.pdf');

    scrollMod.usePdfScrollRestore({
      active: true,
      activeHighlight: null,
      blockById: new Map(),
      containerRef,
      currentPage,
      currentPageRef,
      documentInit: { url: 'local:tr.pdf' },
      enableReadingHeatmap: false,
      highlightScrollSignal: 0,
      lastPageSyncTokenRef,
      loading: false,
      onPageSyncApplied: (page: number, token: number) => applied.push({ page, token }),
      pageCount: 2,
      pageCountRef,
      pageHosts: { 1: { element: page2, overlayElement: page2, width: 700, height: 1000 } },
      pageSyncSignal: signal,
      pagesInitialized: true,
      pdfDocumentRef,
      pdfViewerRef,
      readingHeatmap: null,
      resolveOriginalPageForSources: () => null,
      restoredScrollKeyRef,
      scrollPosition: null,
      setCurrentPage,
      setOutlineCollapsedIds: () => {},
      smoothScroll: false,
      sourceSignature: 'local:tr.pdf',
      sourceSignatureRef,
      syncPageHosts: () => {
        syncCalls += 1;
        if (syncCalls >= 2) {
          geometryReady = true;
        }
        return geometryReady;
      },
      viewerRef,
    });
    return null;
  }

  React.act(() => {
    root.render(
      React.createElement(Harness, {
        signal: { context: 'local:tr.pdf', page: 2, pageOffsetRatio: 0.4, token: 7 },
      }),
    );
  });

  await new Promise((resolve) => setTimeout(resolve, 260));
  assert.ok(syncCalls >= 2, 'should retry syncPageHosts when initial layout geometry is not ready');
  assert.deepEqual(applied, [{ page: 2, token: 7 }]);
  // Page 2 starts at offsetTop=1000, height=1000, pageOffsetRatio=0.4 -> expected top=1400!
  assert.equal(scrollCalls.at(-1)?.top, 1400);
});

// ---------------------------------------------------------------------------
// C-P1-2 & C-P2-1: DocumentReaderTab hot-sync key & one-shot attachmentRequest
// ---------------------------------------------------------------------------

test('C-P1-2 & C-P2-1: same-attachment rename preserves session while attachment/content switches isolate; attachmentRequest is consumed once', async (t) => {
  const stubs: Record<string, string> = {
    ReaderWorkspace: `import React from 'react';
      export default function Viewer({ currentDocument }) {
        const instanceIdRef = React.useRef(Math.random().toString(16).slice(2));
        return React.createElement('div', {
          'data-instance': instanceIdRef.current,
          'data-active': currentDocument.activeAttachmentId || '',
          'data-path': currentDocument.localPdfPath || '',
        });
      }`,
    readerTabContext: `export const useReaderTabState = props => ({
      ...props, currentDocument: props.document, flatBlocks: [], l: text => text,
      lRef: {}, localeRef: {}, pdfScrollPositionsRef: {}
    });`,
    useReaderDocument: 'export const useReaderDocument = () => ({ availablePdfOptions: [], originalPdfPath: "a.pdf", blockReparse: {} });',
    uiLanguage: 'export const useLocaleText = () => text => text;',
    confirmHost: 'export const confirmAction = () => true;',
    button: "export const Button = 'button';",
    appSettingsCache: 'export const savePdfReadingAppearancePreference = () => {};',
    readerRag: 'export const buildReaderRagDocumentKey = () => "";',
    useReaderSummary: 'export const useReaderSummary = () => ({});',
    useReaderNotes: 'export const useReaderNotes = () => ({});',
    useReaderAnnotations: 'export const useReaderAnnotations = () => ({});',
    useReaderQa: 'export const useReaderQa = () => ({});',
    NoteDistillPreviewPanel: 'export const NoteDistillPreviewPanel = () => null;',
    RagChunkContextPreview: 'export const RagChunkContextPreview = () => null;',
  };

  const api = await bundleCjsModule<{
    default: React.ComponentType<Record<string, unknown>>;
    buildReaderSessionKey: (view: WorkspaceItem, pinned?: WorkspaceItem) => string;
  }>('src/features/reader/DocumentReaderTab.tsx', stubs);

  const { buildReaderSessionKey, default: DocumentReaderTab } = api;

  const baseDoc: WorkspaceItem = {
    workspaceId: 'native-library:paper-1',
    itemKey: 'paper-1',
    source: 'native-library',
    title: 'Paper 1',
    year: '2026',
    itemType: 'journalArticle',
    groupKey: 'native-library:paper-1',
    creators: '',
    sourceRevision: 1,
    primaryAttachmentId: 'att-orig',
    activeAttachmentId: 'att-orig',
    localPdfPath: 'C:/papers/old_name.pdf',
    pdfVariants: [
      { attachmentId: 'att-orig', path: 'C:/papers/old_name.pdf', name: 'old_name.pdf', role: 'Original', contentHash: 'hash-1' },
      { attachmentId: 'att-tr', path: 'C:/papers/tr.pdf', name: 'tr.pdf', role: 'Translated', contentHash: 'hash-tr' },
    ],
  };

  const renamedDoc: WorkspaceItem = {
    ...baseDoc,
    localPdfPath: 'C:/papers/2026_Clean_Name.pdf',
    pdfVariants: [
      { attachmentId: 'att-orig', path: 'C:/papers/2026_Clean_Name.pdf', name: '2026_Clean_Name.pdf', role: 'Original', contentHash: 'hash-1' },
      baseDoc.pdfVariants![1],
    ],
  };
  assert.equal(buildReaderSessionKey(baseDoc), buildReaderSessionKey(renamedDoc));
  assert.notEqual(
    buildReaderSessionKey(baseDoc),
    buildReaderSessionKey({ ...baseDoc, activeAttachmentId: 'att-tr' }),
  );
  assert.notEqual(
    buildReaderSessionKey(baseDoc),
    buildReaderSessionKey({ ...baseDoc, sourceRevision: 2 }),
  );
  assert.notEqual(
    buildReaderSessionKey(baseDoc),
    buildReaderSessionKey({ ...baseDoc, sourcePaused: true }),
  );
  assert.notEqual(
    buildReaderSessionKey(baseDoc),
    buildReaderSessionKey({
      ...baseDoc,
      pdfVariants: [
        { ...baseDoc.pdfVariants![0], contentHash: 'hash-2' },
        baseDoc.pdfVariants![1],
      ],
    }),
  );

  const dom = new JSDOM('<div id="root"></div>');
  const globals = {
    window: dom.window,
    document: dom.window.document,
    Element: dom.window.Element,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  const root = require('react-dom/client').createRoot(dom.window.document.querySelector('#root'));
  t.after(() => {
    React.act(() => root.unmount());
    dom.window.close();
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  });

  const handledRequests: number[] = [];
  const render = (doc: WorkspaceItem, req?: { requestId?: number; attachmentId?: string }) =>
    React.act(() => {
      root.render(
        React.createElement(DocumentReaderTab, {
          tabId: 'tab-1',
          document: doc,
          isActive: true,
          removed: false,
          onPinEditor: () => {},
          attachmentRequest: req,
          onAttachmentRequestHandled: (id: number) => handledRequests.push(id),
          settings: {},
        }),
      );
    });

  render(baseDoc, { requestId: 42, attachmentId: 'att-orig' });
  const initialInstance = dom.window.document.querySelector('[data-instance]')?.getAttribute('data-instance');
  assert.ok(initialInstance);
  assert.deepEqual(handledRequests, [42]);

  render(renamedDoc, undefined);
  const renamedInstance = dom.window.document.querySelector('[data-instance]')?.getAttribute('data-instance');
  assert.equal(renamedInstance, initialInstance);
  assert.equal(
    dom.window.document.querySelector('[data-instance]')?.getAttribute('data-path'),
    'C:/papers/2026_Clean_Name.pdf',
  );
});

// ---------------------------------------------------------------------------
// C-P1-3: Cross-page PDF selection & mid-drag selectionchange guard
// ---------------------------------------------------------------------------

test('C-P1-3: cross-page PDF selection falls back to startPageElement with pageRange/endPageIndex and no fake single-page bbox', (t) => {
  const dom = new JSDOM(`<!doctype html>
    <div id="container">
      <div class="pdfViewer">
        <div class="page" data-page-number="2">
          <div class="textLayer"><span id="p2">End of page two.</span></div>
        </div>
        <div class="page" data-page-number="3">
          <div class="textLayer"><span id="p3">Start of page three.</span></div>
        </div>
      </div>
    </div>`);
  const previousWindow = (globalThis as Record<string, unknown>).window;
  const previousElement = (globalThis as Record<string, unknown>).Element;
  const previousHTMLDivElement = (globalThis as Record<string, unknown>).HTMLDivElement;
  const previousHTMLElement = (globalThis as Record<string, unknown>).HTMLElement;
  const previousDOMRect = (globalThis as Record<string, unknown>).DOMRect;
  Object.assign(globalThis, {
    window: dom.window,
    Element: dom.window.Element,
    HTMLDivElement: dom.window.HTMLDivElement,
    HTMLElement: dom.window.HTMLElement,
    DOMRect: {
      fromRect: ({ x = 0, y = 0, width = 0, height = 0 } = {}) => ({
        x, y, left: x, top: y, width, height, right: x + width, bottom: y + height,
      }),
    },
  });
  t.after(() => {
    dom.window.close();
    const restore = (key: string, val: unknown) => {
      if (val === undefined) Reflect.deleteProperty(globalThis, key);
      else (globalThis as Record<string, unknown>)[key] = val;
    };
    restore('window', previousWindow);
    restore('Element', previousElement);
    restore('HTMLDivElement', previousHTMLDivElement);
    restore('HTMLElement', previousHTMLElement);
    restore('DOMRect', previousDOMRect);
  });

  const container = dom.window.document.getElementById('container')!;
  const pages = Array.from(container.querySelectorAll('.page')) as HTMLDivElement[];
  for (const [idx, page] of pages.entries()) {
    Object.defineProperty(page, 'clientWidth', { value: 600, configurable: true });
    Object.defineProperty(page, 'clientHeight', { value: 800, configurable: true });
    page.getBoundingClientRect = () =>
      ({ left: 20, top: idx * 820, width: 600, height: 800, right: 620, bottom: idx * 820 + 800 } as DOMRect);
  }

  const p2Text = dom.window.document.getElementById('p2')!.firstChild!;
  const p3Text = dom.window.document.getElementById('p3')!.firstChild!;
  const crossRange = dom.window.document.createRange();
  crossRange.setStart(p2Text, 0);
  crossRange.setEnd(p3Text, 20);
  crossRange.getBoundingClientRect = () =>
    ({ left: 40, top: 760, width: 500, height: 120, right: 540, bottom: 880 } as DOMRect);
  const sel = dom.window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(crossRange);

  const crossPayload = getScopedSelectionPayload(container);
  assert.ok(crossPayload);
  assert.ok(crossPayload.text.includes('End of page two.'));
  assert.ok(crossPayload.text.includes('Start of page three.'));
  assert.deepEqual(crossPayload.pageRange, { startPage: 2, endPage: 3 });
  assert.equal(crossPayload.pdfLocation?.pageNumber, 2);
  assert.equal(crossPayload.pdfLocation?.endPageIndex, 2);
  assert.equal(crossPayload.pdfLocation?.bbox, undefined);
  assert.equal(crossPayload.pdfLocation?.boundingRect, undefined);

  const singleRange = dom.window.document.createRange();
  singleRange.setStart(p2Text, 0);
  singleRange.setEnd(p2Text, 16);
  singleRange.getBoundingClientRect = () =>
    ({ left: 80, top: 80, width: 300, height: 40, right: 380, bottom: 120 } as DOMRect);
  sel.removeAllRanges();
  sel.addRange(singleRange);

  const singlePayload = getScopedSelectionPayload(container);
  assert.ok(singlePayload);
  assert.equal(singlePayload.pageRange, undefined);
  assert.equal(singlePayload.pdfLocation?.pageNumber, 2);
  assert.ok(singlePayload.pdfLocation?.bbox);
  assert.ok(singlePayload.pdfLocation?.boundingRect);
});

test('C-P1-3: usePdfSelection suppresses 180ms selectionchange auto-commit while pointer is held down and commits on pointerup', async (t) => {
  const mod = await bundleCjsModule<{
    usePdfSelection: (opts: Record<string, unknown>) => unknown;
  }>('src/features/pdf/hooks/usePdfSelection.ts');

  const dom = new JSDOM(`<!doctype html>
    <div id="root"></div>
    <div id="pdf-container"><div class="page" data-page-number="1"><span id="t">Hello PDF world</span></div></div>`);
  const globals = {
    window: dom.window,
    document: dom.window.document,
    Node: dom.window.Node,
    Element: dom.window.Element,
    HTMLDivElement: dom.window.HTMLDivElement,
    HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  const root = require('react-dom/client').createRoot(dom.window.document.getElementById('root')!);

  t.after(() => {
    React.act(() => root.unmount());
    dom.window.close();
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  });

  const container = dom.window.document.getElementById('pdf-container') as HTMLDivElement;
  const page = container.querySelector<HTMLDivElement>('.page')!;
  Object.defineProperty(page, 'clientWidth', { value: 600, configurable: true });
  Object.defineProperty(page, 'clientHeight', { value: 800, configurable: true });
  page.getBoundingClientRect = () =>
    ({ left: 0, top: 0, width: 600, height: 800, right: 600, bottom: 800 } as DOMRect);

  const selectedTexts: string[] = [];
  function Harness() {
    const activeRef = React.useRef(true);
    const containerRef = React.useRef<HTMLDivElement | null>(container);
    const editorToolRef = React.useRef<'none'>('none');
    mod.usePdfSelection({
      active: true,
      activeRef,
      containerRef,
      editorToolRef,
      onTextSelect: (payload: { text: string }) => selectedTexts.push(payload.text),
    });
    return null;
  }

  React.act(() => root.render(React.createElement(Harness)));

  const span = dom.window.document.getElementById('t')!;
  const textNode = span.firstChild!;

  span.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true, button: 0 }));

  const range = dom.window.document.createRange();
  range.setStart(textNode, 0);
  range.setEnd(textNode, 9);
  range.getBoundingClientRect = () =>
    ({ left: 10, top: 10, width: 80, height: 20, right: 90, bottom: 30 } as DOMRect);
  const sel = dom.window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);

  dom.window.document.dispatchEvent(new dom.window.Event('selectionchange'));
  await new Promise((resolve) => setTimeout(resolve, 230));
  assert.deepEqual(selectedTexts, []);

  span.dispatchEvent(new dom.window.MouseEvent('pointerup', { bubbles: true, button: 0 }));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(selectedTexts, ['Hello PDF']);
});

// ---------------------------------------------------------------------------
// C-P1-5: mineruParseWorker real fallback, terminate(), AbortSignal, timeout & Transferable safety
// ---------------------------------------------------------------------------

test('C-P1-5: mineruParseWorker terminates crashed worker and falls back synchronously with Transferable safety, plus AbortSignal & timeout', async (t) => {
  const previousWorker = (globalThis as Record<string, unknown>).Worker;
  t.after(() => {
    resetMineruParseWorkerForTests();
    if (previousWorker === undefined) Reflect.deleteProperty(globalThis, 'Worker');
    else (globalThis as Record<string, unknown>).Worker = previousWorker;
  });

  const samplePages = [
    [
      {
        type: 'paragraph',
        content: { paragraph_content: [{ type: 'text', content: 'Recovered after worker crash.' }] },
      },
    ],
  ];
  const sampleBytes = new TextEncoder().encode(JSON.stringify(samplePages));

  let terminateCount = 0;
  let sawTransfer = false;
  class CrashingTransferWorker {
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    postMessage(_data: Record<string, unknown>, transfer?: Transferable[]) {
      if (transfer && transfer.length === 1 && transfer[0] instanceof ArrayBuffer) {
        sawTransfer = true;
        structuredClone(transfer[0], { transfer: [transfer[0]] });
      }
      queueMicrotask(() => {
        this.onerror?.({} as Event);
      });
    }
    terminate() {
      terminateCount += 1;
    }
  }

  resetMineruParseWorkerForTests();
  (globalThis as Record<string, unknown>).Worker = CrashingTransferWorker;
  const recovered = await parseMineruPayloadOffThread(sampleBytes, {
    sourcePath: '/cache/doc/content_list_v2.json',
    transferBytes: true,
  });
  assert.equal(sawTransfer, true);
  assert.equal(terminateCount, 1);
  assert.equal(sampleBytes.byteLength, 0, 'original Uint8Array should have been detached by Transferable');
  assert.equal(recovered.pages.length, 1);
  assert.equal(recovered.blocks.length, 1);

  let abortTerminated = 0;
  class HangingWorker {
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    postMessage() {}
    terminate() {
      abortTerminated += 1;
    }
  }

  resetMineruParseWorkerForTests();
  (globalThis as Record<string, unknown>).Worker = HangingWorker;
  const ac = new AbortController();
  const abortedPromise = parseMineruPayloadOffThread(JSON.stringify(samplePages), {
    signal: ac.signal,
  });
  ac.abort();
  await assert.rejects(abortedPromise, (err: unknown) => err instanceof Error && err.name === 'AbortError');
  assert.equal(abortTerminated, 1);

  let timeoutTerminated = 0;
  class SlowWorker {
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    postMessage() {}
    terminate() {
      timeoutTerminated += 1;
    }
  }

  resetMineruParseWorkerForTests();
  (globalThis as Record<string, unknown>).Worker = SlowWorker;
  await assert.rejects(
    parseMineruPayloadOffThread(JSON.stringify(samplePages), { timeoutMs: 30 }),
    /超时/,
  );
  assert.equal(timeoutTerminated, 1);
});

// ---------------------------------------------------------------------------
// C-P1-6: Parse edits propagate to PDF overlay, PDF-only popover & Ask AI
// ---------------------------------------------------------------------------

test('C-P1-6: hidden blocks are excluded from PDF overlay hotspots and edited markdown overrides overlay & Ask AI', async () => {
  const overlayMod = await bundleCjsModule<{
    filterVisibleOverlayBlocks: (blocks: readonly PositionedMineruBlock[], hidden?: ReadonlySet<string>) => PositionedMineruBlock[];
    resolveOverlayBlockMarkdown: (block: PositionedMineruBlock, getOverride?: (id: string) => string | undefined) => string;
  }>('src/features/pdf/hooks/usePdfBlockOverlay.tsx', {
    pdfBlockCrop: 'export const getPdfBlockCropDataUrl = async () => null;',
    usePdfDocumentLifecycle: 'export const resolveOverlayOriginalPage = () => null;',
  });

  const qaMod = await bundleCjsModule<{
    resolveAskAiBlockText: (block: PositionedMineruBlock, getOverride?: (id: string) => string | undefined) => string;
  }>('src/features/reader/hooks/useQaCitations.ts', {
    desktop: 'export const cancelSystemScreenshot = async () => false; export const captureSystemScreenshot = async () => null; export const selectChatAttachmentPaths = async () => []; export const readLocalBinaryFile = async () => new Uint8Array();',
    pdfBlockCrop: 'export const getPdfBlockCropDataUrl = async () => null;',
  });

  const b1 = makeParagraphBlock('b1', 'Original OCR garbage');
  const b2 = makeParagraphBlock('b2', 'Deleted block');
  const hidden = new Set<string>(['b2']);

  const visible = overlayMod.filterVisibleOverlayBlocks([b1, b2], hidden);
  assert.deepEqual(
    visible.map((block) => block.blockId),
    ['b1'],
  );

  const overrides: Record<string, string> = { b1: 'Clean AI-repaired Markdown $E = mc^2$' };
  const getOverride = (id: string) => overrides[id];

  assert.equal(overlayMod.resolveOverlayBlockMarkdown(b1, getOverride), 'Clean AI-repaired Markdown $E = mc^2$');
  assert.equal(overlayMod.resolveOverlayBlockMarkdown(b2, getOverride), 'Deleted block');
  assert.equal(qaMod.resolveAskAiBlockText(b1, getOverride), 'Clean AI-repaired Markdown $E = mc^2$');
  assert.equal(qaMod.resolveAskAiBlockText(b2, getOverride), 'Deleted block');

  const workspaceSrc = readRepoFile('src/features/reader/ReaderWorkspace.tsx');
  assert.match(workspaceSrc, /hiddenBlockIds=\{props\.blockReparse\?\.hiddenBlockIds\}/);
  assert.match(workspaceSrc, /getBlockOverrideMarkdown=\{props\.blockReparse\?\.getOverrideMarkdown\}/);
  const readerDocSrc = readRepoFile('src/features/reader/hooks/useReaderDocument.ts');
  assert.match(readerDocSrc, /blockReparse\.getOverrideMarkdown\(contentBlock\.blockId\)/);
});

// ---------------------------------------------------------------------------
// C-P1-7, C-P2-5, C-P2-6: BlockViewer layout invalidation, single-cell copy, OCR label
// ---------------------------------------------------------------------------

test('C-P1-7: BlockViewer invalidates virtual height map on translationDisplayMode and readerFontFamily while preserving scroll anchor', () => {
  const blockViewerSrc = readRepoFile('src/features/blocks/BlockViewer.tsx');
  assert.match(blockViewerSrc, /previous\.translationDisplayMode !== next\.translationDisplayMode/);
  assert.match(blockViewerSrc, /previous\.readerFontFamily !== next\.readerFontFamily/);
  assert.match(blockViewerSrc, /sizeIndex\.findIndexAtOffset\(scroller\.scrollTop\)/);
  assert.match(blockViewerSrc, /anchorWithinRatio \* sizeIndex\.getSize\(anchorIndex\)/);
});

test('C-P2-5: single-cell table selection copies plain/math text while multi-cell selection serializes as Markdown table', (t) => {
  const dom = new JSDOM(
    `<!doctype html><article data-block-viewer-content><table><thead><tr><th>Metric</th><th>Value</th></tr></thead><tbody><tr><td id="c1">Accuracy 98.4%</td><td id="c2">${katex.renderToString('x + 1', { output: 'htmlAndMathml' })}</td></tr><tr><td id="c3">Recall</td><td id="c4">97.1%</td></tr></tbody></table></article>`,
  );
  t.after(() => dom.window.close());
  const document = dom.window.document;
  const container = document.querySelector<HTMLElement>('article')!;

  const c1Text = document.getElementById('c1')!.firstChild!;
  const singleWordRange = document.createRange();
  singleWordRange.setStart(c1Text, 9);
  singleWordRange.setEnd(c1Text, 14);
  const singleWord = serializeBlockSelectionRange(singleWordRange, container);
  assert.equal(singleWord.text, '98.4%');
  assert.equal(singleWord.hasTable, false);
  const sel = dom.window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(singleWordRange);
  assert.equal(buildMathAwareCopyText(sel, container), null);

  const c2 = document.getElementById('c2')!;
  const singleMathRange = document.createRange();
  singleMathRange.selectNodeContents(c2);
  const singleMath = serializeBlockSelectionRange(singleMathRange, container);
  assert.equal(singleMath.text, '$x + 1$');
  assert.equal(singleMath.hasTable, false);
  assert.equal(singleMath.hasFormula, true);

  const multiCellRange = document.createRange();
  multiCellRange.setStart(c1Text, 0);
  multiCellRange.setEnd(c2, c2.childNodes.length);
  const multiCell = serializeBlockSelectionRange(multiCellRange, container);
  assert.equal(multiCell.hasTable, true);
  assert.equal(multiCell.text, '| Accuracy 98.4% | $x + 1$ |\n| --- | --- |');
});

test('C-P2-6: blockViewerContent no longer hardcodes misleading original OCR translation label', () => {
  const src = readRepoFile('src/features/blocks/blockViewerContent.tsx');
  assert.doesNotMatch(src, /译文（基于原始识别）/);
  assert.doesNotMatch(src, /Translation \(original OCR\)/);
});

// ---------------------------------------------------------------------------
// C-P1-8 & C-P2-3: Selection translation abort wiring & handleNotePaperClick guard
// ---------------------------------------------------------------------------

test('C-P1-8: translateTextOpenAICompatible and translateTextMicrosoftFree wire AbortSignal into translate_cancel IPC', async () => {
  const invokeCalls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  let rejectPending: ((err: Error) => void) | null = null;
  (globalThis as Record<string, unknown>).__translationInvokeMock = (
    cmd: string,
    args: Record<string, unknown>,
  ) => {
    invokeCalls.push({ cmd, args });
    if (cmd === 'translate_cancel') {
      rejectPending?.(new Error('cancelled'));
      return Promise.resolve({ cancelled: true });
    }
    return new Promise((_resolve, reject) => {
      rejectPending = reject;
    });
  };

  const bundle = await build({
    entryPoints: ['src/services/translation.ts'],
    platform: 'node',
    format: 'cjs',
    bundle: true,
    write: false,
    plugins: [{
      name: 'mock-electron-core',
      setup(builder) {
        builder.onResolve({ filter: /platform\/electron\/core/ }, () => ({
          path: 'electron-core',
          namespace: 'mock',
        }));
        builder.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({
          loader: 'js',
          contents: 'export const invoke = (cmd, args) => globalThis.__translationInvokeMock(cmd, args);',
        }));
      },
    }],
  });

  const mod: {
    exports: {
      translateTextOpenAICompatible?: (opts: Record<string, unknown>) => Promise<string>;
      translateTextMicrosoftFree?: (opts: Record<string, unknown>) => Promise<string>;
    };
  } = { exports: {} };
  new Function('module', 'exports', bundle.outputFiles[0].text)(mod, mod.exports);

  const ac1 = new AbortController();
  const p1 = mod.exports.translateTextOpenAICompatible!({
    baseUrl: 'https://api.example/v1',
    apiKey: 'k',
    model: 'gpt-4o-mini',
    sourceLanguage: 'English',
    targetLanguage: 'Simplified Chinese',
    text: 'Hello',
    requestId: 'sel-req-1',
    signal: ac1.signal,
  });
  ac1.abort();
  await assert.rejects(p1, (err: unknown) => err instanceof Error && err.name === 'AbortError');
  assert.deepEqual(
    invokeCalls.map((entry) => [entry.cmd, (entry.args.options as { requestId?: string } | undefined)?.requestId ?? entry.args.requestId]),
    [
      ['translate_text_openai_compatible', 'sel-req-1'],
      ['translate_cancel', 'sel-req-1'],
    ],
  );

  invokeCalls.length = 0;
  const ac2 = new AbortController();
  const p2 = mod.exports.translateTextMicrosoftFree!({
    sourceLanguage: 'English',
    targetLanguage: 'Simplified Chinese',
    text: 'World',
    requestId: 'sel-req-2',
    signal: ac2.signal,
  });
  ac2.abort();
  await assert.rejects(p2, (err: unknown) => err instanceof Error && err.name === 'AbortError');
  assert.deepEqual(
    invokeCalls.map((entry) => [entry.cmd, (entry.args.options as { requestId?: string } | undefined)?.requestId ?? entry.args.requestId]),
    [
      ['translate_text_microsoft_free', 'sel-req-2'],
      ['translate_cancel', 'sel-req-2'],
    ],
  );

  Reflect.deleteProperty(globalThis, '__translationInvokeMock');

  const docTranslationSrc = readRepoFile('src/features/reader/useDocumentTranslation.ts');
  assert.match(docTranslationSrc, /selectedExcerptAbortControllerRef\.current\?\.abort\(\)/);
  assert.match(docTranslationSrc, /signal:\s*abortController\.signal/);

  const readerSrc = readRepoFile('src/features/reader/Reader.tsx')
    + readRepoFile('src/features/reader/hooks/useReaderNavigationAndAttach.ts');
  assert.match(readerSrc, /notePaperClickGenerationRef/);
  assert.match(readerSrc, /onAttachmentRequestHandled=\{handleAttachmentRequestHandled\}/);
});
