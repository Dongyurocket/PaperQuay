import { attachmentSource, canUseOriginal } from '../readerAttachments';
import { useCallback, useEffect } from 'react';
import {
  extractTextFromMineruBlock,
} from '../../../services/mineru';
import type {
  PaperAnnotation,
  SelectedExcerpt,
  TextSelectionPayload,
  TextSelectionSource,
} from '../../../types/reader';
import { capAnnotationQuote } from '../selectionGuards';
import {
  AUTO_TRANSLATE_SELECTION_MAX_CHARS,
  isEditableTarget,
  normalizeSelectedText,
  normalizeStructuredSelectedText,
} from '../documentReaderShared';



import type { ReaderTabState } from './readerTabContext';
import type { ReaderDocumentApi } from './useReaderDocument';
import type { ReaderNotesApi } from './useReaderNotes';

export function useReaderAnnotations(state: ReaderTabState, documentApi: ReaderDocumentApi, notesApi: ReaderNotesApi) {
  const { currentDocument, annotations, assistantDetached, autoTranslatedSelectionKeyRef, bumpChatFocusSignal, flatBlocks, isActive, lRef, lastCapturedSelectionRef, notes, selectedExcerpt, selectionTranslationConfigured, setActivePdfHighlight, setAnnotations, setAssistantActivePanel, setQaInput, setSelectedAnnotationId, setSelectedExcerpt, setStatusMessage, settings } = state;
  const { activateBlock, activeBlock, blockById, clearSelection, createSelectionHighlightTarget, handleTranslateSelectedExcerpt, resetSelectedExcerptTranslationState, selectedExcerptTranslation } = documentApi;
  const { handleJumpToNote, handleJumpToNoteAnchor } = notesApi;

  const handleTextSelect = useCallback((selection: TextSelectionPayload, source: TextSelectionSource) => {
      if (!settings.enableSelectionTranslation) {
        return;
      }

      const normalizedText = source === 'blocks'
        ? normalizeStructuredSelectedText(selection.text)
        : normalizeSelectedText(selection.text);

      if (!normalizedText) {
        return;
      }

      const now = Date.now();
      const lastCapturedSelection = lastCapturedSelectionRef.current;

      if (
        lastCapturedSelection &&
        lastCapturedSelection.source === source &&
        lastCapturedSelection.text === normalizedText &&
        now - lastCapturedSelection.capturedAt < 250
      ) {
        return;
      }

      lastCapturedSelectionRef.current = {
        source,
        text: normalizedText,
        capturedAt: now,
      };

      const anchorClientRect =
        selection.anchorClientRect &&
        Number.isFinite(selection.anchorClientRect.left) &&
        Number.isFinite(selection.anchorClientRect.top) &&
        Number.isFinite(selection.anchorClientRect.width) &&
        Number.isFinite(selection.anchorClientRect.height)
          ? selection.anchorClientRect
          : undefined;
      const fallbackAnchorClientX =
        anchorClientRect
          ? anchorClientRect.left + anchorClientRect.width / 2
          : window.innerWidth / 2;
      const fallbackAnchorClientY =
        anchorClientRect
          ? selection.placement === 'top'
            ? anchorClientRect.top
            : anchorClientRect.top + anchorClientRect.height
          : window.innerHeight / 2;

      setSelectedExcerpt({
        text: normalizedText,
        source,
        blockId: selection.blockId,
        blockIds: selection.blockIds,
        pageRange: selection.pageRange,
        incompleteCrossPageTextLayer: selection.incompleteCrossPageTextLayer,
        structuredBlocks: selection.structuredBlocks,
        sectionPath: selection.sectionPath,
        createdAt: Date.now(),
        anchorClientX: Number.isFinite(selection.anchorClientX)
          ? selection.anchorClientX
          : fallbackAnchorClientX,
        anchorClientY: Number.isFinite(selection.anchorClientY)
          ? selection.anchorClientY
          : fallbackAnchorClientY,
        anchorClientRect,
        placement: selection.placement,
        pdfLocation: selection.pdfLocation && { ...selection.pdfLocation, ...attachmentSource(currentDocument) },
      });
      resetSelectedExcerptTranslationState();
      setStatusMessage(
        source === 'pdf'
          ? lRef.current('已选中 PDF 划词', 'Selected text from the PDF')
          : lRef.current('已选中结构块文本', 'Selected text from the structured block'),
      );
    }, [
      currentDocument,
      lRef,
      lastCapturedSelectionRef,
      resetSelectedExcerptTranslationState,
      setSelectedExcerpt,
      setStatusMessage,
      settings.enableSelectionTranslation,
    ]);
  const handleAppendSelectedExcerptToQa = useCallback((excerptOverride?: SelectedExcerpt) => {
      const excerpt = excerptOverride ?? selectedExcerpt;
      if (!excerpt) {
        return;
      }

      const matchedBlock = excerpt.blockId ? blockById.get(excerpt.blockId) : undefined;
      const pageNumber =
        excerpt.pdfLocation?.pageNumber ??
        (matchedBlock ? matchedBlock.pageIndex + 1 : undefined);
      const pageRange = excerpt.pageRange;
      const pageLabel = pageRange
        ? pageRange.startPage === pageRange.endPage
          ? lRef.current(`第 ${pageRange.startPage} 页`, `Page ${pageRange.startPage}`)
          : lRef.current(
              `第 ${pageRange.startPage}–${pageRange.endPage} 页`,
              `Pages ${pageRange.startPage}–${pageRange.endPage}`,
            )
        : pageNumber ? lRef.current(`第 ${pageNumber} 页`, `Page ${pageNumber}`) : '';
      const locationParts = [
        pageLabel,
        excerpt.blockIds?.length
          ? excerpt.blockIds.join(', ')
          : excerpt.blockId ?? '',
      ].filter(Boolean);
      const locationMeta = locationParts.length > 0 ? ` [${locationParts.join(' · ')}]` : '';

      const excerptPrompt = lRef.current(
        `请结合这段摘录内容${locationMeta}回答：\n“${excerpt.text}”`,
        `Answer with this selected excerpt${locationMeta} in mind:\n"${excerpt.text}"`,
      );

      setQaInput((current) => (current.trim() ? `${current}\n\n${excerptPrompt}` : excerptPrompt));
      if (excerptOverride || !assistantDetached) {
        setAssistantActivePanel('chat');
      }
      bumpChatFocusSignal();
      setStatusMessage(lRef.current('已将摘录内容加入问答输入框', 'Added the selected excerpt to the QA input'));
    }, [
      assistantDetached,
      blockById,
      bumpChatFocusSignal,
      lRef,
      selectedExcerpt,
      setAssistantActivePanel,
      setQaInput,
      setStatusMessage,
    ]);
  const handleClearSelectedExcerpt = useCallback(() => {
      lastCapturedSelectionRef.current = null;
      autoTranslatedSelectionKeyRef.current = '';
      setSelectedExcerpt(null);
      resetSelectedExcerptTranslationState();
      setStatusMessage(lRef.current('已清除划词内容', 'Cleared the selected excerpt'));
    }, [
      autoTranslatedSelectionKeyRef,
      lRef,
      lastCapturedSelectionRef,
      resetSelectedExcerptTranslationState,
      setSelectedExcerpt,
      setStatusMessage,
    ]);
  useEffect(() => {
    if (
      !selectedExcerpt ||
      !settings.highlightSelectionTranslation ||
      !selectedExcerptTranslation.trim()
    ) {
      return;
    }

    if (selectedExcerpt.source === 'pdf') {
      const highlightTarget = createSelectionHighlightTarget(selectedExcerpt);

      if (highlightTarget) {
        setActivePdfHighlight(highlightTarget);
      }

      return;
    }

    const targetBlock = selectedExcerpt.blockId
      ? blockById.get(selectedExcerpt.blockId) ?? null
      : null;

    if (targetBlock) {
      activateBlock(targetBlock, '', {
        syncPdfHighlight: true,
        scrollPdfHighlight: false,
        syncBlockList: false,
      });
    }
  }, [
    activateBlock,
    blockById,
    createSelectionHighlightTarget,
    selectedExcerpt,
    selectedExcerptTranslation,
    setActivePdfHighlight,
    settings.highlightSelectionTranslation,
  ]);
  useEffect(() => {
    if (!selectedExcerpt) {
      return;
    }

    if (
      selectedExcerpt.origin === 'pdf-block'
        ? !settings.enablePdfParagraphTranslationPopover
        : !settings.enableSelectionTranslation
    ) {
      handleClearSelectedExcerpt();
    }
  }, [
    handleClearSelectedExcerpt,
    selectedExcerpt,
    settings.enablePdfParagraphTranslationPopover,
    settings.enableSelectionTranslation,
  ]);
  const handleCreateAnnotation = useCallback(
      (note: string) => {
        if (!activeBlock || !activeBlock.bbox) {
          setStatusMessage(lRef.current('请先选中一个可批注的结构块', 'Select an annotatable block first'));
          return;
        }

        const normalizedNote = note.trim();
        const quote = capAnnotationQuote(
          selectedExcerpt?.text.trim() || extractTextFromMineruBlock(activeBlock).slice(0, 240),
        );

        if (!normalizedNote && !quote) {
          setStatusMessage(lRef.current('批注内容不能为空', 'The annotation content cannot be empty'));
          return;
        }

        const now = Date.now();
        const nextAnnotation: PaperAnnotation = {
          ...attachmentSource(currentDocument),
          id: `annotation-${now}-${Math.random().toString(16).slice(2, 8)}`,
          blockId: activeBlock.blockId,
          blockType: activeBlock.type,
          pageIndex: activeBlock.pageIndex,
          bbox: activeBlock.bbox,
          bboxCoordinateSystem: activeBlock.bboxCoordinateSystem,
          bboxPageSize: activeBlock.bboxPageSize,
          note: normalizedNote,
          quote,
          createdAt: now,
          updatedAt: now,
        };

        setAnnotations((current) => [nextAnnotation, ...current]);
        setSelectedAnnotationId(nextAnnotation.id);
        setStatusMessage(
          lRef.current(
            `已创建批注并关联结构块 ${activeBlock.blockId}`,
            `Created an annotation linked to block ${activeBlock.blockId}`,
          ),
        );
      },
      [activeBlock, currentDocument, lRef, selectedExcerpt, setAnnotations, setSelectedAnnotationId, setStatusMessage],
    );
  const handleDeleteAnnotation = useCallback((annotationId: string) => {
      setAnnotations((current) => current.filter((annotation) => annotation.id !== annotationId));
      setSelectedAnnotationId((current) => (current === annotationId ? null : current));
      setStatusMessage(lRef.current('已删除批注', 'Deleted the annotation'));
    }, [lRef, setAnnotations, setSelectedAnnotationId, setStatusMessage]);
  const handleSelectAnnotation = useCallback(
      (annotationId: string) => {
        if (annotationId.startsWith('note-anchor:')) {
          const [, noteId, anchorId] = annotationId.split(':');
          const targetNote = notes.find((note) => note.id === noteId);
          const targetAnchor = targetNote?.anchors.find((anchor) => anchor.id === anchorId);

          if (!targetNote || !targetAnchor) {
            setStatusMessage(lRef.current('该 PDF 摘录已不存在', 'This PDF clip no longer exists'));
            return;
          }

          handleJumpToNoteAnchor(targetNote, targetAnchor);
          return;
        }

        if (annotationId.startsWith('note:')) {
          const noteId = annotationId.slice('note:'.length);
          const targetNote = notes.find((note) => note.id === noteId);

          if (!targetNote) {
            setStatusMessage(lRef.current('该 PDF 笔记已不存在', 'This PDF note no longer exists'));
            return;
          }

          handleJumpToNote(targetNote);
          return;
        }

        const targetAnnotation = annotations.find((annotation) => annotation.id === annotationId);

        if (!targetAnnotation) {
          return;
        }

        const targetBlock = blockById
          ? blockById.get(targetAnnotation.blockId)
          : flatBlocks.find((block) => block.blockId === targetAnnotation.blockId);

        if (!targetBlock) {
          setStatusMessage(lRef.current('该批注对应的结构块已不存在', 'The block linked to this annotation no longer exists'));
          return;
        }

        setSelectedAnnotationId(targetAnnotation.id);
        activateBlock(
          targetBlock,
          lRef.current(
            `已定位到批注 ${targetAnnotation.blockId}`,
            `Focused annotation ${targetAnnotation.blockId}`,
          ),
        );
      },
      [
        activateBlock,
        annotations,
        blockById,
        flatBlocks,
        handleJumpToNote,
        handleJumpToNoteAnchor,
        lRef,
        notes,
        setSelectedAnnotationId,
        setStatusMessage,
      ],
    );
  useEffect(() => {
    if (
      !selectedExcerpt ||
      selectedExcerpt.origin === 'pdf-block' ||
      !selectionTranslationConfigured ||
      !settings.enableSelectionTranslation ||
      !canUseOriginal(currentDocument) ||
      !settings.autoTranslateSelection
    ) {
      return;
    }

    // Keep the full captured excerpt; only skip the automatic translation request.
    if (selectedExcerpt.text.length > AUTO_TRANSLATE_SELECTION_MAX_CHARS) {
      return;
    }

    const autoTranslatedSelectionKey = `${selectedExcerpt.createdAt}:${selectedExcerpt.source}:${selectedExcerpt.text}`;

    if (autoTranslatedSelectionKeyRef.current === autoTranslatedSelectionKey) {
      return;
    }

    autoTranslatedSelectionKeyRef.current = autoTranslatedSelectionKey;
    void handleTranslateSelectedExcerpt(false);
  }, [
    autoTranslatedSelectionKeyRef,
    handleTranslateSelectedExcerpt,
    selectedExcerpt,
    selectionTranslationConfigured,
    currentDocument,
    settings.autoTranslateSelection,
    settings.enableSelectionTranslation,
  ]);
  useEffect(() => {
    if (!isActive) {
      return;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (isEditableTarget(event.target)) {
        return;
      }

      if (event.key === 'Escape') {
        clearSelection();
        handleClearSelectedExcerpt();
      }
    };

    window.addEventListener('keydown', handleKeyDown);

    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [clearSelection, handleClearSelectedExcerpt, isActive]);

  return { handleAppendSelectedExcerptToQa, handleClearSelectedExcerpt, handleCreateAnnotation, handleDeleteAnnotation, handleSelectAnnotation, handleTextSelect };
}

export type ReaderAnnotationsApi = ReturnType<typeof useReaderAnnotations>;
