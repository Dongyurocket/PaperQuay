import { useCallback, useEffect } from 'react';
import ReaderWorkspace from './ReaderWorkspace';
import {
  type JumpToNoteAnchorEventDetail,
} from '../../app/appEvents';
import type { LiteratureCategory, LiteraturePaper } from '../../types/library';
import type { RagAggregateStatus } from '../../services/ragIndexStatus';
import type {
  PaperSummary,
  PositionedMineruBlock,
  ReaderSecrets,
  ReaderSettings,
  TranslationDisplayMode,
  WorkspaceItem,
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
  onTranslationDisplayModeChange: (mode: TranslationDisplayMode) => void;
  onReaderFontFamilyChange?: (fontFamily: ReaderSettings['readerFontFamily']) => void;
  onNotePaperClick?: (paperId: string) => void;
  onPendingNoteAnchorJumpHandled?: (requestId?: string) => void;
}


interface DocumentReaderTabProps {
  tabId: string;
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



function DocumentReaderTab(props: DocumentReaderTabProps) {
  const state = useReaderTabState(props);
  const { activeBlockId, activePdfHighlight, activeQaSession, aiConfigured, annotations, assistantDetached, attachTranslatedPdfBusy, blockScrollSignal, currentDocument, distillPreview, distillPreviewAppendTarget, distillVisionAvailable, distillVisionBusy, error, flatBlocks, handlePdfDocumentErrorChange, handlePdfPageCountChange, hoveredBlockId, isActive, isDraggingSplitter, l, lRef, layoutRef, leftPaneWidthRatio, libraryOperation, libraryStorageDir, loading, locale, localeRef, mineruPath, notes, onAttachTranslatedPdf, onOpenPreferences, onOpenStandalonePdf, onReaderFontFamilyChange, onTranslationDisplayModeChange, overviewPaper, paperSummary, paperSummaryError, paperSummaryLoading, pdfData, pdfHighlightSignal, pdfSource, qaAnswerRenderMode, qaAttachments, qaError, qaGlobalSessions, qaInput, qaMessages, qaModelPresets, qaRagEnabled, qaReasoningEffort, qaRetrievalMode, retrievalCitations, retrievalMaxRounds, retrievalRound, retrievalSteps, retrievalTrace, qaRunningSessionIds, qaScopeMode, qaScopePaperIds, qaSessions, readingViewMode, screenshotBusy, selectedAnnotationId, selectedExcerpt, selectedQaPresetId, selectedQaSessionId, selectionDistilling, setQaAnswerRenderMode, setQaInput, setQaRagEnabled, setQaReasoningEffort, setQaRetrievalMode, setReadingViewMode, setWorkspaceStage, settings, statusMessage, summaryCacheLoading, summaryConfigured, translationTargetLanguageLabel, workspaceStage } = state;

  useEffect(() => {
    localeRef.current = locale;
    lRef.current = l;
  }, [l, lRef, locale, localeRef]);

  const documentApi = useReaderDocument(state);
  const summaryApi = useReaderSummary(state, documentApi);
  const notesApi = useReaderNotes(state, documentApi);
  const annotationsApi = useReaderAnnotations(state, documentApi, notesApi);
  const qaApi = useReaderQa(state, documentApi, summaryApi, notesApi, annotationsApi);
  const { activeBlockSummary, annotationSaveDirectory, availablePdfOptions, blockReparse, blockTranslations, canOpenOriginalPdf, currentJsonName, currentLocalPdfPath, currentPdfName, currentPdfVariantLabel, handleAttachTranslatedPdf, handleBlockClick, handleBlockReparseApplied, handleBlocksReparseApplied, handleCancelDocumentTranslation, handleCloudParse, handleForceReparse, handleGenerateTranslatedPdf, handleOpenMineruJson, handleOpenOriginalPdf, handlePdfAnnotationSaveSuccess, handlePdfBlockHover, handlePdfBlockSelect, handlePdfReadingHeatmapChange, handlePdfScrollPositionChange, handleRetranslateBlock, handleSelectProjectPdf, handleSplitResizeStart, handleTranslateDocument, handleTranslateSelectedExcerpt, mineruOutlineIndex, originalPdfPath, pdfReadingHeatmap, pdfScrollPosition, resetLayout, selectedExcerptError, selectedExcerptTranslating, selectedExcerptTranslation, translatedCount, translating, translationCancelling, translationProgressCompleted, translationProgressTotal } = documentApi;
  const { handleGeneratePaperSummary } = summaryApi;
  const { activeExcerptCard, canReidentifyDistillPreview, reidentifiableDistillBlockIds, commitDistillPreview, distillCommitting, handleAddBlockToNote, handleAddSelectionToNote, handleAppendAssistantMessageToNote, handleCancelDistillPreview, handleDistillSelectionToNote, handleGenerateDistillPreview, handlePatchDistillPreview, handleReidentifyDistillPreview, handleSaveAssistantMessageAsNote, handleSaveSessionAsNote } = notesApi;
  const { handleAppendSelectedExcerptToQa, handleClearSelectedExcerpt, handleSelectAnnotation, handleTextSelect } = annotationsApi;
  const { activeNoteTitle, chatFocusSignal, handleAddQaAttachments, handleAskAiAboutBlock, handleAttachAssistant, handleCaptureSystemScreenshotNative, handleCreateQaSession, handleDeleteQaMessage, handleDeleteQaSession, handleEditAndResendQaMessage, handleExportQaSessionMarkdown, handleLocateRagContextSlice, handleOpenCitationInNewTab, handlePreviewQaCitationContext, handleQaPresetChange, handleRefreshQaSessions, handleRegenerateQaMessage, handleRemoveAttachment, handleRenameQaSession, handleSearchQaSessions, handleSelectQaAttachments, handleSelectQaCitation, handleSelectQaSession, handleStopQa, handleSubmitQa, qaScopePaperOptions, ragContextCitation, resolvePaperTitleByWorkspaceId, selectedQaSessionLoading, setRagContextCitation, updateQaScope } = qaApi;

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

  return (
      <div className="relative h-full min-h-0" hidden={!isActive}>
        <ReaderWorkspace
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
          onStageChange={setWorkspaceStage}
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
          onOpenOriginalPdf={handleOpenOriginalPdf}
          currentPdfPath={currentLocalPdfPath || availablePdfOptions[0]?.path || ''}
          availablePdfOptions={availablePdfOptions}
          onCurrentPdfPathChange={handleSelectProjectPdf}
          pdfAnnotationSaveDirectory={annotationSaveDirectory}
          originalPdfPath={originalPdfPath}
          pdfSource={pdfSource}
          pdfData={pdfData}
          pdfScrollPosition={pdfScrollPosition}
          pdfReadingHeatmap={pdfReadingHeatmap}
          onPdfScrollPositionChange={handlePdfScrollPositionChange}
          onPdfReadingHeatmapChange={handlePdfReadingHeatmapChange}
          blocks={flatBlocks}
          mineruOutlineIndex={mineruOutlineIndex}
          translations={blockTranslations}
          blockReparse={blockReparse}
          onBlockReparseApplied={handleBlockReparseApplied}
          onBlocksReparseApplied={handleBlocksReparseApplied}
          translationDisplayMode={settings.translationDisplayMode}
          translationLanguageLabel={translationTargetLanguageLabel}
          activeBlockId={activeBlockId}
          hoveredBlockId={hoveredBlockId}
          activePdfHighlight={activePdfHighlight}
          pdfHighlightSignal={pdfHighlightSignal}
          blockScrollSignal={blockScrollSignal}
          smoothScroll={settings.smoothScroll}
          enablePdfReadingHeatmap={settings.enablePdfReadingHeatmap}
          softPageShadow={settings.softPageShadow}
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
          onPdfBlockHover={handlePdfBlockHover}
          onPdfBlockSelect={handlePdfBlockSelect}
          onBlockClick={handleBlockClick}
          onAddBlockToNote={handleAddBlockToNote}
          onAskBlockInQa={handleAskBlockInQa}
          onRetranslateBlock={handleRetranslateBlockClick}
          onTranslationDisplayModeChange={onTranslationDisplayModeChange}
          onReaderFontFamilyChange={onReaderFontFamilyChange}
          onTextSelect={handleTextSelect}
          onOpenStandalonePdf={onOpenStandalonePdf}
          onGenerateTranslatedPdf={currentDocument.source === 'native-library' ? () => void handleGenerateTranslatedPdf() : undefined}
          onAttachTranslatedPdf={onAttachTranslatedPdf ? () => void handleAttachTranslatedPdf() : undefined}
          attachTranslatedPdfBusy={attachTranslatedPdfBusy}
          onOpenMineruJson={() => void handleOpenMineruJson()}
          onCloudParse={() => void handleCloudParse()}
          onForceReparse={(overrides) => void handleForceReparse(overrides)}
          onTranslateDocument={() => void handleTranslateDocument()}
          onCancelTranslateDocument={handleCancelDocumentTranslation}
          onOpenPreferences={onOpenPreferences}
          notes={notes}
          onAddSelectionToNote={() => void handleAddSelectionToNote()}
          onDistillSelectionToNote={() => void handleDistillSelectionToNote()}
          onDistillSelectionAppendToCard={() => void handleDistillSelectionToNote({ appendToActiveCard: true })}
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
          onGenerateSummary={(options) => void handleGeneratePaperSummary(true, options?.force)}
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
          onQaRetrievalModeChange={(mode) => setQaRetrievalMode(mode)}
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
          onQaSaveSessionAsNote={(sessionId) => void handleSaveSessionAsNote(sessionId)}
          onQaRegenerateMessage={(messageId) => void handleRegenerateQaMessage(messageId)}
          onQaEditAndResendMessage={(messageId, nextContent) => void handleEditAndResendQaMessage(messageId, nextContent)}
          onQaDeleteMessage={handleDeleteQaMessage}
          onSelectImageAttachments={() => void handleSelectQaAttachments('image')}
          onSelectFileAttachments={() => void handleSelectQaAttachments('file')}
          onAddAttachments={handleAddQaAttachments}
          onCaptureScreenshot={() => void handleCaptureSystemScreenshotNative()}
          onRemoveAttachment={handleRemoveAttachment}
          onCitationClick={handleSelectQaCitation}
          onCitationOpenInNewTab={handleOpenCitationInNewTab}
          onCitationContext={handlePreviewQaCitationContext}
          onSaveAssistantMessageAsNote={handleSaveAssistantMessageAsNote}
          onAppendAssistantMessageToNote={(message) => void handleAppendAssistantMessageToNote(message)}
          qaLoading={selectedQaSessionLoading}
          qaRunningSessionIds={qaRunningSessionIds}
          qaError={qaError}
          selectedExcerpt={selectedExcerpt}
          selectedExcerptTranslation={selectedExcerptTranslation}
          selectedExcerptTranslating={selectedExcerptTranslating}
          selectedExcerptError={selectedExcerptError}
          autoTranslateSelection={settings.enableSelectionTranslation && settings.autoTranslateSelection}
          onAppendSelectedExcerptToQa={() => handleAppendSelectedExcerptToQa()}
          onTranslateSelectedExcerpt={() => void handleTranslateSelectedExcerpt()}
          onClearSelectedExcerpt={handleClearSelectedExcerpt}
          onPdfAnnotationSaveSuccess={handlePdfAnnotationSaveSuccess}
          aiConfigured={aiConfigured}
          overviewConfigured={summaryConfigured}
          assistantDetached={assistantDetached}
          leftSidebarCollapsed={false}
          onToggleLeftSidebar={() => undefined}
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
            onGenerate={() => void handleGenerateDistillPreview()}
            onReidentify={(blockId) => void handleReidentifyDistillPreview(blockId)}
            onConfirm={commitDistillPreview}
            onCancel={handleCancelDistillPreview}
          />
        ) : null}
        {ragContextCitation ? (
          <RagChunkContextPreview
            documentKey={buildReaderRagDocumentKey(currentDocument)}
            citation={ragContextCitation}
            onClose={() => setRagContextCitation(null)}
            onLocate={handleLocateRagContextSlice}
          />
        ) : null}
      </div>
    );
}

export default DocumentReaderTab;

