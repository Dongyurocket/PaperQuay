import type { LiteraturePaper } from '../../types/library';
import type { PositionedMineruBlock, WorkspaceItem } from '../../types/reader';
import { paperPdfPath } from '../../utils/libraryPaper.ts';
import {
  beginTranslationCacheRestore,
  isTranslationCacheRestoreTokenCurrent,
  type TranslationCacheReadResult,
} from '../reader/readerTranslationCache.ts';
import {
  buildBlockTranslationInputs,
  buildTranslationSourceHashes,
  reconcileTranslations,
} from '../reader/translationSource.ts';

export interface ParagraphTranslationStatus {
  saved: number;
  total: number | null;
}

export type ParagraphTranslationLookup = (paper: LiteraturePaper) => Promise<ParagraphTranslationStatus | null>;

export async function readParagraphTranslationStatus(
  paper: LiteraturePaper,
  storageDir: string | null | undefined,
  targetLanguage: string,
  readCache: (item: WorkspaceItem) => Promise<TranslationCacheReadResult | null>,
  loadPreview: (item: WorkspaceItem) => Promise<{ blocks: PositionedMineruBlock[]; jsonPath?: string | null }>,
): Promise<ParagraphTranslationStatus | null> {
  const workspaceId = `native-library:${paper.id}`;
  const item: WorkspaceItem = {
    workspaceId, groupKey: workspaceId, itemKey: paper.id, title: paper.title,
    source: 'native-library', sourceRevision: paper.sourceRevision,
    creators: '', year: paper.year ?? '', itemType: paper.itemType ?? 'pdf',
    localPdfPath: paperPdfPath(paper, { storageDir }) ?? undefined,
  };
  const token = beginTranslationCacheRestore(item, targetLanguage);
  if (!token) return null;
  const cache = await readCache(item);
  if (!cache || !isTranslationCacheRestoreTokenCurrent(token)) return null;
  const preview = await loadPreview(item);
  if (!isTranslationCacheRestoreTokenCurrent(token)) return null;

  if (!preview.jsonPath && !preview.blocks.length) {
    return { saved: Object.keys(cache.translations).length, total: null };
  }
  const inputs = buildBlockTranslationInputs(preview.blocks);
  const hashes = buildTranslationSourceHashes(inputs);
  const knownBlockIds = new Set(Object.keys(hashes));
  const { translations } = reconcileTranslations({
    translations: cache.translations,
    storedHashes: cache.sourceHashes,
    currentHashes: hashes,
    knownBlockIds,
    customSourceBlockIds: preview.blocks.filter(block => block.textOverride?.trim()).map(block => block.blockId),
  });
  const saved = Object.keys(translations).length;
  return saved ? { saved, total: knownBlockIds.size } : null;
}
