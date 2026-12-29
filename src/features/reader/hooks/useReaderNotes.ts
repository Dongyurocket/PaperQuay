import { attachmentSource, matchesAttachment } from '../readerAttachments';
import { confirmAction } from '../../../ui/confirmHost';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  createNote as createStoredNote,
  deleteNote as deleteStoredNote,
  listAllNotes,
  type NoteMutationOptions,
  updateNote as updateStoredNote,
} from '../../../services/notes';
import {
  emitJumpToNoteAnchor,
  NOTE_CHANGED_EVENT,
  type JumpToNoteAnchorEventDetail,
  type NoteChangedEventDetail,
} from '../../../app/appEvents';
import {
  listLocalZoteroRelatedNotes,
} from '../../../services/zotero';
import type {
  CreateNoteRequest,
  Note,
  NoteAnchor,
  UpdateNoteRequest,
} from '../../../types/notes';
import type {
  DocumentChatMessage,
  PositionedMineruBlock,
  SelectedExcerpt,
  TextSelectionPayload,
} from '../../../types/reader';
import {
  normalizeStructuredSelectedText,
} from '../documentReaderShared';
import {
  buildQuoteMarkdown as buildNoteQuoteMarkdown,
  createNoteAnchorFromSelection,
  titleFromText,
} from '../../notes/noteUtils';
import { isExcerptCard } from '../../notes/noteDistill';
import { noteAnchorDisplayText, noteDisplayTitle } from '../../notes/notesDisplay';
import { noteErrorMessage } from '../../notes/notesText';
import { distillExcerpt, reidentifyExcerptImage } from '../../../services/noteDistill';
import {
  buildDistillPreviewCommit,
  buildDistillPreviewGenerationInput,
  cancelDistillPreview,
  confirmDistillPreview,
  createDistillPreviewState,
  getDistillPreviewSource,
  markDistillPreviewProcessing,
  markDistillPreviewReady,
  updateDistillPreviewBlocks,
} from '../../notes/noteDistillPreview';
import type { DistillPreviewState } from '../../notes/noteDistillPreview';
import { getPdfBlockCropDataUrl } from '../../pdf/pdfBlockCrop';
import { isValidBBox } from '../../../utils/bbox';
import { isSamePaperId } from '../../../shared/paperIdentity.cjs';
import { loadQaModelPreset } from '../../../services/modelPresets';
import { resolveNoteDistillOutputLanguage } from '../readerShared';
import { buildQaNoteAppendPatch, buildQaNoteContent } from '../readerQaNote';
import { formatQaSessionAsMarkdown } from '../readerQaCommands';
import {
  buildPendingNoteAnchorInsert,
  buildNoteAnchorJumpDetail,
  buildNotePdfHighlightTarget,
  buildSelectedExcerptNoteCreateRequest,
  isNoteEventRecord,
  resolveNoteAnchorJumpTarget,
  resolveAgentCitationJumpTarget,
  resolveReaderNoteAnchorTarget,
  resolveNoteAnchorWorkspaceId,
  sortReaderNotes,
} from '../documentReaderNotes';



import type { ReaderTabState } from './readerTabContext';
import type { ReaderDocumentApi } from './useReaderDocument';

export function useReaderNotes(state: ReaderTabState, documentApi: ReaderDocumentApi) {
  const { activeNoteId, activeQaSession, currentDocument, distillPreview, distillPreviewAppendTarget, distillVisionAvailable, flatBlocks, lRef, locale, notes, onPendingNoteAnchorJumpHandled, pdfOpenFailed, pdfSource, pendingBlockAnchorJump, pendingNoteAnchorJump, qaExternalSession, qaGlobalSessions, qaSessions, readerNoteEditorSourceId, restoringDocumentBlocks, selectedExcerpt, selectedQaSessionId, selectionDistilling, setActiveBlockId, setActiveNoteId, setActivePdfHighlight, setAssistantActivePanel, setDistillPreview, setDistillPreviewAppendTarget, setDistillVisionAvailable, setDistillVisionBusy, setHoveredBlockId, setNotes, setNotesError, setNotesLoading, setNotesSaving, setPdfHighlightSignal, setPendingBlockAnchorJump, setPendingNoteAnchorInsert, setReaderNoteExternalUpdate, setSelectedAnnotationId, setSelectedExcerpt, setSelectionDistilling, setStatusMessage, setWorkspaceStage, setZoteroRelatedNotes, setZoteroRelatedNotesError, setZoteroRelatedNotesLoading, settings, zoteroLocalDataDir } = state;
  const { activateBlock, blockById, pdfDocumentError, pdfPageCount, resetSelectedExcerptTranslationState } = documentApi;

  // 连续刷新（NOTE_CHANGED 事件可能连发）时丢弃旧请求的晚到分页结果。
  const notesReloadGenerationRef = useRef(0);
  // Synchronous lock also covers StrictMode effects and clicks before React rerenders.
  const distillOperationRef = useRef<symbol | null>(null);
  const distillCommittingRef = useRef(false);
  const distillAbortControllerRef = useRef<AbortController | null>(null);
  const distillPreviewRef = useRef<DistillPreviewState | null>(distillPreview);
  distillPreviewRef.current = distillPreview;
  const mountedRef = useRef(true);
  const [distillCommitting, setDistillCommitting] = useState(false);

  const abortActiveDistill = useCallback(() => {
    const controller = distillAbortControllerRef.current;
    if (controller) {
      distillAbortControllerRef.current = null;
      controller.abort();
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      queueMicrotask(() => {
        if (!mountedRef.current) {
          distillOperationRef.current = null;
          abortActiveDistill();
        }
      });
    };
  }, [abortActiveDistill]);

  const handlePatchDistillPreview = useCallback((patch: Partial<DistillPreviewState>) => {
    if (distillPreviewRef.current) {
      distillPreviewRef.current = { ...distillPreviewRef.current, ...patch };
    }
    setDistillPreview((current) => {
      const next = current ? { ...current, ...patch } : current;
      distillPreviewRef.current = next;
      return next;
    });
  }, [setDistillPreview]);

  const reloadNotes = useCallback(async () => {
      const generation = notesReloadGenerationRef.current + 1;
      notesReloadGenerationRef.current = generation;
      setNotesLoading(true);
      setNotesError('');

      try {
        // 不再静默截断到 1000 条：按 notes_list 的分页一直取到短页。
        const nextNotes = await listAllNotes({}, {
          onPage: (_page, accumulated) => {
            if (notesReloadGenerationRef.current !== generation) return;
            setNotes(accumulated);
          },
        });
        if (notesReloadGenerationRef.current !== generation) return;

        setNotes(nextNotes);
        setReaderNoteExternalUpdate((current) =>
          current && nextNotes.some((note) => note.id === current.id) ? current : null,
        );
        setActiveNoteId((current) =>
          current && nextNotes.some((note) => note.id === current)
            ? current
            : nextNotes[0]?.id ?? null,
        );
      } catch (nextError) {
        if (notesReloadGenerationRef.current !== generation) return;
        setNotes([]);
        setActiveNoteId(null);
        setNotesError(
          nextError instanceof Error
            ? nextError.message
            : lRef.current('加载笔记失败', 'Failed to load notes'),
        );
      } finally {
        if (notesReloadGenerationRef.current === generation) setNotesLoading(false);
      }
    }, [lRef, setActiveNoteId, setNotes, setNotesError, setNotesLoading, setReaderNoteExternalUpdate]);
  const handleSelectNote = useCallback((note: Note) => {
      setActiveNoteId(note.id);
      setAssistantActivePanel('notes');
    }, [setActiveNoteId, setAssistantActivePanel]);
  const handleJumpToNote = useCallback((note: Note) => {
      setActiveNoteId(note.id);
      setSelectedAnnotationId(null);
      setWorkspaceStage('reading');
      setAssistantActivePanel('notes');

      if (note.paperId && !isSamePaperId(note.paperId, currentDocument.workspaceId)) {
        setStatusMessage(lRef.current('该笔记属于其他文献，请先打开对应文献', 'This note belongs to another paper. Open that paper first.'));
        return;
      }

      if (!matchesAttachment(currentDocument, note.pdfLocation ?? note)) {
        setStatusMessage(lRef.current('请核对笔记的来源版本', 'Check the source version of this note'));
        return;
      }
      const highlightTarget = buildNotePdfHighlightTarget(note);

      if (!highlightTarget) {
        setStatusMessage(lRef.current('该笔记没有绑定 PDF 位置', 'This note is not linked to a PDF location'));
        return;
      }

      setActivePdfHighlight(highlightTarget);
      setPdfHighlightSignal((current) => current + 1);
      setStatusMessage(
        lRef.current(
          `已定位到笔记：${noteDisplayTitle(note.title, lRef.current)}`,
          `Located note: ${noteDisplayTitle(note.title, lRef.current)}`,
        ),
      );
    }, [
      currentDocument,
      lRef,
      setActiveNoteId,
      setActivePdfHighlight,
      setAssistantActivePanel,
      setPdfHighlightSignal,
      setSelectedAnnotationId,
      setStatusMessage,
      setWorkspaceStage,
    ]);
  const applyNoteAnchorJump = useCallback((detail: JumpToNoteAnchorEventDetail) => {
      if (!matchesAttachment(currentDocument, detail.pdfLocation ?? detail)) {
        setStatusMessage(lRef.current('旧版来源待确认，请核对引用文件', 'Check the source PDF for this historical reference'));
        return true;
      }
      const agentRagJump = detail.jumpSource === 'agent-rag';
      const label = detail.anchorLabel
        ? noteAnchorDisplayText(detail.anchorLabel, lRef.current)
        : detail.noteTitle
          ? noteDisplayTitle(detail.noteTitle, lRef.current)
          : lRef.current('未命名引用', 'Untitled reference');
      if ((agentRagJump || currentDocument.activeAttachmentId) && pdfPageCount === 0) return false;
      if (detail.pageIndex != null && pdfPageCount > 0 && (detail.pageIndex < 0 || detail.pageIndex >= pdfPageCount)) {
        setStatusMessage(lRef.current('引用页码超出当前 PDF 范围', 'Reference page is outside this PDF'));
        return true;
      }
      if (agentRagJump && detail.blockId && restoringDocumentBlocks) return false;
      // Agent citations require the original block; unrelated same-page blocks are only a page fallback.
      const target = agentRagJump
        ? resolveAgentCitationJumpTarget(detail, flatBlocks, pdfPageCount)
        : resolveNoteAnchorJumpTarget(detail, detail.pdfLocation && !detail.blockId ? [] : flatBlocks);
      const { block: targetBlock, highlightTarget, shouldWaitForBlocks } = target;

      if ('invalidPage' in target && target.invalidPage) {
        setStatusMessage(lRef.current('引用页码超出当前 PDF 范围，无法定位片段', 'The reference page is outside this PDF; the excerpt could not be located'));
        return true;
      }

      if (!targetBlock && !highlightTarget) {
        // 有 blockId 说明该文献确有结构块，可能还没加载完成：挂起等待，flatBlocks 到位后自动重放。
        if (shouldWaitForBlocks) {
          setPendingBlockAnchorJump(detail);
          return false;
        }

        setStatusMessage(lRef.current('已打开文献，该引用缺少可用位置，无法定位片段', 'Paper opened; this reference has no usable location for the excerpt'));
        return agentRagJump;
      }

      setSelectedAnnotationId(null);
      setWorkspaceStage('reading');
      setPendingBlockAnchorJump((current) =>
        current?.requestId === detail.requestId ? null : current,
      );

      if (!agentRagJump) {
        setActiveNoteId(detail.noteId);
        setAssistantActivePanel('notes');
      }

      if (targetBlock) {
        activateBlock(
          targetBlock,
          lRef.current(`已定位到引用：${label}`, `Located reference: ${label}`),
        );
        if (agentRagJump && !targetBlock.bbox && highlightTarget) {
          setActivePdfHighlight(highlightTarget);
          setPdfHighlightSignal((current) => current + 1);
        }
        return true;
      }

      setActivePdfHighlight(highlightTarget);
      if (agentRagJump) {
        setActiveBlockId(null);
        setHoveredBlockId(null);
      }
      setPdfHighlightSignal((current) => current + 1);
      setStatusMessage(
        lRef.current(
          agentRagJump ? `已定位到页面，原片段暂不可定位：${label}` : `已定位到引用：${label}`,
          agentRagJump ? `Located page; the original excerpt is unavailable: ${label}` : `Located reference: ${label}`,
        ),
      );
      return true;
    }, [
      activateBlock,
      currentDocument,
      flatBlocks,
      lRef,
      pdfPageCount,
      restoringDocumentBlocks,
      setActiveBlockId,
      setActiveNoteId,
      setActivePdfHighlight,
      setAssistantActivePanel,
      setHoveredBlockId,
      setPdfHighlightSignal,
      setPendingBlockAnchorJump,
      setSelectedAnnotationId,
      setStatusMessage,
      setWorkspaceStage,
    ]);
  const handleJumpToNoteAnchor = useCallback((note: Note, anchor: NoteAnchor) => {
      const targetWorkspaceId = resolveNoteAnchorWorkspaceId(note, anchor);
      const detail = buildNoteAnchorJumpDetail(note, anchor);

      if (currentDocument.source === 'native-library' ||
          (targetWorkspaceId && !isSamePaperId(targetWorkspaceId, currentDocument.workspaceId))) {
        setActiveNoteId(note.id);
        setAssistantActivePanel('notes');
        emitJumpToNoteAnchor(detail);
        return;
      }

      applyNoteAnchorJump(detail);
    }, [applyNoteAnchorJump, currentDocument, setActiveNoteId, setAssistantActivePanel]);
  const handleCreateNote = useCallback(
      async (request: CreateNoteRequest) => {
        setNotesSaving(true);
        setNotesError('');

        try {
          const created = await createStoredNote(
            {
              ...request,
              paperId: request.paperId || currentDocument.workspaceId,
            },
            { sourceId: readerNoteEditorSourceId },
          );

          setNotes((current) => [created, ...current.filter((note) => note.id !== created.id)]);
          setReaderNoteExternalUpdate((current) => (current?.id === created.id ? null : current));
          setActiveNoteId(created.id);
          setAssistantActivePanel('notes');
          setStatusMessage(lRef.current('已创建笔记', 'Created note'));
          return created;
        } catch (nextError) {
          setNotesError(
            nextError instanceof Error
              ? nextError.message
              : lRef.current('创建笔记失败', 'Failed to create note'),
          );
          return null;
        } finally {
          setNotesSaving(false);
        }
      },
      [
        currentDocument.workspaceId,
        lRef,
        readerNoteEditorSourceId,
        setActiveNoteId,
        setAssistantActivePanel,
        setNotes,
        setNotesError,
        setNotesSaving,
        setReaderNoteExternalUpdate,
        setStatusMessage,
      ],
    );
  const handleCreateStandaloneNote = useCallback(() => {
      void handleCreateNote({
        paperId: currentDocument.workspaceId,
        type: 'standalone',
        title: lRef.current('新的阅读笔记', 'New Reading Note'),
        content: '',
        tags: [],
        color: '#f3f4f6',
      });
    }, [currentDocument.workspaceId, handleCreateNote, lRef]);
  const handleUpdateNote = useCallback(async (
      noteId: string,
      patch: UpdateNoteRequest,
      options: NoteMutationOptions = {},
    ) => {
      setNotesSaving(true);
      setNotesError('');
      let savedNote: Note | undefined;

      try {
        const updated = await updateStoredNote(noteId, patch, {
          ...options,
          sourceId: options.sourceId ?? readerNoteEditorSourceId,
        });
        savedNote = updated;

        setNotes((current) =>
          sortReaderNotes(current.map((note) => (note.id === updated.id ? updated : note))),
        );
        setReaderNoteExternalUpdate((current) => (current?.id === updated.id ? null : current));
        setStatusMessage(lRef.current('已保存笔记', 'Saved note'));
      } catch (nextError) {
        setNotesError(
          nextError instanceof Error
            ? nextError.message
            : lRef.current('保存笔记失败', 'Failed to save note'),
        );
        if (options.expectedUpdatedAt !== undefined) throw nextError;
      } finally {
        setNotesSaving(false);
      }
      return savedNote;
    }, [
      lRef,
      readerNoteEditorSourceId,
      setNotes,
      setNotesError,
      setNotesSaving,
      setReaderNoteExternalUpdate,
      setStatusMessage,
    ]);
  const handleAddSelectionToNote = useCallback(async (excerptOverride?: SelectedExcerpt) => {
      const excerpt = excerptOverride ?? selectedExcerpt;

      if (!excerpt?.text.trim() && !excerpt?.image) {
        setStatusMessage(lRef.current('请先在 PDF 或正文中划词', 'Select text in the PDF or document first'));
        return;
      }

      const anchor = createNoteAnchorFromSelection(excerpt, currentDocument.workspaceId, currentDocument.title);
      let targetNote = resolveReaderNoteAnchorTarget(notes, activeNoteId);

      if (!targetNote) {
        targetNote = await handleCreateNote(
          buildSelectedExcerptNoteCreateRequest({
            paperId: currentDocument.workspaceId,
            selectedExcerpt: excerpt,
            title: titleFromText(excerpt.text, lRef.current('新的阅读笔记', 'New Reading Note')),
          }),
        );

        if (!targetNote) {
          return;
        }
      }

      setActiveNoteId(targetNote.id);
      setAssistantActivePanel('notes');
      const request = buildPendingNoteAnchorInsert(targetNote.id, anchor);
      request.image = excerpt.image;
      setPendingNoteAnchorInsert(request);
      setStatusMessage(lRef.current('已插入当前笔记，保存后同步定位', 'Inserted into the current note. Save to sync the reference.'));
    }, [
      activeNoteId,
      currentDocument.title,
      currentDocument.workspaceId,
      handleCreateNote,
      lRef,
      notes,
      selectedExcerpt,
      setActiveNoteId,
      setAssistantActivePanel,
      setPendingNoteAnchorInsert,
      setStatusMessage,
    ]);
  const activeExcerptCard = (() => {
      const target = resolveReaderNoteAnchorTarget(notes, activeNoteId);
      return isExcerptCard(target) ? target : null;
    })();
  const handleDistillSelectionToNote = useCallback(async (options?: {
      excerpt?: SelectedExcerpt;
      appendToActiveCard?: boolean;
    }) => {
      const excerpt = options?.excerpt ?? selectedExcerpt;

      if (!excerpt?.text.trim()) {
        setStatusMessage(lRef.current('请先在 PDF 或正文中划词', 'Select text in the PDF or document first'));
        return;
      }
      const appendTarget = options?.appendToActiveCard
        ? (() => {
            const target = resolveReaderNoteAnchorTarget(notes, activeNoteId);
            return isExcerptCard(target) ? target : null;
          })()
        : null;
      if (selectionDistilling || distillPreview) return;
      setDistillPreviewAppendTarget(appendTarget);
      setDistillPreview(createDistillPreviewState({ selectedExcerpt: excerpt, appendTarget }));
      try {
        const model = await loadQaModelPreset();
        setDistillVisionAvailable(model?.supportsVision === true);
      } catch {
        setDistillVisionAvailable(false);
      }
    }, [
      activeNoteId,
      distillPreview,
      lRef,
      notes,
      selectedExcerpt,
      selectionDistilling,
      setDistillPreview,
      setDistillPreviewAppendTarget,
      setDistillVisionAvailable,
      setStatusMessage,
    ]);
  const distillPreviewBlock = useMemo(
      (): PositionedMineruBlock | null => {
        const excerpt = distillPreview?.selectedExcerpt;
        const block = excerpt?.blockId ? blockById.get(excerpt.blockId) : null;
        if (block && isValidBBox(block.bbox)) return block;
        const location = excerpt?.pdfLocation;
        if (!location || !isValidBBox(location.bbox)) return null;
        return {
          blockId: excerpt.blockId ?? 'distill-selection',
          blockIndex: 0,
          pageIndex: location.pageNumber - 1,
          type: 'paragraph',
          content: excerpt.text,
          bbox: location.bbox,
          bboxCoordinateSystem: location.bboxCoordinateSystem,
          bboxPageSize: location.bboxPageSize,
        };
      },
      [blockById, distillPreview],
    );
  const canReidentifyDistillPreview = Boolean(
      distillPreview &&
        (distillPreview.selectedExcerpt.blockIds?.length ?? 0) <= 1 &&
        distillVisionAvailable &&
        pdfSource &&
        isValidBBox(distillPreviewBlock?.bbox),
    );
  const reidentifiableDistillBlockIds = useMemo(() => (
      distillVisionAvailable && pdfSource
        ? (distillPreview?.selectedExcerpt.structuredBlocks ?? [])
            .filter((block) => (block.blockType === 'equation' || block.blockType === 'table')
              && isValidBBox(blockById.get(block.blockId)?.bbox))
            .map((block) => block.blockId)
        : []
    ), [blockById, distillPreview, distillVisionAvailable, pdfSource]);
  const generateDistillDraft = useCallback((preview: DistillPreviewState, signal?: AbortSignal) => {
      const anchor = createNoteAnchorFromSelection(
        getDistillPreviewSource(preview),
        currentDocument.workspaceId,
        currentDocument.title,
      );
      const input = buildDistillPreviewGenerationInput(preview, distillPreviewAppendTarget);
      return distillExcerpt({
        text: input.text,
        blocks: input.blocks,
        sectionPath: input.sectionPath,
        distillMode: input.distillMode,
        userFocus: input.userFocus,
        appendContext: input.appendContext,
        paperTitle: currentDocument.title,
        pageLabel: anchor.label,
        outputLanguage: resolveNoteDistillOutputLanguage(settings),
      }, signal);
    }, [currentDocument.title, currentDocument.workspaceId, distillPreviewAppendTarget, settings]);
  const handleGenerateDistillPreview = useCallback(async () => {
      const latestPreview = distillPreviewRef.current;
      if (!latestPreview || !latestPreview.sourceText.trim() || distillOperationRef.current) return;
      const operation = Symbol('distill');
      const controller = new AbortController();
      distillOperationRef.current = operation;
      abortActiveDistill();
      distillAbortControllerRef.current = controller;
      setSelectionDistilling(true);
      setDistillPreview((current) => (current ? markDistillPreviewProcessing(current) : current));
      try {
        const distilled = await generateDistillDraft(latestPreview, controller.signal);
        if (distillOperationRef.current !== operation || controller.signal.aborted) return;
        setDistillPreview((current) =>
          current?.selectedExcerpt === latestPreview.selectedExcerpt
            ? markDistillPreviewReady(current, {
                ...distilled,
                sourceText: current.sourceText,
                aiEnhanced: current.aiEnhanced,
              })
            : current,
        );
      } catch (error) {
        if (distillOperationRef.current !== operation || controller.signal.aborted) return;
        // 提炼错误已带稳定码，界面只显示双语映射，不回显后端原始 message。
        setStatusMessage(noteErrorMessage(error, lRef.current));
        setDistillPreview((current) => (current ? { ...current, phase: 'editing' } : current));
      } finally {
        if (distillAbortControllerRef.current === controller) {
          distillAbortControllerRef.current = null;
        }
        if (distillOperationRef.current === operation) {
          distillOperationRef.current = null;
          setSelectionDistilling(false);
        }
      }
    }, [abortActiveDistill, generateDistillDraft, lRef, setDistillPreview, setSelectionDistilling, setStatusMessage]);
  const handleReidentifyDistillPreview = useCallback(async (blockId?: string) => {
      const latestPreview = distillPreviewRef.current;
      if (!latestPreview || !pdfSource || distillOperationRef.current) return;
      const structuredBlock = blockId
        ? latestPreview.selectedExcerpt.structuredBlocks?.find((block) => block.blockId === blockId)
        : undefined;
      const targetBlock = blockId ? blockById.get(blockId) : distillPreviewBlock;
      if (!targetBlock || (blockId
        ? !reidentifiableDistillBlockIds.includes(blockId) || !latestPreview.activeBlockIds.includes(blockId)
        : !canReidentifyDistillPreview)) return;
      const operation = Symbol('reidentify');
      distillOperationRef.current = operation;
      abortActiveDistill();
      setSelectionDistilling(true);
      setDistillVisionBusy(true);
      setDistillPreview((current) => (current
        ? { ...current, phase: 'processing', blockReidentifyingId: blockId ?? null }
        : current));
      try {
        const imageDataUrl = await getPdfBlockCropDataUrl(pdfSource, targetBlock, { mode: 'ai' });
        if (!imageDataUrl) throw new Error('无法生成选区 PDF 切片。');
        const currentPreview = distillPreviewRef.current ?? latestPreview;
        const result = await reidentifyExcerptImage({
          text: structuredBlock
            ? currentPreview.blockSourceOverrides[structuredBlock.blockId] ?? structuredBlock.text
            : currentPreview.sourceText,
          imageDataUrl,
        });
        if (!result.reparsedText.trim()) throw new Error('视觉模型未返回可用的重识别内容。');
        if (distillOperationRef.current !== operation) return;
        setDistillPreview((current) => {
          if (!current) return current;
          const sourceBlockId = structuredBlock?.blockId
            ?? current.selectedExcerpt.structuredBlocks?.[0]?.blockId;
          const next = sourceBlockId
            ? updateDistillPreviewBlocks(current, {
                blockSourceOverrides: { ...current.blockSourceOverrides, [sourceBlockId]: result.reparsedText },
              })
            : { ...current, phase: 'editing' as const, sourceText: result.reparsedText };
          return {
            ...next,
            reidentifyRequested: true,
            aiEnhanced: true,
            fallbackNotice: null,
          };
        });
        setStatusMessage(lRef.current('已完成重识别，请生成提炼稿预览', 'Re-recognition finished. Generate the draft preview.'));
      } catch (error) {
        if (distillOperationRef.current !== operation) return;
        const fallbackNotice = lRef.current(
          `重识别失败，已回退纯文本提炼：${noteErrorMessage(error, lRef.current)}`,
          `Re-recognition failed; fell back to text-only distillation: ${noteErrorMessage(error, lRef.current)}`,
        );
        setDistillPreview((current) => (current
          ? {
              ...current,
              reidentifyRequested: false,
              fallbackNotice,
            }
          : current));
        const fallbackPreview = distillPreviewRef.current ?? latestPreview;
        const controller = new AbortController();
        abortActiveDistill();
        distillAbortControllerRef.current = controller;
        try {
          const fallback = await generateDistillDraft(fallbackPreview, controller.signal);
          if (distillOperationRef.current !== operation || controller.signal.aborted) return;
          setDistillPreview((current) =>
            current
              ? markDistillPreviewReady(current, {
                  ...fallback,
                  sourceText: current.sourceText,
                  aiEnhanced: current.aiEnhanced,
                  fallbackNotice,
                })
              : current,
          );
        } catch (fallbackError) {
          if (distillOperationRef.current !== operation || controller.signal.aborted) return;
          setStatusMessage(noteErrorMessage(fallbackError, lRef.current));
          setDistillPreview((current) => (current ? { ...current, phase: 'editing' } : current));
        } finally {
          if (distillAbortControllerRef.current === controller) {
            distillAbortControllerRef.current = null;
          }
        }
      } finally {
        if (distillOperationRef.current === operation) {
          distillOperationRef.current = null;
          setSelectionDistilling(false);
          setDistillVisionBusy(false);
          setDistillPreview((current) => (current ? { ...current, blockReidentifyingId: null } : current));
        }
      }
    }, [
      abortActiveDistill,
      canReidentifyDistillPreview,
      blockById,
      distillPreviewBlock,
      pdfSource,
      generateDistillDraft,
      reidentifiableDistillBlockIds,
      lRef,
      setDistillPreview,
      setDistillVisionBusy,
      setSelectionDistilling,
      setStatusMessage,
    ]);
  const commitDistillPreview = useCallback(async () => {
      const latestPreview = distillPreviewRef.current;
      if (!latestPreview || distillOperationRef.current || distillCommittingRef.current || !latestPreview.distilledText.trim()) return;
      const committed = buildDistillPreviewCommit({
        state: latestPreview,
        paperId: currentDocument.workspaceId,
        sourceTitle: currentDocument.title,
        appendTarget: distillPreviewAppendTarget,
        locale,
      });
      if (!committed) return;

      const operation = Symbol('commit-distill');
      distillOperationRef.current = operation;
      distillCommittingRef.current = true;
      setDistillCommitting(true);

      try {
        if (committed.kind === 'append') {
          const updated = await handleUpdateNote(committed.noteId, committed.patch);
          if (!updated) return;
          setStatusMessage(lRef.current('已追加提炼到当前摘录卡', 'Appended the distilled excerpt to the current card'));
        } else {
          const created = await handleCreateNote(committed.request);
          if (!created) return;
          setStatusMessage(lRef.current('已生成提炼式摘录卡', 'Created a distilled excerpt card'));
        }
        setDistillPreview((current) => (current ? confirmDistillPreview(current) : current));
        setDistillPreview(null);
        setDistillPreviewAppendTarget(null);
      } finally {
        if (distillOperationRef.current === operation) {
          distillOperationRef.current = null;
        }
        distillCommittingRef.current = false;
        setDistillCommitting(false);
      }
    }, [currentDocument.title, currentDocument.workspaceId, distillPreviewAppendTarget, handleCreateNote, handleUpdateNote, locale, lRef, setDistillPreview, setDistillPreviewAppendTarget, setStatusMessage]);
  const handleCancelDistillPreview = useCallback(() => {
      if (distillCommittingRef.current) return;
      distillOperationRef.current = null;
      abortActiveDistill();
      setSelectionDistilling(false);
      setDistillVisionBusy(false);
      setDistillPreview((current) => (current ? cancelDistillPreview(current) : current));
      setDistillPreview(null);
      setDistillPreviewAppendTarget(null);
      setStatusMessage(lRef.current('已取消提炼，未写入笔记', 'Distillation cancelled; no note was written'));
    }, [abortActiveDistill, lRef, setDistillPreview, setDistillPreviewAppendTarget, setDistillVisionBusy, setSelectionDistilling, setStatusMessage]);
  const handleAddBlockToNote = useCallback(
      (block: PositionedMineruBlock, selection: TextSelectionPayload) => {
        const normalizedText = normalizeStructuredSelectedText(selection.text || selection.image?.caption || selection.image?.alt || '');

        if (!normalizedText) {
          setStatusMessage(lRef.current('当前结构块没有可引用文本', 'This block has no text to cite.'));
          return;
        }

        const blockPdfLocation =
          selection.pdfLocation ??
          (block.bbox
            ? {
                pageNumber: block.pageIndex + 1,
                bbox: block.bbox,
                bboxCoordinateSystem: block.bboxCoordinateSystem,
                bboxPageSize: block.bboxPageSize,
              }
            : undefined);

        const nextExcerpt: SelectedExcerpt = {
          text: normalizedText,
          source: 'blocks',
          origin: 'pdf-block',
          blockId: selection.blockId ?? block.blockId,
          blockIds: selection.blockIds,
          pageRange: selection.pageRange,
          structuredBlocks: selection.structuredBlocks,
          sectionPath: selection.sectionPath,
          createdAt: Date.now(),
          anchorClientX: selection.anchorClientX,
          anchorClientY: selection.anchorClientY,
          anchorClientRect: selection.anchorClientRect,
          placement: selection.placement,
          pdfLocation: blockPdfLocation && { ...blockPdfLocation, ...attachmentSource(currentDocument) },
          image: selection.image,
        };

        setSelectedExcerpt(nextExcerpt);
        resetSelectedExcerptTranslationState();
        void handleAddSelectionToNote(nextExcerpt);
      },
      [currentDocument, handleAddSelectionToNote, lRef, resetSelectedExcerptTranslationState, setSelectedExcerpt, setStatusMessage],
    );
  const handlePendingNoteAnchorInsertHandled = useCallback((requestId: string) => {
      setPendingNoteAnchorInsert((current) =>
        current?.requestId === requestId ? null : current,
      );
    }, [setPendingNoteAnchorInsert]);
  const handleDeleteNote = useCallback(async (noteId: string) => {
      if (!await confirmAction({
        title: lRef.current('移至回收站？', 'Move note to Trash?'),
        description: lRef.current('可在 30 天内从回收站恢复。', 'You can restore this note within 30 days.'),
        danger: true,
      })) return;
      setNotesSaving(true);
      setNotesError('');

      try {
        await deleteStoredNote(noteId, { sourceId: readerNoteEditorSourceId });
        setReaderNoteExternalUpdate((current) => (current?.id === noteId ? null : current));
        setNotes((current) => {
          const nextNotes = current.filter((note) => note.id !== noteId);
          setActiveNoteId((activeId) => (activeId === noteId ? nextNotes[0]?.id ?? null : activeId));
          return nextNotes;
        });
        setStatusMessage(lRef.current('已删除笔记', 'Deleted note'));
      } catch (nextError) {
        setNotesError(
          nextError instanceof Error
            ? nextError.message
            : lRef.current('删除笔记失败', 'Failed to delete note'),
        );
      } finally {
        setNotesSaving(false);
      }
    }, [
      lRef,
      readerNoteEditorSourceId,
      setActiveNoteId,
      setNotes,
      setNotesError,
      setNotesSaving,
      setReaderNoteExternalUpdate,
      setStatusMessage,
    ]);
  const handleReaderNoteExternalUpdateApply = useCallback((note: Note) => {
      setReaderNoteExternalUpdate((current) => (current?.id === note.id ? null : current));
      setNotes((current) => {
        const exists = current.some((item) => item.id === note.id);
        const nextNotes = exists
          ? current.map((item) => (item.id === note.id ? note : item))
          : [note, ...current];

        return sortReaderNotes(nextNotes);
      });
      setActiveNoteId((current) => current ?? note.id);
    }, [setActiveNoteId, setNotes, setReaderNoteExternalUpdate]);
  const findQaSessionForNote = useCallback(
      (predicate: (item: NonNullable<typeof activeQaSession>) => boolean) => {
        const candidates = [
          ...qaSessions,
          ...qaGlobalSessions,
          ...(qaExternalSession ? [qaExternalSession] : []),
        ];
        return candidates.find(predicate) ?? activeQaSession;
      },
      [activeQaSession, qaExternalSession, qaGlobalSessions, qaSessions],
    );
  const handleSaveAssistantMessageAsNote = useCallback(
      (message: DocumentChatMessage) => {
        const session = findQaSessionForNote((item) =>
          item.messages.some((sessionMessage) => sessionMessage.id === message.id),
        );
        const messageIndex = session?.messages.findIndex((sessionMessage) => sessionMessage.id === message.id) ?? -1;
        const question =
          messageIndex >= 0
            ? [...(session?.messages.slice(0, messageIndex) ?? [])]
                .reverse()
                .find((sessionMessage) => sessionMessage.role === 'user' && sessionMessage.content.trim())
                ?.content.trim() ?? ''
            : '';
        const answer = message.content.trim();

        if (!answer) {
          setStatusMessage(lRef.current('这条 AI 回复还没有可保存的内容', 'This AI reply has no content to save yet'));
          return;
        }

        const content = [
          question ? `## Question\n\n${buildNoteQuoteMarkdown(question)}` : '',
          `## Answer\n\n${answer}`,
        ]
          .filter(Boolean)
          .join('\n\n');

        const noteContent = buildQaNoteContent({
          content,
          citations: message.citations ?? [],
          paperId: currentDocument.workspaceId,
          paperTitle: currentDocument.title,
          messageId: message.id,
          createdAt: message.createdAt,
          researchSkill: message.researchSkill,
        });

        void handleCreateNote({
          paperId: currentDocument.workspaceId,
          type: 'ai-chat',
          ...(message.researchSkill ? { pageKind: noteContent.pageKind } : {}),
          title: titleFromText(question || answer, lRef.current('AI 对话笔记', 'AI Chat Note')),
          content: noteContent.content,
          contentJson: noteContent.contentJson,
          anchors: noteContent.anchors,
          excerpt: question || undefined,
          aiChatId: session?.id ?? selectedQaSessionId,
          aiChatMessageIds: [message.id],
          tags: ['AI'],
          color: '#dbeafe',
        });
      },
      [
        currentDocument.workspaceId,
        currentDocument.title,
        findQaSessionForNote,
        handleCreateNote,
        lRef,
        selectedQaSessionId,
        setStatusMessage,
      ],
    );
  const handleAppendAssistantMessageToNote = useCallback(
      (message: DocumentChatMessage) => {
        const targetNote = resolveReaderNoteAnchorTarget(notes, activeNoteId);
        if (!targetNote) {
          handleSaveAssistantMessageAsNote(message);
          return;
        }
        const session = findQaSessionForNote((item) =>
          item.messages.some((sessionMessage) => sessionMessage.id === message.id),
        );
        const messageIndex = session?.messages.findIndex((sessionMessage) => sessionMessage.id === message.id) ?? -1;
        const question =
          messageIndex >= 0
            ? [...(session?.messages.slice(0, messageIndex) ?? [])]
                .reverse()
                .find((sessionMessage) => sessionMessage.role === 'user' && sessionMessage.content.trim())
                ?.content.trim() ?? ''
            : '';
        const answer = message.content.trim();
        if (!answer) {
          setStatusMessage(lRef.current('这条 AI 回复还没有可追加的内容', 'This AI reply has no content to append yet'));
          return;
        }
        const content = [
          question ? `## Question\n\n${buildNoteQuoteMarkdown(question)}` : '',
          `## Answer\n\n${answer}`,
        ]
          .filter(Boolean)
          .join('\n\n');
        const { patch } = buildQaNoteAppendPatch({
          note: targetNote,
          content,
          citations: message.citations ?? [],
          paperId: currentDocument.workspaceId,
          paperTitle: currentDocument.title,
          messageId: message.id,
          createdAt: message.createdAt,
        });
        void handleUpdateNote(targetNote.id, patch).then((updated) => {
          if (updated) {
            setActiveNoteId(updated.id);
            setAssistantActivePanel('notes');
            setStatusMessage(
              lRef.current(
                `已追加到笔记：${noteDisplayTitle(updated.title, lRef.current)}`,
                `Appended to note: ${noteDisplayTitle(updated.title, lRef.current)}`,
              ),
            );
          }
        });
      },
      [
        activeNoteId,
        currentDocument.title,
        currentDocument.workspaceId,
        findQaSessionForNote,
        handleSaveAssistantMessageAsNote,
        handleUpdateNote,
        lRef,
        notes,
        setActiveNoteId,
        setAssistantActivePanel,
        setStatusMessage,
      ],
    );
  const handleSaveSessionAsNote = useCallback(
      (sessionId?: string) => {
        const session = sessionId
          ? findQaSessionForNote((item) => item.id === sessionId)
          : activeQaSession;
        if (!session || session.messages.length === 0) {
          setStatusMessage(lRef.current('当前对话还没有可保存的消息', 'This chat session has no messages to save'));
          return;
        }
        const markdown = formatQaSessionAsMarkdown(session, currentDocument.title, locale);
        const allCitations = session.messages.flatMap((msg) => msg.citations ?? []);
        const noteContent = buildQaNoteContent({
          content: markdown,
          citations: allCitations,
          paperId: currentDocument.workspaceId,
          paperTitle: currentDocument.title,
          messageId: session.id,
          createdAt: session.updatedAt || Date.now(),
        });
        void handleCreateNote({
          paperId: currentDocument.workspaceId,
          type: 'ai-chat',
          title: session.title?.trim() || lRef.current('AI 对话记录', 'AI Chat Transcript'),
          content: noteContent.content,
          contentJson: noteContent.contentJson,
          anchors: noteContent.anchors,
          aiChatId: session.id,
          aiChatMessageIds: session.messages.map((msg) => msg.id),
          tags: ['AI'],
          color: '#dbeafe',
        });
      },
      [
        activeQaSession,
        currentDocument.title,
        currentDocument.workspaceId,
        findQaSessionForNote,
        handleCreateNote,
        lRef,
        locale,
        setStatusMessage,
      ],
    );
  useEffect(() => {
    if (currentDocument.source !== 'zotero-local' || !(currentDocument.itemKey ?? '').trim()) {
      setZoteroRelatedNotes?.([]);
      setZoteroRelatedNotesLoading?.(false);
      setZoteroRelatedNotesError?.('');
      return;
    }

    if (!(zoteroLocalDataDir ?? '').trim()) {
      setZoteroRelatedNotes?.([]);
      setZoteroRelatedNotesLoading?.(false);
      setZoteroRelatedNotesError?.('');
      return;
    }

    let cancelled = false;

    setZoteroRelatedNotesLoading?.(true);
    setZoteroRelatedNotesError?.('');

    void listLocalZoteroRelatedNotes({
      dataDir: zoteroLocalDataDir.trim(),
      itemKey: currentDocument.itemKey,
    })
      .then((nextNotes) => {
        if (cancelled) {
          return;
        }

        setZoteroRelatedNotes?.(nextNotes);
      })
      .catch((nextError) => {
        if (cancelled) {
          return;
        }

        setZoteroRelatedNotes?.([]);
        setZoteroRelatedNotesError?.(
          nextError instanceof Error
            ? nextError.message
            : lRef.current('加载 Zotero 关联笔记失败', 'Failed to load Zotero related notes'),
        );
      })
      .finally(() => {
        if (cancelled) {
          return;
        }

        setZoteroRelatedNotesLoading?.(false);
      });

    return () => {
      cancelled = true;
    };
  }, [
    currentDocument.itemKey,
    currentDocument.source,
    lRef,
    setZoteroRelatedNotes,
    setZoteroRelatedNotesError,
    setZoteroRelatedNotesLoading,
    zoteroLocalDataDir,
  ]);
  useEffect(() => {
    if (typeof setNotesLoading !== 'function') {
      return;
    }
    void reloadNotes();
  }, [reloadNotes, setNotesLoading]);
  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }
    const handleNoteChanged = (event: Event) => {
      const detail = (event as CustomEvent<NoteChangedEventDetail>).detail;
      if (!detail?.noteId) return;

      // 顶层外部同步桥已逐条广播受影响的笔记变更；纯文件夹树刷新信号无需触发阅读器侧栏全量重载。
      if (detail.noteId.startsWith('folder:') && detail.sourceId === 'external-write') {
        return;
      }

      if (detail.action === 'deleted') {
        setReaderNoteExternalUpdate((current) => (current?.id === detail.noteId ? null : current));
        setNotes((current) => {
          const nextNotes = current.filter((note) => note.id !== detail.noteId);
          setActiveNoteId((activeId) => (activeId === detail.noteId ? nextNotes[0]?.id ?? null : activeId));
          return nextNotes;
        });
        return;
      }

      if (!isNoteEventRecord(detail.note)) {
        void reloadNotes();
        return;
      }

      const nextNote = detail.note;
      const fromThisReaderSidebar = detail.sourceId === readerNoteEditorSourceId;
      const isCurrentEditorNote = activeNoteId === nextNote.id;

      if (isCurrentEditorNote && !fromThisReaderSidebar) {
        setReaderNoteExternalUpdate(nextNote);
        return;
      }

      if (fromThisReaderSidebar) {
        setReaderNoteExternalUpdate((current) => (current?.id === nextNote.id ? null : current));
      }

      setNotes((current) => {
        const exists = current.some((note) => note.id === nextNote.id);
        const nextNotes = exists
          ? current.map((note) => (note.id === nextNote.id ? nextNote : note))
          : [nextNote, ...current];

        return sortReaderNotes(nextNotes);
      });
      setActiveNoteId((current) => current ?? nextNote.id);
    };

    window.addEventListener(NOTE_CHANGED_EVENT, handleNoteChanged);
    return () => window.removeEventListener(NOTE_CHANGED_EVENT, handleNoteChanged);
  }, [
    activeNoteId,
    readerNoteEditorSourceId,
    reloadNotes,
    setActiveNoteId,
    setNotes,
    setReaderNoteExternalUpdate,
  ]);
  useEffect(() => {
    if (!pendingNoteAnchorJump) {
      return;
    }

    const targetWorkspaceId = (
      pendingNoteAnchorJump.targetPaperId ||
      pendingNoteAnchorJump.anchorPaperId ||
      pendingNoteAnchorJump.notePaperId ||
      ''
    ).trim();

    if (targetWorkspaceId && !isSamePaperId(targetWorkspaceId, currentDocument.workspaceId)) {
      return;
    }

    if (pdfOpenFailed || pdfDocumentError) {
      setStatusMessage(lRef.current('引用 PDF 不可用，无法定位片段；请检查附件后重试', 'The reference PDF is unavailable; check the attachment and retry'));
      onPendingNoteAnchorJumpHandled?.(pendingNoteAnchorJump.requestId);
      return;
    }

    if (!pdfSource) {
      return;
    }

    if (applyNoteAnchorJump(pendingNoteAnchorJump)) {
      onPendingNoteAnchorJumpHandled?.(pendingNoteAnchorJump.requestId);
    }
  }, [
    applyNoteAnchorJump,
    currentDocument.workspaceId,
    lRef,
    onPendingNoteAnchorJumpHandled,
    pdfDocumentError,
    pdfOpenFailed,
    pdfSource,
    pendingNoteAnchorJump,
    setStatusMessage,
  ]);
  useEffect(() => {
    if (!pendingBlockAnchorJump || flatBlocks.length === 0) {
      return;
    }

    if (applyNoteAnchorJump(pendingBlockAnchorJump)) {
      onPendingNoteAnchorJumpHandled?.(pendingBlockAnchorJump.requestId);
    }
  }, [
    applyNoteAnchorJump,
    flatBlocks.length,
    onPendingNoteAnchorJumpHandled,
    pendingBlockAnchorJump,
  ]);

  return { activeExcerptCard, applyNoteAnchorJump, canReidentifyDistillPreview, reidentifiableDistillBlockIds, commitDistillPreview, distillCommitting, distillPreviewBlock, handleAddBlockToNote, handleAddSelectionToNote, handleAppendAssistantMessageToNote, handleCancelDistillPreview, handleCreateNote, handleCreateStandaloneNote, handleDeleteNote, handleDistillSelectionToNote, handleGenerateDistillPreview, handleJumpToNote, handleJumpToNoteAnchor, handlePatchDistillPreview, handlePendingNoteAnchorInsertHandled, handleReaderNoteExternalUpdateApply, handleReidentifyDistillPreview, handleSaveAssistantMessageAsNote, handleSaveSessionAsNote, handleSelectNote, handleUpdateNote, reloadNotes };
}

export type ReaderNotesApi = ReturnType<typeof useReaderNotes>;
