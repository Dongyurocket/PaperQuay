const { spawn } = require('node:child_process');

const DEFAULT_ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/';
const DEFAULT_ELECTRON_BUILDER_BINARIES_MIRROR = 'https://npmmirror.com/mirrors/electron-builder-binaries/';

/**
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @returns {boolean}
 */
function isCiEnvironment(env = process.env) {
  const raw = String(env?.CI ?? '').trim().toLowerCase();
  if (!raw) return false;
  return !['false', '0', 'no', 'off'].includes(raw);
}

/**
 * @param {string[]} [args]
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @returns {Record<string, string>}
 */
function resolveBuildMirrorEnv(args = process.argv.slice(2), env = process.env) {
  const hasTarget = (targets) =>
    args.some((arg) => targets.some((target) => arg === target || arg.startsWith(`${target}=`)));
  const isMacOnlyBuild = hasTarget(['-m', '--mac', '--macos']) && !hasTarget(['-w', '--win', '--windows', '-l', '--linux']);
  const shouldUseDefaultMirrors = !isMacOnlyBuild && !isCiEnvironment(env);

  /** @type {Record<string, string>} */
  const mirrorEnv = {
    CSC_IDENTITY_AUTO_DISCOVERY: env.CSC_IDENTITY_AUTO_DISCOVERY || 'false',
  };

  /**
   * @param {string} primaryName
   * @param {string} npmConfigName
   * @param {string} defaultValue
   */
  function setMirrorEnv(primaryName, npmConfigName, defaultValue) {
    const value = env[primaryName] || env[npmConfigName] || (shouldUseDefaultMirrors ? defaultValue : '');
    if (!value) return;

    mirrorEnv[primaryName] = value;
    mirrorEnv[npmConfigName] = value;
  }

  setMirrorEnv('ELECTRON_MIRROR', 'npm_config_electron_mirror', DEFAULT_ELECTRON_MIRROR);
  setMirrorEnv(
    'ELECTRON_BUILDER_BINARIES_MIRROR',
    'npm_config_electron_builder_binaries_mirror',
    DEFAULT_ELECTRON_BUILDER_BINARIES_MIRROR,
  );

  return mirrorEnv;
}

/**
 * @param {string | undefined} nodeOptions
 * @returns {string}
 */
function withNoDeprecationWarning(nodeOptions) {
  const value = (nodeOptions || '').trim();

  if (value.split(/\s+/).includes('--no-deprecation')) {
    return value;
  }

  return `${value} --no-deprecation`.trim();
}

/**
 * @param {string[]} [args]
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @returns {NodeJS.ProcessEnv}
 */
function createBuildSpawnEnv(args = process.argv.slice(2), env = process.env) {
  return {
    ...env,
    ...resolveBuildMirrorEnv(args, env),
    NODE_OPTIONS: withNoDeprecationWarning(env.NODE_OPTIONS),
  };
}

/**
 * @param {string[]} [args]
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 */
async function main(args = process.argv.slice(2), env = process.env) {
  // 直接调用本脚本（而非 npm run build）时也要保证打包内容里的 preload bundle 是最新的。
  const { bundlePreload } = require('../scripts/bundle-preload.cjs');
  await bundlePreload();

  const { bundleMcp } = require('../scripts/bundle-mcp.cjs');
  await bundleMcp();

  const child = spawn(process.execPath, [require.resolve('electron-builder/out/cli/cli.js'), ...args], {
    stdio: 'inherit',
    env: createBuildSpawnEnv(args, env),
  });

  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }

    process.exit(code ?? 1);
  });
}

module.exports = {
  DEFAULT_ELECTRON_MIRROR,
  DEFAULT_ELECTRON_BUILDER_BINARIES_MIRROR,
  isCiEnvironment,
  resolveBuildMirrorEnv,
  createBuildSpawnEnv,
  withNoDeprecationWarning,
};

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack || error.message : error);
    process.exit(1);
  });
}
