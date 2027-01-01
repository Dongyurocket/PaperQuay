const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');
const {
  buildPromaDescription,
  computeToolNamesHash,
  detectExternalMcpClients,
  detectLocalSkillTargets,
  inspectCliEnvironment,
  inspectMcpBundleManifest,
  inspectSkillsSyncStatus,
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

/** @returns {string} */
function readAppPackageVersion() {
  try {
    const pkg = require('../../package.json');
    return typeof pkg?.version === 'string' ? pkg.version : '';
  } catch {
    return '';
  }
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
 * 同步外部 Agent 客户端 MCP 配置（供 Merge 1c 注册 IPC `mcp_sync_client_configs`）。
 * 逐目标校验路径与符号链接、写前留唯一已验证 `.bak`、原子替换，单目标失败不污损其他目标。
 *
 * @param {{
 *   targets?: Array<string | { configPath: string; label?: string; format?: 'proma-json' | 'mcpServers-json' | 'codex-toml' }>;
 *   launchMode?: 'standard' | 'env-free';
 *   allowParallelWrite?: boolean;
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
 *   createMissing?: boolean;
 *   now?: Date | number | string;
 * }} [options]
 */
function syncMcpClientConfigs(options = {}) {
  const isPackaged = Boolean(options.isPackaged);
  const resourcesPath = options.resourcesPath ?? process.resourcesPath ?? '';
  const appPath = options.appPath || path.resolve(__dirname, '../..');
  const dataDir = options.dataDir || '';
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const allowParallelWrite = options.allowParallelWrite === true;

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

  const version = readAppPackageVersion();
  const toolNames = readRegisteredToolNames();
  const description = buildPromaDescription({ version, toolCount: toolNames.length });

  const resolvedTargets = Array.isArray(options.targets) && options.targets.length > 0
    ? options.targets.map((item) => (typeof item === 'string'
      ? { configPath: item }
      : {
        configPath: String(item?.configPath || ''),
        label: item?.label,
        format: item?.format,
      }))
    : detectExternalMcpClients({
      homeDir: options.homeDir,
      env,
      platform,
      repoRoot: isPackaged ? '' : appPath,
      expectedVersion: version,
      expectedToolCount: toolNames.length,
      expectedToolNames: toolNames,
      expectedEntry: clientConfig.entry,
      expectedCommand: clientConfig.command,
      expectedParallelWrite: allowParallelWrite,
    }).map((client) => ({
      configPath: client.configPath,
      label: client.label,
      format: client.format,
    }));

  return syncMcpClientConfigsAtomic({
    targets: resolvedTargets,
    desiredConfig,
    description,
    allowParallelWrite: useEnvFree ? undefined : allowParallelWrite,
    now: options.now,
    allowedRoots: options.allowedRoots,
    createMissing: options.createMissing === true,
  });
}

/**
 * 同步内置 `paperquay-skills` 到本机目标目录（供 Merge 1c 注册 IPC `mcp_sync_bundled_skills`）。
 * 逐目标校验路径与符号链接、写前留唯一已验证 `.bak`、原子替换，单目标失败不污损其他目标。
 *
 * @param {{
 *   targetDirs?: string[];
 *   sourceDir?: string;
 *   isPackaged?: boolean;
 *   resourcesPath?: string;
 *   appPath?: string;
 *   repoRoot?: string;
 *   version?: string;
 *   homeDir?: string;
 *   env?: Record<string, string | undefined>;
 *   allowedRoots?: readonly string[];
 *   createMissingDir?: boolean;
 *   now?: Date | number | string;
 * }} [options]
 */
function syncBundledSkills(options = {}) {
  const isPackaged = Boolean(options.isPackaged);
  const resourcesPath = options.resourcesPath ?? process.resourcesPath ?? '';
  const appPath = options.appPath || path.resolve(__dirname, '../..');
  const repoRoot = options.repoRoot || (isPackaged ? '' : appPath);
  const version = options.version || readAppPackageVersion();
  const sourceDir = options.sourceDir || resolveBundledSkillsSourceDir({
    isPackaged,
    resourcesPath,
    appPath,
    repoRoot,
  });
  const targetDirs = Array.isArray(options.targetDirs) && options.targetDirs.length > 0
    ? options.targetDirs
    : detectLocalSkillTargets({
      homeDir: options.homeDir,
      env: options.env,
      repoRoot,
    });

  return syncSkillsTargetsAtomic({
    sourceDir,
    targetDirs,
    version,
    now: options.now,
    allowedRoots: options.allowedRoots,
    createMissingDir: options.createMissingDir === true,
  });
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
  const expectedVersion = options?.expectedVersion || readAppPackageVersion();
  const bundleDir = options?.bundleDir
    || (isPackaged
      ? path.join(resourcesPath || '', 'paperquay-mcp')
      : path.join(appPath, 'packaging', 'mcp'));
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
 *   appSettings?: { getPublic?: () => { settings?: { mcpAllowParallelWrite?: boolean } }, getPublicSettings?: () => { settings?: { mcpAllowParallelWrite?: boolean } } },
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

      const currentVersion = (typeof app?.getVersion === 'function' ? app.getVersion() : '') || readAppPackageVersion();
      const expectedToolNames = readRegisteredToolNames();
      const expectedToolNamesHash = computeToolNamesHash(expectedToolNames);
      const bundleDir = installedEntry
        ? path.dirname(installedEntry)
        : (isPackaged
          ? path.join(process.resourcesPath || '', 'paperquay-mcp')
          : path.join(appPath, 'packaging', 'mcp'));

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
          expectedVersion: currentVersion,
          expectedToolCount: expectedToolNames.length,
          expectedToolNames,
          expectedToolNamesHash,
          expectedEntry: baseConfig.entry,
          expectedCommand: baseConfig.command,
          expectedParallelWrite: mcpAllowParallelWrite,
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
  probeSystemNodeCachedAsync,
  probeSystemNodePath,
  probeSystemNodePathAsync,
  prepareMcpRuntimeDirectory,
  resolveInstalledCommand,
  resolveMcpRuntimeMount,
  shouldPrepareMcpRuntime,
  syncBundledSkills,
  syncMcpClientConfigs,
  updateCliPathRegistration,
};
