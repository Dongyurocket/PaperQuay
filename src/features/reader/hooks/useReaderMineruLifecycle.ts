import { useCallback, useEffect, useRef } from 'react';
import { canUseOriginal } from '../readerAttachments';
import {
  loadPdfBinary,
  localPathExists,
  readLocalTextFile,
  readLocalTextFileIfExists,
  readMineruRepairPatch,
  writeMineruRepairPatch,
  repairMineruCacheImages,
  selectLocalMineruJsonPath,
} from '../../../services/desktop';
import { flattenMineruPages, parseMineruMarkdownPages } from '../../../services/mineru';
import { parseMineruPagesOffThread, type ParseMineruOffThreadOptions } from '../mineruParseWorker';
import {
  blockHasReplacementChar,
  extractMineruOutlineIndex,
  type MineruDocumentMetadata,
  type MineruOutlineIndexItem,
} from '../mineruSegments.ts';
import { applyPdfjsRepairPatchToBlocks, applyPdfjsRepairPatchToPages } from '../../../shared/pdfjsBlockRepairCore.cjs';
import { repairMineruPagesWithPdfJs } from '../pdfjsBlockRepair';
import type { MineruPage, PdfSource, PositionedMineruBlock, WorkspaceItem } from '../../../types/reader';
import { clearTabHover } from '../../../stores/useReaderHoverStore';
import { getMineruJsonDisplayName, getPreviewPdfName } from '../documentReaderShared';
import { writeMineruParseCache } from '../readerLibraryPreview';
import { loadSavedMineruPages, resolveSavedPdfPath } from '../documentReaderCache';
import type { ReaderTabState } from './readerTabContext';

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

export function patchTouchesTitleBlock(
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

type MineruLifecycleOptions = {
  parseEditPath: string;
  hotSyncStateRef: React.MutableRefObject<Pick<ReaderTabState, 'currentDocument' | 'pdfPath' | 'pdfSource' | 'paperSummarySourceKey'>>;
};

export function useReaderMineruLifecycle(state: ReaderTabState, options: MineruLifecycleOptions) {
  const {
    currentDocument, setRestoringDocumentBlocks, setMineruPages, setFlatBlocks,
    setMineruOutlineIndex, documentOpenGenerationRef, clearCurrentTabHover, tabId,
    clearMineruAssetCache, setMineruPath, setActiveBlockId, setHoveredBlockId, setBlockScrollSignal,
    onLibraryPreviewSync, lRef, settings, pdfSource, setStatusMessage, setLoading, setError, pdfPath,
    flatBlocks,
  } = state;
  const {
    parseEditPath, hotSyncStateRef,
  } = options;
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
    hotSyncStateRef,
    applyMineruPages,
    documentOpenGenerationRef,
    setStatusMessage,
    tryLoadSavedMineruPages,
  ]);

  return {
    repairAbortRef, repairGenerationRef, cancelPendingDeferredStartupWork, activeWorkspaceIdRef,
    mineruRestoreGenerationRef, cancelDeferredStartupWorkRef, tryLoadSavedMineruPages,
    applyMineruPages, triggerBackgroundPdfjsRepair, saveMineruParseCache, tryResolveSavedPdfPath,
    handleOpenMineruJson,
  };
}
