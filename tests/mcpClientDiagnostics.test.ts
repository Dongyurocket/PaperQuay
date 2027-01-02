import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, '..');
const testRoot = path.join(repoRoot, '.tmp-work', 'w1-d-test');

const {
  assertSafeSyncTargetPath,
  computeToolNamesHash,
  createVerifiedFileBackup,
  detectExternalMcpClients,
  diagnoseMcpClientEntry,
  diffToolNameSets,
  inspectMcpBundleManifest,
  parseCodexPaperQuayEntry,
  syncMcpClientConfigsAtomic,
  syncSkillsTargetsAtomic,
} = require('../electron/shared/mcpClientDiagnostics.cjs');
const {
  buildMcpClientConfig,
  createMcpClientConfigCommands,
  prepareMcpRuntimeDirectory,
  syncBundledSkills,
  syncMcpClientConfigs,
} = require('../electron/backend/mcpClientConfig.cjs');
const {
  checkAppImageMcpRuntime,
  checkPdfJsRuntime,
  inspectMcpConfigEntry,
} = require('../scripts/mcp-doctor.cjs');
const { syncOneConfig } = require('../scripts/sync-mcp-config.cjs');
const { assertPackagedSkills } = require('../electron/afterPack.cjs');
const { TOOLS } = require('../electron/mcp/mcpTools.cjs');
const pkg = require('../package.json');

function makeCaseDir(name: string): string {
  const dir = path.join(testRoot, `${name}-${process.pid}-${Math.random().toString(16).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function createSkillFixture(sourceDir: string, skillNames = ['paperquay-alpha', 'paperquay-beta']) {
  for (const name of skillNames) {
    const dir = path.join(sourceDir, name);
    mkdirSync(path.join(dir, 'references'), { recursive: true });
    writeFileSync(path.join(dir, 'SKILL.md'), `# ${name}\n\nTest skill.\n`, 'utf8');
    writeFileSync(path.join(dir, 'references', 'guide.md'), `Guide for ${name}\n`, 'utf8');
  }
}

test.after(() => {
  rmSync(testRoot, { recursive: true, force: true });
});

test('atomic client sync handles missing directory, read-only file, unique .bak collisions, and single-target isolation', () => {
  const dir = makeCaseDir('client-sync');
  const promaPath = path.join(dir, 'proma-mcp.json');
  const codexPath = path.join(dir, 'codex-config.toml');
  const readonlyPath = path.join(dir, 'readonly-claude.json');
  const missingDirPath = path.join(dir, 'nonexistent-dir', 'cursor.json');

  const promaInitial = `${JSON.stringify({
    servers: {
      sibling: { command: 'keep-sibling', args: [] },
      paperquay: {
        type: 'stdio',
        command: 'C:\\old-install\\PaperQuay.exe',
        args: ['C:\\old-install\\resources\\paperquay-mcp\\server.cjs'],
        env: {},
        description: 'PaperQuay 0.1.0 old (10 工具)',
        enabled: true,
      },
    },
  }, null, 2)}\n`;
  const codexInitial = [
    '[other_section]',
    'token = "do-not-touch"',
    '',
    '[mcp_servers.paperquay]',
    'command = "C:\\\\old\\\\PaperQuay.exe"',
    'args = ["C:\\\\old\\\\server.cjs"]',
    '',
    '[mcp_servers.paperquay.env]',
    'ELECTRON_RUN_AS_NODE = "1"',
    '',
  ].join('\n');
  const readonlyInitial = `${JSON.stringify({
    mcpServers: {
      paperquay: { command: 'old', args: ['old.cjs'], env: {} },
    },
  }, null, 2)}\n`;

  writeFileSync(promaPath, promaInitial, 'utf8');
  writeFileSync(codexPath, codexInitial, 'utf8');
  writeFileSync(readonlyPath, readonlyInitial, 'utf8');
  chmodSync(readonlyPath, 0o444);

  const fixedNow = new Date('2026-12-30T12:00:00.000Z');
  // Pre-create a colliding .bak file for promaPath to prove unique suffix allocation.
  const collidingBackup = `${promaPath}.bak-2026-12-30T12-00-00-000Z`;
  writeFileSync(collidingBackup, 'PRE_EXISTING_BACKUP', 'utf8');

  try {
    const report = syncMcpClientConfigsAtomic({
      targets: [
        { configPath: promaPath, label: 'Proma', format: 'proma-json' },
        { configPath: missingDirPath, label: 'MissingDir', format: 'mcpServers-json' },
        { configPath: readonlyPath, label: 'ReadOnly', format: 'mcpServers-json' },
        { configPath: codexPath, label: 'Codex', format: 'codex-toml' },
      ],
      desiredConfig: {
        command: 'C:\\PaperQuay\\PaperQuay.exe',
        args: ['C:\\PaperQuay\\resources\\paperquay-mcp\\server.cjs', '--data-dir', 'C:\\Data'],
        env: { ELECTRON_RUN_AS_NODE: '1' },
      },
      description: `PaperQuay ${pkg.version} test (${TOOLS.length} 工具)`,
      allowParallelWrite: true,
      now: fixedNow,
      allowedRoots: [dir],
    });

    assert.equal(report.ok, false);
    assert.equal(report.updatedCount, 2);
    assert.equal(report.failedCount, 2);
    assert.equal(report.results.length, 4);

    // 1. Proma succeeded with unique collision-safe .bak-*-1 and preserved sibling server + pre-existing backup
    const promaRes = report.results[0];
    assert.equal(promaRes.status, 'updated');
    assert.equal(promaRes.backupPath, `${collidingBackup}-1`);
    assert.equal(readFileSync(collidingBackup, 'utf8'), 'PRE_EXISTING_BACKUP');
    assert.equal(readFileSync(promaRes.backupPath!, 'utf8'), promaInitial);
    const updatedProma = JSON.parse(readFileSync(promaPath, 'utf8'));
    assert.equal(updatedProma.servers.sibling.command, 'keep-sibling');
    assert.equal(updatedProma.servers.paperquay.command, 'C:\\PaperQuay\\PaperQuay.exe');
    assert.equal(updatedProma.servers.paperquay.env.ELECTRON_RUN_AS_NODE, '1');
    assert.equal(updatedProma.servers.paperquay.env.PAPERQUAY_MCP_ALLOW_PARALLEL, '1');

    // 2. Missing directory failed cleanly
    const missingRes = report.results[1];
    assert.equal(missingRes.status, 'failed');
    assert.equal(missingRes.backupPath, null);
    assert.match(String(missingRes.error), /TARGET_MISSING|PARENT_DIR_MISSING/);

    // 3. Read-only file failed cleanly and kept original contents intact
    const roRes = report.results[2];
    assert.equal(roRes.status, 'failed');
    assert.equal(roRes.backupPath, null);
    assert.match(String(roRes.error), /TARGET_READONLY/);
    assert.equal(readFileSync(readonlyPath, 'utf8'), readonlyInitial);

    // 4. Codex TOML succeeded despite earlier failures and preserved unrelated section
    const codexRes = report.results[3];
    assert.equal(codexRes.status, 'updated');
    assert.ok(codexRes.backupPath && existsSync(codexRes.backupPath));
    assert.equal(readFileSync(codexRes.backupPath!, 'utf8'), codexInitial);
    const updatedCodexText = readFileSync(codexPath, 'utf8');
    assert.match(updatedCodexText, /\[other_section\]/);
    assert.match(updatedCodexText, /token = "do-not-touch"/);
    const parsedCodex = parseCodexPaperQuayEntry(updatedCodexText);
    assert.ok(parsedCodex);
    assert.equal(parsedCodex.command, 'C:\\PaperQuay\\PaperQuay.exe');
    assert.equal(parsedCodex.env.ELECTRON_RUN_AS_NODE, '1');
    assert.equal(parsedCodex.env.PAPERQUAY_MCP_ALLOW_PARALLEL, '1');

    // Creating a second verified backup at the exact same timestamp generates a distinct filename
    const secondBackup = createVerifiedFileBackup(promaPath, { now: fixedNow });
    assert.equal(secondBackup.backupPath, `${collidingBackup}-2`);
    assert.equal(readFileSync(secondBackup.backupPath, 'utf8'), readFileSync(promaPath, 'utf8'));
  } finally {
    chmodSync(readonlyPath, 0o666);
  }
});

test('symlink targets and path-root escapes are rejected before mutating files or skills', () => {
  const dir = makeCaseDir('symlink-guard');
  const realDir = path.join(dir, 'real-dir');
  const outsideDir = path.join(dir, 'outside');
  const linkDir = path.join(dir, 'link-dir');
  mkdirSync(realDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  const realConfig = path.join(realDir, 'mcp.json');
  writeFileSync(realConfig, JSON.stringify({ mcpServers: { paperquay: { command: 'old', args: [] } } }), 'utf8');

  // Directory junction works on Windows without admin privileges; 'dir' symlink works on POSIX.
  symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
  const configViaLinkDir = path.join(linkDir, 'mcp.json');

  assert.throws(
    () => assertSafeSyncTargetPath(configViaLinkDir, { expectKind: 'file', allowedRoots: [dir] }),
    /SYMLINK_TARGET_FORBIDDEN/,
  );

  // Path escaping allowedRoots must be rejected.
  const outsideConfig = path.join(outsideDir, 'outside.json');
  writeFileSync(outsideConfig, '{}', 'utf8');
  assert.throws(
    () => assertSafeSyncTargetPath(outsideConfig, { expectKind: 'file', allowedRoots: [realDir] }),
    /PATH_OUTSIDE_ALLOWED_ROOT/,
  );

  // Also test direct file symlink if host permits creating file symlinks.
  const fileSymlink = path.join(dir, 'symlink-mcp.json');
  let createdFileSymlink = false;
  try {
    symlinkSync(realConfig, fileSymlink, 'file');
    createdFileSymlink = true;
  } catch {
    createdFileSymlink = false;
  }
  if (createdFileSymlink) {
    assert.throws(
      () => assertSafeSyncTargetPath(fileSymlink, { expectKind: 'file', allowedRoots: [dir] }),
      /SYMLINK_TARGET_FORBIDDEN/,
    );
  }

  // Skills atomic sync: symlink targetDir fails without touching valid sibling targetDir.
  const sourceSkills = path.join(dir, 'bundled-skills');
  const validSkillsTarget = path.join(dir, 'valid-skills-target');
  createSkillFixture(sourceSkills);
  mkdirSync(validSkillsTarget, { recursive: true });
  // Pre-seed old skill to verify backup creation
  mkdirSync(path.join(validSkillsTarget, 'paperquay-alpha'), { recursive: true });
  writeFileSync(path.join(validSkillsTarget, 'paperquay-alpha', 'SKILL.md'), '# old alpha\n', 'utf8');

  const skillsBackupRoot = path.join(dir, 'skills-backups');
  const skillsReport = syncSkillsTargetsAtomic({
    sourceDir: sourceSkills,
    targetDirs: [linkDir, validSkillsTarget, path.join(dir, 'missing-skills-dir')],
    version: '0.13.7',
    now: new Date('2026-12-30T12:00:00.000Z'),
    allowedRoots: [dir],
    backupRootDir: skillsBackupRoot,
  });

  assert.equal(skillsReport.ok, false);
  assert.equal(skillsReport.updatedCount, 1);
  assert.equal(skillsReport.failedCount, 2);
  assert.equal(skillsReport.results[0].status, 'failed');
  assert.match(String(skillsReport.results[0].error), /SYMLINK_TARGET_FORBIDDEN/);
  assert.equal(skillsReport.results[1].status, 'updated');
  assert.ok(skillsReport.results[1].backupPath && existsSync(skillsReport.results[1].backupPath));
  assert.equal(
    readFileSync(path.join(skillsReport.results[1].backupPath!, 'paperquay-alpha', 'SKILL.md'), 'utf8'),
    '# old alpha\n',
  );
  assert.equal(
    readFileSync(path.join(validSkillsTarget, 'paperquay-alpha', 'SKILL.md'), 'utf8'),
    '# paperquay-alpha\n\nTest skill.\n',
  );
  assert.equal(skillsReport.results[2].status, 'failed');
  assert.match(String(skillsReport.results[2].error), /TARGET_MISSING/);
});

test('sync-skills --check --strict-version exits non-zero on missingMeta and staleMeta', () => {
  const dir = makeCaseDir('strict-version');
  const targetDir = path.join(dir, 'skills-target');
  mkdirSync(targetDir, { recursive: true });

  const syncScript = path.join(repoRoot, 'scripts', 'sync-skills.cjs');

  // 1. Sync repo skills into isolated target dir.
  const initSync = spawnSync(process.execPath, [syncScript, '--target', targetDir, '--backup-dir', path.join(dir, 'skills-backups')], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(initSync.status, 0, initSync.stderr);

  // 2. Fresh sync passes both normal --check and --check --strict-version.
  const strictOk = spawnSync(process.execPath, [syncScript, '--check', '--strict-version', '--target', targetDir], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(strictOk.status, 0, strictOk.stderr);

  // 3. Stale version in paperquay-skill.json (staleMeta): normal --check passes, --strict-version fails.
  const skillNames = readdirSync(targetDir).filter((name) => name.startsWith('paperquay-'));
  assert.ok(skillNames.length > 0);
  const firstMetaPath = path.join(targetDir, skillNames[0], 'paperquay-skill.json');
  const originalMeta = readFileSync(firstMetaPath, 'utf8');
  writeFileSync(firstMetaPath, JSON.stringify({ ...JSON.parse(originalMeta), version: '0.0.1' }, null, 2), 'utf8');

  const normalStale = spawnSync(process.execPath, [syncScript, '--check', '--target', targetDir], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(normalStale.status, 0, normalStale.stderr);

  const strictStale = spawnSync(process.execPath, [syncScript, '--check', '--strict-version', '--target', targetDir], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.notEqual(strictStale.status, 0);
  assert.match(strictStale.stderr, /stale version metadata/i);

  // 4. Missing paperquay-skill.json (missingMeta): normal --check passes, --strict-version fails.
  rmSync(firstMetaPath, { force: true });
  const normalMissing = spawnSync(process.execPath, [syncScript, '--check', '--target', targetDir], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(normalMissing.status, 0, normalMissing.stderr);

  const strictMissing = spawnSync(process.execPath, [syncScript, '--check', '--strict-version', '--target', targetDir], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.notEqual(strictMissing.status, 0);
  assert.match(strictMissing.stderr, /missing metadata/i);
});

test('prepareMcpRuntimeDirectory syncs cli.cjs and resources/pdfjs, and parallel write flag flows into snippets and diagnostics', async () => {
  const dir = makeCaseDir('runtime-and-parallel');
  const resources = path.join(dir, 'resources');
  const mcpSrc = path.join(resources, 'paperquay-mcp');
  const pdfjsSrc = path.join(resources, 'pdfjs');
  const target = path.join(dir, 'data', 'mcp-runtime');

  mkdirSync(path.join(mcpSrc, 'node_modules', 'sqlite-vec'), { recursive: true });
  mkdirSync(path.join(pdfjsSrc, 'cmaps'), { recursive: true });
  mkdirSync(path.join(pdfjsSrc, 'legacy', 'build'), { recursive: true });
  writeFileSync(path.join(mcpSrc, 'server.cjs'), "'use strict';\n// server\n", 'utf8');
  writeFileSync(path.join(mcpSrc, 'ragWorker.cjs'), "'use strict';\n// worker\n", 'utf8');
  writeFileSync(path.join(mcpSrc, 'cli.cjs'), "'use strict';\n// cli\n", 'utf8');
  writeFileSync(path.join(mcpSrc, 'node_modules', 'sqlite-vec', 'package.json'), '{}', 'utf8');
  writeFileSync(path.join(mcpSrc, 'bundle-manifest.json'), JSON.stringify({
    schemaVersion: 2,
    name: 'paperquay-mcp',
    version: pkg.version,
    runtimeEntry: 'server.cjs',
    workerFile: 'ragWorker.cjs',
    serverSha256: sha256File(path.join(mcpSrc, 'server.cjs')),
    workerSha256: sha256File(path.join(mcpSrc, 'ragWorker.cjs')),
    toolCount: TOOLS.length,
    toolNamesHash: computeToolNamesHash(TOOLS.map((t: { name: string }) => t.name)),
  }), 'utf8');
  writeFileSync(path.join(pdfjsSrc, 'cmaps', 'UniGB-UCS2-H.bcmap'), 'cmap', 'utf8');
  writeFileSync(path.join(pdfjsSrc, 'legacy', 'build', 'pdf.mjs'), '// pdfjs', 'utf8');

  const prepared = prepareMcpRuntimeDirectory({ resourcesPath: resources, targetDir: target });
  assert.equal(prepared.prepared, true);
  assert.equal(prepared.entry, path.join(target, 'server.cjs'));
  assert.equal(prepared.cliEntry, path.join(target, 'cli.cjs'));
  assert.equal(prepared.pdfjsDir, path.join(target, 'pdfjs'));
  assert.equal(existsSync(path.join(target, 'cli.cjs')), true);
  assert.equal(existsSync(path.join(target, 'pdfjs', 'cmaps', 'UniGB-UCS2-H.bcmap')), true);
  assert.equal(existsSync(path.join(target, 'pdfjs', 'legacy', 'build', 'pdf.mjs')), true);

  // Parallel write flag adds PAPERQUAY_MCP_ALLOW_PARALLEL=1 to env and snippets
  const parallelCfg = buildMcpClientConfig({
    isPackaged: true,
    execPath: path.join(dir, 'PaperQuay.exe'),
    resourcesPath: resources,
    appPath: path.join(resources, 'app.asar'),
    dataDir: path.join(dir, 'data'),
    mcpAllowParallelWrite: true,
    systemNodeVersion: null,
  });
  assert.equal(parallelCfg.env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(parallelCfg.env.PAPERQUAY_MCP_ALLOW_PARALLEL, '1');
  assert.equal(JSON.parse(parallelCfg.snippets.claude).mcpServers.paperquay.env.PAPERQUAY_MCP_ALLOW_PARALLEL, '1');
  assert.match(parallelCfg.snippets.codex, /PAPERQUAY_MCP_ALLOW_PARALLEL = "1"/);

  // Extended mcp_get_client_config returns diagnostics fields
  const commands = createMcpClientConfigCommands({
    app: { isPackaged: false, getAppPath: () => repoRoot, getVersion: () => pkg.version },
    appPaths: { dataDir: path.join(dir, 'data') },
    appSettings: { getPublic: () => ({ settings: { mcpAllowParallelWrite: true } }) },
    probeSystemNode: async () => ({ systemNodePath: null, systemNodeVersion: '24.0.0' }),
  });
  const extended = await commands.mcp_get_client_config();
  assert.equal(extended.mcpAllowParallelWrite, true);
  assert.equal(typeof extended.bundleVersion, 'string');
  assert.equal(extended.toolCount, TOOLS.length);
  assert.equal(extended.toolNamesHash, computeToolNamesHash(TOOLS.map((t: { name: string }) => t.name)));
  assert.ok(Array.isArray(extended.bundleProblems));
  assert.ok(extended.cliStatus && typeof extended.cliStatus.installed === 'boolean');
  assert.ok(Array.isArray(extended.detectedClients));
  assert.ok(extended.skillsStatus && Array.isArray(extended.skillsStatus.targets));

  // Backend sync helpers work cleanly against isolated targets
  const clientConfigFile = path.join(dir, 'claude.json');
  writeFileSync(clientConfigFile, JSON.stringify({ mcpServers: { paperquay: { command: 'old', args: [] } } }), 'utf8');
  const syncClientRes = syncMcpClientConfigs({
    targets: [clientConfigFile],
    isPackaged: true,
    execPath: path.join(dir, 'PaperQuay.exe'),
    resourcesPath: resources,
    appPath: path.join(resources, 'app.asar'),
    dataDir: path.join(dir, 'data'),
    allowParallelWrite: true,
    allowedRoots: [dir],
  });
  assert.equal(syncClientRes.ok, true);
  assert.equal(syncClientRes.updatedCount, 1);

  const skillsTarget = path.join(dir, 'synced-skills');
  mkdirSync(skillsTarget, { recursive: true });
  const syncSkillsRes = syncBundledSkills({
    sourceDir: path.join(repoRoot, 'skills'),
    targetDirs: [skillsTarget],
    version: pkg.version,
    allowedRoots: [dir],
    backupRootDir: path.join(dir, 'skills-backups'),
  });
  assert.equal(syncSkillsRes.ok, true);
  assert.equal(syncSkillsRes.updatedCount, 1);
});

test('mcp-doctor checks manifest schemaVersion, toolNamesHash, profiles missing/extra, AppImage drift, and PDF.js runtime', () => {
  const dir = makeCaseDir('doctor-manifest');
  const bundleDir = path.join(dir, 'bundle');
  mkdirSync(path.join(bundleDir, 'node_modules', 'sqlite-vec'), { recursive: true });
  writeFileSync(path.join(bundleDir, 'server.cjs'), 'server', 'utf8');
  writeFileSync(path.join(bundleDir, 'ragWorker.cjs'), 'worker', 'utf8');
  writeFileSync(path.join(bundleDir, 'node_modules', 'sqlite-vec', 'package.json'), '{}', 'utf8');

  const expectedNames = ['alpha_tool', 'beta_tool'];
  const diff = diffToolNameSets(expectedNames, ['alpha_tool', 'gamma_tool']);
  assert.deepEqual(diff, { missing: ['beta_tool'], extra: ['gamma_tool'], inSync: false });

  // Non-v2 schemaVersion produces explicit warning + profile missing/extra detected
  writeFileSync(path.join(bundleDir, 'bundle-manifest.json'), JSON.stringify({
    schemaVersion: 1,
    name: 'paperquay-mcp',
    version: '0.13.7',
    runtimeEntry: 'server.cjs',
    workerFile: 'ragWorker.cjs',
    serverSha256: sha256File(path.join(bundleDir, 'server.cjs')),
    workerSha256: sha256File(path.join(bundleDir, 'ragWorker.cjs')),
    toolCount: 2,
    toolNamesHash: '0'.repeat(64),
    profiles: {
      full: {
        toolCount: 2,
        toolNames: ['alpha_tool', 'gamma_tool'],
        toolNamesHash: computeToolNamesHash(['alpha_tool', 'gamma_tool']),
      },
    },
  }), 'utf8');

  const manifestAudit = inspectMcpBundleManifest({
    bundleDir,
    expectedVersion: '0.13.7',
    expectedToolNames: expectedNames,
    verifyFiles: false,
  });
  assert.ok(manifestAudit.warnings.some((w: string) => /schemaVersion is 1 \(expected 2\)/.test(w)));
  assert.ok(manifestAudit.problems.some((p: string) => /toolNamesHash drift/.test(p)));
  assert.ok(manifestAudit.problems.some((p: string) => /missing: beta_tool/.test(p) && /extra: gamma_tool/.test(p)));

  // inspectMcpConfigEntry flags non-v2 schemaVersion
  const configCheck = inspectMcpConfigEntry(
    'Custom',
    path.join(dir, 'mcp.json'),
    { command: 'node', args: [path.join(bundleDir, 'server.cjs')], env: { ELECTRON_RUN_AS_NODE: '1' } },
    { expectedVersion: '0.13.7', expectedToolCount: 2, expectedToolNames: expectedNames },
  );
  assert.notEqual(configCheck.level, 'PASS');
  assert.match(configCheck.detail, /schemaVersion is 1 \(expected 2\)/);

  // checkAppImageMcpRuntime detects stale runtime version and missing pdfjs
  const dataDir = path.join(dir, 'appimage-data');
  const runtimeDir = path.join(dataDir, 'mcp-runtime');
  mkdirSync(path.join(runtimeDir, 'node_modules', 'sqlite-vec'), { recursive: true });
  writeFileSync(path.join(runtimeDir, 'server.cjs'), 'old-server', 'utf8');
  writeFileSync(path.join(runtimeDir, 'ragWorker.cjs'), 'old-worker', 'utf8');
  writeFileSync(path.join(runtimeDir, 'node_modules', 'sqlite-vec', 'package.json'), '{}', 'utf8');
  writeFileSync(path.join(runtimeDir, 'bundle-manifest.json'), JSON.stringify({
    schemaVersion: 2,
    name: 'paperquay-mcp',
    version: '0.12.0',
    runtimeEntry: 'server.cjs',
    workerFile: 'ragWorker.cjs',
    serverSha256: sha256File(path.join(runtimeDir, 'server.cjs')),
    workerSha256: sha256File(path.join(runtimeDir, 'ragWorker.cjs')),
    toolCount: TOOLS.length,
  }), 'utf8');

  const runtimeCheck = checkAppImageMcpRuntime({
    dataDir,
    root: repoRoot,
    env: { APPIMAGE: '/home/user/PaperQuay.AppImage' },
    expectedVersion: pkg.version,
  });
  assert.ok(runtimeCheck);
  assert.equal(runtimeCheck.level, 'WARN');
  assert.match(runtimeCheck.detail, /0\.12\.0/);
  assert.match(runtimeCheck.detail, /mcp-runtime\/pdfjs is missing/);

  // checkPdfJsRuntime succeeds on repository node_modules/pdfjs-dist
  const pdfJsCheck = checkPdfJsRuntime({ root: repoRoot, strict: true });
  assert.equal(pdfJsCheck.level, 'PASS', pdfJsCheck.detail);
});

test('sync-mcp-config detects and atomically repairs configs pointing to stale install paths', () => {
  const dir = makeCaseDir('repair-paths');
  const configPath = path.join(dir, 'claude.json');
  writeFileSync(configPath, `${JSON.stringify({
    mcpServers: {
      paperquay: {
        command: path.join(dir, 'old-install', 'PaperQuay.exe'),
        args: [path.join(dir, 'old-install', 'resources', 'paperquay-mcp', 'server.cjs')],
        env: {},
      },
    },
  }, null, 2)}\n`, 'utf8');

  const desiredConfig = {
    command: process.execPath,
    args: [path.join(repoRoot, 'bin', 'paperquay-mcp.cjs'), '--data-dir', dir],
    env: { ELECTRON_RUN_AS_NODE: '1' },
  };

  const checkRes = syncOneConfig(configPath, {
    check: true,
    repairPaths: true,
    desiredConfig,
  });
  assert.equal(checkRes.status, 'stale');
  assert.equal(checkRes.stalePath, true);

  const repairRes = syncOneConfig(configPath, {
    check: false,
    repairPaths: true,
    desiredConfig,
    allowParallelWrite: true,
  });
  assert.equal(repairRes.status, 'updated');
  assert.ok(repairRes.backupPath && existsSync(repairRes.backupPath));
  const repaired = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.equal(repaired.mcpServers.paperquay.command, desiredConfig.command);
  assert.deepEqual(repaired.mcpServers.paperquay.args, desiredConfig.args);
  assert.equal(repaired.mcpServers.paperquay.env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(repaired.mcpServers.paperquay.env.PAPERQUAY_MCP_ALLOW_PARALLEL, '1');
});

test('detectExternalMcpClients discovers isolated Antigravity/Claude/Codex/Cursor/Proma configs and flags drift', () => {
  const fakeHome = makeCaseDir('fake-home');
  const appData = path.join(fakeHome, 'AppData', 'Roaming');
  mkdirSync(path.join(fakeHome, '.gemini', 'config'), { recursive: true });
  mkdirSync(path.join(fakeHome, '.codex'), { recursive: true });
  mkdirSync(path.join(fakeHome, '.proma', 'agent-workspaces', 'default'), { recursive: true });
  mkdirSync(path.join(appData, 'Claude'), { recursive: true });

  writeFileSync(path.join(fakeHome, '.gemini', 'config', 'mcp_config.json'), JSON.stringify({
    mcpServers: { paperquay: { command: '/missing/PaperQuay', args: ['/missing/server.cjs'], env: {} } },
  }), 'utf8');
  writeFileSync(path.join(fakeHome, '.codex', 'config.toml'), [
    '[mcp_servers.paperquay]',
    'command = "/missing/PaperQuay"',
    'args = ["/missing/server.cjs"]',
  ].join('\n'), 'utf8');
  writeFileSync(path.join(fakeHome, '.proma', 'agent-workspaces', 'default', 'mcp.json'), JSON.stringify({
    servers: {
      paperquay: {
        type: 'stdio',
        command: '/missing/PaperQuay',
        args: ['/missing/server.cjs'],
        env: { ELECTRON_RUN_AS_NODE: '1', PAPERQUAY_MCP_ALLOW_PARALLEL: '1' },
        description: 'PaperQuay 0.1.0 old (10 工具)',
        enabled: true,
      },
    },
  }), 'utf8');

  const detected = detectExternalMcpClients({
    homeDir: fakeHome,
    env: { APPDATA: appData },
    platform: 'win32',
    expectedVersion: pkg.version,
    expectedToolCount: TOOLS.length,
    expectedParallelWrite: true,
  });

  const types = detected.map((item: { clientType: string }) => item.clientType).sort();
  assert.deepEqual(types, ['antigravity', 'codex', 'proma']);
  const proma = detected.find((item: { clientType: string }) => item.clientType === 'proma');
  assert.equal(proma.hasParallelWrite, true);
  assert.equal(proma.descriptionStale, true);
  const antigravity = detected.find((item: { clientType: string }) => item.clientType === 'antigravity');
  assert.equal(antigravity.hasParallelWrite, false);
  assert.equal(antigravity.needsSync, true);

  // Direct diagnoseMcpClientEntry check for missing ELECTRON_RUN_AS_NODE=1
  const missingEnvDiag = diagnoseMcpClientEntry({
    label: 'Direct',
    configPath: path.join(fakeHome, 'direct.json'),
    entry: {
      format: 'mcpServers-json',
      command: path.join(fakeHome, 'PaperQuay.exe'),
      args: [path.join(fakeHome, 'resources', 'paperquay-mcp', 'server.cjs')],
      env: {},
      description: null,
    },
    expectedVersion: pkg.version,
    expectedToolCount: TOOLS.length,
  });
  assert.ok(missingEnvDiag.warnings.some((w: string) => /missing ELECTRON_RUN_AS_NODE=1/.test(w)));
});

test('afterPack assertPackagedSkills validates resources/paperquay-skills completeness and detects drift', async () => {
  const dir = makeCaseDir('afterpack-skills');
  const resourcesDir = path.join(dir, 'resources');
  const packagedSkillsDir = path.join(resourcesDir, 'paperquay-skills');
  mkdirSync(packagedSkillsDir, { recursive: true });

  const makeCtx = () => ({
    appOutDir: dir,
    electronPlatformName: 'win32',
    packager: {
      projectDir: repoRoot,
      config: { extraResources: [{ from: 'skills', to: 'paperquay-skills' }] },
      getResourcesDir: () => resourcesDir,
    },
  });

  // Empty packaged skills dir must fail
  await assert.rejects(assertPackagedSkills(makeCtx()), /missing skills/);

  // Sync repo skills into resources/paperquay-skills -> must pass
  const syncRes = syncBundledSkills({
    sourceDir: path.join(repoRoot, 'skills'),
    targetDirs: [packagedSkillsDir],
    version: pkg.version,
    allowedRoots: [dir],
    backupRootDir: path.join(dir, 'skills-backups'),
  });
  assert.equal(syncRes.ok, true);
  await assert.doesNotReject(assertPackagedSkills(makeCtx()));

  // Tamper one SKILL.md -> must fail
  const firstSkill = readdirSync(packagedSkillsDir).find((name) => name.startsWith('paperquay-'));
  assert.ok(firstSkill);
  writeFileSync(path.join(packagedSkillsDir, firstSkill, 'SKILL.md'), '# tampered\n', 'utf8');
  await assert.rejects(assertPackagedSkills(makeCtx()), /changed skills/);
});
