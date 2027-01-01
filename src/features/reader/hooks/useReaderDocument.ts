import { blockTypeLabel } from '../../blocks/blockTypeLabel';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { attachmentSource, canUseOriginal } from '../readerAttachments';
import { extractTranslatableMarkdownFromMineruBlock, resolveMineruBlockContentSource } from '../../../services/mineru';
import { formatTranslationForMarkdownDisplay } from '../../../utils/tableTranslation';
import { startRetainPdfTranslationOnce } from '../../../services/retainPdf';
import { isPaperTaskRunning } from '../paperTaskState';
import type {
  PdfBlockSelectContext,
  PdfHighlightTarget,
  PositionedMineruBlock,
  SelectedExcerpt,
  SummaryBlockInput,
  WorkspaceItem,
} from '../../../types/reader';
import { buildMineruCachePaths } from '../../../utils/mineruCache';
import { getFileNameFromPath } from '../../../utils/text';
import { estimateMineruParseBytes, estimatePdfDocumentBytes } from '../readerResourceBudget';
import { getPdfSourceSignature } from '../../pdf/pdfDocumentSource';
import { DEFAULT_SELECTION_MAX_CHARS } from '../documentReaderShared';
import { useDocumentTranslation } from '../useDocumentTranslation';
import { useBlockReparseOverrides } from '../../blocks/useBlockReparseOverrides';
import { applyMineruOutlineEdits } from '../../../services/parseEdits';
import { setActiveReadingPriorityHint } from '../../../services/rag';
import { buildReaderRagDocumentKey } from '../readerRag';
import {
  buildAvailablePdfOptions,
  canSwitchToOriginalPdf,
  findCurrentPdfEntry,
  registeredReaderPdfEntries,
  resolveAnnotationSaveDirectory,
  resolveCurrentLocalPdfPath,
  resolveCurrentPdfVariantLabel,
  resolveOriginalPdfPath,
} from '../documentReaderPdfOptions.ts';
import { getMineruContentSignature, getSummaryBlockInputs } from '../documentReaderSummarySource';
import { formatReaderDocumentSource } from '../readerWorkspaceShared';
import { computeReaderPathHotSync } from '../readerPdfPathSync.ts';
import type { ReaderTabState } from './readerTabContext';
import { useReaderMineruLifecycle } from './useReaderMineruLifecycle';
import { useReaderHistoryAndLayout } from './useReaderHistoryAndLayout';
import { useReaderDocumentOpen } from './useReaderDocumentOpen';
import { useReaderCloudParse } from './useReaderCloudParse';

const EMPTY_SUMMARY_BLOCK_INPUTS: SummaryBlockInput[] = [];
/**
 * 解析编辑按「解析目录」归档：同一份 content_list 及其 Markdown 回退共享一份编辑。
 * 云端伪路径（cloud:file:batch）没有真实目录，回退到当前文献的缓存目录。
 */
function resolveParseEditPath(
  mineruPath: string,
  document: WorkspaceItem | null | undefined,
  mineruCacheDir: string,
): string {
  const trimmed = mineruPath.trim();

  if (trimmed && !trimmed.startsWith('cloud:')) {
    const separatorIndex = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
    return separatorIndex > 0 ? trimmed.slice(0, separatorIndex) : trimmed;
  }

  if (document && mineruCacheDir.trim()) {
    return buildMineruCachePaths(mineruCacheDir.trim(), document).directory;
  }

  return trimmed;
}

export function useReaderDocument(state: ReaderTabState) {
  const {
    currentDocument, pdfPath, pdfSource, paperSummarySourceKey, document, pdfScrollPositionsRef,
    pdfReadingHeatmapsRef, setCurrentDocument, setPdfPath, setPdfSource, setPaperSummarySourceKey,
    onAttachTranslatedPdf, setAttachTranslatedPdfBusy, setError, setStatusMessage, l,
    readerLocaleText, mineruPath, settings, flatBlocks, activeBlockId, setActiveBlockId,
    setHoveredBlockId, setActivePdfHighlight, libraryOperation, onOpenPreferences, selectedExcerpt,
    selectionTranslationModelPreset, translationModelPreset, translationSnapshot,
    updateLibraryOperation, lRef, readingViewMode, pdfData, pdfPageCountSnapshot,
    pdfDocumentErrorSnapshot, mineruPages, tabId, onMemoryEstimateChange, projectPdfFiles,
    mineruOutlineIndex, setPdfHighlightSignal, setBlockScrollSignal, lastCapturedSelectionRef,
    autoTranslatedSelectionKeyRef, setSelectedExcerpt,
  } = state;
  const hotSyncStateRef = useRef({
    currentDocument,
    pdfPath,
    pdfSource,
    paperSummarySourceKey,
  });
  hotSyncStateRef.current = {
    currentDocument,
    pdfPath,
    pdfSource,
    paperSummarySourceKey,
  };

  useEffect(() => {
    const snapshot = hotSyncStateRef.current;
    const synced = computeReaderPathHotSync({
      currentDocument: snapshot.currentDocument,
      incomingDocument: document,
      currentPdfPath: snapshot.pdfPath,
      currentPdfSource: snapshot.pdfSource,
      currentSummarySourceKey: snapshot.paperSummarySourceKey,
      scrollPositions: pdfScrollPositionsRef.current,
      readingHeatmaps: pdfReadingHeatmapsRef.current,
    });
    if (!synced.changed) return;

    pdfScrollPositionsRef.current = synced.nextScrollPositions;
    pdfReadingHeatmapsRef.current = synced.nextReadingHeatmaps;
    setCurrentDocument(synced.nextDocument);
    if (synced.nextPdfPath !== snapshot.pdfPath) {
      setPdfPath(synced.nextPdfPath);
    }
    if (synced.nextPdfSource !== snapshot.pdfSource) {
      setPdfSource(synced.nextPdfSource);
    }
    if (synced.nextSummarySourceKey !== snapshot.paperSummarySourceKey) {
      setPaperSummarySourceKey(synced.nextSummarySourceKey);
    }
  }, [
    document,
    pdfReadingHeatmapsRef,
    pdfScrollPositionsRef,
    setCurrentDocument,
    setPaperSummarySourceKey,
    setPdfPath,
    setPdfSource,
  ]);
  const handleAttachTranslatedPdf = useCallback(async () => {
      if (!onAttachTranslatedPdf || currentDocument.source !== 'native-library') {
        return;
      }

      setAttachTranslatedPdfBusy(true);

      try {
        await onAttachTranslatedPdf(currentDocument);
      } finally {
        setAttachTranslatedPdfBusy(false);
      }
    }, [currentDocument, onAttachTranslatedPdf, setAttachTranslatedPdfBusy]);
  const handleGenerateTranslatedPdf = useCallback(async () => {
      if (currentDocument.source !== 'native-library') {
        return;
      }

      setError('');
      try {
        if (!currentDocument.primaryAttachmentId && currentDocument.activeAttachmentId) {
          setStatusMessage(l('请先添加原文 PDF', 'Add the original PDF first'));
          return;
        }
        await startRetainPdfTranslationOnce(currentDocument.itemKey);
        const message = l(
          `已提交 RetainPDF 翻译：${currentDocument.title}`,
          `RetainPDF translation started: ${currentDocument.title}`,
        );
        setStatusMessage(message);
      } catch (nextError) {
        const message = nextError instanceof Error
          ? nextError.message
          : l('启动 RetainPDF 翻译失败', 'Failed to start RetainPDF translation');
        setError(message);
        setStatusMessage(message);
      }
    }, [currentDocument, l, setError, setStatusMessage]);
  const selectedSectionTitle = useMemo(
      () =>
        currentDocument.source === 'standalone'
          ? readerLocaleText('独立文献', 'Standalone Document')
          : readerLocaleText('我的文库', 'My Library'),
      [currentDocument.source, readerLocaleText],
    );
  const documentSource = useMemo(
      () => formatReaderDocumentSource(readerLocaleText, currentDocument, selectedSectionTitle),
      [currentDocument, readerLocaleText, selectedSectionTitle],
    );
  const hasDocument = Boolean(currentDocument && pdfSource);
  const parseEditPath = useMemo(
    () => resolveParseEditPath(mineruPath, currentDocument, settings.mineruCacheDir),
    [currentDocument, mineruPath, settings.mineruCacheDir],
  );
  const mineru = useReaderMineruLifecycle(state, { parseEditPath, hotSyncStateRef });
  const {
    tryLoadSavedMineruPages, applyMineruPages, saveMineruParseCache,
    tryResolveSavedPdfPath, handleOpenMineruJson,
  } = mineru;
  const blockById = useMemo(
    () => new Map(flatBlocks.map((block) => [block.blockId, block])),
    [flatBlocks],
  );
  const blocksByPage = useMemo(() => {
    const map = new Map<number, PositionedMineruBlock[]>();
    for (let i = 0; i < flatBlocks.length; i += 1) {
      const block = flatBlocks[i];
      let list = map.get(block.pageIndex);
      if (!list) {
        list = [];
        map.set(block.pageIndex, list);
      }
      list.push(block);
    }
    return map;
  }, [flatBlocks]);
  // 解析结果编辑与翻译共享同一份状态：BlockViewer 显示编辑文本，翻译按同一
  // 文本重译并按块级指纹判断译文是否过期。
  const blockReparse = useBlockReparseOverrides({
    blocks: flatBlocks,
    mineruPath,
    parsePath: parseEditPath,
    pdfSource,
    blockById,
  });
  useEffect(() => {
    // 当前块被隐藏后不能再作为激活块，否则 PDF 高亮和滚动目标会留在不存在的块上。
    if (activeBlockId && blockReparse.hiddenBlockIds.has(activeBlockId)) {
      setActiveBlockId(null);
      setHoveredBlockId(null);
      setActivePdfHighlight(null);
    }
  }, [activeBlockId, blockReparse.hiddenBlockIds, setActiveBlockId, setActivePdfHighlight, setHoveredBlockId]);
  const {
      applySelectedExcerptTranslation,
      blockTranslations,
      handleCancelDocumentTranslation,
      handleClearTranslations,
      handleRetranslateBlock,
      handleRetranslateBlocks,
      handleTranslateDocument,
      handleTranslateSelectedExcerpt,
      resetDocumentTranslationState,
      resetSelectedExcerptTranslationState,
      selectedExcerptError,
      selectedExcerptTranslation,
      selectedExcerptTranslating,
      translatedCount,
      translating,
      translationCancelling,
      translationProgressCompleted,
      translationProgressTotal,
    } = useDocumentTranslation({
      blockReparse,
      currentDocument,
      flatBlocks,
      libraryOperationRunning: isPaperTaskRunning(libraryOperation, 'translation'),
      onOpenPreferences,
      selectedExcerpt,
      selectionTranslationModelPreset,
      settings,
      setError,
      setStatusMessage,
      translationModelPreset,
      translationSnapshot,
      updateLibraryOperation,
      lRef,
    });
  // 重解析保存/恢复后：按新的有效源文本重译该块。只同步“原本已有译文”的块，
  // 避免用户从未翻译过时因一次修复意外消耗额度；未配置翻译模型或该块原本没有
  // 译文时，只保留译文过期状态，由用户手动翻译，不弹设置页打断阅读。
  const handleBlockReparseApplied = useCallback(
    (block: PositionedMineruBlock) => {
      const preset = translationModelPreset;

      if (
        !preset?.apiKey?.trim() ||
        !preset.baseUrl?.trim() ||
        !preset.model?.trim()
      ) {
        return;
      }

      if (!blockTranslations[block.blockId]?.trim()) {
        return;
      }

      void handleRetranslateBlock(block);
    },
    [blockTranslations, handleRetranslateBlock, translationModelPreset],
  );
  // 批量视觉修复结束后，把「批前原本已有译文且本次修复成功的块」一次性提交批量重译，
  // 避免修复过程中逐块触发单块重译撞上 translating 锁而漏译，也避免与视觉请求争抢限流。
  const handleBlocksReparseApplied = useCallback(
    (blocks: PositionedMineruBlock[]) => {
      if (!blocks.length) return;
      const preset = translationModelPreset;
      if (
        !preset?.apiKey?.trim() ||
        !preset.baseUrl?.trim() ||
        !preset.model?.trim()
      ) {
        return;
      }
      void handleRetranslateBlocks(blocks);
    },
    [handleRetranslateBlocks, translationModelPreset],
  );
  const currentPdfName =
      pdfSource?.kind === 'remote-url'
        ? pdfSource.fileName ||
          currentDocument.attachmentFilename ||
          currentDocument.attachmentTitle ||
          `${currentDocument.title}.pdf`
        : pdfPath
          ? findCurrentPdfEntry(document.pdfVariants ?? [], pdfPath, document.activeAttachmentId)?.name || getFileNameFromPath(pdfPath)
          : l('未打开', 'Not Opened');
  const currentJsonName = mineruPath
      ? mineruPath.startsWith('cloud:')
        ? mineruPath.replace(/^cloud:/, '')
        : getFileNameFromPath(mineruPath)
      : l('未加载', 'Not Loaded');
  const originalPdfPath = useMemo(
      () => resolveOriginalPdfPath(document, settings.remotePdfDownloadDir),
      [document, settings.remotePdfDownloadDir],
    );
  const currentLocalPdfPath = resolveCurrentLocalPdfPath(pdfPath, pdfSource);
  const compareOriginalPath = readingViewMode === 'pdf-compare' ? originalPdfPath.trim() : '';
  const effectiveSourceKey = compareOriginalPath
      ? getPdfSourceSignature({ kind: 'local-path', path: originalPdfPath })
      : getPdfSourceSignature(pdfSource);
  const effectivePdfData = compareOriginalPath ? null : pdfData;
  const pdfPageCount = pdfPageCountSnapshot?.sourceKey === effectiveSourceKey &&
      pdfPageCountSnapshot.data === effectivePdfData ? pdfPageCountSnapshot.count : 0;
  const pdfDocumentError = pdfDocumentErrorSnapshot?.sourceKey === effectiveSourceKey
      ? pdfDocumentErrorSnapshot.error : '';
  const pdfScrollSourceKey = useMemo(
      () => effectiveSourceKey || (pdfSource ? getPdfSourceSignature(pdfSource, pdfPath || currentDocument.workspaceId) : ''),
      [currentDocument.workspaceId, effectiveSourceKey, pdfPath, pdfSource],
    );
  const pendingHotSync = computeReaderPathHotSync({
    currentDocument,
    incomingDocument: document,
    currentPdfPath: pdfPath,
    currentPdfSource: pdfSource,
    currentSummarySourceKey: paperSummarySourceKey,
    scrollPositions: pdfScrollPositionsRef.current,
    readingHeatmaps: pdfReadingHeatmapsRef.current,
  });
  const effectiveScrollPositions = pendingHotSync.changed
    ? pendingHotSync.nextScrollPositions
    : pdfScrollPositionsRef.current;
  const effectiveReadingHeatmaps = pendingHotSync.changed
    ? pendingHotSync.nextReadingHeatmaps
    : pdfReadingHeatmapsRef.current;
  const pdfScrollPosition = pdfScrollSourceKey
      ? effectiveScrollPositions[pdfScrollSourceKey] ?? null
      : null;
  const estimatedMemoryBytes = useMemo(() => {
    const pdfBytes = pdfPageCount > 0
      ? estimatePdfDocumentBytes({ numPages: pdfPageCount })
      : pdfSource
        ? estimatePdfDocumentBytes({ numPages: 1 })
        : 0;
    const parseBytes = estimateMineruParseBytes(
      mineruPages && mineruPages.length > 0 ? mineruPages : flatBlocks,
    );
    return pdfBytes + parseBytes;
  }, [flatBlocks, mineruPages, pdfPageCount, pdfSource]);
  useEffect(() => {
    if (!tabId || !onMemoryEstimateChange) {
      return;
    }
    onMemoryEstimateChange(tabId, estimatedMemoryBytes);
  }, [estimatedMemoryBytes, onMemoryEstimateChange, tabId]);
  useEffect(() => {
    if (!canUseOriginal(currentDocument)) return;
    const documentKey = buildReaderRagDocumentKey(currentDocument);
    const currentActiveBlock = activeBlockId
      ? blockById.get(activeBlockId) ?? null
      : null;
    const priorityPageIndex =
      currentActiveBlock && typeof currentActiveBlock.pageIndex === 'number'
        ? currentActiveBlock.pageIndex
        : typeof pdfScrollPosition?.page === 'number' && pdfScrollPosition.page >= 1
          ? Math.floor(pdfScrollPosition.page) - 1
          : null;
    setActiveReadingPriorityHint(documentKey, { priorityPageIndex });
    return () => {
      setActiveReadingPriorityHint(documentKey, null);
    };
  }, [activeBlockId, blockById, currentDocument, pdfScrollPosition?.page]);
  const {
    restorePdfScrollPositionsForSource, flushCurrentPaperHistory, handlePdfReadingHeatmapChange,
    handlePdfScrollPositionChange, handleSplitResizeStart, pdfReadingHeatmap, persistPaneWidthRatio,
    recordLibraryReadingPosition, resetLayout, saveCurrentPaperHistory,
  } = useReaderHistoryAndLayout(state, {
    pdfScrollSourceKey, pdfPageCount, pdfScrollPosition, effectiveReadingHeatmaps, blockById,
  });
  const readerPdfFiles = useMemo(() => document.source === 'native-library'
    ? registeredReaderPdfEntries(document) : projectPdfFiles, [document, projectPdfFiles]);
  const currentPdfVariantLabel = useMemo(
      () => resolveCurrentPdfVariantLabel({
        currentLocalPdfPath,
        originalPdfPath,
        pdfSource,
        activeAttachmentId: document.activeAttachmentId,
        projectPdfFiles: readerPdfFiles,
        localize: l,
      }),
      [currentLocalPdfPath, document.activeAttachmentId, l, originalPdfPath, pdfSource, readerPdfFiles],
    );
  const canOpenOriginalPdf = originalPdfPath && document.primaryAttachmentId && document.activeAttachmentId
    ? document.activeAttachmentId !== document.primaryAttachmentId : canSwitchToOriginalPdf(currentLocalPdfPath, originalPdfPath);
  const annotationSaveDirectory = useMemo(
      () => resolveAnnotationSaveDirectory({
        mineruCacheDir: settings.mineruCacheDir,
        document,
        originalPdfPath,
        currentLocalPdfPath,
      }),
      [currentLocalPdfPath, document, originalPdfPath, settings.mineruCacheDir],
    );
  const availablePdfOptions = useMemo(
      () => buildAvailablePdfOptions({
        originalPdfPath,
        projectPdfFiles: readerPdfFiles ?? [],
        primaryAttachmentId: document.primaryAttachmentId,
        currentLocalPdfPath,
        currentPdfVariantLabel,
        localize: l,
      }),
      [currentLocalPdfPath, currentPdfVariantLabel, document.primaryAttachmentId, l, originalPdfPath, readerPdfFiles],
    );
  const activeBlock = useMemo(
      () => (activeBlockId ? blockById.get(activeBlockId) ?? null : null),
      [activeBlockId, blockById],
    );
  const resolveBlockContentSource = useCallback(
      (block: PositionedMineruBlock) =>
        resolveMineruBlockContentSource(block, blockById),
      [blockById],
    );
  const activeBlockSummary = useMemo(() => {
      if (!activeBlock) {
        return l('尚未选中结构块', 'No block selected yet');
      }

      return `${l(`第 ${activeBlock.pageIndex + 1} 页`, `Page ${activeBlock.pageIndex + 1}`)} · ${blockTypeLabel(activeBlock.type, l)}`;
    }, [activeBlock, l]);
  // 概览输入与内容签名改为基于 WeakMap 的惰性 getter，阅读态打开 0 同步开销。
  const effectiveBlocksForSummaryRef = useRef(blockReparse.effectiveBlocks);
  effectiveBlocksForSummaryRef.current = blockReparse.effectiveBlocks;
  const getLazySummaryBlockInputs = useCallback(
      () => getSummaryBlockInputs(effectiveBlocksForSummaryRef.current),
      [],
    );
  const getLazyMineruContentSignature = useCallback(
      () => getMineruContentSignature(effectiveBlocksForSummaryRef.current),
      [],
    );
  const editedMineruOutlineIndex = useMemo(
      () => (mineruOutlineIndex
        ? applyMineruOutlineEdits(mineruOutlineIndex, blockReparse.edits)
        : mineruOutlineIndex),
      [blockReparse.edits, mineruOutlineIndex],
    );
  const {
    handleOpenOriginalPdf, handlePdfAnnotationSaveSuccess, handleSelectProjectPdf,
    legacyHandlePdfAnnotationSaveSuccess, loadCachedPdfDocumentText, openDocumentItem,
    openWorkspaceDocument, pdfTextSourceKey, resetDocumentState, switchCurrentPdfFile,
  } = useReaderDocumentOpen(state, {
    currentLocalPdfPath, annotationSaveDirectory, resetDocumentTranslationState, mineru,
    restorePdfScrollPositionsForSource, hotSyncStateRef, currentPdfName, originalPdfPath,
  });
  const createHighlightTarget = useCallback(
      (block: PositionedMineruBlock): PdfHighlightTarget | null =>
        block.bbox
          ? {
              blockId: block.blockId,
              pageIndex: block.pageIndex,
              bbox: block.bbox,
              bboxCoordinateSystem: block.bboxCoordinateSystem,
              bboxPageSize: block.bboxPageSize,
            }
          : null,
      [],
    );
  const createSelectionHighlightTarget = useCallback(
      (excerpt: SelectedExcerpt): PdfHighlightTarget | null => {
        const location = excerpt.pdfLocation;

        if (!location?.bbox || typeof location.pageNumber !== 'number') {
          return null;
        }

        return {
          blockId: excerpt.blockId || `selection:${excerpt.createdAt}`,
          pageIndex: Math.max(0, location.pageNumber - 1),
          bbox: location.bbox,
          bboxCoordinateSystem: location.bboxCoordinateSystem,
          bboxPageSize: location.bboxPageSize,
        };
      },
      [],
    );
  const activateBlock = useCallback(
      (
        block: PositionedMineruBlock,
        nextStatus: string,
        options?: {
          syncPdfHighlight?: boolean;
          scrollPdfHighlight?: boolean;
          syncBlockList?: boolean;
        },
      ) => {
        const nextPdfHighlight =
          options?.syncPdfHighlight === false ? null : createHighlightTarget(block);

        setActiveBlockId(block.blockId);
        setHoveredBlockId(block.blockId);
        setActivePdfHighlight(nextPdfHighlight);

        if (nextPdfHighlight && options?.scrollPdfHighlight !== false) {
          setPdfHighlightSignal((current) => current + 1);
        }

        if (options?.syncBlockList !== false) {
          setBlockScrollSignal((current) => current + 1);
        }

        if (nextStatus.trim()) {
          setStatusMessage(nextStatus);
        }
      },
      [
        createHighlightTarget,
        setActiveBlockId,
        setActivePdfHighlight,
        setBlockScrollSignal,
        setHoveredBlockId,
        setPdfHighlightSignal,
        setStatusMessage,
      ],
    );
  const clearSelection = useCallback(() => {
      setActiveBlockId(null);
      setHoveredBlockId(null);
      setActivePdfHighlight(null);
      setStatusMessage(lRef.current('已清除当前选中块', 'Cleared the current block selection'));
    }, [lRef, setActiveBlockId, setActivePdfHighlight, setHoveredBlockId, setStatusMessage]);
  const handlePdfBlockSelect = useCallback(
      (block: PositionedMineruBlock, context?: PdfBlockSelectContext) => {
        const contentBlock = resolveBlockContentSource(block);
        const clickedHighlight =
          context?.pdfLocation?.bbox && context.pdfLocation.pageNumber
            ? {
                blockId: block.blockId,
                pageIndex: Math.max(0, context.pdfLocation.pageNumber - 1),
                bbox: context.pdfLocation.bbox,
                bboxCoordinateSystem: context.pdfLocation.bboxCoordinateSystem,
                bboxPageSize: context.pdfLocation.bboxPageSize,
              }
            : createHighlightTarget(block);

        activateBlock(contentBlock, lRef.current(
          `已从 PDF 选中结构块 ${contentBlock.blockId}`,
          `Selected block ${contentBlock.blockId} from the PDF`,
        ), {
          syncPdfHighlight: false,
        });
        setActivePdfHighlight(clickedHighlight);

        if (
          readingViewMode !== 'pdf-only' ||
          !context ||
          !settings.enablePdfParagraphTranslationPopover
        ) {
          return;
        }

        const blockText = (
          blockReparse.getOverrideMarkdown(contentBlock.blockId)?.trim() ||
          extractTranslatableMarkdownFromMineruBlock(contentBlock).trim()
        ).slice(0, DEFAULT_SELECTION_MAX_CHARS);

        if (!blockText) {
          return;
        }

        const translatedText = formatTranslationForMarkdownDisplay(
          blockTranslations[contentBlock.blockId],
        ).trim();

        lastCapturedSelectionRef.current = null;
        autoTranslatedSelectionKeyRef.current = '';

        setSelectedExcerpt({
          text: blockText,
          source: 'pdf',
          origin: 'pdf-block',
          blockId: contentBlock.blockId,
          createdAt: Date.now(),
          anchorClientX: context.anchorClientX,
          anchorClientY: context.anchorClientY,
          anchorClientRect: context.anchorClientRect,
          placement: context.placement ?? 'bottom',
          pdfLocation: context.pdfLocation && { ...context.pdfLocation, ...attachmentSource(currentDocument) },
        });
        applySelectedExcerptTranslation(translatedText);
        setStatusMessage(
          translatedText
            ? lRef.current('已显示当前段落的缓存译文', 'Showing the cached translation for this paragraph')
            : lRef.current(
                '当前段落还没有缓存译文，可先运行全文翻译或点击立即翻译',
                'This paragraph has no cached translation yet. Run full translation first or click Translate Now.',
              ),
        );
      },
      [
        activateBlock,
        applySelectedExcerptTranslation,
        autoTranslatedSelectionKeyRef,
        blockReparse,
        blockTranslations,
        currentDocument,
        createHighlightTarget,
        lRef,
        lastCapturedSelectionRef,
        readingViewMode,
        resolveBlockContentSource,
        setActivePdfHighlight,
        setSelectedExcerpt,
        setStatusMessage,
        settings.enablePdfParagraphTranslationPopover,
      ],
    );
  const handlePdfBlockHover = useCallback((block: PositionedMineruBlock | null) => {
      setHoveredBlockId(block?.blockId ?? null);
    }, [setHoveredBlockId]);
  const handleBlockClick = useCallback(
      (block: PositionedMineruBlock) => {
        activateBlock(block, lRef.current(
          `已定位到右侧结构块 ${block.blockId}`,
          `Focused block ${block.blockId} in the block panel`,
        ), {
          syncBlockList: false,
        });
      },
      [activateBlock, lRef],
    );
  const { handleCloudParse, handleForceReparse, runDocumentParse } = useReaderCloudParse(state, mineru);
  return { activateBlock, activeBlock, activeBlockSummary, annotationSaveDirectory, applyMineruPages, applySelectedExcerptTranslation, availablePdfOptions, blockById, blocksByPage, blockReparse, blockTranslations, canOpenOriginalPdf, clearSelection, compareOriginalPath, createHighlightTarget, createSelectionHighlightTarget, currentJsonName, currentLocalPdfPath, currentPdfName, currentPdfVariantLabel, documentSource, effectivePdfData, effectiveSourceKey, estimatedMemoryBytes, flushCurrentPaperHistory, getMineruContentSignature: getLazyMineruContentSignature, getSummaryBlockInputs: getLazySummaryBlockInputs, handleAttachTranslatedPdf, handleBlockClick, handleBlockReparseApplied, handleBlocksReparseApplied, handleCancelDocumentTranslation, handleClearTranslations, handleCloudParse, handleForceReparse, handleGenerateTranslatedPdf, handleOpenMineruJson, handleOpenOriginalPdf, handlePdfAnnotationSaveSuccess, handlePdfBlockHover, handlePdfBlockSelect, handlePdfReadingHeatmapChange, handlePdfScrollPositionChange, handleRetranslateBlock, handleSelectProjectPdf, handleSplitResizeStart, handleTranslateDocument, handleTranslateSelectedExcerpt, hasDocument, legacyHandlePdfAnnotationSaveSuccess, loadCachedPdfDocumentText, mineruOutlineIndex: editedMineruOutlineIndex, openDocumentItem, openWorkspaceDocument, originalPdfPath, pdfDocumentError, pdfPageCount, pdfReadingHeatmap, pdfScrollPosition, pdfScrollSourceKey, pdfTextSourceKey, persistPaneWidthRatio, recordLibraryReadingPosition, resetDocumentState, resetDocumentTranslationState, resetLayout, resetSelectedExcerptTranslationState, resolveBlockContentSource, restorePdfScrollPositionsForSource, runDocumentParse, saveCurrentPaperHistory, saveMineruParseCache, selectedExcerptError, selectedExcerptTranslating, selectedExcerptTranslation, selectedSectionTitle, summaryBlockInputs: EMPTY_SUMMARY_BLOCK_INPUTS, switchCurrentPdfFile, translatedCount, translating, translationCancelling, translationProgressCompleted, translationProgressTotal, tryLoadSavedMineruPages, tryResolveSavedPdfPath };
}

export type ReaderDocumentApi = ReturnType<typeof useReaderDocument>;
