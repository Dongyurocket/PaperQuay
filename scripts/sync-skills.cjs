#!/usr/bin/env node
'use strict';

/**
 * 把仓库 skills/ 中的 paperquay-* 技能同步到 Agent 工作区或全局规范 skills 目录。
 *
 * 仓库是唯一事实源：修改 SKILL.md 后运行 `npm run skills:sync`，
 * `npm run mcp:doctor` 会用 --check 校验目标是否与仓库一致。
 *
 * 用法：
 *   node scripts/sync-skills.cjs                       # 同步默认目标（--sync 为兼容别名）
 *   node scripts/sync-skills.cjs --all                 # 同步所有自动探测到的本机目标目录
 *   node scripts/sync-skills.cjs --init                # 包含空的本机标准目标目录（或创建不存在的 --target）并初始化种子 skills
 *   node scripts/sync-skills.cjs --check               # 只检查，不一致时退出码 1
 *   node scripts/sync-skills.cjs --check --strict-version # 遇版本元数据过期/缺失亦返回非 0 退出码
 *   node scripts/sync-skills.cjs --target=DIR          # 指定目标目录（可多次传参）
 *   node scripts/sync-skills.cjs --backup-dir=DIR      # 指定外置备份目录（默认 ~/.paperquay/backups/skills-sync）
 *   node scripts/sync-skills.cjs --dry-run             # 打印将发生的变更
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const {
  SKILL_META_FILE,
  SKILL_PREFIX,
  assertFileNotSymlinkAndWritable,
  assertSkillTreeWritable,
  compareCodepoint,
  compareSkillsDirs,
  detectLocalSkillTargets,
  hashSkillDirectory,
  listSkillNames,
  resolveDefaultSkillsBackupRootDir,
  syncSkillsTargetsAtomic,
  writeFileInPlacePreservingHardlink,
} = require(path.join(REPO_ROOT, 'electron/shared/mcpClientDiagnostics.cjs'));

const SOURCE_DIR = path.join(REPO_ROOT, 'skills');
const META_FILE = SKILL_META_FILE;
const PREFIX = SKILL_PREFIX;

function getCurrentVersion() {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  return String(pkg.version || '');
}

const VERSION = getCurrentVersion();

function parseArgs(argv) {
  const options = {
    check: false,
    strictVersion: false,
    sync: false,
    dryRun: false,
    all: false,
    init: false,
    backupDir: '',
    targets: [],
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--check') options.check = true;
    else if (arg === '--strict-version') options.strictVersion = true;
    else if (arg === '--sync') options.sync = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--all') options.all = true;
    else if (arg === '--init') options.init = true;
    else if (arg === '--target' && argv[index + 1]) {
      options.targets.push(argv[index + 1]);
      index += 1;
    } else if (arg.startsWith('--target=')) {
      options.targets.push(arg.slice('--target='.length));
    } else if (arg === '--backup-dir' && argv[index + 1]) {
      options.backupDir = argv[index + 1];
      index += 1;
    } else if (arg.startsWith('--backup-dir=')) {
      options.backupDir = arg.slice('--backup-dir='.length);
    }
  }
  return options;
}

function defaultTarget() {
  const fromEnv = process.env.PAPERQUAY_SKILLS_DIR;
  if (fromEnv) return path.resolve(fromEnv);
  // 兼容传统布局（<workspace>/workspace-files 与同级 skills/）以及 ~/.agent-skills-canonical。
  const sibling = path.resolve(REPO_ROOT, '..', 'skills');
  if (fs.existsSync(sibling)) return sibling;
  const canonical = path.join(os.homedir(), '.agent-skills-canonical');
  if (fs.existsSync(canonical)) return canonical;
  return sibling;
}

function hasAnyPaperQuaySkill(dirPath) {
  if (!fs.existsSync(dirPath)) return false;
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true }).some(
      (entry) => entry.name.startsWith(PREFIX) && (entry.isDirectory() || entry.isSymbolicLink()),
    );
  } catch {
    return false;
  }
}

/**
 * 探测本机实际承载 paperquay-* skills 的非软链目录（按真实路径去重）。
 * 复用 `electron/shared/mcpClientDiagnostics.cjs::detectLocalSkillTargets`。
 */
function detectSkillTargets({ homeDir = os.homedir(), repoRoot = REPO_ROOT, includeEmpty = false } = {}) {
  const resolved = detectLocalSkillTargets({
    homeDir,
    env: process.env,
    repoRoot,
    includeEmpty,
  });
  return resolved.length > 0 ? resolved : [defaultTarget()];
}

function compareSkills({ sourceDir = SOURCE_DIR, targetDir = defaultTarget(), version = getCurrentVersion() } = {}) {
  return compareSkillsDirs({ sourceDir, targetDir, version });
}

function collectFiles(rootDir, { excludeRootMeta = true } = {}) {
  /** @type {Array<{ rel: string; full: string }>} */
  const files = [];
  if (!fs.existsSync(rootDir)) return files;
  const walk = (dir, prefix = '') => {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => compareCodepoint(a.name, b.name));
    for (const entry of entries) {
      if (excludeRootMeta && prefix === '' && entry.name === META_FILE) continue;
      if (entry.isSymbolicLink()) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        files.push({ rel, full });
      }
    }
  };
  walk(rootDir);
  return files;
}

/**
 * Hardlink-preserving in-place copy of a single skill directory.
 * Rejects symlink skill targets (consistent with SYMLINK_TARGET_FORBIDDEN) and
 * never deletes & recreates `paperquay-skill.json`.
 */
function copySkill(name, {
  sourceDir = SOURCE_DIR,
  targetDir = defaultTarget(),
  dryRun = false,
  version = getCurrentVersion(),
  syncedAt = new Date().toISOString(),
} = {}) {
  const from = path.join(sourceDir, name);
  const to = path.join(targetDir, name);

  if (fs.existsSync(to)) {
    const stat = fs.lstatSync(to);
    if (stat.isSymbolicLink()) {
      throw new Error(`SYMLINK_TARGET_FORBIDDEN: refusing to overwrite symbolic link skill ${to}`);
    }
  }

  if (dryRun) {
    console.log(`[dry-run] ${name} -> ${to}`);
    return { newFilesCreated: [], removedFiles: [] };
  }

  if (fs.existsSync(to)) {
    assertSkillTreeWritable(to);
  } else {
    fs.mkdirSync(to, { recursive: true });
  }

  const srcFiles = collectFiles(from, { excludeRootMeta: true });
  const dstFilesBefore = collectFiles(to, { excludeRootMeta: true });
  const srcRelSet = new Set(srcFiles.map((item) => item.rel));
  /** @type {string[]} */
  const newFilesCreated = [];
  /** @type {string[]} */
  const removedFiles = [];

  for (const { rel, full: srcChild } of srcFiles) {
    const dstChild = path.join(to, ...rel.split('/'));
    const res = writeFileInPlacePreservingHardlink(dstChild, fs.readFileSync(srcChild));
    if (res.created) newFilesCreated.push(`${name}/${rel}`);
  }

  // Remove stale non-symlink files (NEVER paperquay-skill.json).
  for (const { rel, full: staleChild } of dstFilesBefore) {
    if (srcRelSet.has(rel)) continue;
    fs.rmSync(staleChild, { force: true });
    removedFiles.push(`${name}/${rel}`);
  }

  // Update paperquay-skill.json IN PLACE (never rmSync + recreate).
  const metaPath = path.join(to, META_FILE);
  if (fs.existsSync(metaPath)) {
    assertFileNotSymlinkAndWritable(metaPath);
  }
  const contentHash = hashSkillDirectory(from);
  const metaPayload = `${JSON.stringify({
    name,
    version,
    contentHash,
    source: path.relative(REPO_ROOT, from).replace(/\\/g, '/'),
    syncedAt,
  }, null, 2)}\n`;
  const metaWrite = writeFileInPlacePreservingHardlink(metaPath, Buffer.from(metaPayload, 'utf8'));
  if (metaWrite.created) newFilesCreated.push(`${name}/${META_FILE}`);

  return { newFilesCreated, removedFiles };
}

function resolveTargets(args) {
  if (args.targets.length > 0) {
    return [...new Set(args.targets.map((dir) => path.resolve(dir)))];
  }
  if (process.env.PAPERQUAY_SKILLS_DIR && !args.all && !args.init) {
    return [path.resolve(process.env.PAPERQUAY_SKILLS_DIR)];
  }
  return detectSkillTargets({ includeEmpty: Boolean(args.init) });
}

// Only additive, uncommitted documentation lines can be pending locally.
// The installed tree must match HEAD's entrypoint and every other working file.
function hasPendingDocumentation(name, targetDir) {
  const file = `skills/${name}/SKILL.md`;
  const git = (args) => execFileSync('git', args, {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  try {
    const stats = git(['diff', '--numstat', 'HEAD', '--', file]).toString();
    if (!/^[1-9]\d*\t0\t/.test(stats)) return false;
    const committed = git(['cat-file', '--filters', `HEAD:${file}`]);
    return hashSkillDirectory(path.join(SOURCE_DIR, name), committed)
      === hashSkillDirectory(path.join(targetDir, name));
  } catch {
    return false;
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const version = getCurrentVersion();
  const targetDirs = resolveTargets(args);

  if (!fs.existsSync(SOURCE_DIR)) {
    console.error(`Skills source not found: ${SOURCE_DIR}`);
    process.exit(2);
  }

  if (args.check) {
    let hasFailure = false;
    for (const targetDir of targetDirs) {
      const diff = compareSkills({ targetDir, version });
      const problems = [];
      if (diff.missing.length > 0) problems.push(`missing: ${diff.missing.join(', ')}`);
      const autoDetected = !args.targets.length && !process.env.PAPERQUAY_SKILLS_DIR;
      const pending = diff.changed.filter((name) => autoDetected && hasPendingDocumentation(name, targetDir));
      const drift = diff.changed.filter((name) => !pending.includes(name));
      if (drift.length) problems.push(`stale content: ${drift.join(', ')}`);
      if (pending.length) console.log(`Pending SKILL.md edits (installed copy matches HEAD) at ${targetDir}: ${pending.join(', ')}`);
      if (diff.missingMeta.length) {
        if (args.strictVersion) problems.push(`missing metadata: ${diff.missingMeta.join(', ')}`);
        else console.log(`Missing metadata (content matches) at ${targetDir}: ${diff.missingMeta.join(', ')}`);
      }
      if (diff.staleMeta.length) {
        if (args.strictVersion) problems.push(`stale version metadata: ${diff.staleMeta.join(', ')}`);
        else console.log(`Version only (content matches) at ${targetDir}: ${diff.staleMeta.join(', ')}`);
      }
      if (diff.orphaned.length > 0) problems.push(`orphaned: ${diff.orphaned.join(', ')}`);
      if (problems.length > 0) {
        hasFailure = true;
        console.error(`PaperQuay skills out of sync with ${targetDir}`);
        for (const problem of problems) console.error(`- ${problem}`);
      } else {
        console.log(`PaperQuay skills check passed (${diff.sourceNames.length}) at ${targetDir}: ${diff.sourceNames.join(', ')}`);
      }
    }
    if (hasFailure) {
      console.error('Run `npm run skills:sync` (or `node scripts/sync-skills.cjs --all`) to update.');
      process.exit(1);
    }
    return;
  }

  if (args.dryRun) {
    for (const targetDir of targetDirs) {
      const diff = compareSkills({ targetDir, version });
      for (const name of diff.sourceNames) {
        copySkill(name, { sourceDir: SOURCE_DIR, targetDir, dryRun: true, version });
      }
      for (const name of diff.orphaned) {
        console.log(`[dry-run] remove orphaned ${path.join(targetDir, name)}`);
      }
      console.log(`Would sync ${diff.sourceNames.length} PaperQuay skills (v${version}) -> ${targetDir}`);
    }
    return;
  }

  const backupRootDir = args.backupDir
    ? path.resolve(args.backupDir)
    : resolveDefaultSkillsBackupRootDir();

  const report = syncSkillsTargetsAtomic({
    sourceDir: SOURCE_DIR,
    targetDirs,
    version,
    backupRootDir,
    createMissingDir: Boolean(args.init),
  });

  for (const item of report.results) {
    if (item.status === 'failed') {
      console.error(`Failed to sync PaperQuay skills -> ${item.target}: ${item.error}`);
      continue;
    }
    const count = item.syncedSkills?.length ?? listSkillNames(SOURCE_DIR).length;
    console.log(`Synced ${count} PaperQuay skills (v${version}) -> ${item.target}`);
    if (item.newFilesCreatedInHardlinkedTarget && item.newFilesCreatedInHardlinkedTarget.length > 0) {
      console.log(`  Notice (hardlinked target): created new file(s) not yet linked in external workspaces: ${item.newFilesCreatedInHardlinkedTarget.join(', ')}`);
    }
    if (item.removedFilesInHardlinkedTarget && item.removedFilesInHardlinkedTarget.length > 0) {
      console.log(`  Notice (hardlinked target): removed file(s) from canonical dir only: ${item.removedFilesInHardlinkedTarget.join(', ')}`);
    }
  }

  if (!report.ok) {
    process.exit(1);
  }
}

if (require.main === module) main();

module.exports = {
  compareSkills,
  copySkill,
  defaultTarget,
  detectSkillTargets,
  hasAnyPaperQuaySkill,
  hashSkillDirectory,
  listSkillNames,
  parseArgs,
  SOURCE_DIR,
  VERSION,
};
