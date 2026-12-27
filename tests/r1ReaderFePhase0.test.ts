import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

import {
  buildPaperSummarySourceKey,
  buildSummaryModelKey,
  computeMineruBlocksContentSignature,
} from '../src/features/reader/documentReaderSummarySource.ts';
import type {
  DocumentChatCitation,
  PdfHighlightTarget,
  PositionedMineruBlock,
  RagChunkContextSlice,
  RagRetrievalResult,
  WorkspaceItem,
} from '../src/types/reader.ts';

test.after(stopEsbuild);

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);

// ---------------------------------------------------------------------------
// Bundle `useQaCitations` and `localRag` via esbuild (matching project tests)
// ---------------------------------------------------------------------------

async function loadUseQaCitations() {
  const stubs: Record<string, string> = {
    desktop: `
      export const cancelSystemScreenshot = async () => false;
      export const captureSystemScreenshot = async () => null;
      export const readLocalBinaryFile = async () => new Uint8Array();
      export const selectChatAttachmentPaths = async () => [];
    `,
    pdfBlockCrop: `
      export const getPdfBlockCropDataUrl = async () => null;
    `,
    appEvents: `
      export const emitJumpToNoteAnchor = (detail) => {
        globalThis.__r1JumpEvents = globalThis.__r1JumpEvents || [];
        globalThis.__r1JumpEvents.push(detail);
      };
    `,
  };
  const result = await build({
    entryPoints: ['src/features/reader/hooks/useQaCitations.ts'],
    absWorkingDir: repoRoot,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['react', 'react/*', 'react-dom', 'react-dom/*'],
    write: false,
    logLevel: 'silent',
    plugins: [
      {
        name: 'r1-qa-citations-stubs',
        setup(builder) {
          builder.onResolve({ filter: /.*/ }, (args) => {
            if (!args.importer) return undefined;
            const leaf = args.path.replace(/\.(?:tsx?|jsx?)$/, '').split('/').at(-1) ?? '';
            if (Object.prototype.hasOwnProperty.call(stubs, leaf)) {
              return { path: leaf, namespace: 'r1-stub' };
            }
            return undefined;
          });
          builder.onLoad({ filter: /.*/, namespace: 'r1-stub' }, (args) => ({
            contents: stubs[args.path],
            loader: 'js',
          }));
        },
      },
    ],
  });
  const mod = { exports: {} as Record<string, any> };
  new Function('require', 'module', 'exports', result.outputFiles[0].text)(
    require,
    mod,
    mod.exports,
  );
  return mod.exports as {
    useQaCitations: (state: any, documentApi: any) => {
      handleSelectQaCitation: (citation: DocumentChatCitation) => void;
      handleLocateRagContextSlice: (slice: RagChunkContextSlice) => void;
    };
  };
}

async function loadLocalRagBundle() {
  const result = await build({
    stdin: {
      contents: `
        export {
          buildPreparedRagDocumentCacheKey,
          clearPreparedRagDocumentCache,
          ensurePreparedSourceIndexed,
          getCachedPreparedRagDocument,
          getPreparedRagDocumentCacheSize,
          resolveLocalRag,
          resolveScopedLocalRag,
        } from './src/services/localRag';
        export { buildRagEmbeddingModelKey } from './src/services/rag';
        export { prepareReaderRagDocument, MINERU_RAG_EXTRACTOR_VERSION } from './src/features/reader/readerRag';
      `,
      resolveDir: repoRoot,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    logLevel: 'silent',
  });
  const mod = { exports: {} as Record<string, any> };
  new Function('require', 'module', 'exports', result.outputFiles[0].text)(
    require,
    mod,
    mod.exports,
  );
  return mod.exports;
}

const [{ useQaCitations }, localRag] = await Promise.all([
  loadUseQaCitations(),
  loadLocalRagBundle(),
]);

function makeItem(overrides: Partial<WorkspaceItem> = {}): WorkspaceItem {
  return {
    itemKey: overrides.itemKey ?? 'paper-long-1',
    workspaceId: overrides.workspaceId ?? 'native-library:paper-long-1',
    source: overrides.source ?? 'native-library',
    groupKey: overrides.groupKey ?? 'group-1',
    title: overrides.title ?? 'Helicopter Aerodynamics Textbook',
    creators: overrides.creators ?? 'Author A',
    year: overrides.year ?? '2026',
    itemType: overrides.itemType ?? 'book',
    localPdfPath: overrides.localPdfPath ?? 'C:/papers/textbook.pdf',
    ragEnabled: overrides.ragEnabled ?? true,
    ...overrides,
  };
}

function makeBlock(overrides: Partial<PositionedMineruBlock> = {}): PositionedMineruBlock {
  return {
    type: overrides.type ?? 'paragraph',
    blockId: overrides.blockId ?? 'p1-b0',
    pageIndex: overrides.pageIndex ?? 0,
    blockIndex: overrides.blockIndex ?? 0,
    content: overrides.content ?? {
      paragraph_content: [{ type: 'text', content: 'Rotor wake vortex interaction.' }],
    },
    bbox: overrides.bbox ?? [100, 100, 500, 200],
    bboxCoordinateSystem: overrides.bboxCoordinateSystem ?? 'normalized-1000',
    bboxPageSize: overrides.bboxPageSize ?? [1000, 1000],
    ...overrides,
  };
}

function installBridge(handlers: Record<string, (args: any) => unknown>) {
  const calls: Array<{ command: string; args: any }> = [];
  const previousWindow = (globalThis as any).window;
  (globalThis as any).window = {
    dispatchEvent: () => true,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    paperquay: {
      invoke: async (command: string, args: any) => {
        calls.push({ command, args });
        const handler = handlers[command];
        if (!handler) throw new Error(`unexpected invoke: ${command}`);
        return handler(args);
      },
    },
  };
  return {
    calls,
    restore() {
      (globalThis as any).window = previousWindow;
    },
  };
}

async function withReactHookHarness<TResult>(
  run: (harness: {
    mount: (state: any, documentApi: any) => Promise<{ current: ReturnType<typeof useQaCitations>; unmount: () => Promise<void> }>;
  }) => Promise<TResult>,
): Promise<TResult> {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  });
  const savedGlobals = new Map<string, PropertyDescriptor | undefined>();
  const globalKeys = [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'IS_REACT_ACT_ENVIRONMENT',
  ];
  for (const key of globalKeys) {
    savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }
  for (const key of ['window', 'document', 'navigator', 'HTMLElement']) {
    Object.defineProperty(globalThis, key, {
      value: (dom.window as any)[key],
      configurable: true,
      writable: true,
    });
  }
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

  const React = require('react');
  const { act } = React;
  const { createRoot } = require('react-dom/client');

  try {
    return await run({
      async mount(state: any, documentApi: any) {
        const container = dom.window.document.createElement('div');
        dom.window.document.body.appendChild(container);
        const root = createRoot(container);
        let latestApi!: ReturnType<typeof useQaCitations>;

        function Probe() {
          latestApi = useQaCitations(state, documentApi);
          return null;
        }

        await act(async () => {
          root.render(React.createElement(Probe));
        });

        return {
          get current() {
            return latestApi;
          },
          async unmount() {
            await act(async () => {
              root.unmount();
            });
            container.remove();
          },
        };
      },
    });
  } finally {
    dom.window.close();
    for (const [key, desc] of savedGlobals.entries()) {
      if (desc) {
        Object.defineProperty(globalThis, key, desc);
      } else {
        delete (globalThis as any)[key];
      }
    }
  }
}

// ===========================================================================
// (a) useQaCitations: handleSelectQaCitation pdf-text page jump fallback
// ===========================================================================

test('handleSelectQaCitation switches to reading mode and jumps PdfViewer to citation.pageIndex when flatBlocks is empty', async () => {
  await withReactHookHarness(async ({ mount }) => {
    const stages: string[] = [];
    const panels: string[] = [];
    const statuses: string[] = [];
    const activatedBlocks: PositionedMineruBlock[] = [];
    let activeBlockId: string | null = 'stale-block';
    let hoveredBlockId: string | null = 'stale-block';
    let activePdfHighlight: PdfHighlightTarget | null = null;
    let pdfHighlightSignal = 0;

    const state = {
      activeQaPreset: null,
      assistantDetached: false,
      bumpChatFocusSignal: () => undefined,
      capturingScreenshot: false,
      currentDocument: makeItem({ itemKey: 'book-400p', workspaceId: 'ws-book-400p' }),
      flatBlocks: [],
      lRef: { current: (zh: string) => zh },
      localeRef: { current: 'zh-CN' },
      pdfSource: { kind: 'local-path', path: 'C:/papers/book-400p.pdf' },
      setActiveBlockId: (next: string | null) => {
        activeBlockId = next;
      },
      setActivePdfHighlight: (next: PdfHighlightTarget | null) => {
        activePdfHighlight = next;
      },
      setAssistantActivePanel: (panel: string) => {
        panels.push(panel);
      },
      setCapturingScreenshot: () => undefined,
      setHoveredBlockId: (next: string | null) => {
        hoveredBlockId = next;
      },
      setPdfHighlightSignal: (updater: (current: number) => number) => {
        pdfHighlightSignal = updater(pdfHighlightSignal);
      },
      setQaAttachments: () => undefined,
      setQaError: () => undefined,
      setQaInput: () => undefined,
      setStatusMessage: (msg: string) => {
        statuses.push(msg);
      },
      setWorkspaceStage: (stage: string) => {
        stages.push(stage);
      },
    };
    const documentApi = {
      activateBlock: (block: PositionedMineruBlock) => {
        activatedBlocks.push(block);
      },
      pdfPageCount: 400,
    };

    const mounted = await mount(state, documentApi);
    try {
      const citation: DocumentChatCitation = {
        id: 'cite:1',
        label: '1',
        sourceType: 'pdf-text',
        pageIndex: 142,
        blockId: null,
        paperId: 'book-400p',
      };

      mounted.current.handleSelectQaCitation(citation);

      assert.deepEqual(stages, ['reading']);
      assert.deepEqual(panels, ['chat']);
      assert.equal(activatedBlocks.length, 0);
      assert.equal(activeBlockId, null);
      assert.equal(hoveredBlockId, null);
      assert.equal(pdfHighlightSignal, 1);
      assert.ok(activePdfHighlight, 'should emit a page-level PdfHighlightTarget');
      assert.equal((activePdfHighlight as PdfHighlightTarget).pageIndex, 142);
      assert.deepEqual((activePdfHighlight as PdfHighlightTarget).bbox, [0, 0, 1000, 1000]);
      assert.match(statuses[0] ?? '', /第 143 页/);

      // Context slice locator should also fall back cleanly to page jump.
      mounted.current.handleLocateRagContextSlice({
        chunkId: 'pdf:200:0',
        chunkIndex: 200,
        pageIndex: 199,
        blockId: null,
        text: 'Chapter 10 section',
        position: 'hit',
      });
      assert.equal(pdfHighlightSignal, 2);
      assert.equal((activePdfHighlight as PdfHighlightTarget).pageIndex, 199);
      assert.match(statuses[1] ?? '', /第 200 页/);
    } finally {
      await mounted.unmount();
    }
  });
});

test('handleSelectQaCitation preserves MinerU block selection when flatBlocks matches and handles invalid/missing pageIndex', async () => {
  await withReactHookHarness(async ({ mount }) => {
    const statuses: string[] = [];
    const activatedBlocks: PositionedMineruBlock[] = [];
    let pdfHighlightSignal = 0;

    const matchingBlock = makeBlock({ blockId: 'p5-b2', pageIndex: 4 });
    const baseState = {
      activeQaPreset: null,
      assistantDetached: false,
      bumpChatFocusSignal: () => undefined,
      capturingScreenshot: false,
      currentDocument: makeItem({ itemKey: 'paper-mineru', workspaceId: 'ws-mineru' }),
      flatBlocks: [matchingBlock],
      lRef: { current: (zh: string) => zh },
      localeRef: { current: 'zh-CN' },
      pdfSource: { kind: 'local-path', path: 'C:/papers/paper.pdf' },
      setActiveBlockId: () => undefined,
      setActivePdfHighlight: () => undefined,
      setAssistantActivePanel: () => undefined,
      setCapturingScreenshot: () => undefined,
      setHoveredBlockId: () => undefined,
      setPdfHighlightSignal: (updater: (current: number) => number) => {
        pdfHighlightSignal = updater(pdfHighlightSignal);
      },
      setQaAttachments: () => undefined,
      setQaError: () => undefined,
      setQaInput: () => undefined,
      setStatusMessage: (msg: string) => {
        statuses.push(msg);
      },
      setWorkspaceStage: () => undefined,
    };

    const mounted = await mount(baseState, {
      activateBlock: (block: PositionedMineruBlock, status: string) => {
        activatedBlocks.push(block);
        statuses.push(status);
      },
      pdfPageCount: 20,
    });
    try {
      // 1. Existing MinerU block matching stays untouched.
      mounted.current.handleSelectQaCitation({
        id: 'cite:1',
        label: '1',
        sourceType: 'mineru-markdown',
        pageIndex: 4,
        blockId: 'p5-b2',
        paperId: 'paper-mineru',
      });
      assert.equal(activatedBlocks.length, 1);
      assert.equal(activatedBlocks[0].blockId, 'p5-b2');
      assert.equal(pdfHighlightSignal, 0);

      // 2. Out-of-range pageIndex is rejected cleanly when pdfPageCount is known.
      mounted.current.handleSelectQaCitation({
        id: 'cite:2',
        label: '2',
        sourceType: 'pdf-text',
        pageIndex: 25,
        blockId: null,
        paperId: 'paper-mineru',
      });
      assert.equal(pdfHighlightSignal, 0);
      assert.match(statuses.at(-1) ?? '', /超出当前 PDF 范围/);

      // 3. Missing pageIndex and unmatched blockId keeps the original error message.
      mounted.current.handleSelectQaCitation({
        id: 'cite:3',
        label: '3',
        sourceType: 'mineru-markdown',
        pageIndex: null,
        blockId: 'missing-block',
        paperId: 'paper-mineru',
      });
      assert.equal(pdfHighlightSignal, 0);
      assert.match(statuses.at(-1) ?? '', /未找到引用 3 对应的结构块/);
    } finally {
      await mounted.unmount();
    }
  });
});

// ===========================================================================
// (b) PreparedRagDocument cache in localRag.ts
// ===========================================================================

test('PreparedRagDocument cache avoids redundant prepareReaderRagDocument work and recomputes on signature/version changes', () => {
  localRag.clearPreparedRagDocumentCache();
  assert.equal(localRag.getPreparedRagDocumentCacheSize(), 0);

  let prepareCalls = 0;
  const spyPrepare = (input: any) => {
    prepareCalls += 1;
    return localRag.prepareReaderRagDocument(input);
  };

  const docItem = makeItem({ itemKey: 'doc-cache-1' });
  const blocks = [makeBlock({ blockId: 'b-1', pageIndex: 0 })];
  const baseInput = {
    item: docItem,
    settings: { ragSourceMode: 'mineru-preferred' as const },
    mineruBlocks: blocks,
    mineruDocumentText: 'Rotor wake vortex interaction.',
    pdfDocumentText: '# Page 1\nRotor wake vortex interaction.',
    prepareFn: spyPrepare,
  };

  // First call computes and populates the cache.
  const first = localRag.getCachedPreparedRagDocument(baseInput);
  assert.equal(prepareCalls, 1);
  assert.equal(localRag.getPreparedRagDocumentCacheSize(), 1);

  // Repeated call with same (documentKey, sourceSignature, extractorVersion) returns cached reference without re-chunking.
  const second = localRag.getCachedPreparedRagDocument(baseInput);
  assert.equal(prepareCalls, 1);
  assert.equal(second, first);

  // New array instance with identical content still hits cache.
  const third = localRag.getCachedPreparedRagDocument({
    ...baseInput,
    mineruBlocks: [makeBlock({ blockId: 'b-1', pageIndex: 0 })],
  });
  assert.equal(prepareCalls, 1);
  assert.equal(third, first);

  // Changing source text / signature invalidates and recomputes.
  const updatedText = localRag.getCachedPreparedRagDocument({
    ...baseInput,
    mineruDocumentText: 'Updated rotor blade pitch dynamics.',
  });
  assert.equal(prepareCalls, 2);
  assert.notEqual(updatedText, first);

  // Changing explicit sourceSignature recomputes.
  const customSig = localRag.getCachedPreparedRagDocument({
    ...baseInput,
    sourceSignature: 'custom-sig-v2',
  });
  assert.equal(prepareCalls, 3);
  assert.notEqual(customSig, first);

  // Changing extractorVersion recomputes.
  const bumpedVersion = localRag.getCachedPreparedRagDocument({
    ...baseInput,
    extractorVersion: `${localRag.MINERU_RAG_EXTRACTOR_VERSION}-next`,
  });
  assert.equal(prepareCalls, 4);
  assert.notEqual(bumpedVersion, first);

  // Bounded LRU cache caps at 24 entries.
  localRag.clearPreparedRagDocumentCache();
  for (let i = 0; i < 30; i += 1) {
    localRag.getCachedPreparedRagDocument({
      ...baseInput,
      item: makeItem({ itemKey: `doc-lru-${i}`, workspaceId: `ws-lru-${i}` }),
    });
  }
  assert.equal(localRag.getPreparedRagDocumentCacheSize(), 24);

  // Key format includes (documentKey, sourceSignature, extractorVersion).
  assert.equal(
    localRag.buildPreparedRagDocumentCacheKey({
      documentKey: 'doc-1',
      sourceSignature: 'sig-a',
      extractorVersion: 'v7',
    }),
    'doc-1::sig-a::v7',
  );

  localRag.clearPreparedRagDocumentCache();
  assert.equal(localRag.getPreparedRagDocumentCacheSize(), 0);
});

// ===========================================================================
// (c) buildPaperSummarySourceKey includes modelKey
// ===========================================================================

test('buildPaperSummarySourceKey produces distinct keys for different modelKey values while preserving backward compatibility', () => {
  const paper = makeItem({ itemKey: 'paper-model-1' });
  const signature = computeMineruBlocksContentSignature([makeBlock()]);

  const legacyNoModel = buildPaperSummarySourceKey({
    item: paper,
    promptVersion: 'summary-prompt-v6',
    summaryLanguage: 'Chinese',
    summarySourceMode: 'mineru-markdown',
    mineruContentSignature: signature,
  });
  assert.equal(
    legacyNoModel,
    `paper-model-1::summary-prompt-v6::Chinese::mineru-markdown::${signature}`,
  );

  const keyGpt4o = buildPaperSummarySourceKey({
    item: paper,
    promptVersion: 'summary-prompt-v6',
    summaryLanguage: 'Chinese',
    summarySourceMode: 'mineru-markdown',
    mineruContentSignature: signature,
    modelKey: 'gpt-4o',
  });
  const keyDeepSeek = buildPaperSummarySourceKey({
    item: paper,
    promptVersion: 'summary-prompt-v6',
    summaryLanguage: 'Chinese',
    summarySourceMode: 'mineru-markdown',
    mineruContentSignature: signature,
    modelKey: 'deepseek-reasoner',
  });

  assert.notEqual(keyGpt4o, keyDeepSeek);
  assert.notEqual(keyGpt4o, legacyNoModel);
  assert.match(keyGpt4o, /::model:gpt-4o$/);
  assert.match(keyDeepSeek, /::model:deepseek-reasoner$/);

  // Also works for pdf-text mode.
  const pdfKeyA = buildPaperSummarySourceKey({
    item: paper,
    promptVersion: 'summary-prompt-v6',
    summaryLanguage: 'English',
    summarySourceMode: 'pdf-text',
    pdfSignature: 'local:C:/papers/a.pdf',
    modelKey: 'claude-sonnet-4',
  });
  const pdfKeyB = buildPaperSummarySourceKey({
    item: paper,
    promptVersion: 'summary-prompt-v6',
    summaryLanguage: 'English',
    summarySourceMode: 'pdf-text',
    pdfSignature: 'local:C:/papers/a.pdf',
    modelKey: 'gemini-2.5-pro',
  });
  assert.notEqual(pdfKeyA, pdfKeyB);
  assert.match(pdfKeyA, /::model:claude-sonnet-4$/);

  // buildSummaryModelKey normalizes trailing slash and distinguishes endpoints/models.
  assert.equal(
    buildSummaryModelKey({ baseUrl: 'https://api.openai.com/v1/', model: 'gpt-4o', apiMode: 'chat_completions' }),
    'https://api.openai.com/v1|gpt-4o|chat_completions',
  );
  assert.equal(buildSummaryModelKey(null), '');
});

// ===========================================================================
// (d) RagRetrievalResult sectionId & sectionPath typing + localRag preservation
// ===========================================================================

test('RagRetrievalResult accepts optional sectionId/sectionPath and localRag preserves them from backend search', async () => {
  localRag.clearPreparedRagDocumentCache();

  // Compile-time & runtime shape checks for string[], JSON string, and null.
  const arraySectionResult: RagRetrievalResult = {
    documentKey: 'paper-sec-1',
    chunkId: 'c:0',
    sourceType: 'mineru-markdown',
    pageIndex: 2,
    blockId: 'p3-b1',
    sectionId: 'sec-3.2',
    sectionPath: ['Chapter 3', '3.2 Hover Performance'],
    text: 'Hover thrust depends on blade loading.',
    score: 0.12,
    vectorDistance: 0.12,
    channels: ['vector', 'fts'],
  };
  const jsonStringSectionResult: RagRetrievalResult = {
    documentKey: 'paper-sec-1',
    chunkId: 'c:1',
    sourceType: 'mineru-markdown',
    pageIndex: 3,
    blockId: 'p4-b0',
    sectionId: 'sec-3.3',
    sectionPath: JSON.stringify(['Chapter 3', '3.3 Induced Power']),
    text: 'Induced power varies with disk loading.',
    score: 0.18,
    vectorDistance: 0.18,
    channels: ['vector', 'fts'],
  };
  const nullSectionResult: RagRetrievalResult = {
    documentKey: 'paper-sec-1',
    chunkId: 'c:2',
    sourceType: 'pdf-text',
    pageIndex: 0,
    blockId: null,
    sectionId: null,
    sectionPath: null,
    text: 'Preface text',
    score: 0.25,
  };

  assert.equal(arraySectionResult.sectionId, 'sec-3.2');
  assert.deepEqual(arraySectionResult.sectionPath, ['Chapter 3', '3.2 Hover Performance']);
  assert.equal(jsonStringSectionResult.sectionPath, '["Chapter 3","3.3 Induced Power"]');
  assert.equal(nullSectionResult.sectionId, null);

  // Verify end-to-end preservation through resolveLocalRag.
  const embedding = {
    baseUrl: 'https://example.test/v1',
    apiKey: 'test-key',
    model: 'text-embedding-3-small',
    dimensions: 3,
    timeoutSeconds: 30,
  };
  const modelKey = localRag.buildRagEmbeddingModelKey(embedding);
  const paper = makeItem({ itemKey: 'paper-sec-1', workspaceId: 'paper-sec-1' });
  const blocks = [
    makeBlock({
      blockId: 'p3-b1',
      pageIndex: 2,
      content: { paragraph_content: [{ type: 'text', content: 'Hover thrust depends on blade loading.' }] },
    }),
  ];
  const prepared = localRag.prepareReaderRagDocument({
    item: paper,
    settings: { ragSourceMode: 'mineru-markdown' },
    mineruBlocks: blocks,
    mineruDocumentText: 'Hover thrust depends on blade loading.',
    pdfDocumentText: '',
  });
  const readyStatus = {
    documentKey: prepared.documentKey,
    sourceType: 'mineru-markdown',
    sourceSignature: prepared.sources[0].sourceSignature,
    embeddingModelKey: modelKey,
    embeddingDimension: 3,
    totalChunkCount: prepared.sources[0].chunks.length,
    chunkCount: prepared.sources[0].chunks.length,
    indexedChunkCount: prepared.sources[0].chunks.length,
    indexedAt: 1,
    status: 'ready',
    extractorVersion: localRag.MINERU_RAG_EXTRACTOR_VERSION,
  };

  const bridge = installBridge({
    rag_get_document_index_status: () => readyStatus,
    rag_embed_text: () => [0.1, 0.2, 0.3],
    rag_retrieve_document_chunks: () => ({
      results: [arraySectionResult, jsonStringSectionResult],
      ftsStatus: 'searched',
      ftsHitCount: 2,
    }),
  });

  try {
    const resolved = await localRag.resolveLocalRag({
      item: paper,
      settings: {
        localRagEnabled: true,
        localRagTopK: 6,
        ragSourceMode: 'mineru-markdown',
        embeddingBatchSize: 24,
      },
      embedding,
      question: 'Hover thrust',
      mineruBlocks: blocks,
      mineruDocumentText: 'Hover thrust depends on blade loading.',
      pdfDocumentText: '',
    });

    assert.equal(resolved.kind, 'retrieved');
    if (resolved.kind !== 'retrieved') return;

    const firstHit = resolved.retrievals.find((r: RagRetrievalResult) => r.chunkId === 'c:0');
    const secondHit = resolved.retrievals.find((r: RagRetrievalResult) => r.chunkId === 'c:1');
    assert.ok(firstHit);
    assert.equal(firstHit.sectionId, 'sec-3.2');
    assert.deepEqual(firstHit.sectionPath, ['Chapter 3', '3.2 Hover Performance']);
    assert.ok(secondHit);
    assert.equal(secondHit.sectionId, 'sec-3.3');
    assert.equal(secondHit.sectionPath, '["Chapter 3","3.3 Induced Power"]');
  } finally {
    bridge.restore();
    localRag.clearPreparedRagDocumentCache();
  }
});

// ===========================================================================
// (e) ensurePreparedSourceIndexed differential resume from status === 'failed'
// ===========================================================================

test('ensurePreparedSourceIndexed queries ragListIndexedChunkIds and skips preserved chunks when retrying after failed status', async () => {
  const embedding = {
    baseUrl: 'https://example.test/v1',
    apiKey: 'test-key',
    model: 'text-embedding-3-small',
    dimensions: 3,
    timeoutSeconds: 30,
  };
  const modelKey = localRag.buildRagEmbeddingModelKey(embedding);
  const embeddedChunkIds: string[] = [];

  const bridge = installBridge({
    rag_get_document_index_status: () => ({
      documentKey: 'book-resume-1',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-resume',
      embeddingModelKey: modelKey,
      embeddingDimension: 3,
      totalChunkCount: 3,
      chunkCount: 2,
      indexedChunkCount: 2,
      indexedAt: 100,
      lexicalReadyAt: 90,
      status: 'failed',
      lastError: '429 Too Many Requests',
      failedAt: 100,
      cooldownUntil: 0,
      extractorVersion: localRag.MINERU_RAG_EXTRACTOR_VERSION,
    }),
    rag_list_indexed_chunk_ids: () => ['chunk-0', 'chunk-1'],
    rag_embed_chunks: (args) => {
      for (const chunk of args.request.chunks) {
        embeddedChunkIds.push(chunk.chunkId);
      }
      return args.request.chunks.map((chunk: any) => ({ ...chunk, embedding: [0.1, 0.2, 0.3] }));
    },
    rag_attach_chunk_vectors: ({ request }) => ({
      status: 'pending',
      lexicalReadyAt: 90,
      totalChunkCount: request.totalChunkCount ?? 3,
      indexedChunkCount: 2 + request.chunks.length,
      attachedChunkIds: request.chunks.map((chunk: any) => chunk.chunkId),
      missingChunkIds: [],
    }),
    rag_finalize_document_index: () => null,
  });

  try {
    const result = await localRag.ensurePreparedSourceIndexed({
      documentKey: 'book-resume-1',
      title: 'Long Textbook',
      sourceType: 'mineru-markdown',
      sourceSignature: 'sig-resume',
      extractorVersion: localRag.MINERU_RAG_EXTRACTOR_VERSION,
      chunks: [
        { chunkId: 'chunk-0', chunkIndex: 0, pageIndex: 0, text: 'Chunk 0' },
        { chunkId: 'chunk-1', chunkIndex: 1, pageIndex: 1, text: 'Chunk 1' },
        { chunkId: 'chunk-2', chunkIndex: 2, pageIndex: 2, text: 'Chunk 2' },
      ],
      embedding,
      batchSize: 2,
      force: true,
    });

    assert.equal(result.outcome, 'ready');
    assert.equal(
      bridge.calls.some((call) => call.command === 'rag_list_indexed_chunk_ids'),
      true,
      'must query preserved chunk IDs on retry after failure',
    );
    assert.deepEqual(
      embeddedChunkIds,
      ['chunk-2'],
      'must only embed missing chunk-2 and skip preserved chunk-0 & chunk-1',
    );
  } finally {
    bridge.restore();
  }
});
