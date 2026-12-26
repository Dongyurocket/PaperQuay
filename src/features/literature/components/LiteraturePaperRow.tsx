import clsx from 'clsx';
import { memo, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type DragEvent, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react';
import { Check, ChevronDown, GripVertical, Star } from 'lucide-react';
import { useAppLocale, useLocaleText } from '../../../i18n/uiLanguage';
import { Menu, type MenuEntry } from '../../../ui/menu';
import type { LiteraturePaper } from '../../../types/library';
import type { PdfReadingHeatmap } from '../../../types/reader';
import { paperAuthors, paperPdfPath } from '../literatureUi';
import { buildRagActionItems, type RagPaperAction } from '../ragActions';
import { resolvePaperTitleDisplay, type PaperTitleDisplayMode } from '../titleDisplay';
import LiteratureReadingHeatmapPreview from './LiteratureReadingHeatmapPreview';
import type { LiteraturePaperListStatus, LiteraturePaperRagStatus } from './LiteraturePaperList';

export interface LiteraturePaperRowProps {
  paper: LiteraturePaper;
  /** 全局位置（1 起）与已加载集合大小：虚拟窗口内也必须传全局值，不能传窗口内偏移。 */
  position: number;
  setSize: number;
  active: boolean;
  multiSelected: boolean;
  multiSelectActive: boolean;
  showReadingHeatmap: boolean;
  compact: boolean;
  manualSortingEnabled: boolean;
  status?: LiteraturePaperListStatus;
  heatmap: PdfReadingHeatmap | null;
  ragStatus: LiteraturePaperRagStatus;
  ragStatusUnavailable?: boolean;
  ragIndexing: boolean;
  /** 批量索引进行中：禁用单篇写操作，避免两条路径同时写索引。 */
  ragIndexRunning?: boolean;
  ragIndexAvailable: boolean;
  dropPlacement: 'before' | 'after' | null;
  sortDragging: boolean;
  categoryDragging: boolean;
  titleDisplayMode: PaperTitleDisplayMode;
  storageDir: string;
  suppressClick: boolean;
  onSelectPaper: (paperId: string, modifiers?: { ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean }) => void;
  onOpenPaper: (paper: LiteraturePaper) => void;
  onContextMenu: (event: MouseEvent<HTMLDivElement>, paper: LiteraturePaper) => void;
  onRagAction: (paper: LiteraturePaper, action: RagPaperAction) => void;
  onDragStart: (event: DragEvent<HTMLDivElement>, paper: LiteraturePaper) => void;
  onDragOver: (event: DragEvent<HTMLDivElement>, paper: LiteraturePaper) => void;
  onDragLeave: () => void;
  onDragEnd: () => void;
  onDrop: (event: DragEvent<HTMLDivElement>, paper: LiteraturePaper) => void;
  onCategoryPointerDown: (event: PointerEvent<HTMLDivElement>, paper: LiteraturePaper) => void;
  onCategoryPointerMove: (event: PointerEvent<HTMLDivElement>) => void;
  onCategoryPointerUp: (event: PointerEvent<HTMLDivElement>) => void;
  onCategoryPointerCancel: () => void;
  onSortPointerDown: (event: PointerEvent<HTMLElement>, paper: LiteraturePaper) => void;
  onSortPointerMove: (event: PointerEvent<HTMLElement>) => void;
  onSortPointerUp: (event: PointerEvent<HTMLElement>) => void;
  onSortPointerCancel: () => void;
  onMeasure: (paperId: string, element: HTMLDivElement) => void;
}

const MAX_VISIBLE_TAGS = 3;

function handleRowKeyDown(
  event: KeyboardEvent<HTMLDivElement>,
  paper: LiteraturePaper,
  onOpenPaper: (paper: LiteraturePaper) => void,
  onSelectPaper: LiteraturePaperRowProps['onSelectPaper'],
) {
  if (event.key === 'Enter') {
    onOpenPaper(paper);
    return;
  }

  if (event.key === ' ') {
    event.preventDefault();
    onSelectPaper(paper.id, {
      ctrlKey: event.ctrlKey || event.metaKey,
      metaKey: event.metaKey,
      shiftKey: event.shiftKey,
    });
  }
}

function StatusPill({
  label,
  title,
  dotClassName,
  pulse = false,
  tone = 'neutral',
}: {
  label: string;
  title?: string;
  dotClassName: string;
  pulse?: boolean;
  tone?: 'neutral' | 'danger';
}) {
  return (
    <span
      data-paper-pill
      title={title ?? label}
      className={clsx(
        'inline-flex h-5 items-center gap-1.5 rounded-full border px-2 text-[11px] font-medium leading-none',
        tone === 'danger'
          ? 'border-[color-mix(in_srgb,var(--pq-danger)_32%,transparent)] bg-[var(--pq-error-bg)] text-[var(--pq-text)]'
          : 'border-[var(--pq-border)] bg-transparent text-[var(--pq-text-muted)]',
      )}
    >
      <span
        aria-hidden="true"
        className={clsx('h-1.5 w-1.5 shrink-0 rounded-full', dotClassName, pulse && 'animate-pulse')}
      />
      <span>{label}</span>
    </span>
  );
}

function LiteraturePaperRowImpl({
  paper,
  position,
  setSize,
  active,
  multiSelected,
  multiSelectActive,
  showReadingHeatmap,
  compact,
  manualSortingEnabled,
  status,
  heatmap,
  ragStatus,
  ragStatusUnavailable = false,
  ragIndexing,
  ragIndexRunning = false,
  ragIndexAvailable,
  dropPlacement,
  sortDragging,
  categoryDragging,
  titleDisplayMode,
  storageDir,
  suppressClick,
  onSelectPaper,
  onOpenPaper,
  onContextMenu,
  onRagAction,
  onDragStart,
  onDragOver,
  onDragLeave,
  onDragEnd,
  onDrop,
  onCategoryPointerDown,
  onCategoryPointerMove,
  onCategoryPointerUp,
  onCategoryPointerCancel,
  onSortPointerDown,
  onSortPointerMove,
  onSortPointerUp,
  onSortPointerCancel,
  onMeasure,
}: LiteraturePaperRowProps) {
  const l = useLocaleText();
  const locale = useAppLocale();
  const [ragMenu, setRagMenu] = useState<{
    x: number;
    y: number;
    anchor: HTMLButtonElement;
    entries: MenuEntry[];
  } | null>(null);
  const rowRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLDivElement | null>(null);
  const titleId = useId();
  const metaId = useId();

  const reportMeasure = useCallback(() => {
    const element = rowRef.current;
    if (element && onMeasure) onMeasure(paper.id, element);
  }, [onMeasure, paper.id]);

  useLayoutEffect(() => {
    reportMeasure();
  }, [reportMeasure]);

  useEffect(() => {
    const element = rowRef.current;
    if (!element || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => reportMeasure());
    observer.observe(element);
    return () => observer.disconnect();
  }, [reportMeasure]);

  const titleDisplay = resolvePaperTitleDisplay(paper, titleDisplayMode);
  const pdfPath = paperPdfPath(paper, storageDir);
  const missingPdf = !pdfPath;
  const checkingMineru = Boolean(status?.checkingMineru);
  const mineruParsed = status?.mineruParsed ?? false;
  const overviewGenerated = status?.overviewGenerated ?? Boolean(paper.aiSummary?.trim());
  const authorsText = paperAuthors(paper, locale);
  const hasRealAuthors = paper.authors.length > 0;
  const publicationText = paper.publication?.trim() ?? '';
  const yearText = paper.year?.trim() ?? '';
  const importedDateText = new Date(paper.importedAt).toLocaleDateString(locale);
  const showLeadingSlot = multiSelectActive || manualSortingEnabled;
  const showDivider = position < setSize;

  const showRagChip = ragIndexAvailable || ragStatusUnavailable || ragStatus === 'excluded';
  const ragUnavailable = ragStatusUnavailable && ragStatus !== 'excluded';
  const ragActiveIndexing = ragIndexing && ragStatus !== 'excluded' && !ragUnavailable;
  const ragNeedsAttention = ragActiveIndexing || ragUnavailable || ragStatus === 'failed' || ragStatus === 'stale';
  const ragChipLabel = ragActiveIndexing
    ? l('RAG 索引中', 'RAG Indexing')
    : ragUnavailable
      ? l('RAG 不可用', 'RAG Unavailable')
      : ragStatus === 'excluded'
        ? l('已排除', 'Excluded')
        : ragStatus === 'ready'
          ? l('RAG 已索引', 'RAG Indexed')
          : ragStatus === 'stale'
            ? l('RAG 待更新', 'RAG Stale')
            : ragStatus === 'failed'
              ? l('RAG 失败', 'RAG Failed')
              : ragStatus === 'pending'
                ? l('RAG 待索引', 'RAG Pending')
                : l('RAG 未建', 'No RAG');
  const ragChipTitle = ragActiveIndexing
    ? l('正在建立 RAG 索引', 'Building RAG index')
    : ragUnavailable
      ? l('本地 RAG 索引库不可用，无法读取索引状态', 'Local RAG index store is unavailable; index status cannot be read')
      : ragStatus === 'failed'
        ? l('RAG 索引失败，点击重试或查看原因', 'RAG indexing failed; click to retry or view the reason')
        : ragStatus === 'stale'
          ? l('索引已过期，点击更新', 'Index is outdated; click to update')
          : ragStatus === 'excluded'
            ? l('该文献已移出本地知识库，点击管理', 'Excluded from local knowledge base; click to manage')
            : ragStatus === 'ready'
              ? l('RAG 已索引，点击管理', 'RAG indexed; click to manage')
              : ragStatus === 'pending'
                ? l('RAG 待索引，点击管理', 'RAG pending; click to manage')
                : l('RAG 未建立，点击管理或建立索引', 'RAG not built; click to manage or build index');
  const ragDotClass = ragActiveIndexing || (!ragUnavailable && ragStatus === 'ready')
    ? 'bg-[var(--pq-accent)]'
    : ragUnavailable || ragStatus === 'stale'
      ? 'bg-[var(--pq-warning)]'
      : ragStatus === 'failed'
        ? 'bg-[var(--pq-danger)]'
        : 'bg-[var(--pq-text-faint)]';
  const ragChipToneClass = ragActiveIndexing
    ? 'border-[var(--pq-accent-border)] bg-[var(--pq-accent-bg)] text-[var(--pq-accent)]'
    : ragUnavailable || ragStatus === 'stale'
      ? 'border-[color-mix(in_srgb,var(--pq-warning)_32%,transparent)] bg-[var(--pq-warning-bg)] text-[var(--pq-warning)]'
      : ragStatus === 'failed'
        ? 'border-[color-mix(in_srgb,var(--pq-danger)_34%,transparent)] bg-[var(--pq-error-bg)] text-[var(--pq-text)]'
        : ragStatus === 'ready' || ragStatus === 'pending'
          ? 'border-[var(--pq-border)] bg-[var(--pq-surface-2)] text-[var(--pq-text-muted)] hover:border-[var(--pq-accent-border)] hover:text-[var(--pq-text)]'
          : 'border-dashed border-[var(--pq-border-strong)] bg-transparent text-[var(--pq-text-faint)] hover:border-[var(--pq-accent-border)] hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text-muted)]';

  const openRagMenu = (anchor: HTMLButtonElement) => {
    const rect = anchor.getBoundingClientRect();
    setRagMenu({
      x: rect.left,
      y: rect.bottom + 4,
      anchor,
      entries: buildRagActionItems({
        status: ragStatus,
        ragIndexAvailable,
        mineruParsed,
        indexing: ragIndexing,
        busy: ragIndexRunning,
      }, l).map((item) => ({
        id: `rag-${item.id}`,
        label: item.label,
        disabled: item.disabled,
        hint: item.hint ?? (ragIndexRunning ? l('批量索引进行中', 'Batch indexing is running') : undefined),
        tone: item.action === 'clear-index' ? 'danger' as const : undefined,
        onSelect: () => {
          setRagMenu(null);
          onRagAction(paper, item.action);
        },
      })),
    });
  };

  const renderRagChip = () => (
    <button
      type="button"
      data-paper-rag-chip
      aria-haspopup="menu"
      aria-expanded={Boolean(ragMenu)}
      aria-label={l(`${ragChipLabel}（管理 RAG 索引）`, `${ragChipLabel} (manage RAG index)`)}
      title={ragChipTitle}
      onPointerDown={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.stopPropagation();
        }
      }}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        openRagMenu(event.currentTarget);
      }}
      className={clsx(
        'relative z-[2] inline-flex h-5 shrink-0 cursor-pointer items-center gap-1 rounded-[6px] border px-1.5 text-[11px] font-medium leading-none transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--pq-accent)]',
        ragChipToneClass,
      )}
    >
      <span
        aria-hidden="true"
        className={clsx('h-1.5 w-1.5 shrink-0 rounded-full', ragDotClass, ragActiveIndexing && 'animate-pulse')}
      />
      <span>{ragChipLabel}</span>
      <ChevronDown aria-hidden="true" className="h-3 w-3 shrink-0 opacity-65" strokeWidth={2} />
    </button>
  );

  const tierValue = paper.tier ?? null;
  const tierBadgeClass = tierValue === 'T1'
    ? 'border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)] text-[var(--pq-accent-strong)]'
    : tierValue === 'T2'
      ? 'border-[var(--pq-border-strong)] bg-[var(--pq-surface-2)] text-[var(--pq-text)]'
      : 'border-[var(--pq-border)] bg-[var(--pq-surface-2)] text-[var(--pq-text-muted)]';

  const hasStatusStrip = missingPdf || checkingMineru || mineruParsed || overviewGenerated || showRagChip;
  const visibleTags = paper.tags.slice(0, MAX_VISIBLE_TAGS);
  const overflowTags = paper.tags.slice(MAX_VISIBLE_TAGS);
  const hasTags = visibleTags.length > 0;
  const showFooterStrip = !compact && (hasStatusStrip || hasTags);
  const titleTooltip = titleDisplay.secondary
    ? `${titleDisplay.primary} — ${titleDisplay.secondary}`
    : titleDisplay.primary;

  return (
    <div
      ref={rowRef}
      role="listitem"
      aria-setsize={setSize}
      aria-posinset={position}
      data-paper-row-index={position - 1}
      data-paper-drop-id={paper.id}
      className={clsx(
        'pq-paper-row relative',
        showDivider && 'border-b border-[var(--pq-border)]',
      )}
    >
      {dropPlacement === 'before' ? (
        <div className="pointer-events-none absolute -top-px left-3 right-3 z-10 h-0.5 rounded-full bg-[var(--pq-accent)]" />
      ) : null}
      <div
        draggable={false}
        onPointerDown={(event) => onCategoryPointerDown(event, paper)}
        onPointerMove={onCategoryPointerMove}
        onPointerUp={onCategoryPointerUp}
        onPointerCancel={onCategoryPointerCancel}
        onDragStart={(event) => onDragStart(event, paper)}
        onDragOver={(event) => onDragOver(event, paper)}
        onDragLeave={onDragLeave}
        onDragEnd={onDragEnd}
        onDrop={(event) => onDrop(event, paper)}
        onContextMenu={(event) => onContextMenu(event, paper)}
        onClick={(event) => {
          if (suppressClick) return;
          if ((event.target as HTMLElement).closest('button,[role="checkbox"],[data-paper-sort-handle]')) return;
          triggerRef.current?.focus({ preventScroll: true });
          onSelectPaper(paper.id, {
            ctrlKey: event.ctrlKey,
            metaKey: event.metaKey,
            shiftKey: event.shiftKey,
          });
        }}
        onDoubleClick={() => onOpenPaper(paper)}
        className={clsx(
          'pq-paper-row-card group relative grid w-full items-start gap-x-3 text-left transition-colors',
          compact ? 'py-2' : 'py-2.5',
          showLeadingSlot ? 'pq-paper-row-card--leading pl-2.5 pr-4' : 'px-4',
          showReadingHeatmap && 'pq-paper-row-card--heatmap',
          manualSortingEnabled ? 'cursor-grab active:cursor-grabbing' : 'cursor-pointer',
          active
            ? 'bg-[var(--pq-accent-soft)]'
            : multiSelected
              ? 'bg-[color-mix(in_srgb,var(--pq-accent)_7%,transparent)]'
              : dropPlacement
                ? 'bg-[var(--pq-accent-soft)]'
                : 'hover:bg-[var(--pq-hover)]',
          sortDragging && 'opacity-55',
          categoryDragging && 'opacity-65',
        )}
      >
        {/* 同级拉伸主触发器：避免 role="button" 包裹复选框 / RAG 按钮触发 axe nested-interactive。 */}
        <div
          ref={triggerRef}
          role="button"
          tabIndex={0}
          data-paper-row-id={paper.id}
          aria-labelledby={titleDisplay.primary ? titleId : undefined}
          aria-label={titleDisplay.primary ? undefined : l('未命名文献', 'Untitled paper')}
          aria-describedby={metaId}
          aria-current={active ? 'true' : undefined}
          onKeyDown={(event) => handleRowKeyDown(event, paper, onOpenPaper, onSelectPaper)}
          className="pq-paper-row-trigger absolute inset-0 z-0"
        />

        {active ? (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-1.5 left-0 z-[2] w-[3px] rounded-r-full bg-[var(--pq-accent)]"
          />
        ) : null}

        {multiSelectActive ? (
          <button
            type="button"
            role="checkbox"
            aria-checked={multiSelected}
            aria-label={multiSelected ? l('取消选中该文献', 'Deselect this paper') : l('选中该文献', 'Select this paper')}
            title={multiSelected ? l('取消选中', 'Deselect') : l('选中', 'Select')}
            onPointerDown={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              onSelectPaper(paper.id, { ctrlKey: true });
            }}
            className="relative z-[2] flex h-5 w-6 cursor-pointer items-center justify-center rounded-[5px]"
          >
            <span
              className={clsx(
                'flex h-4 w-4 items-center justify-center rounded-[5px] border transition-colors',
                multiSelected
                  ? 'border-[var(--pq-accent)] bg-[var(--pq-accent)] text-[var(--pq-accent-button-text)]'
                  : 'border-[var(--pq-border-strong)] bg-[var(--pq-surface-1)] text-transparent group-hover:border-[var(--pq-accent-border-strong)]',
              )}
            >
              <Check className="h-3 w-3" strokeWidth={2.6} />
            </span>
          </button>
        ) : manualSortingEnabled ? (
          <span
            data-paper-sort-handle
            draggable={false}
            title={l('拖拽排序', 'Drag to reorder')}
            onDoubleClick={(event) => event.stopPropagation()}
            onPointerDown={(event) => onSortPointerDown(event, paper)}
            onPointerMove={onSortPointerMove}
            onPointerUp={onSortPointerUp}
            onPointerCancel={onSortPointerCancel}
            className="relative z-[2] flex h-5 w-6 cursor-grab items-center justify-center rounded-[var(--pq-radius-sm)] text-[var(--pq-text-faint)] opacity-35 transition hover:bg-[var(--pq-accent-soft)] hover:text-[var(--pq-accent)] group-hover:opacity-90 active:cursor-grabbing"
          >
            <GripVertical className="h-3.5 w-3.5" strokeWidth={1.8} />
          </span>
        ) : null}

        <span className="relative z-[1] min-w-0">
          {/* 第 1 层：主标题（唯一视觉锚点） */}
          <span className="flex min-w-0 items-center gap-1.5">
            {paper.isFavorite ? (
              <Star
                role="img"
                aria-label={l('已收藏', 'Favorited')}
                className="h-3.5 w-3.5 shrink-0 text-[var(--pq-warning)]"
                fill="currentColor"
                strokeWidth={1.8}
              />
            ) : null}
            {tierValue ? (
              <span
                data-paper-tier={tierValue}
                title={l(`文献分档：${tierValue}`, `Paper tier: ${tierValue}`)}
                className={clsx(
                  'inline-flex h-[18px] shrink-0 items-center rounded border px-1 text-[11px] font-semibold uppercase leading-none tracking-wide',
                  tierBadgeClass,
                )}
              >
                {tierValue}
              </span>
            ) : null}
            <span
              id={titleId}
              title={titleTooltip}
              className={clsx(
                'min-w-0 flex-1 truncate font-semibold leading-5 text-[var(--pq-text)]',
                compact ? 'text-[13px]' : 'text-sm',
              )}
            >
              {titleDisplay.primary}
            </span>
            {compact && (missingPdf || (showRagChip && (ragNeedsAttention || ragStatus === 'excluded' || (!ragUnavailable && ragStatus === 'ready'))) || mineruParsed || overviewGenerated) ? (
              <span className="pq-card-badges ml-2 flex shrink-0 items-center gap-2">
                {missingPdf ? (
                  <StatusPill
                    label={l('缺 PDF', 'No PDF')}
                    title={l('缺少 PDF 附件', 'Missing PDF attachment')}
                    dotClassName="bg-[var(--pq-danger)]"
                    tone="danger"
                  />
                ) : null}
                {showRagChip && (ragNeedsAttention || ragStatus === 'excluded') ? renderRagChip() : null}
                {mineruParsed ? (
                  <span
                    title={l('MinerU 已解析', 'MinerU parsed')}
                    className="inline-flex items-center gap-1 text-[11px] font-normal leading-5 text-[var(--pq-text-faint)]"
                  >
                    <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-[var(--pq-success)]" />
                    <span>{l('已解析', 'Parsed')}</span>
                  </span>
                ) : null}
                {showRagChip && !ragUnavailable && ragStatus === 'ready' ? (
                  <span
                    title={l('RAG 已索引', 'RAG indexed')}
                    className="inline-flex items-center gap-1 text-[11px] font-normal leading-5 text-[var(--pq-text-faint)]"
                  >
                    <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-[var(--pq-accent)]" />
                    <span>RAG</span>
                  </span>
                ) : null}
                {overviewGenerated ? (
                  <span
                    title={l('AI 概览已生成', 'AI overview ready')}
                    className="inline-flex items-center gap-1 text-[11px] font-normal leading-5 text-[var(--pq-text-faint)]"
                  >
                    <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-[var(--pq-info)]" />
                    <span>{l('概览', 'Overview')}</span>
                  </span>
                ) : null}
              </span>
            ) : null}
          </span>

          {titleDisplay.secondary && !compact ? (
            <span
              title={titleDisplay.secondary}
              className="mt-0.5 block truncate text-xs leading-[18px] text-[var(--pq-text-muted)]"
            >
              {titleDisplay.secondary}
            </span>
          ) : null}

          {/* 第 2 层：次级题录元信息（作者 · 出版物 · 窄屏内联年份） */}
          <span
            id={metaId}
            className={clsx(
              'flex min-w-0 items-center gap-1.5',
              compact ? 'mt-0.5 text-[11px] leading-4' : 'mt-1 text-xs leading-[18px]',
            )}
          >
            <span
              className={clsx(
                'min-w-0 truncate',
                hasRealAuthors ? 'text-[var(--pq-text-muted)]' : 'text-[var(--pq-text-faint)]',
              )}
            >
              {authorsText}
            </span>
            {publicationText ? (
              <>
                <span aria-hidden="true" className="shrink-0 text-[var(--pq-text-faint)]">·</span>
                <span
                  title={publicationText}
                  className="max-w-[42%] shrink-0 truncate text-[var(--pq-text-faint)]"
                >
                  {publicationText}
                </span>
              </>
            ) : null}
            {yearText ? (
              <span className="pq-card-year-inline shrink-0 items-center gap-1.5 tabular-nums text-[var(--pq-text-faint)]">
                <span aria-hidden="true">·</span>
                <span>{yearText}</span>
              </span>
            ) : null}
          </span>

          {/* 第 3 层：按 badge-chip-pill 语义分层的状态与分类单行（无内容时整行折叠） */}
          {showFooterStrip ? (
            <span className="pq-card-badges mt-2 flex flex-wrap items-center gap-1.5">
              {missingPdf ? (
                <StatusPill
                  label={l('缺少 PDF', 'Missing PDF')}
                  title={l('缺少 PDF 附件', 'Missing PDF attachment')}
                  dotClassName="bg-[var(--pq-danger)]"
                  tone="danger"
                />
              ) : null}
              {checkingMineru ? (
                <StatusPill
                  label={l('检测中', 'Checking')}
                  title={l('MinerU 检测中', 'Checking MinerU')}
                  dotClassName="bg-[var(--pq-text-faint)]"
                  pulse
                />
              ) : mineruParsed ? (
                <StatusPill
                  label={l('已解析', 'Parsed')}
                  title={l('MinerU 已解析', 'MinerU parsed')}
                  dotClassName="bg-[var(--pq-success)]"
                />
              ) : null}
              {overviewGenerated ? (
                <StatusPill
                  label={l('概览', 'Overview')}
                  title={l('AI 概览已生成', 'AI overview ready')}
                  dotClassName="bg-[var(--pq-info)]"
                />
              ) : null}
              {showRagChip ? renderRagChip() : null}
              {hasStatusStrip && hasTags ? (
                <span
                  aria-hidden="true"
                  className="mx-0.5 h-3 w-px shrink-0 bg-[var(--pq-border)]"
                />
              ) : null}
              {visibleTags.map((tag) => (
                <span
                  key={tag.id}
                  data-paper-tag
                  title={tag.name}
                  className="inline-flex min-h-[22px] max-w-[180px] items-center rounded border border-[var(--pq-border-subtle)] bg-[var(--pq-hover)] px-1.5 py-0.5 text-[11px] font-normal leading-normal text-[var(--pq-text-muted)]"
                >
                  <span className="truncate leading-normal">{tag.name}</span>
                </span>
              ))}
              {overflowTags.length > 0 ? (
                <span
                  data-paper-tag-overflow
                  title={overflowTags.map((tag) => tag.name).join(' · ')}
                  className="inline-flex min-h-[22px] items-center px-1 py-0.5 text-[11px] font-medium leading-normal tabular-nums text-[var(--pq-text-faint)]"
                >
                  +{overflowTags.length}
                </span>
              ) : null}
            </span>
          ) : null}
        </span>

        {showReadingHeatmap ? (
          <span
            className={clsx(
              'pq-card-heatmap relative z-[1] min-w-0',
              heatmap && heatmap.totalMs > 0 ? 'self-center' : 'self-start',
            )}
          >
            <LiteratureReadingHeatmapPreview heatmap={heatmap} compact={compact} />
          </span>
        ) : null}

        <span className="pq-card-trailing relative z-[1] min-w-0 text-right tabular-nums">
          <span
            title={yearText ? l(`出版年份：${yearText}`, `Year: ${yearText}`) : l('出版年份未知', 'Year unknown')}
            className={clsx(
              'pq-card-year block leading-5',
              yearText
                ? 'text-xs font-medium text-[var(--pq-text-muted)]'
                : 'text-[11px] font-normal text-[var(--pq-text-faint)]',
            )}
          >
            {yearText || 'n.d.'}
          </span>
          {!compact ? (
            <span
              title={l(`导入日期：${importedDateText}`, `Imported: ${importedDateText}`)}
              className="pq-card-date mt-0.5 block text-[11px] leading-[18px] text-[var(--pq-text-faint)]"
            >
              {importedDateText}
            </span>
          ) : null}
        </span>
      </div>
      {dropPlacement === 'after' ? (
        <div className="pointer-events-none absolute -bottom-px left-3 right-3 z-10 h-0.5 rounded-full bg-[var(--pq-accent)]" />
      ) : null}
      {ragMenu ? (
        <Menu
          x={ragMenu.x}
          y={ragMenu.y}
          entries={ragMenu.entries}
          onClose={() => {
            setRagMenu(null);
            ragMenu.anchor.focus();
          }}
          keyboardAnchor={ragMenu.anchor}
          width={220}
        />
      ) : null}
    </div>
  );
}

const LiteraturePaperRow = memo(LiteraturePaperRowImpl);
LiteraturePaperRow.displayName = 'LiteraturePaperRow';

export default LiteraturePaperRow;
