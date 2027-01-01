import type { Dispatch, SetStateAction } from 'react';
import type { LiteratureCategory, LiteraturePaper } from '../../../types/library';
import type { RagBatchRequest } from '../../../services/ragIndexStatus';
import LibraryConfirmDialog from '../components/LibraryConfirmDialog';
import type { LibraryConfirmDialogState } from '../hooks/useBatchOperations';

type LocaleText = (zh: string, en: string) => string;

export interface LibraryWorkspaceConfirmDialogProps {
  confirmDialog: LibraryConfirmDialogState | null;
  setConfirmDialog: Dispatch<SetStateAction<LibraryConfirmDialogState | null>>;
  dialogBusy: boolean;
  l: LocaleText;
  onRemoveFromCategory: (category: LiteratureCategory, paperIds: string[]) => Promise<void>;
  onDeleteCategory: (category: LiteratureCategory) => Promise<void>;
  onRemoveTranslatedPdf: (attachmentId: string) => Promise<void>;
  onDeletePapers: (paperIds: string[], deleteFiles: boolean) => Promise<void>;
  onClearPaperRagIndex: (paper: LiteraturePaper) => Promise<void>;
  onBatchRagIndex?: (request: RagBatchRequest) => void;
  onDeletePaper: (paper: LiteraturePaper, deleteFiles: boolean) => Promise<void>;
}

/**
 * 文献库工作区 7 分支确认弹窗：移出分类、删除分类、移除译版 PDF、
 * 批量删除、清除单篇 RAG 索引、批量建立 RAG 索引、删除单篇文献。
 */
export default function LibraryWorkspaceConfirmDialog({
  confirmDialog,
  setConfirmDialog,
  dialogBusy,
  l,
  onRemoveFromCategory,
  onDeleteCategory,
  onRemoveTranslatedPdf,
  onDeletePapers,
  onClearPaperRagIndex,
  onBatchRagIndex,
  onDeletePaper,
}: LibraryWorkspaceConfirmDialogProps) {
  return (
    <LibraryConfirmDialog
      open={confirmDialog !== null}
      deleteFiles={confirmDialog?.kind === 'delete-paper' || confirmDialog?.kind === 'delete-papers' ? confirmDialog.deleteFiles : undefined}
      onDeleteFilesChange={(deleteFiles) => setConfirmDialog((current) =>
        current?.kind === 'delete-paper' || current?.kind === 'delete-papers' ? { ...current, deleteFiles } : current)}
      title={
        confirmDialog?.kind === 'remove-from-category'
          ? l('从当前分类移出', 'Remove from this category')
          : confirmDialog?.kind === 'delete-category'
            ? l('删除分类', 'Delete Category')
            : confirmDialog?.kind === 'remove-translated-pdf'
              ? l('移除翻译版 PDF', 'Remove Translated PDF')
              : confirmDialog?.kind === 'delete-papers'
                ? l('批量删除文献', 'Delete Selected Papers')
                : confirmDialog?.kind === 'clear-paper-rag-index'
                  ? l('清除 RAG 索引', 'Clear RAG Index')
                  : confirmDialog?.kind === 'batch-rag-index'
                    ? l('批量建立 RAG 索引', 'Batch RAG Indexing')
                    : l('删除文献', 'Delete Paper')
      }
      description={
        confirmDialog?.kind === 'remove-from-category'
          ? l(
            `移除所选 ${confirmDialog.paperIds.length} 篇文献与「${confirmDialog.category.name}」的直接分类关系？子分类、其他分类、记录和附件均保留。`,
            `Remove direct membership in "${confirmDialog.category.name}" for ${confirmDialog.paperIds.length} selected papers? Subcategory and other memberships, records and files are preserved.`,
          )
          : confirmDialog?.kind === 'delete-category'
            ? l(
              `删除分类“${confirmDialog.category.name}”及其所有子分类？这只会移除分类关系，不会删除磁盘上的 PDF 文件。`,
              `Delete category "${confirmDialog.category.name}" and all subcategories? This only removes category relations and does not delete PDF files on disk.`,
            )
            : confirmDialog?.kind === 'delete-papers'
              ? l(
                `永久删除选中的 ${confirmDialog.paperIds.length} 篇文献记录？`,
                `Permanently delete ${confirmDialog.paperIds.length} selected records?`,
              )
              : confirmDialog?.kind === 'delete-paper'
                ? l(
                  `永久删除「${confirmDialog.paper.title}」的文献记录？`,
                  `Permanently delete the record for "${confirmDialog.paper.title}"?`,
                )
                : confirmDialog?.kind === 'remove-translated-pdf'
                  ? l(
                    `移除“${confirmDialog.paper.title}”的翻译版 PDF（${confirmDialog.fileName}）？文献库中的副本文件会被删除，原始 PDF 不受影响。`,
                    `Remove the translated PDF (${confirmDialog.fileName}) for "${confirmDialog.paper.title}"? The stored copy will be deleted. The original PDF is not affected.`,
                  )
                  : confirmDialog?.kind === 'clear-paper-rag-index'
                    ? l(
                      `永久清除“${confirmDialog.paper.title}”的本地 RAG 索引以释放存储空间？PDF 附件、MinerU 解析缓存、笔记以及是否参与知识库的设置都会保留；之后可随时重新建立索引。`,
                      `Permanently clear the local RAG index for "${confirmDialog.paper.title}" to free storage space? Its PDF, MinerU cache, notes, and knowledge base membership setting are kept; you can rebuild the index anytime.`,
                    )
                    : confirmDialog?.kind === 'batch-rag-index'
                      ? confirmDialog.mode === 'parse-updated'
                        ? l(
                          `已本地核对 ${confirmDialog.selection.parseUpdated?.checkedReady ?? confirmDialog.selection.candidateIds.length} 篇已就绪文献，发现 ${confirmDialog.selection.candidateIds.length} 篇受解析修复/清洗更新影响（含 PDF.js 修复 ${confirmDialog.selection.parseUpdated?.pdfjsRepairedCount ?? 0} 篇、手工编辑 ${confirmDialog.selection.parseUpdated?.parseEditedCount ?? 0} 篇）。确认后将仅对这 ${confirmDialog.selection.candidateIds.length} 篇调用 Embedding 服务刷新索引。`,
                          `Checked ${confirmDialog.selection.parseUpdated?.checkedReady ?? confirmDialog.selection.candidateIds.length} ready papers locally and found ${confirmDialog.selection.candidateIds.length} affected by parse/cleaning updates (${confirmDialog.selection.parseUpdated?.pdfjsRepairedCount ?? 0} with PDF.js repair, ${confirmDialog.selection.parseUpdated?.parseEditedCount ?? 0} with manual edits). Confirm to call the embedding service for only these ${confirmDialog.selection.candidateIds.length} papers.`,
                        )
                        : l(
                          `将处理 ${confirmDialog.selection.candidateIds.length} 篇文献并调用 Embedding 服务。跳过：未解析 ${confirmDialog.selection.skipped.unparsed}、已排除 ${confirmDialog.selection.skipped.excluded}、已就绪 ${confirmDialog.selection.skipped.ready}、待索引 ${confirmDialog.selection.skipped.pending}、其他 ${confirmDialog.selection.skipped.other}。执行后可在批量栏暂停或取消。`,
                          `This will process ${confirmDialog.selection.candidateIds.length} papers and call the embedding service. Skipped: ${confirmDialog.selection.skipped.unparsed} unparsed, ${confirmDialog.selection.skipped.excluded} excluded, ${confirmDialog.selection.skipped.ready} ready, ${confirmDialog.selection.skipped.pending} pending, ${confirmDialog.selection.skipped.other} other. You can pause or cancel from the batch bar.`,
                        )
                      : ''
      }
      confirmLabel={
        confirmDialog?.kind === 'remove-from-category'
          ? l('移出分类', 'Remove')
          : confirmDialog?.kind === 'batch-rag-index'
            ? l('开始索引', 'Start indexing')
            : confirmDialog?.kind === 'clear-paper-rag-index'
              ? l('清除索引', 'Clear index')
              : confirmDialog?.kind === 'remove-translated-pdf'
                ? l('移除', 'Remove')
                : l('删除', 'Delete')
      }
      cancelLabel={l('取消', 'Cancel')}
      busy={dialogBusy}
      danger={confirmDialog?.kind !== 'batch-rag-index'}
      onClose={() => {
        if (!dialogBusy) {
          setConfirmDialog(null);
        }
      }}
      onConfirm={() => {
        if (!confirmDialog) {
          return;
        }

        if (confirmDialog.kind === 'remove-from-category') {
          void onRemoveFromCategory(confirmDialog.category, confirmDialog.paperIds);
          return;
        }

        if (confirmDialog.kind === 'delete-category') {
          void onDeleteCategory(confirmDialog.category);
          return;
        }

        if (confirmDialog.kind === 'remove-translated-pdf') {
          void onRemoveTranslatedPdf(confirmDialog.attachmentId);
          return;
        }

        if (confirmDialog.kind === 'delete-papers') {
          void onDeletePapers(confirmDialog.paperIds, confirmDialog.deleteFiles);
          return;
        }

        if (confirmDialog.kind === 'clear-paper-rag-index') {
          void onClearPaperRagIndex(confirmDialog.paper);
          return;
        }

        if (confirmDialog.kind === 'batch-rag-index') {
          const request = {
            mode: confirmDialog.mode === 'parse-updated' ? ('rebuild' as const) : confirmDialog.mode,
            paperIds: confirmDialog.selection.candidateIds,
          };
          setConfirmDialog(null);
          onBatchRagIndex?.(request);
          return;
        }

        void onDeletePaper(confirmDialog.paper, confirmDialog.deleteFiles);
      }}
    />
  );
}
