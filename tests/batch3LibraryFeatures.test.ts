import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

import {
  buildCitationKey,
  paperToBibtexEntry,
  papersToBibtex,
} from '../src/utils/bibtex.ts';
import {
  isSideBySideTranslatedAttachment,
  resolvePaperSideBySidePdfAttachment,
  resolvePaperTranslatedPdfAttachment,
} from '../src/utils/libraryPaper.ts';
import { deriveRetainPdfUiState } from '../src/features/literature/retainPdfUiState.ts';
import {
  buildPaperDraftUpdateRequest,
  createPaperDetailsDraft,
  paperDraftChanged,
} from '../src/features/literature/details/paperDetailsDraft.ts';
import { metadataUpdateForPaper } from '../src/features/literature/literatureLibraryUtils.ts';
import { isValidCitationKey } from '../src/features/literature/metadataValidation.ts';
import { DEFAULT_LIBRARY_FILTERS, parseLibraryFilters } from '../src/features/literature/libraryFilters.ts';
import {
  buildSavedViewCountQuery,
  computeDemoSmartViewCounts,
  createDefaultSmartViewPresets,
  parseSavedViewState,
  resolveSavedViewCategoryId,
  serializeSavedViewFilterJson,
} from '../src/features/literature/savedViewUtils.ts';
import type {
  LiteratureAttachment,
  LiteratureCategory,
  LiteraturePaper,
  SavedLibraryView,
} from '../src/types/library.ts';
import type { MetadataLookupResult } from '../src/types/metadata.ts';
import type { RetainPdfJob, RetainPdfStatus } from '../src/services/retainPdf.ts';
import type { ZoteroLibraryItem, ZoteroLocalSyncSnapshot } from '../src/types/reader.ts';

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
(globalThis as Record<string, unknown>).__pqB3LibLocale = () => currentLocale;

const LUCIDE_EXPORTS = [
  'AlertTriangle', 'Archive', 'ArrowDownUp', 'Bookmark', 'BookOpenText', 'Check',
  'CheckCircle2', 'ChevronDown', 'ChevronRight', 'Copy', 'Database', 'ExternalLink',
  'FilePlus2', 'FileText', 'Filter', 'Folder', 'FolderOpen', 'FolderPlus',
  'GitBranch', 'GripVertical', 'Info', 'Languages', 'LayoutGrid', 'Loader2',
  'MoreHorizontal', 'PanelRightOpen', 'Pencil', 'Plus', 'RefreshCw', 'Search',
  'Sparkles', 'Square', 'SquareCheck', 'SquareMinus', 'Star', 'Tag', 'Trash2', 'X',
].map((name) => `export const ${name} = () => null;`).join('\n');

async function loadBundledModule(
  entryPoint: string,
  mocks: Record<string, string> = {},
): Promise<Record<string, any>> {
  const allMocks: Record<string, string> = {
    uiLanguage: `
      export const useLocaleText = () => (zh, en) => (globalThis.__pqB3LibLocale() === 'en-US' ? en : zh);
      export const useAppLocale = () => globalThis.__pqB3LibLocale();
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
      name: 'batch3-library-features-mocks',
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

function makeAttachment(overrides: Partial<LiteratureAttachment> = {}): LiteratureAttachment {
  return {
    id: overrides.id ?? 'att-1',
    paperId: overrides.paperId ?? 'p-1',
    kind: overrides.kind ?? 'pdf',
    originalPath: overrides.originalPath ?? null,
    storedPath: overrides.storedPath ?? 'D:/lib/paper.pdf',
    relativePath: overrides.relativePath ?? null,
    language: overrides.language ?? null,
    variant: overrides.variant,
    fileName: overrides.fileName ?? 'paper.pdf',
    mimeType: 'application/pdf',
    fileSize: 100,
    contentHash: overrides.contentHash ?? null,
    createdAt: overrides.createdAt ?? 100,
    missing: overrides.missing ?? false,
  };
}

function makePaper(overrides: Partial<LiteraturePaper> = {}): LiteraturePaper {
  return {
    id: overrides.id ?? 'p-1',
    title: overrides.title ?? 'Sample Paper',
    titleZh: overrides.titleZh ?? null,
    year: overrides.year ?? '2025',
    publication: overrides.publication ?? 'AIAA Journal',
    doi: overrides.doi ?? null,
    url: overrides.url ?? null,
    abstractText: overrides.abstractText ?? null,
    itemType: overrides.itemType ?? 'journalArticle',
    tier: overrides.tier ?? null,
    publisher: overrides.publisher ?? null,
    institution: overrides.institution ?? null,
    reportNumber: overrides.reportNumber ?? null,
    volume: overrides.volume ?? null,
    issue: overrides.issue ?? null,
    pages: overrides.pages ?? null,
    isbn: overrides.isbn ?? null,
    issn: overrides.issn ?? null,
    language: overrides.language ?? null,
    citationKey: overrides.citationKey ?? null,
    keywords: overrides.keywords ?? [],
    importedAt: overrides.importedAt ?? 1000,
    updatedAt: overrides.updatedAt ?? 2000,
    lastReadAt: overrides.lastReadAt ?? null,
    readingProgress: overrides.readingProgress ?? 0,
    isFavorite: overrides.isFavorite ?? false,
    userNote: overrides.userNote ?? null,
    aiSummary: overrides.aiSummary ?? null,
    citation: overrides.citation ?? null,
    source: overrides.source ?? 'local',
    sortOrder: overrides.sortOrder ?? 0,
    authors: overrides.authors ?? [],
    tags: overrides.tags ?? [],
    categoryIds: overrides.categoryIds ?? [],
    attachments: overrides.attachments ?? [],
    ragEnabled: overrides.ragEnabled ?? true,
  };
}

function makeRetainPdfJob(overrides: Partial<RetainPdfJob> = {}): RetainPdfJob {
  return {
    paperId: 'p-1',
    paperTitle: 'Sample Paper',
    jobId: 'job-1',
    status: 'attached',
    stage: 'finished',
    stageDetail: '译版 PDF 已附加',
    progress: null,
    error: '',
    createdAt: 1,
    updatedAt: 2,
    attachmentId: 'att-std',
    sideBySideAttachmentId: '',
    pageCountMismatch: null,
    ...overrides,
  };
}

function makeRetainPdfStatus(overrides: Partial<RetainPdfStatus> = {}): RetainPdfStatus {
  return {
    installed: true,
    running: true,
    apiBase: 'http://127.0.0.1:41000',
    executablePath: 'C:/RetainPDF/RetainPDF.exe',
    config: {
      provider: 'paddle',
      model: 'deepseek-chat',
      baseUrl: 'https://api.deepseek.com/v1',
      ready: true,
      missing: [],
      configPath: 'C:/RetainPDF/desktop-config.json',
    },
    jobs: [],
    ...overrides,
  };
}

// ============================================================================
// 1. LIB-03: RetainPDF v5.2.0 UI Closure
// ============================================================================

test('LIB-03/1: libraryPaper distinguishes standard vs sbs translated PDFs so sbs never hijacks primary slot', () => {
  const stdAtt = makeAttachment({
    id: 'att-std',
    kind: 'translated-pdf',
    fileName: 'paper_zh.pdf',
    storedPath: 'D:/lib/translated/paper_zh.pdf',
    createdAt: 100,
  });
  const sbsByName = makeAttachment({
    id: 'att-sbs',
    kind: 'translated-pdf',
    fileName: 'paper_zh_sbs.pdf',
    storedPath: 'D:/lib/translated/paper_zh_sbs.pdf',
    createdAt: 200,
  });
  const sbsByVariant = makeAttachment({
    id: 'att-sbs-var',
    kind: 'translated-pdf',
    variant: 'sbs',
    fileName: 'custom-export.pdf',
    storedPath: 'D:/lib/translated/custom-export.pdf',
    createdAt: 300,
  });

  assert.equal(isSideBySideTranslatedAttachment(stdAtt), false);
  assert.equal(isSideBySideTranslatedAttachment(sbsByName), true);
  assert.equal(isSideBySideTranslatedAttachment(sbsByVariant), true);

  const paperWithBoth = makePaper({ attachments: [stdAtt, sbsByName] });
  assert.equal(resolvePaperTranslatedPdfAttachment(paperWithBoth)?.attachment.id, 'att-std');
  assert.equal(resolvePaperSideBySidePdfAttachment(paperWithBoth)?.attachment.id, 'att-sbs');

  // Fallback to sbs only when no standard translated PDF exists.
  const paperWithOnlySbs = makePaper({ attachments: [sbsByName] });
  assert.equal(resolvePaperTranslatedPdfAttachment(paperWithOnlySbs)?.attachment.id, 'att-sbs');
  assert.equal(resolvePaperTranslatedPdfAttachment(paperWithOnlySbs, { variant: 'standard' }), null);

  // deriveRetainPdfUiState stays 'ready' after sbs download and resets to 'idle' if primary removed.
  const readyWithSbs = deriveRetainPdfUiState({
    status: makeRetainPdfStatus(),
    job: makeRetainPdfJob({ attachmentId: 'att-std', sideBySideAttachmentId: 'att-sbs' }),
    hasPdf: true,
    translatedAttachmentId: 'att-std',
    translatedAttachmentIds: ['att-std', 'att-sbs'],
  });
  assert.equal(readyWithSbs.phase, 'ready');
  assert.equal(readyWithSbs.hasSideBySide, true);

  const readyEvenIfPrimarySlotSwapped = deriveRetainPdfUiState({
    status: makeRetainPdfStatus(),
    job: makeRetainPdfJob({ attachmentId: 'att-std', sideBySideAttachmentId: 'att-sbs' }),
    hasPdf: true,
    translatedAttachmentId: 'att-sbs',
    translatedAttachmentIds: ['att-std', 'att-sbs'],
  });
  assert.equal(readyEvenIfPrimarySlotSwapped.phase, 'ready');

  const removedStandard = deriveRetainPdfUiState({
    status: makeRetainPdfStatus(),
    job: makeRetainPdfJob({ attachmentId: 'att-std', sideBySideAttachmentId: 'att-sbs' }),
    hasPdf: true,
    translatedAttachmentId: 'att-sbs',
    translatedAttachmentIds: ['att-sbs'],
  });
  assert.equal(removedStandard.phase, 'idle');
  assert.equal(removedStandard.canStart, true);
  assert.equal(removedStandard.hasTranslatedPdf, true);
  assert.equal(removedStandard.hasSideBySide, true);
});

test('LIB-03/2: RetainPdfTranslationPanel refreshes status on transitions, shows rerender/sbs when installed-but-stopped, and invokes onChanged after sbs', async (t) => {
  currentLocale = 'zh-CN';
  const listeners = new Set<(event: { payload: any }) => void>();
  let statusCalls = 0;
  let runningNow = false;
  let onChangedCalls = 0;
  const sbsCalls: string[] = [];

  (globalThis as Record<string, unknown>).__pqB3RetainTest = {
    listeners,
    getStatus: async () => {
      statusCalls += 1;
      return makeRetainPdfStatus({ installed: true, running: runningNow });
    },
    getTranslation: async () => makeRetainPdfJob({ status: 'attached', attachmentId: 'att-std' }),
    getStageActions: async () => (
      runningNow
        ? { available: true, jobId: 'job-1', stages: [{ stage: 'render', can_retry: true }, { stage: 'ocr', can_retry: true }] }
        : { available: false, jobId: '', stages: [] }
    ),
    downloadSideBySide: async (paperId: string) => {
      sbsCalls.push(paperId);
      runningNow = true;
      return makeRetainPdfJob({
        status: 'attached',
        attachmentId: 'att-std',
        sideBySideAttachmentId: 'att-sbs',
      });
    },
  };

  const { default: RetainPdfTranslationPanel } = await loadBundledModule(
    'src/features/literature/components/RetainPdfTranslationPanel.tsx',
    {
      retainPdf: `
        export const RETAINPDF_TRANSLATION_EVENT = 'paperquay://retainpdf-translation';
        export const getRetainPdfStatus = () => globalThis.__pqB3RetainTest.getStatus();
        export const getRetainPdfTranslation = (id) => globalThis.__pqB3RetainTest.getTranslation(id);
        export const startRetainPdfTranslationOnce = async (id) => ({ paperId: id, jobId: 'job-1', status: 'starting', stage: '', stageDetail: '', progress: null, error: '', createdAt: 1, updatedAt: 2, attachmentId: '', pageCountMismatch: null });
        export const cancelRetainPdfTranslation = async (id) => ({ paperId: id, jobId: 'job-1', status: 'canceled', stage: '', stageDetail: '', progress: null, error: '', createdAt: 1, updatedAt: 2, attachmentId: '', pageCountMismatch: null });
        export const getRetainPdfStageActions = (id) => globalThis.__pqB3RetainTest.getStageActions(id);
        export const retryRetainPdfStage = async (id) => ({ paperId: id, jobId: 'job-1', status: 'running', stage: 'render', stageDetail: '', progress: null, error: '', createdAt: 1, updatedAt: 2, attachmentId: 'att-std', pageCountMismatch: null });
        export const downloadRetainPdfSideBySide = (id) => globalThis.__pqB3RetainTest.downloadSideBySide(id);
      `,
      event: `
        export async function listen(_name, handler) {
          globalThis.__pqB3RetainTest.listeners.add(handler);
          return () => globalThis.__pqB3RetainTest.listeners.delete(handler);
        }
      `,
    },
  );

  const view = await mountComponent(RetainPdfTranslationPanel, {
    paperId: 'p-1',
    hasPdf: true,
    translatedAttachmentId: 'att-std',
    translatedAttachmentIds: ['att-std'],
    onChanged: () => { onChangedCalls += 1; },
  });
  t.after(async () => {
    await view.unmount();
    delete (globalThis as Record<string, unknown>).__pqB3RetainTest;
  });

  // Wait for initial load
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

  // Even when initial status.running === false (RetainPDF installed, not yet launched), buttons are visible!
  const getButtons = () => [...view.container.querySelectorAll('button')] as HTMLButtonElement[];
  const buttons = () => getButtons().map((b) => b.textContent?.trim() ?? '');
  assert.ok(buttons().some((label) => label.includes('下载双栏对照 PDF')), 'side-by-side button visible when installed');
  assert.ok(buttons().some((label) => label.includes('仅重新排版渲染')), 'rerender button visible when installed');
  assert.ok(buttons().some((label) => label.includes('按当前设置重跑')), 'rerun button visible when installed');
  const initialStatusCalls = statusCalls;

  // Click side-by-side download -> calls IPC, refreshes status, triggers onChanged, stays in ready state!
  const sbsBtn = getButtons().find((b) => b.textContent?.includes('下载双栏对照 PDF'));
  assert.ok(sbsBtn);
  await act(async () => {
    sbsBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  assert.deepEqual(sbsCalls, ['p-1']);
  assert.equal(onChangedCalls, 1, 'onChanged must be invoked after side-by-side download');
  assert.ok(statusCalls > initialStatusCalls, 'status must refresh after action when initially stopped');
  assert.match(view.container.textContent ?? '', /译版 PDF 已附加/);

  // Simulate parent refreshing paper attachments after onChanged -> panel stays ready with sbs badge!
  await view.render({
    paperId: 'p-1',
    hasPdf: true,
    translatedAttachmentId: 'att-std',
    translatedAttachmentIds: ['att-std', 'att-sbs'],
    onChanged: () => { onChangedCalls += 1; },
  });
  assert.match(view.container.textContent ?? '', /译版 PDF 与双栏对照 PDF 已附加/);

  // Terminal event transition refreshes status quietly.
  const beforeEventStatusCalls = statusCalls;
  await act(async () => {
    for (const listener of listeners) {
      listener({
        payload: {
          phase: 'failed',
          job: makeRetainPdfJob({ status: 'failed', error: 'render failed' }),
        },
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  assert.ok(statusCalls > beforeEventStatusCalls, 'status must refresh on terminal job event transition');
});

test('translation shortcuts replace, edit, reveal and remove the selected attachment', async t => {
  currentLocale = 'en-US';
  const revealed: string[] = [];
  Reflect.set(globalThis, '__pqRevealTranslation', (path: string) => revealed.push(path));
  t.after(() => { currentLocale = 'zh-CN'; Reflect.deleteProperty(globalThis, '__pqRevealTranslation'); });
  const { default: StatusBar } = await loadBundledModule('src/features/literature/details/PaperDetailsStatusBar.tsx', {
    desktop: 'export const revealLocalPath = async path => { globalThis.__pqRevealTranslation(path); return { ok: true }; };',
    toast: 'export const toast = () => {};',
    literatureUi: 'export const paperTranslatedPdfAttachment = paper => ({ attachment: paper.attachments[0], path: paper.attachments[0].storedPath });',
  });
  const paper = makePaper({ attachments: [
    makeAttachment({ id: 'first', kind: 'translated-pdf', language: 'fr', variant: 'standard' }),
    makeAttachment({ id: 'second', kind: 'translated-pdf', language: ' Und ', variant: 'sbs', storedPath: 'D:/translations/paper.pdf' }),
  ] });
  const targets: string[] = [];
  const view = await mountComponent(StatusBar, {
    paper, actionState: null, ragStatus: 'none', onOpenPaper() {},
    onAttachTranslatedPdf: (_paper: LiteraturePaper, id: string) => targets.push(id),
    onRemoveTranslatedPdf: (_paper: LiteraturePaper, id: string) => targets.push(id),
    onSetTranslatedPdfLanguage: (id: string) => targets.push(id),
  });
  t.after(() => view.unmount());
  const chip = [...view.container.querySelectorAll('button')].find(button => button.textContent?.includes('Translated PDF'))!;
  for (const action of ['Replace Translated PDF', 'Set Translation Language', 'Show in Folder', 'Remove Translated PDF']) {
    await act(async () => chip.click());
    const item = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(button =>
      button.textContent?.includes(action) && button.textContent.includes('Language pending') && button.textContent.includes('Side by side'));
    assert.ok(item, action);
    await act(async () => item.click());
  }
  assert.deepEqual(targets, ['second', 'second', 'second']);
  assert.deepEqual(revealed, ['D:/translations/paper.pdf']);
});

test('translated-language naming sync respects off, prompts before applying, and applies only managed rename operations', async t => {
  const previews: unknown[] = [];
  const applies: unknown[] = [];
  let operations = [
    { attachmentId: 'managed', executionStatus: 'rename' },
    { attachmentId: 'linked', executionStatus: 'skipped-external' },
  ];
  const mocks = {
    preview(scope: unknown) {
      previews.push(scope);
      return { planHash: 'hash', renameCount: operations.filter(op => op.executionStatus === 'rename').length, operations };
    },
    apply(request: unknown) {
      applies.push(request);
      return { renamedCount: 1, updatedPapers: [], pathMap: {} };
    },
  };
  Reflect.set(globalThis, '__pqLanguageSync', mocks);
  t.after(() => Reflect.deleteProperty(globalThis, '__pqLanguageSync'));
  const { usePdfNamingSync } = await loadBundledModule('src/features/literature/dialogs/PdfFilenameNormalizeDialog.tsx', {
    library: `
      export const previewLibraryPdfAssetNames = scope => globalThis.__pqLanguageSync.preview(scope);
      export const applyLibraryPdfAssetNames = request => globalThis.__pqLanguageSync.apply(request);
      export const listLibraryPdfAssetOperations = async () => [];
      export const rollbackLibraryPdfAssetOperation = async () => {};
    `,
    toast: 'export const toast = Object.assign(() => {}, { success() {}, error() {} });',
  });
  let sync: ReturnType<typeof usePdfNamingSync>;
  function Harness({ policy }: { policy: string }) {
    sync = usePdfNamingSync({ librarySettings: { pdfNamingConfig: { syncOnTranslatedLanguageUpdate: policy } },
      demoMode: false, l: (zh: string) => zh });
    return null;
  }
  const view = await mountComponent(Harness, { policy: 'off' });
  t.after(() => view.unmount());
  const run = () => act(async () => sync.runSync(['p', 'p'], 'translatedLanguage'));
  await run();
  assert.deepEqual(previews, []);
  await view.render({ policy: 'prompt' });
  await run();
  const scope = { paperIds: ['p'], roles: ['translated'] };
  assert.deepEqual(previews, [scope]);
  assert.equal(sync.prompt.renameCount, 1);
  assert.deepEqual(applies, []);
  await act(async () => sync.runSync(['second-paper'], 'translatedLanguage'));
  assert.deepEqual(sync.prompt.paperIds, ['p']);
  await act(async () => sync.dismissPrompt());
  assert.deepEqual(sync.prompt.paperIds, ['second-paper']);
  await act(async () => sync.dismissPrompt());
  assert.equal(sync.prompt, null);
  await view.render({ policy: 'auto' });
  await run();
  assert.deepEqual(applies, [{ planHash: 'hash', attachmentIds: ['managed'], scope }]);
  operations = operations.filter(op => op.attachmentId === 'linked');
  await run();
  assert.equal(applies.length, 1);
});

test('LIB-03/3 & LIB-08/2: useMetadataJobs uses replace semantics for manual Replace Translated PDF and optimistic lock + broadcast for context-menu Add Tag', async (t) => {
  const addAttachmentCalls: any[] = [];
  const updatePaperCalls: any[] = [];
  const nativeEvents: any[] = [];
  const reloadedPapers: any[] = [];
  const statuses: string[] = [];

  const handleNative = (event: Event) => {
    nativeEvents.push((event as CustomEvent).detail?.paper);
  };
  dom.window.addEventListener('paperquay:native-paper-updated', handleNative);
  t.after(() => dom.window.removeEventListener('paperquay:native-paper-updated', handleNative));

  (globalThis as Record<string, unknown>).__pqB3JobsMocks = {
    addAttachment: async (req: any) => {
      addAttachmentCalls.push(req);
      return makePaper({
        id: req.paperId,
        updatedAt: 5000,
        attachments: [
          makeAttachment({ id: 'att-orig', kind: 'pdf' }),
          makeAttachment({
            id: 'att-new-std',
            kind: 'translated-pdf',
            language: req.language ?? 'zh-CN',
            fileName: 'replaced_zh.pdf',
            storedPath: 'D:/lib/translated/replaced_zh.pdf',
            createdAt: 5000,
          }),
        ],
      });
    },
    updatePaper: async (req: any) => {
      updatePaperCalls.push(req);
      if (req.tags?.includes('trigger-conflict')) {
        throw new Error('PAPER_CONFLICT: stale');
      }
      return makePaper({
        id: req.paperId,
        updatedAt: (req.expectedUpdatedAt ?? 2000) + 100,
        tier: req.tier ?? null,
        tags: (req.tags ?? []).map((name: string, idx: number) => ({ id: `t-${idx}`, name, color: null })),
      });
    },
  };
  t.after(() => { delete (globalThis as Record<string, unknown>).__pqB3JobsMocks; });

  const { useMetadataJobs } = await loadBundledModule(
    'src/features/literature/hooks/useMetadataJobs.ts',
    {
      library: `
        export const addLibraryAttachment = (req) => globalThis.__pqB3JobsMocks.addAttachment(req);
        export const removeLibraryAttachment = async () => null;
        export const selectLibraryPdfFiles = async () => [];
        export const setLibraryPaperCategories = async () => { throw new Error('Unexpected second category write'); };
        export const getLibraryPaper = async () => ({ id: 'legacy', updatedAt: 123, categoryIds: ['initial'] });
        export const updateLibraryPaper = (req) => globalThis.__pqB3JobsMocks.updatePaper(req);
        export const updateTranslatedPdfLanguages = async () => ({ changedCount: 0, papers: [] });
      `,
      metadata: 'export const extractLiteratureMetadataWithLlm = async () => null; export const lookupLiteratureMetadata = async () => null;',
      pdfMetadata: 'export const extractLocalPdfMetadataPreview = async () => null;',
      retainPdf: 'export const startRetainPdfTranslationOnce = async () => null;',
      pdfPageCount: 'export const readPdfPageCount = async () => 10;',
      confirmHost: 'export const confirmAction = async () => true;',
      toast: 'export const toast = Object.assign(() => {}, { info() {}, error() {}, success() {} });',
      useLibraryCatalog: 'export const fetchAllLibraryPapers = async () => [];',
    },
  );

  let latestJobs: any = null;
  function Harness() {
    const [, setPaperSaving] = React.useState(false);
    const [, setDialogBusy] = React.useState(false);
    const [, setConfirmDialog] = React.useState(null);
    const [, setError] = React.useState('');
    latestJobs = useMetadataJobs({
      catalog: {
        libraryStorageDir: 'D:/lib',
        allPapersSnapshotRef: { current: [] },
        refreshAll: async () => {},
        reloadAfterPaperUpdate: async (p: LiteraturePaper) => { reloadedPapers.push(p); },
        showDemoLockedMessage: () => {},
      },
      demoMode: false,
      l: (zh: string) => zh,
      metadataLlmPreset: null,
      setStatusMessage: (msg: any) => { if (typeof msg === 'string') statuses.push(msg); },
      setError,
      setPaperSaving,
      setDialogBusy,
      setConfirmDialog,
    });
    return null;
  }

  const view = await mountComponent(Harness, {});
  t.after(() => view.unmount());

  // 1) Replace translated PDF sends replaceExisting + replaceAttachmentId and reports replaced (never "already exists").
  const paperWithOldTrans = makePaper({
    id: 'p-rep',
    attachments: [
      makeAttachment({ id: 'att-orig', kind: 'pdf' }),
      makeAttachment({
        id: 'att-old-std',
        kind: 'translated-pdf',
        language: 'zh-CN',
        fileName: 'old_zh.pdf',
        storedPath: 'D:/lib/translated/old_zh.pdf',
        createdAt: 100,
      }),
    ],
  });
  await act(async () => {
    latestJobs.setTranslatedPdfAttachDraft({ paper: paperWithOldTrans, sourcePath: 'D:/incoming/new.pdf' });
  });
  await act(async () => {
    await latestJobs.handleConfirmTranslatedPdfAttach('zh-CN');
  });

  assert.equal(addAttachmentCalls.length, 1);
  assert.deepEqual(addAttachmentCalls[0], {
    paperId: 'p-rep',
    sourcePath: 'D:/incoming/new.pdf',
    kind: 'translated-pdf',
    language: 'zh-CN',
    variant: 'standard',
    replaceExisting: true,
    replaceAttachmentId: 'att-old-std',
    deleteReplacedFile: true,
  });
  assert.equal(statuses.at(-1), '已替换翻译版 PDF');

  const duplicate = makeAttachment({ id: 'duplicate', kind: 'translated-pdf', fileName: 'duplicate.pdf', language: 'und' });
  const duplicatePaper = makePaper({ id: paperWithOldTrans.id, attachments: [...paperWithOldTrans.attachments, duplicate] });
  Reflect.get(globalThis, '__pqB3JobsMocks').addAttachment = async () => ({
    ...duplicatePaper, attachmentOutcome: { status: 'duplicate', attachmentId: duplicate.id },
  });
  await act(async () => latestJobs.setTranslatedPdfAttachDraft({ paper: paperWithOldTrans, sourcePath: 'D:/incoming/same.pdf' }));
  await act(async () => latestJobs.handleConfirmTranslatedPdfAttach('zh-CN'));
  assert.deepEqual(latestJobs.translatedPdfLanguageDraft, { paper: duplicatePaper, attachmentId: duplicate.id });
  assert.equal(nativeEvents.at(-1).attachmentOutcome, undefined);

  // 2) Context-menu Add Tag passes expectedUpdatedAt and emits native-paper-updated.
  const paperForTag = makePaper({ id: 'p-tag', updatedAt: 7777, tags: [{ id: 't0', name: 'existing', color: null }] });
  await act(async () => {
    latestJobs.setTagDialogPaper(paperForTag);
  });
  await act(async () => {
    await latestJobs.handleSubmitPaperTag('aeroacoustics');
  });

  assert.deepEqual(updatePaperCalls.at(-1), {
    paperId: 'p-tag',
    expectedUpdatedAt: 7777,
    tags: ['existing', 'aeroacoustics'],
  });
  assert.equal(nativeEvents.at(-1)?.id, 'p-tag');
  assert.equal(reloadedPapers.at(-1)?.id, 'p-tag');

  // 3) Context-menu Add Tag reports PAPER_CONFLICT cleanly.
  await act(async () => {
    latestJobs.setTagDialogPaper(paperForTag);
  });
  await act(async () => {
    await latestJobs.handleSubmitPaperTag('trigger-conflict');
  });
  assert.match(statuses.at(-1) ?? '', /已被外部更新/);

  // 4) 1-click handleSetPaperTier passes expectedUpdatedAt and emits native-paper-updated.
  await act(async () => {
    await latestJobs.handleSetPaperTier(paperForTag, 'T1');
  });
  assert.deepEqual(updatePaperCalls.at(-1), {
    paperId: 'p-tag',
    expectedUpdatedAt: 7777,
    tier: 'T1',
  });
  assert.equal(nativeEvents.at(-1)?.tier, 'T1');
  const writesBefore = updatePaperCalls.length;
  await act(async () => {
    await latestJobs.handleSavePaper({ paperId: 'legacy', title: 'Unified edit', expectedUpdatedAt: 123 }, []);
  });
  assert.deepEqual(updatePaperCalls.slice(writesBefore), [{
    paperId: 'legacy', title: 'Unified edit', expectedUpdatedAt: 123, expectedCategoryIds: ['initial'], categoryIds: [],
  }]);
});

// ============================================================================
// 2. LIB-04: Preserve author.rorId & surname/ORCID alignment
// ============================================================================

test('LIB-04/1: paperDetailsDraft preserves author.rorId across draft creation, dirty check, and update request', () => {
  const ror = 'https://ror.org/04p491231';
  const paper = makePaper({
    authors: [
      {
        id: 'a1',
        name: 'Alice Chen',
        givenName: 'Alice',
        familyName: 'Chen',
        affiliation: 'MIT',
        rorId: ror,
        orcid: '0000-0002-1825-0097',
        sortOrder: 0,
      },
      {
        id: 'a2',
        name: 'Bob Li',
        givenName: 'Bob',
        familyName: 'Li',
        affiliation: null,
        rorId: null,
        orcid: null,
        sortOrder: 1,
      },
    ],
  });

  const draft = createPaperDetailsDraft(paper);
  assert.equal(draft.authors[0].rorId, ror);
  assert.equal(draft.authors[1].rorId, null);
  assert.equal(paperDraftChanged(paper, draft), false, 'unchanged draft with rorId must not be dirty');

  // Editing another field (e.g. title or year) must NOT erase author.rorId!
  const edited = { ...draft, year: '2026' };
  assert.equal(paperDraftChanged(paper, edited), true);
  const request = buildPaperDraftUpdateRequest(paper, edited);
  assert.equal(request.authorDetails?.[0].rorId, ror);
  assert.equal('rorId' in (request.authorDetails?.[1] ?? {}), false);
});

test('LIB-04/2: metadataUpdateForPaper preserves & backfills rorId and aligns authors by ORCID/name/surname instead of blind index', () => {
  const rorMit = 'https://ror.org/042nb2s44';
  const rorStanford = 'https://ror.org/00f54p054';

  // Case A: Reordered authors matched by ORCID and normalized name (NOT index!) + rorId preserved & backfilled.
  const paper = makePaper({
    authors: [
      {
        id: 'a1',
        name: 'José García',
        givenName: 'José',
        familyName: 'García',
        affiliation: 'MIT',
        rorId: rorMit,
        orcid: null,
        sortOrder: 0,
      },
      {
        id: 'a2',
        name: 'A. Smith',
        givenName: 'A.',
        familyName: 'Smith',
        affiliation: null,
        rorId: null,
        orcid: '0000-0002-1825-0097',
        sortOrder: 1,
      },
    ],
  });

  const incoming: MetadataLookupResult = {
    source: 'openalex',
    doi: null,
    title: null,
    authors: ['Alice Smith', 'Jose Garcia'],
    authorDetails: [
      {
        name: 'Alice Smith',
        givenName: 'Alice',
        familyName: 'Smith',
        affiliation: 'Stanford University',
        rorId: rorStanford,
        orcid: 'https://orcid.org/0000-0002-1825-0097',
      },
      {
        name: 'Jose Garcia',
        givenName: 'Jose',
        familyName: 'Garcia',
        affiliation: 'MIT',
        rorId: null,
        orcid: null,
      },
    ],
    year: null,
    publication: null,
    url: null,
    abstractText: null,
  };

  const update = metadataUpdateForPaper(paper, incoming);
  assert.ok(update?.authorDetails);
  // Author 0 (José García) keeps MIT + rorMit and is NOT overwritten by index-0 Stanford/ORCID!
  assert.equal(update.authorDetails[0].name, 'José García');
  assert.equal(update.authorDetails[0].rorId, rorMit);
  assert.equal(update.authorDetails[0].orcid, null);
  // Author 1 (A. Smith) matched by ORCID gets Stanford + rorStanford!
  assert.equal(update.authorDetails[1].name, 'A. Smith');
  assert.equal(update.authorDetails[1].affiliation, 'Stanford University');
  assert.equal(update.authorDetails[1].rorId, rorStanford);
  assert.equal(update.authorDetails[1].orcid, '0000-0002-1825-0097');

  // Case B: Completely unrelated authors of same length MUST NOT merge blindly by array index!
  const unrelatedPaper = makePaper({
    authors: [
      { id: 'a1', name: 'Wei Zhang', givenName: 'Wei', familyName: 'Zhang', affiliation: null, rorId: null, orcid: null, sortOrder: 0 },
      { id: 'a2', name: 'Min Liu', givenName: 'Min', familyName: 'Liu', affiliation: null, rorId: null, orcid: null, sortOrder: 1 },
    ],
  });
  const unrelatedIncoming: MetadataLookupResult = {
    source: 'crossref',
    doi: null,
    title: null,
    authors: ['John Doe', 'Jane Roe'],
    authorDetails: [
      { name: 'John Doe', affiliation: 'Wrong Lab', rorId: rorMit, orcid: '0000-0002-1825-0097' },
      { name: 'Jane Roe', affiliation: 'Wrong Univ', rorId: rorStanford, orcid: null },
    ],
    year: null,
    publication: null,
    url: null,
    abstractText: null,
  };
  assert.equal(
    metadataUpdateForPaper(unrelatedPaper, unrelatedIncoming),
    null,
    'mismatched surnames must not corrupt authors via blind index alignment',
  );

  // Case C: Abbreviated initial with matching surname at same index aligns safely.
  const abbrevPaper = makePaper({
    authors: [
      { id: 'a1', name: 'J. Chen', givenName: 'J.', familyName: 'Chen', affiliation: null, rorId: null, orcid: null, sortOrder: 0 },
    ],
  });
  const abbrevUpdate = metadataUpdateForPaper(abbrevPaper, {
    ...unrelatedIncoming,
    authors: ['Jun Chen'],
    authorDetails: [
      { name: 'Jun Chen', givenName: 'Jun', familyName: 'Chen', affiliation: 'Tsinghua', rorId: rorMit, orcid: '0000-0002-1825-0097' },
    ],
  });
  assert.equal(abbrevUpdate?.authorDetails?.[0].affiliation, 'Tsinghua');
  assert.equal(abbrevUpdate?.authorDetails?.[0].rorId, rorMit);
  assert.equal(abbrevUpdate?.authorDetails?.[0].orcid, '0000-0002-1825-0097');
});

// ============================================================================
// 3. LIB-05: Desktop Single-Snapshot Zotero Sync
// ============================================================================

test('LIB-05/1: runDesktopZoteroLocalSync loads 1 snapshot across multi-collection tree, hydrates full fields+tags, and honors importMode keep', async () => {
  const { runDesktopZoteroLocalSync } = await loadBundledModule(
    'src/features/literature/hooks/useImportFlow.ts',
    {
      library: `
        export const assignPaperToLibraryCategory = async () => null;
        export const createLibraryCategory = async () => null;
        export const getLibrarySettings = async () => ({ zoteroLocalDataDir: '', importMode: 'keep' });
        export const importPdfsToLibrary = async () => [];
        export const listLibraryCategories = async () => [];
        export const selectLibraryPdfFiles = async () => [];
        export const updateLibrarySettings = async (s) => s;
      `,
      zotero: `
        export const detectLocalZoteroDataDir = async () => null;
        export const loadLocalZoteroSyncSnapshot = async () => null;
      `,
      metadata: 'export const lookupLiteratureMetadata = async () => null;',
      pdfMetadata: 'export const extractLocalPdfMetadataPreview = async () => null;',
      useDesktopPdfDrop: 'export const useDesktopPdfDrop = () => {};',
    },
  );
  let snapshotCalls = 0;
  const importCalls: any[] = [];
  const createdCategories: Array<{ name: string; parentId: string | null }> = [];
  const assignCalls: Array<{ paperId: string; categoryId: string }> = [];

  const itemA: ZoteroLibraryItem = {
    itemKey: 'Z1',
    attachmentKey: 'ATT1',
    title: 'Rotor Noise Modeling',
    creators: 'Alice Chen; Bob Yao',
    year: '2025',
    itemType: 'journalArticle',
    doi: 'https://doi.org/10.2514/1.J012345',
    publication: 'AIAA Journal',
    volume: '63',
    issue: '4',
    pages: '101-118',
    abstractNote: 'Detailed rotor noise study.',
    tags: ['aeroacoustics', 'rotor'],
    localPdfPath: 'D:/Zotero/storage/ATT1/rotor.pdf',
  };
  const itemUnfiled: ZoteroLibraryItem = {
    itemKey: 'Z2',
    attachmentKey: 'ATT2',
    title: 'Unfiled Acoustics Paper',
    creators: 'Carol Li',
    year: '2024',
    itemType: 'conferencePaper',
    doi: '10.1000/unfiled',
    publication: 'AIAA Aviation',
    tags: ['unfiled-tag'],
    localPdfPath: 'D:/Zotero/storage/ATT2/unfiled.pdf',
  };

  const snapshot: ZoteroLocalSyncSnapshot = {
    candidates: [itemA, itemUnfiled],
    allItems: [itemA, itemUnfiled],
    collections: [
      { collectionKey: 'C1', name: 'Aero', parentCollectionKey: null, itemCount: 1 },
      { collectionKey: 'C2', name: 'Hover', parentCollectionKey: 'C1', itemCount: 1 },
      { collectionKey: 'C3', name: 'Empty', parentCollectionKey: null, itemCount: 0 },
    ],
    collectionKeysByItemKey: { Z1: ['C1', 'C2'], ATT1: ['C1', 'C2'] },
    itemsByCollectionKey: { C1: [itemA], C2: [itemA], C3: [] },
    unfiledItems: [itemUnfiled],
    snapshotsCreated: 1,
  };

  const existingCategories: LiteratureCategory[] = [];
  const summary = await runDesktopZoteroLocalSync({
    dataDir: 'D:/Zotero',
    importMode: 'keep',
    l: (zh) => zh,
    loadSyncSnapshot: async () => {
      snapshotCalls += 1;
      return snapshot;
    },
    listCategories: async () => existingCategories,
    createCategory: async (req) => {
      createdCategories.push(req);
      return {
        id: `cat-${createdCategories.length}`,
        name: req.name,
        parentId: req.parentId,
        sortOrder: createdCategories.length,
        isSystem: false,
        systemKey: null,
        createdAt: 1,
        updatedAt: 1,
        paperCount: 0,
      };
    },
    importPdfs: async (req) => {
      importCalls.push(req);
      // First collection imports Z1; second collection sees Z1 as duplicate.
      if (req.paths[0] === itemA.localPdfPath && importCalls.length === 2) {
        return [{ sourcePath: req.paths[0], paper: null, duplicated: true, existingPaperId: 'paper-z1', status: 'duplicate', message: 'Duplicate' }];
      }
      return req.paths.map((sourcePath) => ({
        sourcePath,
        paper: makePaper({ id: 'paper-z1' }),
        duplicated: false,
        existingPaperId: null,
        status: 'imported',
        message: 'Imported',
      }));
    },
    assignPaperToCategory: async (req) => { assignCalls.push(req); },
  });

  assert.equal(snapshotCalls, 1, 'must invoke single-snapshot loader exactly once regardless of collection count');
  assert.equal(summary.snapshotsCreated, 1);
  assert.equal(summary.effectiveImportMode, 'keep');
  assert.equal(summary.collectionsCount, 3);
  assert.equal(summary.unfiledCount, 1);
  assert.equal(summary.importedCount, 2);
  assert.equal(summary.duplicateCount, 1);
  assert.equal(assignCalls.length, 1);

  // Every import call honors importMode: 'keep' and carries hydrated metadata + tags.
  assert.ok(importCalls.every((call) => call.importMode === 'keep'), 'importMode keep must be honored');
  const firstMeta = importCalls[0].metadata[itemA.localPdfPath!];
  assert.equal(firstMeta.doi, '10.2514/1.J012345');
  assert.equal(firstMeta.publication, 'AIAA Journal');
  assert.equal(firstMeta.volume, '63');
  assert.equal(firstMeta.issue, '4');
  assert.equal(firstMeta.pages, '101-118');
  assert.equal(firstMeta.abstractText, 'Detailed rotor noise study.');
  assert.deepEqual(firstMeta.tags, ['aeroacoustics', 'rotor']);

  // Also ensure 'move' never deletes Zotero's files (downgrades safely to 'copy').
  const moveSafeSummary = await runDesktopZoteroLocalSync({
    dataDir: 'D:/Zotero',
    importMode: 'move',
    l: (zh) => zh,
    loadSyncSnapshot: async () => ({ ...snapshot, collections: [], itemsByCollectionKey: {}, unfiledItems: [], allItems: [], candidates: [] }),
    listCategories: async () => [],
    createCategory: async () => { throw new Error('unexpected'); },
    importPdfs: async () => [],
    assignPaperToCategory: async () => {},
  });
  assert.equal(moveSafeSummary.effectiveImportMode, 'copy');
});

test('LIB-05/2: useImportFlow guards Zotero sync against concurrent re-entrancy', async (t) => {
  let snapshotCalls = 0;
  let releaseSnapshot!: (value: ZoteroLocalSyncSnapshot) => void;
  const pendingSnapshot = new Promise<ZoteroLocalSyncSnapshot>((resolve) => { releaseSnapshot = resolve; });
  const statusMessages: string[] = [];

  (globalThis as Record<string, unknown>).__pqB3ZoteroGuard = {
    loadSyncSnapshot: () => {
      snapshotCalls += 1;
      return pendingSnapshot;
    },
  };
  t.after(() => { delete (globalThis as Record<string, unknown>).__pqB3ZoteroGuard; });

  const { useImportFlow } = await loadBundledModule(
    'src/features/literature/hooks/useImportFlow.ts',
    {
      library: `
        export const assignPaperToLibraryCategory = async () => null;
        export const createLibraryCategory = async () => null;
        export const getLibrarySettings = async () => ({ zoteroLocalDataDir: 'D:/Zotero', importMode: 'keep' });
        export const importPdfsToLibrary = async () => [];
        export const listLibraryCategories = async () => [];
        export const selectLibraryPdfFiles = async () => [];
        export const updateLibrarySettings = async (s) => s;
      `,
      zotero: `
        export const detectLocalZoteroDataDir = async () => 'D:/Zotero';
        export const loadLocalZoteroSyncSnapshot = (opts) => globalThis.__pqB3ZoteroGuard.loadSyncSnapshot(opts);
      `,
      metadata: 'export const lookupLiteratureMetadata = async () => null;',
      pdfMetadata: 'export const extractLocalPdfMetadataPreview = async () => null;',
      useDesktopPdfDrop: 'export const useDesktopPdfDrop = () => {};',
    },
  );

  function Harness() {
    const [working, setWorking] = React.useState(false);
    const [metadataWorking, setMetadataWorking] = React.useState(false);
    const [, setError] = React.useState('');
    useImportFlow({
      catalog: {
        categories: [],
        selectedCategoryId: null,
        refreshAll: async () => {},
        settings: { zoteroLocalDataDir: 'D:/Zotero', importMode: 'keep' },
        setSettings: () => {},
        showDemoLockedMessage: () => {},
      },
      demoMode: false,
      l: (zh: string) => zh,
      metadataWorking,
      setMetadataWorking,
      resolveLlmMetadataFallback: async () => null,
      setStatusMessage: (msg: any) => { if (typeof msg === 'string') statusMessages.push(msg); },
      setError,
      working,
      setWorking,
    });
    return null;
  }

  const view = await mountComponent(Harness, {});
  t.after(() => view.unmount());

  // Fire two concurrent Zotero import requests.
  await act(async () => {
    dom.window.dispatchEvent(new dom.window.CustomEvent('paperquay:zotero-import-request', { detail: { dataDir: 'D:/Zotero' } }));
    dom.window.dispatchEvent(new dom.window.CustomEvent('paperquay:zotero-import-request', { detail: { dataDir: 'D:/Zotero' } }));
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  assert.equal(snapshotCalls, 1, 're-entrancy guard must block overlapping Zotero sync');
  assert.ok(statusMessages.some((m) => m.includes('Zotero 同步正在进行中')));

  await act(async () => {
    releaseSnapshot({
      candidates: [],
      allItems: [],
      collections: [],
      collectionKeysByItemKey: {},
      itemsByCollectionKey: {},
      unfiledItems: [],
      snapshotsCreated: 1,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
});

// ============================================================================
// 4. LIB-07: Tier & Smart Views Adoption Fixes
// ============================================================================

test('LIB-07/1: savedViewUtils saves/restores categoryId & searchQuery cleanly and computes preset counts', () => {
  const categories = [
    { id: 'sys-all', systemKey: 'all' },
    { id: 'cat-aero', systemKey: null },
  ];
  const serialized = serializeSavedViewFilterJson({
    filters: { ...DEFAULT_LIBRARY_FILTERS, tiers: ['T1'], favorite: true },
    categoryId: 'cat-aero',
    searchQuery: 'rotor hover',
  });

  // Legacy parseLibraryFilters remains clean without leaking categoryId/searchQuery.
  const onlyFilters = parseLibraryFilters(serialized);
  assert.deepEqual(onlyFilters.tiers, ['T1']);
  assert.equal(onlyFilters.favorite, true);
  assert.equal('categoryId' in onlyFilters, false);
  assert.equal('searchQuery' in onlyFilters, false);

  const parsed = parseSavedViewState({
    filterJson: serialized,
    sortBy: 'tier',
    sortDirection: 'asc',
  });
  assert.equal(parsed.categoryId, 'cat-aero');
  assert.equal(parsed.searchQuery, 'rotor hover');
  assert.equal(parsed.sortBy, 'tier');
  assert.equal(resolveSavedViewCategoryId(parsed.categoryId, categories), 'cat-aero');
  assert.equal(resolveSavedViewCategoryId('deleted-cat', categories), 'sys-all');

  const query = buildSavedViewCountQuery(
    { filterJson: serialized, sortBy: 'tier', sortDirection: 'asc' },
    categories,
    [],
  );
  assert.equal(query.categoryId, 'cat-aero');
  assert.equal(query.search, 'rotor hover');
  assert.equal(query.sortBy, 'tier');

  const presets = createDefaultSmartViewPresets((zh) => zh);
  assert.deepEqual(presets.map((p) => p.presetKey), ['unread', 'parsed', 'high-priority']);

  const parsedPreset = presets.find((p) => p.presetKey === 'parsed')!;
  const parsedCountQuery = buildSavedViewCountQuery(parsedPreset, categories, []);
  assert.equal(parsedCountQuery.mineruParsed, true);
  assert.equal(parsedCountQuery.paperIds, undefined);

  const demoCounts = computeDemoSmartViewCounts(
    presets,
    {
      settings: {} as any,
      categories: [{ id: 'sys-all', name: 'All', parentId: null, sortOrder: 0, isSystem: true, systemKey: 'all', createdAt: 0, updatedAt: 0, paperCount: 3 }],
      papers: [
        makePaper({ id: 'p1', tier: 'T1', readingProgress: 0 }),
        makePaper({ id: 'p2', tier: 'T2', readingProgress: 0.5, lastReadAt: 500 }),
        makePaper({ id: 'p3', tier: 'archive', readingProgress: 1, lastReadAt: 900 }),
      ],
      statusMessage: '',
    },
    ['p1', 'p3'],
  );
  assert.equal(demoCounts['preset:unread'], 1);
  assert.equal(demoCounts['preset:parsed'], 2);
  assert.equal(demoCounts['preset:high-priority'], 2);
});

test('LIB-07/2: LiteratureCategorySidebar puts Smart Views above user categories with counts, hides drag hint until dragging, toggles Collapse/Expand All, and passes axe-core with 0 violations', async (t) => {
  currentLocale = 'zh-CN';
  const { default: LiteratureCategorySidebar } = await loadBundledModule(
    'src/features/literature/components/LiteratureCategorySidebar.tsx',
    {
      useWheelScrollDelegate: 'export const useWheelScrollDelegate = () => () => {};',
      menu: 'export const Menu = () => null;',
    },
  );

  const flatCategories = [
    { id: 'all', name: '所有文献', parentId: null, sortOrder: 0, isSystem: true, systemKey: 'all', createdAt: 0, updatedAt: 0, paperCount: 12, depth: 0 },
    { id: 'c1', name: '旋翼气动', parentId: null, sortOrder: 1, isSystem: false, systemKey: null, createdAt: 0, updatedAt: 0, paperCount: 6, depth: 0 },
    { id: 'c1-1', name: '悬停噪声', parentId: 'c1', sortOrder: 2, isSystem: false, systemKey: null, createdAt: 0, updatedAt: 0, paperCount: 3, depth: 1 },
    { id: 'c2', name: '复合材料', parentId: null, sortOrder: 3, isSystem: false, systemKey: null, createdAt: 0, updatedAt: 0, paperCount: 4, depth: 0 },
    { id: 'c2-1', name: '疲劳寿命', parentId: 'c2', sortOrder: 4, isSystem: false, systemKey: null, createdAt: 0, updatedAt: 0, paperCount: 2, depth: 1 },
  ];
  const savedView: SavedLibraryView = {
    id: 'sv-1',
    name: 'T1 噪声精选',
    filterJson: serializeSavedViewFilterJson({ filters: { ...DEFAULT_LIBRARY_FILTERS, tiers: ['T1'] }, categoryId: 'c1', searchQuery: 'noise' }),
    filters: {},
    sortBy: 'tier',
    sortDirection: 'asc',
    pinned: false,
    sortOrder: 0,
    createdAt: 1,
    updatedAt: 1,
  };
  const selectedViews: SavedLibraryView[] = [];

  const view = await mountComponent(LiteratureCategorySidebar, {
    categories: flatCategories,
    selectedCategoryId: 'all',
    savedViews: [savedView],
    smartViewCounts: { 'preset:unread': 5, 'preset:parsed': 8, 'preset:high-priority': 3, 'sv-1': 2 },
    activeSavedViewId: 'preset:high-priority',
    onCreateCategory: () => {},
    onSelectCategory: () => {},
    onRenameCategory: () => {},
    onDeleteCategory: () => {},
    onCategoryMove: () => {},
    onCategoryDrop: () => {},
    onSelectSavedView: (v: SavedLibraryView) => selectedViews.push(v),
    onCreateSavedView: () => {},
  });
  t.after(() => view.unmount());

  // 1) DOM order: System Categories -> Smart Views -> User Categories (never buried below user categories).
  const systemTree = view.container.querySelector('[data-system-categories-tree]')!;
  const smartViewsSection = view.container.querySelector('[data-smart-views-section]')!;
  const userTree = view.container.querySelector('[data-user-categories-tree]')!;
  assert.ok(systemTree && smartViewsSection && userTree);
  assert.ok(
    Boolean(systemTree.compareDocumentPosition(smartViewsSection) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING),
    'Smart Views must appear after System Categories',
  );
  assert.ok(
    Boolean(smartViewsSection.compareDocumentPosition(userTree) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING),
    'Smart Views must appear ABOVE User Categories',
  );

  // 2) Default presets + custom saved view + item counts visible.
  assert.equal(view.container.querySelector('[data-smart-view-count="preset:unread"]')?.textContent?.trim(), '5');
  assert.equal(view.container.querySelector('[data-smart-view-count="preset:parsed"]')?.textContent?.trim(), '8');
  assert.equal(view.container.querySelector('[data-smart-view-count="preset:high-priority"]')?.textContent?.trim(), '3');
  assert.equal(view.container.querySelector('[data-smart-view-count="sv-1"]')?.textContent?.trim(), '2');

  const presetBtn = view.container.querySelector('[data-smart-view-item="preset:unread"]') as HTMLButtonElement;
  await act(async () => { presetBtn.click(); });
  assert.equal(selectedViews.at(-1)?.id, 'preset:unread');

  // 3) Category drag-drop root hint banner hidden by default, shown ONLY while dragging!
  assert.equal(view.container.querySelector('[data-category-root-drop-hint]'), null, 'drag hint must be hidden when not dragging');
  const c1Row = view.container.querySelector('[data-paperquay-category-drop-id="c1"]') as HTMLElement;
  const dragStartEvt = new dom.window.Event('dragstart', { bubbles: true, cancelable: true }) as any;
  dragStartEvt.dataTransfer = { setData() {}, effectAllowed: '' };
  await act(async () => { c1Row.dispatchEvent(dragStartEvt); });
  assert.ok(view.container.querySelector('[data-category-root-drop-hint]'), 'drag hint must appear while dragging a category');
  await act(async () => { c1Row.dispatchEvent(new dom.window.Event('dragend', { bubbles: true })); });
  assert.equal(view.container.querySelector('[data-category-root-drop-hint]'), null, 'drag hint must disappear after dragend');

  // 4) Collapse All / Expand All button toggles entire category tree.
  const toggleAllBtn = view.container.querySelector('[data-category-toggle-all]') as HTMLButtonElement;
  assert.ok(toggleAllBtn);
  assert.equal(toggleAllBtn.getAttribute('data-category-toggle-all'), 'collapse');
  await act(async () => { toggleAllBtn.click(); });
  assert.equal(view.container.querySelector('[data-category-select-button="c1-1"]'), null);
  assert.equal(view.container.querySelector('[data-category-select-button="c2-1"]'), null);
  assert.equal(view.container.querySelector('[data-category-toggle-all]')?.getAttribute('data-category-toggle-all'), 'expand');

  await act(async () => { (view.container.querySelector('[data-category-toggle-all]') as HTMLButtonElement).click(); });
  assert.ok(view.container.querySelector('[data-category-select-button="c1-1"]'));
  assert.ok(view.container.querySelector('[data-category-select-button="c2-1"]'));

  // 5) Real axe-core audit -> 0 violations and 0 incomplete (0 nested-interactive).
  const axeResult = await (dom.window as any).axe.run(view.container, {
    rules: { 'color-contrast': { enabled: false }, region: { enabled: false } },
  });
  assert.deepEqual(
    Array.from(axeResult.violations, (v: any) => `${v.id}(${v.impact})`),
    [],
    `Sidebar must have 0 axe violations, got: ${JSON.stringify(axeResult.violations)}`,
  );
  assert.deepEqual(Array.from(axeResult.incomplete), []);
});

test('LIB-07/3: LiteraturePaperDetails renders compact Tier selector in header and LiteratureToolbar exposes sortBy tier', async (t) => {
  currentLocale = 'zh-CN';
  const savedRequests: any[] = [];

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
      PaperEditForm: 'export default function PaperEditForm() { return null; }',
      PaperAttachments: 'export default function PaperAttachments() { return null; }',
      PdfQualityPanel: 'export function PdfQualityPanel() { return null; }',
      PdfLocatorPanel: 'export function PdfLocatorPanel() { return null; }',
      PaperDetailsStatusBar: 'export default function PaperDetailsStatusBar() { return null; }',
      PaperRagPanel: 'export default function PaperRagPanel() { return null; }',
      MetadataRecognitionDialog: 'export default function MetadataRecognitionDialog() { return null; }',
      usePaperFileLocationMenu: 'export const usePaperFileLocationMenu = () => [];',
      LiteratureReadingTimeChart: 'export default function LiteratureReadingTimeChart() { return null; }',
      RetainPdfTranslationPanel: 'export default function RetainPdfTranslationPanel() { return null; }',
      TranslatedPdfLanguageDialog: 'export default function TranslatedPdfLanguageDialog() { return null; }',
      dialog: 'export const Dialog = () => null;',
      menu: 'export const Menu = () => null;',
      toast: 'export const toast = () => {};',
    },
  );

  const paper = makePaper({ id: 'p-tier', updatedAt: 999, tier: null });
  const detailsView = await mountComponent(LiteraturePaperDetails, {
    selectedPaper: paper,
    titleDisplayMode: 'both',
    saving: false,
    categories: [],
    libraryTags: [],
    citationKeys: [],
    onOpenPaper: () => {},
    onSavePaper: async (req: any) => {
      savedRequests.push(req);
      return { ...paper, tier: req.tier, updatedAt: 1000 };
    },
    onRestorePaperSelection: () => {},
  });
  t.after(() => detailsView.unmount());

  const selector = detailsView.container.querySelector<HTMLSelectElement>('select[data-paper-tier-selector]');
  assert.ok(selector, 'Tier selector must render in paper details header');
  assert.equal(selector.value, '');
  async function chooseTier(value: string) {
    await act(async () => {
      selector!.value = value;
      selector!.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    });
  }
  await chooseTier('T1');
  assert.deepEqual(savedRequests[0], { paperId: 'p-tier', expectedUpdatedAt: 999, tier: 'T1' });
  assert.equal(selector.value, 'T1');
  await chooseTier('');
  assert.deepEqual(savedRequests[1], { paperId: 'p-tier', expectedUpdatedAt: 1000, tier: null });

  // Run axe-core on the details header tier selector -> 0 violations (including label-content-name-mismatch).
  const detailsAxe = await (dom.window as any).axe.run(detailsView.container, {
    rules: { 'color-contrast': { enabled: false }, region: { enabled: false } },
  });
  assert.deepEqual(Array.from(detailsAxe.violations), []);

  // Verify LiteratureToolbar exposes sortBy: 'tier' defaulting to 'asc'.
  const sortCalls: Array<[string, string]> = [];
  const { default: LiteratureToolbar } = await loadBundledModule(
    'src/features/literature/components/LiteratureToolbar.tsx',
    {
      commands: 'export const registerCommands = () => () => {};',
      toast: 'export const toast = () => {};',
      LiteratureFilterPopover: 'export default function LiteratureFilterPopover() { return null; }',
    },
  );
  const toolbarView = await mountComponent(LiteratureToolbar, {
    working: false,
    total: 10,
    libraryTotal: 10,
    selectAllState: 'none',
    search: '',
    onSearch: () => {},
    filters: DEFAULT_LIBRARY_FILTERS,
    onFilters: () => {},
    tags: [],
    sortBy: 'year',
    sortDirection: 'desc',
    onSort: (field: string, dir: string) => sortCalls.push([field, dir]),
    titleMode: 'both',
    onTitleMode: () => {},
    showHeatmap: true,
    onHeatmap: () => {},
    compact: false,
    onCompact: () => {},
    onImport: () => {},
    onAudit: () => {},
    onRefresh: () => {},
    statusMessage: '',
    error: '',
  });
  t.after(() => toolbarView.unmount());

  const sortBtn = toolbarView.container.querySelector('button[title="排序"]') as HTMLButtonElement;
  assert.ok(sortBtn);
  await act(async () => { sortBtn.click(); });
  const tierSortItem = [...dom.window.document.body.querySelectorAll('[role="menuitem"], [role="menuitemcheckbox"]')]
    .find((el) => el.textContent?.includes('分档优先级')) as HTMLButtonElement | undefined;
  assert.ok(tierSortItem, 'Sort menu must include Tier priority option');
  await act(async () => { tierSortItem.click(); });
  assert.deepEqual(sortCalls, [['tier', 'asc']]);
});

test('LIB-07/4: LiteratureLibraryView restores Smart View category/search, clears active Smart View on category or filter change, and exposes context-menu Tier actions', async (t) => {
  currentLocale = 'zh-CN';
  const tierCalls: Array<[string, string | null]> = [];
  let latestSidebarProps: any = null;
  let latestListProps: any = null;

  const { default: LiteratureLibraryView } = await loadBundledModule(
    'src/features/literature/LiteratureLibraryView.tsx',
    {
      library: `
        export const listAllLibraryPapers = async () => [];
        export const listAllLibraryPaperIds = async () => [];
        export const updateLibraryPaper = async (request) => request;
        export const clearLibraryPaperRagIndex = async () => {};
        export const countLibraryPapers = async () => 1;
        export const createSavedLibraryView = async (r) => ({ id: 'sv-new', name: r.name, filterJson: r.filterJson, filters: {}, sortBy: r.sortBy, sortDirection: r.sortDirection, pinned: false, sortOrder: 0, createdAt: 1, updatedAt: 1 });
        export const deleteSavedLibraryView = async () => ({ deleted: true });
        export const listLibraryCitationKeys = async () => [];
        export const listSavedLibraryViews = async () => [{
          id: 'sv-aero',
          name: '气动核心',
          filterJson: JSON.stringify({
            favorite: true, recentlyRead: false, tagIds: [], tagMatchMode: 'any', excludeTagIds: [], tiers: ['T1'],
            yearFrom: null, yearTo: null, itemTypes: [], readStatus: null, hasPdf: false, hasTranslatedPdf: false,
            missingFile: false, hasSummary: false, mineruParsed: false, source: '', ragMembership: 'all', ragStatus: 'all',
            categoryId: 'c-aero', searchQuery: 'vortex',
          }),
          filters: {},
          sortBy: 'tier',
          sortDirection: 'asc',
          pinned: false,
          sortOrder: 0,
          createdAt: 1,
          updatedAt: 1,
        }];
        export const updateSavedLibraryView = async (r) => r;
      `,
      ImportConfirmationDialog: 'export default function ImportConfirmationDialog() { return null; }',
      PdfQualityPanel: 'export function PdfBatchQualityDialog() { return null; }',
      LibraryTextInputDialog: 'export default function LibraryTextInputDialog() { return null; }',
      LiteratureCategorySidebar: `
        export default function LiteratureCategorySidebar(props) {
          globalThis.__pqB3SidebarProps(props);
          return null;
        }
      `,
      useAttachmentRebuild: 'export const useAttachmentRebuild = () => ({ states: {} });',
      LiteraturePaperDetails: 'export default function LiteraturePaperDetails() { return null; }',
      TranslatedPdfLanguageBatchDialog: 'export default function TranslatedPdfLanguageBatchDialog() { return null; }',
      TranslatedPdfLanguageConfirmDialog: 'export default function TranslatedPdfLanguageConfirmDialog() { return null; }',
      LiteraturePaperList: `
        export default function LiteraturePaperList(props) {
          globalThis.__pqB3ListProps(props);
          return null;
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
        import React from 'react';
        export function useLibraryCatalog() {
          const p1 = { id: 'p1', title: 'Alpha Paper', tier: null, updatedAt: 42, categoryIds: ['c-aero'], authors: [], tags: [], attachments: [], keywords: [], ragEnabled: true };
          const [selectedCategoryId, setSelectedCategoryId] = React.useState('all');
          const [searchQuery, setSearchQuery] = React.useState('');
          const [filters, setFilters] = React.useState({ favorite: false, recentlyRead: false, tagIds: [], tagMatchMode: 'any', excludeTagIds: [], tiers: [], yearFrom: null, yearTo: null, itemTypes: [], readStatus: null, hasPdf: false, hasTranslatedPdf: false, missingFile: false, hasSummary: false, mineruParsed: false, source: '', ragMembership: 'all', ragStatus: 'all' });
          const [paperSort, setPaperSort] = React.useState({ sortBy: 'manual', sortDirection: 'asc' });
          const categories = [
            { id: 'all', name: '所有文献', parentId: null, sortOrder: 0, isSystem: true, systemKey: 'all', createdAt: 0, updatedAt: 0, paperCount: 1, depth: 0 },
            { id: 'c-aero', name: '气动', parentId: null, sortOrder: 1, isSystem: false, systemKey: null, createdAt: 0, updatedAt: 0, paperCount: 1, depth: 0 },
          ];
          return {
            settings: {}, categories, flatCategories: categories, papers: [p1], papersTotal: 1,
            papersRef: { current: [p1] }, ragStatusAvailable: true, papersLoadingMore: false,
            paperStatuses: {}, loading: false, papersRefreshing: false, statusMessage: '', error: '',
            searchQuery, setSearchQuery, selectedPaperId: 'p1', setSelectedPaperId: () => {},
            selectedCategoryId, selectedCategory: categories.find(c => c.id === selectedCategoryId),
            selectedPaper: p1, libraryStorageDir: '', mineruIdKey: '', mineruPaperIds: [],
            paperSort, setPaperSort, filters, setFilters, libraryTags: [],
            refreshAll: async () => {}, loadMorePapers: async () => {},
            handleSelectCategory: (id) => setSelectedCategoryId(id),
            resolveDemoPapers: () => [], showDemoLockedMessage: () => {},
            setStatusMessage: () => {}, setError: () => {},
          };
        }
      `,
      usePaperSelection: `
        export function usePaperSelection() {
          return {
            multiSelectedPaperIds: [], selectedCount: 0, selectAllState: 'none',
            multiSelectedPapers: [], paperSelectionRef: { current: { ids: [] } },
            clearMultiSelection: () => {}, handleSelectPaperWithModifiers: () => {},
            resolveSelectedPapers: async () => [], handleToggleSelectAll: () => {},
          };
        }
      `,
      useMetadataJobs: `
        import { useState } from 'react';
        export function useMetadataJobs() {
          const [translatedPdfLanguageDraft, setTranslatedPdfLanguageDraft] = useState(null);
          return {
            translatedPdfLanguageDraft, setTranslatedPdfLanguageDraft,
            metadataWorking: false, setMetadataWorking: () => {}, resolveLlmMetadataFallback: async () => null,
            handleSavePaper: async () => {}, handleToggleFavorite: async () => {},
            handleSetPaperTier: async (p, tier) => { globalThis.__pqB3TierCall(p.id, tier); },
            handleGenerateTranslatedPdf: async () => {}, handleAttachTranslatedPdf: async () => {},
            handleRemoveTranslatedPdf: async () => {}, handleUpdateTranslatedPdfLanguage: async () => {},
            removeTranslatedPdfAfterConfirm: async () => {}, tagDialogPaper: null, setTagDialogPaper: () => {},
            metadataDialog: null, setMetadataDialog: () => {}, metadataDialogBusy: false,
            handleSubmitMetadataDialog: async () => {}, handleSubmitPaperTag: async () => {},
            translatedPdfAttachDraft: null, setTranslatedPdfAttachDraft: () => {},
            handleConfirmTranslatedPdfAttach: async () => {},
          };
        }
      `,
      useImportFlow: 'export function useImportFlow() { return { dropActive: false, importDialogOpen: false, importDrafts: [], localImportMetadataWorking: false, handleImportPdfs: async () => {}, handleImportDraftChange: () => {}, handleRemoveImportDraft: () => {}, handleAutoFillImportMetadata: async () => {}, handleCloseImportDialog: () => {}, handleConfirmImportDrafts: async () => {} }; }',
      usePdfAssetAudit: 'export function usePdfAssetAudit() { return { pdfAssetAuditOpen: false, setPdfAssetAuditOpen: () => {}, pdfAssetAuditLoading: false, pdfAssetAuditError: "", pdfAssetInventory: null, pdfAssetNamePlan: null, pdfAssetOperations: [], duplicatePdfAttachmentIds: new Set(), handleInspectPdfAssets: async () => {} }; }',
      useBatchOperations: 'export function useBatchOperations() { return { handleBeginBatchTranslatedPdfLanguage: () => {}, handleOpenBatchPdfNormalizeDialog: () => {}, handleBatchSetTier: async () => {}, handleBatchMoveToCategory: async () => {}, handleBatchIncludeRag: () => {}, handleBatchExcludeRag: () => {}, handleBatchSetFavorite: () => {}, handleBatchDeletePapers: () => {}, handlePaperReorder: async () => {}, applyRagMembership: async () => {}, handleDeletePaper: () => {}, deletePapersAfterConfirm: async () => {}, deletePaperAfterConfirm: async () => {}, translatedPdfLanguageBatch: null, setTranslatedPdfLanguageBatch: () => {}, handleSaveBatchTranslatedPdfLanguage: async () => {} }; }',
      useCategoryActions: 'export function useCategoryActions() { return { handleCreateCategory: () => {}, handleRenameCategory: () => {}, handleDeleteCategory: () => {}, handleToggleCategoryDefaultRag: () => {}, handleSetCategoryRagMembership: () => {}, handleMoveCategory: () => {}, handleCategoryDrop: async () => {}, handlePaperDragStart: () => {}, handlePaperDropOnCategory: () => {}, paperDragOverCategoryId: null, setPaperDragOverCategoryId: () => {}, deleteCategoryAfterConfirm: async () => {}, categoryNameDialog: null, setCategoryNameDialog: () => {}, handleSubmitCategoryName: async () => {} }; }',
      toast: 'export const toast = Object.assign(() => {}, { success() {}, error() {}, info() {} });',
    },
  );

  (globalThis as Record<string, unknown>).__pqB3SidebarProps = (p: any) => { latestSidebarProps = p; };
  (globalThis as Record<string, unknown>).__pqB3ListProps = (p: any) => { latestListProps = p; };
  (globalThis as Record<string, unknown>).__pqB3TierCall = (id: string, tier: string | null) => { tierCalls.push([id, tier]); };
  t.after(() => {
    delete (globalThis as Record<string, unknown>).__pqB3SidebarProps;
    delete (globalThis as Record<string, unknown>).__pqB3ListProps;
    delete (globalThis as Record<string, unknown>).__pqB3TierCall;
  });

  const view = await mountComponent(LiteratureLibraryView, { onOpenPaper: () => {} });
  t.after(() => view.unmount());
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

  let handled = 0;
  const offPage = makePaper({ id: 'off-page', attachments: [
    makeAttachment({ id: 'first', kind: 'translated-pdf', fileName: 'first.pdf' }),
    makeAttachment({ id: 'chosen', kind: 'translated-pdf', fileName: 'off-page.pdf', language: 'pt-BR', variant: 'sbs' }),
  ] });
  const handoff = { onOpenPaper() {}, translatedLanguageEditRequest: { paper: offPage, attachmentId: 'chosen' },
    onTranslatedLanguageEditHandled: () => { handled++; } };
  await view.render(handoff);
  assert.equal(handled, 1);
  assert.match(document.querySelector('[role="dialog"]')?.textContent ?? '', /off-page.pdf · pt-BR · 双栏对照/);
  await view.render({ onOpenPaper() {} });
  assert.equal(handled, 1);
  const cancelEdit = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(item => item.textContent === '取消');
  assert.ok(cancelEdit);
  await act(async () => cancelEdit.click());

  // Selecting saved view restores categoryId ('c-aero'), searchQuery ('vortex'), filters, and highlights activeSavedViewId.
  assert.equal(latestSidebarProps.savedViews.length, 1);
  await act(async () => {
    latestSidebarProps.onSelectSavedView(latestSidebarProps.savedViews[0]);
  });
  assert.equal(latestSidebarProps.activeSavedViewId, 'sv-aero');
  assert.equal(latestSidebarProps.selectedCategoryId, 'c-aero');
  assert.equal(latestListProps.searchQuery, 'vortex');
  assert.deepEqual(latestListProps.filters.tiers, ['T1']);

  // Navigating to a different category clears activeSavedViewId.
  await act(async () => {
    latestSidebarProps.onSelectCategory('all');
  });
  assert.equal(latestSidebarProps.activeSavedViewId, null);

  // Re-applying Smart View then altering filters clears activeSavedViewId.
  await act(async () => {
    latestSidebarProps.onSelectSavedView(latestSidebarProps.savedViews[0]);
  });
  assert.equal(latestSidebarProps.activeSavedViewId, 'sv-aero');
  await act(async () => {
    latestListProps.onFiltersChange({ ...latestListProps.filters, favorite: false });
  });
  assert.equal(latestSidebarProps.activeSavedViewId, null);

  // Right-click context menu on a paper exposes 1-click Tier items.
  await act(async () => {
    latestListProps.onPaperContextMenu(
      { preventDefault() {}, stopPropagation() {}, clientX: 50, clientY: 50 },
      latestListProps.papers[0],
    );
  });
  const t2MenuItem = [...dom.window.document.body.querySelectorAll('[role="menuitem"], [role="menuitemcheckbox"]')]
    .find((el) => el.textContent?.includes('T2 重点参考')) as HTMLButtonElement | undefined;
  assert.ok(t2MenuItem, 'Paper context menu must expose 1-click Tier options');
  await act(async () => { t2MenuItem.click(); });
  assert.deepEqual(tierCalls, [['p1', 'T2']]);
  await act(async () => {
    latestListProps.onPaperContextMenu(
      { preventDefault() {}, stopPropagation() {}, clientX: 50, clientY: 50 }, latestListProps.papers[0],
    );
  });
  const actions = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
  assert.ok(actions.some(button => button.textContent?.includes('永久删除文献')));
  const remove = actions.find(button => button.textContent?.includes('从当前分类移出'));
  assert.ok(remove);
  await act(async () => remove.click());
  const confirmation = document.querySelector('[role="dialog"]')!;
  assert.ok(confirmation.textContent?.includes('直接分类关系'));
  assert.equal(confirmation.querySelector('input[type="checkbox"]'), null);
});

// ============================================================================
// 5. LIB-08: Chinese / CJK BibTeX Citation Keys
// ============================================================================

test('LIB-08/1: buildCitationKey generates clean, distinct, valid ASCII keys for Chinese/CJK papers without collapsing to paper2025untitled', () => {
  const cnPaper1 = makePaper({
    id: 'cn-1',
    title: '多旋翼无人机气动噪声抑制方法研究',
    year: '2025',
    authors: [{ id: 'a1', name: '张伟', givenName: null, familyName: null, sortOrder: 0 }],
  });
  const cnPaper2 = makePaper({
    id: 'cn-2',
    title: '倾转旋翼机过渡态飞行控制策略分析',
    year: '2025',
    authors: [{ id: 'a2', name: '张伟', givenName: null, familyName: null, sortOrder: 0 }],
  });
  const cnCompound = makePaper({
    id: 'cn-3',
    title: '基于CFD的旋翼悬停流场数值模拟',
    year: '2025',
    authors: [{ id: 'a3', name: '欧阳明', givenName: null, familyName: null, sortOrder: 0 }],
  });
  const cnAuthorless = makePaper({
    id: 'cn-4',
    title: '复合材料旋翼叶片疲劳寿命预测',
    year: '2025',
    authors: [],
  });
  const jpPaper = makePaper({
    id: 'jp-1',
    title: 'ドローン騒音の低減手法',
    year: '2025',
    authors: [{ id: 'a4', name: '佐藤太郎', givenName: null, familyName: null, sortOrder: 0 }],
  });

  const k1 = buildCitationKey(cnPaper1);
  const k2 = buildCitationKey(cnPaper2);
  const k3 = buildCitationKey(cnCompound);
  const k4 = buildCitationKey(cnAuthorless);
  const k5 = buildCitationKey(jpPaper);

  for (const key of [k1, k2, k3, k4, k5]) {
    assert.equal(isValidCitationKey(key), true, `generated key "${key}" must be a valid BibTeX key`);
    assert.notEqual(key, 'paper2025untitled', `CJK paper must not collapse to paper2025untitled`);
  }

  assert.match(k1, /^zhang2025[a-z0-9]+$/);
  assert.match(k2, /^zhang2025[a-z0-9]+$/);
  assert.notEqual(k1, k2, 'distinct Chinese titles by same author/year must produce distinct keys even without shared usedKeys');
  assert.match(k3, /^ouyang2025cfd[a-z0-9]+$/);
  assert.match(k4, /^paper2025[a-z0-9]+$/);
  assert.notEqual(k4, 'paper2025untitled');

  // Batch export preserves distinct keys and valid BibTeX syntax.
  const bib = papersToBibtex([cnPaper1, cnPaper2, cnCompound, cnAuthorless]);
  const keys = [...bib.matchAll(/^@\w+\{([^,]+),/gm)].map((m) => m[1]);
  assert.equal(new Set(keys).size, 4);
  assert.match(paperToBibtexEntry(cnPaper1), new RegExp(`^@\\w+\\{${k1},`));
});
