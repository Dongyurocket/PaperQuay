import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, '..');

const {
  LIVING_DOC_VERSION_RULES,
  bumpVersion,
  checkVersionConsistency,
} = require('../scripts/bump-version.cjs');
const { TOOL_ANNOTATIONS, TOOLS } = require('../electron/mcp/mcpTools.cjs');

test('living docs, package-lock.json, and CHANGELOG.md versions stay in sync with package.json', () => {
  const report = checkVersionConsistency(repoRoot);
  assert.deepEqual(
    report.problems,
    [],
    `Version drift detected (expected v${report.expectedVersion}):\n${report.problems.join('\n')}`,
  );

  const cli = spawnSync(process.execPath, [path.join(repoRoot, 'scripts', 'bump-version.cjs'), '--check'], {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(cli.status, 0, cli.stderr || cli.stdout);
});

test('mcp-agent-flow.md tool tables, read/write counts, and domain module count match source of truth', () => {
  const flowDoc = fs.readFileSync(path.join(repoRoot, 'docs', 'architecture', 'mcp-agent-flow.md'), 'utf8');
  const readOnlyTools = TOOLS.filter((t: { name: string }) => TOOL_ANNOTATIONS[t.name]?.readOnlyHint === true).map((t: { name: string }) => t.name);
  const writeTools = TOOLS.filter((t: { name: string }) => TOOL_ANNOTATIONS[t.name]?.readOnlyHint !== true).map((t: { name: string }) => t.name);

  assert.match(flowDoc, new RegExp(`###\\s*3\\.1\\s*只读工具[（(]${readOnlyTools.length}\\s*个[）)]`));
  assert.match(flowDoc, new RegExp(`###\\s*3\\.2\\s*写入工具[（(]${writeTools.length}\\s*个[）)]`));

  const missingTools = TOOLS
    .map((t: { name: string }) => t.name)
    .filter((name: string) => !flowDoc.includes(`| \`${name}\` |`));
  assert.deepEqual(missingTools, [], `docs/architecture/mcp-agent-flow.md missing tool row(s): ${missingTools.join(', ')}`);

  const domainFiles = fs.readdirSync(path.join(repoRoot, 'electron', 'mcp', 'domains'))
    .filter((file) => file.endsWith('.cjs'))
    .sort();
  assert.match(
    flowDoc,
    new RegExp(`${domainFiles.length}\\s*个领域模块`),
    `docs/architecture/mcp-agent-flow.md §9 domain module count must match electron/mcp/domains/*.cjs (${domainFiles.length})`,
  );
  for (const domainFile of domainFiles) {
    assert.ok(flowDoc.includes(`\`${domainFile}\``), `docs/architecture/mcp-agent-flow.md §9 missing domain module ${domainFile}`);
  }
});

test('scripts/bump-version.cjs catches drift on a stale copy and updates all targets idempotently', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pq-bump-version-'));
  try {
    const filesToCopy = [
      'package.json',
      'package-lock.json',
      'CHANGELOG.md',
      ...LIVING_DOC_VERSION_RULES.map((rule: { file: string }) => rule.file),
    ];
    for (const rel of filesToCopy) {
      const src = path.join(repoRoot, rel);
      const dest = path.join(tmpRoot, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest);
    }

    // Prove red: corrupt README_EN.md version badge and confirm checkVersionConsistency catches it.
    const readmeEnPath = path.join(tmpRoot, 'README_EN.md');
    fs.writeFileSync(
      readmeEnPath,
      fs.readFileSync(readmeEnPath, 'utf8').replace(/version-v[0-9.]+/, 'version-v0.0.1'),
      'utf8',
    );
    const redReport = checkVersionConsistency(tmpRoot);
    assert.equal(redReport.ok, false);
    assert.ok(redReport.problems.some((p: string) => p.includes('README_EN.md')));

    // Bump to 9.9.9, add matching CHANGELOG heading, and confirm green + idempotency.
    const first = bumpVersion('9.9.9', { root: tmpRoot, date: '2026-12-31' });
    assert.ok(first.results.every((entry: { changed: boolean }) => entry.changed));

    const changelogPath = path.join(tmpRoot, 'CHANGELOG.md');
    fs.writeFileSync(
      changelogPath,
      `# 更新日志\n\n## [9.9.9] - 2026-12-31\n\n- test\n`,
      'utf8',
    );

    const greenReport = checkVersionConsistency(tmpRoot);
    assert.deepEqual(greenReport.problems, []);

    const second = bumpVersion('9.9.9', { root: tmpRoot, date: '2026-12-31' });
    assert.deepEqual(
      second.results.filter((entry: { changed: boolean }) => entry.changed),
      [],
      'Second bumpVersion run to the same version/date must be a no-op (idempotent)',
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
});
