import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Download,
  ExternalLink,
  FilePlus2,
  FileText,
  Globe,
  Loader2,
  MessageSquare,
  MessageSquareText,
  PanelRightClose,
  PanelRightOpen,
  Plus,
  Sparkles,
} from 'lucide-react';
import { ModelPresetPicker } from '../../components/ModelPresetPicker';
import { useImeSafeTextareaValue } from '../../hooks/useImeSafeTextareaValue';
import { useWheelScrollDelegate } from '../../hooks/useWheelScrollDelegate';
import type { LiteratureCategory } from '../../types/library';
import type {
  DocumentChatAttachment,
  DocumentChatCitation,
  DocumentChatMessage,
  DocumentChatRenderMode,
  DocumentChatSession,
  ModelReasoningEffort,
  QaModelPreset,
  QaQuickPromptTemplate,
  QaResearchSkill,
  QaRetrievalMode,
  QaRetrievalStep,
  QaRetrievalTrace,
  QaSessionScopeType,
  QaSessionSearchHit,
  ReaderQaScopeMode,
  SelectedExcerpt,
} from '../../types/reader';
import { copyTextToClipboard } from '../../utils/clipboard';
import { cn } from '../../utils/cn';
import { SectionCard } from './assistantSidebarPrimitives';
import {
  createReaderChatCopyFeedbackController,
  type ReaderChatCopyFeedback,
} from './readerChatCopyFeedback';
import { ChatHistoryPopover } from './chat/ChatHistoryPopover';
import {
  isNearScrollBottom,
  useReaderChatLocaleText,
  type QaScopePaperOption,
} from './chat/chatHelpers';
import { ChatMessageRow } from './chat/ChatMessageRow';
import { QaComposerBar } from './chat/QaComposerBar';
import { QaEmptyResearchModeGrid } from './chat/QaResearchModeBar';
import type { ReaderResearchModeControls } from './readerDetachedSidebar';
import { QA_RESEARCH_SKILLS } from '../../shared/qaResearchSkills.cjs';

export type { QaScopePaperOption };

export interface ChatWorkspacePanelProps extends ReaderResearchModeControls {
  sessions: DocumentChatSession[];
  globalSessions?: DocumentChatSession[];
  activeSession?: DocumentChatSession | null;
  currentPaperWorkspaceId?: string;
  selectedSessionId: string;
  messages: DocumentChatMessage[];
  input: string;
  loading: boolean;
  error: string;
  hasBlocks: boolean;
  selectedExcerpt: SelectedExcerpt | null;
  attachments: DocumentChatAttachment[];
  qaModelPresets: QaModelPreset[];
  selectedQaPresetId: string;
  qaRagEnabled: boolean;
  qaRetrievalMode: QaRetrievalMode;
  retrievalRound: number;
  retrievalMaxRounds: number;
  retrievalSteps: QaRetrievalStep[];
  retrievalCitations: DocumentChatCitation[];
  retrievalTrace: QaRetrievalTrace | null;
  qaScopeMode: ReaderQaScopeMode;
  qaScopePaperIds: string[];
  qaScopePaperOptions: QaScopePaperOption[];
  qaScopeCategories?: LiteratureCategory[];
  qaQuickTemplates?: QaQuickPromptTemplate[];
  qaCustomResearchSkills?: import('../../types/reader').QaResearchSkill[];
  qaAnswerRenderMode: DocumentChatRenderMode;
  qaReasoningEffort: ModelReasoningEffort;
  screenshotLoading: boolean;
  runningSessionIds?: string[];
  assistantDetached?: boolean;
  layoutMode?: 'compact' | 'workspace';
  chatFocusSignal?: number;
  activeNoteTitle?: string | null;
  onInputChange: (value: string) => void;
  onSubmit: (inputOverride?: string, onAccepted?: () => void) => void;
  onStop?: () => void;
  onQaPresetChange: (presetId: string) => void;
  onQaRagEnabledChange: (value: boolean) => void;
  onQaRetrievalModeChange: (value: QaRetrievalMode | null) => void;
  onQaScopeChange: (mode: ReaderQaScopeMode, paperIds: string[]) => void;
  onQaAnswerRenderModeChange: (mode: DocumentChatRenderMode) => void;
  onQaReasoningEffortChange: (reasoningEffort: ModelReasoningEffort) => void;
  onSessionCreate: (scopeType?: QaSessionScopeType) => void;
  onSessionSelect: (sessionId: string, session?: DocumentChatSession) => void;
  onSessionRename?: (sessionId: string, nextTitle: string) => void;
  onSessionDelete: (sessionId: string) => void;
  onSearchSessions?: (query: string, scope: 'paper' | 'global' | 'all') => Promise<QaSessionSearchHit[]>;
  onRefreshSessions?: () => void;
  resolvePaperTitleByWorkspaceId?: (workspaceId: string) => string | null;
  onExportSessionMarkdown?: (sessionId?: string) => void;
  onSaveSessionAsNote?: (sessionId?: string) => void;
  onRegenerateMessage?: (messageId: string) => void;
  onEditAndResendMessage?: (messageId: string, nextContent: string) => void;
  onDeleteMessage?: (messageId: string) => void;
  onAppendSelectedExcerpt: () => void;
  onSelectImageAttachments: () => void;
  onSelectFileAttachments: () => void;
  onAddAttachments?: (attachments: DocumentChatAttachment[]) => void;
  onCaptureScreenshot: () => void;
  onRemoveAttachment: (attachmentId: string) => void;
  onDetachAssistant?: () => void;
  onAttachAssistant?: () => void;
  onCollapseSidebar?: () => void;
  onCitationClick?: (citation: DocumentChatCitation) => void;
  onCitationOpenInNewTab?: (citation: DocumentChatCitation) => void;
  onCitationContext?: (citation: DocumentChatCitation) => void;
  onSaveAssistantMessageAsNote?: (message: DocumentChatMessage) => void;
  onAppendAssistantMessageToNote?: (message: DocumentChatMessage) => void;
}

export function ChatWorkspacePanel({
  sessions,
  globalSessions = [],
  activeSession: activeSessionProp,
  currentPaperWorkspaceId = '',
  selectedSessionId,
  messages,
  input,
  loading,
  error,
  hasBlocks,
  selectedExcerpt,
  attachments,
  qaModelPresets,
  selectedQaPresetId,
  qaRagEnabled,
  qaRetrievalMode,
  retrievalRound: _retrievalRound,
  retrievalMaxRounds: _retrievalMaxRounds,
  retrievalSteps: _retrievalSteps,
  retrievalCitations: _retrievalCitations,
  retrievalTrace: _retrievalTrace,
  qaScopeMode,
  qaScopePaperIds,
  qaScopePaperOptions,
  qaScopeCategories = [],
  qaQuickTemplates = [],
  qaCustomResearchSkills = [],
  activeResearchSkillId,
  onSelectResearchSkill,
  qaAnswerRenderMode,
  qaReasoningEffort,
  screenshotLoading,
  runningSessionIds = [],
  assistantDetached = false,
  layoutMode = 'compact',
  chatFocusSignal = 0,
  activeNoteTitle = null,
  onInputChange,
  onSubmit,
  onStop,
  onQaPresetChange,
  onQaRagEnabledChange,
  onQaRetrievalModeChange,
  onQaScopeChange,
  onQaAnswerRenderModeChange,
  onQaReasoningEffortChange,
  onSessionCreate,
  onSessionSelect,
  onSessionRename,
  onSessionDelete,
  onSearchSessions,
  onRefreshSessions,
  resolvePaperTitleByWorkspaceId,
  onExportSessionMarkdown,
  onSaveSessionAsNote,
  onRegenerateMessage,
  onEditAndResendMessage,
  onDeleteMessage,
  onAppendSelectedExcerpt,
  onSelectImageAttachments,
  onSelectFileAttachments,
  onAddAttachments,
  onCaptureScreenshot,
  onRemoveAttachment,
  onDetachAssistant,
  onAttachAssistant,
  onCollapseSidebar,
  onCitationClick,
  onCitationOpenInNewTab,
  onCitationContext,
  onSaveAssistantMessageAsNote,
  onAppendAssistantMessageToNote,
}: ChatWorkspacePanelProps) {
  const l = useReaderChatLocaleText();
  const locale = l('zh-CN', 'en-US') as 'zh-CN' | 'en-US';
  const panelRef = useRef<HTMLDivElement | null>(null);
  const historyPopoverRef = useRef<HTMLDivElement | null>(null);
  const historyButtonRef = useRef<HTMLButtonElement | null>(null);
  const chatRootRef = useRef<HTMLDivElement | null>(null);
  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  const messageEndRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const shouldStickToBottomRef = useRef(true);
  const previousLastMessageIdRef = useRef<string | null>(null);
  const composerInput = useImeSafeTextareaValue(input, onInputChange);
  const handleChatWheelCapture = useWheelScrollDelegate({ rootRef: chatRootRef });
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyScopeTab, setHistoryScopeTab] = useState<'paper' | 'global' | 'all'>('paper');
  const [copyFeedback, setCopyFeedback] = useState<ReaderChatCopyFeedback | null>(null);
  const copyFeedbackControllerRef = useRef<ReturnType<typeof createReaderChatCopyFeedbackController> | null>(null);
  if (!copyFeedbackControllerRef.current) {
    copyFeedbackControllerRef.current = createReaderChatCopyFeedbackController(setCopyFeedback);
  }
  const activePreset =
    qaModelPresets.find((preset) => preset.id === selectedQaPresetId) ?? qaModelPresets[0] ?? null;
  const runningSessionIdSet = useMemo(() => new Set(runningSessionIds), [runningSessionIds]);
  const workspaceMode = layoutMode === 'workspace';
  const orderedPaperSessions = useMemo(
    () => [...sessions].sort((left, right) => right.updatedAt - left.updatedAt),
    [sessions],
  );
  const orderedGlobalSessions = useMemo(
    () => [...globalSessions].sort((left, right) => right.updatedAt - left.updatedAt),
    [globalSessions],
  );
  const activeSession =
    activeSessionProp ??
    orderedPaperSessions.find((session) => session.id === selectedSessionId) ??
    orderedGlobalSessions.find((session) => session.id === selectedSessionId) ??
    orderedPaperSessions[0] ??
    orderedGlobalSessions[0] ??
    null;
  const isActiveGlobalSession = activeSession?.scopeType === 'global';
  const isActiveExternalPaperSession = Boolean(
    activeSession &&
      activeSession.scopeType !== 'global' &&
      activeSession.workspaceId &&
      currentPaperWorkspaceId &&
      activeSession.workspaceId !== currentPaperWorkspaceId,
  );
  const selectedSessionRunning = Boolean(
    activeSession && runningSessionIdSet.has(activeSession.id),
  );
  const streamingAssistantMessage =
    selectedSessionRunning && messages[messages.length - 1]?.role === 'assistant';

  useEffect(() => {
    if (chatFocusSignal > 0) {
      window.requestAnimationFrame(() => textareaRef.current?.focus());
    }
  }, [chatFocusSignal]);

  const handleCopyMessage = useCallback(async (messageId: string, content: string) => {
    const controller = copyFeedbackControllerRef.current;
    if (!controller || !content.trim()) return;
    const requestId = controller.begin();

    try {
      const copied = await copyTextToClipboard(content, { preserveWhitespace: true });
      controller.resolve(requestId, {
        messageId,
        status: copied ? 'success' : 'error',
      });
    } catch {
      controller.resolve(requestId, { messageId, status: 'error' });
    }
  }, []);

  // The streaming bubble grows outside React state; keep the pre-refactor auto-scroll behavior.
  const handleStreamingContentChange = useCallback(() => {
    const scrollElement = chatScrollRef.current;

    if (!scrollElement) {
      return;
    }

    if (!shouldStickToBottomRef.current && !isNearScrollBottom(scrollElement)) {
      return;
    }

    shouldStickToBottomRef.current = true;
    window.requestAnimationFrame(() => {
      const nextScrollElement = chatScrollRef.current;

      if (
        !nextScrollElement ||
        (!shouldStickToBottomRef.current && !isNearScrollBottom(nextScrollElement))
      ) {
        return;
      }

      nextScrollElement.scrollTop = nextScrollElement.scrollHeight;
    });
  }, []);

  const handleCreateSessionClick = useCallback(
    (scopeType?: QaSessionScopeType) => {
      onSessionCreate(scopeType);
      setHistoryOpen(false);
      window.requestAnimationFrame(() => textareaRef.current?.focus());
    },
    [onSessionCreate],
  );

  const suggestionPrompts = [
    l('用三点总结这篇论文的核心贡献。', 'Summarize the core contributions of this paper in three points.'),
    l('这个方法相比基线模型有哪些优势？', 'What advantages does this method have over the baseline models?'),
    l('解释实验设置和最重要的结果。', 'Explain the experimental setup and the most important results.'),
  ];

  useEffect(() => {
    const controller = copyFeedbackControllerRef.current;
    controller?.reset();
    return () => controller?.invalidate();
  }, [selectedSessionId]);

  useEffect(() => {
    const scrollElement = chatScrollRef.current;

    if (!scrollElement) {
      return;
    }

    const lastMessageId = messages[messages.length - 1]?.id ?? null;
    const lastMessageChanged = previousLastMessageIdRef.current !== lastMessageId;

    previousLastMessageIdRef.current = lastMessageId;

    if (lastMessageChanged) {
      shouldStickToBottomRef.current = true;
    }

    if (!shouldStickToBottomRef.current && !isNearScrollBottom(scrollElement)) {
      return;
    }

    shouldStickToBottomRef.current = true;
    window.requestAnimationFrame(() => {
      const nextScrollElement = chatScrollRef.current;

      if (!nextScrollElement || (!shouldStickToBottomRef.current && !isNearScrollBottom(nextScrollElement))) {
        return;
      }

      nextScrollElement.scrollTop = nextScrollElement.scrollHeight;
    });
  }, [loading, messages]);

  useEffect(() => {
    if (!historyOpen) {
      return undefined;
    }

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;

      if (
        target &&
        (historyPopoverRef.current?.contains(target) ||
          historyButtonRef.current?.contains(target))
      ) {
        return;
      }

      setHistoryOpen(false);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setHistoryOpen(false);
      }
    };

    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);

    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [historyOpen]);

  return (
    <div
      ref={panelRef}
      className={cn(
        'pq-chat-workspace paperquay-assistant relative flex h-full min-h-0 overflow-hidden bg-transparent',
        workspaceMode && 'min-h-[520px]',
      )}
    >
      <div
        ref={chatRootRef}
        onWheelCapture={handleChatWheelCapture}
        className="flex min-h-0 min-w-0 flex-1 flex-col"
      >
        <div className="pq-toolbar px-3 py-3 sm:px-4">
          <div
            className={cn(
              'grid min-h-10 items-center gap-2 sm:gap-3',
              workspaceMode
                ? 'grid-cols-[minmax(0,1fr)_minmax(0,auto)_auto]'
                : 'grid-cols-[minmax(0,1fr)_auto]',
            )}
          >
            <div className={cn('min-w-0 pr-1', !workspaceMode && 'hidden')}>
              <div className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[var(--pq-text-faint)]">
                {l('会话', 'SESSION')}
              </div>
              <div className="mt-1 truncate text-sm font-semibold text-[var(--pq-text)]">
                {activeSession?.title || l('新会话', 'New Chat')}
              </div>
            </div>

            <ModelPresetPicker
              l={l}
              presets={qaModelPresets}
              selectedPresetId={selectedQaPresetId}
              onChange={onQaPresetChange}
              title={l('选择问答模型', 'Choose QA model')}
              className="min-w-0"
              pill
            />

            <div className="flex min-w-0 shrink-0 items-center justify-end gap-1.5 sm:gap-2">
              {messages.length > 0 && onExportSessionMarkdown ? (
                <button
                  type="button"
                  onClick={() => onExportSessionMarkdown(selectedSessionId)}
                  title={l('导出整段对话为 Markdown', 'Export chat as Markdown')}
                  aria-label={l('导出整段对话为 Markdown', 'Export chat as Markdown')}
                  className="pq-icon-button h-8 w-8"
                >
                  <Download className="h-3.5 w-3.5" strokeWidth={1.9} />
                </button>
              ) : null}
              {messages.length > 0 && onSaveSessionAsNote ? (
                <button
                  type="button"
                  onClick={() => onSaveSessionAsNote(selectedSessionId)}
                  title={l('将整段对话存为笔记', 'Save full chat as note')}
                  aria-label={l('将整段对话存为笔记', 'Save full chat as note')}
                  className="pq-icon-button h-8 w-8"
                >
                  <FilePlus2 className="h-3.5 w-3.5" strokeWidth={1.9} />
                </button>
              ) : null}
              {assistantDetached && onAttachAssistant ? (
                <button
                  type="button"
                  onClick={onAttachAssistant}
                  title={l('停靠回侧边栏', 'Dock back to sidebar')}
                  aria-label={l('停靠回侧边栏', 'Dock back to sidebar')}
                  className="pq-icon-button h-8 w-8"
                >
                  <PanelRightOpen className="h-3.5 w-3.5" strokeWidth={1.9} />
                </button>
              ) : null}
              {!assistantDetached && onDetachAssistant ? (
                <button
                  type="button"
                  onClick={onDetachAssistant}
                  title={l('弹出为浮动窗口', 'Open as floating window')}
                  aria-label={l('弹出为浮动窗口', 'Open as floating window')}
                  className="pq-icon-button h-8 w-8"
                >
                  <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.9} />
                </button>
              ) : null}
              <button
                ref={historyButtonRef}
                type="button"
                onClick={() =>
                  setHistoryOpen((open) => {
                    const nextOpen = !open;
                    if (nextOpen) {
                      setHistoryScopeTab(isActiveGlobalSession ? 'global' : 'paper');
                    }
                    return nextOpen;
                  })
                }
                title={l('历史记录', 'History')}
                aria-label={l('历史记录', 'History')}
                aria-expanded={historyOpen}
                className={cn(
                  'pq-icon-button h-8 w-8',
                  historyOpen && '!bg-[var(--pq-accent-soft)] !text-[var(--pq-accent)]',
                )}
              >
                <MessageSquareText className="h-3.5 w-3.5" strokeWidth={1.9} />
              </button>
              <button
                type="button"
                onClick={() => handleCreateSessionClick()}
                title={l('新建会话', 'New Chat')}
                aria-label={l('新建会话', 'New Chat')}
                className="pq-icon-button h-8 w-8 shrink-0 !text-[var(--pq-accent)] hover:!bg-[var(--pq-accent-soft)] hover:!text-[var(--pq-accent-hover)]"
              >
                <Plus className="h-3.5 w-3.5" strokeWidth={1.9} />
              </button>
              {onCollapseSidebar ? (
                <button
                  type="button"
                  onClick={onCollapseSidebar}
                  title={l('收起侧边栏', 'Collapse sidebar')}
                  aria-label={l('收起侧边栏', 'Collapse sidebar')}
                  className="pq-icon-button h-8 w-8"
                >
                  <PanelRightClose className="h-3.5 w-3.5" strokeWidth={1.9} />
                </button>
              ) : null}
            </div>
          </div>
        </div>

        {isActiveGlobalSession ? (
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--pq-border-subtle)] bg-[var(--pq-accent-soft)]/50 px-3.5 py-1.5 text-[11px] text-[var(--pq-accent)]">
            <div className="flex min-w-0 items-center gap-1.5">
              <Globe className="h-3.5 w-3.5 shrink-0" strokeWidth={1.9} />
              <span className="truncate font-medium">
                {l(
                  '跨文献全局会话 · 切换任意论文均可继续查看与续聊',
                  'Cross-paper global chat · available across all open papers',
                )}
              </span>
            </div>
          </div>
        ) : isActiveExternalPaperSession && activeSession?.workspaceId ? (
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--pq-border-subtle)] bg-[var(--pq-surface-2)] px-3.5 py-1.5 text-[11px] text-[var(--pq-text-muted)]">
            <div className="flex min-w-0 items-center gap-1.5">
              <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--pq-accent)]" strokeWidth={1.8} />
              <span className="truncate">
                {l(
                  `跨会话查看：${resolvePaperTitleByWorkspaceId?.(activeSession.workspaceId) ?? activeSession.workspaceId}`,
                  `Viewing session from: ${resolvePaperTitleByWorkspaceId?.(activeSession.workspaceId) ?? activeSession.workspaceId}`,
                )}
              </span>
            </div>
          </div>
        ) : null}

        <div
          ref={chatScrollRef}
          data-wheel-scroll-target
          onScroll={(event) => {
            shouldStickToBottomRef.current = isNearScrollBottom(event.currentTarget);
          }}
          onWheelCapture={(event) => {
            if (event.deltaY < 0) {
              shouldStickToBottomRef.current = false;
            }
          }}
          className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain bg-transparent px-4 py-6 sm:px-5"
        >
          {messages.length === 0 ? (
            <div className="flex min-h-full items-center justify-center">
              <div className="pq-msg-in mx-auto w-full max-w-md text-center">
                <span className="mx-auto inline-flex h-14 w-14 items-center justify-center rounded-2xl bg-[var(--pq-accent-soft)] text-[var(--pq-accent)]">
                  <MessageSquareText className="h-6 w-6" strokeWidth={1.8} />
                </span>
                <h2 className="mt-5 text-xl font-semibold tracking-tight text-[var(--pq-text)]">
                  {l('开始文档问答', 'Start document chat')}
                </h2>
                <p className="mx-auto mt-2 max-w-sm text-sm leading-6 text-[var(--pq-text-muted)]">
                  {l(
                    '可直接提问、粘贴图片或拖入文件；点选下方科研模式或输入 `/` 一键精读、体检与综述，输入 `@page N` / `@refs` / `@notes` 注入定向上下文。',
                    'Ask directly, paste images, or drop files. Pick a research mode below or type `/` for structured reading, audits, and synthesis; use `@page N` / `@refs` / `@notes` to pin context.',
                  )}
                </p>

                <QaEmptyResearchModeGrid
                  l={l}
                  skills={[...(QA_RESEARCH_SKILLS as QaResearchSkill[]), ...qaCustomResearchSkills]}
                  activeResearchSkillId={activeResearchSkillId}
                  onSelectSkill={(skillId) => {
                    onSelectResearchSkill?.(skillId);
                    window.requestAnimationFrame(() => textareaRef.current?.focus());
                  }}
                />

                {qaQuickTemplates.length > 0 ? (
                  <div className="mt-4">
                    <div className="mb-1.5 text-left text-[11px] font-medium text-[var(--pq-text-faint)]">
                      {l('快捷模板', 'Quick templates')}
                    </div>
                    <div className="flex flex-wrap justify-start gap-1.5">
                      {qaQuickTemplates.slice(0, 6).map((tpl) => (
                        <button
                          key={tpl.id}
                          type="button"
                          onClick={() => {
                            composerInput.setValue(tpl.command);
                            window.requestAnimationFrame(() => textareaRef.current?.focus());
                          }}
                          title={tpl.prompt}
                          className="rounded-full border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-2.5 py-1 text-xs font-medium text-[var(--pq-text-muted)] transition hover:border-[var(--pq-accent-border)] hover:bg-[var(--pq-accent-soft)] hover:text-[var(--pq-accent)]"
                        >
                          <span className="font-mono text-[var(--pq-accent)]">{tpl.command}</span>
                          <span className="ml-1">{tpl.label}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}

                <div className="mt-5 grid gap-2.5 text-left sm:grid-cols-2">
                  {suggestionPrompts.map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      onClick={() => composerInput.setValue(prompt)}
                      className="group/sg flex h-full items-start gap-2.5 rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-3.5 py-3 text-left text-sm leading-6 text-[var(--pq-text-muted)] transition hover:border-[var(--pq-accent-border)] hover:bg-[var(--pq-accent-soft)] hover:text-[var(--pq-text)]"
                    >
                      <Sparkles
                        className="mt-0.5 h-4 w-4 shrink-0 text-[var(--pq-text-faint)] transition group-hover/sg:text-[var(--pq-accent)]"
                        strokeWidth={1.8}
                      />
                      <span>{prompt}</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          ) : (
            <div className="mx-auto max-w-3xl space-y-6">
              {messages.map((message) => (
                <ChatMessageRow
                  key={message.id}
                  message={message}
                  sessionId={selectedSessionId}
                  l={l}
                  locale={locale}
                  loading={loading}
                  copyFeedback={copyFeedback?.messageId === message.id ? copyFeedback : null}
                  activeNoteTitle={activeNoteTitle}
                  onCopy={handleCopyMessage}
                  onCitationClick={onCitationClick}
                  onCitationOpenInNewTab={onCitationOpenInNewTab}
                  onCitationContext={onCitationContext}
                  onSaveAssistantMessageAsNote={onSaveAssistantMessageAsNote}
                  onAppendAssistantMessageToNote={onAppendAssistantMessageToNote}
                  onRegenerateMessage={onRegenerateMessage}
                  onEditAndResendMessage={onEditAndResendMessage}
                  onDeleteMessage={onDeleteMessage}
                  onStreamingContentChange={handleStreamingContentChange}
                  retrievalMode={qaRetrievalMode}
                />
              ))}

              {loading && !streamingAssistantMessage ? (
                <div className="pq-msg-in flex items-center gap-2 text-[15px] text-[var(--pq-text-muted)]">
                  <Loader2 className="h-4 w-4 animate-spin text-[var(--pq-accent)]" strokeWidth={1.9} />
                  <span>
                    {activePreset
                      ? l(`${activePreset.label} 回复中…`, `${activePreset.label} is replying…`)
                      : l('模型回复中…', 'Model is replying…')}
                  </span>
                </div>
              ) : null}

              <div ref={messageEndRef} />
            </div>
          )}

          {error ? (
            <div className="mt-4 rounded-2xl border border-[color-mix(in_srgb,var(--pq-danger)_28%,transparent)] bg-[var(--pq-error-bg)] px-4 py-3 text-sm text-[var(--pq-danger)]">
              {error}
            </div>
          ) : null}
        </div>

        <QaComposerBar
          l={l}
          textareaRef={textareaRef}
          composerInput={composerInput}
          hasBlocks={hasBlocks}
          selectedExcerpt={selectedExcerpt}
          attachments={attachments}
          qaRagEnabled={qaRagEnabled}
          qaRetrievalMode={qaRetrievalMode}
          qaScopeMode={qaScopeMode}
          qaScopePaperIds={qaScopePaperIds}
          qaScopePaperOptions={qaScopePaperOptions}
          qaScopeCategories={qaScopeCategories}
          qaQuickTemplates={qaQuickTemplates}
          qaCustomResearchSkills={qaCustomResearchSkills}
          activeResearchSkillId={activeResearchSkillId}
          onSelectResearchSkill={onSelectResearchSkill}
          modelBaseUrl={activePreset?.baseUrl}
          qaAnswerRenderMode={qaAnswerRenderMode}
          qaReasoningEffort={qaReasoningEffort}
          screenshotLoading={screenshotLoading}
          selectedSessionRunning={selectedSessionRunning}
          onSubmit={onSubmit}
          onStop={onStop}
          onQaRagEnabledChange={onQaRagEnabledChange}
          onQaRetrievalModeChange={onQaRetrievalModeChange}
          onQaScopeChange={onQaScopeChange}
          onQaAnswerRenderModeChange={onQaAnswerRenderModeChange}
          onQaReasoningEffortChange={onQaReasoningEffortChange}
          onAppendSelectedExcerpt={onAppendSelectedExcerpt}
          onSelectImageAttachments={onSelectImageAttachments}
          onSelectFileAttachments={onSelectFileAttachments}
          onAddAttachments={onAddAttachments}
          onCaptureScreenshot={onCaptureScreenshot}
          onRemoveAttachment={onRemoveAttachment}
        />
      </div>

      {historyOpen ? (
        <ChatHistoryPopover
          popoverRef={historyPopoverRef}
          l={l}
          locale={locale}
          historyScopeTab={historyScopeTab}
          onHistoryScopeTabChange={setHistoryScopeTab}
          orderedPaperSessions={orderedPaperSessions}
          orderedGlobalSessions={orderedGlobalSessions}
          selectedSessionId={selectedSessionId}
          currentPaperWorkspaceId={currentPaperWorkspaceId}
          runningSessionIdSet={runningSessionIdSet}
          onClose={() => setHistoryOpen(false)}
          onCreateSession={handleCreateSessionClick}
          onSessionSelect={onSessionSelect}
          onSessionRename={onSessionRename}
          onSessionDelete={onSessionDelete}
          onSearchSessions={onSearchSessions}
          onRefreshSessions={onRefreshSessions}
          resolvePaperTitleByWorkspaceId={resolvePaperTitleByWorkspaceId}
          onExportSessionMarkdown={onExportSessionMarkdown}
        />
      ) : null}
    </div>
  );
}

export function ChatPanel(props: ChatWorkspacePanelProps) {
  const l = useReaderChatLocaleText();

  return (
    <SectionCard
      title={l('文档问答', 'Document Chat')}
      description={l(
        '围绕当前论文进行多轮问答。',
        'Run multi-turn QA grounded in the current paper.',
      )}
      icon={<MessageSquare className="h-4 w-4" strokeWidth={1.8} />}
      contentClassName="p-0"
    >
      <ChatWorkspacePanel {...props} />
    </SectionCard>
  );
}
