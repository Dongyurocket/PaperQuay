import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { build, stop as stopEsbuild } from 'esbuild';

import type { PositionedMineruBlock } from '../src/types/reader.ts';
import { findActiveOutlineId, type ReaderOutlineItem } from '../src/features/pdf/pdfOutline.ts';
import { MAX_EAGER_THUMBNAILS } from '../src/features/pdf/pdfViewerUtils.ts';

test.after(stopEsbuild);

const require = createRequire(import.meta.url);
const React = require('react');
const ReactDOMServer = require('react-dom/server');

type StubGetDocument = (init: unknown) => {
  promise: Promise<unknown>;
  destroy?: () => Promise<void>;
};

const globalScope = globalThis as typeof globalThis & {
  __paperquayTestGetDocument?: StubGetDocument;
};

let bundleCounter = 0;

async function loadBundledModule<T>(
  entryPoint: string,
  extraStubs: Record<string, string> = {},
): Promise<T> {
  const bundle = await build({
    bundle: true,
    entryPoints: [entryPoint],
    format: 'cjs',
    platform: 'node',
    jsx: 'automatic',
    sourcemap: false,
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', 'react/jsx-runtime'],
    define: { 'import.meta.url': JSON.stringify(import.meta.url) },
    plugins: [
      {
        name: 'long-book-pdf-ui-test-stubs',
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /^pdfjs-dist(\/.*)?$/ }, (args) => ({
            path: args.path,
            namespace: 'stub',
          }));
          pluginBuild.onResolve({ filter: /^lucide-react$/ }, (args) => ({
            path: args.path,
            namespace: 'stub',
          }));
          pluginBuild.onResolve({ filter: /.*/ }, (args) => {
            const base = args.path.replace(/\.(?:tsx?|jsx?)$/, '').split('/').at(-1) ?? '';
            if (args.path in extraStubs) {
              return { path: args.path, namespace: 'stub' };
            }
            if (base in extraStubs) {
              return { path: base, namespace: 'stub' };
            }
            return undefined;
          });
          pluginBuild.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
            if (args.path in extraStubs) {
              return { contents: extraStubs[args.path], loader: 'js' };
            }
            if (args.path.includes('?url')) {
              return { contents: 'export default "";', loader: 'js' };
            }
            if (args.path === 'lucide-react') {
              return {
                contents: `
                  const icon = () => null;
                  export const Activity = icon;
                  export const AlertTriangle = icon;
                  export const Bookmark = icon;
                  export const Check = icon;
                  export const CheckCircle2 = icon;
                  export const ChevronDown = icon;
                  export const ChevronLeft = icon;
                  export const ChevronRight = icon;
                  export const CornerUpLeft = icon;
                  export const Crop = icon;
                  export const Download = icon;
                  export const FilePlus2 = icon;
                  export const FileText = icon;
                  export const Highlighter = icon;
                  export const Images = icon;
                  export const Info = icon;
                  export const ListTree = icon;
                  export const Loader2 = icon;
                  export const MessageSquare = icon;
                  export const MessageSquarePlus = icon;
                  export const MoreHorizontal = icon;
                  export const MousePointer2 = icon;
                  export const PanelLeftClose = icon;
                  export const PanelLeftOpen = icon;
                  export const PenTool = icon;
                  export const Plus = icon;
                  export const Search = icon;
                  export const SunMoon = icon;
                  export const Trash2 = icon;
                  export const Type = icon;
                  export const X = icon;
                  export const ZoomIn = icon;
                  export const ZoomOut = icon;
                `,
                loader: 'js',
              };
            }
            return {
              contents: `
                export function getDocument(init) {
                  if (typeof globalThis.__paperquayTestGetDocument === 'function') {
                    return globalThis.__paperquayTestGetDocument(init);
                  }
                  throw new Error("stub getDocument");
                }
                export const GlobalWorkerOptions = {};
                export const AnnotationMode = { ENABLE_FORMS: 1, ENABLE_STORAGE: 2 };
                export const AnnotationEditorType = { NONE: 0, FREETEXT: 3, HIGHLIGHT: 9, INK: 15 };
                export const AnnotationEditorParamsType = {};
                export class AnnotationEditorUIManager {}
              `,
              loader: 'js',
            };
          });
        },
      },
    ],
  });

  bundleCounter += 1;
  const mod = { exports: {} as T };
  const code = `${bundle.outputFiles[0].text}\n//# sourceURL=longBookPdfViewerUi-${bundleCounter}.cjs`;
  new Function('require', 'module', 'exports', code)(require, mod, mod.exports);
  return mod.exports;
}

function makeFakeCanvasDocument() {
  return {
    createElement(tagName: string) {
      assert.equal(tagName, 'canvas');
      let width = 0;
      let height = 0;
      return {
        get width() {
          return width;
        },
        set width(value: number) {
          width = value;
        },
        get height() {
          return height;
        },
        set height(value: number) {
          height = value;
        },
        getContext() {
          return {
            fillStyle: '',
            fillRect() {},
          };
        },
        toDataURL(mimeType?: string) {
          return `data:${mimeType ?? 'image/png'};base64,CROP_${width}x${height}`;
        },
      };
    },
  };
}

function makeBlock(
  blockId: string,
  pageIndex: number,
  bbox: [number, number, number, number] = [50, 100, 450, 220],
  text = 'sample text',
): PositionedMineruBlock {
  return {
    blockId,
    pageIndex,
    blockIndex: 0,
    type: 'paragraph',
    content: { text },
    bbox,
    bboxCoordinateSystem: 'normalized-1000',
  };
}

// ============================================================================
// 1. B2-3: Active PDF document registry & 1,100-page keepAtLeastOne / pinKey
// ============================================================================

test('B2-3: pdfBlockCrop borrows registered active PDFDocumentProxy without opening a duplicate 1,100-page PDF', async () => {
  const mod = await loadBundledModule<typeof import('../src/features/pdf/pdfBlockCrop.ts')>(
    'src/features/pdf/pdfBlockCrop.ts',
  );

  let getDocumentCalls = 0;
  let activeGetPageCalls = 0;
  let activePageCleanupCalls = 0;
  let activeDocDestroyCalls = 0;

  const originalDocumentDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const originalGetDocument = globalScope.__paperquayTestGetDocument;

  try {
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: makeFakeCanvasDocument(),
    });
    globalScope.__paperquayTestGetDocument = () => {
      getDocumentCalls += 1;
      return {
        promise: Promise.resolve({
          numPages: 1100,
          async getPage() {
            return {
              getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale }),
              render: () => ({ promise: Promise.resolve() }),
              cleanup() {},
            };
          },
          cleanup() {},
          destroy() {},
        }),
      };
    };

    const activeDoc = {
      numPages: 1100,
      async getPage(pageNumber: number) {
        activeGetPageCalls += 1;
        assert.equal(pageNumber, 501);
        return {
          getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale }),
          render: () => ({ promise: Promise.resolve() }),
          cleanup() {
            activePageCleanupCalls += 1;
          },
        };
      },
      cleanup() {},
      destroy() {
        activeDocDestroyCalls += 1;
      },
    } as unknown as import('pdfjs-dist').PDFDocumentProxy;

    const source = { kind: 'local-path' as const, path: 'C:/books/long-1100.pdf' };
    const unregisterPrimary = mod.registerActivePdfDocumentProxy(source, activeDoc);
    const unregisterSecondary = mod.registerActivePdfDocumentProxy(source, activeDoc);

    const crop1 = await mod.getPdfBlockCropDataUrl(source, makeBlock('p500-b1', 500), { format: 'png' });
    assert.ok(crop1?.startsWith('data:image/png;base64,'));
    assert.equal(getDocumentCalls, 0, 'must borrow active viewer PDF without calling getDocument');
    assert.equal(activeGetPageCalls, 1);
    assert.equal(activePageCleanupCalls, 0, 'must not destroy/cleanup shared page of live viewer');
    assert.equal(activeDocDestroyCalls, 0, 'must never destroy the live viewer PDFDocumentProxy');
    assert.equal(mod.getPdfBlockCropCacheStats().activeDocRegistrySize, 1);

    // Unregistering one of two panes still keeps the second active registration intact.
    unregisterPrimary();
    assert.equal(mod.getPdfBlockCropCacheStats().activeDocRegistrySize, 1);

    const crop2 = await mod.getPdfBlockCropDataUrl(
      source,
      makeBlock('p500-b2', 500, [50, 260, 450, 380]),
      { format: 'png' },
    );
    assert.ok(crop2?.startsWith('data:image/png;base64,'));
    assert.equal(getDocumentCalls, 0);
    assert.equal(activeGetPageCalls, 2);

    // After all active registrations unregister, uncached crops fall back cleanly to pdfDocCache.
    unregisterSecondary();
    assert.equal(mod.getPdfBlockCropCacheStats().activeDocRegistrySize, 0);

    const crop3 = await mod.getPdfBlockCropDataUrl(
      source,
      makeBlock('p501-b1', 501, [50, 100, 450, 220]),
      { format: 'png' },
    );
    assert.ok(crop3?.startsWith('data:image/png;base64,'));
    assert.equal(getDocumentCalls, 1);
  } finally {
    mod.clearPdfBlockCropCache();
    globalScope.__paperquayTestGetDocument = originalGetDocument;
    if (originalDocumentDescriptor) {
      Object.defineProperty(globalThis, 'document', originalDocumentDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'document');
    }
  }
});

test('B2-3: fallback pdfDocCache pins and keeps a 1,100-page PDF (141.5 MB > 96 MB) warm across crops and evicts old doc on switch', async () => {
  const mod = await loadBundledModule<typeof import('../src/features/pdf/pdfBlockCrop.ts')>(
    'src/features/pdf/pdfBlockCrop.ts',
  );

  let getDocumentCalls = 0;
  const destroyedDocs: string[] = [];

  const originalDocumentDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const originalGetDocument = globalScope.__paperquayTestGetDocument;

  try {
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: makeFakeCanvasDocument(),
    });
    globalScope.__paperquayTestGetDocument = (init: unknown) => {
      getDocumentCalls += 1;
      const url = (init as { url?: string })?.url ?? `doc-${getDocumentCalls}`;
      return {
        promise: Promise.resolve({
          numPages: 1100,
          async getPage() {
            return {
              getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale }),
              render: () => ({ promise: Promise.resolve() }),
              cleanup() {},
            };
          },
          cleanup() {},
          destroy() {
            destroyedDocs.push(url);
          },
        }),
        destroy: async () => {},
      };
    };

    const sourceA = { kind: 'local-path' as const, path: 'C:/books/book-a-1100.pdf' };
    const sourceB = { kind: 'local-path' as const, path: 'C:/books/book-b-1100.pdf' };

    // Crop page 0 then page 500 of 1,100-page book A -> must reuse the single cached PDFDocumentProxy.
    await mod.getPdfBlockCropDataUrl(sourceA, makeBlock('a-p0', 0), { format: 'png' });
    await mod.getPdfBlockCropDataUrl(sourceA, makeBlock('a-p500', 500), { format: 'png' });

    assert.equal(getDocumentCalls, 1, '1,100-page PDF must stay cached across crops (no immediate eviction)');
    assert.equal(destroyedDocs.length, 0);
    assert.equal(mod.getPdfBlockCropCacheStats().pdfDocCacheSize, 1);

    // Switching to another 1,100-page book pins book B and evicts book A.
    await mod.getPdfBlockCropDataUrl(sourceB, makeBlock('b-p0', 0), { format: 'png' });
    assert.equal(getDocumentCalls, 2);
    assert.equal(destroyedDocs.length, 1, 'previous oversized book must be evicted when switching documents');
    assert.equal(mod.getPdfBlockCropCacheStats().pdfDocCacheSize, 1);
  } finally {
    mod.clearPdfBlockCropCache();
    globalScope.__paperquayTestGetDocument = originalGetDocument;
    if (originalDocumentDescriptor) {
      Object.defineProperty(globalThis, 'document', originalDocumentDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'document');
    }
  }
});

// ============================================================================
// 2. B2-4: Ctrl+Wheel O(1) zoom anchor page resolution
// ============================================================================

test('B2-4: resolveWheelZoomAnchorPage resolves in O(1) via elementFromPoint, _getVisiblePages, or bounded neighbors without scanning 1,100 pages', async () => {
  const mod = await loadBundledModule<typeof import('../src/features/pdf/hooks/usePdfDocumentLifecycle.ts')>(
    'src/features/pdf/hooks/usePdfDocumentLifecycle.ts',
    {
      pdfBlockCrop: 'export const registerActivePdfDocumentProxy = () => () => {};',
      pdfJsAnnotationGuard: 'export const installPdfJsAnnotationGuard = () => {}; export const registerPdfAnnotationUiManager = () => () => {};',
      toastBridge: 'export const emitToast = () => {};',
      paneResizeSession: 'export const isPaneResizeActive = () => false; export const RESIZE_END_EVENT = "pq-resize-end";',
      usePdfAnnotations: 'export const resolveToolMode = () => 0;',
    },
  );

  class FakeElement {
    pageNumber: number;
    top: number;
    bottom: number;
    rectReads = 0;
    children = new Set<FakeElement>();
    constructor(pageNumber: number, top: number, bottom: number) {
      this.pageNumber = pageNumber;
      this.top = top;
      this.bottom = bottom;
    }
    closest(selector: string) {
      return selector === '.page' ? this : null;
    }
    contains(target: FakeElement) {
      return target === this || this.children.has(target);
    }
    getBoundingClientRect() {
      this.rectReads += 1;
      return { left: 0, top: this.top, right: 600, bottom: this.bottom, width: 600, height: this.bottom - this.top };
    }
  }

  const originalElement = globalThis.Element;
  const originalHTMLDivElement = globalThis.HTMLDivElement;
  const originalDocumentDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'document');

  try {
    (globalThis as unknown as Record<string, unknown>).Element = FakeElement;
    (globalThis as unknown as Record<string, unknown>).HTMLDivElement = FakeElement;

    const pages = new Map<number, FakeElement>();
    const viewer = new FakeElement(0, 0, 1_100_000) as FakeElement & {
      querySelectorAllCalls: number;
      querySelector: (sel: string) => FakeElement | null;
      querySelectorAll: () => never[];
    };
    viewer.querySelectorAllCalls = 0;
    for (let p = 1; p <= 1100; p += 1) {
      const pageEl = new FakeElement(p, (p - 540) * 1000, (p - 539) * 1000);
      pages.set(p, pageEl);
      viewer.children.add(pageEl);
    }
    viewer.querySelector = (selector: string) => {
      const match = selector.match(/data-page-number="(\d+)"/);
      return match ? pages.get(Number(match[1])) ?? null : null;
    };
    viewer.querySelectorAll = (): never[] => {
      viewer.querySelectorAllCalls += 1;
      return [];
    };

    // Case A: elementFromPoint hits page 540 directly -> 0 rect reads, 0 querySelectorAll
    let pointTarget: FakeElement | null = pages.get(540)!;
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: {
        elementFromPoint: () => pointTarget,
      },
    });

    const hitA = mod.resolveWheelZoomAnchorPage(
      viewer as unknown as HTMLDivElement,
      { _currentPageNumber: 540 },
      300,
      500,
      540,
    );
    assert.equal(hitA, pages.get(540));
    assert.equal(viewer.querySelectorAllCalls, 0);
    assert.equal(pages.get(1)!.rectReads, 0);
    assert.equal(pages.get(540)!.rectReads, 0);

    // Case B: elementFromPoint misses -> _getVisiblePages() scans only visible views (3 pages)
    pointTarget = null;
    const hitB = mod.resolveWheelZoomAnchorPage(
      viewer as unknown as HTMLDivElement,
      {
        _currentPageNumber: 540,
        _getVisiblePages: () => ({
          views: [
            { div: pages.get(539) },
            { div: pages.get(540) },
            { div: pages.get(541) },
          ],
        }),
      },
      300,
      400,
      540,
    );
    assert.equal(hitB, pages.get(540));
    assert.equal(viewer.querySelectorAllCalls, 0);
    assert.equal(pages.get(1)!.rectReads, 0);

    // Case C: both elementFromPoint & _getVisiblePages absent -> probes only ±2 neighbors around currentPage
    const hitC = mod.resolveWheelZoomAnchorPage(
      viewer as unknown as HTMLDivElement,
      { _currentPageNumber: 539 },
      300,
      450,
      539,
    );
    assert.equal(hitC, pages.get(540));
    assert.equal(viewer.querySelectorAllCalls, 0);
    assert.equal(pages.get(1)!.rectReads, 0);
    assert.equal(pages.get(1100)!.rectReads, 0);
  } finally {
    (globalThis as unknown as Record<string, unknown>).Element = originalElement;
    (globalThis as unknown as Record<string, unknown>).HTMLDivElement = originalHTMLDivElement;
    if (originalDocumentDescriptor) {
      Object.defineProperty(globalThis, 'document', originalDocumentDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'document');
    }
  }
});

// ============================================================================
// 3. B2-4: PdfOutlinePanel virtualization (2,000 items) & O(log M) binary search
// ============================================================================

test('B2-4: buildOutlinePageLookup + findActiveOutlineIdBinarySearch match findActiveOutlineId on 2,000 ordered and unsorted headings', async () => {
  const mod = await loadBundledModule<typeof import('../src/features/pdf/PdfOutlinePanel.tsx')>(
    'src/features/pdf/PdfOutlinePanel.tsx',
  );

  // Build 2,000 ordered headings across 1,100 pages (including multiple headings on the same page).
  const orderedItems: ReaderOutlineItem[] = [];
  for (let i = 0; i < 1000; i += 1) {
    const pageIndex = Math.floor((i * 1100) / 1000);
    orderedItems.push({
      id: `ch-${i}`,
      title: `Chapter ${i + 1}`,
      depth: 1,
      source: 'mineru-heading',
      pageIndex,
      children: [
        {
          id: `sec-${i}`,
          title: `Section ${i + 1}.1`,
          depth: 2,
          source: 'mineru-heading',
          pageIndex,
          children: [],
        },
      ],
    });
  }

  const lookup = mod.buildOutlinePageLookup(orderedItems);
  assert.equal(lookup.isPageSorted, true);
  assert.equal(lookup.entries.length, 2000);

  for (const probePage of [-1, 0, 1, 55, 550, 1098, 1099, 2000]) {
    assert.equal(
      mod.findActiveOutlineIdBinarySearch(lookup, probePage),
      findActiveOutlineId(orderedItems, probePage),
      `mismatch at page ${probePage}`,
    );
  }

  // Unsorted PDF bookmark tree fallback must also match findActiveOutlineId exactly.
  const unsortedItems: ReaderOutlineItem[] = [
    { id: 'u1', title: 'Cover', depth: 1, source: 'pdf-outline', pageIndex: 5, children: [] },
    { id: 'u2', title: 'Back-ref', depth: 1, source: 'pdf-outline', pageIndex: 2, children: [] },
    { id: 'u3', title: 'Appendix', depth: 1, source: 'pdf-outline', pageIndex: 10, children: [] },
  ];
  const unsortedLookup = mod.buildOutlinePageLookup(unsortedItems);
  assert.equal(unsortedLookup.isPageSorted, false);
  for (const probePage of [0, 2, 5, 8, 12]) {
    assert.equal(
      mod.findActiveOutlineIdBinarySearch(unsortedLookup, probePage),
      findActiveOutlineId(unsortedItems, probePage),
    );
  }
});

test('B2-4: PdfOutlinePanel virtualizes 2,000 headings via resolveVirtualWindow instead of mounting all rows', async () => {
  const mod = await loadBundledModule<typeof import('../src/features/pdf/PdfOutlinePanel.tsx')>(
    'src/features/pdf/PdfOutlinePanel.tsx',
  );

  const items: ReaderOutlineItem[] = Array.from({ length: 2000 }, (_, index) => ({
    id: `heading-${index}`,
    title: `Heading ${index + 1}`,
    depth: 1,
    source: 'mineru-heading',
    pageIndex: Math.floor(index / 2),
    children: [],
  }));

  const html = ReactDOMServer.renderToStaticMarkup(
    React.createElement(mod.PdfOutlinePanel, {
      items,
      loading: false,
      currentPage: 1,
      collapsedIds: new Set<string>(),
      onToggleCollapsed() {},
      onNavigate() {},
      canGoBack: false,
      onGoBack() {},
      l: (zh: string) => zh,
    }),
  );

  const mountedRows = (html.match(/class="pq-outline-row"/g) ?? []).length;
  assert.ok(mountedRows > 0 && mountedRows <= 40, `expected virtualized row count <= 40, got ${mountedRows}`);
  assert.match(html, /padding-bottom:\d+px/, 'virtualized list should reserve bottom spacer height');

  const source = readFileSync(path.join(process.cwd(), 'src/features/pdf/PdfOutlinePanel.tsx'), 'utf8');
  assert.equal(
    source.includes('target.offsetTop'),
    false,
    'active-row auto-scroll must use index * OUTLINE_ROW_ESTIMATE_PX instead of offsetTop reflow',
  );
});

// ============================================================================
// 4. B2-4: usePdfScrollRestore quantization & fast anchor page + usePdfThumbnails
// ============================================================================

test('B2-4: quantizeReadingProgressRatio quantizes to 1/500 steps so micro-scrolling 1,100 pages avoids redundant updates', async () => {
  const mod = await loadBundledModule<typeof import('../src/features/pdf/hooks/usePdfScrollRestore.ts')>(
    'src/features/pdf/hooks/usePdfScrollRestore.ts',
    {
      usePdfOutline: 'export const loadOutlineCollapsedIds = () => new Set();',
    },
  );

  assert.equal(mod.READING_PROGRESS_QUANTIZE_STEPS, 500);
  assert.equal(mod.quantizeReadingProgressRatio(Number.NaN), 0);
  assert.equal(mod.quantizeReadingProgressRatio(-0.5), 0);
  assert.equal(mod.quantizeReadingProgressRatio(1.5), 1);

  // Within 1 page of a 1,100-page book, small progress increments stay in the same quantized bucket.
  const p1 = mod.quantizeReadingProgressRatio(500.0 / 1100);
  const p2 = mod.quantizeReadingProgressRatio(500.1 / 1100);
  const p3 = mod.quantizeReadingProgressRatio(500.2 / 1100);
  assert.equal(p1, p2);
  assert.equal(p2, p3);

  // Moving 3+ pages crosses a 0.002 step boundary.
  const pFar = mod.quantizeReadingProgressRatio(504 / 1100);
  assert.notEqual(p1, pFar);
});

test('B2-4: resolveFastScrollAnchorPage uses pdfViewer._currentPageNumber + offsetTop/clientHeight without elementsFromPoint', async () => {
  const mod = await loadBundledModule<typeof import('../src/features/pdf/hooks/usePdfScrollRestore.ts')>(
    'src/features/pdf/hooks/usePdfScrollRestore.ts',
    {
      usePdfOutline: 'export const loadOutlineCollapsedIds = () => new Set();',
    },
  );

  let elementsFromPointCalls = 0;
  let rectCalls = 0;
  const originalDocumentDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'document');

  try {
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: {
        elementsFromPoint() {
          elementsFromPointCalls += 1;
          return [];
        },
      },
    });

    const page42Div = {
      dataset: { pageNumber: '42' },
      offsetTop: 41_000,
      clientHeight: 1_000,
      offsetHeight: 1_000,
      getBoundingClientRect() {
        rectCalls += 1;
        return { top: 0, bottom: 1000, width: 600, height: 1000 };
      },
    } as unknown as HTMLDivElement;

    const viewer = {
      querySelector: () => null,
      contains: () => true,
    } as unknown as HTMLDivElement;
    const container = {
      scrollTop: 41_350,
      getBoundingClientRect() {
        rectCalls += 1;
        return { left: 0, top: 0, width: 600, height: 800 };
      },
    } as unknown as HTMLDivElement;
    const pagesArray = new Array(50);
    pagesArray[41] = { div: page42Div };

    const fastResult = mod.resolveFastScrollAnchorPage(
      container,
      viewer,
      { _currentPageNumber: 42, _pages: pagesArray },
      1,
    );
    assert.equal(fastResult.page, 42);
    assert.equal(fastResult.pageElement, page42Div);
    assert.equal(elementsFromPointCalls, 0, 'fast path must not call document.elementsFromPoint');
    assert.equal(rectCalls, 0, 'fast path must not trigger getBoundingClientRect');

    // When container jumps far away from stale _currentPageNumber, falls back to elementsFromPoint.
    const jumpedContainer = {
      ...container,
      scrollTop: 950_000,
    } as unknown as HTMLDivElement;
    mod.resolveFastScrollAnchorPage(
      jumpedContainer,
      viewer,
      { _currentPageNumber: 42, _pages: pagesArray },
      42,
    );
    assert.equal(elementsFromPointCalls, 1, 'stale _currentPageNumber must fall back to elementsFromPoint');
  } finally {
    if (originalDocumentDescriptor) {
      Object.defineProperty(globalThis, 'document', originalDocumentDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'document');
    }
  }
});

test('B2-4: buildPrioritizedThumbnailPageIndexes prioritizes scrolled thumbnail viewport pages on a 1,100-page book', async () => {
  const mod = await loadBundledModule<typeof import('../src/features/pdf/hooks/usePdfThumbnails.ts')>(
    'src/features/pdf/hooks/usePdfThumbnails.ts',
    {
      useWheelScrollDelegate: 'export const useWheelScrollDelegate = () => undefined;',
    },
  );

  const indexes = mod.buildPrioritizedThumbnailPageIndexes(1100, 1, {
    startPage: 800,
    endPage: 814,
  });

  assert.ok(indexes.length <= MAX_EAGER_THUMBNAILS);
  // First 15 entries must be 0-based pages 799..813 (scrolled viewport first!)
  assert.deepEqual(
    indexes.slice(0, 15),
    Array.from({ length: 15 }, (_, offset) => 799 + offset),
  );
  // No duplicates
  assert.equal(new Set(indexes).size, indexes.length);

  // Without visibleRange, preserves default leading + focus neighborhood.
  const defaultIndexes = mod.buildPrioritizedThumbnailPageIndexes(1100, 1, null);
  assert.equal(defaultIndexes[0], 0);
});

// ============================================================================
// 5. B1-5: React.memo coverage, PdfPageOverlay store selector & PdfViewer contracts
// ============================================================================

test('B1-5: PdfViewerToolbar, PdfReadingHeatmapBar, PdfAnnotationLayer, PdfPageOverlay, and PdfThumbnailSidebar are wrapped with React.memo', async () => {
  const REACT_MEMO_TYPE = Symbol.for('react.memo');

  const [toolbarMod, heatmapMod, annotationMod, overlayMod, thumbMod] = await Promise.all([
    loadBundledModule<typeof import('../src/features/pdf/PdfViewerToolbar.tsx')>(
      'src/features/pdf/PdfViewerToolbar.tsx',
      {
        paneResizeSession: 'export const isPaneResizeActive = () => false; export const RESIZE_END_EVENT = "pq-resize-end";',
      },
    ),
    loadBundledModule<typeof import('../src/features/pdf/PdfReadingHeatmapBar.tsx')>(
      'src/features/pdf/PdfReadingHeatmapBar.tsx',
    ),
    loadBundledModule<typeof import('../src/features/pdf/PdfAnnotationLayer.tsx')>(
      'src/features/pdf/PdfAnnotationLayer.tsx',
      {
        desktop: 'export const selectSavePdfPath = async () => null; export const writeLocalBinaryFile = async () => {};',
        notes: 'export const createNote = async () => {}; export const listAllNotes = async () => [];',
        uiLanguage: 'export const useLocaleText = () => (zh) => zh;',
      },
    ),
    loadBundledModule<typeof import('../src/features/pdf/PdfPageOverlay.tsx')>(
      'src/features/pdf/PdfPageOverlay.tsx',
    ),
    loadBundledModule<typeof import('../src/features/pdf/PdfThumbnailSidebar.tsx')>(
      'src/features/pdf/PdfThumbnailSidebar.tsx',
    ),
  ]);

  assert.equal((toolbarMod.PdfViewerToolbar as unknown as { $$typeof?: symbol }).$$typeof, REACT_MEMO_TYPE);
  assert.equal((heatmapMod.PdfReadingHeatmapBar as unknown as { $$typeof?: symbol }).$$typeof, REACT_MEMO_TYPE);
  assert.equal((annotationMod.PdfAnnotationLayer as unknown as { $$typeof?: symbol }).$$typeof, REACT_MEMO_TYPE);
  assert.equal((overlayMod.PdfPageOverlay as unknown as { $$typeof?: symbol }).$$typeof, REACT_MEMO_TYPE);
  assert.equal((thumbMod.PdfThumbnailSidebar as unknown as { $$typeof?: symbol }).$$typeof, REACT_MEMO_TYPE);
});

test('B1-5: PdfPageOverlay subscribes to useReaderHoverStore with page-scoped selection so only the hovered page highlights', async () => {
  const overlayMod = await loadBundledModule<typeof import('../src/features/pdf/PdfPageOverlay.tsx')>(
    'src/features/pdf/PdfPageOverlay.tsx',
  );
  const hoverStoreMod = await loadBundledModule<typeof import('../src/stores/useReaderHoverStore.ts')>(
    'src/stores/useReaderHoverStore.ts',
  );

  // Verify the component source subscribes via pageBlockIdSet selector on useReaderHoverStore
  const overlaySource = readFileSync(path.join(process.cwd(), 'src/features/pdf/PdfPageOverlay.tsx'), 'utf8');
  assert.match(overlaySource, /useReaderHoverStore/);
  assert.match(overlaySource, /pageBlockIdSet\.has/);

  // Verify legacy fallback (without tabId) still highlights hoveredBlockId prop cleanly
  const page0Blocks = [makeBlock('p0-b1', 0), makeBlock('p0-b2', 0, [50, 300, 450, 420])];
  const htmlLegacy = ReactDOMServer.renderToStaticMarkup(
    React.createElement(overlayMod.PdfPageOverlay, {
      pageIndex: 0,
      originalPage: { width: 600, height: 800 },
      renderedPage: { width: 600, height: 800 },
      pageBlocks: page0Blocks,
      pageAnnotations: [],
      activeBlockId: null,
      hoveredBlockId: 'p0-b1',
      selectedAnnotationId: null,
      activeHighlight: null,
      activeHighlightSource: null,
      allowLinkedInteractions: true,
      l: (zh: string) => zh,
    }),
  );
  assert.match(htmlLegacy, /aria-label="p0-b1"/);
  assert.doesNotMatch(htmlLegacy, /aria-label="p0-b2"/);

  // Verify store selector behavior directly: updating hover to p0-b1 leaves page 1 selector output identical (null)
  const page0Set = new Set(['p0-b1', 'p0-b2']);
  const page1Set = new Set(['p1-b1', 'p1-b2']);
  const selectForPage = (tabId: string, set: Set<string>) => (state: { hoveredBlockByTab: Record<string, string | null> }) => {
    const hovered = state.hoveredBlockByTab[tabId] ?? null;
    return hovered && set.has(hovered) ? hovered : null;
  };

  let page0Notifications = 0;
  let page1Notifications = 0;
  let prevPage0 = selectForPage('tab-1', page0Set)(hoverStoreMod.useReaderHoverStore.getState());
  let prevPage1 = selectForPage('tab-1', page1Set)(hoverStoreMod.useReaderHoverStore.getState());

  const unsub = hoverStoreMod.useReaderHoverStore.subscribe((state) => {
    const next0 = selectForPage('tab-1', page0Set)(state);
    if (!Object.is(next0, prevPage0)) {
      prevPage0 = next0;
      page0Notifications += 1;
    }
    const next1 = selectForPage('tab-1', page1Set)(state);
    if (!Object.is(next1, prevPage1)) {
      prevPage1 = next1;
      page1Notifications += 1;
    }
  });

  try {
    hoverStoreMod.setHoveredBlock('tab-1', 'p0-b1');
    hoverStoreMod.setHoveredBlock('tab-1', 'p0-b2');
    assert.equal(page0Notifications, 2);
    assert.equal(page1Notifications, 0, 'non-hovered page must see zero selector changes');

    hoverStoreMod.setHoveredBlock('tab-1', 'p1-b1');
    assert.equal(page0Notifications, 3, 'previous page clears hover once');
    assert.equal(page1Notifications, 1, 'newly hovered page updates once');
  } finally {
    unsub();
    hoverStoreMod.clearTabHover('tab-1');
  }
});

test('B1-5 / B2-4: usePdfBlockOverlay keeps pointer listeners stable across pageHosts changes, coalesces pointermove in rAF, caches hasText, and writes tab hover to store', async () => {
  const overlaySource = readFileSync(
    path.join(process.cwd(), 'src/features/pdf/hooks/usePdfBlockOverlay.tsx'),
    'utf8',
  );
  const viewerSource = readFileSync(
    path.join(process.cwd(), 'src/features/pdf/PdfViewer.tsx'),
    'utf8',
  );
  const outlineHookSource = readFileSync(
    path.join(process.cwd(), 'src/features/pdf/hooks/usePdfOutline.ts'),
    'utf8',
  );

  // 1. pageHosts must NOT be in the pointer listener effect dependency array
  const pointerEffectMatch = overlaySource.match(
    /viewer\.addEventListener\('pointermove',[\s\S]*?\}, \[([\s\S]*?)\]\);/,
  );
  assert.ok(pointerEffectMatch, 'expected pointer event useEffect in usePdfBlockOverlay.tsx');
  assert.equal(
    /\bpageHosts\b/.test(pointerEffectMatch[1]),
    false,
    'pageHosts must be removed from pointer listener useEffect deps (read pageHostsRef.current instead)',
  );
  assert.match(overlaySource, /pageHostsRef\.current\[pageTarget\.pageIndex\]/);

  // 2. handlePointerMove must coalesce hit-testing into requestAnimationFrame
  assert.match(overlaySource, /const handlePointerMove = \(event: PointerEvent\) => \{[\s\S]*?pendingMove = \{[\s\S]*?requestAnimationFrame\(runPendingMoveHitTest\)/);

  // 3. hasText WeakMap cache populated alongside blocksByPage
  assert.match(overlaySource, /blockHasTextCache = new WeakMap/);

  // 4. tabId routes hover updates to setHoveredBlock(tabId, ...)
  assert.match(overlaySource, /setHoveredBlock\(tabId,\s*nextBlockId\)/);

  // 5. PdfViewer pre-groups notes by page and avoids inline notes.filter / inline renderedPage literals
  assert.equal(viewerSource.includes('notes.filter('), false, 'PdfViewer must use pre-grouped notesByPage Map');
  assert.match(viewerSource, /notesByPage/);
  assert.match(viewerSource, /renderedPageByIndex\.get\(pageIndex\)/);
  assert.match(viewerSource, /pageActiveBlockId/);
  assert.match(viewerSource, /onVisibleRangeChange=\{handleVisibleRangeChange\}/);
  assert.match(viewerSource, /tabId\?: string/);
  assert.match(viewerSource, /blockById\?: ReadonlyMap<string, PositionedMineruBlock>/);
  assert.match(viewerSource, /onPageCountChange\?: \(pageCount: number\) => void/);

  // 6. usePdfOutline uses O(1) blockById lookup before falling back to linear find
  assert.match(outlineHookSource, /blockByIdRef\.current\?\.get\(item\.blockId\)/);
});

test('B1-5: usePdfBlockOverlay runtime rAF coalescing executes only 1 hit-test for 10 pointermoves and writes to hover store', async () => {
  let extractCalls = 0;
  let hitTestCalls = 0;

  const hoverStoreMod = await loadBundledModule<typeof import('../src/stores/useReaderHoverStore.ts')>(
    'src/stores/useReaderHoverStore.ts',
  );
  const overlayMod = await loadBundledModule<typeof import('../src/features/pdf/hooks/usePdfBlockOverlay.tsx')>(
    'src/features/pdf/hooks/usePdfBlockOverlay.tsx',
    {
      useReaderHoverStore: `
        export const getHoveredBlockId = (tabId) => globalThis.__pqTestHoverStore.getHoveredBlockId(tabId);
        export const setHoveredBlock = (tabId, blockId) => globalThis.__pqTestHoverStore.setHoveredBlock(tabId, blockId);
      `,
      mineru: `
        export const extractTranslatableMarkdownFromMineruBlock = () => '';
        export const extractTextFromMineruBlock = (block) => {
          globalThis.__pqTestExtractCalls += 1;
          return typeof block?.content?.text === 'string' ? block.content.text : '';
        };
        export const resolveMineruBlockContentSource = (block) => block;
      `,
      pdfPageDomUtils: `
        export const arePageHostsEqual = () => true;
        export const ensurePageOverlayElement = (el) => el;
        export const getPageTargetFromEvent = (target) => ({ pageElement: target, pageIndex: 0 });
        export const getRenderedPageSize = () => ({ width: 600, height: 800 });
        export const hasActiveTextSelection = () => false;
        export const isAnnotationUiTarget = () => false;
        export const resolveBlockClientRect = () => undefined;
        export const resolvePdfBlockHitByPoint = (clientX, _clientY, _el, pageBlocks, _orig, _rend, resolveSource, hasText) => {
          globalThis.__pqTestHitTestCalls += 1;
          const block = clientX > 200 ? pageBlocks[1] : pageBlocks[0];
          if (!block) return null;
          hasText(resolveSource(block));
          return { block, anchorBlock: block };
        };
      `,
      pdfBlockCrop: 'export const getPdfBlockCropDataUrl = async () => null;',
      usePdfDocumentLifecycle: 'export const resolveOverlayOriginalPage = () => ({ width: 600, height: 800 });',
      paneResizeSession: 'export const RESIZING_BODY_CLASS = "pq-resizing"; export const RESIZE_END_EVENT = "pq-resize-end"; export const isPaneResizeActive = () => false;',
      blockTypeLabel: 'export const askAboutBlockLabel = () => "Ask";',
    },
  );

  const g = globalThis as unknown as Record<string, unknown>;
  g.__pqTestHoverStore = hoverStoreMod;
  g.__pqTestExtractCalls = 0;
  g.__pqTestHitTestCalls = 0;

  const originalWindow = globalThis.window;
  const originalResizeObserver = globalThis.ResizeObserver;
  const originalMutationObserver = globalThis.MutationObserver;

  const frames = new Map<number, () => void>();
  let frameSeq = 0;
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  let addListenerCalls = 0;
  let removeListenerCalls = 0;

  const viewer = {
    querySelector: () => null,
    contains: () => true,
    addEventListener(type: string, fn: (event: unknown) => void) {
      addListenerCalls += 1;
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener(type: string, fn: (event: unknown) => void) {
      removeListenerCalls += 1;
      listeners.get(type)?.delete(fn);
    },
  };

  class NoopObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  // Minimal React hook runner
  const dispatcher = React.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED.ReactCurrentDispatcher;
  type HookSlot = { value?: unknown; deps?: unknown[]; effect?: () => void | (() => void); cleanup?: void | (() => void); pending?: boolean };
  const hooks: HookSlot[] = [];
  let cursor = 0;
  const sameDeps = (a?: unknown[], b?: unknown[]) =>
    Boolean(a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i])));
  const mockDispatcher = {
    useState(init: unknown) {
      const slot = hooks[cursor++] ?? (hooks[cursor - 1] = {});
      if (!('value' in slot)) {
        slot.value = typeof init === 'function' ? (init as () => unknown)() : init;
      }
      const setter = (next: unknown) => {
        slot.value = typeof next === 'function' ? (next as (prev: unknown) => unknown)(slot.value) : next;
      };
      return [slot.value, setter];
    },
    useRef(init: unknown) {
      const slot = hooks[cursor++] ?? (hooks[cursor - 1] = {});
      return slot.value ?? (slot.value = { current: init });
    },
    useMemo(factory: () => unknown, deps?: unknown[]) {
      const slot = hooks[cursor++] ?? (hooks[cursor - 1] = {});
      if (!sameDeps(slot.deps, deps)) {
        slot.value = factory();
        slot.deps = deps;
      }
      return slot.value;
    },
    useCallback(fn: unknown, deps?: unknown[]) {
      return mockDispatcher.useMemo(() => fn, deps);
    },
    useEffect(effect: () => void | (() => void), deps?: unknown[]) {
      const slot = hooks[cursor++] ?? (hooks[cursor - 1] = {});
      if (!sameDeps(slot.deps, deps)) {
        slot.effect = effect;
        slot.deps = deps;
        slot.pending = true;
      }
    },
  };

  try {
    (globalThis as unknown as Record<string, unknown>).window = {
      addEventListener() {},
      removeEventListener() {},
      requestAnimationFrame(cb: () => void) {
        const id = ++frameSeq;
        frames.set(id, cb);
        return id;
      },
      cancelAnimationFrame(id: number) {
        frames.delete(id);
      },
      setTimeout() { return 1; },
      clearTimeout() {},
    };
    (globalThis as unknown as Record<string, unknown>).ResizeObserver = NoopObserver;
    (globalThis as unknown as Record<string, unknown>).MutationObserver = NoopObserver;

    const blocks = [
      makeBlock('p0-b1', 0, [50, 100, 180, 200], 'Block one'),
      makeBlock('p0-b2', 0, [220, 100, 450, 200], 'Block two'),
    ];
    const externalBlockById = new Map(blocks.map((b) => [b.blockId, b]));
    let parentHoverCalls = 0;

    const runHook = () => {
      cursor = 0;
      const prev = dispatcher.current;
      dispatcher.current = mockDispatcher;
      try {
        return overlayMod.usePdfBlockOverlay({
          active: true,
          activeBlockId: null,
          activeHighlight: null,
          activeRef: { current: true },
          annotations: [],
          blockById: externalBlockById,
          blockClickOpensQuickActions: false,
          blocks,
          clearPendingBlockSelect() {},
          containerRef: { current: null },
          currentPage: 1,
          documentInit: null,
          editorToolRef: { current: 'none' },
          l: (zh: string) => zh,
          onBlockHover: () => {
            parentHoverCalls += 1;
          },
          onBlockSelect() {},
          pageCount: 10,
          pageSizes: { 0: { width: 600, height: 800 } },
          pdfViewerRef: { current: null },
          pendingBlockSelectTimerRef: { current: null },
          requestPageSize() {},
          resolveOriginalPageForSources: () => ({ width: 600, height: 800 }),
          retrySavedScrollRestoreRef: { current: () => {} },
          sourceSignature: 'local:test.pdf',
          source: null,
          tabId: 'tab-raf-test',
          viewerRef: { current: viewer as unknown as HTMLDivElement },
        });
      } finally {
        dispatcher.current = prev;
      }
    };

    const result = runHook();
    assert.equal(result.blockById, externalBlockById, 'must reuse external blockById Map without rebuilding');

    // Commit effects
    for (const slot of hooks) {
      if (slot.pending) {
        slot.pending = false;
        slot.cleanup = slot.effect?.();
      }
    }

    extractCalls = Number(g.__pqTestExtractCalls);
    assert.equal(extractCalls, 2, 'hasText precomputed once per block during blocksByPage build');
    assert.equal(addListenerCalls, 6);

    // Fire 10 pointermove events before the next animation frame
    const pointerMoveHandlers = [...(listeners.get('pointermove') ?? [])];
    assert.equal(pointerMoveHandlers.length, 1);
    for (let i = 0; i < 10; i += 1) {
      pointerMoveHandlers[0]({
        buttons: 0,
        target: {},
        clientX: i === 9 ? 300 : 100,
        clientY: 150,
      });
    }

    // Hit-test must NOT have run synchronously during pointermove!
    assert.equal(Number(g.__pqTestHitTestCalls), 0);

    // Flush single rAF -> exactly 1 hit-test for the latest event (clientX=300 -> p0-b2)
    const queued = [...frames.values()];
    frames.clear();
    for (const cb of queued) cb();

    hitTestCalls = Number(g.__pqTestHitTestCalls);
    assert.equal(hitTestCalls, 1, '10 pointermoves in one frame must coalesce to 1 hit-test');
    assert.equal(
      Number(g.__pqTestExtractCalls),
      extractCalls,
      'pointermove hot path must NOT call extractTextFromMineruBlock (cached in WeakMap)',
    );
    assert.equal(hoverStoreMod.getHoveredBlockId('tab-raf-test'), 'p0-b2');
    assert.equal(parentHoverCalls, 0, 'tabId mode must write to store without triggering parent onBlockHover');

    // Cleanup effects
    for (const slot of hooks) {
      if (typeof slot.cleanup === 'function') {
        slot.cleanup();
      }
    }
    assert.equal(removeListenerCalls, 6);
    assert.equal(hoverStoreMod.getHoveredBlockId('tab-raf-test'), null);
  } finally {
    hoverStoreMod.clearTabHover('tab-raf-test');
    delete g.__pqTestHoverStore;
    delete g.__pqTestExtractCalls;
    delete g.__pqTestHitTestCalls;
    (globalThis as unknown as Record<string, unknown>).window = originalWindow;
    (globalThis as unknown as Record<string, unknown>).ResizeObserver = originalResizeObserver;
    (globalThis as unknown as Record<string, unknown>).MutationObserver = originalMutationObserver;
  }
});
