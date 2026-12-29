import { getAppSettingsSecretsSnapshot, getAppSettingsSnapshot } from '../../app/settings/appSettingsCache';
import { getLibraryPaper } from '../../services/library';
import type { AttachmentChangeResult } from '../../types/library';
import { emitNativePaperUpdated } from './libraryEvents';
import { createNativeLibraryWorkspaceItem } from '../reader/readerShared';
import { getMissingMineruCredentialMessage, runDocumentParseWithFallback, type MineruParseWithFallbackResult } from '../reader/mineruOcrFallback';
import { indexLibraryPaperMineruSource, resolveLibraryRagEmbeddingOptions } from '../reader/libraryRagIndexing';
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
    parsed = await runDocumentParseWithFallback({
      documentKey: item.workspaceId, reparse: true, pdfPath,
      mineruApiToken: secrets.mineruApiToken, mineruApiBaseUrl: settings.mineruApiBaseUrl,
      modelVersion: settings.mineruModelVersion, language: settings.mineruLanguage,
      ocrMode: settings.mineruOcrMode, detectHealthProbe: () => probePdfForMineruParse(pdfPath),
    });
  }

  async function cache() {
    const { item, pdfPath, settings } = await currentSource();
    const paths = await writeMineruParseCache({
      ...parsed.result, item, pdfPath, sourceKind: 'cloud', mineruCacheDir: settings.mineruCacheDir,
      modelVersion: parsed.modelVersion, language: parsed.resolvedLanguage, usedOcr: parsed.usedOcr,
    });
    mineruPath = parsed.result.contentJsonText?.trim() ? paths?.contentJsonPath : paths?.middleJsonPath;
    if (paths) window.dispatchEvent(new CustomEvent('paperquay:native-mineru-status-updated', {
      detail: { paperId: receipt.paperId, mineruParsed: true },
    }));
  }

  async function index() {
    const { item, settings, secrets } = await currentSource();
    const result = await indexLibraryPaperMineruSource({
      item, settings, embeddingApiKey: secrets.embeddingApiKey, mineruPath,
      contentJsonText: parsed.jsonText, markdownText: parsed.result.markdownText,
      force: true, rebuild: true, l,
    });
    if (result.outcome !== 'indexed') throw new Error(result.errorMessage || l('索引未完成', 'Indexing incomplete'));
  }

  async function publish() {
    const updated = await getLibraryPaper(receipt.paperId);
    if (updated) emitNativePaperUpdated(updated);
  }

  return [parse, cache, index, publish];
}
