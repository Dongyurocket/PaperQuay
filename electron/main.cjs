const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, ipcMain, shell, dialog, session, clipboard, screen } = require('electron');
const { createBackend } = require('./backend.cjs');
const { createAppPaths } = require('./backend/libraryStore.cjs');
const {
  MAX_CLIPBOARD_TEXT_LENGTH,
  MAIN_PROCESS_RENDERER_COMMANDS,
  validateIpcArgs,
  SYNCHRONOUS_RENDERER_COMMANDS,
  isRendererCommandAllowed,
} = require('./ipcAllowlist.cjs');
const { createIpcSenderGuard, isTrustedRendererNavigation } = require('./ipcSecurity.cjs');
const {
  installContentSecurityPolicy,
  installPermissionHandlers,
} = require('./appSecurity.cjs');
const {
  createRendererFailureController,
  createStartupFailureHandler,
  loadRendererEntry,
  showPendingRestoreError,
} = require('./appLifecycle.cjs');
const { perfMark, perfMeasure } = require('./perfTrace.cjs');
const { removeDesktopRunMarker, writeDesktopRunMarker } = require('./backend/desktopRunMarker.cjs');
const { createExternalWriteWatcher } = require('./backend/externalWriteWatch.cjs');
const {
  shouldPrepareMcpRuntime,
} = require('./backend/mcpClientConfig.cjs');
const {
  registerLocalPdfProtocol,
  registerLocalPdfProtocolScheme,
} = require('./localPdfProtocol.cjs');

const isDev = Boolean(process.env.VITE_DEV_SERVER_URL);
const RESTORE_RESUME_ARGUMENT = '--paperquay-restore-resume';
const isRestoreResume = process.argv.includes(RESTORE_RESUME_ARGUMENT);
let backend = null;
let desktopMarkerDataDir = null;
let externalWriteWatcher = null;
let rendererRestorePayload = null;
let restoringAtStartup = false;
let mcpRuntimeRefreshScheduled = false;
/** @type {ReturnType<typeof setTimeout> | null} */
let windowStateSaveTimer = null;

const DEFAULT_WINDOW_WIDTH = 1440;
const DEFAULT_WINDOW_HEIGHT = 920;
const MIN_WINDOW_WIDTH = 960;
const MIN_WINDOW_HEIGHT = 720;
const MAX_WINDOW_DIMENSION = 16384;
const WINDOW_STATE_DEBOUNCE_MS = 300;

function getWindowStatePath(dataDir) {
  if (!dataDir || typeof dataDir !== 'string') return '';
  return path.join(dataDir, '.settings', 'window-state.json');
}

function defaultWindowState() {
  return {
    width: DEFAULT_WINDOW_WIDTH,
    height: DEFAULT_WINDOW_HEIGHT,
    isMaximized: false,
  };
}

function isRectVisibleOnDisplay(rect, workArea) {
  if (!workArea || typeof workArea !== 'object') return true;
  const areaLeft = Number(workArea.x);
  const areaTop = Number(workArea.y);
  const areaWidth = Number(workArea.width);
  const areaHeight = Number(workArea.height);
  if (![areaLeft, areaTop, areaWidth, areaHeight].every(Number.isFinite) || areaWidth <= 0 || areaHeight <= 0) {
    return true;
  }
  const overlapLeft = Math.max(rect.x, areaLeft);
  const overlapTop = Math.max(rect.y, areaTop);
  const overlapRight = Math.min(rect.x + rect.width, areaLeft + areaWidth);
  const overlapBottom = Math.min(rect.y + rect.height, areaTop + areaHeight);
  const overlapW = overlapRight - overlapLeft;
  const overlapH = overlapBottom - overlapTop;
  const minVisibleW = Math.min(rect.width, 200);
  const minVisibleH = Math.min(rect.height, 100);
  const titlebarVisible = rect.y >= areaTop - 40 && rect.y <= areaTop + areaHeight - 60;
  return overlapW >= minVisibleW && overlapH >= minVisibleH && titlebarVisible;
}

function loadWindowState(dataDir) {
  const filePath = getWindowStatePath(dataDir);
  if (!filePath) return defaultWindowState();
  let parsed = null;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return defaultWindowState();
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return defaultWindowState();
  }
  const width = Math.round(Number(parsed.width));
  const height = Math.round(Number(parsed.height));
  if (
    !Number.isFinite(width)
    || !Number.isFinite(height)
    || width < MIN_WINDOW_WIDTH
    || height < MIN_WINDOW_HEIGHT
    || width > MAX_WINDOW_DIMENSION
    || height > MAX_WINDOW_DIMENSION
  ) {
    return defaultWindowState();
  }
  const isMaximized = parsed.isMaximized === true;
  const hasX = typeof parsed.x === 'number' && Number.isFinite(parsed.x);
  const hasY = typeof parsed.y === 'number' && Number.isFinite(parsed.y);
  if (!hasX || !hasY) {
    return { width, height, isMaximized };
  }
  const x = Math.round(parsed.x);
  const y = Math.round(parsed.y);
  if (screen && typeof screen.getDisplayMatching === 'function') {
    try {
      const display = screen.getDisplayMatching({ x, y, width, height });
      if (!isRectVisibleOnDisplay({ x, y, width, height }, display?.workArea)) {
        return defaultWindowState();
      }
    } catch {
      return defaultWindowState();
    }
  }
  return { x, y, width, height, isMaximized };
}

function buildWindowStatePayload(targetWindow, lastNormalBounds) {
  if (!targetWindow || targetWindow.isDestroyed?.()) return null;
  const isMaximized = Boolean(targetWindow.isMaximized?.());
  const isMinimized = Boolean(targetWindow.isMinimized?.());
  let bounds = lastNormalBounds;
  if (!isMaximized && !isMinimized) {
    const raw = typeof targetWindow.getNormalBounds === 'function'
      ? targetWindow.getNormalBounds()
      : (typeof targetWindow.getBounds === 'function' ? targetWindow.getBounds() : null);
    if (raw && Number.isFinite(raw.width) && Number.isFinite(raw.height)) {
      bounds = {
        x: Math.round(raw.x),
        y: Math.round(raw.y),
        width: Math.max(MIN_WINDOW_WIDTH, Math.round(raw.width)),
        height: Math.max(MIN_WINDOW_HEIGHT, Math.round(raw.height)),
      };
    }
  }
  if (!bounds || !Number.isFinite(bounds.width) || !Number.isFinite(bounds.height)) {
    return null;
  }
  return {
    ...(Number.isFinite(bounds.x) && Number.isFinite(bounds.y) ? { x: bounds.x, y: bounds.y } : {}),
    width: bounds.width,
    height: bounds.height,
    isMaximized,
  };
}

async function writeWindowStateAsync(dataDir, payload) {
  const filePath = getWindowStatePath(dataDir);
  if (!filePath || !payload || !fs.promises) return;
  const dir = path.dirname(filePath);
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  try {
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
    try {
      await fs.promises.rename(tmpPath, filePath);
    } catch {
      await fs.promises.writeFile(filePath, JSON.stringify(payload, null, 2), 'utf8');
      await fs.promises.unlink(tmpPath).catch(() => {});
    }
  } catch {
    await fs.promises.unlink(tmpPath).catch(() => {});
  }
}

function writeWindowStateSync(dataDir, payload) {
  const filePath = getWindowStatePath(dataDir);
  if (!filePath || !payload) return;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf8');
  } catch {}
}

async function pathExistsAsync(targetPath) {
  try {
    await fs.promises.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function prepareMcpRuntimeDirectoryAsync({ resourcesPath, targetDir }) {
  const sourceDir = path.join(resourcesPath || '', 'paperquay-mcp');
  const sourceEntry = path.join(sourceDir, 'server.cjs');
  const sourceCliEntry = path.join(sourceDir, 'cli.cjs');
  const sourcePdfJsDir = path.join(resourcesPath || '', 'pdfjs');
  if (!targetDir) return { prepared: false, entry: sourceEntry, reason: 'missing-target' };
  if (!await pathExistsAsync(sourceEntry)) {
    return { prepared: false, entry: sourceEntry, reason: 'missing-source' };
  }

  let current = false;
  try {
    const [sourceManifest, targetManifest] = await Promise.all([
      fs.promises.readFile(path.join(sourceDir, 'bundle-manifest.json'), 'utf8'),
      fs.promises.readFile(path.join(targetDir, 'bundle-manifest.json'), 'utf8'),
    ]);
    current = sourceManifest === targetManifest;
  } catch {
    current = false;
  }

  if (!current) {
    await fs.promises.rm(targetDir, { recursive: true, force: true });
    await fs.promises.mkdir(targetDir, { recursive: true });
    const entries = await fs.promises.readdir(sourceDir);
    for (const name of entries) {
      await fs.promises.cp(path.join(sourceDir, name), path.join(targetDir, name), { recursive: true });
    }
  } else if (await pathExistsAsync(sourceCliEntry) && !await pathExistsAsync(path.join(targetDir, 'cli.cjs'))) {
    await fs.promises.cp(sourceCliEntry, path.join(targetDir, 'cli.cjs'));
  }

  const targetPdfJsDir = path.join(targetDir, 'pdfjs');
  if (await pathExistsAsync(sourcePdfJsDir) && (!current || !await pathExistsAsync(targetPdfJsDir))) {
    await fs.promises.rm(targetPdfJsDir, { recursive: true, force: true });
    await fs.promises.cp(sourcePdfJsDir, targetPdfJsDir, { recursive: true });
  }

  if (!await pathExistsAsync(path.join(targetDir, 'server.cjs'))) {
    return { prepared: false, entry: sourceEntry, reason: 'entry-missing' };
  }

  const targetCliEntry = path.join(targetDir, 'cli.cjs');
  return {
    prepared: true,
    entry: path.join(targetDir, 'server.cjs'),
    cliEntry: await pathExistsAsync(targetCliEntry) ? targetCliEntry : null,
    pdfjsDir: await pathExistsAsync(targetPdfJsDir) ? targetPdfJsDir : null,
  };
}

function schedulePostShowMcpRuntimeRefresh() {
  if (mcpRuntimeRefreshScheduled || !desktopMarkerDataDir) return;
  if (
    !shouldPrepareMcpRuntime({
      env: process.env,
      isPackaged: app.isPackaged,
      dataDir: desktopMarkerDataDir,
    })
  ) {
    return;
  }
  mcpRuntimeRefreshScheduled = true;
  const runtimeTargetDir = path.join(desktopMarkerDataDir, 'mcp-runtime');
  const timer = setTimeout(() => {
    void prepareMcpRuntimeDirectoryAsync({
      resourcesPath: process.resourcesPath,
      targetDir: runtimeTargetDir,
    })
      .then((prepared) => {
        if (!prepared.prepared) {
          console.warn(
            `[paperquay] Startup AppImage MCP runtime refresh skipped (${prepared.reason || 'unknown'}).`,
          );
        }
      })
      .catch((error) => {
        console.warn('[paperquay] Startup AppImage MCP runtime refresh failed.', error);
      });
  }, 0);
  timer.unref?.();
}

async function applyStartupRestore(backupImport, appPaths) {
  const root = appPaths.userDataDir || path.dirname(appPaths.dataDir);
  let progress;
  try {
    if (fs.existsSync(path.join(root, 'PaperQuay-restore', 'pending.json'))) {
      restoringAtStartup = true;
      progress = new BrowserWindow({
        width: 410, height: 150, resizable: false, autoHideMenuBar: true, closable: false,
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
      });
      const html = '<meta charset="utf-8"><title>PaperQuay</title><body style="font:16px system-ui;text-align:center;padding:18px">正在恢复备份，请稍候…<p><progress></progress>';
      void progress.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)).catch(console.warn);
    }
    return await backupImport.applyPendingBackupRestore(appPaths, { app, dialog });
  } finally {
    if (progress && !progress.isDestroyed()) progress.destroy();
  }
}
let restoreResumeLockFile = null;
let singleInstanceLockAcquired = false;
let mainWindowContentsId = null;

function processIsAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return null;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === 'ESRCH') return false;
    if (error?.code === 'EPERM') return true;
    return null;
  }
}

function acquireRestoreResumeLock() {
  const lockFile = path.join(app.getPath('userData'), 'PaperQuay-restore-resume.lock');
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const descriptor = fs.openSync(lockFile, 'wx', 0o600);
      try {
        fs.writeFileSync(descriptor, JSON.stringify({ pid: process.pid, startedAt: Date.now() }), 'utf8');
        fs.fsyncSync(descriptor);
      } finally {
        fs.closeSync(descriptor);
      }
      return lockFile;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      let owner = null;
      let modifiedAt = 0;
      try {
        owner = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
        modifiedAt = fs.statSync(lockFile).mtimeMs;
      } catch {}
      const alive = processIsAlive(Number(owner?.pid));
      if (alive === true || (alive === null && Date.now() - modifiedAt < 24 * 60 * 60 * 1000)) {
        throw new Error('Another restore-resume process is active');
      }
      fs.rmSync(lockFile, { force: true });
    }
  }
  throw new Error('Could not acquire restore-resume lock');
}

function releaseRestoreResumeLock() {
  if (!restoreResumeLockFile) return;
  try {
    const owner = JSON.parse(fs.readFileSync(restoreResumeLockFile, 'utf8'));
    if (Number(owner?.pid) === process.pid) fs.rmSync(restoreResumeLockFile, { force: true });
  } catch {}
  restoreResumeLockFile = null;
}

async function waitForSingleInstanceLock() {
  if (singleInstanceLockAcquired) return true;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    if (app.requestSingleInstanceLock()) {
      singleInstanceLockAcquired = true;
      return true;
    }
  }
  return false;
}

let abortStartup = false;
singleInstanceLockAcquired = app.requestSingleInstanceLock();
if (isRestoreResume) {
  try {
    restoreResumeLockFile = acquireRestoreResumeLock();
  } catch (error) {
    abortStartup = true;
    dialog.showErrorBox('PaperQuay restore failed', String(error?.message || 'Restore is already running.'));
    app.quit();
  }
} else if (!singleInstanceLockAcquired) {
  abortStartup = true;
  app.quit();
}

registerLocalPdfProtocolScheme();

function getBackend() {
  if (!backend) {
    backend = createBackend({
      app,
      shutdownBackend: shutdownForRestart,
    });
  }

  return backend;
}

/** 启动/渲染失败时的统一清理：关闭后端、移除运行标记、释放恢复锁。 */
function cleanupApplicationResources() {
  try {
    backend?.close();
  } catch (error) {
    console.warn('[paperquay] Backend close failed during failure cleanup.', error);
  }
  backend = null;

  if (desktopMarkerDataDir) {
    try {
      removeDesktopRunMarker(desktopMarkerDataDir);
    } catch (error) {
      console.warn('[paperquay] Failed to remove the desktop run marker.', error);
    }
    desktopMarkerDataDir = null;
  }

  releaseRestoreResumeLock();
}

const handleFatalStartupError = createStartupFailureHandler({
  dialog,
  app,
  cleanup: cleanupApplicationResources,
});

function getAppIconPath() {
  const iconFileName = process.platform === 'win32' ? 'icon.ico' : 'icon.png';
  const iconRoot = app.isPackaged ? 'dist' : 'public';

  return path.join(__dirname, '..', iconRoot, iconFileName);
}

function shouldIgnoreRendererConsoleMessage(level, message) {
  return (
    level === 'info' &&
    /^Warning: (Bad value, for custom key|TT: undefined function)/.test(message)
  );
}

const assertTrustedIpcSender = createIpcSenderGuard({
  isDev,
  devServerUrl: process.env.VITE_DEV_SERVER_URL,
  appDir: __dirname,
});

/**
 * preload 在文档提交前执行 restore-sync，此时 senderFrame.url 可能还是空；
 * 对这类启动期同步 IPC 只校验 WebContents 确实属于应用主窗口。
 */
function assertTrustedIpcWebContents(event) {
  if (!mainWindowContentsId || event?.sender?.id !== mainWindowContentsId) {
    throw new Error('Blocked IPC from an untrusted window.');
  }
}

function createWindow() {
  const restoredState = loadWindowState(desktopMarkerDataDir);
  let lastNormalBounds = Number.isFinite(restoredState.x) && Number.isFinite(restoredState.y)
    ? { x: restoredState.x, y: restoredState.y, width: restoredState.width, height: restoredState.height }
    : { width: restoredState.width, height: restoredState.height };

  const mainWindow = new BrowserWindow({
    width: restoredState.width,
    height: restoredState.height,
    ...(Number.isFinite(restoredState.x) && Number.isFinite(restoredState.y)
      ? { x: restoredState.x, y: restoredState.y }
      : {}),
    minWidth: 960,
    minHeight: MIN_WINDOW_HEIGHT,
    title: 'PaperQuay',
    frame: false,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden',
    icon: getAppIconPath(),
    backgroundColor: '#f8f9fb',
    show: false,
    webPreferences: {
      // sandbox preload 不能 require 本地模块；dev/build 先把 preload 及其
      // 依赖打成 preload.bundle.cjs（scripts/bundle-preload.cjs）。
      preload: path.join(__dirname, 'preload.bundle.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  if (typeof mainWindow.on === 'function') {
    const schedulePersistWindowState = () => {
      if (!desktopMarkerDataDir || mainWindow.isDestroyed?.()) return;
      const payload = buildWindowStatePayload(mainWindow, lastNormalBounds);
      if (!payload) return;
      if (!payload.isMaximized) {
        lastNormalBounds = {
          ...(Number.isFinite(payload.x) && Number.isFinite(payload.y) ? { x: payload.x, y: payload.y } : {}),
          width: payload.width,
          height: payload.height,
        };
      }
      if (windowStateSaveTimer) clearTimeout(windowStateSaveTimer);
      const targetDataDir = desktopMarkerDataDir;
      windowStateSaveTimer = setTimeout(() => {
        windowStateSaveTimer = null;
        void writeWindowStateAsync(targetDataDir, payload);
      }, WINDOW_STATE_DEBOUNCE_MS);
      windowStateSaveTimer.unref?.();
    };

    mainWindow.on('resize', schedulePersistWindowState);
    mainWindow.on('move', schedulePersistWindowState);
    mainWindow.on('maximize', schedulePersistWindowState);
    mainWindow.on('unmaximize', schedulePersistWindowState);
    mainWindow.on('close', () => {
      if (windowStateSaveTimer) {
        clearTimeout(windowStateSaveTimer);
        windowStateSaveTimer = null;
      }
      if (!desktopMarkerDataDir) return;
      const payload = buildWindowStatePayload(mainWindow, lastNormalBounds);
      if (payload) writeWindowStateSync(desktopMarkerDataDir, payload);
    });
    mainWindow.on('closed', () => {
      if (windowStateSaveTimer) {
        clearTimeout(windowStateSaveTimer);
        windowStateSaveTimer = null;
      }
    });
  }

  mainWindow.once('ready-to-show', () => {
    perfMark('window:ready-to-show');
    perfMeasure('startup:window-visible', 'app:ready');
    if (restoredState.isMaximized && typeof mainWindow.maximize === 'function') {
      mainWindow.maximize();
    }
    mainWindow.show();
    // Linux AppImage 升级后在首帧显示后再异步刷新 <dataDir>/mcp-runtime，避免阻塞主线程启动。
    schedulePostShowMcpRuntimeRefresh();
  });

  mainWindowContentsId = mainWindow.webContents.id;

  if (isDev) {
    mainWindow.webContents.on('console-message', (event) => {
      const message = String(event.message ?? '');

      if (shouldIgnoreRendererConsoleMessage(event.level, message)) {
        return;
      }

      const source = event.sourceId ? `${event.sourceId}:${event.lineNumber}` : `line ${event.lineNumber ?? '?'}`;
      console.log(`[renderer:${event.level ?? 'info'}] ${message} (${source})`);
    });
  }

  const failureController = createRendererFailureController({
    log: console.error,
    showErrorBox: (title, content) => dialog.showErrorBox(title, content),
    showRecoveryDialog: async (details) => {
      const detail = `Reason: ${details?.reason || 'unknown'}${details?.exitCode != null ? ` (exit code ${details.exitCode})` : ''}`;
      /** @type {import('electron').MessageBoxOptions} */
      const options = {
        type: 'error',
        title: 'PaperQuay window stopped',
        message: 'The PaperQuay window stopped unexpectedly.',
        detail,
        buttons: ['Reload window', 'Quit PaperQuay'],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      };
      const result = mainWindow.isDestroyed()
        ? await dialog.showMessageBox(options)
        : await dialog.showMessageBox(mainWindow, options);

      return result.response === 0 ? 'reload' : 'quit';
    },
    cleanup: cleanupApplicationResources,
    exit: (code) => app.exit(code),
    reload: () => {
      if (!mainWindow.isDestroyed()) mainWindow.reload();
    },
  });

  // 生产版同样要可见：渲染器崩溃或入口加载失败时不能只留一个隐藏窗口。
  mainWindow.webContents.on('render-process-gone', (event, details) => {
    if (quitInProgress || quitFinished) return;
    void failureController.handleRenderProcessGone(event, details);
  });

  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedUrl, isMainFrame) => {
    if (quitInProgress || quitFinished) return;
    failureController.handleDidFailLoad(event, errorCode, errorDescription, validatedUrl, isMainFrame);
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }

    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    // 生产版只允许 dist/index.html 自身文档；任意 file:// 页面会带着 preload
    // 暴露的 clipboard/listen 等能力在主窗口运行，等同 UI 劫持。
    const trustedOptions = {
      isDev,
      devServerUrl: process.env.VITE_DEV_SERVER_URL,
      appDir: __dirname,
    };

    if (isTrustedRendererNavigation(url, trustedOptions)) {
      return;
    }

    event.preventDefault();

    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
  });

  loadRendererEntry(mainWindow.webContents, {
    isDev,
    devServerUrl: process.env.VITE_DEV_SERVER_URL,
    entryFile: path.join(__dirname, '..', 'dist', 'index.html'),
  }).catch((error) => {
    if (quitInProgress || quitFinished) return;
    failureController.handleLoadRejection(error);
  });
}

/**
 * sandbox:true 的 preload 无法 require clipboard；剪贴板读写统一由主进程执行。
 * 文本只接受字符串并限制长度，避免渲染层把超大字符串塞进主进程或系统剪贴板。
 */
function readClipboardText() {
  try {
    const text = clipboard.readText();
    return typeof text === 'string' ? text.slice(0, MAX_CLIPBOARD_TEXT_LENGTH) : '';
  } catch {
    return '';
  }
}

function writeClipboardText(args) {
  const text = args?.text;
  if (typeof text !== 'string') {
    throw new Error('IPC_INVALID_ARGS: clipboard_write_text: args.text: expected string');
  }
  validateIpcArgs('clipboard_write_text', args);
  clipboard.writeText(text.slice(0, MAX_CLIPBOARD_TEXT_LENGTH));
  return { ok: true };
}

function runMainProcessRendererCommand(command, args) {
  if (command === 'clipboard_read_text') {
    validateIpcArgs(command, args);
    return readClipboardText();
  }
  if (command === 'clipboard_write_text') return writeClipboardText(args);
  throw new Error(`Unsupported main-process command: ${String(command)}`);
}

ipcMain.handle('paperquay:invoke', async (event, command, args) => {
  assertTrustedIpcWebContents(event);
  assertTrustedIpcSender(event);

  if (!isRendererCommandAllowed(command)) {
    throw new Error(`Unsupported Electron command: ${String(command)}`);
  }

  if (MAIN_PROCESS_RENDERER_COMMANDS.has(command)) {
    return runMainProcessRendererCommand(command, args ?? {});
  }

  return getBackend().invoke(command, args ?? {}, event);
});

// preload 需要同步取值时使用（当前只有剪贴板读取）。通道只放行白名单里的
// 同步子集，其余命令即使已登记也返回 null，避免把异步后端命令搬到阻塞通道上。
ipcMain.on('paperquay:invoke-sync', (event, command, args) => {
  try {
    assertTrustedIpcWebContents(event);
    assertTrustedIpcSender(event);
    if (!isRendererCommandAllowed(command) || !SYNCHRONOUS_RENDERER_COMMANDS.has(command)) {
      event.returnValue = null;
      return;
    }
    event.returnValue = runMainProcessRendererCommand(command, args ?? {});
  } catch {
    event.returnValue = null;
  }
});

ipcMain.handle('paperquay:window-control', (event, action) => {
  assertTrustedIpcWebContents(event);
  assertTrustedIpcSender(event);
  const targetWindow = BrowserWindow.fromWebContents(event.sender);

  if (!targetWindow) {
    return;
  }

  if (action === 'minimize') {
    targetWindow.minimize();
    return;
  }

  if (action === 'toggleMaximize') {
    if (targetWindow.isMaximized()) {
      targetWindow.unmaximize();
    } else {
      targetWindow.maximize();
    }
    return;
  }

  if (action === 'close') {
    targetWindow.close();
  }
});

ipcMain.on('paperquay:renderer-restore-sync', (event) => {
  try {
    assertTrustedIpcWebContents(event);
    event.returnValue = rendererRestorePayload;
  } catch {
    event.returnValue = null;
  }
});

ipcMain.on('paperquay:renderer-restore-ack', (event, payload) => {
  try {
    assertTrustedIpcWebContents(event);
  } catch {
    return;
  }
  if (!rendererRestorePayload || payload?.restoreId !== rendererRestorePayload.restoreId) return;
  try {
    Promise.resolve(require('./backend/backupImport.cjs').handleRendererRestoreAck(
      createAppPaths(app),
      payload,
    )).then((result) => {
      if (result?.ok !== false) rendererRestorePayload = null;
    }).catch((error) => {
      console.error('[paperquay] Failed to persist renderer restore acknowledgement.', error);
    });
  } catch (error) {
    console.error('[paperquay] Failed to persist renderer restore acknowledgement.', error);
  }
});

// 仅供 preload 在真实文件拖放后登记读权限；不通过 contextBridge 暴露。
ipcMain.on('paperquay:approve-read-paths', (event, paths) => {
  try {
    assertTrustedIpcWebContents(event);
    assertTrustedIpcSender(event);
  } catch {
    return;
  }
  if (!Array.isArray(paths)) return;
  const validPaths = paths
    .slice(0, 100)
    .filter((candidate) => typeof candidate === 'string' && candidate.trim());
  if (validPaths.length === 0) return;
  const backendInstance = getBackend();
  if (typeof backendInstance.approveReadPaths === 'function') {
    try {
      backendInstance.approveReadPaths(validPaths);
    } catch {}
  } else if (typeof backendInstance.pathPolicy?.approveReadPaths === 'function') {
    try {
      backendInstance.pathPolicy.approveReadPaths(validPaths);
    } catch {}
  } else {
    for (const candidate of validPaths) {
      try {
        backendInstance.approveReadPath(candidate);
      } catch {}
    }
  }
});

app.on('second-instance', () => {
  const [window] = BrowserWindow.getAllWindows();
  if (window) {
    if (window.isMinimized()) window.restore();
    window.focus();
  }
});

app.whenReady().then(async () => {
  if (abortStartup) {
    return;
  }
  perfMark('app:ready');

  if (process.platform === 'win32') {
    app.setAppUserModelId('dev.paperquay.app');
  }

  // CSP 同时以 index.html meta 与主文档响应头下发：file:// 文档不会被
  // webRequest 拦截，meta 是生产版的实际执行路径。权限请求默认拒绝，
  // 只放行主窗口的剪贴板读写。
  installContentSecurityPolicy(session.defaultSession, {
    isDev,
    devServerUrl: process.env.VITE_DEV_SERVER_URL,
  });
  installPermissionHandlers(session.defaultSession, {
    isTrustedWebContents: (webContents) =>
      Boolean(mainWindowContentsId) && webContents?.id === mainWindowContentsId,
  });

  if (isRestoreResume && !await waitForSingleInstanceLock()) {
    dialog.showErrorBox('PaperQuay restore could not start', 'The previous instance is still closing. pending.json was kept; launch PaperQuay again to resume recovery.');
    releaseRestoreResumeLock();
    app.exit(1);
    return;
  }
  if (!singleInstanceLockAcquired) {
    app.quit();
    return;
  }

  registerLocalPdfProtocol({
    isPdfPathAllowed(filePath) {
      try {
        return getBackend().pathPolicy.isPdfPathAllowed(filePath);
      } catch {
        return false;
      }
    },
  });
  try {
    const appPaths = createAppPaths(app);
    const backupImport = require('./backend/backupImport.cjs');
    const restoreResult = await applyStartupRestore(backupImport, appPaths);
    if (restoreResult?.error) {
      throw Object.assign(new Error('A pending backup restore record is invalid. Local data was not opened. Inspect PaperQuay-restore/pending.json.'), {
        code: restoreResult.error, pendingPreserved: true,
      });
    }
    // Only write the desktop run marker AFTER startup restore finishes (or confirms no restore is needed)
    // so an interrupted directory-swap resume never sees a freshly pre-created marker-only dataDir.
    desktopMarkerDataDir = restoreResult?.dataDir || appPaths.dataDir;
    writeDesktopRunMarker(desktopMarkerDataDir);
    try {
      await backupImport.repairRestoredBackupPaths(appPaths);
    } catch (error) {
      console.error('[paperquay] Failed to repair paths left by an earlier backup restore.', error);
    }
    await backupImport.cleanupOrphanBackupImports(appPaths);
    await require('./backend/backupExport.cjs').cleanupOrphanBackupStages(appPaths);
    if (restoreResult?.rendererRestorePayload) {
      rendererRestorePayload = restoreResult.rendererRestorePayload;
    } else if (typeof backupImport.getRendererRestorePayload === 'function') {
      rendererRestorePayload = backupImport.getRendererRestorePayload(appPaths);
    }

    getBackend();
  } catch (error) {
    console.error('[paperquay] Failed to apply pending backup restore or initialize stores.', error);
    if (error?.code === 'PENDING_CHECKSUM_INVALID' && !error.pendingPreserved) {
      showPendingRestoreError(dialog);
    } else if (!['RESTORE_APPLY_FAILED', 'STAGING_MISSING'].includes(error?.code)) {
      dialog.showErrorBox('PaperQuay startup failed', error.message || 'PaperQuay could not initialize its local data stores.');
    }
    cleanupApplicationResources();
    app.exit(1);
    return;
  }
  perfMark('backend:ready');
  perfMeasure('startup:backend-init', 'app:ready');

  if (desktopMarkerDataDir) {
    externalWriteWatcher = createExternalWriteWatcher({
      dataDir: desktopMarkerDataDir,
      onChange: (payload) => {
        try {
          backend?.handleExternalWrite?.(payload);
        } catch (error) {
          console.warn('[paperquay] Failed to invalidate backend caches on external write.', error);
        }
        for (const window of BrowserWindow.getAllWindows()) {
          if (window.isDestroyed()) continue;
          window.webContents.send('paperquay:event', 'paperquay://external-write', payload);
        }
      },
    });
  }

  createWindow();
  restoringAtStartup = false;
  perfMark('window:created');
  perfMeasure('startup:window-created', 'app:ready');

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
}).catch((error) => {
  // whenReady 链上的未预期异常（协议注册、窗口创建、入口加载等）必须可见地退出，
  // 否则会留下无窗口的后台进程或永不显示的隐藏窗口。
  handleFatalStartupError(error);
});

app.on('window-all-closed', () => {
  if (restoringAtStartup) return;
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

let quitInProgress = false;
let quitFinished = false;
/** @type {Promise<any> | null} */
let shutdownForRestartPromise = null;

async function shutdownForRestart({ timeoutMs = 5000 } = {}) {
  if (quitFinished) {
    return { drained: true, alreadyClosed: true };
  }
  if (shutdownForRestartPromise) {
    return shutdownForRestartPromise;
  }
  quitInProgress = true;
  externalWriteWatcher?.close();
  externalWriteWatcher = null;

  shutdownForRestartPromise = (async () => {
    let summary = {
      drained: true,
      timedOut: false,
      pending: 0,
      ragStoreClosed: true,
      ragStoreCloseTimedOut: false,
    };
    try {
      if (backend && typeof backend.shutdown === 'function') {
        summary = await backend.shutdown({ timeoutMs });
      } else if (backend && typeof backend.close === 'function') {
        await backend.close();
      }
    } catch (error) {
      console.warn('[paperquay] Graceful backend shutdown before restart failed.', error);
    } finally {
      try {
        await backend?.close?.();
      } catch {}
    }

    if (desktopMarkerDataDir) {
      try {
        removeDesktopRunMarker(desktopMarkerDataDir);
      } catch (error) {
        console.warn('[paperquay] Failed to remove the desktop run marker before restart.', error);
      }
      desktopMarkerDataDir = null;
    }
    releaseRestoreResumeLock();
    quitFinished = true;
    return summary;
  })();

  return shutdownForRestartPromise;
}

app.on('before-quit', (event) => {
  if (quitFinished) return;
  // Delay the quit until the queued note index work drains (bounded below).
  event.preventDefault();
  if (quitInProgress) return;
  quitInProgress = true;

  // Keep the advisory run state through store shutdown so MCP writes cannot
  // enter while the note index queue is still draining or stores are closing.
  if (windowStateSaveTimer) {
    clearTimeout(windowStateSaveTimer);
    windowStateSaveTimer = null;
  }
  externalWriteWatcher?.close();
  externalWriteWatcher = null;

  const finish = (forced = false) => {
    if (quitFinished) return;
    quitFinished = true;
    clearTimeout(forceExitTimer);
    try {
      backend?.close?.();
    } catch (error) {
      console.warn('[paperquay] Backend close failed during quit.', error);
    }
    if (forced) {
      try {
        backend?.closeDatabasesSync?.();
      } catch (error) {
        console.warn('[paperquay] Synchronous backend database close failed during force quit.', error);
      }
    }
    if (desktopMarkerDataDir) {
      removeDesktopRunMarker(desktopMarkerDataDir);
      desktopMarkerDataDir = null;
    }
    releaseRestoreResumeLock();
    app.exit(0);
  };

  // 兜底：后端资源（如 RAG worker 线程卡在同步 SQLite 调用里）关闭耗时过长、
  // 或笔记索引队列迟迟不排空时，3 秒后强制退出，避免留下无窗口的驻留进程，
  // 导致覆盖安装被误判为"正在运行"。强退前同步关闭 SQLite WAL 句柄。
  const forceExitTimer = setTimeout(() => finish(true), 3000);
  forceExitTimer.unref?.();

  if (backend && typeof backend.shutdown === 'function') {
    Promise.resolve(backend.shutdown({ timeoutMs: 2500 }))
      .then((result) => {
        if (result?.timedOut) {
          console.warn('[paperquay] Note index queue did not drain before quit.', result);
        }
        if (result?.ragStoreCloseTimedOut) {
          console.warn('[paperquay] RAG store/worker did not close before quit.', result);
        }
      })
      .catch((error) => {
        console.warn('[paperquay] Graceful backend shutdown failed.', error);
      })
      .finally(() => finish(false));
  } else {
    finish(false);
  }
});
