import { Button } from '../../ui/button';
import { useReaderAnnotationGuard } from './hooks/useReaderAnnotationGuard';
import { useReaderAttachment } from './hooks/useReaderAttachment';
import { attachmentSource, canUseOriginal } from './readerAttachments';
import { memo, useCallback, useEffect, useMemo } from 'react';
import { resolveDirtyReaderEditor } from './dirtyReaderEditor';
import ReaderWorkspace from './ReaderWorkspace';
import {
  type JumpToNoteAnchorEventDetail,
} from '../../app/appEvents';
import { savePdfReadingAppearancePreference } from '../../app/settings/appSettingsCache';
import type { LiteratureCategory, LiteraturePaper } from '../../types/library';
import type { RagAggregateStatus } from '../../services/ragIndexStatus';
import type {
  DocumentChatAttachment,
  DocumentChatMessage,
  MineruParseOverrides,
  PaperSummary,
  PdfAreaCaptureResult,
  PdfReadingAppearance,
  PositionedMineruBlock,
  ReaderSecrets,
  ReaderSettings,
  SelectedExcerpt,
  TranslationDisplayMode,
  WorkspaceItem,
  WorkspaceStage,
} from '../../types/reader';
import {
  LibraryPreviewSyncPayload,
  ReaderDocumentTranslationSnapshot,
  ReaderTabBridgeState,
} from './documentReaderShared';
import { NoteDistillPreviewPanel } from '../notes/NoteDistillPreviewPanel';
import { RagChunkContextPreview } from './RagChunkContextPreview';
import { buildReaderRagDocumentKey } from './readerRag';

import { useReaderTabState } from './hooks/readerTabContext';
import { useReaderDocument } from './hooks/useReaderDocument';
import { useReaderSummary } from './hooks/useReaderSummary';
import { useReaderNotes } from './hooks/useReaderNotes';
import { useReaderAnnotations } from './hooks/useReaderAnnotations';
import { useReaderQa } from './hooks/useReaderQa';

interface DocumentReaderTabCallbacks {
  onZoteroUserIdChange: (value: string) => void;
  onQaActivePresetChange: (presetId: string) => void;
  onDocumentResolved: (item: WorkspaceItem) => void;
  onLibraryPreviewSync: (payload: LibraryPreviewSyncPayload) => void;
  onOpenPreferences: () => void;
  onOpenStandalonePdf: () => void;
  onAttachTranslatedPdf?: (document: WorkspaceItem) => Promise<boolean>;
  onBridgeStateChange: (tabId: string, bridge: ReaderTabBridgeState | null) => void;
  onMemoryEstimateChange?: (tabId: string, bytes: number) => void;
  onTranslationDisplayModeChange: (mode: TranslationDisplayMode) => void;
  onReaderFontFamilyChange?: (fontFamily: ReaderSettings['readerFontFamily']) => void;
  onNotePaperClick?: (paperId: string) => void;
  onPendingNoteAnchorJumpHandled?: (requestId?: string) => void;
}


interface DocumentReaderTabProps {
  tabId: string;
  pinnedEditor?: WorkspaceItem;
  removed: boolean;
  onPinEditor: (tabId: string, view?: WorkspaceItem) => void;
  attachmentRequest?: { requestId?: number; attachmentId?: string };
  onAttachmentRequestHandled?: (requestId: number) => void;
  document: WorkspaceItem;
  isActive: boolean;
  settings: ReaderSettings;
  readerApiConfig: ReaderSecrets;
  zoteroLocalDataDir: string;
  readerCallbacks: DocumentReaderTabCallbacks;
  translationTargetLanguageLabel: string;
  notePaperCandidates?: LiteraturePaper[];
  libraryCategories?: LiteratureCategory[];
  ragBadgeByDocumentKey?: Record<string, RagAggregateStatus>;
  loadLibraryPreviewBlocks?: (item: WorkspaceItem) => Promise<{ blocks: PositionedMineruBlock[] }>;
  pendingNoteAnchorJump?: JumpToNoteAnchorEventDetail | null;
  translationSnapshot?: ReaderDocumentTranslationSnapshot | null;
  /** 文库侧已加载的同一文档概览；阅读器尚无概览时先行显示。 */
  libraryPreviewSummary?: PaperSummary | null;
  overviewPaper?: LiteraturePaper;
  libraryStorageDir?: string;
}



const NOOP_TOGGLE_LEFT_SIDEBAR = () => undefined;

export function buildReaderSessionKey(view: WorkspaceItem, pinnedEditor?: WorkspaceItem): string {
  return view.activeAttachmentId
    ? JSON.stringify([
        view.workspaceId,
        view.sourceRevision,
        view.activeAttachmentId,
        view.sourcePaused,
        attachmentSource(pinnedEditor ?? view).contentHash,
      ])
    : view.workspaceId;
}

function DocumentReaderTab(props: DocumentReaderTabProps) {
  const { view: requested, selectPath } = useReaderAttachment(
    props.document,
    props.pendingNoteAnchorJump,
    props.attachmentRequest,
    props.onAttachmentRequestHandled,
  );
  const { view, deferred } = useMemo(
    () => resolveDirtyReaderEditor(props.pinnedEditor, requested, props.removed),
    [props.pinnedEditor, requested, props.removed],
  );
  const { root, release } = useReaderAnnotationGuard(props.tabId, view, props.onPinEditor);
  const changeAttachment = useCallback(async (path: string, attachmentId?: string) => {
    const switching = path !== view.localPdfPath || (attachmentId && attachmentId !== view.activeAttachmentId);
    if (switching && await release()) selectPath(path, attachmentId);
  }, [release, selectPath, view.activeAttachmentId, view.localPdfPath]);
  const allowWork = canUseOriginal(view);
  const key = buildReaderSessionKey(view, props.pinnedEditor);
  return (
    <div className="h-full min-h-0" ref={root}>
      <ReaderDocumentSession
        {...props}
        pendingNoteAnchorJump={deferred ? null : props.pendingNoteAnchorJump}
        deferred={deferred}
        release={release}
        key={key}
        document={view}
        onSelectAttachment={view.activeAttachmentId ? changeAttachment : undefined}
        libraryPreviewSummary={allowWork && !deferred ? props.libraryPreviewSummary : null}
        translationSnapshot={allowWork && !deferred ? props.translationSnapshot : null}
      />
    </div>
  );
}

function ReaderDocumentSession(props: DocumentReaderTabProps & {
  onSelectAttachment?: (path: string, attachmentId?: string) => void;
  deferred: boolean;
  release: () => Promise<boolean>;
}) {
  const state = useReaderTabState(props);
  const { activeBlockId, activePdfHighlight, activeQaSession, aiConfigured, annotations, assistantDetached, attachTranslatedPdfBusy, blockScrollSignal, currentDocument, distillPreview, distillPreviewAppendTarget, distillVisionAvailable, distillVisionBusy, error, flatBlocks, handlePdfDocumentErrorChange, handlePdfPageCountChange, isActive, isDraggingSplitter, l, lRef, layoutRef, leftPaneWidthRatio, libraryOperation, libraryStorageDir, loading, locale, localeRef, mineruPath, notes, onAttachTranslatedPdf, onOpenPreferences, onOpenStandalonePdf, onReaderFontFamilyChange, onTranslationDisplayModeChange, overviewPaper, paperSummary, paperSummaryError, paperSummaryLoading, pdfData, pdfHighlightSignal, pdfSource, qaAnswerRenderMode, qaAttachments, qaError, qaGlobalSessions, qaInput, qaMessages, qaModelPresets, qaRagEnabled, qaReasoningEffort, qaRetrievalMode, retrievalCitations, retrievalMaxRounds, retrievalRound, retrievalSteps, retrievalTrace, qaRunningSessionIds, qaScopeMode, qaScopePaperIds, qaSessions, readingViewMode, screenshotBusy, selectedAnnotationId, selectedExcerpt, selectedQaPresetId, selectedQaSessionId, selectionDistilling, setQaAnswerRenderMode, setQaInput, setQaRagEnabled, setQaReasoningEffort, setQaRetrievalMode, setReadingViewMode, setWorkspaceStage, settings, statusMessage, summaryCacheLoading, summaryConfigured, tabId, translationTargetLanguageLabel, workspaceStage } = state;

  useEffect(() => {
    localeRef.current = locale;
    lRef.current = l;
  }, [l, lRef, locale, localeRef]);

  const documentApi = useReaderDocument(state);
  const summaryApi = useReaderSummary(state, documentApi);
  const notesApi = useReaderNotes(state, documentApi);
  const annotationsApi = useReaderAnnotations(state, documentApi, notesApi);
  const qaApi = useReaderQa(state, documentApi, summaryApi, notesApi, annotationsApi);
  const { activeBlockSummary, annotationSaveDirectory, availablePdfOptions, blockById, blockReparse, blockTranslations, canOpenOriginalPdf, currentJsonName, currentLocalPdfPath, currentPdfName, currentPdfVariantLabel, handleAttachTranslatedPdf, handleBlockClick, handleBlockReparseApplied, handleBlocksReparseApplied, handleCancelDocumentTranslation, handleCloudParse, handleForceReparse, handleGenerateTranslatedPdf, handleOpenMineruJson, handleOpenOriginalPdf, handlePdfAnnotationSaveSuccess, handlePdfBlockSelect, handlePdfReadingHeatmapChange, handlePdfScrollPositionChange, handleRetranslateBlock, handleSelectProjectPdf, handleSplitResizeStart, handleTranslateDocument, mineruOutlineIndex, originalPdfPath, pdfReadingHeatmap, pdfScrollPosition, resetLayout, selectedExcerptError, selectedExcerptTranslating, selectedExcerptTranslation, translatedCount, translating, translationCancelling, translationProgressCompleted, translationProgressTotal } = documentApi;
  const { handleGeneratePaperSummary } = summaryApi;
  const { activeExcerptCard, canReidentifyDistillPreview, reidentifiableDistillBlockIds, commitDistillPreview, distillCommitting, handleAddBlockToNote, handleAddSelectionToNote, handleAppendAssistantMessageToNote, handleCancelDistillPreview, handleDistillSelectionToNote, handleGenerateDistillPreview, handlePatchDistillPreview, handleReidentifyDistillPreview, handleSaveAssistantMessageAsNote, handleSaveSessionAsNote } = notesApi;
  const { handleAppendSelectedExcerptToQa, handleClearSelectedExcerpt, handleSelectAnnotation, handleTextSelect } = annotationsApi;
  const { activeNoteTitle, chatFocusSignal, handleAddQaAttachments, handleAskAiAboutBlock, handleAssistantAddSelectionToNote, handleAssistantCancelCaptureScreenshot, handleAssistantCaptureScreenshot, handleAssistantSelectFileAttachments, handleAssistantSelectImageAttachments, handleAssistantTranslateSelectedExcerpt, handleAttachAssistant, handleCreateQaSession, handleDeleteQaMessage, handleDeleteQaSession, handleEditAndResendQaMessage, handleExportQaSessionMarkdown, handleLocateRagContextSlice, handleOpenCitationInNewTab, handlePreviewQaCitationContext, handleQaPresetChange, handleRefreshQaSessions, handleRegenerateQaMessage, handleRemoveAttachment, handleRenameQaSession, handleSearchQaSessions, handleSelectQaAttachments, handleSelectQaCitation, handleSelectQaSession, handleStopQa, handleSubmitQa, qaScopePaperOptions, ragContextCitation, resolvePaperTitleByWorkspaceId, selectedQaSessionLoading, setRagContextCitation, updateQaScope } = qaApi;

  const { onSelectAttachment, release } = props;
  const changeStage = useCallback(async (stage: WorkspaceStage) => {
    if (stage === 'reading' || await release()) setWorkspaceStage(stage);
  }, [release, setWorkspaceStage]);
  const selectOriginal = useCallback(() => {
    if (onSelectAttachment) onSelectAttachment(originalPdfPath, currentDocument.primaryAttachmentId ?? undefined);
    else handleOpenOriginalPdf();
  }, [currentDocument.primaryAttachmentId, onSelectAttachment, originalPdfPath, handleOpenOriginalPdf]);

  void handleSelectQaAttachments;

  const handleAskBlockInQa = useCallback(
    (block: PositionedMineruBlock) => {
      void handleAskAiAboutBlock(block);
    },
    [handleAskAiAboutBlock],
  );
  const handleRetranslateBlockClick = useCallback(
    (block: PositionedMineruBlock) => {
      void handleRetranslateBlock(block);
    },
    [handleRetranslateBlock],
  );
  const handleGenerateTranslatedPdfClick = useCallback(() => {
    void handleGenerateTranslatedPdf();
  }, [handleGenerateTranslatedPdf]);
  const handleAttachTranslatedPdfClick = useCallback(() => {
    void handleAttachTranslatedPdf();
  }, [handleAttachTranslatedPdf]);
  const handleOpenMineruJsonClick = useCallback(() => {
    void handleOpenMineruJson();
  }, [handleOpenMineruJson]);
  const handleCloudParseClick = useCallback(() => {
    void handleCloudParse();
  }, [handleCloudParse]);
  const handleForceReparseClick = useCallback(
    (overrides?: MineruParseOverrides) => {
      void handleForceReparse(overrides);
    },
    [handleForceReparse],
  );
  const handleTranslateDocumentClick = useCallback(() => {
    void handleTranslateDocument();
  }, [handleTranslateDocument]);
  const handleDistillSelectionClick = useCallback(() => {
    void handleDistillSelectionToNote();
  }, [handleDistillSelectionToNote]);
  const handleDistillSelectionAppendClick = useCallback(() => {
    void handleDistillSelectionToNote({ appendToActiveCard: true });
  }, [handleDistillSelectionToNote]);
  const handleGenerateSummaryClick = useCallback(
    (options?: { force?: boolean }) => {
      void handleGeneratePaperSummary(true, options?.force);
    },
    [handleGeneratePaperSummary],
  );
  const handleSaveSessionAsNoteClick = useCallback(
    (sessionId?: string) => {
      void handleSaveSessionAsNote(sessionId);
    },
    [handleSaveSessionAsNote],
  );
  const handleRegenerateQaMessageClick = useCallback(
    (messageId: string) => {
      void handleRegenerateQaMessage(messageId);
    },
    [handleRegenerateQaMessage],
  );
  const handleEditAndResendQaMessageClick = useCallback(
    (messageId: string, nextContent: string) => {
      void handleEditAndResendQaMessage(messageId, nextContent);
    },
    [handleEditAndResendQaMessage],
  );
  const handleAppendAssistantMessageToNoteClick = useCallback(
    (message: DocumentChatMessage) => {
      void handleAppendAssistantMessageToNote(message);
    },
    [handleAppendAssistantMessageToNote],
  );
  const handleAppendSelectedExcerptToQaClick = useCallback(() => {
    handleAppendSelectedExcerptToQa();
  }, [handleAppendSelectedExcerptToQa]);
  const handleGenerateDistillPreviewClick = useCallback(() => {
    void handleGenerateDistillPreview();
  }, [handleGenerateDistillPreview]);
  const handleReidentifyDistillPreviewClick = useCallback(
    (blockId?: string) => {
      void handleReidentifyDistillPreview(blockId);
    },
    [handleReidentifyDistillPreview],
  );
  const handleCloseRagContextCitation = useCallback(() => {
    setRagContextCitation(null);
  }, [setRagContextCitation]);
  const handlePdfReadingAppearanceChange = useCallback((appearance: PdfReadingAppearance) => {
    void savePdfReadingAppearancePreference(appearance);
  }, []);
  const handleCaptureAreaToQa = useCallback(
    (capture: PdfAreaCaptureResult) => {
      const attachment: DocumentChatAttachment = {
        id: `pdf-area-crop-p${capture.pageNumber}-${Date.now()}`,
        kind: 'screenshot',
        name: capture.fileName,
        mimeType: capture.mimeType,
        size: capture.byteSize,
        dataUrl: capture.dataUrl,
      };
      handleAddQaAttachments([attachment]);
      if (!assistantDetached) {
        state.setAssistantActivePanel('chat');
      }
      state.bumpChatFocusSignal();
    },
    [assistantDetached, handleAddQaAttachments, state],
  );
  const handleCaptureAreaToNote = useCallback(
    (capture: PdfAreaCaptureResult) => {
      const caption = l(
        `第 ${capture.pageNumber} 页区域截图`,
        `Page ${capture.pageNumber} region capture`,
      );
      const excerpt: SelectedExcerpt = {
        text: caption,
        source: 'pdf',
        origin: 'pdf-block',
        createdAt: Date.now(),
        image: {
          src: capture.dataUrl,
          alt: caption,
          caption,
          paperId: currentDocument.itemKey,
          workspaceId: currentDocument.workspaceId,
          pageIndex: capture.pageIndex,
          bbox: capture.bbox,
        },
        pdfLocation: {
          ...attachmentSource(currentDocument),
          pageNumber: capture.pageNumber,
          bbox: capture.bbox,
          bboxCoordinateSystem: 'normalized-1000',
        },
      };
      void handleAddSelectionToNote(excerpt);
    },
    [currentDocument, handleAddSelectionToNote, l],
  );

  return (
      <div className="relative h-full min-h-0" hidden={!isActive}>
        {props.deferred && (
          <div role="status" className="absolute inset-x-0 bottom-0 z-40 flex items-center justify-center gap-3 bg-[var(--pq-surface-1)] p-2 text-sm text-[var(--pq-text)]">
            {l('附件已变更，请先导出当前批注。', 'The attachment changed. Export your annotations first.')}
            <Button onClick={release}>
              {l('继续切换', 'Continue switching')}
            </Button>
          </div>
        )}
        <ReaderWorkspace
          tabId={tabId}
          onPdfPageCountChange={handlePdfPageCountChange}
          onPdfDocumentErrorChange={handlePdfDocumentErrorChange}
          active={isActive}
          currentDocument={currentDocument}
          overviewPaper={overviewPaper}
          libraryStorageDir={libraryStorageDir}
          mineruCacheDir={settings.mineruCacheDir}
          autoLoadSiblingJson={settings.autoLoadSiblingJson}
          overviewOperation={libraryOperation}
          selectedSectionTitle={
            currentDocument.source === 'standalone'
              ? settings.uiLanguage === 'en-US'
                ? 'Standalone Document'
                : '独立文献'
              : settings.uiLanguage === 'en-US'
                ? 'My Library'
                : '我的文库'
          }
          currentPdfName={currentPdfName}
          currentJsonName={currentJsonName}
          mineruPath={mineruPath}
          translatedCount={translatedCount}
          translationProgressCompleted={translationProgressCompleted}
          translationProgressTotal={translationProgressTotal}
          workspaceStage={workspaceStage}
          onStageChange={changeStage}
          readingViewMode={readingViewMode}
          onReadingViewModeChange={setReadingViewMode}
          loading={loading}
          translating={translating}
          translationCancelling={translationCancelling}
          error={error}
          statusMessage={statusMessage}
          activeBlockSummary={activeBlockSummary}
          currentPdfVariantLabel={currentPdfVariantLabel}
          canOpenOriginalPdf={canOpenOriginalPdf}
          onOpenOriginalPdf={selectOriginal}
          currentPdfPath={currentLocalPdfPath || availablePdfOptions[0]?.path || ''}
          availablePdfOptions={availablePdfOptions}
          onCurrentPdfPathChange={props.onSelectAttachment ?? handleSelectProjectPdf}
          pdfAnnotationSaveDirectory={annotationSaveDirectory}
          originalPdfPath={originalPdfPath}
          pdfSource={pdfSource}
          pdfData={pdfData}
          pdfScrollPosition={pdfScrollPosition}
          pdfScrollPositions={state.pdfScrollPositionsRef.current}
          pdfReadingHeatmap={pdfReadingHeatmap}
          onPdfScrollPositionChange={handlePdfScrollPositionChange}
          onPdfReadingHeatmapChange={handlePdfReadingHeatmapChange}
          blocks={flatBlocks}
          blockById={blockById}
          mineruOutlineIndex={mineruOutlineIndex}
          translations={blockTranslations}
          blockReparse={blockReparse}
          onBlockReparseApplied={handleBlockReparseApplied}
          onBlocksReparseApplied={handleBlocksReparseApplied}
          translationDisplayMode={settings.translationDisplayMode}
          translationLanguageLabel={translationTargetLanguageLabel}
          activeBlockId={activeBlockId}
          activePdfHighlight={activePdfHighlight}
          pdfHighlightSignal={pdfHighlightSignal}
          blockScrollSignal={blockScrollSignal}
          smoothScroll={settings.smoothScroll}
          enablePdfReadingHeatmap={settings.enablePdfReadingHeatmap}
          softPageShadow={settings.softPageShadow}
          pdfReadingAppearance={settings.pdfReadingAppearance}
          onPdfReadingAppearanceChange={handlePdfReadingAppearanceChange}
          onCaptureAreaToQa={handleCaptureAreaToQa}
          onCaptureAreaToNote={handleCaptureAreaToNote}
          compactReading={settings.compactReading}
          readerFontFamily={settings.readerFontFamily}
          uiLanguage={settings.uiLanguage}
          mineruModelVersion={settings.mineruModelVersion}
          mineruLanguage={settings.mineruLanguage}
          mineruOcrMode={settings.mineruOcrMode}
          showBlockMeta={settings.showBlockMeta}
          hidePageDecorationsInBlockView={settings.hidePageDecorationsInBlockView}
          leftPaneWidthRatio={leftPaneWidthRatio}
          layoutRef={layoutRef}
          resizingSplit={isDraggingSplitter}
          onStartResize={handleSplitResizeStart}
          onResetLayout={resetLayout}
          onPdfBlockSelect={handlePdfBlockSelect}
          onBlockClick={handleBlockClick}
          onAddBlockToNote={handleAddBlockToNote}
          onAskBlockInQa={handleAskBlockInQa}
          onRetranslateBlock={handleRetranslateBlockClick}
          onTranslationDisplayModeChange={onTranslationDisplayModeChange}
          onReaderFontFamilyChange={onReaderFontFamilyChange}
          onTextSelect={handleTextSelect}
          onOpenStandalonePdf={onOpenStandalonePdf}
          onGenerateTranslatedPdf={currentDocument.source === 'native-library' ? handleGenerateTranslatedPdfClick : undefined}
          onAttachTranslatedPdf={onAttachTranslatedPdf ? handleAttachTranslatedPdfClick : undefined}
          attachTranslatedPdfBusy={attachTranslatedPdfBusy}
          onOpenMineruJson={handleOpenMineruJsonClick}
          onCloudParse={handleCloudParseClick}
          onForceReparse={handleForceReparseClick}
          onTranslateDocument={handleTranslateDocumentClick}
          onCancelTranslateDocument={handleCancelDocumentTranslation}
          onOpenPreferences={onOpenPreferences}
          notes={notes}
          onAddSelectionToNote={handleAssistantAddSelectionToNote}
          onDistillSelectionToNote={handleDistillSelectionClick}
          onDistillSelectionAppendToCard={handleDistillSelectionAppendClick}
          activeExcerptCardTitle={activeExcerptCard?.title ?? null}
          onDistillBlocks={handleDistillSelectionToNote}
          onAddBlocksToNote={handleAddSelectionToNote}
          onAddBlocksToQa={handleAppendSelectedExcerptToQa}
          selectionDistilling={selectionDistilling}
          annotations={annotations}
          selectedAnnotationId={selectedAnnotationId}
          onSelectAnnotation={handleSelectAnnotation}
          paperSummary={paperSummary}
          paperSummaryLoading={paperSummaryLoading}
          summaryCacheLoading={summaryCacheLoading}
          summarySourceReady={settings.summarySourceMode === 'pdf-text' ? Boolean(pdfSource) : flatBlocks.length > 0}
          paperSummaryError={paperSummaryError}
          onGenerateSummary={handleGenerateSummaryClick}
          qaSessions={qaSessions}
          qaGlobalSessions={qaGlobalSessions}
          activeQaSession={activeQaSession}
          currentPaperWorkspaceId={currentDocument.workspaceId}
          selectedQaSessionId={selectedQaSessionId}
          qaMessages={qaMessages}
          qaInput={qaInput}
          qaAttachments={qaAttachments}
          qaModelPresets={qaModelPresets}
          selectedQaPresetId={selectedQaPresetId}
          qaRagEnabled={qaRagEnabled}
          qaRetrievalMode={qaRetrievalMode ?? settings.qaRetrievalMode}
          retrievalRound={retrievalRound}
          retrievalMaxRounds={retrievalMaxRounds}
          retrievalSteps={retrievalSteps}
          retrievalCitations={retrievalCitations}
          retrievalTrace={retrievalTrace}
          qaScopeMode={qaScopeMode}
          qaScopePaperIds={qaScopePaperIds}
          qaScopePaperOptions={qaScopePaperOptions}
          qaScopeCategories={state.libraryCategories}
          qaQuickTemplates={settings.qaQuickTemplates}
          qaCustomResearchSkills={settings.qaCustomResearchSkills}
          activeResearchSkillId={state.activeResearchSkillId}
          onSelectResearchSkill={state.setActiveResearchSkillId}
          chatFocusSignal={chatFocusSignal}
          activeNoteTitle={activeNoteTitle}
          qaAnswerRenderMode={qaAnswerRenderMode}
          qaReasoningEffort={qaReasoningEffort}
          screenshotLoading={screenshotBusy}
          onQaInputChange={setQaInput}
          onQaSubmit={handleSubmitQa}
          onQaStop={handleStopQa}
          onQaPresetChange={handleQaPresetChange}
          onQaRagEnabledChange={setQaRagEnabled}
          onQaRetrievalModeChange={setQaRetrievalMode}
          onQaScopeChange={updateQaScope}
          onQaAnswerRenderModeChange={setQaAnswerRenderMode}
          onQaReasoningEffortChange={setQaReasoningEffort}
          onQaSessionCreate={handleCreateQaSession}
          onQaSessionSelect={handleSelectQaSession}
          onQaSessionRename={handleRenameQaSession}
          onQaSessionDelete={handleDeleteQaSession}
          onQaSearchSessions={handleSearchQaSessions}
          onQaRefreshSessions={handleRefreshQaSessions}
          resolvePaperTitleByWorkspaceId={resolvePaperTitleByWorkspaceId}
          onQaExportSessionMarkdown={handleExportQaSessionMarkdown}
          onQaSaveSessionAsNote={handleSaveSessionAsNoteClick}
          onQaRegenerateMessage={handleRegenerateQaMessageClick}
          onQaEditAndResendMessage={handleEditAndResendQaMessageClick}
          onQaDeleteMessage={handleDeleteQaMessage}
          onSelectImageAttachments={handleAssistantSelectImageAttachments}
          onSelectFileAttachments={handleAssistantSelectFileAttachments}
          onAddAttachments={handleAddQaAttachments}
          onCaptureScreenshot={handleAssistantCaptureScreenshot}
          onCancelCaptureScreenshot={handleAssistantCancelCaptureScreenshot}
          onRemoveAttachment={handleRemoveAttachment}
          onCitationClick={handleSelectQaCitation}
          onCitationOpenInNewTab={handleOpenCitationInNewTab}
          onCitationContext={handlePreviewQaCitationContext}
          onSaveAssistantMessageAsNote={handleSaveAssistantMessageAsNote}
          onAppendAssistantMessageToNote={handleAppendAssistantMessageToNoteClick}
          qaLoading={selectedQaSessionLoading}
          qaRunningSessionIds={qaRunningSessionIds}
          qaError={qaError}
          selectedExcerpt={selectedExcerpt}
          selectedExcerptTranslation={selectedExcerptTranslation}
          selectedExcerptTranslating={selectedExcerptTranslating}
          selectedExcerptError={selectedExcerptError}
          autoTranslateSelection={settings.enableSelectionTranslation && settings.autoTranslateSelection}
          onAppendSelectedExcerptToQa={handleAppendSelectedExcerptToQaClick}
          onTranslateSelectedExcerpt={handleAssistantTranslateSelectedExcerpt}
          onClearSelectedExcerpt={handleClearSelectedExcerpt}
          onPdfAnnotationSaveSuccess={handlePdfAnnotationSaveSuccess}
          aiConfigured={aiConfigured}
          overviewConfigured={summaryConfigured}
          assistantDetached={assistantDetached}
          leftSidebarCollapsed={false}
          onToggleLeftSidebar={NOOP_TOGGLE_LEFT_SIDEBAR}
          onAttachAssistant={handleAttachAssistant}
          showLibraryToggle={false}
        />
        {distillPreview ? (
          <NoteDistillPreviewPanel
            state={distillPreview}
            appendTargetTitle={distillPreviewAppendTarget?.title ?? null}
            supportsVision={distillVisionAvailable}
            canReidentify={canReidentifyDistillPreview}
            reidentifiableBlockIds={reidentifiableDistillBlockIds}
            reidentifying={distillVisionBusy}
            committing={distillCommitting}
            onStateChange={handlePatchDistillPreview}
            onGenerate={handleGenerateDistillPreviewClick}
            onReidentify={handleReidentifyDistillPreviewClick}
            onConfirm={commitDistillPreview}
            onCancel={handleCancelDistillPreview}
          />
        ) : null}
        {ragContextCitation ? (
          <RagChunkContextPreview
            documentKey={buildReaderRagDocumentKey(currentDocument)}
            citation={ragContextCitation}
            onClose={handleCloseRagContextCitation}
            onLocate={handleLocateRagContextSlice}
          />
        ) : null}
      </div>
    );
}

export default memo(DocumentReaderTab);

