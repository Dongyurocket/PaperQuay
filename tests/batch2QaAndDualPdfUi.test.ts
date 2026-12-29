import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

test.after(stopEsbuild);

const repoRoot = path.resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const read = (relativePath: string) => fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');

test('RDR-03: sidebar QA empty state uses scroll-safe centering and a single research column at every width', () => {
  const sidebar = read('src/features/reader/assistantSidebarChat.tsx');
  const modes = read('src/features/reader/chat/QaResearchModeBar.tsx');
  assert.match(sidebar, /className="flex min-h-full flex-col"/);
  assert.match(sidebar, /className="pq-msg-in mx-auto my-auto/);
  assert.doesNotMatch(sidebar, /className="flex min-h-full items-center justify-center"/);
  assert.match(modes, /data-testid="qa-empty-research-modes" className="grid grid-cols-1 gap-2"/);
  assert.match(modes, /flex min-w-0 flex-col items-start break-words/);
  assert.doesNotMatch(sidebar, /suggestionPrompts\.map/);
});

test('RDR-05: TranslatedPdfPane uses real PdfViewer zoom controller, container-query narrow header, variant selector, and focus-visible rings', async () => {
  const paneSource = read('src/features/reader/TranslatedPdfPane.tsx');
  const workspaceSource = read('src/features/reader/ReaderWorkspace.tsx');
  const css = read('src/app/index.css');

  // No fake synthetic KeyboardEvent zoom hack and no bare outline-none.
  assert.equal(paneSource.includes('new KeyboardEvent'), false, 'must not fake zoom with synthetic KeyboardEvent');
  assert.equal(/\boutline-none\b/.test(paneSource.replace(/focus-visible:outline-none/g, '')), false, 'no bare outline-none on controls');
  assert.match(paneSource, /pq-translated-pane-header/);
  assert.match(paneSource, /pq-translated-pane-title/);
  assert.match(paneSource, /pq-translated-pane-filename/);
  assert.match(css, /\.pq-translated-pane-header\s*\{[\s\S]*container-name:\s*translatedheader;/);
  assert.match(workspaceSource, /buildTranslatedPdfOptions\(currentDocument, l\)/);

  // JSDOM behavioral verification of TranslatedPdfPane wired to a PdfViewer zoom controller.
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  });
  const previousGlobals: Record<string, unknown> = {};
  for (const name of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'Event', 'MouseEvent', 'IS_REACT_ACT_ENVIRONMENT']) {
    previousGlobals[name] = (globalThis as Record<string, unknown>)[name];
  }
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  const zoomEvents: string[] = [];
  (globalThis as unknown as Record<string, unknown>).__pqTranslatedPaneMock = {
    recordZoom: (action: string) => zoomEvents.push(action),
  };

  const React = require('react');
  const { act } = React;
  const { createRoot } = require('react-dom/client');

  const bundle = await build({
    entryPoints: ['src/features/reader/TranslatedPdfPane.tsx'],
    absWorkingDir: repoRoot,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    external: ['react', 'react/*', 'react-dom', 'react-dom/*'],
    write: false,
    logLevel: 'silent',
    plugins: [{
      name: 'translated-pane-behavioral-fixtures',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /.*/ }, (args) => {
          if (!args.importer) return undefined;
          if (args.path === 'lucide-react') return { path: 'lucide-react', namespace: 'stub' };
          if (args.path.endsWith('/PdfViewer') || args.path.endsWith('/PdfViewer.tsx')) {
            return { path: 'PdfViewer', namespace: 'stub' };
          }
          if (args.path.includes('uiLanguage')) return { path: 'uiLanguage', namespace: 'stub' };
          return undefined;
        });
        pluginBuild.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
          if (args.path === 'lucide-react') {
            return {
              loader: 'js',
              contents: ['MoreHorizontal', 'Check', 'BookCopy', 'FilePlus2', 'Link2', 'Maximize2', 'Minus', 'Plus', 'Sparkles', 'Unlink2']
                .map((n) => `export const ${n} = () => null;`)
                .join('\n'),
            };
          }
          if (args.path === 'uiLanguage') {
            return { loader: 'js', contents: 'const l = (zh) => zh; export const useLocaleText = () => l;' };
          }
          return {
            loader: 'js',
            contents: `
              import React from 'react';
              export default function MockPdfViewer({ onPageCountChange, onPageChange, zoomControllerRef, onZoomLabelChange, source }) {
                const [scale, setScale] = React.useState(100);
                React.useEffect(() => {
                  onPageCountChange?.(8);
                  onPageChange?.(2);
                }, [onPageCountChange, onPageChange, source?.path]);
                React.useEffect(() => {
                  if (!zoomControllerRef) return;
                  zoomControllerRef.current = {
                    zoomIn: () => {
                      globalThis.__pqTranslatedPaneMock.recordZoom('zoomIn');
                      setScale((s) => s + 10);
                    },
                    zoomOut: () => {
                      globalThis.__pqTranslatedPaneMock.recordZoom('zoomOut');
                      setScale((s) => s - 10);
                    },
                    setZoomPreset: (preset) => {
                      globalThis.__pqTranslatedPaneMock.recordZoom('preset:' + preset);
                      onZoomLabelChange?.(preset === 'page-fit' ? '适合页面' : '100%');
                    },
                  };
                  return () => { zoomControllerRef.current = null; };
                }, [zoomControllerRef, onZoomLabelChange]);
                React.useEffect(() => {
                  onZoomLabelChange?.(scale + '%');
                }, [scale, onZoomLabelChange]);
                return React.createElement('div', { 'data-testid': 'mock-pdf-viewer', 'data-source': source?.path ?? '' });
              }
            `,
          };
        });
      },
    }],
  });

  const compiled = { exports: {} as { default: unknown } };
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, compiled, compiled.exports);
  const TranslatedPdfPane = compiled.exports.default;

  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  let selectedVariant = 'attachment:first';
  let variantLabel = '译版 · zh-CN · 单栏译文';
  let syncEnabled = true;

  const renderPane = async () => {
    await act(async () => {
      root.render(React.createElement(TranslatedPdfPane, {
        workspaceKey: 'native-library:p1',
        translatedPdfPath: 'C:/translations/shared.pdf',
        attachmentId: selectedVariant.slice('attachment:'.length),
        variantLabel,
        fileName: 'very-long-translated-aerodynamics-paper-filename-2026.pdf',
        translatedPdfVariants: [
          { path: 'C:/translations/shared.pdf', attachmentId: 'first', label: variantLabel },
          { path: 'C:/translations/shared.pdf', attachmentId: 'second', label: '译版 · pt-BR · 双栏对照' },
        ],
        onTranslatedPdfVariantChange: (nextPath: string) => {
          selectedVariant = nextPath;
        },
        syncEnabled,
        onSyncEnabledChange: (next: boolean) => {
          syncEnabled = next;
        },
        active: true,
        smoothScroll: true,
        softPageShadow: true,
      }));
    });
  };

  try {
    await renderPane();

    // Header keeps Page indicator shrink-0 whitespace-nowrap & separate from container-hidden title/filename.
    const pageIndicator = container.querySelector('[data-testid="translated-pdf-page-indicator"]');
    assert.ok(pageIndicator, 'page indicator renders');
    assert.match(pageIndicator.textContent ?? '', /第 2\/8 页/);
    assert.ok(pageIndicator.className.includes('shrink-0'));
    assert.ok(pageIndicator.className.includes('whitespace-nowrap'));

    // Zoom buttons genuinely call PdfViewer's zoomControllerRef and sync live zoomLabel!
    const zoomLabelEl = container.querySelector('[data-testid="translated-pdf-zoom-label"]');
    assert.equal(zoomLabelEl?.textContent, '100%');

    const zoomInBtn = container.querySelector('button[aria-label="放大"]') as HTMLButtonElement;
    const zoomOutBtn = container.querySelector('button[aria-label="缩小"]') as HTMLButtonElement;
    const fitBtn = container.querySelector('button[aria-label="适合页面"]') as HTMLButtonElement;
    assert.ok(zoomInBtn && zoomOutBtn && fitBtn);

    await act(async () => { zoomInBtn.click(); });
    assert.equal(zoomLabelEl?.textContent, '110%');

    await act(async () => { zoomOutBtn.click(); });
    assert.equal(zoomLabelEl?.textContent, '100%');

    await act(async () => { fitBtn.click(); });
    assert.equal(zoomLabelEl?.textContent, '适合页面');

    assert.deepEqual(zoomEvents, ['zoomIn', 'zoomOut', 'preset:page-fit']);

    // Multi-translation variant selector switches cleanly.
    const select = container.querySelector('select[aria-label="选择译版 PDF"]') as HTMLSelectElement;
    assert.ok(select);
    await act(async () => {
      select.value = 'attachment:second';
      select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    });
    assert.equal(selectedVariant, 'attachment:second');
    variantLabel = '译版 · pt-BR · 双栏对照';
    await renderPane();
    assert.equal(select.value, selectedVariant);
    assert.equal(container.querySelector('.pq-translated-pane-title')?.textContent, variantLabel);
    assert.equal(container.querySelector('.pq-translated-pane-filename')?.getAttribute('title'),
      'very-long-translated-aerodynamics-paper-filename-2026.pdf');

    // Sync scroll toggle works.
    const syncBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('滚动同步'),
    ) as HTMLButtonElement;
    assert.ok(syncBtn);
    await act(async () => { syncBtn.click(); });
    assert.equal(syncEnabled, false);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    Object.assign(globalThis, previousGlobals);
    delete (globalThis as unknown as Record<string, unknown>).__pqTranslatedPaneMock;
  }
});

test('RDR-05: real PdfViewer wires zoomControllerRef directly to PDF.js increaseScale, decreaseScale, and currentScaleValue', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  });
  const previousGlobals: Record<string, unknown> = {};
  for (const name of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'Event', 'IS_REACT_ACT_ENVIRONMENT']) {
    previousGlobals[name] = (globalThis as Record<string, unknown>)[name];
  }
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  const pdfViewerCalls: string[] = [];
  const fakePdfViewer = {
    currentScaleValue: 'page-width',
    increaseScale() { pdfViewerCalls.push('increaseScale'); },
    decreaseScale() { pdfViewerCalls.push('decreaseScale'); },
    update() { pdfViewerCalls.push(`update:${this.currentScaleValue}`); },
  };
  const reportedZoomLabels: string[] = [];
  (globalThis as unknown as Record<string, unknown>).__pqPdfViewerZoomTest = {
    fakePdfViewer,
  };

  const React = require('react');
  const { act } = React;
  const { createRoot } = require('react-dom/client');

  const bundle = await build({
    entryPoints: ['src/features/pdf/PdfViewer.tsx'],
    absWorkingDir: repoRoot,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    external: ['react', 'react/*', 'react-dom', 'react-dom/*'],
    loader: { '.css': 'empty' },
    write: false,
    logLevel: 'silent',
    plugins: [{
      name: 'pdfviewer-zoom-handle-fixtures',
      setup(pluginBuild) {
        const stubMap: Record<string, string> = {
          'lucide-react': 'export const Bookmark = () => null; export const Images = () => null; export const ListTree = () => null;',
          uiLanguage: 'const l = (zh) => zh; export const useLocaleText = () => l;',
          toastBridge: 'export const emitToast = () => {}; export const emitToastDismiss = () => {};',
          PdfAnnotationLayer: `
            export const usePdfNotes = () => ({ paperId: null, notes: [] });
            export const PdfAnnotationLayer = () => null;
            export const PdfSelectionActions = () => null;
            export const exportFlattenedPdf = async () => {};
          `,
          PdfAnnotationsBookmarksSidebar: 'export const PdfAnnotationsBookmarksSidebar = () => null;',
          annotationColors: 'export const loadPdfAnnotationToolColors = () => ({}); export const PDF_ANNOTATION_COLOR_PRESETS = [];',
          PdfPageOverlay: 'export const PdfPageOverlay = () => null;',
          PdfFindBar: 'export const INITIAL_PDF_FIND_MATCH_STATE = { current: 0, total: 0, pending: false, notFound: false, wrapped: false }; export const dispatchPdfFindClose = () => false; export const dispatchPdfFindQuery = () => false; export const normalizePdfFindMatchesCount = () => ({ current: 0, total: 0 }); export const reducePdfFindControlState = (s) => s; export const PdfFindBar = () => null;',
          PdfAreaCropOverlay: 'export const PdfAreaCropOverlay = () => null;',
          appSettingsCache: 'export const getPdfReadingAppearancePreference = () => "original"; export const savePdfReadingAppearancePreference = async () => ({ ok: true, snapshot: null }); export const subscribeAppSettings = () => () => {};',
          PdfReadingHeatmapBar: 'export const PdfReadingHeatmapBar = () => null;',
          PdfThumbnailSidebar: 'import React from "react"; export const PdfThumbnailSidebar = React.forwardRef(() => null);',
          PdfOutlinePanel: 'export const PdfOutlinePanel = () => null;',
          PdfViewerToolbar: 'export const PdfViewerToolbar = () => null;',
          ContextMenu: 'export const ContextMenu = () => null;',
          EmptyState: 'export default function EmptyState() { return null; }',
          usePdfAnnotations: 'export const usePdfAnnotations = () => ({ editorTool: "none", activeColorTool: "highlight", saving: false, setActiveColorTool: () => {}, updateAnnotationToolColor: () => {}, handleCreatePdfHighlight: () => {}, handleDeleteSelected: () => {}, setEditorTool: () => {}, handleSave: () => {} });',
          usePdfBlockOverlay: 'export const usePdfBlockOverlay = () => ({ activeBlock: null, annotationsByPage: new Map(), blockById: new Map(), blocksByPage: new Map(), hoveredBlock: null, overlayPageIndexes: [], pageHosts: {}, blockContextMenu: null, blockContextMenuEntries: [], setBlockContextMenu: () => {}, commitPdfPagesInitLayout: () => {}, refreshPdfViewerLayout: () => {}, resetPageHosts: () => {}, syncPageHosts: () => false, finalizePdfZoomAction: (viewer, action) => { action(viewer); return true; }, resolveOverlayPageOriginal: () => null, resolvePageOverlaySources: () => [] });',
          usePdfDocumentLifecycle: `
            import React from 'react';
            export const usePdfDocumentLifecycle = () => {
              const [zoomLabel, setZoomLabel] = React.useState('适合宽度');
              return {
                pageCount: 5, pageCountRef: { current: 5 }, pageSizes: {}, loading: false,
                pagesInitialized: true, documentError: '', firstPageRendered: true,
                pdfDocumentRef: { current: null }, pdfViewerRef: { current: globalThis.__pqPdfViewerZoomTest.fakePdfViewer },
                linkServiceRef: { current: null }, eventBusRef: { current: null },
                annotationEditorReadyRef: { current: false }, annotationEditorUiManagerRef: { current: null },
                requestPageSize: () => {}, resolveOriginalPageForSources: () => null,
                setDocumentError: () => {}, zoomLabel, setZoomLabel, retryLoad: () => {},
              };
            };
          `,
          usePdfOutline: 'export const usePdfOutline = () => ({ outlineItems: [], outlineLoading: false, outlineError: "", outlineBackCount: 0, handleOutlineNavigate: () => {}, handleOutlineGoBack: () => {}, handleOutlineToggleCollapsed: () => {} });',
          usePdfScrollRestore: 'export const usePdfScrollRestore = () => ({ getSavedScrollPage: () => 1, primeSavedScrollPage: () => 1, restoreSavedScroll: () => {}, retrySavedScrollRestore: () => {}, scrollToPage: () => {}, scrollToReadingProgress: () => {}, localReadingHeatmap: null, readingProgressRatio: 0, maxReadingHeatmapBinMs: 0, readingHeatmapBarVisible: false, setReadingHeatmapBarVisible: () => {} });',
          usePdfSelection: 'export const usePdfSelection = () => ({ clearPendingBlockSelect: () => {}, clearSelectionCommitTimer: () => {}, hasLiveTextSelection: false, pendingBlockSelectTimerRef: { current: null }, setHasLiveTextSelection: () => {} });',
          usePdfThumbnails: 'export const usePdfThumbnails = () => ({ thumbnailsCollapsed: true, setThumbnailsCollapsed: () => {}, sidebarTab: "thumbnails", setSidebarTab: () => {}, pageThumbnails: {}, resetPageThumbnails: () => {}, handleThumbnailWheelCapture: () => {} });',
        };
        pluginBuild.onResolve({ filter: /.*/ }, (args) => {
          if (!args.importer) return undefined;
          if (args.path.endsWith('.css')) return { path: args.path, namespace: 'css' };
          if (args.path === 'lucide-react') return { path: 'lucide-react', namespace: 'stub' };
          const name = args.path.replace(/\.(?:tsx?|jsx?)$/, '').split('/').at(-1) ?? '';
          return Object.prototype.hasOwnProperty.call(stubMap, name)
            ? { path: name, namespace: 'stub' }
            : undefined;
        });
        pluginBuild.onLoad({ filter: /.*/, namespace: 'css' }, () => ({ loader: 'js', contents: '' }));
        pluginBuild.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
          loader: 'js',
          contents: stubMap[args.path],
        }));
      },
    }],
  });

  const compiled = { exports: {} as { default: unknown } };
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, compiled, compiled.exports);
  const PdfViewer = compiled.exports.default;

  const zoomControllerRef: { current: null | { zoomIn(): void; zoomOut(): void; setZoomPreset(p: string): void } } = {
    current: null,
  };
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(React.createElement(PdfViewer, {
        pane: 'compare-translated',
        source: { kind: 'local-path', path: 'C:/translations/paper-zh.pdf' },
        pdfData: null,
        hideToolbar: true,
        zoomControllerRef,
        onZoomLabelChange: (label: string) => reportedZoomLabels.push(label),
        blocks: [],
        annotations: [],
        activeBlockId: null,
        hoveredBlockId: null,
        activeHighlight: null,
        smoothScroll: true,
        softPageShadow: true,
        onBlockHover: () => {},
        onBlockSelect: () => {},
      }));
    });

    assert.ok(zoomControllerRef.current, 'PdfViewer populates zoomControllerRef');
    assert.equal(reportedZoomLabels.at(-1), '适合宽度');

    await act(async () => {
      zoomControllerRef.current!.zoomIn();
      zoomControllerRef.current!.zoomOut();
      zoomControllerRef.current!.setZoomPreset('page-fit');
    });

    assert.deepEqual(pdfViewerCalls, ['increaseScale', 'decreaseScale', 'update:page-fit']);
    assert.equal(reportedZoomLabels.at(-1), '适合页面');
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    Object.assign(globalThis, previousGlobals);
    delete (globalThis as unknown as Record<string, unknown>).__pqPdfViewerZoomTest;
  }
});
