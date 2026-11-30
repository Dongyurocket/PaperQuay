#!/usr/bin/env node
'use strict';

/**
 * 把仓库 skills/ 中的 paperquay-* 技能同步到 Agent 工作区的 skills 目录。
 *
 * 仓库是唯一事实源：修改 SKILL.md 后运行 `npm run skills:sync`，
 * `npm run mcp:doctor` 会用 --check 校验目标是否与仓库一致。
 *
 * 用法：
 *   node scripts/sync-skills.cjs                 # 同步
 *   node scripts/sync-skills.cjs --check         # 只检查，不一致时退出码 1
 *   node scripts/sync-skills.cjs --target=DIR    # 指定目标目录
 *   node scripts/sync-skills.cjs --dry-run       # 打印将发生的变更
 */

const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const SOURCE_DIR = path.join(REPO_ROOT, 'skills');
const VERSION = require(path.join(REPO_ROOT, 'package.json')).version;
const META_FILE = 'paperquay-skill.json';
const PREFIX = 'paperquay-';

function parseArgs(argv) {
  const options = { check: false, dryRun: false, target: '' };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--check') options.check = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--target' && argv[index + 1]) {
      options.target = argv[index + 1];
      index += 1;
    } else if (arg.startsWith('--target=')) options.target = arg.slice('--target='.length);
  }
  return options;
}

function defaultTarget() {
  const fromEnv = process.env.PAPERQUAY_SKILLS_DIR;
  if (fromEnv) return path.resolve(fromEnv);
  // 仓库位于 <workspace>/workspace-files，Agent 工作区的 skills 是同级的 skills/。
  return path.resolve(REPO_ROOT, '..', 'skills');
}

function listSkillNames(rootDir) {
  if (!fs.existsSync(rootDir)) return [];
  return fs.readdirSync(rootDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(PREFIX))
    .filter((entry) => fs.existsSync(path.join(rootDir, entry.name, 'SKILL.md')))
    .map((entry) => entry.name)
    .sort();
}

function readSkillDir(dir) {
  const skillPath = path.join(dir, 'SKILL.md');
  if (!fs.existsSync(skillPath)) return null;
  return {
    content: fs.readFileSync(skillPath),
    metaPath: path.join(dir, META_FILE),
    meta: fs.existsSync(path.join(dir, META_FILE))
      ? JSON.parse(fs.readFileSync(path.join(dir, META_FILE), 'utf8'))
      : null,
  };
}

function compareSkills({ sourceDir = SOURCE_DIR, targetDir = defaultTarget() } = {}) {
  const sourceNames = listSkillNames(sourceDir);
  const targetNames = listSkillNames(targetDir);
  const missing = sourceNames.filter((name) => !targetNames.includes(name));
  const staleMeta = [];
  const changed = [];

  for (const name of sourceNames) {
    const source = readSkillDir(path.join(sourceDir, name));
    const target = readSkillDir(path.join(targetDir, name));
    if (!target) continue;
    if (!source.content.equals(target.content)) {
      changed.push(name);
      continue;
    }
    if (source.meta && target.meta && source.meta.version !== VERSION) {
      staleMeta.push(name);
    }
  }

  const orphaned = targetNames.filter((name) => !sourceNames.includes(name));
  return { sourceNames, targetNames, missing, changed, staleMeta, orphaned };
}

function copySkill(name, { sourceDir, targetDir, dryRun }) {
  const from = path.join(sourceDir, name);
  const to = path.join(targetDir, name);
  if (dryRun) {
    console.log(`[dry-run] ${name} -> ${to}`);
    return;
  }
  fs.rmSync(to, { recursive: true, force: true });
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const sourcePath = path.join(from, entry.name);
    const targetPath = path.join(to, entry.name);
    if (entry.isDirectory()) fs.cpSync(sourcePath, targetPath, { recursive: true });
    else fs.copyFileSync(sourcePath, targetPath);
  }
  fs.writeFileSync(path.join(to, META_FILE), JSON.stringify({
    name,
    version: VERSION,
    source: path.relative(REPO_ROOT, from).replace(/\\/g, '/'),
    syncedAt: new Date().toISOString(),
  }, null, 2) + '\n');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const targetDir = args.target ? path.resolve(args.target) : defaultTarget();

  if (!fs.existsSync(SOURCE_DIR)) {
    console.error(`Skills source not found: ${SOURCE_DIR}`);
    process.exit(2);
  }

  const diff = compareSkills({ targetDir });

  if (args.check) {
    const problems = [];
    if (diff.missing.length > 0) problems.push(`missing: ${diff.missing.join(', ')}`);
    if (diff.changed.length > 0) problems.push(`stale content: ${diff.changed.join(', ')}`);
    if (diff.staleMeta.length > 0) problems.push(`stale version: ${diff.staleMeta.join(', ')}`);
    if (diff.orphaned.length > 0) problems.push(`orphaned: ${diff.orphaned.join(', ')}`);
    if (problems.length > 0) {
      console.error(`PaperQuay skills out of sync with ${targetDir}`);
      for (const problem of problems) console.error(`- ${problem}`);
      console.error('Run `npm run skills:sync` to update.');
      process.exit(1);
    }
    console.log(`PaperQuay skills in sync (${diff.sourceNames.length}): ${diff.sourceNames.join(', ')}`);
    return;
  }

  for (const name of diff.sourceNames) {
    copySkill(name, { sourceDir: SOURCE_DIR, targetDir, dryRun: args.dryRun });
  }
  for (const name of diff.orphaned) {
    const target = path.join(targetDir, name);
    if (args.dryRun) {
      console.log(`[dry-run] remove orphaned ${target}`);
    } else {
      fs.rmSync(target, { recursive: true, force: true });
      console.log(`removed orphaned ${name}`);
    }
  }

  console.log(`${args.dryRun ? 'Would sync' : 'Synced'} ${diff.sourceNames.length} PaperQuay skills -> ${targetDir}`);
}

if (require.main === module) main();

module.exports = { compareSkills, defaultTarget, listSkillNames, SOURCE_DIR, VERSION };
