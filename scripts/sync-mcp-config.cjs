#!/usr/bin/env node
'use strict';

/**
 * 更新 Proma MCP 配置里 paperquay 条目的 description，使其带上当前版本与工具数。
 * 只改 description 一个字段，写前在同目录留 .bak-<timestamp> 备份。
 *
 * 用法：
 *   node scripts/sync-mcp-config.cjs --check
 *   node scripts/sync-mcp-config.cjs --config=C:/path/to/mcp.json
 *   node scripts/sync-mcp-config.cjs --proma-all [--check]
 *   node scripts/sync-mcp-config.cjs --init-proma=C:/workspace [--env-free] [--bundle-dir=DIR] [--data-dir=DIR]
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const PKG = require(path.join(REPO_ROOT, 'package.json'));
const { TOOLS } = require(path.join(REPO_ROOT, 'electron/mcp/mcpTools.cjs'));
const { resolveAppPaths } = require(path.join(REPO_ROOT, 'electron/mcp/knowledgeMcpService.cjs'));
const {
  createVerifiedFileBackup,
  detectExternalMcpClients,
  diagnoseMcpClientEntry,
  readPaperQuayConfigEntry,
  syncMcpClientConfigsAtomic,
  writeFileAtomically,
} = require(path.join(REPO_ROOT, 'electron/shared/mcpClientDiagnostics.cjs'));

function isExistingFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function parseArgs(argv) {
  const options = {
    check: false,
    promaAll: false,
    allClients: false,
    repairPaths: false,
    parallelWrite: false,
    configs: [],
    initProma: '',
    initPromaProvided: false,
    envFree: false,
    bundleDir: '',
    bundleDirProvided: false,
    dataDir: '',
    dataDirProvided: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--check') options.check = true;
    else if (arg === '--proma-all') options.promaAll = true;
    else if (arg === '--all-clients') options.allClients = true;
    else if (arg === '--repair-paths' || arg === '--fix-paths') options.repairPaths = true;
    else if (arg === '--parallel-write') options.parallelWrite = true;
    else if (arg === '--env-free') options.envFree = true;
    else if (arg === '--init-proma' && argv[index + 1] && !argv[index + 1].startsWith('--')) {
      options.initProma = argv[index + 1];
      options.initPromaProvided = true;
      index += 1;
    } else if (arg === '--init-proma' || arg.startsWith('--init-proma=')) {
      options.initProma = arg.startsWith('--init-proma=') ? arg.slice('--init-proma='.length) : '';
      options.initPromaProvided = true;
    } else if (arg === '--bundle-dir' && argv[index + 1] && !argv[index + 1].startsWith('--')) {
      options.bundleDir = argv[index + 1];
      options.bundleDirProvided = true;
      index += 1;
    } else if (arg === '--bundle-dir' || arg.startsWith('--bundle-dir=')) {
      options.bundleDir = arg.startsWith('--bundle-dir=') ? arg.slice('--bundle-dir='.length) : '';
      options.bundleDirProvided = true;
    } else if (arg === '--data-dir' && argv[index + 1] && !argv[index + 1].startsWith('--')) {
      options.dataDir = argv[index + 1];
      options.dataDirProvided = true;
      index += 1;
    } else if (arg === '--data-dir' || arg.startsWith('--data-dir=')) {
      options.dataDir = arg.startsWith('--data-dir=') ? arg.slice('--data-dir='.length) : '';
      options.dataDirProvided = true;
    } else if (arg === '--config' && argv[index + 1]) {
      options.configs.push(argv[index + 1]);
      index += 1;
    } else if (arg.startsWith('--config=')) {
      options.configs.push(arg.slice('--config='.length));
    }
  }
  return options;
}

function findCompanionAppExecutable(launcherPath, platform = process.platform) {
  const launcherDir = path.dirname(path.resolve(launcherPath));
  if (platform === 'win32') {
    const exe = path.resolve(launcherDir, '..', '..', 'PaperQuay.exe');
    return isExistingFile(exe) ? exe : null;
  }
  if (platform === 'darwin') {
    const exe = path.resolve(launcherDir, '..', '..', 'MacOS', 'PaperQuay');
    return isExistingFile(exe) ? exe : null;
  }
  for (const name of ['paperquay', 'PaperQuay']) {
    const exe = path.resolve(launcherDir, '..', '..', name);
    if (isExistingFile(exe)) return exe;
  }
  return null;
}

function resolveEnvFreeLauncher({ bundleDir = '', bundleDirProvided = false, repoRoot = REPO_ROOT, platform = process.platform } = {}) {
  const launcherName = platform === 'win32' ? 'paperquay-mcp.cmd' : 'paperquay-mcp.sh';
  const trimmedBundleDir = typeof bundleDir === 'string' ? bundleDir.trim() : '';

  if (bundleDirProvided && !trimmedBundleDir) {
    throw new Error(
      `--bundle-dir requires an installed resources/paperquay-mcp directory containing ${launcherName}.`,
    );
  }

  const assertRunnableInstalledLauncher = (candidate) => {
    const companionExe = findCompanionAppExecutable(candidate, platform);
    if (!companionExe) {
      throw new Error(
        `Env-free launcher ${candidate} is missing its companion PaperQuay executable (staging directories like packaging/mcp are not runnable). `
        + 'Refusing to write a dead MCP config: pass --bundle-dir <installed-app>/resources/paperquay-mcp or omit --env-free to use the source entry.',
      );
    }
    return candidate;
  };

  if (trimmedBundleDir) {
    const resolvedBundleDir = path.resolve(trimmedBundleDir);
    const candidates = [
      path.join(resolvedBundleDir, launcherName),
      path.join(resolvedBundleDir, 'paperquay-mcp', launcherName),
      path.join(resolvedBundleDir, 'resources', 'paperquay-mcp', launcherName),
    ];
    for (const candidate of candidates) {
      if (isExistingFile(candidate)) return assertRunnableInstalledLauncher(candidate);
    }
    throw new Error(
      `Env-free launcher ${launcherName} was not found under --bundle-dir (${resolvedBundleDir}). `
      + 'Refusing to write a dead MCP config: pass --bundle-dir <dir> pointing to an installed resources/paperquay-mcp directory.',
    );
  }

  const resolvedRoot = path.resolve(repoRoot);
  const installedCandidate = path.join(resolvedRoot, 'resources', 'paperquay-mcp', launcherName);
  if (isExistingFile(installedCandidate)) {
    return assertRunnableInstalledLauncher(installedCandidate);
  }
  throw new Error(
    `Env-free launcher ${launcherName} was not found in installed layout ${path.join(resolvedRoot, 'resources', 'paperquay-mcp')}. `
    + 'Refusing to write a dead MCP config: pass --bundle-dir <installed-app>/resources/paperquay-mcp (staging packaging/mcp is not runnable) or omit --env-free.',
  );
}

function resolveConfiguredDataDir({ dataDir = undefined, env = process.env } = {}) {
  if (dataDir === null) return '';
  if (typeof dataDir === 'string' && dataDir.trim()) {
    return path.resolve(dataDir.trim());
  }
  if (typeof env?.PAPERQUAY_DATA_DIR === 'string' && env.PAPERQUAY_DATA_DIR.trim()) {
    return path.resolve(env.PAPERQUAY_DATA_DIR.trim());
  }
  const resolved = resolveAppPaths().dataDir;
  return resolved ? path.resolve(resolved) : '';
}

function buildPaperQuayServerConfig({
  envFree = false,
  bundleDir = '',
  bundleDirProvided = false,
  dataDir = undefined,
  repoRoot = REPO_ROOT,
  platform = process.platform,
  env = process.env,
} = {}) {
  const resolvedDataDir = resolveConfiguredDataDir({ dataDir, env });
  const dataDirArgs = resolvedDataDir ? ['--data-dir', resolvedDataDir] : [];
  if (envFree) {
    const launcherPath = resolveEnvFreeLauncher({ bundleDir, bundleDirProvided, repoRoot, platform });
    if (platform === 'win32') {
      return {
        type: 'stdio',
        command: 'cmd.exe',
        args: ['/d', '/c', launcherPath, ...dataDirArgs],
        env: {},
        enabled: true,
      };
    }
    return {
      type: 'stdio',
      command: launcherPath,
      args: [...dataDirArgs],
      env: {},
      enabled: true,
    };
  }
  return {
    type: 'stdio',
    command: process.execPath,
    args: [path.join(repoRoot, 'bin', 'paperquay-mcp.cjs'), ...dataDirArgs],
    env: { ELECTRON_RUN_AS_NODE: '1' },
    enabled: true,
  };
}

/**
 * @param {{
 *   workspaceDir?: string,
 *   envFree?: boolean,
 *   bundleDir?: string,
 *   bundleDirProvided?: boolean,
 *   dataDir?: string | null,
 *   serverConfig?: Record<string, unknown>,
 *   now?: Date | number | string,
 *   repoRoot?: string,
 *   platform?: NodeJS.Platform,
 *   env?: NodeJS.ProcessEnv,
 * }} [options]
 */
function initPromaWorkspaceMcpConfig({
  workspaceDir = '',
  envFree = false,
  bundleDir = '',
  bundleDirProvided = false,
  dataDir = undefined,
  serverConfig = undefined,
  now = new Date(),
  repoRoot = REPO_ROOT,
  platform = process.platform,
  env = process.env,
} = {}) {
  if (typeof workspaceDir !== 'string' || !workspaceDir.trim()) throw new Error('--init-proma requires a workspace directory');
  const resolvedWorkspaceDir = path.resolve(workspaceDir);
  if (!fs.existsSync(resolvedWorkspaceDir) || !fs.statSync(resolvedWorkspaceDir).isDirectory()) {
    throw new Error(`Proma workspace directory does not exist: ${resolvedWorkspaceDir}`);
  }
  const configPath = path.join(resolvedWorkspaceDir, 'mcp.json');
  const hadExistingConfig = fs.existsSync(configPath);
  let config = { servers: {} };
  if (hadExistingConfig) {
    try {
      config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (error) {
      throw new Error(`Cannot parse ${configPath}: ${error.message}`);
    }
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error(`Invalid Proma config object: ${configPath}`);
    if (!config.servers || typeof config.servers !== 'object' || Array.isArray(config.servers)) config.servers = {};
  }
  // Resolve and validate the server entry before creating any backup or touching disk.
  const baseEntry = serverConfig
    ? { ...serverConfig }
    : buildPaperQuayServerConfig({ envFree, bundleDir, bundleDirProvided, dataDir, repoRoot, platform, env });
  const entry = {
    type: typeof baseEntry.type === 'string' && baseEntry.type ? baseEntry.type : 'stdio',
    ...baseEntry,
    enabled: typeof baseEntry.enabled === 'boolean' ? baseEntry.enabled : true,
    description: buildDescription(),
  };

  let backupPath = null;
  if (hadExistingConfig) {
    const backup = createVerifiedFileBackup(configPath, { now });
    backupPath = backup.backupPath;
  }
  config.servers.paperquay = entry;
  writeFileAtomically(configPath, `${JSON.stringify(config, null, 2)}\n`);
  return { configPath, backupPath, entry: config.servers.paperquay };
}

function buildDescription({ version = PKG.version, toolCount = TOOLS.length } = {}) {
  return `PaperQuay ${version} 本地文献库、混合 RAG、图谱邻域、图表块、笔记、Zotero 同步、引用导出与精读上下文（${toolCount} 工具）`;
}

function discoverPromaConfigs(homeDir = os.homedir()) {
  const root = path.join(homeDir, '.proma', 'agent-workspaces');
  if (!fs.existsSync(root)) return [];
  const results = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const configPath = path.join(root, entry.name, 'mcp.json');
    if (!fs.existsSync(configPath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (parsed?.servers?.paperquay) results.push(configPath);
    } catch {}
  }
  return results.sort();
}

function syncOneConfig(configPath, {
  check = false,
  description = buildDescription(),
  repairPaths = false,
  desiredConfig = null,
  allowParallelWrite = undefined,
  now = new Date(),
  expectedVersion = PKG.version,
  expectedToolCount = TOOLS.length,
} = {}) {
  if (!fs.existsSync(configPath)) {
    return { status: 'missing', configPath, message: `MCP config not found: ${configPath}` };
  }

  const parsedEntry = readPaperQuayConfigEntry(configPath);
  if (!parsedEntry) {
    const isJson = !configPath.toLowerCase().endsWith('.toml');
    if (isJson) {
      try {
        JSON.parse(fs.readFileSync(configPath, 'utf8'));
      } catch (error) {
        return { status: 'error', configPath, message: `Cannot parse ${configPath}: ${error.message}` };
      }
    }
    return { status: 'missing-entry', configPath, message: `No paperquay entry in ${configPath}; nothing changed.` };
  }

  const expectedEntry = desiredConfig
    ? (desiredConfig.args?.[0] || desiredConfig.command || '')
    : '';
  const diagnosis = diagnoseMcpClientEntry({
    label: path.basename(configPath),
    configPath,
    entry: parsedEntry,
    expectedVersion,
    expectedToolCount,
    expectedEntry: repairPaths ? expectedEntry : '',
    expectedCommand: repairPaths && desiredConfig ? desiredConfig.command : '',
    expectedParallelWrite: allowParallelWrite,
  });

  const descriptionStale = parsedEntry.format === 'proma-json' && parsedEntry.description !== description;
  const pathNeedsRepair = repairPaths && Boolean(desiredConfig) && (diagnosis.stalePath || diagnosis.needsSync);

  if (!descriptionStale && !pathNeedsRepair) {
    return { status: 'up-to-date', configPath, description };
  }

  if (check) {
    const reasons = [];
    if (descriptionStale) reasons.push(`description stale (current=${parsedEntry.description ?? '(none)'})`);
    if (pathNeedsRepair) reasons.push(...diagnosis.issues, ...diagnosis.warnings);
    return {
      status: 'stale',
      configPath,
      current: parsedEntry.description ?? '(none)',
      expected: description,
      stalePath: diagnosis.stalePath,
      reasons,
    };
  }

  const syncOutcome = syncMcpClientConfigsAtomic({
    targets: [{ configPath, format: parsedEntry.format }],
    desiredConfig: desiredConfig || {
      command: parsedEntry.command,
      args: parsedEntry.args,
      env: parsedEntry.env,
    },
    description,
    allowParallelWrite,
    now,
    descriptionOnly: !pathNeedsRepair && parsedEntry.format === 'proma-json',
  });
  const item = syncOutcome.results[0];
  if (!item || item.status === 'failed') {
    return { status: 'error', configPath, message: item?.error || `Failed to update ${configPath}` };
  }
  if (item.status === 'up-to-date') {
    return { status: 'up-to-date', configPath, description };
  }
  return { status: 'updated', configPath, backupPath: item.backupPath, description };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.initPromaProvided) {
    try {
      const result = initPromaWorkspaceMcpConfig({
        workspaceDir: args.initProma,
        envFree: args.envFree,
        bundleDir: args.bundleDir,
        bundleDirProvided: args.bundleDirProvided,
        dataDir: args.dataDirProvided ? args.dataDir : undefined,
      });
      console.log(`Initialized ${result.configPath}`);
      if (result.backupPath) console.log(`  Backup: ${result.backupPath}`);
      return;
    } catch (error) {
      console.error(error.message);
      process.exit(2);
    }
  }
  const description = buildDescription();
  const targets = args.configs.length > 0
    ? [...new Set(args.configs.map((item) => path.resolve(item)))]
    : args.allClients
      ? detectExternalMcpClients({ repoRoot: REPO_ROOT, includeWorkspaceMcp: true }).map((c) => c.configPath)
      : args.promaAll
        ? discoverPromaConfigs()
        : [path.resolve(REPO_ROOT, '..', 'mcp.json')];

  if (targets.length === 0) {
    console.error('No MCP config with a paperquay entry found.');
    process.exit(2);
  }

  let desiredConfig = null;
  if (args.repairPaths || args.bundleDirProvided || args.envFree) {
    try {
      desiredConfig = buildPaperQuayServerConfig({
        envFree: args.envFree,
        bundleDir: args.bundleDir,
        bundleDirProvided: args.bundleDirProvided,
        dataDir: args.dataDirProvided ? args.dataDir : undefined,
      });
    } catch (error) {
      console.error(error.message);
      process.exit(2);
    }
  }

  let hasStale = false;
  let hasError = false;

  for (const configPath of targets) {
    const result = syncOneConfig(configPath, {
      check: args.check,
      description,
      repairPaths: args.repairPaths || args.bundleDirProvided || args.allClients,
      desiredConfig,
      allowParallelWrite: args.parallelWrite ? true : undefined,
    });
    if (result.status === 'up-to-date') {
      console.log(`Up to date (${configPath}): ${result.description}`);
    } else if (result.status === 'updated') {
      console.log(`Updated ${result.configPath}`);
      if (result.backupPath) console.log(`  Backup: ${result.backupPath}`);
      console.log(`  ${result.description}`);
    } else if (result.status === 'stale') {
      hasStale = true;
      console.error(`Config is stale in ${result.configPath}`);
      if (Array.isArray(result.reasons) && result.reasons.length > 0) {
        for (const reason of result.reasons) console.error(`  - ${reason}`);
      } else {
        console.error(`  current:  ${result.current}`);
        console.error(`  expected: ${result.expected}`);
      }
    } else {
      hasError = true;
      console.error(result.message);
    }
  }

  if (hasError) process.exit(2);
  if (hasStale) process.exit(1);
}

if (require.main === module) main();

module.exports = {
  buildDescription,
  buildPaperQuayServerConfig,
  discoverPromaConfigs,
  initPromaWorkspaceMcpConfig,
  parseArgs,
  resolveConfiguredDataDir,
  resolveEnvFreeLauncher,
  syncOneConfig,
};
