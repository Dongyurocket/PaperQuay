import {
  readLocalTextFileIfExists,
  runMineruCloudParse,
  type MineruCloudParseOptions,
  type MineruCloudParseResult,
} from '../../services/desktop';
import {
  parseMineruPages,
  parseMineruMarkdownPages,
  flattenMineruPages,
  extractTextFromMineruBlock,
  extractTableHtmlFromMineruBlock,
  extractMineruAssetPathFromBlock,
  mineruApiRequiresToken,
} from '../../services/mineru';
import { isPageDecorationBlockType } from '../../shared/typographyNormalize.cjs';
import type {
  MineruModelVersion,
  MineruOcrMode,
  MineruPage,
  PositionedMineruBlock,
} from '../../types/reader';
import type { ParseMineruOffThreadOptions, ParseMineruResult } from './mineruParseWorker';
import type { MineruOutlineIndexItem } from './mineruSegments';
import type { PdfTextHealthReport } from './pdfHealthProbe';

export const DELIVERED_ARTIFACT_MISSING_CODE = 'DELIVERED_ARTIFACT_MISSING';
export const DELIVERED_ARTIFACT_PATH_UNSAFE_CODE = 'DELIVERED_ARTIFACT_PATH_UNSAFE';
export const LARGE_MINERU_JSON_THRESHOLD_BYTES = 1024 * 1024;

export interface MineruParseWithFallbackResult {
  result: MineruCloudParseResult;
  jsonText: string;
  blockCount: number;
  usedOcr: boolean;
  resolvedLanguage: string;
  modelVersion: MineruModelVersion;
  deliveredByPath?: boolean;
  resolvedJsonPath?: string | null;
  pages?: MineruPage[];
  blocks?: PositionedMineruBlock[];
  outlineIndex?: MineruOutlineIndexItem[];
  hasReplacementChar?: boolean;
}

export interface ValidMineruSourceSelection {
  jsonText: string;
  blockCount: number;
  pages: MineruPage[];
  blocks: PositionedMineruBlock[];
  outlineIndex?: MineruOutlineIndexItem[];
  hasReplacementChar?: boolean;
}

/** 当前唯一的结构识别引擎标签。缓存契约统一为 MinerU。 */
export const PARSE_ENGINE_LABEL = 'MinerU';

/** 缺少 MinerU 凭据时返回提示文案，否则返回 null。 */
export function getMissingMineruCredentialMessage(
  mineruApiToken: string,
  mineruApiBaseUrl?: string,
): string | null {
  if (!mineruApiRequiresToken(mineruApiBaseUrl)) {
    return null;
  }
  return mineruApiToken.trim() ? null : '缺少 MinerU API Token';
}

/**
 * 结合 PDF 首页样本文本快速推断 MinerU `language` 参数（`'ch'` / `'en'`）。
 * 中文字符达到一定数量与占比时优先 `'ch'`，纯英文论文返回 `'en'`，样本不足回退 `'ch'`。
 */
export function detectMineruLanguageFromText(sampleText: string): 'ch' | 'en' {
  const trimmed = sampleText.trim();
  if (!trimmed) {
    return 'ch';
  }
  const cjkCount = (trimmed.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latinCount = (trimmed.match(/[A-Za-z]/g) ?? []).length;
  const totalAlpha = cjkCount + latinCount;
  if (totalAlpha === 0) {
    return 'ch';
  }
  if (totalAlpha >= 20) {
    return cjkCount / totalAlpha >= 0.08 ? 'ch' : 'en';
  }
  return 'ch';
}

/** 判断异常是否属于主动取消/中止。 */
export function isMineruAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const candidate = error as { name?: unknown; code?: unknown; message?: unknown };
  if (candidate.name === 'AbortError' || candidate.code === 'MINERU_PARSE_CANCELLED') {
    return true;
  }
  return typeof candidate.message === 'string'
    && /\b(MINERU_PARSE_CANCELLED|MinerU parse (?:aborted|cancelled))\b/i.test(candidate.message);
}

function normalizeComparableFsPath(rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0')) {
    return null;
  }
  // 拒绝 UNC 网络路径与相对路径，仅接受 POSIX/Windows 绝对路径。
  if (/^\\\\|^\/\//.test(trimmed)) {
    return null;
  }
  const isWindowsDrive = /^[A-Za-z]:[\\/]/.test(trimmed);
  const isPosixAbsolute = trimmed.startsWith('/');
  if (!isWindowsDrive && !isPosixAbsolute) {
    return null;
  }
  const slashPath = trimmed.replace(/\\/g, '/');
  const rawSegments = slashPath.split('/');
  // 严格拒绝任何显式 ".." 路径穿越段。
  if (rawSegments.some((segment) => segment === '..')) {
    return null;
  }
  const normalizedSegments: string[] = [];
  for (let i = 0; i < rawSegments.length; i += 1) {
    const seg = rawSegments[i];
    if (i === 0 && isWindowsDrive) {
      normalizedSegments.push(seg.toLowerCase());
      continue;
    }
    if (!seg || seg === '.') {
      continue;
    }
    normalizedSegments.push(isWindowsDrive ? seg.toLowerCase() : seg);
  }
  if (isWindowsDrive) {
    return normalizedSegments.join('/');
  }
  return `/${normalizedSegments.join('/')}`;
}

/**
 * 校验路径交付的 MinerU 产物是否位于已授权缓存根目录内，严格拒绝 `..` 与路径逃逸。
 */
export function isAuthorizedMineruArtifactPath(
  artifactPath: string | null | undefined,
  authorizedRoots: readonly (string | null | undefined)[],
): boolean {
  if (typeof artifactPath !== 'string' || !artifactPath.trim()) {
    return false;
  }
  const normalizedTarget = normalizeComparableFsPath(artifactPath);
  if (!normalizedTarget) {
    return false;
  }
  for (const root of authorizedRoots) {
    if (typeof root !== 'string' || !root.trim()) {
      continue;
    }
    const normalizedRoot = normalizeComparableFsPath(root);
    if (!normalizedRoot) {
      continue;
    }
    if (
      normalizedTarget === normalizedRoot
      || normalizedTarget.startsWith(`${normalizedRoot}/`)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 判断某个落盘产物路径是否已位于目标缓存目录内（跳过巨型 JSON/MD 二次 IPC 写盘）。
 */
export function isArtifactAlreadyInCacheDir(
  artifactPath: string | null | undefined,
  targetCacheDir: string | null | undefined,
): boolean {
  if (!targetCacheDir?.trim() || !artifactPath?.trim()) {
    return false;
  }
  return isAuthorizedMineruArtifactPath(artifactPath, [targetCacheDir]);
}

/**
 * 构造写入缓存所需的文本载荷：若产物已落盘在目标缓存目录内，或以 deliveredByPath 交付且已在目标目录，
 * 跳过对应巨型 JSON/Markdown 的二次 IPC 写盘，仅允许调用方写入轻量的 manifest.json。
 */
export function buildMineruCacheWritePayload(
  result: Pick<
    MineruCloudParseResult,
    | 'contentJsonText'
    | 'middleJsonText'
    | 'markdownText'
    | 'contentJsonPath'
    | 'middleJsonPath'
    | 'markdownPath'
    | 'deliveredByPath'
  >,
  targetCacheDir?: string | null,
): {
  contentJsonText: string | null;
  middleJsonText: string | null;
  markdownText: string | null;
  skippedAlreadyCached: boolean;
} {
  const skipContent = isArtifactAlreadyInCacheDir(result.contentJsonPath, targetCacheDir)
    || (result.deliveredByPath === true && !result.contentJsonText?.trim());
  const skipMiddle = isArtifactAlreadyInCacheDir(result.middleJsonPath, targetCacheDir)
    || (result.deliveredByPath === true && !result.middleJsonText?.trim());
  const skipMarkdown = isArtifactAlreadyInCacheDir(result.markdownPath, targetCacheDir)
    || (result.deliveredByPath === true && !result.markdownText?.trim());

  return {
    contentJsonText: skipContent ? null : (result.contentJsonText ?? null),
    middleJsonText: skipMiddle ? null : (result.middleJsonText ?? null),
    markdownText: skipMarkdown ? null : (result.markdownText ?? null),
    skippedAlreadyCached: Boolean(
      isArtifactAlreadyInCacheDir(result.contentJsonPath, targetCacheDir)
      || isArtifactAlreadyInCacheDir(result.middleJsonPath, targetCacheDir)
      || isArtifactAlreadyInCacheDir(result.markdownPath, targetCacheDir),
    ),
  };
}

/** 阅读器、文献库与批量任务共用的 MinerU 云端请求参数。 */
export interface MineruParseRequest {
  requestId?: string;
  reparse?: boolean;
  documentKey?: string;
  pdfPath: string;
  extractDir?: string;
  allowedCacheRoots?: string[];
  mineruApiToken: string;
  mineruApiBaseUrl?: string;
  modelVersion?: MineruModelVersion;
  language?: string;
  ocrMode?: MineruOcrMode;
  sampleText?: string;
  detectSampleText?: () => Promise<string>;
  healthProbe?: PdfTextHealthReport | null;
  detectHealthProbe?: () => Promise<PdfTextHealthReport | null>;
  onAutoOcrSelected?: (report: PdfTextHealthReport) => void;
  timeoutSecs?: number;
  pollIntervalSecs?: number;
}

function hasFastMeaningfulText(block: PositionedMineruBlock): boolean {
  const rawText = (block as { text?: unknown }).text;
  if (typeof rawText === 'string' && rawText.trim().length > 0) {
    return true;
  }
  const content = block.content;
  if (typeof content === 'string') {
    return content.trim().length > 0;
  }
  if (!content || typeof content !== 'object') {
    return false;
  }
  const record = content as Record<string, unknown>;
  if (typeof record.text === 'string' && record.text.trim().length > 0) {
    return true;
  }
  if (typeof record.latex === 'string' && record.latex.trim().length > 0) {
    return true;
  }
  if (typeof record.math_content === 'string' && record.math_content.trim().length > 0) {
    return true;
  }
  for (const listKey of ['paragraph_content', 'title_content', 'list_items'] as const) {
    const items = record[listKey];
    if (!Array.isArray(items)) continue;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (typeof item === 'string' && item.trim().length > 0) {
        return true;
      }
      if (item && typeof item === 'object') {
        const entry = item as Record<string, unknown>;
        if (
          (typeof entry.content === 'string' && entry.content.trim().length > 0)
          || (typeof entry.text === 'string' && entry.text.trim().length > 0)
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

function countMeaningfulBlocks(blocks: readonly PositionedMineruBlock[]): number {
  let count = 0;
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    if (isPageDecorationBlockType(block.type)) {
      continue;
    }
    if (
      hasFastMeaningfulText(block)
      || Boolean(extractTableHtmlFromMineruBlock(block))
      || Boolean(extractMineruAssetPathFromBlock(block))
      || Boolean(extractTextFromMineruBlock(block).trim())
    ) {
      count += 1;
    }
  }
  return count;
}

type OffThreadPayloadParser = (
  payload: string | Uint8Array | unknown,
  options?: ParseMineruOffThreadOptions,
) => Promise<ParseMineruResult>;

async function loadOffThreadPayloadParser(): Promise<OffThreadPayloadParser | null> {
  try {
    const mod = await import('./mineruParseWorker.ts');
    return typeof mod.parseMineruPayloadOffThread === 'function'
      ? mod.parseMineruPayloadOffThread
      : null;
  } catch {
    return null;
  }
}

export function selectValidMineruSource(
  result: Pick<MineruCloudParseResult, 'contentJsonText' | 'middleJsonText' | 'markdownText'>,
): ValidMineruSourceSelection {
  const sources = [result.contentJsonText, result.middleJsonText, result.markdownText];
  for (const [index, source] of sources.entries()) {
    if (!source?.trim()) {
      continue;
    }
    try {
      const pages = index === 2 ? parseMineruMarkdownPages(source) : parseMineruPages(source);
      const blocks = flattenMineruPages(pages);
      const blockCount = countMeaningfulBlocks(blocks);
      if (blockCount > 0) {
        return {
          jsonText: index === 2 ? JSON.stringify(pages) : source,
          blockCount,
          pages,
          blocks,
        };
      }
    } catch {
      // A malformed or empty source can still have a usable sibling artifact.
      continue;
    }
  }
  throw createEmptyResultError();
}

async function parseSingleCandidateAsync(
  source: string,
  kind: 'json' | 'markdown',
  options?: {
    sourcePath?: string;
    preferWorker?: boolean;
    parseOffThread?: OffThreadPayloadParser;
  },
): Promise<ValidMineruSourceSelection | null> {
  if (!source.trim()) {
    return null;
  }
  try {
    if (kind === 'markdown') {
      const pages = parseMineruMarkdownPages(source);
      const blocks = flattenMineruPages(pages);
      const blockCount = countMeaningfulBlocks(blocks);
      if (blockCount > 0) {
        return {
          jsonText: JSON.stringify(pages),
          blockCount,
          pages,
          blocks,
        };
      }
      return null;
    }

    const shouldUseWorker =
      Boolean(options?.parseOffThread)
      || options?.preferWorker === true
      || source.length >= LARGE_MINERU_JSON_THRESHOLD_BYTES;

    if (shouldUseWorker) {
      const offThreadParser = options?.parseOffThread ?? await loadOffThreadPayloadParser();
      if (offThreadParser) {
        const parsed = await offThreadParser(source, { sourcePath: options?.sourcePath });
        const blockCount = countMeaningfulBlocks(parsed.blocks);
        if (blockCount > 0) {
          return {
            jsonText: source,
            blockCount,
            pages: parsed.pages,
            blocks: parsed.blocks,
            outlineIndex: parsed.outlineIndex,
            hasReplacementChar: parsed.hasReplacementChar,
          };
        }
        return null;
      }
    }

    const pages = parseMineruPages(source);
    const blocks = flattenMineruPages(pages);
    const blockCount = countMeaningfulBlocks(blocks);
    if (blockCount > 0) {
      return {
        jsonText: source,
        blockCount,
        pages,
        blocks,
      };
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * 异步校验并解析首个可用的 MinerU 产物：
 * 对大体积（>= 1 MiB）或路径交付的 JSON 走 Worker 离线程一次性解析并透传 `pages`/`blocks`/`outlineIndex`，
 * 避免主线程同步全量展平后再交由 Worker 二次解析。
 */
export async function selectValidMineruSourceAsync(
  result: Pick<MineruCloudParseResult, 'contentJsonText' | 'middleJsonText' | 'markdownText'>,
  options?: {
    sourcePath?: string;
    preferWorker?: boolean;
    parseOffThread?: OffThreadPayloadParser;
  },
): Promise<ValidMineruSourceSelection> {
  const candidates: Array<{ source: string | null | undefined; kind: 'json' | 'markdown' }> = [
    { source: result.contentJsonText, kind: 'json' },
    { source: result.middleJsonText, kind: 'json' },
    { source: result.markdownText, kind: 'markdown' },
  ];

  for (const candidate of candidates) {
    if (!candidate.source?.trim()) {
      continue;
    }
    const selected = await parseSingleCandidateAsync(candidate.source, candidate.kind, options);
    if (selected) {
      return selected;
    }
  }

  throw createEmptyResultError();
}

function createEmptyResultError() {
  return new Error('MinerU returned an empty structured result.');
}

function createDeliveredArtifactError(
  code: typeof DELIVERED_ARTIFACT_MISSING_CODE | typeof DELIVERED_ARTIFACT_PATH_UNSAFE_CODE,
  message: string,
): Error & { code: string } {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  return error;
}

function shouldRetryWithOcr(error: unknown) {
  if (isMineruAbortError(error)) {
    return false;
  }
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (
      code === DELIVERED_ARTIFACT_MISSING_CODE
      || code === DELIVERED_ARTIFACT_PATH_UNSAFE_CODE
      || code === 'MINERU_PARSE_CANCELLED'
    ) {
      return false;
    }
  }

  const message = error instanceof Error ? error.message : String(error ?? '');

  if (!message.trim()) {
    return true;
  }

  return !/(DELIVERED_ARTIFACT_MISSING|DELIVERED_ARTIFACT_PATH_UNSAFE|MINERU_PARSE_CANCELLED|api\s*token|authorization|unauthori[sz]ed|forbidden|http\s*(?:401|403)|upload url|upload failed|zip download|timed?\s*out|timeout|200\s*pages?|exceeds?\s*limit|200\s*页|页数超出|200\s*mb)/i.test(
    message,
  );
}

function assertAuthorizedDeliveredArtifactPaths(
  result: MineruCloudParseResult,
  authorizedRoots: readonly (string | null | undefined)[],
): Array<{
  field: 'contentJsonText' | 'middleJsonText' | 'markdownText';
  kind: 'json' | 'markdown';
  pathValue: string;
}> {
  const candidateEntries: Array<{
    field: 'contentJsonText' | 'middleJsonText' | 'markdownText';
    kind: 'json' | 'markdown';
    pathValue: string | null | undefined;
  }> = [
    { field: 'contentJsonText', kind: 'json', pathValue: result.contentJsonPath },
    { field: 'middleJsonText', kind: 'json', pathValue: result.middleJsonPath },
    { field: 'markdownText', kind: 'markdown', pathValue: result.markdownPath },
  ];

  const nonEmptyEntries = candidateEntries.filter(
    (entry): entry is {
      field: 'contentJsonText' | 'middleJsonText' | 'markdownText';
      kind: 'json' | 'markdown';
      pathValue: string;
    } => typeof entry.pathValue === 'string' && entry.pathValue.trim().length > 0,
  );

  if (nonEmptyEntries.length === 0) {
    throw createDeliveredArtifactError(
      DELIVERED_ARTIFACT_MISSING_CODE,
      `${DELIVERED_ARTIFACT_MISSING_CODE}: MinerU marked result as deliveredByPath without any artifact path.`,
    );
  }

  const effectiveRoots = authorizedRoots.filter(
    (root): root is string => typeof root === 'string' && root.trim().length > 0,
  );
  if (effectiveRoots.length === 0 && typeof result.assetRootDir === 'string' && result.assetRootDir.trim()) {
    effectiveRoots.push(result.assetRootDir.trim());
  }

  for (const entry of nonEmptyEntries) {
    if (!isAuthorizedMineruArtifactPath(entry.pathValue, effectiveRoots)) {
      throw createDeliveredArtifactError(
        DELIVERED_ARTIFACT_PATH_UNSAFE_CODE,
        `${DELIVERED_ARTIFACT_PATH_UNSAFE_CODE}: Refusing to read MinerU artifact outside authorized cache root: ${entry.pathValue}`,
      );
    }
  }

  return nonEmptyEntries;
}

/**
 * 按优先级惰性读取已授权磁盘产物并通过异步 Worker 校验：
 * 一旦 `content_list_v2.json` 校验通过，立即停止读取 `middle.json` 与 `full.md`，
 * 同时直接透传 Worker 已展平的 `pages`/`blocks`/`outlineIndex` 供下游复用。
 */
async function resolveAndSelectDeliveredArtifactFromDisk(
  result: MineruCloudParseResult,
  authorizedRoots: readonly (string | null | undefined)[],
  preferWorker: boolean,
): Promise<{
  selection: ValidMineruSourceSelection;
  resolvedJsonPath: string | null;
}> {
  const nonEmptyEntries = assertAuthorizedDeliveredArtifactPaths(result, authorizedRoots);

  let readAnyFile = false;
  let firstReadableJsonPath: string | null = null;

  for (const entry of nonEmptyEntries) {
    let text: string | null = result[entry.field]?.trim() ? result[entry.field] : null;
    if (!text) {
      try {
        text = await readLocalTextFileIfExists(entry.pathValue);
      } catch {
        text = null;
      }
    }

    if (!text?.trim()) {
      continue;
    }

    readAnyFile = true;
    if (!firstReadableJsonPath && entry.field !== 'markdownText') {
      firstReadableJsonPath = entry.pathValue;
    }

    const selection = await parseSingleCandidateAsync(text, entry.kind, {
      sourcePath: entry.pathValue,
      preferWorker,
    });
    if (selection) {
      return {
        selection,
        resolvedJsonPath:
          entry.field !== 'markdownText'
            ? entry.pathValue
            : (firstReadableJsonPath ?? result.contentJsonPath ?? result.middleJsonPath ?? null),
      };
    }
  }

  if (!readAnyFile) {
    throw createDeliveredArtifactError(
      DELIVERED_ARTIFACT_MISSING_CODE,
      `${DELIVERED_ARTIFACT_MISSING_CODE}: Delivered MinerU artifact files were missing or empty on disk.`,
    );
  }

  throw createEmptyResultError();
}

async function runAttempt(
  options: MineruCloudParseOptions,
  usedOcr: boolean,
  allowedCacheRoots?: readonly string[],
): Promise<MineruParseWithFallbackResult> {
  const result = await runMineruCloudParse({
    ...options,
    isOcr: usedOcr,
  });

  const hasInlineText = Boolean(
    result.contentJsonText?.trim()
    || result.middleJsonText?.trim()
    || result.markdownText?.trim(),
  );
  const hasArtifactPaths = Boolean(
    result.contentJsonPath?.trim()
    || result.middleJsonPath?.trim()
    || result.markdownPath?.trim(),
  );
  const deliveredByPath = result.deliveredByPath === true;
  const needsPathHydration = deliveredByPath || (!hasInlineText && hasArtifactPaths);

  let selection: ValidMineruSourceSelection;
  let resolvedJsonPath: string | null = result.contentJsonPath ?? result.middleJsonPath ?? null;

  if (needsPathHydration) {
    const resolved = await resolveAndSelectDeliveredArtifactFromDisk(
      result,
      [options.extractDir, ...(allowedCacheRoots ?? [])],
      true,
    );
    selection = resolved.selection;
    resolvedJsonPath = resolved.resolvedJsonPath;
  } else {
    selection = await selectValidMineruSourceAsync(result, {
      sourcePath: resolvedJsonPath ?? undefined,
    });
  }

  return {
    result,
    jsonText: selection.jsonText,
    blockCount: selection.blockCount,
    usedOcr,
    resolvedLanguage: options.language ?? 'ch',
    modelVersion: options.modelVersion === 'pipeline' ? 'pipeline' : 'vlm',
    deliveredByPath,
    resolvedJsonPath,
    pages: selection.pages,
    blocks: selection.blocks,
    outlineIndex: selection.outlineIndex,
    hasReplacementChar: selection.hasReplacementChar,
  };
}

export async function runMineruCloudParseWithOcrFallback(
  options: MineruCloudParseOptions,
  onRetry?: () => void,
  allowedCacheRoots?: readonly string[],
): Promise<MineruParseWithFallbackResult> {
  try {
    return await runAttempt(options, options.isOcr === true, allowedCacheRoots);
  } catch (firstError) {
    if (options.isOcr === true || !shouldRetryWithOcr(firstError)) {
      throw firstError;
    }

    onRetry?.();
    return runAttempt(options, true, allowedCacheRoots);
  }
}

/**
 * 按统一 MinerU 参数执行一次结构识别。
 *
 * 保留「空结果 / 结构不可用 → 切 OCR 重试」的兜底，同时支持用户配置的
 * `modelVersion` / `language`（含 `auto` 首页检测） / `ocrMode`，
 * 并完整兼容 >2 MiB 路径交付（`deliveredByPath: true`）。
 */
export async function runDocumentParseWithFallback(
  request: MineruParseRequest,
  onRetry?: () => void,
): Promise<MineruParseWithFallbackResult> {
  const modelVersion: MineruModelVersion =
    request.modelVersion === 'pipeline' ? 'pipeline' : 'vlm';
  const ocrMode: MineruOcrMode = request.ocrMode === 'force' ? 'force' : 'auto';
  const rawLanguage = (request.language ?? 'auto').trim();

  let healthReport = request.healthProbe ?? null;
  if (!healthReport && request.detectHealthProbe && (rawLanguage === 'auto' || ocrMode === 'auto')) {
    try {
      healthReport = await request.detectHealthProbe();
    } catch {
      healthReport = null;
    }
  }

  let resolvedLanguage = rawLanguage || 'auto';
  if (resolvedLanguage === 'auto') {
    let sample = healthReport?.sampleText ?? '';
    if (!sample) sample = request.sampleText ?? '';
    if (!sample && request.detectSampleText) {
      try {
        sample = await request.detectSampleText();
      } catch {
        sample = '';
      }
    }
    resolvedLanguage = detectMineruLanguageFromText(sample);
  }

  const useOcrImmediately = ocrMode === 'force'
    || (ocrMode === 'auto' && healthReport?.recommendedOcr === true);
  if (ocrMode === 'auto' && healthReport?.recommendedOcr) {
    request.onAutoOcrSelected?.(healthReport);
  }

  const result = await runMineruCloudParseWithOcrFallback(
    {
      requestId: request.requestId,
      apiToken: request.mineruApiToken.trim(),
      apiBaseUrl: request.mineruApiBaseUrl,
      pdfPath: request.pdfPath,
      extractDir: request.extractDir,
      language: resolvedLanguage,
      modelVersion,
      enableFormula: true,
      enableTable: true,
      isOcr: useOcrImmediately,
      timeoutSecs: request.timeoutSecs ?? 900,
      pollIntervalSecs: request.pollIntervalSecs ?? 5,
    },
    onRetry,
    request.allowedCacheRoots,
  );
  return {
    ...result,
    resolvedLanguage,
    modelVersion,
  };
}
