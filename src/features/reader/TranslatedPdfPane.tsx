import { pdfOptionValue, type ReaderPdfOption } from './documentReaderPdfOptions';
import { zoomValue } from './readerPdfViewState';
import { Button, IconButton } from '../../ui/button';
import { Menu } from '../../ui/menu';
import { useAttachmentZoom } from './hooks/useAttachmentZoom';
import { useCallback, useMemo, useState } from 'react';
import { BookCopy, FilePlus2, Link2, Maximize2, Minus, MoreHorizontal, Plus, Sparkles, Unlink2 } from 'lucide-react';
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
  /** 译版 PDF 本地路径；为空时渲染附加引导空状态 */
  translatedPdfPath: string;
  fileName?: string;
  variantLabel?: string;
  scrollPosition?: PdfScrollPosition;
  onScrollPositionChange?: (position: PdfScrollPosition) => void;
  translatedPdfVariants?: Array<Omit<ReaderPdfOption, 'title'> & { title?: string }>;
  onTranslatedPdfVariantChange?: (value: string) => void;
  /** 来自原版 PDF 栏的页码同步信号 */
  pageSyncSignal?: { context: string; page: number; pageOffsetRatio?: number; token: number } | null;
  syncEnabled: boolean;
  onSyncEnabledChange: (enabled: boolean) => void;
  /** 本栏页码变化（用于反向同步到原版栏） */
  onPageChange?: (page: number, pageOffsetRatio?: number) => void;
  /** 来自原版栏的同步信号已实际应用 */
  onPageSyncApplied?: (page: number, token: number) => void;
  onDocumentErrorChange?: (error: string) => void;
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
 * 译版 PDF 对照栏：以精简模式复用 PdfViewer 渲染 RetainPDF 翻译的 PDF，
 * 用户开启同步后，通过 pageSyncSignal / onPageChange 与左侧原版栏双向联动。
 */
export default function TranslatedPdfPane({
  workspaceKey = '',
  attachmentId,
  translatedPdfPath,
  fileName = '',
  variantLabel,
  scrollPosition,
  onScrollPositionChange,
  translatedPdfVariants = [],
  onTranslatedPdfVariantChange,
  pageSyncSignal = null,
  syncEnabled,
  onSyncEnabledChange,
  onPageChange,
  onPageSyncApplied,
  onDocumentErrorChange,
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
  const [reportedZoom, setZoomLabel] = useState('');
  const zoom = zoomValue(reportedZoom) ?? 'page-width';
  const zoomLabel = zoom === 'page-width' ? l('适合宽度', 'Fit width')
    : zoom === 'page-fit' ? l('适合页面', 'Fit page') : zoom;
  const [menu, setMenu] = useState<HTMLButtonElement | null>(null);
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
  const handlePageChange = useCallback((page: number, pageOffsetRatio?: number) => {
    setPageSnapshot({ workspaceKey, path: translatedPdfPath, page });
    if (pageOffsetRatio !== undefined) {
      onPageChange?.(page, pageOffsetRatio);
    } else {
      onPageChange?.(page);
    }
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
            {l('尚未附加译版 PDF', 'No translated PDF attached')}
          </div>
          <p className="mt-1.5 text-xs leading-5 text-[var(--pq-text-muted)] dark:text-[var(--pq-text-muted)]">
            {l(
              '附加译版 PDF 后即可逐页对照。两份文件页码一致时可开启滚动同步。',
              'Attach a translated PDF to compare pages. Enable scroll sync when the page numbers match.',
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          {onGenerateTranslatedPdf ? (
            <Button
              onClick={onGenerateTranslatedPdf}
            >
              <Sparkles className="h-4 w-4" strokeWidth={1.9} />
              {l('用 RetainPDF 生成', 'Generate with RetainPDF')}
            </Button>
          ) : null}
          {onAttachTranslatedPdf ? (
            <Button variant="primary"
              onClick={onAttachTranslatedPdf}
              disabled={attaching}
            >
              <FilePlus2 className="h-4 w-4" strokeWidth={1.9} />
              {attaching
                ? l('正在附加…', 'Attaching…')
                : l('附加译版 PDF', 'Attach Translated PDF')}
            </Button>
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
              {variantLabel || l('译版 PDF', 'Translated PDF')}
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
          {translatedPdfVariants.length > 1 && (
            <select value={pdfOptionValue({ attachmentId, path: translatedPdfPath })} onChange={event => onTranslatedPdfVariantChange?.(event.target.value)}
              aria-label={l('选择译版 PDF', 'Select translated PDF')}
              className="pq-input h-[var(--pq-control-md)] max-w-28 px-1.5 text-[11px] [@container_translatedheader_(max-width:439px)]:hidden">
              {translatedPdfVariants.map(variant => <option key={pdfOptionValue(variant)} value={pdfOptionValue(variant)}>{[variant.label, variant.title].filter(Boolean).join(' · ')}</option>)}
            </select>
          )}
          <IconButton onClick={handleZoomOut} aria-label={l('缩小', 'Zoom out')}><Minus className="h-4 w-4" /></IconButton>
          <span data-testid="translated-pdf-zoom-label" className="text-xs">{zoomLabel}</span>
          <IconButton onClick={handleZoomIn} aria-label={l('放大', 'Zoom in')}><Plus className="h-4 w-4" /></IconButton>
          <IconButton onClick={handleFitPage} aria-label={l('适合页面', 'Fit page')}
            className="[@container_translatedheader_(max-width:439px)]:hidden"><Maximize2 className="h-4 w-4" /></IconButton>
          <Button aria-pressed={syncEnabled} onClick={() => onSyncEnabledChange(!syncEnabled)}
            className="aria-pressed:text-[var(--pq-accent)] [@container_translatedheader_(max-width:439px)]:hidden">
            {syncEnabled ? <Link2 className="h-4 w-4" /> : <Unlink2 className="h-4 w-4" />}
            {l('滚动同步', 'Sync scroll')}
          </Button>
          <IconButton aria-label={l('更多译版工具', 'More translated PDF tools')} aria-haspopup="menu" aria-expanded={!!menu}
            className="[@container_translatedheader_(min-width:440px)]:hidden" onClick={event => setMenu(event.currentTarget)}>
            <MoreHorizontal className="h-4 w-4" />
          </IconButton>
          {menu && <Menu x={menu.getBoundingClientRect().right - 224} y={menu.getBoundingClientRect().bottom}
            keyboardAnchor={menu} onClose={() => setMenu(null)} entries={[
              { id: 'sync', label: l('滚动同步', 'Sync scroll'), checked: syncEnabled, onSelect: () => onSyncEnabledChange(!syncEnabled) },
              { id: 'fit', label: l('适合页面', 'Fit page'), onSelect: handleFitPage },
              ...(translatedPdfVariants.length > 1 ? translatedPdfVariants.map(variant => ({
                id: pdfOptionValue(variant), label: [variant.label, variant.title].filter(Boolean).join(' · '),
                checked: pdfOptionValue({ attachmentId, path: translatedPdfPath }) === pdfOptionValue(variant),
                onSelect: () => onTranslatedPdfVariantChange?.(pdfOptionValue(variant)),
              })) : []),
            ]} />}
        </div>
      </div> : null}

      <div ref={setPane} className="min-h-0 flex-1">
        <PdfViewer
          pane="compare-translated"
          onPageCountChange={handlePageCountChange}
          onDocumentErrorChange={onDocumentErrorChange}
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
