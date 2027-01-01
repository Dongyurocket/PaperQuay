/**
 * MinerU 解析缓存的维护命令：
 *
 *  1. repairMineruCacheImages      修复 content_list 中指向不存在文件的图片引用
 *                                  （历史缺陷：拆分合并时未改写图片路径，见 mineruMerge.cjs）。
 *  2. prepareMineruCacheForReparse 强制重新识别前，备份 translations / summaries / images，
 *                                  并清理上一次的解析产物。
 *  3. finishMineruCacheReparse     重新识别成功后清理备份代。
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const {
  IMAGE_FILE_PATTERN,
  assetBasename,
  collectBlockAssetPaths,
  mapContentListBlocks,
  remapStringValuesDeep,
} = require('./mineruContentList.cjs');
const { cleanString } = require('./utils.cjs');
const { resolveMineruAssetPath } = require('./mineruAssetPaths.cjs');
const { hasUnsafePathSyntax, isUncPath, isWithinRoot } = require('./pathPolicy.cjs');
const { resolveTranslatedPdfStorageDir } = require('./translatedPdfAttachments.cjs');
const {
  buildMineruCachePathCandidates,
} = require('../../src/shared/mineruCachePaths.cjs');
const { canonicalPaperId } = require('../../src/shared/paperIdentity.cjs');

const CONTENT_LIST_FILE_NAMES = ['content_list_v2.json', 'content_list.json'];
const PARSE_OUTPUT_FILE_NAMES = ['content_list_v2.json', 'content_list.json', 'middle.json', 'full.md'];
const CACHE_MARKER_FILE_NAMES = [...PARSE_OUTPUT_FILE_NAMES];
const REPARSE_EXTRA_FILE_NAMES = ['layout.json', 'pdfjs_repair_patch.json'];
const LEGACY_UUID_ARTIFACT_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}_(?:content_list(?:_v2)?\.json|model\.json|origin\.pdf)$/i;
const ORPHAN_UUID_ARTIFACT_PATTERN = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})_(content_list_v2\.json|content_list\.json|model\.json|origin\.pdf)$/i;
const NEVER_PRUNE_CACHE_NAMES = new Set([
  'content_list_v2.json', 'content_list.json', 'middle.json', 'layout.json',
  'full.md', 'paper_reader_manifest.json', 'pdfjs_repair_patch.json',
]);
const MAX_MINERU_ASSET_BYTES = 64 * 1024 * 1024;
const MAX_REPAIR_PATCH_BYTES = 10 * 1024 * 1024;
const BACKUP_TARGET_NAMES = ['translations', 'summaries', 'images'];
const REPARSE_ROLLBACK_DIR_PREFIX = '.reparse-rollback';
const BACKUP_SUFFIX_PATTERN = /\.bak-(\d+)$/;
const MAX_REPAIR_SIGNATURE_CACHE_ENTRIES = 500;
const TRANSIENT_FS_ERROR_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'EMFILE', 'ENFILE']);
const DEFAULT_FS_RETRY_ATTEMPTS = 4;
const DEFAULT_FS_RETRY_BASE_DELAY_MS = 40;

async function withTransientFsRetry(operation, {
  maxAttempts = DEFAULT_FS_RETRY_ATTEMPTS,
  baseDelayMs = DEFAULT_FS_RETRY_BASE_DELAY_MS,
} = {}) {
  let attempt = 0;
  for (;;) {
    attempt += 1;
    try {
      return await operation();
    } catch (error) {
      if (attempt >= maxAttempts || !TRANSIENT_FS_ERROR_CODES.has(error?.code)) {
        throw error;
      }
      const delayMs = baseDelayMs * (2 ** (attempt - 1));
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

function safeRealpathSync(filePath) {
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(filePath) : fs.realpathSync(filePath);
  } catch {
    return null;
  }
}

function canonicalizeExistingAncestor(filePath) {
  const absolute = path.resolve(filePath);
  const real = safeRealpathSync(absolute);
  if (real) return real;
  const suffix = [path.basename(absolute)];
  let ancestor = path.dirname(absolute);
  for (;;) {
    const realAncestor = safeRealpathSync(ancestor);
    if (realAncestor) return path.join(realAncestor, ...suffix);
    const parent = path.dirname(ancestor);
    if (parent === ancestor) return absolute;
    suffix.unshift(path.basename(ancestor));
    ancestor = parent;
  }
}

const { comparablePath } = require('../shared/pathUtils.cjs');

async function pathKind(target) {
  try {
    const stat = await fsp.lstat(target);
    return stat.isDirectory() ? 'directory' : 'file';
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
    throw error;
  }
}

async function listDirectoryNames(directory) {
  try {
    return await fsp.readdir(directory);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return [];
    throw error;
  }
}

async function writeTextFileAtomically(filePath, content) {
  const temporaryPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;

  try {
    await fsp.writeFile(temporaryPath, content, 'utf8');
    await withTransientFsRetry(() => fsp.rename(temporaryPath, filePath));
  } catch (error) {
    await withTransientFsRetry(() => fsp.rm(temporaryPath, { force: true })).catch(() => undefined);
    throw error;
  }
}

function hasUnsafeSegments(normalizedPath) {
  return normalizedPath.split('/').some((segment) => segment === '..');
}

function normalizeLookupName(name) {
  return process.platform === 'win32' ? String(name).toLowerCase() : String(name);
}

function getCachedDirectoryEntries(cacheDir, relDir, dirEntriesCache) {
  const cacheKey = normalizeLookupName(relDir);
  let entries = dirEntriesCache.get(cacheKey);
  if (entries) return entries;

  const targetDir = relDir ? path.join(cacheDir, ...relDir.split('/')) : cacheDir;
  let rawEntries = [];
  try {
    rawEntries = fs.readdirSync(targetDir);
  } catch {
    rawEntries = [];
  }

  entries = new Set(rawEntries.map(normalizeLookupName));
  dirEntriesCache.set(cacheKey, entries);
  return entries;
}

/**
 * 解析单条图片引用：
 *  - 已经是本地绝对路径 / 远程 URL：原样返回
 *  - 目标文件存在：原样返回（基于预读目录 Set 做 O(1) 存在性检查，避免 1,500 次同步 existsSync）
 *  - 目标缺失但 images/ 下存在唯一的 part_<N>_<basename>：返回改写后的相对路径
 *  - 其余（真缺失或有多个候选）：返回 null
 */
function resolveImageReference(rawPath, cacheDir, imageNamesByBasename, dirEntriesCache) {
  const trimmed = String(rawPath ?? '').trim();
  if (!trimmed) return rawPath;
  if (/^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\')) return rawPath;
  if (/^[a-zA-Z][a-zA-Z+.-]*:\/\//.test(trimmed)) return rawPath;

  const normalized = trimmed.replace(/\\/g, '/');
  if (hasUnsafeSegments(normalized)) return null;

  const segments = normalized.split('/').filter((segment) => segment && segment !== '.');
  if (segments.length > 0) {
    const fileName = segments[segments.length - 1];
    const relDir = segments.slice(0, -1).join('/');
    const entries = getCachedDirectoryEntries(cacheDir, relDir, dirEntriesCache);
    if (entries.has(normalizeLookupName(fileName))) return rawPath;
  }

  const candidates = imageNamesByBasename.get(assetBasename(normalized));
  if (!candidates || candidates.length !== 1) return null;

  return `images/${candidates[0]}`;
}

/**
 * 修复一个缓存目录中 content_list 的图片引用。
 *
 * 幂等：已经正确的引用不会被改写；返回统计便于界面反馈与回归测试。
 *
 * 进程内按「content_list 的 mtime + size + images/ 目录存在性与条目数」做有界 LRU 记忆化：
 * 阅读器每次打开文档都会调用本函数，文件或 images/ 目录真的变化过才重新解析 JSON。
 */
const repairedContentListSignatures = new Map();

function getCachedRepairSignature(memoKey) {
  const entry = repairedContentListSignatures.get(memoKey);
  if (!entry) return undefined;
  repairedContentListSignatures.delete(memoKey);
  repairedContentListSignatures.set(memoKey, entry);
  return entry;
}

function setCachedRepairSignature(memoKey, value) {
  if (repairedContentListSignatures.has(memoKey)) {
    repairedContentListSignatures.delete(memoKey);
  }
  repairedContentListSignatures.set(memoKey, value);
  while (repairedContentListSignatures.size > MAX_REPAIR_SIGNATURE_CACHE_ENTRIES) {
    const oldestKey = repairedContentListSignatures.keys().next().value;
    if (oldestKey === undefined) break;
    repairedContentListSignatures.delete(oldestKey);
  }
}

function repairSignatureMemoKey(directory) {
  const resolved = path.resolve(directory);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function readContentListSignature(directory) {
  const parts = [];

  for (const fileName of CONTENT_LIST_FILE_NAMES) {
    const stat = await fsp.stat(path.join(directory, fileName)).catch(() => null);
    parts.push(stat ? `${fileName}:${stat.mtimeMs}:${stat.size}` : `${fileName}:-`);
  }

  const imagesDir = path.join(directory, 'images');
  const imagesStat = await fsp.stat(imagesDir).catch(() => null);
  if (imagesStat?.isDirectory()) {
    const imageEntries = await listDirectoryNames(imagesDir);
    parts.push(`images:dir:${imagesStat.mtimeMs}:${imageEntries.length}`);
  } else {
    parts.push('images:-');
  }

  return parts.join('|');
}

async function repairMineruCacheImages({ directory }) {
  const resolvedDirectory = path.resolve(cleanString(directory));
  if (!resolvedDirectory) throw new Error('MinerU cache directory cannot be empty');

  const signature = await readContentListSignature(resolvedDirectory);
  const memoKey = repairSignatureMemoKey(resolvedDirectory);
  const memo = getCachedRepairSignature(memoKey);

  if (memo && memo.signature === signature) {
    // 文件与 images/ 自上次修复后没有变化：不再解析大 JSON，也不重复上报修复条数，
    // 否则界面会把同一批修复当成新修复再次汇报。
    return { ...memo.report, fixed: 0, changedFiles: [], memoized: true };
  }

  const imageNames = await listDirectoryNames(path.join(resolvedDirectory, 'images'));
  const existingImageNames = new Set(imageNames.map(normalizeLookupName));
  const dirEntriesCache = new Map([[normalizeLookupName('images'), existingImageNames]]);
  const imageNamesByBasename = new Map();

  for (const name of imageNames) {
    const prefixed = /^part_\d+_(.+)$/.exec(name);
    const basename = prefixed ? prefixed[1] : name;
    const bucket = imageNamesByBasename.get(basename) ?? [];
    bucket.push(name);
    imageNamesByBasename.set(basename, bucket);
  }

  const report = {
    directory: resolvedDirectory,
    imageFileCount: imageNames.length,
    scannedFiles: [],
    changedFiles: [],
    scannedRefs: 0,
    fixed: 0,
    unresolved: 0,
    unresolvedSamples: [],
    memoized: false,
  };

  for (const fileName of CONTENT_LIST_FILE_NAMES) {
    const filePath = path.join(resolvedDirectory, fileName);
    if ((await pathKind(filePath)) !== 'file') continue;

    let parsed;
    try {
      parsed = JSON.parse(await fsp.readFile(filePath, 'utf8'));
    } catch {
      continue;
    }

    report.scannedFiles.push(fileName);

    let fileChanged = false;

    const repaired = mapContentListBlocks(parsed, (block) => {
      const assetPaths = new Set(collectBlockAssetPaths(block));
      if (assetPaths.size === 0) return block;

      return remapStringValuesDeep(block, (value) => {
        if (!assetPaths.has(value)) return value;

        report.scannedRefs += 1;
        const resolvedRef = resolveImageReference(
          value,
          resolvedDirectory,
          imageNamesByBasename,
          dirEntriesCache,
        );

        if (resolvedRef === value) return value;

        if (resolvedRef == null) {
          report.unresolved += 1;
          if (report.unresolvedSamples.length < 5) report.unresolvedSamples.push(value);
          return value;
        }

        report.fixed += 1;
        fileChanged = true;
        return resolvedRef;
      });
    });

    if (fileChanged && repaired) {
      await writeTextFileAtomically(filePath, JSON.stringify(repaired));
      report.changedFiles.push(fileName);
    }
  }

  setCachedRepairSignature(memoKey, {
    signature: await readContentListSignature(resolvedDirectory),
    report,
  });

  return report;
}

/**
 * 强制重新识别前的准备：清理上一代备份 → 备份 translations / summaries / images
 * → 将即将清除的解析产物（content_list*.json / middle.json / full.md）归档至回滚备份目录，
 * 并备份 layout / repair sidecar / 旧 UUID 产物。
 *
 * 备份而不是直接删除的原因：
 *   1. 译文与摘要按 blockId（page-N-block-M）索引，重新识别后 blockId 顺序会变，
 *      旧数据必须与新结果隔离，否则会静默错配到别的段落；
 *   2. 重新识别失败时可通过回滚备份完整恢复原解析产物，不丢失既有缓存。
 */
async function prepareMineruCacheForReparse({ directory, fsOps = fsp }) {
  const resolvedDirectory = path.resolve(cleanString(directory));
  if (!resolvedDirectory) throw new Error('MinerU cache directory cannot be empty');

  repairedContentListSignatures.delete(repairSignatureMemoKey(resolvedDirectory));

  const stamp = Date.now();
  const existing = await listDirectoryNames(resolvedDirectory);

  const removedStaleBackups = [];
  for (const name of existing) {
    if (!BACKUP_SUFFIX_PATTERN.test(name)) continue;
    await withTransientFsRetry(() => fsOps.rm(path.join(resolvedDirectory, name), { recursive: true, force: true }));
    removedStaleBackups.push(name);
  }

  const movedEntries = [];
  const backups = [];
  const removedFiles = [];
  let rollbackBackupDir = null;

  try {
    for (const name of BACKUP_TARGET_NAMES) {
      const source = path.join(resolvedDirectory, name);
      if (!(await pathKind(source))) continue;

      const destination = `${source}.bak-${stamp}`;
      await withTransientFsRetry(() => fsOps.rm(destination, { recursive: true, force: true }));
      await withTransientFsRetry(() => fsOps.rename(source, destination));
      movedEntries.push({ source, destination });
      backups.push({ name, backupName: path.basename(destination) });
    }

    const rollbackDirName = `${REPARSE_ROLLBACK_DIR_PREFIX}.bak-${stamp}`;
    const rollbackDirPath = path.join(resolvedDirectory, rollbackDirName);
    for (const name of PARSE_OUTPUT_FILE_NAMES) {
      const target = path.join(resolvedDirectory, name);
      if (!(await pathKind(target))) continue;
      if (!rollbackBackupDir) {
        await fsOps.mkdir(rollbackDirPath, { recursive: true });
        rollbackBackupDir = rollbackDirName;
      }
      const backupTarget = path.join(rollbackDirPath, name);
      await withTransientFsRetry(() => fsOps.rm(backupTarget, { force: true }));
      await withTransientFsRetry(() => fsOps.rename(target, backupTarget));
      movedEntries.push({ source: target, destination: backupTarget });
      removedFiles.push(name);
    }

    const extraNames = new Set([
      ...REPARSE_EXTRA_FILE_NAMES,
      ...existing.filter((name) => LEGACY_UUID_ARTIFACT_PATTERN.test(name)),
    ]);
    for (const name of extraNames) {
      const source = path.join(resolvedDirectory, name);
      let stat;
      try {
        stat = await fsOps.lstat(source);
      } catch (error) {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') continue;
        throw error;
      }
      if (!stat.isFile()) continue;
      const destination = `${source}.bak-${stamp}`;
      await withTransientFsRetry(() => fsOps.rename(source, destination));
      movedEntries.push({ source, destination });
      backups.push({ name, backupName: path.basename(destination) });
    }
  } catch (error) {
    // 准备阶段半途失败时尽力回滚已移动条目，避免缓存处于半破坏状态；
    // 仅当全部条目迁回成功时才移除空回滚目录（用 rmdir 保护非空目录不被误删）。
    let allRestored = true;
    for (const entry of movedEntries.reverse()) {
      try {
        await withTransientFsRetry(() => fsOps.rename(entry.destination, entry.source));
      } catch {
        allRestored = false;
      }
    }
    if (rollbackBackupDir && allRestored && typeof fsOps.rmdir === 'function') {
      await withTransientFsRetry(() => fsOps.rmdir(path.join(resolvedDirectory, rollbackBackupDir))).catch(() => undefined);
    }
    throw error;
  }

  return {
    directory: resolvedDirectory,
    removedStaleBackups,
    backups,
    removedFiles,
    rollbackBackupDir,
  };
}

/**
 * 重新识别成功（success !== false）后清理备份代；
 * 失败（success === false）时保留备份代并从最新备份代无损恢复缺失的原解析产物与派生目录。
 */
async function finishMineruCacheReparse({ directory, success = true, fsOps = fsp }) {
  const resolvedDirectory = path.resolve(cleanString(directory));
  if (!resolvedDirectory) throw new Error('MinerU cache directory cannot be empty');

  repairedContentListSignatures.delete(repairSignatureMemoKey(resolvedDirectory));

  const entries = await listDirectoryNames(resolvedDirectory);
  if (success === false) {
    const backupEntries = [];
    let latestStamp = -1;
    for (const name of entries) {
      const match = BACKUP_SUFFIX_PATTERN.exec(name);
      if (!match) continue;
      const stamp = Number(match[1]);
      if (!Number.isFinite(stamp)) continue;
      if (stamp > latestStamp) latestStamp = stamp;
      backupEntries.push({ name, stamp, baseName: name.slice(0, match.index) });
    }

    const restored = [];
    for (const entry of backupEntries) {
      if (entry.stamp !== latestStamp) continue;
      const backupPath = path.join(resolvedDirectory, entry.name);
      if (entry.baseName === REPARSE_ROLLBACK_DIR_PREFIX) {
        const rollbackFiles = await listDirectoryNames(backupPath);
        for (const fileName of rollbackFiles) {
          const sourceFile = path.join(backupPath, fileName);
          const targetFile = path.join(resolvedDirectory, fileName);
          if (await pathKind(targetFile)) continue;
          await withTransientFsRetry(() => fsOps.copyFile(sourceFile, targetFile));
          restored.push(fileName);
        }
        continue;
      }

      if (!entry.baseName) continue;
      const targetPath = path.join(resolvedDirectory, entry.baseName);
      if (await pathKind(targetPath)) continue;
      const kind = await pathKind(backupPath);
      if (!kind) continue;
      if (kind === 'directory') {
        await withTransientFsRetry(() => fsOps.cp(backupPath, targetPath, { recursive: true, force: false }));
      } else {
        await withTransientFsRetry(() => fsOps.copyFile(backupPath, targetPath));
      }
      restored.push(entry.baseName);
    }

    return { directory: resolvedDirectory, removed: [], restored };
  }

  const removed = [];
  for (const name of entries) {
    if (!BACKUP_SUFFIX_PATTERN.test(name)) continue;
    await withTransientFsRetry(() => fsOps.rm(path.join(resolvedDirectory, name), { recursive: true, force: true }));
    removed.push(name);
  }

  return { directory: resolvedDirectory, removed };
}

/**
 * 写/删/修复/重解析只允许：
 *   1. 默认 MinerU 缓存根（appPaths.mineruCacheDir，主进程决定）；
 *   2. 已在 appSettings 中配置为 mineruCacheDir 且经 pathPolicy 写授权的自定义 MinerU 缓存根。
 *
 * 严格经过 realpath / 最近存在祖先规范化（处理符号链接、junction 与 Windows 8.3 短路径），
 * 不再放行任意其他写授权目录（例如 Notes Vault、BibTeX 导出目录、dataDir 根或 .settings）。
 */
function createCacheDirectoryGuard({ appPaths, appSettings, pathPolicy }) {
  const rawDefaultRoot = cleanString(appPaths?.mineruCacheDir);
  const rawDataDir = cleanString(appPaths?.dataDir);

  return (directory) => {
    const raw = cleanString(directory);
    if (!raw) throw new Error('MinerU cache directory cannot be empty');
    if (!path.isAbsolute(raw) || isUncPath(raw) || hasUnsafePathSyntax(raw)) {
      throw new Error(`Refusing to modify a directory outside the MinerU cache root: ${raw}`);
    }

    const absoluteTarget = path.resolve(raw);
    const canonicalTarget = canonicalizeExistingAncestor(absoluteTarget);

    // 永远禁止修改 dataDir 根目录本身或 .settings 配置目录。
    if (rawDataDir) {
      const canonicalDataDir = canonicalizeExistingAncestor(rawDataDir);
      const settingsDir = path.join(canonicalDataDir, '.settings');
      if (
        comparablePath(canonicalTarget) === comparablePath(canonicalDataDir)
        || isWithinRoot(canonicalTarget, settingsDir)
      ) {
        throw new Error(`Refusing to modify a directory outside the MinerU cache root: ${absoluteTarget}`);
      }
    }

    if (rawDefaultRoot) {
      const canonicalDefaultRoot = canonicalizeExistingAncestor(rawDefaultRoot);
      if (isWithinRoot(canonicalTarget, canonicalDefaultRoot)) {
        return isWithinRoot(absoluteTarget, path.resolve(rawDefaultRoot))
          ? absoluteTarget
          : canonicalTarget;
      }
    }

    const rawConfiguredRoot = cleanString(readReaderSettings(appSettings).mineruCacheDir);
    if (
      rawConfiguredRoot
      && path.isAbsolute(rawConfiguredRoot)
      && !isUncPath(rawConfiguredRoot)
      && !hasUnsafePathSyntax(rawConfiguredRoot)
    ) {
      const canonicalConfiguredRoot = canonicalizeExistingAncestor(rawConfiguredRoot);
      const configuredApproved = typeof pathPolicy?.isApprovedPath === 'function'
        && pathPolicy.isApprovedPath(canonicalConfiguredRoot, 'write');
      const targetApproved = typeof pathPolicy?.isApprovedPath === 'function'
        && pathPolicy.isApprovedPath(canonicalTarget, 'write');
      if (configuredApproved && targetApproved && isWithinRoot(canonicalTarget, canonicalConfiguredRoot)) {
        return isWithinRoot(absoluteTarget, path.resolve(rawConfiguredRoot))
          ? absoluteTarget
          : canonicalTarget;
      }
    }

    throw new Error(`Refusing to modify a directory outside the MinerU cache root: ${absoluteTarget}`);
  };
}

function readReaderSettings(appSettings) {
  try {
    const settings = appSettings?.getPublic?.()?.settings;
    return settings && typeof settings === 'object' ? settings : {};
  } catch {
    return {};
  }
}

function readLibrarySettings(store) {
  try {
    return (typeof store?.loadSettings === 'function' ? store.loadSettings() : null) ?? {};
  } catch {
    return {};
  }
}

const DEBUG_OR_ORIGIN_PDF_PATTERN = /_(?:origin|layout|spans)\.pdf$/i;
const MODEL_JSON_PATTERN = /_model\.json$/i;
const LAYOUT_JSON_PATTERN = /(?:^|_)layout\.json$/i;
const MINERU_CACHE_DIR_NAME_PATTERN = /(?:^document-[0-9a-f]{8}$|-[0-9a-f]{8}$)/i;
const PRESERVED_MINERU_SUBDIRS = new Set(['translations', 'summaries', 'parse-edits']);
const MAX_JSON_VALIDATION_BYTES = 128 * 1024 * 1024;
const MAX_MARKDOWN_SCAN_BYTES = 64 * 1024 * 1024;

/**
 * 解析当前生效的 MinerU 缓存根目录（优先使用自定义配置，否则回退默认 .mineru-cache）。
 * @param {{ appPaths?: any; appSettings?: any }} context
 */
function resolveEffectiveMineruCacheRoot({ appPaths, appSettings } = {}) {
  const configured = cleanString(readReaderSettings(appSettings).mineruCacheDir);
  if (configured) return path.resolve(configured);
  const fallback = cleanString(appPaths?.mineruCacheDir);
  return fallback ? path.resolve(fallback) : '';
}

/** @param {string} rawRef */
function normalizeReferencedImageName(rawRef) {
  const trimmed = cleanString(rawRef);
  if (!trimmed || /^(?:https?:|data:|blob:|mailto:)/i.test(trimmed)) return '';
  const withoutQuery = trimmed.split(/[?#]/, 1)[0].trim();
  if (!withoutQuery) return '';
  let decoded = withoutQuery;
  try {
    decoded = decodeURIComponent(withoutQuery);
  } catch {
    decoded = withoutQuery;
  }
  const normalized = decoded.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized) return '';
  const base = path.posix.basename(normalized).trim().toLowerCase();
  return base && base !== '.' && base !== '..' ? base : '';
}

/**
 * @param {Set<string>} target
 * @param {string} rawRef
 */
function recordReferencedImageName(target, rawRef) {
  const base = normalizeReferencedImageName(rawRef);
  if (!base) return;
  target.add(base);
  const stripped = base.replace(/^part_\d+_/, '');
  if (stripped && stripped !== base) {
    target.add(stripped);
  }
}

/**
 * 从任意文本片段（full.md 或表格 HTML）提取所有可能的图片引用。
 * @param {string} text
 * @param {Set<string>} target
 */
function collectImageRefsFromText(text, target) {
  if (typeof text !== 'string' || !text) return;

  const mdImgRegex = /!\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\s*\)/g;
  for (const match of text.matchAll(mdImgRegex)) {
    if (match[1]) recordReferencedImageName(target, match[1]);
  }

  const htmlImgRegex = /<img\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi;
  for (const match of text.matchAll(htmlImgRegex)) {
    const src = match[1] || match[2] || match[3];
    if (src) recordReferencedImageName(target, src);
  }

  const imagesPathRegex = /(?:^|[\s"'`(<=])(?:\.?\/)?images[\\/]([^\s"'`()<>\\/?#]+)/gi;
  for (const match of text.matchAll(imagesPathRegex)) {
    if (match[1]) recordReferencedImageName(target, match[1]);
  }
}

/**
 * 递归扫描 JSON 值中所有结构性资产路径和嵌入式 HTML/Markdown 图片引用。
 * @param {unknown} value
 * @param {Set<string>} target
 */
function collectImageRefsFromJsonDeep(value, target) {
  if (value == null) return;
  if (typeof value === 'string') {
    if (IMAGE_FILE_PATTERN.test(value.trim())) {
      recordReferencedImageName(target, value);
    }
    if (value.includes('images/') || value.includes('images\\') || value.includes('<img') || value.includes('![')) {
      collectImageRefsFromText(value, target);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectImageRefsFromJsonDeep(item, target);
    return;
  }
  if (typeof value === 'object') {
    for (const nested of Object.values(value)) {
      collectImageRefsFromJsonDeep(nested, target);
    }
  }
}

/**
 * 读取并校验一个 JSON 文件是否为合法的对象/数组。
 * @param {string} filePath
 */
async function readValidJsonFile(filePath) {
  let stat;
  try {
    stat = await fsp.lstat(filePath);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      return { exists: false, valid: false, parsed: null, size: 0 };
    }
    return { exists: true, valid: false, parsed: null, size: 0 };
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    return { exists: false, valid: false, parsed: null, size: 0 };
  }
  if (stat.size <= 0 || stat.size > MAX_JSON_VALIDATION_BYTES) {
    return { exists: true, valid: false, parsed: null, size: stat.size };
  }
  try {
    const parsed = JSON.parse(await fsp.readFile(filePath, 'utf8'));
    const valid = parsed !== null && typeof parsed === 'object';
    return { exists: true, valid, parsed: valid ? parsed : null, size: stat.size };
  } catch {
    return { exists: true, valid: false, parsed: null, size: stat.size };
  }
}

/**
 * 收集单个 MinerU 缓存目录中被 full.md / content_list*.json / (可选 middle.json) / pdfjs_repair_patch.json
 * 引用的全部图片文件名，用于安全判定未引用图片（严禁误删在用图表）。
 * @param {string} cacheDir
 * @param {{ v2Info?: any; v1Info?: any; includeMiddleJson?: boolean }} [options]
 */
async function collectReferencedImageBasenames(cacheDir, { v2Info = null, v1Info = null, includeMiddleJson = false } = {}) {
  const referenced = new Set();
  const v2 = v2Info ?? await readValidJsonFile(path.join(cacheDir, 'content_list_v2.json'));
  const v1 = v1Info ?? await readValidJsonFile(path.join(cacheDir, 'content_list.json'));

  const mdPath = path.join(cacheDir, 'full.md');
  let mdExists = false;
  let mdReadable = false;
  try {
    const mdStat = await fsp.lstat(mdPath);
    if (mdStat.isFile() && !mdStat.isSymbolicLink()) {
      mdExists = true;
      if (mdStat.size <= MAX_MARKDOWN_SCAN_BYTES) {
        const mdText = await fsp.readFile(mdPath, 'utf8');
        collectImageRefsFromText(mdText, referenced);
        mdReadable = true;
      }
    }
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') {
      return { safeToPruneImages: false, referenced };
    }
  }

  // 安全守卫：若主解析产物全缺失，或存在的 content_list*.json / full.md 损坏不可读，拒绝裁剪图片。
  const hasAnyReferenceSource = v2.valid || v1.valid || mdReadable;
  if (!hasAnyReferenceSource) {
    return { safeToPruneImages: false, referenced };
  }
  if ((v2.exists && !v2.valid) || (v1.exists && !v1.valid) || (mdExists && !mdReadable)) {
    return { safeToPruneImages: false, referenced };
  }

  const scanContentList = (parsed) => {
    if (!parsed) return;
    mapContentListBlocks(parsed, (block) => {
      for (const assetPath of collectBlockAssetPaths(block)) {
        recordReferencedImageName(referenced, assetPath);
      }
      return block;
    });
    collectImageRefsFromJsonDeep(parsed, referenced);
  };

  if (v2.valid) scanContentList(v2.parsed);
  if (v1.valid) scanContentList(v1.parsed);

  if (includeMiddleJson) {
    const middle = await readValidJsonFile(path.join(cacheDir, 'middle.json'));
    if (middle.exists && !middle.valid) {
      return { safeToPruneImages: false, referenced };
    }
    if (middle.valid) {
      collectImageRefsFromJsonDeep(middle.parsed, referenced);
    }
  }

  const repairPatch = await readValidJsonFile(path.join(cacheDir, 'pdfjs_repair_patch.json'));
  if (repairPatch.valid) {
    collectImageRefsFromJsonDeep(repairPatch.parsed, referenced);
  }

  return { safeToPruneImages: true, referenced };
}

/**
 * 非符号链接递归计算目录总大小与文件数。
 * @param {string} directory
 */
async function measureDirectoryBytes(directory) {
  let bytes = 0;
  let files = 0;
  const stack = [directory];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    let entries;
    try {
      entries = await fsp.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      let stat;
      try {
        stat = await fsp.lstat(fullPath);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        stack.push(fullPath);
      } else if (stat.isFile()) {
        bytes += stat.size;
        files += 1;
      }
    }
  }
  return { bytes, files };
}

/**
 * 为当前活跃文献构建 MinerU 缓存目录候选名索引，用于判定某缓存目录归属哪篇论文以及是否属于已删论文。
 * @param {string} cacheRoot
 * @param {Array<{ id: string; sourcePaused?: boolean; sourceRevision?: number; primaryAttachmentId?: string | null; title?: string | null; mineruCacheDir?: string | null; attachments?: Array<{ id?: string; storedPath?: string | null; originalPath?: string | null }> }>} activePapers
 */
function buildActivePaperCacheDirIndex(cacheRoot, activePapers = []) {
  const dirNameToPaperId = new Map();
  const activePaperIds = new Set();
  const pdfPathToPaperId = new Map();
  const normalizedRoot = cleanString(cacheRoot) ? path.resolve(cacheRoot) : '';

  /** @param {string} dirName @param {string} paperId */
  const registerDirName = (dirName, paperId) => {
    const cleanName = cleanString(dirName);
    if (!cleanName) return;
    const key = process.platform === 'win32' ? cleanName.toLowerCase() : cleanName;
    if (!dirNameToPaperId.has(key)) {
      dirNameToPaperId.set(key, paperId);
    }
  };

  for (const paper of activePapers) {
    const paperId = canonicalPaperId(paper?.id);
    if (!paperId) continue;
    activePaperIds.add(paperId);
    const title = cleanString(paper.title);

    if (normalizedRoot) {
      for (const item of [
        { workspaceId: `native-library:${paperId}`, itemKey: paperId, title, sourceRevision: paper.sourceRevision },
        { workspaceId: paperId, itemKey: paperId, title, sourceRevision: paper.sourceRevision },
      ]) {
        for (const candidate of buildMineruCachePathCandidates(normalizedRoot, item)) {
          registerDirName(path.basename(candidate.directory), paperId);
        }
      }
    }

    if (paper.mineruCacheDir && normalizedRoot) {
      const resolvedDir = path.resolve(paper.mineruCacheDir);
      if (isWithinRoot(resolvedDir, normalizedRoot)) {
        const relative = path.relative(normalizedRoot, resolvedDir).split(path.sep)[0];
        if (relative && relative !== '.' && relative !== '..') {
          registerDirName(relative, paperId);
        }
      }
    }

    for (const attachment of paper.attachments ?? []) {
      for (const rawPath of [attachment?.storedPath, attachment?.originalPath]) {
        const cleanPdfPath = cleanString(rawPath);
        if (!cleanPdfPath) continue;
        pdfPathToPaperId.set(comparablePath(cleanPdfPath), paperId);
        if (normalizedRoot) {
          for (const candidate of buildMineruCachePathCandidates(normalizedRoot, {
            workspaceId: `native-library:${paperId}`,
            itemKey: paperId,
            title,
            localPdfPath: cleanPdfPath,
          })) {
            registerDirName(path.basename(candidate.directory), paperId);
          }
          for (const candidate of buildMineruCachePathCandidates(normalizedRoot, {
            localPdfPath: cleanPdfPath,
            title,
          })) {
            registerDirName(path.basename(candidate.directory), paperId);
          }
        }
      }
    }
  }

  return { dirNameToPaperId, activePaperIds, pdfPathToPaperId };
}

/**
 * 读取缓存目录内的 paper_reader_manifest.json（若存在）。
 * @param {string} cacheDir
 */
async function readCacheManifest(cacheDir) {
  const manifestPath = path.join(cacheDir, 'paper_reader_manifest.json');
  const info = await readValidJsonFile(manifestPath);
  return info.valid && !Array.isArray(info.parsed) ? info.parsed : null;
}

/**
 * 判断一个一级子目录是否具有 MinerU 缓存特征，避免误删用户手动放入的非缓存目录。
 * @param {string} dirName
 * @param {string[]} entryNames
 * @param {Record<string, any> | null} manifest
 */
function looksLikeMineruCacheDir(dirName, entryNames, manifest) {
  if (manifest) return true;
  const lowerEntries = new Set(entryNames.map((name) => name.toLowerCase()));
  for (const marker of [
    'content_list_v2.json',
    'content_list.json',
    'middle.json',
    'layout.json',
    'full.md',
    'paper_reader_manifest.json',
    'pdfjs_repair_patch.json',
    'images',
    'translations',
    'summaries',
  ]) {
    if (lowerEntries.has(marker)) return true;
  }
  return MINERU_CACHE_DIR_NAME_PATTERN.test(dirName) && entryNames.some((name) => (
    DEBUG_OR_ORIGIN_PDF_PATTERN.test(name) || MODEL_JSON_PATTERN.test(name)
  ));
}

/**
 * 分类单个活跃 MinerU 缓存目录内的保留与可回收项（不触碰活跃图表、full.md、content_list_v2.json、translations、summaries、parse-edits）。
 * @param {string} dirPath
 */
async function classifyActiveMineruCacheDirectory(dirPath) {
  const debugPdfs = [];
  const redundantJson = [];
  const unreferencedImages = [];
  let totalBytes = 0;

  const v2Info = await readValidJsonFile(path.join(dirPath, 'content_list_v2.json'));
  const v1Info = await readValidJsonFile(path.join(dirPath, 'content_list.json'));
  const hasValidV2 = v2Info.valid;

  let topEntries;
  try {
    topEntries = await fsp.readdir(dirPath, { withFileTypes: true });
  } catch {
    return { totalBytes: 0, debugPdfs, redundantJson, unreferencedImages };
  }

  for (const entry of topEntries) {
    const entryPath = path.join(dirPath, entry.name);
    let stat;
    try {
      stat = await fsp.lstat(entryPath);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) continue;

    const lowerName = entry.name.toLowerCase();

    if (stat.isDirectory()) {
      if (lowerName === 'images') {
        const imagesMeasure = await measureDirectoryBytes(entryPath);
        totalBytes += imagesMeasure.bytes;
        continue;
      }
      // translations / summaries / parse-edits 与其余子目录只计入保留体积，绝不回收。
      const subMeasure = await measureDirectoryBytes(entryPath);
      totalBytes += subMeasure.bytes;
      continue;
    }

    if (!stat.isFile()) continue;
    totalBytes += stat.size;

    // 严格保留核心文件：full.md / content_list_v2.json / content_list.json / paper_reader_manifest.json / pdfjs_repair_patch.json
    if (
      lowerName === 'full.md'
      || lowerName === 'content_list_v2.json'
      || lowerName === 'content_list.json'
      || lowerName === 'paper_reader_manifest.json'
      || lowerName === 'pdfjs_repair_patch.json'
    ) {
      continue;
    }

    if (DEBUG_OR_ORIGIN_PDF_PATTERN.test(entry.name)) {
      debugPdfs.push({ path: entryPath, size: stat.size });
      continue;
    }

    if (MODEL_JSON_PATTERN.test(entry.name)) {
      redundantJson.push({ path: entryPath, size: stat.size });
      continue;
    }

    if (hasValidV2 && (LAYOUT_JSON_PATTERN.test(entry.name) || lowerName === 'middle.json')) {
      redundantJson.push({ path: entryPath, size: stat.size });
      continue;
    }

    if (hasValidV2 && ORPHAN_UUID_ARTIFACT_PATTERN.test(entry.name)) {
      if (lowerName.endsWith('_origin.pdf')) {
        debugPdfs.push({ path: entryPath, size: stat.size });
      } else {
        redundantJson.push({ path: entryPath, size: stat.size });
      }
    }
  }

  // 检查 images/ 下未被引用的图片：交叉核对 full.md 与 content_list*.json（及若保留的 middle.json）。
  const imagesDir = path.join(dirPath, 'images');
  const imagesStat = await fsp.lstat(imagesDir).catch(() => null);
  if (imagesStat?.isDirectory() && !imagesStat.isSymbolicLink()) {
    const { safeToPruneImages, referenced } = await collectReferencedImageBasenames(dirPath, {
      v2Info,
      v1Info,
      includeMiddleJson: !hasValidV2,
    });
    if (safeToPruneImages) {
      const stack = [imagesDir];
      while (stack.length > 0) {
        const current = stack.pop();
        if (!current) continue;
        let entries;
        try {
          entries = await fsp.readdir(current, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const entry of entries) {
          const fullPath = path.join(current, entry.name);
          let stat;
          try {
            stat = await fsp.lstat(fullPath);
          } catch {
            continue;
          }
          if (stat.isSymbolicLink()) continue;
          if (stat.isDirectory()) {
            stack.push(fullPath);
            continue;
          }
          if (!stat.isFile()) continue;
          const lowerFile = entry.name.toLowerCase();
          const strippedFile = lowerFile.replace(/^part_\d+_/, '');
          if (referenced.has(lowerFile) || referenced.has(strippedFile)) {
            continue;
          }
          unreferencedImages.push({ path: fullPath, size: stat.size });
        }
      }
    }
  }

  return { totalBytes, debugPdfs, redundantJson, unreferencedImages };
}

/**
 * 审计 MinerU 缓存根目录：返回 4 类可回收明细、保留体积与按论文汇总字节数。
 * @param {{ rootDir: string; activePapers?: Array<any> | null; maxSamples?: number }} options
 */
async function auditMineruCache({ rootDir, activePapers = null, maxSamples = 50 }) {
  const safeRoot = cleanString(rootDir) ? path.resolve(rootDir) : '';
  const emptyBucket = () => ({ count: 0, bytes: 0, paths: /** @type {string[]} */ ([]), items: /** @type {Array<{ path: string; size: number }>} */ ([]) });
  const result = {
    available: Boolean(safeRoot),
    rootDir: safeRoot,
    exists: false,
    scannedDirs: 0,
    totalBytes: 0,
    activeKeptBytes: 0,
    reclaimableBytes: 0,
    debugPdfs: emptyBucket(),
    redundantJson: emptyBucket(),
    unreferencedImages: emptyBucket(),
    deletedPaperCaches: emptyBucket(),
    bytesByPaperId: /** @type {Map<string, number>} */ (new Map()),
  };
  if (!safeRoot) return result;

  let rootStat;
  try {
    rootStat = await fsp.lstat(safeRoot);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return result;
    throw error;
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return result;
  result.exists = true;

  const hasActiveList = Array.isArray(activePapers);
  const index = hasActiveList ? buildActivePaperCacheDirIndex(safeRoot, activePapers) : null;

  let children;
  try {
    children = await fsp.readdir(safeRoot, { withFileTypes: true });
  } catch {
    return result;
  }

  for (const child of children) {
    if (child.name.startsWith('.') || PRESERVED_MINERU_SUBDIRS.has(child.name.toLowerCase())) {
      continue;
    }
    const childPath = path.join(safeRoot, child.name);
    let childStat;
    try {
      childStat = await fsp.lstat(childPath);
    } catch {
      continue;
    }
    if (childStat.isSymbolicLink()) continue;
    if (!childStat.isDirectory()) {
      if (childStat.isFile()) {
        result.totalBytes += childStat.size;
      }
      continue;
    }

    result.scannedDirs += 1;
    const childKey = process.platform === 'win32' ? child.name.toLowerCase() : child.name;
    let ownerPaperId = index?.dirNameToPaperId.get(childKey) ?? null;

    let entryNames = [];
    try {
      entryNames = await fsp.readdir(childPath);
    } catch {
      continue;
    }
    let manifest = null;
    if (!ownerPaperId && hasActiveList) {
      manifest = await readCacheManifest(childPath);
      const manifestDocKey = canonicalPaperId(manifest?.documentKey);
      if (manifestDocKey && index?.activePaperIds.has(manifestDocKey)) {
        ownerPaperId = manifestDocKey;
      } else if (manifest?.pdfPath && index?.pdfPathToPaperId.has(comparablePath(manifest.pdfPath))) {
        ownerPaperId = index.pdfPathToPaperId.get(comparablePath(manifest.pdfPath)) ?? null;
      }
    }

    if (hasActiveList && !ownerPaperId) {
      if (!manifest) manifest = await readCacheManifest(childPath);
      const isDeletedPaperDir = looksLikeMineruCacheDir(child.name, entryNames, manifest);
      const measured = await measureDirectoryBytes(childPath);
      result.totalBytes += measured.bytes;
      if (isDeletedPaperDir) {
        result.deletedPaperCaches.count += 1;
        result.deletedPaperCaches.bytes += measured.bytes;
        result.deletedPaperCaches.items.push({ path: childPath, size: measured.bytes });
        if (result.deletedPaperCaches.paths.length < maxSamples) {
          result.deletedPaperCaches.paths.push(child.name);
        }
      }
      continue;
    }

    const classified = await classifyActiveMineruCacheDirectory(childPath);
    result.totalBytes += classified.totalBytes;
    if (ownerPaperId) {
      result.bytesByPaperId.set(
        ownerPaperId,
        (result.bytesByPaperId.get(ownerPaperId) ?? 0) + classified.totalBytes,
      );
    }

    /**
     * @param {{ count: number; bytes: number; paths: string[]; items: Array<{ path: string; size: number }> }} bucket
     * @param {Array<{ path: string; size: number }>} entries
     */
    const appendItems = (bucket, entries) => {
      for (const item of entries) {
        bucket.count += 1;
        bucket.bytes += item.size;
        bucket.items.push(item);
        if (bucket.paths.length < maxSamples) {
          bucket.paths.push(path.relative(safeRoot, item.path).split(path.sep).join('/'));
        }
      }
    };

    appendItems(result.debugPdfs, classified.debugPdfs);
    appendItems(result.redundantJson, classified.redundantJson);
    appendItems(result.unreferencedImages, classified.unreferencedImages);
  }

  result.reclaimableBytes =
    result.debugPdfs.bytes
    + result.redundantJson.bytes
    + result.unreferencedImages.bytes
    + result.deletedPaperCaches.bytes;
  result.activeKeptBytes = Math.max(0, result.totalBytes - result.reclaimableBytes);
  return result;
}

/**
 * 干跑预览或执行 MinerU 缓存回收（按类勾选，严格保护活跃图表/full.md/content_list_v2/translations/summaries/parse-edits）。
 * @param {{
 *   rootDir: string;
 *   activePapers?: Array<any> | null;
 *   dryRun?: boolean;
 *   actions?: {
 *     debugPdfs?: boolean;
 *     redundantJson?: boolean;
 *     unreferencedImages?: boolean;
 *     deletedPaperCaches?: boolean;
 *   };
 *   assertWritable?: (dir: string) => string;
 * }} options
 */
async function reclaimMineruCache({
  rootDir,
  activePapers = null,
  dryRun = true,
  actions = {},
  assertWritable = null,
}) {
  const safeRoot = cleanString(rootDir) ? path.resolve(rootDir) : '';
  const makeResult = (requested) => ({
    requested: Boolean(requested),
    executed: false,
    skipped: false,
    reason: null,
    itemCount: 0,
    reclaimableBytes: 0,
    freedBytes: 0,
    errors: /** @type {string[]} */ ([]),
  });

  const actionResults = {
    mineruDebugPdfs: makeResult(actions.debugPdfs),
    mineruRedundantJson: makeResult(actions.redundantJson),
    mineruUnreferencedImages: makeResult(actions.unreferencedImages),
    mineruDeletedPaperCaches: makeResult(actions.deletedPaperCaches),
  };

  const anyRequested = Object.values(actionResults).some((entry) => entry.requested);
  if (!anyRequested) {
    return { dryRun: Boolean(dryRun), rootDir: safeRoot, actions: actionResults, errors: [] };
  }

  const audit = await auditMineruCache({ rootDir: safeRoot, activePapers });
  if (!audit.exists) {
    for (const entry of Object.values(actionResults)) {
      if (entry.requested) {
        entry.skipped = true;
        entry.reason = 'cache_dir_missing';
      }
    }
    return { dryRun: Boolean(dryRun), rootDir: safeRoot, actions: actionResults, errors: [] };
  }

  let verifiedWriteRoot = audit.rootDir;
  if (!dryRun && typeof assertWritable === 'function') {
    verifiedWriteRoot = assertWritable(audit.rootDir);
  }

  const canonicalRoot = canonicalizeExistingAncestor(verifiedWriteRoot);

  /**
   * @param {string} resultKey
   * @param {{ count: number; bytes: number; items: Array<{ path: string; size: number }> }} bucket
   * @param {boolean} isDirectory
   */
  const runBucket = async (resultKey, bucket, isDirectory) => {
    const out = actionResults[resultKey];
    if (!out.requested) return;
    out.itemCount = bucket.count;
    out.reclaimableBytes = bucket.bytes;
    if (dryRun) return;
    out.executed = true;

    for (const item of bucket.items) {
      try {
        const canonicalItem = canonicalizeExistingAncestor(item.path);
        if (!isWithinRoot(canonicalItem, canonicalRoot) || comparablePath(canonicalItem) === comparablePath(canonicalRoot)) {
          out.errors.push(`Refused path outside MinerU cache root: ${item.path}`);
          continue;
        }
        const stat = await fsp.lstat(item.path).catch(() => null);
        if (!stat || stat.isSymbolicLink()) continue;
        if (isDirectory) {
          await withTransientFsRetry(() => fsp.rm(item.path, { recursive: true, force: true }));
        } else {
          await withTransientFsRetry(() => fsp.unlink(item.path));
        }
        out.freedBytes += item.size;
        repairedContentListSignatures.delete(repairSignatureMemoKey(isDirectory ? item.path : path.dirname(item.path)));
      } catch (error) {
        out.errors.push(error instanceof Error ? error.message : String(error));
      }
    }
  };

  await runBucket('mineruDebugPdfs', audit.debugPdfs, false);
  await runBucket('mineruRedundantJson', audit.redundantJson, false);
  await runBucket('mineruUnreferencedImages', audit.unreferencedImages, false);
  await runBucket('mineruDeletedPaperCaches', audit.deletedPaperCaches, true);

  const errors = Object.values(actionResults).flatMap((entry) => entry.errors);
  return { dryRun: Boolean(dryRun), rootDir: audit.rootDir, actions: actionResults, errors };
}

/**
 * 探测单篇文献的 MinerU 解析状态（用于后台增量校准与解析事件刷新）。
 * @param {{ id: string; sourcePaused?: boolean; sourceRevision?: number; primaryAttachmentId?: string | null; title?: string | null; mineruCacheDir?: string | null; attachments?: Array<{ id?: string; storedPath?: string | null; originalPath?: string | null; relativePath?: string | null; kind?: string; missing?: boolean }> }} paper
 * @param {{ cacheRoot?: string; autoLoadSiblingJson?: boolean; storageDir?: string }} [options]
 */
async function probePaperMineruStatus(paper, { cacheRoot = '', autoLoadSiblingJson = true, storageDir = '' } = {}) {
  const paperId = canonicalPaperId(paper?.id);
  if (!paperId || paper.sourcePaused) return { mineruStatus: 'unknown', mineruCacheDir: null };

  const normalizedRoot = cleanString(cacheRoot) ? path.resolve(cacheRoot) : '';
  const title = cleanString(paper.title);
  const candidateDirs = [];
  const seenDirs = new Set();
  const addCandidateDir = (dir) => {
    const cleanDir = cleanString(dir);
    if (!cleanDir) return;
    const key = comparablePath(cleanDir);
    if (seenDirs.has(key)) return;
    seenDirs.add(key);
    candidateDirs.push(cleanDir);
  };

  if (!paper.sourceRevision && paper.mineruCacheDir) {
    addCandidateDir(paper.mineruCacheDir);
  }

  const pdfPaths = [];
  for (const att of paper.attachments ?? []) {
    if (paper.sourcePaused || (paper.primaryAttachmentId !== undefined && att?.id !== paper.primaryAttachmentId)) continue;
    if (att?.kind && att.kind !== 'pdf') continue;
    const stored = cleanString(att?.storedPath);
    if (stored) pdfPaths.push(stored);
    else if (storageDir && cleanString(att?.relativePath)) {
      pdfPaths.push(path.join(storageDir, cleanString(att.relativePath)));
    }
  }

  if (normalizedRoot) {
    const items = [
      { workspaceId: `native-library:${paperId}`, itemKey: paperId, title, sourceRevision: paper.sourceRevision, localPdfPath: pdfPaths[0] || undefined },
      { workspaceId: paperId, itemKey: paperId, title, sourceRevision: paper.sourceRevision },
    ];
    for (const item of items) {
      for (const cachePaths of buildMineruCachePathCandidates(normalizedRoot, item)) {
        addCandidateDir(cachePaths.directory);
      }
    }
  }

  for (const dir of candidateDirs) {
    for (const fileName of PARSE_OUTPUT_FILE_NAMES) {
      const filePath = path.join(dir, fileName);
      try {
        await fsp.access(filePath, fs.constants.R_OK);
        return { mineruStatus: 'parsed', mineruCacheDir: dir };
      } catch {
        // continue
      }
    }
  }

  if (!paper.sourceRevision && autoLoadSiblingJson) {
    for (const pdfPath of pdfPaths) {
      const siblingDir = path.dirname(pdfPath);
      for (const fileName of PARSE_OUTPUT_FILE_NAMES) {
        try {
          await fsp.access(path.join(siblingDir, fileName), fs.constants.R_OK);
          return { mineruStatus: 'parsed', mineruCacheDir: siblingDir };
        } catch {
          // continue
        }
      }
    }
  }

  return { mineruStatus: 'missing', mineruCacheDir: null };
}

/**
 * 增量校准 paper_processing_status 表（D3）：不阻塞启动，分批探测磁盘并 UPSERT 落库。
 * @param {{
 *   store: any;
 *   appPaths?: any;
 *   appSettings?: any;
 *   paperIds?: string[] | null;
 *   force?: boolean;
 *   limit?: number;
 * }} options
 */
async function calibrateMineruProcessingStatuses({
  store,
  appPaths,
  appSettings,
  paperIds = null,
  force = false,
  limit = 500,
}) {
  if (!store || typeof store.listPaperProcessingStatusSnapshot !== 'function') {
    return { checked: 0, updated: 0, parsed: 0, missing: 0, remainingUnknown: 0 };
  }
  const cacheRoot = resolveEffectiveMineruCacheRoot({ appPaths, appSettings });
  const readerSettings = readReaderSettings(appSettings);
  const autoLoadSiblingJson = readerSettings.autoLoadSiblingJson !== false;
  const librarySettings = readLibrarySettings(store);
  const storageDir = cleanString(librarySettings.storageDir);

  const papers = store.listPaperProcessingStatusSnapshot({
    onlyUnknown: !force,
    paperIds: Array.isArray(paperIds) && paperIds.length > 0 ? paperIds : null,
    limit,
  });

  const updates = [];
  let parsedCount = 0;
  let missingCount = 0;
  const stamp = Date.now();

  for (const paper of papers) {
    if (paper.sourceStatus === 'ambiguous') continue;
    const probed = await probePaperMineruStatus(paper, {
      cacheRoot,
      autoLoadSiblingJson,
      storageDir,
    });
    if (probed.mineruStatus === 'parsed') parsedCount += 1;
    else if (probed.mineruStatus === 'missing') missingCount += 1;

    if (
      force
      || paper.mineruStatus !== probed.mineruStatus
      || (probed.mineruCacheDir ?? null) !== (paper.mineruCacheDir ?? null)
    ) {
      updates.push({
        paperId: paper.id,
        mineruStatus: probed.mineruStatus,
        mineruCacheDir: probed.mineruCacheDir,
        sourceRevision: paper.sourceRevision ?? 0,
        updatedAt: stamp,
      });
    }
  }

  const updated = updates.length > 0 ? store.batchUpsertPaperProcessingStatuses(updates) : 0;
  const counts = typeof store.countPaperProcessingStatuses === 'function'
    ? store.countPaperProcessingStatuses()
    : { unknown: 0 };

  return {
    checked: papers.length,
    updated,
    parsed: parsedCount,
    missing: missingCount,
    remainingUnknown: counts.unknown ?? 0,
  };
}

/**
 * 删文时清理该文献专属的 MinerU 缓存目录（跳过任何被存活文献共享的目录，严守安全根边界）。
 * @param {{
 *   appPaths?: any;
 *   appSettings?: any;
 *   pathPolicy?: any;
 *   store?: any;
 *   deletedPapers?: Array<any>;
 * }} options
 */
async function cleanupPaperMineruCaches({ appPaths, appSettings, pathPolicy, store, deletedPapers = [] }) {
  const removedDirs = [];
  const failures = [];
  if (!Array.isArray(deletedPapers) || deletedPapers.length === 0) {
    return { removedDirs, failures };
  }

  const cacheRoot = resolveEffectiveMineruCacheRoot({ appPaths, appSettings });
  if (!cacheRoot) return { removedDirs, failures };

  const assertAllowed = createCacheDirectoryGuard({ appPaths, appSettings, pathPolicy });
  let safeRoot;
  try {
    safeRoot = assertAllowed(cacheRoot);
  } catch {
    return { removedDirs, failures };
  }

  const rootStat = await fsp.lstat(safeRoot).catch(() => null);
  if (!rootStat?.isDirectory() || rootStat.isSymbolicLink()) {
    return { removedDirs, failures };
  }

  const deletedPaperIdSet = new Set(deletedPapers.map((paper) => canonicalPaperId(paper?.id)).filter(Boolean));
  const survivingPapers = typeof store?.listPaperProcessingStatusSnapshot === 'function'
    ? store.listPaperProcessingStatusSnapshot({ onlyUnknown: false, limit: 50000 })
      .filter((paper) => !deletedPaperIdSet.has(canonicalPaperId(paper.id)))
    : [];
  const survivingIndex = buildActivePaperCacheDirIndex(safeRoot, survivingPapers);

  const candidateDirNames = new Set();
  const deletedIndex = buildActivePaperCacheDirIndex(safeRoot, deletedPapers);
  for (const dirKey of deletedIndex.dirNameToPaperId.keys()) {
    if (!survivingIndex.dirNameToPaperId.has(dirKey)) {
      candidateDirNames.add(dirKey);
    }
  }

  let children;
  try {
    children = await fsp.readdir(safeRoot, { withFileTypes: true });
  } catch {
    return { removedDirs, failures };
  }

  for (const child of children) {
    if (!child.isDirectory() || child.name.startsWith('.')) continue;
    const childKey = process.platform === 'win32' ? child.name.toLowerCase() : child.name;
    if (survivingIndex.dirNameToPaperId.has(childKey)) continue;

    const childPath = path.join(safeRoot, child.name);
    let matchedDeleted = candidateDirNames.has(childKey);
    if (!matchedDeleted) {
      const manifest = await readCacheManifest(childPath);
      const manifestPaperId = canonicalPaperId(manifest?.documentKey);
      if (manifestPaperId && deletedPaperIdSet.has(manifestPaperId)) {
        matchedDeleted = true;
      }
    }
    if (!matchedDeleted) continue;

    try {
      const verified = assertAllowed(childPath);
      const stat = await fsp.lstat(verified).catch(() => null);
      if (!stat?.isDirectory() || stat.isSymbolicLink()) continue;
      await withTransientFsRetry(() => fsp.rm(verified, { recursive: true, force: true }));
      repairedContentListSignatures.delete(repairSignatureMemoKey(verified));
      removedDirs.push(verified);
    } catch (error) {
      failures.push({
        path: childPath,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return { removedDirs, failures };
}

/**
 * 将某个 MinerU 缓存目录关联到的文献更新 paper_processing_status。
 * @param {{ store?: any; appPaths?: any; appSettings?: any; directory: string; pdfPath?: string | null; status?: 'parsed' | 'missing' | 'auto' }} options
 */
async function syncPaperProcessingStatusForCacheDir({
  store,
  appPaths,
  appSettings,
  directory,
  pdfPath = null,
  status = 'auto',
}) {
  if (!store || typeof store.listPaperProcessingStatusSnapshot !== 'function' || typeof store.batchUpsertPaperProcessingStatuses !== 'function') {
    return 0;
  }
  const resolvedDir = cleanString(directory) ? path.resolve(directory) : '';
  if (!resolvedDir) return 0;

  const cacheRoot = resolveEffectiveMineruCacheRoot({ appPaths, appSettings });
  const papers = store.listPaperProcessingStatusSnapshot({ onlyUnknown: false, limit: 50000 });
  if (papers.length === 0) return 0;

  const matchedPaperIds = new Set();
  if (cacheRoot && isWithinRoot(resolvedDir, cacheRoot)) {
    const dirName = path.basename(resolvedDir);
    const dirKey = process.platform === 'win32' ? dirName.toLowerCase() : dirName;
    const index = buildActivePaperCacheDirIndex(cacheRoot, papers);
    const byDir = index.dirNameToPaperId.get(dirKey);
    if (byDir) matchedPaperIds.add(byDir);
    const manifest = await readCacheManifest(resolvedDir);
    const manifestPaperId = canonicalPaperId(manifest?.documentKey);
    if (manifestPaperId && index.activePaperIds.has(manifestPaperId)) {
      matchedPaperIds.add(manifestPaperId);
    }
    const pdfCandidate = cleanString(pdfPath) || cleanString(manifest?.pdfPath);
    if (pdfCandidate) {
      const byPdf = index.pdfPathToPaperId.get(comparablePath(pdfCandidate));
      if (byPdf) matchedPaperIds.add(byPdf);
    }
  } else if (cleanString(pdfPath)) {
    const targetPdfKey = comparablePath(pdfPath);
    for (const paper of papers) {
      if ((paper.attachments ?? []).some((att) => comparablePath(att.storedPath) === targetPdfKey || comparablePath(att.originalPath) === targetPdfKey)) {
        matchedPaperIds.add(paper.id);
      }
    }
  }

  for (const paper of papers) {
    if (paper.mineruCacheDir && comparablePath(paper.mineruCacheDir) === comparablePath(resolvedDir)) {
      matchedPaperIds.add(paper.id);
    }
  }

  if (matchedPaperIds.size === 0) return 0;

  let resolvedStatus = status;
  if (resolvedStatus === 'auto') {
    let hasOutput = false;
    for (const name of PARSE_OUTPUT_FILE_NAMES) {
      try {
        await fsp.access(path.join(resolvedDir, name), fs.constants.R_OK);
        hasOutput = true;
        break;
      } catch {
        // continue
      }
    }
    resolvedStatus = hasOutput ? 'parsed' : 'missing';
  }

  const paperById = new Map(papers.map((paper) => [paper.id, paper]));
  const stamp = Date.now();
  const fencedUpdates = [...matchedPaperIds]
    .filter((paperId) => paperById.get(paperId)?.sourceStatus !== 'ambiguous')
    .map((paperId) => ({
      paperId,
      mineruStatus: resolvedStatus,
      mineruCacheDir: resolvedStatus === 'parsed' ? resolvedDir : null,
      sourceRevision: paperById.get(paperId)?.sourceRevision ?? 0,
      updatedAt: stamp,
    }));
  if (fencedUpdates.length === 0) return 0;
  return store.batchUpsertPaperProcessingStatuses(fencedUpdates);
}

/**
 * 供 library_list_papers 过滤单篇 MinerU 解析状态。
 * @param {{ mineruStatus?: string }} paper
 * @param {{ mineruStatus?: string; mineruParsed?: boolean }} request
 */
function paperMatchesMineruStatusFilter(paper, request = {}) {
  const status = paper?.mineruStatus ?? 'unknown';
  const wanted = cleanString(request.mineruStatus).toLowerCase();
  if (wanted === 'parsed' || wanted === 'available') {
    if (status !== 'parsed') return false;
  } else if (wanted === 'missing') {
    if (status !== 'missing') return false;
  } else if (wanted === 'unknown') {
    if (status !== 'unknown') return false;
  }
  if (typeof request.mineruParsed === 'boolean' && (status === 'parsed') !== request.mineruParsed) {
    return false;
  }
  return true;
}

/**
 * 按有序 paperId 串行获取多篇文献的 RAG 互斥锁，避免并发删文与在途索引竞态，并防止死锁。
 * @param {(paperId: string, task: () => any) => Promise<any>} withPaperRagLock
 * @param {string[]} paperIds
 * @param {() => Promise<any>} task
 */
function withPaperRagLocks(withPaperRagLock, paperIds, task) {
  const orderedIds = [...new Set((Array.isArray(paperIds) ? paperIds : []).map(cleanString).filter(Boolean))].sort();
  const runAt = (index) => {
    if (index >= orderedIds.length) return Promise.resolve().then(task);
    return withPaperRagLock(orderedIds[index], () => runAt(index + 1));
  };
  return runAt(0);
}

/**
 * 只读授权状态：返回四类目录（文库存储、译文 PDF、MinerU 缓存、笔记 Vault）的
 * { path, exists, authorized, reason }。
 *
 * 只用于设置页提示“已配置但未授权/目录不存在”，不授予任何权限；写权限仍由
 * pathPolicy 与目录对话框决定。
 */
function buildPathAuthorizationStatus({ appPaths, appSettings, store, pathPolicy }) {
  const readerSettings = readReaderSettings(appSettings);
  const librarySettings = readLibrarySettings(store);
  const dataDir = cleanString(appPaths.dataDir);
  const defaultStorageDir = dataDir ? path.join(dataDir, 'paperquay-data') : '';
  const hasTranslatedBase = Boolean(
    cleanString(librarySettings.translatedPdfDir)
    || cleanString(librarySettings.storageDir)
    || dataDir,
  );
  const translatedPdfDir = hasTranslatedBase
    ? resolveTranslatedPdfStorageDir(librarySettings, appPaths)
    : '';
  const defaultTranslatedPdfDir = hasTranslatedBase
    ? resolveTranslatedPdfStorageDir({ ...librarySettings, translatedPdfDir: '' }, appPaths)
    : '';
  const defaultMineruCacheDir = cleanString(appPaths.mineruCacheDir);
  const notesVaultDir = cleanString(librarySettings.notesVaultDir);
  const storageTrustedRoots = [cleanString(librarySettings.storageDir) || defaultStorageDir].filter(Boolean);

  /**
   * @param {string} value
   * @param {{ defaultPaths?: string[]; trustedRoots?: string[]; probeFileName?: string }} [options]
   */
  const describe = (value, { defaultPaths = [], trustedRoots = [], probeFileName = '' } = {}) => {
    const target = cleanString(value);
    if (!target) {
      return { path: '', exists: false, authorized: false, reason: 'missing' };
    }
    if (typeof pathPolicy?.getAuthorizationStatus !== 'function') {
      return { path: path.resolve(target), exists: false, authorized: false, reason: 'unavailable' };
    }

    return pathPolicy.getAuthorizationStatus(target, {
      mode: 'write',
      defaultPaths,
      trustedRoots,
      probeFileName,
    });
  };

  return {
    storageDir: describe(cleanString(librarySettings.storageDir) || defaultStorageDir, {
      defaultPaths: [defaultStorageDir],
      // storageDir 沿用既有语义：pathPolicy 的写根直接信任该设置值。
      trustedRoots: storageTrustedRoots,
    }),
    translatedPdfDir: describe(translatedPdfDir, {
      defaultPaths: [defaultTranslatedPdfDir],
      // 与 pathPolicy 共用同一套信任根：仅默认 storageDir 覆盖默认译版位置；
      // 自定义译版目录（即便位于 dataDir 根下）必须经目录对话框授权，与 isWriteAllowed 严格一致。
      trustedRoots: storageTrustedRoots,
    }),
    mineruCacheDir: describe(
      cleanString(readerSettings.mineruCacheDir) || defaultMineruCacheDir,
      {
        defaultPaths: [defaultMineruCacheDir],
        // 自定义 MinerU 目录没有 dataDir 例外：必须经目录对话框授权。
        trustedRoots: [],
      },
    ),
    notesVaultDir: notesVaultDir
      ? describe(notesVaultDir, {
        defaultPaths: [],
        // 与 noteVault.assertVaultDirAllowed 严格同口径：用 .paperquay-vault.json 探测写权限，
        // 避免借已知附件目录的 .pdf 写例外误报为已授权。
        trustedRoots: storageTrustedRoots,
        probeFileName: '.paperquay-vault.json',
      })
      : { path: '', exists: false, authorized: false, reason: 'missing' },
  };
}

function createMineruCacheCommands(context) {
  const { appPaths, appSettings, pathPolicy } = context;
  const assertAllowedCacheDirectory = createCacheDirectoryGuard({ appPaths, appSettings, pathPolicy });

  /**
   * 读取 asset 的目录必须是 MinerU 缓存目录（至少含一个解析产物），且仍在
   * pathPolicy 的读根内。UNC/设备路径在 pathPolicy 做 realpath 之前拒绝，
   * 避免 SMB 探测。
   */
  function assertReadableCacheDirectory(directory, { requireMarker = true } = {}) {
    const raw = cleanString(directory);
    if (!raw || !path.isAbsolute(raw) || isUncPath(raw) || hasUnsafePathSyntax(raw)) {
      throw new Error('MinerU cache directory is not allowed');
    }
    const resolved = path.resolve(raw);
    const canonical = canonicalizeExistingAncestor(resolved);
    if (
      typeof pathPolicy?.isReadAllowed === 'function'
      && !pathPolicy.isReadAllowed(resolved)
      && !pathPolicy.isReadAllowed(canonical)
    ) {
      throw new Error('MinerU cache directory is not allowed');
    }

    let stat;
    try {
      stat = fs.statSync(canonical);
    } catch {
      throw new Error('MinerU cache directory is not a MinerU cache directory');
    }
    if (!stat.isDirectory()) {
      throw new Error('MinerU cache directory is not a MinerU cache directory');
    }
    if (requireMarker && !CACHE_MARKER_FILE_NAMES.some((name) => fs.existsSync(path.join(canonical, name)))) {
      throw new Error('MinerU cache directory is not a MinerU cache directory');
    }

    return canonical;
  }

  /** @param {{ rootDir?: string; dryRun?: boolean }} [args] */
  async function pruneMineruCacheOrphans({ rootDir, dryRun = true } = {}) {
    if (typeof dryRun !== 'boolean') throw new Error('dryRun must be a boolean');
    const rawRoot = cleanString(rootDir) || resolveEffectiveMineruCacheRoot({ appPaths, appSettings });
    if (!rawRoot || !path.isAbsolute(rawRoot) || isUncPath(rawRoot) || hasUnsafePathSyntax(rawRoot)) {
      throw new Error('MinerU cache directory is not allowed');
    }
    const safeRoot = dryRun
      ? assertReadableCacheDirectory(rawRoot, { requireMarker: false })
      : assertAllowedCacheDirectory(rawRoot);
    const rootStat = await fsp.lstat(safeRoot);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      throw new Error('MinerU cache directory is not a regular directory');
    }
    if (!dryRun) {
      if (typeof pathPolicy?.isWriteAllowed === 'function' && !pathPolicy.isWriteAllowed(safeRoot)) {
        throw new Error('MinerU cache directory is not writable');
      }
      await fsp.access(safeRoot, fs.constants.W_OK);
    }

    const report = {
      rootDir: safeRoot,
      dryRun,
      scannedDirs: 0,
      affectedDirs: 0,
      orphanCount: 0,
      reclaimableBytes: 0,
      deletedCount: 0,
      freedBytes: 0,
      failedCount: 0,
      samplePaths: [],
    };
    const children = await fsp.readdir(safeRoot, { withFileTypes: true });
    for (const child of children) {
      const childPath = path.join(safeRoot, child.name);
      let childStat;
      try {
        childStat = await fsp.lstat(childPath);
      } catch {
        continue;
      }
      if (!childStat.isDirectory() || childStat.isSymbolicLink()) continue;
      report.scannedDirs += 1;

      const groups = new Map();
      let fileNames;
      try {
        fileNames = await fsp.readdir(childPath);
      } catch {
        report.failedCount += 1;
        continue;
      }
      for (const fileName of fileNames) {
        if (NEVER_PRUNE_CACHE_NAMES.has(fileName.toLowerCase())) continue;
        const match = ORPHAN_UUID_ARTIFACT_PATTERN.exec(fileName);
        if (!match) continue;
        const filePath = path.join(childPath, fileName);
        let stat;
        try {
          stat = await fsp.lstat(filePath);
        } catch {
          continue;
        }
        if (!stat.isFile() || stat.isSymbolicLink()) continue;
        const suffix = match[2].toLowerCase();
        const group = groups.get(suffix) ?? [];
        group.push({ name: fileName, path: filePath, size: stat.size, mtimeMs: stat.mtimeMs });
        groups.set(suffix, group);
      }

      const orphans = [];
      for (const group of groups.values()) {
        if (group.length <= 1) continue;
        group.sort((left, right) =>
          right.mtimeMs - left.mtimeMs
          || (right.name > left.name ? 1 : right.name < left.name ? -1 : 0));
        orphans.push(...group.slice(1));
      }
      if (orphans.length === 0) continue;
      report.affectedDirs += 1;
      report.orphanCount += orphans.length;

      for (const orphan of orphans) {
        report.reclaimableBytes += orphan.size;
        if (report.samplePaths.length < 50) {
          report.samplePaths.push(path.relative(safeRoot, orphan.path).split(path.sep).join('/'));
        }
        if (dryRun) continue;
        try {
          await fsp.unlink(orphan.path);
          report.deletedCount += 1;
          report.freedBytes += orphan.size;
        } catch {
          report.failedCount += 1;
        }
      }
    }
    return report;
  }

  return {
    async path_authorization_status() {
      return buildPathAuthorizationStatus(context);
    },

    async repair_mineru_cache_images({ directory }) {
      return repairMineruCacheImages({ directory: assertAllowedCacheDirectory(directory) });
    },

    async prepare_mineru_reparse({ directory }) {
      const safeDir = assertAllowedCacheDirectory(directory);
      const result = await prepareMineruCacheForReparse({ directory: safeDir });
      await syncPaperProcessingStatusForCacheDir({
        store: context.store,
        appPaths,
        appSettings,
        directory: safeDir,
        status: 'missing',
      }).catch(() => {});
      return result;
    },

    async finish_mineru_cache_reparse({ directory, success }) {
      const safeDir = assertAllowedCacheDirectory(directory);
      const result = await finishMineruCacheReparse({
        directory: safeDir,
        success: success !== false,
      });
      await syncPaperProcessingStatusForCacheDir({
        store: context.store,
        appPaths,
        appSettings,
        directory: safeDir,
        status: 'auto',
      }).catch(() => {});
      return result;
    },

    /** @param {{ rootDir?: string; dryRun?: boolean }} [args] */
    async prune_mineru_cache_orphans({ rootDir, dryRun = true } = {}) {
      return pruneMineruCacheOrphans({ rootDir, dryRun });
    },

    /**
     * D3: 更新单篇文献的 SQL MinerU 解析状态（ADR-0001 UPSERT，可选 sourceRevision 代次护栏）。
     * @param {{ paperId?: string; mineruStatus?: string; mineruCacheDir?: string | null; sourceRevision?: number | null; expectedSourceRevision?: number | null }} [args]
     */
    async library_set_paper_mineru_status({ paperId, mineruStatus, mineruCacheDir, sourceRevision, expectedSourceRevision } = {}) {
      const idValue = cleanString(paperId);
      if (!idValue) throw new Error('paperId is required');
      if (typeof context.store?.upsertPaperProcessingStatus !== 'function') {
        throw new Error('Paper processing status store is unavailable');
      }
      const revisionFence = expectedSourceRevision !== undefined && expectedSourceRevision !== null
        ? expectedSourceRevision
        : sourceRevision;
      const updated = context.store.upsertPaperProcessingStatus({
        paperId: idValue,
        mineruStatus,
        ...(mineruCacheDir !== undefined ? { mineruCacheDir } : {}),
        ...(revisionFence !== undefined && revisionFence !== null ? { sourceRevision: revisionFence } : {}),
      });
      if (!updated) throw new Error(`Paper does not exist: ${idValue}`);
      return updated;
    },

    /**
     * D3: 手动或按需触发增量 MinerU 状态校准。
     * @param {{ paperIds?: string[] | null; force?: boolean; limit?: number }} [args]
     */
    async library_calibrate_mineru_status({ paperIds, force = false, limit = 500 } = {}) {
      return calibrateMineruProcessingStatuses({
        store: context.store,
        appPaths,
        appSettings,
        paperIds: Array.isArray(paperIds) ? paperIds : null,
        force: force === true,
        limit,
      });
    },

    /** @param {{ directory?: string; pdfPath?: string }} [args] */
    async read_mineru_repair_patch({ directory, pdfPath } = {}) {
      const safeDirectory = assertReadableCacheDirectory(directory);
      let contentFileName = 'content_list_v2.json';
      let contentStat = await fsp.stat(path.join(safeDirectory, contentFileName)).catch(() => null);
      if (!contentStat) {
        contentFileName = 'content_list.json';
        contentStat = await fsp.stat(path.join(safeDirectory, contentFileName)).catch(() => null);
      }
      const patchPath = path.join(safeDirectory, 'pdfjs_repair_patch.json');
      let patch = null;
      try {
        const raw = await fsp.readFile(patchPath, 'utf8');
        if (Buffer.byteLength(raw, 'utf8') <= MAX_REPAIR_PATCH_BYTES) {
          const parsed = JSON.parse(raw);
          if (parsed?.schemaVersion === 1 && parsed.blocks && typeof parsed.blocks === 'object') patch = parsed;
        }
      } catch { /* Missing or corrupt sidecars are treated as absent. */ }
      let pdfFingerprint = '';
      if (typeof pdfPath === 'string' && pdfPath.trim()) {
        const rawPdfPath = pdfPath.trim();
        let resolvedPdfPath = '';
        if (path.isAbsolute(rawPdfPath)) {
          if (!isUncPath(rawPdfPath) && !hasUnsafePathSyntax(rawPdfPath)) {
            const candidate = path.resolve(rawPdfPath);
            if (typeof pathPolicy?.isReadAllowed === 'function' && pathPolicy.isReadAllowed(candidate)) {
              resolvedPdfPath = candidate;
            }
          }
        } else {
          const resolved = resolveMineruAssetPath(safeDirectory, rawPdfPath);
          if (resolved.path && pathPolicy?.isReadAllowed?.(resolved.path)) resolvedPdfPath = resolved.path;
        }
        if (resolvedPdfPath) {
          const pdfStat = await fsp.stat(resolvedPdfPath).catch(() => null);
          if (pdfStat?.isFile()) pdfFingerprint = `${pdfStat.size}:${pdfStat.mtimeMs}`;
        }
      }
      const origins = (await fsp.readdir(safeDirectory)).filter((name) => name.endsWith('_origin.pdf'));
      const originStats = await Promise.all(origins.map(async (name) => ({ name, stat: await fsp.stat(path.join(safeDirectory, name)).catch(() => null) })));
      const newest = originStats.filter((entry) => entry.stat?.isFile()).sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs)[0];
      return {
        sourceSignature: contentStat ? `${contentFileName}:${contentStat.mtimeMs}:${contentStat.size}` : '',
        pdfFingerprint,
        patch,
        fallbackOriginPdfPath: newest ? path.join(safeDirectory, newest.name) : null,
      };
    },

    /** @param {{ directory?: string; patch?: any }} [args] */
    async write_mineru_repair_patch({ directory, patch } = {}) {
      const safeDirectory = assertAllowedCacheDirectory(directory);
      if (!patch || patch.schemaVersion !== 1 || !patch.blocks || typeof patch.blocks !== 'object') {
        throw new Error('Invalid PDF.js repair patch');
      }
      const serialized = `${JSON.stringify(patch)}\n`;
      if (Buffer.byteLength(serialized, 'utf8') > MAX_REPAIR_PATCH_BYTES) throw new Error('PDF.js repair patch is too large');
      const filePath = path.join(safeDirectory, 'pdfjs_repair_patch.json');
      await writeTextFileAtomically(filePath, serialized);
      return { saved: true, path: filePath };
    },

    /** @param {{ cacheDir?: string; assetPath?: string }} [args] */
    async read_mineru_asset_base64({ cacheDir, assetPath } = {}) {
      const directory = assertReadableCacheDirectory(cacheDir);
      const resolved = resolveMineruAssetPath(directory, assetPath);

      if (!resolved.path) {
        throw new Error(
          resolved.reason === 'missing'
            ? 'MinerU asset file is missing'
            : 'Invalid MinerU asset path',
        );
      }
      if (typeof pathPolicy?.isReadAllowed === 'function' && !pathPolicy.isReadAllowed(resolved.path)) {
        throw new Error('Reading this path is not allowed');
      }

      const stat = await fsp.stat(resolved.path);
      if (!stat.isFile()) throw new Error('Invalid MinerU asset path');
      if (stat.size > MAX_MINERU_ASSET_BYTES) throw new Error('MinerU asset is too large');
      if (stat.size <= 0) throw new Error('MinerU asset is empty');

      return (await fsp.readFile(resolved.path)).toString('base64');
    },
  };
}

module.exports = {
  CONTENT_LIST_FILE_NAMES,
  MAX_REPAIR_SIGNATURE_CACHE_ENTRIES,
  PARSE_OUTPUT_FILE_NAMES,
  auditMineruCache,
  buildActivePaperCacheDirIndex,
  calibrateMineruProcessingStatuses,
  classifyActiveMineruCacheDirectory,
  cleanupPaperMineruCaches,
  collectReferencedImageBasenames,
  createCacheDirectoryGuard,
  createMineruCacheCommands,
  finishMineruCacheReparse,
  paperMatchesMineruStatusFilter,
  prepareMineruCacheForReparse,
  probePaperMineruStatus,
  readContentListSignature,
  reclaimMineruCache,
  repairMineruCacheImages,
  resolveEffectiveMineruCacheRoot,
  resolveImageReference,
  syncPaperProcessingStatusForCacheDir,
  withPaperRagLocks,
  withTransientFsRetry,
};
