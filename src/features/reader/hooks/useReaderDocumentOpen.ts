import { useCallback, useEffect } from 'react';
import { canUseOriginal } from '../readerAttachments';
import {
  downloadRemoteFileToPath,
  loadPdfBinary,
  listLocalDirectoryFiles,
  localPathExists,
  readLocalTextFileIfExists,
  readMineruRepairPatch,
} from '../../../services/desktop';
import type { LocalDirectoryFileEntry } from '../../../services/desktop';
import { flattenMineruPages, parseMineruMarkdownPages } from '../../../services/mineru';
import { parseMineruPagesOffThread } from '../mineruParseWorker';
import { type MineruOutlineIndexItem } from '../mineruSegments.ts';
import { applyPdfjsRepairPatchToBlocks, applyPdfjsRepairPatchToPages } from '../../../shared/pdfjsBlockRepairCore.cjs';
import { extractPdfTextByPdfJs } from '../../../services/summarySource';
import { buildZoteroAttachmentPdfUrl, lookupZoteroKey } from '../../../services/zotero';
import type { PdfSource, PositionedMineruBlock, WorkspaceItem, WorkspaceStage } from '../../../types/reader';
import { guessSiblingJsonPaths, guessSiblingMarkdownPath } from '../../../utils/mineruCache';
import { loadPaperHistory } from '../../../utils/paperHistory';
import { getFileNameFromPath } from '../../../utils/text';
import { PERF_TRACE_NAMES, perfMark, perfMeasure } from '../../../utils/perfTrace';
import { getPdfSourceSignature } from '../../pdf/pdfDocumentSource';
import { buildRemotePdfDownloadPath, isSameLocalPath } from '../documentReaderShared';
import { buildReaderLocalPdfPathCandidates } from '../documentReaderHistory';
import type { ReaderTabState } from './readerTabContext';
import type { useReaderMineruLifecycle } from './useReaderMineruLifecycle';
import type { useReaderHistoryAndLayout } from './useReaderHistoryAndLayout';
import { patchTouchesTitleBlock } from './useReaderMineruLifecycle';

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

type DocumentOpenOptions = {
  currentLocalPdfPath: string;
  annotationSaveDirectory: string;
  resetDocumentTranslationState: () => void;
  hotSyncStateRef: React.MutableRefObject<Pick<ReaderTabState, 'currentDocument' | 'pdfPath' | 'pdfSource' | 'paperSummarySourceKey'>>;
  currentPdfName: string;
  originalPdfPath: string;
  mineru: ReturnType<typeof useReaderMineruLifecycle>;
}
  & Pick<ReturnType<typeof useReaderHistoryAndLayout>, 'restorePdfScrollPositionsForSource'>;

export function useReaderDocumentOpen(state: ReaderTabState, options: DocumentOpenOptions) {
  const {
    document, setProjectPdfFiles, restoredHistoryRef, setMineruPath, setMineruPages, setFlatBlocks,
    setActiveBlockId, setHoveredBlockId, setActivePdfHighlight, setBlockScrollSignal,
    pdfScrollPositionsRef, pdfReadingHeatmapsRef, setPaperSummary, setPaperSummaryLoading,
    setSummaryCacheLoading, setPaperSummaryError, setPaperSummarySourceKey, setLibraryOperation,
    autoSummarySourceKeyRef, cachedSummaryAttemptKeyRef, cachedSummaryRequestIdRef,
    setSelectedAnnotationId, setCapturingScreenshot, setSelectedExcerpt, setAnnotations,
    setZoteroRelatedNotes, setZoteroRelatedNotesLoading, setZoteroRelatedNotesError,
    lastCapturedSelectionRef, autoTranslatedSelectionKeyRef, documentOpenGenerationRef, setLoading,
    setError, setPdfOpenFailed, lRef, settings, setPdfSource, setPdfData, setPdfPath,
    setCurrentDocument, setWorkspaceStage, onDocumentResolved, setRestoringDocumentBlocks,
    setMineruOutlineIndex, setStatusMessage, zoteroApiKey, onOpenPreferences, zoteroUserId,
    onZoteroUserIdChange, currentDocument, pdfSource, pdfPath, pdfTextCacheRef,
  } = state;
  const {
    currentLocalPdfPath, annotationSaveDirectory, resetDocumentTranslationState,
    restorePdfScrollPositionsForSource, hotSyncStateRef, currentPdfName, originalPdfPath,
  } = options;
  const {
    repairAbortRef, repairGenerationRef, cancelPendingDeferredStartupWork, activeWorkspaceIdRef,
    mineruRestoreGenerationRef, cancelDeferredStartupWorkRef, tryLoadSavedMineruPages,
    applyMineruPages, triggerBackgroundPdfjsRepair, saveMineruParseCache, tryResolveSavedPdfPath,
  } = options.mineru;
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
      repairAbortRef,
      repairGenerationRef,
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
        activeWorkspaceIdRef,
        cancelDeferredStartupWorkRef,
        hotSyncStateRef,
        mineruRestoreGenerationRef,
        repairAbortRef,
        repairGenerationRef,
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
        activeWorkspaceIdRef,
        repairAbortRef,
        repairGenerationRef,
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

  return {
    handleOpenOriginalPdf, handlePdfAnnotationSaveSuccess, handleSelectProjectPdf,
    legacyHandlePdfAnnotationSaveSuccess, loadCachedPdfDocumentText, openDocumentItem,
    openWorkspaceDocument, pdfTextSourceKey, resetDocumentState, switchCurrentPdfFile,
  };
}
