import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';
import { isolateRetainPdf } from './support/retainPdfIsolation.mjs';

await isolateRetainPdf();

const require = createRequire(import.meta.url);
const {
  RETAINPDF_MAX_ATTACH_ATTEMPTS,
  createRetainPdfIntegration,
  resolveRetainPdfDownloadPath,
} = require('../electron/backend/retainPdfIntegration.cjs');
const { versionConflictError } = require('../electron/shared/recordVersion.cjs');
const electronRuntime = require('../electron/shared/electronRuntime.cjs');

import {
  createTranslationCacheIdentity,
  deleteCachedDocumentTranslationBlocks,
  hasTranslationCacheClearedMarker,
  markTranslationCacheCleared,
  readTranslationCache,
  resetTranslationCacheSessionState,
  writeTranslationCache,
} from '../src/features/reader/readerTranslationCache.ts';
import { hashTranslationSourceText } from '../src/features/reader/translationSource.ts';
import { buildMineruTranslationCachePath } from '../src/utils/mineruCache.ts';

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
});
const browserGlobals = [
  'window',
  'document',
  'navigator',
  'Node',
  'Element',
  'HTMLElement',
  'Event',
  'CustomEvent',
  'MouseEvent',
];
const savedGlobals = new Map(
  [...browserGlobals, 'IS_REACT_ACT_ENVIRONMENT', '__p0CacheFiles', '__p0TranslationApi', '__p0SetOverrides', '__p0RetainPdfTest']
    .map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
);
for (const name of browserGlobals) {
  Object.defineProperty(globalThis, name, {
    value: dom.window[name],
    configurable: true,
    writable: true,
  });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

after(async () => {
  try {
    dom.window.close();
  } finally {
    for (const [name, descriptor] of savedGlobals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
    await stopEsbuild();
  }
});

const React = require('react');
const { act } = React;
const { createRoot } = require('react-dom/client');

const p0CacheFiles = new Map();
globalThis.__p0CacheFiles = p0CacheFiles;

const translationHarnessBundle = build({
  stdin: {
    contents: `
      import React from 'react';
      import { useDocumentTranslation } from './src/features/reader/useDocumentTranslation.ts';

      export function Harness({ item, blocks, settings, preset, initialOverrides = {} }) {
        const [overrides, setOverrides] = React.useState(initialOverrides);
        const getOverrideMarkdown = React.useCallback(
          (blockId) => overrides[blockId],
          [overrides],
        );
        const blockReparse = React.useMemo(
          () => ({
            overrides,
            storageReady: true,
            storageError: '',
            getOverrideMarkdown,
            saveOverride() {},
          }),
          [getOverrideMarkdown, overrides],
        );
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
          lRef: { current: (zh) => zh },
        });

        globalThis.__p0TranslationApi = api;
        globalThis.__p0SetOverrides = setOverrides;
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
      name: 'p0-translation-fixtures',
      setup(builder) {
        builder.onResolve({ filter: /services\/translation(?:\.ts)?$/ }, () => ({
          path: 'translation-fixture',
          namespace: 'p0-fixture',
        }));
        builder.onResolve({ filter: /services\/desktop(?:\.ts)?$/ }, () => ({
          path: 'desktop-fixture',
          namespace: 'p0-fixture',
        }));
        builder.onLoad({ filter: /.*/, namespace: 'p0-fixture' }, (args) => {
          if (args.path === 'translation-fixture') {
            return {
              loader: 'js',
              contents: `
                export async function translateBlocksOpenAICompatible(options) {
                  return options.blocks.map((block) => ({
                    blockId: block.blockId,
                    translatedText: '译文（' + block.text + '）',
                  }));
                }
                export async function translateTextOpenAICompatible() { return '划词译文'; }
                export async function translateBlocksMicrosoftFree(options) {
                  return translateBlocksOpenAICompatible(options);
                }
                export async function translateTextMicrosoftFree() { return '划词译文'; }
              `,
            };
          }
          return {
            loader: 'js',
            contents: `
              const store = () => globalThis.__p0CacheFiles;
              export async function readLocalTextFileIfExists(path) { return store().get(path) ?? null; }
              export async function readLocalTextFile(path) { return store().get(path) ?? ''; }
              export async function writeLocalTextFile(path, content) { store().set(path, content); }
              export async function deleteLocalTextFile(path) { return store().delete(path); }
              export async function listLocalDirectoryFiles(dir) {
                const prefix = dir.replace(/[\\\\/]+$/, '') + '/';
                return [...store().keys()].filter((k) => k.startsWith(prefix)).map((path) => ({ path }));
              }
              export async function getAppDefaultPaths() { return { mineruCacheDir: 'C:/p0-cache' }; }
            `,
          };
        });
      },
    },
  ],
});

const retainPdfPanelBundle = build({
  entryPoints: ['src/features/literature/components/RetainPdfTranslationPanel.tsx'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  jsx: 'automatic',
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/*'],
  write: false,
  logLevel: 'silent',
  plugins: [
    {
      name: 'p0-retainpdf-panel-mocks',
      setup(builder) {
        const mocks = {
          retainPdf: `
            export const RETAINPDF_TRANSLATION_EVENT = 'paperquay://retainpdf-translation';
            export const getRetainPdfStatus = () => globalThis.__p0RetainPdfTest.getStatus();
            export const getRetainPdfTranslation = (paperId) => globalThis.__p0RetainPdfTest.getTranslation(paperId);
            export const startRetainPdfTranslationOnce = (paperId) => globalThis.__p0RetainPdfTest.start(paperId);
            export const cancelRetainPdfTranslation = (paperId) => globalThis.__p0RetainPdfTest.cancel(paperId);
            export const getRetainPdfStageActions = () => Promise.resolve({ available: false, jobId: '', stages: [] });
            export const retryRetainPdfStage = (paperId, request) => globalThis.__p0RetainPdfTest.retryStage(paperId, request);
            export const downloadRetainPdfSideBySide = () => Promise.reject(new Error('unused'));
          `,
          event: `
            export async function listen(_name, handler) {
              globalThis.__p0RetainPdfTest.listeners.add(handler);
              return () => globalThis.__p0RetainPdfTest.listeners.delete(handler);
            }
          `,
          uiLanguage: `
            export const useLocaleText = () => (zh) => zh;
            export const useAppLocale = () => 'zh-CN';
          `,
          'lucide-react': `
            export const Languages = () => null;
          `,
        };
        builder.onResolve({ filter: /.*/ }, (args) => {
          const name = args.path.replace(/\.(?:tsx?|jsx?)$/, '').split('/').at(-1);
          return mocks[name] ? { path: name, namespace: 'p0-retainpdf-mock' } : undefined;
        });
        builder.onLoad({ filter: /.*/, namespace: 'p0-retainpdf-mock' }, (args) => ({
          contents: mocks[args.path],
          loader: 'js',
        }));
      },
    },
  ],
});

const retainPdfServiceBundle = build({
  entryPoints: ['src/services/retainPdf.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
  logLevel: 'silent',
  plugins: [
    {
      name: 'p0-retainpdf-service-mocks',
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, (args) => {
          const name = args.path.replace(/\.(?:tsx?|jsx?)$/, '').split('/').at(-1);
          if (name === 'core' || name === 'event') {
            return { path: name, namespace: 'p0-retainpdf-service-mock' };
          }
          return undefined;
        });
        builder.onLoad({ filter: /.*/, namespace: 'p0-retainpdf-service-mock' }, (args) => ({
          contents: args.path === 'core'
            ? 'export const invoke = (cmd, payload) => globalThis.__p0RetainPdfInvoke(cmd, payload);'
            : 'export async function listen(_name, handler) { globalThis.__p0RetainPdfServiceListeners.add(handler); return () => globalThis.__p0RetainPdfServiceListeners.delete(handler); }',
          loader: 'js',
        }));
      },
    },
  ],
});

async function loadRetainPdfService(): Promise<any> {
  const bundled = await retainPdfServiceBundle;
  const mod: { exports: any } = { exports: {} };
  new Function('module', 'exports', 'require', bundled.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}

async function loadTranslationHarness(): Promise<any> {
  const bundled = await translationHarnessBundle;
  const mod: { exports: any } = { exports: {} };
  new Function('module', 'exports', 'require', bundled.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports.Harness;
}

async function loadRetainPdfPanel(): Promise<any> {
  const bundled = await retainPdfPanelBundle;
  const mod: { exports: any } = { exports: {} };
  new Function('module', 'exports', 'require', bundled.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports.default;
}

async function waitForAct(predicate, label = 'condition', timeoutMs = 4000) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) {
      assert.fail(`Timed out waiting for ${label}`);
    }
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function sendJson(response, payload, statusCode = 200) {
  response.writeHead(statusCode, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(payload));
}

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

// ── C-P0-1: Translation cache explicit per-block deletion & reopen verification ──

test('C-P0-1: deleteCachedDocumentTranslationBlocks prunes primary/legacy/fallback files and baseline without resurrecting pruned blocks', async () => {
  resetTranslationCacheSessionState();
  const files = new Map();
  const store = {
    readText: async (filePath) => files.get(filePath) ?? null,
    writeText: async (filePath, content) => { files.set(filePath, content); },
    deleteText: async (filePath) => files.delete(filePath),
    listFiles: async (dir) => {
      const prefix = `${dir.replace(/[\\/]+$/, '')}/`;
      return [...files.keys()].filter((k) => k.startsWith(prefix));
    },
  };
  const item = {
    itemKey: 'p0-cache-prune',
    title: 'Prune Test',
    creators: 'Author',
    year: '2026',
    itemType: 'journalArticle',
    source: 'native-library' as const,
    workspaceId: 'native-library:p0-cache-prune',
    groupKey: 'native-library:p0-cache-prune',
    sourceRevision: 2,
  };
  const identity = createTranslationCacheIdentity('https://api.example.test/v1', 'model-x', 'English');
  const primaryPath = buildMineruTranslationCachePath('C:/p0-primary', item, 'Chinese', identity);
  const legacyPath = buildMineruTranslationCachePath('C:/p0-primary', item, 'Chinese', null);
  const fallbackPath = buildMineruTranslationCachePath('C:/p0-fallback', item, 'Chinese', identity);

  await writeTranslationCache({
    item,
    mineruCacheDir: 'C:/p0-primary',
    sourceLanguage: 'English',
    targetLanguage: 'Chinese',
    identity,
    translations: { b1: '译文1', b2: '译文2' },
    sourceHashes: { b1: 'h1', b2: 'h2' },
    resolveFallbackRoot: async () => 'C:/p0-fallback',
    ...store,
  });
  // Seed legacy & fallback files containing the stale block b1 as well.
  files.set(legacyPath, JSON.stringify({
    version: 1,
    sourceLanguage: 'English',
    targetLanguage: 'Chinese',
    translatedAt: '2026-11-20T00:00:00.000Z',
    translations: { b1: '旧版译文1' },
  }));
  files.set(fallbackPath, JSON.stringify({
    version: 2,
    sourceLanguage: 'English',
    targetLanguage: 'Chinese',
    translatedAt: '2026-11-20T00:00:00.000Z',
    translations: { b1: '备选译文1', b2: '译文2' },
    sourceHashes: { b1: 'h1', b2: 'h2' },
  }));

  const pruneResult = await deleteCachedDocumentTranslationBlocks({
    item,
    mineruCacheDir: 'C:/p0-primary',
    targetLanguage: 'Chinese',
    blockIds: ['b1'],
    identity,
    resolveFallbackRoot: async () => 'C:/p0-fallback',
    ...store,
  });
  assert.deepEqual(pruneResult.failed, []);
  assert.ok(pruneResult.updatedPaths.includes(primaryPath));
  assert.ok(pruneResult.updatedPaths.includes(fallbackPath));
  assert.ok(pruneResult.deletedPaths.includes(legacyPath), 'empty legacy cache should be deleted');
  assert.equal(files.has(legacyPath), false);

  // Subsequent write must NOT resurrect b1 from in-memory baseline!
  await writeTranslationCache({
    item,
    mineruCacheDir: 'C:/p0-primary',
    sourceLanguage: 'English',
    targetLanguage: 'Chinese',
    identity,
    translations: { b3: '译文3' },
    sourceHashes: { b3: 'h3' },
    resolveFallbackRoot: async () => 'C:/p0-fallback',
    ...store,
  });

  const reread = await readTranslationCache({
    item,
    mineruCacheDir: 'C:/p0-primary',
    targetLanguage: 'Chinese',
    identity,
    resolveFallbackRoot: async () => 'C:/p0-fallback',
    readText: store.readText,
  });
  assert.ok(reread);
  assert.deepEqual(reread.translations, { b2: '译文2', b3: '译文3' });
  assert.equal('b1' in reread.translations, false);

  // Pruning remaining blocks deletes the file completely.
  await deleteCachedDocumentTranslationBlocks({
    item,
    mineruCacheDir: 'C:/p0-primary',
    targetLanguage: 'Chinese',
    blockIds: ['b2', 'b3'],
    identity,
    resolveFallbackRoot: async () => 'C:/p0-fallback',
    ...store,
  });
  assert.equal(files.has(primaryPath), false);
  assert.equal(files.has(fallbackPath), false);

  // Clearing session keeps cleared marker intact even if prune is called.
  markTranslationCacheCleared(item, 'Chinese');
  await deleteCachedDocumentTranslationBlocks({
    item,
    mineruCacheDir: 'C:/p0-primary',
    targetLanguage: 'Chinese',
    blockIds: ['b1'],
    identity,
    resolveFallbackRoot: async () => '',
    ...store,
  });
  assert.equal(hasTranslationCacheClearedMarker(item, 'Chinese'), true);
});

test('C-P0-1: edit block -> translate & persist -> restore block -> reopen does NOT resurrect stale edited translation', async (t) => {
  resetTranslationCacheSessionState();
  p0CacheFiles.clear();
  const Harness = await loadTranslationHarness();

  const item = {
    itemKey: 'p0-reopen-restore',
    title: 'Restore Reopen Paper',
    creators: 'Author',
    year: '2026',
    itemType: 'journalArticle',
    source: 'native-library' as const,
    workspaceId: 'native-library:p0-reopen-restore',
    groupKey: 'native-library:p0-reopen-restore',
  };
  const blocks = [
    { blockId: 'b1', pageIndex: 0, blockIndex: 0, type: 'text', content: 'Original text 1' },
    { blockId: 'b2', pageIndex: 0, blockIndex: 1, type: 'text', content: 'Original text 2' },
  ];
  const preset = {
    id: 'preset-1',
    label: 'Preset',
    baseUrl: 'https://api.example.test/v1',
    apiKey: 'test-key',
    model: 'model-a',
    apiMode: 'chat',
  };
  const settings = {
    mineruCacheDir: 'C:/p0-cache',
    translationBatchSize: 2,
    translationConcurrency: 1,
    translationRequestsPerMinute: 0,
    translationSourceLanguage: 'English',
    translationTargetLanguage: 'Chinese',
    modelRuntimeConfigs: {},
  };

  const container = document.createElement('div');
  document.body.appendChild(container);
  let root = createRoot(container);
  t.after(async () => {
    try {
      await act(async () => root.unmount());
    } finally {
      container.remove();
      p0CacheFiles.clear();
    }
  });

  // 1) Mount, edit b1, translate both b1 (edited) and b2 (original).
  await act(async () => {
    root.render(React.createElement(Harness, {
      item,
      blocks,
      settings,
      preset,
      initialOverrides: { b1: 'Edited text 1' },
    }));
  });
  await act(async () => {
    await globalThis.__p0TranslationApi.handleTranslateDocument();
  });
  await waitForAct(
    () => globalThis.__p0TranslationApi.blockTranslations.b1 === '译文（Edited text 1）'
      && globalThis.__p0TranslationApi.blockTranslations.b2 === '译文（Original text 2）',
    'edited translation persisted',
  );

  // 2) Restore b1 (remove custom edit override).
  await act(async () => {
    globalThis.__p0SetOverrides({});
  });
  await waitForAct(
    () => !('b1' in globalThis.__p0TranslationApi.blockTranslations)
      && globalThis.__p0TranslationApi.blockTranslations.b2 === '译文（Original text 2）',
    'b1 invalidated after restoreBlock',
  );

  // 3) Unmount and reopen the document cleanly.
  await act(async () => {
    root.unmount();
  });
  root = createRoot(container);
  await act(async () => {
    root.render(React.createElement(Harness, {
      item,
      blocks,
      settings,
      preset,
      initialOverrides: {},
    }));
  });

  await waitForAct(
    () => globalThis.__p0TranslationApi.blockTranslations.b2 === '译文（Original text 2）',
    'b2 restored on reopen',
  );
  // Wait a few ticks to verify b1 does NOT resurrect.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 40));
  });
  assert.equal(globalThis.__p0TranslationApi.blockTranslations.b1, undefined, 'restored stale edited block must NOT resurrect on reopen');
  assert.equal(globalThis.__p0TranslationApi.blockTranslations.b2, '译文（Original text 2）');
});

test('C-P0-1: reopen idle full-hash verification removes unpruned stale blocks, preserves legacy hashless blocks, and never deletes freshly translated blocks', async (t) => {
  resetTranslationCacheSessionState();
  p0CacheFiles.clear();
  const Harness = await loadTranslationHarness();

  const item = {
    itemKey: 'p0-idle-verify',
    title: 'Idle Verify Paper',
    creators: 'Author',
    year: '2026',
    itemType: 'journalArticle',
    source: 'native-library' as const,
    workspaceId: 'native-library:p0-idle-verify',
    groupKey: 'native-library:p0-idle-verify',
  };
  const blocks = [
    { blockId: 'stale-edited', pageIndex: 0, blockIndex: 0, type: 'text', content: 'Original text A' },
    { blockId: 'legacy-hashless', pageIndex: 0, blockIndex: 1, type: 'text', content: 'Original text B' },
    { blockId: 'fresh-retranslated', pageIndex: 0, blockIndex: 2, type: 'text', content: 'Original text C' },
  ];
  const preset = {
    id: 'preset-1',
    label: 'Preset',
    baseUrl: 'https://api.example.test/v1',
    apiKey: 'test-key',
    model: 'model-a',
    apiMode: 'chat',
  };
  const settings = {
    mineruCacheDir: 'C:/p0-cache',
    translationBatchSize: 1,
    translationConcurrency: 1,
    translationRequestsPerMinute: 0,
    translationSourceLanguage: 'English',
    translationTargetLanguage: 'Chinese',
    modelRuntimeConfigs: {},
  };
  const identity = createTranslationCacheIdentity(preset.baseUrl, preset.model, 'English');
  const cachePath = buildMineruTranslationCachePath('C:/p0-cache', item, 'Chinese', identity);

  // Pre-seed disk cache as if an unpruned stale edited block survived before reopen.
  p0CacheFiles.set(cachePath, JSON.stringify({
    version: 2,
    sourceLanguage: 'English',
    targetLanguage: 'Chinese',
    translatedAt: '2026-11-20T00:00:00.000Z',
    translations: {
      'stale-edited': '过期的编辑译文',
      'legacy-hashless': '旧版无指纹译文',
      'fresh-retranslated': '即将被重译的旧译文',
    },
    sourceHashes: {
      'stale-edited': hashTranslationSourceText('Edited text A before restore'),
      'fresh-retranslated': hashTranslationSourceText('Edited text C before restore'),
    },
  }));

  // Hold idle verification callback so we can interleave a fresh retranslation before it runs.
  const pendingIdleCallbacks = [];
  const origRIC = window.requestIdleCallback;
  const origCIC = window.cancelIdleCallback;
  window.requestIdleCallback = (cb) => {
    pendingIdleCallbacks.push(cb);
    return pendingIdleCallbacks.length;
  };
  window.cancelIdleCallback = () => {};

  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  t.after(async () => {
    window.requestIdleCallback = origRIC;
    window.cancelIdleCallback = origCIC;
    try {
      await act(async () => root.unmount());
    } finally {
      container.remove();
      p0CacheFiles.clear();
    }
  });

  await act(async () => {
    root.render(React.createElement(Harness, { item, blocks, settings, preset, initialOverrides: {} }));
  });
  await waitForAct(
    () => globalThis.__p0TranslationApi.blockTranslations['legacy-hashless'] === '旧版无指纹译文'
      && pendingIdleCallbacks.length > 0,
    'fast first-paint restore and idle verification scheduled',
  );

  // User freshly retranslates 'fresh-retranslated' while idle verification is still queued!
  await act(async () => {
    await globalThis.__p0TranslationApi.handleRetranslateBlock(blocks[2]);
  });
  assert.equal(
    globalThis.__p0TranslationApi.blockTranslations['fresh-retranslated'],
    '译文（Original text C）',
  );

  // Now run the queued idle verification pass.
  await act(async () => {
    while (pendingIdleCallbacks.length > 0) {
      const cb = pendingIdleCallbacks.shift();
      cb({ didTimeout: false, timeRemaining: () => 50 });
    }
  });

  await waitForAct(
    () => !('stale-edited' in globalThis.__p0TranslationApi.blockTranslations),
    'idle verifier prunes stale-edited',
  );
  assert.equal(
    globalThis.__p0TranslationApi.blockTranslations['legacy-hashless'],
    '旧版无指纹译文',
    'legacy hashless translation must survive',
  );
  assert.equal(
    globalThis.__p0TranslationApi.blockTranslations['fresh-retranslated'],
    '译文（Original text C）',
    'freshly translated block produced while idle verification was pending must NOT be deleted',
  );

  // Verify stale-edited was also pruned on disk!
  await waitForAct(() => {
    const saved = JSON.parse(p0CacheFiles.get(cachePath) ?? '{}');
    return !('stale-edited' in (saved.translations ?? {}));
  }, 'stale-edited pruned from disk cache');
});

// ── C-P0-2 & C-P2-7: RetainPDF Concurrency Safety & Optimistic Conflict Retry ──

test('C-P0-2: in-place retry of same jobId uses run-scoped temp download paths so old canceled run never deletes new run PDF or broadcasts stale events', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paperquay-p0-retainpdf-race-'));
  const dataDir = path.join(root, 'data');
  await fs.mkdir(dataDir);
  const sourcePath = path.join(root, 'source.pdf');
  const pdfBytesRun1 = Buffer.from(`%PDF-1.4\n${'run1-old '.repeat(260)}\n%%EOF\n`);
  const pdfBytesRun2 = Buffer.from(`%PDF-1.4\n${'run2-new '.repeat(260)}\n%%EOF\n`);
  await fs.writeFile(sourcePath, `%PDF-1.4\n${'source '.repeat(220)}\n%%EOF\n`);

  const paper = {
    id: 'p-race',
    title: 'Race Paper',
    authors: [{ name: 'Author' }],
    year: '2026',
    updatedAt: 1,
    sourceRevision: 0,
    attachments: [{ id: 'orig-1', kind: 'pdf', storedPath: sourcePath, fileName: 'source.pdf', missing: false }],
  };
  await fs.writeFile(path.join(dataDir, '.retainpdf-jobs.json'), JSON.stringify({
    version: 1,
    jobs: [{
      paperId: 'p-race',
      paperTitle: paper.title,
      jobId: 'same-job-id',
      status: 'failed',
      stage: 'render',
      stageDetail: 'failed',
      progress: null,
      error: 'render failed',
      createdAt: Date.now() - 1000,
      updatedAt: Date.now() - 1000,
      attachmentId: '',
      pageCountMismatch: null,
      cancelRequested: false,
      attachAttempts: 0,
    }],
  }));

  let pdfRequests = 0;
  const run1DownloadStarted = deferred();
  const run1DownloadRelease = deferred();
  const run2AttachStarted = deferred();
  const run2AttachRelease = deferred();

  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname === '/health') return sendJson(response, { code: 0, data: { status: 'up' } });
    if (url.pathname === '/api/v1/capabilities') return sendJson(response, { code: 0, data: {} });
    if (url.pathname === '/api/v1/jobs/same-job-id/retry-stage' && request.method === 'POST') {
      await readBody(request);
      return sendJson(response, { code: 0, data: { job_id: 'same-job-id', status: 'queued' } });
    }
    if (url.pathname === '/api/v1/jobs/same-job-id/cancel' && request.method === 'POST') {
      return sendJson(response, { code: 0, data: { status: 'canceled' } });
    }
    if (url.pathname === '/api/v1/jobs/same-job-id' && request.method === 'GET') {
      return sendJson(response, { code: 0, data: { job_id: 'same-job-id', status: 'succeeded' } });
    }
    if (url.pathname === '/api/v1/jobs/same-job-id/pdf' && request.method === 'GET') {
      pdfRequests += 1;
      if (pdfRequests === 1) {
        run1DownloadStarted.resolve();
        await run1DownloadRelease.promise;
        response.writeHead(200, { 'Content-Type': 'application/pdf' });
        response.end(pdfBytesRun1);
        return;
      }
      response.writeHead(200, { 'Content-Type': 'application/pdf' });
      response.end(pdfBytesRun2);
      return;
    }
    response.writeHead(404);
    response.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const apiBase = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  const previousApiBase = process.env.RETAINPDF_API_BASE;
  process.env.RETAINPDF_API_BASE = apiBase;

  // Capture every broadcast event to assert no stale events from Run 1 leak after Run 2 starts.
  const broadcastedEvents = [];
  const origGetElectron = electronRuntime.getElectronModule;
  electronRuntime.getElectronModule = () => ({
    BrowserWindow: {
      getAllWindows: () => [{
        isDestroyed: () => false,
        webContents: {
          send: (_channel, _eventName, payload) => {
            broadcastedEvents.push(payload);
          },
        },
      }],
    },
  });

  const settings = {
    storageDir: path.join(root, 'storage'),
    translatedPdfDir: path.join(root, 'translated'),
    fileNamingRule: '{author}_{year}_{title}',
  };
  let applyCalls = 0;
  const store = {
    getPaper: (paperId) => (paperId === 'p-race' ? structuredClone(paper) : null),
    loadSettings: () => settings,
    applyPaperChange({ paperId, expectedUpdatedAt, change }) {
      assert.equal(paperId, 'p-race');
      assert.equal(expectedUpdatedAt, paper.updatedAt);
      applyCalls += 1;
      change(paper);
      paper.updatedAt += 1;
    },
    findAttachmentsByStoredPath: () => [],
  };

  const integration = createRetainPdfIntegration({
    store,
    appPaths: { dataDir },
    detectFn: async () => ({ running: true, apiBase, executablePath: 'mock.exe', capabilities: {} }),
    ensureFn: async () => ({ running: true, apiBase, executablePath: 'mock.exe', capabilities: {} }),
    polling: { intervalMs: 1, delay: async () => {} },
  });

  t.after(async () => {
    if (previousApiBase === undefined) delete process.env.RETAINPDF_API_BASE;
    else process.env.RETAINPDF_API_BASE = previousApiBase;
    electronRuntime.getElectronModule = origGetElectron;
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  // Start Run 1 (in-place render retry on 'same-job-id').
  const run1 = await integration.retainpdf_retry_stage({
    paperId: 'p-race',
    stage: 'render',
    createNewJob: false,
  });
  assert.ok(run1.runToken);
  await run1DownloadStarted.promise;

  // Cancel Run 1 while Run 1's download is in flight, then immediately start Run 2 on the SAME jobId!
  await integration.retainpdf_cancel_translation({ paperId: 'p-race' });
  const eventsBeforeRun2 = broadcastedEvents.length;

  const run2 = await integration.retainpdf_retry_stage({
    paperId: 'p-race',
    stage: 'render',
    createNewJob: false,
  });
  assert.ok(run2.runToken);
  assert.notEqual(run2.runToken, run1.runToken, 'retryStage must allocate a fresh runToken');

  // Verify run-scoped download paths are distinct even for identical jobId.
  const dlDir = path.join(dataDir, '.retainpdf-downloads');
  assert.notEqual(
    resolveRetainPdfDownloadPath(dlDir, 'same-job-id', '', run1.runToken),
    resolveRetainPdfDownloadPath(dlDir, 'same-job-id', '', run2.runToken),
  );

  // Release Run 1's stale response right while Run 2 is running/attaching.
  run1DownloadRelease.resolve();
  run2AttachStarted.resolve();
  run2AttachRelease.resolve();

  let finalJob = null;
  for (let i = 0; i < 200; i += 1) {
    finalJob = await integration.retainpdf_get_translation({ paperId: 'p-race' });
    if (finalJob?.status === 'attached' || finalJob?.status === 'failed') break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(finalJob?.status, 'attached', finalJob?.error || 'Run 2 must attach cleanly');
  assert.equal(finalJob.runToken, run2.runToken);
  assert.equal(applyCalls, 1, 'only Run 2 should mutate paper attachments');

  const attached = paper.attachments.find((item) => item.kind === 'translated-pdf');
  assert.ok(attached);
  assert.equal(await fs.readFile(attached.storedPath, 'utf8'), pdfBytesRun2.toString('utf8'));

  // Assert zero events from Run 1 were broadcast after Run 2 started!
  const eventsAfterRun2 = broadcastedEvents.slice(eventsBeforeRun2);
  const leakedRun1Events = eventsAfterRun2.filter((evt) => evt?.job?.runToken === run1.runToken);
  assert.deepEqual(leakedRun1Events, [], 'stale Run 1 must not broadcast events after Run 2 starts');
});

test('C-P2-7: attachDownloadedPdf retries up to RETAINPDF_MAX_ATTACH_ATTEMPTS on PAPER_CONFLICT, re-reading latest paper and succeeding', async (t) => {
  assert.equal(RETAINPDF_MAX_ATTACH_ATTEMPTS, 3);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paperquay-p2-7-conflict-ok-'));
  const dataDir = path.join(root, 'data');
  await fs.mkdir(dataDir);
  const sourcePath = path.join(root, 'source.pdf');
  const pdfBytes = Buffer.from(`%PDF-1.4\n${'conflict-ok '.repeat(260)}\n%%EOF\n`);
  await fs.writeFile(sourcePath, pdfBytes);

  const paper = {
    id: 'p-conflict',
    title: 'Conflict Paper',
    authors: [{ name: 'Author' }],
    year: '2026',
    updatedAt: 10,
    sourceRevision: 0,
    attachments: [{ id: 'orig-1', kind: 'pdf', storedPath: sourcePath, fileName: 'source.pdf', missing: false }],
  };
  await fs.writeFile(path.join(dataDir, '.retainpdf-jobs.json'), JSON.stringify({
    version: 1,
    jobs: [{
      paperId: 'p-conflict',
      paperTitle: paper.title,
      jobId: 'job-conflict-ok',
      status: 'failed',
      stage: 'render',
      stageDetail: '',
      progress: null,
      error: 'prior',
      createdAt: Date.now() - 500,
      updatedAt: Date.now() - 500,
      attachmentId: '',
      pageCountMismatch: null,
      cancelRequested: false,
      attachAttempts: 0,
    }],
  }));

  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname === '/health') return sendJson(response, { code: 0, data: { status: 'up' } });
    if (url.pathname === '/api/v1/capabilities') return sendJson(response, { code: 0, data: {} });
    if (url.pathname.endsWith('/retry-stage')) {
      await readBody(request);
      return sendJson(response, { code: 0, data: { job_id: 'job-conflict-ok', status: 'queued' } });
    }
    if (url.pathname === '/api/v1/jobs/job-conflict-ok') {
      return sendJson(response, { code: 0, data: { job_id: 'job-conflict-ok', status: 'succeeded' } });
    }
    if (url.pathname === '/api/v1/jobs/job-conflict-ok/pdf') {
      response.writeHead(200, { 'Content-Type': 'application/pdf' });
      response.end(pdfBytes);
      return;
    }
    response.writeHead(404);
    response.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const apiBase = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  const previousApiBase = process.env.RETAINPDF_API_BASE;
  process.env.RETAINPDF_API_BASE = apiBase;

  const settings = {
    storageDir: path.join(root, 'storage'),
    translatedPdfDir: path.join(root, 'translated'),
    fileNamingRule: '{author}_{year}_{title}',
  };
  let attempts = 0;
  const seenExpectedVersions = [];
  const store = {
    getPaper: (paperId) => (paperId === 'p-conflict' ? structuredClone(paper) : null),
    loadSettings: () => settings,
    applyPaperChange({ paperId, expectedUpdatedAt, change }) {
      attempts += 1;
      seenExpectedVersions.push(expectedUpdatedAt);
      if (attempts < 3) {
        // Simulate concurrent metadata update bumping updatedAt before persist!
        paper.updatedAt += 1;
        throw versionConflictError('paper', paperId, expectedUpdatedAt, paper.updatedAt);
      }
      assert.equal(expectedUpdatedAt, paper.updatedAt);
      change(paper);
      paper.updatedAt += 1;
    },
    findAttachmentsByStoredPath: () => [],
  };

  const integration = createRetainPdfIntegration({
    store,
    appPaths: { dataDir },
    detectFn: async () => ({ running: true, apiBase, executablePath: 'mock.exe', capabilities: {} }),
    ensureFn: async () => ({ running: true, apiBase, executablePath: 'mock.exe', capabilities: {} }),
    polling: { intervalMs: 1, attachRetryDelays: [5, 5], delay: async () => {} },
  });

  t.after(async () => {
    if (previousApiBase === undefined) delete process.env.RETAINPDF_API_BASE;
    else process.env.RETAINPDF_API_BASE = previousApiBase;
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  await integration.retainpdf_retry_stage({
    paperId: 'p-conflict',
    stage: 'render',
    createNewJob: false,
  });

  let finalJob = null;
  for (let i = 0; i < 200; i += 1) {
    finalJob = await integration.retainpdf_get_translation({ paperId: 'p-conflict' });
    if (finalJob?.status === 'attached' || finalJob?.status === 'failed') break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(finalJob?.status, 'attached', finalJob?.error || 'expected attach retry to succeed on attempt 3');
  assert.equal(attempts, 3);
  assert.deepEqual(seenExpectedVersions, [10, 11, 12], 'each retry must re-read the latest paper.updatedAt');

  const downloadEntries = await fs.readdir(path.join(dataDir, '.retainpdf-downloads')).catch(() => []);
  assert.deepEqual(downloadEntries, [], 'temp download file must be cleaned up after attach');
});

test('C-P2-7: exhausted PAPER_CONFLICT or source change during attach retry fails cleanly and removes orphaned temp download file', async (t) => {
  for (const mode of ['exhausted-conflict', 'source-changed']) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), `paperquay-p2-7-${mode}-`));
    const dataDir = path.join(root, 'data');
    await fs.mkdir(dataDir);
    const sourcePath = path.join(root, 'source.pdf');
    const pdfBytes = Buffer.from(`%PDF-1.4\n${mode.repeat(260)}\n%%EOF\n`);
    await fs.writeFile(sourcePath, pdfBytes);

    const paper = {
      id: 'p-fail',
      title: 'Fail Paper',
      authors: [{ name: 'Author' }],
      year: '2026',
      updatedAt: 1,
      sourceRevision: 0,
      attachments: [{ id: 'orig-1', kind: 'pdf', storedPath: sourcePath, fileName: 'source.pdf', missing: false }],
    };
    await fs.writeFile(path.join(dataDir, '.retainpdf-jobs.json'), JSON.stringify({
      version: 1,
      jobs: [{
        paperId: 'p-fail',
        paperTitle: paper.title,
        jobId: 'job-fail',
        status: 'failed',
        stage: 'render',
        stageDetail: '',
        progress: null,
        error: 'prior',
        createdAt: Date.now() - 500,
        updatedAt: Date.now() - 500,
        attachmentId: '',
        pageCountMismatch: null,
        cancelRequested: false,
        attachAttempts: 0,
      }],
    }));

    const server = http.createServer(async (request, response) => {
      const url = new URL(request.url, 'http://127.0.0.1');
      if (url.pathname === '/health') return sendJson(response, { code: 0, data: { status: 'up' } });
      if (url.pathname === '/api/v1/capabilities') return sendJson(response, { code: 0, data: {} });
      if (url.pathname.endsWith('/retry-stage')) {
        await readBody(request);
        return sendJson(response, { code: 0, data: { job_id: 'job-fail', status: 'queued' } });
      }
      if (url.pathname === '/api/v1/jobs/job-fail') {
        return sendJson(response, { code: 0, data: { job_id: 'job-fail', status: 'succeeded' } });
      }
      if (url.pathname === '/api/v1/jobs/job-fail/pdf') {
        response.writeHead(200, { 'Content-Type': 'application/pdf' });
        response.end(pdfBytes);
        return;
      }
      response.writeHead(404);
      response.end('{}');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
    const apiBase = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
    const previousApiBase = process.env.RETAINPDF_API_BASE;
    process.env.RETAINPDF_API_BASE = apiBase;

    let attempts = 0;
    const store = {
      getPaper: (paperId) => (paperId === 'p-fail' ? structuredClone(paper) : null),
      loadSettings: () => ({
        storageDir: path.join(root, 'storage'),
        translatedPdfDir: path.join(root, 'translated'),
        fileNamingRule: '{author}_{year}_{title}',
      }),
      applyPaperChange({ paperId, expectedUpdatedAt }) {
        attempts += 1;
        paper.updatedAt += 1;
        if (mode === 'source-changed') {
          paper.sourceRevision += 1;
        }
        throw versionConflictError('paper', paperId, expectedUpdatedAt, paper.updatedAt);
      },
      findAttachmentsByStoredPath: () => [],
    };

    const integration = createRetainPdfIntegration({
      store,
      appPaths: { dataDir },
      detectFn: async () => ({ running: true, apiBase, executablePath: 'mock.exe', capabilities: {} }),
      ensureFn: async () => ({ running: true, apiBase, executablePath: 'mock.exe', capabilities: {} }),
      polling: { intervalMs: 1, attachRetryDelays: [1, 1], delay: async () => {} },
    });

    t.after(async () => {
      if (previousApiBase === undefined) delete process.env.RETAINPDF_API_BASE;
      else process.env.RETAINPDF_API_BASE = previousApiBase;
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    await integration.retainpdf_retry_stage({
      paperId: 'p-fail',
      stage: 'render',
      createNewJob: false,
    });

    let finalJob = null;
    for (let i = 0; i < 200; i += 1) {
      finalJob = await integration.retainpdf_get_translation({ paperId: 'p-fail' });
      if (finalJob?.status === 'attached' || finalJob?.status === 'failed') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(finalJob?.status, 'failed');
    if (mode === 'exhausted-conflict') {
      assert.equal(attempts, RETAINPDF_MAX_ATTACH_ATTEMPTS);
      assert.match(finalJob.error, /PAPER_CONFLICT/);
    } else {
      assert.equal(attempts, 1, 'source change on re-read must fail before second applyPaperChange');
      assert.match(finalJob.error, /PDF_SOURCE_CHANGED/);
    }
    const remainingFiles = await fs.readdir(path.join(dataDir, '.retainpdf-downloads')).catch(() => []);
    assert.deepEqual(remainingFiles, [], `${mode}: orphaned temp download file must be removed on terminal failure`);
  }
});

test('C-P0-2: renderer event matching (retainPdf.ts & RetainPdfTranslationPanel.tsx) rejects late events from older runToken/jobId', async (t) => {
  const { shouldAcceptRetainPdfJobEvent } = await loadRetainPdfService();
  const baseJob = (overrides: Record<string, unknown> = {}) => ({
    paperId: 'paper-1',
    paperTitle: 'Paper One',
    jobId: 'job-1',
    runToken: 'run-2',
    status: 'running',
    stage: 'translation',
    stageDetail: '',
    progress: { current: 4, total: 10, percent: 40 },
    error: '',
    createdAt: 2000,
    updatedAt: 2100,
    attachmentId: '',
    pageCountMismatch: null,
    ...overrides,
  });

  // Pure helper assertions:
  assert.equal(shouldAcceptRetainPdfJobEvent(baseJob(), baseJob({ progress: { current: 5, total: 10, percent: 50 } })), true);
  assert.equal(shouldAcceptRetainPdfJobEvent(baseJob(), baseJob({ runToken: 'run-1', status: 'canceled', createdAt: 1000 })), false);
  assert.equal(shouldAcceptRetainPdfJobEvent(baseJob(), baseJob({ runToken: 'run-1', status: 'failed', createdAt: 2000 })), false);
  assert.equal(shouldAcceptRetainPdfJobEvent(baseJob({ runToken: undefined, jobId: 'job-2' }), baseJob({ runToken: undefined, jobId: 'job-1', status: 'failed', createdAt: 2000 })), false);
  assert.equal(shouldAcceptRetainPdfJobEvent(baseJob({ status: 'attached', createdAt: 2000 }), baseJob({ runToken: 'run-3', status: 'starting', createdAt: 2500 })), true);
  assert.equal(shouldAcceptRetainPdfJobEvent(baseJob({ status: 'attached', createdAt: 2000 }), baseJob({ runToken: 'run-1', status: 'failed', createdAt: 1000 })), false);

  // Panel component test: late canceled/failed event from run-1 must NOT overwrite active run-2!
  const RetainPdfTranslationPanel = await loadRetainPdfPanel();
  const listeners = new Set<(event: any) => void>();
  globalThis.__p0RetainPdfTest = {
    listeners,
    getStatus: async () => ({
      installed: true,
      running: true,
      apiBase: 'http://127.0.0.1:41000',
      executablePath: 'RetainPDF.exe',
      config: { provider: 'paddle', model: 'deepseek', baseUrl: 'https://api.example.test', ready: true, missing: [], configPath: '' },
      jobs: [],
    }),
    getTranslation: async () => baseJob({ runToken: 'run-2', progress: { current: 6, total: 10, percent: 60 } }),
    start: async () => baseJob({ runToken: 'run-3', status: 'starting', createdAt: 3000 }),
    cancel: async () => baseJob({ runToken: 'run-2', status: 'canceled' }),
    retryStage: async () => baseJob({ runToken: 'run-3', status: 'running', createdAt: 3000 }),
  };

  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    container.remove();
    delete globalThis.__p0RetainPdfTest;
  });

  await act(async () => {
    root.render(React.createElement(RetainPdfTranslationPanel, { paperId: 'paper-1', hasPdf: true }));
  });
  await waitForAct(() => (container.textContent ?? '').includes('60%'), 'panel renders run-2 at 60%');

  // Deliver late failed & canceled events from old run-1 (same jobId, older runToken).
  await act(async () => {
    for (const listener of [...listeners]) {
      listener({
        event: 'paperquay://retainpdf-translation',
        payload: { phase: 'failed', job: baseJob({ runToken: 'run-1', status: 'failed', createdAt: 1000, error: 'old failure' }) },
      });
      listener({
        event: 'paperquay://retainpdf-translation',
        payload: { phase: 'canceled', job: baseJob({ runToken: 'run-1', status: 'canceled', createdAt: 2000 }) },
      });
    }
  });
  assert.equal((container.textContent ?? '').includes('60%'), true, 'active run-2 must not be clobbered by late run-1 events');
  assert.equal((container.textContent ?? '').includes('上次翻译失败'), false);
  assert.equal((container.textContent ?? '').includes('翻译已取消'), false);

  // Event matching run-2 IS accepted.
  await act(async () => {
    for (const listener of [...listeners]) {
      listener({
        event: 'paperquay://retainpdf-translation',
        payload: { phase: 'progress', job: baseJob({ runToken: 'run-2', progress: { current: 8, total: 10, percent: 80 } }) },
      });
    }
  });
  await waitForAct(() => (container.textContent ?? '').includes('80%'), 'matching run-2 progress accepted');
});
