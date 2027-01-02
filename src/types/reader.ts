export type BBox = [number, number, number, number];

export type BBoxCoordinateSystem = "pdf" | "normalized-1000";

export type BBoxPageSize = [number, number];

export type PdfSource =
  | { kind: "local-path"; path: string }
  | {
      kind: "remote-url";
      url: string;
      headers?: Record<string, string>;
      fileName?: string;
    }
  | null;

export interface PdfScrollPosition {
  sourceKey: string;
  top: number;
  left: number;
  page: number;
  pageOffsetTop: number;
  pageOffsetRatio?: number;
  pageHeight?: number;
  updatedAt: number;
}

export interface PdfReadingHeatmap {
  sourceKey: string;
  bins: number[];
  totalMs: number;
  updatedAt: number;
}

export type MineruKnownBlockType =
  | "paragraph"
  | "title"
  | "list"
  | "image"
  | "table"
  | "caption"
  | "equation"
  | "code"
  | "algorithm"
  | "page_header"
  | "page_footer"
  | "page_number"
  | "page_footnote"
  | "page_aside_text"
  | (string & {});

export interface MineruBlockBase {
  type: MineruKnownBlockType;
  content: unknown;
  bbox?: BBox;
  bboxCoordinateSystem?: BBoxCoordinateSystem;
  bboxPageSize?: BBoxPageSize;
  /**
   * 用户手动修正（或 AI 重析后确认）的 Markdown 文本。
   * 只覆盖可读文本，不改写原始 content；解析重跑后由解析编辑层按指纹重新匹配。
   */
  textOverride?: string;
}

export type MineruPage = MineruBlockBase[];

export interface PositionedMineruBlock extends MineruBlockBase {
  blockId: string;
  pageIndex: number;
  blockIndex: number;
  contentSourceBlockId?: string;
  /**
   * 高置信度跨页/跨栏逻辑续段标记（指向前导段落的 blockId）。
   * 不改变自身 blockId 与 bbox，阅读视图平滑衔接，翻译与 RAG 分块可合并上下文。
   */
  continuationOfBlockId?: string;
}

export interface PdfHighlightTarget {
  blockId: string;
  pageIndex: number;
  bbox: BBox;
  bboxCoordinateSystem?: BBoxCoordinateSystem;
  bboxPageSize?: BBoxPageSize;
}

export interface ClientAnchorRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface PdfBlockSelectContext {
  anchorClientX: number;
  anchorClientY: number;
  anchorClientRect?: ClientAnchorRect;
  placement?: TextSelectionPlacement;
  pdfLocation?: TextSelectionPayload["pdfLocation"];
}

export interface RenderableMineruBlock {
  block: PositionedMineruBlock;
  plainText: string;
  markdown: string;
  mathText?: string;
  tableHtml?: string;
  tableFootnote?: string;
  algorithmData?: {
    caption: string;
    lines: string[];
  };
  captionText?: string;
  assetPath?: string;
  assetCacheDir?: string;
  assetReference?: string;
  isInteractive: boolean;
}

export type TranslationDisplayMode = "original" | "translated" | "bilingual";

export type UiLanguage = "zh-CN" | "en-US";

export interface TranslationMap {
  [blockId: string]: string;
}

/** 生成译文的源文本指纹，用于判断译文是否仍对应当前块内容。 */
export interface TranslationSourceHashes {
  [blockId: string]: string;
}

export interface StructuredTableSlot {
  slotId: string;
  text: string;
  kind: "caption" | "cell" | "footnote";
}

export interface StructuredTableWrapperTag {
  open: string;
  close: string;
}

export interface StructuredTableCellBinding {
  start: number;
  end: number;
  slotId: string;
  wrappers: StructuredTableWrapperTag[];
}

export interface StructuredTableTranslationPayload {
  tableHtml: string;
  caption: string;
  footnote: string;
  tableContext: string;
  slots: StructuredTableSlot[];
  cellBindings: StructuredTableCellBinding[];
}

export interface TranslationBlockInput {
  blockId: string;
  text: string;
  /** 构造输入时同步计算的源文本指纹 */
  sourceHash?: string;
  /** 跨页/跨栏逻辑续段的前导块 ID，用于分批翻译时保持上下段同批送入 */
  continuationOfBlockId?: string;
  /** 结构化 HTML 表格翻译载荷：仅抽取可翻译槽位送模型并按原 HTML 骨架原位回填 */
  tablePayload?: StructuredTableTranslationPayload;
}

export interface SummaryBlockInput {
  blockId: string;
  blockType: string;
  pageIndex: number;
  text: string;
}

export interface TranslationBlockOutput {
  blockId: string;
  translatedText: string;
}

export type SummarySourceMode = "pdf-text" | "mineru-markdown";

export type QaSourceMode = "pdf-text" | "mineru-markdown";

export type OpenAICompatibleApiMode = "chat_completions" | "responses";

export type TranslationProvider = "openai" | "microsoft-free";

export interface MicrosoftFreeTranslateOptions {
  sourceLanguage: string;
  targetLanguage: string;
  blocks: TranslationBlockInput[];
}

export interface MicrosoftFreeTranslateTextOptions {
  sourceLanguage: string;
  targetLanguage: string;
  text: string;
}

export interface OpenAICompatibleTranslateOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  apiMode?: OpenAICompatibleApiMode;
  temperature?: number;
  maxOutputTokens?: number;
  reasoningEffort?: ModelReasoningEffort;
  sourceLanguage: string;
  targetLanguage: string;
  blocks: TranslationBlockInput[];
  batchSize?: number;
  concurrency?: number;
  requestsPerMinute?: number;
  paperTitle?: string;
  glossary?: string;
  styleRules?: string;
  /** 表格分批翻译时的表标题与列头上下文，仅用于短单元格术语消歧 */
  tableContext?: string;
}

export interface OpenAICompatibleTranslateTextOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  apiMode?: OpenAICompatibleApiMode;
  temperature?: number;
  maxOutputTokens?: number;
  reasoningEffort?: ModelReasoningEffort;
  sourceLanguage: string;
  targetLanguage: string;
  text: string;
  requestsPerMinute?: number;
  paperTitle?: string;
  glossary?: string;
  styleRules?: string;
  translationKind?: "block" | "title";
}

export interface OpenAICompatibleTestOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  apiMode?: OpenAICompatibleApiMode;
}

export interface OpenAICompatibleTestResult {
  ok: boolean;
  endpoint: string;
  model: string;
  responseModel?: string;
  latencyMs: number;
  message: string;
}

export interface OpenAICompatibleModelListOptions {
  baseUrl: string;
  apiKey: string;
}

export interface OpenAICompatibleModelInfo {
  id: string;
  ownedBy?: string;
  created?: number;
}

export interface OpenAICompatibleModelListResult {
  endpoint: string;
  models: OpenAICompatibleModelInfo[];
}

export type RagSourceMode =
  | "off"
  | "mineru-preferred"
  | "mineru-markdown"
  | "pdf-text"
  | "hybrid";

export type RagDocumentSourceType = "mineru-markdown" | "pdf-text";

export type RagVectorQuantization = "float32" | "int8";

export type RerankProvider =
  | "siliconflow"
  | "dashscope"
  | "cohere"
  | "jina"
  | "custom";

export type RagXrefTargetKind = "equation" | "table" | "figure" | "section";

export type RagStrongLexicalReason = "exact-signal" | "bm25-lead";

export type RagRerankMode = "http-api" | "llm-listwise" | "rrf-fallback" | "disabled";

export type RagChunkContextBoundary = "section" | "document";

export interface RagRetrievalRangeFilter {
  pageStart?: number | null;
  pageEnd?: number | null;
  nodeId?: string | null;
  nodeIds?: string[] | null;
  sectionIds?: string[] | null;
  sectionPathPrefix?: string | null;
}

export type RagLongDocType = "paper" | "thesis" | "textbook" | "report" | "manual";

export type RagOutlineNodeRole = "front_matter" | "body" | "appendix" | "references" | "index";

export type RagOutlineStructureSource =
  | "pdf_outline"
  | "mineru_headings"
  | "synthetic"
  | "none"
  | "excluded"
  | "unavailable";

export interface RagOutlineTreeNode {
  nodeId: string;
  parentNodeId: string | null;
  depth: number;
  ordinal: number;
  title: string;
  sectionPath: string[];
  role: RagOutlineNodeRole | string;
  pageStart: number | null;
  pageEnd: number | null;
  /** 1-based starting page number when provided by backend outline tree queries. */
  pageNumber?: number | null;
  chunkStart?: number | null;
  chunkEnd?: number | null;
  chunkCount: number;
  tokenEstimate: number;
  hasSummary?: boolean;
  summaryStatus?: string;
  summaryPreview?: string | null;
  summaryText?: string | null;
  summaryModelKey?: string | null;
}

export interface RagDocumentStructureMeta {
  documentKey: string;
  sourceType: RagDocumentSourceType | string;
  pageCount: number;
  headingCount: number;
  totalChunkCount: number;
  docType: RagLongDocType;
  isLongDocument: boolean;
  longDocOverride: boolean | null;
  outlinePreferred: boolean;
  structureSource: RagOutlineStructureSource;
  structureConfidence: number;
  overviewStatus: string;
  overviewJson?: string | null;
  overviewModelKey?: string | null;
  updatedAt?: number;
}

export interface RagDocumentOutlineTreeResponse {
  document: RagDocumentStructureMeta | null;
  nodes: RagOutlineTreeNode[];
  totalCount: number;
  hasMore: boolean;
  nextOffset: number | null;
  structureSource: RagOutlineStructureSource;
  structureConfidence: number;
  isLongDocument: boolean;
  outlinePreferred: boolean;
  pageCount: number;
  docType: RagLongDocType;
  excluded?: boolean;
}

export interface RagSetLongDocOverrideResult {
  ok?: boolean;
  supported?: boolean;
  documentKey: string;
  sourceType?: string;
  override?: boolean | null;
  longDocOverride?: boolean | null;
  isLongDocument?: boolean;
  outlinePreferred?: boolean;
  docType?: RagLongDocType;
}

export type RagOverviewGranularity = 'compact' | 'standard' | 'detailed';

export type RagOverviewUnavailableReason =
  | 'not_indexed'
  | 'no_text'
  | 'all_nodes_filtered'
  | 'no_eligible_nodes'
  | 'excluded'
  | 'paused'
  | 'source_changed'
  | 'source_missing'
  | 'ambiguous';

export interface RagOverviewSubSectionSummary {
  nodeId: string;
  title: string;
  pageStart?: number | null;
  pageEnd?: number | null;
  pageNumber?: number | null;
  pageRange?: string;
  summary?: string;
  keyPoints?: string[];
  absorbed?: boolean;
}

export interface RagOverviewPlannedChapter {
  nodeId: string;
  title: string;
  pageStart?: number | null;
  pageEnd?: number | null;
  pageNumber?: number | null;
  pageRange?: string;
  tokenEstimate?: number;
  subSectionCount?: number;
  absorbedCount?: number;
  role?: string;
  contentKind?: string;
  subSections?: Array<{
    nodeId: string;
    title: string;
    pageStart?: number | null;
    pageEnd?: number | null;
    pageRange?: string;
    absorbed?: boolean;
  }>;
}

export interface RagRefreshDocumentStructureResult {
  status: string;
  reason?: string;
  documentKey?: string;
  sourceType?: string;
  structureSource?: string;
  previousStructureFingerprint?: string;
  structureFingerprint?: string;
  previousNodeCount?: number;
  nodeCount?: number;
  preservedSummaryCount?: number;
  invalidatedSummaryCount?: number;
}

export interface RagOverviewEstimate {
  ok: boolean;
  excluded?: boolean;
  code?: string;
  documentKey: string;
  sourceType: string;
  docType: RagLongDocType;
  pageCount: number;
  totalNodes: number;
  chapterCount: number;
  leafCount: number;
  completedNodeCount: number;
  pendingNodeCount: number;
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  estimatedTotalTokens: number;
  estimatedCalls: number;
  modelKey: string;
  alreadyReady: boolean;
  excludedNoiseNodeCount?: number;
  unavailableReason?: RagOverviewUnavailableReason | null;
  sourceRevision?: number;
  sourceSignature?: string | null;
  structureFingerprint?: string;
  outlineOrigin?: 'persisted' | 'derived' | 'unavailable';
  truncated?: boolean;
  granularity?: RagOverviewGranularity;
  planFingerprint?: string;
  plannedChapters?: RagOverviewPlannedChapter[];
  filteredContentCount?: number;
  emptySkippedNodeCount?: number;
  documentGroupCount?: number;
}

export interface RagOverviewTokensUsed {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface RagOverviewProgressEvent {
  requestId: string;
  documentKey?: string;
  phase: "leaf" | "chapter" | "document";
  completed: number;
  total: number;
  currentNodeId: string | null;
  currentNodeTitle: string;
  tokensUsed: RagOverviewTokensUsed;
  effectiveConcurrency?: number;
  targetConcurrency?: number;
  inFlight?: number;
  rateLimited?: boolean;
}

export interface RagOverviewChapterCard {
  nodeId: string;
  title: string;
  depth?: number;
  ordinal?: number;
  sectionPath?: string[];
  pageStart: number | null;
  pageEnd: number | null;
  pageNumber?: number | null;
  pageRange?: string;
  summary: string;
  summaryText?: string;
  summaryStatus?: string;
  summaryModelKey?: string | null;
  keyPoints?: string[];
  keyEquationsOrTables?: string[];
  subSections?: RagOverviewSubSectionSummary[];
  absorbedTitles?: Array<{
    nodeId: string;
    title: string;
    pageStart?: number | null;
    pageEnd?: number | null;
    pageRange?: string;
  }>;
  absorbedCount?: number;
  contentKind?: string;
  role?: string;
}

export interface RagDocumentOverviewContent {
  version?: number;
  docType?: RagLongDocType;
  documentKey?: string;
  sourceType?: string;
  paperTitle?: string;
  title?: string;
  pageCount?: number;
  modelKey?: string;
  generatedAt?: number;
  executiveSummary?: string;
  coreThemes?: string[];
  readingGuide?: string;
  keyTakeaways?: string[];
  limitationsOrCaveats?: string;
  chapters?: RagOverviewChapterCard[];
}

export interface RagDocumentOverviewPayload {
  ok: boolean;
  excluded?: boolean;
  paused?: boolean;
  requestId?: string;
  documentKey: string;
  sourceType: string;
  docType: RagLongDocType;
  pageCount: number;
  status: string;
  overviewStatus: string;
  overviewModelKey?: string;
  overview: RagDocumentOverviewContent | null;
  chapters: RagOverviewChapterCard[];
  nodes: RagOutlineTreeNode[];
  totalNodes: number;
  completedNodeCount: number;
  skippedNodeCount?: number;
  llmCallsUsed?: number;
  tokensUsed?: RagOverviewTokensUsed;
  structureSource?: RagOutlineStructureSource;
  structureConfidence?: number;
  isLongDocument?: boolean;
  outlinePreferred?: boolean;
  granularity?: RagOverviewGranularity;
  planFingerprint?: string;
  structureFingerprint?: string;
  sourceRevision?: number;
  sourceSignature?: string | null;
  plannedChapters?: RagOverviewPlannedChapter[];
}

export interface RagOverviewExportNoteResult {
  ok: boolean;
  noteId: string;
  title: string;
  anchorCount: number;
  chapterCount: number;
  note?: unknown;
}

export interface SelectedQaChapterScope {
  nodeId: string;
  title: string;
  pageStart: number | null;
  pageEnd: number | null;
  pageNumber?: number | null;
  sectionPath?: string[];
  tokenEstimate?: number;
  chunkCount?: number;
}

export interface LockedSectionContextPrefix {
  nodeId: string;
  title: string;
  sectionPath: string[];
  pageStart: number | null;
  pageEnd: number | null;
  prefixText: string;
  estimatedTokens: number;
  cachingActive: boolean;
  excludedChunkIds: Set<string>;
  excludedPageRange: { pageStart: number; pageEnd: number } | null;
}

export interface QaSynthesisChapterProgress {
  chapterIndex: number;
  totalChapters: number;
  nodeId: string;
  chapterTitle: string;
  status: "running" | "done" | "failed";
  claimCount: number;
}

export interface RagRerankLlmFallbackConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  apiMode?: OpenAICompatibleApiMode;
  presetId?: string;
}

export interface RagRerankRequestConfig {
  enabled: boolean;
  provider?: RerankProvider;
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  llmFallbackEnabled?: boolean;
  topN?: number;
  llmFallbackConfig?: RagRerankLlmFallbackConfig | null;
  timeoutMs?: number;
}

export interface RagChunkInput {
  chunkId: string;
  chunkIndex: number;
  pageIndex: number | null;
  blockId?: string | null;
  text: string;
  sectionId?: string | null;
  sectionPath?: string[] | null;
  startOffset?: number | null;
  endOffset?: number | null;
  textVersion?: string | null;
}

export interface RagIndexedChunkInput extends RagChunkInput {
  embedding: number[];
}

export interface RagIndexDocumentRequest {
  documentKey: string;
  title: string;
  sourceType: RagSourceMode;
  sourceSignature: string;
  embeddingModelKey: string;
  totalChunkCount: number;
  /** 抽取器版本；mineru-markdown 用于「待更新」判定，pdf-text 不设置。 */
  extractorVersion?: string | null;
  /** 同一次索引共用的代次。缺省时由库写成空字符串，不因此强制重嵌。 */
  generationId?: string;
  /** 分批写入时延迟重建 rag_document_vectors，交由 finalize 统一执行一次。 */
  deferDocumentVectorRebuild?: boolean;
  chunks: RagIndexedChunkInput[];
}

export type RagDocumentIndexState = "pending" | "ready" | "failed";

export interface RagDocumentIndexStatus {
  documentKey: string;
  sourceType: RagDocumentSourceType;
  sourceSignature: string;
  embeddingModelKey: string;
  embeddingDimension: number;
  totalChunkCount: number;
  chunkCount: number;
  indexedChunkCount: number;
  indexedAt: number;
  status: RagDocumentIndexState;
  lexicalReadyAt?: number | null;
  lastError?: string | null;
  failedAt?: number | null;
  retryAfterMs?: number | null;
  cooldownUntil?: number | null;
  /** 建立该索引时的抽取器版本；旧数据为 null，按「待更新」处理。 */
  extractorVersion?: string | null;
  /** 最近一次暂存重建的错误；旧索引仍然可用。 */
  rebuildError?: string | null;
  rebuildAttemptedAt?: number | null;
}

export interface RagStagedRebuildRequest {
  documentKey: string;
  sourceType: RagDocumentSourceType;
  title?: string;
  sourceSignature: string;
  embeddingModelKey: string;
  extractorVersion?: string | null;
  totalChunkCount: number;
  /** 本次重建期望提交的完整 chunkId 集合，供 commit 精确校验。 */
  expectedChunkIds?: string[];
}

export interface RagStageReusedChunksResult {
  stagedChunkIds: string[];
  missingChunkIds: string[];
}

export interface RagStorageStats {
  fileBytes: number;
  reclaimableBytes: number;
}

export interface RagCompactStorageResult {
  beforeBytes: number;
  afterBytes: number;
  tables: Array<{ dimension: number; skipped: boolean; rows: number }>;
}

export interface RagRetrievalResult {
  documentKey?: string;
  chunkId: string;
  sourceType: RagDocumentSourceType;
  pageIndex: number | null;
  blockId?: string | null;
  /** 所属章节 ID（由后端 rag_chunks.section_id 透出）。 */
  sectionId?: string | null;
  /** 所属章节路径（后端可返回字符串数组或原始 JSON 字符串）。 */
  sectionPath?: string[] | string | null;
  text: string;
  /** 由 SQLite 邻接组装返回的扩展片段（library 范围使用）。 */
  snippet?: string;
  score: number;
  rrfScore?: number;
  /** 原始向量通道距离（越小越近），供 RRF 融合后相关性截断判断。 */
  vectorDistance?: number;
  /** 原始 FTS5 BM25 分数。 */
  ftsRank?: number;
  /** 片段对查询实词（去停用词后）的词法覆盖率（0..1）。 */
  termCoverage?: number;
  /** 向量表距离度量（cosine 或兼容旧表 l2）。 */
  distanceMetric?: "cosine" | "l2";
  /** 直接检索命中（hit）或上下文补充（context）；缺省视为 hit（旧数据兼容）。 */
  retrievalRole?: "hit" | "context";
  /** retrievalRole=context 时记录其补充的目标 chunkId。 */
  expandedFrom?: string;
  /** 命中的检索通道标记。 */
  channels?: Array<"vector" | "fts" | "exact">;
  /** 重排相关性分值（HTTP /rerank 或 LLM Listwise 产出）。 */
  rerankScore?: number | null;
  /** 重排后的 1-based 排名序号。 */
  rerankRank?: number | null;
  /** 是否由重排后 1-hop 交叉引用表补充进入候选集。 */
  xrefExpanded?: boolean;
  /** 触发 1-hop 交叉引用补充的来源 chunkId。 */
  xrefSourceChunkId?: string | null;
  /** 交叉引用目标类型（公式 / 表格 / 图 / 节）。 */
  xrefTargetKind?: RagXrefTargetKind | null;
  /** 交叉引用目标规范化编号（如 3.2.1、7.4、A.12）。 */
  xrefTargetLabel?: string | null;
  /** 是否由重排后同子节有界 Auto-Merge 合并产生。 */
  autoMerged?: boolean;
  /** Auto-Merge 合并包含的原始 chunkId 列表（按章节阅读顺序）。 */
  mergedChunkIds?: string[];
}

export type RagFtsStatus = "searched" | "not-queried" | "unavailable" | "failed";

export interface RagRetrievalDiagnostics {
  results: RagRetrievalResult[];
  ftsStatus: RagFtsStatus;
  ftsHitCount: number;
  indexCoverage?: { total: number; excluded: number; ready: number; unavailable: number } | null;
  strongLexicalSignal?: boolean;
  strongLexicalReason?: RagStrongLexicalReason | null;
  rerankMode?: RagRerankMode | null;
  rerankProvider?: string | null;
  rerankModel?: string | null;
  rerankFallbackReason?: string | null;
  rerankLatencyMs?: number | null;
  rerankCandidateCount?: number | null;
  xrefAddedCount?: number;
  autoMergedCount?: number;
  rangeFiltered?: boolean;
  groupingMode?: 'paper' | 'node' | 'none';
  chapterCount?: number;
  chapterProgress?: QaSynthesisChapterProgress[];
  rewrittenQuery?: string;
  outlineNudgeInjected?: boolean;
}

/** 「查看上下文」前后邻接切片查询（基于同文档+同来源 chunkIndex 排序）。 */
export interface RagChunkContextSlice {
  chunkId: string;
  chunkIndex: number;
  pageIndex: number | null;
  blockId: string | null;
  text: string;
  position: "before" | "hit" | "after";
}

export type RagChunkContextStatus = "ready" | "not-ready" | "not-found";

export interface RagChunkContextResponse {
  status: RagChunkContextStatus;
  /** 当前索引 schema 尚无章节字段，显式降级为 null。 */
  sectionPath: string[] | null;
  slices: RagChunkContextSlice[];
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
  truncated: boolean;
  truncationReason: string | null;
}

export interface RagReportDocumentIndexFailureRequest {
  documentKey: string;
  title: string;
  sourceType: RagDocumentSourceType;
  sourceSignature: string;
  embeddingModelKey: string;
  totalChunkCount: number;
  extractorVersion?: string | null;
  errorMessage: string;
  retryAfterMs?: number | null;
}

export interface RagFinalizeDocumentIndexRequest {
  documentKey: string;
  title: string;
  sourceType: RagDocumentSourceType;
  sourceSignature: string;
  embeddingModelKey: string;
  totalChunkCount: number;
  extractorVersion?: string | null;
  /** 当前内容期望的 chunkId 全集；提供时清理不在集合内的陈旧分块行。 */
  expectedChunkIds?: string[];
}

export interface QaModelPreset {
  id: string;
  label: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  apiMode: OpenAICompatibleApiMode;
  labelCustomized?: boolean;
  /** Optional provider-advertised context limit; P3 falls back to 128k. */
  contextWindow?: number;
  /** Optional provider-advertised max output tokens limit. */
  maxOutputTokens?: number;
  /** Optional per-preset reasoning effort override when supplied. */
  reasoningEffort?: ModelReasoningEffort;
  /** Opt-in because OpenAI-compatible providers do not expose a reliable capability probe. */
  supportsVision?: boolean;
  /** Whether this preset may be used for adaptive tool-calling retrieval. */
  supportsTools?: 'auto' | 'on' | 'off';
}

export type ModelReasoningEffort = "auto" | "low" | "medium" | "high" | "xhigh" | "max";

export type ModelRuntimeRole =
  | "translation"
  | "selectionTranslation"
  | "summary"
  | "review"
  | "qa";

export interface ModelRuntimeConfig {
  temperature?: number;
  reasoningEffort?: ModelReasoningEffort;
}

export interface PaperSummarySection {
  title: string;
  content: string;
}

export interface PaperSummary {
  title: string;
  originalTitle?: string;
  abstract: string;
  overview: string;
  background: string;
  researchProblem: string;
  approach: string;
  experimentSetup: string;
  keyFindings: string[];
  conclusions: string;
  limitations: string;
  takeaways: string[];
  keywords: string[];
}

export interface PaperAnnotation {
  attachmentId?: string;
  sourceRevision?: number;
  contentHash?: string | null;
  id: string;
  blockId: string;
  blockType: string;
  pageIndex: number;
  bbox: BBox;
  bboxCoordinateSystem?: BBoxCoordinateSystem;
  bboxPageSize?: BBoxPageSize;
  note: string;
  quote?: string;
  createdAt: number;
  updatedAt: number;
}

export type ZoteroRelatedNoteKind = "zotero-note" | "markdown" | "text";

export type ZoteroRelatedNoteFormat = "html" | "markdown" | "plain";

export interface ZoteroRelatedNote {
  id: string;
  parentItemKey: string;
  title: string;
  kind: ZoteroRelatedNoteKind;
  content: string;
  contentFormat: ZoteroRelatedNoteFormat;
  sourceLabel: string;
  filePath?: string;
}

export type DocumentChatAttachmentKind = "image" | "file" | "screenshot";

export interface DocumentChatAttachment {
  id: string;
  kind: DocumentChatAttachmentKind;
  name: string;
  mimeType: string;
  size: number;
  filePath?: string;
  dataUrl?: string;
  textContent?: string;
  summary?: string;
}

export type DocumentChatQaContextOrigin =
  | "local-rag"
  | "pdf-text"
  | "mineru-markdown";

export type DocumentChatQaContextState =
  | "retrieved"
  | "disabled"
  | "missing-embedding-config"
  | "no-sources"
  | "indexing"
  | "empty"
  | "failed"
  | "excluded";

export interface DocumentChatQaContext {
  /** Trusted application provenance; never populated from model output. */
  fallbackOnly?: boolean;
  summaryOnly?: boolean;
  selectionWithoutPage?: boolean;
  /** 因预算或索引未就绪被跳过的文献标题。 */
  skippedPaperTitles?: string[];
  /** 证据段因上下文预算被截去的数量。 */
  budgetSkippedCount?: number;
  origin: DocumentChatQaContextOrigin;
  retrievalState: DocumentChatQaContextState;
  /** 本次问答实际使用的检索范围；旧记录缺省按 current 处理。 */
  scopeMode?: ReaderQaScopeMode;
  retrievedChunkCount?: number;
  indexedChunkCount?: number;
  totalChunkCount?: number;
  errorMessage?: string | null;
  ftsStatuses?: RagFtsStatus[];
  ftsHitCount?: number;
  partialSources?: boolean;
  /** 本轮使用旧版索引回答，后台正在重建。 */
  usingPreviousIndex?: boolean;
  /** 多轮追问经条件触发改写后的实际检索词。 */
  rewrittenQuery?: string;
  /** 强词法/精确结构信号命中标记。 */
  strongLexicalSignal?: boolean;
  strongLexicalReason?: RagStrongLexicalReason | null;
  /** 本轮重排模式与诊断信息。 */
  rerankMode?: RagRerankMode | null;
  rerankProvider?: string | null;
  rerankModel?: string | null;
  rerankFallbackReason?: string | null;
  rerankLatencyMs?: number | null;
  rerankCandidateCount?: number | null;
  /** 1-hop 交叉引用与同节 Auto-Merge 统计。 */
  xrefAddedCount?: number;
  autoMergedCount?: number;
  rangeFiltered?: boolean;
  /** 强信号短路跳过 LLM Query 改写的原因。 */
  queryRewriteSkippedReason?: string;
  /** 单章节 <=20K token 锁定时注入的前缀缓存提示。 */
  lockedSectionTitle?: string;
  lockedSectionPrefixCached?: boolean;
  /** 本轮注入的章节范围标签。 */
  chapterScopeLabels?: string[];
}

export type DocumentChatEvidenceKind = "text" | "image" | "table" | "equation";

export interface DocumentChatCitation {
  attachmentId?: string;
  sourceRevision?: number;
  contentHash?: string | null;
  id: string;
  label: string;
  /** 可选完整引用句柄（如 `S1` / `N1` / `ANN1`）。 */
  citationId?: string;
  /** 笔记/批注引用对应的笔记 ID，供点击打开笔记或定位批注。 */
  noteId?: string;
  /** 笔记或批注标题。 */
  title?: string;
  sourceType: RagDocumentSourceType | 'note' | 'annotation';
  pageIndex: number | null;
  blockId?: string | null;
  /** 锚点切片 ID，供「查看上下文」邻接查询使用。 */
  chunkId?: string | null;
  /** 证据对应的本地 RAG documentKey，供「查看上下文」准确加载切片。 */
  documentKey?: string;
  previewText?: string;
  /** 证据所属文献；旧会话可能没有该字段。 */
  paperId?: string;
  paperTitle?: string;
  /** 证据形态：文字块、图片块、表格块或笔记/批注。旧引用不回填，按文字处理。 */
  evidenceKind?: DocumentChatEvidenceKind | 'note' | 'annotation';
  /** 检索相关度（越大越差，与 RAG distance 同向），用于预算装箱。 */
  score?: number;
  rerankScore?: number | null;
  rerankRank?: number | null;
  xrefExpanded?: boolean;
  xrefSourceChunkId?: string | null;
  xrefTargetKind?: RagXrefTargetKind | null;
  xrefTargetLabel?: string | null;
  autoMerged?: boolean;
  mergedChunkIds?: string[];
}

export type DocumentChatRenderMode = "markdown" | "html";

export type QaLocatorState = 'page-grounded' | 'structure-grounded' | 'source-limited';

export interface QaResearchSkillMeta {
  id: string;
  version: string;
  label?: string;
  labelEn?: string;
}

export interface QaEvidenceAuditSummary {
  danglingCitations: string[];
  noteAsPaperWarnings: string[];
  unanchoredQuantCount: number;
  locatorState: QaLocatorState;
  singleRoundFallback: boolean;
  provenanceSummary?: {
    totalMapSources: number;
    preservedCount: number;
    fidelityRate: number;
    directFidelityRate?: number;
    backfilledCoverageRate?: number;
    droppedCount?: number;
    fabricatedCount?: number;
    fabricatedSourceIds: string[];
    droppedSources: Array<[string, string]>;
    backfilled: boolean;
  };
}

export interface DocumentChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: number;
  modelId?: string;
  modelLabel?: string;
  renderMode?: DocumentChatRenderMode;
  qaContext?: DocumentChatQaContext;
  citations?: DocumentChatCitation[];
  attachments?: DocumentChatAttachment[];
  /** 推理模型流式返回的思考过程正文（可折叠展示）。 */
  thinking?: string;
  /** 思考过程持续耗时（毫秒）。 */
  thinkingDurationMs?: number;
  retrievalTrace?: QaRetrievalTrace;
  researchSkill?: QaResearchSkillMeta;
  locatorState?: QaLocatorState;
  evidenceAudit?: QaEvidenceAuditSummary;
}

export interface QaQuickPromptTemplate {
  id: string;
  /** 以 `/` 开头的快捷触发命令，例如 `/methods`、`/limitations`。 */
  command: string;
  label: string;
  prompt: string;
  builtin?: boolean;
}

export interface QaResearchSkillStarterPrompt {
  label: string;
  labelEn?: string;
  prompt: string;
  promptEn?: string;
}

export interface QaResearchSkill {
  id: string;
  command: string;
  slashCommand?: string;
  label: string;
  labelEn: string;
  summary?: string;
  summaryEn?: string;
  inputPolicy?: 'optional' | 'required';
  inputPlaceholder?: string;
  inputPlaceholderEn?: string;
  defaultPrompt?: string;
  defaultPromptEn?: string;
  starterPrompts?: QaResearchSkillStarterPrompt[];
  version: string;
  allowedScopes: Array<'current' | 'selected' | 'library'>;
  recommendedRetrievalMode: 'single' | 'adaptive';
  minLocatorLevel: 'page-grounded' | 'structure-grounded';
  noteExportPageKind: 'paper-card' | 'synthesis' | 'concept' | 'qa';
  outputMode?: 'structured-card' | 'markdown';
  cardSchemaId?: string;
  cloudPrivacyNotice?: boolean;
  retrievalHints?: { preferOutlineFirst?: boolean; preferFiguresAndTables?: boolean; preferAnnotations?: boolean };
  promptDelta: string;
  custom?: boolean;
}

export type ReaderQaScopeMode = "current" | "selected" | "library";

export type QaSessionScopeType = "paper" | "global";

export type QaRetrievalMode = 'single' | 'adaptive';

export interface QaRetrievalStep {
  id: string;
  round: number;
  tool: string;
  status: 'running' | 'done' | 'duplicate' | 'error';
  summary?: string;
  argsPreview?: Record<string, unknown>;
  hitCount: number;
  newCitationIds: string[];
  durationMs: number;
  error?: string;
}

export interface QaRetrievalTrace {
  mode: QaRetrievalMode;
  roundsUsed: number;
  maxRounds: number;
  toolCallCount: number;
  totalEvidenceCount: number;
  totalDurationMs: number;
  stopReason?: string;
  fallbackReason?: string;
  steps: QaRetrievalStep[];
  roundNotes: Array<{ round: number; text: string }>;
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
  };
  provenanceSummary?: QaEvidenceAuditSummary['provenanceSummary'];
  strongLexicalSignal?: boolean;
  strongLexicalReason?: RagStrongLexicalReason | null;
  rerankMode?: RagRerankMode | null;
  rerankProvider?: string | null;
  rerankModel?: string | null;
  rerankFallbackReason?: string | null;
  rerankLatencyMs?: number | null;
  rerankCandidateCount?: number | null;
  xrefAddedCount?: number;
  autoMergedCount?: number;
  rangeFiltered?: boolean;
  groupingMode?: 'paper' | 'node' | 'none';
  chapterCount?: number;
  chapterProgress?: QaSynthesisChapterProgress[];
  rewrittenQuery?: string;
  outlineNudgeInjected?: boolean;
}

export interface DocumentChatSession {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: DocumentChatMessage[];
  /** 会话归属域：单篇文献（paper）或跨文献全局（global）；旧数据缺省按 paper 处理。 */
  scopeType?: QaSessionScopeType;
  /** 单篇文献会话关联的 workspaceId；全局跨文献会话为 null/undefined。 */
  workspaceId?: string | null;
  /** 会话使用的模型预设 ID。 */
  presetId?: string | null;
  /** 列表摘要模式下的消息总数（未加载完整 messages 时仍可展示消息条数）。 */
  messageCount?: number;
  /** 该会话使用的检索范围；旧会话缺省为当前文献。 */
  ragScopeMode?: ReaderQaScopeMode;
  /** selected 范围下选中的文献 ID。 */
  ragScopePaperIds?: string[];
}

export interface QaSessionSearchHit {
  session: DocumentChatSession;
  matchedIn: "title" | "message" | "both";
  matchedMessageId?: string | null;
  matchedSnippet?: string | null;
  messageCount: number;
}

export interface QaSessionImportBatchResult {
  importedCount: number;
  updatedCount: number;
  skippedCount: number;
  messageCount: number;
}

export type AssistantPanelKey =
  | "chat"
  | "translate"
  | "info"
  | "notes"
  | null;

export type WorkspaceStage = "overview" | "reading";

export type ReaderViewMode = "dual-pane" | "pdf-only" | "pdf-compare";

export type TextSelectionSource = "pdf" | "blocks";

export type TextSelectionPlacement = "top" | "bottom";

export type SelectedExcerptOrigin = "text-selection" | "pdf-block";

export interface StructuredExcerptBlock {
  blockId: string;
  blockType: MineruKnownBlockType;
  pageIndex: number;
  text: string;
  hasBBox?: boolean;
}

export interface TextSelectionPayload {
  image?: import('./noteFigure').NoteFigure;
  text: string;
  blockId?: string;
  blockIds?: string[];
  structuredBlocks?: StructuredExcerptBlock[];
  sectionPath?: string[];
  pageRange?: { startPage: number; endPage: number };
  /** Cross-page PDF selection may span pages whose text layer is not currently mounted. */
  incompleteCrossPageTextLayer?: boolean;
  anchorClientX: number;
  anchorClientY: number;
  anchorClientRect?: ClientAnchorRect;
  placement: TextSelectionPlacement;
  pdfLocation?: {
    pageNumber: number;
    endPageIndex?: number;
    boundingRect?: { x: number; y: number; width: number; height: number };
    bbox?: BBox;
    bboxCoordinateSystem?: BBoxCoordinateSystem;
    bboxPageSize?: BBoxPageSize;
    highlightColor?: string;
  };
}

export interface SelectedExcerpt {
  image?: import('./noteFigure').NoteFigure;
  text: string;
  source: TextSelectionSource;
  origin?: SelectedExcerptOrigin;
  blockId?: string;
  blockIds?: string[];
  structuredBlocks?: StructuredExcerptBlock[];
  sectionPath?: string[];
  pageRange?: { startPage: number; endPage: number };
  incompleteCrossPageTextLayer?: boolean;
  createdAt: number;
  anchorClientX?: number;
  anchorClientY?: number;
  anchorClientRect?: ClientAnchorRect;
  placement?: TextSelectionPlacement;
  pdfLocation?: TextSelectionPayload["pdfLocation"];
}

export interface OpenAICompatibleSummaryOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  apiMode?: OpenAICompatibleApiMode;
  temperature?: number;
  contextWindow?: number;
  maxOutputTokens?: number;
  reasoningEffort?: ModelReasoningEffort;
  responseLanguage?: string;
  additionalInstructions?: string;
  title: string;
  authors?: string;
  year?: string;
  outputLanguage?: string;
  blocks: SummaryBlockInput[];
  documentText?: string;
}

export interface OpenAICompatibleQaOptions {
  researchSkillId?: string;
  customResearchSkills?: QaResearchSkill[];
  synthesisMapReduce?: boolean;
  synthesisSources?: DocumentChatCitation[];
  question?: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  apiMode?: OpenAICompatibleApiMode;
  answerRenderMode?: DocumentChatRenderMode;
  temperature?: number;
  maxOutputTokens?: number;
  reasoningEffort?: ModelReasoningEffort;
  responseLanguage?: string;
  additionalInstructions?: string;
  directiveContext?: string;
  qaScopeMode?: ReaderQaScopeMode;
  isLongDocument?: boolean;
  pageCount?: number;
  totalChunkCount?: number;
  docType?: RagLongDocType;
  lockedSectionTitle?: string;
  lockedSectionContent?: string;
  lockedSectionPrefix?: string;
  adaptiveRetrieval?: {
    enabled: boolean;
    maxRounds?: number;
    maxToolCalls?: number;
    maxEvidenceTokens?: number;
    contextWindow?: number;
    supportsVision?: boolean;
    scopeMode?: ReaderQaScopeMode;
    currentDocumentKey?: string;
    allowedPaperIds?: string[];
    scopePapers?: Array<Record<string, unknown>>;
    embedding?: Record<string, unknown>;
    seedCitations?: DocumentChatCitation[];
    fallbackMessages?: DocumentChatMessage[];
    isLongDocument?: boolean;
    pageCount?: number;
    docType?: RagLongDocType;
    structureConfidence?: number;
    outlinePreferred?: boolean;
    selectedNodeIds?: string[];
    selectedSectionPathPrefix?: string;
    lockedSectionTitle?: string;
    lockedSectionContent?: string;
    lockedSectionPrefix?: string;
    rewrittenQuery?: string;
    includeLongDocTools?: boolean;
  };
  title: string;
  authors?: string;
  year?: string;
  excerptText?: string;
  documentText?: string;
  blocks: SummaryBlockInput[];
  messages: DocumentChatMessage[];
}

export interface ZoteroLibraryItem {
  itemKey: string;
  title: string;
  creators: string;
  year: string;
  itemType: string;
  doi?: string;
  publication?: string;
  volume?: string;
  issue?: string;
  pages?: string;
  issn?: string;
  isbn?: string;
  publisher?: string;
  institution?: string;
  reportNumber?: string;
  abstractNote?: string;
  abstractText?: string;
  url?: string;
  language?: string;
  extra?: string;
  tags?: string[];
  itemTags?: string[];
  authors?: Array<{
    name: string;
    givenName?: string;
    familyName?: string;
    affiliation?: string;
    orcid?: string;
  }>;
  attachmentKey?: string;
  attachmentTitle?: string;
  attachmentFilename?: string;
  localPdfPath?: string;
  /** 文献库中附加的翻译版 PDF（retainpdf 输出，页码与原版对应）的本地路径 */
  translatedPdfPath?: string;
  translatedAttachmentId?: string;
}

export interface ZoteroCollection {
  collectionKey: string;
  name: string;
  parentCollectionKey?: string | null;
  itemCount: number;
}

export interface ZoteroLocalSyncSnapshot {
  candidates: ZoteroLibraryItem[];
  allItems: ZoteroLibraryItem[];
  collections: ZoteroCollection[];
  collectionKeysByItemKey: Record<string, string[]>;
  itemsByCollectionKey: Record<string, ZoteroLibraryItem[]>;
  unfiledItems: ZoteroLibraryItem[];
  snapshotsCreated: number;
}

export interface ZoteroKeyInfo {
  userId: string;
  username?: string;
}

export interface ZoteroDownloadResult {
  path: string;
  filename: string;
}

export type WorkspaceItemSource =
  | "zotero-local"
  | "standalone"
  | "native-library";

export interface WorkspaceItem extends ZoteroLibraryItem {
  source: WorkspaceItemSource;
  workspaceId: string;
  groupKey: string;
  /** PDF files explicitly registered on the native library paper. */
  primaryAttachmentId?: string | null;
  activeAttachmentId?: string;
  sourceRevision?: number;
  sourcePaused?: boolean;
  pdfVariants?: Array<{
    path: string;
    name: string;
    role: string;
    language?: string | null;
    variant?: string | null;
    attachmentId?: string;
    contentHash?: string | null;
    pageCount?: number | null;
    label?: string | null;
  }>;
  /** 文献级 RAG 成员。false 表示已移出本地知识库；缺省按可能加入处理。 */
  ragEnabled?: boolean;
}

export type ReaderFontFamily = "sans" | "serif";

export type PdfReadingAppearance = "original" | "dim" | "sepia" | "dark-invert";

export interface PdfAreaCaptureResult {
  pageIndex: number;
  pageNumber: number;
  bbox: BBox;
  dataUrl: string;
  mimeType: string;
  byteSize: number;
  fileName: string;
}

export type MineruModelVersion = "vlm" | "pipeline";

export type MineruOcrMode = "auto" | "force";

export interface MineruParseOverrides {
  modelVersion?: MineruModelVersion;
  language?: string;
  ocrMode?: MineruOcrMode;
}

export interface ReaderSettings {
  uiLanguage: UiLanguage;
  autoLoadSiblingJson: boolean;
  autoMineruParse: boolean;
  autoGenerateSummary: boolean;
  localRagEnabled: boolean;
  localRagTopK: number;
  /** 多轮追问条件触发 Query 改写；默认开启。 */
  qaQueryRewriteEnabled: boolean;
  /** QA 默认检索模式；每个阅读标签页可单独覆盖。 */
  qaRetrievalMode: QaRetrievalMode;
  /** 自适应检索最大轮数（2–6）。 */
  qaMaxRounds: number;
  ragSourceMode: RagSourceMode;
  ragVectorQuantization?: RagVectorQuantization;
  /** MinerU 解析完成后自动把该文献纳入本地索引；默认开。 */
  ragAutoIndexAfterParse: boolean;
  /** 失败索引自动重试；默认关，避免隐式产生 embedding 费用。 */
  ragAutoRetryFailed: boolean;
  ragAutoRetryMaxAttempts: number;
  ragAutoRetryIntervalMinutes: number;
  libraryBatchConcurrency: number;
  showLibraryReadingHeatmap: boolean;
  enablePdfReadingHeatmap: boolean;
  enableSelectionTranslation: boolean;
  highlightSelectionTranslation: boolean;
  enablePdfParagraphTranslationPopover: boolean;
  autoTranslateSelection: boolean;
  smoothScroll: boolean;
  compactReading: boolean;
  /** D5：阅读器正文字体（默认无衬线，可切换学术衬线）。 */
  readerFontFamily: ReaderFontFamily;
  /** FEAT-04a：PDF 阅读外观滤镜（仅作用于 .canvasWrapper，不反色高亮/批注）。 */
  pdfReadingAppearance: PdfReadingAppearance;
  showBlockMeta: boolean;
  hidePageDecorationsInBlockView: boolean;
  softPageShadow: boolean;
  mineruApiBaseUrl: string;
  /** D2：MinerU 解析模型（vlm / pipeline）。 */
  mineruModelVersion: MineruModelVersion;
  /** D2：MinerU 识别语言（auto / ch / en / japan / korean / french / german 等）。 */
  mineruLanguage: string;
  /** D2：MinerU OCR 策略（auto 常规失败后切 OCR / force 强制 OCR）。 */
  mineruOcrMode: MineruOcrMode;
  mineruCacheDir: string;
  remotePdfDownloadDir: string;
  translationBatchSize: number;
  translationConcurrency: number;
  translationRequestsPerMinute: number;
  translationBaseUrl: string;
  translationModel: string;
  summaryBaseUrl: string;
  summaryModel: string;
  translationModelPresetId: string;
  selectionTranslationModelPresetId: string;
  summaryModelPresetId: string;
  reviewModelPresetId: string;
  embeddingBaseUrl: string;
  embeddingModel: string;
  embeddingDimensions: number | null;
  embeddingRequestTimeoutSeconds: number;
  embeddingBatchSize: number;
  ragEmbeddingConcurrency: number;
  rerankEnabled: boolean;
  rerankProvider: RerankProvider;
  rerankBaseUrl: string;
  rerankModel: string;
  rerankLlmFallbackEnabled: boolean;
  rerankTopN: number;
  modelRuntimeConfigs: Partial<Record<ModelRuntimeRole, ModelRuntimeConfig>>;
  ragEmbeddingModelPresetId: string;
  summarySourceMode: SummarySourceMode;
  summaryOutputLanguage: string;
  qaSourceMode: QaSourceMode;
  translationProvider: TranslationProvider;
  selectionTranslationProvider: TranslationProvider;
  translationSourceLanguage: string;
  translationTargetLanguage: string;
  translationDisplayMode: TranslationDisplayMode;
  /** 翻译术语表（每行 `原词 => 译词`）。 */
  translationGlossary: string;
  /** 翻译领域风格规则。 */
  translationStyleRules: string;
  /** 问答补充指令（追加在核心契约之后）。 */
  qaAdditionalInstructions: string;
  /** 概览补充指令（追加在核心契约之后）。 */
  summaryAdditionalInstructions: string;
  /** 笔记提炼输出语言偏好：follow-excerpt / follow-ui / Simplified Chinese / English 等。 */
  noteDistillOutputLanguage: string;
  /** 侧边会话快捷指令模板（内置 /methods 等，支持增删改）。 */
  qaQuickTemplates: QaQuickPromptTemplate[];
  /** 用户声明式科研模式；只允许通过 qaResearchSkills.cjs 校验后的对象。 */
  qaCustomResearchSkills: QaResearchSkill[];
  qaActivePresetId: string;
  /** 批量/单块 AI 视觉修复偏好（迁移自旧 localStorage）。 */
  aiRepairPresetId: string;
  aiRepairConcurrency: number;
  aiRepairLowReasoning: boolean;
  overviewLowReasoning?: boolean;
  noteCitationStyle: "gbt7714" | "apa7" | "ieee";
  notesVaultAutoSyncEnabled: boolean;
  notesVaultAutoSyncIntervalMinutes: number;
  /** 允许外部 Agent（MCP/CLI）在桌面端运行时并行写入（ADR-0006 Amendment）；默认关闭。 */
  mcpAllowParallelWrite?: boolean;
  /** 用户手动添加的自定义 Skills 同步目录列表（最多 16 项）。 */
  mcpCustomSkillDirs?: string[];
}

export interface ReaderSecrets {
  retainPdfPaddleToken?: string;
  retainPdfMineruToken?: string;
  retainPdfTranslationApiKey?: string;
  openAlexApiKey?: string;
  mineruApiToken: string;
  translationApiKey: string;
  summaryApiKey: string;
  embeddingApiKey: string;
  rerankApiKey: string;
  zoteroApiKey: string;
  zoteroUserId: string;
  qaModelPresets: QaModelPreset[];
}

export interface ReaderConfigFile {
  version: number;
  settings: ReaderSettings;
  secrets?: ReaderSecrets;
  zoteroLocalDataDir: string;
  leftSidebarCollapsed: boolean;
}

export interface PaperHistoryRecord {
  version: number;
  workspaceId: string;
  document: WorkspaceItem;
  lastOpenedAt: number;
  lastUpdatedAt: number;
  lastPdfPath: string;
  pdfScrollPositions: Record<string, PdfScrollPosition>;
  pdfReadingHeatmaps: Record<string, PdfReadingHeatmap>;
  lastMineruPath: string;
  lastActiveBlockId: string | null;
  workspaceStage: WorkspaceStage;
  readingViewMode: ReaderViewMode;
  selectedQaPresetId: string | null;
  selectedQaSessionId: string | null;
  paperSummary: PaperSummary | null;
  paperSummarySourceKey: string;
  workspaceNoteMarkdown: string;
  annotations: PaperAnnotation[];
  qaSessions: DocumentChatSession[];
  qaMessages?: DocumentChatMessage[];
}
