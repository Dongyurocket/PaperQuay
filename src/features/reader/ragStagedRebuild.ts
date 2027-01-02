import {
  buildRagEmbeddingModelKey,
  cancelEmbeddingRequest,
  embedRagChunks,
  getActiveReadingPriorityHint,
  prioritizeChunksForEmbedding,
  ragCommitStagedRebuild,
  ragDiscardStagedRebuild,
  ragFailStagedRebuild,
  ragPrepareStagedRebuild,
  ragStageEmbeddedChunks,
  ragStageReusedChunks,
  registerActiveRagIndexingController,
  type RagEmbeddingOptions,
} from '../../services/rag';
import {
  createEmbeddingAimdController,
  packEmbeddingBatches,
  resolveEmbeddingProviderProfile,
  runConcurrentEmbeddingBatches,
} from '../../shared/embeddingConfig.cjs';
import type { RagChunkInput, RagDocumentSourceType } from '../../types/reader';
import { emitRagIndexStatusUpdated } from '../../services/ragIndexStatus';

/**
 * 暂存重建：新索引先写入暂存表，完整后一次性替换旧索引。
 * 与 ensurePreparedSourceIndexed 的直写路径相比，重建期间旧索引仍可检索，
 * 中途失败也不会丢掉整篇文献的索引；文本未变化的分块直接复用旧向量。
 */

export type StagedRebuildSourceType = RagDocumentSourceType;

export interface StagedRebuildInput {
  documentKey: string;
  title: string;
  sourceType: StagedRebuildSourceType;
  sourceSignature: string;
  extractorVersion: string | null;
  chunks: RagChunkInput[];
  embedding: RagEmbeddingOptions;
  batchSize: number;
  concurrency?: number;
  maxTokensPerBatch?: number;
  priorityPageIndex?: number | null;
  prioritySectionId?: string | null;
  pdfOutline?: Array<Record<string, unknown>> | null;
  mineruHeadings?: Array<Record<string, unknown>> | null;
  tableBboxes?: Array<Record<string, unknown>> | null;
  printedToc?: unknown;
  tocPageRanges?: Array<{ startPage: number; endPage: number }> | null;
  pageCount?: number | null;
  itemType?: string | null;
  docType?: string | null;
  isbn?: string | null;
  publisher?: string | null;
  signal?: AbortSignal;
  /** 失败时把错误写入索引元数据（后台懒重建使用）。 */
  recordFailure?: boolean;
}

export type StagedRebuildResult =
  | { outcome: 'ready' }
  | { outcome: 'excluded' }
  | { outcome: 'failed'; errorMessage: string };

function isRagIndexExcludedMessage(message: string): boolean {
  return /rag_index_excluded|excluded from (?:the )?local knowledge base/i.test(message);
}

/** 复用旧向量的描述符批次上限：控制单次 IPC 的文本体积。 */
const REUSE_BATCH_SIZE = 200;

const inFlightRebuilds = new Map<string, Promise<StagedRebuildResult>>();
let stagedEmbedRequestCounter = 0;

function nextStagedEmbedRequestId(documentKey: string, batchIndex: number, attempt: number): string {
  stagedEmbedRequestCounter += 1;
  return `staged-embed:${documentKey}:${batchIndex}:${attempt}:${Date.now()}:${stagedEmbedRequestCounter}`;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const error = new Error('Indexing aborted');
    error.name = 'AbortError';
    throw error;
  }
}

async function runStagedRebuild(input: StagedRebuildInput): Promise<StagedRebuildResult> {
  const embeddingModelKey = buildRagEmbeddingModelKey(input.embedding);
  const totalChunkCount = input.chunks.length;
  const internalController = new AbortController();
  const effectiveSignal = internalController.signal;
  const externalSignal = input.signal;
  const forwardExternalAbort = () => {
    if (!internalController.signal.aborted) {
      internalController.abort();
    }
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      internalController.abort();
    } else {
      externalSignal.addEventListener('abort', forwardExternalAbort, { once: true });
    }
  }
  const unregisterController = registerActiveRagIndexingController(
    input.documentKey,
    internalController,
  );

  const activeRequestIds = new Set<string>();
  const cancelledRequestIds = new Set<string>();
  const cancelAllActiveRequests = () => {
    for (const requestId of activeRequestIds) {
      if (cancelledRequestIds.has(requestId)) continue;
      cancelledRequestIds.add(requestId);
      void cancelEmbeddingRequest(requestId).catch(() => undefined);
    }
  };
  effectiveSignal.addEventListener('abort', cancelAllActiveRequests, { once: true });

  try {
    throwIfAborted(effectiveSignal);

    const prepared = await ragPrepareStagedRebuild({
      documentKey: input.documentKey,
      sourceType: input.sourceType,
      title: input.title,
      sourceSignature: input.sourceSignature,
      embeddingModelKey,
      extractorVersion: input.extractorVersion,
      totalChunkCount,
    });
    const staged = new Set(prepared.stagedChunkIds);
    let remaining = input.chunks.filter((chunk) => !staged.has(chunk.chunkId));
    let reusedCount = staged.size;

    // 文本完全一致的分块直接复用旧向量，省掉 embedding 调用。
    const stillNeeded: RagChunkInput[] = [];

    for (let index = 0; index < remaining.length; index += REUSE_BATCH_SIZE) {
      throwIfAborted(effectiveSignal);
      const batch = remaining.slice(index, index + REUSE_BATCH_SIZE);
      const reused = await ragStageReusedChunks({
        documentKey: input.documentKey,
        sourceType: input.sourceType,
        embeddingModelKey,
        chunks: batch,
      });
      const reusedSet = new Set(reused.stagedChunkIds);
      reusedCount += reusedSet.size;

      for (const chunk of batch) {
        if (!reusedSet.has(chunk.chunkId)) {
          stillNeeded.push(chunk);
        }
      }
    }

    const activeHint = getActiveReadingPriorityHint(input.documentKey);
    const priorityHint = {
      priorityPageIndex:
        input.priorityPageIndex !== undefined
          ? input.priorityPageIndex
          : activeHint?.priorityPageIndex,
      prioritySectionId:
        input.prioritySectionId !== undefined
          ? input.prioritySectionId
          : activeHint?.prioritySectionId,
    };
    remaining = prioritizeChunksForEmbedding(stillNeeded, priorityHint);

    let stagedCount = Math.min(totalChunkCount, reusedCount);

    if (remaining.length > 0) {
      const providerProfile = resolveEmbeddingProviderProfile({
        baseUrl: input.embedding.baseUrl,
        model: input.embedding.model,
        batchSizeOverride: input.batchSize,
        concurrencyOverride: input.concurrency,
        maxTokensPerBatchOverride: input.maxTokensPerBatch,
      });
      const batches = packEmbeddingBatches(remaining, {
        maxItems: providerProfile.batchSize,
        maxTokensPerBatch: providerProfile.maxTokensPerBatch,
        getText: (chunk) => chunk.text,
      });
      const aimdController = createEmbeddingAimdController({
        initialConcurrency: providerProfile.concurrency,
        maxConcurrency: providerProfile.maxConcurrency,
      });

      emitRagIndexStatusUpdated({
        documentKey: input.documentKey,
        status: 'pending',
        title: input.title,
        sourceType: input.sourceType,
        phase: 'embedding',
        indexedChunkCount: stagedCount,
        totalChunkCount,
        reusedChunkCount: reusedCount,
      });

      await runConcurrentEmbeddingBatches({
        batches,
        aimdController,
        signal: effectiveSignal,
        runBatch: async (batch, batchIndex, { signal, attempt }) => {
          throwIfAborted(signal);
          const requestId = nextStagedEmbedRequestId(input.documentKey, batchIndex, attempt);
          activeRequestIds.add(requestId);
          let embedded;
          try {
            embedded = await embedRagChunks(batch, input.embedding, {
              requestId,
              signal,
            });
          } finally {
            activeRequestIds.delete(requestId);
          }
          throwIfAborted(effectiveSignal);
          await ragStageEmbeddedChunks({
            documentKey: input.documentKey,
            sourceType: input.sourceType,
            chunks: embedded,
          });
          return embedded.length;
        },
        onBatchComplete: (embeddedCount) => {
          stagedCount = Math.min(totalChunkCount, stagedCount + embeddedCount);
          emitRagIndexStatusUpdated({
            documentKey: input.documentKey,
            status: 'pending',
            title: input.title,
            sourceType: input.sourceType,
            phase: 'embedding',
            indexedChunkCount: stagedCount,
            totalChunkCount,
            reusedChunkCount: reusedCount,
          });
        },
      });
    }

    throwIfAborted(effectiveSignal);
    await ragCommitStagedRebuild({
      documentKey: input.documentKey,
      sourceType: input.sourceType,
      title: input.title,
      sourceSignature: input.sourceSignature,
      embeddingModelKey,
      extractorVersion: input.extractorVersion,
      totalChunkCount,
      ...(input.pdfOutline !== undefined ? { pdfOutline: input.pdfOutline } : {}),
      ...(input.mineruHeadings !== undefined ? { mineruHeadings: input.mineruHeadings } : {}),
      ...(input.tableBboxes !== undefined ? { tableBboxes: input.tableBboxes } : {}),
      ...(input.printedToc !== undefined ? { printedToc: input.printedToc } : {}),
      ...(input.tocPageRanges !== undefined ? { tocPageRanges: input.tocPageRanges } : {}),
      ...(input.pageCount !== undefined ? { pageCount: input.pageCount } : {}),
      ...(input.itemType !== undefined ? { itemType: input.itemType } : {}),
      ...(input.docType !== undefined ? { docType: input.docType } : {}),
      ...(input.isbn !== undefined ? { isbn: input.isbn } : {}),
      ...(input.publisher !== undefined ? { publisher: input.publisher } : {}),
      expectedChunkIds: input.chunks.map((chunk) => chunk.chunkId),
    });

    emitRagIndexStatusUpdated({
      documentKey: input.documentKey,
      status: 'ready',
      title: input.title,
      sourceType: input.sourceType,
      phase: 'ready',
      indexedChunkCount: totalChunkCount,
      totalChunkCount,
      reusedChunkCount: reusedCount,
    });
    return { outcome: 'ready' };
  } catch (error) {
    if (
      effectiveSignal.aborted ||
      externalSignal?.aborted ||
      (error instanceof Error && error.name === 'AbortError')
    ) {
      cancelAllActiveRequests();
      throw error;
    }

    const message = error instanceof Error ? error.message : String(error);

    if (isRagIndexExcludedMessage(message)) {
      try {
        await ragDiscardStagedRebuild({
          documentKey: input.documentKey,
          sourceType: input.sourceType,
        });
      } catch {
        // 清理失败或已被后端排除逻辑丢弃时不阻断返回。
      }
      emitRagIndexStatusUpdated({
        documentKey: input.documentKey,
        status: 'excluded',
        title: input.title,
        sourceType: input.sourceType,
      });
      return { outcome: 'excluded' };
    }

    if (input.recordFailure !== false) {
      emitRagIndexStatusUpdated({
        documentKey: input.documentKey,
        title: input.title,
        sourceType: input.sourceType,
      });
      try {
        await ragFailStagedRebuild({
          documentKey: input.documentKey,
          sourceType: input.sourceType,
          errorMessage: message,
        });
      } catch {
        // 错误元数据写入失败不应掩盖原始错误。
      }
    }

    return { outcome: 'failed', errorMessage: message };
  } finally {
    unregisterController();
    effectiveSignal.removeEventListener('abort', cancelAllActiveRequests);
    externalSignal?.removeEventListener('abort', forwardExternalAbort);
  }
}

/**
 * 同一文献同一来源同时只跑一次重建；重复调用共享同一个 Promise。
 * 旧索引在重建期间保持可检索。
 */
export function rebuildSourceStaged(input: StagedRebuildInput): Promise<StagedRebuildResult> {
  const key = `${input.documentKey}::${input.sourceType}`;
  const existing = inFlightRebuilds.get(key);

  if (existing) {
    return existing;
  }

  const task = runStagedRebuild(input).finally(() => {
    if (inFlightRebuilds.get(key) === task) {
      inFlightRebuilds.delete(key);
    }
  });

  inFlightRebuilds.set(key, task);
  return task;
}

/** 仅测试用：清空在途重建缓存。 */
export function resetStagedRebuildStateForTests(): void {
  inFlightRebuilds.clear();
}
