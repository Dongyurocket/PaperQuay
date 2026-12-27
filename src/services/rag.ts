import { invoke } from '../platform/electron/core.ts';
import {
  buildEmbeddingModelKey,
  normalizeEmbeddingBaseUrl,
} from '../shared/embeddingConfig.cjs';

import type {
  RagChunkContextResponse,
  RagChunkInput,
  RagDocumentIndexStatus,
  RagDocumentSourceType,
  RagFinalizeDocumentIndexRequest,
  RagIndexDocumentRequest,
  RagIndexedChunkInput,
  RagStageReusedChunksResult,
  RagStagedRebuildRequest,
  RagStorageStats,
  RagCompactStorageResult,
  RagReportDocumentIndexFailureRequest,
  RagRetrievalResult,
  RagRetrievalDiagnostics,
} from '../types/reader';

interface RagEmbeddingOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  dimensions?: number | null;
  timeoutSeconds?: number;
}

export interface RagEmbeddingCallOptions {
  requestId?: string;
  signal?: AbortSignal;
}

export interface RagIndexDocumentLexicalChunkInput extends RagChunkInput {
  embeddingText?: string;
  contentHash?: string | null;
}

export interface RagIndexDocumentLexicalRequest {
  documentKey: string;
  title?: string;
  sourceType: RagDocumentSourceType | 'note';
  sourceSignature: string;
  embeddingModelKey: string;
  totalChunkCount?: number;
  extractorVersion?: string | null;
  generationId?: string;
  chunks: RagIndexDocumentLexicalChunkInput[];
}

export interface RagIndexDocumentLexicalResult {
  status: 'pending' | 'ready' | 'failed';
  lexicalReadyAt: number;
  totalChunkCount: number;
  indexedChunkCount: number;
  reusedChunkIds: string[];
  pendingChunkIds: string[];
}

export interface RagAttachChunkVectorInput {
  chunkId: string;
  embedding: number[];
  contentHash?: string | null;
}

export interface RagAttachChunkVectorsRequest {
  documentKey: string;
  sourceType: RagDocumentSourceType | 'note';
  sourceSignature?: string;
  embeddingModelKey?: string;
  totalChunkCount?: number;
  deferDocumentVectorRebuild?: boolean;
  chunks: RagAttachChunkVectorInput[];
}

export interface RagAttachChunkVectorsResult {
  status: 'pending' | 'ready' | 'failed';
  lexicalReadyAt?: number | null;
  totalChunkCount?: number;
  chunkCount?: number;
  indexedChunkCount?: number;
  embeddingDimension?: number;
  attachedChunkIds: string[];
  missingChunkIds: string[];
}

let embeddingRequestSequence = 0;
const cancelledEmbeddingRequestIds = new Set<string>();
const MAX_CANCELLED_REQUEST_ID_CACHE = 512;

function nextEmbeddingRequestId(prefix = 'rag-embed'): string {
  embeddingRequestSequence += 1;
  return `${prefix}-${Date.now()}-${embeddingRequestSequence}`;
}

function createEmbeddingAbortError(): Error {
  const error = new Error('Embedding request aborted');
  error.name = 'AbortError';
  return error;
}

function isAbortLikeError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const candidate = error as { name?: unknown; code?: unknown; message?: unknown };
  return (
    candidate.name === 'AbortError' ||
    candidate.code === 'EMBEDDING_CANCELLED' ||
    (typeof candidate.message === 'string' && candidate.message.includes('EMBEDDING_CANCELLED'))
  );
}

async function invokeWithEmbeddingAbort<T>(
  command: string,
  payload: Record<string, unknown>,
  callOptions?: RagEmbeddingCallOptions,
): Promise<T> {
  const signal = callOptions?.signal;
  if (signal?.aborted) {
    throw createEmbeddingAbortError();
  }

  const requestId =
    callOptions?.requestId?.trim() || (signal ? nextEmbeddingRequestId(command) : undefined);

  const invokePayload = requestId
    ? {
        ...payload,
        requestId,
        request:
          payload.request && typeof payload.request === 'object'
            ? { ...(payload.request as Record<string, unknown>), requestId }
            : payload.request,
      }
    : payload;

  if (!signal) {
    return invoke<T>(command, invokePayload);
  }

  const sendCancelOnce = () => {
    if (!requestId) return;
    void cancelEmbeddingRequest(requestId).catch(() => undefined);
  };

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      sendCancelOnce();
      reject(createEmbeddingAbortError());
    };

    signal.addEventListener('abort', onAbort, { once: true });

    invoke<T>(command, invokePayload).then(
      (result) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (signal.aborted) {
          sendCancelOnce();
          reject(createEmbeddingAbortError());
          return;
        }
        resolve(result);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (signal.aborted || isAbortLikeError(error)) {
          reject(createEmbeddingAbortError());
          return;
        }
        reject(error);
      },
    );
  });
}

export async function cancelEmbeddingRequest(
  requestId: string,
): Promise<{ cancelled: boolean }> {
  const normalized = requestId.trim();
  if (!normalized) {
    return { cancelled: false };
  }
  if (cancelledEmbeddingRequestIds.has(normalized)) {
    return { cancelled: true };
  }
  if (cancelledEmbeddingRequestIds.size >= MAX_CANCELLED_REQUEST_ID_CACHE) {
    const oldest = cancelledEmbeddingRequestIds.values().next().value;
    if (oldest !== undefined) {
      cancelledEmbeddingRequestIds.delete(oldest);
    }
  }
  cancelledEmbeddingRequestIds.add(normalized);
  try {
    const result = await invoke<{ cancelled?: boolean }>('ai_cancel_embedding', {
      requestId: normalized,
    });
    return { cancelled: Boolean(result?.cancelled) };
  } catch {
    return { cancelled: false };
  }
}

interface RagRetrieveRequest {
  documentKey?: string;
  embeddingModelKey?: string;
  sourceSignature?: string;
  documentKeys?: string[];
  sourceType?: RagDocumentSourceType | null;
  queryEmbedding: number[];
  /** The original retrieval text used by the FTS5 keyword channel. */
  queryText?: string;
  includeIndexCoverage?: boolean;
  includeNeighborSnippets?: boolean;
  topK: number;
}

function toErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }

  if (typeof error === 'string') {
    return error;
  }

  return fallback;
}

function toEmbeddingError(error: unknown, fallback: string): Error {
  const wrapped = new Error(toErrorMessage(error, fallback)) as Error & {
    status?: number;
    statusCode?: number;
    code?: string;
    retryAfterMs?: number;
  };
  if (error && typeof error === 'object') {
    const source = error as {
      status?: unknown;
      statusCode?: unknown;
      code?: unknown;
      retryAfterMs?: unknown;
    };
    if (typeof source.status === 'number') wrapped.status = source.status;
    if (typeof source.statusCode === 'number') wrapped.statusCode = source.statusCode;
    if (typeof source.code === 'string') wrapped.code = source.code;
    if (typeof source.retryAfterMs === 'number') wrapped.retryAfterMs = source.retryAfterMs;
  }
  return wrapped;
}

export interface EmbeddingPriorityHint {
  priorityPageIndex?: number | null;
  prioritySectionId?: string | null;
}

const EMBEDDING_PRIORITY_PAGE_WINDOW = 2;

/**
 * Prioritize pending chunks for Phase 2 vector embedding so the user's current
 * reading chapter/section and nearby pages become semantically searchable first,
 * while keeping remaining chunks in deterministic document order.
 */
export function prioritizeChunksForEmbedding<
  T extends { chunkIndex?: number; pageIndex: number | null; sectionId?: string | null },
>(chunks: readonly T[], hint?: EmbeddingPriorityHint | null): T[] {
  if (!Array.isArray(chunks) || chunks.length <= 1 || !hint) {
    return Array.isArray(chunks) ? [...chunks] : [];
  }

  const rawPage = hint.priorityPageIndex;
  const hasPage =
    typeof rawPage === 'number' && Number.isFinite(rawPage) && rawPage >= 0;
  const targetPage = hasPage ? Math.floor(rawPage) : null;
  const explicitSection =
    typeof hint.prioritySectionId === 'string' && hint.prioritySectionId.trim()
      ? hint.prioritySectionId.trim()
      : null;

  if (!explicitSection && targetPage === null) {
    return [...chunks];
  }

  // If only a page index is supplied, also infer its enclosing sectionId when present.
  let inferredSection: string | null = null;
  if (!explicitSection && targetPage !== null) {
    for (const chunk of chunks) {
      if (
        chunk.pageIndex === targetPage &&
        typeof chunk.sectionId === 'string' &&
        chunk.sectionId.trim()
      ) {
        inferredSection = chunk.sectionId.trim();
        break;
      }
    }
  }
  const targetSection = explicitSection ?? inferredSection;

  const indexed = chunks.map((chunk, order) => ({
    chunk,
    order,
    inSection: Boolean(targetSection && chunk.sectionId?.trim() === targetSection),
    pageDistance:
      targetPage !== null &&
      typeof chunk.pageIndex === 'number' &&
      Number.isFinite(chunk.pageIndex)
        ? Math.abs(chunk.pageIndex - targetPage)
        : Number.POSITIVE_INFINITY,
  }));

  const hasSectionMatch = indexed.some((entry) => entry.inSection);
  let minNonSectionDistance = Number.POSITIVE_INFINITY;
  for (const entry of indexed) {
    if (!entry.inSection && entry.pageDistance < minNonSectionDistance) {
      minNonSectionDistance = entry.pageDistance;
    }
  }

  const sectionGroup: typeof indexed = [];
  const nearPageGroup: typeof indexed = [];
  const remainderGroup: typeof indexed = [];

  for (const entry of indexed) {
    if (entry.inSection) {
      sectionGroup.push(entry);
    } else if (
      targetPage !== null &&
      Number.isFinite(entry.pageDistance) &&
      (entry.pageDistance <= EMBEDDING_PRIORITY_PAGE_WINDOW ||
        (!hasSectionMatch &&
          minNonSectionDistance > EMBEDDING_PRIORITY_PAGE_WINDOW &&
          entry.pageDistance === minNonSectionDistance))
    ) {
      nearPageGroup.push(entry);
    } else {
      remainderGroup.push(entry);
    }
  }

  const compareNearTarget = (
    left: (typeof indexed)[number],
    right: (typeof indexed)[number],
  ) => {
    if (left.pageDistance !== right.pageDistance) {
      return left.pageDistance - right.pageDistance;
    }
    return left.order - right.order;
  };

  if (targetPage !== null) {
    sectionGroup.sort(compareNearTarget);
    nearPageGroup.sort(compareNearTarget);
  }

  return [...sectionGroup, ...nearPageGroup, ...remainderGroup].map((entry) => entry.chunk);
}

const activeIndexingControllers = new Map<string, Set<AbortController>>();
const activeReadingPriorityHints = new Map<string, EmbeddingPriorityHint>();

function normalizeRegistryDocumentKey(documentKey: string): string {
  return documentKey.trim().replace(/^native-library:/, '');
}

export function registerActiveRagIndexingController(
  documentKey: string,
  controller: AbortController,
): () => void {
  const key = normalizeRegistryDocumentKey(documentKey);
  if (!key) {
    return () => undefined;
  }
  let bucket = activeIndexingControllers.get(key);
  if (!bucket) {
    bucket = new Set();
    activeIndexingControllers.set(key, bucket);
  }
  bucket.add(controller);
  return () => {
    const existing = activeIndexingControllers.get(key);
    if (!existing) return;
    existing.delete(controller);
    if (existing.size === 0) {
      activeIndexingControllers.delete(key);
    }
  };
}

export function cancelActiveRagIndexing(documentKey?: string): boolean {
  let cancelledAny = false;
  if (documentKey && documentKey.trim()) {
    const key = normalizeRegistryDocumentKey(documentKey);
    const bucket = activeIndexingControllers.get(key);
    if (bucket) {
      for (const controller of [...bucket]) {
        if (!controller.signal.aborted) {
          controller.abort();
          cancelledAny = true;
        }
      }
    }
    return cancelledAny;
  }

  for (const bucket of [...activeIndexingControllers.values()]) {
    for (const controller of [...bucket]) {
      if (!controller.signal.aborted) {
        controller.abort();
        cancelledAny = true;
      }
    }
  }
  return cancelledAny;
}

export function setActiveReadingPriorityHint(
  documentKey: string,
  hint: EmbeddingPriorityHint | null,
): void {
  const key = normalizeRegistryDocumentKey(documentKey);
  if (!key) return;
  if (!hint || (hint.priorityPageIndex == null && !hint.prioritySectionId?.trim())) {
    activeReadingPriorityHints.delete(key);
    return;
  }
  activeReadingPriorityHints.set(key, {
    priorityPageIndex: hint.priorityPageIndex ?? null,
    prioritySectionId: hint.prioritySectionId ?? null,
  });
}

export function getActiveReadingPriorityHint(
  documentKey: string,
): EmbeddingPriorityHint | undefined {
  const key = normalizeRegistryDocumentKey(documentKey);
  return key ? activeReadingPriorityHints.get(key) : undefined;
}

function normalizeBaseUrl(baseUrl: string): string | undefined {
  const normalized = normalizeEmbeddingBaseUrl(baseUrl);
  return normalized || undefined;
}

export function buildRagEmbeddingModelKey(options: RagEmbeddingOptions): string {
  return buildEmbeddingModelKey(options);
}

export async function embedRagText(
  text: string,
  options: RagEmbeddingOptions,
  callOptions?: RagEmbeddingCallOptions,
): Promise<number[]> {
  try {
    return await invokeWithEmbeddingAbort<number[]>(
      'rag_embed_text',
      {
        request: {
          text,
          embedding: {
            ...options,
            baseUrl: normalizeBaseUrl(options.baseUrl) ?? options.baseUrl.trim(),
          },
        },
      },
      callOptions,
    );
  } catch (error) {
    if (isAbortLikeError(error)) {
      throw error;
    }
    throw toEmbeddingError(error, '本地 RAG 文本向量生成失败');
  }
}

export async function embedRagChunks(
  chunks: RagChunkInput[],
  options: RagEmbeddingOptions,
  callOptions?: RagEmbeddingCallOptions,
): Promise<RagIndexedChunkInput[]> {
  try {
    return await invokeWithEmbeddingAbort<RagIndexedChunkInput[]>(
      'rag_embed_chunks',
      {
        request: {
          chunks,
          embedding: {
            ...options,
            baseUrl: normalizeBaseUrl(options.baseUrl) ?? options.baseUrl.trim(),
          },
        },
      },
      callOptions,
    );
  } catch (error) {
    if (isAbortLikeError(error)) {
      throw error;
    }
    throw toEmbeddingError(error, '本地 RAG 分块向量生成失败');
  }
}

export async function ragIndexDocumentLexical(
  request: RagIndexDocumentLexicalRequest,
): Promise<RagIndexDocumentLexicalResult> {
  try {
    return await invoke<RagIndexDocumentLexicalResult>('rag_index_document_lexical', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '本地 RAG 词法索引写入失败'));
  }
}

export async function ragAttachChunkVectors(
  request: RagAttachChunkVectorsRequest,
): Promise<RagAttachChunkVectorsResult> {
  try {
    return await invoke<RagAttachChunkVectorsResult>('rag_attach_chunk_vectors', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '本地 RAG 分块向量挂载失败'));
  }
}

export async function ragIndexDocument(
  request: RagIndexDocumentRequest,
): Promise<void> {
  try {
    await invoke('rag_index_document', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '本地 RAG 索引写入失败'));
  }
}

export async function ragReportDocumentIndexFailure(
  request: RagReportDocumentIndexFailureRequest,
): Promise<void> {
  try {
    await invoke('rag_report_document_index_failure', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '本地 RAG 索引失败状态写入失败'));
  }
}

export async function ragGetDocumentIndexStatus(
  documentKey: string,
  sourceType: RagDocumentSourceType,
): Promise<RagDocumentIndexStatus | null> {
  try {
    return await invoke<RagDocumentIndexStatus | null>('rag_get_document_index_status', {
      request: {
        documentKey,
        sourceType,
      },
    });
  } catch (error) {
    throw new Error(toErrorMessage(error, '读取本地 RAG 索引状态失败'));
  }
}

export async function ragListIndexedChunkIds(
  documentKey: string,
  sourceType: RagDocumentSourceType,
): Promise<string[]> {
  try {
    const result = await invoke<string[]>('rag_list_indexed_chunk_ids', {
      request: {
        documentKey,
        sourceType,
      },
    });
    return Array.isArray(result) ? result.filter((id) => typeof id === 'string') : [];
  } catch (error) {
    throw new Error(toErrorMessage(error, '读取本地 RAG 已索引分块列表失败'));
  }
}

export async function ragFinalizeDocumentIndex(
  request: RagFinalizeDocumentIndexRequest,
): Promise<RagDocumentIndexStatus | null> {
  try {
    return await invoke<RagDocumentIndexStatus | null>('rag_finalize_document_index', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '本地 RAG 索引状态收敛失败'));
  }
}

export async function ragListIndexStatuses(): Promise<RagDocumentIndexStatus[]> {
  try {
    return await invoke<RagDocumentIndexStatus[]>('rag_list_index_statuses', {});
  } catch (error) {
    throw new Error(toErrorMessage(error, '读取本地 RAG 索引状态列表失败'));
  }
}

export async function ragPrepareStagedRebuild(
  request: RagStagedRebuildRequest,
): Promise<{ stagedChunkIds: string[] }> {
  try {
    return await invoke<{ stagedChunkIds: string[] }>('rag_prepare_staged_rebuild', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '准备 RAG 暂存重建失败'));
  }
}

export async function ragStageReusedChunks(request: {
  documentKey: string;
  sourceType: RagDocumentSourceType;
  embeddingModelKey: string;
  chunks: RagChunkInput[];
}): Promise<RagStageReusedChunksResult> {
  try {
    return await invoke<RagStageReusedChunksResult>('rag_stage_reused_chunks', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '复用旧 RAG 向量失败'));
  }
}

export async function ragStageEmbeddedChunks(request: {
  documentKey: string;
  sourceType: RagDocumentSourceType;
  chunks: RagIndexedChunkInput[];
}): Promise<{ stagedChunkIds: string[] }> {
  try {
    return await invoke<{ stagedChunkIds: string[] }>('rag_stage_embedded_chunks', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '写入 RAG 暂存向量失败'));
  }
}

export async function ragCommitStagedRebuild(
  request: RagStagedRebuildRequest,
): Promise<RagDocumentIndexStatus | null> {
  try {
    return await invoke<RagDocumentIndexStatus | null>('rag_commit_staged_rebuild', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '提交 RAG 暂存重建失败'));
  }
}

export async function ragFailStagedRebuild(request: {
  documentKey: string;
  sourceType: RagDocumentSourceType;
  errorMessage: string;
}): Promise<void> {
  try {
    await invoke('rag_fail_staged_rebuild', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '记录 RAG 重建失败状态失败'));
  }
}

export async function ragDiscardStagedRebuild(request: {
  documentKey: string;
  sourceType: RagDocumentSourceType;
}): Promise<void> {
  try {
    await invoke('rag_discard_staged_rebuild', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '清理 RAG 暂存重建失败'));
  }
}

export async function ragStampExtractorVersion(request: {
  documentKey: string;
  sourceType: RagDocumentSourceType;
  extractorVersion: string | null;
}): Promise<RagDocumentIndexStatus | null> {
  try {
    return await invoke<RagDocumentIndexStatus | null>('rag_stamp_extractor_version', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '补写 RAG 抽取器版本失败'));
  }
}

export async function ragStorageStats(): Promise<RagStorageStats> {
  try {
    return await invoke<RagStorageStats>('rag_storage_stats', {});
  } catch (error) {
    throw new Error(toErrorMessage(error, '读取 RAG 存储统计失败'));
  }
}

export async function ragCompactStorage(): Promise<RagCompactStorageResult> {
  try {
    return await invoke<RagCompactStorageResult>('rag_compact_storage', {});
  } catch (error) {
    throw new Error(toErrorMessage(error, '整理 RAG 索引存储失败'));
  }
}

export async function ragRetrieveDocumentChunks(
  request: RagRetrieveRequest,
): Promise<RagRetrievalResult[]> {
  try {
    return await invoke<RagRetrievalResult[]>('rag_retrieve_document_chunks', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '本地 RAG 检索失败'));
  }
}

export async function ragRetrieveDocumentChunksWithDiagnostics(
  request: RagRetrieveRequest,
): Promise<RagRetrievalDiagnostics> {
  try {
    return await invoke<RagRetrievalDiagnostics>('rag_retrieve_document_chunks', {
      request: { ...request, includeDiagnostics: true },
    });
  } catch (error) {
    throw new Error(toErrorMessage(error, '本地 RAG 检索失败'));
  }
}

export interface RagChunkContextRequest {
  documentKey: string;
  sourceType: RagDocumentSourceType;
  chunkId: string;
  before?: number;
  after?: number;
}

export async function ragGetChunkContext(
  request: RagChunkContextRequest,
): Promise<RagChunkContextResponse> {
  try {
    return await invoke<RagChunkContextResponse>('rag_get_chunk_context', { request });
  } catch (error) {
    throw new Error(toErrorMessage(error, '读取本地 RAG 切片上下文失败'));
  }
}

export interface RagEmbeddingTestResult {
  ok: boolean;
  endpoint: string;
  model: string;
  dimensions: number;
  latencyMs: number;
}

export async function testRagEmbeddingEndpoint(
  options: RagEmbeddingOptions,
): Promise<RagEmbeddingTestResult> {
  try {
    return await invoke<RagEmbeddingTestResult>('rag_test_embedding', {
      request: {
        embedding: {
          ...options,
          baseUrl: normalizeBaseUrl(options.baseUrl) ?? options.baseUrl.trim(),
        },
      },
    });
  } catch (error) {
    throw new Error(toErrorMessage(error, 'Embedding 接口连接测试失败'));
  }
}

export type { RagEmbeddingOptions, RagRetrieveRequest };
