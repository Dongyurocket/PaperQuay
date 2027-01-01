import { blockTypeLabel } from '../../blocks/blockTypeLabel';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { attachmentHistory, attachmentSource, canUseOriginal, matchesAttachment } from '../readerAttachments';
import { useLibraryReadingTracking } from '../useLibraryReadingTracking';
import {
  downloadRemoteFileToPath,
  finishMineruCacheReparse,
  loadPdfBinary,
  listLocalDirectoryFiles,
  localPathExists,
  prepareMineruReparse,
  readLocalTextFile,
  readLocalTextFileIfExists,
  readMineruRepairPatch,
  writeMineruRepairPatch,
  repairMineruCacheImages,
  selectLocalMineruJsonPath,
} from '../../../services/desktop';
import type { LocalDirectoryFileEntry } from '../../../services/desktop';
import {
  extractTranslatableMarkdownFromMineruBlock,
  flattenMineruPages,
  parseMineruMarkdownPages,
  resolveMineruBlockContentSource,
} from '../../../services/mineru';
import { formatTranslationForMarkdownDisplay } from '../../../utils/tableTranslation';
import { parseMineruPagesOffThread, type ParseMineruOffThreadOptions } from '../mineruParseWorker';
import {
  blockHasReplacementChar,
  extractMineruOutlineIndex,
  type MineruDocumentMetadata,
  type MineruOutlineIndexItem,
} from '../mineruSegments.ts';
import {
  applyPdfjsRepairPatchToBlocks,
  applyPdfjsRepairPatchToPages,
} from '../../../shared/pdfjsBlockRepairCore.cjs';
import { repairMineruPagesWithPdfJs } from '../pdfjsBlockRepair';
import { probePdfForMineruParse } from '../pdfHealthProbe';
import { assessMineruParseQuality } from '../parseQuality';
import {
  buildMineruCacheWritePayload,
  getMissingMineruCredentialMessage,
  PARSE_ENGINE_LABEL,
  runDocumentParseWithFallback,
} from '../mineruOcrFallback';
import { scheduleLibraryItemRagIndexing } from '../libraryRagIndexing';
import { startRetainPdfTranslationOnce } from '../../../services/retainPdf';
import {
  extractPdfTextByPdfJs,
} from '../../../services/summarySource';
import {
  buildZoteroAttachmentPdfUrl,
  lookupZoteroKey,
} from '../../../services/zotero';
import {
  isPaperTaskRunning,
} from '../paperTaskState';
import type {
  MineruPage,
  MineruParseOverrides,
  PdfBlockSelectContext,
  PdfHighlightTarget,
  PdfReadingHeatmap,
  PdfScrollPosition,
  PdfSource,
  PositionedMineruBlock,
  SelectedExcerpt,
  SummaryBlockInput,
  WorkspaceItem,
  WorkspaceStage,
} from '../../../types/reader';
import {
  buildMineruCachePaths,
  guessSiblingJsonPaths,
  guessSiblingMarkdownPath,
} from '../../../utils/mineruCache';
import {
  isQaSessionsMigratedToSqlite,
  loadPaperHistory,
  PAPER_READING_HEATMAP_UPDATED_EVENT,
  savePaperHistory,
} from '../../../utils/paperHistory';
import { getFileNameFromPath } from '../../../utils/text';
import { PERF_TRACE_NAMES, perfMark, perfMeasure } from '../../../utils/perfTrace';
import { clearTabHover } from '../../../stores/useReaderHoverStore';
import { estimateMineruParseBytes, estimatePdfDocumentBytes } from '../readerResourceBudget';
import { getPdfSourceSignature } from '../../pdf/pdfDocumentSource';
import {
  buildRemotePdfDownloadPath,
  clampPaneRatio,
  DEFAULT_SELECTION_MAX_CHARS,
  getMineruJsonDisplayName,
  getPreviewPdfName,
  isSameLocalPath,
  PANE_RATIO_STORAGE_KEY,
} from '../documentReaderShared';
import {
  stripEmptyAssistantMessages,
} from '../documentReaderQaSessions';
import { useDocumentTranslation } from '../useDocumentTranslation';
import { useBlockReparseOverrides } from '../../blocks/useBlockReparseOverrides';
import { applyMineruOutlineEdits } from '../../../services/parseEdits';
import { setActiveReadingPriorityHint } from '../../../services/rag';
import { buildReaderRagDocumentKey } from '../readerRag';
import {
  buildReaderLocalPdfPathCandidates,
  restorePdfSourceHistory,
  upsertRecentPdfReadingHeatmap,
  upsertRecentPdfScrollPosition,
} from '../documentReaderHistory';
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
import {
  writeMineruParseCache,
} from '../readerLibraryPreview';
import {
  loadSavedMineruPages,
  resolveSavedPdfPath,
} from '../documentReaderCache';
import {
  getMineruContentSignature,
  getSummaryBlockInputs,
} from '../documentReaderSummarySource';
import { formatReaderDocumentSource } from '../readerWorkspaceShared';
import { computeReaderPathHotSync } from '../readerPdfPathSync.ts';


function requestDeferredReaderStartupWork(callback: () => void) {
  const idleWindow = window as Window & {
    requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
    cancelIdleCallback?: (handle: number) => void;
  };

  if (typeof idleWindow.requestIdleCallback === 'function') {
    const handle = idleWindow.requestIdleCallback(callback, { timeout: 280 });
    return () => idleWindow.cancelIdleCallback?.(handle);
  }

  const handle = window.setTimeout(callback, 80);
  return () => window.clearTimeout(handle);
}


import type { ReaderTabState } from './readerTabContext';

const EMPTY_SUMMARY_BLOCK_INPUTS: SummaryBlockInput[] = [];
const HISTORY_SAVE_DEBOUNCE_MS = 800;
const NON_REPAIRABLE_DECORATION_TYPES = new Set([
  'page_header',
  'page_footer',
  'page_number',
  'page_footnote',
  'page_aside_text',
]);

/** 按文档解析目录引用计数，仅当最后一个持有该目录的阅读 Tab 卸载/切走时才回收 Blob 图片缓存。 */
const activeMineruAssetDirRefs = new Map<string, number>();

function pagesHaveRepairableReplacement(pages: readonly MineruPage[]): boolean {
  for (let pageIndex = 0; pageIndex < pages.length; pageIndex += 1) {
    const page = pages[pageIndex];
    if (!Array.isArray(page)) continue;
    for (let blockIndex = 0; blockIndex < page.length; blockIndex += 1) {
      const block = page[blockIndex];
      if (!block || NON_REPAIRABLE_DECORATION_TYPES.has(block.type)) {
        continue;
      }
      if (blockHasReplacementChar(block)) {
        return true;
      }
    }
  }
  return false;
}

function patchTouchesTitleBlock(
  patchBlocks: Record<string, unknown> | undefined,
  blocks: readonly PositionedMineruBlock[],
): boolean {
  if (!patchBlocks) return false;
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    if (block.type === 'title' && Object.prototype.hasOwnProperty.call(patchBlocks, block.blockId)) {
      return true;
    }
  }
  return false;
}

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
  const { activeBlockId, annotations, autoSummarySourceKeyRef, autoTranslatedSelectionKeyRef, cachedSummaryAttemptKeyRef, cachedSummaryRequestIdRef, clearCurrentTabHover, clearMineruAssetCache, currentDocument, document, documentOpenGenerationRef, embeddingApiKey, flatBlocks, forceSaveCurrentPaperHistoryRef, isActive, l, lRef, lastCapturedSelectionRef, latestPaneWidthRatioRef, layoutRef, libraryOperation, mineruApiToken, mineruOutlineIndex, mineruPages, mineruPath, onAttachTranslatedPdf, onDocumentResolved, onLibraryPreviewSync, onMemoryEstimateChange, onOpenPreferences, onZoteroUserIdChange, paperOpenedAtRef, paperSummary, paperSummarySourceKey, pdfData, pdfDocumentErrorSnapshot, pdfPageCountSnapshot, pdfPath, pdfReadingHeatmapsRef, pdfScrollPositionsRef, pdfSource, pdfTextCacheRef, pendingHistoryActiveBlockIdRef, projectPdfFiles, qaHistoryReadyWorkspaceRef, qaSessions, qaSessionsRef, readerLocaleText, readingViewMode, restoredHistoryRef, selectedExcerpt, selectedQaPresetId, selectedQaPresetIdRef, selectedQaSessionId, selectedQaSessionIdRef, selectionTranslationModelPreset, setActiveBlockId, setActivePdfHighlight, setAnnotations, setAttachTranslatedPdfBusy, setBlockScrollSignal, setCapturingScreenshot, setCurrentDocument, setError, setFlatBlocks, setHoveredBlockId, setIsDraggingSplitter, setLeftPaneWidthRatio, setLibraryOperation, setLoading, setMineruOutlineIndex, setMineruPages, setMineruPath, setPaperSummary, setPaperSummaryError, setPaperSummaryLoading, setPaperSummarySourceKey, setPdfData, setPdfHighlightSignal, setPdfOpenFailed, setPdfPath, setPdfSource, setProjectPdfFiles, setReadingViewMode, setRestoringDocumentBlocks, setSelectedAnnotationId, setSelectedExcerpt, setStatusMessage, setSummaryCacheLoading, setWorkspaceStage, setZoteroRelatedNotes, setZoteroRelatedNotesError, setZoteroRelatedNotesLoading, settings, startSplitResize, tabId, translationModelPreset, translationSnapshot, updateLibraryOperation, workspaceStage, zoteroApiKey, zoteroUserId } = state;
  const repairGenerationRef = useRef(0);
  const repairAbortRef = useRef<AbortController | null>(null);
  const cancelDeferredStartupWorkRef = useRef<(() => void) | null>(null);
  const mineruRestoreGenerationRef = useRef(0);
  const activeWorkspaceIdRef = useRef(currentDocument.workspaceId);
  activeWorkspaceIdRef.current = currentDocument.workspaceId;
  const cancelPendingDeferredStartupWork = useCallback(() => {
    cancelDeferredStartupWorkRef.current?.();
    cancelDeferredStartupWorkRef.current = null;
    mineruRestoreGenerationRef.current += 1;
    setRestoringDocumentBlocks(false);
  }, [setRestoringDocumentBlocks]);
  const triggerBackgroundPdfjsRepair = useCallback(async ({ pages, baseBlocks, hasReplacementChar, directory, pdfPath: primaryPdfPath, sourceSignature, isCurrent }: {
    pages: MineruPage[];
    baseBlocks?: PositionedMineruBlock[];
    hasReplacementChar?: boolean;
    directory: string;
    pdfPath?: string;
    sourceSignature?: string;
    isCurrent: () => boolean;
  }) => {
    if (hasReplacementChar === false) return;
    if (!pagesHaveRepairableReplacement(pages)) return;
    repairAbortRef.current?.abort();
    const controller = new AbortController();
    repairAbortRef.current = controller;
    const runId = ++repairGenerationRef.current;
    const isCurrentRepair = () =>
      isCurrent() && !controller.signal.aborted && runId === repairGenerationRef.current;
    const applyPatchState = (
      patch: { schemaVersion?: number; blocks?: Record<string, unknown> },
    ) => {
      const patchedPages = applyPdfjsRepairPatchToPages(pages, patch);
      setMineruPages(patchedPages);
      if (baseBlocks && baseBlocks.length > 0) {
        const patchedBlocks = applyPdfjsRepairPatchToBlocks(baseBlocks, patch) as PositionedMineruBlock[];
        setFlatBlocks(patchedBlocks);
        if (patchTouchesTitleBlock(patch.blocks, baseBlocks)) {
          setMineruOutlineIndex(extractMineruOutlineIndex(patchedPages));
        }
      } else {
        setFlatBlocks(flattenMineruPages(patchedPages));
        setMineruOutlineIndex(extractMineruOutlineIndex(patchedPages));
      }
    };
    let repairState = await readMineruRepairPatch(directory, primaryPdfPath).catch(() => null);
    if (!repairState?.pdfFingerprint && repairState?.fallbackOriginPdfPath) {
      repairState = await readMineruRepairPatch(directory, repairState.fallbackOriginPdfPath).catch(() => repairState);
    }
    if (!isCurrentRepair()) return;
    const savedPatch = repairState?.patch as ({ schemaVersion?: number; sourceSignature?: string; pdfFingerprint?: string; blocks?: Record<string, unknown> }) | null;
    const currentSignature = sourceSignature || repairState?.sourceSignature || '';
    const patchMatches = Boolean(savedPatch && savedPatch.sourceSignature === currentSignature
      && (!savedPatch.pdfFingerprint || savedPatch.pdfFingerprint === repairState?.pdfFingerprint));
    if (patchMatches && savedPatch) {
      applyPatchState(savedPatch);
      return;
    }
    if (!isCurrentRepair()) return;
    let pdfBytes: Uint8Array | null = null;
    if (primaryPdfPath) {
      try { pdfBytes = await loadPdfBinary({ kind: 'local-path', path: primaryPdfPath }); } catch { pdfBytes = null; }
    }
    if (!pdfBytes && repairState?.fallbackOriginPdfPath) {
      try { pdfBytes = await loadPdfBinary({ kind: 'local-path', path: repairState.fallbackOriginPdfPath }); } catch { pdfBytes = null; }
    }
    if (!pdfBytes || !isCurrentRepair()) return;
    let lastAppliedBlockCount = 0;
    const generated = await repairMineruPagesWithPdfJs({
      pages,
      pdfBytes,
      sourceSignature: currentSignature,
      pdfFingerprint: repairState?.pdfFingerprint ?? '',
      signal: controller.signal,
      onPatchUpdate: async (partial) => {
        if (!isCurrentRepair()) return;
        const nextCount = Object.keys(partial.blocks ?? {}).length;
        if (nextCount > lastAppliedBlockCount) {
          lastAppliedBlockCount = nextCount;
          applyPatchState(partial);
        }
        await writeMineruRepairPatch(directory, partial).catch(() => undefined);
      },
    });
    if (!generated || !isCurrentRepair()) return;
    const finalCount = Object.keys(generated.blocks ?? {}).length;
    if (finalCount > lastAppliedBlockCount) {
      applyPatchState(generated);
      await writeMineruRepairPatch(directory, generated).catch(() => undefined);
    }
  }, [setFlatBlocks, setMineruOutlineIndex, setMineruPages]);
  useEffect(() => () => {
    documentOpenGenerationRef.current.begin();
    repairAbortRef.current?.abort();
    cancelDeferredStartupWorkRef.current?.();
    cancelDeferredStartupWorkRef.current = null;
    mineruRestoreGenerationRef.current += 1;
    if (clearCurrentTabHover) {
      clearCurrentTabHover();
    } else if (tabId) {
      clearTabHover(tabId);
    }
  }, [clearCurrentTabHover, documentOpenGenerationRef, tabId]);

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
  // 文档级 MinerU 图片 Blob URL 缓存按目录引用计数：多标签共享同一文档时不误清，
  // 最后一个持有该目录的标签卸载或切文档时立即释放所有 Blob URL。
  useEffect(() => {
    const dir = parseEditPath.trim();
    if (!dir || dir.startsWith('cloud:') || !clearMineruAssetCache) {
      return undefined;
    }
    activeMineruAssetDirRefs.set(dir, (activeMineruAssetDirRefs.get(dir) ?? 0) + 1);
    return () => {
      const remaining = (activeMineruAssetDirRefs.get(dir) ?? 1) - 1;
      if (remaining <= 0) {
        activeMineruAssetDirRefs.delete(dir);
        clearMineruAssetCache(dir);
      } else {
        activeMineruAssetDirRefs.set(dir, remaining);
      }
    };
  }, [clearMineruAssetCache, parseEditPath]);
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
  const recordLibraryReadingPosition = useLibraryReadingTracking({
      document: currentDocument,
      expectedWorkspaceId: document.workspaceId,
      active: isActive && Boolean(pdfSource),
      sourceKey: pdfScrollSourceKey,
      pageCount: pdfPageCount,
      position: pdfScrollPosition,
    });
  const pdfReadingHeatmap = pdfScrollSourceKey
      ? effectiveReadingHeatmaps[pdfScrollSourceKey] ?? null
      : null;
  const sessionClosed = useRef(false);
  const hiddenAnnotations = useRef<typeof annotations>([]);
  const restoredAnnotations = useRef(false);
  const historySaveTimerRef = useRef<number | null>(null);
  const pendingHistorySaveRef = useRef<{
    pdfScrollPositions: Record<string, PdfScrollPosition>;
    pdfReadingHeatmaps: Record<string, PdfReadingHeatmap>;
  } | null>(null);
  const writePaperHistorySnapshotRef = useRef<
    (
      nextPdfScrollPositions?: Record<string, PdfScrollPosition>,
      nextPdfReadingHeatmaps?: Record<string, PdfReadingHeatmap>,
      force?: boolean,
    ) => void
  >(() => undefined);
  const writeCurrentPaperHistoryNow = useCallback(
      (
        nextPdfScrollPositions = pdfScrollPositionsRef.current,
        nextPdfReadingHeatmaps = pdfReadingHeatmapsRef.current,
        force = false,
      ) => {
        if (
          sessionClosed.current ||
          (!isActive && !force) ||
          (currentDocument.activeAttachmentId && !restoredAnnotations.current) ||
          !currentDocument.workspaceId ||
          !pdfSource ||
          qaHistoryReadyWorkspaceRef.current !== currentDocument.workspaceId
        ) {
          return;
        }

        // 迁移到 SQLite 后，savePaperHistory 会自动剥离 qaSessions，仅在 localStorage 保留阅读位置/批注/选中 ID 等轻态状态。
        perfMark(PERF_TRACE_NAMES.HISTORY_SAVE_FLUSH);
        savePaperHistory({
          version: 6,
          workspaceId: currentDocument.workspaceId,
          document: currentDocument,
          lastOpenedAt: paperOpenedAtRef.current,
          lastUpdatedAt: Date.now(),
          lastPdfPath:
            pdfPath || (pdfSource.kind === 'local-path' ? pdfSource.path : ''),
          pdfScrollPositions: nextPdfScrollPositions,
          pdfReadingHeatmaps: nextPdfReadingHeatmaps,
          lastMineruPath: mineruPath,
          lastActiveBlockId: activeBlockId,
          workspaceStage,
          readingViewMode,
          selectedQaPresetId: selectedQaPresetIdRef.current,
          selectedQaSessionId: selectedQaSessionIdRef.current || null,
          paperSummary,
          paperSummarySourceKey,
          workspaceNoteMarkdown: '',
          annotations: [...hiddenAnnotations.current, ...annotations],
          qaSessions: stripEmptyAssistantMessages(qaSessionsRef.current),
        }, {
          persistQaSessions: !isQaSessionsMigratedToSqlite(),
        });
      },
      [
        activeBlockId,
        annotations,
        currentDocument,
        isActive,
        mineruPath,
        paperOpenedAtRef,
        paperSummary,
        paperSummarySourceKey,
        pdfPath,
        pdfReadingHeatmapsRef,
        pdfScrollPositionsRef,
        pdfSource,
        qaHistoryReadyWorkspaceRef,
        qaSessionsRef,
        readingViewMode,
        selectedQaPresetIdRef,
        selectedQaSessionIdRef,
        workspaceStage,
      ],
    );
  writePaperHistorySnapshotRef.current = writeCurrentPaperHistoryNow;
  const flushCurrentPaperHistory = useCallback(
      (force = true) => {
        if (historySaveTimerRef.current !== null) {
          window.clearTimeout(historySaveTimerRef.current);
          historySaveTimerRef.current = null;
        }
        const pending = pendingHistorySaveRef.current;
        pendingHistorySaveRef.current = null;
        writePaperHistorySnapshotRef.current(
          pending?.pdfScrollPositions ?? pdfScrollPositionsRef.current,
          pending?.pdfReadingHeatmaps ?? pdfReadingHeatmapsRef.current,
          force,
        );
      },
      [pdfReadingHeatmapsRef, pdfScrollPositionsRef],
    );
  const saveCurrentPaperHistory = useCallback(
      (
        nextPdfScrollPositions = pdfScrollPositionsRef.current,
        nextPdfReadingHeatmaps = pdfReadingHeatmapsRef.current,
        force = false,
      ) => {
        if (force) {
          if (historySaveTimerRef.current !== null) {
            window.clearTimeout(historySaveTimerRef.current);
            historySaveTimerRef.current = null;
          }
          pendingHistorySaveRef.current = null;
          writeCurrentPaperHistoryNow(nextPdfScrollPositions, nextPdfReadingHeatmaps, true);
          return;
        }

        // 高频滚动与块点击合并为 800 ms 尾随防抖落盘，避免每次交互同步 JSON.stringify 300 条索引。
        pendingHistorySaveRef.current = {
          pdfScrollPositions: nextPdfScrollPositions,
          pdfReadingHeatmaps: nextPdfReadingHeatmaps,
        };
        if (historySaveTimerRef.current !== null) {
          window.clearTimeout(historySaveTimerRef.current);
        }
        historySaveTimerRef.current = window.setTimeout(() => {
          historySaveTimerRef.current = null;
          const pending = pendingHistorySaveRef.current;
          pendingHistorySaveRef.current = null;
          writePaperHistorySnapshotRef.current(
            pending?.pdfScrollPositions ?? pdfScrollPositionsRef.current,
            pending?.pdfReadingHeatmaps ?? pdfReadingHeatmapsRef.current,
            false,
          );
        }, HISTORY_SAVE_DEBOUNCE_MS);
      },
      [pdfReadingHeatmapsRef, pdfScrollPositionsRef, writeCurrentPaperHistoryNow],
    );
  forceSaveCurrentPaperHistoryRef.current = () => {
      flushCurrentPaperHistory(true);
    };
  const handlePdfScrollPositionChange = useCallback((position: PdfScrollPosition) => {
      if (sessionClosed.current) return;
      recordLibraryReadingPosition(position);
      const next = upsertRecentPdfScrollPosition(pdfScrollPositionsRef.current, position);

      if (!next) {
        return;
      }

      pdfScrollPositionsRef.current = next;
      saveCurrentPaperHistory(next, pdfReadingHeatmapsRef.current);
    }, [pdfReadingHeatmapsRef, pdfScrollPositionsRef, recordLibraryReadingPosition, saveCurrentPaperHistory]);
  const handlePdfReadingHeatmapChange = useCallback((heatmap: PdfReadingHeatmap) => {
      if (sessionClosed.current) return;
      const next = upsertRecentPdfReadingHeatmap(pdfReadingHeatmapsRef.current, heatmap);

      if (!next) {
        return;
      }

      pdfReadingHeatmapsRef.current = next;
      saveCurrentPaperHistory(pdfScrollPositionsRef.current, next);
      window.dispatchEvent(
        new CustomEvent(PAPER_READING_HEATMAP_UPDATED_EVENT, {
          detail: {
            workspaceId: currentDocument.workspaceId,
            sourceKey: heatmap.sourceKey,
          },
        }),
      );
    }, [currentDocument.workspaceId, pdfReadingHeatmapsRef, pdfScrollPositionsRef, saveCurrentPaperHistory]);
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
  useEffect(() => {
    const fallbackFiles: LocalDirectoryFileEntry[] = currentLocalPdfPath
      ? [
          {
            path: currentLocalPdfPath,
            name: getFileNameFromPath(currentLocalPdfPath),
            size: 0,
            modifiedAtMs: 0,
          },
        ]
      : [];

    if (document.source === 'native-library') return;

    if (!annotationSaveDirectory.trim()) {
      setProjectPdfFiles(fallbackFiles);
      return;
    }

    let cancelled = false;

    void listLocalDirectoryFiles(annotationSaveDirectory, 'pdf')
      .then((entries) => {
        if (cancelled) {
          return;
        }

        setProjectPdfFiles(entries);
      })
      .catch(() => {
        if (cancelled) {
          return;
        }

        setProjectPdfFiles(fallbackFiles);
      });

    return () => {
      cancelled = true;
    };
  }, [annotationSaveDirectory, currentLocalPdfPath, document.source, setProjectPdfFiles]);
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
  const resetDocumentState = useCallback(() => {
      repairAbortRef.current?.abort();
      repairGenerationRef.current += 1;
      // Allow the next opened document, including reopening the same workspace item,
      // to restore cached reading history before any auto-generation runs.
      restoredHistoryRef.current = '';
      setMineruPath('');
      setMineruPages([]);
      setFlatBlocks([]);
      resetDocumentTranslationState();
      setActiveBlockId(null);
      setHoveredBlockId(null);
      setActivePdfHighlight(null);
      setBlockScrollSignal(0);
      pdfScrollPositionsRef.current = {};
      pdfReadingHeatmapsRef.current = {};
      setPaperSummary(null);
      setPaperSummaryLoading(false);
      setSummaryCacheLoading(false);
      setPaperSummaryError('');
      setPaperSummarySourceKey('');
      setLibraryOperation(null);
      autoSummarySourceKeyRef.current = '';
      cachedSummaryAttemptKeyRef.current = '';
      cachedSummaryRequestIdRef.current += 1;
      setSelectedAnnotationId(null);
      setCapturingScreenshot(false);
      setSelectedExcerpt(null);
      setAnnotations([]);
      setZoteroRelatedNotes([]);
      setZoteroRelatedNotesLoading(false);
      setZoteroRelatedNotesError('');
      lastCapturedSelectionRef.current = null;
      autoTranslatedSelectionKeyRef.current = '';
    }, [
      autoSummarySourceKeyRef,
      autoTranslatedSelectionKeyRef,
      cachedSummaryAttemptKeyRef,
      cachedSummaryRequestIdRef,
      lastCapturedSelectionRef,
      pdfReadingHeatmapsRef,
      pdfScrollPositionsRef,
      resetDocumentTranslationState,
      restoredHistoryRef,
      setActiveBlockId,
      setActivePdfHighlight,
      setAnnotations,
      setBlockScrollSignal,
      setCapturingScreenshot,
      setFlatBlocks,
      setHoveredBlockId,
      setLibraryOperation,
      setMineruPages,
      setMineruPath,
      setPaperSummary,
      setPaperSummaryError,
      setPaperSummaryLoading,
      setPaperSummarySourceKey,
      setSelectedAnnotationId,
      setSelectedExcerpt,
      setSummaryCacheLoading,
      setZoteroRelatedNotes,
      setZoteroRelatedNotesError,
      setZoteroRelatedNotesLoading,
    ]);
  const applyMineruPages = useCallback(
      (
        pages: MineruPage[],
        nextMineruPath: string,
        options?: {
          item?: WorkspaceItem;
          pdfPath?: string;
          pdfSource?: PdfSource;
          statusMessage?: string;
          blocks?: PositionedMineruBlock[];
          outlineIndex?: MineruOutlineIndexItem[];
        },
      ) => {
        const blocks = options?.blocks ?? flattenMineruPages(pages);
        const outlineIndex = options?.outlineIndex ?? extractMineruOutlineIndex(pages);

        setMineruPages(pages);
        setFlatBlocks(blocks);
        setMineruOutlineIndex(outlineIndex);
        setMineruPath(nextMineruPath);
        setActiveBlockId(null);
        setHoveredBlockId(null);
        setBlockScrollSignal((current) => current + 1);

        if (!options?.item) {
          return;
        }

        const currentJsonDisplayName = getMineruJsonDisplayName(nextMineruPath);

        onLibraryPreviewSync({
          item: options.item,
          hasBlocks: blocks.length > 0,
          blockCount: blocks.length,
          currentPdfName: getPreviewPdfName(
            options.item,
            options.pdfPath ?? '',
            options.pdfSource ?? null,
          ),
          currentJsonName: currentJsonDisplayName,
          statusMessage:
            options.statusMessage ??
            lRef.current(
              blocks.length > 0
                ? `已加载 ${blocks.length} 个结构块`
                : '已加载结构化 JSON，但还没有可用的结构块',
              blocks.length > 0
                ? `Loaded ${blocks.length} structured blocks`
                : 'Loaded the structured JSON, but no usable blocks are available yet',
            ),
          sourceKey: `${options.item.workspaceId}::${currentJsonDisplayName}::${blocks.length}`,
        });
      },
      [
        lRef,
        onLibraryPreviewSync,
        setActiveBlockId,
        setBlockScrollSignal,
        setFlatBlocks,
        setHoveredBlockId,
        setMineruOutlineIndex,
        setMineruPages,
        setMineruPath,
      ],
    );
  const saveMineruParseCache = useCallback(
      async ({
        item,
        pdfPath: currentPdfPath,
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
      }: {
        item: WorkspaceItem;
        pdfPath: string;
        sourceKind: Parameters<typeof writeMineruParseCache>[0]['sourceKind'];
        contentJsonText?: string | null;
        middleJsonText?: string | null;
        markdownText?: string | null;
        batchId?: string;
        dataId?: string;
        fileName?: string;
        zipEntries?: string[];
        modelVersion?: Parameters<typeof writeMineruParseCache>[0]['modelVersion'];
        language?: string;
        usedOcr?: boolean;
        mineruBackend?: string;
        mineruOcrEnable?: boolean;
        mineruVersion?: string;
        qualitySummary?: Parameters<typeof writeMineruParseCache>[0]['qualitySummary'];
      }) => {
        return writeMineruParseCache({
          item,
          pdfPath: currentPdfPath,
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
          mineruCacheDir: settings.mineruCacheDir,
        });
      },
      [settings.mineruCacheDir],
    );
  const tryLoadSavedMineruPages = useCallback(
      async (
        item: WorkspaceItem,
        callbacks?: {
          onOutlineIndex?: (
            outline: MineruOutlineIndexItem[],
            metadata?: MineruDocumentMetadata,
          ) => void;
          onSegment?: ParseMineruOffThreadOptions['onSegment'];
        },
      ) => {
        return loadSavedMineruPages({
          item,
          mineruCacheDir: settings.mineruCacheDir,
          l: lRef.current,
          readText: readLocalTextFileIfExists,
          parsePages: parseMineruPagesOffThread,
          parseMarkdownPages: parseMineruMarkdownPages,
          repairCacheImages: async (directory) => {
            await repairMineruCacheImages(directory);
          },
          onOutlineIndex: callbacks?.onOutlineIndex,
          onSegment: callbacks?.onSegment,
        });
      },
      [lRef, settings.mineruCacheDir],
    );
  const tryResolveSavedPdfPath = useCallback(
      async (item: WorkspaceItem) => {
        return resolveSavedPdfPath({
          item,
          mineruCacheDir: settings.mineruCacheDir,
          readText: readLocalTextFileIfExists,
          pathExists: localPathExists,
        });
      },
      [settings.mineruCacheDir],
    );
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
  const persistPaneWidthRatio = useCallback((ratio: number) => {
      const layoutRoot = layoutRef.current;
      layoutRoot?.style.setProperty(
        '--reader-left-ratio',
        `${(ratio * 100).toFixed(4)}%`,
      );
      layoutRoot?.style.removeProperty('--reader-left-preview');
      layoutRoot?.querySelector<HTMLElement>('.reader-left-pane')
        ?.style.removeProperty('--reader-left-preview');
      latestPaneWidthRatioRef.current = ratio;
      setLeftPaneWidthRatio(ratio);
      // 只在比例确定时写一次，避免拖动过程中每帧同步写 localStorage。
      try {
        localStorage.setItem(PANE_RATIO_STORAGE_KEY, String(ratio));
      } catch {
      }
    }, [latestPaneWidthRatioRef, layoutRef, setLeftPaneWidthRatio]);
  const resetLayout = useCallback(() => {
      persistPaneWidthRatio(0.5);
      setStatusMessage(lRef.current('已重置为默认布局', 'Restored the default layout'));
    }, [lRef, persistPaneWidthRatio, setStatusMessage]);
  const restorePdfScrollPositionsForSource = useCallback(
      (workspaceId: string, source: Exclude<PdfSource, null>, fallback: string) => {
        const history = loadPaperHistory(workspaceId);
        const sourceKey = getPdfSourceSignature(source, fallback || workspaceId);
        const nextHistory = document.activeAttachmentId
          ? attachmentHistory(history, document)
          : restorePdfSourceHistory(history, sourceKey);

        pdfScrollPositionsRef.current = nextHistory.pdfScrollPositions;
        pdfReadingHeatmapsRef.current = nextHistory.pdfReadingHeatmaps;
      },
      [document, pdfReadingHeatmapsRef, pdfScrollPositionsRef],
    );
  const openWorkspaceDocument = useCallback(
      async (
        item: WorkspaceItem,
        source: Exclude<PdfSource, null>,
        openingStatus: string,
        nextStage: WorkspaceStage,
        generationToken?: number,
      ): Promise<boolean> => {
        cancelPendingDeferredStartupWork();
        repairAbortRef.current?.abort();
        repairGenerationRef.current += 1;
        const generation = documentOpenGenerationRef.current;
        const token = generationToken ?? generation.begin();
        if (!generation.isCurrent(token)) {
          return false;
        }
        perfMark('reader:open-start');
        setLoading(true);
        setError('');
        setPdfOpenFailed(false);

        try {
          let resolvedSource = source;
          let resolvedPdfPath = source.kind === 'local-path' ? source.path : '';
          let nextStatus = openingStatus;
          const resolvedItem =
            source.kind === 'local-path' ? { ...item, localPdfPath: source.path } : item;

          let nextResolvedItem = resolvedItem;

          if (source.kind === 'local-path' && !(await localPathExists(source.path))) {
            throw new Error(
              lRef.current(
                `PDF 文件不存在：${source.path}`,
                `PDF file does not exist: ${source.path}`,
              ),
            );
          }

          // 等待磁盘/网络期间可能已经切换文档：旧请求不得继续提交。
          if (!generation.isCurrent(token)) {
            return false;
          }

          if (source.kind === 'remote-url' && settings.remotePdfDownloadDir.trim()) {
            const downloadPath = buildRemotePdfDownloadPath(
              settings.remotePdfDownloadDir,
              item,
              source,
            );

            try {
              await downloadRemoteFileToPath(source.url, downloadPath, source.headers);
              if (!generation.isCurrent(token)) {
                return false;
              }
              resolvedPdfPath = downloadPath;
              nextResolvedItem = { ...item, localPdfPath: downloadPath };
              // 下载是打开前的阻塞步骤：成功后统一切换到本地文件作为阅读来源，
              // 避免 PDF 查看器与文本提取再次请求远程 URL（重复下载）。
              resolvedSource = { kind: 'local-path', path: downloadPath };
              nextStatus = lRef.current(
                `${openingStatus}，并已保存到本地下载目录`,
                `${openingStatus}, and saved to the local download directory`,
              );
            } catch {
              nextStatus = lRef.current(
                `${openingStatus}，但保存到本地下载目录失败`,
                `${openingStatus}, but saving to the local download directory failed`,
              );
            }
          }

          if (!generation.isCurrent(token)) {
            return false;
          }

          resetDocumentState();
          restorePdfScrollPositionsForSource(
            nextResolvedItem.workspaceId,
            resolvedSource,
            resolvedPdfPath || nextResolvedItem.workspaceId,
          );
          setPdfSource(resolvedSource);
          setPdfData(null);
          setPdfPath(resolvedPdfPath);
          setCurrentDocument(nextResolvedItem);
          activeWorkspaceIdRef.current = nextResolvedItem.workspaceId;
          setWorkspaceStage(nextStage);
          if (!nextResolvedItem.activeAttachmentId) onDocumentResolved(nextResolvedItem);
          perfMeasure('reader:open-source-resolved', 'reader:open-start');

          cancelPendingDeferredStartupWork();
          const mineruRestoreToken = ++mineruRestoreGenerationRef.current;
          const restoreWorkspaceId = nextResolvedItem.workspaceId;
          setRestoringDocumentBlocks(true);
          cancelDeferredStartupWorkRef.current = requestDeferredReaderStartupWork(() => {
            cancelDeferredStartupWorkRef.current = null;
            void (async () => {
              const isCurrentOpen = () =>
                mineruRestoreGenerationRef.current === mineruRestoreToken &&
                activeWorkspaceIdRef.current === restoreWorkspaceId;
              const resolvePreviewContext = () => {
                const live = hotSyncStateRef.current;
                if (live.currentDocument.workspaceId === restoreWorkspaceId) {
                  return {
                    item: live.currentDocument,
                    pdfPath: live.pdfPath || resolvedPdfPath,
                    pdfSource: live.pdfSource ?? resolvedSource,
                  };
                }
                return {
                  item: nextResolvedItem,
                  pdfPath: resolvedPdfPath,
                  pdfSource: resolvedSource,
                };
              };

              if (!isCurrentOpen()) {
                return;
              }

              if (!canUseOriginal(nextResolvedItem) || resolvedSource.kind !== 'local-path') {
                return;
              }

              perfMark(PERF_TRACE_NAMES.MINERU_HYDRATE_START);
              const cachedMineru = await tryLoadSavedMineruPages(nextResolvedItem, {
                onOutlineIndex: (outline) => {
                  if (isCurrentOpen()) {
                    setMineruOutlineIndex(outline);
                  }
                },
                onSegment: (_, progress) => {
                  if (
                    isCurrentOpen()
                    && progress.segmentIndex === 0
                    && progress.allPagesSoFar.length > 0
                  ) {
                    const firstBlocks = progress.allBlocksSoFar.length > 0
                      ? progress.allBlocksSoFar
                      : flattenMineruPages(progress.allPagesSoFar);
                    setMineruPages(progress.allPagesSoFar);
                    setFlatBlocks(firstBlocks);
                    perfMeasure(
                      PERF_TRACE_NAMES.MINERU_HYDRATE_FIRST_SEGMENT,
                      PERF_TRACE_NAMES.MINERU_HYDRATE_START,
                    );
                  }
                },
              });

              if (!isCurrentOpen()) {
                return;
              }

              if (cachedMineru) {
                const repairDirectory = cachedMineru.path.replace(/[\\/][^\\/]*$/, '');
                const sidecarState = await readMineruRepairPatch(repairDirectory, resolvedSource.kind === 'local-path' ? resolvedSource.path : undefined).catch(() => null);
                if (!isCurrentOpen()) {
                  return;
                }
                const cachedPatch = sidecarState?.patch as ({ schemaVersion?: number; sourceSignature?: string; pdfFingerprint?: string; blocks?: Record<string, unknown> }) | null;
                const sidecarMatches = Boolean(cachedPatch && cachedPatch.sourceSignature === sidecarState?.sourceSignature
                  && (!cachedPatch.pdfFingerprint || cachedPatch.pdfFingerprint === sidecarState?.pdfFingerprint));
                const initialPages = sidecarMatches && cachedPatch
                  ? applyPdfjsRepairPatchToPages(cachedMineru.pages, cachedPatch)
                  : cachedMineru.pages;
                const initialBlocks = sidecarMatches && cachedPatch
                  ? (cachedMineru.blocks
                    ? applyPdfjsRepairPatchToBlocks(cachedMineru.blocks, cachedPatch) as PositionedMineruBlock[]
                    : undefined)
                  : cachedMineru.blocks;
                const initialOutline = sidecarMatches && cachedPatch
                  ? (cachedMineru.blocks && !patchTouchesTitleBlock(cachedPatch.blocks, cachedMineru.blocks)
                    ? cachedMineru.outlineIndex
                    : undefined)
                  : cachedMineru.outlineIndex;
                const previewContext = resolvePreviewContext();
                applyMineruPages(initialPages, cachedMineru.path, {
                  ...previewContext,
                  blocks: initialBlocks,
                  outlineIndex: initialOutline,
                  statusMessage: cachedMineru.message,
                });
                perfMeasure(
                  PERF_TRACE_NAMES.MINERU_HYDRATE_TOTAL,
                  PERF_TRACE_NAMES.MINERU_HYDRATE_START,
                );
                setStatusMessage(cachedMineru.message);
                if (!sidecarMatches) {
                  void triggerBackgroundPdfjsRepair({
                    pages: cachedMineru.pages,
                    baseBlocks: cachedMineru.blocks,
                    hasReplacementChar: cachedMineru.hasReplacementChar,
                    directory: repairDirectory,
                    pdfPath: resolvedSource.kind === 'local-path' ? resolvedSource.path : undefined,
                    isCurrent: isCurrentOpen,
                  }).catch(() => undefined);
                }
                return;
              }

              if (nextResolvedItem.sourceRevision || !settings.autoLoadSiblingJson) {
                return;
              }

              for (const siblingJsonPath of guessSiblingJsonPaths(resolvedSource.path)) {
                try {
                  const jsonText = await readLocalTextFileIfExists(siblingJsonPath);
                  if (!isCurrentOpen()) {
                    return;
                  }
                  if (!jsonText) {
                    continue;
                  }

                  let capturedSiblingBlocks: PositionedMineruBlock[] | undefined;
                  let capturedSiblingOutline: MineruOutlineIndexItem[] | undefined;
                  const pages = await parseMineruPagesOffThread(jsonText, {
                    sourcePath: siblingJsonPath,
                    onOutlineIndex: (outline) => {
                      capturedSiblingOutline = outline;
                      if (isCurrentOpen()) setMineruOutlineIndex(outline);
                    },
                    onSegment: (_, { allPagesSoFar, allBlocksSoFar, segmentIndex }) => {
                      if (allBlocksSoFar.length > 0) {
                        capturedSiblingBlocks = allBlocksSoFar;
                      }
                      if (isCurrentOpen() && segmentIndex === 0 && allPagesSoFar.length > 0) {
                        setMineruPages(allPagesSoFar);
                        setFlatBlocks(
                          allBlocksSoFar.length > 0
                            ? allBlocksSoFar
                            : flattenMineruPages(allPagesSoFar),
                        );
                        setMineruPath(siblingJsonPath);
                      }
                    },
                  });

                  if (!isCurrentOpen()) {
                    return;
                  }

                  const siblingStatusMessage = lRef.current(
                    `已自动加载《${item.title}》同目录的 MinerU JSON`,
                    `Automatically loaded the MinerU JSON next to "${item.title}"`,
                  );

                  const previewContext = resolvePreviewContext();
                  applyMineruPages(pages, siblingJsonPath, {
                    ...previewContext,
                    blocks: capturedSiblingBlocks,
                    outlineIndex: capturedSiblingOutline,
                    statusMessage: siblingStatusMessage,
                  });
                  perfMeasure(
                    PERF_TRACE_NAMES.MINERU_HYDRATE_TOTAL,
                    PERF_TRACE_NAMES.MINERU_HYDRATE_START,
                  );
                  setStatusMessage(siblingStatusMessage);

                  await saveMineruParseCache({
                    item: nextResolvedItem,
                    pdfPath: resolvedSource.path,
                    sourceKind: 'sibling-json',
                    contentJsonText: siblingJsonPath.toLowerCase().endsWith('middle.json') ? null : jsonText,
                    middleJsonText: siblingJsonPath.toLowerCase().endsWith('middle.json') ? jsonText : null,
                  }).catch(() => undefined);
                  return;
                } catch {
                  if (!isCurrentOpen()) {
                    return;
                  }
                  // Cache restore is opportunistic. Keep the PDF open even if parsing is unavailable.
                }
              }

              const siblingMarkdownPath = guessSiblingMarkdownPath(resolvedSource.path);

              try {
                const markdownText = await readLocalTextFileIfExists(siblingMarkdownPath);
                if (!markdownText?.trim() || !isCurrentOpen()) {
                  return;
                }

                const pages = parseMineruMarkdownPages(markdownText);
                const blockCount = flattenMineruPages(pages).length;

                if (blockCount === 0 || !isCurrentOpen()) {
                  return;
                }

                const markdownStatusMessage = lRef.current(
                  `已自动加载《${item.title}》同目录的 MinerU Markdown`,
                  `Automatically loaded the MinerU Markdown next to "${item.title}"`,
                );

                const previewContext = resolvePreviewContext();
                applyMineruPages(pages, siblingMarkdownPath, {
                  ...previewContext,
                  statusMessage: markdownStatusMessage,
                });
                setStatusMessage(markdownStatusMessage);

                await saveMineruParseCache({
                  item: nextResolvedItem,
                  pdfPath: resolvedSource.path,
                  sourceKind: 'sibling-json',
                  markdownText,
                }).catch(() => undefined);
              } catch {
                // Markdown fallback is best-effort. Keep the PDF open even if parsing is unavailable.
              }
            })().catch(() => undefined).finally(() => {
              if (mineruRestoreGenerationRef.current === mineruRestoreToken) {
                setRestoringDocumentBlocks(false);
              }
            });
          });

          setStatusMessage(nextStatus);
          return true;
        } catch (nextError) {
          generation.ifCurrent(token, () => {
            setPdfOpenFailed(true);
            setError(nextError instanceof Error ? nextError.message : lRef.current('打开文献失败', 'Failed to open the paper'));
            setStatusMessage(lRef.current('打开文献失败', 'Failed to open the paper'));
          });
          return false;
        } finally {
          generation.ifCurrent(token, () => setLoading(false));
        }
      },
      [
        applyMineruPages,
        cancelPendingDeferredStartupWork,
        documentOpenGenerationRef,
        lRef,
        onDocumentResolved,
        resetDocumentState,
        restorePdfScrollPositionsForSource,
        saveMineruParseCache,
        setCurrentDocument,
        setError,
        setFlatBlocks,
        setLoading,
        setMineruOutlineIndex,
        setMineruPages,
        setMineruPath,
        setPdfData,
        setPdfOpenFailed,
        setPdfPath,
        setPdfSource,
        setRestoringDocumentBlocks,
        setStatusMessage,
        setWorkspaceStage,
        settings.autoLoadSiblingJson,
        settings.remotePdfDownloadDir,
        triggerBackgroundPdfjsRepair,
        tryLoadSavedMineruPages,
      ],
    );
  const openDocumentItem = useCallback(async () => {
      const generation = documentOpenGenerationRef.current;
      const token = generation.begin();
      setPdfOpenFailed(false);
      const history = loadPaperHistory(document.workspaceId);
      const cachedPdfPath = document.activeAttachmentId ? null : await tryResolveSavedPdfPath(document);

      // 解析保存路径期间用户可能已切换文档或 PDF 来源。
      if (!generation.isCurrent(token)) {
        return;
      }

      const candidateLocalPaths = buildReaderLocalPdfPathCandidates({
        historyLastPdfPath: document.activeAttachmentId ? null : history?.lastPdfPath,
        documentLocalPdfPath: document.localPdfPath,
        remotePdfDownloadPath:
          document.attachmentKey && settings.remotePdfDownloadDir.trim()
            ? buildRemotePdfDownloadPath(settings.remotePdfDownloadDir, document)
            : null,
        cachedPdfPath,
      });

      if (candidateLocalPaths.length > 0) {
        for (const candidatePath of candidateLocalPaths) {
          const opened = await openWorkspaceDocument(
            { ...document, localPdfPath: candidatePath },
            { kind: 'local-path', path: candidatePath },
            lRef.current(`正在打开《${document.title}》`, `Opening "${document.title}"`),
            'reading',
            token,
          );

          if (opened) {
            return;
          }
        }
      }

      // 候选路径尝试期间被新的打开/切换取代：不要再进入 Zotero 兜底。
      if (!generation.isCurrent(token)) {
        return;
      }

      if (document.localPdfPath && candidateLocalPaths.length === 0) {
        await openWorkspaceDocument(
          document,
          { kind: 'local-path', path: document.localPdfPath },
          lRef.current(`正在打开《${document.title}》`, `Opening "${document.title}"`),
          'reading',
          token,
        );
        return;
      }

      if (!document.attachmentKey) {
        setPdfOpenFailed(true);
        resetDocumentState();
        setPdfSource(null);
        setPdfData(null);
        setPdfPath('');
        setCurrentDocument(document);
        setError(lRef.current('该条目没有可打开的 PDF 附件', 'This item has no PDF attachment that can be opened'));
        setStatusMessage(lRef.current('该条目没有可打开的 PDF 附件', 'This item has no PDF attachment that can be opened'));
        return;
      }

      if (!zoteroApiKey.trim()) {
        setPdfOpenFailed(true);
        resetDocumentState();
        setPdfSource(null);
        setPdfData(null);
        setPdfPath('');
        setCurrentDocument(document);
        onOpenPreferences();
        setError(
          lRef.current(
            '当前条目的本地 PDF 不存在，请先在设置中填写 Zotero Web API Key',
            'The local PDF is unavailable. Configure the Zotero Web API key in Settings first.',
          ),
        );
        setStatusMessage(lRef.current('缺少 Zotero Web API Key', 'Missing Zotero Web API key'));
        return;
      }

      setLoading(true);
      setError('');

      try {
        let userId = zoteroUserId.trim();

        if (!userId) {
          const keyInfo = await lookupZoteroKey(zoteroApiKey.trim());
          userId = keyInfo.userId;
          onZoteroUserIdChange(userId);
        }

        const remoteSource: Exclude<PdfSource, null> = {
          kind: 'remote-url',
          url: buildZoteroAttachmentPdfUrl(userId, document.attachmentKey),
          fileName: document.attachmentFilename || document.attachmentTitle || `${document.title}.pdf`,
          headers: {
            'Zotero-API-Key': zoteroApiKey.trim(),
            'Zotero-API-Version': '3',
          },
        };

        const resolvedDocument: WorkspaceItem = {
          ...document,
          localPdfPath: undefined,
        };

        await openWorkspaceDocument(
          resolvedDocument,
          remoteSource,
          lRef.current(
            `已通过 Zotero Web API 打开《${document.title}》`,
            `Opened "${document.title}" via the Zotero Web API`,
          ),
          'reading',
          token,
        );
      } catch (nextError) {
        generation.ifCurrent(token, () => {
          setPdfOpenFailed(true);
          setError(
            nextError instanceof Error
              ? nextError.message
              : lRef.current('打开 Zotero 文献失败', 'Failed to open the Zotero paper'),
          );
          setStatusMessage(lRef.current('打开 Zotero 文献失败', 'Failed to open the Zotero paper'));
        });
      } finally {
        generation.ifCurrent(token, () => setLoading(false));
      }
    }, [
      document,
      documentOpenGenerationRef,
      lRef,
      onOpenPreferences,
      onZoteroUserIdChange,
      openWorkspaceDocument,
      resetDocumentState,
      setCurrentDocument,
      setError,
      setLoading,
      setPdfData,
      setPdfOpenFailed,
      setPdfPath,
      setPdfSource,
      setStatusMessage,
      settings.remotePdfDownloadDir,
      tryResolveSavedPdfPath,
      zoteroApiKey,
      zoteroUserId,
    ]);
  const handleOpenMineruJson = useCallback(async () => {
      if (!pdfSource) {
        setStatusMessage(lRef.current('请先打开 PDF，再选择 MinerU JSON', 'Open a PDF before selecting a MinerU JSON file'));
        return;
      }

      cancelPendingDeferredStartupWork();
      repairAbortRef.current?.abort();
      repairGenerationRef.current += 1;
      const generation = documentOpenGenerationRef.current;
      const token = generation.begin();
      const isCurrentOpen = () => generation.isCurrent(token);

      setLoading(true);
      setError('');

      try {
        const path = await selectLocalMineruJsonPath();
        if (!isCurrentOpen()) {
          return;
        }

        if (!path) {
          setStatusMessage(lRef.current('已取消选择 MinerU JSON', 'Cancelled MinerU JSON selection'));
          return;
        }

        const jsonText = await readLocalTextFile(path);
        if (!isCurrentOpen()) {
          return;
        }

        let capturedManualBlocks: PositionedMineruBlock[] | undefined;
        let capturedManualOutline: MineruOutlineIndexItem[] | undefined;
        const pages = await parseMineruPagesOffThread(jsonText, {
          sourcePath: path,
          onOutlineIndex: (outline) => {
            capturedManualOutline = outline;
            if (isCurrentOpen()) {
              setMineruOutlineIndex(outline);
            }
          },
          onSegment: (_, { allPagesSoFar, allBlocksSoFar, segmentIndex }) => {
            if (allBlocksSoFar.length > 0) {
              capturedManualBlocks = allBlocksSoFar;
            }
            if (isCurrentOpen() && segmentIndex === 0 && allPagesSoFar.length > 0) {
              setMineruPages(allPagesSoFar);
              setFlatBlocks(
                allBlocksSoFar.length > 0
                  ? allBlocksSoFar
                  : flattenMineruPages(allPagesSoFar),
              );
              setMineruPath(path);
            }
          },
        });
        if (!isCurrentOpen()) {
          return;
        }

        applyMineruPages(pages, path, {
          item: currentDocument,
          pdfPath,
          pdfSource,
          blocks: capturedManualBlocks,
          outlineIndex: capturedManualOutline,
          statusMessage: lRef.current('已加载结构化 JSON', 'Loaded the structured JSON'),
        });
        if (currentDocument && pdfPath) {
          await saveMineruParseCache({
            item: currentDocument,
            pdfPath,
            sourceKind: 'manual-json',
            contentJsonText: jsonText,
          }).catch(() => undefined);
          if (!isCurrentOpen()) {
            return;
          }
        }

        setStatusMessage(lRef.current('已加载结构化 JSON', 'Loaded the structured JSON'));
      } catch (nextError) {
        generation.ifCurrent(token, () => {
          setError(nextError instanceof Error ? nextError.message : lRef.current('打开 MinerU JSON 失败', 'Failed to open the MinerU JSON'));
          setStatusMessage(lRef.current('打开 MinerU JSON 失败', 'Failed to open the MinerU JSON'));
        });
      } finally {
        generation.ifCurrent(token, () => setLoading(false));
      }
    }, [
      applyMineruPages,
      cancelPendingDeferredStartupWork,
      currentDocument,
      documentOpenGenerationRef,
      lRef,
      pdfPath,
      pdfSource,
      saveMineruParseCache,
      setError,
      setFlatBlocks,
      setLoading,
      setMineruOutlineIndex,
      setMineruPages,
      setMineruPath,
      setStatusMessage,
    ]);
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

        const blockText = extractTranslatableMarkdownFromMineruBlock(contentBlock)
          .trim()
          .slice(0, DEFAULT_SELECTION_MAX_CHARS);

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
  const runDocumentParse = useCallback(async ({
    force,
    overrides,
  }: {
    force: boolean;
    overrides?: MineruParseOverrides;
  }) => {
      if (currentDocument.activeAttachmentId && currentDocument.activeAttachmentId !== currentDocument.primaryAttachmentId) {
        setStatusMessage(lRef.current('请先添加或切换至原文 PDF', 'Add or switch to the original PDF first'));
        return;
      }
      if (isPaperTaskRunning(libraryOperation, 'mineru')) {
        return;
      }

      if (!pdfPath) {
        const message = lRef.current('请先打开 PDF，再调用云端解析', 'Open a PDF before starting cloud parsing');
        setStatusMessage(message);
        updateLibraryOperation('mineru', 'error', message, 100, 100);
        return;
      }

      const providerLabel = PARSE_ENGINE_LABEL;
      const missingCredential = getMissingMineruCredentialMessage(mineruApiToken, settings.mineruApiBaseUrl);

      if (missingCredential) {
        onOpenPreferences();
        const message = lRef.current(
          `请先在设置中填写 ${providerLabel} API Token`,
          `Configure the ${providerLabel} API token in Settings first`,
        );
        setError(message);
        setStatusMessage(message);
        updateLibraryOperation('mineru', 'error', message, 100, 100);
        return;
      }

      const generation = documentOpenGenerationRef.current;
      const parseGenerationToken = generation.current();
      const isCurrentGeneration = () => generation.isCurrent(parseGenerationToken);

      setLoading(true);
      setError('');
      const runningMessage = force
        ? lRef.current(
            `正在重新识别（${providerLabel}，已忽略旧缓存）…`,
            `Re-parsing with ${providerLabel} (existing cache ignored)...`,
          )
        : lRef.current(
            `正在将 PDF 发送到 ${providerLabel} 云端解析…`,
            `Sending the PDF to ${providerLabel} cloud parsing...`,
          );
      setStatusMessage(runningMessage);
      updateLibraryOperation('mineru', 'running', runningMessage, 20, 100);

      const cachePaths =
        currentDocument && settings.mineruCacheDir.trim()
          ? buildMineruCachePaths(settings.mineruCacheDir.trim(), currentDocument)
          : null;

      let reparsePrepared = false;

      try {
        if (force && cachePaths) {
          await prepareMineruReparse(cachePaths.directory);
          reparsePrepared = true;
          if (!isCurrentGeneration()) {
            await finishMineruCacheReparse(cachePaths.directory, false).catch(() => undefined);
            reparsePrepared = false;
            return;
          }
        }

        const effectiveModelVersion = overrides?.modelVersion ?? settings.mineruModelVersion;
        const effectiveLanguage = overrides?.language ?? settings.mineruLanguage;
        const effectiveOcrMode = overrides?.ocrMode ?? settings.mineruOcrMode;

        const parseResult = await runDocumentParseWithFallback({
          documentKey: currentDocument.workspaceId,
          reparse: force,
          pdfPath,
          extractDir: cachePaths?.directory,
          mineruApiToken,
          mineruApiBaseUrl: settings.mineruApiBaseUrl,
          modelVersion: effectiveModelVersion,
          language: effectiveLanguage,
          ocrMode: effectiveOcrMode,
          detectHealthProbe: pdfSource
            ? () => probePdfForMineruParse(pdfSource)
            : undefined,
          detectSampleText:
            effectiveLanguage === 'auto' && pdfSource
              ? async () => {
                  const bytes = await loadPdfBinary(pdfSource);
                  if (!bytes) return '';
                  const extracted = await extractPdfTextByPdfJs(bytes, 1);
                  return extracted.slice(0, 2000);
                }
              : undefined,
          onAutoOcrSelected: () => {
            if (!isCurrentGeneration()) return;
            const message = lRef.current(
              '检测到 PDF 文本层质量异常，已自动启用 OCR 识别。',
              'The PDF text layer looks unreliable, so OCR is enabled for this parse.',
            );
            setStatusMessage(message);
            updateLibraryOperation('mineru', 'running', message, 24, 100);
          },
          timeoutSecs: 900,
          pollIntervalSecs: 5,
        }, () => {
          if (!isCurrentGeneration()) return;
          const message = lRef.current(
            '普通解析没有得到可用结构，正在切换 OCR 模式重试...',
            'No usable structure was returned. Retrying with OCR mode...',
          );
          setStatusMessage(message);
          updateLibraryOperation('mineru', 'running', message, 55, 100);
        });
        const { result, jsonText, usedOcr, resolvedLanguage, modelVersion } = parseResult;

        if (!jsonText) {
          throw new Error(
            lRef.current(
              `${providerLabel} 解析成功，但未返回可用的 JSON 内容`,
              `${providerLabel} parsing succeeded, but no usable JSON payload was returned.`,
            ),
          );
        }

        let capturedCloudBlocks: PositionedMineruBlock[] | undefined = parseResult.blocks;
        let capturedCloudOutline: MineruOutlineIndexItem[] | undefined = parseResult.outlineIndex;
        let capturedCloudReplacement: boolean | undefined = parseResult.hasReplacementChar;
        const pages = parseResult.pages && parseResult.pages.length > 0
          ? parseResult.pages
          : await parseMineruPagesOffThread(jsonText, {
              sourcePath: (result.contentJsonPath || result.middleJsonPath) ?? undefined,
              onOutlineIndex: (outline, metadata) => {
                capturedCloudOutline = outline;
                if (typeof metadata?.hasReplacementChar === 'boolean') {
                  capturedCloudReplacement = Boolean(
                    capturedCloudReplacement || metadata.hasReplacementChar,
                  );
                }
                if (isCurrentGeneration()) {
                  setMineruOutlineIndex(outline);
                }
              },
              onSegment: (_, { allPagesSoFar, allBlocksSoFar, hasReplacementChar, segmentIndex }) => {
                if (allBlocksSoFar.length > 0) {
                  capturedCloudBlocks = allBlocksSoFar;
                }
                if (typeof hasReplacementChar === 'boolean') {
                  capturedCloudReplacement = Boolean(
                    capturedCloudReplacement || hasReplacementChar,
                  );
                }
                if (isCurrentGeneration() && segmentIndex === 0 && allPagesSoFar.length > 0) {
                  setMineruPages(allPagesSoFar);
                  setFlatBlocks(
                    allBlocksSoFar.length > 0
                      ? allBlocksSoFar
                      : flattenMineruPages(allPagesSoFar),
                  );
                }
              },
            });
        const qualitySummary = assessMineruParseQuality(pages);
        let savedPaths: Awaited<ReturnType<typeof saveMineruParseCache>> = null;
        let nextStatusMessage = lRef.current(
          `云端解析完成，批次号 ${result.batchId}`,
          `Cloud parsing finished. Batch ID: ${result.batchId}`,
        );

        if (currentDocument) {
          const cacheWritePayload = buildMineruCacheWritePayload(result, cachePaths?.directory);
          savedPaths = await saveMineruParseCache({
            item: currentDocument,
            pdfPath,
            sourceKind: 'cloud',
            contentJsonText: cacheWritePayload.contentJsonText,
            middleJsonText: cacheWritePayload.middleJsonText,
            markdownText: cacheWritePayload.markdownText,
            batchId: result.batchId,
            dataId: result.dataId,
            fileName: result.fileName,
            zipEntries: result.zipEntries,
            modelVersion,
            language: resolvedLanguage,
            usedOcr,
            mineruBackend: result.mineruBackend,
            mineruOcrEnable: result.mineruOcrEnable,
            mineruVersion: result.mineruVersion,
            qualitySummary,
          }).catch(() => null);

          if (savedPaths) {
            nextStatusMessage = lRef.current(
              `已保存云端解析结果到：${savedPaths.directory}`,
              `Saved the cloud parsing output to: ${savedPaths.directory}`,
            );
          }
        }
        const nextMineruPath = result.contentJsonPath
          || result.middleJsonPath
          || parseResult.resolvedJsonPath
          || (savedPaths
            ? result.contentJsonText?.trim()
              ? savedPaths.contentJsonPath
              : savedPaths.middleJsonPath
            : `cloud:${result.fileName}:${result.batchId}`);

        // 重新识别成功：新译文将基于新的 blockId 重新生成，可以丢弃备份代。
        if (reparsePrepared && cachePaths) {
          await finishMineruCacheReparse(cachePaths.directory, true).catch(() => undefined);
          reparsePrepared = false;
        }

        const parsedBlocks = capturedCloudBlocks ?? flattenMineruPages(pages);

        if (currentDocument) {
          void scheduleLibraryItemRagIndexing({
            item: currentDocument,
            settings,
            embeddingApiKey,
            blocks: parsedBlocks,
            mineruPath: nextMineruPath,
            contentJsonPath: result.contentJsonPath,
            middleJsonPath: result.middleJsonPath,
            markdownText: result.markdownText,
            markdownPath: result.markdownPath,
            l: lRef.current,
            onIndexed: (indexedItem) => {
              if (isCurrentGeneration()) {
                setStatusMessage(
                  lRef.current(
                    `已纳入本地知识库索引：${indexedItem.title}`,
                    `Indexed into the local knowledge base: ${indexedItem.title}`,
                  ),
                );
              }
            },
            onError: (indexError) => {
              console.warn('Failed to index parsed paper into local RAG', indexError);
            },
          });
        }

        // 等待多分钟云端解析期间若用户已切换 PDF，只保留磁盘缓存落盘，绝不覆写当前打开文档状态。
        if (isCurrentGeneration()) {
          applyMineruPages(pages, nextMineruPath, {
            item: currentDocument,
            pdfPath,
            pdfSource,
            blocks: parsedBlocks,
            outlineIndex: capturedCloudOutline,
            statusMessage: nextStatusMessage,
          });
          if (currentDocument && !nextMineruPath.startsWith('cloud:')) {
            const repairDirectory = nextMineruPath.replace(/[\\/][^\\/]*$/, '');
            void triggerBackgroundPdfjsRepair({
              pages,
              baseBlocks: parsedBlocks,
              hasReplacementChar: capturedCloudReplacement,
              directory: repairDirectory,
              pdfPath: pdfSource?.kind === 'local-path' ? pdfSource.path : undefined,
              isCurrent: isCurrentGeneration,
            }).catch(() => undefined);
          }
          setStatusMessage(nextStatusMessage);
          const blockCount = parsedBlocks.length;
          updateLibraryOperation('mineru', 'success', nextStatusMessage, blockCount, blockCount || null);
        } else if (currentDocument.source === 'native-library' && savedPaths && typeof window !== 'undefined') {
          window.dispatchEvent(
            new CustomEvent('paperquay:native-mineru-status-updated', {
              detail: {
                paperId: currentDocument.itemKey,
                mineruParsed: true,
              },
            }),
          );
        }
      } catch (nextError) {
        if (reparsePrepared && cachePaths) {
          await finishMineruCacheReparse(cachePaths.directory, false).catch(() => undefined);
          reparsePrepared = false;
        }
        if (isCurrentGeneration()) {
          const message =
            nextError instanceof Error ? nextError.message : lRef.current('云端解析失败', 'Cloud parsing failed');
          setError(message);
          setStatusMessage(lRef.current('云端解析失败', 'Cloud parsing failed'));
          updateLibraryOperation('mineru', 'error', message, 100, 100);
        }
      } finally {
        if (isCurrentGeneration()) {
          setLoading(false);
        }
      }
    }, [
      applyMineruPages,
      currentDocument,
      documentOpenGenerationRef,
      embeddingApiKey,
      lRef,
      libraryOperation,
      mineruApiToken,
      onOpenPreferences,
      triggerBackgroundPdfjsRepair,
      pdfPath,
      pdfSource,
      saveMineruParseCache,
      setError,
      setFlatBlocks,
      setLoading,
      setMineruOutlineIndex,
      setMineruPages,
      setStatusMessage,
      settings,
      updateLibraryOperation,
    ]);

  // R5: 后台批量解析或其他入口完成 MinerU 解析后，若当前打开标签页尚无结构块且匹配 paperId，
  // 自动热加载新缓存；但正在阅读 RetainPDF 译版时严禁覆写 activeAttachmentId 或强切回原文。
  const flatBlocksCountRef = useRef(flatBlocks.length);
  flatBlocksCountRef.current = flatBlocks.length;
  const hotLoadingMineruRef = useRef(false);

  useEffect(() => {
    if (typeof window === 'undefined') {
      return undefined;
    }

    const handleNativeMineruStatusUpdated = (event: Event) => {
      const detail = (event as CustomEvent<{ paperId?: string; mineruParsed?: boolean }>).detail;
      if (!detail?.mineruParsed || typeof detail.paperId !== 'string' || !detail.paperId.trim()) {
        return;
      }

      const live = hotSyncStateRef.current;
      const liveDoc = live.currentDocument;
      if (
        liveDoc.source !== 'native-library'
        || liveDoc.itemKey !== detail.paperId
        || flatBlocksCountRef.current > 0
        || hotLoadingMineruRef.current
      ) {
        return;
      }

      // 正在阅读 RetainPDF 译版或非原文变体时，严禁覆写 activeAttachmentId 或加载原文块强切回原文。
      if (
        liveDoc.activeAttachmentId
        && liveDoc.primaryAttachmentId
        && liveDoc.activeAttachmentId !== liveDoc.primaryAttachmentId
      ) {
        return;
      }

      if (!canUseOriginal(liveDoc)) {
        return;
      }

      const openToken = documentOpenGenerationRef.current.current();
      const targetWorkspaceId = liveDoc.workspaceId;
      hotLoadingMineruRef.current = true;

      void (async () => {
        try {
          const cachedMineru = await tryLoadSavedMineruPages(liveDoc);
          if (
            !cachedMineru
            || !documentOpenGenerationRef.current.isCurrent(openToken)
            || activeWorkspaceIdRef.current !== targetWorkspaceId
            || flatBlocksCountRef.current > 0
          ) {
            return;
          }

          const latestDoc = hotSyncStateRef.current.currentDocument;
          if (
            latestDoc.activeAttachmentId
            && latestDoc.primaryAttachmentId
            && latestDoc.activeAttachmentId !== latestDoc.primaryAttachmentId
          ) {
            return;
          }

          const repairDirectory = cachedMineru.path.replace(/[\\/][^\\/]*$/, '');
          const sidecarState = await readMineruRepairPatch(
            repairDirectory,
            live.pdfSource?.kind === 'local-path' ? live.pdfSource.path : undefined,
          ).catch(() => null);
          if (
            !documentOpenGenerationRef.current.isCurrent(openToken)
            || activeWorkspaceIdRef.current !== targetWorkspaceId
            || flatBlocksCountRef.current > 0
          ) {
            return;
          }
          const cachedPatch = sidecarState?.patch as (
            { schemaVersion?: number; sourceSignature?: string; pdfFingerprint?: string; blocks?: Record<string, unknown> }
          ) | null;
          const sidecarMatches = Boolean(
            cachedPatch
            && cachedPatch.sourceSignature === sidecarState?.sourceSignature
            && (!cachedPatch.pdfFingerprint || cachedPatch.pdfFingerprint === sidecarState?.pdfFingerprint),
          );
          const initialPages = sidecarMatches && cachedPatch
            ? applyPdfjsRepairPatchToPages(cachedMineru.pages, cachedPatch)
            : cachedMineru.pages;
          const initialBlocks = sidecarMatches && cachedPatch
            ? (cachedMineru.blocks
              ? applyPdfjsRepairPatchToBlocks(cachedMineru.blocks, cachedPatch) as PositionedMineruBlock[]
              : undefined)
            : cachedMineru.blocks;

          applyMineruPages(initialPages, cachedMineru.path, {
            item: latestDoc,
            pdfPath: hotSyncStateRef.current.pdfPath,
            pdfSource: hotSyncStateRef.current.pdfSource,
            blocks: initialBlocks,
            outlineIndex: cachedMineru.outlineIndex,
            statusMessage: cachedMineru.message,
          });
          setStatusMessage(cachedMineru.message);
        } catch {
          // 后台热加载失败不干扰正在阅读的 PDF。
        } finally {
          hotLoadingMineruRef.current = false;
        }
      })();
    };

    window.addEventListener('paperquay:native-mineru-status-updated', handleNativeMineruStatusUpdated);
    return () => {
      window.removeEventListener('paperquay:native-mineru-status-updated', handleNativeMineruStatusUpdated);
    };
  }, [
    applyMineruPages,
    documentOpenGenerationRef,
    setStatusMessage,
    tryLoadSavedMineruPages,
  ]);
  const handleCloudParse = useCallback(
      () => runDocumentParse({ force: false }),
      [runDocumentParse],
    );
  const handleForceReparse = useCallback(
      (overrides?: MineruParseOverrides) => runDocumentParse({ force: true, overrides }),
      [runDocumentParse],
    );
  const pdfTextSourceKey = `${currentDocument.workspaceId}::${getPdfSourceSignature(pdfSource, pdfPath || currentPdfName)}`;
  useEffect(() => {
    void pdfTextSourceKey;
    // PDF 身份变化即失效在途提取；旧 promise 的 then/finally 会通过 identity
    // 校验发现自己已被替换，不再回写共享缓存。
    pdfTextCacheRef.current.invalidate();
  }, [pdfTextCacheRef, pdfTextSourceKey]);
  const loadCachedPdfDocumentText = useCallback(async () => {
      if (!pdfSource) {
        return '';
      }

      const sourceForText = pdfSource;
      const cacheKey = pdfTextSourceKey;
      const cachedText = pdfTextCacheRef.current.getCached(cacheKey);

      if (cachedText !== null) {
        return cachedText;
      }

      const pendingText = pdfTextCacheRef.current.getPending(cacheKey);
      if (pendingText) {
        return pendingText;
      }

      return pdfTextCacheRef.current.start(cacheKey, () =>
        loadPdfBinary(sourceForText)
          .then((bytes) => (bytes ? extractPdfTextByPdfJs(bytes) : '')),
      );
    }, [pdfSource, pdfTextCacheRef, pdfTextSourceKey]);
  const legacyHandlePdfAnnotationSaveSuccess = useCallback((path: string) => {
      setStatusMessage(
        lRef.current(
          `已切换到标注后的 PDF：${path}`,
          `Switched to the annotated PDF: ${path}`,
        ),
      );
    }, [lRef, setStatusMessage]);
  const switchCurrentPdfFile = useCallback(
      async (path: string, nextStatusMessage: string) => {
        const targetWorkspaceId = currentDocument.workspaceId;
        const sameWorkspace = Boolean(
          targetWorkspaceId && activeWorkspaceIdRef.current === targetWorkspaceId,
        );
        // 同一 workspace 内切换 PDF 变体（如原版/批注版/译版）不得取消尚未触发的延迟 MinerU 块恢复。
        if (!sameWorkspace) {
          cancelPendingDeferredStartupWork();
        }
        repairAbortRef.current?.abort();
        repairGenerationRef.current += 1;
        // 切换 PDF 与打开文献共享 PDF 打开代次，防止旧的异步切换乱序回写 pdfSource。
        const generation = documentOpenGenerationRef.current;
        const token = generation.begin();
        setLoading(true);
        setError('');

        try {
          const nextSource: Exclude<PdfSource, null> = { kind: 'local-path', path };

          if (!(await localPathExists(path))) {
            throw new Error(
              lRef.current(
                `PDF 文件不存在：${path}`,
                `PDF file does not exist: ${path}`,
              ),
            );
          }

          if (!generation.isCurrent(token)) {
            return;
          }

          if (targetWorkspaceId) {
            restorePdfScrollPositionsForSource(
              targetWorkspaceId,
              nextSource,
              path || targetWorkspaceId,
            );
          }
          setPdfSource(nextSource);
          setPdfData(null);
          setPdfPath(path);
          setCurrentDocument((current) => ({ ...current, localPdfPath: path }));
          setStatusMessage(nextStatusMessage);
        } catch (nextError) {
          generation.ifCurrent(token, () => {
            setError(nextError instanceof Error ? nextError.message : lRef.current('切换 PDF 失败', 'Failed to switch PDF'));
            setStatusMessage(lRef.current('切换 PDF 失败', 'Failed to switch PDF'));
          });
        } finally {
          generation.ifCurrent(token, () => setLoading(false));
        }
      },
      [
        cancelPendingDeferredStartupWork,
        currentDocument.workspaceId,
        documentOpenGenerationRef,
        lRef,
        restorePdfScrollPositionsForSource,
        setCurrentDocument,
        setError,
        setLoading,
        setPdfData,
        setPdfPath,
        setPdfSource,
        setStatusMessage,
      ],
    );
  const handlePdfAnnotationSaveSuccess = useCallback(
      (path: string) => {
        if (currentDocument.activeAttachmentId) {
          setStatusMessage(lRef.current(`批注版已保存：${path}`, `Annotated PDF saved: ${path}`));
          return;
        }
        void switchCurrentPdfFile(
          path,
          lRef.current(
            `已切换到已保存的批注版 PDF：${getFileNameFromPath(path)}`,
            `Switched to the saved annotated PDF: ${getFileNameFromPath(path)}`,
          ),
        );
      },
      [currentDocument.activeAttachmentId, lRef, setStatusMessage, switchCurrentPdfFile],
    );
  const handleOpenOriginalPdf = useCallback(() => {
      if (!originalPdfPath) {
        setStatusMessage(lRef.current('当前论文没有可切换的原始 PDF', 'No original PDF is available for this paper'));
        return;
      }

      void switchCurrentPdfFile(
        originalPdfPath,
        lRef.current(
          `已切换到原始 PDF：${getFileNameFromPath(originalPdfPath)}`,
          `Switched to the original PDF: ${getFileNameFromPath(originalPdfPath)}`,
        ),
      );
    }, [lRef, originalPdfPath, setStatusMessage, switchCurrentPdfFile]);
  const handleSelectProjectPdf = useCallback(
      (path: string) => {
        if (!path.trim()) {
          return;
        }

        if (currentLocalPdfPath && isSameLocalPath(path, currentLocalPdfPath)) {
          return;
        }

        void switchCurrentPdfFile(
          path,
          lRef.current(
            `已切换到 PDF：${getFileNameFromPath(path)}`,
            `Switched to PDF: ${getFileNameFromPath(path)}`,
          ),
        );
      },
      [currentLocalPdfPath, lRef, switchCurrentPdfFile],
    );
  useEffect(() => {
    if (!currentDocument.workspaceId || !pdfSource) {
      return;
    }

    if (restoredHistoryRef.current === currentDocument.workspaceId) {
      return;
    }

    restoredHistoryRef.current = currentDocument.workspaceId;
    const history = loadPaperHistory(currentDocument.workspaceId);

    paperOpenedAtRef.current = history?.lastOpenedAt ?? Date.now();
    const sameSource = canUseOriginal(currentDocument) &&
      (!currentDocument.activeAttachmentId ||
        ((history?.document?.sourceRevision ?? 0) === (currentDocument.sourceRevision ?? 0) &&
         (!history?.document?.activeAttachmentId || history.document.activeAttachmentId === currentDocument.activeAttachmentId)));
    pendingHistoryActiveBlockIdRef.current = sameSource ? history?.lastActiveBlockId ?? null : null;
    const saved = (history?.annotations ?? []).map(annotation => {
      if (annotation.attachmentId || !currentDocument.activeAttachmentId) return annotation;
      const source = history?.document?.activeAttachmentId ? history.document : currentDocument;
      if (!matchesAttachment(source, annotation)) return annotation;
      return { ...annotation, ...attachmentSource(source) };
    });
    hiddenAnnotations.current = saved.filter(annotation => !matchesAttachment(currentDocument, annotation));
    setAnnotations(saved.filter(annotation => matchesAttachment(currentDocument, annotation)));
    if (hiddenAnnotations.current.length) {
      setStatusMessage(lRef.current('其他版本的批注已保留，请切换至来源文件查看', 'Switch to the source PDF to view annotations from other versions'));
    }
    if (!sameSource || !history) {
      setReadingViewMode(currentDocument.activeAttachmentId && !sameSource ? 'pdf-only' : 'dual-pane');
      return;
    }

    setWorkspaceStage(history.workspaceStage);
    setReadingViewMode(history.readingViewMode);
    setPaperSummary(history.paperSummary);
    setPaperSummarySourceKey(history.paperSummarySourceKey);

    if (history.paperSummary || history.annotations.length > 0) {
      setStatusMessage(lRef.current('已恢复上次阅读记录', 'Restored the last reading history'));
    }
  }, [
    currentDocument,
    lRef,
    paperOpenedAtRef,
    pdfSource,
    pendingHistoryActiveBlockIdRef,
    restoredHistoryRef,
    setAnnotations,
    setPaperSummary,
    setPaperSummarySourceKey,
    setReadingViewMode,
    setStatusMessage,
    setWorkspaceStage,
  ]);
  useEffect(() => {
    const pendingBlockId = pendingHistoryActiveBlockIdRef.current;

    if (!pendingBlockId || flatBlocks.length === 0) {
      return;
    }

    const targetBlock = blockById.get(pendingBlockId);
    pendingHistoryActiveBlockIdRef.current = null;

    if (!targetBlock) {
      return;
    }

    setActiveBlockId(targetBlock.blockId);
    setBlockScrollSignal((current) => current + 1);
  }, [blockById, flatBlocks.length, pendingHistoryActiveBlockIdRef, setActiveBlockId, setBlockScrollSignal]);
  useEffect(() => {
    saveCurrentPaperHistory();
    if (pdfSource) restoredAnnotations.current = true;
  }, [pdfSource, saveCurrentPaperHistory]);
  useEffect(() => {
    if (
      qaHistoryReadyWorkspaceRef.current !== currentDocument.workspaceId
    ) {
      return undefined;
    }

    void qaSessions;
    void saveCurrentPaperHistory;
    void selectedQaPresetId;
    void selectedQaSessionId;
    // 任意挂载 Tab（含后台 Tab）的 QA 会话变更都应落盘，不再受 isActive 门控。
    const timer = window.setTimeout(() => forceSaveCurrentPaperHistoryRef.current(), 300);
    return () => window.clearTimeout(timer);
  }, [
    currentDocument.workspaceId,
    forceSaveCurrentPaperHistoryRef,
    qaHistoryReadyWorkspaceRef,
    qaSessions,
    saveCurrentPaperHistory,
    selectedQaPresetId,
    selectedQaSessionId,
  ]);
  useEffect(() => {
    void currentDocument.workspaceId;
    // Flush active and background reader tabs on unload or workspace switch.
    sessionClosed.current = false;
    const handleBeforeUnload = () => forceSaveCurrentPaperHistoryRef.current();
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
      forceSaveCurrentPaperHistoryRef.current();
      sessionClosed.current = true;
    };
  }, [currentDocument.workspaceId, forceSaveCurrentPaperHistoryRef]);
  const handleSplitResizeStart = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const layoutRoot = layoutRef.current;
      const layoutRect = layoutRoot?.getBoundingClientRect();
      if (!layoutRoot || !layoutRect || layoutRect.width <= 0) return;
      const initialRatio = latestPaneWidthRatioRef.current;
      let guideElement: HTMLDivElement | null = null;
      const positionGuide = (ratio: number) => {
        if (!guideElement) return;
        const x = Math.round(ratio * layoutRect.width);
        guideElement.style.transform = `translate3d(${x}px, 0, 0)`;
        guideElement.dataset.previewRatio = ratio.toFixed(4);
      };
      const removeGuide = () => {
        if (guideElement) {
          guideElement.remove();
          guideElement = null;
        }
      };
      startSplitResize.begin<number>(event, {
        kind: 'reading',
        root: layoutRoot,
        initial: initialRatio,
        onStart: () => {
          // 拖动期间仅通过纯 GPU translate3d 分隔参考线预览目标位置，
          // 不修改双栏宽度也不冻结子容器宽度，避免布局抖动与右侧文本硬裁切。
          if (typeof globalThis.document?.createElement === 'function') {
            const guide = globalThis.document.createElement('div');
            guide.setAttribute('data-reader-split-guide', 'true');
            guide.setAttribute('aria-hidden', 'true');
            guide.style.position = 'absolute';
            guide.style.top = '0';
            guide.style.bottom = '0';
            guide.style.left = '0';
            guide.style.pointerEvents = 'none';
            layoutRoot.appendChild(guide);
            guideElement = guide;
            positionGuide(initialRatio);
          }
        },
        resolve: (moveEvent) =>
          clampPaneRatio((moveEvent.clientX - layoutRect.left) / layoutRect.width),
        preview: (nextRatio) => {
          positionGuide(nextRatio);
        },
        commit: (nextRatio) => {
          removeGuide();
          persistPaneWidthRatio(nextRatio);
        },
        cancel: () => {
          removeGuide();
        },
        onEnd: () => {
          removeGuide();
          setIsDraggingSplitter(false);
        },
      });
    },
    [latestPaneWidthRatioRef, layoutRef, persistPaneWidthRatio, setIsDraggingSplitter, startSplitResize],
  );

  return { activateBlock, activeBlock, activeBlockSummary, annotationSaveDirectory, applyMineruPages, applySelectedExcerptTranslation, availablePdfOptions, blockById, blocksByPage, blockReparse, blockTranslations, canOpenOriginalPdf, clearSelection, compareOriginalPath, createHighlightTarget, createSelectionHighlightTarget, currentJsonName, currentLocalPdfPath, currentPdfName, currentPdfVariantLabel, documentSource, effectivePdfData, effectiveSourceKey, estimatedMemoryBytes, flushCurrentPaperHistory, getMineruContentSignature: getLazyMineruContentSignature, getSummaryBlockInputs: getLazySummaryBlockInputs, handleAttachTranslatedPdf, handleBlockClick, handleBlockReparseApplied, handleBlocksReparseApplied, handleCancelDocumentTranslation, handleClearTranslations, handleCloudParse, handleForceReparse, handleGenerateTranslatedPdf, handleOpenMineruJson, handleOpenOriginalPdf, handlePdfAnnotationSaveSuccess, handlePdfBlockHover, handlePdfBlockSelect, handlePdfReadingHeatmapChange, handlePdfScrollPositionChange, handleRetranslateBlock, handleSelectProjectPdf, handleSplitResizeStart, handleTranslateDocument, handleTranslateSelectedExcerpt, hasDocument, legacyHandlePdfAnnotationSaveSuccess, loadCachedPdfDocumentText, mineruOutlineIndex: editedMineruOutlineIndex, openDocumentItem, openWorkspaceDocument, originalPdfPath, pdfDocumentError, pdfPageCount, pdfReadingHeatmap, pdfScrollPosition, pdfScrollSourceKey, pdfTextSourceKey, persistPaneWidthRatio, recordLibraryReadingPosition, resetDocumentState, resetDocumentTranslationState, resetLayout, resetSelectedExcerptTranslationState, resolveBlockContentSource, restorePdfScrollPositionsForSource, runDocumentParse, saveCurrentPaperHistory, saveMineruParseCache, selectedExcerptError, selectedExcerptTranslating, selectedExcerptTranslation, selectedSectionTitle, summaryBlockInputs: EMPTY_SUMMARY_BLOCK_INPUTS, switchCurrentPdfFile, translatedCount, translating, translationCancelling, translationProgressCompleted, translationProgressTotal, tryLoadSavedMineruPages, tryResolveSavedPdfPath };
}

export type ReaderDocumentApi = ReturnType<typeof useReaderDocument>;
