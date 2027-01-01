#!/usr/bin/env node
'use strict';

/**
 * PaperQuay Standalone CLI Executable Entrypoint (`pq` -> `cli.cjs`).
 *
 * Runs identically under:
 * - System Node.js (>= 22.13 for built-in `node:sqlite`), and
 * - Packaged Electron binary with `ELECTRON_RUN_AS_NODE=1 PaperQuay.exe`.
 *
 * Performance & hygiene guarantees:
 * - Fast-paths `--version` / `-v` before loading catalog, MCP tools, or service.
 * - Lazily requires `PaperQuayKnowledgeService` only when an operation needs DB/runtime access.
 * - Supports `__internal-job-worker` detached async worker mode (D-CLI-1).
 * - Keeps stdout 100% pure for `--json` and `--jsonl` consumers; diagnostics go to stderr.
 */

const { CLI_EXIT_CODES } = require('../electron/core/operationCatalog.cjs');

/**
 * Verify Node.js runtime meets minimum `node:sqlite` requirement (22.13+).
 * @param {string} [nodeVersion]
 * @returns {boolean}
 */
function isSupportedNodeVersion(nodeVersion = process.versions.node) {
  const [major = 0, minor = 0] = String(nodeVersion || '')
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0);
  return major > 22 || (major === 22 && minor >= 13);
}

/**
 * Read package.json version without loading any heavy runtime module.
 * @returns {string}
 */
function readPackageVersion() {
  try {
    const pkg = require('../package.json');
    return typeof pkg?.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * Flush stdout cleanly before terminating process.
 * @returns {Promise<void>}
 */
function flushStdout() {
  return new Promise((resolve) => {
    if (!process.stdout.writable || process.stdout.destroyed) {
      resolve();
      return;
    }
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, 300);
    timer.unref?.();
    try {
      process.stdout.write('', done);
    } catch {
      done();
    }
  });
}

/**
 * Check if argv is a pure `--version` / `-v` / `version` query that can bypass
 * catalog construction entirely for near-instant cold start.
 * @param {readonly string[]} argv
 * @returns {{ matched: boolean; json: boolean; jsonl: boolean }}
 */
function detectVersionFastPath(argv) {
  if (!Array.isArray(argv) || argv.length === 0) {
    return { matched: false, json: false, jsonl: false };
  }
  let hasVersion = false;
  let json = false;
  let jsonl = false;
  for (const token of argv) {
    if (token === '-v' || token === '--version' || token === 'version') {
      hasVersion = true;
    } else if (token === '--json' || token === '--format=json') {
      json = true;
    } else if (token === '--jsonl' || token === '--format=jsonl') {
      jsonl = true;
    } else {
      return { matched: false, json: false, jsonl: false };
    }
  }
  if (!hasVersion || (json && jsonl)) {
    return { matched: false, json: false, jsonl: false };
  }
  return { matched: true, json, jsonl };
}

/**
 * Main entrypoint for `bin/paperquay-cli.cjs`.
 * @param {readonly string[]} [argv]
 * @returns {Promise<number>}
 */
async function main(argv = process.argv.slice(2)) {
  if (!isSupportedNodeVersion()) {
    process.stderr.write(
      `PaperQuay CLI requires Node.js 22.13 or newer (node:sqlite). Current version: ${process.versions.node}.\n`
      + 'Install a newer Node.js or invoke the app-bundled pq wrapper (ELECTRON_RUN_AS_NODE=1).\n',
    );
    return CLI_EXIT_CODES.ERROR;
  }

  // Rewrite process title under ELECTRON_RUN_AS_NODE so Linux/macOS pgrep -x PaperQuay
  // never mistakes the CLI process for a running desktop app instance.
  try {
    process.title = 'paperquay-cli';
  } catch {
    // Some platforms do not permit process.title mutation.
  }

  const args = Array.isArray(argv) ? argv.map((item) => String(item)) : [];

  // Fast path: `--version` / `-v` / `version` without loading catalog or domain modules.
  const versionFast = detectVersionFastPath(args);
  if (versionFast.matched) {
    const version = readPackageVersion();
    if (versionFast.json) {
      process.stdout.write(`${JSON.stringify({ ok: true, command: 'version', data: { version } })}\n`);
    } else if (versionFast.jsonl) {
      const ts = new Date().toISOString();
      process.stdout.write(`${JSON.stringify({ type: 'started', timestamp: ts, payload: { command: 'version' } })}\n`);
      process.stdout.write(`${JSON.stringify({ type: 'result', timestamp: ts, payload: { ok: true, command: 'version', data: { version } } })}\n`);
    } else {
      process.stdout.write(`${version}\n`);
    }
    await flushStdout();
    return CLI_EXIT_CODES.OK;
  }

  // Internal detached background worker mode (D-CLI-1).
  if (args[0] === '__internal-job-worker') {
    const {
      parseInternalWorkerArgs,
      runDetachedCliAsyncWorker,
    } = require('../electron/cli/asyncWorker.cjs');
    const parsedWorker = parseInternalWorkerArgs(args.slice(1));
    const workerOutcome = await runDetachedCliAsyncWorker({
      jobId: parsedWorker.jobId,
      dataDir: parsedWorker.dataDir,
    });
    await flushStdout();
    return workerOutcome.exitCode;
  }

  const { buildUnifiedCatalog } = require('../electron/core/buildUnifiedCatalog.cjs');
  const { runCli } = require('../electron/cli/cliAdapter.cjs');

  const catalog = buildUnifiedCatalog();
  const outcome = await runCli(args, {
    catalog,
    entryPath: __filename,
    serviceFactory: ({ dataDir, allowParallelWrite }) => {
      const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
      return new PaperQuayKnowledgeService({
        dataDir,
        ...(typeof allowParallelWrite === 'boolean' ? { allowParallelWrite } : {}),
      });
    },
    stdout: process.stdout,
    stderr: process.stderr,
    stdin: process.stdin,
    signalTarget: process,
  });

  await flushStdout();
  return outcome.exitCode;
}

if (require.main === module) {
  main()
    .then((exitCode) => {
      process.exit(exitCode);
    })
    .catch((error) => {
      process.stderr.write(`PaperQuay CLI fatal error: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(CLI_EXIT_CODES.ERROR);
    });
}

module.exports = {
  detectVersionFastPath,
  isSupportedNodeVersion,
  main,
};
