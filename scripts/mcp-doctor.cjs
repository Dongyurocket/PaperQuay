#!/usr/bin/env node
'use strict';

/**
 * PaperQuay MCP 自检：版本、工具数、文档一致性、数据目录、索引状态、
 * Agent skills 同步状态与常见外部客户端 MCP 配置健康检查。
 *
 * 用法：npm run mcp:doctor [-- --json] [-- --ci] [-- --config=PATH] [-- --bundle-dir=DIR]
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const { DatabaseSync } = require(path.join(REPO_ROOT, 'electron/backend/nodeSqlite.cjs'));
const {
  PROMPTS,
  RESOURCE_LIST,
  RESOURCE_TEMPLATES,
  SERVER_VERSION,
  TOOL_ANNOTATIONS,
  TOOLS,
} = require(path.join(REPO_ROOT, 'electron/mcp/mcpTools.cjs'));
const { resolveAppPaths } = require(path.join(REPO_ROOT, 'electron/mcp/knowledgeMcpService.cjs'));
const { auditMcpBundle, verifyInstalledMcpBundle } = require(path.join(REPO_ROOT, 'electron/mcpBundleManifest.cjs'));
const {
  PDFJS_ASSET_DIRS,
  PDFJS_REQUIRED_FILES,
  resolvePdfJsRuntime,
} = require(path.join(REPO_ROOT, 'electron/pdfJsAssets.cjs'));
const {
  computeToolNamesHash,
  diffToolNameSets,
  inspectCliEnvironment,
  inspectMcpBundleManifest,
} = require(path.join(REPO_ROOT, 'electron/shared/mcpClientDiagnostics.cjs'));
const { checkNotesFtsHealth } = require(path.join(REPO_ROOT, 'electron/backend/noteSearch.cjs'));
const { checkVersionConsistency } = require('./bump-version.cjs');
const { compareSkills, detectSkillTargets, listSkillNames } = require('./sync-skills.cjs');

const PKG = require(path.join(REPO_ROOT, 'package.json'));

function parseArgs(argv) {
  const options = { json: false, ci: false, config: '', bundleDir: '', root: '' };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') options.json = true;
    else if (arg === '--ci') options.ci = true;
    else if (arg === '--config' && argv[index + 1] && !argv[index + 1].startsWith('--')) {
      options.config = argv[index + 1];
      index += 1;
    } else if (arg.startsWith('--config=')) options.config = arg.slice('--config='.length);
    else if (arg === '--bundle-dir' && argv[index + 1] && !argv[index + 1].startsWith('--')) {
      options.bundleDir = argv[index + 1];
      index += 1;
    } else if (arg.startsWith('--bundle-dir=')) options.bundleDir = arg.slice('--bundle-dir='.length);
    else if (arg === '--root' && argv[index + 1] && !argv[index + 1].startsWith('--')) {
      options.root = argv[index + 1];
      index += 1;
    } else if (arg.startsWith('--root=')) options.root = arg.slice('--root='.length);
  }
  return options;
}

function add(checks, level, name, detail) {
  checks.push({ level, name, detail });
}

function fileExists(filePath) {
  try {
    return Boolean(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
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
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
    const row = db.prepare(sql).get();
    return row ? Number(Object.values(row)[0]) || 0 : 0;
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch {}
  }
}

/**
 * 去除 TOML 行尾注释，保留单引号（字面量）与双引号字符串内的 `#`。
 */
function stripTomlComment(rawLine) {
  const text = String(rawLine || '');
  let inDoubleQuote = false;
  let inSingleQuote = false;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (inDoubleQuote) {
      if (ch === '\\' && index + 1 < text.length) {
        index += 1;
      } else if (ch === '"') {
        inDoubleQuote = false;
      }
    } else if (inSingleQuote) {
      if (ch === "'") {
        inSingleQuote = false;
      }
    } else if (ch === '"') {
      inDoubleQuote = true;
    } else if (ch === "'") {
      inSingleQuote = true;
    } else if (ch === '#') {
      return text.slice(0, index);
    }
  }
  return text;
}

function hasUnquotedChar(text, targetChar) {
  let inDoubleQuote = false;
  let inSingleQuote = false;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (inDoubleQuote) {
      if (ch === '\\' && index + 1 < text.length) index += 1;
      else if (ch === '"') inDoubleQuote = false;
    } else if (inSingleQuote) {
      if (ch === "'") inSingleQuote = false;
    } else if (ch === '"') {
      inDoubleQuote = true;
    } else if (ch === "'") {
      inSingleQuote = true;
    } else if (ch === targetChar) {
      return true;
    }
  }
  return false;
}

function unescapeTomlBasicString(raw) {
  let output = '';
  for (let index = 0; index < raw.length; index += 1) {
    const ch = raw[index];
    if (ch !== '\\' || index + 1 >= raw.length) {
      output += ch;
      continue;
    }
    const next = raw[index + 1];
    index += 1;
    switch (next) {
      case '\\': output += '\\'; break;
      case '"': output += '"'; break;
      case 'n': output += '\n'; break;
      case 'r': output += '\r'; break;
      case 't': output += '\t'; break;
      case 'b': output += '\b'; break;
      case 'f': output += '\f'; break;
      case 'u': {
        const hex = raw.slice(index + 1, index + 5);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          output += String.fromCodePoint(Number.parseInt(hex, 16));
          index += 4;
        } else {
          output += '\\u';
        }
        break;
      }
      case 'U': {
        const hex = raw.slice(index + 1, index + 9);
        if (/^[0-9a-fA-F]{8}$/.test(hex)) {
          output += String.fromCodePoint(Number.parseInt(hex, 16));
          index += 8;
        } else {
          output += '\\U';
        }
        break;
      }
      default:
        output += `\\${next}`;
        break;
    }
  }
  return output;
}

function parseTomlStringToken(text, startIndex = 0) {
  let index = startIndex;
  while (index < text.length && /\s/.test(text[index])) index += 1;
  if (index >= text.length) return null;
  const quote = text[index];
  if (quote === "'") {
    const end = text.indexOf("'", index + 1);
    if (end < 0) return null;
    return { value: text.slice(index + 1, end), nextIndex: end + 1 };
  }
  if (quote === '"') {
    let cursor = index + 1;
    while (cursor < text.length) {
      if (text[cursor] === '\\' && cursor + 1 < text.length) {
        cursor += 2;
        continue;
      }
      if (text[cursor] === '"') {
        return {
          value: unescapeTomlBasicString(text.slice(index + 1, cursor)),
          nextIndex: cursor + 1,
        };
      }
      cursor += 1;
    }
    return null;
  }
  return null;
}

function parseTomlStringArray(argsText) {
  const source = String(argsText || '');
  const openIndex = source.indexOf('[');
  if (openIndex < 0) return [];
  const items = [];
  let cursor = openIndex + 1;
  while (cursor < source.length) {
    while (cursor < source.length && /[\s,]/.test(source[cursor])) cursor += 1;
    if (cursor >= source.length || source[cursor] === ']') break;
    const token = parseTomlStringToken(source, cursor);
    if (!token) {
      cursor += 1;
      continue;
    }
    items.push(token.value);
    cursor = token.nextIndex;
  }
  return items;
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
    const line = stripTomlComment(rawLine).trim();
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
        if (hasUnquotedChar(line, ']')) readingArgs = false;
        continue;
      }
      const cmdMatch = line.match(/^command\s*=\s*(.+)$/);
      if (cmdMatch) {
        const parsedCmd = parseTomlStringToken(cmdMatch[1], 0);
        if (parsedCmd) command = parsedCmd.value;
      }
      const argsMatch = line.match(/^args\s*=\s*(\[.*)$/);
      if (argsMatch) {
        argsText = argsMatch[1];
        if (!hasUnquotedChar(argsText, ']')) readingArgs = true;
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
  const args = parseTomlStringArray(argsText);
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

function inspectMcpConfigEntry(label, configPath, entry, {
  expectedVersion,
  expectedToolCount,
  expectedToolNames = undefined,
  expectedToolNamesHash = '',
}) {
  const issues = [];
  const notes = [];
  let hasHardFailure = false;
  const command = String(entry.command || '');
  const commandBase = path.basename(command).toLowerCase();
  const args = Array.isArray(entry.args) ? entry.args.map(String) : [];
  const commandIsCmd = commandBase === 'cmd.exe' || commandBase === 'cmd';
  const commandIsNode = commandBase === 'node' || commandBase === 'node.exe';
  const cmdIndex = args.findIndex((arg) => /^\/c$/i.test(arg));
  const cmdScript = cmdIndex >= 0 ? args[cmdIndex + 1] : '';
  const directLauncherScript = /paperquay-mcp\.(cmd|sh)$/i.test(command) ? command : '';
  const entryScript = commandIsCmd && cmdScript
    ? cmdScript
    : (directLauncherScript || (typeof args[0] === 'string' ? args[0] : ''));
  const launcherScript = directLauncherScript || (commandIsCmd && cmdScript
    ? cmdScript
    : /paperquay-mcp\.cmd$/i.test(entryScript) || /paperquay-mcp\.sh$/i.test(entryScript)
      ? entryScript
      : '');
  const envFreeLauncher = Boolean(
    (/paperquay-mcp\.cmd$/i.test(launcherScript) && commandIsCmd && cmdIndex >= 0)
      || /paperquay-mcp\.(cmd|sh)$/i.test(entryScript)
      || Boolean(directLauncherScript),
  );

  if (command && path.isAbsolute(command) && !fileExists(command) && !commandIsCmd && command !== entryScript) {
    issues.push(`command missing: ${command}`);
  }
  if (!entryScript) {
    issues.push('args[0] entry script is missing');
  } else if (!fileExists(entryScript)) {
    if (envFreeLauncher) {
      issues.push(`launcher missing: ${entryScript}`);
      hasHardFailure = true;
    } else {
      issues.push(`entry missing: ${entryScript}`);
    }
  } else if (envFreeLauncher) {
    // Generated paperquay-mcp.cmd / .sh launchers invoke the companion packaged app binary
    // relative to the launcher directory. Verify that target exists so staging packaging/mcp
    // configs cannot falsely report PASS.
    let launcherBody = '';
    try { launcherBody = fs.readFileSync(entryScript, 'utf8'); } catch {}
    const launcherDir = path.dirname(path.resolve(entryScript));
    if (/paperquay-mcp\.cmd$/i.test(entryScript) && /PaperQuay\.exe/i.test(launcherBody)) {
      const companionExe = path.resolve(launcherDir, '..', '..', 'PaperQuay.exe');
      if (!fileExists(companionExe)) {
        issues.push(`launcher companion executable missing: ${companionExe}`);
        hasHardFailure = true;
      }
    } else if (/paperquay-mcp\.sh$/i.test(entryScript) && /(?:MacOS\/PaperQuay|paperquay)/i.test(launcherBody)) {
      const candidates = [
        path.resolve(launcherDir, '..', '..', 'MacOS', 'PaperQuay'),
        path.resolve(launcherDir, '..', '..', 'paperquay'),
        path.resolve(launcherDir, '..', '..', 'PaperQuay'),
      ];
      if (!candidates.some((candidate) => fileExists(candidate))) {
        issues.push(`launcher companion executable missing relative to ${launcherDir}`);
        hasHardFailure = true;
      }
    }
  }

  if (commandIsCmd && cmdIndex < 0) issues.push('cmd.exe launcher is missing /c');
  if (commandIsCmd && cmdIndex >= 0 && !cmdScript) issues.push('cmd.exe launcher is missing its .cmd path');
  if (commandIsNode && command === 'node') notes.push('hint: use an absolute Node.js >= 22.13 path to avoid fnm/nvm PATH drift');
  if (/paperquay-mcp\.cmd$/i.test(entryScript) && !commandIsCmd) {
    notes.push('env-free Windows launcher (cmd.exe /d /c avoids Node 22/24 spawn EINVAL with shell:false)');
  } else if (/paperquay-mcp\.cmd$/i.test(entryScript)) {
    notes.push('env-free Windows launcher');
  }
  if (/paperquay-mcp\.sh$/i.test(entryScript)) notes.push('env-free Unix launcher');

  const serverScript = args.find((arg) => /(?:^|[\\/])server\.cjs$/i.test(arg)) || '';
  const launcherBundleDir = launcherScript && fileExists(path.join(path.dirname(launcherScript), 'bundle-manifest.json'))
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
    if (manifest) {
      if (manifest.schemaVersion !== 2) {
        issues.push(`bundle manifest schemaVersion is ${String(manifest.schemaVersion)} (expected 2)`);
      }
      if (manifest.version) {
        notes.push(`installed bundle v${manifest.version}/${manifest.toolCount ?? '?'} tools`);
        if (manifest.version !== expectedVersion) {
          issues.push(`installed bundle version lags behind repo (installed v${manifest.version} vs repo v${expectedVersion})`);
        }
      }
      if (Array.isArray(expectedToolNames)) {
        const expectedHash = expectedToolNamesHash || computeToolNamesHash(expectedToolNames);
        if (typeof manifest.toolCount === 'number' && manifest.toolCount !== expectedToolNames.length) {
          issues.push(`installed bundle toolCount=${manifest.toolCount} (expected ${expectedToolNames.length})`);
        }
        if (typeof manifest.toolNamesHash === 'string' && manifest.toolNamesHash && manifest.toolNamesHash !== expectedHash) {
          issues.push(`installed bundle toolNamesHash drift (${manifest.toolNamesHash.slice(0, 12)} vs ${expectedHash.slice(0, 12)})`);
        }
        if (Array.isArray(manifest.toolNames)) {
          const diff = diffToolNameSets(expectedToolNames, manifest.toolNames.map(String));
          if (!diff.inSync) {
            const parts = [];
            if (diff.missing.length > 0) parts.push(`missing: ${diff.missing.join(', ')}`);
            if (diff.extra.length > 0) parts.push(`extra: ${diff.extra.join(', ')}`);
            issues.push(`installed bundle toolNames drift (${parts.join('; ')})`);
          }
        }
      }
      if (manifest.profiles && typeof manifest.profiles === 'object' && !Array.isArray(manifest.profiles)) {
        const profileInspection = inspectMcpBundleManifest({
          bundleDir: bundleDir || path.dirname(entryScript),
          expectedVersion,
          expectedToolNames,
          verifyFiles: false,
        });
        for (const item of profileInspection.problems) {
          if (item.includes('profile') && !issues.includes(item)) {
            issues.push(item);
          }
        }
      }
      if (manifest.schemaVersion === 2 && bundleDir) {
        const integrityProblems = verifyInstalledMcpBundle({ bundleDir });
        if (integrityProblems.length > 0) issues.push(`bundle integrity corruption: ${integrityProblems.join(', ')}`);
      }
    }
  } else if (entryScript && !envFreeLauncher) {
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
    return {
      level: (hasHardFailure || integrityFailure) ? 'FAIL' : 'WARN',
      name: `MCP config (${label})`,
      detail: `${configPath}${suffix} · ${issues.join('; ')}`,
    };
  }
  return { level: 'PASS', name: `MCP config (${label})`, detail: `${configPath}${suffix}` };
}

function validateMcpTools(tools = TOOLS) {
  if (!Array.isArray(tools) || tools.length === 0) {
    return { level: 'FAIL', name: 'MCP tools', detail: 'no MCP tools registered' };
  }
  const seen = new Set();
  const problems = [];
  for (const tool of tools) {
    const name = typeof tool?.name === 'string' ? tool.name.trim() : '';
    if (!name) {
      problems.push('tool with missing name');
      continue;
    }
    if (seen.has(name)) problems.push(`duplicate tool name: ${name}`);
    seen.add(name);
    if (typeof tool.description !== 'string' || !tool.description.trim()) {
      problems.push(`${name} missing description`);
    }
    if (!tool.inputSchema || typeof tool.inputSchema !== 'object' || tool.inputSchema.type !== 'object') {
      problems.push(`${name} invalid inputSchema`);
    }
  }
  if (problems.length > 0) {
    return { level: 'FAIL', name: 'MCP tools', detail: `${tools.length} tools · ${problems.join('; ')}` };
  }
  return { level: 'PASS', name: 'MCP tools', detail: `${tools.length} tools` };
}

function checkSourceMcpRuntime(root = REPO_ROOT) {
  const sourceEntry = path.join(root, 'bin', 'paperquay-mcp.cjs');
  if (!fileExists(sourceEntry)) {
    return { level: 'FAIL', name: 'Source MCP runtime', detail: `missing ${sourceEntry}` };
  }
  return { level: 'PASS', name: 'Source MCP runtime', detail: sourceEntry };
}

function checkSourceCliRuntime(root = REPO_ROOT) {
  const cliEntry = path.join(root, 'bin', 'paperquay-cli.cjs');
  const winWrapper = path.join(root, 'packaging', 'wrappers', 'pq.cmd');
  const posixWrapper = path.join(root, 'packaging', 'wrappers', 'pq');
  const problems = [];

  if (!fileExists(cliEntry)) problems.push(`missing ${cliEntry}`);
  if (!fileExists(winWrapper)) {
    problems.push(`missing ${winWrapper}`);
  } else {
    const winText = fs.readFileSync(winWrapper, 'utf8');
    if (/\bchcp\b/i.test(winText)) problems.push('packaging/wrappers/pq.cmd must not invoke chcp');
    if (!/setlocal\s+DisableDelayedExpansion/i.test(winText)) {
      problems.push('packaging/wrappers/pq.cmd must use setlocal DisableDelayedExpansion');
    }
  }
  if (!fileExists(posixWrapper)) {
    problems.push(`missing ${posixWrapper}`);
  } else {
    const posixText = fs.readFileSync(posixWrapper, 'utf8');
    if (!posixText.startsWith('#!/bin/sh\n')) {
      problems.push('packaging/wrappers/pq must start with #!/bin/sh and LF');
    }
    if (posixText.includes('\r\n')) {
      problems.push('packaging/wrappers/pq must use LF line endings');
    }
  }

  if (problems.length > 0) {
    return { level: 'FAIL', name: 'Source CLI runtime & wrappers', detail: problems.join('; ') };
  }
  return {
    level: 'PASS',
    name: 'Source CLI runtime & wrappers',
    detail: `${cliEntry} + packaging/wrappers/{pq.cmd,pq}`,
  };
}

function checkCliEnvironment({
  root = REPO_ROOT,
  bundleDir = '',
  env = process.env,
  ci = false,
  platform = process.platform,
  expectedVersion = PKG.version,
} = {}) {
  const diag = inspectCliEnvironment({
    isPackaged: false,
    appPath: root,
    repoRoot: root,
    bundleDir: bundleDir ? path.resolve(bundleDir) : path.join(root, 'packaging', 'mcp'),
    env,
    platform,
    expectedVersion,
    probeVersion: false,
  });

  const envIssues = diag.issues.filter((issue) => issue.code !== 'BUNDLE_STALE');
  if (envIssues.length === 0) {
    return {
      level: 'PASS',
      name: 'CLI PATH environment',
      detail: `${diag.resolvedPathCommand || diag.entry} (no PATH shadowing detected)`,
    };
  }

  const summary = envIssues.map((issue) => `[${issue.code}] ${issue.message}`).join('; ');
  return {
    level: ci ? 'INFO' : 'WARN',
    name: 'CLI PATH environment',
    detail: ci
      ? `${summary} (non-failing on CI runner)`
      : `${summary} · Run "pq setup shim --fix" or configure in PaperQuay Settings`,
  };
}

function checkDocsToolCount(root = REPO_ROOT, expectedToolCount = TOOLS.length, { strict = false } = {}) {
  const docPath = path.join(root, 'docs', 'MCP_AGENT_INTEGRATION.md');
  const expectedReadOnly = TOOLS.filter((tool) => TOOL_ANNOTATIONS[tool.name]?.readOnlyHint === true).length;
  const expectedWrite = TOOLS.length - expectedReadOnly;
  const expectedResources = RESOURCE_LIST.length + RESOURCE_TEMPLATES.length;
  const expectedPrompts = PROMPTS.length;
  /** @type {string[]} */
  const problems = [];

  let docToolCount = null;
  let integrationDoc = '';
  try {
    integrationDoc = fs.readFileSync(docPath, 'utf8');
    const match = integrationDoc.match(/共\s*(\d+)\s*个工具/);
    docToolCount = match ? Number(match[1]) : null;
  } catch {}
  if (docToolCount === null) {
    return {
      level: strict ? 'FAIL' : 'WARN',
      name: 'Docs tool count',
      detail: 'docs/MCP_AGENT_INTEGRATION.md has no "共 N 个工具" line',
    };
  }
  if (docToolCount !== expectedToolCount) {
    problems.push(`MCP_AGENT_INTEGRATION.md total=${docToolCount} (expected ${expectedToolCount})`);
  }
  const splitMatch = integrationDoc.match(/(\d+)\s*个只读[，,]\s*(\d+)\s*个写入/);
  if (splitMatch && (Number(splitMatch[1]) !== expectedReadOnly || Number(splitMatch[2]) !== expectedWrite)) {
    problems.push(`MCP_AGENT_INTEGRATION.md split=${splitMatch[1]}/${splitMatch[2]} (expected ${expectedReadOnly}/${expectedWrite})`);
  }

  const flowPath = path.join(root, 'docs', 'architecture', 'mcp-agent-flow.md');
  if (fs.existsSync(flowPath)) {
    const flowDoc = fs.readFileSync(flowPath, 'utf8');
    const roHeading = flowDoc.match(/###\s*3\.1\s*只读工具[（(](\d+)\s*个[）)]/);
    const rwHeading = flowDoc.match(/###\s*3\.2\s*写入工具[（(](\d+)\s*个[）)]/);
    if (!roHeading || Number(roHeading[1]) !== expectedReadOnly) {
      problems.push(`mcp-agent-flow.md §3.1 read-only=${roHeading ? roHeading[1] : 'missing'} (expected ${expectedReadOnly})`);
    }
    if (!rwHeading || Number(rwHeading[1]) !== expectedWrite) {
      problems.push(`mcp-agent-flow.md §3.2 write=${rwHeading ? rwHeading[1] : 'missing'} (expected ${expectedWrite})`);
    }
    const resHeading = flowDoc.match(/###\s*3\.3\s*MCP\s*Resources[（(](\d+)\s*项/);
    if (!resHeading || Number(resHeading[1]) !== expectedResources) {
      problems.push(`mcp-agent-flow.md §3.3 resources=${resHeading ? resHeading[1] : 'missing'} (expected ${expectedResources})`);
    }
    const promptHeading = flowDoc.match(/###\s*3\.4\s*MCP\s*Prompts[（(](\d+)\s*个/);
    if (!promptHeading || Number(promptHeading[1]) !== expectedPrompts) {
      problems.push(`mcp-agent-flow.md §3.4 prompts=${promptHeading ? promptHeading[1] : 'missing'} (expected ${expectedPrompts})`);
    }
    const missingInFlow = TOOLS
      .map((tool) => tool.name)
      .filter((name) => !flowDoc.includes(`| \`${name}\` |`));
    if (missingInFlow.length > 0) {
      problems.push(`mcp-agent-flow.md missing tool table row(s): ${missingInFlow.join(', ')}`);
    }
  }

  return {
    level: problems.length === 0 ? 'PASS' : 'FAIL',
    name: 'Docs tool count',
    detail: problems.length === 0
      ? `docs says ${docToolCount} (${expectedReadOnly} read-only / ${expectedWrite} write), registry has ${expectedToolCount}`
      : problems.join('; '),
  };
}

function checkLivingDocsVersion(root = REPO_ROOT, version = PKG.version, { strict = false } = {}) {
  try {
    const report = checkVersionConsistency(root, version);
    if (report.ok) {
      return {
        level: 'PASS',
        name: 'Living docs version sync',
        detail: `v${version} consistent across ${report.checkedFiles.length} files`,
      };
    }
    return {
      level: strict ? 'FAIL' : 'WARN',
      name: 'Living docs version sync',
      detail: report.problems.join('; '),
    };
  } catch (error) {
    return {
      level: strict ? 'FAIL' : 'WARN',
      name: 'Living docs version sync',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

function checkRepoMcpBundle(root = REPO_ROOT, { bundleDir = '', strict = false } = {}) {
  const targetDir = bundleDir ? path.resolve(bundleDir) : path.join(root, 'packaging', 'mcp');
  if (!fs.existsSync(targetDir)) {
    if (!strict && !bundleDir) return null;
    return {
      level: 'FAIL',
      name: 'Repo MCP bundle',
      detail: `missing (${targetDir}); run npm run mcp:bundle`,
    };
  }
  const problems = [...auditMcpBundle({ root, outDir: targetDir })];
  const expectedToolNames = TOOLS.map((tool) => tool.name);
  const manifestAudit = inspectMcpBundleManifest({
    bundleDir: targetDir,
    expectedToolNames,
    verifyFiles: false,
  });
  const warnings = [...manifestAudit.warnings];
  for (const item of manifestAudit.problems) {
    if (!problems.includes(item)) problems.push(item);
  }
  if (strict || bundleDir) {
    for (const problem of verifyInstalledMcpBundle({ bundleDir: targetDir })) {
      if (!problems.includes(problem)) problems.push(problem);
    }
    if (fileExists(path.join(root, 'bin', 'paperquay-cli.cjs')) && !fileExists(path.join(targetDir, 'cli.cjs'))) {
      problems.push('missing bundled cli.cjs');
    }
    for (const launcher of ['paperquay-mcp.cmd', 'paperquay-mcp.sh']) {
      if (!fileExists(path.join(targetDir, launcher))) {
        problems.push(`missing bundled launcher ${launcher}`);
      }
    }
  }
  const allFindings = [...problems, ...warnings];
  if (problems.length > 0) {
    return {
      level: strict || bundleDir ? 'FAIL' : 'WARN',
      name: 'Repo MCP bundle',
      detail: `stale/invalid (${allFindings.join('; ')}); run npm run mcp:bundle`,
    };
  }
  if (warnings.length > 0) {
    return {
      level: 'WARN',
      name: 'Repo MCP bundle',
      detail: `${targetDir} · ${warnings.join('; ')}`,
    };
  }
  return {
    level: 'PASS',
    name: 'Repo MCP bundle',
    detail: `${targetDir} is consistent (${expectedToolNames.length} tools, hash ${computeToolNamesHash(expectedToolNames).slice(0, 12)})`,
  };
}

function checkPdfJsRuntime({ root = REPO_ROOT, bundleDir = '', dataDir = '', env = process.env, strict = false } = {}) {
  const runtime = resolvePdfJsRuntime({
    baseDir: bundleDir ? path.resolve(bundleDir) : path.join(root, 'packaging', 'mcp'),
    appDir: path.join(root, 'electron'),
    dataDir: dataDir || undefined,
    env,
  });
  if (!runtime.pdfModulePath) {
    return {
      level: strict ? 'FAIL' : 'WARN',
      name: 'PDF.js runtime assets',
      detail: 'resolvePdfJsRuntime() could not locate pdf.mjs (cmaps/standard_fonts/image_decoders unavailable)',
    };
  }
  const missingAssets = [];
  const dirMap = {
    cmaps: runtime.cmapsDir,
    standard_fonts: runtime.standardFontsDir,
    image_decoders: runtime.imageDecodersDir,
  };
  for (const dirName of PDFJS_ASSET_DIRS) {
    const resolvedDir = dirMap[dirName];
    if (!resolvedDir) {
      missingAssets.push(`${dirName} directory`);
      continue;
    }
    for (const fileName of PDFJS_REQUIRED_FILES[dirName] || []) {
      if (!fileExists(path.join(resolvedDir, fileName))) {
        missingAssets.push(`${dirName}/${fileName}`);
      }
    }
  }
  if (missingAssets.length > 0) {
    return {
      level: strict ? 'FAIL' : 'WARN',
      name: 'PDF.js runtime assets',
      detail: `${runtime.assetRoot || runtime.pdfModulePath} (${runtime.source}) missing: ${missingAssets.join(', ')}`,
    };
  }
  return {
    level: 'PASS',
    name: 'PDF.js runtime assets',
    detail: `${runtime.assetRoot || runtime.pdfModulePath} (${runtime.source}; cmaps, standard_fonts, image_decoders ok)`,
  };
}

function checkAppImageMcpRuntime({
  dataDir = '',
  root = REPO_ROOT,
  bundleDir = '',
  env = process.env,
  expectedVersion = PKG.version,
  expectedToolNames = TOOLS.map((tool) => tool.name),
} = {}) {
  if (!dataDir) return null;
  const runtimeDir = path.join(dataDir, 'mcp-runtime');
  const appImageActive = Boolean((env?.APPIMAGE && String(env.APPIMAGE).trim()) || (env?.APPDIR && String(env.APPDIR).trim()));
  if (!fs.existsSync(runtimeDir) && !appImageActive) return null;
  if (!fs.existsSync(runtimeDir)) {
    return {
      level: 'WARN',
      name: 'AppImage MCP runtime',
      detail: `AppImage signal active but ${runtimeDir} has not been initialized yet`,
    };
  }

  const inspection = inspectMcpBundleManifest({
    bundleDir: runtimeDir,
    expectedVersion,
    expectedToolNames,
    verifyFiles: true,
  });
  const warnings = [...inspection.warnings];
  const problems = [...inspection.problems];

  const sourceBundleDir = bundleDir ? path.resolve(bundleDir) : path.join(root, 'packaging', 'mcp');
  const sourceManifest = readJsonSafe(path.join(sourceBundleDir, 'bundle-manifest.json'));
  if (sourceManifest && inspection.manifest) {
    if (sourceManifest.serverSha256 && inspection.manifest.serverSha256 && sourceManifest.serverSha256 !== inspection.manifest.serverSha256) {
      warnings.push('mcp-runtime server.cjs hash differs from current bundle (drift detected)');
    }
  }

  const runtimePdfJs = path.join(runtimeDir, 'pdfjs');
  if (appImageActive && !fs.existsSync(runtimePdfJs)) {
    warnings.push('mcp-runtime/pdfjs is missing (PDF.js extraction may fail under AppImage)');
  }

  if (problems.length > 0) {
    return {
      level: 'FAIL',
      name: 'AppImage MCP runtime',
      detail: `${runtimeDir} · ${[...problems, ...warnings].join('; ')}`,
    };
  }
  if (warnings.length > 0) {
    return {
      level: 'WARN',
      name: 'AppImage MCP runtime',
      detail: `${runtimeDir} · ${warnings.join('; ')}`,
    };
  }
  return {
    level: 'PASS',
    name: 'AppImage MCP runtime',
    detail: `${runtimeDir} in sync (v${inspection.bundleVersion || expectedVersion})`,
  };
}

function checkDocsVersionHeader(root = REPO_ROOT, version = PKG.version, { strict = false } = {}) {
  const docPath = path.join(root, 'docs', 'MCP_AGENT_INTEGRATION.md');
  try {
    const doc = fs.readFileSync(docPath, 'utf8');
    const match = doc.match(/适用版本：v([^\s。]+)/);
    if (!match) {
      return {
        level: strict ? 'FAIL' : 'WARN',
        name: 'Docs version header',
        detail: 'docs/MCP_AGENT_INTEGRATION.md has no 适用版本 header',
      };
    }
    return {
      level: match[1] === version ? 'PASS' : (strict ? 'FAIL' : 'WARN'),
      name: 'Docs version header',
      detail: match[1] === version ? `v${version}` : `docs v${match[1]} vs package.json v${version}`,
    };
  } catch {
    return {
      level: strict ? 'FAIL' : 'WARN',
      name: 'Docs version header',
      detail: 'docs/MCP_AGENT_INTEGRATION.md not found or unreadable',
    };
  }
}

function checkRepoSkills(root = REPO_ROOT) {
  const sourceDir = path.join(root, 'skills');
  const names = listSkillNames(sourceDir);
  if (names.length === 0) {
    return { level: 'FAIL', name: 'Repo skills', detail: `no paperquay-* skills found in ${sourceDir}` };
  }
  return { level: 'PASS', name: 'Repo skills', detail: `${names.length} skills present (${names.join(', ')})` };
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

function runDoctor({ ci = false, config = '', bundleDir = '', root = REPO_ROOT, env = process.env } = {}) {
  const resolvedRoot = path.resolve(root || REPO_ROOT);
  const pkg = readJsonSafe(path.join(resolvedRoot, 'package.json')) || PKG;
  const expectedVersion = String(pkg.version || PKG.version);
  const checks = [];

  const [major, minor] = String(process.versions.node).split('.').map(Number);
  const nodeOk = major > 22 || (major === 22 && minor >= 13);
  add(checks, nodeOk ? 'PASS' : 'FAIL', 'Node.js', `${process.versions.node} (requires >= 22.13 for node:sqlite)`);

  add(
    checks,
    SERVER_VERSION === expectedVersion ? 'PASS' : 'FAIL',
    'MCP server version',
    `${SERVER_VERSION} (package.json ${expectedVersion})`,
  );
  const toolsCheck = validateMcpTools(TOOLS);
  add(checks, toolsCheck.level, toolsCheck.name, toolsCheck.detail);

  const sourceRuntimeCheck = checkSourceMcpRuntime(resolvedRoot);
  add(checks, sourceRuntimeCheck.level, sourceRuntimeCheck.name, sourceRuntimeCheck.detail);

  const sourceCliCheck = checkSourceCliRuntime(resolvedRoot);
  add(checks, sourceCliCheck.level, sourceCliCheck.name, sourceCliCheck.detail);

  const docsToolCountCheck = checkDocsToolCount(resolvedRoot, TOOLS.length, { strict: ci });
  add(checks, docsToolCountCheck.level, docsToolCountCheck.name, docsToolCountCheck.detail);

  const repoBundleCheck = checkRepoMcpBundle(resolvedRoot, { bundleDir, strict: ci });
  if (repoBundleCheck) add(checks, repoBundleCheck.level, repoBundleCheck.name, repoBundleCheck.detail);

  const cliEnvCheck = checkCliEnvironment({
    root: resolvedRoot,
    bundleDir,
    env,
    ci,
    platform: process.platform,
    expectedVersion,
  });
  add(checks, cliEnvCheck.level, cliEnvCheck.name, cliEnvCheck.detail);

  const pdfJsCheck = checkPdfJsRuntime({ root: resolvedRoot, bundleDir, env, strict: ci });
  add(checks, pdfJsCheck.level, pdfJsCheck.name, pdfJsCheck.detail);

  const docsVersionCheck = checkDocsVersionHeader(resolvedRoot, expectedVersion, { strict: ci });
  add(checks, docsVersionCheck.level, docsVersionCheck.name, docsVersionCheck.detail);

  const livingDocsCheck = checkLivingDocsVersion(resolvedRoot, expectedVersion, { strict: ci });
  add(checks, livingDocsCheck.level, livingDocsCheck.name, livingDocsCheck.detail);

  const expectedToolNames = TOOLS.map((tool) => tool.name);
  const expectedToolNamesHash = computeToolNamesHash(expectedToolNames);

  if (ci) {
    const repoSkillsCheck = checkRepoSkills(resolvedRoot);
    add(checks, repoSkillsCheck.level, repoSkillsCheck.name, repoSkillsCheck.detail);
  } else {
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

    const appImageRuntimeCheck = checkAppImageMcpRuntime({
      dataDir: paths.dataDir,
      root: resolvedRoot,
      bundleDir,
      env,
      expectedVersion,
      expectedToolNames,
    });
    if (appImageRuntimeCheck) {
      add(checks, appImageRuntimeCheck.level, appImageRuntimeCheck.name, appImageRuntimeCheck.detail);
    }

    const skillTargets = detectSkillTargets();
    for (const skillsTarget of skillTargets) {
      if (!fs.existsSync(skillsTarget)) {
        add(checks, 'WARN', 'Agent skills', `target directory not found: ${skillsTarget}`);
        continue;
      }
      const diff = compareSkills({ targetDir: skillsTarget, version: expectedVersion });
      const problems = diff.missing.length + diff.changed.length + diff.staleMeta.length + diff.orphaned.length;
      add(
        checks,
        problems === 0 ? 'PASS' : 'WARN',
        'Agent skills',
        problems === 0
          ? `${diff.sourceNames.length} skills in sync (v${expectedVersion}) at ${skillsTarget}`
          : `out of sync at ${skillsTarget} (missing ${diff.missing.length}, content ${diff.changed.length}, version ${diff.staleMeta.length}, orphaned ${diff.orphaned.length}); run npm run skills:sync`,
      );
    }
  }

  const explicitConfig = config || (!ci ? (env?.PAPERQUAY_MCP_CONFIG || '') : '');
  if (explicitConfig) {
    const configPath = path.resolve(explicitConfig);
    const entry = readPaperQuayConfigEntry(configPath);
    if (!entry) {
      add(checks, ci ? 'FAIL' : 'WARN', 'MCP config', `not found, unreadable, or missing paperquay entry: ${configPath}`);
    } else {
      const result = inspectMcpConfigEntry('custom', configPath, entry, {
        expectedVersion,
        expectedToolCount: TOOLS.length,
        expectedToolNames,
        expectedToolNamesHash,
      });
      add(checks, result.level, result.name, result.detail);
    }
  } else if (!ci) {
    const detected = [];
    for (const candidate of discoverClientConfigs({ repoRoot: resolvedRoot })) {
      const entry = readPaperQuayConfigEntry(candidate.filePath);
      if (entry) detected.push({ ...candidate, entry });
    }
    if (detected.length === 0) {
      add(checks, 'WARN', 'MCP config', 'no external client MCP config with a paperquay entry was detected');
    } else {
      for (const item of detected) {
        const result = inspectMcpConfigEntry(item.label, item.filePath, item.entry, {
          expectedVersion,
          expectedToolCount: TOOLS.length,
          expectedToolNames,
          expectedToolNamesHash,
        });
        add(checks, result.level, result.name, result.detail);
      }
    }
  }

  const exitCode = checks.some((check) => check.level === 'FAIL') ? 1 : 0;
  return { version: expectedVersion, ci, checks, exitCode };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const report = runDoctor({
    ci: args.ci,
    config: args.config,
    bundleDir: args.bundleDir,
    root: args.root || REPO_ROOT,
    env: process.env,
  });

  if (args.json) {
    console.log(JSON.stringify({ version: report.version, ci: report.ci, checks: report.checks }, null, 2));
  } else {
    for (const check of report.checks) {
      console.log(`${check.level.padEnd(4)} ${check.name}: ${check.detail}`);
    }
    const counts = report.checks.reduce((acc, check) => {
      acc[check.level] = (acc[check.level] || 0) + 1;
      return acc;
    }, {});
    const infoSuffix = counts.INFO ? `, ${counts.INFO} info` : '';
    console.log(`\n${counts.PASS || 0} pass, ${counts.WARN || 0} warn, ${counts.FAIL || 0} fail${infoSuffix}`);
  }

  process.exit(report.exitCode);
}

if (require.main === module) main();

module.exports = {
  checkAppImageMcpRuntime,
  checkCliEnvironment,
  checkDocsToolCount,
  checkDocsVersionHeader,
  checkLivingDocsVersion,
  checkNotesFtsIndex,
  checkPdfJsRuntime,
  checkRepoMcpBundle,
  checkRepoSkills,
  checkSourceCliRuntime,
  checkSourceMcpRuntime,
  discoverClientConfigs,
  inspectMcpConfigEntry,
  parseArgs,
  parseCodexPaperQuayEntry,
  parseTomlStringArray,
  readPaperQuayConfigEntry,
  runDoctor,
  stripTomlComment,
  validateMcpTools,
};
