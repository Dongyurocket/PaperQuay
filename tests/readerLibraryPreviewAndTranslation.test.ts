import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

import {
  failBackgroundTask,
  finishBackgroundTask,
  listBackgroundTasks,
  resetBackgroundTasksForTests,
  upsertBackgroundTask,
} from '../src/services/backgroundTasks.ts';
import { buildTaskCenterEntries } from '../src/ui/taskCenterEntries.ts';
import {
  abortAllActiveDocumentTranslations,
  cancelActiveDocumentTranslation,
  ensureBeforeUnloadAbortBinding,
  hasActiveDocumentTranslation,
  listActiveDocumentTranslationTaskIds,
  registerActiveDocumentTranslation,
  resetDocumentTranslationManagerForTests,
  trackDocumentTranslationRequestId,
  unregisterActiveDocumentTranslation,
} from '../src/features/reader/documentTranslationManager.ts';

test.after(stopEsbuild);

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
});
test.after(() => dom.window.close());

for (const name of [
  'window',
  'document',
  'navigator',
  'Node',
  'Element',
  'HTMLElement',
  'Event',
  'CustomEvent',
  'MouseEvent',
]) {
  Object.defineProperty(globalThis, name, {
    value: (dom.window as unknown as Record<string, unknown>)[name],
    configurable: true,
    writable: true,
  });
}
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const require = createRequire(import.meta.url);
const React = require('react');
const { act } = React;
const { createRoot } = require('react-dom/client');

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

interface PreviewFixtureControl {
  savedSummary: { overview: string } | null;
  historySummary: { overview: string } | null;
  sourceKey: string;
  summarizeCalls: number;
}

interface TranslationFixtureControl {
  batchCalls: Array<{ signal?: AbortSignal; blockIds: string[]; deferred: Deferred<Array<{ blockId: string; translatedText: string }>> }>;
  backendCancelRequestIds: string[];
  cacheFiles: Map<string, string>;
}

const previewControl: PreviewFixtureControl = {
  savedSummary: null,
  historySummary: null,
  sourceKey: 'source-key-v1',
  summarizeCalls: 0,
};

const translationControl: TranslationFixtureControl = {
  batchCalls: [],
  backendCancelRequestIds: [],
  cacheFiles: new Map(),
};

(globalThis as unknown as Record<string, unknown>).__u1PreviewControl = previewControl;
(globalThis as unknown as Record<string, unknown>).__u1TranslationControl = translationControl;

const u1HarnessBundle = build({
  stdin: {
    contents: `
      import React from 'react';
      import { useReaderLibraryPreview } from './src/features/reader/useReaderLibraryPreview.ts';
      import { useDocumentTranslation } from './src/features/reader/useDocumentTranslation.ts';
      import { TaskCenter } from './src/ui/taskCenter.tsx';
      import * as backgroundTasks from './src/services/backgroundTasks.ts';
      import * as translationManager from './src/features/reader/documentTranslationManager.ts';

      export { backgroundTasks, translationManager, TaskCenter };

      export function LibraryPreviewHarness({
        activeTabId,
        selectedLibraryItem,
        summaryModelPreset,
        settings,
        onPreferencesOpen,
        onPreferredSection,
        onApi,
      }) {
        const l = React.useCallback((zh) => zh, []);
        const createPaperTaskState = React.useCallback(
          (kind, status, message, completed = null, total = null) => ({
            kind,
            status,
            message,
            completed,
            total,
          }),
          [],
        );
        const allKnownItems = React.useMemo(
          () => (selectedLibraryItem ? [selectedLibraryItem] : []),
          [selectedLibraryItem],
        );
        const api = useReaderLibraryPreview({
          activeTabId,
          allKnownItems,
          createPaperTaskState,
          l,
          selectedLibraryItem,
          setError() {},
          setPreferencesOpen: onPreferencesOpen,
          setPreferredPreferencesSection: onPreferredSection,
          setStatusMessage() {},
          settings,
          summaryModelPreset,
        });
        onApi(api);
        return null;
      }

      export function TranslationTabHarness({ item, blocks, settings, preset, onApi }) {
        const blockReparse = React.useMemo(
          () => ({
            overrides: {},
            hiddenBlockIds: new Set(),
            storageReady: true,
            storageError: '',
            getOverrideMarkdown: () => undefined,
            saveOverride() {},
          }),
          [],
        );
        const lRef = React.useRef((zh) => zh);
        const api = useDocumentTranslation({
          currentDocument: item,
          flatBlocks: blocks,
          blockReparse,
          libraryOperationRunning: false,
          onOpenPreferences() {},
          selectedExcerpt: null,
          selectionTranslationModelPreset: null,
          settings,
          setError() {},
          setStatusMessage() {},
          translationModelPreset: preset,
          translationSnapshot: null,
          updateLibraryOperation() {},
          lRef,
        });
        onApi(api);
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
  loader: { '.css': 'empty' },
  write: false,
  logLevel: 'silent',
  plugins: [
    {
      name: 'u1-fixtures',
      setup(builder) {
        builder.onResolve({ filter: /services\/summary(?:\.ts)?$/ }, () => ({
          path: 'summary-fixture',
          namespace: 'u1',
        }));
        builder.onResolve({ filter: /services\/library(?:\.ts)?$/ }, () => ({
          path: 'library-fixture',
          namespace: 'u1',
        }));
        builder.onResolve({ filter: /services\/desktop(?:\.ts)?$/ }, () => ({
          path: 'desktop-fixture',
          namespace: 'u1',
        }));
        builder.onResolve({ filter: /services\/translation(?:\.ts)?$/ }, () => ({
          path: 'translation-fixture',
          namespace: 'u1',
        }));
        builder.onResolve({ filter: /services\/retainPdf(?:\.ts)?$/ }, () => ({
          path: 'retainpdf-fixture',
          namespace: 'u1',
        }));
        builder.onResolve({ filter: /utils\/paperHistory(?:\.ts)?$/ }, () => ({
          path: 'paper-history-fixture',
          namespace: 'u1',
        }));
        builder.onResolve({ filter: /readerLibraryPreview(?:\.ts)?$/ }, () => ({
          path: 'reader-library-preview-fixture',
          namespace: 'u1',
        }));
        builder.onResolve({ filter: /i18n\/uiLanguage(?:\.ts)?$/ }, () => ({
          path: 'i18n-fixture',
          namespace: 'u1',
        }));
        builder.onResolve({ filter: /\/toast(?:\.tsx?)?$/ }, () => ({
          path: 'toast-fixture',
          namespace: 'u1',
        }));
        builder.onLoad({ filter: /.*/, namespace: 'u1' }, (args) => {
          if (args.path === 'summary-fixture') {
            return {
              loader: 'js',
              contents: `
                export async function summarizeDocumentOpenAICompatible() {
                  globalThis.__u1PreviewControl.summarizeCalls += 1;
                  return { overview: 'fresh generated overview' };
                }
              `,
            };
          }
          if (args.path === 'library-fixture') {
            return {
              loader: 'js',
              contents: `export async function updateLibraryPaper() { return null; }`,
            };
          }
          if (args.path === 'desktop-fixture') {
            return {
              loader: 'js',
              contents: `
                const store = () => globalThis.__u1TranslationControl.cacheFiles;
                export async function readMineruParseEdits() { return null; }
                export async function readLocalTextFileIfExists(path) { return store().get(path) ?? null; }
                export async function readLocalTextFile(path) { return store().get(path) ?? ''; }
                export async function writeLocalTextFile(path, content) { store().set(path, content); }
                export async function deleteLocalTextFile(path) { return store().delete(path); }
                export async function listLocalDirectoryFiles() { return []; }
                export async function getAppDefaultPaths() { return { mineruCacheDir: 'C:/cache' }; }
              `,
            };
          }
          if (args.path === 'translation-fixture') {
            return {
              loader: 'js',
              contents: `
                export async function translateBlocksOpenAICompatible(options) {
                  const control = globalThis.__u1TranslationControl;
                  const requestId = 'req-' + (control.batchCalls.length + 1);
                  let resolve;
                  let reject;
                  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
                  const entry = {
                    signal: options.signal,
                    blockIds: options.blocks.map((b) => b.blockId),
                    deferred: { promise, resolve, reject },
                  };
                  control.batchCalls.push(entry);
                  if (options.signal) {
                    const onAbort = () => {
                      control.backendCancelRequestIds.push(requestId);
                      reject(new DOMException('Translation request was cancelled.', 'AbortError'));
                    };
                    if (options.signal.aborted) {
                      onAbort();
                    } else {
                      options.signal.addEventListener('abort', onAbort, { once: true });
                    }
                  }
                  return promise;
                }
                export async function translateTextOpenAICompatible() { return '译文'; }
                export async function translateBlocksMicrosoftFree(options) {
                  return translateBlocksOpenAICompatible(options);
                }
                export async function translateTextMicrosoftFree() { return '译文'; }
              `,
            };
          }
          if (args.path === 'retainpdf-fixture') {
            return {
              loader: 'js',
              contents: `export function bindRetainPdfBackgroundTasks() { return () => {}; }`,
            };
          }
          if (args.path === 'paper-history-fixture') {
            return {
              loader: 'js',
              contents: `
                export function loadPaperHistory() {
                  const ctrl = globalThis.__u1PreviewControl;
                  if (!ctrl.historySummary) return null;
                  return {
                    paperSummary: ctrl.historySummary,
                    paperSummarySourceKey: ctrl.sourceKey,
                  };
                }
              `,
            };
          }
          if (args.path === 'reader-library-preview-fixture') {
            return {
              loader: 'js',
              contents: `
                export async function loadReaderLibraryPreviewBlocks() {
                  return {
                    blocks: [{ blockId: 'b1', pageIndex: 0, blockIndex: 0, type: 'text', content: 'Intro text' }],
                    currentPdfName: 'paper.pdf',
                    currentJsonName: 'content_list.json',
                    statusMessage: 'Ready',
                    parsePath: 'C:/cache/paper',
                    mineruPath: 'C:/cache/paper/content_list.json',
                  };
                }
                export async function buildLibraryPreviewSummaryRequest() {
                  return {
                    summaryInputs: [{ blockId: 'b1', text: 'Intro text' }],
                    sourceKey: globalThis.__u1PreviewControl.sourceKey,
                    legacySourceKeys: [],
                    documentText: 'Intro text',
                    errorMessage: '',
                  };
                }
                export async function readSavedPreviewSummary() {
                  const summary = globalThis.__u1PreviewControl.savedSummary;
                  if (!summary) return null;
                  return { summary, matchedSourceKey: globalThis.__u1PreviewControl.sourceKey };
                }
                export async function writePreviewSummaryCache() {}
                export async function writeMineruParseCache() { return null; }
                export async function readExistingMineruJson() { return null; }
                export async function hasExistingMineruOutput() { return false; }
              `,
            };
          }
          if (args.path === 'i18n-fixture') {
            return {
              loader: 'js',
              contents: `export function useLocaleText() { return (zh, _en) => zh; }`,
            };
          }
          return {
            loader: 'js',
            contents: `export const toast = { success() {}, error() {} };`,
          };
        });
      },
    },
  ],
});

interface LoadedU1Harness {
  LibraryPreviewHarness: (props: Record<string, unknown>) => unknown;
  TranslationTabHarness: (props: Record<string, unknown>) => unknown;
  TaskCenter: (props: Record<string, unknown>) => unknown;
  backgroundTasks: typeof import('../src/services/backgroundTasks.ts');
  translationManager: typeof import('../src/features/reader/documentTranslationManager.ts');
}

async function loadU1Harness(): Promise<LoadedU1Harness> {
  const bundle = await u1HarnessBundle;
  const source = bundle.outputFiles[0].text;
  const module = { exports: {} as Record<string, unknown> };
  new Function('module', 'exports', 'require', source)(module, module.exports, require);
  return module.exports as unknown as LoadedU1Harness;
}

const sampleItem = {
  itemKey: 'paper-u1',
  title: 'Aeroacoustics Study',
  creators: 'Author',
  year: '2026',
  itemType: 'journalArticle',
  source: 'native-library' as const,
  workspaceId: 'native-library:paper-u1',
  groupKey: 'native-library:paper-u1',
  localPdfPath: 'C:/papers/paper-u1.pdf',
};

const sampleBlocks = [
  {
    blockId: 'page-1-block-1',
    pageIndex: 0,
    blockIndex: 0,
    type: 'text' as const,
    content: 'First paragraph to translate.',
  },
  {
    blockId: 'page-1-block-2',
    pageIndex: 0,
    blockIndex: 1,
    type: 'text' as const,
    content: 'Second paragraph to translate.',
  },
];

const samplePreset = {
  id: 'preset-translate',
  label: 'Translate Model',
  baseUrl: 'https://api.example.test/v1',
  apiKey: 'secret-key',
  model: 'gpt-4o-mini',
  apiMode: 'chat',
};

const sampleSettings = {
  mineruCacheDir: 'C:/cache',
  translationBatchSize: 1,
  translationConcurrency: 1,
  translationRequestsPerMinute: 0,
  translationSourceLanguage: 'English',
  translationTargetLanguage: 'Chinese',
  summaryOutputLanguage: 'zh-CN',
  summaryAdditionalInstructions: '',
  modelRuntimeConfigs: {},
};

test('U1: backgroundTasks preserves onCancel across updates, clears on terminal states, and taskCenterEntries exposes it only when running', () => {
  resetBackgroundTasksForTests();
  try {
    let cancelCount = 0;
    const onCancel = () => {
      cancelCount += 1;
    };

    upsertBackgroundTask({
      id: 'translate:doc-1',
      kind: 'translate',
      title: 'Paper One',
      completed: 0,
      total: 10,
      onCancel,
    });

    // Progress update without onCancel preserves existing onCancel.
    upsertBackgroundTask({
      id: 'translate:doc-1',
      kind: 'translate',
      title: 'Paper One',
      completed: 4,
      total: 10,
    });

    const runningTask = listBackgroundTasks()[0];
    assert.equal(runningTask?.onCancel, onCancel);

    const runningEntries = buildTaskCenterEntries({
      backgroundTasks: listBackgroundTasks(),
      now: Date.now(),
      english: false,
    });
    assert.equal(runningEntries.length, 1);
    assert.equal(runningEntries[0]?.onCancel, onCancel);
    runningEntries[0]?.onCancel?.();
    assert.equal(cancelCount, 1);

    // Explicit null clears onCancel.
    upsertBackgroundTask({
      id: 'translate:doc-1',
      kind: 'translate',
      title: 'Paper One',
      completed: 5,
      total: 10,
      onCancel: null,
    });
    assert.equal(listBackgroundTasks()[0]?.onCancel, undefined);

    // Re-attach then transition to terminal error: onCancel must be cleared.
    upsertBackgroundTask({
      id: 'translate:doc-1',
      kind: 'translate',
      title: 'Paper One',
      completed: 6,
      total: 10,
      onCancel,
    });
    const failed = failBackgroundTask('translate:doc-1', 'network error');
    assert.equal(failed.onCancel, undefined);

    const errorEntries = buildTaskCenterEntries({
      backgroundTasks: listBackgroundTasks(),
      now: Date.now(),
      english: false,
    });
    assert.equal(errorEntries[0]?.status, 'error');
    assert.equal(errorEntries[0]?.onCancel, undefined);

    // Transition to terminal success: onCancel must also be cleared.
    upsertBackgroundTask({
      id: 'translate:doc-2',
      kind: 'translate',
      title: 'Paper Two',
      completed: 2,
      total: 2,
      onCancel,
    });
    const finished = finishBackgroundTask('translate:doc-2');
    assert.equal(finished?.onCancel, undefined);
  } finally {
    resetBackgroundTasksForTests();
  }
});

test('U1: documentTranslationManager tracks controllers + requestIds, cancels cleanly, and registers a single beforeunload abort handler', () => {
  resetBackgroundTasksForTests();
  resetDocumentTranslationManagerForTests();

  const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  const mockWindow = {
    addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(listener);
    },
    removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      listeners.get(type)?.delete(listener);
    },
  };

  ensureBeforeUnloadAbortBinding(mockWindow);
  ensureBeforeUnloadAbortBinding(mockWindow);
  assert.equal(listeners.get('beforeunload')?.size, 1, 'must bind exactly one beforeunload listener');

  const cancelledBackendIds: string[] = [];
  const controller1 = new AbortController();
  let uiCancelCalled = 0;

  upsertBackgroundTask({
    id: 'translate:doc-a',
    kind: 'translate',
    title: 'Doc A',
    completed: 1,
    total: 5,
    onCancel: () => cancelActiveDocumentTranslation('translate:doc-a'),
  });
  registerActiveDocumentTranslation({
    taskId: 'translate:doc-a',
    documentKey: 'doc-a',
    controller: controller1,
    onCancel: () => {
      uiCancelCalled += 1;
    },
    cancelBackend: (id) => {
      cancelledBackendIds.push(id);
    },
  });
  const untrackReq1 = trackDocumentTranslationRequestId('translate:doc-a', 'backend-req-1');
  assert.equal(hasActiveDocumentTranslation('translate:doc-a'), true);

  assert.equal(cancelActiveDocumentTranslation('translate:doc-a'), true);
  assert.equal(controller1.signal.aborted, true);
  assert.equal(uiCancelCalled, 1);
  assert.deepEqual(cancelledBackendIds, ['backend-req-1']);
  assert.equal(hasActiveDocumentTranslation('translate:doc-a'), false);
  assert.deepEqual(listBackgroundTasks(), []);
  untrackReq1();

  // Register two active tasks and fire beforeunload -> both abort and clear.
  const controller2 = new AbortController();
  const controller3 = new AbortController();
  upsertBackgroundTask({ id: 'translate:doc-b', kind: 'translate', title: 'Doc B', completed: 0, total: 3 });
  upsertBackgroundTask({ id: 'translate:doc-c', kind: 'translate', title: 'Doc C', completed: 0, total: 3 });
  registerActiveDocumentTranslation({
    taskId: 'translate:doc-b',
    documentKey: 'doc-b',
    controller: controller2,
    requestIds: ['req-b1'],
    cancelBackend: (id) => {
      cancelledBackendIds.push(id);
    },
  });
  registerActiveDocumentTranslation({
    taskId: 'translate:doc-c',
    documentKey: 'doc-c',
    controller: controller3,
    requestIds: ['req-c1'],
    cancelBackend: (id) => {
      cancelledBackendIds.push(id);
    },
  });
  assert.deepEqual(listActiveDocumentTranslationTaskIds().sort(), ['translate:doc-b', 'translate:doc-c']);

  for (const listener of listeners.get('beforeunload') ?? []) {
    if (typeof listener === 'function') listener(new Event('beforeunload'));
  }

  assert.equal(controller2.signal.aborted, true);
  assert.equal(controller3.signal.aborted, true);
  assert.deepEqual(cancelledBackendIds, ['backend-req-1', 'req-b1', 'req-c1']);
  assert.deepEqual(listActiveDocumentTranslationTaskIds(), []);
  assert.deepEqual(listBackgroundTasks(), []);

  // Direct abortAll on empty manager returns 0.
  assert.equal(abortAllActiveDocumentTranslations(), 0);
  unregisterActiveDocumentTranslation('translate:missing');
  resetDocumentTranslationManagerForTests();
});

test('U1: returning to library (allowGenerate: false) without overview model never opens Settings and still serves cached overviews', async () => {
  const { LibraryPreviewHarness } = await loadU1Harness();
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);

  let preferencesOpenCalls = 0;
  let preferredSectionCalls = 0;
  let api: {
    generateLibraryPreview: (
      item: typeof sampleItem,
      force?: boolean,
      options?: { allowGenerate?: boolean },
    ) => Promise<string>;
    libraryPreviewStates: Record<string, { summary: { overview: string } | null; statusMessage: string }>;
  } | null = null;

  try {
    // Case 1: No overview model configured, no cached summary, passive return to library -> never opens Settings.
    previewControl.savedSummary = null;
    previewControl.historySummary = null;
    previewControl.summarizeCalls = 0;

    await act(async () => {
      root.render(
        React.createElement(LibraryPreviewHarness, {
          activeTabId: 'home',
          selectedLibraryItem: sampleItem,
          summaryModelPreset: null,
          settings: sampleSettings,
          onPreferencesOpen: (open: boolean) => {
            if (open) preferencesOpenCalls += 1;
          },
          onPreferredSection: () => {
            preferredSectionCalls += 1;
          },
          onApi: (next: typeof api) => {
            api = next;
          },
        }),
      );
    });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    assert.equal(preferencesOpenCalls, 0, 'passive return to library must never open Preferences');
    assert.equal(preferredSectionCalls, 0);
    assert.equal(previewControl.summarizeCalls, 0);

    // Explicit check of passive call directly returning 'skipped' without opening Preferences.
    let passiveOutcome = '';
    await act(async () => {
      passiveOutcome = await api!.generateLibraryPreview(sampleItem, true, { allowGenerate: false });
    });
    assert.equal(passiveOutcome, 'skipped');
    assert.equal(preferencesOpenCalls, 0);

    // Case 2: Cached overview exists on disk + no model configured -> passive return loads cached overview without opening Settings.
    const cachedSampleItem = {
      ...sampleItem,
      itemKey: 'paper-u1-cached',
      workspaceId: 'native-library:paper-u1-cached',
      groupKey: 'native-library:paper-u1-cached',
    };
    previewControl.savedSummary = { overview: 'Cached summary from disk' };
    let cachedOutcome = '';
    await act(async () => {
      cachedOutcome = await api!.generateLibraryPreview(cachedSampleItem, false, { allowGenerate: false });
    });
    assert.equal(cachedOutcome, 'loaded');
    assert.equal(preferencesOpenCalls, 0);
    assert.equal(api!.libraryPreviewStates[cachedSampleItem.workspaceId]?.summary?.overview, 'Cached summary from disk');

    // Case 3: Explicit user click (allowGenerate: true) with no cache and no model -> DOES open Preferences.
    previewControl.savedSummary = null;
    let explicitOutcome = '';
    await act(async () => {
      explicitOutcome = await api!.generateLibraryPreview(sampleItem, true, { allowGenerate: true });
    });
    assert.equal(explicitOutcome, 'skipped');
    assert.equal(preferencesOpenCalls, 1, 'explicit generate click without model must open Preferences');
    assert.equal(preferredSectionCalls, 1);
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  }
});

test('U1: closing reader tab keeps full-document translation cancellable from TaskCenter and beforeunload aborts it immediately', async () => {
  const { TranslationTabHarness, TaskCenter, backgroundTasks, translationManager } = await loadU1Harness();
  backgroundTasks.resetBackgroundTasksForTests();
  translationManager.resetDocumentTranslationManagerForTests();
  translationManager.ensureBeforeUnloadAbortBinding(window);
  translationControl.batchCalls.length = 0;
  translationControl.backendCancelRequestIds.length = 0;
  translationControl.cacheFiles.clear();

  const tabContainer = document.createElement('div');
  const taskCenterContainer = document.createElement('div');
  document.body.appendChild(tabContainer);
  document.body.appendChild(taskCenterContainer);
  const tabRoot = createRoot(tabContainer);
  const taskCenterRoot = createRoot(taskCenterContainer);

  let translationApi: { handleTranslateDocument: () => Promise<void> } | null = null;

  try {
    await act(async () => {
      taskCenterRoot.render(React.createElement(TaskCenter, {}));
      tabRoot.render(
        React.createElement(TranslationTabHarness, {
          item: sampleItem,
          blocks: sampleBlocks,
          settings: sampleSettings,
          preset: samplePreset,
          onApi: (next: typeof translationApi) => {
            translationApi = next;
          },
        }),
      );
    });

    // Start full-document translation (stays pending on batch 1).
    let runPromise!: Promise<void>;
    await act(async () => {
      runPromise = translationApi!.handleTranslateDocument();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    assert.equal(translationControl.batchCalls.length, 1);
    const firstSignal = translationControl.batchCalls[0]!.signal!;
    assert.equal(firstSignal.aborted, false);
    assert.equal(translationManager.hasActiveDocumentTranslation(`translate:${sampleItem.itemKey}`), true);

    // Close the reader tab (unmount) while translation is still running!
    await act(async () => {
      tabRoot.unmount();
    });

    // TaskCenter must STILL display the running translation with a clickable Cancel button.
    const cancelButton = Array.from(taskCenterContainer.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('取消'),
    ) as HTMLButtonElement | undefined;
    assert.ok(cancelButton, 'TaskCenter must render a Cancel button after reader tab closes');
    assert.equal(firstSignal.aborted, false);

    // Click Cancel in TaskCenter -> aborts controller, triggers backend translate_cancel, clears TaskCenter.
    await act(async () => {
      cancelButton.click();
      await runPromise;
    });

    assert.equal(firstSignal.aborted, true, 'TaskCenter Cancel must abort in-flight translation signal');
    assert.deepEqual(translationControl.backendCancelRequestIds, ['req-1']);
    assert.equal(translationManager.hasActiveDocumentTranslation(`translate:${sampleItem.itemKey}`), false);
    assert.deepEqual(backgroundTasks.listBackgroundTasks(), []);

    // Second run: start translation, close tab, then fire window beforeunload -> aborts immediately.
    const tabRoot2 = createRoot(tabContainer);
    translationApi = null;
    await act(async () => {
      tabRoot2.render(
        React.createElement(TranslationTabHarness, {
          item: sampleItem,
          blocks: sampleBlocks,
          settings: sampleSettings,
          preset: samplePreset,
          onApi: (next: typeof translationApi) => {
            translationApi = next;
          },
        }),
      );
    });

    let runPromise2!: Promise<void>;
    await act(async () => {
      runPromise2 = translationApi!.handleTranslateDocument();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const secondSignal = translationControl.batchCalls[1]!.signal!;
    assert.equal(secondSignal.aborted, false);

    await act(async () => {
      tabRoot2.unmount();
    });

    await act(async () => {
      window.dispatchEvent(new Event('beforeunload'));
      await runPromise2;
    });

    assert.equal(secondSignal.aborted, true, 'beforeunload must abort all in-flight translations');
    assert.deepEqual(translationControl.backendCancelRequestIds, ['req-1', 'req-2']);
    assert.equal(translationManager.hasActiveDocumentTranslation(`translate:${sampleItem.itemKey}`), false);
    assert.deepEqual(backgroundTasks.listBackgroundTasks(), []);
  } finally {
    await act(async () => {
      taskCenterRoot.unmount();
    });
    tabContainer.remove();
    taskCenterContainer.remove();
    backgroundTasks.resetBackgroundTasksForTests();
    translationManager.resetDocumentTranslationManagerForTests();
  }
});
