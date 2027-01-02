import type {
  DocumentChatCitation,
  PositionedMineruBlock,
  RagChunkContextBoundary,
  RagChunkContextResponse,
  RagRerankMode,
  RagRerankRequestConfig,
  RagRetrievalDiagnostics,
  RagRetrievalRangeFilter,
  RagRetrievalResult,
  RagStrongLexicalReason,
  ReaderQaScopeMode,
  ReaderSettings,
  WorkspaceItem,
} from '../types/reader';
import {
  buildQaRerankConfig,
  buildRagContextText,
  buildRagRetrievalQuery,
  buildReaderRagDocumentKey,
  filterRelevantRetrievals,
  mergeHybridSourceRetrievals,
  MINERU_RAG_EXTRACTOR_VERSION,
  prepareReaderRagDocument,
  type QaRerankPresetSlice,
  type QaRerankSettingsSlice,
  type RagRetrievalTraceMetadata,
  type ReaderRagPreparedDocument,
} from '../features/reader/readerRag';
import { canUseOriginal } from '../features/reader/readerAttachments';
import { ragIndexTaskKey, ragSourceRequest } from './ragSource';
import { textSignature } from '../features/reader/readerShared';
import {
  applyPerPaperDiversityQuota,
  dedupeCrossSourceByPage,
} from '../shared/ragQueryUtils.cjs';
export { buildQaRerankConfig, filterRelevantRetrievals, mergeHybridSourceRetrievals };
import type {
  LocalRagResolution,
  LocalRagResolutionFailed,
  LocalRagResolutionSkipped,
  LocalRagResolutionSuccess,
} from '../features/reader/readerQaContext';
import { summarizeRagIndexStatuses } from '../features/reader/readerQaContext';
import {
  buildRagEmbeddingModelKey,
  cancelActiveRagIndexing,
  cancelEmbeddingRequest,
  checkRagIndexSource,
  embedRagChunks,
  embedRagText,
  getActiveReadingPriorityHint,
  prioritizeChunksForEmbedding,
  ragAttachChunkVectors,
  ragFinalizeDocumentIndex,
  ragGetChunkContext,
  ragGetDocumentIndexStatus,
  ragIndexDocumentLexical,
  ragListIndexStatuses,
  ragListIndexedChunkIds,
  ragReportDocumentIndexFailure,
  ragRetrieveDocumentChunksWithDiagnostics,
  ragStampExtractorVersion,
  registerActiveRagIndexingController,
  setActiveReadingPriorityHint,
  type EmbeddingPriorityHint,
  type RagChunkContextRequest,
  type RagEmbeddingOptions,
} from './rag';
import {
  extractPdfTextPages,
  isDesktopBridgeAvailable,
  type PdfExtractTextPagesOptions,
  type PdfExtractTextPagesResult,
} from './desktop';
import {
  createEmbeddingAimdController,
  packEmbeddingBatches,
  resolveEmbeddingProviderProfile,
  runConcurrentEmbeddingBatches,
} from '../shared/embeddingConfig.cjs';
import {
  emitRagIndexStatusUpdated,
  type RagIndexStatusUpdatedDetail,
} from './ragIndexStatus.ts';
import { rebuildSourceStaged } from '../features/reader/ragStagedRebuild.ts';

export {
  cancelActiveRagIndexing,
  getActiveReadingPriorityHint,
  prioritizeChunksForEmbedding,
  setActiveReadingPriorityHint,
  type EmbeddingPriorityHint,
};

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

/**
 * 释放单篇或全部已预处理 RAG 文档缓存（关 Tab 或文档卸载时调用，及时回收超长书 15–25 MB 内存）。
 * 缺省参数时清空全部缓存；传入 paperId / documentKey / workspaceId（含或不含 `native-library:` / `rag-task:` 前缀）
 * 时精确驱逐该文档对应的所有版本条目，返回移除条目数。
 */
export function evictPreparedRagDocumentCache(documentKeyOrId?: string): number {
  const rawTarget = typeof documentKeyOrId === 'string' ? documentKeyOrId.trim() : '';
  if (!rawTarget) {
    const removed = preparedRagDocumentCache.size;
    preparedRagDocumentCache.clear();
    return removed;
  }

  const unwrappedTarget = ragSourceRequest({ documentKey: rawTarget }).documentKey.trim();
  const normalizedTarget = normalizeRagKey(unwrappedTarget);
  let removed = 0;

  for (const [cacheKey, prepared] of [...preparedRagDocumentCache.entries()]) {
    const keyDocPart = cacheKey.split('::')[0] ?? '';
    const unwrappedKeyDoc = ragSourceRequest({ documentKey: keyDocPart }).documentKey.trim();
    const normalizedKeyDoc = normalizeRagKey(unwrappedKeyDoc);
    const preparedDocKey = prepared.documentKey.trim();
    const normalizedPreparedDocKey = normalizeRagKey(preparedDocKey);

    if (
      keyDocPart === rawTarget
      || unwrappedKeyDoc === rawTarget
      || unwrappedKeyDoc === unwrappedTarget
      || normalizedKeyDoc === normalizedTarget
      || preparedDocKey === rawTarget
      || preparedDocKey === unwrappedTarget
      || normalizedPreparedDocKey === normalizedTarget
    ) {
      preparedRagDocumentCache.delete(cacheKey);
      removed += 1;
    }
  }

  return removed;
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
    documentKey: ragIndexTaskKey(documentKey, input.item),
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

export type LocalRagRetrievalMetadata = Partial<RagRetrievalTraceMetadata>;

export type LocalRagResolutionSuccessWithMeta = LocalRagResolutionSuccess & LocalRagRetrievalMetadata;

export type LocalRagResolutionSkippedWithMeta = LocalRagResolutionSkipped & LocalRagRetrievalMetadata;

export type LocalRagResolutionWithMeta =
  | LocalRagResolutionSuccessWithMeta
  | LocalRagResolutionSkippedWithMeta
  | LocalRagResolutionFailed;

const RERANK_MODE_PRIORITY: Record<RagRerankMode, number> = {
  'http-api': 4,
  'llm-listwise': 3,
  'rrf-fallback': 2,
  disabled: 1,
};

export function extractRangeFilterParams(
  rangeFilter?: RagRetrievalRangeFilter | null,
): RagRetrievalRangeFilter {
  if (!rangeFilter) return {};
  const params: RagRetrievalRangeFilter = {};
  if (typeof rangeFilter.pageStart === 'number' && Number.isFinite(rangeFilter.pageStart) && rangeFilter.pageStart >= 0) {
    params.pageStart = Math.floor(rangeFilter.pageStart);
  }
  if (typeof rangeFilter.pageEnd === 'number' && Number.isFinite(rangeFilter.pageEnd) && rangeFilter.pageEnd >= 0) {
    params.pageEnd = Math.floor(rangeFilter.pageEnd);
  }
  if (typeof rangeFilter.nodeId === 'string' && rangeFilter.nodeId.trim()) {
    params.nodeId = rangeFilter.nodeId.trim();
  }
  if (Array.isArray(rangeFilter.nodeIds)) {
    const cleaned = rangeFilter.nodeIds
      .map((id) => (typeof id === 'string' ? id.trim() : ''))
      .filter(Boolean);
    if (cleaned.length > 0) params.nodeIds = [...new Set(cleaned)];
  }
  if (Array.isArray(rangeFilter.sectionIds)) {
    const cleaned = rangeFilter.sectionIds.map((id) => id.trim()).filter(Boolean);
    if (cleaned.length > 0) params.sectionIds = [...new Set(cleaned)];
  }
  if (typeof rangeFilter.sectionPathPrefix === 'string' && rangeFilter.sectionPathPrefix.trim()) {
    params.sectionPathPrefix = rangeFilter.sectionPathPrefix.trim();
  }
  return params;
}

function aggregateRetrievalDiagnosticsMeta(
  diagnosticsList: ReadonlyArray<RagRetrievalDiagnostics>,
  results: ReadonlyArray<RagRetrievalResult>,
  contextCounts?: { xrefAddedCount?: number; autoMergedCount?: number },
): LocalRagRetrievalMetadata {
  const meta: LocalRagRetrievalMetadata = {};

  let sawStrongTrue = false;
  let sawStrongFalse = false;
  let strongReason: RagStrongLexicalReason | null | undefined;
  let bestRerankMode: RagRerankMode | null | undefined;
  let bestRerankPriority = -1;
  let rerankProvider: string | null | undefined;
  let rerankModel: string | null | undefined;
  let rerankFallbackReason: string | null | undefined;
  let rerankLatencyTotal = 0;
  let sawRerankLatency = false;
  let rerankCandidateTotal = 0;
  let sawRerankCandidates = false;
  let xrefDiagTotal = 0;
  let sawXrefDiag = false;
  let autoMergeDiagTotal = 0;
  let sawAutoMergeDiag = false;
  let sawRangeTrue = false;
  let sawRangeFalse = false;

  for (const diag of diagnosticsList) {
    if (diag.strongLexicalSignal === true) sawStrongTrue = true;
    else if (diag.strongLexicalSignal === false) sawStrongFalse = true;

    if (diag.strongLexicalReason === 'exact-signal') {
      strongReason = 'exact-signal';
    } else if (diag.strongLexicalReason === 'bm25-lead' && strongReason !== 'exact-signal') {
      strongReason = 'bm25-lead';
    } else if (diag.strongLexicalReason === null && strongReason === undefined) {
      strongReason = null;
    }

    if (diag.rerankMode) {
      const priority = RERANK_MODE_PRIORITY[diag.rerankMode] ?? 0;
      if (priority > bestRerankPriority) {
        bestRerankPriority = priority;
        bestRerankMode = diag.rerankMode;
        if (diag.rerankProvider !== undefined) rerankProvider = diag.rerankProvider;
        if (diag.rerankModel !== undefined) rerankModel = diag.rerankModel;
      }
    } else if (diag.rerankMode === null && bestRerankMode === undefined) {
      bestRerankMode = null;
    }

    if (typeof diag.rerankProvider === 'string' && diag.rerankProvider && !rerankProvider) {
      rerankProvider = diag.rerankProvider;
    } else if (diag.rerankProvider === null && rerankProvider === undefined) {
      rerankProvider = null;
    }
    if (typeof diag.rerankModel === 'string' && diag.rerankModel && !rerankModel) {
      rerankModel = diag.rerankModel;
    } else if (diag.rerankModel === null && rerankModel === undefined) {
      rerankModel = null;
    }

    if (typeof diag.rerankFallbackReason === 'string' && diag.rerankFallbackReason && !rerankFallbackReason) {
      rerankFallbackReason = diag.rerankFallbackReason;
    } else if (diag.rerankFallbackReason === null && rerankFallbackReason === undefined) {
      rerankFallbackReason = null;
    }

    if (typeof diag.rerankLatencyMs === 'number' && Number.isFinite(diag.rerankLatencyMs)) {
      rerankLatencyTotal += diag.rerankLatencyMs;
      sawRerankLatency = true;
    }
    if (typeof diag.rerankCandidateCount === 'number' && Number.isFinite(diag.rerankCandidateCount)) {
      rerankCandidateTotal += diag.rerankCandidateCount;
      sawRerankCandidates = true;
    }
    if (typeof diag.xrefAddedCount === 'number' && Number.isFinite(diag.xrefAddedCount)) {
      xrefDiagTotal += diag.xrefAddedCount;
      sawXrefDiag = true;
    }
    if (typeof diag.autoMergedCount === 'number' && Number.isFinite(diag.autoMergedCount)) {
      autoMergeDiagTotal += diag.autoMergedCount;
      sawAutoMergeDiag = true;
    }
    if (diag.rangeFiltered === true) sawRangeTrue = true;
    else if (diag.rangeFiltered === false) sawRangeFalse = true;
  }

  if (sawStrongTrue) meta.strongLexicalSignal = true;
  else if (sawStrongFalse) meta.strongLexicalSignal = false;
  if (strongReason !== undefined) meta.strongLexicalReason = strongReason;
  if (bestRerankMode !== undefined) meta.rerankMode = bestRerankMode;
  if (rerankProvider !== undefined) meta.rerankProvider = rerankProvider;
  if (rerankModel !== undefined) meta.rerankModel = rerankModel;
  if (rerankFallbackReason !== undefined) meta.rerankFallbackReason = rerankFallbackReason;
  if (sawRerankLatency) meta.rerankLatencyMs = rerankLatencyTotal;
  if (sawRerankCandidates) meta.rerankCandidateCount = rerankCandidateTotal;

  const resultXrefCount = results.filter((item) => item.xrefExpanded === true).length;
  const resultAutoMergeCount = results.filter((item) => item.autoMerged === true).length;
  if (sawXrefDiag) {
    meta.xrefAddedCount = Math.max(xrefDiagTotal, contextCounts?.xrefAddedCount ?? 0);
  } else if (contextCounts?.xrefAddedCount && contextCounts.xrefAddedCount > 0) {
    meta.xrefAddedCount = contextCounts.xrefAddedCount;
  } else if (resultXrefCount > 0) {
    meta.xrefAddedCount = resultXrefCount;
  }

  if (sawAutoMergeDiag) {
    meta.autoMergedCount = Math.max(autoMergeDiagTotal, contextCounts?.autoMergedCount ?? 0);
  } else if (contextCounts?.autoMergedCount && contextCounts.autoMergedCount > 0) {
    meta.autoMergedCount = contextCounts.autoMergedCount;
  } else if (resultAutoMergeCount > 0) {
    meta.autoMergedCount = resultAutoMergeCount;
  }

  if (sawRangeTrue) meta.rangeFiltered = true;
  else if (sawRangeFalse) meta.rangeFiltered = false;

  return meta;
}

function mergeLocalRagRetrievalMetadata(
  entries: ReadonlyArray<LocalRagRetrievalMetadata>,
): LocalRagRetrievalMetadata {
  const pseudoDiagnostics: RagRetrievalDiagnostics[] = entries.map((entry) => ({
    results: [],
    ftsStatus: 'searched',
    ftsHitCount: 0,
    ...entry,
  }));
  return aggregateRetrievalDiagnosticsMeta(pseudoDiagnostics, []);
}

function sortCandidatesPreservingRerankOrder(
  results: RagRetrievalResult[],
): RagRetrievalResult[] {
  const hasRerankOrder = results.some(
    (item) =>
      (typeof item.rerankRank === 'number' && Number.isFinite(item.rerankRank)) ||
      (typeof item.rerankScore === 'number' && Number.isFinite(item.rerankScore)),
  );
  if (!hasRerankOrder) {
    return [...results].sort((left, right) => left.score - right.score);
  }
  return [...results].sort((left, right) => {
    const leftHasRank = typeof left.rerankRank === 'number' && Number.isFinite(left.rerankRank);
    const rightHasRank = typeof right.rerankRank === 'number' && Number.isFinite(right.rerankRank);
    if (leftHasRank || rightHasRank) {
      if (leftHasRank && rightHasRank && left.rerankRank !== right.rerankRank) {
        return left.rerankRank! - right.rerankRank!;
      }
      if (leftHasRank !== rightHasRank) return leftHasRank ? -1 : 1;
    }
    const leftHasScore = typeof left.rerankScore === 'number' && Number.isFinite(left.rerankScore);
    const rightHasScore = typeof right.rerankScore === 'number' && Number.isFinite(right.rerankScore);
    if (leftHasScore || rightHasScore) {
      if (leftHasScore && rightHasScore && left.rerankScore !== right.rerankScore) {
        return right.rerankScore! - left.rerankScore!;
      }
      if (leftHasScore !== rightHasScore) return leftHasScore ? -1 : 1;
    }
    return left.score - right.score;
  });
}

export async function getLocalRagChunkContext(
  request: RagChunkContextRequest & { contextBoundary?: RagChunkContextBoundary },
): Promise<RagChunkContextResponse> {
  const { contextBoundary, ...rest } = request;
  return ragGetChunkContext({
    ...rest,
    boundary: rest.boundary ?? contextBoundary ?? 'section',
  });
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

const DEFAULT_STREAMING_PDF_BATCH_PAGES = 50;
let localRagEmbedRequestCounter = 0;

function nextLocalRagEmbedRequestId(
  documentKey: string,
  batchIndex: number,
  attempt: number,
): string {
  localRagEmbedRequestCounter += 1;
  return `rag-embed:${documentKey}:${batchIndex}:${attempt}:${Date.now()}:${localRagEmbedRequestCounter}`;
}

/**
 * Stream local PDF text from the main process in bounded page windows so
 * >64 MiB textbooks can be indexed without hitting the base64 IPC binary cap.
 */
export async function extractLocalPdfDocumentText(
  pdfPath: string,
  options?: {
    batchPages?: number;
    signal?: AbortSignal;
    extractPagesFn?: (
      path: string,
      opts?: PdfExtractTextPagesOptions,
    ) => Promise<PdfExtractTextPagesResult>;
    isDesktopBridgeAvailableFn?: () => boolean;
    fallbackExtractFn?: (path: string) => Promise<string>;
  },
): Promise<string> {
  const trimmedPath = pdfPath.trim();
  if (!trimmedPath) {
    return '';
  }

  const bridgeAvailable = options?.isDesktopBridgeAvailableFn
    ? options.isDesktopBridgeAvailableFn()
    : isDesktopBridgeAvailable();

  if (!bridgeAvailable) {
    if (options?.fallbackExtractFn) {
      return options.fallbackExtractFn(trimmedPath);
    }
    return '';
  }

  const extractFn = options?.extractPagesFn ?? extractPdfTextPages;
  const batchPages = Math.max(
    1,
    Math.min(200, Math.floor(options?.batchPages ?? DEFAULT_STREAMING_PDF_BATCH_PAGES)),
  );
  const formattedPages: string[] = [];
  let startPage = 1;

  while (true) {
    if (options?.signal?.aborted) {
      throw createRagAbortError();
    }
    const batch = await raceWithAbortSignal(
      extractFn(trimmedPath, { startPage, maxPages: batchPages }),
      options?.signal,
    );
    for (const page of batch.pages) {
      const cleaned = page.text.trim();
      if (cleaned) {
        formattedPages.push(`# Page ${page.pageNumber}\n${cleaned}`);
      }
    }
    if (!batch.hasMore || batch.endPage >= batch.pageCount || batch.pages.length === 0) {
      break;
    }
    const nextStart = Math.max(startPage + 1, batch.endPage + 1);
    if (nextStart > batch.pageCount) {
      break;
    }
    startPage = nextStart;
  }

  return formattedPages.join('\n\n');
}

function shouldSkipFailedStatus(cooldownUntil?: number | null) {
  return typeof cooldownUntil === 'number' && Number.isFinite(cooldownUntil) && cooldownUntil > Date.now();
}

export interface RagIndexStatusIncrementalDetail extends RagIndexStatusUpdatedDetail {
  paperId?: string;
  indexedChunks?: number;
  totalChunks?: number;
  embeddingModelKey?: string;
  sourceSignature?: string;
  extractorVersion?: string | null;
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
  /** 并发嵌入窗口（1..6，缺省 3；遇 429 由 AIMD 自动降至 1）。 */
  concurrency?: number;
  /** 单批最大估算 token 上限（缺省按 Provider 画像决定）。 */
  maxTokensPerBatch?: number;
  /** 当前阅读页（0-based）优先提示。 */
  priorityPageIndex?: number | null;
  /** 当前阅读章节 ID 优先提示。 */
  prioritySectionId?: string | null;
  /** 可选结构输入：PDF 书签、MinerU 标题/表格框、印刷目录、页数与文献类型。 */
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
  /** 可选逐批进度回调。 */
  onProgress?: (detail: RagIndexStatusUpdatedDetail) => void;
  /** 手动触发时传 true：绕过失败冷却与内存失败缓存，立即重试。 */
  force?: boolean;
  /**
   * 自动批处理使用：已有 ready 索引但签名不同（例如抽取器升级）时跳过，
   * 把重建留给打开文献或手动重建，避免一次扫描整库触发全量重嵌入。
   */
  skipIfSignatureMismatch?: boolean;
  signal?: AbortSignal;
}): Promise<RagIndexEnsureResult> {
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
      throw createRagAbortError();
    }
    externalSignal.addEventListener('abort', forwardExternalAbort, { once: true });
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

  const embeddingModelKey = buildRagEmbeddingModelKey(input.embedding);
  const extractorVersion = input.extractorVersion ?? null;
  const baseDocumentKey = ragSourceRequest({ documentKey: input.documentKey }).documentKey;
  const eventPaperId = normalizeRagKey(baseDocumentKey);

  const emitProgress = (detail: RagIndexStatusUpdatedDetail) => {
    const enrichedDetail: RagIndexStatusIncrementalDetail = {
      ...detail,
      paperId: eventPaperId,
      ...(detail.indexedChunkCount !== undefined ? { indexedChunks: detail.indexedChunkCount } : {}),
      ...(detail.totalChunkCount !== undefined ? { totalChunks: detail.totalChunkCount } : {}),
      embeddingModelKey,
      sourceSignature: input.sourceSignature,
      extractorVersion,
    };
    emitRagIndexStatusUpdated(enrichedDetail);
    input.onProgress?.(enrichedDetail);
  };

  try {
    if (effectiveSignal.aborted) {
      throw createRagAbortError();
    }
    const currentStatus = await raceWithAbortSignal(
      ragGetDocumentIndexStatus(input.documentKey, input.sourceType),
      effectiveSignal,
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
        concurrency: input.concurrency,
        maxTokensPerBatch: input.maxTokensPerBatch,
        priorityPageIndex: input.priorityPageIndex,
        prioritySectionId: input.prioritySectionId,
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
        signal: effectiveSignal,
        recordFailure: true,
      });

      if (rebuilt.outcome === 'excluded') {
        emitProgress({
          documentKey: input.documentKey,
          status: 'excluded',
          title: input.title,
          sourceType: input.sourceType,
        });
        return { outcome: 'excluded' };
      }

      if (rebuilt.outcome === 'failed') {
        emitProgress({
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
      emitProgress({
        documentKey: input.documentKey,
        status: 'ready',
        title: input.title,
        sourceType: input.sourceType,
        phase: 'ready',
        indexedChunkCount: input.chunks.length,
        totalChunkCount: input.chunks.length,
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

    if (effectiveSignal.aborted) {
      throw createRagAbortError();
    }

    try {
      const hasMatchingLexicalReady =
        currentStatus?.sourceSignature === input.sourceSignature &&
        currentStatus.embeddingModelKey === embeddingModelKey &&
        (currentStatus.status === 'pending' || currentStatus.status === 'failed') &&
        typeof currentStatus.lexicalReadyAt === 'number' &&
        currentStatus.lexicalReadyAt > 0;

      let lexicalReadyAt: number;
      let reusedCount = 0;
      let attachedChunkCount = 0;
      let pendingChunks: typeof input.chunks;

      if (hasMatchingLexicalReady) {
        // Phase 1 词法索引已落盘：直接查已挂向量分块集合，补齐剩余分块即可。
        const existingChunkIds = new Set(
          await raceWithAbortSignal(
            ragListIndexedChunkIds(input.documentKey, input.sourceType),
            effectiveSignal,
          ),
        );
        lexicalReadyAt = currentStatus.lexicalReadyAt ?? Date.now();
        reusedCount = existingChunkIds.size;
        attachedChunkCount = existingChunkIds.size;
        pendingChunks = input.chunks.filter((chunk) => !existingChunkIds.has(chunk.chunkId));
        emitProgress({
          documentKey: input.documentKey,
          status: 'pending',
          title: input.title,
          sourceType: input.sourceType,
          phase: 'lexical-ready',
          lexicalReadyAt,
          indexedChunkCount: attachedChunkCount,
          totalChunkCount: input.chunks.length,
          reusedChunkCount: reusedCount,
        });
      } else {
        // Phase 1：先写入 rag_chunks + FTS5 + lexical_ready_at（1-3 秒内立即可执行关键词检索），
        // 同时按 content_hash 复用已有向量，只把真正待嵌入的 pendingChunkIds 送入 Phase 2。
        const structureInputs = {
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
        };
        const lexicalResult = await raceWithAbortSignal(
          ragIndexDocumentLexical({
            documentKey: input.documentKey,
            title: input.title,
            sourceType: input.sourceType,
            sourceSignature: input.sourceSignature,
            embeddingModelKey,
            totalChunkCount: input.chunks.length,
            extractorVersion,
            generationId: input.sourceSignature,
            ...structureInputs,
            chunks: input.chunks.map((chunk) => ({
              ...chunk,
              textVersion: input.sourceSignature,
            })),
          }),
          effectiveSignal,
        );

        lexicalReadyAt = lexicalResult.lexicalReadyAt || Date.now();
        reusedCount = lexicalResult.reusedChunkIds.length;
        attachedChunkCount = Math.max(reusedCount, lexicalResult.indexedChunkCount);
        const pendingIdSet = new Set(lexicalResult.pendingChunkIds);
        pendingChunks = input.chunks.filter((chunk) => pendingIdSet.has(chunk.chunkId));

        emitProgress({
          documentKey: input.documentKey,
          status: 'pending',
          title: input.title,
          sourceType: input.sourceType,
          phase: 'lexical-ready',
          lexicalReadyAt,
          indexedChunkCount: attachedChunkCount,
          totalChunkCount: input.chunks.length,
          reusedChunkCount: reusedCount,
        });

        if (pendingChunks.length === 0) {
          if (lexicalResult.status !== 'ready') {
            await raceWithAbortSignal(
              ragFinalizeDocumentIndex({
                documentKey: input.documentKey,
                title: input.title,
                sourceType: input.sourceType,
                sourceSignature: input.sourceSignature,
                embeddingModelKey,
                totalChunkCount: input.chunks.length,
                extractorVersion,
                structurePolicy: 'reuse-if-current',
                ...(input.itemType !== undefined ? { itemType: input.itemType } : {}),
                ...(input.pageCount !== undefined ? { pageCount: input.pageCount } : {}),
                expectedChunkIds: input.chunks.map((chunk) => chunk.chunkId),
              }),
              effectiveSignal,
            );
          }
          clearCachedRagIndexFailure(
            input.documentKey,
            input.sourceType,
            input.sourceSignature,
            embeddingModelKey,
          );
          emitProgress({
            documentKey: input.documentKey,
            status: 'ready',
            title: input.title,
            sourceType: input.sourceType,
            phase: 'ready',
            lexicalReadyAt,
            indexedChunkCount: input.chunks.length,
            totalChunkCount: input.chunks.length,
            reusedChunkCount: reusedCount,
          });
          return { outcome: 'ready' };
        }
      }

      if (pendingChunks.length === 0) {
        await raceWithAbortSignal(
          ragFinalizeDocumentIndex({
            documentKey: input.documentKey,
            title: input.title,
            sourceType: input.sourceType,
            sourceSignature: input.sourceSignature,
            embeddingModelKey,
            totalChunkCount: input.chunks.length,
            extractorVersion,
            structurePolicy: 'reuse-if-current',
            ...(input.itemType !== undefined ? { itemType: input.itemType } : {}),
            ...(input.pageCount !== undefined ? { pageCount: input.pageCount } : {}),
            expectedChunkIds: input.chunks.map((chunk) => chunk.chunkId),
          }),
          effectiveSignal,
        );
        clearCachedRagIndexFailure(
          input.documentKey,
          input.sourceType,
          input.sourceSignature,
          embeddingModelKey,
        );
        emitProgress({
          documentKey: input.documentKey,
          status: 'ready',
          title: input.title,
          sourceType: input.sourceType,
          phase: 'ready',
          lexicalReadyAt,
          indexedChunkCount: input.chunks.length,
          totalChunkCount: input.chunks.length,
          reusedChunkCount: reusedCount,
        });
        return { outcome: 'ready' };
      }

      if (effectiveSignal.aborted) {
        throw createRagAbortError();
      }

      // Phase 2：当前阅读页/章节优先排序 + Provider 感知动态批打包 + AIMD 并发嵌入 + 逐批挂载向量。
      const activeHint = getActiveReadingPriorityHint(input.documentKey);
      const priorityHint: EmbeddingPriorityHint = {
        priorityPageIndex:
          input.priorityPageIndex !== undefined
            ? input.priorityPageIndex
            : activeHint?.priorityPageIndex,
        prioritySectionId:
          input.prioritySectionId !== undefined
            ? input.prioritySectionId
            : activeHint?.prioritySectionId,
      };
      const prioritizedPendingChunks = prioritizeChunksForEmbedding(pendingChunks, priorityHint);

      const providerProfile = resolveEmbeddingProviderProfile({
        baseUrl: input.embedding.baseUrl,
        model: input.embedding.model,
        batchSizeOverride: input.batchSize,
        concurrencyOverride: input.concurrency,
        maxTokensPerBatchOverride: input.maxTokensPerBatch,
      });
      const batches = packEmbeddingBatches(prioritizedPendingChunks, {
        maxItems: providerProfile.batchSize,
        maxTokensPerBatch: providerProfile.maxTokensPerBatch,
        getText: (chunk) => chunk.text,
      });
      const aimdController = createEmbeddingAimdController({
        initialConcurrency: providerProfile.concurrency,
        maxConcurrency: providerProfile.maxConcurrency,
      });

      await runConcurrentEmbeddingBatches({
        batches,
        aimdController,
        signal: effectiveSignal,
        runBatch: async (batch, batchIndex, { signal, attempt }) => {
          if (signal?.aborted) {
            throw createRagAbortError();
          }
          const requestId = nextLocalRagEmbedRequestId(input.documentKey, batchIndex, attempt);
          activeRequestIds.add(requestId);
          let indexedChunks;
          try {
            indexedChunks = await embedRagChunks(batch, input.embedding, {
              requestId,
              signal,
            });
          } finally {
            activeRequestIds.delete(requestId);
          }

          if (effectiveSignal.aborted) {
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

          let nextAttachedCount: number | null = null;
          if (contiguousReadyChunks.length > 0) {
            if (effectiveSignal.aborted) {
              throw createRagAbortError();
            }
            const attachResult = await raceWithAbortSignal(
              ragAttachChunkVectors({
                documentKey: input.documentKey,
                sourceType: input.sourceType,
                sourceSignature: input.sourceSignature,
                embeddingModelKey,
                totalChunkCount: input.chunks.length,
                deferDocumentVectorRebuild: true,
                chunks: contiguousReadyChunks.map((chunk) => ({
                  chunkId: chunk.chunkId,
                  embedding: chunk.embedding,
                })),
              }),
              effectiveSignal,
            );
            nextAttachedCount =
              typeof attachResult?.indexedChunkCount === 'number'
                ? attachResult.indexedChunkCount
                : null;
          }

          if (contiguousReadyChunks.length !== batch.length) {
            throw new Error(`Embedding service returned incomplete vectors for ${input.sourceType}`);
          }

          return {
            attachedLength: contiguousReadyChunks.length,
            reportedIndexedCount: nextAttachedCount,
          };
        },
        onBatchComplete: (batchSummary) => {
          attachedChunkCount =
            batchSummary.reportedIndexedCount !== null
              ? Math.max(attachedChunkCount, batchSummary.reportedIndexedCount)
              : Math.min(input.chunks.length, attachedChunkCount + batchSummary.attachedLength);

          emitProgress({
            documentKey: input.documentKey,
            status: 'pending',
            title: input.title,
            sourceType: input.sourceType,
            phase: 'embedding',
            lexicalReadyAt,
            indexedChunkCount: attachedChunkCount,
            totalChunkCount: input.chunks.length,
            reusedChunkCount: reusedCount,
          });
        },
      });

      if (effectiveSignal.aborted) {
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
          structurePolicy: 'reuse-if-current',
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
        }),
        effectiveSignal,
      );

      clearCachedRagIndexFailure(
        input.documentKey,
        input.sourceType,
        input.sourceSignature,
        embeddingModelKey,
      );
      emitProgress({
        documentKey: input.documentKey,
        status: 'ready',
        title: input.title,
        sourceType: input.sourceType,
        phase: 'ready',
        lexicalReadyAt,
        indexedChunkCount: input.chunks.length,
        totalChunkCount: input.chunks.length,
        reusedChunkCount: reusedCount,
      });
      return { outcome: 'ready' };
    } catch (error) {
      if (isRagAbortError(error, effectiveSignal) || isRagAbortError(error, externalSignal)) {
        cancelAllActiveRequests();
        rethrowRagAbortError(error);
      }

      const message = error instanceof Error ? error.message : String(error);

      if (isRagIndexExcludedMessage(message)) {
        emitProgress({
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

      emitProgress({
        documentKey: input.documentKey,
        status: 'failed',
        title: input.title,
        error: message,
        sourceType: input.sourceType,
        phase: 'failed',
      });
      return { outcome: 'failed', errorMessage: message };
    }
  } finally {
    unregisterController();
    effectiveSignal.removeEventListener('abort', cancelAllActiveRequests);
    externalSignal?.removeEventListener('abort', forwardExternalAbort);
  }
}

export async function resolveLocalRagContext(input: {
  item: WorkspaceItem;
  settings: Pick<
    ReaderSettings,
    'localRagEnabled' | 'localRagTopK' | 'ragSourceMode' | 'embeddingBatchSize'
  > & { ragEmbeddingConcurrency?: number };
  embedding: RagEmbeddingOptions;
  question: string;
  excerptText?: string | null;
  mineruBlocks: PositionedMineruBlock[];
  mineruDocumentText: string;
  pdfDocumentText: string;
  priorityPageIndex?: number | null;
  prioritySectionId?: string | null;
}): Promise<string> {
  const result = await resolveLocalRag(input);
  return result.kind === 'retrieved' ? result.documentText : '';
}

export interface ReadyLocalRagSourceProbe {
  ready: boolean;
  sources: Array<{
    sourceType: 'mineru-markdown' | 'pdf-text';
    sourceSignature: string;
    lexicalOnly: boolean;
    status: NonNullable<Awaited<ReturnType<typeof ragGetDocumentIndexStatus>>>;
  }>;
}

/**
 * 轻量探测单篇文献在 SQLite RAG 中是否已处于 `ready` / `lexical-ready` 可检索状态，
 * 用于侧边栏 QA 提问前快速判断，避免在索引已就绪时同步加载整本 `full.md` 或重跑 20,000 块分块。
 */
export async function probeLocalRagReadySources(input: {
  item: WorkspaceItem;
  settings: Pick<ReaderSettings, 'localRagEnabled' | 'ragSourceMode'>;
  embedding: RagEmbeddingOptions;
  signal?: AbortSignal;
  /** Lightweight hint indicating MinerU structured blocks are now present locally. */
  hasMineruBlocks?: boolean;
  /** Optional status reader override for deterministic unit testing. */
  getStatus?: typeof ragGetDocumentIndexStatus;
}): Promise<ReadyLocalRagSourceProbe> {
  if (
    !input.settings.localRagEnabled
    || input.settings.ragSourceMode === 'off'
    || input.item.ragEnabled === false
    || !canUseOriginal(input.item)
  ) {
    return { ready: false, sources: [] };
  }

  const sourceRevision = input.item.source === 'native-library' ? input.item.sourceRevision : undefined;
  const documentKey = buildReaderRagDocumentKey(input.item);
  const taskKey = ragIndexTaskKey(documentKey, { sourceRevision });
  const embeddingModelKey = buildRagEmbeddingModelKey(input.embedding);
  const sourceMode = input.settings.ragSourceMode as string;
  const readStatus = input.getStatus ?? ragGetDocumentIndexStatus;
  const candidateTypes: Array<'mineru-markdown' | 'pdf-text'> =
    sourceMode === 'mineru-markdown'
      ? ['mineru-markdown']
      : sourceMode === 'pdf-text'
        ? ['pdf-text']
        : ['mineru-markdown', 'pdf-text'];

  const statuses = await Promise.all(
    candidateTypes.map((sourceType) =>
      raceWithAbortSignal(readStatus(taskKey, sourceType), input.signal).catch(() => null),
    ),
  );

  const usable: ReadyLocalRagSourceProbe['sources'] = [];
  for (let index = 0; index < candidateTypes.length; index += 1) {
    const sourceType = candidateTypes[index];
    const status = statuses[index];
    if (!status || status.embeddingModelKey !== embeddingModelKey) {
      continue;
    }
    if (
      sourceType === 'mineru-markdown'
      && status.extractorVersion !== undefined
      && status.extractorVersion !== MINERU_RAG_EXTRACTOR_VERSION
    ) {
      // Stale extractor version on MinerU index: fall back to full path for stamping or staged rebuild.
      continue;
    }
    if (status.status === 'ready') {
      usable.push({ sourceType, sourceSignature: status.sourceSignature, lexicalOnly: false, status });
    } else if (
      status.status === 'pending'
      && typeof status.lexicalReadyAt === 'number'
      && status.lexicalReadyAt > 0
    ) {
      usable.push({ sourceType, sourceSignature: status.sourceSignature, lexicalOnly: true, status });
    }
  }

  if (sourceMode === 'mineru-preferred') {
    const mineru = usable.find((entry) => entry.sourceType === 'mineru-markdown');
    if (mineru) {
      return { ready: true, sources: [mineru] };
    }
    if (input.hasMineruBlocks === true) {
      // MinerU blocks exist locally; do not settle for pdf-text when mineru-markdown is missing or stale.
      return { ready: false, sources: [] };
    }
    return { ready: usable.length > 0, sources: usable };
  }

  if (sourceMode === 'hybrid') {
    const hasMineru = usable.some((entry) => entry.sourceType === 'mineru-markdown');
    const hasPdf = usable.some((entry) => entry.sourceType === 'pdf-text');
    const needsPdf = Boolean(input.item.localPdfPath?.trim());
    if (hasMineru && (hasPdf || !needsPdf)) {
      return { ready: true, sources: usable };
    }
    return { ready: false, sources: [] };
  }

  return { ready: usable.length > 0, sources: usable };
}

export async function resolveLocalRag(input: {
  item: WorkspaceItem;
  settings: Pick<
    ReaderSettings,
    'localRagEnabled' | 'localRagTopK' | 'ragSourceMode' | 'embeddingBatchSize'
  > & { ragEmbeddingConcurrency?: number } & QaRerankSettingsSlice;
  embedding: RagEmbeddingOptions;
  question: string;
  excerptText?: string | null;
  mineruBlocks: PositionedMineruBlock[];
  mineruDocumentText: string;
  pdfDocumentText: string;
  signal?: AbortSignal;
  /** 为 false 时不阻塞当前检索调用，未就绪的来源在后台异步调度索引。缺省为 true。 */
  syncIndexing?: boolean;
  /**
   * 为 true 时优先探测 SQLite RAG 索引就绪状态：已就绪时直接走 SQLite 检索并附带邻接上下文，
   * 完全跳过 `full.md` 加载、流式 PDF 文本提取与 20,000 块同步分块。
   */
  skipFullTextWhenReady?: boolean;
  /** 轻量标记本地已存在 MinerU 结构块，避免 mineru-preferred 模式下误停留在旧 pdf-text 索引。 */
  hasMineruBlocks?: boolean;
  /** 当前阅读页（0-based）优先提示，用于 Phase 2 优先向量化当前章节。 */
  priorityPageIndex?: number | null;
  /** 当前阅读章节 ID 优先提示。 */
  prioritySectionId?: string | null;
  /** 当前文献证据的 token 预算；未提供时不主动截取。 */
  tokenBudget?: number;
  /** 多文献合并时把引用编号整体后移，避免 [n] 冲突。 */
  citationIndexOffset?: number;
  /** 多文献范围在 Source 头部输出论文标题/作者/年份。 */
  includePaperHeader?: boolean;
  /** 预先计算好的查询向量或懒加载复用器（selected 范围跨多篇复用，避免重复远程嵌入）。 */
  precomputedQueryEmbedding?: number[];
  resolveQueryEmbedding?: (queryText: string) => Promise<number[]>;
  /** 可选范围过滤（页码范围 / 章节 ID / 章节路径前缀）。 */
  rangeFilter?: RagRetrievalRangeFilter | null;
  /** 可选重排配置；缺省时若 settings.rerankEnabled 开启则自动构造。 */
  rerank?: RagRerankRequestConfig | null;
  /** 可选重排 API Key（仅在未直接传入 rerank 时使用）。 */
  rerankApiKey?: string | null;
  /** 可选当前 QA 模型预设（仅在未直接传入 rerank 且开启 LLM 兜底时使用）。 */
  activeQaPreset?: QaRerankPresetSlice | null;
  /** 是否在重排后执行 1-hop 交叉引用扩展（默认 true）。 */
  enableXrefExpansion?: boolean;
  /** 是否在重排后执行同子节有界 Auto-Merge（默认 true）。 */
  enableAutoMerge?: boolean;
  /** 邻接上下文扩展边界策略（默认 section）。 */
  contextBoundary?: RagChunkContextBoundary;
}): Promise<LocalRagResolutionWithMeta> {
  if (input.signal?.aborted) {
    const error = new Error('RAG resolution aborted');
    error.name = 'AbortError';
    throw error;
  }

  if (input.item.ragEnabled === false || !canUseOriginal(input.item)) {
    return { kind: 'excluded' };
  }

  if (!input.settings.localRagEnabled || input.settings.ragSourceMode === 'off') {
    return {
      kind: 'disabled',
    };
  }

  const sourceRevision = input.item.source === 'native-library' ? input.item.sourceRevision : undefined;
  const documentKey = buildReaderRagDocumentKey(input.item);
  const taskKey = ragIndexTaskKey(documentKey, { sourceRevision });
  const checkSource = async () => {
    if (sourceRevision === undefined) return true;
    try {
      await checkRagIndexSource({ documentKey, sourceType: 'pdf-text', sourceRevision });
      return true;
    } catch (error) {
      if (isRagAbortError(error, input.signal)) throw error;
      if (error instanceof Error && /rag_source_|rag_index_excluded/.test(error.message)) return false;
      throw error;
    }
  };
  try {
    if (!(await checkSource())) return { kind: 'excluded' };
  } catch (error) {
    if (isRagAbortError(error, input.signal)) throw error;
    return { kind: 'failed', errorMessage: error instanceof Error ? error.message : String(error) };
  }

  if (input.skipFullTextWhenReady) {
    const embeddingModelKey = buildRagEmbeddingModelKey(input.embedding);
    const probe = await probeLocalRagReadySources({
      item: input.item,
      settings: input.settings,
      embedding: input.embedding,
      signal: input.signal,
      hasMineruBlocks: input.hasMineruBlocks ?? input.mineruBlocks.length > 0,
    });
    if (probe.ready && probe.sources.length > 0) {
      const statusSummary = summarizeRagIndexStatuses(probe.sources.map((entry) => entry.status));
      const hasVectorReadySource = probe.sources.some((entry) => !entry.lexicalOnly);
      const hasLexicalOnlySource = probe.sources.some((entry) => entry.lexicalOnly);
      let queryEmbedding: number[] = [];
      const queryText = buildRagRetrievalQuery(input.question, input.excerptText);

      if (hasVectorReadySource) {
        if (Array.isArray(input.precomputedQueryEmbedding) && input.precomputedQueryEmbedding.length > 0) {
          queryEmbedding = input.precomputedQueryEmbedding;
        } else {
          try {
            if (!(await checkSource())) return { kind: 'excluded' };
            queryEmbedding = input.resolveQueryEmbedding
              ? await input.resolveQueryEmbedding(queryText)
              : await embedRagText(queryText, input.embedding, { signal: input.signal });
          } catch (error) {
            if (isRagAbortError(error, input.signal)) {
              throw error;
            }
            return {
              kind: 'failed',
              errorMessage: error instanceof Error ? error.message : String(error),
            };
          }
        }

        if (queryEmbedding.length === 0 && !hasLexicalOnlySource) {
          return {
            kind: 'empty',
            indexedChunkCount: statusSummary.indexedChunkCount,
            totalChunkCount: statusSummary.totalChunkCount,
          };
        }
      }

      const rangeParams = extractRangeFilterParams(input.rangeFilter);
      const effectiveRerank =
        input.rerank !== undefined
          ? input.rerank
          : buildQaRerankConfig(input.settings, input.rerankApiKey, input.activeQaPreset);
      const enableXrefExpansion = input.enableXrefExpansion ?? true;
      const enableAutoMerge = input.enableAutoMerge ?? true;
      const contextBoundary: RagChunkContextBoundary = input.contextBoundary ?? 'section';

      let retrievals: RagRetrievalDiagnostics[];
      try {
        retrievals = await Promise.all(
          probe.sources.map((entry) =>
            ragRetrieveDocumentChunksWithDiagnostics({
              documentKey,
              ...(sourceRevision !== undefined ? { sourceRevision } : {}),
              sourceType: entry.sourceType,
              embeddingModelKey,
              sourceSignature: entry.sourceSignature,
              queryEmbedding: entry.lexicalOnly ? [] : queryEmbedding,
              queryText,
              topK: input.settings.localRagTopK,
              includeNeighborSnippets: true,
              ...rangeParams,
              ...(effectiveRerank ? { rerank: effectiveRerank } : {}),
              enableXrefExpansion,
              enableAutoMerge,
            }),
          ),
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
        partialSources: false,
      };
      const merged = mergeHybridSourceRetrievals(
        retrievals.map((retrieval, index) => ({
          sourceType: probe.sources[index]?.sourceType ?? 'mineru-markdown',
          ftsHitCount: retrieval.ftsHitCount,
          results: retrieval.results.map(preserveRetrievalSectionMetadata),
        })),
        input.settings.localRagTopK,
      );
      const baseRetrievalMeta = aggregateRetrievalDiagnosticsMeta(retrievals, merged);

      if (merged.length === 0) {
        return {
          kind: 'empty',
          indexedChunkCount: statusSummary.indexedChunkCount,
          totalChunkCount: statusSummary.totalChunkCount,
          ...diagnostics,
          ...baseRetrievalMeta,
        };
      }

      const contextDocument = buildRagContextText({
        results: merged,
        topK: input.settings.localRagTopK,
        mineruBlocks: input.mineruBlocks,
        preparedSources: [],
        documentKey,
        paperId: input.item.itemKey,
        paperTitle: input.item.title,
        paperAuthors: input.item.creators || undefined,
        paperYear: input.item.year || undefined,
        includePaperHeader: input.includePaperHeader,
        citationIndexOffset: input.citationIndexOffset,
        question: input.question,
        tokenBudget: input.tokenBudget,
        contextBoundary,
      });

      if (!contextDocument.documentText.trim()) {
        return {
          kind: 'empty',
          indexedChunkCount: statusSummary.indexedChunkCount,
          totalChunkCount: statusSummary.totalChunkCount,
          ...diagnostics,
          ...baseRetrievalMeta,
        };
      }

      const retrievalMeta = aggregateRetrievalDiagnosticsMeta(retrievals, contextDocument.retrievals, {
        xrefAddedCount: contextDocument.xrefAddedCount,
        autoMergedCount: contextDocument.autoMergedCount,
      });

      return {
        kind: 'retrieved',
        documentText: contextDocument.documentText,
        retrievedChunkCount: contextDocument.sectionCount,
        citations: contextDocument.citations,
        retrievals: contextDocument.retrievals,
        budgetSkippedCount: contextDocument.budgetSkippedCount,
        indexedChunkCount: statusSummary.indexedChunkCount,
        totalChunkCount: statusSummary.totalChunkCount,
        ...diagnostics,
        ...retrievalMeta,
      };
    }

    if (!input.mineruDocumentText.trim() && !input.pdfDocumentText.trim()) {
      return { kind: 'no-sources' };
    }
  }

  let effectivePdfDocumentText = input.pdfDocumentText;
  const wantsStreamingPdfText =
    !effectivePdfDocumentText.trim() &&
    Boolean(input.item.localPdfPath?.trim()) &&
    isDesktopBridgeAvailable() &&
    (input.settings.ragSourceMode === 'pdf-text' ||
      input.settings.ragSourceMode === 'hybrid' ||
      (input.settings.ragSourceMode === 'mineru-preferred' &&
        !input.mineruDocumentText.trim() &&
        input.mineruBlocks.length === 0));

  if (wantsStreamingPdfText && input.item.localPdfPath) {
    try {
      effectivePdfDocumentText = await extractLocalPdfDocumentText(input.item.localPdfPath, {
        signal: input.signal,
      });
    } catch (error) {
      if (isRagAbortError(error, input.signal)) {
        throw error;
      }
      // Best-effort fallback: if main-process streaming extraction is unavailable,
      // proceed with whatever text was already provided.
    }
  }

  const preparedDocument = getCachedPreparedRagDocument({
    item: input.item,
    settings: input.settings,
    mineruBlocks: input.mineruBlocks,
    mineruDocumentText: input.mineruDocumentText,
    pdfDocumentText: effectivePdfDocumentText,
  });

  if (preparedDocument.sources.length === 0) {
    return {
      kind: 'no-sources',
    };
  }

  const embeddingModelKey = buildRagEmbeddingModelKey(input.embedding);
  const concurrency = input.settings.ragEmbeddingConcurrency;

  const isLexicalReadyPending = (
    status: Awaited<ReturnType<typeof ragGetDocumentIndexStatus>>,
    sourceSignature: string,
  ) =>
    Boolean(
      status &&
        status.status === 'pending' &&
        typeof status.lexicalReadyAt === 'number' &&
        status.lexicalReadyAt > 0 &&
        status.sourceSignature === sourceSignature &&
        status.embeddingModelKey === embeddingModelKey,
    );

  try {
    const batchSize = Math.max(1, input.settings.embeddingBatchSize || 24);
    const initialStatuses = await Promise.all(
      preparedDocument.sources.map((source) =>
        ragGetDocumentIndexStatus(taskKey, source.sourceType),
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
      const source = preparedDocument.sources[index];
      const status = initialStatuses[index];
      if (!status || status.embeddingModelKey !== embeddingModelKey) {
        return false;
      }
      if (status.status === 'ready') {
        return true;
      }
      // Phase 1 词法索引已就绪：不阻塞等待 Phase 2 向量回填，立即可走 FTS/精确检索。
      return isLexicalReadyPending(status, source.sourceSignature);
    };

    for (let index = 0; index < preparedDocument.sources.length; index += 1) {
      const source = preparedDocument.sources[index];
      const embedding = sourceRevision === undefined ? input.embedding : {
        ...input.embedding,
        indexSource: { documentKey, sourceType: source.sourceType, sourceRevision },
      };

      if (hasUsableIndex(index)) {
        if (
          initialStatuses[index]?.status === 'ready' &&
          source.sourceType === 'mineru-markdown' &&
          initialStatuses[index]?.sourceSignature === source.sourceSignature &&
          (initialStatuses[index]?.extractorVersion ?? null) !== source.extractorVersion
        ) {
          // 内容签名一致，只是旧数据没有版本号：补写即可，不重建。
          void ragStampExtractorVersion({
            documentKey: taskKey,
            sourceType: source.sourceType,
            extractorVersion: source.extractorVersion ?? null,
          }).catch(() => {
            // 版本号补写失败只影响角标，不阻塞回答。
          });
        }

        if (needsBackgroundRebuild(index)) {
          void rebuildSourceStaged({
            documentKey: taskKey,
            title: preparedDocument.title,
            sourceType: source.sourceType,
            sourceSignature: source.sourceSignature,
            extractorVersion: source.extractorVersion ?? null,
            chunks: source.chunks,
            embedding,
            batchSize,
            concurrency,
            priorityPageIndex: input.priorityPageIndex,
            prioritySectionId: input.prioritySectionId,
            recordFailure: true,
          }).catch((err) => {
            console.warn('[paperquay] Background RAG rebuild failed:', err);
          });
        }
        continue;
      }

      if (input.syncIndexing === false) {
        void ensurePreparedSourceIndexed({
          documentKey: taskKey,
          title: preparedDocument.title,
          sourceType: source.sourceType,
          sourceSignature: source.sourceSignature,
          extractorVersion: source.extractorVersion ?? null,
          chunks: source.chunks,
          embedding,
          batchSize,
          concurrency,
          priorityPageIndex: input.priorityPageIndex,
          prioritySectionId: input.prioritySectionId,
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
        documentKey: taskKey,
        title: preparedDocument.title,
        sourceType: source.sourceType,
        sourceSignature: source.sourceSignature,
        extractorVersion: source.extractorVersion ?? null,
        chunks: source.chunks,
        embedding,
        batchSize,
        concurrency,
        priorityPageIndex: input.priorityPageIndex,
        prioritySectionId: input.prioritySectionId,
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
      ragGetDocumentIndexStatus(taskKey, source.sourceType),
    ),
  );
  const statusSummary = summarizeRagIndexStatuses(statuses);
  let usingPreviousIndex = false;
  const readySources: typeof preparedDocument.sources = [];
  const lexicalOnlySourceTypes = new Set<string>();

  preparedDocument.sources.forEach((source, index) => {
    const status = statuses[index];

    if (!status || status.embeddingModelKey !== embeddingModelKey) {
      return;
    }

    if (status.status === 'ready') {
      // 签名不一致说明后台重建尚未完成：旧索引仍完整可检索，本轮先用它回答。
      if (status.sourceSignature !== source.sourceSignature) {
        usingPreviousIndex = true;
      }
      readySources.push(source);
      return;
    }

    if (isLexicalReadyPending(status, source.sourceSignature)) {
      lexicalOnlySourceTypes.add(source.sourceType);
      readySources.push(source);
    }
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

  const hasVectorReadySource = readySources.some(
    (source) => !lexicalOnlySourceTypes.has(source.sourceType),
  );
  const hasLexicalOnlySource = lexicalOnlySourceTypes.size > 0;

  let queryEmbedding: number[] = [];
  const queryText = buildRagRetrievalQuery(input.question, input.excerptText);

  if (hasVectorReadySource) {
    if (Array.isArray(input.precomputedQueryEmbedding) && input.precomputedQueryEmbedding.length > 0) {
      queryEmbedding = input.precomputedQueryEmbedding;
    } else {
      try {
        if (!(await checkSource())) return { kind: 'excluded' };
        queryEmbedding = input.resolveQueryEmbedding
          ? await input.resolveQueryEmbedding(queryText)
          : await embedRagText(queryText, input.embedding, { signal: input.signal });
      } catch (error) {
        if (isRagAbortError(error, input.signal)) {
          throw error;
        }
        return {
          kind: 'failed',
          errorMessage: error instanceof Error ? error.message : String(error),
        };
      }
    }

    if (queryEmbedding.length === 0 && !hasLexicalOnlySource) {
      return {
        kind: 'empty',
        indexedChunkCount: statusSummary.indexedChunkCount,
        totalChunkCount: statusSummary.totalChunkCount,
      };
    }
  }

  const rangeParams = extractRangeFilterParams(input.rangeFilter);
  const effectiveRerank =
    input.rerank !== undefined
      ? input.rerank
      : buildQaRerankConfig(input.settings, input.rerankApiKey, input.activeQaPreset);
  const enableXrefExpansion = input.enableXrefExpansion ?? true;
  const enableAutoMerge = input.enableAutoMerge ?? true;
  const contextBoundary: RagChunkContextBoundary = input.contextBoundary ?? 'section';

  let retrievals: RagRetrievalDiagnostics[];

  try {
    retrievals = await Promise.all(
      readySources.map((source) => {
        // 后台重建未完成时，库里仍是旧签名；检索必须按已存签名过滤。
        const storedSignature =
          statuses[preparedDocument.sources.indexOf(source)]?.sourceSignature ??
          source.sourceSignature;
        const isLexicalOnly = lexicalOnlySourceTypes.has(source.sourceType);

        return ragRetrieveDocumentChunksWithDiagnostics({
          documentKey: preparedDocument.documentKey,
          ...(sourceRevision !== undefined ? { sourceRevision } : {}),
          sourceType: source.sourceType,
          embeddingModelKey,
          sourceSignature: storedSignature,
          queryEmbedding: isLexicalOnly ? [] : queryEmbedding,
          queryText,
          topK: input.settings.localRagTopK,
          ...rangeParams,
          ...(effectiveRerank ? { rerank: effectiveRerank } : {}),
          enableXrefExpansion,
          enableAutoMerge,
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
  const baseRetrievalMeta = aggregateRetrievalDiagnosticsMeta(retrievals, merged);

  if (merged.length === 0) {
    return {
      kind: 'empty',
      indexedChunkCount: statusSummary.indexedChunkCount,
      totalChunkCount: statusSummary.totalChunkCount,
      ...diagnostics,
      ...baseRetrievalMeta,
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
    contextBoundary,
  });

  if (!contextDocument.documentText.trim()) {
    return {
      kind: 'empty',
      indexedChunkCount: statusSummary.indexedChunkCount,
      totalChunkCount: statusSummary.totalChunkCount,
      ...diagnostics,
      ...baseRetrievalMeta,
    };
  }

  const retrievalMeta = aggregateRetrievalDiagnosticsMeta(retrievals, contextDocument.retrievals, {
    xrefAddedCount: contextDocument.xrefAddedCount,
    autoMergedCount: contextDocument.autoMergedCount,
  });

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
    ...retrievalMeta,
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
  resolution: LocalRagResolutionWithMeta;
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
  retrieved: Array<{ item: WorkspaceItem; resolution: LocalRagResolutionSuccessWithMeta }>,
): { resolution: LocalRagResolutionSuccessWithMeta; skippedDocuments: ScopedRagSkippedDocument[] } {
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
  const embeddedPapers: Array<{ resolution: LocalRagResolutionSuccessWithMeta }> = [];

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

  const mergedMeta = mergeLocalRagRetrievalMetadata(
    embeddedPapers.map((entry) => entry.resolution),
  );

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
      ...mergedMeta,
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
  > & QaRerankSettingsSlice;
  embedding: RagEmbeddingOptions;
  question: string;
  excerptText?: string | null;
  tokenBudget?: number;
  signal?: AbortSignal;
  rangeFilter?: RagRetrievalRangeFilter | null;
  rerank?: RagRerankRequestConfig | null;
  rerankApiKey?: string | null;
  activeQaPreset?: QaRerankPresetSlice | null;
  enableXrefExpansion?: boolean;
  enableAutoMerge?: boolean;
  contextBoundary?: RagChunkContextBoundary;
}): Promise<ScopedLocalRagResult> {
  if (!input.settings.localRagEnabled || input.settings.ragSourceMode === 'off') {
    return { resolution: { kind: 'disabled' }, skippedDocuments: [], consideredPaperIds: [] };
  }

  const rangeParams = extractRangeFilterParams(input.rangeFilter);
  const effectiveRerank =
    input.rerank !== undefined
      ? input.rerank
      : buildQaRerankConfig(input.settings, input.rerankApiKey, input.activeQaPreset);
  const enableXrefExpansion = input.enableXrefExpansion ?? true;
  const enableAutoMerge = input.enableAutoMerge ?? true;
  const contextBoundary: RagChunkContextBoundary = input.contextBoundary ?? 'section';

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
      rangeFilter: input.rangeFilter,
      rerank: effectiveRerank,
      enableXrefExpansion,
      enableAutoMerge,
      contextBoundary,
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
    const retrieved: Array<{ item: WorkspaceItem; resolution: LocalRagResolutionSuccessWithMeta }> = [];
    const skippedDocuments: ScopedRagSkippedDocument[] = [];
    let citationOffset = 0;

    // 循环外懒缓存一次查询向量并在全部所选文献间复用：
    // 既消除 N 篇重复远程嵌入，又避免无可用来源时提前发起无效嵌入请求。
    let sharedQueryEmbeddingPromise: Promise<number[]> | null = null;
    const resolveSharedQueryEmbedding = (queryText: string) => {
      if (!sharedQueryEmbeddingPromise) {
        sharedQueryEmbeddingPromise = embedRagText(queryText, input.embedding, { signal: input.signal });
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
        skipFullTextWhenReady:
          !document.mineruDocumentText.trim() && !document.pdfDocumentText.trim(),
        signal: input.signal,
        tokenBudget: perDocumentBudget,
        citationIndexOffset: citationOffset,
        includePaperHeader: true,
        resolveQueryEmbedding: resolveSharedQueryEmbedding,
        rangeFilter: input.rangeFilter,
        rerank: effectiveRerank,
        enableXrefExpansion,
        enableAutoMerge,
        contextBoundary,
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
    if (item.ragEnabled === false || !canUseOriginal(item)) {
      excluded.add(normalizeRagKey(item.itemKey));
      excluded.add(item.itemKey);
    }
  }
  const allExcluded = input.libraryItems.every((item) => item.ragEnabled === false || !canUseOriginal(item));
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
    ...rangeParams,
    ...(effectiveRerank ? { rerank: effectiveRerank } : {}),
    enableXrefExpansion,
    enableAutoMerge,
  });
  const normalizedRows = diagnostics.results.map(preserveRetrievalSectionMetadata);
  const primaryRows = normalizedRows.filter((row) => !row.xrefExpanded);
  const xrefRows = normalizedRows.filter((row) => row.xrefExpanded === true);
  const dedupedCandidates = dedupeCrossSourceByPage(
    sortCandidatesPreservingRerankOrder(primaryRows),
  );
  const relevant = filterRelevantRetrievals(
    dedupedCandidates,
    candidateTopK,
    { isRrfScored: diagnostics.ftsHitCount > 0 },
  );
  // 统一跨源同页去重（mineru-markdown 优先）与单篇多样性配额，同时无损保留 1-hop xref 证据。
  const primaryMerged = applyPerPaperDiversityQuota(relevant, input.settings.localRagTopK);
  const primaryKeys = new Set<string>();
  for (const item of primaryMerged) {
    primaryKeys.add(`${item.documentKey ?? ''}::${item.sourceType}::${item.chunkId}`);
    if (Array.isArray(item.mergedChunkIds)) {
      for (const mergedId of item.mergedChunkIds) {
        primaryKeys.add(`${item.documentKey ?? ''}::${item.sourceType}::${mergedId}`);
      }
    }
  }
  const keptXrefs: RagRetrievalResult[] = [];
  for (const item of xrefRows) {
    const key = `${item.documentKey ?? ''}::${item.sourceType}::${item.chunkId}`;
    if (primaryKeys.has(key)) continue;
    primaryKeys.add(key);
    keptXrefs.push(item);
    if (keptXrefs.length >= 4) break;
  }
  const merged = [...primaryMerged, ...keptXrefs];
  const baseLibraryMeta = aggregateRetrievalDiagnosticsMeta([diagnostics], merged);

  if (merged.length === 0) {
    return {
      resolution: {
        kind: 'empty',
        ftsStatuses: [diagnostics.ftsStatus],
        ftsHitCount: diagnostics.ftsHitCount,
        ...baseLibraryMeta,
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
    results: [...interleaveByDocumentKey(primaryMerged), ...keptXrefs],
    topK: input.settings.localRagTopK,
    mineruBlocks: [],
    preparedSources: [],
    includePaperHeader: true,
    question: input.question,
    contextBoundary,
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
        ...baseLibraryMeta,
      },
      skippedDocuments: [],
      consideredPaperIds: readyKeys,
    };
  }

  const libraryMeta = aggregateRetrievalDiagnosticsMeta([diagnostics], contextDocument.retrievals, {
    xrefAddedCount: contextDocument.xrefAddedCount,
    autoMergedCount: contextDocument.autoMergedCount,
  });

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
      ...libraryMeta,
    },
    skippedDocuments: [],
    consideredPaperIds: readyKeys,
  };
}
