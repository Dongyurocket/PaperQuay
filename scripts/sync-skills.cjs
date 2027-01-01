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
 *   node scripts/sync-skills.cjs --dry-run             # 打印将发生的变更
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const SOURCE_DIR = path.join(REPO_ROOT, 'skills');
const META_FILE = 'paperquay-skill.json';
const PREFIX = 'paperquay-';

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

function safeRealpath(dirPath) {
  try {
    return fs.realpathSync(dirPath);
  } catch {
    return path.resolve(dirPath);
  }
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
 * 当 `includeEmpty: true`（由 `--init` 启用）时，也会纳入已存在但尚无 paperquay-* 目录的标准目标目录以便初始化。
 */
function detectSkillTargets({ homeDir = os.homedir(), repoRoot = REPO_ROOT, includeEmpty = false } = {}) {
  const fromEnv = process.env.PAPERQUAY_SKILLS_DIR;
  const candidates = [
    ...(fromEnv ? [path.resolve(fromEnv)] : []),
    path.resolve(repoRoot, '..', 'skills'),
    path.join(homeDir, '.agent-skills-canonical'),
    path.join(homeDir, '.claude', 'skills'),
    path.join(homeDir, '.codex', 'skills'),
    path.join(homeDir, '.agents', 'skills'),
  ];

  const seen = new Set();
  const resolved = [];
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    // 只收集同级默认目录、env 指定目录，或已经包含 paperquay-* 真实目录（非指向其他目录的软链）的目标
    const isExplicit = Boolean(fromEnv && path.resolve(candidate) === path.resolve(fromEnv))
      || path.resolve(candidate) === path.resolve(repoRoot, '..', 'skills');
    const entries = (() => {
      try {
        return fs.readdirSync(candidate, { withFileTypes: true }).filter((e) => e.name.startsWith(PREFIX));
      } catch {
        return [];
      }
    })();

    if (!isExplicit && !includeEmpty && entries.length === 0) continue;
    // 若该目录下全部 paperquay-* 都是软链（例如 ~/.claude/skills -> ~/.agent-skills-canonical），跳过避免破坏软链
    if (!isExplicit && entries.length > 0 && entries.every((entry) => entry.isSymbolicLink())) continue;

    const real = safeRealpath(candidate);
    if (seen.has(real)) continue;
    seen.add(real);
    resolved.push(candidate);
  }

  return resolved.length > 0 ? resolved : [defaultTarget()];
}

function listSkillNames(rootDir) {
  if (!fs.existsSync(rootDir)) return [];
  return fs.readdirSync(rootDir, { withFileTypes: true })
    .filter((entry) => (entry.isDirectory() || entry.isSymbolicLink()) && entry.name.startsWith(PREFIX))
    .filter((entry) => fs.existsSync(path.join(rootDir, entry.name, 'SKILL.md')))
    .map((entry) => entry.name)
    .sort();
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

const crypto = require('node:crypto');

function hashSkillDirectory(rootDir, entrypoint = null) {
  const hash = crypto.createHash('sha256');
  const files = [];
  const walk = (dir, prefix = '') => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (prefix === '' && entry.name === META_FILE) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        files.push({ rel, full });
      } else if (entry.isSymbolicLink()) {
        files.push({ rel, full, link: true });
      }
    }
  };
  walk(rootDir);
  for (const { rel, full, link } of files) {
    hash.update(rel);
    hash.update('\0');
    if (link) hash.update(`symlink:${fs.readlinkSync(full)}`);
    else if (rel === 'SKILL.md' && entrypoint) hash.update(entrypoint);
    else hash.update(fs.readFileSync(full));
    hash.update('\0');
  }
  return hash.digest('hex');
}

function readSkillDir(dir) {
  const skillPath = path.join(dir, 'SKILL.md');
  if (!fs.existsSync(skillPath)) return null;
  const metaPath = path.join(dir, META_FILE);
  return {
    content: fs.readFileSync(skillPath),
    dirHash: hashSkillDirectory(dir),
    metaPath,
    meta: fs.existsSync(metaPath) ? readJsonSafe(metaPath) : null,
  };
}

function compareSkills({ sourceDir = SOURCE_DIR, targetDir = defaultTarget(), version = getCurrentVersion() } = {}) {
  const sourceNames = listSkillNames(sourceDir);
  const targetNames = listSkillNames(targetDir);
  const missing = sourceNames.filter((name) => !targetNames.includes(name));
  const missingMeta = [];
  const staleMeta = [];
  const changed = [];

  for (const name of sourceNames) {
    const source = readSkillDir(path.join(sourceDir, name));
    const target = readSkillDir(path.join(targetDir, name));
    if (!source || !target) continue;
    if (source.dirHash !== target.dirHash) {
      changed.push(name);
      continue;
    }
    if (!target.meta) {
      missingMeta.push(name);
    } else if (target.meta.version !== version) {
      staleMeta.push(name);
    }
  }

  const orphaned = targetNames.filter((name) => !sourceNames.includes(name));
  return { sourceNames, targetNames, missing, changed, missingMeta, staleMeta, orphaned };
}

function copySkill(name, { sourceDir, targetDir, dryRun = false, version = getCurrentVersion() }) {
  const from = path.join(sourceDir, name);
  const rawTo = path.join(targetDir, name);
  // 若目标本身是符号链接，写到其真实目录以免破坏跨客户端软链
  let to = rawTo;
  if (fs.existsSync(rawTo)) {
    try {
      if (fs.lstatSync(rawTo).isSymbolicLink()) {
        to = fs.realpathSync(rawTo);
      }
    } catch {}
  }

  if (dryRun) {
    console.log(`[dry-run] ${name} -> ${to}`);
    return;
  }
  fs.mkdirSync(to, { recursive: true });
  const syncDirectory = (sourcePath, targetPath) => {
    const sourceEntries = fs.readdirSync(sourcePath, { withFileTypes: true });
    const sourceNames = new Set(sourceEntries.map((entry) => entry.name));
    for (const existing of fs.readdirSync(targetPath, { withFileTypes: true })) {
      if (sourceNames.has(existing.name) || existing.isSymbolicLink()) continue;
      const stalePath = path.join(targetPath, existing.name);
      fs.rmSync(stalePath, { recursive: true, force: true });
    }
    for (const entry of sourceEntries) {
      const sourceChild = path.join(sourcePath, entry.name);
      const targetChild = path.join(targetPath, entry.name);
      let targetStat;
      try { targetStat = fs.lstatSync(targetChild); } catch {}
      if (targetStat?.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (targetStat && !targetStat.isDirectory()) fs.rmSync(targetChild, { force: true });
        fs.mkdirSync(targetChild, { recursive: true });
        syncDirectory(sourceChild, targetChild);
      } else if (entry.isFile()) {
        fs.copyFileSync(sourceChild, targetChild);
      }
    }
  };
  syncDirectory(from, to);
  fs.writeFileSync(path.join(to, META_FILE), JSON.stringify({
    name,
    version,
    source: path.relative(REPO_ROOT, from).replace(/\\/g, '/'),
    syncedAt: new Date().toISOString(),
  }, null, 2) + '\n');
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

  for (const targetDir of targetDirs) {
    if (args.init && !args.dryRun && !fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }
    const diff = compareSkills({ targetDir, version });
    for (const name of diff.sourceNames) {
      copySkill(name, { sourceDir: SOURCE_DIR, targetDir, dryRun: args.dryRun, version });
    }
    for (const name of diff.orphaned) {
      const target = path.join(targetDir, name);
      if (args.dryRun) {
        console.log(`[dry-run] remove orphaned ${target}`);
      } else {
        if (fs.lstatSync(target).isSymbolicLink()) {
          console.log(`preserved orphaned symlink ${name} in ${targetDir}`);
        } else {
          fs.rmSync(target, { recursive: true, force: true });
          console.log(`removed orphaned ${name} from ${targetDir}`);
        }
      }
    }
    console.log(`${args.dryRun ? 'Would sync' : 'Synced'} ${diff.sourceNames.length} PaperQuay skills (v${version}) -> ${targetDir}`);
  }
}

if (require.main === module) main();

module.exports = {
  compareSkills,
  copySkill,
  defaultTarget,
  detectSkillTargets,
  hasAnyPaperQuaySkill,
  listSkillNames,
  parseArgs,
  SOURCE_DIR,
  VERSION,
};
