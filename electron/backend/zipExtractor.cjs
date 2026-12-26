const fsp = require('node:fs/promises');
const path = require('node:path');

const MAX_ZIP_ENTRY_COUNT = 5000;
const MAX_ZIP_ENTRY_BYTES = 512 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
const WINDOWS_RESERVED_BASENAMES = new Set([
  'con', 'prn', 'aux', 'nul',
  ...Array.from({ length: 9 }, (_, index) => `com${index + 1}`),
  ...Array.from({ length: 9 }, (_, index) => `lpt${index + 1}`),
]);

/** @param {unknown} value */
function isValidJsonText(value) {
  if (typeof value !== 'string') return false;
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * MinerU 云端下载的 zip 是外部输入：拒绝穿越、设备名、NTFS 数据流与超限解压。
 * @param {unknown} entryName
 */
function assertSafeZipEntryName(entryName) {
  const normalized = String(entryName ?? '').replace(/\\/g, '/');
  if (!normalized || normalized.includes('\0')) {
    throw new Error(`Illegal MinerU zip entry path: ${normalized}`);
  }
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`Illegal MinerU zip entry path: ${normalized}`);
  }

  for (const segment of normalized.split('/')) {
    if (!segment || segment === '.' || segment === '..') {
      throw new Error(`Illegal MinerU zip entry path: ${normalized}`);
    }
    if (segment.includes(':')) {
      throw new Error(`Illegal MinerU zip entry name (alternate data stream): ${normalized}`);
    }
    if (process.platform === 'win32' && /[. ]$/.test(segment)) {
      throw new Error(`Illegal MinerU zip entry name (trailing dot or space): ${normalized}`);
    }
    const baseName = segment.split('.')[0].toLowerCase();
    if (WINDOWS_RESERVED_BASENAMES.has(baseName)) {
      throw new Error(`Illegal MinerU zip entry name (reserved device name): ${normalized}`);
    }
  }

  return normalized;
}

/** @param {Buffer | string | null | undefined} bufferOrTailString */
function extractLayoutTailMetadata(bufferOrTailString) {
  const tail = Buffer.isBuffer(bufferOrTailString)
    ? bufferOrTailString.subarray(Math.max(0, bufferOrTailString.length - 512)).toString('utf8')
    : String(bufferOrTailString ?? '').slice(-512);
  /** @param {string} key */
  const readJsonValue = (key) => {
    const match = tail.match(new RegExp(`"${key}"\\s*:\\s*("(?:\\\\.|[^"\\\\])*"|true|false|null|-?\\d+(?:\\.\\d+)?)`));
    if (!match) return undefined;
    try {
      return JSON.parse(match[1]);
    } catch {
      return undefined;
    }
  };
  const backend = readJsonValue('_backend');
  const ocrEnable = readJsonValue('_ocr_enable');
  const version = readJsonValue('_version_name');
  return {
    mineruBackend: typeof backend === 'string' ? backend : undefined,
    mineruOcrEnable: typeof ocrEnable === 'boolean' ? ocrEnable : undefined,
    mineruVersion: typeof version === 'string' ? version : undefined,
  };
}

const MAX_IN_MEMORY_LAYOUT_PARSE_BYTES = 64 * 1024 * 1024;

/**
 * 从 layout.json 内存中提取页级元数据（页数、页尺寸及尾部引擎信息），不落盘 layout.json。
 * @param {Buffer | string | null | undefined} bufferOrString
 */
function extractLayoutPageMetadata(bufferOrString) {
  const tailMeta = extractLayoutTailMetadata(bufferOrString);
  const byteLength = Buffer.isBuffer(bufferOrString)
    ? bufferOrString.length
    : Buffer.byteLength(String(bufferOrString ?? ''), 'utf8');
  if (byteLength === 0 || byteLength > MAX_IN_MEMORY_LAYOUT_PARSE_BYTES) {
    return tailMeta;
  }

  try {
    const raw = Buffer.isBuffer(bufferOrString)
      ? bufferOrString.toString('utf8')
      : String(bufferOrString ?? '');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return tailMeta;
    }
    const pages = Array.isArray(parsed.pdf_info) ? parsed.pdf_info : null;
    const layoutPageSizes = pages
      ? pages.map((/** @type {any} */ page) => (
        Array.isArray(page?.page_size) && page.page_size.length >= 2
          && Number.isFinite(Number(page.page_size[0]))
          && Number.isFinite(Number(page.page_size[1]))
          ? [Number(page.page_size[0]), Number(page.page_size[1])]
          : null
      ))
      : undefined;
    return {
      mineruBackend: tailMeta.mineruBackend ?? (typeof parsed._backend === 'string' ? parsed._backend : undefined),
      mineruOcrEnable: tailMeta.mineruOcrEnable ?? (typeof parsed._ocr_enable === 'boolean' ? parsed._ocr_enable : undefined),
      mineruVersion: tailMeta.mineruVersion ?? (typeof parsed._version_name === 'string' ? parsed._version_name : undefined),
      ...(pages ? { layoutPageCount: pages.length, layoutPageSizes } : {}),
    };
  } catch {
    return tailMeta;
  }
}

/**
 * D2 缓存治理：判断是否为应跳过不落盘的 MinerU 调试/冗余产物。
 * @param {string} normalizedLower
 * @param {{ skipOriginPdf: boolean; keepDebugArtifacts: boolean }} options
 */
function shouldSkipMineruZipArtifact(normalizedLower, { skipOriginPdf, keepDebugArtifacts }) {
  if (skipOriginPdf && normalizedLower.endsWith('_origin.pdf')) {
    return true;
  }
  if (!keepDebugArtifacts) {
    if (
      normalizedLower.endsWith('_layout.pdf')
      || normalizedLower.endsWith('_spans.pdf')
      || normalizedLower.endsWith('_model.json')
    ) {
      return true;
    }
  }
  return false;
}

/**
 * @param {Buffer | Uint8Array} zipBytes
 * @param {string} extractDir
 * @param {{ skipOriginPdf?: boolean; keepDebugArtifacts?: boolean; maxTotalBytes?: number; maxEntryBytes?: number }} [options]
 */
async function readZipWithAdm(zipBytes, extractDir, options = {}) {
  const AdmZip = require('adm-zip');
  const zip = new AdmZip(Buffer.isBuffer(zipBytes) ? zipBytes : Buffer.from(zipBytes));
  const entries = zip.getEntries().filter((/** @type {any} */ entry) => !entry.isDirectory);

  if (entries.length > MAX_ZIP_ENTRY_COUNT) {
    throw new Error(`MinerU zip contains too many files: ${entries.length} > ${MAX_ZIP_ENTRY_COUNT}`);
  }

  const zipEntries = entries.map((/** @type {any} */ entry) => String(entry.entryName).replace(/\\/g, '/'));
  /** @type {string | null} */
  let contentListV2Text = null;
  /** @type {string | null} */
  let contentListV2Path = null;
  /** @type {string | null} */
  let contentListV1Text = null;
  /** @type {string | null} */
  let contentListV1Path = null;
  /** @type {string | null} */
  let middleJsonText = null;
  /** @type {string | null} */
  let markdownText = null;
  /** @type {string | null} */
  let middleJsonPath = null;
  /** @type {string | null} */
  let markdownPath = null;
  /** @type {string | null} */
  const layoutJsonPath = null;
  /** @type {{ normalized: string; outputPath: string; data: Buffer; text: string; isExact: boolean } | null} */
  let deferredMiddleJson = null;
  /** @type {{ normalized: string; data: Buffer } | null} */
  let deferredLayoutJson = null;
  /** @type {{ mineruBackend?: string; mineruOcrEnable?: boolean; mineruVersion?: string; layoutPageCount?: number; layoutPageSizes?: Array<[number, number] | null> }} */
  let layoutMetadata = {};
  const skipOriginPdf = options.skipOriginPdf !== false;
  const keepDebugArtifacts = options.keepDebugArtifacts === true;
  const maxTotalBytes = Number.isFinite(Number(options.maxTotalBytes)) && Number(options.maxTotalBytes) > 0
    ? Math.trunc(Number(options.maxTotalBytes))
    : MAX_ZIP_TOTAL_BYTES;
  const maxEntryBytes = Number.isFinite(Number(options.maxEntryBytes)) && Number(options.maxEntryBytes) > 0
    ? Math.trunc(Number(options.maxEntryBytes))
    : MAX_ZIP_ENTRY_BYTES;
  let declaredTotalBytes = 0;
  let actualTotalBytes = 0;
  /** @type {string[]} */
  const writtenPaths = [];

  await fsp.mkdir(extractDir, { recursive: true });

  try {
    for (const entry of entries) {
      const normalized = assertSafeZipEntryName(entry.entryName);
      const declaredSize = Number(entry.header?.size) || 0;
      const compressedSize = Number(entry.header?.compressedSize) || 0;
      const method = Number(entry.header?.method) || 0;

      if (declaredSize < 0 || compressedSize < 0) {
        throw new Error(`MinerU zip entry has invalid negative size: ${normalized}`);
      }
      if (declaredSize === 0 && compressedSize > 2) {
        // adm-zip omits zlib maxOutputLength when header.size === 0, enabling OOM zip bombs.
        throw new Error(`MinerU zip entry has suspicious zero declared size: ${normalized}`);
      }
      if (method === 0 && compressedSize !== declaredSize) {
        throw new Error(`MinerU zip stored entry size mismatch: ${normalized}`);
      }
      if (declaredSize > maxEntryBytes || compressedSize > maxEntryBytes) {
        throw new Error(`MinerU zip entry is too large: ${normalized} (${declaredSize} bytes)`);
      }
      declaredTotalBytes += declaredSize;
      if (declaredTotalBytes > maxTotalBytes) {
        throw new Error(
          `MinerU zip expands beyond ${maxTotalBytes} bytes; refusing to extract.`,
        );
      }

      const lower = normalized.toLowerCase();
      if (shouldSkipMineruZipArtifact(lower, { skipOriginPdf, keepDebugArtifacts })) {
        continue;
      }

      /** @type {Buffer} */
      const data = entry.getData();

      if (data.length > maxEntryBytes) {
        throw new Error(`MinerU zip entry is too large after extraction: ${normalized}`);
      }
      actualTotalBytes += data.length;
      if (actualTotalBytes > maxTotalBytes) {
        throw new Error(
          `MinerU zip expands beyond ${maxTotalBytes} bytes after extraction; refusing to extract.`,
        );
      }

      const isLayoutJson = lower.endsWith('layout.json');
      const isJson = lower.endsWith('.json');
      const isMarkdown = lower.endsWith('.md');
      const isExactMiddleJson = lower.endsWith('middle.json');
      const isMiddleJson = !isLayoutJson && isJson && (isExactMiddleJson || lower.includes('middle'));

      // D2: layout.json 仅在内存中提取所需页级/引擎元数据，不写入磁盘。
      if (isLayoutJson) {
        layoutMetadata = extractLayoutPageMetadata(data);
        deferredLayoutJson = { normalized, data };
        continue;
      }

      const outputPath = path.join(extractDir, normalized);

      // D2: middle.json 先暂存内存，仅在 content_list_v2.json 与 content_list.json 均缺失或损坏时才落盘。
      if (isMiddleJson) {
        if (!deferredMiddleJson || (isExactMiddleJson && !deferredMiddleJson.isExact)) {
          deferredMiddleJson = {
            normalized,
            outputPath,
            data,
            text: data.toString('utf8'),
            isExact: isExactMiddleJson,
          };
        }
        continue;
      }

      await fsp.mkdir(path.dirname(outputPath), { recursive: true });
      writtenPaths.push(outputPath);
      await fsp.writeFile(outputPath, data);

      const text = isJson || isMarkdown ? data.toString('utf8') : null;

      if (lower.endsWith('content_list_v2.json')) {
        contentListV2Text = text;
        contentListV2Path = outputPath;
      } else if (lower.endsWith('content_list.json') || (!contentListV1Text && lower.includes('content_list') && isJson)) {
        contentListV1Text = text;
        contentListV1Path = outputPath;
      }

      if (lower.endsWith('full.md') || (!markdownText && isMarkdown)) {
        markdownText = text;
        markdownPath = outputPath;
      }
    }

    const v2Valid = isValidJsonText(contentListV2Text);
    const v1Valid = isValidJsonText(contentListV1Text);
    const hasValidContentList = v2Valid || v1Valid;

    if (!hasValidContentList) {
      if (deferredMiddleJson) {
        await fsp.mkdir(path.dirname(deferredMiddleJson.outputPath), { recursive: true });
        writtenPaths.push(deferredMiddleJson.outputPath);
        await fsp.writeFile(deferredMiddleJson.outputPath, deferredMiddleJson.data);
        middleJsonText = deferredMiddleJson.text;
        middleJsonPath = deferredMiddleJson.outputPath;
      } else if (deferredLayoutJson) {
        if (deferredLayoutJson.data.length > maxEntryBytes) {
          throw new Error(`MinerU zip entry is too large after extraction: ${path.basename(deferredLayoutJson.normalized)}`);
        }
        const fallbackMiddlePath = path.join(extractDir, 'middle.json');
        await fsp.mkdir(path.dirname(fallbackMiddlePath), { recursive: true });
        writtenPaths.push(fallbackMiddlePath);
        await fsp.writeFile(fallbackMiddlePath, deferredLayoutJson.data);
        middleJsonText = deferredLayoutJson.data.toString('utf8');
        middleJsonPath = fallbackMiddlePath;
      }
    }
  } catch (error) {
    await Promise.allSettled(writtenPaths.map((filePath) => fsp.rm(filePath, { force: true })));
    throw error;
  }

  const contentJsonText = isValidJsonText(contentListV2Text)
    ? contentListV2Text
    : (isValidJsonText(contentListV1Text) ? contentListV1Text : (contentListV2Text ?? contentListV1Text));
  const contentJsonPath = isValidJsonText(contentListV2Text)
    ? contentListV2Path
    : (isValidJsonText(contentListV1Text) ? contentListV1Path : (contentListV2Path ?? contentListV1Path));

  return {
    contentJsonText,
    middleJsonText,
    markdownText,
    assetRootDir: extractDir,
    contentJsonPath,
    middleJsonPath,
    markdownPath,
    layoutJsonPath,
    zipEntries,
    ...layoutMetadata,
  };
}

module.exports = {
  assertSafeZipEntryName,
  extractLayoutPageMetadata,
  extractLayoutTailMetadata,
  isValidJsonText,
  readZipWithAdm,
  shouldSkipMineruZipArtifact,
};
