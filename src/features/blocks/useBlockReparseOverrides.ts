import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  createBlockReparseStorageKey,
  hasLegacyBlockReparseStorageEntries,
  loadBlockReparseOverrides,
  markLegacyBlockReparseMigrationChecked,
  type BlockReparseOverrideApi,
  type BlockReparseOverrides,
} from '../../services/blockReparseOverrides';
import { readMineruParseEdits, writeMineruParseEdits } from '../../services/desktop';
import {
  EMPTY_MINERU_BLOCK_EDITS,
  applyMineruBlockEdits,
  computeMineruBlockFingerprint,
  resolveMineruBlockEdits,
  sanitizeMineruBlockEdits,
  type MineruBlockEdits,
} from '../../services/parseEdits';
import type { PdfSource, PositionedMineruBlock } from '../../types/reader';
import { getPdfSourceSignature } from '../pdf/pdfDocumentSource';

interface UseBlockReparseOverridesOptions {
  blocks: PositionedMineruBlock[];
  mineruPath: string;
  /** 解析结果所属的稳定路径（目录或 JSON 路径），用于定位持久化编辑文件。 */
  parsePath: string;
  pdfSource?: PdfSource | null;
  /** 可选外部块索引 Map，传入时直接复用避免 O(N) 重复构建。 */
  blockById?: ReadonlyMap<string, PositionedMineruBlock>;
}

interface StorageScope {
  parsePath: string;
  mineruPath: string;
}

interface BlockReparseOverrideState {
  scope: StorageScope;
  ready: boolean;
  edits: MineruBlockEdits;
  error: string;
}

const EMPTY_BLOCKS: PositionedMineruBlock[] = [];
const EMPTY_OVERRIDES: BlockReparseOverrides = Object.freeze({});
const EMPTY_HIDDEN_BLOCK_IDS = new Set<string>();
const EMPTY_RESOLVED_EDITS = {
  edits: EMPTY_MINERU_BLOCK_EDITS,
  staleBlockIds: [] as string[],
};

function normalizeEditsRecord(edits: MineruBlockEdits): MineruBlockEdits {
  for (const key in edits) {
    if (Object.prototype.hasOwnProperty.call(edits, key)) {
      return edits;
    }
  }
  return EMPTY_MINERU_BLOCK_EDITS;
}

const parsePathIoQueues = new Map<string, Promise<void>>();

function enqueueParsePathIo<T>(parsePath: string, run: () => Promise<T>): Promise<T> {
  const key = parsePath.trim();
  if (!key) {
    return run();
  }

  const previous = parsePathIoQueues.get(key) ?? Promise.resolve();
  const task = previous.then(run, run);
  const tail = task.then(
    () => undefined,
    () => undefined,
  );
  parsePathIoQueues.set(key, tail);
  void tail.finally(() => {
    if (parsePathIoQueues.get(key) === tail) {
      parsePathIoQueues.delete(key);
    }
  });
  return task;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readEditsSnapshot(ref: { current: MineruBlockEdits }): MineruBlockEdits {
  return ref.current;
}

/**
 * 解析结果编辑的唯一数据源。
 *
 * 早期版本把 AI 修复保存在 localStorage，并且只影响阅读视图。现在统一为
 * 「解析编辑」：
 *  - 文本修正与整块隐藏都持久化到应用数据目录（按解析路径归档）；
 *  - 每条编辑携带原始块指纹，重新解析后内容变化时自动失效；
 *  - 编辑结果同时供 BlockViewer、翻译、摘要与 RAG 分块使用。
 *
 * 旧 localStorage 修复会在首次加载时自动迁移到新的编辑文件。
 */
export function useBlockReparseOverrides({
  blocks,
  mineruPath,
  parsePath,
  pdfSource,
  blockById: externalBlockById,
}: UseBlockReparseOverridesOptions): BlockReparseOverrideApi {
  const documentSource = getPdfSourceSignature(pdfSource ?? null, mineruPath);
  const storageScope = useMemo<StorageScope>(
    () => ({ parsePath, mineruPath }),
    [mineruPath, parsePath],
  );
  const [state, setState] = useState<BlockReparseOverrideState>({
    scope: storageScope,
    ready: false,
    edits: EMPTY_MINERU_BLOCK_EDITS,
    error: '',
  });
  const editsRef = useRef<MineruBlockEdits>(EMPTY_MINERU_BLOCK_EDITS);
  const writeQueueRef = useRef<Promise<void>>(Promise.resolve());
  const storageScopeRef = useRef<StorageScope>(storageScope);
  const loadedScopeRef = useRef<StorageScope | null>(null);
  const legacyMigratedScopeRef = useRef<StorageScope | null>(null);
  const blocksRef = useRef<PositionedMineruBlock[]>(blocks);
  const documentSourceRef = useRef<string>(documentSource);
  const fallbackBlockById = useMemo(
    () => (externalBlockById ? null : new Map(blocks.map((block) => [block.blockId, block]))),
    [blocks, externalBlockById],
  );
  const blockById: ReadonlyMap<string, PositionedMineruBlock> = externalBlockById ?? fallbackBlockById!;
  const blockByIdRef = useRef<ReadonlyMap<string, PositionedMineruBlock>>(blockById);

  storageScopeRef.current = storageScope;
  blocksRef.current = blocks;
  documentSourceRef.current = documentSource;
  blockByIdRef.current = blockById;

  const storageReady =
    state.scope === storageScope &&
    state.ready &&
    Boolean(parsePath.trim()) &&
    blocks.length > 0;

  useEffect(() => {
    let disposed = false;
    const currentScope = storageScope;
    const currentParsePath = currentScope.parsePath;
    const trimmedParsePath = currentParsePath.trim();

    // 解析文档或存储路径切换后先清掉同步读取值，避免异步加载期间把上一份编辑带进新文档。
    loadedScopeRef.current = null;
    editsRef.current = EMPTY_MINERU_BLOCK_EDITS;

    if (!trimmedParsePath) {
      setState({
        scope: currentScope,
        ready: false,
        edits: EMPTY_MINERU_BLOCK_EDITS,
        error: '当前解析结果没有可用的编辑存储位置。',
      });
      return undefined;
    }

    const runRead = async (): Promise<void> => {
      if (disposed || storageScopeRef.current !== currentScope) {
        return;
      }

      await enqueueParsePathIo(currentParsePath, async () => {
        if (disposed || storageScopeRef.current !== currentScope) {
          return;
        }

        let loadedEdits: MineruBlockEdits = EMPTY_MINERU_BLOCK_EDITS;
        let loadError = '';

        try {
          const file = await readMineruParseEdits(currentParsePath);
          loadedEdits = normalizeEditsRecord(sanitizeMineruBlockEdits(file.blocks).edits);
        } catch (error) {
          loadError = errorMessage(error);
        }

        if (disposed || storageScopeRef.current !== currentScope) {
          return;
        }

        // 一次性迁移：旧版 localStorage 修复按当前 blocks 的哈希键绑定，
        // 迁移前先 O(1)/O(K_storage) 检查是否存在旧键，无旧键直接跳过 SHA-256。
        const currentBlocks = blocksRef.current;
        if (currentBlocks.length > 0 && typeof window !== 'undefined' && window.localStorage) {
          legacyMigratedScopeRef.current = currentScope;
          try {
            if (!hasLegacyBlockReparseStorageEntries(window.localStorage)) {
              markLegacyBlockReparseMigrationChecked(window.localStorage);
            } else {
              const legacyKey = await createBlockReparseStorageKey(
                documentSourceRef.current,
                currentScope.mineruPath,
                currentBlocks,
              );
              const legacyOverrides = loadBlockReparseOverrides(window.localStorage, legacyKey);

              if (Object.keys(legacyOverrides).length > 0) {
                const currentBlockById =
                  blocksRef.current === currentBlocks
                    ? blockByIdRef.current
                    : new Map(currentBlocks.map((block) => [block.blockId, block]));
                const migrated: MineruBlockEdits = { ...loadedEdits };
                let changed = false;

                for (const [blockId, text] of Object.entries(legacyOverrides)) {
                  const block = currentBlockById.get(blockId);

                  if (!block || migrated[blockId]) {
                    continue;
                  }

                  migrated[blockId] = {
                    hash: computeMineruBlockFingerprint(block),
                    text,
                  };
                  changed = true;
                }

                if (changed && !disposed && storageScopeRef.current === currentScope) {
                  await writeMineruParseEdits(currentParsePath, migrated);
                  loadedEdits = normalizeEditsRecord(migrated);
                  window.localStorage.removeItem(legacyKey);
                }
              }

              if (!hasLegacyBlockReparseStorageEntries(window.localStorage)) {
                markLegacyBlockReparseMigrationChecked(window.localStorage);
              }
            }
          } catch {
            // 迁移失败不影响阅读：已加载的磁盘编辑仍然生效，旧 localStorage 保留待下次重试。
          }
        }

        if (disposed || storageScopeRef.current !== currentScope) {
          return;
        }

        editsRef.current = loadedEdits;
        loadedScopeRef.current = currentScope;
        setState({
          scope: currentScope,
          ready: true,
          edits: loadedEdits,
          error: loadError,
        });
      });
    };

    const task = writeQueueRef.current.then(runRead, runRead);
    writeQueueRef.current = task.catch(() => undefined);

    return () => {
      disposed = true;
    };
  }, [storageScope]);

  const enqueuePersistEdits = useCallback(
    (computeNextEdits: (current: MineruBlockEdits) => MineruBlockEdits): Promise<void> => {
      const targetScope = storageScope;
      const targetParsePath = targetScope.parsePath;

      const run = async (): Promise<void> => {
        if (
          storageScopeRef.current !== targetScope ||
          loadedScopeRef.current !== targetScope ||
          !targetParsePath.trim() ||
          blocksRef.current.length === 0
        ) {
          throw new Error('解析版本已变化或存储尚未就绪，请重新打开此文献。');
        }

        await enqueueParsePathIo(targetParsePath, async () => {
          if (
            storageScopeRef.current !== targetScope ||
            loadedScopeRef.current !== targetScope ||
            blocksRef.current.length === 0
          ) {
            throw new Error('解析版本已变化或存储尚未就绪，请重新打开此文献。');
          }

          const nextEdits = normalizeEditsRecord(computeNextEdits(readEditsSnapshot(editsRef)));

          // 先落盘再更新内存：写入失败不能被界面当成已保存。
          await writeMineruParseEdits(targetParsePath, nextEdits);
          if (storageScopeRef.current !== targetScope) {
            return;
          }
          editsRef.current = nextEdits;
          setState((previous) =>
            previous.scope === targetScope
              ? { ...previous, edits: nextEdits, error: '' }
              : previous,
          );
        });
      };

      const task = writeQueueRef.current.then(run, run);
      writeQueueRef.current = task.catch(() => undefined);
      return task;
    },
    [storageScope],
  );

  // 若初始加载时 blocks 为空，待 blocks 首次到达后补做一次旧 localStorage 迁移（不重读磁盘）。
  useEffect(() => {
    if (!storageReady || blocks.length === 0 || legacyMigratedScopeRef.current === storageScope) {
      return undefined;
    }

    legacyMigratedScopeRef.current = storageScope;
    if (typeof window === 'undefined' || !window.localStorage) {
      return undefined;
    }

    if (!hasLegacyBlockReparseStorageEntries(window.localStorage)) {
      markLegacyBlockReparseMigrationChecked(window.localStorage);
      return undefined;
    }

    let disposed = false;
    const currentScope = storageScope;
    const snapshotBlocks = blocks;
    const snapshotDocumentSource = documentSourceRef.current;

    void (async () => {
      try {
        const legacyKey = await createBlockReparseStorageKey(
          snapshotDocumentSource,
          currentScope.mineruPath,
          snapshotBlocks,
        );
        const legacyOverrides = loadBlockReparseOverrides(window.localStorage, legacyKey);
        if (disposed || storageScopeRef.current !== currentScope || Object.keys(legacyOverrides).length === 0) {
          if (!hasLegacyBlockReparseStorageEntries(window.localStorage)) {
            markLegacyBlockReparseMigrationChecked(window.localStorage);
          }
          return;
        }

        const snapshotBlockById =
          blocksRef.current === snapshotBlocks
            ? blockByIdRef.current
            : new Map(snapshotBlocks.map((block) => [block.blockId, block]));
        const toMigrate: Array<{ blockId: string; hash: string; text: string }> = [];
        for (const [blockId, text] of Object.entries(legacyOverrides)) {
          const block = snapshotBlockById.get(blockId);
          if (!block) {
            continue;
          }
          toMigrate.push({ blockId, hash: computeMineruBlockFingerprint(block), text });
        }

        if (toMigrate.length === 0) {
          return;
        }

        let persistedAny = false;
        await enqueuePersistEdits((current) => {
          const next: MineruBlockEdits = { ...current };
          for (const item of toMigrate) {
            if (!next[item.blockId]) {
              next[item.blockId] = { hash: item.hash, text: item.text };
              persistedAny = true;
            }
          }
          return next;
        });

        if (persistedAny && !disposed && storageScopeRef.current === currentScope) {
          window.localStorage.removeItem(legacyKey);
          if (!hasLegacyBlockReparseStorageEntries(window.localStorage)) {
            markLegacyBlockReparseMigrationChecked(window.localStorage);
          }
        }
      } catch {
        // 迁移失败不影响阅读：已加载的磁盘编辑仍然生效，旧 localStorage 保留待下次重试。
      }
    })();

    return () => {
      disposed = true;
    };
  }, [blocks, enqueuePersistEdits, storageReady, storageScope]);

  const getOverrideMarkdown = useCallback(
    (blockId: string): string | undefined => {
      if (loadedScopeRef.current !== storageScopeRef.current) {
        return undefined;
      }

      const edit = editsRef.current[blockId];
      if (!edit || edit.deleted || typeof edit.text !== 'string') {
        return undefined;
      }

      const block = blockByIdRef.current.get(blockId);
      if (!block || computeMineruBlockFingerprint(block) !== edit.hash) {
        return undefined;
      }

      return edit.text;
    },
    [],
  );

  const saveOverridesBatch = useCallback(
    async (entries: ReadonlyArray<{ blockId: string; markdown: string }>): Promise<void> => {
      if (!entries.length) {
        return;
      }

      const currentBlockById = blockByIdRef.current;
      const validated: Array<{ blockId: string; hash: string; text: string }> = [];
      for (const entry of entries) {
        const block = currentBlockById.get(entry.blockId);
        const text = entry.markdown.trim();

        if (!block) {
          throw new Error('找不到对应的解析块，编辑未保存。');
        }
        if (!text) {
          throw new Error('编辑内容不能为空；如需移除该块，请使用「删除此块」。');
        }

        validated.push({
          blockId: entry.blockId,
          hash: computeMineruBlockFingerprint(block),
          text,
        });
      }

      await enqueuePersistEdits((current) => {
        const next: MineruBlockEdits = { ...current };
        for (const item of validated) {
          next[item.blockId] = { hash: item.hash, text: item.text };
        }
        return next;
      });
    },
    [enqueuePersistEdits],
  );

  const saveOverride = useCallback(
    async (blockId: string, markdown: string): Promise<void> => {
      await saveOverridesBatch([{ blockId, markdown }]);
    },
    [saveOverridesBatch],
  );

  const deleteBlock = useCallback(
    async (blockId: string): Promise<void> => {
      const block = blockByIdRef.current.get(blockId);

      if (!block) {
        throw new Error('找不到对应的解析块，删除未保存。');
      }

      const hash = computeMineruBlockFingerprint(block);
      await enqueuePersistEdits((current) => ({
        ...current,
        [blockId]: { hash, deleted: true },
      }));
    },
    [enqueuePersistEdits],
  );

  const restoreBlock = useCallback(
    async (blockId: string): Promise<void> => {
      await enqueuePersistEdits((current) => {
        const next: MineruBlockEdits = { ...current };
        delete next[blockId];
        return next;
      });
    },
    [enqueuePersistEdits],
  );

  const restoreAll = useCallback(async (): Promise<void> => {
    await enqueuePersistEdits(() => EMPTY_MINERU_BLOCK_EDITS);
  }, [enqueuePersistEdits]);

  const rawEdits = useMemo(
    () => (state.scope === storageScope ? state.edits : EMPTY_MINERU_BLOCK_EDITS),
    [state.edits, state.scope, storageScope],
  );
  const resolved = useMemo(
    () =>
      blocks.length > 0
        ? resolveMineruBlockEdits(blocks, rawEdits, blockById)
        : EMPTY_RESOLVED_EDITS,
    [blockById, blocks, rawEdits],
  );
  const edits = resolved.edits;
  const overrides = useMemo<BlockReparseOverrides>(() => {
    if (edits === EMPTY_MINERU_BLOCK_EDITS) {
      return EMPTY_OVERRIDES;
    }

    const result: BlockReparseOverrides = {};
    let hasEntries = false;

    for (const [blockId, edit] of Object.entries(edits)) {
      if (!edit.deleted && typeof edit.text === 'string' && edit.text.trim()) {
        result[blockId] = edit.text;
        hasEntries = true;
      }
    }

    return hasEntries ? result : EMPTY_OVERRIDES;
  }, [edits]);

  const hiddenBlockIds = useMemo(() => {
    if (edits === EMPTY_MINERU_BLOCK_EDITS) {
      return EMPTY_HIDDEN_BLOCK_IDS;
    }

    const result = new Set<string>();

    for (const [blockId, edit] of Object.entries(edits)) {
      if (edit.deleted) {
        result.add(blockId);
      }
    }

    return result.size > 0 ? result : EMPTY_HIDDEN_BLOCK_IDS;
  }, [edits]);
  const effectiveBlocks = useMemo(
    () => applyMineruBlockEdits(blocks.length ? blocks : EMPTY_BLOCKS, edits).blocks,
    [blocks, edits],
  );
  const editCount = Object.keys(edits).length;
  const staleCount = state.scope === storageScope && blocks.length > 0 ? resolved.staleBlockIds.length : 0;
  const storageError = state.scope === storageScope ? state.error : '';

  // 保持引用稳定，避免把新的对象每次渲染都传给被 memo 的 BlockViewer。
  return useMemo(
    () => ({
      overrides,
      hiddenBlockIds,
      edits,
      editCount,
      staleCount,
      effectiveBlocks,
      storageReady,
      storageError,
      getOverrideMarkdown,
      saveOverride,
      saveOverridesBatch,
      deleteBlock,
      restoreBlock,
      restoreAll,
    }),
    [
      deleteBlock,
      editCount,
      edits,
      effectiveBlocks,
      getOverrideMarkdown,
      hiddenBlockIds,
      overrides,
      restoreAll,
      restoreBlock,
      saveOverride,
      saveOverridesBatch,
      staleCount,
      storageError,
      storageReady,
    ],
  );
}
