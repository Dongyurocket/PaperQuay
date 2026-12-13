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
  assetBasename,
  collectBlockAssetPaths,
  mapContentListBlocks,
  remapStringValuesDeep,
} = require('./mineruContentList.cjs');
const { cleanString } = require('./utils.cjs');
const { resolveMineruAssetPath } = require('./mineruAssetPaths.cjs');
const { hasUnsafePathSyntax, isUncPath, isWithinRoot } = require('./pathPolicy.cjs');
const { resolveTranslatedPdfStorageDir } = require('./translatedPdfAttachments.cjs');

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

/**
 * 解析单条图片引用：
 *  - 已经是本地绝对路径 / 远程 URL：原样返回
 *  - 目标文件存在：原样返回
 *  - 目标缺失但 images/ 下存在唯一的 part_<N>_<basename>：返回改写后的相对路径
 *  - 其余（真缺失或有多个候选）：返回 null
 */
function resolveImageReference(rawPath, cacheDir, imageNamesByBasename) {
  const trimmed = String(rawPath ?? '').trim();
  if (!trimmed) return rawPath;
  if (/^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\')) return rawPath;
  if (/^[a-zA-Z][a-zA-Z+.-]*:\/\//.test(trimmed)) return rawPath;

  const normalized = trimmed.replace(/\\/g, '/');
  if (hasUnsafeSegments(normalized)) return null;

  if (fs.existsSync(path.join(cacheDir, ...normalized.split('/')))) return rawPath;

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
        const resolvedRef = resolveImageReference(value, resolvedDirectory, imageNamesByBasename);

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
      await writeTextFileAtomically(filePath, `${JSON.stringify(repaired, null, 2)}\n`);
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
    const rawRoot = cleanString(rootDir);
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
      return prepareMineruCacheForReparse({ directory: assertAllowedCacheDirectory(directory) });
    },

    async finish_mineru_cache_reparse({ directory, success }) {
      return finishMineruCacheReparse({
        directory: assertAllowedCacheDirectory(directory),
        success: success !== false,
      });
    },

    /** @param {{ rootDir?: string; dryRun?: boolean }} [args] */
    async prune_mineru_cache_orphans({ rootDir, dryRun = true } = {}) {
      return pruneMineruCacheOrphans({ rootDir, dryRun });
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
  createCacheDirectoryGuard,
  createMineruCacheCommands,
  finishMineruCacheReparse,
  prepareMineruCacheForReparse,
  readContentListSignature,
  repairMineruCacheImages,
  resolveImageReference,
  withTransientFsRetry,
};
