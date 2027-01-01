import type { TranslationMap, TranslationSourceHashes, WorkspaceItem } from '../../types/reader';
import {
  buildMineruCachePathCandidates,
  buildMineruTranslationCacheFileName,
  buildMineruTranslationCachePath,
  buildMineruTranslationCachePathCandidates,
  buildMineruTranslationCachePathCandidatesForLayout,
  isMineruTranslationCacheFileName,
  type MineruTranslationCacheIdentity,
} from '../../utils/mineruCache.ts';
import { getFileNameFromPath } from '../../utils/text.ts';
import type { TranslationCacheEnvelope } from './readerShared.ts';
import { normalizeTranslationMap } from './readerTranslation.ts';

export type TranslationCacheIdentity = MineruTranslationCacheIdentity;

const translationCacheWriteChains = new Map<string, Promise<unknown>>();
const translationCacheFallbackRoots = new Map<string, string>();
const translationCacheEpochs = new Map<string, number>();
const clearedTranslationCacheKeys = new Set<string>();

interface TranslationCacheBaselineSnapshot {
  sessionKey: string;
  generation: number;
  updatedAt: number;
  translations: TranslationMap;
  sourceHashes: TranslationSourceHashes;
}

const TRANSLATION_CACHE_BASELINE_TTL_MS = 60_000;
const MAX_TRANSLATION_CACHE_BASELINE_ENTRIES = 16;
const DEFAULT_THROTTLED_CACHE_FLUSH_INTERVAL_MS = 5_000;
const DEFAULT_THROTTLED_CACHE_FLUSH_BLOCK_THRESHOLD = 80;

type ReadTextFn = (path: string) => Promise<string | null>;

let translationCacheBaselineGlobalGeneration = 0;
const translationCacheBaselinesByReader = new WeakMap<
  ReadTextFn,
  Map<string, TranslationCacheBaselineSnapshot>
>();

function getBaselineStore(readText: ReadTextFn): Map<string, TranslationCacheBaselineSnapshot> {
  let store = translationCacheBaselinesByReader.get(readText);
  if (!store) {
    store = new Map();
    translationCacheBaselinesByReader.set(readText, store);
  }
  return store;
}

function getCachedBaseline(
  readText: ReadTextFn,
  primaryPath: string,
  sessionKey: string,
): TranslationCacheBaselineSnapshot | null {
  const store = translationCacheBaselinesByReader.get(readText);
  const entry = store?.get(primaryPath);
  if (!entry) {
    return null;
  }
  const currentEpoch = translationCacheEpochs.get(sessionKey) ?? 0;
  if (
    entry.sessionKey !== sessionKey
    || entry.generation !== translationCacheBaselineGlobalGeneration + currentEpoch
    || Date.now() - entry.updatedAt > TRANSLATION_CACHE_BASELINE_TTL_MS
  ) {
    store!.delete(primaryPath);
    return null;
  }
  return entry;
}

function setCachedBaseline(
  readText: ReadTextFn,
  primaryPath: string,
  sessionKey: string,
  translations: TranslationMap,
  sourceHashes: TranslationSourceHashes,
): void {
  const store = getBaselineStore(readText);
  const currentEpoch = translationCacheEpochs.get(sessionKey) ?? 0;
  store.delete(primaryPath);
  store.set(primaryPath, {
    sessionKey,
    generation: translationCacheBaselineGlobalGeneration + currentEpoch,
    updatedAt: Date.now(),
    translations: { ...translations },
    sourceHashes: { ...sourceHashes },
  });
  while (store.size > MAX_TRANSLATION_CACHE_BASELINE_ENTRIES) {
    const oldestKey = store.keys().next().value;
    if (oldestKey === undefined) break;
    store.delete(oldestKey);
  }
}

function deleteCachedBaseline(readText: ReadTextFn, primaryPath: string): void {
  translationCacheBaselinesByReader.get(readText)?.delete(primaryPath);
}

export function invalidateTranslationCacheBaselines(): void {
  translationCacheBaselineGlobalGeneration += 1;
}

async function defaultReadText(path: string): Promise<string | null> {
  const { readLocalTextFileIfExists } = await import('../../services/desktop.ts');
  return readLocalTextFileIfExists(path);
}

async function defaultWriteText(path: string, content: string): Promise<void> {
  const { writeLocalTextFile } = await import('../../services/desktop.ts');
  await writeLocalTextFile(path, content);
}

async function defaultDeleteText(path: string): Promise<boolean> {
  const { deleteLocalTextFile } = await import('../../services/desktop.ts');
  return deleteLocalTextFile(path);
}

async function defaultListTranslationCacheFiles(directory: string): Promise<string[]> {
  const { listLocalDirectoryFiles } = await import('../../services/desktop.ts');
  const entries = await listLocalDirectoryFiles(directory, 'json');
  return entries.map((entry) => entry.path);
}

let defaultTranslationCacheRootPromise: Promise<string> | null = null;

async function resolveDefaultTranslationCacheRoot(): Promise<string> {
  if (!defaultTranslationCacheRootPromise) {
    defaultTranslationCacheRootPromise = import('../../services/desktop.ts')
      .then(({ getAppDefaultPaths }) => getAppDefaultPaths())
      .then((paths) => paths.mineruCacheDir?.trim() ?? '')
      .catch(() => '');
  }

  return defaultTranslationCacheRootPromise;
}

export function createTranslationCacheIdentity(
  baseUrl?: string,
  model?: string,
  sourceLanguage?: string,
): TranslationCacheIdentity | null {
  const trimmedBaseUrl = String(baseUrl ?? '').trim();
  const trimmedModel = String(model ?? '').trim();

  if (!trimmedBaseUrl && !trimmedModel) {
    return null;
  }

  return {
    baseUrl: trimmedBaseUrl,
    model: trimmedModel,
    sourceLanguage: String(sourceLanguage ?? '').trim(),
  };
}

/**
 * 未显式传入模型身份时（文库页预览、文库页翻译等调用方），从渲染层设置
 * 缓存里解析当前翻译预设，让这些路径和阅读器写入同一份身份缓存。缓存未
 * hydrate、纯 Node 环境或解析失败时返回 null，退回旧版 `<targetLanguage>.json`。
 */
async function resolveDefaultTranslationCacheIdentity(): Promise<TranslationCacheIdentity | null> {
  if (typeof window === 'undefined') {
    return null;
  }

  try {
    const [{ getAppSettingsSnapshot, getAppSettingsSecretsSnapshot }, { resolveModelPreset }] =
      await Promise.all([
        import('../../app/settings/appSettingsCache.ts'),
        import('./readerShared.ts'),
      ]);
    const settingsSnapshot = getAppSettingsSnapshot();

    if (!settingsSnapshot) {
      return null;
    }

    const presets = getAppSettingsSecretsSnapshot()?.qaModelPresets ?? [];
    const preset = resolveModelPreset(
      presets,
      settingsSnapshot.settings.translationModelPresetId,
    );

    return createTranslationCacheIdentity(
      preset?.baseUrl,
      preset?.model,
      settingsSnapshot.settings.translationSourceLanguage,
    );
  } catch {
    return null;
  }
}

type CacheChangeListener = (item: WorkspaceItem, targetLanguage: string, cleared: boolean) => void;
const cacheChangeListeners = new Set<CacheChangeListener>();

export function subscribeTranslationCacheChanges(listener: CacheChangeListener) {
  cacheChangeListeners.add(listener);
  return () => { cacheChangeListeners.delete(listener); };
}

function notifyCacheChange(item: WorkspaceItem, targetLanguage: string, cleared: boolean) {
  for (const listener of cacheChangeListeners) listener(item, targetLanguage, cleared);
}

export function translationCacheSessionKey(
  item: WorkspaceItem,
  targetLanguage: string,
): string {
  const itemKey = item.workspaceId || item.itemKey || item.title || 'document';
  return `${itemKey}\u0000${item.sourceRevision ?? 0}\u0000${targetLanguage.trim()}`;
}

export interface TranslationCacheRestoreToken {
  key: string;
  generation: number;
}

/**
 * 开始一次磁盘译文恢复。返回 null 表示当前文稿+目标语言在本会话内已被清除，
 * 不应再读磁盘；返回 token 时，读取完成后再用
 * `isTranslationCacheRestoreTokenCurrent` 判断期间是否发生过清除。
 */
export function beginTranslationCacheRestore(
  item: WorkspaceItem,
  targetLanguage: string,
): TranslationCacheRestoreToken | null {
  const key = translationCacheSessionKey(item, targetLanguage);

  if (clearedTranslationCacheKeys.has(key)) {
    return null;
  }

  return { key, generation: translationCacheEpochs.get(key) ?? 0 };
}

export function isTranslationCacheRestoreTokenCurrent(
  token: TranslationCacheRestoreToken,
): boolean {
  return (translationCacheEpochs.get(token.key) ?? 0) === token.generation;
}

export function markTranslationCacheCleared(
  item: WorkspaceItem,
  targetLanguage: string,
): void {
  const key = translationCacheSessionKey(item, targetLanguage);

  clearedTranslationCacheKeys.add(key);
  translationCacheEpochs.set(key, (translationCacheEpochs.get(key) ?? 0) + 1);
  notifyCacheChange(item, targetLanguage, true);
}

export function hasTranslationCacheClearedMarker(
  item: WorkspaceItem,
  targetLanguage: string,
): boolean {
  return clearedTranslationCacheKeys.has(translationCacheSessionKey(item, targetLanguage));
}

export function clearTranslationCacheClearedMarker(
  item: WorkspaceItem,
  targetLanguage: string,
): void {
  clearedTranslationCacheKeys.delete(translationCacheSessionKey(item, targetLanguage));
}

/** 测试用：清空会话内的 epoch / 清除标记 / 内存基线快照。 */
export function resetTranslationCacheSessionState(): void {
  translationCacheEpochs.clear();
  clearedTranslationCacheKeys.clear();
  translationCacheBaselineGlobalGeneration += 1;
}

function normalizeCacheRoot(value: string): string {
  return value.trim().replace(/[\\/]+$/, '');
}

async function resolveFallbackTranslationCacheRoot(
  primaryRoot: string,
  resolver: () => Promise<string>,
): Promise<string> {
  const fallbackRoot = normalizeCacheRoot(await resolver());

  if (!fallbackRoot || fallbackRoot === normalizeCacheRoot(primaryRoot)) {
    return '';
  }

  return fallbackRoot;
}

function translationCacheErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hasAllTranslations(
  cachedTranslations: TranslationMap,
  expectedTranslations: TranslationMap,
): boolean {
  for (const [blockId, translatedText] of Object.entries(expectedTranslations)) {
    if ((cachedTranslations[blockId] ?? '').trim() !== translatedText.trim()) {
      return false;
    }
  }

  return true;
}

async function enqueueTranslationCacheWrite<T>(
  cachePath: string,
  write: () => Promise<T>,
): Promise<T> {
  const previousWrite = translationCacheWriteChains.get(cachePath) ?? Promise.resolve();
  const nextWrite = previousWrite.catch(() => undefined).then(write);

  translationCacheWriteChains.set(cachePath, nextWrite);

  try {
    return await nextWrite;
  } finally {
    if (translationCacheWriteChains.get(cachePath) === nextWrite) {
      translationCacheWriteChains.delete(cachePath);
    }
  }
}

/** 等待当前文稿+目标语言已经排队的写盘/按块删缓存/全清操作落定（仅供队列外的读取路径使用）。 */
export async function awaitPendingTranslationCacheWrites(
  item: WorkspaceItem,
  targetLanguage: string,
): Promise<void> {
  const key = translationCacheSessionKey(item, targetLanguage);
  const pending = translationCacheWriteChains.get(key);
  if (pending) {
    await pending.catch(() => undefined);
  }
}

export interface TranslationCacheReadResult {
  path: string;
  sourceLanguage: string;
  targetLanguage: string;
  translatedAt: string;
  translations: TranslationMap;
  /** 译文写入时记录的源文本指纹；旧版缓存没有该字段 */
  sourceHashes: TranslationSourceHashes;
}

function translationCacheCompleteness(result: TranslationCacheReadResult): number {
  return Object.keys(result.translations).length;
}

function translationCacheTime(result: TranslationCacheReadResult): number {
  const value = Date.parse(result.translatedAt);
  return Number.isFinite(value) ? value : 0;
}

function readSourceHashes(value: unknown): TranslationSourceHashes {
  const hashes: TranslationSourceHashes = {};

  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return hashes;
  }

  for (const [blockId, hash] of Object.entries(value as Record<string, unknown>)) {
    const nextBlockId = blockId.trim();
    const nextHash = typeof hash === 'string' ? hash.trim() : '';

    if (nextBlockId && nextHash) {
      hashes[nextBlockId] = nextHash;
    }
  }

  return hashes;
}

function pruneSourceHashes(
  sourceHashes: TranslationSourceHashes,
  translations: TranslationMap,
): TranslationSourceHashes {
  const pruned: TranslationSourceHashes = {};

  for (const [blockId, hash] of Object.entries(sourceHashes)) {
    if (blockId in translations) {
      pruned[blockId] = hash;
    }
  }

  return pruned;
}

export async function readTranslationCache({
  item,
  mineruCacheDir,
  targetLanguage,
  identity,
  readText = defaultReadText,
  resolveFallbackRoot = resolveDefaultTranslationCacheRoot,
  resolveIdentity = resolveDefaultTranslationCacheIdentity,
}: {
  item: WorkspaceItem;
  mineruCacheDir: string;
  targetLanguage: string;
  identity?: TranslationCacheIdentity | null;
  readText?: (path: string) => Promise<string | null>;
  resolveFallbackRoot?: () => Promise<string>;
  resolveIdentity?: () => Promise<TranslationCacheIdentity | null>;
}): Promise<TranslationCacheReadResult | null> {
  const primaryRoot = normalizeCacheRoot(mineruCacheDir);

  if (!primaryRoot) {
    return null;
  }

  const resolvedIdentity = identity === undefined ? await resolveIdentity() : identity;
  let lastReadError: unknown = null;

  const readCandidates = async (candidatePaths: string[]) => {
    const results: TranslationCacheReadResult[] = [];

    for (const candidatePath of candidatePaths) {
      try {
        const raw = await readText(candidatePath);
        if (!raw) {
          continue;
        }

        const parsed = JSON.parse(raw) as Partial<TranslationCacheEnvelope>;
        const translations = normalizeTranslationMap(parsed?.translations);

        if (Object.keys(translations).length === 0) {
          continue;
        }

        results.push({
          path: candidatePath,
          sourceLanguage: parsed?.sourceLanguage ?? '',
          targetLanguage: parsed?.targetLanguage ?? targetLanguage,
          translatedAt: parsed?.translatedAt ?? '',
          translations,
          sourceHashes: readSourceHashes(parsed?.sourceHashes),
        });
      } catch (error) {
        lastReadError = error;
        continue;
      }
    }

    return results;
  };

  const readRootCandidates = async (root: string) => {
    const results: TranslationCacheReadResult[] = [];

    // 一个文稿最多有三种历史目录布局。保持原来的提前退出策略：某个布局
    // 读到有效缓存后就不再扫后续布局，但同一布局内会同时读新身份缓存和
    // 旧版 <targetLanguage>.json，合并两边的块。
    for (const cachePaths of buildMineruCachePathCandidates(root, item)) {
      const layoutResults = await readCandidates(
        buildMineruTranslationCachePathCandidatesForLayout(
          cachePaths,
          targetLanguage,
          resolvedIdentity,
        ),
      );

      if (layoutResults.length > 0) {
        results.push(...layoutResults);
        break;
      }
    }

    return results;
  };

  const primaryResults = await readRootCandidates(primaryRoot);
  const fallbackRoot = await resolveFallbackTranslationCacheRoot(
    primaryRoot,
    resolveFallbackRoot,
  );
  const fallbackResults = fallbackRoot
    ? await readRootCandidates(fallbackRoot)
    : [];
  const allResults = [...primaryResults, ...fallbackResults];

  if (allResults.length === 0) {
    if (lastReadError) {
      const message = lastReadError instanceof Error
        ? lastReadError.message
        : String(lastReadError);
      throw new Error(`Failed to read translation cache: ${message}`);
    }

    return null;
  }

  // 最完整的缓存作为基准，其余候选只补齐缺失块：新身份缓存、旧版
  // <targetLanguage>.json 和备用缓存目录里的历史译文都能继续生效，
  // 但不会用更旧的译文覆盖更完整的缓存。当前模型的身份缓存优先于旧版
  // 语言缓存，避免旧缓存块更多时把当前模型刚写入的译文盖掉；同一优先级
  // 内再按完整度和写入时间排序。
  const identityFileName = resolvedIdentity
    ? buildMineruTranslationCacheFileName(targetLanguage, resolvedIdentity).toLowerCase()
    : '';
  const isCurrentIdentityResult = (result: TranslationCacheReadResult) =>
    Boolean(identityFileName)
    && getFileNameFromPath(result.path).toLowerCase() === identityFileName;
  const sortedResults = [...allResults].sort((left, right) => {
    const identityRank = Number(isCurrentIdentityResult(right))
      - Number(isCurrentIdentityResult(left));

    if (identityRank !== 0) {
      return identityRank;
    }

    const completeness = translationCacheCompleteness(right) - translationCacheCompleteness(left);

    return completeness !== 0
      ? completeness
      : translationCacheTime(right) - translationCacheTime(left);
  });
  const bestResult = sortedResults[0];
  const mergedTranslations: TranslationMap = {};
  const mergedSourceHashes: TranslationSourceHashes = {};

  for (const result of sortedResults) {
    for (const [blockId, translatedText] of Object.entries(result.translations)) {
      if (!(blockId in mergedTranslations)) {
        mergedTranslations[blockId] = translatedText;
        const sourceHash = result.sourceHashes[blockId];
        if (sourceHash) mergedSourceHashes[blockId] = sourceHash;
      }
    }
  }

  return {
    ...bestResult,
    translations: mergedTranslations,
    sourceHashes: pruneSourceHashes(mergedSourceHashes, mergedTranslations),
  };
}

interface TranslationCacheWriteOptions {
  item: WorkspaceItem;
  mineruCacheDir: string;
  sourceLanguage: string;
  targetLanguage: string;
  translations: TranslationMap;
  /** 本次写入的译文对应的块级源文本指纹；旧调用方可省略。 */
  sourceHashes?: TranslationSourceHashes | null;
  /** 本次写入需要从旧磁盘缓存中显式剔除的 blockId（不被旧缓存合并复活）。 */
  pruneBlockIds?: Iterable<string> | null;
  identity?: TranslationCacheIdentity | null;
  writeText?: (path: string, content: string) => Promise<void>;
  readText?: (path: string) => Promise<string | null>;
  resolveFallbackRoot?: () => Promise<string>;
  resolveIdentity?: () => Promise<TranslationCacheIdentity | null>;
}

// A clear spans every model, layout and fallback root for this language. Queue the
// whole operation by document revision before taking the individual file locks.
export function writeTranslationCache(options: TranslationCacheWriteOptions): Promise<string | null> {
  const key = translationCacheSessionKey(options.item, options.targetLanguage);
  const generation = translationCacheEpochs.get(key) ?? 0;
  return enqueueTranslationCacheWrite(key, async () => {
    if ((translationCacheEpochs.get(key) ?? 0) !== generation) return null;
    const savedPath = await saveTranslationFiles(options);
    if (savedPath && (translationCacheEpochs.get(key) ?? 0) === generation) {
      clearTranslationCacheClearedMarker(options.item, options.targetLanguage);
      notifyCacheChange(options.item, options.targetLanguage, false);
    }
    return savedPath;
  });
}

async function saveTranslationFiles({
  item,
  mineruCacheDir,
  sourceLanguage,
  targetLanguage,
  translations,
  sourceHashes,
  pruneBlockIds,
  identity,
  writeText = defaultWriteText,
  readText = defaultReadText,
  resolveFallbackRoot = resolveDefaultTranslationCacheRoot,
  resolveIdentity = resolveDefaultTranslationCacheIdentity,
}: TranslationCacheWriteOptions): Promise<string | null> {
  const primaryRoot = normalizeCacheRoot(mineruCacheDir);

  if (!primaryRoot) {
    return null;
  }

  const resolvedIdentity = identity === undefined ? await resolveIdentity() : identity;
  const incomingTranslations = normalizeTranslationMap(translations);
  const incomingSourceHashes = pruneSourceHashes(
    readSourceHashes(sourceHashes),
    incomingTranslations,
  );
  const primaryPath = buildMineruTranslationCachePath(
    primaryRoot,
    item,
    targetLanguage,
    resolvedIdentity,
  );

  // 同一缓存文件的写入都走这把进程内锁：首次写入或基线失效时才读回磁盘上的
  // 旧译文，连续翻译期间直接复用内存中已合并的最新基线快照，避免每批重读 +
  // JSON.parse 10–25 MB 文件。限制：锁与内存基线只覆盖当前渲染进程；多窗口
  // 或独立 MCP 进程同时写同一文件时，原子替换只能保证文件不撕裂。
  const sessionKey = translationCacheSessionKey(item, targetLanguage);
  return enqueueTranslationCacheWrite(primaryPath, async () => {
    // 用户刚清除缓存且磁盘删除失败时，会话清除标记仍在；此时不要把旧文件
    // 合并回来，否则下一次翻译会把刚清除的旧译文重新写进缓存。
    let existingTranslations: TranslationMap = {};
    let existingSourceHashes: TranslationSourceHashes = {};
    if (hasTranslationCacheClearedMarker(item, targetLanguage)) {
      deleteCachedBaseline(readText, primaryPath);
    } else {
      const cachedBaseline = getCachedBaseline(readText, primaryPath, sessionKey);
      if (cachedBaseline) {
        existingTranslations = cachedBaseline.translations;
        existingSourceHashes = cachedBaseline.sourceHashes;
      } else {
        const existingCache = await readTranslationCache({
          item,
          mineruCacheDir: primaryRoot,
          targetLanguage,
          identity: resolvedIdentity,
          readText,
          resolveFallbackRoot,
        }).catch((error) => {
          console.warn('Failed to read the translation cache before merging', error);
          return null;
        });
        existingTranslations = existingCache?.translations ?? {};
        existingSourceHashes = existingCache?.sourceHashes ?? {};
      }
    }
    const mergedTranslations: TranslationMap = {
      ...existingTranslations,
    };
    const mergedSourceHashes: TranslationSourceHashes = {
      ...existingSourceHashes,
    };

    if (pruneBlockIds) {
      for (const rawBlockId of pruneBlockIds) {
        const blockId = rawBlockId.trim();
        if (!blockId) continue;
        delete mergedTranslations[blockId];
        delete mergedSourceHashes[blockId];
      }
    }

    Object.assign(mergedTranslations, incomingTranslations);
    // 旧版缓存没有指纹，只有本次新写入的块带指纹；合并时按块覆盖，
    // 并剪掉已经没有译文的块，避免缓存文件无限增长。本次重写的块即使
    // 没有携带指纹，也必须丢掉旧指纹，否则新译文会被旧指纹判成过期。

    for (const blockId of Object.keys(incomingTranslations)) {
      delete mergedSourceHashes[blockId];
    }

    Object.assign(mergedSourceHashes, incomingSourceHashes);
    const prunedSourceHashes = pruneSourceHashes(mergedSourceHashes, mergedTranslations);
    const payload: TranslationCacheEnvelope = {
      version: 2,
      sourceLanguage,
      targetLanguage,
      translatedAt: new Date().toISOString(),
      translations: mergedTranslations,
      sourceHashes: prunedSourceHashes,
    };
    // 紧凑 JSON 落盘（无缩进）：节省 ~25% 体积与序列化耗时，格式与既有 JSON 缓存 100% 兼容。
    const content = JSON.stringify(payload);
    const preferredFallbackRoot = translationCacheFallbackRoots.get(primaryPath);

    if (preferredFallbackRoot) {
      const preferredFallbackPath = buildMineruTranslationCachePath(
        preferredFallbackRoot,
        item,
        targetLanguage,
        resolvedIdentity,
      );

      try {
        await enqueueTranslationCacheWrite(
          preferredFallbackPath,
          () => writeText(preferredFallbackPath, content),
        );
        setCachedBaseline(readText, primaryPath, sessionKey, mergedTranslations, prunedSourceHashes);
        return preferredFallbackPath;
      } catch {
        translationCacheFallbackRoots.delete(primaryPath);
      }
    }

    try {
      // 已经在 primaryPath 的写锁里，直接写，不能再 enqueue 同一路径。
      await writeText(primaryPath, content);
      translationCacheFallbackRoots.delete(primaryPath);
      setCachedBaseline(readText, primaryPath, sessionKey, mergedTranslations, prunedSourceHashes);
      return primaryPath;
    } catch (primaryError) {
      deleteCachedBaseline(readText, primaryPath);
      // 译文可能已经在缓存里（例如只读文件、重复点击全文翻译、上一次进度写入
      // 已完整落盘）。先读回比对，避免为了重写一份完全相同的数据而报错或再
      // 复制一份到备用目录。
      const existingCacheAfterFailure = await readTranslationCache({
        item,
        mineruCacheDir: primaryRoot,
        targetLanguage,
        identity: resolvedIdentity,
        readText,
        resolveFallbackRoot,
      }).catch(() => null);

      if (
        existingCacheAfterFailure
        && hasAllTranslations(existingCacheAfterFailure.translations, mergedTranslations)
      ) {
        console.warn(
          `Translation cache write failed under ${primaryPath}, but the existing cache already contains every translation.`,
          primaryError,
        );
        setCachedBaseline(
          readText,
          primaryPath,
          sessionKey,
          existingCacheAfterFailure.translations,
          existingCacheAfterFailure.sourceHashes,
        );
        return existingCacheAfterFailure.path;
      }

      const fallbackRoot = await resolveFallbackTranslationCacheRoot(
        primaryRoot,
        resolveFallbackRoot,
      );

      if (!fallbackRoot) {
        throw primaryError;
      }

      const fallbackPath = buildMineruTranslationCachePath(
        fallbackRoot,
        item,
        targetLanguage,
        resolvedIdentity,
      );

      try {
        await enqueueTranslationCacheWrite(
          fallbackPath,
          () => writeText(fallbackPath, content),
        );
        translationCacheFallbackRoots.set(primaryPath, fallbackRoot);
        setCachedBaseline(readText, primaryPath, sessionKey, mergedTranslations, prunedSourceHashes);
        console.warn(
          `Translation cache write failed under ${primaryPath}; saved to the default cache instead.`,
          primaryError,
        );
        return fallbackPath;
      } catch (fallbackError) {
        throw new Error(
          `译文缓存写入失败。主缓存目录：${translationCacheErrorMessage(primaryError)}；备用缓存目录：${translationCacheErrorMessage(fallbackError)}`,
        );
      }
    }
  });
}

export interface ThrottledTranslationCacheWriterOptions {
  item: WorkspaceItem;
  mineruCacheDir: string;
  sourceLanguage: string;
  targetLanguage: string;
  identity?: TranslationCacheIdentity | null;
  /** 节流时间间隔（毫秒），默认 5000 ms。 */
  flushIntervalMs?: number;
  /** 累计待落盘块数阈值，默认 80 块。 */
  flushBlockThreshold?: number;
  writeText?: (path: string, content: string) => Promise<void>;
  readText?: (path: string) => Promise<string | null>;
  resolveFallbackRoot?: () => Promise<string>;
  resolveIdentity?: () => Promise<TranslationCacheIdentity | null>;
  now?: () => number;
  onError?: (error: unknown) => void;
  onFlush?: (savedPath: string | null, flushedCount: number) => void;
}

export interface ThrottledTranslationCacheWriter {
  enqueue: (
    deltaTranslations: TranslationMap,
    deltaSourceHashes?: TranslationSourceHashes | null,
  ) => Promise<string | null>;
  flush: () => Promise<string | null>;
  getPendingCount: () => number;
  getFlushCount: () => number;
  dispose: () => void;
}

/**
 * 节流/批量合并译文缓存写入器：
 * 在全文翻译期间累积多批增量译文，按时间间隔（默认 5 秒）或块数阈值（默认 ≥80 块）
 * 合并落盘，并在完成/取消/出错时通过 `flush()` 强制把剩余增量写盘，避免 2,000 批全量覆写。
 */
export function createThrottledTranslationCacheWriter(
  options: ThrottledTranslationCacheWriterOptions,
): ThrottledTranslationCacheWriter {
  const flushIntervalMs = Math.max(100, options.flushIntervalMs ?? DEFAULT_THROTTLED_CACHE_FLUSH_INTERVAL_MS);
  const flushBlockThreshold = Math.max(1, options.flushBlockThreshold ?? DEFAULT_THROTTLED_CACHE_FLUSH_BLOCK_THRESHOLD);
  const nowFn = options.now ?? (() => Date.now());

  let pendingTranslations: TranslationMap = {};
  let pendingSourceHashes: TranslationSourceHashes = {};
  let pendingCount = 0;
  let flushCount = 0;
  let lastFlushAt = nowFn();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let flushChain: Promise<string | null> = Promise.resolve(null);
  let disposed = false;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const drainPending = async (): Promise<string | null> => {
    let lastSavedPath: string | null = null;

    while (pendingCount > 0) {
      const batchTranslations = pendingTranslations;
      const batchSourceHashes = pendingSourceHashes;
      const batchSize = pendingCount;
      pendingTranslations = {};
      pendingSourceHashes = {};
      pendingCount = 0;

      try {
        lastSavedPath = await writeTranslationCache({
          item: options.item,
          mineruCacheDir: options.mineruCacheDir,
          sourceLanguage: options.sourceLanguage,
          targetLanguage: options.targetLanguage,
          translations: batchTranslations,
          sourceHashes: batchSourceHashes,
          identity: options.identity,
          writeText: options.writeText,
          readText: options.readText,
          resolveFallbackRoot: options.resolveFallbackRoot,
          resolveIdentity: options.resolveIdentity,
        });
        flushCount += 1;
        lastFlushAt = nowFn();
        options.onFlush?.(lastSavedPath, batchSize);
      } catch (error) {
        // 写盘失败时把尚未被更新覆盖的批次放回队列，确保下次 flush / 结束落盘不丢块。
        for (const [blockId, text] of Object.entries(batchTranslations)) {
          if (!(blockId in pendingTranslations)) {
            pendingTranslations[blockId] = text;
            if (batchSourceHashes[blockId]) {
              pendingSourceHashes[blockId] = batchSourceHashes[blockId];
            }
          }
        }
        pendingCount = Object.keys(pendingTranslations).length;
        options.onError?.(error);
        throw error;
      }
    }

    return lastSavedPath;
  };

  const flush = (): Promise<string | null> => {
    clearTimer();
    const run = flushChain.catch(() => null).then(() => drainPending());
    flushChain = run;
    return run;
  };

  const scheduleTimer = () => {
    if (disposed || timer !== null || pendingCount === 0) {
      return;
    }
    const elapsed = Math.max(0, nowFn() - lastFlushAt);
    const delay = Math.max(1, flushIntervalMs - elapsed);
    timer = setTimeout(() => {
      timer = null;
      if (pendingCount > 0) {
        void flush().catch(() => undefined);
      }
    }, delay);
  };

  const enqueue = async (
    deltaTranslations: TranslationMap,
    deltaSourceHashes?: TranslationSourceHashes | null,
  ): Promise<string | null> => {
    const normalizedDelta = normalizeTranslationMap(deltaTranslations);
    const deltaKeys = Object.keys(normalizedDelta);
    if (deltaKeys.length === 0) {
      return null;
    }

    for (const blockId of deltaKeys) {
      pendingTranslations[blockId] = normalizedDelta[blockId];
      const nextHash = deltaSourceHashes?.[blockId]?.trim();
      if (nextHash) {
        pendingSourceHashes[blockId] = nextHash;
      } else {
        delete pendingSourceHashes[blockId];
      }
    }
    pendingCount = Object.keys(pendingTranslations).length;

    const elapsed = nowFn() - lastFlushAt;
    if (pendingCount >= flushBlockThreshold || elapsed >= flushIntervalMs) {
      return flush();
    }

    scheduleTimer();
    return null;
  };

  const dispose = () => {
    disposed = true;
    clearTimer();
  };

  return {
    enqueue,
    flush,
    getPendingCount: () => pendingCount,
    getFlushCount: () => flushCount,
    dispose,
  };
}

export interface TranslationCacheDeleteFailure {
  path: string;
  message: string;
}

export interface TranslationCacheDeleteResult {
  deletedPaths: string[];
  failed: TranslationCacheDeleteFailure[];
}

interface TranslationCacheDeleteOptions {
  item: WorkspaceItem;
  mineruCacheDir: string;
  targetLanguage: string;
  identity?: TranslationCacheIdentity | null;
  deleteText?: (path: string) => Promise<boolean>;
  listFiles?: (directory: string) => Promise<string[]>;
  resolveFallbackRoot?: () => Promise<string>;
  resolveIdentity?: () => Promise<TranslationCacheIdentity | null>;
}

export function deleteTranslationCache(options: TranslationCacheDeleteOptions): Promise<TranslationCacheDeleteResult> {
  const key = translationCacheSessionKey(options.item, options.targetLanguage);
  markTranslationCacheCleared(options.item, options.targetLanguage);
  return enqueueTranslationCacheWrite(key, () => deleteTranslationFiles(options));
}

async function deleteTranslationFiles({
  item,
  mineruCacheDir,
  targetLanguage,
  identity,
  deleteText = defaultDeleteText,
  listFiles = defaultListTranslationCacheFiles,
  resolveFallbackRoot = resolveDefaultTranslationCacheRoot,
  resolveIdentity = resolveDefaultTranslationCacheIdentity,
}: TranslationCacheDeleteOptions): Promise<TranslationCacheDeleteResult> {
  const result: TranslationCacheDeleteResult = { deletedPaths: [], failed: [] };
  const primaryRoot = normalizeCacheRoot(mineruCacheDir);

  if (!primaryRoot) {
    return result;
  }

  const resolvedIdentity = identity === undefined ? await resolveIdentity() : identity;
  const fallbackRoot = await resolveFallbackTranslationCacheRoot(
    primaryRoot,
    resolveFallbackRoot,
  );
  const roots = fallbackRoot ? [primaryRoot, fallbackRoot] : [primaryRoot];
  const candidatePaths = new Set<string>();

  for (const root of roots) {
    for (const candidatePath of buildMineruTranslationCachePathCandidates(
      root,
      item,
      targetLanguage,
      resolvedIdentity,
    )) {
      candidatePaths.add(candidatePath);
    }

    // 目录里可能还有其它模型写下的身份缓存；按文件名规则一并清掉。
    // 目录不存在或没有读取权限时退回上面的候选路径，不影响清除主流程。
    for (const cachePaths of buildMineruCachePathCandidates(root, item)) {
      try {
        for (const listedPath of await listFiles(cachePaths.translationsDir)) {
          if (isMineruTranslationCacheFileName(getFileNameFromPath(listedPath), targetLanguage)) {
            candidatePaths.add(listedPath);
          }
        }
      } catch {
        // 目录读取失败时忽略：候选路径删除仍然有效。
      }
    }
  }

  for (const candidatePath of candidatePaths) {
    try {
      // 与写入共用同一把路径锁：已经排队的写入先落盘，然后由删除覆盖，
      // 避免一次清除被更早发起的进度写入重新创建文件。
      const deleted = await enqueueTranslationCacheWrite(
        candidatePath,
        () => deleteText(candidatePath),
      );

      if (deleted) {
        result.deletedPaths.push(candidatePath);
      }
    } catch (error) {
      result.failed.push({
        path: candidatePath,
        message: translationCacheErrorMessage(error),
      });
    }
  }

  return result;
}

export interface TranslationCachePruneBlocksResult {
  updatedPaths: string[];
  deletedPaths: string[];
  failed: TranslationCacheDeleteFailure[];
}

export interface TranslationCachePruneBlocksOptions {
  item: WorkspaceItem;
  mineruCacheDir: string;
  targetLanguage: string;
  blockIds: Iterable<string>;
  identity?: TranslationCacheIdentity | null;
  readText?: (path: string) => Promise<string | null>;
  writeText?: (path: string, content: string) => Promise<void>;
  deleteText?: (path: string) => Promise<boolean>;
  listFiles?: (directory: string) => Promise<string[]>;
  resolveFallbackRoot?: () => Promise<string>;
  resolveIdentity?: () => Promise<TranslationCacheIdentity | null>;
}

function normalizeBlockIdSet(blockIds: Iterable<string>): Set<string> {
  const result = new Set<string>();
  for (const rawBlockId of blockIds) {
    const blockId = typeof rawBlockId === 'string' ? rawBlockId.trim() : '';
    if (blockId) {
      result.add(blockId);
    }
  }
  return result;
}

/**
 * 显式按 blockId 清理磁盘译文缓存（复用文档修订、目标语言、写入队列与 generation 守卫）。
 *
 * 因为 `writeTranslationCache` 写盘会合并旧磁盘缓存，单纯从内存 state 移除块无法
 * 将失效译文从磁盘清除；解析修订还原或重开校验发现过期块时，必须通过本接口
 * 同步清理主/备缓存、旧版语言缓存以及内存基线快照。
 */
export function deleteCachedDocumentTranslationBlocks(
  options: TranslationCachePruneBlocksOptions,
): Promise<TranslationCachePruneBlocksResult> {
  const blockIdSet = normalizeBlockIdSet(options.blockIds);
  if (blockIdSet.size === 0) {
    return Promise.resolve({ updatedPaths: [], deletedPaths: [], failed: [] });
  }

  const key = translationCacheSessionKey(options.item, options.targetLanguage);
  const generation = translationCacheEpochs.get(key) ?? 0;

  return enqueueTranslationCacheWrite(key, async () => {
    if ((translationCacheEpochs.get(key) ?? 0) !== generation) {
      return { updatedPaths: [], deletedPaths: [], failed: [] };
    }
    return pruneTranslationBlockFiles(options, blockIdSet, key, generation);
  });
}

async function pruneTranslationBlockFiles(
  {
    item,
    mineruCacheDir,
    targetLanguage,
    identity,
    readText = defaultReadText,
    writeText = defaultWriteText,
    deleteText = defaultDeleteText,
    listFiles = defaultListTranslationCacheFiles,
    resolveFallbackRoot = resolveDefaultTranslationCacheRoot,
    resolveIdentity = resolveDefaultTranslationCacheIdentity,
  }: TranslationCachePruneBlocksOptions,
  blockIdSet: ReadonlySet<string>,
  sessionKey: string,
  generation: number,
): Promise<TranslationCachePruneBlocksResult> {
  const result: TranslationCachePruneBlocksResult = {
    updatedPaths: [],
    deletedPaths: [],
    failed: [],
  };
  const primaryRoot = normalizeCacheRoot(mineruCacheDir);

  if (!primaryRoot) {
    return result;
  }

  const resolvedIdentity = identity === undefined ? await resolveIdentity() : identity;
  const primaryPath = buildMineruTranslationCachePath(
    primaryRoot,
    item,
    targetLanguage,
    resolvedIdentity,
  );
  const fallbackRoot = await resolveFallbackTranslationCacheRoot(
    primaryRoot,
    resolveFallbackRoot,
  );
  const preferredFallbackRoot = normalizeCacheRoot(
    translationCacheFallbackRoots.get(primaryPath) ?? '',
  );
  const roots = Array.from(
    new Set([primaryRoot, fallbackRoot, preferredFallbackRoot].filter(Boolean)),
  );
  const candidatePaths = new Set<string>();

  for (const root of roots) {
    for (const candidatePath of buildMineruTranslationCachePathCandidates(
      root,
      item,
      targetLanguage,
      resolvedIdentity,
    )) {
      candidatePaths.add(candidatePath);
    }

    for (const cachePaths of buildMineruCachePathCandidates(root, item)) {
      try {
        for (const listedPath of await listFiles(cachePaths.translationsDir)) {
          if (isMineruTranslationCacheFileName(getFileNameFromPath(listedPath), targetLanguage)) {
            candidatePaths.add(listedPath);
          }
        }
      } catch {
        // 目录不存在或读取失败时退回候选路径列表。
      }
    }
  }

  // 无论磁盘文件是否命中，先清掉内存基线快照，避免后续写入把被删块重新合并回磁盘。
  deleteCachedBaseline(readText, primaryPath);
  invalidateTranslationCacheBaselines();

  for (const candidatePath of candidatePaths) {
    if ((translationCacheEpochs.get(sessionKey) ?? 0) !== generation) {
      break;
    }

    try {
      await enqueueTranslationCacheWrite(candidatePath, async () => {
        if ((translationCacheEpochs.get(sessionKey) ?? 0) !== generation) {
          return;
        }

        const raw = await readText(candidatePath);
        if (!raw) {
          return;
        }

        let parsed: Partial<TranslationCacheEnvelope>;
        try {
          parsed = JSON.parse(raw) as Partial<TranslationCacheEnvelope>;
        } catch {
          return;
        }

        const translations = normalizeTranslationMap(parsed?.translations);
        const sourceHashes = readSourceHashes(parsed?.sourceHashes);
        let removedAny = false;

        for (const blockId of blockIdSet) {
          if (blockId in translations) {
            delete translations[blockId];
            removedAny = true;
          }
          if (blockId in sourceHashes) {
            delete sourceHashes[blockId];
            removedAny = true;
          }
        }

        if (!removedAny) {
          return;
        }

        const remainingCount = Object.keys(translations).length;
        if (remainingCount === 0) {
          try {
            const deleted = await deleteText(candidatePath);
            if (deleted) {
              result.deletedPaths.push(candidatePath);
              return;
            }
          } catch {
            // 删除不可用或失败时回退写入空译文包，防止旧块再次被读出。
          }
        }

        const payload: TranslationCacheEnvelope = {
          version: 2,
          sourceLanguage: parsed?.sourceLanguage ?? '',
          targetLanguage: parsed?.targetLanguage ?? targetLanguage,
          translatedAt: parsed?.translatedAt || new Date().toISOString(),
          translations,
          sourceHashes: pruneSourceHashes(sourceHashes, translations),
        };
        await writeText(candidatePath, JSON.stringify(payload));
        result.updatedPaths.push(candidatePath);
      });
    } catch (error) {
      result.failed.push({
        path: candidatePath,
        message: translationCacheErrorMessage(error),
      });
    }
  }

  deleteCachedBaseline(readText, primaryPath);
  invalidateTranslationCacheBaselines();
  return result;
}
