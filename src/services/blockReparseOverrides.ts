import type { MineruBlockEdits } from './parseEdits';
import type { PositionedMineruBlock } from '../types/reader';

const STORAGE_PREFIX = 'paperquay:block-reparse:v1:';
export const LEGACY_MIGRATION_DONE_KEY = 'paperquay:block-reparse:v1:migrated';
export type BlockReparseOverrides = Record<string, string>;
type OverrideStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function resolveDefaultStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis) {
      return (globalThis as { localStorage?: Storage }).localStorage ?? null;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Checks whether legacy `paperquay:block-reparse:v1:*` localStorage entries exist
 * before paying the cost of serializing and SHA-256 hashing a full block list.
 */
export function hasLegacyBlockReparseStorageEntries(
  storage?: Pick<Storage, 'length' | 'key' | 'getItem'> | null,
): boolean {
  const target = storage === undefined ? resolveDefaultStorage() : storage;
  if (!target) {
    return false;
  }

  try {
    if (target.getItem(LEGACY_MIGRATION_DONE_KEY)) {
      return false;
    }

    const totalKeys = typeof target.length === 'number' && target.length > 0 ? target.length : 0;
    for (let index = 0; index < totalKeys; index += 1) {
      const key = target.key(index);
      if (
        typeof key === 'string' &&
        key.startsWith(STORAGE_PREFIX) &&
        key !== LEGACY_MIGRATION_DONE_KEY
      ) {
        return true;
      }
    }
  } catch {
    return false;
  }

  return false;
}

/** Marks legacy block-reparse storage migration as checked so future opens short-circuit in O(1). */
export function markLegacyBlockReparseMigrationChecked(
  storage?: Pick<Storage, 'setItem'> | null,
): void {
  const target = storage === undefined ? resolveDefaultStorage() : storage;
  if (!target) {
    return;
  }

  try {
    target.setItem(LEGACY_MIGRATION_DONE_KEY, '1');
  } catch {
    // Ignore quota or restricted-storage failures; next open can re-check cheaply.
  }
}

/**
 * 渲染层共享的解析编辑状态。阅读器把它同时交给 BlockViewer 与翻译流程，
 * 保证「显示的编辑文本」与「送去翻译的文本」只有一个来源。
 */
export interface BlockReparseOverrideApi {
  /** 当前解析版本下的文本覆盖；存储未就绪时为空表。 */
  overrides: BlockReparseOverrides;
  /** 被用户隐藏的多余块。 */
  hiddenBlockIds: Set<string>;
  /** 当前生效的编辑（含文本与隐藏）。 */
  edits: MineruBlockEdits;
  /** 生效编辑条数。 */
  editCount: number;
  /** 因解析结果变化而失效的编辑条数。 */
  staleCount: number;
  /** 应用编辑后的块列表（已移除隐藏块、写入文本覆盖）。 */
  effectiveBlocks: PositionedMineruBlock[];
  /** 覆盖表是否已按当前块内容加载完成；未就绪时不得保存。 */
  storageReady: boolean;
  /** 编辑数据读写失败时的原因。 */
  storageError: string;
  /** 同步读取最新覆盖文本，供同一事件内的翻译调用使用（状态尚未重渲染时也可用）。 */
  getOverrideMarkdown: (blockId: string) => string | undefined;
  /** 保存或更新文本修正；存储失败时抛出。 */
  saveOverride: (blockId: string, markdown: string) => Promise<void>;
  /** 批量保存或更新多块文本修正，单次原子落盘；存储失败时抛出。 */
  saveOverridesBatch?: (entries: ReadonlyArray<{ blockId: string; markdown: string }>) => Promise<void>;
  /** 隐藏一个多余的识别块。 */
  deleteBlock: (blockId: string) => Promise<void>;
  /** 恢复某个块的原始识别结果。 */
  restoreBlock: (blockId: string) => Promise<void>;
  /** 清除本文档的全部识别结果编辑。 */
  restoreAll: () => Promise<void>;
}

/** Bind overrides to both the document and the complete, unmodified parse content.
 * A changed block order, geometry, text, or source path produces a different revision.
 */
export async function createBlockReparseStorageKey(
  documentSource: string,
  parsePath: string,
  blocks: PositionedMineruBlock[],
): Promise<string> {
  if (!documentSource && !parsePath) throw new Error('无法确定文献标识，暂不能保存区块修复。');
  const content = JSON.stringify([documentSource, parsePath, blocks]);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(content));
  return STORAGE_PREFIX + Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function loadBlockReparseOverrides(storage: OverrideStorage, key: string): BlockReparseOverrides {
  const raw = storage.getItem(key);
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('已保存的区块修复数据格式无效。');
  }
  const result: BlockReparseOverrides = {};
  for (const [id, value] of Object.entries(parsed)) {
    if (typeof value === 'string' && value.trim()) {
      Object.defineProperty(result, id, { value, enumerable: true, writable: true, configurable: true });
    }
  }
  return result;
}

/** Write before applying in memory: storage failures must not look like a saved repair. */
export function saveBlockReparseOverride(
  storage: OverrideStorage,
  key: string,
  blockId: string,
  markdown: string | null,
): BlockReparseOverrides {
  const current = loadBlockReparseOverrides(storage, key);
  const next = { ...current };
  if (markdown?.trim()) {
    Object.defineProperty(next, blockId, { value: markdown.trim(), enumerable: true, writable: true, configurable: true });
  } else {
    delete next[blockId];
  }
  if (Object.keys(next).length) storage.setItem(key, JSON.stringify(next));
  else storage.removeItem(key);
  return next;
}
