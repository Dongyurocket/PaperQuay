#!/usr/bin/env node
'use strict';

/**
 * PaperQuay MCP 自检：版本、工具数、文档一致性、数据目录、索引状态、
 * Agent skills 同步状态与 Proma MCP 配置描述。
 *
 * 用法：npm run mcp:doctor [-- --json] [-- --config=PATH]
 */

const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const { DatabaseSync } = require(path.join(REPO_ROOT, 'electron/backend/nodeSqlite.cjs'));
const { TOOLS, SERVER_VERSION } = require(path.join(REPO_ROOT, 'electron/mcp/mcpTools.cjs'));
const { resolveAppPaths } = require(path.join(REPO_ROOT, 'electron/mcp/knowledgeMcpService.cjs'));
const { compareSkills, defaultTarget } = require('./sync-skills.cjs');

const PKG = require(path.join(REPO_ROOT, 'package.json'));
const DOC_PATH = path.join(REPO_ROOT, 'docs/MCP_AGENT_INTEGRATION.md');

function parseArgs(argv) {
  const options = { json: false, config: '' };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') options.json = true;
    else if (arg === '--config' && argv[index + 1]) {
      options.config = argv[index + 1];
      index += 1;
    } else if (arg.startsWith('--config=')) options.config = arg.slice('--config='.length);
  }
  return options;
}

function add(checks, level, name, detail) {
  checks.push({ level, name, detail });
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function countRows(dbPath, sql) {
  if (!fs.existsSync(dbPath)) return null;
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db.prepare(sql).get();
    return row ? Number(Object.values(row)[0]) || 0 : 0;
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch {}
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const checks = [];

  const [major, minor] = String(process.versions.node).split('.').map(Number);
  const nodeOk = major > 22 || (major === 22 && minor >= 13);
  add(checks, nodeOk ? 'PASS' : 'FAIL', 'Node.js', `${process.versions.node} (requires >= 22.13 for node:sqlite)`);

  add(
    checks,
    SERVER_VERSION === PKG.version ? 'PASS' : 'FAIL',
    'MCP server version',
    `${SERVER_VERSION} (package.json ${PKG.version})`,
  );
  add(checks, TOOLS.length > 0 ? 'PASS' : 'FAIL', 'MCP tools', `${TOOLS.length} tools`);

  let docToolCount = null;
  try {
    const doc = fs.readFileSync(DOC_PATH, 'utf8');
    const match = doc.match(/共\s*(\d+)\s*个工具/);
    docToolCount = match ? Number(match[1]) : null;
  } catch {}
  if (docToolCount === null) {
    add(checks, 'WARN', 'Docs tool count', 'docs/MCP_AGENT_INTEGRATION.md has no "共 N 个工具" line');
  } else {
    add(
      checks,
      docToolCount === TOOLS.length ? 'PASS' : 'FAIL',
      'Docs tool count',
      `docs says ${docToolCount}, registry has ${TOOLS.length}`,
    );
  }

  const paths = resolveAppPaths();
  const libraryCount = countRows(paths.libraryDatabasePath, 'SELECT COUNT(*) FROM papers');
  const ragReady = countRows(
    paths.ragDatabasePath,
    "SELECT COUNT(DISTINCT document_key) FROM rag_indexes WHERE status = 'ready' AND source_type != 'note'",
  );
  const noteCount = countRows(paths.notesDatabasePath, 'SELECT COUNT(*) FROM notes WHERE deleted_at IS NULL');
  add(
    checks,
    libraryCount === null ? 'WARN' : 'PASS',
    'Data directory',
    libraryCount === null
      ? `${paths.dataDir} (library database not found; set --data-dir or PAPERQUAY_DATA_DIR)`
      : `${paths.dataDir} · papers ${libraryCount} · ready indexes ${ragReady ?? 'n/a'} · notes ${noteCount ?? 'n/a'}`,
  );

  const skillsTarget = defaultTarget();
  if (!fs.existsSync(skillsTarget)) {
    add(checks, 'WARN', 'Agent skills', `target directory not found: ${skillsTarget}`);
  } else {
    const diff = compareSkills({ targetDir: skillsTarget });
    const problems = diff.missing.length + diff.changed.length + diff.staleMeta.length + diff.orphaned.length;
    add(
      checks,
      problems === 0 ? 'PASS' : 'WARN',
      'Agent skills',
      problems === 0
        ? `${diff.sourceNames.length} skills in sync at ${skillsTarget}`
        : `out of sync (missing ${diff.missing.length}, stale ${diff.changed.length + diff.staleMeta.length}, orphaned ${diff.orphaned.length}); run npm run skills:sync`,
    );
  }

  const configPath = args.config
    ? path.resolve(args.config)
    : path.resolve(REPO_ROOT, '..', 'mcp.json');
  const config = readJsonSafe(configPath);
  const description = config?.servers?.paperquay?.description;
  if (!config) {
    add(checks, 'WARN', 'MCP config', `not found or unreadable: ${configPath}`);
  } else if (typeof description !== 'string') {
    add(checks, 'WARN', 'MCP config', `paperquay entry has no description: ${configPath}`);
  } else {
    const hasVersion = description.includes(PKG.version);
    const hasToolCount = description.includes(String(TOOLS.length));
    add(
      checks,
      hasVersion && hasToolCount ? 'PASS' : 'WARN',
      'MCP config',
      hasVersion && hasToolCount
        ? `description matches ${PKG.version} / ${TOOLS.length} tools`
        : `description is stale (expected ${PKG.version} and ${TOOLS.length} tools); update it with npm run mcp:sync-config`,
    );
  }

  const exitCode = checks.some((check) => check.level === 'FAIL') ? 1 : 0;

  if (args.json) {
    console.log(JSON.stringify({ version: PKG.version, checks }, null, 2));
  } else {
    for (const check of checks) {
      console.log(`${check.level.padEnd(4)} ${check.name}: ${check.detail}`);
    }
    const counts = checks.reduce((acc, check) => {
      acc[check.level] = (acc[check.level] || 0) + 1;
      return acc;
    }, {});
    console.log(`\n${counts.PASS || 0} pass, ${counts.WARN || 0} warn, ${counts.FAIL || 0} fail`);
  }

  process.exit(exitCode);
}

main();
