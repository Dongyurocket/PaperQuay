import { findResearchPlaceholder } from '../readerQaResearchUi';
import {
  useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
  type ClipboardEvent as ReactClipboardEvent, type DragEvent as ReactDragEvent, type RefObject,
} from 'react';
import {
  ArrowUp, BookOpen, Camera, Code2, Database, ImagePlus, Loader2, Paperclip, Quote, Sparkles, Square, X,
} from 'lucide-react';
import { ReasoningEffortPicker } from '../../../components/ReasoningEffortPicker';
import { isImeComposing, type useImeSafeTextareaValue } from '../../../hooks/useImeSafeTextareaValue';
import type { LiteratureCategory } from '../../../types/library';
import type {
  DocumentChatAttachment, DocumentChatRenderMode, ModelReasoningEffort,
  QaQuickPromptTemplate, QaResearchSkill, QaRetrievalMode, ReaderQaScopeMode,
  SelectedExcerpt, SelectedQaChapterScope,
} from '../../../types/reader';
import { cn } from '../../../utils/cn';
import { formatOutlineNodePageRange } from '../longDocQaHelpers';
import { filterQaResearchSkills, filterQuickTemplates } from '../readerQaCommands';
import { QA_RESEARCH_SKILLS, getQaResearchSkill } from '../../../shared/qaResearchSkills.cjs';
import {
  formatQuickTemplateInsertion, QaAtDirectiveMenu, QaCompactActionsOverflowMenu,
  QaComposerAttachmentsStrip, QaResearchModeBar, QaScreenshotCaptureBanner,
  QaSlashCommandMenu, QaWideResearchModeButton, resolveQaComposerPlaceholder,
} from './QaResearchModeBar';
import {
  AT_DIRECTIVE_HINTS, CHAT_COMPOSER_COMPACT_WIDTH, CHAT_COMPOSER_MAX_TEXTAREA_HEIGHT,
  CHAT_COMPOSER_ULTRA_COMPACT_WIDTH, filesToChatAttachments, observeComposerWidth,
  type QaScopePaperOption, type ReaderChatLocaleText,
} from './chatHelpers';
import { SelectedPapersScopePopover } from './SelectedPapersScopePopover';
import { RagIndexProgressBanner } from './RagIndexProgressBanner';
import type { ReaderResearchModeControls } from '../readerDetachedSidebar';

const CHAPTER_AT_DIRECTIVE_HINT = {
  token: '@chapter',
  zh: '指定章节范围（如 @chapter 3 或 @chapter 边界层）',
  en: 'Pin a chapter scope (e.g. @chapter 3 or @chapter methods)',
} as const;

export interface QaComposerLockedSectionInfo {
  nodeId: string;
  title: string;
  tokenEstimate: number;
  cachingActive: boolean;
}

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
  documentKey?: string;
  historyOpen?: boolean;
  selectedChapters?: SelectedQaChapterScope[];
  onRemoveChapterScope?: (nodeId: string) => void;
  onClearChapterScope?: () => void;
  lockedSectionInfo?: QaComposerLockedSectionInfo | null;
  onDismissHistory?: () => void;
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
  onCancelCaptureScreenshot?: () => void;
  onRemoveAttachment: (attachmentId: string) => void;
}

export function QaComposerBar({
  l, textareaRef, composerInput, hasBlocks, selectedExcerpt, attachments,
  qaRagEnabled, qaRetrievalMode, qaScopeMode, qaScopePaperIds, qaScopePaperOptions,
  qaScopeCategories = [], qaQuickTemplates = [], qaCustomResearchSkills = [],
  activeResearchSkillId, onSelectResearchSkill, modelBaseUrl, qaAnswerRenderMode,
  qaReasoningEffort, screenshotLoading, selectedSessionRunning, documentKey, historyOpen = false,
  selectedChapters = [], onRemoveChapterScope, onClearChapterScope, lockedSectionInfo = null,
  onDismissHistory, onSubmit, onStop, onQaRagEnabledChange, onQaRetrievalModeChange,
  onQaScopeChange, onQaAnswerRenderModeChange, onQaReasoningEffortChange,
  onAppendSelectedExcerpt, onSelectImageAttachments, onSelectFileAttachments,
  onAddAttachments, onCaptureScreenshot, onCancelCaptureScreenshot, onRemoveAttachment,
}: QaComposerBarProps) {
  const composerRef = useRef<HTMLDivElement | null>(null);
  const slashMenuRef = useRef<HTMLDivElement | null>(null);
  const compactActionsMenuRef = useRef<HTMLDivElement | null>(null);
  const wideResearchMenuRef = useRef<HTMLDivElement | null>(null);
  const directiveMenuId = useId();
  const [paperPickerOpen, setPaperPickerOpen] = useState(false);
  const [composerWidth, setComposerWidth] = useState(0);
  const [compactActionsOpen, setCompactActionsOpen] = useState(false);
  const [wideResearchMenuOpen, setWideResearchMenuOpen] = useState(false);
  const [dragOverComposer, setDragOverComposer] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashMenuDismissed, setSlashMenuDismissed] = useState(false);
  const allResearchSkills = useMemo(
    () => [...QA_RESEARCH_SKILLS, ...qaCustomResearchSkills] as QaResearchSkill[],
    [qaCustomResearchSkills],
  );
  const activeSkill = getQaResearchSkill(activeResearchSkillId, qaCustomResearchSkills) as QaResearchSkill | null;
  const matchingSkills = filterQaResearchSkills(composerInput.value, qaCustomResearchSkills) as QaResearchSkill[];

  const matchingQuickTemplates = useMemo(
    () => filterQuickTemplates(composerInput.value, qaQuickTemplates),
    [composerInput.value, qaQuickTemplates],
  );
  const matchingAtDirectives = useMemo(() => {
    const match = composerInput.value.match(/(?:^|\s)(@[a-zA-Z0-9]*)$/);
    if (!match) return [];
    const prefix = match[1].toLowerCase();
    return [CHAPTER_AT_DIRECTIVE_HINT, ...AT_DIRECTIVE_HINTS].filter((item) =>
      item.token.toLowerCase().startsWith(prefix),
    );
  }, [composerInput.value]);
  const slashItems = [
    ...matchingSkills.map((skill) => ({ ...skill, kind: 'skill' as const })),
    ...matchingQuickTemplates.map((template) => ({ ...template, kind: 'template' as const })),
  ];
  const slashMenuOpen = slashItems.length > 0 && !slashMenuDismissed && !historyOpen;
  const atMenuOpen = !slashMenuOpen && matchingAtDirectives.length > 0 && !slashMenuDismissed && !historyOpen;
  const selectedAtIndex = Math.min(slashIndex, matchingAtDirectives.length - 1);
  const selectAtToken = (token: string) => {
    composerInput.setValue(composerInput.value.replace(/(^|\s)@[a-zA-Z0-9]*$/, `$1${token} `));
    textareaRef.current?.focus();
  };
  const selectedSlashIndex = Math.min(slashIndex, Math.max(0, slashItems.length - 1));
  const selectSlashItem = (index: number) => {
    const item = slashItems[index];
    if (!item) return;
    setSlashMenuDismissed(true);
    setSlashIndex(0);
    if (item.kind === 'skill') {
      onSelectResearchSkill?.(item.id);
      composerInput.setValue('');
    } else {
      composerInput.setValue(formatQuickTemplateInsertion(item.command));
    }
    textareaRef.current?.focus();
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

  const handleSelectStarterPrompt = useCallback((prompt: string) => {
    composerInput.setValue(prompt);
    window.requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      textarea.focus();
      const marker = activeSkill && findResearchPlaceholder(prompt, activeSkill);
      if (marker) {
        const start = prompt.indexOf(marker);
        textarea.setSelectionRange(start, start + marker.length);
      } else {
        textarea.setSelectionRange(prompt.length, prompt.length);
      }
    });
  }, [activeSkill, composerInput, textareaRef]);

  const effectiveScope: ReaderQaScopeMode = qaRagEnabled ? qaScopeMode : 'current';
  const activeSkillScopeCompatible = !activeSkill || activeSkill.allowedScopes.includes(effectiveScope);
  const selectedScopeNeedsPapers = effectiveScope === 'selected' && qaScopePaperIds.length === 0;
  const activeSkillAllowsEmpty = Boolean(activeSkill && (activeSkill.inputPolicy ?? 'optional') === 'optional');
  const canQuickRunActiveSkill = Boolean(
    activeSkillAllowsEmpty && activeSkillScopeCompatible && !selectedScopeNeedsPapers,
  );
  const hasInputText = composerInput.value.trim().length > 0;
  const missingMaterial = activeSkill?.inputPolicy === 'required' && (!hasInputText || Boolean(findResearchPlaceholder(composerInput.value, activeSkill)));
  const canSubmit = !selectedSessionRunning && !missingMaterial && activeSkillScopeCompatible && !selectedScopeNeedsPapers && (hasInputText || canQuickRunActiveSkill);
  const sendTitle = selectedSessionRunning ? l('停止生成', 'Stop generating')
    : missingMaterial ? l('请先输入你的想法或草稿，并替换示例中的占位内容', 'Add your idea or draft and replace the example placeholders')
    : !activeSkillScopeCompatible || selectedScopeNeedsPapers ? l('请先选择适用的文献范围', 'Choose a supported paper scope first')
    : !hasInputText && canQuickRunActiveSkill && activeSkill ? l(`直接运行 ${activeSkill.label}`, `Run ${activeSkill.labelEn}`)
    : l('发送', 'Send');
  const textareaPlaceholder = resolveQaComposerPlaceholder({
    activeSkill,
    activeSkillScopeCompatible,
    selectedScopeNeedsPapers,
    hasBlocks,
    l,
  });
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
      label: screenshotLoading
        ? (onCancelCaptureScreenshot
            ? l('取消截图', 'Cancel screenshot')
            : l('截图中...', 'Capturing...'))
        : l('截图', 'Screenshot'),
      onClick:
        screenshotLoading && onCancelCaptureScreenshot
          ? onCancelCaptureScreenshot
          : onCaptureScreenshot,
      disabled: screenshotLoading && !onCancelCaptureScreenshot,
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
    return composerElement ? observeComposerWidth(composerElement, setComposerWidth) : undefined;
  }, []);
  useEffect(() => {
    if (!compactComposer) setCompactActionsOpen(false);
    else setWideResearchMenuOpen(false);
  }, [compactComposer]);
  useEffect(() => {
    if (historyOpen) {
      setSlashMenuDismissed(true);
      setCompactActionsOpen(false);
      setWideResearchMenuOpen(false);
    }
  }, [historyOpen]);
  useEffect(() => {
    if (!slashMenuOpen && !atMenuOpen) return undefined;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && (slashMenuRef.current?.contains(target) || textareaRef.current?.contains(target))) return;
      setSlashMenuDismissed(true);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setSlashMenuDismissed(true);
      }
    };
    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [slashMenuOpen, atMenuOpen, textareaRef]);
  useEffect(() => {
    if (!compactActionsOpen && !wideResearchMenuOpen) return undefined;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && (compactActionsMenuRef.current?.contains(target) || wideResearchMenuRef.current?.contains(target))) return;
      setCompactActionsOpen(false);
      setWideResearchMenuOpen(false);
    };
    window.addEventListener('pointerdown', handlePointerDown);
    return () => window.removeEventListener('pointerdown', handlePointerDown);
  }, [compactActionsOpen, wideResearchMenuOpen]);

  useLayoutEffect(() => {
    const textareaElement = textareaRef.current;
    if (!textareaElement || composerInput.isComposingRef.current) return;
    const scrollTop = textareaElement.scrollTop;
    textareaElement.style.height = 'auto';
    textareaElement.style.height = `${Math.min(textareaElement.scrollHeight, CHAT_COMPOSER_MAX_TEXTAREA_HEIGHT)}px`;
    textareaElement.scrollTop = scrollTop;
  }, [composerWidth, composerInput.value, composerInput.isComposingRef, textareaRef]);

  return (
    <div className="border-t border-[var(--pq-border-soft)] bg-transparent px-4 pb-4 pt-3 sm:px-5">
      <div className="mx-auto w-full max-w-3xl">
        <QaComposerAttachmentsStrip
          l={l}
          attachments={attachments}
          onRemoveAttachment={onRemoveAttachment}
        />

        {documentKey && <RagIndexProgressBanner key={documentKey} documentKey={documentKey} l={l} />}

        <div
          ref={composerRef}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={(event) => void handleDrop(event)}
          className={cn(
            'pq-chat-composer pq-assistant-composer relative p-3 transition focus-within:outline focus-within:outline-2 focus-within:outline-[var(--pq-accent)]',
            dragOverComposer && 'ring-2 ring-[var(--pq-accent)] bg-[var(--pq-accent-soft)]/30',
          )}
        >
          {slashMenuOpen ? (
            <QaSlashCommandMenu
              l={l}
              menuRef={slashMenuRef}
              matchingSkills={matchingSkills}
              matchingQuickTemplates={matchingQuickTemplates}
              selectedSlashIndex={selectedSlashIndex}
              onSelectIndex={selectSlashItem}
            />
          ) : atMenuOpen ? (
            <div ref={slashMenuRef}>
              <QaAtDirectiveMenu l={l} id={directiveMenuId} selectedIndex={selectedAtIndex}
                items={matchingAtDirectives} onSelectToken={selectAtToken} />
            </div>
          ) : null}

          {screenshotLoading && onCancelCaptureScreenshot ? (
            <QaScreenshotCaptureBanner l={l} onCancel={onCancelCaptureScreenshot} />
          ) : null}

          {selectedChapters.length > 0 || lockedSectionInfo ? (
            <div
              role="region"
              data-testid="qa-chapter-scope-strip"
              aria-label={l('章节范围', 'Chapter scope')}
              className="mb-2 flex flex-wrap items-center gap-1.5"
            >
              {selectedChapters.map((chapter) => {
                const pageRange = formatOutlineNodePageRange(chapter);
                return (
                  <span
                    key={chapter.nodeId}
                    data-testid="qa-chapter-scope-pill"
                    data-node-id={chapter.nodeId}
                    className="inline-flex max-w-full items-center gap-1 rounded-full border border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--pq-accent)]"
                  >
                    <BookOpen className="h-3 w-3 shrink-0" strokeWidth={1.8} />
                    <span className="max-w-[180px] truncate">{chapter.title}</span>
                    {pageRange ? (
                      <span className="shrink-0 tabular-nums text-[var(--pq-text-muted)]">
                        {pageRange}
                      </span>
                    ) : null}
                    {onRemoveChapterScope ? (
                      <button
                        type="button"
                        onClick={() => onRemoveChapterScope(chapter.nodeId)}
                        aria-label={l(
                          `移除章节范围：${chapter.title}`,
                          `Remove chapter scope: ${chapter.title}`,
                        )}
                        className="ml-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[var(--pq-accent)] transition hover:bg-[var(--pq-hover)]"
                      >
                        <X className="h-3 w-3" strokeWidth={2} />
                      </button>
                    ) : null}
                  </span>
                );
              })}
              {lockedSectionInfo?.cachingActive ? (
                <span
                  data-testid="qa-prefix-cache-badge"
                  title={l(
                    `已锁定单章前缀缓存精读：${lockedSectionInfo.title}（约 ${lockedSectionInfo.tokenEstimate.toLocaleString()} tokens）`,
                    `Prefix-cached deep read locked on "${lockedSectionInfo.title}" (~${lockedSectionInfo.tokenEstimate.toLocaleString()} tokens)`,
                  )}
                  className="inline-flex items-center gap-1 rounded-full border border-[color-mix(in_srgb,var(--pq-success)_28%,transparent)] bg-[var(--pq-success-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--pq-success)]"
                >
                  <Sparkles className="h-3 w-3 shrink-0" strokeWidth={1.8} />
                  <span>{l('前缀缓存精读', 'Prefix-Cached Deep Read')}</span>
                </span>
              ) : null}
              {selectedChapters.length > 0 && onClearChapterScope ? (
                <button
                  type="button"
                  data-testid="qa-chapter-scope-clear"
                  onClick={onClearChapterScope}
                  aria-label={l('清除章节范围', 'Clear chapter scope')}
                  className="rounded-full border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-2 py-0.5 text-[11px] font-medium text-[var(--pq-text-muted)] transition hover:border-[var(--pq-border-strong)] hover:text-[var(--pq-text)]"
                >
                  {l('清除', 'Clear')}
                </button>
              ) : null}
            </div>
          ) : null}

          {activeSkill ? (
            <QaResearchModeBar
              skill={activeSkill}
              l={l}
              scopeMode={qaScopeMode}
              ragEnabled={qaRagEnabled}
              retrievalMode={qaRetrievalMode}
              paperIds={qaScopePaperIds}
              modelBaseUrl={modelBaseUrl}
              showStarterPrompts={!hasInputText}
              onSelect={onSelectResearchSkill}
              onRagChange={onQaRagEnabledChange}
              onRetrievalModeChange={(mode) => onQaRetrievalModeChange(mode)}
              onRun={() => { if (canSubmit) onSubmit('', composerInput.clear); }}
              runDisabled={!canSubmit}
              onScopeChange={(mode, ids) => {
                onQaScopeChange(mode, ids);
                setPaperPickerOpen(mode === 'selected');
              }}
              onSelectStarterPrompt={handleSelectStarterPrompt}
            />
          ) : null}
          <textarea
            ref={textareaRef}
            value={composerInput.value}
            onChange={(event) => {
              setSlashIndex(0);
              setSlashMenuDismissed(false);
              if (historyOpen && event.target.value.trimStart().startsWith('/')) {
                onDismissHistory?.();
              }
              composerInput.onChange(event);
            }}
            onCompositionStart={composerInput.onCompositionStart}
            onCompositionEnd={composerInput.onCompositionEnd}
            onBlur={composerInput.onBlur}
            onPaste={(event) => void handlePaste(event)}
            onKeyDown={(event) => {
              if (isImeComposing(event) || composerInput.isComposingRef.current) return;
              if ((slashMenuOpen || atMenuOpen) && event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                setSlashMenuDismissed(true);
                return;
              }
              if ((slashMenuOpen || atMenuOpen) && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
                event.preventDefault();
                const count = slashMenuOpen ? slashItems.length : matchingAtDirectives.length;
                const index = slashMenuOpen ? selectedSlashIndex : selectedAtIndex;
                setSlashIndex((index + (event.key === 'ArrowDown' ? 1 : -1) + count) % count);
                return;
              }
              if ((slashMenuOpen || atMenuOpen) && (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey))) {
                event.preventDefault();
                if (slashMenuOpen) selectSlashItem(selectedSlashIndex);
                else selectAtToken(matchingAtDirectives[selectedAtIndex].token);
                return;
              }
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault();
                if (canSubmit) {
                  onSubmit(event.currentTarget.value, composerInput.clear);
                }
              }
            }}
            aria-controls={slashMenuOpen ? 'qa-slash-menu' : atMenuOpen ? directiveMenuId : undefined}
            aria-activedescendant={slashMenuOpen ? `qa-slash-${selectedSlashIndex}` : atMenuOpen ? `${directiveMenuId}-${selectedAtIndex}` : undefined}
            placeholder={textareaPlaceholder}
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
                    className="pq-icon-button h-8 w-8 shrink-0 disabled:cursor-not-allowed disabled:opacity-50"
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
                <QaCompactActionsOverflowMenu
                  l={l}
                  menuRef={compactActionsMenuRef}
                  open={compactActionsOpen}
                  skills={allResearchSkills}
                  activeResearchSkillId={activeResearchSkillId}
                  actions={[
                    ...secondaryComposerActions,
                    ...qaModeActions,
                  ]}
                  screenshotLoading={screenshotLoading}
                  onToggleOpen={() => { setWideResearchMenuOpen(false); setCompactActionsOpen((open) => !open); }}
                  onClose={() => setCompactActionsOpen(false)}
                  onSelectSkill={(skillId) => {
                    onSelectResearchSkill?.(skillId);
                    setCompactActionsOpen(false);
                    textareaRef.current?.focus();
                  }}
                />
              ) : null}

              <QaWideResearchModeButton
                l={l}
                menuRef={wideResearchMenuRef}
                open={wideResearchMenuOpen}
                activeSkill={activeSkill}
                activeResearchSkillId={activeResearchSkillId}
                skills={allResearchSkills}
                onToggleOpen={() => { setCompactActionsOpen(false); setWideResearchMenuOpen((open) => !open); }}
                onClose={() => setWideResearchMenuOpen(false)}
                onSelectSkill={(skillId) => {
                  onSelectResearchSkill?.(skillId);
                  if (skillId) textareaRef.current?.focus();
                }}
              />
              {!compactComposer && qaModeActions.map((action) => {
                const Icon = action.icon;

                return (
                  <button
                    key={action.key}
                    type="button"
                    onClick={action.onClick}
                    title={action.label}
                    aria-label={action.label}
                    aria-pressed={action.active}
                    className={cn(
                      'pq-icon-button h-8 w-8 shrink-0 transition-all',
                      action.active &&
                        'border border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)] text-[var(--pq-accent)] shadow-[0_0_0_3px_var(--pq-accent-ring)]',
                    )}
                  >
                    <Icon className="h-4 w-4" strokeWidth={1.8} />
                  </button>
                );
              })}

              <ReasoningEffortPicker
                l={l}
                value={qaReasoningEffort}
                onChange={onQaReasoningEffortChange}
                title={l('问答思考强度', 'QA reasoning effort')}
                compact={compactComposer}
              />
            </div>

            <button
              type="button"
              onClick={() => {
                if (selectedSessionRunning) { onStop?.(); return; }
                onSubmit(textareaRef.current?.value ?? composerInput.value, composerInput.clear);
              }}
              disabled={selectedSessionRunning ? !onStop : !canSubmit}
              title={sendTitle}
              aria-label={sendTitle}
              data-testid="qa-send"
              className={cn(
                'pq-button-primary shrink-0 text-sm disabled:cursor-not-allowed disabled:!bg-[var(--pq-surface-3)] disabled:!text-[var(--pq-text-faint)] disabled:!opacity-100',
                compactComposer ? 'h-8 w-8 rounded-full px-0' : 'h-8 px-3',
              )}
            >
              {selectedSessionRunning ? (
                <Square className="h-4 w-4" strokeWidth={1.9} />
              ) : (
                <ArrowUp className="h-4 w-4" strokeWidth={1.9} />
              )}
              <span className={cn(compactComposer ? 'hidden' : 'hidden sm:inline')}>
                {selectedSessionRunning
                  ? l('停止', 'Stop')
                  : !hasInputText && canQuickRunActiveSkill
                    ? l('运行', 'Run')
                    : l('发送', 'Send')}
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
                  onClick={() => { onQaScopeChange(mode, qaScopePaperIds); setPaperPickerOpen(mode === 'selected'); }}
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
                open={paperPickerOpen} onOpenChange={setPaperPickerOpen}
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
              : missingMaterial ? sendTitle
              : canQuickRunActiveSkill && !hasInputText
                ? l('Enter 直接运行 · 或输入聚焦问题', 'Enter to run · Or add a focus')
                : l('Enter 发送 · Shift+Enter 换行', 'Enter to send · Shift+Enter for a new line')}
          </span>
        </div>
      </div>
    </div>
  );
}
