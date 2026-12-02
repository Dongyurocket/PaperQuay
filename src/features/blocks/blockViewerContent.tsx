import {
  Expand,
  ImageIcon,
  Languages,
  MessageSquare,
  Pencil,
  RefreshCw,
  Scan,
  Sparkles,
  Table2,
} from 'lucide-react';
import katex from 'katex';
import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import ReactMarkdown from 'react-markdown';
import rehypeKatex from 'rehype-katex';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import 'katex/dist/katex.min.css';

import { useLocaleText } from '../../i18n/uiLanguage';
import { loadMineruAssetDataUrl } from '../../services/assets';
import { renderListMarkdownContent } from '../../services/mineru';
import type {
  PdfSource,
  PositionedMineruBlock,
  RenderableMineruBlock,
  TranslationDisplayMode,
} from '../../types/reader';
import { isValidBBox } from '../../utils/bbox';
import { usePdfBlockCrop } from '../pdf/pdfBlockCrop';
import { cn } from '../../utils/cn';
import { Dialog } from '../../ui/dialog';
import {
  normalizeMarkdownMath,
  normalizeRawLatexExpression,
  remarkFixGluedLatex,
  remarkSuperscriptPlugin,
} from '../../utils/markdown';
import { sanitizeMineruTableHtml } from '../../utils/safeHtml';

function hasActiveTextSelection() {
  const selection = window.getSelection();

  return Boolean(selection && !selection.isCollapsed && selection.toString().trim());
}

function useMineruAssetDataUrl(
  assetPath?: string,
  assetCacheDir?: string,
  assetReference?: string,
) {
  const l = useLocaleText();
  const [dataUrl, setDataUrl] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!assetPath || !assetCacheDir || !assetReference) {
      setDataUrl('');
      setLoading(false);
      setError('');
      return;
    }

    let cancelled = false;

    setLoading(true);
    setError('');

    void loadMineruAssetDataUrl(assetCacheDir, assetReference)
      .then((nextDataUrl) => {
        if (cancelled) {
          return;
        }

        setDataUrl(nextDataUrl);
      })
      .catch((nextError) => {
        if (cancelled) {
          return;
        }

        setDataUrl('');
        setError(
          nextError instanceof Error
            ? nextError.message
            : l('加载资源失败', 'Failed to load asset'),
        );
      })
      .finally(() => {
        if (cancelled) {
          return;
        }

        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [assetPath, assetCacheDir, assetReference, l]);

  return {
    dataUrl,
    loading,
    error,
  };
}

function EquationContentComponent({
  latex,
  scale,
  block,
  pdfSource,
  onToggleCrop,
}: {
  latex: string;
  scale: number;
  block?: PositionedMineruBlock;
  pdfSource?: PdfSource;
  onToggleCrop?: () => void;
}) {
  const l = useLocaleText();
  const [showInlineCrop, setShowInlineCrop] = useState(false);
  const normalizedLatex = useMemo(() => {
    const mathFenceMatch = latex.trim().match(/^\$\$\s*([\s\S]*?)\s*\$\$$/);
    const rawLatex = mathFenceMatch?.[1] ?? latex;

    return normalizeRawLatexExpression(rawLatex);
  }, [latex]);

  const renderedEquation = useMemo(() => {
    try {
      return {
        html: katex.renderToString(normalizedLatex, {
          displayMode: true,
          throwOnError: true,
          strict: 'ignore',
          trust: false,
        }),
        error: '',
      };
    } catch (error) {
      return {
        html: '',
        error: error instanceof Error ? error.message : 'KaTeX render failed',
      };
    }
  }, [normalizedLatex]);

  if (!renderedEquation.html) {
    const hasValidBBox = block && isValidBBox(block.bbox) && pdfSource;

    return (
      <div className="my-1 overflow-x-auto rounded-xl border border-[color-mix(in_srgb,var(--pq-danger)_28%,transparent)] bg-[var(--pq-error-bg)] px-3.5 py-3 text-[var(--pq-danger)] ">
        <div className="mb-2 flex items-center justify-between">
          <span className="text-[11px] font-semibold uppercase tracking-[0.16em]">
            Formula parse failed
          </span>
          {hasValidBBox ? (
            <button
              type="button"
              onClick={() => {
                if (onToggleCrop) {
                  onToggleCrop();
                } else {
                  setShowInlineCrop((prev) => !prev);
                }
              }}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[color-mix(in_srgb,var(--pq-danger)_28%,transparent)] bg-[var(--pq-surface-1)] px-2.5 py-1 text-xs font-semibold text-[var(--pq-danger)] shadow-xs transition-colors hover:bg-[var(--pq-error-bg)]"
              title={l('使用 PDF.js 裁剪并展示该区域的原版矢量图', 'Crop and display the original vector region using PDF.js')}
            >
              <Scan className="h-3.5 w-3.5" />
              <span>{l('查看原 PDF 切片', 'View PDF Crop')}</span>
            </button>
          ) : null}
        </div>
        <pre className="whitespace-pre-wrap text-xs leading-relaxed">
          {normalizedLatex || latex}
        </pre>
        <div className="mt-2 text-xs opacity-80">{renderedEquation.error}</div>

        {showInlineCrop && hasValidBBox && block && pdfSource ? (
          <div className="mt-3">
            <BlockPdfCropViewer
              source={pdfSource}
              block={block}
              scale={scale}
              onClose={() => setShowInlineCrop(false)}
            />
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div
      className="my-1 overflow-x-auto overflow-y-hidden rounded-xl bg-[var(--pq-surface-2)] px-3 py-2 text-[var(--pq-text)] [&_.katex-display]:my-0 [&_.katex]:text-[var(--pq-text)]"
      style={{ fontSize: `${15 * scale}px` }}
      dangerouslySetInnerHTML={{ __html: renderedEquation.html }}
    />
  );
}

const EquationContent = memo(EquationContentComponent);

function MarkdownContentComponent({
  markdown,
  scale,
}: {
  markdown: string;
  scale: number;
}) {
  const normalizedMarkdown = useMemo(() => normalizeMarkdownMath(markdown), [markdown]);
  const bodyStyle = {
    fontSize: `${15 * scale}px`,
    lineHeight: `${31 * scale}px`,
  };

  return (
    <ReactMarkdown
      className="prose prose-slate max-w-none prose-headings:tracking-tight prose-a:text-[var(--pq-accent)] prose-strong:text-[var(--pq-text)] dark:prose-invert dark:prose-strong:text-[var(--pq-text)] [&_.katex]:text-[var(--pq-text)] dark:[&_.katex]:text-[var(--pq-text)] [&_.katex-display]:my-4 [&_.katex-display]:overflow-x-auto [&_.katex-display]:overflow-y-hidden [&_.katex-display]:py-2"
      remarkPlugins={[[remarkGfm, { singleTilde: false }], remarkMath, remarkFixGluedLatex, remarkSuperscriptPlugin]}
      rehypePlugins={[[rehypeKatex, { strict: 'ignore', throwOnError: false }]]}
      components={{
        sup: ({ children }) => (
          <sup className="align-super text-[0.72em] font-medium leading-none text-[var(--pq-text)] dark:text-[var(--pq-text)]">
            {children}
          </sup>
        ),
        sub: ({ children }) => (
          <sub className="align-sub text-[0.72em] font-medium leading-none text-[var(--pq-text)] dark:text-[var(--pq-text)]">
            {children}
          </sub>
        ),
        p: ({ children }) => (
          <p
            className="my-0 text-[var(--pq-text-muted)] dark:text-[var(--pq-text-muted)] [&_.katex-display]:my-4 [&_.katex-display]:overflow-x-auto [&_.katex-display]:overflow-y-hidden"
            style={bodyStyle}
          >
            {children}
          </p>
        ),
        ul: ({ children }) => (
          <ul
            className="my-0 list-disc space-y-2 pl-6 text-[var(--pq-text-muted)] dark:text-[var(--pq-text-muted)]"
            style={bodyStyle}
          >
            {children}
          </ul>
        ),
        ol: ({ children }) => (
          <ol
            className="my-0 list-decimal space-y-2 pl-6 text-[var(--pq-text-muted)] dark:text-[var(--pq-text-muted)]"
            style={bodyStyle}
          >
            {children}
          </ol>
        ),
        li: ({ children }) => (
          <li className="text-[var(--pq-text-muted)]" style={bodyStyle}>
            {children}
          </li>
        ),
        h1: ({ children }) => (
          <h1
            className="my-0 font-semibold text-[var(--pq-text)] dark:text-[var(--pq-text)]"
            style={{
              fontSize: `${30 * scale}px`,
              lineHeight: `${40 * scale}px`,
            }}
          >
            {children}
          </h1>
        ),
        h2: ({ children }) => (
          <h2
            className="my-0 font-semibold text-[var(--pq-text)] dark:text-[var(--pq-text)]"
            style={{
              fontSize: `${25 * scale}px`,
              lineHeight: `${36 * scale}px`,
            }}
          >
            {children}
          </h2>
        ),
        blockquote: ({ children }) => (
          <blockquote
            className="my-0 border-l-2 border-[var(--pq-border)] pl-4 italic text-[var(--pq-text-muted)] dark:border-[var(--pq-border)] dark:text-[var(--pq-text-muted)]"
            style={bodyStyle}
          >
            {children}
          </blockquote>
        ),
      }}
    >
      {normalizedMarkdown}
    </ReactMarkdown>
  );
}

const MarkdownContent = memo(MarkdownContentComponent);

function AssetFigure({
  assetPath,
  assetCacheDir,
  assetReference,
  label,
  emptyText,
  emptyIcon,
  scale,
}: {
  assetPath?: string;
  assetCacheDir?: string;
  assetReference?: string;
  label: string;
  emptyText: string;
  emptyIcon: ReactNode;
  scale: number;
}) {
  const l = useLocaleText();
  const figureRef = useRef<HTMLDivElement | null>(null);
  const [shouldLoadAsset, setShouldLoadAsset] = useState(false);
  const { dataUrl, loading, error } = useMineruAssetDataUrl(
    shouldLoadAsset ? assetPath : undefined,
    shouldLoadAsset ? assetCacheDir : undefined,
    shouldLoadAsset ? assetReference : undefined,
  );
  const [previewOpen, setPreviewOpen] = useState(false);

  useEffect(() => {
    setShouldLoadAsset(false);

    if (!assetPath) {
      return undefined;
    }

    const element = figureRef.current;

    if (!element || !('IntersectionObserver' in window)) {
      setShouldLoadAsset(true);
      return undefined;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) {
          return;
        }

        setShouldLoadAsset(true);
        observer.disconnect();
      },
      {
        rootMargin: '900px 0px',
      },
    );

    observer.observe(element);

    return () => observer.disconnect();
  }, [assetPath]);

  return (
    <>
      <div
        ref={figureRef}
        className="overflow-hidden rounded-[22px] border border-[var(--pq-border)] bg-[var(--pq-surface-1)] shadow-[0_12px_32px_rgba(15,23,42,0.05)]"
      >
        {dataUrl ? (
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              setPreviewOpen(true);
            }}
            className="group relative block w-full overflow-hidden bg-[var(--pq-surface-2)]"
          >
            <img src={dataUrl} alt={label} className="max-h-[420px] w-full object-contain" />
            <span className="pointer-events-none absolute right-3 top-3 inline-flex items-center rounded-full bg-[var(--pq-overlay-strong)] px-2.5 py-1 text-xs text-[var(--pq-accent-button-text)] opacity-0 transition-opacity duration-200 group-hover:opacity-100">
              <Expand className="mr-1.5 h-3.5 w-3.5" strokeWidth={1.9} />
              {l('放大', 'Zoom')}
            </span>
          </button>
        ) : (
          <div
            className="flex flex-col items-center justify-center gap-3 bg-[var(--pq-surface-2)] px-4 text-[var(--pq-text-muted)]"
            style={{ minHeight: `${180 * scale}px` }}
          >
            <span className="inline-flex h-14 w-14 items-center justify-center rounded-full bg-[var(--pq-surface-2)] text-[var(--pq-text-faint)] shadow-sm">
              {emptyIcon}
            </span>
            <div className="text-sm">
              {loading ? l('正在加载资源…', 'Loading asset...') : emptyText}
            </div>
            {error ? (
              <div className="max-w-[320px] text-center text-xs text-[var(--pq-danger)]">{error}</div>
            ) : null}
          </div>
        )}
      </div>

      {previewOpen && dataUrl ? (
        <Dialog
          open
          onClose={() => setPreviewOpen(false)}
          overlay="strong"
          size="xl"
          className="!max-w-[min(1200px,calc(100vw-48px))] max-h-full"
        >
          <div className="flex max-h-full flex-col overflow-hidden">
            <div className="flex items-center justify-between border-b border-[var(--pq-border)] px-5 py-3">
              <div className="truncate text-sm font-medium text-[var(--pq-text-muted)]">{label}</div>
              <button
                type="button"
                onClick={() => setPreviewOpen(false)}
                className="rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-3 py-1.5 text-sm text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-surface-2)]"
              >
                {l('关闭', 'Close')}
              </button>
            </div>
            <div className="max-h-[calc(100vh-140px)] overflow-auto bg-[var(--pq-surface-2)] p-4">
              <img src={dataUrl} alt={label} className="mx-auto h-auto max-w-full object-contain" />
            </div>
          </div>
        </Dialog>
      ) : null}
    </>
  );
}

function TableContentComponent({
  assetPath,
  assetCacheDir,
  assetReference,
  captionText,
  tableHtml,
  fallbackMarkdown,
  translatedText,
  showTranslatedOnly,
  showBilingual,
  scale,
}: {
  assetPath?: string;
  assetCacheDir?: string;
  assetReference?: string;
  captionText?: string;
  tableHtml?: string;
  fallbackMarkdown: string;
  translatedText?: string;
  showTranslatedOnly: boolean;
  showBilingual: boolean;
  scale: number;
}) {
  const l = useLocaleText();
  const sanitizedTableHtml = useMemo(
    () => (tableHtml ? sanitizeMineruTableHtml(tableHtml) : ''),
    [tableHtml],
  );

  return (
    <div className="space-y-4">
      <AssetFigure
        assetPath={assetPath}
        assetCacheDir={assetCacheDir}
        assetReference={assetReference}
        label={captionText || l('表格截图', 'Table Snapshot')}
        emptyText={l('没有找到对应的表格截图', 'No matching table snapshot was found')}
        emptyIcon={<Table2 className="h-7 w-7" strokeWidth={1.8} />}
        scale={scale}
      />

      {showTranslatedOnly ? (
        <MarkdownContent markdown={translatedText || fallbackMarkdown} scale={scale} />
      ) : (
        <>
          {captionText ? (
            <div
              className="font-medium leading-6 text-[var(--pq-text-muted)]"
              style={{
                fontSize: `${14 * scale}px`,
                lineHeight: `${24 * scale}px`,
              }}
            >
              {captionText}
            </div>
          ) : null}

          {sanitizedTableHtml ? (
            <div className="overflow-auto rounded-[20px] border border-[var(--pq-border)] bg-[var(--pq-surface-1)] shadow-[var(--pq-shadow-soft)]">
              <div
                className="mineru-table min-w-max p-4"
                style={{ fontSize: `${14 * scale}px` }}
                dangerouslySetInnerHTML={{ __html: sanitizedTableHtml }}
              />
            </div>
          ) : (
            <MarkdownContent markdown={fallbackMarkdown} scale={scale} />
          )}

          {showBilingual && translatedText ? (
            <div className="rounded-[18px] border border-[color-mix(in_srgb,var(--pq-accent)_28%,transparent)] bg-[var(--pq-accent-bg)] px-4 py-3 ">
              <div className="mb-2 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.18em] text-[var(--pq-accent)]">
                <Languages className="h-3.5 w-3.5" strokeWidth={1.9} />
                {l('译文', 'Translation')}
              </div>
              <MarkdownContent markdown={translatedText} scale={scale} />
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

const TableContent = memo(TableContentComponent);

function ImageContentComponent({
  assetPath,
  assetCacheDir,
  assetReference,
  captionText,
  fallbackMarkdown,
  translatedText,
  showTranslatedOnly,
  showBilingual,
  scale,
}: {
  assetPath?: string;
  assetCacheDir?: string;
  assetReference?: string;
  captionText?: string;
  fallbackMarkdown: string;
  translatedText?: string;
  showTranslatedOnly: boolean;
  showBilingual: boolean;
  scale: number;
}) {
  const l = useLocaleText();

  return (
    <div className="space-y-4">
      <AssetFigure
        assetPath={assetPath}
        assetCacheDir={assetCacheDir}
        assetReference={assetReference}
        label={captionText || l('图片截图', 'Image Snapshot')}
        emptyText={l('没有找到对应的图片资源', 'No matching image asset was found')}
        emptyIcon={<ImageIcon className="h-7 w-7" strokeWidth={1.8} />}
        scale={scale}
      />

      <MarkdownContent
        markdown={showTranslatedOnly ? translatedText || fallbackMarkdown : fallbackMarkdown}
        scale={scale}
      />

      {showBilingual && translatedText ? (
        <div className="rounded-[18px] border border-[color-mix(in_srgb,var(--pq-accent)_28%,transparent)] bg-[var(--pq-accent-bg)] px-4 py-3 ">
          <div className="mb-2 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.18em] text-[var(--pq-accent)]">
            <Languages className="h-3.5 w-3.5" strokeWidth={1.9} />
            {l('译文', 'Translation')}
          </div>
          <MarkdownContent markdown={translatedText} scale={scale} />
        </div>
      ) : null}
    </div>
  );
}

const ImageContent = memo(ImageContentComponent);

function BlockPdfCropViewer({
  source,
  block,
  onClose,
}: {
  source: PdfSource;
  block: PositionedMineruBlock;
  scale: number;
  onClose?: () => void;
}) {
  const l = useLocaleText();
  const { dataUrl, loading, error } = usePdfBlockCrop(source, block, true);
  const [previewOpen, setPreviewOpen] = useState(false);

  return (
    <div className="my-2 rounded-2xl border border-[color-mix(in_srgb,var(--pq-accent)_40%,transparent)] bg-[var(--pq-surface-1)] p-3.5 shadow-sm">
      <div className="mb-2.5 flex items-center justify-between text-xs text-[var(--pq-text-muted)] dark:text-[var(--pq-text-muted)]">
        <div className="flex items-center gap-1.5 font-medium text-[var(--pq-accent)] ">
          <Scan className="h-4 w-4" />
          <span>{l('原版 PDF 切片', 'Original PDF Crop')}</span>
          <span className="text-[11px] text-[var(--pq-text-faint)]">
            {l(`(第 ${block.pageIndex + 1} 页)`, `(Page ${block.pageIndex + 1})`)}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          {dataUrl ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setPreviewOpen(true);
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-2 py-1 text-[11px] font-medium text-[var(--pq-text-muted)] shadow-xs transition hover:bg-[var(--pq-surface-2)] hover:text-[var(--pq-text)]"
              title={l('放大预览原版切片', 'Enlarge Preview')}
            >
              <Expand className="h-3.5 w-3.5" />
              <span>{l('放大', 'Enlarge')}</span>
            </button>
          ) : null}
          {onClose ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onClose();
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-[color-mix(in_srgb,var(--pq-accent)_28%,transparent)] bg-[var(--pq-accent-bg)] px-2 py-1 text-[11px] font-medium text-[var(--pq-accent)] transition hover:bg-[var(--pq-accent-bg)] "
            >
              <span>{l('返回排版', 'Show Parsed')}</span>
            </button>
          ) : null}
        </div>
      </div>

      {loading ? (
        <div className="flex h-32 items-center justify-center rounded-xl bg-[var(--pq-surface-2)]">
          <div className="flex items-center gap-2 text-xs text-[var(--pq-text-muted)] dark:text-[var(--pq-text-muted)]">
            <RefreshCw className="h-4 w-4 animate-spin text-[var(--pq-accent)]" />
            <span>{l('正在从原版 PDF 提取矢量切片…', 'Cropping vector slice from original PDF...')}</span>
          </div>
        </div>
      ) : error || !dataUrl ? (
        <div className="rounded-xl border border-[color-mix(in_srgb,var(--pq-danger)_28%,transparent)] bg-[var(--pq-error-bg)] px-3 py-2 text-xs text-[var(--pq-danger)] ">
          {error || l('未能截取切片图像', 'Failed to crop PDF region')}
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-1)] p-2.5 shadow-inner">
          <img
            src={dataUrl}
            alt={l(`第 ${block.pageIndex + 1} 页原版切片`, `Page ${block.pageIndex + 1} original crop`)}
            className="max-h-[560px] w-auto max-w-full cursor-zoom-in rounded object-contain"
            onClick={(e) => {
              e.stopPropagation();
              setPreviewOpen(true);
            }}
          />
        </div>
      )}

      {previewOpen && dataUrl ? (
        <Dialog
          open
          onClose={() => setPreviewOpen(false)}
          overlay="strong"
          size="xl"
          className="!max-w-[min(1200px,calc(100vw-48px))] max-h-full"
        >
          <div className="flex max-h-full flex-col overflow-hidden">
            <div className="flex items-center justify-between border-b border-[var(--pq-border)] px-5 py-3">
              <div className="truncate text-sm font-medium text-[var(--pq-text-muted)]">
                {l(`第 ${block.pageIndex + 1} 页 · 块 ${block.blockIndex + 1} 原版切片`, `Page ${block.pageIndex + 1} · Block ${block.blockIndex + 1} Original Crop`)}
              </div>
              <button
                type="button"
                onClick={() => setPreviewOpen(false)}
                className="rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-3 py-1.5 text-sm text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-surface-2)]"
              >
                {l('关闭', 'Close')}
              </button>
            </div>
            <div className="max-h-[calc(100vh-140px)] overflow-auto bg-[var(--pq-surface-2)] p-4">
              <img
                src={dataUrl}
                alt={l(`第 ${block.pageIndex + 1} 页原版切片`, `Page ${block.pageIndex + 1} original crop`)}
                className="mx-auto h-auto max-w-full object-contain"
              />
            </div>
          </div>
        </Dialog>
      ) : null}
    </div>
  );
}

interface BlockItemProps {
  renderable: RenderableMineruBlock;
  active: boolean;
  hovered: boolean;
  flashing: boolean;
  scale: number;
  showBlockMeta: boolean;
  compactMode: boolean;
  translatedText?: string;
  translationDisplayMode: TranslationDisplayMode;
  customOverrideMarkdown?: string;
  pdfSource?: PdfSource;
  showPdfCrop?: boolean;
  onTogglePdfCrop?: () => void;
  onOpenReparse?: (block: PositionedMineruBlock, mode: 'manual' | 'ai') => void;
  onAskBlockInQa?: (block: PositionedMineruBlock) => void;
  onClick: (block: PositionedMineruBlock) => void;
  onContextMenu?: (block: PositionedMineruBlock, event: ReactMouseEvent<HTMLDivElement>) => void;
  registerRef: (blockId: string, element: HTMLDivElement | null) => void;
}

function BlockItemComponent({
  renderable,
  active,
  hovered,
  flashing,
  scale,
  showBlockMeta,
  compactMode,
  translatedText,
  translationDisplayMode,
  customOverrideMarkdown,
  pdfSource,
  showPdfCrop = false,
  onTogglePdfCrop,
  onOpenReparse,
  onAskBlockInQa,
  onClick,
  onContextMenu,
  registerRef,
}: BlockItemProps) {
  const l = useLocaleText();
  const { block, markdown, mathText, plainText, tableHtml, captionText, assetPath, assetCacheDir, assetReference } = renderable;
  const pointerStartRef = useRef<{ x: number; y: number } | null>(null);
  const clickTimerRef = useRef<number | null>(null);
  const hasTranslation = Boolean(translatedText?.trim());
  const showTranslatedOnly = hasTranslation && translationDisplayMode === 'translated';
  const showBilingual = hasTranslation && translationDisplayMode === 'bilingual';
  const baseMarkdown = customOverrideMarkdown || markdown;
  const effectiveMarkdown = showTranslatedOnly ? translatedText || baseMarkdown : baseMarkdown;
  const effectivePlainText = showTranslatedOnly ? translatedText || plainText : plainText;
  const displayMarkdown = useMemo(
    () =>
      block.type === 'list'
        ? renderListMarkdownContent(effectiveMarkdown || effectivePlainText || baseMarkdown)
        : effectiveMarkdown,
    [block.type, effectiveMarkdown, effectivePlainText, baseMarkdown],
  );
  const displayTranslatedMarkdown = useMemo(
    () =>
      block.type === 'list' && translatedText
        ? renderListMarkdownContent(translatedText)
        : translatedText,
    [block.type, translatedText],
  );

  useEffect(
    () => () => {
      if (clickTimerRef.current !== null) {
        window.clearTimeout(clickTimerRef.current);
      }
    },
    [],
  );

  const handleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    const pointerStart = pointerStartRef.current;
    pointerStartRef.current = null;

    if (pointerStart) {
      const movement = Math.hypot(event.clientX - pointerStart.x, event.clientY - pointerStart.y);

      if (movement > 4) {
        return;
      }
    }

    if (hasActiveTextSelection()) {
      return;
    }

    if (clickTimerRef.current !== null) {
      window.clearTimeout(clickTimerRef.current);
    }

    clickTimerRef.current = window.setTimeout(() => {
      clickTimerRef.current = null;

      if (hasActiveTextSelection()) {
        return;
      }

      onClick(block);
    }, 48);
  };

  const metaScale = Math.min(scale, 1.1);

  return (
    <div
      ref={(element) => registerRef(block.blockId, element)}
      data-block-id={block.blockId}
      onPointerDown={(event) => {
        pointerStartRef.current = {
          x: event.clientX,
          y: event.clientY,
        };
      }}
      onClick={handleClick}
      onContextMenu={(event) => onContextMenu?.(block, event)}
      className={cn(
        'group relative cursor-text select-text rounded-[18px] border border-transparent transition-all duration-200',
        compactMode ? 'px-3 py-2' : 'px-5 py-3',
        active &&
          'bg-[var(--pq-surface-1)] shadow-[var(--pq-shadow-float)]',
        hovered && !active && 'bg-[var(--pq-surface-2)]',
        flashing && 'ring-2 ring-[color-mix(in_srgb,var(--pq-accent)_40%,transparent)]',
      )}
    >
      <div
        className={cn(
          'absolute bottom-2 left-0 top-2 w-1 rounded-full bg-transparent transition-all duration-200',
          active && 'bg-[var(--pq-accent)]',
          hovered && !active && 'bg-[var(--pq-surface-3)]',
        )}
      />

      {((active && showBlockMeta) || ((active || hovered || showPdfCrop) && ((pdfSource && isValidBBox(block.bbox)) || Boolean(onOpenReparse) || Boolean(onAskBlockInQa && ['image', 'table', 'equation'].includes(block.type))))) ? (
        <div
          className="mb-3 flex items-center justify-between text-[var(--pq-accent)]"
          style={{
            fontSize: `${11 * metaScale}px`,
            lineHeight: `${16 * metaScale}px`,
          }}
        >
          <div className="flex items-center gap-2">
            <span className="font-semibold uppercase tracking-[0.18em]">{block.type}</span>
            <span>
              {l(
                `第 ${block.pageIndex + 1} 页 · 块 ${block.blockIndex + 1}`,
                `Page ${block.pageIndex + 1} · Block ${block.blockIndex + 1}`,
              )}
            </span>
            {customOverrideMarkdown ? (
              <span className="inline-flex items-center gap-0.5 rounded-full bg-[var(--pq-success-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--pq-success)] ">
                <Pencil className="h-2.5 w-2.5" />
                {l('已编辑', 'Edited')}
              </span>
            ) : null}
          </div>
          <div className="flex items-center gap-1.5">
            {onAskBlockInQa && ['image', 'table', 'equation'].includes(block.type) ? (
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  onAskBlockInQa(block);
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-[color-mix(in_srgb,var(--pq-accent)_40%,transparent)] bg-[var(--pq-accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--pq-accent)] shadow-xs transition-all hover:bg-[var(--pq-accent-bg-hover)]"
                title={l('向 AI 提问此图/表/公式（自动裁剪并附带块内容）', 'Ask AI about this figure/table/equation')}
              >
                <MessageSquare className="h-3 w-3" />
                <span>
                  {block.type === 'image'
                    ? l('问 AI 此图', 'Ask AI: Fig')
                    : block.type === 'table'
                      ? l('问 AI 此表', 'Ask AI: Table')
                      : l('问 AI 此式', 'Ask AI: Eq')}
                </span>
              </button>
            ) : null}
            {onOpenReparse ? (
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  onOpenReparse(block, 'manual');
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-2 py-0.5 text-[11px] font-medium text-[var(--pq-text-muted)] shadow-xs transition-all hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]"
                title={l('手动编辑或删除此块的识别结果', 'Edit or delete this recognized block')}
              >
                <Pencil className="h-3 w-3" />
                <span>{l('编辑', 'Edit')}</span>
              </button>
            ) : null}
            {onOpenReparse ? (
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  onOpenReparse(block, 'ai');
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-[color-mix(in_srgb,var(--pq-accent)_40%,transparent)] bg-[var(--pq-accent-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--pq-accent)] shadow-xs transition-all hover:bg-[var(--pq-accent-bg)] "
                title={l('使用 AI 大模型重新识别和修复此区块', 'Re-parse and format this block with AI')}
              >
                <Sparkles className="h-3 w-3 text-[var(--pq-accent)] " />
                <span>{l('AI 重析', 'AI Re-parse')}</span>
              </button>
            ) : null}
            {pdfSource && isValidBBox(block.bbox) ? (
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  onTogglePdfCrop?.();
                }}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-lg px-2.5 py-0.5 text-[11px] font-medium transition-all',
                  showPdfCrop
                    ? 'bg-[var(--pq-accent-button-bg)] text-[var(--pq-accent-button-text)] shadow-sm hover:bg-[var(--pq-accent-button-bg-hover)]'
                    : 'border border-[var(--pq-border)] bg-[var(--pq-surface-1)] text-[var(--pq-text-muted)] shadow-xs hover:border-[color-mix(in_srgb,var(--pq-accent)_28%,transparent)] hover:bg-[var(--pq-accent-bg)] hover:text-[var(--pq-accent)]',
                )}
                title={
                  showPdfCrop
                    ? l('返回识别排版文本', 'Switch to parsed text')
                    : l('切换为原 PDF 切片', 'View original PDF crop')
                }
              >
                <Scan className="h-3.5 w-3.5" strokeWidth={2} />
                <span>{showPdfCrop ? l('显示排版', 'Show Parsed') : l('原 PDF 切片', 'PDF Crop')}</span>
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {showPdfCrop && pdfSource && isValidBBox(block.bbox) ? (
        <BlockPdfCropViewer
          source={pdfSource}
          block={block}
          scale={scale}
          onClose={onTogglePdfCrop}
        />
      ) : customOverrideMarkdown ? (
        <>
          <MarkdownContent markdown={effectiveMarkdown} scale={scale} />
          {showBilingual && translatedText ? (
            <div className="mt-4 rounded-[18px] border border-[color-mix(in_srgb,var(--pq-accent)_28%,transparent)] bg-[var(--pq-accent-bg)] px-4 py-3 dark:border-white/10 dark:bg-[var(--pq-surface-1)]">
              <div className="mb-2 flex items-center gap-2 text-[11px] font-semibold text-[var(--pq-accent)]">
                <Languages className="h-3.5 w-3.5" />{l('译文（基于原始识别）', 'Translation (original OCR)')}
              </div>
              <MarkdownContent markdown={translatedText} scale={scale} />
            </div>
          ) : null}
        </>
      ) : (
        <>
          {block.type === 'title' ? (
            <div className={cn('first:mt-0', compactMode ? 'mt-2' : 'mt-4')}>
              <MarkdownContent
                markdown={
                  effectiveMarkdown ||
                  `## ${effectivePlainText || l('未命名标题', 'Untitled Heading')}`
                }
                scale={scale}
              />
            </div>
          ) : null}

          {block.type === 'image' ? (
            <ImageContent
              assetPath={assetPath}
              assetCacheDir={assetCacheDir}
              assetReference={assetReference}
              captionText={captionText}
              fallbackMarkdown={markdown}
              translatedText={translatedText}
              showTranslatedOnly={showTranslatedOnly}
              showBilingual={showBilingual}
              scale={scale}
            />
          ) : null}

          {block.type === 'table' ? (
            <TableContent
              assetPath={assetPath}
              assetCacheDir={assetCacheDir}
              assetReference={assetReference}
              captionText={captionText}
              tableHtml={tableHtml}
              fallbackMarkdown={markdown}
              translatedText={translatedText}
              showTranslatedOnly={showTranslatedOnly}
              showBilingual={showBilingual}
              scale={scale}
            />
          ) : null}

          {!['title', 'image', 'table'].includes(block.type) ? (
            <>
              {block.type === 'equation' ? (
                <EquationContent
                  latex={mathText || markdown}
                  scale={scale}
                  block={block}
                  pdfSource={pdfSource}
                  onToggleCrop={onTogglePdfCrop}
                />
              ) : (
                <MarkdownContent markdown={displayMarkdown} scale={scale} />
              )}

              {showBilingual && translatedText && block.type !== 'equation' ? (
                <div className="mt-4 rounded-[18px] border border-[color-mix(in_srgb,var(--pq-accent)_28%,transparent)] bg-[var(--pq-accent-bg)] px-4 py-3">
                  <div className="mb-2 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.18em] text-[var(--pq-accent)]">
                    <Languages className="h-3.5 w-3.5" strokeWidth={1.9} />
                    {l('译文', 'Translation')}
                  </div>
                  <MarkdownContent markdown={displayTranslatedMarkdown || ''} scale={scale} />
                </div>
              ) : null}
            </>
          ) : null}
        </>
      )}
    </div>
  );
}

function areBlockItemPropsEqual(previous: BlockItemProps, next: BlockItemProps) {
  return (
    previous.renderable === next.renderable &&
    previous.customOverrideMarkdown === next.customOverrideMarkdown &&
    previous.active === next.active &&
    previous.hovered === next.hovered &&
    previous.flashing === next.flashing &&
    previous.scale === next.scale &&
    previous.showBlockMeta === next.showBlockMeta &&
    previous.compactMode === next.compactMode &&
    previous.translatedText === next.translatedText &&
    previous.translationDisplayMode === next.translationDisplayMode &&
    previous.pdfSource === next.pdfSource &&
    previous.showPdfCrop === next.showPdfCrop &&
    previous.onOpenReparse === next.onOpenReparse &&
    previous.onAskBlockInQa === next.onAskBlockInQa &&
    previous.onClick === next.onClick &&
    previous.registerRef === next.registerRef
  );
}

export const BlockItem = memo(BlockItemComponent, areBlockItemPropsEqual);
