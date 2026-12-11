import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, X } from 'lucide-react';
import { useLocaleText } from '../../i18n/uiLanguage';
import type { ClientAnchorRect, SelectedExcerpt } from '../../types/reader';
import { MarkdownPreview } from './assistantSidebarPrimitives';
import { buildExcerptPreview } from './selectionGuards';
import { AUTO_TRANSLATE_SELECTION_MAX_CHARS } from './documentReaderShared';

function clampSelectionPopoverPosition(value: number, min: number, max: number) {
  if (max < min) {
    return min;
  }

  return Math.min(max, Math.max(min, value));
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function formatExactCharCount(value: number): string {
  return value.toLocaleString();
}

function normalizeAnchorRect(rect: ClientAnchorRect | undefined): ClientAnchorRect | undefined {
  if (
    !rect ||
    !isFiniteNumber(rect.left) ||
    !isFiniteNumber(rect.top) ||
    !isFiniteNumber(rect.width) ||
    !isFiniteNumber(rect.height)
  ) {
    return undefined;
  }

  return rect;
}

const POPOVER_VIEWPORT_MARGIN = 16;
const POPOVER_ANCHOR_GAP = 12;
const FALLBACK_POPOVER_WIDTH = 360;
const FALLBACK_POPOVER_HEIGHT = 260;

function getRectOverlapArea(
  left: number,
  top: number,
  width: number,
  height: number,
  anchorRect: ClientAnchorRect,
) {
  const overlapWidth = Math.max(
    0,
    Math.min(left + width, anchorRect.left + anchorRect.width) - Math.max(left, anchorRect.left),
  );
  const overlapHeight = Math.max(
    0,
    Math.min(top + height, anchorRect.top + anchorRect.height) - Math.max(top, anchorRect.top),
  );

  return overlapWidth * overlapHeight;
}

function resolveAnchorRectPopoverPosition({
  anchorRect,
  panelWidth,
  panelHeight,
  viewportWidth,
  viewportHeight,
}: {
  anchorRect: ClientAnchorRect;
  panelWidth: number;
  panelHeight: number;
  viewportWidth: number;
  viewportHeight: number;
}) {
  const viewportMinLeft = POPOVER_VIEWPORT_MARGIN;
  const viewportMinTop = POPOVER_VIEWPORT_MARGIN;
  const viewportMaxLeft = viewportWidth - POPOVER_VIEWPORT_MARGIN - panelWidth;
  const viewportMaxTop = viewportHeight - POPOVER_VIEWPORT_MARGIN - panelHeight;
  const anchorCenterX = anchorRect.left + anchorRect.width / 2;
  const anchorCenterY = anchorRect.top + anchorRect.height / 2;
  const candidates = [
    {
      priority: 0,
      left: anchorRect.left + anchorRect.width + POPOVER_ANCHOR_GAP,
      top: anchorCenterY - panelHeight / 2,
    },
    {
      priority: 1,
      left: anchorRect.left - panelWidth - POPOVER_ANCHOR_GAP,
      top: anchorCenterY - panelHeight / 2,
    },
    {
      priority: 2,
      left: anchorCenterX - panelWidth / 2,
      top: anchorRect.top + anchorRect.height + POPOVER_ANCHOR_GAP,
    },
    {
      priority: 3,
      left: anchorCenterX - panelWidth / 2,
      top: anchorRect.top - panelHeight - POPOVER_ANCHOR_GAP,
    },
  ].map((candidate) => {
    const left = clampSelectionPopoverPosition(candidate.left, viewportMinLeft, viewportMaxLeft);
    const top = clampSelectionPopoverPosition(candidate.top, viewportMinTop, viewportMaxTop);

    return {
      ...candidate,
      left,
      top,
      overlapArea: getRectOverlapArea(left, top, panelWidth, panelHeight, anchorRect),
      clampDistance: Math.abs(left - candidate.left) + Math.abs(top - candidate.top),
    };
  });

  candidates.sort((left, right) => {
    if (left.overlapArea !== right.overlapArea) {
      return left.overlapArea - right.overlapArea;
    }

    if (left.clampDistance !== right.clampDistance) {
      return left.clampDistance - right.clampDistance;
    }

    return left.priority - right.priority;
  });

  return {
    left: candidates[0]?.left ?? viewportMinLeft,
    top: candidates[0]?.top ?? viewportMinTop,
  };
}

export interface SelectionQuickActionsProps {
  selectedExcerpt: SelectedExcerpt | null;
  selectedExcerptTranslation: string;
  selectedExcerptTranslating: boolean;
  selectedExcerptError: string;
  aiConfigured: boolean;
  autoTranslateSelection: boolean;
  onAppendSelectedExcerptToQa: () => void;
  onAskBlockInQa?: () => void;
  onAddSelectionToNote: () => void;
  onDistillSelectionToNote: () => void;
  onDistillSelectionAppendToCard: () => void;
  activeExcerptCardTitle: string | null;
  selectionDistilling: boolean;
  onTranslateSelectedExcerpt: () => void;
  onClearSelectedExcerpt: () => void;
}

export function SelectionQuickActions({
  selectedExcerpt,
  selectedExcerptTranslation,
  selectedExcerptTranslating,
  selectedExcerptError,
  aiConfigured,
  autoTranslateSelection,
  onAppendSelectedExcerptToQa,
  onAskBlockInQa,
  onAddSelectionToNote,
  onDistillSelectionToNote,
  onDistillSelectionAppendToCard,
  activeExcerptCardTitle,
  selectionDistilling,
  onTranslateSelectedExcerpt,
  onClearSelectedExcerpt,
}: SelectionQuickActionsProps) {
  const l = useLocaleText();
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [popoverSize, setPopoverSize] = useState({
    width: FALLBACK_POPOVER_WIDTH,
    height: FALLBACK_POPOVER_HEIGHT,
  });

  useEffect(() => {
    if (!selectedExcerpt) {
      return undefined;
    }

    const handleDocumentClick = (event: MouseEvent) => {
      if (Date.now() - selectedExcerpt.createdAt < 500) {
        return;
      }

      if ((event as MouseEvent & { paperQuayPdfBlockSelectClick?: boolean }).paperQuayPdfBlockSelectClick) {
        return;
      }

      const target = event.target;

      if (!(target instanceof Node)) {
        return;
      }

      if (popoverRef.current?.contains(target)) {
        return;
      }

      if (
        selectedExcerpt.origin === 'pdf-block' &&
        target instanceof Element &&
        target.closest('.paperquay-pdf-linked')
      ) {
        return;
      }

      if (window.getSelection()?.toString().trim()) {
        return;
      }

      onClearSelectedExcerpt();
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClearSelectedExcerpt();
      }
    };

    document.addEventListener('click', handleDocumentClick);
    document.addEventListener('keydown', handleKeyDown);

    return () => {
      document.removeEventListener('click', handleDocumentClick);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [onClearSelectedExcerpt, selectedExcerpt]);

  useLayoutEffect(() => {
    if (!selectedExcerpt || !popoverRef.current) {
      return undefined;
    }

    const updatePopoverSize = () => {
      const rect = popoverRef.current?.getBoundingClientRect();

      if (!rect) {
        return;
      }

      const nextWidth = Math.ceil(rect.width);
      const nextHeight = Math.ceil(rect.height);

      setPopoverSize((current) =>
        current.width === nextWidth && current.height === nextHeight
          ? current
          : {
              width: nextWidth,
              height: nextHeight,
            },
      );
    };

    updatePopoverSize();

    const resizeObserver = new ResizeObserver(updatePopoverSize);
    resizeObserver.observe(popoverRef.current);
    window.addEventListener('resize', updatePopoverSize);

    return () => {
      resizeObserver.disconnect();
      window.removeEventListener('resize', updatePopoverSize);
    };
  }, [
    selectedExcerpt,
    selectedExcerptError,
    selectedExcerptTranslation,
    selectedExcerptTranslating,
  ]);

  if (!selectedExcerpt) {
    return null;
  }

  const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1440;
  const viewportHeight = typeof window !== 'undefined' ? window.innerHeight : 900;
  const panelWidth = Math.min(popoverSize.width, viewportWidth - POPOVER_VIEWPORT_MARGIN * 2);
  const panelHeight = Math.min(popoverSize.height, viewportHeight - POPOVER_VIEWPORT_MARGIN * 2);
  const isPdfBlockExcerpt = selectedExcerpt.origin === 'pdf-block';
  const anchorClientRect = normalizeAnchorRect(selectedExcerpt.anchorClientRect);
  const fallbackAnchorClientX =
    anchorClientRect ? anchorClientRect.left + anchorClientRect.width / 2 : viewportWidth / 2;
  const fallbackAnchorClientY =
    anchorClientRect
      ? selectedExcerpt.placement === 'top'
        ? anchorClientRect.top
        : anchorClientRect.top + anchorClientRect.height
      : viewportHeight / 2;
  const anchorClientX = isFiniteNumber(selectedExcerpt.anchorClientX)
    ? selectedExcerpt.anchorClientX
    : fallbackAnchorClientX;
  const anchorClientY = isFiniteNumber(selectedExcerpt.anchorClientY)
    ? selectedExcerpt.anchorClientY
    : fallbackAnchorClientY;
  const anchorRectPosition =
    anchorClientRect
      ? resolveAnchorRectPopoverPosition({
          anchorRect: anchorClientRect,
          panelWidth,
          panelHeight,
          viewportWidth,
          viewportHeight,
        })
      : null;
  const availableBelow = viewportHeight - anchorClientY - POPOVER_VIEWPORT_MARGIN;
  const availableAbove = anchorClientY - POPOVER_VIEWPORT_MARGIN;
  const placeAbove =
    availableBelow < panelHeight + POPOVER_ANCHOR_GAP &&
    availableAbove > availableBelow;
  const fallbackLeft = clampSelectionPopoverPosition(
    anchorClientX - panelWidth / 2,
    POPOVER_VIEWPORT_MARGIN,
    viewportWidth - POPOVER_VIEWPORT_MARGIN - panelWidth,
  );
  const fallbackTop = clampSelectionPopoverPosition(
    placeAbove
      ? anchorClientY - panelHeight - POPOVER_ANCHOR_GAP
      : anchorClientY + POPOVER_ANCHOR_GAP,
    POPOVER_VIEWPORT_MARGIN,
    viewportHeight - POPOVER_VIEWPORT_MARGIN - panelHeight,
  );
  const left = anchorRectPosition?.left ?? fallbackLeft;
  const top = anchorRectPosition?.top ?? fallbackTop;
  const sourceLabel = isPdfBlockExcerpt
    ? l('PDF 段落', 'PDF Paragraph')
    : selectedExcerpt.source === 'pdf'
      ? l('PDF 划词', 'PDF Selection')
      : l('正文划词', 'Block Selection');
  const capturedCharCount = selectedExcerpt.text.length;
  const formattedCharCount = formatExactCharCount(capturedCharCount);
  const capturedBlockCount = selectedExcerpt.blockIds?.length ?? 0;
  const capturedScaleLabel = capturedBlockCount > 1
    ? l(
        `${capturedBlockCount} 块 · ${formattedCharCount} 字符`,
        `${capturedBlockCount} blocks · ${formattedCharCount} chars`,
      )
    : l(`${formattedCharCount} 字符`, `${formattedCharCount} chars`);
  const autoTranslationSkippedForLength =
    !isPdfBlockExcerpt &&
    autoTranslateSelection &&
    aiConfigured &&
    !selectedExcerptTranslation.trim() &&
    !selectedExcerptTranslating &&
    !selectedExcerptError &&
    capturedCharCount > AUTO_TRANSLATE_SELECTION_MAX_CHARS;
  const translationTitle = isPdfBlockExcerpt
    ? l('段落译文', 'Paragraph Translation')
    : l('划词翻译', 'Selection Translation');
  const translationLabel = selectedExcerptTranslating
    ? isPdfBlockExcerpt
      ? l('正在翻译当前段落...', 'Translating this paragraph...')
      : l('正在翻译选中文本...', 'Translating the selected text...')
    : selectedExcerptError
      ? selectedExcerptError
      : selectedExcerptTranslation.trim()
        ? selectedExcerptTranslation
        : autoTranslationSkippedForLength
          ? l(
              `选中内容较长（${formattedCharCount} 字符，超过自动翻译的 ${formatExactCharCount(AUTO_TRANSLATE_SELECTION_MAX_CHARS)} 字符上限），已跳过自动翻译；可点击“立即翻译”手动翻译，或直接提炼 / 加入笔记。`,
              `This selection is long (${formattedCharCount} chars, above the ${formatExactCharCount(AUTO_TRANSLATE_SELECTION_MAX_CHARS)}-char auto-translation limit), so automatic translation was skipped. Click “Translate Now”, or distill / add it to a note directly.`,
            )
          : isPdfBlockExcerpt
            ? aiConfigured
              ? l(
                  '当前段落还没有缓存译文。可以先运行全文翻译，或点击“立即翻译”单独翻译这段。',
                  'This paragraph has no cached translation yet. Run full translation first, or click “Translate Now” for this paragraph.',
                )
              : l(
                  '当前段落还没有缓存译文。请先运行全文翻译，或在设置中配置模型后单独翻译。',
                  'This paragraph has no cached translation yet. Run full translation first, or configure a model to translate it separately.',
                )
            : aiConfigured
              ? autoTranslateSelection
                ? l(
                    '已捕获划词内容，稍后会在这里显示译文。',
                    'The selected text has been captured. Its translation will appear here shortly.',
                  )
                : l(
                    '已捕获划词内容，点击“立即翻译”获取译文。',
                    'The selected text has been captured. Click “Translate Now” to get the translation.',
                  )
              : l(
                  'AI 服务尚未配置，请先在设置中完成模型配置。',
                  'AI service is not configured yet. Complete the model setup in Preferences first.',
                );

  const excerptPreview = buildExcerptPreview(selectedExcerpt.text);

  const popover = (
    <div
      className="pointer-events-none fixed z-[10000]"
      style={{
        left,
        top,
      }}
    >
      <div
        ref={popoverRef}
        className="pointer-events-auto w-[min(360px,calc(100vw-32px))] rounded-[20px] border border-[var(--pq-border)] bg-[var(--pq-bg-elevated)] p-3 shadow-[var(--pq-shadow-float)] backdrop-blur-xl"
        style={{
          maxHeight: `calc(100vh - ${POPOVER_VIEWPORT_MARGIN * 2}px)`,
          overflowY: 'auto',
        }}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <div className="inline-flex items-center rounded-full border border-[color-mix(in_srgb,var(--pq-accent)_28%,transparent)] bg-[var(--pq-accent-bg)] px-2.5 py-1 text-[11px] font-semibold uppercase tracking-[0.14em] text-[var(--pq-accent)]">
                {sourceLabel}
              </div>
              <span className="inline-flex items-center rounded-full border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-2 py-1 text-[11px] font-medium text-[var(--pq-text-muted)]">
                {capturedScaleLabel}
              </span>
            </div>
            <div className="mt-2 max-h-20 overflow-hidden text-sm font-medium leading-6 text-[var(--pq-text-muted)]">
              <MarkdownPreview
                content={excerptPreview.previewText}
                className="text-sm font-medium leading-6 text-[var(--pq-text-muted)] [&_.katex-display]:my-1 [&_p]:my-0 [&_p]:leading-6"
              />
            </div>
            {excerptPreview.truncated ? (
              <div className="mt-1 text-[11px] text-[var(--pq-text-faint)]">
                {l(
                  `预览已折叠剩余 ${excerptPreview.omittedChars.toLocaleString()} 字（复制/提炼/问答均保留完整选区）`,
                  `${excerptPreview.omittedChars.toLocaleString()} more chars folded in preview (full selection preserved)`,
                )}
              </div>
            ) : null}
          </div>
          <button
            type="button"
            onClick={onClearSelectedExcerpt}
            className="rounded-lg p-1.5 text-[var(--pq-text-faint)] transition-all duration-200 hover:bg-[var(--pq-surface-2)] hover:text-[var(--pq-text-muted)]"
            aria-label={l('关闭划词浮层', 'Close selection popover')}
          >
            <X className="h-4 w-4" strokeWidth={1.9} />
          </button>
        </div>

        {selectedExcerpt.incompleteCrossPageTextLayer ? (
          <div
            role="status"
            className="mt-3 flex items-start gap-2 rounded-xl border border-[color-mix(in_srgb,var(--pq-warning)_30%,transparent)] bg-[var(--pq-warning-bg)] px-3 py-2 text-xs leading-5 text-[var(--pq-warning)]"
          >
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              {l(
                '跨页 PDF 划选可能漏掉尚未渲染文本层的页面；建议在右侧使用「多选块」+ Shift 连选获取完整内容。',
                'Cross-page PDF selection may miss pages whose text layer is not rendered yet. Use Multi-Block Selection with Shift range in the right pane for complete content.',
              )}
            </span>
          </div>
        ) : null}

        <div className="mt-3 rounded-2xl border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2.5">
          <div className="mb-1 text-[11px] font-semibold uppercase tracking-[0.14em] text-[var(--pq-text-faint)]">
            {translationTitle}
          </div>
          <div className="max-h-52 overflow-auto text-sm leading-6 text-[var(--pq-text-muted)]">
            <MarkdownPreview
              content={translationLabel}
              className="text-sm leading-6 text-[var(--pq-text-muted)] [&_.katex-display]:my-1 [&_p]:my-0 [&_p]:leading-6"
            />
          </div>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onAppendSelectedExcerptToQa}
            className="pq-button-primary px-3 py-2 text-sm"
          >
            {l('加入问答', 'Add to QA')}
          </button>
          {isPdfBlockExcerpt && onAskBlockInQa ? (
            <button
              type="button"
              onClick={onAskBlockInQa}
              className="inline-flex items-center rounded-xl border border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)] px-3 py-2 text-sm font-medium text-[var(--pq-accent)] transition-all duration-200 hover:bg-[var(--pq-accent-bg-hover)]"
            >
              {l('向 AI 提问此图/表/公式', 'Ask AI about block')}
            </button>
          ) : null}
          <button
            type="button"
            onClick={onAddSelectionToNote}
            className="inline-flex items-center rounded-xl border border-[var(--pq-accent-border)] bg-[var(--pq-accent-bg)] px-3 py-2 text-sm font-medium text-[var(--pq-accent)] transition-all duration-200 hover:bg-[var(--pq-accent-bg-hover)]"
          >
            {l('加入笔记', 'Add to Note')}
          </button>
          {aiConfigured ? (
            <button
              type="button"
              onClick={onDistillSelectionToNote}
              disabled={selectionDistilling}
              className="inline-flex items-center rounded-xl border border-[color-mix(in_srgb,var(--pq-accent)_28%,transparent)] bg-[var(--pq-accent-bg)] px-3 py-2 text-sm font-medium text-[var(--pq-accent)] transition-all duration-200 hover:border-[color-mix(in_srgb,var(--pq-accent)_28%,transparent)] hover:bg-[var(--pq-accent-bg)] disabled:cursor-not-allowed disabled:opacity-60"
            >
              {selectionDistilling
                ? l('正在提炼…', 'Distilling…')
                : l('AI 提炼为摘录卡', 'AI Distill to Card')}
            </button>
          ) : null}
          {aiConfigured && activeExcerptCardTitle ? (
            <button
              type="button"
              onClick={onDistillSelectionAppendToCard}
              disabled={selectionDistilling}
              title={activeExcerptCardTitle}
              className="inline-flex items-center rounded-xl border border-[color-mix(in_srgb,var(--pq-accent)_28%,transparent)] bg-[var(--pq-surface-1)] px-3 py-2 text-sm font-medium text-[var(--pq-accent)] transition-all duration-200 hover:border-[color-mix(in_srgb,var(--pq-accent)_28%,transparent)] hover:bg-[var(--pq-accent-bg)] disabled:cursor-not-allowed disabled:opacity-60"
            >
              {l('追加到当前摘录卡', 'Append to Current Card')}
            </button>
          ) : null}
          <button
            type="button"
            onClick={onTranslateSelectedExcerpt}
            className="inline-flex items-center rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-3 py-2 text-sm font-medium text-[var(--pq-text-muted)] transition-all duration-200 hover:border-[var(--pq-border-strong)] hover:bg-[var(--pq-surface-2)]"
          >
            {selectedExcerptTranslation.trim()
              ? l('重新翻译', 'Translate Again')
              : l('立即翻译', 'Translate Now')}
          </button>
        </div>
      </div>
    </div>
  );

  return typeof document === 'undefined' ? null : createPortal(popover, document.body);
}
