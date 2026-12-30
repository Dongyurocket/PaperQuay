#!/usr/bin/env node
'use strict';

/**
 * PaperQuay Standalone CLI Executable Entrypoint (`pq` -> `cli.cjs`).
 *
 * Runs identically under:
 * - System Node.js (>= 22.13 for built-in `node:sqlite`), and
 * - Packaged Electron binary with `ELECTRON_RUN_AS_NODE=1 PaperQuay.exe`.
 *
 * Keeps stdout 100% pure for `--json` and `--jsonl` consumers; all startup
 * diagnostics go strictly to stderr.
 */

const { CLI_EXIT_CODES } = require('../electron/core/operationCatalog.cjs');
const { buildUnifiedCatalog } = require('../electron/core/buildUnifiedCatalog.cjs');
const { runCli } = require('../electron/cli/cliAdapter.cjs');
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');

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

  const catalog = buildUnifiedCatalog();
  const outcome = await runCli(argv, {
    catalog,
    serviceFactory: ({ dataDir, allowParallelWrite }) => new PaperQuayKnowledgeService({
      dataDir,
      ...(typeof allowParallelWrite === 'boolean' ? { allowParallelWrite } : {}),
    }),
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
  isSupportedNodeVersion,
  main,
};
