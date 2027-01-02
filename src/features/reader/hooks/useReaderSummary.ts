import { canUseOriginal } from '../readerAttachments';
import { useCallback, useEffect, useMemo } from 'react';
import { shouldReadOverviewCache } from '../overview/overviewTaskState';
import { buildReaderRagDocumentKey } from '../readerRag';
import { useLongDocOverviewStore } from '../../../stores/useLongDocOverviewStore';
import {
  readLocalTextFileIfExists,
} from '../../../services/desktop';
import { summarizeDocumentOpenAICompatible } from '../../../services/summary';
import {
  buildMineruMarkdownDocument,
  resolveSummaryOutputLanguage,
  SUMMARY_PROMPT_VERSION,
} from '../../../services/summarySource';
import {
  isPaperTaskRunning,
} from '../paperTaskState';
import type {
  PaperSummary,
  WorkspaceItem,
} from '../../../types/reader';
import { getPdfSourceSignature } from '../../pdf/pdfDocumentSource';
import {
  LibraryPreviewSyncPayload,
} from '../documentReaderShared';
import {
  getModelRuntimeConfig,
} from '../readerShared';
import {
  writePreviewSummaryCache,
} from '../readerLibraryPreview';
import {
  loadSavedSummaryCache,
} from '../documentReaderCache';
import {
  buildLegacyPaperSummarySourceKeys,
  buildPaperSummarySourceKey,
  buildSummaryModelKey,
  loadMineruMarkdownDocument,
  resolveMineruMarkdownCandidatePaths,
} from '../documentReaderSummarySource';
import {
  previewSummarySyncField,
  resolveSummaryModelConfigIssue,
  shouldAutoLoadCachedSummary,
  shouldUsePreviewSummaryFallback,
} from '../paperSummaryAutoLoad';



import type { ReaderTabState } from './readerTabContext';
import type { ReaderDocumentApi } from './useReaderDocument';

export function useReaderSummary(state: ReaderTabState, documentApi: ReaderDocumentApi) {
  const { autoSummarySourceKeyRef, cachedSummaryAttemptKeyRef, cachedSummaryRequestIdRef, currentDocument, flatBlocks, lRef, libraryOperation, libraryPreviewSummary, mineruPath, onLibraryPreviewSync, onOpenPreferences, overviewPaper, paperSummary, paperSummaryError, paperSummaryLoading, paperSummarySourceKey, pdfPath, pdfSource, setPaperSummary, setPaperSummaryError, setPaperSummaryLoading, setPaperSummarySourceKey, setStatusMessage, setSummaryCacheLoading, settings, summaryCacheWriter, summaryConfigured, summaryModelPreset, summaryRequestIdRef, updateLibraryOperation, workspaceStage } = state;

  useEffect(() => {
    const ragDocKey = buildReaderRagDocumentKey(currentDocument);
    const meta = {
      itemType: overviewPaper?.itemType ?? null,
      summaryModelPresetId: settings.summaryModelPresetId ?? null,
    };
    const setDocMeta = useLongDocOverviewStore.getState().setDocMeta;
    if (ragDocKey) setDocMeta(ragDocKey, meta);
    if (currentDocument.itemKey && currentDocument.itemKey !== ragDocKey) {
      setDocMeta(currentDocument.itemKey, meta);
    }
  }, [currentDocument, overviewPaper?.itemType, settings.summaryModelPresetId]);
  const { blockReparse, currentJsonName, currentPdfName, getMineruContentSignature, getSummaryBlockInputs, loadCachedPdfDocumentText } = documentApi;

  // 概览内容签名与源键仅在进入概览视图、开启自动概览或正在生成/加载概览时惰性计算，阅读态打开 0 开销。
  const needsSummarySourceKey =
    workspaceStage === 'overview'
    || settings.autoGenerateSummary
    || paperSummaryLoading;

  const resolvePaperSummaryNextSourceKey = useCallback(
    () =>
      buildPaperSummarySourceKey({
        item: currentDocument,
        promptVersion: SUMMARY_PROMPT_VERSION,
        summaryLanguage: resolveSummaryOutputLanguage({
          summaryOutputLanguage: settings.summaryOutputLanguage,
          uiLanguage: settings.uiLanguage,
        }),
        summarySourceMode: settings.summarySourceMode,
        pdfSignature: pdfSource ? getPdfSourceSignature(pdfSource, pdfPath || currentPdfName) : '',
        mineruContentSignature:
          settings.summarySourceMode === 'pdf-text' ? '' : getMineruContentSignature(),
        modelKey: buildSummaryModelKey(summaryModelPreset),
      }),
    [
      currentDocument,
      currentPdfName,
      getMineruContentSignature,
      pdfPath,
      pdfSource,
      settings.summaryOutputLanguage,
      settings.summarySourceMode,
      settings.uiLanguage,
      summaryModelPreset,
    ],
  );

  const paperSummaryNextSourceKey = useMemo(() => {
      if (!needsSummarySourceKey) {
        return '';
      }
      return resolvePaperSummaryNextSourceKey();
    }, [needsSummarySourceKey, resolvePaperSummaryNextSourceKey]);
  const paperSummaryLegacySourceKeys = useMemo(() => {
      return buildLegacyPaperSummarySourceKeys({
        item: currentDocument,
        promptVersion: SUMMARY_PROMPT_VERSION,
        summaryLanguage: resolveSummaryOutputLanguage({
          summaryOutputLanguage: settings.summaryOutputLanguage,
          uiLanguage: settings.uiLanguage,
        }),
        summarySourceMode: settings.summarySourceMode,
        pdfSource,
        pdfPath,
        currentPdfName,
        mineruPath,
        currentJsonName,
        blockCount: flatBlocks.length,
        mineruMarkdownCandidatePaths: currentDocument
          ? resolveMineruMarkdownCandidatePaths({
            item: currentDocument,
            mineruCacheDir: settings.mineruCacheDir,
            mineruPath,
          })
          : [],
      });
    }, [
      currentDocument,
      currentJsonName,
      currentPdfName,
      flatBlocks.length,
      mineruPath,
      pdfSource,
      pdfPath,
      settings.mineruCacheDir,
      settings.summaryOutputLanguage,
      settings.summarySourceMode,
      settings.uiLanguage,
    ]);
  const libraryPreviewSourceKey =
      paperSummarySourceKey ||
      paperSummaryNextSourceKey ||
      `${currentDocument.workspaceId}::preview::${currentJsonName}::${flatBlocks.length}`;
  useEffect(() => {
    if (!currentDocument.workspaceId || !canUseOriginal(currentDocument)) {
      return;
    }

    // 仅同步解析/概览终态，不再跟随点击结构块等高频瞬态 statusMessage 触发跨树同步。
    const terminalStatusMessage =
      libraryOperation?.message
      || paperSummaryError
      || (paperSummary
        ? lRef.current('论文概览已就绪', 'Paper overview ready')
        : flatBlocks.length > 0
          ? lRef.current(`已加载 ${flatBlocks.length} 个结构块`, `Loaded ${flatBlocks.length} structured blocks`)
          : '');

    const previewPayload: LibraryPreviewSyncPayload = {
      item: currentDocument,
      hasBlocks: flatBlocks.length > 0,
      blockCount: flatBlocks.length,
      currentPdfName,
      currentJsonName,
      statusMessage: terminalStatusMessage,
      sourceKey: libraryPreviewSourceKey,
      // 暂无概览时不带 summary 字段，避免用 null 覆盖文库侧已缓存的概览。
      ...previewSummarySyncField(paperSummary),
    };

    if (libraryOperation) {
      previewPayload.loading = paperSummaryLoading || libraryOperation.status === 'running';
      previewPayload.error = libraryOperation.status === 'error' ? libraryOperation.message : '';
      previewPayload.operation = libraryOperation;
    } else if (paperSummaryLoading || paperSummaryError) {
      previewPayload.loading = paperSummaryLoading;
      previewPayload.error = paperSummaryError;
    }

    onLibraryPreviewSync(previewPayload);
  }, [
    currentDocument,
    currentJsonName,
    currentPdfName,
    flatBlocks.length,
    lRef,
    libraryOperation,
    libraryPreviewSourceKey,
    onLibraryPreviewSync,
    paperSummary,
    paperSummaryError,
    paperSummaryLoading,
  ]);
  useEffect(() => () => {
    summaryRequestIdRef.current += 1;
    cachedSummaryRequestIdRef.current += 1;
  }, [summaryRequestIdRef, cachedSummaryRequestIdRef]);

  const saveSummaryCache = useCallback(
      async (item: WorkspaceItem, sourceKey: string, summary: PaperSummary) => {
        await summaryCacheWriter.current(() => writePreviewSummaryCache({
          item,
          mineruCacheDir: settings.mineruCacheDir,
          sourceKey,
          summary,
        }));
      },
      [settings.mineruCacheDir, summaryCacheWriter],
    );
  const tryLoadSavedSummary = useCallback(
      async (item: WorkspaceItem, sourceKey: string, isCurrent: () => boolean) => {
        const result = await loadSavedSummaryCache({
          item,
          mineruCacheDir: settings.mineruCacheDir,
          sourceKey,
          legacySourceKeys: paperSummaryLegacySourceKeys,
          readText: readLocalTextFileIfExists,
        });

        if (result && result.matchedSourceKey !== sourceKey && sourceKey.trim()) {
          await summaryCacheWriter.current(() => writePreviewSummaryCache({
            item,
            mineruCacheDir: settings.mineruCacheDir,
            sourceKey,
            summary: result.summary,
          }), isCurrent).catch(() => undefined);
        }

        return result?.summary ?? null;
      },
      [paperSummaryLegacySourceKeys, settings.mineruCacheDir, summaryCacheWriter],
    );
  const loadMineruMarkdownForSummary = useCallback(async () => {
      // 有手动编辑时用编辑后的结构块重建，缓存 full.md 不包含编辑结果。
      if (blockReparse.editCount > 0) {
        return buildMineruMarkdownDocument(blockReparse.effectiveBlocks, mineruPath);
      }

      return loadMineruMarkdownDocument({
        item: currentDocument,
        flatBlocks: blockReparse.effectiveBlocks,
        mineruPath,
        mineruCacheDir: settings.mineruCacheDir,
        readText: readLocalTextFileIfExists,
        buildFallbackMarkdown: buildMineruMarkdownDocument,
        l: lRef.current,
      });
    }, [
      blockReparse.editCount,
      blockReparse.effectiveBlocks,
      currentDocument,
      lRef,
      mineruPath,
      settings.mineruCacheDir,
    ]);
  const resolveSummaryRequest = useCallback(async () => {
      if (settings.summarySourceMode === 'pdf-text') {
        if (!pdfSource) {
          throw new Error(
            lRef.current(
              '请先加载 PDF，或切换概览来源后再生成概览。',
              'Load a PDF, or switch the overview source before generating an overview.',
            ),
          );
        }

        const documentText = await loadCachedPdfDocumentText();

        if (!documentText.trim()) {
          throw new Error(
            lRef.current(
              '当前 PDF 未提取到可用文本，请尝试切换概览来源或重新加载 PDF。',
              'No usable text was extracted from the current PDF. Try switching the overview source or reloading the PDF.',
            ),
          );
        }

        return {
          blocks: getSummaryBlockInputs(),
          documentText,
        };
      }

      return {
        blocks: getSummaryBlockInputs(),
        documentText: await loadMineruMarkdownForSummary(),
      };
    }, [
      getSummaryBlockInputs,
      lRef,
      loadCachedPdfDocumentText,
      loadMineruMarkdownForSummary,
      pdfSource,
      settings.summarySourceMode,
    ]);
  const handleGeneratePaperSummary = useCallback(
      async (openPreferencesOnMissingKey = true, force = false) => {
        if (paperSummaryLoading || isPaperTaskRunning(libraryOperation, 'overview')) {
          return;
        }

        if (!currentDocument || !canUseOriginal(currentDocument)) {
          setStatusMessage(lRef.current('请先恢复原文处理或切换至主 PDF', 'Resume original processing or switch to the primary PDF first'));
          return;
        }

        const requestId = summaryRequestIdRef.current + 1;
        summaryRequestIdRef.current = requestId;
        // 主动生成会接管被动读缓存，丢弃仍在途的被动结果。
        cachedSummaryRequestIdRef.current += 1;
        setSummaryCacheLoading(false);

        setPaperSummaryLoading(true);
        setPaperSummaryError('');

        try {
          const targetSourceKey = paperSummaryNextSourceKey || resolvePaperSummaryNextSourceKey();
          // 先读本地缓存：命中时不需要模型配置，也不必抽取正文。
          const cachedSummary = shouldReadOverviewCache(targetSourceKey, force)
            ? await tryLoadSavedSummary(currentDocument, targetSourceKey, () => summaryRequestIdRef.current === requestId)
            : null;

          if (summaryRequestIdRef.current !== requestId) {
            return;
          }

          if (cachedSummary) {
            setPaperSummary(cachedSummary);
            setPaperSummarySourceKey(targetSourceKey);
            const successMessage = lRef.current('已从本地缓存恢复论文概览', 'Restored the paper overview from the local cache');
            setStatusMessage(successMessage);
            updateLibraryOperation('overview', 'success', successMessage, 100, 100);
            return;
          }

          const configIssue = resolveSummaryModelConfigIssue(summaryModelPreset);

          if (configIssue || !summaryModelPreset) {
            const configMessages = {
              'base-url': {
                message: lRef.current(
                  '请先在设置中填写概览模型的 OpenAI 兼容 Base URL。',
                  'Configure the overview model OpenAI-compatible Base URL in Settings first.',
                ),
                status: lRef.current('缺少概览接口 Base URL', 'Missing overview Base URL'),
              },
              'api-key': {
                message: lRef.current(
                  '请先在设置中填写概览模型的 API Key。',
                  'Configure the overview model API key in Settings first.',
                ),
                status: lRef.current('缺少概览接口 API Key', 'Missing overview API key'),
              },
              model: {
                message: lRef.current(
                  '请先在设置中填写概览模型名称。',
                  'Configure the overview model name in Settings first.',
                ),
                status: lRef.current('缺少概览模型名称', 'Missing overview model name'),
              },
            } as const;
            const { message, status } = configMessages[configIssue ?? 'base-url'];
            // 不清空已显示的概览：缺配置只说明无法重新生成。
            setPaperSummaryError(message);
            setStatusMessage(status);
            updateLibraryOperation('overview', 'error', message, 100, 100);

            if (openPreferencesOnMissingKey) {
              onOpenPreferences();
            }

            return;
          }

          const lazySummaryBlockInputs =
            settings.summarySourceMode === 'mineru-markdown' ? getSummaryBlockInputs() : [];
          if (settings.summarySourceMode === 'mineru-markdown' && lazySummaryBlockInputs.length === 0) {
            throw new Error(lRef.current('请先加载 MinerU JSON，再基于 MinerU Markdown 生成概览。', 'Load a MinerU JSON file before generating an overview from MinerU Markdown.'));
          }

          const runningMessage = lRef.current('正在生成论文概览…', 'Generating the paper overview...');
          setStatusMessage(runningMessage);
          updateLibraryOperation('overview', 'running', runningMessage, 25, 100);

          const summaryRequest = await resolveSummaryRequest();

          if (summaryRequestIdRef.current !== requestId) {
            return;
          }

          const summary = await summarizeDocumentOpenAICompatible({
            baseUrl: summaryModelPreset.baseUrl,
            apiKey: summaryModelPreset.apiKey.trim(),
            model: summaryModelPreset.model,
            apiMode: summaryModelPreset.apiMode,
            contextWindow: summaryModelPreset.contextWindow,
            maxOutputTokens: summaryModelPreset.maxOutputTokens,
            temperature: getModelRuntimeConfig(settings, 'summary').temperature,
            reasoningEffort: getModelRuntimeConfig(settings, 'summary').reasoningEffort,
            additionalInstructions: settings.summaryAdditionalInstructions || undefined,
            title: currentDocument.title,
            authors: currentDocument.creators || undefined,
            year: currentDocument.year || undefined,
            outputLanguage: resolveSummaryOutputLanguage(settings),
            blocks: summaryRequest.blocks,
            documentText: summaryRequest.documentText,
          });

          if (summaryRequestIdRef.current !== requestId) {
            return;
          }

          setPaperSummary(summary);
          setPaperSummarySourceKey(targetSourceKey);
          await saveSummaryCache(currentDocument, targetSourceKey, summary).catch(
            () => undefined,
          );
          const successMessage = lRef.current('论文概览已生成', 'Paper overview generated');
          setStatusMessage(successMessage);
          updateLibraryOperation('overview', 'success', successMessage, 100, 100);
        } catch (nextError) {
          if (summaryRequestIdRef.current !== requestId) {
            return;
          }

          const message =
            nextError instanceof Error
              ? nextError.message
              : lRef.current('生成论文概览失败', 'Failed to generate the paper overview');
          setPaperSummaryError(message);
          setStatusMessage(lRef.current('论文概览生成失败', 'Failed to generate the paper overview'));
          updateLibraryOperation('overview', 'error', message, 100, 100);
        } finally {
          if (summaryRequestIdRef.current === requestId) {
            setPaperSummaryLoading(false);
          }
        }
      },
      [
        cachedSummaryRequestIdRef,
        currentDocument,
        getSummaryBlockInputs,
        lRef,
        libraryOperation,
        onOpenPreferences,
        paperSummaryNextSourceKey,
        paperSummaryLoading,
        resolvePaperSummaryNextSourceKey,
        resolveSummaryRequest,
        saveSummaryCache,
        setPaperSummary,
        setPaperSummaryError,
        setPaperSummaryLoading,
        setPaperSummarySourceKey,
        setStatusMessage,
        setSummaryCacheLoading,
        settings,
        summaryModelPreset,
        summaryRequestIdRef,
        tryLoadSavedSummary,
        updateLibraryOperation,
      ],
    );
  useEffect(() => {
    if (
      !shouldUsePreviewSummaryFallback({
        currentSummary: paperSummary,
        previewSummary: libraryPreviewSummary,
        loading: paperSummaryLoading,
      }) ||
      !libraryPreviewSummary
    ) {
      return;
    }

    setPaperSummary(libraryPreviewSummary);
  }, [libraryPreviewSummary, paperSummary, paperSummaryLoading, setPaperSummary]);
  useEffect(() => {
    if (
      !currentDocument ||
      !canUseOriginal(currentDocument) ||
      !shouldAutoLoadCachedSummary({
        sourceKey: paperSummaryNextSourceKey,
        currentSourceKey: paperSummarySourceKey,
        attemptedSourceKey: cachedSummaryAttemptKeyRef.current,
        loading: paperSummaryLoading,
        taskRunning: isPaperTaskRunning(libraryOperation, 'overview'),
      })
    ) {
      return;
    }

    const sourceKey = paperSummaryNextSourceKey;
    const generationAtStart = summaryRequestIdRef.current;
    const requestId = cachedSummaryRequestIdRef.current + 1;
    cachedSummaryRequestIdRef.current = requestId;
    cachedSummaryAttemptKeyRef.current = sourceKey;
    setSummaryCacheLoading(true);

    const isCurrent = () => cachedSummaryRequestIdRef.current === requestId &&
      summaryRequestIdRef.current === generationAtStart;
    void tryLoadSavedSummary(currentDocument, sourceKey, isCurrent)
      .then((cachedSummary) => {
        if (
          !cachedSummary ||
          cachedSummaryRequestIdRef.current !== requestId ||
          summaryRequestIdRef.current !== generationAtStart
        ) {
          return;
        }

        setPaperSummary(cachedSummary);
        setPaperSummarySourceKey(sourceKey);
        setPaperSummaryError('');
      })
      .catch(() => undefined)
      .finally(() => {
        if (cachedSummaryRequestIdRef.current === requestId) setSummaryCacheLoading(false);
      });
  }, [
    cachedSummaryAttemptKeyRef,
    cachedSummaryRequestIdRef,
    currentDocument,
    libraryOperation,
    paperSummaryLoading,
    paperSummaryNextSourceKey,
    paperSummarySourceKey,
    setPaperSummary,
    setPaperSummaryError,
    setPaperSummarySourceKey,
    setSummaryCacheLoading,
    summaryRequestIdRef,
    tryLoadSavedSummary,
  ]);
  useEffect(() => {
    if (!currentDocument || !paperSummaryNextSourceKey) {
      return;
    }

    if (
      !canUseOriginal(currentDocument) ||
      !settings.autoGenerateSummary ||
      !summaryConfigured ||
      paperSummaryLoading ||
      paperSummarySourceKey === paperSummaryNextSourceKey
    ) {
      return;
    }

    if (autoSummarySourceKeyRef.current === paperSummaryNextSourceKey) {
      return;
    }

    autoSummarySourceKeyRef.current = paperSummaryNextSourceKey;

    void handleGeneratePaperSummary(false);
  }, [
    autoSummarySourceKeyRef,
    currentDocument,
    handleGeneratePaperSummary,
    paperSummaryLoading,
    paperSummaryNextSourceKey,
    paperSummarySourceKey,
    settings.autoGenerateSummary,
    summaryConfigured,
  ]);

  return { handleGeneratePaperSummary, libraryPreviewSourceKey, loadMineruMarkdownForSummary, paperSummaryLegacySourceKeys, paperSummaryNextSourceKey, resolveSummaryRequest, saveSummaryCache, tryLoadSavedSummary };
}

export type ReaderSummaryApi = ReturnType<typeof useReaderSummary>;
