import { resolvePdfLocator } from '../../../services/pdfLocators';
import { mapAnchorJump } from '../readerAttachments';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  JUMP_TO_NOTE_ANCHOR_EVENT,
  OPEN_GLOBAL_QA_SESSION_EVENT,
  OPEN_LIBRARY_PAPER_EVENT,
  OPEN_STANDALONE_PDF_EVENT,
  type JumpToNoteAnchorEventDetail,
  type OpenGlobalQaSessionEventDetail,
  type OpenLibraryPaperEventDetail,
} from '../../../app/appEvents';
import { selectLocalPdfSource } from '../../../services/desktop';
import { addLibraryAttachment } from '../../../services/library';
import { HOME_TAB_ID, useTabsStore } from '../../../stores/useTabsStore';
import type { LiteraturePaper } from '../../../types/library';
import { ATTACHMENT_KIND_TRANSLATED_PDF } from '../../../utils/libraryPaper';
import type { WorkspaceItem } from '../../../types/reader';
import type { TranslatedLanguageEditRequest } from '../../literature/hooks/useMetadataJobs';
import { newestPaperSnapshot } from '../../literature/nativePaperSnapshots';
import { emitNativePaperUpdated } from '../../literature/libraryEvents';
import { readPdfPageCount } from '../../literature/pdfPageCount';
import { createNativeLibraryWorkspaceItem } from '../readerShared';
import { confirmAction } from '../../../ui/confirmHost';
import { toast } from '../../../ui/toast';
import { normalizeNotePaperTarget } from '../../notes/notePaperTarget';
import type { useReaderFeedbackState } from './useReaderToastFeedback';
import type { useReaderLibrarySync } from './useReaderLibrarySync';
import type { LibrarySettings } from '../../../types/library';

function resolveNoteAnchorWorkspaceId(detail: JumpToNoteAnchorEventDetail) {
  const rawTarget = (
    detail.targetPaperId ||
    detail.anchorPaperId ||
    detail.notePaperId ||
    ''
  ).trim();

  return normalizeNotePaperTarget(rawTarget);
}

export function isNoteAnchorJumpForWorkspace(
  detail: JumpToNoteAnchorEventDetail | null,
  workspaceId: string,
) {
  return Boolean(detail && resolveNoteAnchorWorkspaceId(detail) === workspaceId);
}

type NavigationAndAttachOptions = {
  l: <T>(zh: T, en: T) => T;
  workspaceItemMap: Map<string, WorkspaceItem>;
  setSelectedLibraryItemId: React.Dispatch<React.SetStateAction<string | null>>;
  openTab: (documentId: string, title: string) => string;
  librarySettings: LibrarySettings | null;
  setNativeLibraryItems: React.Dispatch<React.SetStateAction<WorkspaceItem[]>>;
  handleOpenNativeLibraryPaper: (paper: LiteraturePaper) => void;
  handleOpenStandalonePdf: () => Promise<void>;
  activeReaderTabId: string;
} & Pick<ReturnType<typeof useReaderFeedbackState>, 'setError' | 'setStatusMessage'>
  & Pick<
  ReturnType<typeof useReaderLibrarySync>,
  'readPaperById' | 'rememberPaper' | 'notePaperCandidates' | 'latestPapers'
>;

export function useReaderNavigationAndAttach(options: NavigationAndAttachOptions) {
  const {
    l, setError, setStatusMessage, workspaceItemMap, setSelectedLibraryItemId, openTab,
    readPaperById, rememberPaper, librarySettings, setNativeLibraryItems,
    handleOpenNativeLibraryPaper, notePaperCandidates, latestPapers, handleOpenStandalonePdf,
    activeReaderTabId,
  } = options;
  const [translatedPdfAttachDraft, setTranslatedPdfAttachDraft] = useState<{ item: WorkspaceItem; sourcePath: string } | null>(null);
  const [translatedLanguageEditRequest, setTranslatedLanguageEditRequest] = useState<TranslatedLanguageEditRequest | null>(null);
  const clearTranslatedLanguageEdit = useCallback(() => setTranslatedLanguageEditRequest(null), []);
  const attachmentRequestSeqRef = useRef(0);
  const notePaperClickGenerationRef = useRef(0);
  const [attachmentRequest, setAttachmentRequest] = useState<{ requestId: number; paperId: string; attachmentId?: string }>();
  const issueAttachmentRequest = useCallback((paperId: string, attachmentId?: string) => {
    attachmentRequestSeqRef.current += 1;
    setAttachmentRequest({ requestId: attachmentRequestSeqRef.current, paperId, attachmentId });
  }, []);
  const handleAttachmentRequestHandled = useCallback((requestId: number) => {
    setAttachmentRequest((current) => (current?.requestId === requestId ? undefined : current));
  }, []);
  const [pendingNoteAnchorJump, setPendingNoteAnchorJump] =
    useState<JumpToNoteAnchorEventDetail | null>(null);

  const handlePendingNoteAnchorJumpHandled = useCallback((requestId?: string) => {
    setPendingNoteAnchorJump((current) =>
      !requestId || current?.requestId === requestId ? null : current,
    );
  }, []);

  // 持久化标签页按需解析：只对已打开且尚未恢复的 native-library 标签按 id
  // 单条查询，不再在启动时拉取并构造全库 workspaceItemMap。
  const anchorJumpGeneration = useRef(0);
  const openNoteAnchorJump = useCallback(
    async (detail: JumpToNoteAnchorEventDetail) => {
      const generation = ++anchorJumpGeneration.current;
      setPendingNoteAnchorJump(null);
      const workspaceId = resolveNoteAnchorWorkspaceId(detail);

      if (!workspaceId) {
        const message = l('该引用没有关联文献，无法定位', 'This reference is not linked to a paper.');
        setError(message);
        setStatusMessage(message);
        return;
      }

      const paperId = workspaceId.slice('native-library:'.length);
      let pendingDetail: JumpToNoteAnchorEventDetail = { ...detail, targetPaperId: workspaceId };
      if (workspaceId.startsWith('native-library:') && detail.jumpSource !== 'agent-rag') {
        try {
          const mapping = await resolvePdfLocator(paperId, detail.noteId, detail.anchorId);
          if (generation !== anchorJumpGeneration.current) return;
          pendingDetail = mapAnchorJump(pendingDetail, mapping);
        } catch {
          if (generation === anchorJumpGeneration.current) {
            setError(l('无法核对引用来源，请重试', 'Could not verify the reference source. Retry the jump.'));
          }
          return;
        }
      }

      const existingItem = workspaceItemMap.get(workspaceId);
      if (existingItem) {
        setSelectedLibraryItemId(existingItem.workspaceId);
        openTab(existingItem.workspaceId, existingItem.title);
        setPendingNoteAnchorJump(pendingDetail);
        return;
      }

      if (!workspaceId.startsWith('native-library:')) {
        const message = l('暂不支持自动打开该引用来源', 'This reference source cannot be opened automatically yet.');
        setError(message);
        setStatusMessage(message);
        return;
      }

      try {
        // 单条查询：不拉取、也不覆盖全库快照，避免 1000 条截断影响窗口外文献。
        const paper = await readPaperById(paperId);
        if (generation !== anchorJumpGeneration.current) return;
        const workspaceItem = paper
          ? createNativeLibraryWorkspaceItem(rememberPaper(paper), librarySettings?.storageDir)
          : null;

        if (!workspaceItem) {
          const message = l('没有找到该引用对应的可打开 PDF', 'No openable PDF was found for this reference.');
          setError(message);
          setStatusMessage(message);
          return;
        }

        setNativeLibraryItems((current) => [
          workspaceItem,
          ...current.filter((item) => item.workspaceId !== workspaceItem.workspaceId),
        ]);
        setSelectedLibraryItemId(workspaceItem.workspaceId);
        openTab(workspaceItem.workspaceId, workspaceItem.title);
        setPendingNoteAnchorJump(pendingDetail);
      } catch (nextError) {
        if (generation !== anchorJumpGeneration.current) return;
        const message =
          nextError instanceof Error
            ? nextError.message
            : l('打开引用来源失败', 'Failed to open the reference source.');
        setError(message);
        setStatusMessage(message);
      }
    },
    [l, librarySettings?.storageDir, openTab, readPaperById, rememberPaper, setError, setNativeLibraryItems, setSelectedLibraryItemId, setStatusMessage, workspaceItemMap],
  );

  const handleOpenLibraryPaperFromShelf = useCallback(
    (paper: LiteraturePaper) => {
      notePaperClickGenerationRef.current += 1;
      issueAttachmentRequest(paper.id);
      handleOpenNativeLibraryPaper(rememberPaper(paper));
    },
    [handleOpenNativeLibraryPaper, issueAttachmentRequest, rememberPaper],
  );

  const handleNotePaperClick = useCallback(
    async (paperId: string) => {
      const normalizedPaperId = paperId.trim();

      if (!normalizedPaperId) {
        return;
      }

      const generation = notePaperClickGenerationRef.current + 1;
      notePaperClickGenerationRef.current = generation;

      const openPaper = (paper: LiteraturePaper) => {
        const workspaceItem = createNativeLibraryWorkspaceItem(rememberPaper(paper), librarySettings?.storageDir);

        if (!workspaceItem) {
          const message = l('这篇文献缺少可打开的 PDF 附件', 'This paper has no openable PDF attachment');
          setError(message);
          setStatusMessage(message);
          return false;
        }

        setNativeLibraryItems((current) => [
          workspaceItem,
          ...current.filter((item) => item.workspaceId !== workspaceItem.workspaceId),
        ]);
        setSelectedLibraryItemId(workspaceItem.workspaceId);
        openTab(workspaceItem.workspaceId, workspaceItem.title);
        return true;
      };

      const cachedPaper = notePaperCandidates.find((paper) => paper.id === normalizedPaperId);
      if (cachedPaper && openPaper(cachedPaper)) {
        return;
      }

      try {
        const paper = await readPaperById(normalizedPaperId);
        if (generation !== notePaperClickGenerationRef.current) {
          return;
        }

        if (!paper || !openPaper(paper)) {
          const message = l('没有找到该引用对应的文献', 'No paper was found for this reference.');
          setError(message);
          setStatusMessage(message);
        }
      } catch (nextError) {
        if (generation !== notePaperClickGenerationRef.current) {
          return;
        }
        const message =
          nextError instanceof Error
            ? nextError.message
            : l('打开引用文献失败', 'Failed to open the referenced paper.');
        setError(message);
        setStatusMessage(message);
      }
    },
    [
      l,
      librarySettings?.storageDir,
      notePaperCandidates,
      openTab,
      readPaperById,
      rememberPaper,
      setError,
      setNativeLibraryItems,
      setSelectedLibraryItemId,
      setStatusMessage,
    ],
  );

  // 阅读器内为当前文献附加翻译版 PDF（retainpdf 输出），附加后同步更新打开的文档与文献库视图
  const handleReaderAttachTranslatedPdf = useCallback(
    async (item: WorkspaceItem): Promise<boolean> => {
      if (item.source !== 'native-library') {
        return false;
      }

      setError('');

      try {
        const source = await selectLocalPdfSource();
        const sourcePath = source?.kind === 'local-path' ? source.path : '';

        if (!sourcePath) {
          return false;
        }
        setTranslatedPdfAttachDraft({ item, sourcePath });
        return true;
      } catch (nextError) {
        const message = nextError instanceof Error
          ? nextError.message
          : l('附加翻译版 PDF 失败', 'Failed to attach the translated PDF');
        setError(message);
        setStatusMessage(message);
        return false;
      }
    },
    [
      l,
      setError,
      setStatusMessage,
    ],
  );

  const handleConfirmReaderTranslatedPdfLanguage = useCallback(async (language: string | null) => {
    if (!translatedPdfAttachDraft) return;
    const { item, sourcePath } = translatedPdfAttachDraft;
    try {
      const [originalPages, translatedPages] = await Promise.all([
        item.localPdfPath ? readPdfPageCount(item.localPdfPath) : Promise.resolve(null),
        readPdfPageCount(sourcePath),
      ]);
      if (originalPages && translatedPages && originalPages !== translatedPages) {
        const proceed = await confirmAction({
          title: l('翻译版 PDF 页数与原文不一致', 'Translated PDF page count differs'),
          description: l(
            `翻译版 PDF 页数（${translatedPages} 页）与原版（${originalPages} 页）不一致，对照阅读时页码可能错位。仍要附加吗？`,
            `The translated PDF has ${translatedPages} pages, but the original has ${originalPages}. Page alignment in compare mode may be off. Attach anyway?`,
          ),
        });
        if (!proceed) { setTranslatedPdfAttachDraft(null); return; }
      }
      const { attachmentOutcome, ...updatedPaper } = await addLibraryAttachment({
        paperId: item.itemKey, sourcePath, kind: ATTACHMENT_KIND_TRANSLATED_PDF, language,
      });
      emitNativePaperUpdated(updatedPaper);
      setTranslatedPdfAttachDraft(null);
      setError('');
      if (attachmentOutcome?.status === 'duplicate') {
        const target = updatedPaper.attachments.find(attachment => attachment.id === attachmentOutcome.attachmentId);
        if (target && await confirmAction({
          title: l('这份译版已存在', 'This translated PDF already exists'),
          description: target.fileName,
          confirmLabel: l('设置这份译版的语言', 'Set language for this translated PDF'),
        })) {
          const paper = newestPaperSnapshot(latestPapers.current[updatedPaper.id], updatedPaper);
          setTranslatedLanguageEditRequest({ paper, attachmentId: target.id });
          useTabsStore.getState().setActiveTab(HOME_TAB_ID);
        }
      } else {
        toast({ tone: 'success', message: l('已附加翻译版 PDF', 'Translated PDF attached') });
      }
    } catch (nextError) {
      const message = nextError instanceof Error ? nextError.message : l('附加翻译版 PDF 失败', 'Failed to attach the translated PDF');
      setError(message);
      setStatusMessage(message);
      throw nextError;
    }
  }, [translatedPdfAttachDraft, setError, l, latestPapers, setStatusMessage]);

  useEffect(() => {
    const handleOpenStandalonePdfEvent = () => {
      void handleOpenStandalonePdf();
    };
    const handleOpenLibraryPaperEvent = (event: Event) => {
      const detail = (event as CustomEvent<OpenLibraryPaperEventDetail>).detail;
      if (!detail?.paperId) {
        return;
      }

      const { paperId, attachmentId } = detail;
      issueAttachmentRequest(paperId, attachmentId);
      void handleNotePaperClick(paperId);
    };
    const handleJumpToNoteAnchorEvent = (event: Event) => {
      const detail = (event as CustomEvent<JumpToNoteAnchorEventDetail>).detail;
      if (!detail?.noteId || !detail.anchorId) {
        return;
      }

      void openNoteAnchorJump(detail);
    };
    const handleOpenGlobalQaSessionEvent = (event: Event) => {
      const detail = (event as CustomEvent<OpenGlobalQaSessionEventDetail>).detail;
      if (!detail?.sessionId || activeReaderTabId) {
        return;
      }
      const targetPaperId = detail.anchorPaperId || detail.paperIds[0];
      if (!targetPaperId) {
        return;
      }
      void handleNotePaperClick(targetPaperId);
    };

    window.addEventListener(OPEN_STANDALONE_PDF_EVENT, handleOpenStandalonePdfEvent);
    window.addEventListener(OPEN_LIBRARY_PAPER_EVENT, handleOpenLibraryPaperEvent);
    window.addEventListener(JUMP_TO_NOTE_ANCHOR_EVENT, handleJumpToNoteAnchorEvent);
    window.addEventListener(OPEN_GLOBAL_QA_SESSION_EVENT, handleOpenGlobalQaSessionEvent);

    return () => {
      window.removeEventListener(OPEN_STANDALONE_PDF_EVENT, handleOpenStandalonePdfEvent);
      window.removeEventListener(OPEN_LIBRARY_PAPER_EVENT, handleOpenLibraryPaperEvent);
      window.removeEventListener(JUMP_TO_NOTE_ANCHOR_EVENT, handleJumpToNoteAnchorEvent);
      window.removeEventListener(OPEN_GLOBAL_QA_SESSION_EVENT, handleOpenGlobalQaSessionEvent);
    };
  }, [activeReaderTabId, handleNotePaperClick, handleOpenStandalonePdf, issueAttachmentRequest, openNoteAnchorJump]);

  return {
    handleReaderAttachTranslatedPdf, handleNotePaperClick, handlePendingNoteAnchorJumpHandled,
    handleOpenLibraryPaperFromShelf, translatedLanguageEditRequest, clearTranslatedLanguageEdit,
    attachmentRequest, handleAttachmentRequestHandled, pendingNoteAnchorJump,
    translatedPdfAttachDraft, setTranslatedPdfAttachDraft, handleConfirmReaderTranslatedPdfLanguage,
  };
}
