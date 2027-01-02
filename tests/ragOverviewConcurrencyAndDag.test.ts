import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { build, stop as stopEsbuild } from 'esbuild';
import { JSDOM } from 'jsdom';
import { PDFDocument, StandardFonts } from 'pdf-lib';

test.after(stopEsbuild);

const require = createRequire(import.meta.url);

const appSettingsContract = require('../src/shared/appSettingsContract.cjs');
const { createAppSettingsStore } = require('../electron/backend/appSettings.cjs');
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { createRagStore } = require('../electron/backend/ragStore.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
const { createAiCommands } = require('../electron/backend/aiCommands.cjs');
const {
  buildChatRequestBody,
  buildResponsesRequestBody,
} = require('../electron/backend/openAiRequestBuilder.cjs');
const {
  parseAndNormalizeDocumentOverviewResponse,
  parseAndNormalizeNodeSummaryResponse,
} = require('../electron/backend/prompts/summaryPrompt.cjs');
const {
  DEFAULT_OVERVIEW_CONCURRENCY,
  MAX_OVERVIEW_CONCURRENCY,
  MIN_OVERVIEW_CONCURRENCY,
  OVERVIEW_PROGRESS_EVENT,
  estimateDocumentOverview,
  generateDocumentOverview,
  pauseDocumentOverview,
} = require('../electron/backend/rag/overview.cjs');
const {
  COMMAND_SCHEMAS,
  validateIpcArgs,
} = require('../electron/ipcCommandRegistry.cjs');
const ragAndMineruOps = require('../electron/core/operations/ragAndMineruOps.cjs');
const {
  GENERATE_DOCUMENT_OVERVIEW_SCHEMA,
  generateDocumentOverview: mcpGenerateDocumentOverview,
} = require('../electron/mcp/domains/overviewWrite.cjs');
const { indexPapers } = require('../electron/mcp/domains/ragIndexWrite.cjs');
const {
  drainBackgroundWork,
  getIndexJobStatus,
  waitForIndexJob,
} = require('../electron/mcp/domains/indexJobs.cjs');
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
const { buildMineruCachePaths } = require('../src/shared/mineruCachePaths.cjs');

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 12): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function createTempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  });
  return dir;
}

interface MockNode {
  nodeId: string;
  parentNodeId: string | null;
  depth: number;
  ordinal: number;
  title: string;
  sectionPath: string[];
  role: string;
  pageStart: number;
  pageEnd: number;
  pageNumber: number;
  chunkStart: number;
  chunkEnd: number;
  chunkCount: number;
  tokenEstimate: number;
  hasSummary: boolean;
  summaryStatus: string;
  summaryPreview: string;
  summaryText: string;
  summaryModelKey?: string;
  summaryInputFingerprint?: string | null;
}

function makeMockNode(overrides: Partial<MockNode> & { nodeId: string; ordinal: number }): MockNode {
  const pageStart = overrides.pageStart ?? overrides.ordinal;
  const pageEnd = overrides.pageEnd ?? pageStart + 1;
  const title = overrides.title ?? `Section ${overrides.nodeId}`;
  return {
    nodeId: overrides.nodeId,
    parentNodeId: overrides.parentNodeId ?? null,
    depth: overrides.depth ?? 1,
    ordinal: overrides.ordinal,
    title,
    sectionPath: overrides.sectionPath ?? [title],
    role: overrides.role ?? 'body',
    pageStart,
    pageEnd,
    pageNumber: pageStart + 1,
    chunkStart: overrides.chunkStart ?? overrides.ordinal * 4,
    chunkEnd: overrides.chunkEnd ?? overrides.ordinal * 4 + 3,
    chunkCount: overrides.chunkCount ?? 4,
    tokenEstimate: overrides.tokenEstimate ?? 1200,
    hasSummary: overrides.hasSummary ?? false,
    summaryStatus: overrides.summaryStatus ?? 'pending',
    summaryPreview: overrides.summaryPreview ?? '',
    summaryText: overrides.summaryText ?? '',
    summaryModelKey: overrides.summaryModelKey,
    summaryInputFingerprint: overrides.summaryInputFingerprint ?? null,
  };
}

function makeLeafNodes(count: number, tokenEstimate = 1200): MockNode[] {
  return Array.from({ length: count }, (_, idx) =>
    makeMockNode({
      nodeId: `leaf-${idx + 1}`,
      ordinal: idx + 1,
      title: `Chapter ${idx + 1}`,
      pageStart: idx * 2,
      pageEnd: idx * 2 + 1,
      tokenEstimate,
    }),
  );
}

function parsePromptUser(messages: Array<{ role: string; content: string }>): Record<string, any> {
  return JSON.parse(messages[messages.length - 1].content);
}

function makeNodeLlmResponse(nodeId: string, summary?: string) {
  return {
    choices: [
      {
        message: {
          content: JSON.stringify({
            summary: summary ?? `Summary for ${nodeId}`,
            keyPoints: [`Point from ${nodeId}`],
            keyEquationsOrTables: [],
          }),
        },
      },
    ],
    usage: { prompt_tokens: 80, completion_tokens: 40, total_tokens: 120 },
  };
}

function makeDocLlmResponse(title: string, chapters: Array<Record<string, any>> = []) {
  return {
    choices: [
      {
        message: {
          content: JSON.stringify({
            title,
            executiveSummary: `Executive overview for ${title}.`,
            coreThemes: ['Theme A', 'Theme B'],
            readingGuide: 'Read sequentially.',
            keyTakeaways: ['Takeaway 1'],
            limitationsOrCaveats: 'Controlled study.',
            chapters: chapters.map((ch) => ({
              nodeId: ch.nodeId,
              title: ch.title,
              summary: ch.summary || `Chapter summary ${ch.nodeId}`,
              pageRange: ch.pageRange || '',
            })),
          }),
        },
      },
    ],
    usage: { prompt_tokens: 150, completion_tokens: 90, total_tokens: 240 },
  };
}

function createMockDagRagStore(options: {
  documentKey?: string;
  sourceType?: string;
  sourceRevision?: number;
  sourceSignature?: string;
  docType?: string;
  pageCount?: number;
  nodes: MockNode[];
  includeBatchMethod?: boolean;
  onCheckSource?: (req: Record<string, any>) => any;
  onReadSection?: (req: Record<string, any>) => Promise<any> | any;
  onSaveBatch?: (req: Record<string, any>, defaultSave: () => any) => Promise<any> | any;
  onSaveSingle?: (req: Record<string, any>, defaultSave: () => any) => Promise<any> | any;
  onSaveOverview?: (req: Record<string, any>, defaultSave: () => any) => Promise<any> | any;
}) {
  const documentKey = options.documentKey ?? 'paper_dag_1';
  const sourceType = options.sourceType ?? 'mineru-markdown';
  let currentSourceRevision = options.sourceRevision ?? 0;
  let currentSourceSignature = options.sourceSignature ?? 'sig-v1';

  const docState: Record<string, any> = {
    documentKey,
    sourceType,
    docType: options.docType ?? 'thesis',
    pageCount: options.pageCount ?? 120,
    structureSource: 'pdf_outline',
    structureConfidence: 0.95,
    isLongDocument: true,
    outlinePreferred: true,
    overviewStatus: 'none',
    overviewJson: null,
    overviewModelKey: '',
    sourceRevision: currentSourceRevision,
    sourceSignature: currentSourceSignature,
  };

  const nodes: MockNode[] = options.nodes.map((node) => ({ ...node }));
  const nodeById = new Map(nodes.map((n) => [n.nodeId, n]));
  const batchSizes: number[] = [];
  const savedNodeIds: string[] = [];
  const savedOverviewStatuses: string[] = [];
  const runEvents: Array<Record<string, any>> = [];
  const agentRuns = new Map<string, Record<string, any>>();
  let checkSourceCalls = 0;
  let saveSingleCalls = 0;
  let writeSeq = 0;

  const store: Record<string, any> = {
    setSourceState(next: { sourceRevision?: number; sourceSignature?: string }) {
      if (next.sourceRevision !== undefined) {
        currentSourceRevision = next.sourceRevision;
        docState.sourceRevision = next.sourceRevision;
      }
      if (next.sourceSignature !== undefined) {
        currentSourceSignature = next.sourceSignature;
        docState.sourceSignature = next.sourceSignature;
      }
    },
    getWriteSeq() {
      return writeSeq;
    },
    getCheckSourceCalls() {
      return checkSourceCalls;
    },
    getBatchSizes() {
      return batchSizes;
    },
    getSavedNodeIds() {
      return savedNodeIds;
    },
    getSavedOverviewStatuses() {
      return savedOverviewStatuses;
    },
    getSaveSingleCalls() {
      return saveSingleCalls;
    },
    getRunEvents() {
      return runEvents;
    },
    getAgentRunRecord(runId: string) {
      return agentRuns.get(runId) ?? null;
    },
    getNode(nodeId: string) {
      return nodeById.get(nodeId) ?? null;
    },
    getDocumentOutlineTree() {
      return {
        documentKey,
        sourceType,
        sourceRevision: currentSourceRevision,
        sourceSignature: currentSourceSignature,
        document: { ...docState },
        nodes: nodes.map((n) => ({ ...n })),
        totalCount: nodes.length,
        hasMore: false,
        nextOffset: null,
        structureSource: docState.structureSource,
        structureConfidence: docState.structureConfidence,
        isLongDocument: docState.isLongDocument,
        outlinePreferred: docState.outlinePreferred,
        pageCount: docState.pageCount,
        docType: docState.docType,
      };
    },
    getDocumentIndexStatus(req: Record<string, any>) {
      if (req?.checkSource === true) {
        checkSourceCalls += 1;
        if (options.onCheckSource) {
          return options.onCheckSource(req);
        }
      }
      return {
        documentKey,
        sourceType,
        status: 'ready',
        sourceRevision: currentSourceRevision,
        sourceSignature: currentSourceSignature,
      };
    },
    async readDocumentSection(req: Record<string, any>) {
      if (options.onReadSection) {
        return await options.onReadSection(req);
      }
      const node = nodeById.get(req.nodeId);
      return {
        sourceRevision: currentSourceRevision,
        sourceSignature: currentSourceSignature,
        chunks: [
          {
            chunkId: `chunk-${req.nodeId}-1`,
            pageIndex: node?.pageStart ?? 0,
            pageNumber: (node?.pageStart ?? 0) + 1,
            text: `Detailed empirical evidence and formulation for ${node?.title ?? req.nodeId}.`,
          },
        ],
        hasMore: false,
        stoppedByTokenCap: false,
      };
    },
    async saveNodeSummary(req: Record<string, any>) {
      const doSave = () => {
        writeSeq += 1;
        saveSingleCalls += 1;
        const target = nodeById.get(req.nodeId);
        if (!target) throw new Error(`Missing node ${req.nodeId}`);
        target.summaryText = req.summaryText;
        target.summaryPreview = String(req.summaryText ?? '').slice(0, 200);
        target.summaryStatus = req.summaryStatus ?? 'ready';
        target.summaryModelKey = req.summaryModelKey;
        target.summaryInputFingerprint = req.summaryInputFingerprint ?? null;
        target.hasSummary = Boolean(target.summaryText);
        savedNodeIds.push(req.nodeId);
        return {
          ...target,
          sourceRevision: currentSourceRevision,
          sourceSignature: currentSourceSignature,
        };
      };
      return options.onSaveSingle ? await options.onSaveSingle(req, doSave) : doSave();
    },
    async saveDocumentOverview(req: Record<string, any>) {
      const doSave = () => {
        writeSeq += 1;
        docState.overviewStatus = req.overviewStatus;
        docState.overviewJson = req.overviewJson;
        docState.overviewModelKey = req.overviewModelKey;
        if (req.docType) docState.docType = req.docType;
        savedOverviewStatuses.push(req.overviewStatus);
        return {
          ...docState,
          sourceRevision: currentSourceRevision,
          sourceSignature: currentSourceSignature,
        };
      };
      return options.onSaveOverview ? await options.onSaveOverview(req, doSave) : doSave();
    },
    createAgentRun(req: Record<string, any>) {
      writeSeq += 1;
      agentRuns.set(req.runId, { ...req, promptTokens: 0, completionTokens: 0, turns: 0 });
      return agentRuns.get(req.runId);
    },
    appendAgentRunEvent(event: Record<string, any>) {
      writeSeq += 1;
      runEvents.push(event);
      const run = agentRuns.get(event.runId);
      if (run) {
        run.promptTokens += Number(event.promptTokens) || 0;
        run.completionTokens += Number(event.completionTokens) || 0;
        run.turns = Math.max(run.turns, Number(event.turn) || 0);
      }
      return event;
    },
    finishAgentRun(req: Record<string, any>) {
      writeSeq += 1;
      const run = agentRuns.get(req.runId);
      if (run) {
        run.status = req.status;
        run.finishedAt = req.finishedAt;
        run.promptTokens += Number(req.promptTokens) || 0;
        run.completionTokens += Number(req.completionTokens) || 0;
        run.turns = Math.max(run.turns, Number(req.turns) || 0);
      }
      return run ?? null;
    },
  };

  if (options.includeBatchMethod !== false) {
    store.saveNodeSummariesBatch = async (req: Record<string, any>) => {
      const doSave = () => {
        writeSeq += 1;
        const items: Array<Record<string, any>> = Array.isArray(req.items) ? req.items : [];
        batchSizes.push(items.length);
        for (const item of items) {
          const target = nodeById.get(item.nodeId);
          if (!target) throw new Error(`Missing node ${item.nodeId}`);
          target.summaryText = item.summaryText;
          target.summaryPreview = String(item.summaryText ?? '').slice(0, 200);
          target.summaryStatus = item.summaryStatus ?? 'ready';
          target.summaryModelKey = item.summaryModelKey;
          target.summaryInputFingerprint = item.summaryInputFingerprint ?? null;
          target.hasSummary = Boolean(target.summaryText);
          savedNodeIds.push(item.nodeId);
        }
        if (Array.isArray(req.runEvents)) {
          for (const ev of req.runEvents) {
            runEvents.push(ev);
            const run = agentRuns.get(ev.runId);
            if (run) {
              run.promptTokens += Number(ev.promptTokens) || 0;
              run.completionTokens += Number(ev.completionTokens) || 0;
              run.turns = Math.max(run.turns, Number(ev.turn) || 0);
            }
          }
        }
        return {
          updatedCount: items.length,
          nodeIds: items.map((i) => i.nodeId),
          documentKey,
          sourceType,
          sourceRevision: currentSourceRevision,
          sourceSignature: currentSourceSignature,
        };
      };
      return options.onSaveBatch ? await options.onSaveBatch(req, doSave) : doSave();
    };
  }

  return store;
}

async function loadBundledTs<T>(
  entryPoint: string,
  plugins: import('esbuild').Plugin[] = [],
  external: string[] = ['react', 'react-dom'],
): Promise<T> {
  const bundle = await build({
    bundle: true,
    entryPoints: [entryPoint],
    format: 'cjs',
    platform: 'node',
    sourcemap: false,
    write: false,
    logLevel: 'silent',
    external,
    plugins,
  });
  const mod = { exports: {} as T };
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(
    require,
    mod,
    mod.exports,
  );
  return mod.exports;
}

async function writeRealPdf(filePath: string, text: string): Promise<void> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, 800]);
  page.drawText(text, { x: 50, y: 720, size: 12, font });
  writeFileSync(filePath, await doc.save());
}

// ===========================================================================
// C01: OVERVIEW_CONCURRENCY_MAX = 32 aligned across all 4 surfaces
// ===========================================================================

test('C01: OVERVIEW_CONCURRENCY_MAX = 32 aligned across settings, overview core, IPC manifest, and MCP/CLI', async (t) => {
  // 1. Settings contract & disk persistence clamp to 1..32
  assert.equal(appSettingsContract.OVERVIEW_CONCURRENCY_MIN, 1);
  assert.equal(appSettingsContract.OVERVIEW_CONCURRENCY_DEFAULT, 3);
  assert.equal(appSettingsContract.OVERVIEW_CONCURRENCY_MAX, 32);
  assert.equal(appSettingsContract.normalizeOverviewConcurrency(0), 1);
  assert.equal(appSettingsContract.normalizeOverviewConcurrency(-5), 1);
  assert.equal(appSettingsContract.normalizeOverviewConcurrency(9), 9);
  assert.equal(appSettingsContract.normalizeOverviewConcurrency(16), 16);
  assert.equal(appSettingsContract.normalizeOverviewConcurrency(32), 32);
  assert.equal(appSettingsContract.normalizeOverviewConcurrency(33), 32);
  assert.equal(appSettingsContract.normalizeOverviewConcurrency(99), 32);

  const settingsDir = createTempDir(t, 'pq-c01-settings-');
  const configPath = path.join(settingsDir, '.settings', 'paperquay.config.json');
  const settingsStore = createAppSettingsStore({ appPaths: { dataDir: settingsDir, configPath } });
  const initial = settingsStore.getPublic();
  assert.equal(initial.settings.overviewConcurrency, 3);
  const patchedMax = settingsStore.patch({ overviewConcurrency: 99 }, { expectedRevision: initial.revision });
  assert.equal(patchedMax.settings.overviewConcurrency, 32);
  const patchedMin = settingsStore.patch({ overviewConcurrency: 0 }, { expectedRevision: patchedMax.revision });
  assert.equal(patchedMin.settings.overviewConcurrency, 1);

  const readerShared = await loadBundledTs<typeof import('../src/features/reader/readerShared.ts')>(
    'src/features/reader/readerShared.ts',
  );
  assert.equal(readerShared.DEFAULT_SETTINGS.overviewConcurrency, 3);
  assert.equal(readerShared.normalizeReaderSettings({ overviewConcurrency: 32 }).overviewConcurrency, 32);
  assert.equal(readerShared.normalizeReaderSettings({ overviewConcurrency: 99 }).overviewConcurrency, 32);
  assert.equal(readerShared.normalizeReaderSettings({ overviewConcurrency: 0 }).overviewConcurrency, 1);

  // 2. Overview core exports & runtime clamp to 1..32
  assert.equal(MIN_OVERVIEW_CONCURRENCY, 1);
  assert.equal(DEFAULT_OVERVIEW_CONCURRENCY, 3);
  assert.equal(MAX_OVERVIEW_CONCURRENCY, 32);

  const observedTargets: number[] = [];
  for (const requested of [0, 99]) {
    const ragStore = createMockDagRagStore({ nodes: makeLeafNodes(1) });
    await generateDocumentOverview({
      ragStore,
      documentKey: 'paper_dag_1',
      llmConfig: { model: 'gpt-4o-mini' },
      concurrency: requested,
      launchStaggerMs: 0,
      onProgress: (ev: Record<string, any>) => {
        if (ev.phase === 'leaf') observedTargets.push(ev.targetConcurrency);
      },
      chatRequestImpl: async (_cfg: any, messages: any[]) => {
        const user = parsePromptUser(messages);
        return user.chapterSummaries
          ? makeDocLlmResponse('Doc', user.chapterSummaries)
          : makeNodeLlmResponse(user.node.nodeId);
      },
    });
  }
  assert.deepEqual(observedTargets, [1, 32]);

  // 3. IPC manifest accepts 9/16/32 and rejects 33 (top-level & nested request) with IPC_INVALID_ARGS
  const ipcArgsSchema = COMMAND_SCHEMAS.rag_generate_document_overview.args;
  assert.equal(ipcArgsSchema.properties.concurrency.maximum, 32);
  assert.equal(ipcArgsSchema.properties.request.properties.concurrency.maximum, 32);

  for (const valid of [1, 9, 16, 32]) {
    assert.equal(
      validateIpcArgs('rag_generate_document_overview', { documentKey: 'doc-1', concurrency: valid }),
      true,
    );
    assert.equal(
      validateIpcArgs('rag_generate_document_overview', { request: { documentKey: 'doc-1', concurrency: valid } }),
      true,
    );
  }
  for (const invalid of [0, 33, 64]) {
    assert.throws(
      () => validateIpcArgs('rag_generate_document_overview', { documentKey: 'doc-1', concurrency: invalid }),
      /IPC_INVALID_ARGS/,
    );
    assert.throws(
      () => validateIpcArgs('rag_generate_document_overview', { request: { documentKey: 'doc-1', concurrency: invalid } }),
      /IPC_INVALID_ARGS/,
    );
  }

  // 4. MCP/CLI ragAndMineruOps schema has maximum: 32 and overviewWrite rejects 33
  const genOpSpec = ragAndMineruOps.find((op: any) => op.name === 'generate_document_overview');
  assert.ok(genOpSpec);
  assert.equal(genOpSpec.inputSchema.properties.concurrency.minimum, 1);
  assert.equal(genOpSpec.inputSchema.properties.concurrency.maximum, 32);
  assert.equal(genOpSpec.inputSchema.properties.concurrency.default, 3);
  assert.match(genOpSpec.inputSchema.properties.concurrency.description, /1-32/);
  assert.equal(GENERATE_DOCUMENT_OVERVIEW_SCHEMA.properties.concurrency.maximum, 32);

  await assert.rejects(
    () => mcpGenerateDocumentOverview({}, { paperId: 'paper_1', concurrency: 33 }),
    (err: any) => err?.code === 'INVALID_ARGUMENT' && err?.details?.max === 32,
  );
  await assert.rejects(
    () => mcpGenerateDocumentOverview({}, { paperId: 'paper_1', concurrency: 0 }),
    (err: any) => err?.code === 'INVALID_ARGUMENT' && err?.details?.min === 1,
  );
});

// ===========================================================================
// C02: Zero-barrier DAG scheduling, cache reuse/invalidation & ordinal ordering
// ===========================================================================

test('C02: zero-barrier DAG launches Chapter 1 parent while Chapter 2 slow leaf runs, enforces cache rules & ordinal ASC childSummaries', async () => {
  // Part A: Chapter 1 parent starts concurrently while Chapter 2 slow leaf is still running,
  // ONLY AFTER Chapter 1 leaves are committed!
  const ch1FlushStarted = createDeferred<void>();
  const allowCh1FlushFinish = createDeferred<void>();
  const ch1ParentStarted = createDeferred<void>();
  const releaseCh2SlowLeaf = createDeferred<void>();
  let ch2SlowStillRunningWhenCh1ParentStarted = false;
  let ch2SlowResolved = false;
  let ch1ParentStartedDuringBuffer = false;
  let ch1FlushDone = false;
  const startedNodeIds: string[] = [];

  const nodesA: MockNode[] = [
    makeMockNode({ nodeId: 'ch1', parentNodeId: null, depth: 1, ordinal: 1, tokenEstimate: 6000 }),
    makeMockNode({ nodeId: 'ch1-1', parentNodeId: 'ch1', depth: 2, ordinal: 2, tokenEstimate: 3000 }),
    makeMockNode({ nodeId: 'ch1-2', parentNodeId: 'ch1', depth: 2, ordinal: 3, tokenEstimate: 3000 }),
    makeMockNode({ nodeId: 'ch2', parentNodeId: null, depth: 1, ordinal: 4, tokenEstimate: 6000 }),
    makeMockNode({ nodeId: 'ch2-1', parentNodeId: 'ch2', depth: 2, ordinal: 5, tokenEstimate: 3000 }),
    makeMockNode({ nodeId: 'ch2-2', parentNodeId: 'ch2', depth: 2, ordinal: 6, tokenEstimate: 3000 }),
  ];

  const ragStoreA = createMockDagRagStore({
    nodes: nodesA,
    onSaveBatch: async (req, defaultSave) => {
      const ids = req.items.map((i: any) => i.nodeId);
      if (ids.includes('ch1-1') || ids.includes('ch1-2')) {
        ch1FlushStarted.resolve();
        await allowCh1FlushFinish.promise;
        ch1FlushDone = true;
      }
      return defaultSave();
    },
  });

  const genPromiseA = generateDocumentOverview({
    ragStore: ragStoreA,
    documentKey: 'paper_dag_1',
    llmConfig: { model: 'gpt-4o-mini' },
    concurrency: 4,
    granularity: 'detailed',
    launchStaggerMs: 0,
    flushIntervalMs: 60_000,
    chatRequestImpl: async (_cfg: any, messages: any[]) => {
      const user = parsePromptUser(messages);
      if (user.chapterSummaries) {
        return makeDocLlmResponse('DAG Paper', user.chapterSummaries);
      }
      const nodeId = user.node.nodeId as string;
      startedNodeIds.push(nodeId);
      if (nodeId === 'ch2-1' || nodeId === 'ch2-2') {
        await releaseCh2SlowLeaf.promise;
        ch2SlowResolved = true;
        return makeNodeLlmResponse(nodeId);
      }
      if (nodeId === 'ch1') {
        if (!ch1FlushDone) ch1ParentStartedDuringBuffer = true;
        ch2SlowStillRunningWhenCh1ParentStarted = !ch2SlowResolved;
        ch1ParentStarted.resolve();
      }
      return makeNodeLlmResponse(nodeId);
    },
  });

  // ch1-1 & ch1-2 finish quickly and trigger batch flush (batchSize = 2 at concurrency 4)
  await ch1FlushStarted.promise;
  await flushMicrotasks();
  assert.equal(
    startedNodeIds.includes('ch1'),
    false,
    'ch1 parent must NOT start while ch1-1 and ch1-2 are merely buffered/uncommitted',
  );

  // Release flush -> ch1-1 & ch1-2 commit -> ch1 parent must launch while ch2 leaves remain blocked!
  allowCh1FlushFinish.resolve();
  await ch1ParentStarted.promise;
  assert.equal(ch1ParentStartedDuringBuffer, false);
  assert.equal(
    ch2SlowStillRunningWhenCh1ParentStarted,
    true,
    'ch1 parent must run concurrently while ch2 slow leaves are still in-flight',
  );

  releaseCh2SlowLeaf.resolve();
  const resA = await genPromiseA;
  assert.equal(resA.status, 'ready');

  // Part B(a): Cached children allow uncached parent to enter readyQueue immediately
  const nodesCachedChildren: MockNode[] = [
    makeMockNode({ nodeId: 'p1', parentNodeId: null, depth: 1, ordinal: 1, tokenEstimate: 6000 }),
    makeMockNode({
      nodeId: 'p1-1',
      parentNodeId: 'p1',
      depth: 2,
      ordinal: 2,
      tokenEstimate: 3000,
      summaryStatus: 'ready',
      summaryText: 'Cached child 1',
      summaryModelKey: 'm-cache',
      hasSummary: true,
    }),
    makeMockNode({
      nodeId: 'p1-2',
      parentNodeId: 'p1',
      depth: 2,
      ordinal: 3,
      tokenEstimate: 3000,
      summaryStatus: 'ready',
      summaryText: 'Cached child 2',
      summaryModelKey: 'm-cache',
      hasSummary: true,
    }),
  ];
  const ragStoreB = createMockDagRagStore({ nodes: nodesCachedChildren });
  const estB = await estimateDocumentOverview({
    ragStore: ragStoreB,
    documentKey: 'paper_dag_1',
    modelKey: 'm-cache',
    granularity: 'detailed',
  });
  assert.equal(estB.completedNodeCount, 2);
  assert.equal(estB.pendingNodeCount, 1);
  assert.equal(estB.estimatedCalls, 2);

  const callsB: string[] = [];
  const resB = await generateDocumentOverview({
    ragStore: ragStoreB,
    documentKey: 'paper_dag_1',
    llmConfig: { model: 'm-cache' },
    granularity: 'detailed',
    launchStaggerMs: 0,
    chatRequestImpl: async (_cfg: any, messages: any[]) => {
      const user = parsePromptUser(messages);
      if (user.chapterSummaries) {
        callsB.push('DOC');
        return makeDocLlmResponse('Cached Children Doc', user.chapterSummaries);
      }
      callsB.push(user.node.nodeId);
      return makeNodeLlmResponse(user.node.nodeId);
    },
  });
  assert.deepEqual(callsB, ['p1', 'DOC']);
  assert.equal(resB.skippedNodeCount, 2);

  // Part B(b): Cached parent + uncached child invalidates parent AND ancestors for both estimate & generate
  const nodesInvalidation: MockNode[] = [
    makeMockNode({
      nodeId: 'root',
      parentNodeId: null,
      depth: 1,
      ordinal: 1,
      tokenEstimate: 12000,
      summaryStatus: 'ready',
      summaryText: 'Stale root summary',
      summaryModelKey: 'm-inv',
      hasSummary: true,
    }),
    makeMockNode({
      nodeId: 'sec1',
      parentNodeId: 'root',
      depth: 2,
      ordinal: 2,
      tokenEstimate: 6000,
      summaryStatus: 'ready',
      summaryText: 'Stale sec1 summary',
      summaryModelKey: 'm-inv',
      hasSummary: true,
    }),
    makeMockNode({
      nodeId: 'sub1',
      parentNodeId: 'sec1',
      depth: 3,
      ordinal: 3,
      tokenEstimate: 3000,
      summaryStatus: 'ready',
      summaryText: 'Valid cached sub1',
      summaryModelKey: 'm-inv',
      hasSummary: true,
    }),
    makeMockNode({
      nodeId: 'sub2',
      parentNodeId: 'sec1',
      depth: 3,
      ordinal: 4,
      tokenEstimate: 3000,
      summaryStatus: 'pending',
    }),
    makeMockNode({
      nodeId: 'sec2',
      parentNodeId: 'root',
      depth: 2,
      ordinal: 5,
      tokenEstimate: 6000,
      summaryStatus: 'ready',
      summaryText: 'Valid cached sec2',
      summaryModelKey: 'm-inv',
      hasSummary: true,
    }),
  ];
  const ragStoreInv = createMockDagRagStore({ nodes: nodesInvalidation });
  const estInv = await estimateDocumentOverview({
    ragStore: ragStoreInv,
    documentKey: 'paper_dag_1',
    modelKey: 'm-inv',
    granularity: 'detailed',
  });
  assert.equal(estInv.completedNodeCount, 2, 'only sub1 and sec2 should remain reusable');
  assert.equal(estInv.pendingNodeCount, 3, 'sub2, sec1, and root must all be pending');
  assert.equal(estInv.alreadyReady, false);
  assert.equal(estInv.estimatedCalls, 4);

  const callsInv: string[] = [];
  const resInv = await generateDocumentOverview({
    ragStore: ragStoreInv,
    documentKey: 'paper_dag_1',
    llmConfig: { model: 'm-inv' },
    granularity: 'detailed',
    launchStaggerMs: 0,
    chatRequestImpl: async (_cfg: any, messages: any[]) => {
      const user = parsePromptUser(messages);
      if (user.chapterSummaries) {
        callsInv.push('DOC');
        return makeDocLlmResponse('Invalidation Doc', user.chapterSummaries);
      }
      callsInv.push(user.node.nodeId);
      return makeNodeLlmResponse(user.node.nodeId);
    },
  });
  assert.deepEqual(callsInv, ['sub2', 'sec1', 'root', 'DOC']);
  assert.equal(resInv.skippedNodeCount, 2);

  // Part B(c): Parent synthesis receives childSummaries strictly sorted by ordinal ASC regardless of completion order
  const childGates = new Map<string, Deferred<void>>([
    ['c1', createDeferred<void>()],
    ['c2', createDeferred<void>()],
    ['c3', createDeferred<void>()],
  ]);
  const childEntered = new Map<string, Deferred<void>>([
    ['c1', createDeferred<void>()],
    ['c2', createDeferred<void>()],
    ['c3', createDeferred<void>()],
  ]);
  let receivedChildOrder: string[] = [];

  const ragStoreOrd = createMockDagRagStore({
    nodes: [
      makeMockNode({ nodeId: 'parent', parentNodeId: null, depth: 1, ordinal: 1, tokenEstimate: 9000 }),
      makeMockNode({ nodeId: 'c1', parentNodeId: 'parent', depth: 2, ordinal: 2, tokenEstimate: 3000 }),
      makeMockNode({ nodeId: 'c2', parentNodeId: 'parent', depth: 2, ordinal: 3, tokenEstimate: 3000 }),
      makeMockNode({ nodeId: 'c3', parentNodeId: 'parent', depth: 2, ordinal: 4, tokenEstimate: 3000 }),
    ],
  });

  const ordPromise = generateDocumentOverview({
    ragStore: ragStoreOrd,
    documentKey: 'paper_dag_1',
    llmConfig: { model: 'gpt-4o-mini' },
    concurrency: 3,
    granularity: 'detailed',
    launchStaggerMs: 0,
    chatRequestImpl: async (_cfg: any, messages: any[]) => {
      const user = parsePromptUser(messages);
      if (user.chapterSummaries) return makeDocLlmResponse('Ordinal Doc', user.chapterSummaries);
      const id = user.node.nodeId as string;
      if (childEntered.has(id)) {
        childEntered.get(id)!.resolve();
        await childGates.get(id)!.promise;
      }
      if (id === 'parent') {
        receivedChildOrder = user.childSummaries.map((c: any) => c.nodeId);
      }
      return makeNodeLlmResponse(id);
    },
  });

  await Promise.all([...childEntered.values()].map((d) => d.promise));
  // Complete strictly in reverse order: c3 -> c2 -> c1
  childGates.get('c3')!.resolve();
  await flushMicrotasks();
  childGates.get('c2')!.resolve();
  await flushMicrotasks();
  childGates.get('c1')!.resolve();

  await ordPromise;
  assert.deepEqual(receivedChildOrder, ['c1', 'c2', 'c3']);
});

// ===========================================================================
// C03: LPT ordering + high-concurrency slow-start (virtual clock)
// ===========================================================================

test('C03: LPT launches largest tokenEstimate leaves first and targetConcurrency=32 slow-starts from 8 smoothly to 32', async (t) => {
  // Part A: LPT ordering
  const lptNodes = [
    makeMockNode({ nodeId: 'tok-400', ordinal: 1, tokenEstimate: 400 }),
    makeMockNode({ nodeId: 'tok-3200', ordinal: 2, tokenEstimate: 3200 }),
    makeMockNode({ nodeId: 'tok-1200', ordinal: 3, tokenEstimate: 1200 }),
    makeMockNode({ nodeId: 'tok-5000', ordinal: 4, tokenEstimate: 5000 }),
    makeMockNode({ nodeId: 'tok-800', ordinal: 5, tokenEstimate: 800 }),
    makeMockNode({ nodeId: 'tok-2400', ordinal: 6, tokenEstimate: 2400 }),
  ];
  const launchOrder: string[] = [];
  const ragStoreLpt = createMockDagRagStore({ nodes: lptNodes });

  await generateDocumentOverview({
    ragStore: ragStoreLpt,
    documentKey: 'paper_dag_1',
    llmConfig: { model: 'gpt-4o-mini' },
    concurrency: 1,
    granularity: 'detailed',
    launchStaggerMs: 0,
    chatRequestImpl: async (_cfg: any, messages: any[]) => {
      const user = parsePromptUser(messages);
      if (user.chapterSummaries) return makeDocLlmResponse('LPT Doc', user.chapterSummaries);
      launchOrder.push(user.node.nodeId);
      return makeNodeLlmResponse(user.node.nodeId);
    },
  });
  assert.deepEqual(launchOrder, ['tok-5000', 'tok-3200', 'tok-2400', 'tok-1200', 'tok-800', 'tok-400']);

  // Part B: High-concurrency slow-start via virtual clock (targetConcurrency = 32, launchStaggerMs = 50)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    const nodes32 = makeLeafNodes(32, 1000);
    const ragStore32 = createMockDagRagStore({ nodes: nodes32 });
    let activeCalls = 0;
    let peakCalls = 0;
    const releaseAll = createDeferred<void>();

    const runPromise = generateDocumentOverview({
      ragStore: ragStore32,
      documentKey: 'paper_dag_1',
      llmConfig: { model: 'gpt-4o-mini' },
      concurrency: 32,
      granularity: 'detailed',
      launchStaggerMs: 50,
      maxDocumentOverviewInputTokens: 1_000_000,
      chatRequestImpl: async (_cfg: any, messages: any[]) => {
        const user = parsePromptUser(messages);
        if (user.chapterSummaries) return makeDocLlmResponse('SlowStart Doc', user.chapterSummaries);
        activeCalls += 1;
        peakCalls = Math.max(peakCalls, activeCalls);
        await releaseAll.promise;
        activeCalls -= 1;
        return makeNodeLlmResponse(user.node.nodeId);
      },
    });

    // At t = 0, initial wave MUST be capped at 8 (no 32-way t=0 burst!)
    await flushMicrotasks(40);
    assert.equal(activeCalls, 8, 'initial wave at t=0 must be capped at 8');

    // Ramp step-by-step every 50ms from 8 -> 32
    const waveProgression: number[] = [activeCalls];
    for (let step = 1; step <= 24; step += 1) {
      t.mock.timers.tick(50);
      await flushMicrotasks(20);
      waveProgression.push(activeCalls);
    }
    assert.equal(waveProgression[0], 8);
    assert.equal(waveProgression[1], 9);
    assert.equal(waveProgression[2], 10);
    assert.equal(waveProgression[waveProgression.length - 1], 32);
    assert.equal(peakCalls, 32);

    // Release all 32 in-flight leaves and complete cleanly
    releaseAll.resolve();
    const res32 = await runPromise;
    assert.equal(res32.status, 'ready');
    assert.equal(res32.completedNodeCount, 32);
  } finally {
    t.mock.timers.reset();
  }
});

// ===========================================================================
// C04: Commit-gated parent release & anti-deadlock flush
// ===========================================================================

test('C04: parent decrements pendingChildrenCount only on commit and anti-deadlock flush fires immediately with flushIntervalMs=60000', async () => {
  const leafGates = [createDeferred<void>(), createDeferred<void>(), createDeferred<void>()];
  const batchGates = [createDeferred<void>(), createDeferred<void>()];
  const batchEntered = [createDeferred<void>(), createDeferred<void>()];
  let batchIdx = 0;
  let parentCallCount = 0;

  const nodes: MockNode[] = [
    makeMockNode({ nodeId: 'ch1', parentNodeId: null, depth: 1, ordinal: 1, tokenEstimate: 9000 }),
    makeMockNode({ nodeId: 'ch1-1', parentNodeId: 'ch1', depth: 2, ordinal: 2, tokenEstimate: 3000 }),
    makeMockNode({ nodeId: 'ch1-2', parentNodeId: 'ch1', depth: 2, ordinal: 3, tokenEstimate: 3000 }),
    makeMockNode({ nodeId: 'ch1-3', parentNodeId: 'ch1', depth: 2, ordinal: 4, tokenEstimate: 3000 }),
  ];

  const ragStore = createMockDagRagStore({
    nodes,
    onSaveBatch: async (_req, defaultSave) => {
      const idx = batchIdx++;
      if (idx < batchEntered.length) {
        batchEntered[idx].resolve();
        await batchGates[idx].promise;
      }
      return defaultSave();
    },
  });

  const startedAt = Date.now();
  const promise = generateDocumentOverview({
    ragStore,
    documentKey: 'paper_dag_1',
    llmConfig: { model: 'gpt-4o-mini' },
    concurrency: 8, // batchSize = 2
    granularity: 'detailed',
    launchStaggerMs: 0,
    flushIntervalMs: 60_000,
    chatRequestImpl: async (_cfg: any, messages: any[]) => {
      const user = parsePromptUser(messages);
      if (user.chapterSummaries) return makeDocLlmResponse('AntiDeadlock Doc', user.chapterSummaries);
      const id = user.node.nodeId as string;
      if (id === 'ch1-1') await leafGates[0].promise;
      if (id === 'ch1-2') await leafGates[1].promise;
      if (id === 'ch1-3') await leafGates[2].promise;
      if (id === 'ch1') parentCallCount += 1;
      return makeNodeLlmResponse(id);
    },
  });

  // Finish ch1-1 and ch1-2 -> batch 1 (size 2) enters saveNodeSummariesBatch
  leafGates[0].resolve();
  leafGates[1].resolve();
  await batchEntered[0].promise;
  await flushMicrotasks();
  assert.equal(parentCallCount, 0, 'parent must not start while children are buffered');

  // Commit batch 1 -> 1 child still pending -> parent still must not start
  batchGates[0].resolve();
  await flushMicrotasks();
  assert.equal(parentCallCount, 0);

  // Finish ch1-3 -> writeBuffer has 1 item (< batchSize 2), inFlight=0, readyQueue=0.
  // Anti-deadlock immediate flush MUST trigger without waiting 60_000ms!
  leafGates[2].resolve();
  await batchEntered[1].promise;
  await flushMicrotasks();
  assert.equal(parentCallCount, 0, 'parent must wait until ch1-3 reaches committed (not merely buffered)');

  // Release batch 2 -> ch1-3 commits -> ch1 starts once & finishes cleanly (also anti-deadlock flushed!)
  batchGates[1].resolve();
  const res = await promise;
  const elapsedMs = Date.now() - startedAt;

  assert.equal(res.status, 'ready');
  assert.equal(parentCallCount, 1, 'parent pendingChildrenCount must decrement once per committed child');
  assert.ok(elapsedMs < 2000, `expected instant completion without 60s flush wait, took ${elapsedMs}ms`);
});

// ===========================================================================
// C05: AIMD 429/503 backoff & capped recovery
// ===========================================================================

test('C05: AIMD 429/503 backoff, maxRetries=0, ramp cancel, single-halve per epoch, stale-epoch filter, capped thresholds, retry cap & final synthesis retry', async (t) => {
  // 1. First 429 cancels slow-start ramp & maxRetries: 0 always passed to chatFn
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    let virtualNow = 1000;
    const observedMaxRetries = new Set<number | undefined>();
    let triggered429 = false;
    let inFlightAfterCooldown = 0;
    let peakAfterCooldown = 0;
    const postCooldownRelease = createDeferred<void>();
    const wave0Gate = createDeferred<void>();
    let wave0Calls = 0;
    const sleepCalls: number[] = [];

    const ragStoreRamp = createMockDagRagStore({ nodes: makeLeafNodes(28, 1000) });
    const rampPromise = generateDocumentOverview({
      ragStore: ragStoreRamp,
      documentKey: 'paper_dag_1',
      llmConfig: { model: 'gpt-4o-mini' },
      concurrency: 32,
      granularity: 'detailed',
      launchStaggerMs: 50,
      maxDocumentOverviewInputTokens: 1_000_000,
      nowImpl: () => virtualNow,
      sleepImpl: async (ms: number) => {
        sleepCalls.push(ms);
        virtualNow += ms;
      },
      chatRequestImpl: async (_cfg: any, messages: any[], extra: any) => {
        observedMaxRetries.add(extra?.maxRetries);
        const user = parsePromptUser(messages);
        if (user.chapterSummaries) return makeDocLlmResponse('RampCancel Doc', user.chapterSummaries);
        if (!triggered429) {
          wave0Calls += 1;
          if (wave0Calls === 1) {
            triggered429 = true;
            throw Object.assign(new Error('HTTP 429 Too Many Requests'), {
              httpStatus: 429,
              retryAfterMs: 500,
            });
          }
          await wave0Gate.promise;
          return makeNodeLlmResponse(user.node.nodeId);
        }
        if (virtualNow >= 1500) {
          inFlightAfterCooldown += 1;
          peakAfterCooldown = Math.max(peakAfterCooldown, inFlightAfterCooldown);
          await postCooldownRelease.promise;
          inFlightAfterCooldown -= 1;
        }
        return makeNodeLlmResponse(user.node.nodeId);
      },
    });

    await flushMicrotasks(40);
    // Release the remaining 7 wave-0 siblings (they fail/complete before cooldown or during cooldown)
    wave0Gate.resolve();
    await flushMicrotasks(60);
    // After cooldown (500ms) completes with virtual sleepImpl, slow-start ramp was cancelled
    // and slowStartWindow was raised to targetConcurrency (32), so effectiveConcurrency (16) dispatches immediately!
    assert.ok(sleepCalls.includes(500), 'must await 500ms cooldown');
    assert.equal(
      peakAfterCooldown,
      16,
      'cancelling slow-start ramp must allow AIMD effectiveConcurrency=16 immediately after cooldown without 50ms ramp',
    );

    postCooldownRelease.resolve();
    const rampRes = await rampPromise;
    assert.equal(rampRes.status, 'ready');
    assert.deepEqual([...observedMaxRetries], [0], 'every chatFn call must receive maxRetries: 0');
  } finally {
    t.mock.timers.reset();
  }

  // 2. Simultaneous 429/503 in same rateLimitEpoch halve ONLY ONCE, extend cooldownUntil,
  //    and stale-epoch late successes do NOT count toward recovery.
  {
    let virtualNow = 10_000;
    const sleepCalls: number[] = [];
    const epoch0Count = 16;
    const epoch0Entered = createDeferred<void>();
    const epoch0Gates = Array.from({ length: epoch0Count }, () => createDeferred<void>());
    const epoch1Gates: Array<Deferred<void>> = [];
    let epoch0Seen = 0;
    let epoch1Active = 0;
    let epoch1PeakBeforeRecovery = 0;
    let epoch1EnteredCount = 0;
    let firstEpoch1DispatchNow = 0;

    const ragStoreSim = createMockDagRagStore({ nodes: makeLeafNodes(36, 1000) });
    const progressEvents: Array<Record<string, any>> = [];

    const simPromise = generateDocumentOverview({
      ragStore: ragStoreSim,
      documentKey: 'paper_dag_1',
      llmConfig: { model: 'gpt-4o-mini' },
      concurrency: 16,
      granularity: 'detailed',
      launchStaggerMs: 0,
      maxDocumentOverviewInputTokens: 1_000_000,
      nowImpl: () => virtualNow,
      randomImpl: () => 0.5,
      sleepImpl: async (ms: number) => {
        sleepCalls.push(ms);
        virtualNow += ms;
      },
      onProgress: (ev: Record<string, any>) => progressEvents.push(ev),
      chatRequestImpl: async (_cfg: any, messages: any[]) => {
        const user = parsePromptUser(messages);
        if (user.chapterSummaries) return makeDocLlmResponse('Sim429 Doc', user.chapterSummaries);

        if (epoch0Seen < epoch0Count) {
          const idx = epoch0Seen++;
          if (epoch0Seen === epoch0Count) epoch0Entered.resolve();
          await epoch0Gates[idx].promise;
          if (idx === 0) {
            throw Object.assign(new Error('HTTP 429'), { httpStatus: 429, retryAfterMs: 1000 });
          }
          if (idx === 1) {
            throw Object.assign(new Error('HTTP 429'), { httpStatus: 429, retryAfterMs: 4000 });
          }
          if (idx === 2) {
            throw Object.assign(new Error('HTTP 503'), { httpStatus: 503, retryAfterMs: 2000 });
          }
          return makeNodeLlmResponse(user.node.nodeId);
        }

        if (firstEpoch1DispatchNow === 0) firstEpoch1DispatchNow = virtualNow;
        epoch1EnteredCount += 1;
        epoch1Active += 1;
        if (epoch1EnteredCount <= 15) {
          epoch1PeakBeforeRecovery = Math.max(epoch1PeakBeforeRecovery, epoch1Active);
        }
        const gate = createDeferred<void>();
        epoch1Gates.push(gate);
        await gate.promise;
        epoch1Active -= 1;
        return makeNodeLlmResponse(user.node.nodeId);
      },
    });

    // Wait for all 16 epoch-0 leaves to enter chatFn
    await epoch0Entered.promise;
    // Trigger 3 simultaneous 429/503s in epoch 0 with Retry-After 1000ms, 4000ms, 2000ms
    epoch0Gates[0].resolve();
    await flushMicrotasks();
    epoch0Gates[1].resolve();
    epoch0Gates[2].resolve();
    await flushMicrotasks();
    // Complete remaining 13 epoch-0 leaves (stale epoch! must NOT count toward recovery!)
    for (let i = 3; i < epoch0Count; i += 1) {
      epoch0Gates[i].resolve();
    }
    await flushMicrotasks(80);

    // Total cooldown waited must reach 4000ms (10000 -> 14000) and never shorten to 2000ms
    assert.equal(firstEpoch1DispatchNow, 14_000, 'shared cooldownUntil must extend to max(1000,4000,2000)=4000ms');
    assert.equal(
      sleepCalls.reduce((sum, v) => sum + v, 0),
      4000,
    );
    // Halved ONLY ONCE: 16 -> 8 (NOT 4 or 2), and 13 stale epoch-0 successes did NOT bump it to 9!
    assert.equal(epoch1Active, 8, 'effectiveConcurrency must halve only once (16 -> 8) and ignore stale epoch successes');

    // Now test threshold for effectiveConcurrency = 8 -> 8 successes required!
    for (let i = 0; i < 7; i += 1) {
      epoch1Gates.shift()!.resolve();
      await flushMicrotasks(20);
      assert.equal(epoch1Active, 8, `after ${i + 1}/8 epoch-1 successes, concurrency must stay at 8`);
    }
    // 8th epoch-1 success bumps effectiveConcurrency 8 -> 9!
    epoch1Gates.shift()!.resolve();
    await flushMicrotasks(20);
    assert.equal(epoch1Active, 9, 'on 8th epoch-1 success, effectiveConcurrency must recover 8 -> 9');
    assert.equal(epoch1PeakBeforeRecovery, 8);

    // Resolve two more leaves (leaf #9 & #10) so writeBuffer reaches batchSize(9)=3 and commits while effectiveConcurrency is 9
    epoch1Gates.shift()!.resolve();
    await flushMicrotasks(20);
    epoch1Gates.shift()!.resolve();
    await flushMicrotasks(20);
    assert.ok(progressEvents.some((e) => e.effectiveConcurrency === 9));

    // Drain remaining epoch-1 work
    let done = false;
    simPromise.finally(() => {
      done = true;
    });
    while (!done) {
      while (epoch1Gates.length > 0) epoch1Gates.shift()!.resolve();
      await flushMicrotasks(10);
    }
    const simRes = await simPromise;
    assert.equal(simRes.status, 'ready');
    assert.ok(progressEvents.some((e) => e.effectiveConcurrency === 8));
  }

  // 3. Verify capped recovery thresholds: effectiveConcurrency 1 -> 4, 16 -> 12, and up to 32 -> 12
  // 3a. effectiveConcurrency = 1 -> threshold = 4 (start concurrency=2, 1 rate limit -> 1)
  {
    let virtualNow = 5000;
    let calls = 0;
    let epoch1Active = 0;
    const epoch1Gates: Array<Deferred<void>> = [];
    const e0Entered = createDeferred<void>();
    const e0Gates = [createDeferred<void>(), createDeferred<void>()];

    const ragStore1 = createMockDagRagStore({ nodes: makeLeafNodes(9, 1000) });
    const p1 = generateDocumentOverview({
      ragStore: ragStore1,
      documentKey: 'paper_dag_1',
      llmConfig: { model: 'gpt-4o-mini' },
      concurrency: 2,
      granularity: 'detailed',
      launchStaggerMs: 0,
      nowImpl: () => virtualNow,
      sleepImpl: async (ms: number) => {
        virtualNow += ms;
      },
      chatRequestImpl: async (_cfg: any, messages: any[]) => {
        const user = parsePromptUser(messages);
        if (user.chapterSummaries) return makeDocLlmResponse('Thr1 Doc', user.chapterSummaries);
        if (calls < 2) {
          const idx = calls++;
          if (calls === 2) e0Entered.resolve();
          await e0Gates[idx].promise;
          if (idx === 0) throw Object.assign(new Error('HTTP 429'), { httpStatus: 429, retryAfterMs: 100 });
          return makeNodeLlmResponse(user.node.nodeId);
        }
        epoch1Active += 1;
        const g = createDeferred<void>();
        epoch1Gates.push(g);
        await g.promise;
        epoch1Active -= 1;
        return makeNodeLlmResponse(user.node.nodeId);
      },
    });
    await e0Entered.promise;
    e0Gates[0].resolve();
    e0Gates[1].resolve();
    await flushMicrotasks(40);
    assert.equal(epoch1Active, 1);

    for (let i = 0; i < 3; i += 1) {
      epoch1Gates.shift()!.resolve();
      await flushMicrotasks(20);
      assert.equal(epoch1Active, 1, `at effectiveConcurrency=1, ${i + 1}/4 successes must stay at 1`);
    }
    epoch1Gates.shift()!.resolve();
    await flushMicrotasks(20);
    assert.equal(epoch1Active, 2, 'at effectiveConcurrency=1, 4th success must recover 1 -> 2');

    let finished = false;
    p1.finally(() => {
      finished = true;
    });
    while (!finished) {
      while (epoch1Gates.length > 0) epoch1Gates.shift()!.resolve();
      await flushMicrotasks(10);
    }
    assert.equal((await p1).status, 'ready');
  }

  // 3b. effectiveConcurrency = 16 -> threshold = 12, AND all steps 16 -> 17 -> ... -> 31 -> 32 capped at 12!
  {
    let virtualNow = 20_000;
    let e0Calls = 0;
    const e0Entered = createDeferred<void>();
    const e0Gates = Array.from({ length: 32 }, () => createDeferred<void>());
    const e1Gates: Array<Deferred<void>> = [];
    let e1Active = 0;

    // 32 (epoch 0) + 16*12 (192 recoveries 16->32) + 40 headroom = 264 leaves
    const ragStore32 = createMockDagRagStore({ nodes: makeLeafNodes(264, 1000) });
    const p32 = generateDocumentOverview({
      ragStore: ragStore32,
      documentKey: 'paper_dag_1',
      llmConfig: { model: 'gpt-4o-mini' },
      concurrency: 32,
      granularity: 'detailed',
      launchStaggerMs: 0,
      maxDocumentOverviewInputTokens: 1_000_000,
      nowImpl: () => virtualNow,
      sleepImpl: async (ms: number) => {
        virtualNow += ms;
      },
      chatRequestImpl: async (_cfg: any, messages: any[]) => {
        const user = parsePromptUser(messages);
        if (user.chapterSummaries) return makeDocLlmResponse('Thr32 Doc', user.chapterSummaries);
        if (e0Calls < 32) {
          const idx = e0Calls++;
          if (e0Calls === 32) e0Entered.resolve();
          await e0Gates[idx].promise;
          if (idx === 0) throw Object.assign(new Error('HTTP 429'), { httpStatus: 429, retryAfterMs: 100 });
          return makeNodeLlmResponse(user.node.nodeId);
        }
        e1Active += 1;
        const g = createDeferred<void>();
        e1Gates.push(g);
        await g.promise;
        e1Active -= 1;
        return makeNodeLlmResponse(user.node.nodeId);
      },
    });

    await e0Entered.promise;
    for (const g of e0Gates) g.resolve();
    await flushMicrotasks(80);
    assert.equal(e1Active, 16, '32 halves to 16 on first 429');

    // Step through every increment from 16 -> 32, proving every single threshold is capped at 12!
    for (let current = 16; current < 32; current += 1) {
      for (let s = 1; s <= 11; s += 1) {
        e1Gates.shift()!.resolve();
        await flushMicrotasks(10);
        assert.equal(e1Active, current, `at concurrency=${current}, ${s}/12 successes must stay at ${current}`);
      }
      e1Gates.shift()!.resolve();
      await flushMicrotasks(10);
      assert.equal(e1Active, current + 1, `at concurrency=${current}, 12th success must recover to ${current + 1}`);
    }

    // At effectiveConcurrency = 32, 12 more successes stay clamped at 32 (never 33)
    for (let s = 1; s <= 12; s += 1) {
      e1Gates.shift()!.resolve();
      await flushMicrotasks(10);
      assert.ok(e1Active <= 32, 'effectiveConcurrency must never exceed targetConcurrency=32');
    }

    let finished = false;
    p32.finally(() => {
      finished = true;
    });
    while (!finished) {
      while (e1Gates.length > 0) e1Gates.shift()!.resolve();
      await flushMicrotasks(10);
    }
    assert.equal((await p32).status, 'ready');
  }

  // 4. Exceeding 3 rate-limit retries fails explicitly (1 initial + 3 retries = 4 calls)
  {
    let virtualNow = 1000;
    let attempts = 0;
    const ragStoreFail = createMockDagRagStore({ nodes: makeLeafNodes(1, 1000) });
    await assert.rejects(
      () =>
        generateDocumentOverview({
          ragStore: ragStoreFail,
          documentKey: 'paper_dag_1',
          llmConfig: { model: 'gpt-4o-mini' },
          concurrency: 1,
          granularity: 'detailed',
          launchStaggerMs: 0,
          nowImpl: () => virtualNow,
          sleepImpl: async (ms: number) => {
            virtualNow += ms;
          },
          chatRequestImpl: async () => {
            attempts += 1;
            throw Object.assign(new Error('HTTP 429 persistent throttle'), {
              httpStatus: 429,
              retryAfterMs: 50,
            });
          },
        }),
      /HTTP 429 persistent throttle/,
    );
    assert.equal(attempts, 4, '1 initial attempt + 3 rate-limit retries = 4 calls before explicit failure');
    assert.equal(ragStoreFail.getSavedOverviewStatuses().at(-1), 'error');
  }

  // 5. Final document overview synthesis handles 429 retry cleanly (with maxRetries: 0)
  {
    let virtualNow = 1000;
    let docAttempts = 0;
    const docMaxRetries: Array<number | undefined> = [];
    const docSleeps: number[] = [];
    const ragStoreFinal = createMockDagRagStore({ nodes: makeLeafNodes(2, 1000) });

    const resFinal = await generateDocumentOverview({
      ragStore: ragStoreFinal,
      documentKey: 'paper_dag_1',
      llmConfig: { model: 'gpt-4o-mini' },
      concurrency: 2,
      granularity: 'detailed',
      launchStaggerMs: 0,
      nowImpl: () => virtualNow,
      sleepImpl: async (ms: number) => {
        docSleeps.push(ms);
        virtualNow += ms;
      },
      chatRequestImpl: async (_cfg: any, messages: any[], extra: any) => {
        const user = parsePromptUser(messages);
        if (user.chapterSummaries) {
          docAttempts += 1;
          docMaxRetries.push(extra?.maxRetries);
          if (docAttempts <= 2) {
            throw Object.assign(new Error('HTTP 429 final synthesis'), {
              httpStatus: 429,
              retryAfterMs: 250,
            });
          }
          return makeDocLlmResponse('Recovered Final Doc', user.chapterSummaries);
        }
        return makeNodeLlmResponse(user.node.nodeId);
      },
    });
    assert.equal(resFinal.status, 'ready');
    assert.equal(docAttempts, 3);
    assert.deepEqual(docMaxRetries, [0, 0, 0]);
    assert.deepEqual(docSleeps, [250, 250]);

    // Exceeding 3 retries during final document synthesis also fails explicitly
    let finalFailAttempts = 0;
    const ragStoreFinalFail = createMockDagRagStore({ nodes: makeLeafNodes(1, 1000) });
    await assert.rejects(
      () =>
        generateDocumentOverview({
          ragStore: ragStoreFinalFail,
          documentKey: 'paper_dag_1',
          llmConfig: { model: 'gpt-4o-mini' },
          concurrency: 1,
          granularity: 'detailed',
          launchStaggerMs: 0,
          nowImpl: () => virtualNow,
          sleepImpl: async (ms: number) => {
            virtualNow += ms;
          },
          chatRequestImpl: async (_cfg: any, messages: any[]) => {
            const user = parsePromptUser(messages);
            if (user.chapterSummaries) {
              finalFailAttempts += 1;
              throw Object.assign(new Error('HTTP 429 final exhausted'), {
                httpStatus: 429,
                retryAfterMs: 50,
              });
            }
            return makeNodeLlmResponse(user.node.nodeId);
          },
        }),
      /HTTP 429 final exhausted/,
    );
    assert.equal(finalFailAttempts, 4, 'final synthesis must stop after 1 initial + 3 retries');
  }
});

// ===========================================================================
// C06: Fatal errors (401/403, rag_source_revision_mismatch) fail-fast, NEVER paused
// ===========================================================================

test('C06: fatal errors (HTTP 401/403 and rag_source_revision_mismatch) fail-fast, abort in-flight HTTP, and never report paused', async () => {
  // 1. HTTP 401 & 403 auth errors
  for (const status of [401, 403]) {
    let failingNodeAttempts = 0;
    const siblingSignals: AbortSignal[] = [];
    const all4Entered = createDeferred<void>();
    let enteredCount = 0;
    const failTrigger = createDeferred<void>();

    const ragStoreAuth = createMockDagRagStore({ nodes: makeLeafNodes(4, 1000) });
    const reqId = `fatal-auth-${status}`;
    const promise = generateDocumentOverview({
      ragStore: ragStoreAuth,
      documentKey: 'paper_dag_1',
      requestId: reqId,
      llmConfig: { model: 'gpt-4o-mini' },
      concurrency: 4,
      granularity: 'detailed',
      launchStaggerMs: 0,
      chatRequestImpl: async (_cfg: any, messages: any[], extra: any) => {
        const user = parsePromptUser(messages);
        const id = user.node.nodeId as string;
        enteredCount += 1;
        if (enteredCount === 4) all4Entered.resolve();
        if (id === 'leaf-1') {
          failingNodeAttempts += 1;
          await failTrigger.promise;
          throw Object.assign(new Error(`HTTP ${status} Auth Denied`), { httpStatus: status });
        }
        siblingSignals.push(extra.signal);
        return await new Promise((_resolve, reject) => {
          extra.signal.addEventListener(
            'abort',
            () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
            { once: true },
          );
        });
      },
    });

    await all4Entered.promise;
    failTrigger.resolve();

    await assert.rejects(() => promise, new RegExp(`HTTP ${status} Auth Denied`));
    assert.equal(failingNodeAttempts, 1, `HTTP ${status} must fail-fast with zero retries`);
    assert.equal(siblingSignals.length, 3);
    assert.equal(
      siblingSignals.every((sig) => sig.aborted),
      true,
      `all in-flight HTTP signals must be aborted on HTTP ${status}`,
    );
    assert.deepEqual(
      ragStoreAuth.getSavedOverviewStatuses(),
      ['running', 'error'],
      `HTTP ${status} must persist error, NEVER paused`,
    );
    assert.equal(ragStoreAuth.getAgentRunRecord(`overview_${reqId}`)?.status, 'error');
  }

  // 2. rag_source_revision_mismatch aborts in-flight HTTP, discards buffer, never writes paused/error to new source
  {
    const siblingSignals: AbortSignal[] = [];
    const allEntered = createDeferred<void>();
    let entered = 0;
    const triggerDrift = createDeferred<void>();
    let batchSaveAttempts = 0;

    const ragStoreDrift = createMockDagRagStore({
      nodes: makeLeafNodes(4, 1000),
      onSaveBatch: (_req, defaultSave) => {
        batchSaveAttempts += 1;
        return defaultSave();
      },
    });
    const reqId = 'fatal-drift-1';
    const promise = generateDocumentOverview({
      ragStore: ragStoreDrift,
      documentKey: 'paper_dag_1',
      requestId: reqId,
      llmConfig: { model: 'gpt-4o-mini' },
      concurrency: 4,
      granularity: 'detailed',
      launchStaggerMs: 0,
      flushIntervalMs: 60_000,
      chatRequestImpl: async (_cfg: any, messages: any[], extra: any) => {
        const user = parsePromptUser(messages);
        const id = user.node.nodeId as string;
        entered += 1;
        if (entered === 4) allEntered.resolve();
        if (id === 'leaf-1') {
          // Succeeds and enters writeBuffer (size 1 < batchSize 2)
          return makeNodeLlmResponse(id);
        }
        if (id === 'leaf-2') {
          await triggerDrift.promise;
          throw new Error('rag_source_revision_mismatch');
        }
        siblingSignals.push(extra.signal);
        return await new Promise((_resolve, reject) => {
          extra.signal.addEventListener(
            'abort',
            () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
            { once: true },
          );
        });
      },
    });

    await allEntered.promise;
    triggerDrift.resolve();

    await assert.rejects(() => promise, /rag_source_revision_mismatch/);
    assert.equal(siblingSignals.length, 2);
    assert.equal(siblingSignals.every((s) => s.aborted), true);
    assert.equal(batchSaveAttempts, 0, 'buffered items must be discarded on source_changed drift');
    assert.deepEqual(
      ragStoreDrift.getSavedOverviewStatuses(),
      ['running'],
      'source drift must NEVER write paused or error status onto the new source revision',
    );
    assert.equal(ragStoreDrift.getAgentRunRecord(`overview_${reqId}`)?.status, 'error');
  }
});

// ===========================================================================
// C07: saveNodeSummariesBatch real SQLite barrier.writeDerived, atomicity & batch sizing
// ===========================================================================

test('C07: saveNodeSummariesBatch enforces barrier.writeDerived, atomic tx with FTS & agent_run_events, adaptive batch sizing, duplicate/missing/drift rollback', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pq-c07-sqlite-'));
  const paths = {
    libraryDatabasePath: path.join(dir, 'library.sqlite'),
    ragDatabasePath: path.join(dir, 'rag.sqlite'),
  };

  const library = new DatabaseSync(paths.libraryDatabasePath);
  library.exec(`
    CREATE TABLE papers (id TEXT PRIMARY KEY, rag_enabled INTEGER, title TEXT);
    CREATE TABLE paper_pdf_sources (
      paper_id TEXT PRIMARY KEY,
      primary_attachment_id TEXT,
      source_revision INTEGER,
      source_paused INTEGER,
      content_hash TEXT
    );
    INSERT INTO papers VALUES ('paper_c07', 1, 'C07 Rotor Study');
    INSERT INTO paper_pdf_sources VALUES ('paper_c07', 'att-1', 0, 0, 'hash-v0');
  `);

  const ragStore = createRagStore(paths, { deferVectorBackfill: true, deferStructureBackfill: true });
  t.after(() => {
    try {
      ragStore.close();
    } catch {}
    try {
      library.close();
    } catch {}
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  });

  // Seed index + 3 outline nodes + agent run
  ragStore.indexDocument({
    documentKey: 'paper_c07',
    sourceType: 'mineru-markdown',
    title: 'C07 Rotor Study',
    sourceRevision: 0,
    sourceSignature: 'sig-c07-v0',
    embeddingModelKey: 'test-embed',
    totalChunkCount: 3,
    chunks: [
      { chunkId: 'c1', chunkIndex: 0, pageIndex: 0, text: 'Blade aeroelastic flutter model', sectionPath: '1 Intro', embedding: [1, 0] },
      { chunkId: 'c2', chunkIndex: 1, pageIndex: 1, text: 'Free wake vortex lattice solver', sectionPath: '2 Method', embedding: [0, 1] },
      { chunkId: 'c3', chunkIndex: 2, pageIndex: 2, text: 'Acoustic FWH radiation results', sectionPath: '3 Results', embedding: [1, 1] },
    ],
  });
  const structured = ragStore.upsertDocumentStructure({
    documentKey: 'paper_c07',
    sourceType: 'mineru-markdown',
    sourceRevision: 0,
    title: 'C07 Rotor Study',
    pageCount: 3,
    mineruHeadings: [
      { title: '1 Intro', level: 1, pageIndex: 0 },
      { title: '2 Method', level: 1, pageIndex: 1 },
      { title: '3 Results', level: 1, pageIndex: 2 },
    ],
  });
  assert.ok(structured.nodes.length >= 3);
  const [n1, n2, n3] = structured.nodes.map((n: any) => n.nodeId);
  const runId = 'run-c07-atomic';
  ragStore.createAgentRun({ runId, sessionId: 'overview:paper_c07', status: 'running', model: 'm1' });

  // 1. Atomic single-tx commit: summaries + rag_nodes_fts + appendAgentRunEventInTx
  const batchRes = ragStore.saveNodeSummariesBatch({
    documentKey: 'paper_c07',
    sourceType: 'mineru-markdown',
    sourceRevision: 0,
    expectedSourceSignature: 'sig-c07-v0',
    items: [
      {
        nodeId: n1,
        summaryText: 'UniqueAeroelasticToken summary for node 1',
        summaryStatus: 'ready',
        summaryModelKey: 'm1',
        summaryInputFingerprint: 'fp-1',
      },
      {
        nodeId: n2,
        summaryText: 'UniqueVortexLatticeToken summary for node 2',
        summaryStatus: 'ready',
        summaryModelKey: 'm1',
        summaryInputFingerprint: 'fp-2',
      },
    ],
    runEvents: [
      { runId, kind: 'stage_progress', ts: 1001, turn: 1, promptTokens: 50, completionTokens: 20, payload: { nodeId: n1 } },
      { runId, kind: 'stage_progress', ts: 1002, turn: 2, promptTokens: 60, completionTokens: 25, payload: { nodeId: n2 } },
    ],
  });
  assert.equal(batchRes.updatedCount, 2);

  // Verify rag_nodes_fts updated atomically
  const ftsHits = ragStore.searchNodeSummaries({ documentKey: 'paper_c07', queryText: 'UniqueVortexLatticeToken', limit: 5 });
  assert.equal(ftsHits.length, 1);
  assert.equal(ftsHits[0].nodeId, n2);

  // Verify agent_run_events + agent_runs updated atomically
  const runRecord = ragStore.getAgentRun({ runId });
  assert.equal(runRecord.promptTokens, 110);
  assert.equal(runRecord.completionTokens, 45);
  assert.equal(runRecord.turns, 2);
  assert.equal(ragStore.getAgentRunEvents({ runId }).length, 2);

  // 2. Rejects duplicate nodeId and rolls back
  assert.throws(
    () =>
      ragStore.saveNodeSummariesBatch({
        documentKey: 'paper_c07',
        sourceType: 'mineru-markdown',
        sourceRevision: 0,
        expectedSourceSignature: 'sig-c07-v0',
        items: [
          { nodeId: n3, summaryText: 'Dup 1', summaryStatus: 'ready', summaryModelKey: 'm1' },
          { nodeId: n3, summaryText: 'Dup 2', summaryStatus: 'ready', summaryModelKey: 'm1' },
        ],
      }),
    /Duplicate RAG nodeId/,
  );

  // 3. Rolls back completely on missing node (valid n3 + missing node)
  assert.throws(
    () =>
      ragStore.saveNodeSummariesBatch({
        documentKey: 'paper_c07',
        sourceType: 'mineru-markdown',
        sourceRevision: 0,
        expectedSourceSignature: 'sig-c07-v0',
        items: [
          { nodeId: n3, summaryText: 'ShouldRollbackMissingNode', summaryStatus: 'ready', summaryModelKey: 'm1' },
          { nodeId: 'non-existent-node', summaryText: 'Nope', summaryStatus: 'ready', summaryModelKey: 'm1' },
        ],
        runEvents: [
          { runId, kind: 'stage_progress', ts: 1003, turn: 3, promptTokens: 99, completionTokens: 99, payload: { nodeId: n3 } },
        ],
      }),
    /RAG node not found/,
  );

  // 4. Rolls back completely when runEvent fails (unknown runId) — proves summaries & runEvents share 1 transaction!
  assert.throws(
    () =>
      ragStore.saveNodeSummariesBatch({
        documentKey: 'paper_c07',
        sourceType: 'mineru-markdown',
        sourceRevision: 0,
        expectedSourceSignature: 'sig-c07-v0',
        items: [
          { nodeId: n3, summaryText: 'ShouldRollbackBadEvent', summaryStatus: 'ready', summaryModelKey: 'm1' },
        ],
        runEvents: [
          { runId: 'unknown-run-id', kind: 'stage_progress', ts: 1004, turn: 4, promptTokens: 10, completionTokens: 10, payload: {} },
        ],
      }),
    /Unknown agent run/,
  );

  // 5. Rolls back completely on sourceSignature drift
  assert.throws(
    () =>
      ragStore.saveNodeSummariesBatch({
        documentKey: 'paper_c07',
        sourceType: 'mineru-markdown',
        sourceRevision: 0,
        expectedSourceSignature: 'sig-c07-DRIFTED',
        items: [
          { nodeId: n3, summaryText: 'ShouldRollbackSigDrift', summaryStatus: 'ready', summaryModelKey: 'm1' },
        ],
      }),
    /Overview source changed/,
  );

  // Verify n3 is still clean and agent_run_events count is still 2 after all 4 rejected calls
  const ragRo = new DatabaseSync(paths.ragDatabasePath, { readOnly: true });
  try {
    const n3Row = ragRo
      .prepare('SELECT summary_text, summary_status FROM rag_nodes WHERE document_key = ? AND node_id = ?')
      .get('paper_c07', n3) as any;
    assert.equal(n3Row.summary_text, null);
    assert.equal(ragStore.getAgentRunEvents({ runId }).length, 2);
  } finally {
    ragRo.close();
  }

  // 6. Runs under barrier.writeDerived: NEVER deletes index, NEVER updates rag_pdf_sources, NEVER clears source_paused
  library.exec("UPDATE paper_pdf_sources SET source_revision = 1, source_paused = 1 WHERE paper_id = 'paper_c07'");
  assert.throws(
    () =>
      ragStore.saveNodeSummariesBatch({
        documentKey: 'paper_c07',
        sourceType: 'mineru-markdown',
        sourceRevision: 0,
        expectedSourceSignature: 'sig-c07-v0',
        items: [{ nodeId: n3, summaryText: 'Blocked', summaryStatus: 'ready', summaryModelKey: 'm1' }],
      }),
    /rag_source_paused|rag_source_revision_mismatch/,
  );
  // Even when unpaused at revision 1 (mismatched with rag_pdf_sources stamp 0), writeDerived blocks without purging!
  library.exec("UPDATE paper_pdf_sources SET source_paused = 0 WHERE paper_id = 'paper_c07'");
  assert.throws(
    () =>
      ragStore.saveNodeSummariesBatch({
        documentKey: 'paper_c07',
        sourceType: 'mineru-markdown',
        sourceRevision: 1,
        expectedSourceSignature: 'sig-c07-v0',
        items: [{ nodeId: n3, summaryText: 'StaleStamp', summaryStatus: 'ready', summaryModelKey: 'm1' }],
      }),
    /rag_source_revision_mismatch/,
  );

  const ragVerify = new DatabaseSync(paths.ragDatabasePath, { readOnly: true });
  try {
    const chunkCount = (ragVerify.prepare("SELECT COUNT(*) AS n FROM rag_chunks WHERE document_key = 'paper_c07'").get() as any).n;
    const stampRow = ragVerify.prepare("SELECT source_revision FROM rag_pdf_sources WHERE paper_id = 'paper_c07'").get() as any;
    assert.equal(chunkCount, 3, 'barrier.writeDerived must NEVER delete rag_chunks');
    assert.equal(stampRow.source_revision, 0, 'barrier.writeDerived must NEVER touch rag_pdf_sources');
  } finally {
    ragVerify.close();
  }

  // 7. Adaptive batch sizing: size 1 at concurrency=1, up to 8 at concurrency=32
  const storeC1 = createMockDagRagStore({ nodes: makeLeafNodes(5, 1000) });
  await generateDocumentOverview({
    ragStore: storeC1,
    documentKey: 'paper_dag_1',
    llmConfig: { model: 'gpt-4o-mini' },
    concurrency: 1,
    granularity: 'detailed',
    launchStaggerMs: 0,
    flushIntervalMs: 60_000,
    chatRequestImpl: async (_cfg: any, messages: any[]) => {
      const user = parsePromptUser(messages);
      return user.chapterSummaries
        ? makeDocLlmResponse('C1 Doc', user.chapterSummaries)
        : makeNodeLlmResponse(user.node.nodeId);
    },
  });
  assert.deepEqual(storeC1.getBatchSizes(), [1, 1, 1, 1, 1], 'concurrency 1 must use batch size 1');

  // High concurrency (32): release 24 simultaneous completions while holding 1st flush briefly so buffer accumulates >= 8
  const storeC32 = createMockDagRagStore({
    nodes: makeLeafNodes(24, 1000),
    onSaveBatch: async (_req, defaultSave) => {
      await Promise.resolve();
      return defaultSave();
    },
  });
  const all24Ready = createDeferred<void>();
  const release24 = createDeferred<void>();
  let entered24 = 0;
  const pC32 = generateDocumentOverview({
    ragStore: storeC32,
    documentKey: 'paper_dag_1',
    llmConfig: { model: 'gpt-4o-mini' },
    concurrency: 32,
    granularity: 'detailed',
    launchStaggerMs: 0,
    flushIntervalMs: 60_000,
    maxDocumentOverviewInputTokens: 1_000_000,
    chatRequestImpl: async (_cfg: any, messages: any[]) => {
      const user = parsePromptUser(messages);
      if (user.chapterSummaries) return makeDocLlmResponse('C32 Doc', user.chapterSummaries);
      entered24 += 1;
      if (entered24 === 24) all24Ready.resolve();
      await release24.promise;
      return makeNodeLlmResponse(user.node.nodeId);
    },
  });
  await all24Ready.promise;
  release24.resolve();
  await pC32;

  const sizes32 = storeC32.getBatchSizes();
  assert.ok(Math.max(...sizes32) === 8, `expected high-concurrency batch size up to 8, got ${JSON.stringify(sizes32)}`);
  assert.ok(sizes32.every((sz: number) => sz >= 1 && sz <= 8));
});

// ===========================================================================
// C08: Pause / timer-flush / teardown races
// ===========================================================================

test('C08: pause during in-flight flush commits cleanly, timer flush failure routes to flush_failed with zero unhandled rejections, resume skips committed, zero late writes', async () => {
  // 1. Pausing while flush is in-flight commits both in-flight batch AND valid buffered items cleanly,
  //    then resuming skips already-committed nodes, and ZERO late writes happen after return!
  {
    const flushInFlight = createDeferred<void>();
    const releaseFlush = createDeferred<void>();
    const leaf3Buffered = createDeferred<void>();
    const leaf4Entered = createDeferred<void>();
    const leaf3Gate = createDeferred<void>();
    let flushCalls = 0;

    const ragStore = createMockDagRagStore({
      nodes: makeLeafNodes(4, 1000),
      onSaveBatch: async (_req, defaultSave) => {
        flushCalls += 1;
        if (flushCalls === 1) {
          flushInFlight.resolve();
          await releaseFlush.promise;
        }
        return defaultSave();
      },
    });

    const reqId = 'c08-pause-inflight';
    const pauseRun = generateDocumentOverview({
      ragStore,
      documentKey: 'paper_dag_1',
      requestId: reqId,
      llmConfig: { model: 'gpt-4o-mini' },
      concurrency: 4, // batchSize = 2
      granularity: 'detailed',
      launchStaggerMs: 0,
      flushIntervalMs: 60_000,
      chatRequestImpl: async (_cfg: any, messages: any[], extra: any) => {
        const user = parsePromptUser(messages);
        if (user.chapterSummaries) return makeDocLlmResponse('Pause Doc', user.chapterSummaries);
        const id = user.node.nodeId as string;
        if (id === 'leaf-1' || id === 'leaf-2') {
          return makeNodeLlmResponse(id);
        }
        if (id === 'leaf-3') {
          await leaf3Gate.promise;
          leaf3Buffered.resolve();
          return makeNodeLlmResponse(id);
        }
        leaf4Entered.resolve();
        return await new Promise((_resolve, reject) => {
          extra.signal.addEventListener(
            'abort',
            () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
            { once: true },
          );
        });
      },
    });

    // Leaves 1 & 2 complete and hold flush #1 in-flight; leaf 4 is waiting in HTTP
    await Promise.all([flushInFlight.promise, leaf4Entered.promise]);
    // Let leaf 3 finish and enter writeBuffer WHILE flush #1 is still in-flight
    leaf3Gate.resolve();
    await leaf3Buffered.promise;
    await flushMicrotasks();

    // Pause while flush #1 is in-flight!
    const pauseAck = pauseDocumentOverview(reqId);
    assert.equal(pauseAck.paused, true);

    // Release flush #1 -> finally awaits flush #1 AND drains leaf-3 from writeBuffer cleanly
    releaseFlush.resolve();
    const pausedRes = await pauseRun;
    const writeSeqAtReturn = ragStore.getWriteSeq();

    assert.equal(pausedRes.ok, true);
    assert.equal(pausedRes.paused, true);
    assert.equal(pausedRes.status, 'paused');
    assert.equal(pausedRes.completedNodeCount, 3);
    assert.deepEqual([...ragStore.getSavedNodeIds()].sort(), ['leaf-1', 'leaf-2', 'leaf-3']);

    // Verify ZERO late async writes after generateDocumentOverview() resolves!
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(ragStore.getWriteSeq(), writeSeqAtReturn, 'ZERO late writes allowed after pause resolves');

    // Resume on same store -> skips all 3 already-committed nodes!
    const resumedCalls: string[] = [];
    const resumedRes = await generateDocumentOverview({
      ragStore,
      documentKey: 'paper_dag_1',
      llmConfig: { model: 'gpt-4o-mini' },
      concurrency: 4,
      granularity: 'detailed',
      launchStaggerMs: 0,
      forceRegenerate: false,
      chatRequestImpl: async (_cfg: any, messages: any[]) => {
        const user = parsePromptUser(messages);
        if (user.chapterSummaries) {
          resumedCalls.push('DOC');
          return makeDocLlmResponse('Pause Doc', user.chapterSummaries);
        }
        resumedCalls.push(user.node.nodeId);
        return makeNodeLlmResponse(user.node.nodeId);
      },
    });
    assert.equal(resumedRes.status, 'ready');
    assert.equal(resumedRes.skippedNodeCount, 3);
    assert.deepEqual(resumedCalls, ['leaf-4', 'DOC'], 'resume must skip all 3 committed leaves');
  }

  // 2. Timer-triggered flush failure routes into main error channel (flush_failed) with ZERO unhandled rejections
  {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      let leaf2Aborted = false;
      const ragStoreFailFlush = createMockDagRagStore({
        nodes: makeLeafNodes(2, 1000),
        onSaveBatch: async () => {
          throw new Error('SQLITE_IOERR_DISK_FULL');
        },
      });

      const failRun = generateDocumentOverview({
        ragStore: ragStoreFailFlush,
        documentKey: 'paper_dag_1',
        llmConfig: { model: 'gpt-4o-mini' },
        concurrency: 4, // batchSize = 2, so 1 finished leaf waits for flushIntervalMs timer!
        granularity: 'detailed',
        launchStaggerMs: 0,
        flushIntervalMs: 20,
        chatRequestImpl: async (_cfg: any, messages: any[], extra: any) => {
          const user = parsePromptUser(messages);
          if (user.node.nodeId === 'leaf-1') {
            return makeNodeLlmResponse('leaf-1');
          }
          return await new Promise((_resolve, reject) => {
            extra.signal.addEventListener(
              'abort',
              () => {
                leaf2Aborted = true;
                reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
              },
              { once: true },
            );
          });
        },
      });

      await assert.rejects(() => failRun, /SQLITE_IOERR_DISK_FULL/);
      const writeSeqAfterReject = ragStoreFailFlush.getWriteSeq();
      await new Promise((r) => setTimeout(r, 40));

      assert.equal(leaf2Aborted, true, 'timer flush failure must abort in-flight HTTP');
      assert.equal(unhandled.length, 0, 'timer flush failure must produce ZERO unhandledRejection events');
      assert.equal(ragStoreFailFlush.getSavedOverviewStatuses().at(-1), 'error');
      assert.equal(
        ragStoreFailFlush.getWriteSeq(),
        writeSeqAfterReject,
        'ZERO late writes allowed after flush_failed rejection',
      );
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  }
});

// ===========================================================================
// C09: Legacy mock ragStore lacking saveNodeSummariesBatch falls back cleanly
// ===========================================================================

test('C09: legacy ragStore without saveNodeSummariesBatch falls back seamlessly to saveNodeSummary + appendAgentRunEvent', async () => {
  const ragStore = createMockDagRagStore({
    includeBatchMethod: false,
    nodes: [
      makeMockNode({ nodeId: 'ch1', parentNodeId: null, depth: 1, ordinal: 1, tokenEstimate: 6000 }),
      makeMockNode({ nodeId: 'ch1-1', parentNodeId: 'ch1', depth: 2, ordinal: 2, tokenEstimate: 3000 }),
      makeMockNode({ nodeId: 'ch1-2', parentNodeId: 'ch1', depth: 2, ordinal: 3, tokenEstimate: 3000 }),
    ],
  });
  assert.equal(ragStore.saveNodeSummariesBatch, undefined);

  const res = await generateDocumentOverview({
    ragStore,
    documentKey: 'paper_dag_1',
    requestId: 'c09-legacy',
    llmConfig: { model: 'gpt-4o-mini' },
    concurrency: 2,
    granularity: 'detailed',
    launchStaggerMs: 0,
    chatRequestImpl: async (_cfg: any, messages: any[]) => {
      const user = parsePromptUser(messages);
      return user.chapterSummaries
        ? makeDocLlmResponse('Legacy Doc', user.chapterSummaries)
        : makeNodeLlmResponse(user.node.nodeId);
    },
  });

  assert.equal(res.status, 'ready');
  assert.equal(ragStore.getSaveSingleCalls(), 3);
  assert.deepEqual([...ragStore.getSavedNodeIds()].sort(), ['ch1', 'ch1-1', 'ch1-2']);
  assert.equal(ragStore.getRunEvents().length, 4, '3 node events + 1 document overview event via appendAgentRunEvent');
  assert.equal(ragStore.getAgentRunRecord('overview_c09-legacy')?.status, 'done');
});

// ===========================================================================
// C10: Zero-TTL per-dispatch-batch checkSource() coalescing + bounded section read
// ===========================================================================

test('C10: zero-TTL checkSource coalescing (stagger=0 vs 50ms), bounded <=6 section reads released before HTTP, and 1ms source switch blocks batch 2', async (t) => {
  // 1. launchStaggerMs = 0: initial 6-leaf batch shares 1 checkSource() call
  {
    const ragStore = createMockDagRagStore({ nodes: makeLeafNodes(6, 1000) });
    const all6Entered = createDeferred<void>();
    const release6 = createDeferred<void>();
    let entered = 0;

    const p = generateDocumentOverview({
      ragStore,
      documentKey: 'paper_dag_1',
      llmConfig: { model: 'gpt-4o-mini' },
      concurrency: 6,
      granularity: 'detailed',
      launchStaggerMs: 0,
      chatRequestImpl: async (_cfg: any, messages: any[]) => {
        const user = parsePromptUser(messages);
        if (user.chapterSummaries) return makeDocLlmResponse('Coalesce0 Doc', user.chapterSummaries);
        entered += 1;
        if (entered === 6) all6Entered.resolve();
        await release6.promise;
        return makeNodeLlmResponse(user.node.nodeId);
      },
    });

    await all6Entered.promise;
    assert.equal(ragStore.getCheckSourceCalls(), 1, 'launchStaggerMs=0 initial batch must share exactly 1 checkSource() call');
    release6.resolve();
    await p;
    assert.equal(ragStore.getCheckSourceCalls(), 2, '1 leaf batch + 1 final doc synthesis = 2 checkSource() calls');
  }

  // 2. Real launchStaggerMs = 50 (virtual clock): each staggered dispatch batch calls checkSource() freshly
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    const ragStore = createMockDagRagStore({ nodes: makeLeafNodes(11, 1000) });
    const releaseAll = createDeferred<void>();
    const p = generateDocumentOverview({
      ragStore,
      documentKey: 'paper_dag_1',
      llmConfig: { model: 'gpt-4o-mini' },
      concurrency: 11,
      granularity: 'detailed',
      launchStaggerMs: 50,
      chatRequestImpl: async (_cfg: any, messages: any[]) => {
        const user = parsePromptUser(messages);
        if (user.chapterSummaries) return makeDocLlmResponse('Stagger50 Doc', user.chapterSummaries);
        await releaseAll.promise;
        return makeNodeLlmResponse(user.node.nodeId);
      },
    });

    // t = 0: wave of 8 shares 1 checkSource()
    await flushMicrotasks(40);
    assert.equal(ragStore.getCheckSourceCalls(), 1);
    // t = 50ms: 9th leaf dispatches -> fresh checkSource()
    t.mock.timers.tick(50);
    await flushMicrotasks(20);
    assert.equal(ragStore.getCheckSourceCalls(), 2);
    // t = 100ms: 10th leaf dispatches -> fresh checkSource()
    t.mock.timers.tick(50);
    await flushMicrotasks(20);
    assert.equal(ragStore.getCheckSourceCalls(), 3);
    // t = 150ms: 11th leaf dispatches -> fresh checkSource()
    t.mock.timers.tick(50);
    await flushMicrotasks(20);
    assert.equal(ragStore.getCheckSourceCalls(), 4);

    releaseAll.resolve();
    await p;
  } finally {
    t.mock.timers.reset();
  }

  // 3. Bounded section read concurrency <= 6 at concurrency 32 AND read slots released BEFORE waiting on HTTP
  {
    let activeReads = 0;
    let peakActiveReads = 0;
    let activeHttp = 0;
    let peakHttp = 0;
    let readsWhileAll32InHttp = -1;
    const all32InHttp = createDeferred<void>();
    const release32Http = createDeferred<void>();

    const ragStore = createMockDagRagStore({
      nodes: makeLeafNodes(32, 1000),
      onReadSection: async (req) => {
        activeReads += 1;
        peakActiveReads = Math.max(peakActiveReads, activeReads);
        await new Promise((resolve) => setImmediate(resolve));
        activeReads -= 1;
        return {
          sourceRevision: 0,
          sourceSignature: 'sig-v1',
          chunks: [{ chunkId: `c-${req.nodeId}`, pageIndex: 0, pageNumber: 1, text: `Body of ${req.nodeId}` }],
          hasMore: false,
          stoppedByTokenCap: false,
        };
      },
    });

    const p = generateDocumentOverview({
      ragStore,
      documentKey: 'paper_dag_1',
      llmConfig: { model: 'gpt-4o-mini' },
      concurrency: 32,
      granularity: 'detailed',
      launchStaggerMs: 0,
      maxDocumentOverviewInputTokens: 1_000_000,
      chatRequestImpl: async (_cfg: any, messages: any[]) => {
        const user = parsePromptUser(messages);
        if (user.chapterSummaries) return makeDocLlmResponse('ReadBound Doc', user.chapterSummaries);
        activeHttp += 1;
        peakHttp = Math.max(peakHttp, activeHttp);
        if (activeHttp === 32) {
          readsWhileAll32InHttp = activeReads;
          all32InHttp.resolve();
        }
        await release32Http.promise;
        activeHttp -= 1;
        return makeNodeLlmResponse(user.node.nodeId);
      },
    });

    await all32InHttp.promise;
    release32Http.resolve();
    const res = await p;
    assert.equal(res.status, 'ready');
    assert.equal(peakActiveReads, 6, `section read concurrency must saturate at and stay <= 6, got ${peakActiveReads}`);
    assert.equal(peakHttp, 32, 'all 32 leaves must reach HTTP concurrently (read slots released before HTTP!)');
    assert.equal(readsWhileAll32InHttp, 0, 'zero read slots should remain held while waiting on HTTP');
  }

  // 4. Switching source 1ms after batch 1 completes blocks batch 2 with ZERO LLM calls for batch 2!
  {
    let virtualNow = 1000;
    const llmCalledNodes: string[] = [];
    const batch1DoneGate = createDeferred<void>();
    let batch1CompletedCount = 0;

    const ragStore = createMockDagRagStore({
      nodes: makeLeafNodes(4, 1000),
      onCheckSource: () => {
        if (virtualNow >= 1001) {
          return {
            documentKey: 'paper_dag_1',
            sourceType: 'mineru-markdown',
            status: 'ready',
            sourceRevision: 1,
            sourceSignature: 'sig-v2',
          };
        }
        return {
          documentKey: 'paper_dag_1',
          sourceType: 'mineru-markdown',
          status: 'ready',
          sourceRevision: 0,
          sourceSignature: 'sig-v1',
        };
      },
    });

    await assert.rejects(
      () =>
        generateDocumentOverview({
          ragStore,
          documentKey: 'paper_dag_1',
          llmConfig: { model: 'gpt-4o-mini' },
          concurrency: 2,
          granularity: 'detailed',
          launchStaggerMs: 0,
          nowImpl: () => virtualNow,
          chatRequestImpl: async (_cfg: any, messages: any[]) => {
            const user = parsePromptUser(messages);
            const id = user.node?.nodeId ?? 'DOC';
            llmCalledNodes.push(id);
            batch1CompletedCount += 1;
            if (batch1CompletedCount === 2) {
              // Source switches just 1ms after batch 1 completes!
              virtualNow += 1;
              ragStore.setSourceState({ sourceRevision: 1, sourceSignature: 'sig-v2' });
              batch1DoneGate.resolve();
            }
            await batch1DoneGate.promise;
            return makeNodeLlmResponse(id);
          },
        }),
      /OVERVIEW_SOURCE_CHANGED/,
    );
    assert.equal(llmCalledNodes.length, 2, 'batch 2 must trigger ZERO LLM calls after 1ms source switch');
    assert.equal(ragStore.getCheckSourceCalls(), 2);
  }

  // 5. Section-read semaphore stays strictly <= 6 at concurrency 7, concurrency 8, and explicit override > 6
  for (const cfg of [
    { label: 'concurrency=7', concurrency: 7, maxSectionReadConcurrency: undefined },
    { label: 'concurrency=8', concurrency: 8, maxSectionReadConcurrency: undefined },
    { label: 'explicit override=12', concurrency: 12, maxSectionReadConcurrency: 12 },
  ]) {
    let activeReads = 0;
    let peakReads = 0;
    const ragStore = createMockDagRagStore({
      nodes: makeLeafNodes(16, 1000),
      onReadSection: async (req) => {
        activeReads += 1;
        peakReads = Math.max(peakReads, activeReads);
        await new Promise((resolve) => setImmediate(resolve));
        activeReads -= 1;
        return {
          sourceRevision: 0,
          sourceSignature: 'sig-v1',
          chunks: [{ chunkId: `c-${req.nodeId}`, pageIndex: 0, pageNumber: 1, text: `Body of ${req.nodeId}` }],
          hasMore: false,
          stoppedByTokenCap: false,
        };
      },
    });
    const res = await generateDocumentOverview({
      ragStore,
      documentKey: 'paper_dag_1',
      llmConfig: { model: 'gpt-4o-mini' },
      concurrency: cfg.concurrency,
      ...(cfg.maxSectionReadConcurrency !== undefined
        ? { maxSectionReadConcurrency: cfg.maxSectionReadConcurrency }
        : {}),
      granularity: 'detailed',
      launchStaggerMs: 0,
      chatRequestImpl: async (_c: any, messages: any[]) => {
        const user = parsePromptUser(messages);
        if (user.chapterSummaries) return makeDocLlmResponse('Doc', user.chapterSummaries);
        return makeNodeLlmResponse(user.node.nodeId);
      },
    });
    assert.equal(res.status, 'ready');
    assert.ok(
      peakReads >= 2 && peakReads <= 6,
      `${cfg.label}: section-read semaphore must remain <= 6 (got ${peakReads})`,
    );
  }
});

// ===========================================================================
// C11: overviewLowReasoning + AssistantSidebar preset propagation
// ===========================================================================

test('C11: overviewLowReasoning defaults false, gates reasoningEffort=low strictly to reasoning models, and AssistantSidebar preserves preset reasoningEffort & maxOutputTokens', async (t) => {
  // 1. Default contract is false
  assert.equal(appSettingsContract.OVERVIEW_LOW_REASONING_DEFAULT, false);
  assert.equal(appSettingsContract.normalizeOverviewLowReasoning(undefined), false);
  assert.equal(appSettingsContract.normalizeOverviewLowReasoning('true'), false);
  assert.equal(appSettingsContract.normalizeOverviewLowReasoning(true), true);
  assert.equal(
    appSettingsContract.buildPublicAppSettings({ version: 2, revision: 1, settings: {} }).settings.overviewLowReasoning,
    false,
  );

  const sampleMessages = [
    { role: 'system', content: 'Return JSON.' },
    { role: 'user', content: 'Summarize section.' },
  ];

  async function captureEffectiveConfig(model: string, overviewLowReasoning?: boolean) {
    let capturedConfig: Record<string, any> | null = null;
    const ragStore = createMockDagRagStore({ nodes: makeLeafNodes(1, 1000) });
    await generateDocumentOverview({
      ragStore,
      documentKey: 'paper_dag_1',
      llmConfig: { model, baseUrl: 'https://example.invalid/v1', apiKey: 'sk-test', temperature: 0.3 },
      overviewLowReasoning,
      granularity: 'detailed',
      launchStaggerMs: 0,
      chatRequestImpl: async (cfg: any, messages: any[]) => {
        const user = parsePromptUser(messages);
        if (!user.chapterSummaries) capturedConfig = cfg;
        return user.chapterSummaries
          ? makeDocLlmResponse('Reasoning Doc', user.chapterSummaries)
          : makeNodeLlmResponse(user.node.nodeId);
      },
    });
    assert.ok(capturedConfig);
    return capturedConfig as Record<string, any>;
  }

  // Default (omitted / false) does NOT inject reasoningEffort even for o3
  const o3Default = await captureEffectiveConfig('o3', undefined);
  assert.equal(o3Default.reasoningEffort, undefined);
  const o3ExplicitFalse = await captureEffectiveConfig('o3', false);
  assert.equal(o3ExplicitFalse.reasoningEffort, undefined);

  // Explicit true injects reasoningEffort: 'low' ONLY for reasoning-capable models
  for (const reasoningModel of ['o3', 'gpt-5', 'claude-sonnet-4-5', 'gemini-2.5-pro', 'deepseek-reasoner']) {
    const cfg = await captureEffectiveConfig(reasoningModel, true);
    assert.equal(cfg.reasoningEffort, 'low', `${reasoningModel} must receive reasoningEffort: 'low'`);

    const chatBody = buildChatRequestBody(cfg, sampleMessages, { responseFormat: { type: 'json_object' } });
    assert.equal(chatBody.reasoning_effort, 'low', `${reasoningModel} Chat Completions must include reasoning_effort='low'`);
    assert.equal(chatBody.temperature, undefined, `${reasoningModel} must omit temperature when reasoning_effort is set`);

    const respBody = buildResponsesRequestBody(cfg, sampleMessages, { responseFormat: { type: 'json_object' } });
    assert.equal(respBody.reasoning?.effort, 'low', `${reasoningModel} Responses body must include reasoning.effort='low'`);
    assert.equal(respBody.temperature, undefined);
  }

  // Non-reasoning models / custom generic gateways MUST NOT receive reasoningEffort: 'low'
  for (const nonReasoningModel of ['gpt-4o-mini', 'custom/my-gateway-v2']) {
    const cfg = await captureEffectiveConfig(nonReasoningModel, true);
    assert.equal(cfg.reasoningEffort, undefined, `${nonReasoningModel} must NOT receive reasoningEffort`);

    const chatBody = buildChatRequestBody(cfg, sampleMessages, { responseFormat: { type: 'json_object' } });
    assert.equal(chatBody.reasoning_effort, undefined);
    assert.equal(chatBody.temperature, 0.3, `${nonReasoningModel} must keep temperature intact`);

    const respBody = buildResponsesRequestBody(cfg, sampleMessages, { responseFormat: { type: 'json_object' } });
    assert.equal(respBody.reasoning, undefined);
    assert.equal(respBody.temperature, 0.3);
  }

  // 2. AssistantSidebar preset logic preserves reasoningEffort & maxOutputTokens into LongDocOverviewPanel
  const capturedPanelProps: Array<Record<string, any>> = [];
  (globalThis as Record<string, any>).__pqC11CaptureOverviewPanel = (props: Record<string, any>) => {
    capturedPanelProps.push(props);
  };
  t.after(() => {
    delete (globalThis as Record<string, any>).__pqC11CaptureOverviewPanel;
  });

  const sidebarModule = await loadBundledTs<typeof import('../src/features/reader/AssistantSidebar.tsx')>(
    'src/features/reader/AssistantSidebar.tsx',
    [
      {
        name: 'stub-assistant-sidebar-children',
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /^\.\/LongDocOverviewPanel$/ }, () => ({
            path: 'stub-overview-panel',
            namespace: 'c11-stub',
          }));
          pluginBuild.onResolve(
            {
              filter:
                /^(?:lucide-react|\.\.\/\.\.\/i18n\/uiLanguage|\.\.\/\.\.\/utils\/perfTrace|\.\/assistantSidebarChat|\.\/assistantSidebarDrawers|\.\/assistantSidebarPrimitives|\.\.\/notes\/NotesSidebar)$/,
            },
            (args) => ({
              path: args.path,
              namespace: 'c11-stub',
            }),
          );
          pluginBuild.onLoad({ filter: /.*/, namespace: 'c11-stub' }, (args) => {
            if (args.path === 'stub-overview-panel') {
              return {
                loader: 'js',
                contents: `
                  const React = require('react');
                  exports.LongDocOverviewPanel = function LongDocOverviewPanel(props) {
                    globalThis.__pqC11CaptureOverviewPanel(props);
                    return React.createElement('div', { 'data-testid': 'stub-overview-panel' });
                  };
                `,
              };
            }
            if (args.path.endsWith('uiLanguage')) {
              return { loader: 'js', contents: `exports.useLocaleText = () => (_zh, en) => en;` };
            }
            if (args.path.endsWith('perfTrace')) {
              return { loader: 'js', contents: `exports.perfMark = () => {}; exports.perfMeasure = () => {};` };
            }
            return {
              loader: 'js',
              contents: `
                const React = require('react');
                const Stub = () => React.createElement('div');
                exports.default = Stub;
                for (const name of [
                  'FileText', 'Info', 'Languages', 'MessageSquare', 'PanelRightOpen', 'Settings2',
                  'ChatPanel', 'ChatWorkspacePanel',
                  'InfoDrawerContent', 'TranslateDrawerContent',
                  'SectionCard', 'SelectionPanel', 'SummaryPanel',
                  'NotesSidebar',
                ]) {
                  exports[name] = Stub;
                }
              `,
            };
          });
        },
      },
    ],
    ['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime'],
  );

  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevActEnv = (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  const React = require('react');
  const { createRoot } = require('react-dom/client');
  const { act } = React;
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);

  t.after(async () => {
    await act(async () => {
      root.unmount();
    });
    dom.window.close();
    Object.assign(globalThis, {
      window: prevWindow,
      document: prevDocument,
      IS_REACT_ACT_ENVIRONMENT: prevActEnv,
    });
  });

  const baseSidebarProps: Record<string, any> = {
    activePanel: 'info',
    onActivePanelChange: () => {},
    documentTitle: 'Preset Test Thesis',
    hasBlocks: true,
    aiConfigured: true,
    notes: [],
    activeNoteId: null,
    notesLoading: false,
    notesSaving: false,
    notesError: '',
    qaSessions: [],
    currentPaperWorkspaceId: 'native-library:paper_c11',
    selectedQaSessionId: '',
    qaMessages: [],
    qaInput: '',
    qaAttachments: [],
    qaRagEnabled: true,
    qaRetrievalMode: 'adaptive',
    retrievalRound: 0,
    retrievalMaxRounds: 3,
    retrievalSteps: [],
    retrievalCitations: [],
    retrievalTrace: null,
    qaScopeMode: 'current',
    qaScopePaperIds: [],
    qaScopePaperOptions: [],
    qaAnswerRenderMode: 'markdown',
    qaLoading: false,
    qaError: '',
    onQaInputChange: () => {},
    onQaSubmit: () => {},
    onQaPresetChange: () => {},
    onQaRagEnabledChange: () => {},
    onQaRetrievalModeChange: () => {},
    onQaScopeChange: () => {},
    onQaAnswerRenderModeChange: () => {},
    onQaReasoningEffortChange: () => {},
    onQaSessionCreate: () => {},
    onQaSessionSelect: () => {},
    onQaSessionDelete: () => {},
    onSelectImageAttachments: () => {},
    onSelectFileAttachments: () => {},
    onCaptureScreenshot: () => {},
    onRemoveAttachment: () => {},
    onCitationClick: () => {},
    onCreateStandaloneNote: () => {},
    onSelectNote: () => {},
    onUpdateNote: () => {},
    onDeleteNote: () => {},
    onJumpToNoteAnchor: () => {},
    onAddSelectionToNote: () => {},
    onSaveAssistantMessageAsNote: () => {},
    selectedExcerpt: null,
    selectedExcerptTranslation: '',
    selectedExcerptTranslating: false,
    selectedExcerptError: '',
    onAppendSelectedExcerptToQa: () => {},
    onTranslateSelectedExcerpt: () => {},
    onClearSelectedExcerpt: () => {},
  };

  // Case A: explicit preset reasoningEffort + maxOutputTokens preserved verbatim
  await act(async () => {
    root.render(
      React.createElement(sidebarModule.AssistantSidebar, {
        ...baseSidebarProps,
        selectedQaPresetId: 'preset-r1',
        qaReasoningEffort: 'high',
        qaModelPresets: [
          {
            id: 'preset-r1',
            label: 'o3',
            baseUrl: 'https://api.openai.com/v1',
            apiKey: 'sk-preset',
            model: 'o3',
            apiMode: 'responses',
            reasoningEffort: 'medium',
            maxOutputTokens: 2048,
          },
        ],
      }),
    );
  });
  const propsA = capturedPanelProps.at(-1);
  assert.equal(propsA?.llmConfig?.reasoningEffort, 'medium');
  assert.equal(propsA?.llmConfig?.maxOutputTokens, 2048);

  // Case B: preset omits reasoningEffort -> inherits non-'auto' qaReasoningEffort and keeps maxOutputTokens
  await act(async () => {
    root.render(
      React.createElement(sidebarModule.AssistantSidebar, {
        ...baseSidebarProps,
        selectedQaPresetId: 'preset-r2',
        qaReasoningEffort: 'high',
        qaModelPresets: [
          {
            id: 'preset-r2',
            label: 'gpt-5',
            baseUrl: 'https://api.openai.com/v1',
            apiKey: 'sk-preset-2',
            model: 'gpt-5',
            apiMode: 'chat_completions',
            maxOutputTokens: 1200,
          },
        ],
      }),
    );
  });
  const propsB = capturedPanelProps.at(-1);
  assert.equal(propsB?.llmConfig?.reasoningEffort, 'high');
  assert.equal(propsB?.llmConfig?.maxOutputTokens, 1200);

  // Case C: preset omits reasoningEffort + qaReasoningEffort='auto' + non-positive maxOutputTokens -> neither injected
  await act(async () => {
    root.render(
      React.createElement(sidebarModule.AssistantSidebar, {
        ...baseSidebarProps,
        selectedQaPresetId: 'preset-r3',
        qaReasoningEffort: 'auto',
        qaModelPresets: [
          {
            id: 'preset-r3',
            label: 'gpt-4o-mini',
            baseUrl: 'https://api.openai.com/v1',
            apiKey: 'sk-preset-3',
            model: 'gpt-4o-mini',
            apiMode: 'chat_completions',
            maxOutputTokens: 0,
          },
        ],
      }),
    );
  });
  const propsC = capturedPanelProps.at(-1);
  assert.equal(propsC?.llmConfig?.reasoningEffort, undefined);
  assert.equal(propsC?.llmConfig?.maxOutputTokens, undefined);
});

// ===========================================================================
// C12: Reasoning-aware maxOutputTokens budget, preset ceiling respect,
//      finish_reason='length' retry, HTTP 400 reasoning_effort downgrade,
//      and never-write-corrupted-'ready'
// ===========================================================================

test('C12: reasoning-aware output budget respects user preset ceiling, retries finish_reason=length, downgrades HTTP 400 reasoning_effort, and never writes corrupted ready', async () => {
  // 1. Frozen shared llmConfig proves zero mutation + reasoning-aware caps (o3: 6144/8192, gpt-4o-mini: 4096/6144)
  //    while ALWAYS respecting a lower explicit user preset maxOutputTokens.
  const cases: Array<{ model: string; presetMax: number | undefined; expectedNode: number; expectedDoc: number }> = [
    { model: 'o3', presetMax: 16384, expectedNode: 6144, expectedDoc: 8192 },
    { model: 'o3', presetMax: 4096, expectedNode: 4096, expectedDoc: 4096 },
    { model: 'o3', presetMax: 900, expectedNode: 900, expectedDoc: 900 },
    { model: 'o3', presetMax: undefined, expectedNode: 6144, expectedDoc: 8192 },
    { model: 'deepseek-v4.1-flash', presetMax: undefined, expectedNode: 6144, expectedDoc: 8192 },
    { model: 'gpt-4o-mini', presetMax: 16384, expectedNode: 4096, expectedDoc: 6144 },
    { model: 'gpt-4o-mini', presetMax: 2000, expectedNode: 2000, expectedDoc: 2000 },
    { model: 'gpt-4o-mini', presetMax: undefined, expectedNode: 4096, expectedDoc: 6144 },
  ];

  for (const { model, presetMax, expectedNode, expectedDoc } of cases) {
    const sharedLlmConfig = Object.freeze({
      baseUrl: 'https://example.invalid/v1',
      apiKey: 'sk-shared',
      model,
      ...(presetMax !== undefined ? { maxOutputTokens: presetMax } : {}),
    });
    const beforeSnapshot = { ...sharedLlmConfig };
    const nodeMaxes: number[] = [];
    const docMaxes: number[] = [];

    const ragStore = createMockDagRagStore({ nodes: makeLeafNodes(2, 1000) });
    await generateDocumentOverview({
      ragStore,
      documentKey: 'paper_dag_1',
      llmConfig: sharedLlmConfig,
      overviewLowReasoning: true,
      concurrency: 2,
      granularity: 'detailed',
      launchStaggerMs: 0,
      chatRequestImpl: async (cfg: any, messages: any[]) => {
        const user = parsePromptUser(messages);
        if (user.chapterSummaries) {
          docMaxes.push(cfg.maxOutputTokens);
          assert.notEqual(cfg, sharedLlmConfig, 'must pass cloned llmConfig, never shared reference');
          const reqBody = buildResponsesRequestBody(cfg, messages);
          assert.equal(reqBody.max_output_tokens, expectedDoc);
          return makeDocLlmResponse('Cap Doc', user.chapterSummaries);
        }
        nodeMaxes.push(cfg.maxOutputTokens);
        assert.notEqual(cfg, sharedLlmConfig, 'must pass cloned llmConfig, never shared reference');
        const chatBody = buildChatRequestBody(cfg, messages);
        if (model === 'o3') {
          assert.equal(chatBody.max_completion_tokens, expectedNode);
        } else {
          assert.equal(chatBody.max_tokens, expectedNode);
        }
        return makeNodeLlmResponse(user.node.nodeId);
      },
    });

    assert.deepEqual(sharedLlmConfig, beforeSnapshot, 'caller shared llmConfig must remain immutable');
    assert.deepEqual(nodeMaxes, [expectedNode, expectedNode]);
    assert.deepEqual(docMaxes, [expectedDoc]);
  }

  // 2. Truncated / bare-array JSON is flagged corrupted and NEVER written as summary_status='ready'
  const truncatedNodeJson = '{"summary":"Blade-vortex interaction induces impulsive loading near tip","keyPoints":["Peak SPL at Mach 0.7';
  const parsedTruncNode = parseAndNormalizeNodeSummaryResponse(truncatedNodeJson, {
    node: { pageStart: 1, pageEnd: 4 },
    docType: 'paper',
  });
  assert.equal(parsedTruncNode.corrupted, true);
  assert.equal(parsedTruncNode.parseValid, false);

  const bareArrayDocJson = '["Item one", "Item two"]';
  const parsedArrayDoc = parseAndNormalizeDocumentOverviewResponse(bareArrayDocJson, {
    paperTitle: 'Rotor Noise',
    pageCount: 20,
    chapterSummaries: [{ nodeId: 'leaf-1', title: 'Ch 1', summary: 'Ch 1 summary', pageRange: 'p. 1' }],
  });
  assert.equal(parsedArrayDoc.corrupted, true);
  assert.equal(parsedArrayDoc.parseValid, false);

  // 3. finish_reason='length' on attempt 0 triggers retry (raising budget within preset ceiling) and succeeds cleanly
  {
    const ragStoreRetry = createMockDagRagStore({ nodes: makeLeafNodes(1, 1000) });
    let leafAttempts = 0;
    const seenCaps: number[] = [];
    const resRetry = await generateDocumentOverview({
      ragStore: ragStoreRetry,
      documentKey: 'paper_dag_1',
      llmConfig: { model: 'gpt-4o-mini', maxOutputTokens: 8192 },
      granularity: 'detailed',
      launchStaggerMs: 0,
      chatRequestImpl: async (cfg: any, messages: any[]) => {
        const user = parsePromptUser(messages);
        if (user.chapterSummaries) {
          return makeDocLlmResponse('Recovered Doc', user.chapterSummaries);
        }
        leafAttempts += 1;
        seenCaps.push(cfg.maxOutputTokens);
        if (leafAttempts === 1) {
          return {
            choices: [
              {
                finish_reason: 'length',
                message: { content: truncatedNodeJson },
              },
            ],
          };
        }
        return makeNodeLlmResponse(user.node.nodeId);
      },
    });
    assert.equal(resRetry.status, 'ready');
    assert.equal(leafAttempts, 2, 'must retry once when finish_reason === length');
    assert.ok(seenCaps[1] > seenCaps[0], 'retry 1 must raise output budget within preset ceiling');
  }

  // 4. Persistent corrupted output across all 3 attempts MUST mark summary_status='error' and NEVER write 'ready'
  {
    const ragStoreBad = createMockDagRagStore({ nodes: makeLeafNodes(1, 1000) });
    let attempts = 0;
    await assert.rejects(
      () =>
        generateDocumentOverview({
          ragStore: ragStoreBad,
          documentKey: 'paper_dag_1',
          llmConfig: { model: 'gpt-4o-mini', maxOutputTokens: 4096 },
          granularity: 'detailed',
          launchStaggerMs: 0,
          chatRequestImpl: async (_cfg: any, _messages: any[]) => {
            attempts += 1;
            return {
              choices: [{ finish_reason: 'stop', message: { content: '[0, 2]' } }],
            };
          },
        }),
      (err: any) => err?.code === 'OVERVIEW_OUTPUT_CORRUPTED',
    );
    assert.equal(attempts, 3, 'initial attempt + 2 corruption retries');
    const savedNode = ragStoreBad.getDocumentOutlineTree({ documentKey: 'paper_dag_1' }).nodes.find((n: any) => n.nodeId === 'leaf-1');
    assert.equal(savedNode?.summaryStatus, 'error', 'corrupted node must be marked error, never ready');
    assert.notEqual(savedNode?.summaryText, '[0, 2]');
  }

  // 5. openAiTransport HTTP 400 reasoning_effort automatic downgrade retries once without reasoning_effort
  {
    const { openAiChat } = require('../electron/backend/openAiTransport.cjs');
    const origFetch = globalThis.fetch;
    const sentBodies: Array<Record<string, any>> = [];
    globalThis.fetch = (async (_url: any, init: any) => {
      const body = JSON.parse(String(init?.body || '{}'));
      sentBodies.push(body);
      if (body.reasoning_effort !== undefined) {
        return new Response(JSON.stringify({ error: 'Unknown field: reasoning_effort' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '{"summary":"clean"}' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as any;
    try {
      const data = await openAiChat(
        { baseUrl: 'https://example.invalid/v1', apiKey: 'sk-test', model: 'deepseek-r1', reasoningEffort: 'low' },
        [{ role: 'user', content: 'Summarize' }],
        { responseFormat: { type: 'json_object' }, maxRetries: 0 },
      );
      assert.equal(sentBodies.length, 2);
      assert.equal(sentBodies[0].reasoning_effort, 'low');
      assert.equal(sentBodies[1].reasoning_effort, undefined);
      assert.equal(data.choices[0].message.content, '{"summary":"clean"}');
    } finally {
      globalThis.fetch = origFetch;
    }
  }
});

// ===========================================================================
// C13: onProgress telemetry fields without breaking legacy contract
// ===========================================================================

test('C13: onProgress events carry optional effectiveConcurrency, targetConcurrency, inFlight, rateLimited alongside legacy contract', async () => {
  let virtualNow = 1000;
  let rateLimitedOnce = false;
  const events: Array<Record<string, any>> = [];

  const ragStore = createMockDagRagStore({
    nodes: [
      makeMockNode({ nodeId: 'ch1', parentNodeId: null, depth: 1, ordinal: 1, tokenEstimate: 6000 }),
      makeMockNode({ nodeId: 'ch1-1', parentNodeId: 'ch1', depth: 2, ordinal: 2, tokenEstimate: 3000 }),
      makeMockNode({ nodeId: 'ch1-2', parentNodeId: 'ch1', depth: 2, ordinal: 3, tokenEstimate: 3000 }),
    ],
  });

  await generateDocumentOverview({
    ragStore,
    documentKey: 'paper_dag_1',
    llmConfig: { model: 'gpt-4o-mini' },
    concurrency: 4,
    granularity: 'detailed',
    launchStaggerMs: 0,
    nowImpl: () => virtualNow,
    sleepImpl: async (ms: number) => {
      virtualNow += ms;
    },
    onProgress: (ev: Record<string, any>) => events.push(ev),
    chatRequestImpl: async (_cfg: any, messages: any[]) => {
      const user = parsePromptUser(messages);
      if (user.chapterSummaries) return makeDocLlmResponse('Telemetry Doc', user.chapterSummaries);
      if (user.node.nodeId === 'ch1-1' && !rateLimitedOnce) {
        rateLimitedOnce = true;
        throw Object.assign(new Error('HTTP 429'), { httpStatus: 429, retryAfterMs: 200 });
      }
      return makeNodeLlmResponse(user.node.nodeId);
    },
  });

  assert.equal(events.length, 4, '2 leaves + 1 chapter + 1 document progress events');
  for (const ev of events) {
    // Legacy fields intact
    assert.ok(['leaf', 'chapter', 'document'].includes(ev.phase));
    assert.equal(typeof ev.completed, 'number');
    assert.equal(typeof ev.total, 'number');
    assert.ok(ev.currentNodeId === null || typeof ev.currentNodeId === 'string');
    assert.equal(typeof ev.currentNodeTitle, 'string');
    assert.equal(typeof ev.tokensUsed?.totalTokens, 'number');
    // New telemetry fields present
    assert.equal(ev.targetConcurrency, 4);
    assert.equal(typeof ev.effectiveConcurrency, 'number');
    assert.ok(ev.effectiveConcurrency >= 1 && ev.effectiveConcurrency <= 4);
    assert.equal(typeof ev.inFlight, 'number');
    assert.ok(ev.inFlight >= 0);
    assert.equal(typeof ev.rateLimited, 'boolean');
  }
  assert.ok(
    events.some((ev) => ev.rateLimited === true && ev.effectiveConcurrency === 2),
    'must reflect halved effectiveConcurrency and rateLimited=true after 429',
  );

  // Also verify IPC aiCommands forwards new telemetry + legacy fields on OVERVIEW_PROGRESS_EVENT
  const sent: Array<{ channel: string; payload: Record<string, any> }> = [];
  const sender = Object.assign(new EventEmitter(), {
    id: 513,
    isDestroyed: () => false,
    send: (_ipc: string, channel: string, payload: Record<string, any>) => sent.push({ channel, payload }),
  });
  const ipcStore = createMockDagRagStore({ nodes: makeLeafNodes(1, 1000) });
  const commands = createAiCommands({
    ragStore: ipcStore,
    overviewChatRequestImpl: async (_cfg: any, messages: any[]) => {
      const user = parsePromptUser(messages);
      return user.chapterSummaries
        ? makeDocLlmResponse('IPC Telemetry', user.chapterSummaries)
        : makeNodeLlmResponse(user.node.nodeId);
    },
  });
  await commands.rag_generate_document_overview(
    { requestId: 'c13-ipc', documentKey: 'paper_dag_1', concurrency: 6, llmConfig: { model: 'gpt-4o-mini' } },
    { sender },
  );
  const progressSent = sent.filter((item) => item.channel === OVERVIEW_PROGRESS_EVENT);
  assert.ok(progressSent.length >= 2);
  assert.equal(progressSent[0].payload.requestId, 'c13-ipc');
  assert.equal(progressSent[0].payload.documentKey, 'paper_dag_1');
  assert.equal(progressSent[0].payload.targetConcurrency, 6);
  assert.equal(progressSent[0].payload.effectiveConcurrency, 6);
  assert.equal(typeof progressSent[0].payload.inFlight, 'number');
  assert.equal(progressSent[0].payload.rateLimited, false);
});

// ===========================================================================
// C14: MCP batch generateDocumentOverview executes papers strictly serially
// ===========================================================================

test('C14: MCP batch generateDocumentOverview({ paperIds: [p1, p2, p3], concurrency: 16 }) executes papers strictly serially (peak across-paper concurrency = 1)', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'pq-c14-mcp-batch-'));
  const dataDir = path.join(root, 'PaperQuay');
  const storageDir = path.join(dataDir, 'paperquay-data');
  mkdirSync(storageDir, { recursive: true });

  const libStore = createLibraryStore({
    dataDir,
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
  });
  try {
    const lib = libStore.load();
    lib.settings.storageDir = storageDir;
    libStore.save(lib);
  } finally {
    libStore.close();
  }

  const service = new PaperQuayKnowledgeService({
    dataDir,
    isAppRunning: () => false,
  });
  t.after(async () => {
    await drainBackgroundWork(service, { timeoutMs: 2000 }).catch(() => {});
    try {
      service.close();
    } catch {}
    rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  });

  // Seed 3 real papers, each with 4 substantive MinerU chapters (>200 tokens each so standard planner keeps all 4)
  const paperIds: string[] = [];
  const cacheRoot = path.join(dataDir, '.mineru-cache');
  const longParagraphFiller =
    'Unsteady aerodynamic blade-vortex interaction induces sharp impulsive loading near the advancing rotor tip, ' +
    'while coupled Navier-Stokes and Ffowcs Williams-Hawkings acoustic propagation predicts tonal and broadband sound pressure levels across hover and forward flight conditions. ';

  for (let pIdx = 1; pIdx <= 3; pIdx += 1) {
    const title = `Serial Batch Paper ${pIdx} [${crypto.randomBytes(3).toString('hex')}]`;
    const pdfPath = path.join(dataDir, `serial-paper-${pIdx}.pdf`);
    await writeRealPdf(pdfPath, `${title} aerodynamic rotorcraft study.`);
    const imported = service.importPdfs({
      paths: [pdfPath],
      metadata: { [pdfPath]: { title } },
    });
    const paperId = imported.imported[0].id as string;
    paperIds.push(paperId);

    const cachePaths = buildMineruCachePaths(cacheRoot, {
      workspaceId: `native-library:${paperId}`,
      itemKey: paperId,
      title,
      sourceRevision: 0,
    });
    mkdirSync(cachePaths.directory, { recursive: true });
    const chapterHeadings = [
      '1. Introduction',
      '2. Aerodynamic Methodology',
      '3. Aeroacoustic Results',
      '4. Conclusions',
    ];
    const chapterBody = (cIdx: number) =>
      `${chapterHeadings[cIdx]} technical analysis for ${title}. ${longParagraphFiller.repeat(6)}`;
    const pages = chapterHeadings.map((heading, cIdx) => [
      {
        type: 'title',
        content: { title_content: [{ type: 'text', content: heading }], level: 1 },
        bbox: [10, 10, 300, 40],
      },
      {
        type: 'paragraph',
        content: {
          paragraph_content: [
            {
              type: 'text',
              content: chapterBody(cIdx),
            },
          ],
        },
        bbox: [10, 50, 500, 140],
      },
    ]);
    writeFileSync(cachePaths.contentJsonPath, JSON.stringify(pages), 'utf8');
    writeFileSync(
      cachePaths.markdownPath,
      chapterHeadings
        .map((heading, cIdx) => `# ${heading}\n\n${chapterBody(cIdx)}`)
        .join('\n\n'),
      'utf8',
    );
  }

  const idxRes = await indexPapers(service, { paperIds, indexMode: 'lexical' });
  assert.equal(idxRes.summary.succeeded, 3);

  function installConcurrencyTracker() {
    const activePapers = new Set<string>();
    const activeCountByPaper = new Map<string, number>();
    const paperOrder: string[] = [];
    const intervals = new Map<string, { firstStart: number; lastEnd: number }>();
    let seq = 0;
    let peakAcrossPapers = 0;
    let activeCalls = 0;
    let peakTotalCalls = 0;

    (service as any).overviewChatRequestImpl = async (_cfg: any, messages: any[]) => {
      const user = parsePromptUser(messages);
      const paperTitle = String(user.paperTitle || '');
      const startTick = ++seq;
      if (!intervals.has(paperTitle)) {
        paperOrder.push(paperTitle);
        intervals.set(paperTitle, { firstStart: startTick, lastEnd: startTick });
      }
      const prevPaperActive = activeCountByPaper.get(paperTitle) ?? 0;
      activeCountByPaper.set(paperTitle, prevPaperActive + 1);
      activePapers.add(paperTitle);
      peakAcrossPapers = Math.max(peakAcrossPapers, activePapers.size);

      activeCalls += 1;
      peakTotalCalls = Math.max(peakTotalCalls, activeCalls);

      await new Promise((resolve) => setTimeout(resolve, 10));

      activeCalls -= 1;
      const remaining = (activeCountByPaper.get(paperTitle) ?? 1) - 1;
      if (remaining <= 0) {
        activeCountByPaper.delete(paperTitle);
        activePapers.delete(paperTitle);
      } else {
        activeCountByPaper.set(paperTitle, remaining);
      }
      intervals.get(paperTitle)!.lastEnd = ++seq;

      if (user.chapterSummaries) {
        return makeDocLlmResponse(paperTitle, user.chapterSummaries);
      }
      return makeNodeLlmResponse(user.node?.nodeId ?? 'node');
    };

    return {
      getStats: () => ({
        peakAcrossPapers,
        peakTotalCalls,
        paperOrder,
        intervals,
      }),
    };
  }

  // Mode 1: Synchronous batch with concurrency: 16
  const syncTracker = installConcurrencyTracker();
  const syncRes = await mcpGenerateDocumentOverview(service, {
    paperIds,
    concurrency: 16,
    forceRegenerate: true,
  });
  assert.equal(syncRes.async, false);
  assert.equal(syncRes.summary.total, 3);
  assert.equal(syncRes.summary.succeeded, 3);

  const syncStats = syncTracker.getStats();
  assert.equal(syncStats.peakAcrossPapers, 1, 'sync batch must execute strictly 1 paper at a time');
  assert.ok(syncStats.peakTotalCalls >= 2 && syncStats.peakTotalCalls <= 16, `expected intra-paper concurrency 2..16, got ${syncStats.peakTotalCalls}`);
  assert.equal(syncStats.paperOrder.length, 3);
  for (let i = 0; i < 2; i += 1) {
    const prevEnd = syncStats.intervals.get(syncStats.paperOrder[i])!.lastEnd;
    const nextStart = syncStats.intervals.get(syncStats.paperOrder[i + 1])!.firstStart;
    assert.ok(prevEnd < nextStart, `paper ${i + 1} must finish before paper ${i + 2} begins (${prevEnd} < ${nextStart})`);
  }

  // Mode 2: Async batch with concurrency: 16 also stays strictly serial across papers
  const asyncTracker = installConcurrencyTracker();
  const asyncJob = await mcpGenerateDocumentOverview(service, {
    paperIds,
    concurrency: 16,
    forceRegenerate: true,
    async: true,
  });
  assert.equal(asyncJob.async, true);
  await waitForIndexJob(service, asyncJob.jobId);
  const jobFinal = getIndexJobStatus(service, { jobId: asyncJob.jobId });
  assert.equal(jobFinal.phase, 'completed');
  assert.equal(jobFinal.succeeded, 3);

  const asyncStats = asyncTracker.getStats();
  assert.equal(asyncStats.peakAcrossPapers, 1, 'async batch must also execute strictly 1 paper at a time');
  assert.ok(asyncStats.peakTotalCalls >= 2 && asyncStats.peakTotalCalls <= 16);
  for (let i = 0; i < 2; i += 1) {
    const prevEnd = asyncStats.intervals.get(asyncStats.paperOrder[i])!.lastEnd;
    const nextStart = asyncStats.intervals.get(asyncStats.paperOrder[i + 1])!.firstStart;
    assert.ok(prevEnd < nextStart, `async paper ${i + 1} must finish before paper ${i + 2} begins`);
  }
});
