import { askAboutBlockLabel, blockTypeLabel } from './blockTypeLabel';
import {
  AlertTriangle,
  Check,
  Columns2,
  Copy,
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
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type DragEvent as ReactDragEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import ReactMarkdown from 'react-markdown';
import rehypeKatex from 'rehype-katex';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import 'katex/dist/katex.min.css';

import { useLocaleText } from '../../i18n/uiLanguage';
import * as mineruAssets from '../../services/assets';
import {
  getHoveredBlockId,
  setHoveredBlock,
  useIsTabBlockHovered,
} from '../../stores/useReaderHoverStore';
import { writeFigureDragPayload, type NoteFigure } from '../notes/editor/figureDrag';
import { renderListMarkdownContent, stripMathDelimitersForPlainText } from '../../services/mineru';
import type {
  PdfSource,
  PositionedMineruBlock,
  ReaderFontFamily,
  RenderableMineruBlock,
  TranslationDisplayMode,
} from '../../types/reader';
import { isValidBBox } from '../../utils/bbox';
import { usePdfBlockCrop } from '../pdf/pdfBlockCrop';
import { cn } from '../../utils/cn';
import { Dialog } from '../../ui/dialog';
import { IconButton } from '../../ui/button';
import {
  RESIZE_END_EVENT,
  isPaneResizeActive,
} from '../../ui/paneResizeSession';
import {
  createRehypeKatexOptions,
  remarkPreprocessKatex,
  renderAcademicKatex,
} from '../../utils/katexConfig';
import {
  normalizeMarkdownMath,
  normalizeRawLatexExpression,
  remarkFixGluedLatex,
  remarkSuperscriptPlugin,
} from '../../utils/markdown';
import { hasActiveTextSelection } from '../../utils/domSelection';
import { sanitizeAndRenderMineruTableHtml } from '../../utils/safeHtml';
import {
  formatTranslatedTableContentAsMarkdown,
  parseTranslatedTablePayload,
} from '../../utils/tableTranslation';

interface BlockContentResizeTask {
  isPending: () => boolean;
  clearPending: () => void;
  read: () => unknown;
  write: (measured: unknown) => void;
}

class BlockContentResizeCoordinator {
  private readonly tasks = new Set<BlockContentResizeTask>();
  private attachedWindow: Window | null = null;
  private frame1 = 0;
  private frame2 = 0;
  private deferringPostResize = false;

  private readonly handleResizeEnd = () => {
    const win = this.attachedWindow ?? (typeof window !== 'undefined' ? window : null);
    if (!win) return;
    this.cancelFrames(win);
    this.deferringPostResize = true;
    // Frame 1 lets the committed split CSS ratio settle; Frame 2 runs batched read-then-write
    // across all equations and KaTeX tags without N× listeners or interleaved layout thrash.
    this.frame1 = win.requestAnimationFrame(() => {
      this.frame1 = 0;
      this.frame2 = win.requestAnimationFrame(() => {
        this.frame2 = 0;
        this.deferringPostResize = false;
        if (isPaneResizeActive()) {
          return;
        }
        const ready: Array<{ task: BlockContentResizeTask; measured: unknown }> = [];
        for (const task of [...this.tasks]) {
          if (!task.isPending()) continue;
          task.clearPending();
          ready.push({ task, measured: task.read() });
        }
        for (const { task, measured } of ready) {
          task.write(measured);
        }
      });
    });
  };

  private cancelFrames(win: Window | null) {
    if (!win) return;
    if (this.frame1) {
      win.cancelAnimationFrame(this.frame1);
      this.frame1 = 0;
    }
    if (this.frame2) {
      win.cancelAnimationFrame(this.frame2);
      this.frame2 = 0;
    }
  }

  private ensureAttached() {
    if (typeof window === 'undefined') return;
    if (this.attachedWindow === window) return;
    if (this.attachedWindow) {
      this.attachedWindow.removeEventListener(RESIZE_END_EVENT, this.handleResizeEnd);
      this.cancelFrames(this.attachedWindow);
    }
    this.attachedWindow = window;
    window.addEventListener(RESIZE_END_EVENT, this.handleResizeEnd);
  }

  private detachIfEmpty() {
    if (this.tasks.size > 0 || !this.attachedWindow) return;
    this.attachedWindow.removeEventListener(RESIZE_END_EVENT, this.handleResizeEnd);
    this.cancelFrames(this.attachedWindow);
    this.attachedWindow = null;
    this.deferringPostResize = false;
  }

  subscribe(task: BlockContentResizeTask): () => void {
    this.tasks.add(task);
    this.ensureAttached();
    return () => {
      this.tasks.delete(task);
      this.detachIfEmpty();
    };
  }

  isDeferring(): boolean {
    return this.deferringPostResize || isPaneResizeActive();
  }

  getStats(): { listenerCount: number; taskCount: number } {
    return {
      listenerCount: this.attachedWindow ? 1 : 0,
      taskCount: this.tasks.size,
    };
  }
}

const blockContentResizeCoordinator = new BlockContentResizeCoordinator();

export function getBlockContentResizeCoordinatorStats(): {
  listenerCount: number;
  taskCount: number;
} {
  return blockContentResizeCoordinator.getStats();
}

type SharedResizeCallback = (entry?: ResizeObserverEntry) => void;

/**
 * Module-level shared ResizeObserver hub for EquationContent overflow checks and
 * BlockItem `.tag` width probes. Collapses 20–40 per-block ResizeObserver instances
 * down to a single shared observer dispatched via WeakMap<Element, ...>.
 */
class SharedResizeObserverHub {
  private observer: ResizeObserver | null = null;
  private observerCtor: typeof ResizeObserver | null = null;
  private readonly targetCallbacks = new WeakMap<Element, Set<SharedResizeCallback>>();
  private readonly activeTargets = new Set<Element>();

  private ensureObserver(): ResizeObserver | null {
    if (typeof ResizeObserver === 'undefined') {
      return null;
    }
    if (this.observer && this.observerCtor === ResizeObserver) {
      return this.observer;
    }
    this.observer?.disconnect();
    this.observerCtor = ResizeObserver;
    this.observer = new ResizeObserver((entries) => {
      if (entries.length === 0) {
        for (const target of [...this.activeTargets]) {
          const callbacks = this.targetCallbacks.get(target);
          if (!callbacks) continue;
          for (const cb of [...callbacks]) {
            cb(undefined);
          }
        }
        return;
      }
      for (const entry of entries) {
        const callbacks = this.targetCallbacks.get(entry.target);
        if (!callbacks) continue;
        for (const cb of [...callbacks]) {
          cb(entry);
        }
      }
    });
    for (const target of this.activeTargets) {
      this.observer.observe(target);
    }
    return this.observer;
  }

  observe(
    target: Element,
    callback: SharedResizeCallback,
    options?: ResizeObserverOptions,
  ): () => void {
    const observer = this.ensureObserver();
    if (!observer) {
      return () => undefined;
    }
    let callbacks = this.targetCallbacks.get(target);
    const isNewTarget = !callbacks || callbacks.size === 0;
    if (!callbacks) {
      callbacks = new Set();
      this.targetCallbacks.set(target, callbacks);
    }
    callbacks.add(callback);
    if (isNewTarget) {
      this.activeTargets.add(target);
      observer.observe(target, options);
    }
    return () => {
      const current = this.targetCallbacks.get(target);
      if (!current) return;
      current.delete(callback);
      if (current.size === 0) {
        this.targetCallbacks.delete(target);
        this.activeTargets.delete(target);
        this.observer?.unobserve(target);
        if (this.activeTargets.size === 0 && this.observer) {
          this.observer.disconnect();
          this.observer = null;
          this.observerCtor = null;
        }
      }
    };
  }

  getStats(): { observerCount: number; observedTargetCount: number } {
    return {
      observerCount: this.observer ? 1 : 0,
      observedTargetCount: this.activeTargets.size,
    };
  }
}

const sharedContentResizeObserver = new SharedResizeObserverHub();

export function getSharedContentResizeObserverStats(): {
  observerCount: number;
  observedTargetCount: number;
} {
  return sharedContentResizeObserver.getStats();
}

function resolveOptionalAssetUrlToDataUrl(url: string): Promise<string> {
  const resolver = (
    mineruAssets as { resolveAssetUrlToDataUrl?: (input: string) => Promise<string> }
  ).resolveAssetUrlToDataUrl;
  return typeof resolver === 'function' ? resolver(url) : Promise.resolve(url);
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

    void mineruAssets.loadMineruAssetDataUrl(assetCacheDir, assetReference)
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
  onOpenReparse,
}: {
  latex: string;
  scale: number;
  block?: PositionedMineruBlock;
  pdfSource?: PdfSource;
  onToggleCrop?: () => void;
  onOpenReparse?: (block: PositionedMineruBlock, mode: 'manual' | 'ai') => void;
}) {
  const l = useLocaleText();
  const [showInlineCrop, setShowInlineCrop] = useState(false);
  const [copiedLatex, setCopiedLatex] = useState(false);
  const [hasRightOverflow, setHasRightOverflow] = useState(false);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const normalizedLatex = useMemo(() => {
    const mathFenceMatch = latex.trim().match(/^\$\$\s*([\s\S]*?)\s*\$\$$/);
    const rawLatex = mathFenceMatch?.[1] ?? latex;

    return normalizeRawLatexExpression(rawLatex);
  }, [latex]);

  const renderedEquation = useMemo(
    () => renderAcademicKatex(normalizedLatex, { displayMode: true }),
    [normalizedLatex],
  );

  const hasValidBBox = Boolean(block && isValidBBox(block.bbox) && pdfSource);

  useEffect(() => {
    const element = scrollContainerRef.current;
    if (!element) {
      setHasRightOverflow(false);
      return undefined;
    }

    let frame = 0;
    let pending = false;
    const readOverflow = () =>
      element.scrollWidth - element.clientWidth - element.scrollLeft > 4;
    const writeOverflow = (nextOverflow: boolean) => {
      setHasRightOverflow((current) => (
        current === nextOverflow ? current : nextOverflow
      ));
    };
    const updateOverflow = () => {
      frame = 0;
      if (blockContentResizeCoordinator.isDeferring()) {
        pending = true;
        return;
      }
      writeOverflow(readOverflow());
    };
    const scheduleOverflowUpdate = () => {
      if (frame) {
        return;
      }
      frame = window.requestAnimationFrame(updateOverflow);
    };
    const handleResize = () => {
      if (blockContentResizeCoordinator.isDeferring()) {
        pending = true;
        return;
      }
      scheduleOverflowUpdate();
    };
    const handleScroll = () => {
      if (blockContentResizeCoordinator.isDeferring()) {
        pending = true;
        return;
      }
      if (frame) {
        window.cancelAnimationFrame(frame);
        frame = 0;
      }
      updateOverflow();
    };

    if (blockContentResizeCoordinator.isDeferring()) {
      pending = true;
    } else {
      updateOverflow();
    }
    const unobserveElement = sharedContentResizeObserver.observe(element, handleResize);
    const formula = element.querySelector('.katex-html');
    const unobserveFormula = formula
      ? sharedContentResizeObserver.observe(formula, handleResize, { box: 'border-box' })
      : null;
    element.addEventListener('scroll', handleScroll, { passive: true });
    const unsubscribeResizeEnd = blockContentResizeCoordinator.subscribe({
      isPending: () => pending,
      clearPending: () => {
        pending = false;
      },
      read: readOverflow,
      write: (measured) => writeOverflow(Boolean(measured)),
    });

    return () => {
      unobserveElement();
      unobserveFormula?.();
      element.removeEventListener('scroll', handleScroll);
      unsubscribeResizeEnd();
      if (frame) {
        window.cancelAnimationFrame(frame);
      }
    };
  }, [renderedEquation.html, scale]);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    },
    [],
  );

  const handleCopyLatex = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    const contentToCopy = normalizedLatex || latex.trim();
    if (!contentToCopy || typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
      return;
    }

    void navigator.clipboard.writeText(
      event.altKey ? contentToCopy : `$$\n${contentToCopy}\n$$`,
    ).then(() => {
      setCopiedLatex(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedLatex(false);
      }, 1600);
    }).catch(() => undefined);
  };

  const triggerCrop = () => {
    if (onToggleCrop) {
      onToggleCrop();
    } else {
      setShowInlineCrop((prev) => !prev);
    }
  };

  if (!renderedEquation.html) {
    return (
      <div className="my-1 overflow-x-auto rounded-xl border border-[color-mix(in_srgb,var(--pq-danger)_28%,transparent)] bg-[var(--pq-error-bg)] px-3.5 py-3 text-[var(--pq-danger)] ">
        <div data-pq-selection-ignore="true" className="select-none mb-2 flex flex-wrap items-center justify-between gap-2">
          <span className="text-[11px] font-semibold uppercase tracking-[0.16em]">
            {l('公式解析失败', 'Formula parse failed')}
          </span>
          <div className="flex items-center gap-1.5">
            {hasValidBBox ? (
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  triggerCrop();
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[color-mix(in_srgb,var(--pq-danger)_28%,transparent)] bg-[var(--pq-surface-1)] px-2.5 py-1 text-xs font-semibold text-[var(--pq-danger)] shadow-xs transition-colors hover:bg-[var(--pq-error-bg)]"
                title={l('使用 PDF.js 裁剪并展示该区域的原版矢量图', 'Crop and display the original vector region using PDF.js')}
              >
                <Scan className="h-3.5 w-3.5" />
                <span>{l('查看原 PDF 切片', 'View PDF Crop')}</span>
              </button>
            ) : null}
            {block && onOpenReparse ? (
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  onOpenReparse(block, 'ai');
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[color-mix(in_srgb,var(--pq-accent)_35%,transparent)] bg-[var(--pq-surface-1)] px-2.5 py-1 text-xs font-semibold text-[var(--pq-accent)] shadow-xs transition-colors hover:bg-[var(--pq-accent-bg)]"
              >
                <Sparkles className="h-3.5 w-3.5" />
                <span>{l('AI 重析', 'AI Re-parse')}</span>
              </button>
            ) : null}
          </div>
        </div>
        <pre data-pq-math="display" data-pq-latex={normalizedLatex} className="whitespace-pre-wrap text-xs leading-relaxed">
          {normalizedLatex || latex}
        </pre>
        <div data-pq-selection-ignore="true" className="select-none mt-2 text-xs opacity-80">{renderedEquation.error}</div>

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
    <div className="my-1 space-y-1.5">
      <div className={cn('group/eq relative rounded-xl bg-[var(--pq-surface-2)]', renderedEquation.degraded && 'mb-7')}>
        <div
          ref={scrollContainerRef}
          data-pq-math="display"
          data-pq-latex={normalizedLatex}
          className="overflow-x-auto overflow-y-hidden rounded-xl px-3.5 py-2.5 text-[var(--pq-text)] [&_.katex-display]:my-0 [&_.katex]:text-[var(--pq-text)]"
          style={{ fontSize: `${15 * scale}px` }}
          dangerouslySetInnerHTML={{ __html: renderedEquation.html }}
        />
        {hasRightOverflow ? (
          <div aria-hidden="true" className="pq-equation-overflow-fade" />
        ) : null}
        <button
          type="button"
          data-pq-selection-ignore="true"
          onClick={handleCopyLatex}
          className={cn(
            'select-none absolute top-full right-2 z-10 inline-flex items-center gap-1 rounded-md border border-[var(--pq-border)] bg-[var(--pq-bg-elevated)] px-2 py-0.5 text-[11px] font-medium text-[var(--pq-text-muted)] shadow-[var(--pq-shadow-soft)] backdrop-blur-sm transition-opacity duration-150 hover:text-[var(--pq-text)]',
            copiedLatex
              ? 'opacity-100 text-[var(--pq-success)]'
              : 'opacity-0 pointer-events-none group-hover/eq:opacity-100 group-hover/eq:pointer-events-auto focus-visible:opacity-100 focus-visible:pointer-events-auto',
          )}
          title={l('复制带 $$ 的 LaTeX；按住 Alt 点击复制裸源码', 'Copy LaTeX with $$; Alt-click to copy raw source')}
          aria-label={l('复制 LaTeX', 'Copy LaTeX')}
        >
          {copiedLatex ? (
            <>
              <Check className="h-3 w-3" />
              <span>{l('已复制', 'Copied')}</span>
            </>
          ) : (
            <>
              <Copy className="h-3 w-3" />
              <span>{l('复制 LaTeX', 'Copy LaTeX')}</span>
            </>
          )}
        </button>
      </div>
      {renderedEquation.degraded ? (
        <div data-pq-selection-ignore="true" className="select-none flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[color-mix(in_srgb,var(--pq-warning)_32%,transparent)] bg-[var(--pq-warning-bg)] px-2.5 py-1.5 text-[11px] text-[var(--pq-warning)]">
          <div className="flex min-w-0 items-center gap-1.5" title={renderedEquation.error}>
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">
              {l('部分符号未能完整渲染', 'Some symbols could not be fully rendered')}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {hasValidBBox ? (
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  triggerCrop();
                }}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-2 py-0.5 text-[11px] font-medium text-[var(--pq-text-muted)] transition hover:text-[var(--pq-text)]"
              >
                <Scan className="h-3 w-3" />
                <span>{l('查看原 PDF 切片', 'View PDF Crop')}</span>
              </button>
            ) : null}
            {block && onOpenReparse ? (
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  onOpenReparse(block, 'ai');
                }}
                className="inline-flex items-center gap-1 rounded-md border border-[color-mix(in_srgb,var(--pq-accent)_35%,transparent)] bg-[var(--pq-surface-1)] px-2 py-0.5 text-[11px] font-medium text-[var(--pq-accent)] transition hover:bg-[var(--pq-accent-bg)]"
              >
                <Sparkles className="h-3 w-3" />
                <span>{l('AI 重析', 'AI Re-parse')}</span>
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
      {showInlineCrop && hasValidBBox && block && pdfSource ? (
        <BlockPdfCropViewer
          source={pdfSource}
          block={block}
          scale={scale}
          onClose={() => setShowInlineCrop(false)}
        />
      ) : null}
    </div>
  );
}

const EquationContent = memo(EquationContentComponent);

type ReactMarkdownProps = ComponentProps<typeof ReactMarkdown>;

const MARKDOWN_PROSE_CLASS =
  'prose prose-slate max-w-none prose-headings:tracking-tight prose-a:text-[var(--pq-accent)] prose-strong:text-[var(--pq-text)] dark:prose-invert dark:prose-strong:text-[var(--pq-text)] [&_.katex]:text-[var(--pq-text)] dark:[&_.katex]:text-[var(--pq-text)] [&_.katex-display]:my-4 [&_.katex-display]:overflow-x-auto [&_.katex-display]:overflow-y-hidden [&_.katex-display]:py-2 [&_pre]:my-2 [&_pre]:overflow-x-auto [&_pre]:rounded-xl [&_pre]:border [&_pre]:border-[var(--pq-border)] [&_pre]:bg-[var(--pq-surface-2)] [&_pre]:p-3.5 [&_pre]:font-mono [&_pre]:text-[0.86em] [&_pre]:leading-relaxed [&_pre]:text-[var(--pq-text)] [&_pre_code]:bg-transparent [&_pre_code]:p-0 [&_pre_code]:text-inherit';

const MARKDOWN_BODY_STYLE: CSSProperties = {
  fontSize: 'calc(15px * var(--reader-block-scale, 1))',
  lineHeight: 'calc(var(--reader-line-height-base, 26.25px) * var(--reader-block-scale, 1))',
};
const MARKDOWN_H1_STYLE: CSSProperties = {
  fontSize: 'calc(26px * var(--reader-block-scale, 1))',
  lineHeight: 'calc(34px * var(--reader-block-scale, 1))',
};
const MARKDOWN_H2_STYLE: CSSProperties = {
  fontSize: 'calc(21px * var(--reader-block-scale, 1))',
  lineHeight: 'calc(29px * var(--reader-block-scale, 1))',
};
const MARKDOWN_H3_STYLE: CSSProperties = {
  fontSize: 'calc(17.5px * var(--reader-block-scale, 1))',
  lineHeight: 'calc(25px * var(--reader-block-scale, 1))',
};
const MARKDOWN_H4_STYLE: CSSProperties = {
  fontSize: 'calc(15.5px * var(--reader-block-scale, 1))',
  lineHeight: 'calc(23px * var(--reader-block-scale, 1))',
};
const MARKDOWN_TABLE_STYLE: CSSProperties = {
  fontSize: 'calc(14px * var(--reader-block-scale, 1))',
};

const MARKDOWN_REMARK_PLUGINS: NonNullable<ReactMarkdownProps['remarkPlugins']> = [
  [remarkGfm, { singleTilde: false }],
  remarkMath,
  remarkFixGluedLatex,
  remarkPreprocessKatex,
  remarkSuperscriptPlugin,
];

/**
 * Wraps `rehypeKatex` with a fresh `createRehypeKatexOptions()` per AST transform
 * so `REHYPE_PLUGINS` stays a stable module constant while KaTeX macros remain
 * strictly isolated against `\gdef` / `\newcommand` cross-block leaks.
 */
function rehypeAcademicKatex() {
  return (tree: unknown, file: unknown) => {
    const transform = (
      rehypeKatex as unknown as (
        options: ReturnType<typeof createRehypeKatexOptions>,
      ) => (root: unknown, vfile: unknown) => unknown
    )(createRehypeKatexOptions());
    return transform(tree, file);
  };
}

const MARKDOWN_REHYPE_PLUGINS: NonNullable<ReactMarkdownProps['rehypePlugins']> = [
  rehypeAcademicKatex,
];

const MARKDOWN_COMPONENTS: NonNullable<ReactMarkdownProps['components']> = {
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
      className="my-0 text-[var(--pq-reader-body)] [&_.katex-display]:my-4 [&_.katex-display]:overflow-x-auto [&_.katex-display]:overflow-y-hidden"
      style={MARKDOWN_BODY_STYLE}
    >
      {children}
    </p>
  ),
  ul: ({ children }) => (
    <ul
      className="my-0 list-disc space-y-1.5 pl-6 text-[var(--pq-reader-body)]"
      style={MARKDOWN_BODY_STYLE}
    >
      {children}
    </ul>
  ),
  ol: ({ children }) => (
    <ol
      className="my-0 list-decimal space-y-1.5 pl-6 text-[var(--pq-reader-body)]"
      style={MARKDOWN_BODY_STYLE}
    >
      {children}
    </ol>
  ),
  li: ({ children }) => (
    <li className="text-[var(--pq-reader-body)]" style={MARKDOWN_BODY_STYLE}>
      {children}
    </li>
  ),
  h1: ({ children }) => (
    <h1
      className="my-0 font-bold tracking-tight text-[var(--pq-text)]"
      style={MARKDOWN_H1_STYLE}
    >
      {children}
    </h1>
  ),
  h2: ({ children }) => (
    <h2
      className="my-0 border-b border-[var(--pq-border)]/70 pb-1.5 font-semibold tracking-tight text-[var(--pq-text)]"
      style={MARKDOWN_H2_STYLE}
    >
      {children}
    </h2>
  ),
  h3: ({ children }) => (
    <h3
      className="my-0 font-semibold text-[var(--pq-text)]"
      style={MARKDOWN_H3_STYLE}
    >
      {children}
    </h3>
  ),
  h4: ({ children }) => (
    <h4
      className="my-0 font-semibold text-[var(--pq-text)]"
      style={MARKDOWN_H4_STYLE}
    >
      {children}
    </h4>
  ),
  blockquote: ({ children }) => (
    <blockquote
      className="my-0 border-l-2 border-[var(--pq-border)] pl-4 italic text-[var(--pq-text-muted)]"
      style={MARKDOWN_BODY_STYLE}
    >
      {children}
    </blockquote>
  ),
  table: ({ children }) => (
    <div className="mineru-table-scroll my-2 rounded-[16px] border border-[var(--pq-border)] bg-[var(--pq-surface-1)] shadow-[var(--pq-shadow-soft)]">
      <div className="mineru-table min-w-max p-4" style={MARKDOWN_TABLE_STYLE}>
        <table>{children}</table>
      </div>
    </div>
  ),
};

const MemoizedReactMarkdown = memo(function MemoizedReactMarkdown({
  normalizedMarkdown,
}: {
  normalizedMarkdown: string;
}) {
  return (
    <ReactMarkdown
      className={MARKDOWN_PROSE_CLASS}
      remarkPlugins={MARKDOWN_REMARK_PLUGINS}
      rehypePlugins={MARKDOWN_REHYPE_PLUGINS}
      components={MARKDOWN_COMPONENTS}
    >
      {normalizedMarkdown}
    </ReactMarkdown>
  );
});

function MarkdownContentComponent({
  markdown,
  skipOcrHeuristics = false,
  scale,
  compactMode = false,
  readerFontFamily = 'sans',
}: {
  skipOcrHeuristics?: boolean;
  markdown: string;
  scale: number;
  compactMode?: boolean;
  readerFontFamily?: ReaderFontFamily;
}) {
  const normalizedMarkdown = useMemo(
    () => normalizeMarkdownMath(markdown, { skipOcrHeuristics }),
    [markdown, skipOcrHeuristics],
  );
  const containerStyle = useMemo(
    () =>
      ({
        '--reader-block-scale': String(scale),
        '--reader-line-height-base': compactMode ? '24.75px' : '26.25px',
      }) as CSSProperties,
    [compactMode, scale],
  );

  return (
    <div
      className={cn(readerFontFamily === 'serif' && 'pq-reader-serif')}
      style={containerStyle}
    >
      <MemoizedReactMarkdown normalizedMarkdown={normalizedMarkdown} />
    </div>
  );
}

export const MarkdownContent = memo(MarkdownContentComponent);

function AssetFigure({
  assetPath,
  assetCacheDir,
  assetReference,
  label,
  emptyText,
  emptyIcon,
  scale,
  figure = {},
}: {
  assetPath?: string;
  assetCacheDir?: string;
  assetReference?: string;
  label: string;
  emptyText: string;
  emptyIcon: ReactNode;
  scale: number;
  figure?: Omit<NoteFigure, 'src'>;
}) {
  const l = useLocaleText();
  const plainLabel = stripMathDelimitersForPlainText(label).trim();
  const figureRef = useRef<HTMLDivElement | null>(null);
  const [shouldLoadAsset, setShouldLoadAsset] = useState(false);
  const { dataUrl, loading, error } = useMineruAssetDataUrl(
    shouldLoadAsset ? assetPath : undefined,
    shouldLoadAsset ? assetCacheDir : undefined,
    shouldLoadAsset ? assetReference : undefined,
  );
  const [previewOpen, setPreviewOpen] = useState(false);
  const dragEndedAtRef = useRef(0);
  const resolvedDragDataUrlRef = useRef<{ sourceUrl: string; dataUrl: string } | null>(null);
  const dragResolveSourceRef = useRef('');

  useEffect(() => {
    resolvedDragDataUrlRef.current = null;
    dragResolveSourceRef.current = '';
    return () => {
      resolvedDragDataUrlRef.current = null;
      dragResolveSourceRef.current = '';
    };
  }, [dataUrl]);

  const warmFigureDragDataUrl = useCallback(() => {
    if (!dataUrl || !dataUrl.startsWith('blob:')) {
      return;
    }
    if (
      resolvedDragDataUrlRef.current?.sourceUrl === dataUrl ||
      dragResolveSourceRef.current === dataUrl
    ) {
      return;
    }
    const targetUrl = dataUrl;
    dragResolveSourceRef.current = targetUrl;
    void resolveOptionalAssetUrlToDataUrl(targetUrl)
      .then((resolved) => {
        if (dragResolveSourceRef.current === targetUrl && resolved) {
          resolvedDragDataUrlRef.current = { sourceUrl: targetUrl, dataUrl: resolved };
        }
      })
      .catch(() => {
        if (dragResolveSourceRef.current === targetUrl) {
          dragResolveSourceRef.current = '';
        }
      });
  }, [dataUrl]);

  const handleFigureDragStart = (event: ReactDragEvent<HTMLElement>) => {
    const resolvedSrc =
      resolvedDragDataUrlRef.current?.sourceUrl === dataUrl
        ? resolvedDragDataUrlRef.current.dataUrl
        : dataUrl;
    if (resolvedSrc.startsWith('blob:')) {
      warmFigureDragDataUrl();
    }
    writeFigureDragPayload(event.dataTransfer, {
      src: resolvedSrc,
      alt: plainLabel,
      title: plainLabel,
      caption: label,
      ...figure,
    });
  };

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
          <div draggable onPointerDown={warmFigureDragDataUrl} onDragStart={handleFigureDragStart} onDragEnd={() => { dragEndedAtRef.current = Date.now(); }}
            className="group relative block w-full overflow-hidden bg-[var(--pq-surface-2)]">
            <img src={dataUrl} alt={plainLabel} draggable={false}
              onClick={(event) => {
                event.stopPropagation();
                if (Date.now() - dragEndedAtRef.current > 120) setPreviewOpen(true);
              }}
              className="max-h-[420px] w-full cursor-grab object-contain active:cursor-grabbing" />
            <button type="button" onClick={event => { event.stopPropagation(); setPreviewOpen(true); }}
              data-pq-selection-ignore="true"
              className="select-none absolute right-3 top-3 inline-flex items-center rounded-full bg-[var(--pq-overlay-strong)] px-2.5 py-1 text-xs text-[var(--pq-accent-button-text)] opacity-0 transition-opacity duration-200 group-hover:opacity-100 focus:opacity-100">
              <Expand className="mr-1.5 h-3.5 w-3.5" strokeWidth={1.9} />
              {l('放大', 'Zoom')}
            </button>
          </div>
        ) : (
          <div
            data-pq-selection-ignore="true"
            className="select-none flex flex-col items-center justify-center gap-3 bg-[var(--pq-surface-2)] px-4 text-[var(--pq-text-muted)]"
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
              <img src={dataUrl} alt={plainLabel} draggable onPointerDown={warmFigureDragDataUrl} onDragStart={handleFigureDragStart} className="mx-auto h-auto max-w-full object-contain" />
            </div>
          </div>
        </Dialog>
      ) : null}
    </>
  );
}

type TableViewMode = 'rendered' | 'snapshot' | 'compare';

function TableContentComponent({
  assetPath,
  assetCacheDir,
  assetReference,
  captionText,
  tableHtml,
  tableFootnote,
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
  tableFootnote?: string;
  fallbackMarkdown: string;
  translatedText?: string;
  showTranslatedOnly: boolean;
  showBilingual: boolean;
  scale: number;
}) {
  const l = useLocaleText();
  const [tableViewMode, setTableViewMode] = useState<TableViewMode>('rendered');
  const translatedTable = useMemo(
    () => parseTranslatedTablePayload(translatedText),
    [translatedText],
  );
  const sanitizedTableHtml = useMemo(
    () => (tableHtml ? sanitizeAndRenderMineruTableHtml(tableHtml) : ''),
    [tableHtml],
  );
  const sanitizedTranslatedTableHtml = useMemo(
    () =>
      translatedTable?.tableHtml
        ? sanitizeAndRenderMineruTableHtml(translatedTable.tableHtml)
        : '',
    [translatedTable],
  );
  const translatedTableFallbackMarkdown = useMemo(
    () => (translatedTable ? formatTranslatedTableContentAsMarkdown(translatedTable) : ''),
    [translatedTable],
  );
  const hasOriginalRenderedTable = Boolean(sanitizedTableHtml);
  const hasTranslatedRenderedTable = Boolean(sanitizedTranslatedTableHtml);
  const hasActiveRenderedTable = showTranslatedOnly
    ? hasTranslatedRenderedTable
    : hasOriginalRenderedTable;
  const hasSnapshotAsset = Boolean(assetPath);
  const activeCaptionText = showTranslatedOnly
    ? (translatedTable?.caption ?? '')
    : (captionText ?? '');
  const showTopBar = showTranslatedOnly
    ? Boolean(
        translatedTable &&
          (activeCaptionText || (hasTranslatedRenderedTable && hasSnapshotAsset)),
      )
    : Boolean(captionText || (hasOriginalRenderedTable && hasSnapshotAsset));
  const showSnapshotFigure =
    !hasActiveRenderedTable || tableViewMode === 'snapshot' || tableViewMode === 'compare';
  const showRenderedTable =
    hasActiveRenderedTable && (tableViewMode === 'rendered' || tableViewMode === 'compare');

  return (
    <div className="space-y-3">
      {showTopBar ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {activeCaptionText ? (
            <div className="min-w-0 flex-1 font-medium text-[var(--pq-text)] [&_p]:font-medium [&_p]:text-[var(--pq-text)]">
              <MarkdownContent
                markdown={activeCaptionText}
                scale={Math.max(0.88, scale * 0.94)}
                compactMode
              />
            </div>
          ) : (
            <span data-pq-selection-ignore="true" className="select-none text-[11px] font-medium uppercase tracking-[0.14em] text-[var(--pq-text-faint)]">
              {l('表格', 'Table')}
            </span>
          )}
          {hasActiveRenderedTable && hasSnapshotAsset ? (
            <div
              data-pq-selection-ignore="true"
              className="select-none inline-flex shrink-0 items-center gap-0.5 rounded-lg border border-[var(--pq-border)] bg-[var(--pq-surface-2)] p-0.5 text-[11px]"
              onClick={(event) => event.stopPropagation()}
            >
              <button
                type="button"
                onClick={() => setTableViewMode('rendered')}
                className={cn(
                  'inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-medium transition-colors',
                  tableViewMode === 'rendered'
                    ? 'bg-[var(--pq-surface-1)] text-[var(--pq-text)] shadow-xs'
                    : 'text-[var(--pq-text-muted)] hover:text-[var(--pq-text)]',
                )}
              >
                <Table2 className="h-3 w-3" />
                <span>{l('渲染表格', 'Rendered')}</span>
              </button>
              <button
                type="button"
                onClick={() => setTableViewMode('snapshot')}
                className={cn(
                  'inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-medium transition-colors',
                  tableViewMode === 'snapshot'
                    ? 'bg-[var(--pq-surface-1)] text-[var(--pq-text)] shadow-xs'
                    : 'text-[var(--pq-text-muted)] hover:text-[var(--pq-text)]',
                )}
              >
                <ImageIcon className="h-3 w-3" />
                <span>{l('原表截图', 'Snapshot')}</span>
              </button>
              <button
                type="button"
                onClick={() => setTableViewMode('compare')}
                className={cn(
                  'inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-medium transition-colors',
                  tableViewMode === 'compare'
                    ? 'bg-[var(--pq-surface-1)] text-[var(--pq-text)] shadow-xs'
                    : 'text-[var(--pq-text-muted)] hover:text-[var(--pq-text)]',
                )}
              >
                <Columns2 className="h-3 w-3" />
                <span>{l('上下对照', 'Compare')}</span>
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {showTranslatedOnly ? (
        translatedTable ? (
          <div className="space-y-3">
            {hasSnapshotAsset && (tableViewMode === 'snapshot' || tableViewMode === 'compare') ? (
              <AssetFigure
                assetPath={assetPath}
                assetCacheDir={assetCacheDir}
                assetReference={assetReference}
                label={translatedTable.caption || captionText || l('表格截图', 'Table Snapshot')}
                emptyText={l('没有找到对应的表格截图', 'No matching table snapshot was found')}
                emptyIcon={<Table2 className="h-7 w-7" strokeWidth={1.8} />}
                scale={scale}
              />
            ) : null}

            {showRenderedTable ? (
              <div className="mineru-table-scroll rounded-[16px] border border-[var(--pq-border)] bg-[var(--pq-surface-1)] shadow-[var(--pq-shadow-soft)]">
                <div
                  className="mineru-table min-w-max p-4"
                  style={{ fontSize: `${14 * scale}px` }}
                  dangerouslySetInnerHTML={{ __html: sanitizedTranslatedTableHtml }}
                />
              </div>
            ) : !hasTranslatedRenderedTable && translatedTableFallbackMarkdown ? (
              <MarkdownContent markdown={translatedTableFallbackMarkdown} scale={scale} />
            ) : null}

            {translatedTable.footnote ? (
              <div
                className="border-t border-[var(--pq-border)]/60 pt-2 text-[var(--pq-text-muted)]"
                style={{ fontSize: `${12.5 * scale}px` }}
              >
                <MarkdownContent
                  markdown={translatedTable.footnote}
                  scale={Math.max(0.82, scale * 0.86)}
                />
              </div>
            ) : null}
          </div>
        ) : (
          <div className="space-y-3">
            {hasSnapshotAsset && !translatedText ? (
              <AssetFigure
                assetPath={assetPath}
                assetCacheDir={assetCacheDir}
                assetReference={assetReference}
                label={captionText || l('表格截图', 'Table Snapshot')}
                emptyText={l('没有找到对应的表格截图', 'No matching table snapshot was found')}
                emptyIcon={<Table2 className="h-7 w-7" strokeWidth={1.8} />}
                scale={scale}
              />
            ) : null}
            <MarkdownContent markdown={translatedText || fallbackMarkdown} scale={scale} />
          </div>
        )
      ) : (
        <>
          {showSnapshotFigure ? (
            <AssetFigure
              assetPath={assetPath}
              assetCacheDir={assetCacheDir}
              assetReference={assetReference}
              label={captionText || l('表格截图', 'Table Snapshot')}
              emptyText={l('没有找到对应的表格截图', 'No matching table snapshot was found')}
              emptyIcon={<Table2 className="h-7 w-7" strokeWidth={1.8} />}
              scale={scale}
            />
          ) : null}

          {showRenderedTable ? (
            <div className="mineru-table-scroll rounded-[16px] border border-[var(--pq-border)] bg-[var(--pq-surface-1)] shadow-[var(--pq-shadow-soft)]">
              <div
                className="mineru-table min-w-max p-4"
                style={{ fontSize: `${14 * scale}px` }}
                dangerouslySetInnerHTML={{ __html: sanitizedTableHtml }}
              />
            </div>
          ) : !hasOriginalRenderedTable && fallbackMarkdown ? (
            <MarkdownContent markdown={fallbackMarkdown} scale={scale} />
          ) : null}

          {tableFootnote ? (
            <div
              className="border-t border-[var(--pq-border)]/60 pt-2 text-[var(--pq-text-muted)]"
              style={{ fontSize: `${12.5 * scale}px` }}
            >
              <MarkdownContent markdown={tableFootnote} scale={Math.max(0.82, scale * 0.86)} />
            </div>
          ) : null}

          {showBilingual && translatedText ? (
            <div className="rounded-[18px] border border-[color-mix(in_srgb,var(--pq-accent)_28%,transparent)] bg-[var(--pq-accent-bg)] px-4 py-3 ">
              <div data-pq-selection-ignore="true" className="select-none mb-2 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.18em] text-[var(--pq-accent)]">
                <Languages className="h-3.5 w-3.5" strokeWidth={1.9} />
                {l('译文', 'Translation')}
              </div>
              {translatedTable ? (
                <div className="space-y-3">
                  {translatedTable.caption ? (
                    <div className="font-medium text-[var(--pq-text)] [&_p]:font-medium [&_p]:text-[var(--pq-text)]">
                      <MarkdownContent
                        markdown={translatedTable.caption}
                        scale={Math.max(0.88, scale * 0.94)}
                        compactMode
                      />
                    </div>
                  ) : null}
                  {hasTranslatedRenderedTable ? (
                    <div className="mineru-table-scroll rounded-[14px] border border-[var(--pq-border)] bg-[var(--pq-surface-1)] shadow-[var(--pq-shadow-soft)]">
                      <div
                        className="mineru-table min-w-max p-4"
                        style={{ fontSize: `${14 * scale}px` }}
                        dangerouslySetInnerHTML={{ __html: sanitizedTranslatedTableHtml }}
                      />
                    </div>
                  ) : translatedTableFallbackMarkdown ? (
                    <MarkdownContent markdown={translatedTableFallbackMarkdown} scale={scale} />
                  ) : null}
                  {translatedTable.footnote ? (
                    <div
                      className="border-t border-[var(--pq-border)]/60 pt-2 text-[var(--pq-text-muted)]"
                      style={{ fontSize: `${12.5 * scale}px` }}
                    >
                      <MarkdownContent
                        markdown={translatedTable.footnote}
                        scale={Math.max(0.82, scale * 0.86)}
                      />
                    </div>
                  ) : null}
                </div>
              ) : (
                <MarkdownContent markdown={translatedText} scale={scale} />
              )}
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

const TableContent = memo(TableContentComponent);

function AlgorithmContentComponent({
  caption,
  lines,
  scale,
}: {
  caption: string;
  lines: string[];
  scale: number;
}) {
  return (
    <div className="my-1 overflow-x-auto rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-1)] shadow-[var(--pq-shadow-soft)]">
      {caption ? (
        <div
          className="border-b-2 border-[var(--pq-text)]/20 bg-[var(--pq-surface-2)]/70 px-4 py-2 font-semibold text-[var(--pq-text)]"
          style={{ fontSize: `${14 * scale}px` }}
        >
          <MarkdownContent markdown={caption} scale={Math.max(0.88, scale * 0.94)} />
        </div>
      ) : null}
      <div className="divide-y divide-[var(--pq-border)]/35 px-4 py-2.5 font-mono">
        {lines.map((line, idx) => {
          const leadingSpaces = line.match(/^[ \t]*/)?.[0] ?? '';
          const indentCh = leadingSpaces.replace(/\t/g, '  ').length;
          const trimmed = line.trim();
          return (
            <div
              key={`${idx}-${trimmed.slice(0, 24)}`}
              className="py-0.5 text-[var(--pq-text)]"
              style={{
                paddingLeft: `${Math.min(indentCh, 24) * 0.65}em`,
                fontSize: `${13.5 * scale}px`,
                lineHeight: `${22 * scale}px`,
              }}
            >
              {trimmed ? (
                <MarkdownContent markdown={trimmed} scale={Math.max(0.86, scale * 0.9)} />
              ) : (
                <span className="inline-block h-3" />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

const AlgorithmContent = memo(AlgorithmContentComponent);

function ImageContentComponent({
  figure,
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
  figure: Omit<NoteFigure, 'src'>;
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
  const activeCaptionMarkdown = showTranslatedOnly ? translatedText || fallbackMarkdown : fallbackMarkdown;

  return (
    <figure className="m-0 space-y-3">
      <AssetFigure
        figure={figure}
        assetPath={assetPath}
        assetCacheDir={assetCacheDir}
        assetReference={assetReference}
        label={captionText || l('图片截图', 'Image Snapshot')}
        emptyText={l('没有找到对应的图片资源', 'No matching image asset was found')}
        emptyIcon={<ImageIcon className="h-7 w-7" strokeWidth={1.8} />}
        scale={scale}
      />

      {activeCaptionMarkdown.trim() ? (
        <figcaption className="px-1 text-[var(--pq-text-muted)]">
          <MarkdownContent markdown={activeCaptionMarkdown} scale={Math.max(0.88, scale * 0.94)} />
        </figcaption>
      ) : null}

      {showBilingual && translatedText ? (
        <div className="rounded-[18px] border border-[color-mix(in_srgb,var(--pq-accent)_28%,transparent)] bg-[var(--pq-accent-bg)] px-4 py-3 ">
          <div data-pq-selection-ignore="true" className="select-none mb-2 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.18em] text-[var(--pq-accent)]">
            <Languages className="h-3.5 w-3.5" strokeWidth={1.9} />
            {l('译文', 'Translation')}
          </div>
          <MarkdownContent markdown={translatedText} scale={scale} />
        </div>
      ) : null}
    </figure>
  );
}

const ImageContent = memo(ImageContentComponent);

function BlockPdfCropViewer({
  source,
  block,
  figure = {},
  onClose,
}: {
  source: PdfSource;
  block: PositionedMineruBlock;
  figure?: { paperId?: string; workspaceId?: string };
  scale: number;
  onClose?: () => void;
}) {
  const l = useLocaleText();
  const { dataUrl, loading, error } = usePdfBlockCrop(source, block, true);
  const [previewOpen, setPreviewOpen] = useState(false);
  const cropLabel = l(`第 ${block.pageIndex + 1} 页原版切片`, `Page ${block.pageIndex + 1} original crop`);
  const handleCropDrag = (event: ReactDragEvent<HTMLElement>) => {
    if (dataUrl) writeFigureDragPayload(event.dataTransfer, {
      src: dataUrl, alt: cropLabel, caption: cropLabel, ...figure,
      blockId: block.blockId, pageIndex: block.pageIndex, bbox: block.bbox,
    });
  };

  return (
    <div className="my-2 rounded-2xl border border-[color-mix(in_srgb,var(--pq-accent)_40%,transparent)] bg-[var(--pq-surface-1)] p-3.5 shadow-sm">
      <div data-pq-selection-ignore="true" className="select-none mb-2.5 flex items-center justify-between text-xs text-[var(--pq-text-muted)] dark:text-[var(--pq-text-muted)]">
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
        <div data-pq-selection-ignore="true" className="select-none flex h-32 items-center justify-center rounded-xl bg-[var(--pq-surface-2)]">
          <div className="flex items-center gap-2 text-xs text-[var(--pq-text-muted)] dark:text-[var(--pq-text-muted)]">
            <RefreshCw className="h-4 w-4 animate-spin text-[var(--pq-accent)]" />
            <span>{l('正在从原版 PDF 提取矢量切片…', 'Cropping vector slice from original PDF...')}</span>
          </div>
        </div>
      ) : error || !dataUrl ? (
        <div data-pq-selection-ignore="true" className="select-none rounded-xl border border-[color-mix(in_srgb,var(--pq-danger)_28%,transparent)] bg-[var(--pq-error-bg)] px-3 py-2 text-xs text-[var(--pq-danger)] ">
          {error || l('未能截取切片图像', 'Failed to crop PDF region')}
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-1)] p-2.5 shadow-inner">
          <img
            src={dataUrl}
            alt={l(`第 ${block.pageIndex + 1} 页原版切片`, `Page ${block.pageIndex + 1} original crop`)}
            draggable
            onDragStart={handleCropDrag}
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
                draggable onDragStart={handleCropDrag}
                className="mx-auto h-auto max-w-full object-contain"
              />
            </div>
          </div>
        </Dialog>
      ) : null}
    </div>
  );
}

const WIDE_BLOCK_TYPES = new Set(['table', 'image', 'code', 'algorithm']);

interface BlockItemProps {
  renderable: RenderableMineruBlock;
  tabId?: string;
  paperId?: string;
  workspaceId?: string;
  active: boolean;
  hovered?: boolean;
  onBlockHover?: (blockId: string | null) => void;
  flashing: boolean;
  multiSelectMode: boolean;
  selectedOrder: number | null;
  onMultiSelectBlock: (block: PositionedMineruBlock, event: ReactMouseEvent) => boolean;
  scale: number;
  showBlockMeta: boolean;
  compactMode: boolean;
  readerFontFamily?: ReaderFontFamily;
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
  tabId,
  paperId,
  workspaceId,
  active,
  hovered = false,
  onBlockHover,
  flashing,
  multiSelectMode,
  selectedOrder,
  onMultiSelectBlock,
  scale,
  showBlockMeta,
  compactMode,
  readerFontFamily = 'sans',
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
  const {
    block,
    markdown,
    mathText,
    plainText,
    tableHtml,
    tableFootnote,
    algorithmData,
    captionText,
    assetPath,
    assetCacheDir,
    assetReference,
  } = renderable;
  const storeHovered = useIsTabBlockHovered(tabId ?? '', tabId ? block.blockId : '');
  const isHovered = tabId ? storeHovered : hovered;
  const pointerStartRef = useRef<{ x: number; y: number } | null>(null);
  const clickTimerRef = useRef<number | null>(null);
  const onTogglePdfCropRef = useRef(onTogglePdfCrop);
  const blockElementRef = useRef<HTMLDivElement | null>(null);
  onTogglePdfCropRef.current = onTogglePdfCrop;
  const handleBlockElementRef = useCallback(
    (element: HTMLDivElement | null) => {
      blockElementRef.current = element;
      registerRef(block.blockId, element);
    },
    [block.blockId, registerRef],
  );
  const handleTogglePdfCropStable = useCallback(() => {
    onTogglePdfCropRef.current?.();
  }, []);
  const cropFigure = useMemo(
    () => ({ paperId, workspaceId }),
    [paperId, workspaceId],
  );
  const imageFigure = useMemo(
    () => ({
      paperId,
      workspaceId,
      pageIndex: block.pageIndex,
      blockId: block.blockId,
      bbox: block.bbox,
    }),
    [block.bbox, block.blockId, block.pageIndex, paperId, workspaceId],
  );
  const hasTranslation = Boolean(translatedText?.trim());
  const showTranslatedOnly = hasTranslation && translationDisplayMode === 'translated';
  const showBilingual = hasTranslation && translationDisplayMode === 'bilingual';
  const overrideMarkdown = customOverrideMarkdown || block.textOverride;
  const baseMarkdown = overrideMarkdown || markdown;
  const effectiveMarkdown = showTranslatedOnly ? translatedText || baseMarkdown : baseMarkdown;
  const effectivePlainText = showTranslatedOnly ? translatedText || plainText : plainText;
  const hasStructuredListSyntax = (value: string) =>
    /^\s*(?:[-*+]|\d+[.)]|\(\d+\)|\[\d+\]|[a-zA-Z]\))\s+/m.test(value);
  const displayMarkdown = useMemo(() => {
    if (block.type !== 'list') {
      return effectiveMarkdown;
    }
    // 用户自定义编辑/AI 重析或已经具备规范列表标记的 Markdown 不再二次重写
    if (overrideMarkdown || hasStructuredListSyntax(effectiveMarkdown)) {
      return effectiveMarkdown;
    }
    return renderListMarkdownContent(effectiveMarkdown || effectivePlainText || baseMarkdown);
  }, [block.type, overrideMarkdown, effectiveMarkdown, effectivePlainText, baseMarkdown]);
  const displayTranslatedMarkdown = useMemo(() => {
    if (block.type !== 'list' || !translatedText) {
      return translatedText;
    }
    if (hasStructuredListSyntax(translatedText)) {
      return translatedText;
    }
    return renderListMarkdownContent(translatedText);
  }, [block.type, translatedText]);
  // KaTeX positions the tag outside normal flow. Observe only top-level tags,
  // including those generated by Markdown, and leave array internals alone.
  useEffect(() => {
    const tags = blockElementRef.current?.querySelectorAll('.katex-display > .katex > .katex-html > .tag');
    if (!tags?.length || typeof ResizeObserver === 'undefined') return;
    let frame = 0;
    let pending = false;
    const readWidths = () => Array.from(tags, (tag) => tag.getBoundingClientRect().width);
    const writeWidths = (widths: number[]) => {
      tags.forEach((tag, index) => {
        const style = tag.parentElement?.style;
        const width = `${widths[index]}px`;
        if (style && style.getPropertyValue('--pq-equation-tag-width') !== width) {
          style.setProperty('--pq-equation-tag-width', width);
        }
      });
    };
    const update = () => {
      frame = 0;
      if (blockContentResizeCoordinator.isDeferring()) {
        pending = true;
        return;
      }
      writeWidths(readWidths());
    };
    const scheduleUpdate = () => {
      if (!frame) {
        frame = window.requestAnimationFrame(update);
      }
    };
    const handleTagResize = () => {
      if (blockContentResizeCoordinator.isDeferring()) {
        pending = true;
        return;
      }
      scheduleUpdate();
    };

    if (blockContentResizeCoordinator.isDeferring()) {
      pending = true;
    } else {
      update();
    }
    const unobserveTags = Array.from(tags, (tag) =>
      sharedContentResizeObserver.observe(tag, handleTagResize),
    );
    const unsubscribeResizeEnd = blockContentResizeCoordinator.subscribe({
      isPending: () => pending,
      clearPending: () => {
        pending = false;
      },
      read: readWidths,
      write: (measured) => writeWidths(measured as number[]),
    });
    return () => {
      for (const unobserve of unobserveTags) {
        unobserve();
      }
      unsubscribeResizeEnd();
      if (frame) {
        window.cancelAnimationFrame(frame);
      }
    };
  }, [displayMarkdown, displayTranslatedMarkdown, mathText, showBilingual, showPdfCrop, overrideMarkdown, scale, readerFontFamily]);
  const residualContentText = showTranslatedOnly
    ? displayMarkdown
    : overrideMarkdown
      ? displayMarkdown
      : [displayMarkdown, effectivePlainText, captionText, tableHtml, tableFootnote].filter(Boolean).join('\n');
  const hasResidualReplacementGlyph = !['equation'].includes(block.type)
    && ['paragraph', 'title', 'list', 'image', 'table'].includes(block.type)
    && residualContentText.includes('\uFFFD');

  useEffect(
    () => () => {
      if (clickTimerRef.current !== null) {
        window.clearTimeout(clickTimerRef.current);
      }
    },
    [],
  );

  const handleMultiSelectClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if ((event.target as Element).closest('button, input, textarea, select, a, [contenteditable="true"], [data-pq-selection-ignore="true"]')) return;
    const pointerStart = pointerStartRef.current;
    if (pointerStart && Math.hypot(event.clientX - pointerStart.x, event.clientY - pointerStart.y) > 4) return;
    // Capture before image previews and other body handlers can stop propagation.
    if (onMultiSelectBlock(block, event)) {
      pointerStartRef.current = null;
      if (clickTimerRef.current !== null) {
        window.clearTimeout(clickTimerRef.current);
        clickTimerRef.current = null;
      }
      event.stopPropagation();
    }
  };

  const handleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if ((event.target as Element).closest('button, input, textarea, select, a, [contenteditable="true"], [data-pq-selection-ignore="true"]')) return;
    const pointerStart = pointerStartRef.current;
    pointerStartRef.current = null;

    if (pointerStart) {
      const movement = Math.hypot(event.clientX - pointerStart.x, event.clientY - pointerStart.y);

      if (movement > 4) {
        return;
      }
    }

    if (clickTimerRef.current !== null) {
      window.clearTimeout(clickTimerRef.current);
      clickTimerRef.current = null;
    }

    if (hasActiveTextSelection()) return;

    clickTimerRef.current = window.setTimeout(() => {
      clickTimerRef.current = null;

      if (hasActiveTextSelection()) {
        return;
      }

      onClick(block);
    }, 48);
  };

  const isWideBlock = showPdfCrop || WIDE_BLOCK_TYPES.has(block.type);
  const isContinuationBlock = Boolean(block.continuationOfBlockId) && !showPdfCrop;
  const hasQaAction = Boolean(onAskBlockInQa && ['image', 'table', 'equation'].includes(block.type));
  const hasCropAction = Boolean(pdfSource && isValidBBox(block.bbox));
  const hasActionButtons = hasQaAction || Boolean(onOpenReparse) || hasCropAction;
  const showFloatingMeta = Boolean(customOverrideMarkdown) || (active && showBlockMeta);
  const keepActionsVisible = active || isHovered || showPdfCrop;

  return (
    <div
      ref={handleBlockElementRef}
      data-block-id={block.blockId}
      data-continuation-of={block.continuationOfBlockId}
      onMouseEnter={() => {
        if (tabId) {
          setHoveredBlock(tabId, block.blockId);
        } else {
          onBlockHover?.(block.blockId);
        }
      }}
      onMouseLeave={() => {
        if (tabId) {
          if (getHoveredBlockId(tabId) === block.blockId) {
            setHoveredBlock(tabId, null);
          }
        } else {
          onBlockHover?.(null);
        }
      }}
      onPointerDown={(event) => {
        if ((multiSelectMode || event.ctrlKey || event.metaKey)
          && !(event.target as Element).closest('button, input, textarea, select, a, [contenteditable="true"], [data-pq-selection-ignore="true"]')) {
          event.preventDefault();
        }
        pointerStartRef.current = {
          x: event.clientX,
          y: event.clientY,
        };
      }}
      onClick={handleClick}
      onClickCapture={handleMultiSelectClick}
      onContextMenu={(event) => onContextMenu?.(block, event)}
      className={cn(
        'group relative cursor-text select-text rounded-[18px] border border-transparent transition-[background-color,box-shadow,border-color] duration-200',
        'mx-auto w-full',
        isWideBlock && 'max-w-[960px]',
        !isWideBlock && block.type !== 'equation' && 'max-w-[clamp(76ch,85%,1120px)]',
        compactMode ? 'px-3 py-2' : 'px-5 py-3',
        isContinuationBlock && (compactMode ? '-mt-1 pt-1' : '-mt-1.5 pt-1.5'),
        active &&
          'bg-[var(--pq-surface-1)] shadow-[var(--pq-shadow-float)]',
        isHovered && !active && 'bg-[var(--pq-surface-2)]',
        flashing && 'ring-2 ring-[color-mix(in_srgb,var(--pq-accent)_40%,transparent)]',
        multiSelectMode && 'cursor-pointer',
        selectedOrder !== null && 'border-[var(--pq-accent-border)] bg-[var(--pq-accent-bg)]',
      )}
    >
      {multiSelectMode ? (
        <div data-pq-selection-ignore="true" className="select-none absolute -left-6 top-2 z-20 flex flex-col items-center text-[var(--pq-accent)]">
          <IconButton
            data-pq-selection-ignore="true"
            className="select-none"
            size="sm"
            role="checkbox"
            aria-checked={selectedOrder !== null}
            aria-label={l(`选择第 ${block.pageIndex + 1} 页第 ${block.blockIndex + 1} 块`, `Select block ${block.blockIndex + 1} on page ${block.pageIndex + 1}`)}
            onClick={(event) => {
              event.stopPropagation();
              onMultiSelectBlock(block, event);
            }}
          >
            <span className="flex h-3.5 w-3.5 items-center justify-center rounded border border-[var(--pq-accent-border)] bg-[var(--pq-surface-1)]">
              {selectedOrder !== null ? <Check className="h-3 w-3" /> : null}
            </span>
          </IconButton>
          {selectedOrder !== null ? <span className="text-[11px] font-medium">#{selectedOrder}</span> : null}
        </div>
      ) : null}
      <div
        className={cn(
          'absolute bottom-2 left-0 top-2 w-1 rounded-full bg-transparent transition-colors duration-200',
          active && 'bg-[var(--pq-accent)]',
          isHovered && !active && 'bg-[var(--pq-surface-3)]',
        )}
      />

      {showFloatingMeta ? (
        <div
          data-block-meta-badge
          data-pq-selection-ignore="true"
          className="select-none pointer-events-none absolute -top-2.5 left-3 z-10 flex items-center gap-1.5 rounded-full border border-[var(--pq-border)] bg-[var(--pq-bg-elevated)] px-2 py-0.5 text-[11px] leading-tight text-[var(--pq-accent)] shadow-[var(--pq-shadow-soft)] backdrop-blur-sm"
        >
          {active && showBlockMeta ? (
            <>
              <span className="font-semibold uppercase tracking-[0.14em]">{blockTypeLabel(block.type, l)}</span>
              <span className="text-[var(--pq-text-muted)]">
                {l(
                  `P${block.pageIndex + 1} · #${block.blockIndex + 1}`,
                  `P${block.pageIndex + 1} · #${block.blockIndex + 1}`,
                )}
              </span>
            </>
          ) : null}
          {customOverrideMarkdown ? (
            <span className="inline-flex items-center gap-0.5 font-medium text-[var(--pq-success)]">
              <Pencil className="h-2.5 w-2.5" />
              {l('已编辑', 'Edited')}
            </span>
          ) : null}
        </div>
      ) : null}

      {hasActionButtons ? (
        <div
          data-block-action-bar
          data-pq-selection-ignore="true"
          className={cn(
            'select-none absolute -top-3 right-2.5 z-20 flex items-center gap-1 rounded-lg border border-[var(--pq-border)] bg-[var(--pq-bg-elevated)] px-1.5 py-0.5 shadow-[var(--pq-shadow-soft)] backdrop-blur-sm transition-opacity duration-150',
            keepActionsVisible
              ? 'pointer-events-auto opacity-100'
              : 'pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100',
          )}
        >
          {hasQaAction && onAskBlockInQa ? (
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                onAskBlockInQa(block);
              }}
              className="select-none inline-flex items-center gap-1 rounded-md border border-[color-mix(in_srgb,var(--pq-accent)_35%,transparent)] bg-[var(--pq-accent-soft)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--pq-accent)] transition-colors hover:bg-[var(--pq-accent-bg-hover)]"
              title={askAboutBlockLabel(block.type, l)}
              aria-label={
                block.type === 'image'
                  ? l('问 AI 此图', 'Ask AI: Fig')
                  : block.type === 'table'
                    ? l('问 AI 此表', 'Ask AI: Table')
                    : l('问 AI 此式', 'Ask AI: Eq')
              }
            >
              <MessageSquare className="h-3 w-3" />
              {!compactMode ? (
                <span>
                  {block.type === 'image'
                    ? l('问 AI 此图', 'Ask AI: Fig')
                    : block.type === 'table'
                      ? l('问 AI 此表', 'Ask AI: Table')
                      : l('问 AI 此式', 'Ask AI: Eq')}
                </span>
              ) : null}
            </button>
          ) : null}
          {onOpenReparse ? (
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                onOpenReparse(block, 'manual');
              }}
              className="select-none inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-[var(--pq-text-muted)] transition-colors hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]"
              title={l('手动编辑或删除此块的识别结果', 'Edit or delete this recognized block')}
              aria-label={l('编辑', 'Edit')}
            >
              <Pencil className="h-3 w-3" />
              {!compactMode ? <span>{l('编辑', 'Edit')}</span> : null}
            </button>
          ) : null}
          {onOpenReparse ? (
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                onOpenReparse(block, 'ai');
              }}
              className="select-none inline-flex items-center gap-1 rounded-md bg-[var(--pq-accent-bg)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--pq-accent)] transition-colors hover:bg-[var(--pq-accent-bg-hover)]"
              title={l('使用 AI 大模型重新识别和修复此区块', 'Re-parse and format this block with AI')}
              aria-label={l('AI 重析', 'AI Re-parse')}
            >
              <Sparkles className="h-3 w-3 text-[var(--pq-accent)]" />
              {!compactMode ? <span>{l('AI 重析', 'AI Re-parse')}</span> : null}
            </button>
          ) : null}
          {hasCropAction ? (
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                onTogglePdfCrop?.();
              }}
              className={cn(
                'select-none inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium transition-colors',
                showPdfCrop
                  ? 'bg-[var(--pq-accent-button-bg)] text-[var(--pq-accent-button-text)] hover:bg-[var(--pq-accent-button-bg-hover)]'
                  : 'text-[var(--pq-text-muted)] hover:bg-[var(--pq-accent-bg)] hover:text-[var(--pq-accent)]',
              )}
              title={
                showPdfCrop
                  ? l('返回识别排版文本', 'Switch to parsed text')
                  : l('切换为原 PDF 切片', 'View original PDF crop')
              }
              aria-label={showPdfCrop ? l('显示排版', 'Show Parsed') : l('原 PDF 切片', 'PDF Crop')}
            >
              <Scan className="h-3.5 w-3.5" strokeWidth={2} />
              {!compactMode ? (
                <span>{showPdfCrop ? l('显示排版', 'Show Parsed') : l('原 PDF 切片', 'PDF Crop')}</span>
              ) : null}
            </button>
          ) : null}
        </div>
      ) : null}

      {hasResidualReplacementGlyph ? (
        <div data-pq-selection-ignore="true" className="select-none mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[color-mix(in_srgb,var(--pq-warning)_32%,transparent)] bg-[var(--pq-warning-bg)] px-2.5 py-1.5 text-[11px] text-[var(--pq-warning)]">
          <span className="inline-flex items-center gap-1.5 font-medium">
            <AlertTriangle className="h-3.5 w-3.5" />
            {l('含未还原符号 �', 'Contains unrecovered �')}
          </span>
          <span className="flex items-center gap-1.5">
            {hasCropAction ? (
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  onTogglePdfCrop?.();
                }}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-2 py-0.5 font-medium text-[var(--pq-text-muted)] transition hover:text-[var(--pq-text)]"
              >
                <Scan className="h-3 w-3" />
                {l('查看 PDF 切片', 'View PDF Crop')}
              </button>
            ) : null}
            {onOpenReparse ? (
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  onOpenReparse(block, 'ai');
                }}
                className="inline-flex items-center gap-1 rounded-md border border-[color-mix(in_srgb,var(--pq-accent)_35%,transparent)] bg-[var(--pq-surface-1)] px-2 py-0.5 font-medium text-[var(--pq-accent)] transition hover:bg-[var(--pq-accent-bg)]"
              >
                <Sparkles className="h-3 w-3" />
                {l('AI 重析', 'AI Re-parse')}
              </button>
            ) : null}
          </span>
        </div>
      ) : null}

      {showPdfCrop && pdfSource && isValidBBox(block.bbox) ? (
        <BlockPdfCropViewer
          figure={cropFigure}
          source={pdfSource}
          block={block}
          scale={scale}
          onClose={onTogglePdfCrop ? handleTogglePdfCropStable : undefined}
        />
      ) : overrideMarkdown ? (
        <>
          <MarkdownContent
            markdown={effectiveMarkdown}
            skipOcrHeuristics={!showTranslatedOnly}
            scale={scale}
            compactMode={compactMode}
            readerFontFamily={readerFontFamily}
          />
          {showBilingual && translatedText ? (
            <div className="mt-4 rounded-[18px] border border-[color-mix(in_srgb,var(--pq-accent)_28%,transparent)] bg-[var(--pq-accent-bg)] px-4 py-3 dark:border-white/10 dark:bg-[var(--pq-surface-1)]">
              <div data-pq-selection-ignore="true" className="select-none mb-2 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.18em] text-[var(--pq-accent)]">
                <Languages className="h-3.5 w-3.5" strokeWidth={1.9} />
                {l('译文', 'Translation')}
              </div>
              <MarkdownContent
                markdown={translatedText}
                scale={scale}
                compactMode={compactMode}
                readerFontFamily={readerFontFamily}
              />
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
                compactMode={compactMode}
                readerFontFamily={readerFontFamily}
              />
            </div>
          ) : null}

          {block.type === 'image' ? (
            <ImageContent
              figure={imageFigure}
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
              tableFootnote={tableFootnote}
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
                  onToggleCrop={onTogglePdfCrop ? handleTogglePdfCropStable : undefined}
                  onOpenReparse={onOpenReparse}
                />
              ) : block.type === 'algorithm' && algorithmData && !showTranslatedOnly ? (
                <AlgorithmContent
                  caption={algorithmData.caption}
                  lines={algorithmData.lines}
                  scale={scale}
                />
              ) : (
                <MarkdownContent
                  markdown={displayMarkdown}
                  scale={scale}
                  compactMode={compactMode}
                  readerFontFamily={readerFontFamily}
                />
              )}

              {showBilingual && translatedText && block.type !== 'equation' ? (
                <div className="mt-4 rounded-[18px] border border-[color-mix(in_srgb,var(--pq-accent)_28%,transparent)] bg-[var(--pq-accent-bg)] px-4 py-3">
                  <div data-pq-selection-ignore="true" className="select-none mb-2 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.18em] text-[var(--pq-accent)]">
                    <Languages className="h-3.5 w-3.5" strokeWidth={1.9} />
                    {l('译文', 'Translation')}
                  </div>
                  <MarkdownContent
                    markdown={displayTranslatedMarkdown || ''}
                    scale={scale}
                    compactMode={compactMode}
                    readerFontFamily={readerFontFamily}
                  />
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
    previous.tabId === next.tabId &&
    previous.paperId === next.paperId &&
    previous.workspaceId === next.workspaceId &&
    previous.customOverrideMarkdown === next.customOverrideMarkdown &&
    previous.active === next.active &&
    previous.hovered === next.hovered &&
    previous.onBlockHover === next.onBlockHover &&
    previous.flashing === next.flashing &&
    previous.multiSelectMode === next.multiSelectMode &&
    previous.selectedOrder === next.selectedOrder &&
    previous.onMultiSelectBlock === next.onMultiSelectBlock &&
    previous.scale === next.scale &&
    previous.showBlockMeta === next.showBlockMeta &&
    previous.compactMode === next.compactMode &&
    previous.readerFontFamily === next.readerFontFamily &&
    previous.translatedText === next.translatedText &&
    previous.translationDisplayMode === next.translationDisplayMode &&
    previous.pdfSource === next.pdfSource &&
    previous.showPdfCrop === next.showPdfCrop &&
    previous.onOpenReparse === next.onOpenReparse &&
    previous.onAskBlockInQa === next.onAskBlockInQa &&
    previous.onClick === next.onClick &&
    previous.onContextMenu === next.onContextMenu &&
    previous.registerRef === next.registerRef
  );
}

export { areBlockItemPropsEqual };
export const BlockItem = memo(BlockItemComponent, areBlockItemPropsEqual);
