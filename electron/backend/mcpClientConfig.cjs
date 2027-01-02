const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile, execFileSync, spawn } = require('node:child_process');
const {
  buildPromaDescription,
  computeToolNamesHash,
  detectExternalMcpClients,
  detectLocalSkillTargets,
  discoverExternalClientConfigPaths,
  inspectCliEnvironment,
  inspectMcpBundleManifest,
  inspectSkillsSyncStatus,
  normalizeComparablePath,
  previewMcpClientSyncAtomic,
  resolveBundledSkillsSourceDir,
  syncMcpClientConfigsAtomic,
  syncSkillsTargetsAtomic,
} = require('../shared/mcpClientDiagnostics.cjs');
const {
  addInstallDirToUserPath,
  fixCliEnvironment,
  getUserPathStatus,
  normalizeWindowsPathEntry,
  removeInstallDirFromUserPath,
  splitPathEntries,
} = require('../cli/setupShim.cjs');
const { DatabaseSync } = require('./nodeSqlite.cjs');
const { loadSqliteVec } = require('../shared/sqliteVec.cjs');

/** @returns {string} */
function readAppPackageVersion() {
  try {
    const pkg = require('../../package.json');
    return typeof pkg?.version === 'string' ? pkg.version : '';
  } catch {
    return '';
  }
}

/**
 * Single source of truth for resolving the current PaperQuay app version across
 * `mcp_get_client_config`, `resolveMcpClientSyncPlan`, `syncBundledSkills`, and
 * `updateCliPathRegistration`.
 * Priority: explicit `version` > `app.getVersion()` > `bundle-manifest.json` > `package.json`.
 *
 * @param {{
 *   version?: string;
 *   app?: { getVersion?: () => string };
 *   bundleManifestPath?: string;
 *   packageJsonPath?: string;
 * }} [options]
 * @returns {string}
 */
function resolveCurrentAppVersion(options = {}) {
  if (typeof options?.version === 'string' && options.version.trim()) {
    return options.version.trim();
  }
  if (typeof options?.app?.getVersion === 'function') {
    const fromApp = String(options.app.getVersion() || '').trim();
    if (fromApp) return fromApp;
  }
  if (typeof options?.bundleManifestPath === 'string' && options.bundleManifestPath.trim()) {
    try {
      const manifest = JSON.parse(fs.readFileSync(options.bundleManifestPath.trim(), 'utf8'));
      if (typeof manifest?.version === 'string' && manifest.version.trim()) {
        return manifest.version.trim();
      }
    } catch {
      // Fall through to package.json.
    }
  }
  if (typeof options?.packageJsonPath === 'string' && options.packageJsonPath.trim()) {
    try {
      const pkg = JSON.parse(fs.readFileSync(options.packageJsonPath.trim(), 'utf8'));
      if (typeof pkg?.version === 'string' && pkg.version.trim()) {
        return pkg.version.trim();
      }
    } catch {
      // Fall through to bundled package.json.
    }
  }
  return readAppPackageVersion();
}

/** @returns {string[]} */
function readRegisteredToolNames() {
  try {
    const { TOOLS } = require('../mcp/mcpTools.cjs');
    if (Array.isArray(TOOLS)) {
      return TOOLS.map((tool) => String(tool?.name || '')).filter(Boolean);
    }
  } catch {
    // Fallback if mcpTools is unavailable in a minimal test harness.
  }
  return [];
}

// node:sqlite 需要 Node.js 22.13+（22.5 起有实验实现，但 22.13 才稳定可用）；
// 测试与构建要求 22.18+（package.json engines）。这里按最低可运行版本判定，
// 过低时由 MCP 启动检查给出明确错误，而不是运行期抛 "No such module"。
const MIN_NODE = [22, 13, 0];
const DEFAULT_NODE_PROBE_CACHE_TTL_MS = 60_000;
const DEFAULT_NODE_PROBE_TIMEOUT_MS = 1500;

/** @typedef {{ path: string, version: string }} SystemNodeBinary */
/** @typedef {{ systemNodePath: SystemNodeBinary | null, systemNodeVersion: string | null }} SystemNodeProbeResult */

/** @type {{ value: SystemNodeProbeResult, expiresAt: number } | null} */
let cachedSystemNodeProbe = null;
/** @type {Promise<SystemNodeProbeResult> | null} */
let pendingSystemNodeProbe = null;

function clearSystemNodeProbeCache() {
  cachedSystemNodeProbe = null;
  pendingSystemNodeProbe = null;
}

/** @param {() => number} [nowFn] */
function getFreshCachedSystemNodeProbe(nowFn = Date.now) {
  if (!cachedSystemNodeProbe) return null;
  if (nowFn() >= cachedSystemNodeProbe.expiresAt) {
    cachedSystemNodeProbe = null;
    return null;
  }
  return cachedSystemNodeProbe.value;
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {{ timeout?: number, windowsHide?: boolean }} [options]
 * @param {typeof execFile} [execFileFn]
 * @returns {Promise<string>}
 */
function execFileTextAsync(command, args, options = {}, execFileFn = execFile) {
  return new Promise((resolve, reject) => {
    execFileFn(
      command,
      args,
      {
        encoding: 'utf8',
        timeout: DEFAULT_NODE_PROBE_TIMEOUT_MS,
        windowsHide: true,
        ...options,
      },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(String(stdout ?? ''));
      },
    );
  });
}

/**
 * @param {{
 *   fs?: { existsSync?: (target: string) => boolean },
 *   fsp?: { access?: (target: string) => Promise<void> },
 *   execFile?: typeof execFile,
 *   process?: NodeJS.Process,
 *   platform?: NodeJS.Platform,
 *   timeoutMs?: number,
 * }} [deps]
 * @returns {Promise<SystemNodeBinary | null>}
 */
async function probeSystemNodePathAsync(deps = {}) {
  const fileSystem = deps.fs;
  const fspApi = deps.fsp || fsp;
  const runAsync = deps.execFile || execFile;
  const runtime = deps.process || process;
  const platform = deps.platform || runtime.platform;
  const timeout = Number.isFinite(deps.timeoutMs) && Number(deps.timeoutMs) > 0
    ? Number(deps.timeoutMs)
    : DEFAULT_NODE_PROBE_TIMEOUT_MS;
  /** @type {string[]} */
  const candidates = [];

  if (!runtime.versions?.electron && runtime.execPath) {
    candidates.push(runtime.execPath);
  } else {
    try {
      const output = await execFileTextAsync(
        platform === 'win32' ? 'where' : 'which',
        ['node'],
        { timeout },
        runAsync,
      );
      candidates.push(...output.split(/\r?\n/).map((item) => item.trim()).filter(Boolean));
    } catch {
      return null;
    }
  }

  for (const candidate of candidates) {
    try {
      const absolutePath = path.resolve(candidate);
      if (!path.isAbsolute(absolutePath)) continue;
      const exists = typeof fileSystem?.existsSync === 'function'
        ? fileSystem.existsSync(absolutePath)
        : await (typeof fspApi.access === 'function'
          ? fspApi.access(absolutePath).then(() => true, () => false)
          : Promise.resolve(fs.existsSync(absolutePath)));
      if (!exists) continue;
      const version = (await execFileTextAsync(absolutePath, ['--version'], { timeout }, runAsync)).trim();
      if (/^v\d+\.\d+\.\d+/.test(version) && nodeSatisfiesSqlite(version)) {
        return { path: absolutePath, version };
      }
    } catch {
      // Continue to another candidate if PATH contains an unusable Node binary.
    }
  }
  return null;
}

/**
 * @param {{ execFile?: typeof execFile, timeoutMs?: number }} [deps]
 * @returns {Promise<string | null>}
 */
async function probeSystemNodeVersionAsync(deps = {}) {
  const runAsync = deps.execFile || execFile;
  const timeout = Number.isFinite(deps.timeoutMs) && Number(deps.timeoutMs) > 0
    ? Number(deps.timeoutMs)
    : 2000;
  try {
    const output = (await execFileTextAsync('node', ['-p', 'process.versions.node'], { timeout }, runAsync)).trim();
    return output || null;
  } catch {
    return null;
  }
}

/**
 * @param {{
 *   fs?: { existsSync?: (target: string) => boolean },
 *   fsp?: { access?: (target: string) => Promise<void> },
 *   execFile?: typeof execFile,
 *   process?: NodeJS.Process,
 *   platform?: NodeJS.Platform,
 *   timeoutMs?: number,
 *   ttlMs?: number,
 *   now?: () => number,
 *   forceRefresh?: boolean,
 * }} [deps]
 * @returns {Promise<SystemNodeProbeResult>}
 */
async function probeSystemNodeCachedAsync(deps = {}) {
  const nowFn = typeof deps.now === 'function' ? deps.now : Date.now;
  const ttlMs = Number.isFinite(deps.ttlMs) && Number(deps.ttlMs) >= 0
    ? Number(deps.ttlMs)
    : DEFAULT_NODE_PROBE_CACHE_TTL_MS;

  if (!deps.forceRefresh) {
    const cached = getFreshCachedSystemNodeProbe(nowFn);
    if (cached) return cached;
    if (pendingSystemNodeProbe) return pendingSystemNodeProbe;
  }

  const probePromise = (async () => {
    const systemNodePath = await probeSystemNodePathAsync(deps);
    const systemNodeVersion = systemNodePath?.version || await probeSystemNodeVersionAsync(deps);
    /** @type {SystemNodeProbeResult} */
    const result = { systemNodePath, systemNodeVersion };
    if (ttlMs > 0) {
      cachedSystemNodeProbe = {
        value: result,
        expiresAt: nowFn() + ttlMs,
      };
    }
    return result;
  })();

  pendingSystemNodeProbe = probePromise;
  try {
    return await probePromise;
  } finally {
    if (pendingSystemNodeProbe === probePromise) {
      pendingSystemNodeProbe = null;
    }
  }
}

/** @param {{ fs?: typeof fs, execFileSync?: typeof execFileSync, process?: NodeJS.Process, platform?: NodeJS.Platform }} [deps] */
function probeSystemNodePath(deps = {}) {
  const fileSystem = deps.fs || fs;
  const run = deps.execFileSync || execFileSync;
  const runtime = deps.process || process;
  const platform = deps.platform || runtime.platform;
  const candidates = [];
  if (!runtime.versions?.electron && runtime.execPath) {
    candidates.push(runtime.execPath);
  } else {
    try {
      const output = run(platform === 'win32' ? 'where' : 'which', ['node'], {
        encoding: 'utf8', timeout: 1500, windowsHide: true,
      });
      candidates.push(...String(output).split(/\r?\n/).map((item) => item.trim()).filter(Boolean));
    } catch {
      return null;
    }
  }
  for (const candidate of candidates) {
    try {
      const absolutePath = path.resolve(candidate);
      if (!path.isAbsolute(absolutePath) || !fileSystem.existsSync(absolutePath)) continue;
      const version = String(run(absolutePath, ['--version'], {
        encoding: 'utf8', timeout: 1500, windowsHide: true,
      })).trim();
      if (/^v\d+\.\d+\.\d+/.test(version) && nodeSatisfiesSqlite(version)) {
        return { path: absolutePath, version };
      }
    } catch {
      // Continue to another candidate if PATH contains an unusable Node binary.
    }
  }
  return null;
}

function nodeVersionParts(version) {
  return String(version || '')
    .replace(/^v/, '')
    .split('.')
    .map((part) => Number.parseInt(part, 10))
    .map((part) => (Number.isFinite(part) ? part : 0));
}

function nodeSatisfiesSqlite(version) {
  const parts = nodeVersionParts(version);
  for (let index = 0; index < MIN_NODE.length; index += 1) {
    const actual = parts[index] ?? 0;
    if (actual > MIN_NODE[index]) return true;
    if (actual < MIN_NODE[index]) return false;
  }
  return true;
}

function probeSystemNode() {
  try {
    const output = execFileSync('node', ['-p', 'process.versions.node'], {
      encoding: 'utf8',
      timeout: 2000,
      windowsHide: true,
    }).trim();
    return output || null;
  } catch {
    return null;
  }
}

function resolveMcpLayout({ isPackaged, resourcesPath, appPath }) {
  const installedEntry = path.join(resourcesPath || '', 'paperquay-mcp', 'server.cjs');
  const sourceEntry = path.join(appPath || '', 'bin', 'paperquay-mcp.cjs');
  if (isPackaged) {
    return { mode: 'installed', entry: installedEntry };
  }
  if (fs.existsSync(installedEntry) && !fs.existsSync(sourceEntry)) {
    return { mode: 'installed', entry: installedEntry };
  }
  return { mode: 'development', entry: sourceEntry };
}

function quoteToml(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * D3-13：APPIMAGE 与 APPDIR 都是 AppImage 运行时的挂载信号。
 * APPIMAGE 指向稳定的单文件路径；APPDIR 只是 /tmp/.mount_* 临时挂载根。
 * @param {{ env?: Record<string, string | undefined> }} options
 */
function resolveMcpRuntimeMount({ env = {} } = {}) {
  const appImage = typeof env.APPIMAGE === 'string' ? env.APPIMAGE.trim() : '';
  const appDir = typeof env.APPDIR === 'string' ? env.APPDIR.trim() : '';
  if (appImage) return { mounted: true, source: 'APPIMAGE', appImage, appDir };
  if (appDir) return { mounted: true, source: 'APPDIR', appImage: '', appDir };
  return { mounted: false, source: null, appImage: '', appDir: '' };
}

/**
 * 只有打包后的 AppImage（任一挂载信号存在）且有数据目录时才准备稳定运行时目录。
 * @param {{ env?: Record<string, string | undefined>, isPackaged?: boolean, dataDir?: string }} options
 */
function shouldPrepareMcpRuntime({ env = {}, isPackaged = false, dataDir = '' } = {}) {
  return Boolean(isPackaged && dataDir && resolveMcpRuntimeMount({ env }).mounted);
}

/**
 * command 优先使用 APPIMAGE 的稳定路径；只有 APPDIR 时用 APPDIR + 当前可执行文件名；
 * 两者都没有则保持 execPath。
 * @param {{ execPath: string, env?: Record<string, string | undefined> }} options
 */
function resolveInstalledCommand({ execPath, env = {} }) {
  const mount = resolveMcpRuntimeMount({ env });
  if (mount.source === 'APPIMAGE') return mount.appImage;
  if (mount.source === 'APPDIR' && execPath) return path.join(mount.appDir, path.basename(execPath));
  return execPath;
}

/**
 * AppImage 的 resources 目录同样位于 /tmp/.mount_*。把 MCP bundle 复制到
 * 用户数据目录的固定位置，snippet 的 command 与 args 才能在重启后继续有效。
 * 同时复制存在的 `cli.cjs` 与 `resources/pdfjs`（到 `<targetDir>/pdfjs`）。
 * 通过 bundle-manifest.json 判断是否需要重新复制。
 * 失败时返回可诊断的 reason（missing-target / missing-source / entry-missing），
 * 调用方据此告警并明确回退到挂载入口，而不是假装稳定。
 * @param {{ resourcesPath?: string, targetDir?: string }} options
 */
function prepareMcpRuntimeDirectory({ resourcesPath, targetDir }) {
  const sourceDir = path.join(resourcesPath || '', 'paperquay-mcp');
  const sourceEntry = path.join(sourceDir, 'server.cjs');
  const sourceCliEntry = path.join(sourceDir, 'cli.cjs');
  const sourcePdfJsDir = path.join(resourcesPath || '', 'pdfjs');
  if (!targetDir) return { prepared: false, entry: sourceEntry, reason: 'missing-target' };
  if (!fs.existsSync(sourceEntry)) return { prepared: false, entry: sourceEntry, reason: 'missing-source' };

  let current = false;
  try {
    current = fs.readFileSync(path.join(sourceDir, 'bundle-manifest.json'), 'utf8')
      === fs.readFileSync(path.join(targetDir, 'bundle-manifest.json'), 'utf8');
  } catch {
    current = false;
  }

  if (!current) {
    fs.rmSync(targetDir, { recursive: true, force: true });
    fs.mkdirSync(targetDir, { recursive: true });
    for (const name of fs.readdirSync(sourceDir)) {
      fs.cpSync(path.join(sourceDir, name), path.join(targetDir, name), { recursive: true });
    }
  } else if (fs.existsSync(sourceCliEntry) && !fs.existsSync(path.join(targetDir, 'cli.cjs'))) {
    // 保留已有 server.cjs，补齐新增的 cli.cjs。
    fs.cpSync(sourceCliEntry, path.join(targetDir, 'cli.cjs'));
  }

  // 同步 resources/pdfjs -> <targetDir>/pdfjs（供 AppImage 外置 MCP/CLI 提字与中文 CMap）。
  const targetPdfJsDir = path.join(targetDir, 'pdfjs');
  if (fs.existsSync(sourcePdfJsDir) && (!current || !fs.existsSync(targetPdfJsDir))) {
    fs.rmSync(targetPdfJsDir, { recursive: true, force: true });
    fs.cpSync(sourcePdfJsDir, targetPdfJsDir, { recursive: true });
  }

  // manifest 相同不代表文件完整（可能被清理或复制中断）；入口缺失时回退到挂载目录。
  if (!fs.existsSync(path.join(targetDir, 'server.cjs'))) {
    return { prepared: false, entry: sourceEntry, reason: 'entry-missing' };
  }

  const targetCliEntry = path.join(targetDir, 'cli.cjs');
  return {
    prepared: true,
    entry: path.join(targetDir, 'server.cjs'),
    cliEntry: fs.existsSync(targetCliEntry) ? targetCliEntry : null,
    pdfjsDir: fs.existsSync(targetPdfJsDir) ? targetPdfJsDir : null,
  };
}

function buildSnippets({ command, args, env }) {
  const withDataDir = args;
  const proma = {
    servers: {
      paperquay: {
        type: 'stdio',
        command,
        args: withDataDir,
        ...(Object.keys(env).length > 0 ? { env } : {}),
        enabled: true,
      },
    },
  };
  const claude = {
    mcpServers: {
      paperquay: {
        command,
        args: withDataDir,
        ...(Object.keys(env).length > 0 ? { env } : {}),
      },
    },
  };
  const envToml = Object.entries(env)
    .map(([key, value]) => `${key} = ${quoteToml(value)}`)
    .join('\n');
  const codex = [
    '[mcp_servers.paperquay]',
    `command = ${quoteToml(command)}`,
    'args = [',
    ...withDataDir.map((arg) => `  ${quoteToml(arg)},`),
    ']',
    envToml ? `env = { ${Object.entries(env).map(([key, value]) => `${key} = ${quoteToml(value)}`).join(', ')} }` : '',
  ].filter(Boolean).join('\n');

  return {
    proma: JSON.stringify(proma, null, 2),
    claude: JSON.stringify(claude, null, 2),
    codex,
  };
}

function buildMcpClientConfig({
  isPackaged = false,
  execPath = '',
  resourcesPath = '',
  appPath = '',
  dataDir = '',
  nodeVersion = process.versions.node,
  systemNodeVersion = undefined,
  env = process.env,
  installedEntry = '',
  runtimeReason = '',
  systemNodePath = undefined,
  platform = process.platform,
  mcpAllowParallelWrite = false,
} = {}) {
  const layout = resolveMcpLayout({ isPackaged, resourcesPath, appPath });
  const stableRuntime = Boolean(isPackaged && installedEntry);
  const resolvedLayout = stableRuntime
    ? { mode: 'installed', entry: installedEntry }
    : layout;
  const installed = resolvedLayout.mode === 'installed';
  const mount = resolveMcpRuntimeMount({ env });
  const appImageMode = Boolean(isPackaged && mount.mounted);
  const cachedProbe = !installed ? getFreshCachedSystemNodeProbe() : null;
  const detectedSystemNode = systemNodePath !== undefined
    ? systemNodePath
    : (installed
      ? null
      : (systemNodeVersion === undefined
        ? (cachedProbe ? cachedProbe.systemNodePath : probeSystemNodePath())
        : null));
  const command = installed
    ? resolveInstalledCommand({ execPath, env })
    : (detectedSystemNode?.path || 'node');
  const args = dataDir ? [resolvedLayout.entry, '--data-dir', dataDir] : [resolvedLayout.entry];
  /** @type {Record<string, string>} */
  const launchEnv = installed ? { ELECTRON_RUN_AS_NODE: '1' } : {};
  if (mcpAllowParallelWrite === true) {
    launchEnv.PAPERQUAY_MCP_ALLOW_PARALLEL = '1';
  }
  const probedSystemNode = detectedSystemNode?.version
    || (systemNodeVersion !== undefined
      ? systemNodeVersion
      : (installed
        ? null
        : (cachedProbe ? cachedProbe.systemNodeVersion : probeSystemNode())));
  const embeddedNodeOk = nodeSatisfiesSqlite(nodeVersion);
  const systemNodeOk = probedSystemNode ? nodeSatisfiesSqlite(probedSystemNode) : false;

  // D3-13：报告运行时入口的真实来源，避免调用方把挂载路径当成稳定入口。
  // mode 语义：stable=AppImage + 稳定入口；appdir=入口稳定但 command 仍在临时挂载；
  // mount=准备失败、明确回退挂载入口；installed=普通安装包，resources 入口本身稳定；
  // source=开发态源码入口。
  const mcpRuntime = { mode: 'stable', prepared: stableRuntime };
  if (stableRuntime) {
    if (mount.source === 'APPDIR') {
      mcpRuntime.mode = 'appdir';
      mcpRuntime.warning = 'APPDIR is a temporary AppImage mount, so command still points into the mount directory. Set APPIMAGE so the generated MCP config points at the stable AppImage file.';
    }
  } else if (isPackaged && mount.mounted) {
    mcpRuntime.mode = 'mount';
    mcpRuntime.reason = runtimeReason || 'runtime-not-prepared';
    mcpRuntime.warning = `stable MCP runtime was not prepared (${mcpRuntime.reason}); the config uses the temporary AppImage mount entry and will stop working after the AppImage is remounted.`;
  } else if (isPackaged) {
    // 普通安装包（deb/nsis 等）没有 AppImage 挂载，resources 入口本身稳定，无需准备目录。
    mcpRuntime.mode = 'installed';
    mcpRuntime.prepared = true;
  } else {
    mcpRuntime.mode = 'source';
  }

  let envFreeLauncher;
  let envFreeSnippets;
  if (appImageMode) {
    envFreeLauncher = { supported: false, reason: 'appimage', command: '', args: [], launcherPath: '', exists: false };
  } else if (!installed) {
    envFreeLauncher = {
      supported: true, mode: 'node-direct', command, args, launcherPath: resolvedLayout.entry, exists: true,
      ...(detectedSystemNode ? { systemNodePath: detectedSystemNode.path, systemNodeVersion: detectedSystemNode.version } : {}),
    };
    envFreeSnippets = buildSnippets({ command, args, env: {} });
  } else if (platform === 'win32') {
    const launcherPath = path.join(resourcesPath || '', 'paperquay-mcp', 'paperquay-mcp.cmd');
    const launcherCommand = 'cmd.exe';
    const launcherArgs = ['/d', '/c', launcherPath, ...(dataDir ? ['--data-dir', dataDir] : [])];
    envFreeLauncher = {
      supported: true, mode: 'cmd-wrapper', command: launcherCommand, args: launcherArgs, launcherPath,
      exists: fs.existsSync(launcherPath),
      ...(detectedSystemNode ? { systemNodePath: detectedSystemNode.path, systemNodeVersion: detectedSystemNode.version } : {}),
    };
    envFreeSnippets = buildSnippets({ command: launcherCommand, args: launcherArgs, env: {} });
  } else {
    const launcherPath = path.join(resourcesPath || '', 'paperquay-mcp', 'paperquay-mcp.sh');
    const launcherArgs = dataDir ? ['--data-dir', dataDir] : [];
    envFreeLauncher = {
      supported: true, mode: 'sh-wrapper', command: launcherPath, args: launcherArgs, launcherPath,
      exists: fs.existsSync(launcherPath),
      ...(detectedSystemNode ? { systemNodePath: detectedSystemNode.path, systemNodeVersion: detectedSystemNode.version } : {}),
    };
    envFreeSnippets = buildSnippets({ command: launcherPath, args: launcherArgs, env: {} });
  }

  return {
    mode: resolvedLayout.mode,
    entry: resolvedLayout.entry,
    entryExists: fs.existsSync(resolvedLayout.entry),
    command,
    args,
    env: launchEnv,
    mcpAllowParallelWrite: mcpAllowParallelWrite === true,
    /* AppImage 下 command 可能来自 APPIMAGE/APPDIR，和 process.execPath 不同。 */
    launchCommand: command,
    dataDir,
    mcpRuntime,
    nodeVersion,
    embeddedNodeSatisfiesSqlite: embeddedNodeOk,
    systemNodeVersion: probedSystemNode,
    systemNodeSatisfiesSqlite: systemNodeOk,
    launchHint: installed
      ? 'Installed launch uses the app Electron binary with ELECTRON_RUN_AS_NODE=1, so a separate Node.js install is not required.'
      : 'Development launch uses system Node. node:sqlite requires Node.js 22.13 or newer.',
    snippets: buildSnippets({ command, args, env: launchEnv }),
    envFreeLauncher,
    ...(envFreeSnippets ? { envFreeSnippets } : {}),
    ...(detectedSystemNode ? { systemNodePath: detectedSystemNode.path } : {}),
    devNodeHint: !installed && !detectedSystemNode ? 'System Node.js 22.13 or newer was not detected.' : undefined,
    nodeResolution: !installed ? (detectedSystemNode ? 'absolute-system-node' : 'path-node-fallback') : undefined,
  };
}

/**
 * Resolve shared MCP client sync plan used identically by both
 * `previewMcpClientSync` and `syncMcpClientConfigs`.
 * Strictly distinguishes `targets === undefined` (auto-detect configured clients)
 * from explicit empty array `targets: []` (ZERO writes).
 *
 * @param {{
 *   targets?: Array<string | {
 *     id?: string;
 *     configPath: string;
 *     label?: string;
 *     format?: 'proma-json' | 'mcpServers-json' | 'codex-toml';
 *     disallowEnv?: boolean;
 *     dropEnvBlock?: boolean;
 *     supportsEnv?: boolean;
 *   }>;
 *   launchMode?: 'standard' | 'env-free';
 *   allowParallelWrite?: boolean;
 *   dropEnvBlock?: boolean;
 *   isPackaged?: boolean;
 *   execPath?: string;
 *   resourcesPath?: string;
 *   appPath?: string;
 *   dataDir?: string;
 *   env?: Record<string, string | undefined>;
 *   platform?: NodeJS.Platform;
 *   homeDir?: string;
 *   installedEntry?: string;
 *   allowedRoots?: readonly string[];
 *   enforceAuthorizedTargets?: boolean;
 *   backupRootDir?: string;
 *   maxBackupsPerTarget?: number;
 *   app?: { getVersion?: () => string };
 *   version?: string;
 *   createMissing?: boolean;
 *   expectedFingerprints?: Record<string, string>;
 *   now?: Date | number | string;
 * }} [options]
 */
function resolveMcpClientSyncPlan(options = {}) {
  const isPackaged = Boolean(options.isPackaged);
  const resourcesPath = options.resourcesPath ?? process.resourcesPath ?? '';
  const appPath = options.appPath || path.resolve(__dirname, '../..');
  const dataDir = options.dataDir || '';
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const homeDir = options.homeDir || os.homedir();
  const allowParallelWrite = options.allowParallelWrite === true;

  if (Array.isArray(options.targets) && options.targets.length === 0) {
    return {
      emptyExplicit: true,
      resolvedTargets: /** @type {Array<{ id?: string; configPath: string; label?: string; format?: 'proma-json' | 'mcpServers-json' | 'codex-toml' }>} */ ([]),
      desiredConfig: { command: '', args: /** @type {string[]} */ ([]), env: /** @type {Record<string, string>} */ ({}) },
      description: '',
      allowParallelWrite,
      useEnvFree: false,
      effectiveAllowedRoots: options.allowedRoots,
      unauthorizedTargetPaths: new Set(),
      platform,
    };
  }

  let installedEntry = options.installedEntry || '';
  if (!installedEntry && shouldPrepareMcpRuntime({ env, isPackaged, dataDir })) {
    try {
      const prepared = prepareMcpRuntimeDirectory({
        resourcesPath,
        targetDir: path.join(dataDir, 'mcp-runtime'),
      });
      if (prepared.prepared) installedEntry = prepared.entry;
    } catch {
      // Fall back to standard layout resolution.
    }
  }

  const clientConfig = buildMcpClientConfig({
    isPackaged,
    execPath: options.execPath ?? process.execPath,
    resourcesPath,
    appPath,
    dataDir,
    env,
    platform,
    installedEntry,
    mcpAllowParallelWrite: allowParallelWrite,
  });

  const useEnvFree = options.launchMode === 'env-free' && clientConfig.envFreeLauncher?.supported === true;
  const desiredConfig = useEnvFree
    ? {
      command: clientConfig.envFreeLauncher.command,
      args: [...clientConfig.envFreeLauncher.args],
      env: {},
    }
    : {
      command: clientConfig.command,
      args: [...clientConfig.args],
      env: { ...clientConfig.env },
    };

  const bundleDir = installedEntry
    ? path.dirname(installedEntry)
    : (isPackaged
      ? path.join(resourcesPath || '', 'paperquay-mcp')
      : path.join(appPath, 'packaging', 'mcp'));
  const version = resolveCurrentAppVersion({
    version: options.version,
    app: options.app,
    bundleManifestPath: bundleDir ? path.join(bundleDir, 'bundle-manifest.json') : '',
    packageJsonPath: appPath ? path.join(appPath, 'package.json') : '',
  });
  const toolNames = readRegisteredToolNames();
  const description = buildPromaDescription({ version, toolCount: toolNames.length });

  const resolvedTargets = Array.isArray(options.targets)
    ? options.targets.map((item) => (typeof item === 'string'
      ? { configPath: item }
      : {
        id: item?.id,
        configPath: String(item?.configPath || ''),
        label: item?.label,
        format: item?.format,
        ...(item?.disallowEnv === true ? { disallowEnv: true } : {}),
        ...(item?.dropEnvBlock === true ? { dropEnvBlock: true } : {}),
        ...(item?.supportsEnv === false ? { supportsEnv: false } : {}),
      }))
    : detectExternalMcpClients({
      homeDir,
      env,
      platform,
      repoRoot: isPackaged ? '' : appPath,
      includeUnconfigured: false,
      expectedVersion: version,
      expectedToolCount: toolNames.length,
      expectedToolNames: toolNames,
      expectedEntry: clientConfig.entry,
      expectedCommand: clientConfig.command,
      expectedParallelWrite: allowParallelWrite,
      expectedLaunchMode: useEnvFree ? 'env-free' : 'standard',
      expectedEnvFreeLauncherPath: clientConfig.envFreeLauncher?.launcherPath || '',
    }).map((client) => ({
      id: client.id,
      configPath: client.configPath,
      label: client.label,
      format: client.format,
    }));

  /** @type {Set<string>} */
  const unauthorizedTargetPaths = new Set();
  /** @type {readonly string[] | undefined} */
  let effectiveAllowedRoots = options.allowedRoots;

  if (options.enforceAuthorizedTargets === true) {
    const discovered = discoverExternalClientConfigPaths({
      homeDir,
      env,
      platform,
      repoRoot: isPackaged ? '' : appPath,
      includeWorkspaceMcp: !isPackaged,
    });
    const discoveredKeys = new Set(
      discovered.map((candidate) => normalizeComparablePath(candidate.filePath, platform)),
    );
    for (const target of resolvedTargets) {
      if (!target.configPath || !discoveredKeys.has(normalizeComparablePath(target.configPath, platform))) {
        unauthorizedTargetPaths.add(target.configPath);
      }
    }
    const baseRoots = [
      homeDir,
      typeof env?.APPDATA === 'string' && env.APPDATA.trim() ? env.APPDATA.trim() : '',
      dataDir,
      ...(isPackaged ? [] : [path.dirname(appPath)]),
      ...(Array.isArray(options.allowedRoots) ? options.allowedRoots : []),
    ].filter(Boolean);
    effectiveAllowedRoots = [...new Set(baseRoots)];
  }

  return {
    emptyExplicit: false,
    resolvedTargets,
    desiredConfig,
    description,
    allowParallelWrite,
    useEnvFree,
    effectiveAllowedRoots,
    unauthorizedTargetPaths,
    platform,
  };
}

/**
 * 预览外部 Agent 客户端 MCP 配置变更（共享与 `syncMcpClientConfigs` 完全一致的计算引擎），
 * 返回逐目标 `{ id, label, configPath, action, beforeSnippet, afterSnippet, fingerprint }`，
 * 绝不写入任何文件。
 *
 * @param {Parameters<typeof resolveMcpClientSyncPlan>[0]} [options]
 */
function previewMcpClientSync(options = {}) {
  const plan = resolveMcpClientSyncPlan(options);
  if (plan.emptyExplicit) {
    return {
      ok: true,
      items: [],
    };
  }
  const authorizedTargets = plan.resolvedTargets.filter(
    (target) => !plan.unauthorizedTargetPaths.has(target.configPath),
  );
  const authorizedPreview = previewMcpClientSyncAtomic({
    targets: authorizedTargets,
    desiredConfig: plan.desiredConfig,
    description: plan.description,
    allowParallelWrite: plan.allowParallelWrite,
    envFree: plan.useEnvFree,
    dropEnvBlock: options.dropEnvBlock === true,
    allowedRoots: plan.effectiveAllowedRoots,
    createMissing: options.createMissing === true,
    platform: plan.platform,
  });
  if (plan.unauthorizedTargetPaths.size === 0) {
    return authorizedPreview;
  }
  let authIdx = 0;
  const items = plan.resolvedTargets.map((target) => {
    if (plan.unauthorizedTargetPaths.has(target.configPath)) {
      return {
        id: target.id || target.configPath,
        label: target.label || target.configPath,
        configPath: target.configPath,
        format: target.format || (target.configPath.toLowerCase().endsWith('.toml') ? 'codex-toml' : 'mcpServers-json'),
        action: /** @type {'error'} */ ('error'),
        beforeSnippet: '',
        afterSnippet: '',
        fingerprint: '',
        error: `PATH_OUTSIDE_ALLOWED_ROOT: ${target.configPath} is not in the discovered MCP client set`,
      };
    }
    return authorizedPreview.items[authIdx++];
  });
  return {
    ok: false,
    items,
  };
}

/**
 * 同步外部 Agent 客户端 MCP 配置（供 Merge 1c 注册 IPC `mcp_sync_client_configs`）。
 * 逐目标校验路径与符号链接、可选校验预览指纹防外部并发覆写、写前留唯一已验证 `.bak`、原子替换，
 * 单目标失败不污损其他目标；显式空数组 `targets: []` 严格执行零写入。
 *
 * @param {Parameters<typeof resolveMcpClientSyncPlan>[0]} [options]
 */
function syncMcpClientConfigs(options = {}) {
  const plan = resolveMcpClientSyncPlan(options);
  if (plan.emptyExplicit) {
    return {
      ok: true,
      updatedCount: 0,
      skippedCount: 0,
      failedCount: 0,
      results: [],
    };
  }

  const backupRootDir = typeof options.backupRootDir === 'string' && options.backupRootDir.trim()
    ? options.backupRootDir.trim()
    : (options.dataDir ? path.join(options.dataDir, 'backups', 'mcp-config-sync') : undefined);

  const authorizedTargets = plan.resolvedTargets.filter(
    (target) => !plan.unauthorizedTargetPaths.has(target.configPath),
  );
  const authorizedReport = syncMcpClientConfigsAtomic({
    targets: authorizedTargets,
    desiredConfig: plan.desiredConfig,
    description: plan.description,
    allowParallelWrite: plan.allowParallelWrite,
    envFree: plan.useEnvFree,
    dropEnvBlock: options.dropEnvBlock === true,
    expectedFingerprints: options.expectedFingerprints,
    now: options.now,
    allowedRoots: plan.effectiveAllowedRoots,
    createMissing: options.createMissing === true,
    backupRootDir,
    maxBackupsPerTarget: options.maxBackupsPerTarget,
    platform: plan.platform,
  });

  if (plan.unauthorizedTargetPaths.size === 0) {
    return authorizedReport;
  }

  let authIdx = 0;
  let failedCount = authorizedReport.failedCount;
  const results = plan.resolvedTargets.map((target) => {
    if (plan.unauthorizedTargetPaths.has(target.configPath)) {
      failedCount += 1;
      return {
        target: target.configPath,
        label: target.label || target.configPath,
        status: /** @type {'failed'} */ ('failed'),
        backupPath: null,
        error: `PATH_OUTSIDE_ALLOWED_ROOT: ${target.configPath} is not in the discovered MCP client set`,
      };
    }
    return authorizedReport.results[authIdx++];
  });

  return {
    ok: failedCount === 0,
    updatedCount: authorizedReport.updatedCount,
    skippedCount: authorizedReport.skippedCount,
    failedCount,
    results,
  };
}

/**
 * 同步内置 `paperquay-skills` 到本机目标目录（供 Merge 1c 注册 IPC `mcp_sync_bundled_skills`）。
 * 逐目标校验路径与符号链接、写前留唯一已验证 `.bak`（外置目录）、硬链接安全原地更新，单目标失败不污损其他目标；
 * 显式空数组 `targetDirs: []` 严格执行零写入。
 *
 * @param {{
 *   targetDirs?: string[];
 *   customSkillDirs?: readonly string[];
 *   sourceDir?: string;
 *   isPackaged?: boolean;
 *   resourcesPath?: string;
 *   appPath?: string;
 *   repoRoot?: string;
 *   dataDir?: string;
 *   app?: { getVersion?: () => string };
 *   version?: string;
 *   homeDir?: string;
 *   env?: Record<string, string | undefined>;
 *   platform?: NodeJS.Platform;
 *   allowedRoots?: readonly string[];
 *   enforceAuthorizedTargets?: boolean;
 *   backupRootDir?: string;
 *   maxBackupsPerTarget?: number;
 *   createMissingDir?: boolean;
 *   now?: Date | number | string;
 * }} [options]
 */
function syncBundledSkills(options = {}) {
  if (Array.isArray(options.targetDirs) && options.targetDirs.length === 0) {
    return {
      ok: true,
      updatedCount: 0,
      skippedCount: 0,
      failedCount: 0,
      results: [],
    };
  }

  const isPackaged = Boolean(options.isPackaged);
  const resourcesPath = options.resourcesPath ?? process.resourcesPath ?? '';
  const appPath = options.appPath || path.resolve(__dirname, '../..');
  const repoRoot = options.repoRoot || (isPackaged ? '' : appPath);
  const dataDir = options.dataDir || '';
  const homeDir = options.homeDir || os.homedir();
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const bundleDir = isPackaged
    ? path.join(resourcesPath || '', 'paperquay-mcp')
    : path.join(appPath, 'packaging', 'mcp');
  const version = resolveCurrentAppVersion({
    version: options.version,
    app: options.app,
    bundleManifestPath: bundleDir ? path.join(bundleDir, 'bundle-manifest.json') : '',
    packageJsonPath: appPath ? path.join(appPath, 'package.json') : '',
  });
  const sourceDir = options.sourceDir || resolveBundledSkillsSourceDir({
    isPackaged,
    resourcesPath,
    appPath,
    repoRoot,
  });
  const detectedTargets = detectLocalSkillTargets({
    homeDir,
    env,
    repoRoot,
  });
  const targetDirs = Array.isArray(options.targetDirs)
    ? options.targetDirs
    : detectedTargets;

  const backupRootDir = typeof options.backupRootDir === 'string' && options.backupRootDir.trim()
    ? options.backupRootDir.trim()
    : (dataDir ? path.join(dataDir, 'backups', 'skills-sync') : undefined);

  /** @type {readonly string[] | undefined} */
  let effectiveAllowedRoots = options.allowedRoots;
  /** @type {Set<string>} */
  const unauthorizedDirs = new Set();

  if (options.enforceAuthorizedTargets === true) {
    const customDirs = Array.isArray(options.customSkillDirs)
      ? options.customSkillDirs.filter((dir) => typeof dir === 'string' && dir.trim().length > 0).map((dir) => dir.trim())
      : [];
    const authorizedCandidates = [...detectedTargets, ...customDirs];
    const authorizedKeys = new Set(
      authorizedCandidates.map((dir) => normalizeComparablePath(dir, platform)),
    );
    for (const rawDir of targetDirs) {
      if (typeof rawDir !== 'string' || !rawDir.trim() || !authorizedKeys.has(normalizeComparablePath(rawDir, platform))) {
        unauthorizedDirs.add(String(rawDir));
      }
    }
    const baseRoots = [
      ...authorizedCandidates,
      ...(Array.isArray(options.allowedRoots) ? options.allowedRoots : []),
    ].filter(Boolean);
    effectiveAllowedRoots = [...new Set(baseRoots)];
  }

  const authorizedTargets = targetDirs.filter((dir) => !unauthorizedDirs.has(String(dir)));
  const authorizedReport = syncSkillsTargetsAtomic({
    sourceDir,
    targetDirs: authorizedTargets,
    version,
    now: options.now,
    allowedRoots: effectiveAllowedRoots,
    createMissingDir: options.createMissingDir === true,
    backupRootDir,
    maxBackupsPerTarget: options.maxBackupsPerTarget,
    homeDir,
    platform,
  });

  if (unauthorizedDirs.size === 0) {
    return authorizedReport;
  }

  let authIdx = 0;
  let failedCount = authorizedReport.failedCount;
  const results = targetDirs.map((rawDir) => {
    if (unauthorizedDirs.has(String(rawDir))) {
      failedCount += 1;
      return {
        target: rawDir,
        status: /** @type {'failed'} */ ('failed'),
        backupPath: null,
        error: `PATH_OUTSIDE_ALLOWED_ROOT: ${rawDir} is not in detected or custom skills target directories`,
        syncedSkills: [],
      };
    }
    return authorizedReport.results[authIdx++];
  });

  return {
    ok: failedCount === 0,
    updatedCount: authorizedReport.updatedCount,
    skippedCount: authorizedReport.skippedCount,
    failedCount,
    results,
  };
}

/**
 * Resolve a Node-capable executable and env for short-lived health probe child processes.
 * @param {{
 *   isPackaged: boolean;
 *   execPath: string;
 *   env: Record<string, string | undefined>;
 *   clientCommand?: string;
 * }} options
 */
function resolveProbeRuntime({ isPackaged, execPath, env, clientCommand = '' }) {
  const runningUnderElectron = Boolean(process.versions?.electron);
  if (isPackaged) {
    const command = clientCommand || resolveInstalledCommand({ execPath, env });
    return {
      command,
      env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
    };
  }
  if (!runningUnderElectron) {
    return {
      command: execPath || process.execPath,
      env: { ...env },
    };
  }
  if (clientCommand && clientCommand !== 'node' && fs.existsSync(clientCommand)) {
    return {
      command: clientCommand,
      env: { ...env },
    };
  }
  return {
    command: execPath || process.execPath,
    env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
  };
}

/**
 * Probe 1: Run `pq doctor env --json` (or Node runtime check fallback) with bounded timeout.
 * @param {{
 *   isPackaged: boolean;
 *   execPath: string;
 *   resourcesPath: string;
 *   appPath: string;
 *   dataDir: string;
 *   env: Record<string, string | undefined>;
 *   platform: NodeJS.Platform;
 *   timeoutMs: number;
 *   clientCommand: string;
 * }} options
 */
async function probeCliAndNodeEnv(options) {
  const startMs = Date.now();
  const { isPackaged, execPath, resourcesPath, appPath, dataDir, env, platform, timeoutMs, clientCommand } = options;
  const cliEnvStatic = inspectCliEnvironment({
    isPackaged,
    resourcesPath,
    appPath,
    repoRoot: isPackaged ? '' : appPath,
    execPath,
    dataDir,
    env,
    platform,
    probeVersion: false,
  });

  const cliEntry = cliEnvStatic.entry;
  const nodeVersion = process.versions.node || '';
  const nodeOk = nodeSatisfiesSqlite(nodeVersion);

  if (cliEntry && fs.existsSync(cliEntry)) {
    const runtime = resolveProbeRuntime({ isPackaged, execPath, env, clientCommand });
    const args = [cliEntry, 'doctor', 'env', '--json', ...(dataDir ? ['--data-dir', dataDir] : [])];
    try {
      const stdout = await new Promise((resolve, reject) => {
        execFile(
          runtime.command,
          args,
          {
            encoding: 'utf8',
            timeout: timeoutMs,
            windowsHide: true,
            env: runtime.env,
            maxBuffer: 2 * 1024 * 1024,
          },
          (error, out, errOut) => {
            if (error) {
              reject(new Error(String(errOut || error.message || error).trim()));
              return;
            }
            resolve(String(out || ''));
          },
        );
      });
      const parsed = JSON.parse(String(stdout).trim());
      const diag = parsed?.data && typeof parsed.data === 'object' ? parsed.data : parsed;
      const issues = Array.isArray(diag?.issues) ? diag.issues : [];
      const shadowers = Array.isArray(diag?.shadowers) ? diag.shadowers : [];
      const hasError = shadowers.length > 0 || issues.some((item) => item?.severity === 'error');
      const hasWarning = issues.length > 0;
      const status = !nodeOk || hasError ? 'fail' : hasWarning ? 'warn' : 'pass';
      const ok = status !== 'fail';
      const firstHint = shadowers[0]?.reason || issues[0]?.message || '';
      const durationMs = Math.max(0, Date.now() - startMs);
      return {
        id: 'env',
        ok,
        status,
        durationMs,
        summary: status === 'pass'
          ? `Node v${nodeVersion} · pq doctor env OK`
          : status === 'warn'
            ? `Node v${nodeVersion} · pq CLI (${issues.length} warning)`
            : `Node v${nodeVersion} · CLI environment error`,
        detail: firstHint || (diag?.resolvedPathCommand
          ? `pq resolved at ${diag.resolvedPathCommand}`
          : `CLI entry verified at ${cliEntry}`),
        metrics: {
          nodeVersion,
          nodeSatisfiesSqlite: nodeOk,
          cliInstalled: Boolean(diag?.installed),
          onPath: Boolean(diag?.onPath),
          issueCount: issues.length,
          shadowerCount: shadowers.length,
        },
      };
    } catch (error) {
      const durationMs = Math.max(0, Date.now() - startMs);
      const message = error instanceof Error ? error.message : String(error);
      return {
        id: 'env',
        ok: false,
        status: 'fail',
        durationMs,
        summary: `pq doctor env failed (Node v${nodeVersion})`,
        detail: message.slice(0, 320),
        metrics: {
          nodeVersion,
          nodeSatisfiesSqlite: nodeOk,
          cliInstalled: true,
          onPath: Boolean(cliEnvStatic.onPath),
        },
      };
    }
  }

  const durationMs = Math.max(0, Date.now() - startMs);
  return {
    id: 'env',
    ok: nodeOk,
    status: nodeOk ? 'warn' : 'fail',
    durationMs,
    summary: nodeOk ? `Node v${nodeVersion} OK (pq CLI entry missing)` : `Node v${nodeVersion} below 22.13`,
    detail: nodeOk
      ? 'node:sqlite runtime is compatible, but pq CLI entry was not found.'
      : 'Node.js 22.13 or newer is required for node:sqlite.',
    metrics: {
      nodeVersion,
      nodeSatisfiesSqlite: nodeOk,
      cliInstalled: false,
      onPath: Boolean(cliEnvStatic.onPath),
    },
  };
}

/**
 * Probe 2: Spawn the MCP server over stdio and execute JSON-RPC `initialize` + `tools/list`.
 * Guarantees child process termination on completion, error, or timeout.
 * @param {{
 *   isPackaged: boolean;
 *   execPath: string;
 *   entry: string;
 *   dataDir: string;
 *   env: Record<string, string | undefined>;
 *   timeoutMs: number;
 *   clientCommand: string;
 * }} options
 */
async function probeMcpStdioHandshake(options) {
  const startMs = Date.now();
  const { isPackaged, execPath, entry, dataDir, env, timeoutMs, clientCommand } = options;

  if (!entry || !fs.existsSync(entry)) {
    return {
      id: 'mcpHandshake',
      ok: false,
      status: 'fail',
      durationMs: Math.max(0, Date.now() - startMs),
      summary: 'MCP server entry missing',
      detail: `Server entry not found: ${entry || '(empty)'}`,
      metrics: {
        toolCount: null,
        serverVersion: null,
        protocolVersion: null,
      },
    };
  }

  const runtime = resolveProbeRuntime({ isPackaged, execPath, env, clientCommand });
  const spawnArgs = [entry, ...(dataDir ? ['--data-dir', dataDir] : [])];
  const spawnEnv = {
    ...runtime.env,
    PAPERQUAY_MCP_WRITE: 'off',
  };

  return new Promise((resolve) => {
    let settled = false;
    let stdoutBuffer = '';
    let stderrText = '';
    /** @type {any} */
    let initResult = null;
    /** @type {any} */
    let toolsResult = null;

    const child = spawn(runtime.command, spawnArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: spawnEnv,
      windowsHide: true,
    });

    const cleanup = () => {
      clearTimeout(timer);
      try { child.stdin?.end(); } catch {}
      try {
        if (!child.killed) child.kill();
      } catch {}
    };

    /**
     * @param {{ ok: boolean; status: 'pass' | 'warn' | 'fail'; summary: string; detail: string; metrics?: Record<string, string | number | boolean | null> }} payload
     */
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        id: 'mcpHandshake',
        durationMs: Math.max(0, Date.now() - startMs),
        ...payload,
      });
    };

    const timer = setTimeout(() => {
      finish({
        ok: false,
        status: 'fail',
        summary: `MCP handshake timed out (${timeoutMs}ms)`,
        detail: stderrText.trim().slice(0, 320) || 'No JSON-RPC initialize / tools/list response within timeout.',
        metrics: {
          toolCount: null,
          serverVersion: null,
          protocolVersion: null,
        },
      });
    }, timeoutMs);
    timer.unref?.();

    child.on('error', (error) => {
      finish({
        ok: false,
        status: 'fail',
        summary: 'Failed to spawn MCP server',
        detail: error instanceof Error ? error.message : String(error),
        metrics: {
          toolCount: null,
          serverVersion: null,
          protocolVersion: null,
        },
      });
    });

    child.stderr?.on('data', (chunk) => {
      if (stderrText.length < 4096) {
        stderrText += String(chunk);
      }
    });

    child.stdout?.on('data', (chunk) => {
      stdoutBuffer += String(chunk);
      let newlineIdx = stdoutBuffer.indexOf('\n');
      while (newlineIdx >= 0) {
        const line = stdoutBuffer.slice(0, newlineIdx).trim();
        stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
        newlineIdx = stdoutBuffer.indexOf('\n');
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg?.id === 1) {
            if (msg.error) {
              finish({
                ok: false,
                status: 'fail',
                summary: 'MCP initialize returned error',
                detail: String(msg.error.message || JSON.stringify(msg.error)),
                metrics: { toolCount: null, serverVersion: null, protocolVersion: null },
              });
              return;
            }
            initResult = msg.result || {};
          } else if (msg?.id === 2) {
            if (msg.error) {
              finish({
                ok: false,
                status: 'fail',
                summary: 'MCP tools/list returned error',
                detail: String(msg.error.message || JSON.stringify(msg.error)),
                metrics: { toolCount: null, serverVersion: null, protocolVersion: null },
              });
              return;
            }
            toolsResult = msg.result || {};
          }
        } catch {
          // Ignore non-JSON lines on stdout.
        }
      }

      if (initResult && toolsResult) {
        const tools = Array.isArray(toolsResult.tools) ? toolsResult.tools : [];
        const serverVersion = typeof initResult?.serverInfo?.version === 'string'
          ? initResult.serverInfo.version
          : null;
        const protocolVersion = typeof initResult?.protocolVersion === 'string'
          ? initResult.protocolVersion
          : null;
        finish({
          ok: tools.length > 0,
          status: tools.length > 0 ? 'pass' : 'warn',
          summary: `MCP${serverVersion ? ` v${serverVersion}` : ''} · ${tools.length} tools`,
          detail: `JSON-RPC initialize (${protocolVersion || 'ok'}) + tools/list succeeded (${tools.length} tools).`,
          metrics: {
            toolCount: tools.length,
            serverVersion,
            protocolVersion,
          },
        });
      }
    });

    child.on('exit', (code, signal) => {
      if (!settled) {
        finish({
          ok: false,
          status: 'fail',
          summary: `MCP server exited early (code=${code ?? 'null'}, signal=${signal ?? 'none'})`,
          detail: stderrText.trim().slice(0, 320) || 'MCP server closed before completing JSON-RPC handshake.',
          metrics: {
            toolCount: null,
            serverVersion: null,
            protocolVersion: null,
          },
        });
      }
    });

    try {
      const initReq = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'paperquay-health-probe', version: readAppPackageVersion() || '1.0.0' },
        },
      });
      const listReq = JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
        params: {},
      });
      child.stdin?.write(`${initReq}\n${listReq}\n`);
    } catch (writeError) {
      finish({
        ok: false,
        status: 'fail',
        summary: 'Failed to send MCP handshake messages',
        detail: writeError instanceof Error ? writeError.message : String(writeError),
        metrics: { toolCount: null, serverVersion: null, protocolVersion: null },
      });
    }
  });
}

/**
 * Probe 3: Verify `node:sqlite`, `sqlite-vec` extension loading, and read-only
 * database reachability inside the configured `dataDir`.
 * @param {{ dataDir: string; timeoutMs: number }} options
 */
function probeStorageAndSqliteVec({ dataDir, timeoutMs }) {
  const startMs = Date.now();
  /** @type {string | null} */
  let sqliteVersion = null;
  /** @type {string | null} */
  let vecVersion = null;

  try {
    const memDb = new DatabaseSync(':memory:', { allowExtension: true });
    try {
      const verRow = /** @type {{ v?: string } | undefined} */ (memDb.prepare('SELECT sqlite_version() AS v').get());
      sqliteVersion = typeof verRow?.v === 'string' ? verRow.v : null;
      memDb.enableLoadExtension(true);
      try {
        loadSqliteVec(memDb);
      } finally {
        memDb.enableLoadExtension(false);
      }
      const vecRow = /** @type {{ v?: string } | undefined} */ (memDb.prepare('SELECT vec_version() AS v').get());
      vecVersion = typeof vecRow?.v === 'string' ? vecRow.v : null;
    } finally {
      try { memDb.close(); } catch {}
    }
  } catch (error) {
    return {
      id: 'storage',
      ok: false,
      status: 'fail',
      durationMs: Math.max(0, Date.now() - startMs),
      summary: sqliteVersion
        ? `SQLite ${sqliteVersion} · sqlite-vec load failed`
        : 'SQLite / sqlite-vec unavailable',
      detail: error instanceof Error ? error.message : String(error),
      metrics: {
        sqliteVersion,
        vecVersion,
        dataDirExists: Boolean(dataDir && fs.existsSync(dataDir)),
        libraryDbReadable: false,
        notesDbReadable: false,
        ragDbReadable: false,
      },
    };
  }

  const dataDirExists = Boolean(dataDir && fs.existsSync(dataDir));
  const dbTimeout = Math.min(timeoutMs, 2500);
  const probeReadOnlyDb = (fileName) => {
    if (!dataDirExists) return { present: false, readable: false, error: null };
    const fullPath = path.join(dataDir, fileName);
    if (!fs.existsSync(fullPath)) return { present: false, readable: false, error: null };
    try {
      const db = new DatabaseSync(fullPath, { readOnly: true, timeout: dbTimeout });
      try {
        db.prepare('SELECT 1 AS ok').get();
      } finally {
        db.close();
      }
      return { present: true, readable: true, error: null };
    } catch (error) {
      return {
        present: true,
        readable: false,
        error: `${fileName}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  };

  const libraryRes = probeReadOnlyDb('paperquay-library.sqlite');
  const notesRes = probeReadOnlyDb('paperquay-notes.sqlite');
  const ragRes = probeReadOnlyDb('paperquay-rag.sqlite');
  const dbErrors = [libraryRes.error, notesRes.error, ragRes.error].filter(Boolean);
  const presentCount = [libraryRes, notesRes, ragRes].filter((r) => r.present).length;
  const readableCount = [libraryRes, notesRes, ragRes].filter((r) => r.readable).length;
  const durationMs = Math.max(0, Date.now() - startMs);

  if (dbErrors.length > 0) {
    return {
      id: 'storage',
      ok: false,
      status: 'fail',
      durationMs,
      summary: `SQLite ${sqliteVersion} · sqlite-vec ${vecVersion} · DB error`,
      detail: dbErrors.join('; '),
      metrics: {
        sqliteVersion,
        vecVersion,
        dataDirExists,
        libraryDbReadable: libraryRes.readable,
        notesDbReadable: notesRes.readable,
        ragDbReadable: ragRes.readable,
      },
    };
  }

  if (!dataDirExists) {
    return {
      id: 'storage',
      ok: false,
      status: 'warn',
      durationMs,
      summary: `SQLite ${sqliteVersion} · sqlite-vec ${vecVersion} · dataDir missing`,
      detail: `Configured dataDir does not exist yet: ${dataDir || '(empty)'}`,
      metrics: {
        sqliteVersion,
        vecVersion,
        dataDirExists,
        libraryDbReadable: false,
        notesDbReadable: false,
        ragDbReadable: false,
      },
    };
  }

  return {
    id: 'storage',
    ok: true,
    status: 'pass',
    durationMs,
    summary: `SQLite ${sqliteVersion} · sqlite-vec ${vecVersion}`,
    detail: presentCount > 0
      ? `Verified ${readableCount}/${presentCount} SQLite database(s) read-only in ${dataDir}.`
      : `SQLite & sqlite-vec ready; dataDir reachable (${dataDir}).`,
    metrics: {
      sqliteVersion,
      vecVersion,
      dataDirExists,
      libraryDbReadable: libraryRes.readable,
      notesDbReadable: notesRes.readable,
      ragDbReadable: ragRes.readable,
    },
  };
}

/**
 * Layered live self-test for Agent Integration Settings (`mcp_run_health_probe`).
 * Returns 3 distinct probe rows with timing & actionable details:
 * 1. `env`: `pq doctor env --json` / Node runtime check
 * 2. `mcpHandshake`: real MCP stdio `initialize` + `tools/list`
 * 3. `storage`: SQLite & `sqlite-vec` reachability against `dataDir`
 *
 * @param {{
 *   isPackaged?: boolean;
 *   execPath?: string;
 *   resourcesPath?: string;
 *   appPath?: string;
 *   dataDir?: string;
 *   env?: Record<string, string | undefined>;
 *   platform?: NodeJS.Platform;
 *   installedEntry?: string;
 *   timeoutMs?: number;
 * }} [options]
 */
async function runMcpHealthProbe(options = {}) {
  const startedAt = Date.now();
  const isPackaged = Boolean(options.isPackaged);
  const resourcesPath = options.resourcesPath ?? process.resourcesPath ?? '';
  const appPath = options.appPath || path.resolve(__dirname, '../..');
  const execPath = options.execPath ?? process.execPath;
  const dataDir = options.dataDir || '';
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const timeoutMs = Math.min(30_000, Math.max(500, Number(options.timeoutMs) || 5000));

  let installedEntry = options.installedEntry || '';
  if (!installedEntry && shouldPrepareMcpRuntime({ env, isPackaged, dataDir })) {
    try {
      const prepared = prepareMcpRuntimeDirectory({
        resourcesPath,
        targetDir: path.join(dataDir, 'mcp-runtime'),
      });
      if (prepared.prepared) installedEntry = prepared.entry;
    } catch {
      // Fall back to standard layout resolution.
    }
  }

  const clientConfig = buildMcpClientConfig({
    isPackaged,
    execPath,
    resourcesPath,
    appPath,
    dataDir,
    env,
    platform,
    installedEntry,
  });

  const [envProbe, mcpHandshakeProbe] = await Promise.all([
    probeCliAndNodeEnv({
      isPackaged,
      execPath,
      resourcesPath,
      appPath,
      dataDir,
      env,
      platform,
      timeoutMs,
      clientCommand: clientConfig.command,
    }),
    probeMcpStdioHandshake({
      isPackaged,
      execPath,
      entry: clientConfig.entry,
      dataDir,
      env,
      timeoutMs,
      clientCommand: clientConfig.command,
    }),
  ]);
  const storageProbe = probeStorageAndSqliteVec({ dataDir, timeoutMs });

  const rows = [envProbe, mcpHandshakeProbe, storageProbe];
  const totalDurationMs = Math.max(0, Date.now() - startedAt);
  return {
    ok: rows.every((row) => row.ok),
    checkedAt: new Date().toISOString(),
    totalDurationMs,
    probes: {
      env: envProbe,
      mcpHandshake: mcpHandshakeProbe,
      storage: storageProbe,
    },
    rows,
  };
}

/**
 * Keep the current Node/Electron process PATH synchronized after a successful HKCU update
 * so immediate UI re-inspection reflects the newly added or removed directory without restart.
 * @param {Record<string, string | undefined>} targetEnv
 * @param {string} installDir
 * @param {'add' | 'remove'} mode
 */
function syncProcessPathEntry(targetEnv, installDir, mode) {
  if (!targetEnv || !installDir) return;
  const pathKey = Object.keys(targetEnv).find((key) => key.toLowerCase() === 'path') || 'Path';
  const current = String(targetEnv[pathKey] || '');
  const entries = splitPathEntries(current, ';');
  const norm = normalizeWindowsPathEntry(installDir);
  if (mode === 'add') {
    if (!entries.some((item) => normalizeWindowsPathEntry(item) === norm)) {
      targetEnv[pathKey] = [...entries, installDir].join(';');
    }
  } else {
    const kept = entries.filter((item) => normalizeWindowsPathEntry(item) !== norm);
    targetEnv[pathKey] = kept.join(';');
  }
}

/**
 * Inspect enriched CLI environment status (including PATH shadowers, issues, health,
 * and HKCU user PATH registration state).
 * @param {{
 *   isPackaged?: boolean;
 *   resourcesPath?: string;
 *   appPath?: string;
 *   execPath?: string;
 *   dataDir?: string;
 *   bundleDir?: string;
 *   env?: Record<string, string | undefined>;
 *   platform?: NodeJS.Platform;
 *   expectedVersion?: string;
 *   readUserPath?: () => { rawPath: string; recordedCliPathEntry?: string };
 *   execFileSync?: typeof execFileSync;
 * }} [options]
 */
function buildEnrichedCliStatus(options = {}) {
  const isPackaged = Boolean(options.isPackaged);
  const resourcesPath = options.resourcesPath ?? '';
  const appPath = options.appPath || '';
  const execPath = options.execPath ?? '';
  const dataDir = options.dataDir || '';
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const cliEnv = inspectCliEnvironment({
    isPackaged,
    resourcesPath,
    appPath,
    repoRoot: isPackaged ? '' : appPath,
    execPath,
    dataDir,
    bundleDir: options.bundleDir || '',
    env,
    platform,
    expectedVersion: options.expectedVersion || '',
    probeVersion: false,
  });

  const installDir = cliEnv.pathCandidate
    || (cliEnv.wrapperPath ? path.dirname(cliEnv.wrapperPath) : '')
    || (isPackaged && execPath ? path.dirname(execPath) : (appPath ? path.join(appPath, 'packaging', 'wrappers') : ''));

  let userPathStatus = null;
  try {
    userPathStatus = getUserPathStatus({
      installDir,
      platform,
      env,
      readUserPath: options.readUserPath,
      execFileSync: options.execFileSync,
    });
  } catch {
    userPathStatus = null;
  }

  return {
    ...cliEnv,
    userPathRegistered: Boolean(userPathStatus?.registered),
    userPathSupported: Boolean(userPathStatus?.supported),
    userPathInstallDir: userPathStatus?.installDir || installDir,
  };
}

/**
 * Update current-user (HKCU-only) `pq` CLI PATH registration or repair paired bridge shims.
 * Exposed to desktop Settings via IPC `mcp_update_cli_path`.
 *
 * @param {{
 *   action: 'add' | 'remove' | 'fix-shims' | 'status';
 *   targetDir?: string;
 *   force?: boolean;
 *   app?: { getVersion?: () => string };
 *   isPackaged?: boolean;
 *   execPath?: string;
 *   resourcesPath?: string;
 *   appPath?: string;
 *   dataDir?: string;
 *   bundleDir?: string;
 *   expectedVersion?: string;
 *   env?: Record<string, string | undefined>;
 *   platform?: NodeJS.Platform;
 *   updateProcessEnv?: boolean;
 *   readUserPath?: () => { rawPath: string; recordedCliPathEntry?: string };
 *   writeUserPath?: (nextRawPath: string, recordedEntry: string | null) => void;
 *   execFileSync?: typeof execFileSync;
 * }} options
 */
function updateCliPathRegistration(options) {
  const action = options?.action || 'status';
  const isPackaged = Boolean(options?.isPackaged);
  const resourcesPath = options?.resourcesPath ?? process.resourcesPath ?? '';
  const appPath = options?.appPath || path.resolve(__dirname, '../..');
  const execPath = options?.execPath ?? process.execPath;
  const dataDir = options?.dataDir || '';
  const env = options?.env || process.env;
  const platform = options?.platform || process.platform;
  const bundleDir = options?.bundleDir
    || (isPackaged
      ? path.join(resourcesPath || '', 'paperquay-mcp')
      : path.join(appPath, 'packaging', 'mcp'));
  const expectedVersion = resolveCurrentAppVersion({
    version: options?.expectedVersion,
    app: options?.app,
    bundleManifestPath: bundleDir ? path.join(bundleDir, 'bundle-manifest.json') : '',
    packageJsonPath: appPath ? path.join(appPath, 'package.json') : '',
  });
  const updateProcessEnv = options?.updateProcessEnv === true;

  const statusOpts = {
    isPackaged,
    resourcesPath,
    appPath,
    execPath,
    dataDir,
    bundleDir: fs.existsSync(bundleDir) ? bundleDir : '',
    env,
    platform,
    expectedVersion,
    readUserPath: options?.readUserPath,
    execFileSync: options?.execFileSync,
  };

  const beforeStatus = buildEnrichedCliStatus(statusOpts);

  if (action === 'status') {
    return {
      ok: true,
      action,
      changed: false,
      message: beforeStatus.healthy ? 'pq CLI environment is healthy.' : 'pq CLI environment has pending items.',
      error: null,
      cliStatus: beforeStatus,
    };
  }

  if (action === 'add') {
    const installDir = (typeof options?.targetDir === 'string' && options.targetDir.trim())
      || beforeStatus.userPathInstallDir
      || beforeStatus.pathCandidate;
    try {
      const res = addInstallDirToUserPath({
        installDir,
        platform,
        readUserPath: options?.readUserPath,
        writeUserPath: options?.writeUserPath
          ? (nextRawPath, recorded) => options.writeUserPath?.(nextRawPath, recorded)
          : undefined,
        execFileSync: options?.execFileSync,
      });
      if (res.ok && updateProcessEnv && platform === 'win32') {
        syncProcessPathEntry(env, installDir, 'add');
      }
      const afterStatus = buildEnrichedCliStatus(statusOpts);
      return {
        ok: Boolean(res.ok),
        action,
        changed: Boolean(res.changed),
        message: res.message,
        error: res.ok ? null : (res.error || res.message),
        cliStatus: afterStatus,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        action,
        changed: false,
        message,
        error: message,
        cliStatus: beforeStatus,
      };
    }
  }

  if (action === 'remove') {
    const installDir = (typeof options?.targetDir === 'string' && options.targetDir.trim())
      || beforeStatus.userPathInstallDir
      || beforeStatus.pathCandidate;
    try {
      const res = removeInstallDirFromUserPath({
        installDir,
        platform,
        readUserPath: options?.readUserPath,
        writeUserPath: options?.writeUserPath,
        execFileSync: options?.execFileSync,
      });
      if (res.ok && updateProcessEnv && platform === 'win32') {
        syncProcessPathEntry(env, installDir, 'remove');
      }
      const afterStatus = buildEnrichedCliStatus(statusOpts);
      return {
        ok: Boolean(res.ok),
        action,
        changed: Boolean(res.changed),
        message: res.message,
        error: res.ok ? null : (res.error || res.message),
        cliStatus: afterStatus,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        action,
        changed: false,
        message,
        error: message,
        cliStatus: beforeStatus,
      };
    }
  }

  if (action === 'fix-shims') {
    try {
      const fixRes = fixCliEnvironment({
        isPackaged,
        resourcesPath,
        appPath,
        repoRoot: isPackaged ? '' : appPath,
        execPath,
        dataDir,
        bundleDir: fs.existsSync(bundleDir) ? bundleDir : '',
        env,
        platform,
        expectedVersion,
        targetDir: typeof options?.targetDir === 'string' && options.targetDir.trim()
          ? options.targetDir.trim()
          : undefined,
        force: options?.force === true,
        readUserPath: options?.readUserPath,
        writeUserPath: options?.writeUserPath,
        execFileSync: options?.execFileSync,
      });
      if (updateProcessEnv && platform === 'win32') {
        for (const item of fixRes.actions) {
          if (item.kind === 'add-user-path' && item.ok === true && typeof item.dir === 'string') {
            syncProcessPathEntry(env, item.dir, 'add');
          }
        }
      }
      const afterStatus = buildEnrichedCliStatus(statusOpts);
      const errorText = fixRes.errors.length > 0
        ? fixRes.errors.map((item) => item.message).join('; ')
        : null;
      const summaryMessage = fixRes.ok
        ? (fixRes.changed
          ? 'Paired bridge shims and user PATH have been updated.'
          : 'CLI shims and user PATH are already up to date.')
        : (errorText || 'Failed to repair CLI bridge shims.');
      return {
        ok: fixRes.ok,
        action,
        changed: fixRes.changed,
        message: summaryMessage,
        error: errorText,
        actions: fixRes.actions,
        errors: fixRes.errors,
        cliStatus: afterStatus,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        action,
        changed: false,
        message,
        error: message,
        cliStatus: beforeStatus,
      };
    }
  }

  return {
    ok: false,
    action: String(action),
    changed: false,
    message: `Unsupported CLI PATH action: ${String(action)}`,
    error: `Unsupported CLI PATH action: ${String(action)}`,
    cliStatus: beforeStatus,
  };
}

/**
 * @param {{
 *   app?: { isPackaged?: boolean, getAppPath?: () => string, getVersion?: () => string },
 *   appPaths?: { dataDir?: string },
 *   appSettings?: {
 *     getPublic?: () => { settings?: { mcpAllowParallelWrite?: boolean, mcpCustomSkillDirs?: string[] } },
 *     getPublicSettings?: () => { settings?: { mcpAllowParallelWrite?: boolean, mcpCustomSkillDirs?: string[] } },
 *   },
 *   probeSystemNode?: () => Promise<SystemNodeProbeResult>,
 * }} context
 */
function createMcpClientConfigCommands({ app, appPaths, appSettings, probeSystemNode: customProbe }) {
  return {
    async mcp_get_client_config() {
      // AppImage（APPIMAGE 或 APPDIR）：把 bundle 固定到用户数据目录，避免 snippet 指向 /tmp/.mount_*。
      let installedEntry = '';
      let runtimeReason = '';
      const isPackaged = Boolean(app?.isPackaged);
      const dataDir = appPaths?.dataDir || '';
      const appPath = typeof app?.getAppPath === 'function' ? app.getAppPath() : path.resolve(__dirname, '../..');
      if (shouldPrepareMcpRuntime({ env: process.env, isPackaged, dataDir })) {
        try {
          const prepared = prepareMcpRuntimeDirectory({
            resourcesPath: process.resourcesPath,
            targetDir: path.join(dataDir, 'mcp-runtime'),
          });
          if (prepared.prepared) {
            installedEntry = prepared.entry;
          } else {
            // 复制失败时明确回退到挂载入口，并让调用方看到原因。
            runtimeReason = prepared.reason || 'entry-missing';
            console.warn(
              `[paperquay] MCP runtime was not prepared (${runtimeReason}); falling back to the AppImage mount entry ${prepared.entry}. `
                + 'The generated MCP config will stop working after the AppImage is remounted.',
            );
          }
        } catch (error) {
          runtimeReason = 'prepare-error';
          const fallbackEntry = path.join(process.resourcesPath || '', 'paperquay-mcp', 'server.cjs');
          console.warn(
            `[paperquay] failed to prepare a stable MCP runtime directory (${runtimeReason}); falling back to the AppImage mount entry ${fallbackEntry}. `
              + 'The generated MCP config will stop working after the AppImage is remounted.',
            error,
          );
        }
      }

      const layout = resolveMcpLayout({
        isPackaged,
        resourcesPath: process.resourcesPath,
        appPath,
      });
      const skipDevNodeProbe = isPackaged || layout.mode === 'installed';
      const probed = skipDevNodeProbe
        ? { systemNodePath: null, systemNodeVersion: null }
        : await (typeof customProbe === 'function' ? customProbe() : probeSystemNodeCachedAsync());

      const publicSettings = typeof appSettings?.getPublic === 'function'
        ? appSettings.getPublic()
        : (typeof appSettings?.getPublicSettings === 'function' ? appSettings.getPublicSettings() : null);
      const mcpAllowParallelWrite = Boolean(publicSettings?.settings?.mcpAllowParallelWrite === true);

      const baseConfig = buildMcpClientConfig({
        isPackaged,
        execPath: process.execPath,
        resourcesPath: process.resourcesPath,
        appPath,
        dataDir,
        nodeVersion: process.versions.node,
        env: process.env,
        installedEntry,
        runtimeReason,
        systemNodePath: probed?.systemNodePath ?? null,
        systemNodeVersion: probed?.systemNodeVersion ?? null,
        mcpAllowParallelWrite,
      });

      const bundleDir = installedEntry
        ? path.dirname(installedEntry)
        : (isPackaged
          ? path.join(process.resourcesPath || '', 'paperquay-mcp')
          : path.join(appPath, 'packaging', 'mcp'));
      const currentVersion = resolveCurrentAppVersion({
        app,
        bundleManifestPath: bundleDir ? path.join(bundleDir, 'bundle-manifest.json') : '',
        packageJsonPath: appPath ? path.join(appPath, 'package.json') : '',
      });
      const expectedToolNames = readRegisteredToolNames();
      const expectedToolNamesHash = computeToolNamesHash(expectedToolNames);

      const hasBundleDir = Boolean(bundleDir && fs.existsSync(bundleDir));
      const bundleInspection = hasBundleDir
        ? inspectMcpBundleManifest({
          bundleDir,
          expectedVersion: currentVersion,
          expectedToolNames: expectedToolNames.length > 0 ? expectedToolNames : undefined,
          verifyFiles: isPackaged || fs.existsSync(path.join(bundleDir, 'bundle-manifest.json')),
        })
        : null;

      const bundleProblems = isPackaged
        ? [...(bundleInspection?.problems || ['packaged MCP bundle directory is missing']), ...(bundleInspection?.warnings || [])]
        : (bundleInspection ? [...bundleInspection.problems, ...bundleInspection.warnings] : []);

      const cliStatus = buildEnrichedCliStatus({
        isPackaged,
        resourcesPath: process.resourcesPath,
        appPath,
        execPath: process.execPath,
        dataDir,
        bundleDir: hasBundleDir ? bundleDir : '',
        env: process.env,
        platform: process.platform,
        expectedVersion: currentVersion,
      });

      let detectedClients = /** @type {import('../shared/mcpClientDiagnostics.cjs').DetectedMcpClient[]} */ ([]);
      try {
        detectedClients = detectExternalMcpClients({
          env: process.env,
          platform: process.platform,
          repoRoot: isPackaged ? '' : appPath,
          includeUnconfigured: true,
          expectedVersion: currentVersion,
          expectedToolCount: expectedToolNames.length,
          expectedToolNames,
          expectedToolNamesHash,
          expectedEntry: baseConfig.entry,
          expectedCommand: baseConfig.command,
          expectedParallelWrite: mcpAllowParallelWrite,
          expectedEnvFreeLauncherPath: baseConfig.envFreeLauncher?.launcherPath || '',
        });
      } catch {
        detectedClients = [];
      }

      const skillsSourceDir = resolveBundledSkillsSourceDir({
        isPackaged,
        resourcesPath: process.resourcesPath,
        appPath,
        repoRoot: isPackaged ? '' : appPath,
      });
      const skillsStatus = inspectSkillsSyncStatus({
        sourceDir: skillsSourceDir,
        extraTargetDirs: publicSettings?.settings?.mcpCustomSkillDirs,
        env: process.env,
        repoRoot: isPackaged ? '' : appPath,
        version: currentVersion,
      });

      return {
        ...baseConfig,
        bundleVersion: bundleInspection?.bundleVersion || currentVersion || null,
        toolCount: bundleInspection?.toolCount ?? expectedToolNames.length,
        toolNamesHash: bundleInspection?.toolNamesHash || expectedToolNamesHash,
        bundleProblems,
        cliStatus,
        detectedClients,
        skillsStatus,
      };
    },
  };
}

module.exports = {
  DEFAULT_NODE_PROBE_CACHE_TTL_MS,
  buildMcpClientConfig,
  clearSystemNodeProbeCache,
  createMcpClientConfigCommands,
  nodeSatisfiesSqlite,
  previewMcpClientSync,
  probeSystemNodeCachedAsync,
  probeSystemNodePath,
  probeSystemNodePathAsync,
  prepareMcpRuntimeDirectory,
  resolveCurrentAppVersion,
  resolveInstalledCommand,
  resolveMcpRuntimeMount,
  runMcpHealthProbe,
  shouldPrepareMcpRuntime,
  syncBundledSkills,
  syncMcpClientConfigs,
  updateCliPathRegistration,
};
