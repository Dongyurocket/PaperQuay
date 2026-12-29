'use strict';

/**
 * PDF 元数据预览（D4-13）。
 *
 * 渲染层不再把整份 PDF 以 base64 经 IPC 送过来再用 pdf.js 解析——那会在大文件上
 * 产生数倍内存的字符串搬运，且把 PDF 字节暴露在渲染进程。这里在**主进程**读文件、
 * 用 pdf.js 的 legacy 构建解析第 1 页，只回传很小的 JSON（元数据 + 首页文本行 +
 * 页数）。从完整首页提取 DOI，渲染层从候选行选择标题。
 *
 * 路径校验复用 fileCommands 的 pathPolicy：只允许已授权根目录/附件位置下的
 * 真实 `.pdf`，拒绝 UNC、设备路径、非 PDF、缺失文件与超大文件。
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { cleanString } = require('./utils.cjs');
const {
  createPathPolicy,
  hasUnsafePathSyntax,
  isUncPath,
} = require('./pathPolicy.cjs');
const { safeRealpathSync } = require('../shared/pathUtils.cjs');
const { resolvePdfJsAssetRoot } = require('../pdfJsAssets.cjs');
const { dehyphenateLineBreaks } = require('../../src/shared/typographyNormalize.cjs');

/** 首页预览只需解析第一页；上限防止误把超大扫描件整份读入内存。 */
const DEFAULT_MAX_PDF_PREVIEW_BYTES = 256 * 1024 * 1024;
/** 流式范围读取支持到文库导入上限（512 MiB），突破 64 MiB base64 IPC 限制。 */
const DEFAULT_MAX_PDF_STREAM_BYTES = 512 * 1024 * 1024;
/** pdf.js PDFDataRangeTransport 单次分片大小（64 KiB）。 */
const DEFAULT_PDF_RANGE_CHUNK_SIZE = 64 * 1024;
const MAX_OUTLINE_ITEMS = 5000;
const MAX_OUTLINE_DEPTH = 16;
const DEFAULT_HEALTH_PROBE_SAMPLE_PAGES = 5;
const MIN_HEALTH_PROBE_SAMPLE_PAGES = 1;
const MAX_HEALTH_PROBE_SAMPLE_PAGES = 20;
const HEALTH_PROBE_TEXT_PREVIEW_MAX_CHARS = 8000;

let pdfJsModulePromise = null;

function isExistingFile(candidate) {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function resolvePdfJsModulePath() {
  const candidates = [];

  try {
    candidates.push(require.resolve('pdfjs-dist/legacy/build/pdf.mjs'));
  } catch {
    // 开发/测试态通常安装依赖；打包态 pdfjs-dist 不在 asar 内。
  }

  // electron/backend -> electron -> 仓库根目录
  candidates.push(path.join(__dirname, '..', '..', 'node_modules', 'pdfjs-dist', 'legacy', 'build', 'pdf.mjs'));

  // 打包态：若构建把 legacy 构建复制到 resources/pdfjs，则从 extraResources 读取。
  try {
    if (process.resourcesPath) {
      candidates.push(path.join(process.resourcesPath, 'pdfjs', 'legacy', 'build', 'pdf.mjs'));
      candidates.push(path.join(process.resourcesPath, 'pdfjs', 'build', 'pdf.mjs'));
      candidates.push(path.join(process.resourcesPath, 'pdfjs', 'pdf.mjs'));
    }
  } catch {
    // process.resourcesPath 在纯 Node 测试环境可能不存在。
  }

  return candidates.find(isExistingFile) ?? null;
}

function loadPdfJs() {
  if (!pdfJsModulePromise) {
    const modulePath = resolvePdfJsModulePath();

    if (!modulePath) {
      return Promise.reject(new Error(
        'PDF parsing support is unavailable: pdfjs-dist legacy build was not found.',
      ));
    }

    pdfJsModulePromise = import(pathToFileURL(modulePath).href).catch((error) => {
      pdfJsModulePromise = null;
      throw error;
    });
  }

  return pdfJsModulePromise;
}

const { getElectronModule } = require('../shared/electronRuntime.cjs');

function resolveAssetRootAtRuntime() {
  const isPackaged = Boolean(getElectronModule()?.app?.isPackaged);

  return resolvePdfJsAssetRoot({
    isPackaged,
    resourcesPath: process.resourcesPath,
    appDir: path.join(__dirname, '..'),
  });
}

function optionalAssetDir(root, name) {
  if (!root) return undefined;
  const directory = path.join(root, name);

  try {
    return fs.statSync(directory).isDirectory() ? `${directory}${path.sep}` : undefined;
  } catch {
    return undefined;
  }
}

function normalizeWhitespace(value) {
  return String(value ?? '')
    .replace(/[\u00a0\u2000-\u200d\u202f\u205f\u3000]/g, ' ')
    .trim();
}

function estimatedItemRight(item) {
  if (item.width > 0) {
    return item.x + item.width;
  }

  return item.x + item.text.length * Math.max(item.height, 7) * 0.48;
}

function splitVisualRowByColumns(row) {
  const sorted = [...row].sort((left, right) => left.x - right.x);
  const groups = [];

  for (const item of sorted) {
    const current = groups[groups.length - 1];

    if (!current) {
      groups.push([item]);
      continue;
    }

    const previous = current[current.length - 1];
    const averageHeight =
      current.reduce((sum, value) => sum + Math.max(value.height, 0), 0) / Math.max(current.length, 1);
    const gap = item.x - estimatedItemRight(previous);
    const columnGapThreshold = Math.max(28, Math.min(96, averageHeight * 3.2));

    if (gap > columnGapThreshold) {
      groups.push([item]);
    } else {
      current.push(item);
    }
  }

  return groups;
}

function lineFromItems(items) {
  const sorted = [...items].sort((left, right) => left.x - right.x);
  const text = normalizeWhitespace(sorted.map((item) => item.text).join(' '));
  const x = sorted.reduce((min, item) => Math.min(min, item.x), Number.POSITIVE_INFINITY);
  const right = sorted.reduce(
    (max, item) => Math.max(max, estimatedItemRight(item)),
    Number.NEGATIVE_INFINITY,
  );
  const y = sorted.reduce((sum, item) => sum + item.y, 0) / sorted.length;
  const avgHeight = sorted.reduce((sum, item) => sum + item.height, 0) / Math.max(sorted.length, 1);
  const orderIndex = sorted.reduce(
    (min, item) => Math.min(min, item.orderIndex),
    Number.POSITIVE_INFINITY,
  );

  return {
    text,
    x: Number.isFinite(x) ? x : 0,
    y: Number.isFinite(y) ? y : 0,
    width: Number.isFinite(right) && Number.isFinite(x) ? Math.max(0, right - x) : 0,
    avgHeight: Number.isFinite(avgHeight) ? avgHeight : 0,
    orderIndex: Number.isFinite(orderIndex) ? orderIndex : 0,
  };
}

function isLowSignalLine(value) {
  const normalized = normalizeWhitespace(value);

  if (!normalized || normalized.length < 4 || normalized.length > 240) {
    return true;
  }

  return [
    /^https?:\/\//i,
    /www\./i,
    /中国知网/i,
    /\bcnki\b/i,
    /^doi\s*[:：]/i,
    /^摘要[:：]?$/i,
    /^abstract[:：]?$/i,
    /^关键词[:：]?$/i,
    /^key words?[:：]?$/i,
    /^中图分类号/i,
    /^收稿日期/i,
    /^基金项目/i,
  ].some((pattern) => pattern.test(normalized));
}

function collectPageLines(textContent) {
  const textItems = (Array.isArray(textContent?.items) ? textContent.items : [])
    .map((item, orderIndex) => ({
      text: typeof item.str === 'string' ? item.str : '',
      x: Array.isArray(item.transform) ? Number(item.transform[4] ?? 0) : 0,
      y: Array.isArray(item.transform) ? Number(item.transform[5] ?? 0) : 0,
      width: typeof item.width === 'number' ? item.width : 0,
      height: typeof item.height === 'number' ? item.height : 0,
      orderIndex,
    }))
    .filter((item) => item.text.trim());

  const sorted = [...textItems].sort((left, right) => {
    if (Math.abs(right.y - left.y) > 2.4) {
      return right.y - left.y;
    }

    return left.x - right.x;
  });

  const visualRows = [];

  for (const item of sorted) {
    const currentRow = visualRows[visualRows.length - 1];

    if (!currentRow) {
      visualRows.push([item]);
      continue;
    }

    const currentY =
      currentRow.reduce((sum, value) => sum + value.y, 0) / Math.max(currentRow.length, 1);

    if (Math.abs(currentY - item.y) <= 2.8) {
      currentRow.push(item);
    } else {
      visualRows.push([item]);
    }
  }

  return visualRows
    .flatMap(splitVisualRowByColumns)
    .map(lineFromItems)
    .sort((left, right) => {
      if (Math.abs(right.y - left.y) > 2.4) {
        return right.y - left.y;
      }

      return left.x - right.x;
    });
}

function metadataString(value) {
  return typeof value === 'string' ? value : '';
}

/**
 * 与渲染端 `summarySource.ts` 保持一致的 PDF.js 文本片段拼接逻辑，
 * 根据字形几何坐标和 `hasEOL` 决定是否补空格/换行。
 * @param {Array<any>} items
 * @returns {string}
 */
function joinPdfTextItems(items) {
  let text = '';
  /** @type {any} */
  let previous;
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item.str !== 'string') continue;
    if (previous && !/\s$/.test(text) && !/^\s/.test(item.str)) {
      const left = Array.isArray(previous.transform) ? previous.transform : null;
      const right = Array.isArray(item.transform) ? item.transform : null;
      const fontHeight = Math.max(
        previous.height || 0,
        Math.hypot(left?.[2] ?? 0, left?.[3] ?? 0),
        1,
      );
      const hasGeometry = left && right && Number.isFinite(left[4])
        && Number.isFinite(left[5]) && Number.isFinite(right[4])
        && Number.isFinite(right[5]) && Number.isFinite(previous.width);
      if (previous.hasEOL || (hasGeometry && (
        Math.abs(right[5] - left[5]) > fontHeight * 0.5
        || right[4] - (left[4] + previous.width) > fontHeight * 0.18
      ))) {
        text += ' ';
      }
    }
    text += item.str;
    if (item.hasEOL) text += '\n';
    if (item.str) previous = item;
  }
  return text;
}

/**
 * @param {string} text
 * @returns {string}
 */
function normalizeExtractedPageText(text) {
  return dehyphenateLineBreaks(String(text ?? '')).replace(/\s+/g, ' ').trim();
}

/**
 * 计算健康探测采样页码（1-based，去重升序）。
 * `samplePages === 5` 时与渲染端 `selectProbePageIndices` 保持完全一致。
 * @param {number} pageCount
 * @param {number} [samplePages]
 * @returns {number[]}
 */
function selectHealthProbePageNumbers(pageCount, samplePages = DEFAULT_HEALTH_PROBE_SAMPLE_PAGES) {
  if (!Number.isFinite(pageCount) || pageCount <= 0) return [];
  const total = Math.floor(pageCount);
  const clampedSample = Math.max(
    MIN_HEALTH_PROBE_SAMPLE_PAGES,
    Math.min(
      MAX_HEALTH_PROBE_SAMPLE_PAGES,
      Number.isFinite(samplePages) ? Math.floor(samplePages) : DEFAULT_HEALTH_PROBE_SAMPLE_PAGES,
    ),
  );

  if (total <= clampedSample) {
    return Array.from({ length: total }, (_, index) => index + 1);
  }

  if (clampedSample === 1) {
    return [1];
  }

  if (clampedSample === 5) {
    const indices = [
      0,
      1,
      Math.floor(total * 0.35),
      Math.floor(total * 0.65),
      total - 2,
    ].map((index) => Math.max(0, Math.min(total - 1, index)) + 1);
    return [...new Set(indices)].sort((left, right) => left - right);
  }

  const pages = new Set();
  for (let index = 0; index < clampedSample; index += 1) {
    const pageNumber = Math.round((index * (total - 1)) / (clampedSample - 1)) + 1;
    pages.add(Math.max(1, Math.min(total, pageNumber)));
  }
  return [...pages].sort((left, right) => left - right);
}

/**
 * 基于 `fs.promises.FileHandle` 实现 `pdfjs.PDFDataRangeTransport`：
 * 按需分片读取字节区间，避免将 64–512 MiB 大型教材整本读入内存或经 base64 IPC 搬运。
 *
 * @param {any} pdfjs
 * @param {import('node:fs/promises').FileHandle} fileHandle
 * @param {number} fileSize
 * @param {{ chunkSize?: number; onRangeRead?: (event: { begin: number; end: number; length: number }) => void }} [options]
 */
function createFileHandleRangeTransport(pdfjs, fileHandle, fileSize, options = {}) {
  const maxChunkBytes = Number.isInteger(options.chunkSize) && options.chunkSize > 0
    ? options.chunkSize
    : DEFAULT_PDF_RANGE_CHUNK_SIZE;
  const onRangeRead = typeof options.onRangeRead === 'function' ? options.onRangeRead : null;

  class FileHandleRangeTransport extends pdfjs.PDFDataRangeTransport {
    /** @param {number} length */
    constructor(length) {
      super(length, null);
      this._aborted = false;
      /** @type {Set<Promise<void>>} */
      this._pendingReads = new Set();
      this._stats = {
        rangeRequestCount: 0,
        bytesRead: 0,
        maxRequestBytes: 0,
      };
    }

    getStats() {
      return { ...this._stats };
    }

    /**
     * @param {number} begin
     * @param {number} end
     */
    requestDataRange(begin, end) {
      if (this._aborted) return;

      const safeBegin = Math.max(0, Math.min(this.length, Math.floor(begin)));
      const safeEnd = Math.max(safeBegin, Math.min(this.length, Math.floor(end)));
      const byteLength = safeEnd - safeBegin;

      this._stats.rangeRequestCount += 1;
      if (byteLength > this._stats.maxRequestBytes) {
        this._stats.maxRequestBytes = byteLength;
      }

      if (byteLength === 0) {
        // PDFDataTransportStream 在 requestDataRange 返回后才把 reader 推入队列，
        // 回调必须始终异步触发。
        const emptyRead = Promise.resolve().then(() => {
          if (!this._aborted) {
            this.onDataRange(begin, new Uint8Array(0));
          }
        });
        this._pendingReads.add(emptyRead);
        emptyRead.finally(() => this._pendingReads.delete(emptyRead));
        return;
      }

      const readPromise = (async () => {
        const target = new Uint8Array(byteLength);
        let filled = 0;

        while (filled < byteLength && !this._aborted) {
          const toRead = Math.min(maxChunkBytes, byteLength - filled);
          const { bytesRead } = await fileHandle.read(target, filled, toRead, safeBegin + filled);
          if (!bytesRead) break;
          filled += bytesRead;
        }

        if (this._aborted) return;

        const chunk = filled === byteLength ? target : target.slice(0, filled);
        this._stats.bytesRead += chunk.byteLength;
        if (onRangeRead) {
          onRangeRead({
            begin: safeBegin,
            end: safeBegin + chunk.byteLength,
            length: chunk.byteLength,
          });
        }
        this.onDataRange(begin, chunk);
      })().catch(() => {
        if (!this._aborted) {
          try {
            this.onDataRange(begin, new Uint8Array(0));
          } catch {
            // Range reader 可能已在文档销毁时取消。
          }
        }
      });

      this._pendingReads.add(readPromise);
      readPromise.finally(() => this._pendingReads.delete(readPromise));
    }

    abort() {
      this._aborted = true;
    }

    async drainPendingReads() {
      this._aborted = true;
      if (this._pendingReads.size > 0) {
        await Promise.allSettled([...this._pendingReads]);
      }
    }
  }

  return new FileHandleRangeTransport(fileSize);
}

/**
 * 解析 PDF.js 原生目录树并递归解析目标页码（1-based，无法解析时为 null）。
 * @param {any} pdfDocument
 * @param {any[] | null | undefined} rawOutline
 * @returns {Promise<Array<{ title: string; pageNumber: number | null; items: any[] }>>}
 */
async function resolvePdfOutlineTree(pdfDocument, rawOutline) {
  if (!Array.isArray(rawOutline) || rawOutline.length === 0) {
    return [];
  }

  const pageCount = Number.isInteger(pdfDocument?.numPages) ? pdfDocument.numPages : 0;
  /** @type {Map<string, number | null>} */
  const namedDestCache = new Map();
  /** @type {Map<string, number | null>} */
  const refPageCache = new Map();
  let visitedCount = 0;

  /**
   * @param {any} explicitDest
   * @returns {Promise<number | null>}
   */
  async function resolveExplicitDest(explicitDest) {
    if (!Array.isArray(explicitDest) || explicitDest.length === 0) {
      return null;
    }
    const targetRef = explicitDest[0];
    if (typeof targetRef === 'number' && Number.isInteger(targetRef)) {
      if (targetRef >= 0 && (pageCount === 0 || targetRef < pageCount)) {
        return targetRef + 1;
      }
      return null;
    }
    if (!targetRef || typeof targetRef !== 'object') {
      return null;
    }

    const cacheKey = Number.isInteger(targetRef.num) && Number.isInteger(targetRef.gen)
      ? `${targetRef.num}:${targetRef.gen}`
      : null;
    if (cacheKey && refPageCache.has(cacheKey)) {
      return refPageCache.get(cacheKey) ?? null;
    }

    let resolved = null;
    try {
      const pageIndex = await pdfDocument.getPageIndex(targetRef);
      if (typeof pageIndex === 'number' && Number.isInteger(pageIndex) && pageIndex >= 0) {
        if (pageCount === 0 || pageIndex < pageCount) {
          resolved = pageIndex + 1;
        }
      }
    } catch {
      resolved = null;
    }

    if (cacheKey) {
      refPageCache.set(cacheKey, resolved);
    }
    return resolved;
  }

  /**
   * @param {unknown} dest
   * @returns {Promise<number | null>}
   */
  async function resolveDestination(dest) {
    if (!dest) return null;
    if (typeof dest === 'string') {
      if (namedDestCache.has(dest)) {
        return namedDestCache.get(dest) ?? null;
      }
      let resolved = null;
      try {
        const explicit = await pdfDocument.getDestination(dest);
        resolved = await resolveExplicitDest(explicit);
      } catch {
        resolved = null;
      }
      namedDestCache.set(dest, resolved);
      return resolved;
    }
    if (Array.isArray(dest)) {
      return resolveExplicitDest(dest);
    }
    return null;
  }

  /**
   * @param {any[]} nodes
   * @param {number} depth
   * @returns {Promise<Array<{ title: string; pageNumber: number | null; items: any[] }>>}
   */
  async function walk(nodes, depth) {
    if (!Array.isArray(nodes) || nodes.length === 0 || depth > MAX_OUTLINE_DEPTH) {
      return [];
    }

    /** @type {Array<{ title: string; pageNumber: number | null; items: any[] }>} */
    const result = [];
    for (const node of nodes) {
      if (visitedCount >= MAX_OUTLINE_ITEMS) {
        break;
      }
      if (!node || typeof node !== 'object') {
        continue;
      }

      const title = normalizeWhitespace(typeof node.title === 'string' ? node.title : '').replace(/\s+/g, ' ').trim();
      const rawChildren = Array.isArray(node.items) ? node.items : [];
      if (!title && rawChildren.length === 0) {
        continue;
      }

      visitedCount += 1;
      const pageNumber = await resolveDestination(node.dest);
      const items = rawChildren.length > 0 && depth < MAX_OUTLINE_DEPTH
        ? await walk(rawChildren, depth + 1)
        : [];

      result.push({
        title,
        pageNumber,
        items,
      });
    }
    return result;
  }

  return walk(rawOutline, 1);
}

/**
 * @param {{
 *   appPaths?: Record<string, any>;
 *   approvedReadPaths?: Set<string>;
 *   approvedWritePaths?: Set<string>;
 *   store?: any;
 *   pathPolicy?: any;
 *   pdfMetadataPreviewMaxBytes?: number;
 *   pdfStreamMaxBytes?: number;
 *   pdfRangeChunkSize?: number;
 *   onRangeRead?: (event: { begin: number; end: number; length: number }) => void;
 * }} [context]
 */
function createPdfReader(context = {}) {
  const { appPaths = {}, approvedWritePaths = new Set(), store } = context;
  const pathPolicy = context.pathPolicy ?? createPathPolicy({
    appPaths,
    store,
    approvedReadPaths: context.approvedReadPaths ?? new Set(),
    approvedWritePaths,
  });
  const requestedMaxBytes = Number(context.pdfMetadataPreviewMaxBytes);
  const maxBytes = Number.isFinite(requestedMaxBytes) && requestedMaxBytes > 0
    ? requestedMaxBytes
    : DEFAULT_MAX_PDF_PREVIEW_BYTES;
  const requestedStreamMaxBytes = Number(context.pdfStreamMaxBytes);
  const maxStreamBytes = Number.isFinite(requestedStreamMaxBytes) && requestedStreamMaxBytes > 0
    ? requestedStreamMaxBytes
    : DEFAULT_MAX_PDF_STREAM_BYTES;
  const requestedChunkSize = Number(context.pdfRangeChunkSize);
  const rangeChunkSize = Number.isInteger(requestedChunkSize) && requestedChunkSize > 0
    ? requestedChunkSize
    : DEFAULT_PDF_RANGE_CHUNK_SIZE;

  /**
   * 校验并规范化待读取 PDF 路径（pathPolicy + safeRealpathSync，禁止裸 fs.realpathSync）。
   * @param {unknown} filePath
   * @returns {string}
   */
  function resolveAuthorizedPdfPath(filePath) {
    const raw = cleanString(filePath);

    if (!raw) {
      throw new Error('PDF path cannot be empty');
    }

    if (isUncPath(raw) || hasUnsafePathSyntax(raw)) {
      throw new Error(`PDF path is not allowed: ${raw}`);
    }

    if (path.extname(raw).toLowerCase() !== '.pdf') {
      throw new Error(`Only .pdf files are supported: ${raw}`);
    }

    pathPolicy.assertReadAllowed(raw);

    const absolutePath = path.resolve(raw);
    let resolvedPath;
    try {
      resolvedPath = safeRealpathSync(absolutePath);
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        /** @type {Error & { code?: string }} */
        const notFound = new Error(`PDF file not found: ${raw}`);
        notFound.code = 'PDF_NOT_FOUND';
        throw notFound;
      }
      throw error;
    }

    if (path.extname(resolvedPath).toLowerCase() !== '.pdf') {
      throw new Error(`Only .pdf files are supported: ${raw}`);
    }

    // 二次校验解析后的真实路径，防止符号链接指向未授权根目录之外。
    pathPolicy.assertReadAllowed(resolvedPath);
    return resolvedPath;
  }

  /**
   * 通过 FileHandle + PDFDataRangeTransport 打开本地 PDF，在 finally 中可靠销毁文档并关闭句柄。
   * @template T
   * @param {unknown} filePath
   * @param {(ctx: { pdfDocument: any; fileSizeBytes: number; transport: any }) => Promise<T>} task
   * @returns {Promise<T>}
   */
  async function withStreamedPdfDocument(filePath, task) {
    const resolvedPath = resolveAuthorizedPdfPath(filePath);
    /** @type {import('node:fs/promises').FileHandle | null} */
    let fileHandle = null;
    /** @type {any} */
    let transport = null;
    /** @type {any} */
    let loadingTask = null;
    /** @type {any} */
    let pdfDocument = null;

    try {
      try {
        fileHandle = await fsp.open(resolvedPath, 'r');
      } catch (error) {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
          /** @type {Error & { code?: string }} */
          const notFound = new Error(`PDF file not found: ${cleanString(filePath)}`);
          notFound.code = 'PDF_NOT_FOUND';
          throw notFound;
        }
        throw error;
      }

      const stat = await fileHandle.stat();
      if (!stat.isFile()) {
        throw new Error(`PDF path is not a file: ${cleanString(filePath)}`);
      }
      if (stat.size <= 0) {
        throw new Error(`PDF file is empty: ${cleanString(filePath)}`);
      }
      if (stat.size > maxStreamBytes) {
        throw new Error(
          `PDF file is too large for streaming read: ${stat.size} bytes exceeds the ${maxStreamBytes}-byte limit`,
        );
      }

      const pdfjs = await loadPdfJs();
      const assetRoot = resolveAssetRootAtRuntime();
      transport = createFileHandleRangeTransport(pdfjs, fileHandle, stat.size, {
        chunkSize: rangeChunkSize,
        onRangeRead: context.onRangeRead,
      });
      loadingTask = pdfjs.getDocument({
        range: transport,
        length: stat.size,
        rangeChunkSize,
        disableAutoFetch: true,
        disableStream: true,
        disableRange: false,
        cMapPacked: true,
        cMapUrl: optionalAssetDir(assetRoot, 'cmaps'),
        standardFontDataUrl: optionalAssetDir(assetRoot, 'standard_fonts'),
        useSystemFonts: true,
        stopAtErrors: false,
        fontExtraProperties: true,
        isEvalSupported: false,
        verbosity: 0,
      });

      pdfDocument = await loadingTask.promise;
      return await task({ pdfDocument, fileSizeBytes: stat.size, transport });
    } finally {
      try {
        if (pdfDocument) {
          await pdfDocument.destroy();
        } else if (loadingTask) {
          await loadingTask.destroy?.();
        }
      } catch {
        // 释放失败不应掩盖解析结果或原始错误。
      }

      if (transport) {
        await transport.drainPendingReads().catch(() => {});
      }

      if (fileHandle) {
        await fileHandle.close().catch(() => {});
      }
    }
  }

/**
 * @param {unknown} box
 * @returns {[number, number, number, number] | null}
 */
function normalizePdfBox(box) {
  if (!Array.isArray(box) || box.length !== 4) return null;
  const values = box.map((item) => Number(item));
  return values.every((item) => Number.isFinite(item))
    ? /** @type {[number, number, number, number]} */ ([values[0], values[1], values[2], values[3]])
    : null;
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function normalizePdfRotation(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return ((Math.trunc(num) % 360) + 360) % 360;
}

  /**
   * @param {{ path?: string; startPage?: number; endPage?: number; maxPages?: number; includeGeometry?: boolean }} [args]
   */
  async function extractTextPages({ path: filePath, startPage, endPage, maxPages, includeGeometry = false } = {}) {
    return withStreamedPdfDocument(filePath, async ({ pdfDocument }) => {
      const pageCount = Number.isInteger(pdfDocument.numPages) ? pdfDocument.numPages : 0;
      const normalizedStart = Number.isInteger(startPage) && /** @type {number} */ (startPage) >= 1
        ? /** @type {number} */ (startPage)
        : 1;

      if (pageCount <= 0 || normalizedStart > pageCount) {
        return {
          pageCount,
          startPage: normalizedStart,
          endPage: 0,
          hasMore: false,
          pages: [],
        };
      }

      let effectiveEnd = Number.isInteger(endPage) && /** @type {number} */ (endPage) >= 1
        ? Math.min(/** @type {number} */ (endPage), pageCount)
        : pageCount;

      if (Number.isInteger(maxPages) && /** @type {number} */ (maxPages) >= 1) {
        effectiveEnd = Math.min(effectiveEnd, normalizedStart + /** @type {number} */ (maxPages) - 1);
      }

      if (effectiveEnd < normalizedStart) {
        return {
          pageCount,
          startPage: normalizedStart,
          endPage: normalizedStart - 1,
          hasMore: false,
          pages: [],
        };
      }

      const shouldIncludeGeometry = includeGeometry === true;
      const rawPageLabels = shouldIncludeGeometry
        ? await pdfDocument.getPageLabels?.().catch(() => null)
        : null;

      /** @type {Array<{ pageNumber: number; text: string; charCount: number; width?: number; height?: number; rotation?: number; mediaBox?: [number, number, number, number] | null; cropBox?: [number, number, number, number] | null; pageLabel?: string | null }>} */
      const pages = [];
      for (let pageNumber = normalizedStart; pageNumber <= effectiveEnd; pageNumber += 1) {
        const page = await pdfDocument.getPage(pageNumber);
        try {
          const textContent = await page.getTextContent();
          const text = normalizeExtractedPageText(joinPdfTextItems(textContent?.items ?? []));
          if (!shouldIncludeGeometry) {
            pages.push({
              pageNumber,
              text,
              charCount: text.length,
            });
            continue;
          }

          // Strict 1-based pageNumber -> 0-based pageIndex boundary conversion.
          const pageIndex = pageNumber - 1;
          const viewBox = normalizePdfBox(page.view);
          const mediaBox = normalizePdfBox(page.mediaBox)
            ?? (viewBox ? /** @type {[number, number, number, number]} */ ([...viewBox]) : null);
          const cropBox = normalizePdfBox(page.cropBox)
            ?? (viewBox ? /** @type {[number, number, number, number]} */ ([...viewBox]) : null);
          const rotation = normalizePdfRotation(page.rotate);
          const viewport = typeof page.getViewport === 'function' ? page.getViewport({ scale: 1 }) : null;
          const activeBox = cropBox ?? mediaBox;
          const rawWidth = activeBox ? Math.abs(activeBox[2] - activeBox[0]) : 0;
          const rawHeight = activeBox ? Math.abs(activeBox[3] - activeBox[1]) : 0;
          const rotatedQuarterTurn = rotation === 90 || rotation === 270;
          const width = Number.isFinite(viewport?.width)
            ? Number(viewport.width)
            : (rotatedQuarterTurn ? rawHeight : rawWidth);
          const height = Number.isFinite(viewport?.height)
            ? Number(viewport.height)
            : (rotatedQuarterTurn ? rawWidth : rawHeight);
          const rawLabel = Array.isArray(rawPageLabels) ? rawPageLabels[pageIndex] : null;
          const pageLabel = typeof rawLabel === 'string' && rawLabel.trim() ? rawLabel.trim() : null;

          pages.push({
            pageNumber,
            text,
            charCount: text.length,
            width,
            height,
            rotation,
            mediaBox,
            cropBox,
            pageLabel,
          });
        } finally {
          page.cleanup?.();
        }
      }

      return {
        pageCount,
        startPage: normalizedStart,
        endPage: effectiveEnd,
        hasMore: effectiveEnd < pageCount,
        pages,
      };
    });
  }

  /**
   * @param {{ path?: string }} [args]
   */
  async function extractOutline({ path: filePath } = {}) {
    return withStreamedPdfDocument(filePath, async ({ pdfDocument }) => {
      const pageCount = Number.isInteger(pdfDocument.numPages) ? pdfDocument.numPages : 0;
      const rawOutline = await pdfDocument.getOutline().catch(() => null);
      const outline = await resolvePdfOutlineTree(pdfDocument, rawOutline);
      return {
        pageCount,
        outline,
      };
    });
  }

  /**
   * @param {{ path?: string; samplePages?: number }} [args]
   */
  async function probeHealth({ path: filePath, samplePages } = {}) {
    return withStreamedPdfDocument(filePath, async ({ pdfDocument, fileSizeBytes }) => {
      const pageCount = Number.isInteger(pdfDocument.numPages) ? pdfDocument.numPages : 0;
      const pageNumbers = selectHealthProbePageNumbers(pageCount, samplePages);
      /** @type {Array<{ pageNumber: number; charCount: number; textPreview: string }>} */
      const pages = [];
      let totalSampledChars = 0;
      let emptySampledPages = 0;

      for (const pageNumber of pageNumbers) {
        const page = await pdfDocument.getPage(pageNumber);
        try {
          const textContent = await page.getTextContent();
          const rawText = (Array.isArray(textContent?.items) ? textContent.items : [])
            .map((/** @type {any} */ item) => (typeof item?.str === 'string' ? item.str : ''))
            .filter(Boolean)
            .join(' ');
          const charCount = [...rawText.replace(/\s/gu, '')].length;
          totalSampledChars += charCount;
          if (charCount === 0) {
            emptySampledPages += 1;
          }
          pages.push({
            pageNumber,
            charCount,
            textPreview: rawText.slice(0, HEALTH_PROBE_TEXT_PREVIEW_MAX_CHARS),
          });
        } finally {
          page.cleanup?.();
        }
      }

      const sampledPages = pages.length;
      const avgCharsPerPage = sampledPages > 0 ? totalSampledChars / sampledPages : 0;

      return {
        pageCount,
        sampledPages,
        totalSampledChars,
        avgCharsPerPage,
        emptySampledPages,
        fileSizeBytes,
        pages,
      };
    });
  }

  async function readMetadataPreview(filePath) {
    const raw = cleanString(filePath);

    if (!raw) {
      throw new Error('PDF path cannot be empty');
    }

    if (isUncPath(raw) || hasUnsafePathSyntax(raw)) {
      throw new Error(`PDF path is not allowed: ${raw}`);
    }

    if (path.extname(raw).toLowerCase() !== '.pdf') {
      throw new Error(`Only .pdf files can be previewed: ${raw}`);
    }

    pathPolicy.assertReadAllowed(raw);

    const absolutePath = path.resolve(raw);
    let stat;

    try {
      stat = await fsp.stat(absolutePath);
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        /** @type {Error & { code?: string }} */
        const notFound = new Error(`PDF file not found: ${raw}`);
        notFound.code = 'PDF_NOT_FOUND';
        throw notFound;
      }

      throw error;
    }

    if (!stat.isFile()) {
      throw new Error(`PDF path is not a file: ${raw}`);
    }

    if (stat.size > maxBytes) {
      throw new Error(
        `PDF file is too large for metadata preview: ${stat.size} bytes exceeds the ${maxBytes}-byte limit`,
      );
    }

    const data = await fsp.readFile(absolutePath);
    const pdfjs = await loadPdfJs();
    const assetRoot = resolveAssetRootAtRuntime();
    const loadingTask = pdfjs.getDocument({
      data: new Uint8Array(data),
      // Mirror the renderer's PDF.js compatibility options so text geometry
      // (and therefore the title/author/DOI heuristics) stays the same.
      cMapPacked: true,
      cMapUrl: optionalAssetDir(assetRoot, 'cmaps'),
      standardFontDataUrl: optionalAssetDir(assetRoot, 'standard_fonts'),
      useSystemFonts: true,
      stopAtErrors: false,
      fontExtraProperties: true,
      isEvalSupported: false,
      verbosity: 0,
    });

    let pdfDocument = null;

    try {
      pdfDocument = await loadingTask.promise;
      const metadata = await pdfDocument.getMetadata().catch(() => null);
      const info = metadata?.info ?? {};
      const firstPage = await pdfDocument.getPage(1);
      let lines = [];

      try {
        const textContent = await firstPage.getTextContent();
        lines = collectPageLines(textContent);
      } finally {
        firstPage.cleanup?.();
      }

      const firstPageText = normalizeWhitespace(lines.map((line) => line.text).join(' '));
      const detectedDoi = firstPageText.match(/\b10\.\d{4,9}\/[-._;()/:A-Z0-9]+\b/i)?.[0] ?? null;
      return {
        numPages: pdfDocument.numPages,
        info: {
          title: metadataString(info.Title),
          author: metadataString(info.Author),
          subject: metadataString(info.Subject),
          keywords: metadataString(info.Keywords),
          creationDate: metadataString(info.CreationDate),
          modDate: metadataString(info.ModDate),
        },
        firstPageText,
        detectedDoi,
        lines: lines.filter((line) => !isLowSignalLine(line.text)),
      };
    } finally {
      try {
        if (pdfDocument) {
          await pdfDocument.destroy();
        } else {
          await loadingTask.destroy?.();
        }
      } catch {
        // 释放失败不应掩盖解析结果或原始错误。
      }
    }
  }

  function inspectAttachment(file) {
    return withStreamedPdfDocument(file, async ({ pdfDocument }) => {
      const info = (await pdfDocument.getMetadata().catch(() => null))?.info || {};
      const first = await pdfDocument.getPage(1);
      try {
        const lines = collectPageLines(await first.getTextContent());
        const title = metadataString(info.Title) || lines.find(line => !isLowSignalLine(line.text))?.text || null;
        const head = lines.map(line => line.text).join(' ').split(/\breferences\b|参考文献/i)[0];
        const doi = [title, info.Subject, info.Keywords, head].join(' ').match(/\b10\.\d{4,9}\/[-._;()/:a-z0-9]+\b/i)?.[0] ?? null;
        return { pageCount: pdfDocument.numPages, title, doi };
      } finally {
        first.cleanup?.();
      }
    });
  }
  return { inspectAttachment, readMetadataPreview, extractTextPages, extractOutline, probeHealth };
}

/** @param {Parameters<typeof createPdfReader>[0]} [context] */
function createPdfMetadataCommands(context = {}) {
  const { readMetadataPreview, extractTextPages, extractOutline, probeHealth } = createPdfReader(context);
  return {
    /** @param {{ path?: string }} [args] */
    async pdf_read_metadata_preview({ path: filePath } = {}) {
      return readMetadataPreview(filePath);
    },
    /** @param {{ path?: string; startPage?: number; endPage?: number; maxPages?: number; includeGeometry?: boolean }} [args] */
    async pdf_extract_text_pages(args = {}) {
      return extractTextPages(args);
    },
    /** @param {{ path?: string }} [args] */
    async pdf_extract_outline(args = {}) {
      return extractOutline(args);
    },
    /** @param {{ path?: string; samplePages?: number }} [args] */
    async pdf_health_probe(args = {}) {
      return probeHealth(args);
    },
  };
}

module.exports = {
  DEFAULT_MAX_PDF_PREVIEW_BYTES,
  DEFAULT_MAX_PDF_STREAM_BYTES,
  DEFAULT_PDF_RANGE_CHUNK_SIZE,
  createFileHandleRangeTransport,
  createPdfMetadataCommands,
  createPdfReader,
  resolvePdfOutlineTree,
  selectHealthProbePageNumbers,
  // 导出纯函数便于单测校验与渲染层一致的行切分行为。
  collectPageLines,
  joinPdfTextItems,
  normalizeExtractedPageText,
  normalizeWhitespace,
};
