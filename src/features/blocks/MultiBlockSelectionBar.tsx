import { blockTypeLabel } from './blockTypeLabel';
import { useId, useMemo, useState } from 'react';
import { CheckSquare, ChevronDown, Copy, X } from 'lucide-react';
import { useLocaleText } from '../../i18n/uiLanguage';
import type { PositionedMineruBlock, SelectedExcerpt } from '../../types/reader';
import { Button, IconButton } from '../../ui/button';
import { toast } from '../../ui/toast';
import { cn } from '../../utils/cn';
import { formatCompactCharCount } from '../../utils/textFormat';
import type { StructuredBlocksPayload } from './blockSourceExtractor';

export interface MultiBlockSelectionBarProps {
  payload: StructuredBlocksPayload;
  selectedBlocks: PositionedMineruBlock[];
  source: 'original' | 'translated';
  hasTranslations: boolean;
  activeExcerptCardTitle?: string | null;
  onSourceChange: (source: 'original' | 'translated') => void;
  onRemove: (blockId: string) => void;
  onExit: () => void;
  onDistill?: (options: { excerpt: SelectedExcerpt; appendToActiveCard?: boolean }) => void;
  onAddToNote?: (excerpt: SelectedExcerpt) => void;
  onAddToQa?: (excerpt: SelectedExcerpt) => void;
}

export function MultiBlockSelectionBar({
  payload, selectedBlocks, source, hasTranslations, activeExcerptCardTitle,
  onSourceChange, onRemove, onExit, onDistill, onAddToNote, onAddToQa,
}: MultiBlockSelectionBarProps) {
  const l = useLocaleText();
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  const previews = useMemo(() => new Map(payload.structuredBlocks.map(block => [
    block.blockId, block.text.replace(/\s+/g, ' ').trim().slice(0, 100),
  ])), [payload.structuredBlocks]);
  let start = Infinity;
  let end = -Infinity;
  for (let index = 0; index < selectedBlocks.length; index += 1) {
    const page = selectedBlocks[index].pageIndex + 1;
    if (page < start) start = page;
    if (page > end) end = page;
  }
  const pageLabel = selectedBlocks.length
    ? start === end
      ? `P${start}`
      : `P${start}–P${end}`
    : '';
  const compactCharCount = formatCompactCharCount(payload.totalChars);
  const selectionSummary = [
    l(`已选 ${selectedBlocks.length} 块`, `${selectedBlocks.length} blocks selected`),
    pageLabel,
    l(`${compactCharCount} 字符`, `${compactCharCount} chars`),
  ].filter(Boolean).join(' · ');
  const truncatedScope = payload.selectedBlockCount > 1
    ? l(
        `前 ${payload.blockIds.length}/${payload.selectedBlockCount} 块`,
        `the first ${payload.blockIds.length} of ${payload.selectedBlockCount} blocks`,
      )
    : l('当前块的安全前缀', 'a safe prefix of this block');
  const truncatedLimit = payload.truncatedReason === 'maxBlocks'
    ? l('块数', 'block count')
    : payload.truncatedReason === 'maxChars'
      ? l('字符', 'character count')
      : l('块数或字符', 'block or character count');
  const disabled = !payload.text.trim();
  const controlProps = { 'data-pq-selection-ignore': 'true', className: 'select-none px-2 text-xs' } as const;

  const copyMarkdown = async () => {
    try {
      await navigator.clipboard.writeText(payload.text);
      toast.success(l('已复制 Markdown', 'Markdown copied'));
    } catch {
      toast.error(l('复制失败，请重试', 'Copy failed. Please try again.'));
    }
  };

  return (
    <div
      data-pq-selection-ignore="true"
      role="region"
      aria-label={l('多选块操作', 'Selected block actions')}
      className="select-none pointer-events-none absolute inset-x-3 bottom-3 z-40 flex justify-center"
    >
      <div className="pointer-events-auto flex max-w-full flex-col gap-2 rounded-[var(--pq-radius-lg)] border border-[var(--pq-border)] bg-[var(--pq-bg-elevated)] p-2 text-[var(--pq-text)] shadow-[var(--pq-shadow-float)]">
        <div className="flex flex-wrap items-center gap-1">
          <Button {...controlProps} size="sm" variant="ghost" aria-expanded={expanded} aria-controls={listId} onClick={() => setExpanded((value) => !value)}>
            <CheckSquare className="h-3.5 w-3.5" />
            {selectionSummary}
            <ChevronDown className={cn('h-3.5 w-3.5', expanded && 'rotate-180')} />
          </Button>
          {payload.formulaCount || payload.tableCount ? (
            <span className="px-1 text-[11px] text-[var(--pq-text-muted)]">
              {l(`${payload.formulaCount} 公式 · ${payload.tableCount} 表格`, `${payload.formulaCount} formulas · ${payload.tableCount} tables`)}
            </span>
          ) : null}
          {hasTranslations ? (
            <div role="group" aria-label={l('提取来源', 'Source text')} className="flex rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] p-0.5">
              {(['original', 'translated'] as const).map((value) => (
                <Button
                  key={value} {...controlProps} size="sm" variant="ghost"
                  aria-pressed={source === value}
                  className={cn(controlProps.className, source === value && 'bg-[var(--pq-accent-bg)] text-[var(--pq-accent)]')}
                  onClick={() => onSourceChange(value)}
                >
                  {value === 'original' ? l('原文', 'Original') : l('译文', 'Translation')}
                </Button>
              ))}
            </div>
          ) : null}
          <IconButton data-pq-selection-ignore="true" className="select-none ml-auto shrink-0" size="sm" title={l('清空 / 退出（Esc）', 'Clear / exit (Esc)')} aria-label={l('清空 / 退出', 'Clear / exit')} onClick={onExit}>
            <X className="h-4 w-4" />
          </IconButton>
        </div>
        {payload.truncated ? (
          <p role="status" className="px-2 text-xs text-[var(--pq-warning)]">
            {l(
              `已达到单次提取的${truncatedLimit}上限，本次仅保留${truncatedScope}（${payload.totalChars.toLocaleString()} 字符）；复制 Markdown 与加入笔记也仅包含此范围。`,
              `The single-extraction ${truncatedLimit} limit was reached. Only ${truncatedScope} (${payload.totalChars.toLocaleString()} chars) is included; Copy Markdown and Add to Note use this same range.`,
            )}
          </p>
        ) : null}
        {!payload.truncated && payload.totalChars > 20_000 ? (
          <p role="status" className="px-2 text-xs text-[var(--pq-text-muted)]">
            {l(
              '内容较长，AI 提炼将自动分段处理；复制 Markdown 与加入笔记均保留完整文本。',
              'This selection is long. AI distillation will process it in chunks automatically; Copy Markdown and Add to Note keep the full text.',
            )}
          </p>
        ) : null}
        {expanded ? (
          <ol id={listId} className="max-h-40 space-y-1 overflow-y-auto border-y border-[var(--pq-border)] py-1">
            {selectedBlocks.map((block, index) => (
              <li key={block.blockId} className="flex items-center gap-2 px-2 text-xs text-[var(--pq-text-muted)]">
                <span className="min-w-0 flex-1 truncate">#{index + 1} · P{block.pageIndex + 1} · {blockTypeLabel(block.type, l)} {previews.get(block.blockId)}</span>
                <IconButton data-pq-selection-ignore="true" className="select-none shrink-0" size="sm" aria-label={l(`移除第 ${index + 1} 块`, `Remove block ${index + 1}`)} onClick={() => onRemove(block.blockId)}>
                  <X className="h-3.5 w-3.5" />
                </IconButton>
              </li>
            ))}
          </ol>
        ) : null}
        <div role="toolbar" aria-label={l('多选块动作', 'Block selection actions')} className="flex flex-wrap items-center gap-1">
          {onDistill ? <Button {...controlProps} size="sm" variant="primary" disabled={disabled} onClick={() => onDistill({ excerpt: payload.toSelectedExcerpt() })}>{l('AI 提炼为摘录卡', 'AI distill to excerpt card')}</Button> : null}
          {activeExcerptCardTitle && onDistill ? <Button {...controlProps} size="sm" title={activeExcerptCardTitle} disabled={disabled} onClick={() => onDistill({ excerpt: payload.toSelectedExcerpt(), appendToActiveCard: true })}>{l('追加到当前卡', 'Append to current card')}</Button> : null}
          {onAddToNote ? <Button {...controlProps} size="sm" variant="ghost" disabled={disabled} onClick={() => onAddToNote(payload.toSelectedExcerpt())}>{l('合并加入笔记', 'Merge into note')}</Button> : null}
          {onAddToQa ? <Button {...controlProps} size="sm" variant="ghost" disabled={disabled} onClick={() => onAddToQa(payload.toSelectedExcerpt())}>{l('加入问答', 'Add to QA')}</Button> : null}
          <Button {...controlProps} size="sm" variant="ghost" disabled={disabled} onClick={() => void copyMarkdown()}><Copy className="h-3.5 w-3.5" />{l('复制 Markdown', 'Copy Markdown')}</Button>
        </div>
      </div>
    </div>
  );
}
