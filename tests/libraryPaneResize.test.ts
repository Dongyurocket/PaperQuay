import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

test.after(stopEsbuild);

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
});
test.after(() => dom.window.close());

class TestPointerEvent extends dom.window.MouseEvent {
  pointerId: number;

  constructor(type: string, init: PointerEventInit & { pointerId?: number } = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 1;
  }
}

const globals: Record<string, unknown> = {
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  Node: dom.window.Node,
  Element: dom.window.Element,
  HTMLElement: dom.window.HTMLElement,
  Event: dom.window.Event,
  MouseEvent: dom.window.MouseEvent,
  KeyboardEvent: dom.window.KeyboardEvent,
  PointerEvent: TestPointerEvent,
  localStorage: dom.window.localStorage,
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
};
for (const [key, value] of Object.entries(globals)) {
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}
(dom.window as unknown as Record<string, unknown>).PointerEvent = TestPointerEvent;

const require = createRequire(import.meta.url);
const React = require('react');
const { act } = React;
const { createRoot } = require('react-dom/client');

test('library live preview variables stay unregistered so the untouched column keeps its committed fallback', () => {
  const css = readFileSync('src/app/index.css', 'utf8');

  assert.doesNotMatch(css, /@property\s+--library-category-live\b/);
  assert.doesNotMatch(css, /@property\s+--library-details-live\b/);
  assert.match(
    css,
    /var\(--library-category-live,\s*var\(--library-category-width\)\)/,
  );
  assert.match(
    css,
    /var\(--library-details-live,\s*var\(--library-details-width\)\)/,
  );
});

async function loadLibraryView() {
  const result = await build({
    entryPoints: ['src/features/literature/LiteratureLibraryView.tsx'],
    absWorkingDir: process.cwd(),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    external: ['react', 'react/*', 'react-dom', 'react-dom/*'],
    loader: { '.css': 'empty' },
    write: false,
    logLevel: 'silent',
    plugins: [{
      name: 'library-view-fixtures',
      setup(builder) {
        const noop = 'const noop = () => {};';
        const asyncNoop = 'const asyncNoop = async () => {};';
        const fixtures: Record<string, string> = {
          uiLanguage: 'export const useLocaleText = () => (zh) => zh;',
          library: `
            export const clearLibraryPaperRagIndex = async () => {};
            export const countLibraryPapers = async () => 0;
            export const createSavedLibraryView = async () => ({ id: 'v', name: 'v' });
            export const deleteSavedLibraryView = async () => {};
            export const listAllLibraryPaperIds = async () => [];
            export const listAllLibraryPapers = async () => [];
            export const updateLibraryPaper = async (paper) => paper;
            export const listLibraryCitationKeys = async () => [];
            export const listSavedLibraryViews = async () => [];
            export const updateSavedLibraryView = async () => ({ id: 'v', name: 'v' });
          `,
          ImportConfirmationDialog: 'export default function ImportConfirmationDialog() { return null; }',
          LibraryConfirmDialog: 'export default function LibraryConfirmDialog() { return null; }',
          PdfQualityPanel: 'export function PdfBatchQualityDialog() { return null; }',
          LibraryTextInputDialog: 'export default function LibraryTextInputDialog() { return null; }',
          LiteratureCategorySidebar: 'export default function LiteratureCategorySidebar() { return null; }',
          useAttachmentRebuild: 'export const useAttachmentRebuild = () => ({ states: {} });',
          LiteraturePaperDetails: 'export default function LiteraturePaperDetails() { return null; }',
          TranslatedPdfLanguageBatchDialog: 'export default function TranslatedPdfLanguageBatchDialog() { return null; }',
          TranslatedPdfLanguageConfirmDialog: 'export default function TranslatedPdfLanguageConfirmDialog() { return null; }',
          LiteraturePaperList: `
            export default function LiteraturePaperList() {
              globalThis.__libraryListRenders = (globalThis.__libraryListRenders || 0) + 1;
              return globalThis.__libraryTestReact.createElement('div', { 'data-paper-list-stub': 'true' });
            }
          `,
          MetadataParseDialog: 'export default function MetadataParseDialog() { return null; }',
          PdfAssetAuditDialog: 'export default function PdfAssetAuditDialog() { return null; }',
          PdfFilenameNormalizeDialog: `
            export default function PdfFilenameNormalizeDialog() { return null; }
            export function PdfNamingSyncPromptBanner() { return null; }
            export function usePdfNamingSync() { return { prompt: null, dismissPrompt() {}, runSync() {} }; }
          `,
          AuthorAliasWorkbenchModal: `
            export function AuthorAliasWorkbenchModal() { return null; }
            export const OPEN_AUTHOR_ALIAS_WORKBENCH_EVENT = 'paperquay:open-author-alias-workbench';
          `,
          usePaperFileLocationMenu: 'export const usePaperFileLocationMenu = () => [];',
          useLibraryCatalog: `
            ${noop}
            export function useLibraryCatalog() {
              return {
                settings: {},
                categories: [],
                flatCategories: [],
                papers: [],
                papersTotal: 0,
                papersRef: { current: [] },
                ragStatusAvailable: true,
                papersLoadingMore: false,
                paperStatuses: {},
                loading: false,
                papersRefreshing: false,
                statusMessage: '',
                error: '',
                searchQuery: '',
                setSearchQuery: noop,
                selectedPaperId: null,
                setSelectedPaperId: noop,
                selectedCategoryId: null,
                selectedPaper: null,
                libraryStorageDir: '',
                mineruPaperIds: [],
                paperSort: { sortBy: 'title', sortDirection: 'asc' },
                setPaperSort: noop,
                filters: {},
                setFilters: noop,
                libraryTags: [],
                refreshAll: async () => {},
                loadMorePapers: async () => {},
                handleSelectCategory: noop,
                resolveDemoPapers: () => [],
                showDemoLockedMessage: noop,
                setStatusMessage: noop,
                setError: noop,
              };
            }
          `,
          usePaperSelection: `
            ${noop}
            export function usePaperSelection() {
              return {
                multiSelectedPaperIds: new Set(),
                selectedCount: 0,
                selectAllState: 'none',
                multiSelectedPapers: [],
                paperSelectionRef: { current: { ids: [] } },
                clearMultiSelection: noop,
                handleSelectPaperWithModifiers: noop,
                resolveSelectedPapers: async () => [],
                handleToggleSelectAll: noop,
              };
            }
          `,
          useMetadataJobs: `
            ${noop}
            ${asyncNoop}
            export function useMetadataJobs() {
              return {
                metadataWorking: false,
                setMetadataWorking: noop,
                resolveLlmMetadataFallback: async () => null,
                handleSavePaper: asyncNoop,
                handleGenerateTranslatedPdf: asyncNoop,
                handleAttachTranslatedPdf: asyncNoop,
                handleRemoveTranslatedPdf: asyncNoop,
                handleUpdateTranslatedPdfLanguage: asyncNoop,
                removeTranslatedPdfAfterConfirm: asyncNoop,
              };
            }
          `,
          useImportFlow: `
            ${asyncNoop}
            export function useImportFlow() {
              return { dropActive: false, handleImportPdfs: asyncNoop };
            }
          `,
          usePdfAssetAudit: `
            ${asyncNoop}
            export function usePdfAssetAudit() {
              return { handleInspectPdfAssets: asyncNoop };
            }
          `,
          useBatchOperations: `
            ${noop}
            ${asyncNoop}
            export function useBatchOperations() {
              return {
                handleBeginBatchTranslatedPdfLanguage: noop,
                handleOpenBatchPdfNormalizeDialog: noop,
                handleBatchSetTier: asyncNoop,
                handleBatchMoveToCategory: asyncNoop,
                handleBatchIncludeRag: noop,
                handleBatchExcludeRag: noop,
                handleBatchSetFavorite: noop,
                handleBatchDeletePapers: noop,
                handlePaperReorder: asyncNoop,
                applyRagMembership: asyncNoop,
                handleDeletePaper: noop,
                deletePapersAfterConfirm: asyncNoop,
                deletePaperAfterConfirm: asyncNoop,
                handleCreateSavedView: noop,
              };
            }
          `,
          useCategoryActions: `
            ${noop}
            ${asyncNoop}
            export function useCategoryActions() {
              return {
                handleCreateCategory: noop,
                handleRenameCategory: noop,
                handleDeleteCategory: noop,
                handleToggleCategoryDefaultRag: noop,
                handleSetCategoryRagMembership: noop,
                handleMoveCategory: noop,
                handleSelectSavedView: noop,
                handleOpenCreateSavedView: noop,
                handleUpdateSavedViewRules: noop,
                handleDeleteSavedView: noop,
                handleCategoryDrop: asyncNoop,
                handlePaperDragStart: noop,
                handlePaperDropOnCategory: noop,
                paperDragOverCategoryId: null,
                setPaperDragOverCategoryId: noop,
                deleteCategoryAfterConfirm: asyncNoop,
              };
            }
          `,
        };
        builder.onResolve({ filter: /.*/ }, (args) => {
          if (!args.importer) return undefined;
          const normalized = args.path.replace(/\\/g, '/');
          let key = normalized.replace(/\.(?:tsx?|jsx?)$/, '').split('/').at(-1) ?? '';
          if (normalized.endsWith('/services/library')) key = 'library';
          return fixtures[key] ? { path: key, namespace: 'library-view-fixture' } : undefined;
        });
        builder.onLoad({ filter: /.*/, namespace: 'library-view-fixture' }, (args) => ({
          contents: fixtures[args.path],
          loader: 'js',
        }));
      },
    }],
  });
  const compiled = { exports: {} as Record<string, any> };
  new Function('require', 'module', 'exports', result.outputFiles[0].text)(
    require,
    compiled,
    compiled.exports,
  );
  return compiled.exports.default as (props: Record<string, unknown>) => unknown;
}

test('library pane drag previews CSS variables without renders or storage writes, then commits once', async () => {
  dom.window.localStorage.clear();
  (globalThis as Record<string, unknown>).__libraryTestReact = React;
  (globalThis as Record<string, unknown>).__libraryListRenders = 0;

  const categoryKey = 'paperquay-literature-category-sidebar-width-v1';
  const detailsKey = 'paperquay-literature-details-width-v1';
  const writes: Array<[string, string]> = [];
  const originalSetItem = dom.window.Storage.prototype.setItem;
  dom.window.Storage.prototype.setItem = function setItem(name: string, value: string) {
    writes.push([name, value]);
    return originalSetItem.call(this, name, value);
  };
  let unmount = () => {};

  try {
    const LibraryView = await loadLibraryView();
    const container = dom.window.document.createElement('div');
    dom.window.document.body.append(container);
    const root = createRoot(container);
    unmount = () => root.unmount();

    await act(async () => {
      root.render(React.createElement(LibraryView, { onOpenPaper: () => {} }));
      await Promise.resolve();
    });

    const workspace = container.querySelector<HTMLElement>('[data-pane-resize-root="library"]');
    const categoryHandle = container.querySelector<HTMLElement>('[data-library-resize-handle="category"]');
    const detailsHandle = container.querySelector<HTMLElement>('[data-library-resize-handle="details"]');
    assert.ok(workspace && categoryHandle && detailsHandle);
    assert.equal(workspace.style.getPropertyValue('--library-category-width'), '248px');
    assert.equal(workspace.style.getPropertyValue('--library-details-width'), '420px');
    assert.equal(writes.length, 0, 'mounting must not rewrite stored widths');

    const initialListRenders = (globalThis as any).__libraryListRenders as number;

    await act(async () => {
      categoryHandle.dispatchEvent(new TestPointerEvent('pointerdown', {
        bubbles: true, cancelable: true, button: 0, buttons: 1, pointerId: 3, clientX: 248, clientY: 200,
      }));
    });
    await act(async () => {
      dom.window.dispatchEvent(new TestPointerEvent('pointermove', {
        bubbles: true, buttons: 1, pointerId: 3, clientX: 298, clientY: 200,
      }));
      dom.window.dispatchEvent(new TestPointerEvent('pointermove', {
        bubbles: true, buttons: 1, pointerId: 3, clientX: 330, clientY: 200,
      }));
    });
    await act(async () => {
      await new Promise<void>((resolve) => dom.window.requestAnimationFrame(() => resolve()));
    });

    assert.equal(workspace.getAttribute('data-pane-resizing'), 'library');
    assert.equal(workspace.getAttribute('data-pane-resizing-axis'), 'category');
    assert.equal(workspace.style.getPropertyValue('--library-category-live'), '330px');
    assert.equal(writes.length, 0, 'preview must not persist');
    assert.equal((globalThis as any).__libraryListRenders, initialListRenders, 'preview must not re-render list');

    await act(async () => {
      dom.window.dispatchEvent(new TestPointerEvent('pointerup', {
        bubbles: true, pointerId: 3, clientX: 330, clientY: 200,
      }));
    });

    assert.equal(workspace.getAttribute('data-pane-resizing'), null);
    assert.equal(workspace.getAttribute('data-pane-resizing-axis'), null);
    assert.equal(workspace.style.getPropertyValue('--library-category-live'), '');
    assert.equal(workspace.style.getPropertyValue('--library-category-width'), '330px');
    assert.deepEqual(writes, [[categoryKey, '330']]);
    assert.equal((globalThis as any).__libraryListRenders, initialListRenders + 1);

    const rendersAfterCommit = (globalThis as any).__libraryListRenders as number;
    await act(async () => {
      detailsHandle.dispatchEvent(new TestPointerEvent('pointerdown', {
        bubbles: true, cancelable: true, button: 0, buttons: 1, pointerId: 4, clientX: 800, clientY: 200,
      }));
    });
    await act(async () => {
      dom.window.dispatchEvent(new TestPointerEvent('pointermove', {
        bubbles: true, buttons: 1, pointerId: 4, clientX: 750, clientY: 200,
      }));
    });
    await act(async () => {
      await new Promise<void>((resolve) => dom.window.requestAnimationFrame(() => resolve()));
    });
    assert.equal(workspace.style.getPropertyValue('--library-details-live'), '470px');
    assert.equal(writes.length, 1);
    assert.equal((globalThis as any).__libraryListRenders, rendersAfterCommit);

    await act(async () => {
      dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
        key: 'Escape', bubbles: true, cancelable: true,
      }));
    });

    assert.equal(workspace.style.getPropertyValue('--library-details-live'), '');
    assert.equal(workspace.style.getPropertyValue('--library-details-width'), '420px');
    assert.equal(writes.length, 1, 'Escape cancel must not persist');
    assert.equal((globalThis as any).__libraryListRenders, rendersAfterCommit);

    await act(async () => {
      categoryHandle.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    });
    assert.equal(workspace.style.getPropertyValue('--library-category-width'), '248px');
    assert.deepEqual(writes.at(-1), [categoryKey, '248']);
    assert.equal(dom.window.localStorage.getItem(categoryKey), '248');
    assert.equal(dom.window.localStorage.getItem(detailsKey), null);
  } finally {
    dom.window.Storage.prototype.setItem = originalSetItem;
    await act(async () => unmount());
    dom.window.document.body.replaceChildren();
  }
});
