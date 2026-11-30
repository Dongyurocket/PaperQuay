#!/usr/bin/env node
'use strict';

/**
 * 更新 Agent MCP 配置里 paperquay 条目的 description，使其带上当前版本与工具数。
 * 只改 description 一个字段，写前在同目录留 .bak-<timestamp> 备份。
 *
 * 用法：
 *   node scripts/sync-mcp-config.cjs --check
 *   node scripts/sync-mcp-config.cjs
 *   node scripts/sync-mcp-config.cjs --config=C:/path/to/mcp.json
 */

const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const PKG = require(path.join(REPO_ROOT, 'package.json'));
const { TOOLS } = require(path.join(REPO_ROOT, 'electron/mcp/mcpTools.cjs'));

function parseArgs(argv) {
  const options = { check: false, config: '' };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--check') options.check = true;
    else if (arg === '--config' && argv[index + 1]) {
      options.config = argv[index + 1];
      index += 1;
    } else if (arg.startsWith('--config=')) options.config = arg.slice('--config='.length);
  }
  return options;
}

function buildDescription() {
  return `PaperQuay ${PKG.version} 本地文献库、混合 RAG、图表块、笔记、Zotero 同步、引用导出与精读上下文（${TOOLS.length} 工具）`;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const configPath = args.config
    ? path.resolve(args.config)
    : path.resolve(REPO_ROOT, '..', 'mcp.json');

  if (!fs.existsSync(configPath)) {
    console.error(`MCP config not found: ${configPath}`);
    process.exit(2);
  }

  let config;
  try {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (error) {
    console.error(`Cannot parse ${configPath}: ${error.message}`);
    process.exit(2);
  }

  const entry = config?.servers?.paperquay;
  if (!entry) {
    console.error(`No servers.paperquay entry in ${configPath}; nothing changed.`);
    process.exit(2);
  }

  const description = buildDescription();
  if (entry.description === description) {
    console.log(`Up to date: ${description}`);
    return;
  }

  if (args.check) {
    console.error(`Description is stale in ${configPath}`);
    console.error(`  current: ${entry.description ?? '(none)'}`);
    console.error(`  expected: ${description}`);
    process.exit(1);
  }

  const backupPath = `${configPath}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  fs.copyFileSync(configPath, backupPath);
  entry.description = description;
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  console.log(`Updated ${configPath}`);
  console.log(`Backup: ${backupPath}`);
  console.log(description);
}

main();
