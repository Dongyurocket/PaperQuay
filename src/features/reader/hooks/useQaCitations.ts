import { useCallback, useEffect, useRef, useState } from 'react';
import { emitJumpToNoteAnchor } from '../../../app/appEvents';
import {
  cancelSystemScreenshot,
  captureSystemScreenshot,
  selectChatAttachmentPaths,
} from '../../../services/desktop';
import { getPdfBlockCropDataUrl } from '../../pdf/pdfBlockCrop';
import { isValidBBox } from '../../../utils/bbox';
import type {
  DocumentChatAttachment,
  DocumentChatCitation,
  PositionedMineruBlock,
  RagChunkContextSlice,
} from '../../../types/reader';
import {
  buildAttachmentFromPath,
  buildScreenshotAttachmentFromPath,
} from '../documentReaderShared';
import { appendUniqueChatAttachments } from '../documentReaderAttachments';
import { formatCitationBracketLabel } from '../readerQaCitations';
import type { ReaderTabState } from './readerTabContext';
import type { ReaderDocumentApi } from './useReaderDocument';
import { MAX_QA_IMAGE_BYTES } from './qaHookHelpers';
import {
  buildQaPageHighlightTarget,
  isValidPageIndex,
  resolveAskAiBlockText,
  resolveQaCitationJumpAction,
  type QaCitationJumpAction,
} from './qaCitationJump';

export { resolveAskAiBlockText, resolveQaCitationJumpAction, type QaCitationJumpAction };

export function useQaCitations(state: ReaderTabState, documentApi: ReaderDocumentApi) {
  const {
    activeQaPreset,
    annotations,
    assistantDetached,
    bumpChatFocusSignal,
    capturingScreenshot,
    currentDocument,
    flatBlocks,
    lRef,
    localeRef,
    notes,
    pdfSource,
    setActiveBlockId,
    setActiveNoteId,
    setActivePdfHighlight,
    setAssistantActivePanel,
    setCapturingScreenshot,
    setHoveredBlockId,
    setPdfHighlightSignal,
    setQaAttachments,
    setQaError,
    setQaInput,
    setSelectedAnnotationId,
    setStatusMessage,
    setWorkspaceStage,
  } = state;
  const { activateBlock, blockById, blockReparse, blocksByPage, pdfPageCount } = documentApi;

  const resolveBlockById = useCallback(
    (blockId: string) =>
      blockById
        ? blockById.get(blockId) ?? null
        : flatBlocks.find((block) => block.blockId === blockId) ?? null,
    [blockById, flatBlocks],
  );
  const resolveBlocksOnPage = useCallback(
    (pageIndex: number) =>
      blocksByPage
        ? blocksByPage.get(pageIndex) ?? []
        : flatBlocks.filter((block) => block.pageIndex === pageIndex),
    [blocksByPage, flatBlocks],
  );

  const [ragContextCitation, setRagContextCitation] = useState<DocumentChatCitation | null>(null);
  const capturingLocallyRef = useRef(false);

  useEffect(() => {
    void currentDocument.workspaceId;
    setRagContextCitation(null);
  }, [currentDocument.workspaceId]);

  useEffect(() => () => {
    if (capturingLocallyRef.current) {
      capturingLocallyRef.current = false;
      void cancelSystemScreenshot();
    }
  }, []);

  const handleRemoveAttachment = useCallback(
    (attachmentId: string) => {
      setQaAttachments((current) => current.filter((attachment) => attachment.id !== attachmentId));
    },
    [setQaAttachments],
  );

  const handlePreviewQaCitationContext = useCallback(
    (citation: DocumentChatCitation) => {
      setWorkspaceStage('reading');
      setAssistantActivePanel('chat');
      setRagContextCitation(citation);
    },
    [setAssistantActivePanel, setWorkspaceStage],
  );

  const handleLocateRagContextSlice = useCallback(
    (slice: RagChunkContextSlice) => {
      const samePageBlocks =
        slice.pageIndex !== null
          ? resolveBlocksOnPage(slice.pageIndex)
          : [];
      const targetBlock =
        (slice.blockId ? resolveBlockById(slice.blockId) : null) ??
        samePageBlocks.find((block) => block.type !== 'title') ??
        samePageBlocks[0] ??
        null;

      if (!targetBlock) {
        if (isValidPageIndex(slice.pageIndex)) {
          if (pdfPageCount > 0 && slice.pageIndex >= pdfPageCount) {
            setStatusMessage(
              lRef.current(
                `上下文切片页码（P${slice.pageIndex + 1}）超出当前 PDF 范围`,
                `Context chunk page (P${slice.pageIndex + 1}) is outside this PDF`,
              ),
            );
            return;
          }

          setRagContextCitation(null);
          setWorkspaceStage('reading');
          setActiveBlockId(null);
          setHoveredBlockId(null);
          setActivePdfHighlight(
            buildQaPageHighlightTarget(
              `rag-context-page:${slice.chunkId || slice.pageIndex}`,
              slice.pageIndex,
            ),
          );
          setPdfHighlightSignal((current) => current + 1);
          setStatusMessage(
            lRef.current(
              `已定位到上下文切片 · 第 ${slice.pageIndex + 1} 页`,
              `Focused context chunk · Page ${slice.pageIndex + 1}`,
            ),
          );
          return;
        }

        setStatusMessage(
          lRef.current(
            '未找到上下文切片对应的结构块',
            'Could not find the block for the context chunk',
          ),
        );
        return;
      }

      setRagContextCitation(null);
      setWorkspaceStage('reading');
      activateBlock(
        targetBlock,
        lRef.current(
          `已定位到上下文切片 · ${targetBlock.blockId}`,
          `Focused context chunk · ${targetBlock.blockId}`,
        ),
      );
    },
    [
      activateBlock,
      lRef,
      pdfPageCount,
      resolveBlockById,
      resolveBlocksOnPage,
      setActiveBlockId,
      setActivePdfHighlight,
      setHoveredBlockId,
      setPdfHighlightSignal,
      setStatusMessage,
      setWorkspaceStage,
    ],
  );

  const handleOpenCitationInNewTab = useCallback(
    (citation: DocumentChatCitation) => {
      const targetPaperId = citation.paperId?.trim();
      if (!targetPaperId) return;
      const pageLabel =
        citation.pageIndex !== null && citation.pageIndex !== undefined
          ? `P${citation.pageIndex + 1}`
          : citation.label;
      const bracketLabel = formatCitationBracketLabel(citation.label);
      const jump = {
        requestId: `qa-cite-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
        jumpSource: 'agent-rag' as const,
        attachmentId: citation.attachmentId,
        contentHash: citation.contentHash,
        targetPaperId,
        noteId: citation.noteId || `qa-citation:${citation.id}`,
        noteTitle: citation.paperTitle || citation.title || targetPaperId,
        notePaperId: targetPaperId,
        anchorId: citation.id,
        anchorPaperId: targetPaperId,
        anchorLabel: `${bracketLabel} ${pageLabel}`,
        blockId: citation.blockId ?? null,
        pageIndex: citation.pageIndex ?? null,
        previewText: citation.previewText ?? null,
        sourceType: citation.sourceType,
      };
      emitJumpToNoteAnchor(jump);
      setStatusMessage(
        lRef.current(
          `正在新标签页打开《${citation.paperTitle ?? targetPaperId}》并跳转到 ${pageLabel}`,
          `Opening "${citation.paperTitle ?? targetPaperId}" in a new tab at ${pageLabel}`,
        ),
      );
    },
    [lRef, setStatusMessage],
  );

  const handleSelectQaCitation = useCallback(
    (citation: DocumentChatCitation) => {
      const bracketLabel = formatCitationBracketLabel(citation.label) || citation.label;
      const action = resolveQaCitationJumpAction(citation, {
        currentDocument,
        notes,
        annotations,
        pdfPageCount,
        resolveBlockById,
        resolveBlocksOnPage,
      });

      if (action.kind === 'open-new-tab') {
        handleOpenCitationInNewTab(citation);
        return;
      }

      if (action.kind === 'mismatch-attachment') {
        if (action.openInNewTab) handleOpenCitationInNewTab(citation);
        else setStatusMessage(lRef.current('旧版来源待确认，请核对引用文件', 'Check the source PDF for this historical citation'));
        return;
      }

      if (action.kind === 'open-note') {
        setWorkspaceStage('reading');
        setSelectedAnnotationId(null);
        if (action.noteId) {
          setActiveNoteId(action.noteId);
        }
        if (!assistantDetached) {
          setAssistantActivePanel('notes');
        }
        if (action.highlightTarget) {
          setActiveBlockId(null);
          setHoveredBlockId(null);
          setActivePdfHighlight(action.highlightTarget);
          setPdfHighlightSignal((current) => current + 1);
        }
        if (action.sourceVerificationHint === 'check-source-pdf') {
          setStatusMessage(
            action.noteTitle
              ? lRef.current(
                  `已打开引用笔记 ${bracketLabel} · ${action.noteTitle}（旧版来源待确认，请核对引用文件）`,
                  `Opened cited note ${bracketLabel} · ${action.noteTitle} (check the source PDF for this historical citation)`,
                )
              : lRef.current(
                  `已打开引用笔记 ${bracketLabel}（旧版来源待确认，请核对引用文件）`,
                  `Opened cited note ${bracketLabel} (check the source PDF for this historical citation)`,
                ),
          );
          return;
        }
        setStatusMessage(
          action.noteTitle
            ? lRef.current(
                `已打开引用笔记 ${bracketLabel} · ${action.noteTitle}`,
                `Opened cited note ${bracketLabel} · ${action.noteTitle}`,
              )
            : lRef.current(
                `已打开引用笔记 ${bracketLabel}`,
                `Opened cited note ${bracketLabel}`,
              ),
        );
        return;
      }

      if (action.kind === 'focus-annotation') {
        setWorkspaceStage('reading');
        if (action.annotationId) {
          setSelectedAnnotationId(action.annotationId);
        }
        if (action.noteId) {
          setActiveNoteId(action.noteId);
        }
        if (action.openNotesPanel && !assistantDetached) {
          setAssistantActivePanel('notes');
        } else if (!assistantDetached) {
          setAssistantActivePanel('chat');
        }
        if (action.block) {
          activateBlock(
            action.block,
            lRef.current(
              `已定位到引用批注 ${bracketLabel} · ${action.block.blockId}`,
              `Focused cited annotation ${bracketLabel} · ${action.block.blockId}`,
            ),
          );
          return;
        }
        if (action.highlightTarget && action.pageIndex !== null) {
          setActiveBlockId(null);
          setHoveredBlockId(null);
          setActivePdfHighlight(action.highlightTarget);
          setPdfHighlightSignal((current) => current + 1);
          setStatusMessage(
            lRef.current(
              `已定位到引用批注 ${bracketLabel} · 第 ${action.pageIndex + 1} 页`,
              `Focused cited annotation ${bracketLabel} · Page ${action.pageIndex + 1}`,
            ),
          );
          return;
        }
        setStatusMessage(
          lRef.current(
            `已打开引用批注 ${bracketLabel}`,
            `Opened cited annotation ${bracketLabel}`,
          ),
        );
        return;
      }

      if (action.kind === 'page-out-of-range') {
        setStatusMessage(
          lRef.current(
            `引用 ${bracketLabel} 的页码（P${action.pageIndex + 1}）超出当前 PDF 范围`,
            `Citation ${bracketLabel} page (P${action.pageIndex + 1}) is outside this PDF`,
          ),
        );
        return;
      }

      if (action.kind === 'focus-page') {
        setWorkspaceStage('reading');
        if (!assistantDetached) {
          setAssistantActivePanel('chat');
        }
        setActiveBlockId(null);
        setHoveredBlockId(null);
        setActivePdfHighlight(action.highlightTarget);
        setPdfHighlightSignal((current) => current + 1);
        setStatusMessage(
          lRef.current(
            `已定位到引用 ${bracketLabel} · 第 ${action.pageIndex + 1} 页`,
            `Focused citation ${bracketLabel} · Page ${action.pageIndex + 1}`,
          ),
        );
        return;
      }

      if (action.kind === 'not-found') {
        const displayLabel = citation.label || bracketLabel;
        setStatusMessage(
          lRef.current(
            `未找到引用 ${displayLabel} 对应的结构块`,
            `Could not find the block for citation ${displayLabel}`,
          ),
        );
        return;
      }

      setWorkspaceStage('reading');
      if (!assistantDetached) {
        setAssistantActivePanel('chat');
      }
      activateBlock(
        action.block,
        lRef.current(
          `已定位到引用 ${bracketLabel} · ${action.block.blockId}`,
          `Focused citation ${bracketLabel} · ${action.block.blockId}`,
        ),
      );
    },
    [
      activateBlock,
      annotations,
      assistantDetached,
      currentDocument,
      handleOpenCitationInNewTab,
      lRef,
      notes,
      pdfPageCount,
      resolveBlockById,
      resolveBlocksOnPage,
      setActiveBlockId,
      setActiveNoteId,
      setActivePdfHighlight,
      setAssistantActivePanel,
      setHoveredBlockId,
      setPdfHighlightSignal,
      setSelectedAnnotationId,
      setStatusMessage,
      setWorkspaceStage,
    ],
  );

  const handleAddQaAttachments = useCallback(
    (incoming: DocumentChatAttachment[]) => {
      if (incoming.length === 0) return;
      const accepted: DocumentChatAttachment[] = [];
      const rejectedReasons: string[] = [];

      for (const item of incoming) {
        const isImage = item.kind === 'image' || item.kind === 'screenshot';
        if (isImage) {
          if (activeQaPreset && activeQaPreset.supportsVision !== true) {
            rejectedReasons.push(
              lRef.current(
                `当前模型「${activeQaPreset.label}」未启用视觉能力，无法附加图片（请在设置中开启该预设的视觉支持或切换多模态模型）。`,
                `Model "${activeQaPreset.label}" does not have vision enabled. Enable vision in Settings or switch to a multimodal preset.`,
              ),
            );
            continue;
          }
          if (item.size > MAX_QA_IMAGE_BYTES) {
            rejectedReasons.push(
              lRef.current(
                `图片「${item.name}」超过 8 MB 上限，已跳过。`,
                `Image "${item.name}" exceeds the 8 MB limit and was skipped.`,
              ),
            );
            continue;
          }
        }
        accepted.push(item);
      }

      if (accepted.length > 0) {
        setQaAttachments((current) => appendUniqueChatAttachments(current, accepted));
        setStatusMessage(
          lRef.current(`已添加 ${accepted.length} 个附件`, `Added ${accepted.length} attachment(s)`),
        );
      }
      if (rejectedReasons.length > 0) {
        setQaError(rejectedReasons[0]);
      } else {
        setQaError('');
      }
    },
    [activeQaPreset, lRef, setQaAttachments, setQaError, setStatusMessage],
  );

  const handleSelectQaAttachments = useCallback(
    async (kind: 'image' | 'file') => {
      if (kind === 'image' && activeQaPreset && activeQaPreset.supportsVision !== true) {
        setQaError(
          lRef.current(
            `当前模型「${activeQaPreset.label}」未启用视觉能力，请在设置中勾选该预设的视觉支持或切换视觉模型。`,
            `Model "${activeQaPreset.label}" does not have vision enabled. Enable vision in Settings or switch to a vision model.`,
          ),
        );
        return;
      }
      try {
        const paths = await selectChatAttachmentPaths(kind);

        if (paths.length === 0) {
          setStatusMessage(
            kind === 'image'
              ? lRef.current('已取消选择图片附件', 'Cancelled image attachment selection')
              : lRef.current('已取消选择文件附件', 'Cancelled file attachment selection'),
          );
          return;
        }

        const attachments = await Promise.all(
          paths.map((path) => buildAttachmentFromPath(path, kind, localeRef.current)),
        );

        handleAddQaAttachments(attachments);
      } catch (nextError) {
        setQaError(
          nextError instanceof Error ? nextError.message : lRef.current('加载问答附件失败', 'Failed to load chat attachments'),
        );
      }
    },
    [activeQaPreset, handleAddQaAttachments, lRef, localeRef, setQaError, setStatusMessage],
  );

  const handleAskAiAboutBlock = useCallback(
    async (block: PositionedMineruBlock) => {
      const blockTypeLabelZh =
        block.type === 'image'
          ? '图'
          : block.type === 'table'
            ? '表'
            : block.type === 'equation'
              ? '公式'
              : '区块';
      const blockTypeLabelEn =
        block.type === 'image'
          ? 'figure'
          : block.type === 'table'
            ? 'table'
            : block.type === 'equation'
              ? 'formula'
              : 'block';
      const blockText = resolveAskAiBlockText(block, blockReparse?.getOverrideMarkdown);
      const pageNum = block.pageIndex + 1;
      let attachedImage = false;

      if (pdfSource && isValidBBox(block.bbox) && activeQaPreset?.supportsVision === true) {
        try {
          const cropDataUrl = await getPdfBlockCropDataUrl(pdfSource, block, { mode: 'ai' });
          if (cropDataUrl) {
            const base64Part = cropDataUrl.split(',')[1] ?? '';
            const byteSize = Math.ceil((base64Part.length * 3) / 4);
            const cropAttachment: DocumentChatAttachment = {
              id: `block-crop-${block.blockId}-${Date.now()}`,
              kind: 'image',
              name: `${block.type}-p${pageNum}.png`,
              mimeType: 'image/png',
              size: byteSize,
              dataUrl: cropDataUrl,
            };
            handleAddQaAttachments([cropAttachment]);
            attachedImage = byteSize <= MAX_QA_IMAGE_BYTES;
          }
        } catch {
          // Fall back smoothly to text-only prompt if PDF crop fails.
        }
      }

      const header = lRef.current(
        `请结合第 ${pageNum} 页的这个${blockTypeLabelZh}（${block.blockId}）回答我的问题：`,
        `Please explain this ${blockTypeLabelEn} on Page ${pageNum} (${block.blockId}):`,
      );
      const promptBody = blockText
        ? `${header}\n"""\n${blockText.slice(0, 2000)}\n"""\n`
        : `${header}\n`;

      setQaInput((current) => (current.trim() ? `${current}\n\n${promptBody}` : promptBody));
      if (!assistantDetached) {
        setAssistantActivePanel('chat');
      }
      setWorkspaceStage('reading');
      bumpChatFocusSignal();
      setStatusMessage(
        attachedImage
          ? lRef.current(
              `已将该${blockTypeLabelZh}高清切片与文本加入问答`,
              `Attached ${blockTypeLabelEn} image crop and text to chat`,
            )
          : activeQaPreset && activeQaPreset.supportsVision !== true && isValidBBox(block.bbox)
            ? lRef.current(
                `已将该${blockTypeLabelZh}文本加入问答（当前模型未开启视觉能力，未附加切片图）`,
                `Added ${blockTypeLabelEn} text to chat (image crop skipped because vision is disabled on this model)`,
              )
            : lRef.current(
                `已将该${blockTypeLabelZh}内容加入问答`,
                `Added ${blockTypeLabelEn} content to chat`,
              ),
      );
    },
    [
      activeQaPreset,
      assistantDetached,
      blockReparse,
      bumpChatFocusSignal,
      handleAddQaAttachments,
      lRef,
      pdfSource,
      setAssistantActivePanel,
      setQaInput,
      setStatusMessage,
      setWorkspaceStage,
    ],
  );

  const handleCancelSystemScreenshotNative = useCallback(async (): Promise<boolean> => {
    capturingLocallyRef.current = false;
    try {
      const cancelled = await cancelSystemScreenshot();
      setCapturingScreenshot(false);
      if (cancelled) {
        setStatusMessage(lRef.current('已取消系统截图', 'System screenshot cancelled'));
      }
      return cancelled;
    } catch {
      setCapturingScreenshot(false);
      return false;
    }
  }, [lRef, setCapturingScreenshot, setStatusMessage]);

  const handleCaptureSystemScreenshotNative = useCallback(async () => {
    if (capturingScreenshot) {
      return;
    }

    try {
      capturingLocallyRef.current = true;
      setCapturingScreenshot(true);
      setQaError('');
      setStatusMessage(lRef.current('正在启动系统截图...', 'Starting system screenshot...'));

      const screenshot = await captureSystemScreenshot();

      if (!screenshot) {
        setStatusMessage(lRef.current('已取消系统截图', 'System screenshot cancelled'));
        return;
      }

      const attachment = await buildScreenshotAttachmentFromPath(screenshot.path, localeRef.current);

      setQaAttachments((current) => {
        const attachmentKey = `${attachment.filePath || attachment.name}:${attachment.size}`;

        if (
          current.some(
            (item) => `${item.filePath || item.name}:${item.size}` === attachmentKey,
          )
        ) {
          return current;
        }

        return [...current, attachment];
      });
      setStatusMessage(
        lRef.current(`已添加系统截图：${attachment.name}`, `Screenshot attached: ${attachment.name}`),
      );
    } catch (nextError) {
      setQaError(
        nextError instanceof Error ? nextError.message : lRef.current('系统截图失败', 'System screenshot failed'),
      );
    } finally {
      capturingLocallyRef.current = false;
      setCapturingScreenshot(false);
    }
  }, [capturingScreenshot, lRef, localeRef, setCapturingScreenshot, setQaAttachments, setQaError, setStatusMessage]);

  return {
    handleAddQaAttachments,
    handleAskAiAboutBlock,
    handleCancelSystemScreenshotNative,
    handleCaptureSystemScreenshotNative,
    handleLocateRagContextSlice,
    handleOpenCitationInNewTab,
    handlePreviewQaCitationContext,
    handleRemoveAttachment,
    handleSelectQaAttachments,
    handleSelectQaCitation,
    ragContextCitation,
    setRagContextCitation,
  };
}

export type QaCitationsApi = ReturnType<typeof useQaCitations>;
