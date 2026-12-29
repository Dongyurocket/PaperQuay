import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

import {
  LIBRARY_DETAILS_DRAWER_BREAKPOINT,
  resolveLibraryResponsiveLayout,
} from '../src/features/literature/literatureLibraryUtils.ts';
import { DEFAULT_LIBRARY_FILTERS } from '../src/features/literature/libraryFilters.ts';

test.after(stopEsbuild);

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);
const axe = require('axe-core');

const dom = new JSDOM('<!doctype html><html lang="zh-CN"><body></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
  runScripts: 'dangerously',
});
test.after(() => dom.window.close());
dom.window.eval(axe.source);

for (const name of [
  'window', 'document', 'navigator', 'Node', 'Element', 'HTMLElement',
  'HTMLInputElement', 'HTMLButtonElement', 'Event', 'CustomEvent',
  'KeyboardEvent', 'MouseEvent', 'getComputedStyle', 'localStorage',
  'requestAnimationFrame', 'cancelAnimationFrame',
]) {
  Object.defineProperty(globalThis, name, {
    value: (dom.window as unknown as Record<string, unknown>)[name],
    configurable: true,
    writable: true,
  });
}
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const React = require('react');
const { act } = React;
const { createRoot } = require('react-dom/client');

let currentLocale: 'zh-CN' | 'en-US' = 'zh-CN';
(globalThis as Record<string, unknown>).__pqBatch2LibLocale = () => currentLocale;

const LUCIDE_EXPORTS = [
  'AlertTriangle', 'Archive', 'Bookmark', 'BookOpenText', 'Check', 'CheckCircle2',
  'ChevronDown', 'ChevronRight', 'Copy', 'Database', 'ExternalLink', 'FilePlus2',
  'FileText', 'Folder', 'FolderOpen', 'FolderPlus', 'GitBranch', 'GripVertical',
  'Info', 'Languages', 'Loader2', 'MoreHorizontal', 'PanelRightOpen', 'Pencil',
  'Plus', 'RefreshCw', 'Sparkles', 'Star', 'Tag', 'Trash2', 'X',
].map((name) => `export const ${name} = () => null;`).join('\n');

async function loadBundledModule(
  entryPoint: string,
  mocks: Record<string, string> = {},
): Promise<Record<string, any>> {
  const allMocks: Record<string, string> = {
    uiLanguage: `
      export const useLocaleText = () => (zh, en) => (globalThis.__pqBatch2LibLocale() === 'en-US' ? en : zh);
      export const useAppLocale = () => globalThis.__pqBatch2LibLocale();
    `,
    'lucide-react': LUCIDE_EXPORTS,
    ...mocks,
  };
  const result = await build({
    entryPoints: [path.resolve(repoRoot, entryPoint)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    external: ['react', 'react/*', 'react-dom', 'react-dom/*'],
    define: { 'import.meta.url': JSON.stringify(import.meta.url) },
    loader: { '.css': 'empty' },
    write: false,
    logLevel: 'silent',
    plugins: [{
      name: 'batch2-library-ui-mocks',
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, (args) => {
          if (!args.importer) return undefined;
          const normalized = args.path.replace(/\\/g, '/');
          const name = normalized.replace(/\.(?:tsx?|jsx?)$/, '').split('/').at(-1) ?? normalized;
          if (allMocks[args.path]) return { path: args.path, namespace: 'virtual' };
          if (allMocks[normalized]) return { path: normalized, namespace: 'virtual' };
          if (allMocks[name]) return { path: name, namespace: 'virtual' };
          return undefined;
        });
        builder.onLoad({ filter: /.*/, namespace: 'virtual' }, (args) => ({
          contents: allMocks[args.path],
          loader: 'js',
        }));
      },
    }],
  });

  const mod = { exports: {} as Record<string, any> };
  new Function('require', 'module', 'exports', result.outputFiles[0].text)(require, mod, mod.exports);
  return mod.exports;
}

async function mountComponent(Component: any, props: Record<string, unknown>) {
  const container = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(React.createElement(Component, props));
  });
  return {
    container,
    async render(nextProps: Record<string, unknown>) {
      await act(async () => {
        root.render(React.createElement(Component, nextProps));
      });
    },
    async unmount() {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

function makePaper(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    title: `Paper ${id}`,
    titleZh: null,
    year: '2026',
    publication: 'Journal of Aeroacoustics',
    doi: '10.1000/test',
    url: null,
    abstractText: null,
    itemType: 'journalArticle',
    keywords: ['rotorcraft', 'hovering'],
    importedAt: 1,
    updatedAt: 2,
    lastReadAt: null,
    readingProgress: 0,
    isFavorite: false,
    userNote: null,
    aiSummary: null,
    citation: null,
    source: 'local',
    sortOrder: 0,
    authors: [],
    tags: [{ id: 't-1', name: 'physics-grouping', color: null }],
    categoryIds: [],
    attachments: [],
    ragEnabled: true,
    ...overrides,
  };
}

// ============================================================================
// 1. PaperRagPanel compact vertical card layout
// ============================================================================

test('LIB-06/1: PaperRagPanel renders compact vertical cards without wide table overflow and keeps status badge single-line', async (t) => {
  currentLocale = 'zh-CN';
  const { default: PaperRagPanel } = await loadBundledModule(
    'src/features/literature/details/PaperRagPanel.tsx',
  );

  const entries = [
    {
      documentKey: 'p-1',
      sourceType: 'mineru-markdown',
      status: 'ready',
      indexedChunkCount: 48,
      totalChunkCount: 48,
      embeddingModelKey: 'https://api.example::text-embedding-3-large::1024',
      extractorVersion: 'mineru-chunks-v7',
      indexedAt: Date.UTC(2026, 5, 1, 12, 30),
      lastError: null,
      rebuildError: null,
      cooldownUntil: null,
    },
    {
      documentKey: 'p-1',
      sourceType: 'pdf-text',
      status: 'failed',
      indexedChunkCount: 0,
      totalChunkCount: 20,
      embeddingModelKey: null,
      extractorVersion: null,
      indexedAt: null,
      lastError: 'timeout',
      rebuildError: null,
      cooldownUntil: null,
    },
  ];

  const view = await mountComponent(PaperRagPanel, {
    paper: makePaper('p-1'),
    status: 'ready',
    entries,
    ragIndexAvailable: true,
    indexing: false,
    busy: false,
    mineruParsed: true,
    onAction: () => {},
  });
  t.after(() => view.unmount());

  assert.equal(view.container.querySelector('table'), null, 'wide table must be removed');
  assert.equal(
    readFileSync(path.resolve(repoRoot, 'src/features/literature/details/PaperRagPanel.tsx'), 'utf8').includes('min-w-[520px]'),
    false,
    'PaperRagPanel must not keep min-w-[520px]',
  );

  const cards = view.container.querySelectorAll('[data-rag-source-card]');
  assert.equal(cards.length, 2);
  const readyBadge = view.container.querySelector('[data-rag-entry-status="ready"]') as HTMLElement | null;
  assert.ok(readyBadge);
  assert.equal(readyBadge.textContent?.trim(), '已索引');
  assert.match(readyBadge.className, /\bwhitespace-nowrap\b/);
  assert.match(readyBadge.className, /\bshrink-0\b/);
  assert.match(view.container.textContent ?? '', /MinerU Markdown/);
  assert.match(view.container.textContent ?? '', /48\/48/);

  currentLocale = 'en-US';
  await view.render({
    paper: makePaper('p-1'),
    status: 'ready',
    entries,
    ragIndexAvailable: true,
    indexing: false,
    busy: false,
    mineruParsed: true,
    onAction: () => {},
  });
  assert.equal(view.container.querySelector('[data-rag-entry-status="ready"]')?.textContent?.trim(), 'Indexed');
  assert.equal(/[\u4e00-\u9fff]/.test(view.container.textContent ?? ''), false, 'EN mode must contain no Chinese text');
});

// ============================================================================
// 2. LiteratureCategorySidebar axe-core nested-interactive = 0 & tree behavior
// ============================================================================

test('LIB-06/4: LiteratureCategorySidebar has 0 axe-core violations/incomplete (0 nested-interactive) and supports collapse, keyboard nav, and DnD', async (t) => {
  currentLocale = 'zh-CN';
  const { default: LiteratureCategorySidebar } = await loadBundledModule(
    'src/features/literature/components/LiteratureCategorySidebar.tsx',
    {
      useWheelScrollDelegate: 'export const useWheelScrollDelegate = () => () => {};',
      menu: 'export const Menu = () => null;',
    },
  );

  const flatCategories = [
    { id: 'all', name: '全部文献', parentId: null, sortOrder: 0, isSystem: true, systemKey: 'all', createdAt: 0, updatedAt: 0, paperCount: 10, depth: 0 },
    { id: 'c1', name: '旋翼气动', parentId: null, sortOrder: 1, isSystem: false, systemKey: null, createdAt: 0, updatedAt: 0, paperCount: 6, depth: 0 },
    { id: 'c1-1', name: '悬停噪声', parentId: 'c1', sortOrder: 2, isSystem: false, systemKey: null, createdAt: 0, updatedAt: 0, paperCount: 3, depth: 1 },
    { id: 'c2', name: '复合材料', parentId: null, sortOrder: 3, isSystem: false, systemKey: null, createdAt: 0, updatedAt: 0, paperCount: 4, depth: 0 },
    { id: 'c2-1', name: '疲劳寿命', parentId: 'c2', sortOrder: 4, isSystem: false, systemKey: null, createdAt: 0, updatedAt: 0, paperCount: 2, depth: 1 },
  ];

  const selectedCalls: string[] = [];
  const movedCalls: Array<[string, string | null]> = [];
  const droppedCalls: string[] = [];

  const view = await mountComponent(LiteratureCategorySidebar, {
    categories: flatCategories,
    selectedCategoryId: 'c1',
    onCreateCategory: () => {},
    onSelectCategory: (id: string) => selectedCalls.push(id),
    onRenameCategory: () => {},
    onDeleteCategory: () => {},
    onCategoryMove: (id: string, parentId: string | null) => movedCalls.push([id, parentId]),
    onCategoryDrop: (_event: unknown, category: { id: string }) => droppedCalls.push(category.id),
  });
  t.after(() => view.unmount());

  // No nested buttons or interactive elements inside buttons.
  const nestedButtons = view.container.querySelectorAll('button button, button [role="button"], [role="button"] button');
  assert.equal(nestedButtons.length, 0, 'category rows must not nest interactive elements inside buttons');

  const categoryButtons = view.container.querySelectorAll('li > div > button[data-category-select-button]');
  assert.equal(categoryButtons.length, 5);
  const selectedCategory = view.container.querySelector('[data-category-select-button="c1"]')!;
  assert.equal(selectedCategory.getAttribute('aria-current'), 'page');
  const categoryBranch = selectedCategory.closest('li')!;
  assert.ok(categoryBranch.querySelector('ul > li [data-category-select-button="c1-1"]'));
  assert.ok(selectedCategory.parentElement!.querySelector('button[aria-haspopup="menu"]'));

  // Run real axe-core over the rendered category sidebar.
  const axeResult = await (dom.window as any).axe.run(view.container, {
    rules: { 'color-contrast': { enabled: false }, region: { enabled: false } },
  });
  const violations = Array.from(axeResult.violations, (v: any) => `${v.id}(${v.impact})`);
  const incomplete = Array.from(axeResult.incomplete, (v: any) => String(v.id));
  assert.deepEqual(
    violations,
    [],
    `expected 0 axe violations on populated category tree, got: ${JSON.stringify(axeResult.violations)}`,
  );
  assert.deepEqual(
    incomplete,
    [],
    `expected 0 axe incomplete on populated category tree, got: ${JSON.stringify(axeResult.incomplete)}`,
  );

  // Collapse toggle collapses child without calling onSelectCategory.
  const collapseBtn = view.container.querySelector('[data-category-collapse-button="c1"]') as HTMLButtonElement | null;
  assert.ok(collapseBtn);
  assert.equal(collapseBtn.getAttribute('aria-expanded'), 'true');
  await act(async () => { collapseBtn.click(); });
  assert.deepEqual(selectedCalls, [], 'clicking collapse button must not trigger category select');
  assert.equal(view.container.querySelector('[data-category-select-button="c1-1"]'), null, 'child should collapse');

  // Keyboard ArrowRight re-expands c1; ArrowDown moves focus to child.
  const c1Btn = view.container.querySelector('[data-category-select-button="c1"]') as HTMLButtonElement;
  c1Btn.focus();
  await act(async () => {
    c1Btn.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
  });
  const c1ChildBtn = view.container.querySelector('[data-category-select-button="c1-1"]') as HTMLButtonElement | null;
  assert.ok(c1ChildBtn, 'ArrowRight must expand collapsed parent category');

  await act(async () => {
    c1Btn.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
  });
  assert.equal(dom.window.document.activeElement, c1ChildBtn, 'ArrowDown must move focus to next category');

  // ArrowLeft from child moves focus back to parent category without throwing in JSDOM.
  await act(async () => {
    c1ChildBtn.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
  });
  assert.equal(dom.window.document.activeElement, c1Btn, 'ArrowLeft from child must focus parent category');

  // Clicking select button calls onSelectCategory.
  await act(async () => { c1ChildBtn.click(); });
  assert.deepEqual(selectedCalls, ['c1-1']);

  // Drag-and-drop on treeitem container works for category move and paper drop.
  const c2TreeItem = view.container.querySelector('[data-paperquay-category-drop-id="c2"]') as HTMLElement | null;
  assert.ok(c2TreeItem);
  const makeDropEvent = (data: Record<string, string>) => {
    const evt = new dom.window.Event('drop', { bubbles: true, cancelable: true }) as any;
    evt.dataTransfer = { getData: (type: string) => data[type] ?? '' };
    return evt;
  };
  await act(async () => {
    c2TreeItem.dispatchEvent(makeDropEvent({ 'application/x-paperquay-category-id': 'c1' }));
  });
  assert.deepEqual(movedCalls, [['c1', 'c2']]);

  await act(async () => {
    c2TreeItem.dispatchEvent(makeDropEvent({ 'application/x-paperquay-paper-id': 'paper-99' }));
  });
  assert.deepEqual(droppedCalls, ['c2']);

  // Also verify empty userCategories (fresh library) has 0 axe violations and 0 incomplete!
  await view.render({
    categories: [flatCategories[0]],
    selectedCategoryId: 'all',
    onCreateCategory: () => {},
    onSelectCategory: () => {},
    onRenameCategory: () => {},
    onDeleteCategory: () => {},
    onCategoryMove: () => {},
    onCategoryDrop: () => {},
  });
  const emptyTreeAxe = await (dom.window as any).axe.run(view.container, {
    rules: { 'color-contrast': { enabled: false }, region: { enabled: false } },
  });
  assert.deepEqual(Array.from(emptyTreeAxe.violations), []);
  assert.deepEqual(Array.from(emptyTreeAxe.incomplete), []);
});

// ============================================================================
// 3. LiteraturePaperDetails itemType i18n, Edit auto-scroll, and tag line-height
// ============================================================================

test('LIB-06/3: LiteraturePaperDetails localizes itemType, auto-scrolls on Edit, and uses descender-safe tag chips', async (t) => {
  currentLocale = 'zh-CN';
  const { default: LiteraturePaperDetails } = await loadBundledModule(
    'src/features/literature/components/LiteraturePaperDetails.tsx',
    {
      useWheelScrollDelegate: 'export const useWheelScrollDelegate = () => () => {};',
      paperHistory: 'export const loadPaperHistory = () => null; export const PAPER_READING_HEATMAP_UPDATED_EVENT = "pq-test:hm";',
      clipboard: 'export const copyTextToClipboard = async () => true;',
      bibtex: 'export const paperToBibtexEntry = () => "";',
      bibliography: 'export const formatBibliographyEntry = () => "";',
      literatureUi: 'export const paperPdfPath = () => "/tmp/p.pdf"; export const paperTranslatedPdfAttachment = () => null;',
      titleDisplay: 'export const resolvePaperTitleDisplay = (p) => ({ primary: p.title, secondary: null });',
      paperDetailsSections: 'export const loadPaperDetailsSections = () => ({ information: false, abstract: false, overview: false, keywords: false, notes: false, readingTime: true }); export const persistPaperDetailsSections = () => {};',
      paperOverviewPresentation: 'export const parsePaperOverviewForDisplay = () => [];',
      PaperEditForm: 'import React from "react"; export default function PaperEditForm() { return React.createElement("div", { "data-mock-edit": "1" }, "edit-form"); }',
      PaperAttachments: 'import React from "react"; export default function PaperAttachments({ paper }) { return React.createElement("section", { "data-attachments-for": paper.id }); }',
      PdfQualityPanel: 'export function PdfQualityPanel() { return null; }',
      PdfLocatorPanel: 'export function PdfLocatorPanel() { return null; }',
      PaperDetailsStatusBar: 'export default function PaperDetailsStatusBar() { return null; }',
      PaperRagPanel: 'export default function PaperRagPanel() { return null; }',
      MetadataRecognitionDialog: 'export default function MetadataRecognitionDialog() { return null; }',
      usePaperFileLocationMenu: 'export const usePaperFileLocationMenu = () => [];',
      LiteratureReadingTimeChart: 'export default function LiteratureReadingTimeChart() { return null; }',
      RetainPdfTranslationPanel: 'export default function RetainPdfTranslationPanel() { return null; }',
      TranslatedPdfLanguageDialog: 'export default function TranslatedPdfLanguageDialog() { return null; }',
      dialog: 'export const Dialog = ({ open, children }) => (open ? children : null);',
      menu: 'export const Menu = () => null;',
      toast: 'export const toast = () => {};',
    },
  );

  const scrollCalls: unknown[] = [];
  const origScrollIntoView = dom.window.HTMLElement.prototype.scrollIntoView;
  dom.window.HTMLElement.prototype.scrollIntoView = function (arg?: unknown) {
    scrollCalls.push(arg);
  };
  t.after(() => {
    dom.window.HTMLElement.prototype.scrollIntoView = origScrollIntoView;
  });

  const view = await mountComponent(LiteraturePaperDetails, {
    selectedPaper: makePaper('p-det', { itemType: 'thesis' }),
    titleDisplayMode: 'both',
    saving: false,
    categories: [],
    libraryTags: [],
    citationKeys: [],
    onOpenPaper: () => {},
    onSavePaper: async () => undefined,
    onRestorePaperSelection: () => {},
  });
  t.after(() => view.unmount());

  // Localized ZH itemType (never raw 'thesis').
  assert.match(view.container.textContent ?? '', /学位论文/);
  assert.equal((view.container.textContent ?? '').includes('thesis'), false);

  // Tag & keyword chips use leading-normal + py-0.5 (no tight descender clipping).
  const detailTag = view.container.querySelector('[data-paper-detail-tag]') as HTMLElement | null;
  const detailKeyword = view.container.querySelector('[data-paper-detail-keyword]') as HTMLElement | null;
  assert.ok(detailTag && detailKeyword);
  assert.match(detailTag.className, /\bleading-normal\b/);
  assert.match(detailTag.className, /\bpy-0\.5\b/);
  assert.doesNotMatch(detailTag.className, /\boverflow-hidden\b/);
  assert.match(detailKeyword.className, /\bleading-normal\b/);

  // Localized EN itemType for journalArticle (never raw 'journalArticle').
  currentLocale = 'en-US';
  await view.render({
    selectedPaper: makePaper('p-det-2', { itemType: 'journalArticle' }),
    titleDisplayMode: 'both',
    saving: false,
    categories: [],
    libraryTags: [],
    citationKeys: [],
    onOpenPaper: () => {},
    onSavePaper: async () => undefined,
    onRestorePaperSelection: () => {},
  });
  assert.deepEqual(
    [...view.container.querySelectorAll('[data-attachments-for]')].map(node => node.getAttribute('data-attachments-for')),
    ['p-det-2'],
    'switching papers leaves exactly one attachment section for the current paper',
  );
  assert.match(view.container.textContent ?? '', /Journal/);
  assert.equal((view.container.textContent ?? '').includes('journalArticle'), false);

  // Clicking Edit renders edit form and auto-scrolls smoothly into view.
  const editBtn = [...view.container.querySelectorAll('button')]
    .find((btn) => btn.textContent?.trim() === 'Edit') as HTMLButtonElement | undefined;
  assert.ok(editBtn);
  await act(async () => { editBtn.click(); });
  await act(async () => {
    await new Promise<void>((resolve) => dom.window.requestAnimationFrame(() => resolve()));
  });
  assert.ok(view.container.querySelector('[data-paper-edit-form]'));
  assert.deepEqual(scrollCalls, [{ behavior: 'smooth', block: 'nearest' }]);

  // Also check LiteraturePaperRow tag chips no longer use h-5 + leading-none.
  const rowSource = readFileSync(
    path.resolve(repoRoot, 'src/features/literature/components/LiteraturePaperRow.tsx'),
    'utf8',
  );
  assert.match(rowSource, /data-paper-tag[\s\S]*?leading-normal/);
});

// ============================================================================
// 4. LiteratureFilterPopover bounded max-height, scrollable body & sticky footer
// ============================================================================

test('LIB-06/5: LiteratureFilterPopover constrains max-height, scrolls body, and exposes sticky Reset/Apply footer', async (t) => {
  currentLocale = 'zh-CN';
  const { default: LiteratureFilterPopover } = await loadBundledModule(
    'src/features/literature/components/LiteratureFilterPopover.tsx',
  );

  const anchor = dom.window.document.createElement('button');
  anchor.getBoundingClientRect = () => ({
    left: 100, right: 180, top: 80, bottom: 112, width: 80, height: 32, x: 100, y: 80, toJSON() {},
  });
  dom.window.document.body.appendChild(anchor);
  t.after(() => anchor.remove());

  const originalInnerHeight = dom.window.innerHeight;
  Object.defineProperty(dom.window, 'innerHeight', { value: 720, configurable: true, writable: true });
  t.after(() => {
    Object.defineProperty(dom.window, 'innerHeight', { value: originalInnerHeight, configurable: true, writable: true });
  });

  const changes: Array<typeof DEFAULT_LIBRARY_FILTERS> = [];
  let closedCount = 0;
  const activeFilters = { ...DEFAULT_LIBRARY_FILTERS, favorite: true, tagIds: ['t1'] };

  const view = await mountComponent(LiteratureFilterPopover, {
    id: 'test-filter-popover',
    anchor,
    filters: activeFilters,
    tags: Array.from({ length: 15 }, (_, idx) => ({
      id: `t${idx + 1}`, name: `grouping-tag-${idx + 1}`, color: null, count: idx + 1,
    })),
    onChange: (next: typeof DEFAULT_LIBRARY_FILTERS) => changes.push(next),
    onClose: () => { closedCount += 1; },
  });
  t.after(() => view.unmount());

  const dialog = dom.window.document.getElementById('test-filter-popover') as HTMLElement | null;
  assert.ok(dialog);
  assert.equal(dialog.className.includes('max-h-[min(75vh,520px)]'), true, 'popover must cap max-height to min(75vh, 520px)');
  assert.match(dialog.className, /\bflex-col\b/);
  assert.equal(dialog.style.maxHeight, '520px');

  const body = dialog.querySelector('[data-filter-popover-body]') as HTMLElement | null;
  const footer = dialog.querySelector('[data-filter-popover-footer]') as HTMLElement | null;
  assert.ok(body && footer);
  assert.match(body.className, /\boverflow-y-auto\b/);
  assert.match(footer.className, /\bsticky\b/);
  assert.match(footer.className, /\bbottom-0\b/);

  const resetBtn = dialog.querySelector('[data-filter-reset]') as HTMLButtonElement | null;
  const applyBtn = dialog.querySelector('[data-filter-apply]') as HTMLButtonElement | null;
  assert.ok(resetBtn && applyBtn);
  assert.equal(resetBtn.disabled, false);

  await act(async () => { resetBtn.click(); });
  assert.equal(changes.length, 1);
  assert.equal(changes[0].favorite, false);
  assert.deepEqual(changes[0].tagIds, []);

  // Type a year and click Apply -> commits year and closes popover.
  const fromYearInput = dialog.querySelector('input[aria-label="起始年份"]') as HTMLInputElement;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!;
    setter.call(fromYearInput, '2022');
    fromYearInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    fromYearInput.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  });
  await act(async () => { applyBtn.click(); });
  assert.equal(closedCount, 1);
  assert.equal(changes.at(-1)?.yearFrom, 2022);
});

// ============================================================================
// 5. usePaperSelection Ctrl+Click preserves previously single-selected paper
// ============================================================================

test('LIB-06/2d: Ctrl+Click multi-selection preserves previously single-selected/focused paper', async (t) => {
  const { usePaperSelection } = await loadBundledModule(
    'src/features/literature/hooks/usePaperSelection.ts',
    {
      library: `
        export const listAllLibraryPaperIds = async () => [];
        export const queryLibraryPapers = async () => ({ papers: [], total: 0 });
      `,
    },
  );

  const papers = [makePaper('p1'), makePaper('p2'), makePaper('p3')];
  let latestSelection: any = null;
  let latestSelectedId: string | null = 'p1';

  function Harness() {
    const [selectedPaperId, setSelectedPaperId] = React.useState('p1');
    latestSelectedId = selectedPaperId;
    const papersRef = React.useRef(papers);
    const [, setBatchWorking] = React.useState(false);
    const [, setStatusMessage] = React.useState('');
    const [, setError] = React.useState('');

    const selection = usePaperSelection({
      demoLibrary: null,
      papers,
      papersRef,
      papersTotal: papers.length,
      selectedPaperId,
      setSelectedPaperId,
      selectedCategoryId: 'all',
      searchQuery: '',
      filters: DEFAULT_LIBRARY_FILTERS,
      mineruPaperIds: [],
      paperSort: { sortBy: 'importedAt', sortDirection: 'desc' },
      resolveDemoPapers: () => papers,
      l: (zh: string) => zh,
      setBatchWorking,
      setStatusMessage,
      setError,
    });
    latestSelection = selection;
    return null;
  }

  const view = await mountComponent(Harness, {});
  t.after(() => view.unmount());

  // Initial state: p1 is focused/single-selected, multi-selection is empty.
  assert.equal(latestSelectedId, 'p1');
  assert.deepEqual(latestSelection.multiSelectedPaperIds, []);

  // Ctrl+click p2 -> MUST keep both p1 and p2 selected!
  await act(async () => {
    latestSelection.handleSelectPaperWithModifiers('p2', { ctrlKey: true });
  });
  assert.deepEqual(latestSelection.multiSelectedPaperIds, ['p1', 'p2']);

  // Ctrl+click p3 -> adds p3.
  await act(async () => {
    latestSelection.handleSelectPaperWithModifiers('p3', { ctrlKey: true });
  });
  assert.deepEqual(latestSelection.multiSelectedPaperIds, ['p1', 'p2', 'p3']);

  // Normal click p2 -> exits multi-select and focuses p2.
  await act(async () => {
    latestSelection.handleSelectPaperWithModifiers('p2');
  });
  assert.deepEqual(latestSelection.multiSelectedPaperIds, []);
  assert.equal(latestSelectedId, 'p2');

  // Ctrl+click p3 after clicking p2 -> MUST keep both p2 and p3 selected!
  await act(async () => {
    latestSelection.handleSelectPaperWithModifiers('p3', { ctrlKey: true });
  });
  assert.deepEqual(latestSelection.multiSelectedPaperIds, ['p2', 'p3']);

  // Normal click p1 then Ctrl+click p1 toggles p1 into multi-select, second Ctrl+click clears it.
  await act(async () => {
    latestSelection.handleSelectPaperWithModifiers('p1');
  });
  await act(async () => {
    latestSelection.handleSelectPaperWithModifiers('p1', { ctrlKey: true });
  });
  assert.deepEqual(latestSelection.multiSelectedPaperIds, ['p1']);
  await act(async () => {
    latestSelection.handleSelectPaperWithModifiers('p1', { ctrlKey: true });
  });
  assert.deepEqual(latestSelection.multiSelectedPaperIds, []);
});

// ============================================================================
// 6. LiteratureLibraryView responsive widths, <1040px drawer & single-row KB batch bar
// ============================================================================

test('LIB-06/2c: resolveLibraryResponsiveLayout clamps wide columns and switches to drawer below 1040px', () => {
  assert.equal(LIBRARY_DETAILS_DRAWER_BREAKPOINT, 1040);

  // Unmeasured JSDOM preserves desktop defaults.
  const unmeasured = resolveLibraryResponsiveLayout(0, 248, 420);
  assert.equal(unmeasured.detailsAsDrawer, false);
  assert.equal(unmeasured.categoryWidth, 248);
  assert.equal(unmeasured.detailsWidth, 420);

  // 960px–1091px windows produce ~900–1035px library container widths -> drawer mode.
  for (const width of [900, 920, 980, 1039]) {
    const layout = resolveLibraryResponsiveLayout(width, 248, 420);
    assert.equal(layout.detailsAsDrawer, true, `width ${width} must use drawer mode`);
    assert.ok(layout.categoryWidth + 360 <= width, `category + center must fit inside ${width}`);
    assert.ok(layout.drawerWidth <= width - 48, `drawer width must fit cleanly inside ${width}`);
  }

  // >= 1040px stays 3-column and clamps oversized persisted widths so sum never exceeds container.
  for (const width of [1040, 1100, 1380]) {
    const layout = resolveLibraryResponsiveLayout(width, 400, 700);
    assert.equal(layout.detailsAsDrawer, false, `width ${width} must use 3-column split`);
    assert.ok(
      layout.categoryWidth + 360 + layout.detailsWidth <= width,
      `3-column sum (${layout.categoryWidth}+360+${layout.detailsWidth}) must not exceed ${width}`,
    );
  }
});

test('LIB-06/2a,2b,2c: LiteratureLibraryView uses Include/Exclude KB, single-row batch bar with More menu, and narrow <1040px slide-over drawer', async (t) => {
  currentLocale = 'en-US';
  dom.window.localStorage.clear();

  // Mock ResizeObserver to drive container widths deterministically.
  let roCallback: ((entries: Array<{ contentRect: { width: number } }>) => void) | null = null;
  const origRO = (globalThis as any).ResizeObserver;
  (globalThis as any).ResizeObserver = class MockResizeObserver {
    constructor(cb: any) { roCallback = cb; }
    observe() {}
    disconnect() {}
  };
  t.after(() => {
    (globalThis as any).ResizeObserver = origRO;
  });

  const noop = 'const noop = () => {};';
  const asyncNoop = 'const asyncNoop = async () => {};';
  const { default: LiteratureLibraryView } = await loadBundledModule(
    'src/features/literature/LiteratureLibraryView.tsx',
    {
      '../../services/library': `
        export const clearLibraryPaperRagIndex = async () => {};
        export const createSavedLibraryView = async () => ({ id: 'v', name: 'v' });
        export const deleteSavedLibraryView = async () => {};
        export const listLibraryCitationKeys = async () => [];
        export const listSavedLibraryViews = async () => [];
        export const updateSavedLibraryView = async () => ({ id: 'v', name: 'v' });
      `,
      ImportConfirmationDialog: 'export default function ImportConfirmationDialog() { return null; }',
      LibraryConfirmDialog: 'export default function LibraryConfirmDialog() { return null; }',
      PdfQualityPanel: `
        import React from 'react';
        export function PdfBatchQualityDialog({ selectedPaperIds, onClose }) {
          return React.createElement('button', { 'data-quality-ids': selectedPaperIds.join(','), onClick: onClose }, 'Close quality');
        }
      `,
      LibraryTextInputDialog: 'export default function LibraryTextInputDialog() { return null; }',
      LiteratureCategorySidebar: 'export default function LiteratureCategorySidebar() { return null; }',
      useAttachmentRebuild: 'export const useAttachmentRebuild = () => ({ states: {} });',
      LiteraturePaperDetails: 'import React from "react"; export default function LiteraturePaperDetails() { return React.createElement("div", { "data-details-content": "1" }, "Paper details body"); }',
      TranslatedPdfLanguageBatchDialog: 'export default function TranslatedPdfLanguageBatchDialog() { return null; }',
      TranslatedPdfLanguageConfirmDialog: 'export default function TranslatedPdfLanguageConfirmDialog() { return null; }',
      LiteraturePaperList: 'export default function LiteraturePaperList() { return null; }',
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
          const p1 = { id: 'p1', title: 'Alpha Paper', categoryIds: [], authors: [], tags: [], attachments: [], keywords: [], ragEnabled: true };
          const p2 = { id: 'p2', title: 'Beta Paper', categoryIds: [], authors: [], tags: [], attachments: [], keywords: [], ragEnabled: true };
          return {
            settings: {}, categories: [], flatCategories: [], papers: [p1, p2], papersTotal: 2,
            papersRef: { current: [p1, p2] }, ragStatusAvailable: true, papersLoadingMore: false,
            paperStatuses: {}, loading: false, papersRefreshing: false, statusMessage: '', error: '',
            searchQuery: '', setSearchQuery: noop, selectedPaperId: 'p1', setSelectedPaperId: noop,
            selectedCategoryId: null, selectedPaper: p1, libraryStorageDir: '', mineruPaperIds: [],
            paperSort: { sortBy: 'title', sortDirection: 'asc' }, setPaperSort: noop,
            filters: {}, setFilters: noop, libraryTags: [], refreshAll: async () => {},
            loadMorePapers: async () => {}, handleSelectCategory: noop, resolveDemoPapers: () => [],
            showDemoLockedMessage: noop, setStatusMessage: noop, setError: noop,
          };
        }
      `,
      usePaperSelection: `
        ${noop}
        export function usePaperSelection() {
          const p1 = { id: 'p1', title: 'Alpha Paper' };
          const p2 = { id: 'p2', title: 'Beta Paper' };
          return {
            multiSelectedPaperIds: ['p1', 'p2'], selectedCount: 2, selectAllState: 'all',
            multiSelectedPapers: [p1, p2], paperSelectionRef: { current: { ids: ['p1', 'p2'] } },
            clearMultiSelection: noop, handleSelectPaperWithModifiers: noop,
            resolveSelectedPapers: async () => [p1, p2], handleToggleSelectAll: noop,
          };
        }
      `,
      useMetadataJobs: `
        ${noop} ${asyncNoop}
        export function useMetadataJobs() {
          return {
            metadataWorking: false, setMetadataWorking: noop, resolveLlmMetadataFallback: async () => null,
            handleSavePaper: asyncNoop, handleToggleFavorite: asyncNoop, handleSetPaperTier: asyncNoop,
            handleGenerateTranslatedPdf: asyncNoop, handleAttachTranslatedPdf: asyncNoop,
            handleRemoveTranslatedPdf: asyncNoop, handleUpdateTranslatedPdfLanguage: asyncNoop,
            removeTranslatedPdfAfterConfirm: asyncNoop, tagDialogPaper: null, setTagDialogPaper: noop,
            metadataDialog: null, setMetadataDialog: noop, metadataDialogBusy: false,
            handleSubmitMetadataDialog: asyncNoop, handleSubmitPaperTag: asyncNoop,
            translatedPdfAttachDraft: null, setTranslatedPdfAttachDraft: noop,
            handleConfirmTranslatedPdfAttach: asyncNoop,
          };
        }
      `,
      useImportFlow: `${asyncNoop} export function useImportFlow() { return { dropActive: false, importDialogOpen: false, importDrafts: [], localImportMetadataWorking: false, handleImportPdfs: asyncNoop, handleImportDraftChange: () => {}, handleRemoveImportDraft: () => {}, handleAutoFillImportMetadata: asyncNoop, handleCloseImportDialog: () => {}, handleConfirmImportDrafts: asyncNoop }; }`,
      usePdfAssetAudit: `${asyncNoop} export function usePdfAssetAudit() { return { pdfAssetAuditOpen: false, setPdfAssetAuditOpen: () => {}, pdfAssetAuditLoading: false, pdfAssetAuditError: '', pdfAssetInventory: null, pdfAssetNamePlan: null, pdfAssetOperations: [], duplicatePdfAttachmentIds: new Set(), handleInspectPdfAssets: asyncNoop }; }`,
      useBatchOperations: `
        ${noop} ${asyncNoop}
        export function useBatchOperations() {
          return {
            handleBeginBatchTranslatedPdfLanguage: noop, handleOpenBatchPdfNormalizeDialog: noop,
            handleBatchSetTier: asyncNoop, handleBatchMoveToCategory: asyncNoop,
            handleBatchIncludeRag: noop, handleBatchExcludeRag: noop, handleBatchSetFavorite: noop,
            handleBatchDeletePapers: noop, handlePaperReorder: asyncNoop, applyRagMembership: asyncNoop,
            handleDeletePaper: noop, deletePapersAfterConfirm: asyncNoop, deletePaperAfterConfirm: asyncNoop,
            translatedPdfLanguageBatch: null, setTranslatedPdfLanguageBatch: noop, handleSaveBatchTranslatedPdfLanguage: asyncNoop,
          };
        }
      `,
      useCategoryActions: `
        ${noop} ${asyncNoop}
        export function useCategoryActions() {
          return {
            handleCreateCategory: noop, handleRenameCategory: noop, handleDeleteCategory: noop,
            handleToggleCategoryDefaultRag: noop, handleSetCategoryRagMembership: noop, handleMoveCategory: noop,
            handleCategoryDrop: asyncNoop, handlePaperDragStart: noop, handlePaperDropOnCategory: noop,
            paperDragOverCategoryId: null, setPaperDragOverCategoryId: noop, deleteCategoryAfterConfirm: asyncNoop,
            categoryNameDialog: null, setCategoryNameDialog: noop, handleSubmitCategoryName: asyncNoop,
          };
        }
      `,
      useSavedLibraryViews: `
        ${noop} ${asyncNoop}
        export function useSavedLibraryViews() {
          return {
            builtInSmartViews: [], savedViews: [], smartViewCounts: {}, activeSavedViewId: null,
            savedViewDialog: null, setSavedViewDialog: noop, clearActiveSavedView: noop,
            handleSelectSavedView: noop, handleOpenCreateSavedView: noop,
            handleSubmitSavedViewName: asyncNoop, handleUpdateSavedViewRules: asyncNoop,
            handleDeleteSavedView: asyncNoop,
          };
        }
      `,
    },
  );

  const view = await mountComponent(LiteratureLibraryView, {
    onOpenPaper: () => {},
    onBatchTranslatePaperTitles: () => {},
    onBatchExportBib: () => {},
    onPreviewBatchRagIndex: async () => null,
  });
  t.after(() => view.unmount());

  // 1) Check batch bar EN copy & single-row layout & More batch actions menu.
  const batchBar = view.container.querySelector('[data-library-batch-bar]') as HTMLElement | null;
  assert.ok(batchBar);
  assert.match(batchBar.className, /\bflex-nowrap\b/, 'batch bar must stay single-row');
  const batchText = batchBar.textContent ?? '';
  assert.match(batchText, /Include in KB/);
  assert.match(batchText, /Exclude from KB/);
  assert.equal(batchText.includes('Include in Library'), false, 'must never mistranslate KB as Library');
  assert.equal(batchText.includes('Exclude from Library'), false, 'must never mistranslate KB as Library');
  assert.match(batchText, /More batch actions/);

  const moreBtn = batchBar.querySelector('[data-batch-more-actions]') as HTMLButtonElement | null;
  assert.ok(moreBtn);
  await act(async () => { moreBtn.click(); });
  const menuItems = [...dom.window.document.body.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent?.trim());
  assert.ok(menuItems.some((item) => item?.includes('Favorite')), 'More menu should contain Favorite');
  assert.ok(menuItems.some((item) => item?.includes('Translate Titles')), 'More menu should contain Translate Titles');
  assert.ok(menuItems.some((item) => item?.includes('Export Bib')), 'More menu should contain Export Bib');
  assert.ok(menuItems.some((item) => item?.includes('Set translated PDF language')), 'More menu should contain Set translated PDF language');
  assert.ok(menuItems.some((item) => item?.includes('Normalize Filenames')), 'More menu should contain Normalize Filenames');
  await act(async () => {
    dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });

  await act(async () => { moreBtn.click(); });
  const checkPdfs = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    .find(item => item.textContent?.includes('Batch PDF check'));
  assert.ok(checkPdfs);
  await act(async () => { checkPdfs.click(); });
  const qualityDialog = view.container.querySelector<HTMLButtonElement>('[data-quality-ids]');
  assert.equal(qualityDialog?.dataset.qualityIds, 'p1,p2');
  await act(async () => { qualityDialog!.click(); });

  // 2) Drive ResizeObserver to 920px (narrow 980x720 window) -> switches to drawer mode.
  assert.ok(roCallback, 'ResizeObserver should be attached to library workspace root');
  await act(async () => {
    roCallback!([{ contentRect: { width: 920 } }]);
  });

  const rootEl = view.container.querySelector('[data-pane-resize-root="library"]') as HTMLElement;
  assert.equal(rootEl.getAttribute('data-library-details-mode'), 'drawer');
  assert.equal(view.container.querySelector('[data-library-resize-handle="details"]'), null, 'details resize handle hidden in drawer mode');
  assert.equal(view.container.querySelector('[data-library-details-drawer]'), null, 'drawer starts closed on narrow resize');

  const openDrawerBtn = view.container.querySelector('[data-library-open-details-drawer]') as HTMLButtonElement | null;
  assert.ok(openDrawerBtn, 'narrow viewport must show Details drawer toggle');
  await act(async () => { openDrawerBtn.click(); });

  const drawer = view.container.querySelector('[data-library-details-drawer]') as HTMLElement | null;
  assert.ok(drawer, 'clicking Details toggle opens slide-over drawer');
  assert.equal(drawer.style.width, '420px');
  assert.equal(document.activeElement, drawer.querySelector('[data-library-close-details-drawer]'));

  // Escape dismisses drawer.
  await act(async () => {
    dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  });
  assert.equal(view.container.querySelector('[data-library-details-drawer]'), null, 'Escape must dismiss details drawer');

  assert.equal(document.activeElement, openDrawerBtn, 'closing restores focus to Details');

  // Close button dismisses drawer.
  await act(async () => { openDrawerBtn.click(); });
  assert.ok(view.container.querySelector('[data-library-details-drawer]'));
  const closeBtn = view.container.querySelector('[data-library-close-details-drawer]') as HTMLButtonElement | null;
  assert.ok(closeBtn);
  await act(async () => { closeBtn.click(); });
  assert.equal(view.container.querySelector('[data-library-details-drawer]'), null, 'close button must dismiss details drawer');

  // Resize back to 1380px -> restores 3-column split mode.
  await act(async () => {
    roCallback!([{ contentRect: { width: 1380 } }]);
  });
  assert.equal(rootEl.getAttribute('data-library-details-mode'), 'split');
  assert.ok(view.container.querySelector('[data-library-resize-handle="details"]'));
});


test('record deletion requires a fresh file opt-in for single and batch operations', async (t) => {
  const { useBatchOperations } = await loadBundledModule('src/features/literature/hooks/useBatchOperations.ts', {});
  const paper = makePaper('chosen');
  const requests: Array<{ kind: string; deleteFiles: boolean }> = [];
  function TestActions() {
    const actions = useBatchOperations({
      catalog: { selectedCategory: { systemKey: 'all' } },
      demoMode: false,
      paperSelectionRef: { current: { ids: ['chosen', 'second'] } },
      setConfirmDialog: (request: typeof requests[number]) => requests.push(request),
    });
    return React.createElement('div', null,
      React.createElement('button', { onClick: () => actions.handleDeletePaper(paper) }, 'Single'),
      React.createElement('button', { onClick: actions.handleBatchDeletePapers }, 'Batch'),
    );
  }
  const view = await mountComponent(TestActions, {});
  t.after(() => view.unmount());
  const [single, batch] = view.container.querySelectorAll('button');
  await act(async () => { single.click(); batch.click(); });
  assert.deepEqual(requests, [
    { kind: 'delete-paper', paper, deleteFiles: false },
    { kind: 'delete-papers', paperIds: ['chosen', 'second'], deleteFiles: false },
  ]);
});

test('delete confirmation focuses Cancel and submits the explicit file choice', async (t) => {
  const { default: LibraryConfirmDialog } = await loadBundledModule(
    'src/features/literature/components/LibraryConfirmDialog.tsx', {},
  );
  const decisions: boolean[] = [];
  function TestDialog() {
    const [checked, setChecked] = React.useState(false);
    return React.createElement(LibraryConfirmDialog, {
      open: true, danger: true, title: 'Delete record', description: 'Paper A',
      confirmLabel: 'Delete', cancelLabel: 'Cancel', deleteFiles: checked,
      onDeleteFilesChange: setChecked, onClose() {}, onConfirm: () => decisions.push(checked),
    });
  }
  const view = await mountComponent(TestDialog, {});
  t.after(() => view.unmount());
  await new Promise<void>(resolve => dom.window.requestAnimationFrame(() => resolve()));
  const dialog = document.querySelector('[role="dialog"]')!;
  const choice = dialog.querySelector('input')!;
  const [cancel, confirm] = dialog.querySelectorAll('button');
  assert.equal(document.activeElement, cancel);
  assert.equal(choice.checked, false);
  await act(async () => { confirm.click(); choice.click(); });
  await act(async () => { confirm.click(); });
  assert.deepEqual(decisions, [false, true]);
});

test('translation replacement names the action and only submits a valid or unset language', async (t) => {
  currentLocale = 'en-US';
  const { default: ConfirmLanguage } = await loadBundledModule(
    'src/features/literature/components/TranslatedPdfLanguageConfirmDialog.tsx', {},
  );
  const values: Array<string | null> = [];
  const view = await mountComponent(ConfirmLanguage, {
    paperTitle: 'Paper', fileName: 'translation.pdf', replacing: true, defaultLanguage: 'English',
    onClose() {}, onConfirm: (language: string | null) => values.push(language),
  });
  t.after(() => view.unmount());
  const dialog = document.querySelector('[role="dialog"]')!;
  const submit = dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const input = dialog.querySelector('input')!;
  assert.equal(submit.textContent, 'Replace translated PDF');
  assert.equal(input.value, 'en');
  async function enter(value: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
  }
  await enter('not a language!');
  assert.equal(submit.disabled, true);
  assert.ok(dialog.querySelector('[role="alert"]'));
  await enter('pt-br');
  await act(async () => submit.click());
  await enter('');
  await act(async () => submit.click());
  assert.deepEqual(values, ['pt-BR', null]);
});

test('translated PDF confirmation defaults an omitted language to zh-CN', async (t) => {
  currentLocale = 'en-US';
  const { default: ConfirmLanguage } = await loadBundledModule(
    'src/features/literature/components/TranslatedPdfLanguageConfirmDialog.tsx', {},
  );
  const values: Array<string | null> = [];
  const view = await mountComponent(ConfirmLanguage, {
    paperTitle: 'Paper', fileName: 'translation.pdf',
    onClose() {}, onConfirm: (language: string | null) => values.push(language),
  });
  t.after(() => view.unmount());
  const dialog = document.querySelector('[role="dialog"]')!;
  const input = dialog.querySelector('input')!;
  const submit = dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  assert.equal(input.value, 'zh-CN');
  await act(async () => submit.click());
  assert.deepEqual(values, ['zh-CN']);
});

test('single-paper rename limits select-all to the visible tab and omits library rollback history', async (t) => {
  currentLocale = 'en-US';
  const { default: Normalize } = await loadBundledModule(
    'src/features/literature/dialogs/PdfFilenameNormalizeDialog.tsx', {
      library: `
        export const previewLibraryPdfAssetNames = async () => ({
          planHash: 'test', operations: ['original', 'translated'].map(role => ({
            role, paperId: 'paper', paperTitle: 'Study', attachmentId: role, executionStatus: 'rename',
            action: 'rename-preview', currentFileName: role + '.pdf', proposedFileName: 'new-' + role + '.pdf',
          })),
        });
        export const listLibraryPdfAssetOperations = async () => { throw new Error('Unexpected library-wide history'); };
        export const applyLibraryPdfAssetNames = async () => {};
        export const rollbackLibraryPdfAssetOperation = async () => {};
      `,
    },
  );
  const view = await mountComponent(Normalize, { open: true, scope: { paperIds: ['paper'] }, onClose() {} });
  t.after(() => view.unmount());
  const dialog = document.querySelector('[role="dialog"]')!;
  const header = () => dialog.querySelector<HTMLInputElement>('thead input')!;
  const tab = (label: string) => [...dialog.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    .find(button => button.textContent?.includes(label))!;
  assert.equal(header().checked, true);
  await act(async () => header().click());
  await act(async () => tab('Translated only').click());
  await act(async () => header().click());
  await act(async () => tab('All').click());
  assert.deepEqual([...dialog.querySelectorAll<HTMLInputElement>('tbody input')].map(input => input.checked), [false, true]);
  assert.equal(dialog.querySelector('[role="alert"]'), null);
});
