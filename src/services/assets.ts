import { readLocalBinaryFile, readMineruAssetBytes } from './desktop.ts';
import { bytesToDataUrl, guessMimeTypeFromPath } from '../utils/files.ts';
import {
  ByteBudgetLruCache,
  estimateDataUrlBytes,
} from '../features/reader/readerResourceBudget.ts';

export const MINERU_ASSET_CACHE_MAX_BYTES = 64 * 1024 * 1024;
export const MINERU_ASSET_CACHE_MAX_ITEMS = 80;

interface CachedMineruAsset {
  url: string;
  bytes: number;
  isBlobUrl: boolean;
}

interface InFlightMineruAsset {
  promise: Promise<string>;
  cancelled: boolean;
}

const localAssetUrlCache = new Map<string, Promise<string>>();
const mineruAssetInFlight = new Map<string, InFlightMineruAsset>();
const mineruAssetUrlCache = new ByteBudgetLruCache<CachedMineruAsset>({
  maxBytes: MINERU_ASSET_CACHE_MAX_BYTES,
  maxEntries: MINERU_ASSET_CACHE_MAX_ITEMS,
  keepAtLeastOne: true,
  computeBytes: (entry) => entry.bytes,
});

function canUseObjectUrl(): boolean {
  return (
    typeof Blob !== 'undefined' &&
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function'
  );
}

function revokeBlobUrl(url: string): void {
  if (
    url.startsWith('blob:') &&
    typeof URL !== 'undefined' &&
    typeof URL.revokeObjectURL === 'function'
  ) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Ignore revoke errors in partial/mocked environments.
    }
  }
}

function bytesToAssetUrl(
  bytes: Uint8Array,
  mimeType: string,
): { url: string; isBlobUrl: boolean } {
  if (canUseObjectUrl()) {
    const blob = new Blob([bytes as BlobPart], { type: mimeType });
    return { url: URL.createObjectURL(blob), isBlobUrl: true };
  }
  return { url: bytesToDataUrl(bytes, mimeType), isBlobUrl: false };
}

function estimateAssetBytes(bytes: Uint8Array, url: string, isBlobUrl: boolean): number {
  if (isBlobUrl) {
    return bytes.byteLength;
  }
  return Math.max(bytes.byteLength, estimateDataUrlBytes(url));
}

export async function loadMineruAssetDataUrl(
  cacheDir: string,
  assetReference: string,
): Promise<string> {
  const normalizedCacheDir = cacheDir.trim();
  const normalizedReference = assetReference.trim();

  if (!normalizedCacheDir || !normalizedReference) {
    throw new Error('MinerU asset path is empty');
  }

  const cacheKey = `${normalizedCacheDir}\0${normalizedReference}`;
  const cached = mineruAssetUrlCache.get(cacheKey);
  if (cached) {
    return cached.url;
  }

  const existingTask = mineruAssetInFlight.get(cacheKey);
  if (existingTask && !existingTask.cancelled) {
    return existingTask.promise;
  }

  const mimeType = guessMimeTypeFromPath(normalizedReference);
  const record: InFlightMineruAsset = {
    cancelled: false,
    promise: Promise.resolve(''),
  };

  record.promise = readMineruAssetBytes(normalizedCacheDir, normalizedReference)
    .then((bytes) => {
      const { url, isBlobUrl } = bytesToAssetUrl(bytes, mimeType);
      if (record.cancelled) {
        if (isBlobUrl) {
          revokeBlobUrl(url);
        }
        return url;
      }

      const byteSize = estimateAssetBytes(bytes, url, isBlobUrl);
      mineruAssetUrlCache.set(
        cacheKey,
        { url, bytes: byteSize, isBlobUrl },
        {
          bytes: byteSize,
          onEvict: (entry) => {
            if (entry.isBlobUrl) {
              revokeBlobUrl(entry.url);
            }
          },
        },
      );
      return url;
    })
    .finally(() => {
      if (mineruAssetInFlight.get(cacheKey) === record) {
        mineruAssetInFlight.delete(cacheKey);
      }
    });

  mineruAssetInFlight.set(cacheKey, record);
  return record.promise;
}

/**
 * 清理 MinerU 图片资源缓存并释放对应 `blob:` URL：
 * - 传入 `cacheDir` 时仅按该文档缓存目录前缀清理；
 * - 省略参数时清空全部缓存。
 */
export function clearMineruAssetCache(cacheDir?: string): void {
  const normalizedCacheDir = cacheDir?.trim();
  if (!normalizedCacheDir) {
    for (const record of mineruAssetInFlight.values()) {
      record.cancelled = true;
    }
    mineruAssetInFlight.clear();
    mineruAssetUrlCache.clear();
    return;
  }

  const prefix = `${normalizedCacheDir}\0`;
  for (const [key, record] of mineruAssetInFlight.entries()) {
    if (key.startsWith(prefix)) {
      record.cancelled = true;
      mineruAssetInFlight.delete(key);
    }
  }
  for (const key of mineruAssetUrlCache.keys()) {
    if (key.startsWith(prefix)) {
      mineruAssetUrlCache.delete(key);
    }
  }
}

export function getMineruAssetCacheStats(): {
  bytes: number;
  size: number;
  maxBytes: number;
  maxEntries: number;
} {
  return {
    bytes: mineruAssetUrlCache.getCurrentBytes(),
    size: mineruAssetUrlCache.size(),
    maxBytes: mineruAssetUrlCache.getMaxBytes(),
    maxEntries: MINERU_ASSET_CACHE_MAX_ITEMS,
  };
}

/**
 * 将资源 URL 按需转为 `data:` URL（供插图写入笔记/拖拽落盘使用）。
 * 若本身已是 `data:` URL 或非 `blob:` URL，直接原样返回。
 */
export async function resolveAssetUrlToDataUrl(url: string): Promise<string> {
  const trimmed = url.trim();
  if (!trimmed || trimmed.startsWith('data:') || !trimmed.startsWith('blob:')) {
    return trimmed;
  }

  const response = await fetch(trimmed);
  if (!response.ok) {
    throw new Error(`Failed to resolve blob asset URL (${response.status})`);
  }

  const blob = await response.blob();
  const mimeType = blob.type || 'application/octet-stream';

  if (typeof FileReader !== 'undefined') {
    return await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result === 'string') {
          resolve(reader.result);
        } else {
          reject(new Error('Failed to read blob asset as data URL'));
        }
      };
      reader.onerror = () => {
        reject(reader.error ?? new Error('Failed to read blob asset as data URL'));
      };
      reader.readAsDataURL(blob);
    });
  }

  const buffer = await blob.arrayBuffer();
  return bytesToDataUrl(new Uint8Array(buffer), mimeType);
}

export async function loadLocalAssetDataUrl(path: string): Promise<string> {
  const normalizedPath = path.trim();

  if (!normalizedPath) {
    throw new Error('Asset path is empty');
  }

  if (/^[a-zA-Z]+:\/\//.test(normalizedPath)) {
    return normalizedPath;
  }

  const existingTask = localAssetUrlCache.get(normalizedPath);

  if (existingTask) {
    return existingTask;
  }

  const nextTask = readLocalBinaryFile(normalizedPath).then((bytes) =>
    bytesToDataUrl(bytes, guessMimeTypeFromPath(normalizedPath)),
  );

  localAssetUrlCache.set(normalizedPath, nextTask);

  try {
    return await nextTask;
  } catch (error) {
    localAssetUrlCache.delete(normalizedPath);
    throw error;
  }
}

export function clearLocalAssetDataUrlCache(path?: string): void {
  if (path) {
    localAssetUrlCache.delete(path.trim());
    return;
  }

  localAssetUrlCache.clear();
}
