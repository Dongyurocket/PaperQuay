import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

import {
  getReaderQaTabSnapshot,
  hasReaderQaTab,
  removeReaderQaTab,
  useReaderQaStore,
} from '../src/stores/useReaderQaStore.ts';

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

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface QaStreamControl {
  pendingStream: Deferred<string> | null;
  lastCallbacks: {
    onDelta?: (delta: string, fullText: string) => void;
  } | null;
  lastSignal: AbortSignal | null;
  persistedSessions: Array<{ id: string; messages: Array<{ role: string; content: string }> }>;
}

interface ReaderDocControl {
  readRepairPatchHandler: (directory: string, pdfPath?: string) => Promise<unknown>;
  loadSavedMineruHandler: (item: { itemKey: string }) => Promise<unknown>;
  readTextIfExistsHandler: (path: string) => Promise<string | null>;
  selectMineruJsonHandler: () => Promise<string | null>;
  readLocalTextFileHandler: (path: string) => Promise<string>;
  parsePagesOffThreadHandler: (jsonText: string, options?: { sourcePath?: string }) => Promise<unknown>;
  loadPdfBinaryHandler: (source: { kind: string; path?: string }) => Promise<Uint8Array | null>;
  repairWithPdfJsHandler: (args: {
    pages: unknown[];
    signal?: AbortSignal;
    onPatchUpdate?: (partial: unknown) => Promise<void>;
  }) => Promise<unknown>;
  readTextIfExistsCalls: string[];
  repairWithPdfJsCalls: number;
}

const qaControl: QaStreamControl = {
  pendingStream: null,
  lastCallbacks: null,
  lastSignal: null,
  persistedSessions: [],
};

const docControl: ReaderDocControl = {
  readRepairPatchHandler: async () => null,
  loadSavedMineruHandler: async () => null,
  readTextIfExistsHandler: async () => null,
  selectMineruJsonHandler: async () => null,
  readLocalTextFileHandler: async () => '[]',
  parsePagesOffThreadHandler: async () => [[{ type: 'text', content: 'parsed' }]],
  loadPdfBinaryHandler: async () => new Uint8Array([1, 2, 3]),
  repairWithPdfJsHandler: async () => null,
  readTextIfExistsCalls: [],
  repairWithPdfJsCalls: 0,
};

(globalThis as unknown as Record<string, unknown>).__u3QaControl = qaControl;
(globalThis as unknown as Record<string, unknown>).__u3DocControl = docControl;

const u3HarnessBundle = build({
  stdin: {
    contents: `
      import React from 'react';
      import { useQaStreaming } from './src/features/reader/hooks/useQaStreaming.ts';
      import { useReaderDocument } from './src/features/reader/hooks/useReaderDocument.ts';
      import { createDocumentOpenGeneration } from './src/features/reader/documentOpenGeneration.ts';
      import * as qaStore from './src/stores/useReaderQaStore.ts';

      export { qaStore };

      export function QaStreamingHarness({ tabId, workspaceId, onApi }) {
        const tab = qaStore.useReaderQaTab(tabId);
        const qaAbortControllersRef = React.useRef(qaStore.getReaderQaAbortControllers(tabId));
        const qaHistoryGenerationRef = React.useRef(1);
        const qaHistoryReadyWorkspaceRef = React.useRef(workspaceId);
        const qaScopeDocumentsRef = React.useRef(new Map());
        const forceSaveCurrentPaperHistoryRef = React.useRef(() => {});
        const lRef = React.useRef((zh) => zh);
        const localeRef = React.useRef('zh-CN');

        const currentDocument = React.useMemo(
          () => ({
            itemKey: workspaceId,
            title: 'Paper QA',
            creators: 'Author',
            year: '2026',
            itemType: 'journalArticle',
            source: 'native-library',
            workspaceId,
            groupKey: workspaceId,
          }),
          [workspaceId],
        );

        const activeQaPreset = React.useMemo(
          () => ({
            id: 'qa-preset-1',
            label: 'QA Model',
            baseUrl: 'https://api.example.test/v1',
            apiKey: 'secret-key',
            model: 'gpt-4o-mini',
            apiMode: 'chat',
            supportsTools: 'off',
            maxOutputTokens: 2048,
          }),
          [],
        );

        const settings = React.useMemo(
          () => ({
            uiLanguage: 'zh-CN',
            localRagEnabled: false,
            ragSourceMode: 'off',
            localRagTopK: 4,
            qaRetrievalMode: 'single',
            qaSourceMode: 'mineru-markdown',
            qaMaxRounds: 3,
            qaQueryRewriteEnabled: false,
            qaAdditionalInstructions: '',
            qaCustomResearchSkills: [],
            qaQuickTemplates: [],
            modelRuntimeConfigs: {},
          }),
          [],
        );

        const state = {
          ...tab,
          tabId,
          activeQaPreset,
          activeQaSession: tab.qaSessions[0] ?? null,
          annotations: [],
          currentDocument,
          embeddingApiKey: '',
          forceSaveCurrentPaperHistoryRef,
          lRef,
          libraryStorageDir: '',
          loadLibraryPreviewBlocks: undefined,
          localeRef,
          notePaperCandidates: [],
          notes: [],
          onOpenPreferences() {},
          pdfSource: null,
          qaAbortControllersRef,
          qaConfigured: true,
          qaHistoryGenerationRef,
          qaHistoryReadyWorkspaceRef,
          qaScopeDocumentsRef,
          qaScopeMode: 'current',
          qaScopePaperIds: [],
          selectedExcerpt: null,
          setStatusMessage() {},
          settings,
        };

        const documentApi = React.useMemo(
          () => ({
            blockReparse: { effectiveBlocks: [], editCount: 0 },
            loadCachedPdfDocumentText: async () => '',
            summaryBlockInputs: [{ blockId: 'b1', text: 'Sample document text' }],
          }),
          [],
        );

        const summaryApi = React.useMemo(
          () => ({
            loadMineruMarkdownForSummary: async () => 'Sample document text',
          }),
          [],
        );

        const sessionsApi = React.useMemo(
          () => ({
            persistSessionToSqlite(session) {
              globalThis.__u3QaControl.persistedSessions.push(session);
            },
            upsertSessionInLocalState(nextSession) {
              tab.setQaSessions((current) => {
                const exists = current.some((item) => item.id === nextSession.id);
                return exists
                  ? current.map((item) => (item.id === nextSession.id ? nextSession : item))
                  : [nextSession, ...current];
              });
            },
            removePlaceholderInLocalState(session, assistantMessageId) {
              tab.setQaSessions((current) =>
                current.map((item) =>
                  item.id === session.id
                    ? { ...item, messages: item.messages.filter((m) => m.id !== assistantMessageId || m.content.trim()) }
                    : item,
                ),
              );
            },
          }),
          [tab],
        );

        const api = useQaStreaming(state, documentApi, summaryApi, sessionsApi);
        onApi(api);
        return null;
      }

      export function ReaderDocumentHarness({ initialDocument, settings, onApi, onSnapshot }) {
        const [currentDocument, setCurrentDocument] = React.useState(initialDocument);
        const [pdfSource, setPdfSource] = React.useState(
          initialDocument.localPdfPath
            ? { kind: 'local-path', path: initialDocument.localPdfPath }
            : null,
        );
        const [pdfData, setPdfData] = React.useState(null);
        const [pdfPath, setPdfPath] = React.useState(initialDocument.localPdfPath ?? '');
        const [mineruPath, setMineruPath] = React.useState('');
        const [mineruPages, setMineruPages] = React.useState([]);
        const [flatBlocks, setFlatBlocks] = React.useState([]);
        const [mineruOutlineIndex, setMineruOutlineIndex] = React.useState(null);
        const [loading, setLoading] = React.useState(false);
        const [error, setError] = React.useState('');
        const [statusMessage, setStatusMessage] = React.useState('Ready');
        const [restoringDocumentBlocks, setRestoringDocumentBlocks] = React.useState(false);

        const documentOpenGenerationRef = React.useRef(createDocumentOpenGeneration());
        const l = React.useCallback((zh) => zh, []);
        const lRef = React.useRef(l);
        const noop = React.useCallback(() => {}, []);
        const qaSessionsRef = React.useRef([]);
        const selectedQaSessionIdRef = React.useRef('');
        const selectedQaPresetIdRef = React.useRef('');
        const forceSaveCurrentPaperHistoryRef = React.useRef(() => {});

        const state = {
          activeBlockId: null,
          annotations: [],
          autoSummarySourceKeyRef: React.useRef(''),
          autoTranslatedSelectionKeyRef: React.useRef(''),
          cachedSummaryAttemptKeyRef: React.useRef(''),
          cachedSummaryRequestIdRef: React.useRef(0),
          currentDocument,
          document: initialDocument,
          documentOpenGenerationRef,
          flatBlocks,
          forceSaveCurrentPaperHistoryRef,
          isActive: true,
          l,
          lRef,
          lastCapturedSelectionRef: React.useRef(null),
          latestPaneWidthRatioRef: React.useRef(0.5),
          layoutRef: React.useRef(null),
          libraryOperation: null,
          mineruApiToken: '',
          mineruOutlineIndex,
          mineruPath,
          onAttachTranslatedPdf: undefined,
          onDocumentResolved: noop,
          onLibraryPreviewSync: noop,
          onOpenPreferences: noop,
          onZoteroUserIdChange: noop,
          paperOpenedAtRef: React.useRef(Date.now()),
          paperSummary: null,
          paperSummarySourceKey: '',
          pdfData,
          pdfDocumentErrorSnapshot: null,
          pdfPageCountSnapshot: null,
          pdfPath,
          pdfReadingHeatmapsRef: React.useRef({}),
          pdfScrollPositionsRef: React.useRef({}),
          pdfSource,
          pdfTextCacheRef: React.useRef({
            invalidate() {},
            getCached() { return null; },
            getPending() { return null; },
            start(_k, fn) { return fn(); },
          }),
          pendingHistoryActiveBlockIdRef: React.useRef(null),
          projectPdfFiles: [],
          qaHistoryReadyWorkspaceRef: React.useRef(''),
          qaSessions: [],
          qaSessionsRef,
          readerLocaleText: l,
          readingViewMode: 'dual-pane',
          restoredHistoryRef: React.useRef(initialDocument.workspaceId),
          selectedExcerpt: null,
          selectedQaPresetId: '',
          selectedQaPresetIdRef,
          selectedQaSessionId: '',
          selectedQaSessionIdRef,
          selectionTranslationModelPreset: null,
          setActiveBlockId: noop,
          setActivePdfHighlight: noop,
          setAnnotations: noop,
          setAttachTranslatedPdfBusy: noop,
          setBlockScrollSignal: noop,
          setCapturingScreenshot: noop,
          setCurrentDocument,
          setError,
          setFlatBlocks,
          setHoveredBlockId: noop,
          setIsDraggingSplitter: noop,
          setLeftPaneWidthRatio: noop,
          setLibraryOperation: noop,
          setLoading,
          setMineruOutlineIndex,
          setMineruPages,
          setMineruPath,
          setPaperSummary: noop,
          setPaperSummaryError: noop,
          setPaperSummaryLoading: noop,
          setPaperSummarySourceKey: noop,
          setPdfData,
          setPdfHighlightSignal: noop,
          setPdfOpenFailed: noop,
          setPdfPath,
          setPdfSource,
          setProjectPdfFiles: noop,
          setReadingViewMode: noop,
          setRestoringDocumentBlocks,
          setSelectedAnnotationId: noop,
          setSelectedExcerpt: noop,
          setStatusMessage,
          setSummaryCacheLoading: noop,
          setWorkspaceStage: noop,
          setZoteroRelatedNotes: noop,
          setZoteroRelatedNotesError: noop,
          setZoteroRelatedNotesLoading: noop,
          settings,
          startSplitResize: noop,
          translationModelPreset: null,
          translationSnapshot: null,
          updateLibraryOperation: noop,
          workspaceStage: 'reading',
          zoteroApiKey: '',
          zoteroUserId: '',
        };

        const api = useReaderDocument(state);
        onApi(api);
        onSnapshot({
          currentDocument,
          mineruPath,
          mineruPages,
          flatBlocks,
          loading,
          error,
          statusMessage,
          restoringDocumentBlocks,
          generation: documentOpenGenerationRef.current,
        });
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
      name: 'u3-fixtures',
      setup(builder) {
        builder.onResolve({ filter: /services\/qa(?:\.ts)?$/ }, () => ({ path: 'qa-fixture', namespace: 'u3' }));
        builder.onResolve({ filter: /services\/qaQueryRewrite(?:\.ts)?$/ }, () => ({ path: 'qa-rewrite-fixture', namespace: 'u3' }));
        builder.onResolve({ filter: /services\/localRag(?:\.ts)?$/ }, () => ({ path: 'local-rag-fixture', namespace: 'u3' }));
        builder.onResolve({ filter: /services\/desktop(?:\.ts)?$/ }, () => ({ path: 'desktop-fixture', namespace: 'u3' }));
        builder.onResolve({ filter: /services\/summarySource(?:\.ts)?$/ }, () => ({ path: 'summary-source-fixture', namespace: 'u3' }));
        builder.onResolve({ filter: /services\/zotero(?:\.ts)?$/ }, () => ({ path: 'zotero-fixture', namespace: 'u3' }));
        builder.onResolve({ filter: /services\/retainPdf(?:\.ts)?$/ }, () => ({ path: 'retainpdf-fixture', namespace: 'u3' }));
        builder.onResolve({ filter: /services\/parseEdits(?:\.ts)?$/ }, () => ({ path: 'parse-edits-fixture', namespace: 'u3' }));
        builder.onResolve({ filter: /mineruParseWorker(?:\.ts)?$/ }, () => ({ path: 'mineru-worker-fixture', namespace: 'u3' }));
        builder.onResolve({ filter: /pdfjsBlockRepair(?:\.ts)?$/ }, () => ({ path: 'pdfjs-repair-fixture', namespace: 'u3' }));
        builder.onResolve({ filter: /pdfHealthProbe(?:\.ts)?$/ }, () => ({ path: 'pdf-health-fixture', namespace: 'u3' }));
        builder.onResolve({ filter: /mineruOcrFallback(?:\.ts)?$/ }, () => ({ path: 'mineru-ocr-fixture', namespace: 'u3' }));
        builder.onResolve({ filter: /useLibraryReadingTracking(?:\.ts)?$/ }, () => ({ path: 'reading-tracking-fixture', namespace: 'u3' }));
        builder.onResolve({ filter: /useDocumentTranslation(?:\.ts)?$/ }, () => ({ path: 'doc-translation-fixture', namespace: 'u3' }));
        builder.onResolve({ filter: /useBlockReparseOverrides(?:\.ts)?$/ }, () => ({ path: 'block-reparse-fixture', namespace: 'u3' }));
        builder.onResolve({ filter: /documentReaderCache(?:\.ts)?$/ }, () => ({ path: 'doc-reader-cache-fixture', namespace: 'u3' }));
        builder.onResolve({ filter: /readerLibraryPreview(?:\.ts)?$/ }, () => ({ path: 'reader-library-preview-fixture', namespace: 'u3' }));
        builder.onResolve({ filter: /utils\/paperHistory(?:\.ts)?$/ }, () => ({ path: 'paper-history-fixture', namespace: 'u3' }));

        builder.onLoad({ filter: /.*/, namespace: 'u3' }, (args) => {
          switch (args.path) {
            case 'qa-fixture':
              return {
                loader: 'js',
                contents: `
                  export async function askDocumentOpenAICompatibleStream(_options, callbacks, signal) {
                    const ctrl = globalThis.__u3QaControl;
                    ctrl.lastCallbacks = callbacks;
                    ctrl.lastSignal = signal ?? null;
                    if (signal) {
                      const onAbort = () => ctrl.pendingStream?.reject(new DOMException('Aborted', 'AbortError'));
                      if (signal.aborted) onAbort();
                      else signal.addEventListener('abort', onAbort, { once: true });
                    }
                    return ctrl.pendingStream.promise;
                  }
                `,
              };
            case 'qa-rewrite-fixture':
              return { loader: 'js', contents: `export async function rewriteQaQueryIfNeeded() { return { rewritten: false }; }` };
            case 'local-rag-fixture':
              return {
                loader: 'js',
                contents: `
                  export async function ensurePreparedSourceIndexed() { return { indexed: false }; }
                  export async function extractLocalPdfDocumentText() { return ''; }
                  export async function resolveLocalRag() { return { kind: 'disabled' }; }
                  export async function resolveScopedLocalRag() { return { resolution: { kind: 'disabled' }, skippedDocuments: [] }; }
                `,
              };
            case 'desktop-fixture':
              return {
                loader: 'js',
                contents: `
                  export async function downloadRemoteFileToPath() {}
                  export async function finishMineruCacheReparse() {}
                  export async function getRagDocumentOutlineTree() { return null; }
                  export function isDesktopBridgeAvailable() { return false; }
                  export function listenQaSynthesisChapterProgress() { return () => {}; }
                  export async function loadPdfBinary(source) { return globalThis.__u3DocControl.loadPdfBinaryHandler(source); }
                  export async function listLocalDirectoryFiles() { return []; }
                  export async function localPathExists() { return true; }
                  export async function prepareMineruReparse() { return false; }
                  export async function readLocalBinaryFile() { return new Uint8Array(); }
                  export async function readLocalTextFile(path) { return globalThis.__u3DocControl.readLocalTextFileHandler(path); }
                  export async function readLocalTextFileIfExists(path) {
                    globalThis.__u3DocControl.readTextIfExistsCalls.push(path);
                    return globalThis.__u3DocControl.readTextIfExistsHandler(path);
                  }
                  export async function readMineruParseEdits() { return null; }
                  export async function readMineruRepairPatch(dir, pdfPath) {
                    return globalThis.__u3DocControl.readRepairPatchHandler(dir, pdfPath);
                  }
                  export async function writeMineruRepairPatch() {}
                  export async function repairMineruCacheImages() {}
                  export async function selectLocalMineruJsonPath() {
                    return globalThis.__u3DocControl.selectMineruJsonHandler();
                  }
                `,
              };
            case 'summary-source-fixture':
              return {
                loader: 'js',
                contents: `
                  export function buildMineruMarkdownDocument() { return ''; }
                  export function buildSummaryBlockInputs() { return []; }
                  export async function extractPdfTextByPdfJs() { return ''; }
                `,
              };
            case 'zotero-fixture':
              return {
                loader: 'js',
                contents: `
                  export function buildZoteroAttachmentPdfUrl() { return ''; }
                  export async function lookupZoteroKey() { return { userId: '' }; }
                `,
              };
            case 'retainpdf-fixture':
              return { loader: 'js', contents: `export async function startRetainPdfTranslationOnce() {}` };
            case 'parse-edits-fixture':
              return {
                loader: 'js',
                contents: `
                  export function applyMineruBlockEdits(blocks) { return blocks; }
                  export function applyMineruOutlineEdits(outline) { return outline; }
                  export function sanitizeMineruBlockEdits(edits) { return edits ?? {}; }
                `,
              };
            case 'mineru-worker-fixture':
              return {
                loader: 'js',
                contents: `
                  export async function parseMineruPagesOffThread(jsonText, options) {
                    return globalThis.__u3DocControl.parsePagesOffThreadHandler(jsonText, options);
                  }
                `,
              };
            case 'pdfjs-repair-fixture':
              return {
                loader: 'js',
                contents: `
                  export async function repairMineruPagesWithPdfJs(args) {
                    globalThis.__u3DocControl.repairWithPdfJsCalls += 1;
                    return globalThis.__u3DocControl.repairWithPdfJsHandler(args);
                  }
                `,
              };
            case 'pdf-health-fixture':
              return { loader: 'js', contents: `export async function probePdfForMineruParse() { return { ok: true }; }` };
            case 'mineru-ocr-fixture':
              return {
                loader: 'js',
                contents: `
                  export const PARSE_ENGINE_LABEL = 'MinerU';
                  export function buildMineruCacheWritePayload() { return { pages: [], markdown: '', rawJson: '[]' }; }
                  export function getMissingMineruCredentialMessage() { return ''; }
                  export async function runDocumentParseWithFallback() { throw new Error('unused'); }
                `,
              };
            case 'reading-tracking-fixture':
              return { loader: 'js', contents: `export function useLibraryReadingTracking() { return { recordLibraryReadingPosition() {} }; }` };
            case 'doc-translation-fixture':
              return {
                loader: 'js',
                contents: `
                  export function useDocumentTranslation() {
                    return {
                      applySelectedExcerptTranslation() {},
                      blockTranslations: {},
                      handleCancelDocumentTranslation() {},
                      handleClearTranslations() {},
                      handleRetranslateBlock: async () => {},
                      handleRetranslateBlocks: async () => {},
                      handleTranslateDocument: async () => {},
                      handleTranslateSelectedExcerpt: async () => {},
                      resetDocumentTranslationState() {},
                      resetSelectedExcerptTranslationState() {},
                      selectedExcerptError: '',
                      selectedExcerptTranslation: '',
                      selectedExcerptTranslating: false,
                      translatedCount: 0,
                      translating: false,
                      translationCancelling: false,
                      translationProgressCompleted: 0,
                      translationProgressTotal: 0,
                    };
                  }
                `,
              };
            case 'block-reparse-fixture':
              return {
                loader: 'js',
                contents: `
                  export function useBlockReparseOverrides({ blocks }) {
                    return {
                      overrides: {},
                      hiddenBlockIds: new Set(),
                      effectiveBlocks: blocks,
                      editCount: 0,
                      storageReady: true,
                      storageError: '',
                      getOverrideMarkdown: () => undefined,
                      saveOverride() {},
                      saveOverridesBatch: async () => {},
                      clearOverride() {},
                    };
                  }
                `,
              };
            case 'doc-reader-cache-fixture':
              return {
                loader: 'js',
                contents: `
                  export async function loadSavedMineruPages({ item }) {
                    return globalThis.__u3DocControl.loadSavedMineruHandler(item);
                  }
                  export async function resolveSavedPdfPath() { return null; }
                `,
              };
            case 'reader-library-preview-fixture':
              return { loader: 'js', contents: `export async function writeMineruParseCache() { return null; }` };
            default:
              return {
                loader: 'js',
                contents: `
                  export const PAPER_READING_HEATMAP_UPDATED_EVENT = 'paper-heatmap-updated';
                  export function cleanupLegacyPaperHistoryQaStorage() { return { strippedQaSessions: 0, prunedShards: 0 }; }
                  export function collectLegacyLocalStorageQaSessions() { return []; }
                  export function isQaSessionsMigratedToSqlite() { return true; }
                  export function markQaSessionsMigratedToSqlite() {}
                  export function loadPaperHistory() { return null; }
                  export function savePaperHistory() {}
                  export function removePaperHistory() {}
                `,
              };
          }
        });
      },
    },
  ],
});

interface LoadedU3Harness {
  QaStreamingHarness: (props: Record<string, unknown>) => unknown;
  ReaderDocumentHarness: (props: Record<string, unknown>) => unknown;
  qaStore: typeof import('../src/stores/useReaderQaStore.ts');
}

async function loadU3Harness(): Promise<LoadedU3Harness> {
  const bundle = await u3HarnessBundle;
  const source = bundle.outputFiles[0].text;
  const module = { exports: {} as Record<string, unknown> };
  new Function('module', 'exports', 'require', source)(module, module.exports, require);
  return module.exports as unknown as LoadedU3Harness;
}

const baseDocSettings = {
  mineruCacheDir: 'C:/cache',
  remotePdfDownloadDir: '',
  autoLoadSiblingJson: true,
  enablePdfParagraphTranslationPopover: false,
  uiLanguage: 'zh-CN',
  mineruApiBaseUrl: '',
  mineruModelVersion: 'vlm',
  mineruLanguage: 'en',
  mineruOcrMode: 'auto',
};

function makePaper(id: string) {
  return {
    itemKey: id,
    title: `Title ${id}`,
    creators: 'Author',
    year: '2026',
    itemType: 'journalArticle',
    source: 'native-library' as const,
    workspaceId: `native-library:${id}`,
    groupKey: `native-library:${id}`,
    localPdfPath: `C:/papers/${id}.pdf`,
  };
}

test('U3: useReaderQaStore.updateExistingTabField updates live tabs and never resurrects removed tabs', () => {
  useReaderQaStore.setState({ tabs: {} });
  const store = useReaderQaStore.getState();

  // Never creates a non-existent tab slice.
  store.updateExistingTabField('reader:ghost', 'qaRunningSessionIds', []);
  assert.equal(hasReaderQaTab('reader:ghost'), false);
  assert.equal(getReaderQaTabSnapshot('reader:ghost'), undefined);

  // Creates live slice via setTabField, updates via updateExistingTabField.
  store.setTabField('reader:live', 'qaRunningSessionIds', ['s1']);
  assert.equal(hasReaderQaTab('reader:live'), true);
  store.updateExistingTabField('reader:live', 'qaRunningSessionIds', (ids) => ids.filter((id) => id !== 's1'));
  assert.deepEqual(getReaderQaTabSnapshot('reader:live')?.qaRunningSessionIds, []);

  // Remove tab, then call updateExistingTabField -> must stay absent (no zombie slice).
  removeReaderQaTab('reader:live');
  assert.equal(hasReaderQaTab('reader:live'), false);
  store.updateExistingTabField('reader:live', 'qaRunningSessionIds', []);
  store.updateExistingTabField('reader:live', 'qaSessions', []);
  assert.equal(hasReaderQaTab('reader:live'), false);
  assert.equal(getReaderQaTabSnapshot('reader:live'), undefined);
});

test('U3: closing a streaming QA tab never resurrects a zombie slice in useReaderQaStore (both empty and partial stream)', async () => {
  const { QaStreamingHarness, qaStore } = await loadU3Harness();
  qaStore.useReaderQaStore.setState({ tabs: {} });
  qaControl.persistedSessions.length = 0;

  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);

  let api: {
    handleSubmitQa: (input?: string) => Promise<void>;
    handleStopQa: () => void;
  } | null = null;

  try {
    // Scenario 1: Tab closes before any token arrives (remove-placeholder + running cleanup).
    qaControl.pendingStream = createDeferred<string>();
    await act(async () => {
      root.render(
        React.createElement(QaStreamingHarness, {
          key: 'reader:closing-empty',
          tabId: 'reader:closing-empty',
          workspaceId: 'ws-1',
          onApi: (next: typeof api) => {
            api = next;
          },
        }),
      );
    });

    let turnPromise!: Promise<void>;
    await act(async () => {
      turnPromise = api!.handleSubmitQa('What is the contribution?');
      await new Promise((resolve) => setTimeout(resolve, 15));
    });

    assert.equal(qaStore.hasReaderQaTab('reader:closing-empty'), true);
    assert.equal(qaStore.getReaderQaTabSnapshot('reader:closing-empty')?.qaRunningSessionIds.length, 1);

    // Close the tab mid-stream!
    await act(async () => {
      qaStore.removeReaderQaTab('reader:closing-empty');
      await turnPromise;
    });

    assert.equal(
      qaStore.hasReaderQaTab('reader:closing-empty'),
      false,
      'finally cleanup must NOT resurrect closed tab slice after empty abort',
    );
    assert.equal(qaStore.getReaderQaTabSnapshot('reader:closing-empty'), undefined);

    // Scenario 2: Tab closes AFTER partial tokens streamed (commit-partial + running cleanup).
    qaControl.pendingStream = createDeferred<string>();
    qaControl.persistedSessions.length = 0;
    await act(async () => {
      root.render(
        React.createElement(QaStreamingHarness, {
          key: 'reader:closing-partial',
          tabId: 'reader:closing-partial',
          workspaceId: 'ws-2',
          onApi: (next: typeof api) => {
            api = next;
          },
        }),
      );
    });

    let turnPromise2!: Promise<void>;
    await act(async () => {
      turnPromise2 = api!.handleSubmitQa('Summarize section 2');
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    qaControl.lastCallbacks?.onDelta?.('Partial answer', 'Partial answer');

    await act(async () => {
      qaStore.removeReaderQaTab('reader:closing-partial');
      await turnPromise2;
    });

    assert.equal(
      qaStore.hasReaderQaTab('reader:closing-partial'),
      false,
      'finally commit-partial must NOT resurrect closed tab slice',
    );
    assert.ok(
      qaControl.persistedSessions.some((s) =>
        s.messages.some((m) => m.role === 'assistant' && m.content === 'Partial answer'),
      ),
      'partial streamed answer should still be persisted to SQLite',
    );

    // Scenario 3: Normal Stop inside an open tab still clears placeholder and running list.
    qaControl.pendingStream = createDeferred<string>();
    await act(async () => {
      root.render(
        React.createElement(QaStreamingHarness, {
          key: 'reader:open-stop',
          tabId: 'reader:open-stop',
          workspaceId: 'ws-3',
          onApi: (next: typeof api) => {
            api = next;
          },
        }),
      );
    });

    let turnPromise3!: Promise<void>;
    await act(async () => {
      turnPromise3 = api!.handleSubmitQa('Check normal stop');
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    await act(async () => {
      api!.handleStopQa();
      await turnPromise3;
    });

    const openSnap = qaStore.getReaderQaTabSnapshot('reader:open-stop');
    assert.ok(openSnap, 'open tab slice remains present after normal stop');
    assert.deepEqual(openSnap?.qaRunningSessionIds, []);
    assert.equal(openSnap?.qaSessions[0]?.messages.filter((m) => m.role === 'assistant').length, 0);
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    qaStore.useReaderQaStore.setState({ tabs: {} });
  }
});

test('U3: useReaderDocument prevents stale readMineruRepairPatch, cancels stale deferred startup, stops sibling loop on switch, isolates repair controller, and guards handleOpenMineruJson', async () => {
  const { ReaderDocumentHarness } = await loadU3Harness();
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);

  const paperA = makePaper('paper-a');
  const paperB = makePaper('paper-b');
  const paperC = makePaper('paper-c');

  // Intercept requestIdleCallback / cancelIdleCallback so we can deterministically observe cancellation and flush.
  const idleCallbacks = new Map<number, () => void>();
  const cancelledIdleHandles: number[] = [];
  let nextIdleHandle = 1;
  const win = window as unknown as {
    requestIdleCallback?: (cb: () => void) => number;
    cancelIdleCallback?: (handle: number) => void;
  };
  const origReqIdle = win.requestIdleCallback;
  const origCancelIdle = win.cancelIdleCallback;
  win.requestIdleCallback = (cb: () => void) => {
    const id = nextIdleHandle++;
    idleCallbacks.set(id, cb);
    return id;
  };
  win.cancelIdleCallback = (handle: number) => {
    cancelledIdleHandles.push(handle);
    idleCallbacks.delete(handle);
  };
  const flushIdleCallbacks = async () => {
    const callbacks = Array.from(idleCallbacks.values());
    idleCallbacks.clear();
    for (const cb of callbacks) {
      cb();
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  };

  let api: {
    openWorkspaceDocument: (
      item: typeof paperA,
      source: { kind: 'local-path'; path: string },
      status: string,
      stage: 'reading',
    ) => Promise<boolean>;
    handleOpenMineruJson: () => Promise<void>;
  } | null = null;
  let snapshot: {
    currentDocument: typeof paperA;
    mineruPath: string;
    flatBlocks: Array<{ content: unknown }>;
    loading: boolean;
    error: string;
  } | null = null;

  try {
    await act(async () => {
      root.render(
        React.createElement(ReaderDocumentHarness, {
          initialDocument: paperA,
          settings: baseDocSettings,
          onApi: (next: typeof api) => {
            api = next;
          },
          onSnapshot: (next: typeof snapshot) => {
            snapshot = next;
          },
        }),
      );
    });

    // 1. Stale deferred startup work is cancelled when switching before idle callback fires.
    docControl.loadSavedMineruHandler = async () => null;
    await act(async () => {
      await api!.openWorkspaceDocument(paperA, { kind: 'local-path', path: paperA.localPdfPath }, 'Open A', 'reading');
    });
    assert.equal(idleCallbacks.size, 1);
    const firstDeferredHandle = Array.from(idleCallbacks.keys())[0];

    await act(async () => {
      await api!.openWorkspaceDocument(paperB, { kind: 'local-path', path: paperB.localPdfPath }, 'Open B', 'reading');
    });
    assert.ok(
      cancelledIdleHandles.includes(firstDeferredHandle),
      'opening Paper B must cancel Paper A pending deferred startup handle',
    );
    await act(async () => {
      await flushIdleCallbacks();
    });

    // 2. Stale readMineruRepairPatch after openWorkspaceDocument must NOT overwrite newer Paper B blocks.
    const staleRepairPatchDeferred = createDeferred<unknown>();
    docControl.loadSavedMineruHandler = async (item) => {
      if (item.itemKey === paperA.itemKey) {
        return {
          path: 'C:/cache/paper-a/content_list.json',
          pages: [[{ type: 'text', content: 'Paper A stale content' }]],
          message: 'Loaded A',
        };
      }
      return {
        path: 'C:/cache/paper-b/content_list.json',
        pages: [[{ type: 'text', content: 'Paper B fresh content' }]],
        message: 'Loaded B',
      };
    };
    docControl.readRepairPatchHandler = async (dir) => {
      if (dir.includes('paper-a')) {
        return staleRepairPatchDeferred.promise;
      }
      return null;
    };

    await act(async () => {
      await api!.openWorkspaceDocument(paperA, { kind: 'local-path', path: paperA.localPdfPath }, 'Open A', 'reading');
      await flushIdleCallbacks();
    });

    // Switch to Paper B while Paper A's readMineruRepairPatch is still pending.
    await act(async () => {
      await api!.openWorkspaceDocument(paperB, { kind: 'local-path', path: paperB.localPdfPath }, 'Open B', 'reading');
      await flushIdleCallbacks();
    });
    assert.equal(snapshot!.mineruPath, 'C:/cache/paper-b/content_list.json');

    // Now resolve Paper A's stale readMineruRepairPatch -> must be ignored!
    await act(async () => {
      staleRepairPatchDeferred.resolve(null);
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    assert.equal(snapshot!.mineruPath, 'C:/cache/paper-b/content_list.json');
    assert.equal(snapshot!.flatBlocks[0]?.content, 'Paper B fresh content');

    // 3. Sibling JSON loop returns immediately when !isCurrentOpen() instead of continuing to read more files.
    docControl.loadSavedMineruHandler = async () => null;
    docControl.readTextIfExistsCalls.length = 0;
    const firstSiblingDeferred = createDeferred<string | null>();
    let siblingCallCount = 0;
    docControl.readTextIfExistsHandler = async () => {
      siblingCallCount += 1;
      if (siblingCallCount === 1) {
        return firstSiblingDeferred.promise;
      }
      return null;
    };

    await act(async () => {
      await api!.openWorkspaceDocument(paperA, { kind: 'local-path', path: paperA.localPdfPath }, 'Open A', 'reading');
      await flushIdleCallbacks();
    });
    assert.equal(docControl.readTextIfExistsCalls.length, 1);

    // Open Paper C (without flushing Paper C's idle yet) so Paper A's token becomes stale.
    await act(async () => {
      await api!.openWorkspaceDocument(paperC, { kind: 'local-path', path: paperC.localPdfPath }, 'Open C', 'reading');
    });
    await act(async () => {
      firstSiblingDeferred.resolve('{"stale": true}');
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    assert.equal(
      docControl.readTextIfExistsCalls.length,
      1,
      'stale sibling JSON loop must return immediately on !isCurrentOpen() without reading remaining sibling paths or markdown',
    );
    // Cancel pending Paper C idle callback before next test.
    idleCallbacks.clear();

    // 4. triggerBackgroundPdfjsRepair checks local controller + runId (not mutable repairAbortRef.current).
    docControl.repairWithPdfJsCalls = 0;
    const paperAPdfBinaryDeferred = createDeferred<Uint8Array | null>();
    const paperBPdfBinaryDeferred = createDeferred<Uint8Array | null>();
    docControl.loadSavedMineruHandler = async (item) => ({
      path: `C:/cache/${item.itemKey}/content_list.json`,
      pages: [[{ type: 'paragraph', content: { text: `${item.itemKey} broken \uFFFD symbol` } }]],
      message: `Loaded ${item.itemKey}`,
    });
    docControl.readRepairPatchHandler = async () => null;
    docControl.loadPdfBinaryHandler = async (source) => {
      if (source.path?.includes('paper-a')) return paperAPdfBinaryDeferred.promise;
      return paperBPdfBinaryDeferred.promise;
    };
    docControl.repairWithPdfJsHandler = async () => null;

    await act(async () => {
      await api!.openWorkspaceDocument(paperA, { kind: 'local-path', path: paperA.localPdfPath }, 'Open A', 'reading');
      await flushIdleCallbacks();
    });
    // Now open Paper B: starts repair run 2 (so repairAbortRef.current is now run 2's UN-aborted controller!).
    await act(async () => {
      await api!.openWorkspaceDocument(paperB, { kind: 'local-path', path: paperB.localPdfPath }, 'Open B', 'reading');
      await flushIdleCallbacks();
    });
    // Resolve Paper A's stale loadPdfBinary while run 2's controller is NOT aborted!
    await act(async () => {
      paperAPdfBinaryDeferred.resolve(new Uint8Array([9, 9, 9]));
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    assert.equal(
      docControl.repairWithPdfJsCalls,
      0,
      'stale repair run 1 must abort cleanly even when repairAbortRef.current points to newer unaborted run 2',
    );

    // 5. handleOpenMineruJson aborts in-flight repair AND checks generation after every await.
    const manualJsonReadDeferred = createDeferred<string>();
    docControl.selectMineruJsonHandler = async () => 'C:/manual/stale-paper-b.json';
    docControl.readLocalTextFileHandler = async () => manualJsonReadDeferred.promise;
    docControl.parsePagesOffThreadHandler = async () => [[{ type: 'text', content: 'STALE MANUAL JSON' }]];

    let manualJsonPromise!: Promise<void>;
    await act(async () => {
      manualJsonPromise = api!.handleOpenMineruJson();
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    // Resolving Paper B's loadPdfBinary now must also NOT run repair because handleOpenMineruJson aborted repairAbortRef!
    await act(async () => {
      paperBPdfBinaryDeferred.resolve(new Uint8Array([8, 8, 8]));
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    assert.equal(docControl.repairWithPdfJsCalls, 0, 'handleOpenMineruJson must abort prior in-flight repair');

    // Now switch to Paper C while manual JSON readLocalTextFile is still pending.
    docControl.loadSavedMineruHandler = async () => ({
      path: 'C:/cache/paper-c/content_list.json',
      pages: [[{ type: 'text', content: 'Paper C clean blocks' }]],
      message: 'Loaded C',
    });
    await act(async () => {
      await api!.openWorkspaceDocument(paperC, { kind: 'local-path', path: paperC.localPdfPath }, 'Open C', 'reading');
      await flushIdleCallbacks();
    });
    assert.equal(snapshot!.mineruPath, 'C:/cache/paper-c/content_list.json');

    // Resolve stale manual JSON read -> must NOT overwrite Paper C or touch loading!
    await act(async () => {
      manualJsonReadDeferred.resolve('[]');
      await manualJsonPromise;
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    assert.equal(snapshot!.mineruPath, 'C:/cache/paper-c/content_list.json');
    assert.equal(snapshot!.flatBlocks[0]?.content, 'Paper C clean blocks');
    assert.equal(snapshot!.error, '');
  } finally {
    win.requestIdleCallback = origReqIdle;
    win.cancelIdleCallback = origCancelIdle;
    await act(async () => {
      root.unmount();
    });
    container.remove();
  }
});
