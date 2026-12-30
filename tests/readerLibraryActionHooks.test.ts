import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

import type { UseReaderLibraryBatchActionsResult } from '../src/features/reader/useReaderLibraryBatchActions.ts';
import type { UseReaderRagIndexActionsResult } from '../src/features/reader/useReaderRagIndexActions.ts';
import type { RagDocumentIndexStatus, ReaderSettings, WorkspaceItem } from '../src/types/reader.ts';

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
const React = require('react') as typeof import('react');
const { act } = React;
const { createRoot } = require('react-dom/client') as typeof import('react-dom/client');

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface RagMockOutcome {
  outcome: 'indexed' | 'skipped' | 'failed' | 'excluded';
  errorMessage?: string;
}

interface RefreshCheckMockOutcome {
  needsRefresh: boolean;
  reason: 'signature-changed' | 'extractor-changed' | 'up-to-date' | 'not-ready' | 'no-content';
  hasPdfjsRepairPatch: boolean;
  hasParseEdits: boolean;
}

interface HookTestControl {
  ragStatuses: RagDocumentIndexStatus[];
  ragListCalls: number;
  ragListError: Error | null;
  indexHandler: (input: { item: WorkspaceItem; force?: boolean; skipIfSignatureMismatch?: boolean }) => Promise<RagMockOutcome>;
  indexCalls: Array<{ documentKey: string; force?: boolean; skipIfSignatureMismatch?: boolean }>;
  inspectHandler: (input: { item: WorkspaceItem }) => Promise<RefreshCheckMockOutcome>;
  confirmResult: boolean;
  confirmCalls: Array<{ title: string; description: string }>;
  toastInfos: string[];
  toastErrors: string[];
  toastSuccesses: string[];
  cancelledRequestIds: string[];
  useLibraryBackend: boolean;
  libraryPapers: Array<Record<string, unknown>>;
  libraryStorageDir: string;
  mineruFallbackHandler: (input: { requestId?: string; documentKey: string; pdfPath: string }) => Promise<{
    result: {
      contentJsonText?: string | null;
      middleJsonText?: string | null;
      markdownText?: string | null;
      contentJsonPath?: string | null;
      middleJsonPath?: string | null;
      markdownPath?: string | null;
      deliveredByPath?: boolean;
    };
    jsonText: string;
    modelVersion: string;
    resolvedLanguage: string;
    usedOcr: boolean;
  }>;
  mineruFallbackCalls: string[];
  mineruFallbackRequestIds: string[];
  zoteroDetectResult: string | null;
  zoteroDetectError: Error | null;
  zoteroDetectCalls: number;
  zoteroSelectResult: string | null;
  zoteroSelectError: Error | null;
  zoteroSelectCalls: number;
}

const SAMPLE_MINERU_JSON = JSON.stringify([
  { type: 'text', text: 'Aerodynamic rotor analysis in hover and cruise.', page_idx: 0, bbox: [100, 100, 900, 220] },
]);

const control: HookTestControl = {
  ragStatuses: [],
  ragListCalls: 0,
  ragListError: null,
  indexHandler: async () => ({ outcome: 'indexed' }),
  indexCalls: [],
  inspectHandler: async () => ({
    needsRefresh: false,
    reason: 'up-to-date',
    hasPdfjsRepairPatch: false,
    hasParseEdits: false,
  }),
  confirmResult: true,
  confirmCalls: [],
  toastInfos: [],
  toastErrors: [],
  toastSuccesses: [],
  cancelledRequestIds: [],
  useLibraryBackend: false,
  libraryPapers: [],
  libraryStorageDir: 'C:/fake-lib',
  mineruFallbackHandler: async () => ({
    result: {
      contentJsonText: SAMPLE_MINERU_JSON,
      markdownText: '# Parsed',
    },
    jsonText: SAMPLE_MINERU_JSON,
    modelVersion: 'vlm',
    resolvedLanguage: 'en',
    usedOcr: false,
  }),
  mineruFallbackCalls: [],
  mineruFallbackRequestIds: [],
  zoteroDetectResult: null,
  zoteroDetectError: null,
  zoteroDetectCalls: 0,
  zoteroSelectResult: null,
  zoteroSelectError: null,
  zoteroSelectCalls: 0,
};

function resetControl() {
  control.ragStatuses = [];
  control.ragListCalls = 0;
  control.ragListError = null;
  control.indexHandler = async () => ({ outcome: 'indexed' });
  control.indexCalls = [];
  control.inspectHandler = async () => ({
    needsRefresh: false,
    reason: 'up-to-date',
    hasPdfjsRepairPatch: false,
    hasParseEdits: false,
  });
  control.confirmResult = true;
  control.confirmCalls = [];
  control.toastInfos = [];
  control.toastErrors = [];
  control.toastSuccesses = [];
  control.cancelledRequestIds = [];
  control.useLibraryBackend = false;
  control.libraryPapers = [];
  control.libraryStorageDir = 'C:/fake-lib';
  control.mineruFallbackHandler = async () => ({
    result: {
      contentJsonText: SAMPLE_MINERU_JSON,
      markdownText: '# Parsed',
    },
    jsonText: SAMPLE_MINERU_JSON,
    modelVersion: 'vlm',
    resolvedLanguage: 'en',
    usedOcr: false,
  });
  control.mineruFallbackCalls = [];
  control.mineruFallbackRequestIds = [];
  control.zoteroDetectResult = null;
  control.zoteroDetectError = null;
  control.zoteroDetectCalls = 0;
  control.zoteroSelectResult = null;
  control.zoteroSelectError = null;
  control.zoteroSelectCalls = 0;
}

(globalThis as unknown as Record<string, unknown>).__readerHooksTestControl = control;

const harnessBundlePromise = build({
  stdin: {
    contents: `
      import React from 'react';
      import { DEFAULT_SETTINGS } from './src/features/reader/readerShared.ts';
      import { useReaderRagIndexActions } from './src/features/reader/useReaderRagIndexActions.ts';
      import {
        acquireMineruPaperLock,
        releaseMineruPaperLock,
        useReaderLibraryBatchActions,
      } from './src/features/reader/useReaderLibraryBatchActions.ts';
      import { useReaderZoteroSync } from './src/features/reader/useReaderZoteroSync.ts';
      import {
        LIBRARY_PAPERS_IMPORTED_EVENT,
        LIBRARY_SETTINGS_UPDATED_EVENT,
        ZOTERO_IMPORT_REQUEST_EVENT,
        emitLibraryPapersImported,
        emitLibrarySettingsUpdated,
      } from './src/features/literature/libraryEvents.ts';
      import { EXTERNAL_LIBRARY_WRITE_EVENT } from './src/services/externalWrite.ts';
      import { MINERU_RAG_EXTRACTOR_VERSION } from './src/shared/ragIndexVersions.ts';

      export {
        DEFAULT_SETTINGS,
        EXTERNAL_LIBRARY_WRITE_EVENT,
        LIBRARY_PAPERS_IMPORTED_EVENT,
        LIBRARY_SETTINGS_UPDATED_EVENT,
        ZOTERO_IMPORT_REQUEST_EVENT,
        acquireMineruPaperLock,
        emitLibraryPapersImported,
        emitLibrarySettingsUpdated,
        releaseMineruPaperLock,
        MINERU_RAG_EXTRACTOR_VERSION,
      };

      export function RagIndexHarness({ options, onApi }) {
        const api = useReaderRagIndexActions(options);
        onApi(api);
        return null;
      }

      export function BatchActionsHarness({ options, onApi }) {
        const api = useReaderLibraryBatchActions(options);
        onApi(api);
        return null;
      }

      export function ZoteroSyncHarness({ options, onApi }) {
        const api = useReaderZoteroSync(options);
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
  write: false,
  logLevel: 'silent',
  plugins: [
    {
      name: 'reader-hooks-stubs',
      setup(builder) {
        builder.onResolve({ filter: /services\/rag(?:\.ts)?$/ }, () => ({
          path: 'rag-stub',
          namespace: 'hooks-test',
        }));
        builder.onResolve({ filter: /libraryRagIndexing(?:\.ts)?$/ }, () => ({
          path: 'library-rag-indexing-stub',
          namespace: 'hooks-test',
        }));
        builder.onResolve({ filter: /ui\/confirmHost(?:\.tsx?)?$/ }, () => ({
          path: 'confirm-stub',
          namespace: 'hooks-test',
        }));
        builder.onResolve({ filter: /ui\/toast(?:\.tsx?)?$/ }, () => ({
          path: 'toast-stub',
          namespace: 'hooks-test',
        }));
        builder.onResolve({ filter: /mineruOcrFallback(?:\.ts)?$/ }, () => ({
          path: 'mineru-fallback-stub',
          namespace: 'hooks-test',
        }));
        builder.onResolve({ filter: /pdfHealthProbe(?:\.ts)?$/ }, () => ({
          path: 'pdf-health-stub',
          namespace: 'hooks-test',
        }));
        builder.onResolve({ filter: /services\/zotero(?:\.ts)?$/ }, () => ({
          path: 'zotero-stub',
          namespace: 'hooks-test',
        }));
        builder.onResolve({ filter: /services\/library(?:\.ts)?$/ }, () => ({
          path: 'library-stub',
          namespace: 'hooks-test',
        }));
        builder.onResolve({ filter: /services\/desktop(?:\.ts)?$/ }, () => ({
          path: 'desktop-stub',
          namespace: 'hooks-test',
        }));

        builder.onLoad({ filter: /.*/, namespace: 'hooks-test' }, (args) => {
          if (args.path === 'rag-stub') {
            return {
              loader: 'js',
              contents: `
                export function buildRagEmbeddingModelKey(config) {
                  return [config.baseUrl?.trim() || '', config.model?.trim() || '', config.dimensions ?? ''].join('::');
                }
                export async function ragListIndexStatuses() {
                  const ctrl = globalThis.__readerHooksTestControl;
                  ctrl.ragListCalls += 1;
                  if (ctrl.ragListError) throw ctrl.ragListError;
                  return ctrl.ragStatuses;
                }
                export function cancelActiveRagIndexing() {
                  return false;
                }
              `,
            };
          }
          if (args.path === 'library-rag-indexing-stub') {
            return {
              loader: 'js',
              contents: `
                export async function indexLibraryPaperMineruSource(input) {
                  const ctrl = globalThis.__readerHooksTestControl;
                  ctrl.indexCalls.push({
                    documentKey: input.item.itemKey,
                    force: input.force,
                    skipIfSignatureMismatch: input.skipIfSignatureMismatch,
                  });
                  return ctrl.indexHandler(input);
                }
                export function scheduleLibraryItemRagIndexing(input) {
                  const item = input.item;
                  const canUseOrig = item.source !== 'native-library' || (
                    !item.sourcePaused &&
                    item.primaryAttachmentId !== null &&
                    (!item.activeAttachmentId || item.activeAttachmentId === item.primaryAttachmentId)
                  );
                  if (input.settings.ragAutoIndexAfterParse === false || !canUseOrig || item.ragEnabled === false) {
                    return null;
                  }
                  return indexLibraryPaperMineruSource(input).catch(() => ({ outcome: 'failed' }));
                }
                export async function inspectLibraryPaperMineruRagRefresh(input) {
                  const ctrl = globalThis.__readerHooksTestControl;
                  return ctrl.inspectHandler(input);
                }
              `,
            };
          }
          if (args.path === 'confirm-stub') {
            return {
              loader: 'js',
              contents: `
                export async function confirmAction(options) {
                  const ctrl = globalThis.__readerHooksTestControl;
                  ctrl.confirmCalls.push({ title: options.title, description: options.description });
                  return ctrl.confirmResult;
                }
              `,
            };
          }
          if (args.path === 'toast-stub') {
            return {
              loader: 'js',
              contents: `
                export const toast = {
                  info(msg) { globalThis.__readerHooksTestControl.toastInfos.push(msg); },
                  error(msg) { globalThis.__readerHooksTestControl.toastErrors.push(msg); },
                  success(msg) { globalThis.__readerHooksTestControl.toastSuccesses.push(msg); },
                };
              `,
            };
          }
          if (args.path === 'mineru-fallback-stub') {
            return {
              loader: 'js',
              contents: `
                export function getMissingMineruCredentialMessage(mineruApiToken, mineruApiBaseUrl) {
                  const configuredUrl = String(mineruApiBaseUrl ?? '').trim();
                  if (configuredUrl) {
                    try {
                      const { hostname, pathname } = new URL(configuredUrl);
                      const isCloud = hostname === 'mineru.net' || hostname.endsWith('.mineru.net') || /\\/api\\/v4\\/?$/.test(pathname);
                      if (!isCloud) return null;
                    } catch {}
                  }
                  return String(mineruApiToken ?? '').trim() ? null : '缺少 MinerU API Token';
                }
                export function isMineruAbortError(error) {
                  return Boolean(error && typeof error === 'object' && (error.name === 'AbortError' || error.code === 'MINERU_PARSE_CANCELLED'));
                }
                export function buildMineruCacheWritePayload(result) {
                  return {
                    contentJsonText: result.contentJsonText ?? null,
                    middleJsonText: result.middleJsonText ?? null,
                    markdownText: result.markdownText ?? null,
                    skippedAlreadyCached: false,
                  };
                }
                export async function runDocumentParseWithFallback(input) {
                  const ctrl = globalThis.__readerHooksTestControl;
                  ctrl.mineruFallbackCalls.push(input.documentKey);
                  if (input.requestId) ctrl.mineruFallbackRequestIds.push(input.requestId);
                  return ctrl.mineruFallbackHandler(input);
                }
              `,
            };
          }
          if (args.path === 'pdf-health-stub') {
            return {
              loader: 'js',
              contents: `
                export async function probePdfForMineruParse() {
                  return { shouldUseOcr: false, detectedLanguage: 'en' };
                }
              `,
            };
          }
          if (args.path === 'zotero-stub') {
            return {
              loader: 'js',
              contents: `
                export async function detectLocalZoteroDataDir() {
                  const ctrl = globalThis.__readerHooksTestControl;
                  ctrl.zoteroDetectCalls += 1;
                  if (ctrl.zoteroDetectError) throw ctrl.zoteroDetectError;
                  return ctrl.zoteroDetectResult;
                }
                export async function selectLocalZoteroDataDir() {
                  const ctrl = globalThis.__readerHooksTestControl;
                  ctrl.zoteroSelectCalls += 1;
                  if (ctrl.zoteroSelectError) throw ctrl.zoteroSelectError;
                  return ctrl.zoteroSelectResult;
                }
              `,
            };
          }
          if (args.path === 'library-stub') {
            return {
              loader: 'js',
              contents: `
                export async function listAllLibraryPapers() {
                  const ctrl = globalThis.__readerHooksTestControl;
                  if (!ctrl.useLibraryBackend) {
                    throw new Error('library backend disabled in test');
                  }
                  return ctrl.libraryPapers;
                }
                export async function getLibraryPaper(paperId) {
                  const ctrl = globalThis.__readerHooksTestControl;
                  if (!ctrl.useLibraryBackend) {
                    throw new Error('library backend disabled in test');
                  }
                  return ctrl.libraryPapers.find((p) => p.id === paperId) ?? null;
                }
                export async function getLibrarySettings() {
                  const ctrl = globalThis.__readerHooksTestControl;
                  return { storageDir: ctrl.libraryStorageDir };
                }
              `,
            };
          }
          if (args.path === 'desktop-stub') {
            return {
              loader: 'js',
              contents: `
                export async function cancelMineruCloudParse(requestId) {
                  globalThis.__readerHooksTestControl.cancelledRequestIds.push(requestId);
                  return { ok: true, cancelled: true, requestId };
                }
              `,
            };
          }
          return null;
        });
      },
    },
  ],
});

interface LoadedHarness {
  DEFAULT_SETTINGS: ReaderSettings;
  EXTERNAL_LIBRARY_WRITE_EVENT: string;
  LIBRARY_PAPERS_IMPORTED_EVENT: string;
  LIBRARY_SETTINGS_UPDATED_EVENT: string;
  ZOTERO_IMPORT_REQUEST_EVENT: string;
  acquireMineruPaperLock: (paperId: string) => boolean;
  emitLibraryPapersImported: (input: { paperIds: string[]; source: 'local' | 'drop' | 'zotero' | 'external' | 'mcp'; eventId?: string }) => unknown;
  emitLibrarySettingsUpdated: (settings: Record<string, unknown>, source?: string) => void;
  releaseMineruPaperLock: (paperId: string) => void;
  MINERU_RAG_EXTRACTOR_VERSION: string;
  RagIndexHarness: React.ComponentType<{
    options: Record<string, unknown>;
    onApi: (api: UseReaderRagIndexActionsResult) => void;
  }>;
  BatchActionsHarness: React.ComponentType<{
    options: Record<string, unknown>;
    onApi: (api: UseReaderLibraryBatchActionsResult) => void;
  }>;
  ZoteroSyncHarness: React.ComponentType<{
    options: Record<string, unknown>;
    onApi: (api: {
      handleDetectLocalZotero: () => Promise<void>;
      handleImportLocalZoteroToNativeLibrary: () => Promise<void>;
      handleReloadLocalZotero: () => Promise<void>;
      handleSelectLocalZoteroDir: () => Promise<void>;
    }) => void;
  }>;
}

let cachedHarness: LoadedHarness | null = null;

async function loadHarness(): Promise<LoadedHarness> {
  if (cachedHarness) return cachedHarness;
  const result = await harnessBundlePromise;
  const code = result.outputFiles[0].text;
  const mod = { exports: {} as LoadedHarness };
  const fn = new Function('require', 'module', 'exports', code);
  fn(require, mod, mod.exports);
  cachedHarness = mod.exports;
  return cachedHarness;
}

function makeWorkspaceItem(
  id: string,
  overrides: Partial<WorkspaceItem> = {},
): WorkspaceItem {
  return {
    workspaceId: `native:${id}`,
    source: 'native-library',
    groupKey: 'native-library',
    itemKey: id,
    title: `Paper ${id}`,
    creators: 'Author A',
    year: '2025',
    itemType: 'journalArticle',
    localPdfPath: `C:/fake-lib/${id}.pdf`,
    ragEnabled: true,
    ...overrides,
  };
}

function makeRagSettings(base: ReaderSettings, overrides: Partial<ReaderSettings> = {}): ReaderSettings {
  return {
    ...base,
    localRagEnabled: true,
    ragSourceMode: 'mineru-markdown',
    embeddingBaseUrl: 'https://embed.example.test/v1',
    embeddingModel: 'text-embedding-3-small',
    embeddingDimensions: 1536,
    embeddingRequestTimeoutSeconds: 30,
    ragAutoRetryFailed: false,
    autoMineruParse: false,
    autoGenerateSummary: false,
    libraryBatchConcurrency: 1,
    mineruCacheDir: '',
    ...overrides,
  };
}

function mountHarness<TProps>(
  Component: React.ComponentType<TProps>,
  initialProps: TProps,
) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);

  const render = async (props: TProps) => {
    await act(async () => {
      root.render(React.createElement(Component, props));
    });
  };

  const unmount = async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  };

  return {
    render: () => render(initialProps),
    rerender: render,
    unmount,
  };
}

const zhPicker = <T,>(zh: T, _en: T): T => zh;

test('useReaderRagIndexActions: hydrates statuses, computes overview/badges, and guards unavailable RAG config', async () => {
  resetControl();
  const harness = await loadHarness();
  const modelKey = 'https://embed.example.test/v1::text-embedding-3-small::1536';
  const now = Date.now();

  control.ragStatuses = [
    {
      documentKey: 'p1',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-p1',
      status: 'ready',
      embeddingDimension: 1536,
      totalChunkCount: 12,
      chunkCount: 12,
      indexedChunkCount: 12,
      embeddingModelKey: modelKey,
      extractorVersion: harness.MINERU_RAG_EXTRACTOR_VERSION,
      indexedAt: now,
    },
    {
      documentKey: 'p2',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-p2',
      status: 'failed',
      embeddingDimension: 1536,
      totalChunkCount: 10,
      chunkCount: 0,
      indexedChunkCount: 0,
      embeddingModelKey: modelKey,
      extractorVersion: harness.MINERU_RAG_EXTRACTOR_VERSION,
      lastError: 'timeout',
      indexedAt: now,
    },
  ];

  const items = [
    makeWorkspaceItem('p1'),
    makeWorkspaceItem('p2'),
    makeWorkspaceItem('p3'),
    makeWorkspaceItem('p4', { ragEnabled: false }),
  ];
  const parsedMap = {
    'native:p1': true,
    'native:p2': true,
    'native:p3': true,
    'native:p4': true,
  };

  const statusMessages: string[] = [];
  let api!: UseReaderRagIndexActionsResult;
  const baseOptions = {
    allKnownItems: items,
    configHydrated: true,
    embeddingApiKey: 'test-key',
    findExistingMineruJson: async () => ({ jsonText: SAMPLE_MINERU_JSON, path: 'C:/cache/content_list_v2.json' }),
    itemParseStatusMap: parsedMap,
    l: zhPicker,
    setStatusMessage: (msg: string) => statusMessages.push(msg),
    settings: makeRagSettings(harness.DEFAULT_SETTINGS),
  };

  const mounted = mountHarness(harness.RagIndexHarness, {
    options: baseOptions,
    onApi: (next) => {
      api = next;
    },
  });

  try {
    await mounted.render();
    assert.equal(control.ragListCalls, 1);
    assert.equal(api.ragIndexAvailable, true);
    assert.equal(api.ragBadgeByDocumentKey.p1, 'ready');
    assert.equal(api.ragBadgeByDocumentKey.p2, 'failed');
    assert.equal(api.ragIndexOverview.ready, 1);
    assert.equal(api.ragIndexOverview.failed, 1);
    assert.equal(api.ragIndexOverview.unindexed, 1);
    assert.equal(api.ragIndexOverview.excluded, 1);

    // Disable local RAG -> actions must refuse cleanly without invoking indexing.
    await mounted.rerender({
      options: {
        ...baseOptions,
        embeddingApiKey: '',
      },
      onApi: (next) => {
        api = next;
      },
    });

    assert.equal(api.ragIndexAvailable, false);
    assert.equal(await api.previewBatchRagIndex({ mode: 'missing' }), null);

    await act(async () => {
      await api.handleIndexPaperRag('p3');
      await api.handleBatchRagIndex({ mode: 'missing' });
    });

    assert.equal(control.indexCalls.length, 0);
    assert.equal(statusMessages.filter((msg) => msg.includes('启用本地 RAG')).length, 2);
  } finally {
    await mounted.unmount();
  }
});

test('useReaderRagIndexActions: handles single-paper transitions, concurrency guard, auth-halt batch, and parse-updated confirmation', async () => {
  resetControl();
  const harness = await loadHarness();
  const modelKey = 'https://embed.example.test/v1::text-embedding-3-small::1536';
  const now = Date.now();

  control.ragStatuses = [
    {
      documentKey: 'ready-1',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-ready-1',
      status: 'ready',
      embeddingDimension: 1536,
      totalChunkCount: 8,
      chunkCount: 8,
      indexedChunkCount: 8,
      embeddingModelKey: modelKey,
      extractorVersion: harness.MINERU_RAG_EXTRACTOR_VERSION,
      indexedAt: now,
    },
  ];

  const items = [
    makeWorkspaceItem('ready-1'),
    makeWorkspaceItem('p-a'),
    makeWorkspaceItem('p-b'),
  ];
  const parsedMap = {
    'native:ready-1': true,
    'native:p-a': true,
    'native:p-b': true,
  };
  const statusMessages: string[] = [];
  let api!: UseReaderRagIndexActionsResult;

  const mounted = mountHarness(harness.RagIndexHarness, {
    options: {
      allKnownItems: items,
      configHydrated: true,
      embeddingApiKey: 'test-key',
      resolveIndexableItem: async (key: string) =>
        key === 'lazy-p' ? makeWorkspaceItem('lazy-p') : null,
      findExistingMineruJson: async () => ({ jsonText: SAMPLE_MINERU_JSON, path: 'C:/cache/content_list_v2.json' }),
      itemParseStatusMap: parsedMap,
      l: zhPicker,
      setStatusMessage: (msg: string) => statusMessages.push(msg),
      settings: makeRagSettings(harness.DEFAULT_SETTINGS),
    },
    onApi: (next) => {
      api = next;
    },
  });

  try {
    await mounted.render();

    // 1. Single-paper indexing resolves lazy item + blocks concurrent batch/single calls.
    const gate = createDeferred<RagMockOutcome>();
    control.indexHandler = async () => gate.promise;

    let singlePromise!: Promise<void>;
    await act(async () => {
      singlePromise = api.handleIndexPaperRag('lazy-p');
      await Promise.resolve();
    });

    assert.equal(api.ragIndexingDocumentKey, 'lazy-p');

    await act(async () => {
      await api.handleIndexPaperRag('p-a');
      await api.handleBatchRagIndex({ mode: 'missing' });
    });
    assert.ok(statusMessages.some((msg) => msg.includes('已有索引任务进行中')));
    assert.ok(statusMessages.some((msg) => msg.includes('单篇索引正在进行')));
    assert.equal(control.indexCalls.length, 1);

    await act(async () => {
      gate.resolve({ outcome: 'indexed' });
      await singlePromise;
    });
    assert.equal(api.ragIndexingDocumentKey, '');
    assert.ok(statusMessages.some((msg) => msg.includes('索引完成')));

    // 2. Single-paper excluded & thrown error feedback.
    control.indexHandler = async () => ({ outcome: 'excluded' });
    await act(async () => {
      await api.handleIndexPaperRag('p-a');
    });
    assert.ok(statusMessages.at(-1)?.includes('已移出本地知识库'));

    control.indexHandler = async () => {
      throw new Error('disk full');
    };
    await act(async () => {
      await api.handleIndexPaperRag('p-a');
    });
    assert.ok(statusMessages.at(-1)?.includes('disk full'));

    // 3. Batch halts immediately on auth/billing failure so subsequent papers are not attempted.
    control.indexCalls.length = 0;
    control.indexHandler = async () => ({
      outcome: 'failed',
      errorMessage: 'HTTP 401 Unauthorized: invalid API key',
    });
    await act(async () => {
      await api.handleBatchRagIndex({ mode: 'missing', paperIds: ['p-a', 'p-b'] });
    });
    assert.deepEqual(
      control.indexCalls.map((call) => call.documentKey),
      ['p-a'],
      'batch must stop after first auth error without calling p-b',
    );
    assert.equal(api.ragIndexRunning, false);
    assert.ok(statusMessages.at(-1)?.includes('认证或余额异常'));

    // 4. Parse-updated check: 0 affected -> toast.info and no confirm dialog.
    control.inspectHandler = async () => ({
      needsRefresh: false,
      reason: 'up-to-date',
      hasPdfjsRepairPatch: false,
      hasParseEdits: false,
    });
    await act(async () => {
      await api.handleCheckParseUpdatedRagIndexes({ paperIds: ['ready-1'] });
    });
    assert.equal(control.confirmCalls.length, 0);
    assert.equal(control.toastInfos.length, 1);

    // 5. Parse-updated check: affected paper, user cancels -> no rebuild.
    control.inspectHandler = async () => ({
      needsRefresh: true,
      reason: 'signature-changed',
      hasPdfjsRepairPatch: true,
      hasParseEdits: false,
    });
    control.confirmResult = false;
    control.indexCalls.length = 0;
    await act(async () => {
      await api.handleCheckParseUpdatedRagIndexes({ paperIds: ['ready-1'] });
    });
    assert.equal(control.confirmCalls.length, 1);
    assert.equal(control.indexCalls.length, 0);

    // 6. Parse-updated check: user confirms -> rebuilds only affected paper.
    control.confirmResult = true;
    control.indexHandler = async () => ({ outcome: 'indexed' });
    await act(async () => {
      await api.handleCheckParseUpdatedRagIndexes({ paperIds: ['ready-1'] });
    });
    assert.equal(control.confirmCalls.length, 2);
    assert.deepEqual(
      control.indexCalls.map((call) => call.documentKey),
      ['ready-1'],
    );
    assert.equal(api.ragCheckingParseUpdated, false);
  } finally {
    await mounted.unmount();
  }
});

test('useReaderLibraryBatchActions: covers MinerU parse guards, mixed outcomes, cancel flow, and batch summary transitions', async () => {
  resetControl();
  const harness = await loadHarness();
  const errors: string[] = [];
  const statuses: string[] = [];
  let prefsOpened = 0;
  const syncedKeys: string[] = [];
  const savedCacheKeys: string[] = [];

  const reusedItem = makeWorkspaceItem('reused');
  const parsedItem = makeWorkspaceItem('parsed');
  const noPdfItem = makeWorkspaceItem('nopdf', { localPdfPath: '' });
  const failItem = makeWorkspaceItem('fail');

  let api!: UseReaderLibraryBatchActionsResult;
  const baseOptions = {
    allKnownItems: [reusedItem, parsedItem, noPdfItem, failItem],
    configHydrated: true,
    embeddingApiKey: 'embed-key',
    findExistingMineruJson: async (item: WorkspaceItem) =>
      item.itemKey === 'reused'
        ? { jsonText: SAMPLE_MINERU_JSON, path: 'C:/cache/reused/content_list_v2.json' }
        : null,
    generateLibraryPreview: async (item: WorkspaceItem) => {
      if (item.itemKey === 'reused') return 'generated' as const;
      if (item.itemKey === 'parsed') return 'failed' as const;
      return 'skipped' as const;
    },
    itemParseStatusMap: {},
    l: zhPicker,
    mineruApiToken: '',
    saveLibraryMineruParseCache: async ({ item }: { item: WorkspaceItem }) => {
      savedCacheKeys.push(item.itemKey);
      return {
        directory: `C:/cache/${item.itemKey}`,
        contentJsonPath: `C:/cache/${item.itemKey}/content_list_v2.json`,
        middleJsonPath: `C:/cache/${item.itemKey}/middle.json`,
      };
    },
    setError: (msg: string) => errors.push(msg),
    setPreferencesOpen: (open: boolean) => {
      if (open) prefsOpened += 1;
    },
    setStatusMessage: (msg: string) => statuses.push(msg),
    settings: makeRagSettings(harness.DEFAULT_SETTINGS, {
      summarySourceMode: 'pdf-text',
    }),
    summaryConfigured: false,
    syncLibraryParsedState: (item: WorkspaceItem) => {
      syncedKeys.push(item.itemKey);
      return { pages: [], blocks: [] };
    },
  };

  const mounted = mountHarness(harness.BatchActionsHarness, {
    options: baseOptions,
    onApi: (next) => {
      api = next;
    },
  });

  try {
    await mounted.render();

    // Missing MinerU token / summary config: auto mode stays silent, manual opens preferences.
    await act(async () => {
      await api.handleBatchMineruParse({ auto: true });
      await api.handleBatchGenerateSummaries({ auto: true });
    });
    assert.equal(prefsOpened, 0);
    assert.equal(errors.length, 0);

    await act(async () => {
      await api.handleBatchMineruParse();
      await api.handleBatchGenerateSummaries();
    });
    assert.equal(prefsOpened, 2);
    assert.equal(errors.length, 2);

    // Enable token & summary config and verify mixed MinerU batch outcomes.
    control.mineruFallbackHandler = async ({ documentKey }) => {
      if (documentKey === 'native:fail') {
        throw new Error('MinerU service timeout');
      }
      return {
        result: {
          contentJsonText: SAMPLE_MINERU_JSON,
          markdownText: '# Parsed',
        },
        jsonText: SAMPLE_MINERU_JSON,
        modelVersion: 'vlm',
        resolvedLanguage: 'en',
        usedOcr: false,
      };
    };

    await mounted.rerender({
      options: {
        ...baseOptions,
        mineruApiToken: 'mineru-token',
        summaryConfigured: true,
      },
      onApi: (next) => {
        api = next;
      },
    });

    await act(async () => {
      await api.handleBatchMineruParse();
    });

    assert.equal(api.batchMineruRunning, false);
    assert.deepEqual(syncedKeys, ['reused', 'parsed']);
    assert.deepEqual(savedCacheKeys, ['parsed']);
    assert.equal(api.batchMineruProgress.total, 4);
    assert.equal(api.batchMineruProgress.completed, 4);
    assert.equal(api.batchMineruProgress.succeeded, 2);
    assert.equal(api.batchMineruProgress.skipped, 1);
    assert.equal(api.batchMineruProgress.failed, 1);
    assert.ok(errors.at(-1)?.includes('MinerU service timeout'));
    assert.ok(statuses.at(-1)?.includes('新增 1，复用 1，跳过 1，失败 1'));

    // Auto mode deduplicates already-attempted items.
    control.mineruFallbackCalls.length = 0;
    await act(async () => {
      await api.handleBatchMineruParse({ auto: true });
    });
    assert.equal(control.mineruFallbackCalls.length, 0);

    // Batch summary respects summarySourceMode ('pdf-text' skips noPdfItem) and tracks outcomes.
    await act(async () => {
      await api.handleBatchGenerateSummaries();
    });
    assert.equal(api.batchSummaryRunning, false);
    assert.equal(api.batchSummaryProgress.total, 4);
    assert.equal(api.batchSummaryProgress.completed, 4);
    assert.equal(api.batchSummaryProgress.succeeded, 1);
    assert.equal(api.batchSummaryProgress.skipped, 2);
    assert.equal(api.batchSummaryProgress.failed, 1);
    assert.ok(statuses.at(-1)?.includes('成功 1，跳过 2，失败 1'));

    // Pause + cancel mid-flight on MinerU batch stops before processing second item.
    const firstItemGate = createDeferred<{
      result: { contentJsonText: string; markdownText: string };
      jsonText: string;
      modelVersion: string;
      resolvedLanguage: string;
      usedOcr: boolean;
    }>();
    const cancelItems = [makeWorkspaceItem('c1'), makeWorkspaceItem('c2')];
    control.mineruFallbackCalls.length = 0;
    control.mineruFallbackHandler = async () => firstItemGate.promise;

    await mounted.rerender({
      options: {
        ...baseOptions,
        allKnownItems: cancelItems,
        mineruApiToken: 'mineru-token',
        summaryConfigured: true,
      },
      onApi: (next) => {
        api = next;
      },
    });

    let batchPromise!: Promise<void>;
    await act(async () => {
      batchPromise = api.handleBatchMineruParse();
      await Promise.resolve();
    });
    assert.equal(api.batchMineruRunning, true);

    await act(async () => {
      api.handleToggleBatchMineruPause();
    });
    assert.equal(api.batchMineruPaused, true);

    await act(async () => {
      api.handleCancelBatchMineru();
    });
    assert.equal(api.batchMineruPaused, false);
    assert.equal(api.batchMineruProgress.cancelRequested, true);

    await act(async () => {
      firstItemGate.resolve({
        result: { contentJsonText: SAMPLE_MINERU_JSON, markdownText: '# c1' },
        jsonText: SAMPLE_MINERU_JSON,
        modelVersion: 'vlm',
        resolvedLanguage: 'en',
        usedOcr: false,
      });
      await batchPromise;
    });

    assert.equal(api.batchMineruRunning, false);
    assert.deepEqual(control.mineruFallbackCalls, ['native:c1']);
    assert.equal(api.batchMineruProgress.completed, 1);
    assert.equal(api.batchMineruProgress.cancelRequested, true);
    assert.ok(statuses.at(-1)?.includes('已取消'));
  } finally {
    await mounted.unmount();
  }
});

test('useReaderZoteroSync: handles detect/select/reload/import transitions, error recovery, and external settings event sync', async () => {
  resetControl();
  const harness = await loadHarness();
  const loadingHistory: boolean[] = [];
  const errors: string[] = [];
  const statuses: string[] = [];
  const dirUpdates: string[] = [];
  const syncCalls: Array<{ dataDir: string; source?: string }> = [];
  const importEvents: Array<{ dataDir?: string; source?: string }> = [];

  const onImportEvent = (event: Event) => {
    const detail = (event as CustomEvent<{ dataDir?: string; source?: string }>).detail;
    importEvents.push(detail);
  };
  window.addEventListener(harness.ZOTERO_IMPORT_REQUEST_EVENT, onImportEvent);

  let currentDir = '';
  let api!: {
    handleDetectLocalZotero: () => Promise<void>;
    handleImportLocalZoteroToNativeLibrary: () => Promise<void>;
    handleReloadLocalZotero: () => Promise<void>;
    handleSelectLocalZoteroDir: () => Promise<void>;
  };

  const buildOptions = (zoteroLocalDataDir: string, syncImpl?: (dir: string, source?: string) => Promise<unknown>) => ({
    l: zhPicker,
    zoteroLocalDataDir,
    setZoteroLocalDataDir: (value: string) => {
      currentDir = value;
      dirUpdates.push(value);
    },
    setLibraryLoading: (value: boolean) => loadingHistory.push(value),
    setError: (value: string) => errors.push(value),
    setStatusMessage: (value: string) => statuses.push(value),
    syncNativeLibraryZoteroDir:
      syncImpl ??
      (async (dataDir: string, source?: string) => {
        syncCalls.push({ dataDir, source });
      }),
  });

  const mounted = mountHarness(harness.ZoteroSyncHarness, {
    options: buildOptions(''),
    onApi: (next) => {
      api = next;
    },
  });

  try {
    await mounted.render();

    // 1. Detect returns null -> reports not found, toggles loading cleanly.
    control.zoteroDetectResult = null;
    await act(async () => {
      await api.handleDetectLocalZotero();
    });
    assert.deepEqual(loadingHistory, [true, false]);
    assert.equal(syncCalls.length, 0);
    assert.ok(statuses.at(-1)?.includes('未找到 Zotero 本地目录'));

    // 2. Detect succeeds -> updates dir and syncs native library settings.
    control.zoteroDetectResult = 'C:/ZoteroData';
    await act(async () => {
      await api.handleDetectLocalZotero();
    });
    assert.equal(currentDir, 'C:/ZoteroData');
    assert.deepEqual(syncCalls.at(-1), { dataDir: 'C:/ZoteroData', source: 'reader-zotero-detect' });

    // 3. Detect throws -> surfaces error and still resets loading to false.
    loadingHistory.length = 0;
    control.zoteroDetectError = new Error('permission denied');
    await act(async () => {
      await api.handleDetectLocalZotero();
    });
    assert.deepEqual(loadingHistory, [true, false]);
    assert.equal(errors.at(-1), 'permission denied');
    assert.equal(statuses.at(-1), 'permission denied');
    control.zoteroDetectError = null;

    // 4. Select dir: cancelled then valid directory.
    control.zoteroSelectResult = null;
    await act(async () => {
      await api.handleSelectLocalZoteroDir();
    });
    assert.ok(statuses.at(-1)?.includes('未选择 Zotero 目录'));

    control.zoteroSelectResult = 'D:/MyZotero';
    await act(async () => {
      await api.handleSelectLocalZoteroDir();
    });
    assert.equal(currentDir, 'D:/MyZotero');
    assert.deepEqual(syncCalls.at(-1), { dataDir: 'D:/MyZotero', source: 'reader-zotero-select' });

    // 5. Reload with empty dir & null detect -> does not emit import event.
    control.zoteroDetectResult = null;
    await act(async () => {
      await api.handleReloadLocalZotero();
    });
    assert.equal(importEvents.length, 0);

    // 6. Reload & Import with configured dir -> trims dir, syncs, and emits ZOTERO_IMPORT_REQUEST_EVENT without re-detecting.
    control.zoteroDetectCalls = 0;
    await mounted.rerender({
      options: buildOptions('  D:/MyZotero  '),
      onApi: (next) => {
        api = next;
      },
    });

    await act(async () => {
      await api.handleReloadLocalZotero();
      await api.handleImportLocalZoteroToNativeLibrary();
    });
    assert.equal(control.zoteroDetectCalls, 0);
    assert.deepEqual(importEvents, [
      { dataDir: 'D:/MyZotero', source: 'reader-zotero-reload' },
      { dataDir: 'D:/MyZotero', source: 'reader-preferences' },
    ]);

    // 7. Import sync failure -> sets error and resets loading.
    loadingHistory.length = 0;
    await mounted.rerender({
      options: buildOptions('D:/MyZotero', async () => {
        throw new Error('sqlite locked');
      }),
      onApi: (next) => {
        api = next;
      },
    });
    await act(async () => {
      await api.handleImportLocalZoteroToNativeLibrary();
    });
    assert.deepEqual(loadingHistory, [true, false]);
    assert.equal(errors.at(-1), 'sqlite locked');

    // 8. External LIBRARY_SETTINGS_UPDATED_EVENT ignores 'reader*' sources and applies external updates.
    dirUpdates.length = 0;
    await act(async () => {
      harness.emitLibrarySettingsUpdated({ zoteroLocalDataDir: '  E:/IgnoredFromReader  ' }, 'reader-zotero-detect');
      harness.emitLibrarySettingsUpdated({ zoteroLocalDataDir: '  E:/SyncedFromLibrary  ' }, 'library-settings');
    });
    assert.deepEqual(dirUpdates, ['E:/SyncedFromLibrary']);
  } finally {
    window.removeEventListener(harness.ZOTERO_IMPORT_REQUEST_EVENT, onImportEvent);
    await mounted.unmount();
  }
});

function makeLibraryPaperRecord(
  id: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    title: `Library Paper ${id}`,
    authors: [{ name: 'Author One' }],
    year: '2026',
    ragEnabled: true,
    primaryAttachmentId: `att-${id}`,
    sourceRevision: 1,
    sourcePaused: false,
    attachments: [
      {
        id: `att-${id}`,
        paperId: id,
        kind: 'pdf',
        fileName: `${id}.pdf`,
        originalPath: `C:/fake-lib/${id}.pdf`,
        storedPath: `C:/fake-lib/${id}.pdf`,
        relativePath: `${id}.pdf`,
        mimeType: 'application/pdf',
        fileSize: 1024,
        contentHash: `hash-${id}`,
        createdAt: Date.now(),
        missing: false,
        availability: 'available',
      },
    ],
    ...overrides,
  };
}

test('useReaderLibraryBatchActions (R1-R6/S1/S5): scans full library with 0 open tabs, respects ragAutoIndexAfterParse, queues import events, cancels in-flight requestId, and retries transient errors after cooldown', async () => {
  resetControl();
  const harness = await loadHarness();
  control.useLibraryBackend = true;
  control.libraryPapers = [
    makeLibraryPaperRecord('lib-1'),
    makeLibraryPaperRecord('lib-2'),
  ];

  const statusEvents: Array<{ paperId: string; mineruParsed: boolean }> = [];
  const onMineruUpdated = (event: Event) => {
    statusEvents.push((event as CustomEvent<{ paperId: string; mineruParsed: boolean }>).detail);
  };
  window.addEventListener('paperquay:native-mineru-status-updated', onMineruUpdated);

  const errors: string[] = [];
  const statuses: string[] = [];
  const syncedKeys: string[] = [];
  let api!: UseReaderLibraryBatchActionsResult;

  const baseOptions = {
    // 0 open reader tabs -> allKnownItems is empty!
    allKnownItems: [] as WorkspaceItem[],
    configHydrated: true,
    embeddingApiKey: 'embed-key',
    findExistingMineruJson: async () => null,
    generateLibraryPreview: async () => 'generated' as const,
    itemParseStatusMap: {},
    l: zhPicker,
    mineruApiToken: 'mineru-token',
    saveLibraryMineruParseCache: async ({ item }: { item: WorkspaceItem }) => ({
      directory: `C:/cache/${item.itemKey}`,
      contentJsonPath: `C:/cache/${item.itemKey}/content_list_v2.json`,
      middleJsonPath: `C:/cache/${item.itemKey}/middle.json`,
    }),
    setError: (msg: string) => errors.push(msg),
    setPreferencesOpen: () => {},
    setStatusMessage: (msg: string) => statuses.push(msg),
    settings: makeRagSettings(harness.DEFAULT_SETTINGS, {
      ragAutoIndexAfterParse: false,
      autoMineruParse: false,
    }),
    summaryConfigured: true,
    syncLibraryParsedState: (item: WorkspaceItem) => {
      syncedKeys.push(item.itemKey);
      return { pages: [], blocks: [] };
    },
    autoRetryCooldownMs: 15,
  };

  const mounted = mountHarness(harness.BatchActionsHarness, {
    options: baseOptions,
    onApi: (next) => {
      api = next;
    },
  });

  try {
    await mounted.render();

    // 1. R1 + R5 + S5: Full library batch parse works with 0 open tabs, dispatches status events,
    //    and skips RAG indexing when settings.ragAutoIndexAfterParse === false.
    await act(async () => {
      await api.handleBatchMineruParse();
    });
    assert.deepEqual(syncedKeys, ['lib-1', 'lib-2']);
    assert.equal(statusEvents.length, 2);
    assert.deepEqual(
      statusEvents.map((e) => e.paperId),
      ['lib-1', 'lib-2'],
    );
    assert.equal(control.indexCalls.length, 0, 'must NOT index when ragAutoIndexAfterParse === false');
    assert.equal(control.toastSuccesses.length, 1);
    assert.equal(
      api.batchMineruProgress.succeeded
        + api.batchMineruProgress.skipped
        + api.batchMineruProgress.failed
        + (api.batchMineruProgress.cancelled ?? 0),
      api.batchMineruProgress.total,
    );

    // 2. R1 fresh DB verification + R5 shared lock:
    //    - Locked paper is skipped without duplicate submission;
    //    - Paper whose sourceRevision changed mid-parse is skipped before save/sync.
    syncedKeys.length = 0;
    control.mineruFallbackCalls.length = 0;
    assert.equal(harness.acquireMineruPaperLock('lib-1'), true);
    control.mineruFallbackHandler = async ({ documentKey }) => {
      if (documentKey === 'native-library:lib-2') {
        // Simulate attachment swap mid-parse
        control.libraryPapers[1] = makeLibraryPaperRecord('lib-2', { sourceRevision: 2 });
      }
      return {
        result: { contentJsonText: SAMPLE_MINERU_JSON, markdownText: '# Parsed' },
        jsonText: SAMPLE_MINERU_JSON,
        modelVersion: 'vlm',
        resolvedLanguage: 'en',
        usedOcr: false,
      };
    };
    try {
      await act(async () => {
        await api.handleBatchMineruParse({ paperIds: ['lib-1', 'lib-2'] });
      });
    } finally {
      harness.releaseMineruPaperLock('lib-1');
    }
    assert.deepEqual(control.mineruFallbackCalls, ['native-library:lib-2']);
    assert.deepEqual(syncedKeys, [], 'changed revision must not be synced/saved');
    assert.equal(api.batchMineruProgress.skipped, 2);
    assert.equal(api.batchMineruProgress.total, 2);

    // 3. R6 immediate cancellation sends cancelMineruCloudParse(requestId) and conserves total counts.
    control.libraryPapers = [
      makeLibraryPaperRecord('cancel-1'),
      makeLibraryPaperRecord('cancel-2'),
      makeLibraryPaperRecord('cancel-3'),
    ];
    control.cancelledRequestIds.length = 0;
    control.mineruFallbackRequestIds.length = 0;
    const cancelGate = createDeferred<{
      result: { contentJsonText: string; markdownText: string };
      jsonText: string;
      modelVersion: string;
      resolvedLanguage: string;
      usedOcr: boolean;
    }>();
    control.mineruFallbackHandler = async () => cancelGate.promise;

    let runningBatch!: Promise<void>;
    await act(async () => {
      runningBatch = api.handleBatchMineruParse();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(api.batchMineruRunning, true);
    assert.equal(control.mineruFallbackRequestIds.length, 1);

    await act(async () => {
      api.handleCancelBatchMineru();
    });
    assert.deepEqual(control.cancelledRequestIds, [control.mineruFallbackRequestIds[0]]);

    const abortErr = new Error('MinerU parse cancelled') as Error & { code: string };
    abortErr.name = 'AbortError';
    abortErr.code = 'MINERU_PARSE_CANCELLED';
    await act(async () => {
      cancelGate.reject(abortErr);
      await runningBatch;
    });
    assert.equal(api.batchMineruRunning, false);
    assert.equal(api.batchMineruProgress.failed, 0, 'cancelled request must not be recorded as failed');
    assert.equal(api.batchMineruProgress.cancelled, 3);
    assert.equal(api.batchMineruProgress.total, 3);

    // 4. R2 import event deduper + in-flight queue continuation + R5 transient cooldown retry.
    control.libraryPapers = [makeLibraryPaperRecord('auto-1')];
    control.mineruFallbackCalls.length = 0;
    let transientAttempts = 0;
    const auto1Gate = createDeferred<{
      result: { contentJsonText: string; markdownText: string };
      jsonText: string;
      modelVersion: string;
      resolvedLanguage: string;
      usedOcr: boolean;
    }>();

    control.mineruFallbackHandler = async ({ documentKey }) => {
      if (documentKey === 'native-library:auto-1') {
        return auto1Gate.promise;
      }
      if (documentKey === 'native-library:auto-2') {
        transientAttempts += 1;
        if (transientAttempts === 1) {
          throw new Error('HTTP 503 Service Unavailable');
        }
      }
      return {
        result: { contentJsonText: SAMPLE_MINERU_JSON, markdownText: '# Auto' },
        jsonText: SAMPLE_MINERU_JSON,
        modelVersion: 'vlm',
        resolvedLanguage: 'en',
        usedOcr: false,
      };
    };

    await mounted.rerender({
      options: {
        ...baseOptions,
        settings: makeRagSettings(harness.DEFAULT_SETTINGS, {
          ragAutoIndexAfterParse: true,
          autoMineruParse: true,
        }),
      },
      onApi: (next) => {
        api = next;
      },
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(api.batchMineruRunning, true);

    // While auto-1 is running, emit LIBRARY_PAPERS_IMPORTED_EVENT twice with the SAME eventId.
    control.libraryPapers = [
      makeLibraryPaperRecord('auto-1'),
      makeLibraryPaperRecord('auto-2'),
    ];
    await act(async () => {
      harness.emitLibraryPapersImported({
        paperIds: ['auto-2'],
        source: 'drop',
        eventId: 'evt-dup-1',
      });
      harness.emitLibraryPapersImported({
        paperIds: ['auto-2'],
        source: 'drop',
        eventId: 'evt-dup-1',
      });
    });

    // Finish auto-1 -> finally auto-continues with queued auto-2 (which fails transiently once).
    await act(async () => {
      auto1Gate.resolve({
        result: { contentJsonText: SAMPLE_MINERU_JSON, markdownText: '# Auto 1' },
        jsonText: SAMPLE_MINERU_JSON,
        modelVersion: 'vlm',
        resolvedLanguage: 'en',
        usedOcr: false,
      });
      await new Promise((r) => setTimeout(r, 30));
    });
    assert.equal(transientAttempts, 1, 'queued auto-2 must auto-continue after auto-1 finishes');
    assert.ok(control.indexCalls.some((c) => c.documentKey === 'auto-1'));

    // After transient cooldown (15ms) elapses, auto-2 can be retried and succeeds (not permanently locked out).
    await new Promise((r) => setTimeout(r, 25));
    await act(async () => {
      window.dispatchEvent(new CustomEvent(harness.EXTERNAL_LIBRARY_WRITE_EVENT));
      await new Promise((r) => setTimeout(r, 30));
    });
    assert.equal(transientAttempts, 2, 'transient network error must retry after cooldown');
  } finally {
    window.removeEventListener('paperquay:native-mineru-status-updated', onMineruUpdated);
    await mounted.unmount();
  }
});
