import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

import type {
  PositionedMineruBlock,
  QaModelPreset,
  RagChunkInput,
  RagRetrievalResult,
  ReaderSettings,
  WorkspaceItem,
} from '../src/types/reader.ts';

test.after(stopEsbuild);

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);

// Bundle the frontend retrieval wiring stack once so tests exercise real module integration.
const wiredBundle = await build({
  stdin: {
    contents: `
      export {
        buildRagEmbeddingModelKey,
        getRagChunkContext,
        normalizeRagRetrievalDiagnostics,
        normalizeRagRetrievalResult,
        ragGetChunkContext,
        ragRetrieveDocumentChunks,
        ragRetrieveDocumentChunksWithDiagnostics,
        ragRetrieveKeywordChunks,
        ragRetrieveKeywordChunksWithDiagnostics,
        rerankRagChunks,
        retrieveRagDocumentChunks,
        retrieveRagDocumentChunksWithDiagnostics,
        retrieveRagKeywordChunks,
        retrieveRagKeywordChunksWithDiagnostics,
      } from './src/services/rag';
      export {
        buildQaRerankConfig as buildQaRerankConfigFromLocalRag,
        clearPreparedRagDocumentCache,
        getLocalRagChunkContext,
        resolveLocalRag,
        resolveScopedLocalRag,
      } from './src/services/localRag';
      export {
        buildRagContextText,
        filterRelevantRetrievals,
        mergeHybridSourceRetrievals,
        MINERU_RAG_EXTRACTOR_VERSION,
        prepareReaderRagDocument,
      } from './src/features/reader/readerRag';
      export {
        attachRetrievalMetadataToQaContext,
        buildQaRerankConfig,
        buildRangeFilterFromQaDirectives,
        createQaAdaptiveStreamTracker,
        evaluateQueryRewriteShortCircuit,
        extractRetrievalTraceMetadata,
        isAmbiguousBarePronounQuestion,
        mergeRetrievalMetaIntoTrace,
        resolveQaQueryWithShortCircuit,
        shouldShortCircuitQueryRewrite,
      } from './src/features/reader/hooks/qaHookHelpers';
      export {
        resetAppSettingsCache,
      } from './src/app/settings/appSettingsCache';
    `,
    resolveDir: repoRoot,
    loader: 'ts',
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  external: ['react', 'react/*', 'react-dom', 'react-dom/*'],
  write: false,
  logLevel: 'silent',
});

const mod = { exports: {} as Record<string, any> };
new Function('require', 'module', 'exports', wiredBundle.outputFiles[0].text)(
  require,
  mod,
  mod.exports,
);

const {
  buildRagEmbeddingModelKey,
  getRagChunkContext,
  ragGetChunkContext,
  ragRetrieveDocumentChunks,
  ragRetrieveDocumentChunksWithDiagnostics,
  ragRetrieveKeywordChunks,
  ragRetrieveKeywordChunksWithDiagnostics,
  rerankRagChunks,
  retrieveRagDocumentChunks,
  retrieveRagKeywordChunks,
  buildQaRerankConfigFromLocalRag,
  clearPreparedRagDocumentCache,
  getLocalRagChunkContext,
  resolveLocalRag,
  resolveScopedLocalRag,
  buildRagContextText,
  filterRelevantRetrievals,
  mergeHybridSourceRetrievals,
  MINERU_RAG_EXTRACTOR_VERSION,
  prepareReaderRagDocument,
  buildQaRerankConfig,
  buildRangeFilterFromQaDirectives,
  createQaAdaptiveStreamTracker,
  evaluateQueryRewriteShortCircuit,
  extractRetrievalTraceMetadata,
  isAmbiguousBarePronounQuestion,
  resolveQaQueryWithShortCircuit,
  shouldShortCircuitQueryRewrite,
  resetAppSettingsCache,
} = mod.exports;

const EMBEDDING = {
  baseUrl: 'https://embed.example.test/v1',
  apiKey: 'embed-secret',
  model: 'text-embedding-3-small',
  dimensions: 3,
  timeoutSeconds: 30,
};
const MODEL_KEY = buildRagEmbeddingModelKey(EMBEDDING);

const QA_PRESET: QaModelPreset = {
  id: 'preset-qa-main',
  label: 'Main QA',
  baseUrl: 'https://chat.example.test/v1',
  apiKey: 'qa-secret',
  model: 'gpt-4o-mini',
  apiMode: 'chat_completions',
};

function makeItem(overrides: Partial<WorkspaceItem> = {}): WorkspaceItem {
  return {
    itemKey: overrides.itemKey ?? 'paper-r3-1',
    workspaceId: overrides.workspaceId ?? 'native-library:paper-r3-1',
    source: overrides.source ?? 'native-library',
    groupKey: overrides.groupKey ?? 'group-1',
    title: overrides.title ?? 'Helicopter Rotor Dynamics',
    creators: overrides.creators ?? 'Author A',
    year: overrides.year ?? '2026',
    itemType: overrides.itemType ?? 'book',
    localPdfPath: overrides.localPdfPath ?? 'C:/papers/rotor-dynamics.pdf',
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
      paragraph_content: [{ type: 'text', content: 'Rotor wake turbulence damping analysis.' }],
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
        if (!handler) throw new Error(`Unexpected IPC invoke: ${command}`);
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

// ===========================================================================
// 1. src/services/rag.ts IPC forwarding & metadata normalization
// ===========================================================================

test('rag.ts forwards boundary on rag_get_chunk_context and range/rerank/xref/autoMerge on retrieve & keyword calls', async () => {
  assert.equal(getRagChunkContext, ragGetChunkContext);
  assert.equal(retrieveRagDocumentChunks, ragRetrieveDocumentChunks);
  assert.equal(retrieveRagKeywordChunks, ragRetrieveKeywordChunks);

  const bridge = installBridge({
    rag_get_chunk_context: ({ request }) => ({
      status: 'ready',
      sectionPath: ['Chapter 3', '3.2 Damping'],
      slices: [
        {
          chunkId: request.chunkId,
          chunkIndex: 1,
          pageIndex: 12,
          blockId: 'b12',
          text: 'Damping derivation',
          position: 'hit',
        },
      ],
      hasMoreBefore: false,
      hasMoreAfter: false,
      truncated: false,
      truncationReason: null,
    }),
    rag_retrieve_document_chunks: ({ request }) => {
      const sampleRow = {
        documentKey: request.documentKey ?? 'paper-1',
        chunkId: 'c-top',
        sourceType: 'mineru-markdown',
        pageIndex: 42,
        blockId: 'b-42',
        sectionId: 'sec-3.2',
        sectionPath: ['Chapter 3', '3.2 Damping'],
        text: 'Merged section body',
        score: 0.08,
        rerankScore: 0.94,
        rerankRank: 0,
        autoMerged: true,
        mergedChunkIds: ['c-41', 'c-42'],
      };
      const sampleXref = {
        documentKey: request.documentKey ?? 'paper-1',
        chunkId: 'c-eq-321',
        sourceType: 'mineru-markdown',
        pageIndex: 40,
        blockId: 'b-eq',
        text: '$$\\zeta = c / c_c \\tag{3.2.1}$$',
        score: 0.35,
        xrefExpanded: true,
        xrefSourceChunkId: 'c-top',
        xrefTargetKind: 'equation',
        xrefTargetLabel: '3.2.1',
      };
      if (request.includeDiagnostics) {
        return {
          results: [sampleRow, sampleXref],
          ftsStatus: 'searched',
          ftsHitCount: 2,
          strongLexicalSignal: true,
          strongLexicalReason: 'exact-signal',
          rerankMode: 'http-api',
          rerankProvider: 'siliconflow',
          rerankModel: 'Qwen/Qwen3-Reranker-4B',
          rerankFallbackReason: null,
          rerankLatencyMs: 88,
          rerankCandidateCount: 36,
          xrefAddedCount: 1,
          autoMergedCount: 1,
          rangeFiltered: true,
        };
      }
      return [sampleRow, sampleXref];
    },
    rag_rerank_chunks: ({ request }) => ({
      ok: true,
      mode: 'http-api',
      provider: request.rerankConfig?.provider ?? 'siliconflow',
      model: request.rerankConfig?.model ?? 'Qwen/Qwen3-Reranker-4B',
      orderedIds: ['c2', 'c1'],
      items: [{ id: 'c2', text: 'B', rerankScore: 0.91 }],
      scores: { c2: 0.91 },
      latencyMs: 42,
      fallbackReason: null,
    }),
  });

  try {
    // 1a. Default boundary='section' and explicit boundary='document'
    await ragGetChunkContext({
      documentKey: 'paper-1',
      sourceType: 'mineru-markdown',
      chunkId: 'c-1',
      before: 1,
      after: 1,
    });
    await getRagChunkContext({
      documentKey: 'paper-1',
      sourceType: 'mineru-markdown',
      chunkId: 'c-1',
      boundary: 'document',
    });
    const ctxCalls = bridge.calls.filter((c) => c.command === 'rag_get_chunk_context');
    assert.equal(ctxCalls[0]?.args.request.boundary, 'section');
    assert.equal(ctxCalls[1]?.args.request.boundary, 'document');

    // 1b. Hybrid retrieve with range filter + rerank + xref + autoMerge + diagnostics normalization
    const diag = await ragRetrieveDocumentChunksWithDiagnostics({
      documentKey: 'paper-1',
      sourceType: 'mineru-markdown',
      queryEmbedding: [0.1, 0.2, 0.3],
      queryText: '式 (3.2.1) 阻尼',
      topK: 6,
      pageStart: 40,
      pageEnd: 45,
      sectionIds: ['sec-3.2'],
      sectionPathPrefix: 'Chapter 3',
      rerank: {
        enabled: true,
        provider: 'siliconflow',
        baseUrl: 'https://api.siliconflow.cn/v1/rerank',
        apiKey: 'sk-rr',
        model: 'Qwen/Qwen3-Reranker-4B',
        topN: 8,
      },
      enableXrefExpansion: true,
      enableAutoMerge: true,
    });

    const retrieveCall = bridge.calls.find((c) => c.command === 'rag_retrieve_document_chunks');
    assert.equal(retrieveCall?.args.request.pageStart, 40);
    assert.equal(retrieveCall?.args.request.pageEnd, 45);
    assert.deepEqual(retrieveCall?.args.request.sectionIds, ['sec-3.2']);
    assert.equal(retrieveCall?.args.request.sectionPathPrefix, 'Chapter 3');
    assert.equal(retrieveCall?.args.request.rerank.enabled, true);
    assert.equal(retrieveCall?.args.request.rerank.provider, 'siliconflow');
    assert.equal(retrieveCall?.args.request.enableXrefExpansion, true);
    assert.equal(retrieveCall?.args.request.enableAutoMerge, true);
    assert.equal(retrieveCall?.args.request.includeDiagnostics, true);

    assert.equal(diag.strongLexicalSignal, true);
    assert.equal(diag.strongLexicalReason, 'exact-signal');
    assert.equal(diag.rerankMode, 'http-api');
    assert.equal(diag.rerankProvider, 'siliconflow');
    assert.equal(diag.rerankModel, 'Qwen/Qwen3-Reranker-4B');
    assert.equal(diag.rerankFallbackReason, null);
    assert.equal(diag.rerankLatencyMs, 88);
    assert.equal(diag.rerankCandidateCount, 36);
    assert.equal(diag.xrefAddedCount, 1);
    assert.equal(diag.autoMergedCount, 1);
    assert.equal(diag.rangeFiltered, true);

    assert.equal(diag.results[0]?.rerankScore, 0.94);
    assert.equal(diag.results[0]?.rerankRank, 0);
    assert.equal(diag.results[0]?.autoMerged, true);
    assert.deepEqual(diag.results[0]?.mergedChunkIds, ['c-41', 'c-42']);
    assert.equal(diag.results[1]?.xrefExpanded, true);
    assert.equal(diag.results[1]?.xrefSourceChunkId, 'c-top');
    assert.equal(diag.results[1]?.xrefTargetKind, 'equation');
    assert.equal(diag.results[1]?.xrefTargetLabel, '3.2.1');

    // 1c. Keyword retrieve forwards mode='keyword' + range/xref/autoMerge cleanly
    const kwDiag = await ragRetrieveKeywordChunksWithDiagnostics({
      documentKey: 'paper-1',
      queryText: '式 (3.2.1)',
      topK: 4,
      pageStart: 40,
      pageEnd: 45,
      enableXrefExpansion: false,
      enableAutoMerge: false,
    });
    const kwCall = bridge.calls.filter((c) => c.command === 'rag_retrieve_document_chunks').at(-1);
    assert.equal(kwCall?.args.request.mode, 'keyword');
    assert.equal(kwCall?.args.request.includeDiagnostics, true);
    assert.equal(kwCall?.args.request.pageStart, 40);
    assert.equal(kwCall?.args.request.enableXrefExpansion, false);
    assert.equal(kwCall?.args.request.enableAutoMerge, false);
    assert.equal(kwDiag.strongLexicalSignal, true);

    // 1d. Direct rerankRagChunks IPC wrapper
    const reranked = await rerankRagChunks({
      query: 'turbulence damping',
      candidates: [
        { id: 'c1', text: 'A' },
        { id: 'c2', text: 'B' },
      ],
      topN: 5,
      rerankConfig: {
        enabled: true,
        provider: 'siliconflow',
        model: 'Qwen/Qwen3-Reranker-4B',
      },
      timeoutMs: 8000,
    });
    const rerankCall = bridge.calls.find((c) => c.command === 'rag_rerank_chunks');
    assert.equal(rerankCall?.args.request.query, 'turbulence damping');
    assert.equal(rerankCall?.args.request.topN, 5);
    assert.equal(rerankCall?.args.request.timeoutMs, 8000);
    assert.equal(reranked.mode, 'http-api');
    assert.deepEqual(reranked.orderedIds, ['c2', 'c1']);
  } finally {
    bridge.restore();
  }
});

// ===========================================================================
// 2. buildQaRerankConfig mapping (disabled / HTTP API / LLM fallback / clamping)
// ===========================================================================

test('buildQaRerankConfig maps disabled, HTTP API, and LLM fallback modes cleanly', () => {
  assert.equal(buildQaRerankConfig, buildQaRerankConfigFromLocalRag);

  // Disabled -> null
  assert.equal(
    buildQaRerankConfig(
      {
        rerankEnabled: false,
        rerankProvider: 'siliconflow',
        rerankBaseUrl: 'https://api.siliconflow.cn/v1/rerank',
        rerankModel: 'Qwen/Qwen3-Reranker-4B',
        rerankLlmFallbackEnabled: true,
        rerankTopN: 8,
      },
      'sk-rr',
      QA_PRESET,
    ),
    null,
  );

  // HTTP API mode without LLM fallback
  const httpConfig = buildQaRerankConfig(
    {
      rerankEnabled: true,
      rerankProvider: 'openai-compatible' as ReaderSettings['rerankProvider'],
      rerankBaseUrl: ' https://rerank.custom.test/v1/rerank ',
      rerankModel: ' bge-reranker-v2-m3 ',
      rerankLlmFallbackEnabled: false,
      rerankTopN: 99,
    },
    ' sk-custom-rerank ',
    QA_PRESET,
  );
  assert.deepEqual(httpConfig, {
    enabled: true,
    provider: 'custom',
    baseUrl: 'https://rerank.custom.test/v1/rerank',
    apiKey: 'sk-custom-rerank',
    model: 'bge-reranker-v2-m3',
    llmFallbackEnabled: false,
    topN: 30,
    llmFallbackConfig: null,
  });

  // LLM fallback mode with blank rerankApiKey
  const llmFallbackConfig = buildQaRerankConfig(
    {
      rerankEnabled: true,
      rerankProvider: 'dashscope',
      rerankBaseUrl: '',
      rerankModel: '',
      rerankLlmFallbackEnabled: true,
      rerankTopN: 0,
    },
    '   ',
    QA_PRESET,
  );
  assert.deepEqual(llmFallbackConfig, {
    enabled: true,
    provider: 'dashscope',
    llmFallbackEnabled: true,
    topN: 1,
    llmFallbackConfig: {
      baseUrl: 'https://chat.example.test/v1',
      apiKey: 'qa-secret',
      model: 'gpt-4o-mini',
      apiMode: 'chat_completions',
      presetId: 'preset-qa-main',
    },
  });
});

// ===========================================================================
// 3. shouldShortCircuitQueryRewrite & resolveQaQueryWithShortCircuit
// ===========================================================================

test('shouldShortCircuitQueryRewrite skips explicit structural queries and strong lexical probes, but still rewrites bare pronouns', async () => {
  // Explicit structural signals short-circuit immediately without needing any probe.
  for (const query of [
    '请解释式 (3.2.1) 中的湍流阻尼项',
    'Explain Eq. 4.12 in detail',
    '式(A.12)的物理含义是什么',
    'Table 7.4 的实验对比数据是什么',
    '图 12.2 展示了哪种收敛趋势',
    'Sec. 3.2 的核心边界条件是什么',
    '第3章讨论的旋翼动力学模型',
    '推导 (12.104)',
  ]) {
    const decision = evaluateQueryRewriteShortCircuit(query);
    assert.equal(decision.shortCircuit, true, `expected structural short-circuit for: ${query}`);
    assert.equal(decision.reason, 'explicit-structural-signal');
    assert.equal(shouldShortCircuitQueryRewrite(query), true);
  }

  // Ambiguous bare pronouns with zero specific anchors MUST NOT short-circuit even if a probe claims strong.
  for (const ambiguous of [
    '它是什么意思',
    '它是什么',
    '这个怎么算？',
    'What does it mean?',
    'Explain this in detail',
    '展开说说',
  ]) {
    assert.equal(isAmbiguousBarePronounQuestion(ambiguous), true, `expected bare pronoun: ${ambiguous}`);
    assert.equal(
      shouldShortCircuitQueryRewrite(ambiguous, {
        strongLexicalProbe: { strong: true, reason: 'bm25-lead' },
      }),
      false,
      `must NOT short-circuit bare pronoun: ${ambiguous}`,
    );
  }

  // Year in parentheses `(2024)` is NOT a formula signal.
  assert.equal(shouldShortCircuitQueryRewrite('(2024)年的对比结果是什么'), false);

  // Domain-anchored follow-up short-circuits when strong BM25 lexical probe reports strong=true.
  assert.equal(
    shouldShortCircuitQueryRewrite('湍流阻尼项怎么计算', {
      strongLexicalProbe: { strong: true, reason: 'bm25-lead' },
    }),
    true,
  );
  assert.equal(
    shouldShortCircuitQueryRewrite('这个湍流阻尼项怎么计算', {
      strongLexicalProbe: { strong: true, reason: 'bm25-lead' },
    }),
    true,
  );
  assert.equal(
    shouldShortCircuitQueryRewrite('湍流阻尼项怎么计算', {
      strongLexicalProbe: { strong: false, reason: null },
    }),
    false,
  );

  // End-to-end orchestrator checks: zero probe & zero rewrite on explicit formula,
  // 1 probe & zero rewrite on strong BM25 hit, 0 probe & 1 rewrite on bare pronoun.
  const history = [
    { role: 'user' as const, content: '请介绍这篇论文的湍流模型' },
    { role: 'assistant' as const, content: '论文在第3章引入了带阻尼项的湍流封闭模型。' },
  ];

  let probeCalls = 0;
  let rewriteCalls = 0;
  const formulaRes = await resolveQaQueryWithShortCircuit({
    question: '请解释式 (3.2.1) 中的湍流阻尼项',
    history,
    enabled: true,
    canProbeLexical: true,
    probeLexical: async () => {
      probeCalls += 1;
      return { strong: true, reason: 'exact-signal' };
    },
    rewrite: async () => {
      rewriteCalls += 1;
      return { query: 'rewritten', rewritten: true };
    },
  });
  assert.equal(formulaRes.shortCircuited, true);
  assert.equal(probeCalls, 0, 'explicit structural signal must skip lexical probe');
  assert.equal(rewriteCalls, 0, 'explicit structural signal must skip LLM rewrite');

  const bm25Res = await resolveQaQueryWithShortCircuit({
    question: '湍流阻尼项怎么计算',
    history,
    enabled: true,
    canProbeLexical: true,
    probeLexical: async () => {
      probeCalls += 1;
      return { strong: true, reason: 'bm25-lead' };
    },
    rewrite: async () => {
      rewriteCalls += 1;
      return { query: 'rewritten', rewritten: true };
    },
  });
  assert.equal(bm25Res.shortCircuited, true);
  assert.equal(bm25Res.shortCircuitReason, 'bm25-lead');
  assert.equal(probeCalls, 1);
  assert.equal(rewriteCalls, 0, 'strong BM25 probe must skip LLM rewrite');

  const pronounRes = await resolveQaQueryWithShortCircuit({
    question: '它是什么意思',
    history,
    enabled: true,
    canProbeLexical: true,
    probeLexical: async () => {
      probeCalls += 1;
      return { strong: true, reason: 'bm25-lead' };
    },
    rewrite: async () => {
      rewriteCalls += 1;
      return { query: '湍流封闭模型是什么意思', rewritten: true };
    },
  });
  assert.equal(pronounRes.shortCircuited, false);
  assert.equal(pronounRes.retrievalQuestion, '湍流封闭模型是什么意思');
  assert.equal(pronounRes.rewrittenQuery, '湍流封闭模型是什么意思');
  assert.equal(probeCalls, 1, 'bare pronoun must skip lexical probe and go directly to rewrite');
  assert.equal(rewriteCalls, 1);
});

// ===========================================================================
// 4. localRag.ts & readerRag.ts: range filters, rerank, 1-hop xref, autoMerge, boundary
// ===========================================================================

test('readerRag preserves rerank order and 1-hop xref hits, deduplicates autoMerged fragments, and honors contextBoundary', () => {
  const chunks: RagChunkInput[] = [
    { chunkId: 'sec1:0', chunkIndex: 0, pageIndex: 0, blockId: 'b0', sectionId: 'sec-1', sectionPath: ['Section 1'], text: 'Section 1 opening.' },
    { chunkId: 'sec2:0', chunkIndex: 1, pageIndex: 1, blockId: 'b1', sectionId: 'sec-2', sectionPath: ['Section 2'], text: 'Section 2 first paragraph.' },
    { chunkId: 'sec2:1', chunkIndex: 2, pageIndex: 1, blockId: 'b2', sectionId: 'sec-2', sectionPath: ['Section 2'], text: 'Section 2 second paragraph.' },
    { chunkId: 'sec2:2', chunkIndex: 3, pageIndex: 2, blockId: 'b3', sectionId: 'sec-2', sectionPath: ['Section 2'], text: 'Section 2 third paragraph.' },
    { chunkId: 'sec3:0', chunkIndex: 4, pageIndex: 3, blockId: 'b4', sectionId: 'sec-3', sectionPath: ['Section 3'], text: 'Section 3 equation (3.2.1): $$\\zeta = 0.25 \\tag{3.2.1}$$' },
  ];

  // 4a. filterRelevantRetrievals preserves rerankRank order & keeps xrefExpanded beyond topK
  const rankedInput: RagRetrievalResult[] = [
    {
      documentKey: 'doc-1',
      chunkId: 'sec2:0',
      sourceType: 'mineru-markdown',
      pageIndex: 1,
      blockId: 'b1',
      sectionId: 'sec-2',
      sectionPath: ['Section 2'],
      text: 'Merged Section 2 full passage.',
      score: 0.45,
      vectorDistance: 0.9,
      rerankScore: 0.96,
      rerankRank: 0,
      autoMerged: true,
      mergedChunkIds: ['sec2:0', 'sec2:1', 'sec2:2'],
    },
    {
      documentKey: 'doc-1',
      chunkId: 'sec1:0',
      sourceType: 'mineru-markdown',
      pageIndex: 0,
      blockId: 'b0',
      sectionId: 'sec-1',
      sectionPath: ['Section 1'],
      text: 'Section 1 opening.',
      score: 0.05,
      vectorDistance: 0.05,
      rerankScore: 0.42,
      rerankRank: 1,
    },
    {
      documentKey: 'doc-1',
      chunkId: 'sec3:0',
      sourceType: 'mineru-markdown',
      pageIndex: 3,
      blockId: 'b4',
      sectionId: 'sec-3',
      sectionPath: ['Section 3'],
      text: 'Section 3 equation (3.2.1): $$\\zeta = 0.25 \\tag{3.2.1}$$',
      score: 0.85,
      vectorDistance: 0.95,
      xrefExpanded: true,
      xrefSourceChunkId: 'sec2:0',
      xrefTargetKind: 'equation',
      xrefTargetLabel: '3.2.1',
    },
  ];

  const filtered = filterRelevantRetrievals(rankedInput, 1, { isRrfScored: true });
  assert.deepEqual(
    filtered.map((r: RagRetrievalResult) => r.chunkId),
    ['sec2:0', 'sec3:0'],
    'top-1 primary reranked hit + 1-hop xref hit must both survive topK=1 filtering',
  );

  // 4b. mergeHybridSourceRetrievals keeps xrefExpanded alongside topK
  const hybrid = mergeHybridSourceRetrievals(
    [{ sourceType: 'mineru-markdown', ftsHitCount: 2, results: rankedInput }],
    1,
  );
  assert.deepEqual(hybrid.map((r: RagRetrievalResult) => r.chunkId), ['sec2:0', 'sec3:0']);

  // 4c. buildRagContextText does NOT double-expand autoMerged chunk, drops duplicate child chunk,
  //     keeps xrefExpanded chunk, and surfaces metadata on citations.
  const context = buildRagContextText({
    results: [
      rankedInput[0],
      {
        documentKey: 'doc-1',
        chunkId: 'sec2:1',
        sourceType: 'mineru-markdown',
        pageIndex: 1,
        blockId: 'b2',
        sectionId: 'sec-2',
        text: 'Section 2 second paragraph.',
        score: 0.2,
      },
      rankedInput[2],
    ],
    topK: 2,
    mineruBlocks: [],
    preparedSources: [{ sourceType: 'mineru-markdown', sourceSignature: 'sig', chunks }],
    documentKey: 'doc-1',
  });

  assert.equal(context.sectionCount, 2, 'duplicate child sec2:1 must be deduplicated, xref sec3:0 kept');
  assert.equal(context.xrefAddedCount, 1);
  assert.equal(context.autoMergedCount, 1);
  assert.equal(
    context.retrievals.some((r: RagRetrievalResult) => r.retrievalRole === 'context' && r.expandedFrom === 'sec2:0'),
    false,
    'autoMerged section passage must NOT be double-expanded locally',
  );
  assert.match(context.documentText, /Xref equation 3\.2\.1/);
  assert.equal(context.citations[0]?.autoMerged, true);
  assert.deepEqual(context.citations[0]?.mergedChunkIds, ['sec2:0', 'sec2:1', 'sec2:2']);
  assert.equal(context.citations[0]?.rerankScore, 0.96);
  assert.equal(context.citations[1]?.xrefExpanded, true);
  assert.equal(context.citations[1]?.xrefTargetKind, 'equation');
  assert.equal(context.citations[1]?.xrefTargetLabel, '3.2.1');

  // 4d. contextBoundary='section' vs 'document' controls cross-section neighbor expansion
  const sectionBounded = buildRagContextText({
    results: [
      {
        documentKey: 'doc-1',
        chunkId: 'sec2:0',
        sourceType: 'mineru-markdown',
        pageIndex: 1,
        blockId: 'b1',
        sectionId: 'sec-2',
        text: 'Section 2 first paragraph.',
        score: 0.1,
      },
    ],
    topK: 1,
    mineruBlocks: [],
    preparedSources: [{ sourceType: 'mineru-markdown', sourceSignature: 'sig', chunks }],
    documentKey: 'doc-1',
    contextBoundary: 'section',
  });
  assert.equal(sectionBounded.documentText.includes('Section 1 opening.'), false);

  const documentBounded = buildRagContextText({
    results: [
      {
        documentKey: 'doc-1',
        chunkId: 'sec2:0',
        sourceType: 'mineru-markdown',
        pageIndex: 1,
        blockId: 'b1',
        sectionId: 'sec-2',
        text: 'Section 2 first paragraph.',
        score: 0.1,
      },
    ],
    topK: 1,
    mineruBlocks: [],
    preparedSources: [{ sourceType: 'mineru-markdown', sourceSignature: 'sig', chunks }],
    documentKey: 'doc-1',
    contextBoundary: 'document',
  });
  assert.equal(documentBounded.documentText.includes('Section 1 opening.'), true);
});

test('localRag resolveLocalRag, resolveScopedLocalRag, and getLocalRagChunkContext forward range/rerank/boundary and surface verification metadata', async () => {
  clearPreparedRagDocumentCache();
  const paper = makeItem({ itemKey: 'paper-r3-wire', workspaceId: 'paper-r3-wire' });
  const blocks = [
    makeBlock({
      blockId: 'p10-b1',
      pageIndex: 9,
      content: { paragraph_content: [{ type: 'text', content: 'Chapter 3 turbulence damping equation (3.2.1).' }] },
    }),
  ];
  const prepared = prepareReaderRagDocument({
    item: paper,
    settings: { ragSourceMode: 'mineru-markdown' },
    mineruBlocks: blocks,
    mineruDocumentText: 'Chapter 3 turbulence damping equation (3.2.1).',
    pdfDocumentText: '',
  });
  const readyStatus = {
    documentKey: prepared.documentKey,
    sourceType: 'mineru-markdown',
    sourceSignature: prepared.sources[0].sourceSignature,
    embeddingModelKey: MODEL_KEY,
    embeddingDimension: 3,
    totalChunkCount: prepared.sources[0].chunks.length,
    chunkCount: prepared.sources[0].chunks.length,
    indexedChunkCount: prepared.sources[0].chunks.length,
    indexedAt: 1,
    status: 'ready',
    extractorVersion: MINERU_RAG_EXTRACTOR_VERSION,
  };

  const retrieveRequests: any[] = [];
  const contextRequests: any[] = [];

  const bridge = installBridge({
    rag_get_document_index_status: () => readyStatus,
    rag_list_index_statuses: () => [readyStatus],
    rag_embed_text: () => [0.2, 0.3, 0.5],
    rag_get_chunk_context: ({ request }) => {
      contextRequests.push(request);
      return {
        status: 'ready',
        sectionPath: ['Chapter 3'],
        slices: [],
        hasMoreBefore: false,
        hasMoreAfter: false,
        truncated: false,
        truncationReason: null,
      };
    },
    rag_retrieve_document_chunks: ({ request }) => {
      retrieveRequests.push(request);
      return {
        results: [
          {
            documentKey: prepared.documentKey,
            chunkId: prepared.sources[0].chunks[0].chunkId,
            sourceType: 'mineru-markdown',
            pageIndex: 9,
            blockId: 'p10-b1',
            sectionId: 'sec-3',
            sectionPath: ['Chapter 3'],
            text: 'Chapter 3 turbulence damping equation (3.2.1).',
            score: 0.08,
            rerankScore: 0.92,
            rerankRank: 0,
            autoMerged: true,
            mergedChunkIds: [prepared.sources[0].chunks[0].chunkId],
          },
          {
            documentKey: prepared.documentKey,
            chunkId: 'xref-eq-321',
            sourceType: 'mineru-markdown',
            pageIndex: 8,
            blockId: 'p9-eq',
            text: '$$D = \\mu_t \\nabla^2 u \\tag{3.2.1}$$',
            score: 0.4,
            xrefExpanded: true,
            xrefSourceChunkId: prepared.sources[0].chunks[0].chunkId,
            xrefTargetKind: 'equation',
            xrefTargetLabel: '3.2.1',
          },
        ],
        ftsStatus: 'searched',
        ftsHitCount: 2,
        strongLexicalSignal: true,
        strongLexicalReason: 'bm25-lead',
        rerankMode: 'llm-listwise',
        rerankProvider: 'llm-listwise',
        rerankModel: 'gpt-4o-mini',
        rerankFallbackReason: 'rerank-api-not-configured',
        rerankLatencyMs: 120,
        rerankCandidateCount: 35,
        xrefAddedCount: 1,
        autoMergedCount: 1,
        rangeFiltered: true,
      };
    },
  });

  try {
    // 1. getLocalRagChunkContext defaults to boundary: 'section'
    await getLocalRagChunkContext({
      documentKey: prepared.documentKey,
      sourceType: 'mineru-markdown',
      chunkId: 'c-1',
    });
    assert.equal(contextRequests[0]?.boundary, 'section');

    // 2. Single-document resolveLocalRag forwards range filter & rerank config built from settings
    const single = await resolveLocalRag({
      item: paper,
      settings: {
        localRagEnabled: true,
        localRagTopK: 1,
        ragSourceMode: 'mineru-markdown',
        embeddingBatchSize: 24,
        rerankEnabled: true,
        rerankProvider: 'siliconflow',
        rerankBaseUrl: '',
        rerankModel: '',
        rerankLlmFallbackEnabled: true,
        rerankTopN: 8,
      },
      embedding: EMBEDDING,
      question: 'turbulence damping',
      mineruBlocks: blocks,
      mineruDocumentText: 'Chapter 3 turbulence damping equation (3.2.1).',
      pdfDocumentText: '',
      activeQaPreset: QA_PRESET,
      rangeFilter: { pageStart: 8, pageEnd: 12, sectionPathPrefix: 'Chapter 3' },
      contextBoundary: 'section',
    });

    assert.equal(single.kind, 'retrieved');
    if (single.kind !== 'retrieved') return;
    assert.equal(retrieveRequests[0]?.pageStart, 8);
    assert.equal(retrieveRequests[0]?.pageEnd, 12);
    assert.equal(retrieveRequests[0]?.sectionPathPrefix, 'Chapter 3');
    assert.equal(retrieveRequests[0]?.rerank?.enabled, true);
    assert.equal(retrieveRequests[0]?.rerank?.llmFallbackEnabled, true);
    assert.equal(retrieveRequests[0]?.rerank?.llmFallbackConfig?.model, 'gpt-4o-mini');
    assert.equal(retrieveRequests[0]?.enableXrefExpansion, true);
    assert.equal(retrieveRequests[0]?.enableAutoMerge, true);

    assert.equal(single.rerankMode, 'llm-listwise');
    assert.equal(single.rerankFallbackReason, 'rerank-api-not-configured');
    assert.equal(single.strongLexicalSignal, true);
    assert.equal(single.strongLexicalReason, 'bm25-lead');
    assert.equal(single.xrefAddedCount, 1);
    assert.equal(single.autoMergedCount, 1);
    assert.equal(single.rangeFiltered, true);
    assert.equal(single.citations.length, 2, '1-hop xref citation must survive localRagTopK=1');
    assert.equal(single.citations[1]?.xrefExpanded, true);

    // 3. Library scope forwards rangeFilter, rerank, xref/autoMerge and preserves metadata
    const library = await resolveScopedLocalRag({
      scope: { mode: 'library' },
      documents: [],
      libraryItems: [paper],
      settings: {
        localRagEnabled: true,
        localRagTopK: 1,
        ragSourceMode: 'mineru-markdown',
        embeddingBatchSize: 24,
      },
      embedding: EMBEDDING,
      question: 'turbulence damping',
      rangeFilter: { pageStart: 8, pageEnd: 12 },
      rerank: {
        enabled: true,
        provider: 'siliconflow',
        apiKey: 'sk-lib',
        topN: 6,
      },
    });
    assert.equal(library.resolution.kind, 'retrieved');
    if (library.resolution.kind !== 'retrieved') return;
    const libReq = retrieveRequests.at(-1);
    assert.equal(libReq?.pageStart, 8);
    assert.equal(libReq?.pageEnd, 12);
    assert.equal(libReq?.rerank?.apiKey, 'sk-lib');
    assert.equal(libReq?.enableXrefExpansion, true);
    assert.equal(libReq?.enableAutoMerge, true);
    assert.equal(library.resolution.rerankMode, 'llm-listwise');
    assert.equal(library.resolution.xrefAddedCount, 1);
    assert.equal(library.resolution.autoMergedCount, 1);
    assert.equal(library.resolution.citations.some((c: any) => c.xrefExpanded === true), true);
  } finally {
    bridge.restore();
    clearPreparedRagDocumentCache();
  }
});

// ===========================================================================
// 5. useQaStreaming integration: secrets snapshot rerank, short-circuit, trace metadata
// ===========================================================================

test('useQaStreaming resolves rerankApiKey from appSettingsCache, short-circuits rewrite on strong signals, and surfaces retrieval metadata on qaContext & retrievalTrace', async () => {
  const rewriteCalls: string[] = [];
  const localRagCalls: any[] = [];
  const keywordProbeCalls: any[] = [];
  let nextProbeResult: {
    results: unknown[];
    ftsStatus: string;
    ftsHitCount: number;
    strongLexicalSignal: boolean;
    strongLexicalReason: string | null;
  } = {
    results: [],
    ftsStatus: 'searched',
    ftsHitCount: 2,
    strongLexicalSignal: true,
    strongLexicalReason: 'bm25-lead',
  };

  (globalThis as any).__r3StreamTest = {
    rewriteCalls,
    localRagCalls,
    keywordProbeCalls,
    getNextProbe: () => nextProbeResult,
  };

  const hookBundle = await build({
    stdin: {
      contents: `
        import React from 'react';
        import { useQaStreaming } from './src/features/reader/hooks/useQaStreaming.ts';
        export { primeAppSettingsCache, resetAppSettingsCache } from './src/app/settings/appSettingsCache.ts';

        export function QaStreamingProbe({ settings, historyMessages, onReady }) {
          const lRef = React.useRef((zh) => zh);
          const localeRef = React.useRef('zh-CN');
          const qaScopeDocumentsRef = React.useRef(new Map());
          const qaAbortControllersRef = React.useRef(new Map());
          const qaHistoryGenerationRef = React.useRef(1);
          const qaHistoryReadyWorkspaceRef = React.useRef('native-library:paper-hook');
          const forceSaveCurrentPaperHistoryRef = React.useRef(() => {});
          const state = {
            tabId: 'tab-r3',
            activeQaPreset: {
              id: 'qa-1',
              label: 'QA',
              baseUrl: 'https://chat.example.test/v1',
              apiKey: 'qa-key',
              model: 'gpt-4o-mini',
              apiMode: 'chat_completions',
              supportsTools: 'on',
            },
            activeQaSession: null,
            activeResearchSkillId: null,
            setActiveResearchSkillId() {},
            annotations: [],
            currentDocument: {
              itemKey: 'paper-hook',
              workspaceId: 'native-library:paper-hook',
              source: 'native-library',
              groupKey: 'g1',
              title: 'Rotorcraft Aerodynamics',
              creators: 'Author A',
              year: '2026',
              itemType: 'book',
              ragEnabled: true,
            },
            embeddingApiKey: 'embed-key',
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
            qaAnswerRenderMode: 'markdown',
            qaAttachments: [],
            qaConfigured: true,
            qaHistoryGenerationRef,
            qaHistoryReadyWorkspaceRef,
            qaInput: '',
            qaRagEnabled: true,
            qaReasoningEffort: 'auto',
            qaRetrievalMode: 'single',
            qaRunningSessionIds: [],
            qaScopeDocumentsRef,
            qaScopeMode: 'current',
            qaScopePaperIds: [],
            selectedExcerpt: null,
            selectedQaSessionId: '',
            setQaAttachments() {},
            setQaDraftsBySessionId() {},
            setQaError() {},
            setQaInput() {},
            setQaRunningSessionIds() {},
            setRetrievalCitations() {},
            setRetrievalMaxRounds() {},
            setRetrievalRound() {},
            setRetrievalSteps() {},
            setRetrievalTrace() {},
            setSelectedQaSessionId() {},
            setStatusMessage() {},
            settings,
          };
          const documentApi = {
            blockReparse: { effectiveBlocks: [], editCount: 0 },
            loadCachedPdfDocumentText: async () => '',
            summaryBlockInputs: [{ blockId: 'b1', blockType: 'paragraph', pageIndex: 0, text: 'Body' }],
          };
          const summaryApi = { loadMineruMarkdownForSummary: async () => 'Body' };
          const sessionsApi = {
            persistSessionToSqlite() {},
            removePlaceholderInLocalState() {},
            upsertSessionInLocalState() {},
          };
          const api = useQaStreaming(state, documentApi, summaryApi, sessionsApi);
          onReady(api, historyMessages);
          return null;
        }
      `,
      resolveDir: repoRoot,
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
        name: 'r3-qa-streaming-stubs',
        setup(builder) {
          builder.onResolve({ filter: /services\/qaQueryRewrite(?:\.ts)?$/ }, () => ({
            path: 'rewrite-stub',
            namespace: 'r3-stub',
          }));
          builder.onResolve({ filter: /services\/localRag(?:\.ts)?$/ }, () => ({
            path: 'local-rag-stub',
            namespace: 'r3-stub',
          }));
          builder.onResolve({ filter: /services\/rag(?:\.ts)?$/ }, () => ({
            path: 'rag-stub',
            namespace: 'r3-stub',
          }));
          builder.onResolve({ filter: /services\/desktop(?:\.ts)?$/ }, () => ({
            path: 'desktop-stub',
            namespace: 'r3-stub',
          }));
          builder.onResolve({ filter: /services\/summarySource(?:\.ts)?$/ }, () => ({
            path: 'summary-stub',
            namespace: 'r3-stub',
          }));
          builder.onLoad({ filter: /.*/, namespace: 'r3-stub' }, (args) => {
            if (args.path === 'rewrite-stub') {
              return {
                loader: 'js',
                contents: `
                  export async function rewriteQaQueryIfNeeded(input) {
                    globalThis.__r3StreamTest.rewriteCalls.push(input.question);
                    return { query: 'rewritten:' + input.question, rewritten: true };
                  }
                `,
              };
            }
            if (args.path === 'local-rag-stub') {
              return {
                loader: 'js',
                contents: `
                  export async function resolveLocalRag(input) {
                    globalThis.__r3StreamTest.localRagCalls.push(input);
                    return {
                      kind: 'retrieved',
                      documentText: '# Source [S1]\\nPage 10\\nTurbulence damping evidence',
                      retrievedChunkCount: 1,
                      citations: [{ id: 'cite:1', label: '1', sourceType: 'mineru-markdown', pageIndex: 9, chunkId: 'c1', rerankScore: 0.93 }],
                      retrievals: [{ chunkId: 'c1', sourceType: 'mineru-markdown', pageIndex: 9, text: 'Turbulence damping evidence', score: 0.1, rerankScore: 0.93 }],
                      ftsStatuses: ['searched'],
                      ftsHitCount: 2,
                      strongLexicalSignal: true,
                      strongLexicalReason: 'bm25-lead',
                      rerankMode: 'http-api',
                      rerankProvider: 'siliconflow',
                      rerankModel: 'Qwen/Qwen3-Reranker-4B',
                      rerankFallbackReason: null,
                      xrefAddedCount: 1,
                      autoMergedCount: 1,
                      rangeFiltered: Boolean(input.rangeFilter),
                    };
                  }
                  export async function resolveScopedLocalRag() {
                    return { resolution: { kind: 'disabled' }, skippedDocuments: [], consideredPaperIds: [] };
                  }
                `,
              };
            }
            if (args.path === 'rag-stub') {
              return {
                loader: 'js',
                contents: `
                  export async function ragRetrieveKeywordChunksWithDiagnostics(req) {
                    globalThis.__r3StreamTest.keywordProbeCalls.push(req);
                    return globalThis.__r3StreamTest.getNextProbe();
                  }
                `,
              };
            }
            if (args.path === 'desktop-stub') {
              return { loader: 'js', contents: `export async function readLocalBinaryFile() { return new Uint8Array(); }` };
            }
            return {
              loader: 'js',
              contents: `
                export function buildMineruMarkdownDocument() { return ''; }
                export async function extractPdfTextByPdfJs() { return ''; }
              `,
            };
          });
        },
      },
    ],
  });

  const hookMod = { exports: {} as Record<string, any> };
  new Function('require', 'module', 'exports', hookBundle.outputFiles[0].text)(
    require,
    hookMod,
    hookMod.exports,
  );

  // Prime secrets cache with rerankApiKey even though `state` omits `readerApiConfig` (backward compat!)
  hookMod.exports.resetAppSettingsCache();
  hookMod.exports.primeAppSettingsCache(
    {
      version: 1,
      revision: 1,
      settings: {},
      zoteroLocalDataDir: '',
      leftSidebarCollapsed: false,
      updatedAt: 1,
    },
    { rerankApiKey: 'sk-from-secrets-cache' },
  );

  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  });
  const savedGlobals = new Map<string, PropertyDescriptor | undefined>();
  for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'IS_REACT_ACT_ENVIRONMENT']) {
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

  const container = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  let latestApi: any = null;

  try {
    const settings = {
      uiLanguage: 'zh-CN',
      localRagEnabled: true,
      localRagTopK: 6,
      ragSourceMode: 'mineru-markdown',
      embeddingBaseUrl: 'https://embed.example.test/v1',
      embeddingModel: 'text-embedding-3-small',
      embeddingDimensions: 3,
      embeddingRequestTimeoutSeconds: 30,
      embeddingBatchSize: 24,
      qaQueryRewriteEnabled: true,
      qaRetrievalMode: 'single',
      qaSourceMode: 'mineru-markdown',
      qaMaxRounds: 4,
      rerankEnabled: true,
      rerankProvider: 'siliconflow',
      rerankBaseUrl: 'https://api.siliconflow.cn/v1/rerank',
      rerankModel: 'Qwen/Qwen3-Reranker-4B',
      rerankLlmFallbackEnabled: true,
      rerankTopN: 8,
    };

    const historyMessages = [
      { id: 'u1', role: 'user', content: '第三章讲了什么？', createdAt: 1 },
      { id: 'a1', role: 'assistant', content: '第三章介绍了旋翼湍流阻尼模型。', createdAt: 2 },
    ];

    await act(async () => {
      root.render(
        React.createElement(hookMod.exports.QaStreamingProbe, {
          settings,
          historyMessages,
          onReady: (api: any) => {
            latestApi = api;
          },
        }),
      );
    });

    // 5a. Explicit formula query short-circuits LLM rewrite with 0 probes & 0 rewrites;
    //     rerank config picks up secret from appSettingsCache + forwards rangeFilter.
    const formulaQa = await latestApi.resolveQaRequest('请解释式 (3.2.1) 中的湍流阻尼项', {
      historyMessages,
      rangeFilter: { pageStart: 9, pageEnd: 12 },
    });
    assert.equal(rewriteCalls.length, 0);
    assert.equal(keywordProbeCalls.length, 0);
    assert.equal(localRagCalls[0]?.rerank?.apiKey, 'sk-from-secrets-cache');
    assert.equal(localRagCalls[0]?.rerank?.provider, 'siliconflow');
    assert.deepEqual(localRagCalls[0]?.rangeFilter, { pageStart: 9, pageEnd: 12 });
    assert.equal(localRagCalls[0]?.contextBoundary, 'section');
    assert.equal(formulaQa.qaContext.rerankMode, 'http-api');
    assert.equal(formulaQa.qaContext.strongLexicalSignal, true);
    assert.equal(formulaQa.qaContext.xrefAddedCount, 1);
    assert.equal(formulaQa.qaContext.autoMergedCount, 1);
    assert.equal(formulaQa.qaContext.rangeFiltered, true);
    assert.equal(formulaQa.qaContext.queryRewriteSkippedReason, 'explicit-structural-signal');

    // 5b. Strong BM25 lexical probe short-circuits LLM rewrite on non-pronoun follow-up
    const bm25Qa = await latestApi.resolveQaRequest('湍流阻尼项怎么算', { historyMessages });
    assert.equal(keywordProbeCalls.length, 1);
    assert.equal(keywordProbeCalls[0]?.documentKey, 'paper-hook');
    assert.equal(rewriteCalls.length, 0);
    assert.equal(bm25Qa.qaContext.queryRewriteSkippedReason, 'bm25-lead');

    // 5c. Weak lexical probe falls through to LLM rewrite
    nextProbeResult = {
      results: [],
      ftsStatus: 'searched',
      ftsHitCount: 0,
      strongLexicalSignal: false,
      strongLexicalReason: null,
    };
    const weakProbeQa = await latestApi.resolveQaRequest('湍流阻尼项怎么算', { historyMessages });
    assert.equal(keywordProbeCalls.length, 2);
    assert.equal(rewriteCalls.length, 1);
    assert.equal(weakProbeQa.qaContext.rewrittenQuery, 'rewritten:湍流阻尼项怎么算');

    // 5d. Ambiguous bare pronoun still triggers LLM rewrite without probing
    const pronounQa = await latestApi.resolveQaRequest('它是什么意思', { historyMessages });
    assert.equal(keywordProbeCalls.length, 2, 'bare pronoun must not run lexical probe');
    assert.equal(rewriteCalls.length, 2);
    assert.equal(rewriteCalls[1], '它是什么意思');
    assert.equal(pronounQa.qaContext.rewrittenQuery, 'rewritten:它是什么意思');

    // 5d. Directive rangeFilter helper converts 1-based @page directives to 0-based pageStart/pageEnd
    assert.deepEqual(
      buildRangeFilterFromQaDirectives([{ kind: 'page', pageNumbers: [12, 13, 14] }]),
      { pageStart: 11, pageEnd: 13 },
    );
    assert.equal(buildRangeFilterFromQaDirectives([{ kind: 'notes' }]), undefined);

    // 5e. createQaAdaptiveStreamTracker merges initial retrieval metadata onto retrievalTrace
    let assistantMsg: any = { id: 'a-live', role: 'assistant', content: '', createdAt: 3 };
    const tracker = createQaAdaptiveStreamTracker({
      sessionId: 's-1',
      messageId: 'a-live',
      fallbackQaContext: formulaQa.qaContext,
      defaultMaxRounds: 4,
      initialRetrievalMeta: extractRetrievalTraceMetadata(formulaQa.qaContext),
      isRequestCurrent: () => true,
      getAssistantMessage: () => assistantMsg,
      setAssistantMessage: (next: any) => {
        assistantMsg = next;
      },
      resetStreamedAnswer: () => undefined,
    });
    tracker.onRetrievalDone({
      retrievalTrace: {
        mode: 'adaptive',
        roundsUsed: 1,
        maxRounds: 4,
        toolCallCount: 1,
        totalEvidenceCount: 2,
        totalDurationMs: 250,
        steps: [],
        roundNotes: [],
      },
    });
    assert.equal(assistantMsg.retrievalTrace?.rerankMode, 'http-api');
    assert.equal(assistantMsg.retrievalTrace?.strongLexicalSignal, true);
    assert.equal(assistantMsg.retrievalTrace?.xrefAddedCount, 1);
    assert.equal(assistantMsg.retrievalTrace?.autoMergedCount, 1);
    assert.equal(assistantMsg.retrievalTrace?.rangeFiltered, true);
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    dom.window.close();
    for (const [key, desc] of savedGlobals.entries()) {
      if (desc) {
        Object.defineProperty(globalThis, key, desc);
      } else {
        delete (globalThis as any)[key];
      }
    }
    delete (globalThis as any).__r3StreamTest;
    hookMod.exports.resetAppSettingsCache();
    resetAppSettingsCache();
  }
});
