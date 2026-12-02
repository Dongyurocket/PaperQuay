import type {
  DocumentChatCitation,
  DocumentChatQaContext,
  DocumentChatQaContextOrigin,
  DocumentChatQaContextState,
  RagDocumentIndexStatus,
  RagRetrievalResult,
  RagFtsStatus,
  ReaderQaScopeMode,
} from '../../types/reader';

export interface QaRequestContextResolution {
  blocks: {
    blockId: string;
    blockType: string;
    pageIndex: number;
    text: string;
  }[];
  documentText: string;
  qaContext: DocumentChatQaContext;
  citations: DocumentChatCitation[];
}

export interface LocalRagResolutionSuccess {
  kind: 'retrieved';
  documentText: string;
  retrievedChunkCount: number;
  citations: DocumentChatCitation[];
  retrievals: RagRetrievalResult[];
  /** 证据段因预算被截去的数量。 */
  budgetSkippedCount?: number;
  indexedChunkCount?: number;
  totalChunkCount?: number;
  ftsStatuses?: RagFtsStatus[];
  ftsHitCount?: number;
  partialSources?: boolean;
  /** 本轮使用旧版索引回答，后台正在按新分块重建。 */
  usingPreviousIndex?: boolean;
}

export interface LocalRagResolutionSkipped {
  kind:
    | 'disabled'
    | 'missing-embedding-config'
    | 'no-sources'
    | 'indexing'
    | 'empty'
    | 'excluded';
  indexedChunkCount?: number;
  totalChunkCount?: number;
  errorMessage?: string | null;
  ftsStatuses?: RagFtsStatus[];
  ftsHitCount?: number;
  partialSources?: boolean;
}

export interface LocalRagResolutionFailed {
  kind: 'failed';
  errorMessage: string;
}

export type LocalRagResolution =
  | LocalRagResolutionSuccess
  | LocalRagResolutionSkipped
  | LocalRagResolutionFailed;

export type QaContextBadgeTone = 'success' | 'warning' | 'neutral';

type LocaleTextPicker = (zh: string, en: string) => string;

function toQaContextState(kind: LocalRagResolution['kind']): DocumentChatQaContextState {
  switch (kind) {
    case 'retrieved':
      return 'retrieved';
    case 'disabled':
      return 'disabled';
    case 'missing-embedding-config':
      return 'missing-embedding-config';
    case 'no-sources':
      return 'no-sources';
    case 'indexing':
      return 'indexing';
    case 'empty':
      return 'empty';
    case 'failed':
      return 'failed';
    case 'excluded':
      return 'excluded';
  }
}

export function buildQaContext(options: {
  origin: DocumentChatQaContextOrigin;
  rag?: LocalRagResolution | null;
  skippedPaperTitles?: string[];
  scopeMode?: ReaderQaScopeMode;
  rewrittenQuery?: string;
}): DocumentChatQaContext {
  const trimmedRewritten = options.rewrittenQuery?.trim() || undefined;
  if (!options.rag) {
    return {
      origin: options.origin,
      retrievalState: 'disabled',
      ...(options.scopeMode ? { scopeMode: options.scopeMode } : {}),
      ...(trimmedRewritten ? { rewrittenQuery: trimmedRewritten } : {}),
    };
  }

  return {
    origin: options.origin,
    retrievalState: toQaContextState(options.rag.kind),
    ...(options.scopeMode ? { scopeMode: options.scopeMode } : {}),
    ...(trimmedRewritten ? { rewrittenQuery: trimmedRewritten } : {}),
    retrievedChunkCount:
      options.rag.kind === 'retrieved' ? options.rag.retrievedChunkCount : undefined,
    indexedChunkCount:
      options.rag.kind === 'retrieved' || options.rag.kind === 'indexing'
        ? options.rag.indexedChunkCount
        : undefined,
    totalChunkCount:
      options.rag.kind === 'retrieved' || options.rag.kind === 'indexing'
        ? options.rag.totalChunkCount
        : undefined,
    errorMessage:
      options.rag.kind === 'failed' || options.rag.kind === 'indexing'
        ? options.rag.errorMessage ?? null
        : undefined,
    ftsStatuses: 'ftsStatuses' in options.rag ? options.rag.ftsStatuses : undefined,
    ftsHitCount: 'ftsHitCount' in options.rag ? options.rag.ftsHitCount : undefined,
    partialSources: 'partialSources' in options.rag ? options.rag.partialSources : undefined,
    usingPreviousIndex:
      options.rag.kind === 'retrieved' ? options.rag.usingPreviousIndex : undefined,
    budgetSkippedCount: options.rag.kind === 'retrieved' ? options.rag.budgetSkippedCount : undefined,
    skippedPaperTitles: options.skippedPaperTitles?.length ? options.skippedPaperTitles : undefined,
  };
}

export function summarizeRagIndexStatuses(
  statuses: Array<RagDocumentIndexStatus | null>,
): Pick<LocalRagResolutionSkipped, 'indexedChunkCount' | 'totalChunkCount' | 'errorMessage'> {
  const validStatuses = statuses.filter(Boolean) as RagDocumentIndexStatus[];

  if (validStatuses.length === 0) {
    return {};
  }

  const indexedChunkCount = validStatuses.reduce(
    (count, status) => count + Math.max(0, status.indexedChunkCount),
    0,
  );
  const totalChunkCount = validStatuses.reduce(
    (count, status) => count + Math.max(0, status.totalChunkCount),
    0,
  );
  const failedStatus = validStatuses.find((status) => status.lastError?.trim());

  return {
    indexedChunkCount,
    totalChunkCount,
    errorMessage: failedStatus?.lastError ?? null,
  };
}

function formatOriginLabel(origin: DocumentChatQaContextOrigin, l: LocaleTextPicker): string {
  switch (origin) {
    case 'local-rag':
      return 'RAG';
    case 'pdf-text':
      return l('PDF 全文', 'PDF text');
    case 'mineru-markdown':
      return l('MinerU 全文', 'MinerU Markdown');
  }
}

function hasRetrievedChunks(context: DocumentChatQaContext): boolean {
  return typeof context.retrievedChunkCount === 'number' && context.retrievedChunkCount > 0;
}

function formatIndexedProgress(
  context: DocumentChatQaContext,
  l: LocaleTextPicker,
): string {
  if (
    typeof context.indexedChunkCount !== 'number' ||
    typeof context.totalChunkCount !== 'number'
  ) {
    return '';
  }

  return l(
    `当前索引 ${context.indexedChunkCount}/${context.totalChunkCount} 段`,
    `Current index coverage: ${context.indexedChunkCount}/${context.totalChunkCount} chunks`,
  );
}

export function isQaContextRagRetrieved(
  context: DocumentChatQaContext | undefined,
): boolean {
  return Boolean(context && context.origin === 'local-rag' && context.retrievalState === 'retrieved');
}

export function getQaContextBadgeTone(
  context: DocumentChatQaContext | undefined,
): QaContextBadgeTone {
  if (!context) {
    return 'neutral';
  }

  if (isQaContextRagRetrieved(context) && !context.partialSources &&
    !context.ftsStatuses?.some((status) => status === 'failed' || status === 'unavailable')) {
    return 'success';
  }

  if (context.retrievalState === 'disabled' || context.retrievalState === 'excluded') {
    return 'neutral';
  }

  return 'warning';
}

export function formatQaContextBadge(
  context: DocumentChatQaContext | undefined,
  l: LocaleTextPicker,
): string | null {
  if (!context) {
    return null;
  }

  if (isQaContextRagRetrieved(context)) {
    return hasRetrievedChunks(context)
      ? l(`本地 RAG · ${context.retrievedChunkCount} 组`, `Local RAG · ${context.retrievedChunkCount} groups`)
      : l('本地 RAG', 'Local RAG');
  }

  if (context.retrievalState === 'excluded') {
    return l('该文献已移出本地知识库', 'Excluded from the local knowledge base');
  }

  if (context.retrievalState !== 'disabled') {
    return l(
      `回退 · ${formatOriginLabel(context.origin, l)}`,
      `Fallback · ${formatOriginLabel(context.origin, l)}`,
    );
  }

  return formatOriginLabel(context.origin, l);
}

export function formatQaContextHint(
  context: DocumentChatQaContext | undefined,
  l: LocaleTextPicker,
): string | null {
  if (!context) {
    return null;
  }

  const originLabel = formatOriginLabel(context.origin, l);
  const indexProgress = formatIndexedProgress(context, l);
  const scopeLabelZh =
    context.scopeMode === 'selected'
      ? '选定文献'
      : context.scopeMode === 'library'
        ? '整个文献库'
        : '当前文献';
  const scopeLabelEn =
    context.scopeMode === 'selected'
      ? 'selected papers'
      : context.scopeMode === 'library'
        ? 'whole library'
        : 'current paper';
  const retrievalDetails = context.ftsStatuses ? [
    l(
      `检索范围：${scopeLabelZh}；已检索向量通道。`,
      `Scope: ${scopeLabelEn}; vector channel searched.`,
    ),
    context.ftsStatuses.includes('searched')
      ? l(`关键词通道已检索，命中 ${context.ftsHitCount ?? 0} 个候选。`, `Keyword channel searched; ${context.ftsHitCount ?? 0} candidates matched.`)
      : '',
    context.ftsStatuses.includes('not-queried')
      ? l('查询没有可用于关键词检索的词。', 'The query has no usable keyword terms.') : '',
    context.ftsStatuses.includes('unavailable')
      ? l('关键词索引不可用，已降级到向量检索。', 'Keyword index unavailable; fell back to vector retrieval.') : '',
    context.ftsStatuses.includes('failed')
      ? l('关键词检索失败，已降级到向量检索。', 'Keyword retrieval failed; fell back to vector retrieval.') : '',
    context.partialSources
      ? l('部分来源索引尚未就绪，本次仅检索已就绪来源。', 'Some source indexes were not ready; only ready sources were searched.') : '',
    context.rewrittenQuery
      ? l(`已按上文改写检索词：${context.rewrittenQuery}`, `Rewritten retrieval query: ${context.rewrittenQuery}`) : '',
  ].filter(Boolean).join(' ') : (
    context.rewrittenQuery
      ? l(`已按上文改写检索词：${context.rewrittenQuery}`, `Rewritten retrieval query: ${context.rewrittenQuery}`)
      : ''
  );

  switch (context.retrievalState) {
    case 'retrieved':
      return (hasRetrievedChunks(context)
        ? l(
            indexProgress
              ? `已命中本地 RAG，整理出 ${context.retrievedChunkCount} 组候选上下文。${indexProgress}。`
              : `已命中本地 RAG，整理出 ${context.retrievedChunkCount} 组候选上下文。`,
            indexProgress
              ? `Used local RAG with ${context.retrievedChunkCount} context groups. ${indexProgress}.`
              : `Used local RAG with ${context.retrievedChunkCount} context groups.`,
          )
        : l('已命中本地 RAG。', 'Used local RAG retrieval.')) + (retrievalDetails ? ` ${retrievalDetails}` : '');
    case 'disabled':
      return l(
        `本次直接使用${originLabel}，未启用本地 RAG。`,
        `This answer used ${originLabel} directly without local RAG.`,
      );
    case 'missing-embedding-config':
      return l(
        `本次未命中本地 RAG：Embedding 模型未配置，已回退到${originLabel}。`,
        `RAG not used: the local embedding model is not configured. Fell back to ${originLabel}.`,
      );
    case 'no-sources':
      return l(
        `本次未命中本地 RAG：当前文档没有可建立本地索引的文本，已回退到${originLabel}。`,
        `RAG not used: no eligible text was available for local indexing. Fell back to ${originLabel}.`,
      );
    case 'indexing':
      return l(
        indexProgress
          ? `本次未命中本地 RAG：本地索引仍在构建中，${indexProgress}，已先回退到${originLabel}。`
          : `本次未命中本地 RAG：本地索引仍在构建中，已先回退到${originLabel}。`,
        indexProgress
          ? `RAG not used: the local index is still building. ${indexProgress}. Fell back to ${originLabel} for now.`
          : `RAG not used: the local index is still building. Fell back to ${originLabel} for now.`,
      );
    case 'empty':
      return l(
        `本次未命中本地 RAG：未检索到相关片段，已回退到${originLabel}。`,
        `RAG was attempted, but no relevant chunks were retrieved. Fell back to ${originLabel}.`,
      ) + (retrievalDetails ? ` ${retrievalDetails}` : '');
    case 'excluded':
      return l(
        `该文献已移出本地知识库，本次改用${originLabel}回答。`,
        `This paper is excluded from the local knowledge base. This answer uses ${originLabel}.`,
      );
    case 'failed': {
      const rawError = context.errorMessage?.trim() ?? '';
      const is404 = /\b404\b/.test(rawError);
      const guidance = is404
        ? l(
          '该 Embedding 服务没有 /v1/embeddings 端点，请在设置中改用一个提供 embeddings 接口的模型（不是 chat 模型），并用「测试 Embedding 连接」验证。',
          'This embedding provider has no /v1/embeddings endpoint. In Settings, switch to a model that offers an embeddings API (not a chat model) and verify with "Test Embedding Connection".',
        )
        : l(
          '请到设置中检查 Embedding 配置（Base URL / API Key / 模型），可用「测试 Embedding 连接」验证。',
          'Check the embedding settings (Base URL / API key / model); you can verify with "Test Embedding Connection".',
        );

      return rawError
        ? l(
            `本次未命中本地 RAG：检索失败，已回退到${originLabel}。错误：${rawError}。${guidance}`,
            `RAG failed and fell back to ${originLabel}. Error: ${rawError}. ${guidance}`,
          )
        : l(
            `本次未命中本地 RAG：检索失败，已回退到${originLabel}。${guidance}`,
            `RAG failed and fell back to ${originLabel}. ${guidance}`,
          );
    }
  }
}

export function formatQaContextStatus(
  context: DocumentChatQaContext | undefined,
  l: LocaleTextPicker,
): string {
  if (!context) {
    return l('文档问答已完成', 'Document QA completed');
  }

  const originLabel = formatOriginLabel(context.origin, l);

  if (isQaContextRagRetrieved(context)) {
    if (context.usingPreviousIndex) {
      return l(
        '文档问答已完成，本轮使用旧版索引（新版索引后台更新中）',
        'Document QA completed with the previous index version (the new index is rebuilding in the background)',
      );
    }

    return hasRetrievedChunks(context)
      ? l(
          `文档问答已完成，命中本地 RAG（${context.retrievedChunkCount} 组）`,
          `Document QA completed with local RAG (${context.retrievedChunkCount} groups)`,
        )
      : l('文档问答已完成，已使用本地 RAG', 'Document QA completed with local RAG');
  }

  if (context.retrievalState === 'disabled') {
    return l(
      `文档问答已完成，使用${originLabel}`,
      `Document QA completed using ${originLabel}`,
    );
  }

  if (context.retrievalState === 'excluded') {
    return l(
      '文档问答已完成，该文献已移出本地知识库',
      'Document QA completed; this paper is excluded from the local knowledge base',
    );
  }

  return l(
    `文档问答已完成，已回退到${originLabel}`,
    `Document QA completed after falling back to ${originLabel}`,
  );
}
