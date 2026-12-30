import { readParagraphTranslationStatus, type ParagraphTranslationLookup } from '../literature/paragraphTranslationStatus';
import {
  useCallback,
  useMemo,
  useState,
} from 'react';

import {
  finishMineruCacheReparse,
  prepareMineruCacheDir,
  prepareMineruReparse,
  selectDirectory,
  selectLocalPdfSource,
  selectSaveFilePath,
  writeLocalTextFile,
} from '../../services/desktop';
import {
  listOpenAICompatibleModels,
  testOpenAICompatibleChat,
} from '../../services/llm';
import {
  translateBlocksMicrosoftFree,
  translateBlocksOpenAICompatible,
  translateTextMicrosoftFree,
  translateTextOpenAICompatible,
} from '../../services/translation';
import type {
  OpenAICompatibleModelListResult,
  OpenAICompatibleTestResult,
  PositionedMineruBlock,
  QaModelPreset,
  TranslationMap,
  WorkspaceItem,
} from '../../types/reader';
import type {
  LiteraturePaper,
  LiteraturePaperTaskState,
} from '../../types/library';
import { getFileNameFromPath, truncateMiddle } from '../../utils/text';
import {
  isChineseDominant,
  isChineseLanguage,
  isChineseText,
} from '../../utils/languageDetect';
import { buildMineruCachePaths } from '../../utils/mineruCache';
import {
  createNativeLibraryWorkspaceItem,
  createStandaloneItem,
  clampBatchConcurrency,
  getModelRuntimeConfig,
  EMPTY_LIBRARY_PREVIEW_STATE,
  type BatchProgressState,
} from './readerShared';
import { emitNativePaperUpdated, NATIVE_PAPER_UPDATED_EVENT, type NativePaperUpdatedEventDetail } from '../literature/libraryEvents';
import { updateLibraryPaper } from '../../services/library';
import { buildCitationKey, papersToBibtex, paperToBibtexEntry } from '../../utils/bibtex';
import { isPaperPipelineBusy } from './paperTaskState';
import {
  writeLibraryTranslationCache,
} from './readerLibraryPreview';
import {
  buildMineruCacheWritePayload,
  getMissingMineruCredentialMessage,
  PARSE_ENGINE_LABEL,
  runDocumentParseWithFallback,
} from './mineruOcrFallback';
import {
  mergeReaderTranslations,
  sanitizeTranslationErrorMessage,
  translateBlocksBestEffort,
} from './readerTranslation';
import {
  buildBlockTranslationInputs,
  buildTranslationSourceHashes,
  reconcileTranslations,
  withCurrentSourceHashes,
} from './translationSource';
import {
  createTranslationCacheIdentity,
  hasTranslationCacheClearedMarker,
  subscribeTranslationCacheChanges,
  readTranslationCache,
} from './readerTranslationCache';
import { scheduleLibraryItemRagIndexing as scheduleSharedLibraryItemRagIndexing } from './libraryRagIndexing';
import { probePdfForMineruParse } from './pdfHealthProbe';
import { assessMineruParseQuality } from './parseQuality';
import type { UseReaderLibraryActionsOptions } from './readerLibraryActionTypes';
import {
  acquireMineruPaperLock,
  releaseMineruPaperLock,
  useReaderLibraryBatchActions,
  type BatchActionTriggerOptions,
} from './useReaderLibraryBatchActions';

export interface UseReaderLibraryActionsResult {
  batchMineruPaused: boolean;
  batchMineruProgress: BatchProgressState;
  batchMineruRunning: boolean;
  batchSummaryPaused: boolean;
  batchSummaryProgress: BatchProgressState;
  batchSummaryRunning: boolean;
  handleBatchGenerateSummaries: (options?: BatchActionTriggerOptions) => Promise<void>;
  handleBatchMineruParse: (options?: BatchActionTriggerOptions) => Promise<void>;
  handleCancelBatchMineru: () => void;
  handleCancelBatchSummary: () => void;
  handleNativeLibraryGenerateSummary: (paper: LiteraturePaper) => void;
  handleNativeLibraryMineruParse: (paper: LiteraturePaper) => void;
  lookupParagraphTranslation: ParagraphTranslationLookup;
  handleNativeLibraryTranslate: (paper: LiteraturePaper) => void;
  handleNativeLibraryTranslatePaperTitle: (paper: LiteraturePaper) => Promise<string | null>;
  /** P1：批量翻译多选文献的标题并直接落库到 titleZh。 */
  handleBatchTranslatePaperTitles: (papers: LiteraturePaper[]) => Promise<void>;
  batchTitleTranslationRunning: boolean;
  /** P2：批量导出 Bib。mode=merged 合并为单个 .bib；mode=separate 每篇一个 .bib 文件。 */
  handleBatchExportBib: (papers: LiteraturePaper[], mode: 'merged' | 'separate') => Promise<void>;
  batchBibExportRunning: boolean;
  handleOpenNativeLibraryPaper: (paper: LiteraturePaper) => void;
  handleOpenStandalonePdf: () => Promise<void>;
  handleSelectMineruCacheDir: () => Promise<void>;
  handleSelectRemotePdfDownloadDir: () => Promise<void>;
  handleListLlmModels: (preset: QaModelPreset) => Promise<OpenAICompatibleModelListResult>;
  handleTestLlmConnection: (preset?: QaModelPreset) => Promise<OpenAICompatibleTestResult>;
  handleToggleBatchMineruPause: () => void;
  handleToggleBatchSummaryPause: () => void;
  handleWindowClose: () => void;
  handleWindowMinimize: () => void;
  handleWindowToggleMaximize: () => void;
  handleWorkspaceItemResolved: (resolvedItem: WorkspaceItem) => void;
  nativePaperActionStates: Record<string, LiteraturePaperTaskState | null | undefined>;
}

export function useReaderLibraryActions({
  allKnownItems,
  appWindow,
  configHydrated,
  createPaperTaskState,
  embeddingApiKey,
  findExistingMineruJson,
  generateLibraryPreview,
  itemParseStatusMap,
  l,
  libraryPreviewStates,
  librarySettings,
  libraryTranslationSnapshots,
  loadLibraryPreviewBlocks,
  mineruApiToken,
  onBatchFeedbackAlreadyToasted,
  settings,
  setError,
  setLibraryPreviewStates,
  setLibraryTranslationSnapshots,
  setNativeLibraryItems,
  setPreferencesOpen,
  setPreferredPreferencesSection,
  setSelectedLibraryItemId,
  setStandaloneItems,
  setStatusMessage,
  standaloneItems,
  summaryConfigured,
  syncLibraryParsedState,
  translationModelPreset,
  updateLibraryPreviewOperation,
  updateSetting,
  saveLibraryMineruParseCache,
  openTab,
}: UseReaderLibraryActionsOptions & {
  standaloneItems?: WorkspaceItem[];
  onBatchFeedbackAlreadyToasted?: (message: string) => void;
}): UseReaderLibraryActionsResult {
  const nativePaperActionStates = useMemo(() => {
    const nextStates: Record<string, LiteraturePaperTaskState | null | undefined> = {};

    for (const [workspaceId, previewState] of Object.entries(libraryPreviewStates)) {
      if (!workspaceId.startsWith('native-library:')) {
        continue;
      }

      const paperId = workspaceId.slice('native-library:'.length);

      if (paperId) {
        nextStates[paperId] = previewState.operation ?? null;
      }
    }

    return nextStates;
  }, [libraryPreviewStates]);

  const handleWorkspaceItemResolved = useCallback((resolvedItem: WorkspaceItem) => {
    const mergeItem = (item: WorkspaceItem) =>
      item.workspaceId === resolvedItem.workspaceId
        ? {
            ...item,
            ...resolvedItem,
            localPdfPath: resolvedItem.localPdfPath ?? item.localPdfPath,
          }
        : item;

    setStandaloneItems((current) => current.map(mergeItem));
    setNativeLibraryItems((current) => current.map(mergeItem));
    setLibraryPreviewStates((current) => {
      const existingState = current[resolvedItem.workspaceId];

      if (!existingState || !resolvedItem.localPdfPath) {
        return current;
      }

      const nextPdfName = getFileNameFromPath(resolvedItem.localPdfPath);

      if (existingState.currentPdfName === nextPdfName) {
        return current;
      }

      return {
        ...current,
        [resolvedItem.workspaceId]: {
          ...existingState,
          currentPdfName: nextPdfName,
        },
      };
    });
  }, [setLibraryPreviewStates, setNativeLibraryItems, setStandaloneItems]);

  // 文库页翻译与阅读器共用同一缓存身份，避免两个写入方落到不同文件而丢块。
  const libraryTranslationCacheIdentity = useMemo(
    () => createTranslationCacheIdentity(
      translationModelPreset?.baseUrl,
      translationModelPreset?.model,
      settings.translationSourceLanguage,
    ),
    [settings.translationSourceLanguage, translationModelPreset],
  );

  const saveLibraryTranslationCache = useCallback(
    async (
      item: WorkspaceItem,
      translations: TranslationMap,
      sourceHashes: Record<string, string>,
    ) =>
      writeLibraryTranslationCache({
        item,
        mineruCacheDir: settings.mineruCacheDir,
        sourceLanguage: settings.translationSourceLanguage,
        targetLanguage: settings.translationTargetLanguage,
        translations,
        sourceHashes,
        identity: libraryTranslationCacheIdentity,
      }),
    [
      libraryTranslationCacheIdentity,
      settings.mineruCacheDir,
      settings.translationSourceLanguage,
      settings.translationTargetLanguage,
    ],
  );

  const readExistingLibraryTranslations = useCallback(
    async (item: WorkspaceItem) =>
      readTranslationCache({
        item,
        mineruCacheDir: settings.mineruCacheDir,
        targetLanguage: settings.translationTargetLanguage,
        identity: libraryTranslationCacheIdentity,
      }),
    [
      libraryTranslationCacheIdentity,
      settings.mineruCacheDir,
      settings.translationTargetLanguage,
    ],
  );

  const lookupParagraphTranslation = useCallback<ParagraphTranslationLookup>(
    (paper) => readParagraphTranslationStatus(
      paper, librarySettings?.storageDir, settings.translationTargetLanguage,
      readExistingLibraryTranslations, loadLibraryPreviewBlocks,
    ),
    [librarySettings?.storageDir, settings.translationTargetLanguage, readExistingLibraryTranslations, loadLibraryPreviewBlocks],
  );

  // MinerU 解析成功后，复用共享调度器将文献的 markdown 源后台纳入本地 RAG 知识库，
  // 统一校验 ragAutoIndexAfterParse / canUseOriginal / ragEnabled，并支持 deliveredByPath。
  const scheduleLibraryItemRagIndexing = useCallback(
    (
      item: WorkspaceItem,
      parsedState: { blocks: PositionedMineruBlock[] },
      mineruPath: string,
      artifacts?: {
        contentJsonPath?: string | null;
        middleJsonPath?: string | null;
        markdownText?: string | null;
        markdownPath?: string | null;
      },
    ) => {
      void scheduleSharedLibraryItemRagIndexing({
        item,
        settings,
        embeddingApiKey,
        blocks: parsedState.blocks,
        mineruPath,
        contentJsonPath: artifacts?.contentJsonPath,
        middleJsonPath: artifacts?.middleJsonPath,
        markdownText: artifacts?.markdownText,
        markdownPath: artifacts?.markdownPath,
        l,
        onIndexed: (indexedItem) => {
          setStatusMessage(
            l(
              `已纳入本地知识库索引：${indexedItem.title}`,
              `Indexed into the local knowledge base: ${indexedItem.title}`,
            ),
          );
        },
        onError: (indexError) => {
          console.warn('Failed to index parsed paper into local RAG', indexError);
        },
      });
    },
    [embeddingApiKey, l, setStatusMessage, settings],
  );

  const runLibraryItemMineruParse = useCallback(
    async (item: WorkspaceItem, options?: { force?: boolean }) => {
      const force = options?.force === true;
      const pdfPath = item.localPdfPath?.trim() ?? '';
      const providerLabel = PARSE_ENGINE_LABEL;

      if (!pdfPath) {
        const message = l('这篇文献缺少可解析的 PDF 文件', 'This paper has no PDF file to parse');
        setError(message);
        setStatusMessage(message);
        updateLibraryPreviewOperation(
          item,
          createPaperTaskState('mineru', 'error', message, 100, 100),
          {
            loading: false,
            error: message,
            statusMessage: message,
          },
        );
        return;
      }

      if (!acquireMineruPaperLock(item.itemKey)) {
        setStatusMessage(
          l(
            '该文献正在执行 MinerU 解析，请等待当前解析完成。',
            'MinerU parsing is already running for this paper. Wait for it to finish.',
          ),
        );
        return;
      }

      setError('');
      setLibraryPreviewStates((current) => ({
        ...current,
        [item.workspaceId]: {
          ...(current[item.workspaceId] ?? EMPTY_LIBRARY_PREVIEW_STATE),
          loading: true,
          error: '',
          operation: createPaperTaskState(
            'mineru',
            'running',
            l(
              `正在执行 ${providerLabel} 解析...`,
              `Running ${providerLabel} parsing...`,
            ),
            10,
            100,
          ),
          currentPdfName: getFileNameFromPath(pdfPath),
          statusMessage: l(
            `正在执行 ${providerLabel} 解析...`,
            `Running ${providerLabel} parsing...`,
          ),
        },
      }));
      setStatusMessage(l(`正在解析：${item.title}`, `Parsing: ${item.title}`));

      const cachePaths = settings.mineruCacheDir.trim()
        ? buildMineruCachePaths(settings.mineruCacheDir.trim(), item)
        : null;
      let reparsePrepared = false;

      try {
        // force 时跳过「复用已有结果」分支，走完整的重新识别流程。
        const existingParse = force ? null : await findExistingMineruJson(item);

        if (existingParse) {
          const parsedState = syncLibraryParsedState(
            item,
            existingParse.jsonText,
            existingParse.path,
            l('已复用已有的 MinerU 结果', 'Reused the existing MinerU result'),
          );
          updateLibraryPreviewOperation(
            item,
            createPaperTaskState(
              'mineru',
              'success',
              l('已复用已有的 MinerU 解析结果', 'Reused the existing MinerU parse result'),
              parsedState.blocks.length,
              parsedState.blocks.length || null,
            ),
            {
              loading: false,
              error: '',
            },
          );
          window.dispatchEvent(
            new CustomEvent('paperquay:native-mineru-status-updated', {
              detail: {
                paperId: item.itemKey,
                mineruParsed: true,
              },
            }),
          );
          setStatusMessage(l('已复用已有的 MinerU 解析结果', 'Reused the existing MinerU parse result'));
          scheduleLibraryItemRagIndexing(item, parsedState, existingParse.path);
          return;
        }

        const missingCredential = getMissingMineruCredentialMessage(
          mineruApiToken,
          settings.mineruApiBaseUrl,
        );

        if (missingCredential) {
          setPreferredPreferencesSection('mineru');
          setPreferencesOpen(true);
          throw new Error(missingCredential);
        }

        // 重新识别前先隔离旧产物：译文按 blockId 索引，顺序变化后会静默错配。
        if (force && cachePaths) {
          await prepareMineruReparse(cachePaths.directory);
          reparsePrepared = true;
        }

        updateLibraryPreviewOperation(
          item,
          createPaperTaskState(
            'mineru',
            'running',
            l(
              `已提交 ${providerLabel} 云端任务，正在等待解析结果...`,
              `Submitted the ${providerLabel} cloud task. Waiting for the parse result...`,
            ),
            35,
            100,
          ),
          {
            loading: true,
            error: '',
            statusMessage: l(
              `已提交 ${providerLabel} 云端任务，正在等待解析结果...`,
              `Submitted the ${providerLabel} cloud task. Waiting for the parse result...`,
            ),
          },
        );

        const parseResult = await runDocumentParseWithFallback({
          documentKey: item.workspaceId,
          reparse: force,
          pdfPath,
          extractDir: cachePaths?.directory,
          mineruApiToken,
          mineruApiBaseUrl: settings.mineruApiBaseUrl,
          modelVersion: settings.mineruModelVersion,
          language: settings.mineruLanguage,
          ocrMode: settings.mineruOcrMode,
          detectHealthProbe: () => probePdfForMineruParse(pdfPath),
          onAutoOcrSelected: () => {
            const message = l(
              '检测到 PDF 文本层质量异常，已自动启用 OCR 识别。',
              'The PDF text layer looks unreliable, so OCR is enabled for this parse.',
            );
            updateLibraryPreviewOperation(
              item,
              createPaperTaskState('mineru', 'running', message, 25, 100),
              { loading: true, error: '', statusMessage: message },
            );
          },
          timeoutSecs: 900,
          pollIntervalSecs: 5,
        }, () => {
          updateLibraryPreviewOperation(
            item,
            createPaperTaskState(
              'mineru',
              'running',
              l('普通解析没有得到可用结构，正在切换 OCR 模式重试...', 'No usable structure was returned. Retrying with OCR mode...'),
              55,
              100,
            ),
            {
              loading: true,
              error: '',
              statusMessage: l('正在切换 OCR 模式重试...', 'Retrying with OCR mode...'),
            },
          );
        });
        const { result, jsonText } = parseResult;

        if (!jsonText?.trim()) {
          throw new Error(
            l(
              `${providerLabel} 未返回可用的 JSON 结果`,
              `${providerLabel} did not return a usable JSON result`,
            ),
          );
        }

        // 主线程仅解析一次 JSON：复用 parsedState.pages 计算质量摘要，避免对大文档重复 JSON.parse。
        const initialJsonPath =
          result.contentJsonPath ||
          result.middleJsonPath ||
          parseResult.resolvedJsonPath ||
          (cachePaths
            ? result.contentJsonText?.trim()
              ? cachePaths.contentJsonPath
              : cachePaths.middleJsonPath
            : 'content_list_v2.json');
        const parsedState = syncLibraryParsedState(
          item,
          jsonText,
          initialJsonPath,
          l(`已完成 ${providerLabel} 解析`, `${providerLabel} parsing finished`),
        );
        const qualitySummary = assessMineruParseQuality(parsedState.pages);
        const cacheWritePayload = buildMineruCacheWritePayload(result, cachePaths?.directory);
        const savedPaths = await saveLibraryMineruParseCache({
          item,
          pdfPath,
          sourceKind: 'cloud',
          contentJsonText: cacheWritePayload.contentJsonText,
          middleJsonText: cacheWritePayload.middleJsonText,
          markdownText: cacheWritePayload.markdownText,
          batchId: result.batchId,
          dataId: result.dataId,
          fileName: result.fileName,
          zipEntries: result.zipEntries,
          modelVersion: parseResult.modelVersion,
          language: parseResult.resolvedLanguage,
          usedOcr: parseResult.usedOcr,
          mineruBackend: result.mineruBackend,
          mineruOcrEnable: result.mineruOcrEnable,
          mineruVersion: result.mineruVersion,
          qualitySummary,
        }).catch(() => null);
        const resolvedJsonPath =
          result.contentJsonPath ||
          result.middleJsonPath ||
          parseResult.resolvedJsonPath ||
          (savedPaths
            ? result.contentJsonText?.trim()
              ? savedPaths.contentJsonPath
              : savedPaths.middleJsonPath
            : 'content_list_v2.json');
        const completionStatus = savedPaths
          ? l(
              `已完成 ${providerLabel} 解析并写入缓存：${savedPaths.directory}`,
              `${providerLabel} parsing finished and was cached in: ${savedPaths.directory}`,
            )
          : l(`已完成 ${providerLabel} 解析`, `${providerLabel} parsing finished`);

        scheduleLibraryItemRagIndexing(item, parsedState, resolvedJsonPath, {
          contentJsonPath: result.contentJsonPath,
          middleJsonPath: result.middleJsonPath,
          markdownText: result.markdownText,
          markdownPath: result.markdownPath,
        });
        updateLibraryPreviewOperation(
          item,
          createPaperTaskState(
            'mineru',
            'success',
            l(`${providerLabel} 解析已完成`, `${providerLabel} parsing finished`),
            parsedState.blocks.length,
            parsedState.blocks.length || null,
          ),
          {
            loading: false,
            error: '',
            currentJsonName: getFileNameFromPath(resolvedJsonPath),
            statusMessage: completionStatus,
          },
        );
        window.dispatchEvent(
          new CustomEvent('paperquay:native-mineru-status-updated', {
            detail: {
              paperId: item.itemKey,
              mineruParsed: true,
            },
          }),
        );
        setStatusMessage(l(`${providerLabel} 解析已完成`, `${providerLabel} parsing finished`));

        // 重新识别成功：备份代已完成使命，可以清理。
        if (reparsePrepared && cachePaths) {
          await finishMineruCacheReparse(cachePaths.directory, true).catch(() => undefined);
          reparsePrepared = false;
        }
      } catch (nextError) {
        if (reparsePrepared && cachePaths) {
          await finishMineruCacheReparse(cachePaths.directory, false).catch(() => undefined);
          reparsePrepared = false;
        }
        const message =
          nextError instanceof Error
            ? nextError.message
            : l('MinerU 解析失败', 'MinerU parsing failed');
        setError(message);
        setStatusMessage(message);
        setLibraryPreviewStates((current) => ({
          ...current,
          [item.workspaceId]: {
            ...(current[item.workspaceId] ?? EMPTY_LIBRARY_PREVIEW_STATE),
            loading: false,
            error: message,
            operation: createPaperTaskState('mineru', 'error', message, 100, 100),
            statusMessage: message,
          },
        }));
      } finally {
        releaseMineruPaperLock(item.itemKey);
      }
    },
    [
      createPaperTaskState,
      findExistingMineruJson,
      l,
      mineruApiToken,
      saveLibraryMineruParseCache,
      scheduleLibraryItemRagIndexing,
      setError,
      setLibraryPreviewStates,
      setPreferencesOpen,
      setPreferredPreferencesSection,
      setStatusMessage,
      settings.mineruCacheDir,
      settings.mineruApiBaseUrl,
      settings.mineruLanguage,
      settings.mineruModelVersion,
      settings.mineruOcrMode,
      syncLibraryParsedState,
      updateLibraryPreviewOperation,
    ],
  );

  const runLibraryItemTranslation = useCallback(
    async (item: WorkspaceItem) => {
      // 注意：翻译模型检查放在中文跳过判定之后——中文文献无需翻译，
      // 未配置模型的用户点翻译时不应被弹设置页。
      setError('');
      setLibraryPreviewStates((current) => ({
        ...current,
        [item.workspaceId]: {
          ...(current[item.workspaceId] ?? EMPTY_LIBRARY_PREVIEW_STATE),
          loading: true,
          error: '',
          operation: createPaperTaskState(
            'translation',
            'running',
            l('正在准备全文翻译...', 'Preparing full-document translation...'),
            0,
            null,
          ),
          statusMessage: l('正在准备全文翻译...', 'Preparing full-document translation...'),
        },
      }));
      setStatusMessage(l(`正在准备翻译：${item.title}`, `Preparing translation: ${item.title}`));

      const controller = new AbortController();
      const { signal } = controller;
      const unsubscribe = subscribeTranslationCacheChanges((changed, language, cleared) => {
        if (cleared && changed.workspaceId === item.workspaceId &&
            (changed.sourceRevision ?? 0) === (item.sourceRevision ?? 0) &&
            language === settings.translationTargetLanguage) controller.abort();
      });
      const onPaperUpdated = (event: Event) => {
        const paper = (event as CustomEvent<NativePaperUpdatedEventDetail>).detail?.paper;
        if (paper?.id === item.itemKey && (paper.sourceRevision ?? 0) !== (item.sourceRevision ?? 0)) {
          controller.abort();
        }
      };
      window.addEventListener(NATIVE_PAPER_UPDATED_EVENT, onPaperUpdated);
      try {
        const previewContext = await loadLibraryPreviewBlocks(item);
        if (signal.aborted) return;
        const blocksToTranslate = buildBlockTranslationInputs(previewContext.blocks);
        const blocksToTranslateHashes = buildTranslationSourceHashes(blocksToTranslate);
        const knownBlockIds = new Set(blocksToTranslate.map((block) => block.blockId));

        if (blocksToTranslate.length === 0) {
          throw new Error(
            l(
              '当前没有可翻译的结构化文本，请先执行 MinerU 解析。',
              'There is no structured text to translate. Run MinerU parsing first.',
            ),
          );
        }

        // 中文文献不需要翻译：正文以中文为主体且目标语言同为中文时直接跳过，
        // 避免对中文论文浪费整篇翻译调用。
        const combinedSourceText = blocksToTranslate
          .map((block) => block.text)
          .join('\n')
          .slice(0, 20_000);

        if (
          isChineseDominant(combinedSourceText) &&
          isChineseLanguage(settings.translationTargetLanguage)
        ) {
          const skipMessage = l(
            '检测到该文献为中文，目标语言同为中文，无需翻译。如需翻译，请在设置中将目标语言改为其他语言。',
            'This paper appears to be written in Chinese and the target language is also Chinese; translation skipped. To translate anyway, change the target language in Settings.',
          );

          setLibraryPreviewStates((current) => ({
            ...current,
            [item.workspaceId]: {
              ...(current[item.workspaceId] ?? EMPTY_LIBRARY_PREVIEW_STATE),
              loading: false,
              error: '',
              operation: createPaperTaskState(
                'translation',
                'success',
                skipMessage,
                blocksToTranslate.length,
                blocksToTranslate.length,
              ),
              hasBlocks: previewContext.blocks.length > 0,
              blockCount: previewContext.blocks.length,
              currentPdfName: previewContext.currentPdfName,
              currentJsonName: previewContext.currentJsonName,
              statusMessage: skipMessage,
            },
          }));
          setStatusMessage(skipMessage);
          return;
        }

        const useMicrosoftFree = settings.translationProvider === 'microsoft-free';

        if (!useMicrosoftFree && (!translationModelPreset?.apiKey.trim() || !translationModelPreset.baseUrl.trim())) {
          setPreferredPreferencesSection('models');
          setPreferencesOpen(true);
          const message = l('请先配置可用的翻译模型', 'Configure an available translation model first');
          setError(message);
          setStatusMessage(message);
          updateLibraryPreviewOperation(
            item,
            createPaperTaskState('translation', 'error', message, 100, 100),
            {
              loading: false,
              error: message,
              statusMessage: message,
            },
          );
          return;
        }

        updateLibraryPreviewOperation(
          item,
          createPaperTaskState(
            'translation',
            'running',
            l(
              `正在翻译 ${blocksToTranslate.length} 个结构块`,
              `Translating ${blocksToTranslate.length} structured blocks`,
            ),
            0,
            blocksToTranslate.length,
          ),
          {
            loading: true,
            error: '',
            hasBlocks: previewContext.blocks.length > 0,
            blockCount: previewContext.blocks.length,
            currentPdfName: previewContext.currentPdfName,
            currentJsonName: previewContext.currentJsonName,
            statusMessage: l(
              `正在翻译 ${blocksToTranslate.length} 个结构块`,
              `Translating ${blocksToTranslate.length} structured blocks`,
            ),
          },
        );

        const batchSize = Math.max(1, settings.translationBatchSize);
        const concurrency = Math.max(1, settings.translationConcurrency);
        const cleared = hasTranslationCacheClearedMarker(item, settings.translationTargetLanguage);
        const cachedTranslationResult = cleared ? null : await readExistingLibraryTranslations(item).catch(() => null);
        if (signal.aborted) return;
        const currentSnapshot = libraryTranslationSnapshots[item.workspaceId] ?? null;
        const reconciledCached = cachedTranslationResult
          ? reconcileTranslations({
              translations: cachedTranslationResult.translations,
              storedHashes: cachedTranslationResult.sourceHashes,
              currentHashes: blocksToTranslateHashes,
              knownBlockIds,
            })
          : { translations: {}, sourceHashes: {} };
        const reconciledSnapshot = !cleared && currentSnapshot?.targetLanguage === settings.translationTargetLanguage
          ? reconcileTranslations({
              translations: currentSnapshot.translations,
              storedHashes: currentSnapshot.sourceHashes,
              currentHashes: blocksToTranslateHashes,
              knownBlockIds,
            })
          : { translations: {}, sourceHashes: {} };
        const resumedTranslations = mergeReaderTranslations(
          reconciledCached.translations,
          reconciledSnapshot.translations,
        );
        const resumedCount = Object.keys(resumedTranslations).length;

        if (resumedCount > 0) {
          setLibraryTranslationSnapshots((current) => ({
            ...current,
            [item.workspaceId]: {
              targetLanguage: settings.translationTargetLanguage,
              translations: resumedTranslations,
              sourceHashes: withCurrentSourceHashes(
                resumedTranslations,
                blocksToTranslateHashes,
              ),
              updatedAt: Date.now(),
            },
          }));
        }

        const result = await translateBlocksBestEffort({
          apiKey: translationModelPreset?.apiKey.trim() ?? '',
          apiMode: translationModelPreset?.apiMode,
          baseUrl: translationModelPreset?.baseUrl ?? '',
          batchSize,
          blocks: blocksToTranslate,
          concurrency,
          existingTranslations: resumedTranslations,
          signal,
          model: translationModelPreset?.model ?? '',
          onProgress: async (progress) => {
            if (signal.aborted) return;
            setLibraryTranslationSnapshots((current) => ({
              ...current,
              [item.workspaceId]: {
                targetLanguage: settings.translationTargetLanguage,
                translations: progress.translations,
                sourceHashes: withCurrentSourceHashes(
                  progress.translations,
                  blocksToTranslateHashes,
                ),
                updatedAt: Date.now(),
              },
            }));

            if (Object.keys(progress.translations).length > 0) {
              try {
                await saveLibraryTranslationCache(
                  item,
                  progress.translations,
                  withCurrentSourceHashes(progress.translations, blocksToTranslateHashes),
                );
              } catch (cacheError) {
                console.warn('Failed to save library translation cache', cacheError);
              }
            }

            if (signal.aborted) return;
            const progressMessage = l(
              `正在翻译 ${progress.translatedCount}/${progress.totalBlocks} 个块`,
              `Translating ${progress.translatedCount}/${progress.totalBlocks} blocks`,
            );

            setStatusMessage(progressMessage);
            updateLibraryPreviewOperation(
              item,
              createPaperTaskState(
                'translation',
                'running',
                progressMessage,
                progress.translatedCount,
                progress.totalBlocks,
              ),
              {
                loading: true,
                error: '',
                statusMessage: progressMessage,
              },
            );
          },
          maxOutputTokens: translationModelPreset?.maxOutputTokens,
          reasoningEffort: getModelRuntimeConfig(settings, 'translation').reasoningEffort,
          requestsPerMinute: settings.translationRequestsPerMinute,
          sourceLanguage: settings.translationSourceLanguage,
          targetLanguage: settings.translationTargetLanguage,
          temperature: getModelRuntimeConfig(settings, 'translation').temperature,
          paperTitle: item.title || undefined,
          glossary: settings.translationGlossary || undefined,
          styleRules: settings.translationStyleRules || undefined,
          translateBatch: useMicrosoftFree
            ? (options) =>
                translateBlocksMicrosoftFree({
                  sourceLanguage: options.sourceLanguage,
                  targetLanguage: options.targetLanguage,
                  blocks: options.blocks,
                  signal: options.signal,
                })
            : translateBlocksOpenAICompatible,
        });
        if (signal.aborted) return;
        const translations = result.translations;

        setLibraryTranslationSnapshots((current) => ({
          ...current,
          [item.workspaceId]: {
            targetLanguage: settings.translationTargetLanguage,
            translations,
            sourceHashes: withCurrentSourceHashes(translations, blocksToTranslateHashes),
            updatedAt: Date.now(),
          },
        }));

        let cacheStatusSuffix = '';

        try {
          const savedCachePath = await saveLibraryTranslationCache(
            item,
            translations,
            withCurrentSourceHashes(translations, blocksToTranslateHashes),
          );

          if (!savedCachePath) {
            cacheStatusSuffix = l('，仅保存在当前会话', ', kept in the current session only');
          }
        } catch (cacheError) {
          cacheStatusSuffix = l(
            '，缓存写入失败，已保存在当前会话',
            ', cache write failed and the result is kept in the current session',
          );
          console.warn('Failed to save library translation cache', cacheError);
        }

        if (signal.aborted) return;
        const translatedCount = Object.keys(translations).length;
        const failedCount = result.failedBlocks.length;
        const translationFinishedMessage =
          failedCount > 0
            ? l(
                `全文翻译已部分完成，已保存 ${translatedCount} 段译文，剩余 ${failedCount} 段可稍后重试${cacheStatusSuffix}`,
                `Full translation partially completed. Saved ${translatedCount} translated blocks, with ${failedCount} remaining for retry${cacheStatusSuffix}`,
              )
            : l(
                `全文翻译完成，已生成 ${translatedCount} 段译文${cacheStatusSuffix}`,
                `Full translation complete. Generated ${translatedCount} translated blocks${cacheStatusSuffix}`,
              );

        setLibraryPreviewStates((current) => ({
          ...current,
          [item.workspaceId]: {
            ...(current[item.workspaceId] ?? EMPTY_LIBRARY_PREVIEW_STATE),
            loading: false,
            error:
              failedCount > 0
                ? sanitizeTranslationErrorMessage(
                    result.failureMessages[0],
                    l,
                    'document',
                  )
                : '',
            operation: createPaperTaskState(
              'translation',
              failedCount > 0 ? 'error' : 'success',
              translationFinishedMessage,
              translatedCount,
              blocksToTranslate.length,
            ),
            hasBlocks: previewContext.blocks.length > 0,
            blockCount: previewContext.blocks.length,
            currentPdfName: previewContext.currentPdfName,
            currentJsonName: previewContext.currentJsonName,
            statusMessage: translationFinishedMessage,
          },
        }));
        setStatusMessage(translationFinishedMessage);
      } catch (nextError) {
        if (signal.aborted) return;
        const message = sanitizeTranslationErrorMessage(nextError, l, 'document');
        setError(message);
        setStatusMessage(message);
        setLibraryPreviewStates((current) => ({
          ...current,
          [item.workspaceId]: {
            ...(current[item.workspaceId] ?? EMPTY_LIBRARY_PREVIEW_STATE),
            loading: false,
            error: message,
            operation: createPaperTaskState('translation', 'error', message, 100, 100),
            statusMessage: message,
          },
        }));
      } finally {
        unsubscribe();
        window.removeEventListener(NATIVE_PAPER_UPDATED_EVENT, onPaperUpdated);
      }
    },
    [
      createPaperTaskState,
      l,
      loadLibraryPreviewBlocks,
      saveLibraryTranslationCache,
      setError,
      setLibraryPreviewStates,
      setLibraryTranslationSnapshots,
      setPreferencesOpen,
      setPreferredPreferencesSection,
      setStatusMessage,
      settings,
      translationModelPreset,
      updateLibraryPreviewOperation,
      libraryTranslationSnapshots,
      readExistingLibraryTranslations,
    ],
  );
  const setBatchError = useCallback(
    (message: string) => {
      if (message.trim()) {
        onBatchFeedbackAlreadyToasted?.(message);
      }
      setError(message);
    },
    [onBatchFeedbackAlreadyToasted, setError],
  );

  const setBatchStatusMessage = useCallback(
    (message: string) => {
      if (message.trim()) {
        onBatchFeedbackAlreadyToasted?.(message);
      }
      setStatusMessage(message);
    },
    [onBatchFeedbackAlreadyToasted, setStatusMessage],
  );

  const {
    batchMineruPaused,
    batchMineruProgress,
    batchMineruRunning,
    batchSummaryPaused,
    batchSummaryProgress,
    batchSummaryRunning,
    handleBatchGenerateSummaries,
    handleBatchMineruParse,
    handleCancelBatchMineru,
    handleCancelBatchSummary,
    handleToggleBatchMineruPause,
    handleToggleBatchSummaryPause,
  } = useReaderLibraryBatchActions({
    allKnownItems,
    configHydrated,
    embeddingApiKey,
    findExistingMineruJson,
    generateLibraryPreview,
    itemParseStatusMap,
    l,
    librarySettings,
    mineruApiToken,
    saveLibraryMineruParseCache,
    setError: setBatchError,
    setPreferencesOpen,
    setPreferredPreferencesSection,
    setStatusMessage: setBatchStatusMessage,
    settings,
    standaloneItems,
    summaryConfigured,
    syncLibraryParsedState,
  });

  const handleOpenStandalonePdf = useCallback(async () => {
    setError('');

    try {
      const source = await selectLocalPdfSource();

      if (!source || source.kind !== 'local-path') {
        setStatusMessage(l('未选择 PDF 文件', 'No PDF file selected'));
        return;
      }

      const standaloneItem = createStandaloneItem(source.path, settings.uiLanguage);

      setStandaloneItems((current) => {
        const existingItems = current.filter(
          (item) => item.workspaceId !== standaloneItem.workspaceId,
        );
        return [standaloneItem, ...existingItems];
      });
      setSelectedLibraryItemId(standaloneItem.workspaceId);
      openTab(standaloneItem.workspaceId, standaloneItem.title);
    } catch (nextError) {
      const message =
        nextError instanceof Error
          ? nextError.message
          : l('打开独立 PDF 失败', 'Failed to open the standalone PDF');
      setError(message);
      setStatusMessage(message);
    }
  }, [l, openTab, setError, setSelectedLibraryItemId, setStandaloneItems, setStatusMessage, settings.uiLanguage]);

  const registerNativeLibraryWorkspace = useCallback(
    (
      paper: LiteraturePaper,
      options?: {
        select?: boolean;
      },
    ) => {
      const workspaceItem = createNativeLibraryWorkspaceItem(paper, librarySettings?.storageDir);

      if (!workspaceItem) {
        const message = l('这篇文献缺少可打开的 PDF 附件', 'This paper has no openable PDF attachment');
        setError(message);
        setStatusMessage(message);
        return;
      }

      setNativeLibraryItems((current) => {
        const existingItems = current.filter((item) => item.workspaceId !== workspaceItem.workspaceId);
        return [workspaceItem, ...existingItems];
      });

      if (options?.select ?? true) {
        setSelectedLibraryItemId(workspaceItem.workspaceId);
      }

      return workspaceItem;
    },
    [l, librarySettings?.storageDir, setError, setNativeLibraryItems, setSelectedLibraryItemId, setStatusMessage],
  );

  const openNativeLibraryWorkspace = useCallback(
    (paper: LiteraturePaper) => {
      const workspaceItem = registerNativeLibraryWorkspace(paper);

      if (!workspaceItem) {
        return;
      }

      const tabId = openTab(workspaceItem.workspaceId, workspaceItem.title);

      return { workspaceItem, tabId };
    },
    [openTab, registerNativeLibraryWorkspace],
  );

  const handleOpenNativeLibraryPaper = useCallback(
    (paper: LiteraturePaper) => {
      openNativeLibraryWorkspace(paper);
    },
    [openNativeLibraryWorkspace],
  );

  const triggerNativeLibraryReaderAction = useCallback(
    (paper: LiteraturePaper): WorkspaceItem | null => {
      const existingOperation = nativePaperActionStates[paper.id] ?? null;

      if (isPaperPipelineBusy(existingOperation)) {
        setStatusMessage(
          l(
            '当前文献已有任务正在执行，请等待本轮处理完成。',
            'A task is already running for this paper. Wait for it to finish first.',
          ),
        );
        return null;
      }

      return registerNativeLibraryWorkspace(paper, { select: false }) ?? null;
    },
    [l, nativePaperActionStates, registerNativeLibraryWorkspace, setStatusMessage],
  );

  const handleNativeLibraryMineruParse = useCallback(
    (paper: LiteraturePaper) => {
      const workspaceItem = triggerNativeLibraryReaderAction(paper);

      if (!workspaceItem) {
        return;
      }

      void runLibraryItemMineruParse(workspaceItem);
    },
    [runLibraryItemMineruParse, triggerNativeLibraryReaderAction],
  );

  const handleNativeLibraryTranslate = useCallback(
    (paper: LiteraturePaper) => {
      const workspaceItem = triggerNativeLibraryReaderAction(paper);

      if (!workspaceItem) {
        return;
      }

      void runLibraryItemTranslation(workspaceItem);
    },
    [runLibraryItemTranslation, triggerNativeLibraryReaderAction],
  );

  const handleNativeLibraryGenerateSummary = useCallback(
    (paper: LiteraturePaper) => {
      const workspaceItem = triggerNativeLibraryReaderAction(paper);

      if (!workspaceItem) {
        return;
      }

      void generateLibraryPreview(workspaceItem, true);
    },
    [generateLibraryPreview, triggerNativeLibraryReaderAction],
  );

  const handleNativeLibraryTranslatePaperTitle = useCallback(
    async (paper: LiteraturePaper): Promise<string | null> => {      const sourceTitle = paper.title.trim();

      if (!sourceTitle) {
        return null;
      }

      // 中文标题无需翻译，直接把原标题作为中文标题返回。
      if (isChineseText(sourceTitle)) {
        setStatusMessage(
          l('标题已是中文，无需翻译。', 'The title is already in Chinese; no translation needed.'),
        );
        return sourceTitle;
      }

      const useMicrosoftFree = settings.translationProvider === 'microsoft-free';

      if (!useMicrosoftFree && (!translationModelPreset?.apiKey.trim() || !translationModelPreset.baseUrl.trim())) {
        setPreferredPreferencesSection('models');
        setPreferencesOpen(true);
        const message = l('请先配置可用的翻译模型', 'Configure an available translation model first');
        setError(message);
        setStatusMessage(message);
        return null;
      }

      setError('');
      setStatusMessage(
        l(`正在翻译标题：${sourceTitle}`, `Translating title: ${sourceTitle}`),
      );

      try {
        const translated = (
          useMicrosoftFree
            ? await translateTextMicrosoftFree({
                sourceLanguage: 'auto',
                targetLanguage: 'Simplified Chinese',
                text: sourceTitle,
              })
            : await translateTextOpenAICompatible({
                baseUrl: translationModelPreset!.baseUrl,
                apiKey: translationModelPreset!.apiKey.trim(),
                model: translationModelPreset!.model,
                apiMode: translationModelPreset!.apiMode,
                maxOutputTokens: translationModelPreset!.maxOutputTokens,
                sourceLanguage: settings.translationSourceLanguage,
                targetLanguage: 'Simplified Chinese',
                text: sourceTitle,
                requestsPerMinute: settings.translationRequestsPerMinute,
                glossary: settings.translationGlossary || undefined,
                styleRules: settings.translationStyleRules || undefined,
                translationKind: 'title',
              })
        ).trim();

        if (!translated) {
          throw new Error(
            l('翻译接口没有返回可用内容', 'The translation endpoint returned no usable content'),
          );
        }

        setError('');
        setStatusMessage(
          l('标题翻译完成，确认后请保存文献信息。', 'Title translated. Save the paper to apply it.'),
        );
        return translated;
      } catch (nextError) {
        const message = nextError instanceof Error
          ? nextError.message
          : l('标题翻译失败', 'Failed to translate the title');
        setError(message);
        setStatusMessage(message);
        return null;
      }
    },
    [
      l,
      setError,
      setPreferencesOpen,
      setPreferredPreferencesSection,
      setStatusMessage,
      settings.translationGlossary,
      settings.translationProvider,
      settings.translationRequestsPerMinute,
      settings.translationSourceLanguage,
      settings.translationStyleRules,
      translationModelPreset,
    ],
  );

  // P1：批量标题翻译。复用翻译模型 preset，逐篇翻译并直接落库 titleZh；
  // 默认跳过已有中文标题的文献，失败项不中断整体批次。
  const [batchTitleTranslationRunning, setBatchTitleTranslationRunning] = useState(false);

  const handleBatchTranslatePaperTitles = useCallback(
    async (papers: LiteraturePaper[]) => {
      if (batchTitleTranslationRunning) {
        return;
      }

      const candidates = papers.filter((paper) => paper.title.trim() && !paper.titleZh?.trim());
      const skippedCount = papers.length - candidates.length;

      if (candidates.length === 0) {
        setStatusMessage(
          l(
            '选中文献已有中文标题或缺少标题，无需翻译。',
            'Selected papers already have translated titles or have no title to translate.',
          ),
        );
        return;
      }

      // 中文标题不需要翻译：直接把原标题落库为中文标题，不占用翻译接口。
      const chineseCandidates = candidates.filter((paper) => isChineseText(paper.title));
      const foreignCandidates = candidates.filter((paper) => !isChineseText(paper.title));

      const useMicrosoftFree = settings.translationProvider === 'microsoft-free';

      if (
        !useMicrosoftFree &&
        foreignCandidates.length > 0 &&
        (!translationModelPreset?.apiKey.trim() || !translationModelPreset.baseUrl.trim())
      ) {
        setPreferredPreferencesSection('models');
        setPreferencesOpen(true);
        const message = l('请先配置可用的翻译模型', 'Configure an available translation model first');
        setError(message);
        setStatusMessage(message);
        return;
      }

      // 通过上面的检查后固定到局部常量，供 runWorker 闭包使用（TS 窄化不跨闭包传播）。
      const activeTranslationPreset = !useMicrosoftFree && foreignCandidates.length > 0 ? translationModelPreset : null;

      setBatchTitleTranslationRunning(true);
      setError('');

      let adoptedCount = 0;
      let adoptFailedCount = 0;

      for (const paper of chineseCandidates) {
        try {
          const updatedPaper = await updateLibraryPaper({
            paperId: paper.id,
            titleZh: paper.title.trim(),
          });
          emitNativePaperUpdated(updatedPaper);
          adoptedCount += 1;
        } catch {
          adoptFailedCount += 1;
        }
      }

      const concurrency = clampBatchConcurrency(settings.libraryBatchConcurrency);
      let cursor = 0;
      let succeededCount = 0;
      let failedCount = 0;

      const runWorker = async () => {
        while (true) {
          const currentIndex = cursor;
          cursor += 1;

          if (currentIndex >= foreignCandidates.length) {
            return;
          }

          const paper = foreignCandidates[currentIndex];
          setStatusMessage(
            l(
              `批量翻译标题中：${currentIndex + 1}/${foreignCandidates.length} ${truncateMiddle(paper.title, 48)}`,
              `Translating titles: ${currentIndex + 1}/${foreignCandidates.length} ${truncateMiddle(paper.title, 48)}`,
            ),
          );

          try {
            const translated = (
              useMicrosoftFree
                ? await translateTextMicrosoftFree({
                    sourceLanguage: 'auto',
                    targetLanguage: 'Simplified Chinese',
                    text: paper.title.trim(),
                  })
                : await translateTextOpenAICompatible({
                    baseUrl: activeTranslationPreset!.baseUrl,
                    apiKey: activeTranslationPreset!.apiKey.trim(),
                    model: activeTranslationPreset!.model,
                    apiMode: activeTranslationPreset!.apiMode,
                    maxOutputTokens: activeTranslationPreset!.maxOutputTokens,
                    sourceLanguage: settings.translationSourceLanguage,
                    targetLanguage: 'Simplified Chinese',
                    text: paper.title.trim(),
                    requestsPerMinute: settings.translationRequestsPerMinute,
                    glossary: settings.translationGlossary || undefined,
                    styleRules: settings.translationStyleRules || undefined,
                    translationKind: 'title',
                  })
            ).trim();

            if (!translated) {
              throw new Error('empty translation');
            }

            const updatedPaper = await updateLibraryPaper({ paperId: paper.id, titleZh: translated });
            emitNativePaperUpdated(updatedPaper);
            succeededCount += 1;
          } catch {
            failedCount += 1;
          }
        }
      };

      try {
        await Promise.all(Array.from({ length: concurrency }, () => runWorker()));

        const summaryParts: string[] = [];

        if (foreignCandidates.length > 0) {
          summaryParts.push(
            failedCount > 0
              ? l(
                  `标题翻译完成：成功 ${succeededCount} 篇，失败 ${failedCount} 篇。`,
                  `Title translation finished: ${succeededCount} succeeded, ${failedCount} failed.`,
                )
              : l(
                  `标题翻译完成：成功 ${succeededCount} 篇。`,
                  `Title translation finished: ${succeededCount} succeeded.`,
                ),
          );
        }

        if (adoptedCount > 0 || adoptFailedCount > 0) {
          summaryParts.push(
            adoptFailedCount > 0
              ? l(
                  `中文标题已直接采用原标题 ${adoptedCount} 篇，失败 ${adoptFailedCount} 篇。`,
                  `Adopted the original Chinese title for ${adoptedCount} paper(s), ${adoptFailedCount} failed.`,
                )
              : l(
                  `中文标题已直接采用原标题 ${adoptedCount} 篇。`,
                  `Adopted the original Chinese title for ${adoptedCount} paper(s).`,
                ),
          );
        }

        if (skippedCount > 0) {
          summaryParts.push(
            l(`跳过 ${skippedCount} 篇。`, `Skipped ${skippedCount} paper(s).`),
          );
        }

        const doneMessage = summaryParts.join(' ') || l('没有需要处理的标题。', 'No titles needed processing.');
        setStatusMessage(doneMessage);

        if (failedCount > 0) {
          setError(doneMessage);
        }
      } finally {
        setBatchTitleTranslationRunning(false);
      }
    },
    [
      batchTitleTranslationRunning,
      l,
      setError,
      setPreferencesOpen,
      setPreferredPreferencesSection,
      setStatusMessage,
      settings.libraryBatchConcurrency,
      settings.translationGlossary,
      settings.translationProvider,
      settings.translationRequestsPerMinute,
      settings.translationSourceLanguage,
      settings.translationStyleRules,
      translationModelPreset,
    ],
  );

  // P2：批量导出 Bib。两种形态：合并为单个 .bib 文件（merged）或每篇一个 .bib 文件（separate）。
  const [batchBibExportRunning, setBatchBibExportRunning] = useState(false);

  const handleBatchExportBib = useCallback(
    async (papers: LiteraturePaper[], mode: 'merged' | 'separate') => {
      if (batchBibExportRunning) {
        return;
      }

      const exportable = papers.filter((paper) => paper.title.trim());

      if (exportable.length === 0) {
        setStatusMessage(
          l('选中文献没有可导出的标题信息。', 'Selected papers have no title information to export.'),
        );
        return;
      }

      setBatchBibExportRunning(true);
      setError('');

      try {
        if (mode === 'merged') {
          const dateStamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
          const targetPath = await selectSaveFilePath({
            suggestedFileName: `library-${dateStamp}.bib`,
            filterName: 'BibTeX',
            extensions: ['bib'],
          });

          if (!targetPath) {
            return;
          }

          await writeLocalTextFile(targetPath, papersToBibtex(exportable));
          setStatusMessage(
            l(
              `已导出 ${exportable.length} 篇文献的 Bib 到：${targetPath}`,
              `Exported ${exportable.length} papers to ${targetPath}`,
            ),
          );
          return;
        }

        const targetDir = await selectDirectory(
          l('选择 Bib 导出目录', 'Choose Bib export directory'),
        );

        if (!targetDir) {
          return;
        }

        const usedKeys = new Set<string>();
        let succeededCount = 0;
        let failedCount = 0;

        for (const paper of exportable) {
          const citationKey = buildCitationKey(paper, usedKeys);
          const filePath = `${targetDir}${targetDir.includes('\\') ? '\\' : '/'}${citationKey}.bib`;

          try {
            await writeLocalTextFile(filePath, `${paperToBibtexEntry(paper, { citationKey }, usedKeys)}\n`);
            succeededCount += 1;
          } catch {
            failedCount += 1;
          }
        }

        const doneMessage = failedCount > 0
          ? l(
            `Bib 导出完成：成功 ${succeededCount} 篇，失败 ${failedCount} 篇。目录：${targetDir}`,
            `Bib export finished: ${succeededCount} succeeded, ${failedCount} failed. Directory: ${targetDir}`,
          )
          : l(
            `已导出 ${succeededCount} 个 Bib 文件到：${targetDir}`,
            `Exported ${succeededCount} Bib files to ${targetDir}`,
          );
        setStatusMessage(doneMessage);

        if (failedCount > 0) {
          setError(doneMessage);
        }
      } catch (nextError) {
        const message = nextError instanceof Error
          ? nextError.message
          : l('导出 Bib 失败', 'Failed to export Bib');
        setError(message);
        setStatusMessage(message);
      } finally {
        setBatchBibExportRunning(false);
      }
    },
    [batchBibExportRunning, l, setError, setStatusMessage],
  );

  const handleWindowMinimize = useCallback(() => {
    void appWindow.minimize().catch((nextError) => {
      const message = nextError instanceof Error ? nextError.message : '窗口最小化失败';
      setError(message);
      setStatusMessage(message);
    });
  }, [appWindow, setError, setStatusMessage]);

  const handleWindowToggleMaximize = useCallback(() => {
    void appWindow.toggleMaximize().catch((nextError) => {
      const message = nextError instanceof Error ? nextError.message : '窗口缩放失败';
      setError(message);
      setStatusMessage(message);
    });
  }, [appWindow, setError, setStatusMessage]);

  const handleWindowClose = useCallback(() => {
    void appWindow.close().catch((nextError) => {
      const message =
        nextError instanceof Error ? nextError.message : l('关闭窗口失败', 'Failed to close the window');
      setError(message);
      setStatusMessage(message);
    });
  }, [appWindow, l, setError, setStatusMessage]);

  const handleSelectMineruCacheDir = useCallback(async () => {
    try {
      const selectedDir = await selectDirectory(
        l('选择 MinerU 缓存目录', 'Select the MinerU cache directory'),
      );

      if (!selectedDir) {
        setStatusMessage(l('未选择 MinerU 缓存目录', 'No MinerU cache directory selected'));
        return;
      }

      const previousDir = settings.mineruCacheDir.trim();
      const prepared = await prepareMineruCacheDir(selectedDir, previousDir);
      const preparedDir = prepared.directory || selectedDir;

      setStatusMessage(
        [
          l(
            `已更新 MinerU 缓存目录：${truncateMiddle(preparedDir, 48)}`,
            `Updated the MinerU cache directory: ${truncateMiddle(preparedDir, 48)}`,
          ),
          prepared.migratedCount > 0
            ? l(
                `已迁移 ${prepared.migratedCount} 个旧缓存目录`,
                `Migrated ${prepared.migratedCount} existing cache folder(s)`,
              )
            : '',
          prepared.migrationSkippedReason
            ? l(
                '旧缓存目录未授权读取，已跳过迁移；原目录内容保持不变',
                'The previous cache directory is not authorized for reading; migration was skipped and its contents were left untouched',
              )
            : '',
          prepared.looseOutputFilesIgnored
            ? l(
                '所选根目录中的裸 MinerU 输出文件已保留但不会被直接当作缓存解析',
                'Loose MinerU output files in the selected root were kept but will not be parsed as cache',
              )
            : '',
          prepared.errors.length > 0
            ? l(
                `有 ${prepared.errors.length} 个旧缓存目录迁移失败`,
                `${prepared.errors.length} old cache folder(s) failed to migrate`,
              )
            : '',
        ].filter(Boolean).join('；'),
      );
      updateSetting('mineruCacheDir', preparedDir);
    } catch (nextError) {
      const message =
        nextError instanceof Error
          ? nextError.message
          : l(
              '选择 MinerU 缓存目录失败',
              'Failed to select the MinerU cache directory',
            );
      setError(message);
      setStatusMessage(message);
    }
  }, [l, setError, setStatusMessage, settings.mineruCacheDir, updateSetting]);

  const handleSelectRemotePdfDownloadDir = useCallback(async () => {
    try {
      const selectedDir = await selectDirectory(
        l('选择远程 PDF 下载目录', 'Select the remote PDF download directory'),
      );

      if (!selectedDir) {
        setStatusMessage(
          l('未选择远程 PDF 下载目录', 'No remote PDF download directory selected'),
        );
        return;
      }

      updateSetting('remotePdfDownloadDir', selectedDir);
      setStatusMessage(
        l(
          `已更新远程 PDF 下载目录：${truncateMiddle(selectedDir, 48)}`,
          `Updated the remote PDF download directory: ${truncateMiddle(selectedDir, 48)}`,
        ),
      );
    } catch (nextError) {
      const message =
        nextError instanceof Error
          ? nextError.message
          : l(
              '选择远程 PDF 下载目录失败',
              'Failed to select the remote PDF download directory',
            );
      setError(message);
      setStatusMessage(message);
    }
  }, [l, setError, setStatusMessage, updateSetting]);

  const handleTestLlmConnection = useCallback(
    async (
      preset?: QaModelPreset,
    ): Promise<OpenAICompatibleTestResult> => {
      setError('');
      setStatusMessage(l('正在测试 AI 接口连接...', 'Testing the AI endpoint connection...'));

      try {
        const targetPreset = preset ?? translationModelPreset;

        if (!targetPreset) {
          throw new Error(
            l(
              '没有可用于测试的模型预设，请先完成模型配置。',
              'No model preset is available for testing. Configure a model first.',
            ),
          );
        }

        const result = await testOpenAICompatibleChat({
          baseUrl: targetPreset.baseUrl,
          apiKey: targetPreset.apiKey.trim(),
          model: targetPreset.model,
          apiMode: targetPreset.apiMode,
        });

        if (result.ok) {
          setError('');
          setStatusMessage(
            l(
              `AI 接口连接成功：${result.responseModel || result.model}`,
              `AI endpoint connected: ${result.responseModel || result.model}`,
            ),
          );
        } else {
          setError(result.message);
          setStatusMessage(
            l(`AI 接口连接失败：${result.message}`, `AI endpoint connection failed: ${result.message}`),
          );
        }

        return result;
      } catch (nextError) {
        const message =
          nextError instanceof Error
            ? nextError.message
            : l('测试 AI 接口失败', 'Failed to test the AI endpoint');

        setError(message);
        setStatusMessage(message);
        throw nextError;
      }
    },
    [l, setError, setStatusMessage, translationModelPreset],
  );

  const handleListLlmModels = useCallback(
    async (preset: QaModelPreset): Promise<OpenAICompatibleModelListResult> => {
      setError('');
      setStatusMessage(l('正在读取模型列表...', 'Loading model list...'));

      try {
        if (!preset.baseUrl.trim()) {
          throw new Error(
            l(
              '请先填写模型服务 Base URL，再读取模型列表。',
              'Fill in the model service Base URL before loading the model list.',
            ),
          );
        }

        const result = await listOpenAICompatibleModels({
          baseUrl: preset.baseUrl,
          apiKey: preset.apiKey.trim(),
        });

        setError('');
        setStatusMessage(
          l(
            `已读取 ${result.models.length} 个模型`,
            `Loaded ${result.models.length} models`,
          ),
        );

        return result;
      } catch (nextError) {
        const message =
          nextError instanceof Error
            ? nextError.message
            : l('读取模型列表失败', 'Failed to load the model list');

        setError(message);
        setStatusMessage(message);
        throw nextError;
      }
    },
    [l, setError, setStatusMessage],
  );

  return {
    batchMineruPaused,
    batchMineruProgress,
    batchMineruRunning,
    batchSummaryPaused,
    batchSummaryProgress,
    batchSummaryRunning,
    handleBatchGenerateSummaries,
    handleBatchMineruParse,
    handleCancelBatchMineru,
    handleCancelBatchSummary,
    handleNativeLibraryGenerateSummary,
    handleNativeLibraryMineruParse,
    handleNativeLibraryTranslate,
    lookupParagraphTranslation,
    handleNativeLibraryTranslatePaperTitle,
    handleBatchTranslatePaperTitles,
    batchTitleTranslationRunning,
    handleBatchExportBib,
    batchBibExportRunning,
    handleOpenNativeLibraryPaper,
    handleOpenStandalonePdf,
    handleSelectMineruCacheDir,
    handleSelectRemotePdfDownloadDir,
    handleListLlmModels,
    handleTestLlmConnection,
    handleToggleBatchMineruPause,
    handleToggleBatchSummaryPause,
    handleWindowClose,
    handleWindowMinimize,
    handleWindowToggleMaximize,
    handleWorkspaceItemResolved,
    nativePaperActionStates,
  };
}
