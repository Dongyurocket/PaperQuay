const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
const {
  MCP_BUNDLE_CLI_OUT_FILE,
  MCP_BUNDLE_OUT_FILE,
  MCP_BUNDLE_WORKER_OUT_FILE,
  createMcpBundleOptions,
  createMcpCliBundleOptions,
  createMcpWorkerBundleOptions,
  hasMcpCliEntry,
  resolveMcpBundlePaths,
} = require('./bundleMcpConfig.cjs');
const { collectSourceFilesFromMetafiles, writeMcpBundleManifest } = require('../electron/mcpBundleManifest.cjs');

const projectRoot = resolveMcpBundlePaths().root;

/**
 * Ensure esbuild never statically inlines pdfjs-dist into server.cjs / ragWorker.cjs / cli.cjs.
 * @param {string} label
 * @param {{ inputs?: Record<string, unknown> } | undefined} metafile
 */
function assertNoPdfJsInlined(label, metafile) {
  const inputs = Object.keys(metafile?.inputs ?? {});
  const inlined = inputs.filter((input) => /(?:^|[\\/])node_modules[\\/]pdfjs-dist(?:[\\/]|$)/i.test(input));
  if (inlined.length > 0) {
    throw new Error(
      `Forbidden static pdfjs-dist inline detected in ${label}: ${inlined.slice(0, 5).join(', ')}`,
    );
  }
}

function copyIfExists(source, target) {
  if (!fs.existsSync(source)) return false;
  fs.cpSync(source, target, { recursive: true, dereference: true });
  return true;
}

function copySqliteVec(targetNodeModules) {
  const sourceRoot = path.join(projectRoot, 'node_modules');
  const names = fs.readdirSync(sourceRoot).filter((name) => name === 'sqlite-vec' || name.startsWith('sqlite-vec-'));
  fs.mkdirSync(targetNodeModules, { recursive: true });
  for (const name of names) {
    copyIfExists(path.join(sourceRoot, name), path.join(targetNodeModules, name));
  }
  return names;
}

/**
 * Bundle the stdio server into packaging/mcp by default. Tests pass `outDir` to
 * build into a temporary directory with identical options.
 * @param {{ outDir?: string }} [args]
 */
async function bundleMcp({ outDir } = {}) {
  const defaultPaths = resolveMcpBundlePaths();
  const targetOutDir = outDir ? path.resolve(outDir) : defaultPaths.outDir;

  fs.rmSync(targetOutDir, { recursive: true, force: true });
  fs.mkdirSync(targetOutDir, { recursive: true });

  const mainResult = await esbuild.build(createMcpBundleOptions({ outDir: targetOutDir }));
  assertNoPdfJsInlined(MCP_BUNDLE_OUT_FILE, mainResult.metafile);
  // D3-2：MCP 的 ragWorkerHost 以 __dirname/ragWorker.cjs 启动 worker；
  // 安装版必须把 worker 与 server.cjs 放在同一目录，并让它自带依赖闭包。
  const workerResult = await esbuild.build(createMcpWorkerBundleOptions({ outDir: targetOutDir }));
  assertNoPdfJsInlined(MCP_BUNDLE_WORKER_OUT_FILE, workerResult.metafile);

  /** @type {Array<{ inputs: Record<string, unknown> } | undefined>} */
  const metafiles = [mainResult.metafile, workerResult.metafile];
  let cliEntryPath = null;
  if (hasMcpCliEntry(projectRoot)) {
    const cliResult = await esbuild.build(createMcpCliBundleOptions({ outDir: targetOutDir }));
    assertNoPdfJsInlined(MCP_BUNDLE_CLI_OUT_FILE, cliResult.metafile);
    metafiles.push(cliResult.metafile);
    cliEntryPath = path.join(targetOutDir, MCP_BUNDLE_CLI_OUT_FILE);
  }

  const sqlitePackages = copySqliteVec(path.join(targetOutDir, 'node_modules'));
  if (!sqlitePackages.includes('sqlite-vec')) {
    throw new Error('sqlite-vec was not found in node_modules');
  }

  fs.writeFileSync(
    path.join(targetOutDir, 'paperquay-mcp.cmd'),
    '@echo off\r\nsetlocal\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n"%~dp0..\\..\\PaperQuay.exe" "%~dp0server.cjs" %*\r\n',
    'utf8',
  );
  const shellLauncher = [
    '#!/bin/sh',
    'SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"',
    'if [ -d "$SCRIPT_DIR/../../MacOS" ]; then',
    '  APP_BIN="$SCRIPT_DIR/../../MacOS/PaperQuay"',
    'else',
    '  APP_BIN="$SCRIPT_DIR/../../paperquay"',
    '  if [ ! -x "$APP_BIN" ]; then APP_BIN="$SCRIPT_DIR/../../PaperQuay"; fi',
    'fi',
    'exec env ELECTRON_RUN_AS_NODE=1 "$APP_BIN" "$SCRIPT_DIR/server.cjs" "$@"',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(targetOutDir, 'paperquay-mcp.sh'), shellLauncher, 'utf8');
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(path.join(targetOutDir, 'paperquay-mcp.sh'), 0o755);
    } catch {
      // Some development filesystems do not support executable mode bits.
    }
  }

  // D3-13：记录源入口/产物 hash 与工具数，afterPack 校验 stale bundle。
  const sourceFiles = collectSourceFilesFromMetafiles(projectRoot, metafiles);
  const manifest = writeMcpBundleManifest({ root: projectRoot, outDir: targetOutDir, sourceFiles });

  return {
    outDir: targetOutDir,
    entry: path.join(targetOutDir, MCP_BUNDLE_OUT_FILE),
    workerEntry: path.join(targetOutDir, MCP_BUNDLE_WORKER_OUT_FILE),
    ...(cliEntryPath ? { cliEntry: cliEntryPath } : {}),
    manifest,
    sqlitePackages,
  };
}

if (require.main === module) {
  bundleMcp()
    .then((result) => {
      console.log(`PaperQuay MCP bundle: ${result.entry}`);
      if (result.cliEntry) {
        console.log(`PaperQuay CLI bundle: ${result.cliEntry}`);
      }
      console.log(`sqlite-vec packages: ${result.sqlitePackages.join(', ')}`);
    })
    .catch((error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    });
}

module.exports = { bundleMcp };
