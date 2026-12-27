import type {
  DocumentChatCitation,
  PositionedMineruBlock,
  RagRetrievalDiagnostics,
  RagRetrievalResult,
  ReaderQaScopeMode,
  ReaderSettings,
  WorkspaceItem,
} from '../types/reader';
import {
  buildRagContextText,
  buildRagRetrievalQuery,
  buildReaderRagDocumentKey,
  filterRelevantRetrievals,
  mergeHybridSourceRetrievals,
  MINERU_RAG_EXTRACTOR_VERSION,
  prepareReaderRagDocument,
  type ReaderRagPreparedDocument,
} from '../features/reader/readerRag';
import { textSignature } from '../features/reader/readerShared';
import {
  applyPerPaperDiversityQuota,
  dedupeCrossSourceByPage,
} from '../shared/ragQueryUtils.cjs';
export { filterRelevantRetrievals, mergeHybridSourceRetrievals };
import type { LocalRagResolution, LocalRagResolutionSuccess } from '../features/reader/readerQaContext';
import { summarizeRagIndexStatuses } from '../features/reader/readerQaContext';
import {
  buildRagEmbeddingModelKey,
  embedRagChunks,
  embedRagText,
  ragFinalizeDocumentIndex,
  ragGetDocumentIndexStatus,
  ragIndexDocument,
  ragListIndexStatuses,
  ragListIndexedChunkIds,
  ragReportDocumentIndexFailure,
  ragRetrieveDocumentChunksWithDiagnostics,
  ragStampExtractorVersion,
  type RagEmbeddingOptions,
} from './rag';
import { emitRagIndexStatusUpdated } from './ragIndexStatus.ts';
import { rebuildSourceStaged } from '../features/reader/ragStagedRebuild.ts';

const RAG_INDEX_FAILURE_COOLDOWN_MS = 60_000;
const MAX_PREPARED_RAG_DOCUMENT_CACHE_ENTRIES = 24;

const ragIndexFailureCache = new Map<string, { failedAt: number; message: string }>();
const preparedRagDocumentCache = new Map<string, ReaderRagPreparedDocument>();
const mineruBlocksFingerprintCache = new WeakMap<PositionedMineruBlock[], string>();

function mixHash(hash: number, value: number): number {
  return (Math.imul(31, hash) + value) | 0;
}

function hashStringInto(hash: number, value: string): number {
  let next = mixHash(hash, value.length);
  for (let index = 0; index < value.length; index += 1) {
    next = mixHash(next, value.charCodeAt(index));
  }
  return next;
}

function hashUnknownInto(hash: number, value: unknown, depth = 0): number {
  if (depth > 8 || value === null || value === undefined) {
    return mixHash(hash, 0);
  }
  if (typeof value === 'string') {
    return hashStringInto(mixHash(hash, 1), value);
  }
  if (typeof value === 'number') {
    return mixHash(mixHash(hash, 2), Number.isFinite(value) ? Math.trunc(value * 1000) : 0);
  }
  if (typeof value === 'boolean') {
    return mixHash(hash, value ? 3 : 4);
  }
  if (Array.isArray(value)) {
    let next = mixHash(mixHash(hash, 5), value.length);
    for (let index = 0; index < value.length; index += 1) {
      next = hashUnknownInto(next, value[index], depth + 1);
    }
    return next;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    let next = mixHash(mixHash(hash, 6), entries.length);
    for (const [key, entryValue] of entries) {
      next = hashStringInto(next, key);
      next = hashUnknownInto(next, entryValue, depth + 1);
    }
    return next;
  }
  return mixHash(hash, 7);
}

function computeMineruBlocksFingerprint(blocks: PositionedMineruBlock[]): string {
  if (blocks.length === 0) {
    return '0:0';
  }
  const cached = mineruBlocksFingerprintCache.get(blocks);
  if (cached) {
    return cached;
  }

  let hash = blocks.length;
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    hash = hashStringInto(hash, block.blockId ?? '');
    hash = hashStringInto(hash, block.type ?? '');
    hash = mixHash(hash, block.pageIndex ?? -1);
    hash = mixHash(hash, block.blockIndex ?? -1);
    hash = hashStringInto(hash, block.textOverride ?? '');
    hash = hashStringInto(hash, block.continuationOfBlockId ?? '');
    hash = hashUnknownInto(hash, block.content);
  }

  const fingerprint = `${blocks.length}:${(hash >>> 0).toString(36)}`;
  mineruBlocksFingerprintCache.set(blocks, fingerprint);
  return fingerprint;
}

export function buildPreparedRagDocumentCacheKey(input: {
  documentKey: string;
  sourceSignature: string;
  extractorVersion: string | null;
}): string {
  return `${input.documentKey}::${input.sourceSignature}::${input.extractorVersion ?? ''}`;
}

function computePreparedRagDocumentSourceSignature(input: {
  item: WorkspaceItem;
  settings: Pick<ReaderSettings, 'ragSourceMode'>;
  mineruBlocks: PositionedMineruBlock[];
  mineruDocumentText: string;
  pdfDocumentText: string;
}): string {
  const mode = String(input.settings.ragSourceMode ?? '');
  const titleSig = textSignature(input.item.title ?? '');
  const mineruTextSig = textSignature(input.mineruDocumentText ?? '');
  const pdfTextSig = textSignature(input.pdfDocumentText ?? '');
  const blocksSig = computeMineruBlocksFingerprint(input.mineruBlocks);
  return `${mode}|${titleSig}|m:${mineruTextSig}|b:${blocksSig}|p:${pdfTextSig}`;
}

export function clearPreparedRagDocumentCache(): void {
  preparedRagDocumentCache.clear();
}

export function getPreparedRagDocumentCacheSize(): number {
  return preparedRagDocumentCache.size;
}

export function getCachedPreparedRagDocument(input: {
  item: WorkspaceItem;
  settings: Pick<ReaderSettings, 'ragSourceMode'>;
  mineruBlocks: PositionedMineruBlock[];
  mineruDocumentText: string;
  pdfDocumentText: string;
  sourceSignature?: string;
  extractorVersion?: string | null;
  prepareFn?: typeof prepareReaderRagDocument;
}): ReaderRagPreparedDocument {
  const documentKey = buildReaderRagDocumentKey(input.item);
  const extractorVersion =
    input.extractorVersion !== undefined ? input.extractorVersion : MINERU_RAG_EXTRACTOR_VERSION;
  const sourceSignature =
    input.sourceSignature !== undefined
      ? input.sourceSignature
      : computePreparedRagDocumentSourceSignature(input);
  const cacheKey = buildPreparedRagDocumentCacheKey({
    documentKey,
    sourceSignature,
    extractorVersion,
  });

  const cached = preparedRagDocumentCache.get(cacheKey);
  if (cached) {
    // Refresh LRU recency on hit.
    preparedRagDocumentCache.delete(cacheKey);
    preparedRagDocumentCache.set(cacheKey, cached);
    return cached;
  }

  const prepared = (input.prepareFn ?? prepareReaderRagDocument)({
    item: input.item,
    settings: input.settings,
    mineruBlocks: input.mineruBlocks,
    mineruDocumentText: input.mineruDocumentText,
    pdfDocumentText: input.pdfDocumentText,
  });

  if (preparedRagDocumentCache.size >= MAX_PREPARED_RAG_DOCUMENT_CACHE_ENTRIES) {
    const oldestKey = preparedRagDocumentCache.keys().next().value;
    if (oldestKey !== undefined) {
      preparedRagDocumentCache.delete(oldestKey);
    }
  }
  preparedRagDocumentCache.set(cacheKey, prepared);
  return prepared;
}

function preserveRetrievalSectionMetadata(result: RagRetrievalResult): RagRetrievalResult {
  const { sectionId, sectionPath } = result;
  if (sectionId === undefined && sectionPath === undefined) {
    return result;
  }
  return {
    ...result,
    ...(sectionId !== undefined ? { sectionId } : {}),
    ...(sectionPath !== undefined ? { sectionPath } : {}),
  };
}

function ragFailureCacheKey(
  documentKey: string,
  sourceType: string,
  sourceSignature: string,
  embeddingModelKey: string,
): string {
  return `${documentKey}::${sourceType}::${sourceSignature}::${embeddingModelKey}`;
}

function getCachedRagIndexFailure(
  documentKey: string,
  sourceType: string,
  sourceSignature: string,
  embeddingModelKey: string,
) {
  const key = ragFailureCacheKey(documentKey, sourceType, sourceSignature, embeddingModelKey);
  const cached = ragIndexFailureCache.get(key);

  if (!cached) {
    return null;
  }

  if (Date.now() - cached.failedAt > RAG_INDEX_FAILURE_COOLDOWN_MS) {
    ragIndexFailureCache.delete(key);
    return null;
  }

  return cached;
}

function setCachedRagIndexFailure(
  documentKey: string,
  sourceType: string,
  sourceSignature: string,
  embeddingModelKey: string,
  message: string,
) {
  ragIndexFailureCache.set(
    ragFailureCacheKey(documentKey, sourceType, sourceSignature, embeddingModelKey),
    {
      failedAt: Date.now(),
      message,
    },
  );
}

function clearCachedRagIndexFailure(
  documentKey: string,
  sourceType: string,
  sourceSignature: string,
  embeddingModelKey: string,
) {
  ragIndexFailureCache.delete(
    ragFailureCacheKey(documentKey, sourceType, sourceSignature, embeddingModelKey),
  );
}

function chunkItems<T>(items: T[], size: number): T[][] {
  const normalizedSize = Math.max(1, size);
  const chunks: T[][] = [];

  for (let index = 0; index < items.length; index += normalizedSize) {
    chunks.push(items.slice(index, index + normalizedSize));
  }

  return chunks;
}

function shouldSkipFailedStatus(cooldownUntil?: number | null) {
  return typeof cooldownUntil === 'number' && Number.isFinite(cooldownUntil) && cooldownUntil > Date.now();
}

export interface RagIndexEnsureResult {
  outcome: 'ready' | 'skipped' | 'failed' | 'excluded';
  errorMessage?: string;
}

function isRagIndexExcludedMessage(message: string) {
  return message.includes('rag_index_excluded');
}

function createRagAbortError(message = 'Indexing aborted'): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

function isRagAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  return Boolean(
    error &&
      typeof error === 'object' &&
      'name' in error &&
      (error as { name?: unknown }).name === 'AbortError',
  );
}

function rethrowRagAbortError(error: unknown): never {
  if (
    error &&
    typeof error === 'object' &&
    'name' in error &&
    (error as { name?: unknown }).name === 'AbortError'
  ) {
    throw error;
  }
  throw createRagAbortError();
}

function raceWithAbortSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(createRagAbortError());
  }

  return new Promise<T>((resolve, reject) => {
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(createRagAbortError());
    };

    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        if (signal.aborted) {
          reject(createRagAbortError());
          return;
        }
        resolve(value);
      },
      (error) => {
        cleanup();
        reject(signal.aborted ? createRagAbortError() : error);
      },
    );
  });
}

export async function ensurePreparedSourceIndexed(input: {
  documentKey: string;
  title: string;
  sourceType: 'mineru-markdown' | 'pdf-text';
  sourceSignature: string;
  /** mineru-markdown 的抽取器版本；用于「待更新」判定与懒重建。 */
  extractorVersion?: string | null;
  chunks: Array<{
    chunkId: string;
    chunkIndex: number;
    pageIndex: number | null;
    blockId?: string | null;
    sectionId?: string | null;
    sectionPath?: string[] | null;
    text: string;
  }>;
  embedding: RagEmbeddingOptions;
  batchSize: number;
  /** 手动触发时传 true：绕过失败冷却与内存失败缓存，立即重试。 */
  force?: boolean;
  /**
   * 自动批处理使用：已有 ready 索引但签名不同（例如抽取器升级）时跳过，
   * 把重建留给打开文献或手动重建，避免一次扫描整库触发全量重嵌入。
   */
  skipIfSignatureMismatch?: boolean;
  signal?: AbortSignal;
}): Promise<RagIndexEnsureResult> {
  if (input.signal?.aborted) {
    throw createRagAbortError();
  }
  const embeddingModelKey = buildRagEmbeddingModelKey(input.embedding);
  const extractorVersion = input.extractorVersion ?? null;
  const currentStatus = await raceWithAbortSignal(
    ragGetDocumentIndexStatus(input.documentKey, input.sourceType),
    input.signal,
  );
  const cachedFailure = getCachedRagIndexFailure(
    input.documentKey,
    input.sourceType,
    input.sourceSignature,
    embeddingModelKey,
  );

  const statusVersionMismatch =
    input.sourceType === 'mineru-markdown' &&
    currentStatus?.status === 'ready' &&
    (currentStatus.extractorVersion ?? null) !== extractorVersion;

  if (
    currentStatus?.status === 'ready' &&
    (currentStatus.sourceSignature !== input.sourceSignature ||
      currentStatus.embeddingModelKey !== embeddingModelKey)
    // 仅版本号缺失且签名一致时不重建：走下面的快速路径补写版本。
  ) {
    if (input.skipIfSignatureMismatch === true) {
      // 旧索引仍完整，只是签名/模型/抽取器版本变化；不在自动批处理中重建。
      return { outcome: 'skipped' };
    }

    // 已有可用旧索引：走暂存重建，重建期间旧索引继续可检索，失败也不丢索引。
    const rebuilt = await rebuildSourceStaged({
      documentKey: input.documentKey,
      title: input.title,
      sourceType: input.sourceType,
      sourceSignature: input.sourceSignature,
      extractorVersion,
      chunks: input.chunks,
      embedding: input.embedding,
      batchSize: input.batchSize,
      signal: input.signal,
      recordFailure: true,
    });

    if (rebuilt.outcome === 'excluded') {
      emitRagIndexStatusUpdated({
        documentKey: input.documentKey,
        status: 'excluded',
        title: input.title,
        sourceType: input.sourceType,
      });
      return { outcome: 'excluded' };
    }

    if (rebuilt.outcome === 'failed') {
      emitRagIndexStatusUpdated({
        documentKey: input.documentKey,
        title: input.title,
        sourceType: input.sourceType,
      });
      return { outcome: 'failed', errorMessage: rebuilt.errorMessage };
    }

    clearCachedRagIndexFailure(
      input.documentKey,
      input.sourceType,
      input.sourceSignature,
      embeddingModelKey,
    );
    emitRagIndexStatusUpdated({
      documentKey: input.documentKey,
      status: 'ready',
      title: input.title,
      sourceType: input.sourceType,
    });
    return { outcome: 'ready' };
  }

  if (
    currentStatus?.sourceSignature === input.sourceSignature &&
    currentStatus.embeddingModelKey === embeddingModelKey &&
    currentStatus.indexedChunkCount >= input.chunks.length &&
    currentStatus.status === 'ready'
  ) {
    if (statusVersionMismatch || (input.sourceType === 'mineru-markdown' && !currentStatus.extractorVersion)) {
      // 内容签名一致，只是旧数据没有版本号：补写即可，不重新嵌入。
      try {
        await ragStampExtractorVersion({
          documentKey: input.documentKey,
          sourceType: input.sourceType,
          extractorVersion,
        });
      } catch {
        // 版本号补写失败只影响角标提示，不阻塞索引使用。
      }
    }
    clearCachedRagIndexFailure(
      input.documentKey,
      input.sourceType,
      input.sourceSignature,
      embeddingModelKey,
    );
    return { outcome: 'ready' };
  }

  if (
    !input.force &&
    currentStatus?.sourceSignature === input.sourceSignature &&
    currentStatus.embeddingModelKey === embeddingModelKey &&
    currentStatus.status === 'failed' &&
    shouldSkipFailedStatus(currentStatus.cooldownUntil)
  ) {
    return { outcome: 'skipped' };
  }

  if (!input.force && cachedFailure) {
    return { outcome: 'skipped' };
  }

  // 断续索引按 chunkId 差集计算真实缺口：历史上的中断、失败保留或缺陷可能导致
  // indexed_chunk_count 与实际入库的 chunk 行错位；只按位置 slice 会反复
  // 重发已存在的 chunk、永远补不上缺失的低位 chunk，状态停在 pending 形成不动点。
  const hasMatchingProgress =
    currentStatus?.sourceSignature === input.sourceSignature &&
    currentStatus.embeddingModelKey === embeddingModelKey &&
    (currentStatus.status === 'pending' ||
      currentStatus.status === 'ready' ||
      currentStatus.status === 'failed') &&
    currentStatus.embeddingDimension > 0 &&
    currentStatus.indexedChunkCount > 0;
  const existingChunkIds = hasMatchingProgress
    ? new Set(
        await raceWithAbortSignal(
          ragListIndexedChunkIds(input.documentKey, input.sourceType),
          input.signal,
        ),
      )
    : null;
  const remainingChunks = existingChunkIds
    ? input.chunks.filter((chunk) => !existingChunkIds.has(chunk.chunkId))
    : input.chunks;

  if (remainingChunks.length === 0) {
    // 缺口为空但状态尚未收敛为 ready（历史缺陷状态），通过 finalize 修正计数与状态。
    if (currentStatus && currentStatus.status !== 'ready') {
      await ragFinalizeDocumentIndex({
        documentKey: input.documentKey,
        title: input.title,
        sourceType: input.sourceType,
        sourceSignature: input.sourceSignature,
        embeddingModelKey,
        totalChunkCount: input.chunks.length,
        expectedChunkIds: input.chunks.map((chunk) => chunk.chunkId),
      });
      emitRagIndexStatusUpdated({
        documentKey: input.documentKey,
        status: 'ready',
        title: input.title,
        sourceType: input.sourceType,
      });
    }
    return { outcome: 'ready' };
  }

  if (input.signal?.aborted) {
    throw createRagAbortError();
  }

  emitRagIndexStatusUpdated({
    documentKey: input.documentKey,
    status: 'pending',
    title: input.title,
    sourceType: input.sourceType,
  });

  try {
    for (const batch of chunkItems(remainingChunks, input.batchSize)) {
      if (input.signal?.aborted) {
        throw createRagAbortError();
      }
      // Electron IPC cannot structured-clone AbortSignal across process boundaries,
      // so race the embedding IPC call against input.signal to abort promptly without
      // persisting partial batches or entering the failure cooldown cache.
      const indexedChunks = await raceWithAbortSignal(
        embedRagChunks(batch, input.embedding),
        input.signal,
      );
      if (input.signal?.aborted) {
        throw createRagAbortError();
      }
      const indexedChunkById = new Map(indexedChunks.map((chunk) => [chunk.chunkId, chunk]));
      const contiguousReadyChunks = [];

      for (const chunk of batch) {
        const indexedChunk = indexedChunkById.get(chunk.chunkId);

        if (!indexedChunk) {
          break;
        }

        contiguousReadyChunks.push(indexedChunk);
      }

      if (contiguousReadyChunks.length > 0) {
        if (input.signal?.aborted) {
          throw createRagAbortError();
        }
        await raceWithAbortSignal(
          ragIndexDocument({
            documentKey: input.documentKey,
            title: input.title,
            sourceType: input.sourceType,
            sourceSignature: input.sourceSignature,
            embeddingModelKey,
            generationId: input.sourceSignature,
            deferDocumentVectorRebuild: true,
            totalChunkCount: input.chunks.length,
            chunks: contiguousReadyChunks.map((chunk) => ({
              ...chunk,
              textVersion: chunk.textVersion ?? input.sourceSignature,
            })),
          }),
          input.signal,
        );
      }

      if (contiguousReadyChunks.length !== batch.length) {
        throw new Error(`Embedding service returned incomplete vectors for ${input.sourceType}`);
      }
    }

    if (input.signal?.aborted) {
      throw createRagAbortError();
    }

    // 循环成功后按期望 chunkId 集收敛状态并清理可能的陈旧行，
    // 避免计数错位或历史残留导致状态停在 pending。
    await raceWithAbortSignal(
      ragFinalizeDocumentIndex({
        documentKey: input.documentKey,
        title: input.title,
        sourceType: input.sourceType,
        sourceSignature: input.sourceSignature,
        embeddingModelKey,
        totalChunkCount: input.chunks.length,
        extractorVersion,
        expectedChunkIds: input.chunks.map((chunk) => chunk.chunkId),
      }),
      input.signal,
    );

    clearCachedRagIndexFailure(
      input.documentKey,
      input.sourceType,
      input.sourceSignature,
      embeddingModelKey,
    );
    emitRagIndexStatusUpdated({
      documentKey: input.documentKey,
      status: 'ready',
      title: input.title,
      sourceType: input.sourceType,
    });
    return { outcome: 'ready' };
  } catch (error) {
    if (isRagAbortError(error, input.signal)) {
      rethrowRagAbortError(error);
    }

    const message = error instanceof Error ? error.message : String(error);

    if (isRagIndexExcludedMessage(message)) {
      emitRagIndexStatusUpdated({
        documentKey: input.documentKey,
        status: 'excluded',
        title: input.title,
        sourceType: input.sourceType,
      });
      return { outcome: 'excluded', errorMessage: message };
    }

    setCachedRagIndexFailure(
      input.documentKey,
      input.sourceType,
      input.sourceSignature,
      embeddingModelKey,
      message,
    );

    try {
      await ragReportDocumentIndexFailure({
        documentKey: input.documentKey,
        title: input.title,
        sourceType: input.sourceType,
        sourceSignature: input.sourceSignature,
        embeddingModelKey,
        totalChunkCount: input.chunks.length,
        extractorVersion,
        errorMessage: message,
        retryAfterMs: RAG_INDEX_FAILURE_COOLDOWN_MS,
      });
    } catch {
      // 失败状态写回失败属于次要故障，保留原始错误信息向上传递。
    }

    emitRagIndexStatusUpdated({
      documentKey: input.documentKey,
      status: 'failed',
      title: input.title,
      error: message,
      sourceType: input.sourceType,
    });
    return { outcome: 'failed', errorMessage: message };
  }
}

export async function resolveLocalRagContext(input: {
  item: WorkspaceItem;
  settings: Pick<
    ReaderSettings,
    'localRagEnabled' | 'localRagTopK' | 'ragSourceMode' | 'embeddingBatchSize'
  >;
  embedding: RagEmbeddingOptions;
  question: string;
  excerptText?: string | null;
  mineruBlocks: PositionedMineruBlock[];
  mineruDocumentText: string;
  pdfDocumentText: string;
}): Promise<string> {
  const result = await resolveLocalRag(input);
  return result.kind === 'retrieved' ? result.documentText : '';
}

export async function resolveLocalRag(input: {
  item: WorkspaceItem;
  settings: Pick<
    ReaderSettings,
    'localRagEnabled' | 'localRagTopK' | 'ragSourceMode' | 'embeddingBatchSize'
  >;
  embedding: RagEmbeddingOptions;
  question: string;
  excerptText?: string | null;
  mineruBlocks: PositionedMineruBlock[];
  mineruDocumentText: string;
  pdfDocumentText: string;
  signal?: AbortSignal;
  /** 为 false 时不阻塞当前检索调用，未就绪的来源在后台异步调度索引。缺省为 true。 */
  syncIndexing?: boolean;
  /** 当前文献证据的 token 预算；未提供时不主动截取。 */
  tokenBudget?: number;
  /** 多文献合并时把引用编号整体后移，避免 [n] 冲突。 */
  citationIndexOffset?: number;
  /** 多文献范围在 Source 头部输出论文标题/作者/年份。 */
  includePaperHeader?: boolean;
  /** 预先计算好的查询向量或懒加载复用器（selected 范围跨多篇复用，避免重复远程嵌入）。 */
  precomputedQueryEmbedding?: number[];
  resolveQueryEmbedding?: (queryText: string) => Promise<number[]>;
}): Promise<LocalRagResolution> {
  if (input.signal?.aborted) {
    const error = new Error('RAG resolution aborted');
    error.name = 'AbortError';
    throw error;
  }

  if (input.item.ragEnabled === false) {
    return { kind: 'excluded' };
  }

  if (!input.settings.localRagEnabled || input.settings.ragSourceMode === 'off') {
    return {
      kind: 'disabled',
    };
  }

  const preparedDocument = getCachedPreparedRagDocument({
    item: input.item,
    settings: input.settings,
    mineruBlocks: input.mineruBlocks,
    mineruDocumentText: input.mineruDocumentText,
    pdfDocumentText: input.pdfDocumentText,
  });

  if (preparedDocument.sources.length === 0) {
    return {
      kind: 'no-sources',
    };
  }

  try {
    const embeddingModelKey = buildRagEmbeddingModelKey(input.embedding);
    const batchSize = Math.max(1, input.settings.embeddingBatchSize || 24);
    const initialStatuses = await Promise.all(
      preparedDocument.sources.map((source) =>
        ragGetDocumentIndexStatus(preparedDocument.documentKey, source.sourceType),
      ),
    );

    // 旧索引可用但内容/模型/抽取器已变化：本轮直接用旧索引回答，
    // 后台按暂存流程重建，避免提问要等整篇重新向量化。
    const needsBackgroundRebuild = (index: number) => {
      const source = preparedDocument.sources[index];
      const status = initialStatuses[index];

      if (!status || status.status !== 'ready' || status.embeddingModelKey !== embeddingModelKey) {
        return false;
      }

      return status.sourceSignature !== source.sourceSignature;
    };
    const hasUsableIndex = (index: number) => {
      const status = initialStatuses[index];
      return Boolean(
        status &&
          status.status === 'ready' &&
          status.embeddingModelKey === embeddingModelKey,
      );
    };

    for (let index = 0; index < preparedDocument.sources.length; index += 1) {
      const source = preparedDocument.sources[index];

      if (hasUsableIndex(index)) {
        if (
          source.sourceType === 'mineru-markdown' &&
          initialStatuses[index]?.sourceSignature === source.sourceSignature &&
          (initialStatuses[index]?.extractorVersion ?? null) !== source.extractorVersion
        ) {
          // 内容签名一致，只是旧数据没有版本号：补写即可，不重建。
          void ragStampExtractorVersion({
            documentKey: preparedDocument.documentKey,
            sourceType: source.sourceType,
            extractorVersion: source.extractorVersion ?? null,
          }).catch(() => {
            // 版本号补写失败只影响角标，不阻塞回答。
          });
        }

        if (needsBackgroundRebuild(index)) {
          void rebuildSourceStaged({
            documentKey: preparedDocument.documentKey,
            title: preparedDocument.title,
            sourceType: source.sourceType,
            sourceSignature: source.sourceSignature,
            extractorVersion: source.extractorVersion ?? null,
            chunks: source.chunks,
            embedding: input.embedding,
            batchSize,
            recordFailure: true,
          }).catch((err) => {
            console.warn('[paperquay] Background RAG rebuild failed:', err);
          });
        }
        continue;
      }

      if (input.syncIndexing === false) {
        void ensurePreparedSourceIndexed({
          documentKey: preparedDocument.documentKey,
          title: preparedDocument.title,
          sourceType: source.sourceType,
          sourceSignature: source.sourceSignature,
          extractorVersion: source.extractorVersion ?? null,
          chunks: source.chunks,
          embedding: input.embedding,
          batchSize,
        }).catch((err) => {
          console.warn('[paperquay] Background RAG indexing failed:', err);
        });
        continue;
      }

      if (input.signal?.aborted) {
        const error = new Error('RAG resolution aborted');
        error.name = 'AbortError';
        throw error;
      }
      const ensured = await ensurePreparedSourceIndexed({
        documentKey: preparedDocument.documentKey,
        title: preparedDocument.title,
        sourceType: source.sourceType,
        sourceSignature: source.sourceSignature,
        extractorVersion: source.extractorVersion ?? null,
        chunks: source.chunks,
        embedding: input.embedding,
        batchSize,
        signal: input.signal,
      });
      if (ensured.outcome === 'excluded') {
        return { kind: 'excluded' };
      }
    }
  } catch (error) {
    if (input.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
      throw error;
    }
    return {
      kind: 'failed',
      errorMessage: error instanceof Error ? error.message : String(error),
    };
  }

  if (input.signal?.aborted) {
    const error = new Error('RAG resolution aborted');
    error.name = 'AbortError';
    throw error;
  }

  const statuses = await Promise.all(
    preparedDocument.sources.map((source) =>
      ragGetDocumentIndexStatus(preparedDocument.documentKey, source.sourceType),
    ),
  );
  const statusSummary = summarizeRagIndexStatuses(statuses);
  const embeddingModelKey = buildRagEmbeddingModelKey(input.embedding);
  let usingPreviousIndex = false;
  const readySources = preparedDocument.sources.filter((source, index) => {
    const status = statuses[index];

    if (!status || status.status !== 'ready' || status.embeddingModelKey !== embeddingModelKey) {
      return false;
    }

    // 签名不一致说明后台重建尚未完成：旧索引仍完整可检索，本轮先用它回答。
    if (status.sourceSignature !== source.sourceSignature) {
      usingPreviousIndex = true;
    }

    return true;
  });
  const hasFailedSource = statuses.some((status, index) => {
    const source = preparedDocument.sources[index];

    return (
      status?.status === 'failed' &&
      status.sourceSignature === source?.sourceSignature &&
      status.embeddingModelKey === embeddingModelKey
    );
  });

  if (readySources.length === 0) {
    if (hasFailedSource) {
      return {
        kind: 'failed',
        errorMessage: statusSummary.errorMessage || '本地 RAG 索引失败',
      };
    }

    return {
      kind: 'indexing',
      indexedChunkCount: statusSummary.indexedChunkCount,
      totalChunkCount: statusSummary.totalChunkCount,
      errorMessage: statusSummary.errorMessage,
    };
  }

  let queryEmbedding: number[];
  const queryText = buildRagRetrievalQuery(input.question, input.excerptText);

  if (Array.isArray(input.precomputedQueryEmbedding) && input.precomputedQueryEmbedding.length > 0) {
    queryEmbedding = input.precomputedQueryEmbedding;
  } else {
    try {
      queryEmbedding = input.resolveQueryEmbedding
        ? await input.resolveQueryEmbedding(queryText)
        : await embedRagText(queryText, input.embedding);
    } catch (error) {
      return {
        kind: 'failed',
        errorMessage: error instanceof Error ? error.message : String(error),
      };
    }
  }

  if (queryEmbedding.length === 0) {
    return {
      kind: 'empty',
      indexedChunkCount: statusSummary.indexedChunkCount,
      totalChunkCount: statusSummary.totalChunkCount,
    };
  }

  let retrievals: RagRetrievalDiagnostics[];

  try {
    retrievals = await Promise.all(
      readySources.map((source) => {
        // 后台重建未完成时，库里仍是旧签名；检索必须按已存签名过滤。
        const storedSignature =
          statuses[preparedDocument.sources.indexOf(source)]?.sourceSignature ??
          source.sourceSignature;

        return ragRetrieveDocumentChunksWithDiagnostics({
          documentKey: preparedDocument.documentKey,
          sourceType: source.sourceType,
          embeddingModelKey,
          sourceSignature: storedSignature,
          queryEmbedding,
          queryText,
          topK: input.settings.localRagTopK,
        });
      }),
    );
  } catch (error) {
    return {
      kind: 'failed',
      errorMessage: error instanceof Error ? error.message : String(error),
    };
  }

  const diagnostics = {
    ftsStatuses: [...new Set(retrievals.map((result) => result.ftsStatus))],
    ftsHitCount: retrievals.reduce((total, result) => total + result.ftsHitCount, 0),
    partialSources: readySources.length < preparedDocument.sources.length,
  };
  const merged = mergeHybridSourceRetrievals(
    retrievals.map((retrieval, index) => ({
      sourceType: readySources[index]?.sourceType ?? 'mineru-markdown',
      ftsHitCount: retrieval.ftsHitCount,
      results: retrieval.results.map(preserveRetrievalSectionMetadata),
    })),
    input.settings.localRagTopK,
  );

  if (merged.length === 0) {
    return {
      kind: 'empty',
      indexedChunkCount: statusSummary.indexedChunkCount,
      totalChunkCount: statusSummary.totalChunkCount,
      ...diagnostics,
    };
  }

  const contextDocument = buildRagContextText({
    results: merged,
    topK: input.settings.localRagTopK,
    mineruBlocks: input.mineruBlocks,
    preparedSources: preparedDocument.sources,
    documentKey: preparedDocument.documentKey,
    paperId: input.item.itemKey,
    paperTitle: input.item.title,
    paperAuthors: input.item.creators || undefined,
    paperYear: input.item.year || undefined,
    includePaperHeader: input.includePaperHeader,
    citationIndexOffset: input.citationIndexOffset,
    question: input.question,
    tokenBudget: input.tokenBudget,
  });

  if (!contextDocument.documentText.trim()) {
    return {
      kind: 'empty',
      indexedChunkCount: statusSummary.indexedChunkCount,
      totalChunkCount: statusSummary.totalChunkCount,
      ...diagnostics,
    };
  }

  return {
    kind: 'retrieved',
    documentText: contextDocument.documentText,
    retrievedChunkCount: contextDocument.sectionCount,
    citations: contextDocument.citations,
    retrievals: contextDocument.retrievals,
    budgetSkippedCount: contextDocument.budgetSkippedCount,
    indexedChunkCount: statusSummary.indexedChunkCount,
    totalChunkCount: statusSummary.totalChunkCount,
    ...(usingPreviousIndex ? { usingPreviousIndex: true } : {}),
    ...diagnostics,
  };
}

export async function resolveLibraryPaperRagContext(input: {
  item: WorkspaceItem;
  settings: Pick<
    ReaderSettings,
    'localRagEnabled' | 'localRagTopK' | 'ragSourceMode' | 'embeddingBatchSize'
  >;
  embedding: RagEmbeddingOptions;
  question: string;
  excerptText?: string | null;
  mineruBlocks?: PositionedMineruBlock[];
  mineruDocumentText?: string;
  pdfDocumentText: string;
}): Promise<string> {
  return resolveLocalRagContext({
    item: input.item,
    settings: input.settings,
    embedding: input.embedding,
    question: input.question,
    excerptText: input.excerptText,
    mineruBlocks: input.mineruBlocks ?? [],
    mineruDocumentText: input.mineruDocumentText ?? '',
    pdfDocumentText: input.pdfDocumentText,
  });
}


export interface ReaderQaScope {
  mode: ReaderQaScopeMode;
  /** selected 范围下用户勾选的文献 ID。 */
  paperIds?: string[];
}

export interface ScopedRagDocument {
  item: WorkspaceItem;
  mineruBlocks: PositionedMineruBlock[];
  mineruDocumentText: string;
  pdfDocumentText: string;
}

export interface ScopedRagSkippedDocument {
  paperId: string;
  title: string;
  reason:
    | 'indexing'
    | 'failed'
    | 'empty'
    | 'no-sources'
    | 'excluded'
    | 'disabled'
    | 'missing-embedding-config'
    | 'budget'
    | 'not-ready'
    | 'missing';
}

export interface ScopedLocalRagResult {
  resolution: LocalRagResolution;
  skippedDocuments: ScopedRagSkippedDocument[];
  consideredPaperIds: string[];
}

/**
 * 全库范围的证据排序：先为每篇可检索文献保留一条最高相关证据，再按相关性补足。
 * buildRagContextText 从尾部截断时就不会整篇文献被预算挤掉。
 */
function interleaveByDocumentKey(results: RagRetrievalResult[]): RagRetrievalResult[] {
  const groups = new Map<string, RagRetrievalResult[]>();
  for (const result of results) {
    const key = result.documentKey ?? '';
    const group = groups.get(key) ?? [];
    group.push(result);
    groups.set(key, group);
  }
  const ordered: RagRetrievalResult[] = [];
  let index = 0;
  let added = true;
  while (added) {
    added = false;
    for (const group of groups.values()) {
      if (group[index]) {
        ordered.push(group[index]);
        added = true;
      }
    }
    index += 1;
  }
  return ordered;
}

function normalizeRagKey(value: string): string {
  return value.trim().replace(/^native-library:/, '');
}

function skippedReasonFromResolution(resolution: LocalRagResolution): ScopedRagSkippedDocument['reason'] {
  switch (resolution.kind) {
    case 'indexing':
      return 'indexing';
    case 'failed':
      return 'failed';
    case 'empty':
      return 'empty';
    case 'no-sources':
      return 'no-sources';
    case 'excluded':
      return 'excluded';
    case 'disabled':
      return 'disabled';
    case 'missing-embedding-config':
      return 'missing-embedding-config';
    default:
      return 'empty';
  }
}

function mergeRetrievedResolutions(
  retrieved: Array<{ item: WorkspaceItem; resolution: LocalRagResolutionSuccess }>,
): { resolution: LocalRagResolutionSuccess; skippedDocuments: ScopedRagSkippedDocument[] } {
  const skippedDocuments: ScopedRagSkippedDocument[] = [];
  let documentText = '';
  const citations: DocumentChatCitation[] = [];
  const retrievals: RagRetrievalResult[] = [];
  let indexedChunkCount = 0;
  let totalChunkCount = 0;
  let ftsHitCount = 0;
  let budgetSkippedCount = 0;
  let usingPreviousIndex = false;
  const ftsStatuses = new Set<string>();
  const embeddedPapers: Array<{ resolution: LocalRagResolutionSuccess }> = [];

  for (const entry of retrieved) {
    if (!entry.resolution.documentText.trim()) {
      skippedDocuments.push({ paperId: entry.item.itemKey, title: entry.item.title, reason: 'empty' });
      continue;
    }
    documentText += `${documentText ? '\n\n' : ''}${entry.resolution.documentText}`;
    citations.push(...entry.resolution.citations);
    retrievals.push(...entry.resolution.retrievals);
    indexedChunkCount += Number(entry.resolution.indexedChunkCount) || 0;
    totalChunkCount += Number(entry.resolution.totalChunkCount) || 0;
    ftsHitCount += Number(entry.resolution.ftsHitCount) || 0;
    budgetSkippedCount += Number(entry.resolution.budgetSkippedCount) || 0;
    if (entry.resolution.usingPreviousIndex) usingPreviousIndex = true;
    for (const status of entry.resolution.ftsStatuses ?? []) ftsStatuses.add(status);
    embeddedPapers.push({ resolution: entry.resolution });
  }

  return {
    resolution: {
      kind: 'retrieved',
      documentText: documentText.trim(),
      retrievedChunkCount: embeddedPapers.reduce((sum, entry) => sum + entry.resolution.retrievedChunkCount, 0),
      citations,
      retrievals,
      ...(budgetSkippedCount > 0 ? { budgetSkippedCount } : {}),
      ...(usingPreviousIndex ? { usingPreviousIndex: true } : {}),
      indexedChunkCount,
      totalChunkCount,
      ftsStatuses: [...ftsStatuses] as LocalRagResolutionSuccess['ftsStatuses'],
      ftsHitCount,
      partialSources: skippedDocuments.length > 0,
    },
    skippedDocuments,
  };
}

/**
 * 阅读器问答的多文献范围检索。
 *
 * - current：沿用单文献完整路径（含懒建索引）。
 * - selected：逐篇检索，每篇最多 localRagTopK；未就绪索引先尝试懒建，失败后列入跳过清单。
 * - library：只使用已就绪索引，用一个全局 localRagTopK 检索；不触发整库建索引。
 */
export async function resolveScopedLocalRag(input: {
  scope: ReaderQaScope;
  documents: ScopedRagDocument[];
  libraryItems: WorkspaceItem[];
  settings: Pick<
    ReaderSettings,
    'localRagEnabled' | 'localRagTopK' | 'ragSourceMode' | 'embeddingBatchSize'
  >;
  embedding: RagEmbeddingOptions;
  question: string;
  excerptText?: string | null;
  tokenBudget?: number;
  signal?: AbortSignal;
}): Promise<ScopedLocalRagResult> {
  if (!input.settings.localRagEnabled || input.settings.ragSourceMode === 'off') {
    return { resolution: { kind: 'disabled' }, skippedDocuments: [], consideredPaperIds: [] };
  }

  const consideredPaperIds: string[] = [];
  const scopePaperIds = Array.isArray(input.scope.paperIds) ? input.scope.paperIds : [];
  const documents = input.scope.mode === 'selected'
    ? input.documents.filter((document) => scopePaperIds.includes(document.item.itemKey))
    : input.documents.slice(0, 1);

  if (input.scope.mode === 'current') {
    const document = documents[0];
    if (!document) {
      return {
        resolution: { kind: 'no-sources' },
        skippedDocuments: [],
        consideredPaperIds: [],
      };
    }
    const resolution = await resolveLocalRag({
      item: document.item,
      settings: input.settings,
      embedding: input.embedding,
      question: input.question,
      excerptText: input.excerptText,
      mineruBlocks: document.mineruBlocks,
      mineruDocumentText: document.mineruDocumentText,
      pdfDocumentText: document.pdfDocumentText,
      signal: input.signal,
      tokenBudget: input.tokenBudget,
    });
    return {
      resolution,
      skippedDocuments: resolution.kind === 'retrieved'
        ? []
        : [{ paperId: document.item.itemKey, title: document.item.title, reason: skippedReasonFromResolution(resolution) }],
      consideredPaperIds: [document.item.itemKey],
    };
  }

  if (input.scope.mode === 'selected') {
    // 每篇文献至少分到一条证据的空间；预算不足时按文献依次保留（调用方已按相关性排序）。
    const perDocumentBudget = typeof input.tokenBudget === 'number' && input.tokenBudget > 0
      ? Math.max(300, Math.floor(input.tokenBudget / Math.max(1, documents.length)))
      : undefined;
    const retrieved: Array<{ item: WorkspaceItem; resolution: LocalRagResolutionSuccess }> = [];
    const skippedDocuments: ScopedRagSkippedDocument[] = [];
    let citationOffset = 0;

    // 循环外懒缓存一次查询向量并在全部所选文献间复用：
    // 既消除 N 篇重复远程嵌入，又避免无可用来源时提前发起无效嵌入请求。
    let sharedQueryEmbeddingPromise: Promise<number[]> | null = null;
    const resolveSharedQueryEmbedding = (queryText: string) => {
      if (!sharedQueryEmbeddingPromise) {
        sharedQueryEmbeddingPromise = embedRagText(queryText, input.embedding);
      }
      return sharedQueryEmbeddingPromise;
    };

    for (const document of documents) {
      if (input.signal?.aborted) {
        const error = new Error('RAG resolution aborted');
        error.name = 'AbortError';
        throw error;
      }
      consideredPaperIds.push(document.item.itemKey);
      const resolution = await resolveLocalRag({
        item: document.item,
        settings: input.settings,
        embedding: input.embedding,
        question: input.question,
        excerptText: input.excerptText,
        mineruBlocks: document.mineruBlocks,
        mineruDocumentText: document.mineruDocumentText,
        pdfDocumentText: document.pdfDocumentText,
        signal: input.signal,
        tokenBudget: perDocumentBudget,
        citationIndexOffset: citationOffset,
        includePaperHeader: true,
        resolveQueryEmbedding: resolveSharedQueryEmbedding,
      });

      if (resolution.kind !== 'retrieved' || !resolution.documentText.trim()) {
        skippedDocuments.push({
          paperId: document.item.itemKey,
          title: document.item.title,
          reason: skippedReasonFromResolution(resolution),
        });
        continue;
      }

      citationOffset += resolution.citations.length;
      retrieved.push({
        item: document.item,
        resolution,
      });
    }

    if (retrieved.length === 0) {
      const firstReason = skippedDocuments[0]?.reason ?? 'empty';
      const allIndexing = skippedDocuments.every((entry) => entry.reason === 'indexing');
      const allExcluded = skippedDocuments.every((entry) => entry.reason === 'excluded');
      return {
        resolution: allExcluded
          ? { kind: 'excluded' }
          : allIndexing
            ? { kind: 'indexing' }
            : firstReason === 'failed'
              ? { kind: 'failed', errorMessage: '所选文献的本地索引不可用' }
              : firstReason === 'disabled'
                ? { kind: 'disabled' }
                : firstReason === 'missing-embedding-config'
                  ? { kind: 'missing-embedding-config' }
                  : { kind: 'empty' },
        skippedDocuments,
        consideredPaperIds,
      };
    }

    const merged = mergeRetrievedResolutions(retrieved);
    if (skippedDocuments.length > 0) {
      // 外层跳过（索引未就绪 / 被排除 / 无正文）也要让 UI 知道本轮只覆盖了部分所选文献。
      merged.resolution.partialSources = true;
    }
    return {
      resolution: merged.resolution,
      skippedDocuments: [...skippedDocuments, ...merged.skippedDocuments],
      consideredPaperIds,
    };
  }

  // library：只读已就绪索引，不触发整库建索引。
  if (input.libraryItems.length === 0) {
    return {
      resolution: { kind: 'no-sources' },
      skippedDocuments: [],
      consideredPaperIds,
    };
  }

  const excluded = new Set<string>();
  const libraryKeys = new Set<string>();
  for (const item of input.libraryItems) {
    libraryKeys.add(item.itemKey);
    libraryKeys.add(item.workspaceId);
    libraryKeys.add(`native-library:${item.itemKey}`);
    if (item.ragEnabled === false) {
      excluded.add(normalizeRagKey(item.itemKey));
      excluded.add(item.itemKey);
    }
  }
  const allExcluded = input.libraryItems.every((item) => item.ragEnabled === false);
  const embeddingModelKey = buildRagEmbeddingModelKey(input.embedding);
  const statuses = await ragListIndexStatuses();
  const readyKeys = [...new Set(statuses
    .filter((status) => status.status === 'ready'
      && (status.sourceType === 'mineru-markdown' || status.sourceType === 'pdf-text')
      && status.embeddingModelKey === embeddingModelKey
      && libraryKeys.has(status.documentKey)
      && !excluded.has(status.documentKey)
      && !excluded.has(normalizeRagKey(status.documentKey)))
    .map((status) => status.documentKey)
    .filter(Boolean))];

  if (readyKeys.length === 0) {
    return {
      resolution: allExcluded ? { kind: 'excluded' } : { kind: 'indexing' },
      skippedDocuments: [],
      consideredPaperIds,
    };
  }

  const queryText = buildRagRetrievalQuery(input.question, input.excerptText);
  let queryEmbedding: number[];
  try {
    queryEmbedding = await embedRagText(queryText, input.embedding);
  } catch (error) {
    return {
      resolution: {
        kind: 'failed',
        errorMessage: error instanceof Error ? error.message : String(error),
      },
      skippedDocuments: [],
      consideredPaperIds: readyKeys,
    };
  }

  if (queryEmbedding.length === 0) {
    return { resolution: { kind: 'empty' }, skippedDocuments: [], consideredPaperIds: readyKeys };
  }

  const candidateTopK = Math.min(30, Math.max(input.settings.localRagTopK * 3, 12));
  const diagnostics = await ragRetrieveDocumentChunksWithDiagnostics({
    documentKeys: readyKeys,
    embeddingModelKey,
    queryEmbedding,
    queryText,
    topK: candidateTopK,
    includeNeighborSnippets: true,
  });
  const dedupedCandidates = dedupeCrossSourceByPage(
    diagnostics.results
      .map(preserveRetrievalSectionMetadata)
      .sort((left, right) => left.score - right.score),
  );
  const relevant = filterRelevantRetrievals(
    dedupedCandidates,
    candidateTopK,
    { isRrfScored: diagnostics.ftsHitCount > 0 },
  );
  // 统一跨源同页去重（mineru-markdown 优先）与单篇多样性配额。
  const merged = applyPerPaperDiversityQuota(relevant, input.settings.localRagTopK);

  if (merged.length === 0) {
    return {
      resolution: {
        kind: 'empty',
        ftsStatuses: [diagnostics.ftsStatus],
        ftsHitCount: diagnostics.ftsHitCount,
      },
      skippedDocuments: [],
      consideredPaperIds: readyKeys,
    };
  }

  const paperByKey = new Map<string, {
    documentKey: string;
    paperId: string;
    paperTitle: string;
    paperAuthors?: string;
    paperYear?: string;
  }>();
  for (const item of input.libraryItems) {
    const info = {
      documentKey: buildReaderRagDocumentKey(item),
      paperId: item.itemKey,
      paperTitle: item.title,
      paperAuthors: item.creators || undefined,
      paperYear: item.year || undefined,
    };
    paperByKey.set(item.itemKey, info);
    paperByKey.set(item.workspaceId, info);
    paperByKey.set(`native-library:${item.itemKey}`, info);
  }

  const contextDocument = buildRagContextText({
    results: interleaveByDocumentKey(merged),
    topK: input.settings.localRagTopK,
    mineruBlocks: [],
    preparedSources: [],
    includePaperHeader: true,
    question: input.question,
    paperLookup: (result) => {
      const key = result.documentKey ?? '';
      return paperByKey.get(key) ?? paperByKey.get(normalizeRagKey(key)) ?? null;
    },
    tokenBudget: input.tokenBudget,
  });

  if (!contextDocument.documentText.trim()) {
    return {
      resolution: {
        kind: 'empty',
        ftsStatuses: [diagnostics.ftsStatus],
        ftsHitCount: diagnostics.ftsHitCount,
      },
      skippedDocuments: [],
      consideredPaperIds: readyKeys,
    };
  }

  return {
    resolution: {
      kind: 'retrieved',
      documentText: contextDocument.documentText,
      retrievedChunkCount: contextDocument.sectionCount,
      citations: contextDocument.citations,
      retrievals: contextDocument.retrievals,
      budgetSkippedCount: contextDocument.budgetSkippedCount,
      indexedChunkCount: merged.length,
      totalChunkCount: merged.length,
      ftsStatuses: [diagnostics.ftsStatus],
      ftsHitCount: diagnostics.ftsHitCount,
      partialSources: readyKeys.length < input.libraryItems.length,
    },
    skippedDocuments: [],
    consideredPaperIds: readyKeys,
  };
}
