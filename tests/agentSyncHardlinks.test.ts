import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { build as esbuild } from 'esbuild';
import { JSDOM } from 'jsdom';

const require = createRequire(import.meta.url);
const React = require('react');
const { act } = React;
const { createRoot } = require('react-dom/client');

const repoRoot = path.resolve(import.meta.dirname, '..');
const testRoot = path.join(repoRoot, '.tmp-work', 'agent-sync-hardlinks-test');

const {
  assertSafeSyncTargetPath,
  compareSkillsDirs,
  createVerifiedFileBackup,
  detectExternalMcpClients,
  diagnoseMcpClientEntry,
  inspectSkillsSyncStatus,
  previewMcpClientSyncAtomic,
  syncMcpClientConfigsAtomic,
  syncSkillsTargetsAtomic,
  writeFileInPlacePreservingHardlink,
} = require('../electron/shared/mcpClientDiagnostics.cjs');
const {
  resolveCurrentAppVersion,
  syncBundledSkills,
  syncMcpClientConfigs,
} = require('../electron/backend/mcpClientConfig.cjs');
const { copySkill } = require('../scripts/sync-skills.cjs');
const { discoverClientConfigs, inspectMcpConfigEntry } = require('../scripts/mcp-doctor.cjs');
const { TOOLS } = require('../electron/mcp/mcpTools.cjs');
const pkg = require('../package.json');

function makeCaseDir(name: string): string {
  const dir = path.join(testRoot, `${name}-${process.pid}-${Math.random().toString(16).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function makeSkillFixture(root: string, skills: Record<string, { skillMd: string; guideMd: string; extraMd?: string }>) {
  for (const [name, files] of Object.entries(skills)) {
    const skillDir = path.join(root, name);
    mkdirSync(path.join(skillDir, 'references'), { recursive: true });
    writeFileSync(path.join(skillDir, 'SKILL.md'), files.skillMd, 'utf8');
    writeFileSync(path.join(skillDir, 'references', 'guide.md'), files.guideMd, 'utf8');
    if (files.extraMd !== undefined) {
      writeFileSync(path.join(skillDir, 'references', 'extra.md'), files.extraMd, 'utf8');
    }
  }
}

function hardlinkDirectoryTree(srcDir: string, dstDir: string) {
  mkdirSync(dstDir, { recursive: true });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      hardlinkDirectoryTree(src, dst);
    } else if (entry.isFile()) {
      linkSync(src, dst);
    }
  }
}

test.after(() => {
  rmSync(testRoot, { recursive: true, force: true });
});

test('T1-1: hardlink-preserving in-place sync, write-before-truncate, in-place rollback, external bounded backups (max 5), and readonly precheck', () => {
  const dir = makeCaseDir('t1-1-hardlinks');
  const fakeHome = path.join(dir, 'home');
  const canonicalDir = path.join(fakeHome, '.agent-skills-canonical');
  const ws1Skills = path.join(fakeHome, '.proma', 'agent-workspaces', 'ws-1', 'skills');
  const ws2Skills = path.join(fakeHome, '.proma', 'agent-workspaces', 'ws-2', 'skills');
  const codexSkills = path.join(fakeHome, '.codex', 'skills');
  const sourceDir = path.join(dir, 'source-skills');
  const backupRootDir = path.join(dir, 'external-backups', 'skills-sync');

  mkdirSync(canonicalDir, { recursive: true });
  mkdirSync(codexSkills, { recursive: true });

  // Seed initial skills in canonical + 2 hardlinked workspaces (nlink === 3) + 1 CLI junction
  makeSkillFixture(sourceDir, {
    'paperquay-alpha': {
      skillMd: '# paperquay-alpha v1\n\nLonger initial body content to test write-before-truncate shrinking safely.\n',
      guideMd: 'Guide alpha v1\n',
    },
    'paperquay-beta': {
      skillMd: '# paperquay-beta v1\n',
      guideMd: 'Guide beta v1\n',
    },
  });

  const seedRes = syncSkillsTargetsAtomic({
    sourceDir,
    targetDirs: [canonicalDir],
    version: '0.16.0',
    now: new Date('2027-01-01T00:00:00.000Z'),
    backupRootDir,
    homeDir: fakeHome,
  });
  assert.equal(seedRes.ok, true);

  for (const name of ['paperquay-alpha', 'paperquay-beta']) {
    hardlinkDirectoryTree(path.join(canonicalDir, name), path.join(ws1Skills, name));
    hardlinkDirectoryTree(path.join(canonicalDir, name), path.join(ws2Skills, name));
    symlinkSync(
      path.join(canonicalDir, name),
      path.join(codexSkills, name),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
  }

  // Verify topology inspection detects hardlinks + CLI symlink reference + canonical-shared
  const topoStatus = inspectSkillsSyncStatus({
    sourceDir,
    targetDirs: [canonicalDir],
    version: '0.16.0',
    homeDir: fakeHome,
  });
  assert.equal(topoStatus.targets.length, 1);
  assert.equal(topoStatus.targets[0].maxHardlinkCount, 3);
  assert.equal(topoStatus.targets[0].hasHardlinks, true);
  assert.equal(topoStatus.targets[0].managementKind, 'canonical-shared');
  assert.deepEqual(topoStatus.targets[0].referencedByLinks, [codexSkills]);

  const alphaCanSkill = path.join(canonicalDir, 'paperquay-alpha', 'SKILL.md');
  const alphaWs1Skill = path.join(ws1Skills, 'paperquay-alpha', 'SKILL.md');
  const alphaWs2Skill = path.join(ws2Skills, 'paperquay-alpha', 'SKILL.md');
  const alphaCanMeta = path.join(canonicalDir, 'paperquay-alpha', 'paperquay-skill.json');
  const alphaWs1Meta = path.join(ws1Skills, 'paperquay-alpha', 'paperquay-skill.json');
  const alphaOrigIno = statSync(alphaCanSkill).ino;
  const alphaMetaOrigIno = statSync(alphaCanMeta).ino;
  assert.equal(statSync(alphaCanSkill).nlink, 3);
  assert.equal(statSync(alphaCanMeta).nlink, 3);

  // 1) Update alpha with SHORTER text (tests write-before-truncate) and beta with LONGER text
  writeFileSync(path.join(sourceDir, 'paperquay-alpha', 'SKILL.md'), '# alpha v2 short\n', 'utf8');
  writeFileSync(
    path.join(sourceDir, 'paperquay-beta', 'SKILL.md'),
    '# paperquay-beta v2 with much longer body content\n'.repeat(4),
    'utf8',
  );

  const updateRes = syncSkillsTargetsAtomic({
    sourceDir,
    targetDirs: [canonicalDir],
    version: '0.17.0',
    now: new Date('2027-01-02T01:00:00.000Z'),
    backupRootDir,
    homeDir: fakeHome,
  });
  assert.equal(updateRes.ok, true);
  assert.equal(updateRes.updatedCount, 1);

  // All 3 hardlinked copies keep identical inode, nlink === 3, and updated content
  assert.equal(statSync(alphaCanSkill).ino, alphaOrigIno);
  assert.equal(statSync(alphaWs1Skill).ino, alphaOrigIno);
  assert.equal(statSync(alphaWs2Skill).ino, alphaOrigIno);
  assert.equal(statSync(alphaCanSkill).nlink, 3);
  assert.equal(readFileSync(alphaWs1Skill, 'utf8'), '# alpha v2 short\n');
  assert.equal(readFileSync(alphaWs2Skill, 'utf8'), '# alpha v2 short\n');
  assert.equal(statSync(alphaCanMeta).ino, alphaMetaOrigIno);
  assert.equal(statSync(alphaWs1Meta).ino, alphaMetaOrigIno);
  assert.equal(statSync(alphaCanMeta).nlink, 3);
  assert.equal(JSON.parse(readFileSync(alphaWs1Meta, 'utf8')).version, '0.17.0');
  assert.ok(typeof JSON.parse(readFileSync(alphaWs1Meta, 'utf8')).contentHash === 'string');

  // Zero .bak / .stage pollution inside canonicalDir; backup lives externally with backup-manifest.json
  const canonicalEntries = readdirSync(canonicalDir);
  assert.equal(canonicalEntries.some((n) => n.startsWith('.paperquay-skills')), false);
  const backupPath = updateRes.results[0].backupPath!;
  assert.ok(backupPath.startsWith(backupRootDir));
  assert.equal(existsSync(path.join(backupPath, 'backup-manifest.json')), true);

  // 2) Mid-sync failure rollback MUST restore in place preserving hardlinks (nlink === 3, same ino)
  writeFileSync(path.join(sourceDir, 'paperquay-alpha', 'SKILL.md'), '# alpha v3 should roll back\n', 'utf8');
  writeFileSync(path.join(sourceDir, 'paperquay-beta', 'SKILL.md'), '# beta v3 fails\n', 'utf8');
  const rollbackRes = syncSkillsTargetsAtomic({
    sourceDir,
    targetDirs: [canonicalDir],
    version: '0.17.1',
    now: new Date('2027-01-02T02:00:00.000Z'),
    backupRootDir,
    homeDir: fakeHome,
    writeFileFn: (dstPath: string, buf: Buffer, opts: unknown) => {
      if (dstPath.includes('paperquay-beta') && dstPath.endsWith('SKILL.md')) {
        throw new Error('SIMULATED_DISK_ERROR');
      }
      return writeFileInPlacePreservingHardlink(dstPath, buf, opts);
    },
  });
  assert.equal(rollbackRes.ok, false);
  assert.match(String(rollbackRes.results[0].error), /SIMULATED_DISK_ERROR/);
  // Alpha was rolled back IN PLACE preserving inode & nlink === 3
  assert.equal(statSync(alphaCanSkill).ino, alphaOrigIno);
  assert.equal(statSync(alphaCanSkill).nlink, 3);
  assert.equal(readFileSync(alphaCanSkill, 'utf8'), '# alpha v2 short\n');
  assert.equal(readFileSync(alphaWs2Skill, 'utf8'), '# alpha v2 short\n');

  // 3) Read-only nested child file fails pre-check BEFORE writing any byte to SKILL.md
  const nestedGuide = path.join(canonicalDir, 'paperquay-alpha', 'references', 'guide.md');
  chmodSync(nestedGuide, 0o444);
  const startMs = Date.now();
  try {
    const roRes = syncSkillsTargetsAtomic({
      sourceDir,
      targetDirs: [canonicalDir],
      version: '0.17.2',
      now: new Date('2027-01-02T03:00:00.000Z'),
      backupRootDir,
      homeDir: fakeHome,
    });
    assert.equal(roRes.ok, false);
    assert.match(String(roRes.results[0].error), /TARGET_READONLY/);
    // Zero partial write to SKILL.md and no slow EPERM retry loop
    assert.equal(readFileSync(alphaCanSkill, 'utf8'), '# alpha v2 short\n');
    assert.ok(Date.now() - startMs < 1000, 'read-only precheck must fail immediately without retry loop');
  } finally {
    chmodSync(nestedGuide, 0o666);
  }

  // 4) Bounded backup retention (maxBackupsPerTarget = 5) after 7 successful syncs
  for (let i = 0; i < 7; i += 1) {
    writeFileSync(path.join(sourceDir, 'paperquay-alpha', 'SKILL.md'), `# alpha iter ${i}\n`, 'utf8');
    const iterRes = syncSkillsTargetsAtomic({
      sourceDir,
      targetDirs: [canonicalDir],
      version: `0.18.${i}`,
      now: new Date(`2027-01-02T04:0${i}:00.000Z`),
      backupRootDir,
      maxBackupsPerTarget: 5,
      homeDir: fakeHome,
    });
    assert.equal(iterRes.ok, true);
  }
  const bucketDir = path.dirname(backupPath);
  const remainingSnapshots = readdirSync(bucketDir).filter((n) => lstatSync(path.join(bucketDir, n)).isDirectory());
  assert.equal(remainingSnapshots.length, 5, 'external skills backup bucket must retain at most 5 snapshots');

  // 5) createVerifiedFileBackup bounded retention (max 5) in both external and same-dir modes
  const sampleCfg = path.join(dir, 'sample-mcp.json');
  const mcpBackupRoot = path.join(dir, 'external-backups', 'mcp-config-sync');
  writeFileSync(sampleCfg, '{"mcpServers":{}}\n', 'utf8');
  let lastExtBackup = '';
  for (let i = 0; i < 7; i += 1) {
    const b = createVerifiedFileBackup(sampleCfg, {
      now: new Date(`2027-01-02T05:0${i}:00.000Z`),
      backupRootDir: mcpBackupRoot,
      maxBackupsPerTarget: 5,
    });
    lastExtBackup = b.backupPath;
  }
  assert.equal(readdirSync(path.dirname(lastExtBackup)).length, 5);
  assert.equal(readdirSync(dir).filter((n) => n.includes('.bak-')).length, 0);

  for (let i = 0; i < 7; i += 1) {
    createVerifiedFileBackup(sampleCfg, {
      now: new Date(`2027-01-02T06:0${i}:00.000Z`),
      maxBackupsPerTarget: 5,
    });
  }
  assert.equal(readdirSync(dir).filter((n) => n.startsWith('sample-mcp.json.bak-')).length, 5);
});

test('T1-2: scripts/sync-skills.cjs preserves nlink === 3 on SKILL.md & paperquay-skill.json and reports hardlink structural changes', () => {
  const dir = makeCaseDir('t1-2-cli-hardlinks');
  const canonicalDir = path.join(dir, 'canonical');
  const ws1Dir = path.join(dir, 'ws-1');
  const ws2Dir = path.join(dir, 'ws-2');
  const backupRootDir = path.join(dir, 'cli-backups');
  const syncScript = path.join(repoRoot, 'scripts', 'sync-skills.cjs');

  mkdirSync(canonicalDir, { recursive: true });

  // Initial sync via CLI
  const initRun = spawnSync(
    process.execPath,
    [syncScript, '--target', canonicalDir, '--backup-dir', backupRootDir],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.equal(initRun.status, 0, initRun.stderr);

  const skillName = 'paperquay-cli';
  hardlinkDirectoryTree(path.join(canonicalDir, skillName), path.join(ws1Dir, skillName));
  hardlinkDirectoryTree(path.join(canonicalDir, skillName), path.join(ws2Dir, skillName));

  const canSkillMd = path.join(canonicalDir, skillName, 'SKILL.md');
  const canMeta = path.join(canonicalDir, skillName, 'paperquay-skill.json');
  const origSkillIno = statSync(canSkillMd).ino;
  const origMetaIno = statSync(canMeta).ino;
  assert.equal(statSync(canSkillMd).nlink, 3);
  assert.equal(statSync(canMeta).nlink, 3);

  // Force metadata drift so CLI actually updates paperquay-skill.json
  const oldMeta = JSON.parse(readFileSync(canMeta, 'utf8'));
  writeFileInPlacePreservingHardlink(canMeta, JSON.stringify({ ...oldMeta, version: '0.16.0' }, null, 2) + '\n');

  const secondRun = spawnSync(
    process.execPath,
    [syncScript, '--target', canonicalDir, '--backup-dir', backupRootDir],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.equal(secondRun.status, 0, secondRun.stderr);

  // Both SKILL.md and paperquay-skill.json keep original ino & nlink === 3
  assert.equal(statSync(canSkillMd).ino, origSkillIno);
  assert.equal(statSync(canSkillMd).nlink, 3);
  assert.equal(statSync(canMeta).ino, origMetaIno);
  assert.equal(statSync(canMeta).nlink, 3);
  const refreshedMeta = JSON.parse(readFileSync(path.join(ws2Dir, skillName, 'paperquay-skill.json'), 'utf8'));
  assert.equal(refreshedMeta.version, pkg.version);
  assert.ok(typeof refreshedMeta.contentHash === 'string' && refreshedMeta.contentHash.length === 64);

  // copySkill rejects symlink skill target (no realpathSync conflict)
  const symlinkParent = path.join(dir, 'sym-target');
  mkdirSync(symlinkParent, { recursive: true });
  symlinkSync(
    path.join(canonicalDir, skillName),
    path.join(symlinkParent, skillName),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  assert.throws(
    () => copySkill(skillName, { targetDir: symlinkParent }),
    /SYMLINK_TARGET_FORBIDDEN/,
  );

  // Structural additions & removals inside a hardlinked target are explicitly reported
  const customSrc = path.join(dir, 'custom-src');
  const customCan = path.join(dir, 'custom-can');
  const customWs = path.join(dir, 'custom-ws');
  mkdirSync(customCan, { recursive: true });
  makeSkillFixture(customSrc, {
    'paperquay-alpha': { skillMd: '# alpha\n', guideMd: 'guide\n', extraMd: 'old extra\n' },
  });
  syncSkillsTargetsAtomic({
    sourceDir: customSrc,
    targetDirs: [customCan],
    version: '0.16.0',
    backupRootDir,
  });
  hardlinkDirectoryTree(path.join(customCan, 'paperquay-alpha'), path.join(customWs, 'paperquay-alpha'));

  // Remove extra.md and add brand-new references/new-doc.md in source
  rmSync(path.join(customSrc, 'paperquay-alpha', 'references', 'extra.md'), { force: true });
  writeFileSync(path.join(customSrc, 'paperquay-alpha', 'references', 'new-doc.md'), 'new doc\n', 'utf8');

  const structRes = syncSkillsTargetsAtomic({
    sourceDir: customSrc,
    targetDirs: [customCan],
    version: '0.17.0',
    backupRootDir,
  });
  assert.equal(structRes.ok, true);
  assert.deepEqual(structRes.results[0].newFilesCreatedInHardlinkedTarget, ['paperquay-alpha/references/new-doc.md']);
  assert.deepEqual(structRes.results[0].removedFilesInHardlinkedTarget, ['paperquay-alpha/references/extra.md']);
});

test('T1-3: content/metadata decoupling keeps SKILL.md mtime/ino untouched on version-only bump and resolveCurrentAppVersion follows SSOT priority', () => {
  const dir = makeCaseDir('t1-3-version-decoupling');
  const sourceDir = path.join(dir, 'src');
  const targetDir = path.join(dir, 'target');
  const wsDir = path.join(dir, 'ws');
  const backupRootDir = path.join(dir, 'backups');
  mkdirSync(targetDir, { recursive: true });

  makeSkillFixture(sourceDir, {
    'paperquay-alpha': { skillMd: '# alpha\n', guideMd: 'guide\n' },
  });
  syncSkillsTargetsAtomic({
    sourceDir,
    targetDirs: [targetDir],
    version: '0.16.1',
    backupRootDir,
  });
  hardlinkDirectoryTree(path.join(targetDir, 'paperquay-alpha'), path.join(wsDir, 'paperquay-alpha'));

  const skillMd = path.join(targetDir, 'paperquay-alpha', 'SKILL.md');
  const pastTime = new Date('2026-06-01T00:00:00.000Z');
  utimesSync(skillMd, pastTime, pastTime);
  const beforeStat = statSync(skillMd);

  // Version bumped 0.16.1 -> 0.17.0 with zero content change
  const diff = compareSkillsDirs({ sourceDir, targetDir, version: '0.17.0' });
  assert.equal(diff.contentInSync, true);
  assert.equal(diff.inSync, true);
  assert.equal(diff.metadataOnlyDrift, true);
  assert.equal(diff.strictInSync, false);

  const inspected = inspectSkillsSyncStatus({ sourceDir, targetDirs: [targetDir], version: '0.17.0' });
  assert.equal(inspected.targets[0].contentInSync, true);
  assert.equal(inspected.targets[0].metadataOnlyDrift, true);
  assert.equal(inspected.targets[0].needsSync, false);

  // Metadata-only fast path updates paperquay-skill.json in place without touching SKILL.md
  const fastSync = syncSkillsTargetsAtomic({
    sourceDir,
    targetDirs: [targetDir],
    version: '0.17.0',
    backupRootDir,
  });
  assert.equal(fastSync.ok, true);
  const afterStat = statSync(skillMd);
  assert.equal(afterStat.ino, beforeStat.ino);
  assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
  assert.equal(afterStat.nlink, 2);

  // resolveCurrentAppVersion SSOT priority: version > app.getVersion() > bundleManifest > packageJson
  const manifestPath = path.join(dir, 'bundle-manifest.json');
  const pkgJsonPath = path.join(dir, 'package.json');
  writeFileSync(manifestPath, JSON.stringify({ version: '0.17.5' }), 'utf8');
  writeFileSync(pkgJsonPath, JSON.stringify({ version: '0.17.4' }), 'utf8');
  assert.equal(resolveCurrentAppVersion({ version: '0.18.0', app: { getVersion: () => '0.17.9' }, bundleManifestPath: manifestPath, packageJsonPath: pkgJsonPath }), '0.18.0');
  assert.equal(resolveCurrentAppVersion({ app: { getVersion: () => '0.17.9' }, bundleManifestPath: manifestPath, packageJsonPath: pkgJsonPath }), '0.17.9');
  assert.equal(resolveCurrentAppVersion({ bundleManifestPath: manifestPath, packageJsonPath: pkgJsonPath }), '0.17.5');
  assert.equal(resolveCurrentAppVersion({ packageJsonPath: pkgJsonPath }), '0.17.4');
});

test('T1-4: multi-host discovery (Trae CN + T3 Code), exact description regex & info health, semantic path equivalence, and RT-P0-2 ancestor symlink guard', () => {
  const dir = makeCaseDir('t1-4-hosts-and-security');
  const fakeHome = path.join(dir, 'home');
  const appData = path.join(fakeHome, 'AppData', 'Roaming');
  const fakeAppDir = path.join(dir, 'app');
  const fakeExe = path.join(fakeAppDir, 'PaperQuay.exe');
  const fakeServer = path.join(fakeAppDir, 'resources', 'paperquay-mcp', 'server.cjs');
  const fakeData = path.join(dir, 'data');

  mkdirSync(path.dirname(fakeServer), { recursive: true });
  mkdirSync(fakeData, { recursive: true });
  writeFileSync(fakeExe, 'exe', 'utf8');
  writeFileSync(fakeServer, '// server', 'utf8');

  // Seed Antigravity, Codex, Proma, Trae CN (dual paths), and T3 Code (2 profiles)
  const agPath = path.join(fakeHome, '.gemini', 'config', 'mcp_config.json');
  const codexPath = path.join(fakeHome, '.codex', 'config.toml');
  const promaPath = path.join(fakeHome, '.proma', 'agent-workspaces', 'ws-alpha', 'mcp.json');
  const traeUserPath = path.join(appData, 'Trae CN', 'User', 'mcp.json');
  const traeHomePath = path.join(fakeHome, '.trae-cn', 'mcp.json');
  const t3Profile1 = path.join(fakeHome, '.t3', 'userdata', 'providers', 'antigravity', 'abcdef123456', 'config', 'mcp_config.json');
  const t3Profile2Dir = path.join(fakeHome, '.t3', 'userdata', 'providers', 'antigravity', '999988887777', 'config');

  for (const p of [agPath, codexPath, promaPath, traeUserPath, traeHomePath, t3Profile1]) {
    mkdirSync(path.dirname(p), { recursive: true });
  }
  mkdirSync(t3Profile2Dir, { recursive: true });

  writeFileSync(agPath, JSON.stringify({ mcpServers: { paperquay: { command: fakeExe, args: [fakeServer, '--data-dir', fakeData], env: { ELECTRON_RUN_AS_NODE: '1' } } } }), 'utf8');
  writeFileSync(codexPath, `[mcp_servers.paperquay]\ncommand = ${JSON.stringify(fakeExe)}\nargs = [${JSON.stringify(fakeServer)}, "--data-dir", ${JSON.stringify(fakeData)}]\nenv = { ELECTRON_RUN_AS_NODE = "1" }\n`, 'utf8');
  writeFileSync(promaPath, JSON.stringify({
    servers: {
      paperquay: {
        type: 'stdio',
        command: fakeExe,
        args: [fakeServer, '--data-dir', fakeData],
        env: { ELECTRON_RUN_AS_NODE: '1' },
        description: `PaperQuay 0.16.1 本地文献库（${TOOLS.length} 工具）`,
        enabled: true,
      },
    },
  }), 'utf8');
  // Trae CN uses forward slashes on Windows to test semantic path equivalence
  const forwardExe = fakeExe.replace(/\\/g, '/');
  const forwardServer = fakeServer.replace(/\\/g, '/');
  const forwardData = fakeData.replace(/\\/g, '/');
  writeFileSync(traeUserPath, JSON.stringify({
    mcpServers: {
      paperquay: {
        command: forwardExe,
        args: [forwardServer, '--data-dir', forwardData],
        env: { ELECTRON_RUN_AS_NODE: '1' },
      },
    },
  }, null, 2) + '\n', 'utf8');
  writeFileSync(traeHomePath, JSON.stringify({ mcpServers: {} }), 'utf8');
  writeFileSync(t3Profile1, JSON.stringify({
    mcpServers: {
      paperquay: {
        command: fakeExe,
        args: [fakeServer, '--data-dir', fakeData],
        env: { ELECTRON_RUN_AS_NODE: '1' },
      },
    },
  }), 'utf8');

  const detected = detectExternalMcpClients({
    homeDir: fakeHome,
    env: { APPDATA: appData },
    platform: 'win32',
    includeUnconfigured: true,
    expectedVersion: pkg.version,
    expectedToolCount: TOOLS.length,
    expectedEntry: fakeServer,
    expectedCommand: fakeExe,
    expectedParallelWrite: false,
  });

  // All host families discovered consistently
  assert.ok(detected.some((c: any) => c.clientType === 'trae-cn' && c.configured === true));
  assert.ok(detected.some((c: any) => c.clientType === 'trae-cn' && c.configured === false));
  assert.ok(detected.some((c: any) => c.clientType === 't3-antigravity' && c.configured === true));
  assert.ok(detected.some((c: any) => c.clientType === 't3-antigravity' && c.configured === false));

  // Doctor discovery reuses the exact same engine
  const doctorDiscovered = discoverClientConfigs({ homeDir: fakeHome, env: { APPDATA: appData }, platform: 'win32' });
  assert.ok(doctorDiscovered.some((c: any) => c.clientType === 'proma'));
  assert.ok(doctorDiscovered.some((c: any) => c.clientType === 'trae-cn'));
  assert.ok(doctorDiscovered.some((c: any) => c.clientType === 't3-antigravity'));

  // Description version-only lag => descriptionStale=true, metadataOnlyDrift=true, health='info', no npm run mcp:sync-config
  const proma = detected.find((c: any) => c.clientType === 'proma');
  assert.equal(proma.descriptionStale, true);
  assert.equal(proma.metadataOnlyDrift, true);
  assert.equal(proma.health, 'info');
  assert.equal(proma.needsSync, false);
  const allPromaText = [...proma.issues, ...proma.warnings, ...proma.notes].join('\n');
  assert.doesNotMatch(allPromaText, /npm run mcp:sync-config/);

  // Exact regex rejects substring match like "10.17.0" when expected is "0.17.0"
  const falsePositiveCheck = diagnoseMcpClientEntry({
    label: 'Proma-regex',
    configPath: promaPath,
    entry: {
      format: 'proma-json',
      command: fakeExe,
      args: [fakeServer, '--data-dir', fakeData],
      env: { ELECTRON_RUN_AS_NODE: '1' },
      description: `PaperQuay 10.17.0 test（${TOOLS.length} 工具）`,
    },
    expectedVersion: '0.17.0',
    expectedToolCount: TOOLS.length,
  });
  assert.equal(falsePositiveCheck.descriptionStale, true);
  assert.equal(falsePositiveCheck.metadataOnlyDrift, true);

  const doctorInfo = inspectMcpConfigEntry(
    'Proma',
    promaPath,
    {
      format: 'proma-json',
      command: fakeExe,
      args: [fakeServer, '--data-dir', fakeData],
      env: { ELECTRON_RUN_AS_NODE: '1' },
      description: `PaperQuay 0.16.1 test（${TOOLS.length} 工具）`,
    },
    { expectedVersion: pkg.version, expectedToolCount: TOOLS.length },
  );
  assert.equal(doctorInfo.level, 'INFO');

  // Semantic path equivalence: forward slashes in Trae CN do NOT trigger rewrite/backup
  const preview = previewMcpClientSyncAtomic({
    targets: [{ id: 'trae-cn:user', configPath: traeUserPath, label: 'Trae CN (User)', format: 'mcpServers-json' }],
    desiredConfig: {
      command: fakeExe,
      args: [fakeServer, '--data-dir', fakeData],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    },
    allowParallelWrite: false,
    platform: 'win32',
  });
  assert.equal(preview.ok, true);
  assert.equal(preview.items[0].action, 'up-to-date');

  const syncSkip = syncMcpClientConfigsAtomic({
    targets: [{ id: 'trae-cn:user', configPath: traeUserPath, label: 'Trae CN (User)', format: 'mcpServers-json' }],
    desiredConfig: {
      command: fakeExe,
      args: [fakeServer, '--data-dir', fakeData],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    },
    allowParallelWrite: false,
    platform: 'win32',
  });
  assert.equal(syncSkip.ok, true);
  assert.equal(syncSkip.skippedCount, 1);
  assert.equal(syncSkip.updatedCount, 0);

  // RT-P0-2: Existing directory beneath an ancestor symlink/junction MUST be rejected even when allowedRoots includes it!
  const realOuter = path.join(dir, 'real-outer');
  const realNested = path.join(realOuter, 'nested-skills');
  const linkOuter = path.join(dir, 'link-outer');
  mkdirSync(realNested, { recursive: true });
  symlinkSync(realOuter, linkOuter, process.platform === 'win32' ? 'junction' : 'dir');
  const escapedNested = path.join(linkOuter, 'nested-skills');

  assert.throws(
    () => assertSafeSyncTargetPath(escapedNested, { expectKind: 'dir', allowedRoots: [escapedNested] }),
    /SYMLINK_TARGET_FORBIDDEN/,
  );

  // Authorized custom skills dir succeeds while unauthorized dir is blocked under enforceAuthorizedTargets
  const customSkillsDir = path.join(dir, 'custom-drive-sim', 'my-skills');
  const unauthorizedSkillsDir = path.join(dir, 'unauthorized-skills');
  mkdirSync(customSkillsDir, { recursive: true });
  mkdirSync(unauthorizedSkillsDir, { recursive: true });
  const authSkillsRes = syncBundledSkills({
    targetDirs: [customSkillsDir, unauthorizedSkillsDir],
    customSkillDirs: [customSkillsDir],
    sourceDir: path.join(repoRoot, 'skills'),
    dataDir: fakeData,
    homeDir: fakeHome,
    enforceAuthorizedTargets: true,
    version: pkg.version,
  });
  assert.equal(authSkillsRes.ok, false);
  assert.equal(authSkillsRes.updatedCount, 1);
  assert.equal(authSkillsRes.failedCount, 1);
  assert.equal(authSkillsRes.results[0].status, 'updated');
  assert.match(String(authSkillsRes.results[1].error), /PATH_OUTSIDE_ALLOWED_ROOT/);

  // Unauthorized MCP client path rejected under enforceAuthorizedTargets
  const rogueConfig = path.join(dir, 'rogue-mcp.json');
  writeFileSync(rogueConfig, '{"mcpServers":{}}\n', 'utf8');
  const rogueRes = syncMcpClientConfigs({
    targets: [rogueConfig],
    homeDir: fakeHome,
    env: { APPDATA: appData },
    dataDir: fakeData,
    enforceAuthorizedTargets: true,
  });
  assert.equal(rogueRes.ok, false);
  assert.equal(rogueRes.failedCount, 1);
  assert.match(String(rogueRes.results[0].error), /PATH_OUTSIDE_ALLOWED_ROOT/);
});

test('UI: McpSettingsSection defaults canonical-shared skills UNCHECKED, infers env-free launchMode, and groups multi-instance hosts', async () => {
  const bundleDir = makeCaseDir('ui-wave1');
  const outfile = path.join(bundleDir, 'mcp-section-wave1.mjs');
  await esbuild({
    entryPoints: [path.join(repoRoot, 'src/app/settings/McpSettingsSection.tsx')],
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'browser',
    jsx: 'automatic',
    external: ['react', 'react-dom', 'react/jsx-runtime'],
    define: {
      'import.meta.env.DEV': 'false',
      'import.meta.env.PROD': 'true',
      'import.meta.env.MODE': '"production"',
    },
  });

  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevNavigator = globalThis.navigator;
  const prevHTMLElement = globalThis.HTMLElement;
  const prevActEnv = (globalThis as any).IS_REACT_ACT_ENVIRONMENT;

  (globalThis as any).window = dom.window;
  (globalThis as any).document = dom.window.document;
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
  (globalThis as any).HTMLElement = dom.window.HTMLElement;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

  (dom.window as any).paperquay = {
    invoke: async (cmd: string) => {
      if (cmd === 'mcp_get_client_config') {
        return {
          mode: 'installed',
          entry: 'C:\\PaperQuay\\resources\\paperquay-mcp\\server.cjs',
          entryExists: true,
          command: 'C:\\PaperQuay\\PaperQuay.exe',
          args: ['C:\\PaperQuay\\resources\\paperquay-mcp\\server.cjs'],
          env: { ELECTRON_RUN_AS_NODE: '1' },
          mcpAllowParallelWrite: false,
          dataDir: 'C:\\Data',
          nodeVersion: '22.18.0',
          embeddedNodeSatisfiesSqlite: true,
          systemNodeVersion: '22.18.0',
          systemNodeSatisfiesSqlite: true,
          launchHint: 'hint',
          snippets: { proma: '{}', claude: '{}', codex: '' },
          envFreeLauncher: { supported: true },
          envFreeSnippets: { proma: '{}', claude: '{}', codex: '' },
          bundleVersion: pkg.version,
          toolCount: TOOLS.length,
          bundleProblems: [],
          cliStatus: {
            installed: true,
            available: true,
            entry: 'C:\\PaperQuay\\resources\\paperquay-mcp\\cli.cjs',
            wrapperPath: 'C:\\PaperQuay\\pq.cmd',
            wrapperExists: true,
            onPath: true,
            healthy: true,
          },
          detectedClients: [
            {
              id: 'proma:ws1',
              clientType: 'proma',
              label: 'Proma (ws1)',
              configPath: 'C:\\Users\\me\\.proma\\agent-workspaces\\ws1\\mcp.json',
              format: 'proma-json',
              exists: true,
              configured: true,
              status: 'healthy',
              envFree: true,
              command: 'cmd.exe',
              args: ['/d', '/c', 'C:\\PaperQuay\\resources\\paperquay-mcp\\paperquay-mcp.cmd'],
              env: {},
              installedVersion: '0.17.0',
              installedToolCount: TOOLS.length,
              installedToolNamesHash: null,
              hasRunAsNode: false,
              hasParallelWrite: false,
              descriptionStale: true,
              metadataOnlyDrift: true,
              stalePath: false,
              health: 'info',
              needsSync: false,
              issues: [],
              warnings: [],
              notes: ['description version lags behind v0.17.0'],
            },
            {
              id: 'proma:ws2',
              clientType: 'proma',
              label: 'Proma (ws2)',
              configPath: 'C:\\Users\\me\\.proma\\agent-workspaces\\ws2\\mcp.json',
              format: 'proma-json',
              exists: true,
              configured: true,
              status: 'healthy',
              envFree: true,
              command: 'cmd.exe',
              args: ['/d', '/c', 'C:\\PaperQuay\\resources\\paperquay-mcp\\paperquay-mcp.cmd'],
              env: {},
              installedVersion: '0.17.0',
              installedToolCount: TOOLS.length,
              installedToolNamesHash: null,
              hasRunAsNode: false,
              hasParallelWrite: false,
              descriptionStale: false,
              metadataOnlyDrift: false,
              stalePath: false,
              health: 'healthy',
              needsSync: false,
              issues: [],
              warnings: [],
              notes: [],
            },
          ],
          skillsStatus: {
            sourceDir: 'C:\\PaperQuay\\resources\\paperquay-skills',
            sourceExists: true,
            version: pkg.version,
            sourceSkillNames: ['paperquay-cli'],
            targets: [
              {
                targetDir: 'C:\\Users\\me\\.agent-skills-canonical',
                source: 'auto',
                exists: true,
                inSync: true,
                contentInSync: true,
                metadataOnlyDrift: true,
                strictInSync: false,
                missing: [],
                changed: [],
                missingMeta: [],
                staleMeta: ['paperquay-cli'],
                orphaned: [],
                needsSync: false,
                maxHardlinkCount: 27,
                hasHardlinks: true,
                referencedByLinks: ['C:\\Users\\me\\.codex\\skills', 'C:\\Users\\me\\.trae-cn\\skills', 'C:\\Users\\me\\.dsh\\skills'],
                managementKind: 'canonical-shared',
              },
              {
                targetDir: 'D:\\standalone-skills',
                source: 'custom',
                exists: true,
                inSync: false,
                contentInSync: false,
                metadataOnlyDrift: false,
                strictInSync: false,
                missing: ['paperquay-cli'],
                changed: [],
                missingMeta: [],
                staleMeta: [],
                orphaned: [],
                needsSync: true,
                maxHardlinkCount: 1,
                hasHardlinks: false,
                referencedByLinks: [],
                managementKind: 'standalone',
              },
            ],
            allInSync: false,
            anyNeedsSync: true,
          },
        };
      }
      return null;
    },
  };

  const container = dom.window.document.createElement('div');
  dom.window.document.body.append(container);
  const root = createRoot(container);

  try {
    const mod = await import(`file://${outfile.replace(/\\/g, '/')}`);
    const McpSettingsSection = mod.McpSettingsSection;
    const l = <T,>(zh: T) => zh;

    await act(async () => {
      root.render(React.createElement(McpSettingsSection, { active: true, l }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    // 1. Canonical-shared skills target defaults UNCHECKED, standalone out-of-sync defaults CHECKED
    const canonicalBox = container.querySelector<HTMLInputElement>('input[type="checkbox"][aria-label*=".agent-skills-canonical"]');
    const standaloneBox = container.querySelector<HTMLInputElement>('input[type="checkbox"][aria-label*="standalone-skills"]');
    assert.ok(canonicalBox);
    assert.ok(standaloneBox);
    assert.equal(canonicalBox.checked, false, 'canonical-shared skills target MUST default UNCHECKED');
    assert.equal(standaloneBox.checked, true, 'standalone out-of-sync skills target should default CHECKED');

    // 2. Shared canonical badge & metadata-only info badge are rendered
    const text = container.textContent || '';
    assert.match(text, /外部共享主仓 · 27 处硬链接 · 3 个 CLI 软链引用/);
    assert.match(text, /内容已同步 · 元数据可刷新/);

    // 3. Initial launchMode inferred as 'env-free' when all configured clients are env-free
    const envFreeRadio = (Array.from(container.querySelectorAll('[role="radio"]')) as HTMLElement[])
      .find((el) => (el.textContent || '').includes('免环境变量兼容模式'));
    assert.ok(envFreeRadio);
    assert.equal(envFreeRadio.getAttribute('aria-checked'), 'true', 'launchMode should auto-infer env-free');

    // 4. Multi-instance Proma family renders inside collapsible group + bulk controls exist
    assert.match(text, /Proma 工作区 \(2\)/);
    assert.match(text, /全选待更新/);
    assert.match(text, /清空选择/);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    (globalThis as any).window = prevWindow;
    (globalThis as any).document = prevDocument;
    if (prevNavigator !== undefined) {
      Object.defineProperty(globalThis, 'navigator', { value: prevNavigator, configurable: true });
    }
    (globalThis as any).HTMLElement = prevHTMLElement;
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
  }
});
