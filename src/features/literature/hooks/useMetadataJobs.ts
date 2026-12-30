import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import {
  addLibraryAttachment,
  removeLibraryAttachment,
  selectLibraryPdfFiles,
  type UpdateLibraryPaperRequest,
  getLibraryPaper,
  updateLibraryPaper,
  updateTranslatedPdfLanguages,
} from '../../../services/library';
import {
  extractLiteratureMetadataWithLlm,
  lookupLiteratureMetadata,
} from '../../../services/metadata';
import { extractLocalPdfMetadataPreview } from '../../../services/pdfMetadata';
import { startRetainPdfTranslationOnce } from '../../../services/retainPdf';
import { isChineseDominant, isChineseText } from '../../../utils/languageDetect';
import { ATTACHMENT_KIND_TRANSLATED_PDF } from '../../../utils/libraryPaper';
import type { LiteraturePaper, PaperTier } from '../../../types/library';
import type { MetadataLookupResult } from '../../../types/metadata';
import type { QaModelPreset } from '../../../types/reader';
import { paperTierLabel } from '../libraryFilters';
import { paperPdfPath, paperTranslatedPdfAttachment } from '../literatureUi';
import { metadataUpdateForPaper } from '../literatureLibraryUtils';
import { emitNativePaperUpdated, LIBRARY_METADATA_ENRICH_REQUEST_EVENT } from '../libraryEvents';
import { readPdfPageCount } from '../pdfPageCount';
import { confirmAction } from '../../../ui/confirmHost';
import { toast } from '../../../ui/toast';
import type { LibraryCatalog } from './useLibraryCatalog';
import { fetchAllLibraryPapers } from './useLibraryCatalog';
import type { MetadataParseDialogState } from '../dialogs/MetadataParseDialog';
import type { LibraryConfirmDialogState } from './useBatchOperations';
import { buildManualMetadataUpdateRequest } from '../manualMetadataPatch';
import { shouldTriggerPdfNamingSyncForMetadataRequest } from '../pdfFilenameNormalizeUi';

type PdfNamingSyncKind = 'metadata' | 'translatedLanguage';

type LocaleText = (zh: string, en: string) => string;

export interface TranslatedLanguageEditRequest {
  paper: LiteraturePaper;
  attachmentId: string;
}

interface TranslatedPdfAttachDraft {
  paper: LiteraturePaper;
  sourcePath: string;
}

export interface MetadataJobsOptions {
  catalog: LibraryCatalog;
  demoMode: boolean;
  l: LocaleText;
  metadataLlmPreset: QaModelPreset | null;
  setStatusMessage: Dispatch<SetStateAction<string>>;
  setError: Dispatch<SetStateAction<string>>;
  setPaperSaving: Dispatch<SetStateAction<boolean>>;
  setDialogBusy: Dispatch<SetStateAction<boolean>>;
  setConfirmDialog: Dispatch<SetStateAction<LibraryConfirmDialogState | null>>;
  onPdfNamingSync?: (paperIds: string[], kind: PdfNamingSyncKind) => void | Promise<void>;
}

export interface BulkMetadataFailureDetail {
  paperId: string;
  title: string;
  reason: string;
}

const MAX_BULK_METADATA_FAILURE_DETAILS = 10;

export interface MetadataJobsState {
  metadataWorking: boolean;
  setMetadataWorking: Dispatch<SetStateAction<boolean>>;
  bulkMetadataWorking: boolean;
  bulkMetadataFailures: BulkMetadataFailureDetail[];
  metadataDialog: MetadataParseDialogState | null;
  setMetadataDialog: Dispatch<SetStateAction<MetadataParseDialogState | null>>;
  metadataDialogBusy: boolean;
  tagDialogPaper: LiteraturePaper | null;
  setTagDialogPaper: Dispatch<SetStateAction<LiteraturePaper | null>>;
  translatedPdfLanguageDraft: TranslatedLanguageEditRequest | null;
  setTranslatedPdfLanguageDraft: Dispatch<SetStateAction<TranslatedLanguageEditRequest | null>>;
  translatedPdfAttachDraft: TranslatedPdfAttachDraft | null;
  setTranslatedPdfAttachDraft: Dispatch<SetStateAction<TranslatedPdfAttachDraft | null>>;
  resolveLlmMetadataFallback: (input: {
    title: string;
    excerptText: string | null | undefined;
  }) => Promise<MetadataLookupResult | null>;
  handleEnrichAllMetadata: () => Promise<void>;
  handleCancelEnrichAllMetadata: () => void;
  handleSubmitMetadataDialog: () => Promise<void>;
  handleSavePaper: (request: UpdateLibraryPaperRequest, categoryIds?: string[]) => Promise<LiteraturePaper | void>;
  handleToggleFavorite: (paper: LiteraturePaper) => Promise<void>;
  handleSetPaperTier: (paper: LiteraturePaper, tier: PaperTier | null) => Promise<void>;
  handleSubmitPaperTag: (tagName: string) => Promise<void>;
  handleAttachTranslatedPdf: (paper: LiteraturePaper) => Promise<void>;
  handleGenerateTranslatedPdf: (paper: LiteraturePaper) => Promise<void>;
  handleConfirmTranslatedPdfAttach: (language: string | null) => Promise<void>;
  handleRemoveTranslatedPdf: (paper: LiteraturePaper) => void;
  handleUpdateTranslatedPdfLanguage: (
    paper: LiteraturePaper,
    attachmentId: string,
    language: string | null,
  ) => Promise<void>;
  removeTranslatedPdfAfterConfirm: (attachmentId: string) => Promise<void>;
}

/** 元数据任务：LLM/远程抓取、批量补全、解析应用，以及文献记录与译版附件的保存结果。 */
export function useMetadataJobs({
  catalog,
  demoMode,
  l,
  metadataLlmPreset,
  setStatusMessage,
  setError,
  setPaperSaving,
  setDialogBusy,
  setConfirmDialog,
  onPdfNamingSync,
}: MetadataJobsOptions): MetadataJobsState {
  const {
    libraryStorageDir,
    allPapersSnapshotRef,
    refreshAll,
    reloadAfterPaperUpdate,
    showDemoLockedMessage,
  } = catalog;

  const [metadataWorking, setMetadataWorking] = useState(false);
  const [bulkMetadataWorking, setBulkMetadataWorking] = useState(false);
  const [bulkMetadataFailures, setBulkMetadataFailures] = useState<BulkMetadataFailureDetail[]>([]);
  const [metadataDialog, setMetadataDialog] = useState<MetadataParseDialogState | null>(null);
  const [metadataDialogBusy, setMetadataDialogBusy] = useState(false);
  const [tagDialogPaper, setTagDialogPaper] = useState<LiteraturePaper | null>(null);
  const [translatedPdfLanguageDraft, setTranslatedPdfLanguageDraft] = useState<TranslatedLanguageEditRequest | null>(null);
  const [translatedPdfAttachDraft, setTranslatedPdfAttachDraft] = useState<TranslatedPdfAttachDraft | null>(null);
  const paperSaveInFlightRef = useRef(false);
  const bulkMetadataAbortRef = useRef<AbortController | null>(null);

  useEffect(() => () => {
    bulkMetadataAbortRef.current?.abort();
  }, []);

  const handleCancelEnrichAllMetadata = useCallback(() => {
    bulkMetadataAbortRef.current?.abort();
  }, []);

  // 中文文献元数据 LLM 兑底：Crossref/OpenAlex 对中文论文覆盖有限，远程检索未命中时，
  // 使用配置的大模型从文献首页文本直接抽取标题、作者、期刊、摘要、关键词等字段。
  // 只对中文文献启用，避免对英文文献的检索 miss 浪费模型调用。
  const resolveLlmMetadataFallback = useCallback(
    async (input: {
      title: string;
      excerptText: string | null | undefined;
    }): Promise<MetadataLookupResult | null> => {
      const preset = metadataLlmPreset;

      if (!preset?.apiKey?.trim() || !preset.baseUrl?.trim() || !preset.model?.trim()) {
        return null;
      }

      const excerptText = input.excerptText?.trim() ?? '';

      if (!excerptText) {
        return null;
      }

      if (!isChineseText(input.title) && !isChineseDominant(excerptText)) {
        return null;
      }

      return extractLiteratureMetadataWithLlm({
        baseUrl: preset.baseUrl.trim(),
        apiKey: preset.apiKey.trim(),
        model: preset.model.trim(),
        apiMode: preset.apiMode,
        maxOutputTokens: preset.maxOutputTokens,
        title: input.title,
        excerptText,
      }).catch(() => null);
    },
    [metadataLlmPreset],
  );

  async function lookupPaperMetadata(paper: LiteraturePaper, title: string, doi?: string | null) {
    const path = paperPdfPath(paper, libraryStorageDir);
    const readPreview = () => path ? extractLocalPdfMetadataPreview(path).catch(() => null) : null;
    const suppliedDoi = doi?.trim();
    const preview = suppliedDoi ? null : await readPreview();
    const metadata = await lookupLiteratureMetadata({
      doi: suppliedDoi || preview?.doi || null,
      title,
      path,
    });
    if (metadata) return metadata;

    const page = suppliedDoi ? await readPreview() : preview;
    return resolveLlmMetadataFallback({ title, excerptText: page?.firstPageText });
  }

  const handleEnrichAllMetadata = async () => {
    if (demoMode) {
      showDemoLockedMessage();
      return;
    }

    if (bulkMetadataWorking) {
      return;
    }

    const controller = new AbortController();
    bulkMetadataAbortRef.current = controller;
    setBulkMetadataWorking(true);
    setBulkMetadataFailures([]);
    setError('');

    try {
      const allPapers = await fetchAllLibraryPapers();
      if (controller.signal.aborted) {
        setStatusMessage(l('已取消批量解析文献元数据。', 'Bulk metadata parsing cancelled.'));
        return;
      }

      if (allPapers.length === 0) {
        setStatusMessage(l('当前文库没有可解析的文献', 'There are no papers to parse.'));
        return;
      }

      let updatedCount = 0;
      let unchangedCount = 0;
      let missedCount = 0;
      let failedCount = 0;
      let conflictSkippedCount = 0;
      const updatedPaperIds: string[] = [];
      const updatedPapers: LiteraturePaper[] = [];
      const failureDetails: BulkMetadataFailureDetail[] = [];

      const buildVersionedUpdate = (targetPaper: LiteraturePaper, metadata: MetadataLookupResult) => {
        const patch = metadataUpdateForPaper(targetPaper, metadata);
        if (!patch) return null;
        return {
          ...patch,
          expectedUpdatedAt: targetPaper.updatedAt,
        };
      };

      for (const [index, paper] of allPapers.entries()) {
        if (controller.signal.aborted) {
          break;
        }
        setStatusMessage(
          l(
            `正在解析元数据：${index + 1}/${allPapers.length} - ${paper.title}`,
            `Parsing metadata: ${index + 1}/${allPapers.length} - ${paper.title}`,
          ),
        );

        try {
          const metadata = await lookupPaperMetadata(paper, paper.title, paper.doi);
          if (controller.signal.aborted) {
            break;
          }

          if (!metadata) {
            missedCount += 1;
            continue;
          }

          const initialUpdate = buildVersionedUpdate(paper, metadata);

          if (!initialUpdate) {
            unchangedCount += 1;
            continue;
          }

          let updatedPaper: LiteraturePaper | null = null;
          try {
            updatedPaper = await updateLibraryPaper(initialUpdate);
          } catch (writeError) {
            const writeMessage = writeError instanceof Error ? writeError.message : String(writeError);
            if (!writeMessage.includes('PAPER_CONFLICT')) {
              throw writeError;
            }
            // 并发编辑冲突：重读最新版本并按非破坏性规则重新合并一次；若仍冲突则跳过不覆盖。
            const latestPaper = await getLibraryPaper(paper.id);
            if (!latestPaper || controller.signal.aborted) {
              conflictSkippedCount += 1;
              continue;
            }
            const mergedUpdate = buildVersionedUpdate(latestPaper, metadata);
            if (!mergedUpdate) {
              unchangedCount += 1;
              continue;
            }
            try {
              updatedPaper = await updateLibraryPaper(mergedUpdate);
            } catch (retryError) {
              const retryMessage = retryError instanceof Error ? retryError.message : String(retryError);
              if (retryMessage.includes('PAPER_CONFLICT')) {
                conflictSkippedCount += 1;
                continue;
              }
              throw retryError;
            }
          }

          if (updatedPaper) {
            updatedPapers.push(updatedPaper);
          }
          updatedPaperIds.push(updatedPaper?.id ?? paper.id);
          updatedCount += 1;
        } catch (paperError) {
          if (controller.signal.aborted) {
            break;
          }
          failedCount += 1;
          if (failureDetails.length < MAX_BULK_METADATA_FAILURE_DETAILS) {
            failureDetails.push({
              paperId: paper.id,
              title: paper.title || paper.id,
              reason: paperError instanceof Error ? paperError.message : String(paperError),
            });
          }
        }
      }

      setBulkMetadataFailures(failureDetails);
      for (const updatedPaper of updatedPapers) {
        emitNativePaperUpdated(updatedPaper);
      }
      await refreshAll();

      const conflictSuffix = conflictSkippedCount > 0
        ? l(`，跳过并发冲突 ${conflictSkippedCount}`, `, ${conflictSkippedCount} skipped due to concurrent edits`)
        : '';
      const summary = controller.signal.aborted
        ? l(
            `已取消元数据解析：已更新 ${updatedCount}，无需更新 ${unchangedCount}，未匹配 ${missedCount}，失败 ${failedCount}${conflictSuffix}。`,
            `Metadata parsing cancelled: ${updatedCount} updated, ${unchangedCount} unchanged, ${missedCount} not matched, ${failedCount} failed${conflictSuffix}.`,
          )
        : l(
            `元数据解析完成：更新 ${updatedCount}，无需更新 ${unchangedCount}，未匹配 ${missedCount}，失败 ${failedCount}${conflictSuffix}。`,
            `Metadata parsing finished: ${updatedCount} updated, ${unchangedCount} unchanged, ${missedCount} not matched, ${failedCount} failed${conflictSuffix}.`,
          );

      setStatusMessage(summary);

      if (failedCount > 0) {
        const detailLines = failureDetails
          .map((item) => `${item.title}: ${item.reason}`)
          .join('；');
        setError(detailLines ? `${summary} ${detailLines}` : summary);
      }
      if (updatedPaperIds.length > 0) {
        void onPdfNamingSync?.(updatedPaperIds, 'metadata');
      }
    } catch (nextError) {
        const message =
          nextError instanceof Error
            ? nextError.message
            : l('批量解析文献元数据失败', 'Failed to parse metadata for all papers');
      setError(message);
      setStatusMessage(message);
    } finally {
      if (bulkMetadataAbortRef.current === controller) {
        bulkMetadataAbortRef.current = null;
      }
      setBulkMetadataWorking(false);
    }
  };

  const handleEnrichAllMetadataRef = useRef(handleEnrichAllMetadata);
  handleEnrichAllMetadataRef.current = handleEnrichAllMetadata;

  useEffect(() => {
    const handleMetadataEnrichRequest = () => {
      void handleEnrichAllMetadataRef.current();
    };

    window.addEventListener(LIBRARY_METADATA_ENRICH_REQUEST_EVENT, handleMetadataEnrichRequest);

    return () => {
      window.removeEventListener(LIBRARY_METADATA_ENRICH_REQUEST_EVENT, handleMetadataEnrichRequest);
    };
  }, []);

  const handleSubmitMetadataDialog = async () => {
    if (demoMode) {
      showDemoLockedMessage();
      setMetadataDialog(null);
      return;
    }

    if (!metadataDialog || metadataDialogBusy) {
      return;
    }

    const title = metadataDialog.title.trim();
    const doi = metadataDialog.doi.trim();

    if (!title && !doi) {
      setError(l('请输入标题或 DOI 后再解析元数据。', 'Enter a title or DOI before parsing metadata.'));
      return;
    }

    setMetadataDialogBusy(true);
    setError('');

    try {
      const metadata = await lookupPaperMetadata(
        metadataDialog.paper,
        title || metadataDialog.paper.title,
        doi,
      );

      const updateRequest = buildManualMetadataUpdateRequest(
        metadataDialog.paper,
        metadata,
        { title, doi },
      );

      if (!metadata && !updateRequest) {
        setStatusMessage(l('未匹配到元数据，请调整标题或 DOI 后重试。', 'No metadata matched. Adjust the title or DOI and try again.'));
        setError(l('未匹配到元数据。', 'No metadata matched.'));
        return;
      }

      if (!updateRequest) {
        setMetadataDialog(null);
        setStatusMessage(l('文献元数据已是最新。', 'Paper metadata is already up to date.'));
        return;
      }

      const updatedPaper = await updateLibraryPaper(updateRequest);
      await reloadAfterPaperUpdate(updatedPaper);
      emitNativePaperUpdated(updatedPaper);
      void onPdfNamingSync?.([updatedPaper.id], 'metadata');
      setMetadataDialog(null);
      setStatusMessage(
        metadata
          ? l('文献元数据已更新。', 'Paper metadata updated.')
          : l('未匹配到远程元数据，已保存手动输入的标题或 DOI。', 'No remote metadata matched. Manual title or DOI saved.'),
      );
    } catch (nextError) {
      const message =
        nextError instanceof Error ? nextError.message : l('解析文献元数据失败', 'Failed to parse paper metadata');
      setError(message);
      setStatusMessage(message);
    } finally {
      setMetadataDialogBusy(false);
    }
  };

  const handleSavePaper = async (request: UpdateLibraryPaperRequest, categoryIds?: string[]) => {
    if (demoMode) {
      showDemoLockedMessage();
      throw new Error(l('演示模式不可修改文献。', 'Paper changes are disabled in demo mode.'));
    }

    if (paperSaveInFlightRef.current) {
      throw new Error(l('文献信息正在保存。', 'Paper metadata is already being saved.'));
    }
    paperSaveInFlightRef.current = true;
    setPaperSaving(true);
    setError('');

    try {
      let update = request;
      if (categoryIds !== undefined && request.categoryIds === undefined) {
        // Older callers pass their desired categories separately from the metadata.
        const base = request.expectedCategoryIds === undefined
          ? allPapersSnapshotRef.current.find(paper => paper.id === request.paperId) ?? await getLibraryPaper(request.paperId)
          : undefined;
        update = {
          ...request,
          expectedUpdatedAt: request.expectedUpdatedAt ?? base?.updatedAt,
          expectedCategoryIds: request.expectedCategoryIds ?? base?.categoryIds,
          categoryIds,
        };
      }
      const updatedPaper = await updateLibraryPaper(update);

      const currentSnapshot = allPapersSnapshotRef.current;
      const hasPaper = currentSnapshot.some((paper) => paper.id === updatedPaper.id);
      const nextSnapshot = hasPaper
        ? currentSnapshot.map((paper) => paper.id === updatedPaper.id ? updatedPaper : paper)
        : [...currentSnapshot, updatedPaper];
      allPapersSnapshotRef.current = nextSnapshot;

      await reloadAfterPaperUpdate(updatedPaper);
      emitNativePaperUpdated(updatedPaper);
      setStatusMessage(l('文献信息已保存', 'Paper metadata saved'));
      if (shouldTriggerPdfNamingSyncForMetadataRequest(request)) {
        void onPdfNamingSync?.([updatedPaper.id], 'metadata');
      }
      return updatedPaper;
    } catch (nextError) {
      if (nextError instanceof Error && nextError.message.includes('PAPER_CONFLICT')) {
        const notice = l('文献已更新，请核对最新版本后再保存。', 'The paper changed. Review the latest version before saving.');
        setError(notice);
        setStatusMessage(notice);
        await refreshAll();
        throw nextError;
      }
      const message =
        nextError instanceof Error ? nextError.message : l('保存文献信息失败', 'Failed to save paper metadata');
      setError(message);
      setStatusMessage(message);
      throw nextError;
    } finally {
      paperSaveInFlightRef.current = false;
      setPaperSaving(false);
    }
  };

  const handleToggleFavorite = async (paper: LiteraturePaper) => {
    const nextFavorite = !paper.isFavorite;
    setPaperSaving(true);
    setError('');

    try {
      const updatedPaper = await updateLibraryPaper({
        paperId: paper.id,
        expectedUpdatedAt: paper.updatedAt,
        isFavorite: nextFavorite,
      });

      await reloadAfterPaperUpdate(updatedPaper);
      emitNativePaperUpdated(updatedPaper);
      setStatusMessage(
        nextFavorite
          ? l('已加入收藏', 'Added to favorites')
          : l('已取消收藏', 'Removed from favorites'),
      );
    } catch (nextError) {
      const message =
        nextError instanceof Error ? nextError.message : l('更新收藏状态失败', 'Failed to update favorite status');
      setError(message);
      setStatusMessage(message);
    } finally {
      setPaperSaving(false);
    }
  };

  const handleSetPaperTier = async (paper: LiteraturePaper, tier: PaperTier | null) => {
    if (demoMode) {
      showDemoLockedMessage();
      return;
    }

    setPaperSaving(true);
    setError('');

    try {
      const updatedPaper = await updateLibraryPaper({
        paperId: paper.id,
        expectedUpdatedAt: paper.updatedAt,
        tier,
      });

      await reloadAfterPaperUpdate(updatedPaper);
      emitNativePaperUpdated(updatedPaper);
      const message = tier
        ? l(`已将分档设为 ${paperTierLabel(tier, l)}`, `Set tier to ${paperTierLabel(tier, l)}`)
        : l('已清除文献分档', 'Cleared paper tier');
      toast.success(message);
    } catch (nextError) {
      const message =
        nextError instanceof Error ? nextError.message : l('更新文献分档失败', 'Failed to update paper tier');
      setError(message);
      setStatusMessage(message);
    } finally {
      setPaperSaving(false);
    }
  };

  const handleSubmitPaperTag = async (tagName: string) => {
    if (demoMode) {
      showDemoLockedMessage();
      setTagDialogPaper(null);
      return;
    }

    if (!tagDialogPaper) {
      return;
    }

    const normalizedTag = tagName.trim();

    if (!normalizedTag) {
      return;
    }

    const existingTags = tagDialogPaper.tags.map((tag) => tag.name.trim()).filter(Boolean);
    const hasTag = existingTags.some(
      (tag) => tag.toLocaleLowerCase() === normalizedTag.toLocaleLowerCase(),
    );

    if (hasTag) {
      setTagDialogPaper(null);
      setStatusMessage(l(`标签已存在：${normalizedTag}`, `Tag already exists: ${normalizedTag}`));
      return;
    }

    setDialogBusy(true);
    setError('');

    try {
      const updatedPaper = await updateLibraryPaper({
        paperId: tagDialogPaper.id,
        expectedUpdatedAt: tagDialogPaper.updatedAt,
        tags: [...existingTags, normalizedTag],
      });
      await reloadAfterPaperUpdate(updatedPaper);
      emitNativePaperUpdated(updatedPaper);
      setTagDialogPaper(null);
      setStatusMessage(l(`已添加标签：${normalizedTag}`, `Added tag: ${normalizedTag}`));
    } catch (nextError) {
      const rawMessage = nextError instanceof Error ? nextError.message : '';
      const message = rawMessage.includes('PAPER_CONFLICT')
        ? l('文献已被外部更新，请刷新后重新添加标签。', 'This paper was modified externally. Refresh before adding the tag.')
        : (rawMessage || l('添加标签失败', 'Failed to add tag'));
      setError(message);
      setStatusMessage(message);
    } finally {
      setDialogBusy(false);
    }
  };

  const handleAttachTranslatedPdf = async (paper: LiteraturePaper) => {
    if (demoMode) {
      showDemoLockedMessage();
      return;
    }

    setError('');

    try {
      const paths = await selectLibraryPdfFiles();
      const sourcePath = paths[0];

      if (!sourcePath) {
        return;
      }
      setTranslatedPdfAttachDraft({ paper, sourcePath });
    } catch (nextError) {
      const message = nextError instanceof Error
        ? nextError.message
        : l('附加翻译版 PDF 失败', 'Failed to attach the translated PDF');
      setError(message);
      setStatusMessage(message);
    } finally {
      setPaperSaving(false);
    }
  };

  const handleGenerateTranslatedPdf = async (paper: LiteraturePaper) => {
    if (demoMode) {
      showDemoLockedMessage();
      return;
    }

    setError('');
    try {
      await startRetainPdfTranslationOnce(paper.id);
      const message = l(`已提交 RetainPDF 翻译：${paper.title}`, `RetainPDF translation started: ${paper.title}`);
      toast.info(message, {
        description: l(
          '任务在后台执行，完成后会自动下载并附加译版 PDF。',
          'The task runs in the background. The translated PDF will be attached automatically when ready.',
        ),
      });
    } catch (nextError) {
      const message = nextError instanceof Error
        ? nextError.message
        : l('启动 RetainPDF 翻译失败', 'Failed to start RetainPDF translation');
      setError(message);
      setStatusMessage(message);
    }
  };

  const handleConfirmTranslatedPdfAttach = async (language: string | null) => {
    if (!translatedPdfAttachDraft) return;
    const { paper, sourcePath } = translatedPdfAttachDraft;
    setPaperSaving(true);
    try {
      const originalPath = paperPdfPath(paper, libraryStorageDir);
      const [originalPages, translatedPages] = await Promise.all([
        originalPath ? readPdfPageCount(originalPath) : Promise.resolve(null),
        readPdfPageCount(sourcePath),
      ]);
      if (originalPages && translatedPages && originalPages !== translatedPages) {
        const proceed = await confirmAction({
          title: l('翻译版 PDF 页数与原文不一致', 'Translated PDF page count differs'),
          description: l(
            `翻译版 PDF 页数（${translatedPages} 页）与原版（${originalPages} 页）不一致，对照阅读时页码可能错位。仍要附加吗？`,
            `The translated PDF has ${translatedPages} pages, but the original has ${originalPages}. Page alignment in compare mode may be off. Attach anyway?`,
          ),
        });
        if (!proceed) { setStatusMessage(l('已取消附加翻译版 PDF', 'Translated PDF attachment cancelled')); setTranslatedPdfAttachDraft(null); return; }
      }
      const currentPrimary = paperTranslatedPdfAttachment(paper, libraryStorageDir)?.attachment ?? null;
      const replacing = Boolean(currentPrimary);
      const { attachmentOutcome: outcome, ...updatedPaper } = await addLibraryAttachment({
        paperId: paper.id,
        sourcePath,
        kind: ATTACHMENT_KIND_TRANSLATED_PDF,
        language,
        variant: 'standard',
        ...(replacing && currentPrimary
          ? {
            replaceExisting: true,
            replaceAttachmentId: currentPrimary.id,
            deleteReplacedFile: true,
          }
          : {}),
      });
      const changedAttachment = updatedPaper.attachments.find(item => item.id === outcome?.attachmentId);
      if (outcome?.status === 'duplicate') {
        setStatusMessage(l('该译版已存在', 'This translated PDF is already attached'));
      } else if (replacing) {
        setStatusMessage(l('已替换翻译版 PDF', 'Translated PDF replaced'));
      } else {
        setStatusMessage(l('已附加翻译版 PDF', 'Translated PDF attached'));
      }
      await reloadAfterPaperUpdate(updatedPaper);
      emitNativePaperUpdated(updatedPaper);
      setTranslatedPdfAttachDraft(null);
      if (changedAttachment && outcome?.status === 'duplicate' && await confirmAction({
        title: l('该译版已存在', 'Translated PDF already attached'),
        description: changedAttachment.fileName,
        confirmLabel: l('设置这份译版的语言', 'Set language for this translated PDF'),
      })) {
        setTranslatedPdfLanguageDraft({ paper: updatedPaper, attachmentId: changedAttachment.id });
      } else if (outcome?.status === 'replaced' && currentPrimary && changedAttachment
        && (currentPrimary.language ?? null) !== (changedAttachment.language ?? null)) {
        void onPdfNamingSync?.([paper.id], 'translatedLanguage');
      }
    } catch (nextError) {
      setError(nextError instanceof Error ? nextError.message : l('附加翻译版 PDF 失败', 'Failed to attach the translated PDF'));
      throw nextError;
    } finally { setPaperSaving(false); }
  };

  const handleRemoveTranslatedPdf = (paper: LiteraturePaper) => {
    if (demoMode) {
      showDemoLockedMessage();
      return;
    }

    const attachment = paperTranslatedPdfAttachment(paper, libraryStorageDir)?.attachment;

    if (!attachment) {
      return;
    }

    setConfirmDialog({
      kind: 'remove-translated-pdf',
      paper,
      attachmentId: attachment.id,
      fileName: attachment.fileName,
    });
  };

  const handleUpdateTranslatedPdfLanguage = async (
    paper: LiteraturePaper,
    attachmentId: string,
    language: string | null,
  ) => {
    if (demoMode) { showDemoLockedMessage(); throw new Error(l('演示模式不可修改', 'Changes are disabled in demo mode')); }
    const attachment = paper.attachments.find((item) => item.id === attachmentId && item.kind === ATTACHMENT_KIND_TRANSLATED_PDF);
    if (!attachment) throw new Error(l('译版附件已不存在，请刷新后重试', 'Translated attachment no longer exists; refresh and retry'));
    setPaperSaving(true);
    try {
      const result = await updateTranslatedPdfLanguages({ changes: [{
        paperId: paper.id,
        attachmentId,
        expectedLanguage: attachment.language ?? null,
        language,
      }] });
      for (const updatedPaper of result.papers) emitNativePaperUpdated(updatedPaper);
      setStatusMessage(l('译版语言已更新', 'Translated PDF language updated'));
      try {
        for (const updatedPaper of result.papers) await reloadAfterPaperUpdate(updatedPaper);
      } finally {
        if (result.changedCount > 0) void onPdfNamingSync?.([paper.id], 'translatedLanguage');
      }
    } finally { setPaperSaving(false); }
  };

  const removeTranslatedPdfAfterConfirm = async (attachmentId: string) => {
    setPaperSaving(true);
    setDialogBusy(true);
    setError('');

    try {
      const updatedPaper = await removeLibraryAttachment({ attachmentId, deleteFile: true });
      await reloadAfterPaperUpdate(updatedPaper);
      emitNativePaperUpdated(updatedPaper);
      setStatusMessage(l('已移除翻译版 PDF', 'Translated PDF removed'));
      setConfirmDialog(null);
    } catch (nextError) {
      const message = nextError instanceof Error
        ? nextError.message
        : l('移除翻译版 PDF 失败', 'Failed to remove the translated PDF');
      setError(message);
      setStatusMessage(message);
    } finally {
      setPaperSaving(false);
      setDialogBusy(false);
    }
  };

  return {
    metadataWorking,
    setMetadataWorking,
    bulkMetadataWorking,
    bulkMetadataFailures,
    metadataDialog,
    setMetadataDialog,
    metadataDialogBusy,
    tagDialogPaper,
    setTagDialogPaper,
    translatedPdfAttachDraft,
    translatedPdfLanguageDraft,
    setTranslatedPdfLanguageDraft,
    setTranslatedPdfAttachDraft,
    resolveLlmMetadataFallback,
    handleEnrichAllMetadata,
    handleCancelEnrichAllMetadata,
    handleSubmitMetadataDialog,
    handleSavePaper,
    handleToggleFavorite,
    handleSetPaperTier,
    handleSubmitPaperTag,
    handleAttachTranslatedPdf,
    handleGenerateTranslatedPdf,
    handleConfirmTranslatedPdfAttach,
    handleRemoveTranslatedPdf,
    handleUpdateTranslatedPdfLanguage,
    removeTranslatedPdfAfterConfirm,
  };
}
