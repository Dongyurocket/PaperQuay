#!/usr/bin/env node
'use strict';

/**
 * PaperQuay MCP 自检：版本、工具数、文档一致性、数据目录、索引状态、
 * Agent skills 同步状态与常见外部客户端 MCP 配置健康检查。
 *
 * 用法：npm run mcp:doctor [-- --json] [-- --config=PATH]
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const { DatabaseSync } = require(path.join(REPO_ROOT, 'electron/backend/nodeSqlite.cjs'));
const { TOOLS, SERVER_VERSION } = require(path.join(REPO_ROOT, 'electron/mcp/mcpTools.cjs'));
const { resolveAppPaths } = require(path.join(REPO_ROOT, 'electron/mcp/knowledgeMcpService.cjs'));
const { auditMcpBundle, verifyInstalledMcpBundle } = require(path.join(REPO_ROOT, 'electron/mcpBundleManifest.cjs'));
const { checkNotesFtsHealth } = require(path.join(REPO_ROOT, 'electron/backend/noteSearch.cjs'));
const { compareSkills, detectSkillTargets } = require('./sync-skills.cjs');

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

/**
 * 轻量解析 Codex config.toml 中的 [mcp_servers.paperquay] 段（不读取其他段或密钥）。
 */
function parseCodexPaperQuayEntry(tomlText) {
  const lines = String(tomlText || '').split(/\r?\n/);
  let section = '';
  let found = false;
  let command = '';
  let argsText = '';
  let readingArgs = false;
  let hasRunAsNode = false;

  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const header = line.match(/^\[([^\]]+)\]$/);
    if (header) {
      section = header[1].trim();
      readingArgs = false;
      if (section === 'mcp_servers.paperquay') found = true;
      continue;
    }
    if (section === 'mcp_servers.paperquay') {
      if (readingArgs) {
        argsText += ` ${line}`;
        if (line.includes(']')) readingArgs = false;
        continue;
      }
      const cmdMatch = line.match(/^command\s*=\s*"([^"]+)"/);
      if (cmdMatch) command = cmdMatch[1].replace(/\\\\/g, '\\');
      const argsMatch = line.match(/^args\s*=\s*(\[.*)$/);
      if (argsMatch) {
        argsText = argsMatch[1];
        if (!argsText.includes(']')) readingArgs = true;
      }
      if (/ELECTRON_RUN_AS_NODE\s*=\s*["']?1["']?/.test(line)) {
        hasRunAsNode = true;
      }
    } else if (section === 'mcp_servers.paperquay.env') {
      if (/^ELECTRON_RUN_AS_NODE\s*=\s*["']?1["']?/.test(line)) {
        hasRunAsNode = true;
      }
    }
  }

  if (!found) return null;
  const args = [];
  for (const match of argsText.matchAll(/"([^"]+)"/g)) {
    args.push(match[1].replace(/\\\\/g, '\\'));
  }
  return {
    format: 'codex-toml',
    command,
    args,
    env: hasRunAsNode ? { ELECTRON_RUN_AS_NODE: '1' } : {},
    description: null,
  };
}

function readPaperQuayConfigEntry(configPath) {
  if (!fs.existsSync(configPath)) return null;
  if (configPath.toLowerCase().endsWith('.toml')) {
    try {
      return parseCodexPaperQuayEntry(fs.readFileSync(configPath, 'utf8'));
    } catch {
      return null;
    }
  }
  const config = readJsonSafe(configPath);
  if (!config || typeof config !== 'object') return null;
  const promaEntry = config?.servers?.paperquay;
  if (promaEntry && typeof promaEntry === 'object') {
    return {
      format: 'proma-json',
      command: typeof promaEntry.command === 'string' ? promaEntry.command : '',
      args: Array.isArray(promaEntry.args) ? promaEntry.args : [],
      env: promaEntry.env && typeof promaEntry.env === 'object' ? promaEntry.env : {},
      description: typeof promaEntry.description === 'string' ? promaEntry.description : null,
    };
  }
  const standardEntry = config?.mcpServers?.paperquay;
  if (standardEntry && typeof standardEntry === 'object') {
    return {
      format: 'mcpServers-json',
      command: typeof standardEntry.command === 'string' ? standardEntry.command : '',
      args: Array.isArray(standardEntry.args) ? standardEntry.args : [],
      env: standardEntry.env && typeof standardEntry.env === 'object' ? standardEntry.env : {},
      description: typeof standardEntry.description === 'string' ? standardEntry.description : null,
    };
  }
  return null;
}

function discoverClientConfigs({ homeDir = os.homedir(), repoRoot = REPO_ROOT, platform = process.platform } = {}) {
  const claudeDesktop = platform === 'win32'
    ? path.join(process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json')
    : platform === 'darwin'
      ? path.join(homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
      : path.join(homeDir, '.config', 'Claude', 'claude_desktop_config.json');

  return [
    { label: 'Workspace MCP', filePath: path.resolve(repoRoot, '..', 'mcp.json') },
    { label: 'Antigravity', filePath: path.join(homeDir, '.gemini', 'config', 'mcp_config.json') },
    { label: 'Claude Code', filePath: path.join(homeDir, '.claude.json') },
    { label: 'Claude Desktop', filePath: claudeDesktop },
    { label: 'Codex', filePath: path.join(homeDir, '.codex', 'config.toml') },
    { label: 'Cursor', filePath: path.join(homeDir, '.cursor', 'mcp.json') },
  ];
}

function inspectMcpConfigEntry(label, configPath, entry, { expectedVersion, expectedToolCount }) {
  const issues = [];
  const notes = [];
  const command = String(entry.command || '');
  const commandBase = path.basename(command).toLowerCase();
  const args = Array.isArray(entry.args) ? entry.args.map(String) : [];
  const commandIsCmd = commandBase === 'cmd.exe';
  const commandIsNode = commandBase === 'node' || commandBase === 'node.exe';
  const cmdIndex = args.findIndex((arg) => /^\/c$/i.test(arg));
  const cmdScript = cmdIndex >= 0 ? args[cmdIndex + 1] : '';
  const directLauncherScript = /paperquay-mcp\.(cmd|sh)$/i.test(command) ? command : '';
  const entryScript = commandIsCmd && cmdScript
    ? cmdScript
    : (typeof args[0] === 'string' ? args[0] : directLauncherScript);
  const launcherScript = directLauncherScript || (commandIsCmd && cmdScript
    ? cmdScript
    : /paperquay-mcp\.cmd$/i.test(entryScript) || /paperquay-mcp\.sh$/i.test(entryScript)
      ? entryScript
      : '');
  const envFreeLauncher = Boolean(
    /paperquay-mcp\.cmd$/i.test(launcherScript) && commandIsCmd && cmdIndex >= 0
      || /paperquay-mcp\.(cmd|sh)$/i.test(entryScript)
      || Boolean(directLauncherScript),
  );

  if (command && path.isAbsolute(command) && !fs.existsSync(command) && !commandIsCmd) {
    issues.push(`command missing: ${command}`);
  }
  if (!entryScript) {
    issues.push('args[0] entry script is missing');
  } else if (!envFreeLauncher && !fs.existsSync(entryScript)) {
    issues.push(`entry missing: ${entryScript}`);
  }

  if (commandIsCmd && cmdIndex < 0) issues.push('cmd.exe launcher is missing /c');
  if (commandIsCmd && cmdIndex >= 0 && !cmdScript) issues.push('cmd.exe launcher is missing its .cmd path');
  if (commandIsNode && command === 'node') notes.push('hint: use an absolute Node.js >= 22.13 path to avoid fnm/nvm PATH drift');
  if (/paperquay-mcp\.cmd$/i.test(entryScript) && !commandIsCmd) {
    notes.push('env-free Windows launcher (cmd.exe /d /c avoids Node 22/24 spawn EINVAL with shell:false)');
  }
  if (/paperquay-mcp\.sh$/i.test(entryScript)) notes.push('env-free Unix launcher');

  const serverScript = args.find((arg) => /(?:^|[\\/])server\.cjs$/i.test(arg)) || '';
  const launcherBundleDir = launcherScript && fs.existsSync(path.join(path.dirname(launcherScript), 'bundle-manifest.json'))
    ? path.dirname(launcherScript)
    : '';
  const isInstalledBundle = Boolean(serverScript) || /paperquay-mcp[\\/]+server\.cjs$/i.test(entryScript) || Boolean(launcherBundleDir);
  const bundleDir = isInstalledBundle ? (path.dirname(serverScript || entryScript) || launcherBundleDir) : '';
  if (isInstalledBundle) {
    if (!envFreeLauncher && String(entry.env?.ELECTRON_RUN_AS_NODE || '') !== '1' && !commandIsNode) {
      issues.push('installed bundle entry is missing ELECTRON_RUN_AS_NODE=1');
    }
    const manifestPath = path.join(bundleDir || path.dirname(entryScript), 'bundle-manifest.json');
    const manifest = readJsonSafe(manifestPath);
    if (manifest && manifest.version) {
      notes.push(`installed bundle v${manifest.version}/${manifest.toolCount ?? '?'} tools`);
      if (manifest.version !== expectedVersion) {
        issues.push(`installed bundle version lags behind repo (installed v${manifest.version} vs repo v${expectedVersion})`);
      }
      if (manifest.schemaVersion === 2 && bundleDir) {
        const integrityProblems = verifyInstalledMcpBundle({ bundleDir });
        if (integrityProblems.length > 0) issues.push(`bundle integrity corruption: ${integrityProblems.join(', ')}`);
      }
    }
  } else if (entryScript) {
    notes.push('source entry');
  }

  if (typeof entry.description === 'string') {
    const hasVersion = entry.description.includes(expectedVersion);
    const hasToolCount = entry.description.includes(String(expectedToolCount));
    if (!hasVersion || !hasToolCount) {
      issues.push(`description stale (expected ${expectedVersion} / ${expectedToolCount} tools; run npm run mcp:sync-config)`);
    }
  }

  const suffix = notes.length > 0 ? ` (${notes.join(', ')})` : '';
  if (issues.length > 0) {
    const integrityFailure = issues.some((issue) => issue.startsWith('bundle integrity corruption:'));
    return { level: integrityFailure ? 'FAIL' : 'WARN', name: `MCP config (${label})`, detail: `${configPath}${suffix} · ${issues.join('; ')}` };
  }
  return { level: 'PASS', name: `MCP config (${label})`, detail: `${configPath}${suffix}` };
}

function checkRepoMcpBundle(root = REPO_ROOT) {
  const bundleDir = path.join(root, 'packaging', 'mcp');
  if (!fs.existsSync(bundleDir)) return null;
  const problems = auditMcpBundle({ root });
  return {
    level: problems.length > 0 ? 'WARN' : 'PASS',
    name: 'Repo MCP bundle',
    detail: problems.length > 0
      ? `stale/invalid (${problems.join('; ')}); run npm run mcp:bundle`
      : `${bundleDir} is consistent`,
  };
}

function checkDocsVersionHeader(root = REPO_ROOT, version = PKG.version) {
  const docPath = path.join(root, 'docs', 'MCP_AGENT_INTEGRATION.md');
  try {
    const doc = fs.readFileSync(docPath, 'utf8');
    const match = doc.match(/适用版本：v([^\s。]+)/);
    if (!match) return { level: 'WARN', name: 'Docs version header', detail: 'docs/MCP_AGENT_INTEGRATION.md has no 适用版本 header' };
    return {
      level: match[1] === version ? 'PASS' : 'WARN',
      name: 'Docs version header',
      detail: match[1] === version ? `v${version}` : `docs v${match[1]} vs package.json v${version}`,
    };
  } catch {
    return { level: 'WARN', name: 'Docs version header', detail: 'docs/MCP_AGENT_INTEGRATION.md not found or unreadable' };
  }
}

function checkNotesFtsIndex(dataDir) {
  const notesDbPath = path.join(dataDir, 'paperquay-notes.sqlite');
  if (!fs.existsSync(notesDbPath)) return { level: 'WARN', name: 'Notes FTS index', detail: `${notesDbPath} not found` };
  let db;
  try {
    db = new DatabaseSync(notesDbPath, { readOnly: true, timeout: 5000 });
    const health = checkNotesFtsHealth(db);
    if (health.stale) {
      return {
        level: 'WARN',
        name: 'Notes FTS index',
        detail: `stale (indexed ${health.ftsCount} / live ${health.liveCount} / missing ${health.missingCount}); open PaperQuay desktop app to auto-rebuild`,
      };
    }
    return { level: 'PASS', name: 'Notes FTS index', detail: `healthy (indexed ${health.ftsCount} / live ${health.liveCount} / missing ${health.missingCount})` };
  } catch (error) {
    return { level: 'WARN', name: 'Notes FTS index', detail: `unreadable: ${error.message}` };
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

  const repoBundleCheck = checkRepoMcpBundle(REPO_ROOT);
  if (repoBundleCheck) add(checks, repoBundleCheck.level, repoBundleCheck.name, repoBundleCheck.detail);
  const docsVersionCheck = checkDocsVersionHeader(REPO_ROOT, PKG.version);
  add(checks, docsVersionCheck.level, docsVersionCheck.name, docsVersionCheck.detail);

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
  const notesFtsCheck = checkNotesFtsIndex(paths.dataDir);
  add(checks, notesFtsCheck.level, notesFtsCheck.name, notesFtsCheck.detail);

  const skillTargets = detectSkillTargets();
  for (const skillsTarget of skillTargets) {
    if (!fs.existsSync(skillsTarget)) {
      add(checks, 'WARN', 'Agent skills', `target directory not found: ${skillsTarget}`);
      continue;
    }
    const diff = compareSkills({ targetDir: skillsTarget, version: PKG.version });
    const problems = diff.missing.length + diff.changed.length + diff.staleMeta.length + diff.orphaned.length;
    add(
      checks,
      problems === 0 ? 'PASS' : 'WARN',
      'Agent skills',
      problems === 0
        ? `${diff.sourceNames.length} skills in sync (v${PKG.version}) at ${skillsTarget}`
        : `out of sync at ${skillsTarget} (missing ${diff.missing.length}, content ${diff.changed.length}, version ${diff.staleMeta.length}, orphaned ${diff.orphaned.length}); run npm run skills:sync`,
    );
  }

  const explicitConfig = args.config || process.env.PAPERQUAY_MCP_CONFIG || '';
  if (explicitConfig) {
    const configPath = path.resolve(explicitConfig);
    const entry = readPaperQuayConfigEntry(configPath);
    if (!entry) {
      add(checks, 'WARN', 'MCP config', `not found, unreadable, or missing paperquay entry: ${configPath}`);
    } else {
      const result = inspectMcpConfigEntry('custom', configPath, entry, {
        expectedVersion: PKG.version,
        expectedToolCount: TOOLS.length,
      });
      add(checks, result.level, result.name, result.detail);
    }
  } else {
    const detected = [];
    for (const candidate of discoverClientConfigs()) {
      const entry = readPaperQuayConfigEntry(candidate.filePath);
      if (entry) detected.push({ ...candidate, entry });
    }
    if (detected.length === 0) {
      add(checks, 'WARN', 'MCP config', 'no external client MCP config with a paperquay entry was detected');
    } else {
      for (const item of detected) {
        const result = inspectMcpConfigEntry(item.label, item.filePath, item.entry, {
          expectedVersion: PKG.version,
          expectedToolCount: TOOLS.length,
        });
        add(checks, result.level, result.name, result.detail);
      }
    }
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

if (require.main === module) main();

module.exports = {
  checkDocsVersionHeader,
  checkNotesFtsIndex,
  checkRepoMcpBundle,
  discoverClientConfigs,
  inspectMcpConfigEntry,
  parseCodexPaperQuayEntry,
  readPaperQuayConfigEntry,
};
