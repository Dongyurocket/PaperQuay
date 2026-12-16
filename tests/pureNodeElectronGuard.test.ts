import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const repoRoot = path.resolve(import.meta.dirname, '..');

function walkCjsFiles(dir: string): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkCjsFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.cjs')) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

function collectGuardTargets(): string[] {
  const targets = [
    ...walkCjsFiles(path.join(repoRoot, 'electron', 'backend')),
    ...walkCjsFiles(path.join(repoRoot, 'electron', 'shared')),
    ...walkCjsFiles(path.join(repoRoot, 'electron', 'mcp')),
    ...walkCjsFiles(path.join(repoRoot, 'src', 'shared')),
  ];
  const localPdfProtocol = path.join(repoRoot, 'electron', 'localPdfProtocol.cjs');
  if (fs.existsSync(localPdfProtocol)) {
    targets.push(localPdfProtocol);
  }
  return targets.sort();
}

test('static guard: backend/shared/mcp modules must use getElectronModule() instead of raw require("electron")', () => {
  const allowedOwner = path.resolve(repoRoot, 'electron', 'shared', 'electronRuntime.cjs');
  const violations: string[] = [];

  for (const fullPath of collectGuardTargets()) {
    if (path.resolve(fullPath) === allowedOwner) continue;
    const source = fs.readFileSync(fullPath, 'utf8');
    if (/\brequire\s*\(\s*['"]electron['"]\s*\)/.test(source)) {
      const rel = path.relative(repoRoot, fullPath).replace(/\\/g, '/');
      violations.push(rel);
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Raw require('electron') found outside electron/shared/electronRuntime.cjs: ${violations.join(', ')}. Use getElectronModule() from electron/shared/electronRuntime.cjs instead.`,
  );
});

test('runtime guard: every backend/shared/mcp module loads cleanly under pure Node + ELECTRON_RUN_AS_NODE=1 when electron cannot resolve', () => {
  // Worker-thread entry points assert `worker_threads.parentPort` on load; they
  // are still covered by the static require('electron') guard above.
  const workerThreadEntries = new Set([
    path.resolve(repoRoot, 'electron', 'backend', 'backupDatabaseWorker.cjs'),
    path.resolve(repoRoot, 'electron', 'backend', 'ragWorker.cjs'),
  ]);
  const targets = collectGuardTargets().filter((file) => !workerThreadEntries.has(path.resolve(file)));
  assert.ok(targets.length >= 60, `expected >= 60 guard target modules, got ${targets.length}`);

  const script = `
    const Module = require('node:module');
    const origResolve = Module._resolveFilename;
    Module._resolveFilename = function patchedResolve(request, parent, isMain, options) {
      if (request === 'electron') {
        const err = new Error('Simulated missing electron binary in pure Node');
        err.code = 'MODULE_NOT_FOUND';
        throw err;
      }
      return origResolve.call(this, request, parent, isMain, options);
    };
    const files = JSON.parse(process.env.PQ_GUARD_FILES || '[]');
    const failures = [];
    for (const file of files) {
      try {
        require(file);
      } catch (error) {
        failures.push({ file, message: error && error.stack ? error.stack : String(error) });
      }
    }
    if (failures.length > 0) {
      console.error(JSON.stringify(failures, null, 2));
      process.exit(1);
    }
    console.log(JSON.stringify({ loaded: files.length }));
  `;

  const result = spawnSync(process.execPath, ['-e', script], {
    cwd: repoRoot,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      PQ_GUARD_FILES: JSON.stringify(targets),
    },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000,
  });

  assert.equal(
    result.status,
    0,
    `Pure Node require guard failed (exit ${result.status}):\n${result.stderr || result.stdout}`,
  );
  const parsed = JSON.parse(result.stdout.trim());
  assert.equal(parsed.loaded, targets.length);
});
