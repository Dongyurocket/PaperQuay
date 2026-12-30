import type {
  PositionedMineruBlock,
  RagDocumentIndexStatus,
  ReaderSettings,
  WorkspaceItem,
} from '../../types/reader';
import { checkRagIndexSource, type RagEmbeddingOptions } from '../../services/rag';
import { ragIndexTaskKey } from '../../services/ragSource';
import {
  readLocalBinaryFile,
  readLocalTextFileIfExists,
  readMineruParseEdits,
  readMineruRepairPatch,
} from '../../services/desktop';
import { applyMineruBlockEdits, sanitizeMineruBlockEdits } from '../../services/parseEdits';
import {
  ensurePreparedSourceIndexed,
  extractLocalPdfDocumentText,
} from '../../services/localRag';
import { flattenMineruPages } from '../../services/mineru';
import { buildMineruMarkdownDocument, extractPdfTextByPdfJs } from '../../services/summarySource';
import { loadMineruMarkdownDocument } from './documentReaderSummarySource';
import { parseMineruPagesOffThread } from './mineruParseWorker';
import { prepareReaderRagDocument } from './readerRag';
import { buildMineruCachePaths } from '../../utils/mineruCache';
import { applyPdfjsRepairPatchToBlocks } from '../../shared/pdfjsBlockRepairCore.cjs';
import { canUseOriginal } from './readerAttachments';

/**
 * MinerU 解析完成后，把文献的 MinerU markdown 源纳入本地 RAG 知识库索引，
 * 让中文文献（以及其他已解析文献）无需先打开阅读器即可被知识库检索。
 *
 * 索引是否可用取决于用户设置：需要启用本地 RAG、检索源包含目标来源、
 * 且已配置 embedding 服务。任一条件不满足时静默跳过。
 *
 * 自动索引只写 mineru-markdown。hybrid / pdf-text 的 pdf-text 来源平时随阅读器问答懒索引；
 * 手动或批量重建（force）必须把未完成的 pdf-text 一并补齐，否则 MinerU 已就绪时
 * 重建会直接返回，文献卡会一直停在「RAG 待索引」。
 */

export interface LibraryRagIndexResult {
  outcome: 'indexed' | 'skipped' | 'failed' | 'excluded';
  errorMessage?: string;
}

function wantsForcedPdfTextIndex(
  mode: ReaderSettings['ragSourceMode'],
  force: boolean | undefined,
) {
  return force === true && (mode === 'pdf-text' || mode === 'hybrid');
}

function mergeLibraryRagIndexResults(results: readonly LibraryRagIndexResult[]): LibraryRagIndexResult {
  const failed = results.find((result) => result.outcome === 'failed');

  if (failed) {
    return failed;
  }

  const excluded = results.find((result) => result.outcome === 'excluded');

  if (excluded) {
    return excluded;
  }

  if (results.some((result) => result.outcome === 'indexed')) {
    return { outcome: 'indexed' };
  }

  return { outcome: 'skipped' };
}

export function resolveLibraryRagEmbeddingOptions(
  settings: Pick<
    ReaderSettings,
    | 'localRagEnabled'
    | 'ragSourceMode'
    | 'embeddingBaseUrl'
    | 'embeddingModel'
    | 'embeddingDimensions'
    | 'embeddingRequestTimeoutSeconds'
  >,
  embeddingApiKey: string,
): RagEmbeddingOptions | null {
  if (!settings.localRagEnabled || settings.ragSourceMode === 'off') {
    return null;
  }

  const baseUrl = settings.embeddingBaseUrl.trim();
  const model = settings.embeddingModel.trim();
  const apiKey = embeddingApiKey.trim();

  if (!baseUrl || !model || !apiKey) {
    return null;
  }

  return {
    baseUrl,
    apiKey,
    model,
    dimensions: settings.embeddingDimensions,
    timeoutSeconds: settings.embeddingRequestTimeoutSeconds,
  };
}

function indexSource(
  item: WorkspaceItem,
  documentKey: string,
  sourceType: 'pdf-text' | 'mineru-markdown',
  rebuild?: boolean,
) {
  return { documentKey, sourceType, sourceRevision: item.sourceRevision, rebuild: rebuild === true };
}

async function indexLibraryPaperPdfTextSource(input: {
  rebuild?: boolean;
  item: WorkspaceItem;
  settings: Pick<ReaderSettings, 'ragSourceMode' | 'embeddingBatchSize'> & {
    ragEmbeddingConcurrency?: number;
  };
  embedding: RagEmbeddingOptions;
  force?: boolean;
  signal?: AbortSignal;
  l: <T>(zh: T, en: T) => T;
}): Promise<LibraryRagIndexResult> {
  const pdfPath = input.item.localPdfPath?.trim() ?? '';

  if (!pdfPath) {
    return {
      outcome: 'failed',
      errorMessage: input.l(
        '缺少 PDF，无法补齐 pdf-text 索引',
        'No PDF is available to finish the pdf-text index',
      ),
    };
  }

  let pdfDocumentText = '';

  try {
    // 优先经主进程流式分页提取（突破 64 MiB base64 IPC 上限）；非桌面/单测环境自动回退旧路径。
    pdfDocumentText = await extractLocalPdfDocumentText(pdfPath, {
      signal: input.signal,
      fallbackExtractFn: async (targetPath) =>
        extractPdfTextByPdfJs(await readLocalBinaryFile(targetPath)),
    });
  } catch (error) {
    if (input.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);

    return {
      outcome: 'failed',
      errorMessage: input.l(
        `读取 PDF 文本失败：${message}`,
        `Failed to read PDF text: ${message}`,
      ),
    };
  }

  const preparedDocument = prepareReaderRagDocument({
    item: input.item,
    settings: input.settings,
    mineruBlocks: [],
    mineruDocumentText: '',
    pdfDocumentText,
  });
  const pdfSource = preparedDocument.sources.find((source) => source.sourceType === 'pdf-text');

  if (!pdfSource) {
    return {
      outcome: 'failed',
      errorMessage: input.l(
        'PDF 未提取到可用文本，pdf-text 索引无法完成',
        'No usable PDF text was extracted, so the pdf-text index cannot be finished',
      ),
    };
  }

  const source = indexSource(input.item, preparedDocument.documentKey, 'pdf-text', input.rebuild);
  const result = await ensurePreparedSourceIndexed({
    documentKey: ragIndexTaskKey(source.documentKey, source),
    title: preparedDocument.title,
    sourceType: pdfSource.sourceType,
    sourceSignature: pdfSource.sourceSignature,
    extractorVersion: pdfSource.extractorVersion,
    chunks: pdfSource.chunks,
    embedding: source.sourceRevision == null ? input.embedding : { ...input.embedding, indexSource: source },
    batchSize: Math.max(1, input.settings.embeddingBatchSize || 24),
    concurrency: input.settings.ragEmbeddingConcurrency,
    force: input.rebuild === true || input.force,
    signal: input.signal,
  });

  if (result.outcome === 'failed' || result.outcome === 'excluded') {
    return { outcome: result.outcome, errorMessage: result.errorMessage };
  }

  return { outcome: result.outcome === 'ready' ? 'indexed' : 'skipped' };
}

/** 解析编辑按解析目录归档，与阅读器使用同一条路径（见 useReaderDocument）。 */
function resolveParseEditPath(
  mineruPath: string,
  item: WorkspaceItem,
  mineruCacheDir: string,
): string {
  const trimmed = mineruPath.trim();

  if (trimmed && !trimmed.startsWith('cloud:')) {
    const separatorIndex = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));

    return separatorIndex > 0 ? trimmed.slice(0, separatorIndex) : '';
  }

  // 云端解析的阅读器把编辑存放在 MinerU 缓存目录，索引必须读取同一位置。
  if (mineruCacheDir.trim()) {
    return buildMineruCachePaths(mineruCacheDir.trim(), item).directory;
  }

  return '';
}

export interface ParseMineruBlocksForIndexingOptions {
  sourcePath?: string;
  parseMineruPages?: typeof parseMineruPagesOffThread;
}

/**
 * 复用 mineruParseWorker 异步在 Web Worker 中解析 MinerU JSON 并展平为块列表，
 * 避免 15–30 MB 的长文档 content_list_v2.json 在索引阶段阻塞渲染主线程；
 * 当 Worker 不可用（例如 Node 单测环境）时由 parseMineruPagesOffThread 自动回退至同步解析。
 */
export async function parseMineruBlocksForIndexing(
  payload: string | unknown,
  options?: ParseMineruBlocksForIndexingOptions,
): Promise<PositionedMineruBlock[]> {
  const parseFn = options?.parseMineruPages ?? parseMineruPagesOffThread;
  const pages = await parseFn(payload, { sourcePath: options?.sourcePath });
  return flattenMineruPages(pages);
}

export interface PreparedLibraryMineruSource {
  documentKey: string;
  title: string;
  mineruSource: ReturnType<typeof prepareReaderRagDocument>['sources'][number] | null;
  hasPdfjsRepairPatch: boolean;
  hasParseEdits: boolean;
}

export interface PrepareLibraryMineruDeps {
  readRepairPatch?: typeof readMineruRepairPatch;
  readParseEdits?: typeof readMineruParseEdits;
  readTextFile?: typeof readLocalTextFileIfExists;
  parseMineruPages?: typeof parseMineruPagesOffThread;
}

function collectCandidateMineruDiskPaths(input: {
  contentJsonPath?: string | null;
  mineruPath?: string;
  middleJsonPath?: string | null;
}): string[] {
  const candidates = [
    input.contentJsonPath,
    input.mineruPath,
    input.middleJsonPath,
  ];
  const seen = new Set<string>();
  const resolved: string[] = [];
  for (const raw of candidates) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed || trimmed.startsWith('cloud:') || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    resolved.push(trimmed);
  }
  return resolved;
}

async function resolveBlocksForLibraryIndexing(input: {
  blocks?: PositionedMineruBlock[];
  contentJsonText?: string | null;
  contentJsonPath?: string | null;
  mineruPath?: string;
  middleJsonPath?: string | null;
  readTextFile: typeof readLocalTextFileIfExists;
  parseMineruPages: typeof parseMineruPagesOffThread;
}): Promise<{ blocks: PositionedMineruBlock[]; resolvedMineruPath: string }> {
  const fallbackPath =
    input.mineruPath?.trim()
    || input.contentJsonPath?.trim()
    || input.middleJsonPath?.trim()
    || '';

  if (Array.isArray(input.blocks) && input.blocks.length > 0) {
    return { blocks: input.blocks, resolvedMineruPath: fallbackPath };
  }

  if (typeof input.contentJsonText === 'string' && input.contentJsonText.trim()) {
    const parsedBlocks = await parseMineruBlocksForIndexing(input.contentJsonText, {
      sourcePath: fallbackPath || undefined,
      parseMineruPages: input.parseMineruPages,
    });
    return { blocks: parsedBlocks, resolvedMineruPath: fallbackPath };
  }

  const diskPaths = collectCandidateMineruDiskPaths(input);
  for (const diskPath of diskPaths) {
    let rawJsonText: string | null = null;
    try {
      rawJsonText = await input.readTextFile(diskPath);
    } catch {
      rawJsonText = null;
    }
    if (!rawJsonText?.trim()) {
      continue;
    }
    try {
      const parsedBlocks = await parseMineruBlocksForIndexing(rawJsonText, {
        sourcePath: diskPath,
        parseMineruPages: input.parseMineruPages,
      });
      if (parsedBlocks.length > 0) {
        return { blocks: parsedBlocks, resolvedMineruPath: diskPath };
      }
    } catch {
      // 当前候选 JSON 解析失败时继续尝试后续候选路径（例如回退到 middle.json）。
    }
  }

  return { blocks: input.blocks ?? [], resolvedMineruPath: fallbackPath };
}

/**
 * 纯本地计算当前文献的 MinerU RAG 分块与内容签名（不触发任何远程 Embedding 请求），
 * 同时叠加 PDF.js 修复补丁与手工 parse-edits，供索引写入与「检查受解析更新影响的索引」复用。
 * 支持直接传入已展平 blocks，或传入 raw JSON / 磁盘路径交付产物（deliveredByPath）并经 Worker 异步解析。
 */
export async function prepareLibraryPaperMineruSource(input: {
  item: WorkspaceItem;
  settings: Pick<
    ReaderSettings,
    | 'ragSourceMode'
    | 'mineruCacheDir'
  >;
  blocks?: PositionedMineruBlock[];
  mineruPath?: string;
  contentJsonText?: string | null;
  contentJsonPath?: string | null;
  middleJsonPath?: string | null;
  markdownText?: string | null;
  markdownPath?: string | null;
  l: <T>(zh: T, en: T) => T;
  deps?: PrepareLibraryMineruDeps;
}): Promise<PreparedLibraryMineruSource> {
  const readRepairPatch = input.deps?.readRepairPatch ?? readMineruRepairPatch;
  const readParseEdits = input.deps?.readParseEdits ?? readMineruParseEdits;
  const readTextFile = input.deps?.readTextFile ?? readLocalTextFileIfExists;
  const parseMineruPages = input.deps?.parseMineruPages ?? parseMineruPagesOffThread;

  const { blocks: rawBlocks, resolvedMineruPath } = await resolveBlocksForLibraryIndexing({
    blocks: input.blocks,
    contentJsonText: input.contentJsonText,
    contentJsonPath: input.contentJsonPath,
    mineruPath: input.mineruPath,
    middleJsonPath: input.middleJsonPath,
    readTextFile,
    parseMineruPages,
  });

  // PDF.js 派生补丁位于 raw MinerU JSON 与手工 parse-edits 之间。
  let effectiveBlocks = rawBlocks;
  let hasPdfjsRepairPatch = false;
  let hasParseEdits = false;
  const parseEditPath = resolveParseEditPath(resolvedMineruPath, input.item, input.settings.mineruCacheDir);

  if (parseEditPath) {
    try {
      const rawPath = resolvedMineruPath.trim();
      const pathFileName = rawPath.split(/[\\/]/).pop()?.toLowerCase() ?? '';
      const contentFileName = pathFileName === 'content_list.json'
        ? 'content_list.json'
        : 'content_list_v2.json';
      const sidecar = await readRepairPatch(parseEditPath);
      const patch = sidecar.patch as {
        schemaVersion?: number;
        sourceSignature?: string;
      } | null;
      if (
        patch?.schemaVersion === 1
        && patch.sourceSignature === sidecar.sourceSignature
        && sidecar.sourceSignature.startsWith(`${contentFileName}:`)
      ) {
        effectiveBlocks = rawBlocks.map((block) =>
          applyPdfjsRepairPatchToBlocks([block], patch, { pageIndex: block.pageIndex })[0]);
        hasPdfjsRepairPatch = effectiveBlocks.some((block, index) => block !== rawBlocks[index]);
      }
    } catch {
      // Sidecar errors must never block indexing; use the raw parsed blocks.
    }
  }

  if (parseEditPath) {
    try {
      const file = await readParseEdits(parseEditPath);
      const { edits } = sanitizeMineruBlockEdits(file.blocks);

      if (Object.keys(edits).length > 0) {
        const applied = applyMineruBlockEdits(effectiveBlocks, edits);

        if (applied.appliedCount > 0) {
          effectiveBlocks = applied.blocks;
          hasParseEdits = true;
        }
      }
    } catch {
      // 编辑读取失败时退回原始解析结果，不阻断索引。
    }
  }

  let resolvedDiskMarkdown = '';
  if (
    !hasParseEdits
    && !hasPdfjsRepairPatch
    && !input.markdownText?.trim()
    && input.markdownPath?.trim()
  ) {
    resolvedDiskMarkdown = (await readTextFile(input.markdownPath.trim()).catch(() => null)) ?? '';
  }

  const mineruDocumentText = hasParseEdits
    ? buildMineruMarkdownDocument(effectiveBlocks, resolvedMineruPath)
    : hasPdfjsRepairPatch
      ? buildMineruMarkdownDocument(effectiveBlocks, resolvedMineruPath)
      : input.markdownText?.trim()
        ? input.markdownText
        : resolvedDiskMarkdown.trim()
          ? resolvedDiskMarkdown
          : await loadMineruMarkdownDocument({
              item: input.item,
              flatBlocks: effectiveBlocks,
              mineruPath: resolvedMineruPath,
              mineruCacheDir: input.settings.mineruCacheDir,
              readText: readTextFile,
              buildFallbackMarkdown: buildMineruMarkdownDocument,
              l: input.l,
            }).catch(() => '');

  const preparedDocument = prepareReaderRagDocument({
    item: input.item,
    settings: input.settings,
    mineruBlocks: effectiveBlocks,
    mineruDocumentText,
    pdfDocumentText: '',
  });
  const mineruSource = preparedDocument.sources.find(
    (source) => source.sourceType === 'mineru-markdown',
  ) ?? null;

  return {
    documentKey: preparedDocument.documentKey,
    title: preparedDocument.title,
    mineruSource,
    hasPdfjsRepairPatch,
    hasParseEdits,
  };
}

export interface MineruRagRefreshCheckResult {
  needsRefresh: boolean;
  reason: 'signature-changed' | 'extractor-changed' | 'up-to-date' | 'not-ready' | 'no-content';
  hasPdfjsRepairPatch: boolean;
  hasParseEdits: boolean;
  storedSignature?: string;
  currentSignature?: string;
}

/**
 * Decision D7 (F6)：仅做本地签名与版本比对，识别因 PDF.js U+FFFD 修复、清洗规则或手工编辑
 * 导致当前解析正文与已落盘 RAG 索引签名不一致的文献；绝不发起远程 Embedding 请求。
 */
export async function inspectLibraryPaperMineruRagRefresh(input: {
  item: WorkspaceItem;
  settings: Pick<ReaderSettings, 'ragSourceMode' | 'mineruCacheDir'>;
  blocks?: PositionedMineruBlock[];
  mineruPath?: string;
  contentJsonText?: string | null;
  contentJsonPath?: string | null;
  middleJsonPath?: string | null;
  markdownText?: string | null;
  markdownPath?: string | null;
  existingStatuses: readonly RagDocumentIndexStatus[] | undefined;
  l: <T>(zh: T, en: T) => T;
  deps?: PrepareLibraryMineruDeps;
}): Promise<MineruRagRefreshCheckResult> {
  const existing = (input.existingStatuses ?? []).find(
    (entry) => entry.sourceType === 'mineru-markdown' && entry.status === 'ready',
  );
  if (!existing) {
    return {
      needsRefresh: false,
      reason: 'not-ready',
      hasPdfjsRepairPatch: false,
      hasParseEdits: false,
    };
  }

  const prepared = await prepareLibraryPaperMineruSource({
    item: input.item,
    settings: input.settings,
    blocks: input.blocks,
    mineruPath: input.mineruPath,
    contentJsonText: input.contentJsonText,
    contentJsonPath: input.contentJsonPath,
    middleJsonPath: input.middleJsonPath,
    markdownText: input.markdownText,
    markdownPath: input.markdownPath,
    l: input.l,
    deps: input.deps,
  });
  if (!prepared.mineruSource) {
    return {
      needsRefresh: false,
      reason: 'no-content',
      hasPdfjsRepairPatch: prepared.hasPdfjsRepairPatch,
      hasParseEdits: prepared.hasParseEdits,
    };
  }

  if ((existing.extractorVersion ?? '') !== (prepared.mineruSource.extractorVersion ?? '')) {
    return {
      needsRefresh: true,
      reason: 'extractor-changed',
      hasPdfjsRepairPatch: prepared.hasPdfjsRepairPatch,
      hasParseEdits: prepared.hasParseEdits,
      storedSignature: existing.sourceSignature,
      currentSignature: prepared.mineruSource.sourceSignature,
    };
  }

  if (existing.sourceSignature !== prepared.mineruSource.sourceSignature) {
    return {
      needsRefresh: true,
      reason: 'signature-changed',
      hasPdfjsRepairPatch: prepared.hasPdfjsRepairPatch,
      hasParseEdits: prepared.hasParseEdits,
      storedSignature: existing.sourceSignature,
      currentSignature: prepared.mineruSource.sourceSignature,
    };
  }

  return {
    needsRefresh: false,
    reason: 'up-to-date',
    hasPdfjsRepairPatch: prepared.hasPdfjsRepairPatch,
    hasParseEdits: prepared.hasParseEdits,
    storedSignature: existing.sourceSignature,
    currentSignature: prepared.mineruSource.sourceSignature,
  };
}

export async function indexLibraryPaperMineruSource(input: {
  item: WorkspaceItem;
  /** Explicit consent to resume this PDF revision. Force only bypasses failure cooldown. */
  rebuild?: boolean;
  settings: Pick<
    ReaderSettings,
    | 'localRagEnabled'
    | 'ragSourceMode'
    | 'embeddingBaseUrl'
    | 'embeddingModel'
    | 'embeddingDimensions'
    | 'embeddingRequestTimeoutSeconds'
    | 'embeddingBatchSize'
    | 'mineruCacheDir'
  > & { ragEmbeddingConcurrency?: number };
  embeddingApiKey: string;
  blocks?: PositionedMineruBlock[];
  mineruPath?: string;
  contentJsonText?: string | null;
  contentJsonPath?: string | null;
  middleJsonPath?: string | null;
  /** 新鲜解析结果中已有的 markdown 文本；缺省时回退读取缓存的 full.md。 */
  markdownText?: string | null;
  /** 路径交付模式下落盘的 full.md 路径。 */
  markdownPath?: string | null;
  /** 手动触发时传 true：绕过失败冷却与内存失败缓存，立即重试。 */
  force?: boolean;
  /** 自动批处理使用：旧签名索引保持不动，避免整库重嵌入。 */
  skipIfSignatureMismatch?: boolean;
  signal?: AbortSignal;
  l: <T>(zh: T, en: T) => T;
  deps?: PrepareLibraryMineruDeps;
}): Promise<LibraryRagIndexResult> {
  if (input.item.ragEnabled === false) {
    return { outcome: 'excluded' };
  }

  const { item, rebuild } = input;
  if (item.primaryAttachmentId === null
      || (item.activeAttachmentId && item.activeAttachmentId !== item.primaryAttachmentId)
      || (rebuild && item.sourceRevision == null)
      || (item.sourcePaused && !rebuild)) {
    return { outcome: 'skipped' };
  }

  const embedding = resolveLibraryRagEmbeddingOptions(input.settings, input.embeddingApiKey);

  if (!embedding) {
    return { outcome: 'skipped' };
  }

  if (item.source === 'native-library' && item.sourceRevision != null) {
    await checkRagIndexSource(indexSource(item, item.itemKey, 'pdf-text', rebuild));
  }
  const prepared = await prepareLibraryPaperMineruSource({
    item: input.item,
    settings: input.settings,
    blocks: input.blocks,
    mineruPath: input.mineruPath,
    contentJsonText: input.contentJsonText,
    contentJsonPath: input.contentJsonPath,
    middleJsonPath: input.middleJsonPath,
    markdownText: input.markdownText,
    markdownPath: input.markdownPath,
    l: input.l,
    deps: input.deps,
  });
  const results: LibraryRagIndexResult[] = [];
  const mineruSource = prepared.mineruSource;
  const includePdfText =
    wantsForcedPdfTextIndex(input.settings.ragSourceMode, input.force || rebuild)
    || (input.settings.ragSourceMode === 'mineru-preferred' && !mineruSource);

  if (!mineruSource && !includePdfText) {
    return { outcome: 'skipped' };
  }

  if (mineruSource) {
    // embedding 与索引写入失败已在内部记录状态并冷却，返回 failed；
    // 状态查询等前置 IPC 异常仍可能抛出，由调用方兜底展示。
    const source = indexSource(item, prepared.documentKey, 'mineru-markdown', rebuild);
    const result = await ensurePreparedSourceIndexed({
      documentKey: ragIndexTaskKey(source.documentKey, source),
      title: prepared.title,
      sourceType: mineruSource.sourceType,
      sourceSignature: mineruSource.sourceSignature,
      extractorVersion: mineruSource.extractorVersion,
      chunks: mineruSource.chunks,
      embedding: source.sourceRevision == null ? embedding : { ...embedding, indexSource: source },
      batchSize: Math.max(1, input.settings.embeddingBatchSize || 24),
      concurrency: input.settings.ragEmbeddingConcurrency,
      force: input.rebuild === true || input.force,
      skipIfSignatureMismatch: input.skipIfSignatureMismatch,
      signal: input.signal,
    });

    if (result.outcome === 'failed' || result.outcome === 'excluded') {
      return { outcome: result.outcome, errorMessage: result.errorMessage };
    }

    results.push({ outcome: result.outcome === 'ready' ? 'indexed' : 'skipped' });
  }

  if (includePdfText) {
    results.push(await indexLibraryPaperPdfTextSource({
      item: input.item,
      settings: input.settings,
      embedding,
      rebuild,
      force: input.rebuild === true || input.force,
      signal: input.signal,
      l: input.l,
    }));
  }

  return mergeLibraryRagIndexResults(results);
}

export interface ScheduleLibraryItemRagIndexingInput {
  item: WorkspaceItem;
  settings: Pick<
    ReaderSettings,
    | 'localRagEnabled'
    | 'ragSourceMode'
    | 'ragAutoIndexAfterParse'
    | 'embeddingBaseUrl'
    | 'embeddingModel'
    | 'embeddingDimensions'
    | 'embeddingRequestTimeoutSeconds'
    | 'embeddingBatchSize'
    | 'mineruCacheDir'
  > & { ragEmbeddingConcurrency?: number };
  embeddingApiKey: string;
  blocks?: PositionedMineruBlock[];
  mineruPath?: string;
  contentJsonText?: string | null;
  contentJsonPath?: string | null;
  middleJsonPath?: string | null;
  markdownText?: string | null;
  markdownPath?: string | null;
  force?: boolean;
  skipIfSignatureMismatch?: boolean;
  signal?: AbortSignal;
  l: <T>(zh: T, en: T) => T;
  onIndexed?: (item: WorkspaceItem) => void;
  onError?: (error: unknown, item: WorkspaceItem) => void;
  deps?: PrepareLibraryMineruDeps;
}

/**
 * 统一判定某篇已解析文献是否允许在解析后自动纳入本地 RAG 索引（S5）。
 */
export function canAutoIndexParsedLibraryItem(
  item: WorkspaceItem,
  settings: Pick<ReaderSettings, 'ragAutoIndexAfterParse'>,
): boolean {
  return (
    settings.ragAutoIndexAfterParse !== false
    && canUseOriginal(item)
    && item.ragEnabled !== false
  );
}

/**
 * 批量解析、单篇文库解析与阅读器单篇解析共用的解析后自动 RAG 入库调度器（S5）。
 * 严格校验 `settings.ragAutoIndexAfterParse !== false && canUseOriginal(item) && item.ragEnabled !== false`。
 */
export function scheduleLibraryItemRagIndexing(
  input: ScheduleLibraryItemRagIndexingInput,
): Promise<LibraryRagIndexResult> | null {
  if (!canAutoIndexParsedLibraryItem(input.item, input.settings)) {
    return null;
  }

  return indexLibraryPaperMineruSource({
    item: input.item,
    settings: input.settings,
    embeddingApiKey: input.embeddingApiKey,
    blocks: input.blocks,
    mineruPath: input.mineruPath,
    contentJsonText: input.contentJsonText,
    contentJsonPath: input.contentJsonPath,
    middleJsonPath: input.middleJsonPath,
    markdownText: input.markdownText,
    markdownPath: input.markdownPath,
    force: input.force,
    skipIfSignatureMismatch: input.skipIfSignatureMismatch,
    signal: input.signal,
    l: input.l,
    deps: input.deps,
  })
    .then((result) => {
      if (result.outcome === 'indexed') {
        input.onIndexed?.(input.item);
      }
      return result;
    })
    .catch((error) => {
      input.onError?.(error, input.item);
      return {
        outcome: 'failed' as const,
        errorMessage: error instanceof Error ? error.message : String(error),
      };
    });
}
