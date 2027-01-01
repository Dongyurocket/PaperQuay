import { useCallback } from 'react';
import { finishMineruCacheReparse, loadPdfBinary, prepareMineruReparse } from '../../../services/desktop';
import { flattenMineruPages } from '../../../services/mineru';
import { parseMineruPagesOffThread } from '../mineruParseWorker';
import { type MineruOutlineIndexItem } from '../mineruSegments.ts';
import { probePdfForMineruParse } from '../pdfHealthProbe';
import { assessMineruParseQuality } from '../parseQuality';
import {
  buildMineruCacheWritePayload,
  getMissingMineruCredentialMessage,
  PARSE_ENGINE_LABEL,
  runDocumentParseWithFallback,
} from '../mineruOcrFallback';
import { scheduleLibraryItemRagIndexing } from '../libraryRagIndexing';
import { extractPdfTextByPdfJs } from '../../../services/summarySource';
import { isPaperTaskRunning } from '../paperTaskState';
import type { MineruParseOverrides, PositionedMineruBlock } from '../../../types/reader';
import { buildMineruCachePaths } from '../../../utils/mineruCache';
import type { ReaderTabState } from './readerTabContext';
import type { useReaderMineruLifecycle } from './useReaderMineruLifecycle';

type CloudParseOptions = Pick<
  ReturnType<typeof useReaderMineruLifecycle>,
  'saveMineruParseCache' | 'applyMineruPages' | 'triggerBackgroundPdfjsRepair'
>;

export function useReaderCloudParse(state: ReaderTabState, options: CloudParseOptions) {
  const {
    currentDocument, setStatusMessage, lRef, libraryOperation, pdfPath, updateLibraryOperation,
    mineruApiToken, settings, onOpenPreferences, setError, documentOpenGenerationRef, setLoading,
    pdfSource, setMineruOutlineIndex, setMineruPages, setFlatBlocks, embeddingApiKey,
  } = state;
  const {
    saveMineruParseCache, applyMineruPages, triggerBackgroundPdfjsRepair,
  } = options;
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
  const handleCloudParse = useCallback(
      () => runDocumentParse({ force: false }),
      [runDocumentParse],
    );
  const handleForceReparse = useCallback(
      (overrides?: MineruParseOverrides) => runDocumentParse({ force: true, overrides }),
      [runDocumentParse],
    );

  return {
    handleCloudParse, handleForceReparse, runDocumentParse,
  };
}
