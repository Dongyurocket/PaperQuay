import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { stop as stopEsbuild } from 'esbuild';

test.after(stopEsbuild);

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, '..');
const doctorScriptPath = path.join(repoRoot, 'scripts', 'mcp-doctor.cjs');
const syncScriptPath = path.join(repoRoot, 'scripts', 'sync-mcp-config.cjs');
const pkg = require('../package.json');
const { TOOLS } = require('../electron/mcp/mcpTools.cjs');
const { bundleMcp } = require('../scripts/bundle-mcp.cjs');
const {
  checkDocsVersionHeader,
  checkNotesFtsIndex,
  checkRepoMcpBundle,
  inspectMcpConfigEntry,
  parseCodexPaperQuayEntry,
  readPaperQuayConfigEntry,
} = require('../scripts/mcp-doctor.cjs');
const {
  buildPaperQuayServerConfig,
  initPromaWorkspaceMcpConfig,
} = require('../scripts/sync-mcp-config.cjs');
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');

function sha256(filePath: string) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function makeBundle(root: string, version: string, { withCompanionApp = true } = {}) {
  const bundleDir = path.join(root, 'resources', 'paperquay-mcp');
  mkdirSync(path.join(bundleDir, 'node_modules', 'sqlite-vec'), { recursive: true });
  writeFileSync(path.join(bundleDir, 'server.cjs'), 'server');
  writeFileSync(path.join(bundleDir, 'ragWorker.cjs'), 'worker');
  writeFileSync(path.join(bundleDir, 'node_modules', 'sqlite-vec', 'package.json'), '{}');
  writeFileSync(path.join(bundleDir, 'paperquay-mcp.cmd'), '@echo off\r\n"%~dp0..\\..\\PaperQuay.exe" "%~dp0server.cjs" %*\r\n');
  writeFileSync(path.join(bundleDir, 'paperquay-mcp.sh'), '#!/bin/sh\nexec "$(dirname "$0")/../../paperquay" "$(dirname "$0")/server.cjs" "$@"\n');
  if (withCompanionApp) {
    writeFileSync(path.join(root, 'PaperQuay.exe'), 'exe');
    writeFileSync(path.join(root, 'paperquay'), 'elf');
  }
  writeFileSync(path.join(bundleDir, 'bundle-manifest.json'), JSON.stringify({
    schemaVersion: 2,
    name: 'paperquay-mcp',
    version,
    runtimeEntry: 'server.cjs',
    workerFile: 'ragWorker.cjs',
    serverSha256: sha256(path.join(bundleDir, 'server.cjs')),
    workerSha256: sha256(path.join(bundleDir, 'ragWorker.cjs')),
    toolCount: TOOLS.length,
  }));
  return bundleDir;
}

function makeNotesDb(dataDir: string, mode: 'healthy' | 'stale' | 'dangling') {
  mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'paperquay-notes.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE notes (id TEXT PRIMARY KEY, deleted_at TEXT, title TEXT, content_text TEXT, excerpt TEXT);
    CREATE VIRTUAL TABLE notes_fts USING fts5(note_id UNINDEXED, title, content_text, excerpt);`);
  db.prepare('INSERT INTO notes (id, deleted_at, title, content_text, excerpt) VALUES (?, NULL, ?, ?, ?)').run('live-1', 'One', 'body', '');
  db.prepare('INSERT INTO notes (id, deleted_at, title, content_text, excerpt) VALUES (?, NULL, ?, ?, ?)').run('live-2', 'Two', 'body', '');
  if (mode === 'healthy') {
    db.exec("INSERT INTO notes_fts SELECT id, title, content_text, excerpt FROM notes");
  } else if (mode === 'stale') {
    db.prepare("INSERT INTO notes_fts VALUES (?, ?, ?, ?)").run('live-1', 'One', 'body', '');
  } else {
    db.prepare("INSERT INTO notes_fts VALUES (?, ?, ?, ?)").run('live-1', 'One', 'body', '');
    db.prepare("INSERT INTO notes_fts VALUES (?, ?, ?, ?)").run('dangling', 'Dangling', 'body', '');
  }
  db.close();
  return dbPath;
}

test('mcp-doctor verifies env-free launchers exist on disk, fails when missing, and hints on bare node', () => {
  const tmpRoot = mkdtempSync(path.join(tmpdir(), 'paperquay-mcp-'));
  try {
    const missingCmdPath = path.join(tmpRoot, 'missing-dir', 'paperquay-mcp.cmd');
    const missingCmdResult = inspectMcpConfigEntry('missing-cmd', path.join(tmpRoot, 'mcp.json'), {
      command: 'cmd.exe', args: ['/d', '/c', missingCmdPath], env: {},
    }, { expectedVersion: '0.5.5', expectedToolCount: 39 });
    assert.equal(missingCmdResult.level, 'FAIL');
    assert.match(missingCmdResult.detail, /launcher missing:/);
    assert.doesNotMatch(missingCmdResult.detail, /source entry/);

    const missingShPath = path.join(tmpRoot, 'missing-dir', 'paperquay-mcp.sh');
    const missingShResult = inspectMcpConfigEntry('missing-sh', path.join(tmpRoot, 'mcp.json'), {
      command: missingShPath, args: ['--data-dir', tmpRoot], env: {},
    }, { expectedVersion: '0.5.5', expectedToolCount: 39 });
    assert.equal(missingShResult.level, 'FAIL');
    assert.match(missingShResult.detail, /launcher missing:/);
    assert.doesNotMatch(missingShResult.detail, /source entry/);

    const cmdPath = path.join(tmpRoot, 'paperquay-mcp.cmd');
    writeFileSync(cmdPath, '@echo off\r\n');
    const cmdResult = inspectMcpConfigEntry('cmd', path.join(tmpRoot, 'mcp.json'), {
      command: 'cmd.exe', args: ['/d', '/c', cmdPath, '--data-dir', tmpRoot], env: {},
    }, { expectedVersion: '0.5.5', expectedToolCount: 39 });
    assert.equal(cmdResult.level, 'PASS');
    assert.doesNotMatch(cmdResult.detail, /missing ELECTRON_RUN_AS_NODE/);
    assert.doesNotMatch(cmdResult.detail, /source entry/);

    const shPath = path.join(tmpRoot, 'paperquay-mcp.sh');
    writeFileSync(shPath, '#!/bin/sh\n');
    const shResult = inspectMcpConfigEntry('sh', path.join(tmpRoot, 'mcp.json'), {
      command: shPath, args: ['--data-dir', tmpRoot], env: {},
    }, { expectedVersion: '0.5.5', expectedToolCount: 39 });
    assert.equal(shResult.level, 'PASS');
    assert.doesNotMatch(shResult.detail, /source entry/);

    const nodeResult = inspectMcpConfigEntry('node', path.join(tmpRoot, 'mcp.json'), {
      command: 'node', args: [path.join(tmpRoot, 'server.cjs')], env: { ELECTRON_RUN_AS_NODE: '1' },
    }, { expectedVersion: '0.5.5', expectedToolCount: 39 });
    assert.match(nodeResult.detail, /absolute Node\.js >= 22\.13/);
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
test('mcp-doctor parses Codex TOML single-quoted paths and # characters inside quotes without truncation', () => {
  const tmpRoot = mkdtempSync(path.join(tmpdir(), 'paperquay-toml-'));
  try {
    const hashToml = [
      '[mcp_servers.paperquay] # section comment',
      "command = 'cmd.exe' # launcher shell",
      'args = [',
      "  '/d',",
      "  '/c',",
      "  'C:\\Users\\me\\#work\\paperquay-mcp.cmd', # inline comment after path",
      "  '--data-dir',",
      '  "C:\\\\Users\\\\me\\\\#data\\\\PaperQuay", # double-quoted path with #',
      ']',
    ].join('\n');
    const parsed = parseCodexPaperQuayEntry(hashToml);
    assert.ok(parsed);
    assert.equal(parsed.command, 'cmd.exe');
    assert.deepEqual(parsed.args, [
      '/d',
      '/c',
      'C:\\Users\\me\\#work\\paperquay-mcp.cmd',
      '--data-dir',
      'C:\\Users\\me\\#data\\PaperQuay',
    ]);

    const hashDir = path.join(tmpRoot, '#work');
    mkdirSync(hashDir, { recursive: true });
    const realLauncher = path.join(hashDir, 'paperquay-mcp.cmd');
    writeFileSync(realLauncher, '@echo off\r\n');
    const tomlPath = path.join(tmpRoot, 'config.toml');
    writeFileSync(tomlPath, [
      '[mcp_servers.paperquay]',
      "command = 'cmd.exe'",
      `args = ['/d', '/c', '${realLauncher}'] # trailing comment`,
    ].join('\n'));
    const entry = readPaperQuayConfigEntry(tomlPath);
    assert.ok(entry);
    assert.equal(entry.args[2], realLauncher);
    const passResult = inspectMcpConfigEntry('Codex', tomlPath, entry, {
      expectedVersion: pkg.version,
      expectedToolCount: TOOLS.length,
    });
    assert.equal(passResult.level, 'PASS');

    rmSync(realLauncher, { force: true });
    const failResult = inspectMcpConfigEntry('Codex', tomlPath, entry, {
      expectedVersion: pkg.version,
      expectedToolCount: TOOLS.length,
    });
    assert.equal(failResult.level, 'FAIL');
    assert.match(failResult.detail, /launcher missing:/);
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('mcp-doctor distinguishes valid, tampered, and lagging schema v2 bundles', () => {
  const tmpRoot = mkdtempSync(path.join(tmpdir(), 'paperquay-mcp-'));
  try {
    const bundleDir = makeBundle(tmpRoot, '0.5.5');
    const entry = { command: 'node', args: [path.join(bundleDir, 'server.cjs')], env: { ELECTRON_RUN_AS_NODE: '1' } };
    assert.equal(inspectMcpConfigEntry('valid', 'mcp.json', entry, { expectedVersion: '0.5.5', expectedToolCount: 39 }).level, 'PASS');

    writeFileSync(path.join(bundleDir, 'server.cjs'), 'tampered');
    const tampered = inspectMcpConfigEntry('tampered', 'mcp.json', entry, { expectedVersion: '0.5.5', expectedToolCount: 39 });
    assert.equal(tampered.level, 'FAIL');
    assert.match(tampered.detail, /bundle integrity corruption/);

    const lagRoot = mkdtempSync(path.join(tmpdir(), 'paperquay-mcp-'));
    try {
      const lagDir = makeBundle(lagRoot, '0.5.4');
      const lagging = inspectMcpConfigEntry('lagging', 'mcp.json', {
        command: 'node', args: [path.join(lagDir, 'server.cjs')], env: { ELECTRON_RUN_AS_NODE: '1' },
      }, { expectedVersion: '0.5.5', expectedToolCount: 39 });
      assert.equal(lagging.level, 'WARN');
      assert.match(lagging.detail, /installed v0\.5\.4 vs repo v0\.5\.5/);
    } finally {
      rmSync(lagRoot, { recursive: true, force: true });
    }
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('mcp-doctor checks repository bundle, docs header, and read-only notes FTS health', () => {
  const tmpRoot = mkdtempSync(path.join(tmpdir(), 'paperquay-mcp-'));
  try {
    mkdirSync(path.join(tmpRoot, 'packaging', 'mcp'), { recursive: true });
    assert.equal(checkRepoMcpBundle(tmpRoot)?.level, 'WARN');
    assert.equal(checkRepoMcpBundle(tmpRoot, { strict: true })?.level, 'FAIL');
    mkdirSync(path.join(tmpRoot, 'docs'), { recursive: true });
    writeFileSync(path.join(tmpRoot, 'docs', 'MCP_AGENT_INTEGRATION.md'), '> 适用版本：v0.5.5。\n');
    assert.equal(checkDocsVersionHeader(tmpRoot, '0.5.5').level, 'PASS');
    assert.equal(checkDocsVersionHeader(tmpRoot, '0.5.6').level, 'WARN');
    assert.equal(checkDocsVersionHeader(tmpRoot, '0.5.6', { strict: true }).level, 'FAIL');

    const healthyDir = path.join(tmpRoot, 'healthy');
    const staleDir = path.join(tmpRoot, 'stale');
    const danglingDir = path.join(tmpRoot, 'dangling');
    makeNotesDb(healthyDir, 'healthy');
    makeNotesDb(staleDir, 'stale');
    makeNotesDb(danglingDir, 'dangling');
    assert.equal(checkNotesFtsIndex(healthyDir).level, 'PASS');
    assert.match(checkNotesFtsIndex(staleDir).detail, /stale .*indexed 1 \/ live 2/);
    assert.match(checkNotesFtsIndex(danglingDir).detail, /stale .*missing 1/);
    const verifyDb = new DatabaseSync(path.join(danglingDir, 'paperquay-notes.sqlite'), { readOnly: true, timeout: 5000 });
    assert.equal(Number(verifyDb.prepare('SELECT COUNT(*) AS n FROM notes_fts').get().n), 2);
    verifyDb.close();
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('sync-mcp-config initializes Proma workspace safely, refuses dead env-free paths, and populates type/enabled/--data-dir', () => {
  const tmpRoot = mkdtempSync(path.join(tmpdir(), 'paperquay-mcp-'));
  try {
    const emptyRepo = path.join(tmpRoot, 'empty-repo');
    const wsRefuse = path.join(tmpRoot, 'ws-refuse');
    const wsValid = path.join(tmpRoot, 'ws-valid');
    const customDataDir = path.join(tmpRoot, 'data-dir');
    mkdirSync(emptyRepo, { recursive: true });
    mkdirSync(wsRefuse, { recursive: true });
    mkdirSync(wsValid, { recursive: true });
    mkdirSync(customDataDir, { recursive: true });

    // Refuses to write dead config when no packaged/bundled launcher exists.
    assert.throws(
      () => initPromaWorkspaceMcpConfig({ workspaceDir: wsRefuse, envFree: true, repoRoot: emptyRepo }),
      /--bundle-dir|mcp:bundle/,
    );
    assert.equal(existsSync(path.join(wsRefuse, 'mcp.json')), false);
    assert.deepEqual(readdirSync(wsRefuse), []);

    // Refuses via CLI with non-zero exit when --bundle-dir has no launcher.
    const cliRefused = spawnSync(
      process.execPath,
      [syncScriptPath, '--init-proma', wsRefuse, '--env-free', '--bundle-dir', path.join(tmpRoot, 'nonexistent-bundle')],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.notEqual(cliRefused.status, 0);
    assert.match(cliRefused.stderr, /--bundle-dir/);
    assert.equal(existsSync(path.join(wsRefuse, 'mcp.json')), false);

    // Non-env-free initialization includes type, enabled, --data-dir, and ELECTRON_RUN_AS_NODE=1.
    const first = initPromaWorkspaceMcpConfig({
      workspaceDir: wsValid,
      dataDir: customDataDir,
      now: new Date('2026-12-07T00:00:00.000Z'),
    });
    assert.ok(existsSync(first.configPath));
    assert.equal(first.entry.type, 'stdio');
    assert.equal(first.entry.enabled, true);
    assert.equal(first.entry.env.ELECTRON_RUN_AS_NODE, '1');
    const dataFlagIdx = first.entry.args.indexOf('--data-dir');
    assert.ok(dataFlagIdx >= 0);
    assert.equal(first.entry.args[dataFlagIdx + 1], path.resolve(customDataDir));

    // Existing config must remain untouched with no backup when env-free validation fails.
    const sentinel = JSON.stringify({ servers: { sibling: { command: 'keep-me' } } }, null, 2);
    writeFileSync(first.configPath, sentinel);
    assert.throws(
      () => initPromaWorkspaceMcpConfig({
        workspaceDir: wsValid,
        envFree: true,
        bundleDir: path.join(tmpRoot, 'missing-bundle'),
        now: new Date('2026-12-07T00:00:01.000Z'),
      }),
      /Refusing to write a dead MCP config/,
    );
    assert.equal(readFileSync(first.configPath, 'utf8'), sentinel);
    assert.equal(readdirSync(wsValid).filter((name) => name.includes('.bak-')).length, 0);

    // Refuses to write dead config when only staging packaging/mcp exists (missing companion PaperQuay.exe).
    const stagingDir = makeBundle(path.join(tmpRoot, 'staging-only'), pkg.version, { withCompanionApp: false });
    assert.throws(
      () => initPromaWorkspaceMcpConfig({ workspaceDir: wsRefuse, envFree: true, bundleDir: stagingDir }),
      /companion PaperQuay executable/i,
    );
    const stagingDoctor = inspectMcpConfigEntry('Staging', 'mcp.json', {
      command: 'cmd.exe',
      args: ['/d', '/c', path.join(stagingDir, 'paperquay-mcp.cmd')],
      env: {},
    }, { expectedVersion: pkg.version, expectedToolCount: TOOLS.length });
    assert.equal(stagingDoctor.level, 'FAIL', 'staging packaging/mcp without PaperQuay.exe must FAIL doctor');
    assert.match(stagingDoctor.detail, /companion executable missing/);

    // With a valid installed --bundle-dir via CLI, writes complete Proma config pointing to the real launcher.
    const bundleDir = makeBundle(tmpRoot, pkg.version);
    const cliOk = spawnSync(
      process.execPath,
      [syncScriptPath, '--init-proma', wsValid, '--env-free', '--bundle-dir', bundleDir, '--data-dir', customDataDir],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.equal(cliOk.status, 0, cliOk.stderr);
    const parsed = JSON.parse(readFileSync(first.configPath, 'utf8'));
    assert.equal(parsed.servers.sibling.command, 'keep-me');
    assert.equal(parsed.servers.paperquay.type, 'stdio');
    assert.equal(parsed.servers.paperquay.enabled, true);
    assert.deepEqual(parsed.servers.paperquay.env, {});
    const expectedLauncher = path.join(bundleDir, process.platform === 'win32' ? 'paperquay-mcp.cmd' : 'paperquay-mcp.sh');
    if (process.platform === 'win32') {
      assert.equal(parsed.servers.paperquay.command, 'cmd.exe');
      assert.deepEqual(parsed.servers.paperquay.args, ['/d', '/c', expectedLauncher, '--data-dir', path.resolve(customDataDir)]);
    } else {
      assert.equal(parsed.servers.paperquay.command, expectedLauncher);
      assert.deepEqual(parsed.servers.paperquay.args, ['--data-dir', path.resolve(customDataDir)]);
    }
    assert.equal(readdirSync(wsValid).filter((name) => name.includes('.bak-')).length, 1);

    const parsedEntry = readPaperQuayConfigEntry(first.configPath);
    assert.ok(parsedEntry);
    const doctorCheck = inspectMcpConfigEntry('Proma', first.configPath, parsedEntry, {
      expectedVersion: pkg.version,
      expectedToolCount: TOOLS.length,
    });
    assert.equal(doctorCheck.level, 'PASS', doctorCheck.detail);

    // Verify POSIX env-free server config generation + doctor compatibility.
    const unixEntry = buildPaperQuayServerConfig({
      envFree: true,
      bundleDir,
      dataDir: customDataDir,
      platform: 'linux',
    });
    assert.equal(unixEntry.type, 'stdio');
    assert.equal(unixEntry.enabled, true);
    assert.equal(unixEntry.command, path.join(bundleDir, 'paperquay-mcp.sh'));
    assert.deepEqual(unixEntry.args, ['--data-dir', path.resolve(customDataDir)]);
    const unixDoctor = inspectMcpConfigEntry('Proma-unix', first.configPath, unixEntry, {
      expectedVersion: pkg.version,
      expectedToolCount: TOOLS.length,
    });
    assert.equal(unixDoctor.level, 'PASS', unixDoctor.detail);

    assert.throws(() => initPromaWorkspaceMcpConfig({ workspaceDir: '' }), /requires a workspace directory/);
    assert.throws(() => initPromaWorkspaceMcpConfig({ workspaceDir: path.join(tmpRoot, 'missing') }), /does not exist/);
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('mcp-doctor --ci succeeds in an isolated temp workspace without developer configs and fails on broken bundle or explicit config', async () => {
  const tmpRoot = mkdtempSync(path.join(tmpdir(), 'paperquay-doctor-ci-'));
  try {
    const isolatedHome = path.join(tmpRoot, 'home');
    const isolatedAppData = path.join(tmpRoot, 'appdata');
    const isolatedCwd = path.join(tmpRoot, 'cwd');
    const bundleDir = path.join(tmpRoot, 'mcp-bundle');
    mkdirSync(isolatedHome, { recursive: true });
    mkdirSync(isolatedAppData, { recursive: true });
    mkdirSync(isolatedCwd, { recursive: true });

    await bundleMcp({ outDir: bundleDir });

    const isolatedEnv = {
      ...process.env,
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
      APPDATA: isolatedAppData,
      PAPERQUAY_MCP_CONFIG: '',
      PAPERQUAY_DATA_DIR: '',
    };

    const stdout = execFileSync(
      process.execPath,
      [doctorScriptPath, '--ci', '--json', '--bundle-dir', bundleDir],
      { cwd: isolatedCwd, env: isolatedEnv, encoding: 'utf8', windowsHide: true },
    );
    const report = JSON.parse(stdout);
    assert.equal(report.ci, true);
    assert.equal(report.version, pkg.version);
    const failed = report.checks.filter((check: { level: string }) => check.level === 'FAIL');
    const warned = report.checks.filter((check: { level: string }) => check.level === 'WARN');
    assert.deepEqual(failed, []);
    assert.deepEqual(warned, []);
    const checkNames = report.checks.map((check: { name: string }) => check.name);
    assert.ok(checkNames.includes('Node.js'));
    assert.ok(checkNames.includes('MCP server version'));
    assert.ok(checkNames.includes('MCP tools'));
    assert.ok(checkNames.includes('Source MCP runtime'));
    assert.ok(checkNames.includes('Docs tool count'));
    assert.ok(checkNames.includes('Docs version header'));
    assert.ok(checkNames.includes('Repo MCP bundle'));
    assert.ok(checkNames.includes('Repo skills'));
    assert.equal(checkNames.includes('Data directory'), false);
    assert.equal(checkNames.includes('Notes FTS index'), false);
    assert.equal(checkNames.includes('MCP config'), false);

    // Missing bundle in --ci must exit non-zero with FAIL.
    const missingBundleRun = spawnSync(
      process.execPath,
      [doctorScriptPath, '--ci', '--json', '--bundle-dir', path.join(tmpRoot, 'absent-bundle')],
      { cwd: isolatedCwd, env: isolatedEnv, encoding: 'utf8', windowsHide: true },
    );
    assert.equal(missingBundleRun.status, 1);
    const missingReport = JSON.parse(missingBundleRun.stdout);
    assert.ok(missingReport.checks.some((c: { name: string; level: string }) => c.name === 'Repo MCP bundle' && c.level === 'FAIL'));

    // Explicit broken --config in --ci must also fail non-zero.
    const brokenConfigPath = path.join(tmpRoot, 'broken-mcp.json');
    writeFileSync(brokenConfigPath, JSON.stringify({
      servers: {
        paperquay: {
          command: 'cmd.exe',
          args: ['/d', '/c', path.join(tmpRoot, 'dead', 'paperquay-mcp.cmd')],
          env: {},
        },
      },
    }));
    const brokenConfigRun = spawnSync(
      process.execPath,
      [doctorScriptPath, '--ci', '--json', '--bundle-dir', bundleDir, '--config', brokenConfigPath],
      { cwd: isolatedCwd, env: isolatedEnv, encoding: 'utf8', windowsHide: true },
    );
    assert.equal(brokenConfigRun.status, 1);
    const brokenReport = JSON.parse(brokenConfigRun.stdout);
    assert.ok(brokenReport.checks.some((c: { name: string; level: string }) => c.name === 'MCP config (custom)' && c.level === 'FAIL'));
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
