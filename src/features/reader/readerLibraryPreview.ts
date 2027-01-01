import {
  localPathsExist,
  readLocalBinaryFile,
  readLocalTextFileIfExists,
  readMineruRepairPatch,
  writeLocalTextFile,
} from '../../services/desktop';
import { applyCachedPdfjsRepairPatch as applyCachedRepairPatch } from './pdfjsRepairPatch';
import {
  buildMineruMarkdownDocument,
  buildSummaryBlockInputs,
  extractPdfTextByPdfJs,
  SUMMARY_PROMPT_VERSION,
} from '../../services/summarySource';
import { resolveSummaryOutputLanguage } from '../../services/summaryLanguage';
import {
  flattenMineruPages,
  parseMineruMarkdownPages,
  parseMineruPages,
} from '../../services/mineru';
import type {
  PaperSummary,
  MineruPage,
  PositionedMineruBlock,
  ReaderSettings,
  TranslationMap,
  TranslationSourceHashes,
  WorkspaceItem,
} from '../../types/reader';
import { getFileNameFromPath } from '../../utils/text';
import {
  buildMineruCachePathCandidates,
  buildMineruCachePaths,
  buildMineruSummaryCachePath,
  buildMineruSummaryCachePathCandidates,
  getMineruJsonPathCandidates,
  guessSiblingJsonPaths,
  guessSiblingMarkdownPath,
} from '../../utils/mineruCache';
import {
  type LibraryPreviewLoadResult,
  type MineruCacheManifest,
  type SummaryCacheEnvelope,
} from './readerShared';
import {
  buildLegacyPaperSummarySourceKeys,
  buildPaperSummarySourceKey,
  computeMineruBlocksContentSignature,
} from './documentReaderSummarySource';
import {
  writeTranslationCache,
  type TranslationCacheIdentity,
} from './readerTranslationCache';

type LocaleTextFn = (zh: string, en: string) => string;

export type ExistingMineruJson = {
  path: string;
  jsonText: string;
};

type PreviewSummaryRequest = {
  summaryInputs: ReturnType<typeof buildSummaryBlockInputs>;
  sourceKey: string;
  legacySourceKeys: string[];
  documentText: string;
  errorMessage: string;
};

/** Apply only a sidecar tied to this exact cached JSON; failures leave raw pages usable. */
export async function applyCachedPdfjsRepairPatch(
  jsonPath: string,
  pages: MineruPage[],
): Promise<{ pages: MineruPage[]; patched: boolean }> {
  return applyCachedRepairPatch(jsonPath, pages, readMineruRepairPatch);
}

export function resolvePreviewJsonCandidatePaths(
  item: WorkspaceItem,
  options: {
    autoLoadSiblingJson: boolean;
    mineruCacheDir: string;
  },
): string[] {
  const candidates = new Set<string>();

  if (options.mineruCacheDir.trim()) {
    for (const cachePaths of buildMineruCachePathCandidates(options.mineruCacheDir.trim(), item)) {
      for (const candidatePath of getMineruJsonPathCandidates(cachePaths)) {
        candidates.add(candidatePath);
      }
    }
  }

  if (!item.sourceRevision && item.localPdfPath && options.autoLoadSiblingJson) {
    for (const candidatePath of guessSiblingJsonPaths(item.localPdfPath)) {
      candidates.add(candidatePath);
    }
  }

  return Array.from(candidates);
}

function resolvePreviewMarkdownCandidatePaths(
  item: WorkspaceItem,
  options: {
    autoLoadSiblingJson: boolean;
    mineruCacheDir: string;
  },
): string[] {
  const candidates = new Set<string>();

  if (options.mineruCacheDir.trim()) {
    for (const cachePaths of buildMineruCachePathCandidates(options.mineruCacheDir.trim(), item)) {
      candidates.add(cachePaths.markdownPath);
    }
  }

  if (!item.sourceRevision && item.localPdfPath && options.autoLoadSiblingJson) {
    candidates.add(guessSiblingMarkdownPath(item.localPdfPath));
  }

  return Array.from(candidates);
}

export async function hasExistingMineruOutput(
  item: WorkspaceItem,
  options: {
    autoLoadSiblingJson: boolean;
    mineruCacheDir: string;
    pathsExist?: (paths: string[]) => Promise<boolean[]>;
  },
): Promise<boolean> {
  const candidatePaths = Array.from(
    new Set([
      ...resolvePreviewJsonCandidatePaths(item, options),
      ...resolvePreviewMarkdownCandidatePaths(item, options),
    ]),
  );

  if (candidatePaths.length === 0) {
    return false;
  }

  // 批量走主进程 stat（isFile && size > 0）探测存在性，严禁整包读取数十 MB JSON 仅判 boolean；
  // 浏览器或无桌面桥接环境下 localPathsExist 会安全回退为全 false。
  const probePathsExist = options.pathsExist ?? localPathsExist;
  try {
    const existsFlags = await probePathsExist(candidatePaths);
    return Array.isArray(existsFlags) && existsFlags.some(Boolean);
  } catch {
    return false;
  }
}

export async function readExistingMineruJson(
  item: WorkspaceItem,
  options: {
    autoLoadSiblingJson: boolean;
    mineruCacheDir: string;
  },
): Promise<ExistingMineruJson | null> {
  for (const candidatePath of resolvePreviewJsonCandidatePaths(item, options)) {
    try {
      const jsonText = await readLocalTextFileIfExists(candidatePath);
      if (!jsonText) continue;

      if (jsonText.trim()) {
        return {
          path: candidatePath,
          jsonText,
        };
      }
    } catch {
      continue;
    }
  }

  return null;
}

export async function writeMineruParseCache({
  item,
  pdfPath,
  sourceKind,
  contentJsonText,
  middleJsonText,
  markdownText,
  batchId,
  dataId,
  fileName,
  zipEntries,
  modelVersion,
  language,
  usedOcr,
  mineruBackend,
  mineruOcrEnable,
  mineruVersion,
  qualitySummary,
  mineruCacheDir,
}: {
  item: WorkspaceItem;
  pdfPath: string;
  sourceKind: MineruCacheManifest['sourceKind'];
  contentJsonText?: string | null;
  middleJsonText?: string | null;
  markdownText?: string | null;
  batchId?: string;
  dataId?: string;
  fileName?: string;
  zipEntries?: string[];
  modelVersion?: MineruCacheManifest['modelVersion'];
  language?: string;
  usedOcr?: boolean;
  mineruBackend?: string;
  mineruOcrEnable?: boolean;
  mineruVersion?: string;
  qualitySummary?: MineruCacheManifest['qualitySummary'];
  mineruCacheDir: string;
}) {
  if (!mineruCacheDir.trim()) {
    return null;
  }

  const cachePaths = buildMineruCachePaths(mineruCacheDir.trim(), item);
  const writeTasks: Promise<void>[] = [];

  if (contentJsonText?.trim()) {
    writeTasks.push(writeLocalTextFile(cachePaths.contentJsonPath, contentJsonText));
  }

  if (middleJsonText?.trim()) {
    writeTasks.push(writeLocalTextFile(cachePaths.middleJsonPath, middleJsonText));
  }

  if (markdownText?.trim()) {
    writeTasks.push(writeLocalTextFile(cachePaths.markdownPath, markdownText));
  }

  const manifest: MineruCacheManifest = {
    version: 1,
    documentKey: item.itemKey,
    title: item.title,
    pdfPath,
    savedAt: new Date().toISOString(),
    sourceKind,
    batchId,
    dataId,
    fileName,
    zipEntries,
    modelVersion,
    language,
    usedOcr,
    mineruBackend,
    mineruOcrEnable,
    mineruVersion,
    qualitySummary,
  };

  writeTasks.push(
    writeLocalTextFile(cachePaths.manifestPath, JSON.stringify(manifest, null, 2)),
  );

  await Promise.all(writeTasks);
  return cachePaths;
}

export async function loadReaderLibraryPreviewBlocks({
  item,
  settings,
  l,
  noJsonLoadedText,
  noPdfLoadedText,
  notLoadedText,
}: {
  item: WorkspaceItem;
  settings: Pick<ReaderSettings, 'autoLoadSiblingJson' | 'mineruCacheDir'>;
  l: LocaleTextFn;
  noJsonLoadedText: string;
  noPdfLoadedText: string;
  notLoadedText: string;
}): Promise<LibraryPreviewLoadResult> {
  const pdfName = item.localPdfPath ? getFileNameFromPath(item.localPdfPath) : noPdfLoadedText;

  if (settings.mineruCacheDir.trim()) {
    for (const cachePaths of buildMineruCachePathCandidates(settings.mineruCacheDir.trim(), item)) {
      for (const candidatePath of getMineruJsonPathCandidates(cachePaths)) {
        try {
          const jsonText = await readLocalTextFileIfExists(candidatePath);
          if (!jsonText) continue;

          const { pages } = await applyCachedPdfjsRepairPatch(
            candidatePath,
            parseMineruPages(jsonText),
          );
          const blocks = flattenMineruPages(pages);

          return {
            blocks,
            currentPdfName: pdfName,
            currentJsonName: getFileNameFromPath(candidatePath),
            jsonPath: candidatePath,
            statusMessage: l(
              `已从缓存加载 ${blocks.length} 个结构块`,
              `Loaded ${blocks.length} structured blocks from cache`,
            ),
          };
        } catch {
          continue;
        }
      }
    }
  }

  if (!item.sourceRevision && item.localPdfPath && settings.autoLoadSiblingJson) {
    for (const siblingJsonPath of guessSiblingJsonPaths(item.localPdfPath)) {
      try {
        const jsonText = await readLocalTextFileIfExists(siblingJsonPath);
        if (!jsonText) continue;

        const { pages } = await applyCachedPdfjsRepairPatch(siblingJsonPath, parseMineruPages(jsonText));
        const blocks = flattenMineruPages(pages);

        return {
          blocks,
          currentPdfName: pdfName,
          currentJsonName: getFileNameFromPath(siblingJsonPath),
          jsonPath: siblingJsonPath,
          statusMessage: l(
            `已从同目录 JSON 加载 ${blocks.length} 个结构块`,
            `Loaded ${blocks.length} structured blocks from the sibling JSON`,
          ),
        };
      } catch {
        continue;
      }
    }
  }

  for (const markdownPath of resolvePreviewMarkdownCandidatePaths(item, settings)) {
    try {
      const markdownText = await readLocalTextFileIfExists(markdownPath);
      if (!markdownText?.trim()) continue;

      const pages = parseMineruMarkdownPages(markdownText);
      const blocks = flattenMineruPages(pages);

      if (blocks.length === 0) {
        continue;
      }

      return {
        blocks,
        currentPdfName: pdfName,
        currentJsonName: getFileNameFromPath(markdownPath),
        jsonPath: markdownPath,
        statusMessage: l(
          `已从 MinerU Markdown 加载 ${blocks.length} 个结构块`,
          `Loaded ${blocks.length} structured blocks from MinerU Markdown`,
        ),
        markdownText,
      };
    } catch {
      continue;
    }
  }

  return {
    blocks: [],
    currentPdfName: pdfName,
    currentJsonName: settings.autoLoadSiblingJson ? notLoadedText : noJsonLoadedText,
    statusMessage: item.localPdfPath
      ? l(
          '尚未检测到结构化结果，请手动选择 JSON 或执行 MinerU 解析。',
          'No structured result detected yet. Choose a JSON file or run MinerU parsing.',
        )
      : l(
          '当前文献没有可用 PDF，因此暂时无法匹配对应的 JSON。',
          'This document has no available PDF, so a matching JSON cannot be resolved yet.',
        ),
  };
}

export async function buildLibraryPreviewSummaryRequest({
  item,
  blocks,
  settings,
  l,
  modelKey,
}: {
  item: WorkspaceItem;
  blocks: PositionedMineruBlock[];
  settings: Pick<
    ReaderSettings,
    'autoLoadSiblingJson' | 'mineruCacheDir' | 'summaryOutputLanguage' | 'summarySourceMode' | 'uiLanguage'
  >;
  l: LocaleTextFn;
  modelKey?: string | null;
}): Promise<PreviewSummaryRequest> {
  const summaryInputs = buildSummaryBlockInputs(blocks);
  const summaryLanguage = resolveSummaryOutputLanguage(settings);

  if (settings.summarySourceMode === 'pdf-text') {
    const pdfPath = item.localPdfPath?.trim() ?? '';
    const sourceKey = pdfPath
      ? buildPaperSummarySourceKey({
        item,
        promptVersion: SUMMARY_PROMPT_VERSION,
        summaryLanguage,
        summarySourceMode: 'pdf-text',
        pdfSignature: `local:${pdfPath}`,
        modelKey,
      })
      : '';

    if (!pdfPath) {
      return {
        summaryInputs,
        sourceKey,
        legacySourceKeys: [],
        documentText: '',
        errorMessage: l(
          '概览模式要求读取 PDF 文本，但当前文献没有可用 PDF。',
          'Overview mode requires PDF text, but no PDF is available for the current document.',
        ),
      };
    }

    const pdfData = await readLocalBinaryFile(pdfPath);
    const documentText = await extractPdfTextByPdfJs(pdfData);
    const legacySourceKeys = buildLegacyPaperSummarySourceKeys({
      item,
      promptVersion: SUMMARY_PROMPT_VERSION,
      summaryLanguage,
      summarySourceMode: 'pdf-text',
      pdfPath,
      blockCount: blocks.length,
      legacyPdfByteLength: pdfData.byteLength,
    });

    if (!documentText.trim()) {
      return {
        summaryInputs,
        sourceKey,
        legacySourceKeys,
        documentText: '',
        errorMessage: l(
          '未能从 PDF 中提取可用文本。',
          'Failed to extract usable text from the PDF.',
        ),
      };
    }

    return {
      summaryInputs,
      sourceKey,
      legacySourceKeys,
      documentText,
      errorMessage: '',
    };
  }

  const candidateMarkdownPaths = new Set<string>();

  if (settings.mineruCacheDir.trim()) {
    for (const cachePaths of buildMineruCachePathCandidates(settings.mineruCacheDir.trim(), item)) {
      candidateMarkdownPaths.add(cachePaths.markdownPath);
    }
  }

  if (!item.sourceRevision && item.localPdfPath && settings.autoLoadSiblingJson) {
    candidateMarkdownPaths.add(guessSiblingMarkdownPath(item.localPdfPath));
  }

  const mineruContentSignature = computeMineruBlocksContentSignature(blocks);
  const sourceKey = buildPaperSummarySourceKey({
    item,
    promptVersion: SUMMARY_PROMPT_VERSION,
    summaryLanguage,
    summarySourceMode: 'mineru-markdown',
    mineruContentSignature,
    modelKey,
  });
  const legacySourceKeys = buildLegacyPaperSummarySourceKeys({
    item,
    promptVersion: SUMMARY_PROMPT_VERSION,
    summaryLanguage,
    summarySourceMode: 'mineru-markdown',
    blockCount: blocks.length,
    mineruMarkdownCandidatePaths: Array.from(candidateMarkdownPaths),
  });

  for (const candidatePath of candidateMarkdownPaths) {
    try {
      const documentText = await readLocalTextFileIfExists(candidatePath);
      if (!documentText) continue;

      if (documentText.trim()) {
        return {
          summaryInputs,
          sourceKey,
          legacySourceKeys,
          documentText,
          errorMessage: '',
        };
      }
    } catch {
      continue;
    }
  }

  const documentText = buildMineruMarkdownDocument(blocks);

  if (!documentText.trim()) {
    return {
      summaryInputs,
      sourceKey: '',
      legacySourceKeys,
      documentText: '',
      errorMessage: l(
        '未能生成可用的 MinerU Markdown 内容。',
        'Failed to generate usable MinerU Markdown content.',
      ),
    };
  }

  return {
    summaryInputs,
    sourceKey,
    legacySourceKeys,
    documentText,
    errorMessage: '',
  };
}

export async function readSavedPreviewSummary({
  item,
  mineruCacheDir,
  sourceKey,
  legacySourceKeys = [],
}: {
  item: WorkspaceItem;
  mineruCacheDir: string;
  sourceKey: string;
  legacySourceKeys?: string[];
}): Promise<{ summary: PaperSummary; matchedSourceKey: string } | null> {
  if (!mineruCacheDir.trim()) {
    return null;
  }

  const sourceKeyCandidates = [sourceKey, ...legacySourceKeys]
    .map((key) => key.trim())
    .filter(Boolean);

  if (sourceKeyCandidates.length === 0) {
    return null;
  }

  const acceptedKeys = new Set(sourceKeyCandidates);
  const candidatePaths: string[] = [];
  const seenPaths = new Set<string>();

  for (const key of sourceKeyCandidates) {
    for (const path of buildMineruSummaryCachePathCandidates(mineruCacheDir.trim(), item, key)) {
      if (seenPaths.has(path)) {
        continue;
      }

      seenPaths.add(path);
      candidatePaths.push(path);
    }
  }

  for (const candidatePath of candidatePaths) {
    try {
      const raw = await readLocalTextFileIfExists(candidatePath);
      if (!raw) continue;

      const parsed = JSON.parse(raw) as Partial<SummaryCacheEnvelope>;
      const matchedSourceKey = typeof parsed?.sourceKey === 'string' ? parsed.sourceKey : '';

      if (
        !parsed ||
        typeof parsed !== 'object' ||
        !acceptedKeys.has(matchedSourceKey) ||
        !parsed.summary
      ) {
        continue;
      }

      return { summary: parsed.summary as PaperSummary, matchedSourceKey };
    } catch {
      continue;
    }
  }

  return null;
}

export async function writePreviewSummaryCache({
  item,
  mineruCacheDir,
  sourceKey,
  summary,
}: {
  item: WorkspaceItem;
  mineruCacheDir: string;
  sourceKey: string;
  summary: PaperSummary;
}) {
  if (!mineruCacheDir.trim() || !sourceKey.trim()) {
    return;
  }

  const cachePath = buildMineruSummaryCachePath(mineruCacheDir.trim(), item, sourceKey);
  const payload: SummaryCacheEnvelope = {
    version: 1,
    sourceKey,
    summarizedAt: new Date().toISOString(),
    summary,
  };

  await writeLocalTextFile(cachePath, JSON.stringify(payload, null, 2));
}

export async function writeLibraryTranslationCache({
  item,
  mineruCacheDir,
  sourceLanguage,
  targetLanguage,
  translations,
  sourceHashes,
  identity,
}: {
  item: WorkspaceItem;
  mineruCacheDir: string;
  sourceLanguage: string;
  targetLanguage: string;
  translations: TranslationMap;
  sourceHashes?: TranslationSourceHashes | null;
  identity?: TranslationCacheIdentity | null;
}) {
  return writeTranslationCache({
    item,
    mineruCacheDir,
    sourceLanguage,
    targetLanguage,
    translations,
    sourceHashes,
    identity,
  });
}
