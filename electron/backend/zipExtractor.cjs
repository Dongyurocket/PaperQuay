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

/**
 * @param {Buffer | Uint8Array} zipBytes
 * @param {string} extractDir
 * @param {{ skipOriginPdf?: boolean; maxTotalBytes?: number; maxEntryBytes?: number }} [options]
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
  let contentJsonText = null;
  /** @type {string | null} */
  let middleJsonText = null;
  /** @type {string | null} */
  let markdownText = null;
  /** @type {string | null} */
  let contentJsonPath = null;
  /** @type {string | null} */
  let middleJsonPath = null;
  /** @type {string | null} */
  let markdownPath = null;
  /** @type {string | null} */
  let layoutJsonPath = null;
  /** @type {{ mineruBackend?: string; mineruOcrEnable?: boolean; mineruVersion?: string }} */
  let layoutTailMetadata = {};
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
      if (options.skipOriginPdf === true && lower.endsWith('_origin.pdf')) {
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
      if (isLayoutJson) {
        layoutJsonPath = path.join(extractDir, normalized);
        layoutTailMetadata = extractLayoutTailMetadata(data);
      }

      const outputPath = path.join(extractDir, normalized);
      await fsp.mkdir(path.dirname(outputPath), { recursive: true });
      writtenPaths.push(outputPath);
      await fsp.writeFile(outputPath, data);

      const text = !isLayoutJson && (isJson || isMarkdown) ? data.toString('utf8') : null;

      if (lower.endsWith('content_list_v2.json') || (!contentJsonText && lower.includes('content_list') && isJson)) {
        contentJsonText = text;
        contentJsonPath = outputPath;
      }

      if (lower.endsWith('middle.json') || (!middleJsonText && lower.includes('middle') && isJson)) {
        middleJsonText = text;
        middleJsonPath = outputPath;
      }

      if (lower.endsWith('full.md') || (!markdownText && isMarkdown)) {
        markdownText = text;
        markdownPath = outputPath;
      }
    }
  } catch (error) {
    await Promise.allSettled(writtenPaths.map((filePath) => fsp.rm(filePath, { force: true })));
    throw error;
  }

  if (
    !middleJsonText
    && layoutJsonPath
    && (contentJsonText == null || !isValidJsonText(contentJsonText))
  ) {
    const layoutStat = await fsp.stat(layoutJsonPath);
    if (layoutStat.size > maxEntryBytes) {
      throw new Error(`MinerU zip entry is too large after extraction: ${path.basename(layoutJsonPath)}`);
    }
    middleJsonText = await fsp.readFile(layoutJsonPath, 'utf8');
    middleJsonPath = layoutJsonPath;
  }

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
    ...layoutTailMetadata,
  };
}

module.exports = {
  assertSafeZipEntryName,
  extractLayoutTailMetadata,
  isValidJsonText,
  readZipWithAdm,
};
