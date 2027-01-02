import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { build as esbuild } from 'esbuild';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, '..');
const testRoot = path.join(repoRoot, '.tmp-work', 'phase1-mcp-settings-test');

const {
  PAPERQUAY_MANAGED_ENV_KEYS,
  PAPERQUAY_USER_POLICY_ENV_KEYS,
  detectExternalMcpClients,
  diagnoseMcpClientEntry,
  parseCodexPaperQuayEntry,
  readPaperQuayConfigEntry,
  syncMcpClientConfigsAtomic,
  resolveTargetEnv,
  inspectSkillsSyncStatus,
} = require('../electron/shared/mcpClientDiagnostics.cjs');
const {
  createMcpClientConfigCommands,
  previewMcpClientSync,
  runMcpHealthProbe,
  syncBundledSkills,
  syncMcpClientConfigs,
} = require('../electron/backend/mcpClientConfig.cjs');
const { TOOLS } = require('../electron/mcp/mcpTools.cjs');
const pkg = require('../package.json');

function makeCaseDir(name: string): string {
  const dir = path.join(testRoot, `${name}-${process.pid}-${Math.random().toString(16).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

test.after(() => {
  rmSync(testRoot, { recursive: true, force: true });
});

test('Codex sync preserves dotted, quoted, inline and sub-table env plus user settings', () => {
  const dir = makeCaseDir('codex-preserve');
  const configPath = path.join(dir, 'config.toml');
  const userFields = [
    'enabled = false # deliberately disabled',
    'tool_timeout_sec = 90',
    'startup_timeout_sec = 10',
    "cwd = 'C:\\work'",
    'enabled_tools = [',
    '  "read", # ]',
    ']',
    'disabled_tools = ["write"]',
    'extra = { nested = [1, 2] }',
  ].join('\r\n');
  const headers = '[mcp_servers.paperquay.http_headers]\r\n"X-Flag" = "keep"\r\n';
  const userEnv = { PAPERQUAY_MCP_WRITE: 'off', PAPERQUAY_MCP_PROFILE: 'core', CUSTOM_FLAG: '1', PAPERQUAY_DATA_DIR: 'D:#data', 'a.b': '' };
  for (const env of [
    `env.PAPERQUAY_MCP_WRITE = "off"
"env"."PAPERQUAY_MCP_PROFILE" = "core"
env.'CUSTOM_FLAG' = '1'
env.PAPERQUAY_DATA_DIR = 'D:#data'
env."a.b" = ""
env.ELECTRON_RUN_AS_NODE = "1"
env.PAPERQUAY_MCP_ALLOW_PARALLEL = "1"`,
    `[mcp_servers."paperquay".'env']
"PAPERQUAY_MCP_WRITE" = 'off'
'PAPERQUAY_MCP_PROFILE' = "core"
CUSTOM_FLAG = '1'
PAPERQUAY_DATA_DIR = 'D:#data'
"a.b" = ""
ELECTRON_RUN_AS_NODE = "1"
PAPERQUAY_MCP_ALLOW_PARALLEL = "1"`,
    `env = {
  "PAPERQUAY_MCP_WRITE" = 'off', PAPERQUAY_MCP_PROFILE = "core", # keep me
  CUSTOM_FLAG = '1', PAPERQUAY_DATA_DIR = 'D:#data', "a.b" = "",
  ELECTRON_RUN_AS_NODE = "1", PAPERQUAY_MCP_ALLOW_PARALLEL = "1",
}`,
  ]) {
    for (const envFree of [true, false]) {
      const initial = [`[mcp_servers.'paperquay'] # server`, 'command = "old"', userFields,
        env.replaceAll('\n', '\r\n'), headers].join('\r\n');
      writeFileSync(configPath, initial);
      const options = {
        targets: [{ configPath, format: 'codex-toml' }], allowedRoots: [dir], envFree,
        desiredConfig: { command: 'new', args: ['#]'], env: { ELECTRON_RUN_AS_NODE: '1', PAPERQUAY_DATA_DIR: 'other' } },
        allowParallelWrite: false,
      };
      assert.equal(readPaperQuayConfigEntry(configPath)?.env.PAPERQUAY_MCP_WRITE, 'off');
      const result = syncMcpClientConfigsAtomic(options);
      assert.equal(result.ok, true, JSON.stringify(result));
      const after = readFileSync(configPath, 'utf8');
      assert.ok(after.includes(userFields) && after.endsWith(headers));
      assert.ok(after.includes('# server'));
      if (env.includes('# keep me')) assert.ok(after.includes('# keep me'));
      const parsed = readPaperQuayConfigEntry(configPath);
      assert.equal(parsed.command, 'new');
      assert.deepEqual(parsed.args, ['#]']);
      assert.deepEqual(parsed.env, envFree ? userEnv : { ...userEnv, ELECTRON_RUN_AS_NODE: '1' });
      assert.equal(syncMcpClientConfigsAtomic(options).updatedCount, 0);
      assert.equal(readFileSync(configPath, 'utf8'), after);
    }
  }
});

test('Codex preview and apply preserve bare dotted policy when adding managed env', () => {
  const dir = makeCaseDir('codex-add-env');
  const configPath = path.join(dir, 'config.toml');
  const prefix = 'instructions = """\n[mcp_servers.paperquay]\n"""\n';
  const fields = 'enabled = false\ntool_timeout_sec = 90\nenv.PAPERQUAY_MCP_WRITE = "off"';
  writeFileSync(configPath, prefix + '[mcp_servers.paperquay]\ncommand = "old"\n' + fields);
  const options = {
    targets: [{ configPath, format: 'codex-toml' }], allowedRoots: [dir],
    appPath: dir, execPath: process.execPath, resourcesPath: dir, dataDir: dir,
    allowParallelWrite: true,
  };
  const preview = previewMcpClientSync(options);
  assert.ok(preview.ok);
  assert.ok(preview.items[0].beforeSnippet.includes(fields));
  assert.ok(preview.items[0].afterSnippet.includes(fields));
  assert.equal(syncMcpClientConfigs(options).ok, true);
  assert.equal(readFileSync(configPath, 'utf8'), prefix + preview.items[0].afterSnippet);
  assert.equal(readPaperQuayConfigEntry(configPath).env.PAPERQUAY_MCP_ALLOW_PARALLEL, '1');
});

test('unsupported Codex TOML fails preview and atomic apply without writing', () => {
  const dir = makeCaseDir('codex-refuse');
  const configPath = path.join(dir, 'config.toml');
  const targets = [{ configPath, format: 'codex-toml' }];
  for (const invalid of [
    'env = { KEY = "unfinished"', 'env = { A = "1" B = "2" }', 'env.KEY = false',
    'env.KEY = """multiple\nlines"""', 'env = { KEY = "1" }\nenv.B = "2"',
    'env.KEY = "1"\nenv."KEY" = "2"', 'env.KEY = "1"\n[mcp_servers.paperquay.env]\nB = "2"',
    'env.KEY = "bad\\q"', 'args = ["unterminated"', '[mcp_servers.paperquay]',
  ]) {
    const initial = `[mcp_servers."paperquay"]\ncommand = "old"\n${invalid}\n`;
    writeFileSync(configPath, initial);
    const options = { targets, allowedRoots: [dir], appPath: dir, execPath: process.execPath, resourcesPath: dir, dataDir: dir };
    const preview = previewMcpClientSync(options);
    assert.equal(preview.ok, false, invalid);
    assert.match(preview.items[0].error, /TOML_PARSE_UNSUPPORTED/);
    const result = syncMcpClientConfigsAtomic({ ...options, desiredConfig: { command: 'new', args: [] } });
    assert.equal(result.ok, false);
    assert.match(result.results[0].error, /TOML_PARSE_UNSUPPORTED/);
    assert.equal(readFileSync(configPath, 'utf8'), initial);
  }
});

test('env-free mode strips PaperQuay-managed env keys (including PAPERQUAY_MCP_ALLOW_PARALLEL) while preserving user policy and custom env vars across JSON and TOML', () => {
  assert.deepEqual([...PAPERQUAY_MANAGED_ENV_KEYS], ['ELECTRON_RUN_AS_NODE', 'PAPERQUAY_MCP_ALLOW_PARALLEL']);
  assert.deepEqual([...PAPERQUAY_USER_POLICY_ENV_KEYS], [
    'PAPERQUAY_MCP_WRITE',
    'PAPERQUAY_MCP_PROFILE',
    'PAPERQUAY_DATA_DIR',
  ]);

  // Direct resolveTargetEnv unit test
  const cleaned = resolveTargetEnv(
    {},
    false,
    {
      ELECTRON_RUN_AS_NODE: '1',
      PAPERQUAY_MCP_ALLOW_PARALLEL: '1',
      PAPERQUAY_DATA_DIR: 'C:\\stale',
      PAPERQUAY_MCP_WRITE: 'off',
      PAPERQUAY_MCP_PROFILE: 'core',
      USER_CUSTOM_PROXY: 'http://127.0.0.1:7890',
      MY_RESEARCH_TAG: 'keep-me',
    },
    { envFree: true },
  );
  assert.deepEqual(cleaned, {
    PAPERQUAY_DATA_DIR: 'C:\\stale',
    PAPERQUAY_MCP_WRITE: 'off',
    PAPERQUAY_MCP_PROFILE: 'core',
    USER_CUSTOM_PROXY: 'http://127.0.0.1:7890',
    MY_RESEARCH_TAG: 'keep-me',
  });

  // End-to-end syncMcpClientConfigs in env-free mode on JSON + Codex TOML
  const dir = makeCaseDir('env-free-strip');
  const resourcesPath = path.join(dir, 'resources');
  const bundleDir = path.join(resourcesPath, 'paperquay-mcp');
  mkdirSync(bundleDir, { recursive: true });
  const cmdLauncher = path.join(bundleDir, 'paperquay-mcp.cmd');
  writeFileSync(cmdLauncher, '@echo off\r\n', 'utf8');
  writeFileSync(path.join(bundleDir, 'server.cjs'), '// server\n', 'utf8');

  const claudePath = path.join(dir, 'claude.json');
  const codexPath = path.join(dir, 'config.toml');
  writeFileSync(claudePath, `${JSON.stringify({
    mcpServers: {
      paperquay: {
        command: path.join(dir, 'PaperQuay.exe'),
        args: [path.join(bundleDir, 'server.cjs')],
        env: {
          ELECTRON_RUN_AS_NODE: '1',
          PAPERQUAY_MCP_ALLOW_PARALLEL: '1',
          PAPERQUAY_DATA_DIR: 'C:\\old-data',
          PAPERQUAY_MCP_WRITE: 'off',
          PAPERQUAY_MCP_PROFILE: 'core',
          CUSTOM_HTTP_PROXY: 'http://proxy.local:8080',
        },
      },
    },
  }, null, 2)}\n`, 'utf8');
  writeFileSync(codexPath, [
    '[mcp_servers.paperquay]',
    'command = "C:\\\\PaperQuay\\\\PaperQuay.exe"',
    'args = ["C:\\\\PaperQuay\\\\server.cjs"]',
    'env = { ELECTRON_RUN_AS_NODE = "1", PAPERQUAY_MCP_ALLOW_PARALLEL = "1", PAPERQUAY_MCP_WRITE = "off", PAPERQUAY_MCP_PROFILE = "core", CUSTOM_CODEX_FLAG = "preserved" }',
    '',
  ].join('\n'), 'utf8');

  const syncRes = syncMcpClientConfigs({
    targets: [
      { configPath: claudePath, label: 'Claude', format: 'mcpServers-json' },
      { configPath: codexPath, label: 'Codex', format: 'codex-toml' },
    ],
    launchMode: 'env-free',
    allowParallelWrite: false,
    isPackaged: true,
    platform: 'win32',
    execPath: path.join(dir, 'PaperQuay.exe'),
    resourcesPath,
    appPath: path.join(resourcesPath, 'app.asar'),
    dataDir: path.join(dir, 'data'),
    allowedRoots: [dir],
  });

  assert.equal(syncRes.ok, true);
  assert.equal(syncRes.updatedCount, 2);

  const claudeAfter = JSON.parse(readFileSync(claudePath, 'utf8'));
  assert.equal(claudeAfter.mcpServers.paperquay.command, 'cmd.exe');
  assert.deepEqual(claudeAfter.mcpServers.paperquay.env, {
    PAPERQUAY_DATA_DIR: 'C:\\old-data',
    PAPERQUAY_MCP_WRITE: 'off',
    PAPERQUAY_MCP_PROFILE: 'core',
    CUSTOM_HTTP_PROXY: 'http://proxy.local:8080',
  });

  const codexAfterText = readFileSync(codexPath, 'utf8');
  const codexParsed = parseCodexPaperQuayEntry(codexAfterText);
  assert.ok(codexParsed);
  assert.equal(codexParsed.command, 'cmd.exe');
  assert.deepEqual(codexParsed.env, {
    PAPERQUAY_MCP_WRITE: 'off',
    PAPERQUAY_MCP_PROFILE: 'core',
    CUSTOM_CODEX_FLAG: 'preserved',
  });

  const { resolveMcpProfile } = require('../electron/mcp/mcpTools.cjs');
  const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
  const prevWriteEnv = process.env.PAPERQUAY_MCP_WRITE;
  const prevProfileEnv = process.env.PAPERQUAY_MCP_PROFILE;
  try {
    for (const env of [claudeAfter.mcpServers.paperquay.env, codexParsed.env]) {
      process.env.PAPERQUAY_MCP_WRITE = env.PAPERQUAY_MCP_WRITE;
      process.env.PAPERQUAY_MCP_PROFILE = env.PAPERQUAY_MCP_PROFILE;
      assert.equal(resolveMcpProfile(), 'core');
      assert.equal(resolveMcpProfile(env.PAPERQUAY_MCP_PROFILE), 'core');
      assert.throws(
        () => PaperQuayKnowledgeService.prototype.assertWritable.call(
          {
            appPaths: { dataDir: path.join(dir, 'data') },
            isAppRunning: () => false,
            isAutonomousParallelWriteEnabled: () => false,
          },
          true,
        ),
        (err: any) => err?.code === 'MCP_WRITE_DISABLED' && /disabled/i.test(String(err?.message)),
      );
    }
  } finally {
    if (prevWriteEnv === undefined) delete process.env.PAPERQUAY_MCP_WRITE;
    else process.env.PAPERQUAY_MCP_WRITE = prevWriteEnv;
    if (prevProfileEnv === undefined) delete process.env.PAPERQUAY_MCP_PROFILE;
    else process.env.PAPERQUAY_MCP_PROFILE = prevProfileEnv;
  }

  // Policy conflict refusal: if a target format/mode would drop the entire env block while
  // user policy keys exist, both preview and atomic sync MUST report ENV_POLICY_CONFLICT
  // and refuse silent drop without mutating files on disk.
  const claudeBeforeConflict = readFileSync(claudePath, 'utf8');
  const codexBeforeConflict = readFileSync(codexPath, 'utf8');
  const conflictPreview = previewMcpClientSync({
    targets: [
      { configPath: claudePath, label: 'Claude', format: 'mcpServers-json', disallowEnv: true },
      { configPath: codexPath, label: 'Codex', format: 'codex-toml' },
    ],
    launchMode: 'env-free',
    dropEnvBlock: true,
    allowParallelWrite: false,
    isPackaged: true,
    platform: 'win32',
    execPath: path.join(dir, 'PaperQuay.exe'),
    resourcesPath,
    appPath: path.join(resourcesPath, 'app.asar'),
    dataDir: path.join(dir, 'data'),
    allowedRoots: [dir],
  });
  assert.equal(conflictPreview.ok, false);
  assert.equal(conflictPreview.items.length, 2);
  for (const previewItem of conflictPreview.items) {
    assert.equal(previewItem.action, 'error');
    assert.match(String(previewItem.error), /ENV_POLICY_CONFLICT/);
    assert.match(String(previewItem.error), /PAPERQUAY_MCP_WRITE/);
  }
  const conflictSync = syncMcpClientConfigs({
    targets: [
      { configPath: claudePath, label: 'Claude', format: 'mcpServers-json', disallowEnv: true },
      { configPath: codexPath, label: 'Codex', format: 'codex-toml', supportsEnv: false },
    ],
    launchMode: 'env-free',
    allowParallelWrite: false,
    isPackaged: true,
    platform: 'win32',
    execPath: path.join(dir, 'PaperQuay.exe'),
    resourcesPath,
    appPath: path.join(resourcesPath, 'app.asar'),
    dataDir: path.join(dir, 'data'),
    allowedRoots: [dir],
  });
  assert.equal(conflictSync.ok, false);
  assert.equal(conflictSync.updatedCount, 0);
  assert.equal(conflictSync.failedCount, 2);
  for (const result of conflictSync.results) {
    assert.equal(result.status, 'failed');
    assert.match(String(result.error), /ENV_POLICY_CONFLICT/);
  }
  assert.equal(readFileSync(claudePath, 'utf8'), claudeBeforeConflict);
  assert.equal(readFileSync(codexPath, 'utf8'), codexBeforeConflict);

  // Diagnostics must NOT falsely flag healthy env-free config as needsSync even when expectedParallelWrite=true
  const diagParallelOn = diagnoseMcpClientEntry({
    label: 'Claude',
    configPath: claudePath,
    entry: {
      format: 'mcpServers-json',
      command: claudeAfter.mcpServers.paperquay.command,
      args: claudeAfter.mcpServers.paperquay.args,
      env: claudeAfter.mcpServers.paperquay.env,
      description: null,
    },
    expectedVersion: pkg.version,
    expectedToolCount: TOOLS.length,
    expectedParallelWrite: true,
    expectedEnvFreeLauncherPath: cmdLauncher,
    platform: 'win32',
  });
  assert.equal(diagParallelOn.envFree, true);
  assert.equal(diagParallelOn.health, 'healthy');
  assert.equal(diagParallelOn.needsSync, false);

  // Diagnostics MUST still flag stale PAPERQUAY_MCP_ALLOW_PARALLEL=1 when desktop parallel write is disabled
  const diagStaleParallel = diagnoseMcpClientEntry({
    label: 'ClaudeStale',
    configPath: claudePath,
    entry: {
      format: 'mcpServers-json',
      command: claudeAfter.mcpServers.paperquay.command,
      args: claudeAfter.mcpServers.paperquay.args,
      env: { PAPERQUAY_MCP_ALLOW_PARALLEL: '1' },
      description: null,
    },
    expectedVersion: pkg.version,
    expectedToolCount: TOOLS.length,
    expectedParallelWrite: false,
    expectedEnvFreeLauncherPath: cmdLauncher,
    platform: 'win32',
  });
  assert.equal(diagStaleParallel.needsSync, true);
  assert.ok(diagStaleParallel.warnings.some((w: string) => /PAPERQUAY_MCP_ALLOW_PARALLEL=1/.test(w)));
});

test('explicit empty targets: [] and targetDirs: [] perform ZERO writes (never fall back to auto-detect)', () => {
  const dir = makeCaseDir('empty-targets-zero-writes');
  const fakeHome = path.join(dir, 'home');
  const codexDir = path.join(fakeHome, '.codex');
  const skillsDir = path.join(fakeHome, '.claude', 'skills');
  mkdirSync(codexDir, { recursive: true });
  mkdirSync(path.join(skillsDir, 'paperquay-old'), { recursive: true });

  const codexPath = path.join(codexDir, 'config.toml');
  const initialToml = '[mcp_servers.paperquay]\ncommand = "/old/bin"\nargs = ["/old/server.cjs"]\n';
  writeFileSync(codexPath, initialToml, 'utf8');
  writeFileSync(path.join(skillsDir, 'paperquay-old', 'SKILL.md'), '# old\n', 'utf8');

  const clientPreviewRes = previewMcpClientSync({
    targets: [],
    homeDir: fakeHome,
    env: {},
    allowedRoots: [dir],
  });
  assert.deepEqual(clientPreviewRes, { ok: true, items: [] });

  const clientSyncRes = syncMcpClientConfigs({
    targets: [],
    homeDir: fakeHome,
    env: {},
    allowedRoots: [dir],
  });
  assert.deepEqual(clientSyncRes, {
    ok: true,
    updatedCount: 0,
    skippedCount: 0,
    failedCount: 0,
    results: [],
  });
  assert.equal(readFileSync(codexPath, 'utf8'), initialToml, 'codex config must remain untouched');

  const skillsSyncRes = syncBundledSkills({
    targetDirs: [],
    homeDir: fakeHome,
    sourceDir: path.join(repoRoot, 'skills'),
    version: pkg.version,
    allowedRoots: [dir],
  });
  assert.deepEqual(skillsSyncRes, {
    ok: true,
    updatedCount: 0,
    skippedCount: 0,
    failedCount: 0,
    results: [],
  });
  assert.equal(
    readFileSync(path.join(skillsDir, 'paperquay-old', 'SKILL.md'), 'utf8'),
    '# old\n',
    'skills directory must remain untouched',
  );
});

test('detectExternalMcpClients detects installed-but-unconfigured clients (status: not-configured) and supports 1-click createMissing opt-in', () => {
  const fakeHome = makeCaseDir('not-configured');
  const appData = path.join(fakeHome, 'AppData', 'Roaming');
  mkdirSync(path.join(fakeHome, '.gemini', 'config'), { recursive: true });
  mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
  mkdirSync(path.join(appData, 'Claude'), { recursive: true });
  mkdirSync(path.join(fakeHome, '.codex'), { recursive: true });
  mkdirSync(path.join(fakeHome, '.cursor'), { recursive: true });
  mkdirSync(path.join(fakeHome, '.proma', 'agent-workspaces', 'research'), { recursive: true });

  // Configure ONLY Cursor; leave the other 5 installed-but-unconfigured.
  writeFileSync(path.join(fakeHome, '.cursor', 'mcp.json'), JSON.stringify({
    mcpServers: {
      paperquay: { command: 'node', args: [path.join(repoRoot, 'bin', 'paperquay-mcp.cjs')], env: {} },
    },
  }), 'utf8');

  const detected = detectExternalMcpClients({
    homeDir: fakeHome,
    env: { APPDATA: appData },
    platform: 'win32',
    includeUnconfigured: true,
    expectedVersion: pkg.version,
    expectedToolCount: TOOLS.length,
  });

  const byType = new Map<string, any>(detected.map((item: any) => [item.clientType, item]));
  assert.equal(byType.get('cursor')?.configured, true);
  assert.notEqual(byType.get('cursor')?.status, 'not-configured');

  for (const unconfiguredType of ['antigravity', 'claude-code', 'claude-desktop', 'codex', 'proma']) {
    const item = byType.get(unconfiguredType);
    assert.ok(item, `expected ${unconfiguredType} to be detected`);
    assert.equal(item.configured, false);
    assert.equal(item.status, 'not-configured');
    assert.equal(item.needsSync, false);
  }

  // 1-click opt-in with createMissing: true writes the new config cleanly
  const claudeDesktop = byType.get('claude-desktop');
  const syncRes = syncMcpClientConfigs({
    targets: [{ id: claudeDesktop.id, configPath: claudeDesktop.configPath, label: claudeDesktop.label, format: claudeDesktop.format }],
    createMissing: true,
    appPath: repoRoot,
    dataDir: path.join(fakeHome, 'data'),
    allowedRoots: [fakeHome],
  });
  assert.equal(syncRes.ok, true);
  assert.equal(syncRes.updatedCount, 1);
  assert.equal(existsSync(claudeDesktop.configPath), true);
  const createdJson = JSON.parse(readFileSync(claudeDesktop.configPath, 'utf8'));
  assert.ok(createdJson.mcpServers?.paperquay?.command);
});

test('previewMcpClientSync shares exact mutation engine and syncMcpClientConfigs rejects stale fingerprints on external edit', () => {
  const dir = makeCaseDir('preview-fingerprint');
  const configPath = path.join(dir, 'mcp.json');
  const initialContent = `${JSON.stringify({
    mcpServers: {
      other: { command: 'keep', args: [] },
      paperquay: { command: '/old', args: ['/old/server.cjs'], env: {} },
    },
  }, null, 2)}\n`;
  writeFileSync(configPath, initialContent, 'utf8');

  const preview = previewMcpClientSync({
    targets: [{ id: 'cursor', configPath, label: 'Cursor', format: 'mcpServers-json' }],
    allowParallelWrite: true,
    appPath: repoRoot,
    dataDir: path.join(dir, 'data'),
    allowedRoots: [dir],
  });

  assert.equal(preview.ok, true);
  assert.equal(preview.items.length, 1);
  const item = preview.items[0];
  assert.equal(item.id, 'cursor');
  assert.equal(item.label, 'Cursor');
  assert.equal(item.action, 'update');
  assert.ok(item.beforeSnippet.includes('/old/server.cjs'));
  assert.ok(item.afterSnippet.includes('PAPERQUAY_MCP_ALLOW_PARALLEL'));
  assert.match(item.fingerprint, /^[0-9a-f]{64}$/);
  // Preview MUST NOT mutate the file
  assert.equal(readFileSync(configPath, 'utf8'), initialContent);

  for (const fingerprints of [{}, { [configPath]: '' }, { [configPath]: '   ' }]) {
    const incomplete = syncMcpClientConfigs({
      targets: [{ configPath, format: 'mcpServers-json' }], expectedFingerprints: fingerprints,
      appPath: repoRoot, dataDir: path.join(dir, 'data'), allowedRoots: [dir],
    });
    assert.equal(incomplete.ok, false);
    assert.equal(incomplete.failedCount, 1);
    assert.match(incomplete.results[0].error, /CONFIG_CONFLICT/);
    assert.equal(readFileSync(configPath, 'utf8'), initialContent);
  }

  // Multi-target partial expectedFingerprints MUST reject the missing target with CONFIG_CONFLICT
  const secondConfigPath = path.join(dir, 'second-mcp.json');
  const secondInitial = `${JSON.stringify({
    mcpServers: { paperquay: { command: '/old2', args: ['/old2/server.cjs'], env: {} } },
  }, null, 2)}\n`;
  writeFileSync(secondConfigPath, secondInitial, 'utf8');
  const partialRes = syncMcpClientConfigs({
    targets: [
      { id: 'cursor', configPath, label: 'Cursor', format: 'mcpServers-json' },
      { id: 'second', configPath: secondConfigPath, label: 'Second', format: 'mcpServers-json' },
    ],
    allowParallelWrite: true,
    expectedFingerprints: { [configPath]: item.fingerprint },
    appPath: repoRoot,
    dataDir: path.join(dir, 'data'),
    allowedRoots: [dir],
  });
  assert.equal(partialRes.ok, false);
  assert.equal(partialRes.failedCount, 1);
  assert.match(String(partialRes.results.find((r: any) => r.target === secondConfigPath)?.error), /CONFIG_CONFLICT/);
  assert.equal(readFileSync(secondConfigPath, 'utf8'), secondInitial, 'missing fingerprint target must not be written');
  // Restore first config to initialContent for the external-edit checks below
  writeFileSync(configPath, initialContent, 'utf8');

  // External modification invalidates the preview fingerprint -> sync MUST fail safely without overwriting!
  const externalEdit = `${JSON.stringify({
    mcpServers: {
      other: { command: 'edited-externally', args: [] },
      paperquay: { command: '/old', args: ['/old/server.cjs'], env: {} },
    },
  }, null, 2)}\n`;
  writeFileSync(configPath, externalEdit, 'utf8');

  const conflictRes = syncMcpClientConfigs({
    targets: [{ id: 'cursor', configPath, label: 'Cursor', format: 'mcpServers-json' }],
    allowParallelWrite: true,
    expectedFingerprints: { [configPath]: item.fingerprint },
    appPath: repoRoot,
    dataDir: path.join(dir, 'data'),
    allowedRoots: [dir],
  });
  assert.equal(conflictRes.ok, false);
  assert.equal(conflictRes.failedCount, 1);
  assert.equal(conflictRes.updatedCount, 0);
  assert.match(String(conflictRes.results[0].error), /CONFIG_CONFLICT/);
  assert.equal(readFileSync(configPath, 'utf8'), externalEdit, 'externally modified file must not be overwritten');

  // Re-previewing picks up the new fingerprint and succeeds cleanly
  const refreshedPreview = previewMcpClientSync({
    targets: [{ id: 'cursor', configPath, label: 'Cursor', format: 'mcpServers-json' }],
    allowParallelWrite: true,
    appPath: repoRoot,
    dataDir: path.join(dir, 'data'),
    allowedRoots: [dir],
  });
  const okSync = syncMcpClientConfigs({
    targets: [{ id: 'cursor', configPath, label: 'Cursor', format: 'mcpServers-json' }],
    allowParallelWrite: true,
    expectedFingerprints: { [configPath]: refreshedPreview.items[0].fingerprint },
    appPath: repoRoot,
    dataDir: path.join(dir, 'data'),
    allowedRoots: [dir],
  });
  assert.equal(okSync.ok, true);
  assert.equal(okSync.updatedCount, 1);
  const finalDoc = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.equal(finalDoc.mcpServers.other.command, 'edited-externally');
  assert.equal(finalDoc.mcpServers.paperquay.env.PAPERQUAY_MCP_ALLOW_PARALLEL, '1');
});

test('runMcpHealthProbe returns 3 distinct layered probe rows (env, mcpHandshake, storage) with timing and real metrics', async () => {
  const dataDir = makeCaseDir('health-probe-data');
  const report = await runMcpHealthProbe({
    isPackaged: false,
    appPath: repoRoot,
    dataDir,
    timeoutMs: 8000,
  });

  assert.equal(typeof report.ok, 'boolean');
  assert.equal(typeof report.checkedAt, 'string');
  assert.ok(report.totalDurationMs >= 0);
  assert.equal(report.rows.length, 3);
  assert.deepEqual(
    report.rows.map((r: any) => r.id),
    ['env', 'mcpHandshake', 'storage'],
  );

  for (const row of report.rows) {
    assert.ok(['pass', 'warn', 'fail'].includes(row.status));
    assert.ok(typeof row.durationMs === 'number' && row.durationMs >= 0);
    assert.ok(typeof row.summary === 'string' && row.summary.length > 0);
    assert.ok(typeof row.detail === 'string' && row.detail.length > 0);
  }

  // Real MCP stdio handshake must succeed and report registered tools
  assert.equal(report.probes.mcpHandshake.ok, true, report.probes.mcpHandshake.detail);
  assert.equal(report.probes.mcpHandshake.status, 'pass');
  assert.equal(report.probes.mcpHandshake.metrics?.toolCount, TOOLS.length);

  // Real SQLite & sqlite-vec storage probe must succeed
  assert.equal(report.probes.storage.ok, true, report.probes.storage.detail);
  assert.equal(report.probes.storage.status, 'pass');
  assert.ok(typeof report.probes.storage.metrics?.sqliteVersion === 'string');
  assert.ok(typeof report.probes.storage.metrics?.vecVersion === 'string');
});

test('McpSettingsSection renders not-configured clients as UNCHECKED by default and keeps configured clients selectable', async () => {
  const bundleDir = makeCaseDir('ui-bundle');
  const outfile = path.join(bundleDir, 'mcp-section.mjs');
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
              id: 'cursor',
              clientType: 'cursor',
              label: 'Cursor',
              configPath: 'C:\\Users\\me\\.cursor\\mcp.json',
              format: 'mcpServers-json',
              exists: true,
              configured: true,
              status: 'needs-sync',
              envFree: false,
              command: 'old',
              args: [],
              env: {},
              installedVersion: '0.14.0',
              installedToolCount: 90,
              installedToolNamesHash: null,
              hasRunAsNode: false,
              hasParallelWrite: false,
              descriptionStale: false,
              stalePath: true,
              health: 'warning',
              needsSync: true,
              issues: [],
              warnings: ['stale path'],
              notes: [],
            },
            {
              id: 'claude-desktop',
              clientType: 'claude-desktop',
              label: 'Claude Desktop',
              configPath: 'C:\\Users\\me\\AppData\\Roaming\\Claude\\claude_desktop_config.json',
              format: 'mcpServers-json',
              exists: false,
              configured: false,
              status: 'not-configured',
              envFree: false,
              command: '',
              args: [],
              env: {},
              installedVersion: null,
              installedToolCount: null,
              installedToolNamesHash: null,
              hasRunAsNode: false,
              hasParallelWrite: false,
              descriptionStale: false,
              stalePath: false,
              health: 'not-configured',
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
            sourceSkillNames: ['paperquay-cli', 'paperquay-notes'],
            targets: [
              {
                targetDir: 'C:\\Users\\me\\.claude\\skills',
                exists: true,
                inSync: true,
                strictInSync: true,
                missing: [],
                changed: [],
                missingMeta: [],
                staleMeta: [],
                orphaned: [],
                needsSync: false,
              },
            ],
            allInSync: true,
            anyNeedsSync: false,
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

    const cursorCheckbox = container.querySelector<HTMLInputElement>('input[type="checkbox"][aria-label*="Cursor"]');
    const claudeCheckbox = container.querySelector<HTMLInputElement>('input[type="checkbox"][aria-label*="Claude Desktop"]');
    assert.ok(cursorCheckbox, 'Cursor checkbox should render');
    assert.ok(claudeCheckbox, 'Claude Desktop checkbox should render');
    assert.equal(cursorCheckbox.checked, true, 'Configured client needing sync should be checked');
    assert.equal(claudeCheckbox.checked, false, 'Installed-but-unconfigured client MUST default to UNCHECKED');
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


test('McpSettingsSection discards stale slow previews, disables apply while previewing, and auto-previews before direct apply', async () => {
  const bundleDir = makeCaseDir('ui-preview-lock');
  const outfile = path.join(bundleDir, 'mcp-section-preview.mjs');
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

  const cursorPath = 'C:\\Users\\me\\.cursor\\mcp.json';
  const previewCalls: any[] = [];
  const syncCalls: any[] = [];
  let resolveSlowPreview: ((val: any) => void) | null = null;

  (dom.window as any).paperquay = {
    invoke: async (cmd: string, args?: any) => {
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
              id: 'cursor',
              clientType: 'cursor',
              label: 'Cursor',
              configPath: cursorPath,
              format: 'mcpServers-json',
              exists: true,
              configured: true,
              status: 'needs-sync',
              envFree: false,
              command: 'old',
              args: [],
              env: {},
              installedVersion: '0.14.0',
              installedToolCount: 90,
              installedToolNamesHash: null,
              hasRunAsNode: false,
              hasParallelWrite: false,
              descriptionStale: false,
              stalePath: true,
              health: 'warning',
              needsSync: true,
              issues: [],
              warnings: ['stale path'],
              notes: [],
            },
          ],
          skillsStatus: {
            sourceDir: 'C:\\PaperQuay\\resources\\paperquay-skills',
            sourceExists: true,
            version: pkg.version,
            sourceSkillNames: ['paperquay-cli'],
            targets: [],
            allInSync: false,
            anyNeedsSync: false,
          },
        };
      }
      if (cmd === 'mcp_preview_client_sync') {
        previewCalls.push(args);
        if (previewCalls.length === 1) {
          return new Promise((resolve) => {
            resolveSlowPreview = resolve;
          });
        }
        return {
          ok: true,
          items: [
            {
              id: 'cursor',
              label: 'Cursor',
              configPath: cursorPath,
              format: 'mcpServers-json',
              action: 'update',
              beforeSnippet: 'old',
              afterSnippet: 'FRESH_ENV_FREE_SNIPPET',
              fingerprint: 'a'.repeat(64),
              error: null,
            },
          ],
        };
      }
      if (cmd === 'mcp_sync_client_configs') {
        syncCalls.push(args);
        return {
          ok: true,
          updatedCount: 1,
          skippedCount: 0,
          failedCount: 0,
          results: [{ target: cursorPath, label: 'Cursor', status: 'updated', backupPath: null, error: null }],
        };
      }
      return null;
    },
  };

  const container = dom.window.document.createElement('div');
  dom.window.document.body.append(container);
  const root = createRoot(container);

  const findButton = (labelFragment: string): HTMLButtonElement => {
    const buttons = Array.from(container.querySelectorAll('button')) as HTMLButtonElement[];
    const match = buttons.find((btn) => (btn.textContent || '').includes(labelFragment));
    assert.ok(match, `expected button containing "${labelFragment}"`);
    return match;
  };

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

    const previewBtn = findButton('预览变更');
    const applyBtn = findButton('一键写入/更新选中项');
    const bannerSyncBtn = findButton('同步至已接入客户端');
    assert.equal(applyBtn.disabled, false);

    // 1) Start slow preview -> apply button & banner sync button MUST be disabled while previewing
    await act(async () => {
      previewBtn.click();
    });
    assert.equal(previewCalls.length, 1);
    assert.equal(applyBtn.disabled, true, 'Apply button must be disabled while previewing');
    assert.equal(bannerSyncBtn.disabled, true, 'Policy banner sync button must be disabled while previewing');

    // 2) Switch launch mode while slow preview is in flight -> invalidates generation & signature
    const envFreeOption = (Array.from(container.querySelectorAll('[role="radio"]')) as HTMLButtonElement[])
      .find((el) => (el.textContent || '').includes('免环境变量兼容模式'));
    assert.ok(envFreeOption, 'Env-free launch mode radio option should render');
    await act(async () => {
      envFreeOption.click();
    });

    // 3) Resolve stale slow preview -> MUST be discarded and never shown
    assert.ok(resolveSlowPreview, 'Slow preview resolver should be captured');
    await act(async () => {
      resolveSlowPreview!({
        ok: true,
        items: [
          {
            id: 'cursor',
            label: 'Cursor',
            configPath: cursorPath,
            format: 'mcpServers-json',
            action: 'update',
            beforeSnippet: 'old',
            afterSnippet: 'STALE_PREVIEW_MARKER',
            fingerprint: 'b'.repeat(64),
            error: null,
          },
        ],
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assert.equal(
      container.textContent?.includes('STALE_PREVIEW_MARKER'),
      false,
      'Stale slow preview response must be discarded',
    );
    assert.equal(
      container.querySelector('[aria-label="客户端配置变更预览"]'),
      null,
      'Preview region must stay empty after stale preview is discarded',
    );

    // 4) Clicking apply without a valid matching preview silently previews first then submits complete expectedFingerprints
    await act(async () => {
      findButton('一键写入/更新选中项').click();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    assert.equal(previewCalls.length, 2, 'Direct apply without valid preview must trigger silent preview first');
    assert.equal(previewCalls[1].launchMode, 'env-free');
    assert.equal(syncCalls.length, 1);
    assert.equal(syncCalls[0].launchMode, 'env-free');
    assert.deepEqual(syncCalls[0].expectedFingerprints, { [cursorPath]: 'a'.repeat(64) });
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

test('custom skills settings normalize and persist, merge inspection, sync safely, reject symlinks/roots, and support UI add/remove without deleting disk files', async () => {
  const contract = require('../src/shared/appSettingsContract.cjs');
  const dir = makeCaseDir('custom-skills');
  const targetDir = path.join(dir, 'custom');
  const autoDir = path.join(dir, 'auto');
  mkdirSync(targetDir, { recursive: true });
  mkdirSync(autoDir, { recursive: true });

  const patch = contract.normalizeSettingsPatch({ mcpCustomSkillDirs: [' ', `${targetDir} `, targetDir, 42] });
  assert.deepEqual(patch.mcpCustomSkillDirs, [targetDir]);
  assert.equal(
    contract.normalizeSettingsPatch({
      mcpCustomSkillDirs: Array.from({ length: 20 }, (_, i) => `dir${i}`),
    }).mcpCustomSkillDirs.length,
    16,
  );
  const doc = contract.migrateAppSettingsDocument(JSON.parse(JSON.stringify({ version: 2, settings: patch })));
  assert.deepEqual(contract.buildPublicAppSettings(doc).settings.mcpCustomSkillDirs, [targetDir]);
  assert.deepEqual(contract.buildPublicAppSettings(contract.migrateAppSettingsDocument(null)).settings.mcpCustomSkillDirs, []);

  // Backend mcp_get_client_config forwards settings.mcpCustomSkillDirs as extraTargetDirs
  const commands = createMcpClientConfigCommands({
    app: { isPackaged: false, getAppPath: () => repoRoot, getVersion: () => pkg.version },
    appPaths: { dataDir: path.join(dir, 'data') },
    appSettings: {
      getPublic: () => ({ settings: { mcpAllowParallelWrite: false, mcpCustomSkillDirs: [targetDir] } }),
    },
    probeSystemNode: async () => ({ systemNodePath: null, systemNodeVersion: null }),
  });
  const cfg = await commands.mcp_get_client_config();
  const customFromCmd = cfg.skillsStatus.targets.find((t: any) => t.targetDir === targetDir);
  assert.ok(customFromCmd, 'mcp_get_client_config should include persisted custom skills directory');
  assert.equal(customFromCmd.source, 'custom');

  // Merged inspection + dedupe + sync to custom dir
  const options = {
    sourceDir: path.join(repoRoot, 'skills'),
    targetDirs: [autoDir, targetDir],
    extraTargetDirs: [targetDir, targetDir],
    version: pkg.version,
  };
  const before = inspectSkillsSyncStatus(options);
  assert.equal(before.targets.length, 2);
  assert.equal(before.targets.find((target: any) => target.targetDir === targetDir)?.source, 'custom');
  assert.equal(before.targets.find((target: any) => target.targetDir === targetDir)?.needsSync, true);

  const report = syncBundledSkills({
    targetDirs: [targetDir],
    sourceDir: options.sourceDir,
    version: pkg.version,
    allowedRoots: [dir],
    backupRootDir: path.join(dir, 'skills-backups'),
  });
  assert.equal(report.ok, true);
  assert.equal(report.updatedCount, 1);
  assert.equal(inspectSkillsSyncStatus(options).targets.find((target: any) => target.targetDir === targetDir)?.strictInSync, true);

  // Symlink directory MUST be rejected
  const linkDir = path.join(dir, 'linked');
  symlinkSync(targetDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
  const rejected = syncBundledSkills({
    targetDirs: [linkDir],
    sourceDir: options.sourceDir,
    version: pkg.version,
    allowedRoots: [dir],
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.failedCount, 1);
  assert.match(String(rejected.results[0].error), /SYMLINK/i);

  // Filesystem root directory MUST be rejected
  const fsRoot = path.parse(dir).root;
  const rootRejected = syncBundledSkills({
    targetDirs: [fsRoot],
    sourceDir: options.sourceDir,
    version: pkg.version,
  });
  assert.equal(rootRejected.ok, false);
  assert.equal(rootRejected.failedCount, 1);
  assert.match(String(rootRejected.results[0].error), /INVALID_SYNC_TARGET/i);

  // UI add/remove custom directory flow (remove only updates config, NEVER deletes disk files)
  const bundleDir = makeCaseDir('ui-custom-skills');
  const outfile = path.join(bundleDir, 'mcp-section-skills.mjs');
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

  let persistedCustomDirs: string[] = [];
  let revision = 1;
  const patchedHistory: string[][] = [];

  (dom.window as any).paperquay = {
    invoke: async (cmd: string, args?: any) => {
      if (cmd === 'app_settings_get') {
        return {
          version: 2,
          revision,
          settings: { mcpCustomSkillDirs: persistedCustomDirs },
          zoteroLocalDataDir: '',
          leftSidebarCollapsed: false,
          updatedAt: Date.now(),
        };
      }
      if (cmd === 'app_settings_patch') {
        if (Array.isArray(args?.patch?.mcpCustomSkillDirs)) {
          persistedCustomDirs = [...args.patch.mcpCustomSkillDirs];
          patchedHistory.push([...persistedCustomDirs]);
        }
        revision += 1;
        return {
          ok: true,
          version: 2,
          revision,
          settings: { mcpCustomSkillDirs: persistedCustomDirs },
          zoteroLocalDataDir: '',
          leftSidebarCollapsed: false,
          updatedAt: Date.now(),
        };
      }
      if (cmd === 'select_directory') {
        return targetDir;
      }
      if (cmd === 'mcp_get_client_config') {
        return {
          mode: 'installed',
          entry: 'C:\\PaperQuay\\resources\\paperquay-mcp\\server.cjs',
          entryExists: true,
          command: 'C:\\PaperQuay\\PaperQuay.exe',
          args: ['C:\\PaperQuay\\resources\\paperquay-mcp\\server.cjs'],
          env: { ELECTRON_RUN_AS_NODE: '1' },
          mcpAllowParallelWrite: false,
          dataDir: path.join(dir, 'data'),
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
          detectedClients: [],
          skillsStatus: {
            sourceDir: path.join(repoRoot, 'skills'),
            sourceExists: true,
            version: pkg.version,
            sourceSkillNames: ['paperquay-cli'],
            targets: persistedCustomDirs.map((customDir) => ({
              targetDir: customDir,
              source: 'custom',
              exists: true,
              inSync: true,
              strictInSync: true,
              missing: [],
              changed: [],
              missingMeta: [],
              staleMeta: [],
              orphaned: [],
              needsSync: false,
            })),
            allInSync: persistedCustomDirs.length > 0,
            anyNeedsSync: false,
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

    const addBtn = (Array.from(container.querySelectorAll('button')) as HTMLButtonElement[])
      .find((btn) => (btn.textContent || '').includes('添加自定义目录'));
    assert.ok(addBtn, 'Add custom directory button should render');

    await act(async () => {
      addBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    assert.deepEqual(persistedCustomDirs, [targetDir]);

    const removeBtn = container.querySelector<HTMLButtonElement>(`button[aria-label*="移除自定义目录"]`);
    assert.ok(removeBtn, 'Remove button should render on custom skills directory row');
    await act(async () => {
      removeBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    assert.deepEqual(persistedCustomDirs, []);
    assert.deepEqual(patchedHistory, [[targetDir], []]);
    assert.equal(existsSync(targetDir), true, 'Removing custom directory must NEVER delete files on disk');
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
