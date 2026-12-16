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

export type PdfBlockCropFormat = 'png' | 'webp' | 'jpeg';

export const DEFAULT_PREVIEW_CROP_SCALE = 2.0;
export const DEFAULT_AI_CROP_SCALE = 2.75;
export const DEFAULT_AI_TEXT_CROP_SCALE = 2.0;
export const DEFAULT_AI_CROP_QUALITY = 0.9;
export const MAX_CROP_CANVAS_PIXELS = 4_000_000;

export interface PdfBlockCropOptions {
  scale?: number;
  mode?: 'preview' | 'ai';
  maxPixels?: number;
  padding?: number;
  format?: PdfBlockCropFormat;
  quality?: number;
  blockType?: string;
  scaleByBlockType?: boolean;
  signal?: AbortSignal;
}

const HIGH_DETAIL_AI_CROP_KEYWORDS = [
  'equation',
  'formula',
  'table',
  'image',
  'figure',
  'caption',
] as const;

export function resolveAiCropScaleForBlockType(blockType?: string): number {
  const normalized = typeof blockType === 'string' ? blockType.trim().toLowerCase() : '';
  if (!normalized) {
    return DEFAULT_AI_CROP_SCALE;
  }

  if (HIGH_DETAIL_AI_CROP_KEYWORDS.some((keyword) => normalized.includes(keyword))) {
    return DEFAULT_AI_CROP_SCALE;
  }

  return DEFAULT_AI_TEXT_CROP_SCALE;
}

function normalizeCropQuality(quality?: number): number {
  return typeof quality === 'number' && Number.isFinite(quality) && quality > 0 && quality <= 1
    ? quality
    : DEFAULT_AI_CROP_QUALITY;
}

function resolveEffectiveBaseScale(options: PdfBlockCropOptions): number {
  if (typeof options.scale === 'number' && Number.isFinite(options.scale) && options.scale > 0) {
    return options.scale;
  }

  if (options.mode === 'ai') {
    return options.scaleByBlockType === true
      ? resolveAiCropScaleForBlockType(options.blockType)
      : DEFAULT_AI_CROP_SCALE;
  }

  return DEFAULT_PREVIEW_CROP_SCALE;
}

export function encodeCropCanvasDataUrl(
  canvas: Pick<HTMLCanvasElement, 'toDataURL'>,
  format: PdfBlockCropFormat = 'png',
  quality = DEFAULT_AI_CROP_QUALITY,
): string {
  const safeQuality = normalizeCropQuality(quality);

  if (format === 'webp') {
    const webp = canvas.toDataURL('image/webp', safeQuality);
    if (webp.startsWith('data:image/webp;')) {
      return webp;
    }

    const jpeg = canvas.toDataURL('image/jpeg', safeQuality);
    if (jpeg.startsWith('data:image/jpeg;')) {
      return jpeg;
    }

    return canvas.toDataURL('image/png');
  }

  if (format === 'jpeg') {
    const jpeg = canvas.toDataURL('image/jpeg', safeQuality);
    if (jpeg.startsWith('data:image/jpeg;')) {
      return jpeg;
    }

    return canvas.toDataURL('image/png');
  }

  return canvas.toDataURL('image/png');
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

  const baseScale = resolveEffectiveBaseScale(options);
  const maxPixels =
    typeof options.maxPixels === 'number' &&
    Number.isFinite(options.maxPixels) &&
    options.maxPixels > 0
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

type PdfPageProxy = Awaited<ReturnType<PDFDocumentProxy['getPage']>>;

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

function normalizeCropOptionsInput(
  scaleOrOptions: number | PdfBlockCropOptions,
): PdfBlockCropOptions {
  return typeof scaleOrOptions === 'number' ? { scale: scaleOrOptions } : scaleOrOptions;
}

function resolveBlockCropOptions(
  block: PositionedMineruBlock,
  baseOptions: PdfBlockCropOptions,
): PdfBlockCropOptions {
  if (baseOptions.scaleByBlockType === true && baseOptions.blockType === undefined) {
    return {
      ...baseOptions,
      blockType: block.type,
    };
  }
  return baseOptions;
}

function buildCropCacheKey(
  sourceKey: string,
  block: PositionedMineruBlock,
  cropOptions: PdfBlockCropOptions,
): string {
  const effectiveBaseScale = resolveEffectiveBaseScale(cropOptions);
  const format: PdfBlockCropFormat = cropOptions.format ?? 'png';
  const normalizedQuality = format === 'png' ? 1 : normalizeCropQuality(cropOptions.quality);
  const normalizedPadding = cropOptions.padding ?? 6;
  const normalizedMaxPixels =
    typeof cropOptions.maxPixels === 'number' &&
    Number.isFinite(cropOptions.maxPixels) &&
    cropOptions.maxPixels > 0
      ? cropOptions.maxPixels
      : MAX_CROP_CANVAS_PIXELS;

  // A reparse can reuse block IDs while moving or resizing their PDF regions.
  return JSON.stringify([
    sourceKey,
    block.blockId,
    block.pageIndex,
    block.bbox,
    block.bboxCoordinateSystem,
    block.bboxPageSize,
    effectiveBaseScale,
    format,
    normalizedQuality,
    normalizedPadding,
    normalizedMaxPixels,
  ]);
}

function getOrCreatePdfDocEntry(source: PdfSource, sourceKey: string): CachedPdfDocEntry | null {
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
  return cachedEntry;
}

async function withBorrowedPdfPage<T>(
  source: PdfSource,
  sourceKey: string,
  pageIndex: number,
  task: (page: PdfPageProxy) => Promise<T>,
  signal?: AbortSignal,
): Promise<T | null> {
  if (signal?.aborted) {
    return null;
  }

  const cachedEntry = getOrCreatePdfDocEntry(source, sourceKey);
  if (!cachedEntry) {
    return null;
  }

  const releaseBorrow = pdfDocCache.acquire(sourceKey);
  let pdfDoc: PDFDocumentProxy | null = null;

  try {
    pdfDoc = await cachedEntry.promise;
    cachedEntry.doc = pdfDoc;
    pdfDocCache.set(sourceKey, cachedEntry, {
      bytes: estimatePdfDocumentBytes(pdfDoc),
    });

    if (signal?.aborted) {
      return null;
    }

    const pageNumber = pageIndex + 1;
    if (pageNumber < 1 || pageNumber > pdfDoc.numPages) {
      return null;
    }

    const page = await pdfDoc.getPage(pageNumber);
    try {
      if (signal?.aborted) {
        return null;
      }
      return await task(page);
    } finally {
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
}

async function renderBlockCropOnPage(
  page: PdfPageProxy,
  unscaledViewport: { width: number; height: number },
  block: PositionedMineruBlock,
  cropOptions: PdfBlockCropOptions,
  signal?: AbortSignal,
): Promise<string | null> {
  if (signal?.aborted || !isValidBBox(block.bbox)) {
    return null;
  }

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
  if (!plan || signal?.aborted) {
    return null;
  }

  const viewport = page.getViewport({ scale: plan.effectiveScale });
  let finalCanvas: HTMLCanvasElement | null = null;

  try {
    if (signal?.aborted) {
      return null;
    }

    finalCanvas = document.createElement('canvas');
    finalCanvas.width = plan.canvasWidth;
    finalCanvas.height = plan.canvasHeight;

    const finalCtx = finalCanvas.getContext('2d', { alpha: false });
    if (!finalCtx || signal?.aborted) {
      return null;
    }

    finalCtx.fillStyle = '#ffffff';
    finalCtx.fillRect(0, 0, finalCanvas.width, finalCanvas.height);

    const renderTask = page.render({
      canvasContext: finalCtx,
      viewport,
      transform: plan.transform,
      background: '#ffffff',
    });

    const onAbort = () => {
      try {
        if (typeof renderTask.cancel === 'function') {
          renderTask.cancel();
        }
      } catch {
        // Ignore PDF.js render cancellation errors.
      }
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return null;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      await renderTask.promise;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }

    if (signal?.aborted) {
      return null;
    }

    const format: PdfBlockCropFormat = cropOptions.format ?? 'png';
    return encodeCropCanvasDataUrl(finalCanvas, format, cropOptions.quality);
  } finally {
    if (finalCanvas) {
      finalCanvas.width = 0;
      finalCanvas.height = 0;
    }
  }
}

export async function getPdfBlockCropDataUrl(
  source: PdfSource,
  block: PositionedMineruBlock,
  scaleOrOptions: number | PdfBlockCropOptions = DEFAULT_PREVIEW_CROP_SCALE,
): Promise<string | null> {
  if (!source || !block || !isValidBBox(block.bbox) || typeof document === 'undefined') {
    return null;
  }

  const baseOptions = normalizeCropOptionsInput(scaleOrOptions);
  const signal = baseOptions.signal;
  if (signal?.aborted) {
    return null;
  }

  const cropOptions = resolveBlockCropOptions(block, baseOptions);
  const sourceKey = getPdfSourceSignature(source) || 'default-pdf';
  const cacheKey = buildCropCacheKey(sourceKey, block, cropOptions);

  const cachedDataUrl = cropDataUrlCache.get(cacheKey);
  if (cachedDataUrl !== undefined) {
    return cachedDataUrl;
  }

  try {
    return await withBorrowedPdfPage(
      source,
      sourceKey,
      block.pageIndex,
      async (page) => {
        if (signal?.aborted) {
          return null;
        }
        const unscaledViewport = page.getViewport({ scale: 1.0 });
        const dataUrl = await renderBlockCropOnPage(
          page,
          unscaledViewport,
          block,
          cropOptions,
          signal,
        );
        if (dataUrl && !signal?.aborted) {
          cropDataUrlCache.set(cacheKey, dataUrl);
        }
        return signal?.aborted ? null : dataUrl;
      },
      signal,
    );
  } catch (error) {
    if (signal?.aborted) {
      return null;
    }
    console.error('Failed to render PDF block crop:', error);
    return null;
  }
}

export async function getPdfPageBlockCropDataUrls(
  source: PdfSource,
  pageIndex: number,
  blocks: readonly PositionedMineruBlock[],
  scaleOrOptions: number | PdfBlockCropOptions = DEFAULT_PREVIEW_CROP_SCALE,
): Promise<Map<string, string>> {
  const results = new Map<string, string>();
  const baseOptions = normalizeCropOptionsInput(scaleOrOptions);
  const signal = baseOptions.signal;

  if (
    signal?.aborted ||
    !source ||
    !Array.isArray(blocks) ||
    blocks.length === 0 ||
    !Number.isInteger(pageIndex) ||
    pageIndex < 0 ||
    typeof document === 'undefined'
  ) {
    return results;
  }

  const sourceKey = getPdfSourceSignature(source) || 'default-pdf';

  const missedBlocks: Array<{
    block: PositionedMineruBlock;
    cropOptions: PdfBlockCropOptions;
    cacheKey: string;
  }> = [];

  for (const block of blocks) {
    if (signal?.aborted) {
      return results;
    }

    if (!block || block.pageIndex !== pageIndex || !isValidBBox(block.bbox)) {
      continue;
    }

    const cropOptions = resolveBlockCropOptions(block, baseOptions);
    const cacheKey = buildCropCacheKey(sourceKey, block, cropOptions);
    const cachedDataUrl = cropDataUrlCache.get(cacheKey);
    if (cachedDataUrl !== undefined) {
      results.set(block.blockId, cachedDataUrl);
      continue;
    }

    missedBlocks.push({ block, cropOptions, cacheKey });
  }

  if (signal?.aborted || missedBlocks.length === 0) {
    return results;
  }

  try {
    await withBorrowedPdfPage(
      source,
      sourceKey,
      pageIndex,
      async (page) => {
        if (signal?.aborted) {
          return;
        }
        const unscaledViewport = page.getViewport({ scale: 1.0 });

        for (const item of missedBlocks) {
          if (signal?.aborted) {
            break;
          }

          const cachedDataUrl = cropDataUrlCache.get(item.cacheKey);
          if (cachedDataUrl !== undefined) {
            results.set(item.block.blockId, cachedDataUrl);
            continue;
          }

          try {
            const dataUrl = await renderBlockCropOnPage(
              page,
              unscaledViewport,
              item.block,
              item.cropOptions,
              signal,
            );
            if (signal?.aborted) {
              break;
            }
            if (dataUrl) {
              cropDataUrlCache.set(item.cacheKey, dataUrl);
              results.set(item.block.blockId, dataUrl);
            }
          } catch (blockError) {
            if (signal?.aborted) {
              break;
            }
            console.error(
              `Failed to render PDF block crop (${item.block.blockId}) on page ${pageIndex + 1}:`,
              blockError,
            );
          }
        }
      },
      signal,
    );
  } catch (error) {
    if (!signal?.aborted) {
      console.error(`Failed to render PDF page ${pageIndex + 1} block crops:`, error);
    }
  }

  return results;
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
