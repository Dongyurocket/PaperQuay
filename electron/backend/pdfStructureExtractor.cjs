'use strict';

/**
 * Streaming PDF.js & MinerU structure input extractor (Tier 1 & Tier 2 pre-lock I/O).
 *
 * Architectural invariants:
 * - ALWAYS executes OUTSIDE `withPaperRagLock` and SQLite transactions.
 * - Loads the PDF.js runtime dynamically via `electron/pdfJsAssets.cjs` + `import(pathToFileURL(...))`.
 * - Uses streaming `FileHandleRangeTransport` so large 500 MiB textbooks never read full bytes into RAM.
 * - Calls `page.cleanup()` after every single page in `finally`.
 * - NEVER embeds forbidden bundle path literals.
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const {
  formatPdfJsAssetDirUrl,
  resolvePdfJsRuntime: resolvePdfJsRuntimeFromAssets,
} = require('../pdfJsAssets.cjs');
const {
  DEFAULT_MAX_PDF_STREAM_BYTES,
  DEFAULT_PDF_RANGE_CHUNK_SIZE,
  createFileHandleRangeTransport,
  resolvePdfOutlineTree,
} = require('./pdfMetadataCommands.cjs');
const {
  buildMineruHeadings,
  buildMineruTableBboxes,
  extractTextFromMineruBlock,
  flattenRawMineruJsonToBlocks,
} = require('../../src/shared/ragChunker.cjs');
const { evaluatePdfOutlineTrust } = require('../../src/shared/longDocOutline.cjs');
const {
  detectTocPageRanges,
  parseAndAlignPrintedToc,
} = require('./rag/printedTocParser.cjs');

/** @type {Map<string, Promise<any>>} */
const pdfJsRuntimePromises = new Map();

/**
 * @param {{ dataDir?: string | null }} [options]
 */
function resolveRuntime(options = {}) {
  return resolvePdfJsRuntimeFromAssets({
    baseDir: __dirname,
    appDir: path.join(__dirname, '..'),
    dataDir: options?.dataDir ?? null,
  });
}

/**
 * @param {{ dataDir?: string | null }} [options]
 */
function loadPdfJsDynamic(options = {}) {
  const runtime = resolveRuntime(options);
  const modulePath = runtime.pdfModulePath;
  if (!modulePath) {
    return Promise.reject(new Error('PDF structure runtime is unavailable.'));
  }
  let pending = pdfJsRuntimePromises.get(modulePath);
  if (!pending) {
    pending = import(pathToFileURL(modulePath).href).catch((error) => {
      pdfJsRuntimePromises.delete(modulePath);
      throw error;
    });
    pdfJsRuntimePromises.set(modulePath, pending);
  }
  return pending.then((pdfjs) => ({ pdfjs, runtime }));
}

/**
 * Open a PDF via streaming `FileHandleRangeTransport` and guarantee clean teardown.
 *
 * @template T
 * @param {string} pdfPath
 * @param {(ctx: { pdfDocument: any; pageCount: number; fileSizeBytes: number }) => Promise<T>} task
 * @param {{ dataDir?: string | null; maxBytes?: number; rangeChunkSize?: number; onRangeRead?: (event: { begin: number; end: number; length: number }) => void }} [options]
 * @returns {Promise<T>}
 */
async function withStreamingPdf(pdfPath, task, options = {}) {
  const resolvedPath = path.resolve(String(pdfPath ?? '').trim());
  if (!resolvedPath) {
    throw new Error('PDF path is required');
  }
  const stat = await fsp.stat(resolvedPath);
  const maxBytes = Number.isInteger(options?.maxBytes) && options.maxBytes > 0
    ? options.maxBytes
    : DEFAULT_MAX_PDF_STREAM_BYTES;
  if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) {
    throw new Error(`Invalid or oversized PDF file: ${stat.size} bytes`);
  }

  const { pdfjs, runtime } = await loadPdfJsDynamic({ dataDir: options?.dataDir ?? null });
  const fileHandle = await fsp.open(resolvedPath, 'r');
  /** @type {any} */
  let transport = null;
  /** @type {any} */
  let loadingTask = null;
  /** @type {any} */
  let pdfDocument = null;

  try {
    transport = createFileHandleRangeTransport(pdfjs, fileHandle, stat.size, {
      chunkSize: options?.rangeChunkSize ?? DEFAULT_PDF_RANGE_CHUNK_SIZE,
      onRangeRead: options?.onRangeRead,
    });
    const cMapUrl = formatPdfJsAssetDirUrl(runtime.cmapsDir);
    const standardFontDataUrl = formatPdfJsAssetDirUrl(runtime.standardFontsDir);
    loadingTask = pdfjs.getDocument({
      range: transport,
      length: stat.size,
      ...(cMapUrl ? { cMapUrl, cMapPacked: true } : {}),
      ...(standardFontDataUrl ? { standardFontDataUrl } : {}),
      disableFontFace: true,
      isEvalSupported: false,
      useSystemFonts: false,
      stopAtErrors: false,
    });
    pdfDocument = await loadingTask.promise;
    const pageCount = Number.isInteger(pdfDocument?.numPages) ? pdfDocument.numPages : 0;
    return await task({ pdfDocument, pageCount, fileSizeBytes: stat.size });
  } finally {
    try {
      await pdfDocument?.destroy?.();
    } catch {
      // Ignore teardown errors.
    }
    try {
      await loadingTask?.destroy?.();
    } catch {
      // Ignore teardown errors.
    }
    try {
      await transport?.drainPendingReads?.();
    } catch {
      // Ignore transport teardown errors.
    }
    try {
      await fileHandle.close();
    } catch {
      // Ignore close errors.
    }
  }
}

/**
 * Group PDF.js `textContent.items` into sorted visual lines with `(x, y, width, height, fontSize)`.
 * @param {any} textContent
 * @returns {Array<{ text: string; x: number; y: number; width: number; height: number; fontSize: number }>}
 */
function groupTextContentToVisualLines(textContent) {
  const rawItems = Array.isArray(textContent?.items) ? textContent.items : [];
  /** @type {Array<{ text: string; x: number; y: number; width: number; height: number; fontSize: number }>} */
  const items = [];
  for (const item of rawItems) {
    const str = typeof item?.str === 'string' ? item.str : '';
    if (!str.trim()) continue;
    const tr = Array.isArray(item?.transform) ? item.transform : null;
    const x = tr ? Number(tr[4] ?? 0) : 0;
    const y = tr ? Number(tr[5] ?? 0) : 0;
    const fontSize = tr ? Math.hypot(Number(tr[2] ?? 0), Number(tr[3] ?? 0)) : 0;
    const height = Math.max(Number(item?.height ?? 0), fontSize, 0);
    const width = Math.max(Number(item?.width ?? 0), 0);
    items.push({ text: str, x, y, width, height, fontSize: fontSize || height });
  }

  items.sort((a, b) => (Math.abs(b.y - a.y) > 2.6 ? b.y - a.y : a.x - b.x));

  /** @type {Array<typeof items>} */
  const rows = [];
  for (const item of items) {
    const currentRow = rows[rows.length - 1];
    if (!currentRow) {
      rows.push([item]);
      continue;
    }
    const avgY = currentRow.reduce((sum, cur) => sum + cur.y, 0) / currentRow.length;
    if (Math.abs(avgY - item.y) <= 2.8) {
      currentRow.push(item);
    } else {
      rows.push([item]);
    }
  }

  return rows
    .map((row) => {
      const sorted = [...row].sort((a, b) => a.x - b.x);
      let text = '';
      for (let i = 0; i < sorted.length; i += 1) {
        const cur = sorted[i];
        if (i > 0) {
          const prev = sorted[i - 1];
          const gap = cur.x - (prev.x + prev.width);
          const spaceThreshold = Math.max(1.5, (prev.fontSize || 8) * 0.2);
          if (gap > spaceThreshold && !/\s$/.test(text) && !/^\s/.test(cur.text)) {
            text += ' ';
          }
        }
        text += cur.text;
      }
      const cleaned = text.replace(/[\u00a0\u2000-\u200d\u202f\u205f\u3000]/g, ' ').replace(/\s+/g, ' ').trim();
      const x = sorted[0].x;
      const right = sorted.reduce((max, item) => Math.max(max, item.x + item.width), x);
      const y = sorted.reduce((sum, item) => sum + item.y, 0) / sorted.length;
      const height = sorted.reduce((max, item) => Math.max(max, item.height), 0);
      const fontSize = sorted.reduce((max, item) => Math.max(max, item.fontSize), 0);
      return {
        text: cleaned,
        x: Number(x.toFixed(2)),
        y: Number(y.toFixed(2)),
        width: Number(Math.max(0, right - x).toFixed(2)),
        height: Number(height.toFixed(2)),
        fontSize: Number(fontSize.toFixed(2)),
      };
    })
    .filter((line) => line.text.length > 0);
}

/**
 * Fast streaming extraction of PDF native outline bookmarks and PDF page labels.
 * Reads zero page content streams (typically 5–200 ms even on 1,400-page books).
 *
 * @param {string} pdfPath
 * @param {{ dataDir?: string | null; maxBytes?: number; rangeChunkSize?: number; onRangeRead?: (event: { begin: number; end: number; length: number }) => void }} [options]
 * @returns {Promise<{ pageCount: number; outline: Array<any>; pageLabels: Array<string | null> | null }>}
 */
async function extractPdfOutlineAndLabels(pdfPath, options = {}) {
  return withStreamingPdf(pdfPath, async ({ pdfDocument, pageCount }) => {
    const rawOutline = await pdfDocument.getOutline().catch(() => null);
    const outline = await resolvePdfOutlineTree(pdfDocument, rawOutline);
    const rawLabels = await pdfDocument.getPageLabels().catch(() => null);
    const pageLabels = Array.isArray(rawLabels)
      ? rawLabels.map((lbl) => (typeof lbl === 'string' && lbl.trim() ? lbl.trim() : null))
      : null;
    return {
      pageCount,
      outline,
      pageLabels,
    };
  }, options);
}

/**
 * Stream-extract visual text lines from the front pages of a PDF (default
 * `min(35, max(12, floor(pageCount / 5)))` pages). Calls `page.cleanup()` after every page.
 *
 * @param {string} pdfPath
 * @param {{
 *   maxPages?: number;
 *   dataDir?: string | null;
 *   signal?: AbortSignal;
 *   maxBytes?: number;
 *   rangeChunkSize?: number;
 *   onRangeRead?: (event: { begin: number; end: number; length: number }) => void;
 * }} [options]
 * @returns {Promise<{ pageCount: number; pages: Array<{ pageIndex: number; pageNumber: number; lines: Array<{ text: string; x: number; y: number; width: number; height: number; fontSize: number }> }> }>}
 */
async function extractFrontPagesVisualLines(pdfPath, options = {}) {
  return withStreamingPdf(pdfPath, async ({ pdfDocument, pageCount }) => {
    const computedMax = Math.min(35, Math.max(12, Math.floor(pageCount / 5)));
    const targetMax = Number.isInteger(options?.maxPages) && options.maxPages > 0
      ? Math.min(pageCount, options.maxPages)
      : Math.min(pageCount, computedMax);

    /** @type {Array<{ pageIndex: number; pageNumber: number; lines: Array<{ text: string; x: number; y: number; width: number; height: number; fontSize: number }> }>} */
    const pages = [];
    for (let pageNumber = 1; pageNumber <= targetMax; pageNumber += 1) {
      if (options?.signal?.aborted) break;
      const page = await pdfDocument.getPage(pageNumber);
      try {
        const textContent = await page.getTextContent();
        const lines = groupTextContentToVisualLines(textContent);
        pages.push({
          pageIndex: pageNumber - 1,
          pageNumber,
          lines,
        });
      } finally {
        page.cleanup?.();
      }
    }

    return {
      pageCount,
      pages,
    };
  }, options);
}

/**
 * Load MinerU blocks from a cache directory (`content_list_v2.json`, `content_list.json`, or `middle.json`).
 * @param {string | null | undefined} mineruDir
 * @returns {Array<any> | null}
 */
function loadMineruBlocksFromDir(mineruDir) {
  if (!mineruDir || typeof mineruDir !== 'string') return null;
  const dir = mineruDir.trim();
  if (!dir) return null;
  const candidates = [
    path.join(dir, 'content_list_v2.json'),
    path.join(dir, 'content_list.json'),
    path.join(dir, 'middle.json'),
  ];
  for (const candidate of candidates) {
    try {
      if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) continue;
      const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      const blocks = flattenRawMineruJsonToBlocks(parsed);
      if (blocks.length > 0) return blocks;
    } catch {
      // Try next candidate file.
    }
  }
  return null;
}

/**
 * Build synthetic front-page line groups from MinerU blocks (zero PDF.js I/O fallback
 * for scanned books where PDF.js text layer is empty, or cheap TOC-range detection).
 *
 * @param {Array<any>} blocks
 * @param {number} maxPages
 */
function buildFrontPagesFromMineruBlocks(blocks, maxPages = 35) {
  /** @type {Map<number, Array<{ text: string; x?: number }>>} */
  const byPage = new Map();
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (!block || !Number.isInteger(block.pageIndex) || block.pageIndex < 0 || block.pageIndex >= maxPages) {
      continue;
    }
    const rawText = extractTextFromMineruBlock(block);
    if (!rawText) continue;
    const x = Array.isArray(block.bbox) && block.bbox.length === 4 && Number.isFinite(Number(block.bbox[0]))
      ? Number(block.bbox[0])
      : undefined;
    const lines = rawText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const list = byPage.get(block.pageIndex) ?? [];
    for (const text of lines) {
      list.push(x !== undefined ? { text, x } : { text });
    }
    byPage.set(block.pageIndex, list);
  }
  return [...byPage.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([pageIndex, lines]) => ({
      pageIndex,
      pageNumber: pageIndex + 1,
      lines,
    }));
}

/**
 * High-level pre-lock structure extractor combining:
 * 1. Streaming PDF native outline + pageLabels (`extractPdfOutlineAndLabels`)
 * 2. MinerU headings with preserved `bbox` + wrap-corrected `lineHeight` + `tableBboxes`
 * 3. Conditional Tier 2 printed TOC parsing ONLY when bookmarks are absent/junk-suspected
 *    AND `pageCount >= 40` (`min(35, max(12, floor(pageCount / 5)))` pages).
 *
 * MUST be invoked strictly outside `withPaperRagLock` and SQLite transactions.
 *
 * @param {{
 *   pdfPath?: string | null;
 *   mineruDir?: string | null;
 *   mineruBlocks?: Array<any> | null;
 *   mineruHeadings?: Array<any> | null;
 *   tableBboxes?: Array<any> | null;
 *   pageCount?: number | null;
 *   dataDir?: string | null;
 *   appPaths?: { dataDir?: string | null } | null;
 *   signal?: AbortSignal;
 * }} [input]
 */
async function extractStructureInputsForDocument(input = {}) {
  const dataDir = input?.dataDir ?? input?.appPaths?.dataDir ?? null;
  const pdfPath = typeof input?.pdfPath === 'string' && input.pdfPath.trim() ? input.pdfPath.trim() : null;
  const pdfExists = Boolean(pdfPath && (() => {
    try {
      return fs.statSync(pdfPath).isFile();
    } catch {
      return false;
    }
  })());

  /** @type {Array<any>} */
  let pdfOutline = [];
  /** @type {Array<string | null> | null} */
  let pageLabels = null;
  let resolvedPageCount = Number.isInteger(input?.pageCount) && input.pageCount > 0 ? input.pageCount : 0;

  // Step 1: Fast streaming PDF outline + pageLabels (zero page streams read).
  if (pdfExists && pdfPath && !input?.signal?.aborted) {
    try {
      const extracted = await extractPdfOutlineAndLabels(pdfPath, { dataDir });
      if (Array.isArray(extracted.outline)) pdfOutline = extracted.outline;
      pageLabels = extracted.pageLabels;
      if (extracted.pageCount > resolvedPageCount) {
        resolvedPageCount = extracted.pageCount;
      }
    } catch {
      // Fall through cleanly to MinerU / chunk signals if PDF cannot be opened.
    }
  }

  // Step 2: Load MinerU blocks / headings (with bbox + lineHeight) and tableBboxes.
  const effectiveBlocks = Array.isArray(input?.mineruBlocks) && input.mineruBlocks.length > 0
    ? input.mineruBlocks
    : loadMineruBlocksFromDir(input?.mineruDir);
  const effectiveHeadings = Array.isArray(input?.mineruHeadings) && input.mineruHeadings.length > 0
    ? input.mineruHeadings
    : (effectiveBlocks ? buildMineruHeadings(effectiveBlocks) : undefined);
  const effectiveTableBboxes = Array.isArray(input?.tableBboxes) && input.tableBboxes.length > 0
    ? input.tableBboxes
    : (effectiveBlocks ? buildMineruTableBboxes(effectiveBlocks) : undefined);

  if (effectiveBlocks) {
    for (const block of effectiveBlocks) {
      if (Number.isInteger(block?.pageIndex) && block.pageIndex + 1 > resolvedPageCount) {
        resolvedPageCount = block.pageIndex + 1;
      }
    }
  }

  // Step 3: Evaluate Tier 1 bookmark trust; extract front-page visual lines ONLY when
  // bookmarks are absent or junk-suspected (`IGNORE`) AND `pageCount >= 40`.
  const trustCheck = pdfOutline.length > 0
    ? evaluatePdfOutlineTrust(pdfOutline, resolvedPageCount)
    : { trust: 'IGNORE', rejectionReason: 'no_pdf_outline' };

  /** @type {any} */
  let printedToc = null;
  /** @type {Array<{ startPage: number; endPage: number }>} */
  let tocPageRanges = [];

  const needPrintedToc = trustCheck.trust === 'IGNORE' && resolvedPageCount >= 40 && !input?.signal?.aborted;
  if (needPrintedToc) {
    const frontPageLimit = Math.min(35, Math.max(12, Math.floor(resolvedPageCount / 5)));
    /** @type {Array<any>} */
    let frontPages = [];

    if (pdfExists && pdfPath) {
      try {
        const visual = await extractFrontPagesVisualLines(pdfPath, {
          maxPages: frontPageLimit,
          dataDir,
          signal: input?.signal,
        });
        if (visual.pages.some((p) => p.lines.length >= 3)) {
          frontPages = visual.pages;
        }
      } catch {
        // Fallback to MinerU front blocks below.
      }
    }

    if (frontPages.length === 0 && effectiveBlocks) {
      frontPages = buildFrontPagesFromMineruBlocks(effectiveBlocks, frontPageLimit);
    }

    if (frontPages.length > 0) {
      const aligned = parseAndAlignPrintedToc({
        frontPages,
        bodyHeadings: effectiveHeadings ?? [],
        pageLabels,
        pageCount: resolvedPageCount,
        maxFrontPages: frontPageLimit,
      });
      tocPageRanges = aligned.tocPageRanges;
      if (aligned.entries.length >= 3) {
        printedToc = aligned;
      }
    }
  } else if (effectiveBlocks) {
    // Cheap zero-PDF.js TOC page-range detection from MinerU front blocks for Tier 3 exclusion.
    const mineruFront = buildFrontPagesFromMineruBlocks(effectiveBlocks, Math.min(35, resolvedPageCount || 35));
    if (mineruFront.length > 0) {
      const detected = detectTocPageRanges(mineruFront);
      tocPageRanges = detected.tocPageRanges;
    }
  }

  return {
    pdfOutline,
    pageLabels,
    mineruHeadings: effectiveHeadings,
    tableBboxes: effectiveTableBboxes,
    printedToc,
    tocPageRanges,
    pageCount: resolvedPageCount || null,
    pdfOutlineTrust: trustCheck.trust,
    pdfOutlineRejectionReason: trustCheck.rejectionReason ?? null,
  };
}

module.exports = {
  extractFrontPagesVisualLines,
  extractPdfOutlineAndLabels,
  extractStructureInputsForDocument,
  groupTextContentToVisualLines,
};
