import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { build, stop as stopEsbuild } from 'esbuild';

import {
  allocatePdfToolbarOverflow,
  PDF_TOOLBAR_DELETE_ITEM,
  PDF_TOOLBAR_OVERFLOW_ITEMS,
  PDF_TOOLBAR_RESERVED_WIDTH,
} from '../src/features/pdf/toolbar/pdfToolbarLogic.ts';
import {
  dispatchGlobalShortcutEvent,
  registerCommands,
} from '../src/ui/commands.ts';

test.after(stopEsbuild);

const require = createRequire(import.meta.url);
const contract = require('../src/shared/appSettingsContract.cjs');
const { createAppSettingsStore } = require('../electron/backend/appSettings.cjs');

async function loadBundledModule(
  entryPoint: string,
  stubs: Record<string, string> = {},
) {
  const bundle = await build({
    entryPoints: [entryPoint],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    external: ['react', 'react/*', 'react-dom', 'react-dom/*'],
    loader: { '.css': 'empty' },
    write: false,
    logLevel: 'silent',
    plugins: Object.keys(stubs).length > 0
      ? [{
          name: 'batch5-stubs',
          setup(pluginBuild) {
            pluginBuild.onResolve({ filter: /.*/ }, (args) => {
              if (!args.importer) return undefined;
              const name = args.path.replace(/\.(?:tsx?|jsx?)$/, '').split('/').at(-1) ?? '';
              if (Object.prototype.hasOwnProperty.call(stubs, args.path)) {
                return { path: args.path, namespace: 'stub' };
              }
              if (Object.prototype.hasOwnProperty.call(stubs, name)) {
                return { path: name, namespace: 'stub' };
              }
              return undefined;
            });
            pluginBuild.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
              contents: stubs[args.path],
              loader: 'js',
            }));
          },
        }]
      : [],
  });

  const compiled = { exports: {} as Record<string, unknown> };
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(
    require,
    compiled,
    compiled.exports,
  );
  return compiled.exports;
}

test('RDR-10: PDF zoom controls stay visible down to 380px width and report collapsed overflow items', () => {
  const at380 = allocatePdfToolbarOverflow(
    PDF_TOOLBAR_OVERFLOW_ITEMS,
    380,
    PDF_TOOLBAR_RESERVED_WIDTH,
  );
  assert.ok(at380.visible.includes('page'), 'page navigation must stay visible at 380px');
  assert.ok(at380.visible.includes('zoom'), 'zoom controls must stay visible at 380px');
  assert.ok(at380.overflow.length > 0, 'lower-priority tools should overflow at 380px');

  const at720 = allocatePdfToolbarOverflow(
    [...PDF_TOOLBAR_OVERFLOW_ITEMS, PDF_TOOLBAR_DELETE_ITEM],
    720,
    PDF_TOOLBAR_RESERVED_WIDTH,
  );
  assert.deepEqual(at720.overflow, []);
  assert.ok(at720.visible.includes('zoom'));
  assert.ok(at720.visible.includes('appearance'));
  assert.ok(at720.visible.includes('find'));
  assert.ok(at720.visible.includes('area-crop'));
});

test('RDR-10: PdfViewerToolbar renders bilingual appearance labels and overflow indicator dot markup', async () => {
  const React = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  const toolbarModule = await loadBundledModule('src/features/pdf/PdfViewerToolbar.tsx');
  const { PdfViewerToolbar, getPdfReadingAppearanceLabel } = toolbarModule as {
    PdfViewerToolbar: React.ComponentType<Record<string, unknown>>;
    getPdfReadingAppearanceLabel: (mode: string, l: (zh: string, en: string) => string) => string;
  };

  const zh = (z: string) => z;
  const en = (_z: string, e: string) => e;
  assert.equal(getPdfReadingAppearanceLabel('original', zh), '原色');
  assert.equal(getPdfReadingAppearanceLabel('dim', zh), '柔和暗淡');
  assert.equal(getPdfReadingAppearanceLabel('sepia', zh), '护眼暖黄');
  assert.equal(getPdfReadingAppearanceLabel('dark-invert', zh), '暗色反色');
  assert.equal(getPdfReadingAppearanceLabel('original', en), 'Original');
  assert.equal(getPdfReadingAppearanceLabel('dim', en), 'Dim');
  assert.equal(getPdfReadingAppearanceLabel('sepia', en), 'Sepia');
  assert.equal(getPdfReadingAppearanceLabel('dark-invert', en), 'Dark Invert');

  const html = renderToStaticMarkup(
    React.createElement(PdfViewerToolbar, {
      activeColorTool: 'highlight',
      annotationColors: { highlight: '#ffe066', freetext: '#1c1917', ink: '#0d6860' },
      areaCropActive: false,
      canShowReadingHeatmapBar: false,
      currentPage: 1,
      editorTool: 'none',
      enableReadingHeatmap: false,
      findOpen: false,
      hasLiveTextSelection: false,
      hasSelectedEditor: false,
      hideToolbar: false,
      l: en,
      loading: false,
      onActiveColorToolChange: () => {},
      onAnnotationToolColorChange: () => {},
      onCreateHighlight: () => {},
      onDeleteSelected: () => {},
      onEditorToolChange: () => {},
      onReadingAppearanceChange: () => {},
      onSave: () => {},
      onScrollToPage: () => {},
      onToggleAreaCrop: () => {},
      onToggleFind: () => {},
      onToggleReadingHeatmapBar: () => {},
      onZoomIn: () => {},
      onZoomOut: () => {},
      onZoomPresetChange: () => {},
      pageCount: 10,
      readingAppearance: 'sepia',
      readingHeatmapToggleLabel: 'Heatmap',
      saving: false,
      showReadingHeatmapBar: false,
      translating: false,
      translationProgressCompleted: 0,
      translationProgressTotal: 0,
      zoomLabel: '100%',
    }),
  );

  assert.match(html, /data-testid="pdf-appearance-trigger"/);
  assert.match(html, /Reading appearance: Sepia/);
  assert.match(html, /data-testid="pdf-find-trigger"/);
  assert.match(html, /data-testid="pdf-area-crop-trigger"/);
  assert.match(html, /data-has-overflow="false"/);
});

test('RDR-10: unparsed BlockViewer empty state renders bilingual 1-click MinerU Parse and Load Local JSON actions', () => {
  const blockViewerSource = readFileSync(
    path.resolve('src/features/blocks/BlockViewer.tsx'),
    'utf8',
  );
  assert.match(blockViewerSource, /data-testid="block-viewer-unparsed-empty"/);
  assert.match(blockViewerSource, /data-testid="block-viewer-empty-actions"/);
  assert.match(blockViewerSource, /运行 MinerU 解析/);
  assert.match(blockViewerSource, /Run MinerU Parse/);
  assert.match(blockViewerSource, /加载本地 JSON/);
  assert.match(blockViewerSource, /Load Local JSON/);
  assert.match(blockViewerSource, /onCloudParse\?: \(\) => void/);
  assert.match(blockViewerSource, /onOpenMineruJson\?: \(\) => void/);

  const workspaceSource = readFileSync(
    path.resolve('src/features/reader/ReaderWorkspace.tsx'),
    'utf8',
  );
  assert.match(workspaceSource, /onCloudParse=\{props\.onCloudParse\}/);
  assert.match(workspaceSource, /onOpenMineruJson=\{props\.onOpenMineruJson\}/);
  assert.match(workspaceSource, /parseLoading=\{props\.loading\}/);
});

test('FEAT-04a: pdfReadingAppearance persists in appSettingsContract, readerShared, appSettingsCache, and targets only .canvasWrapper', async () => {
  assert.ok(contract.SETTING_KEYS.includes('pdfReadingAppearance'));
  assert.deepEqual(
    [...contract.PDF_READING_APPEARANCES],
    ['original', 'dim', 'sepia', 'dark-invert'],
  );

  const readerShared = await loadBundledModule('src/features/reader/readerShared.ts');
  const { DEFAULT_SETTINGS, normalizePdfReadingAppearance, normalizeReaderSettings } = readerShared as {
    DEFAULT_SETTINGS: Record<string, unknown>;
    normalizePdfReadingAppearance: (v: unknown) => string;
    normalizeReaderSettings: (v?: Record<string, unknown>) => Record<string, unknown>;
  };

  assert.equal(DEFAULT_SETTINGS.pdfReadingAppearance, 'original');
  assert.equal(normalizePdfReadingAppearance('dim'), 'dim');
  assert.equal(normalizePdfReadingAppearance('sepia'), 'sepia');
  assert.equal(normalizePdfReadingAppearance('dark-invert'), 'dark-invert');
  assert.equal(normalizePdfReadingAppearance('invalid-mode'), 'original');
  assert.equal(normalizeReaderSettings({ pdfReadingAppearance: 'sepia' }).pdfReadingAppearance, 'sepia');

  const dataDir = mkdtempSync(path.join(tmpdir(), 'paperquay-b5-appearance-'));
  try {
    const appPaths = {
      dataDir,
      configPath: path.join(dataDir, '.settings', 'paperquay.config.json'),
    };
    const store = createAppSettingsStore({ appPaths, now: () => 42 });
    const patched = store.patch({ pdfReadingAppearance: 'dark-invert' }, { expectedRevision: 0 });
    assert.equal(patched.ok, true);
    assert.equal(patched.settings.pdfReadingAppearance, 'dark-invert');

    const reloaded = createAppSettingsStore({ appPaths }).getPublic();
    assert.equal(reloaded.settings.pdfReadingAppearance, 'dark-invert');
  } finally {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  const appSettingsCache = await loadBundledModule('src/app/settings/appSettingsCache.ts');
  const {
    getPdfReadingAppearancePreference,
    savePdfReadingAppearancePreference,
    resetAppSettingsCache,
  } = appSettingsCache as {
    getPdfReadingAppearancePreference: () => string;
    savePdfReadingAppearancePreference: (mode: string) => Promise<{ ok: boolean }>;
    resetAppSettingsCache: () => void;
  };
  resetAppSettingsCache();
  assert.equal(getPdfReadingAppearancePreference(), 'original');
  const saved = await savePdfReadingAppearancePreference('dim');
  assert.equal(saved.ok, true);
  assert.equal(getPdfReadingAppearancePreference(), 'dim');
  resetAppSettingsCache();

  const css = readFileSync(path.resolve('src/app/index.css'), 'utf8');
  for (const mode of ['dim', 'sepia', 'dark-invert']) {
    assert.match(
      css,
      new RegExp(`\\.paperquay-pdf-linked\\[data-pdf-appearance='${mode}'\\] \\.pdfViewer \\.page \\.canvasWrapper\\s*\\{[^}]*filter:`),
      `${mode} appearance filter must strictly target .canvasWrapper`,
    );
  }
  assert.equal(
    /data-pdf-appearance=.*(?:\.textLayer|\.annotationLayer|\.paperquay-page-overlay)/.test(css),
    false,
    'appearance filter must NEVER target highlight, text, annotation, or block overlays',
  );
});

test('FEAT-04b: PdfFindBar state transitions, eventBus dispatching, Ctrl+F modal guard, and static markup', async () => {
  const React = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  const findBarModule = await loadBundledModule('src/features/pdf/PdfFindBar.tsx');
  const {
    INITIAL_PDF_FIND_MATCH_STATE,
    PDF_FIND_STATE,
    PdfFindBar,
    dispatchPdfFindClose,
    dispatchPdfFindQuery,
    formatPdfFindStatus,
    normalizePdfFindMatchesCount,
    reducePdfFindControlState,
  } = findBarModule as {
    INITIAL_PDF_FIND_MATCH_STATE: Record<string, unknown>;
    PDF_FIND_STATE: Record<string, number>;
    PdfFindBar: React.ComponentType<Record<string, unknown>>;
    dispatchPdfFindClose: (bus: unknown, source: object) => boolean;
    dispatchPdfFindQuery: (bus: unknown, options: Record<string, unknown>) => boolean;
    formatPdfFindStatus: (q: string, state: Record<string, unknown>, l: (zh: string, en: string) => string) => string;
    normalizePdfFindMatchesCount: (m: { current?: number; total?: number }) => { current: number; total: number };
    reducePdfFindControlState: (s: Record<string, unknown>, evt: Record<string, unknown>, hasQ: boolean) => Record<string, unknown>;
  };

  assert.deepEqual(normalizePdfFindMatchesCount({ current: 5, total: 3 }), { current: 3, total: 3 });
  assert.deepEqual(normalizePdfFindMatchesCount({ current: 2, total: 0 }), { current: 0, total: 0 });

  const pending = reducePdfFindControlState(
    INITIAL_PDF_FIND_MATCH_STATE,
    { state: PDF_FIND_STATE.PENDING },
    true,
  );
  assert.equal(pending.pending, true);
  assert.equal(formatPdfFindStatus('transformer', pending, (z) => z), '搜索中…');
  assert.equal(formatPdfFindStatus('transformer', pending, (_z, e) => e), 'Searching…');

  const found = reducePdfFindControlState(
    pending,
    { state: PDF_FIND_STATE.FOUND, matchesCount: { current: 2, total: 7 } },
    true,
  );
  assert.equal(found.current, 2);
  assert.equal(found.total, 7);
  assert.equal(found.notFound, false);
  assert.equal(formatPdfFindStatus('transformer', { ...found, wrapped: true }, (_z, en) => en), '2 / 7 · Wrapped');
  assert.equal(formatPdfFindStatus('transformer', found, (z) => z), '2 / 7');

  const notFound = reducePdfFindControlState(
    found,
    { state: PDF_FIND_STATE.NOT_FOUND, matchesCount: { current: 0, total: 0 } },
    true,
  );
  assert.equal(notFound.notFound, true);
  assert.equal(formatPdfFindStatus('zzzz', notFound, (z) => z), '无匹配');

  const dispatched: Array<{ event: string; data: Record<string, unknown> }> = [];
  const fakeBus = {
    dispatch(event: string, data: Record<string, unknown>) {
      dispatched.push({ event, data });
    },
  };
  const sourceToken = {};
  assert.equal(
    dispatchPdfFindQuery(fakeBus, {
      source: sourceToken,
      type: '',
      query: 'attention',
      caseSensitive: true,
    }),
    true,
  );
  assert.equal(
    dispatchPdfFindQuery(fakeBus, {
      source: sourceToken,
      type: 'again',
      query: 'attention',
      caseSensitive: true,
      findPrevious: true,
    }),
    true,
  );
  assert.equal(dispatchPdfFindClose(fakeBus, sourceToken), true);
  assert.equal(dispatched.length, 3);
  assert.equal(dispatched[0].event, 'find');
  assert.equal(dispatched[0].data.caseSensitive, true);
  assert.equal(dispatched[1].data.findPrevious, true);
  assert.equal(dispatched[2].event, 'findbarclose');

  const markup = renderToStaticMarkup(
    React.createElement(PdfFindBar, {
      open: true,
      query: 'attention',
      caseSensitive: true,
      matchState: found,
      focusSignal: 1,
      l: (_z: string, e: string) => e,
      onQueryChange: () => {},
      onToggleCaseSensitive: () => {},
      onFindNext: () => {},
      onFindPrevious: () => {},
      onClose: () => {},
    }),
  );
  assert.match(markup, /data-testid="pdf-find-bar"/);
  assert.match(markup, /2 \/ 7/);
  assert.match(markup, /aria-label="Find in PDF"/);
  assert.match(markup, /aria-pressed="true"/);

  // Verify Ctrl+F command respects modal Dialog guard
  let openedCount = 0;
  const unregister = registerCommands([{
    id: 'pdf.find-in-document',
    title: 'Find in PDF',
    shortcut: 'mod+f',
    allowInEditable: true,
    isAvailable: () => true,
    run: () => {
      openedCount += 1;
    },
  }]);
  try {
    let prevented = false;
    const blockedByModal = dispatchGlobalShortcutEvent(
      {
        key: 'f',
        ctrlKey: true,
        metaKey: false,
        shiftKey: false,
        altKey: false,
        target: null,
        preventDefault: () => { prevented = true; },
      },
      {
        onCommandPalette: () => {},
        mac: false,
        hasOpenDialog: () => true,
      },
    );
    assert.equal(blockedByModal, false);
    assert.equal(prevented, false);
    assert.equal(openedCount, 0);

    const handled = dispatchGlobalShortcutEvent(
      {
        key: 'f',
        ctrlKey: true,
        metaKey: false,
        shiftKey: false,
        altKey: false,
        target: null,
        preventDefault: () => { prevented = true; },
      },
      {
        onCommandPalette: () => {},
        mac: false,
        hasOpenDialog: () => false,
      },
    );
    assert.equal(handled, true);
    assert.equal(prevented, true);
    assert.equal(openedCount, 1);
  } finally {
    unregister();
  }

  const lifecycleSource = readFileSync(
    path.resolve('src/features/pdf/hooks/usePdfDocumentLifecycle.ts'),
    'utf8',
  );
  assert.match(lifecycleSource, /PDFFindController/);
  assert.match(lifecycleSource, /findControllerRef/);
});

test('FEAT-04c: PdfAreaCropOverlay geometry normalization, validation, and reader wiring', async () => {
  const overlayModule = await loadBundledModule('src/features/pdf/PdfAreaCropOverlay.tsx', {
    pdfBlockCrop: `
      export const DEFAULT_AI_CROP_SCALE = 2.75;
      export const getPdfRegionCropDataUrl = async () => null;
      export const cropRenderedPageCanvasDataUrl = () => null;
      export const normalizedRegionToBBox = (r) => [Math.round(r.left * 1000), Math.round(r.top * 1000), Math.round((r.left + r.width) * 1000), Math.round((r.top + r.height) * 1000)];
    `,
    toastBridge: 'export const emitToast = () => {};',
  });
  const {
    computeNormalizedDragRect,
    estimateBase64DataUrlBytes,
    isValidCropDraft,
  } = overlayModule as {
    computeNormalizedDragRect: (
      sx: number,
      sy: number,
      cx: number,
      cy: number,
      rect: { left: number; top: number; width: number; height: number },
    ) => { left: number; top: number; width: number; height: number; pixelWidth: number; pixelHeight: number } | null;
    estimateBase64DataUrlBytes: (url: string) => number;
    isValidCropDraft: (d: unknown) => boolean;
  };

  // Reverse drag (bottom-right to top-left) and out-of-bounds clamping
  const reversed = computeNormalizedDragRect(350, 450, 50, 150, {
    left: 100,
    top: 100,
    width: 400,
    height: 500,
  });
  assert.ok(reversed);
  assert.equal(reversed.left, 0);
  assert.equal(reversed.top, 0.1);
  assert.equal(reversed.width, 0.625);
  assert.equal(reversed.height, 0.6);
  assert.equal(
    isValidCropDraft({ pageIndex: 0, pageNumber: 1, ...reversed }),
    true,
  );

  // Tiny accidental click (< 12px) is rejected
  const tiny = computeNormalizedDragRect(120, 120, 125, 124, {
    left: 100,
    top: 100,
    width: 400,
    height: 500,
  });
  assert.ok(tiny);
  assert.equal(
    isValidCropDraft({ pageIndex: 0, pageNumber: 1, ...tiny }),
    false,
  );

  assert.equal(estimateBase64DataUrlBytes('data:image/png;base64,AAAA'), 3);

  const cropModule = await loadBundledModule('src/features/pdf/pdfBlockCrop.ts', {
    'pdfjs-dist': 'export const getDocument = () => ({}); export const GlobalWorkerOptions = {};',
    'pdfjs-dist/build/pdf.worker.min.mjs?url': 'export default "";',
  });
  const { normalizedRegionToBBox } = cropModule as {
    normalizedRegionToBBox: (r: { pageIndex: number; left: number; top: number; width: number; height: number }) => [number, number, number, number];
  };
  assert.deepEqual(
    normalizedRegionToBBox({ pageIndex: 0, left: 0.12, top: 0.25, width: 0.5, height: 0.3 }),
    [120, 250, 620, 550],
  );

  const docTabSource = readFileSync(
    path.resolve('src/features/reader/DocumentReaderTab.tsx'),
    'utf8',
  );
  assert.match(docTabSource, /onCaptureAreaToQa=\{handleCaptureAreaToQa\}/);
  assert.match(docTabSource, /onCaptureAreaToNote=\{handleCaptureAreaToNote\}/);
  assert.match(docTabSource, /pdfReadingAppearance=\{settings\.pdfReadingAppearance\}/);
});
