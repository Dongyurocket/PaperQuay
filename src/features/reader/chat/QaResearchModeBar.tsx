import { Button } from '../../../ui/button';
import { useState, type RefObject } from 'react';
import { Camera, ImagePlus, Loader2, Paperclip, Plus, Sparkles, X, type LucideIcon } from 'lucide-react';
import type {
  DocumentChatAttachment,
  QaQuickPromptTemplate,
  QaResearchSkill,
  QaRetrievalMode,
  ReaderQaScopeMode,
} from '../../../types/reader';
import { cn } from '../../../utils/cn';
import { formatFileSize } from '../../../utils/files';
import { defaultResearchPrompt, isCloudQaEndpoint } from '../readerQaResearchUi';
import type { ReaderChatLocaleText } from './chatHelpers';

const dismissedPrivacyModes = new Set<string>();

/**
 * Ensures quick template pill / slash command injections include a trailing space
 * so slash-command autocomplete (`filterQuickTemplates` / `filterQaResearchSkills`)
 * does not falsely reopen immediately after insertion.
 */
export function formatQuickTemplateInsertion(command: string): string {
  const trimmed = command.trim();
  return trimmed ? `${trimmed} ` : '';
}

function ResearchSkillBadges({ skill, l }: { skill: QaResearchSkill; l: ReaderChatLocaleText }) {
  const badges = [skill.inputPolicy === 'required' ? l('需提供素材', 'Input required') : l('可直接运行', 'One-click')];
  if (!skill.allowedScopes.includes('current')) badges.push(l('多文献', 'Multi-paper'));
  return (
    <span className="ml-auto flex shrink-0 flex-wrap gap-1">
      {badges.map((label) => <span key={label} className="rounded bg-[var(--pq-surface-2)] px-1.5 py-0.5 text-[11px] text-[var(--pq-text-muted)]">{label}</span>)}
    </span>
  );
}

export function resolveQaComposerPlaceholder(params: {
  activeSkill: QaResearchSkill | null;
  activeSkillScopeCompatible: boolean;
  selectedScopeNeedsPapers: boolean;
  hasBlocks: boolean;
  l: ReaderChatLocaleText;
}): string {
  const { activeSkill, activeSkillScopeCompatible, selectedScopeNeedsPapers, hasBlocks, l } = params;
  if (activeSkill) {
    if (!activeSkillScopeCompatible) {
      return l(
        `请先点击上方按钮切换适用范围，再运行「${activeSkill.label}」…`,
        `Switch to an allowed scope above before running "${activeSkill.labelEn}"…`,
      );
    }
    if (selectedScopeNeedsPapers) {
      return l(
        '请先在下方「选定文献」中勾选至少 1 篇文献…',
        'Select at least 1 paper under "Selected papers" below first…',
      );
    }
    const customPlaceholder = l(
      activeSkill.inputPlaceholder ?? '',
      activeSkill.inputPlaceholderEn ?? activeSkill.inputPlaceholder ?? '',
    ).trim();
    if (customPlaceholder) return customPlaceholder;
    return (activeSkill.inputPolicy ?? 'optional') === 'required'
      ? l(`输入「${activeSkill.label}」所需的内容或素材…`, `Enter input for "${activeSkill.labelEn}"…`)
      : l(`可直接按 Enter 运行「${activeSkill.label}」，或补充聚焦问题…`, `Press Enter to run "${activeSkill.labelEn}", or add a specific focus…`);
  }
  return hasBlocks
    ? l(
        '输入问题（支持 / 科研模式与模板、@page N / @refs / @notes、Ctrl+V 粘贴图片）。Enter 发送，Shift+Enter 换行。',
        'Ask a question (/ research modes & templates, @page N / @refs / @notes, Ctrl+V image). Enter to send, Shift+Enter for new line.',
      )
    : l(
        '先加载文档结构块，可以获得更准确的回答。',
        'Load document blocks before asking questions for more accurate answers.',
      );
}

export function QaResearchModeBar({
  skill,
  l,
  scopeMode,
  ragEnabled,
  retrievalMode = 'single',
  paperIds,
  modelBaseUrl,
  showStarterPrompts = false,
  onSelect,
  onRagChange,
  onRetrievalModeChange,
  onScopeChange,
  onSelectStarterPrompt, onRun, runDisabled,
}: {
  skill: QaResearchSkill;
  l: ReaderChatLocaleText;
  scopeMode: ReaderQaScopeMode;
  ragEnabled: boolean;
  retrievalMode?: QaRetrievalMode;
  paperIds: string[];
  modelBaseUrl?: string;
  showStarterPrompts?: boolean;
  onSelect?: (id: string | null) => void;
  onRagChange: (enabled: boolean) => void;
  onRetrievalModeChange?: (mode: QaRetrievalMode) => void;
  onScopeChange: (mode: ReaderQaScopeMode, ids: string[]) => void;
  onRun?: () => void;
  runDisabled?: boolean;
  onSelectStarterPrompt?: (prompt: string) => void;
}) {
  const [, setPrivacyRevision] = useState(0);
  const effectiveScope: ReaderQaScopeMode = ragEnabled ? scopeMode : 'current';
  const scopeCompatible = skill.allowedScopes.includes(effectiveScope);
  const selectedScopeEmpty = scopeCompatible && effectiveScope === 'selected' && paperIds.length === 0;
  const recommendAdaptive = scopeCompatible && ragEnabled && skill.recommendedRetrievalMode === 'adaptive' && retrievalMode === 'single';
  const showPrivacy = skill.cloudPrivacyNotice && isCloudQaEndpoint(modelBaseUrl) && !dismissedPrivacyModes.has(skill.id);
  const summaryText = l(skill.summary ?? '', skill.summaryEn ?? skill.summary ?? '').trim();
  const starterPrompts = skill.starterPrompts ?? [];
  const inputHint = (skill.inputPolicy ?? 'optional') === 'required'
    ? l('需输入素材', 'Input required')
    : l('可直接运行', 'Ready to run');

  return (
    <div data-testid="qa-research-status" className="mb-2 flex flex-wrap items-center gap-1.5 text-xs text-[var(--pq-text-muted)]">
      <span className="max-w-full break-words rounded-full bg-[var(--pq-accent-soft)] px-2 py-0.5 font-medium text-[var(--pq-accent)]">
        {l(skill.label, skill.labelEn)}
      </span>
      <span className="rounded-full border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-1.5 py-0.5 text-[11px] text-[var(--pq-text-faint)]">
        {inputHint}
      </span>
      {summaryText ? (
        <span className="min-w-0 break-words text-[11px] text-[var(--pq-text-muted)]">{summaryText}</span>
      ) : null}
      {(!scopeCompatible || selectedScopeEmpty) && (
        <div className="flex w-full flex-wrap items-center gap-2 text-[var(--pq-warning)]">
          <span>{selectedScopeEmpty ? l('请先选择至少 1 篇文献', 'Choose at least one paper') : l('当前范围不适用', 'Choose a supported scope')}</span>
          {skill.allowedScopes.map((mode) => (
            <Button key={mode} onClick={() => {
              onRagChange(true);
              onScopeChange(mode, paperIds);
            }}>
              {mode === 'library' ? l('切至全库', 'Use whole library') : mode === 'selected' ? l('选择文献', 'Choose papers') : l('切至当前文献', 'Use current paper')}
            </Button>
          ))}
        </div>
      )}
      {showStarterPrompts && skill.inputPolicy !== 'required' && (
        <div className="flex w-full flex-wrap items-start gap-2">
          <Button variant="primary" disabled={runDisabled || !onRun} onClick={onRun}>
            {l('直接运行', 'Run now')}
          </Button>
          <details className="min-w-0 flex-1">
            <summary className="cursor-pointer py-1.5">{l('查看默认指令', 'Preview default prompt')}</summary>
            <p className="whitespace-pre-wrap break-words">{defaultResearchPrompt(skill, l)}</p>
          </details>
        </div>
      )}
      {recommendAdaptive && onRetrievalModeChange ? (
        <button
          type="button"
          onClick={() => onRetrievalModeChange('adaptive')}
          className="rounded-full border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-2 py-0.5 text-[11px] text-[var(--pq-text-muted)] transition hover:border-[var(--pq-accent-border)] hover:text-[var(--pq-accent)]"
        >
          {l('当前为单轮 · 切至多轮', 'Single-round · Switch to adaptive')}
        </button>
      ) : null}
      <button type="button" onClick={() => onSelect?.(null)} aria-label={l('退出科研模式', 'Exit research mode')} className="pq-icon-button ml-auto h-6 w-6"><X className="h-3 w-3" /></button>
      {showStarterPrompts && starterPrompts.length > 0 && onSelectStarterPrompt ? (
        <div data-testid="qa-research-starters" className="flex w-full flex-wrap items-center gap-1.5 pt-0.5">
          {starterPrompts.slice(0, 2).map((item, idx) => {
            const label = l(item.label, item.labelEn ?? item.label);
            const rawPrompt = l(item.prompt, item.promptEn ?? item.prompt);
            const prompt = /^\/\S+$/.test(rawPrompt.trim())
              ? formatQuickTemplateInsertion(rawPrompt)
              : rawPrompt;
            return (
              <button
                key={`${skill.id}-starter-${idx}`}
                type="button"
                data-testid="qa-research-starter"
                onClick={() => onSelectStarterPrompt(prompt)}
                title={prompt}
                className="inline-flex max-w-full items-center gap-1 rounded-lg border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-2 py-1 text-left text-[11px] leading-4 text-[var(--pq-text-muted)] transition hover:border-[var(--pq-accent-border)] hover:bg-[var(--pq-accent-soft)] hover:text-[var(--pq-text)]"
              >
                <Sparkles className="h-3 w-3 shrink-0 text-[var(--pq-accent)]" strokeWidth={1.8} />
                <span className="break-words">{label}</span>
              </button>
            );
          })}
        </div>
      ) : null}
      {showPrivacy ? (
        <div className="flex w-full min-w-0 items-start gap-1.5 rounded-lg bg-[var(--pq-warning-bg)] p-2 text-[var(--pq-warning)]">
          <span className="min-w-0 flex-1 break-words">{l('云端模型会接收检索片段；未发表手稿请先确认服务方的保密与数据政策。', 'Retrieved passages will be sent to a cloud model. Check the provider’s confidentiality and data policy for unpublished manuscripts.')}</span>
          <button type="button" aria-label={l('关闭隐私提醒', 'Dismiss privacy notice')} onClick={() => {
            dismissedPrivacyModes.add(skill.id);
            setPrivacyRevision((value) => value + 1);
          }}><X className="h-3 w-3" /></button>
        </div>
      ) : null}
    </div>
  );
}

export function QaSlashCommandMenu({
  l,
  menuRef,
  matchingSkills,
  matchingQuickTemplates,
  selectedSlashIndex,
  onSelectIndex,
}: {
  l: ReaderChatLocaleText;
  menuRef?: RefObject<HTMLDivElement>;
  matchingSkills: QaResearchSkill[];
  matchingQuickTemplates: QaQuickPromptTemplate[];
  selectedSlashIndex: number;
  onSelectIndex: (index: number) => void;
}) {
  return (
    <div ref={menuRef} role="listbox" id="qa-slash-menu" aria-label={l('问答命令', 'QA commands')} className="pq-card absolute bottom-full left-0 right-0 z-40 mb-2 max-w-[calc(100vw-4rem)] max-h-56 overflow-y-auto p-1.5 shadow-[var(--pq-shadow-float)]">
      {matchingSkills.length ? (
        <div className="px-2 py-1 text-[11px] font-semibold text-[var(--pq-text-faint)]">{l(`科研模式（${matchingSkills.length}）`, `Research modes (${matchingSkills.length})`)}</div>
      ) : null}
      {matchingSkills.map((skill, index) => {
        const summaryText = l(skill.summary ?? '', skill.summaryEn ?? skill.summary ?? '').trim();
        return (
          <button
            key={skill.id}
            id={`qa-slash-${index}`}
            role="option"
            aria-selected={selectedSlashIndex === index}
            type="button"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onSelectIndex(index)}
            className={cn('flex w-full flex-col gap-0.5 rounded-lg px-2.5 py-1.5 text-left text-xs hover:bg-[var(--pq-hover)]', selectedSlashIndex === index && 'bg-[var(--pq-accent-soft)]')}
          >
            <div className="flex w-full items-center gap-2">
              <span className="shrink-0 font-mono text-[var(--pq-accent)]">{skill.command}</span>
              <span className="min-w-0 truncate font-medium text-[var(--pq-text)]">{l(skill.label, skill.labelEn)}</span>
              <ResearchSkillBadges skill={skill} l={l} />
            </div>
            {summaryText ? (
              <span className="w-full break-words text-[11px] leading-4 text-[var(--pq-text-faint)]">{summaryText}</span>
            ) : null}
          </button>
        );
      })}
      {matchingQuickTemplates.length ? (
        <div className="px-2 py-1 text-[11px] font-semibold uppercase tracking-[0.12em] text-[var(--pq-text-faint)]">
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
          onClick={() => onSelectIndex(matchingSkills.length + index)}
          className={cn('flex w-full items-start gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition hover:bg-[var(--pq-hover)]', selectedSlashIndex === matchingSkills.length + index && 'bg-[var(--pq-accent-soft)]')}
        >
          <span className="shrink-0 font-mono font-semibold text-[var(--pq-accent)]">{tpl.command}</span>
          <span className="min-w-0 flex-1 truncate text-[var(--pq-text)]">{tpl.label}</span>
        </button>
      ))}
    </div>
  );
}

export function QaWideResearchModeButton({
  l,
  menuRef,
  open,
  activeSkill,
  activeResearchSkillId,
  skills,
  onToggleOpen,
  onClose,
  onSelectSkill,
}: {
  l: ReaderChatLocaleText;
  menuRef: RefObject<HTMLDivElement>;
  open: boolean;
  activeSkill: QaResearchSkill | null;
  activeResearchSkillId?: string | null;
  skills: QaResearchSkill[];
  onToggleOpen: () => void;
  onClose: () => void;
  onSelectSkill: (skillId: string | null) => void;
}) {
  return (
    <div ref={menuRef} className="shrink-0">
      <button
        type="button"
        onClick={onToggleOpen}
        title={activeSkill ? `${l('科研模式', 'Research modes')}: ${l(activeSkill.label, activeSkill.labelEn)}` : l('科研模式', 'Research modes')}
        aria-label={l('科研模式', 'Research modes')}
        aria-expanded={open}
        className={cn(
          'pq-icon-button h-8 w-8 shrink-0 transition-all',
          activeSkill &&
            'border border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)] text-[var(--pq-accent)] shadow-[0_0_0_3px_var(--pq-accent-ring)]',
        )}
      >
        <Sparkles className="h-4 w-4" strokeWidth={1.8} />
      </button>
      {open ? (
        <div
          role="menu"
          aria-label={l('科研模式', 'Research modes')}
          className="pq-card absolute bottom-12 left-2 z-50 mb-2 max-h-[55vh] w-72 max-w-[calc(100%-1rem)] overflow-y-auto p-1.5 shadow-[var(--pq-shadow-float)]"
          onKeyDown={(event) => {
            if (event.key === 'Escape') { event.stopPropagation(); onClose(); menuRef.current?.querySelector('button')?.focus(); return; }
            if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
            event.preventDefault();
            const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled)'));
            const index = buttons.indexOf(event.target as HTMLElement);
            buttons[(index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus();
          }}
        >
          <div className="flex items-center justify-between px-2 py-1 text-[11px] font-semibold text-[var(--pq-text-faint)]">
            <span>{l('科研模式', 'Research modes')}</span>
            {activeSkill ? (
              <button type="button" onClick={() => { onSelectSkill(null); onClose(); }} className="text-[var(--pq-accent)] hover:underline">
                {l('退出模式', 'Exit mode')}
              </button>
            ) : null}
          </div>
          {skills.map((skill) => {
            const summaryText = l(skill.summary ?? '', skill.summaryEn ?? skill.summary ?? '').trim();
            return (
              <button
                key={skill.id}
                type="button"
                role="menuitemradio"
                aria-checked={activeResearchSkillId === skill.id}
                onClick={() => { onSelectSkill(skill.id); onClose(); }}
                className={cn(
                  'flex w-full flex-col gap-0.5 rounded-lg px-2.5 py-2 text-left text-xs transition hover:bg-[var(--pq-hover)]',
                  activeResearchSkillId === skill.id && 'bg-[var(--pq-accent-soft)]',
                )}
              >
                <div className="flex w-full items-center gap-1.5">
                  <span className="shrink-0 font-mono text-[var(--pq-accent)]">{skill.command}</span>
                  <span className="min-w-0 truncate font-medium text-[var(--pq-text)]">{l(skill.label, skill.labelEn)}</span>
                  <ResearchSkillBadges skill={skill} l={l} />
                </div>
                {summaryText ? (
                  <span className="w-full break-words text-[11px] leading-4 text-[var(--pq-text-faint)]">{summaryText}</span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

export function QaEmptyResearchModeGrid({
  l,
  skills,
  activeResearchSkillId,
  onSelectSkill,
}: {
  l: ReaderChatLocaleText;
  skills: QaResearchSkill[];
  activeResearchSkillId?: string | null;
  onSelectSkill: (skillId: string) => void;
}) {
  return (
    <div className="mt-4 text-left">
      <div className="mb-2 flex items-center justify-between px-0.5 text-[11px] font-medium text-[var(--pq-text-faint)]">
        <span>{l('科研模式', 'Research modes')}</span>
        <span>{l('点选即启用', 'Click to activate')}</span>
      </div>
      <div data-testid="qa-empty-research-modes" className="grid grid-cols-1 gap-2">
        {skills.map((skill) => {
          const active = activeResearchSkillId === skill.id;
          const summaryText = l(skill.summary ?? '', skill.summaryEn ?? skill.summary ?? '').trim();
          return (
            <button
              key={skill.id}
              type="button"
              aria-pressed={active}
              onClick={() => onSelectSkill(skill.id)}
              className={cn(
                'flex min-w-0 flex-col items-start break-words rounded-xl border px-3 py-2.5 text-left transition',
                active
                  ? 'border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)]'
                  : 'border-[var(--pq-border)] bg-[var(--pq-surface-1)] hover:border-[var(--pq-accent-border)] hover:bg-[var(--pq-accent-soft)]/60',
              )}
            >
              <div className="flex min-w-0 w-full flex-wrap items-center gap-1.5">
                <span className="shrink-0 font-mono text-xs font-semibold text-[var(--pq-accent)]">{skill.command}</span>
                <span className="min-w-0 break-words text-xs font-semibold text-[var(--pq-text)]">{l(skill.label, skill.labelEn)}</span>
                <ResearchSkillBadges skill={skill} l={l} />
              </div>
              {summaryText ? (
                <span className="mt-1 line-clamp-2 text-[11px] leading-4 text-[var(--pq-text-muted)]">{summaryText}</span>
              ) : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function QaComposerAttachmentsStrip({
  l,
  attachments,
  onRemoveAttachment,
}: {
  l: ReaderChatLocaleText;
  attachments: DocumentChatAttachment[];
  onRemoveAttachment: (attachmentId: string) => void;
}) {
  if (attachments.length === 0) return null;
  return (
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
  );
}

export function QaAtDirectiveMenu({
  l,
  items, id, selectedIndex,
  onSelectToken,
}: {
  l: ReaderChatLocaleText;
  id: string;
  selectedIndex: number;
  items: ReadonlyArray<{ token: string; zh: string; en: string }>;
  onSelectToken: (token: string) => void;
}) {
  return (
    <div id={id} role="listbox" aria-label={l('上下文指令', 'Context directives')} className="pq-card absolute bottom-full left-0 right-0 z-40 mb-2 max-w-[calc(100vw-4rem)] max-h-48 overflow-y-auto p-1.5 shadow-[var(--pq-shadow-float)]">
      <div className="px-2 py-1 text-[11px] font-semibold uppercase tracking-[0.12em] text-[var(--pq-text-faint)]">
        {l('定向注入上下文', 'Pin Direct Context')}
      </div>
      {items.map((item, index) => (
        <button
          key={item.token}
          id={`${id}-${index}`} role="option" aria-selected={index === selectedIndex}
          type="button"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onSelectToken(item.token)}
          className="flex w-full items-start gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition aria-selected:bg-[var(--pq-accent-soft)] hover:bg-[var(--pq-hover)]"
        >
          <span className="shrink-0 font-mono font-semibold text-[var(--pq-accent)]">{item.token}</span>
          <span className="min-w-0 flex-1 truncate text-[var(--pq-text-muted)]">{l(item.zh, item.en)}</span>
        </button>
      ))}
    </div>
  );
}

export function QaScreenshotCaptureBanner({
  l,
  onCancel,
}: {
  l: ReaderChatLocaleText;
  onCancel: () => void;
}) {
  return (
    <div
      role="status"
      data-testid="qa-screenshot-capturing"
      className="mb-2 flex items-center justify-between gap-2 rounded-xl border border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)] px-2.5 py-1.5 text-xs text-[var(--pq-accent)]"
    >
      <span className="inline-flex min-w-0 items-center gap-1.5">
        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" strokeWidth={1.9} />
        <span className="truncate">
          {l('正在等待系统截图…', 'Waiting for system screenshot…')}
        </span>
      </span>
      <button
        type="button"
        onClick={onCancel}
        aria-label={l('取消截图', 'Cancel screenshot')}
        className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--pq-accent-border)] bg-[var(--pq-surface-1)] px-2 py-0.5 text-[11px] font-medium text-[var(--pq-text)] transition hover:bg-[var(--pq-hover)]"
      >
        <X className="h-3 w-3" strokeWidth={2} />
        <span>{l('取消', 'Cancel')}</span>
      </button>
    </div>
  );
}

export interface QaOverflowActionItem {
  key: string;
  icon: LucideIcon;
  label: string;
  onClick: () => void;
  disabled?: boolean;
  active?: boolean;
}

export function QaCompactActionsOverflowMenu({
  l,
  menuRef,
  open,
  skills,
  activeResearchSkillId,
  actions,
  screenshotLoading,
  onToggleOpen,
  onClose,
  onSelectSkill,
}: {
  l: ReaderChatLocaleText;
  menuRef: RefObject<HTMLDivElement>;
  open: boolean;
  skills: QaResearchSkill[];
  activeResearchSkillId?: string | null;
  actions: readonly QaOverflowActionItem[];
  screenshotLoading: boolean;
  onToggleOpen: () => void;
  onClose: () => void;
  onSelectSkill: (skillId: string | null) => void;
}) {
  return (
    <div ref={menuRef} className="shrink-0">
      <button
        type="button"
        onClick={onToggleOpen}
        title={l('更多操作', 'More actions')}
        className="pq-icon-button relative h-8 w-8"
        aria-label={l('更多操作', 'More actions')}
        aria-expanded={open}
      >
        {(activeResearchSkillId || actions.some((action) => action.active) || screenshotLoading) && <span aria-hidden="true" className="absolute right-0.5 top-0.5 h-2 w-2 rounded-full bg-[var(--pq-accent)]" />}
        <Plus className="h-4 w-4" strokeWidth={1.8} />
      </button>

      {open ? (
        <div
          className="pq-card absolute bottom-12 left-2 z-50 mb-2 max-h-[50vh] w-64 max-w-[calc(100%-1rem)] overflow-y-auto p-2"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.stopPropagation();
              onClose();
              menuRef.current?.querySelector('button')?.focus();
              return;
            }
            if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
            event.preventDefault();
            const buttons = Array.from(
              event.currentTarget.querySelectorAll<HTMLElement>('summary, button:not(:disabled)'),
            ).filter(
              (element) =>
                element.tagName === 'SUMMARY' ||
                !element.closest('details') ||
                element.closest('details')?.open,
            );
            const index = buttons.indexOf(event.target as HTMLElement);
            buttons[(index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus();
          }}
        >
          <QaCompactResearchModeDetails
            l={l}
            skills={skills}
            activeResearchSkillId={activeResearchSkillId}
            onSelectSkill={onSelectSkill}
          />
          {actions.map((action) => {
            const Icon = action.icon;
            const active = Boolean(action.active);

            return (
              <button
                key={action.key}
                type="button"
                onClick={() => {
                  onClose();
                  action.onClick();
                }}
                disabled={Boolean(action.disabled)}
                aria-pressed={action.active}
                className={cn(
                  'flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm transition disabled:cursor-not-allowed disabled:opacity-50',
                  active
                    ? 'bg-[var(--pq-accent-soft)] text-[var(--pq-accent)]'
                    : 'text-[var(--pq-text-muted)] hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]',
                )}
              >
                {action.key === 'screenshot' && screenshotLoading ? (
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
  );
}

export function QaCompactResearchModeDetails({
  l,
  skills,
  activeResearchSkillId,
  onSelectSkill,
}: {
  l: ReaderChatLocaleText;
  skills: QaResearchSkill[];
  activeResearchSkillId?: string | null;
  onSelectSkill: (skillId: string | null) => void;
}) {
  return (
    <details>
      <summary className="cursor-pointer rounded-lg px-3 py-2 text-sm text-[var(--pq-text-muted)]">
        {l('科研模式', 'Research modes')}
      </summary>
      {activeResearchSkillId && <button type="button" className="px-3 py-1 text-xs text-[var(--pq-accent)]" onClick={() => onSelectSkill(null)}>{l('退出模式', 'Exit mode')}</button>}
      {skills.map((skill) => {
        const summaryText = l(skill.summary ?? '', skill.summaryEn ?? skill.summary ?? '').trim();
        return (
          <button
            key={skill.id}
            type="button"
            aria-pressed={activeResearchSkillId === skill.id}
            className="flex w-full flex-col gap-0.5 rounded-lg px-3 py-2 text-left text-xs aria-pressed:bg-[var(--pq-accent-soft)] hover:bg-[var(--pq-hover)]"
            onClick={() => onSelectSkill(skill.id)}
          >
            <div className="flex w-full items-center gap-1.5">
              <span className="shrink-0 font-mono text-[var(--pq-accent)]">{skill.command}</span>
              <span className="min-w-0 truncate font-medium text-[var(--pq-text)]">{l(skill.label, skill.labelEn)}</span>
              <ResearchSkillBadges skill={skill} l={l} />
            </div>
            {summaryText ? (
              <span className="w-full break-words text-[11px] leading-4 text-[var(--pq-text-faint)]">{summaryText}</span>
            ) : null}
          </button>
        );
      })}
    </details>
  );
}
