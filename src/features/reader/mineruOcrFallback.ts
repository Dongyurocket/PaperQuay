import {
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
import type { MineruModelVersion, MineruOcrMode } from '../../types/reader';
import type { PdfTextHealthReport } from './pdfHealthProbe';

export interface MineruParseWithFallbackResult {
  result: MineruCloudParseResult;
  jsonText: string;
  blockCount: number;
  usedOcr: boolean;
  resolvedLanguage: string;
  modelVersion: MineruModelVersion;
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

/** 阅读器、文献库与批量任务共用的 MinerU 云端请求参数。 */
export interface MineruParseRequest {
  reparse?: boolean;
  documentKey?: string;
  pdfPath: string;
  extractDir?: string;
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

export function selectValidMineruSource(
  result: Pick<MineruCloudParseResult, 'contentJsonText' | 'middleJsonText' | 'markdownText'>,
): { jsonText: string; blockCount: number } {
  const sources = [result.contentJsonText, result.middleJsonText, result.markdownText];
  for (const [index, source] of sources.entries()) {
    if (!source?.trim()) {
      continue;
    }
    try {
      const pages = index === 2 ? parseMineruMarkdownPages(source) : parseMineruPages(source);
      const blockCount = flattenMineruPages(pages).filter((block) =>
        !isPageDecorationBlockType(block.type) && Boolean(
          extractTextFromMineruBlock(block).trim() ||
          extractTableHtmlFromMineruBlock(block) || extractMineruAssetPathFromBlock(block),
        ),
      ).length;
      if (blockCount > 0) {
        return { jsonText: index === 2 ? JSON.stringify(pages) : source, blockCount };
      }
    } catch {
      // A malformed or empty source can still have a usable sibling artifact.
      continue;
    }
  }
  throw createEmptyResultError();
}

function createEmptyResultError() {
  return new Error('MinerU returned an empty structured result.');
}

function shouldRetryWithOcr(error: unknown) {
  const message = error instanceof Error ? error.message : String(error ?? '');

  if (!message.trim()) {
    return true;
  }

  return !/(api\s*token|authorization|unauthori[sz]ed|forbidden|http\s*(?:401|403)|upload url|upload failed|zip download|timed?\s*out|timeout|200\s*pages?|exceeds?\s*limit|200\s*页|页数超出|200\s*mb)/i.test(
    message,
  );
}

async function runAttempt(
  options: MineruCloudParseOptions,
  usedOcr: boolean,
): Promise<MineruParseWithFallbackResult> {
  const result = await runMineruCloudParse({
    ...options,
    isOcr: usedOcr,
  });
  const { jsonText, blockCount } = selectValidMineruSource(result);

  return {
    result,
    jsonText,
    blockCount,
    usedOcr,
    resolvedLanguage: options.language ?? 'ch',
    modelVersion: options.modelVersion === 'pipeline' ? 'pipeline' : 'vlm',
  };
}

export async function runMineruCloudParseWithOcrFallback(
  options: MineruCloudParseOptions,
  onRetry?: () => void,
): Promise<MineruParseWithFallbackResult> {
  try {
    return await runAttempt(options, options.isOcr === true);
  } catch (firstError) {
    if (options.isOcr === true || !shouldRetryWithOcr(firstError)) {
      throw firstError;
    }

    onRetry?.();
    return runAttempt(options, true);
  }
}

/**
 * 按统一 MinerU 参数执行一次结构识别。
 *
 * 保留「空结果 / 结构不可用 → 切 OCR 重试」的兜底，同时支持用户配置的
 * `modelVersion` / `language`（含 `auto` 首页检测） / `ocrMode`。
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
  );
  return {
    ...result,
    resolvedLanguage,
    modelVersion,
  };
}
