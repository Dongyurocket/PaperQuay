import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist';
import type { PDFDocumentLoadingTask, PDFDocumentProxy } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { useEffect, useState } from 'react';

import type { BBox, PdfSource, PositionedMineruBlock } from '../../types/reader';
import { bboxToRect, isValidBBox } from '../../utils/bbox';
import {
  ByteBudgetLruCache,
  DEFAULT_CROP_CACHE_BUDGET_BYTES,
  DEFAULT_PDF_DOC_CACHE_BUDGET_BYTES,
  estimateDataUrlBytes,
  estimatePdfDocumentBytes,
} from '../reader/readerResourceBudget';
import { buildPdfJsDocumentInit, getPdfSourceSignature } from './pdfDocumentSource';
import {
  isPdfLifecycleCancellation,
  releasePdfDocument,
  releasePdfLoadingTask,
  resolveBBoxBaseSize,
} from './pdfViewerUtils';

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
  activePageNumber?: number;
  skipCache?: boolean;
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

interface ActivePdfDocRegistration {
  token: symbol;
  doc: PDFDocumentProxy;
}

const activePdfDocRegistry = new Map<string, ActivePdfDocRegistration[]>();

function resolveActivePdfRegistryKey(sourceOrKey: PdfSource | string): string {
  if (typeof sourceOrKey === 'string') {
    const trimmed = sourceOrKey.trim();
    return trimmed || 'default-pdf';
  }
  return getPdfSourceSignature(sourceOrKey) || 'default-pdf';
}

function isActivePdfProxyUsable(doc: PDFDocumentProxy | null | undefined): doc is PDFDocumentProxy {
  if (!doc || typeof doc.getPage !== 'function') {
    return false;
  }

  const candidate = doc as PDFDocumentProxy & {
    destroyed?: boolean;
    _transport?: {
      destroyed?: boolean;
      messageHandler?: unknown;
    };
  };

  if (candidate.destroyed === true) {
    return false;
  }

  if (candidate._transport) {
    return !candidate._transport.destroyed && Boolean(candidate._transport.messageHandler);
  }

  return true;
}

/**
 * 注册主渲染器当前活跃的 PDFDocumentProxy，使局部切片渲染优先借用主文档实例，
 * 避免为长书重复打开第二份 1,100 页 PDF。支持同一文档多窗格并发登记（引用栈）。
 */
export function registerActivePdfDocumentProxy(
  sourceOrKey: PdfSource | string,
  doc: PDFDocumentProxy,
): () => void {
  if (!doc) {
    return () => {};
  }

  const sourceKey = resolveActivePdfRegistryKey(sourceOrKey);
  const token = Symbol(sourceKey);
  const stack = activePdfDocRegistry.get(sourceKey) ?? [];
  stack.push({ token, doc });
  activePdfDocRegistry.set(sourceKey, stack);

  let unregistered = false;
  return () => {
    if (unregistered) {
      return;
    }
    unregistered = true;
    const currentStack = activePdfDocRegistry.get(sourceKey);
    if (!currentStack) {
      return;
    }
    const nextStack = currentStack.filter((entry) => entry.token !== token);
    if (nextStack.length === 0) {
      activePdfDocRegistry.delete(sourceKey);
    } else {
      activePdfDocRegistry.set(sourceKey, nextStack);
    }
  };
}

function getActivePdfDocumentProxy(sourceKey: string): PDFDocumentProxy | null {
  const stack = activePdfDocRegistry.get(sourceKey);
  if (!stack || stack.length === 0) {
    return null;
  }

  for (let index = stack.length - 1; index >= 0; index -= 1) {
    const candidate = stack[index]?.doc;
    if (isActivePdfProxyUsable(candidate)) {
      return candidate;
    }
  }

  return null;
}

const cropDataUrlCache = new ByteBudgetLruCache<string>({
  maxBytes: DEFAULT_CROP_CACHE_BUDGET_BYTES,
  computeBytes: (url) => estimateDataUrlBytes(url),
});

const pdfDocCache = new ByteBudgetLruCache<CachedPdfDocEntry>({
  maxBytes: DEFAULT_PDF_DOC_CACHE_BUDGET_BYTES,
  keepAtLeastOne: true,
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
    activeDocRegistrySize: activePdfDocRegistry.size,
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
  activePageNumber?: number,
): Promise<T | null> {
  if (signal?.aborted) {
    return null;
  }

  const pageNumber = pageIndex + 1;
  const activeDoc = getActivePdfDocumentProxy(sourceKey);
  if (activeDoc) {
    if (pageNumber < 1 || pageNumber > activeDoc.numPages) {
      return null;
    }

    let activePage: PdfPageProxy | null = null;
    try {
      activePage = await activeDoc.getPage(pageNumber);
    } catch (activeError) {
      if (signal?.aborted) {
        return null;
      }
      if (!isPdfLifecycleCancellation(activeError)) {
        throw activeError;
      }
      // 主文档在并发切页/卸载过程中销毁时，无缝回退到独立缓存路径。
      activePage = null;
    }

    if (activePage) {
      const shouldCleanupBorrowedPage =
        typeof activePageNumber === 'number'
        && Number.isFinite(activePageNumber)
        && Math.abs(pageNumber - activePageNumber) > 5;
      try {
        if (signal?.aborted) {
          return null;
        }
        // 借用主阅读器文档页：近邻页保留主视图共享状态，远离当前页(>5页)的页在裁剪后清理，避免长书裁剪泄漏解码内存。
        return await task(activePage);
      } finally {
        if (shouldCleanupBorrowedPage) {
          try {
            if (typeof activePage.cleanup === 'function') {
              activePage.cleanup();
            }
          } catch {
            // Ignore PDF.js page cleanup errors during teardown.
          }
        }
      }
    }
  }

  const cachedEntry = getOrCreatePdfDocEntry(source, sourceKey);
  if (!cachedEntry) {
    return null;
  }

  pdfDocCache.pinKey(sourceKey);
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

  const cachedDataUrl = baseOptions.skipCache ? undefined : cropDataUrlCache.get(cacheKey);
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
        if (dataUrl && !signal?.aborted && !baseOptions.skipCache) {
          cropDataUrlCache.set(cacheKey, dataUrl);
        }
        return signal?.aborted ? null : dataUrl;
      },
      signal,
      cropOptions.activePageNumber,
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
    const cachedDataUrl = baseOptions.skipCache ? undefined : cropDataUrlCache.get(cacheKey);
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

          const cachedDataUrl = baseOptions.skipCache ? undefined : cropDataUrlCache.get(item.cacheKey);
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
              if (!baseOptions.skipCache) cropDataUrlCache.set(item.cacheKey, dataUrl);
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
      baseOptions.activePageNumber,
    );
  } catch (error) {
    if (!signal?.aborted) {
      console.error(`Failed to render PDF page ${pageIndex + 1} block crops:`, error);
    }
  }

  return results;
}

export interface PdfNormalizedCropRegion {
  pageIndex: number;
  /** Normalized [0..1] coordinates relative to rendered page dimensions. */
  left: number;
  top: number;
  width: number;
  height: number;
}

export function normalizedRegionToBBox(region: PdfNormalizedCropRegion): BBox {
  const clamp = (value: number) => Math.min(1000, Math.max(0, Math.round(value * 1000)));
  const x1 = clamp(region.left);
  const y1 = clamp(region.top);
  const x2 = clamp(region.left + region.width);
  const y2 = clamp(region.top + region.height);
  return [
    Math.min(x1, x2),
    Math.min(y1, y2),
    Math.max(x1, x2),
    Math.max(y1, y2),
  ];
}

export async function getPdfRegionCropDataUrl(
  source: PdfSource,
  region: PdfNormalizedCropRegion,
  scaleOrOptions: number | PdfBlockCropOptions = DEFAULT_AI_CROP_SCALE,
): Promise<string | null> {
  if (
    !source ||
    !Number.isInteger(region.pageIndex) ||
    region.pageIndex < 0 ||
    region.width <= 0 ||
    region.height <= 0 ||
    typeof document === 'undefined'
  ) {
    return null;
  }

  const bbox = normalizedRegionToBBox(region);
  if (!isValidBBox(bbox)) {
    return null;
  }

  const baseOptions = normalizeCropOptionsInput(scaleOrOptions);
  const cropOptions: PdfBlockCropOptions = {
    ...baseOptions,
    padding: baseOptions.padding ?? 0,
  };
  const syntheticBlock: PositionedMineruBlock = {
    blockId: `area-crop-p${region.pageIndex}-${bbox.join('-')}`,
    type: 'image',
    content: '',
    pageIndex: region.pageIndex,
    blockIndex: 0,
    bbox,
    bboxCoordinateSystem: 'normalized-1000',
  };

  return getPdfBlockCropDataUrl(source, syntheticBlock, cropOptions);
}

/**
 * Fallback region cropper for in-memory PDFs (when `source` is null and only `pdfData` was rendered).
 * Crops directly from the page's rendered `.canvasWrapper canvas` without CSS filter distortion.
 */
export function cropRenderedPageCanvasDataUrl(
  pageElement: HTMLElement | null,
  region: PdfNormalizedCropRegion,
  format: PdfBlockCropFormat = 'png',
  quality = DEFAULT_AI_CROP_QUALITY,
): string | null {
  if (!pageElement || typeof document === 'undefined' || region.width <= 0 || region.height <= 0) {
    return null;
  }

  const sourceCanvas = pageElement.querySelector<HTMLCanvasElement>('.canvasWrapper canvas');
  if (!sourceCanvas || sourceCanvas.width <= 0 || sourceCanvas.height <= 0) {
    return null;
  }

  const sx = Math.max(0, Math.floor(region.left * sourceCanvas.width));
  const sy = Math.max(0, Math.floor(region.top * sourceCanvas.height));
  const sw = Math.min(sourceCanvas.width - sx, Math.max(1, Math.round(region.width * sourceCanvas.width)));
  const sh = Math.min(sourceCanvas.height - sy, Math.max(1, Math.round(region.height * sourceCanvas.height)));

  if (sw <= 0 || sh <= 0) {
    return null;
  }

  const canvas = document.createElement('canvas');
  canvas.width = sw;
  canvas.height = sh;
  try {
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) {
      return null;
    }
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, sw, sh);
    ctx.drawImage(sourceCanvas, sx, sy, sw, sh, 0, 0, sw, sh);
    return encodeCropCanvasDataUrl(canvas, format, quality);
  } finally {
    canvas.width = 0;
    canvas.height = 0;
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
