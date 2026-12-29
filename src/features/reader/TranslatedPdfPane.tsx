import { useAttachmentZoom } from './hooks/useAttachmentZoom';
import { useCallback, useMemo, useState } from 'react';
import { BookCopy, FilePlus2, Link2, Maximize2, Minus, Plus, Sparkles, Unlink2 } from 'lucide-react';
import PdfViewer from '../pdf/PdfViewer';
import { useLocaleText } from '../../i18n/uiLanguage';
import { resolveTranslatedPanePageState } from './readerPdfPathSync.ts';
import type {
  PaperAnnotation,
  PdfScrollPosition,
  PdfSource,
  PositionedMineruBlock,
} from '../../types/reader';

interface TranslatedPdfPaneProps {
  /** 当前论文工作区标识：同文献译版改名时保持阅读页码不复位 */
  workspaceKey?: string;
  attachmentId?: string;
  /** 翻译版 PDF 本地路径；为空时渲染附加引导空状态 */
  translatedPdfPath: string;
  fileName?: string;
  scrollPosition?: PdfScrollPosition;
  onScrollPositionChange?: (position: PdfScrollPosition) => void;
  translatedPdfVariants?: Array<{ path: string; label: string }>;
  onTranslatedPdfVariantChange?: (path: string) => void;
  /** 来自原版 PDF 栏的页码同步信号 */
  pageSyncSignal?: { context: string; page: number; token: number } | null;
  syncEnabled: boolean;
  onSyncEnabledChange: (enabled: boolean) => void;
  /** 本栏页码变化（用于反向同步到原版栏） */
  onPageChange?: (page: number) => void;
  /** 来自原版栏的同步信号已实际应用 */
  onPageSyncApplied?: (page: number, token: number) => void;
  onGenerateTranslatedPdf?: () => void;
  onAttachTranslatedPdf?: () => void;
  attaching?: boolean;
  active: boolean;
  smoothScroll: boolean;
  softPageShadow: boolean;
  hideToolbar?: boolean;
}

const noop = () => {};
const EMPTY_BLOCKS: PositionedMineruBlock[] = [];
const EMPTY_ANNOTATIONS: PaperAnnotation[] = [];

/**
 * 翻译版 PDF 对照栏：以精简模式复用 PdfViewer 渲染 retainpdf 翻译的 PDF，
 * 用户开启同步后，通过 pageSyncSignal / onPageChange 与左侧原版栏双向联动。
 */
export default function TranslatedPdfPane({
  workspaceKey = '',
  attachmentId,
  translatedPdfPath,
  fileName = '',
  scrollPosition,
  onScrollPositionChange,
  translatedPdfVariants = [],
  onTranslatedPdfVariantChange,
  pageSyncSignal = null,
  syncEnabled,
  onSyncEnabledChange,
  onPageChange,
  onPageSyncApplied,
  onGenerateTranslatedPdf,
  onAttachTranslatedPdf,
  attaching = false,
  active,
  smoothScroll,
  softPageShadow,
  hideToolbar = false,
}: TranslatedPdfPaneProps) {
  const l = useLocaleText();
  const source = useMemo<PdfSource>(
    () => translatedPdfPath ? { kind: 'local-path', path: translatedPdfPath } : null,
    [translatedPdfPath],
  );
  const [pageCountSnapshot, setPageCountSnapshot] = useState({ workspaceKey: '', path: '', count: 0 });
  const [pageSnapshot, setPageSnapshot] = useState({ workspaceKey: '', path: '', page: 1 });
  const [zoomLabel, setZoomLabel] = useState(() => l('适合宽度', 'Fit width'));
  const { controller: zoomControllerRef, setPane, onZoomLabelChange } = useAttachmentZoom(workspaceKey, attachmentId, setZoomLabel);
  const pageCount = resolveTranslatedPanePageState({
    workspaceKey,
    translatedPdfPath,
    snapshotWorkspaceKey: pageCountSnapshot.workspaceKey,
    snapshotPath: pageCountSnapshot.path,
    snapshotValue: pageCountSnapshot.count,
    fallback: 0,
  });
  const currentPage = resolveTranslatedPanePageState({
    workspaceKey,
    translatedPdfPath,
    snapshotWorkspaceKey: pageSnapshot.workspaceKey,
    snapshotPath: pageSnapshot.path,
    snapshotValue: pageSnapshot.page,
    fallback: 1,
  });
  const handlePageCountChange = useCallback((count: number) => {
    setPageCountSnapshot({ workspaceKey, path: translatedPdfPath, count });
  }, [translatedPdfPath, workspaceKey]);
  const handlePageChange = useCallback((page: number) => {
    setPageSnapshot({ workspaceKey, path: translatedPdfPath, page });
    onPageChange?.(page);
  }, [onPageChange, translatedPdfPath, workspaceKey]);
  const handleZoomOut = useCallback(() => {
    zoomControllerRef.current?.zoomOut();
  }, [zoomControllerRef]);
  const handleZoomIn = useCallback(() => {
    zoomControllerRef.current?.zoomIn();
  }, [zoomControllerRef]);
  const handleFitPage = useCallback(() => {
    zoomControllerRef.current?.setZoomPreset('page-fit');
  }, [zoomControllerRef]);

  if (!translatedPdfPath) {
    return (
      <div className="flex h-full min-h-0 flex-col items-center justify-center gap-4 p-8 text-center">
        <BookCopy className="h-10 w-10 text-[var(--pq-text-faint)]" strokeWidth={1.6} />
        <div className="max-w-sm">
          <div className="text-sm font-semibold text-[var(--pq-text-muted)] dark:text-[var(--pq-text)]">
            {l('尚未附加翻译版 PDF', 'No translated PDF attached')}
          </div>
          <p className="mt-1.5 text-xs leading-5 text-[var(--pq-text-muted)] dark:text-[var(--pq-text-muted)]">
            {l(
              '附加由 retainpdf 翻译的 PDF 后，可与原版 PDF 逐页对照阅读。翻译版页码需与原版一一对应。',
              'Attach a retainpdf-translated PDF to read it side by side with the original. Page numbers must match the original.',
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          {onGenerateTranslatedPdf ? (
            <button
              type="button"
              onClick={onGenerateTranslatedPdf}
              className="pq-button h-9 px-4 text-sm"
            >
              <Sparkles className="h-4 w-4" strokeWidth={1.9} />
              {l('用 RetainPDF 生成', 'Generate with RetainPDF')}
            </button>
          ) : null}
          {onAttachTranslatedPdf ? (
            <button
              type="button"
              onClick={onAttachTranslatedPdf}
              disabled={attaching}
              className="pq-button-primary h-9 px-4 text-sm"
            >
              <FilePlus2 className="h-4 w-4" strokeWidth={1.9} />
              {attaching
                ? l('正在附加…', 'Attaching…')
                : l('附加翻译版 PDF', 'Attach Translated PDF')}
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      {!hideToolbar ? <div className="pq-toolbar pq-translated-pane-header flex h-9 shrink-0 items-center justify-between gap-2 overflow-hidden px-3">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
          <BookCopy className="h-3.5 w-3.5 shrink-0 text-[var(--pq-success)]" strokeWidth={1.9} />
          <div className="flex min-w-0 items-center gap-1.5 overflow-hidden">
            <span className="pq-translated-pane-title min-w-0 truncate text-[11px] font-semibold text-[var(--pq-text-muted)]">
              {l('翻译版 PDF', 'Translated PDF')}
            </span>
            {fileName ? (
              <span
                className="pq-translated-pane-filename min-w-0 truncate text-[11px] text-[var(--pq-text-faint)]"
                title={fileName}
              >
                {fileName}
              </span>
            ) : null}
          </div>
          {pageCount > 0 ? (
            <span
              data-testid="translated-pdf-page-indicator"
              className="shrink-0 whitespace-nowrap text-[11px] text-[var(--pq-text-muted)]"
            >
              {l(`第 ${Math.min(currentPage, pageCount)}/${pageCount} 页`, `Page ${Math.min(currentPage, pageCount)}/${pageCount}`)}
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {translatedPdfVariants.length > 1 ? (
            <select
              value={translatedPdfPath}
              onChange={(event) => onTranslatedPdfVariantChange?.(event.target.value)}
              aria-label={l('选择翻译版 PDF', 'Select translated PDF')}
              className="h-6 max-w-28 min-w-0 rounded-md border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-1.5 text-[11px] text-[var(--pq-text-muted)] focus-visible:border-[var(--pq-accent-border)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pq-accent)] focus-visible:ring-offset-1"
            >
              {translatedPdfVariants.map((variant) => <option key={variant.path} value={variant.path}>{variant.label}</option>)}
            </select>
          ) : null}
          <div className="inline-flex h-6 items-center rounded-md border border-[var(--pq-border)] bg-[var(--pq-surface-2)] text-[11px] text-[var(--pq-text-muted)]" aria-label={l('翻译版 PDF 缩放', 'Translated PDF zoom')}>
            <button
              type="button"
              onClick={handleZoomOut}
              className="inline-flex h-6 w-6 items-center justify-center rounded-l-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--pq-accent)]"
              aria-label={l('缩小', 'Zoom out')}
            >
              <Minus className="h-3 w-3" />
            </button>
            <span data-testid="translated-pdf-zoom-label" className="min-w-9 px-1 text-center whitespace-nowrap">{zoomLabel}</span>
            <button
              type="button"
              onClick={handleZoomIn}
              className="inline-flex h-6 w-6 items-center justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--pq-accent)]"
              aria-label={l('放大', 'Zoom in')}
            >
              <Plus className="h-3 w-3" />
            </button>
            <button
              type="button"
              onClick={handleFitPage}
              className="inline-flex h-6 w-6 items-center justify-center rounded-r-md border-l border-[var(--pq-border)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--pq-accent)]"
              aria-label={l('适合页面', 'Fit page')}
            >
              <Maximize2 className="h-3 w-3" />
            </button>
          </div>
          <button
          type="button"
          onClick={() => onSyncEnabledChange(!syncEnabled)}
          className={
            syncEnabled
              ? 'inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-[color-mix(in_srgb,var(--pq-success)_40%,transparent)] bg-[var(--pq-success-bg)] px-2 text-[11px] font-medium text-[var(--pq-success)] transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pq-accent)] focus-visible:ring-offset-1'
              : 'inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-2 text-[11px] font-medium text-[var(--pq-text-muted)] transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pq-accent)] focus-visible:ring-offset-1'
          }
          title={
            syncEnabled
              ? l('滚动同步已开启，点击关闭', 'Scroll sync on. Click to turn off')
              : l('滚动同步已关闭，点击开启', 'Scroll sync off. Click to turn on')
          }
        >
          {syncEnabled ? (
            <Link2 className="h-3 w-3" strokeWidth={2} />
          ) : (
            <Unlink2 className="h-3 w-3" strokeWidth={2} />
          )}
          {l('滚动同步', 'Sync scroll')}
          </button>
        </div>
      </div> : null}

      <div ref={setPane} className="min-h-0 flex-1">
        <PdfViewer
          pane="compare-translated"
          onPageCountChange={handlePageCountChange}
          zoomControllerRef={zoomControllerRef}
          onZoomLabelChange={onZoomLabelChange}
          source={source}
          scrollPosition={scrollPosition}
          onScrollPositionChange={onScrollPositionChange}
          pdfData={null}
          pageSyncSignal={syncEnabled ? pageSyncSignal : null}
          onPageSyncApplied={onPageSyncApplied}
          currentPdfName={fileName}
          hideToolbar
          blocks={EMPTY_BLOCKS}
          annotations={EMPTY_ANNOTATIONS}
          activeBlockId={null}
          hoveredBlockId={null}
          activeHighlight={null}
          smoothScroll={smoothScroll}
          active={active}
          enableReadingHeatmap={false}
          softPageShadow={softPageShadow}
          onBlockHover={noop}
          onBlockSelect={noop}
          onPageChange={handlePageChange}
        />
      </div>
    </div>
  );
}
