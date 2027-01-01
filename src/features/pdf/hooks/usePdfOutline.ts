import { useCallback, useEffect, useRef, useState } from 'react';
import type { PositionedMineruBlock } from '../../../types/reader';
import type { MineruOutlineIndexItem } from '../../reader/mineruSegments.ts';
import type { PdfJsDocumentInit } from '../pdfDocumentSource';
import {
  buildMineruOutline,
  buildMineruOutlineFromIndex,
  normalizePdfOutline,
  type PdfJsOutlineNode,
  type ReaderOutlineItem,
} from '../pdfOutline.ts';

const LEGACY_PDF_OUTLINE_COLLAPSED_STORAGE_PREFIX = 'paperquay-pdf-outline-collapsed-v1:';
export const PDF_OUTLINE_COLLAPSED_LRU_STORAGE_KEY = 'paperquay-pdf-outline-collapsed-lru-v2';
export const MAX_PDF_OUTLINE_COLLAPSED_LRU_ENTRIES = 100;

type OutlineCollapsedLruEntry = [signature: string, ids: string[]];

function readOutlineCollapsedLruEntries(): OutlineCollapsedLruEntry[] {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return [];
    }
    const raw = window.localStorage.getItem(PDF_OUTLINE_COLLAPSED_LRU_STORAGE_KEY);
    if (!raw) {
      return [];
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const normalized: OutlineCollapsedLruEntry[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      if (!Array.isArray(item) || typeof item[0] !== 'string' || !item[0] || !Array.isArray(item[1])) {
        continue;
      }
      if (seen.has(item[0])) {
        continue;
      }
      const ids = item[1].filter((value): value is string => typeof value === 'string');
      seen.add(item[0]);
      normalized.push([item[0], ids]);
    }
    return normalized.slice(-MAX_PDF_OUTLINE_COLLAPSED_LRU_ENTRIES);
  } catch {
    return [];
  }
}

function writeOutlineCollapsedLruEntries(entries: OutlineCollapsedLruEntry[]): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return;
    }
    const bounded = entries.slice(-MAX_PDF_OUTLINE_COLLAPSED_LRU_ENTRIES);
    window.localStorage.setItem(
      PDF_OUTLINE_COLLAPSED_LRU_STORAGE_KEY,
      JSON.stringify(bounded),
    );
  } catch {
    // 存储失败仅影响展开状态记忆
  }
}

function removeLegacyOutlineCollapsedKey(signature: string): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return;
    }
    window.localStorage.removeItem(`${LEGACY_PDF_OUTLINE_COLLAPSED_STORAGE_PREFIX}${signature}`);
  } catch {
    // 忽略受限存储下的清理失败
  }
}

function migrateLegacyOutlineCollapsedKeys(
  existing: OutlineCollapsedLruEntry[],
  targetSignature?: string,
): { entries: OutlineCollapsedLruEntry[]; changed: boolean } {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return { entries: existing, changed: false };
    }
    const storage = window.localStorage;
    const map = new Map<string, string[]>(existing);
    let changed = false;

    const importLegacyKey = (key: string) => {
      if (!key.startsWith(LEGACY_PDF_OUTLINE_COLLAPSED_STORAGE_PREFIX)) {
        return;
      }
      const sig = key.slice(LEGACY_PDF_OUTLINE_COLLAPSED_STORAGE_PREFIX.length);
      try {
        const raw = storage.getItem(key);
        if (sig && !map.has(sig) && raw) {
          const parsed: unknown = JSON.parse(raw);
          if (Array.isArray(parsed)) {
            const ids = parsed.filter((value): value is string => typeof value === 'string');
            if (ids.length > 0) {
              map.set(sig, ids);
              changed = true;
            }
          }
        }
      } catch {
        // 损坏的旧键直接跳过并清理
      }
      try {
        storage.removeItem(key);
      } catch {
        // 忽略受限存储下的清理失败
      }
    };

    if (typeof storage.length === 'number' && typeof storage.key === 'function') {
      const legacyKeys: string[] = [];
      for (let i = 0; i < storage.length; i += 1) {
        const key = storage.key(i);
        if (key && key.startsWith(LEGACY_PDF_OUTLINE_COLLAPSED_STORAGE_PREFIX)) {
          legacyKeys.push(key);
        }
      }
      for (const key of legacyKeys) {
        importLegacyKey(key);
      }
    } else if (targetSignature) {
      importLegacyKey(`${LEGACY_PDF_OUTLINE_COLLAPSED_STORAGE_PREFIX}${targetSignature}`);
    }

    if (!changed) {
      return { entries: existing, changed: false };
    }
    const entries = [...map.entries()].slice(-MAX_PDF_OUTLINE_COLLAPSED_LRU_ENTRIES);
    return { entries, changed: true };
  } catch {
    return { entries: existing, changed: false };
  }
}

type LocaleText = (zh: string, en: string) => string;
// pdfjs-dist 的运行时句柄与官方 .d.ts 存在差异，只在边界处集中用别名标注。
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- pdfjs 运行时 API 与类型声明不一致
type PdfJsLoose = any;

type MutableRef<T> = { current: T };

export type PdfSidebarTab = 'thumbnails' | 'outline';

interface UsePdfOutlineOptions {
  blockById?: ReadonlyMap<string, PositionedMineruBlock>;
  blocks: PositionedMineruBlock[];
  currentPageRef: MutableRef<number>;
  documentInit: PdfJsDocumentInit | null;
  linkServiceRef: MutableRef<PdfJsLoose>;
  lRef: MutableRef<LocaleText>;
  mineruOutlineIndex?: readonly MineruOutlineIndexItem[] | null;
  onOutlineNavigateBlock?: (block: PositionedMineruBlock) => void;
  outlineCollapsedIds: ReadonlySet<string>;
  pageCount: number;
  pdfDocumentRef: MutableRef<PdfJsLoose>;
  scrollToPage: (pageIndex: number, behavior?: ScrollBehavior) => void;
  setOutlineCollapsedIds: (
    value: Set<string> | ((current: Set<string>) => Set<string>),
  ) => void;
  sidebarTab: PdfSidebarTab;
  sourceSignatureRef: MutableRef<string>;
  thumbnailsCollapsed: boolean;
}

export function loadOutlineCollapsedIds(signature: string): Set<string> {
  if (!signature) {
    return new Set();
  }
  try {
    let entries = readOutlineCollapsedLruEntries();
    const migrated = migrateLegacyOutlineCollapsedKeys(entries, signature);
    if (migrated.changed) {
      entries = migrated.entries;
      writeOutlineCollapsedLruEntries(entries);
    }
    const index = entries.findIndex(([key]) => key === signature);
    if (index < 0) {
      return new Set();
    }
    const [found] = entries.splice(index, 1);
    entries.push(found);
    writeOutlineCollapsedLruEntries(entries);
    return new Set(found[1]);
  } catch {
    return new Set();
  }
}

export function persistOutlineCollapsedIds(signature: string, ids: ReadonlySet<string>) {
  if (!signature) {
    return;
  }
  try {
    const entries = readOutlineCollapsedLruEntries().filter(([key]) => key !== signature);
    if (ids.size > 0) {
      entries.push([signature, [...ids]]);
    }
    writeOutlineCollapsedLruEntries(entries);
    removeLegacyOutlineCollapsedKey(signature);
  } catch {
    // 存储失败仅影响展开状态记忆
  }
}

/** 解析 PDF 原生目录 destination 的 0-based 页码；失败返回 null（仅影响当前位置高亮） */
async function resolveOutlineDestinationPageIndex(
  pdfDocument: { getDestination?: (id: string) => Promise<unknown>; getPageIndex?: (ref: unknown) => Promise<number> },
  destination: unknown,
): Promise<number | null> {
  if (destination == null) {
    return null;
  }
  try {
    let explicit: unknown = destination;
    if (typeof destination === 'string') {
      explicit = await pdfDocument.getDestination?.(destination);
    }
    if (!Array.isArray(explicit) || explicit.length === 0) {
      return null;
    }
    const ref: unknown = explicit[0];
    if (typeof ref === 'number' && Number.isFinite(ref)) {
      return ref;
    }
    if (ref && typeof ref === 'object' && pdfDocument.getPageIndex) {
      const pageIndex = await pdfDocument.getPageIndex(ref);
      return Number.isFinite(pageIndex) ? pageIndex : null;
    }
  } catch {
    // 命名目标缺失等情况静默降级
  }
  return null;
}

export function usePdfOutline({
  blockById,
  blocks,
  currentPageRef,
  documentInit,
  linkServiceRef,
  lRef,
  mineruOutlineIndex,
  onOutlineNavigateBlock,
  pageCount,
  pdfDocumentRef,
  scrollToPage,
  setOutlineCollapsedIds,
  sidebarTab,
  sourceSignatureRef,
  thumbnailsCollapsed,
}: UsePdfOutlineOptions) {
  const [outlineItems, setOutlineItems] = useState<ReaderOutlineItem[] | null>(null);
  const [outlineLoading, setOutlineLoading] = useState(false);
  const [outlineError, setOutlineError] = useState('');
  // 仅作 canGoBack 的重渲染信号；真实栈在 outlineBackStackRef
  const [outlineBackCount, setOutlineBackCount] = useState(0);
  const blockByIdRef = useRef<ReadonlyMap<string, PositionedMineruBlock> | undefined>(blockById);
  blockByIdRef.current = blockById;
  const blocksRef = useRef<PositionedMineruBlock[]>(blocks);
  const mineruOutlineIndexRef = useRef(mineruOutlineIndex);
  mineruOutlineIndexRef.current = mineruOutlineIndex;
  const onOutlineNavigateBlockRef = useRef(onOutlineNavigateBlock);
  const outlineRequestTokenRef = useRef(0);
  const outlineBackStackRef = useRef<number[]>([]);

  useEffect(() => {
    blocksRef.current = blocks;
  }, [blocks]);

  useEffect(() => {
    onOutlineNavigateBlockRef.current = onOutlineNavigateBlock;
  }, [onOutlineNavigateBlock]);

  // 文档切换：清空目录数据/返回栈，等下次展开目录页签时按新文档重建
  useEffect(() => {
    outlineRequestTokenRef.current += 1;
    outlineBackStackRef.current = [];
    setOutlineBackCount(0);
    setOutlineItems(null);
    setOutlineLoading(false);
    setOutlineError('');
  }, [documentInit]);

  // 目录懒加载：首次展开「目录」页签才读取 outline，失败回退 MinerU 标题块
  useEffect(() => {
    if (sidebarTab !== 'outline' || thumbnailsCollapsed || pageCount <= 0) {
      return;
    }
    if (outlineItems !== null) {
      return;
    }
    const pdfDocument = pdfDocumentRef.current;
    if (!pdfDocument) {
      return;
    }

    const token = ++outlineRequestTokenRef.current;
    setOutlineLoading(true);
    setOutlineError('');

    void (async () => {
      let items: ReaderOutlineItem[] = [];
      let usedMineruFallback = false;

      try {
        const rawOutline = (await pdfDocument.getOutline?.()) ?? null;
        items = normalizePdfOutline((rawOutline ?? []) as PdfJsOutlineNode[]);
      } catch {
        items = [];
      }

      if (items.length === 0) {
        const currentOutlineIndex = mineruOutlineIndexRef.current;
        if (currentOutlineIndex && currentOutlineIndex.length > 0) {
          items = buildMineruOutlineFromIndex(currentOutlineIndex);
          if (items.length > 0) {
            usedMineruFallback = true;
          }
        } else {
          const mineruItems = buildMineruOutline(blocksRef.current);
          if (mineruItems.length > 0) {
            items = mineruItems;
            usedMineruFallback = true;
          }
        }
      }

      if (token !== outlineRequestTokenRef.current) {
        return;
      }
      setOutlineItems(items);
      setOutlineLoading(false);

      // 懒解析原生目录页码供「当前位置」高亮；分批让出主线程，失败仅影响高亮
      if (usedMineruFallback || items.length === 0) {
        return;
      }
      const flat: ReaderOutlineItem[] = [];
      const collect = (list: ReaderOutlineItem[]) => {
        for (const item of list) {
          flat.push(item);
          collect(item.children);
        }
      };
      collect(items);
      let processed = 0;
      for (const item of flat) {
        if (token !== outlineRequestTokenRef.current) {
          return;
        }
        if (item.destination != null && typeof item.pageIndex !== 'number') {
          const resolved = await resolveOutlineDestinationPageIndex(pdfDocument, item.destination);
          if (resolved !== null) {
            item.pageIndex = resolved;
          }
        }
        processed += 1;
        if (processed % 25 === 0) {
          await new Promise((resolve) => window.setTimeout(resolve, 0));
        }
      }
      if (token !== outlineRequestTokenRef.current) {
        return;
      }
      setOutlineItems((current) => (current ? [...current] : current));
    })();
  }, [outlineItems, pageCount, pdfDocumentRef, sidebarTab, thumbnailsCollapsed]);

  // MinerU 章节索引或结构块异步到达：PDF 无原生目录时，章节索引到达立即构建目录，无需等待正文块全部渲染
  useEffect(() => {
    if (outlineItems === null || outlineItems.length > 0) {
      return;
    }
    if (mineruOutlineIndex && mineruOutlineIndex.length > 0) {
      const items = buildMineruOutlineFromIndex(mineruOutlineIndex);
      if (items.length > 0) {
        setOutlineItems(items);
        return;
      }
    }
    if (blocks.length > 0) {
      const mineruItems = buildMineruOutline(blocks);
      if (mineruItems.length > 0) {
        setOutlineItems(mineruItems);
      }
    }
  }, [blocks, mineruOutlineIndex, outlineItems]);

  const handleOutlineNavigate = useCallback(
    (item: ReaderOutlineItem) => {
      // 记录返回位置（1-based 页），上限 50 条
      const snapshot = Math.max(1, currentPageRef.current);
      const stack = outlineBackStackRef.current;
      if (stack[stack.length - 1] !== snapshot) {
        stack.push(snapshot);
        if (stack.length > 50) {
          stack.shift();
        }
        setOutlineBackCount(stack.length);
      }

      if (item.source === 'mineru-heading') {
        const block = item.blockId
          ? blockByIdRef.current?.get(item.blockId) ??
            blocksRef.current.find((entry) => entry.blockId === item.blockId)
          : undefined;
        if (block && onOutlineNavigateBlockRef.current) {
          onOutlineNavigateBlockRef.current(block);
          return;
        }
        if (typeof item.pageIndex === 'number' && item.pageIndex >= 0) {
          scrollToPage(item.pageIndex);
        }
        return;
      }

      const linkService = linkServiceRef.current;
      if (linkService && item.destination != null) {
        try {
          void Promise.resolve(linkService.goToDestination(item.destination)).catch(() => {
            setOutlineError(lRef.current('无法跳转到该目录位置', 'Unable to navigate to this outline entry'));
          });
        } catch {
          setOutlineError(lRef.current('无法跳转到该目录位置', 'Unable to navigate to this outline entry'));
        }
        return;
      }
      if (typeof item.pageIndex === 'number' && item.pageIndex >= 0) {
        scrollToPage(item.pageIndex);
      }
    },
    [currentPageRef, lRef, linkServiceRef, scrollToPage],
  );

  const handleOutlineGoBack = useCallback(() => {
    const stack = outlineBackStackRef.current;
    const page = stack.pop();
    if (typeof page !== 'number') {
      return;
    }
    setOutlineBackCount(stack.length);
    scrollToPage(Math.max(0, page - 1), 'auto');
  }, [scrollToPage]);

  const handleOutlineToggleCollapsed = useCallback((id: string) => {
    setOutlineCollapsedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      persistOutlineCollapsedIds(sourceSignatureRef.current, next);
      return next;
    });
  }, [setOutlineCollapsedIds, sourceSignatureRef]);

  return {
    handleOutlineGoBack,
    handleOutlineNavigate,
    handleOutlineToggleCollapsed,
    outlineBackCount,
    outlineError,
    outlineItems,
    outlineLoading,
  };
}
