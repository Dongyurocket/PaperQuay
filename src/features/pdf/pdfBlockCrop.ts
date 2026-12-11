import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist';
import type { PDFDocumentLoadingTask, PDFDocumentProxy } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { useEffect, useState } from 'react';

import type { PdfSource, PositionedMineruBlock } from '../../types/reader';
import { bboxToRect, isValidBBox } from '../../utils/bbox';
import {
  ByteBudgetLruCache,
  DEFAULT_CROP_CACHE_BUDGET_BYTES,
  DEFAULT_PDF_DOC_CACHE_BUDGET_BYTES,
  estimateDataUrlBytes,
  estimatePdfDocumentBytes,
} from '../reader/readerResourceBudget';
import { buildPdfJsDocumentInit, getPdfSourceSignature } from './pdfDocumentSource';
import { releasePdfDocument, releasePdfLoadingTask, resolveBBoxBaseSize } from './pdfViewerUtils';

if (typeof window !== 'undefined' && GlobalWorkerOptions && workerUrl) {
  GlobalWorkerOptions.workerSrc = workerUrl;
}

export const DEFAULT_PREVIEW_CROP_SCALE = 2.0;
export const DEFAULT_AI_CROP_SCALE = 2.75;
export const MAX_CROP_CANVAS_PIXELS = 4_000_000;

export interface PdfBlockCropOptions {
  scale?: number;
  mode?: 'preview' | 'ai';
  maxPixels?: number;
  padding?: number;
}

export interface DirectCropCanvasPlan {
  cropLeft: number;
  cropTop: number;
  cropWidth: number;
  cropHeight: number;
  effectiveScale: number;
  canvasWidth: number;
  canvasHeight: number;
  transform: [number, number, number, number, number, number];
}

/**
 * 计算局部直渲目标 canvas 尺寸与 PDF.js 平移矩阵：
 * 不再先渲染整页离屏大 canvas，且按最大像素面积上限自适应封顶（默认 400 万像素），
 * 兼顾密集双栏公式上下标清晰度与内存/体积上限。
 */
export function computeDirectCropCanvasPlan(
  rect: { left: number; top: number; width: number; height: number },
  pageSize: { width: number; height: number },
  options: PdfBlockCropOptions = {},
): DirectCropCanvasPlan | null {
  const padding = options.padding ?? 6;
  const cropLeft = Math.max(0, rect.left - padding);
  const cropTop = Math.max(0, rect.top - padding);
  const cropWidth = Math.min(pageSize.width - cropLeft, rect.width + padding * 2);
  const cropHeight = Math.min(pageSize.height - cropTop, rect.height + padding * 2);

  if (cropWidth <= 0 || cropHeight <= 0) {
    return null;
  }

  const baseScale =
    typeof options.scale === 'number' && Number.isFinite(options.scale) && options.scale > 0
      ? options.scale
      : options.mode === 'ai'
        ? DEFAULT_AI_CROP_SCALE
        : DEFAULT_PREVIEW_CROP_SCALE;
  const maxPixels =
    typeof options.maxPixels === 'number' && options.maxPixels > 0
      ? options.maxPixels
      : MAX_CROP_CANVAS_PIXELS;

  const requestedPixels = cropWidth * baseScale * cropHeight * baseScale;
  const effectiveScale =
    requestedPixels > maxPixels
      ? Math.max(1.0, Math.sqrt(maxPixels / (cropWidth * cropHeight)))
      : baseScale;

  const canvasWidth = Math.max(1, Math.round(cropWidth * effectiveScale));
  const canvasHeight = Math.max(1, Math.round(cropHeight * effectiveScale));

  return {
    cropLeft,
    cropTop,
    cropWidth,
    cropHeight,
    effectiveScale,
    canvasWidth,
    canvasHeight,
    transform: [1, 0, 0, 1, -cropLeft * effectiveScale, -cropTop * effectiveScale],
  };
}

interface CachedPdfDocEntry {
  promise: Promise<PDFDocumentProxy>;
  doc?: PDFDocumentProxy;
  loadingTask?: PDFDocumentLoadingTask;
  sourceKey: string;
}

const cropDataUrlCache = new ByteBudgetLruCache<string>({
  maxBytes: DEFAULT_CROP_CACHE_BUDGET_BYTES,
  computeBytes: (url) => estimateDataUrlBytes(url),
});

const pdfDocCache = new ByteBudgetLruCache<CachedPdfDocEntry>({
  maxBytes: DEFAULT_PDF_DOC_CACHE_BUDGET_BYTES,
  computeBytes: (entry) => estimatePdfDocumentBytes(entry.doc),
});

export function clearPdfBlockCropCache(): void {
  cropDataUrlCache.clear();
  pdfDocCache.clear();
}

export function getPdfBlockCropCacheStats() {
  return {
    cropCacheBytes: cropDataUrlCache.getCurrentBytes(),
    cropCacheSize: cropDataUrlCache.size(),
    cropCacheMaxBytes: cropDataUrlCache.getMaxBytes(),
    pdfDocCacheBytes: pdfDocCache.getCurrentBytes(),
    pdfDocCacheSize: pdfDocCache.size(),
    pdfDocCacheMaxBytes: pdfDocCache.getMaxBytes(),
  };
}

export async function getPdfBlockCropDataUrl(
  source: PdfSource,
  block: PositionedMineruBlock,
  scaleOrOptions: number | PdfBlockCropOptions = DEFAULT_PREVIEW_CROP_SCALE,
): Promise<string | null> {
  if (!source || !block || !isValidBBox(block.bbox) || typeof document === 'undefined') {
    return null;
  }

  const cropOptions: PdfBlockCropOptions =
    typeof scaleOrOptions === 'number' ? { scale: scaleOrOptions } : scaleOrOptions;
  const normalizedScaleTag =
    cropOptions.scale ?? (cropOptions.mode === 'ai' ? DEFAULT_AI_CROP_SCALE : DEFAULT_PREVIEW_CROP_SCALE);

  const sourceKey = getPdfSourceSignature(source) || 'default-pdf';
  // A reparse can reuse block IDs while moving or resizing their PDF regions.
  const cacheKey = JSON.stringify([
    sourceKey,
    block.blockId,
    block.pageIndex,
    block.bbox,
    block.bboxCoordinateSystem,
    block.bboxPageSize,
    normalizedScaleTag,
  ]);

  if (cropDataUrlCache.has(cacheKey)) {
    return cropDataUrlCache.get(cacheKey)!;
  }

  try {
    let cachedEntry = pdfDocCache.get(sourceKey);
    if (!cachedEntry) {
      const documentInit = buildPdfJsDocumentInit(source, null);
      if (!documentInit) {
        return null;
      }

      const loadingTask = getDocument(documentInit as Parameters<typeof getDocument>[0]);
      const promise = loadingTask.promise;
      cachedEntry = {
        promise,
        loadingTask,
        sourceKey,
      };
      pdfDocCache.set(sourceKey, cachedEntry, {
        bytes: estimatePdfDocumentBytes(null),
        onEvict: (entry) => {
          if (entry.loadingTask) {
            releasePdfLoadingTask(entry.loadingTask);
          }
          if (entry.doc) {
            releasePdfDocument(entry.doc);
          }
        },
      });
    }

    const releaseBorrow = pdfDocCache.acquire(sourceKey);
    let pdfDoc: PDFDocumentProxy | null = null;

    try {
      pdfDoc = await cachedEntry.promise;
      cachedEntry.doc = pdfDoc;
      pdfDocCache.set(sourceKey, cachedEntry, {
        bytes: estimatePdfDocumentBytes(pdfDoc),
      });

      const pageNumber = block.pageIndex + 1;
      if (pageNumber < 1 || pageNumber > pdfDoc.numPages) {
        return null;
      }

      const page = await pdfDoc.getPage(pageNumber);
      let finalCanvas: HTMLCanvasElement | null = null;
      try {
        const unscaledViewport = page.getViewport({ scale: 1.0 });

        const baseSize = resolveBBoxBaseSize(block, {
          width: unscaledViewport.width,
          height: unscaledViewport.height,
        });

        const rect = bboxToRect(
          block.bbox,
          baseSize,
          { width: unscaledViewport.width, height: unscaledViewport.height },
        );

        const plan = computeDirectCropCanvasPlan(
          rect,
          { width: unscaledViewport.width, height: unscaledViewport.height },
          cropOptions,
        );
        if (!plan) {
          return null;
        }

        const viewport = page.getViewport({ scale: plan.effectiveScale });
        finalCanvas = document.createElement('canvas');
        finalCanvas.width = plan.canvasWidth;
        finalCanvas.height = plan.canvasHeight;

        const finalCtx = finalCanvas.getContext('2d', { alpha: false });
        if (!finalCtx) {
          return null;
        }

        finalCtx.fillStyle = '#ffffff';
        finalCtx.fillRect(0, 0, finalCanvas.width, finalCanvas.height);

        await page.render({
          canvasContext: finalCtx,
          viewport,
          transform: plan.transform,
          background: '#ffffff',
        }).promise;

        const dataUrl = finalCanvas.toDataURL('image/png');
        cropDataUrlCache.set(cacheKey, dataUrl);

        return dataUrl;
      } finally {
        if (finalCanvas) {
          finalCanvas.width = 0;
          finalCanvas.height = 0;
        }
        try {
          if (typeof page.cleanup === 'function') {
            page.cleanup();
          }
        } catch {
          // Ignore PDF.js page cleanup errors during teardown.
        }
      }
    } catch (innerError) {
      // 若文档加载失败，清理错误的缓存条目
      if (!cachedEntry.doc) {
        pdfDocCache.delete(sourceKey);
      }
      throw innerError;
    } finally {
      releaseBorrow();
    }
  } catch (error) {
    console.error('Failed to render PDF block crop:', error);
    return null;
  }
}

export function usePdfBlockCrop(
  source?: PdfSource,
  block?: PositionedMineruBlock,
  enabled = true,
) {
  const [dataUrl, setDataUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!enabled || !source || !block || !isValidBBox(block.bbox)) {
      setDataUrl(null);
      setLoading(false);
      setError(null);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError(null);

    getPdfBlockCropDataUrl(source, block)
      .then((url) => {
        if (cancelled) return;
        if (url) {
          setDataUrl(url);
        } else {
          setError('未生成切片');
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : '切片生成失败');
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [source, block, enabled]);

  return { dataUrl, loading, error };
}
