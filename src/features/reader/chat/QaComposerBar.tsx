import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type RefObject,
} from 'react';
import {
  ArrowUp,
  Bot,
  Camera,
  Code2,
  Database,
  ImagePlus,
  Loader2,
  Paperclip,
  Plus,
  Quote,
  Square,
  X,
} from 'lucide-react';
import { ReasoningEffortPicker } from '../../../components/ReasoningEffortPicker';
import { isImeComposing, type useImeSafeTextareaValue } from '../../../hooks/useImeSafeTextareaValue';
import type { LiteratureCategory } from '../../../types/library';
import type {
  DocumentChatAttachment,
  DocumentChatRenderMode,
  ModelReasoningEffort,
  QaQuickPromptTemplate,
  QaResearchSkill,
  QaRetrievalMode,
  ReaderQaScopeMode,
  SelectedExcerpt,
} from '../../../types/reader';
import { cn } from '../../../utils/cn';
import { formatFileSize } from '../../../utils/files';
import { filterQaResearchSkills, filterQuickTemplates } from '../readerQaCommands';
import { QA_RESEARCH_SKILLS, getQaResearchSkill } from '../../../shared/qaResearchSkills.cjs';
import { QaResearchModeBar } from './QaResearchModeBar';
import {
  AT_DIRECTIVE_HINTS,
  CHAT_COMPOSER_COMPACT_WIDTH,
  CHAT_COMPOSER_MAX_TEXTAREA_HEIGHT,
  CHAT_COMPOSER_ULTRA_COMPACT_WIDTH,
  filesToChatAttachments,
  REASONING_EFFORT_LABELS,
  type QaScopePaperOption,
  type ReaderChatLocaleText,
} from './chatHelpers';
import { SelectedPapersScopePopover } from './SelectedPapersScopePopover';
import type { ReaderResearchModeControls } from '../readerDetachedSidebar';

export interface QaComposerBarProps extends ReaderResearchModeControls {
  l: ReaderChatLocaleText;
  textareaRef: RefObject<HTMLTextAreaElement>;
  composerInput: ReturnType<typeof useImeSafeTextareaValue>;
  hasBlocks: boolean;
  selectedExcerpt: SelectedExcerpt | null;
  attachments: DocumentChatAttachment[];
  qaRagEnabled: boolean;
  qaRetrievalMode: QaRetrievalMode;
  qaScopeMode: ReaderQaScopeMode;
  qaScopePaperIds: string[];
  qaScopePaperOptions: QaScopePaperOption[];
  qaScopeCategories?: LiteratureCategory[];
  qaQuickTemplates?: QaQuickPromptTemplate[];
  qaCustomResearchSkills?: QaResearchSkill[];
  modelBaseUrl?: string;
  qaAnswerRenderMode: DocumentChatRenderMode;
  qaReasoningEffort: ModelReasoningEffort;
  screenshotLoading: boolean;
  selectedSessionRunning: boolean;
  onSubmit: (inputOverride?: string, onAccepted?: () => void) => void;
  onStop?: () => void;
  onQaRagEnabledChange: (value: boolean) => void;
  onQaRetrievalModeChange: (value: QaRetrievalMode | null) => void;
  onQaScopeChange: (mode: ReaderQaScopeMode, paperIds: string[]) => void;
  onQaAnswerRenderModeChange: (mode: DocumentChatRenderMode) => void;
  onQaReasoningEffortChange: (reasoningEffort: ModelReasoningEffort) => void;
  onAppendSelectedExcerpt: () => void;
  onSelectImageAttachments: () => void;
  onSelectFileAttachments: () => void;
  onAddAttachments?: (attachments: DocumentChatAttachment[]) => void;
  onCaptureScreenshot: () => void;
  onRemoveAttachment: (attachmentId: string) => void;
}

export function QaComposerBar({
  l,
  textareaRef,
  composerInput,
  hasBlocks,
  selectedExcerpt,
  attachments,
  qaRagEnabled,
  qaRetrievalMode,
  qaScopeMode,
  qaScopePaperIds,
  qaScopePaperOptions,
  qaScopeCategories = [],
  qaQuickTemplates = [],
  qaCustomResearchSkills = [],
  activeResearchSkillId,
  onSelectResearchSkill,
  modelBaseUrl,
  qaAnswerRenderMode,
  qaReasoningEffort,
  screenshotLoading,
  selectedSessionRunning,
  onSubmit,
  onStop,
  onQaRagEnabledChange,
  onQaRetrievalModeChange,
  onQaScopeChange,
  onQaAnswerRenderModeChange,
  onQaReasoningEffortChange,
  onAppendSelectedExcerpt,
  onSelectImageAttachments,
  onSelectFileAttachments,
  onAddAttachments,
  onCaptureScreenshot,
  onRemoveAttachment,
}: QaComposerBarProps) {
  const composerRef = useRef<HTMLDivElement | null>(null);
  const compactActionsMenuRef = useRef<HTMLDivElement | null>(null);
  const [composerWidth, setComposerWidth] = useState(0);
  const [compactActionsOpen, setCompactActionsOpen] = useState(false);
  const [dragOverComposer, setDragOverComposer] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  const activeSkill = getQaResearchSkill(activeResearchSkillId, qaCustomResearchSkills);
  const matchingSkills = filterQaResearchSkills(composerInput.value, qaCustomResearchSkills);

  const matchingQuickTemplates = useMemo(
    () => filterQuickTemplates(composerInput.value, qaQuickTemplates),
    [composerInput.value, qaQuickTemplates],
  );
  const matchingAtDirectives = useMemo(() => {
    const match = composerInput.value.match(/(?:^|\s)(@[a-zA-Z0-9]*)$/);
    if (!match) return [];
    const prefix = match[1].toLowerCase();
    return AT_DIRECTIVE_HINTS.filter((item) => item.token.toLowerCase().startsWith(prefix));
  }, [composerInput.value]);
  const slashItems = [
    ...matchingSkills.map((skill) => ({ ...skill, kind: 'skill' as const })),
    ...matchingQuickTemplates.map((template) => ({ ...template, kind: 'template' as const })),
  ];
  const selectedSlashIndex = Math.min(slashIndex, Math.max(0, slashItems.length - 1));
  const selectSlashItem = (index: number) => {
    const item = slashItems[index];
    if (!item) return;
    if (item.kind === 'skill') {
      onSelectResearchSkill?.(item.id);
      composerInput.setValue('');
    } else {
      composerInput.setValue(`${item.command} `);
    }
    setSlashIndex(0);
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const handlePaste = useCallback(
    async (event: ReactClipboardEvent<HTMLTextAreaElement>) => {
      if (!onAddAttachments) return;
      const items = Array.from(event.clipboardData?.items ?? []);
      const imageFiles: File[] = [];
      for (const item of items) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) imageFiles.push(file);
        }
      }
      if (imageFiles.length === 0) return;
      event.preventDefault();
      event.stopPropagation();
      const nextAttachments = await filesToChatAttachments(imageFiles);
      if (nextAttachments.length > 0) {
        onAddAttachments(nextAttachments);
      }
    },
    [onAddAttachments],
  );

  const handleDragOver = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      if (!onAddAttachments) return;
      if (Array.from(event.dataTransfer?.types ?? []).includes('Files')) {
        event.preventDefault();
        event.stopPropagation();
        setDragOverComposer(true);
      }
    },
    [onAddAttachments],
  );

  const handleDragLeave = useCallback(() => {
    setDragOverComposer(false);
  }, []);

  const handleDrop = useCallback(
    async (event: ReactDragEvent<HTMLDivElement>) => {
      setDragOverComposer(false);
      if (!onAddAttachments) return;
      const droppedFiles = Array.from(event.dataTransfer?.files ?? []);
      if (droppedFiles.length === 0) return;
      event.preventDefault();
      event.stopPropagation();
      const nextAttachments = await filesToChatAttachments(droppedFiles);
      if (nextAttachments.length > 0) {
        onAddAttachments(nextAttachments);
      }
    },
    [onAddAttachments],
  );

  const canSubmit = composerInput.value.trim().length > 0 && !selectedSessionRunning;
  const composerActions = [
    {
      key: 'image',
      icon: ImagePlus,
      label: l('添加图片', 'Add images'),
      onClick: onSelectImageAttachments,
      disabled: false,
    },
    {
      key: 'file',
      icon: Paperclip,
      label: l('添加文件', 'Add files'),
      onClick: onSelectFileAttachments,
      disabled: false,
    },
    {
      key: 'screenshot',
      icon: Camera,
      label: screenshotLoading ? l('截图中...', 'Capturing...') : l('截图', 'Screenshot'),
      onClick: onCaptureScreenshot,
      disabled: screenshotLoading,
    },
    {
      key: 'quote',
      icon: Quote,
      label: l('引用选中内容', 'Quote selection'),
      onClick: onAppendSelectedExcerpt,
      disabled: !selectedExcerpt,
    },
  ] as const;
  const qaModeActions = [
    {
      key: 'rag',
      icon: Database,
      label: qaRagEnabled
        ? l('关闭本次问答 RAG', 'Turn off RAG for this chat')
        : l('开启本次问答 RAG', 'Turn on RAG for this chat'),
      onClick: () => onQaRagEnabledChange(!qaRagEnabled),
      active: qaRagEnabled,
    },
    {
      key: 'html',
      icon: Code2,
      label: qaAnswerRenderMode === 'html'
        ? l('关闭 HTML 预览回答', 'Turn off HTML preview replies')
        : l('开启 HTML 预览回答', 'Turn on HTML preview replies'),
      onClick: () => onQaAnswerRenderModeChange(qaAnswerRenderMode === 'html' ? 'markdown' : 'html'),
      active: qaAnswerRenderMode === 'html',
    },
  ] as const;
  const compactComposer = composerWidth > 0 && composerWidth <= CHAT_COMPOSER_COMPACT_WIDTH;
  const ultraCompactComposer =
    composerWidth > 0 && composerWidth <= CHAT_COMPOSER_ULTRA_COMPACT_WIDTH;
  const reasoningAction = {
    key: 'reasoning',
    icon: Bot,
    label: `${l('思考强度', 'Reasoning effort')}: ${l(
      REASONING_EFFORT_LABELS[qaReasoningEffort]?.zh ?? '自动',
      REASONING_EFFORT_LABELS[qaReasoningEffort]?.en ?? 'Auto',
    )}`,
    onClick: () => {
      const order: ModelReasoningEffort[] = ['auto', 'low', 'medium', 'high', 'xhigh', 'max'];
      const currentIndex = order.indexOf(qaReasoningEffort);
      onQaReasoningEffortChange(order[(currentIndex + 1) % order.length] ?? 'auto');
    },
    active: qaReasoningEffort !== 'auto',
  } as const;
  const primaryComposerActions = ultraCompactComposer
    ? []
    : compactComposer
    ? composerActions.filter((action) => action.key === 'image' || action.key === 'file')
    : composerActions;
  const secondaryComposerActions = ultraCompactComposer
    ? composerActions
    : compactComposer
    ? composerActions.filter((action) => action.key !== 'image' && action.key !== 'file')
    : [];
  useEffect(() => {
    const composerElement = composerRef.current;

    if (!composerElement) {
      return undefined;
    }

    setComposerWidth(Math.round(composerElement.getBoundingClientRect().width));

    if (typeof ResizeObserver === 'undefined') {
      return undefined;
    }

    const observer = new ResizeObserver((entries) => {
      const nextWidth = Math.round(entries[0]?.contentRect.width ?? 0);
      setComposerWidth(nextWidth);
    });

    observer.observe(composerElement);

    return () => {
      observer.disconnect();
    };
  }, []);
  useEffect(() => {
    if (!compactComposer) {
      setCompactActionsOpen(false);
    }
  }, [compactComposer]);
  useEffect(() => {
    if (!compactActionsOpen) {
      return undefined;
    }

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;

      if (target && compactActionsMenuRef.current?.contains(target)) {
        return;
      }

      setCompactActionsOpen(false);
    };

    window.addEventListener('pointerdown', handlePointerDown);

    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
    };
  }, [compactActionsOpen]);

  useLayoutEffect(() => {
    const textareaElement = textareaRef.current;

    if (!textareaElement) {
      return;
    }

    if (composerInput.isComposingRef.current) return;
    const scrollTop = textareaElement.scrollTop;
    textareaElement.style.height = 'auto';
    textareaElement.style.height = `${Math.min(
      textareaElement.scrollHeight,
      CHAT_COMPOSER_MAX_TEXTAREA_HEIGHT,
    )}px`;
    textareaElement.scrollTop = scrollTop;
  }, [composerWidth, composerInput.value, composerInput.isComposingRef, textareaRef]);

  return (
    <div className="border-t border-[var(--pq-border-soft)] bg-transparent px-4 pb-4 pt-3 sm:px-5">
      <div className="mx-auto w-full max-w-3xl">
        {attachments.length > 0 ? (
          <div className="mb-3 flex flex-wrap gap-2">
            {attachments.map((attachment) => {
              const AttachmentIcon =
                attachment.kind === 'image'
                  ? ImagePlus
                  : attachment.kind === 'screenshot'
                    ? Camera
                    : Paperclip;

              return (
                <div
                  key={attachment.id}
                  className="pq-card group inline-flex items-center gap-3 rounded-xl px-3 py-2 text-xs text-[var(--pq-text-muted)]"
                >
                  {attachment.dataUrl &&
                  (attachment.kind === 'image' || attachment.kind === 'screenshot') ? (
                    <img
                      src={attachment.dataUrl}
                      alt={attachment.name}
                      className="h-10 w-10 rounded-xl border border-[var(--pq-border)] object-cover"
                    />
                  ) : (
                    <span className="inline-flex h-10 w-10 items-center justify-center rounded-xl bg-[var(--pq-accent-soft)] text-[var(--pq-accent)]">
                      <AttachmentIcon className="h-4 w-4" strokeWidth={1.8} />
                    </span>
                  )}
                  <div className="min-w-0">
                    <div className="max-w-[180px] truncate font-medium text-[var(--pq-text)]">
                      {attachment.name}
                    </div>
                    <div className="mt-0.5 text-[11px] text-[var(--pq-text-faint)]">
                      {formatFileSize(attachment.size)}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => onRemoveAttachment(attachment.id)}
                    className="pq-icon-button h-7 w-7 rounded-lg"
                    aria-label={l('移除附件', 'Remove attachment')}
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              );
            })}
          </div>
        ) : null}

        <div
          ref={composerRef}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={(event) => void handleDrop(event)}
          className={cn(
            'pq-chat-composer pq-assistant-composer relative p-3 transition',
            dragOverComposer && 'ring-2 ring-[var(--pq-accent)] bg-[var(--pq-accent-soft)]/30',
          )}
        >
          {slashItems.length > 0 ? (
            <div role="listbox" id="qa-slash-menu" aria-label={l('问答命令', 'QA commands')} className="pq-card absolute bottom-full left-0 right-0 z-40 mb-2 max-h-56 overflow-y-auto p-1.5 shadow-[var(--pq-shadow-float)]">
              {matchingSkills.length ? (
                <div className="px-2 py-1 text-[10px] font-semibold text-[var(--pq-text-faint)]">{l('科研模式', 'Research modes')}（{matchingSkills.length}）</div>
              ) : null}
              {matchingSkills.map((skill, index) => (
                <button
                  key={skill.id}
                  id={`qa-slash-${index}`}
                  role="option"
                  aria-selected={selectedSlashIndex === index}
                  type="button"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => selectSlashItem(index)}
                  className={cn('flex w-full items-start gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs hover:bg-[var(--pq-hover)]', selectedSlashIndex === index && 'bg-[var(--pq-accent-soft)]')}
                >
                  <span className="shrink-0 font-mono text-[var(--pq-accent)]">{skill.command}</span>
                  <span className="min-w-0 break-words">{l(skill.label, skill.labelEn)}</span>
                </button>
              ))}
              {matchingQuickTemplates.length ? (
              <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-[0.12em] text-[var(--pq-text-faint)]">
                {l('快捷模板', 'Quick Templates')}
              </div>
              ) : null}
              {matchingQuickTemplates.map((tpl, index) => (
                <button
                  key={tpl.id}
                  id={`qa-slash-${matchingSkills.length + index}`}
                  role="option"
                  aria-selected={selectedSlashIndex === matchingSkills.length + index}
                  type="button"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => selectSlashItem(matchingSkills.length + index)}
                  className={cn('flex w-full items-start gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition hover:bg-[var(--pq-hover)]', selectedSlashIndex === matchingSkills.length + index && 'bg-[var(--pq-accent-soft)]')}
                >
                  <span className="shrink-0 font-mono font-semibold text-[var(--pq-accent)]">
                    {tpl.command}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[var(--pq-text)]">{tpl.label}</span>
                </button>
              ))}
            </div>
          ) : matchingAtDirectives.length > 0 ? (
            <div className="pq-card absolute bottom-full left-0 right-0 z-40 mb-2 max-h-48 overflow-y-auto p-1.5 shadow-[var(--pq-shadow-float)]">
              <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-[0.12em] text-[var(--pq-text-faint)]">
                {l('定向注入上下文', 'Pin Direct Context')}
              </div>
              {matchingAtDirectives.map((item) => (
                <button
                  key={item.token}
                  type="button"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    const nextVal = composerInput.value.replace(/(^|\s)@[a-zA-Z0-9]*$/, `$1${item.token} `);
                    composerInput.setValue(nextVal);
                    window.requestAnimationFrame(() => textareaRef.current?.focus());
                  }}
                  className="flex w-full items-start gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition hover:bg-[var(--pq-hover)]"
                >
                  <span className="shrink-0 font-mono font-semibold text-[var(--pq-accent)]">
                    {item.token}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[var(--pq-text-muted)]">
                    {l(item.zh, item.en)}
                  </span>
                </button>
              ))}
            </div>
          ) : null}

          {activeSkill ? (
            <QaResearchModeBar skill={activeSkill} l={l} scopeMode={qaScopeMode} ragEnabled={qaRagEnabled}
              paperIds={qaScopePaperIds} modelBaseUrl={modelBaseUrl} onSelect={onSelectResearchSkill}
              onRagChange={onQaRagEnabledChange} onScopeChange={onQaScopeChange} />
          ) : null}
          <textarea
            ref={textareaRef}
            value={composerInput.value}
            onChange={(event) => { setSlashIndex(0); composerInput.onChange(event); }}
            onCompositionStart={composerInput.onCompositionStart}
            onCompositionEnd={composerInput.onCompositionEnd}
            onBlur={composerInput.onBlur}
            onPaste={(event) => void handlePaste(event)}
            onKeyDown={(event) => {
              if (isImeComposing(event) || composerInput.isComposingRef.current) return;
              if (slashItems.length && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
                event.preventDefault();
                setSlashIndex((selectedSlashIndex + (event.key === 'ArrowDown' ? 1 : -1) + slashItems.length) % slashItems.length);
                return;
              }
              if (slashItems.length && (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey))) {
                event.preventDefault();
                selectSlashItem(selectedSlashIndex);
                return;
              }
              if (event.key === 'Enter' && !event.shiftKey) {
                if (isImeComposing(event) || composerInput.isComposingRef.current) {
                  return;
                }
                event.preventDefault();
                if (canSubmit) {
                  onSubmit(event.currentTarget.value, composerInput.clear);
                }
              }
            }}
            aria-controls={slashItems.length ? 'qa-slash-menu' : undefined}
            aria-activedescendant={slashItems.length ? `qa-slash-${selectedSlashIndex}` : undefined}
            placeholder={
              hasBlocks
                ? l(
                    '输入问题（支持 / 模板、@page N / @refs / @notes、Ctrl+V 粘贴图片）。Enter 发送，Shift+Enter 换行。',
                    'Ask a question (/ templates, @page N / @refs / @notes, Ctrl+V image). Enter to send, Shift+Enter for new line.',
                  )
                : l(
                    '先加载文档结构块，可以获得更准确的回答。',
                    'Load document blocks before asking questions for more accurate answers.',
                  )
            }
            className="min-h-[52px] w-full resize-none overflow-y-auto rounded-2xl border-0 bg-transparent px-1 py-1 text-[15px] leading-7 text-[var(--pq-text)] outline-none placeholder:text-[var(--pq-text-faint)]"
          />

          <div className="mt-3 flex flex-nowrap items-end justify-between gap-3">
            <div className="flex min-w-0 flex-1 flex-nowrap items-center gap-2 overflow-visible pb-1">
              {primaryComposerActions.map((action) => {
                const Icon = action.icon;

                return (
                  <button
                    key={action.key}
                    type="button"
                    onClick={action.onClick}
                    disabled={action.disabled}
                    title={action.label}
                    aria-label={action.label}
                    className="pq-icon-button h-10 w-10 shrink-0 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {action.key === 'screenshot' && screenshotLoading ? (
                      <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.8} />
                    ) : (
                      <Icon className="h-4 w-4" strokeWidth={1.8} />
                    )}
                  </button>
                );
              })}

              {secondaryComposerActions.length > 0 ? (
                <div ref={compactActionsMenuRef} className="relative shrink-0">
                  <button
                    type="button"
                    onClick={() => setCompactActionsOpen((open) => !open)}
                    title={l('更多操作', 'More actions')}
                    className="pq-icon-button h-10 w-10"
                    aria-label={l('更多操作', 'More actions')}
                    aria-expanded={compactActionsOpen}
                  >
                    <Plus className="h-4 w-4" strokeWidth={1.8} />
                  </button>

                  {compactActionsOpen ? (
                    <div className="pq-card absolute bottom-full left-0 z-50 mb-2 max-h-[50vh] w-64 max-w-[calc(100vw-4rem)] overflow-y-auto p-2" onKeyDown={(event) => {
                      if (event.key === 'Escape') { setCompactActionsOpen(false); return; }
                      if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
                      event.preventDefault();
                      const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('summary, button:not(:disabled)'))
                        .filter((element) => element.tagName === 'SUMMARY' || !element.closest('details') || element.closest('details')?.open);
                      const index = buttons.indexOf(event.target as HTMLElement);
                      buttons[(index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus();
                    }}>
                      <details>
                        <summary className="cursor-pointer rounded-lg px-3 py-2 text-sm text-[var(--pq-text-muted)]">{l('科研模式', 'Research modes')}</summary>
                        {[...QA_RESEARCH_SKILLS, ...qaCustomResearchSkills].map((skill) => (
                          <button key={skill.id} type="button" aria-pressed={activeResearchSkillId === skill.id} className="flex w-full flex-wrap gap-1 rounded-lg px-3 py-2 text-left text-xs hover:bg-[var(--pq-hover)]" onClick={() => {
                            onSelectResearchSkill?.(skill.id);
                            setCompactActionsOpen(false);
                          }}>
                            <span className="font-mono text-[var(--pq-accent)]">{skill.command}</span><span>{l(skill.label, skill.labelEn)}</span>
                          </button>
                        ))}
                      </details>
                      {[
                        ...secondaryComposerActions,
                        ...(compactComposer
                          ? [
                              ...qaModeActions,
                              // Only put reasoningAction in overflow menu when ReasoningEffortPicker is hidden (ultraCompact).
                              ...(ultraCompactComposer ? [reasoningAction] : []),
                            ]
                          : []),
                      ].map((action) => {
                        const Icon = action.icon;
                        const active = 'active' in action ? action.active : false;

                        return (
                          <button
                            key={action.key}
                            type="button"
                            onClick={() => {
                              setCompactActionsOpen(false);
                              action.onClick();
                            }}
                            disabled={'disabled' in action ? action.disabled : false}
                            className={cn(
                              'flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm transition disabled:cursor-not-allowed disabled:opacity-50',
                              active
                                ? 'bg-[var(--pq-accent-soft)] text-[var(--pq-accent)]'
                                : 'text-[var(--pq-text-muted)] hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]',
                            )}
                          >
                            {'key' in action && action.key === 'screenshot' && screenshotLoading ? (
                              <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.8} />
                            ) : (
                              <Icon className="h-4 w-4" strokeWidth={1.8} />
                            )}
                            <span>{action.label}</span>
                          </button>
                        );
                      })}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {!compactComposer ? (
                qaModeActions.map((action) => {
                  const Icon = action.icon;

                  return (
                    <button
                      key={action.key}
                      type="button"
                      onClick={action.onClick}
                      title={action.label}
                      aria-label={action.label}
                      className={cn(
                        'pq-icon-button h-10 w-10 shrink-0 transition-all',
                        action.active &&
                          'border border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)] text-[var(--pq-accent)] shadow-[0_0_0_3px_var(--pq-accent-ring)]',
                      )}
                    >
                      <Icon className="h-4 w-4" strokeWidth={1.8} />
                    </button>
                  );
                })
              ) : null}

              {!ultraCompactComposer ? (
                <ReasoningEffortPicker
                  l={l}
                  value={qaReasoningEffort}
                  onChange={onQaReasoningEffortChange}
                  title={l('问答思考强度', 'QA reasoning effort')}
                  compact={compactComposer}
                />
              ) : null}
            </div>

            <button
              type="button"
              onClick={() => {
                if (selectedSessionRunning) { onStop?.(); return; }
                onSubmit(textareaRef.current?.value ?? composerInput.value, composerInput.clear);
              }}
              disabled={selectedSessionRunning ? !onStop : !canSubmit}
              title={selectedSessionRunning ? l('停止生成', 'Stop generating') : l('发送', 'Send')}
              aria-label={selectedSessionRunning ? l('停止生成', 'Stop generating') : l('发送', 'Send')}
              className={cn(
                'pq-button-primary shrink-0 text-sm disabled:cursor-not-allowed disabled:!bg-[var(--pq-surface-3)] disabled:!text-[var(--pq-text-faint)] disabled:!opacity-100',
                compactComposer ? 'h-10 w-10 rounded-full px-0' : 'h-11 px-4',
              )}
            >
              {selectedSessionRunning ? (
                <Square className="h-4 w-4" strokeWidth={1.9} />
              ) : (
                <ArrowUp className="h-4 w-4" strokeWidth={1.9} />
              )}
              <span className={cn(compactComposer ? 'hidden' : 'hidden sm:inline')}>
                {selectedSessionRunning ? l('停止', 'Stop') : l('发送', 'Send')}
              </span>
            </button>
          </div>
        </div>

        {qaRagEnabled ? (
          <div className="mt-2 flex flex-wrap items-center gap-1 px-1 text-[11px] text-[var(--pq-text-faint)]">
            <span className="mr-1">{l('检索模式', 'Retrieval')}</span>
            <div
              role="group"
              aria-label={l('检索模式', 'Retrieval mode')}
              className="inline-flex items-center gap-1"
            >
              {([
                ['single', l('单轮', 'Single')],
                ['adaptive', l('多轮', 'Adaptive')],
              ] as const).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={qaRetrievalMode === mode}
                  onClick={() => onQaRetrievalModeChange(mode)}
                  className={cn(
                    'rounded-full border px-2 py-0.5 transition',
                    qaRetrievalMode === mode
                      ? 'border-[var(--pq-accent)] bg-[var(--pq-accent-soft)] text-[var(--pq-accent)]'
                      : 'border-[var(--pq-border)] text-[var(--pq-text-muted)] hover:text-[var(--pq-text)]',
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
            <span className="mx-1 h-3 w-px bg-[var(--pq-border)]" aria-hidden="true" />
            <span className="mr-1">{l('检索范围', 'Scope')}</span>
            <div
              role="group"
              aria-label={l('检索范围', 'Retrieval scope')}
              className="inline-flex flex-wrap items-center gap-1"
            >
              {([
                ['current', l('当前文献', 'Current paper')],
                ['selected', l('选定文献', 'Selected papers')],
                ['library', l('全库', 'Whole library')],
              ] as const).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={qaScopeMode === mode}
                  onClick={() => onQaScopeChange(mode, qaScopePaperIds)}
                  className={cn(
                    'rounded-full border px-2 py-0.5 transition',
                    qaScopeMode === mode
                      ? 'border-[var(--pq-accent)] bg-[var(--pq-accent-soft)] text-[var(--pq-accent)]'
                      : 'border-[var(--pq-border)] text-[var(--pq-text-muted)] hover:text-[var(--pq-text)]',
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
            {qaScopeMode === 'selected' ? (
              <SelectedPapersScopePopover
                qaScopePaperIds={qaScopePaperIds}
                qaScopePaperOptions={qaScopePaperOptions}
                qaScopeCategories={qaScopeCategories}
                onQaScopeChange={onQaScopeChange}
                l={l}
              />
            ) : null}
          </div>
        ) : null}
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 px-1 text-[11px] text-[var(--pq-text-faint)]">
          <span>
            {hasBlocks
              ? l(
                  qaRagEnabled
                    ? '回答会优先尝试本地 RAG，然后回退到文档内容。'
                    : '回答会直接使用文档内容。',
                  qaRagEnabled
                    ? 'Responses try local RAG first, then fall back to document content.'
                    : 'Responses use the document content directly.',
                )
              : l('先加载结构化内容，可以获得更好的回答。', 'Load structured blocks first for better answers.')}
          </span>
          <span>
            {selectedSessionRunning
              ? l('模型回复中...', 'Model is replying...')
              : l('Enter 发送 · Shift+Enter 换行', 'Enter to send · Shift+Enter for a new line')}
          </span>
        </div>
      </div>
    </div>
  );
}
