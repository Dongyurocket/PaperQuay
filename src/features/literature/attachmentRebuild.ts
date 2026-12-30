import { getAppSettingsSecretsSnapshot, getAppSettingsSnapshot } from '../../app/settings/appSettingsCache';
import { getLibraryPaper } from '../../services/library';
import { parseMineruPages } from '../../services/mineru';
import type { AttachmentChangeResult } from '../../types/library';
import { buildMineruCachePaths } from '../../utils/mineruCache';
import { emitNativePaperUpdated } from './libraryEvents';
import { createNativeLibraryWorkspaceItem } from '../reader/readerShared';
import { getMissingMineruCredentialMessage, runDocumentParseWithFallback, type MineruParseWithFallbackResult } from '../reader/mineruOcrFallback';
import { indexLibraryPaperMineruSource, resolveLibraryRagEmbeddingOptions } from '../reader/libraryRagIndexing';
import { assessMineruParseQuality, type MineruParseQualitySummary } from '../reader/parseQuality';
import { probePdfForMineruParse } from '../reader/pdfHealthProbe';
import { writeMineruParseCache } from '../reader/readerLibraryPreview';

type Localize = <T>(zh: T, en: T) => T;

export function attachmentRebuildSteps(receipt: AttachmentChangeResult, storageDir: string | null | undefined, l: Localize) {
  let parsed: MineruParseWithFallbackResult;
  let mineruPath: string | undefined;

  async function currentSource() {
    const paper = await getLibraryPaper(receipt.paperId);
    const item = paper && createNativeLibraryWorkspaceItem(paper, storageDir);
    if (!item?.localPdfPath || item.sourceRevision !== receipt.sourceRevision ||
        item.activeAttachmentId !== receipt.primaryAttachmentId || item.primaryAttachmentId !== receipt.primaryAttachmentId ||
        item.ragEnabled === false) {
      throw new Error(l('原文或知识库设置已改变，请核对当前版本。', 'The source or membership changed. Check the current version.'));
    }
    const settings = getAppSettingsSnapshot()?.settings;
    const secrets = getAppSettingsSecretsSnapshot();
    if (!settings || !secrets || !resolveLibraryRagEmbeddingOptions(settings, secrets.embeddingApiKey)) {
      throw new Error(l('请检查知识库和嵌入模型设置。', 'Check knowledge base and embedding settings.'));
    }
    return { item, pdfPath: item.localPdfPath, settings, secrets };
  }

  async function parse() {
    const { item, pdfPath, settings, secrets } = await currentSource();
    if (getMissingMineruCredentialMessage(secrets.mineruApiToken, settings.mineruApiBaseUrl)) {
      throw new Error(l('请先配置 MinerU 令牌。', 'Configure a MinerU token first.'));
    }
    const cacheRoot = settings.mineruCacheDir.trim();
    const extractDir = cacheRoot ? buildMineruCachePaths(cacheRoot, item).directory : undefined;
    parsed = await runDocumentParseWithFallback({
      documentKey: item.workspaceId, reparse: true, pdfPath, extractDir,
      mineruApiToken: secrets.mineruApiToken, mineruApiBaseUrl: settings.mineruApiBaseUrl,
      modelVersion: settings.mineruModelVersion, language: settings.mineruLanguage,
      ocrMode: settings.mineruOcrMode, detectHealthProbe: () => probePdfForMineruParse(pdfPath),
    });
  }

  async function cache() {
    const { item, pdfPath, settings } = await currentSource();
    let qualitySummary: MineruParseQualitySummary | undefined;
    const qualitySource = parsed.jsonText?.trim() || parsed.result.contentJsonText?.trim() || parsed.result.middleJsonText?.trim() || '';
    if (qualitySource) {
      try {
        qualitySummary = assessMineruParseQuality(parseMineruPages(qualitySource));
      } catch {
        qualitySummary = undefined;
      }
    }
    const deliveredByPath = parsed.result.deliveredByPath === true;
    const paths = await writeMineruParseCache({
      ...parsed.result,
      ...(deliveredByPath ? { contentJsonText: null, middleJsonText: null, markdownText: null } : {}),
      item,
      pdfPath,
      sourceKind: 'cloud',
      mineruCacheDir: settings.mineruCacheDir,
      modelVersion: parsed.modelVersion,
      language: parsed.resolvedLanguage,
      usedOcr: parsed.usedOcr,
      qualitySummary,
    });
    mineruPath = parsed.result.contentJsonPath?.trim()
      || (parsed.result.contentJsonText?.trim() ? paths?.contentJsonPath : undefined)
      || parsed.result.middleJsonPath?.trim()
      || paths?.middleJsonPath
      || paths?.contentJsonPath;
    if (paths || deliveredByPath) window.dispatchEvent(new CustomEvent('paperquay:native-mineru-status-updated', {
      detail: { paperId: receipt.paperId, mineruParsed: true },
    }));
  }

  async function index() {
    const { item, settings, secrets } = await currentSource();
    const result = await indexLibraryPaperMineruSource({
      item,
      settings,
      embeddingApiKey: secrets.embeddingApiKey,
      mineruPath,
      contentJsonText: parsed.jsonText?.trim() ? parsed.jsonText : parsed.result.contentJsonText,
      contentJsonPath: parsed.result.contentJsonPath ?? undefined,
      middleJsonPath: parsed.result.middleJsonPath ?? undefined,
      markdownText: parsed.result.markdownText,
      markdownPath: parsed.result.markdownPath ?? undefined,
      force: true,
      rebuild: true,
      l,
    });
    if (result.outcome !== 'indexed') throw new Error(result.errorMessage || l('索引未完成', 'Indexing incomplete'));
  }

  async function publish() {
    const updated = await getLibraryPaper(receipt.paperId);
    if (updated) emitNativePaperUpdated(updated);
  }

  return [parse, cache, index, publish];
}
