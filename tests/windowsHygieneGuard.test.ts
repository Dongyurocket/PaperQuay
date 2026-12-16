import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, '..');
const {
  isWithinRealRoot,
  safeRealpathSync,
} = require('../electron/shared/pathUtils.cjs');

function walkFiles(dir: string, extensions: string[]): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(fullPath, extensions));
    } else if (entry.isFile() && extensions.some((ext) => entry.name.endsWith(ext))) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

test('static guard: electron production modules must use safeRealpathSync / realpathSync.native instead of bare fs.realpathSync(', () => {
  const allowedImplementations = new Set([
    path.resolve(repoRoot, 'electron', 'shared', 'pathUtils.cjs'),
    path.resolve(repoRoot, 'electron', 'backend', 'pathPolicy.cjs'),
  ]);
  const violations: string[] = [];

  for (const fullPath of walkFiles(path.join(repoRoot, 'electron'), ['.cjs'])) {
    if (allowedImplementations.has(path.resolve(fullPath))) continue;
    const lines = fs.readFileSync(fullPath, 'utf8').replace(/\r\n/g, '\n').split('\n');
    const rel = path.relative(repoRoot, fullPath).replace(/\\/g, '/');
    lines.forEach((line, index) => {
      // Allow explicit `fs.realpathSync.native ? ... : fs.realpathSync(...)` fallbacks on the same line,
      // but reject bare `fs.realpathSync(` calls that skip `.native`.
      if (/\bfs\.realpathSync\s*\(/.test(line) && !line.includes('fs.realpathSync.native')) {
        violations.push(`${rel}:${index + 1}`);
      }
    });
  }

  assert.deepEqual(
    violations,
    [],
    `Bare fs.realpathSync( found in: ${violations.join(', ')}. Use safeRealpathSync() from electron/shared/pathUtils.cjs (prefers fs.realpathSync.native for Windows 8.3 short-path safety).`,
  );
});

test('static guard: source-assertion tests calling readFileSync(...).split("\\n") must normalize CRLF first', () => {
  const violations: string[] = [];
  const thisFile = path.resolve(import.meta.filename);

  for (const fullPath of walkFiles(path.join(repoRoot, 'tests'), ['.ts', '.mjs'])) {
    if (path.resolve(fullPath) === thisFile) continue;
    const source = fs.readFileSync(fullPath, 'utf8');
    const lines = source.replace(/\r\n/g, '\n').split('\n');
    lines.forEach((line, index) => {
      if (/\breadFileSync\([^)]*\)\.split\(\s*['"]\\n['"]\s*\)/.test(line)) {
        const rel = path.relative(repoRoot, fullPath).replace(/\\/g, '/');
        violations.push(`${rel}:${index + 1}`);
      }
    });
  }

  assert.deepEqual(
    violations,
    [],
    `CRLF-fragile readFileSync(...).split('\\n') found at: ${violations.join(', ')}. Normalize via .replace(/\\r\\n/g, '\\n').split('\\n') or .split(/\\r?\\n/).`,
  );
});

test('safeRealpathSync & isWithinRealRoot enforce containment with Windows case-insensitivity', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pq-pathutils-'));
  try {
    const managed = path.join(tmpRoot, 'Managed');
    const nested = path.join(managed, 'SubDir');
    const outside = path.join(tmpRoot, 'Outside');
    fs.mkdirSync(nested, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    const insideFile = path.join(nested, 'paper.pdf');
    const outsideFile = path.join(outside, 'other.pdf');
    fs.writeFileSync(insideFile, 'pdf');
    fs.writeFileSync(outsideFile, 'pdf');

    assert.equal(safeRealpathSync(insideFile), fs.realpathSync.native(insideFile));
    assert.equal(isWithinRealRoot(insideFile, managed), true);
    assert.equal(isWithinRealRoot(insideFile, managed, { strict: true }), true);
    assert.equal(isWithinRealRoot(managed, managed, { strict: false }), true);
    assert.equal(isWithinRealRoot(managed, managed, { strict: true }), false);
    assert.equal(isWithinRealRoot(outsideFile, managed), false);
    assert.equal(isWithinRealRoot(path.join(managed, 'missing.pdf'), managed), false);

    if (process.platform === 'win32') {
      assert.equal(isWithinRealRoot(insideFile.toUpperCase(), managed.toLowerCase(), { strict: true }), true);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
});

test('backupImport old-data deletion configures Windows retry options on fs.rmSync', () => {
  const source = fs.readFileSync(path.join(repoRoot, 'electron', 'backend', 'backupImport.cjs'), 'utf8');
  assert.match(
    source,
    /fs\.rmSync\(target,\s*\{\s*recursive:\s*true,\s*force:\s*true,\s*maxRetries:\s*\d+,\s*retryDelay:\s*\d+\s*\}\)/,
    'backupImport.cjs deleteOldData must set maxRetries and retryDelay on fs.rmSync for Windows file-lock resilience',
  );
});
