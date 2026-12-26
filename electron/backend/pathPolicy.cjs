const fs = require('node:fs');
const path = require('node:path');
const { cleanString } = require('./utils.cjs');

/**
 * 主进程的文件访问边界。
 *
 * 渲染进程不是可信主体：任意脚本（XSS / 恶意依赖）都能调用 preload 暴露的
 * IPC。这里把「哪些路径可以读、哪些可以写」收敛到主进程的统一策略：
 *   - 读：应用数据目录、文库/译版/MinerU 缓存等已知根目录，以及由主进程
 *     文件对话框返回的路径（自动登记）；
 *   - 写：只允许上述根目录、对话框返回的保存路径，以及文库附件所在目录下
 *     的 `.pdf`（批注版导出）。
 * 所有写入与协议读取都在 resolve + realpath 之后做包含校验，拒绝设备路径
 * 与 NTFS 备用数据流。
 */

const WRITABLE_EXTENSIONS_IN_ATTACHMENT_DIRS = new Set(['.pdf']);

/**
 * 只读授权状态的原因码。设置页据此区分「应用默认目录」「dataDir 内的配置目录」
 * 「目录对话框授权」「已登记附件目录」与「已配置但缺少授权」，从而提示用户重新选择目录。
 */
const AUTHORIZATION_REASONS = Object.freeze({
  DEFAULT: 'default',
  CONFIGURED: 'configured',
  DIALOG_APPROVED: 'dialog-approved',
  KNOWN_ATTACHMENT: 'known-attachment',
  MISSING_APPROVAL: 'missing-approval',
  MISSING: 'missing',
  UNSAFE: 'unsafe',
});

const { comparablePath, isWithinRoot } = require('../shared/pathUtils.cjs');

function isUncPath(filePath) {
  const raw = String(filePath ?? '');
  return /^\\\\[^\\]/.test(raw) || /^\/\/[^/]/.test(raw);
}

function hasWindowsDevicePrefix(filePath) {
  const raw = String(filePath ?? '');
  return /^\\\\[?.]\\/.test(raw);
}

function hasAlternateDataStream(filePath) {
  if (process.platform !== 'win32') return false;
  const raw = String(filePath ?? '');
  const withoutDrive = /^[a-zA-Z]:/.test(raw) ? raw.slice(2) : raw;
  return withoutDrive.includes(':');
}

function hasUnsafePathSyntax(filePath) {
  const raw = String(filePath ?? '');
  if (!raw || raw.includes('\0')) return true;
  if (hasWindowsDevicePrefix(raw)) return true;
  if (hasAlternateDataStream(raw)) return true;
  return false;
}

function safeRealpathSync(filePath) {
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(filePath) : fs.realpathSync(filePath);
  } catch {
    return null;
  }
}

/**
 * 规范路径：存在的路径取 realpath；不存在的路径沿父目录找到最近存在的
 * 祖先再拼回后缀。这样 Windows 的 8.3 短路径（RUNNER~1）与长路径、以及
 * 尚未创建的缓存目录都能与 realpath 后的候选路径按同一形式比较。
 */
function canonicalizeExistingAncestor(filePath) {
  const absolute = path.resolve(filePath);
  const real = safeRealpathSync(absolute);
  if (real) return real;
  const suffix = [path.basename(absolute)];
  let ancestor = path.dirname(absolute);
  while (true) {
    const realAncestor = safeRealpathSync(ancestor);
    if (realAncestor) return path.join(realAncestor, ...suffix);
    const parent = path.dirname(ancestor);
    if (parent === ancestor) return absolute;
    suffix.unshift(path.basename(ancestor));
    ancestor = parent;
  }
}

const MAX_EPHEMERAL_READ_FILES = 500;
const MAX_EPHEMERAL_WRITE_FILES = 500;
const MAX_APPROVED_ZOTERO_DIRS = 50;

function createPathPolicy({
  appPaths,
  store,
  approvedReadPaths = new Set(),
  approvedWritePaths = new Set(),
}) {
  // 临时单文件读写授权与持久化目录根严格隔离：打开/拖放/导出数百个单文件时
  // 只在有界 FIFO 槽位内淘汰最旧单文件，绝不驱逐自定义 MinerU/译版/Vault 等目录根。
  const approvedReadFiles = new Set();
  const approvedReadFileComparable = new Set();
  const approvedWriteFiles = new Set();
  const approvedWriteFileComparable = new Set();
  const approvedZoteroDirs = new Set();
  const approvedZoteroDirComparable = new Set();
  // 对话框授权必须跨重启保留，否则自定义 MinerU/译版目录每次启动都要重选。
  // 它由主进程独占写入；渲染层即使能写 dataDir 也不能改写它（见 isWriteAllowed）。
  const approvalsFilePath = path.join(appPaths.dataDir, '.paperquay-approved-roots.json');
  loadPersistedApprovals();

  function addBoundedFileEntry(fileSet, comparableSet, canonicalPath, maxEntries) {
    const key = comparablePath(canonicalPath);
    if (comparableSet.has(key)) {
      // 刷新至队尾（MRU），避免高频打开的同一文件被 FIFO 误驱逐。
      for (const existing of fileSet) {
        if (comparablePath(existing) === key) {
          fileSet.delete(existing);
          fileSet.add(existing);
          break;
        }
      }
      return false;
    }
    fileSet.add(canonicalPath);
    comparableSet.add(key);
    while (fileSet.size > maxEntries) {
      const oldest = fileSet.values().next().value;
      if (oldest === undefined) break;
      fileSet.delete(oldest);
      comparableSet.delete(comparablePath(oldest));
    }
    return true;
  }

  function loadPersistedApprovals() {
    try {
      const raw = JSON.parse(fs.readFileSync(approvalsFilePath, 'utf8'));
      for (const entry of Array.isArray(raw?.readRoots) ? raw.readRoots : []) {
        if (typeof entry === 'string' && entry) approvedReadPaths.add(entry);
      }
      for (const entry of Array.isArray(raw?.writeRoots) ? raw.writeRoots : []) {
        if (typeof entry === 'string' && entry) approvedWritePaths.add(entry);
      }
      // 兼容 v1（readFiles）与 v2（ephemeralReadFiles / ephemeralWriteFiles）。
      const rawReadFiles = [
        ...(Array.isArray(raw?.readFiles) ? raw.readFiles : []),
        ...(Array.isArray(raw?.ephemeralReadFiles) ? raw.ephemeralReadFiles : []),
      ];
      for (const entry of rawReadFiles) {
        if (typeof entry === 'string' && entry && !isUncPath(entry) && !hasUnsafePathSyntax(entry)) {
          const canonical = canonicalizeExistingAncestor(path.resolve(entry));
          addBoundedFileEntry(approvedReadFiles, approvedReadFileComparable, canonical, MAX_EPHEMERAL_READ_FILES);
        }
      }
      const rawWriteFiles = [
        ...(Array.isArray(raw?.writeFiles) ? raw.writeFiles : []),
        ...(Array.isArray(raw?.ephemeralWriteFiles) ? raw.ephemeralWriteFiles : []),
      ];
      for (const entry of rawWriteFiles) {
        if (typeof entry === 'string' && entry && !isUncPath(entry) && !hasUnsafePathSyntax(entry)) {
          const canonical = canonicalizeExistingAncestor(path.resolve(entry));
          addBoundedFileEntry(approvedWriteFiles, approvedWriteFileComparable, canonical, MAX_EPHEMERAL_WRITE_FILES);
        }
      }
      for (const entry of Array.isArray(raw?.zoteroDirs) ? raw.zoteroDirs : []) {
        if (typeof entry === 'string' && entry && !isUncPath(entry) && !hasUnsafePathSyntax(entry)) {
          const canonical = canonicalizeExistingAncestor(path.resolve(entry));
          addBoundedFileEntry(approvedZoteroDirs, approvedZoteroDirComparable, canonical, MAX_APPROVED_ZOTERO_DIRS);
        }
      }
    } catch {
      // 首次运行或文件损坏：从空授权开始。
    }
  }

  function persistApprovals(strict = false) {
    try {
      fs.mkdirSync(path.dirname(approvalsFilePath), { recursive: true });
      const temporaryPath = `${approvalsFilePath}.${process.pid}.tmp`;
      fs.writeFileSync(
        temporaryPath,
        JSON.stringify({
          version: 2,
          readRoots: [...approvedReadPaths],
          writeRoots: [...approvedWritePaths],
          ephemeralReadFiles: [...approvedReadFiles].slice(-MAX_EPHEMERAL_READ_FILES),
          ephemeralWriteFiles: [...approvedWriteFiles].slice(-MAX_EPHEMERAL_WRITE_FILES),
          zoteroDirs: [...approvedZoteroDirs].slice(-MAX_APPROVED_ZOTERO_DIRS),
        }),
        'utf8',
      );
      fs.renameSync(temporaryPath, approvalsFilePath);
    } catch (error) {
      if (strict) throw error;
      console.warn('[paperquay] Failed to persist approved paths.', error);
    }
  }

  const PROTECTED_SQLITE_PATTERN = /\.sqlite(?:-(?:wal|shm|journal))?$/i;
  const PROTECTED_EXACT_NAMES = new Set([
    'paperquay.config.json',
    'paperquay-secrets.key',
    '.retainpdf-jobs.json',
    'paperquay-library.json',
  ]);
  const ALLOWED_MARKER_NAMES = new Set([
    '.paperquay-mineru-cache.json',
  ]);

  function isProtectedMainFile(absolutePath) {
    const canonical = canonicalizeExistingAncestor(absolutePath);
    const comparable = comparablePath(canonical);
    if (comparable === comparablePath(canonicalizeExistingAncestor(approvalsFilePath))) {
      return true;
    }
    if (appPaths.configPath && comparable === comparablePath(canonicalizeExistingAncestor(appPaths.configPath))) {
      return true;
    }
    const baseName = path.basename(canonical).toLowerCase();
    if (PROTECTED_SQLITE_PATTERN.test(baseName) || PROTECTED_EXACT_NAMES.has(baseName)) {
      return true;
    }
    const dataDir = cleanString(appPaths.dataDir);
    if (dataDir) {
      const canonicalDataDir = canonicalizeExistingAncestor(dataDir);
      const secretsKeyFile = path.join(path.dirname(canonicalDataDir), 'PaperQuay-secrets.key');
      if (comparable === comparablePath(canonicalizeExistingAncestor(secretsKeyFile))) {
        return true;
      }
      const settingsDir = path.join(canonicalDataDir, '.settings');
      if (isWithinRoot(canonical, settingsDir)) {
        return true;
      }
      if (
        isWithinRoot(canonical, canonicalDataDir) &&
        baseName.startsWith('.paperquay-') &&
        !ALLOWED_MARKER_NAMES.has(baseName)
      ) {
        return true;
      }
    }
    return false;
  }

  function loadSettings() {
    try {
      return (typeof store?.loadSettings === 'function' ? store.loadSettings() : null) ?? {};
    } catch {
      return {};
    }
  }

  function expandRoots(values) {
    const roots = [];

    for (const value of values) {
      const root = cleanString(value);
      if (!root) continue;
      roots.push(root);
      // 配置的目录可能是符号链接/junction，也可能是 Windows 8.3 短路径；
      // realpath/最近存在祖先的规范形式也要作为根参与比较。
      const canonical = canonicalizeExistingAncestor(root);
      if (canonical && !roots.includes(canonical)) roots.push(canonical);
    }

    return roots;
  }

  /**
   * 信任根只能来自应用路径、主进程写过的文库设置（storageDir）
   * 与主进程对话框授权。不要直接信任渲染层可写的配置文件：否则一次
   * write_text_file 就能把 C:\ 变成许可根。
   *
   * translatedPdfDir 不在这里信任：自定义译版目录必须和 MinerU 自定义目录
   * 一样经目录对话框授权，否则 path_authorization_status 会报 missing-approval
   * 而实际读写仍放行（B1 复核发现的策略/状态矛盾）。默认译版目录位于
   * storageDir 或 dataDir 内，仍由上面的根覆盖。
   */
  function readRoots() {
    const settings = loadSettings();
    return expandRoots([
      appPaths.dataDir,
      appPaths.mineruCacheDir,
      appPaths.remotePdfDownloadDir,
      settings.storageDir,
      ...approvedReadPaths,
    ]);
  }

  function defaultParseEditsDir() {
    return cleanString(appPaths.parseEditsDir)
      || (appPaths.dataDir ? path.join(appPaths.dataDir, 'parse-edits') : '');
  }

  function defaultRemotePdfDownloadDir() {
    return cleanString(appPaths.remotePdfDownloadDir)
      || (appPaths.dataDir ? path.join(appPaths.dataDir, '.downloads', 'pdfs') : '');
  }

  function defaultStorageDir() {
    return appPaths.dataDir ? path.join(appPaths.dataDir, 'paperquay-data') : '';
  }

  function writeRoots() {
    const settings = loadSettings();
    return expandRoots([
      // 仅放行主进程明确指定的受控子目录，不再将整个 appPaths.dataDir 暴露给通用写 IPC，
      // 避免渲染层覆写 SQLite 数据库或 .settings/ 下的配置/恢复元数据。
      appPaths.mineruCacheDir,
      defaultParseEditsDir(),
      defaultRemotePdfDownloadDir(),
      settings.storageDir || defaultStorageDir(),
      ...approvedWritePaths,
    ]);
  }

  function isKnownAttachmentLocation(absolutePath) {
    return typeof store?.isKnownAttachmentLocation === 'function'
      ? store.isKnownAttachmentLocation(absolutePath)
      : false;
  }

  function isKnownAttachmentDirectory(directoryPath) {
    return typeof store?.isKnownAttachmentDirectory === 'function'
      ? store.isKnownAttachmentDirectory(directoryPath)
      : false;
  }

  function resolveForCheck(filePath) {
    const raw = cleanString(filePath);
    // UNC 在 realpath 之前拒绝，避免授权查询/读写检查触发 SMB 探测。
    if (!raw || hasUnsafePathSyntax(raw) || isUncPath(raw)) {
      return null;
    }
    const absolute = path.resolve(raw);
    // realpath 只能用于真实存在的路径；写入目标可能尚未创建，此时沿父目录
    // 向上找到最近一个存在的祖先再拼回后缀，避免 approved\link\newdir\file
    // 这类中间目录不存在时按字面路径放行、随后 mkdir 跟随 junction 写出去。
    return canonicalizeExistingAncestor(absolute);
  }

  function isReadAllowed(filePath) {
    const absolute = resolveForCheck(filePath);
    if (!absolute || isProtectedMainFile(absolute)) return false;
    if (approvedReadFileComparable.has(comparablePath(absolute))) return true;
    if (readRoots().some((root) => isWithinRoot(absolute, root))) return true;
    // 附件本身、以及附件所在目录下的派生文件（MinerU JSON、批注版 PDF）。
    if (isKnownAttachmentLocation(absolute)) return true;
    // 目录列表读取：仅允许包含已知附件的目录。
    return isKnownAttachmentDirectory(absolute);
  }

  function isWriteAllowed(filePath) {
    const absolute = resolveForCheck(filePath);
    if (!absolute || isProtectedMainFile(absolute)) return false;
    if (approvedWriteFileComparable.has(comparablePath(absolute))) return true;
    if (writeRoots().some((root) => isWithinRoot(absolute, root))) return true;
    const extension = path.extname(absolute).toLowerCase();
    if (
      WRITABLE_EXTENSIONS_IN_ATTACHMENT_DIRS.has(extension) &&
      isKnownAttachmentDirectory(path.dirname(absolute))
    ) {
      return true;
    }
    return false;
  }

  function assertReadAllowed(filePath) {
    if (!isReadAllowed(filePath)) {
      throw new Error(`Reading this path is not allowed: ${cleanString(filePath) || '(empty)'}`);
    }
  }

  function assertWriteAllowed(filePath) {
    if (!isWriteAllowed(filePath)) {
      throw new Error(`Writing to this path is not allowed: ${cleanString(filePath) || '(empty)'}`);
    }
  }

  /** 只读查询：路径是否位于渲染层可见的对话框授权记录内。 */
  function isApprovedPath(filePath, mode = 'write') {
    const absolute = resolveForCheck(filePath);
    if (!absolute) return false;
    const approvedPaths = mode === 'read' ? approvedReadPaths : approvedWritePaths;
    for (const root of expandRoots([...approvedPaths])) {
      if (isWithinRoot(absolute, root)) return true;
    }
    return false;
  }

  /**
   * 只读授权状态（不授予任何权限）：
   *   - default：应用默认路径（主进程决定，始终可用）；
   *   - dialog-approved：目录对话框授权（持久化或本会话）；
   *   - configured：位于主进程信任根（如 dataDir）内的配置路径；
   *   - missing-approval：已配置但没有任何授权记录，需要用户重新选择；
   *   - missing：未配置；
   *   - unsafe：空路径或设备/ADS 等不安全语法。
   *
   * 传入 `probeFileName`（如 `.paperquay-vault.json`）时，写模式严格按
   * `isWriteAllowed(path.join(absolute, probeFileName))` 判定，不走 `probe.pdf`
   * 附件写例外，与笔记 Vault 写入校验严格同口径。
   *
   * @param {string} filePath
   * @param {{
   *   mode?: 'read' | 'write';
   *   defaultPaths?: string[];
   *   trustedRoots?: string[];
   *   probeFileName?: string;
   * }} [options]
   */
  function getAuthorizationStatus(filePath, {
    mode = 'write',
    defaultPaths = [],
    trustedRoots = [],
    probeFileName = '',
  } = {}) {
    const raw = cleanString(filePath);
    if (!raw) {
      return { path: '', exists: false, authorized: false, reason: AUTHORIZATION_REASONS.MISSING };
    }

    const absolute = resolveForCheck(raw);
    if (!absolute) {
      return {
        path: raw,
        exists: false,
        authorized: false,
        reason: AUTHORIZATION_REASONS.UNSAFE,
      };
    }

    const normalizedProbeFileName = cleanString(probeFileName);
    const probeWritable = mode === 'write' && normalizedProbeFileName
      ? isWriteAllowed(path.join(absolute, normalizedProbeFileName))
      : true;

    // 默认 MinerU 缓存根始终可用，调用方不必重复传入。
    // 必须和调用方传入的 defaultPaths 一样走 expandRoots，否则 Windows 8.3
    // 短路径（RUNNER~1）下内置根只有短形式，realpath 后的绝对路径匹配不上。
    const builtinDefaults = expandRoots(appPaths.mineruCacheDir ? [appPaths.mineruCacheDir] : []);
    const isDefault = probeWritable && [...builtinDefaults, ...expandRoots(defaultPaths)]
      .some((root) => isWithinRoot(absolute, root));
    const isApproved = probeWritable && isApprovedPath(absolute, mode);
    const isTrusted = probeWritable && expandRoots(trustedRoots).some((root) => isWithinRoot(absolute, root));
    // 已登记附件所在目录/文件按既有策略可读写（批注版与译版 PDF 的落点）。
    // 状态必须反映这一点，否则会出现「报 missing-approval、实际可读写」的矛盾。
    // 写模式下必须探测写权限：只读祖先授权不应把未授权的目录报成可写。
    const isAttachmentKnown = !(isDefault || isApproved || isTrusted)
      && (mode === 'write'
        ? (normalizedProbeFileName
          ? probeWritable
          : isWriteAllowed(absolute) || isWriteAllowed(path.join(absolute, 'probe.pdf')))
        : isReadAllowed(raw));
    const authorized = isDefault || isApproved || isTrusted || isAttachmentKnown;
    const reason = isDefault
      ? AUTHORIZATION_REASONS.DEFAULT
      : isApproved
        ? AUTHORIZATION_REASONS.DIALOG_APPROVED
        : isTrusted
          ? AUTHORIZATION_REASONS.CONFIGURED
          : isAttachmentKnown
            ? AUTHORIZATION_REASONS.KNOWN_ATTACHMENT
            : AUTHORIZATION_REASONS.MISSING_APPROVAL;

    // 未授权路径不返回 realpath：状态命令不能成为渲染层的路径规范化探针。
    return {
      path: authorized ? absolute : path.resolve(raw),
      exists: authorized ? fs.existsSync(absolute) : false,
      authorized,
      reason,
    };
  }

  function isPdfPathAllowed(filePath) {
    const raw = cleanString(filePath);
    if (!raw || path.extname(raw).toLowerCase() !== '.pdf') return false;
    if (isUncPath(raw) || hasUnsafePathSyntax(raw)) return false;
    return isReadAllowed(raw);
  }

  /** 单文件对话框或拖放返回的选择：仅登记单文件只读权限，不放大到父目录。 */
  function listApprovedRoots() {
    const roots = new Map();
    for (const [entries, access] of [[approvedReadPaths, 'read'], [approvedWritePaths, 'write'], [approvedZoteroDirs, 'read']]) {
      for (const directory of entries) {
        const key = comparablePath(directory);
        const prior = roots.get(key);
        roots.set(key, {
          path: directory,
          access: prior && prior.access !== access ? 'readwrite' : access,
          source: entries === approvedZoteroDirs ? 'zotero' : 'dialog',
        });
      }
    }
    return [...roots.values()];
  }

  function revokeApprovedRoot(directory) {
    if (!directory || !path.isAbsolute(directory)) throw new Error('Absolute folder path required');
    const resolved = path.resolve(directory);
    const canonical = canonicalizeExistingAncestor(resolved);
    const keys = new Set([comparablePath(resolved), comparablePath(canonical)]);
    const removed = [];
    for (const entries of [approvedReadPaths, approvedWritePaths, approvedZoteroDirs]) {
      for (const value of entries) {
        if (!keys.has(comparablePath(value))) continue;
        entries.delete(value);
        removed.push({ entries, value });
      }
    }
    if (removed.length) {
      try {
        persistApprovals(true);
        for (const key of keys) {
          approvedZoteroDirComparable.delete(key);
        }
      } catch (error) {
        for (const { entries, value } of removed) entries.add(value);
        throw error;
      }
    }
    return { revoked: removed.length > 0, roots: listApprovedRoots() };
  }

  function approveReadPath(filePath) {
    approveReadFilesOnly([filePath]);
  }

  /**
   * 目录对话框返回的选择：只登记目录自身，不把父目录加入读根。
   * 目录本身已经覆盖其全部子路径；再登记父目录会把同级的整棵树一起放开。
   * 目录读写仍分别由 approveReadDirectory / approveWritePath 决定。
   */
  function approveReadDirectory(directoryPath) {
    const raw = cleanString(directoryPath);
    if (!raw || isUncPath(raw) || hasUnsafePathSyntax(raw)) return;
    const absolute = canonicalizeExistingAncestor(path.resolve(raw));
    if (approvedReadPaths.has(absolute)) return;
    approvedReadPaths.add(absolute);
    persistApprovals();
  }

  /** 批量单文件读权限登记：始终走单文件授权，不把父目录加入持久化读根。 */
  function approveReadPaths(filePaths) {
    approveReadFilesOnly(filePaths);
  }

  /**
   * 仅登记单文件只读权限（文件对话框、拖放或 Zotero 列表返回的 PDF），
   * 不放行父目录，也不开放同目录 `.pdf` 写权限，防止同级目录泄露或覆写。
   * 单文件授权写入独立有界 FIFO 槽位，不挤占持久化目录根。
   * @param {string[]} filePaths
   * @param {{ allowedExtensions?: Iterable<string>; allowNonExistent?: boolean }} [options]
   */
  function approveReadFilesOnly(filePaths, { allowedExtensions, allowNonExistent = false } = {}) {
    const normalizedExtensions = allowedExtensions
      ? new Set(
        [...allowedExtensions]
          .map((ext) => cleanString(ext).toLowerCase())
          .filter(Boolean)
          .map((ext) => (ext.startsWith('.') ? ext : `.${ext}`)),
      )
      : null;
    let changed = false;

    for (const filePath of Array.isArray(filePaths) ? filePaths : []) {
      const raw = cleanString(filePath);
      if (!raw || isUncPath(raw) || hasUnsafePathSyntax(raw)) continue;
      const resolved = path.resolve(raw);
      if (isProtectedMainFile(resolved)) continue;
      const real = safeRealpathSync(resolved);
      const target = real ?? (allowNonExistent ? canonicalizeExistingAncestor(resolved) : null);
      if (!target || isProtectedMainFile(target)) continue;

      if (real) {
        let stat;
        try {
          stat = fs.statSync(real);
        } catch {
          continue;
        }
        if (!stat.isFile()) continue;
      }

      if (normalizedExtensions && normalizedExtensions.size > 0) {
        const resolvedExt = path.extname(resolved).toLowerCase();
        const targetExt = path.extname(target).toLowerCase();
        if (!normalizedExtensions.has(resolvedExt) || !normalizedExtensions.has(targetExt)) {
          continue;
        }
      }

      if (addBoundedFileEntry(approvedReadFiles, approvedReadFileComparable, target, MAX_EPHEMERAL_READ_FILES)) {
        changed = true;
      }
    }

    if (changed) persistApprovals();
  }

  /**
   * 仅登记单个保存目标文件的临时写权限（如 `showSaveDialog` 返回路径），
   * 不放大到目录，也不挤占持久化写入目录根。
   */
  function approveWriteFile(filePath) {
    const raw = cleanString(filePath);
    if (!raw || isUncPath(raw) || hasUnsafePathSyntax(raw)) return;
    const resolved = path.resolve(raw);
    if (isProtectedMainFile(resolved)) return;
    const canonical = canonicalizeExistingAncestor(resolved);
    if (isProtectedMainFile(canonical)) return;
    const real = safeRealpathSync(resolved);
    if (real) {
      try {
        if (fs.statSync(real).isDirectory()) return;
      } catch {
        return;
      }
    }
    if (addBoundedFileEntry(approvedWriteFiles, approvedWriteFileComparable, canonical, MAX_EPHEMERAL_WRITE_FILES)) {
      persistApprovals();
    }
  }

  /**
   * 登记经主进程目录选择器确认的 Zotero 数据目录（仅用于 Zotero 专用 IPC，
   * 不授予通用读/写根权限）。
   */
  function approveZoteroDirectory(directoryPath) {
    const raw = cleanString(directoryPath);
    if (!raw || isUncPath(raw) || hasUnsafePathSyntax(raw)) return;
    const absolute = canonicalizeExistingAncestor(path.resolve(raw));
    if (addBoundedFileEntry(approvedZoteroDirs, approvedZoteroDirComparable, absolute, MAX_APPROVED_ZOTERO_DIRS)) {
      persistApprovals();
    }
  }

  function isApprovedZoteroDirectory(directoryPath) {
    const absolute = resolveForCheck(directoryPath);
    if (!absolute) return false;
    return approvedZoteroDirComparable.has(comparablePath(absolute));
  }

  function approveWritePath(filePath) {
    const raw = cleanString(filePath);
    if (!raw || isUncPath(raw) || hasUnsafePathSyntax(raw)) return;
    const resolved = canonicalizeExistingAncestor(path.resolve(raw));
    if (isProtectedMainFile(resolved)) return;
    if (approvedWritePaths.has(resolved)) return;
    approvedWritePaths.add(resolved);
    persistApprovals();
  }

  return {
    listApprovedRoots,
    revokeApprovedRoot,
    approveReadDirectory,
    approveReadFilesOnly,
    approveReadPath,
    approveReadPaths,
    approveWriteFile,
    approveWritePath,
    approveZoteroDirectory,
    assertReadAllowed,
    assertWriteAllowed,
    getAuthorizationStatus,
    isApprovedPath,
    isApprovedZoteroDirectory,
    isPdfPathAllowed,
    isProtectedMainFile,
    isReadAllowed,
    isWriteAllowed,
    readRoots,
    writeRoots,
  };
}

module.exports = {
  AUTHORIZATION_REASONS,
  MAX_EPHEMERAL_READ_FILES,
  MAX_EPHEMERAL_WRITE_FILES,
  canonicalizeExistingAncestor,
  createPathPolicy,
  hasAlternateDataStream,
  hasUnsafePathSyntax,
  hasWindowsDevicePrefix,
  isUncPath,
  isWithinRoot,
};
