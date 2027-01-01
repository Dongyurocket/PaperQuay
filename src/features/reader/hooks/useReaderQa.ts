import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { NoteMutationOptions } from '../../../services/notes';
import type { UpdateNoteRequest } from '../../../types/notes';
import { useReaderQaBridgeStore } from '../../../stores/useReaderQaBridgeStore';
import { resolveReaderNoteAnchorTarget } from '../documentReaderNotes';
import { noteDisplayTitle } from '../../notes/notesDisplay';
import { createPdfTextCache } from '../pdfTextCache';
import { ReaderTabBridgeState } from '../documentReaderShared';
import { buildReaderAssistantSidebarProps } from '../readerAssistantSidebarProps';
import type { ReaderTabState } from './readerTabContext';
import type { ReaderDocumentApi } from './useReaderDocument';
import type { ReaderSummaryApi } from './useReaderSummary';
import type { ReaderNotesApi } from './useReaderNotes';
import type { ReaderAnnotationsApi } from './useReaderAnnotations';
import { useQaSessions } from './useQaSessions';
import { useQaCitations } from './useQaCitations';
import { useQaStreaming } from './useQaStreaming';

export function useReaderQa(
  state: ReaderTabState,
  documentApi: ReaderDocumentApi,
  summaryApi: ReaderSummaryApi,
  notesApi: ReaderNotesApi,
  annotationsApi: ReaderAnnotationsApi,
) {
  const {
    activeResearchSkillId,
    setActiveResearchSkillId,
    activeNoteId,
    activeQaSession,
    aiConfigured,
    assistantActivePanel,
    chatFocusSignal,
    currentDocument,
    document,
    flatBlocks,
    l,
    lRef,
    lastDocumentSignatureRef,
    libraryCategories,
    libraryOperation,
    notePaperCandidates,
    notes,
    notesError,
    notesLoading,
    notesSaving,
    onBridgeStateChange,
    onNotePaperClick,
    onOpenPreferences,
    pdfTextCacheRef,
    pendingNoteAnchorInsert,
    qaAnswerRenderMode,
    qaAttachments,
    qaError,
    qaGlobalSessions,
    qaInput,
    qaMessages,
    qaModelPresets,
    qaRagEnabled,
    qaReasoningEffort,
    qaRetrievalMode,
    qaRunningSessionIds,
    qaScopeMode,
    qaScopePaperIds,
    qaSessions,
    readerLocaleText,
    readerNoteEditorSourceId,
    readerNoteExternalUpdate,
    retrievalCitations,
    retrievalMaxRounds,
    retrievalRound,
    retrievalSteps,
    retrievalTrace,
    screenshotBusy,
    selectedExcerpt,
    selectedQaPresetId,
    selectedQaSessionId,
    setAssistantActivePanel,
    setAssistantDetached,
    setQaAnswerRenderMode,
    setQaInput,
    setQaRagEnabled,
    setQaReasoningEffort,
    setQaRetrievalMode,
    setStatusMessage,
    setWorkspaceStage,
    settings,
    tabId,
  } = state;
  const {
    currentJsonName,
    currentPdfName,
    documentSource,
    handleCancelDocumentTranslation,
    handleClearTranslations,
    handleCloudParse,
    handleTranslateDocument,
    handleTranslateSelectedExcerpt,
    openDocumentItem,
    selectedExcerptError,
    selectedExcerptTranslating,
    selectedExcerptTranslation,
    translatedCount,
    translating,
  } = documentApi;
  const { handleGeneratePaperSummary } = summaryApi;
  const {
    handleAddSelectionToNote,
    handleAppendAssistantMessageToNote,
    handleCreateStandaloneNote,
    handleDeleteNote,
    handleJumpToNoteAnchor,
    handlePendingNoteAnchorInsertHandled,
    handleReaderNoteExternalUpdateApply,
    handleSaveAssistantMessageAsNote,
    handleSaveSessionAsNote,
    handleSelectNote,
    handleUpdateNote,
  } = notesApi;
  const { handleAppendSelectedExcerptToQa, handleClearSelectedExcerpt } = annotationsApi;

  const sessionsApi = useQaSessions(state);
  const citationsApi = useQaCitations(state, documentApi);
  const streamingApi = useQaStreaming(state, documentApi, summaryApi, sessionsApi);

  const {
    handleCreateQaSession,
    handleDeleteQaMessage,
    handleDeleteQaSession,
    handleExportQaSessionMarkdown,
    handleQaPresetChange,
    handleRefreshQaSessions,
    handleRenameQaSession,
    handleSearchQaSessions,
    handleSelectQaSession,
    qaScopePaperOptions,
    resolvePaperTitleByWorkspaceId,
    updateQaScope,
  } = sessionsApi;
  const {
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
  } = citationsApi;
  const {
    handleEditAndResendQaMessage,
    handleRegenerateQaMessage,
    handleStopQa,
    handleSubmitQa,
    resolveQaRequest,
  } = streamingApi;

  const activeNoteTarget = useMemo(
    () => resolveReaderNoteAnchorTarget(notes, activeNoteId),
    [activeNoteId, notes],
  );
  const activeNoteTitle = activeNoteTarget
    ? noteDisplayTitle(activeNoteTarget.title, l)
    : null;
  const selectedQaSessionLoading = Boolean(
    activeQaSession && qaRunningSessionIds.includes(activeQaSession.id),
  );

  const handleOpenFloatingAssistant = useCallback(() => {
    setAssistantDetached(true);
    if (assistantActivePanel === 'chat') {
      setAssistantActivePanel(null);
    }
    setWorkspaceStage('reading');
    setStatusMessage(
      lRef.current('文档问答已切换为独立浮动窗口', 'Moved document chat to a detached floating window'),
    );
  }, [assistantActivePanel, lRef, setAssistantActivePanel, setAssistantDetached, setStatusMessage, setWorkspaceStage]);

  const handleAttachAssistant = useCallback(() => {
    setAssistantDetached(false);
    setAssistantActivePanel('chat');
    setStatusMessage(lRef.current('文档问答已停靠回右侧面板', 'Docked document chat back to the right sidebar'));
  }, [lRef, setAssistantActivePanel, setAssistantDetached, setStatusMessage]);

  const handleAssistantQaSubmit = useCallback(
    (inputOverride?: string, onAccepted?: () => void) => {
      void handleSubmitQa(inputOverride, onAccepted);
    },
    [handleSubmitQa],
  );
  const handleAssistantSelectImageAttachments = useCallback(() => {
    void handleSelectQaAttachments('image');
  }, [handleSelectQaAttachments]);
  const handleAssistantSelectFileAttachments = useCallback(() => {
    void handleSelectQaAttachments('file');
  }, [handleSelectQaAttachments]);
  const handleAssistantCaptureScreenshot = useCallback(() => {
    void handleCaptureSystemScreenshotNative();
  }, [handleCaptureSystemScreenshotNative]);
  const handleAssistantCancelCaptureScreenshot = useCallback(() => {
    void handleCancelSystemScreenshotNative?.();
  }, [handleCancelSystemScreenshotNative]);
  const handleAssistantUpdateNote = useCallback(
    (noteId: string, patch: UpdateNoteRequest, options?: NoteMutationOptions) =>
      handleUpdateNote(noteId, patch, options),
    [handleUpdateNote],
  );
  const handleAssistantDeleteNote = useCallback(
    (noteId: string) => {
      void handleDeleteNote(noteId);
    },
    [handleDeleteNote],
  );
  const handleAssistantAddSelectionToNote = useCallback(() => {
    void handleAddSelectionToNote();
  }, [handleAddSelectionToNote]);
  const handleAssistantTranslateSelectedExcerpt = useCallback(() => {
    void handleTranslateSelectedExcerpt();
  }, [handleTranslateSelectedExcerpt]);
  const handleAssistantExportQaSessionMarkdown = useCallback(
    (sessionId?: string) => {
      void handleExportQaSessionMarkdown(sessionId);
    },
    [handleExportQaSessionMarkdown],
  );

  // 侧边栏仅展示稳定的任务/文档状态，不订阅点击段落等高频瞬态 statusMessage，避免整栏重渲染。
  const sidebarStatusMessage = useMemo(() => {
    if (libraryOperation?.message) {
      return libraryOperation.message;
    }
    return flatBlocks.length > 0
      ? readerLocaleText(
          `已加载 ${flatBlocks.length} 个结构块`,
          `Loaded ${flatBlocks.length} structured blocks`,
        )
      : readerLocaleText('就绪', 'Ready');
  }, [flatBlocks.length, libraryOperation?.message, readerLocaleText]);

  const assistantSidebarProps = useMemo(
    () =>
      buildReaderAssistantSidebarProps({
        l: readerLocaleText,
        activePanel: assistantActivePanel,
        onActivePanelChange: setAssistantActivePanel,
        currentDocument,
        documentSource,
        currentPdfName,
        currentJsonName,
        blockCount: flatBlocks.length,
        translatedCount,
        statusMessage: sidebarStatusMessage,
        hasBlocks: flatBlocks.length > 0,
        aiConfigured,
        notes,
        activeNoteId,
        notePaperCandidates,
        notesLoading,
        notesSaving,
        notesError,
        pendingAnchorInsert: pendingNoteAnchorInsert,
        onPendingAnchorInsertHandled: handlePendingNoteAnchorInsertHandled,
        noteEditorSourceId: readerNoteEditorSourceId,
        externalUpdateNote: readerNoteExternalUpdate,
        onExternalUpdateApply: handleReaderNoteExternalUpdateApply,
        qaSessions,
        qaGlobalSessions,
        activeQaSession,
        currentPaperWorkspaceId: currentDocument.workspaceId,
        selectedQaSessionId,
        qaMessages,
        qaInput,
        qaAttachments,
        qaModelPresets,
        selectedQaPresetId,
        qaRagEnabled,
        qaRetrievalMode: qaRetrievalMode ?? settings.qaRetrievalMode,
        retrievalRound,
        retrievalMaxRounds,
        retrievalSteps,
        retrievalCitations,
        retrievalTrace,
        qaScopeMode,
        qaScopePaperIds,
        qaScopePaperOptions,
        qaScopeCategories: libraryCategories,
        qaQuickTemplates: settings.qaQuickTemplates ?? [],
        qaCustomResearchSkills: settings.qaCustomResearchSkills ?? [],
        activeResearchSkillId,
        onSelectResearchSkill: setActiveResearchSkillId,
        qaAnswerRenderMode,
        qaReasoningEffort,
        qaLoading: selectedQaSessionLoading,
        qaRunningSessionIds,
        qaError,
        screenshotLoading: screenshotBusy,
        chatFocusSignal,
        activeNoteTitle,
        onQaInputChange: setQaInput,
        onQaSubmit: handleAssistantQaSubmit,
        onQaStop: handleStopQa,
        onQaPresetChange: handleQaPresetChange,
        onQaRagEnabledChange: setQaRagEnabled,
        onQaRetrievalModeChange: setQaRetrievalMode,
        onQaScopeChange: updateQaScope,
        onQaAnswerRenderModeChange: setQaAnswerRenderMode,
        onQaReasoningEffortChange: setQaReasoningEffort,
        onQaSessionCreate: handleCreateQaSession,
        onQaSessionSelect: handleSelectQaSession,
        onQaSessionRename: handleRenameQaSession,
        onQaSessionDelete: handleDeleteQaSession,
        onQaSearchSessions: handleSearchQaSessions,
        onQaRefreshSessions: handleRefreshQaSessions,
        resolvePaperTitleByWorkspaceId,
        onQaExportSessionMarkdown: handleAssistantExportQaSessionMarkdown,
        onQaSaveSessionAsNote: handleSaveSessionAsNote,
        onQaRegenerateMessage: handleRegenerateQaMessage,
        onQaEditAndResendMessage: handleEditAndResendQaMessage,
        onQaDeleteMessage: handleDeleteQaMessage,
        onSelectImageAttachments: handleAssistantSelectImageAttachments,
        onSelectFileAttachments: handleAssistantSelectFileAttachments,
        onAddAttachments: handleAddQaAttachments,
        onCaptureScreenshot: handleAssistantCaptureScreenshot,
        onCancelCaptureScreenshot: handleAssistantCancelCaptureScreenshot,
        onRemoveAttachment: handleRemoveAttachment,
        onCitationClick: handleSelectQaCitation,
        onCitationOpenInNewTab: handleOpenCitationInNewTab,
        onCitationContext: handlePreviewQaCitationContext,
        onCreateStandaloneNote: handleCreateStandaloneNote,
        onSelectNote: handleSelectNote,
        onUpdateNote: handleAssistantUpdateNote,
        onDeleteNote: handleAssistantDeleteNote,
        onJumpToNoteAnchor: handleJumpToNoteAnchor,
        onNotePaperClick,
        onAddSelectionToNote: handleAssistantAddSelectionToNote,
        onSaveAssistantMessageAsNote: handleSaveAssistantMessageAsNote,
        onAppendAssistantMessageToNote: handleAppendAssistantMessageToNote,
        selectedExcerpt,
        selectedExcerptTranslation,
        selectedExcerptTranslating,
        selectedExcerptError,
        onAppendSelectedExcerptToQa: handleAppendSelectedExcerptToQa,
        onTranslateSelectedExcerpt: handleAssistantTranslateSelectedExcerpt,
        onClearSelectedExcerpt: handleClearSelectedExcerpt,
        onOpenPreferences,
      }),
    [
      activeNoteId,
      activeResearchSkillId,
      setActiveResearchSkillId,
      activeNoteTitle,
      activeQaSession,
      aiConfigured,
      assistantActivePanel,
      chatFocusSignal,
      currentDocument,
      currentJsonName,
      currentPdfName,
      documentSource,
      flatBlocks.length,
      handleAddQaAttachments,
      handleAppendAssistantMessageToNote,
      handleAppendSelectedExcerptToQa,
      handleAssistantAddSelectionToNote,
      handleAssistantCancelCaptureScreenshot,
      handleAssistantCaptureScreenshot,
      handleAssistantDeleteNote,
      handleAssistantExportQaSessionMarkdown,
      handleAssistantQaSubmit,
      handleAssistantSelectFileAttachments,
      handleAssistantSelectImageAttachments,
      handleAssistantTranslateSelectedExcerpt,
      handleAssistantUpdateNote,
      handleClearSelectedExcerpt,
      handleCreateQaSession,
      handleCreateStandaloneNote,
      handleDeleteQaMessage,
      handleDeleteQaSession,
      handleEditAndResendQaMessage,
      handleJumpToNoteAnchor,
      handleOpenCitationInNewTab,
      handlePendingNoteAnchorInsertHandled,
      handlePreviewQaCitationContext,
      handleQaPresetChange,
      handleReaderNoteExternalUpdateApply,
      handleRefreshQaSessions,
      handleRegenerateQaMessage,
      handleRemoveAttachment,
      handleRenameQaSession,
      handleSaveAssistantMessageAsNote,
      handleSaveSessionAsNote,
      handleSearchQaSessions,
      handleSelectNote,
      handleSelectQaCitation,
      handleSelectQaSession,
      handleStopQa,
      libraryCategories,
      notePaperCandidates,
      notes,
      notesError,
      notesLoading,
      notesSaving,
      onNotePaperClick,
      onOpenPreferences,
      pendingNoteAnchorInsert,
      qaAnswerRenderMode,
      qaAttachments,
      qaError,
      qaGlobalSessions,
      qaInput,
      qaMessages,
      qaModelPresets,
      qaRagEnabled,
      qaReasoningEffort,
      qaRetrievalMode,
      qaRunningSessionIds,
      qaScopeMode,
      qaScopePaperIds,
      qaScopePaperOptions,
      qaSessions,
      readerLocaleText,
      readerNoteEditorSourceId,
      readerNoteExternalUpdate,
      resolvePaperTitleByWorkspaceId,
      retrievalCitations,
      retrievalMaxRounds,
      retrievalRound,
      retrievalSteps,
      retrievalTrace,
      screenshotBusy,
      selectedExcerpt,
      selectedExcerptError,
      selectedExcerptTranslating,
      selectedExcerptTranslation,
      selectedQaPresetId,
      selectedQaSessionId,
      selectedQaSessionLoading,
      setAssistantActivePanel,
      setQaAnswerRenderMode,
      setQaInput,
      setQaRagEnabled,
      setQaReasoningEffort,
      setQaRetrievalMode,
      settings.qaCustomResearchSkills,
      settings.qaQuickTemplates,
      settings.qaRetrievalMode,
      sidebarStatusMessage,
      translatedCount,
      updateQaScope,
    ],
  );

  // Open the workspace item and reset RAG/text cache whenever the document identity changes.
  useEffect(() => {
    const signature = `${document.workspaceId}::${document.attachmentKey ?? ''}`;

    if (lastDocumentSignatureRef.current === signature) {
      return;
    }

    lastDocumentSignatureRef.current = signature;
    pdfTextCacheRef.current = createPdfTextCache();
    setQaRagEnabled(true);
    void openDocumentItem();
  }, [
    document.attachmentKey,
    document.workspaceId,
    lastDocumentSignatureRef,
    openDocumentItem,
    pdfTextCacheRef,
    setQaRagEnabled,
  ]);

  const handleBridgeTranslate = useCallback(() => {
    void handleTranslateDocument();
  }, [handleTranslateDocument]);
  const handleBridgeCancelTranslate = useCallback(() => {
    handleCancelDocumentTranslation();
  }, [handleCancelDocumentTranslation]);
  const handleBridgeCloudParse = useCallback(() => {
    void handleCloudParse();
  }, [handleCloudParse]);
  const handleBridgeGenerateSummary = useCallback(() => {
    void handleGeneratePaperSummary();
  }, [handleGeneratePaperSummary]);

  const assistantSidebarPropsRef = useRef(assistantSidebarProps);
  assistantSidebarPropsRef.current = assistantSidebarProps;

  useEffect(() => {
    useReaderQaBridgeStore.getState().setTabBridge(tabId, assistantSidebarProps);
  }, [assistantSidebarProps, tabId]);

  useEffect(() => () => {
    useReaderQaBridgeStore.getState().removeTabBridge(tabId);
  }, [tabId]);

  // 任一问答会话在跑都算该标签 busy：切换标签不会中止回答，标签不能被挂载预算卸载。
  const qaRunning = qaRunningSessionIds.length > 0;
  const bridgeState = useMemo<ReaderTabBridgeState>(
    () => ({
      translating,
      qaRunning,
      translatedCount,
      assistantSidebarProps: assistantSidebarPropsRef.current,
      onDetachAssistant: handleOpenFloatingAssistant,
      onAttachAssistant: handleAttachAssistant,
      onTranslate: handleBridgeTranslate,
      onCancelTranslate: handleBridgeCancelTranslate,
      onClearTranslations: handleClearTranslations,
      onCloudParse: handleBridgeCloudParse,
      onGenerateSummary: handleBridgeGenerateSummary,
    }),
    [
      handleAttachAssistant,
      handleBridgeCancelTranslate,
      handleBridgeCloudParse,
      handleBridgeGenerateSummary,
      handleBridgeTranslate,
      handleClearTranslations,
      handleOpenFloatingAssistant,
      qaRunning,
      translatedCount,
      translating,
    ],
  );

  useEffect(() => {
    onBridgeStateChange(tabId, bridgeState);
  }, [bridgeState, onBridgeStateChange, tabId]);

  useEffect(() => () => {
    onBridgeStateChange(tabId, null);
  }, [onBridgeStateChange, tabId]);

  return {
    activeNoteTitle,
    assistantSidebarProps,
    bridgeState,
    chatFocusSignal,
    handleAddQaAttachments,
    handleAskAiAboutBlock,
    handleAssistantAddSelectionToNote,
    handleAssistantCancelCaptureScreenshot,
    handleAssistantCaptureScreenshot,
    handleAssistantDeleteNote,
    handleAssistantQaSubmit,
    handleAssistantSelectFileAttachments,
    handleAssistantSelectImageAttachments,
    handleAssistantTranslateSelectedExcerpt,
    handleAssistantUpdateNote,
    handleAttachAssistant,
    handleBridgeCancelTranslate,
    handleBridgeCloudParse,
    handleBridgeGenerateSummary,
    handleBridgeTranslate,
    handleCancelSystemScreenshotNative,
    handleCaptureSystemScreenshotNative,
    handleCreateQaSession,
    handleDeleteQaMessage,
    handleDeleteQaSession,
    handleEditAndResendQaMessage,
    handleExportQaSessionMarkdown,
    handleLocateRagContextSlice,
    handleOpenCitationInNewTab,
    handleOpenFloatingAssistant,
    handlePreviewQaCitationContext,
    handleQaPresetChange,
    handleRefreshQaSessions,
    handleRegenerateQaMessage,
    handleRemoveAttachment,
    handleRenameQaSession,
    handleSearchQaSessions,
    handleSelectQaAttachments,
    handleSelectQaCitation,
    handleSelectQaSession,
    handleStopQa,
    handleSubmitQa,
    qaScopePaperOptions,
    ragContextCitation,
    resolvePaperTitleByWorkspaceId,
    resolveQaRequest,
    selectedQaSessionLoading,
    setRagContextCitation,
    updateQaScope,
  };
}

export type ReaderQaApi = ReturnType<typeof useReaderQa>;
