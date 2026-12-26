import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Copy, Crop, FilePlus2, Loader2, MessageSquare, RotateCcw, X } from 'lucide-react';
import type { BBox, PdfAreaCaptureResult, PdfSource } from '../../types/reader';
import { Button, IconButton } from '../../ui/button';
import { emitToast } from '../../ui/toastBridge';
import {
  cropRenderedPageCanvasDataUrl,
  DEFAULT_AI_CROP_SCALE,
  getPdfRegionCropDataUrl,
  normalizedRegionToBBox,
  type PdfNormalizedCropRegion,
} from './pdfBlockCrop';

type Localize = (zh: string, en: string) => string;

export const MIN_CROP_RECT_PX = 12;

export interface PdfAreaCropDraft {
  pageIndex: number;
  pageNumber: number;
  /** Normalized [0..1] coordinates relative to the page box */
  left: number;
  top: number;
  width: number;
  height: number;
  pixelWidth: number;
  pixelHeight: number;
}

export function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

export function computeNormalizedDragRect(
  startX: number,
  startY: number,
  currentX: number,
  currentY: number,
  pageRect: { left: number; top: number; width: number; height: number },
): Omit<PdfAreaCropDraft, 'pageIndex' | 'pageNumber'> | null {
  if (pageRect.width <= 0 || pageRect.height <= 0) {
    return null;
  }

  const x1 = clampUnit((startX - pageRect.left) / pageRect.width);
  const y1 = clampUnit((startY - pageRect.top) / pageRect.height);
  const x2 = clampUnit((currentX - pageRect.left) / pageRect.width);
  const y2 = clampUnit((currentY - pageRect.top) / pageRect.height);

  const left = Math.min(x1, x2);
  const top = Math.min(y1, y2);
  const width = Math.abs(x2 - x1);
  const height = Math.abs(y2 - y1);

  return {
    left,
    top,
    width,
    height,
    pixelWidth: width * pageRect.width,
    pixelHeight: height * pageRect.height,
  };
}

export function isValidCropDraft(draft: PdfAreaCropDraft | null): draft is PdfAreaCropDraft {
  return Boolean(
    draft &&
      draft.pixelWidth >= MIN_CROP_RECT_PX &&
      draft.pixelHeight >= MIN_CROP_RECT_PX &&
      draft.width > 0 &&
      draft.height > 0,
  );
}

export function estimateBase64DataUrlBytes(dataUrl: string): number {
  const base64Part = dataUrl.split(',')[1] ?? '';
  return Math.ceil((base64Part.length * 3) / 4);
}

async function copyImageDataUrlToClipboard(dataUrl: string): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
    return false;
  }

  const response = await fetch(dataUrl);
  const blob = await response.blob();
  const mimeType = blob.type || 'image/png';
  await navigator.clipboard.write([new ClipboardItem({ [mimeType]: blob })]);
  return true;
}

interface PdfAreaCropOverlayProps {
  active: boolean;
  containerRef: RefObject<HTMLDivElement | null>;
  viewerRef: RefObject<HTMLDivElement | null>;
  source: PdfSource;
  currentPdfName?: string;
  l: Localize;
  onCaptureAreaToQa?: (capture: PdfAreaCaptureResult) => void;
  onCaptureAreaToNote?: (capture: PdfAreaCaptureResult) => void;
  onExit: () => void;
}

export function PdfAreaCropOverlay({
  active,
  containerRef,
  viewerRef,
  source,
  currentPdfName = '',
  l,
  onCaptureAreaToQa,
  onCaptureAreaToNote,
  onExit,
}: PdfAreaCropOverlayProps) {
  const [draft, setDraft] = useState<PdfAreaCropDraft | null>(null);
  const [dragging, setDragging] = useState(false);
  const [busyAction, setBusyAction] = useState<'qa' | 'note' | 'copy' | null>(null);
  const dragSessionRef = useRef<{
    pageEl: HTMLElement;
    pageIndex: number;
    pageNumber: number;
    startX: number;
    startY: number;
    pointerId: number;
  } | null>(null);
  const targetPageElementRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!active) {
      setDraft(null);
      setDragging(false);
      setBusyAction(null);
      dragSessionRef.current = null;
      targetPageElementRef.current = null;
    }
  }, [active]);

  useEffect(() => {
    if (!active) {
      return undefined;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') {
        return;
      }

      event.preventDefault();
      event.stopPropagation();

      if (draft) {
        setDraft(null);
        targetPageElementRef.current = null;
      } else {
        onExit();
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [active, draft, onExit]);

  useEffect(() => {
    const container = containerRef.current;
    if (!active || !container) {
      return undefined;
    }

    const handlePointerDown = (event: PointerEvent) => {
      if (event.button !== 0 || busyAction) {
        return;
      }

      const target = event.target;
      if (target instanceof HTMLElement && target.closest('[data-pdf-crop-actions="true"]')) {
        return;
      }

      const pageEl = target instanceof HTMLElement
        ? target.closest<HTMLElement>('.page[data-page-number]')
        : null;
      if (!pageEl) {
        return;
      }

      const pageNumber = Number.parseInt(pageEl.dataset.pageNumber ?? '', 10);
      if (!Number.isInteger(pageNumber) || pageNumber < 1) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();

      const pageIndex = pageNumber - 1;
      targetPageElementRef.current = pageEl;
      dragSessionRef.current = {
        pageEl,
        pageIndex,
        pageNumber,
        startX: event.clientX,
        startY: event.clientY,
        pointerId: event.pointerId,
      };
      setDragging(true);
      setDraft({
        pageIndex,
        pageNumber,
        left: clampUnit((event.clientX - pageEl.getBoundingClientRect().left) / Math.max(1, pageEl.getBoundingClientRect().width)),
        top: clampUnit((event.clientY - pageEl.getBoundingClientRect().top) / Math.max(1, pageEl.getBoundingClientRect().height)),
        width: 0,
        height: 0,
        pixelWidth: 0,
        pixelHeight: 0,
      });

      try {
        container.setPointerCapture(event.pointerId);
      } catch {
        // Pointer capture may fail in synthetic test environments.
      }
    };

    const handlePointerMove = (event: PointerEvent) => {
      const session = dragSessionRef.current;
      if (!session || session.pointerId !== event.pointerId) {
        return;
      }

      const rect = computeNormalizedDragRect(
        session.startX,
        session.startY,
        event.clientX,
        event.clientY,
        session.pageEl.getBoundingClientRect(),
      );
      if (!rect) {
        return;
      }

      setDraft({
        pageIndex: session.pageIndex,
        pageNumber: session.pageNumber,
        ...rect,
      });
    };

    const finishDrag = (event: PointerEvent) => {
      const session = dragSessionRef.current;
      if (!session || session.pointerId !== event.pointerId) {
        return;
      }

      const finalRect = computeNormalizedDragRect(
        session.startX,
        session.startY,
        event.clientX,
        event.clientY,
        session.pageEl.getBoundingClientRect(),
      );

      dragSessionRef.current = null;
      setDragging(false);

      try {
        if (container.hasPointerCapture?.(event.pointerId)) {
          container.releasePointerCapture(event.pointerId);
        }
      } catch {
        // Ignore release errors.
      }

      const candidate: PdfAreaCropDraft | null = finalRect
        ? { pageIndex: session.pageIndex, pageNumber: session.pageNumber, ...finalRect }
        : null;

      if (!isValidCropDraft(candidate)) {
        setDraft(null);
        targetPageElementRef.current = null;
        return;
      }

      setDraft(candidate);
    };

    container.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('pointermove', handlePointerMove, true);
    window.addEventListener('pointerup', finishDrag, true);
    window.addEventListener('pointercancel', finishDrag, true);

    return () => {
      container.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('pointermove', handlePointerMove, true);
      window.removeEventListener('pointerup', finishDrag, true);
      window.removeEventListener('pointercancel', finishDrag, true);
    };
  }, [active, busyAction, containerRef]);

  const captureCurrentDraft = useCallback(async (): Promise<PdfAreaCaptureResult | null> => {
    if (!isValidCropDraft(draft)) {
      return null;
    }

    const region: PdfNormalizedCropRegion = {
      pageIndex: draft.pageIndex,
      left: draft.left,
      top: draft.top,
      width: draft.width,
      height: draft.height,
    };

    let dataUrl = source
      ? await getPdfRegionCropDataUrl(source, region, {
          scale: DEFAULT_AI_CROP_SCALE,
          format: 'png',
          padding: 0,
        })
      : null;

    if (!dataUrl) {
      const pageEl =
        targetPageElementRef.current ??
        viewerRef.current?.querySelector<HTMLElement>(`.page[data-page-number="${draft.pageNumber}"]`) ??
        null;
      dataUrl = cropRenderedPageCanvasDataUrl(pageEl, region, 'png');
    }

    if (!dataUrl) {
      return null;
    }

    const bbox: BBox = normalizedRegionToBBox(region);
    const baseName = currentPdfName.replace(/\.pdf$/i, '').trim() || 'pdf';
    return {
      pageIndex: draft.pageIndex,
      pageNumber: draft.pageNumber,
      bbox,
      dataUrl,
      mimeType: 'image/png',
      byteSize: estimateBase64DataUrlBytes(dataUrl),
      fileName: `${baseName}-p${draft.pageNumber}-crop.png`,
    };
  }, [currentPdfName, draft, source, viewerRef]);

  const runCaptureAction = useCallback(
    async (action: 'qa' | 'note' | 'copy') => {
      if (busyAction) {
        return;
      }

      setBusyAction(action);
      try {
        const result = await captureCurrentDraft();
        if (!result) {
          emitToast({
            tone: 'error',
            message: l('未能截取该区域，请重试', 'Failed to capture the selected region. Please try again.'),
          });
          return;
        }

        if (action === 'qa') {
          onCaptureAreaToQa?.(result);
          emitToast({
            tone: 'success',
            message: l(
              `已将第 ${result.pageNumber} 页区域截图发送至问答`,
              `Sent page ${result.pageNumber} region capture to QA`,
            ),
          });
          onExit();
          return;
        }

        if (action === 'note') {
          onCaptureAreaToNote?.(result);
          emitToast({
            tone: 'success',
            message: l(
              `已将第 ${result.pageNumber} 页区域截图插入笔记`,
              `Inserted page ${result.pageNumber} region capture into notes`,
            ),
          });
          onExit();
          return;
        }

        const copied = await copyImageDataUrlToClipboard(result.dataUrl);
        if (copied) {
          emitToast({
            tone: 'success',
            message: l('已复制区域截图到剪贴板', 'Copied region capture to clipboard'),
          });
          onExit();
        } else {
          emitToast({
            tone: 'error',
            message: l('当前环境不支持直接复制图片到剪贴板', 'Image clipboard copy is not available in this environment'),
          });
        }
      } catch (error) {
        emitToast({
          tone: 'error',
          message:
            error instanceof Error
              ? error.message
              : l('区域截图处理失败', 'Failed to process region capture'),
        });
      } finally {
        setBusyAction(null);
      }
    },
    [busyAction, captureCurrentDraft, l, onCaptureAreaToNote, onCaptureAreaToQa, onExit],
  );

  if (!active) {
    return null;
  }

  const pageEl =
    draft
      ? (targetPageElementRef.current ??
          viewerRef.current?.querySelector<HTMLElement>(`.page[data-page-number="${draft.pageNumber}"]`) ??
          null)
      : null;
  const showActions = !dragging && isValidCropDraft(draft);
  const placeActionsAbove = Boolean(draft && draft.top + draft.height > 0.82);

  return (
    <>
      <div
        role="status"
        aria-live="polite"
        data-testid="pdf-area-crop-banner"
        className="absolute left-1/2 top-3 z-30 flex -translate-x-1/2 items-center gap-2 rounded-[var(--pq-radius-md)] border border-[var(--pq-accent-border)] bg-[var(--pq-surface-1)] px-3 py-1.5 text-xs text-[var(--pq-text)] shadow-[var(--pq-shadow-float)]"
      >
        <Crop className="h-3.5 w-3.5 shrink-0 text-[var(--pq-accent)]" strokeWidth={1.9} />
        <span className="whitespace-nowrap">
          {showActions
            ? l(`已框选第 ${draft!.pageNumber} 页区域，选择后续操作`, `Selected region on Page ${draft!.pageNumber}. Choose an action.`)
            : l('在 PDF 页面上拖拽框选截图区域（Esc 退出）', 'Drag on a PDF page to capture a region (Esc to exit)')}
        </span>
        <IconButton
          size="sm"
          onClick={onExit}
          title={l('退出区域截图 (Esc)', 'Exit area capture (Esc)')}
          aria-label={l('退出区域截图', 'Exit area capture')}
        >
          <X className="h-3.5 w-3.5" strokeWidth={1.9} />
        </IconButton>
      </div>

      {draft && pageEl ? createPortal(
        <div
          className="pointer-events-none absolute inset-0 z-20"
          data-testid="pdf-area-crop-box-layer"
        >
          <div
            data-testid="pdf-area-crop-selection"
            className="absolute rounded-[var(--pq-radius-sm)] border-2 border-[var(--pq-accent)] bg-[color-mix(in_srgb,var(--pq-accent)_14%,transparent)] shadow-[0_0_0_9999px_var(--pq-overlay-soft)]"
            style={{
              left: `${(draft.left * 100).toFixed(3)}%`,
              top: `${(draft.top * 100).toFixed(3)}%`,
              width: `${(draft.width * 100).toFixed(3)}%`,
              height: `${(draft.height * 100).toFixed(3)}%`,
            }}
          />
          {showActions ? (
            <div
              data-pdf-crop-actions="true"
              data-testid="pdf-area-crop-actions"
              className="pointer-events-auto absolute z-30 flex flex-wrap items-center gap-1.5 rounded-[var(--pq-radius-md)] border border-[var(--pq-border)] bg-[var(--pq-surface-1)] p-1.5 shadow-[var(--pq-shadow-dialog)]"
              style={{
                left: `${Math.min(72, Math.max(2, draft.left * 100)).toFixed(3)}%`,
                ...(placeActionsAbove
                  ? { bottom: `${Math.min(96, Math.max(2, (1 - draft.top) * 100 + 1.5)).toFixed(3)}%` }
                  : { top: `${Math.min(94, Math.max(2, (draft.top + draft.height) * 100 + 1.5)).toFixed(3)}%` }),
              }}
            >
              {onCaptureAreaToQa ? (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={Boolean(busyAction)}
                  onClick={() => void runCaptureAction('qa')}
                >
                  {busyAction === 'qa' ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.9} />
                  ) : (
                    <MessageSquare className="h-3.5 w-3.5" strokeWidth={1.9} />
                  )}
                  {l('发到问答', 'Send to QA')}
                </Button>
              ) : null}
              {onCaptureAreaToNote ? (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={Boolean(busyAction)}
                  onClick={() => void runCaptureAction('note')}
                >
                  {busyAction === 'note' ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.9} />
                  ) : (
                    <FilePlus2 className="h-3.5 w-3.5" strokeWidth={1.9} />
                  )}
                  {l('记入笔记', 'Add to Note')}
                </Button>
              ) : null}
              <Button
                size="sm"
                variant="secondary"
                disabled={Boolean(busyAction)}
                onClick={() => void runCaptureAction('copy')}
              >
                {busyAction === 'copy' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.9} />
                ) : (
                  <Copy className="h-3.5 w-3.5" strokeWidth={1.9} />
                )}
                {l('复制图片', 'Copy Image')}
              </Button>
              <IconButton
                size="sm"
                disabled={Boolean(busyAction)}
                onClick={() => {
                  setDraft(null);
                  targetPageElementRef.current = null;
                }}
                title={l('重新框选', 'Redraw')}
                aria-label={l('重新框选', 'Redraw')}
              >
                <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.8} />
              </IconButton>
              <IconButton
                size="sm"
                disabled={Boolean(busyAction)}
                onClick={onExit}
                title={l('取消', 'Cancel')}
                aria-label={l('取消区域截图', 'Cancel area capture')}
              >
                <X className="h-3.5 w-3.5" strokeWidth={1.8} />
              </IconButton>
            </div>
          ) : null}
        </div>,
        pageEl,
      ) : null}
    </>
  );
}
