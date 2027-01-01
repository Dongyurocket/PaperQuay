import {
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import {
  batchDeleteLibraryPapers,
  batchUpdateLibraryPapers,
  deleteLibraryPaper,
  reorderLibraryPapers,
  setLibraryRagMembership,
  updateTranslatedPdfLanguages,
} from '../../../services/library';
import type {
  LiteratureCategory,
  LiteraturePaper,
  PaperTier,
  TranslatedPdfLanguageChange,
} from '../../../types/library';
import { ATTACHMENT_KIND_TRANSLATED_PDF, isSideBySideTranslatedAttachment } from '../../../utils/libraryPaper';
import type { LiteraturePaperRagStatus } from '../components/LiteraturePaperList';
import type { RagBatchMode, RagBatchSelection } from '../../../services/ragIndexStatus';
import type { TranslatedPdfLanguageBatchEntry } from '../components/TranslatedPdfLanguageBatchDialog';
import { reorderPaperList } from '../literatureLibraryUtils';
import { emitNativePaperUpdated } from '../libraryEvents';
import type { PaperSelection } from '../paperSelection';
import type { LibraryCatalog } from './useLibraryCatalog';
import type { PdfNormalizeDialogRequest } from '../dialogs/PdfFilenameNormalizeDialog';

type LocaleText = (zh: string, en: string) => string;

export type LibraryConfirmDialogState =
  | { kind: 'remove-from-category'; category: LiteratureCategory; paperIds: string[] }
  | { kind: 'delete-category'; category: LiteratureCategory }
  | { kind: 'delete-paper'; paper: LiteraturePaper; deleteFiles: boolean }
  | { kind: 'delete-papers'; paperIds: string[]; deleteFiles: boolean }
  | { kind: 'clear-paper-rag-index'; paper: LiteraturePaper }
  | {
    kind: 'batch-rag-index';
    paperIds: string[];
    mode: RagBatchMode;
    selection: RagBatchSelection;
  }
  | { kind: 'remove-translated-pdf'; paper: LiteraturePaper; attachmentId: string; fileName: string };

interface TranslatedPdfLanguageBatchState {
  entries: TranslatedPdfLanguageBatchEntry[];
  skippedCount: number;
}

export interface BatchOperationsOptions {
  catalog: LibraryCatalog;
  demoMode: boolean;
  l: LocaleText;
  setStatusMessage: Dispatch<SetStateAction<string>>;
  setError: Dispatch<SetStateAction<string>>;
  setBatchWorking: Dispatch<SetStateAction<boolean>>;
  setDialogBusy: Dispatch<SetStateAction<boolean>>;
  setPaperSaving: Dispatch<SetStateAction<boolean>>;
  setConfirmDialog: Dispatch<SetStateAction<LibraryConfirmDialogState | null>>;
  setPaperContextMenu: (value: null) => void;
  paperSelectionRef: MutableRefObject<PaperSelection>;
  resolveSelectedPapers: (ids: string[]) => Promise<LiteraturePaper[]>;
  clearMultiSelection: () => void;
  onPdfNamingSync?: (paperIds: string[], kind: 'metadata' | 'translatedLanguage') => void | Promise<void>;
  openPdfNormalizeDialog?: (request: PdfNormalizeDialogRequest) => void;
}

export interface BatchOperationsState {
  translatedPdfLanguageBatch: TranslatedPdfLanguageBatchState | null;
  setTranslatedPdfLanguageBatch: Dispatch<SetStateAction<TranslatedPdfLanguageBatchState | null>>;
  applyRagMembership: (paperIds: string[], enabled: boolean) => Promise<void>;
  handleBatchIncludeRag: () => void;
  handleBatchExcludeRag: () => void;
  handleBatchSetFavorite: (favorite: boolean) => Promise<void>;
  handleBatchSetTier: (tier: PaperTier | null) => Promise<void>;
  handleBatchMoveToCategory: (categoryId: string) => Promise<void>;
  handleBatchDeletePapers: () => void;
  removeFromCategory: (category: LiteratureCategory, paperIds: string[]) => Promise<void>;
  deletePapersAfterConfirm: (paperIds: string[], deleteFiles: boolean) => Promise<void>;
  handleDeletePaper: (paper: LiteraturePaper) => void;
  deletePaperAfterConfirm: (paper: LiteraturePaper, deleteFiles: boolean) => Promise<void>;
  handlePaperReorder: (
    draggedPaperId: string,
    targetPaperId: string,
    placement: 'before' | 'after',
  ) => Promise<void>;
  handleBeginBatchTranslatedPdfLanguage: () => Promise<void>;
  handleSaveBatchTranslatedPdfLanguage: (changes: TranslatedPdfLanguageChange[]) => Promise<void>;
  handleOpenBatchPdfNormalizeDialog: () => Promise<void>;
}

export function countAffectedRagIndexes(
  paperIds: readonly string[],
  ragBadgeByDocumentKey?: Record<string, LiteraturePaperRagStatus>,
): number {
  return paperIds.filter((id) => {
    const status = ragBadgeByDocumentKey?.[id];
    return status === 'ready' || status === 'stale' || status === 'pending' || status === 'failed';
  }).length;
}

/** 批量操作：加入/移出知识库、批量删除/收藏/移动分类、手动排序与批量译版语言。 */
export function useBatchOperations({
  catalog,
  demoMode,
  l,
  setStatusMessage,
  setError,
  setBatchWorking,
  setDialogBusy,
  setPaperSaving,
  setConfirmDialog,
  setPaperContextMenu,
  paperSelectionRef,
  resolveSelectedPapers,
  clearMultiSelection,
  onPdfNamingSync,
  openPdfNormalizeDialog,
}: BatchOperationsOptions): BatchOperationsState {
  const {
    flatCategories,
    papers,
    setPapers,
    paperSort,
    refreshAll,
    refreshCurrentPageAndCategories,
    refreshPapers,
    showDemoLockedMessage,
  } = catalog;
  const refreshAfterRoutineBatch = refreshCurrentPageAndCategories ?? refreshAll;
  const [translatedPdfLanguageBatch, setTranslatedPdfLanguageBatch] =
    useState<TranslatedPdfLanguageBatchState | null>(null);

  const applyRagMembership = async (paperIds: string[], enabled: boolean) => {
    if (demoMode) {
      showDemoLockedMessage();
      return;
    }

    if (paperIds.length === 0) return;

    setBatchWorking(true);
    setDialogBusy(true);
    setError('');

    try {
      const result = await setLibraryRagMembership(paperIds, enabled);
      await refreshAfterRoutineBatch();
      const failedCount = result.failures.length;
      const successCount = result.papers.length;
      setStatusMessage(
        failedCount > 0
          ? enabled
            ? l(
              `已加入 ${successCount} 篇，${failedCount} 篇失败。`,
              `Included ${successCount} papers; ${failedCount} failed.`,
            )
            : l(
              `已移出 ${successCount} 篇，${failedCount} 篇失败。`,
              `Excluded ${successCount} papers; ${failedCount} failed.`,
            )
          : enabled
            ? l(
              `已加入 ${successCount} 篇；已有索引已恢复，未索引文献可手动建立。`,
              `Included ${successCount} papers; preserved indexes restored.`,
            )
            : l(
              `已移出 ${successCount} 篇，已保留原有索引，重新加入即可恢复。`,
              `Excluded ${successCount} papers. Existing indexes were kept and restore on re-include.`,
            ),
      );
      setConfirmDialog(null);
      setPaperContextMenu(null);
    } catch (nextError) {
      const message = nextError instanceof Error
        ? nextError.message
        : enabled
          ? l('加入本地知识库失败', 'Failed to include papers in the local knowledge base')
          : l('移出本地知识库失败', 'Failed to exclude papers from the local knowledge base');
      setError(message);
      setStatusMessage(message);
    } finally {
      setBatchWorking(false);
      setDialogBusy(false);
    }
  };

  const handleBatchIncludeRag = () => {
    void applyRagMembership(paperSelectionRef.current.ids, true);
  };

  const handleBatchExcludeRag = () => {
    if (demoMode) {
      showDemoLockedMessage();
      return;
    }

    const paperIds = paperSelectionRef.current.ids;
    if (paperIds.length === 0) return;

    void applyRagMembership(paperIds, false);
  };

  const handleBatchSetFavorite = async (favorite: boolean) => {
    if (demoMode) {
      showDemoLockedMessage();
      return;
    }

    const paperIds = paperSelectionRef.current.ids;
    if (paperIds.length === 0) {
      return;
    }

    setBatchWorking(true);
    setError('');

    try {
      // 单事务批量写入，不再逐篇 IPC。
      const result = await batchUpdateLibraryPapers({ paperIds, isFavorite: favorite });
      for (const updatedPaper of result.papers ?? []) {
        emitNativePaperUpdated(updatedPaper);
      }
      await refreshAfterRoutineBatch();
      setStatusMessage(
        favorite
          ? l(`已收藏 ${paperIds.length} 篇文献。`, `Favorited ${paperIds.length} papers.`)
          : l(`已取消收藏 ${paperIds.length} 篇文献。`, `Unfavorited ${paperIds.length} papers.`),
      );
    } catch (nextError) {
      const message = nextError instanceof Error
        ? nextError.message
        : l('批量更新收藏状态失败', 'Failed to update favorite status');
      setError(message);
      setStatusMessage(message);
    } finally {
      setBatchWorking(false);
    }
  };

  const handleBatchSetTier = async (tier: PaperTier | null) => {
    if (demoMode) {
      showDemoLockedMessage();
      return;
    }

    const paperIds = paperSelectionRef.current.ids;
    if (paperIds.length === 0) return;

    setBatchWorking(true);
    setError('');
    try {
      const result = await batchUpdateLibraryPapers({ paperIds, tier });
      for (const updatedPaper of result.papers ?? []) {
        emitNativePaperUpdated(updatedPaper);
      }
      await refreshAfterRoutineBatch();
      setStatusMessage(
        tier
          ? l(`已将 ${paperIds.length} 篇文献设为 ${tier} 档。`, `Set ${paperIds.length} papers to tier ${tier}.`)
          : l(`已清除 ${paperIds.length} 篇文献的分档。`, `Cleared tier for ${paperIds.length} papers.`),
      );
    } catch (nextError) {
      const message = nextError instanceof Error
        ? nextError.message
        : l('批量设置文献分档失败', 'Failed to update paper tier');
      setError(message);
      setStatusMessage(message);
    } finally {
      setBatchWorking(false);
    }
  };

  const handleBatchMoveToCategory = async (categoryId: string) => {
    if (demoMode) {
      showDemoLockedMessage();
      return;
    }

    const targetCategory = flatCategories.find((category) => category.id === categoryId);

    const paperIds = paperSelectionRef.current.ids;
    if (!targetCategory || targetCategory.isSystem || paperIds.length === 0) {
      return;
    }

    setBatchWorking(true);
    setError('');

    try {
      // 单事务把目标分类加到全部选中文献。
      const result = await batchUpdateLibraryPapers({ paperIds, addCategoryId: categoryId });
      for (const updatedPaper of result.papers ?? []) {
        emitNativePaperUpdated(updatedPaper);
      }
      await refreshAfterRoutineBatch();
      setStatusMessage(
        l(
          `已将 ${paperIds.length} 篇文献添加到「${targetCategory.name}」。`,
          `Added ${paperIds.length} papers to "${targetCategory.name}".`,
        ),
      );
    } catch (nextError) {
      const message = nextError instanceof Error
        ? nextError.message
        : l('批量添加到分类失败', 'Failed to add papers to category');
      setError(message);
      setStatusMessage(message);
    } finally {
      setBatchWorking(false);
    }
  };

  const removeFromCategory = async (category: LiteratureCategory, paperIds: string[]) => {
    if (demoMode || category.isSystem || !paperIds.length) return;
    setBatchWorking(true);
    setDialogBusy(true);
    setError('');
    try {
      const result = await batchUpdateLibraryPapers({ paperIds, removeCategoryId: category.id });
      for (const updated of result.papers) emitNativePaperUpdated(updated);
      clearMultiSelection();
      setConfirmDialog(null);
      await refreshAfterRoutineBatch();
      setStatusMessage(l(`已从「${category.name}」移出 ${result.updated} 篇文献。`, `Removed ${result.updated} papers from "${category.name}".`));
    } catch (error) {
      setError(error instanceof Error ? error.message : l('移出分类失败', 'Failed to remove papers from this category'));
    } finally {
      setBatchWorking(false);
      setDialogBusy(false);
    }
  };

  const handleBatchDeletePapers = () => {
    if (demoMode) {
      showDemoLockedMessage();
      return;
    }

    const paperIds = paperSelectionRef.current.ids;
    if (paperIds.length === 0) {
      return;
    }

    setConfirmDialog({
      kind: 'delete-papers',
      paperIds,
      deleteFiles: false,
    });
  };

  const deletePapersAfterConfirm = async (paperIds: string[], deleteFiles: boolean) => {
    setBatchWorking(true);
    setDialogBusy(true);
    setError('');

    try {
      // 文件清理 + 单事务删除由主进程一次完成。
      const result = await batchDeleteLibraryPapers({ paperIds, deleteFiles });
      setConfirmDialog(null);
      clearMultiSelection();
      const messages = [l(`已删除 ${result.deleted} 篇文献记录。`, `Deleted ${result.deleted} paper records.`)];
      if (result.fileFailures?.length) {
        messages.push(l(`${result.fileFailures.length} 个托管文件未能删除。`, `Could not delete ${result.fileFailures.length} managed files.`));
      }
      if (result.ragFailures.length) {
        messages.push(l(`${result.ragFailures.length} 篇的知识库索引清理失败。`, `Could not clear the knowledge base index for ${result.ragFailures.length} papers.`));
      }
      setStatusMessage(messages.join(' '));
      await refreshAll();
    } catch (nextError) {
      const message = nextError instanceof Error
        ? nextError.message
        : l('批量删除文献失败', 'Failed to delete papers');
      setError(message);
      setStatusMessage(message);
    } finally {
      setBatchWorking(false);
      setDialogBusy(false);
    }
  };

  const handleDeletePaper = (paper: LiteraturePaper) => {
    if (demoMode) {
      showDemoLockedMessage();
      return;
    }

    setConfirmDialog({
      kind: 'delete-paper',
      paper,
      deleteFiles: false,
    });
  };

  const deletePaperAfterConfirm = async (paper: LiteraturePaper, deleteFiles: boolean) => {
    setPaperSaving(true);
    setDialogBusy(true);
    setError('');

    try {
      await deleteLibraryPaper({ paperId: paper.id, deleteFiles });
      setConfirmDialog(null);
      setStatusMessage(l('文献记录已删除。', 'Paper record deleted.'));
      await refreshAll();
    } catch (nextError) {
      const message =
        nextError instanceof Error ? nextError.message : l('删除文献记录失败', 'Failed to delete paper record');
      setError(message);
      setStatusMessage(message);
    } finally {
      setPaperSaving(false);
      setDialogBusy(false);
    }
  };

  const handlePaperReorder = async (
    draggedPaperId: string,
    targetPaperId: string,
    placement: 'before' | 'after',
  ) => {
    if (demoMode) {
      showDemoLockedMessage();
      return;
    }

    if (paperSort.sortBy !== 'manual') {
      setStatusMessage(l('请切换到手动排序后再拖拽调整顺序', 'Switch to manual order before drag-sorting papers'));
      return;
    }

    const nextPapers = reorderPaperList(papers, draggedPaperId, targetPaperId, placement);

    if (nextPapers === papers) {
      return;
    }

    setPapers(nextPapers);
    setError('');

    try {
      await reorderLibraryPapers({
        paperIds: nextPapers.map((paper) => paper.id),
      });
      setStatusMessage(l('文献排序已保存', 'Paper order saved'));
    } catch (nextError) {
      const message =
        nextError instanceof Error ? nextError.message : l('保存文献排序失败', 'Failed to save paper order');
      setError(message);
      setStatusMessage(message);
      await refreshPapers();
    }
  };

  const handleBeginBatchTranslatedPdfLanguage = async () => {
    if (demoMode) { showDemoLockedMessage(); return; }
    setBatchWorking(true);
    try {
      const selectedPapers = await resolveSelectedPapers(paperSelectionRef.current.ids);
      const entries = selectedPapers.flatMap((paper) => paper.attachments
        .filter((attachment) => attachment.kind === ATTACHMENT_KIND_TRANSLATED_PDF)
        .map((attachment) => ({ paper, attachmentId: attachment.id, fileName: attachment.fileName, variant: isSideBySideTranslatedAttachment(attachment) ? 'sbs' : 'standard', language: attachment.language ?? null })));
      setTranslatedPdfLanguageBatch({
        entries,
        skippedCount: selectedPapers.filter((paper) => !paper.attachments.some((attachment) => attachment.kind === ATTACHMENT_KIND_TRANSLATED_PDF)).length,
      });
    } catch (nextError) {
      setError(nextError instanceof Error ? nextError.message : l('读取选中文献失败', 'Failed to load selected papers'));
    } finally { setBatchWorking(false); }
  };

  const handleSaveBatchTranslatedPdfLanguage = async (changes: TranslatedPdfLanguageChange[]) => {
    setBatchWorking(true);
    try {
      const result = await updateTranslatedPdfLanguages({ changes });
      for (const paper of result.papers) emitNativePaperUpdated(paper);
      setTranslatedPdfLanguageBatch(null);
      setStatusMessage(l(`已更新 ${result.changedCount} 个译版语言`, `Updated ${result.changedCount} translated PDF languages`));
      try {
        if (result.papers.length > 0) {
          await refreshAfterRoutineBatch();
        }
      } finally {
        if (result.changedCount > 0) void onPdfNamingSync?.(
          [...new Set(result.papers.map((paper) => paper.id))], 'translatedLanguage',
        );
      }
    } catch (nextError) {
      setError(nextError instanceof Error ? nextError.message : l('批量更新失败，请刷新预览后重试', 'Batch update failed; refresh the preview and retry'));
      throw nextError;
    } finally { setBatchWorking(false); }
  };

  const handleOpenBatchPdfNormalizeDialog = async () => {
    if (demoMode) {
      showDemoLockedMessage();
      return;
    }
    const selectedIds = paperSelectionRef.current.ids;
    if (selectedIds.length === 0) return;
    try {
      const selectedPapers = await resolveSelectedPapers(selectedIds);
      const paperIds = selectedPapers.length > 0
        ? selectedPapers.map((paper) => paper.id)
        : selectedIds;
      openPdfNormalizeDialog?.({ scope: { paperIds } });
    } catch (nextError) {
      const message = nextError instanceof Error
        ? nextError.message
        : l('读取选中文献失败', 'Failed to load the selected papers');
      setError(message);
      setStatusMessage(message);
    }
  };

  return {
    translatedPdfLanguageBatch,
    setTranslatedPdfLanguageBatch,
    applyRagMembership,
    handleBatchIncludeRag,
    handleBatchExcludeRag,
    handleBatchSetFavorite,
    handleBatchSetTier,
    handleBatchMoveToCategory,
    handleBatchDeletePapers,
    removeFromCategory,
    deletePapersAfterConfirm,
    handleDeletePaper,
    deletePaperAfterConfirm,
    handlePaperReorder,
    handleBeginBatchTranslatedPdfLanguage,
    handleSaveBatchTranslatedPdfLanguage,
    handleOpenBatchPdfNormalizeDialog,
  };
}
