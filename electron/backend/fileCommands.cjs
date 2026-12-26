const fsp = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { getElectronModule } = require('../shared/electronRuntime.cjs');
const { BrowserWindow, clipboard, dialog, shell } = (
  getElectronModule() || /** @type {typeof import('electron')} */ (/** @type {unknown} */ ({}))
);
const {
  cleanString,
  ensureFile,
  pathExists,
  safeFileName,
  now,
} = require('./utils.cjs');
const { comparablePath } = require('../shared/pathUtils.cjs');
const {
  DEFAULT_DOWNLOAD_MAX_BYTES,
  DEFAULT_DOWNLOAD_TIMEOUT_MS,
  downloadUrlToFile,
  resolveLimit,
} = require('./httpIO.cjs');

const MINERU_CACHE_MARKER_FILE = '.paperquay-mineru-cache.json';
const MINERU_OUTPUT_FILE_NAMES = new Set([
  'content_list_v2.json',
  'content_list.json',
  'middle.json',
  'full.md',
]);

const RETRIABLE_WRITE_ERROR_CODES = new Set([
  'EBUSY',
  'EACCES',
  'EPERM',
  'ENOTEMPTY',
  'EMFILE',
  'ENFILE',
]);

function isRetriableWriteError(error) {
  return Boolean(error?.code && RETRIABLE_WRITE_ERROR_CODES.has(error.code));
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function delayWithSignal(milliseconds, signal) {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve(true);
    }, milliseconds);
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

function imageFingerprint(image) {
  if (!image || image.isEmpty?.()) return null;
  if (typeof image.toBitmap === 'function') {
    const size = typeof image.getSize === 'function' ? image.getSize() : null;
    const raw = Buffer.from(image.toBitmap());
    return { kind: 'bitmap', width: size?.width ?? 0, height: size?.height ?? 0, data: raw };
  }
  return { kind: 'png', width: 0, height: 0, data: Buffer.from(image.toPNG()) };
}

function isSameImageFingerprint(left, right) {
  if (!left && !right) return true;
  if (!left || !right) return false;
  if (left.kind !== right.kind || left.width !== right.width || left.height !== right.height) return false;
  return left.data.equals(right.data);
}

function isSamePath(left, right) {
  return comparablePath(left) === comparablePath(right);
}

function isPathInside(child, parent) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
}

async function directoryExists(directory) {
  try {
    const stat = await fsp.stat(directory);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

async function fileExists(filePath) {
  try {
    const stat = await fsp.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

async function hasMineruCacheArtifact(directory) {
  const artifactNames = [
    'paper_reader_manifest.json',
    'content_list_v2.json',
    'content_list.json',
    'middle.json',
    'full.md',
  ];

  for (const artifactName of artifactNames) {
    if (await fileExists(path.join(directory, artifactName))) {
      return true;
    }
  }

  return (
    await directoryExists(path.join(directory, 'translations')) ||
    await directoryExists(path.join(directory, 'summaries'))
  );
}

async function listPaperQuayMineruCacheEntries(rootDir) {
  try {
    const entries = await fsp.readdir(rootDir, { withFileTypes: true });
    const cacheEntries = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }

      const entryPath = path.join(rootDir, entry.name);
      const looksStandard = entry.name.startsWith('document-');

      if (looksStandard || await hasMineruCacheArtifact(entryPath)) {
        cacheEntries.push({ name: entry.name, path: entryPath });
      }
    }

    return cacheEntries;
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return [];
    throw error;
  }
}

async function hasLooseMineruOutputFiles(directory) {
  try {
    const entries = await fsp.readdir(directory, { withFileTypes: true });

    return entries.some((entry) => (
      entry.isFile() && MINERU_OUTPUT_FILE_NAMES.has(entry.name.toLowerCase())
    ));
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false;
    throw error;
  }
}

function isWithinRoot(absolutePath, root) {
  const comparableAbsolute = comparablePath(absolutePath);
  const comparableRoot = comparablePath(root);
  const rootWithSep = comparableRoot.endsWith(path.sep) ? comparableRoot : `${comparableRoot}${path.sep}`;
  return comparableAbsolute === comparableRoot || comparableAbsolute.startsWith(rootWithSep);
}

function createFileCommands(context) {
  const { appPaths, approvedWritePaths, store } = context;
  const { createPathPolicy, hasUnsafePathSyntax, isUncPath } = require('./pathPolicy.cjs');
  // 生产环境由 backend 注入与协议处理器共用的策略；测试可省略，按同样规则自建。
  const pathPolicy = context.pathPolicy ?? createPathPolicy({
    appPaths,
    store,
    approvedReadPaths: context.approvedReadPaths ?? new Set(),
    approvedWritePaths,
  });
  // 测试可注入目录列举器，模拟 OS 级不可读（EPERM/EACCES）。
  const listMineruCacheEntries = context.listMineruCacheEntries ?? listPaperQuayMineruCacheEntries;
  // 测试可注入 shell/clipboard/spawn/platform；运行时使用 Electron 原生对象。
  const shellApi = context.shell ?? shell;
  const clipboardApi = context.clipboard ?? clipboard;
  const spawnApi = context.spawn ?? spawn;
  const platform = context.platform ?? process.platform;
  const screenshotPollIntervalMs = resolveLimit(context.screenshotPollIntervalMs, 250);
  const screenshotTimeoutMs = resolveLimit(context.screenshotTimeoutMs, 120_000);
  let activeScreenshotCapture = null;
  // 自定义 MinerU 缓存目录由目录对话框授权并持久化；不再直接信任
  // 渲染层可写的配置文件（否则一次 write_text_file 就能把它改成 C:\）。

  const binaryLimit = 64 * 1024 * 1024;

  async function checkCacheSpace(entries, target) {
    let required = 0;
    const directories = [];
    for (const entry of entries) {
      const source = path.resolve(entry.path);
      if (!pathPolicy.isReadAllowed(source) || isSamePath(source, target) || isPathInside(target, source)) continue;
      if (!(await directoryExists(path.join(target, entry.name)))) directories.push(source);
    }
    while (directories.length) {
      const directory = directories.pop();
      for (const child of await fsp.readdir(directory, { withFileTypes: true })) {
        const source = path.join(directory, child.name);
        if (child.isDirectory()) directories.push(source);
        if (child.isFile()) required += (await fsp.stat(source)).size;
      }
    }
    if (!required) return;
    const { bavail, bsize } = await fsp.statfs(target);
    if (required > bavail * bsize) {
      throw Object.assign(new Error('Insufficient space for MinerU cache migration'), { code: 'DISK_FULL' });
    }
  }

  async function writeFileAtomically(filePath, content) {
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    const text = Buffer.isBuffer(content) ? content : String(content ?? '');
    let lastError = null;

    // Windows 上杀软、云同步或另一个进程短暂持有目标文件时，rename 会抛
    // EPERM/EBUSY/EACCES。缓存写入失败不应该直接丢掉整篇译文，这里做短重试。
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const temporaryPath = `${filePath}.tmp-${process.pid}-${now()}-${attempt}-${Math.random().toString(16).slice(2)}`;

      try {
        await fsp.writeFile(temporaryPath, text, { flag: 'wx', mode: 0o600 });
        await fsp.rename(temporaryPath, filePath);
        return;
      } catch (error) {
        lastError = error;
        if (error.code === 'EEXIST') continue;
        await fsp.rm(temporaryPath, { force: true }).catch(() => undefined);

        if (!isRetriableWriteError(error)) {
          break;
        }

        // 只读属性会让 rename 在 Windows 上稳定返回 EPERM，缓存文件可以安全清除。
        await fsp.chmod(filePath, 0o666).catch(() => undefined);
        await delay(40 * (attempt + 1));
      }
    }

    // 原子替换失败但文件本身可写时，退化为直接覆盖；缓存文件不是事务性数据，
    // 保留可用译文比坚持原子性更重要。
    if (!Buffer.isBuffer(content) && isRetriableWriteError(lastError)) {
      try {
        await fsp.writeFile(filePath, text, 'utf8');
        return;
      } catch (error) {
        lastError = error;
      }
    }

    const code = lastError?.code ? `${lastError.code}: ` : '';
    const message = lastError instanceof Error ? lastError.message : String(lastError ?? 'unknown error');
    /** @type {Error & { code?: string; cause?: unknown }} */
    const wrapped = new Error(`写入文件失败: ${filePath}: ${code}${message}`);
    wrapped.code = lastError?.code;
    wrapped.cause = lastError;
    throw wrapped;
  }

  function assertWriteAllowed(filePath) {
    pathPolicy.assertWriteAllowed(filePath);
  }

  /**
   * 「在文件夹中显示」统一复用 pathPolicy 语义：
   * 拒绝 UNC/ADS/设备路径，经 realpath 归一化后放行已授权读/写根及文库附件所在目录，
   * 不再直接信任未经授权的 settings.translatedPdfDir。
   */
  function isRevealAllowed(rawPath) {
    const trimmed = cleanString(rawPath);
    if (!trimmed || isUncPath(trimmed) || hasUnsafePathSyntax(trimmed)) {
      return false;
    }
    if (pathPolicy.isReadAllowed(trimmed) || pathPolicy.isWriteAllowed(trimmed)) {
      return true;
    }
    // 生产 store 已实现 isKnownAttachmentDirectory（上面 isReadAllowed 已查过），
    // 仅在精简测试桩缺失该方法时才回退扫描 store.load()，避免拒绝路径时整库同步加载。
    if (typeof store?.isKnownAttachmentDirectory === 'function' || typeof store?.load !== 'function') {
      return false;
    }
    const fs = require('node:fs');
    const canonicalize = (target) => {
      const abs = path.resolve(target);
      try {
        return fs.realpathSync.native ? fs.realpathSync.native(abs) : fs.realpathSync(abs);
      } catch {
        return abs;
      }
    };
    const canonicalTarget = canonicalize(trimmed);
    const library = typeof store?.load === 'function' ? store.load() ?? {} : {};
    const extraRoots = [];
    for (const paper of Array.isArray(library.papers) ? library.papers : []) {
      for (const attachment of Array.isArray(paper?.attachments) ? paper.attachments : []) {
        for (const attachmentPath of [attachment?.originalPath, attachment?.storedPath]) {
          const cleaned = cleanString(attachmentPath);
          if (cleaned && !isUncPath(cleaned) && !hasUnsafePathSyntax(cleaned)) {
            extraRoots.push(canonicalize(path.dirname(path.resolve(cleaned))));
          }
        }
      }
    }
    return extraRoots.some((root) => isWithinRoot(canonicalTarget, root));
  }

  async function selectFiles(properties, filters, event) {
    const win = BrowserWindow.fromWebContents(event.sender);
    const result = await dialog.showOpenDialog(win, { properties, filters });
    if (result.canceled) return null;

    // 主进程对话框是用户授权读写的唯一入口：单文件选择仅登记所选文件本身，
    // 不扩大至父目录，避免选一个 PDF 就暴露整个 Downloads/Desktop。
    if (typeof pathPolicy.approveReadFilesOnly === 'function') {
      pathPolicy.approveReadFilesOnly(result.filePaths);
    } else {
      pathPolicy.approveReadPaths(result.filePaths);
    }
    return result.filePaths;
  }

  return {
    async get_app_default_paths() {
      await fsp.mkdir(appPaths.mineruCacheDir, { recursive: true });
      await fsp.mkdir(appPaths.remotePdfDownloadDir, { recursive: true });

      return {
        executableDir: appPaths.dataDir,
        configPath: appPaths.configPath,
        mineruCacheDir: appPaths.mineruCacheDir,
        remotePdfDownloadDir: appPaths.remotePdfDownloadDir,
      };
    },

    async select_pdf_file(_args, event) {
      const paths = await selectFiles(['openFile'], [{ name: 'PDF', extensions: ['pdf'] }], event);
      return paths?.[0] ?? null;
    },

    async select_json_file(_args, event) {
      const paths = await selectFiles(['openFile'], [{ name: 'JSON', extensions: ['json'] }], event);
      return paths?.[0] ?? null;
    },

    async select_attachment_files({ kind }, event) {
      const filters =
        kind === 'image'
          ? [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg'] }]
          : [{ name: 'Attachments', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg', 'txt', 'md', 'json', 'csv', 'yaml', 'yml', 'xml', 'html', 'pdf'] }];
      return (await selectFiles(['openFile', 'multiSelections'], filters, event)) ?? [];
    },

    async capture_system_screenshot(args = {}, event) {
      if (platform !== 'win32') {
        return null;
      }

      if (activeScreenshotCapture) {
        /** @type {Error & { code?: string }} */
        const error = new Error('A system screenshot capture is already in progress');
        error.code = 'SCREENSHOT_CAPTURE_IN_PROGRESS';
        throw error;
      }

      const externalSignal = args?.signal;
      if (externalSignal?.aborted || event?.sender?.isDestroyed?.()) {
        return null;
      }

      // 在任何异步 I/O（mkdir）和拉起截图工具之前同步采样基线剪贴板指纹，
      // 防止异步等待期间剪贴板变化导致漏检或竞态超时。
      const previousFingerprint = imageFingerprint(clipboardApi.readImage());
      const controller = new AbortController();
      activeScreenshotCapture = controller;
      const onAbort = () => controller.abort();
      const sender = event?.sender;
      externalSignal?.addEventListener?.('abort', onAbort, { once: true });
      sender?.once?.('destroyed', onAbort);

      try {
        await fsp.mkdir(appPaths.screenshotDir, { recursive: true });
        if (controller.signal.aborted || sender?.isDestroyed?.()) {
          return null;
        }

        const outputPath = path.join(appPaths.screenshotDir, `system-screenshot-${now()}.png`);
        const child = spawnApi('cmd', ['/C', 'start', '', 'ms-screenclip:'], {
          windowsHide: true,
          detached: true,
        });
        child?.on?.('error', () => {});
        child?.unref?.();

        const deadline = Date.now() + screenshotTimeoutMs;
        while (Date.now() < deadline && !controller.signal.aborted) {
          const image = clipboardApi.readImage();
          const currentFingerprint = imageFingerprint(image);
          if (currentFingerprint && !isSameImageFingerprint(previousFingerprint, currentFingerprint)) {
            if (controller.signal.aborted || sender?.isDestroyed?.()) {
              return null;
            }
            const bytes = currentFingerprint.kind === 'png'
              ? currentFingerprint.data
              : Buffer.from(image.toPNG());
            await fsp.writeFile(outputPath, bytes);
            const stat = await fsp.stat(outputPath);
            return {
              path: outputPath,
              name: path.basename(outputPath),
              mimeType: 'image/png',
              size: stat.size,
            };
          }

          const continued = await delayWithSignal(screenshotPollIntervalMs, controller.signal);
          if (!continued || controller.signal.aborted || sender?.isDestroyed?.()) {
            return null;
          }
        }

        return null;
      } finally {
        externalSignal?.removeEventListener?.('abort', onAbort);
        sender?.removeListener?.('destroyed', onAbort);
        if (activeScreenshotCapture === controller) {
          activeScreenshotCapture = null;
        }
      }
    },

    async capture_system_screenshot_cancel() {
      if (!activeScreenshotCapture) {
        return false;
      }
      const controller = activeScreenshotCapture;
      activeScreenshotCapture = null;
      controller.abort();
      return true;
    },

    async open_external_url({ url }) {
      const trimmed = cleanString(url);
      if (!/^https?:\/\//i.test(trimmed)) {
        throw new Error('Only http and https URLs can be opened');
      }
      await shell.openExternal(trimmed);
    },

    /** @param {{ title?: string; approveRead?: boolean; approveWrite?: boolean } | undefined} args @param {any} event */
    async select_directory(args, event) {
      const { title = '', approveRead = true, approveWrite = true } = args ?? {};
      const win = BrowserWindow.fromWebContents(event.sender);
      const result = await dialog.showOpenDialog(win, { title, properties: ['openDirectory'] });
      if (result.canceled || !result.filePaths[0]) return null;
      const selected = result.filePaths[0];
      // 目录选择通常用于缓存、导出或备份目标：读写都由这次用户选择授权。
      // 只授权目录自身，不扩散到父目录；目录本身已覆盖全部子路径。
      if (approveRead) pathPolicy.approveReadDirectory(selected);
      if (approveWrite) pathPolicy.approveWritePath(selected);
      return selected;
    },

    path_list_approved_roots() {
      return { roots: pathPolicy.listApprovedRoots() };
    },

    path_revoke_approved_root({ path }) {
      return pathPolicy.revokeApprovedRoot(path);
    },

    async prepare_mineru_cache_dir({ directory, previousDirectory }, event) {
      const targetDir = cleanString(directory);
      if (!targetDir) throw new Error('MinerU cache directory cannot be empty');

      const resolvedTargetDir = path.resolve(targetDir);
      // 只接受目录对话框返回、或配置中已登记的缓存目录，拒绝渲染层任意指定。
      pathPolicy.assertWriteAllowed(resolvedTargetDir);
      const existedBefore = await directoryExists(resolvedTargetDir);
      await fsp.mkdir(resolvedTargetDir, { recursive: true });
      pathPolicy.assertWriteAllowed(resolvedTargetDir);
      // 只授权目录自身：迁移/读取的是它下面的缓存子目录，父目录不应因此可读。
      pathPolicy.approveReadDirectory(resolvedTargetDir);
      pathPolicy.approveWritePath(resolvedTargetDir);

      const looseOutputFilesIgnored = await hasLooseMineruOutputFiles(resolvedTargetDir);
      const previousDir = cleanString(previousDirectory);
      let migratedCount = 0;
      let skippedCount = 0;
      let migrationSkippedReason = '';
      const errors = [];

      if (previousDir) {
        const resolvedPreviousDir = path.resolve(previousDir);

        if (!isSamePath(resolvedPreviousDir, resolvedTargetDir)) {
          // previousDirectory 也是渲染层传入的：迁移前必须证明它在读根内，
          // 否则可借「迁移」把任意目录复制进缓存根再读出。
          // 但旧目录不可读只应跳过迁移：用户已经选了新目录，整次选择不能因此失败。
          if (!pathPolicy.isReadAllowed(resolvedPreviousDir)) {
            migrationSkippedReason = 'previous-not-authorized';
          } else if (await directoryExists(resolvedPreviousDir)) {
            let previousEntries = [];
            try {
              previousEntries = await listMineruCacheEntries(resolvedPreviousDir);
            } catch (error) {
              // 旧目录在策略内、但 OS 拒绝列举（ACL/占用）时仍应跳过迁移，
              // 不能因为读不了旧目录而让用户已经选好的新目录失败。
              if (['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) {
                migrationSkippedReason = 'previous-unreadable';
              } else {
                throw error;
              }
            }

            const report = (completed) => {
              if (event?.sender && !event.sender.isDestroyed?.()) {
                event.sender.send('paperquay:event', 'paperquay://mineru-cache-progress', { completed, total: previousEntries.length });
              }
            };
            report(0);
            await checkCacheSpace(previousEntries, resolvedTargetDir);
            for (const [index, entry] of previousEntries.entries()) {
              if (index) report(index);
              const resolvedSource = path.resolve(entry.path);
              if (!pathPolicy.isReadAllowed(resolvedSource)) {
                // 符号链接/junction 可能把单个条目指向读根之外：跳过该条，不中断整次选择。
                skippedCount += 1;
                errors.push({ name: entry.name, message: 'source not authorized' });
                continue;
              }

              if (
                isSamePath(resolvedSource, resolvedTargetDir) ||
                isPathInside(resolvedTargetDir, resolvedSource)
              ) {
                skippedCount += 1;
                continue;
              }

              const destination = path.join(resolvedTargetDir, entry.name);

              try {
                if (await directoryExists(destination)) {
                  skippedCount += 1;
                  continue;
                }

                const staging = await fsp.mkdtemp(path.join(resolvedTargetDir, '.pq-migrate-'));
                try {
                  await fsp.cp(entry.path, staging, {
                    recursive: true, force: false, errorOnExist: true,
                    filter: async (source) => !(await fsp.lstat(source)).isSymbolicLink(),
                  });
                  await fsp.rename(staging, destination);
                  migratedCount += 1;
                } finally {
                  await fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
                }
              } catch (error) {
                errors.push({
                  name: entry.name,
                  message: error instanceof Error ? error.message : String(error),
                });
              }
            }
            report(previousEntries.length);
          }
        }
      }

      const markerPath = path.join(resolvedTargetDir, MINERU_CACHE_MARKER_FILE);
      const cacheEntries = await listMineruCacheEntries(resolvedTargetDir);
      const marker = {
        version: 1,
        product: 'PaperQuay',
        kind: 'mineru-cache-root',
        updatedAt: new Date().toISOString(),
      };

      await fsp.writeFile(markerPath, JSON.stringify(marker, null, 2), 'utf8');

      return {
        directory: resolvedTargetDir,
        created: !existedBefore,
        markerPath,
        entryCount: cacheEntries.length,
        migratedCount,
        skippedCount,
        migrationSkippedReason,
        looseOutputFilesIgnored,
        errors,
      };
    },

    async list_directory_files({ directory, extensionFilter }) {
      pathPolicy.assertReadAllowed(directory);
      try {
        const entries = await fsp.readdir(directory, { withFileTypes: true });
        const extension = cleanString(extensionFilter).replace(/^\./, '').toLowerCase();
        const output = [];

        for (const entry of entries) {
          if (!entry.isFile()) continue;
          const filePath = path.join(directory, entry.name);
          if (extension && path.extname(filePath).slice(1).toLowerCase() !== extension) continue;
          const stat = await fsp.stat(filePath);
          output.push({ path: filePath, name: entry.name, size: stat.size, modifiedAtMs: stat.mtimeMs });
        }

        return output.sort((left, right) => right.modifiedAtMs - left.modifiedAtMs || left.name.localeCompare(right.name));
      } catch (error) {
        if (error?.code === 'ENOENT') return [];
        throw error;
      }
    },

    async select_save_pdf_path({ suggestedFileName, initialDirectory }, event) {
      const win = BrowserWindow.fromWebContents(event.sender);
      const result = await dialog.showSaveDialog(win, {
        defaultPath: path.join(initialDirectory || appPaths.remotePdfDownloadDir, safeFileName(suggestedFileName)),
        filters: [{ name: 'PDF', extensions: ['pdf'] }],
      });

      if (result.canceled || !result.filePath) return null;

      if (typeof pathPolicy.approveWriteFile === 'function') {
        pathPolicy.approveWriteFile(result.filePath);
      } else {
        pathPolicy.approveWritePath(result.filePath);
      }
      if (typeof pathPolicy.approveReadFilesOnly === 'function') {
        pathPolicy.approveReadFilesOnly([result.filePath], { allowNonExistent: true });
      } else {
        pathPolicy.approveReadPath(result.filePath);
      }
      return result.filePath;
    },

    async select_save_file_path({ suggestedFileName, initialDirectory, filterName, extensions }, event) {
      const win = BrowserWindow.fromWebContents(event.sender);
      const safeExtensions = Array.isArray(extensions)
        ? extensions.map((ext) => cleanString(ext).replace(/^\./, '')).filter(Boolean)
        : [];
      const result = await dialog.showSaveDialog(win, {
        defaultPath: path.join(initialDirectory || appPaths.remotePdfDownloadDir, safeFileName(suggestedFileName)),
        filters: safeExtensions.length > 0
          ? [{ name: cleanString(filterName) || 'Files', extensions: safeExtensions }]
          : undefined,
      });

      if (result.canceled || !result.filePath) return null;

      if (typeof pathPolicy.approveWriteFile === 'function') {
        pathPolicy.approveWriteFile(result.filePath);
      } else {
        pathPolicy.approveWritePath(result.filePath);
      }
      if (typeof pathPolicy.approveReadFilesOnly === 'function') {
        pathPolicy.approveReadFilesOnly([result.filePath], { allowNonExistent: true });
      } else {
        pathPolicy.approveReadPath(result.filePath);
      }
      return result.filePath;
    },

    async path_exists({ path: filePath }) {
      return pathPolicy.isReadAllowed(filePath) ? pathExists(filePath) : false;
    },

    // 批量路径存在性检查：供文献库 MinerU 状态检查等场景单次 IPC 完成，
    // 避免每篇文献多次 IPC 往返形成启动期洪水。
    // 注意：pathExists 是 async 函数，必须等待全部结果后再返回；
    // 直接返回 Promise 数组无法通过 Electron IPC 结构化克隆，
    // 渲染层 invoke 会永久悬挂，调用方界面停留在“检测中”。
    async paths_exist({ paths }) {
      if (!Array.isArray(paths)) {
        throw new Error('paths must be an array of paths');
      }

      return Promise.all(
        paths
          .slice(0, 10000)
          .map((candidate) => (
            typeof candidate === 'string' && candidate && pathPolicy.isReadAllowed(candidate)
              ? pathExists(candidate)
              : false
          )),
      );
    },

    // 在系统文件管理器中定位文件或打开目录；只接受文库相关目录内的路径。
    async reveal_path({ path: targetPath }) {
      const trimmed = cleanString(targetPath);
      if (!trimmed) throw new Error('Path cannot be empty');

      if (!isRevealAllowed(trimmed)) {
        throw new Error(`Revealing this path is not allowed: ${trimmed}`);
      }
      const absolutePath = path.resolve(trimmed);

      let stat;
      try {
        stat = await fsp.stat(absolutePath);
      } catch (error) {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
          return { ok: false, reason: 'missing' };
        }
        throw error;
      }

      if (stat.isDirectory()) {
        const message = await shellApi.openPath(absolutePath);
        return message
          ? { ok: false, reason: 'error', message }
          : { ok: true, kind: 'directory' };
      }

      shellApi.showItemInFolder(absolutePath);
      return { ok: true, kind: 'file' };
    },

    async read_text_file({ path: filePath }) {
      pathPolicy.assertReadAllowed(filePath);
      await ensureFile(filePath);
      return fsp.readFile(filePath, 'utf8');
    },

    async read_text_file_if_exists({ path: filePath }) {
      pathPolicy.assertReadAllowed(filePath);
      try {
        const stat = await fsp.stat(filePath);
        if (!stat.isFile()) return null;
        return fsp.readFile(filePath, 'utf8');
      } catch (error) {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
        throw error;
      }
    },

    async write_text_file({ path: filePath, content }) {
      assertWriteAllowed(filePath);
      await writeFileAtomically(filePath, content);
    },

    /**
     * 仅用于删除译文缓存一类 `.json` 文本文件：必须是已授权写入根目录下的
     * 普通文件，避免把 `write_text_file` 的写入权限升级成任意删除。
     * 返回 false 表示文件本来就不存在（清除缓存时视为已达成目标）。
     */
    async delete_text_file({ path: filePath }) {
      assertWriteAllowed(filePath);

      if (path.extname(String(filePath ?? '')).toLowerCase() !== '.json') {
        throw new Error('Only .json files can be deleted with delete_text_file');
      }

      let stat;
      try {
        stat = await fsp.lstat(filePath);
      } catch (error) {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false;
        throw error;
      }

      if (!stat.isFile()) {
        throw new Error('Only regular files can be deleted with delete_text_file');
      }

      try {
        await fsp.unlink(filePath);
        return true;
      } catch (error) {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false;
        throw error;
      }
    },

    async read_binary_file_base64({ path: filePath }) {
      pathPolicy.assertReadAllowed(filePath);
      await ensureFile(filePath);
      if ((await fsp.stat(filePath)).size > binaryLimit) throw new Error('Binary file exceeds 64 MiB');
      return (await fsp.readFile(filePath)).toString('base64');
    },

    async write_binary_file_base64({ path: filePath, contentBase64 }) {
      assertWriteAllowed(filePath);
      if (contentBase64.length > 4 * Math.ceil(binaryLimit / 3)) throw new Error('Binary file exceeds 64 MiB');
      const data = Buffer.from(contentBase64, 'base64');
      if (data.length > binaryLimit) throw new Error('Binary file exceeds 64 MiB');
      await writeFileAtomically(filePath, data);
    },

    async download_remote_file_to_path({ url, path: filePath, headers }) {
      assertWriteAllowed(filePath);
      const trimmedUrl = cleanString(url);
      if (!/^https?:\/\//i.test(trimmedUrl)) {
        throw new Error('Only http and https URLs can be downloaded');
      }
      await downloadUrlToFile(trimmedUrl, filePath, {
        headers: headers ?? undefined,
        timeoutMs: resolveLimit(context.httpLimits?.remoteDownloadTimeoutMs, DEFAULT_DOWNLOAD_TIMEOUT_MS),
        maxBytes: resolveLimit(context.httpLimits?.maxRemoteFileBytes, DEFAULT_DOWNLOAD_MAX_BYTES),
        label: 'Remote PDF download',
        ssrfGuard: true,
        lookup: context.dnsLookup,
      });
    },

    library_select_pdf_files(_args, event) {
      return selectFiles(['openFile', 'multiSelections'], [{ name: 'PDF', extensions: ['pdf'] }], event).then((paths) => paths ?? []);
    },
  };
}

module.exports = { createFileCommands };
