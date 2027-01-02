import { Suspense, lazy, useEffect, useMemo, useState } from 'react';
import {
  FileText,
  Info,
  Languages,
  MessageSquare,
  PanelRightOpen,
  Settings2,
} from 'lucide-react';
import { useLocaleText } from '../../i18n/uiLanguage';
import type { NoteMutationOptions } from '../../services/notes';
import type {
  Note,
  NoteAnchor,
  NoteAnchorInsertRequest,
  UpdateNoteRequest,
} from '../../types/notes';
import type { LiteratureCategory, LiteraturePaper } from '../../types/library';
import type {
  AssistantPanelKey,
  DocumentChatAttachment,
  DocumentChatCitation,
  DocumentChatMessage,
  DocumentChatRenderMode,
  DocumentChatSession,
  ModelReasoningEffort,
  QaModelPreset,
  QaQuickPromptTemplate,
  QaSessionScopeType,
  QaSessionSearchHit,
  RagOverviewChapterCard,
  RagOverviewExportNoteResult,
  ReaderQaScopeMode,
  SelectedExcerpt,
  SelectedQaChapterScope,
} from '../../types/reader';
import { cn } from '../../utils/cn';
import { perfMark, perfMeasure } from '../../utils/perfTrace';
import { ChatPanel, ChatWorkspacePanel, type QaScopePaperOption } from './assistantSidebarChat';
import type { QaComposerLockedSectionInfo } from './chat/QaComposerBar';
import {
  getAppSettingsSnapshot,
  subscribeAppSettings,
} from '../../app/settings/appSettingsCache';
import { useLongDocOverviewStore } from '../../stores/useLongDocOverviewStore';
import {
  mapItemTypeToDefaultDocType,
  resolveDesktopOverviewModelPreset,
} from './overview/summarySanitizer';
import { LongDocOverviewPanel } from './LongDocOverviewPanel';
import { resolveSidebarEffectivePanel, type ReaderResearchModeControls } from './readerDetachedSidebar';
import {
  InfoDrawerContent,
  TranslateDrawerContent,
} from './assistantSidebarDrawers';
import { SectionCard, SelectionPanel, SummaryPanel } from './assistantSidebarPrimitives';

// S1：摘录面板会拉起 Tiptap/ProseMirror/lowlight（经 NotesSidebar → NoteEditor），
// 改为首次打开「摘录」后再加载，冷启动不再解析编辑器依赖。
const LazyNotesSidebar = lazy(() => {
  perfMark('notesSidebar:start');
  return import('../notes/NotesSidebar').then((module) => {
    perfMeasure('notesSidebar:loaded', 'notesSidebar:start');
    return { default: module.NotesSidebar };
  });
});

export interface AssistantSidebarCoreProps extends ReaderResearchModeControls {
  activePanel: AssistantPanelKey;
  onActivePanelChange: (panel: AssistantPanelKey) => void;
  documentTitle?: string;
  documentMeta?: string;
  documentSource?: string;
  documentPdfName?: string;
  documentJsonName?: string;
  blockCount?: number;
  translatedCount?: number;
  statusMessage?: string;
  hasBlocks: boolean;
  aiConfigured: boolean;
  notes: Note[];
  activeNoteId: string | null;
  notePaperCandidates?: LiteraturePaper[];
  notesLoading: boolean;
  notesSaving: boolean;
  notesError: string;
  pendingAnchorInsert?: NoteAnchorInsertRequest | null;
  onPendingAnchorInsertHandled?: (requestId: string) => void;
  noteEditorSourceId?: string;
  externalUpdateNote?: Note | null;
  onExternalUpdateApply?: (note: Note) => void;
  qaSessions: DocumentChatSession[];
  qaGlobalSessions?: DocumentChatSession[];
  activeQaSession?: DocumentChatSession | null;
  currentPaperWorkspaceId?: string;
  selectedQaSessionId: string;
  qaMessages: DocumentChatMessage[];
  qaInput: string;
  qaAttachments: DocumentChatAttachment[];
  qaModelPresets: QaModelPreset[];
  selectedQaPresetId: string;
  qaRagEnabled: boolean;
  qaRetrievalMode: import('../../types/reader').QaRetrievalMode;
  retrievalRound: number;
  retrievalMaxRounds: number;
  retrievalSteps: import('../../types/reader').QaRetrievalStep[];
  retrievalCitations: DocumentChatCitation[];
  retrievalTrace: import('../../types/reader').QaRetrievalTrace | null;
  qaScopeMode: ReaderQaScopeMode;
  qaScopePaperIds: string[];
  qaScopePaperOptions: QaScopePaperOption[];
  qaScopeCategories?: LiteratureCategory[];
  qaQuickTemplates?: QaQuickPromptTemplate[];
  qaCustomResearchSkills?: import('../../types/reader').QaResearchSkill[];
  chatFocusSignal?: number;
  activeNoteTitle?: string | null;
  selectedChapters?: SelectedQaChapterScope[];
  onRemoveChapterScope?: (nodeId: string) => void;
  onClearChapterScope?: () => void;
  lockedSectionInfo?: QaComposerLockedSectionInfo | null;
  documentItemType?: string | null;
  summaryModelPresetId?: string | null;
  overviewSourceRevision?: number;
  onOverviewJumpToPage?: (pageNumber: number, nodeId?: string) => void;
  onOverviewAskAboutChapter?: (chapter: RagOverviewChapterCard) => void;
  onOverviewNoteExported?: (result: RagOverviewExportNoteResult) => void;
  qaAnswerRenderMode: DocumentChatRenderMode;
  qaReasoningEffort: ModelReasoningEffort;
  qaLoading: boolean;
  qaRunningSessionIds?: string[];
  qaError: string;
  screenshotLoading?: boolean;
  chatLayoutMode?: 'compact' | 'workspace';
  onQaInputChange: (value: string) => void;
  onQaSubmit: (inputOverride?: string, onAccepted?: () => void) => void;
  onQaStop?: () => void;
  onQaPresetChange: (presetId: string) => void;
  onQaRagEnabledChange: (value: boolean) => void;
  onQaRetrievalModeChange: (value: import('../../types/reader').QaRetrievalMode | null) => void;
  onQaScopeChange: (mode: ReaderQaScopeMode, paperIds: string[]) => void;
  onQaAnswerRenderModeChange: (mode: DocumentChatRenderMode) => void;
  onQaReasoningEffortChange: (reasoningEffort: ModelReasoningEffort) => void;
  onQaSessionCreate: (scopeType?: QaSessionScopeType) => void;
  onQaSessionSelect: (sessionId: string, session?: DocumentChatSession) => void;
  onQaSessionRename?: (sessionId: string, title: string) => void;
  onQaSessionDelete: (sessionId: string) => void;
  onQaSearchSessions?: (query: string, scope: 'paper' | 'global' | 'all') => Promise<QaSessionSearchHit[]>;
  onQaRefreshSessions?: () => void;
  resolvePaperTitleByWorkspaceId?: (workspaceId: string) => string | null;
  onQaExportSessionMarkdown?: (sessionId?: string) => void;
  onQaSaveSessionAsNote?: (sessionId?: string) => void;
  onQaRegenerateMessage?: (messageId: string) => void;
  onQaEditAndResendMessage?: (messageId: string, nextContent: string) => void;
  onQaDeleteMessage?: (messageId: string) => void;
  onSelectImageAttachments: () => void;
  onSelectFileAttachments: () => void;
  onAddAttachments?: (attachments: DocumentChatAttachment[]) => void;
  onCaptureScreenshot: () => void;
  onCancelCaptureScreenshot?: () => void;
  onRemoveAttachment: (attachmentId: string) => void;
  onCitationClick: (citation: DocumentChatCitation) => void;
  onCitationOpenInNewTab?: (citation: DocumentChatCitation) => void;
  onCitationContext?: (citation: DocumentChatCitation) => void;
  onCreateStandaloneNote: () => void;
  onSelectNote: (note: Note) => void;
  onUpdateNote: (noteId: string, patch: UpdateNoteRequest, options?: NoteMutationOptions) => Note | void | Promise<Note | void>;
  onDeleteNote: (noteId: string) => void;
  onJumpToNoteAnchor: (note: Note, anchor: NoteAnchor) => void;
  onNotePaperClick?: (paperId: string) => void;
  onAddSelectionToNote: () => void;
  onSaveAssistantMessageAsNote: (message: DocumentChatMessage) => void;
  onAppendAssistantMessageToNote?: (message: DocumentChatMessage) => void;
  selectedExcerpt: SelectedExcerpt | null;
  selectedExcerptTranslation: string;
  selectedExcerptTranslating: boolean;
  selectedExcerptError: string;
  onAppendSelectedExcerptToQa: () => void;
  onTranslateSelectedExcerpt: () => void;
  onClearSelectedExcerpt: () => void;
  onOpenPreferences?: () => void;
}

export interface AssistantSidebarChromeProps {
  panelWidth?: number;
  chatLayoutMode?: 'compact' | 'workspace';
  /** 文档问答是否已脱离为独立浮窗（为 true 时右侧栏保留摘录/翻译/信息面板不卸载） */
  chatDetached?: boolean;
  onDetach?: () => void;
  onAttachBack?: () => void;
}

export type AssistantSidebarProps = AssistantSidebarCoreProps & AssistantSidebarChromeProps;

function AssistantSidebar({
  activePanel,
  onActivePanelChange,
  panelWidth = 408,
  documentTitle,
  documentMeta,
  documentSource,
  documentPdfName,
  documentJsonName,
  blockCount,
  translatedCount,
  statusMessage,
  hasBlocks,
  aiConfigured,
  notes,
  activeNoteId,
  notePaperCandidates = [],
  notesLoading,
  notesSaving,
  notesError,
  pendingAnchorInsert = null,
  onPendingAnchorInsertHandled,
  noteEditorSourceId,
  externalUpdateNote = null,
  onExternalUpdateApply,
  qaSessions,
  qaGlobalSessions,
  activeQaSession,
  currentPaperWorkspaceId,
  selectedQaSessionId,
  qaMessages,
  qaInput,
  qaAttachments,
  qaModelPresets,
  selectedQaPresetId,
  qaRagEnabled,
  qaRetrievalMode,
  retrievalRound,
  retrievalMaxRounds,
  retrievalSteps,
  retrievalCitations,
  retrievalTrace,
  qaScopeMode,
  qaScopePaperIds,
  qaScopePaperOptions,
  qaScopeCategories,
  qaQuickTemplates,
  qaCustomResearchSkills,
  activeResearchSkillId,
  onSelectResearchSkill,
  chatFocusSignal,
  activeNoteTitle,
  selectedChapters,
  onRemoveChapterScope,
  onClearChapterScope,
  lockedSectionInfo,
  documentItemType,
  summaryModelPresetId,
  overviewSourceRevision,
  onOverviewJumpToPage,
  onOverviewAskAboutChapter,
  onOverviewNoteExported,
  qaAnswerRenderMode,
  qaReasoningEffort,
  qaLoading,
  qaRunningSessionIds = [],
  qaError,
  screenshotLoading = false,
  chatLayoutMode = 'compact',
  chatDetached = false,
  onQaInputChange,
  onQaSubmit,
  onQaStop,
  onQaPresetChange,
  onQaRagEnabledChange,
  onQaRetrievalModeChange,
  onQaScopeChange,
  onQaAnswerRenderModeChange,
  onQaReasoningEffortChange,
  onQaSessionCreate,
  onQaSessionSelect,
  onQaSessionRename,
  onQaSessionDelete,
  onQaSearchSessions,
  onQaRefreshSessions,
  resolvePaperTitleByWorkspaceId,
  onQaExportSessionMarkdown,
  onQaSaveSessionAsNote,
  onQaRegenerateMessage,
  onQaEditAndResendMessage,
  onQaDeleteMessage,
  onSelectImageAttachments,
  onSelectFileAttachments,
  onAddAttachments,
  onCaptureScreenshot,
  onCancelCaptureScreenshot,
  onRemoveAttachment,
  onCitationClick,
  onCitationOpenInNewTab,
  onCitationContext,
  onCreateStandaloneNote,
  onSelectNote,
  onUpdateNote,
  onDeleteNote,
  onJumpToNoteAnchor,
  onNotePaperClick,
  onAddSelectionToNote,
  onSaveAssistantMessageAsNote,
  onAppendAssistantMessageToNote,
  selectedExcerpt,
  selectedExcerptTranslation,
  selectedExcerptTranslating,
  selectedExcerptError,
  onAppendSelectedExcerptToQa,
  onTranslateSelectedExcerpt,
  onClearSelectedExcerpt,
  onDetach,
  onAttachBack,
  onOpenPreferences,
}: AssistantSidebarProps) {
  const l = useLocaleText();
  const effectivePanel = resolveSidebarEffectivePanel(activePanel, chatDetached);
  const overviewDocumentKey = (currentPaperWorkspaceId ?? '').replace(/^native-library:/, '').trim();
  const storeDocMeta = useLongDocOverviewStore((state) =>
    overviewDocumentKey ? state.docMetaByKey[overviewDocumentKey] ?? null : null,
  );
  const [cachedSummaryPresetId, setCachedSummaryPresetId] = useState<string>(
    () => getAppSettingsSnapshot()?.settings.summaryModelPresetId ?? '',
  );

  useEffect(() => {
    return subscribeAppSettings(() => {
      setCachedSummaryPresetId(getAppSettingsSnapshot()?.settings.summaryModelPresetId ?? '');
    });
  }, []);

  const resolvedSummaryModelPresetId =
    summaryModelPresetId ?? storeDocMeta?.summaryModelPresetId ?? cachedSummaryPresetId;
  const activeOverviewPreset = useMemo(
    () =>
      resolveDesktopOverviewModelPreset({
        summaryModelPresetId: resolvedSummaryModelPresetId,
        selectedQaPresetId,
        qaModelPresets,
      }),
    [qaModelPresets, resolvedSummaryModelPresetId, selectedQaPresetId],
  );

  const resolvedDocumentItemType = useMemo(() => {
    if (documentItemType) return documentItemType;
    if (storeDocMeta?.itemType) return storeDocMeta.itemType;
    if (!overviewDocumentKey || !Array.isArray(notePaperCandidates)) return null;
    const matched = notePaperCandidates.find((paper) => paper.id === overviewDocumentKey);
    return matched?.itemType ?? null;
  }, [documentItemType, notePaperCandidates, overviewDocumentKey, storeDocMeta?.itemType]);
  const overviewDefaultDocType = useMemo(
    () => mapItemTypeToDefaultDocType(resolvedDocumentItemType),
    [resolvedDocumentItemType],
  );
  const overviewLlmConfig = useMemo(() => {
    if (!activeOverviewPreset) return null;
    const resolvedReasoningEffort =
      activeOverviewPreset.reasoningEffort !== undefined
        ? activeOverviewPreset.reasoningEffort
        : qaReasoningEffort && qaReasoningEffort !== 'auto'
          ? qaReasoningEffort
          : undefined;
    return {
      baseUrl: activeOverviewPreset.baseUrl,
      apiKey: activeOverviewPreset.apiKey,
      model: activeOverviewPreset.model,
      apiMode: activeOverviewPreset.apiMode,
      presetId: activeOverviewPreset.id,
      ...(resolvedReasoningEffort !== undefined
        ? { reasoningEffort: resolvedReasoningEffort }
        : {}),
      ...(typeof activeOverviewPreset.maxOutputTokens === 'number' &&
      Number.isFinite(activeOverviewPreset.maxOutputTokens) &&
      activeOverviewPreset.maxOutputTokens > 0
        ? { maxOutputTokens: activeOverviewPreset.maxOutputTokens }
        : {}),
    };
  }, [activeOverviewPreset, qaReasoningEffort]);
  const paneWidth = effectivePanel
    ? `var(--assistant-committed-width, ${panelWidth}px)`
    : 0;

  // 信息与摘录面板首次打开后常驻挂载：切回问答/翻译时不卸载，避免长文档进度/状态与笔记草稿丢失。
  const [infoPanelMounted, setInfoPanelMounted] = useState(effectivePanel === 'info');
  const [notesPanelMounted, setNotesPanelMounted] = useState(effectivePanel === 'notes');

  useEffect(() => {
    if (effectivePanel === 'info') setInfoPanelMounted(true);
    if (effectivePanel === 'notes') setNotesPanelMounted(true);
  }, [effectivePanel]);

  const togglePanel = (panel: Exclude<AssistantPanelKey, null>) => {
    if (panel === 'chat' && chatDetached) {
      onAttachBack?.();
      onActivePanelChange('chat');
      return;
    }
    onActivePanelChange(effectivePanel === panel ? null : panel);
  };

  const activityItems = [
    {
      key: 'chat' as const,
      label: chatDetached
        ? l('问答（已独立弹出，点击停靠回右侧）', 'Chat (detached — click to dock back)')
        : l('问答', 'Chat'),
      icon: MessageSquare,
      onClick: () => togglePanel('chat'),
    },
    {
      key: 'translate' as const,
      label: l('翻译', 'Translate'),
      icon: Languages,
      onClick: () => togglePanel('translate'),
    },
    {
      key: 'info' as const,
      label: l('信息', 'Info'),
      icon: Info,
      onClick: () => togglePanel('info'),
    },
    {
      key: 'notes' as const,
      label: l('摘录', 'Clips'),
      icon: FileText,
      onClick: () => togglePanel('notes'),
    },
  ];

  return (
    <div className="pq-reader-assistant paperquay-assistant flex h-full min-h-0 overflow-hidden">
      <div
        data-assistant-pane-size
        className={cn(
          'pq-reader-pane overflow-hidden border-l',
          !effectivePanel && 'border-transparent',
        )}
        style={{ width: paneWidth }}
      >
        <div
          data-assistant-pane-size
          data-assistant-content-size
          className="flex h-full flex-col"
          style={{ width: paneWidth, minWidth: paneWidth }}
        >
          <div className="min-h-0 flex-1">
            {effectivePanel === 'chat' ? (
              <ChatWorkspacePanel
                sessions={qaSessions}
                globalSessions={qaGlobalSessions}
                activeSession={activeQaSession}
                currentPaperWorkspaceId={currentPaperWorkspaceId}
                selectedSessionId={selectedQaSessionId}
                messages={qaMessages}
                input={qaInput}
                loading={qaLoading}
                error={qaError}
                hasBlocks={hasBlocks}
                selectedExcerpt={selectedExcerpt}
                attachments={qaAttachments}
                qaModelPresets={qaModelPresets}
                selectedQaPresetId={selectedQaPresetId}
                qaRagEnabled={qaRagEnabled}
                qaRetrievalMode={qaRetrievalMode}
                retrievalRound={retrievalRound}
                retrievalMaxRounds={retrievalMaxRounds}
                retrievalSteps={retrievalSteps}
                retrievalCitations={retrievalCitations}
                retrievalTrace={retrievalTrace}
                qaScopeMode={qaScopeMode}
                qaScopePaperIds={qaScopePaperIds}
                qaScopePaperOptions={qaScopePaperOptions}
                qaScopeCategories={qaScopeCategories}
                qaQuickTemplates={qaQuickTemplates}
                qaCustomResearchSkills={qaCustomResearchSkills}
                activeResearchSkillId={activeResearchSkillId}
                onSelectResearchSkill={onSelectResearchSkill}
                qaAnswerRenderMode={qaAnswerRenderMode}
                qaReasoningEffort={qaReasoningEffort}
                screenshotLoading={screenshotLoading}
                runningSessionIds={qaRunningSessionIds}
                layoutMode={chatLayoutMode}
                chatFocusSignal={chatFocusSignal}
                activeNoteTitle={activeNoteTitle}
                selectedChapters={selectedChapters}
                onRemoveChapterScope={onRemoveChapterScope}
                onClearChapterScope={onClearChapterScope}
                lockedSectionInfo={lockedSectionInfo}
                onInputChange={onQaInputChange}
                onSubmit={onQaSubmit}
                onStop={onQaStop}
                onQaPresetChange={onQaPresetChange}
                onQaRagEnabledChange={onQaRagEnabledChange}
                onQaRetrievalModeChange={onQaRetrievalModeChange}
                onQaScopeChange={onQaScopeChange}
                onQaAnswerRenderModeChange={onQaAnswerRenderModeChange}
                onQaReasoningEffortChange={onQaReasoningEffortChange}
                onSessionCreate={onQaSessionCreate}
                onSessionSelect={onQaSessionSelect}
                onSessionRename={onQaSessionRename}
                onSessionDelete={onQaSessionDelete}
                onSearchSessions={onQaSearchSessions}
                onRefreshSessions={onQaRefreshSessions}
                resolvePaperTitleByWorkspaceId={resolvePaperTitleByWorkspaceId}
                onExportSessionMarkdown={onQaExportSessionMarkdown}
                onSaveSessionAsNote={onQaSaveSessionAsNote}
                onRegenerateMessage={onQaRegenerateMessage}
                onEditAndResendMessage={onQaEditAndResendMessage}
                onDeleteMessage={onQaDeleteMessage}
                onAppendSelectedExcerpt={onAppendSelectedExcerptToQa}
                onSelectImageAttachments={onSelectImageAttachments}
                onSelectFileAttachments={onSelectFileAttachments}
                onAddAttachments={onAddAttachments}
                onCaptureScreenshot={onCaptureScreenshot}
                onCancelCaptureScreenshot={onCancelCaptureScreenshot}
                onRemoveAttachment={onRemoveAttachment}
                onCitationClick={onCitationClick}
                onCitationOpenInNewTab={onCitationOpenInNewTab}
                onCitationContext={onCitationContext}
                onSaveAssistantMessageAsNote={onSaveAssistantMessageAsNote}
                onAppendAssistantMessageToNote={onAppendAssistantMessageToNote}
                onDetachAssistant={onDetach}
                onCollapseSidebar={() => onActivePanelChange(null)}
              />
            ) : null}

            {effectivePanel === 'translate' ? (
              <TranslateDrawerContent
                selectedExcerpt={selectedExcerpt}
                selectedExcerptTranslation={selectedExcerptTranslation}
                selectedExcerptTranslating={selectedExcerptTranslating}
                selectedExcerptError={selectedExcerptError}
                aiConfigured={aiConfigured}
                onAppendSelectedExcerptToQa={onAppendSelectedExcerptToQa}
                onTranslateSelectedExcerpt={onTranslateSelectedExcerpt}
                onClearSelectedExcerpt={onClearSelectedExcerpt}
                onCollapse={() => onActivePanelChange(null)}
              />
            ) : null}

            <div
              data-testid="assistant-info-panel-host"
              className="flex h-full min-h-0 flex-col overflow-y-auto"
              hidden={effectivePanel !== 'info'}
            >
              {infoPanelMounted ? (
                <>
                  <div className="shrink-0">
                    <InfoDrawerContent
                      documentTitle={documentTitle}
                      documentMeta={documentMeta}
                      documentSource={documentSource}
                      documentPdfName={documentPdfName}
                      documentJsonName={documentJsonName}
                      blockCount={blockCount}
                      translatedCount={translatedCount}
                      statusMessage={statusMessage}
                      hasBlocks={hasBlocks}
                      aiConfigured={aiConfigured}
                      onCollapse={() => onActivePanelChange(null)}
                    />
                  </div>
                  {overviewDocumentKey ? (
                    <div className="px-4 pb-4">
                      <LongDocOverviewPanel
                        key={`${overviewDocumentKey}:${overviewSourceRevision ?? 0}`}
                        documentKey={overviewDocumentKey}
                        sourceRevision={overviewSourceRevision}
                        paperId={overviewDocumentKey}
                        paperTitle={documentTitle}
                        defaultDocType={overviewDefaultDocType}
                        loadPersistedOnMount={true}
                        aiConfigured={aiConfigured}
                        llmConfig={overviewLlmConfig}
                        modelKey={activeOverviewPreset?.model}
                        onJumpToPage={onOverviewJumpToPage}
                        onAskAboutChapter={onOverviewAskAboutChapter}
                        onNoteExported={onOverviewNoteExported}
                      />
                    </div>
                  ) : null}
                </>
              ) : null}
            </div>

            <div className="h-full min-h-0" hidden={effectivePanel !== 'notes'}>
              {notesPanelMounted ? (
                <Suspense fallback={null}>
                  <LazyNotesSidebar
                    notes={notes}
                    activeNoteId={activeNoteId}
                    papers={notePaperCandidates}
                    documentTitle={documentTitle}
                    loading={notesLoading}
                    saving={notesSaving}
                    error={notesError}
                    selectedExcerpt={selectedExcerpt}
                    pendingAnchorInsert={pendingAnchorInsert}
                    onPendingAnchorInsertHandled={onPendingAnchorInsertHandled}
                    noteEditorSourceId={noteEditorSourceId}
                    externalUpdateNote={externalUpdateNote}
                    onExternalUpdateApply={onExternalUpdateApply}
                    onAddSelectionToNote={onAddSelectionToNote}
                    onCreateStandaloneNote={onCreateStandaloneNote}
                    onSelectNote={onSelectNote}
                    onUpdateNote={onUpdateNote}
                    onDeleteNote={onDeleteNote}
                    onJumpToNoteAnchor={onJumpToNoteAnchor}
                    onPaperClick={onNotePaperClick}
                    onCollapse={() => onActivePanelChange(null)}
                  />
                </Suspense>
              ) : null}
            </div>

          </div>
        </div>
      </div>

      <div className="pq-reader-pane z-10 flex h-full w-12 flex-col items-center rounded-none border-l py-4 shadow-[var(--pq-shadow-soft)]">
        <div className="flex flex-col items-center gap-1.5">
          {activityItems.map((item) => {
            const active = effectivePanel === item.key;
            const detachedBadge = item.key === 'chat' && chatDetached;
            const Icon = item.icon;
            return (
              <button
                key={item.key}
                type="button"
                onClick={item.onClick}
                title={item.label}
                aria-label={item.label}
                aria-pressed={active || detachedBadge}
                className={cn(
                  'relative flex h-10 w-10 items-center justify-center rounded-xl transition',
                  active
                    ? 'bg-[var(--pq-accent-soft)] text-[var(--pq-accent)] ring-1 ring-[var(--pq-accent-ring)]'
                    : detachedBadge
                      ? 'bg-[var(--pq-surface-2)] text-[var(--pq-accent)] hover:bg-[var(--pq-accent-soft)]'
                      : 'text-[var(--pq-text-muted)] hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]',
                )}
              >
                {active ? (
                  <span className="absolute bottom-2 left-0 top-2 w-0.5 rounded-full bg-[var(--pq-accent)]" />
                ) : null}
                {detachedBadge ? (
                  <span className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-[var(--pq-accent)]" />
                ) : null}
                <Icon className="h-[18px] w-[18px]" strokeWidth={1.9} />
              </button>
            );
          })}
        </div>

        <div className="mt-auto flex flex-col items-center gap-1.5">
          {onAttachBack ? (
            <button
              type="button"
              onClick={onAttachBack}
              aria-label={l('停靠回侧边栏', 'Dock Back to Sidebar')}
              title={l('停靠回侧边栏', 'Dock Back to Sidebar')}
              className="pq-icon-button h-10 w-10"
            >
              <PanelRightOpen className="h-[18px] w-[18px]" strokeWidth={1.9} />
            </button>
          ) : null}

          {onOpenPreferences ? (
            <button
              type="button"
              onClick={onOpenPreferences}
              aria-label={l('设置', 'Settings')}
              title={l('设置', 'Settings')}
              className="pq-icon-button h-10 w-10"
            >
              <Settings2 className="h-[18px] w-[18px]" strokeWidth={1.9} />
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export { AssistantSidebar, ChatPanel, ChatWorkspacePanel, SectionCard, SelectionPanel, SummaryPanel };
